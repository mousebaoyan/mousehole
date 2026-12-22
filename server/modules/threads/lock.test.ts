import { testClient } from "hono/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { as, countsKept, createUser, inTurn, login } from "../../../test/fixtures.ts";
import { app } from "../../app.ts";
import { db } from "../../platform/db.ts";
import { drawDue } from "./lotteries.ts";

afterAll(countsKept);

const api = testClient(app).api.v1;

type Who = { headers: Record<string, string> };

let moderator: Who;
let author: Who;
let other: Who;

beforeAll(async () => {
  const admin = as(await login((await createUser("admin")).id));
  await api.boards.$post({ json: { slug: "lock", name: "同时" } }, admin);
  moderator = as(await login((await createUser("moderator")).id));
  author = as(await login((await createUser("user", 2)).id));
  other = as(await login((await createUser()).id));
});

type NewThread = Parameters<typeof api.threads.$post>[0]["json"];

const QUESTION = { kind: "question" as const };
const POLL = { kind: "poll" as const, poll: { options: ["去", "不去"] } };
const LOTTERY = {
  kind: "lottery" as const,
  lottery: {
    prizes: [{ name: "一本书", winners: 1 }],
    draws_at: Math.floor(Date.now() / 1000) + 3600,
  },
};

// A thread by `author` with a reply by `other`: its ID, its opening post's and the reply's.
async function newThread(extra: Partial<NewThread> = {}) {
  const res = await api.threads.$post(
    { json: { board: "lock", title: "同时改的帖子", content: { markdown: "主楼" }, ...extra } },
    author,
  );
  if (!res.ok) throw new Error(`status ${res.status}: ${await res.text()}`);
  const thread = await res.json();
  const param = { id: String(thread.id) };
  const reply = await api.threads[":id"].posts.$post(
    { param, json: { content: { markdown: "一条回复" } } },
    other,
  );
  if (!reply.ok) throw new Error(`status ${reply.status}`);
  const opening = await db
    .selectFrom("posts")
    .select("id")
    .where("thread_id", "=", thread.id)
    .where("floor", "=", 1)
    .executeTakeFirstOrThrow();
  return {
    param,
    id: thread.id,
    opening: { id: String(opening.id) },
    reply: { id: String((await reply.json()).id) },
    option: thread.poll?.options[0].id ?? 0,
  };
}

type Thread = Awaited<ReturnType<typeof newThread>>;

// Neither may hold any of the thread's floors while it waits for the thread, or the two could wait
// for each other.
function onThread<T>(thread: Thread, first: () => Promise<unknown>, second: () => Promise<T>) {
  return inTurn(
    sql`SELECT id FROM threads WHERE id = ${thread.id} FOR NO KEY UPDATE`,
    first,
    second,
    (trx) =>
      sql`SELECT id FROM posts WHERE thread_id = ${thread.id} FOR UPDATE NOWAIT`.execute(trx),
  );
}

function remove(thread: Thread) {
  return api.threads[":id"].$delete({ param: thread.param }, moderator);
}

const markdown = "写的时候帖子没了";

const WRITES: [string, Partial<NewThread>, (t: Thread) => Promise<{ status: number }>][] = [
  [
    "回复",
    {},
    (t) =>
      api.threads[":id"].posts.$post({ param: t.param, json: { content: { markdown } } }, other),
  ],
  [
    "投票",
    POLL,
    (t) =>
      api.threads[":id"].poll.vote.$put({ param: t.param, json: { options: [t.option] } }, other),
  ],
  ["结束投票", POLL, (t) => api.threads[":id"].poll.close.$post({ param: t.param }, author)],
  ["参与抽奖", LOTTERY, (t) => api.threads[":id"].lottery.entry.$put({ param: t.param }, other)],
  ["退出抽奖", LOTTERY, (t) => api.threads[":id"].lottery.entry.$delete({ param: t.param }, other)],
  ["取消抽奖", LOTTERY, (t) => api.threads[":id"].lottery.cancel.$post({ param: t.param }, author)],
  [
    "采纳",
    QUESTION,
    (t) =>
      api.threads[":id"].answers[":post"].$put({ param: { ...t.param, post: t.reply.id } }, author),
  ],
  [
    "改标题",
    {},
    (t) => api.threads[":id"].$patch({ param: t.param, json: { title: "换一个标题" } }, author),
  ],
  [
    "隐藏帖子",
    {},
    (t) => api.threads[":id"].$patch({ param: t.param, json: { status: "hidden" } }, moderator),
  ],
  [
    "编辑楼层",
    {},
    (t) => api.posts[":id"].$patch({ param: t.reply, json: { content: { markdown } } }, other),
  ],
  ["删除楼层", {}, (t) => api.posts[":id"].$delete({ param: t.reply }, other)],
  [
    "隐藏楼层",
    {},
    (t) => api.posts[":id"].$patch({ param: t.reply, json: { status: "hidden" } }, moderator),
  ],
  [
    "点赞主楼",
    {},
    (t) => api.posts[":id"].reaction.$put({ param: t.opening, json: { emoji: "heart" } }, other),
  ],
  [
    "留短评",
    {},
    (t) => api.posts[":id"].boost.$put({ param: t.opening, json: { body: "好" } }, other),
  ],
];

describe("同时改一个帖子", () => {
  test.each(WRITES)("%s时帖子刚被删掉：返回 404，什么都没写进去", async (_, extra, write) => {
    const thread = await newThread(extra);
    const res = await onThread(
      thread,
      () => remove(thread),
      () => write(thread),
    );
    expect(res.status).toBe(404);
  });

  test("那一层刚被删掉或隐藏时点赞、留短评：返回 404", async () => {
    const thread = await newThread();
    const drop = () => api.posts[":id"].$delete({ param: thread.reply }, other);
    const like = () =>
      api.posts[":id"].reaction.$put({ param: thread.reply, json: { emoji: "heart" } }, author);
    expect((await onThread(thread, drop, like)).status).toBe(404);

    const { reply: param, ...another } = await newThread();
    const hide = () => api.posts[":id"].$patch({ param, json: { status: "hidden" } }, moderator);
    const boost = () => api.posts[":id"].boost.$put({ param, json: { body: "好" } }, author);
    expect((await onThread({ reply: param, ...another }, hide, boost)).status).toBe(404);
  });

  test("到了开奖时间，帖子刚被隐藏：先不开，恢复后再开", async () => {
    const thread = await newThread(LOTTERY);
    const due = sql`UPDATE lotteries SET draws_at = now() WHERE thread_id = ${thread.id}`;
    await due.execute(db);
    const drawnAt = async () =>
      (
        await db
          .selectFrom("lotteries")
          .select("drawn_at")
          .where("thread_id", "=", thread.id)
          .executeTakeFirstOrThrow()
      ).drawn_at;
    const show = (status: "hidden" | "visible") =>
      api.threads[":id"].$patch({ param: thread.param, json: { status } }, moderator);

    await onThread(thread, () => show("hidden"), drawDue);
    expect(await drawnAt()).toBeNull();
    expect((await show("visible")).status).toBe(200);
    await drawDue();
    expect(await drawnAt()).not.toBeNull();
  });

  test("今天第一次活跃就回复，同时上报在读同一个帖子：都成功", async () => {
    const thread = await newThread();
    const { id } = await createUser();
    const reader = as(await login(id));
    await db.deleteFrom("active_days").where("user_id", "=", id).execute();
    const replying = async () => {
      const json = { content: { markdown: "边读边回" } };
      const res = await api.threads[":id"].posts.$post({ param: thread.param, json }, reader);
      expect(res.status).toBe(201);
    };
    const res = await inTurn(
      sql`SELECT id FROM users WHERE id = ${id} FOR NO KEY UPDATE`,
      replying,
      () =>
        api.threads[":id"].read.$post(
          { param: thread.param, json: { floors: [[1, 2]], seconds: 10 } },
          reader,
        ),
    );
    expect(res.status).toBe(204);
  });

  test("同一个人同时点两次赞只算一次", async () => {
    const thread = await newThread();
    const like = () =>
      api.posts[":id"].reaction.$put({ param: thread.opening, json: { emoji: "heart" } }, other);
    expect((await onThread(thread, like, like)).status).toBe(204);
    const post = await db
      .selectFrom("posts")
      .select(["like_count", "reactions"])
      .where("id", "=", Number(thread.opening.id))
      .executeTakeFirstOrThrow();
    expect(post).toEqual({ like_count: 1, reactions: { heart: 1 } });
  });
});
