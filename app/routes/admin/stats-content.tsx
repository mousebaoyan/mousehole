import { Link } from "react-router";
import { Section } from "~/components/form-parts";
import { BOT_NAME } from "../../../server/platform/site.ts";
import { LineChart } from "./stats-chart.tsx";
import { Delta, Figure, number, percent, type Stats, TopList } from "./stats-parts.tsx";

export function ContentTab({ stats }: { stats: Stats }) {
  return (
    <>
      <Content stats={stats} dates={stats.days.map((d) => d.day)} />
      <Top top={stats.top} />
      <Searches searches={stats.searches} />
    </>
  );
}

// Where content came from, in this order.
const VIAS = [
  { via: "web", label: "网页", color: "var(--chart-1)" },
  { via: "bot", label: BOT_NAME, color: "var(--chart-2)" },
  { via: "qq", label: "群里收录", color: "var(--chart-3)" },
  { via: "agent", label: "Agent", color: "var(--chart-4)" },
] as const;

const MADE = [
  { kind: "threads", label: "新帖" },
  { kind: "replies", label: "回复" },
  { kind: "reactions", label: "表情回应" },
] as const;

type Made = Stats["totals"]["now"]["content"];

function allSources(made: Made, kind: (typeof MADE)[number]["kind"]) {
  return VIAS.reduce((total, { via }) => total + made[kind][via], 0);
}

// Minutes under an hour, hours under two days, then days.
function duration(seconds: number) {
  if (seconds < 3600) return `${Math.max(1, Math.round(seconds / 60))} 分钟`;
  if (seconds < 48 * 3600) return `${number(seconds / 3600)} 小时`;
  return `${number(seconds / 86400)} 天`;
}

function Content({ stats, dates }: { stats: Stats; dates: string[] }) {
  const { days, totals } = stats;
  const { now, before } = totals;
  const { asked, solved, answered, wait } = now.questions;
  return (
    <Section
      title="内容"
      description={`公开的帖子、回复和表情回应，按来源分为网页、${BOT_NAME} 代发、群里收录和 Agent。收录的按在群里发出的时间统计`}
    >
      <div className="-mx-5 overflow-x-auto overscroll-x-contain">
        <table className="w-full text-sm whitespace-nowrap">
          <thead className="text-left text-meta text-muted-foreground">
            <tr>
              <th className="px-5 py-2 font-medium">
                <span className="sr-only">来源</span>
              </th>
              {MADE.map((m) => (
                <th key={m.kind} className="px-2 py-2 font-medium last:pr-5 sm:px-3">
                  {m.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y border-t align-top">
            {VIAS.map(({ via, label, color }) => (
              <tr key={via}>
                <th className="py-2.5 pr-2 pl-5 text-left font-medium sm:pr-3">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="h-0.5 w-3 rounded-full" style={{ background: color }} />
                    {label}
                  </span>
                </th>
                {MADE.map(({ kind }) => (
                  <td key={kind} className="px-2 py-2.5 last:pr-5 sm:px-3">
                    <div className="font-semibold tabular-nums">
                      {number(now.content[kind][via])}
                    </div>
                    <Delta now={now.content[kind][via]} before={before.content[kind][via]} />
                  </td>
                ))}
              </tr>
            ))}
            <tr>
              <th className="py-2.5 pr-2 pl-5 text-left font-medium sm:pr-3">合计</th>
              {MADE.map(({ kind }) => (
                <td key={kind} className="px-2 py-2.5 last:pr-5 sm:px-3">
                  <div className="font-semibold tabular-nums">
                    {number(allSources(now.content, kind))}
                  </div>
                  <Delta
                    now={allSources(now.content, kind)}
                    before={allSources(before.content, kind)}
                  />
                </td>
              ))}
            </tr>
          </tbody>
        </table>
      </div>
      <div className="mt-4 grid grid-cols-2 gap-3">
        <Figure
          label="问答帖解决率"
          value={asked === 0 ? null : (solved / asked) * 100}
          format={percent}
          note={asked === 0 ? undefined : `共 ${number(asked)} 个问答帖`}
        />
        <Figure
          label="首条回复等待"
          value={wait}
          format={duration}
          note={asked > answered ? `${number(asked - answered)} 个暂无他人回复` : undefined}
        />
      </div>
      <p className="mt-2 text-meta text-muted-foreground">
        问答帖只统计在论坛上发的。等待时间指提问后第一条他人回复的时间，取中位数。
      </p>
      <div className="mt-6 grid gap-6">
        {MADE.map(({ kind, label }) => (
          <LineChart
            key={kind}
            title={`每天的${label}`}
            days={dates}
            series={VIAS.map((v) => ({
              label: v.label,
              color: v.color,
              values: days.map((d) => d.content[kind][v.via]),
            }))}
          />
        ))}
      </div>
    </Section>
  );
}

// A ranked thread, board or tag: the new replies and reactions it has.
function madeOf(m: { replies: number; reactions: number }) {
  return {
    count: m.replies + m.reactions,
    detail: `回复 ${number(m.replies)} · 表情 ${number(m.reactions)}`,
  };
}

// The most replied to and reacted to over the range.
function Top({ top }: { top: Stats["top"] }) {
  return (
    <Section title="排行" description="这段时间公开的新回复和表情回应合计最多的帖子、版块和标签">
      <div className="grid gap-6 sm:grid-cols-2">
        <div className="min-w-0 sm:col-span-2">
          <TopList
            title="帖子"
            items={top.threads.map((t) => ({
              key: String(t.id),
              label: (
                <Link to={`/t/${t.id}`} title={t.title} className="hover:underline">
                  {t.title}
                </Link>
              ),
              ...madeOf(t),
            }))}
          />
        </div>
        <TopList
          title="版块"
          items={top.boards.map((b) => ({
            key: b.slug,
            label: (
              <Link to={`/b/${b.slug}`} className="hover:underline">
                {b.name}
              </Link>
            ),
            ...madeOf(b),
          }))}
        />
        <TopList
          title="标签"
          items={top.tags.map((t) => ({
            key: t.name,
            label: (
              <Link to={`/?tag=${encodeURIComponent(t.name)}`} className="hover:underline">
                {t.name}
              </Link>
            ),
            ...madeOf(t),
          }))}
        />
      </div>
    </Section>
  );
}

// Search terms, each opening the search page for it.
function termsListed(terms: Stats["searches"]["most"]) {
  return terms.map((t) => ({
    key: t.term,
    label: (
      <Link
        to={`/search?q=${encodeURIComponent(t.term)}`}
        title={t.term}
        className="hover:underline"
      >
        {t.term}
      </Link>
    ),
    count: t.searches,
  }));
}

function Searches({ searches }: { searches: Stats["searches"] }) {
  return (
    <Section
      title="搜索"
      description="网页上搜索的词，不记录是谁搜的。同一人一天内搜同一个词只算一次"
    >
      <div className="grid gap-6 sm:grid-cols-2">
        <TopList title="搜得最多的词" items={termsListed(searches.most)} />
        <TopList title="没有结果的词" items={termsListed(searches.unfound)} />
      </div>
    </Section>
  );
}
