import { sql, type Transaction } from "kysely";
import type { DB } from "../../../db/types.ts";
import { type Actor, restrictionOf, type UserRef } from "../../platform/access.ts";
import { db } from "../../platform/db.ts";
import { AppError } from "../../platform/errors.ts";
import { log } from "../../platform/log.ts";
import { getSettings, type Settings } from "../../platform/settings.ts";
import { saveChange, saveLift } from "../moderation/service.ts";
import { findUserId, userBriefs } from "../users/service.ts";
import { addNote, clearCase, openCaseOf } from "./cases.ts";
import { flushAccess } from "./log.ts";
import { numbersOf } from "./numbers.ts";
import { judge, merged, MOST_BANS, saidOf, type Tripped } from "./rules.ts";

// 风控 (design §10.2): whoever reads as no person does is banned at once, whoever comes near it is
// watched, and what it rests on is kept for when they appeal.

export const CASE_STATUSES = ["banned", "watched", "cleared"] as const;
export type CaseStatus = (typeof CASE_STATUSES)[number];

export function caseNotFound() {
  return new AppError(404, "case_not_found", "风控记录不存在");
}

// Their row is locked, so that a ban or a lift by someone else comes before or after, not between.
async function lockPerson(trx: Transaction<DB>, userId: number) {
  const user = await trx
    .selectFrom("users")
    .select(["role", "restriction", "restricted_until"])
    .where("id", "=", userId)
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow();
  const restriction = restrictionOf(user.restriction, user.restricted_until);
  return { role: user.role, banned: restriction?.type === "ban" };
}

// ---- Judging

// Every few seconds: writes out what was asked for since, and judges those who asked.
export async function watchReaders() {
  const readers = await flushAccess();
  const { risk } = await getSettings();
  if (!risk.enabled) return;
  for (const userId of readers) {
    if (judge(await numbersOf(userId), risk.limits).length > 0) await takeNote(userId, risk);
  }
}

// Bans someone past the higher limits, if the rules may ban them: not staff, whom only the owner
// deals with, nor anyone an admin has said to trust; nor one more after so many, which would rather
// be a limit that doesn't fit, or an app that reads ahead, than crawlers. Whoever isn't is watched.
async function takeNote(userId: number, risk: Settings["risk"]) {
  const banned = await db.transaction().execute(async (trx) => {
    const person = await lockPerson(trx, userId);
    if (person.role === "bot" || person.role === "owner") return null;
    const open = await openCaseOf(trx, userId);
    if (open?.status === "banned") {
      // One that has run out: they are judged anew from here on.
      if (!person.banned) await clearCase(trx, userId, null, "封禁已到期");
      return null;
    }
    // Counted again under the lock: an admin may have cleared them since, which starts it anew.
    const tripped = judge(await numbersOf(userId, trx), risk.limits);
    if (tripped.length === 0) return null;
    const over = tripped.filter((t) => t.level === "ban");
    const ban =
      risk.ban &&
      over.length > 0 &&
      person.role === "user" &&
      !person.banned &&
      !(await isTrusted(trx, userId)) &&
      (await bansToday(trx)) < MOST_BANS;
    const caseId = await saveCase(trx, userId, merged(open?.tripped ?? [], tripped), ban);
    if (ban) {
      const reason = over.map(saidOf).join("；");
      await saveChange(trx, null, userId, { type: "ban", until: null, reason: `风控：${reason}` });
      await addNote(trx, caseId, null, "ban", reason);
      return reason;
    }
    if (!open) await addNote(trx, caseId, null, "watch", tripped.map(saidOf).join("；"));
    return null;
  });
  if (banned !== null) log("warn", "Banned for how they read", { user: userId, reason: banned });
}

async function bansToday(trx: Transaction<DB>) {
  const { count } = await trx
    .selectFrom("risk_notes")
    .select(sql<number>`count(*)::integer`.as("count"))
    .where("action", "=", "ban")
    .where("author_id", "is", null)
    .where("created_at", ">", sql<Date>`now() - interval '1 day'`)
    .executeTakeFirstOrThrow();
  return count;
}

async function isTrusted(trx: Transaction<DB>, userId: number) {
  const trusted = await trx
    .selectFrom("risk_cases")
    .select("id")
    .where("user_id", "=", userId)
    .where("trusted", "=", true)
    .executeTakeFirst();
  return trusted !== undefined;
}

// Opens a case, or brings the open one up to date. A ban asks to be looked at again.
async function saveCase(trx: Transaction<DB>, userId: number, tripped: Tripped[], ban: boolean) {
  const { id } = await trx
    .insertInto("risk_cases")
    .values({
      user_id: userId,
      status: ban ? "banned" : "watched",
      tripped: JSON.stringify(tripped),
    })
    .onConflict((oc) =>
      oc
        .column("user_id")
        .where("status", "<>", "cleared")
        .doUpdateSet((eb) => ({
          tripped: eb.ref("excluded.tripped"),
          updated_at: sql<Date>`now()`,
          ...(ban && { status: "banned", seen_at: null }),
        })),
    )
    .returning("id")
    .executeTakeFirstOrThrow();
  return id;
}

// ---- By admins

// Bans someone the rules missed, or writes down a ban made before there were rules.
export async function banByHand(actor: Actor, ref: UserRef, reason: string) {
  const userId = await findUserId(ref);
  const { risk } = await getSettings();
  return db.transaction().execute(async (trx) => {
    const person = await lockPerson(trx, userId);
    if (person.role !== "user") throw new AppError(403, "forbidden", "只能封禁普通成员");
    const open = await openCaseOf(trx, userId);
    if (open?.status === "banned") {
      throw new AppError(409, "already_banned", "该成员已因风控被封禁");
    }
    const tripped = judge(await numbersOf(userId, trx), risk.limits);
    const id = await saveCase(trx, userId, merged(open?.tripped ?? [], tripped), true);
    if (!person.banned) {
      await saveChange(trx, actor, userId, { type: "ban", until: null, reason: `风控：${reason}` });
    }
    await addNote(trx, id, actor.userId, "ban", reason);
    await trx
      .updateTable("risk_cases")
      .set({ seen_at: sql<Date>`now()` })
      .where("id", "=", id)
      .execute();
    return id;
  });
}

async function personOf(id: number) {
  const found = await db
    .selectFrom("risk_cases")
    .select("user_id")
    .where("id", "=", id)
    .executeTakeFirst();
  if (!found) throw caseNotFound();
  return found.user_id;
}

export async function noteOn(actor: Actor, id: number, text: string) {
  await personOf(id);
  await db.transaction().execute((trx) => addNote(trx, id, actor.userId, "note", text));
}

// Lifts the ban, or finds someone watched fine.
export async function clear(actor: Actor, id: number, text: string, trusted: boolean) {
  const userId = await personOf(id);
  await db.transaction().execute(async (trx) => {
    const person = await lockPerson(trx, userId);
    // Another admin may have been first, and there may even be a new case since.
    const open = await openCaseOf(trx, userId);
    if (open?.id !== id) throw new AppError(409, "case_cleared", "该记录已处理");
    await clearCase(trx, userId, actor.userId, text, trusted);
    // Someone watched may be banned for something else, which this isn't about.
    if (open.status === "banned" && person.banned) await saveLift(trx, actor, userId, "ban", text);
  });
}

const PAGE = 30;

export async function listCases(status: CaseStatus, cursor: number | undefined) {
  let query = db
    .selectFrom("risk_cases")
    .innerJoin("users", "users.id", "risk_cases.user_id")
    .select([
      "risk_cases.id",
      "user_id",
      "users.qq",
      "status",
      sql<Tripped[]>`tripped`.as("tripped"),
      "opened_at",
      "updated_at",
      "cleared_at",
      sql<boolean>`seen_at IS NOT NULL`.as("seen"),
    ])
    .where("status", "=", status)
    .orderBy("risk_cases.id", "desc")
    .limit(PAGE);
  if (cursor !== undefined) query = query.where("risk_cases.id", "<", cursor);
  const rows = await query.execute();
  const user = await userBriefs(rows.map((r) => r.user_id));
  const last = rows.at(-1);
  return {
    items: rows.map(({ user_id, qq, ...row }) => ({ ...row, user: { ...user(user_id), qq } })),
    next_cursor: rows.length === PAGE && last ? String(last.id) : null,
  };
}

// Those no admin has opened yet, for the number beside the menu.
export async function countUnseen() {
  const { count } = await db
    .selectFrom("risk_cases")
    .select(sql<number>`count(*)::integer`.as("count"))
    .where("seen_at", "is", null)
    .where("status", "<>", "cleared")
    .executeTakeFirstOrThrow();
  return count;
}
