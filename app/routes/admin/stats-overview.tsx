import { Section } from "~/components/form-parts";
import { BOT_NAME } from "../../../server/platform/site.ts";
import { LineChart, monthDay } from "./stats-chart.tsx";
import { Delta, Figure, number, percent, recordedSince, type Stats } from "./stats-parts.tsx";

export function OverviewTab({ stats }: { stats: Stats }) {
  const { days, totals } = stats;
  const dates = days.map((d) => d.day);
  return (
    <>
      <Section
        title="活跃"
        description={`论坛指打开过论坛的成员，群里指在群里发言、内容被收录或通过${BOT_NAME} 发帖的成员`}
      >
        <Active totals={totals} />
        <div className="mt-6">
          <LineChart
            title="日活"
            days={dates}
            series={KINDS.map((k) => ({
              label: k.label,
              color: k.color,
              values: days.map((d) => d.active[k.kind]),
            }))}
          />
        </div>
      </Section>
      <Members stats={stats} dates={dates} />
      <Section title="留存" description="按激活的那一周分组，之后各周来过论坛的人数占比">
        <Retention cohorts={stats.retention} />
      </Section>
    </>
  );
}

const KINDS = [
  { kind: "site", label: "论坛", color: "var(--chart-1)" },
  { kind: "qq", label: "群里", color: "var(--chart-2)" },
  { kind: "total", label: "合起来", color: "var(--chart-3)" },
] as const;

// Daily, weekly and monthly actives for each kind, and how many of the month's come on a day.
function Active({ totals: { now, before } }: { totals: Stats["totals"] }) {
  return (
    <div className="-mx-5 overflow-x-auto overscroll-x-contain">
      <table className="w-full text-sm whitespace-nowrap">
        <thead className="text-left text-meta text-muted-foreground">
          <tr>
            <th className="px-5 py-2 font-medium">
              <span className="sr-only">在哪里活跃</span>
            </th>
            <th className="px-2 py-2 font-medium sm:px-3">平均日活</th>
            <th className="px-2 py-2 font-medium sm:px-3">周活</th>
            <th className="px-2 py-2 font-medium sm:px-3">月活</th>
            <th className="py-2 pr-5 pl-2 font-medium sm:pl-3">黏性</th>
          </tr>
        </thead>
        <tbody className="divide-y border-t align-top">
          {KINDS.map(({ kind, label, color }) => (
            <tr key={kind}>
              <th className="py-2.5 pr-2 pl-5 text-left font-medium sm:pr-3">
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-0.5 w-3 rounded-full" style={{ background: color }} />
                  {label}
                </span>
              </th>
              {(["dau", "wau", "mau"] as const).map((key) => (
                <td key={key} className="px-2 py-2.5 sm:px-3">
                  <div className="font-semibold tabular-nums">{number(now[key][kind])}</div>
                  <Delta now={now[key][kind]} before={before[key][kind]} />
                </td>
              ))}
              <td className="py-2.5 pr-5 pl-2 font-semibold tabular-nums sm:pl-3">
                {now.mau[kind] === 0 ? "—" : percent((now.dau[kind] / now.mau[kind]) * 100)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="mt-2 px-5 text-meta text-muted-foreground">
        平均日活不含今天。周活、月活为截至今天 7 天、30 天内来过的人数，黏性为平均日活占月活的比例。
      </p>
    </div>
  );
}

function Members({ stats, dates }: { stats: Stats; dates: string[] }) {
  const { days, totals } = stats;
  const latest = days.findLast((d) => d.members !== null);
  return (
    <Section
      title="成员"
      description={recordedSince(days, (d) => d.members !== null, "群成员数和已激活数")}
    >
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        <Figure label="群成员" value={latest?.members ?? null} />
        <Figure
          label="已激活"
          value={latest?.activated ?? null}
          note={
            latest?.members && latest.activated !== null
              ? `占群成员的 ${percent((latest.activated / latest.members) * 100)}`
              : undefined
          }
        />
        <Figure
          label="新激活"
          value={totals.now.new_activated}
          before={totals.before.new_activated}
        />
      </div>
      <div className="mt-6 grid gap-6">
        <LineChart
          title="激活率"
          days={dates}
          format={percent}
          series={[
            {
              label: "激活率",
              color: "var(--chart-1)",
              values: days.map((d) =>
                d.members && d.activated !== null ? (d.activated / d.members) * 100 : null,
              ),
            },
          ]}
        />
        <LineChart
          title="每天的新激活、进群和退群"
          days={dates}
          series={[
            { label: "新激活", color: "var(--chart-1)", values: days.map((d) => d.new_activated) },
            { label: "进群", color: "var(--chart-2)", values: days.map((d) => d.joined) },
            { label: "退群", color: "var(--chart-3)", values: days.map((d) => d.left) },
          ]}
        />
      </div>
    </Section>
  );
}

const WEEKS = ["第 1 周", "第 2 周", "第 4 周", "第 8 周"];

function Retention({ cohorts }: { cohorts: Stats["retention"] }) {
  if (cohorts.length === 0) {
    return <p className="text-sm text-muted-foreground">最近 12 周暂无新激活的成员</p>;
  }
  return (
    <div className="-mx-5 overflow-x-auto overscroll-x-contain">
      <table className="w-full text-sm whitespace-nowrap tabular-nums">
        <thead className="text-left text-meta text-muted-foreground">
          <tr>
            <th className="py-2 pr-2 pl-5 font-medium">激活的那周</th>
            <th className="px-2 py-2 text-right font-medium sm:px-3">人数</th>
            {WEEKS.map((w) => (
              <th key={w} className="px-2 py-2 text-right font-medium last:pr-5 sm:px-3">
                {w}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y border-t">
          {cohorts.map((c) => (
            <tr key={c.week}>
              <td className="py-2 pr-2 pl-5">{monthDay(c.week)}起</td>
              <td className="px-2 py-2 text-right sm:px-3">{number(c.size)}</td>
              {c.back.map((n, i) => {
                const share = n === null ? null : (n / c.size) * 100;
                return (
                  <td
                    key={WEEKS[i]}
                    className="px-2 py-2 text-right last:pr-5 sm:px-3"
                    style={
                      share === null
                        ? undefined
                        : {
                            background: `color-mix(in oklab, var(--chart-1) ${Math.round(share * 0.45)}%, transparent)`,
                          }
                    }
                    title={n === null ? undefined : `${n} 人`}
                  >
                    {share === null ? (
                      <span className="text-muted-foreground">—</span>
                    ) : (
                      `${Math.round(share)}%`
                    )}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      <p className="mt-2 px-5 text-meta text-muted-foreground">
        尚未结束的那一周显示为 —，颜色越深占比越高
      </p>
    </div>
  );
}
