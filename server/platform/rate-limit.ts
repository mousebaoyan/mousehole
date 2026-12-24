import { AppError } from "./errors.ts";

// Fixed-window counters in this process, keyed by raw strings such as "email:qq:123456".
// Restarts forget them, which is fine for abuse limits.
const windows = new Map<string, { count: number; resetAt: number }>();
const PRUNE_AT = 10_000;

// Refuses what `key` has already been counted for `limit` times, without counting this one: for
// what only counts when it goes wrong.
export function assertWithin(key: string, limit: number) {
  const window = windows.get(key);
  const left = window ? window.resetAt - Date.now() : 0;
  if (!window || left <= 0 || window.count < limit) return;
  const retryAfter = Math.ceil(left / 1000);
  throw new AppError(429, "rate_limited", `操作过于频繁，请 ${retryAfter} 秒后重试`, {
    retryAfter,
  });
}

export function rateLimit(key: string, limit: number, windowMs: number) {
  assertWithin(key, limit);
  const now = Date.now();
  if (windows.size > PRUNE_AT) {
    for (const [k, w] of windows) if (w.resetAt <= now) windows.delete(k);
  }
  const window = windows.get(key);
  if (window && window.resetAt > now) window.count++;
  else windows.set(key, { count: 1, resetAt: now + windowMs });
}
