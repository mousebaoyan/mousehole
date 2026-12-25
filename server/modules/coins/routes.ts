import { z } from "@hono/zod-openapi";
import { createRouter, errorResponse, IntParam, jsonResponse, unix } from "../../platform/http.ts";
import { createRoute, may } from "../../platform/route.ts";
import { SpanParams } from "../../platform/span.ts";
import { UserBriefSchema } from "../users/schemas.ts";
import { userBriefs } from "../users/service.ts";
import { PERIODS, REASONS } from "./rules.ts";
import { coinBalance, leaderboard, ledgerTotals, listLedger } from "./service.ts";

const ReasonSchema = z.enum(REASONS).meta({
  description:
    "check_in 签到、liked 获赞、accepted 回复被采纳、bounty 回答悬赏、question 发问答帖、look 兑换动态版",
});

const EntrySchema = z
  .object({
    amount: z.number().meta({ description: "挣为正、花为负" }),
    reason: ReasonSchema,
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
      summary: "鼠币余额和明细，最近的日子在前",
      description:
        "总体设计 §8.17，每页 50 条。`since`、`until`（Unix 秒，算 `[since, until)`）按 `day` 那天北京时间的零点筛，`reason` 只要一种。另带余额 `coins`，和这段时间里每种原因的条数和合计 `totals`，不受 `reason` 影响",
      request: {
        query: z.object({
          ...SpanParams,
          reason: ReasonSchema.optional(),
          cursor: IntParam.optional().meta({ description: "上一页最后一条的 ID" }),
        }),
      },
      responses: {
        200: jsonResponse(
          "余额和明细",
          z.object({
            coins: z.number(),
            totals: z
              .array(z.object({ reason: ReasonSchema, count: z.number(), amount: z.number() }))
              .meta({ description: "合计多的在前，花掉的为负" }),
            items: z.array(EntrySchema),
            next_cursor: z.string().nullable(),
          }),
        ),
        401: errorResponse("未登录"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      const query = c.req.valid("query");
      const [page, totals, coins] = await Promise.all([
        listLedger(viewer.id, query),
        ledgerTotals(viewer.id, query),
        coinBalance(viewer.id),
      ]);
      return c.json(
        {
          coins,
          totals,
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
    createRoute(may.member, {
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
      const rows = await leaderboard(c.req.valid("query").period);
      const user = await userBriefs(rows.map((r) => r.user_id));
      return c.json({ items: rows.map((r) => ({ user: user(r.user_id), earned: r.earned })) }, 200);
    },
  );
