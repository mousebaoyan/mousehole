import { createMiddleware } from "hono/factory";
import { sql, type Transaction } from "kysely";
import type { DB } from "../../../db/types.ts";
import type { Token, Viewer } from "../../platform/access.ts";
import { dayStart, TODAY } from "../../platform/beijing.ts";
import { db } from "../../platform/db.ts";
import { type AppEnv, askedAhead, clientIp } from "../../platform/http.ts";
import { pagePath } from "../../platform/page-path.ts";
import { isApp } from "../auth/device.ts";
import { type Kind, whatIsRead } from "./reads.ts";

// What signed-in people and their Agents ask of the forum, a row a request (design §10.2): what the
// rules count, and what a ban is shown to rest on. Gathered in memory and written every few seconds.

// Kept this long, or while there is an open case of whoever asked; and what a case rests on until
// long after it is cleared, should the same person come up again.
const KEEP_DAYS = 30;
const KEEP_CLEARED_DAYS = 180;

type Access = {
  user_id: number;
  at: Date;
  ip: string | null;
  user_agent: string;
  session_id: number | null;
  token_id: number | null;
  agent: boolean;
  genuine: boolean;
  method: string;
  path: string;
  status: number;
  kind: Kind | null;
  target: string | null;
  ahead: boolean;
};

let waiting: Access[] = [];
// Whose requests were written since the rules last looked, each with the logins they read by
// themselves in a browser, where the forum can ask who is there.
let unjudged = new Map<number, Set<number>>();

// Writing, and finding that a login is an Agent's, go one at a time, so that no request is written
// as the person's once it is.
let turn: Promise<unknown> = Promise.resolve();

function inTurn<T>(work: () => Promise<T>) {
  const done = turn.then(work);
  turn = done.catch(() => undefined);
  return done;
}

// Asked for by the pages and the app of their own accord, all day long.
const UNASKED =
  /^\/(?:__manifest|api\/v1\/(?:stream|threads\/\d+\/stream|notifications\/unread-count|me))$/;

export function recordAccess(
  who: { viewer: Viewer | null; sessionId: number | null; token: Token | null },
  request: { method: string; path: string; ahead?: boolean },
  status: number,
  from: { ip: string | null; userAgent: string | undefined },
) {
  const path = pagePath(request.path);
  // The plugin's requests aren't anyone's reading.
  if (!who.viewer || who.token?.kind === "bot" || UNASKED.test(path)) return;
  const read = status < 400 ? whatIsRead(request.method, path) : null;
  waiting.push({
    user_id: who.viewer.id,
    at: new Date(),
    ip: from.ip,
    user_agent: from.userAgent?.slice(0, 500) ?? "",
    session_id: who.sessionId,
    token_id: who.token?.id ?? null,
    agent: who.viewer.by === "agent",
    genuine: who.viewer.by === "app",
    method: request.method,
    path: path.slice(0, 200),
    status,
    kind: read?.kind ?? null,
    target: read?.target ?? null,
    ahead: request.ahead ?? false,
  });
}

// For the outer server, whose requests come from outside: what a page asks the API for as it is
// rendered isn't logged again.
export const logAccess = createMiddleware<AppEnv>(async (c, next) => {
  await next();
  recordAccess(
    c.var,
    {
      method: c.req.method,
      path: c.req.path,
      // The app says so of threads it fetches for the rows in sight (design §6.8).
      ahead: askedAhead(c),
    },
    c.res.status,
    { ip: clientIp(c), userAgent: c.req.header("user-agent") },
  );
});

const AT_ONCE = 1000;

// Of which thread or person, a floor counting as the thread it is in.
const WHAT = sql<string | null>`coalesce(thread_id::text, target)`;

function threadOf({ kind, target }: Access) {
  if (kind === "post") {
    return sql<number | null>`(SELECT thread_id FROM posts WHERE id = ${Number(target)})`;
  }
  return kind === "thread" ? Number(target) : null;
}

// As it is by now: a reply that comes later would make it look read while it was new.
function wasOld(access: Access) {
  const thread = threadOf(access);
  if (thread === null) return false;
  return sql<boolean>`coalesce((SELECT last_post_at < ${access.at}::timestamptz - interval '7 days'
    FROM threads WHERE id = ${thread}), false)`;
}

// Also of one that was on its way as its login was found to be an Agent's.
function byAgent({ agent, session_id }: Access) {
  if (agent || session_id === null) return agent;
  return sql<boolean>`EXISTS (SELECT FROM sessions WHERE id = ${session_id} AND reader = 'agent')`;
}

async function write() {
  const rows = waiting;
  waiting = [];
  for (let i = 0; i < rows.length; i += AT_ONCE) {
    await db
      .insertInto("access_log")
      .values(
        rows.slice(i, i + AT_ONCE).map((r) => ({
          ...r,
          agent: byAgent(r),
          thread_id: threadOf(r),
          old: wasOld(r),
        })),
      )
      .execute();
  }
  for (const { user_id, session_id, agent, kind, user_agent } of rows) {
    const logins = unjudged.get(user_id) ?? new Set();
    unjudged.set(user_id, logins);
    if (session_id === null || agent || kind === null || kind === "read") continue;
    if (!isApp(user_agent)) logins.add(session_id);
  }
}

// Everything asked for so far is in the log once this is done.
export function flushAccess() {
  return inTurn(write);
}

// Writes them out; returns whose they were, since the last time this was asked.
export async function readersSince() {
  await flushAccess();
  const readers = unjudged;
  unjudged = new Map();
  return readers;
}

// `find` has a login be an Agent's from here on, with all it has read.
export function findAgent<T>(find: () => Promise<T>) {
  return inTurn(async () => {
    await write();
    return find();
  });
}

export type Reading = { id: string; kind: Kind | null; target: string | null };

// Everything a login read is an Agent's; returns what of it is from today and wasn't before.
export async function countAsAgent(trx: Transaction<DB>, sessionId: number): Promise<Reading[]> {
  const rows = await trx
    .updateTable("access_log")
    .set({ agent: true })
    .where("session_id", "=", sessionId)
    .where("agent", "=", false)
    .returning([
      sql<string>`id::text`.as("id"),
      sql<Kind | null>`kind`.as("kind"),
      WHAT.as("target"),
      sql<boolean>`status < 400 AND at >= ${dayStart(TODAY)}`.as("counts"),
    ])
    .execute();
  return rows.filter((r) => r.counts);
}

// What members' Agents have read today, from before the server was started, say.
export async function agentsToday(userId: number): Promise<Reading[]> {
  // Also what was read a moment ago.
  await flushAccess();
  return db
    .selectFrom("access_log")
    .select([sql<string>`id::text`.as("id"), sql<Kind | null>`kind`.as("kind"), WHAT.as("target")])
    .where("user_id", "=", userId)
    .where("agent", "=", true)
    .where("status", "<", 400)
    .where("at", ">=", dayStart(TODAY))
    .execute();
}

export async function clearOldAccess() {
  await db
    .deleteFrom("access_log")
    .where("at", "<", sql<Date>`now() - make_interval(days => ${KEEP_DAYS})`)
    .where(
      sql<boolean>`NOT EXISTS (SELECT FROM risk_cases
        WHERE risk_cases.user_id = access_log.user_id AND (cleared_at IS NULL
          OR access_log.at <= cleared_at
            AND cleared_at > now() - make_interval(days => ${KEEP_CLEARED_DAYS})))`,
    )
    .execute();
}
