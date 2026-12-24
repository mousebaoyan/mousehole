import { createHmac, timingSafeEqual } from "node:crypto";
import { createMiddleware } from "hono/factory";
import { GUEST, reachOf } from "../../platform/access.ts";
import { env } from "../../platform/env.ts";
import { type AppEnv, clientIp } from "../../platform/http.ts";
import { assertWithin, rateLimit } from "../../platform/rate-limit.ts";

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

// Wrong ones from an address before it has to wait.
const GUESSES = 10;
const GUESSES_MS = 10 * 60_000;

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
  const guesser = `pass:${ip}`;
  assertWithin(guesser, GUESSES);
  const given = Buffer.from(pass);
  const now = today();
  for (let age = 0; age <= REMEMBERED; age++) {
    if (timingSafeEqual(Buffer.from(passOf(threadId, now - age)), given)) {
      return age <= DAYS ? threadId : null;
    }
  }
  rateLimit(guesser, GUESSES, GUESSES_MS);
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
