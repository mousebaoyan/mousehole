import { z } from "@hono/zod-openapi";
import {
  actorOf,
  createRouter,
  errorResponse,
  IntParam,
  readerOf,
  whoIs,
} from "../../platform/http.ts";
import { createRoute, may, only } from "../../platform/route.ts";
import { setAnswer } from "./answers.ts";
import { threadDetailJson, threadResponse } from "./routes.ts";

const AnswerParams = z.object({ id: IntParam, post: IntParam });

export const answerRoutes = createRouter()
  .openapi(
    createRoute(only("楼主、版主", may.act), {
      method: "put",
      path: "/threads/{id}/answers/{post}",
      summary: "采纳一层回答",
      description:
        "总体设计 §8.1。只能是问答帖子里公开、没删的回复（不含主楼），否则 `400`；可以采纳几层，已经采纳的不变；帖子待审核或已隐藏时返回 `403`。每采纳一层，回答的人收到通知，产生 `thread.solved` 事件；锁定后只有版主能改。返回帖子详情",
      request: { params: AnswerParams },
      responses: {
        200: threadResponse,
        400: errorResponse("不是问答帖子，或者这一层不能采纳"),
        403: errorResponse("不是楼主或版主，或者帖子已锁定"),
        404: errorResponse("帖子不存在"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      const { id, post } = c.req.valid("param");
      const thread = await setAnswer(actorOf(c, viewer), viewer, readerOf(c), id, post, true);
      return c.json(threadDetailJson(thread, whoIs(c, viewer), c.var.token), 200);
    },
  )
  .openapi(
    createRoute(only("楼主、版主", may.act), {
      method: "delete",
      path: "/threads/{id}/answers/{post}",
      summary: "取消采纳这一层",
      description: "没采纳的不变。被采纳的回答被删除时也自动取消",
      request: { params: AnswerParams },
      responses: {
        200: threadResponse,
        400: errorResponse("不是问答帖子，或者这一层不在帖子里"),
        403: errorResponse("不是楼主或版主，或者帖子已锁定"),
        404: errorResponse("帖子不存在"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      const { id, post } = c.req.valid("param");
      const thread = await setAnswer(actorOf(c, viewer), viewer, readerOf(c), id, post, false);
      return c.json(threadDetailJson(thread, whoIs(c, viewer), c.var.token), 200);
    },
  );
