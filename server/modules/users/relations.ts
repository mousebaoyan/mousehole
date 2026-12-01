import { sql } from "kysely";
import type { UserRef, Viewer } from "../../platform/access.ts";
import { db } from "../../platform/db.ts";
import { AppError } from "../../platform/errors.ts";
import { findUserId, userBriefs } from "./service.ts";

// Whether someone's likes and relations show to this member (design §9): to themselves always,
// to others unless they turned that off.
export async function relationsShown(viewerId: number, userId: number) {
  if (viewerId === userId) return true;
  const { relations_public } = await db
    .selectFrom("users")
    .select("relations_public")
    .where("id", "=", userId)
    .executeTakeFirstOrThrow();
  return relations_public;
}

export async function assertRelationsShown(viewerId: number, userId: number) {
  if (!(await relationsShown(viewerId, userId))) {
    throw new AppError(403, "relations_hidden", "TA 没有公开自己的赞和关系");
  }
}

export const RELATION_LISTS = ["following", "followers", "endorsing", "endorsers"] as const;

export type RelationList = (typeof RELATION_LISTS)[number];

// Each list as the table it comes from, whose rows are about the person, and who is listed.
const RELATIONS = {
  following: { table: "user_follows", of: "follower_id", who: "followee_id" },
  followers: { table: "user_follows", of: "followee_id", who: "follower_id" },
  endorsing: { table: "endorsements", of: "endorser_id", who: "user_id" },
  endorsers: { table: "endorsements", of: "user_id", who: "endorser_id" },
} as const;

const PEOPLE_PAGE = 50;

// Whom someone follows or endorses, or who follows or endorses them, newest first; the cursor is
// how many were shown. People who keep their relations to themselves are left out (design §9).
export async function listPeople(userId: number, list: RelationList, offset: number) {
  const { table, of, who } = RELATIONS[list];
  const { rows } = await sql<{ id: number; created_at: Date }>`
    SELECT r.${sql.ref(who)} AS id, r.created_at FROM ${sql.table(table)} r
    JOIN users ON users.id = r.${sql.ref(who)}
    WHERE r.${sql.ref(of)} = ${userId} AND users.relations_public
    ORDER BY r.created_at DESC, id
    OFFSET ${offset} LIMIT ${PEOPLE_PAGE}`.execute(db);
  const user = await userBriefs(rows.map((r) => r.id));
  return {
    items: rows.map((r) => ({ user: user(r.id), created_at: r.created_at })),
    next: rows.length === PEOPLE_PAGE ? offset + PEOPLE_PAGE : null,
  };
}

// ---- Following and 认可; see design §8.7. Doing either again changes nothing.

async function otherUser(viewer: Viewer, ref: UserRef, self: string) {
  const id = await findUserId(ref);
  if (id === viewer.id) throw new AppError(400, "invalid_request", self);
  return id;
}

export async function setFollow(viewer: Viewer, ref: UserRef, follow: boolean) {
  const id = await otherUser(viewer, ref, "不能关注自己");
  if (follow) {
    await db
      .insertInto("user_follows")
      .values({ follower_id: viewer.id, followee_id: id })
      .onConflict((oc) => oc.doNothing())
      .execute();
  } else {
    await db
      .deleteFrom("user_follows")
      .where("follower_id", "=", viewer.id)
      .where("followee_id", "=", id)
      .execute();
  }
}

export async function setEndorsement(viewer: Viewer, ref: UserRef, endorse: boolean) {
  const id = await otherUser(viewer, ref, "不能认可自己");
  if (endorse) {
    await db
      .insertInto("endorsements")
      .values({ user_id: id, endorser_id: viewer.id })
      .onConflict((oc) => oc.doNothing())
      .execute();
  } else {
    await db
      .deleteFrom("endorsements")
      .where("user_id", "=", id)
      .where("endorser_id", "=", viewer.id)
      .execute();
  }
}
