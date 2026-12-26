import { z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { createMiddleware } from "hono/factory";
import { env } from "../../platform/env.ts";
import { AppError, forbidden } from "../../platform/errors.ts";
import {
  actorOf,
  type AppEnv,
  askedAhead,
  authorize,
  clientIp,
  createRouter,
  errorResponse,
  IdParam,
  jsonBody,
  jsonResponse,
  unix,
} from "../../platform/http.ts";
import { rateLimit } from "../../platform/rate-limit.ts";
import { createRoute, may, only, signedIn } from "../../platform/route.ts";
import {
  confirmLoginCode,
  createLoginCode,
  endSession,
  issueLinkFor,
  listSessions,
  loginMethods,
  loginWithEmailCode,
  loginWithLink,
  MINUTE,
  pollLoginCode,
  requestEmailCode,
  resolveSession,
  SESSION_TTL_MS,
  setGenuine,
  setNotifies,
} from "./service.ts";
import { resolveToken } from "./tokens.ts";
import { UserRefSchema } from "../users/schemas.ts";
import { deviceSummary, saysAgent } from "./device.ts";
import { REFUSALS, refusalNow } from "./genuine.ts";

const COOKIE = "session";
// Held by the browser that asked for a login code, until the code is used or expires.
const CODE_COOKIE = "login_code";
const secure = new URL(env.PUBLIC_URL).protocol === "https:";

function setSessionCookie(c: Context, token: string) {
  setCookie(c, COOKIE, token, {
    httpOnly: true,
    secure,
    sameSite: "Lax",
    path: "/",
    maxAge: SESSION_TTL_MS / 1000,
  });
}

function userRefHeader(c: Context, name: string) {
  const value = c.req.header(name);
  if (value === undefined) return null;
  const parsed = UserRefSchema.safeParse(value);
  if (!parsed.success) {
    throw new AppError(400, "invalid_request", `${name}：${parsed.error.issues[0].message}`);
  }
  return parsed.data;
}

export function bearerToken(c: Context) {
  return c.req.header("authorization")?.match(/^Bearer (\S+)$/)?.[1];
}

export type Visitor = Omit<AppEnv["Variables"], "pass">;

// A page's loaders, and the MCP's tools, call the API in-process (app/api.server.ts,
// server/agent/mcp.ts) as the visitor the request was already found to be, which spares each call
// looking the session or token up again. The token comes along: a page opened with one may do
// only what the token may, not what the site may. Kept out of the headers, which anyone could send.
const visitors = new WeakMap<Request, Visitor>();

export function asVisitor(request: Request, visitor: Visitor) {
  visitors.set(request, visitor);
  return request;
}

// Runs for every request, pages included. Bots and members' Agents authenticate with a bearer
// token; people with the session cookie, whose sliding renewal also refreshes the cookie.
export const authenticate = createMiddleware<AppEnv>(async (c, next) => {
  const known = visitors.get(c.req.raw);
  if (known) {
    c.set("viewer", known.viewer);
    c.set("sessionId", known.sessionId);
    c.set("token", known.token);
    return next();
  }
  c.set("token", null);
  const bearer = bearerToken(c);
  if (bearer) {
    const { viewer, token } = await resolveToken(
      bearer,
      userRefHeader(c, "X-Act-As"),
      userRefHeader(c, "X-Operator"),
    );
    c.set("viewer", viewer);
    c.set("sessionId", null);
    c.set("token", token);
    return next();
  }

  const token = getCookie(c, COOKIE);
  const found = token ? await resolveSession(token, fromAgent(c), isLookedAt(c)) : null;
  c.set("viewer", found?.viewer ?? null);
  c.set("sessionId", found?.id ?? null);
  await next();

  // Written after next(): React Router returns its own Response, which drops headers set before.
  // Login and logout write this cookie themselves, and they win.
  if (!token || c.res.headers.getSetCookie().some((v) => v.startsWith(`${COOKIE}=`))) return;
  if (!found) deleteCookie(c, COOKIE, { path: "/" });
  else if (found.renewed) setSessionCookie(c, token);
});

// What someone does counts by itself (users/activity.ts). A stream opens again whenever it broke, also
// in a tab nobody has looked at for days.
function isLookedAt(c: Context) {
  return c.req.method === "GET" && !askedAhead(c) && c.req.header("accept") !== "text/event-stream";
}

function fromAgent(c: Context) {
  return saysAgent(c.req.header("user-agent"), c.req.header("signature-agent"));
}

function client(c: Context) {
  return { ip: clientIp(c), userAgent: c.req.header("user-agent") ?? "", agent: fromAgent(c) };
}

const SessionSchema = z
  .object({
    id: z.number(),
    user_agent: z.string(),
    device: z.string().meta({ example: "Chrome · macOS" }),
    ip: z.string().nullable(),
    created_at: z.number(),
    last_seen_at: z.number(),
    current: z.boolean(),
    agent: z.boolean().meta({ description: "由 AI 助手或脚本使用，按 Agent 限额" }),
  })
  .openapi("Session");

const Qq = z.number().int().min(10000).max(99_999_999_999);

// Login on someone's behalf only makes sense for the member in X-Act-As.
// Letting someone log in is always for a member named by X-Act-As.
const actingAs = signedIn("bot", "auth", (c) => {
  const viewer = authorize(c, "auth");
  if (c.var.token?.kind !== "bot" || !c.var.token.actingAs) {
    throw new AppError(400, "act_as_required", "需要用 X-Act-As 指定要登录的成员");
  }
  return viewer;
});

const PendingCode = z.object({
  status: z.literal("pending"),
  code: z.string(),
  expires_at: z.number(),
  hint: z.string(),
});

export const authRoutes = createRouter()
  .openapi(
    createRoute(may.guest, {
      method: "get",
      path: "/auth/methods",
      summary: "开着的登录方式",
      description: "`{ code, link, email }`；邮件服务没配置时 `email` 也是 `false`",
      responses: {
        200: jsonResponse(
          "每种方式是否可用",
          z.object({ code: z.boolean(), link: z.boolean(), email: z.boolean() }),
        ),
      },
    }),
    async (c) => c.json(await loginMethods(), 200),
  )
  .openapi(
    createRoute(may.guest, {
      method: "post",
      path: "/auth/code",
      summary: "申请登录口令",
      description:
        "6 位数字，5 分钟有效。返回 `code`、`expires_at` 和提示文案 `hint`，同时给这个浏览器设置 `login_code` Cookie。同一个 IP 10 分钟内最多 20 次",
      responses: {
        200: jsonResponse("口令和提示文案", PendingCode.omit({ status: true })),
        403: errorResponse("口令登录已关闭"),
        429: errorResponse("申请太频繁"),
      },
    }),
    async (c) => {
      const { secret, code, expires_at, hint } = await createLoginCode(client(c));
      setCookie(c, CODE_COOKIE, secret, {
        httpOnly: true,
        secure,
        sameSite: "Lax",
        path: "/",
        maxAge: Math.ceil((expires_at.getTime() - Date.now()) / 1000),
      });
      return c.json({ code, expires_at: unix(expires_at), hint }, 200);
    },
  )
  .openapi(
    createRoute(only("发起口令的浏览器", may.guest), {
      method: "get",
      path: "/auth/code",
      summary: "浏览器轮询口令状态",
      description:
        '等待中返回 `{ status: "pending", code, expires_at, hint }`；bot 确认后建立会话，返回 `{ status: "confirmed" }`；没有有效口令返回 `410 login_code_expired`',
      responses: {
        200: jsonResponse(
          "还在等确认，或者已经登录",
          z.discriminatedUnion("status", [
            PendingCode,
            z.object({ status: z.literal("confirmed") }),
          ]),
        ),
        403: errorResponse("账号已被封禁"),
        410: errorResponse("这个浏览器没有有效的口令，需要重新申请"),
      },
    }),
    async (c) => {
      const secret = getCookie(c, CODE_COOKIE);
      const state = secret ? await pollLoginCode(secret, client(c)) : null;
      if (!state) {
        if (secret) deleteCookie(c, CODE_COOKIE, { path: "/" });
        throw new AppError(410, "login_code_expired", "口令已过期，请重新获取");
      }
      if (state.status === "pending") {
        return c.json({ ...state, expires_at: unix(state.expires_at) }, 200);
      }
      deleteCookie(c, CODE_COOKIE, { path: "/" });
      setSessionCookie(c, state.token);
      return c.json({ status: state.status }, 200);
    },
  )
  .openapi(
    createRoute(actingAs, {
      method: "post",
      path: "/bot/auth/code/confirm",
      summary: "以 X-Act-As 的身份确认登录口令",
      description:
        "`{ code }`。登录发起口令的浏览器，返回它的设备摘要 `{ device }`，例如 `Chrome · macOS`；口令无效、用过或过期返回 `404 login_code_invalid`；同一个人 10 分钟内最多确认 10 次",
      request: {
        body: jsonBody(z.object({ code: z.string().regex(/^\d{6}$/, "验证码应为 6 位数字") })),
      },
      responses: {
        200: jsonResponse(
          "已确认，浏览器下一次查询时登录",
          z.object({ device: z.string().meta({ example: "Chrome · macOS" }) }),
        ),
        400: errorResponse("没有带 X-Act-As"),
        403: errorResponse("token 没有 auth 范围、口令登录已关闭，或者账号已被封禁"),
        404: errorResponse("口令无效或已过期"),
        429: errorResponse("同一个人确认太频繁"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      return c.json(await confirmLoginCode(actorOf(c, viewer), c.req.valid("json").code), 200);
    },
  )
  .openapi(
    createRoute(actingAs, {
      method: "post",
      path: "/bot/auth/links",
      summary: "给 X-Act-As 的成员签发一次性登录链接",
      description: "返回 `{ url, expires_at }`，10 分钟有效；同一个人每小时最多 10 次",
      responses: {
        200: jsonResponse(
          "私聊发给这位成员",
          z.object({ url: z.string(), expires_at: z.number() }),
        ),
        400: errorResponse("没有带 X-Act-As"),
        403: errorResponse("token 没有 auth 范围、链接登录已关闭，或者账号已被封禁"),
        429: errorResponse("同一个人申请太频繁"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      const { token, expires_at } = await issueLinkFor(actorOf(c, viewer));
      const url = `${env.PUBLIC_URL}/login/link?token=${token}`;
      return c.json({ url, expires_at: unix(expires_at) }, 200);
    },
  )
  .openapi(
    createRoute(may.guest, {
      method: "post",
      path: "/auth/email",
      summary: "把登录验证码发到 QQ 邮箱",
      description:
        "`{ qq }`。把验证码发到 `QQ号@qq.com`，返回 204；没同步过的 QQ 号返回 `403 not_member`；同一个 QQ 号 60 秒内只能发一次、每天最多 10 次，同一个 IP 10 分钟内最多 10 次；发信失败返回 `502 email_failed`",
      request: {
        body: jsonBody(z.object({ qq: Qq })),
      },
      responses: {
        204: { description: "已发送，10 分钟内有效" },
        403: errorResponse("这个 QQ 号没有同步过，或者邮箱登录已关闭"),
        429: errorResponse("同一个 QQ 号 60 秒内只能发一次，每天最多 10 次"),
        502: errorResponse("邮件发送失败"),
        503: errorResponse("邮件服务还没有配置"),
      },
    }),
    async (c) => {
      await requestEmailCode(c.req.valid("json").qq, clientIp(c));
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute(may.guest, {
      method: "post",
      path: "/auth/email/verify",
      summary: "用邮件验证码登录",
      description:
        "`{ qq, code }`。校验验证码，建立会话，返回 204；不对、过期或输错 5 次作废都返回 `400 email_code_invalid`，`message` 说明是哪种",
      request: {
        body: jsonBody(
          z.object({
            qq: Qq,
            code: z.string().regex(/^\d{6}$/, "验证码应为 6 位数字"),
          }),
        ),
      },
      responses: {
        204: { description: "已登录，会话写在 Cookie 里" },
        400: errorResponse("验证码不对、已过期或输错太多次"),
        403: errorResponse("账号已被封禁，或者邮箱登录已关闭"),
      },
    }),
    async (c) => {
      const { qq, code } = c.req.valid("json");
      setSessionCookie(c, await loginWithEmailCode(qq, code, client(c)));
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute(may.guest, {
      method: "post",
      path: "/auth/link",
      summary: "用一次性登录链接登录",
      description:
        "`{ token }`。建立会话，返回 204；链接无效、用过或过期返回 `400 login_link_invalid`",
      request: {
        body: jsonBody(z.object({ token: z.string() })),
      },
      responses: {
        204: { description: "已登录，会话写在 Cookie 里" },
        400: errorResponse("链接无效、已用过或已过期"),
      },
    }),
    async (c) => {
      const token = await loginWithLink(c.req.valid("json").token, client(c));
      setSessionCookie(c, token);
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute(may.guest, {
      method: "post",
      path: "/auth/logout",
      summary: "退出当前会话",
      description: "未登录时也返回成功",
      responses: { 204: { description: "已退出" } },
    }),
    async (c) => {
      const viewer = c.var.viewer;
      const sessionId = c.var.sessionId;
      if (viewer && sessionId) await endSession(actorOf(c, viewer), sessionId, true);
      deleteCookie(c, COOKIE, { path: "/" });
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute(may.onWeb.read, {
      method: "get",
      path: "/me/sessions",
      summary: "已登录的设备",
      description: '`user_agent`、`device`（例如"Chrome · macOS"）、`ip`、时间、是否当前设备',
      responses: {
        200: jsonResponse("按最近使用时间排序", z.object({ items: z.array(SessionSchema) })),
        401: errorResponse("未登录"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      const sessions = await listSessions(viewer.id);
      const items = sessions.map(({ reader, ...s }) => ({
        ...s,
        agent: reader === "agent",
        device: deviceSummary(s.user_agent),
        created_at: unix(s.created_at),
        last_seen_at: unix(s.last_seen_at),
        current: s.id === c.var.sessionId,
      }));
      return c.json({ items }, 200);
    },
  )
  .openapi(
    createRoute(may.onWeb.act, {
      method: "put",
      path: "/me/phone",
      summary: "这台手机弹不弹通知",
      description:
        "总体设计 §6.8，鼠兜用。`{ notifies }` 记在当前会话上；为 `true` 时，提醒邮件先等 10 分钟，手机说弹过了（`POST /notifications/shown`）就不发",
      request: { body: jsonBody(z.object({ notifies: z.boolean() })) },
      responses: {
        204: { description: "已记下" },
        401: errorResponse("未登录"),
        403: errorResponse("不是成员"),
      },
    }),
    async (c) => {
      const { sessionId } = c.var;
      if (sessionId !== null) await setNotifies(sessionId, c.req.valid("json").notifies);
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute(may.onWeb.act, {
      method: "put",
      path: "/me/phone/proof",
      summary: "由手机的硬件证明这次登录在鼠兜里",
      description:
        "总体设计 §6.8，鼠兜登录后调一次。`{ certificates }` 是安卓密钥认证（key attestation）的证书链，密钥自己的在前，每张是 DER 的 base64；生成密钥时的 challenge 要填这次登录的令牌（Cookie `session` 的值）。通过的这次登录按鼠兜算，看帖的界线更宽（总体设计 §10.2）；没通过的和网页一样，`refused` 说明原因。一时取不到谷歌的吊销名单时返回 `503 revocations_unavailable`，过后再试",
      request: {
        body: jsonBody(
          z.object({ certificates: z.array(z.base64().min(1).max(16_000)).min(1).max(8) }),
        ),
      },
      responses: {
        200: jsonResponse(
          "是否通过",
          z.object({
            genuine: z.boolean(),
            refused: z.enum(REFUSALS).nullable().meta({
              description:
                "chain：不是出自谷歌的硬件根证书，或者证书链不完整；revoked、expired：密钥已被吊销或过期；software：密钥不在硬件里；other：不是鼠兜的，或者不是这次登录的；unlocked：手机解锁过，或者系统不是厂商签名的",
            }),
          }),
        ),
        400: errorResponse("证书格式不正确"),
        401: errorResponse("未登录"),
        403: errorResponse("不是成员"),
        429: errorResponse("过于频繁"),
        503: errorResponse("暂时取不到吊销名单"),
      },
    }),
    async (c) => {
      const { viewer, sessionId } = c.var;
      const token = getCookie(c, COOKIE);
      if (sessionId === null || token === undefined) throw forbidden("仅用于鼠兜的登录");
      rateLimit(`proof:${viewer.id}`, 20, 60 * MINUTE);
      const refused = await refusalNow(c.req.valid("json").certificates, token);
      if (refused === null) await setGenuine(sessionId);
      return c.json({ genuine: refused === null, refused }, 200);
    },
  )
  .openapi(
    createRoute(may.onWeb.read, {
      method: "delete",
      path: "/me/sessions/{id}",
      summary: "让某个设备下线",
      request: { params: IdParam },
      responses: {
        204: { description: "已下线" },
        401: errorResponse("未登录"),
        404: errorResponse("不是自己的设备，或者已经下线"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      await endSession(actorOf(c, viewer), c.req.valid("param").id, false);
      return c.body(null, 204);
    },
  );
