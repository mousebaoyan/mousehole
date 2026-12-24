import { Hono } from "hono";
import { testClient } from "hono/testing";
import { beforeAll, describe, expect, test } from "vitest";
import { createApi } from "../../../app/api.server.ts";
import { as, createUser, login, nextQq } from "../../../test/fixtures.ts";
import { agentApp } from "../../agent/routes.ts";
import { app } from "../../app.ts";
import { db } from "../../platform/db.ts";
import type { AppEnv } from "../../platform/http.ts";
import { createBotToken } from "../auth/tokens.ts";
import { clearOldAccess, flushAccess, logAccess } from "./log.ts";
import { AGENT_READS_PER_DAY } from "./pace.ts";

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

beforeAll(async () => {
  const admin = as(await login((await createUser("admin")).id));
  await api.boards.$post({ json: { slug: "log", name: "日志" } }, admin);
  const res = await api.threads.$post(
    { json: { board: "log", title: "被看的帖子", content: { markdown: "正文" } } },
    admin,
  );
  if (!res.ok) throw new Error(`status ${res.status}`);
  thread = (await res.json()).id;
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

describe("访问日志", () => {
  test("登录的人打开的页面和调的接口各记一行，不带查询串；页面自己定时要的、访客的、页面在服务器里调的不记", async () => {
    const reader = await person();
    const { headers } = reader;
    const paths = [
      `/t/${thread}?floor=2`,
      `/t/${thread}.data?_routes=routes/thread`,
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
      ["/api/v1/search", null, null, false],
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

  test("过了 30 天的清掉；风控记录用到的留着，记录处理完半年后才清", async () => {
    const { id } = await person();
    const old = {
      user_id: id,
      at: new Date(Date.now() - 31 * 86_400_000),
      user_agent: "",
      method: "GET",
      path: "/",
      status: 200,
    };
    const found = await db
      .insertInto("risk_cases")
      .values({ user_id: id, status: "banned" })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("access_log")
      .values([old, { ...old, case_id: found.id }])
      .execute();
    await clearOldAccess();
    const left = await db
      .selectFrom("access_log")
      .select("case_id")
      .where("user_id", "=", id)
      .execute();
    expect(left).toEqual([{ case_id: found.id }]);

    await db
      .updateTable("risk_cases")
      .set({ status: "cleared", cleared_at: new Date(Date.now() - 181 * 86_400_000) })
      .where("id", "=", found.id)
      .execute();
    await clearOldAccess();
    const none = await db.selectFrom("access_log").select("id").where("user_id", "=", id).execute();
    expect(none).toEqual([]);
  });
});

describe("读楼层的快慢", () => {
  test("一分钟最多 120 次，过了要等；App 预先加载的另外数", async () => {
    const { headers } = await person();
    const floors = (extra: Record<string, string> = {}) =>
      app.request(`/api/v1/threads/${thread}/posts`, { headers: { ...headers, ...extra } });
    for (let i = 0; i < 120; i++) expect((await floors()).status).toBe(200);
    const refused = await floors();
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await floors({ "sec-purpose": "prefetch" })).status).toBe(200);
  });

  test("Agent 一天读满不同的帖子后，新的要等到明天，读过的还能读；本人在网页上看不受影响", async () => {
    const owner = await person();
    const minted = await api.me.tokens.$post({ json: { name: "Agent", scopes: ["read"] } }, owner);
    if (!minted.ok) throw new Error(`status ${minted.status}`);
    const { id, token } = await minted.json();
    const read = (target: number) => ({
      user_id: owner.id,
      at: new Date(),
      user_agent: "",
      token_id: id,
      method: "GET",
      path: "",
      status: 200,
      kind: "thread" as const,
      target: String(target),
    });
    await db
      .insertInto("access_log")
      .values(Array.from({ length: AGENT_READS_PER_DAY }, (_, i) => read(900_000 + i)))
      .execute();
    const headers = { authorization: `Bearer ${token}` };
    const floors = () => app.request(`/api/v1/threads/${thread}/posts`, { headers });
    const refused = await floors();
    expect(refused.status).toBe(429);
    expect(await refused.text()).toContain("明天恢复");
    const own = await app.request(`/api/v1/threads/${thread}/posts`, { headers: owner.headers });
    expect(own.status).toBe(200);
    await db.insertInto("access_log").values(read(thread)).execute();
    expect((await floors()).status).toBe(200);
  });
});
