import { sql, type Transaction } from "kysely";
import type { DB } from "../../../db/types.ts";
import type { Reader, Viewer } from "../../platform/access.ts";
import { db, transaction } from "../../platform/db.ts";
import { markReadByFloors } from "../notifications/inbox.ts";
import { countReading, countReadsReceived } from "../users/activity.ts";
import { assertVisible } from "./service.ts";

// ---- The reader's own: bookmarks and how closely they follow a thread

export const NOTIFY_LEVELS = ["watching", "normal", "muted"] as const;
export type NotifyLevel = (typeof NOTIFY_LEVELS)[number];

// Bookmarking again keeps the first time, which the bookmark list is ordered by.
export async function setBookmark(
  viewer: Viewer,
  reach: number,
  threadId: number,
  bookmarked: boolean,
) {
  const reader: Reader = { reach, id: viewer.id, staff: false };
  await assertVisible(threadId, reader);
  await db
    .insertInto("thread_users")
    .values({
      user_id: viewer.id,
      thread_id: threadId,
      bookmarked_at: bookmarked ? sql<Date>`now()` : null,
    })
    .onConflict((oc) =>
      oc.columns(["user_id", "thread_id"]).doUpdateSet({
        bookmarked_at: bookmarked ? sql<Date>`coalesce(thread_users.bookmarked_at, now())` : null,
      }),
    )
    .execute();
}

export async function setNotifyLevel(
  viewer: Viewer,
  reach: number,
  threadId: number,
  level: NotifyLevel,
) {
  const reader: Reader = { reach, id: viewer.id, staff: false };
  await assertVisible(threadId, reader);
  await db
    .insertInto("thread_users")
    .values({ user_id: viewer.id, thread_id: threadId, notify_level: level })
    .onConflict((oc) => oc.columns(["user_id", "thread_id"]).doUpdateSet({ notify_level: level }))
    .execute();
}

// ---- Reading. See design §8.9.

// A report counts this much reading time at most; it is sent every minute or so.
const MAX_READ_SECONDS = 120;

// Floor ranges, both ends included, as an int4multirange: adjacent ones merge on the way in.
export function readFloors(ranges: [number, number][]) {
  return sql<string>`int4multirange(${sql.join(
    ranges.map(([from, to]) => sql`int4range(${from}, ${to}, '[]')`),
  )})`;
}

function floorsIn(set: "old" | "new") {
  return sql<number>`(SELECT coalesce(sum(upper(r) - lower(r)), 0)::integer
    FROM unnest(${sql.raw(set)}.read_floors) r)`;
}

// Joins floors to what the reader has read, and returns how many of them they hadn't, and which
// (an int4multirange).
export async function addReadFloors(
  trx: Transaction<DB>,
  userId: number,
  threadId: number,
  ranges: [number, number][],
) {
  return trx
    .insertInto("thread_users")
    .values({
      user_id: userId,
      thread_id: threadId,
      read_floors: readFloors(ranges),
      last_read_at: sql<Date>`now()`,
    })
    .onConflict((oc) =>
      oc.columns(["user_id", "thread_id"]).doUpdateSet({
        read_floors: sql<string>`thread_users.read_floors + excluded.read_floors`,
        last_read_at: sql<Date>`now()`,
      }),
    )
    .returning([
      sql<number>`${floorsIn("new")} - ${floorsIn("old")}`.as("added"),
      sql<string>`new.read_floors - coalesce(old.read_floors, '{}')`.as("fresh"),
    ])
    .executeTakeFirstOrThrow();
}

// What the browser reports: the floors read since the last report and for how long. Floors past
// the end of the thread are dropped. Floors the reader can't see, waiting for review or hidden,
// are taken as read once they read past them, or reach the last floor they can see, so the
// thread doesn't stay unread; they don't count as reading. See design §8.9.
export async function recordReading(
  viewer: Viewer,
  reach: number,
  threadId: number,
  ranges: [number, number][],
  seconds: number,
) {
  const reader: Reader = { reach, id: viewer.id, staff: false };
  const thread = await assertVisible(threadId, reader);
  const floors = ranges
    .map(([from, to]): [number, number] => [from, Math.min(to, thread.floor_count)])
    .filter(([from, to]) => from <= to);
  const reached = Math.max(0, ...floors.map(([, to]) => to));
  const unseen = new Set(
    (
      await db
        .selectFrom("posts")
        .select("floor")
        .where("thread_id", "=", threadId)
        .where("status", "<>", "visible")
        .where("author_id", "<>", viewer.id)
        .execute()
    ).map((p) => p.floor),
  );
  let lastSeen = thread.floor_count;
  while (unseen.has(lastSeen)) lastSeen--;
  const upTo = reached >= lastSeen ? thread.floor_count : reached;
  const skipped = [...unseen].filter((f) => f <= upTo).map((f): [number, number] => [f, f]);
  await transaction(async (trx) => {
    const { added, fresh } = await addReadFloors(trx, viewer.id, threadId, floors);
    if (skipped.length > 0) await addReadFloors(trx, viewer.id, threadId, skipped);
    await countReadsReceived(trx, viewer.id, threadId, fresh);
    await markReadByFloors(trx, viewer.id, threadId, fresh);
    await countReading(trx, viewer.id, {
      posts: added,
      seconds: Math.min(seconds, MAX_READ_SECONDS),
    });
  });
}

// ---- Views

// Counted in memory and written once a minute; the same reader within that minute counts once.
let views = new Set<string>();

export function recordView(threadId: number, reader: string) {
  views.add(`${threadId} ${reader}`);
}

export async function flushViews() {
  if (views.size === 0) return;
  const counts = new Map<number, number>();
  for (const key of views) {
    const id = Number(key.split(" ")[0]);
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  views = new Set();
  await transaction((trx) =>
    sql`
      UPDATE threads SET view_count = view_count + v.n
      FROM (VALUES ${sql.join([...counts].map(([id, n]) => sql`(${id}::integer, ${n}::integer)`))})
        AS v (id, n)
      WHERE threads.id = v.id`.execute(trx),
  );
}
