import { z } from "@hono/zod-openapi";
import { reachOf } from "../../platform/access.ts";
import {
  actorOf,
  authorize,
  can,
  createRouter,
  errorResponse,
  IdParam,
  IntParam,
  jsonBody,
  jsonResponse,
  pageOf,
  unix,
  UnixSeconds,
} from "../../platform/http.ts";
import { createRoute, may, only, signedIn } from "../../platform/route.ts";
import { UserBriefSchema, UserRefSchema, WriterSchema } from "../users/schemas.ts";
import {
  clearArchiveFlags,
  countArchiveFlags,
  flagArchived,
  handleReport,
  lift,
  listArchiveFlags,
  listReports,
  reportBoost,
  reportPost,
  restrict,
} from "./service.ts";

const UserParam = z.object({ user: UserRefSchema });
const Reason = z.string().trim().min(1).max(200);

const ReportBody = jsonBody(z.object({ reason: Reason }));

const reported = {
  204: { description: "已举报" },
  403: errorResponse("不是成员，或者被禁言了"),
  404: errorResponse("内容不存在"),
  409: errorResponse("已经举报过了"),
};

const REPORT_STATUSES = ["open", "resolved", "dismissed"] as const;

const ReportSchema = z
  .object({
    id: z.number(),
    reason: z.string(),
    status: z
      .enum(REPORT_STATUSES)
      .meta({ description: "open 待处理，resolved 已处理，dismissed 已驳回" }),
    held: z.boolean().meta({
      description: "L4 举报等级比自己低的人，这一层先隐藏了；驳回时恢复",
    }),
    reporter: UserBriefSchema,
    post: z.object({
      id: z.number(),
      floor: z.number(),
      thread: z.object({ id: z.number(), title: z.string() }),
      author: WriterSchema,
      excerpt: z.string(),
      deleted: z.boolean(),
    }),
    boost: z
      .object({ id: z.number(), body: z.string(), user: WriterSchema })
      .nullable()
      .meta({ description: "举报的是这一层下的短评时" }),
    handler: UserBriefSchema.nullable(),
    handled_at: z.number().nullable(),
    created_at: z.number(),
  })
  .openapi("Report");

const flagged = {
  204: { description: "已保存" },
  400: errorResponse("这一层不是从群聊收录的"),
  403: errorResponse("不是成员，或者被禁言了"),
  404: errorResponse("回复不存在"),
};

const ArchiveFlagSchema = z
  .object({
    post: z.object({
      id: z.number(),
      floor: z.number(),
      thread: z.object({ id: z.number(), title: z.string() }),
      author: WriterSchema,
      excerpt: z.string(),
      created_at: z.number().meta({ description: "在群里发出的时间" }),
    }),
    count: z.number().meta({ description: "几个人反馈了" }),
    flagged_at: z.number().meta({ description: "最近一次反馈的时间" }),
  })
  .openapi("ArchiveFlag");

// Only the body says which it is: the handler asks for the permission of that one.
const restricts = signedIn("封禁要管理员 / `admin`，禁言要版主", "moderate", (c) =>
  authorize(c, can(c, "admin") ? "admin" : "moderate"),
);

export const moderationRoutes = createRouter()
  .openapi(
    createRoute(restricts, {
      method: "put",
      path: "/users/{user}/restriction",
      summary: "禁言或封禁",
      description:
        "`{ type, until, reason }`，`type` 为 `mute` 或 `ban`，`until` 是到期的 Unix 秒、`null` 为永久，已有的就换掉，封禁只有管理员能换；只能对普通成员（版主和管理员返回 `403`）。封禁同时让他所有设备下线。理由记进操作日志",
      request: {
        params: UserParam,
        body: jsonBody(
          z.object({
            type: z.enum(["mute", "ban"]),
            until: UnixSeconds.positive().nullable(),
            reason: Reason,
          }),
        ),
      },
      responses: {
        204: { description: "已生效" },
        403: errorResponse("没有权限，或者对方不是普通成员"),
        404: errorResponse("用户不存在"),
      },
    }),
    async (c) => {
      const { type, until, reason } = c.req.valid("json");
      const viewer = authorize(c, type === "ban" ? "admin" : "moderate");
      await restrict(actorOf(c, viewer), can(c, "admin"), c.req.valid("param").user, {
        type,
        until: until === null ? null : new Date(until * 1000),
        reason,
      });
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute(only("版主，解除封禁要管理员", may.moderate), {
      method: "delete",
      path: "/users/{user}/restriction",
      summary: "解除禁言或封禁",
      description: "可附 `{ reason }`。没有被限制返回 `404 not_restricted`",
      request: {
        params: UserParam,
        body: {
          required: false,
          content: { "application/json": { schema: z.object({ reason: Reason.optional() }) } },
        },
      },
      responses: {
        204: { description: "已解除" },
        403: errorResponse("没有权限"),
        404: errorResponse("用户不存在，或者没有被禁言或封禁"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      await lift(
        actorOf(c, viewer),
        can(c, "admin"),
        c.req.valid("param").user,
        c.req.valid("json").reason,
      );
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute(may.post, {
      method: "post",
      path: "/posts/{id}/report",
      summary: "举报楼层",
      description:
        "`{ reason }`（最多 200 个字）；每人对每层一次，再举报返回 `409 already_reported`；产生 `report.created` 事件。L4 举报等级比自己低的人的回复时，这一层先隐藏，驳回举报时恢复",
      request: { params: IdParam, body: ReportBody },
      responses: reported,
    }),
    async (c) => {
      const { viewer } = c.var;
      const reach = reachOf(viewer, c.var.token);
      await reportPost(
        actorOf(c, viewer),
        viewer,
        reach,
        c.req.valid("param").id,
        c.req.valid("json").reason,
      );
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute(may.post, {
      method: "post",
      path: "/boosts/{id}/report",
      summary: "举报短评",
      description: "`{ reason }`，每人对每条一次；短评被删时举报一并删掉",
      request: { params: IdParam, body: ReportBody },
      responses: reported,
    }),
    async (c) => {
      const { viewer } = c.var;
      const reach = reachOf(viewer, c.var.token);
      await reportBoost(
        actorOf(c, viewer),
        viewer,
        reach,
        c.req.valid("param").id,
        c.req.valid("json").reason,
      );
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute(may.moderate, {
      method: "get",
      path: "/admin/reports",
      summary: "举报，最新的在前",
      description:
        "每页 30 条。`status`（默认 `open`）、`cursor`（上一页最后一条的 ID）；每条带举报人、理由、被举报的楼层（帖子、楼层号、作者、摘要、是否已删除）或短评、处理人",
      request: {
        query: z.object({
          status: z.enum(REPORT_STATUSES).default("open"),
          cursor: IntParam.optional(),
        }),
      },
      responses: {
        200: jsonResponse("举报", pageOf(ReportSchema)),
        403: errorResponse("不是版主"),
      },
    }),
    async (c) => {
      const { status, cursor } = c.req.valid("query");
      const page = await listReports(status, cursor);
      return c.json(
        {
          items: page.items.map((r) => ({
            ...r,
            handled_at: r.handled_at && unix(r.handled_at),
            created_at: unix(r.created_at),
          })),
          next_cursor: page.next_cursor,
        },
        200,
      );
    },
  )
  .openapi(
    createRoute(may.moderate, {
      method: "patch",
      path: "/admin/reports/{id}",
      summary: "处理举报",
      description:
        "`{ status }`，可选 `resolved`（已处理，内容另外删除或隐藏）、`dismissed`（驳回）；记操作日志",
      request: {
        params: IdParam,
        body: jsonBody(z.object({ status: z.enum(["resolved", "dismissed"]) })),
      },
      responses: {
        204: { description: "已处理" },
        403: errorResponse("不是版主"),
        404: errorResponse("举报不存在"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      await handleReport(actorOf(c, viewer), c.req.valid("param").id, c.req.valid("json").status);
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute(may.post, {
      method: "put",
      path: "/posts/{id}/archive-flag",
      summary: "反馈这一层收录有误",
      description: "总体设计 §6.5，已反馈过的不变。不是从群聊收录的楼层返回 `400`",
      request: { params: IdParam },
      responses: flagged,
    }),
    async (c) => {
      const { viewer } = c.var;
      await flagArchived(viewer, reachOf(viewer, c.var.token), c.req.valid("param").id, true);
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute(may.post, {
      method: "delete",
      path: "/posts/{id}/archive-flag",
      summary: "撤回自己的收录有误反馈",
      request: { params: IdParam },
      responses: flagged,
    }),
    async (c) => {
      const { viewer } = c.var;
      await flagArchived(viewer, reachOf(viewer, c.var.token), c.req.valid("param").id, false);
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute(may.moderate, {
      method: "get",
      path: "/admin/archive-flags",
      summary: "被反馈收录有误、还公开着的楼层",
      description: "反馈的人多的在前，再按最近反馈的时间，最多 100 层",
      responses: {
        200: jsonResponse("楼层", z.object({ items: z.array(ArchiveFlagSchema) })),
        403: errorResponse("不是版主"),
      },
    }),
    async (c) => {
      const items = await listArchiveFlags();
      return c.json(
        {
          items: items.map((f) => ({
            ...f,
            post: { ...f.post, created_at: unix(f.post.created_at) },
            flagged_at: unix(f.flagged_at),
          })),
        },
        200,
      );
    },
  )
  .openapi(
    createRoute(may.moderate, {
      method: "get",
      path: "/admin/archive-flags/count",
      summary: "被反馈收录有误、还公开着的楼层有几层",
      description: "`{ count }`，后台的菜单上显示",
      responses: {
        200: jsonResponse("层数", z.object({ count: z.number() })),
        403: errorResponse("不是版主"),
      },
    }),
    async (c) => {
      return c.json({ count: await countArchiveFlags() }, 200);
    },
  )
  .openapi(
    createRoute(may.moderate, {
      method: "delete",
      path: "/admin/archive-flags/{id}",
      summary: "处理完一层的反馈",
      description:
        "`id` 是楼层的 ID。清掉它收到的全部反馈，楼层要隐藏的另外用 `PATCH`；没有反馈返回 `404 archive_flags_not_found`；记操作日志",
      request: { params: IdParam },
      responses: {
        204: { description: "已清除" },
        403: errorResponse("不是版主"),
        404: errorResponse("这一层没有反馈"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      await clearArchiveFlags(actorOf(c, viewer), c.req.valid("param").id);
      return c.body(null, 204);
    },
  );
