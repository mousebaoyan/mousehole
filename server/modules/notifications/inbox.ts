import { sql, type Transaction } from "kysely";
import type { DB } from "../../../db/types.ts";
import { db } from "../../platform/db.ts";
import { AppError } from "../../platform/errors.ts";
import { excerpt } from "../../platform/markdown.ts";
import { userBriefs, writer } from "../users/service.ts";
import { tellUnread } from "./live.ts";
import type { NotificationType } from "./types.ts";

const PAGE = 30;
// Characters of the floor a notification is about.
const EXCERPT = 80;

function badCursor(): never {
  throw new AppError(400, "invalid_request", "cursor 无效");
}

// Newest first; a merged one moves up when it grows. The cursor is the last one's time in
// microseconds and its ID.
export async function listNotifications(userId: number, unreadOnly: boolean, cursor?: string) {
  let query = db
    .selectFrom("notifications")
    .leftJoin("threads", "threads.id", "notifications.thread_id")
    .leftJoin("posts", "posts.id", "notifications.post_id")
    .select([
      "notifications.id",
      "notifications.type",
      "notifications.actor_id",
      "notifications.actor_alias",
      "notifications.count",
      sql<Record<string, string>>`notifications.data`.as("data"),
      "notifications.read_at",
      "notifications.created_at",
      sql<number>`(extract(epoch FROM notifications.created_at) * 1000000)::bigint`.as("micros"),
      "threads.id as thread_id",
      "threads.title",
      "posts.id as post_id",
      "posts.floor",
      "posts.html",
      "posts.author_id",
      "posts.status",
      "posts.deleted_at",
    ])
    .where("notifications.user_id", "=", userId)
    .orderBy("notifications.created_at", "desc")
    .orderBy("notifications.id", "desc")
    .limit(PAGE);
  if (unreadOnly) query = query.where("notifications.read_at", "is", null);
  if (cursor !== undefined) {
    const [, micros, id] = /^(\d{1,18})_(\d{1,18})$/.exec(cursor) ?? badCursor();
    query = query.where((eb) =>
      eb(
        eb.refTuple("notifications.created_at", "notifications.id"),
        "<",
        eb.tuple(
          sql<Date>`timestamptz 'epoch' + ${micros}::bigint * interval '1 microsecond'`,
          Number(id),
        ),
      ),
    );
  }
  const rows = await query.execute();
  const user = await userBriefs(rows.flatMap((r) => (r.actor_id === null ? [] : [r.actor_id])));
  const last = rows.at(-1);
  return {
    items: rows.map((r) => ({
      id: r.id,
      type: r.type,
      actor: r.actor_id === null ? null : writer(user, r.actor_id, r.actor_alias),
      count: r.count,
      // Only about a level has neither.
      thread: r.thread_id === null || r.title === null ? null : { id: r.thread_id, title: r.title },
      post: r.post_id === null || r.floor === null ? null : { id: r.post_id, floor: r.floor },
      // Content waiting for review or hidden shows to its author only.
      excerpt:
        r.html !== null &&
        r.deleted_at === null &&
        (r.status === "visible" || r.author_id === userId)
          ? excerpt(r.html, EXCERPT)
          : "",
      data: r.data,
      read: r.read_at !== null,
      created_at: r.created_at,
    })),
    next_cursor: rows.length === PAGE && last ? `${last.micros}_${last.id}` : null,
  };
}

export async function countUnread(userId: number) {
  const { count } = await db
    .selectFrom("notifications")
    .select(sql<number>`count(*)::integer`.as("count"))
    .where("user_id", "=", userId)
    .where("read_at", "is", null)
    .executeTakeFirstOrThrow();
  return count;
}

export async function markRead(userId: number, ids: number[] | "all") {
  let query = db
    .updateTable("notifications")
    .set({ read_at: sql<Date>`now()` })
    .where("user_id", "=", userId)
    .where("read_at", "is", null);
  if (ids !== "all") query = query.where("id", "in", ids);
  await query.execute();
  await tellUnread(db, [userId]);
}

// About a floor someone else wrote, so reading that floor in the thread has seen it too. Likes,
// boosts and the like are about the reader's own floors, which count as read from the start.
const SEEN_BY_READING: NotificationType[] = [
  "reply",
  "thread_reply",
  "mention",
  "watching",
  "following",
];

// Floors just read in a thread (an int4multirange) mark what told of them read.
export async function markReadByFloors(
  trx: Transaction<DB>,
  userId: number,
  threadId: number,
  floors: string,
) {
  const marked = await trx
    .updateTable("notifications")
    .set({ read_at: sql<Date>`now()` })
    .where("user_id", "=", userId)
    .where("thread_id", "=", threadId)
    .where("read_at", "is", null)
    .where("type", "in", SEEN_BY_READING)
    .where("post_id", "in", (eb) =>
      eb
        .selectFrom("posts")
        .select("id")
        .where("thread_id", "=", threadId)
        .where(sql<boolean>`${floors}::int4multirange @> floor`),
    )
    .returning("id")
    .execute();
  if (marked.length > 0) await tellUnread(trx, [userId]);
}

// Notices of a thread merged into another (design §8.20) lead to the floors where they are now.
export async function moveNotifications(trx: Transaction<DB>, threadId: number, intoId: number) {
  await trx
    .updateTable("notifications")
    .set({ thread_id: intoId })
    .where("thread_id", "=", threadId)
    .execute();
}

// Read ones are kept half a year.
export async function clearOldNotifications() {
  await db
    .deleteFrom("notifications")
    .where("read_at", "<", sql<Date>`now() - interval '180 days'`)
    .execute();
}
