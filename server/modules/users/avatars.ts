import type { NotNull } from "kysely";
import { mkdir, readFile, rename, stat, utimes, writeFile } from "node:fs/promises";
import type { Actor } from "../../platform/access.ts";
import { readCapped } from "../../platform/body.ts";
import { db } from "../../platform/db.ts";
import { AppError } from "../../platform/errors.ts";
import { processAvatar } from "../../platform/images.ts";
import { log } from "../../platform/log.ts";
import { fetchOutside, Unreached } from "../../platform/outside.ts";
import { recordAudit } from "../audit/service.ts";
import { MOVING_AVATAR_MAX } from "./customization.ts";

// Avatars: copies of QQ avatars, so pages don't carry links with QQ numbers in them, or
// pictures people uploaded instead. See design §6.1.

export const AVATARS_DIR = "data/avatars";
// Each copy is fetched again once it is this old. The job runs every minute, so new members get
// theirs within one.
const AVATAR_TTL_MS = 23 * 3600_000;
const MAX_AVATAR = 1024 * 1024;

// The version changes with the picture, so the address can be cached for good. None before the
// first copy is made.
export function avatarUrl(id: number, version: number) {
  return version === 0 ? null : `/avatars/${id}.webp?v=${version}`;
}

async function fetchAvatar(qq: number) {
  const res = await fetchOutside(`https://q1.qlogo.cn/g?b=qq&nk=${qq}&s=100`, 10_000);
  if (!res.ok || !res.body) throw new Error(`QQ avatar request answered ${res.status}`);
  const data = await readCapped(res.body, MAX_AVATAR, () => {
    throw new Error("QQ avatar too large");
  });
  return (await processAvatar(data, false)).file;
}

async function modifiedAt(path: string) {
  return stat(path).then(
    (s) => s.mtimeMs,
    (error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
      throw error;
    },
  );
}

// Uploaded or put back by the person, with the audit entry; the daily refresh writes no entry.
async function saveAvatar(id: number, avatar: Buffer, custom: boolean, actor?: Actor) {
  await mkdir(AVATARS_DIR, { recursive: true });
  const path = `${AVATARS_DIR}/${id}.webp`;
  await writeFile(`${path}.tmp`, avatar);
  await rename(`${path}.tmp`, path);
  const avatar_version = await db.transaction().execute(async (trx) => {
    const row = await trx
      .updateTable("users")
      .set((eb) => ({ avatar_version: eb("avatar_version", "+", 1), avatar_custom: custom }))
      .where("id", "=", id)
      .returning("avatar_version")
      .executeTakeFirstOrThrow();
    if (actor) await recordAudit(trx, actor, { action: "user.avatar", data: { custom } });
    return row.avatar_version;
  });
  return avatarUrl(id, avatar_version);
}

// Animated pictures keep moving once their moving version is bought.
export async function uploadAvatar(actor: Actor, picture: Buffer) {
  const bought = await db
    .selectFrom("user_looks")
    .select("key")
    .where("user_id", "=", actor.userId)
    .where("kind", "=", "avatar")
    .executeTakeFirst();
  const { animated, file } = await processAvatar(picture, bought !== undefined);
  if (animated && file.length > MOVING_AVATAR_MAX) {
    throw new AppError(400, "avatar_too_large", "动图压缩后超过 200KB，请更换较小或较短的动图");
  }
  return saveAvatar(actor.userId, file, true, actor);
}

// Back to the QQ avatar, fetched right away so the page shows it.
export async function restoreQqAvatar(actor: Actor) {
  const { qq } = await db
    .selectFrom("users")
    .select("qq")
    .where("id", "=", actor.userId)
    .$narrowType<{ qq: number }>()
    .executeTakeFirstOrThrow();
  const avatar = await fetchAvatar(qq).catch((error: unknown) => {
    throw new AppError(502, "fetch_failed", "QQ 头像获取失败，请稍后重试", { cause: error });
  });
  return saveAvatar(actor.userId, avatar, false, actor);
}

// One at a time: a daily trickle to QQ rather than a burst, members without one yet first. A
// picture that didn't change only has its copy's time renewed; one that couldn't be fetched is
// tried again in the next run, as are all the rest once QQ can't be reached. Uploaded avatars are
// left alone.
export async function refreshAvatars() {
  const users = await db
    .selectFrom("users")
    .select(["id", "qq"])
    .where("avatar_custom", "=", false)
    // The owner has no QQ, so no QQ avatar.
    .where("qq", "is not", null)
    .orderBy((eb) => eb("avatar_version", ">", 0))
    .$narrowType<{ qq: NotNull }>()
    .execute();
  const failed: { id: number; error: unknown }[] = [];
  for (const { id, qq } of users) {
    const path = `${AVATARS_DIR}/${id}.webp`;
    const checked = await modifiedAt(path);
    if (checked !== null && Date.now() - checked < AVATAR_TTL_MS) continue;
    try {
      const avatar = await fetchAvatar(qq);
      if (checked !== null && avatar.equals(await readFile(path))) {
        const now = new Date();
        await utimes(path, now, now);
        continue;
      }
      await saveAvatar(id, avatar, false);
    } catch (error) {
      failed.push({ id, error });
      if (error instanceof Unreached) break;
    }
  }
  if (failed.length > 0) {
    log("warn", "Some avatars could not be refreshed", { count: failed.length, first: failed[0] });
  }
}
