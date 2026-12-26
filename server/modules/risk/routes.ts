import { z } from "@hono/zod-openapi";
import { stream } from "hono/streaming";
import type { Viewer } from "../../platform/access.ts";
import {
  actorOf,
  createRouter,
  errorResponse,
  IdParam,
  IntParam,
  jsonBody,
  jsonResponse,
  pageOf,
  unix,
} from "../../platform/http.ts";
import { createRoute, may } from "../../platform/route.ts";
import { getSettings } from "../../platform/settings.ts";
import { UserBriefSchema, UserRefSchema } from "../users/schemas.ts";
import { getCase, listRequests } from "./evidence.ts";
import { APP_ROOM, labelOf, limitsOf, RULE_KEYS, RULES, type Tripped } from "./rules.ts";
import {
  banByHand,
  CASE_STATUSES,
  clear,
  countUnseen,
  listCases,
  noteOn,
  sayReader,
} from "./service.ts";

const Status = z.enum(CASE_STATUSES).meta({
  description: "banned：已封禁；watched：观察中，只超过了提醒线；cleared：已解封或确认正常",
});

const TrippedSchema = z.object({
  rule: z.enum(RULE_KEYS),
  label: z.string().meta({
    description: "数的是什么，例如「1 小时内打开的不同帖子」；在鼠兜里的另外数，前面写着「鼠兜，」",
  }),
  unit: z.string(),
  level: z.enum(["watch", "ban"]).meta({ description: "超过的是提醒线还是封禁线" }),
  value: z.number().meta({ description: "到过的最高值" }),
  limit: z.number(),
  usual: z.number().nullable().meta({ description: "正常成员里最高的；没有数据为 null" }),
});

function trippedJson(t: Tripped) {
  const { rule, level, value, limit } = t;
  const { unit, usual } = RULES[rule];
  return { rule, level, value, limit, label: labelOf(t), unit, usual };
}

const CaseBriefSchema = z.object({
  id: z.number(),
  user: UserBriefSchema.extend({ qq: z.number().nullable() }),
  status: Status,
  tripped: z.array(TrippedSchema),
  opened_at: z.number(),
  updated_at: z.number(),
  cleared_at: z.number().nullable(),
  seen: z.boolean().meta({ description: "有管理员打开看过" }),
});

const Address = z
  .string()
  .nullable()
  .meta({ description: "管理员看到的最后一段是 *，站长看到完整的" });

const FactsSchema = z.object({
  first: z.number().nullable(),
  last: z.number().nullable(),
  requests: z.number(),
  threads: z.number().meta({ description: "打开过的不同帖子" }),
  old: z.number().meta({ description: "读过的不同旧帖：读的时候已经 7 天没有新回复，含 Agent" }),
  threads_10m: z.number().meta({ description: "任意 10 分钟里最多打开的不同帖子" }),
  threads_1h: z.number(),
  threads_1d: z.number(),
  gap: z.number().nullable().meta({ description: "相邻两次打开帖子隔几秒，中位数" }),
  quick: z.number().nullable().meta({ description: "其中不到 3 秒的占多少，0–1" }),
  stretch: z.number().meta({ description: "最长连续多少小时没有停过 30 分钟" }),
  hours_a_day: z.number().meta({ description: "一天里最多有几个小时在看帖" }),
  reported: z.number().meta({ description: "打开的帖子里，页面报告过读到了楼层的有几个" }),
  networks_a_day: z.number().meta({ description: "一天最多用过几个网络" }),
  addresses_a_minute: z.number().meta({ description: "同一分钟里最多从几个地址发出请求" }),
  wrote: z.number().meta({ description: "发帖、回复、点赞等操作的次数" }),
  ahead: z.number(),
  posts: z.number(),
  users: z.number(),
  lists: z.number().meta({ description: "翻过的列表和搜索结果，按页算" }),
  lookups: z.number().meta({ description: "按名字找人的次数" }),
  agent_threads: z.number(),
  chart: z.array(z.object({ at: z.number(), threads: z.number() })).meta({
    description: "最后 7 天里逐小时打开的不同帖子",
  }),
});

const CaseSchema = CaseBriefSchema.omit({ seen: true }).extend({
  trusted: z.boolean().meta({ description: "处理时选了以后不再自动封禁" }),
  facts: FactsSchema,
  devices: z.array(
    z.object({
      session_id: z.number().nullable().meta({ description: "哪次登录；通过 Agent 的为 null" }),
      token: z.string().nullable().meta({ description: "Agent 的令牌名" }),
      agent: z.boolean().meta({ description: "按 Agent 计算的：用令牌，或在 AI 助手的浏览器里" }),
      genuine: z.boolean().meta({ description: "手机的硬件证明了是在鼠兜里" }),
      ip: Address,
      device: z.string(),
      user_agent: z.string(),
      first: z.number(),
      last: z.number(),
      requests: z.number(),
      threads: z.number(),
    }),
  ),
  logins: z.array(
    z.object({
      at: z.number(),
      method: z.enum(["code", "link", "email"]).meta({
        description: "code 和 link 要用本人的 QQ 私聊 bot，email 要收本人 QQ 邮箱的验证码",
      }),
      session_id: z.number().nullable().meta({ description: "这个版本以前的登录为 null" }),
      ip: Address,
      device: z.string(),
      user_agent: z.string(),
    }),
  ),
  notes: z.array(
    z.object({
      id: z.number(),
      author: UserBriefSchema.nullable().meta({ description: "null 是系统自动记的" }),
      action: z.enum(["watch", "ban", "clear", "note"]),
      text: z.string(),
      at: z.number(),
    }),
  ),
  others: z.array(UserBriefSchema).meta({ description: "用过同样地址的其他账号" }),
  earlier: z.array(z.object({ id: z.number(), status: Status, opened_at: z.number() })).meta({
    description: "这个人的其他风控记录",
  }),
});

const RequestSchema = z.object({
  id: z.number(),
  at: z.number(),
  ip: Address,
  device: z.string(),
  token: z.string().nullable(),
  agent: z.boolean(),
  genuine: z.boolean(),
  method: z.string(),
  path: z.string(),
  status: z.number(),
  title: z.string().nullable().meta({ description: "读的帖子的标题" }),
  ahead: z.boolean(),
});

// Addresses in full are the owner's alone, as in the visits (design §10.1); the network is enough
// to tell one from another.
function addressFor(viewer: Viewer) {
  if (viewer.role === "owner") return (ip: string | null) => ip;
  return (ip: string | null) =>
    ip === null
      ? null
      : ip.includes(":")
        ? `${ip.split(":").slice(0, 3).join(":")}:*`
        : ip.replace(/\.\d+$/, ".*");
}

const NOT_ADMIN = errorResponse("不是管理员，或者不在网页上");

const Text = z.string().trim().max(500);

const CSV_COLUMNS = [
  "时间（北京）",
  "地址",
  "设备",
  "令牌",
  "Agent",
  "确认是鼠兜",
  "方法",
  "路径",
  "状态",
  "帖子",
  "User-Agent",
];
const CSV_AT_ONCE = 2000;

// A cell a spreadsheet reads as text, whatever the sender of it put there.
function cell(value: string) {
  const text = /^[=+\-@\t]/.test(value) ? `'${value}` : value;
  return `"${text.replaceAll('"', '""')}"`;
}

function csvTime(at: Date) {
  return new Date(at.getTime() + 8 * 3600_000).toISOString().slice(0, 19).replace("T", " ");
}

export const riskRoutes = createRouter()
  .openapi(
    createRoute(may.onWeb.read, {
      method: "put",
      path: "/me/reader",
      summary: "说明这次登录是本人还是 Agent 在用",
      description:
        "`{ reader }`。翻得不像真人时，这次登录取内容会得到 `403 reader_unsaid`，说明后才能继续：`person` 本人，一天内不再问；`agent` 是 AI 助手或自动化程序，没问也可以说，这次登录读过的都改按 Agent 计算，直到重新登录（总体设计 §10.2）",
      request: { body: jsonBody(z.object({ reader: z.enum(["person", "agent"]) })) },
      responses: { 204: { description: "已记下" }, 401: errorResponse("未登录") },
    }),
    async (c) => {
      const { viewer, sessionId } = c.var;
      // Only a login is on the web, and each has its ID.
      if (sessionId !== null) {
        await sayReader(actorOf(c, viewer), sessionId, c.req.valid("json").reader);
      }
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute(may.onWeb.admin, {
      method: "get",
      path: "/admin/risk/count",
      summary: "没看过的风控记录有几条",
      responses: {
        200: jsonResponse("数量", z.object({ count: z.number() })),
        403: NOT_ADMIN,
      },
    }),
    async (c) => c.json({ count: await countUnseen() }, 200),
  )
  .openapi(
    createRoute(may.onWeb.admin, {
      method: "get",
      path: "/admin/risk/rules",
      summary: "风控的规则和现在的界线",
      description: "总体设计 §10.2。站长用 `PATCH /admin/settings` 的 `risk` 修改",
      responses: {
        200: jsonResponse(
          "规则",
          z.object({
            enabled: z.boolean(),
            ban: z.boolean().meta({ description: "超过封禁线时自动封禁；关掉时只记录" }),
            notice: z.string().meta({ description: "被封禁的人登录时看到的话" }),
            app_room: z.number().meta({ description: "确认是鼠兜的登录，界线是下面的几倍" }),
            items: z.array(
              z.object({
                rule: z.enum(RULE_KEYS),
                label: z.string(),
                unit: z.string(),
                usual: z.number().nullable(),
                watch: z.number().nullable(),
                ban: z.number().nullable(),
              }),
            ),
          }),
        ),
      },
    }),
    async (c) => {
      const { risk } = await getSettings();
      const { enabled, ban, notice, limits } = risk;
      const items = RULE_KEYS.map((rule) => {
        const { label, unit, usual } = RULES[rule];
        return { rule, label, unit, usual, ...limitsOf(limits, rule) };
      });
      return c.json({ enabled, ban, notice, app_room: APP_ROOM, items }, 200);
    },
  )
  .openapi(
    createRoute(may.onWeb.admin, {
      method: "get",
      path: "/admin/risk/cases",
      summary: "风控记录，最近的在前",
      description: "每页 30 条，`cursor` 是上一页最后一条的 ID",
      request: {
        query: z.object({ status: Status.default("banned"), cursor: IntParam.optional() }),
      },
      responses: { 200: jsonResponse("风控记录", pageOf(CaseBriefSchema)), 403: NOT_ADMIN },
    }),
    async (c) => {
      const { status, cursor } = c.req.valid("query");
      const page = await listCases(status, cursor);
      const items = page.items.map((r) => ({
        ...r,
        tripped: r.tripped.map(trippedJson),
        opened_at: unix(r.opened_at),
        updated_at: unix(r.updated_at),
        cleared_at: r.cleared_at && unix(r.cleared_at),
      }));
      return c.json({ items, next_cursor: page.next_cursor }, 200);
    },
  )
  .openapi(
    createRoute(may.onWeb.admin, {
      method: "post",
      path: "/admin/risk/cases",
      summary: "手动封禁一个异常的成员，记成风控记录",
      description:
        "已经被封禁的只补一条记录，不重复封禁；已经因风控被封禁的返回 `409 already_banned`。返回记录的 ID",
      request: {
        body: jsonBody(z.object({ user: UserRefSchema, text: Text.min(1, "请写明原因") })),
      },
      responses: {
        201: jsonResponse("已记录", z.object({ id: z.number() })),
        403: errorResponse("不是普通成员"),
        404: errorResponse("用户不存在"),
        409: errorResponse("已经因风控被封禁"),
      },
    }),
    async (c) => {
      const { user, text } = c.req.valid("json");
      return c.json({ id: await banByHand(actorOf(c, c.var.viewer), user, text) }, 201);
    },
  )
  .openapi(
    createRoute(may.onWeb.admin, {
      method: "get",
      path: "/admin/risk/cases/{id}",
      summary: "一条风控记录和它的依据",
      description:
        "超过的规则、按访问日志算出的行为特征、登录和用过的设备、同样地址上的其他账号，以及处理经过。打开后不再算进「没看过的」",
      request: { params: IdParam },
      responses: {
        200: jsonResponse("记录和依据", CaseSchema),
        404: errorResponse("风控记录不存在"),
      },
    }),
    async (c) => {
      const found = await getCase(c.req.valid("param").id);
      const address = addressFor(c.var.viewer);
      const { facts } = found;
      return c.json(
        {
          ...found,
          tripped: found.tripped.map(trippedJson),
          opened_at: unix(found.opened_at),
          updated_at: unix(found.updated_at),
          cleared_at: found.cleared_at && unix(found.cleared_at),
          facts: {
            ...facts,
            first: facts.first && unix(facts.first),
            last: facts.last && unix(facts.last),
          },
          devices: found.devices.map((d) => ({
            ...d,
            ip: address(d.ip),
            first: unix(d.first),
            last: unix(d.last),
          })),
          logins: found.logins.map(({ created_at, ...l }) => ({
            ...l,
            ip: address(l.ip),
            at: unix(created_at),
          })),
          notes: found.notes.map(({ created_at, ...n }) => ({ ...n, at: unix(created_at) })),
          earlier: found.earlier.map((e) => ({ ...e, opened_at: unix(e.opened_at) })),
        },
        200,
      );
    },
  )
  .openapi(
    createRoute(may.onWeb.admin, {
      method: "get",
      path: "/admin/risk/cases/{id}/requests",
      summary: "这条记录的每一次请求，最近的在前",
      description: "每页 100 条，`threads=true` 只列打开帖子的",
      request: {
        params: IdParam,
        query: z.object({
          cursor: z.coerce.number().int().min(0).optional(),
          threads: z.enum(["true", "false"]).default("false"),
        }),
      },
      responses: {
        200: jsonResponse("请求", pageOf(RequestSchema)),
        404: errorResponse("风控记录不存在"),
      },
    }),
    async (c) => {
      const { cursor, threads } = c.req.valid("query");
      const page = await listRequests(c.req.valid("param").id, {
        cursor,
        threads: threads === "true",
      });
      const address = addressFor(c.var.viewer);
      return c.json(
        {
          items: page.items.map((r) => ({
            id: r.id,
            at: unix(r.at),
            ip: address(r.ip),
            device: r.device,
            token: r.token,
            agent: r.agent,
            genuine: r.genuine,
            method: r.method,
            path: r.path,
            status: r.status,
            title: r.title,
            ahead: r.ahead,
          })),
          next_cursor: page.next_cursor === null ? null : String(page.next_cursor),
        },
        200,
      );
    },
  )
  .openapi(
    createRoute(may.onWeb.admin, {
      method: "get",
      path: "/admin/risk/cases/{id}/requests.csv",
      summary: "导出这条记录的全部请求",
      request: { params: IdParam },
      responses: {
        200: { description: "CSV，最近的在前", content: { "text/csv": { schema: z.string() } } },
        404: errorResponse("风控记录不存在"),
      },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      const address = addressFor(c.var.viewer);
      let page = await listRequests(id, { threads: false }, CSV_AT_ONCE);
      c.header("content-type", "text/csv; charset=utf-8");
      c.header("content-disposition", `attachment; filename="risk-${id}.csv"`);
      return stream(c, async (out) => {
        // The mark in front has Excel read it as UTF-8.
        await out.write(`\uFEFF${CSV_COLUMNS.map(cell).join(",")}\n`);
        for (;;) {
          const lines = page.items.map((r) =>
            [
              csvTime(r.at),
              address(r.ip) ?? "",
              r.device,
              r.token ?? "",
              r.agent ? "是" : "",
              r.genuine ? "是" : "",
              r.method,
              r.path,
              String(r.status),
              r.title ?? "",
              r.user_agent,
            ]
              .map(cell)
              .join(","),
          );
          await out.write(lines.map((l) => `${l}\n`).join(""));
          if (page.next_cursor === null) return;
          page = await listRequests(id, { threads: false, cursor: page.next_cursor }, CSV_AT_ONCE);
        }
      });
    },
  )
  .openapi(
    createRoute(may.onWeb.admin, {
      method: "post",
      path: "/admin/risk/cases/{id}/notes",
      summary: "记一笔申诉或处理经过",
      request: { params: IdParam, body: jsonBody(z.object({ text: Text.min(1, "请填写内容") })) },
      responses: {
        204: { description: "已记下" },
        404: errorResponse("风控记录不存在"),
      },
    }),
    async (c) => {
      await noteOn(actorOf(c, c.var.viewer), c.req.valid("param").id, c.req.valid("json").text);
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute(may.onWeb.admin, {
      method: "post",
      path: "/admin/risk/cases/{id}/clear",
      summary: "解封，或把观察中的确认为正常",
      description:
        "之前的阅读从此不再计入规则。`trusted` 为 `true` 时以后只记录，不再自动封禁这个人。处理过的返回 `409 case_cleared`",
      request: {
        params: IdParam,
        body: jsonBody(
          z.object({
            text: Text.min(1, "请写明理由"),
            trusted: z.boolean().default(false),
          }),
        ),
      },
      responses: {
        204: { description: "已处理" },
        404: errorResponse("风控记录不存在"),
        409: errorResponse("已经处理过"),
      },
    }),
    async (c) => {
      const { text, trusted } = c.req.valid("json");
      await clear(actorOf(c, c.var.viewer), c.req.valid("param").id, text, trusted);
      return c.body(null, 204);
    },
  );
