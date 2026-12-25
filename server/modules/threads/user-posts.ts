import { GUEST } from "../../platform/access.ts";
import { sql } from "kysely";
import { db } from "../../platform/db.ts";
import { excerpt } from "../../platform/markdown.ts";
import { inSpan, type Span } from "../../platform/span.ts";
import { shownToGuests } from "../users/service.ts";
import { PAGE_SIZE } from "./lists.ts";
import { EXCERPT, visibleThreads } from "./service.ts";
import { isAnswer, isPublic } from "./visibility.ts";

// Someone's replies, newest first, with the thread each is in, or only their answers accepted in
// other people's questions; the cursor is the last one's ID.
export async function listUserPosts(
  reach: number,
  authorId: number,
  { solved, cursor, ...span }: { solved: boolean; cursor?: number } & Span,
) {
  let query = visibleThreads(reach)
    .innerJoin("posts", "posts.thread_id", "threads.id")
    .select([
      "posts.id",
      "posts.floor",
      "posts.html",
      "posts.like_count",
      "posts.created_at",
      "threads.id as thread_id",
      "threads.title",
    ])
    .where("posts.author_id", "=", authorId)
    .where("posts.anonymous", "=", false)
    .$if(reach === GUEST, (qb) => qb.where(shownToGuests("posts.author_id")))
    .where("posts.floor", ">", 1)
    .where(isPublic("posts"))
    .$if(solved, (qb) => qb.where(isAnswer("posts", "threads")))
    .where(inSpan(sql.ref("posts.created_at"), span))
    .orderBy("posts.id", "desc")
    .limit(PAGE_SIZE);
  if (cursor !== undefined) query = query.where("posts.id", "<", cursor);
  const rows = await query.execute();
  const last = rows.at(-1);
  return {
    items: rows.map(({ html, ...r }) => ({ ...r, excerpt: excerpt(html, EXCERPT) })),
    next_cursor: rows.length === PAGE_SIZE && last ? String(last.id) : null,
  };
}

// Floors in boards the reader can open, shown and not deleted, with their thread.
function readableFloors(reach: number) {
  return visibleThreads(reach)
    .innerJoin("posts", "posts.thread_id", "threads.id")
    .where(isPublic("posts"));
}

const TOP_POSTS = 5;

// Someone's most liked floors, opening posts included (design §9).
export async function topPosts(reach: number, authorId: number) {
  const rows = await readableFloors(reach)
    .select([
      "posts.id",
      "posts.floor",
      "posts.html",
      "posts.like_count",
      "posts.created_at",
      "threads.id as thread_id",
      "threads.title",
    ])
    .where("posts.author_id", "=", authorId)
    .where("posts.anonymous", "=", false)
    .$if(reach === GUEST, (qb) => qb.where(shownToGuests("posts.author_id")))
    .where("posts.like_count", ">", 0)
    .orderBy("posts.like_count", "desc")
    .orderBy("posts.id", "desc")
    .limit(TOP_POSTS)
    .execute();
  return rows.map(({ html, ...r }) => ({ ...r, excerpt: excerpt(html, EXCERPT) }));
}

// The floors someone reacted to, newest first; the cursor is how many were shown. For members
// only, so guests' limits don't apply.
export async function listLikedPosts(reach: number, userId: number, offset: number, span: Span) {
  const rows = await readableFloors(reach)
    .innerJoin("reactions", "reactions.post_id", "posts.id")
    .select([
      "posts.id",
      "posts.floor",
      "posts.html",
      "posts.like_count",
      "posts.created_at",
      "reactions.emoji",
      "reactions.created_at as liked_at",
      "threads.id as thread_id",
      "threads.title",
    ])
    .where("reactions.user_id", "=", userId)
    .where(inSpan(sql.ref("reactions.created_at"), span))
    .orderBy("reactions.created_at", "desc")
    .orderBy("posts.id", "desc")
    .offset(offset)
    .limit(PAGE_SIZE)
    .execute();
  return {
    items: rows.map(({ html, ...r }) => ({ ...r, excerpt: excerpt(html, EXCERPT) })),
    next: rows.length === PAGE_SIZE ? offset + PAGE_SIZE : null,
  };
}

const TALLY_SIZE = 10;

// Who liked someone's floors most, and whose floors they liked most (design §9). Anonymous
// floors don't count, which would tell who wrote them, nor people who keep their likes and
// relations to themselves.
export async function likeTallies(reach: number, userId: number) {
  const tally = (by: "reactions.user_id" | "posts.author_id", of: typeof by) =>
    readableFloors(reach)
      .innerJoin("reactions", "reactions.post_id", "posts.id")
      .innerJoin("users", "users.id", by)
      .select([`${by} as id`, (eb) => eb.fn.countAll<number>().as("count")])
      .where(of, "=", userId)
      .where("posts.anonymous", "=", false)
      .where("users.relations_public", "=", true)
      .groupBy(by)
      .orderBy("count", "desc")
      .orderBy(by)
      .limit(TALLY_SIZE)
      .execute();
  const [likers, liked] = await Promise.all([
    tally("reactions.user_id", "posts.author_id"),
    tally("posts.author_id", "reactions.user_id"),
  ]);
  return { likers, liked };
}

// Everything someone wrote that is still there, whatever its review status, and what they
// bookmarked; for the export of their own data. See design §13.
export async function exportOwnPosts(userId: number) {
  const posts = await db
    .selectFrom("posts")
    .innerJoin("threads", "threads.id", "posts.thread_id")
    .innerJoin("boards", "boards.id", "threads.board_id")
    .select([
      "posts.id",
      "posts.thread_id",
      "threads.title",
      "boards.slug as board",
      "posts.floor",
      "posts.body",
      "posts.status",
      "posts.created_at",
      "posts.edited_at",
    ])
    .where("posts.author_id", "=", userId)
    .where("posts.deleted_at", "is", null)
    .where("threads.deleted_at", "is", null)
    .orderBy("posts.id")
    .execute();
  const bookmarks = await db
    .selectFrom("thread_users")
    .innerJoin("threads", "threads.id", "thread_users.thread_id")
    .select(["threads.id as thread_id", "threads.title", "thread_users.bookmarked_at"])
    .where("thread_users.user_id", "=", userId)
    .where("thread_users.bookmarked_at", "is not", null)
    .where("threads.deleted_at", "is", null)
    .orderBy("thread_users.bookmarked_at")
    .execute();
  return { posts, bookmarks };
}
