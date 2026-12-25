import { sql } from "kysely";
import { TODAY } from "../../platform/beijing.ts";
import { db } from "../../platform/db.ts";
import { daysAgo, GUEST } from "./recording.ts";
import type { Range } from "./service.ts";

// How 鼠兜 does on people's phones (design §6.8, §10.1). Who uses it shows in the visits; the rest
// it tells of itself, a day at a time, under names of its own.

export type AppDay = {
  // Of the app that day, which may have been updated since.
  version: string;
  counts: Record<string, number>;
  times: Record<string, number[]>;
  switches: string[];
  crashes: { at: number; frozen: boolean; trace: string }[];
};

// A reminder this many seconds late was held back by the phone; the app goes by the same.
const LATE = 600;
const CRASHES_SHOWN = 30;

// All of the day so far, in place of what was told of it before.
export async function recordAppDay(
  login: { userId: number; sessionId: number },
  phone: { android: string; phone: string },
  day: string,
  { crashes, counts, times, ...told }: AppDay,
) {
  const row = {
    ...told,
    ...phone,
    counts: JSON.stringify(counts),
    times: JSON.stringify(times),
    crashes: JSON.stringify(crashes),
  };
  await db
    .insertInto("app_days")
    .values({ user_id: login.userId, session_id: login.sessionId, day, ...row })
    .onConflict((oc) => oc.columns(["user_id", "session_id", "day", "version"]).doUpdateSet(row))
    .execute();
}

export async function forgetAppDays(userId: number) {
  await db.deleteFrom("app_days").where("user_id", "=", userId).execute();
}

const BY_APP = sql<boolean>`v.user_agent LIKE '%Mousepocket/%'`;

// Members and guests who opened the app, on each day of the range and of the one before it.
async function daily(range: Range) {
  const { rows } = await sql<{ day: string; members: number; guests: number }>`
    SELECT d.day::text AS day, count(DISTINCT v.user_id)::integer AS members,
      count(v.ip) FILTER (WHERE ${GUEST})::integer AS guests
    FROM (
      SELECT generate_series(${daysAgo(2 * range - 1)}, ${TODAY}, interval '1 day')::date AS day
    ) d
    LEFT JOIN visits v ON v.day = d.day AND ${BY_APP}
    GROUP BY d.day ORDER BY d.day`.execute(db);
  return rows;
}

// How many members that makes over the range, and over the one before it.
async function reach(range: Range) {
  const recent = sql<boolean>`v.day > ${daysAgo(range)}`;
  const { rows } = await sql<{ now: number; before: number }>`
    SELECT count(DISTINCT v.user_id) FILTER (WHERE ${recent})::integer AS now,
      count(DISTINCT v.user_id) FILTER (WHERE NOT ${recent})::integer AS before
    FROM visits v WHERE v.day > ${daysAgo(2 * range)} AND ${BY_APP}`.execute(db);
  return rows[0];
}

// Every phone the app was opened on by a member, the latest first, with what it told of reminders,
// the background and crashes; null when it told nothing, as before 0.2.0 or with that turned off.
async function phones(range: Range) {
  const { rows } = await sql<{
    user_id: number;
    phone: string;
    android: string;
    version: string;
    last_day: string;
    days: number;
    told: {
      rang: number;
      late: number;
      latest: number | null;
      watched: number;
      cut_off: number;
      crashes: number;
      switches: string[];
    } | null;
  }>`
    WITH opened AS (
      SELECT v.user_id, v.day, m.app[1] AS version, m.app[2] AS android, m.app[3] AS phone
      FROM visits v CROSS JOIN LATERAL regexp_match(v.user_agent,
        'Mousepocket/(\\d{1,4}\\.\\d{1,4}\\.\\d{1,4}) \\(Android ([^;]+); ([^)]+)\\)') m(app)
      WHERE v.day > ${daysAgo(range)} AND v.user_id IS NOT NULL AND ${BY_APP} AND m.app IS NOT NULL
    ), phones AS (
      SELECT user_id, phone, max(day) AS last_day, count(DISTINCT day)::integer AS days,
        (array_agg(version ORDER BY day DESC, ${inOrder("version")} DESC))[1] AS version,
        (array_agg(android ORDER BY day DESC))[1] AS android
      FROM opened GROUP BY user_id, phone
    ), told AS (
      SELECT a.user_id, a.phone, json_build_object(
        'rang', sum(r.rang), 'late', sum(r.late), 'latest', max(r.latest),
        'watched', coalesce(sum((a.counts->>'watch')::integer), 0),
        'cut_off', coalesce(sum((a.counts->>'cut_off')::integer), 0),
        'crashes', sum(jsonb_array_length(a.crashes)),
        'switches', (array_agg(to_json(a.switches)
          ORDER BY a.day DESC, ${inOrder("a.version")} DESC))[1]) AS told
      FROM app_days a CROSS JOIN LATERAL (
        SELECT count(*) AS rang, count(*) FILTER (WHERE s::integer > ${LATE}) AS late,
          max(s::integer) AS latest
        FROM jsonb_array_elements_text(a.times->'reminder') s
      ) r
      WHERE a.day > ${daysAgo(range)}
      GROUP BY a.user_id, a.phone
    )
    SELECT user_id, phone, android, version, last_day::text AS last_day, days, told
    FROM phones LEFT JOIN told USING (user_id, phone)
    ORDER BY phones.last_day DESC, days DESC, user_id, phone`.execute(db);
  return rows;
}

// 0.10.0 comes after 0.9.0.
function inOrder(version: string) {
  return sql`string_to_array(${sql.ref(version)}, '.')::integer[]`;
}

// How often each thing happened, and to how many people.
async function counted(range: Range) {
  const { rows } = await sql<{ name: string; count: number; people: number }>`
    SELECT c.key AS name, sum(c.value::integer) AS count,
      count(DISTINCT a.user_id)::integer AS people
    FROM app_days a CROSS JOIN LATERAL jsonb_each_text(a.counts) c
    WHERE a.day > ${daysAgo(range)}
    GROUP BY c.key ORDER BY 2 DESC, 1`.execute(db);
  return rows;
}

// How long each thing took: half of them longer than the median, one in ten longer than `slow`.
// Starting is also told apart by version, as that is what a change to the app may slow down.
async function timed(range: Range) {
  const { rows } = await sql<{
    name: string;
    version: string | null;
    count: number;
    median: number;
    slow: number;
  }>`
    SELECT t.key AS name, a.version, count(*)::integer AS count,
      percentile_disc(0.5) WITHIN GROUP (ORDER BY ms::integer) AS median,
      percentile_disc(0.9) WITHIN GROUP (ORDER BY ms::integer) AS slow
    FROM app_days a CROSS JOIN LATERAL jsonb_each(a.times) t
      CROSS JOIN LATERAL jsonb_array_elements_text(t.value) ms
    WHERE a.day > ${daysAgo(range)}
    GROUP BY GROUPING SETS ((t.key), (t.key, a.version))
    HAVING t.key = 'start' OR a.version IS NULL
    ORDER BY 3 DESC, 1, ${inOrder("a.version")} DESC`.execute(db);
  return rows;
}

// Where the app ended by itself or stopped answering, the latest first; the same place once.
async function broken(range: Range) {
  const { rows } = await sql<{
    version: string;
    frozen: boolean;
    trace: string;
    count: number;
    last_at: number;
    user_ids: number[];
    phones: string[];
  }>`
    SELECT a.version, (c->>'frozen')::boolean AS frozen, c->>'trace' AS trace,
      count(*)::integer AS count, max((c->>'at')::bigint) AS last_at,
      array_agg(DISTINCT a.user_id) AS user_ids, array_agg(DISTINCT a.phone) AS phones
    FROM app_days a CROSS JOIN LATERAL jsonb_array_elements(a.crashes) c
    WHERE a.day > ${daysAgo(range)}
    GROUP BY 1, 2, 3 ORDER BY last_at DESC LIMIT ${CRASHES_SHOWN}`.execute(db);
  return rows;
}

export async function getAppStats(range: Range) {
  const [days, members, used, counts, times, crashes] = await Promise.all([
    daily(range),
    reach(range),
    phones(range),
    counted(range),
    timed(range),
    broken(range),
  ]);
  return { days, members, phones: used, counts, times, crashes };
}
