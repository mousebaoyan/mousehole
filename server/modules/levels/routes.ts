import { z } from "@hono/zod-openapi";
import { AppError } from "../../platform/errors.ts";
import {
  actorOf,
  can,
  createRouter,
  errorResponse,
  jsonBody,
  jsonResponse,
} from "../../platform/http.ts";
import { createRoute, may, only } from "../../platform/route.ts";
import { UserRefSchema } from "../users/schemas.ts";
import { findUserId } from "../users/service.ts";
import { levelProgress, setLevel } from "./service.ts";

const UserParam = z.object({ user: UserRefSchema });

const ProgressSchema = z
  .object({
    level: z.number(),
    locked: z.boolean().meta({ description: "管理员定下的等级，不再自动升降" }),
    next: z
      .object({
        level: z.number().meta({ description: "下一级；和 level 相同时是 L4 保级的条件" }),
        days: z.number().nullable().meta({ description: "只算最近几天的数；累计的为 null" }),
        items: z.array(
          z.object({
            key: z.string(),
            label: z.string(),
            have: z.number(),
            need: z.number().meta({ description: "阅读时间以秒计" }),
          }),
        ),
      })
      .nullable()
      .meta({ description: "要的各项条件和现在的数；L5 和锁定的等级为 null" }),
  })
  .openapi("LevelProgress");

export const levelsRoutes = createRouter()
  .openapi(
    createRoute(only("本人、管理员", may.read), {
      method: "get",
      path: "/users/{user}/level",
      summary: "某人的等级和升级进度",

      request: { params: UserParam },
      responses: {
        200: jsonResponse("进度", ProgressSchema),
        403: errorResponse("不是本人或管理员"),
        404: errorResponse("用户不存在"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      const id = await findUserId(c.req.valid("param").user);
      if (id !== viewer.id && !can(c, "admin")) {
        throw new AppError(403, "forbidden", "只能查看自己的升级进度");
      }
      return c.json(await levelProgress(id), 200);
    },
  )
  .openapi(
    createRoute(may.admin, {
      method: "put",
      path: "/users/{user}/level",
      summary: "设定某人的等级",
      description:
        "`{ level, locked }`，`level` 为 0–5，L5 只能这样授予；`locked` 为 `false` 时之后照常自动升降。升级时本人收到通知；记操作日志",
      request: {
        params: UserParam,
        body: jsonBody(z.object({ level: z.number().int().min(0).max(5), locked: z.boolean() })),
      },
      responses: {
        204: { description: "已设定" },
        403: errorResponse("不是管理员"),
        404: errorResponse("用户不存在"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      const id = await findUserId(c.req.valid("param").user);
      await setLevel(actorOf(c, viewer), id, c.req.valid("json"));
      return c.body(null, 204);
    },
  );
