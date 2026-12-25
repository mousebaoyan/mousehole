import { type ExpressionBuilder, type RawBuilder, sql, type Transaction } from "kysely";
import type { DB } from "../../../db/types.ts";
import type { Actor } from "../../platform/access.ts";
import { db } from "../../platform/db.ts";
import { checkIn } from "../coins/service.ts";
import { recordEvent } from "../events/service.ts";
import { RECENT_DAYS } from "../levels/rules.ts";
import { recordActive } from "../stats/recording.ts";
import { dayOf, isoDay, TODAY } from "../../platform/beijing.ts";
import { isPublic } from "../threads/visibility.ts";

// A day someone was active, in Beijing time: they visited, read, or had content synced from the
// groups, on the day it was said there. Returns 1 for the first of a day, which counts as a day
// visited and checks them in (design §8.17), else 0. What they read adds to the day's reading,
// which L4 looks at (design §6.6). The admin's stats also note where they were active.
async function recordDay(
  trx: Transaction<DB>,
  userId: number,
  where: "site" | "qq",
  read: { posts: number; seconds: number } = { posts: 0, seconds: 0 },
  at = sql<Date>`now()`,
) {
  const day = dayOf(at);
  if (read.posts === 0 && read.seconds === 0) {
    const known = await trx
      .selectFrom("active_days")
      .innerJoin("user_days", (join) =>
        join
          .onRef("user_days.user_id", "=", "active_days.user_id")
          .onRef("user_days.day", "=", "active_days.day"),
      )
      .select("active_days.user_id")
      .where("active_days.user_id", "=", userId)
      .where("active_days.day", "=", day)
      .where(`active_days.${where}`, "=", true)
      .executeTakeFirst();
    if (known) return 0;
  }
  // Their row first, as logging in and reading have it: in another order two of these for one
  // person would wait for each other.
  await trx
    .selectFrom("users")
    .select("id")
    .where("id", "=", userId)
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow();
  await recordActive(trx, [userId], day, where);
  const first = await trx
    .insertInto("user_days")
    .values({ user_id: userId, day, posts_read: read.posts, read_seconds: read.seconds })
    .onConflict((oc) => oc.doNothing())
    .returning("user_id")
    .executeTakeFirst();
  if (first) {
    await checkIn(trx, [userId], day);
    // Days in a row up to the latest, for the badges, kept in users: user_days keeps only some months.
    // An archived day may come before the latest and join the days in a row; they are counted
    // anew then, as far back as user_days goes.
    const latest = sql<Date>`(SELECT max(day) FROM user_days
      WHERE user_id = ${userId} AND day <> ${day})`;
    const inARow = sql<number>`(SELECT count(*)::integer FROM (
        SELECT first_value(day) OVER w - day AS back, row_number() OVER w - 1 AS n
        FROM user_days WHERE user_id = ${userId} WINDOW w AS (ORDER BY day DESC)
      ) d WHERE back = n)`;
    await trx
      .updateTable("users")
      .set({
        visit_streak: sql<number>`CASE
          WHEN ${latest} IS NULL OR ${latest} < ${day} - 1 THEN 1
          WHEN ${latest} = ${day} - 1 THEN visit_streak + 1
          ELSE greatest(visit_streak, ${inARow}) END`,
      })
      .where("id", "=", userId)
      .execute();
    return 1;
  }
  if (read.posts > 0 || read.seconds > 0) {
    await trx
      .updateTable("user_days")
      .set((eb) => ({
        posts_read: eb("posts_read", "+", read.posts),
        read_seconds: eb("read_seconds", "+", read.seconds),
      }))
      .where("user_id", "=", userId)
      .where("day", "=", day)
      .execute();
  }
  return 0;
}

// Seen on the site now.
function seen(days: number) {
  return (eb: ExpressionBuilder<DB, "users">) => ({
    last_seen_at: sql<Date>`now()`,
    days_visited: eb("days_visited", "+", days),
  });
}

// The first login activates the account, which the bot plugin hears of. `asPerson`: it isn't an
// Agent's, which is no visit of theirs.
export async function recordLogin(trx: Transaction<DB>, userId: number, asPerson: boolean) {
  const came = asPerson ? seen(await recordDay(trx, userId, "site")) : null;
  const user = await trx
    .updateTable("users")
    .set((eb) => ({
      activated_at: eb.fn.coalesce("activated_at", eb.val(new Date())),
      ...came?.(eb),
    }))
    .where("id", "=", userId)
    .returning(["id", "display_name", "qq", sql<Date | null>`old.activated_at`.as("was")])
    .executeTakeFirstOrThrow();
  if (user.was === null) {
    await recordEvent(trx, "member.activated", {
      user: { id: user.id, display_name: user.display_name, qq: user.qq },
    });
  }
}

const SEEN_AGAIN_MS = 60 * 60 * 1000;

// They look at the site, having done so `before`: noted once an hour, and first thing in a day.
export async function recordSeen(userId: number, before: Date | null) {
  const now = new Date();
  const lately = before !== null && now.getTime() - before.getTime() < SEEN_AGAIN_MS;
  if (lately && isoDay(before) === isoDay(now)) return;
  await db.transaction().execute(async (trx) => {
    const days = await recordDay(trx, userId, "site");
    await trx.updateTable("users").set(seen(days)).where("id", "=", userId).execute();
  });
}

// Reading reports count as being seen too. Their seconds count only as far as the time since
// the last report or visit, so pages open side by side, or reports sent faster than the page sends
// them, add up to no more than the time that passed.
export async function countReading(
  trx: Transaction<DB>,
  userId: number,
  read: { posts: number; seconds: number },
) {
  const { since } = await trx
    .selectFrom("users")
    .select(
      sql<number | null>`floor(extract(epoch FROM now() - last_seen_at))::integer`.as("since"),
    )
    .where("id", "=", userId)
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow();
  const counted = { posts: read.posts, seconds: Math.min(read.seconds, since ?? read.seconds) };
  const days = await recordDay(trx, userId, "site", counted);
  await trx
    .updateTable("users")
    .set((eb) => ({
      posts_read: eb("posts_read", "+", counted.posts),
      read_seconds: eb("read_seconds", "+", counted.seconds),
      ...seen(days)(eb),
    }))
    .where("id", "=", userId)
    .execute();
}

// Levels look back RECENT_DAYS and the weekly mail one week; a few more are kept so a day is never
// cut short. The reads of the days cleared stay in their authors' totals.
export async function clearOldDays() {
  const before = sql<Date>`${TODAY} - ${RECENT_DAYS + 5}::integer`;
  await db.deleteFrom("user_days").where("day", "<", before).execute();
  await sql`
    WITH cleared AS (DELETE FROM user_reads WHERE day < ${before} RETURNING user_id, reads)
    UPDATE users SET older_reads = older_reads + old.reads
    FROM (SELECT user_id, sum(reads)::integer AS reads FROM cleared GROUP BY user_id) old
    WHERE users.id = old.user_id`.execute(db);
}

// ---- Impact (design §8.15)

// Floors someone just read for the first time count as read for their authors: public ones, not
// anonymous, not the reader's own. `floors` is an int4multirange. Leaves the authors' own rows in
// users alone: people reading each other's floors at once would wait for each other's.
export async function countReadsReceived(
  trx: Transaction<DB>,
  readerId: number,
  threadId: number,
  floors: string,
) {
  const authors = await trx
    .selectFrom("posts")
    .select(["author_id", sql<number>`count(*)::integer`.as("reads")])
    .where("thread_id", "=", threadId)
    .where(sql<boolean>`${floors}::int4multirange @> floor`)
    .where(isPublic("posts"))
    .where("anonymous", "=", false)
    .where("author_id", "<>", readerId)
    .groupBy("author_id")
    // In one order for everyone, so two readers of the same thread don't wait for each other.
    .orderBy("author_id")
    .execute();
  if (authors.length === 0) return;
  await trx
    .insertInto("user_reads")
    .values(
      authors.map((a) => ({
        user_id: a.author_id,
        day: TODAY,
        reads: a.reads,
      })),
    )
    .onConflict((oc) =>
      oc.columns(["user_id", "day"]).doUpdateSet({
        reads: sql<number>`user_reads.reads + excluded.reads`,
      }),
    )
    .execute();
}

// Hourly: how many people have read the floors of those read today, each reader once.
export async function recountPeopleReached() {
  await sql`
    UPDATE users SET people_reached = reached.people
    FROM (
      SELECT posts.author_id, count(DISTINCT thread_users.user_id)::integer AS people
      FROM posts
      JOIN thread_users ON thread_users.thread_id = posts.thread_id
        AND thread_users.read_floors @> posts.floor AND thread_users.user_id <> posts.author_id
      WHERE posts.author_id IN (SELECT user_id FROM user_reads
          WHERE day = ${TODAY})
        AND ${isPublic("posts")} AND NOT posts.anonymous
      GROUP BY posts.author_id
    ) reached
    WHERE users.id = reached.author_id AND users.people_reached <> reached.people`.execute(db);
}

// Posting, reacting or leaving a boost is being active the day it is done, also when it comes from
// the groups or a bot; for the stats, what comes through a bot was done in the groups. What an
// Agent does isn't the member being active (design §10.1).
export async function countActive(trx: Transaction<DB>, actor: Actor, at: RawBuilder<Date>) {
  if (actor.via === "agent") return;
  const where = actor.via === "web" ? "site" : "qq";
  if ((await recordDay(trx, actor.userId, where, undefined, at)) === 0) return;
  await trx
    .updateTable("users")
    .set((eb) => ({ days_visited: eb("days_visited", "+", 1) }))
    .where("id", "=", actor.userId)
    .execute();
}

// Member counts for the admin overview; bots and the owner aside.
export async function memberStats() {
  return db
    .selectFrom("users")
    .select((eb) => [
      eb.fn.countAll<number>().as("total"),
      eb.fn.countAll<number>().filterWhere("activated_at", "is not", null).as("activated"),
      eb.fn.countAll<number>().filterWhere("member_status", "=", "frozen").as("frozen"),
    ])
    .where("role", "not in", ["bot", "owner"])
    .executeTakeFirstOrThrow();
}

export async function countUserPosts(
  trx: Transaction<DB>,
  userId: number,
  { threads, posts }: { threads: number; posts: number },
) {
  await trx
    .updateTable("users")
    .set((eb) => ({
      thread_count: eb("thread_count", "+", threads),
      post_count: eb("post_count", "+", posts),
    }))
    .where("id", "=", userId)
    .execute();
}

// The public replies in a thread, in or out of their authors' counts as the thread goes public or
// stops being. Anonymous ones stay out, as countUserPosts leaves them.
export async function countThreadReplies(trx: Transaction<DB>, threadId: number, delta: 1 | -1) {
  await trx
    .updateTable("users")
    .from(
      trx
        .selectFrom("posts")
        .select(["author_id", sql<number>`count(*)::integer`.as("replies")])
        .where("thread_id", "=", threadId)
        .where("floor", ">", 1)
        .where(isPublic("posts"))
        .where("anonymous", "=", false)
        .groupBy("author_id")
        .as("r"),
    )
    .set((eb) => ({ post_count: eb("post_count", "+", eb("r.replies", "*", delta)) }))
    .whereRef("users.id", "=", "r.author_id")
    .execute();
}

export async function countLikes(trx: Transaction<DB>, userId: number, likes: number) {
  await trx
    .updateTable("users")
    .set((eb) => ({ like_received: eb("like_received", "+", likes) }))
    .where("id", "=", userId)
    .execute();
}
