import { Hono } from "hono";
import { csrf } from "hono/csrf";
import { sql } from "kysely";
import { adminRoutes } from "./modules/admin/routes.ts";
import { auditRoutes } from "./modules/audit/routes.ts";
import { authenticate, authRoutes, bearerToken } from "./modules/auth/routes.ts";
import { badgesRoutes } from "./modules/badges/routes.ts";
import { coinsRoutes } from "./modules/coins/routes.ts";
import {
  oauthRoutes,
  serveRegistration,
  serveServerMetadata,
  serveToken,
} from "./modules/auth/oauth-routes.ts";
import { memberTokenRoutes, tokenRoutes } from "./modules/auth/token-routes.ts";
import { boardsRoutes } from "./modules/boards/routes.ts";
import { draftsRoutes } from "./modules/drafts/routes.ts";
import { eventsRoutes } from "./modules/events/routes.ts";
import { levelsRoutes } from "./modules/levels/routes.ts";
import { membersRoutes } from "./modules/members/routes.ts";
import { moderationRoutes } from "./modules/moderation/routes.ts";
import { notificationsRoutes } from "./modules/notifications/routes.ts";
import { qqRoutes } from "./modules/qq/routes.ts";
import { reactionsRoutes } from "./modules/reactions/routes.ts";
import { pace } from "./modules/risk/pace.ts";
import { riskRoutes } from "./modules/risk/routes.ts";
import { searchRoutes } from "./modules/search/routes.ts";
import { serveSponsorCode, sponsorsRoutes } from "./modules/sponsors/routes.ts";
import { serveMailOpen, statsRoutes } from "./modules/stats/routes.ts";
import { summariesRoutes } from "./modules/summaries/routes.ts";
import { answerRoutes } from "./modules/threads/answer-routes.ts";
import { bountyRoutes } from "./modules/threads/bounty-routes.ts";
import { listRoutes } from "./modules/threads/list-routes.ts";
import { mergeRoutes } from "./modules/threads/merge-routes.ts";
import { lotteryRoutes } from "./modules/threads/lottery-routes.ts";
import { pollRoutes } from "./modules/threads/poll-routes.ts";
import { admitPass } from "./modules/threads/passes.ts";
import { postingRoutes } from "./modules/threads/posting-routes.ts";
import { readingRoutes } from "./modules/threads/reading-routes.ts";
import { reviewRoutes } from "./modules/threads/review-routes.ts";
import { serveSitemap, threadsRoutes } from "./modules/threads/routes.ts";
import { suggestionRoutes } from "./modules/threads/suggestion-routes.ts";
import { serveUpload, uploadsRoutes } from "./modules/uploads/routes.ts";
import { customizationRoutes } from "./modules/users/customization-routes.ts";
import { relationRoutes } from "./modules/users/relation-routes.ts";
import { serveAvatar, serveBackground, usersRoutes } from "./modules/users/routes.ts";
import { settingsRoutes } from "./modules/users/settings-routes.ts";
import { weeklyRoutes } from "./modules/weekly/routes.ts";
import { UNWELCOME_CRAWLERS } from "./platform/crawlers.ts";
import { db } from "./platform/db.ts";
import { env } from "./platform/env.ts";
import { AppError } from "./platform/errors.ts";
import { createRouter, handleError, type AppEnv } from "./platform/http.ts";
import { requestBody, storableText } from "./platform/body.ts";
import { idempotency } from "./platform/idempotency.ts";
import { SITE_NAME } from "./platform/site.ts";

const api = createRouter()
  .route("/", authRoutes)
  .route("/", tokenRoutes)
  .route("/", memberTokenRoutes)
  .route("/", oauthRoutes)
  .route("/", usersRoutes)
  .route("/", relationRoutes)
  .route("/", settingsRoutes)
  .route("/", customizationRoutes)
  .route("/", levelsRoutes)
  .route("/", badgesRoutes)
  .route("/", coinsRoutes)
  .route("/", sponsorsRoutes)
  .route("/", membersRoutes)
  .route("/", boardsRoutes)
  // Before threadsRoutes, whose /threads/{id} would take "counts" or "frequent" for an ID.
  .route("/", listRoutes)
  .route("/", threadsRoutes)
  .route("/", postingRoutes)
  .route("/", readingRoutes)
  .route("/", answerRoutes)
  .route("/", reviewRoutes)
  .route("/", pollRoutes)
  .route("/", lotteryRoutes)
  .route("/", suggestionRoutes)
  .route("/", bountyRoutes)
  .route("/", mergeRoutes)
  .route("/", summariesRoutes)
  .route("/", draftsRoutes)
  .route("/", uploadsRoutes)
  .route("/", qqRoutes)
  .route("/", weeklyRoutes)
  .route("/", reactionsRoutes)
  .route("/", notificationsRoutes)
  .route("/", eventsRoutes)
  .route("/", searchRoutes)
  .route("/", moderationRoutes)
  .route("/", riskRoutes)
  .route("/", adminRoutes)
  .route("/", statsRoutes)
  .route("/", auditRoutes);

const DOCUMENT = { openapi: "3.1.0", info: { title: SITE_NAME, version: "1" } };
api.doc31("/openapi.json", DOCUMENT);

// What docs/endpoints.md is written from (scripts/endpoints.ts).
export const describeApi = () => api.getOpenAPI31Document(DOCUMENT);

api.all("*", (c) => c.json({ error: { code: "not_found", message: "接口不存在" } }, 404));

export type ApiType = typeof api;

const checkOrigin = csrf({ origin: env.PUBLIC_URL });

// Crawlers that train AI models or scrape heavily are turned away; the rest may read what guests
// can, but not the pages that are someone's own (design §11.2).
const ROBOTS = `${UNWELCOME_CRAWLERS.map((bot) => `User-agent: ${bot}`).join("\n")}
Disallow: /

User-agent: *
Disallow: /admin
Disallow: /api/
Disallow: /login
Disallow: /logout
Disallow: /my/
Disallow: /drafts
Disallow: /notifications
Disallow: /oauth/
Disallow: /search
Disallow: /settings
Disallow: /t/*/

Sitemap: ${env.PUBLIC_URL}/sitemap.xml
`;

// Mounted into the outer server, so the middleware here also runs for page requests.
export const app = new Hono<AppEnv>()
  // Before the session lookup: images don't need to know who is looking.
  .get("/uploads/:dir{[0-9a-f]{2}}/:file{[0-9a-f]{64}(?:-960)?\\.webp}", serveUpload)
  .get("/avatars/:file{[0-9]+\\.webp}", serveAvatar)
  .get("/backgrounds/:file{[0-9]+-(?:card|profile)\\.webp}", serveBackground)
  .get("/mail/:file{[0-9]+\\.gif}", serveMailOpen)
  .get("/robots.txt", (c) => c.text(ROBOTS, 200, { "cache-control": "public, max-age=86400" }))
  .get("/sitemap.xml", serveSitemap)
  // Apps' servers and Agents post here without an Origin or a session.
  .post("/oauth/token", requestBody, serveToken)
  .post("/oauth/register", requestBody, serveRegistration)
  .get("/.well-known/oauth-authorization-server", serveServerMetadata)
  // A cross-site page can make the browser send our cookie, but not a bearer token. Mail apps
  // post to unsubscribe links without an Origin; the signature in the link is what counts there.
  .use((c, next) =>
    bearerToken(c) || c.req.path === "/unsubscribe" ? next() : checkOrigin(c, next),
  )
  .use(authenticate)
  .use(admitPass)
  .get("/sponsor/:file{(?:wechat|alipay)\\.png}", serveSponsorCode)
  // The plugin's (docs/api.md §4): bot tokens alone, whatever scope a route asks for. Members'
  // Agents and the pages have routes of their own. Turned away before the body is read or an
  // idempotency key taken.
  .use("/api/v1/bot/*", async (c, next) => {
    if (!c.var.viewer) throw new AppError(401, "unauthorized", "请先登录");
    if (c.var.token?.kind !== "bot") {
      throw new AppError(403, "forbidden", "只有 bot 能调用这个接口");
    }
    await next();
  })
  .use("/api/v1/*", requestBody, storableText, idempotency)
  // What gives floors (design §10.2).
  .use("/api/v1/threads/:id/posts", pace)
  .use("/api/v1/posts/:id", pace)
  .use("/api/v1/posts/:id/replies", pace)
  .get("/healthz", async (c) => {
    await sql`select 1`.execute(db);
    return c.text("ok");
  })
  .route("/api/v1", api)
  .onError(handleError);
