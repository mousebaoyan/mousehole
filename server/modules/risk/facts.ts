import { isoDay } from "../../platform/beijing.ts";
import type { Kind } from "./reads.ts";

// What the log of a case shows of how someone read (design §10.2), for an admin to hold against
// what they say when they appeal.

export type Row = {
  at: Date;
  kind: Kind | null;
  target: string | null;
  thread_id: number | null;
  ahead: boolean;
  // Quiet for a week by then.
  old: boolean;
  agent: boolean;
  ip: string | null;
  // The network the address is in, as numbers.ts tells them apart.
  network: string | null;
  method: string;
};

type Opened = { at: number; thread: string };

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const PAUSE = 30 * MINUTE;
// Nobody has read a thread and chosen the next by then.
const QUICK = 3000;
// The chart shows the last week of it.
const CHART_HOURS = 7 * 24;

// The most different threads opened within any stretch of time this long.
function mostWithin(opened: Opened[], ms: number) {
  const held = new Map<string, number>();
  let from = 0;
  let most = 0;
  for (const { at, thread } of opened) {
    held.set(thread, (held.get(thread) ?? 0) + 1);
    for (; opened[from].at < at - ms; from++) {
      const left = (held.get(opened[from].thread) ?? 0) - 1;
      if (left === 0) held.delete(opened[from].thread);
      else held.set(opened[from].thread, left);
    }
    most = Math.max(most, held.size);
  }
  return most;
}

// The longest they went on without a pause of half an hour, in hours.
function longestStretch(opened: Opened[]) {
  let longest = 0;
  let start = opened.at(0)?.at ?? 0;
  let last = start;
  for (const { at } of opened) {
    if (at - last > PAUSE) start = at;
    last = at;
    longest = Math.max(longest, at - start);
  }
  return longest / HOUR;
}

// The most different `values` that fall into one of the `slots`.
function mostTogether<T>(items: T[], slot: (item: T) => string, value: (item: T) => string | null) {
  const slots = new Map<string, Set<string>>();
  for (const item of items) {
    const v = value(item);
    if (v === null) continue;
    const s = slot(item);
    slots.set(s, (slots.get(s) ?? new Set()).add(v));
  }
  return Math.max(0, ...[...slots.values()].map((s) => s.size));
}

function hourOf(at: number) {
  return Math.floor(at / HOUR);
}

// `rows` in the order they came.
export function factsFrom(rows: Row[]) {
  const opened = rows.flatMap((r) =>
    r.kind === "thread" && !r.ahead && !r.agent && r.target !== null
      ? [{ at: r.at.getTime(), thread: r.target }]
      : [],
  );
  const threads = new Set(opened.map((o) => o.thread));
  const own = rows.filter((r) => !r.agent);
  const different = (of: (r: Row) => boolean) => new Set(own.filter(of).map((r) => r.target)).size;
  const threadsOf = (some: Row[]) =>
    new Set(some.flatMap((r) => (r.thread_id === null ? [] : [r.thread_id]))).size;
  const gaps = opened
    .slice(1)
    .map((o, i) => o.at - opened[i].at)
    .toSorted((a, b) => a - b);
  const reported = new Set(rows.filter((r) => r.kind === "read").map((r) => r.target));

  const hours = new Map<number, Set<string>>();
  for (const { at, thread } of opened) {
    hours.set(hourOf(at), (hours.get(hourOf(at)) ?? new Set()).add(thread));
  }
  const lastHour = hourOf(opened.at(-1)?.at ?? 0);
  const firstHour = Math.max(hourOf(opened.at(0)?.at ?? 0), lastHour - CHART_HOURS + 1);

  return {
    first: rows.at(0)?.at ?? null,
    last: rows.at(-1)?.at ?? null,
    requests: rows.length,
    threads: threads.size,
    old: threadsOf(own.filter((r) => r.old)),
    threads_10m: mostWithin(opened, 10 * MINUTE),
    threads_1h: mostWithin(opened, HOUR),
    threads_1d: mostWithin(opened, 24 * HOUR),
    // Seconds between opening one and the next, and how many of them were too short to read in.
    gap: gaps.length === 0 ? null : gaps[Math.floor(gaps.length / 2)] / 1000,
    quick: gaps.length === 0 ? null : gaps.filter((g) => g < QUICK).length / gaps.length,
    stretch: longestStretch(opened),
    hours_a_day: mostTogether(
      opened,
      (o) => isoDay(new Date(o.at)),
      (o) => String(hourOf(o.at)),
    ),
    // Threads whose page said they were read; some browsers never do.
    reported: threads.size - threads.difference(reported).size,
    networks_a_day: mostTogether(
      own,
      (r) => isoDay(r.at),
      (r) => r.network,
    ),
    addresses_a_minute: mostTogether(
      own,
      (r) => String(Math.floor(r.at.getTime() / MINUTE)),
      (r) => r.ip,
    ),
    wrote: rows.filter((r) => r.method !== "GET" && r.kind !== "read").length,
    ahead: different((r) => r.ahead),
    posts: different((r) => r.kind === "post"),
    users: different((r) => r.kind === "user"),
    lists: own.filter((r) => r.kind === "list").length,
    lookups: own.filter((r) => r.kind === "lookup").length,
    agent_threads: threadsOf(rows.filter((r) => r.agent)),
    chart:
      opened.length === 0
        ? []
        : Array.from({ length: lastHour - firstHour + 1 }, (_, i) => ({
            at: ((firstHour + i) * HOUR) / 1000,
            threads: hours.get(firstHour + i)?.size ?? 0,
          })),
  };
}
