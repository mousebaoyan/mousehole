import { z } from "@hono/zod-openapi";
import { isMember } from "../../platform/access.ts";
import { AppError } from "../../platform/errors.ts";
import { createRouter, errorResponse, jsonResponse, pageOf, unix } from "../../platform/http.ts";
import { createRoute, may, only } from "../../platform/route.ts";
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
    createRoute(only("成员", may.read), {
      method: "get",
      path: "/users/{user}/relations",
      summary: "某人的关注、粉丝和认可名单",
      description:
        "`list` 为 `following`（TA 关注的人）、`followers`（粉丝）、`endorsing`（TA 认可的人）或 `endorsers`（认可 TA 的人），最新的在前，每页 50 个，`cursor` 是已经列出的人数；每项是 `{ user, created_at }`，关掉公开的人不在里面。可见范围同 `likes`",
      request: {
        params: UserParam,
        query: z.object({
          list: z.enum(RELATION_LISTS),
          cursor: z.coerce.number().int().min(0).optional().meta({ description: "已经列出的人数" }),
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
      const { viewer } = c.var;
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
    createRoute(may.act, {
      method: "put",
      path: "/users/{user}/follow",
      summary: "关注某人",
      description: "TA 发新帖时通知我；不能关注自己（`400`）",
      request: { params: UserParam },
      responses: changed,
    }),
    async (c) => {
      await setFollow(c.var.viewer, c.req.valid("param").user, true);
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute(may.act, {
      method: "delete",
      path: "/users/{user}/follow",
      summary: "取消关注某人",
      request: { params: UserParam },
      responses: changed,
    }),
    async (c) => {
      await setFollow(c.var.viewer, c.req.valid("param").user, false);
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute(may.act, {
      method: "put",
      path: "/users/{user}/endorsement",
      summary: "认可某人的帮助",
      description: "每人对每人一次。不能认可自己（`400`）",
      request: { params: UserParam },
      responses: changed,
    }),
    async (c) => {
      await setEndorsement(c.var.viewer, c.req.valid("param").user, true);
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute(may.act, {
      method: "delete",
      path: "/users/{user}/endorsement",
      summary: "撤回对某人的认可",
      request: { params: UserParam },
      responses: changed,
    }),
    async (c) => {
      await setEndorsement(c.var.viewer, c.req.valid("param").user, false);
      return c.body(null, 204);
    },
  );
