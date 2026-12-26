import { sql } from "kysely";
import { GUEST } from "../../platform/access.ts";
import { db } from "../../platform/db.ts";
import { AppError } from "../../platform/errors.ts";
import { inSpan, type Span } from "../../platform/span.ts";
import { getBoard, getTagId } from "../boards/service.ts";
import {
  listedThreads,
  needsLevelToRead,
  selectThreads,
  visibleThreads,
  withUsers,
} from "./service.ts";
import { inScope, postedIn } from "./scope.ts";
import { isPublic } from "./visibility.ts";

export const PAGE_SIZE = 30;

export const VIEWS = [
  "latest",
  "created",
  "hot",
  "unsolved",
  "unanswered",
  "unvoted",
  "unread",
  "read",
  "posted",
  "bookmarked",
] as const;
export type ThreadView = (typeof VIEWS)[number];

// Recomputed at most every 10 minutes: this week's threads by replies, likes and views, decayed
// by age. Visibility and filters still apply when a list is read.
const HOT_TTL_MS = 10 * 60_000;
const HEAT = sql<number>`(threads.reply_count * 2 + threads.like_count + threads.view_count / 20.0)`;
let hot: { ids: number[]; at: number } | undefined;

async function hotIds() {
  if (hot && Date.now() - hot.at < HOT_TTL_MS) return hot.ids;
  const rows = await db
    .selectFrom("threads")
    .select("id")
    .where("created_at", ">", sql<Date>`now() - interval '7 days'`)
    .where(isPublic("threads"))
    .orderBy(
      sql`(${HEAT} + 1) / power(extract(epoch FROM now() - created_at) / 3600 + 2, 1.5)`,
      "desc",
    )
    .limit(500)
    .execute();
  hot = { ids: rows.map((r) => r.id), at: Date.now() };
  return hot.ids;
}

export function badCursor(): never {
  throw new AppError(400, "invalid_request", "cursor 无效");
}

// The reader's own, from their row in thread_users: floors past the highest one they read. See
// design §8.9.
const UNREAD = sql<boolean>`mine.last_read_at IS NOT NULL
  AND coalesce(upper(mine.read_floors) - 1, 0) < threads.floor_count`;
// Questions asked on the forum with no accepted answer. Those collected from the groups are left
// out: the groups mostly answered them, and their askers seldom come to accept (design §8.1).
const UNSOLVED = sql<boolean>`threads.kind = 'question' AND threads.accepted_count = 0
  AND NOT EXISTS (SELECT 1 FROM posts
    WHERE posts.thread_id = threads.id AND posts.floor = 1 AND posts.via = 'qq')`;
// Questions nobody replied to, wherever they were asked: those from the groups went unanswered there.
const UNANSWERED = sql<boolean>`threads.kind = 'question' AND threads.reply_count = 0`;

// Polls, 保研定位 among them, that someone else started, still taking votes and not yet voted in
// by the reader, who can't vote in a locked thread (design §8.11).
function unvoted(userId: number | null) {
  return sql<boolean>`threads.kind = 'poll' AND threads.author_id <> ${userId} AND NOT threads.locked
    AND EXISTS (SELECT 1 FROM polls
      WHERE polls.thread_id = threads.id AND polls.closed_at IS NULL
        AND (polls.closes_at IS NULL OR polls.closes_at > now()))
    AND NOT EXISTS (SELECT 1 FROM poll_votes
      WHERE poll_votes.thread_id = threads.id AND poll_votes.user_id = ${userId})`;
}

// What each list goes by. The hot one is of threads started lately, and has an order of its own.
function timeOf(view: ThreadView) {
  if (view === "bookmarked") return "mine.bookmarked_at";
  if (view === "read") return "mine.last_read_at";
  return view === "created" || view === "hot" ? "threads.created_at" : "threads.last_post_at";
}

// A board and tags to narrow a list to, all of them on each thread; either may be left out. Members
// are told the level a board needs when theirs is short of it.
export type Scope = { board?: string; tag: string[] };

export async function scopeOf(reach: number, { board: slug, tag }: Scope) {
  const board = slug === undefined ? null : await getBoard(slug, reach);
  if (board && reach !== GUEST && board.read_level > reach) {
    throw needsLevelToRead(board.read_level);
  }
  return { boardId: board?.id, tagIds: await Promise.all(tag.map(getTagId)) };
}

// The threads someone pinned to their page, in their order (design §8.16); those the reader can't
// open, and any since hidden, drop out.
export async function listPins(reach: number, ids: number[]) {
  return visibleThreads(reach)
    .select([
      "threads.id",
      "threads.title",
      "threads.reply_count",
      "threads.like_count",
      "boards.slug as board_slug",
      "boards.name as board_name",
      "boards.color as board_color",
    ])
    .where("threads.id", "=", sql<number>`any(${ids}::integer[])`)
    .where("threads.author_anonymous", "=", false)
    .orderBy(sql`array_position(${ids}::integer[], threads.id)`)
    .execute();
}

export type ListFilter = Scope & Span & { author?: number; view: ThreadView };

// The threads a list has, before its order and its pages. Narrowed to a span, it has what falls in
// it by the time it goes by; of `posted`, by when the reader wrote there.
async function threadsOf(reach: number, userId: number | null, filter: ListFilter) {
  const { view } = filter;
  let query = selectThreads(await listedThreads(reach), userId).where(
    inScope(await scopeOf(reach, filter)),
  );
  if (filter.author !== undefined) {
    query = query
      .where("threads.author_id", "=", filter.author)
      .where("threads.author_anonymous", "=", false);
  }
  if (view === "posted") {
    return query.where((eb) =>
      eb(
        "threads.id",
        "in",
        postedIn(eb, userId).where(inSpan(sql.ref("posts.created_at"), filter)),
      ),
    );
  }
  query = query.where(inSpan(sql.ref(timeOf(view)), filter));
  if (view === "hot") {
    return query.where("threads.id", "=", sql<number>`any(${await hotIds()}::integer[])`);
  }
  if (view === "unsolved") return query.where(UNSOLVED);
  if (view === "unanswered") return query.where(UNANSWERED);
  if (view === "unvoted") return query.where(unvoted(userId));
  if (view === "unread") return query.where(UNREAD);
  if (view === "read") return query.where("mine.last_read_at", "is not", null);
  if (view === "bookmarked") return query.where("mine.bookmarked_at", "is not", null);
  return query;
}

// How many threads a list has, in which boards and with which tags, the most common first: what it
// can be narrowed to further without coming to nothing (design §6.8).
export async function narrowings(reach: number, userId: number | null, filter: ListFilter) {
  return narrowingsOf(await threadsOf(reach, userId, filter));
}

export async function narrowingsOf(list: Pick<ReturnType<typeof visibleThreads>, "clearSelect">) {
  const ids = list.clearSelect().select("threads.id");
  const count = sql<number>`count(*)::integer`;
  const [boards, tags] = await Promise.all([
    db
      .selectFrom("threads")
      .innerJoin("boards", "boards.id", "threads.board_id")
      .select(["boards.slug", "boards.name", count.as("count")])
      .where("threads.id", "in", ids)
      .groupBy("boards.id")
      .orderBy("count", "desc")
      .orderBy("boards.id")
      .execute(),
    db
      .selectFrom("thread_tags")
      .innerJoin("tags", "tags.id", "thread_tags.tag_id")
      .select(["tags.name", "tags.kind", count.as("count")])
      .where("thread_tags.thread_id", "in", ids)
      .groupBy("tags.id")
      .orderBy("count", "desc")
      .orderBy("tags.id")
      .execute(),
  ]);
  return { total: boards.reduce((total, b) => total + b.count, 0), boards, tags };
}

// Cursors: the last thread's ID for `created`, an offset for `hot`, otherwise the time the list
// is ordered by (last activity, or when the reader bookmarked or last read it) in microseconds and
// the ID. An ID or offset has at most 9 digits, as the integer it is compared with holds. The
// reader's own lists are empty for guests, who find threads in the others that they can't open: who
// wrote those isn't for them (list-routes.ts).
export async function listThreads(
  reach: number,
  userId: number | null,
  filter: ListFilter & { cursor?: string; limit?: number },
) {
  const { view, cursor, limit = PAGE_SIZE } = filter;
  const time = timeOf(view);
  const spanned = filter.since !== undefined || filter.until !== undefined;

  let query = (await threadsOf(reach, userId, filter))
    // Microseconds, exact for PostgreSQL timestamps, unlike a JavaScript Date.
    .select(sql<number>`(extract(epoch FROM ${sql.ref(time)}) * 1000000)::bigint`.as("micros"))
    .limit(limit);
  // Pinned threads lead the first page of the latest list instead of taking their turn: site-wide
  // ones on the home page, the board's own ones as well on a board page. Lists of a tag or a span
  // of time don't pin.
  const pins = view === "latest" && filter.tag.length === 0 && !spanned;
  const pinFrom = pins ? (filter.board === undefined ? 2 : 1) : null;
  const pinned =
    pinFrom !== null && cursor === undefined
      ? await query
          .where("threads.pinned", ">=", pinFrom)
          .orderBy("threads.pinned", "desc")
          .orderBy("threads.last_post_at", "desc")
          .execute()
      : [];

  let next: (last: { id: number; micros: number }) => string;
  if (view === "created") {
    query = query.orderBy("threads.id", "desc");
    if (cursor !== undefined) {
      if (!/^\d{1,9}$/.test(cursor)) badCursor();
      query = query.where("threads.id", "<", Number(cursor));
    }
    next = (last) => String(last.id);
  } else if (view === "hot") {
    const ids = await hotIds();
    if (cursor !== undefined && !/^\d{1,9}$/.test(cursor)) badCursor();
    const offset = Number(cursor ?? 0);
    query = query.orderBy(sql`array_position(${ids}::integer[], threads.id)`).offset(offset);
    next = () => String(offset + limit);
  } else {
    if (pinFrom !== null) query = query.where("threads.pinned", "<", pinFrom);
    query = query.orderBy(time, "desc").orderBy("threads.id", "desc");
    if (cursor !== undefined) {
      const [, micros, id] = /^(\d{1,18})_(\d{1,9})$/.exec(cursor) ?? badCursor();
      query = query.where((eb) =>
        eb(
          eb.refTuple(time, "threads.id"),
          "<",
          eb.tuple(
            sql<Date>`timestamptz 'epoch' + ${micros}::bigint * interval '1 microsecond'`,
            Number(id),
          ),
        ),
      );
    }
    next = (last) => `${last.micros}_${last.id}`;
  }

  const rows = await query.execute();
  const last = rows.at(-1);
  return {
    items: await withUsers([...pinned, ...rows]),
    next_cursor: rows.length === limit && last ? next(last) : null,
  };
}

// What someone missed: the threads started since then, those with the most going on first, weighed
// as hot lists weigh them but not by age. A week at most.
export async function listNewThreads(reach: number, userId: number | null, since: Date) {
  const listed = await listedThreads(reach);
  const started = listed.where(
    "threads.created_at",
    ">",
    sql<Date>`greatest(${since}, now() - interval '7 days')`,
  );
  const [{ total }, rows] = await Promise.all([
    started.select(sql<number>`count(*)::integer`.as("total")).executeTakeFirstOrThrow(),
    selectThreads(started, userId)
      .orderBy(HEAT, "desc")
      .orderBy("threads.id", "desc")
      .limit(PAGE_SIZE)
      .execute(),
  ]);
  return { total, items: await withUsers(rows) };
}

// For the list's tabs: how many threads in this board or tag are unread to the reader and not yet
// voted in by them, and how many are unsolved.
export async function countTabs(reach: number, userId: number, filter: Scope) {
  const listed = await listedThreads(reach);
  return listed
    .leftJoin("thread_users as mine", (join) =>
      join.onRef("mine.thread_id", "=", "threads.id").on("mine.user_id", "=", userId),
    )
    .select([
      sql<number>`(count(*) FILTER (WHERE ${UNREAD}))::integer`.as("unread"),
      sql<number>`(count(*) FILTER (WHERE ${UNSOLVED}))::integer`.as("unsolved"),
      sql<number>`(count(*) FILTER (WHERE ${unvoted(userId)}))::integer`.as("unvoted"),
    ])
    .where(inScope(await scopeOf(reach, filter)))
    .executeTakeFirstOrThrow();
}

// How many threads the reader's own lists have, for the sidebar (design §9).
export async function countMine(reach: number, userId: number) {
  const listed = await listedThreads(reach);
  const [{ posted }, mine] = await Promise.all([
    listed
      .select(sql<number>`count(*)::integer`.as("posted"))
      .where((eb) => eb("threads.id", "in", postedIn(eb, userId)))
      .executeTakeFirstOrThrow(),
    listed
      .innerJoin("thread_users as mine", (join) =>
        join.onRef("mine.thread_id", "=", "threads.id").on("mine.user_id", "=", userId),
      )
      .select([
        sql<number>`(count(*) FILTER (WHERE mine.bookmarked_at IS NOT NULL))::integer`.as(
          "bookmarked",
        ),
        sql<number>`(count(*) FILTER (WHERE mine.last_read_at IS NOT NULL))::integer`.as("read"),
      ])
      .executeTakeFirstOrThrow(),
  ]);
  return { posted, ...mine };
}

// For the sitemap: what guests may read, most recently active first.
export async function publicThreads(limit: number) {
  return visibleThreads(GUEST)
    .select(["threads.id", "threads.last_post_at"])
    .orderBy("threads.last_post_at", "desc")
    .limit(limit)
    .execute();
}

// These threads as lists show them, for search results; ones the viewer can't see are left out.
export async function threadsByIds(reach: number, userId: number | null, ids: number[]) {
  if (ids.length === 0) return new Map<number, Awaited<ReturnType<typeof withUsers>>[number]>();
  const rows = await selectThreads(visibleThreads(reach), userId)
    .where("threads.id", "in", ids)
    .execute();
  return new Map((await withUsers(rows)).map((t) => [t.id, t]));
}
