import { createRoute, z } from "@hono/zod-openapi";
import { reachOf } from "../../platform/access.ts";
import {
  authorize,
  createRouter,
  errorResponse,
  IdParam,
  jsonBody,
  requireWeb,
} from "../../platform/http.ts";
import { recordReading, setBookmark, setNotifyLevel } from "./reading.ts";
import { NOTIFY_LEVELS } from "./types.ts";

export const readingRoutes = createRouter()
  .openapi(
    createRoute({
      method: "post",
      path: "/threads/{id}/read",
      summary:
        "记录阅读：读过的楼层区间并入已读，seconds 计入阅读时间，单次最多算 120 秒，也不超过距上次上报或访问过去的秒数",
      description: "网页批量上报，见 docs/design.md §8.9。超出帖子楼层数的部分不算",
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
        401: errorResponse("没有登录"),
        404: errorResponse("帖子不存在"),
      },
    }),
    async (c) => {
      const viewer = requireWeb(c);
      const { floors, seconds } = c.req.valid("json");
      const reach = reachOf(viewer, c.var.token);
      await recordReading(viewer, reach, c.req.valid("param").id, floors, seconds);
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute({
      method: "put",
      path: "/threads/{id}/bookmark",
      summary: "收藏帖子；已经收藏的不变",
      request: { params: IdParam },
      responses: { 204: { description: "已收藏" }, 404: errorResponse("帖子不存在") },
    }),
    async (c) => {
      const viewer = authorize(c, "act");
      await setBookmark(viewer, reachOf(viewer, c.var.token), c.req.valid("param").id, true);
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute({
      method: "delete",
      path: "/threads/{id}/bookmark",
      summary: "取消收藏",
      request: { params: IdParam },
      responses: { 204: { description: "已取消" }, 404: errorResponse("帖子不存在") },
    }),
    async (c) => {
      const viewer = authorize(c, "act");
      await setBookmark(viewer, reachOf(viewer, c.var.token), c.req.valid("param").id, false);
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute({
      method: "put",
      path: "/threads/{id}/subscription",
      summary: "关注级别：watching 每个新楼层都通知，normal 回复我、@我时通知，muted 都不通知",
      request: { params: IdParam, body: jsonBody(z.object({ level: z.enum(NOTIFY_LEVELS) })) },
      responses: { 204: { description: "已设置" }, 404: errorResponse("帖子不存在") },
    }),
    async (c) => {
      const viewer = authorize(c, "act");
      const { id } = c.req.valid("param");
      await setNotifyLevel(viewer, reachOf(viewer, c.var.token), id, c.req.valid("json").level);
      return c.body(null, 204);
    },
  );
