import { testClient } from "hono/testing";
import { expect, test } from "vitest";
import { as, createUser, login, nextQq } from "../test/fixtures.ts";
import { broken } from "../test/mousepocket/broken.ts";
import contract from "../test/mousepocket/contract.json" with { type: "json" };
import { app, describeApi } from "./app.ts";
import { createBotToken } from "./modules/auth/tokens.ts";
import { env } from "./platform/env.ts";

const api = testClient(app).api.v1;

// One schema the generator can't convert fails the whole document.
test("接口文档能生成", async () => {
  const res = await app.request("/api/v1/openapi.json");
  expect(res.status).toBe(200);
});

// Phones that don't update go on asking for the same (docs/design.md §6.8).
test("鼠兜用到的接口都还在", () => {
  expect(broken(contract, describeApi())).toEqual([]);
});

test("没登录的人只能调访客的接口，其他的不看请求带了什么就拒绝", async () => {
  const refused: string[] = [];
  for (const [path, item] of Object.entries(describeApi().paths ?? {})) {
    for (const method of ["get", "post", "put", "patch", "delete"] as const) {
      const access = String(item[method]?.["x-access"] ?? "访客");
      if (/^(?:访客|发起口令的浏览器)/.test(access)) continue;
      const res = await app.request(`/api/v1${path}`, {
        method: method.toUpperCase(),
        headers: { origin: env.PUBLIC_URL },
      });
      expect(res.status, `${method} ${path}`).toBe(401);
      refused.push(path);
    }
  }
  expect(refused).toContain("/threads/{id}/posts");
});

test("bot 的接口只给 bot：网页登录和成员的令牌都不行，只要 read 的也一样", async () => {
  const { id } = await createUser("moderator", 3);
  const web = as(await login(id));
  const minted = await api.me.tokens.$post({ json: { name: "Codex", scopes: ["read"] } }, web);
  if (minted.status !== 201) throw new Error(`status ${minted.status}`);
  const agent = { headers: { authorization: `Bearer ${(await minted.json()).token}` } };
  const { token } = await createBotToken(
    { userId: id, operatorId: null, tokenId: null, via: "web", ip: null, userAgent: null },
    { name: "插件", botQq: nextQq(), scopes: ["read", "sync"] },
  );
  const bot = { headers: { authorization: `Bearer ${token}` } };

  const weekly = (who?: { headers: Record<string, string> }) =>
    api.bot.stats.weekly.$get({ query: {} }, who);
  expect((await weekly()).status).toBe(401);
  for (const who of [web, agent]) {
    const res = await weekly(who);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: { code: "forbidden" } });
    expect((await api.bot.groups.$get({}, who)).status).toBe(403);
  }
  // Before the body is read: a garbled one doesn't get a 400 first.
  const garbled = await app.request("/api/v1/bot/auth/links", {
    method: "POST",
    headers: { ...agent.headers, "content-encoding": "gzip" },
    body: "x",
  });
  expect(garbled.status).toBe(403);
  expect((await weekly(bot)).status).toBe(200);
  expect((await api.bot.groups.$get({}, bot)).status).toBe(200);
});
