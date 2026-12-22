import { sql, type Transaction } from "kysely";
import type { DB } from "../../../db/types.ts";
import type { Actor, Reader, Viewer } from "../../platform/access.ts";
import { db } from "../../platform/db.ts";
import { excerpt, RENDER_VERSION, renderMarkdown } from "../../platform/markdown.ts";
import { recordAudit } from "../audit/service.ts";
import {
  countBoard,
  countTags,
  findTags,
  getBoard,
  setThreadTags,
  postingRefusal,
} from "../boards/service.ts";
import { assertNotLinked, linkSource, type Source } from "../qq/service.ts";
import { indexPost, unindexPost } from "../search/service.ts";
import { linkUploads, showImages } from "../uploads/service.ts";
import { userBriefs } from "../users/service.ts";
import { countAnswers } from "./counters.ts";
import { postUpdated } from "./events.ts";
import { type LockedThread, lockThread } from "./lock.ts";
import { assertWithinL0, AUDIT_EXCERPT, type Content, resolveContent } from "./posting.ts";
import { withdrawPost, withdrawThread } from "./review.ts";
import { assertAllowed, postRules, threadRules } from "./rights.ts";
import { getPost, getThread, postNotFound } from "./service.ts";
import type { Status } from "./types.ts";

// The old text goes into the post's edit history. A floor archived from a group is organized
// anew from its messages, which come along in full.
export async function editPost(
  actor: Actor,
  viewer: Viewer,
  reader: Reader,
  postId: number,
  change: { content: Content; source?: Source },
) {
  const post = await getPost(postId, reader);
  if (post.deleted_at !== null) throw postNotFound();
  const who = { viewer, staff: reader.staff };
  assertAllowed(postRules.edit(who, post));
  const { source } = change;
  if (source) await assertNotLinked(source, postId);
  const { markdown } = await resolveContent(viewer, change.content, source, post.thread_id);
  if (markdown === post.body && !source) return post;
  const { html, images, links } = await renderMarkdown(markdown, showImages);
  await assertWithinL0(viewer, source, links, null);

  await db.transaction().execute(async (trx) => {
    const thread = await lockThread(trx, post.thread_id);
    assertAllowed(postRules.edit(who, { ...post, thread }));
    if (source) await linkSource(trx, source, post.thread_id, postId);
    if (markdown === post.body) return;
    const edited = await trx
      .updateTable("posts")
      .set((eb) => ({
        body: markdown,
        html,
        render_version: RENDER_VERSION,
        edit_count: eb("edit_count", "+", 1),
        edited_at: sql<Date>`now()`,
      }))
      .where("id", "=", postId)
      .where("deleted_at", "is", null)
      .returning(["edit_count", "status", sql<string>`old.body`.as("old_body")])
      .executeTakeFirst();
    if (!edited) throw postNotFound();
    await trx
      .insertInto("post_revisions")
      .values({
        post_id: postId,
        rev: edited.edit_count,
        body: edited.old_body,
        editor_id: viewer.id,
      })
      .execute();
    await linkUploads(trx, postId, images);
    await indexPost(trx, postId);
    if (edited.status === "visible" && thread.status === "visible") {
      await postUpdated(trx, postId, viewer.id);
    }
    await recordAudit(trx, actor, {
      action: "post.edit",
      target_type: "post",
      target_id: postId,
      data: {
        thread_id: post.thread_id,
        floor: post.floor,
        rev: edited.edit_count,
        text: excerpt(html, AUDIT_EXCERPT),
      },
    });
  });
  return getPost(postId, reader);
}

export async function listRevisions(viewer: Viewer, reader: Reader, postId: number) {
  const post = await getPost(postId, reader);
  assertAllowed(postRules.history({ viewer, staff: reader.staff }, post));
  const rows = await db
    .selectFrom("post_revisions")
    .select(["rev", "title", "body", "editor_id", "created_at"])
    .where("post_id", "=", postId)
    .orderBy("rev", "desc")
    .execute();
  const user = await userBriefs(rows.map((r) => r.editor_id));
  // The anonymous author's own edits keep their number.
  return rows.map(({ editor_id, ...rev }) => ({
    ...rev,
    editor: editor_id === post.author_id ? post.author : user(editor_id),
  }));
}

export type ThreadChange = {
  title?: string;
  tags?: string[];
  board?: string;
  pinned?: number;
  featured?: boolean;
  locked?: boolean;
};

export async function editThread(
  actor: Actor,
  viewer: Viewer,
  reader: Reader,
  threadId: number,
  change: ThreadChange,
) {
  const { title, tags, board: slug, locked, pinned, featured } = change;
  const thread = await getThread(threadId, reader);
  const board = slug === undefined ? null : await getBoard(slug, reader.reach);
  if (board && !reader.staff) assertAllowed(postingRefusal(viewer, board));
  const tagIds = tags === undefined ? null : await findTags(tags);

  await db.transaction().execute(async (trx) => {
    const now = await lockThread(trx, threadId);
    const who = { viewer, staff: reader.staff };
    const changing = { ...thread, ...now };
    if (title !== undefined || tags !== undefined) assertAllowed(threadRules.edit(who, changing));
    if (slug !== undefined) assertAllowed(threadRules.move(who, changing));
    if (locked !== undefined) assertAllowed(threadRules.lock(who, changing));
    if (pinned !== undefined || featured !== undefined) assertAllowed(threadRules.feature(who));
    await saveThreadChange(trx, now, viewer.id, {
      title,
      tagIds,
      board_id: board?.id,
      locked,
      pinned,
      featured,
    });
    await recordAudit(trx, actor, {
      action: "thread.update",
      target_type: "thread",
      target_id: threadId,
      data: change,
    });
  });
  return getThread(threadId, reader);
}

// A change to a thread, in the transaction that makes it. A new title is an edit of the opening
// post by `editorId`, kept in its history with the old title; counts follow the tags and board.
export async function saveThreadChange(
  trx: Transaction<DB>,
  thread: LockedThread,
  editorId: number,
  change: {
    tagIds: number[] | null;
    title?: string;
    board_id?: number;
    pinned?: number;
    featured?: boolean;
    locked?: boolean;
  },
) {
  const { tagIds, title, board_id, pinned, featured, locked } = change;
  const columns = { title, board_id, pinned, featured, locked };

  let retitled: number | null = null;
  if (title !== undefined && title !== thread.title) {
    const opening = await trx
      .updateTable("posts")
      .set((eb) => ({ edit_count: eb("edit_count", "+", 1), edited_at: sql<Date>`now()` }))
      .where("thread_id", "=", thread.id)
      .where("floor", "=", 1)
      .returning(["id", "edit_count", "body"])
      .executeTakeFirstOrThrow();
    await trx
      .insertInto("post_revisions")
      .values({
        post_id: opening.id,
        rev: opening.edit_count,
        title: thread.title,
        body: opening.body,
        editor_id: editorId,
      })
      .execute();
    retitled = opening.id;
  }

  if (tagIds !== null) {
    const { removed, added } = await setThreadTags(trx, thread.id, tagIds);
    if (thread.status === "visible") {
      await countTags(trx, removed, -1);
      await countTags(trx, added, 1);
    }
  }

  if (board_id !== undefined && board_id !== thread.board_id && thread.status === "visible") {
    await countBoard(trx, thread.board_id, { threads: -1, posts: -thread.reply_count });
    await countBoard(trx, board_id, { threads: 1, posts: thread.reply_count });
  }

  if (Object.values(columns).some((v) => v !== undefined)) {
    await trx.updateTable("threads").set(columns).where("id", "=", thread.id).execute();
  }
  if (retitled !== null) await indexPost(trx, retitled);
}

// Authors can take back a thread nobody has replied to; moderators can remove any.
export async function deleteThread(actor: Actor, viewer: Viewer, reader: Reader, threadId: number) {
  const opened = await getThread(threadId, reader);
  await db.transaction().execute(async (trx) => {
    const thread = { ...opened, ...(await lockThread(trx, threadId)) };
    assertAllowed(threadRules.delete({ viewer, staff: reader.staff }, thread));
    await trx
      .updateTable("threads")
      .set({ deleted_at: sql<Date>`now()` })
      .where("id", "=", threadId)
      .execute();
    if (thread.status === "visible") await withdrawThread(trx, threadId, viewer.id, null);
    await recordAudit(trx, actor, {
      action: "thread.delete",
      target_type: "thread",
      target_id: threadId,
      data: { title: thread.title },
    });
  });
}

// The floor keeps its number and shows as deleted. The opening post goes with its thread.
export async function deletePost(actor: Actor, viewer: Viewer, reader: Reader, postId: number) {
  const post = await getPost(postId, reader);
  if (post.deleted_at !== null) throw postNotFound();

  await db.transaction().execute(async (trx) => {
    const thread = await lockThread(trx, post.thread_id);
    assertAllowed(postRules.delete({ viewer, staff: reader.staff }, { ...post, thread }));
    // A deleted answer is no longer accepted.
    const deleted = await trx
      .updateTable("posts")
      .set({ deleted_at: sql<Date>`now()`, accepted_at: null, accepted_by: null })
      .where("id", "=", postId)
      .where("deleted_at", "is", null)
      .returning([
        sql<boolean>`old.accepted_at IS NOT NULL`.as("accepted"),
        sql<Status>`old.status`.as("status"),
      ])
      .executeTakeFirst();
    if (!deleted) throw postNotFound();
    if (deleted.accepted && deleted.status === "visible") {
      await countAnswers(trx, post.thread_id, -1);
    }
    await unindexPost(trx, postId);
    if (deleted.status === "visible") await withdrawPost(trx, postId, viewer.id, null);
    await recordAudit(trx, actor, {
      action: "post.delete",
      target_type: "post",
      target_id: postId,
      data: { thread_id: post.thread_id, floor: post.floor },
    });
  });
}
