import { createRoute, z } from "@hono/zod-openapi";
import {
  authorize,
  createRouter,
  errorResponse,
  IntParam,
  jsonResponse,
  pageOf,
  unix,
} from "../../platform/http.ts";
import { WriterSchema } from "../users/schemas.ts";
import { listModerated } from "./review.ts";

export const reviewRoutes = createRouter().openapi(
  createRoute({
    method: "get",
    path: "/admin/content",
    summary: "待审核或已隐藏的内容，最新的在前，每页 30 条；帖子以主楼出现",
    request: {
      query: z.object({
        status: z.enum(["pending", "hidden"]).default("pending"),
        cursor: IntParam.optional(),
      }),
    },
    responses: {
      200: jsonResponse(
        "内容",
        pageOf(
          z.object({
            id: z.number(),
            floor: z.number(),
            thread_id: z.number(),
            title: z.string(),
            board: z.object({ slug: z.string(), name: z.string() }),
            author: WriterSchema,
            excerpt: z.string(),
            created_at: z.number(),
          }),
        ),
      ),
      403: errorResponse("不是版主"),
    },
  }),
  async (c) => {
    authorize(c, "moderate");
    const { status, cursor } = c.req.valid("query");
    const page = await listModerated(status, cursor);
    return c.json(
      {
        items: page.items.map(({ board_slug, board_name, created_at, ...r }) => ({
          ...r,
          board: { slug: board_slug, name: board_name },
          created_at: unix(created_at),
        })),
        next_cursor: page.next_cursor,
      },
      200,
    );
  },
);
