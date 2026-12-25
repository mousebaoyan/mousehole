import { sql, type Transaction } from "kysely";
import type { DB } from "../../../db/types.ts";
import type { Tripped } from "./rules.ts";

// The cases of 风控 as other modules touch them; opening and judging them is in service.ts.

// The one open for someone, if any. Their row in users is locked by whoever may change it.
export async function openCaseOf(trx: Transaction<DB>, userId: number) {
  return trx
    .selectFrom("risk_cases")
    .select(["id", "status", sql<Tripped[]>`tripped`.as("tripped")])
    .where("user_id", "=", userId)
    .where("status", "<>", "cleared")
    .executeTakeFirst();
}

export async function addNote(
  trx: Transaction<DB>,
  caseId: number,
  authorId: number | null,
  action: "watch" | "ban" | "clear" | "note",
  text: string,
) {
  await trx
    .insertInto("risk_notes")
    .values({ case_id: caseId, author_id: authorId, action, text })
    .execute();
}

// Lifted, found fine, or with no author run out: what they read until now no longer counts. Also as
// a ban is lifted from their page. `trusted`: not to be banned by the rules again.
export async function clearCase(
  trx: Transaction<DB>,
  userId: number,
  authorId: number | null,
  text: string,
  trusted = false,
) {
  const open = await openCaseOf(trx, userId);
  if (!open) return;
  await trx
    .updateTable("risk_cases")
    .set({ status: "cleared", cleared_at: sql<Date>`now()`, updated_at: sql<Date>`now()`, trusted })
    .where("id", "=", open.id)
    .execute();
  await addNote(trx, open.id, authorId, "clear", text);
}

// Whether the ban in force is one of 风控's, whose own words tell them how to appeal.
export async function bannedByRules(trx: Transaction<DB>, userId: number) {
  return (await openCaseOf(trx, userId))?.status === "banned";
}
