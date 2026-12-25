import { createHmac, timingSafeEqual } from "node:crypto";
import { createMiddleware } from "hono/factory";
import { GUEST, reachOf } from "../../platform/access.ts";
import { env } from "../../platform/env.ts";
import { type AppEnv, clientIp } from "../../platform/http.ts";
import { tooMany } from "../../platform/rate-limit.ts";

// The bot's links open their thread without logging in (design §8.10): /t/{id}/{pass}, the pass
// being eight letters and digits worked out from the thread and the day with the site's key.
// Nothing is kept of it, and only the site can make one.

const LENGTH = 8;
const DAY_MS = 86_400_000;
// Good for the day it was made and this many after.
const DAYS = 7;
// An older one opens nothing, but isn't a guess either: many may follow old links from one campus's
// address.
const REMEMBERED = 400;

// Wrong ones from an address before it has to wait. The same one again isn't another guess: a whole
// campus may open a link that lost a letter.
const GUESSES = 20;
const GUESSES_MS = 10 * 60_000;
const PRUNE_AT = 1000;
const guessed = new Map<string | null, { passes: Set<string>; until: number }>();

function countGuess(ip: string | null, pass: string) {
  const now = Date.now();
  if (guessed.size > PRUNE_AT) {
    for (const [from, g] of guessed) if (g.until <= now) guessed.delete(from);
  }
  const before = guessed.get(ip);
  if (before && before.until > now) before.passes.add(pass);
  else guessed.set(ip, { passes: new Set([pass]), until: now + GUESSES_MS });
}

function passOf(threadId: number, day: number) {
  const mac = createHmac("sha256", env.APP_SECRET).update(`pass:${threadId}:${day}`).digest();
  const short = mac.readBigUInt64BE() % 36n ** BigInt(LENGTH);
  return short.toString(36).padStart(LENGTH, "0");
}

function today() {
  return Math.floor(Date.now() / DAY_MS);
}

// A thread's address for the bot to send, at a floor of it.
export function passLink(threadId: number, floor = 1) {
  const at = floor > 1 ? `?floor=${floor}` : "";
  return `${env.PUBLIC_URL}/t/${threadId}/${passOf(threadId, today())}${at}`;
}

// The thread a pass opens; null for one that is too old, or wrong, which counts against the address
// it came from.
function threadOpened(threadId: number, pass: string, ip: string | null) {
  const before = guessed.get(ip);
  if (before && before.until > Date.now() && before.passes.size >= GUESSES) {
    throw tooMany(before.until);
  }
  const given = Buffer.from(pass);
  const now = today();
  for (let age = 0; age <= REMEMBERED; age++) {
    if (timingSafeEqual(Buffer.from(passOf(threadId, now - age)), given)) {
      return age <= DAYS ? threadId : null;
    }
  }
  countGuess(ip, `${threadId}.${pass}`);
  return null;
}

// Pages and the app send the pass of the thread on them with every request, as {thread}.{pass}. Only
// guests need one.
export const admitPass = createMiddleware<AppEnv>((c, next) => {
  const { viewer, token } = c.var;
  const guest = reachOf(viewer, token) === GUEST;
  const given = guest && /^(\d{1,9})\.([0-9a-z]{8})$/.exec(c.req.header("x-pass") ?? "");
  c.set("pass", given ? threadOpened(Number(given[1]), given[2], clientIp(c)) : null);
  return next();
});
