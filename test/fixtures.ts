import { type RawBuilder, sql, type Transaction } from "kysely";
import { expect, vi } from "vitest";
import type { DB } from "../db/types.ts";
import { wrongCounts } from "../scripts/check-counts.ts";
import { app } from "../server/app.ts";
import { issueLoginLink } from "../server/modules/auth/service.ts";
import { db } from "../server/platform/db.ts";
import { env } from "../server/platform/env.ts";

let lastQq = 10000;

export function nextQq() {
  return ++lastQq;
}

// L1 unless said otherwise: L0's daily limits only matter to tests about levels.
export async function createUser(role: "user" | "moderator" | "admin" = "user", level = 1) {
  const qq = nextQq();
  const { id } = await db
    .insertInto("users")
    .values({ qq, display_name: "鼠鼠", role, level })
    .returning("id")
    .executeTakeFirstOrThrow();
  return { id, qq };
}

// The one site owner, made once and shared by the tests that set the system up.
export async function ownerSession() {
  const { id } = await db
    .insertInto("users")
    .values({ qq: null, display_name: "站长", role: "owner", role_locked: true })
    .onConflict((oc) =>
      oc.column("role").where("role", "=", "owner").doUpdateSet({ role: "owner" }),
    )
    .returning("id")
    .executeTakeFirstOrThrow();
  return as(await login(id));
}

export function sessionCookie(res: Response) {
  return res.headers
    .getSetCookie()
    .find((c) => c.startsWith("session="))
    ?.split(";")[0];
}

// Without a browser's name a request counts as an Agent's (design §10.2).
export const BROWSER = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/158.0.0.0 Safari/537.36";

// Browsers send Origin with every POST and DELETE; the CSRF check relies on it.
export function as(cookie: string) {
  return { headers: { cookie, origin: env.PUBLIC_URL, "user-agent": BROWSER } };
}

// `browser`: what else it says of itself.
export async function login(userId: number, browser: Record<string, string> = {}) {
  const token = await issueLoginLink(userId);
  const res = await app.request("/api/v1/auth/link", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: env.PUBLIC_URL,
      "user-agent": BROWSER,
      ...browser,
    },
    body: JSON.stringify({ token }),
  });
  const cookie = sessionCookie(res);
  if (!cookie) throw new Error(`login failed: ${res.status}`);
  return cookie;
}

// An SSE response read a chunk at a time, as text.
export async function readStream(path: string, headers: Record<string, string>) {
  const res = await app.request(path, { headers });
  const reader = res.body?.getReader();
  if (!reader) throw new Error(`no stream: ${res.status}`);
  const decoder = new TextDecoder();
  return {
    next: async () => decoder.decode((await reader.read()).value),
    close: () => reader.cancel(),
  };
}

// For afterAll where content is posted, reviewed, merged and taken away: every count kept with it
// is still what a recount gives.
export async function countsKept() {
  expect(await wrongCounts()).toEqual({});
}

async function waiting(count: number) {
  await vi.waitFor(async () => {
    const { rows } = await sql<{ n: number }>`SELECT count(*)::integer AS n FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'`.execute(db);
    expect(rows[0].n).toBe(count);
  });
}

// `first` and then `second` both get to the row `lock` takes while it is held, and go on in that
// order. `meanwhile` runs once both wait.
export async function inTurn<T>(
  lock: RawBuilder<unknown>,
  first: () => Promise<unknown>,
  second: () => Promise<T>,
  meanwhile?: (trx: Transaction<DB>) => Promise<unknown>,
) {
  const started = await db.transaction().execute(async (trx) => {
    await lock.execute(trx);
    const one = first();
    await waiting(1);
    const two = second();
    await waiting(2);
    await meanwhile?.(trx);
    return { one, two };
  });
  await started.one;
  return started.two;
}
