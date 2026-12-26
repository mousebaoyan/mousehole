import { html } from "hono/html";
import { type Kysely, type NotNull, sql, type Transaction } from "kysely";
import { randomInt } from "node:crypto";
import type { DB } from "../../../db/types.ts";
import { type Actor, type By, restrictionOf, type Viewer } from "../../platform/access.ts";
import { db } from "../../platform/db.ts";
import { AppError } from "../../platform/errors.ts";
import { LINE, mailPage, MUTED, TEAL } from "../../platform/mail-page.ts";
import { sendMail } from "../../platform/mail.ts";
import { rateLimit } from "../../platform/rate-limit.ts";
import { getSettings } from "../../platform/settings.ts";
import { type Role, SITE_NAME } from "../../platform/site.ts";
import { hashToken, newToken } from "../../platform/tokens.ts";
import { recordAudit } from "../audit/service.ts";
import { bannedByRules } from "../risk/cases.ts";
import { recordLogin, recordSeen } from "../users/activity.ts";
import { findMember } from "../users/service.ts";
import { deviceSummary } from "./device.ts";
import { localTime } from "../../platform/beijing.ts";

export const SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const LINK_TTL_MS = 10 * 60 * 1000;
// Sliding renewal rewrites the session row at most this often.
const RENEW_AFTER_MS = 60 * 60 * 1000;

const EMAIL_CODE_TTL_MS = 10 * 60 * 1000;
const LOGIN_CODE_TTL_MS = 5 * 60 * 1000;
const EMAIL_CODE_ATTEMPTS = 5;
export const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

// `agent`: the browser says itself that an Agent drives it (device.ts).
type Client = { ip: string | null; userAgent: string; agent: boolean };

function sixDigits() {
  return String(randomInt(1_000_000)).padStart(6, "0");
}

export async function issueLoginLink(userId: number, executor: Kysely<DB> = db) {
  const token = newToken();
  await executor
    .insertInto("login_tickets")
    .values({
      kind: "link",
      secret_hash: hashToken(token),
      user_id: userId,
      expires_at: new Date(Date.now() + LINK_TTL_MS),
    })
    .execute();
  return token;
}

// Email login also needs a mail server; without one it is off rather than failing on send.
export async function loginMethods() {
  const { login, smtp } = await getSettings();
  return { code: login.code, link: login.link, email: login.email && smtp.accounts.length > 0 };
}

async function requireMethod(method: "code" | "link" | "email") {
  if (!(await loginMethods())[method]) {
    throw new AppError(403, "login_method_disabled", "该登录方式已关闭，请使用其他方式");
  }
}

export async function loginWithLink(token: string, client: Client) {
  await requireMethod("link");
  return db.transaction().execute(async (trx) => {
    const ticket = await trx
      .deleteFrom("login_tickets")
      .where("kind", "=", "link")
      .where("secret_hash", "=", hashToken(token))
      .where("expires_at", ">", new Date())
      .returning("user_id")
      .$narrowType<{ user_id: NotNull }>()
      .executeTakeFirst();
    if (!ticket) throw new AppError(400, "login_link_invalid", "登录链接无效或已过期，请重新获取");
    return startSession(trx, ticket.user_id, client, "link");
  });
}

// Locks their row, so a ban coming in at the same time finds the session to end.
async function assertNotBanned(trx: Transaction<DB>, userId: number) {
  const user = await trx
    .selectFrom("users")
    .select(["restriction", "restricted_until"])
    .where("id", "=", userId)
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow();
  const restriction = restrictionOf(user.restriction, user.restricted_until);
  if (restriction?.type !== "ban") return;
  if (await bannedByRules(trx, userId)) {
    throw new AppError(403, "banned", (await getSettings()).risk.notice);
  }
  const until = restriction.until ? `，到 ${localTime(restriction.until)} 解封` : "";
  throw new AppError(403, "banned", `账号已被封禁${until}`);
}

// Every way of logging in ends here, so the ban check lives here too.
async function startSession(
  trx: Transaction<DB>,
  userId: number,
  client: Client,
  method: "code" | "link" | "email",
) {
  await assertNotBanned(trx, userId);
  const token = newToken();
  const session = await trx
    .insertInto("sessions")
    .values({
      token_hash: hashToken(token),
      user_id: userId,
      user_agent: client.userAgent,
      ip: client.ip,
      expires_at: new Date(Date.now() + SESSION_TTL_MS),
      ...(client.agent && { reader: "agent" }),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const actor: Actor = {
    userId,
    operatorId: null,
    tokenId: null,
    via: client.agent ? "agent" : "web",
    ip: client.ip,
    userAgent: client.userAgent,
  };
  await recordAudit(trx, actor, {
    action: "auth.login",
    data: { method, session: session.id, ...(client.agent && { agent: true }) },
  });
  await recordLogin(trx, userId, !client.agent);
  return token;
}

// `agent`: the request says so itself. It counts for that request alone: an assistant may be at work
// in the browser its owner uses, or a script have taken the cookie from there. The site's owner only
// runs the system, with scripts too.
function whoIsAt(
  { role, reader, genuine }: { role: Role; reader: string; genuine: boolean },
  agent: boolean,
): By {
  if (role === "owner") return "person";
  if (agent || reader === "agent") return "agent";
  if (genuine) return "app";
  return reader === "asked" ? "unsaid" : "person";
}

// Any request keeps the login; only one whose answer is `lookedAt` is a visit of theirs.
export async function resolveSession(token: string, agent: boolean, lookedAt: boolean) {
  const row = await db
    .selectFrom("sessions")
    .innerJoin("users", "users.id", "sessions.user_id")
    .select([
      "sessions.id",
      "sessions.last_seen_at",
      "sessions.reader",
      "sessions.genuine",
      "users.id as user_id",
      "users.role",
      "users.level",
      "users.member_status",
      "users.restriction",
      "users.restricted_until",
      "users.last_seen_at as looked_at",
    ])
    .where("sessions.token_hash", "=", hashToken(token))
    .where("sessions.expires_at", ">", new Date())
    .executeTakeFirst();
  if (!row) return null;

  const renewed = Date.now() - row.last_seen_at.getTime() > RENEW_AFTER_MS;
  if (renewed) {
    await db
      .updateTable("sessions")
      .set({ last_seen_at: new Date(), expires_at: new Date(Date.now() + SESSION_TTL_MS) })
      .where("id", "=", row.id)
      .execute();
  }
  const by = whoIsAt(row, agent);
  if (lookedAt && by !== "agent") await recordSeen(row.user_id, row.looked_at);
  const viewer: Viewer = {
    id: row.user_id,
    role: row.role,
    level: row.level,
    member_status: row.member_status,
    restriction: restrictionOf(row.restriction, row.restricted_until),
    by,
  };
  return { id: row.id, viewer, renewed };
}

export async function listSessions(userId: number) {
  return db
    .selectFrom("sessions")
    .select(["id", "user_agent", "ip", "created_at", "last_seen_at", "reader"])
    .where("user_id", "=", userId)
    .where("expires_at", ">", new Date())
    .orderBy("last_seen_at", "desc")
    .execute();
}

// Whether the phone this session is on shows notifications, for mail to wait for it (design §6.8).
export async function setNotifies(sessionId: number, notifies: boolean) {
  await db.updateTable("sessions").set({ notifies }).where("id", "=", sessionId).execute();
}

// The phone's hardware has said that this login is in the app itself (genuine.ts).
export async function setGenuine(sessionId: number) {
  await db.updateTable("sessions").set({ genuine: true }).where("id", "=", sessionId).execute();
}

// Has whoever is at these logins say whether an Agent is; not again for a day once a person has.
// Whether any was asked.
export async function askReader(trx: Transaction<DB>, sessionIds: number[]) {
  const asked = await trx
    .updateTable("sessions")
    .set({ reader: "asked", reader_since: sql<Date>`now()` })
    .where("id", "in", sessionIds)
    .where(
      sql<boolean>`(reader = 'unasked' OR reader = 'person' AND reader_since < now() - interval '1 day')`,
    )
    .returning("id")
    .execute();
  return asked.length > 0;
}

// What they said. An Agent's login stays one until it is made anew, and a person's word is only
// taken when it was asked for. Null when it changes nothing.
export async function setReader(
  trx: Transaction<DB>,
  sessionId: number,
  reader: "person" | "agent",
) {
  const said = await trx
    .updateTable("sessions")
    .set({ reader, reader_since: sql<Date>`now()` })
    .where("id", "=", sessionId)
    .where("reader", reader === "agent" ? "<>" : "=", reader === "agent" ? "agent" : "asked")
    .returning("user_agent")
    .executeTakeFirst();
  return said ? deviceSummary(said.user_agent) : null;
}

// Logging out, or signing another device out; `logout` tells the two apart in the audit log.
export async function endSession(actor: Actor, sessionId: number, logout: boolean) {
  await db.transaction().execute(async (trx) => {
    const ended = await trx
      .deleteFrom("sessions")
      .where("id", "=", sessionId)
      .where("user_id", "=", actor.userId)
      .returning("user_agent")
      .executeTakeFirst();
    if (!ended) {
      // Logged out already, by a second click or from another device.
      if (logout) return;
      throw new AppError(404, "not_found", "该设备已下线");
    }
    await recordAudit(trx, actor, {
      action: logout ? "auth.logout" : "auth.session_end",
      target_type: "session",
      target_id: sessionId,
      data: { device: deviceSummary(ended.user_agent) },
    });
  });
}

// A ban logs the person out everywhere.
export async function endAllSessions(trx: Transaction<DB>, userId: number) {
  await trx.deleteFrom("sessions").where("user_id", "=", userId).execute();
}

// Sends a 6-digit code to the member's QQ mailbox, after the code is stored and outside any
// transaction. A new request overwrites the last code.
export async function requestEmailCode(qq: number, ip: string | null) {
  await requireMethod("email");
  rateLimit(`email:ip:${ip}`, 10, 10 * MINUTE);
  const member = await findMember({ qq });
  if (!member) throw new AppError(403, "not_member", "该 QQ 号不在群内，或尚未同步到论坛");
  rateLimit(`email:qq:${qq}:minute`, 1, MINUTE);
  rateLimit(`email:qq:${qq}:day`, 10, DAY);

  const code = sixDigits();
  const expires_at = new Date(Date.now() + EMAIL_CODE_TTL_MS);
  await db
    .insertInto("email_codes")
    .values({ user_id: member.id, code, expires_at })
    .onConflict((oc) =>
      oc.column("user_id").doUpdateSet({ code, attempts: 0, sent_at: new Date(), expires_at }),
    )
    .execute();
  const ignore = "如果不是你本人操作，请忽略这封邮件。";
  await sendMail(
    `${qq}@qq.com`,
    `${SITE_NAME}登录验证码：${code}`,
    `你的${SITE_NAME}登录验证码是 ${code}，10 分钟内有效。\n\n${ignore}`,
    await mailPage(
      `${code}，10 分钟内有效`,
      html`<p style="margin:0;">你的登录验证码</p>
        <p
          style="margin:12px 0;display:inline-block;padding:10px 20px;border:1px solid ${LINE};border-radius:12px;background:#ffffff;font-size:30px;font-weight:600;letter-spacing:8px;color:${TEAL};font-family:Menlo,Consolas,monospace;"
        >
          ${code}
        </p>
        <p style="margin:0;color:${MUTED};">10 分钟内有效，请勿泄露给他人。</p>`,
      ignore,
    ),
  );
}

export async function loginWithEmailCode(qq: number, code: string, client: Client) {
  await requireMethod("email");
  const member = await findMember({ qq });
  // Each check spends an attempt, counted in the same statement that reads the code.
  const stored =
    member &&
    (await db
      .updateTable("email_codes")
      .set((eb) => ({ attempts: eb("attempts", "+", 1) }))
      .where("user_id", "=", member.id)
      .where("expires_at", ">", new Date())
      .where("attempts", "<", EMAIL_CODE_ATTEMPTS)
      .returning(["code", "attempts"])
      .executeTakeFirst());
  if (!member || !stored) {
    throw new AppError(400, "email_code_invalid", "验证码无效、已过期或错误次数过多，请重新获取");
  }
  if (stored.code !== code) {
    const left = EMAIL_CODE_ATTEMPTS - stored.attempts;
    throw new AppError(
      400,
      "email_code_invalid",
      left > 0 ? `验证码错误，还可尝试 ${left} 次` : "验证码错误次数过多，已失效，请重新获取",
    );
  }

  return db.transaction().execute(async (trx) => {
    await trx.deleteFrom("email_codes").where("user_id", "=", member.id).execute();
    return startSession(trx, member.id, client, "email");
  });
}

// A login code for this browser: it keeps `secret` in a cookie and polls with it while the
// member sends `code` to the bot. Expired code tickets are cleared here, which keeps the table
// small and their codes free.
export async function createLoginCode(client: Client) {
  await requireMethod("code");
  rateLimit(`code:ip:${client.ip}`, 20, 10 * MINUTE);
  await db
    .deleteFrom("login_tickets")
    .where("kind", "=", "code")
    .where("expires_at", "<=", new Date())
    .execute();

  const secret = newToken();
  const expires_at = new Date(Date.now() + LOGIN_CODE_TTL_MS);
  // Six digits can collide with a live code; draw again.
  for (;;) {
    const code = sixDigits();
    const created = await db
      .insertInto("login_tickets")
      .values({
        kind: "code",
        secret_hash: hashToken(secret),
        code,
        user_agent: client.userAgent,
        ip: client.ip,
        expires_at,
      })
      .onConflict((oc) => oc.column("code").doNothing())
      .returning("id")
      .executeTakeFirst();
    if (created) return { secret, code, expires_at, hint: await codeHint(code) };
  }
}

async function codeHint(code: string) {
  return (await getSettings()).login.code_hint.replace("{code}", code);
}

// What the browser holding `secret` sees: nothing once expired, the code while waiting, and a
// new session once a bot has confirmed it.
export async function pollLoginCode(secret: string, client: Client) {
  const ticket = await db
    .selectFrom("login_tickets")
    .select(["id", "code", "user_id", "expires_at"])
    .where("kind", "=", "code")
    .where("secret_hash", "=", hashToken(secret))
    .where("expires_at", ">", new Date())
    .$narrowType<{ code: NotNull }>()
    .executeTakeFirst();
  if (!ticket) return null;
  if (ticket.user_id === null) {
    const hint = await codeHint(ticket.code);
    return { status: "pending" as const, code: ticket.code, expires_at: ticket.expires_at, hint };
  }

  return db.transaction().execute(async (trx) => {
    // Deleting first makes a confirmed code good for one session only.
    const used = await trx
      .deleteFrom("login_tickets")
      .where("id", "=", ticket.id)
      .returning("user_id")
      .$narrowType<{ user_id: NotNull }>()
      .executeTakeFirst();
    if (!used) return null;
    const token = await startSession(trx, used.user_id, client, "code");
    return { status: "confirmed" as const, token };
  });
}

// A bot, acting as the member who sent the code, confirms it. Returns the waiting browser's
// device, so the member notices if someone tricked them into sending a code.
export async function confirmLoginCode(actor: Actor, code: string) {
  await requireMethod("code");
  rateLimit(`code:user:${actor.userId}`, 10, 10 * MINUTE);
  return db.transaction().execute(async (trx) => {
    await assertNotBanned(trx, actor.userId);
    const ticket = await trx
      .updateTable("login_tickets")
      .set({ user_id: actor.userId })
      .where("kind", "=", "code")
      .where("code", "=", code)
      .where("user_id", "is", null)
      .where("expires_at", ">", new Date())
      .returning("user_agent")
      .executeTakeFirst();
    if (!ticket) throw new AppError(404, "login_code_invalid", "口令无效或已过期");
    await recordAudit(trx, actor, {
      action: "auth.code_confirm",
      target_type: "user",
      target_id: actor.userId,
    });
    return { device: deviceSummary(ticket.user_agent) };
  });
}

// A one-time login link for the member a bot acts as, to send them in a private chat.
export async function issueLinkFor(actor: Actor) {
  await requireMethod("link");
  rateLimit(`link:user:${actor.userId}`, 10, 60 * MINUTE);
  return db.transaction().execute(async (trx) => {
    await assertNotBanned(trx, actor.userId);
    const token = await issueLoginLink(actor.userId, trx);
    await recordAudit(trx, actor, {
      action: "auth.link_issue",
      target_type: "user",
      target_id: actor.userId,
    });
    return { token, expires_at: new Date(Date.now() + LINK_TTL_MS) };
  });
}

// Daily: sessions, login codes and links, email codes and apps' authorization codes past their
// time.
export async function clearExpiredLogins() {
  const now = new Date();
  await db.deleteFrom("sessions").where("expires_at", "<", now).execute();
  await db.deleteFrom("login_tickets").where("expires_at", "<", now).execute();
  await db.deleteFrom("email_codes").where("expires_at", "<", now).execute();
  await db.deleteFrom("oauth_codes").where("expires_at", "<", now).execute();
}
