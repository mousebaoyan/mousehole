import { sql } from "kysely";
import type { Actor, Reader, Viewer } from "../../platform/access.ts";
import { db } from "../../platform/db.ts";
import { AppError } from "../../platform/errors.ts";
import { log } from "../../platform/log.ts";
import { excerpt, RENDER_VERSION, renderMarkdown } from "../../platform/markdown.ts";
import { reaches } from "../../platform/site.ts";
import { recordAudit } from "../audit/service.ts";
import { findTags, getBoard, setThreadTags, postingRefusal } from "../boards/service.ts";
import { QUESTION_COST } from "../coins/rules.ts";
import { spendCoins } from "../coins/service.ts";
import { discardDraft } from "../drafts/service.ts";
import { onebotToMarkdown, type Segment } from "../qq/onebot.ts";
import { assertNotLinked, findLink, linkSource, postedAt, type Source } from "../qq/service.ts";
import { indexPost } from "../search/service.ts";
import { fetchUpload, linkUploads, showImages, uploadName } from "../uploads/service.ts";
import { countActive } from "../users/activity.ts";
import { membersByQq } from "../users/service.ts";
import { replyAnonymity } from "./anonymity.ts";
import { contentPending } from "./events.ts";
import { lockThread } from "./lock.ts";
import { createLottery } from "./lotteries.ts";
import { createPoll } from "./polls.ts";
import { addReadFloors, readFloors } from "./reading.ts";
import { publishPost, publishThread, statusFor } from "./review.ts";
import { aliasIn, assertVisible, getPost, getThread, levelRequired } from "./service.ts";
import { dayStart, TODAY } from "../../platform/beijing.ts";
import { type LotterySpec, type PollSpec, type ThreadKind, KIND_LEVEL } from "./types.ts";
import { assertAllowed, threadRules } from "./rights.ts";

// Longest Markdown a post may have.
export const MAX_BODY = 30_000;

// Bots' writes go to the audit log; people's own posts are their own record.
// What the audit log keeps of a post's text: enough to recognise it.
export const AUDIT_EXCERPT = 100;

// What a post says: Markdown, or a QQ message's segments that become Markdown. See docs/api.md
// §2.5.
export type Content = { markdown: string } | { onebot: Segment[] };

// Images in a message are copied here now, before QQ's links expire; one that can't be fetched
// becomes "[图片已失效]". One already stored here stays as it is, so a floor organized anew from
// older messages keeps their pictures. A quoted message counts as replying to the floor it became, within the
// same thread.
export async function resolveContent(
  viewer: Viewer,
  content: Content,
  source: Source | undefined,
  threadId: number | null,
) {
  if ("markdown" in content) return { markdown: content.markdown, replyToId: null };
  const converted = await onebotToMarkdown(content.onebot, {
    members: membersByQq,
    image: async (url) =>
      uploadName(url)
        ? url
        : fetchUpload(viewer.id, url).then(
            (upload) => upload.url,
            (error: unknown) => {
              log("warn", "QQ image not copied", { error, url });
              return null;
            },
          ),
    quoted: async (messageId) => {
      if (!source || threadId === null) return null;
      const link = await findLink({
        chat_type: source.chat_type,
        chat_id: source.chat_id,
        message_id: messageId,
      });
      return link?.thread_id === threadId ? link.post_id : null;
    },
  });
  if (!converted.markdown) {
    throw new AppError(400, "invalid_request", "消息中无可转换为正文的内容");
  }
  if (converted.markdown.length > MAX_BODY) {
    throw new AppError(400, "invalid_request", "消息过长");
  }
  return converted;
}

function via(actor: Actor, source: Source | undefined) {
  return source ? "qq" : actor.via;
}

// What levels allow (design §6.6). Moderators and admins aren't held by any of it.
// L0's limits, which content synced from the groups doesn't count towards: links in a floor, as
// posted or edited, and floors posted a day.
const L0_LINKS = 2;
const L0_PER_DAY = { thread: 3, reply: 20 };

// `kind` is null for an edit.
export async function assertWithinL0(
  viewer: Viewer,
  source: Source | undefined,
  links: string[],
  kind: "thread" | "reply" | null,
) {
  if (reaches(viewer, 1) || source) return;
  if (links.length > L0_LINKS) {
    throw levelRequired(`L0 每层最多 ${L0_LINKS} 个站外链接，升到 L1 后不限`);
  }
  if (kind === null) return;
  const today = await db
    .selectFrom("posts")
    .select(sql<number>`count(*)::integer`.as("count"))
    .where("author_id", "=", viewer.id)
    .where("deleted_at", "is", null)
    .where("via", "<>", "qq")
    .where("floor", kind === "thread" ? "=" : ">", 1)
    .where("created_at", ">=", dayStart(TODAY))
    .executeTakeFirstOrThrow();
  if (today.count >= L0_PER_DAY[kind]) {
    const what = kind === "thread" ? "个帖子" : "条回复";
    throw levelRequired(`L0 每天最多发 ${L0_PER_DAY[kind]} ${what}，升到 L1 后不限`);
  }
}

// What a member's Agent may post a day, tighter than the site, so one run wild stops there
// (design §6.7). Deleted posts count too: they were posted.
export const AGENT_PER_DAY = { thread: 5, reply: 30 };

async function assertWithinAgentLimit(actor: Actor, kind: "thread" | "reply") {
  if (actor.via !== "agent") return;
  const today = await db
    .selectFrom("posts")
    .select([
      sql<number>`count(*)::integer`.as("count"),
      sql<number>`ceil(extract(epoch FROM ${dayStart(TODAY)} + interval '1 day' - now()))::integer`.as(
        "left",
      ),
    ])
    .where("author_id", "=", actor.userId)
    .where("via", "=", "agent")
    .where("floor", kind === "thread" ? "=" : ">", 1)
    .where("created_at", ">=", dayStart(TODAY))
    .executeTakeFirstOrThrow();
  if (today.count < AGENT_PER_DAY[kind]) return;
  const what = kind === "thread" ? "个帖子" : "条回复";
  throw new AppError(429, "rate_limited", `通过 Agent 每天最多发 ${AGENT_PER_DAY[kind]} ${what}`, {
    retryAfter: today.left,
  });
}

export async function createThread(
  actor: Actor,
  viewer: Viewer,
  reach: number,
  input: {
    board: string;
    title: string;
    content: Content;
    kind?: ThreadKind;
    poll?: PollSpec;
    lottery?: LotterySpec;
    tags: string[];
    source?: Source;
    created_at?: number;
    anonymous?: boolean;
    anonymous_replies?: boolean;
  },
) {
  const reader: Reader = { reach, id: viewer.id, staff: false };
  const at = postedAt(input.created_at);
  const board = await getBoard(input.board, reach);
  const anonymous = input.anonymous ?? false;
  assertAllowed(postingRefusal(viewer, board));
  // 保研定位 is for newcomers above all (design §8.14).
  const leveled = input.lottery || (input.poll && input.poll.preset !== "positioning");
  if (leveled && !reaches(viewer, KIND_LEVEL)) {
    throw levelRequired(`L${KIND_LEVEL} 起才能发${input.poll ? "投票帖" : "抽奖帖"}`);
  }
  const tagIds = await findTags(input.tags);
  if (input.source) await assertNotLinked(input.source, null);
  const { markdown } = await resolveContent(viewer, input.content, input.source, null);
  const { html, images, mentions, links } = await renderMarkdown(markdown, showImages);
  await assertWithinL0(viewer, input.source, links, "thread");
  await assertWithinAgentLimit(actor, "thread");

  const status = statusFor(board.review_mode, viewer);
  const kind = input.kind ?? board.default_kind;
  const id = await db.transaction().execute(async (trx) => {
    const thread = await trx
      .insertInto("threads")
      .values({
        board_id: board.id,
        author_id: viewer.id,
        kind,
        title: input.title,
        last_poster_id: viewer.id,
        status,
        author_anonymous: anonymous,
        anonymous_replies: input.anonymous_replies ?? false,
        created_at: at,
        last_post_at: at,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    // A question costs a coin (design §8.17); one collected from the groups was asked there.
    if (kind === "question" && !input.source) {
      await spendCoins(trx, viewer.id, QUESTION_COST, { reason: "question", thread_id: thread.id });
    }
    const opening = await trx
      .insertInto("posts")
      .values({
        thread_id: thread.id,
        floor: 1,
        author_id: viewer.id,
        body: markdown,
        html,
        render_version: RENDER_VERSION,
        via: via(actor, input.source),
        status,
        anonymous,
        created_at: at,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    // Number 1, the thread being new.
    if (anonymous) await aliasIn(trx, thread.id, viewer.id);
    if (input.poll) await createPoll(trx, thread.id, input.poll);
    if (input.lottery) await createLottery(trx, thread.id, input.lottery);
    await linkUploads(trx, opening.id, images);
    if (input.source) await linkSource(trx, input.source, thread.id, opening.id);
    // Posted from the composer; what a bot posts for them leaves their draft alone.
    if (actor.tokenId === null) await discardDraft(trx, viewer.id, null);
    await countActive(trx, actor, at);
    await setThreadTags(trx, thread.id, tagIds);
    await trx
      .insertInto("thread_users")
      .values({
        user_id: viewer.id,
        thread_id: thread.id,
        notify_level: "watching",
        read_floors: readFloors([[1, 1]]),
        last_read_at: sql<Date>`now()`,
      })
      .execute();
    await indexPost(trx, opening.id);
    if (status === "visible") await publishThread(trx, thread.id, { mentions });
    else await contentPending(trx, opening.id);
    await recordAudit(trx, actor, {
      action: "thread.create",
      target_type: "thread",
      target_id: thread.id,
      data: { title: input.title, board: board.slug, text: excerpt(html, AUDIT_EXCERPT) },
    });
    return thread.id;
  });
  return getThread(id, reader);
}

export async function createPost(
  actor: Actor,
  viewer: Viewer,
  reach: number,
  threadId: number,
  input: {
    content: Content;
    reply_to_id?: number;
    anonymous?: boolean;
    source?: Source;
    created_at?: number;
  },
) {
  const reader: Reader = { reach, id: viewer.id, staff: false };
  const at = postedAt(input.created_at);
  const thread = await assertVisible(threadId, reader);
  assertAllowed(threadRules.reply({ viewer, staff: false }, thread));
  const anonymity = replyAnonymity(thread, viewer.id);
  if (input.anonymous !== undefined && anonymity !== "optional") {
    throw new AppError(400, "invalid_request", "此帖子中不能自行选择是否匿名");
  }
  const anonymous =
    anonymity === "optional" ? (input.anonymous ?? false) : anonymity === "anonymous";
  if (input.source) await assertNotLinked(input.source, null);
  const { markdown, replyToId } = await resolveContent(
    viewer,
    input.content,
    input.source,
    threadId,
  );
  const replyTo = input.reply_to_id ?? replyToId ?? undefined;
  const { html, images, mentions, links } = await renderMarkdown(markdown, showImages);
  await assertWithinL0(viewer, input.source, links, "reply");
  await assertWithinAgentLimit(actor, "reply");

  const status = statusFor(thread.review_mode, viewer);
  const id = await db.transaction().execute(async (trx) => {
    assertAllowed(threadRules.reply({ viewer, staff: false }, await lockThread(trx, threadId)));
    if (actor.tokenId === null) await discardDraft(trx, viewer.id, threadId);
    if (replyTo !== undefined) {
      const target = await trx
        .selectFrom("posts")
        .select("id")
        .where("id", "=", replyTo)
        .where("thread_id", "=", threadId)
        .where("deleted_at", "is", null)
        .executeTakeFirst();
      if (!target) {
        throw new AppError(400, "invalid_request", "所回复的楼层不在此帖子中，或已被删除");
      }
    }
    const numbered = await trx
      .updateTable("threads")
      .set((eb) => ({ floor_count: eb("floor_count", "+", 1) }))
      .where("id", "=", threadId)
      .returning("floor_count")
      .executeTakeFirstOrThrow();
    const post = await trx
      .insertInto("posts")
      .values({
        thread_id: threadId,
        floor: numbered.floor_count,
        reply_to_id: replyTo,
        author_id: viewer.id,
        body: markdown,
        html,
        render_version: RENDER_VERSION,
        via: via(actor, input.source),
        status,
        anonymous,
        created_at: at,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    if (anonymous) await aliasIn(trx, threadId, viewer.id);
    await linkUploads(trx, post.id, images);
    if (input.source) await linkSource(trx, input.source, threadId, post.id);
    // In the order reading writes them, or the two at once would wait for each other.
    await addReadFloors(trx, viewer.id, threadId, [[numbered.floor_count, numbered.floor_count]]);
    await countActive(trx, actor, at);
    await indexPost(trx, post.id);
    if (status === "visible") await publishPost(trx, post.id, { mentions });
    else await contentPending(trx, post.id);
    await recordAudit(trx, actor, {
      action: "post.create",
      target_type: "post",
      target_id: post.id,
      data: {
        thread_id: threadId,
        floor: numbered.floor_count,
        text: excerpt(html, AUDIT_EXCERPT),
      },
    });
    return post.id;
  });
  return getPost(id, reader);
}

// ---- Rendering again

// At start-up: floors whose html an older renderer wrote (design §8.2), with their search index.
// A floor edited meanwhile is already current, and its new html stays.
export async function rerenderPosts() {
  for (;;) {
    const stale = await db
      .selectFrom("posts")
      .select(["id", "body", "deleted_at"])
      .where("render_version", "<", RENDER_VERSION)
      .orderBy("id")
      .limit(100)
      .execute();
    if (stale.length === 0) return;
    const rendered = await Promise.all(
      stale.map(async (post) => ({ ...post, ...(await renderMarkdown(post.body, showImages)) })),
    );
    await db.transaction().execute(async (trx) => {
      for (const post of rendered) {
        const { numUpdatedRows } = await trx
          .updateTable("posts")
          .set({ html: post.html, render_version: RENDER_VERSION })
          .where("id", "=", post.id)
          .where("render_version", "<", RENDER_VERSION)
          .executeTakeFirst();
        if (numUpdatedRows > 0n && post.deleted_at === null) await indexPost(trx, post.id);
      }
    });
  }
}
