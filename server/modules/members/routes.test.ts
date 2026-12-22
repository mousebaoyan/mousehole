import type { InferRequestType } from "hono/client";
import { testClient } from "hono/testing";
import { beforeAll, describe, expect, test } from "vitest";
import { ownerSession } from "../../../test/fixtures.ts";
import { app } from "../../app.ts";
import { db } from "../../platform/db.ts";
import { createBotToken } from "../auth/tokens.ts";

const api = testClient(app).api.v1;

type Members = InferRequestType<
  (typeof api.bot.groups)[":group_id"]["members"]["$put"]
>["json"]["members"];

// Pushes carry the time the plugin read the data, which must not be in the future.
const T = Math.floor(Date.now() / 1000) - 3600;

let auth = { headers: {} };
// Groups are linked and switched in the back office, by the site owner.
let siteOwner = { headers: {} };
let lastQq = 40000;
let lastGroup = 900000;

beforeAll(async () => {
  const { id } = await db
    .insertInto("users")
    .values({ qq: ++lastQq, display_name: "管理员", role: "admin" })
    .returning("id")
    .executeTakeFirstOrThrow();
  const actor = {
    userId: id,
    operatorId: null,
    tokenId: null,
    via: "web" as const,
    ip: null,
    userAgent: null,
  };
  const { token } = await createBotToken(actor, {
    name: "插件",
    botQq: ++lastQq,
    scopes: ["sync", "admin"],
  });
  auth = { headers: { authorization: `Bearer ${token}` } };
  siteOwner = await ownerSession();
});

async function newGroup() {
  const groupId = ++lastGroup;
  expect((await api.admin.groups.$post({ json: { group_id: groupId } }, siteOwner)).status).toBe(
    204,
  );
  return groupId;
}

async function sync(full: boolean, groupId: number, observedAt: number, members: Members) {
  const args = { param: { group_id: String(groupId) }, json: { observed_at: observedAt, members } };
  const group = api.bot.groups[":group_id"].members;
  const res = full ? await group.$put(args, auth) : await group.$patch(args, auth);
  if (!res.ok) throw new Error(`status ${res.status}: ${await res.text()}`);
  return res.json();
}

function account(qq: number) {
  return db
    .selectFrom("users")
    .select(["id", "role", "member_status", "display_name"])
    .where("qq", "=", qq)
    .executeTakeFirstOrThrow();
}

function patchGroup(groupId: number, json: { enabled?: boolean; is_primary?: true }) {
  return api.admin.groups[":group_id"].$patch(
    { param: { group_id: String(groupId) }, json },
    siteOwner,
  );
}

function people(count: number) {
  return Array.from({ length: count }, () => ({ user_id: ++lastQq }));
}

describe("成员同步", () => {
  test("全量同步为新成员建号：群主和群管理员是管理员，显示名取群名片", async () => {
    const groupId = await newGroup();
    const [owner, admin, member] = [++lastQq, ++lastQq, ++lastQq];

    const counts = await sync(true, groupId, T, [
      { user_id: owner, role: "owner", card: "群主" },
      { user_id: admin, role: "admin", nickname: "管理昵称" },
      { user_id: member, card: "26-某大学" },
    ]);

    expect(counts).toMatchObject({ joined: 3, left: 0, held: false });
    expect(await account(owner)).toMatchObject({ role: "admin", display_name: "群主" });
    expect(await account(admin)).toMatchObject({ role: "admin", display_name: "管理昵称" });
    expect(await account(member)).toMatchObject({
      role: "user",
      member_status: "member",
      display_name: "26-某大学",
    });
  });

  test("退群后冻结，重新进群恢复，都写入审计日志", async () => {
    const groupId = await newGroup();
    const qq = ++lastQq;
    await sync(true, groupId, T, [{ user_id: qq, role: "admin" }]);

    const left = await sync(false, groupId, T + 10, [
      { user_id: qq, in_group: false, left_reason: "kick" },
    ]);
    expect(left).toMatchObject({ left: 1 });
    expect(await account(qq)).toMatchObject({ member_status: "frozen", role: "user" });

    await sync(false, groupId, T + 20, [{ user_id: qq, in_group: true, role: "admin" }]);
    const restored = await account(qq);
    expect(restored).toMatchObject({ member_status: "member", role: "admin" });

    const actions = await db
      .selectFrom("audit_logs")
      .select("action")
      .where("target_type", "=", "user")
      .where("target_id", "=", restored.id)
      .orderBy("id")
      .execute();
    expect(actions.map((a) => a.action)).toEqual([
      "member.role",
      "member.freeze",
      "member.role",
      "member.restore",
      "member.role",
    ]);
  });

  test("比已有数据旧的推送被忽略，到达顺序乱了也没关系", async () => {
    const groupId = await newGroup();
    const qq = ++lastQq;
    await sync(false, groupId, T + 20, [{ user_id: qq, in_group: false, left_reason: "leave" }]);

    const late = await sync(false, groupId, T + 10, [{ user_id: qq, in_group: true }]);
    expect(late).toMatchObject({ stale: 1, joined: 0 });
    expect(await account(qq)).toMatchObject({ member_status: "frozen" });
  });

  test("早于最近一次全量的增量被忽略：全量已经反映了那之前的变化", async () => {
    const groupId = await newGroup();
    const qq = ++lastQq;
    await sync(true, groupId, T, [{ user_id: qq }]);
    await sync(true, groupId, T + 30, [{ user_id: qq }]);

    const late = await sync(false, groupId, T + 20, [{ user_id: qq, in_group: false }]);
    expect(late).toMatchObject({ stale: 1, left: 0 });
    expect(await account(qq)).toMatchObject({ member_status: "member" });
  });

  test("增量不带 in_group 只更新资料，退了群的还是退群", async () => {
    const groupId = await newGroup();
    const qq = ++lastQq;
    await sync(true, groupId, T, [{ user_id: qq }]);
    await sync(false, groupId, T + 10, [{ user_id: qq, in_group: false }]);
    const late = await sync(false, groupId, T + 20, [{ user_id: qq, card: "迟到的名片" }]);
    expect(late).toMatchObject({ joined: 0, updated: 1 });
    expect(await account(qq)).toMatchObject({ member_status: "frozen" });
  });

  test("没带来变化的增量也算数，比它旧的不再改角色和昵称", async () => {
    const groupId = await newGroup();
    const qq = ++lastQq;
    await sync(true, groupId, T, [{ user_id: qq, role: "member", nickname: "新昵称" }]);
    await sync(false, groupId, T + 20, [{ user_id: qq, role: "member" }]);
    const late = await sync(false, groupId, T + 10, [
      { user_id: qq, role: "admin", nickname: "旧昵称" },
    ]);
    expect(late).toMatchObject({ stale: 1, updated: 0 });
    expect(await account(qq)).toMatchObject({ role: "user", display_name: "新昵称" });
  });

  test("两个群同时推送同一个人退群，账号冻结", async () => {
    const groups = [await newGroup(), await newGroup()];
    const everyone = people(20);
    for (const id of groups) await sync(true, id, T, everyone);
    const gone = everyone.map((p) => ({ ...p, in_group: false }));
    await Promise.all(groups.map((id) => sync(false, id, T + 10, gone)));
    for (const { user_id } of everyone) {
      expect(await account(user_id)).toMatchObject({ member_status: "frozen" });
    }
  });

  test("一次全量少了超过 20% 的人先拦下，下一次全量仍然这样才标记退群", async () => {
    const groupId = await newGroup();
    const everyone = people(10);
    await sync(true, groupId, T, everyone);

    const kept = everyone.slice(0, 7);
    const dropped = everyone[9].user_id;
    expect(await sync(true, groupId, T + 10, kept)).toMatchObject({ held: true, left: 0 });
    expect(await account(dropped)).toMatchObject({ member_status: "member" });

    expect(await sync(true, groupId, T + 20, kept)).toMatchObject({ held: false, left: 3 });
    expect(await account(dropped)).toMatchObject({ member_status: "frozen" });
  });

  test("没有变化的成员不写数据库", async () => {
    const groupId = await newGroup();
    const everyone = people(5).map((p) => ({ ...p, card: "名片" }));
    await sync(true, groupId, T, everyone);

    expect(await sync(true, groupId, T + 10, everyone)).toMatchObject({ unchanged: 5, updated: 0 });
    const rows = await db
      .selectFrom("group_members")
      .select("observed_at")
      .where("group_id", "=", groupId)
      .execute();
    expect(rows.every((r) => r.observed_at.getTime() === T * 1000)).toBe(true);
  });

  test("停用群后只在这个群里的人被冻结；换主群后显示名跟着变", async () => {
    const primary = await newGroup();
    const second = await newGroup();
    const [both, onlyPrimary] = [++lastQq, ++lastQq];
    await sync(true, primary, T, [{ user_id: both, card: "主群名片" }, { user_id: onlyPrimary }]);
    await sync(true, second, T, [{ user_id: both, card: "二群名片" }]);
    expect(await account(both)).toMatchObject({ display_name: "主群名片" });

    expect((await patchGroup(second, { is_primary: true })).status).toBe(204);
    expect(await account(both)).toMatchObject({ display_name: "二群名片" });

    expect((await patchGroup(primary, { enabled: false })).status).toBe(204);
    expect(await account(onlyPrimary)).toMatchObject({ member_status: "frozen" });
    expect(await account(both)).toMatchObject({ member_status: "member" });
  });

  test("头衔和资料卡上的群信息跟名字取自同一个群：主群，不在主群时最早加入的", async () => {
    const primary = await newGroup();
    expect((await patchGroup(primary, { is_primary: true })).status).toBe(204);
    const [early, late] = [await newGroup(), await newGroup()];
    const qq = ++lastQq;
    await sync(true, late, T, [{ user_id: qq, card: "晚", title: "晚的头衔", join_time: T - 100 }]);
    await sync(true, early, T, [
      { user_id: qq, card: "早", title: "早的头衔", join_time: T - 200 },
    ]);
    const { id } = await account(qq);
    const profile = async () =>
      (await api.users[":user"].$get({ param: { user: String(id) } }, siteOwner)).json();

    expect(await profile()).toMatchObject({
      display_name: "早",
      title: "早的头衔",
      card: "早",
      joined_at: T - 200,
    });

    await sync(true, primary, T, [{ user_id: qq, card: "主", title: "主的头衔" }]);
    expect(await profile()).toMatchObject({
      display_name: "主",
      title: "主的头衔",
      card: "主",
      joined_at: null,
    });
  });

  test("QQ 机器人同步为 bot 角色", async () => {
    const groupId = await newGroup();
    const qq = ++lastQq;
    await sync(true, groupId, T, [{ user_id: qq, role: "admin", is_robot: true }]);
    expect(await account(qq)).toMatchObject({ role: "bot" });
  });

  test("没有关联的群返回 404", async () => {
    const res = await api.bot.groups[":group_id"].members.$patch(
      { param: { group_id: "1" }, json: { observed_at: T, members: people(1) } },
      auth,
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { code: "group_not_linked" } });
  });
});
