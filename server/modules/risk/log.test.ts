import { Hono } from "hono";
import { testClient } from "hono/testing";
import { sql } from "kysely";
import { beforeAll, describe, expect, test } from "vitest";
import { createApi } from "../../../app/api.server.ts";
import { as, createUser, login, nextQq } from "../../../test/fixtures.ts";
import { agentApp } from "../../agent/routes.ts";
import { app } from "../../app.ts";
import { db } from "../../platform/db.ts";
import type { AppEnv } from "../../platform/http.ts";
import { setGenuine } from "../auth/service.ts";
import { createBotToken } from "../auth/tokens.ts";
import { clearOldAccess, flushAccess, logAccess } from "./log.ts";
import type { Kind } from "./reads.ts";
import { AGENT_READS_PER_DAY } from "./rules.ts";

const api = testClient(app).api.v1;

// The server as main.ts puts it together, with a page that asks the API for a thread as it renders.
const server = new Hono<AppEnv>()
  .use(logAccess)
  .route("/", agentApp)
  .route("/", app)
  .get("*", async (c) => {
    const { viewer, sessionId, token } = c.var;
    const page = createApi(c.req.raw, { viewer, sessionId, token });
    await page.threads[":id"].posts.$get({ param: { id: String(thread) }, query: {} });
    return c.req.path.endsWith("/missing") ? c.text("没有", 404) : c.html("<p>页面</p>");
  });

let thread = 0;
const DEVICE = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/158.0.0.0 Safari/537.36";

let admin = as("");

async function newThread() {
  const res = await api.threads.$post(
    { json: { board: "log", title: "被看的帖子", content: { markdown: "正文" } } },
    admin,
  );
  if (!res.ok) throw new Error(`status ${res.status}`);
  return (await res.json()).id;
}

beforeAll(async () => {
  admin = as(await login((await createUser("admin")).id));
  await api.boards.$post({ json: { slug: "log", name: "日志" } }, admin);
  thread = await newThread();
});

async function person() {
  const { id } = await createUser("user", 3);
  const headers: Record<string, string> = {
    ...as(await login(id)).headers,
    "x-real-ip": "10.1.2.3",
    "user-agent": DEVICE,
  };
  return { id, headers };
}

async function logged(userId: number) {
  await flushAccess();
  return db
    .selectFrom("access_log")
    .select(["method", "path", "status", "kind", "target", "ahead", "token_id", "session_id"])
    .where("user_id", "=", userId)
    .orderBy("id")
    .execute();
}

function daysAgo(days: number) {
  return new Date(Date.now() - days * 86_400_000);
}

describe("访问日志", () => {
  test("登录的人打开的页面和调的接口各记一行，不带查询串和通行码；页面自己定时要的、访客的、页面在服务器里调的不记", async () => {
    const reader = await person();
    const { headers } = reader;
    const paths = [
      `/t/${thread}?floor=2`,
      `/t/${thread}/ab12cd34.data?_routes=routes/thread`,
      `/api/v1/threads/${thread}/posts?after=20`,
      `/api/v1/search?q=不该记下来的词`,
      "/api/v1/users/qq:12345",
      "/missing",
      "/api/v1/me",
      "/api/v1/notifications/unread-count",
    ];
    for (const path of paths) await (await server.request(path, { headers })).arrayBuffer();
    await server.request(`/api/v1/threads/${thread}/posts`, {
      headers: { ...headers, "sec-purpose": "prefetch" },
    });
    await server.request(`/api/v1/threads/${thread}/read`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ floors: [[1, 1]], seconds: 3 }),
    });
    const before = await db.selectFrom("access_log").select("id").execute();
    await (await server.request(`/t/${thread}`)).arrayBuffer();

    const target = String(thread);
    const rows = await logged(reader.id);
    expect(rows.map((r) => [r.path, r.kind, r.target, r.ahead])).toEqual([
      [`/t/${thread}`, "thread", target, false],
      [`/t/${thread}`, "thread", target, false],
      [`/api/v1/threads/${thread}/posts`, "thread", target, false],
      ["/api/v1/search", "list", null, false],
      ["/api/v1/users/qq:12345", null, null, false],
      ["/missing", null, null, false],
      [`/api/v1/threads/${thread}/posts`, "thread", target, true],
      [`/api/v1/threads/${thread}/read`, "read", target, false],
    ]);
    expect(rows.every((r) => r.session_id !== null && r.token_id === null)).toBe(true);
    const all = await db.selectFrom("access_log").select("id").execute();
    expect(all).toHaveLength(before.length + rows.length);
  });

  test("Agent 通过 MCP 读的，按它读了哪个帖子记，带着令牌；插件的不记", async () => {
    const owner = await person();
    const minted = await api.me.tokens.$post({ json: { name: "Codex", scopes: ["read"] } }, owner);
    if (!minted.ok) throw new Error(`status ${minted.status}`);
    const { token } = await minted.json();
    const res = await server.request("/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "user-agent": "codex-mcp-client/0.180.0",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "read_posts", arguments: { id: thread } },
      }),
    });
    expect(res.status).toBe(200);
    const [read, ...rest] = await logged(owner.id);
    expect(rest).toEqual([]);
    expect(read).toMatchObject({ kind: "thread", target: String(thread), session_id: null });
    expect(read.token_id).not.toBeNull();

    const { token: bot } = await createBotToken(
      { userId: owner.id, operatorId: null, tokenId: null, via: "web", ip: null, userAgent: null },
      { name: "插件", botQq: nextQq(), scopes: ["read"] },
    );
    await flushAccess();
    const before = await db.selectFrom("access_log").select("id").execute();
    await server.request(`/api/v1/threads/${thread}/posts`, {
      headers: { authorization: `Bearer ${bot}` },
    });
    await flushAccess();
    expect(await db.selectFrom("access_log").select("id").execute()).toHaveLength(before.length);
  });

  test("帖子当时旧不旧，记下来就不再变：后来有人回复，也还是翻过的旧帖；单独取楼层的也认得出是哪个帖子", async () => {
    const reader = await person();
    const quiet = await newThread();
    const active = (ago: string) =>
      db
        .updateTable("threads")
        .set({ last_post_at: sql<Date>`now() - ${ago}::interval` })
        .where("id", "=", quiet)
        .execute();
    await active("8 days");
    for (const path of [`/threads/${quiet}/posts`, await floorOf(quiet), `/threads/${thread}`]) {
      await (await server.request(`/api/v1${path}`, reader)).arrayBuffer();
    }
    await flushAccess();
    await active("0 days");
    const rows = await db
      .selectFrom("access_log")
      .select(["kind", "thread_id", "old"])
      .where("user_id", "=", reader.id)
      .orderBy("id")
      .execute();
    expect(rows).toEqual([
      { kind: "thread", thread_id: quiet, old: true },
      { kind: "post", thread_id: quiet, old: true },
      { kind: "thread", thread_id: thread, old: false },
    ]);
  });

  test("过了 30 天的清掉；有没处理的风控记录的人的、记录里的留着，记录处理完半年后才清", async () => {
    const [{ id }, watched] = [await person(), await person()];
    const row = { user_agent: "", method: "GET", path: "/", status: 200 };
    const found = await db
      .insertInto("risk_cases")
      .values({ user_id: id, status: "cleared", cleared_at: daysAgo(35) })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db.insertInto("risk_cases").values({ user_id: watched.id, status: "watched" }).execute();
    await db
      .insertInto("access_log")
      .values([
        { ...row, user_id: watched.id, at: daysAgo(40), target: "没处理的" },
        { ...row, user_id: id, at: daysAgo(36), target: "那条记录里的" },
        { ...row, user_id: id, at: daysAgo(34), target: "之后的" },
        { ...row, user_id: id, at: daysAgo(29), target: "最近的" },
      ])
      .execute();
    const left = async () => {
      await clearOldAccess();
      const rows = await db
        .selectFrom("access_log")
        .select("target")
        .where("user_id", "in", [id, watched.id])
        .orderBy("at")
        .execute();
      return rows.map((r) => r.target);
    };
    expect(await left()).toEqual(["没处理的", "那条记录里的", "最近的"]);
    await db
      .updateTable("risk_cases")
      .set({ cleared_at: daysAgo(181) })
      .where("id", "=", found.id)
      .execute();
    await db
      .updateTable("access_log")
      .set({ at: daysAgo(182) })
      .where("target", "=", "那条记录里的")
      .execute();
    expect(await left()).toEqual(["没处理的", "最近的"]);
  });
});

describe("读楼层的快慢", () => {
  test("一分钟最多 120 次，过了要等；App 预先加载的另外数", async () => {
    const { id, headers } = await person();
    const floors = (extra: Record<string, string> = {}) =>
      app.request(`/api/v1/threads/${thread}/posts`, { headers: { ...headers, ...extra } });
    for (let i = 0; i < 120; i++) expect((await floors()).status).toBe(200);
    const refused = await floors();
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await floors({ "sec-purpose": "prefetch" })).status).toBe(200);

    // So is what comes from the app itself, which has more room.
    const phone = as(await login(id));
    const { max } = await db
      .selectFrom("sessions")
      .select((eb) => eb.fn.max("id").as("max"))
      .where("user_id", "=", id)
      .executeTakeFirstOrThrow();
    await setGenuine(max);
    for (let i = 0; i < 121; i++) expect((await floors(phone.headers)).status).toBe(200);
  });

  test("Agent 一天读满不同的帖子后，换哪个接口取新的都要等到明天，读过的还能读；本人在网页上看不受影响", async () => {
    const agent = await agentOf(await person());
    const [half, over] = [await newThread(), await newThread()];
    // Today's so far, from before the server was started.
    await agent.read([thread, ...others(AGENT_READS_PER_DAY.thread - 2)], "thread");
    // One that is turned down doesn't take back what another was given meanwhile.
    const together = [`/threads/${half}/lottery/entries`, `/threads/${half}`].map(agent.get);
    expect(await Promise.all(together)).toEqual([404, 200]);
    for (const path of [`/threads/${over}`, `/threads/${over}/posts`, await floorOf(over)]) {
      expect(await agent.get(path)).toBe(429);
    }
    for (const path of [`/threads/${half}/posts`, `/threads/${thread}`, await floorOf(thread)]) {
      expect(await agent.get(path)).toBe(200);
    }
    const own = await app.request(`/api/v1/threads/${over}/posts`, agent.owner);
    expect(own.status).toBe(200);
  });

  test("Agent 翻列表、找人、看主页一天也有上限，什么都没读到的不算，满了提示明天恢复", async () => {
    const { id: someone } = await createUser();
    for (const [kind, failed, last, over] of [
      ["list", "/search", "/search?q=夏令营", "/threads"],
      ["lookup", "/users/search", "/users/search?q=鼠", "/users?q=鼠"],
      ["user", "/users/999999999", `/users/${someone}`, `/users/${someone - 1}`],
    ] as const) {
      const agent = await agentOf(await person());
      await agent.read(others(AGENT_READS_PER_DAY[kind] - 1), kind);
      expect(await agent.get(failed)).toBeGreaterThanOrEqual(400);
      expect(await agent.get(last)).toBe(200);
      const refused = await app.request(`/api/v1${over}`, agent);
      expect(refused.status).toBe(429);
      expect(await refused.text()).toContain("明天恢复");
    }
  });
});

async function floorOf(id: number) {
  const { id: floor } = await db
    .selectFrom("posts")
    .select("id")
    .where("thread_id", "=", id)
    .executeTakeFirstOrThrow();
  return `/posts/${floor}`;
}

// IDs of no thread or person there is.
function others(count: number) {
  return Array.from({ length: count }, (_, i) => 900_000 + i);
}

async function agentOf(owner: Awaited<ReturnType<typeof person>>) {
  const minted = await api.me.tokens.$post({ json: { name: "Agent", scopes: ["read"] } }, owner);
  if (!minted.ok) throw new Error(`status ${minted.status}`);
  const { id, token } = await minted.json();
  const headers = { authorization: `Bearer ${token}` };
  return {
    owner,
    headers,
    get: async (path: string) => (await app.request(`/api/v1${path}`, { headers })).status,
    read: (targets: number[], kind: Kind) =>
      db
        .insertInto("access_log")
        .values(
          targets.map((target) => ({
            user_id: owner.id,
            at: new Date(),
            user_agent: "",
            token_id: id,
            agent: true,
            method: "GET",
            path: "",
            status: 200,
            kind,
            target: String(target),
            thread_id: kind === "thread" ? target : null,
          })),
        )
        .execute(),
  };
}
