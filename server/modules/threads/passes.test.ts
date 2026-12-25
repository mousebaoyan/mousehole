import { testClient } from "hono/testing";
import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { as, createUser, login, nextQq } from "../../../test/fixtures.ts";
import { app } from "../../app.ts";
import { db } from "../../platform/db.ts";
import { env } from "../../platform/env.ts";
import { createBotToken } from "../auth/tokens.ts";
import { passLink } from "./passes.ts";

const api = testClient(app).api.v1;

const DAY_MS = 86_400_000;
let member = as("");
let shy = as("");
const ids = { linked: 0, other: 0, level: 0, answer: 0 };
let lastAddress = 0;

beforeAll(async () => {
  const admin = as(await login((await createUser("admin")).id));
  const { id } = await createUser("user", 2);
  member = as(await login(id));
  shy = as(await login((await createUser()).id));
  await api.boards.$post({ json: { slug: "inner", name: "成员", visibility: "members" } }, admin);
  await api.boards.$post({ json: { slug: "level", name: "L2 起", read_level: 2 } }, admin);
  for (const [key, board] of [
    ["linked", "inner"],
    ["other", "inner"],
    ["level", "level"],
  ] as const) {
    const res = await api.threads.$post(
      { json: { board, title: "群里发了链接的帖子", content: { markdown: "正文" } } },
      member,
    );
    if (!res.ok) throw new Error(`status ${res.status}`);
    ids[key] = (await res.json()).id;
  }
  const param = { id: String(ids.linked) };
  const reply = await api.threads[":id"].posts.$post(
    { param, json: { content: { markdown: "不给访客看的人的回复" } } },
    shy,
  );
  if (!reply.ok) throw new Error(`status ${reply.status}`);
  ids.answer = (await reply.json()).id;
  await api.me.$patch({ json: { hide_from_guests: true } }, shy);
});

afterEach(() => {
  vi.useRealTimers();
});

// Someone who isn't logged in, at an address of their own unless told otherwise, who followed a link.
function follower(link: string, address = `10.0.0.${++lastAddress}`) {
  const given = /\/t\/(\d+)\/([0-9a-z]{8})(?:\?floor=\d+)?$/.exec(link);
  if (!given) throw new Error(`no pass in ${link}`);
  return { headers: { "x-real-ip": address, "x-pass": `${given[1]}.${given[2]}` } };
}

async function opens(id: number, who: { headers: Record<string, string> }) {
  return (await api.threads[":id"].$get({ param: { id: String(id) } }, who)).status;
}

test("bot 的链接不用登录就能看那一个帖子和里面的楼层，别的帖子不行；设了不给访客看的人，楼层还是不给", async () => {
  const link = passLink(ids.linked, 2);
  expect(link).toMatch(new RegExp(`^${env.PUBLIC_URL}/t/${ids.linked}/[0-9a-z]{8}\\?floor=2$`));
  const who = follower(link);
  expect(await opens(ids.linked, who)).toBe(200);
  expect(await opens(ids.other, who)).toBe(401);

  const param = { id: String(ids.linked) };
  const res = await api.threads[":id"].posts.$get({ param, query: {} }, who);
  if (!res.ok) throw new Error(`status ${res.status}`);
  const [opening, answer] = (await res.json()).items;
  expect(opening.html).toContain("正文");
  expect(answer).toMatchObject({ id: ids.answer, members_only: true, html: "" });
  const boosts = await api.posts[":id"].boosts.$get({ param: { id: String(opening.id) } }, who);
  expect(boosts.status).toBe(200);
});

test("发出的当天和之后 7 天有效，过后要登录；要等级的版块和自己设了不给访客看的帖子，链接也打不开", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const link = passLink(ids.linked);
  vi.setSystemTime(Date.now() + 7 * DAY_MS);
  expect(await opens(ids.linked, follower(link))).toBe(200);
  vi.setSystemTime(Date.now() + DAY_MS);
  expect(await opens(ids.linked, follower(link))).toBe(401);
  vi.useRealTimers();

  expect(await opens(ids.level, follower(passLink(ids.level)))).toBe(404);
  await db
    .updateTable("threads")
    .set((eb) => ({
      author_id: eb.selectFrom("posts").select("author_id").where("id", "=", ids.answer),
    }))
    .where("id", "=", ids.other)
    .execute();
  expect(await opens(ids.other, follower(passLink(ids.other)))).toBe(401);
});

test("猜错 20 个后，这个地址 10 分钟内拿对的也不行，别处照常；过期的、反复点的同一个坏链接不算猜", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const right = follower(passLink(ids.linked), "10.9.9.9");
  const old = follower(passLink(ids.linked), "10.9.9.9");
  vi.setSystemTime(Date.now() + 20 * DAY_MS);
  for (let i = 0; i < 30; i++) expect(await opens(ids.linked, old)).toBe(401);
  vi.useRealTimers();
  const guess = (n: number) => ({
    headers: { ...right.headers, "x-pass": `${ids.linked}.guess${String(n).padStart(3, "0")}` },
  });
  for (let i = 0; i < 30; i++) expect(await opens(ids.linked, guess(0))).toBe(401);
  expect(await opens(ids.linked, right)).toBe(200);

  for (let i = 1; i < 20; i++) expect(await opens(ids.linked, guess(i))).toBe(401);
  expect(await opens(ids.linked, right)).toBe(429);
  expect(await opens(ids.linked, follower(passLink(ids.linked)))).toBe(200);
});

test("给 bot 的帖子地址带通行码，给成员的不带", async () => {
  const { id } = await createUser();
  const { token } = await createBotToken(
    { userId: id, operatorId: null, tokenId: null, via: "web", ip: null, userAgent: null },
    { name: "插件", botQq: nextQq(), scopes: ["read"] },
  );
  const url = async (who: { headers: Record<string, string> }) => {
    const res = await api.threads[":id"].$get({ param: { id: String(ids.linked) } }, who);
    if (!res.ok) throw new Error(`status ${res.status}`);
    return (await res.json()).url;
  };
  expect(await url({ headers: { authorization: `Bearer ${token}` } })).toBe(passLink(ids.linked));
  expect(await url(member)).toBe(`${env.PUBLIC_URL}/t/${ids.linked}`);
});
