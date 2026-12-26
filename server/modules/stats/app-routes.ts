import { z } from "@hono/zod-openapi";
import { isoDay } from "../../platform/beijing.ts";
import { AppError } from "../../platform/errors.ts";
import {
  createRouter,
  errorResponse,
  jsonBody,
  jsonResponse,
  UnixSeconds,
} from "../../platform/http.ts";
import { rateLimit } from "../../platform/rate-limit.ts";
import { createRoute, may } from "../../platform/route.ts";
import { appOf } from "../auth/device.ts";
import { UserBriefSchema } from "../users/schemas.ts";
import { userBriefs } from "../users/service.ts";
import { forgetAppDays, getAppStats, recordAppDay } from "./app.ts";
import { APP_DAYS } from "./recording.ts";
import { Range } from "./routes.ts";

const DAY_MS = 86_400_000;

// Words of the app's own, so that nothing someone wrote or looked for can be one.
const Name = z.string().regex(/^[a-z][a-z_]{0,29}(?:\.[a-z][a-z_]{0,29}){0,2}$/);
const most = (entries: number) => (record: object) => Object.keys(record).length <= entries;

const AppDaySchema = z.object({
  version: z
    .string()
    .regex(/^\d{1,4}\.\d{1,4}\.\d{1,4}$/)
    .meta({ description: "那天用的版本；更新当天新旧版本分开发" }),
  counts: z
    .record(Name, z.number().int().min(0).max(1_000_000))
    .refine(most(200))
    .meta({ description: "每件事几次，名字由 App 定，如 `page.thread`" }),
  times: z
    .record(Name, z.array(z.number().int().min(0).max(10_000_000)).max(100))
    .refine(most(60))
    .meta({ description: "每一次用了多久，如 `start` 是启动的毫秒数，`reminder` 是提醒晚了几秒" }),
  switches: z.array(Name).max(60).meta({ description: "现在打开着的开关和设置" }),
  crashes: z
    .array(
      z.object({
        at: UnixSeconds,
        frozen: z.boolean().meta({ description: "`true` 是没有响应，`false` 是闪退" }),
        trace: z.string().max(6000).meta({ description: "异常的种类和代码位置，不带它的说明" }),
      }),
    )
    .max(10),
});

export const appStatsRoutes = createRouter()
  .openapi(
    createRoute(may.onWeb.act, {
      method: "put",
      path: "/me/phone/days/{day}",
      summary: "这台手机一天的使用数据",
      description:
        "总体设计 §6.8，鼠兜用。记在当前会话上，同一天、同一个版本的再发来就换掉。只收次数、用时、开关和闪退的代码位置",
      request: {
        params: z.object({
          day: z.iso.date().meta({ description: "北京时间，YYYY-MM-DD，最近 90 天的" }),
        }),
        body: jsonBody(AppDaySchema),
      },
      responses: {
        204: { description: "已记下" },
        400: errorResponse("不是鼠兜发来的，或者日期不在最近 90 天"),
        401: errorResponse("未登录"),
        403: errorResponse("不是成员"),
        429: errorResponse("过于频繁"),
      },
    }),
    async (c) => {
      const { sessionId, viewer } = c.var;
      const { day } = c.req.valid("param");
      const phone = appOf(c.req.header("user-agent"));
      if (phone === null || sessionId === null) {
        throw new AppError(400, "invalid_request", "仅接收鼠兜的使用数据");
      }
      // A phone's clock may be off; a day it is wrong about isn't kept.
      const now = Date.now();
      if (
        day <= isoDay(new Date(now - APP_DAYS * DAY_MS)) ||
        day > isoDay(new Date(now + DAY_MS))
      ) {
        throw new AppError(400, "invalid_request", "日期不在最近 90 天内");
      }
      rateLimit(`app-day:${viewer.id}`, 60, 3600_000);
      await recordAppDay({ userId: viewer.id, sessionId }, phone, day, c.req.valid("json"));
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute(may.onWeb.act, {
      method: "delete",
      path: "/me/phone/days",
      summary: "删除自己的使用数据",
      description: "总体设计 §6.8，在鼠兜里关掉「发送使用数据」时用；所有手机发来的都删",
      responses: {
        204: { description: "已删除" },
        401: errorResponse("未登录"),
        403: errorResponse("不是成员"),
      },
    }),
    async (c) => {
      await forgetAppDays(c.var.viewer.id);
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute(may.onWeb.admin, {
      method: "get",
      path: "/admin/stats/app",
      summary: "数据页的鼠兜",
      description:
        "总体设计 §10.1，按北京时间。`days` 是逐天的，先是前一段同样长的时间，再是这一段；`phones` 是成员用过的每台手机，最近用过的在前；其余是手机发来的使用数据合起来的",
      request: { query: z.object({ range: Range }) },
      responses: {
        200: jsonResponse(
          "谁在用，用得怎么样",
          z.object({
            days: z.array(
              z.object({
                day: z.string().meta({ description: "YYYY-MM-DD" }),
                members: z.number().meta({ description: "用过的成员" }),
                guests: z.number().meta({ description: "用过的访客，按 IP + User-Agent" }),
              }),
            ),
            members: z
              .object({ now: z.number(), before: z.number() })
              .meta({ description: "这一段和前一段用过的成员数" }),
            phones: z.array(
              z.object({
                user: UserBriefSchema,
                phone: z.string(),
                android: z.string(),
                version: z.string().meta({ description: "最近一次用的 App 版本" }),
                last_day: z.string(),
                days: z.number().meta({ description: "这一段用过几天" }),
                told: z
                  .object({
                    rang: z.number().meta({ description: "响过的截止提醒" }),
                    late: z.number().meta({ description: "其中晚了 10 分钟以上的" }),
                    latest: z.number().nullable().meta({ description: "最晚的一次晚了几秒" }),
                    watched: z.number().meta({ description: "检查过几次后台连接还在不在" }),
                    cut_off: z
                      .number()
                      .meta({
                        description: "其中已经断开的：手机结束了它，或者本人清理以后没有恢复",
                      }),
                    crashes: z.number().meta({ description: "闪退和没有响应" }),
                    switches: z.array(z.string()).meta({ description: "打开着的开关和设置" }),
                  })
                  .nullable()
                  .meta({ description: "没有发来使用数据的为 null" }),
              }),
            ),
            counts: z
              .array(z.object({ name: z.string(), count: z.number(), people: z.number() }))
              .meta({ description: "每件事几次、有几个人，多的在前" }),
            times: z
              .array(
                z.object({
                  name: z.string(),
                  version: z.string().nullable().meta({
                    description: "启动（`start`）另外按版本分；`null` 是所有版本合起来",
                  }),
                  count: z.number(),
                  median: z.number(),
                  slow: z.number().meta({ description: "最慢的一成比这更久" }),
                }),
              )
              .meta({ description: "每件事用了多久" }),
            crashes: z
              .array(
                z.object({
                  version: z.string(),
                  frozen: z.boolean(),
                  trace: z.string(),
                  count: z.number(),
                  last_at: z.number(),
                  users: z.array(UserBriefSchema),
                  phones: z.array(z.string()),
                }),
              )
              .meta({ description: "闪退和没有响应，同一处合成一条，最近的在前，最多 30 条" }),
          }),
        ),
        403: errorResponse("不是管理员，或者不是在网页上"),
      },
    }),
    async (c) => {
      const { phones, crashes, ...stats } = await getAppStats(c.req.valid("query").range);
      const user = await userBriefs([
        ...phones.map((p) => p.user_id),
        ...crashes.flatMap((crash) => crash.user_ids),
      ]);
      return c.json(
        {
          ...stats,
          phones: phones.map(({ user_id, ...p }) => ({ user: user(user_id), ...p })),
          crashes: crashes.map(({ user_ids, ...crash }) => ({
            ...crash,
            users: user_ids.map(user),
          })),
        },
        200,
      );
    },
  );
