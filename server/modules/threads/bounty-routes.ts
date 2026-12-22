import { z } from "@hono/zod-openapi";
import { createRouter, jsonResponse, unix, UnixSecondsParam } from "../../platform/http.ts";
import { createRoute, may } from "../../platform/route.ts";
import { BOUNTY_ANSWER, BOUNTY_REPLY } from "../coins/rules.ts";
import { listBounties } from "./bounties.ts";
import { THREAD_KINDS } from "./types.ts";

export const bountyRoutes = createRouter().openapi(
  createRoute(may.bot.read, {
    method: "get",
    path: "/bot/bounties",
    summary: "开始悬赏的问题，给插件每天在群里发",
    description:
      "总体设计 §8.19。`since`、`until`（Unix 秒，算 `[since, until)` 里开始的，`until` 默认现在）。返回 `{ items, reward }`：`items` 是到现在还没有别人回复的，先开始的在前，每项 `{ thread: { id, title, kind }, board: { slug, name }, url, until }`，`until` 是悬赏的截止时间；`reward` 是奖励的鼠币，`{ reply, answer }`",
    request: {
      query: z.object({
        since: UnixSecondsParam.meta({ description: "Unix 秒" }),
        until: UnixSecondsParam.optional().meta({ description: "Unix 秒，默认现在" }),
      }),
    },
    responses: {
      200: jsonResponse(
        "悬赏的问题和奖励",
        z.object({
          items: z.array(
            z.object({
              thread: z.object({ id: z.number(), title: z.string(), kind: z.enum(THREAD_KINDS) }),
              board: z.object({ slug: z.string(), name: z.string() }),
              url: z.string(),
              until: z.number().meta({ description: "悬赏的截止时间" }),
            }),
          ),
          reward: z.object({
            reply: z.number().meta({ description: "回复得的鼠币" }),
            answer: z.number().meta({ description: "回复被采纳再得的鼠币" }),
          }),
        }),
      ),
    },
  }),
  async (c) => {
    const { since, until } = c.req.valid("query");
    const items = await listBounties(
      new Date(since * 1000),
      until === undefined ? new Date() : new Date(until * 1000),
    );
    return c.json(
      {
        items: items.map((i) => ({ ...i, until: unix(i.until) })),
        reward: { reply: BOUNTY_REPLY, answer: BOUNTY_ANSWER },
      },
      200,
    );
  },
);
