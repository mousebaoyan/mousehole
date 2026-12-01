import { sql, type Transaction } from "kysely";
import type { DB } from "../../../db/types.ts";
import type { Actor, Reader, Viewer } from "../../platform/access.ts";
import { db } from "../../platform/db.ts";
import { AppError } from "../../platform/errors.ts";
import { excerpt, RENDER_VERSION, renderMarkdown } from "../../platform/markdown.ts";
import { recordAudit } from "../audit/service.ts";
import { countBoard, countTags, findTags, getBoard, setThreadTags } from "../boards/service.ts";
import { assertNotLinked, linkSource, type Source } from "../qq/service.ts";
import { indexPost, unindexPost } from "../search/service.ts";
import { linkUploads, showImages } from "../uploads/service.ts";
import { userBriefs } from "../users/service.ts";
import { countAnswers } from "./counters.ts";
import { postUpdated } from "./events.ts";
import { assertWithinL0, AUDIT_EXCERPT, type Content, resolveContent } from "./posting.ts";
import { withdrawPost, withdrawThread } from "./review.ts";
import {
  assertMayChange,
  assertMayPost,
  assertVisible,
  forbidden,
  getPost,
  getThread,
  levelPower,
  postNotFound,
  threadNotFound,
} from "./service.ts";

// The old text goes into the post's edit history. A floor archived from a group is organized
// anew from its messages, which come along in full.
export async function editPost(
  actor: Actor,
  viewer: Viewer,
  staff: boolean,
  reach: number,
  postId: number,
  change: { content: Content; source?: Source },
) {
  const reader: Reader = { reach, id: viewer.id, staff };
  const post = await getPost(postId, reader);
  if (post.deleted_at !== null) throw postNotFound();
  const thread = await assertVisible(post.thread_id, reader);
  // L5 edits the floors of those below them.
  const power = staff ? 0 : await levelPower(viewer, post.author_id, "anonymous" in post.author);
  if (power < 5) assertMayChange(staff, viewer, post.author_id, thread.locked);
  const { source } = change;
  if (source) await assertNotLinked(source, postId);
  const { markdown } = await resolveContent(viewer, change.content, source, post.thread_id);
  if (markdown === post.body && !source) return post;
  const shown = post.status === "visible" && thread.status === "visible";
  const { html, images, links } = await renderMarkdown(markdown, showImages);
  await assertWithinL0(viewer, source, links, null);

  await db.transaction().execute(async (trx) => {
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
      .returning(["edit_count", sql<string>`old.body`.as("old_body")])
      .executeTakeFirstOrThrow();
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
    if (shown) await postUpdated(trx, postId, viewer.id);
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

export async function listRevisions(viewer: Viewer, staff: boolean, reach: number, postId: number) {
  const reader: Reader = { reach, id: viewer.id, staff };
  const post = await getPost(postId, reader);
  if (!staff && post.author_id !== viewer.id) throw forbidden("只有作者和版主能看编辑记录");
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

// Authors may retitle and retag; moderators may do anything. Pinning and featuring are theirs
// alone; moving and locking also go to L4 and L5 over those below them.
export async function editThread(
  actor: Actor,
  viewer: Viewer,
  staff: boolean,
  reach: number,
  threadId: number,
  change: ThreadChange,
) {
  const reader: Reader = { reach, id: viewer.id, staff };
  const { title, tags, board: slug, locked, ...moderation } = change;
  const thread = await getThread(threadId, reader);
  // L4 changes the title, tags and board of threads by those below them, L5 also locks them; a
  // locked one only L5 may change. L3 only suggests (suggestions.ts).
  const power = staff ? 0 : await levelPower(viewer, thread.author_id, thread.author_anonymous);
  if (power < 4) assertMayChange(staff, viewer, thread.author_id, thread.locked);
  else if (thread.locked && power < 5) throw new AppError(403, "thread_locked", "帖子已锁定");
  if (!staff && (Object.keys(moderation).length > 0 || (slug !== undefined && power < 4))) {
    throw forbidden("只有版主能置顶、加精和移动自己的帖子");
  }
  if (!staff && locked !== undefined && power < 5) {
    throw forbidden("只有版主和 L5 能锁定帖子，L5 只能锁定等级比自己低的人的帖子");
  }
  const board = slug === undefined ? null : await getBoard(slug, reach);
  if (board && !staff) assertMayPost(viewer, board);
  const tagIds = tags === undefined ? null : await findTags(tags);

  await db.transaction().execute(async (trx) => {
    await saveThreadChange(trx, thread, viewer.id, {
      title,
      tagIds,
      board_id: board?.id,
      locked,
      ...moderation,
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
  thread: { id: number; status: string },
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
  const old = await trx
    .selectFrom("threads")
    .select(["title", "board_id", "reply_count"])
    .where("id", "=", thread.id)
    .forUpdate()
    .executeTakeFirstOrThrow();

  let retitled: number | null = null;
  if (title !== undefined && title !== old.title) {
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
        title: old.title,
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

  if (board_id !== undefined && board_id !== old.board_id && thread.status === "visible") {
    await countBoard(trx, old.board_id, { threads: -1, posts: -old.reply_count });
    await countBoard(trx, board_id, { threads: 1, posts: old.reply_count });
  }

  if (Object.values(columns).some((v) => v !== undefined)) {
    await trx.updateTable("threads").set(columns).where("id", "=", thread.id).execute();
  }
  if (retitled !== null) await indexPost(trx, retitled);
}

// Authors can take back a thread nobody has replied to; moderators can remove any.
export async function deleteThread(
  actor: Actor,
  viewer: Viewer,
  staff: boolean,
  reach: number,
  threadId: number,
) {
  const reader: Reader = { reach, id: viewer.id, staff };
  const thread = await getThread(threadId, reader);
  assertMayChange(staff, viewer, thread.author_id, thread.locked);
  if (!staff && thread.reply_count > 0) {
    throw forbidden("帖子已有回复，不能删除；如需删除请联系版主");
  }
  await db.transaction().execute(async (trx) => {
    // As the row was, locked: someone else may have just deleted or hidden it.
    const deleted = await trx
      .updateTable("threads")
      .set({ deleted_at: sql<Date>`now()` })
      .where("id", "=", threadId)
      .where("deleted_at", "is", null)
      .returning(sql<string>`old.status`.as("status"))
      .executeTakeFirst();
    if (!deleted) throw threadNotFound();
    if (deleted.status === "visible") await withdrawThread(trx, threadId, viewer.id, null);
    await recordAudit(trx, actor, {
      action: "thread.delete",
      target_type: "thread",
      target_id: threadId,
      data: { title: thread.title },
    });
  });
}

// The floor keeps its number and shows as deleted. The opening post goes with its thread.
export async function deletePost(
  actor: Actor,
  viewer: Viewer,
  staff: boolean,
  reach: number,
  postId: number,
) {
  const reader: Reader = { reach, id: viewer.id, staff };
  const post = await getPost(postId, reader);
  if (post.deleted_at !== null) throw postNotFound();
  if (post.floor === 1) {
    throw new AppError(400, "invalid_request", "主楼不能单独删除，可以删除整个帖子");
  }
  const thread = await assertVisible(post.thread_id, reader);
  assertMayChange(staff, viewer, post.author_id, thread.locked);

  await db.transaction().execute(async (trx) => {
    // A deleted answer is no longer accepted. As the row was, locked, as in deleteThread.
    const deleted = await trx
      .updateTable("posts")
      .set({ deleted_at: sql<Date>`now()`, accepted_at: null, accepted_by: null })
      .where("id", "=", postId)
      .where("deleted_at", "is", null)
      .returning([
        sql<boolean>`old.accepted_at IS NOT NULL`.as("accepted"),
        sql<string>`old.status`.as("status"),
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
