import type { ReactNode } from "react";
import { useSearchParams } from "react-router";
import { cn } from "~/cn";
import { ArrowDown, ArrowUp } from "~/components/icons";
import type { Route } from "./+types/stats.ts";
import { monthDay } from "./stats-chart.tsx";

export type Data = Route.ComponentProps["loaderData"];
export type Stats = Extract<Data, { stats: unknown }>["stats"];

export const number = (n: number) => n.toLocaleString("zh-CN", { maximumFractionDigits: 1 });
export const percent = (n: number) => `${number(n)}%`;
export const hours = (seconds: number) => seconds / 3600;
export const MB = 1024 ** 2;

// Minutes under an hour, hours under two days, then days.
export function duration(seconds: number) {
  if (seconds < 3600) return `${Math.max(1, Math.round(seconds / 60))} 分钟`;
  if (seconds < 48 * 3600) return `${number(seconds / 3600)} 小时`;
  return `${number(seconds / 86400)} 天`;
}

export type Day = Stats["days"][number];

// For figures recorded from some day on: from when, if that is within the range.
export function recordedSince(days: Day[], recorded: (day: Day) => boolean, what: string) {
  const first = days.find(recorded);
  return first && first !== days[0] ? `${what}自 ${monthDay(first.day)}起记录` : undefined;
}

// This page's address with some parameters changed; an empty value drops one.
export function useHref() {
  const [params] = useSearchParams();
  return (change: Record<string, string>) => {
    const next = new URLSearchParams(params);
    for (const [name, value] of Object.entries(change)) {
      if (value === "") next.delete(name);
      else next.set(name, value);
    }
    return `?${next}`;
  };
}

// Up or down from the period before, in percent; nothing when there was nothing to compare with.
// `neutral` for figures neither better nor worse when higher, such as bytes sent.
export function Delta({
  now,
  before,
  neutral = false,
}: {
  now: number;
  before: number;
  neutral?: boolean;
}) {
  if (before === 0) return null;
  const change = Math.round(((now - before) / before) * 100);
  if (change === 0) return <span className="text-meta text-muted-foreground">持平</span>;
  const Arrow = change > 0 ? ArrowUp : ArrowDown;
  return (
    <span
      className={cn(
        "inline-flex items-center gap-0.5 text-meta",
        neutral ? "text-muted-foreground" : change > 0 ? "text-success" : "text-destructive",
      )}
      title={`之前为 ${number(before)}`}
    >
      <Arrow className="size-3.5" aria-label={change > 0 ? "增加" : "减少"} />
      {Math.abs(change)}%
    </span>
  );
}

export function Figure({
  label,
  value,
  before = null,
  format = number,
  note,
  neutral,
  className,
}: {
  label: string;
  value: number | null;
  before?: number | null;
  format?: (n: number) => string;
  note?: string;
  neutral?: boolean;
  className?: string;
}) {
  return (
    <div className={cn("rounded-xl border p-3", className)}>
      <div className="text-meta text-muted-foreground">{label}</div>
      <div className="mt-1 flex flex-wrap items-baseline gap-x-2">
        <span className="text-2xl font-semibold">{value === null ? "—" : format(value)}</span>
        {value !== null && before !== null && (
          <Delta now={value} before={before} neutral={neutral} />
        )}
      </div>
      {note && <div className="text-xs text-muted-foreground">{note}</div>}
    </div>
  );
}

// The most frequent, each with a bar against the first; `detail` says what the count is made of.
export function TopList({
  title,
  items,
}: {
  title: string;
  items: { key: string; label: ReactNode; count: number; detail?: string }[];
}) {
  return (
    <div className="min-w-0">
      <h3 className="text-sm font-medium">{title}</h3>
      {items.length === 0 ? (
        <p className="mt-2 text-meta text-muted-foreground">暂无记录</p>
      ) : (
        <ol className="mt-2 space-y-2 text-sm">
          {items.map((item) => (
            <li key={item.key}>
              <div className="flex items-baseline justify-between gap-3">
                <span className="min-w-0 truncate">{item.label}</span>
                <span className="shrink-0 text-muted-foreground tabular-nums">
                  {item.detail ?? number(item.count)}
                </span>
              </div>
              <div
                className="mt-1 h-1 rounded-full"
                style={{
                  width: `${(item.count / items[0].count) * 100}%`,
                  background: "var(--chart-1)",
                }}
              />
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
