import { createRoute, z } from "@hono/zod-openapi";
import { reachOf } from "../../platform/access.ts";
import {
  actorOf,
  authorize,
  can,
  createRouter,
  errorResponse,
  IntParam,
} from "../../platform/http.ts";
import { setAnswer } from "./answers.ts";
import { threadDetailJson, threadResponse } from "./routes.ts";

const AnswerParams = z.object({ id: IntParam, post: IntParam });

export const answerRoutes = createRouter()
  .openapi(
    createRoute({
      method: "put",
      path: "/threads/{id}/answers/{post}",
      summary:
        "采纳一层回答：问答帖子里公开、没删的回复，可以采纳几层；已经采纳的不变。回答的人收到通知，产生 thread.solved 事件",
      request: { params: AnswerParams },
      responses: {
        200: threadResponse,
        400: errorResponse("不是问答帖子，或者这一层不能采纳"),
        403: errorResponse("不是楼主或版主，或者帖子已锁定"),
        404: errorResponse("帖子不存在"),
      },
    }),
    async (c) => {
      const viewer = authorize(c, "act");
      const { id, post } = c.req.valid("param");
      const thread = await setAnswer(
        actorOf(c, viewer),
        viewer,
        can(c, "moderate"),
        reachOf(viewer, c.var.token),
        id,
        post,
        true,
      );
      return c.json(threadDetailJson(thread, true), 200);
    },
  )
  .openapi(
    createRoute({
      method: "delete",
      path: "/threads/{id}/answers/{post}",
      summary: "取消采纳这一层；没采纳的不变",
      request: { params: AnswerParams },
      responses: {
        200: threadResponse,
        400: errorResponse("不是问答帖子，或者这一层不在帖子里"),
        403: errorResponse("不是楼主或版主，或者帖子已锁定"),
        404: errorResponse("帖子不存在"),
      },
    }),
    async (c) => {
      const viewer = authorize(c, "act");
      const { id, post } = c.req.valid("param");
      const thread = await setAnswer(
        actorOf(c, viewer),
        viewer,
        can(c, "moderate"),
        reachOf(viewer, c.var.token),
        id,
        post,
        false,
      );
      return c.json(threadDetailJson(thread, true), 200);
    },
  );
