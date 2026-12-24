import { type RawBuilder, sql } from "kysely";
import { db } from "../../platform/db.ts";
import { BUSY_THREADS, type Numbers } from "./rules.ts";

// The thread a row of the log is about. Others may name a person by QQ number, which is no ID.
export const THREAD_ID = sql<number | null>`CASE WHEN access_log.kind IN ('thread', 'read')
  THEN access_log.target::integer END`;

const OPENED = sql<boolean>`opened`;
const OLD = sql<boolean>`old`;
const AHEAD = sql<boolean>`ahead`;
const BY_HAND = sql<boolean>`NOT agent`;

function within(interval: string) {
  return sql<boolean>`at > now() - ${interval}::interval`;
}

// Different threads, floors or people among these requests.
function different(which: RawBuilder<boolean>, interval: string) {
  return sql<number>`(count(DISTINCT target) FILTER (WHERE ${which} AND ${within(interval)}))::integer`;
}

function requests(which: RawBuilder<boolean>, interval: string) {
  return sql<number>`(count(*) FILTER (WHERE ${which} AND ${within(interval)}))::integer`;
}

// How someone has been reading up to now, a number for each rule, from the log. What came before
// their last case was cleared no longer counts.
export async function numbersOf(userId: number): Promise<Numbers> {
  const { rows } = await sql<Numbers>`
    WITH log AS (
      SELECT at, access_log.kind, target, ahead, ip, token_id IS NOT NULL AS agent,
        coalesce(access_log.kind = 'thread' AND NOT ahead AND token_id IS NULL, false) AS opened,
        coalesce(threads.last_post_at < at - interval '7 days', false) AS old
      FROM access_log
      LEFT JOIN threads ON threads.id = ${THREAD_ID}
      WHERE user_id = ${userId} AND access_log.status < 400 AND at > greatest(
        now() - interval '30 days',
        (SELECT max(cleared_at) FROM risk_cases WHERE risk_cases.user_id = ${userId}))
    ),
    counts AS (
      SELECT
        ${different(OPENED, "10 minutes")} AS threads_10m,
        ${different(OPENED, "1 hour")} AS threads_1h,
        ${different(OPENED, "1 day")} AS threads_1d,
        ${different(OLD, "7 days")} AS old_7d,
        ${different(OLD, "30 days")} AS old_30d,
        (count(DISTINCT date_trunc('hour', at)) FILTER (WHERE ${OPENED}
          AND ${within("1 day")}))::integer AS hours,
        -- A carrier or a campus moves people between its addresses: those near each other are one.
        (count(DISTINCT network(set_masklen(ip, CASE family(ip) WHEN 4 THEN 24 ELSE 48 END)))
          FILTER (WHERE ${BY_HAND} AND ${within("1 day")}))::integer AS networks,
        ${different(AHEAD, "1 day")} AS ahead_1d,
        ${different(sql`kind = 'post'`, "1 hour")} AS posts_1h,
        ${different(sql`kind = 'user'`, "1 hour")} AS users_1h,
        ${different(sql`kind = 'user'`, "1 day")} AS users_1d,
        ${requests(BY_HAND, "1 hour")} AS requests_1h,
        ${requests(BY_HAND, "1 day")} AS requests_1d,
        ${requests(sql`agent`, "1 day")} AS agent_requests_1d
      FROM log
    )
    SELECT counts.*,
      CASE WHEN threads_1d >= ${BUSY_THREADS} THEN hours ELSE 0 END AS hours_1d,
      CASE WHEN threads_1d >= ${BUSY_THREADS} THEN networks ELSE 0 END AS networks_1d
    FROM counts`.execute(db);
  return rows[0];
}
