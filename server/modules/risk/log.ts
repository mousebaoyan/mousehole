import { createMiddleware } from "hono/factory";
import { sql } from "kysely";
import type { Token, Viewer } from "../../platform/access.ts";
import { db } from "../../platform/db.ts";
import { type AppEnv, clientIp } from "../../platform/http.ts";
import { pagePath } from "../../platform/page-path.ts";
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
      ahead: c.req.header("sec-purpose") === "prefetch",
    },
    c.res.status,
    { ip: clientIp(c), userAgent: c.req.header("user-agent") },
  );
});

const AT_ONCE = 1000;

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

// Writes them out; returns whose they were.
export async function flushAccess() {
  const rows = waiting;
  waiting = [];
  for (let i = 0; i < rows.length; i += AT_ONCE) {
    await db
      .insertInto("access_log")
      .values(
        rows.slice(i, i + AT_ONCE).map((r) => ({ ...r, thread_id: threadOf(r), old: wasOld(r) })),
      )
      .execute();
  }
  return [...new Set(rows.map((r) => r.user_id))];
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
