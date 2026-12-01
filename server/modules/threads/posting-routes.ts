import { createRoute, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { reachOf } from "../../platform/access.ts";
import {
  actorOf,
  type AppEnv,
  authorize,
  authorizePosting,
  can,
  createRouter,
  errorResponse,
  IdParam,
  Int,
  jsonBody,
  jsonResponse,
  readerOf,
} from "../../platform/http.ts";
import { renderMarkdown } from "../../platform/markdown.ts";
import { rateLimit } from "../../platform/rate-limit.ts";
import { CREATED_WITH_SOURCE, CreatedAt, createdWithSource, Source } from "../qq/schemas.ts";
import { showImages } from "../uploads/service.ts";
import { deletePost, deleteThread, editPost, editThread } from "./editing.ts";
import { createPost, createThread, MAX_BODY } from "./posting.ts";
import { setPostStatus, setThreadStatus } from "./review.ts";
import {
  postJson,
  postResponse,
  readerExtras,
  threadDetailJson,
  threadResponse,
} from "./routes.ts";
import { getPost, getThread } from "./service.ts";

// Abuse limits on posting (design §13): generous for a person, and for a bot token across everyone
// it posts for, so a runaway plugin stops there.
const MINUTE = 60_000;

const HOUR = 60 * MINUTE;

const THREADS_PER_HOUR = 20;

const REPLIES_PER_10_MINUTES = 60;

const BOT_POSTS_PER_MINUTE = 120;

function limitBot(c: Context<AppEnv>) {
  const { token } = c.var;
  if (token?.kind === "bot") rateLimit(`bot:${token.id}`, BOT_POSTS_PER_MINUTE, MINUTE);
}

const Markdown = z
  .string()
  .max(MAX_BODY)
  .refine((s) => s.trim().length > 0, "正文不能为空");

const Status = z.enum(["visible", "hidden"]).meta({
  description: "版主：visible 审核通过或恢复，hidden 隐藏",
});

const Reason = z
  .string()
  .trim()
  .max(200)
  .meta({ description: "隐藏的理由，告诉作者，记进操作日志" });

const Content = z.union([
  z.object({ markdown: Markdown }),
  z.object({
    onebot: z
      .array(z.object({ type: z.string(), data: z.record(z.string(), z.unknown()) }))
      .min(1)
      .max(200)
      .meta({ description: "OneBot v11 消息段，论坛转换成 Markdown" }),
  }),
]);

const Title = z.string().trim().min(4).max(80);

const SOON_S = 600;

const YEAR_S = 365 * 86_400;

// When something set at posting ends: far enough off to mean it, and within a year to catch a
// mistyped year.
function deadline(what: string) {
  return z
    .number()
    .int()
    .refine((t) => t >= Date.now() / 1000 + SOON_S, `${what}不能早于 10 分钟后`)
    .refine((t) => t <= Date.now() / 1000 + YEAR_S, `${what}不能晚于一年后`);
}

function distinct(items: string[]) {
  return new Set(items).size === items.length;
}

const PollRows = z
  .array(z.string().trim().min(1).max(30))
  .min(1)
  .max(10)
  .refine(distinct, "行不能重复");

const PollCloses = deadline("截止时间")
  .nullable()
  .default(null)
  .meta({ description: "截止时间，Unix 秒，10 分钟以后、一年以内；null 不限" });

// Strict, as the 保研定位 one is: a preset with the fields of a custom poll is refused, rather than
// taken for a custom one.
const CustomPoll = z
  .strictObject({
    options: z
      .array(z.string().trim().min(1).max(50))
      .min(2)
      .max(20)
      .refine(distinct, "选项不能重复"),
    rows: PollRows.nullable().default(null).meta({
      description: "分行投票的各行，每行用同一组选项各投一票，只能单选；null 是普通投票",
    }),
    multiple: z.boolean().default(false),
    max_choices: z
      .number()
      .int()
      .min(2)
      .nullable()
      .default(null)
      .meta({ description: "多选时最多选几项；null 不限" }),
    anonymous: z.boolean().default(false).meta({ description: "匿名投票" }),
    results: z.enum(["voted", "always"]).default("voted").meta({
      description: "voted 投过票或结束后才看得到结果，always 随时公开",
    }),
    closes_at: PollCloses,
  })
  .refine((p) => p.max_choices === null || p.max_choices < p.options.length, {
    message: "最多可选项数应少于选项总数",
    path: ["max_choices"],
  })
  .refine((p) => p.rows === null || !p.multiple, {
    message: "分行投票只能单选",
    path: ["multiple"],
  });

// The forum sets the options and the rest (design §8.14), so anything else is a mistake.
const PositioningPoll = z
  .strictObject({
    preset: z.literal("positioning"),
    rows: PollRows.meta({ description: "目标院校，每所一行" }),
  })
  .meta({ description: "保研定位" });

const PollInput = z
  .union([CustomPoll, PositioningPoll])
  .openapi("PollInput", { description: "选项、行、单选还是多选、是否匿名发出后都不能改" });

const LotteryInput = z
  .object({
    prizes: z
      .array(
        z.object({
          name: z.string().trim().min(1).max(50),
          winners: z.number().int().min(1).max(100).meta({ description: "抽几人" }),
        }),
      )
      .min(1)
      .max(10)
      .meta({ description: "奖项，按顺序开奖：参与的人排出先后后，先抽满第一个" }),
    entry: z.enum(["button", "reply"]).default("button").meta({
      description: "button 点按钮参与，reply 开奖前回复过帖子就算参与",
    }),
    min_level: z.number().int().min(0).max(5).default(0).meta({ description: "参与要几级" }),
    draws_at: deadline("开奖时间").meta({
      description: "开奖时间，Unix 秒，10 分钟以后、一年以内",
    }),
  })
  .openapi("LotteryInput", { description: "发出后都不能改" });

const Tags = z
  .array(z.string())
  .max(5)
  .transform((t) => [...new Set(t)]);

export const postingRoutes = createRouter()
  .openapi(
    createRoute({
      method: "post",
      path: "/threads",
      summary: "发帖；kind 不带时用版块的默认类型",
      request: {
        body: jsonBody(
          z
            .object({
              board: z.string(),
              title: Title,
              content: Content,
              kind: z.enum(["discussion", "question", "poll", "lottery"]).optional(),
              poll: PollInput.optional().meta({ description: "投票帖必带，其他类型不能带" }),
              lottery: LotteryInput.optional().meta({
                description: "抽奖帖必带，其他类型不能带",
              }),
              tags: Tags.default([]),
              source: Source.optional(),
              created_at: CreatedAt.optional(),
              anonymous: z.boolean().optional().meta({ description: "楼主匿名，发出后不能改" }),
              anonymous_replies: z
                .boolean()
                .optional()
                .meta({ description: "楼主以外的人回复时匿名，发出后不能改" }),
            })
            .refine((b) => (b.kind === "poll") === (b.poll !== undefined), {
              message: "投票帖要带 poll，其他类型不能带",
              path: ["poll"],
            })
            .refine((b) => (b.kind === "lottery") === (b.lottery !== undefined), {
              message: "抽奖帖要带 lottery，其他类型不能带",
              path: ["lottery"],
            })
            // Winners must find the author, and the list of them is public (design §8.13).
            .refine((b) => b.kind !== "lottery" || !(b.anonymous || b.anonymous_replies), {
              message: "抽奖帖不能匿名",
              path: ["anonymous"],
            })
            .refine(createdWithSource, CREATED_WITH_SOURCE),
        ),
      },
      responses: {
        201: threadResponse,
        400: errorResponse("标签不存在等"),
        403: errorResponse("不是成员，或者这个版块只有版主能发帖"),
        404: errorResponse("版块不存在"),
        409: errorResponse("有消息已经收录到论坛了，附上它所在的 thread_id 和 post_id"),
      },
    }),
    async (c) => {
      const viewer = authorizePosting(c, c.req.valid("json").source !== undefined);
      rateLimit(`thread:${viewer.id}`, THREADS_PER_HOUR, HOUR);
      limitBot(c);
      const reach = reachOf(viewer, c.var.token);
      const thread = await createThread(actorOf(c, viewer), viewer, reach, c.req.valid("json"));
      return c.json(threadDetailJson(thread, true), 201);
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/threads/{id}/posts",
      summary: "回复；reply_to_id 是回复同一帖子里的哪一条",
      request: {
        params: IdParam,
        body: jsonBody(
          z
            .object({
              content: Content,
              reply_to_id: Int.optional(),
              anonymous: z.boolean().optional().meta({
                description:
                  "这条回复是否匿名，只能在 my_anonymity 为 optional 的帖子里给，不给时实名；其他帖子按帖子的设置",
              }),
              source: Source.optional(),
              created_at: CreatedAt.optional(),
            })
            .refine(createdWithSource, CREATED_WITH_SOURCE),
        ),
      },
      responses: {
        201: postResponse,
        400: errorResponse("回复的那一层不在这个帖子里，或这个帖子里不能自己选择是否匿名"),
        403: errorResponse("不是成员，或者帖子已锁定"),
        404: errorResponse("帖子不存在"),
        409: errorResponse("有消息已经收录到论坛了，附上它所在的 thread_id 和 post_id"),
      },
    }),
    async (c) => {
      const viewer = authorizePosting(c, c.req.valid("json").source !== undefined);
      rateLimit(`post:${viewer.id}`, REPLIES_PER_10_MINUTES, 10 * MINUTE);
      limitBot(c);
      const post = await createPost(
        actorOf(c, viewer),
        viewer,
        reachOf(viewer, c.var.token),
        c.req.valid("param").id,
        c.req.valid("json"),
      );
      return c.json(postJson(post, "html", await readerExtras(readerOf(c), [])), 201);
    },
  )
  .openapi(
    createRoute({
      method: "patch",
      path: "/threads/{id}",
      summary: "修改帖子：作者可以改标题和标签；版主还可以移动版块、置顶、加精、锁定",
      request: {
        params: IdParam,
        body: jsonBody(
          z.object({
            title: Title.optional(),
            tags: Tags.optional(),
            board: z.string().optional(),
            pinned: z.number().int().min(0).max(2).optional(),
            featured: z.boolean().optional(),
            locked: z.boolean().optional(),
            status: Status.optional(),
            reason: Reason.optional(),
          }),
        ),
      },
      responses: {
        200: threadResponse,
        403: errorResponse("不是作者或版主，或者帖子已锁定"),
        404: errorResponse("帖子不存在"),
      },
    }),
    async (c) => {
      const viewer = authorizePosting(c);
      const { status, reason, ...change } = c.req.valid("json");
      const reach = reachOf(viewer, c.var.token);
      const id = c.req.valid("param").id;
      if (status !== undefined) {
        authorize(c, "moderate");
        await setThreadStatus(actorOf(c, viewer), viewer, reach, id, status, reason ?? null);
      }
      const thread =
        Object.keys(change).length === 0
          ? await getThread(id, readerOf(c))
          : await editThread(actorOf(c, viewer), viewer, can(c, "moderate"), reach, id, change);
      return c.json(threadDetailJson(thread, true), 200);
    },
  )
  .openapi(
    createRoute({
      method: "delete",
      path: "/threads/{id}",
      summary: "删除帖子；有人回复后作者不能删，只有版主能删",
      request: { params: IdParam },
      responses: {
        204: { description: "已删除" },
        403: errorResponse("不是作者或版主，或者已经有人回复"),
        404: errorResponse("帖子不存在"),
      },
    }),
    async (c) => {
      const viewer = authorize(c, "act");
      const reach = reachOf(viewer, c.var.token);
      const id = c.req.valid("param").id;
      await deleteThread(actorOf(c, viewer), viewer, can(c, "moderate"), reach, id);
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute({
      method: "patch",
      path: "/posts/{id}",
      summary:
        "修改回复或主楼的正文，旧的正文进编辑记录；收录的楼层可以带上完整的来源消息；版主还可以审核通过、隐藏或恢复（主楼随帖子）",
      request: {
        params: IdParam,
        body: jsonBody(
          z
            .object({
              content: Content.optional(),
              source: Source.optional().meta({ description: "这一层整理自的全部消息" }),
              status: Status.optional(),
              reason: Reason.optional(),
            })
            .refine((b) => b.content || b.status, "content 和 status 至少带一个")
            .refine((b) => !b.source || b.content, {
              message: "source 要和 content 一起带",
              path: ["source"],
            }),
        ),
      },
      responses: {
        200: postResponse,
        400: errorResponse("改的是主楼的状态"),
        403: errorResponse("不是作者或版主，或者帖子已锁定"),
        404: errorResponse("回复不存在"),
        409: errorResponse("有消息已经收录在别的楼层，附上它所在的 thread_id 和 post_id"),
      },
    }),
    async (c) => {
      const { content, source, status, reason } = c.req.valid("json");
      const viewer = authorizePosting(c, source !== undefined);
      const reach = reachOf(viewer, c.var.token);
      const id = c.req.valid("param").id;
      if (status !== undefined) {
        authorize(c, "moderate");
        await setPostStatus(actorOf(c, viewer), viewer, reach, id, status, reason ?? null);
      }
      if (content) {
        await editPost(actorOf(c, viewer), viewer, can(c, "moderate"), reach, id, {
          content,
          source,
        });
      }
      const post = await getPost(id, readerOf(c));
      return c.json(postJson(post, "html", await readerExtras(readerOf(c), [post])), 200);
    },
  )
  .openapi(
    createRoute({
      method: "delete",
      path: "/posts/{id}",
      summary: "删除回复；楼层号保留，显示为已删除。主楼不能单独删除",
      request: { params: IdParam },
      responses: {
        204: { description: "已删除" },
        400: errorResponse("这是主楼"),
        403: errorResponse("不是作者或版主，或者帖子已锁定"),
        404: errorResponse("回复不存在"),
      },
    }),
    async (c) => {
      const viewer = authorize(c, "act");
      const reach = reachOf(viewer, c.var.token);
      const id = c.req.valid("param").id;
      await deletePost(actorOf(c, viewer), viewer, can(c, "moderate"), reach, id);
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/preview",
      summary: "预览：把 Markdown 渲染成发布后的 HTML，编辑器边写边看",
      request: { body: jsonBody(z.object({ markdown: z.string().max(MAX_BODY) })) },
      responses: {
        200: jsonResponse("渲染结果", z.object({ html: z.string() })),
        403: errorResponse("不是成员"),
        429: errorResponse("预览太频繁"),
      },
    }),
    async (c) => {
      const viewer = authorizePosting(c);
      rateLimit(`preview:${viewer.id}`, 120, 60_000);
      const { html } = await renderMarkdown(c.req.valid("json").markdown, showImages);
      return c.json({ html }, 200);
    },
  );
