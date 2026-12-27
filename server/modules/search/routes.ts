import { z } from "@hono/zod-openapi";
import { inPerson, reachOf } from "../../platform/access.ts";
import {
  createRouter,
  errorResponse,
  jsonResponse,
  pageOf,
  UnixSecondsParam,
} from "../../platform/http.ts";
import { createRoute, may } from "../../platform/route.ts";
import { SpanParams } from "../../platform/span.ts";
import { getBoard, getTagId } from "../boards/service.ts";
import { TagsParam, threadJson, ThreadSchema } from "../threads/schemas.ts";
import { threadsByIds } from "../threads/lists.ts";
import { MINE } from "../threads/scope.ts";
import { UserRefSchema } from "../users/schemas.ts";
import { findUserId } from "../users/service.ts";
import { recordSearch, search, similar, SORTS } from "./service.ts";

// Also the MCP's search tool's (server/agent/mcp.ts).
export const SearchQuery = z.object({
  q: z.string().trim().min(1).max(100),
  board: z.string().optional(),
  tag: TagsParam,
  view: z.enum(MINE).optional().meta({
    description: "只搜自己的一个列表：read 读过的，posted 发过或回复过的，bookmarked 收藏的",
  }),
  author: UserRefSchema.optional().meta({ description: "楼主" }),
  kind: z.enum(["discussion", "question"]).optional(),
  solved: z
    .enum(["true", "false"])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === "true"))
    .meta({ description: "true：已解决；false：还在等回答的问答帖" }),
  since: z
    .union([z.enum(["week", "month", "year"]), UnixSecondsParam])
    .optional()
    .meta({ description: "一周、一个月、一年内发的帖子，或者 Unix 秒：这一刻起发的" }),
  until: SpanParams.until,
  title_only: z
    .enum(["true", "false"])
    .optional()
    .transform((v) => v === "true"),
  sort: z.enum(SORTS).default("relevance").meta({
    description:
      "relevance 相关度，旧的逐渐靠后；created 最新发布；last_post 最新回复；hot 最热，按回复数 × 2 + 赞数 + 浏览数 / 20",
  }),
  cursor: z.coerce.number().int().min(0).default(0),
});

const Hit = z.object({
  thread: ThreadSchema,
  post: z.object({ id: z.number(), floor: z.number() }),
  snippet: z.string().meta({ description: "命中处前后的纯文本" }),
});

export const searchRoutes = createRouter()
  .openapi(
    createRoute(may.member, {
      method: "get",
      path: "/search",
      summary: "搜索帖子和回复",
      description:
        "`q`（最多 100 个字；学校写全称或简称都一样），筛选 `board`、`tag`（可以重复带几个，要同时有）、`view`（只搜自己读过、发过或收藏的）、`author`（楼主）、`kind`（`discussion`、`question`）、`solved`（`true` 已解决，`false` 还在等回答的问答帖）、`since`（`week`、`month`、`year` 内发的，或者 Unix 秒）、`until`（Unix 秒，这一刻以前发的）、`title_only=true`（只搜标题）；排序 `sort`：`relevance`（默认，相关度，旧的逐渐靠后）、`created`（最新发布）、`last_post`（最新回复）、`hot`（最热：回复数 × 2 + 赞数 + 浏览数 / 20）；`cursor`。每个帖子一条，带最相关的那一层（`post`：`id`、`floor`）和命中处前后的纯文本 `snippet`，每页 20 个。只有一个汉字时只搜标题。一个也没找到时，`near` 里是相近的几个。网页上搜的第一页记进数据页的搜索词（总体设计 §10.1）",
      request: {
        query: SearchQuery,
      },
      responses: {
        200: jsonResponse(
          "结果",
          pageOf(Hit).extend({
            near: z.array(Hit).meta({
              description:
                "一个也没找到时，列出相近的，最多 5 个：同样的筛选里，搜索词中多数的词都有的",
            }),
            words: z.array(z.string()).meta({
              description:
                "找的是哪些词，用来标出命中处：学校的全称和简称都在内，长的在前；`near` 按拆开的词找",
            }),
          }),
        ),
        401: errorResponse("未登录"),
        403: errorResponse("不是成员"),
        404: errorResponse("版块、标签或用户不存在"),
      },
    }),
    async (c) => {
      const { q, board, tag, author, title_only, cursor, ...rest } = c.req.valid("query");
      const { viewer, token } = c.var;
      const reach = reachOf(viewer, token);
      const filter = {
        ...rest,
        titleOnly: title_only,
        boardId: board === undefined ? undefined : (await getBoard(board, reach)).id,
        tagIds: await Promise.all(tag.map(getTagId)),
        authorId: author === undefined ? undefined : await findUserId(author),
      };
      const found = await search(reach, viewer.id, q, filter, cursor);
      const threads = await threadsByIds(
        reach,
        viewer.id,
        [...found.hits, ...found.near].map((h) => h.thread_id),
      );
      const listed = (hits: typeof found.hits) =>
        hits.flatMap((h) => {
          const thread = threads.get(h.thread_id);
          return thread
            ? [
                {
                  thread: threadJson(thread, true),
                  post: { id: h.post_id, floor: h.floor },
                  snippet: h.snippet,
                },
              ]
            : [];
        });
      const items = listed(found.hits);
      // Searches people start on the site; not bots, Agents or the owner.
      if (inPerson(viewer, token) && cursor === 0 && viewer.role !== "owner") {
        await recordSearch(viewer.id, q, items.length === 0);
      }
      const { near, words, next_cursor } = found;
      return c.json({ items, near: listed(near), words, next_cursor }, 200);
    },
  )
  .openapi(
    createRoute(may.member, {
      method: "get",
      path: "/search/similar",
      summary: "相似问题",
      description:
        "`text` 是一段提问原文（最多 2000 个字）；返回最相似的 5 个帖子和 0 到 1 之间的得分 `score`，提到学校时，带这所学校标签的靠前",
      request: { query: z.object({ text: z.string().trim().min(1).max(2000) }) },
      responses: {
        200: jsonResponse(
          "最像的在前",
          z.object({
            items: z.array(z.object({ thread: ThreadSchema, score: z.number() })),
          }),
        ),
        401: errorResponse("未登录"),
        403: errorResponse("不是成员"),
      },
    }),
    async (c) => {
      const { viewer, token } = c.var;
      const reach = reachOf(viewer, token);
      const found = await similar(reach, c.req.valid("query").text);
      const threads = await threadsByIds(
        reach,
        viewer.id,
        found.map((f) => f.thread_id),
      );
      const items = found.flatMap((f) => {
        const thread = threads.get(f.thread_id);
        return thread ? [{ thread: threadJson(thread, true), score: f.score }] : [];
      });
      return c.json({ items }, 200);
    },
  );
