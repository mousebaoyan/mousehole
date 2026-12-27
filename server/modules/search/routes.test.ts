import { testClient } from "hono/testing";
import { beforeAll, describe, expect, test } from "vitest";
import { as, createUser, login } from "../../../test/fixtures.ts";
import { app } from "../../app.ts";
import { db } from "../../platform/db.ts";

const api = testClient(app).api.v1;

let admin = as("");
let member = as("");

beforeAll(async () => {
  admin = as(await login((await createUser("admin")).id));
  await api.boards.$post({ json: { slug: "s", name: "搜索" } }, admin);
  await api.boards.$post({ json: { slug: "in", name: "L3 起", read_level: 3 } }, admin);
  member = as(await login((await createUser()).id));
});

async function thread(title: string, markdown: string, tags: string[] = [], who = member) {
  const res = await api.threads.$post(
    { json: { board: "s", title, content: { markdown }, tags } },
    who,
  );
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

async function spanned(query: { since?: string; until?: string }) {
  const res = await api.search.$get(
    { query: { q: "调剂信息", sort: "created", ...query } },
    member,
  );
  if (!res.ok) throw new Error(`status ${res.status}`);
  return (await res.json()).items.map((r) => r.thread.title.replace(/\D/g, ""));
}

async function similarTo(text: string) {
  const res = await api.search.similar.$get({ query: { text } }, member);
  if (!res.ok) throw new Error(`status ${res.status}`);
  return (await res.json()).items;
}

async function nearTo(query: {
  q: string;
  kind?: "question";
  title_only?: "true";
  cursor?: string;
}) {
  const res = await api.search.$get({ query }, member);
  if (!res.ok) throw new Error(`status ${res.status}`);
  const { items, near, words } = await res.json();
  return { found: items.length, near: near.map((r) => r.thread.title), words };
}

describe("搜索", () => {
  test("可以只在几个标签都有的、自己读过发过或收藏的帖子里搜", async () => {
    await api.tags.$post({ json: { name: "东岭大学", kind: "school" } }, admin);
    await api.tags.$post({ json: { name: "机试", kind: "topic" } }, admin);
    const { id } = await createUser();
    const reader = as(await login(id));
    const both = await thread("往年真题一", "难度适中", ["东岭大学", "机试"]);
    const one = await thread("往年真题二", "难度适中", ["东岭大学"]);
    await thread("往年真题三", "难度适中", ["机试"], reader);
    await db
      .insertInto("thread_users")
      .values([
        { user_id: id, thread_id: both, last_read_at: new Date() },
        { user_id: id, thread_id: one, bookmarked_at: new Date() },
      ])
      .execute();
    const found = async (query: {
      tag?: string | string[];
      view?: "read" | "posted" | "bookmarked";
    }) => {
      const res = await api.search.$get(
        { query: { q: "往年真题", sort: "created", ...query } },
        reader,
      );
      if (!res.ok) throw new Error(`status ${res.status}`);
      return (await res.json()).items.map((r) => r.thread.title.at(-1)).join("");
    };
    expect(await found({})).toBe("三二一");
    expect(await found({ tag: "东岭大学" })).toBe("二一");
    expect(await found({ tag: ["东岭大学", "机试"] })).toBe("一");
    // What one wrote oneself counts as read, as in the list.
    expect(await found({ view: "read" })).toBe("三一");
    expect(await found({ view: "bookmarked" })).toBe("二");
    expect(await found({ view: "posted" })).toBe("三");
  });

  test("学校的全称和几个简称一样搜，带它标签的帖子也算，排在顺带提到的前面", async () => {
    const short_names = ["岭大", "LNU"];
    await api.tags.$post({ json: { name: "岭南大学", kind: "school", short_names } }, admin);
    const poster = as(await login((await createUser()).id));
    const tagged = await thread("今年几月面试", "求问", ["岭南大学"], poster);
    await reply(tagged, "面完还有笔试");
    await thread("LNU 的笔试难吗", "求问", [], poster);
    await thread("投了哪些学校", "岭大和别的都投了", [], poster);
    // 岭大 is only a piece of this one's name.
    await thread("东岭大学的笔试", "求问", [], poster);

    for (const q of ["岭南大学", "岭大", "lnu"]) {
      const found = await titles(q);
      expect(found.toSorted()).toEqual(["LNU 的笔试难吗", "今年几月面试", "投了哪些学校"]);
      expect(found.at(-1)).toBe("投了哪些学校");
    }
    expect((await find("岭大")).find((h) => h.thread.id === tagged)?.post.floor).toBe(1);
    const hits = await find("岭大笔试");
    expect(hits.map((h) => `${h.thread.title}#${h.post.floor}`).toSorted()).toEqual([
      "LNU 的笔试难吗#1",
      "今年几月面试#2",
    ]);

    // Of such a thread, the post that names it is the one to show, once there is one.
    await reply(tagged, "岭大的老师人很好");
    expect((await find("岭大")).find((h) => h.thread.id === tagged)?.post.floor).toBe(3);

    const inTitles = await api.search.$get(
      { query: { q: "岭南大学", title_only: "true" } },
      member,
    );
    if (!inTitles.ok) throw new Error(`status ${inTitles.status}`);
    const { items, words } = await inTitles.json();
    expect(items.map((r) => r.thread.title)).toEqual(["LNU 的笔试难吗"]);
    expect(words).toEqual(["岭南大学", "lnu", "岭大"]);
  });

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

  test("删掉的回复搜不到；只有成员能搜，等级不够的版块搜不到；改过的内容按新的搜", async () => {
    const id = await thread("关于导师选择", "先看组里的论文");
    const removed = await reply(id, "套磁信模板");
    await api.posts[":id"].$delete({ param: { id: String(removed) } }, member);
    expect(await titles("套磁信")).toEqual([]);

    await db
      .updateTable("threads")
      .set((eb) => ({ board_id: eb.selectFrom("boards").select("id").where("slug", "=", "in") }))
      .where("id", "=", await thread("内部讨论贴", "只给等级够的人看的经验"))
      .execute();
    expect(await titles("内部讨论", admin)).toEqual(["内部讨论贴"]);
    expect(await titles("内部讨论")).toEqual([]);
    expect((await api.search.$get({ query: { q: "内部讨论" } })).status).toBe(401);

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

  test("按时间：一周内的，或者从某一刻起到某一刻为止", async () => {
    const now = Math.floor(Date.now() / 1000);
    const day = 86_400;
    for (const days of [1, 10, 40]) {
      const id = await thread(`调剂信息汇总第 ${days} 天`, "名额");
      await db
        .updateTable("threads")
        .set({ created_at: new Date((now - days * day) * 1000) })
        .where("id", "=", id)
        .execute();
    }
    expect(await spanned({})).toEqual(["1", "10", "40"]);
    expect(await spanned({ since: "week" })).toEqual(["1"]);
    expect(await spanned({ since: String(now - 30 * day) })).toEqual(["1", "10"]);
    expect(await spanned({ since: String(now - 40 * day), until: String(now - 10 * day) })).toEqual(
      ["40"],
    );
  });

  describe("一个也没找到时，列出相近的", () => {
    let poster = as("");
    beforeAll(async () => {
      poster = as(await login((await createUser()).id));
      await thread("套磁哪里的都行", "校外的老师，也算导师", [], poster);
      await thread("校外的那位导师回了", "求问", [], poster);
      await thread("导师人很好", "求问", [], poster);
    });

    test("多数的词都有的，标题里有的在前；找到了就不列", async () => {
      expect(await nearTo({ q: "校外导师" })).toEqual({
        found: 0,
        near: ["校外的那位导师回了", "套磁哪里的都行"],
        words: ["校外", "导师"],
      });
      expect(await nearTo({ q: "校外的那位" })).toMatchObject({ found: 1, near: [] });
      expect((await nearTo({ q: "校外导师", cursor: "20" })).near).toEqual([]);
      expect((await nearTo({ q: "校外食堂" })).near).toEqual([]);
    });

    test("标题里有的词算双倍；同样多的，写法更接近的在前", async () => {
      await thread("随便问问", "食堂好吃，宿舍也近，校区不大", [], poster);
      await thread("食堂离宿舍远吗", "求问", [], poster);
      expect((await nearTo({ q: "食堂宿舍校区" })).near).toEqual(["食堂离宿舍远吗", "随便问问"]);

      await thread("怎么找相关的论文", "求问", [], poster);
      await thread("论文怎么样才算写完", "求问", [], poster);
      expect((await nearTo({ q: "怎么找论文" })).near).toEqual([
        "怎么找相关的论文",
        "论文怎么样才算写完",
      ]);
    });

    test("在同样的筛选里找；说到学校的，只列这所学校的", async () => {
      expect((await nearTo({ q: "校外导师", kind: "question" })).near).toEqual([]);
      expect((await nearTo({ q: "校外导师", title_only: "true" })).near).toEqual([
        "校外的那位导师回了",
      ]);

      const short_names = ["湖大"];
      await api.tags.$post({ json: { name: "平湖大学", kind: "school", short_names } }, admin);
      await thread("听说要找校外的", "求问", ["平湖大学"], poster);
      expect((await nearTo({ q: "湖大校外导师" })).near).toEqual(["听说要找校外的"]);
    });

    test("只搜标题时，正文里有的词不加分", async () => {
      await thread("导师招生联系实习项目成绩", "求问", [], poster);
      await thread("导师招生联系实习项目", "成绩排名英语", [], poster);
      const q = "导师 招生 联系 实习 项目 成绩 排名 英语";
      expect((await nearTo({ q, title_only: "true" })).near).toEqual([
        "导师招生联系实习项目成绩",
        "导师招生联系实习项目",
      ]);
    });

    test("看不了的版块里的不列", async () => {
      const id = await thread("内部的校外名单和导师", "求问", [], poster);
      const board_id = db.selectFrom("boards").select("id").where("slug", "=", "in");
      await db.updateTable("threads").set({ board_id }).where("id", "=", id).execute();
      expect((await nearTo({ q: "校外导师" })).near).not.toContain("内部的校外名单和导师");
    });
  });

  test("相似问题：用提问原文找到最像的帖子", async () => {
    const id = await thread("南京大学软件学院预推免面试问什么", "面试流程");
    const [best] = await similarTo("请问南大软院的预推免面试一般问些什么？");
    expect(best.thread.id).toBe(id);
    expect(best.score).toBeGreaterThan(0);
    expect(best.score).toBeLessThan(1);
  });

  test("相似问题：问的是哪所学校，就先列那所学校的，写的是哪个名字都行", async () => {
    const short_names = ["临大", "LHU"];
    await api.tags.$post({ json: { name: "临海大学", kind: "school", short_names } }, admin);
    const poster = as(await login((await createUser()).id));
    await thread("北岭大学暑期营什么时候开营", "求问", [], poster);
    const asked = await thread("临大暑期营开营时间", "求问", ["临海大学"], poster);
    const [best] = await similarTo("LHU 暑期营什么时候开营");
    expect(best.thread.id).toBe(asked);
    expect(best.score).toBeLessThan(1);
  });

  test("相似问题：长帖子里什么词都有，也排不过问同一件事的短帖子", async () => {
    const asked = await thread("浙大计院夏令营机试考什么", "求问机试的题型和难度");
    const story = ["浙大的夏令营我也报了", "机试考了图论和动态规划", "计院的面试问了项目"];
    await thread("我的保研复盘", Array.from({ length: 40 }, (_, i) => story[i % 3]).join("，"));
    const [best] = await similarTo("浙江大学计算机学院的夏令营机试都考些什么？");
    expect(best.thread.id).toBe(asked);
  });
});
