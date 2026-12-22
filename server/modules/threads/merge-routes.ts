import { z } from "@hono/zod-openapi";
import {
  actorOf,
  createRouter,
  errorResponse,
  IdParam,
  Int,
  jsonBody,
  jsonResponse,
  readerOf,
} from "../../platform/http.ts";
import { createRoute, may } from "../../platform/route.ts";
import { mergeThread, renumberThread } from "./merges.ts";

export const mergeRoutes = createRouter()
  .openapi(
    createRoute(may.moderate, {
      method: "post",
      path: "/threads/{id}/merge",
      summary: "把这个帖子并进另一个",
      description:
        "总体设计 §8.20。`{ into, title?, board?, tags?, kind? }`，`into` 是留下的帖子，其余是合并后留下的帖子的设置，不带的保持它原来的；`tags` 不带时是两边的合起来，超过 5 个返回 `400`；`kind` 是 `discussion` 或 `question`。两个帖子有一个不能合并的（类型、匿名、不公开、已删除，或者是同一个）返回 `400`。返回 `{ thread_id, floor }`：留下的帖子和被并帖的主楼现在在第几楼",
      request: {
        params: IdParam,
        body: jsonBody(
          z.object({
            into: Int,
            title: z.string().trim().min(4).max(80).optional(),
            board: z.string().optional(),
            tags: z
              .array(z.string())
              .transform((t) => [...new Set(t)])
              .optional(),
            kind: z.enum(["discussion", "question"]).optional(),
          }),
        ),
      },
      responses: {
        200: jsonResponse(
          "留下的帖子，和被合并的帖子的主楼现在的楼层号",
          z.object({ thread_id: z.number(), floor: z.number() }),
        ),
        400: errorResponse("有一个帖子不能合并，是同一个帖子，或者标签超过 5 个、不存在"),
        403: errorResponse("不是版主"),
        404: errorResponse("帖子或版块不存在"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      const merged = await mergeThread(
        actorOf(c, viewer),
        viewer,
        readerOf(c),
        c.req.valid("param").id,
        c.req.valid("json"),
      );
      return c.json(merged, 200);
    },
  )
  .openapi(
    createRoute(may.moderate, {
      method: "post",
      path: "/threads/{id}/renumber",
      summary: "按发的时间重排楼层号",
      description: "总体设计 §8.20，主楼还是 1 楼。返回 `{ moved }`，换了号的层数",
      request: { params: IdParam },
      responses: {
        200: jsonResponse("换了号的层数", z.object({ moved: z.number() })),
        403: errorResponse("不是版主"),
        404: errorResponse("帖子不存在"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      const moved = await renumberThread(actorOf(c, viewer), readerOf(c), c.req.valid("param").id);
      return c.json({ moved }, 200);
    },
  );
