import { createMiddleware } from "hono/factory";
import { sql } from "kysely";
import { dayStart, TODAY } from "../../platform/beijing.ts";
import { db } from "../../platform/db.ts";
import { AppError } from "../../platform/errors.ts";
import type { AppEnv } from "../../platform/http.ts";
import { rateLimit } from "../../platform/rate-limit.ts";

// How fast floors go out to one person: many times what anyone looks at, but no program empties the
// forum before the rules (rules.ts) have seen it at work.
const PER_MINUTE = 120;

// Different threads and floors a member's Agents may read in a day. Past that they are told to come
// back tomorrow, long before a rule bans anyone.
export const AGENT_READS_PER_DAY = 300;

// In front of the routes that give floors, also for what a page asks for as it is rendered.
export const pace = createMiddleware<AppEnv>(async (c, next) => {
  const { viewer, token } = c.var;
  if (c.req.method === "GET" && viewer && token?.kind !== "bot") {
    // The app fetches ahead for the rows in sight, which mustn't keep anyone from opening one.
    const ahead = c.req.header("sec-purpose") === "prefetch" ? "ahead:" : "";
    rateLimit(`floors:${ahead}${viewer.id}`, PER_MINUTE, 60_000);
    if (token) await assertAgentWithinDay(viewer.id, c.req.param("id") ?? "");
  }
  return next();
});

// One read before may be read again.
async function assertAgentWithinDay(userId: number, target: string) {
  const { read, again, left } = await db
    .selectFrom("access_log")
    .select([
      sql<number>`(count(DISTINCT (kind, target)))::integer`.as("read"),
      sql<boolean>`coalesce(bool_or(target = ${target}), false)`.as("again"),
      sql<number>`ceil(extract(epoch FROM ${dayStart(TODAY)} + interval '1 day' - now()))::integer`.as(
        "left",
      ),
    ])
    .where("user_id", "=", userId)
    .where("token_id", "is not", null)
    .where("kind", "in", ["thread", "post"])
    .where("status", "=", 200)
    .where("at", ">=", dayStart(TODAY))
    .executeTakeFirstOrThrow();
  if (read < AGENT_READS_PER_DAY || again) return;
  throw new AppError(
    429,
    "rate_limited",
    `今天通过 Agent 阅读的帖子已达上限（${AGENT_READS_PER_DAY} 个），明天恢复。持续批量获取论坛内容会导致账号被封禁`,
    { retryAfter: left },
  );
}
