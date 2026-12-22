import { z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { readFile } from "node:fs/promises";
import { isMember, reachOf, type Restriction, restrictionOf } from "../../platform/access.ts";
import { env } from "../../platform/env.ts";
import { AppError } from "../../platform/errors.ts";
import {
  actorOf,
  createRouter,
  errorResponse,
  jsonBody,
  jsonResponse,
  pageOf,
  unix,
} from "../../platform/http.ts";
import { createRoute, may, only } from "../../platform/route.ts";
import { getSettings as getSiteSettings } from "../../platform/settings.ts";
import { SITE_NAME, STAFF, MEMBER_STATUSES, ROLES, reaches } from "../../platform/site.ts";
import { countUserBadges } from "../badges/service.ts";
import { coinBalance } from "../coins/service.ts";
import { notifyPrefs } from "../notifications/service.ts";
import { countMine, listPins } from "../threads/lists.ts";
import { AVATARS_DIR } from "./avatars.ts";
import { backgroundOf, BACKGROUNDS_DIR, backgroundUrls } from "./backgrounds.ts";
import { BACKGROUND_PRESETS, BACKGROUNDS, unlockedFrames, UPLOAD_LEVEL } from "./customization.ts";
import { findUsers, listMembers, MEMBER_SORTS, searchUsers } from "./directory.ts";
import { UserBriefSchema, UserRefSchema, BadgeBriefSchema } from "./schemas.ts";
import { findUserId, getProfile, getUser } from "./service.ts";
import { getSettings, getShowcase, setQqBio } from "./settings.ts";

const RestrictionSchema = z
  .object({ type: z.enum(["mute", "ban"]), until: z.number().nullable() })
  .nullable();

const MeSchema = z
  .object({
    id: z.number(),
    display_name: z.string(),
    avatar_url: z.string().nullable(),
    role: z.enum(ROLES),
    level: z.number(),
    qq: z.number().nullable().meta({ description: "站长账号没有 QQ 号，为 null" }),
    member_status: z.enum(MEMBER_STATUSES),
    restriction: RestrictionSchema.meta({
      description: "禁言（mute）或封禁（ban）和到期时间，没有为 null",
    }),
    activated: z.boolean(),
    coins: z.number().meta({ description: "鼠币余额" }),
    counts: z
      .object({ posted: z.number(), bookmarked: z.number(), read: z.number(), badges: z.number() })
      .meta({
        description: "侧栏用：发过或回复过、收藏、读过的帖子数，只算看得到的；得到的徽章有几种",
      }),
  })
  .openapi("Me");

// Behind a card and a page (design §8.16): a preset, or their own picture cut for each.
export const BackgroundUrls = z.object({ card_url: z.string(), profile_url: z.string() });
const BackgroundSchema = z
  .union([z.object({ preset: z.enum(BACKGROUNDS), moving: z.boolean() }), BackgroundUrls])
  .nullable()
  .meta({
    description:
      "背景：预设的 { preset, moving }，moving 是兑换了动态版；或上传的两张图。没有为 null",
  });

const UserSchema = UserBriefSchema.extend({
  members_only: z.literal(false),
  bio: z.string(),
  theme: z.string().nullable().meta({ description: "主题色；null 是默认的海青" }),
  background: BackgroundSchema,
  background_opacity: z.number().meta({ description: "背景浓淡，20–100 的百分数" }),
  card: z.string().nullable().optional().meta({
    description:
      "群名片，取自主群，不在主群时取最早加入的群，都不在为 null；这一项和下面两项只给成员和 bot",
  }),
  joined_at: z.number().nullable().optional().meta({ description: "加入这个群的时间" }),
  last_sent_at: z
    .number()
    .nullable()
    .optional()
    .meta({ description: "最近一次在这个群发言，精确到小时" }),
  qq: z.number().nullable().optional().meta({
    description:
      "qq 只给成员和 bot，站点设置为公开时也给访客，站长账号为 null；member_status、activated 只给成员和 bot",
  }),
  restriction: RestrictionSchema.optional().meta({
    description: "禁言（mute）或封禁（ban）和到期时间；只给本人和版主",
  }),
  followed: z.boolean().optional().meta({ description: "自己是否关注了 TA；只在登录时有" }),
  endorsed: z.boolean().optional().meta({ description: "自己是否认可了 TA；只在登录时有" }),
  member_status: z.enum(MEMBER_STATUSES).optional(),
  activated: z.boolean().optional(),
  relations_public: z.boolean().optional().meta({ description: "TA 是否公开赞和关系；只给成员" }),
  badges: z.array(BadgeBriefSchema).meta({
    description: "TA 选的展示徽章，按选的顺序；没选过的最多 3 枚，金的在前，同档的最近得到的在前",
  }),
  stats: z.object({
    threads: z.number(),
    posts: z.number(),
    likes: z.number().meta({ description: "获赞数" }),
    days_visited: z.number(),
    read_seconds: z.number(),
    threads_read: z.number(),
    posts_read: z.number(),
    followers: z.number(),
    following: z.number(),
    endorsements: z.number(),
    solved: z.number().meta({ description: "在别人的问答帖里被采纳的回答数" }),
    badges: z.number().meta({ description: "得到的徽章有几种" }),
    people_reached: z.number().meta({ description: "帮到的人：读过 TA 至少一层的人数" }),
    reads: z.number().meta({ description: "被读次数：别人第一次读到 TA 的一层算一次" }),
    reads_week: z.number().optional().meta({ description: "最近 7 天的被读次数，只给本人" }),
  }),
}).openapi("User");

// What guests get of someone who keeps their content from them (design §8.10).
const MembersOnlyUserSchema = UserBriefSchema.extend({ members_only: z.literal(true) }).openapi(
  "MembersOnlyUser",
);

export const UserParam = z.object({ user: UserRefSchema });

function restrictionJson(r: Restriction) {
  return r && { type: r.type, until: r.until && unix(r.until) };
}

const Switches = z.object({
  site: z.boolean(),
  email: z.boolean().nullable().meta({ description: "null：站长不允许这类通知发邮件" }),
});

export const SettingsSchema = z
  .object({
    custom_name: z.string().nullable().meta({ description: "自己起的名字；null 是跟着 QQ" }),
    custom_bio: z.string().nullable().meta({ description: "自己写的个性签名；null 是跟着 QQ" }),
    qq_bio: z.string().meta({ description: "QQ 的个性签名，由 bot 推送" }),
    avatar_custom: z.boolean().meta({ description: "头像是自己上传的；false 是跟着 QQ" }),
    allow_proxy: z.boolean().meta({ description: "是否允许 bot 代自己发帖、回复等" }),
    hide_from_guests: z.boolean().meta({ description: "我的内容不给访客看" }),
    relations_public: z
      .boolean()
      .meta({ description: "公开我的赞和关系：赞过、概要里的名单、关注和认可的名单" }),
    title_badge_id: z
      .number()
      .nullable()
      .meta({ description: "当头衔的徽章；null 是 QQ 的专属头衔" }),
    title_badges: z
      .array(BadgeBriefSchema)
      .meta({ description: "能当头衔的徽章：自己得到的金徽章和银徽章" }),
    shown_badge_ids: z
      .array(z.number())
      .nullable()
      .meta({ description: "资料卡上展示的徽章，按顺序；null 是没选过，按默认规则" }),
    badges: z.array(BadgeBriefSchema).meta({ description: "自己得到的全部徽章，选展示徽章用" }),
    theme: z.string().nullable().meta({ description: "主题色；null 是默认的海青" }),
    background: z
      .string()
      .nullable()
      .meta({ description: "背景：预设的 key，上传的为 custom，没有为 null" }),
    background_urls: BackgroundUrls.nullable().meta({ description: "上传的背景，没有为 null" }),
    background_opacity: z.number().meta({ description: "背景浓淡，20–100 的百分数" }),
    frame: z.string().nullable().meta({ description: "头像框；null 是不用" }),
    unlocked: z.object({
      backgrounds: z.array(z.string()).meta({ description: "能选的预设背景" }),
      frames: z.array(z.string()).meta({ description: "能选的头像框" }),
      upload: z.boolean().meta({ description: "能不能上传自己的背景" }),
    }),
    owned: z
      .object({
        backgrounds: z.array(z.string()),
        frames: z.array(z.string()),
        avatar: z.boolean().meta({ description: "兑换了动态头像" }),
      })
      .meta({ description: "兑换了的动态版，key 的列表；上传背景的为 custom" }),
    coins: z.number().meta({ description: "鼠币余额" }),
    user_status: z
      .object({ emoji: z.string(), text: z.string(), until: z.number().nullable() })
      .nullable()
      .meta({ description: "状态；until 是自动清除的时间，null 是不清除" }),
    pins: z
      .array(z.object({ id: z.number(), title: z.string() }))
      .meta({ description: "代表作，按顺序；删除、隐藏了的不在里面" }),
    showcase: z.string().nullable().meta({ description: "展柜的 Markdown 原文" }),
    weekly_email: z.boolean().meta({ description: "收每周影响力邮件" }),
    notify_email: z.boolean().meta({ description: "邮件提醒的总开关；关掉后哪类通知都不发邮件" }),
    notify_prefs: z.record(z.string(), Switches).meta({
      description:
        "每类通知的站内（site）和邮件（email）开关；自己没改过的跟着站长设的默认值，站长设为不发送的类型 email 是 null",
    }),
  })
  .openapi("MySettings");

export async function settingsJson(userId: number) {
  const { level, role, background_version, badge_unlocks, looks, ...settings } =
    await getSettings(userId);
  return {
    ...settings,
    background_urls:
      settings.background === "custom" ? backgroundUrls(userId, background_version) : null,
    unlocked: {
      backgrounds: BACKGROUNDS.filter((key) =>
        reaches({ level, role }, BACKGROUND_PRESETS[key].level),
      ),
      frames: unlockedFrames({ level, role }, badge_unlocks),
      upload: reaches({ level, role }, UPLOAD_LEVEL),
    },
    owned: {
      backgrounds: looks.filter((l) => l.kind === "background").map((l) => l.key),
      frames: looks.filter((l) => l.kind === "frame").map((l) => l.key),
      avatar: looks.some((l) => l.kind === "avatar"),
    },
    coins: await coinBalance(userId),
    notify_prefs: await notifyPrefs(settings.notify_prefs),
  };
}

export const usersRoutes = createRouter()
  .openapi(
    createRoute(may.read, {
      method: "get",
      path: "/users",
      summary: "找成员，编辑器的 @ 补全用",
      description:
        "`q`：最多 8 个，匹配和排序同 `/users/search`；不含冻结的账号。每项比用户简要信息多一个 `qq`",
      request: { query: z.object({ q: z.string().trim().min(1).max(20) }) },
      responses: {
        200: jsonResponse(
          "找到的成员",
          z.object({ items: z.array(UserBriefSchema.extend({ qq: z.number() })) }),
        ),
        401: errorResponse("没有登录"),
      },
    }),
    async (c) => {
      return c.json({ items: await searchUsers(c.req.valid("query").q) }, 200);
    },
  )
  // Before /users/{user}, which would take "search" for a user.
  .openapi(
    createRoute(only("成员", may.read), {
      method: "get",
      path: "/users/search",
      summary: "搜索页找人",
      description:
        '每页 20 个。`q`（最多 30 个字）、`cursor`。名字、所在群（启用的群、还没退）的群名片、QQ 昵称包含 `q` 的，`q` 是 5 位以上的数字时还有 QQ 号以它开头的；QQ 号正好是它的在前，再是还在群里的、名字以它开头的，再按最近活跃；不含 bot 和站长。每项比用户简要信息多 `qq`、`frozen`（已冻结）、`thread_count`、`post_count` 和 `match`：名字以外对上的，`{ field: "card", text, group }` 是 `group` 群里的群名片，`{ field: "qq_nickname", text, group: null }` 是 QQ 昵称，名字或 QQ 号对上的为 `null`。冻结的账号返回 `403`',
      request: {
        query: z.object({
          q: z.string().trim().min(1).max(30),
          cursor: z.coerce.number().int().min(0).default(0),
        }),
      },
      responses: {
        200: jsonResponse(
          "找到的用户",
          pageOf(
            UserBriefSchema.extend({
              qq: z.number(),
              frozen: z.boolean().meta({ description: "已冻结（退了所有的群）" }),
              thread_count: z.number(),
              post_count: z.number(),
              match: z
                .object({
                  field: z.enum(["card", "qq_nickname"]),
                  text: z.string(),
                  group: z.string().nullable(),
                })
                .nullable()
                .meta({
                  description:
                    "名字以外对上的：card 是 group 群里的群名片，qq_nickname 是 QQ 昵称；名字或 QQ 号对上的为 null",
                }),
            }),
          ),
        ),
        401: errorResponse("没有登录"),
        403: errorResponse("不是成员"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      if (!isMember(viewer, c.var.token)) throw new AppError(403, "forbidden", "仅成员可查看");
      const { q, cursor } = c.req.valid("query");
      return c.json(await findUsers(q, cursor), 200);
    },
  )
  .openapi(
    createRoute(may.guest, {
      method: "get",
      path: "/users/{user}",
      summary: "资料卡",
      description:
        "`members_only` 为 `false`。显示名、头像、角色、专属头衔、个性签名，以及统计（帖子数、回复数、获赞数、认可数、被采纳的回答数 `solved`、徽章有几种 `badges`、访问天数、阅读时间、读过的帖子和回复数、帮到的人 `people_reached`、被读次数 `reads`；本人另有最近 7 天的 `reads_week`），`badges`（本人选的展示徽章，按选的顺序；没选过的最多 3 枚，金的在前，同档的最近得到的在前），以及个性化（总体设计 §8.16）：`frame`、`user_status` 同楼层里的用户，`background`（预设的 `{ preset, moving }` 或上传的 `{ card_url, profile_url }`，没有为 `null`）、`background_opacity`（背景浓淡，20–100）、`theme`（`null` 是默认）；QQ 号，群名片、入群时间和最近发言时间（和名字取自同一个群），是否冻结、是否激活、是否公开赞和关系（`relations_public`）只给成员和 bot。统计里还有关注数、粉丝数和认可数；登录时带 `followed`、`endorsed`，表示自己是否关注、认可了 TA。本人设置了不给访客看时，访客只拿到 `id`、显示名、头像、角色和等级，`members_only` 为 `true`",
      request: { params: UserParam },
      responses: {
        200: jsonResponse(
          "用户；本人设置了不给访客看时，访客只拿到名字和头像，members_only 为 true",
          z.discriminatedUnion("members_only", [UserSchema, MembersOnlyUserSchema]),
        ),
        404: errorResponse("用户不存在"),
      },
    }),
    async (c) => {
      const { viewer, token } = c.var;
      const u = await getUser(c.req.valid("param").user, viewer?.id ?? null);
      const members = isMember(viewer, token);
      const brief = {
        id: u.id,
        display_name: u.display_name,
        avatar_url: u.avatar_url,
        role: u.role,
        level: u.level,
        frame: u.frame,
      };
      if (u.hide_from_guests && !members) {
        return c.json(
          { ...brief, title: "", title_tier: null, user_status: null, members_only: true as const },
          200,
        );
      }
      const { site } = await getSiteSettings();
      return c.json(
        {
          ...brief,
          members_only: false as const,
          title: u.title,
          title_tier: u.title_tier,
          user_status: u.user_status,
          bio: u.bio,
          theme: u.theme,
          background: backgroundOf(u.id, u.background, u.background_version, u.background_bought),
          background_opacity: u.background_opacity,
          badges: u.badges,
          // Like a group's member list, which people outside it can't see, unless the site
          // shows QQ numbers to everyone.
          ...((members || site.qq_public) && { qq: u.qq }),
          ...(members && {
            card: u.card,
            joined_at: u.joined_at && unix(u.joined_at),
            last_sent_at: u.last_sent_at && unix(u.last_sent_at),
            member_status: u.member_status,
            activated: u.activated_at !== null,
            relations_public: u.relations_public,
          }),
          ...(viewer && { followed: u.followed, endorsed: u.endorsed }),
          ...(viewer &&
            (viewer.id === u.id || STAFF.includes(viewer.role)) && {
              restriction: restrictionJson(restrictionOf(u.restriction, u.restricted_until)),
            }),
          stats: {
            threads: u.thread_count,
            posts: u.post_count,
            likes: u.like_received,
            days_visited: u.days_visited,
            read_seconds: u.read_seconds,
            threads_read: u.threads_read,
            posts_read: u.posts_read,
            followers: u.followers,
            following: u.following,
            endorsements: u.endorsements,
            solved: u.solved,
            badges: u.badge_count,
            people_reached: u.people_reached,
            reads: u.reads,
            ...(viewer?.id === u.id && { reads_week: u.reads_week }),
          },
        },
        200,
      );
    },
  )
  .openapi(
    createRoute(may.guest, {
      method: "get",
      path: "/users/{user}/showcase",
      summary: "个人主页上的展柜和代表作",
      description:
        "总体设计 §8.16，资料卡用不到，所以单独取。`showcase_html`（渲染好的展柜，图片显示成链接，没有为 `null`）、`pins`（按 TA 排的顺序，每项 `{ id, title, board, reply_count, like_count }`；删除、隐藏了的和看的人打不开的不在里面）。TA 设置了不给访客看时，访客拿到的都是空的",
      request: { params: UserParam },
      responses: {
        200: jsonResponse(
          "看的人打不开的代表作不在里面；TA 不给访客看时，访客拿到的都是空的",
          z.object({
            showcase_html: z.string().nullable(),
            pins: z.array(
              z.object({
                id: z.number(),
                title: z.string(),
                board: z.object({ slug: z.string(), name: z.string(), color: z.string() }),
                reply_count: z.number(),
                like_count: z.number(),
              }),
            ),
          }),
        ),
        404: errorResponse("用户不存在"),
      },
    }),
    async (c) => {
      const { viewer, token } = c.var;
      const shown = await getShowcase(c.req.valid("param").user);
      if (shown.hide_from_guests && !isMember(viewer, token)) {
        return c.json({ showcase_html: null, pins: [] }, 200);
      }
      const pins = shown.pins.length > 0 ? await listPins(reachOf(viewer, token), shown.pins) : [];
      return c.json(
        {
          showcase_html: shown.html,
          pins: pins.map((t) => ({
            id: t.id,
            title: t.title,
            board: { slug: t.board_slug, name: t.board_name, color: t.board_color },
            reply_count: t.reply_count,
            like_count: t.like_count,
          })),
        },
        200,
      );
    },
  )
  .openapi(
    createRoute(may.bot.sync, {
      method: "put",
      path: "/bot/users/{user}/bio",
      summary: "推送 QQ 的个性签名",
      description:
        "`{ bio }`，超过 60 个字的截掉；本人没写过自己的签名时显示它。插件在收到 `member.activated` 时查询后推送",
      request: {
        params: UserParam,
        body: jsonBody(z.object({ bio: z.string().max(1000) })),
      },
      responses: { 204: { description: "已更新" }, 404: errorResponse("用户不存在") },
    }),
    async (c) => {
      const { viewer } = c.var;
      const userId = await findUserId(c.req.valid("param").user);
      await setQqBio(actorOf(c, viewer), userId, c.req.valid("json").bio);
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute(may.profile, {
      method: "get",
      path: "/me",
      summary: "当前用户",
      description: "bot 代表某人时返回这个人",
      responses: {
        200: jsonResponse("当前用户", MeSchema),
        401: errorResponse("没有登录"),
        403: errorResponse("token 没有 profile 范围"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      const { id } = viewer;
      const [{ activated_at, ...profile }, coins, mine, badges] = await Promise.all([
        getProfile(id),
        coinBalance(id),
        countMine(reachOf(viewer, c.var.token), id),
        countUserBadges(id),
      ]);
      return c.json(
        {
          ...profile,
          restriction: restrictionJson(viewer.restriction),
          activated: activated_at !== null,
          coins,
          counts: { ...mine, badges },
        },
        200,
      );
    },
  )
  .openapi(
    createRoute(may.moderate, {
      method: "get",
      path: "/admin/members",
      summary: "成员列表",
      description:
        "每页 50 个。`q`（名字或 QQ 昵称包含它；是数字时也按 QQ 号开头）、`status`（`member`、`frozen`）、`activated`（`true`、`false`）、`role`、`level`、`restricted`（只看禁言或封禁中的）、`email`（邮件提醒的总开关）、`seen_within`（N 天内访问过）、`unseen_for`（N 天以上没访问，含从没访问的）、`sort`（`created_at`，默认；`activated_at`、`last_seen_at`、`level`、`thread_count`、`post_count`、`like_received`、`people_reached`、`days_visited`）、`order`（`desc`，默认；`asc`；没有值的总排在最后）、`page`（从 1 起）；返回 `items`、`total`、`pages`，每人带 `level`、`level_locked`、`notify_email`、`created_at`、`activated_at`、`last_seen_at` 和能排序的几项计数",
      request: {
        query: z.object({
          q: z.string().trim().min(1).max(30).optional(),
          status: z.enum(MEMBER_STATUSES).optional(),
          activated: z
            .enum(["true", "false"])
            .optional()
            .transform((v) => (v === undefined ? undefined : v === "true")),
          role: z.enum(ROLES).optional(),
          level: z.coerce.number().int().min(0).max(5).optional(),
          restricted: z
            .enum(["true", "false"])
            .optional()
            .transform((v) => v === "true"),
          email: z
            .enum(["true", "false"])
            .optional()
            .transform((v) => (v === undefined ? undefined : v === "true"))
            .meta({ description: "邮件提醒的总开关" }),
          seen_within: z.coerce
            .number()
            .int()
            .min(1)
            .max(36_500)
            .optional()
            .meta({ description: "最近 N 天内访问过" }),
          unseen_for: z.coerce
            .number()
            .int()
            .min(1)
            .max(36_500)
            .optional()
            .meta({ description: "N 天以上没访问，包括从没访问过的" }),
          sort: z.enum(MEMBER_SORTS).default("created_at"),
          order: z.enum(["asc", "desc"]).default("desc"),
          page: z.coerce.number().int().min(1).default(1),
        }),
      },
      responses: {
        200: jsonResponse(
          "成员",
          z.object({
            items: z.array(
              z.object({
                id: z.number(),
                display_name: z.string(),
                avatar_url: z.string().nullable(),
                qq: z.number().nullable(),
                role: z.enum(ROLES),
                role_locked: z.boolean(),
                level: z.number(),
                level_locked: z.boolean(),
                member_status: z.enum(MEMBER_STATUSES),
                restriction: RestrictionSchema,
                notify_email: z.boolean(),
                created_at: z.number(),
                activated_at: z.number().nullable(),
                last_seen_at: z.number().nullable(),
                thread_count: z.number(),
                post_count: z.number(),
                like_received: z.number(),
                people_reached: z.number(),
                days_visited: z.number(),
              }),
            ),
            total: z.number(),
            pages: z.number(),
          }),
        ),
        403: errorResponse("不是版主"),
      },
    }),
    async (c) => {
      const { items, total, pages } = await listMembers(c.req.valid("query"));
      return c.json(
        {
          items: items.map(
            ({ restriction, restricted_until, created_at, activated_at, last_seen_at, ...m }) => ({
              ...m,
              restriction: restrictionJson(restrictionOf(restriction, restricted_until)),
              created_at: unix(created_at),
              activated_at: activated_at && unix(activated_at),
              last_seen_at: last_seen_at && unix(last_seen_at),
            }),
          ),
          total,
          pages,
        },
        200,
      );
    },
  );

const SITE = new URL(env.PUBLIC_URL).origin;

// Registered ahead of sessions in app.ts, as avatars are. Larger than avatars, so like uploaded
// images, other sites' pages may not show them (design §11.2).
export async function serveBackground(c: Context) {
  const referer = c.req.header("referer");
  if (referer !== undefined && URL.parse(referer)?.origin !== SITE) {
    throw new AppError(403, "forbidden", `背景只能在${SITE_NAME}的页面里显示`);
  }
  const file = await readFile(`${BACKGROUNDS_DIR}/${c.req.param("file")}`).catch(
    (error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        throw new AppError(404, "not_found", "背景不存在");
      }
      throw error;
    },
  );
  return c.body(file, 200, {
    "content-type": "image/webp",
    "cache-control": "public, max-age=31536000, immutable",
  });
}

// Registered ahead of sessions in app.ts: avatars are public, and their addresses carry the
// version, so they can be cached for good.
export async function serveAvatar(c: Context) {
  const file = await readFile(`${AVATARS_DIR}/${c.req.param("file")}`).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw new AppError(404, "not_found", "头像不存在");
    }
    throw error;
  });
  return c.body(file, 200, {
    "content-type": "image/webp",
    "cache-control": "public, max-age=31536000, immutable",
  });
}
