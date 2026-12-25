import { type NotNull, sql } from "kysely";
import { db } from "../../platform/db.ts";
import { avatarUrl } from "./avatars.ts";
import { userBriefs } from "./service.ts";
import type { MemberStatus, Role } from "../../platform/site.ts";

const MEMBERS_PAGE = 50;

export const MEMBER_SORTS = [
  "created_at",
  "activated_at",
  "last_seen_at",
  "level",
  "thread_count",
  "post_count",
  "like_received",
  "people_reached",
  "days_visited",
] as const;

// For staff: found by name, QQ nickname or the start of a QQ number, narrowed by standing,
// activation, role, level, a restriction in force, the email switch and the last visit, sorted
// by any of MEMBER_SORTS with those never seen or activated last, and a page of them at a time.
export async function listMembers(filter: {
  q?: string;
  status?: MemberStatus;
  activated?: boolean;
  role?: Role;
  level?: number;
  restricted?: boolean;
  email?: boolean;
  seen_within?: number;
  unseen_for?: number;
  sort: (typeof MEMBER_SORTS)[number];
  order: "asc" | "desc";
  page: number;
}) {
  let query = db.selectFrom("users");
  const { q, seen_within, unseen_for } = filter;
  if (q !== undefined) {
    const name = `%${q.replaceAll(/[\\%_]/g, "\\$&")}%`;
    query = query.where((eb) =>
      eb.or([
        eb("display_name", "ilike", name),
        eb("qq_nickname", "ilike", name),
        ...(/^\d+$/.test(q) ? [eb(sql<string>`qq::text`, "like", `${q}%`)] : []),
      ]),
    );
  }
  if (filter.status !== undefined) query = query.where("member_status", "=", filter.status);
  if (filter.activated !== undefined) {
    query = query.where("activated_at", filter.activated ? "is not" : "is", null);
  }
  if (filter.role !== undefined) query = query.where("role", "=", filter.role);
  if (filter.level !== undefined) query = query.where("level", "=", filter.level);
  if (filter.restricted) {
    query = query
      .where("restriction", "is not", null)
      .where((eb) =>
        eb.or([eb("restricted_until", "is", null), eb("restricted_until", ">", sql<Date>`now()`)]),
      );
  }
  if (filter.email !== undefined) query = query.where("notify_email", "=", filter.email);
  if (seen_within !== undefined) {
    query = query.where(
      "last_seen_at",
      ">",
      sql<Date>`now() - make_interval(days => ${seen_within})`,
    );
  }
  if (unseen_for !== undefined) {
    query = query.where((eb) =>
      eb.or([
        eb("last_seen_at", "is", null),
        eb("last_seen_at", "<=", sql<Date>`now() - make_interval(days => ${unseen_for})`),
      ]),
    );
  }
  const [rows, { total }] = await Promise.all([
    query
      .select([
        "id",
        "display_name",
        "avatar_version",
        "qq",
        "role",
        "role_locked",
        "level",
        "level_locked",
        "member_status",
        "restriction",
        "restricted_until",
        "notify_email",
        "created_at",
        "activated_at",
        "last_seen_at",
        "thread_count",
        "post_count",
        "like_received",
        "people_reached",
        "days_visited",
      ])
      .orderBy(filter.sort, (ob) => (filter.order === "asc" ? ob.asc() : ob.desc()).nullsLast())
      .orderBy("id", filter.order)
      .limit(MEMBERS_PAGE)
      .offset((filter.page - 1) * MEMBERS_PAGE)
      .execute(),
    query.select(sql<number>`count(*)::integer`.as("total")).executeTakeFirstOrThrow(),
  ]);
  return {
    items: rows.map(({ avatar_version, ...r }) => ({
      ...r,
      avatar_url: avatarUrl(r.id, avatar_version),
    })),
    total,
    pages: Math.ceil(total / MEMBERS_PAGE),
  };
}

// People whose name, card in any group they are in, or QQ nickname contains the text, or whose QQ
// number starts with it when it is five digits or more (design §8.5): that very number first, then
// those still in the groups, names starting with the text, and the recently active.
function matchUsers(text: string) {
  const escaped = text.replaceAll(/[\\%_]/g, "\\$&");
  const pattern = `%${escaped}%`;
  const byQq = /^\d{5,}$/.test(text);
  return db
    .selectFrom("users")
    .leftJoinLateral(
      (eb) =>
        eb
          .selectFrom("group_members")
          .innerJoin("qq_groups", "qq_groups.id", "group_members.group_id")
          .select(["group_members.card", "qq_groups.name as group_name"])
          .whereRef("group_members.user_id", "=", "users.id")
          .where("group_members.left_at", "is", null)
          .where("qq_groups.enabled", "=", true)
          .where("group_members.card", "ilike", pattern)
          .limit(1)
          .as("carded"),
      (join) => join.onTrue(),
    )
    .select([
      "users.id",
      "users.qq",
      "users.member_status",
      "users.thread_count",
      "users.post_count",
      "users.qq_nickname",
      "carded.card",
      "carded.group_name",
      sql<boolean>`users.display_name ILIKE ${pattern}`.as("by_name"),
      sql<boolean>`users.qq_nickname ILIKE ${pattern}`.as("by_nickname"),
    ])
    .where((eb) =>
      eb.or([
        eb("users.display_name", "ilike", pattern),
        eb("users.qq_nickname", "ilike", pattern),
        eb("carded.card", "is not", null),
        ...(byQq ? [eb(sql<string>`users.qq::text`, "like", `${text}%`)] : []),
      ]),
    )
    .where("users.role", "<>", "bot")
    .where("users.qq", "is not", null)
    .$narrowType<{ qq: NotNull }>()
    .orderBy(sql`users.qq::text = ${text}`, "desc")
    .orderBy(sql`users.member_status = 'member'`, "desc")
    .orderBy(sql`users.display_name ILIKE ${`${escaped}%`}`, "desc")
    .orderBy(sql`users.last_seen_at DESC NULLS LAST`)
    .orderBy("users.id");
}

// For @ in the editor: members only, each with the QQ number, which tells namesakes apart.
export async function searchUsers(text: string) {
  const rows = await matchUsers(text)
    .where("users.member_status", "=", "member")
    .limit(8)
    .execute();
  const user = await userBriefs(rows.map((r) => r.id));
  return rows.map((r) => ({ ...user(r.id), qq: r.qq }));
}

const USERS_PAGE = 20;
// Where the last page starts. Whoever is looked for is among the first hundred, or needs more of
// their name: past that it would only be a way to go through everyone, with their QQ numbers.
export const LAST_USERS = 80;

// For the search page: those who left the groups too, each with where a name other than theirs
// matched.
export async function findUsers(text: string, offset: number) {
  const rows = await matchUsers(text).offset(offset).limit(USERS_PAGE).execute();
  const user = await userBriefs(rows.map((r) => r.id));
  return {
    items: rows.map((r) => ({
      ...user(r.id),
      qq: r.qq,
      frozen: r.member_status === "frozen",
      thread_count: r.thread_count,
      post_count: r.post_count,
      match: r.by_name
        ? null
        : r.card !== null
          ? { field: "card" as const, text: r.card, group: r.group_name }
          : r.by_nickname
            ? { field: "qq_nickname" as const, text: r.qq_nickname, group: null }
            : null,
    })),
    next_cursor:
      rows.length === USERS_PAGE && offset < LAST_USERS ? String(offset + USERS_PAGE) : null,
  };
}
