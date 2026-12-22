import { z } from "@hono/zod-openapi";
import { isMember } from "../../platform/access.ts";
import { AppError } from "../../platform/errors.ts";
import { createRouter, errorResponse, IntParam, jsonResponse, unix } from "../../platform/http.ts";
import { createRoute, may, only } from "../../platform/route.ts";
import { UserBriefSchema } from "../users/schemas.ts";
import { userBriefs } from "../users/service.ts";
import { PERIODS, REASONS } from "./rules.ts";
import { coinBalance, leaderboard, listLedger } from "./service.ts";

const EntrySchema = z
  .object({
    amount: z.number().meta({ description: "挣为正、花为负" }),
    reason: z.enum(REASONS).meta({
      description:
        "check_in 签到、liked 获赞、accepted 回复被采纳、bounty 回答悬赏、question 发问答帖、look 兑换动态版",
    }),
    day: z
      .string()
      .meta({ description: "北京时间的日期 YYYY-MM-DD：挣的是算的那天，花的是花的那天" }),
    created_at: z.number(),
    thread: z
      .object({ id: z.number(), title: z.string() })
      .nullable()
      .meta({ description: "发的问答帖，或者回答的悬赏" }),
    look: z
      .object({ kind: z.string(), key: z.string() })
      .nullable()
      .meta({ description: "兑换的动态版" }),
  })
  .openapi("CoinEntry");

export const coinsRoutes = createRouter()
  .openapi(
    createRoute(may.read, {
      method: "get",
      path: "/me/coins",
      summary: "鼠币余额和明细，最新的在前",
      description: "总体设计 §8.17，每页 50 条，另带余额 `coins`",
      request: { query: z.object({ cursor: IntParam.optional() }) },
      responses: {
        200: jsonResponse(
          "余额和明细",
          z.object({
            coins: z.number(),
            items: z.array(EntrySchema),
            next_cursor: z.string().nullable(),
          }),
        ),
        401: errorResponse("没有登录"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      const page = await listLedger(viewer.id, c.req.valid("query").cursor);
      return c.json(
        {
          coins: await coinBalance(viewer.id),
          items: page.rows.map((r) => ({
            amount: r.amount,
            reason: r.reason,
            day: r.day,
            created_at: unix(r.created_at),
            thread:
              r.thread_id !== null && r.title !== null ? { id: r.thread_id, title: r.title } : null,
            look:
              r.look_kind !== null && r.look_key !== null
                ? { kind: r.look_kind, key: r.look_key }
                : null,
          })),
          next_cursor: page.next_cursor,
        },
        200,
      );
    },
  )
  .openapi(
    createRoute(only("成员", may.read), {
      method: "get",
      path: "/coins/leaderboard",
      summary: "鼠币排行榜",
      description:
        "总体设计 §8.17。`period` 为 `week`（默认，本周一起）、`month`（本月 1 日起）或 `all`，按北京时间；前 50 名 `{ items: [{ user, earned }] }`，`earned` 是这段时间挣到的鼠币，`user` 同楼层里的用户；不含 bot 和冻结的账号",
      request: {
        query: z.object({
          period: z.enum(PERIODS).default("week").meta({
            description: "week 本周一起、month 本月 1 日起、all 总榜，北京时间",
          }),
        }),
      },
      responses: {
        200: jsonResponse(
          "排行榜",
          z.object({
            items: z.array(z.object({ user: UserBriefSchema, earned: z.number() })),
          }),
        ),
        403: errorResponse("不是成员"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      if (!isMember(viewer, c.var.token)) throw new AppError(403, "forbidden", "仅成员可查看");
      const rows = await leaderboard(c.req.valid("query").period);
      const user = await userBriefs(rows.map((r) => r.user_id));
      return c.json({ items: rows.map((r) => ({ user: user(r.user_id), earned: r.earned })) }, 200);
    },
  );
