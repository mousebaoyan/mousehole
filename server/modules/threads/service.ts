import { sql, type Transaction } from "kysely";
import type { DB } from "../../../db/types.ts";
import { type Actor, EVERY_BOARD, GUEST, type Reader } from "../../platform/access.ts";
import { db } from "../../platform/db.ts";
import { AppError } from "../../platform/errors.ts";
import { getSettings } from "../../platform/settings.ts";
import { recordAudit } from "../audit/service.ts";
import { listed, readable } from "../boards/service.ts";
import { shownToGuests, userBriefs, writer } from "../users/service.ts";
import { replyAnonymity } from "./anonymity.ts";
import { type LockedThread, threadNotFound } from "./lock.ts";
import { getLottery } from "./lotteries.ts";
import { getPoll } from "./polls.ts";
import { FLOOR_BATCH } from "./types.ts";
import { isPublic } from "./visibility.ts";

// Characters of a reply shown where it is listed away from its thread.
export const EXCERPT = 140;

export function postNotFound() {
  return new AppError(404, "post_not_found", "回复不存在");
}

export function levelRequired(message: string) {
  return new AppError(403, "level_required", message);
}

// Published and not deleted, whatever the board; for moderators and their authors also those waiting
// for review or hidden (design §8.4). Guests get none by someone who keeps their content from them.
function threadsFor(reader: Reader) {
  return db
    .selectFrom("threads")
    .innerJoin("boards", "boards.id", "threads.board_id")
    .where("threads.deleted_at", "is", null)
    .$if(!reader.staff, (qb) =>
      qb.where((eb) =>
        reader.id === null
          ? eb("threads.status", "=", "visible")
          : eb.or([eb("threads.status", "=", "visible"), eb("threads.author_id", "=", reader.id)]),
      ),
    )
    .$if(reader.reach === GUEST, (qb) => qb.where(shownToGuests("threads.author_id")));
}

// What someone may open: in a board they read, or the one their link's pass opens, if every member
// reads its board (design §8.10).
function openableThreads(reader: Reader) {
  const { pass } = reader;
  return threadsFor(reader).where((eb) => {
    const reads = readable(reader.reach)(eb);
    if (pass === undefined || pass === null) return reads;
    return eb.or([reads, eb.and([eb("threads.id", "=", pass), eb("boards.read_level", "=", 0)])]);
  });
}

export function visibleThreads(reach: number) {
  return openableThreads({ reach, id: null, staff: false });
}

// What lists show: to guests more than they may open, so whoever puts these on a list leaves out all
// but the title of the rest (list-routes.ts).
export async function listedThreads(reach: number) {
  return threadsFor({ reach, id: null, staff: false }).where(await listed(reach));
}

// With the reader's own row in thread_users, which a guest doesn't have.
export function selectThreads(from: ReturnType<typeof openableThreads>, userId: number | null) {
  return from
    .leftJoin("thread_users as mine", (join) =>
      join.onRef("mine.thread_id", "=", "threads.id").on(sql<boolean>`mine.user_id = ${userId}`),
    )
    .select([
      "threads.id",
      "threads.kind",
      "threads.title",
      "threads.author_id",
      "threads.board_id",
      "threads.pinned",
      "threads.featured",
      "threads.locked",
      "threads.status",
      "threads.accepted_count",
      "threads.reply_count",
      "threads.floor_count",
      "threads.view_count",
      "threads.like_count",
      "threads.last_post_at",
      "threads.created_at",
      "threads.author_anonymous",
      "threads.anonymous_replies",
      "threads.bounty_at",
      "boards.slug as board_slug",
      "boards.name as board_name",
      "boards.color as board_color",
      "boards.visibility as board_visibility",
      "mine.bookmarked_at",
      "mine.notify_level",
      sql<number | null>`upper(mine.read_floors) - 1`.as("last_read_floor"),
      // Topics first, then schools and majors.
      sql<string[]>`(
      SELECT coalesce(array_agg(tags.name ORDER BY
        array_position(array['topic', 'school', 'major'], tags.kind), tags.name), '{}')
      FROM thread_tags JOIN tags ON tags.id = thread_tags.tag_id
      WHERE thread_tags.thread_id = threads.id)`.as("tags"),
      // For lists: the latest people to reply besides the author, among the last 20 public floors;
      // those who replied anonymously aren't shown.
      sql<number[]>`(
      SELECT coalesce(array_agg(author_id ORDER BY last_floor DESC), '{}') FROM (
        SELECT author_id, max(floor) AS last_floor FROM (
          SELECT author_id, floor FROM posts
          WHERE posts.thread_id = threads.id AND ${isPublic("posts")} AND NOT posts.anonymous
          ORDER BY floor DESC LIMIT 20
        ) recent
        WHERE author_id <> threads.author_id
        GROUP BY author_id ORDER BY last_floor DESC LIMIT 4
      ) latest)`.as("poster_ids"),
    ]);
}

type ThreadRow = Awaited<ReturnType<ReturnType<typeof selectThreads>["execute"]>>[number];

export async function withUsers<Row extends ThreadRow>(rows: Row[]) {
  const user = await userBriefs(rows.flatMap((r) => [r.author_id, ...r.poster_ids]));
  return rows.map((row) => ({
    ...row,
    // An anonymous author is the thread's first number.
    author: writer(user, row.author_id, row.author_anonymous ? 1 : null),
    posters: row.poster_ids.map(user),
  }));
}

export function needsLevelToRead(level: number) {
  return levelRequired(`此版块 L${level} 起才能查看`);
}

// ---- One thread and its floors

export async function getThread(id: number, reader: Reader) {
  const row = await selectThreads(openableThreads(reader), reader.id)
    .select([
      sql<[number, number][]>`(
        SELECT coalesce(json_agg(json_build_array(lower(r), upper(r) - 1) ORDER BY lower(r)), '[]')
        FROM unnest(mine.read_floors) r)`.as("read_floors"),
      sql<number[]>`ARRAY(SELECT floor FROM posts
        WHERE posts.thread_id = threads.id AND posts.accepted_at IS NOT NULL
          AND posts.status = 'visible' ORDER BY floor)`.as("accepted_floors"),
      sql<string>`(SELECT html FROM posts WHERE posts.thread_id = threads.id AND posts.floor = 1)`.as(
        "opening_html",
      ),
      // Which number is the reader's, where they wrote anonymously.
      sql<number | null>`(SELECT number FROM thread_aliases
        WHERE thread_aliases.thread_id = threads.id AND user_id = ${reader.id})`.as("my_alias"),
    ])
    .where("threads.id", "=", id)
    .executeTakeFirst();
  if (!row) throw await whyClosed(id, 1, reader);
  const [thread] = await withUsers([row]);
  return {
    ...thread,
    my_anonymity: reader.id === null ? null : replyAnonymity(thread, reader.id),
    poll: thread.kind === "poll" ? await getPoll(id, reader.id) : null,
    lottery: thread.kind === "lottery" ? await getLottery(id, reader.id) : null,
  };
}

// Why someone can't open a thread, whose floor they asked for: its board wants a higher level; it
// is for members, and they are a guest; it was merged into another (design §8.20), with where the
// floor is now; or it isn't there.
async function whyClosed(id: number, floor: number, reader: Reader) {
  if (reader.reach === GUEST) {
    return (
      (await forMembers(id, reader.id !== null)) ??
      (await mergedAway(id, floor, MEMBER)) ??
      threadNotFound()
    );
  }
  const above = await boardLevel(id);
  if (above !== undefined && above > reader.reach) return needsLevelToRead(above);
  return (await mergedAway(id, floor, reader)) ?? threadNotFound();
}

// Any member at all, who reads what no level is asked for.
const MEMBER: Reader = { reach: 0, id: null, staff: false };

// A thread every member can open tells a guest its title too, while the site lets them see titles
// and its author doesn't keep their content from them. A frozen account is signed in already.
async function forMembers(id: number, signedIn: boolean) {
  const thread = await openableThreads(MEMBER)
    .select(["threads.title", shownToGuests("threads.author_id").as("shown")])
    .where("threads.id", "=", id)
    .executeTakeFirst();
  if (!thread) return null;
  const { site } = await getSettings();
  const details = { title: site.guest_titles && thread.shown ? thread.title : null };
  return signedIn
    ? new AppError(403, "forbidden", "仅成员可查看", { details })
    : new AppError(401, "login_required", "仅成员可查看，请先登录", { details });
}

// One past the merged thread's last floor leads to its opening post. Only to who may open the thread
// it is in now.
async function mergedAway(id: number, floor: number, reader: Reader) {
  const now = await openableThreads(reader)
    .innerJoin("posts", "posts.thread_id", "threads.id")
    .innerJoin("thread_merges", (join) =>
      join.on(
        sql<boolean>`posts.id = coalesce(thread_merges.post_ids[${floor}], thread_merges.post_ids[1])`,
      ),
    )
    .select(["posts.thread_id", "posts.floor"])
    .where("thread_merges.thread_id", "=", id)
    .executeTakeFirst();
  return (
    now &&
    new AppError(404, "thread_merged", "此帖子已合并到另一个帖子", {
      details: { thread_id: now.thread_id, floor: now.floor },
    })
  );
}

// The level a thread's board needs to be read, for a member it is out of reach of.
async function boardLevel(id: number) {
  const row = await visibleThreads(EVERY_BOARD)
    .select("boards.read_level")
    .where("threads.id", "=", id)
    .executeTakeFirst();
  return row?.read_level;
}

// Floors waiting for review or hidden show to moderators and their authors only.
function selectPosts(reader: Reader) {
  return db
    .selectFrom("posts")
    .leftJoin("posts as target", "target.id", "posts.reply_to_id")
    .leftJoin("thread_aliases as alias", (join) =>
      join
        .onRef("alias.thread_id", "=", "posts.thread_id")
        .onRef("alias.user_id", "=", "posts.author_id")
        .on("posts.anonymous", "=", true),
    )
    .leftJoin("thread_aliases as target_alias", (join) =>
      join
        .onRef("target_alias.thread_id", "=", "target.thread_id")
        .onRef("target_alias.user_id", "=", "target.author_id")
        .on("target.anonymous", "=", true),
    )
    .select([
      "posts.id",
      "posts.thread_id",
      "posts.floor",
      "posts.author_id",
      "posts.body",
      "posts.html",
      "posts.via",
      "posts.reply_count",
      "posts.like_count",
      "posts.boost_count",
      sql<boolean>`posts.accepted_at IS NOT NULL`.as("accepted"),
      sql<Record<string, number>>`posts.reactions`.as("reactions"),
      "posts.edited_at",
      "posts.created_at",
      "posts.deleted_at",
      "target.id as target_id",
      "target.floor as target_floor",
      "target.author_id as target_author_id",
      "alias.number as alias",
      "target_alias.number as target_alias",
      "posts.status",
      // Floors guests get without their content (design §8.10).
      (reader.reach !== GUEST
        ? sql<boolean>`false`
        : sql<boolean>`NOT ${shownToGuests("posts.author_id")}`
      ).as("members_only"),
    ])
    .$if(!reader.staff, (qb) =>
      qb.where((eb) =>
        reader.id === null
          ? eb("posts.status", "=", "visible")
          : eb.or([eb("posts.status", "=", "visible"), eb("posts.author_id", "=", reader.id)]),
      ),
    );
}

type PostRow = Awaited<ReturnType<ReturnType<typeof selectPosts>["execute"]>>[number];

type Visible = Awaited<ReturnType<typeof assertVisible>>;

async function withPostUsers(rows: PostRow[], thread: Visible) {
  const user = await userBriefs(
    rows.flatMap((r) =>
      r.target_author_id === null ? [r.author_id] : [r.author_id, r.target_author_id],
    ),
  );
  return rows.map(({ target_id, target_floor, target_author_id, target_alias, ...post }) => ({
    ...post,
    thread,
    author: writer(user, post.author_id, post.alias),
    reply_to:
      target_id === null || target_floor === null || target_author_id === null
        ? null
        : {
            id: target_id,
            floor: target_floor,
            author: writer(user, target_author_id, target_alias),
          },
  }));
}

// `floor` is the one wanted, should the thread have been merged into another.
export async function assertVisible(threadId: number, reader: Reader, floor = 1) {
  const thread = await openableThreads(reader)
    .select([
      "threads.id",
      "threads.kind",
      "threads.locked",
      "threads.board_id",
      "threads.floor_count",
      "threads.status",
      "threads.author_id",
      "threads.author_anonymous",
      "threads.anonymous_replies",
      "boards.review_mode",
    ])
    .where("threads.id", "=", threadId)
    .executeTakeFirst();
  if (!thread) throw await whyClosed(threadId, floor, reader);
  return thread;
}

// Someone's number in a thread: the one they have, or the next. The thread is locked by then
// (lock.ts), so two people can't take the same number.
export async function aliasIn(trx: Transaction<DB>, threadId: number, userId: number) {
  await trx
    .insertInto("thread_aliases")
    .values((eb) => ({
      thread_id: threadId,
      user_id: userId,
      number: eb
        .selectFrom("thread_aliases")
        .select(sql<number>`coalesce(max(number), 0) + 1`.as("next"))
        .where("thread_id", "=", threadId),
    }))
    .onConflict((oc) => oc.columns(["thread_id", "user_id"]).doNothing())
    .execute();
  const { number } = await trx
    .selectFrom("thread_aliases")
    .select("number")
    .where("thread_id", "=", threadId)
    .where("user_id", "=", userId)
    .executeTakeFirstOrThrow();
  return number;
}

// A floor someone is about to act on, once its thread is locked: it may have gone since it was
// read, or been hidden from all but its author.
export async function assertFloorThere(
  trx: Transaction<DB>,
  thread: LockedThread,
  postId: number,
  userId: number,
) {
  const post = await trx
    .selectFrom("posts")
    .select(["author_id", "status"])
    .where("id", "=", postId)
    .where("thread_id", "=", thread.id)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  const shown = [thread, post].every((p) => p?.status === "visible" || p?.author_id === userId);
  if (!shown) throw postNotFound();
}

// Up to a batch of floors after or before one; fewer means that end of the thread was reached.
export async function listPosts(
  threadId: number,
  reader: Reader,
  range: { after: number } | { before: number },
  limit = FLOOR_BATCH,
) {
  const floor = "after" in range ? range.after + 1 : range.before - 1;
  const thread = await assertVisible(threadId, reader, floor);
  let query = selectPosts(reader).where("posts.thread_id", "=", threadId).limit(limit);
  query =
    "after" in range
      ? query.where("posts.floor", ">", range.after).orderBy("posts.floor")
      : query.where("posts.floor", "<", range.before).orderBy("posts.floor", "desc");
  const rows = await query.execute();
  if ("before" in range) rows.reverse();
  return withPostUsers(rows, thread);
}

export async function getPost(id: number, reader: Reader) {
  const row = await selectPosts(reader).where("posts.id", "=", id).executeTakeFirst();
  if (!row) throw postNotFound();
  const [post] = await withPostUsers([row], await assertVisible(row.thread_id, reader));
  return post;
}

// The floors that answer a post, in floor order, a batch at a time.
export async function listReplies(postId: number, reader: Reader, after: number) {
  const post = await getPost(postId, reader);
  const rows = await selectPosts(reader)
    .where("posts.thread_id", "=", post.thread_id)
    .where("posts.reply_to_id", "=", postId)
    .where("posts.deleted_at", "is", null)
    .where("posts.floor", ">", after)
    .orderBy("posts.floor")
    .limit(FLOOR_BATCH)
    .execute();
  return withPostUsers(rows, post.thread);
}

// For admins: who each number in a thread is. Looking is logged.
export async function revealAliases(actor: Actor, threadId: number) {
  const thread = await db
    .selectFrom("threads")
    .select("id")
    .where("id", "=", threadId)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  if (!thread) throw threadNotFound();
  const rows = await db
    .selectFrom("thread_aliases")
    .select(["number", "user_id"])
    .where("thread_id", "=", threadId)
    .orderBy("number")
    .execute();
  await db.transaction().execute(async (trx) => {
    await recordAudit(trx, actor, {
      action: "thread.reveal",
      target_type: "thread",
      target_id: threadId,
    });
  });
  const user = await userBriefs(rows.map((r) => r.user_id));
  return rows.map((r) => ({ number: r.number, user: user(r.user_id) }));
}
