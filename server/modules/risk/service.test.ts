import { testClient } from "hono/testing";
import { sql } from "kysely";
import { beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { as, createUser, login, ownerSession } from "../../../test/fixtures.ts";
import { app } from "../../app.ts";
import { db } from "../../platform/db.ts";
import { issueLoginLink } from "../auth/service.ts";
import { clearCase } from "./cases.ts";
import { recordAccess } from "./log.ts";
import type { Kind } from "./reads.ts";
import { watchReaders } from "./service.ts";

const api = testClient(app).api.v1;

type Who = { headers: Record<string, string> };

const DAY = 24 * 60;

let admin = as("");
let owner = as("");
let author = 0;

beforeAll(async () => {
  author = (await createUser("admin")).id;
  admin = as(await login(author));
  owner = await ownerSession();
  await api.boards.$post({ json: { slug: "risk", name: "风控" } }, admin);
});

// Only so many are banned in a day.
beforeEach(async () => {
  await db
    .updateTable("risk_notes")
    .set({ created_at: sql<Date>`now() - interval '2 days'` })
    .execute();
});

async function person(role: "user" | "moderator" = "user") {
  const { id, qq } = await createUser(role);
  return { id, qq, who: as(await login(id)) };
}

type Asked = {
  minutesAgo: number;
  target?: string;
  kind?: Kind;
  ip?: string;
  ahead?: boolean;
  old?: boolean;
  agent?: boolean;
  genuine?: boolean;
};

let lastTarget = 0;

async function asked(userId: number, rows: Asked[]) {
  await db
    .insertInto("access_log")
    .values(
      rows.map(({ target = String(++lastTarget), ...r }) => ({
        user_id: userId,
        at: sql<Date>`now() - ${r.minutesAgo} * interval '1 minute'`,
        ip: r.ip ?? "10.0.0.1",
        user_agent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/156.0.0.0",
        session_id: r.agent ? null : 1,
        token_id: r.agent ? 1 : null,
        agent: r.agent ?? false,
        genuine: r.genuine ?? false,
        method: "GET",
        path: "/t/1",
        status: 200,
        kind: r.kind ?? "thread",
        target,
        thread_id: (r.kind ?? "thread") === "thread" ? Number(target) : null,
        ahead: r.ahead ?? false,
        old: r.old ?? false,
      })),
    )
    .execute();
}

// So many different threads, evenly over the minutes up to now.
function threads(count: number, minutes: number): Asked[] {
  return Array.from({ length: count }, (_, i) => ({ minutesAgo: (i * minutes) / count }));
}

// Moving from one network to the next while at it.
function roaming(count: number, networks: number): Asked[] {
  return threads(count, 12 * 60).map((a, i) => ({ ...a, ip: `10.${i % networks}.0.1` }));
}

function earlier(rows: Asked[], minutes: number) {
  return rows.map((r) => ({ ...r, minutesAgo: r.minutesAgo + minutes }));
}

function setRules(risk: { enabled?: boolean; ban?: boolean }) {
  return api.admin.settings.$patch({ json: { risk } }, owner);
}

function asks(userId: number, path: string) {
  const viewer = {
    id: userId,
    role: "user" as const,
    level: 1,
    member_status: "member" as const,
    restriction: null,
    by: "person" as const,
  };
  recordAccess({ viewer, sessionId: null, token: null }, { method: "GET", path }, 200, {
    ip: "10.0.0.1",
    userAgent: "test",
  });
}

// The rules look at whoever asked for something just now.
async function watch(userId: number) {
  asks(userId, "/");
  await watchReaders();
}

async function caseOf(userId: number) {
  return db
    .selectFrom("risk_cases")
    .select(["id", "status", "tripped"])
    .where("user_id", "=", userId)
    .orderBy("id", "desc")
    .executeTakeFirst();
}

async function standing(userId: number) {
  const { restriction } = await db
    .selectFrom("users")
    .select("restriction")
    .where("id", "=", userId)
    .executeTakeFirstOrThrow();
  return restriction;
}

async function signIn(userId: number) {
  const token = await issueLoginLink(userId);
  return api.auth.link.$post({ json: { token } }, { headers: admin.headers });
}

describe("自动封禁", () => {
  test("十分钟里打开上百个帖子：封禁，登录和令牌都作废，登录时看到怎么申诉；操作日志记系统", async () => {
    const crawler = await person();
    await api.me.tokens.$post({ json: { name: "Agent", scopes: ["read"] } }, crawler.who);
    await asked(crawler.id, threads(120, 9));
    await watch(crawler.id);

    expect(await standing(crawler.id)).toBe("ban");
    expect(await caseOf(crawler.id)).toMatchObject({
      status: "banned",
      tripped: [{ rule: "threads_10m", level: "ban", value: 120, limit: 100 }],
    });
    expect((await api.me.$get({}, crawler.who)).status).toBe(401);
    const tokens = await db
      .selectFrom("api_tokens")
      .select("revoked_at")
      .where("user_id", "=", crawler.id)
      .execute();
    expect(tokens.map((t) => t.revoked_at)).not.toContain(null);
    const refused = await signIn(crawler.id);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({
      error: {
        code: "banned",
        message: "账号因异常行为被临时封禁。如需申诉，请在 QQ 群内 @ 管理员说明情况。",
      },
    });
    const audit = await db
      .selectFrom("audit_logs")
      .select(["actor_id", "data"])
      .where("action", "=", "user.restrict")
      .where("target_id", "=", crawler.id)
      .executeTakeFirstOrThrow();
    expect(audit).toMatchObject({
      actor_id: null,
      data: { type: "ban", reason: "风控：10 分钟内打开的不同帖子 120 个（上限 100 个）" },
    });
  });

  test("慢慢爬也拦得住：每天翻不到一百个旧帖，一周后封禁；天天把新帖看完的人不管", async () => {
    const sweeper = await person();
    await asked(
      sweeper.id,
      threads(620, 6.9 * DAY).map((a) => ({ ...a, old: true })),
    );
    await watch(sweeper.id);
    expect(await caseOf(sweeper.id)).toMatchObject({
      status: "banned",
      tripped: [
        { rule: "old_7d", level: "ban", value: 620 },
        { rule: "old_30d", level: "watch" },
      ],
    });

    const keen = await person();
    const days = Array.from({ length: 29 }, (_, day) => earlier(threads(120, DAY / 2), day * DAY));
    await asked(keen.id, days.flat());
    await watch(keen.id);
    expect(await caseOf(keen.id)).toBeUndefined();
  });

  test("不睡觉的封禁：一天里 20 个小时都在看帖；从早看到晚的不管", async () => {
    const sleepless = await person();
    await asked(sleepless.id, threads(132, 22 * 60));
    await watch(sleepless.id);
    expect(await caseOf(sleepless.id)).toMatchObject({
      status: "banned",
      tripped: [{ rule: "hours_1d", level: "ban" }],
    });

    const student = await person();
    await asked(student.id, threads(190, 14 * 60));
    await watch(student.id);
    expect(await caseOf(student.id)).toBeUndefined();
  });

  test("一边大量看帖一边不停换网络的封禁；换几个网络的、没看几个帖子的不管", async () => {
    const rotating = await person();
    await asked(rotating.id, roaming(110, 25));
    await watch(rotating.id);
    expect(await caseOf(rotating.id)).toMatchObject({
      status: "banned",
      tripped: [{ rule: "networks_1d", level: "ban", value: 25 }],
    });

    for (const [count, networks] of [
      [120, 7],
      [60, 25],
    ]) {
      const commuter = await person();
      await asked(commuter.id, roaming(count, networks));
      await watch(commuter.id);
      expect(await caseOf(commuter.id)).toBeUndefined();
    }
  });

  test("挨个打开个人主页、按编号取楼层、翻列表和搜索、按名字找人的，和批量看帖一样封禁", async () => {
    for (const [kind, count, rule] of [
      ["user", 100, "users_1h"],
      ["post", 300, "posts_1h"],
      ["list", 600, "lists_1h"],
      ["lookup", 300, "lookups_1d"],
    ] as const) {
      const harvester = await person();
      await asked(
        harvester.id,
        threads(count, 50).map((a) => ({ ...a, kind })),
      );
      await watch(harvester.id);
      expect(await standing(harvester.id)).toBe("ban");
      expect(JSON.stringify((await caseOf(harvester.id))?.tripped)).toContain(rule);
    }
  });
});

describe("不误伤", () => {
  test("在鼠兜里刷得快的不管，界线是网页的 3 倍，两边各算各的；过了还是封禁", async () => {
    const inApp = (count: number, minutes: number) =>
      threads(count, minutes).map((a) => ({ ...a, genuine: true }));
    const keen = await person();
    await asked(keen.id, [...inApp(140, 10), ...threads(45, 10)]);
    await watch(keen.id);
    expect(await caseOf(keen.id)).toBeUndefined();

    const tapping = await person();
    await asked(tapping.id, inApp(310, 10));
    await watch(tapping.id);
    const found = await caseOf(tapping.id);
    expect(found?.status).toBe("banned");
    expect(found?.tripped).toEqual([
      { rule: "threads_10m", level: "ban", value: 310, limit: 300, genuine: true },
    ]);
  });

  test("在鼠兜里的登录后来说是 Agent 的，和用令牌读的合在一起算，界线不放宽", async () => {
    const { id } = await person();
    const read = threads(1000, 20 * DAY).map((a) => ({ ...a, agent: true }));
    const more = threads(1000, 20 * DAY).map((a) => ({ ...a, agent: true, genuine: true }));
    await asked(id, [...read, ...more]);
    await watch(id);
    expect((await caseOf(id))?.tripped).toEqual([
      { rule: "agent_threads_30d", level: "ban", value: 2000, limit: 1500 },
    ]);
  });

  test("Agent 每天读满、挨个取楼层，也不连累本人；天天读满半个月以上的，先观察再封禁", async () => {
    const member = await person();
    const daily = (days: number) =>
      Array.from({ length: days }, (_, day) =>
        earlier(threads(100, 60), day * DAY).map((a) => ({ ...a, old: true, agent: true })),
      ).flat();
    await asked(member.id, daily(4));
    await asked(
      member.id,
      threads(900, 50).map((a) => ({ ...a, kind: "post", agent: true })),
    );
    await watch(member.id);
    expect(await caseOf(member.id)).toBeUndefined();

    const sweeper = await person();
    await asked(sweeper.id, daily(14));
    await watch(sweeper.id);
    expect(await caseOf(sweeper.id)).toMatchObject({
      status: "watched",
      tripped: [{ rule: "agent_threads_30d", value: 1400 }],
    });
    await asked(sweeper.id, earlier(daily(1), 14 * DAY));
    await watch(sweeper.id);
    expect((await caseOf(sweeper.id))?.status).toBe("banned");
  });

  test("看得最多的正常成员、反复看同一个帖子的、App 预先加载的，都不记", async () => {
    const reader = await person();
    await asked(reader.id, [
      ...threads(33, 10),
      ...earlier(threads(53, 49), 10),
      ...earlier(threads(37, 600), 90),
    ]);
    await asked(
      reader.id,
      threads(400, 600).map((a) => ({ ...a, target: "7" })),
    );
    await asked(
      reader.id,
      threads(350, 600).map((a) => ({ ...a, ahead: true })),
    );
    await watch(reader.id);
    expect(await caseOf(reader.id)).toBeUndefined();
  });

  test("只过了提醒线的记下来，不封禁；版主过了封禁线也只记下来", async () => {
    const quick = await person();
    await asked(quick.id, threads(60, 9));
    await watch(quick.id);
    expect(await standing(quick.id)).toBeNull();
    expect(await caseOf(quick.id)).toMatchObject({
      status: "watched",
      tripped: [{ rule: "threads_10m", level: "watch", value: 60 }],
    });
    expect((await api.me.$get({}, quick.who)).status).toBe(200);
    // Still at it: the same case, now a ban.
    await asked(quick.id, threads(60, 9));
    await watch(quick.id);
    expect(await caseOf(quick.id)).toMatchObject({ status: "banned", tripped: [{ value: 120 }] });

    const moderator = await person("moderator");
    await asked(moderator.id, threads(300, 9));
    await watch(moderator.id);
    expect(await standing(moderator.id)).toBeNull();
    expect((await caseOf(moderator.id))?.status).toBe("watched");
  });

  test("一天自动封禁满 5 个以后只记录，等管理员看是不是界线有问题；手动封禁的不算", async () => {
    const cases = api.admin.risk.cases;
    const byHand = await person();
    await cases.$post({ json: { user: String(byHand.id), text: "手动" } }, admin);
    const standings = [];
    for (let i = 0; i < 6; i++) {
      const user = await person();
      await asked(user.id, threads(120, 9));
      await watch(user.id);
      standings.push((await caseOf(user.id))?.status);
    }
    expect(standings).toEqual([...Array<string>(5).fill("banned"), "watched"]);
  });

  test("关掉自动封禁后只记录；关掉风控后不判断", async () => {
    await setRules({ ban: false });
    const one = await person();
    await asked(one.id, threads(200, 9));
    await watch(one.id);
    expect((await caseOf(one.id))?.status).toBe("watched");
    await setRules({ ban: true, enabled: false });
    const two = await person();
    await asked(two.id, threads(200, 9));
    await watch(two.id);
    expect(await caseOf(two.id)).toBeUndefined();
    await setRules({ enabled: true });
  });
});

async function banned() {
  const user = await person();
  await asked(user.id, threads(120, 9));
  await watch(user.id);
  const found = await caseOf(user.id);
  if (found?.status !== "banned") throw new Error("not banned");
  return { ...user, param: { id: String(found.id) } };
}

describe("申诉", () => {
  const cases = api.admin.risk.cases;

  test("管理员看到依据，记下申诉再解封；之前看过的不再算，解封后照常登录", async () => {
    const user = await banned();
    const count = async () => {
      const unseen = await api.admin.risk.count.$get({}, admin);
      return unseen.ok ? (await unseen.json()).count : Number.NaN;
    };
    const before = await count();
    const res = await cases[":id"].$get({ param: user.param }, admin);
    if (!res.ok) throw new Error(`status ${res.status}`);
    const shown = await res.json();
    expect(shown).toMatchObject({
      status: "banned",
      user: { id: user.id },
      tripped: [{ label: "10 分钟内打开的不同帖子", value: 120, limit: 100, usual: 33 }],
      facts: { threads: 120, threads_10m: 120, reported: 0 },
      logins: [{ method: "link" }],
      notes: [{ action: "ban", author: null }],
    });
    expect(shown.devices[0]).toMatchObject({ ip: "10.0.0.*", threads: 120 });
    expect(await count()).toBe(before - 1);

    await cases[":id"].notes.$post({ param: user.param, json: { text: "说是在写论文" } }, admin);
    const clear = () =>
      cases[":id"].clear.$post({ param: user.param, json: { text: "核实过了" } }, admin);
    expect((await clear()).status).toBe(204);
    expect((await clear()).status).toBe(409);
    expect((await signIn(user.id)).status).toBe(204);
    await watch(user.id);
    expect(await standing(user.id)).toBeNull();

    const after = await cases[":id"].$get({ param: user.param }, admin);
    if (!after.ok) throw new Error(`status ${after.status}`);
    const { status, notes, facts } = await after.json();
    expect(status).toBe("cleared");
    expect(notes.map((n) => [n.action, n.text])).toEqual([
      ["ban", "10 分钟内打开的不同帖子 120 个（上限 100 个）"],
      ["note", "说是在写论文"],
      ["clear", "核实过了"],
    ]);
    expect(facts.threads).toBe(120);
  });

  test("解封时选了信任的人，以后过了线只记录；没选的再犯照封，那时再处理原来那条不影响新的", async () => {
    const [trusted, again] = [await banned(), await banned()];
    await cases[":id"].clear.$post(
      { param: trusted.param, json: { text: "站务在备份", trusted: true } },
      admin,
    );
    await cases[":id"].clear.$post({ param: again.param, json: { text: "下不为例" } }, admin);
    for (const user of [trusted, again]) {
      await asked(user.id, threads(120, 0));
      await watch(user.id);
    }
    expect((await caseOf(trusted.id))?.status).toBe("watched");
    expect(await standing(trusted.id)).toBeNull();
    expect((await caseOf(again.id))?.status).toBe("banned");
    const late = await cases[":id"].clear.$post(
      { param: again.param, json: { text: "重复处理" } },
      admin,
    );
    expect(late.status).toBe(409);
    expect(await standing(again.id)).toBe("ban");
  });

  test("观察中的处理以后，依据留在那条记录里；之后又封禁的，只算后来的", async () => {
    const user = await person();
    await asked(user.id, threads(60, 9));
    await watch(user.id);
    const first = await caseOf(user.id);
    const param = { id: String(first?.id) };
    // Still to be written out as the case ends, which it is part of all the same.
    asks(user.id, "/t/999999999");
    const cleared = await cases[":id"].clear.$post({ param, json: { text: "核实过了" } }, admin);
    expect(cleared.status).toBe(204);
    await asked(user.id, threads(110, 0));
    await watch(user.id);
    const second = await caseOf(user.id);
    expect(second?.status).toBe("banned");
    const threadsOf = async (id: string) => {
      const res = await cases[":id"].$get({ param: { id } }, admin);
      return res.ok ? (await res.json()).facts.threads : res.status;
    };
    expect(await threadsOf(param.id)).toBe(61);
    expect(await threadsOf(String(second?.id))).toBe(110);
  });

  test("正要封禁时管理员先处理了，不再封回去", async () => {
    const user = await person();
    await asked(user.id, threads(60, 9));
    await watch(user.id);
    await asked(user.id, threads(60, 9));
    let judged = Promise.resolve();
    await db.transaction().execute(async (trx) => {
      // As an admin's request does, which leaves room for the log to be written.
      await trx
        .selectFrom("users")
        .select("id")
        .where("id", "=", user.id)
        .forNoKeyUpdate()
        .execute();
      judged = watch(user.id);
      await vi.waitFor(async () => {
        const { rows } = await sql`SELECT FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`.execute(db);
        expect(rows).toHaveLength(1);
      });
      await clearCase(trx, user.id, null, "核实过了");
    });
    await judged;
    expect((await caseOf(user.id))?.status).toBe("cleared");
    expect(await standing(user.id)).toBeNull();
  });

  test("在个人主页上解封，风控记录一起了结", async () => {
    const user = await banned();
    const lifted = await api.users[":user"].restriction.$delete(
      { param: { user: String(user.id) }, json: { reason: "误伤" } },
      admin,
    );
    expect(lifted.status).toBe(204);
    expect((await caseOf(user.id))?.status).toBe("cleared");
  });

  test("手动封禁的也留依据；早就封禁了的只补一条记录；管理员和版主不能这样封", async () => {
    const add = (user: string) => cases.$post({ json: { user, text: "换着账号抓取" } }, admin);
    const missed = await person();
    await asked(missed.id, threads(20, 60));
    const added = await add(`qq:${missed.qq}`);
    if (!added.ok) throw new Error(`status ${added.status}`);
    expect(await standing(missed.id)).toBe("ban");
    const res = await cases[":id"].$get({ param: { id: String((await added.json()).id) } }, admin);
    expect(await res.json()).toMatchObject({ facts: { threads: 20 }, tripped: [] });
    expect((await add(String(missed.id))).status).toBe(409);

    const old = await person();
    await api.users[":user"].restriction.$put(
      { param: { user: String(old.id) }, json: { type: "ban", until: null, reason: "抓取" } },
      admin,
    );
    expect((await add(String(old.id))).status).toBe(201);
    expect((await caseOf(old.id))?.status).toBe("banned");
    expect((await add(String((await person("moderator")).id))).status).toBe(403);
  });

  test("地址管理员只看到网段，站长看到完整的；导出的表格里别人写的公式不会执行", async () => {
    const user = await banned();
    await db
      .updateTable("access_log")
      .set({ user_agent: '=HYPERLINK("http://evil.example")' })
      .where("user_id", "=", user.id)
      .execute();
    const file = async (who: Who) =>
      (await cases[":id"]["requests.csv"].$get({ param: user.param }, who)).text();
    const forAdmin = await file(admin);
    expect(forAdmin.split("\n")).toHaveLength(123);
    expect(forAdmin).toContain('"10.0.0.*"');
    expect(forAdmin).not.toContain("10.0.0.1");
    expect(forAdmin).toContain(`"'=HYPERLINK(""http://evil.example"")"`);
    expect(await file(owner)).toContain('"10.0.0.1"');

    const page = await cases[":id"].requests.$get(
      { param: user.param, query: { threads: "true" } },
      admin,
    );
    if (!page.ok) throw new Error(`status ${page.status}`);
    const { items, next_cursor } = await page.json();
    expect(items).toHaveLength(100);
    expect(next_cursor).not.toBeNull();
  });

  test("只有管理员在网页上能看和处理，版主不行；界线只有站长能改", async () => {
    const { who } = await person("moderator");
    expect((await cases.$get({ query: {} }, who)).status).toBe(403);
    expect((await api.admin.risk.rules.$get({}, admin)).status).toBe(200);
    const change = (limits: { threads_10m: { watch: number | null; ban: number | null } }) =>
      api.admin.settings.$patch({ json: { risk: { limits } } }, owner);
    expect((await change({ threads_10m: { watch: 90, ban: 80 } })).status).toBe(400);
    expect((await change({ threads_10m: { watch: 70, ban: 140 } })).status).toBe(204);
    const rules = await (await api.admin.risk.rules.$get({}, admin)).json();
    expect(rules.items.find((r) => r.rule === "threads_10m")).toMatchObject({
      watch: 70,
      ban: 140,
      usual: 33,
    });
    expect((await change({ threads_10m: { watch: 50, ban: 100 } })).status).toBe(204);
    const saved = await (await api.admin.settings.$get({}, owner)).json();
    expect(saved).toMatchObject({ risk: { limits: {} } });
    const refused = await api.admin.settings.$patch({ json: { risk: { ban: false } } }, admin);
    expect(refused.status).toBe(403);
  });
});
