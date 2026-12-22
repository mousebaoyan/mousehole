import { z } from "@hono/zod-openapi";
import { reachOf } from "../../platform/access.ts";
import {
  actorOf,
  createRouter,
  errorResponse,
  IdParam,
  IntParam,
  jsonBody,
  jsonResponse,
  pageOf,
  readerOf,
} from "../../platform/http.ts";
import { createRoute, may, only } from "../../platform/route.ts";
import { BoardBriefSchema, SuggestionSchema, suggestionJson } from "./schemas.ts";
import { decideSuggestion, listSuggestions, suggestChange } from "./suggestions.ts";

export const suggestionRoutes = createRouter()
  .openapi(
    createRoute(only("L3", may.post), {
      method: "post",
      path: "/threads/{id}/suggestions",
      summary: "建议修改帖子的标题、版块和标签",
      description:
        "总体设计 §6.6。`{ title?, board?, tags?, reason? }`，`reason` 最多 100 个字；只算和现在不一样的字段，一项都没改返回 `400`。帖子要是等级比自己低的人发的（不含版主的和匿名的），版块只能选自己能发帖的；锁定的帖子返回 `403 thread_locked`；对这个帖子已有待处理的建议返回 `409 suggestion_exists`。楼主收到站内通知",
      request: {
        params: IdParam,
        body: jsonBody(
          z.object({
            title: z.string().trim().min(4).max(80).optional(),
            board: z.string().optional(),
            tags: z
              .array(z.string())
              .max(5)
              .transform((t) => [...new Set(t)])
              .optional(),
            reason: z.string().trim().max(100).optional(),
          }),
        ),
      },
      responses: {
        204: { description: "已提交" },
        400: errorResponse("一项都没改，或者标签不存在"),
        403: errorResponse("等级不够，帖子已锁定（thread_locked），或者不能移到这个版块"),
        404: errorResponse("帖子或版块不存在"),
        409: errorResponse("对这个帖子已有待处理的建议（suggestion_exists）"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      await suggestChange(
        actorOf(c, viewer),
        viewer,
        reachOf(viewer, c.var.token),
        c.req.valid("param").id,
        c.req.valid("json"),
      );
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute(only("楼主、版主", may.post), {
      method: "patch",
      path: "/suggestions/{id}",
      summary: "处理修改建议",
      description:
        "`{ status }`，`accepted` 照建议修改，`rejected` 不改；已经处理过的返回 `409 suggestion_handled`，帖子被删了返回 `404`。新标题记在主楼的编辑记录里，算提建议的人改的；记操作日志。提建议的人收到站内通知，版主处理的楼主也收到",
      request: {
        params: IdParam,
        body: jsonBody(z.object({ status: z.enum(["accepted", "rejected"]) })),
      },
      responses: {
        204: { description: "已处理" },
        403: errorResponse("不是楼主或版主，或者帖子已锁定"),
        404: errorResponse("修改建议或帖子不存在"),
        409: errorResponse("已经处理过了（suggestion_handled）"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      await decideSuggestion(
        actorOf(c, viewer),
        viewer,
        readerOf(c),
        c.req.valid("param").id,
        c.req.valid("json").status,
      );
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute(may.moderate, {
      method: "get",
      path: "/admin/suggestions",
      summary: "待处理的修改建议，最新的在前",
      description: "每页 30 条，`cursor` 是上一页最后一条的 ID。帖子删了的不列",
      request: { query: z.object({ cursor: IntParam.optional() }) },
      responses: {
        200: jsonResponse(
          "修改建议",
          pageOf(
            SuggestionSchema.extend({
              thread: z.object({
                id: z.number(),
                title: z.string(),
                board: BoardBriefSchema,
                tags: z.array(z.string()),
              }),
            }),
          ),
        ),
        403: errorResponse("不是版主"),
      },
    }),
    async (c) => {
      const page = await listSuggestions(c.req.valid("query").cursor);
      return c.json(
        {
          items: page.items.map(({ thread, ...s }) => ({ ...suggestionJson(s), thread })),
          next_cursor: page.next_cursor,
        },
        200,
      );
    },
  );
