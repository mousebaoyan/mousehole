import { testClient } from "hono/testing";
import { sql } from "kysely";
import { beforeAll, expect, test } from "vitest";
import { as, BROWSER, createUser, login } from "../../../test/fixtures.ts";
import { app } from "../../app.ts";
import type { By } from "../../platform/access.ts";
import { db } from "../../platform/db.ts";
import { recordAccess } from "./log.ts";
import { AGENT_READS_PER_DAY, RULES } from "./rules.ts";
import { watchReaders } from "./service.ts";

const api = testClient(app).api.v1;

let threads: number[] = [];

beforeAll(async () => {
  const admin = as(await login((await createUser("admin")).id));
  await api.boards.$post({ json: { slug: "asking", name: "问一下" } }, admin);
  for (const title of ["第一个帖子", "第二个帖子"]) {
    const json = { board: "asking", title, content: { markdown: "正文" } };
    const res = await api.threads.$post({ json }, admin);
    if (!res.ok) throw new Error(`status ${res.status}`);
    threads = [...threads, (await res.json()).id];
  }
});

type Login = { userId: number; sessionId: number; who: ReturnType<typeof as> };

async function signIn(userId: number): Promise<Login> {
  const who = as(await login(userId));
  const res = await api.me.sessions.$get({}, who);
  if (!res.ok) throw new Error(`status ${res.status}`);
  const current = (await res.json()).items.find((s) => s.current);
  if (!current) throw new Error("no session");
  return { userId, sessionId: current.id, who };
}

async function person(role: "user" | "moderator" = "user") {
  return signIn((await createUser(role)).id);
}

let lastThread = 800_000;

// As the server logs a page or a request to the API.
function asks(
  { userId, sessionId }: Login,
  path: string,
  { userAgent = BROWSER, by = "person" }: { userAgent?: string; by?: By } = {},
) {
  const viewer = {
    id: userId,
    role: "user" as const,
    level: 1,
    member_status: "member" as const,
    restriction: null,
    by,
  };
  recordAccess({ viewer, sessionId, token: null }, { method: "GET", path }, 200, {
    ip: "10.0.0.1",
    userAgent,
  });
}

// Opens so many threads they haven't before.
function opens(who: Login, count: number, how?: { userAgent?: string; by?: By }) {
  for (let i = 0; i < count; i++) asks(who, `/t/${++lastThread}`, how);
}

async function reads({ who }: Login, thread: number) {
  const res = await api.threads[":id"].$get({ param: { id: String(thread) } }, who);
  return res.ok ? "read" : (await res.json()).error;
}

async function whoIsAt({ who }: Login) {
  const res = await api.me.$get({}, who);
  if (!res.ok) throw new Error(`status ${res.status}`);
  return (await res.json()).by;
}

function says({ who }: Login, reader: "person" | "agent") {
  return api.me.reader.$put({ json: { reader } }, who);
}

async function caseOf(userId: number) {
  const found = await db
    .selectFrom("risk_cases")
    .select(["id", "status"])
    .where("user_id", "=", userId)
    .executeTakeFirst();
  if (!found) return null;
  const notes = await db
    .selectFrom("risk_notes")
    .select(["action", "text"])
    .where("case_id", "=", found.id)
    .orderBy("id")
    .execute();
  return { status: found.status, notes: notes.map((n) => `${n.action} ${n.text}`) };
}

const NEARLY = RULES.threads_10m.watch ?? 0;

test("翻得不像真人的先问：确认前取不到内容，说是本人的接着看，一天内不再问", async () => {
  const keen = await person();
  opens(keen, NEARLY - 1);
  await watchReaders();
  expect(await reads(keen, threads[0])).toBe("read");

  opens(keen, 1);
  await watchReaders();
  expect(await whoIsAt(keen)).toBe("unsaid");
  const refused = await reads(keen, threads[0]);
  expect(refused).toMatchObject({ code: "reader_unsaid" });
  expect(JSON.stringify(refused)).toContain("/agent.md");

  await says(keen, "person");
  expect(await reads(keen, threads[0])).toBe("read");
  opens(keen, 5);
  await watchReaders();
  expect(await reads(keen, threads[1])).toBe("read");

  await db
    .updateTable("sessions")
    .set({ reader_since: sql<Date>`now() - interval '25 hours'` })
    .where("id", "=", keen.sessionId)
    .execute();
  opens(keen, 1);
  await watchReaders();
  expect(await whoIsAt(keen)).toBe("unsaid");
});

// How much of what a login asked for counts as the person's own.
async function asPerson({ sessionId }: Login) {
  const { count } = await db
    .selectFrom("access_log")
    .select(sql<number>`count(*)::integer`.as("count"))
    .where("session_id", "=", sessionId)
    .where("agent", "=", false)
    .executeTakeFirstOrThrow();
  return count;
}

test("说是 AI 助手的，这次登录读过的都改按 Agent 算，限额接着数；本人另外登录的照常看", async () => {
  const assistant = await person();
  opens(assistant, NEARLY);
  await watchReaders();
  // Read before it was asked, and not in the log yet.
  opens(assistant, AGENT_READS_PER_DAY.thread - NEARLY - 1);
  await says(assistant, "agent");

  expect(await reads(assistant, threads[0])).toBe("read");
  expect(await reads(assistant, threads[1])).toMatchObject({ code: "rate_limited" });
  expect(await reads(await signIn(assistant.userId), threads[1])).toBe("read");
  // One that was on its way meanwhile, taken for the person's as it came in.
  opens(assistant, 1);
  await watchReaders();
  expect(await asPerson(assistant)).toBe(0);

  // Only a new login is a person's again.
  await says(assistant, "person");
  expect(await whoIsAt(assistant)).toBe("agent");
  expect(await caseOf(assistant.userId)).toEqual({
    status: "watched",
    notes: [
      expect.stringMatching(/^watch 10 分钟内打开的不同帖子/),
      "note 已请 TA 确认是本人还是 AI 助手",
      "note 在 Chrome · Windows 上确认由 AI 助手浏览，此次登录改按 Agent 计算",
    ],
  });
});

test("请求自己表明过、已经按 Agent 数过的，整次登录改算时不再数一遍", async () => {
  const assistant = await person();
  const signed = { "signature-agent": '"https://assistant.example"' };
  // Each time counts, as there is nothing to tell one from another by.
  const looksUp = async (times: number) => {
    const statuses = new Set<number>();
    for (let i = 0; i < times; i++) {
      const headers = { ...assistant.who.headers, ...signed };
      statuses.add((await api.users.search.$get({ query: { q: "鼠鼠" } }, { headers })).status);
      asks(assistant, "/api/v1/users/search", { by: "agent" });
    }
    return statuses;
  };
  await looksUp(AGENT_READS_PER_DAY.lookup - 5);
  await says(assistant, "agent");
  expect(await looksUp(5)).toEqual(new Set([200]));
  expect(await looksUp(1)).toEqual(new Set([429]));
});

test("换一处登录说是 AI 助手，本人翻过的不会从头计", async () => {
  const crawler = await person();
  opens(crawler, NEARLY);
  await watchReaders();
  await says(crawler, "person");
  await says(await signIn(crawler.userId), "agent");
  opens(crawler, NEARLY);
  await watchReaders();
  expect(await caseOf(crawler.userId)).toMatchObject({ status: "banned" });
});

test("说是本人还接着翻过封禁线的，封禁；问过什么、怎么答的都在记录里", async () => {
  const crawler = await person();
  opens(crawler, NEARLY);
  await watchReaders();
  await says(crawler, "person");
  opens(crawler, NEARLY);
  await watchReaders();
  expect(await caseOf(crawler.userId)).toEqual({
    status: "banned",
    notes: [
      expect.stringMatching(/^watch/),
      "note 已请 TA 确认是本人还是 AI 助手",
      "note 在 Chrome · Windows 上确认由本人浏览",
      expect.stringMatching(/^ban 10 分钟内打开的不同帖子/),
    ],
  });
});

test("不问的：版主、鼠兜里的登录、处理时选了信任的人；Agent 读得多也不问本人", async () => {
  const moderator = await person("moderator");
  opens(moderator, NEARLY);
  const phone = await person();
  opens(phone, NEARLY, { userAgent: "Mousepocket/0.1.2 (Android 16; Xiaomi 17)" });
  const trusted = await person();
  await db
    .insertInto("risk_cases")
    .values({
      user_id: trusted.userId,
      status: "cleared",
      cleared_at: sql<Date>`now() - interval '1 day'`,
      trusted: true,
    })
    .execute();
  opens(trusted, NEARLY);
  const busy = await person();
  opens(busy, RULES.agent_threads_30d.watch ?? 0, { by: "agent" });
  opens(busy, 1);
  await watchReaders();

  for (const quiet of [moderator, phone, trusted, busy]) {
    expect(await whoIsAt(quiet)).toBe("person");
  }
  expect(await caseOf(busy.userId)).toMatchObject({ status: "watched" });
});
