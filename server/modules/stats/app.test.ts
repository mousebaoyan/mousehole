import { testClient } from "hono/testing";
import { sql } from "kysely";
import { beforeAll, describe, expect, test } from "vitest";
import { as, createUser, login } from "../../../test/fixtures.ts";
import { app } from "../../app.ts";
import { isoDay } from "../../platform/beijing.ts";
import { db } from "../../platform/db.ts";
import { clearOldStats } from "./recording.ts";

const api = testClient(app).api.v1;
const days = api.me.phone.days;

const dayAgo = (n: number) => isoDay(new Date(Date.now() - n * 86_400_000));
const agent = (version: string, phone = "Xiaomi 17") =>
  `Mousepocket/${version} (Android 16; ${phone})`;

const NOTHING = { counts: {}, times: {}, switches: [], crashes: [] };

let admin = as("");
beforeAll(async () => {
  admin = as(await login((await createUser("admin")).id));
});

// Someone signed in on a phone, with the app of that version.
async function onPhone(version: string, phone?: string) {
  const { id } = await createUser();
  const { headers } = as(await login(id));
  return { id, headers: { ...headers, "user-agent": agent(version, phone) } };
}

const opened = (userId: number | null, day: string, userAgent: string, ip = "10.1.0.1") =>
  db
    .insertInto("visits")
    .values({ day, ip, user_agent: userAgent, user_id: userId, views: 1, landing: "/" })
    .execute();

async function stats() {
  const res = await api.admin.stats.app.$get({ query: { range: "7" } }, admin);
  if (!res.ok) throw new Error(`status ${res.status}`);
  return res.json();
}

describe("鼠兜的使用数据", () => {
  test("同一天再发来就换掉，更新当天的新旧版本各一行；关掉后全部删除", async () => {
    const { id, headers } = await onPhone("0.2.1");
    const put = (day: string, version: string, opens: number) =>
      days[":day"].$put(
        { param: { day }, json: { ...NOTHING, version, counts: { opened: opens } } },
        { headers },
      );
    expect((await put(dayAgo(0), "0.2.0", 1)).status).toBe(204);
    await put(dayAgo(0), "0.2.0", 3);
    await put(dayAgo(0), "0.2.1", 2);
    const kept = () =>
      db
        .selectFrom("app_days")
        .select(["version", "phone", "android", "counts"])
        .where("user_id", "=", id)
        .orderBy("version")
        .execute();
    expect(await kept()).toEqual([
      { version: "0.2.0", phone: "Xiaomi 17", android: "16", counts: { opened: 3 } },
      { version: "0.2.1", phone: "Xiaomi 17", android: "16", counts: { opened: 2 } },
    ]);

    expect((await days.$delete({}, { headers })).status).toBe(204);
    expect(await kept()).toEqual([]);
  });

  test("只收鼠兜发来的、最近 90 天的，名字里写不进内容", async () => {
    const { headers } = await onPhone("0.2.0");
    const status = async (day: string, told: object, from = headers["user-agent"]) => {
      const json = { ...NOTHING, version: "0.2.0", ...told };
      const res = await days[":day"].$put(
        { param: { day }, json },
        { headers: { ...headers, "user-agent": from } },
      );
      return res.status;
    };
    expect(await status(dayAgo(89), {})).toBe(204);
    expect(await status(dayAgo(90), {})).toBe(400);
    expect(await status(dayAgo(-2), {})).toBe(400);
    expect(await status(dayAgo(0), {}, "Mozilla/5.0 (Windows NT 10.0) Chrome/158.0")).toBe(400);
    expect(await status(dayAgo(0), { counts: { "search.北辰大学": 1 } })).toBe(400);
    expect(await status(dayAgo(0), { times: { "wait.__proto__": [1] } })).toBe(400);
  });

  test("留 90 天", async () => {
    const { id } = await createUser();
    await db
      .insertInto("app_days")
      .values(
        [89, 90].map((n) => ({
          user_id: id,
          session_id: 1,
          day: dayAgo(n),
          version: "0.2.0",
          android: "16",
          phone: "Xiaomi 17",
          counts: "{}",
          times: "{}",
          crashes: "[]",
          switches: [],
        })),
      )
      .execute();
    await clearOldStats();
    const kept = await db
      .selectFrom("app_days")
      .select(sql<string>`day::text`.as("day"))
      .where("user_id", "=", id)
      .execute();
    expect(kept).toEqual([{ day: dayAgo(89) }]);
  });
});

test("数据页列出谁在用、用的哪个版本，合计发来的数据；成员看不到", async () => {
  const [one, two] = await Promise.all([onPhone("0.2.0", "HUAWEI A"), onPhone("0.10.0", "vivo B")]);
  const crash = { at: 1_800_000_000, frozen: false, trace: "java.lang.IllegalStateException" };
  await opened(one.id, dayAgo(1), agent("0.1.4", "HUAWEI A"));
  await opened(one.id, dayAgo(0), agent("0.9.0", "HUAWEI A"));
  await opened(one.id, dayAgo(0), agent("0.10.0", "HUAWEI A"));
  // Told nothing, and made up by someone who isn't the app.
  await opened(two.id, dayAgo(3), agent("0.1.4", "vivo B"));
  await opened(two.id, dayAgo(2), "Mousepocket/x.y (Android 16; vivo B)");
  await opened(null, dayAgo(0), agent("0.1.4", "OPPO C"), "10.1.0.2");
  await days[":day"].$put(
    {
      param: { day: dayAgo(1) },
      json: {
        version: "0.1.4",
        counts: { "page.thread": 5, watch: 90, cut_off: 2 },
        times: { start: [900, 700], reminder: [2, 4000] },
        switches: ["battery"],
        crashes: [crash],
      },
    },
    { headers: one.headers },
  );
  await days[":day"].$put(
    {
      param: { day: dayAgo(0) },
      json: {
        version: "0.10.0",
        counts: { "page.thread": 1, watch: 10 },
        times: { start: [500] },
        switches: ["notifications"],
        crashes: [{ ...crash, at: crash.at + 60 }],
      },
    },
    { headers: one.headers },
  );

  const told = await stats();
  expect(told.members).toEqual({ now: 2, before: 0 });
  expect(told.days).toHaveLength(14);
  expect(told.days.at(-1)).toEqual({ day: dayAgo(0), members: 1, guests: 1 });
  expect(told.phones.map(({ user, ...p }) => ({ id: user.id, ...p }))).toEqual([
    {
      id: one.id,
      phone: "HUAWEI A",
      android: "16",
      version: "0.10.0",
      last_day: dayAgo(0),
      days: 2,
      told: {
        rang: 2,
        late: 1,
        latest: 4000,
        watched: 100,
        cut_off: 2,
        crashes: 2,
        switches: ["notifications"],
      },
    },
    {
      id: two.id,
      phone: "vivo B",
      android: "16",
      version: "0.1.4",
      last_day: dayAgo(3),
      days: 1,
      told: null,
    },
  ]);
  expect(told.counts).toContainEqual({ name: "page.thread", count: 6, people: 1 });
  expect(told.times.filter((t) => t.name === "start")).toEqual([
    { name: "start", version: null, count: 3, median: 700, slow: 900 },
    { name: "start", version: "0.1.4", count: 2, median: 700, slow: 900 },
    { name: "start", version: "0.10.0", count: 1, median: 500, slow: 500 },
  ]);
  expect(told.times.filter((t) => t.name === "reminder").map((t) => t.version)).toEqual([null]);
  expect(told.crashes.map(({ users, ...c }) => ({ ...c, users: users.map((u) => u.id) }))).toEqual(
    [
      { version: "0.10.0", count: 1, last_at: crash.at + 60, users: [one.id] },
      { version: "0.1.4", count: 1, last_at: crash.at, users: [one.id] },
    ].map((c) => ({ ...c, frozen: false, trace: crash.trace, phones: ["HUAWEI A"] })),
  );

  expect((await api.admin.stats.app.$get({ query: {} }, { headers: one.headers })).status).toBe(
    403,
  );
});
