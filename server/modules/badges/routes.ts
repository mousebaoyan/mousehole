import { z } from "@hono/zod-openapi";
import { reachOf } from "../../platform/access.ts";
import {
  actorOf,
  authorizeToSee,
  changesTo,
  createRouter,
  errorResponse,
  IdParam,
  jsonBody,
  jsonResponse,
  unix,
} from "../../platform/http.ts";
import { createRoute, may, only } from "../../platform/route.ts";
import { EVENT_FRAMES } from "../users/customization.ts";
import { UserBriefSchema, UserRefSchema } from "../users/schemas.ts";
import { findUserId } from "../users/service.ts";
import { GROUPINGS } from "./rules.ts";
import {
  createBadge,
  getBadge,
  grantBadge,
  listBadges,
  listUserBadges,
  revokeBadge,
  updateBadge,
} from "./service.ts";
import { TIERS } from "../../platform/site.ts";

// The event frame an event badge opens; null for none.
const EventFrame = z.enum(EVENT_FRAMES).nullable();

const BadgeSchema = z
  .object({
    id: z.number(),
    name: z.string(),
    description: z.string().meta({ description: "怎么得到；隐藏徽章对没得到的人是一句提示" }),
    tier: z.enum(TIERS).meta({ description: "bronze 铜、silver 银、gold 金" }),
    grouping: z.enum(GROUPINGS).meta({
      description:
        "start 入门、likes 人气、answers 回答、activity 勤快、persistence 坚持、social 交际、community 共建、coins 鼠币、fun 趣味、limited 绝版",
    }),
    multiple: z.boolean().meta({ description: "能不能得多次" }),
    manual: z.boolean().meta({ description: "管理员手动授予的活动徽章" }),
    hidden: z.boolean().meta({ description: "隐藏徽章，没得到的人看不到怎么得到" }),
    frame: z
      .string()
      .nullable()
      .meta({ description: "活动徽章配的活动框，得到的人能用（总体设计 §8.16）" }),
    granted_count: z.number().meta({ description: "有几个人得到" }),
    granted_rate: z
      .number()
      .meta({ description: "得到的人占成员（不含 bot 和站长）的比例，0 到 1" }),
    granted: z.number().meta({ description: "自己得到了几次，没登录为 0" }),
    progress: z.object({ have: z.number(), need: z.number() }).nullable().meta({
      description: "同一串里还没得到的徽章：自己现在有多少、要多少；得到了的和不成串的为 null",
    }),
  })
  .openapi("Badge");

const UserBadgeSchema = z
  .object({
    id: z.number(),
    name: z.string(),
    description: z.string(),
    tier: z.enum(TIERS),
    grouping: z.enum(GROUPINGS),
    multiple: z.boolean(),
    count: z.number().meta({ description: "得到几次" }),
    granted_at: z.number().meta({ description: "最近一次得到的时间" }),
    posts: z
      .array(
        z.object({
          thread_id: z.number(),
          title: z.string(),
          post_id: z.number(),
          floor: z.number(),
          granted_at: z.number(),
        }),
      )
      .meta({ description: "能得多次的徽章最近 10 次是哪几层，只含看得到的" }),
  })
  .openapi("UserBadge");

const NAME = z.string().trim().min(1).max(12);
const DESCRIPTION = z.string().trim().min(1).max(60);
const REASON = z.string().trim().max(200);

export const badgesRoutes = createRouter()
  .openapi(
    createRoute(may.guest, {
      method: "get",
      path: "/badges",
      summary: "全部徽章，按组排",
      responses: {
        200: jsonResponse("徽章", z.object({ items: z.array(BadgeSchema) })),
      },
    }),
    async (c) => c.json({ items: await listBadges(c.var.viewer?.id ?? null) }, 200),
  )
  .openapi(
    createRoute(may.member, {
      method: "get",
      path: "/badges/{id}",
      summary: "一枚徽章和得到的人，最近的在前",
      description:
        "每页 50 个，`cursor` 是已经列出的人数。`{ badge, items: [{ user, granted_at }], next }`",
      request: {
        params: IdParam,
        query: z.object({
          cursor: z.coerce.number().int().min(0).optional().meta({ description: "已经列出的人数" }),
        }),
      },
      responses: {
        200: jsonResponse(
          "徽章和得到的人",
          z.object({
            badge: BadgeSchema,
            items: z.array(z.object({ user: UserBriefSchema, granted_at: z.number() })),
            next: z.number().nullable(),
          }),
        ),
        401: errorResponse("未登录"),
        403: errorResponse("不是成员"),
        404: errorResponse("徽章不存在"),
      },
    }),
    async (c) => {
      const page = await getBadge(
        c.req.valid("param").id,
        c.var.viewer.id,
        c.req.valid("query").cursor ?? 0,
      );
      return c.json(
        {
          ...page,
          items: page.items.map((i) => ({ user: i.user, granted_at: unix(i.granted_at) })),
        },
        200,
      );
    },
  )
  .openapi(
    createRoute(only("成员、本人", may.read), {
      method: "get",
      path: "/users/{user}/badges",
      summary: "某人得到的全部徽章",
      description:
        "按组和档排。每项是徽章，加 `count`（得到几次）、`granted_at`（最近一次）；能得多次的带 `posts`（最近 10 次的 `{ thread_id, title, post_id, floor, granted_at }`）",
      request: { params: z.object({ user: UserRefSchema }) },
      responses: {
        200: jsonResponse("徽章", z.object({ items: z.array(UserBadgeSchema) })),
        401: errorResponse("未登录"),
        403: errorResponse("不是成员，看的又不是自己"),
        404: errorResponse("用户不存在"),
      },
    }),
    async (c) => {
      const { viewer, token } = c.var;
      const id = await findUserId(c.req.valid("param").user);
      authorizeToSee(c, id);
      const items = await listUserBadges(id, reachOf(viewer, token), viewer.id);
      return c.json(
        {
          items: items.map((b) => ({
            ...b,
            granted_at: unix(b.granted_at),
            posts: b.posts.map((p) => ({ ...p, granted_at: unix(p.granted_at) })),
          })),
        },
        200,
      );
    },
  )
  .openapi(
    createRoute(may.admin, {
      method: "post",
      path: "/admin/badges",
      summary: "新建活动徽章",
      description:
        "`{ name, description, tier, frame }`，名字最多 12 个字，说明最多 60 个字；`frame` 是配的活动框的 key，可以为 `null`（总体设计 §8.16）；重名返回 `409 badge_exists`",
      request: {
        body: jsonBody(
          z.object({
            name: NAME,
            description: DESCRIPTION,
            tier: z.enum(TIERS),
            frame: EventFrame.optional(),
          }),
        ),
      },
      responses: {
        201: jsonResponse("已新建", z.object({ id: z.number() })),
        403: errorResponse("不是管理员"),
        409: errorResponse("已有同名的徽章"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      return c.json(await createBadge(actorOf(c, viewer), c.req.valid("json")), 201);
    },
  )
  .openapi(
    createRoute(may.admin, {
      method: "patch",
      path: "/admin/badges/{id}",
      summary: "改活动徽章的名字、说明和活动框",
      description: "自动授予的徽章不能改（`403`）",
      request: {
        params: IdParam,
        body: jsonBody(
          changesTo(z.object({ name: NAME, description: DESCRIPTION, frame: EventFrame })),
        ),
      },
      responses: {
        204: { description: "已修改" },
        403: errorResponse("不是管理员，或者是自动授予的徽章"),
        404: errorResponse("徽章不存在"),
        409: errorResponse("已有同名的徽章"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      await updateBadge(actorOf(c, viewer), c.req.valid("param").id, c.req.valid("json"));
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute(may.admin, {
      method: "post",
      path: "/admin/badges/{id}/grants",
      summary: "手动授予活动徽章",
      description:
        "`{ user, reason }`，理由必填；已经有了返回 `409 badge_granted`。本人收到通知；记操作日志",
      request: {
        params: IdParam,
        body: jsonBody(z.object({ user: UserRefSchema, reason: REASON.min(1) })),
      },
      responses: {
        204: { description: "已授予" },
        403: errorResponse("不是管理员，或者是自动授予的徽章"),
        404: errorResponse("徽章或用户不存在"),
        409: errorResponse("TA 已经有这枚徽章"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      const { user, reason } = c.req.valid("json");
      await grantBadge(actorOf(c, viewer), c.req.valid("param").id, await findUserId(user), reason);
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute(may.admin, {
      method: "delete",
      path: "/admin/badges/{id}/grants/{user}",
      summary: "撤销手动授予的徽章",
      description:
        "可附 `{ reason }`。TA 没有这枚返回 `404 badge_not_granted`；当头衔的一并去掉；记操作日志",
      request: {
        params: IdParam.extend({ user: UserRefSchema }),
        body: {
          required: false,
          content: { "application/json": { schema: z.object({ reason: REASON.optional() }) } },
        },
      },
      responses: {
        204: { description: "已撤销" },
        403: errorResponse("不是管理员，或者是自动授予的徽章"),
        404: errorResponse("徽章不存在，或者 TA 没有这枚徽章"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      const { id, user } = c.req.valid("param");
      const reason = c.req.valid("json").reason ?? null;
      await revokeBadge(actorOf(c, viewer), id, await findUserId(user), reason);
      return c.body(null, 204);
    },
  );
