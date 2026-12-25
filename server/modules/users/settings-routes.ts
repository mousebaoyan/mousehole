import { z } from "@hono/zod-openapi";
import type { Actor } from "../../platform/access.ts";
import { AppError } from "../../platform/errors.ts";
import {
  actorOf,
  clientIp,
  createRouter,
  errorResponse,
  Int,
  jsonBody,
  jsonResponse,
  unix,
  UnixSeconds,
} from "../../platform/http.ts";
import { createRoute, may } from "../../platform/route.ts";
import { signedUnsubscribe } from "../../platform/mail.ts";
import { rateLimit } from "../../platform/rate-limit.ts";
import { setCustomName } from "../members/service.ts";
import { NOTIFICATION_TYPES } from "../notifications/service.ts";
import { exportOwnBoosts } from "../reactions/service.ts";
import { exportOwnPosts } from "../threads/user-posts.ts";
import {
  BACKGROUND_OPACITY,
  BACKGROUNDS,
  FRAMES,
  PINS_MAX,
  SHOWCASE_MAX,
  SHOWN_BADGES,
  STATUS_MAX,
  THEMES,
} from "./customization.ts";
import { settingsJson, SettingsSchema } from "./routes.ts";
import { getUser } from "./service.ts";
import { MAX_BIO, updateSettings } from "./settings.ts";
import { STATUSES } from "../threads/types.ts";

const ExportSchema = z.object({
  exported_at: z.number(),
  user: z.object({
    id: z.number(),
    qq: z.number().nullable(),
    display_name: z.string(),
    bio: z.string(),
  }),
  posts: z.array(
    z.object({
      id: z.number(),
      thread_id: z.number(),
      title: z.string(),
      board: z.string(),
      floor: z.number().meta({ description: "1 是主楼，也就是自己发的帖子" }),
      body: z.string().meta({ description: "Markdown 原文" }),
      status: z.enum(STATUSES),
      created_at: z.number(),
      edited_at: z.number().nullable(),
    }),
  ),
  boosts: z.array(
    z.object({
      thread_id: z.number(),
      floor: z.number(),
      body: z.string(),
      created_at: z.number(),
    }),
  ),
  bookmarks: z.array(
    z.object({ thread_id: z.number(), title: z.string(), bookmarked_at: z.number().nullable() }),
  ),
});

export const settingsRoutes = createRouter()
  .openapi(
    createRoute(may.read, {
      method: "get",
      path: "/me/settings",
      summary: "自己的设置",
      description: "个性化的各项见总体设计 §8.16",
      responses: {
        200: jsonResponse("设置", SettingsSchema),
        401: errorResponse("未登录"),
      },
    }),
    async (c) => c.json(await settingsJson(c.var.viewer.id), 200),
  )
  .openapi(
    createRoute(may.onWeb.read, {
      method: "get",
      path: "/me/export",
      summary: "导出自己的全部内容",
      description:
        "作为附件 `mousehole-{id}.json` 下载：`user`（`id`、`qq`、`display_name`、`bio`）、`posts`（发过的主楼和回复，Markdown 原文，含待审核和已隐藏的，不含删掉的；`floor` 为 1 的就是自己发的帖子）、`boosts`、`bookmarks`；每小时最多 3 次",
      responses: {
        200: jsonResponse("JSON 文件", ExportSchema),
        401: errorResponse("未登录"),
        403: errorResponse("bot 不能代为导出"),
        429: errorResponse("导出太频繁"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      rateLimit(`export:${viewer.id}`, 3, 60 * 60_000);
      const [user, { posts, bookmarks }, boosts] = await Promise.all([
        getUser({ id: viewer.id }, viewer.id),
        exportOwnPosts(viewer.id),
        exportOwnBoosts(viewer.id),
      ]);
      c.header("content-disposition", `attachment; filename="mousehole-${viewer.id}.json"`);
      return c.json(
        {
          exported_at: unix(new Date()),
          user: { id: user.id, qq: user.qq, display_name: user.display_name, bio: user.bio },
          posts: posts.map((p) => ({
            ...p,
            created_at: unix(p.created_at),
            edited_at: p.edited_at && unix(p.edited_at),
          })),
          boosts: boosts.map((b) => ({ ...b, created_at: unix(b.created_at) })),
          bookmarks: bookmarks.map((b) => ({
            ...b,
            bookmarked_at: b.bookmarked_at && unix(b.bookmarked_at),
          })),
        },
        200,
      );
    },
  )
  .openapi(
    createRoute(may.act, {
      method: "patch",
      path: "/me",
      summary: "修改自己的设置，只改带了的字段",
      description:
        "返回改好的设置。`custom_name`（最多 24 个字，`null` 改回跟着 QQ，显示名随即重算）、`custom_bio`（最多 60 个字，`null` 改回跟着 QQ）、`allow_proxy`、`hide_from_guests`、`relations_public`、`title_badge_id`（只能是自己得到的金徽章或银徽章，否则 `400 badge_not_title`；`null` 改回 QQ 的专属头衔）、个性化（总体设计 §8.16；和现在不同又没解锁的返回 `403 cosmetic_locked`）：`background`（预设的 key，`null` 是不用背景；上传的用 `PUT /me/background`）、`background_opacity`（背景浓淡，20–100 的整数）、`frame`、`theme`（`null` 改回默认）；`shown_badge_ids`（最多 3 枚自己得到的徽章，否则 `400 badge_not_owned`；`null` 改回默认规则）；`user_status`（`{ emoji, text, until }`，`text` 最多 30 个字，`until` 是 Unix 秒、`null` 是不清除；整个为 `null` 是清除状态）；`pins`（最多 6 个自己发的、没匿名、没删除、没隐藏的帖子 ID，否则 `400 thread_not_pinnable`）；`showcase`（最多 1000 个字，`null` 是不要展柜）、`weekly_email`、`notify_email`、`notify_prefs`（每类的 `site`、`email` 都可以只带一个，只改带了的开关；没改过的开关跟着站长设的默认值）",
      request: {
        body: jsonBody(
          z.object({
            custom_name: z
              .string()
              .trim()
              .min(1)
              .max(24)
              .regex(/^[^\n\r]*$/, "名字不能换行")
              .nullable()
              .optional()
              .meta({ description: "最多 24 个字；null 是改回跟着 QQ" }),
            custom_bio: z
              .string()
              .trim()
              .max(MAX_BIO)
              .nullable()
              .optional()
              .meta({ description: "最多 60 个字；null 是改回跟着 QQ" }),
            allow_proxy: z.boolean().optional(),
            hide_from_guests: z.boolean().optional(),
            relations_public: z.boolean().optional(),
            title_badge_id: Int.nullable()
              .optional()
              .meta({ description: "自己得到的金徽章或银徽章；null 改回 QQ 的专属头衔" }),
            shown_badge_ids: z
              .array(Int)
              .max(SHOWN_BADGES)
              .refine((ids) => new Set(ids).size === ids.length, "展示徽章不能重复")
              .nullable()
              .optional()
              .meta({
                description: "最多 3 枚自己得到的徽章，按顺序；[] 是不展示，null 改回默认规则",
              }),
            theme: z.enum(THEMES).nullable().optional().meta({ description: "null 改回默认" }),
            frame: z.enum(FRAMES).nullable().optional().meta({ description: "null 是不用" }),
            background: z.enum(BACKGROUNDS).nullable().optional().meta({
              description: "预设背景的 key，null 是不用背景；上传的用 PUT /me/background",
            }),
            background_opacity: z
              .number()
              .int()
              .min(BACKGROUND_OPACITY.min)
              .max(BACKGROUND_OPACITY.max)
              .optional()
              .meta({ description: "背景浓淡，20–100 的百分数" }),
            user_status: z
              .object({
                emoji: z
                  .string()
                  .max(32)
                  .refine(
                    (e) =>
                      [...new Intl.Segmenter().segment(e)].length === 1 &&
                      /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(e),
                    "请选择一个表情",
                  ),
                text: z.string().trim().min(1).max(STATUS_MAX),
                until: UnixSeconds.nullable(),
              })
              .nullable()
              .optional()
              .meta({
                description:
                  "表情加一句话，until 是自动清除的 Unix 秒，null 是不清除；整个为 null 是清除状态",
              }),
            pins: z
              .array(Int)
              .max(PINS_MAX)
              .refine((ids) => new Set(ids).size === ids.length, "代表作不能重复")
              .optional()
              .meta({ description: "代表作：自己公开发布的帖子 ID，按顺序" }),
            showcase: z
              .string()
              .trim()
              .min(1)
              .max(SHOWCASE_MAX)
              .nullable()
              .optional()
              .meta({ description: "展柜的 Markdown，null 是不要展柜" }),
            weekly_email: z.boolean().optional(),
            notify_email: z.boolean().optional(),
            notify_prefs: z
              .partialRecord(
                z.enum(NOTIFICATION_TYPES),
                z.object({ site: z.boolean().optional(), email: z.boolean().optional() }),
              )
              .optional(),
          }),
        ),
      },
      responses: {
        200: jsonResponse("改好的设置", SettingsSchema),
        400: errorResponse(
          "不是自己的金徽章或银徽章，展示了没得到的徽章，或者代表作不是自己公开的帖子",
        ),
        403: errorResponse(
          "不是成员，选了还没解锁的背景、头像框（cosmetic_locked），或者不能自己关掉 `allow_proxy`",
        ),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      const { custom_name, ...change } = c.req.valid("json");
      await updateSettings(actorOf(c, viewer), change);
      if (custom_name !== undefined)
        await setCustomName(actorOf(c, viewer), viewer.id, custom_name);
      return c.json(await settingsJson(viewer.id), 200);
    },
  )
  .openapi(
    createRoute(may.guest, {
      method: "post",
      path: "/mail/unsubscribe",
      summary: "按邮件里的退订链接关掉一类邮件",
      description:
        "`{ user_id, kind, sig }`，取自链接的 `u`、`k`、`s`，`kind` 是通知类型或 `weekly`（每周来信），见总体设计 §8.6。和在设置里关一样，记进操作日志。成功返回 204，签名不对返回 `400 unsubscribe_invalid`",
      request: {
        body: jsonBody(
          z.object({
            user_id: Int,
            kind: z.enum([...NOTIFICATION_TYPES, "weekly"]),
            sig: z.string().max(64),
          }),
        ),
      },
      responses: {
        204: { description: "已关闭" },
        400: errorResponse("链接无效"),
      },
    }),
    async (c) => {
      const { user_id, kind, sig } = c.req.valid("json");
      if (!signedUnsubscribe(user_id, kind, sig)) {
        throw new AppError(400, "unsubscribe_invalid", "退订链接无效，请在设置中关闭邮件提醒");
      }
      const actor: Actor = {
        userId: user_id,
        operatorId: null,
        tokenId: null,
        via: "web",
        ip: clientIp(c),
        userAgent: c.req.header("user-agent") ?? null,
      };
      await updateSettings(
        actor,
        kind === "weekly"
          ? { weekly_email: false }
          : { notify_prefs: { [kind]: { email: false } } },
      );
      return c.body(null, 204);
    },
  );
