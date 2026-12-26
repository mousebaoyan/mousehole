import { describe, expect, test } from "vitest";
import { factsFrom, type Row } from "./facts.ts";
import { judge, merged, type Numbers, type Read, saidOf } from "./rules.ts";

function read(some: Partial<Numbers>, genuine = false): Read[] {
  const none = {
    threads_10m: 0,
    threads_1h: 0,
    threads_1d: 0,
    old_7d: 0,
    old_30d: 0,
    hours_1d: 0,
    networks_1d: 0,
    ahead_1d: 0,
    posts_1h: 0,
    posts_1d: 0,
    users_1h: 0,
    users_1d: 0,
    lookups_1d: 0,
    lists_1h: 0,
    lists_1d: 0,
    requests_1h: 0,
    requests_1d: 0,
    agent_threads_30d: 0,
    agent_requests_1d: 0,
  };
  return [{ genuine, numbers: { ...none, ...some } }];
}

describe("判断", () => {
  test("过了提醒线是提醒，过了封禁线是封禁；正常成员一个月里到过的最高值都不算", () => {
    const usual = read({
      threads_10m: 33,
      threads_1h: 86,
      threads_1d: 123,
      old_7d: 89,
      old_30d: 89,
      hours_1d: 10,
      networks_1d: 5,
      posts_1h: 53,
      posts_1d: 111,
      users_1h: 6,
      users_1d: 12,
      lookups_1d: 1,
      lists_1h: 188,
      lists_1d: 278,
      requests_1h: 692,
      requests_1d: 1070,
      agent_requests_1d: 54,
    });
    expect(judge(usual, {})).toEqual([]);
    expect(judge(read({ threads_10m: 50, threads_1h: 260 }), {})).toEqual([
      { rule: "threads_10m", level: "watch", value: 50, limit: 50 },
      { rule: "threads_1h", level: "ban", value: 260, limit: 260 },
    ]);
  });

  test("站长改过的界线代替默认的，关掉的不判断；Agent 的请求再多也只提醒", () => {
    const set = { threads_10m: { watch: null, ban: 40 }, threads_1h: { watch: null, ban: null } };
    expect(judge(read({ threads_10m: 45, threads_1h: 9999 }), set)).toEqual([
      { rule: "threads_10m", level: "ban", value: 45, limit: 40 },
    ]);
    expect(judge(read({ agent_requests_1d: 80_000 }), {})).toMatchObject([{ level: "watch" }]);
  });

  test("在鼠兜里看的另外数，界线是网页的 3 倍，站长改过的也跟着", () => {
    const both = [...read({ threads_1h: 200 }), ...read({ threads_1h: 200 }, true)];
    expect(judge(both, {})).toEqual([
      { rule: "threads_1h", level: "watch", value: 200, limit: 130 },
    ]);
    const [over] = judge(read({ threads_1h: 800 }, true), {});
    expect(over).toEqual({
      rule: "threads_1h",
      level: "ban",
      value: 800,
      limit: 780,
      genuine: true,
    });
    expect(saidOf(over)).toBe("鼠兜，1 小时内打开的不同帖子 800 个（上限 780 个）");
    const set = { threads_1h: { watch: 10, ban: null } };
    expect(judge(read({ threads_1h: 29 }, true), set)).toEqual([]);
    expect(judge(read({ threads_1h: 30 }, true), set)).toHaveLength(1);
  });

  test("同一条规则只留到过的最高值", () => {
    const watch = { rule: "threads_1h", level: "watch", value: 140, limit: 130 } as const;
    const ban = { rule: "threads_1h", level: "ban", value: 300, limit: 260 } as const;
    const other = { rule: "users_1h", level: "watch", value: 41, limit: 40 } as const;
    expect(merged([watch, other], [ban])).toEqual([ban, other]);
    expect(merged([ban], [watch])).toEqual([ban]);
    // In the app and outside it are two.
    const inApp = { ...watch, value: 400, limit: 390, genuine: true } as const;
    expect(merged([ban], [inApp])).toEqual([ban, inApp]);
  });
});

// Threads opened one after another, `every` seconds apart from `from` on, by default at one address.
function opens(count: number, every: number, from = 0, ip = "10.0.0.1"): Row[] {
  return Array.from({ length: count }, (_, i) => ({
    at: new Date(Date.UTC(2026, 11, 24, 1) + (from + i * every) * 1000),
    kind: "thread" as const,
    target: String(from * 1000 + i),
    thread_id: from * 1000 + i,
    ahead: false,
    old: false,
    agent: false,
    ip,
    network: ip.replace(/\.\d+$/, ".0/24"),
    method: "GET",
  }));
}

describe("行为特征", () => {
  test("最密的一段、间隔、连续多久、同一分钟的地址，都按日志算；重复打开同一个帖子不多算", () => {
    const rows = [
      ...opens(60, 2),
      ...opens(5, 2, 0, "10.0.1.1"),
      // After an hour's pause, slowly.
      ...opens(10, 60, 7200),
    ].toSorted((a, b) => a.at.getTime() - b.at.getTime());
    const facts = factsFrom([...rows, { ...rows[0], kind: "read", method: "POST" }]);
    expect(facts).toMatchObject({
      requests: 76,
      threads: 70,
      threads_10m: 60,
      threads_1h: 60,
      threads_1d: 70,
      hours_a_day: 2,
      networks_a_day: 2,
      addresses_a_minute: 2,
      reported: 1,
      wrote: 0,
    });
    expect(facts.gap).toBe(2);
    expect(facts.quick).toBeCloseTo(64 / 74);
    expect(facts.stretch).toBeCloseTo(540 / 3600);
    expect(facts.chart).toEqual([
      { at: Date.UTC(2026, 11, 24, 1) / 1000, threads: 60 },
      { at: Date.UTC(2026, 11, 24, 2) / 1000, threads: 0 },
      { at: Date.UTC(2026, 11, 24, 3) / 1000, threads: 10 },
    ]);
  });

  test("App 预先加载的和 Agent 读的不算自己打开的；什么都没有时也不出错", () => {
    const [ahead, agent, own] = opens(3, 10);
    const facts = factsFrom([{ ...ahead, ahead: true }, { ...agent, agent: true }, own]);
    expect(facts).toMatchObject({ threads: 1, ahead: 1, agent_threads: 1, gap: null, stretch: 0 });
    expect(factsFrom([])).toMatchObject({ first: null, threads: 0, chart: [], quick: null });
  });
});
