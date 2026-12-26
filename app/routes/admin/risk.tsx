import { Form, Link, useNavigation } from "react-router";
import { cn } from "~/cn";
import { Check, Field, readForm, Result, Section, Time } from "~/components/form-parts";
import { ChevronRight } from "~/components/icons";
import { SettingsForm } from "~/components/settings-form";
import { Button } from "~/components/ui/button";
import { confirmSubmit } from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Textarea } from "~/components/ui/textarea";
import { UserAvatar } from "~/components/user-avatar";
import { pageTitle } from "~/share-meta";
import { apiContext, apiError } from "../../api.server.ts";
import type { Route } from "./+types/risk.ts";

// 风控 (design §10.2): who was banned for how they read or came near it, and the limits. What a case
// rests on is on its own page (risk-case.tsx).

export function meta() {
  return [{ title: pageTitle("风控", "管理后台") }];
}

const TABS = [
  { tab: "banned", label: "已封禁", empty: "暂无封禁" },
  { tab: "watched", label: "观察中", empty: "暂无需要留意的成员" },
  { tab: "cleared", label: "已处理", empty: "暂无记录" },
  { tab: "rules", label: "规则", empty: "" },
] as const;

export async function loader({ request, context }: Route.LoaderArgs) {
  const api = context.get(apiContext);
  const search = new URL(request.url).searchParams;
  const tab = TABS.find((t) => t.tab === search.get("tab"))?.tab ?? "banned";
  const [rulesRes, meRes, casesRes] = await Promise.all([
    api.admin.risk.rules.$get(),
    api.me.$get(),
    tab === "rules"
      ? null
      : api.admin.risk.cases.$get({
          query: { status: tab, cursor: search.get("cursor") ?? undefined },
        }),
  ]);
  if (casesRes && !casesRes.ok) throw await apiError(casesRes);
  return {
    tab,
    rules: await rulesRes.json(),
    // The limits are the owner's to change, as the site's other settings.
    owner: meRes.ok && (await meRes.json()).role === "owner",
    cases: casesRes && (await casesRes.json()),
  };
}

function limit(value: string) {
  return value === "" ? null : Number(value);
}

export async function action({ request, context }: Route.ActionArgs) {
  const field = await readForm(request);
  const api = context.get(apiContext).admin;
  if (field("intent") === "ban") {
    const user = field("qq");
    const res = await api.risk.cases.$post({ json: { user: `qq:${user}`, text: field("text") } });
    if (res.ok) return { intent: "ban", ok: true, message: "已封禁并记录" };
    return { intent: "ban", ok: false, message: (await res.json()).error.message };
  }
  const { items } = await (await api.risk.rules.$get()).json();
  const res = await api.settings.$patch({
    json: {
      risk: {
        enabled: field("enabled") === "on",
        ban: field("ban") === "on",
        notice: field("notice"),
        limits: Object.fromEntries(
          items.map(({ rule }) => [
            rule,
            { watch: limit(field(`${rule}.watch`)), ban: limit(field(`${rule}.ban`)) },
          ]),
        ),
      },
    },
  });
  if (res.ok) return { intent: "rules", ok: true, message: "已保存，立即生效" };
  return { intent: "rules", ok: false, message: (await res.json()).error.message };
}

type Loaded = Route.ComponentProps["loaderData"];

export default function Risk({ loaderData, actionData }: Route.ComponentProps) {
  const { tab, rules, owner, cases } = loaderData;
  const said = (intent: string) => (actionData?.intent === intent ? actionData : undefined);
  return (
    <>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <h1 className="text-xl font-semibold">风控</h1>
        <Result result={said("ban")} />
      </div>
      <p className="mt-1 text-meta text-muted-foreground">
        {rules.enabled
          ? rules.ban
            ? "看帖的速度、时段明显不像真人的账号会自动封禁，依据保留在记录中，供申诉时核对。"
            : "自动封禁已关闭，超过界线的账号只记录，不封禁。"
          : "风控已关闭，不再判断，访问日志照常记录。"}
      </p>
      <nav aria-label="栏目" className="mt-4 flex gap-1">
        {TABS.map((t) => (
          <Link
            key={t.tab}
            to={`?tab=${t.tab}`}
            aria-current={t.tab === tab ? "page" : undefined}
            className={cn(
              "rounded-full px-3.5 py-1.5 text-sm text-muted-foreground hover:text-foreground",
              t.tab === tab && "bg-secondary font-medium text-foreground",
            )}
          >
            {t.label}
          </Link>
        ))}
      </nav>
      {cases === null ? (
        <Rules rules={rules} owner={owner} result={said("rules")} />
      ) : (
        <>
          <Cases cases={cases} empty={TABS.find((t) => t.tab === tab)?.empty ?? ""} />
          {cases.next_cursor !== null && (
            <Link
              to={`?tab=${tab}&cursor=${cases.next_cursor}`}
              className="mt-3 block text-center text-meta text-muted-foreground hover:text-foreground"
            >
              更早的记录
            </Link>
          )}
          {tab === "banned" && <BanByHand key={cases.items.at(0)?.id} />}
        </>
      )}
    </>
  );
}

function Cases({ cases, empty }: { cases: NonNullable<Loaded["cases"]>; empty: string }) {
  if (cases.items.length === 0) {
    return <p className="py-16 text-center text-sm text-muted-foreground">{empty}</p>;
  }
  return (
    <ul className="mt-3 flex flex-col gap-3">
      {cases.items.map((c) => (
        <li key={c.id}>
          <Link
            to={`/admin/risk/${c.id}`}
            className="group flex items-start gap-3 rounded-2xl border bg-card p-4 hover:bg-accent/50"
          >
            <UserAvatar user={c.user} className="size-9 shrink-0" />
            <span className="min-w-0 flex-1">
              <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="font-medium">{c.user.display_name}</span>
                <span className="text-meta text-muted-foreground tabular-nums">QQ {c.user.qq}</span>
                {!c.seen && c.status !== "cleared" && (
                  <span className="rounded-full bg-warning/15 px-2 py-px text-2xs font-medium text-warning">
                    未查看
                  </span>
                )}
                <span className="ml-auto text-xs text-muted-foreground">
                  <Time value={c.cleared_at ?? c.updated_at} />
                </span>
              </span>
              <span className="mt-1.5 flex flex-col gap-0.5 text-sm">
                {c.tripped.length === 0
                  ? "管理员手动封禁"
                  : c.tripped.map((t) => (
                      <span key={t.label}>
                        {t.label}{" "}
                        <span
                          className={cn(
                            "font-semibold tabular-nums",
                            t.level === "ban" ? "text-destructive" : "text-warning",
                          )}
                        >
                          {amount(t.value)} {t.unit}
                        </span>
                        <span className="text-meta text-muted-foreground">
                          （{t.level === "ban" ? "封禁线" : "提醒线"} {amount(t.limit)}）
                        </span>
                      </span>
                    ))}
              </span>
            </span>
            <ChevronRight className="mt-2 size-4 shrink-0 text-muted-foreground group-hover:text-foreground" />
          </Link>
        </li>
      ))}
    </ul>
  );
}

function amount(value: number) {
  return (Math.round(value * 10) / 10).toLocaleString("en");
}

function BanByHand() {
  const busy = useNavigation().state !== "idle";
  return (
    <Form method="post">
      <Section
        title="手动封禁"
        description="规则未发现的异常账号在此封禁。登录和令牌一起作废，最近 30 天的访问日志留作依据；已经封禁的只补一条记录"
      >
        <div className="flex flex-col gap-4">
          <Field label="QQ 号">
            <Input
              name="qq"
              inputMode="numeric"
              pattern="\d{5,11}"
              required
              className="w-56 tabular-nums"
            />
          </Field>
          <Field label="原因" hint="只有管理员能看到">
            <Textarea name="text" required maxLength={500} />
          </Field>
          <Button
            type="submit"
            name="intent"
            value="ban"
            variant="destructive"
            disabled={busy}
            onClick={confirmSubmit("封禁这个账号？对方登录时会看到申诉方式。", "封禁")}
            className="self-start"
          >
            封禁
          </Button>
        </div>
      </Section>
    </Form>
  );
}

const LINES = [
  { line: "watch", name: "提醒线" },
  { line: "ban", name: "封禁线" },
] as const;

// A phone has room for the two lines side by side under what they are for.
const COLUMNS =
  "grid grid-cols-[auto_1fr] items-center gap-x-5 gap-y-1.5 px-5 py-2.5 sm:grid-cols-[minmax(0,1fr)_6rem_5.5rem_5.5rem]";

function Rules({
  rules,
  owner,
  result,
}: {
  rules: Loaded["rules"];
  owner: boolean;
  result: { ok: boolean; message: string } | undefined;
}) {
  const fields = (
    <>
      {owner && (
        <Section title="开关">
          <Check
            name="enabled"
            label="启用风控"
            hint="关闭后不再判断，访问日志照常记录"
            checked={rules.enabled}
          />
          <Check
            name="ban"
            label="超过封禁线时自动封禁"
            hint="关闭后只记录。版主和管理员始终只记录；一天内自动封禁满 5 个后，其余的也先进入「观察中」，请核对界线是否合适"
            checked={rules.ban}
          />
          <div className="mt-3">
            <Field label="封禁提示" hint="因风控被封禁的账号登录时看到，请写明如何申诉">
              <Textarea name="notice" defaultValue={rules.notice} required maxLength={200} />
            </Field>
          </div>
        </Section>
      )}
      <Section
        title="界线"
        description={`超过提醒线的进入「观察中」，超过封禁线的封禁；重复打开同一个帖子只算一个。手机确认是鼠兜的登录另外计算，界线是下面的 ${rules.app_room} 倍。「正常最高」是上线前一个月里 184 位成员中的最高值。${owner ? "留空则不使用这一条" : "只有站长可以修改"}`}
      >
        <ul className="-mx-5 divide-y text-sm">
          <li
            aria-hidden="true"
            className={cn(COLUMNS, "text-meta text-muted-foreground max-sm:hidden")}
          >
            <span>规则</span>
            <span>正常最高</span>
            <span>提醒线</span>
            <span>封禁线</span>
          </li>
          {rules.items.map((r) => (
            <li key={r.rule} className={COLUMNS}>
              <span className="max-sm:col-span-2">{r.label}</span>
              <span className="text-muted-foreground tabular-nums max-sm:col-span-2">
                <span className="sm:hidden">正常最高 </span>
                {r.usual === null ? "—" : `${amount(r.usual)} ${r.unit}`}
              </span>
              {LINES.map(({ line, name }) => (
                <label key={line} className="flex items-center gap-2 tabular-nums">
                  <span className="shrink-0 text-muted-foreground sm:sr-only">{name}</span>
                  {owner ? (
                    <Input
                      type="number"
                      name={`${r.rule}.${line}`}
                      aria-label={`${r.label}，${name}`}
                      defaultValue={r[line] ?? ""}
                      min={1}
                      className="w-20"
                    />
                  ) : r[line] === null ? (
                    "不使用"
                  ) : (
                    `${amount(r[line])} ${r.unit}`
                  )}
                </label>
              ))}
            </li>
          ))}
        </ul>
      </Section>
    </>
  );
  return owner ? <SettingsForm result={result}>{fields}</SettingsForm> : fields;
}
