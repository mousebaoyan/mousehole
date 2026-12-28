import { sql, type Transaction } from "kysely";
import type { DB } from "../../../db/types.ts";
import { db } from "../../platform/db.ts";
import { AppError } from "../../platform/errors.ts";
import { type LotterySpec, type PollSpec, THREAD_KINDS } from "../threads/types.ts";
import { replyAnonymity } from "../threads/anonymity.ts";
import { isPublic } from "../threads/visibility.ts";
import { anonymousBrief } from "../users/service.ts";

// What people are still writing, saved by the composer as they type; see design §8.2. A null
// thread is the one new thread each person may have in progress.

// The composer offers 保研定位 beside the kinds; it is a poll once posted.
export const DRAFT_KINDS = [...THREAD_KINDS, "positioning"] as const;

type DraftPoll = Omit<Extract<PollSpec, { options: string[] }>, "preset" | "rows"> & {
  days: number | null;
};
type DraftLottery = Omit<LotterySpec, "draws_at"> & {
  days: number | null;
  draws_at: number | null;
};

// The background a 保研定位 thread asks for (design §8.14), and the schools to rate.
type DraftPositioning = { fields: Record<string, string>; schools: string[] };

export type DraftContent = {
  body: string;
  title?: string;
  board?: string | null;
  kind?: (typeof DRAFT_KINDS)[number] | null;
  // As far as it has been written: options may still be blank, and the end may be a number of
  // days still to count from posting.
  poll?: DraftPoll | null;
  // Likewise: prizes may still be unnamed, and the time a number of days.
  lottery?: DraftLottery | null;
  positioning?: DraftPositioning | null;
  tags?: string[];
  author_anonymous?: boolean;
  anonymous_replies?: boolean;
  reply_to_id?: number | null;
};

function draftNotFound() {
  return new AppError(404, "draft_not_found", "草稿不存在");
}

function ofThread(threadId: number | null) {
  return threadId === null
    ? sql<boolean>`drafts.thread_id IS NULL`
    : sql<boolean>`drafts.thread_id = ${threadId}`;
}

// For the sidebar and the drafts page, the latest first.
export async function listDrafts(userId: number) {
  const rows = await db
    .selectFrom("drafts")
    .leftJoin("threads", "threads.id", "drafts.thread_id")
    .select([
      sql<{
        id: number;
        title: string;
        author_id: number;
        author_anonymous: boolean;
        anonymous_replies: boolean;
      } | null>`CASE WHEN threads.id IS NOT NULL THEN json_build_object('id', threads.id,
        'title', threads.title, 'author_id', threads.author_id,
        'author_anonymous', threads.author_anonymous,
        'anonymous_replies', threads.anonymous_replies) END`.as("thread"),
      "drafts.title",
      "drafts.body",
      "drafts.updated_at",
    ])
    .where("drafts.user_id", "=", userId)
    .orderBy("drafts.updated_at", "desc")
    .execute();
  return rows.map((r) => ({
    thread: r.thread && {
      id: r.thread.id,
      title: r.thread.title,
      my_anonymity: replyAnonymity(r.thread, userId),
    },
    title: r.title,
    excerpt: r.body.replaceAll(/\s+/g, " ").trim().slice(0, 100),
    updated_at: r.updated_at,
  }));
}

export async function getDraft(userId: number, threadId: number | null) {
  const row = await db
    .selectFrom("drafts")
    .leftJoin("boards", "boards.id", "drafts.board_id")
    // One deleted or hidden since can't be answered.
    .leftJoin("posts as target", (join) =>
      join.onRef("target.id", "=", "drafts.reply_to_id").on(isPublic("target")),
    )
    .leftJoin("users as target_author", "target_author.id", "target.author_id")
    .leftJoin("thread_aliases as target_alias", (join) =>
      join
        .onRef("target_alias.thread_id", "=", "target.thread_id")
        .onRef("target_alias.user_id", "=", "target.author_id")
        .on("target.anonymous", "=", true),
    )
    .select([
      "drafts.thread_id",
      "drafts.title",
      "boards.slug as board",
      "drafts.kind",
      sql<DraftPoll | null>`drafts.poll`.as("poll"),
      sql<DraftLottery | null>`drafts.lottery`.as("lottery"),
      sql<DraftPositioning | null>`drafts.positioning`.as("positioning"),
      "drafts.tags",
      "drafts.author_anonymous",
      "drafts.anonymous_replies",
      "drafts.body",
      "drafts.updated_at",
      "target.id as target_id",
      "target.floor as target_floor",
      "target_author.display_name as target_name",
      "target_alias.number as target_alias",
    ])
    .where("drafts.user_id", "=", userId)
    .where(ofThread(threadId))
    .executeTakeFirst();
  if (!row) throw draftNotFound();
  const { target_id, target_floor, target_name, target_alias, ...draft } = row;
  return {
    ...draft,
    reply_to:
      target_id === null || target_floor === null || target_name === null
        ? null
        : {
            id: target_id,
            floor: target_floor,
            name: target_alias === null ? target_name : anonymousBrief(target_alias).display_name,
          },
  };
}

// Saved whole each time. A floor it answers that isn't in the thread, or a board that is gone, is
// simply not kept.
export async function saveDraft(userId: number, threadId: number | null, content: DraftContent) {
  // Everything but the key, the same for a first save and a later one.
  const draft = {
    title: content.title ?? "",
    board_id: content.board
      ? sql<number | null>`(SELECT id FROM boards WHERE slug = ${content.board})`
      : null,
    kind: content.kind ?? null,
    poll: content.poll ?? null,
    lottery: content.lottery ?? null,
    positioning: content.positioning ?? null,
    tags: content.tags ?? [],
    author_anonymous: content.author_anonymous ?? false,
    anonymous_replies: content.anonymous_replies ?? false,
    body: content.body,
    reply_to_id:
      threadId !== null && content.reply_to_id
        ? sql<number | null>`(SELECT id FROM posts
            WHERE id = ${content.reply_to_id} AND thread_id = ${threadId})`
        : null,
    updated_at: new Date(),
  };
  await db
    .insertInto("drafts")
    .values({ user_id: userId, thread_id: threadId, ...draft })
    .onConflict((oc) => oc.columns(["user_id", "thread_id"]).doUpdateSet(draft))
    .execute();
}

export async function deleteDraft(userId: number, threadId: number | null) {
  const { numDeletedRows } = await db
    .deleteFrom("drafts")
    .where("user_id", "=", userId)
    .where(ofThread(threadId))
    .executeTakeFirst();
  if (numDeletedRows === 0n) throw draftNotFound();
}

// Posting what was drafted ends the draft, in the same transaction as the post.
export async function discardDraft(trx: Transaction<DB>, userId: number, threadId: number | null) {
  await trx.deleteFrom("drafts").where("user_id", "=", userId).where(ofThread(threadId)).execute();
}

// Replies being written to a thread merged into another (design §8.20) go on there, those to its
// author answering `openingId`, their floor. Someone who was writing one in each has that of the
// thread kept go on with the words of the other below its own, or as the longer where that holds
// the shorter. The app takes exactly this apart again (mousepocket's Drafts.kt).
export async function moveDrafts(
  trx: Transaction<DB>,
  threadId: number,
  intoId: number,
  openingId: number,
) {
  await trx
    .with("gone", (qc) =>
      qc
        .deleteFrom("drafts")
        .where("thread_id", "=", threadId)
        .returning(["user_id", "reply_to_id", "author_anonymous", "body", "updated_at"]),
    )
    .insertInto("drafts")
    .columns(["user_id", "thread_id", "reply_to_id", "author_anonymous", "body", "updated_at"])
    .expression((eb) =>
      eb
        .selectFrom("gone")
        .select([
          "user_id",
          sql<number>`${intoId}::integer`.as("thread_id"),
          sql<number>`coalesce(reply_to_id, ${openingId})`.as("reply_to_id"),
          "author_anonymous",
          "body",
          "updated_at",
        ]),
    )
    .onConflict((oc) =>
      oc.columns(["user_id", "thread_id"]).doUpdateSet({
        body: sql<string>`CASE
          WHEN strpos(drafts.body, excluded.body) > 0 THEN drafts.body
          WHEN strpos(excluded.body, drafts.body) > 0 THEN excluded.body
          ELSE drafts.body || E'\\n\\n' || excluded.body END`,
        updated_at: sql<Date>`greatest(drafts.updated_at, excluded.updated_at)`,
      }),
    )
    .execute();
}

export async function clearOldDrafts() {
  await db
    .deleteFrom("drafts")
    .where("updated_at", "<", sql<Date>`now() - interval '180 days'`)
    .execute();
}
