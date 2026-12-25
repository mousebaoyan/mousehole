import { RouterContextProvider } from "react-router";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import type { SecureHeadersVariables } from "hono/secure-headers";
import { createHonoServer } from "react-router-hono-server/node";
import { routes } from "virtual:react-router/server-build";
import { apiContext, createApi } from "../app/api.server.ts";
import { nonceContext } from "../app/nonce.ts";
import { agentApp } from "./agent/routes.ts";
import { app } from "./app.ts";
import { clearUnusedAgentApps } from "./modules/auth/oauth.ts";
import { clearExpiredLogins } from "./modules/auth/service.ts";
import { checkBadges, syncBadges } from "./modules/badges/service.ts";
import { settleCoins } from "./modules/coins/service.ts";
import { clearOldDrafts } from "./modules/drafts/service.ts";
import { clearOldEvents, EVENTS_CHANNEL, eventsArrived } from "./modules/events/service.ts";
import { clearOldNotifications } from "./modules/notifications/inbox.ts";
import {
  NOTIFICATIONS_CHANNEL,
  siteNewsArrived,
  SITES_CHANNEL,
  unreadChanged,
} from "./modules/notifications/live.ts";
import { promoteActive, recheckL4 } from "./modules/levels/service.ts";
import { clearOldSearchTerms, indexMissingPosts } from "./modules/search/service.ts";
import { clearOldAccess, flushAccess, logAccess } from "./modules/risk/log.ts";
import { watchReaders } from "./modules/risk/service.ts";
import { countVisits } from "./modules/stats/routes.ts";
import { clearOldStats, flushVisits, summarizeDays } from "./modules/stats/recording.ts";
import { startBounties } from "./modules/threads/bounties.ts";
import { drawDue } from "./modules/threads/lotteries.ts";
import { countFrequent } from "./modules/threads/frequent.ts";
import { rerenderPosts } from "./modules/threads/posting.ts";
import { flushViews, recordView } from "./modules/threads/reading.ts";
import { clearUnusedUploads } from "./modules/uploads/service.ts";
import { clearOldDays, recountPeopleReached } from "./modules/users/activity.ts";
import { refreshAvatars } from "./modules/users/avatars.ts";
import { sendWeeklyLetters } from "./modules/weekly/service.ts";
import { compressResponses } from "./platform/compress.ts";
import { clientIp, type AppEnv } from "./platform/http.ts";
import { guestPages } from "./platform/page-cache.ts";
import { atPublicOrigin } from "./platform/public-origin.ts";
import { securityHeaders } from "./platform/security-headers.ts";
import { listen } from "./platform/db.ts";
import { log } from "./platform/log.ts";
import { clearIdempotencyKeys } from "./platform/idempotency.ts";
import { clearOldMail, MAIL_CHANNEL, sendQueued } from "./platform/mail.ts";
import { migrate } from "./platform/migrate.ts";
import { every, runDaily } from "./platform/schedule.ts";

await migrate();
await syncBadges();
listen({
  [EVENTS_CHANNEL]: eventsArrived,
  [NOTIFICATIONS_CHANNEL]: unreadChanged,
  [SITES_CHANNEL]: siteNewsArrived,
  [MAIL_CHANNEL]: () => void sendQueued(),
});
indexMissingPosts().catch((error: unknown) => log("error", "Indexing posts failed", { error }));
rerenderPosts().catch((error: unknown) => log("error", "Rendering posts again failed", { error }));
countFrequent().catch((error: unknown) =>
  log("error", "Counting frequent questions failed", { error }),
);
every(60_000, "Writing view counts", flushViews);
every(60_000, "Writing visits and bytes sent", flushVisits);
every(15_000, "Watching how people read", watchReaders);
every(60_000, "Drawing lotteries", drawDue);
every(60_000, "Sending queued mail", sendQueued);
every(60_000, "Refreshing avatars", refreshAvatars);
every(5 * 60_000, "Checking badges", checkBadges);
every(3600_000, "Raising levels", promoteActive);
every(3600_000, "Counting people reached", recountPeopleReached);
every(3600_000, "Sending weekly letters", () => sendWeeklyLetters());
every(3600_000, "Starting bounties", startBounties);
every(3600_000, "Settling coins", settleCoins);
every(3600_000, "Summarizing the day's stats", summarizeDays);
every(3600_000, "Counting frequent questions", countFrequent);
every(10 * 60_000, "Daily jobs", () =>
  runDaily({
    unused_uploads: clearUnusedUploads,
    expired_logins: clearExpiredLogins,
    unused_agent_apps: clearUnusedAgentApps,
    idempotency_keys: clearIdempotencyKeys,
    old_notifications: clearOldNotifications,
    old_events: clearOldEvents,
    old_drafts: clearOldDrafts,
    recheck_l4: recheckL4,
    old_days: clearOldDays,
    old_stats: clearOldStats,
    old_access: clearOldAccess,
    old_mail: clearOldMail,
    old_search_terms: clearOldSearchTerms,
  }),
);

// A thread served from the guest page cache skips the loader that counts its view.
function countCachedView(c: Context) {
  const thread = /^\/t\/(\d+)/.exec(c.req.path)?.[1];
  const ip = clientIp(c);
  if (thread !== undefined && ip !== null) recordView(Number(thread), ip);
}

// The emoji data's path carries its version, so browsers may keep it; public files otherwise
// get an hour. Not an error, though: a file missing from one release may come with the next.
const cacheForAYear = createMiddleware(async (c, next) => {
  await next();
  if (c.res.ok) c.res.headers.set("cache-control", "public, max-age=31536000, immutable");
});

// Docker stops the container with SIGTERM; the counts not yet written go out first.
process.once("SIGTERM", () => {
  void Promise.allSettled([flushViews(), flushVisits(), flushAccess()]).finally(() =>
    process.exit(0),
  );
});

// Routes without a page are what the pages' fetchers load, whose data isn't a page opened. The
// build's types give every route a page, hence `in`.
const fetched = new Set(
  Object.values(routes).flatMap((route) =>
    route && !("default" in route.module) ? [route.id] : [],
  ),
);

// The app's middleware runs for pages too, so they know their visitor.
export default await createHonoServer<{ Variables: SecureHeadersVariables & AppEnv["Variables"] }>({
  defaultLogger: false,
  listeningListener: ({ port }) => log("info", "Listening", { port }),
  // Before the static files, so they are counted and get the headers too. The guest page cache
  // keeps pages with their headers, and its pages are counted all the same.
  beforeAll(server) {
    server.use(countVisits(fetched));
    server.use(logAccess);
    server.use(guestPages(server, countCachedView));
    server.use(securityHeaders);
    server.use("/emojibase/*", cacheForAYear);
  },
  // Built files have Brotli and gzip copies beside them; see scripts/compress-assets.ts.
  serveStaticOptions: {
    clientAssets: { precompressed: true },
    publicAssets: { precompressed: true },
  },
  configure(server) {
    server.use(compressResponses);
    server.route("/", agentApp);
    server.route("/", app);
    // Only the pages, which React Router serves after these routes.
    server.use(atPublicOrigin);
  },
  getLoadContext(c) {
    const context = new RouterContextProvider();
    context.set(
      apiContext,
      createApi(c.req.raw, {
        viewer: c.var.viewer,
        sessionId: c.var.sessionId,
        token: c.var.token,
      }),
    );
    context.set(nonceContext, c.get("secureHeadersNonce"));
    return context;
  },
});
