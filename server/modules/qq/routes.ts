import { z } from "@hono/zod-openapi";
import { AppError } from "../../platform/errors.ts";
import {
  createRouter,
  errorResponse,
  jsonResponse,
  UnixSecondsParam,
} from "../../platform/http.ts";
import { createRoute, may } from "../../platform/route.ts";
import { findLink, newAnswers } from "./service.ts";

const MessageParams = z.object({
  chat_type: z.enum(["group", "private"]),
  chat_id: z.coerce.number().int().positive(),
  message_id: z.coerce.number().int(),
});

const LinkSchema = z
  .object({
    thread_id: z.number(),
    post_id: z.number(),
  })
  .openapi("MessageLink");

const AnswersSchema = z
  .object({
    items: z.array(
      z.object({
        thread: z.object({
          id: z.number(),
          title: z.string(),
          created_at: z.number().meta({ description: "Unix 秒；收录的提问是在群里问的时间" }),
        }),
        asker: z.object({ id: z.number(), display_name: z.string(), qq: z.number() }),
        source: z
          .object({ chat_id: z.number(), message_id: z.number() })
          .meta({ description: "主楼整理自的第一条群消息" }),
        count: z.number().meta({ description: "新回答几条" }),
        url: z.string().meta({ description: "第一条新回答" }),
      }),
    ),
  })
  .openapi("NewAnswers");

export const qqRoutes = createRouter()
  .openapi(
    createRoute(may.bot.read, {
      method: "get",
      path: "/bot/messages/{chat_type}/{chat_id}/{message_id}",
      summary: "某条 QQ 消息收录在哪一层",
      description: "`{ thread_id, post_id }`；没有收录时返回 `404 message_not_linked`",
      request: { params: MessageParams },
      responses: {
        200: jsonResponse("对应的内容", LinkSchema),
        403: errorResponse("token 没有 read 范围"),
        404: errorResponse("这条消息没有对应的论坛内容"),
      },
    }),
    async (c) => {
      const link = await findLink(c.req.valid("param"));
      if (!link) throw new AppError(404, "message_not_linked", "这条消息没有对应的论坛内容");
      return c.json(link, 200);
    },
  )
  .openapi(
    createRoute(may.bot.read, {
      method: "get",
      path: "/bot/answers",
      summary: "收录的提问在论坛上有了哪些新回答，给插件提醒提问的人",
      description:
        "总体设计 §8.6。`since`、`until`（Unix 秒，算 `[since, until)` 里发的回复，`until` 默认现在）。返回 `{ items }`，一个帖子一项：`thread`（`id`、`title`、`created_at`：发帖时间，收录的提问就是在群里问的时间）、`asker`（楼主，`{ id, display_name, qq }`）、`source`（主楼整理自的第一条群消息：`chat_id`、`message_id`）、`count`（新回答几条）、`url`（第一条新回答）。帖子要是问答帖，楼主没有匿名，主楼整理自群消息，帖子公开，所在版块的阅读门槛是访客或成员；回答要是公开的、在论坛上写的（`via` 不是 `qq`），不是楼主自己写的，匿名的也算。楼主已经冻结，或者在论坛上读过了每一条新回答的，不返回",
      request: {
        query: z.object({
          since: UnixSecondsParam.meta({ description: "Unix 秒" }),
          until: UnixSecondsParam.optional().meta({
            description: "算 [since, until) 里发的回复，Unix 秒，默认现在",
          }),
        }),
      },
      responses: {
        200: jsonResponse("新回答", AnswersSchema),
        403: errorResponse("token 没有 read 范围"),
      },
    }),
    async (c) => {
      const { since, until } = c.req.valid("query");
      const items = await newAnswers(
        new Date(since * 1000),
        until === undefined ? new Date() : new Date(until * 1000),
      );
      return c.json({ items }, 200);
    },
  );
