import { testClient } from "hono/testing";
import { beforeAll, describe, expect, test } from "vitest";
import { as, createUser, login } from "../../../test/fixtures.ts";
import { app } from "../../app.ts";
import { db } from "../../platform/db.ts";

const api = testClient(app).api.v1;

const DAY = 86_400;
const now = Math.floor(Date.now() / 1000);
let writer = as("");

beforeAll(async () => {
  writer = as(await login((await createUser("admin")).id));
  await api.boards.$post({ json: { slug: "spans", name: "闲聊" } }, writer);
});

function daysAgo(days: number) {
  return new Date((now - days * DAY) * 1000);
}

async function newThread() {
  const res = await api.threads.$post(
    { json: { board: "spans", title: "帖子标题", content: { markdown: "正文" } } },
    writer,
  );
  if (!res.ok) throw new Error(`status ${res.status}`);
  return (await res.json()).id;
}

async function tagged(board: string, tags: string[]) {
  const json = { board, title: "帖子标题", content: { markdown: "正文" }, tags };
  const res = await api.threads.$post({ json }, writer);
  if (!res.ok) throw new Error(`status ${res.status}`);
  return (await res.json()).id;
}

async function list(
  view: "latest" | "created" | "read" | "posted" | "bookmarked",
  span: { since?: number; until?: number },
  who: { headers: Record<string, string> },
) {
  const query = { view, since: span.since?.toString(), until: span.until?.toString() };
  const res = await api.threads.$get({ query }, who);
  if (!res.ok) throw new Error(`status ${res.status}`);
  return (await res.json()).items;
}

async function latest(span: { since?: number }) {
  return (await list("latest", span, writer)).map((t) => t.id);
}

describe("列表按时间筛选", () => {
  test("收藏看收藏的时间，已读看最后阅读的时间，并带上这个时间", async () => {
    const [old, recent] = [await newThread(), await newThread()];
    const { id } = await createUser();
    const who = as(await login(id));
    await db
      .insertInto("thread_users")
      .values([
        { user_id: id, thread_id: old, bookmarked_at: daysAgo(10), last_read_at: daysAgo(2) },
        { user_id: id, thread_id: recent, bookmarked_at: daysAgo(1), last_read_at: daysAgo(20) },
      ])
      .execute();
    const listed = async (view: "bookmarked" | "read", span: { since?: number; until?: number }) =>
      (await list(view, span, who)).map((t) => [t.id, t.listed_at]);
    expect(await listed("bookmarked", {})).toEqual([
      [recent, now - DAY],
      [old, now - 10 * DAY],
    ]);
    expect(await listed("bookmarked", { since: now - 7 * DAY })).toEqual([[recent, now - DAY]]);
    expect(await listed("read", { since: now - 7 * DAY })).toEqual([[old, now - 2 * DAY]]);
    // The first moment is in it, the last isn't.
    const span = { since: now - 20 * DAY, until: now - 2 * DAY };
    expect(await listed("read", span)).toEqual([[recent, now - 20 * DAY]]);
  });

  test("我的帖子看自己什么时候在里面发言，不看别人最后回复的时间", async () => {
    const thread = await newThread();
    const { id } = await createUser();
    const who = as(await login(id));
    const reply = (from: typeof who) =>
      api.threads[":id"].posts.$post(
        { param: { id: String(thread) }, json: { content: { markdown: "回复" } } },
        from,
      );
    await reply(who);
    await db
      .updateTable("posts")
      .set({ created_at: daysAgo(40) })
      .where("author_id", "=", id)
      .execute();
    await reply(writer);
    expect(await list("posted", { since: now - 30 * DAY }, who)).toEqual([]);
    expect((await list("posted", { since: now - 50 * DAY }, who)).map((t) => t.id)).toEqual([
      thread,
    ]);
  });

  test("置顶的帖子不占筛选后的列表", async () => {
    const pinned = await newThread();
    await db
      .updateTable("threads")
      .set({ pinned: 2, created_at: daysAgo(60), last_post_at: daysAgo(60) })
      .where("id", "=", pinned)
      .execute();
    expect((await latest({}))[0]).toBe(pinned);
    expect(await latest({ since: now - 30 * DAY })).not.toContain(pinned);
    expect((await latest({ since: now - 70 * DAY })).at(-1)).toBe(pinned);
  });
});

describe("按标签和版块筛选", () => {
  const TAGS = ["厦门大学", "夏令营", "导师"];
  let ids: number[] = [];
  let reader = as("");

  async function narrowings(query: {
    tag?: string | string[];
    view?: "bookmarked";
    board?: string;
  }) {
    const res = await api.threads.tags.$get({ query }, reader);
    if (!res.ok) throw new Error(`status ${res.status}`);
    const { total, boards, tags } = await res.json();
    return {
      total,
      boards: boards.map((b) => [b.slug, b.count]),
      tags: tags.map((t) => [t.name, t.count]),
    };
  }

  beforeAll(async () => {
    const kinds = ["school", "topic", "topic"] as const;
    for (const [i, name] of TAGS.entries()) {
      await api.tags.$post({ json: { name, kind: kinds[i] } }, writer);
    }
    for (const slug of ["asks", "tales"]) {
      await api.boards.$post({ json: { slug, name: slug } }, writer);
    }
    ids = [
      await tagged("asks", ["厦门大学", "夏令营"]),
      await tagged("asks", ["厦门大学", "夏令营", "导师"]),
      await tagged("tales", ["厦门大学", "导师"]),
      await tagged("asks", ["夏令营"]),
    ];
    const { id } = await createUser();
    reader = as(await login(id));
    await db
      .insertInto("thread_users")
      .values({ user_id: id, thread_id: ids[2], bookmarked_at: new Date() })
      .execute();
  });

  test("带几个标签时要同时有", async () => {
    const listed = async (tag: string | string[]) => {
      const res = await api.threads.$get({ query: { tag, view: "created" } }, reader);
      if (!res.ok) throw new Error(`status ${res.status}`);
      return (await res.json()).items.map((t) => t.id);
    };
    expect(await listed("厦门大学")).toEqual([ids[2], ids[1], ids[0]]);
    expect(await listed(["厦门大学", "夏令营"])).toEqual([ids[1], ids[0]]);
    expect(await listed(["厦门大学", "夏令营", "导师"])).toEqual([ids[1]]);
    const unknown = await api.threads.$get({ query: { tag: ["厦门大学", "没有这个"] } }, reader);
    expect(unknown.status).toBe(404);
  });

  test("说出一个列表里有哪些版块和标签、各有几个，多的在前", async () => {
    expect(await narrowings({ tag: "厦门大学" })).toEqual({
      total: 3,
      boards: [
        ["asks", 2],
        ["tales", 1],
      ],
      tags: [
        ["厦门大学", 3],
        ["夏令营", 2],
        ["导师", 2],
      ],
    });
    expect(await narrowings({ tag: ["厦门大学", "导师"], board: "tales" })).toEqual({
      total: 1,
      boards: [["tales", 1]],
      tags: [
        ["厦门大学", 1],
        ["导师", 1],
      ],
    });
    expect((await narrowings({ view: "bookmarked" })).total).toBe(1);
  });

  test("自己的列表里有什么，没登录的看不了", async () => {
    const res = await api.threads.tags.$get({ query: { view: "bookmarked" } });
    expect(res.status).toBe(401);
  });
});
