import { testClient } from "hono/testing";
import { beforeAll, describe, expect, test } from "vitest";
import { as, createUser, login } from "../../../test/fixtures.ts";
import { app } from "../../app.ts";

const api = testClient(app).api.v1;

let member = as("");
const guest = { headers: {} };

beforeAll(async () => {
  const admin = as(await login((await createUser("admin")).id));
  await api.boards.$post({ json: { slug: "s", name: "搜索" } }, admin);
  await api.boards.$post({ json: { slug: "in", name: "仅成员", visibility: "members" } }, admin);
  member = as(await login((await createUser()).id));
});

async function thread(title: string, markdown: string, board = "s") {
  const res = await api.threads.$post({ json: { board, title, content: { markdown } } }, member);
  if (!res.ok) throw new Error(`status ${res.status}`);
  return (await res.json()).id;
}

async function whoAmI(who: { headers: Record<string, string> }) {
  const res = await api.me.$get({}, who);
  if (!res.ok) throw new Error(`status ${res.status}`);
  return res.json();
}

async function reply(threadId: number, markdown: string) {
  const res = await api.threads[":id"].posts.$post(
    { param: { id: String(threadId) }, json: { content: { markdown } } },
    member,
  );
  if (!res.ok) throw new Error(`status ${res.status}`);
  return (await res.json()).id;
}

async function find(q: string, who: { headers: Record<string, string> } = member) {
  const res = await api.search.$get({ query: { q } }, who);
  if (!res.ok) throw new Error(`status ${res.status}`);
  return (await res.json()).items;
}

async function titles(q: string, who?: { headers: Record<string, string> }) {
  return (await find(q, who)).map((r) => r.thread.title);
}

describe("搜索", () => {
  test("中文按相邻的两个字匹配，多个词都要有；英文不分大小写；命中回复时带那一层和片段", async () => {
    const ecnu = await thread("华东师范大学夏令营经验", "流程和材料");
    await reply(ecnu, "我去年 Rank 30% 也进了");

    expect(await titles("华东师范")).toEqual(["华东师范大学夏令营经验"]);
    expect(await titles("东华")).toEqual([]);
    expect(await titles("师大")).toEqual([]);
    expect(await titles("华东 夏令营")).toEqual(["华东师范大学夏令营经验"]);
    expect(await titles("华东 预推免")).toEqual([]);

    const [hit] = await find("rank 30");
    expect(hit).toMatchObject({ post: { floor: 2 }, snippet: "我去年 Rank 30% 也进了" });
  });

  test("标题里有的排在只有正文里有的前面；一个汉字只搜标题", async () => {
    await thread("机试经验分享", "刷题");
    await thread("随便聊聊", "最近在准备机试");
    expect(await titles("机试")).toEqual(["机试经验分享", "随便聊聊"]);
    expect(await titles("聊")).toEqual(["随便聊聊"]);
  });

  test("一个字母或数字和别的词一样搜正文", async () => {
    await thread("统计作业用什么写", "推荐用 R，第 7 章有例子");
    expect(await titles("r")).toEqual(["统计作业用什么写"]);
    expect(await titles("7")).toEqual(["统计作业用什么写"]);
  });

  test("删掉的回复搜不到；仅成员版块的只有成员搜得到；改过的内容按新的搜", async () => {
    const id = await thread("关于导师选择", "先看组里的论文");
    const removed = await reply(id, "套磁信模板");
    await api.posts[":id"].$delete({ param: { id: String(removed) } }, member);
    expect(await titles("套磁信")).toEqual([]);

    await thread("内部讨论贴", "只给群友看的经验", "in");
    expect(await titles("内部讨论")).toEqual(["内部讨论贴"]);
    expect(await titles("内部讨论", guest)).toEqual([]);

    await api.threads[":id"].$patch(
      { param: { id: String(id) }, json: { title: "导师选择和套磁" } },
      member,
    );
    expect(await titles("套磁")).toEqual(["导师选择和套磁"]);
  });

  test("筛选：只搜标题、类型、还在等回答、楼主；排序：最热、最新发布", async () => {
    const other = as(await login((await createUser()).id));
    const discussion = await thread("考研还是保研", "纠结");
    const question = await api.threads.$post(
      {
        json: {
          board: "s",
          title: "保研要准备什么",
          kind: "question",
          content: { markdown: "没头绪" },
        },
      },
      other,
    );
    if (!question.ok) throw new Error(`status ${question.status}`);
    const asked = (await question.json()).id;
    const mentioned = await thread("一篇经验分享", "正文里提到保研");
    await reply(mentioned, "第一条");
    await reply(mentioned, "第二条");

    const ids = async (query: Record<string, string>) => {
      const res = await api.search.$get({ query: { q: "保研", ...query } }, member);
      if (!res.ok) throw new Error(`status ${res.status}`);
      return (await res.json()).items.map((r) => r.thread.id);
    };
    expect(await ids({ title_only: "true" })).not.toContain(mentioned);
    expect(await ids({ kind: "question" })).toEqual([asked]);
    expect(await ids({ solved: "false" })).toEqual([asked]);
    expect(await ids({ solved: "true" })).toEqual([]);
    expect(await ids({ author: `${(await whoAmI(other)).id}` })).toEqual([asked]);
    expect((await ids({ sort: "hot" }))[0]).toBe(mentioned);
    expect(await ids({ sort: "created" })).toEqual([mentioned, asked, discussion]);
  });

  test("相似问题：用提问原文找到最像的帖子", async () => {
    const id = await thread("南京大学软件学院预推免面试问什么", "面试流程");
    const res = await api.search.similar.$get({
      query: { text: "请问南大软院的预推免面试一般问些什么？" },
    });
    const [best] = (await res.json()).items;
    expect(best.thread.id).toBe(id);
    expect(best.score).toBeGreaterThan(0);
    expect(best.score).toBeLessThan(1);
  });

  test("相似问题：长帖子里什么词都有，也排不过问同一件事的短帖子", async () => {
    const asked = await thread("浙大计院夏令营机试考什么", "求问机试的题型和难度");
    const story = ["浙大的夏令营我也报了", "机试考了图论和动态规划", "计院的面试问了项目"];
    await thread("我的保研复盘", Array.from({ length: 40 }, (_, i) => story[i % 3]).join("，"));
    const res = await api.search.similar.$get({
      query: { text: "浙江大学计算机学院的夏令营机试都考些什么？" },
    });
    expect((await res.json()).items[0].thread.id).toBe(asked);
  });
});
