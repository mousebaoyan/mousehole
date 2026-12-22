import { z } from "@hono/zod-openapi";
import { reachOf } from "../../platform/access.ts";
import {
  actorOf,
  authorizePosting,
  createRouter,
  errorResponse,
  IdParam,
  jsonBody,
  jsonResponse,
  pageOf,
  unix,
} from "../../platform/http.ts";
import { createRoute, may } from "../../platform/route.ts";
import { CREATED_WITH_SOURCE, CreatedAt, createdWithSource, Source } from "../qq/schemas.ts";
import { UserBriefSchema } from "../users/schemas.ts";
import { BoostSchema, boostJson } from "./schemas.ts";
import {
  BOOST_MAX,
  boostLength,
  deleteOwnBoost,
  listBoosts,
  listReactions,
  react,
  REACTIONS,
  removeBoost,
  setBoost,
} from "./service.ts";

const BoostBody = z
  .string()
  .trim()
  .refine((s) => s.length > 0, "短评不能为空")
  .refine((s) => boostLength(s) <= BOOST_MAX, `短评不超过 ${BOOST_MAX} 个字`)
  .meta({ description: `不超过 ${BOOST_MAX} 个字，emoji 算一个` });

// What a bot brings over from a group says where and when (docs/api.md §2.5).
const archived = {
  source: Source.optional().meta({
    description: "bot 收录时带：整理自哪条群消息；不提醒楼层作者",
  }),
  created_at: CreatedAt.optional(),
};

const changed = {
  204: { description: "已更新" },
  403: errorResponse("不是成员，或者是自己的回复"),
  404: errorResponse("回复不存在"),
};

// Also the MCP's tools' (server/agent/mcp.ts).
export const ReactionBody = z
  .object({ emoji: z.enum(REACTIONS), ...archived })
  .refine(createdWithSource, CREATED_WITH_SOURCE);

export const reactionsRoutes = createRouter()
  .openapi(
    createRoute(may.archive, {
      method: "put",
      path: "/posts/{id}/reaction",
      summary: "留下或换掉表情回应",
      description:
        "`{ emoji }`，取 `heart`（点赞）、`+1`、`laughing`、`open_mouth`、`clap`、`tada`、`hugs`、`thinking`、`sob`、`mouse` 之一；每人一个，已有就替换；不能回应自己的楼层。从群里收录的带 `source` 和 `created_at`（api.md 2.5 节）",
      request: {
        params: IdParam,
        body: jsonBody(ReactionBody),
      },
      responses: changed,
    }),
    async (c) => {
      const { emoji, source, created_at } = c.req.valid("json");
      const viewer = authorizePosting(c, source !== undefined);
      await react(
        actorOf(c, viewer),
        viewer,
        reachOf(viewer, c.var.token),
        c.req.valid("param").id,
        emoji,
        source && { source, created_at },
      );
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute(may.act, {
      method: "delete",
      path: "/posts/{id}/reaction",
      summary: "取消自己的表情回应",
      request: { params: IdParam },
      responses: changed,
    }),
    async (c) => {
      const { viewer } = c.var;
      const id = c.req.valid("param").id;
      await react(actorOf(c, viewer), viewer, reachOf(viewer, c.var.token), id, null);
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute(may.guest, {
      method: "get",
      path: "/posts/{id}/reactions",
      summary: "谁回应了什么，最近的在前",
      description: "每次 50 个。可按 `emoji` 筛选，`cursor` 翻页",
      request: {
        params: IdParam,
        query: z.object({
          emoji: z.enum(REACTIONS).optional(),
          cursor: z.coerce.number().int().min(0).default(0),
        }),
      },
      responses: {
        200: jsonResponse(
          "回应",
          pageOf(z.object({ user: UserBriefSchema, emoji: z.string(), created_at: z.number() })),
        ),
        404: errorResponse("回复不存在"),
      },
    }),
    async (c) => {
      const { emoji, cursor } = c.req.valid("query");
      const reach = reachOf(c.var.viewer, c.var.token);
      const page = await listReactions(reach, c.req.valid("param").id, emoji, cursor);
      return c.json(
        {
          items: page.items.map((r) => ({ ...r, created_at: unix(r.created_at) })),
          next_cursor: page.next === null ? null : String(page.next),
        },
        200,
      );
    },
  )
  .openapi(
    createRoute(may.archive, {
      method: "put",
      path: "/posts/{id}/boost",
      summary: "留下或修改自己在这一层的短评",
      description:
        "`{ body }`，不超过 16 个字（emoji 算一个），首尾空白去掉；返回这条短评。从群里收录的带 `source` 和 `created_at`（api.md 2.5 节）",
      request: {
        params: IdParam,
        body: jsonBody(
          z.object({ body: BoostBody, ...archived }).refine(createdWithSource, CREATED_WITH_SOURCE),
        ),
      },
      responses: {
        200: jsonResponse("短评", BoostSchema),
        403: errorResponse("不是成员"),
        404: errorResponse("回复不存在"),
      },
    }),
    async (c) => {
      const { body, source, created_at } = c.req.valid("json");
      const viewer = authorizePosting(c, source !== undefined);
      const reach = reachOf(viewer, c.var.token);
      const boost = await setBoost(
        actorOf(c, viewer),
        viewer,
        reach,
        c.req.valid("param").id,
        body,
        source && { source, created_at },
      );
      return c.json(boostJson(boost), 200);
    },
  )
  .openapi(
    createRoute(may.act, {
      method: "delete",
      path: "/posts/{id}/boost",
      summary: "删除自己在这一层的短评",
      request: { params: IdParam },
      responses: { 204: { description: "已删除" }, 404: errorResponse("没有留过短评") },
    }),
    async (c) => {
      const { viewer } = c.var;
      await deleteOwnBoost(actorOf(c, viewer), viewer, c.req.valid("param").id);
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute(may.guest, {
      method: "get",
      path: "/posts/{id}/boosts",
      summary: "这一层的全部短评，先留的在前",
      description: "楼层列表里每层只带前 6 条",
      request: { params: IdParam },
      responses: {
        200: jsonResponse("短评", z.object({ items: z.array(BoostSchema) })),
        404: errorResponse("回复不存在"),
      },
    }),
    async (c) => {
      const reach = reachOf(c.var.viewer, c.var.token);
      const boosts = await listBoosts(reach, c.req.valid("param").id);
      return c.json({ items: boosts.map(boostJson) }, 200);
    },
  )
  .openapi(
    createRoute(may.moderate, {
      method: "delete",
      path: "/boosts/{id}",
      summary: "删除任意短评",
      description: "可附 `{ reason }`，和短评原文一起记进操作日志",
      request: {
        params: IdParam,
        body: {
          required: false,
          content: {
            "application/json": {
              schema: z.object({ reason: z.string().trim().max(200).optional() }),
            },
          },
        },
      },
      responses: {
        204: { description: "已删除" },
        403: errorResponse("不是版主"),
        404: errorResponse("短评不存在"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      await removeBoost(actorOf(c, viewer), c.req.valid("param").id, c.req.valid("json").reason);
      return c.body(null, 204);
    },
  );
