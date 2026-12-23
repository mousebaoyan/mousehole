import { EventEmitter } from "node:events";
import { sql, type Kysely } from "kysely";
import type { DB } from "../../../db/types.ts";
import { db } from "../../platform/db.ts";

// Live unread counts: a NOTIFY names whose changed, so each of their open pages can update.

export const NOTIFICATIONS_CHANNEL = "mousehole_notifications";
// A NOTIFY payload is at most 8000 bytes.
const IDS_PER_NOTIFY = 500;

export async function tellUnread(executor: Kysely<DB>, userIds: number[]) {
  for (let i = 0; i < userIds.length; i += IDS_PER_NOTIFY) {
    const ids = userIds.slice(i, i + IDS_PER_NOTIFY).join(",");
    await sql`SELECT pg_notify(${NOTIFICATIONS_CHANNEL}, ${ids})`.execute(executor);
  }
}

// News on one of our other sites, told the same way: which site, then whom it is for.
export const SITES_CHANNEL = "mousehole_sites";

export async function tellSiteNews(site: string, userIds: number[]) {
  for (let i = 0; i < userIds.length; i += IDS_PER_NOTIFY) {
    const payload = `${site} ${userIds.slice(i, i + IDS_PER_NOTIFY).join(",")}`;
    await sql`SELECT pg_notify(${SITES_CHANNEL}, ${payload})`.execute(db);
  }
}

const news = new EventEmitter();
news.setMaxListeners(0);

// What was missed while the LISTEN connection was down, the apps find when they next ask the site.
export function siteNewsArrived(payload: string | null) {
  if (payload === null) return;
  const [site, ids] = payload.split(" ");
  for (const id of ids.split(",")) news.emit(id, site);
}

export function onSiteNews(userId: number, listener: (site: string) => void) {
  news.on(String(userId), listener);
  return () => news.off(String(userId), listener);
}

const changes = new EventEmitter();
changes.setMaxListeners(0);

const ANYONE = "anyone";

// For the LISTEN connection: whose unread notifications changed, comma-separated; null after
// connecting again, when it may be anyone's.
export function unreadChanged(payload: string | null) {
  if (payload === null) changes.emit(ANYONE);
  else for (const id of payload.split(",")) changes.emit(id);
}

export function onUnreadChange(userId: number, listener: () => void) {
  changes.on(String(userId), listener);
  changes.on(ANYONE, listener);
  return () => {
    changes.off(String(userId), listener);
    changes.off(ANYONE, listener);
  };
}
