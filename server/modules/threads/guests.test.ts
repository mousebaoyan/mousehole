import { testClient } from "hono/testing";
import { beforeAll, describe, expect, test } from "vitest";
import { as, createUser, login, ownerSession } from "../../../test/fixtures.ts";
import { app } from "../../app.ts";
import { db } from "../../platform/db.ts";

const api = testClient(app).api.v1;

type Who = { headers: Record<string, string> };

const NAME = "不该给访客看到的名字";
const guest: Who = { headers: {} };
let admin = as("");
let owner = as("");
let author = { id: 0, who: as("") };
let replier = { id: 0, who: as("") };
let frozen = as("");

async function person(level = 1) {
  const { id } = await createUser("user", level);
  await db.updateTable("users").set({ display_name: NAME }).where("id", "=", id).execute();
  return { id, who: as(await login(id)) };
}

async function post(who: Who, board: string, title: string) {
  const res = await api.threads.$post(
    { json: { board, title, content: { markdown: "只给成员看的正文" } } },
    who,
  );
  if (!res.ok) throw new Error(`status ${res.status}`);
  return (await res.json()).id;
}

async function reply(who: Who, thread: number, markdown: string) {
  const res = await api.threads[":id"].posts.$post(
    { param: { id: String(thread) }, json: { content: { markdown } } },
    who,
  );
  if (!res.ok) throw new Error(`status ${res.status}`);
  return (await res.json()).id;
}

async function listed(who: Who, query: { board?: string; lines?: "true" } = {}) {
  const res = await api.threads.$get({ query: { view: "created", ...query } }, who);
  if (!res.ok) throw new Error(`status ${res.status}`);
  return (await res.json()).items;
}

const boards = async (who: Who) =>
  (await (await api.boards.$get({}, who)).json()).items.map((b) => b.slug);

function open(id: number, who: Who) {
  return api.threads[":id"].$get({ param: { id: String(id) } }, who);
}

function showTitles(on: boolean) {
  return api.admin.settings.$patch({ json: { site: { guest_titles: on } } }, owner);
}

const ids = { open: 0, inner: 0, level: 0, answer: 0 };

beforeAll(async () => {
  admin = as(await login((await createUser("admin")).id));
  owner = await ownerSession();
  await api.boards.$post({ json: { slug: "open", name: "公开", visibility: "public" } }, admin);
  await api.boards.$post({ json: { slug: "inner", name: "成员", visibility: "members" } }, admin);
  await api.boards.$post({ json: { slug: "level", name: "L2 起", read_level: 2 } }, admin);
  author = await person(2);
  replier = await person();
  const left = await person();
  await db
    .updateTable("users")
    .set({ member_status: "frozen" })
    .where("id", "=", left.id)
    .execute();
  frozen = left.who;
  ids.open = await post(author.who, "open", "公开版块的帖子");
  ids.inner = await post(author.who, "inner", "仅成员版块的帖子");
  ids.level = await post(author.who, "level", "L2 版块的帖子");
  await reply(replier.who, ids.open, "公开的回复");
  ids.answer = await reply(replier.who, ids.inner, "只给成员看的回复");
});

describe("访客看仅成员版块", () => {
  test("列表里只有标题：没有楼主、回复的人和那一句话；公开版块的照常", async () => {
    for (const who of [guest, frozen]) {
      const threads = await listed(who, { lines: "true" });
      const inner = threads.find((t) => t.id === ids.inner);
      expect(inner).toMatchObject({ title: "仅成员版块的帖子", reply_count: 1 });
      expect(inner).toMatchObject({ author: null, posters: [], line: null });
      expect(JSON.stringify(inner)).not.toContain(NAME);
      expect(JSON.stringify(inner)).not.toContain("只给成员看");
      expect(threads.find((t) => t.id === ids.open)).toMatchObject({
        author: { id: author.id },
        posters: [{ id: replier.id }],
        line: { kind: "reply", text: "公开的回复" },
      });
      expect(threads.map((t) => t.id)).not.toContain(ids.level);
      expect(await boards(who)).toEqual(expect.arrayContaining(["open", "inner"]));
      expect(await boards(who)).not.toContain("level");
    }
    const [inner] = await listed(replier.who, { board: "inner", lines: "true" });
    expect(inner).toMatchObject({ author: { id: author.id }, posters: [{ id: replier.id }] });

    const fresh = await api.threads.new.$get({ query: { since: "0" } });
    const added = (await fresh.json()).items.find((t) => t.id === ids.inner);
    expect(added).toMatchObject({ author: null, posters: [], line: null });
  });

  test("打开帖子只得到标题，访客要先登录，冻结的账号不行；楼层、回应、短评和新回复的推送都拿不到", async () => {
    const closed = await open(ids.inner, guest);
    expect(closed.status).toBe(401);
    expect(await closed.json()).toEqual({
      error: { code: "login_required", message: "仅成员可查看，请先登录" },
      title: "仅成员版块的帖子",
    });
    const left = await open(ids.inner, frozen);
    expect(left.status).toBe(403);
    expect(await left.json()).toMatchObject({ title: "仅成员版块的帖子" });

    const thread = { id: String(ids.inner) };
    const floor = { id: String(ids.answer) };
    const answers = await Promise.all([
      api.threads[":id"].posts.$get({ param: thread, query: {} }),
      api.threads[":id"].stream.$get({ param: thread }),
      api.posts[":id"].$get({ param: floor, query: {} }),
      api.posts[":id"].replies.$get({ param: floor, query: {} }),
      api.posts[":id"].reactions.$get({ param: floor, query: {} }),
      api.posts[":id"].boosts.$get({ param: floor }),
      api.search.$get({ query: { q: "成员版块" } }),
      api.search.similar.$get({ query: { text: "仅成员版块的帖子" } }),
      api.threads.frequent.$get({ query: {} }),
      api.badges[":id"].$get({ param: { id: "1" }, query: {} }),
    ]);
    expect(answers.map((res) => res.status)).toEqual(Array(10).fill(401));
    expect((await open(ids.inner, replier.who)).status).toBe(200);
    expect((await open(ids.open, guest)).status).toBe(200);
  });

  test("要等级的版块，访客不知道有：帖子不存在", async () => {
    expect((await open(ids.level, guest)).status).toBe(404);
    expect((await open(ids.level, replier.who)).status).toBe(403);
    const board = await api.threads.$get({ query: { board: "level" } });
    expect(board.status).toBe(404);
  });

  test("站点设置关掉标题后，访客只看得到公开的版块，打开帖子也不说标题", async () => {
    await showTitles(false);
    expect((await listed(guest)).map((t) => t.id)).toEqual([ids.open]);
    expect(await boards(guest)).not.toContain("inner");
    expect((await api.threads.$get({ query: { board: "inner" } })).status).toBe(404);
    const closed = await open(ids.inner, guest);
    expect(closed.status).toBe(401);
    expect(await closed.json()).toMatchObject({ title: null });
    expect(await boards(replier.who)).toContain("inner");
    await showTitles(true);
  });

  test("被合并的帖子的旧地址，访客也跟到留下的那个", async () => {
    const gone = await post(author.who, "inner", "问过两遍的帖子");
    await db
      .insertInto("thread_merges")
      .values({ thread_id: gone, post_ids: [ids.answer] })
      .execute();
    await db
      .updateTable("threads")
      .set({ deleted_at: new Date() })
      .where("id", "=", gone)
      .execute();
    const res = await open(gone, guest);
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({
      error: { code: "thread_merged" },
      thread_id: ids.inner,
      floor: 2,
    });
  });
});

describe("我的内容仅成员可见", () => {
  test("访客连标题也看不到；公开版块里 TA 的楼层只剩楼层号，短评不显示；成员照常", async () => {
    const shy = await person();
    const own = await post(shy.who, "open", "不给访客看的帖子");
    const hidden = await reply(shy.who, ids.open, "藏起来的回复");
    await api.posts[":id"].reaction.$put(
      { param: { id: String(hidden) }, json: { emoji: "heart" } },
      author.who,
    );
    const theirs = await reply(author.who, ids.open, "楼主的补充");
    await api.posts[":id"].boost.$put(
      { param: { id: String(theirs) }, json: { body: "藏起来的短评" } },
      shy.who,
    );
    await api.me.$patch({ json: { hide_from_guests: true } }, shy.who);

    expect((await listed(guest)).map((t) => t.id)).not.toContain(own);
    expect((await listed(author.who)).map((t) => t.id)).toContain(own);
    const closed = await open(own, guest);
    expect(closed.status).toBe(401);
    expect(await closed.json()).toMatchObject({ title: null });
    const xml = await (await app.request("/sitemap.xml")).text();
    expect(xml).not.toContain(`/t/${own}<`);

    const floors = async (who: Who) => {
      const param = { id: String(ids.open) };
      const res = await api.threads[":id"].posts.$get({ param, query: {} }, who);
      if (!res.ok) throw new Error(`status ${res.status}`);
      return (await res.json()).items;
    };
    const seen = await floors(guest);
    expect(seen.find((p) => p.id === hidden)).toMatchObject({
      members_only: true,
      html: "",
      like_count: 0,
      reactions: {},
    });
    expect(seen.find((p) => p.id === theirs)?.boosts).toEqual([]);
    const all = await floors(replier.who);
    expect(all.find((p) => p.id === hidden)).toMatchObject({ members_only: false, like_count: 1 });
    expect(all.find((p) => p.id === theirs)?.boosts).toHaveLength(1);

    const param = { id: String(hidden) };
    const reactions = await api.posts[":id"].reactions.$get({ param, query: {} });
    expect(await reactions.json()).toMatchObject({ items: [] });
  });
});
