import { type NotNull, sql, type Transaction } from "kysely";
import type { DB } from "../../../db/types.ts";
import type { Actor, UserRef } from "../../platform/access.ts";
import { db } from "../../platform/db.ts";
import { AppError } from "../../platform/errors.ts";
import { recordAudit } from "../audit/service.ts";
import { avatarUrl } from "./avatars.ts";
import { frameMoves, FRAMES, type Look, SHOWN_BADGES } from "./customization.ts";
import { TODAY } from "../../platform/beijing.ts";
import { isAnswer, isCredited } from "../threads/visibility.ts";
import type { MemberStatus, Role, Tier } from "../../platform/site.ts";

// For the bootstrap command: the owner sets the site up before any group is synced (design
// §10). There is one, with no QQ number.
export async function ensureOwner() {
  return db.transaction().execute(async (trx) => {
    const owner = await trx
      .selectFrom("users")
      .select("id")
      .where("role", "=", "owner")
      .executeTakeFirst();
    if (owner) return owner.id;
    const { id } = await trx
      .insertInto("users")
      .values({ qq: null, display_name: "站长", role: "owner", role_locked: true })
      .returning("id")
      .executeTakeFirstOrThrow();
    await recordAudit(trx, null, { action: "user.bootstrap", target_type: "user", target_id: id });
    return id;
  });
}

// For the bootstrap command on a local copy: an admin with a QQ number, who can post too.
export async function ensureAdmin(qq: number) {
  return db.transaction().execute(async (trx) => {
    const { id } = await trx
      .insertInto("users")
      .values({ qq, display_name: String(qq), role: "admin", role_locked: true })
      .onConflict((oc) => oc.column("qq").doUpdateSet({ role: "admin", role_locked: true }))
      .returning("id")
      .executeTakeFirstOrThrow();
    await recordAudit(trx, null, { action: "user.bootstrap", target_type: "user", target_id: id });
    return id;
  });
}

// A token's bot account, keyed by the bot's QQ number so it matches what the group shows.
// Created here when the group has not been synced yet. Bots never log in, so refusing activated
// accounts keeps a mistyped number from turning a member into a bot.
export async function ensureBotUser(trx: Transaction<DB>, qq: number, name: string) {
  const row = await trx
    .insertInto("users")
    .values({ qq, display_name: name, role: "bot", role_locked: true })
    .onConflict((oc) =>
      oc
        .column("qq")
        .doUpdateSet({ role: "bot", role_locked: true })
        .where("users.activated_at", "is", null),
    )
    .returning("id")
    .executeTakeFirst();
  if (!row) throw new AppError(409, "bot_qq_taken", "该 QQ 号属于已登录过的成员，不能用作 bot");
  return row.id;
}

// Accounts for the QQ numbers a member sync mentions: creates the missing ones and keeps QQ
// nicknames current. Returns the IDs, and who got a new nickname (their display name may change).
export async function ensureMembers(
  trx: Transaction<DB>,
  people: { qq: number; nickname: string | undefined }[],
) {
  await trx
    .insertInto("users")
    .values(
      people.map((p) => ({
        qq: p.qq,
        display_name: p.nickname || String(p.qq),
        qq_nickname: p.nickname ?? "",
      })),
    )
    .onConflict((oc) => oc.column("qq").doNothing())
    .execute();

  const rows = await trx
    .selectFrom("users")
    .select(["id", "qq"])
    .where(
      "qq",
      "in",
      people.map((p) => p.qq),
    )
    .execute();
  return new Map(rows.map((r) => [r.qq, r.id]));
}

// Returns whose QQ nickname changed.
export async function saveNicknames(
  trx: Transaction<DB>,
  people: { id: number; nickname: string }[],
) {
  if (people.length === 0) return [];
  const { rows } = await sql<{ id: number }>`
    UPDATE users SET qq_nickname = v.nickname
    FROM (VALUES ${sql.join(people.map((p) => sql`(${p.id}::integer, ${p.nickname})`))})
      AS v (id, nickname)
    WHERE users.id = v.id AND users.qq_nickname <> v.nickname
    RETURNING users.id`.execute(trx);
  return rows.map((r) => r.id);
}

export type Standing = {
  id: number;
  member_status: MemberStatus;
  role: Role;
  display_name: string;
};

// Writes what member sync derived, only where it changed, and logs freezes, restores and role
// changes.
export async function applyStanding(trx: Transaction<DB>, actor: Actor | null, rows: Standing[]) {
  if (rows.length === 0) return;
  const changed = await sql<{
    id: number;
    old_status: string;
    new_status: string;
    old_role: string;
    new_role: string;
  }>`
    UPDATE users SET member_status = v.member_status, role = v.role, display_name = v.display_name
    FROM (VALUES ${sql.join(
      rows.map((r) => sql`(${r.id}::integer, ${r.member_status}, ${r.role}, ${r.display_name})`),
    )}) AS v (id, member_status, role, display_name)
    WHERE users.id = v.id
      AND (users.member_status, users.role, users.display_name)
        IS DISTINCT FROM (v.member_status, v.role, v.display_name)
    RETURNING users.id, old.member_status AS old_status, new.member_status AS new_status,
      old.role AS old_role, new.role AS new_role`.execute(trx);

  for (const row of changed.rows) {
    const target = { target_type: "user", target_id: row.id };
    if (row.old_status !== row.new_status) {
      const action = row.new_status === "frozen" ? "member.freeze" : "member.restore";
      await recordAudit(trx, actor, { action, ...target });
    }
    if (row.old_role !== row.new_role) {
      await recordAudit(trx, actor, {
        action: "member.role",
        ...target,
        data: { from: row.old_role, to: row.new_role },
      });
    }
  }
}

// Someone a bot acts for or an admin manages: anyone but the owner, who is in no group.
export async function findMember(ref: UserRef) {
  return db
    .selectFrom("users")
    .select([
      "id",
      "role",
      "level",
      "member_status",
      "allow_proxy",
      "restriction",
      "restricted_until",
    ])
    .where((eb) => ("id" in ref ? eb("id", "=", ref.id) : eb("qq", "=", ref.qq)))
    .where("role", "<>", "owner")
    .executeTakeFirst();
}

export function userNotFound() {
  return new AppError(404, "user_not_found", "用户不存在");
}

export async function findUserId(ref: UserRef) {
  const row = await db
    .selectFrom("users")
    .select("id")
    .where((eb) => ("id" in ref ? eb("id", "=", ref.id) : eb("qq", "=", ref.qq)))
    .executeTakeFirst();
  if (!row) throw userNotFound();
  return row.id;
}

// Their status until it runs out (design §8.16).
const USER_STATUS = sql<{ emoji: string; text: string } | null>`CASE
  WHEN users.status_text IS NOT NULL AND (users.status_until IS NULL OR users.status_until > now())
  THEN json_build_object('emoji', users.status_emoji, 'text', users.status_text) END`;

// What the profile card and the user's page show; see design §6.1 and §9. `viewerId` is for
// whether the reader follows and has endorsed them.
export async function getUser(ref: UserRef, viewerId: number | null) {
  const row = await withHomeGroup()
    .select((eb) => [
      "users.id",
      "users.display_name",
      "users.avatar_version",
      "users.role",
      "users.level",
      eb.fn.coalesce("title_badge.name", "home.title", eb.val("")).as("title"),
      "title_badge.tier as title_tier",
      "home.card",
      "home.joined_at",
      "home.last_sent_at",
      eb.fn.coalesce("users.custom_bio", "users.qq_bio").as("bio"),
      USER_STATUS.as("user_status"),
      "users.frame",
      boughtWorn("frame").as("frame_bought"),
      "users.theme",
      "users.background",
      "users.background_version",
      "users.background_opacity",
      boughtWorn("background").as("background_bought"),
      "users.hide_from_guests",
      "users.relations_public",
      "users.qq",
      "users.member_status",
      "users.activated_at",
      "users.restriction",
      "users.restricted_until",
      "users.thread_count",
      "users.post_count",
      "users.like_received",
      "users.days_visited",
      "users.read_seconds",
      "users.posts_read",
      sql<number>`users.older_reads + (SELECT coalesce(sum(reads), 0)::integer FROM user_reads
        WHERE user_reads.user_id = users.id)`.as("reads"),
      "users.people_reached",
      sql<number>`(SELECT coalesce(sum(reads), 0)::integer FROM user_reads
        WHERE user_reads.user_id = users.id
          AND day > ${TODAY} - 7)`.as("reads_week"),
      sql<number>`(SELECT count(*)::integer FROM thread_users
        WHERE thread_users.user_id = users.id AND last_read_at IS NOT NULL)`.as("threads_read"),
      sql<number>`(SELECT count(*)::integer FROM user_follows
        WHERE followee_id = users.id)`.as("followers"),
      sql<number>`(SELECT count(*)::integer FROM user_follows
        WHERE follower_id = users.id)`.as("following"),
      sql<number>`(SELECT count(*)::integer FROM endorsements
        WHERE endorsements.user_id = users.id)`.as("endorsements"),
      sql<number>`(SELECT count(*)::integer FROM posts
        JOIN threads ON threads.id = posts.thread_id
        WHERE posts.author_id = users.id AND ${isAnswer("posts", "threads")}
          AND ${isCredited("posts", "threads")})`.as("solved"),
      sql<number>`(SELECT count(DISTINCT badge_id)::integer FROM user_badges
        WHERE user_badges.user_id = users.id)`.as("badge_count"),
      sql<boolean>`EXISTS (SELECT 1 FROM user_follows
        WHERE followee_id = users.id AND follower_id = ${viewerId})`.as("followed"),
      sql<boolean>`EXISTS (SELECT 1 FROM endorsements
        WHERE endorsements.user_id = users.id AND endorser_id = ${viewerId})`.as("endorsed"),
      sql<{ id: number; name: string; tier: Tier }[]>`CASE
        WHEN users.shown_badge_ids IS NULL THEN (SELECT coalesce(json_agg(b), '[]')
          FROM (SELECT badges.id, badges.name, badges.tier FROM user_badges
            JOIN badges ON badges.id = user_badges.badge_id
            WHERE user_badges.user_id = users.id
            GROUP BY badges.id
            ORDER BY array_position('{gold,silver,bronze}'::text[], badges.tier),
              max(user_badges.granted_at) DESC
            LIMIT ${SHOWN_BADGES}) b)
        ELSE (SELECT coalesce(json_agg(b ORDER BY array_position(users.shown_badge_ids, b.id)), '[]')
          FROM (SELECT id, name, tier FROM badges WHERE id = ANY(users.shown_badge_ids)) b)
        END`.as("badges"),
    ])
    .where((eb) => ("id" in ref ? eb("users.id", "=", ref.id) : eb("users.qq", "=", ref.qq)))
    .executeTakeFirst();
  if (!row) throw userNotFound();
  const { avatar_version, frame, frame_bought, ...user } = row;
  return {
    ...user,
    frame: frameOf(frame, frame_bought),
    avatar_url: avatarUrl(user.id, avatar_version),
  };
}

// Whether they bought the moving version of the background or frame they wear (design §8.16).
function boughtWorn(kind: Look["kind"]) {
  return sql<boolean>`EXISTS (SELECT 1 FROM user_looks
    WHERE user_looks.user_id = users.id AND user_looks.kind = ${kind}
      AND user_looks.key = ${sql.ref(`users.${kind}`)})`;
}

// The frame as pages draw it.
function frameOf(key: string | null, bought: boolean) {
  const frame = FRAMES.find((f) => f === key);
  return frame === undefined ? null : { key: frame, moving: frameMoves(frame, bought) };
}

// For what guests get: leaves out what people who keep their content from guests wrote, given the
// column holding the writer's user ID (design §8.10).
export function shownToGuests(
  column:
    | "threads.author_id"
    | "posts.author_id"
    | "boosts.user_id"
    | "user_badges.user_id"
    | "sponsorships.user_id",
) {
  return sql<boolean>`NOT EXISTS (SELECT 1 FROM users
    WHERE users.id = ${sql.ref(column)} AND users.hide_from_guests)`;
}

// Written by members, which then works out the display name from it.
export async function saveCustomName(trx: Transaction<DB>, userId: number, name: string | null) {
  await trx.updateTable("users").set({ custom_name: name }).where("id", "=", userId).execute();
}

// Written by moderation, which checks who may and records why.
export async function saveRestriction(
  trx: Transaction<DB>,
  userId: number,
  restriction: { type: "mute" | "ban"; until: Date | null } | null,
) {
  await trx
    .updateTable("users")
    .set({
      restriction: restriction?.type ?? null,
      restricted_until: restriction?.until ?? null,
      // When it runs out, or now: one with no end is in force until lifted, and lifting it is now.
      restricted_through: restriction?.until ?? sql<Date>`now()`,
    })
    .where("id", "=", userId)
    .execute();
}

// Written by levels. A new level starts its time at it; `locked` set by an admin keeps automatic
// changes away. Returns the level before.
export async function saveLevel(
  trx: Transaction<DB>,
  userId: number,
  change: { level: number; locked?: boolean },
) {
  const { from } = await trx
    .updateTable("users")
    .set({
      level: change.level,
      level_since: sql<Date | null>`CASE WHEN level = ${change.level} THEN level_since ELSE now() END`,
      ...(change.locked !== undefined && { level_locked: change.locked }),
    })
    .where("id", "=", userId)
    .returning(sql<number>`old.level`.as("from"))
    .executeTakeFirstOrThrow();
  return from;
}

// Written by members: a role set by hand is locked, so syncing leaves it; none unlocks it, and
// the groups decide again. Returns the role before and whether it was locked.
export async function saveRole(trx: Transaction<DB>, userId: number, role: Role | null) {
  return trx
    .updateTable("users")
    .set(role === null ? { role_locked: false } : { role, role_locked: true })
    .where("id", "=", userId)
    .returning([sql<Role>`old.role`.as("from"), sql<boolean>`old.role_locked`.as("locked")])
    .executeTakeFirstOrThrow();
}

export async function getProfile(userId: number) {
  const { avatar_version, ...profile } = await db
    .selectFrom("users")
    .select([
      "id",
      "display_name",
      "avatar_version",
      "role",
      "level",
      "qq",
      "member_status",
      "activated_at",
    ])
    .where("id", "=", userId)
    .executeTakeFirstOrThrow();
  return { ...profile, avatar_url: avatarUrl(userId, avatar_version) };
}

// Users with their membership of the group that speaks for them, which their card and QQ title
// come from: the primary group, otherwise the one they joined first, as with their name
// (members/rules). A badge they chose as their title goes before the QQ one (design §8.8).
function withHomeGroup() {
  return db
    .selectFrom("users")
    .leftJoin("badges as title_badge", "title_badge.id", "users.title_badge_id")
    .leftJoinLateral(
      (eb) =>
        eb
          .selectFrom("group_members")
          .innerJoin("qq_groups", "qq_groups.id", "group_members.group_id")
          .select(["title", "card", "joined_at", "last_sent_at"])
          .whereRef("group_members.user_id", "=", "users.id")
          .where("group_members.left_at", "is", null)
          .where("qq_groups.enabled", "=", true)
          .orderBy("qq_groups.is_primary", "desc")
          .orderBy(sql`joined_at ASC NULLS LAST`)
          .orderBy("group_members.group_id")
          .limit(1)
          .as("home"),
      (join) => join.onTrue(),
    );
}

export function anonymousBrief(number: number) {
  return { anonymous: true as const, number, display_name: `匿名鼠 ${number}` };
}

type UserBrief = ReturnType<Awaited<ReturnType<typeof userBriefs>>>;

// Who wrote something, as shown: their number in the thread when they wrote it anonymously.
export type Writer = ReturnType<typeof writer>;

export function writer(user: (id: number) => UserBrief, id: number, alias: number | null) {
  return alias === null ? user(id) : anonymousBrief(alias);
}

// How people appear next to their posts: the title is the badge they chose, else their custom
// one in their home group.
// Returns a lookup for the IDs asked for.
export async function userBriefs(ids: number[]) {
  const rows = await withHomeGroup()
    .select((eb) => [
      "users.id",
      "users.display_name",
      "users.avatar_version",
      "users.role",
      "users.level",
      eb.fn.coalesce("title_badge.name", "home.title", eb.val("")).as("title"),
      "title_badge.tier as title_tier",
      USER_STATUS.as("user_status"),
      "users.frame",
      boughtWorn("frame").as("frame_bought"),
    ])
    .where("users.id", "=", sql<number>`any(${[...new Set(ids)]}::integer[])`)
    .execute();
  const users = new Map(
    rows.map(({ avatar_version, frame, frame_bought, ...r }) => [
      r.id,
      { ...r, frame: frameOf(frame, frame_bought), avatar_url: avatarUrl(r.id, avatar_version) },
    ]),
  );
  return (id: number) => {
    const user = users.get(id);
    if (!user) throw new Error(`User ${id} was not looked up`);
    return user;
  };
}

// Forum members by QQ number, for @ in messages from QQ.
export async function membersByQq(qqs: number[]) {
  const rows =
    qqs.length === 0
      ? []
      : await db
          .selectFrom("users")
          .select(["id", "qq", "display_name"])
          .where("qq", "in", qqs)
          .$narrowType<{ qq: NotNull }>()
          .execute();
  return new Map(rows.map((r) => [r.qq, r]));
}
