import { sql, type Transaction } from "kysely";
import type { DB } from "../../../db/types.ts";
import type { Actor, Reader, Viewer } from "../../platform/access.ts";
import { db } from "../../platform/db.ts";
import { excerpt, renderMarkdown } from "../../platform/markdown.ts";
import { STAFF } from "../../platform/site.ts";
import { recordAudit } from "../audit/service.ts";
import { notifyOnPost, notifyPost, notifyThread } from "../notifications/service.ts";
import { dropCitingSummary } from "../summaries/service.ts";
import { showImages } from "../uploads/service.ts";
import { userBriefs, writer } from "../users/service.ts";
import { countReply, countThread } from "./counters.ts";
import { postCreated, postDeleted, threadCreated, threadDeleted } from "./events.ts";
import { lockThread, lockThreadIfThere } from "./lock.ts";
import { assertVisible, EXCERPT, getPost, postNotFound } from "./service.ts";
import { isPublic } from "./visibility.ts";
import { dayStart, TODAY } from "../../platform/beijing.ts";
import type { Status } from "./types.ts";
import { assertAllowed, levelPower, postRules } from "./rights.ts";

// Review: see design §8.4. In a board reviewed before publishing, what anyone but a
// moderator posts waits as pending. Content becoming visible is counted, indexed and told of;
// hidden again, it is taken back out of all of these.

export function statusFor(reviewMode: "after" | "before", viewer: Viewer): Status {
  return reviewMode === "before" && !STAFF.includes(viewer.role) ? "pending" : "visible";
}

// `announce` is for the first time: the bot plugin and those it concerns hear of it then.
export async function publishThread(
  trx: Transaction<DB>,
  threadId: number,
  announce: { mentions: number[] } | null,
) {
  const thread = await trx
    .selectFrom("threads")
    .innerJoin("posts", (join) =>
      join.onRef("posts.thread_id", "=", "threads.id").on("posts.floor", "=", 1),
    )
    .select([
      "threads.board_id",
      "threads.author_id",
      "threads.author_anonymous",
      "threads.reply_count",
      "posts.id as opening",
      "posts.via",
    ])
    .where("threads.id", "=", threadId)
    .executeTakeFirstOrThrow();
  await countThread(trx, threadId, thread, 1);
  if (announce) {
    await threadCreated(trx, thread.opening);
    // Content brought over from the groups tells nobody (design §8.6).
    if (thread.via === "qq") return;
    await notifyThread(trx, {
      id: threadId,
      postId: thread.opening,
      authorId: thread.author_id,
      authorAlias: thread.author_anonymous ? 1 : null,
      mentions: announce.mentions,
    });
  }
}

export async function withdrawThread(
  trx: Transaction<DB>,
  threadId: number,
  byId: number,
  reason: string | null,
) {
  const thread = await trx
    .selectFrom("threads")
    .select(["board_id", "author_id", "author_anonymous", "reply_count"])
    .where("id", "=", threadId)
    .executeTakeFirstOrThrow();
  await countThread(trx, threadId, thread, -1);
  await threadDeleted(trx, threadId, byId, reason);
}

// A reply going public: its thread's replies and last activity; the board's and author's counts;
// the floor it answers.
export async function publishPost(
  trx: Transaction<DB>,
  postId: number,
  announce: { mentions: number[] } | null,
) {
  const post = await trx
    .selectFrom("posts")
    .innerJoin("threads", "threads.id", "posts.thread_id")
    .leftJoin("thread_aliases as alias", (join) =>
      join
        .onRef("alias.thread_id", "=", "posts.thread_id")
        .onRef("alias.user_id", "=", "posts.author_id")
        .on("posts.anonymous", "=", true),
    )
    .select([
      "posts.thread_id",
      "posts.author_id",
      "posts.reply_to_id",
      "posts.anonymous",
      sql<boolean>`posts.accepted_at IS NOT NULL`.as("accepted"),
      "posts.via",
      "threads.board_id",
      "threads.author_id as thread_author_id",
      "threads.status as thread_status",
      "alias.number as alias",
    ])
    .where("posts.id", "=", postId)
    .executeTakeFirstOrThrow();
  const replyTo = await countReply(trx, post, 1);
  // New to everyone now. An archived floor is as old as its messages, and one shown again as old
  // as it was, maybe older than the thread's last activity.
  const at =
    announce && post.via !== "qq"
      ? sql<Date>`now()`
      : sql<Date>`(SELECT created_at FROM posts WHERE id = ${postId})`;
  await trx
    .updateTable("threads")
    .set({ last_post_at: at, last_poster_id: post.author_id })
    .where("id", "=", post.thread_id)
    .where("last_post_at", "<=", at)
    .execute();
  if (announce) {
    await postCreated(trx, postId);
    // Content brought over from the groups tells nobody (design §8.6).
    if (post.via === "qq") return;
    await notifyPost(
      trx,
      {
        id: postId,
        threadId: post.thread_id,
        authorId: post.author_id,
        authorAlias: post.alias,
        mentions: announce.mentions,
      },
      replyTo,
      post.thread_author_id,
    );
  }
}

export async function withdrawPost(
  trx: Transaction<DB>,
  postId: number,
  byId: number,
  reason: string | null,
) {
  const post = await trx
    .selectFrom("posts")
    .innerJoin("threads", "threads.id", "posts.thread_id")
    .select([
      "posts.thread_id",
      "posts.floor",
      "posts.author_id",
      "posts.reply_to_id",
      "posts.anonymous",
      sql<boolean>`posts.accepted_at IS NOT NULL`.as("accepted"),
      "threads.board_id",
      "threads.status as thread_status",
    ])
    .where("posts.id", "=", postId)
    .executeTakeFirstOrThrow();
  await countReply(trx, post, -1);
  // Theirs being the last activity, that goes back to the newest floor left. By whose it was, not
  // when they wrote it: a reply approved late counts from its approval.
  await sql`
    UPDATE threads SET last_post_at = last.created_at, last_poster_id = last.author_id
    FROM (
      SELECT created_at, author_id FROM posts
      WHERE thread_id = ${post.thread_id} AND ${isPublic("posts")}
      ORDER BY created_at DESC, id DESC LIMIT 1
    ) last
    WHERE threads.id = ${post.thread_id}
      AND threads.last_poster_id = ${post.author_id}
      AND last.created_at < threads.last_post_at`.execute(trx);
  await dropCitingSummary(trx, post.thread_id, post.floor);
  await postDeleted(trx, postId, byId, reason);
}

// Who was @-ed in a post, to tell them when it is published after review.
async function mentionsOf(body: string) {
  return (await renderMarkdown(body, showImages)).mentions;
}

// An L4 reporting a floor by someone below them hides it until a moderator looks (design §6.6):
// whether this report would. Not the opening post, which goes with its thread.
export function reportHolds(viewer: Viewer, post: Awaited<ReturnType<typeof getPost>>) {
  return post.floor > 1 && post.status === "visible" && levelPower(viewer, post) >= 4;
}

// Whether it held it: one hidden or deleted meanwhile is left as it is.
export async function holdReported(
  trx: Transaction<DB>,
  post: { id: number; thread_id: number },
  reporterId: number,
) {
  await lockThread(trx, post.thread_id);
  const held = await trx
    .updateTable("posts")
    .set({ status: "hidden" })
    .where("id", "=", post.id)
    .where(isPublic("posts"))
    .returning("id")
    .executeTakeFirst();
  if (held) await withdrawPost(trx, post.id, reporterId, "被举报，等待版主处理");
  return held !== undefined;
}

// A held floor comes back when its report is dismissed, unless a moderator dealt with it since.
export async function releaseReported(trx: Transaction<DB>, postId: number) {
  const { thread_id } = await trx
    .selectFrom("posts")
    .select("thread_id")
    .where("id", "=", postId)
    .executeTakeFirstOrThrow();
  if (!(await lockThreadIfThere(trx, thread_id))) return;
  const released = await trx
    .updateTable("posts")
    .set({ status: "visible" })
    .where("id", "=", postId)
    .where("status", "=", "hidden")
    .where("deleted_at", "is", null)
    .returning("id")
    .executeTakeFirst();
  if (released) await publishPost(trx, postId, null);
}

// What the audit log and the author's notice call a change of status.
function statusAction(from: string, to: "visible" | "hidden") {
  if (from === "pending") return to === "visible" ? "approve" : "reject";
  return to === "hidden" ? "hide" : "unhide";
}

// Moderators approve what waits, hide what is visible and show again what was hidden. The
// opening post goes with its thread. The author is told, with the reason when it is hidden, unless
// it was collected from the groups: they didn't post it here, and many never come (design §8.4).
export async function setThreadStatus(
  actor: Actor,
  viewer: Viewer,
  reach: number,
  threadId: number,
  status: "visible" | "hidden",
  reason: string | null,
) {
  await assertVisible(threadId, { reach, id: viewer.id, staff: true });
  await db.transaction().execute(async (trx) => {
    const thread = await lockThread(trx, threadId);
    if (thread.status === status) return;
    const action = statusAction(thread.status, status);
    await trx.updateTable("threads").set({ status }).where("id", "=", threadId).execute();
    const opening = await trx
      .updateTable("posts")
      .set({ status })
      .where("thread_id", "=", threadId)
      .where("floor", "=", 1)
      .returning(["id", "body", "via"])
      .executeTakeFirstOrThrow();
    const mentions = action === "approve" ? await mentionsOf(opening.body) : [];
    if (status === "visible") {
      await publishThread(trx, threadId, action === "approve" ? { mentions } : null);
    } else if (action === "hide") {
      await withdrawThread(trx, threadId, viewer.id, reason);
    }
    if (opening.via !== "qq") {
      const post = { id: opening.id, thread_id: threadId, author_id: thread.author_id };
      await notifyOnPost(trx, "moderation", post, viewer.id, null, {
        action,
        reason: reason ?? "",
      });
    }
    await recordAudit(trx, actor, {
      action: `thread.${action}`,
      target_type: "thread",
      target_id: threadId,
      data: { reason },
    });
  });
}

export async function setPostStatus(
  actor: Actor,
  viewer: Viewer,
  reach: number,
  postId: number,
  status: "visible" | "hidden",
  reason: string | null,
) {
  const reader: Reader = { reach, id: viewer.id, staff: true };
  const post = await getPost(postId, reader);
  if (post.deleted_at !== null) throw postNotFound();
  await db.transaction().execute(async (trx) => {
    const thread = await lockThread(trx, post.thread_id);
    assertAllowed(postRules.review({ viewer, staff: true }, { ...post, thread }));
    const changed = await trx
      .updateTable("posts")
      .set({ status })
      .where("id", "=", postId)
      .where("deleted_at", "is", null)
      .returning(sql<Status>`old.status`.as("from"))
      .executeTakeFirst();
    if (!changed) throw postNotFound();
    if (changed.from === status) return;
    const action = statusAction(changed.from, status);
    const mentions = action === "approve" ? await mentionsOf(post.body) : [];
    if (status === "visible") {
      await publishPost(trx, postId, action === "approve" ? { mentions } : null);
    } else if (action === "hide") {
      await withdrawPost(trx, postId, viewer.id, reason);
    }
    if (post.via !== "qq") {
      await notifyOnPost(trx, "moderation", post, viewer.id, null, {
        action,
        reason: reason ?? "",
      });
    }
    await recordAudit(trx, actor, {
      action: `post.${action}`,
      target_type: "post",
      target_id: postId,
      data: { reason },
    });
  });
}

const MODERATED_PAGE = 30;

// For moderators: what waits for review, or was hidden, newest first; a thread shows as its
// opening post. The cursor is the last one's ID.
export async function listModerated(status: "pending" | "hidden", cursor: number | undefined) {
  let query = db
    .selectFrom("posts")
    .innerJoin("threads", "threads.id", "posts.thread_id")
    .innerJoin("boards", "boards.id", "threads.board_id")
    .leftJoin("thread_aliases as alias", (join) =>
      join
        .onRef("alias.thread_id", "=", "posts.thread_id")
        .onRef("alias.user_id", "=", "posts.author_id")
        .on("posts.anonymous", "=", true),
    )
    .select([
      "posts.id",
      "posts.floor",
      "posts.html",
      "posts.author_id",
      "alias.number as alias",
      "posts.created_at",
      "threads.id as thread_id",
      "threads.title",
      "boards.slug as board_slug",
      "boards.name as board_name",
    ])
    .where("posts.status", "=", status)
    .where("posts.deleted_at", "is", null)
    .where("threads.deleted_at", "is", null)
    .orderBy("posts.id", "desc")
    .limit(MODERATED_PAGE);
  if (cursor !== undefined) query = query.where("posts.id", "<", cursor);
  const rows = await query.execute();
  const user = await userBriefs(rows.map((r) => r.author_id));
  const last = rows.at(-1);
  return {
    items: rows.map(({ html, author_id, alias, ...r }) => ({
      ...r,
      author: writer(user, author_id, alias),
      excerpt: excerpt(html, EXCERPT),
    })),
    next_cursor: rows.length === MODERATED_PAGE && last ? String(last.id) : null,
  };
}

// For the admin overview: what was published today, Beijing time, and what waits for review.
export async function contentStats() {
  const published = await db
    .selectFrom("posts")
    .select([
      sql<number>`count(*) FILTER (WHERE floor = 1)::integer`.as("threads"),
      sql<number>`count(*) FILTER (WHERE floor > 1)::integer`.as("posts"),
    ])
    .where("created_at", ">=", dayStart(TODAY))
    .where(isPublic("posts"))
    .executeTakeFirstOrThrow();
  const { pending } = await db
    .selectFrom("posts")
    .innerJoin("threads", "threads.id", "posts.thread_id")
    .select(sql<number>`count(*)::integer`.as("pending"))
    .where("posts.status", "=", "pending")
    .where("posts.deleted_at", "is", null)
    .where("threads.deleted_at", "is", null)
    .executeTakeFirstOrThrow();
  return { threads_today: published.threads, posts_today: published.posts, pending };
}
