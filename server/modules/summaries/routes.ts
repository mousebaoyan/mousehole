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
} from "../../platform/http.ts";
import { createRoute, may } from "../../platform/route.ts";
import { dueSummaries, saveSummary, setSummaryDisabled, summarySource } from "./service.ts";
import { THREAD_KINDS } from "../threads/types.ts";

const ThreadParam = z.object({ thread: IntParam });

const PointSchema = z.object({
  text: z.string().trim().min(1).max(80),
  floors: z.array(z.number().int()).min(1).max(5),
});

export const summariesRoutes = createRouter()
  .openapi(
    createRoute(may.bot.read, {
      method: "get",
      path: "/bot/summaries/due",
      summary: "该写 AI 总结的帖子，最近有动静的在前",
      description:
        "总体设计 §8.18。`limit`（1–50，默认 10）。返回 `{ items: [{ thread_id, replies }] }`；后台关着 AI 总结时为空",
      request: { query: z.object({ limit: z.coerce.number().int().min(1).max(50).default(10) }) },
      responses: {
        200: jsonResponse(
          "帖子",
          z.object({
            items: z.array(
              z.object({
                thread_id: z.number(),
                replies: z.number().meta({ description: "现在的回复数" }),
              }),
            ),
          }),
        ),
      },
    }),
    async (c) => {
      return c.json({ items: await dueSummaries(c.req.valid("query").limit) }, 200);
    },
  )
  .openapi(
    createRoute(may.bot.read, {
      method: "get",
      path: "/bot/summaries/{thread}/source",
      summary: "写 AI 总结用的内容",
      description:
        '`thread`（`id`、`kind`、`title`、`board`（版块名）、`tags`、`positioning`：是不是保研定位帖）、`replies`（现在的回复数，推送时带回来）、`posts`：公开、没删的楼层，按楼层号排，每层 `{ floor, op, accepted, likes, text }`，`op` 是不是楼主写的，`text` 是正文的纯文字，图片写成"[图片]"，最多 1000 个字。不带名字，也不带投票的结果。帖子不该写总结时返回 `404`',
      request: { params: ThreadParam },
      responses: {
        200: jsonResponse(
          "帖子和楼层",
          z.object({
            thread: z.object({
              id: z.number(),
              kind: z.enum(THREAD_KINDS),
              title: z.string(),
              board: z.string().meta({ description: "版块名" }),
              tags: z.array(z.string()),
              positioning: z.boolean().meta({ description: "保研定位帖" }),
            }),
            replies: z.number().meta({ description: "现在的回复数，推送总结时带回来" }),
            posts: z.array(
              z.object({
                floor: z.number(),
                op: z.boolean().meta({ description: "楼主写的" }),
                accepted: z.boolean(),
                likes: z.number(),
                text: z
                  .string()
                  .meta({ description: "正文的纯文字，图片写成[图片]，最多 1000 个字" }),
              }),
            ),
          }),
        ),
        404: errorResponse("帖子不存在、不公开、是抽奖帖，或者总结被版主关闭了"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      const source = await summarySource(c.req.valid("param").thread, reachOf(viewer, c.var.token));
      return c.json(source, 200);
    },
  )
  .openapi(
    createRoute(may.bot.moderate, {
      method: "put",
      path: "/bot/summaries/{thread}",
      summary: "推送写好的 AI 总结",
      description:
        "`{ lead, points, replies }`，`lead` 最多 80 个字，`points` 1–5 条，每条 `{ text, floors }`，`text` 最多 80 个字，`floors` 1–5 个这个帖子里有的楼层号；`replies` 是取内容时的回复数。覆盖原来的；取内容之后有新回复，或者有楼层被删除、隐藏，返回 `409 summary_outdated`，重新取内容再写；这个帖子的总结被版主关闭了返回 `409 summary_disabled`，后台关着 AI 总结返回 `403`",
      request: {
        params: ThreadParam,
        body: jsonBody(
          z.object({
            lead: z.string().trim().min(1).max(80),
            points: z.array(PointSchema).min(1).max(5),
            replies: z.number().int().min(0).meta({ description: "取内容时的回复数" }),
          }),
        ),
      },
      responses: {
        204: { description: "已保存" },
        400: errorResponse("引用的楼层不在这个帖子里"),
        403: errorResponse("后台关着 AI 总结"),
        404: errorResponse("帖子不存在、不公开或是抽奖帖"),
        409: errorResponse(
          "版主关闭了这个帖子的总结（summary_disabled），或者生成期间有新回复，或有楼层被删除、隐藏（summary_outdated）",
        ),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      await saveSummary(actorOf(c, viewer), c.req.valid("param").thread, c.req.valid("json"));
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute(may.moderate, {
      method: "patch",
      path: "/threads/{id}/summary",
      summary: "关闭或恢复这个帖子的 AI 总结",
      description: "`{ disabled }`。关闭时删掉已有的总结，之后不再写；恢复后按规则重写。记操作日志",
      request: {
        params: IdParam,
        body: jsonBody(z.object({ disabled: z.boolean() })),
      },
      responses: { 204: { description: "已修改" }, 403: errorResponse("不是版主") },
    }),
    async (c) => {
      const { viewer } = c.var;
      await setSummaryDisabled(
        actorOf(c, viewer),
        c.req.valid("param").id,
        c.req.valid("json").disabled,
      );
      return c.body(null, 204);
    },
  );
