import { testClient } from "hono/testing";
import { beforeAll, expect, test } from "vitest";
import { as, BROWSER, createUser, login, ownerSession } from "../../../test/fixtures.ts";
import { app } from "../../app.ts";
import { db } from "../../platform/db.ts";
import { saysAgent } from "./device.ts";

const api = testClient(app).api.v1;

const SIGNED = { "signature-agent": '"https://assistant.example"' };

let admin = as("");

beforeAll(async () => {
  admin = as(await login((await createUser("admin")).id));
  await api.boards.$post({ json: { slug: "agents", name: "助手" } }, admin);
});

type Who = { headers: Record<string, string> };

async function whoIsAt(who: Who) {
  const res = await api.me.$get({}, who);
  if (!res.ok) throw new Error(`status ${res.status}`);
  return (await res.json()).by;
}

async function post(who: Who) {
  const json = { board: "agents", title: "每天的摘要", content: { markdown: "正文" } };
  const res = await api.threads.$post({ json }, who);
  return res.ok ? "posted" : (await res.json()).error.code;
}

test("给请求签名的、不是浏览器的，是 AI 助手或脚本；鼠兜和平常的浏览器不是", () => {
  expect(saysAgent(BROWSER, SIGNED["signature-agent"])).toBe(true);
  for (const program of [undefined, "", "curl/8.9.1", "python-requests/2.32.5", "node"]) {
    expect(saysAgent(program, undefined)).toBe(true);
  }
  const headless = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 HeadlessChrome/158.0.0.0";
  expect(saysAgent(headless, undefined)).toBe(true);
  expect(saysAgent(BROWSER, undefined)).toBe(false);
  expect(saysAgent("Mousepocket/0.1.2 (Android 16; Xiaomi 17)", undefined)).toBe(false);
});

test("AI 助手的浏览器登录的，整次登录都按 Agent 算：发内容要 L3、标出来，做不了管理员的操作", async () => {
  const { id } = await createUser("user", 1);
  const assistant = as(await login(id, SIGNED));
  expect(await whoIsAt(assistant)).toBe("agent");
  expect(await post(assistant)).toBe("level_required");
  expect(await post(as(await login(id)))).toBe("posted");
  const sessions = await api.me.sessions.$get({}, assistant);
  if (!sessions.ok) throw new Error(`status ${sessions.status}`);
  const { items } = await sessions.json();
  expect(items.map((s) => [s.current, s.agent])).toEqual([
    [false, false],
    [true, true],
  ]);

  const staff = as(await login((await createUser("admin")).id, SIGNED));
  expect((await api.admin.risk.count.$get({}, staff)).status).toBe(403);
  const thread = await api.threads.$post(
    { json: { board: "agents", title: "助手发的帖子", content: { markdown: "正文" } } },
    staff,
  );
  if (!thread.ok) throw new Error(`status ${thread.status}`);
  const { id: made } = await thread.json();
  const floors = await api.threads[":id"].posts.$get(
    { param: { id: String(made) }, query: {} },
    admin,
  );
  if (!floors.ok) throw new Error(`status ${floors.status}`);
  expect((await floors.json()).items[0].via).toBe("agent");
});

test("平常登录的浏览器里，只有表明了的那几次请求按 Agent 算；站长用脚本管系统不受影响", async () => {
  const person = as(await login((await createUser()).id));
  expect(await whoIsAt({ headers: { ...person.headers, ...SIGNED } })).toBe("agent");
  expect(await whoIsAt({ headers: { ...person.headers, "user-agent": "curl/8.9.1" } })).toBe(
    "agent",
  );
  expect(await whoIsAt(person)).toBe("person");

  const owner = await ownerSession();
  expect(await whoIsAt({ headers: { ...owner.headers, "user-agent": "node" } })).toBe("person");
});

test("AI 助手登录激活账号，但不算本人来过", async () => {
  const { id } = await createUser();
  const visits = () =>
    db
      .selectFrom("users")
      .select(["activated_at", "last_seen_at", "days_visited"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
  await login(id, SIGNED);
  const { activated_at, ...rest } = await visits();
  expect(activated_at).not.toBeNull();
  expect(rest).toEqual({ last_seen_at: null, days_visited: 0 });
  await login(id);
  expect(await visits()).toMatchObject({ activated_at, days_visited: 1 });
});

test("AI 助手在浏览器里读过的，本人仍是未读，通知也还在", async () => {
  const { id } = await createUser();
  const person = as(await login(id));
  const assistant = as(await login(id, SIGNED));
  const json = { board: "agents", title: "有人回复的帖子", content: { markdown: "正文" } };
  const made = await api.threads.$post({ json }, person);
  if (!made.ok) throw new Error(`status ${made.status}`);
  const param = { id: String((await made.json()).id) };
  await api.threads[":id"].posts.$post({ param, json: { content: { markdown: "回复" } } }, admin);

  const floors: [number, number][] = [[1, 2]];
  const report = { param, json: { floors, seconds: 30 } };
  const unread = async () => {
    const res = await api.notifications["unread-count"].$get({}, person);
    if (!res.ok) throw new Error(`status ${res.status}`);
    return (await res.json()).count;
  };
  await db
    .updateTable("users")
    .set({ last_seen_at: new Date(Date.now() - 60_000) })
    .where("id", "=", id)
    .execute();
  expect((await api.threads[":id"].read.$post(report, assistant)).status).toBe(204);
  expect(await unread()).toBe(1);
  await api.threads[":id"].read.$post(report, person);
  expect(await unread()).toBe(0);
});
