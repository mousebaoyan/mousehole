import { testClient } from "hono/testing";
import { beforeAll, describe, expect, test } from "vitest";
import { as, createUser, login, nextQq, ownerSession } from "../../../test/fixtures.ts";
import { app } from "../../app.ts";
import { createBotToken } from "../auth/tokens.ts";

const api = testClient(app).api.v1;

let me = as("");

beforeAll(async () => {
  me = as(await login((await createUser()).id));
});

async function settings() {
  const res = await api.me.settings.$get({}, me);
  if (!res.ok) throw new Error(`status ${res.status}`);
  return res.json();
}

describe("设置", () => {
  test("默认：跟着 QQ 的名字、允许代发；站内通知都开，邮件只开回复、@ 这些跟自己直接相关的", async () => {
    expect(await settings()).toMatchObject({
      custom_name: null,
      allow_proxy: true,
      notify_prefs: {
        reply: { site: true, email: true },
        mention: { site: true, email: true },
        like: { site: true, email: false },
        watching: { site: true, email: false },
      },
    });
  });

  test("只改带了的字段；名字改了显示名跟着变；通知开关按类型整体替换", async () => {
    const res = await api.me.$patch(
      {
        json: {
          custom_name: " 夜猫子 ",
          custom_bio: "26 届，CV 方向",
          notify_prefs: { like: { site: false, email: true } },
        },
      },
      me,
    );
    expect(res.status).toBe(200);
    expect(await settings()).toMatchObject({
      custom_name: "夜猫子",
      custom_bio: "26 届，CV 方向",
      allow_proxy: true,
      notify_prefs: { like: { site: false, email: true }, reply: { site: true, email: true } },
    });
    const profile = await api.me.$get({}, me);
    if (!profile.ok) throw new Error(`status ${profile.status}`);
    expect(await profile.json()).toMatchObject({ display_name: "夜猫子" });
  });

  test("群聊收录默认不能自己关，站点设置开放了才能；再收回去，关掉的还是关着", async () => {
    const optional = async (on: boolean) =>
      api.admin.settings.$patch({ json: { site: { proxy_optional: on } } }, await ownerSession());

    expect((await api.me.$patch({ json: { allow_proxy: false } }, me)).status).toBe(403);
    expect(await settings()).toMatchObject({ allow_proxy: true, proxy_optional: false });

    await optional(true);
    expect((await api.me.$patch({ json: { allow_proxy: false } }, me)).status).toBe(200);
    expect(await settings()).toMatchObject({ allow_proxy: false, proxy_optional: true });

    await optional(false);
    expect((await api.me.$patch({ json: { custom_bio: "换个方向" } }, me)).status).toBe(200);
    expect(await settings()).toMatchObject({ allow_proxy: false, proxy_optional: false });
  });

  test("个性签名最多 60 个字，名字最多 24 个字", async () => {
    expect((await api.me.$patch({ json: { custom_bio: "字".repeat(61) } }, me)).status).toBe(400);
    expect((await api.me.$patch({ json: { custom_name: "名".repeat(25) } }, me)).status).toBe(400);
  });

  test("个性签名没写过就用 bot 推送的 QQ 签名，过长的截掉；写了用自己的，清空又跟着 QQ", async () => {
    const user = await createUser();
    const mine = as(await login(user.id));
    const { token } = await createBotToken(
      { userId: user.id, operatorId: null, tokenId: null, via: "web", ip: null, userAgent: null },
      { name: "同步", botQq: nextQq(), scopes: ["sync"] },
    );
    const bot = { headers: { authorization: `Bearer ${token}` } };
    const bio = async () => {
      const res = await api.users[":user"].$get({ param: { user: String(user.id) } }, mine);
      if (!res.ok) throw new Error(`status ${res.status}`);
      return (await res.json()).bio;
    };

    const pushed = await api.bot.users[":user"].bio.$put(
      { param: { user: `qq:${user.qq}` }, json: { bio: "签".repeat(70) } },
      bot,
    );
    expect(pushed.status).toBe(204);
    expect(await bio()).toBe("签".repeat(60));

    await api.me.$patch({ json: { custom_bio: "自己写的" } }, mine);
    expect(await bio()).toBe("自己写的");
    await api.me.$patch({ json: { custom_bio: null } }, mine);
    expect(await bio()).toBe("签".repeat(60));
  });
});
