import { type ReactNode, useState } from "react";
import { Form, Link, redirect, useNavigation } from "react-router";
import { browserApi } from "~/browser-api";
import { cn } from "~/cn";
import { Badge, Check, readForm, Result, Section } from "~/components/form-parts";
import { ArrowLeft, Download } from "~/components/icons";
import { LoadMore } from "~/components/load-more";
import { Button, buttonVariants } from "~/components/ui/button";
import { confirmSubmit } from "~/components/ui/dialog";
import { Textarea } from "~/components/ui/textarea";
import { UserAvatar } from "~/components/user-avatar";
import { answered, useLoadedPages } from "~/requests";
import { pageTitle } from "~/share-meta";
import { stamp, unixNow } from "~/time";
import { AGENT_READS_PER_DAY, RULES } from "../../../server/modules/risk/rules.ts";
import { BOT_NAME } from "../../../server/platform/site.ts";
import { apiContext, apiError, failure } from "../../api.server.ts";
import type { Route } from "./+types/risk-case.ts";

// One case of 风控 (design §10.2): what it rests on, laid out so that an admin can hold it against
// what someone says when they appeal, and what was done about it.

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: pageTitle(loaderData.found.user.display_name, "风控", "管理后台") }];
}

export async function loader({ params, context }: Route.LoaderArgs) {
  const res = await context
    .get(apiContext)
    .admin.risk.cases[":id"].$get({ param: { id: params.id } });
  if (!res.ok) throw await apiError(res);
  return { found: await res.json(), now: unixNow() };
}

export async function action({ params, request, context }: Route.ActionArgs) {
  const field = await readForm(request);
  const cases = context.get(apiContext).admin.risk.cases;
  const param = { id: params.id };
  const text = field("text");
  const intent = field("intent");
  if (intent === "ban") {
    const res = await cases.$post({ json: { user: field("user"), text } });
    // Another case, when this one had been dealt with.
    return res.ok ? redirect(`/admin/risk/${(await res.json()).id}`) : failure(res);
  }
  const res =
    intent === "clear"
      ? await cases[":id"].clear.$post({
          param,
          json: { text, trusted: field("trusted") === "on" },
        })
      : await cases[":id"].notes.$post({ param, json: { text } });
  if (!res.ok) return failure(res);
  return { ok: true, message: intent === "clear" ? "已处理" : "已记下" };
}

type Found = Route.ComponentProps["loaderData"]["found"];

const STATUS = {
  banned: { label: "已封禁", look: "bg-destructive/10 text-destructive" },
  watched: { label: "观察中", look: "bg-warning/15 text-warning" },
  cleared: { label: "已处理", look: "bg-secondary text-muted-foreground" },
};

export default function RiskCase({ loaderData: { found, now }, actionData }: Route.ComponentProps) {
  const { user, status, facts } = found;
  return (
    <>
      <Link
        to={`/admin/risk?tab=${status}`}
        className="inline-flex items-center gap-1 text-meta text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-4" /> 风控
      </Link>
      <header className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2">
        <UserAvatar user={user} className="size-11" />
        <div className="min-w-0">
          <h1 className="flex flex-wrap items-center gap-2 text-xl font-semibold">
            {user.display_name}
            <span className={cn("rounded px-1.5 py-px text-xs font-medium", STATUS[status].look)}>
              {STATUS[status].label}
            </span>
            {found.trusted && <Badge>不再自动封禁</Badge>}
          </h1>
          <p className="mt-0.5 text-meta text-muted-foreground tabular-nums">
            QQ {user.qq}，发现于 {stamp(found.opened_at, now)}
          </p>
        </div>
        <Link
          to={`/u/${user.id}`}
          className={buttonVariants({ variant: "outline", size: "sm", className: "ml-auto" })}
        >
          个人主页
        </Link>
      </header>
      <Result result={actionData} />

      <Section title="超过的界线">
        {found.tripped.length === 0 ? (
          <p className="text-sm text-muted-foreground">未超过界线，由管理员手动封禁</p>
        ) : (
          <Table
            heads={["规则", "TA", "界线", "正常最高"]}
            strong={1}
            rows={found.tripped.map((t) => ({
              key: t.label,
              cells: [
                t.label,
                `${amount(t.value)} ${t.unit}`,
                `${t.level === "ban" ? "封禁线" : "提醒线"} ${amount(t.limit)}`,
                t.usual === null ? "—" : amount(t.usual),
              ],
            }))}
          />
        )}
      </Section>

      <Section
        title="行为对照"
        description={
          facts.first === null || facts.last === null
            ? undefined
            : `根据 ${stamp(facts.first, now)} 至 ${stamp(facts.last, now)} 的 ${amount(facts.requests)} 次请求算出。申诉时对照对方的说法核对`
        }
      >
        {facts.requests === 0 ? (
          <p className="text-sm text-muted-foreground">未保留访问日志</p>
        ) : (
          <>
            <Behaviour facts={facts} />
            <Chart hours={facts.chart} />
          </>
        )}
      </Section>

      <Logins logins={found.logins} devices={found.devices} now={now} />
      <Devices found={found} now={now} />
      <Handling found={found} now={now} />
      <Requests key={found.id} id={found.id} />
    </>
  );
}

function amount(value: number) {
  return (Math.round(value * 10) / 10).toLocaleString("en");
}

function percent(part: number) {
  return `${Math.round(part * 100)}%`;
}

// `strong` is the column that matters. A phone has no room for columns: each row is a few lines
// there, with what a column holds said in front.
function Table({
  heads,
  rows,
  strong,
}: {
  heads: string[];
  rows: { key: string; cells: ReactNode[] }[];
  strong: number;
}) {
  return (
    <table className="-mx-5 w-[calc(100%+2.5rem)] text-sm max-sm:block">
      <thead className="border-b text-left text-meta text-muted-foreground max-sm:hidden">
        <tr>
          {heads.map((h) => (
            <th key={h} className="px-3 py-2 font-medium whitespace-nowrap first:pl-5 last:pr-5">
              {h}
            </th>
          ))}
        </tr>
      </thead>
      <tbody className="divide-y max-sm:block max-sm:border-t">
        {rows.map(({ key, cells }) => (
          <tr key={key} className="max-sm:block max-sm:px-5 max-sm:py-3">
            {cells.map((cell, i) => (
              <td
                key={heads[i]}
                className={cn(
                  "align-top tabular-nums max-sm:block max-sm:not-first:mt-1 sm:px-3 sm:py-2.5 sm:first:min-w-36 sm:first:pl-5 sm:last:pr-5",
                  i === 0 && "max-sm:font-medium",
                  i === strong && "font-semibold",
                )}
              >
                {i > 0 && (
                  <span className="font-normal text-muted-foreground sm:hidden">{heads[i]}：</span>
                )}
                {cell}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Named({ name, about }: { name: string; about?: string }) {
  return (
    <>
      {name}
      {about && (
        <span className="mt-0.5 block text-xs font-normal break-words text-muted-foreground">
          {about}
        </span>
      )}
    </>
  );
}

// What they did beside what members do, which was measured over the month before 风控 began
// (design §10.2). The small print says which of the usual explanations a line bears out.
function Behaviour({ facts: f }: { facts: Found["facts"] }) {
  const lines: { what: string; hint?: string; theirs: string; usual: string }[] = [
    {
      what: "打开过的不同帖子",
      theirs: `${amount(f.threads)} 个`,
      usual: "一个月最多 232 个",
    },
    {
      what: "读过的不同旧帖",
      theirs: `${amount(f.old)} 个`,
      usual: `一个月最多 ${RULES.old_30d.usual} 个`,
      hint: "旧帖指当时已有 7 天无新回复的帖子，包括单独获取回复的",
    },
    {
      what: "最密集的时候",
      theirs: `10 分钟 ${amount(f.threads_10m)} 个，1 小时 ${amount(f.threads_1h)} 个，24 小时 ${amount(f.threads_1d)} 个`,
      usual: `分别最多 ${RULES.threads_10m.usual}、${RULES.threads_1h.usual}、${RULES.threads_1d.usual} 个`,
    },
    {
      what: "打开下一个帖子的间隔",
      theirs:
        f.gap === null || f.quick === null
          ? "—"
          : `中位数 ${amount(f.gap)} 秒，${percent(f.quick)} 不到 3 秒`,
      usual: "中位数 10–31 秒，不到 3 秒的最多占 9%",
      hint: "对方说只是手动浏览时，核对这一项",
    },
    {
      what: "连续不停的时长",
      theirs: `最长 ${amount(f.stretch)} 小时，一天里最多有 ${f.hours_a_day} 个小时在看`,
      usual: `最长 1.2 小时，一天最多 ${RULES.hours_1d.usual} 个小时`,
      hint: "中间停过 30 分钟以上的不算连续",
    },
    {
      what: "留下阅读记录的帖子",
      theirs:
        f.threads === 0 ? "—" : `${amount(f.reported)} 个（${percent(f.reported / f.threads)}）`,
      usual: "多数在 80% 以上",
      hint: "停留一会儿才有记录。个别浏览器从不上报，只作参考",
    },
    {
      what: "网络和地址",
      theirs: `一天最多用过 ${f.networks_a_day} 个网络，同一分钟最多有 ${f.addresses_a_minute} 个地址`,
      usual: `一天最多 ${RULES.networks_1d.usual} 个网络`,
      hint: "使用 VPN 会更换地址，但不会改变浏览的速度和时段",
    },
    {
      what: "发帖、回复、点赞等操作",
      theirs: `${amount(f.wrote)} 次`,
      usual: "—",
    },
    {
      what: "个人主页和单条回复",
      theirs: `${amount(f.users)} 个主页，${amount(f.posts)} 条回复`,
      usual: `一天最多 ${RULES.users_1d.usual} 个主页，${RULES.posts_1d.usual} 条回复`,
      hint: "逐个打开主页，可能是在收集 QQ 号",
    },
    {
      what: "列表、搜索和找人",
      theirs: `${amount(f.lists)} 页列表和搜索结果，按名字找人 ${amount(f.lookups)} 次`,
      usual: `一天最多 ${RULES.lists_1d.usual} 页，找人 ${RULES.lookups_1d.usual} 次`,
    },
  ];
  if (f.agent_threads > 0) {
    lines.push({
      what: "通过 Agent 读的帖子",
      theirs: `${amount(f.agent_threads)} 个`,
      usual: `一天最多允许 ${AGENT_READS_PER_DAY.thread} 个`,
    });
  }
  return (
    <Table
      heads={["项目", "TA", "正常成员"]}
      strong={1}
      rows={lines.map((l) => ({
        key: l.what,
        cells: [
          <Named key="what" name={l.what} about={l.hint} />,
          l.theirs,
          <span key="usual" className="text-muted-foreground">
            {l.usual}
          </span>,
        ],
      }))}
    />
  );
}

const HOUR = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
});

function Chart({ hours }: { hours: Found["facts"]["chart"] }) {
  const most = Math.max(...hours.map((h) => h.threads), 0);
  if (most === 0) return null;
  return (
    <figure className="mt-5">
      <figcaption className="text-meta text-muted-foreground">
        每小时打开的不同帖子，最多 {amount(most)} 个
      </figcaption>
      <div className="mt-2 flex h-24 items-end gap-px border-b">
        {hours.map((h) => (
          <span
            key={h.at}
            title={`${HOUR.format(new Date(h.at * 1000))}：${h.threads} 个`}
            className="min-w-0 flex-1 rounded-t-sm bg-destructive/70"
            style={{ height: `${(h.threads / most) * 100}%` }}
          />
        ))}
      </div>
      <div className="mt-1 flex justify-between text-xs text-muted-foreground tabular-nums">
        <span>{HOUR.format(new Date((hours.at(0)?.at ?? 0) * 1000))}</span>
        <span>{HOUR.format(new Date((hours.at(-1)?.at ?? 0) * 1000))}</span>
      </div>
    </figure>
  );
}

const METHODS = { code: "口令", link: "链接", email: "邮箱验证码" };

function Logins({ logins, devices, now }: Pick<Found, "logins" | "devices"> & { now: number }) {
  return (
    <Section
      title="登录记录"
      description={`口令和链接登录都需要用本人的 QQ 私聊${BOT_NAME}，邮箱验证码需要登录本人的 QQ 邮箱。对方说账号被盗用时，核对大量请求对应的登录时间和设备`}
    >
      {logins.length === 0 ? (
        <p className="text-sm text-muted-foreground">暂无记录</p>
      ) : (
        <Table
          heads={["时间", "方式", "设备", "地址", "带来的请求"]}
          strong={4}
          rows={logins.map((l) => ({
            key: `${l.at} ${l.session_id}`,
            cells: [
              stamp(l.at, now),
              METHODS[l.method],
              l.device,
              l.ip ?? "—",
              l.session_id === null
                ? "未记录"
                : `${amount(
                    devices
                      .filter((d) => d.session_id === l.session_id)
                      .reduce((sum, d) => sum + d.requests, 0),
                  )} 次`,
            ],
          }))}
        />
      )}
    </Section>
  );
}

type Device = Found["devices"][number];

function deviceName(d: { device: string; token: string | null; agent: boolean; genuine: boolean }) {
  if (d.token !== null) return `Agent：${d.token}`;
  if (d.agent) return `${d.device}（AI 助手）`;
  // The app's own word for it is worth nothing without the phone's (design §6.8).
  return d.genuine ? `${d.device}（已确认）` : d.device;
}

// One row for a login or a token on a device, whatever addresses it came from.
function byDevice(devices: Device[]) {
  const groups = new Map<string, Device[]>();
  for (const d of devices) {
    const key = JSON.stringify([d.session_id, d.token, d.agent, d.genuine, d.user_agent]);
    groups.set(key, [...(groups.get(key) ?? []), d]);
  }
  return [...groups].map(([key, rows]) => ({
    key,
    device: rows[0],
    requests: rows.reduce((sum, r) => sum + r.requests, 0),
    first: Math.min(...rows.map((r) => r.first)),
    last: Math.max(...rows.map((r) => r.last)),
    addresses: rows.map((r) => `${r.ip ?? "地址未知"}（${amount(r.requests)}）`),
  }));
}

function Devices({ found: { devices, others, earlier }, now }: { found: Found; now: number }) {
  return (
    <Section title="设备和地址" description="请求最多的在前，地址后面是从它发出的请求数">
      {devices.length === 0 ? (
        <p className="text-sm text-muted-foreground">暂无记录</p>
      ) : (
        <Table
          heads={["设备", "时间", "请求", "地址"]}
          strong={2}
          rows={byDevice(devices).map(({ key, device: d, requests, first, last, addresses }) => ({
            key,
            cells: [
              <Named key="device" name={deviceName(d)} about={d.user_agent} />,
              `${stamp(first, now)} 至 ${stamp(last, now)}`,
              amount(requests),
              `${addresses.length > 1 ? `${addresses.length} 个：` : ""}${addresses.join("、")}`,
            ],
          }))}
        />
      )}
      {others.length > 0 && (
        <>
          <h3 className="mt-5 text-sm font-medium">用过同样地址的其他账号</h3>
          <p className="mt-0.5 text-meta text-muted-foreground">
            校园网和手机网络会有很多人共用一个地址，只作参考
          </p>
          <ul className="mt-2 flex flex-wrap gap-2">
            {others.map((u) => (
              <li key={u.id}>
                <Link
                  to={`/u/${u.id}`}
                  className="flex items-center gap-1.5 rounded-full border py-1 pr-3 pl-1 text-meta hover:bg-accent"
                >
                  <UserAvatar user={u} className="size-6" />
                  {u.display_name}
                </Link>
              </li>
            ))}
          </ul>
        </>
      )}
      {earlier.length > 0 && (
        <p className="mt-5 text-sm">
          TA 的其他风控记录：
          {earlier.map((e) => (
            <Link key={e.id} to={`/admin/risk/${e.id}`} className="mr-3 text-link hover:underline">
              {stamp(e.opened_at, now)}（{STATUS[e.status].label}）
            </Link>
          ))}
        </p>
      )}
    </Section>
  );
}

// Every request the case holds, asked for a page at a time.
function Requests({ id }: { id: number }) {
  const [threads, setThreads] = useState(true);
  return (
    <Section title="请求明细" description="访问日志的原始记录，最近的在前">
      <div className="flex flex-wrap items-center gap-2">
        {[true, false].map((only) => (
          <button
            key={String(only)}
            type="button"
            aria-pressed={threads === only}
            onClick={() => setThreads(only)}
            className={cn(
              "rounded-full px-3 py-1 text-sm text-muted-foreground hover:text-foreground",
              threads === only && "bg-secondary font-medium text-foreground",
            )}
          >
            {only ? "打开的帖子" : "全部请求"}
          </button>
        ))}
        <a
          href={`/api/v1/admin/risk/cases/${id}/requests.csv`}
          download
          className={buttonVariants({ variant: "outline", size: "sm", className: "ml-auto" })}
        >
          <Download /> 导出表格
        </a>
      </div>
      <RequestList key={String(threads)} id={id} threads={threads} />
    </Section>
  );
}

function RequestList({ id, threads }: { id: number; threads: boolean }) {
  const list = useLoadedPages(async (cursor: string | null) => {
    const { requests } = browserApi.admin.risk.cases[":id"];
    const query = { threads: threads ? "true" : "false", cursor: cursor ?? undefined } as const;
    const page = await (await answered(requests.$get({ param: { id: String(id) }, query }))).json();
    return { items: page.items, next: page.next_cursor };
  });
  return (
    // In a box of its own, which loads more as it is scrolled.
    <div className="mt-3 max-h-128 overflow-y-auto border-t">
      <ul className="divide-y text-sm">
        {list.items?.map((r) => (
          <li key={r.id} className="flex flex-wrap gap-x-3 gap-y-0.5 py-1.5">
            <span className="shrink-0 text-muted-foreground tabular-nums">{exact(r.at)}</span>
            <span className="min-w-0 flex-1 basis-60 break-all">
              {r.title ?? `${r.method === "GET" ? "" : `${r.method} `}${r.path}`}
              {r.title !== null && (
                <span className="ml-1.5 text-xs text-muted-foreground">{r.path}</span>
              )}
              {r.ahead && <span className="ml-1.5 text-xs text-muted-foreground">预先加载</span>}
              {r.status >= 400 && (
                <span className="ml-1.5 text-xs text-destructive">{r.status}</span>
              )}
            </span>
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
              {deviceName(r)} · {r.ip ?? "—"}
            </span>
          </li>
        ))}
      </ul>
      {list.items?.length === 0 && (
        <p className="py-6 text-center text-meta text-muted-foreground">暂无记录</p>
      )}
      <p className="py-3 text-center">
        <LoadMore list={list} seen />
      </p>
    </div>
  );
}

// To the second, as what matters is how they follow each other.
function exact(at: number) {
  return new Date((at + 8 * 3600) * 1000).toISOString().slice(5, 19).replace("T", " ");
}

const ACTIONS = { watch: "进入观察", ban: "封禁", clear: "处理完毕", note: "记录" };

function Handling({ found, now }: { found: Found; now: number }) {
  const { status, notes, user } = found;
  const busy = useNavigation().state !== "idle";
  return (
    <Section title="申诉和处理" description="对方的说法和处理的理由都记在这里，只有管理员能看到">
      <ol className="flex flex-col gap-3 text-sm">
        {notes.map((n) => (
          <li key={n.id} className="flex gap-3">
            <span className="w-28 shrink-0 text-meta text-muted-foreground tabular-nums">
              {stamp(n.at, now)}
            </span>
            <span className="min-w-0 flex-1">
              <span className="font-medium">
                {n.author?.display_name ?? "系统"} {ACTIONS[n.action]}
              </span>
              {n.text && <span className="block break-words whitespace-pre-wrap">{n.text}</span>}
            </span>
          </li>
        ))}
      </ol>
      <Form
        method="post"
        // Emptied once what was in it is saved, which adds to the list above.
        key={`${notes.length} ${status}`}
        className="mt-5 flex flex-col gap-3 border-t pt-4"
      >
        <input type="hidden" name="user" value={user.id} />
        <Textarea
          name="text"
          aria-label="申诉内容或处理理由"
          placeholder="对方的说法、核对的结果或处理的理由"
          required
          maxLength={500}
        />
        {status !== "cleared" && (
          <Check
            name="trusted"
            label="处理后不再自动封禁 TA"
            hint="此后超过界线只记录，适合确有正当用途的成员"
            checked={false}
          />
        )}
        <div className="flex flex-wrap gap-2">
          <Button type="submit" name="intent" value="note" variant="outline" disabled={busy}>
            仅记录
          </Button>
          {status !== "cleared" && (
            <Button
              type="submit"
              name="intent"
              value="clear"
              disabled={busy}
              onClick={confirmSubmit(
                status === "banned"
                  ? "解封这个账号？之前的浏览不再计入规则。"
                  : "确认这个账号正常？之前的浏览不再计入规则。",
                status === "banned" ? "解封" : "确认正常",
              )}
            >
              {status === "banned" ? "解封" : "确认正常"}
            </Button>
          )}
          {status !== "banned" && (
            <Button
              type="submit"
              name="intent"
              value="ban"
              variant="destructive"
              disabled={busy}
              onClick={confirmSubmit("封禁这个账号？对方登录时会看到申诉方式。", "封禁")}
            >
              封禁
            </Button>
          )}
        </div>
      </Form>
    </Section>
  );
}
