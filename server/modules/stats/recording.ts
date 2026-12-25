import { type RawBuilder, sql, type Transaction } from "kysely";
import type { DB } from "../../../db/types.ts";
import { db } from "../../platform/db.ts";
import { deviceSummary } from "../auth/device.ts";
import { dayOf, dayStart, TODAY } from "../../platform/beijing.ts";
import { recordRun } from "../../platform/schedule.ts";

// What the admin's stats (design §10.1) are made of, recorded as it happens. Days are Beijing
// days; bots and the owner aren't people here.

export const PEOPLE = sql<boolean>`users.role NOT IN ('bot', 'owner')`;

// Active days and members' visits are kept this long, enough for a year's monthly actives;
// guests' visits for a season.
const KEEP_DAYS = 400;
const GUEST_DAYS = 90;
// What phones told of the app (app.ts).
export const APP_DAYS = 90;

// Where someone was active that day: on the site, or in the groups (speaking there, content
// archived from there, or acting through the bot). A day already marked for the place isn't
// written again.
export async function recordActive(
  trx: Transaction<DB>,
  userIds: number[],
  day: RawBuilder<Date>,
  where: "site" | "qq",
) {
  await sql`INSERT INTO active_days AS a (user_id, day, ${sql.ref(where)})
    SELECT unnest(${userIds}::integer[]), ${day}, true
    ON CONFLICT (user_id, day) DO UPDATE SET ${sql.ref(where)} = true
    WHERE NOT ${sql.ref(`a.${where}`)}`.execute(trx);
}

// ---- Visits and bytes sent: counted in memory and written once a minute, to the day it is then.

export type Sent = "page" | "api" | "image" | "asset";

let sent = { page: 0, api: 0, image: 0, asset: 0 };

type Visit = {
  ip: string;
  user_agent: string;
  user_id: number | null;
  views: number;
  referrer: string | null;
  landing: string;
};

let visits = new Map<string, Visit>();

export function recordSent(kind: Sent, bytes: number) {
  sent[kind] += bytes;
}

// A page opened. `referrer` is the host of another site it was opened from, `landing` its path;
// the day keeps the first of each.
export function recordVisit(visit: Omit<Visit, "views">) {
  const userAgent = visit.user_agent.slice(0, 500);
  const key = `${visit.ip} ${visit.user_id ?? ""} ${userAgent}`;
  const known = visits.get(key);
  if (known) {
    known.views++;
    known.referrer ??= visit.referrer;
  } else {
    visits.set(key, { ...visit, user_agent: userAgent, views: 1 });
  }
}

export async function flushVisits() {
  const opened = [...visits.values()];
  const bytes = sent;
  visits = new Map();
  sent = { page: 0, api: 0, image: 0, asset: 0 };
  if (opened.length > 0) {
    await sql`
      INSERT INTO visits AS v (day, ip, user_agent, user_id, views, referrer, landing)
      SELECT ${TODAY}, * FROM unnest(
        ${opened.map((o) => o.ip)}::inet[],
        ${opened.map((o) => o.user_agent)}::text[],
        ${opened.map((o) => o.user_id)}::integer[],
        ${opened.map((o) => o.views)}::integer[],
        ${opened.map((o) => o.referrer)}::text[],
        ${opened.map((o) => o.landing)}::text[])
      ON CONFLICT (day, ip, user_agent, user_id) DO UPDATE
      SET views = v.views + excluded.views, referrer = coalesce(v.referrer, excluded.referrer)
    `.execute(db);
  }
  await sql`
    INSERT INTO daily_stats AS s (day, page_bytes, api_bytes, image_bytes, asset_bytes)
    VALUES (${TODAY}, ${bytes.page}, ${bytes.api}, ${bytes.image}, ${bytes.asset})
    ON CONFLICT (day) DO UPDATE
    SET page_bytes = coalesce(s.page_bytes, 0) + excluded.page_bytes,
      api_bytes = coalesce(s.api_bytes, 0) + excluded.api_bytes,
      image_bytes = coalesce(s.image_bytes, 0) + excluded.image_bytes,
      asset_bytes = coalesce(s.asset_bytes, 0) + excluded.asset_bytes`.execute(db);
}

// ---- Someone's visits, for the owner to check who used an account (design §10.1).

const VISITS_PAGE = 50;
const OTHERS = 20;

// Newest first; `next` is the offset of the following page.
export async function listVisits(userId: number, offset: number) {
  const rows = await db
    .selectFrom("visits")
    .select([sql<string>`day::text`.as("day"), "ip", "user_agent", "views"])
    .where("user_id", "=", userId)
    .orderBy("day", "desc")
    .orderBy("views", "desc")
    .offset(offset)
    .limit(VISITS_PAGE)
    .execute();
  return {
    items: rows.map((v) => ({ ...v, device: deviceSummary(v.user_agent) })),
    next: rows.length === VISITS_PAGE ? offset + VISITS_PAGE : null,
  };
}

// The other accounts seen at the addresses someone used, those sharing the most first.
export async function othersAtAddresses(userId: number) {
  const { rows } = await sql<{ user_id: number; ips: string[] }>`
    SELECT v.user_id, array_agg(DISTINCT host(v.ip) ORDER BY host(v.ip)) AS ips
    FROM visits v
    WHERE v.ip IN (SELECT ip FROM visits WHERE user_id = ${userId}) AND v.user_id <> ${userId}
    GROUP BY v.user_id
    ORDER BY count(DISTINCT v.ip) DESC, max(v.day) DESC, v.user_id
    LIMIT ${OTHERS}`.execute(db);
  return rows;
}

// A guest is an address and browser nobody signed in from that day, which leaves out the pages
// people opened before logging in.
export const GUEST = sql<boolean>`v.user_id IS NULL AND NOT EXISTS (
  SELECT 1 FROM visits m
  WHERE m.day = v.day AND m.ip = v.ip AND m.user_agent = v.user_agent AND m.user_id IS NOT NULL)`;

// Hourly: the reading and visits of today and yesterday, and of the days since it last ran, as
// user_days and guests' visits are kept only for a time; and today's member counts.
export async function summarizeDays() {
  const since = sql<Date>`least(${TODAY} - 1,
    (SELECT ${dayOf(sql`ran_at`)} FROM job_runs WHERE name = 'daily_stats'))`;
  await sql`INSERT INTO daily_stats (day, read_seconds, posts_read)
    SELECT d.day, sum(d.read_seconds), sum(d.posts_read)
    FROM user_days d JOIN users ON users.id = d.user_id
    WHERE d.day >= ${since} AND ${PEOPLE}
    GROUP BY d.day
    ON CONFLICT (day) DO UPDATE
    SET read_seconds = excluded.read_seconds, posts_read = excluded.posts_read`.execute(db);
  await sql`INSERT INTO daily_stats (day, guests, guest_views, member_views)
    SELECT v.day, count(*) FILTER (WHERE ${GUEST}),
      coalesce(sum(v.views) FILTER (WHERE ${GUEST}), 0),
      coalesce(sum(v.views) FILTER (WHERE v.user_id IS NOT NULL AND ${PEOPLE}), 0)
    FROM visits v LEFT JOIN users ON users.id = v.user_id
    WHERE v.day >= ${since}
    GROUP BY v.day
    ON CONFLICT (day) DO UPDATE
    SET guests = excluded.guests, guest_views = excluded.guest_views,
      member_views = excluded.member_views`.execute(db);
  await sql`INSERT INTO daily_stats (day, members, activated)
    SELECT ${TODAY}, count(*), count(*) FILTER (WHERE activated_at IS NOT NULL)
    FROM users WHERE member_status = 'member' AND ${PEOPLE}
    ON CONFLICT (day) DO UPDATE
    SET members = excluded.members, activated = excluded.activated`.execute(db);
  await recordRun(db, "daily_stats", sql<Date>`now()`);
}

// The day this many days before today.
export function daysAgo(days: number) {
  return sql<Date>`${TODAY} - ${days}::integer`;
}

// Beijing midnight at the start of the last `days` days, today included.
export function startOf(days: number) {
  return dayStart(daysAgo(days - 1));
}

export async function clearOldStats() {
  await db.deleteFrom("active_days").where("day", "<=", daysAgo(KEEP_DAYS)).execute();
  await db
    .deleteFrom("visits")
    .where((eb) =>
      eb.or([
        eb("day", "<=", daysAgo(KEEP_DAYS)),
        eb.and([eb("user_id", "is", null), eb("day", "<=", daysAgo(GUEST_DAYS))]),
      ]),
    )
    .execute();
  await db.deleteFrom("app_days").where("day", "<=", daysAgo(APP_DAYS)).execute();
}
