import { z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { GUEST, inPerson, type Reader, type Token } from "../../platform/access.ts";
import { env } from "../../platform/env.ts";
import {
  actorOf,
  clientIp,
  createRouter,
  errorResponse,
  ErrorSchema,
  IdParam,
  IntParam,
  jsonResponse,
  readerOf,
  unix,
  whoIs,
} from "../../platform/http.ts";
import { createRoute, may, only } from "../../platform/route.ts";
import { excerpt } from "../../platform/markdown.ts";
import { liveStream } from "../../platform/sse.ts";
import { listBoards } from "../boards/service.ts";
import { onEvent } from "../events/service.ts";
import { archiveFlagsOf } from "../moderation/service.ts";
import { boostJson, BoostSchema } from "../reactions/schemas.ts";
import { floorExtras } from "../reactions/service.ts";
import { summaryJson, SummarySchema } from "../summaries/schemas.ts";
import { threadSummary } from "../summaries/service.ts";
import { UserBriefSchema, WriterSchema } from "../users/schemas.ts";
import { listRevisions } from "./editing.ts";
import { publicThreads } from "./lists.ts";
import { passLink } from "./passes.ts";
import { recordView } from "./reading.ts";
import {
  lotteryJson,
  LotterySchema,
  pollJson,
  PollSchema,
  suggestionJson,
  SuggestionSchema,
  threadJson,
  ThreadSchema,
} from "./schemas.ts";
import { getPost, getThread, listPosts, listReplies, revealAliases } from "./service.ts";
import { threadSuggestions } from "./suggestions.ts";
import {
  FLOOR_BATCH,
  FLOORS_AT_ONCE,
  NOTIFY_LEVELS,
  STATUSES,
  VIAS,
  POST_ACTIONS,
  THREAD_ACTIONS,
} from "./types.ts";
import { postCan, threadCan, type Who } from "./rights.ts";

const ThreadDetailSchema = ThreadSchema.extend({
  url: z.string().meta({
    description: "帖子的地址；给 bot 的带 7 天内免登录的通行码，可以直接发到群里（总体设计 §8.10）",
  }),
  accepted_floors: z
    .array(z.number())
    .meta({ description: "被采纳、公开的回答在第几楼，从小到大" }),
  excerpt: z.string().meta({ description: "主楼正文的前 100 个字，分享卡片用" }),
  status: z.enum(STATUSES).meta({
    description: "visible 公开；pending 待审核、hidden 已隐藏，这两种只有作者和版主打得开",
  }),
  author_anonymous: z.boolean().meta({ description: "楼主匿名" }),
  anonymous_replies: z.boolean().meta({ description: "楼主以外的人回复时匿名" }),
  poll: PollSchema.nullable().meta({ description: "投票帖的投票；其他类型为 null" }),
  lottery: LotterySchema.nullable().meta({ description: "抽奖帖的抽奖；其他类型为 null" }),
  my_alias: z
    .number()
    .nullable()
    .optional()
    .meta({ description: "自己在这个帖子里匿名时的编号；只在登录时有" }),
  my_anonymity: z.enum(["named", "anonymous", "optional"]).nullable().meta({
    description:
      "自己在这里回复时：named 实名，anonymous 匿名，optional 每条回复自己选（楼主匿名、回复不匿名的帖子里，楼主以外的人）；未登录时为 null",
  }),
  read_floors: z
    .array(z.tuple([z.number(), z.number()]))
    .optional()
    .meta({ description: "读过的楼层区间，含两端，例如 [[1, 20], [480, 495]]；只在登录时有" }),
  bookmarked: z.boolean().optional().meta({ description: "自己是否收藏了；只在登录时有" }),
  notify_level: z.enum(NOTIFY_LEVELS).optional().meta({
    description:
      "自己的关注级别：watching 每个新楼层都通知，normal 回复我、@我时通知，muted 都不通知；只在登录时有",
  }),
  can: z.array(z.enum(THREAD_ACTIONS)).meta({
    description:
      "自己能对帖子做什么，按身份、等级和帖子现在的状态算，访客为空：edit 改标题和标签，suggest 建议修改，decide 处理修改建议，move 移动版块，lock 锁定和解锁，feature 置顶和加精，review 审核和隐藏，merge 合并，delete 删除，reply 回复，accept 采纳回答，vote 投票，close_poll 结束投票，enter_lottery 参与抽奖（等级和是否开奖另看 lottery），cancel_lottery 取消抽奖。账号被禁言、冻结，或者 token 没有权限时仍会被拒绝",
  }),
  suggestions: z
    .array(SuggestionSchema)
    .optional()
    .meta({ description: "待处理的修改建议，先提的在前；只给楼主和版主" }),
  summary: SummarySchema.nullable().optional().meta({
    description: "AI 总结；打开了 AI 总结时才有，没有总结、被关闭或者访客不能看时为 null",
  }),
  summary_disabled: z
    .boolean()
    .optional()
    .meta({ description: "版主关闭了这个帖子的总结；打开了 AI 总结时只给版主" }),
}).openapi("ThreadDetail");

const PostSchema = z
  .object({
    id: z.number(),
    thread_id: z.number(),
    floor: z.number(),
    author: WriterSchema,
    html: z.string().optional().meta({ description: "渲染好的正文；带 ?body=markdown 时没有" }),
    body: z.string().optional().meta({ description: "Markdown 原文；只在 ?body=markdown 时有" }),
    via: z.enum(VIAS).meta({ description: "web、bot、qq 或 agent（成员的 Agent 发的）" }),
    reply_to: z
      .object({ id: z.number(), floor: z.number(), author: WriterSchema })
      .nullable()
      .meta({ description: "回复的是哪一层，没有为 null" }),
    reply_count: z.number().meta({ description: "有几条回复它" }),
    like_count: z.number(),
    reactions: z
      .record(z.string(), z.number())
      .meta({ description: '各表情的数量，例如 { heart: 2, "+1": 1 }' }),
    my_reaction: z.string().nullable().meta({ description: "自己的表情回应；访客为 null" }),
    boosts: z.array(BoostSchema).meta({ description: "最先留下的 6 条短评" }),
    boost_count: z.number(),
    my_boost: z.string().nullable().meta({ description: "自己的短评；访客为 null" }),
    my_archive_flag: z.boolean().optional().meta({
      description: "自己是否反馈过这一层收录有误；只有从群聊收录的楼层有",
    }),
    deleted: z.boolean().meta({ description: "已删除的楼层保留楼层号，没有正文" }),
    members_only: z.boolean().meta({
      description: "作者设置了不给访客看：访客拿到的这一层没有正文、表情和短评",
    }),
    status: z.enum(STATUSES).meta({
      description: "visible 公开；pending 待审核、hidden 已隐藏，这两种只有作者和版主看得到",
    }),
    accepted: z.boolean().meta({ description: "问答帖里被采纳为答案" }),
    can: z.array(z.enum(POST_ACTIONS)).meta({
      description:
        "自己能对这一层做什么，算法同帖子的 can：edit 编辑，delete 删除（主楼随帖子删除），history 看编辑记录，accept 采纳或取消采纳，review 审核和隐藏，remove_boosts 移除别人的短评",
    }),
    edited_at: z.number().nullable(),
    created_at: z.number(),
  })
  .openapi("Post");

// Search engines' list of what to read: the home page, the public boards and their threads, as
// many as one sitemap holds. See design §8.5.
const SITEMAP_URLS = 50_000;

function sitemapEntry(path: string, changed?: Date) {
  const lastmod = changed ? `<lastmod>${changed.toISOString()}</lastmod>` : "";
  return `<url><loc>${env.PUBLIC_URL}${path}</loc>${lastmod}</url>`;
}

export async function serveSitemap(c: Context) {
  const boards = await listBoards(GUEST);
  const threads = await publicThreads(SITEMAP_URLS - 1 - boards.length);
  const urls = [
    sitemapEntry("/"),
    ...boards.map((b) => sitemapEntry(`/b/${b.slug}`)),
    ...threads.map((t) => sitemapEntry(`/t/${t.id}`, t.last_post_at)),
  ];
  return c.body(
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.join("")}</urlset>`,
    200,
    { "content-type": "application/xml; charset=utf-8", "cache-control": "public, max-age=3600" },
  );
}

type Thread = Awaited<ReturnType<typeof getThread>>;

// Characters of the opening post in a thread's details, for the card a shared link shows.
const SHARE_EXCERPT = 100;
type Post = Awaited<ReturnType<typeof getPost>>;

// The reader's own on these floors: reactions and boosts, and which of those collected from the
// group chats they flagged as wrongly collected (design §6.5).
export async function readerExtras(reader: Reader, posts: Post[]) {
  const [extras, flagged] = await Promise.all([
    floorExtras(
      reader,
      posts.map((p) => p.id),
    ),
    archiveFlagsOf(
      reader.id,
      posts.filter((p) => p.via === "qq").map((p) => p.id),
    ),
  ]);
  return { ...extras, flagged };
}

type Extras = Awaited<ReturnType<typeof readerExtras>>;

export function threadDetailJson(t: Thread, who: Who | null, token: Token | null) {
  return {
    ...threadJson(t, who !== null),
    url: token?.kind === "bot" ? passLink(t.id) : `${env.PUBLIC_URL}/t/${t.id}`,
    accepted_floors: t.accepted_floors,
    excerpt: excerpt(t.opening_html, SHARE_EXCERPT),
    status: t.status,
    author_anonymous: t.author_anonymous,
    anonymous_replies: t.anonymous_replies,
    my_anonymity: t.my_anonymity,
    poll: t.poll && pollJson(t.poll),
    lottery: t.lottery && lotteryJson(t.lottery),
    can: threadCan(who, t),
    ...(who && {
      my_alias: t.my_alias,
      read_floors: t.read_floors,
      bookmarked: t.bookmarked_at !== null,
      notify_level: t.notify_level ?? "normal",
    }),
  };
}

// Only one form of the body travels: the HTML for pages, the Markdown for editing and for bots.
export function postJson(p: Post, form: "html" | "markdown", who: Who | null, extras: Extras) {
  const deleted = p.deleted_at !== null;
  const withheld = deleted || p.members_only;
  const text = withheld ? "" : form === "html" ? p.html : p.body;
  return {
    id: p.id,
    thread_id: p.thread_id,
    floor: p.floor,
    author: p.author,
    ...(form === "html" ? { html: text } : { body: text }),
    via: p.via,
    reply_to: p.reply_to,
    reply_count: p.reply_count,
    like_count: p.members_only ? 0 : p.like_count,
    reactions: p.members_only ? {} : p.reactions,
    my_reaction: extras.myReaction.get(p.id) ?? null,
    boosts: p.members_only ? [] : (extras.boosts.get(p.id) ?? []).map(boostJson),
    boost_count: p.members_only ? 0 : p.boost_count,
    my_boost: extras.myBoost.get(p.id) ?? null,
    ...(p.via === "qq" && { my_archive_flag: extras.flagged.has(p.id) }),
    deleted,
    members_only: p.members_only,
    status: p.status,
    accepted: p.accepted,
    can: postCan(who, p),
    edited_at: p.edited_at && unix(p.edited_at),
    created_at: unix(p.created_at),
  };
}

// For members only: whoever is asked to log in, or isn't one, still learns the title (design §8.10).
const ClosedSchema = ErrorSchema.extend({
  title: z.string().nullable().optional().meta({
    description: "帖子的标题；站点设置不让访客看标题，或者楼主设置了内容仅成员可见时为 null",
  }),
});
const closedToGuests = {
  401: jsonResponse("仅成员可查看，访客要先登录（login_required）", ClosedSchema),
  403: jsonResponse(
    "等级不够看这个版块（level_required），message 里有要几级；或者账号已冻结，不是成员",
    ClosedSchema,
  ),
};

// Not found; a thread merged into another (design §8.20) also tells where a floor of it is now.
function notFoundOrMerged(description: string) {
  const schema = ErrorSchema.extend({
    thread_id: z.number().optional(),
    floor: z.number().optional(),
  });
  return jsonResponse(description, schema);
}

const FLOOR_EVENTS = new Set(["post.created", "post.updated", "post.deleted"]);

// The floor one of these events is about, from either shape threads/events.ts writes.
const FloorEvent = z.union([
  z
    .object({ post: z.object({ floor: z.number() }), thread: z.object({ id: z.number() }) })
    .transform((e) => ({ floor: e.post.floor, thread_id: e.thread.id })),
  z.object({ floor: z.number(), thread_id: z.number() }),
]);

const BodyQuery = z.object({ body: z.enum(["html", "markdown"]).default("html") });

const RevisionSchema = z
  .object({
    rev: z.number().meta({ description: "第几次修改，从 1 开始" }),
    title: z.string().nullable().meta({ description: "改标题时的旧标题" }),
    body: z.string().meta({ description: "这次修改之前的 Markdown" }),
    editor: WriterSchema,
    created_at: z.number(),
  })
  .openapi("Revision");

export const threadResponse = jsonResponse("帖子", ThreadDetailSchema);

export const postResponse = jsonResponse("回复", PostSchema);

// Also the MCP's tools' (server/agent/mcp.ts).
export const PostsQuery = BodyQuery.extend({
  after: IntParam.min(0).optional(),
  before: IntParam.min(1).optional(),
  limit: IntParam.min(1).max(FLOORS_AT_ONCE).default(FLOOR_BATCH),
});

export const threadsRoutes = createRouter()
  .openapi(
    createRoute(may.guest, {
      method: "get",
      path: "/threads/{id}",
      summary: "帖子详情",
      description:
        "楼层（包括主楼）用 `/threads/{id}/posts` 取。合并到了别的帖子的返回 `404 thread_merged`，带 `thread_id`、`floor`：它的主楼现在在哪个帖子的第几楼，看不到那个帖子的人得到 `404 thread_not_found`。仅成员可看的帖子，访客得到 `401 login_required`，带上标题 `title`；请求头 `X-Pass: {帖子 ID}.{通行码}` 能打开 bot 发的链接指向的那一个（总体设计 §8.10）",
      request: { params: IdParam },
      responses: {
        200: threadResponse,
        ...closedToGuests,
        404: notFoundOrMerged("帖子不存在；合并到了另一个帖子的是 thread_merged，带上主楼现在在哪"),
      },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      const { viewer, token } = c.var;
      const reader = readerOf(c);
      const thread = await getThread(id, reader);
      // People reading, not bots and Agents fetching.
      // Requests from inside the server, such as the guest page cache refreshing a page, have
      // no reader to count.
      const counted = viewer ? `u${viewer.id}` : clientIp(c);
      if (inPerson(viewer, token) && counted !== null) recordView(id, counted);
      // Its author and moderators decide on changes suggested for it.
      const decides = viewer !== null && (reader.staff || viewer.id === thread.author_id);
      const summarized = await threadSummary(id, reader);
      return c.json(
        {
          ...threadDetailJson(thread, viewer && whoIs(c, viewer), token),
          ...(decides && { suggestions: (await threadSuggestions(id)).map(suggestionJson) }),
          ...(summarized && {
            summary: summarized.summary && summaryJson(summarized.summary),
            ...(reader.staff && { summary_disabled: summarized.disabled }),
          }),
        },
        200,
      );
    },
  )
  .openapi(
    createRoute(may.guest, {
      method: "get",
      path: "/threads/{id}/stream",
      summary: "帖子的事件流（SSE）",
      description:
        "这个帖子的新回复、编辑和删除，事件名是 `post.created`、`post.updated`、`post.deleted`，`data` 是楼层号；每 20 秒一条心跳注释",
      request: { params: IdParam },
      responses: {
        200: {
          description: "text/event-stream；每 20 秒一条心跳注释",
          content: { "text/event-stream": { schema: z.string() } },
        },
        ...closedToGuests,
        404: errorResponse("帖子不存在"),
      },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      await getThread(id, readerOf(c));
      const queue: { type: string; floor: number }[] = [];
      return liveStream(
        c,
        (changed) =>
          onEvent((event) => {
            if (!FLOOR_EVENTS.has(event.type)) return;
            const floor = FloorEvent.safeParse(event.data).data;
            if (floor?.thread_id !== id) return;
            queue.push({ type: event.type, floor: floor.floor });
            changed();
          }),
        async (stream) => {
          for (let e = queue.shift(); e; e = queue.shift()) {
            await stream.writeSSE({ event: e.type, data: String(e.floor) });
          }
        },
      );
    },
  )
  .openapi(
    createRoute(may.guest, {
      method: "get",
      path: "/threads/{id}/posts",
      summary: "楼层，按楼层号升序",
      description:
        "每次 20 层，`limit` 可以改，最多 500，一次取完整个帖子。`after=N` 取第 N 楼之后的（默认 0，从主楼开始），`before=N` 取第 N 楼之前的，二选一；不足 `limit` 层说明这个方向到头了。删除的楼层也在，带 `deleted: true`；待审核和已隐藏的楼层只给作者和版主，别人看到的楼层号会跳过它们。合并到了别的帖子的返回 `404 thread_merged`，带 `thread_id`、`floor`：要的那一楼（`after` 的下一楼或 `before` 的上一楼）现在在哪，看不到那个帖子的人得到 `404 thread_not_found`",
      request: {
        params: IdParam,
        query: PostsQuery,
      },
      responses: {
        200: jsonResponse(
          "不足 `limit` 层说明这个方向到头了",
          z.object({ items: z.array(PostSchema) }),
        ),
        ...closedToGuests,
        404: notFoundOrMerged(
          "帖子不存在；合并到了另一个帖子的是 thread_merged，带上 after 的下一楼（或 before 的上一楼）现在在哪",
        ),
      },
    }),
    async (c) => {
      const { after, before, limit, body } = c.req.valid("query");
      const range = before === undefined ? { after: after ?? 0 } : { before };
      const posts = await listPosts(c.req.valid("param").id, readerOf(c), range, limit);
      const extras = await readerExtras(readerOf(c), posts);
      const who = c.var.viewer && whoIs(c, c.var.viewer);
      return c.json({ items: posts.map((p) => postJson(p, body, who, extras)) }, 200);
    },
  )
  .openapi(
    createRoute(may.guest, {
      method: "get",
      path: "/posts/{id}",
      summary: "单个楼层",
      request: { params: IdParam, query: BodyQuery },
      responses: { 200: postResponse, 404: errorResponse("回复不存在") },
    }),
    async (c) => {
      const post = await getPost(c.req.valid("param").id, readerOf(c));
      const extras = await readerExtras(readerOf(c), [post]);
      const { viewer } = c.var;
      return c.json(
        postJson(post, c.req.valid("query").body, viewer && whoIs(c, viewer), extras),
        200,
      );
    },
  )
  .openapi(
    createRoute(may.guest, {
      method: "get",
      path: "/posts/{id}/replies",
      summary: "回复这一层的楼层，按楼层号升序",
      description: "每次最多 20 层。`after=N` 取第 N 楼之后的，不足 20 层说明取完了",
      request: {
        params: IdParam,
        query: BodyQuery.extend({ after: IntParam.min(0).default(0) }),
      },
      responses: {
        200: jsonResponse("不足 20 层说明取完了", z.object({ items: z.array(PostSchema) })),
        404: errorResponse("回复不存在"),
      },
    }),
    async (c) => {
      const { after, body } = c.req.valid("query");
      const replies = await listReplies(c.req.valid("param").id, readerOf(c), after);
      const extras = await readerExtras(readerOf(c), replies);
      const who = c.var.viewer && whoIs(c, c.var.viewer);
      return c.json({ items: replies.map((p) => postJson(p, body, who, extras)) }, 200);
    },
  )
  .openapi(
    createRoute(only("作者、版主", may.read), {
      method: "get",
      path: "/posts/{id}/revisions",
      summary: "编辑记录，最近的在前",
      description: "每次修改之前的 `body`，改标题时还有旧的 `title`，以及修改人",
      request: { params: IdParam },
      responses: {
        200: jsonResponse("每次修改之前的版本", z.object({ items: z.array(RevisionSchema) })),
        403: errorResponse("不是作者或版主"),
        404: errorResponse("回复不存在"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      const revisions = await listRevisions(viewer, readerOf(c), c.req.valid("param").id);
      const items = revisions.map((r) => ({ ...r, created_at: unix(r.created_at) }));
      return c.json({ items }, 200);
    },
  )
  .openapi(
    createRoute(may.onWeb.admin, {
      method: "get",
      path: "/threads/{id}/aliases",
      summary: "匿名的人各是谁",
      description:
        "总体设计 §8.12。`{ items: [{ number, user }] }`，按编号排；每次查看记操作日志 `thread.reveal`",
      request: { params: IdParam },
      responses: {
        200: jsonResponse(
          "按编号排",
          z.object({
            items: z.array(z.object({ number: z.number(), user: UserBriefSchema })),
          }),
        ),
        403: errorResponse("不是管理员，或者不在网页上"),
        404: errorResponse("帖子不存在"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      const items = await revealAliases(actorOf(c, viewer), c.req.valid("param").id);
      return c.json({ items }, 200);
    },
  );
