import { type RawBuilder, sql, type Transaction } from "kysely";
import type { DB, Json } from "../../../db/types.ts";
import { countBoard, countTags } from "../boards/service.ts";
import { countLikes, countThreadReplies, countUserPosts } from "../users/activity.ts";
import { isPublic } from "./visibility.ts";

// A thread in or out of its board's, tags' and author's counts, with the replies in it, also in
// their authors'. Anonymous threads stay out of the author's, which would otherwise rise as one is
// posted and give them away.
export async function countThread(
  trx: Transaction<DB>,
  threadId: number,
  thread: { board_id: number; author_id: number; author_anonymous: boolean; reply_count: number },
  delta: 1 | -1,
) {
  const tags = await trx
    .selectFrom("thread_tags")
    .select("tag_id")
    .where("thread_id", "=", threadId)
    .execute();
  await countBoard(trx, thread.board_id, { threads: delta, posts: delta * thread.reply_count });
  await countTags(
    trx,
    tags.map((t) => t.tag_id),
    delta,
  );
  if (!thread.author_anonymous) {
    await countUserPosts(trx, thread.author_id, { threads: delta, posts: 0 });
  }
  await countThreadReplies(trx, threadId, delta);
}

// A reply in or out of the counts: its thread's replies and, accepted, answers; the floor it
// answers; its board's and author's while the thread is public, as countThread moves them.
// Anonymous replies stay out of the author's, as anonymous threads do. Returns who wrote that floor.
export async function countReply(
  trx: Transaction<DB>,
  post: {
    thread_id: number;
    author_id: number;
    reply_to_id: number | null;
    anonymous: boolean;
    accepted: boolean;
    board_id: number;
    thread_status: string;
  },
  delta: 1 | -1,
) {
  await trx
    .updateTable("threads")
    .set((eb) => ({
      reply_count: eb("reply_count", "+", delta),
      accepted_count: eb("accepted_count", "+", post.accepted ? delta : 0),
    }))
    .where("id", "=", post.thread_id)
    .execute();
  if (post.thread_status === "visible") {
    await countBoard(trx, post.board_id, { threads: 0, posts: delta });
    if (!post.anonymous) await countUserPosts(trx, post.author_id, { threads: 0, posts: delta });
  }
  if (post.reply_to_id === null) return null;
  const target = await trx
    .updateTable("posts")
    .set((eb) => ({ reply_count: eb("reply_count", "+", delta) }))
    .where("id", "=", post.reply_to_id)
    .returning("author_id")
    .executeTakeFirstOrThrow();
  return target.author_id;
}

export async function countAnswers(trx: Transaction<DB>, threadId: number, delta: 1 | -1) {
  await trx
    .updateTable("threads")
    .set((eb) => ({ accepted_count: eb("accepted_count", "+", delta) }))
    .where("id", "=", threadId)
    .execute();
}

// A thread's last activity is the newest of its public floors: when it was written, however late
// it was approved, archived or shown again, and by whom. A hidden thread may have none, and gets it
// back as it is shown.
export async function setLastPost(trx: Transaction<DB>, threadId: number) {
  await sql`
    UPDATE threads SET last_post_at = last.created_at, last_poster_id = last.author_id
    FROM (
      SELECT created_at, author_id FROM posts
      WHERE thread_id = ${threadId} AND ${isPublic("posts")}
      ORDER BY created_at DESC, id DESC LIMIT 1
    ) last
    WHERE threads.id = ${threadId}`.execute(trx);
}

// ---- Reactions

// One emoji's count in a post's `reactions`, dropped when it reaches zero.
function adjust(json: RawBuilder<Json>, emoji: string, delta: number) {
  const count = sql`coalesce((${json} ->> ${emoji}::text)::integer, 0) + ${delta}::integer`;
  return sql<Json>`CASE WHEN ${count} > 0
    THEN jsonb_set(${json}, ARRAY[${emoji}::text], to_jsonb(${count}))
    ELSE ${json} - ${emoji}::text END`;
}

// Kept with the reaction, in its transaction: the post's counts by emoji, and since every reaction
// is a like, the likes of the post, of its thread when it is the opening post, and of its author
// unless the post is anonymous, whose author a changing count would give away.
export async function countReaction(
  trx: Transaction<DB>,
  postId: number,
  { from, to }: { from: string | null; to: string | null },
) {
  let reactions = sql<Json>`posts.reactions`;
  if (from !== null) reactions = adjust(reactions, from, -1);
  if (to !== null) reactions = adjust(reactions, to, 1);
  const likes = (to === null ? 0 : 1) - (from === null ? 0 : 1);
  const post = await trx
    .updateTable("posts")
    .set((eb) => ({ reactions, like_count: eb("like_count", "+", likes) }))
    .where("id", "=", postId)
    .returning(["thread_id", "floor", "author_id", "anonymous"])
    .executeTakeFirstOrThrow();
  if (likes === 0) return;
  if (post.floor === 1) {
    await trx
      .updateTable("threads")
      .set((eb) => ({ like_count: eb("like_count", "+", likes) }))
      .where("id", "=", post.thread_id)
      .execute();
  }
  if (!post.anonymous) await countLikes(trx, post.author_id, likes);
}

export async function countBoosts(trx: Transaction<DB>, postId: number, boosts: number) {
  await trx
    .updateTable("posts")
    .set((eb) => ({ boost_count: eb("boost_count", "+", boosts) }))
    .where("id", "=", postId)
    .execute();
}
