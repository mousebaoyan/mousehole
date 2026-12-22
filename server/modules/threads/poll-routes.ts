import { z } from "@hono/zod-openapi";
import {
  actorOf,
  createRouter,
  errorResponse,
  IdParam,
  Int,
  IntParam,
  jsonBody,
  jsonResponse,
  readerOf,
  UnixSecondsParam,
  whoIs,
} from "../../platform/http.ts";
import { createRoute, may, only } from "../../platform/route.ts";
import { UserBriefSchema } from "../users/schemas.ts";
import { closePoll, getPoll, listNewPolls, listVoters, vote } from "./polls.ts";
import { pollJson, PollSchema } from "./schemas.ts";
import { getThread } from "./service.ts";

const pollResponse = jsonResponse("投票", PollSchema);

export const pollRoutes = createRouter()
  .openapi(
    createRoute(may.post, {
      method: "put",
      path: "/threads/{id}/poll/vote",
      summary: "投票、改票或撤票",
      description:
        "`{ options }`，选项 ID；再投就换掉原来的，空数组是撤票。分行投票每行最多选一项，可以只投其中几行。单选选了几项、分行投票同一行选了几项、超过 `max_choices`、选项不在这个投票里返回 `400`；投票已结束返回 `403 poll_closed`，帖子锁定返回 `403 thread_locked`，待审核或已隐藏返回 `403`；不是投票帖返回 `404 poll_not_found`。返回投票",
      request: {
        params: IdParam,
        body: jsonBody(z.object({ options: z.array(Int).max(20) })),
      },
      responses: {
        200: pollResponse,
        400: errorResponse("单选选了几项、超过最多可选的项数，或者选项不在这个投票里"),
        403: errorResponse("不是成员、被禁言、投票已结束（poll_closed）或帖子已锁定"),
        404: errorResponse("帖子不存在，或者不是投票帖"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      const thread = await getThread(c.req.valid("param").id, readerOf(c));
      await vote(actorOf(c, viewer), whoIs(c, viewer), thread.id, c.req.valid("json").options);
      return c.json(pollJson(await getPoll(thread.id, viewer.id)), 200);
    },
  )
  .openapi(
    createRoute(only("楼主、版主", may.act), {
      method: "post",
      path: "/threads/{id}/poll/close",
      summary: "提前结束投票",
      description: "已经结束的不变。返回投票",
      request: { params: IdParam },
      responses: {
        200: pollResponse,
        403: errorResponse("不是楼主或版主"),
        404: errorResponse("帖子不存在，或者不是投票帖"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      const thread = await getThread(c.req.valid("param").id, readerOf(c));
      await closePoll(actorOf(c, viewer), whoIs(c, viewer), thread.id);
      return c.json(pollJson(await getPoll(thread.id, viewer.id)), 200);
    },
  )
  .openapi(
    createRoute(only("成员", may.read), {
      method: "get",
      path: "/threads/{id}/poll/options/{option}/voters",
      summary: "投了某个选项的人，先投的在前",
      description: "`{ items }`；匿名投票，或者自己还看不到结果时返回 `403`",
      request: {
        params: IdParam.extend({ option: IntParam }),
      },
      responses: {
        200: jsonResponse("投了这一项的人", z.object({ items: z.array(UserBriefSchema) })),
        401: errorResponse("没有登录"),
        403: errorResponse("匿名投票，或者还看不到结果"),
        404: errorResponse("帖子或选项不存在，或者不是投票帖"),
      },
    }),
    async (c) => {
      const { id, option } = c.req.valid("param");
      const thread = await getThread(id, readerOf(c));
      return c.json({ items: await listVoters(thread.poll, option) }, 200);
    },
  )
  .openapi(
    createRoute(may.bot.read, {
      method: "get",
      path: "/bot/polls",
      summary: "新的投票帖，给插件每天在群里汇总",
      description:
        "总体设计 §8.6。`since`、`until`（Unix 秒，算 `[since, until)` 里发的，`until` 默认现在）。返回 `{ items }`，先发的在前，每项 `{ thread: { id, title }, voters, url }`，`voters` 是到现在投了票的人数。包括保研定位帖；帖子要公开、没锁定、还能投，所在版块的阅读门槛是访客或成员",
      request: {
        query: z.object({
          since: UnixSecondsParam.meta({ description: "Unix 秒" }),
          until: UnixSecondsParam.optional().meta({ description: "Unix 秒，默认现在" }),
        }),
      },
      responses: {
        200: jsonResponse(
          "投票帖，先发的在前",
          z.object({
            items: z.array(
              z.object({
                thread: z.object({ id: z.number(), title: z.string() }),
                voters: z.number().meta({ description: "到现在投了票的人数" }),
                url: z.string(),
              }),
            ),
          }),
        ),
      },
    }),
    async (c) => {
      const { since, until } = c.req.valid("query");
      const items = await listNewPolls(
        new Date(since * 1000),
        until === undefined ? new Date() : new Date(until * 1000),
      );
      return c.json({ items }, 200);
    },
  );
