import { z } from "@hono/zod-openapi";
import { reachOf } from "../../platform/access.ts";
import { createRouter, errorResponse, IdParam, jsonBody } from "../../platform/http.ts";
import { createRoute, may } from "../../platform/route.ts";
import { recordReading, setBookmark, setNotifyLevel } from "./reading.ts";
import { NOTIFY_LEVELS } from "./types.ts";

export const readingRoutes = createRouter()
  .openapi(
    createRoute(may.onWeb.read, {
      method: "post",
      path: "/threads/{id}/read",
      summary: "记录阅读",
      description:
        "`{ floors: [[1, 20], [480, 495]], seconds: 95 }`，读过的楼层区间（含两端）并入已读，超出楼层数的部分不算；自己看不到的楼层（待审核、已隐藏），读过它后面的一楼或者读到能看到的最后一楼时一并算读过，但不计入阅读统计；`seconds` 计入阅读时间，单次最多算 120 秒，也不超过距上次上报或访问过去的秒数。说的是新读到的楼层的通知（回复、@、新楼层、新帖这几类）一并标为已读。只有网页上报，见总体设计 §8.9，bot 调用返回 `403`；AI 助手在浏览器里读的不记",
      request: {
        params: IdParam,
        body: jsonBody(
          z.object({
            floors: z
              .array(
                z
                  .tuple([z.number().int().min(1), z.number().int().min(1)])
                  .refine(([from, to]) => from <= to, "区间的起点不能大于终点"),
              )
              .max(100)
              .meta({ description: "楼层区间，含两端，例如 [[1, 20], [480, 495]]" }),
            seconds: z.number().int().min(0).max(3600),
          }),
        ),
      },
      responses: {
        204: { description: "已记录" },
        401: errorResponse("未登录"),
        404: errorResponse("帖子不存在"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      // What an Agent reads in a browser the person hasn't, as with a token (design §6.7).
      if (viewer.by === "agent") return c.body(null, 204);
      const { floors, seconds } = c.req.valid("json");
      const reach = reachOf(viewer, c.var.token);
      await recordReading(viewer, reach, c.req.valid("param").id, floors, seconds);
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute(may.act, {
      method: "put",
      path: "/threads/{id}/bookmark",
      summary: "收藏帖子",
      description: "已经收藏的不变，收藏列表里的位置也不变",
      request: { params: IdParam },
      responses: { 204: { description: "已收藏" }, 404: errorResponse("帖子不存在") },
    }),
    async (c) => {
      const { viewer } = c.var;
      await setBookmark(viewer, reachOf(viewer, c.var.token), c.req.valid("param").id, true);
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute(may.act, {
      method: "delete",
      path: "/threads/{id}/bookmark",
      summary: "取消收藏帖子",
      request: { params: IdParam },
      responses: { 204: { description: "已取消" }, 404: errorResponse("帖子不存在") },
    }),
    async (c) => {
      const { viewer } = c.var;
      await setBookmark(viewer, reachOf(viewer, c.var.token), c.req.valid("param").id, false);
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute(may.act, {
      method: "put",
      path: "/threads/{id}/subscription",
      summary: "设置帖子的关注级别",
      description:
        "`{ level }`，`watching` 每个新楼层都通知，`normal` 回复我、@我时通知，`muted` 都不通知；没设置过是 `normal`，发帖的人是 `watching`",
      request: { params: IdParam, body: jsonBody(z.object({ level: z.enum(NOTIFY_LEVELS) })) },
      responses: { 204: { description: "已设置" }, 404: errorResponse("帖子不存在") },
    }),
    async (c) => {
      const { viewer } = c.var;
      const { id } = c.req.valid("param");
      await setNotifyLevel(viewer, reachOf(viewer, c.var.token), id, c.req.valid("json").level);
      return c.body(null, 204);
    },
  );
