import { z } from "@hono/zod-openapi";
import { GUEST, isMember, reachOf, type Viewer } from "../../platform/access.ts";
import {
  authorize,
  authorizeMember,
  authorizeToSee,
  createRouter,
  errorResponse,
  IntParam,
  jsonResponse,
  pageOf,
  unix,
  UnixSecondsParam,
} from "../../platform/http.ts";
import { createRoute, may, only } from "../../platform/route.ts";
import { SpanParams } from "../../platform/span.ts";
import { TagKind } from "../boards/schemas.ts";
import { summaryLeads } from "../summaries/service.ts";
import { UserBriefSchema, UserRefSchema } from "../users/schemas.ts";
import { assertRelationsShown, relationsShown } from "../users/relations.ts";
import { findUserId, userBriefs } from "../users/service.ts";
import { frequentCount, frequentNarrowings, frequentTopics, listFrequent } from "./frequent.ts";
import { threadLines } from "./lines.ts";
import {
  countTabs,
  listNewThreads,
  listThreads,
  narrowings,
  PAGE_SIZE,
  type ThreadView,
  VIEWS,
} from "./lists.ts";
import { ListedThreadSchema, TagsParam, threadJson, ThreadSchema } from "./schemas.ts";
import { likeTallies, listLikedPosts, listUserPosts, topPosts } from "./user-posts.ts";

// A floor in lists of someone's posts: what it says, where and when.
const UserPostSchema = z.object({
  id: z.number(),
  thread: z.object({ id: z.number(), title: z.string() }),
  floor: z.number(),
  excerpt: z.string().meta({ description: "正文的纯文本，最多 140 个字" }),
  like_count: z.number(),
  created_at: z.number(),
});

function userPostJson(p: {
  id: number;
  thread_id: number;
  title: string;
  floor: number;
  excerpt: string;
  like_count: number;
  created_at: Date;
}) {
  return {
    id: p.id,
    thread: { id: p.thread_id, title: p.title },
    floor: p.floor,
    excerpt: p.excerpt,
    like_count: p.like_count,
    created_at: unix(p.created_at),
  };
}

const PersonCountSchema = z.object({ user: UserBriefSchema, count: z.number() });

// Lists of the reader's own, for someone signed in.
const OWN_VIEWS = new Set<ThreadView>(["unvoted", "unread", "read", "posted", "bookmarked"]);

// Also the MCP's tools' (server/agent/mcp.ts).
export const ThreadListQuery = z.object({
  board: z.string().optional(),
  tag: TagsParam,
  view: z.enum(VIEWS).default("latest").meta({
    description:
      "latest 按最后回复，created 按发布时间，hot 热门，unsolved 待解答，unanswered 没人回复的提问；要登录的：unvoted 待投票，他人发的、还在投票、自己没投过的投票帖，unread 读过、之后有新楼层，read 读过的、按最后阅读时间，posted 自己发过或回复过的，bookmarked 自己收藏的、按收藏时间",
  }),
  ...SpanParams,
  cursor: z.string().optional(),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(PAGE_SIZE)
    .optional()
    .meta({ description: "每页几个，默认也是最多 30 个" }),
});

const Lines = z
  .enum(["true", "false"])
  .default("false")
  .transform((v) => v === "true")
  .meta({ description: "每个帖子带上标题下的一句话" });

// A list as the reader may see it: of threads for members, a guest gets the title and nothing of who
// wrote or what was said (design §8.10).
async function listJson(
  threads: Awaited<ReturnType<typeof listNewThreads>>["items"],
  viewer: Viewer | null,
  reach: number,
  withLines: boolean,
) {
  const opens = new Set(
    threads.filter((t) => reach !== GUEST || t.board_visibility === "public").map((t) => t.id),
  );
  const lines = withLines ? await threadLines([...opens], reach) : null;
  return threads.map((t) => ({
    ...threadJson(t, viewer !== null),
    ...(!opens.has(t.id) && { author: null, posters: [] }),
    ...(lines && { line: lines.get(t.id) ?? null }),
  }));
}

export const listRoutes = createRouter()
  .openapi(
    createRoute(may.guest, {
      method: "get",
      path: "/threads",
      summary: "帖子列表",
      description:
        "每页 30 个，`limit` 可以改小。`board`、`tag`（可以重复带几个，要同时有）、`view`、`since`、`until`、`cursor`；版块或标签不存在返回 404。`view` 默认 `latest`（按最后回复），还可以是 `created`（按发布时间）、`hot`（热门）、`unsolved`（待解答：在论坛上发的、没有采纳的问答帖，收录来的不算）、`unanswered`（没人回复的问答帖，收录来的也算）；以下几种要登录：`unvoted`（待投票：他人发的、还在投票、自己没投过的投票帖）、`unread`（读过、之后有新楼层）、`read`（读过的，按最后阅读时间）、`posted`（自己发过或回复过的，删掉的回复不算，按最后回复）、`bookmarked`（收藏的，按收藏时间）。`since`、`until`（Unix 秒，算 `[since, until)`）按这个列表排序的时间筛，热门按发布时间，`posted` 按自己在里面发言的时间。`latest` 的第一页先列置顶的帖子：首页是全站置顶，版块页还有版块内置顶；按标签或时间筛选时不置顶。`lines=true` 时每个帖子带上 `line`，标题下的一句话",
      request: {
        query: ThreadListQuery.extend({ lines: Lines }),
      },
      responses: {
        200: jsonResponse(
          "每页最多 30 个；最新列表的第一页先列置顶的帖子",
          pageOf(ListedThreadSchema),
        ),
        401: errorResponse("自己的列表要先登录"),
        403: errorResponse("等级不够看这个版块（level_required），message 里有要几级"),
        404: errorResponse("版块或标签不存在"),
      },
    }),
    async (c) => {
      const query = c.req.valid("query");
      const viewer = OWN_VIEWS.has(query.view) ? authorize(c, "read") : c.var.viewer;
      const reach = reachOf(viewer, c.var.token);
      const page = await listThreads(reach, viewer?.id ?? null, query);
      const items = await listJson(page.items, viewer, reach, query.lines);
      if (query.view !== "read" && query.view !== "bookmarked") {
        return c.json({ items, next_cursor: page.next_cursor }, 200);
      }
      const listed = items.map((item, i) => ({
        ...item,
        listed_at: Math.floor(page.items[i].micros / 1_000_000),
      }));
      return c.json({ items: listed, next_cursor: page.next_cursor }, 200);
    },
  )
  .openapi(
    createRoute(may.guest, {
      method: "get",
      path: "/threads/new",
      summary: "某个时间以后的新话题，最热的在前",
      description:
        "总体设计 §6.8。`since` 是 Unix 秒，最多往前 7 天。按回复数 × 2 + 赞数 + 浏览数 / 20 排，返回最热的 30 个和一共有几个，每个带 `line`",
      request: { query: z.object({ since: UnixSecondsParam }) },
      responses: {
        200: jsonResponse(
          "最热的 30 个，和一共有几个",
          z.object({ items: z.array(ListedThreadSchema), total: z.number() }),
        ),
      },
    }),
    async (c) => {
      const { viewer, token } = c.var;
      const reach = reachOf(viewer, token);
      const since = new Date(c.req.valid("query").since * 1000);
      const { total, items } = await listNewThreads(reach, viewer?.id ?? null, since);
      return c.json({ total, items: await listJson(items, viewer, reach, true) }, 200);
    },
  )
  .openapi(
    createRoute(only("成员、本人", may.read), {
      method: "get",
      path: "/users/{user}/threads",
      summary: "某人发过的帖子，最新的在前",
      description:
        "每页 30 个，不含匿名内容。`since`、`until`（Unix 秒，算 `[since, until)`）按发布时间筛",
      request: {
        params: z.object({ user: UserRefSchema }),
        query: z.object({ ...SpanParams, cursor: z.string().optional() }),
      },
      responses: {
        200: jsonResponse("帖子", pageOf(ListedThreadSchema)),
        401: errorResponse("未登录"),
        403: errorResponse("不是成员，看的又不是自己"),
        404: errorResponse("用户不存在"),
      },
    }),
    async (c) => {
      const author = await findUserId(c.req.valid("param").user);
      authorizeToSee(c, author);
      const { viewer, token } = c.var;
      const reach = reachOf(viewer, token);
      const query = c.req.valid("query");
      const page = await listThreads(reach, viewer.id, {
        ...query,
        tag: [],
        author,
        view: "created",
      });
      const items = await listJson(page.items, viewer, reach, false);
      return c.json({ items, next_cursor: page.next_cursor }, 200);
    },
  )
  .openapi(
    createRoute(only("成员、本人", may.read), {
      method: "get",
      path: "/users/{user}/posts",
      summary: "某人的回复，最新的在前",
      description:
        "不含主楼，每页 30 个，`cursor` 是上一页最后一条的 ID。`solved=true` 只要在别人的问答帖里被采纳的回答，`since`、`until`（Unix 秒，算 `[since, until)`）按发出的时间筛。每条带所在的帖子和正文前 140 个字的纯文本，不含匿名内容",
      request: {
        params: z.object({ user: UserRefSchema }),
        query: z.object({
          solved: z
            .enum(["true", "false"])
            .optional()
            .meta({ description: "true 只要在别人的问答帖里被采纳的回答" }),
          ...SpanParams,
          cursor: IntParam.optional(),
        }),
      },
      responses: {
        200: jsonResponse("回复", pageOf(UserPostSchema)),
        401: errorResponse("未登录"),
        403: errorResponse("不是成员，看的又不是自己"),
        404: errorResponse("用户不存在"),
      },
    }),
    async (c) => {
      const author = await findUserId(c.req.valid("param").user);
      authorizeToSee(c, author);
      const { solved, ...query } = c.req.valid("query");
      const reach = reachOf(c.var.viewer, c.var.token);
      const page = await listUserPosts(reach, author, { ...query, solved: solved === "true" });
      return c.json({ items: page.items.map(userPostJson), next_cursor: page.next_cursor }, 200);
    },
  )
  .openapi(
    createRoute(may.member, {
      method: "get",
      path: "/users/{user}/likes",
      summary: "某人留过表情回应的楼层，最新的在前",
      description:
        "每页 30 个，`cursor` 是已经列出的条数。每条同 `/users/{user}/posts`，另带 `emoji` 和 `liked_at`，`since`、`until`（Unix 秒，算 `[since, until)`）按 `liked_at` 筛。TA 关掉了公开时只给本人，别人得到 `403 relations_hidden`（总体设计 §9）",
      request: {
        params: z.object({ user: UserRefSchema }),
        query: z.object({
          ...SpanParams,
          cursor: z.coerce.number().int().min(0).optional().meta({ description: "已经列出的条数" }),
        }),
      },
      responses: {
        200: jsonResponse(
          "楼层，带 TA 选的表情和时间",
          pageOf(UserPostSchema.extend({ emoji: z.string(), liked_at: z.number() })),
        ),
        403: errorResponse("不是成员，或者 TA 没有公开（relations_hidden）"),
        404: errorResponse("用户不存在"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      const userId = await findUserId(c.req.valid("param").user);
      await assertRelationsShown(viewer.id, userId);
      const reach = reachOf(viewer, c.var.token);
      const { cursor = 0, ...span } = c.req.valid("query");
      const page = await listLikedPosts(reach, userId, cursor, span);
      return c.json(
        {
          items: page.items.map((p) => ({
            ...userPostJson(p),
            emoji: p.emoji,
            liked_at: unix(p.liked_at),
          })),
          next_cursor: page.next === null ? null : String(page.next),
        },
        200,
      );
    },
  )
  .openapi(
    createRoute(only("成员、本人", may.read), {
      method: "get",
      path: "/users/{user}/summary",
      summary: "某人的概要：获赞最多的楼层，和谁互相常赞",
      description:
        "`top_posts` 获赞最多的 5 层（含主楼）；`likers` 最常赞 TA 的人、`liked` TA 最常赞的人，各 10 个，每项是 `{ user, count }`。匿名楼层不算，关掉公开的人不出现；两份名单只给成员，TA 关掉公开时只给本人，其余为 `null`",
      request: { params: z.object({ user: UserRefSchema }) },
      responses: {
        200: jsonResponse(
          "两份名单只给成员看，TA 关掉公开时只给本人，其余时候为 null；匿名楼层不算，关掉公开的人不出现",
          z.object({
            top_posts: z.array(UserPostSchema),
            likers: z.array(PersonCountSchema).nullable(),
            liked: z.array(PersonCountSchema).nullable(),
          }),
        ),
        401: errorResponse("未登录"),
        403: errorResponse("不是成员，看的又不是自己"),
        404: errorResponse("用户不存在"),
      },
    }),
    async (c) => {
      const { viewer, token } = c.var;
      const userId = await findUserId(c.req.valid("param").user);
      authorizeToSee(c, userId);
      const reach = reachOf(viewer, token);
      const top_posts = (await topPosts(reach, userId)).map(userPostJson);
      if (!isMember(viewer, token) || !(await relationsShown(viewer.id, userId))) {
        return c.json({ top_posts, likers: null, liked: null }, 200);
      }
      const { likers, liked } = await likeTallies(reach, userId);
      const user = await userBriefs([...likers, ...liked].map((p) => p.id));
      const people = (rows: { id: number; count: number }[]) =>
        rows.map((r) => ({ user: user(r.id), count: r.count }));
      return c.json({ top_posts, likers: people(likers), liked: people(liked) }, 200);
    },
  )
  .openapi(
    createRoute(may.guest, {
      method: "get",
      path: "/threads/tags",
      summary: "一个列表里的帖子在哪些版块、带着哪些标签",
      description:
        "总体设计 §6.8。参数同帖子列表，没有 `cursor` 和 `limit`；`view=frequent` 是高频问题（`GET /threads/frequent`），只认 `tag`，要登录。返回 `{ total, boards, tags }`：这个列表一共有几个帖子，和各版块、各标签在其中有几个，多的在前；接着按其中的版块或标签筛，不会是空的。要登录的列表同帖子列表",
      request: {
        query: ThreadListQuery.omit({ cursor: true, limit: true }).extend({
          view: z.enum([...VIEWS, "frequent"]).default("latest"),
        }),
      },
      responses: {
        200: jsonResponse(
          "多的在前",
          z.object({
            total: z.number(),
            boards: z.array(z.object({ slug: z.string(), name: z.string(), count: z.number() })),
            tags: z.array(z.object({ name: z.string(), kind: TagKind, count: z.number() })),
          }),
        ),
        401: errorResponse("自己的列表要先登录"),
        403: errorResponse("等级不够看这个版块（level_required）"),
        404: errorResponse("版块或标签不存在"),
      },
    }),
    async (c) => {
      const { view, ...query } = c.req.valid("query");
      if (view === "frequent") {
        const reach = reachOf(authorizeMember(c), c.var.token);
        return c.json(await frequentNarrowings(reach, { tag: query.tag }), 200);
      }
      const viewer = OWN_VIEWS.has(view) ? authorize(c, "read") : c.var.viewer;
      const reach = reachOf(viewer, c.var.token);
      return c.json(await narrowings(reach, viewer?.id ?? null, { ...query, view }), 200);
    },
  )
  .openapi(
    createRoute(may.read, {
      method: "get",
      path: "/threads/counts",
      summary: "当前范围里未读、待解答和待投票的帖子各有几个",
      description: "`board`、`tag`，返回 `{ unread, unsolved, unvoted }`",
      request: { query: ThreadListQuery.pick({ board: true, tag: true }) },
      responses: {
        200: jsonResponse(
          "数量",
          z.object({
            unread: z.number(),
            unsolved: z.number(),
            unvoted: z.number(),
          }),
        ),
        401: errorResponse("未登录"),
        404: errorResponse("版块或标签不存在"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      const reach = reachOf(viewer, c.var.token);
      return c.json(await countTabs(reach, viewer.id, c.req.valid("query")), 200);
    },
  )
  .openapi(
    createRoute(may.member, {
      method: "get",
      path: "/threads/frequent",
      summary: "高频问题",
      description:
        "总体设计 §8.22。至少 3 个人在至少 3 个不同的日子（北京时间）问过、近 90 天里还有人问的问答帖，问过的人多的在前，每小时重算一次。`tag`、`cursor`，每页 30 个；标签不存在返回 404。每项是 `thread`（同列表）、`askers`（问过的人数：楼主，和后来在别的日子又问了一遍、有别人回答的人；同一个人实名和匿名算两个）和 `lead`（AI 总结的第一句，没有、没打开或者访客不能看时为 `null`）；另带 `topics`：其中的话题标签和各有几个，多的在前",
      request: {
        query: ThreadListQuery.pick({ tag: true, cursor: true }),
      },
      responses: {
        200: jsonResponse(
          "问过的人多的在前，一样多的最近有人问的在前，每小时重算一次",
          z.object({
            items: z.array(
              z.object({
                thread: ThreadSchema,
                askers: z.number().meta({
                  description:
                    "问过的人数：楼主，和后来在别的日子又问了一遍、有别人回答的人；同一个人实名和匿名算两个",
                }),
                lead: z.string().nullable().meta({
                  description: "AI 总结的第一句；没有总结、没打开 AI 总结或者访客不能看时为 null",
                }),
              }),
            ),
            topics: z
              .array(z.object({ name: z.string(), count: z.number() }))
              .meta({ description: "其中的话题标签和各有几个，多的在前" }),
            next_cursor: z.string().nullable(),
          }),
        ),
        401: errorResponse("未登录"),
        403: errorResponse("不是成员"),
        404: errorResponse("标签不存在"),
      },
    }),
    async (c) => {
      const { viewer, token } = c.var;
      const reach = reachOf(viewer, token);
      const [page, topics] = await Promise.all([
        listFrequent(reach, viewer.id, c.req.valid("query")),
        frequentTopics(reach),
      ]);
      const leads = await summaryLeads(
        page.items.map((t) => t.id),
        reach,
      );
      const items = page.items.map((t) => ({
        thread: threadJson(t, true),
        askers: t.askers,
        lead: leads.get(t.id) ?? null,
      }));
      return c.json({ items, topics, next_cursor: page.next_cursor }, 200);
    },
  )
  .openapi(
    createRoute(may.member, {
      method: "get",
      path: "/threads/frequent/count",
      summary: "高频问题有几个",
      description: "返回 `{ count }`，只数能打开的",
      responses: {
        200: jsonResponse("数量", z.object({ count: z.number() })),
        401: errorResponse("未登录"),
        403: errorResponse("不是成员"),
      },
    }),
    async (c) => {
      const { viewer, token } = c.var;
      return c.json({ count: await frequentCount(reachOf(viewer, token)) }, 200);
    },
  );
