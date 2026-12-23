import { sql, type Insertable, type NotNull, type Transaction } from "kysely";
import type { DB, Notifications } from "../../../db/types.ts";
import { queueMail, type QueuedMail } from "../../platform/mail.ts";
import { getSettings, type EmailPolicy, type Settings } from "../../platform/settings.ts";
import { STAFF, type Tier } from "../../platform/site.ts";
import { tellUnread } from "./live.ts";
import {
  badgeReminders,
  floorReminders,
  levelReminder,
  lotteryReminders,
  sponsorReminder,
  type LotteryResult,
  type Notice,
  type Person,
  type Sponsored,
  type Standing,
} from "./reminders.ts";
import { NOTIFICATION_TYPES, NOTIFICATIONS, type NotificationType } from "./types.ts";

export { NOTIFICATION_TYPES };

function policyOf(settings: Settings, type: NotificationType): EmailPolicy {
  const { email } = NOTIFICATIONS[type];
  return email === "never" ? "never" : (settings.notify.email[type] ?? email);
}

// Whether each type may go by email, and whether it does for people who never set it.
export async function emailPolicies() {
  const settings = await getSettings();
  return Object.fromEntries(NOTIFICATION_TYPES.map((type) => [type, policyOf(settings, type)]));
}

// Whether someone gets a type on the site and by email: what they set, else the default; no
// email at all with emails turned off, with the owner allowing none of this type, or to someone
// who never logged in unless the owner sends to them too.
async function switches(type: NotificationType) {
  const prefs = sql`users.notify_prefs -> ${type}`;
  const settings = await getSettings();
  const policy = policyOf(settings, type);
  return [
    sql<boolean>`coalesce((${prefs} ->> 'site')::boolean, true)`.as("site"),
    (policy === "never"
      ? sql<boolean>`false`
      : sql<boolean>`users.notify_email
          AND (users.activated_at IS NOT NULL OR ${settings.notify.unactivated})
          AND coalesce((${prefs} ->> 'email')::boolean, ${policy === "on"})`
    ).as("email"),
  ];
}

// Someone's switches for every type, what they set over the defaults; email is null for types the
// owner allows no email for.
export async function notifyPrefs(saved: Record<string, { site?: boolean; email?: boolean }>) {
  const settings = await getSettings();
  return Object.fromEntries(
    NOTIFICATION_TYPES.map((type) => {
      const policy = policyOf(settings, type);
      return [
        type,
        {
          site: saved[type]?.site ?? true,
          email: policy === "never" ? null : (saved[type]?.email ?? policy === "on"),
        },
      ];
    }),
  );
}

// Whose phones show notifications, and have been heard from lately: an app taken off a phone can't
// say so (design §6.8).
async function onPhones(trx: Transaction<DB>, userIds: number[]) {
  const rows = await trx
    .selectFrom("sessions")
    .select("user_id")
    .distinct()
    .where("user_id", "in", userIds)
    .where("notifies", "=", true)
    .where("last_seen_at", ">", sql<Date>`now() - interval '3 days'`)
    .execute();
  return new Set(rows.map((r) => r.user_id));
}

type Told = Omit<Insertable<Notifications>, "type" | "group_key">;

// Everyone told of anything is told here, in the transaction that caused it: on the site and by
// email, as each person set the type. Not those who left the groups, nor the owner, who has no QQ
// and is in no group. `mails` writes the emails to the people it is given, by their IDs; types told
// on the site only have none.
async function tell(
  trx: Transaction<DB>,
  type: NotificationType,
  told: Told[],
  mails?: (to: Map<number, Person>) => Promise<QueuedMail[]>,
) {
  if (told.length === 0) return;
  const people = await trx
    .selectFrom("users")
    .select(["id", "qq", ...(await switches(type))])
    .where(
      "id",
      "in",
      told.map((t) => t.user_id),
    )
    .where("member_status", "=", "member")
    .where("qq", "is not", null)
    .$narrowType<{ qq: NotNull }>()
    .execute();
  const site = new Set(people.filter((p) => p.site).map((p) => p.id));
  const onSite = told.filter((t) => site.has(t.user_id));
  // Someone told of two things at once, such as two badges, gets two emails that can't be told
  // apart here, so neither waits for a phone.
  const written = new Map<number, { id: number; count: number } | undefined>();
  if (onSite.length > 0) {
    const { merged } = NOTIFICATIONS[type];
    const rows = await trx
      .insertInto("notifications")
      .values(
        onSite.map((t) => ({
          ...t,
          type,
          group_key: merged ? `${type}:${merged === "thread" ? t.thread_id : t.post_id}` : null,
        })),
      )
      .onConflict((oc) =>
        oc
          .columns(["user_id", "group_key"])
          .where("group_key", "is not", null)
          .where("read_at", "is", null)
          .doUpdateSet({
            count: sql<number>`notifications.count + 1`,
            actor_id: sql<number>`excluded.actor_id`,
            actor_alias: sql<number | null>`excluded.actor_alias`,
            data: sql`excluded.data`,
            created_at: sql<Date>`now()`,
          }),
      )
      .returning(["id", "user_id", "count"])
      .execute();
    for (const { user_id, id, count } of rows) {
      written.set(user_id, written.has(user_id) ? undefined : { id, count });
    }
    await tellUnread(
      trx,
      onSite.map((t) => t.user_id),
    );
  }
  const byEmail = people.filter((p) => p.email);
  if (!mails || byEmail.length === 0) return;
  const phones = await onPhones(
    trx,
    byEmail.map((p) => p.id),
  );
  const to = byEmail.map((p): Person => ({
    ...p,
    waitsFor: phones.has(p.id) ? written.get(p.id) : undefined,
  }));
  await queueMail(trx, await mails(new Map(to.map((p) => [p.id, p]))));
}

// Something in a thread, told to those of `userIds` who can read its board and haven't muted it;
// nobody hears of their own doing.
async function listeners(
  trx: Transaction<DB>,
  userIds: number[],
  about: { actorId: number; threadId: number },
) {
  const ids = [...new Set(userIds)].filter((id) => id !== about.actorId);
  if (ids.length === 0) return [];
  const rows = await trx
    .selectFrom("users")
    .innerJoin("threads", (join) => join.on("threads.id", "=", about.threadId))
    .innerJoin("boards", "boards.id", "threads.board_id")
    .leftJoin("thread_users", (join) =>
      join
        .onRef("thread_users.user_id", "=", "users.id")
        .onRef("thread_users.thread_id", "=", "threads.id"),
    )
    .select("users.id")
    .where("users.id", "in", ids)
    .where(sql<boolean>`thread_users.notify_level IS DISTINCT FROM 'muted'`)
    .where((eb) =>
      eb.or([eb("users.level", ">=", eb.ref("boards.read_level")), eb("users.role", "in", STAFF)]),
    )
    .execute();
  return rows.map((r) => r.id);
}

async function tellOfFloor(trx: Transaction<DB>, userIds: number[], notice: Notice) {
  const to = await listeners(trx, userIds, notice);
  await tell(
    trx,
    notice.type,
    to.map((user_id) => ({
      user_id,
      actor_id: notice.actorId,
      actor_alias: notice.actorAlias,
      thread_id: notice.threadId,
      post_id: notice.postId,
      data: notice.data,
    })),
    (people) => floorReminders(trx, [...people.values()], notice),
  );
}

// A change suggested for someone's thread (new), what became of a suggestion (accepted or
// rejected), or a moderator accepting one for someone's thread (applied); design §6.6.
export async function notifySuggestion(
  trx: Transaction<DB>,
  userId: number,
  actorId: number,
  threadId: number,
  kind: "new" | "accepted" | "rejected" | "applied",
) {
  const to = await listeners(trx, [userId], { actorId, threadId });
  await tell(
    trx,
    "suggestion",
    to.map((user_id) => ({ user_id, actor_id: actorId, thread_id: threadId, data: { kind } })),
  );
}

// Going up a level, automatically or from an admin (design §6.6); going down is not told, nor
// the owner, who has no QQ.
export async function notifyLevel(
  trx: Transaction<DB>,
  userId: number,
  level: number,
  standing: Standing,
) {
  await tell(trx, "level", [{ user_id: userId, data: { level: String(level) } }], (to) =>
    Promise.all([...to.values()].map((person) => levelReminder(person, level, standing))),
  );
}

// A lottery drawn or called off (design §8.13): each entrant hears how it went for them, its author
// that it was drawn.
export async function notifyLottery(
  trx: Transaction<DB>,
  thread: { id: number; title: string },
  results: LotteryResult[],
) {
  await tell(
    trx,
    "lottery",
    results.map((r) => ({
      user_id: r.userId,
      thread_id: thread.id,
      data: { result: r.result, ...(r.result === "won" && { prize: r.prize }) },
    })),
    (to) => lotteryReminders(trx, thread, results, to),
  );
}

// Badges earned (design §8.8), several people at once when a check finds them. One earned for a
// floor points there.
export async function notifyBadges(
  trx: Transaction<DB>,
  badge: { id: number; name: string; description: string; tier: Tier },
  granted: { user_id: number; post_id: number | null }[],
) {
  const postIds = granted.flatMap((g) => (g.post_id === null ? [] : [g.post_id]));
  const threadOf = new Map(
    postIds.length === 0
      ? []
      : (
          await trx
            .selectFrom("posts")
            .select(["id", "thread_id"])
            .where("id", "in", postIds)
            .execute()
        ).map((p) => [p.id, p.thread_id]),
  );
  await tell(
    trx,
    "badge",
    granted.map((g) => ({
      user_id: g.user_id,
      thread_id: g.post_id === null ? null : threadOf.get(g.post_id),
      post_id: g.post_id,
      data: { badge_id: String(badge.id), name: badge.name },
    })),
    (to) =>
      badgeReminders(
        trx,
        badge,
        granted.flatMap((g) => {
          const person = to.get(g.user_id);
          return person ? [{ person, post_id: g.post_id }] : [];
        }),
      ),
  );
}

// A sponsorship registered, told to the payee, or confirmed or turned down, told to whoever paid
// (design §8.21); not to whoever did it themselves.
export async function notifySponsorship(
  trx: Transaction<DB>,
  userId: number,
  doneBy: number,
  sponsored: Sponsored,
) {
  if (userId === doneBy) return;
  const { action, sponsorship } = sponsored;
  await tell(
    trx,
    "sponsor",
    [
      {
        user_id: userId,
        // The payee sees who paid; whoever paid hears it from nobody in particular.
        actor_id: action === "pending" ? sponsorship.user_id : null,
        data: {
          action,
          amount: String(sponsorship.amount),
          ...(action === "rejected" &&
            sponsorship.reason !== null && { reason: sponsorship.reason }),
        },
      },
    ],
    (to) => Promise.all([...to.values()].map((person) => sponsorReminder(trx, person, sponsored))),
  );
}

// A new floor: the author of the floor it replies to, then those @-ed in it, then the thread's
// author when it names no floor, then those watching the thread. Each person hears of it once, by
// the first of these that applies.
export async function notifyPost(
  trx: Transaction<DB>,
  post: {
    id: number;
    threadId: number;
    authorId: number;
    authorAlias: number | null;
    mentions: number[];
  },
  // Whose floor it replies to, or null for the thread.
  repliedTo: number | null,
  threadAuthorId: number,
) {
  const notice = {
    actorId: post.authorId,
    actorAlias: post.authorAlias,
    threadId: post.threadId,
    postId: post.id,
  };
  const told = new Set<number>();
  async function tellFirst(ids: number[], type: Notice["type"]) {
    const fresh = ids.filter((id) => !told.has(id));
    await tellOfFloor(trx, fresh, { ...notice, type });
    for (const id of fresh) told.add(id);
  }
  if (repliedTo !== null) await tellFirst([repliedTo], "reply");
  await tellFirst(post.mentions, "mention");
  if (repliedTo === null) await tellFirst([threadAuthorId], "thread_reply");
  const watchers = await trx
    .selectFrom("thread_users")
    .select("user_id")
    .where("thread_id", "=", post.threadId)
    .where("notify_level", "=", "watching")
    .execute();
  await tellFirst(
    watchers.map((w) => w.user_id),
    "watching",
  );
}

// A new thread: those @-ed in its opening post, then the author's followers, unless the author
// is anonymous.
export async function notifyThread(
  trx: Transaction<DB>,
  thread: {
    id: number;
    postId: number;
    authorId: number;
    authorAlias: number | null;
    mentions: number[];
  },
) {
  const notice = {
    actorId: thread.authorId,
    actorAlias: thread.authorAlias,
    threadId: thread.id,
    postId: thread.postId,
  };
  await tellOfFloor(trx, thread.mentions, { ...notice, type: "mention" });
  if (thread.authorAlias !== null) return;
  const followers = await trx
    .selectFrom("user_follows")
    .select("follower_id")
    .where("followee_id", "=", thread.authorId)
    .execute();
  const mentioned = new Set(thread.mentions);
  await tellOfFloor(
    trx,
    followers.map((f) => f.follower_id).filter((id) => !mentioned.has(id)),
    { ...notice, type: "following" },
  );
}

// Something happened to a floor: liked, boosted, accepted as the answer. Its author hears of it;
// likes and boosts merge with others on that floor. `actorAlias` is the actor's number when they
// did it anonymously.
export async function notifyOnPost(
  trx: Transaction<DB>,
  type: "like" | "boost" | "solved" | "moderation",
  post: { id: number; thread_id: number; author_id: number },
  actorId: number,
  actorAlias: number | null,
  data: Record<string, string>,
) {
  await tellOfFloor(trx, [post.author_id], {
    type,
    actorId,
    actorAlias,
    threadId: post.thread_id,
    postId: post.id,
    data,
  });
}
