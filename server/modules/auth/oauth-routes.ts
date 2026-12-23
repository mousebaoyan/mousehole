import { z } from "@hono/zod-openapi";
import type { Context, MiddlewareHandler } from "hono";
import { env } from "../../platform/env.ts";
import { AppError } from "../../platform/errors.ts";
import {
  actorOf,
  type AppEnv,
  clientIp,
  createRouter,
  errorResponse,
  IdParam,
  jsonBody,
  jsonResponse,
  unix,
} from "../../platform/http.ts";
import { createRoute, may } from "../../platform/route.ts";
import { rateLimit } from "../../platform/rate-limit.ts";
import { tellSiteNews } from "../notifications/live.ts";
import {
  APP_SCOPES,
  authorizeApp,
  createApp,
  describeAuthorization,
  exchangeCode,
  listApps,
  LOOPBACK,
  registerAgent,
  renewAppSecret,
  siteOf,
  updateApp,
} from "./oauth.ts";
import { ROLES } from "../../platform/site.ts";

const RedirectUri = z.url({ abort: true }).refine((uri) => {
  const { protocol, hostname } = new URL(uri);
  return (
    !uri.includes("#") &&
    (protocol === "https:" || (protocol === "http:" && LOOPBACK.includes(hostname)))
  );
}, "回调地址要用 https，本地开发可以是本机的 http 地址，不能带 #");

const AppFields = z.object({
  name: z.string().trim().min(1).max(40),
  redirect_uris: z.array(RedirectUri).min(1).max(5),
  scopes: z
    .array(z.enum(APP_SCOPES))
    .min(1)
    .transform((s) => [...new Set(s)]),
});

const AppSchema = z
  .object({
    id: z.number(),
    client_id: z.string(),
    name: z.string(),
    redirect_uris: z.array(z.string()),
    scopes: z.array(z.string()).meta({ description: "能要的范围" }),
    tokens: z.number().meta({ description: "有效的令牌数，每人一个" }),
    last_used_at: z.number().nullable(),
    disabled: z.boolean(),
  })
  .openapi("App");

const AuthorizationRequestSchema = z.object({
  response_type: z.string().optional(),
  client_id: z.string().optional(),
  redirect_uri: z.string().optional(),
  state: z.string().optional(),
  code_challenge: z.string().optional(),
  code_challenge_method: z.string().optional(),
  scope: z.string().optional(),
  resource: z.string().optional(),
  prompt: z.string().optional(),
});

const GoBack = z.object({ redirect_url: z.string() });

const admitSite: MiddlewareHandler<{
  Variables: AppEnv["Variables"] & { site: string };
}> = async (c, next) => {
  c.set("site", await siteOf(basicCredentials(c.req.header("authorization"))));
  await next();
};
const ownSite = { who: "自家应用", scope: null, admit: admitSite };

// Apps that log people in with the forum (docs/api.md §8.3): our own sites, which the owner
// registers on the web, and members' Agents. The authorization page asks here what to show and
// where to send the browser back.
export const oauthRoutes = createRouter()
  .openapi(
    createRoute(may.onWeb.guest, {
      method: "get",
      path: "/oauth/authorize",
      summary: "校验授权请求，返回授权页要显示的",
      description:
        "参数见 api.md 8.3 节。返回 `app`（`{ name, first_party }`）、`redirect_host`（回调地址的主机名）、`local`（回调是不是本机）、`scopes`（请求的范围）、`level` 和 `role`（自己的等级和角色，提示发内容要 L3）。请求有误要带着错误跳回时，返回 `{ redirect_url }`。`client_id`、`redirect_uri` 不对或应用已停用返回 `400 invalid_client`；没登录时同 POST；冻结的账号和站长授权 Agent 的应用返回 `403 forbidden`，授权页显示原因",
      request: { query: AuthorizationRequestSchema },
      responses: {
        200: jsonResponse(
          "要显示的，或者跳回应用的地址",
          z.union([
            GoBack,
            z.object({
              app: z.object({ name: z.string(), first_party: z.boolean() }),
              redirect_host: z.string().meta({ description: "回调地址的主机名" }),
              local: z.boolean().meta({ description: "回调是不是本机的程序" }),
              scopes: z.array(z.string()).meta({ description: "应用要的范围" }),
              level: z.number().meta({ description: "自己的等级，发内容要 L3" }),
              role: z.enum(ROLES).meta({ description: "自己的角色，版主和管理员发内容不看等级" }),
            }),
          ]),
        ),
        400: errorResponse("应用不存在或已停用，或者回调地址没有登记"),
        401: errorResponse("没有登录"),
        403: errorResponse("用 token 调用，或者冻结的账号和站长授权 Agent"),
      },
    }),
    async (c) => {
      return c.json(await describeAuthorization(c.var.viewer, c.req.valid("query")), 200);
    },
  )
  .openapi(
    createRoute(may.onWeb.guest, {
      method: "post",
      path: "/oauth/authorize",
      summary: "允许或拒绝授权",
      description:
        "参数同校验授权请求，加 `approve`（是否允许，Agent 的应用要带，不是 `true` 就带着 `access_denied` 跳回）和 `scopes`（本人选定的范围，只能比请求的少，多了返回 `400`；不带时就是请求的）；返回 `{ redirect_url }`：带着授权码或错误的回跳地址。自家应用的授权页加载时直接调用它，不看这两项。没登录时，带 `prompt=none` 的返回带着 `error=login_required` 的地址，不带的返回 `401`，授权页转去登录页",
      request: {
        body: jsonBody(
          AuthorizationRequestSchema.extend({
            approve: z
              .boolean()
              .optional()
              .meta({ description: "是否允许，Agent 的应用要带；自家应用不看它" }),
            scopes: z
              .array(z.enum(APP_SCOPES))
              .min(1)
              .optional()
              .meta({ description: "本人选定的范围，只能比应用要的少；不带时就是要的" }),
          }),
        ),
      },
      responses: {
        200: jsonResponse("跳回应用的地址", GoBack),
        400: errorResponse("应用不存在或已停用，或者回调地址没有登记；选的范围超出应用要的"),
        401: errorResponse("没有登录"),
        403: errorResponse("用 token 调用，或者冻结的账号和站长授权 Agent"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      const { approve, scopes, ...request } = c.req.valid("json");
      const redirect_url = await authorizeApp(
        viewer && { viewer, actor: actorOf(c, viewer) },
        request,
        { approve, scopes },
      );
      return c.json({ redirect_url }, 200);
    },
  )
  .openapi(
    createRoute(may.owner, {
      method: "get",
      path: "/admin/apps",
      summary: "站长登记的自家应用，最新的在前",
      description: "见 api.md 8.3 节。Agent 注册的应用不在这里，成员在设置里管自己授权过的",
      responses: {
        200: jsonResponse("应用", z.object({ items: z.array(AppSchema) })),
        401: errorResponse("没有登录"),
        403: errorResponse("不是站长，或者用 token 调用"),
      },
    }),
    async (c) => {
      const apps = await listApps();
      const items = apps.map(({ disabled_at, last_used_at, ...app }) => ({
        ...app,
        last_used_at: last_used_at && unix(last_used_at),
        disabled: disabled_at !== null,
      }));
      return c.json({ items }, 200);
    },
  )
  .openapi(
    createRoute(may.owner, {
      method: "post",
      path: "/admin/apps",
      summary: "登记自家应用",
      description:
        "`{ name, redirect_uris, scopes }`，`redirect_uris` 1–5 个，都是 https，本地开发可以是本机的 http 地址；返回 `{ id, client_id, client_secret }`，密钥只出现这一次",
      request: {
        body: jsonBody(AppFields),
      },
      responses: {
        201: jsonResponse(
          "已登记",
          z.object({
            id: z.number(),
            client_id: z.string(),
            client_secret: z.string(),
          }),
        ),
        401: errorResponse("没有登录"),
        403: errorResponse("不是站长，或者用 token 调用"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      return c.json(await createApp(actorOf(c, viewer), c.req.valid("json")), 201);
    },
  )
  .openapi(
    createRoute(may.owner, {
      method: "patch",
      path: "/admin/apps/{id}",
      summary: "修改自家应用，只改带了的字段",
      description:
        "`name`、`redirect_uris`、`scopes`、`disabled`。停用后它的令牌都失效，也不能再授权；再启用时大家重新登录",
      request: {
        params: IdParam,
        body: jsonBody(
          AppFields.extend({ disabled: z.boolean() })
            .partial()
            .refine((input) => Object.keys(input).length > 0, "至少要改一项"),
        ),
      },
      responses: {
        204: { description: "已修改" },
        401: errorResponse("没有登录"),
        403: errorResponse("不是站长，或者用 token 调用"),
        404: errorResponse("应用不存在"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      await updateApp(actorOf(c, viewer), c.req.valid("param").id, c.req.valid("json"));
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute(may.owner, {
      method: "post",
      path: "/admin/apps/{id}/secret",
      summary: "给自家应用换一个密钥",
      description: "旧的立即失效；返回 `{ client_secret }`",
      request: { params: IdParam },
      responses: {
        200: jsonResponse("新密钥", z.object({ client_secret: z.string() })),
        401: errorResponse("没有登录"),
        403: errorResponse("不是站长，或者用 token 调用"),
        404: errorResponse("应用不存在"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      return c.json(await renewAppSecret(actorOf(c, viewer), c.req.valid("param").id), 200);
    },
  )
  .openapi(
    createRoute(ownSite, {
      method: "post",
      path: "/sites/news",
      summary: "自家网站有了这些人的新消息",
      description:
        "总体设计 §6.8。`{ user_ids }` 是鼠洞的用户 ID，用应用的 `client_id` 和密钥做 HTTP Basic 认证。装了鼠兜的人，手机会收到是哪个网站，再自己去那边取",
      request: {
        body: jsonBody(z.object({ user_ids: z.array(z.number().int()).min(1).max(5000) })),
      },
      responses: {
        204: { description: "已转告" },
        401: errorResponse("应用不存在、密钥不对或应用已停用（invalid_client）"),
      },
    }),
    async (c) => {
      await tellSiteNews(c.var.site, c.req.valid("json").user_ids);
      return c.body(null, 204);
    },
  );

// client_secret_basic. Our client IDs and secrets have no characters that form encoding changes,
// so they need no decoding.
function basicCredentials(header: string | undefined) {
  const encoded = header?.match(/^Basic (\S+)$/)?.[1];
  const pair = encoded && /^([^:]*):(.*)$/s.exec(Buffer.from(encoded, "base64").toString());
  return pair ? { client_id: pair[1], client_secret: pair[2] } : {};
}

const NO_STORE = { "cache-control": "no-store" };

// The endpoints below answer in OAuth's own terms rather than the API's (docs/api.md §8.3).
function oauthError(c: Context, error: unknown) {
  if (!(error instanceof AppError)) throw error;
  if (error.retryAfter !== undefined) c.header("Retry-After", String(error.retryAfter));
  return c.json({ error: error.code, error_description: error.message }, error.status, NO_STORE);
}

// POST /oauth/token, called by apps' servers and by Agents: a form in.
export async function serveToken(c: Context) {
  const form = await c.req.parseBody();
  const field = (name: string) => {
    const value = form[name];
    return typeof value === "string" ? value : undefined;
  };
  const request = {
    grant_type: field("grant_type"),
    code: field("code"),
    redirect_uri: field("redirect_uri"),
    code_verifier: field("code_verifier"),
    client_id: field("client_id"),
    client_secret: field("client_secret"),
    resource: field("resource"),
    ...basicCredentials(c.req.header("authorization")),
  };
  try {
    return c.json(await exchangeCode(request), 200, NO_STORE);
  } catch (error) {
    return oauthError(c, error);
  }
}

// What RFC 7591 lets an Agent say about itself that the forum takes; the rest is ignored.
const Registration = z.object({
  client_name: z.string().trim().min(1).max(40),
  redirect_uris: z.array(RedirectUri).min(1).max(5),
  token_endpoint_auth_method: z.literal("none").default("none"),
  // Refresh tokens are taken as asked for, but none is given (design §6.7).
  grant_types: z
    .array(z.enum(["authorization_code", "refresh_token"]))
    .default(["authorization_code"]),
  response_types: z.array(z.literal("code")).default(["code"]),
});

const HOUR_MS = 60 * 60 * 1000;

// POST /oauth/register, where an Agent starts. Nobody has logged in yet, so each address gets a
// few an hour (design §13).
export async function serveRegistration(c: Context) {
  try {
    rateLimit(`oauth-register:${clientIp(c)}`, 10, HOUR_MS);
    // A body that isn't JSON is metadata that doesn't check out, like any other.
    const body: unknown = await c.req.json().catch(() => null);
    const parsed = Registration.safeParse(body);
    if (!parsed.success) {
      throw parsed.error.issues.some((issue) => issue.path[0] === "redirect_uris")
        ? new AppError(
            400,
            "invalid_redirect_uri",
            "redirect_uris 要 1–5 个：https 地址或本机的 http 地址，不能带 #",
          )
        : new AppError(
            400,
            "invalid_client_metadata",
            "client_name 必填，最多 40 个字；token_endpoint_auth_method 只能是 none，response_types 只能是 code",
          );
    }
    const { client_id, created_at } = await registerAgent(parsed.data);
    return c.json(
      { client_id, client_id_issued_at: unix(created_at), ...parsed.data },
      201,
      NO_STORE,
    );
  } catch (error) {
    return oauthError(c, error);
  }
}

// RFC 8414: where Agents register, send the browser and get the token. No
// client_id_metadata_document_supported: Codex would then use nothing else (design §6.7).
const SERVER_METADATA = {
  issuer: env.PUBLIC_URL,
  authorization_endpoint: `${env.PUBLIC_URL}/oauth/authorize`,
  token_endpoint: `${env.PUBLIC_URL}/oauth/token`,
  registration_endpoint: `${env.PUBLIC_URL}/oauth/register`,
  response_types_supported: ["code"],
  grant_types_supported: ["authorization_code"],
  code_challenge_methods_supported: ["S256"],
  token_endpoint_auth_methods_supported: ["none", "client_secret_basic", "client_secret_post"],
  scopes_supported: APP_SCOPES,
  authorization_response_iss_parameter_supported: true,
};

export function serveServerMetadata(c: Context) {
  return c.json(SERVER_METADATA, 200, { "cache-control": "public, max-age=3600" });
}
