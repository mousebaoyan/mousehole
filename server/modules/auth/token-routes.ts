import { z } from "@hono/zod-openapi";
import { SCOPES } from "../../platform/access.ts";
import {
  actorOf,
  createRouter,
  errorResponse,
  IdParam,
  jsonBody,
  jsonResponse,
  unix,
} from "../../platform/http.ts";
import { createRoute, may, only } from "../../platform/route.ts";
import {
  createBotToken,
  createMemberToken,
  listBotTokens,
  listMemberTokens,
  revokeBotToken,
  revokeMemberToken,
} from "./tokens.ts";

const BotTokenSchema = z
  .object({
    id: z.number(),
    name: z.string(),
    scopes: z.array(z.string()),
    bot: z.object({ id: z.number(), qq: z.number(), display_name: z.string() }),
    created_at: z.number(),
    last_used_at: z.number().nullable(),
    revoked_at: z.number().nullable(),
  })
  .openapi("BotToken");

const MemberTokenSchema = z
  .object({
    id: z.number(),
    name: z.string().meta({ description: "个人令牌是自己起的名字，应用的是应用名" }),
    scopes: z.array(z.string()),
    app: z
      .object({ name: z.string(), first_party: z.boolean() })
      .nullable()
      .meta({ description: "授权的应用，first_party 是不是自家应用；个人令牌为 null" }),
    created_at: z.number(),
    last_used_at: z.number().nullable(),
  })
  .openapi("MemberToken");

// Bot tokens are managed by admins on the web only: a bot must not mint or revoke tokens.
export const tokenRoutes = createRouter()
  .openapi(
    createRoute(may.owner, {
      method: "get",
      path: "/admin/tokens",
      summary: "bot token 列表，包括已吊销的",
      description: "不含 token 本身",
      responses: {
        200: jsonResponse("最新的在前", z.object({ items: z.array(BotTokenSchema) })),
        401: errorResponse("没有登录"),
        403: errorResponse("不是站长，或者用 bot token 调用"),
      },
    }),
    async (c) => {
      const tokens = await listBotTokens();
      const items = tokens.map((t) => ({
        id: t.id,
        name: t.name,
        scopes: t.scopes,
        bot: { id: t.bot_user_id, qq: t.bot_qq, display_name: t.bot_name },
        created_at: unix(t.created_at),
        last_used_at: t.last_used_at && unix(t.last_used_at),
        revoked_at: t.revoked_at && unix(t.revoked_at),
      }));
      return c.json({ items }, 200);
    },
  )
  .openapi(
    createRoute(may.owner, {
      method: "post",
      path: "/admin/tokens",
      summary: "创建 bot token",
      description: "`{ name, bot_qq, scopes }`，返回 `{ id, token }`，token 只出现这一次",
      request: {
        body: jsonBody(
          z.object({
            name: z.string().trim().min(1).max(40),
            bot_qq: z.number().int().min(10000),
            scopes: z
              .array(z.enum(SCOPES))
              .min(1)
              .transform((s) => [...new Set(s)]),
          }),
        ),
      },
      responses: {
        201: jsonResponse("已创建", z.object({ id: z.number(), token: z.string() })),
        401: errorResponse("没有登录"),
        403: errorResponse("不是站长，或者用 bot token 调用"),
        409: errorResponse("这个 QQ 号是登录过的群友"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      const { name, bot_qq, scopes } = c.req.valid("json");
      const created = await createBotToken(actorOf(c, viewer), { name, botQq: bot_qq, scopes });
      return c.json(created, 201);
    },
  )
  .openapi(
    createRoute(may.owner, {
      method: "delete",
      path: "/admin/tokens/{id}",
      summary: "吊销 bot token",
      request: { params: IdParam },
      responses: {
        204: { description: "已吊销" },
        401: errorResponse("没有登录"),
        403: errorResponse("不是站长，或者用 bot token 调用"),
        404: errorResponse("token 不存在或已吊销"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      await revokeBotToken(actorOf(c, viewer), c.req.valid("param").id);
      return c.body(null, 204);
    },
  );

// Members' own tokens, for their Agents and scripts (docs/api.md §8.1): only on the web, so a token
// can't make or revoke tokens.
export const memberTokenRoutes = createRouter()
  .openapi(
    createRoute(may.onWeb.read, {
      method: "get",
      path: "/me/tokens",
      summary: "自己有效的令牌，最近用过的在前",
      description: "见 api.md 第 8 节",
      responses: {
        200: jsonResponse("令牌", z.object({ items: z.array(MemberTokenSchema) })),
        401: errorResponse("没有登录"),
        403: errorResponse("用 token 调用"),
      },
    }),
    async (c) => {
      const tokens = await listMemberTokens(c.var.viewer.id);
      const items = tokens.map((t) => ({
        id: t.id,
        name: t.name,
        scopes: t.scopes,
        app: t.app_name === null ? null : { name: t.app_name, first_party: t.first_party },
        created_at: unix(t.created_at),
        last_used_at: t.last_used_at && unix(t.last_used_at),
      }));
      return c.json({ items }, 200);
    },
  )
  .openapi(
    createRoute(only("成员", may.onWeb.read), {
      method: "post",
      path: "/me/tokens",
      summary: "生成个人令牌",
      description:
        '`{ name, scopes }`，`name` 最多 24 个字，`scopes` 为 `["read"]` 或 `["read", "act"]`；返回 `{ id, token }`，令牌只出现这一次。冻结的账号和站长返回 `403 forbidden`',
      request: {
        body: jsonBody(
          z.object({
            name: z.string().trim().min(1).max(24),
            scopes: z.union([
              z.tuple([z.literal("read")]),
              z.tuple([z.literal("read"), z.literal("act")]),
            ]),
          }),
        ),
      },
      responses: {
        201: jsonResponse("已生成", z.object({ id: z.number(), token: z.string() })),
        401: errorResponse("没有登录"),
        403: errorResponse("冻结的账号、站长，或者用 token 调用"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      const created = await createMemberToken(actorOf(c, viewer), viewer, c.req.valid("json"));
      return c.json(created, 201);
    },
  )
  .openapi(
    createRoute(may.onWeb.read, {
      method: "delete",
      path: "/me/tokens/{id}",
      summary: "撤销自己的令牌",
      description: "个人令牌和应用的都可以，立即失效",
      request: { params: IdParam },
      responses: {
        204: { description: "已撤销" },
        401: errorResponse("没有登录"),
        403: errorResponse("用 token 调用"),
        404: errorResponse("不是自己的令牌，或者已经撤销"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      await revokeMemberToken(actorOf(c, viewer), c.req.valid("param").id);
      return c.body(null, 204);
    },
  );
