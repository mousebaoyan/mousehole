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
