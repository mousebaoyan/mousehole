import { testClient } from "hono/testing";
import { beforeAll, describe, expect, test } from "vitest";
import { as, createUser, login } from "../../../test/fixtures.ts";
import { app } from "../../app.ts";
import { db } from "../../platform/db.ts";

const api = testClient(app).api.v1;

let asker = as("");
let helper = as("");
let other = as("");

beforeAll(async () => {
  const admin = as(await login((await createUser("admin")).id));
  await api.boards.$post({ json: { slug: "lines", name: "一句话" } }, admin);
  asker = as(await login((await createUser()).id));
  helper = as(await login((await createUser()).id));
  other = as(await login((await createUser()).id));
});

async function thread(title: string, more: { anonymous_replies?: boolean } = {}) {
  const res = await api.threads.$post(
    { json: { board: "lines", title, content: { markdown: "主楼" }, ...more } },
    asker,
  );
  if (!res.ok) throw new Error(`status ${res.status}`);
  return (await res.json()).id;
}

async function reply(id: number, who: typeof asker, markdown: string) {
  const res = await api.threads[":id"].posts.$post(
    { param: { id: String(id) }, json: { content: { markdown } } },
    who,
  );
  if (!res.ok) throw new Error(`status ${res.status}`);
  return (await res.json()).id;
}

function like(post: number, who: typeof asker) {
  return api.posts[":id"].reaction.$put(
    { param: { id: String(post) }, json: { emoji: "heart" } },
    who,
  );
}

async function listed(query: { view?: "unanswered" | "created"; lines?: "true" } = {}) {
  const res = await api.threads.$get({ query: { board: "lines", view: "created", ...query } });
  if (!res.ok) throw new Error(`status ${res.status}`);
  return (await res.json()).items;
}

const lineOf = async (id: number) =>
  (await listed({ lines: "true" })).find((t) => t.id === id)?.line;

describe("标题下的一句话", () => {
  test("引用赞最多的回复，不算楼主自己的；都没有赞时是第一个回答", async () => {
    const id = await thread("夏令营卡四非吗");
    expect(await lineOf(id)).toBeNull();
    const own = await reply(id, asker, "补充一下我的情况");
    const first = await reply(id, helper, "不卡，去年进了三个");
    const second = await reply(id, other, "**看排名**，前 5% 基本能过");
    await like(own, helper);
    await like(own, other);
    expect(await lineOf(id)).toMatchObject({ kind: "reply", text: "不卡，去年进了三个", floor: 3 });
    await like(second, helper);
    expect(await lineOf(id)).toMatchObject({ text: "看排名，前 5% 基本能过", floor: 4 });
    await like(first, asker);
    await like(first, other);
    expect(await lineOf(id)).toMatchObject({ floor: 3 });
  });

  test("匿名的回复不说是谁", async () => {
    const id = await thread("实验室怎么样", { anonymous_replies: true });
    await reply(id, helper, "挺好的");
    expect(await lineOf(id)).toMatchObject({
      text: "挺好的",
      author: { anonymous: true, number: 1 },
    });
  });

  test("没要的不带", async () => {
    await thread("不带一句话的");
    expect((await listed())[0]).not.toHaveProperty("line");
  });
});

describe("上次之后的新话题", () => {
  test("只有那以后的，最热的在前，带一共有几个", async () => {
    const old = await thread("三天前的话题");
    await db
      .updateTable("threads")
      .set({ created_at: new Date(Date.now() - 3 * 86_400_000) })
      .where("id", "=", old)
      .execute();
    const quiet = await thread("没人说话的话题");
    const busy = await thread("聊得多的话题");
    await reply(busy, helper, "一");
    await reply(busy, other, "二");
    const since = String(Math.floor(Date.now() / 1000) - 86_400);
    const res = await api.threads.new.$get({ query: { since } });
    const { items, total } = await res.json();
    const ids = items.map((t) => t.id);
    expect(ids).not.toContain(old);
    expect(ids.indexOf(busy)).toBeLessThan(ids.indexOf(quiet));
    expect(total).toBe(items.length);
    expect(items[ids.indexOf(busy)].line).toMatchObject({ text: "一" });
  });
});

describe("没人回的提问", () => {
  test("有人回了就不再列出", async () => {
    const id = await thread("有人知道吗");
    await db.updateTable("threads").set({ kind: "question" }).where("id", "=", id).execute();
    expect((await listed({ view: "unanswered" })).map((t) => t.id)).toContain(id);
    await reply(id, helper, "知道");
    expect((await listed({ view: "unanswered" })).map((t) => t.id)).not.toContain(id);
  });
});

test("一次取完整个帖子", async () => {
  const id = await thread("很长的帖子");
  for (let i = 0; i < 25; i++) await reply(id, i % 2 ? helper : other, `第 ${i} 条`);
  const floors = async (query: { limit?: string }) => {
    const res = await api.threads[":id"].posts.$get({ param: { id: String(id) }, query });
    if (!res.ok) throw new Error(`status ${res.status}`);
    return (await res.json()).items.length;
  };
  expect(await floors({})).toBe(20);
  expect(await floors({ limit: "500" })).toBe(26);
});
