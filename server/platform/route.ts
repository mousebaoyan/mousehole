import { createRoute as defineRoute, type RouteConfig } from "@hono/zod-openapi";
import type { MiddlewareHandler } from "hono";
import type { Scope, Viewer } from "./access.ts";
import {
  type AppEnv,
  type Asking,
  authorize,
  authorizeMember,
  authorizeOwner,
  authorizePosting,
  refuseTokens,
  requireWeb,
} from "./http.ts";

// Whom a route lets in. `who` and `scope`, the one a token needs, are how docs/endpoints.md lists
// it; "web" is for routes no token may call. `admit` runs before anything else of the request is
// looked at.
type Access<M extends MiddlewareHandler = MiddlewareHandler> = {
  who: string;
  scope: Scope | "web" | null;
  admit: M;
};

// Someone let in is signed in, so to the handler `c.var.viewer` is never null.
type SignedIn = { Variables: AppEnv["Variables"] & { viewer: Viewer } };

export function signedIn(
  who: string,
  scope: Scope | "web",
  check: (c: Asking) => Viewer | Promise<Viewer>,
) {
  const admit: MiddlewareHandler<SignedIn> = async (c, next) => {
    await check(c);
    await next();
  };
  return { who, scope, admit };
}

function having(who: string, scope: Scope) {
  return signedIn(who, scope, (c) => authorize(c, scope));
}

const anyone: MiddlewareHandler<AppEnv> = (_c, next) => next();
const anyoneOnWeb: MiddlewareHandler<AppEnv> = (c, next) => {
  refuseTokens(c);
  return next();
};

export const may = {
  guest: { who: "访客", scope: null, admit: anyone },
  // Frozen accounts are let in by the first two.
  profile: having("已登录", "profile"),
  read: having("已登录", "read"),
  member: signedIn("成员", "read", authorizeMember),
  act: having("成员", "act"),
  post: signedIn("没被禁言的成员", "act", (c) => authorizePosting(c)),
  // Only the body says whether the bot is archiving, which it may for people who have left: the
  // handler asks authorizePosting again once it knows.
  archive: signedIn("没被禁言的成员", "act", (c) =>
    authorizePosting(c, c.var.token?.kind === "bot"),
  ),
  moderate: having("版主", "moderate"),
  admin: having("管理员", "admin"),
  owner: signedIn("站长", "web", authorizeOwner),
  onWeb: {
    guest: { who: "访客", scope: "web", admit: anyoneOnWeb } as const,
    read: signedIn("已登录", "web", requireWeb),
    act: signedIn("成员", "web", (c) => {
      requireWeb(c);
      return authorize(c, "act");
    }),
    admin: signedIn("管理员", "web", (c) => {
      requireWeb(c);
      return authorize(c, "admin");
    }),
  },
  // The plugin's; app.ts lets no one else near /bot.
  bot: {
    read: having("bot", "read"),
    moderate: having("bot", "moderate"),
    sync: having("bot", "sync"),
    events: having("bot", "events"),
  },
};

// For a route whose service asks for more than the access does: the author, say.
export function only<A extends Access>(who: string, access: A) {
  return { ...access, who };
}

// A route of the API. It can't be made without saying who may call it.
export function createRoute<
  M extends MiddlewareHandler,
  R extends RouteConfig & { path: `/${string}`; summary: string },
>({ who, scope, admit }: Access<M>, route: R) {
  const through = scope === null ? "" : scope === "web" ? "，只能在网页上" : ` / \`${scope}\``;
  return defineRoute({ ...route, middleware: admit, "x-access": who + through });
}
