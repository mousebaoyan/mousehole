import { z } from "@hono/zod-openapi";
import type { SSEStreamingApi } from "hono/streaming";
import { reachOf } from "../../platform/access.ts";
import {
  createRouter,
  errorResponse,
  jsonBody,
  jsonResponse,
  pageOf,
  unix,
} from "../../platform/http.ts";
import { dropShown } from "../../platform/mail.ts";
import { createRoute, may } from "../../platform/route.ts";
import { liveStream } from "../../platform/sse.ts";
import { WriterSchema } from "../users/schemas.ts";
import { countUnread, listNotifications, markRead } from "./inbox.ts";
import { onSiteNews, onUnreadChange } from "./live.ts";
import { NOTIFICATION_TYPES } from "./types.ts";

const NotificationSchema = z
  .object({
    id: z.number(),
    type: z.enum(NOTIFICATION_TYPES).meta({
      description:
        "reply 回复了我的楼层，thread_reply 回复了我的帖子、没指定哪一层，mention @了我，like 赞了我的楼层，boost 给我的楼层留了短评，watching 关注的帖子有新楼层，following 关注的人发了新帖，solved 我的回答被采纳，moderation 版主审核或隐藏了我的内容，suggestion 修改建议，level 我升级了，lottery 抽奖开奖或取消了，badge 得到了徽章，sponsor 赞助",
    }),
    actor: WriterSchema.nullable().meta({ description: "最近触发的人；匿名时是编号" }),
    count: z.number().meta({ description: "合并了几次：点赞、短评按楼层，新楼层按帖子" }),
    thread: z
      .object({
        id: z.number(),
        title: z.string().meta({ description: "帖子隐藏、删除了或者看不了了是空字符串" }),
      })
      .nullable()
      .meta({ description: "升级的通知为 null" }),
    post: z
      .object({ id: z.number(), floor: z.number() })
      .nullable()
      .meta({ description: "新的那一层；点赞和短评是被赞的那一层；升级的通知为 null" }),
    excerpt: z
      .string()
      .meta({ description: "这一层正文的前 80 个字；删掉、隐藏了或者看不了了是空字符串" }),
    data: z.record(z.string(), z.string()).meta({
      description:
        "like 带最近的 emoji；boost 带最近的短评 body，短评删掉了或者看不了了就没有；moderation 带 action（approve 通过、reject 不通过、hide 隐藏、unhide 恢复、merge 并进了别的帖子，thread 是留下的帖子）和 reason；suggestion 带 kind（new 有人建议修改我的帖子，accepted、rejected 我的建议被同意或未被同意，applied 版主照建议修改了我的帖子）；level 带 level；lottery 带 result（won 中奖、lost 没中、drawn 自己发起的开奖了、cancelled 取消了），中奖的还带 prize，奖项名；badge 带 badge_id 和 name；sponsor 带 action（pending 有人登记了，发给收款人；confirmed 确认或补录了、rejected 没收到，发给赞助的人）、amount（以分记）和没收到的 reason",
    }),
    read: z.boolean(),
    created_at: z.number(),
  })
  .openapi("Notification");

// Seldom enough to let a phone sleep, often enough that carriers don't drop the connection.
const APP_HEARTBEAT_MS = 270_000;

// Also the MCP's tools' (server/agent/mcp.ts).
export const NotificationsQuery = z.object({
  unread_only: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  cursor: z.string().optional(),
});

export const ReadNotifications = z.union([
  z.object({ ids: z.array(z.number().int()).min(1).max(100) }),
  z.object({ all: z.literal(true) }),
]);

export const notificationsRoutes = createRouter()
  .openapi(
    createRoute(may.act, {
      method: "get",
      path: "/notifications",
      summary: "通知，最新的在前",
      description: "每页 30 条，合并的通知有新动静时排到前面。`unread_only`、`cursor`",
      request: {
        query: NotificationsQuery,
      },
      responses: {
        200: jsonResponse("通知", pageOf(NotificationSchema)),
        401: errorResponse("没有登录"),
        403: errorResponse("不是成员"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      const { unread_only, cursor } = c.req.valid("query");
      const page = await listNotifications(
        viewer.id,
        reachOf(viewer, c.var.token),
        unread_only,
        cursor,
      );
      return c.json(
        {
          items: page.items.map((n) => ({ ...n, created_at: unix(n.created_at) })),
          next_cursor: page.next_cursor,
        },
        200,
      );
    },
  )
  .openapi(
    createRoute(may.act, {
      method: "get",
      path: "/notifications/unread-count",
      summary: "未读通知数",
      description: "`{ count }`",
      responses: {
        200: jsonResponse("未读数", z.object({ count: z.number() })),
        401: errorResponse("没有登录"),
        403: errorResponse("不是成员"),
      },
    }),
    async (c) => c.json({ count: await countUnread(c.var.viewer.id) }, 200),
  )
  .openapi(
    createRoute(may.act, {
      method: "post",
      path: "/notifications/read",
      summary: "把通知标为已读",
      description: "`{ ids }`（最多 100 条）或 `{ all: true }`",
      request: {
        body: jsonBody(ReadNotifications),
      },
      responses: {
        204: { description: "已标为已读" },
        401: errorResponse("没有登录"),
        403: errorResponse("不是成员"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      const body = c.req.valid("json");
      await markRead(viewer.id, "ids" in body ? body.ids : "all");
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute(may.onWeb.act, {
      method: "post",
      path: "/notifications/shown",
      summary: "手机上已经弹出了通知",
      description:
        "总体设计 §6.8，鼠兜用。`{ shown: [{ id, count }] }`，最多 100 条，照 `GET /notifications` 给的写；这几条还在等手机的提醒邮件不再发。合并的通知弹出以后又有新动静的，`count` 变了，那封照发",
      request: {
        body: jsonBody(
          z.object({
            shown: z
              .array(z.object({ id: z.number().int(), count: z.number().int() }))
              .min(1)
              .max(100),
          }),
        ),
      },
      responses: {
        204: { description: "已记下" },
        401: errorResponse("没有登录"),
        403: errorResponse("不是成员"),
      },
    }),
    async (c) => {
      await dropShown(c.var.viewer.id, c.req.valid("json").shown);
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute(may.onWeb.read, {
      method: "get",
      path: "/stream",
      summary: "自己的未读通知数（SSE）",
      description:
        "连上时和每次变化时推一条 `unread` 事件，`data` 是未读数；每 20 秒一条心跳注释。`app=true` 是鼠兜在后台连的（总体设计 §6.8）：另有 `site` 事件，`data` 是有新消息的自家网站的主机名，心跳改成 4 分半一条",
      request: { query: z.object({ app: z.enum(["true", "false"]).optional() }) },
      responses: {
        200: {
          description: "text/event-stream；每 20 秒一条心跳注释",
          content: { "text/event-stream": { schema: z.string() } },
        },
        401: errorResponse("没有登录"),
      },
    }),
    (c) => {
      const { viewer } = c.var;
      const unread = async (stream: SSEStreamingApi) =>
        stream.writeSSE({ event: "unread", data: String(await countUnread(viewer.id)) });
      if (c.req.valid("query").app !== "true") {
        return liveStream(c, (changed) => onUnreadChange(viewer.id, changed), unread);
      }
      let counted = false;
      const sites = new Set<string>();
      return liveStream(
        c,
        (changed) => {
          const stops = [
            onUnreadChange(viewer.id, () => {
              counted = false;
              changed();
            }),
            onSiteNews(viewer.id, (site) => {
              sites.add(site);
              changed();
            }),
          ];
          return () => stops.forEach((stop) => stop());
        },
        async (stream) => {
          if (!counted) {
            counted = true;
            await unread(stream);
          }
          for (const site of sites) {
            sites.delete(site);
            await stream.writeSSE({ event: "site", data: site });
          }
        },
        APP_HEARTBEAT_MS,
      );
    },
  );
