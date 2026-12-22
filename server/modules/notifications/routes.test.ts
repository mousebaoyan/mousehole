import { testClient } from "hono/testing";
import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import { as, createUser, login, nextQq, ownerSession } from "../../../test/fixtures.ts";
import { app } from "../../app.ts";
import { db } from "../../platform/db.ts";
import { createBotToken } from "../auth/tokens.ts";

const api = testClient(app).api.v1;

type Who = { headers: Record<string, string> };
type Person = { id: number; who: Who };

async function person() {
  const { id } = await createUser();
  return { id, who: as(await login(id)) };
}

let author: Person;
let replier: Person;
let other: Person;

beforeAll(async () => {
  const admin = as(await login((await createUser("admin")).id));
  await api.boards.$post({ json: { slug: "n", name: "通知" } }, admin);
  [author, replier, other] = await Promise.all([person(), person(), person()]);
});

async function thread(who: Who) {
  const res = await api.threads.$post(
    { json: { board: "n", title: "等通知的帖子", content: { markdown: "主楼" } } },
    who,
  );
  if (!res.ok) throw new Error(`status ${res.status}`);
  const { id } = await res.json();
  const posts = await api.threads[":id"].posts.$get({ param: { id: String(id) }, query: {} });
  if (!posts.ok) throw new Error(`status ${posts.status}`);
  return { id, opening: (await posts.json()).items[0].id };
}

async function reply(who: Who, threadId: number, markdown: string, reply_to_id?: number) {
  const res = await api.threads[":id"].posts.$post(
    { param: { id: String(threadId) }, json: { content: { markdown }, reply_to_id } },
    who,
  );
  if (!res.ok) throw new Error(`status ${res.status}`);
  return (await res.json()).id;
}

// Each notification as type, who did it last and how many times.
async function inbox(who: Who) {
  const res = await api.notifications.$get({ query: {} }, who);
  if (!res.ok) throw new Error(`status ${res.status}`);
  return (await res.json()).items.map(
    (n) =>
      `${n.type}:${n.actor && "id" in n.actor ? n.actor.id : n.actor?.display_name}x${n.count}`,
  );
}

async function clear(...people: Person[]) {
  await Promise.all(
    people.map((p) => api.notifications.read.$post({ json: { all: true } }, p.who)),
  );
  await db.deleteFrom("notifications").execute();
}

async function boardOutOfReach(slug: string) {
  const { id } = await db
    .insertInto("boards")
    .values({ slug, name: "高阶", visibility: "members", read_level: 4, position: 99 })
    .returning("id")
    .executeTakeFirstOrThrow();
  return id;
}

describe("通知", () => {
  test("帖子隐藏了，或移到看不了的版块，通知里不再带标题和正文", async () => {
    const [writer, reader] = [await person(), await person()];
    const t = await thread(writer.who);
    await api.threads[":id"].subscription.$put(
      { param: { id: String(t.id) }, json: { level: "watching" } },
      reader.who,
    );
    await reply(author.who, t.id, "只给看得到的人看");
    const shown = async () => {
      const res = await api.notifications.$get({ query: {} }, reader.who);
      if (!res.ok) throw new Error(`status ${res.status}`);
      const told = (await res.json()).items.find((n) => n.thread?.id === t.id);
      return [told?.thread?.title, told?.excerpt];
    };
    expect(await shown()).toEqual(["等通知的帖子", "只给看得到的人看"]);

    const board_id = await boardOutOfReach("high");
    const { board_id: before } = await db
      .selectFrom("threads")
      .select("board_id")
      .where("id", "=", t.id)
      .executeTakeFirstOrThrow();
    const change = (set: { board_id?: number; status?: "visible" | "hidden" }) =>
      db.updateTable("threads").set(set).where("id", "=", t.id).execute();
    await change({ board_id });
    expect(await shown()).toEqual(["", ""]);
    await change({ board_id: before, status: "hidden" });
    expect(await shown()).toEqual(["", ""]);
    await change({ status: "visible" });
    expect(await shown()).toEqual(["等通知的帖子", "只给看得到的人看"]);
  });

  test("别人的帖子隐藏后，里面自己那一层的通知也不带内容；楼主照样看得到", async () => {
    const [writer, guest] = [await person(), await person()];
    const t = await thread(writer.who);
    const post = await reply(guest.who, t.id, "在别人的帖子里说的");
    const param = { id: String(post) };
    await api.posts[":id"].boost.$put({ param, json: { body: "说得好" } }, writer.who);
    await db.updateTable("threads").set({ status: "hidden" }).where("id", "=", t.id).execute();
    const told = async (who: Who) => {
      const res = await api.notifications.$get({ query: {} }, who);
      if (!res.ok) throw new Error(`status ${res.status}`);
      const [n] = (await res.json()).items;
      return [n.thread?.title, n.excerpt, n.data];
    };
    expect(await told(guest.who)).toEqual(["", "", {}]);
    expect(await told(writer.who)).toEqual(["等通知的帖子", "在别人的帖子里说的", {}]);
  });

  test("回复、@、关注的帖子有新楼层：每人只收到一条，自己做的不通知；新楼层按帖子合并", async () => {
    const watcher = await person();
    const t = await thread(author.who);
    await api.threads[":id"].subscription.$put(
      { param: { id: String(t.id) }, json: { level: "watching" } },
      watcher.who,
    );
    const asked = await reply(replier.who, t.id, `同问 [@某人](/u/${other.id})`, t.opening);
    expect(await inbox(author.who)).toEqual([`reply:${replier.id}x1`]);
    expect(await inbox(other.who)).toEqual([`mention:${replier.id}x1`]);
    expect(await inbox(watcher.who)).toEqual([`watching:${replier.id}x1`]);
    expect(await inbox(replier.who)).toEqual([]);

    // Not naming a floor replies to the thread; its author hears of those merged.
    await reply(other.who, t.id, "我也来");
    await reply(other.who, t.id, "再来一条");
    expect(await inbox(author.who)).toEqual([
      `thread_reply:${other.id}x2`,
      `reply:${replier.id}x1`,
    ]);
    expect(await inbox(watcher.who)).toEqual([`watching:${other.id}x3`]);

    // A reply to someone else's floor is theirs; the author only sees the thread move on.
    await reply(other.who, t.id, "你也是吗", asked);
    expect(await inbox(replier.who)).toEqual([`reply:${other.id}x1`]);
    expect(await inbox(author.who)).toEqual([
      `watching:${other.id}x1`,
      `thread_reply:${other.id}x2`,
      `reply:${replier.id}x1`,
    ]);
    await clear(author, replier, other, watcher);
  });

  test("点赞和短评按楼层合并，最近的人在前；改表情不再通知", async () => {
    const t = await thread(author.who);
    const param = { id: String(t.opening) };
    await api.posts[":id"].reaction.$put({ param, json: { emoji: "heart" } }, replier.who);
    await api.posts[":id"].reaction.$put({ param, json: { emoji: "clap" } }, other.who);
    await api.posts[":id"].reaction.$put({ param, json: { emoji: "tada" } }, other.who);
    await api.posts[":id"].boost.$put({ param, json: { body: "学到了" } }, replier.who);
    expect(await inbox(author.who)).toEqual([`boost:${replier.id}x1`, `like:${other.id}x2`]);
    await clear(author);
  });

  test("短评的通知说的是短评现在的内容，删掉了、帖子看不到了就不再带着", async () => {
    const t = await thread(author.who);
    const param = { id: String(t.opening) };
    const said = async () => {
      const res = await api.notifications.$get({ query: {} }, author.who);
      if (!res.ok) throw new Error(`status ${res.status}`);
      return (await res.json()).items.map((n) => n.data);
    };
    const { boost } = api.posts[":id"];
    await boost.$put({ param, json: { body: "先这么说" } }, replier.who);
    expect(await said()).toEqual([{ body: "先这么说" }]);
    await boost.$put({ param, json: { body: "改了说法" } }, replier.who);
    expect(await said()).toEqual([{ body: "改了说法" }]);
    await boost.$delete({ param }, replier.who);
    expect(await said()).toEqual([{}]);

    await boost.$put({ param, json: { body: "又说一句" } }, replier.who);
    expect(await said()).toContainEqual({ body: "又说一句" });
    await db
      .updateTable("threads")
      .set({ board_id: await boardOutOfReach("higher") })
      .where("id", "=", t.id)
      .execute();
    expect((await said()).some((data) => "body" in data)).toBe(false);
    await clear(author);
  });

  test("静音的帖子、冻结的人、关掉的类型都不通知；关注的人发新帖会通知", async () => {
    const t = await thread(author.who);
    await api.threads[":id"].subscription.$put(
      { param: { id: String(t.id) }, json: { level: "muted" } },
      author.who,
    );
    await reply(replier.who, t.id, "回复静音的人", t.opening);
    expect(await inbox(author.who)).toEqual([]);

    const frozen = await person();
    await db
      .updateTable("users")
      .set({ member_status: "frozen" })
      .where("id", "=", frozen.id)
      .execute();
    await reply(replier.who, t.id, `[@已退群](/u/${frozen.id})`);
    expect(
      await db.selectFrom("notifications").select("id").where("user_id", "=", frozen.id).execute(),
    ).toEqual([]);

    await db
      .updateTable("users")
      .set({ notify_prefs: { like: { site: false } } })
      .where("id", "=", author.id)
      .execute();
    await api.posts[":id"].reaction.$put(
      { param: { id: String(t.opening) }, json: { emoji: "heart" } },
      other.who,
    );
    expect(await inbox(author.who)).toEqual([]);

    await api.users[":user"].follow.$put({ param: { user: String(author.id) } }, other.who);
    await thread(author.who);
    expect(await inbox(other.who)).toEqual([`following:${author.id}x1`]);
    await clear(author, replier, other);
  });

  test("版块的阅读门槛高过自己的等级时，那里的 @ 和关注的人发帖都不通知", async () => {
    const admin = as(await login((await createUser("admin")).id));
    await api.boards.$post({ json: { slug: "n3", name: "L3 通知", read_level: 3 } }, admin);
    const [poster, below, reader] = await Promise.all([person(), person(), person()]);
    await db
      .updateTable("users")
      .set({ level: 3 })
      .where("id", "in", [poster.id, reader.id])
      .execute();
    await api.users[":user"].follow.$put({ param: { user: String(poster.id) } }, below.who);
    const res = await api.threads.$post(
      {
        json: {
          board: "n3",
          title: "高阶版块的帖子",
          content: { markdown: `[@L0](/u/${below.id}) [@L3](/u/${reader.id})` },
        },
      },
      poster.who,
    );
    expect(res.status).toBe(201);
    expect(await inbox(below.who)).toEqual([]);
    expect(await inbox(reader.who)).toEqual([`mention:${poster.id}x1`]);
    await clear(poster, below, reader);
  });

  test("未读数、只看未读、标为已读", async () => {
    const t = await thread(author.who);
    const first = await reply(replier.who, t.id, "第一条", t.opening);
    await reply(replier.who, t.id, `[@楼主](/u/${author.id})`, first);
    const count = async () => {
      const res = await api.notifications["unread-count"].$get({}, author.who);
      if (!res.ok) throw new Error(`status ${res.status}`);
      return (await res.json()).count;
    };
    expect(await count()).toBe(2);

    const list = await api.notifications.$get({ query: {} }, author.who);
    if (!list.ok) throw new Error(`status ${list.status}`);
    const items = (await list.json()).items;
    const reply1 = items.find((n) => n.post?.id === first);
    if (!reply1) throw new Error("reply notification missing");
    expect(reply1).toMatchObject({ type: "reply", thread: { id: t.id }, excerpt: "第一条" });
    await api.notifications.read.$post({ json: { ids: [reply1.id] } }, author.who);
    expect(await count()).toBe(1);
    const unread = await api.notifications.$get({ query: { unread_only: "true" } }, author.who);
    if (!unread.ok) throw new Error(`status ${unread.status}`);
    expect((await unread.json()).items.map((n) => n.type)).toEqual(["mention"]);

    await api.notifications.read.$post({ json: { all: true } }, author.who);
    expect(await count()).toBe(0);
  });

  test("在帖子里读到通知说的那一层就算读过；点赞说的是自己的楼层，读帖子不算", async () => {
    const poster = await person();
    const t = await thread(poster.who);
    await reply(replier.who, t.id, "二楼", t.opening);
    await reply(replier.who, t.id, `[@楼主](/u/${poster.id})`);
    await api.posts[":id"].reaction.$put(
      { param: { id: String(t.opening) }, json: { emoji: "heart" } },
      replier.who,
    );
    const unread = async () => {
      const res = await api.notifications.$get({ query: { unread_only: "true" } }, poster.who);
      if (!res.ok) throw new Error(`status ${res.status}`);
      return (await res.json()).items.filter((n) => n.thread?.id === t.id).map((n) => n.type);
    };
    const read = (floors: [number, number][]) =>
      api.threads[":id"].read.$post(
        { param: { id: String(t.id) }, json: { floors, seconds: 5 } },
        poster.who,
      );
    expect(await unread()).toEqual(["like", "mention", "reply"]);

    await read([[1, 2]]);
    expect(await unread()).toEqual(["like", "mention"]);
    await read([[3, 3]]);
    expect(await unread()).toEqual(["like"]);
  });
});

// Each queued email as its address and subject, taken off the queue.
async function mails() {
  const rows = await db
    .selectFrom("mail_queue")
    .select(["address", "subject"])
    .orderBy("id")
    .execute();
  await db.deleteFrom("mail_queue").execute();
  return rows.map((r) => `${r.address} ${r.subject}`);
}

describe("邮件", () => {
  beforeEach(async () => {
    await clear(author, replier, other);
    await mails();
  });

  test("开着邮件的通知发到 QQ 邮箱；没登录过论坛的成员要站长打开才发；默认不发邮件的类型不发", async () => {
    const owner = await ownerSession();
    const t = await thread(author.who);
    const newcomer = await createUser();
    await reply(replier.who, t.id, `[@新人](/u/${newcomer.id}) 也来看看`, t.opening);
    const { qq } = await db
      .selectFrom("users")
      .select("qq")
      .where("id", "=", author.id)
      .executeTakeFirstOrThrow();
    expect(await mails()).toEqual([`${qq}@qq.com 鼠鼠 回复了你：等通知的帖子`]);

    await api.admin.settings.$patch({ json: { notify: { unactivated: true } } }, owner);
    await reply(replier.who, t.id, `[@新人](/u/${newcomer.id}) 再看看`);
    expect(await mails()).toEqual([`${newcomer.qq}@qq.com 鼠鼠 提到了你：等通知的帖子`]);
    await api.admin.settings.$patch({ json: { notify: { unactivated: false } } }, owner);

    await api.posts[":id"].reaction.$put(
      { param: { id: String(t.opening) }, json: { emoji: "heart" } },
      replier.who,
    );
    expect(await mails()).toEqual([]);
    await clear(author, replier);
  });

  test("没指定楼层的回复默认不给楼主发邮件，@了楼主的照发；关掉邮件提醒后都不发", async () => {
    const t = await thread(author.who);
    const { qq } = await db
      .selectFrom("users")
      .select("qq")
      .where("id", "=", author.id)
      .executeTakeFirstOrThrow();
    await reply(replier.who, t.id, "顶一下");
    expect(await mails()).toEqual([]);
    await reply(replier.who, t.id, `[@楼主](/u/${author.id}) 看看这个`);
    expect(await mails()).toEqual([`${qq}@qq.com 鼠鼠 提到了你：等通知的帖子`]);

    await api.me.$patch({ json: { notify_email: false } }, author.who);
    await reply(replier.who, t.id, "回复主楼", t.opening);
    expect(await mails()).toEqual([]);
    expect(await inbox(author.who)).toEqual([
      `reply:${replier.id}x1`,
      `mention:${replier.id}x1`,
      `thread_reply:${replier.id}x1`,
    ]);
    await api.me.$patch({ json: { notify_email: true } }, author.who);
  });

  test("站长设的邮件默认值管着没改过的人；设为不发送后谁都不发，设置里也没有这个开关", async () => {
    const owner = await ownerSession();
    const policy = (email: Record<string, "on" | "off" | "never">) =>
      api.admin.settings.$patch({ json: { notify: { email } } }, owner);
    const t = await thread(author.who);
    const { qq } = await db
      .selectFrom("users")
      .select("qq")
      .where("id", "=", author.id)
      .executeTakeFirstOrThrow();

    // The author turns the site switch off, which leaves the email switch following the default.
    await api.me.$patch({ json: { notify_prefs: { thread_reply: { site: false } } } }, author.who);
    expect((await policy({ thread_reply: "on" })).status).toBe(204);
    await reply(replier.who, t.id, "顶一下");
    expect(await mails()).toEqual([`${qq}@qq.com 鼠鼠 回复了你的帖子：等通知的帖子`]);

    // Someone who turned it on keeps it on when the default goes off, and loses it at never.
    await api.me.$patch({ json: { notify_prefs: { reply: { email: true } } } }, author.who);
    await policy({ thread_reply: "off", reply: "off" });
    await reply(replier.who, t.id, "回复主楼", t.opening);
    expect(await mails()).toEqual([`${qq}@qq.com 鼠鼠 回复了你：等通知的帖子`]);
    await policy({ reply: "never" });
    await reply(replier.who, t.id, "再回复主楼", t.opening);
    expect(await mails()).toEqual([]);

    const res = await api.me.settings.$get({}, author.who);
    if (!res.ok) throw new Error(`status ${res.status}`);
    expect((await res.json()).notify_prefs).toMatchObject({
      reply: { site: true, email: null },
      thread_reply: { site: false, email: false },
    });
    await policy({ reply: "on" });
  });

  test("从群里收录来的帖子和回复不产生通知", async () => {
    const t = await thread(author.who);
    await clear(author, other);
    const { token } = await createBotToken(
      { userId: author.id, operatorId: null, tokenId: null, via: "web", ip: null, userAgent: null },
      { name: "插件", botQq: nextQq(), scopes: ["read", "act"] },
    );
    const asker = await createUser();
    const bot = { headers: { authorization: `Bearer ${token}`, "x-act-as": `qq:${asker.qq}` } };
    const source = { chat_type: "group" as const, chat_id: 123456 };
    const res = await api.threads.$post(
      {
        json: {
          board: "n",
          title: "群里的提问",
          content: { markdown: `[@某人](/u/${other.id}) 知道吗` },
          source: { ...source, message_ids: [1] },
        },
      },
      bot,
    );
    expect(res.status).toBe(201);
    await api.threads[":id"].posts.$post(
      {
        param: { id: String(t.id) },
        json: { content: { markdown: "群里的回答" }, source: { ...source, message_ids: [2] } },
      },
      bot,
    );
    expect(await inbox(other.who)).toEqual([]);
    expect(await inbox(author.who)).toEqual([]);
    expect(await mails()).toEqual([]);
  });
});

describe("退订", () => {
  beforeEach(async () => {
    await clear(author, replier);
    await mails();
  });

  test("邮件里的退订链接不用登录，只关掉这个人的这一类邮件；改了类型或用户就无效", async () => {
    const t = await thread(author.who);
    await reply(replier.who, t.id, "回复主楼", t.opening);
    const mail = await db.selectFrom("mail_queue").select("unsubscribe").executeTakeFirstOrThrow();
    await mails();
    const link = new URL(mail.unsubscribe ?? "");
    const signed = {
      user_id: Number(link.searchParams.get("u")),
      kind: "reply" as const,
      sig: link.searchParams.get("s") ?? "",
    };
    expect(signed.user_id).toBe(author.id);
    expect(link.searchParams.get("k")).toBe("reply");

    const unsubscribe = (json: { user_id: number; kind: "reply" | "mention"; sig: string }) =>
      api.mail.unsubscribe.$post({ json });
    expect((await unsubscribe({ ...signed, kind: "mention" })).status).toBe(400);
    expect((await unsubscribe({ ...signed, user_id: replier.id })).status).toBe(400);
    expect((await unsubscribe(signed)).status).toBe(204);

    await reply(replier.who, t.id, "再回复一次", t.opening);
    await reply(replier.who, t.id, `[@楼主](/u/${author.id}) 看看这个`);
    const { qq } = await db
      .selectFrom("users")
      .select("qq")
      .where("id", "=", author.id)
      .executeTakeFirstOrThrow();
    expect(await mails()).toEqual([`${qq}@qq.com 鼠鼠 提到了你：等通知的帖子`]);
    await api.me.$patch({ json: { notify_prefs: { reply: { email: true } } } }, author.who);
  });
});
