import { type NotNull, sql, type Transaction } from "kysely";
import type { DB } from "../../../db/types.ts";
import {
  type Actor,
  restrictionOf,
  type Scope,
  type Token,
  type UserRef,
  type Viewer,
} from "../../platform/access.ts";
import { db } from "../../platform/db.ts";
import { AppError } from "../../platform/errors.ts";
import { rateLimit } from "../../platform/rate-limit.ts";
import { getSettings } from "../../platform/settings.ts";
import { STAFF } from "../../platform/site.ts";
import { hashToken, newToken } from "../../platform/tokens.ts";
import { recordAudit } from "../audit/service.ts";
import { ensureBotUser, findMember } from "../users/service.ts";
import { MINUTE, SESSION_TTL_MS } from "./service.ts";

const TOKEN_USE_WRITE_MS = 60 * 1000;

async function memberOrThrow(ref: UserRef, who: string) {
  const member = await findMember(ref);
  if (!member) throw new AppError(404, "unknown_member", `${who}不是论坛中已同步的成员`);
  return member;
}

// A member's token lapses after 90 days unused, as a login does, and is held to a rate that stops
// an Agent run wild (design §6.7).
export const MEMBER_TOKEN_IDLE_MS = SESSION_TTL_MS;
const MEMBER_TOKEN_PER_MINUTE = 60;

function invalidToken() {
  return new AppError(401, "invalid_token", "token 无效或已吊销");
}

// Resolves a request with a bearer token to the viewer it acts as: for a bot the member in
// X-Act-As or else its own account (docs/api.md §2.3), for a member's token the member (§8.1).
// Checks that depend on the route are in access.ts.
export async function resolveToken(
  secret: string,
  actAs: UserRef | null,
  operatorRef: UserRef | null,
): Promise<{ viewer: Viewer; token: Token }> {
  const row = await db
    .selectFrom("api_tokens")
    .innerJoin("users", "users.id", "api_tokens.user_id")
    .select([
      "api_tokens.id",
      "api_tokens.scopes",
      "api_tokens.created_at",
      "api_tokens.last_used_at",
      "users.id as user_id",
      "users.role",
      "users.level",
      "users.member_status",
      "users.restriction",
      "users.restricted_until",
    ])
    .where("api_tokens.token_hash", "=", hashToken(secret))
    .where("api_tokens.revoked_at", "is", null)
    .executeTakeFirst();
  if (!row) throw invalidToken();
  const own: Viewer = {
    id: row.user_id,
    role: row.role,
    level: row.level,
    member_status: row.member_status,
    restriction: restrictionOf(row.restriction, row.restricted_until),
    by: row.role === "bot" ? "person" : "agent",
  };
  const bot = row.role === "bot";
  if (!bot) {
    if (Date.now() - (row.last_used_at ?? row.created_at).getTime() > MEMBER_TOKEN_IDLE_MS) {
      throw invalidToken();
    }
    if (actAs || operatorRef) {
      throw new AppError(403, "forbidden", "成员的令牌只能以本人的身份操作，不能带 X-Act-As");
    }
    rateLimit(`token:${row.id}`, MEMBER_TOKEN_PER_MINUTE, MINUTE);
  }

  if (!row.last_used_at || Date.now() - row.last_used_at.getTime() > TOKEN_USE_WRITE_MS) {
    await db
      .updateTable("api_tokens")
      .set({ last_used_at: new Date() })
      .where("id", "=", row.id)
      .execute();
  }
  if (!bot) return { viewer: own, token: { kind: "member", id: row.id, scopes: row.scopes } };

  if (actAs && !operatorRef && (await getSettings()).bot.require_operator) {
    throw new AppError(400, "operator_required", "代表成员操作时需要用 X-Operator 指明发起人");
  }
  const member = actAs && (await memberOrThrow(actAs, "X-Act-As 指定的人"));
  const operator = operatorRef && (await memberOrThrow(operatorRef, "X-Operator 指定的人"));
  if (member && operator && operator.id !== member.id && !STAFF.includes(operator.role)) {
    throw new AppError(403, "operator_not_allowed", "只有版主和管理员能让 bot 代表他人操作");
  }

  const viewer: Viewer = member
    ? {
        id: member.id,
        role: member.role,
        level: member.level,
        member_status: member.member_status,
        restriction: restrictionOf(member.restriction, member.restricted_until),
        by: "person",
      }
    : own;
  const token: Token = {
    kind: "bot",
    id: row.id,
    scopes: row.scopes,
    actingAs: member !== null,
    operator: operator && { id: operator.id, role: operator.role },
    proxyAllowed: !member || member.allow_proxy || operator?.id === member.id,
  };
  return { viewer, token };
}

export async function createBotToken(
  actor: Actor,
  input: { name: string; botQq: number; scopes: Scope[] },
) {
  return db.transaction().execute(async (trx) => {
    const botUserId = await ensureBotUser(trx, input.botQq, input.name);
    const token = newToken();
    const { id } = await trx
      .insertInto("api_tokens")
      .values({
        name: input.name,
        token_hash: hashToken(token),
        scopes: input.scopes,
        user_id: botUserId,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await recordAudit(trx, actor, {
      action: "token.create",
      target_type: "token",
      target_id: id,
      data: { name: input.name, scopes: input.scopes, bot_user_id: botUserId },
    });
    return { id, token };
  });
}

export async function listBotTokens() {
  return (
    db
      .selectFrom("api_tokens")
      .innerJoin("users", "users.id", "api_tokens.user_id")
      .select([
        "api_tokens.id",
        "api_tokens.name",
        "api_tokens.scopes",
        "api_tokens.created_at",
        "api_tokens.last_used_at",
        "api_tokens.revoked_at",
        "users.id as bot_user_id",
        "users.qq as bot_qq",
        "users.display_name as bot_name",
      ])
      .where("users.role", "=", "bot")
      // A bot's account always has its QQ number; only the owner's has none.
      .$narrowType<{ bot_qq: NotNull }>()
      .orderBy("api_tokens.id", "desc")
      .execute()
  );
}

export async function revokeBotToken(actor: Actor, id: number) {
  await db.transaction().execute(async (trx) => {
    const revoked = await trx
      .updateTable("api_tokens")
      .set({ revoked_at: new Date() })
      .where("id", "=", id)
      .where("revoked_at", "is", null)
      .where("user_id", "in", (eb) => eb.selectFrom("users").select("id").where("role", "=", "bot"))
      .executeTakeFirst();
    if (revoked.numUpdatedRows === 0n) throw new AppError(404, "not_found", "token 不存在或已吊销");
    await recordAudit(trx, actor, { action: "token.revoke", target_type: "token", target_id: id });
  });
}

// The tokens a member has given to their Agents and scripts, or apps got from them, that are still
// in force, the last used first (design §6.7). Our own apps are those with a secret.
export async function listMemberTokens(userId: number) {
  const lastUse = sql<Date>`coalesce(api_tokens.last_used_at, api_tokens.created_at)`;
  return db
    .selectFrom("api_tokens")
    .leftJoin("oauth_clients", "oauth_clients.id", "api_tokens.client_id")
    .select([
      "api_tokens.id",
      "api_tokens.name",
      "api_tokens.scopes",
      "api_tokens.created_at",
      "api_tokens.last_used_at",
      "oauth_clients.name as app_name",
      sql<boolean>`oauth_clients.secret_hash IS NOT NULL`.as("first_party"),
    ])
    .where("api_tokens.user_id", "=", userId)
    .where("api_tokens.revoked_at", "is", null)
    .where(lastUse, ">", new Date(Date.now() - MEMBER_TOKEN_IDLE_MS))
    .orderBy(lastUse, "desc")
    .orderBy("api_tokens.id", "desc")
    .execute();
}

// A personal token, shown this once. Frozen accounts count as guests and the owner only runs the
// system, so neither gives an Agent the run of the forum.
export async function createMemberToken(
  actor: Actor,
  viewer: Viewer,
  input: { name: string; scopes: Scope[] },
) {
  if (viewer.member_status !== "member" || viewer.role === "owner") {
    throw new AppError(403, "forbidden", "冻结的账号和站长不能生成令牌");
  }
  return db.transaction().execute(async (trx) => {
    const token = newToken();
    const { id } = await trx
      .insertInto("api_tokens")
      .values({
        name: input.name,
        token_hash: hashToken(token),
        scopes: input.scopes,
        user_id: viewer.id,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await recordAudit(trx, actor, {
      action: "token.create",
      target_type: "token",
      target_id: id,
      data: { name: input.name, scopes: input.scopes },
    });
    return { id, token };
  });
}

export async function revokeMemberToken(actor: Actor, id: number) {
  await db.transaction().execute(async (trx) => {
    const revoked = await trx
      .updateTable("api_tokens")
      .set({ revoked_at: new Date() })
      .where("id", "=", id)
      .where("user_id", "=", actor.userId)
      .where("revoked_at", "is", null)
      .executeTakeFirst();
    if (revoked.numUpdatedRows === 0n) throw new AppError(404, "not_found", "令牌不存在或已撤销");
    await recordAudit(trx, actor, { action: "token.revoke", target_type: "token", target_id: id });
  });
}

// A ban ends someone's tokens along with their logins (design §6.7), and the codes an app has yet
// to exchange for one. Codes go first, in the order an exchange takes them, so the two never wait
// on each other.
export async function revokeTokensOf(trx: Transaction<DB>, userId: number) {
  await trx.deleteFrom("oauth_codes").where("user_id", "=", userId).execute();
  await trx
    .updateTable("api_tokens")
    .set({ revoked_at: new Date() })
    .where("user_id", "=", userId)
    .where("revoked_at", "is", null)
    .execute();
}
