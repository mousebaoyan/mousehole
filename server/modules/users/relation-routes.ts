import { createRoute, z } from "@hono/zod-openapi";
import { isMember } from "../../platform/access.ts";
import { AppError } from "../../platform/errors.ts";
import {
  authorize,
  createRouter,
  errorResponse,
  jsonResponse,
  pageOf,
  unix,
} from "../../platform/http.ts";
import {
  assertRelationsShown,
  listPeople,
  RELATION_LISTS,
  setEndorsement,
  setFollow,
} from "./relations.ts";
import { UserParam } from "./routes.ts";
import { UserBriefSchema } from "./schemas.ts";
import { findUserId } from "./service.ts";

const changed = {
  204: { description: "已更新" },
  400: errorResponse("是自己"),
  403: errorResponse("不是成员"),
  404: errorResponse("用户不存在"),
};

export const relationRoutes = createRouter()
  .openapi(
    createRoute({
      method: "get",
      path: "/users/{user}/relations",
      summary:
        "TA 关注的人（following）、TA 的粉丝（followers）、TA 认可的人（endorsing）、认可 TA 的人（endorsers），最新的在前，每页 50 个",
      request: {
        params: UserParam,
        query: z.object({
          list: z.enum(RELATION_LISTS),
          cursor: z.coerce.number().int().optional().meta({ description: "已经列出的人数" }),
        }),
      },
      responses: {
        200: jsonResponse(
          "关掉了公开的人不在名单里",
          pageOf(z.object({ user: UserBriefSchema, created_at: z.number() })),
        ),
        403: errorResponse("不是成员，或者 TA 没有公开（relations_hidden）"),
        404: errorResponse("用户不存在"),
      },
    }),
    async (c) => {
      const viewer = authorize(c, "read");
      if (!isMember(viewer, c.var.token)) throw new AppError(403, "forbidden", "仅成员可查看");
      const userId = await findUserId(c.req.valid("param").user);
      await assertRelationsShown(viewer.id, userId);
      const { list, cursor } = c.req.valid("query");
      const page = await listPeople(userId, list, cursor ?? 0);
      return c.json(
        {
          items: page.items.map((p) => ({ user: p.user, created_at: unix(p.created_at) })),
          next_cursor: page.next === null ? null : String(page.next),
        },
        200,
      );
    },
  )
  .openapi(
    createRoute({
      method: "put",
      path: "/users/{user}/follow",
      summary: "关注某人：TA 发新帖时通知我",
      request: { params: UserParam },
      responses: changed,
    }),
    async (c) => {
      await setFollow(authorize(c, "act"), c.req.valid("param").user, true);
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute({
      method: "delete",
      path: "/users/{user}/follow",
      summary: "取消关注",
      request: { params: UserParam },
      responses: changed,
    }),
    async (c) => {
      await setFollow(authorize(c, "act"), c.req.valid("param").user, false);
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute({
      method: "put",
      path: "/users/{user}/endorsement",
      summary: "认可某人的帮助；每人对每人一次",
      request: { params: UserParam },
      responses: changed,
    }),
    async (c) => {
      await setEndorsement(authorize(c, "act"), c.req.valid("param").user, true);
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute({
      method: "delete",
      path: "/users/{user}/endorsement",
      summary: "撤回认可",
      request: { params: UserParam },
      responses: changed,
    }),
    async (c) => {
      await setEndorsement(authorize(c, "act"), c.req.valid("param").user, false);
      return c.body(null, 204);
    },
  );
