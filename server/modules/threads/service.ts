import { sql, type Transaction } from "kysely";
import type { DB } from "../../../db/types.ts";
import { type Actor, EVERY_BOARD, GUEST, type Reader, type Viewer } from "../../platform/access.ts";
import { db } from "../../platform/db.ts";
import { AppError } from "../../platform/errors.ts";
import { STAFF } from "../../platform/site.ts";
import { recordAudit } from "../audit/service.ts";
import { readable } from "../boards/service.ts";
import { shownToGuests, userBriefs, writer } from "../users/service.ts";
import { replyAnonymity } from "./anonymity.ts";
import { getLottery } from "./lotteries.ts";
import { getPoll } from "./polls.ts";
import { isPublic } from "./visibility.ts";
import type { Status } from "./types.ts";

export const FLOOR_BATCH = 20;
// Characters of a reply shown where it is listed away from its thread.
export const EXCERPT = 140;

export function threadNotFound() {
  return new AppError(404, "thread_not_found", "帖子不存在");
}

export function postNotFound() {
  return new AppError(404, "post_not_found", "回复不存在");
}

export function forbidden(message: string) {
  return new AppError(403, "forbidden", message);
}

export function levelRequired(message: string) {
  return new AppError(403, "level_required", message);
}

// What a viewer may open: published, not deleted, in a board they can see, and for guests not by
// someone who keeps their content from them.
export function visibleThreads(reach: number) {
  return openableThreads({ reach, id: null, staff: false });
}

// Also threads waiting for review or hidden, for moderators and their authors. See design §8.4.
function openableThreads(reader: Reader) {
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
    .where(readable(reader.reach))
    .$if(reader.reach === GUEST, (qb) => qb.where(shownToGuests("threads.author_id")));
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
  if (!row) {
    if (reader.reach === GUEST && (await keptFromGuests(id))) {
      throw new AppError(401, "login_required", "楼主设置了仅成员可见");
    }
    const above = reader.reach === GUEST ? undefined : await boardLevel(id);
    if (above !== undefined && above > reader.reach) throw needsLevelToRead(above);
    throw (await mergedAway(id, 1, reader)) ?? threadNotFound();
  }
  const [thread] = await withUsers([row]);
  return {
    ...thread,
    my_anonymity: reader.id === null ? null : replyAnonymity(thread, reader.id),
    poll: thread.kind === "poll" ? await getPoll(id, reader.id) : null,
    lottery: thread.kind === "lottery" ? await getLottery(id, reader.id) : null,
  };
}

// A thread merged into another (design §8.20) tells where a floor of it is now; one past its last
// floor leads to its opening post. Only to who may open the thread it is in now.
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
    new AppError(404, "thread_merged", "这个帖子已合并到另一个帖子", {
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

// A thread guests could read but for its author's switch: they are asked to log in rather than
// told it is gone.
async function keptFromGuests(id: number) {
  const row = await openableThreads({ reach: 0, id: null, staff: false })
    .innerJoin("users", "users.id", "threads.author_id")
    .select("threads.id")
    .where("threads.id", "=", id)
    .where("boards.visibility", "=", "public")
    .where("users.hide_from_guests", "=", true)
    .executeTakeFirst();
  return row !== undefined;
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

async function withPostUsers(rows: PostRow[]) {
  const user = await userBriefs(
    rows.flatMap((r) =>
      r.target_author_id === null ? [r.author_id] : [r.author_id, r.target_author_id],
    ),
  );
  return rows.map(({ target_id, target_floor, target_author_id, target_alias, ...post }) => ({
    ...post,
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
  if (!thread) throw (await mergedAway(threadId, floor, reader)) ?? threadNotFound();
  return thread;
}

// Someone's number in a thread: the one they have, or the next. The thread's row is locked so
// that two people can't take the same number.
export async function aliasIn(trx: Transaction<DB>, threadId: number, userId: number) {
  await trx
    .selectFrom("threads")
    .select("id")
    .where("id", "=", threadId)
    .forNoKeyUpdate()
    .execute();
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

// Up to a batch of floors after or before one; fewer means that end of the thread was reached.
export async function listPosts(
  threadId: number,
  reader: Reader,
  range: { after: number } | { before: number },
) {
  await assertVisible(threadId, reader, "after" in range ? range.after + 1 : range.before - 1);
  let query = selectPosts(reader).where("posts.thread_id", "=", threadId).limit(FLOOR_BATCH);
  query =
    "after" in range
      ? query.where("posts.floor", ">", range.after).orderBy("posts.floor")
      : query.where("posts.floor", "<", range.before).orderBy("posts.floor", "desc");
  const rows = await query.execute();
  if ("before" in range) rows.reverse();
  return withPostUsers(rows);
}

export async function getPost(id: number, reader: Reader) {
  const row = await selectPosts(reader).where("posts.id", "=", id).executeTakeFirst();
  if (!row) throw postNotFound();
  await assertVisible(row.thread_id, reader);
  const [post] = await withPostUsers([row]);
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
  return withPostUsers(rows);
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

// ---- Who may post and change what

// Starting threads in a board, or moving them there: some boards are for moderators, some want a
// level, for reading them and for posting (design §8.1).
export function assertMayPost(
  viewer: Viewer,
  board: { post_role: "user" | "moderator"; read_level: number; post_level: number },
) {
  if (STAFF.includes(viewer.role)) return;
  if (board.post_role === "moderator") throw forbidden("这个版块只有版主能发帖");
  const level = Math.max(board.read_level, board.post_level);
  if (viewer.level < level) throw levelRequired(`这个版块 L${level} 起才能发帖`);
}

// The power a level gives over someone else's content, from L3 up: the viewer's level when the
// writer is below it and not a moderator or admin, else 0. Nothing anonymous, whose writer's
// level would show in what is allowed.
export async function levelPower(viewer: Viewer, authorId: number, anonymous: boolean) {
  if (viewer.level < 3 || anonymous || authorId === viewer.id) return 0;
  const author = await db
    .selectFrom("users")
    .select(["level", "role"])
    .where("id", "=", authorId)
    .executeTakeFirstOrThrow();
  return author.level < viewer.level && !STAFF.includes(author.role) ? viewer.level : 0;
}

// Authors change their own content; moderators anyone's. A locked thread is moderators' only.
export function assertMayChange(staff: boolean, viewer: Viewer, authorId: number, locked: boolean) {
  if (staff) return;
  if (authorId !== viewer.id) throw forbidden("只能修改自己发的内容");
  if (locked) throw new AppError(403, "thread_locked", "帖子已锁定");
}

// Replying, accepting an answer and reviewing a reply wait until the thread itself is public.
export function assertPublic(thread: { status: Status }) {
  if (thread.status !== "visible") throw forbidden("帖子待审核或已隐藏，暂不能进行此操作");
}
