import { z } from "@hono/zod-openapi";
import {
  createRouter,
  errorResponse,
  Int,
  jsonBody,
  jsonResponse,
  readerOf,
  unix,
} from "../../platform/http.ts";
import { createRoute, may } from "../../platform/route.ts";
import { MAX_BODY } from "../threads/posting.ts";
import { assertVisible } from "../threads/service.ts";
import { deleteDraft, DRAFT_KINDS, getDraft, listDrafts, saveDraft } from "./service.ts";
import { LOTTERY_ENTRIES, POLL_RESULTS } from "../threads/types.ts";

// `new` for the new thread, or the ID of the thread a reply is for.
const KeyParam = z.object({
  key: z
    .string()
    .regex(/^(new|\d{1,9})$/, "应为 new 或帖子 ID")
    .transform((k) => (k === "new" ? null : Number(k))),
});

const DraftPollSchema = z
  .object({
    options: z.array(z.string().max(50)).max(20),
    multiple: z.boolean(),
    max_choices: z.number().int().nullable(),
    anonymous: z.boolean(),
    results: z.enum(POLL_RESULTS),
    days: z.number().int().min(1).max(30).nullable().meta({ description: "选的是几天后截止" }),
    closes_at: z.number().int().nullable().meta({ description: "自定义的截止时间" }),
  })
  .openapi("DraftPoll", {
    description:
      "写了一半的投票，选项可以是空的；截止时间是 days 或 closes_at，其余字段同发帖的 poll",
  });

const DraftLotterySchema = z
  .object({
    prizes: z
      .array(z.object({ name: z.string().max(50), winners: z.number().int().min(1).max(100) }))
      .max(10),
    entry: z.enum(LOTTERY_ENTRIES),
    min_level: z.number().int().min(0).max(5),
    days: z.number().int().min(1).max(30).nullable().meta({ description: "选的是几天后开奖" }),
    draws_at: z.number().int().nullable().meta({ description: "自定义的开奖时间" }),
  })
  .openapi("DraftLottery", {
    description:
      "写了一半的抽奖，奖品可以是空的；开奖时间是 days 或 draws_at，其余字段同发帖的 lottery",
  });

const DraftPositioningSchema = z
  .object({
    fields: z
      .record(z.string(), z.string().max(200))
      .meta({ description: "各项背景，键是编辑器定的" }),
    schools: z.array(z.string().max(30)).max(10),
  })
  .openapi("DraftPositioning", {
    description: "写了一半的保研定位：各项背景和目标院校，可以是空的",
  });

const DraftSchema = z
  .object({
    thread_id: z.number().nullable().meta({ description: "回复哪个帖子；null 是发帖" }),
    title: z.string(),
    board: z.string().nullable(),
    kind: z.enum(DRAFT_KINDS).nullable(),
    poll: DraftPollSchema.nullable(),
    lottery: DraftLotterySchema.nullable(),
    positioning: DraftPositioningSchema.nullable(),
    tags: z.array(z.string()),
    author_anonymous: z.boolean(),
    anonymous_replies: z.boolean(),
    body: z.string().meta({ description: "Markdown" }),
    reply_to: z
      .object({ id: z.number(), floor: z.number(), name: z.string() })
      .nullable()
      .meta({ description: "回复的是哪一层" }),
    updated_at: z.number(),
  })
  .openapi("Draft");

const notFound = errorResponse("没有这份草稿");
const signedOut = errorResponse("没有登录；bot 返回 403");

export const draftsRoutes = createRouter()
  .openapi(
    createRoute(may.onWeb.read, {
      method: "get",
      path: "/me/drafts",
      summary: "自己的草稿，最近改过的在前",
      description:
        "`thread`（回复的帖子 `{ id, title, my_anonymity }`，`my_anonymity` 同帖子详情；发帖的为 `null`）、`title`、`excerpt`（正文前 100 个字）、`updated_at`",
      responses: {
        200: jsonResponse(
          "草稿",
          z.object({
            items: z.array(
              z.object({
                thread: z
                  .object({
                    id: z.number(),
                    title: z.string(),
                    my_anonymity: z.enum(["named", "anonymous", "optional"]).meta({
                      description: "自己在这个帖子里回复时是否匿名，同帖子详情的 my_anonymity",
                    }),
                  })
                  .nullable()
                  .meta({ description: "回复的是哪个帖子；发帖的草稿为 null" }),
                title: z.string(),
                excerpt: z.string().meta({ description: "正文的前 100 个字" }),
                updated_at: z.number(),
              }),
            ),
          }),
        ),
        401: signedOut,
      },
    }),
    async (c) => {
      const items = await listDrafts(c.var.viewer.id);
      return c.json({ items: items.map((d) => ({ ...d, updated_at: unix(d.updated_at) })) }, 200);
    },
  )
  .openapi(
    createRoute(may.onWeb.read, {
      method: "get",
      path: "/me/drafts/{key}",
      summary: "一份草稿",
      description:
        "`key` 为 `new` 是发帖的，为帖子 ID 是回复这个帖子的；没有返回 `404 draft_not_found`",
      request: { params: KeyParam },
      responses: {
        200: jsonResponse("草稿", DraftSchema),
        401: signedOut,
        404: notFound,
      },
    }),
    async (c) => {
      const draft = await getDraft(c.var.viewer.id, c.req.valid("param").key);
      return c.json({ ...draft, updated_at: unix(draft.updated_at) }, 200);
    },
  )
  .openapi(
    createRoute(may.onWeb.read, {
      method: "put",
      path: "/me/drafts/{key}",
      summary: "保存草稿，整份替换",
      description:
        "`{ body, title?, board?, kind?, poll?, lottery?, positioning?, tags?, author_anonymous?, anonymous_replies?, reply_to_id? }`，回复的草稿用 `author_anonymous` 记这条回复是否匿名；回复的帖子不存在返回 `404`，不在这个帖子里的 `reply_to_id`、不存在的版块不保存。发帖、回复成功后论坛删掉对应的草稿，180 天没动过的每天清理",
      request: {
        params: KeyParam,
        body: jsonBody(
          z.object({
            body: z.string().max(MAX_BODY),
            title: z.string().max(80).optional(),
            board: z.string().nullable().optional(),
            kind: z.enum(DRAFT_KINDS).nullable().optional(),
            poll: DraftPollSchema.nullable().optional(),
            lottery: DraftLotterySchema.nullable().optional(),
            positioning: DraftPositioningSchema.nullable().optional(),
            tags: z.array(z.string().max(20)).max(5).optional(),
            author_anonymous: z.boolean().optional(),
            anonymous_replies: z.boolean().optional(),
            reply_to_id: Int.nullable().optional(),
          }),
        ),
      },
      responses: {
        204: { description: "已保存" },
        401: signedOut,
        404: errorResponse("帖子不存在"),
      },
    }),
    async (c) => {
      const { key } = c.req.valid("param");
      if (key !== null) await assertVisible(key, readerOf(c));
      await saveDraft(c.var.viewer.id, key, c.req.valid("json"));
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute(may.onWeb.read, {
      method: "delete",
      path: "/me/drafts/{key}",
      summary: "放弃草稿",
      request: { params: KeyParam },
      responses: { 204: { description: "已删除" }, 401: signedOut, 404: notFound },
    }),
    async (c) => {
      await deleteDraft(c.var.viewer.id, c.req.valid("param").key);
      return c.body(null, 204);
    },
  );
