import { createMiddleware } from "hono/factory";
import { sql } from "kysely";
import type { Token, Viewer } from "../../platform/access.ts";
import { db } from "../../platform/db.ts";
import { type AppEnv, clientIp } from "../../platform/http.ts";

// What signed-in people and their Agents ask of the forum, a row a request (design §10.2): what the
// rules count, and what a ban is shown to rest on. Gathered in memory and written every few seconds.

// Kept this long; those a case holds on to until long after it is cleared, should the same person
// come up again.
const KEEP_DAYS = 30;
const KEEP_CLEARED_DAYS = 180;

type Kind = "thread" | "post" | "user" | "read";
type Access = {
  user_id: number;
  at: Date;
  ip: string | null;
  user_agent: string;
  session_id: number | null;
  token_id: number | null;
  method: string;
  path: string;
  status: number;
  kind: Kind | null;
  target: string | null;
  ahead: boolean;
};

let waiting: Access[] = [];

// Asked for by the pages and the app of their own accord, all day long.
const UNASKED =
  /^\/(?:__manifest|api\/v1\/(?:stream|threads\/\d+\/stream|notifications\/unread-count|me))$/;

// What a request gives to read, by its path; a page's data has its page's.
const READS: [RegExp, Kind][] = [
  [/^\/t\/(\d+)(?:\/\w+)?$/, "thread"],
  [/^\/api\/v1\/threads\/(\d+)(?:\/posts)?$/, "thread"],
  [/^\/api\/v1\/posts\/(\d+)(?:\/replies)?$/, "post"],
  [/^\/u\/(\d+)$/, "user"],
  [/^\/api\/v1\/users\/(\d+|qq:\d+)$/, "user"],
];
const READING_REPORT = /^\/api\/v1\/threads\/(\d+)\/read$/;

function whatIsRead(method: string, path: string): [Kind, string] | null {
  if (method === "POST") {
    const report = READING_REPORT.exec(path);
    return report && ["read", report[1]];
  }
  if (method !== "GET") return null;
  for (const [pattern, kind] of READS) {
    const found = pattern.exec(path);
    if (found) return [kind, found[1]];
  }
  return null;
}

export function recordAccess(
  who: { viewer: Viewer | null; sessionId: number | null; token: Token | null },
  request: { method: string; path: string; ahead?: boolean },
  status: number,
  from: { ip: string | null; userAgent: string | undefined },
) {
  const path = request.path.replace(/\.data$/, "");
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
    method: request.method,
    path: path.slice(0, 200),
    status,
    kind: read?.[0] ?? null,
    target: read?.[1] ?? null,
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
      ahead: c.req.header("sec-purpose") === "prefetch",
    },
    c.res.status,
    { ip: clientIp(c), userAgent: c.req.header("user-agent") },
  );
});

const AT_ONCE = 1000;

// Writes them out; returns whose they were.
export async function flushAccess() {
  const rows = waiting;
  waiting = [];
  for (let i = 0; i < rows.length; i += AT_ONCE) {
    await db
      .insertInto("access_log")
      .values(rows.slice(i, i + AT_ONCE))
      .execute();
  }
  return [...new Set(rows.map((r) => r.user_id))];
}

export async function clearOldAccess() {
  await db
    .deleteFrom("access_log")
    .where("case_id", "is", null)
    .where("at", "<", sql<Date>`now() - make_interval(days => ${KEEP_DAYS})`)
    .execute();
  await db
    .deleteFrom("access_log")
    .where("case_id", "in", (eb) =>
      eb
        .selectFrom("risk_cases")
        .select("id")
        .where("cleared_at", "<", sql<Date>`now() - make_interval(days => ${KEEP_CLEARED_DAYS})`),
    )
    .execute();
}
