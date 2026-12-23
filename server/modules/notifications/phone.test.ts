import { testClient } from "hono/testing";
import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import { as, createUser, login, ownerSession, readStream } from "../../../test/fixtures.ts";
import { app } from "../../app.ts";
import { db } from "../../platform/db.ts";
import { syncBadges } from "../badges/service.ts";
import { siteNewsArrived } from "./live.ts";
import { notifyBadges } from "./service.ts";

const api = testClient(app).api.v1;

let reader = { id: 0, who: as("") };
let writer = as("");
let threadId = 0;

beforeAll(async () => {
  const admin = as(await login((await createUser("admin")).id));
  await api.boards.$post({ json: { slug: "phone", name: "手机" } }, admin);
  const user = await createUser();
  reader = { id: user.id, who: as(await login(user.id)) };
  writer = as(await login((await createUser()).id));
  // Not mailed by default.
  await tellReplies({ email: true });
  const res = await api.threads.$post(
    { json: { board: "phone", title: "手机上的通知", content: { markdown: "主楼" } } },
    reader.who,
  );
  if (!res.ok) throw new Error(`status ${res.status}`);
  threadId = (await res.json()).id;
});

// How the reader hears of replies to their thread.
function tellReplies(thread_reply: { site?: boolean; email: boolean }) {
  return api.me.$patch({ json: { notify_prefs: { thread_reply } } }, reader.who);
}

function reply() {
  return api.threads[":id"].posts.$post(
    { param: { id: String(threadId) }, json: { content: { markdown: "回复" } } },
    writer,
  );
}

const waiting = () =>
  db.selectFrom("mail_queue").select(["created_at", "next_at"]).orderBy("id").execute();

// What the reader's phone would find to show.
async function unread() {
  const res = await api.notifications.$get({ query: { unread_only: "true" } }, reader.who);
  if (!res.ok) throw new Error(`status ${res.status}`);
  return (await res.json()).items.map(({ id, count }) => ({ id, count }));
}

function show(shown: { id: number; count: number }[], who = reader.who) {
  return api.notifications.shown.$post({ json: { shown } }, who);
}

describe("提醒邮件等手机", () => {
  beforeEach(async () => {
    await db.deleteFrom("mail_queue").execute();
    await api.notifications.read.$post({ json: { all: true } }, reader.who);
    await api.me.phone.$put({ json: { notifies: true } }, reader.who);
  });

  test("手机弹过了的不发，弹出以后又有新动静的照发", async () => {
    await reply();
    const [mail] = await waiting();
    expect(mail.next_at.getTime() - mail.created_at.getTime()).toBe(10 * 60_000);
    const first = await unread();
    // Merged into the one the phone is showing, which it hasn't fetched again yet.
    await reply();
    await show(first, writer);
    expect(await waiting()).toHaveLength(2);
    await show(first);
    expect(await waiting()).toHaveLength(1);
    await show(await unread());
    expect(await waiting()).toHaveLength(0);
  });

  test("站内通知关了、手机弹不出来的，邮件马上发", async () => {
    await tellReplies({ site: false, email: true });
    await reply();
    await tellReplies({ site: true, email: true });
    const [mail] = await waiting();
    expect(mail.next_at).toEqual(mail.created_at);
  });

  test("一次得到两枚徽章的，两封邮件分不清是哪一枚，都马上发", async () => {
    const { id } = await createUser();
    await syncBadges();
    const badge = await db.selectFrom("badges").selectAll().executeTakeFirstOrThrow();
    const who = as(await login(id));
    await api.me.phone.$put({ json: { notifies: true } }, who);
    await api.me.$patch({ json: { notify_prefs: { badge: { email: true } } } }, who);
    const once = { user_id: id, post_id: null };
    const told = { ...badge, tier: "gold" as const };
    await db.transaction().execute((trx) => notifyBadges(trx, told, [once]));
    await db.transaction().execute((trx) => notifyBadges(trx, told, [once, once]));
    const waits = (await waiting()).map((m) => m.next_at.getTime() - m.created_at.getTime());
    expect(waits).toEqual([10 * 60_000, 0, 0]);
  });

  test("手机不弹通知的，邮件马上发", async () => {
    await api.me.phone.$put({ json: { notifies: false } }, reader.who);
    await reply();
    await show(await unread());
    const [mail] = await waiting();
    expect(mail.next_at).toEqual(mail.created_at);
  });
});

describe("自家网站的新消息", () => {
  test("要用自家应用的密钥，手机收到是哪个网站", async () => {
    const owner = await ownerSession();
    const res = await api.admin.apps.$post(
      {
        json: {
          name: "鼠钟",
          redirect_uris: ["https://ddl.example.com/login/callback"],
          scopes: ["profile"],
        },
      },
      owner,
    );
    if (!res.ok) throw new Error(`status ${res.status}`);
    const { client_id, client_secret } = await res.json();
    const send = (secret: string) =>
      api.sites.news.$post(
        { json: { user_ids: [reader.id] } },
        { headers: { authorization: `Basic ${btoa(`${client_id}:${secret}`)}` } },
      );
    expect((await send("wrong")).status).toBe(401);
    expect((await send(client_secret)).status).toBe(204);

    const stream = await readStream("/api/v1/stream?app=true", reader.who.headers);
    expect(await stream.next()).toMatch(/^event: unread\n/);
    // As the LISTEN connection would on the NOTIFY.
    siteNewsArrived(`ddl.example.com ${reader.id}`);
    expect(await stream.next()).toBe("event: site\ndata: ddl.example.com\n\n");
    await stream.close();
  });
});
