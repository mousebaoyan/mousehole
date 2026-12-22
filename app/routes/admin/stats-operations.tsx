import { Section } from "~/components/form-parts";
import { NOTIFICATION_TYPES, NOTIFICATIONS } from "../../../server/modules/notifications/types.ts";
import { LineChart } from "./stats-chart.tsx";
import { Delta, Figure, number, percent, type Stats } from "./stats-parts.tsx";

export function OperationsTab({ stats }: { stats: Stats }) {
  return (
    <>
      <Mail mail={stats.mail} />
      <Coins stats={stats} dates={stats.days.map((d) => d.day)} />
    </>
  );
}

// Each kind of mail as the settings call it.
const MAIL_KINDS: Partial<Record<string, string>> = {
  ...Object.fromEntries(NOTIFICATION_TYPES.map((type) => [type, NOTIFICATIONS[type].label])),
  weekly: "每周来信",
  login: "登录验证码",
  test: "测试邮件",
};

function sum(kinds: Stats["mail"], key: "sent" | "dropped" | "opened" | "clicked") {
  return kinds.reduce((total, m) => total + (m[key] ?? 0), 0);
}

// In percent; null for mails that don't tell, or when none were sent.
function rate(n: number | null, of: number) {
  return n === null || of === 0 ? null : (n / of) * 100;
}

function Mail({ mail }: { mail: Stats["mail"] }) {
  // The mails that tell when they are opened: reminders and letters.
  const tracked = mail.filter((m) => m.opened !== null);
  return (
    <Section
      title="邮件"
      description="打开率和点击率只统计通知邮件和每周来信。部分邮箱默认不显示图片，实际打开的会更多"
    >
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Figure label="发出" value={sum(mail, "sent")} />
        <Figure label="发送失败" value={sum(mail, "dropped")} />
        <Figure
          label="打开率"
          value={rate(sum(tracked, "opened"), sum(tracked, "sent"))}
          format={percent}
        />
        <Figure
          label="点击率"
          value={rate(sum(tracked, "clicked"), sum(tracked, "sent"))}
          format={percent}
        />
      </div>
      {mail.length === 0 ? (
        <p className="mt-4 text-sm text-muted-foreground">这段时间暂无邮件</p>
      ) : (
        <div className="mt-4 -mx-5 overflow-x-auto overscroll-x-contain">
          <table className="w-full text-sm whitespace-nowrap tabular-nums">
            <thead className="text-left text-meta text-muted-foreground">
              <tr>
                <th className="py-2 pr-2 pl-5 font-medium">类别</th>
                <th className="px-2 py-2 text-right font-medium sm:px-3">发出</th>
                <th className="px-2 py-2 text-right font-medium sm:px-3">失败</th>
                <th className="px-2 py-2 text-right font-medium sm:px-3">打开率</th>
                <th className="py-2 pr-5 pl-2 text-right font-medium sm:pl-3">点击率</th>
              </tr>
            </thead>
            <tbody className="divide-y border-t">
              {mail.map((m) => {
                const opened = rate(m.opened, m.sent);
                const clicked = rate(m.clicked, m.sent);
                return (
                  <tr key={m.kind}>
                    <td className="py-2 pr-2 pl-5">{MAIL_KINDS[m.kind] ?? m.kind}</td>
                    <td className="px-2 py-2 text-right sm:px-3">{number(m.sent)}</td>
                    <td className="px-2 py-2 text-right sm:px-3">{number(m.dropped)}</td>
                    <td className="px-2 py-2 text-right sm:px-3">
                      {opened === null ? "—" : percent(opened)}
                    </td>
                    <td className="py-2 pr-5 pl-2 text-right sm:pl-3">
                      {clicked === null ? "—" : percent(clicked)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  );
}

// Where coins come from and what they go on, as the coins page names them, in this order.
const EARNINGS = [
  { reason: "check_in", label: "签到", color: "var(--chart-1)" },
  { reason: "liked", label: "获赞", color: "var(--chart-2)" },
  { reason: "accepted", label: "回复被采纳", color: "var(--chart-3)" },
  { reason: "bounty", label: "回答悬赏", color: "var(--chart-4)" },
] as const;

const SPENDINGS = [
  { reason: "question", label: "发问答帖", color: "var(--chart-1)" },
  { reason: "look", label: "兑换动态版", color: "var(--chart-2)" },
] as const;

type Coined = { key: string; label: string; color: string; now: number; before: number };

function coinsIn(rows: Coined[], when: "now" | "before") {
  return rows.reduce((total, r) => total + r[when], 0);
}

function LedgerRow({
  label,
  color,
  now,
  before,
}: {
  label: string;
  color?: string;
  now: number;
  before: number;
}) {
  return (
    <tr>
      <th className="py-2 text-left font-normal">
        <span className="inline-flex items-center gap-1.5">
          {color && <span className="h-0.5 w-3 rounded-full" style={{ background: color }} />}
          {label}
        </span>
      </th>
      <td className="py-2 text-right font-semibold tabular-nums">{number(now)}</td>
      <td className="w-16 py-2 pl-2">
        <Delta now={now} before={before} neutral />
      </td>
    </tr>
  );
}

// Coins by where they came from or went, with the total.
function Ledger({ title, rows }: { title: string; rows: Coined[] }) {
  return (
    <div className="min-w-0">
      <h3 className="text-sm font-medium">{title}</h3>
      <table className="mt-1 w-full text-sm">
        <tbody className="divide-y">
          {rows.map((r) => (
            <LedgerRow key={r.key} label={r.label} color={r.color} now={r.now} before={r.before} />
          ))}
          <LedgerRow label="合计" now={coinsIn(rows, "now")} before={coinsIn(rows, "before")} />
        </tbody>
      </table>
    </div>
  );
}

function Coins({ stats, dates }: { stats: Stats; dates: string[] }) {
  const { days, totals } = stats;
  const { now, before } = totals;
  return (
    <Section title="鼠币" description="获赞、采纳和悬赏的鼠币次日到账，所以今天的发放只含签到">
      <div className="grid gap-6 sm:grid-cols-2">
        <Ledger
          title="发放"
          rows={EARNINGS.map((e) => ({
            key: e.reason,
            label: e.label,
            color: e.color,
            now: now.coins.earned[e.reason],
            before: before.coins.earned[e.reason],
          }))}
        />
        <Ledger
          title="消耗"
          rows={SPENDINGS.map((e) => ({
            key: e.reason,
            label: e.label,
            color: e.color,
            now: now.coins.spent[e.reason],
            before: before.coins.spent[e.reason],
          }))}
        />
      </div>
      <div className="mt-6 grid gap-6">
        <LineChart
          title="每天发放的鼠币"
          days={dates}
          series={EARNINGS.map((e) => ({
            label: e.label,
            color: e.color,
            values: days.map((d) => d.coins.earned[e.reason]),
          }))}
        />
        <LineChart
          title="每天消耗的鼠币"
          days={dates}
          series={SPENDINGS.map((e) => ({
            label: e.label,
            color: e.color,
            values: days.map((d) => d.coins.spent[e.reason]),
          }))}
        />
      </div>
    </Section>
  );
}
