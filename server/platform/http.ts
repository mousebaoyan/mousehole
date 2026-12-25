import { OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  assertAgentMayPost,
  assertNotMuted,
  checkOwner,
  checkPermission,
  isMember,
  reachOf,
  type Reader,
  type Actor,
  type Scope,
  type Token,
  type Viewer,
} from "./access.ts";
import { AppError } from "./errors.ts";
import { log } from "./log.ts";
import { describeIssue } from "./validation.ts";

z.config({ ...z.locales.zhCN(), customError: describeIssue });

export type AppEnv = {
  Variables: {
    viewer: Viewer | null;
    sessionId: number | null;
    token: Token | null;
    // The thread a link from the bot opens to whoever has it (threads/passes.ts).
    pass: number | null;
  };
};

export const ErrorSchema = z
  .object({ error: z.object({ code: z.string(), message: z.string() }) })
  .openapi("Error");

export function jsonBody<T extends z.ZodType>(schema: T) {
  return { required: true, content: { "application/json": { schema } } };
}

export function jsonResponse<T extends z.ZodType>(description: string, schema: T) {
  return { description, content: { "application/json": { schema } } };
}

export function errorResponse(description: string) {
  return jsonResponse(description, ErrorSchema);
}

export function pageOf<T extends z.ZodType>(item: T) {
  return z.object({ items: z.array(item), next_cursor: z.string().nullable() });
}

export function createRouter() {
  return new OpenAPIHono<AppEnv>({
    defaultHook(result) {
      if (result.success) return;
      throw new AppError(400, "invalid_request", result.error.issues[0].message);
    },
  });
}

export function handleError(error: Error, c: Context) {
  if (error instanceof AppError) {
    if (error.retryAfter !== undefined) c.header("Retry-After", String(error.retryAfter));
    if (error.status >= 500) log("warn", error.message, { code: error.code, error: error.cause });
    return c.json(
      { ...error.details, error: { code: error.code, message: error.message } },
      error.status,
    );
  }
  // Hono's own: a page of another site posting here, or a body that can't be read.
  if (error instanceof HTTPException) {
    const refused =
      error.status === 403
        ? { code: "forbidden", message: "只能从本站的页面提交" }
        : { code: "invalid_request", message: "请求内容的格式不正确" };
    return c.json({ error: refused }, error.status);
  }
  log("error", "Unhandled error", { error, method: c.req.method, path: c.req.path });
  return c.json({ error: { code: "internal_error", message: "服务器出现错误，请稍后重试" } }, 500);
}

export function unix(date: Date) {
  return Math.floor(date.getTime() / 1000);
}

// Numbers from requests that go into queries, kept within what holds them: PostgreSQL's integer
// for IDs and floors, a date for Unix seconds. Past that the query would fail instead of finding
// nothing. The Param forms read a path or query string.
const INT = { min: -(2 ** 31), max: 2 ** 31 - 1 };
const LAST_SECOND = 8.64e12;
export const Int = z.number().int().min(INT.min).max(INT.max);
export const IntParam = z.coerce.number().int().min(INT.min).max(INT.max);
export const IdParam = z.object({ id: IntParam });
export const UnixSeconds = z.number().int().min(0).max(LAST_SECOND);
export const UnixSecondsParam = z.coerce.number().int().min(0).max(LAST_SECOND);

// What a PATCH changes: any of the fields, but not none.
export function changesTo<S extends z.ZodRawShape>(fields: z.ZodObject<S>) {
  return fields.partial().refine((change) => Object.keys(change).length > 0, "未提供要修改的内容");
}

// Who asks and how: all the functions below need of a request, so any route's context will do.
export type Asking = {
  var: AppEnv["Variables"];
  req: { header(name: string): string | undefined };
};

// The viewer, once they may do what the route needs; see access.ts for the rules.
export function authorize(c: Asking, need: Scope) {
  return checkPermission(c.var.viewer, c.var.token, need);
}

// For what only members are shown; a frozen account reads as a guest does.
export function authorizeMember(c: Asking) {
  const viewer = authorize(c, "read");
  if (!isMember(viewer, c.var.token)) throw new AppError(403, "forbidden", "仅成员可查看");
  return viewer;
}

// For what is shown of someone on their page: members see it, and a frozen account its own.
export function authorizeToSee(c: Asking, userId: number) {
  if (authorize(c, "read").id !== userId) authorizeMember(c);
}

export function authorizeOwner(c: Asking) {
  return checkOwner(c.var.viewer, c.var.token);
}

// For putting words and pictures up, which muted members can't: posts, edits, reactions,
// boosts, uploads. `archived` as for checkPermission: only the bot says something came from a group.
export function authorizePosting(c: Asking, archived = false) {
  if (archived && c.var.token?.kind !== "bot") {
    throw new AppError(403, "forbidden", "只有 bot 收录群聊时能带 source");
  }
  const viewer = checkPermission(c.var.viewer, c.var.token, "act", archived);
  assertNotMuted(viewer);
  assertAgentMayPost(viewer);
  return viewer;
}

// Whether the viewer may also do what needs `need`, by the same rules as authorize: a moderator
// editing someone else's post, say.
export function can(c: Asking, need: Scope) {
  try {
    checkPermission(c.var.viewer, c.var.token, need);
    return true;
  } catch (error) {
    if (error instanceof AppError) return false;
    throw error;
  }
}

export function readerOf(c: Asking): Reader {
  const { viewer, token, pass } = c.var;
  return { reach: reachOf(viewer, token), id: viewer?.id ?? null, staff: can(c, "moderate"), pass };
}

// The viewer as threads/rights.ts asks for them.
export function whoIs(c: Asking, viewer: Viewer) {
  return { viewer, staff: can(c, "moderate") };
}

export function refuseTokens(c: Asking) {
  if (c.var.token) throw new AppError(403, "forbidden", "只能在网页上操作");
}

// For signed-in people only: login devices, tokens, drafts.
export function requireWeb(c: Asking) {
  refuseTokens(c);
  if (!c.var.viewer) throw new AppError(401, "unauthorized", "请先登录");
  return c.var.viewer;
}

// Nobody is looking at it yet: a browser asks ahead for a page, and the phone app for the threads in
// sight in a list, and for anything while it isn't on the screen (design §6.8).
export function askedAhead(c: Pick<Asking, "req">) {
  return c.req.header("sec-purpose") === "prefetch";
}

export function clientIp(c: Pick<Asking, "req">) {
  return c.req.header("x-real-ip") ?? null;
}

export function actorOf(c: Asking, viewer: Viewer): Actor {
  const { token } = c.var;
  return {
    userId: viewer.id,
    operatorId: token?.kind === "bot" ? (token.operator?.id ?? null) : null,
    tokenId: token?.id ?? null,
    via: token?.kind === "bot" ? "bot" : viewer.by === "agent" ? "agent" : "web",
    ip: clientIp(c),
    userAgent: c.req.header("user-agent") ?? null,
  };
}
