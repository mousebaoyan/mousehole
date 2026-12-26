import { createMiddleware } from "hono/factory";
import { isoDay } from "../../platform/beijing.ts";
import { db } from "../../platform/db.ts";
import { env } from "../../platform/env.ts";
import { AppError } from "../../platform/errors.ts";
import { type AppEnv, askedAhead } from "../../platform/http.ts";
import { rateLimit } from "../../platform/rate-limit.ts";
import { agentsToday, type Reading } from "./log.ts";
import { whatIsRead } from "./reads.ts";
import { AGENT_READS_PER_DAY, APP_ROOM } from "./rules.ts";

// Limits that hold before the rules (rules.ts) have seen anything, for whatever reads.ts lists.

// How many threads and floors one person is given a minute: many times what anyone looks at, but no
// program empties the forum in the minute before the rules see it at work.
const PER_MINUTE = 120;

type Counted = keyof typeof AGENT_READS_PER_DAY;
const COUNTED: Record<Counted, string> = {
  thread: "阅读的帖子",
  user: "查看的个人主页",
  list: "翻看的列表和搜索结果",
  lookup: "查找成员的次数",
};

// What each member's Agents have read today, with tokens and in browsers together, and in how many
// requests: counted here as it is asked for, so that many asking at once don't slip past. The log has
// what was read before the server started.
type Read = Record<Counted, Map<string, number>>;
const days = new Map<number, { day: string; read: Promise<Read> }>();

function readToday(userId: number) {
  const day = isoDay(new Date());
  const held = days.get(userId);
  if (held?.day === day) return held.read;
  const read = loaded(userId);
  days.set(userId, { day, read });
  // Not kept when it couldn't be read, or they would be shut out until tomorrow.
  read.catch(() => days.delete(userId));
  return read;
}

async function loaded(userId: number) {
  const read: Read = { thread: new Map(), user: new Map(), list: new Map(), lookup: new Map() };
  add(read, await agentsToday(userId));
  return read;
}

function add(read: Read, rows: Reading[]) {
  for (const { id, kind, target } of rows) {
    if (kind === null || kind === "read") continue;
    read[kind === "post" ? "thread" : kind].set(target ?? `logged ${id}`, 1);
  }
}

// More of what was read today turns out to have been an Agent's.
export async function countToo(userId: number, rows: Reading[]) {
  add(await readToday(userId), rows);
}

function assertWithin(read: Map<string, number>, what: Counted) {
  const limit = AGENT_READS_PER_DAY[what];
  if (read.size < limit) return;
  const midnight = Date.parse(`${isoDay(new Date())}T24:00:00+08:00`);
  throw new AppError(
    429,
    "rate_limited",
    `今天通过 Agent ${COUNTED[what]}已达上限（${limit}），明天恢复。持续批量获取论坛内容会导致账号被封禁`,
    { retryAfter: Math.ceil((midnight - Date.now()) / 1000) },
  );
}

// The thread a floor is in: read by either name, it is the same thread.
async function threadOf(postId: string | null) {
  const post = await db
    .selectFrom("posts")
    .select("thread_id")
    .where("id", "=", Number(postId))
    .executeTakeFirst();
  return post ? String(post.thread_id) : null;
}

// Lists and lookups are of nothing in particular: each counts.
let asked = 0;

// For people and for Agents, which read it in a browser as they would an answer to a program: how to
// go on, and what comes of not saying so (design §10.2).
function askWho() {
  return new AppError(
    403,
    "reader_unsaid",
    `请先确认是否由本人浏览：${env.PUBLIC_URL}/who。AI 助手请改用 MCP 或令牌接入：${env.PUBLIC_URL}/agent.md`,
  );
}

// In front of the whole API, also for what a page asks for as it is rendered.
export const pace = createMiddleware<AppEnv>(async (c, next) => {
  const { viewer, token } = c.var;
  const given = viewer && token?.kind !== "bot" ? whatIsRead(c.req.method, c.req.path) : null;
  if (!viewer || !given || given.kind === "read") return next();
  if (viewer.by === "unsaid" && c.req.method === "GET") throw askWho();
  const { kind, target } = given;
  if (kind === "thread" || kind === "post") {
    // The app fetches ahead for the rows in sight, which mustn't keep anyone from opening one.
    const ahead = askedAhead(c) ? "ahead:" : "";
    const [app, room] = viewer.by === "app" ? ["app:", APP_ROOM] : ["", 1];
    rateLimit(`floors:${app}${ahead}${viewer.id}`, PER_MINUTE * room, 60_000);
  }
  if (viewer.by !== "agent") return next();
  const what = kind === "post" ? "thread" : kind;
  const key = (kind === "post" ? await threadOf(target) : target) ?? `asked ${++asked}`;
  const read = (await readToday(viewer.id))[what];
  if (!read.has(key)) assertWithin(read, what);
  read.set(key, (read.get(key) ?? 0) + 1);
  await next();
  if (c.res.status < 400) return;
  // This one gave nothing after all, though another at the same time may have.
  const others = (read.get(key) ?? 1) - 1;
  if (others === 0) read.delete(key);
  else read.set(key, others);
});
