import { type ExpressionBuilder, sql } from "kysely";
import type { DB } from "../../../db/types.ts";
import { db } from "../../platform/db.ts";
import { othersAtAddresses } from "../stats/recording.ts";
import { userBriefs } from "../users/service.ts";
import { deviceSummary } from "../auth/device.ts";
import { factsFrom, type Row } from "./facts.ts";
import { THREAD_ID } from "./numbers.ts";
import type { Tripped } from "./rules.ts";
import { caseNotFound } from "./service.ts";

// What a case rests on, for the admins who judge an appeal (design §10.2).

async function caseRow(id: number) {
  const found = await db
    .selectFrom("risk_cases")
    .innerJoin("users", "users.id", "risk_cases.user_id")
    .select([
      "risk_cases.id",
      "user_id",
      "users.qq",
      "status",
      sql<Tripped[]>`tripped`.as("tripped"),
      "opened_at",
      "updated_at",
      "cleared_at",
      "trusted",
      // Where the case before it ended, from which on this one counts.
      sql<Date | null>`(SELECT max(earlier.cleared_at) FROM risk_cases earlier
        WHERE earlier.user_id = risk_cases.user_id AND earlier.id < risk_cases.id)`.as("since"),
    ])
    .where("risk_cases.id", "=", id)
    .executeTakeFirst();
  if (!found) throw caseNotFound();
  return found;
}

type CaseRow = Awaited<ReturnType<typeof caseRow>>;

// The log of a case: what a ban held on to, and while someone is only watched, what is there of
// them.
function logOf({ id, user_id, status, since }: CaseRow) {
  return (eb: ExpressionBuilder<DB, "access_log">) =>
    status === "watched"
      ? eb.and([
          eb("access_log.user_id", "=", user_id),
          eb("access_log.case_id", "is", null),
          ...(since === null ? [] : [eb("access_log.at", ">", since)]),
        ])
      : eb("access_log.case_id", "=", id);
}

const IP = sql<string | null>`host(access_log.ip)`;

async function rowsOf(found: CaseRow): Promise<Row[]> {
  return db
    .selectFrom("access_log")
    .leftJoin("threads", (join) => join.on("threads.id", "=", THREAD_ID))
    .select([
      "at",
      "access_log.kind",
      "target",
      "ahead",
      sql<boolean>`coalesce(threads.last_post_at < at - interval '7 days', false)`.as("old"),
      sql<boolean>`token_id IS NOT NULL`.as("agent"),
      IP.as("ip"),
      sql<
        string | null
      >`network(set_masklen(ip, CASE family(ip) WHEN 4 THEN 24 ELSE 48 END))::text`.as("network"),
      "method",
    ])
    .where(logOf(found))
    .where("access_log.status", "<", 400)
    .orderBy("at")
    .orderBy("access_log.id")
    .execute();
}

const DEVICES = 60;

// Each login, token and address it came by, those with the most requests first.
async function devicesOf(found: CaseRow) {
  const rows = await db
    .selectFrom("access_log")
    .leftJoin("api_tokens", "api_tokens.id", "access_log.token_id")
    .select([
      "access_log.session_id",
      "api_tokens.name as token",
      IP.as("ip"),
      "access_log.user_agent",
      sql<Date>`min(access_log.at)`.as("first"),
      sql<Date>`max(access_log.at)`.as("last"),
      sql<number>`count(*)::integer`.as("requests"),
      sql<number>`(count(DISTINCT target) FILTER (WHERE kind = 'thread' AND NOT ahead))::integer`.as(
        "threads",
      ),
    ])
    .where(logOf(found))
    .groupBy(["access_log.session_id", "api_tokens.name", "access_log.ip", "access_log.user_agent"])
    .orderBy("requests", "desc")
    .limit(DEVICES)
    .execute();
  return rows.map((r) => ({ ...r, device: deviceSummary(r.user_agent) }));
}

const LOGINS = 20;

// How they logged in lately: a code or a link takes their own QQ, a mailed one their mailbox.
async function loginsOf(userId: number) {
  const rows = await db
    .selectFrom("audit_logs")
    .select([
      "created_at",
      sql<string | null>`host(ip)`.as("ip"),
      sql<string>`coalesce(user_agent, '')`.as("user_agent"),
      sql<"code" | "link" | "email">`data->>'method'`.as("method"),
      sql<number | null>`(data->>'session')::integer`.as("session_id"),
    ])
    .where("actor_id", "=", userId)
    .where("action", "=", "auth.login")
    .orderBy("id", "desc")
    .limit(LOGINS)
    .execute();
  return rows.map((r) => ({ ...r, device: deviceSummary(r.user_agent) }));
}

async function notesOf(id: number) {
  const rows = await db
    .selectFrom("risk_notes")
    .select(["id", "author_id", "action", "text", "created_at"])
    .where("case_id", "=", id)
    .orderBy("id")
    .execute();
  const user = await userBriefs(rows.flatMap((r) => (r.author_id === null ? [] : [r.author_id])));
  return rows.map(({ author_id, ...note }) => ({
    ...note,
    author: author_id === null ? null : user(author_id),
  }));
}

// Everything on a case's page but the requests themselves. Opening it takes it off the count
// beside the menu.
export async function getCase(id: number) {
  const found = await caseRow(id);
  const [rows, devices, logins, notes, others, earlier] = await Promise.all([
    rowsOf(found),
    devicesOf(found),
    loginsOf(found.user_id),
    notesOf(id),
    othersAtAddresses(found.user_id),
    db
      .selectFrom("risk_cases")
      .select(["id", "status", "opened_at"])
      .where("user_id", "=", found.user_id)
      .where("id", "<>", id)
      .orderBy("id", "desc")
      .execute(),
    db
      .updateTable("risk_cases")
      .set({ seen_at: sql<Date>`now()` })
      .where("id", "=", id)
      .where("seen_at", "is", null)
      .execute(),
  ]);
  const user = await userBriefs([found.user_id, ...others.map((o) => o.user_id)]);
  const { user_id, qq, since: _since, ...rest } = found;
  return {
    ...rest,
    user: { ...user(user_id), qq },
    facts: factsFrom(rows),
    devices,
    logins,
    notes,
    others: others.map((o) => user(o.user_id)),
    earlier,
  };
}

const PAGE = 100;

// The requests, newest first; with a thread's title where one was read. `threads`: only those that
// opened one.
export async function listRequests(
  id: number,
  filter: { cursor?: number; threads: boolean },
  limit = PAGE,
) {
  const found = await caseRow(id);
  let query = db
    .selectFrom("access_log")
    .leftJoin("api_tokens", "api_tokens.id", "access_log.token_id")
    .leftJoin("threads", (join) => join.on("threads.id", "=", THREAD_ID))
    .select([
      "access_log.id",
      "access_log.at",
      IP.as("ip"),
      "access_log.user_agent",
      "api_tokens.name as token",
      "access_log.method",
      "access_log.path",
      "access_log.status",
      "access_log.kind",
      "access_log.target",
      "access_log.ahead",
      "threads.title",
    ])
    .where(logOf(found))
    .orderBy("access_log.id", "desc")
    .limit(limit);
  if (filter.threads) {
    query = query.where("access_log.kind", "=", "thread").where("access_log.ahead", "=", false);
  }
  if (filter.cursor !== undefined) query = query.where("access_log.id", "<", filter.cursor);
  const rows = await query.execute();
  const last = rows.at(-1);
  return {
    items: rows.map((r) => ({ ...r, device: deviceSummary(r.user_agent) })),
    next_cursor: rows.length === limit && last ? last.id : null,
  };
}
