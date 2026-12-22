import { z } from "@hono/zod-openapi";
import {
  createRouter,
  errorResponse,
  jsonResponse,
  unix,
  UnixSecondsParam,
} from "../../platform/http.ts";
import { createRoute, may } from "../../platform/route.ts";
import { AnonymousSchema } from "../users/schemas.ts";
import { weeklyStats } from "./stats.ts";

const Person = z.object({
  id: z.number(),
  display_name: z.string(),
  qq: z.number().nullable(),
  avatar_url: z.string().nullable(),
});

const ThreadItem = z.object({
  thread: z.object({ id: z.number(), title: z.string(), url: z.string() }),
  board: z.object({ slug: z.string(), name: z.string() }),
  author: z.union([Person, AnonymousSchema]),
  count: z.number(),
});

const PersonItem = z.object({ user: Person, count: z.number() });

const StatsSchema = z
  .object({
    since: z.number(),
    until: z.number(),
    overview: z.object({
      threads: z.number(),
      posts: z.number().meta({ description: "新回复，含收录的" }),
      archived: z.number().meta({ description: "收录了几层" }),
      active: z.number().meta({ description: "发过内容的人数" }),
      activated: z.number().meta({ description: "第一次登录的人数" }),
      badges: z.number().meta({ description: "发出的徽章数" }),
    }),
    threads: z.object({
      most_liked: z.array(ThreadItem),
      most_replied: z.array(ThreadItem),
      most_read: z.array(ThreadItem).meta({ description: "这一周里读过它的人数" }),
    }),
    people: z.object({
      most_liked: z.array(PersonItem),
      most_accepted: z.array(PersonItem),
      most_replies: z.array(PersonItem),
    }),
    gold_badges: z.array(
      z.object({ user: Person, badge: z.object({ id: z.number(), name: z.string() }) }),
    ),
  })
  .openapi("WeeklyStats");

export const weeklyRoutes = createRouter().openapi(
  createRoute(may.bot.read, {
    method: "get",
    path: "/bot/stats/weekly",
    summary: "一周的统计，给插件排周榜图片",
    description:
      "总体设计 §8.15。`until`（Unix 秒，统计 `[until - 7 天, until)`，默认现在）。返回 `since`、`until`（统计的起止，Unix 秒），`overview`（`threads`、`posts`（含收录的）、`archived`（收录了几层）、`active`（发过内容的人数）、`activated`（第一次登录的人数）、`badges`（发出的徽章数））；`threads`：`most_liked`、`most_replied`、`most_read`，各前 5，每项 `{ thread: { id, title, url }, board, author, count }`；`people`：`most_liked`、`most_accepted`、`most_replies`，各前 5，每项 `{ user, count }`；`gold_badges`：`[{ user, badge }]`。用户对象是 `{ id, display_name, qq, avatar_url }`，匿名的楼主是匿名用户对象。只算阅读门槛为访客或成员的版块，人的榜单不算匿名的内容，bot 和站长不上榜",
    request: {
      query: z.object({
        until: UnixSecondsParam.optional().meta({
          description: "统计 [until - 7 天, until)，Unix 秒，默认现在",
        }),
      }),
    },
    responses: {
      200: jsonResponse("统计", StatsSchema),
      403: errorResponse("token 没有 read 范围"),
    },
  }),
  async (c) => {
    const { until } = c.req.valid("query");
    const stats = await weeklyStats(until === undefined ? new Date() : new Date(until * 1000));
    return c.json({ ...stats, since: unix(stats.since), until: unix(stats.until) }, 200);
  },
);
