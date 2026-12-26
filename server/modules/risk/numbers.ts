import { type Kysely, type RawBuilder, sql } from "kysely";
import type { DB } from "../../../db/types.ts";
import { db } from "../../platform/db.ts";
import { BUSY_THREADS, type Numbers, type Read } from "./rules.ts";

type Column = "target" | "thread_id";

// Different threads, floors or people among the requests they made themselves. Their Agents have
// limits of their own, and are counted apart: none of these is reached by what they were allowed.
function different(column: Column, which: RawBuilder<unknown>, interval: string) {
  return sql`(count(DISTINCT ${sql.ref(column)})
    FILTER (WHERE own AND ${which} AND at > now() - ${interval}::interval))::integer`;
}

function requests(which: RawBuilder<unknown>, interval: string) {
  return sql`(count(*) FILTER (WHERE ${which} AND at > now() - ${interval}::interval))::integer`;
}

const OPENED = sql`kind = 'thread' AND NOT ahead`;

// How someone has been reading up to now, a number for each rule, from the log. What came before
// their last case was cleared no longer counts.
export async function numbersOf(userId: number, executor: Kysely<DB> = db): Promise<Read[]> {
  const { rows } = await sql<Numbers & { genuine: boolean }>`
    WITH log AS (
      SELECT at, kind, target, thread_id, ahead, old, ip, NOT agent AS own,
        -- A login found to be an Agent's is one, wherever it is.
        genuine AND NOT agent AS genuine
      FROM access_log
      WHERE user_id = ${userId} AND status < 400 AND at > greatest(
        now() - interval '30 days',
        (SELECT max(cleared_at) FROM risk_cases WHERE risk_cases.user_id = ${userId}))
    )
    SELECT
      genuine,
      ${different("target", OPENED, "10 minutes")} AS threads_10m,
      ${different("target", OPENED, "1 hour")} AS threads_1h,
      ${different("target", OPENED, "1 day")} AS threads_1d,
      ${different("thread_id", sql`old`, "7 days")} AS old_7d,
      ${different("thread_id", sql`old`, "30 days")} AS old_30d,
      (count(DISTINCT date_trunc('hour', at)) FILTER (WHERE own AND ${OPENED}
        AND at > now() - interval '1 day'))::integer AS hours_1d,
      -- A carrier or a campus moves people between its addresses: those near each other are one.
      (count(DISTINCT network(set_masklen(ip, CASE family(ip) WHEN 4 THEN 24 ELSE 48 END)))
        FILTER (WHERE own AND at > now() - interval '1 day'))::integer AS networks_1d,
      ${different("target", sql`ahead`, "1 day")} AS ahead_1d,
      ${different("target", sql`kind = 'post'`, "1 hour")} AS posts_1h,
      ${different("target", sql`kind = 'post'`, "1 day")} AS posts_1d,
      ${different("target", sql`kind = 'user'`, "1 hour")} AS users_1h,
      ${different("target", sql`kind = 'user'`, "1 day")} AS users_1d,
      ${requests(sql`own AND kind = 'lookup'`, "1 day")} AS lookups_1d,
      ${requests(sql`own AND kind = 'list'`, "1 hour")} AS lists_1h,
      ${requests(sql`own AND kind = 'list'`, "1 day")} AS lists_1d,
      ${requests(sql`own`, "1 hour")} AS requests_1h,
      ${requests(sql`own`, "1 day")} AS requests_1d,
      (count(DISTINCT thread_id) FILTER (WHERE NOT own))::integer AS agent_threads_30d,
      ${requests(sql`NOT own`, "1 day")} AS agent_requests_1d
    FROM log
    GROUP BY genuine`.execute(executor);
  return rows.map(({ genuine, ...counts }) => ({
    genuine,
    // Over a day with little reading in it these two say nothing.
    numbers: counts.threads_1d < BUSY_THREADS ? { ...counts, hours_1d: 0, networks_1d: 0 } : counts,
  }));
}
