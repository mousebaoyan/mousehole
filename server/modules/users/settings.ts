import { type Kysely, sql, type Transaction } from "kysely";
import type { DB } from "../../../db/types.ts";
import type { Actor, UserRef } from "../../platform/access.ts";
import { db } from "../../platform/db.ts";
import { AppError, forbidden } from "../../platform/errors.ts";
import { renderMarkdown } from "../../platform/markdown.ts";
import { getSettings as getSiteSettings } from "../../platform/settings.ts";
import { recordAudit } from "../audit/service.ts";
import { spendCoins } from "../coins/service.ts";
import { removeBackground } from "./backgrounds.ts";
import {
  BACKGROUND_PRESETS,
  type BackgroundPreset,
  type Clearable,
  type Frame,
  FRAME_LOOKS,
  FRAMES,
  type Look,
  movingLook,
  type Theme,
  unlockedFrames,
} from "./customization.ts";
import { findUserId, userNotFound } from "./service.ts";
import { isPublic } from "../threads/visibility.ts";
import { type Tier, reaches } from "../../platform/site.ts";

// One's own settings: see design §6.1 and §9.

// What someone's badges open of the frames.
async function badgeUnlocks(executor: Kysely<DB>, userId: number) {
  return executor
    .selectFrom("user_badges")
    .innerJoin("badges", "badges.id", "user_badges.badge_id")
    .select(["badges.slug", "badges.tier", "badges.frame"])
    .distinct()
    .where("user_badges.user_id", "=", userId)
    .execute();
}

export const MAX_BIO = 60;

export async function getSettings(userId: number) {
  const settings = await db
    .selectFrom("users")
    .select([
      "custom_name",
      "custom_bio",
      "qq_bio",
      "avatar_custom",
      "allow_proxy",
      "hide_from_guests",
      "relations_public",
      "title_badge_id",
      "shown_badge_ids",
      "frame",
      "theme",
      "background",
      "background_version",
      "background_opacity",
      "level",
      "role",
      sql<{ emoji: string; text: string; until: number | null } | null>`CASE
        WHEN status_text IS NOT NULL AND (status_until IS NULL OR status_until > now())
        THEN json_build_object('emoji', status_emoji, 'text', status_text,
          'until', extract(epoch FROM status_until)::integer) END`.as("user_status"),
      // The ones still shown: deleted and hidden threads drop out when the list is next saved.
      sql<{ id: number; title: string }[]>`(SELECT coalesce(json_agg(json_build_object(
          'id', t.id, 'title', t.title) ORDER BY array_position(users.pins, t.id)), '[]')
        FROM threads t
        WHERE t.id = ANY(users.pins) AND ${isPublic("t")})`.as("pins"),
      "showcase",
      "weekly_email",
      sql<
        { id: number; name: string; tier: Tier }[]
      >`(SELECT coalesce(json_agg(b ORDER BY b.tier DESC, b.name), '[]')
        FROM (SELECT DISTINCT badges.id, badges.name, badges.tier FROM user_badges
          JOIN badges ON badges.id = user_badges.badge_id
          WHERE user_badges.user_id = users.id AND badges.tier IN ('gold', 'silver')) b)`.as(
        "title_badges",
      ),
      sql<{ id: number; name: string; tier: Tier }[]>`(SELECT coalesce(json_agg(b
          ORDER BY array_position('{gold,silver,bronze}'::text[], b.tier), b.name), '[]')
        FROM (SELECT DISTINCT badges.id, badges.name, badges.tier FROM user_badges
          JOIN badges ON badges.id = user_badges.badge_id
          WHERE user_badges.user_id = users.id) b)`.as("badges"),
      "notify_email",
      sql<Record<string, { site?: boolean; email?: boolean }>>`notify_prefs`.as("notify_prefs"),
    ])
    .where("id", "=", userId)
    .executeTakeFirstOrThrow();
  const looks = await db
    .selectFrom("user_looks")
    .select(["kind", "key"])
    .where("user_id", "=", userId)
    .execute();
  return { ...settings, badge_unlocks: await badgeUnlocks(db, userId), looks };
}

// Buying a look's moving version (design §8.16); wearing it is saving settings, as ever. Their own
// picture's lets animated pictures through.
export async function buyLook(actor: Actor, look: Look) {
  const moving = movingLook(look);
  if (!moving) throw new AppError(400, "invalid_request", "该款式无动态版");
  await db.transaction().execute(async (trx) => {
    const user = await trx
      .selectFrom("users")
      .select(["level", "role"])
      .where("id", "=", actor.userId)
      .executeTakeFirstOrThrow();
    if (!reaches(user, moving.level)) {
      throw new AppError(403, "cosmetic_locked", `L${moving.level} 起才能兑换该款式`);
    }
    const fresh = await trx
      .insertInto("user_looks")
      .values({ user_id: actor.userId, ...look })
      .onConflict((oc) => oc.doNothing())
      .returning("key")
      .executeTakeFirst();
    if (!fresh) throw new AppError(409, "look_owned", "已兑换过该款式");
    await spendCoins(trx, actor.userId, moving.price, {
      reason: "look",
      look_kind: look.kind,
      look_key: look.key,
    });
  });
}

// Only what is given changes, down to each notification switch: one never set follows the
// owner's default.
export async function updateSettings(
  actor: Actor,
  change: {
    custom_bio?: string | null;
    allow_proxy?: boolean;
    hide_from_guests?: boolean;
    relations_public?: boolean;
    title_badge_id?: number | null;
    shown_badge_ids?: number[] | null;
    theme?: Theme | null;
    background?: BackgroundPreset | null;
    background_opacity?: number;
    frame?: Frame | null;
    user_status?: { emoji: string; text: string; until: number | null } | null;
    pins?: number[];
    showcase?: string | null;
    weekly_email?: boolean;
    notify_email?: boolean;
    notify_prefs?: Record<string, { site?: boolean; email?: boolean }>;
  },
) {
  const { notify_prefs, user_status, ...rest } = change;
  if (Object.keys(change).length === 0) return;
  if (change.allow_proxy === false && !(await getSiteSettings()).site.proxy_optional) {
    throw forbidden("暂不支持关闭群聊收录");
  }
  const was = await db.transaction().execute(async (trx) => {
    const background =
      change.background === undefined
        ? undefined
        : await assertBackground(trx, actor.userId, change.background);
    if (change.title_badge_id != null)
      await assertTitleBadge(trx, actor.userId, change.title_badge_id);
    if (change.shown_badge_ids) await assertOwnBadges(trx, actor.userId, change.shown_badge_ids);
    if (change.pins) await assertPinnable(trx, actor.userId, change.pins);
    if (change.frame !== undefined) await assertFrame(trx, actor.userId, change.frame);
    await trx
      .updateTable("users")
      .set({
        ...rest,
        ...(user_status !== undefined && statusColumns(user_status)),
        ...(notify_prefs && {
          notify_prefs: sql`notify_prefs || coalesce((
            SELECT jsonb_object_agg(key, coalesce(notify_prefs -> key, '{}') || value)
            FROM jsonb_each(${JSON.stringify(notify_prefs)}::jsonb)), '{}')`,
        }),
      })
      .where("id", "=", actor.userId)
      .execute();
    await recordAudit(trx, actor, { action: "user.settings", data: change });
    return { background };
  });
  // Their own picture's files go once another background takes its place.
  if (was.background === "custom") await removeBackground(actor.userId);
}

// A preset is taken once unlocked; the one already worn needs nothing, even after a level is lost
// (design §8.16). Returns the background before.
async function assertBackground(
  trx: Transaction<DB>,
  userId: number,
  next: BackgroundPreset | null,
) {
  const user = await trx
    .selectFrom("users")
    .select(["background", "level", "role"])
    .where("id", "=", userId)
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow();
  if (next !== null && next !== user.background && !reaches(user, BACKGROUND_PRESETS[next].level)) {
    throw new AppError(403, "cosmetic_locked", "尚未解锁此背景");
  }
  return user.background;
}

// As with backgrounds: the frame already worn needs nothing.
async function assertFrame(trx: Transaction<DB>, userId: number, next: Frame | null) {
  const user = await trx
    .selectFrom("users")
    .select(["frame", "level", "role"])
    .where("id", "=", userId)
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow();
  if (next === null || next === user.frame) return;
  if (!unlockedFrames(user, await badgeUnlocks(trx, userId)).includes(next)) {
    throw new AppError(403, "cosmetic_locked", "尚未解锁此头像框");
  }
}

// Only a gold or silver badge of one's own makes a title (design §8.8).
async function assertTitleBadge(trx: Transaction<DB>, userId: number, badgeId: number) {
  const own = await trx
    .selectFrom("user_badges")
    .innerJoin("badges", "badges.id", "user_badges.badge_id")
    .select("badges.id")
    .where("user_badges.user_id", "=", userId)
    .where("user_badges.badge_id", "=", badgeId)
    .where("badges.tier", "in", ["gold", "silver"])
    .executeTakeFirst();
  if (!own) throw new AppError(400, "badge_not_title", "只能选择自己获得的金徽章或银徽章作为头衔");
}

async function assertOwnBadges(trx: Transaction<DB>, userId: number, badgeIds: number[]) {
  const { owned } = await trx
    .selectFrom("user_badges")
    .select(sql<number>`count(DISTINCT badge_id)::integer`.as("owned"))
    .where("user_id", "=", userId)
    .where("badge_id", "=", sql<number>`any(${badgeIds}::integer[])`)
    .executeTakeFirstOrThrow();
  if (owned !== badgeIds.length) {
    throw new AppError(400, "badge_not_owned", "只能展示自己获得的徽章");
  }
}

// Only one's own threads, as everyone sees them, make their page (design §8.16).
async function assertPinnable(trx: Transaction<DB>, userId: number, threadIds: number[]) {
  const { pinnable } = await trx
    .selectFrom("threads")
    .select(sql<number>`count(*)::integer`.as("pinnable"))
    .where("id", "=", sql<number>`any(${threadIds}::integer[])`)
    .where("author_id", "=", userId)
    .where("author_anonymous", "=", false)
    .where(isPublic("threads"))
    .executeTakeFirstOrThrow();
  if (pinnable !== threadIds.length) {
    throw new AppError(400, "thread_not_pinnable", "代表作只能选择自己公开发布的帖子");
  }
}

function statusColumns(status: { emoji: string; text: string; until: number | null } | null) {
  return {
    status_emoji: status && status.emoji,
    status_text: status && status.text,
    status_until: status?.until ? new Date(status.until * 1000) : null,
  };
}

export async function clearCustomization(
  actor: Actor,
  ref: UserRef,
  item: Clearable,
  reason: string,
) {
  const userId = await findUserId(ref);
  await db.transaction().execute(async (trx) => {
    await trx
      .updateTable("users")
      .set(
        item === "background"
          ? { background: null }
          : item === "status"
            ? statusColumns(null)
            : { showcase: null },
      )
      .where("id", "=", userId)
      .execute();
    await recordAudit(trx, actor, {
      action: "user.clear",
      target_type: "user",
      target_id: userId,
      data: { item, reason },
    });
  });
  if (item === "background") await removeBackground(userId);
}

// Their showcase for their page, and which threads they pinned there; see design §8.16.
// Images in it show as links: it is about them, and keeps the page light.
export async function getShowcase(ref: UserRef) {
  const { showcase, ...rest } = await db
    .selectFrom("users")
    .select(["id", "showcase", "pins"])
    .where((eb) => ("id" in ref ? eb("id", "=", ref.id) : eb("qq", "=", ref.qq)))
    .executeTakeFirstOrThrow(userNotFound);
  const html = showcase && (await renderMarkdown(showcase, async () => new Map())).html;
  return { ...rest, html };
}

// A badge taken back is no longer worn as their title, nor shown on their card; a frame it alone
// opened comes off too. Frames opened by levels stay, as they do when a level is lost.
export async function dropRevokedBadge(trx: Transaction<DB>, userId: number, badgeId: number) {
  const user = await trx
    .updateTable("users")
    .set({
      title_badge_id: sql`nullif(title_badge_id, ${badgeId})`,
      shown_badge_ids: sql`array_remove(shown_badge_ids, ${badgeId})`,
    })
    .where("id", "=", userId)
    .returning(["frame", "level", "role"])
    .executeTakeFirstOrThrow();
  const frame = FRAMES.find((f) => f === user.frame);
  if (
    frame !== undefined &&
    !("level" in FRAME_LOOKS[frame].unlock) &&
    !unlockedFrames(user, await badgeUnlocks(trx, userId)).includes(frame)
  ) {
    await trx.updateTable("users").set({ frame: null }).where("id", "=", userId).execute();
  }
}

// The QQ signature, which the bot looks up when someone first logs in. Shown until they write
// their own; longer ones are cut to fit, by characters as people see them so an emoji stays
// whole.
export async function setQqBio(actor: Actor, userId: number, bio: string) {
  const characters = Array.from(new Intl.Segmenter().segment(bio), (s) => s.segment);
  const qq_bio = characters.slice(0, MAX_BIO).join("");
  await db.transaction().execute(async (trx) => {
    await trx.updateTable("users").set({ qq_bio }).where("id", "=", userId).execute();
    await recordAudit(trx, actor, {
      action: "user.qq_bio",
      target_type: "user",
      target_id: userId,
      data: { bio: qq_bio },
    });
  });
}
