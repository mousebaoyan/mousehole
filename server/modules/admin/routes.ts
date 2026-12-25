import { z } from "@hono/zod-openapi";
import {
  actorOf,
  createRouter,
  errorResponse,
  jsonBody,
  jsonResponse,
  unix,
} from "../../platform/http.ts";
import { createRoute, may } from "../../platform/route.ts";
import { testMailboxes } from "../../platform/mail.ts";
import { getSettings } from "../../platform/settings.ts";
import { botListening } from "../events/service.ts";
import { emailPolicies, NOTIFICATION_TYPES } from "../notifications/service.ts";
import { countArchiveFlags, countOpenReports } from "../moderation/service.ts";
import { countOpenSuggestions } from "../threads/suggestions.ts";
import { RULE_KEYS } from "../risk/rules.ts";
import { contentStats } from "../threads/review.ts";
import { uploadBytes } from "../uploads/service.ts";
import { memberStats } from "../users/activity.ts";
import { UserBriefSchema, UserRefSchema } from "../users/schemas.ts";
import { databaseBytes, payeeOf, updateSettings } from "./service.ts";

const SiteSettings = z.object({
  banner: z.string().trim().max(200).meta({ description: "公告横幅，空字符串不显示" }),
  guest_titles: z.boolean().meta({
    description: "访客能在列表里看到仅成员版块的帖子标题；关掉后只看得到公开的版块",
  }),
  summaries: z.boolean().meta({ description: "显示 AI 总结，并给插件派写总结的活" }),
  proxy_optional: z.boolean().meta({ description: "成员能不能自己关掉群聊收录" }),
  usage_optional: z.boolean().meta({ description: "成员能不能在鼠兜里关掉使用数据" }),
});

const LoginSettings = z.object({
  code: z.boolean(),
  link: z.boolean(),
  email: z.boolean(),
  code_hint: z.string().max(100),
});

const SmtpAccount = z.object({
  host: z.string().trim().min(1).max(200),
  port: z.number().int().min(1).max(65535),
  secure: z.boolean(),
  user: z.string().trim().min(1).max(200),
});

// Up to this many mailboxes to send from.
const MAX_MAILBOXES = 10;

const BotSettings = z.object({ require_operator: z.boolean() });

const EmailPolicy = z.enum(["on", "off", "never"]).meta({
  description: "on：默认发邮件；off：默认不发，成员可以自己打开；never：不发，成员也不能打开",
});

const WeeklySettings = z
  .object({
    enabled: z.boolean().meta({ description: "是否发每周影响力邮件" }),
    min_reads: z.number().int().min(0).max(10000).meta({ description: "一周被读至少几次" }),
    min_likes: z.number().int().min(0).max(10000).meta({ description: "同时获赞至少几次" }),
    top_likes: z
      .number()
      .int()
      .min(1)
      .max(10000)
      .meta({ description: "一层一周获赞至少几次才写进邮件" }),
  })
  .meta({ description: "每周影响力邮件：被读和获赞都达到门槛，或者有回答被采纳，才发" });

// What the payee's codes hold (design §8.21); empty is not set.
const WECHAT_CODE = /^(wxp:\/\/\S+)?$/;
const ALIPAY_CODE = /^(https:\/\/qr\.alipay\.com\/\S+)?$/;

const RiskLimit = z
  .object({ watch: z.number().positive().nullable(), ban: z.number().positive().nullable() })
  .refine((l) => l.watch === null || l.ban === null || l.watch <= l.ban, "封禁线不能低于提醒线");

const RiskSettings = z
  .object({
    enabled: z.boolean().meta({ description: "关掉后不再判断，访问日志照记" }),
    ban: z.boolean().meta({ description: "超过封禁线时自动封禁；关掉时只记录" }),
    notice: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .meta({ description: "因风控被封禁的人登录时看到的话，写明怎么申诉" }),
    limits: z.partialRecord(z.enum(RULE_KEYS), RiskLimit).meta({
      description: "和默认不同的界线：watch 提醒线，ban 封禁线，null 是不设",
    }),
  })
  .meta({ description: "风控（总体设计 §10.2）" });

const SettingsSchema = z
  .object({
    site: SiteSettings,
    login: LoginSettings,
    smtp: z.object({
      accounts: z
        .array(SmtpAccount.extend({ password_set: z.boolean() }))
        .meta({ description: "发信邮箱，按顺序用，一个发不出去就换下一个" }),
    }),
    bot: BotSettings,
    notify: z.object({
      email: z
        .record(z.string(), EmailPolicy)
        .meta({ description: "每类通知是否发邮件；成员没改过的按这里的默认" }),
      unactivated: z.boolean().meta({ description: "没登录过论坛的成员也发通知邮件和每周来信" }),
    }),
    weekly: WeeklySettings,
    sponsor: z
      .object({
        payee: UserBriefSchema.extend({ qq: z.number().nullable() })
          .nullable()
          .meta({ description: "收款人；没设为 null" }),
        wechat: z.string().meta({ description: "微信收款码的内容，没设为空字符串" }),
        alipay: z.string().meta({ description: "支付宝收款码的内容，没设为空字符串" }),
      })
      .meta({ description: "赞助" }),
    risk: RiskSettings,
  })
  .openapi("Settings");

export const adminRoutes = createRouter()
  .openapi(
    createRoute(may.guest, {
      method: "get",
      path: "/site",
      summary: "页面要用的站点设置",
      description: "`{ banner }`，公告横幅，空字符串不显示",
      responses: {
        200: jsonResponse("站点设置", z.object({ banner: z.string() })),
      },
    }),
    async (c) => c.json({ banner: (await getSettings()).site.banner }, 200),
  )
  .openapi(
    createRoute(may.admin, {
      method: "get",
      path: "/admin/overview",
      summary: "后台概览",
      description:
        "`members`（`total`、`activated`、`frozen`，不算 bot 和站长）、`content`（`threads_today`、`posts_today`：今天公开的帖子和回复，按北京时间；`pending`：待审核；`reports`：待处理的举报；`suggestions`：待处理的修改建议；`archive_flags`：被反馈收录有误、还公开着的楼层）、`events`（`streams`：现在连着的事件流；`polled_at`：最近一次按游标拉取的时间，进程重启后为 `null`）、`storage`（`database`、`uploads`：数据库和上传图片占用的字节数）；群的同步状态见 `/admin/groups`",
      responses: {
        200: jsonResponse(
          "群的同步状态见 /admin/groups",
          z.object({
            members: z.object({
              total: z.number(),
              activated: z.number(),
              frozen: z.number(),
            }),
            content: z.object({
              threads_today: z.number().meta({ description: "今天（北京时间）公开的帖子" }),
              posts_today: z.number().meta({ description: "今天公开的回复" }),
              pending: z.number().meta({ description: "待审核的帖子和回复" }),
              reports: z.number().meta({ description: "待处理的举报" }),
              archive_flags: z.number().meta({ description: "被反馈收录有误、还没处理的楼层" }),
              suggestions: z.number().meta({ description: "待处理的修改建议" }),
            }),
            events: z.object({
              streams: z.number().meta({ description: "现在连着的事件流" }),
              polled_at: z
                .number()
                .nullable()
                .meta({ description: "最近一次按游标拉取事件的时间，进程重启后为 null" }),
            }),
            storage: z.object({
              database: z.number().meta({ description: "数据库占用的字节数" }),
              uploads: z.number().meta({ description: "上传的图片占用的字节数，两种尺寸合计" }),
            }),
          }),
        ),
        403: errorResponse("不是管理员"),
      },
    }),
    async (c) => {
      const [members, content, reports, archive_flags, suggestions, database, uploads] =
        await Promise.all([
          memberStats(),
          contentStats(),
          countOpenReports(),
          countArchiveFlags(),
          countOpenSuggestions(),
          databaseBytes(),
          uploadBytes(),
        ]);
      const events = botListening();
      return c.json(
        {
          members,
          content: { ...content, reports, archive_flags, suggestions },
          events: {
            streams: events.streams,
            polled_at: events.polled_at && unix(events.polled_at),
          },
          storage: { database, uploads },
        },
        200,
      );
    },
  )
  .openapi(
    createRoute(may.owner, {
      method: "get",
      path: "/admin/settings",
      summary: "站点设置",
      description:
        "按分组返回。`site`（`banner` 公告横幅，`guest_titles` 访客能否看到仅成员版块的帖子标题，`summaries` 是否显示和生成 AI 总结，`proxy_optional`、`usage_optional` 成员能不能自己关掉群聊收录和鼠兜的使用数据）、`login`（三种登录方式的开关和口令提示）、`smtp`（`accounts`：发信邮箱，按使用的顺序，每个是 `host`、`port`、`secure`、`user`，密码只返回 `password_set`）、`bot`（`require_operator`）、`notify`（`email`：每类通知的邮件规则，`on` 默认发送、`off` 默认不发、`never` 不发送，成员也不能打开；`unactivated`：未激活的成员也发通知邮件和每周来信，默认 `false`）、`weekly`（每周来信：`enabled`，`min_reads`、`min_likes` 被读和获赞的门槛，`top_likes` 写进信里的楼层至少几个赞）、`sponsor`（赞助：`payee` 收款人，同用户简要信息，另带 `qq`，没设为 `null`；`wechat`、`alipay` 收款码的内容，没设为空字符串）、`risk`（风控：`enabled`、`ban` 是否自动封禁、`notice` 被封禁的人看到的话、`limits` 和默认不同的界线）",
      responses: {
        200: jsonResponse("当前设置", SettingsSchema),
        403: errorResponse("不是站长，或者用 bot token 调用"),
      },
    }),
    async (c) => {
      const { site, login, smtp, bot, notify, weekly, sponsor, risk } = await getSettings();
      const accounts = smtp.accounts.map(({ password, ...rest }) => ({
        ...rest,
        password_set: password !== "",
      }));
      return c.json(
        {
          site,
          login,
          smtp: { accounts },
          bot,
          notify: { email: await emailPolicies(), unactivated: notify.unactivated },
          weekly,
          sponsor: {
            ...sponsor,
            payee: sponsor.payee === null ? null : await payeeOf(sponsor.payee),
          },
          risk,
        },
        200,
      );
    },
  )
  .openapi(
    createRoute(may.owner, {
      method: "patch",
      path: "/admin/settings",
      summary: "修改站点设置，立即生效",
      description:
        "只改带了的分组和字段。`smtp.accounts` 整组替换，最多 10 个；某个邮箱不带 `password` 就沿用这个账号原来的密码；`notify.email` 只改带了的类型；`sponsor.payee` 写用户（ID 或 `qq:号码`）或 `null`，只能是管理员，`wechat` 要以 `wxp://` 开头、`alipay` 要以 `https://qr.alipay.com/` 开头，都最多 200 个字，不对返回 `400`。改了的字段连同改前改后的值记进操作日志，密码只记哪个邮箱的改了",
      request: {
        body: jsonBody(
          z.object({
            site: SiteSettings.partial().optional(),
            login: LoginSettings.partial().optional(),
            smtp: z
              .object({
                accounts: z
                  .array(SmtpAccount.extend({ password: z.string().max(200).optional() }))
                  .max(MAX_MAILBOXES),
              })
              .optional(),
            bot: BotSettings.partial().optional(),
            notify: z
              .object({
                email: z.partialRecord(z.enum(NOTIFICATION_TYPES), EmailPolicy).optional(),
                unactivated: z.boolean().optional(),
              })
              .optional(),
            weekly: WeeklySettings.partial().optional(),
            risk: RiskSettings.partial().optional(),
            sponsor: z
              .object({
                payee: UserRefSchema.nullable().meta({ description: "只能是管理员" }),
                // Real ones run under 100; far longer won't fit in a code.
                wechat: z
                  .string()
                  .trim()
                  .max(200)
                  .regex(WECHAT_CODE, "微信收款码的内容应以 wxp:// 开头"),
                alipay: z
                  .string()
                  .trim()
                  .max(200)
                  .regex(ALIPAY_CODE, "支付宝收款码的内容应以 https://qr.alipay.com/ 开头"),
              })
              .partial()
              .optional(),
          }),
        ),
      },
      responses: {
        204: { description: "已保存" },
        400: errorResponse("收款人不是管理员，或者收款码的内容不对"),
        403: errorResponse("不是站长，或者用 bot token 调用"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      await updateSettings(actorOf(c, viewer), c.req.valid("json"));
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute(may.owner, {
      method: "post",
      path: "/admin/settings/test-email",
      summary: "用发信邮箱发测试邮件",
      description:
        "`{ qq }`。每个发信邮箱各发一封测试邮件，返回 `results`，每项是 `user` 和失败的原因 `error`（成功为 `null`）；发出去的邮箱不再歇着；还没配置发信邮箱返回 `503 email_not_configured`",
      request: {
        body: jsonBody(z.object({ qq: z.number().int().min(10000) })),
      },
      responses: {
        200: jsonResponse(
          "每个邮箱的结果，按设置里的顺序",
          z.object({
            results: z.array(
              z.object({
                user: z.string(),
                error: z.string().nullable().meta({ description: "发送失败的原因" }),
              }),
            ),
          }),
        ),
        403: errorResponse("不是站长，或者用 bot token 调用"),
        503: errorResponse("邮件服务还没有配置"),
      },
    }),
    async (c) => {
      const results = await testMailboxes(`${c.req.valid("json").qq}@qq.com`);
      return c.json({ results }, 200);
    },
  );
