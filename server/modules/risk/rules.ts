// The rules of 风控 (design §10.2): what is counted of how someone reads, and from what number on
// they are watched, or banned. The numbers come from a month of the web log, 2026-11-25 to 12-25:
// `usual` is the most any of 184 members did, and banning starts at some three times that. The one
// crawler of those weeks did 5 to 35 times as much.

export const RULE_KEYS = [
  "threads_10m",
  "threads_1h",
  "threads_1d",
  "old_7d",
  "old_30d",
  "hours_1d",
  "networks_1d",
  "ahead_1d",
  "posts_1h",
  "posts_1d",
  "users_1h",
  "users_1d",
  "lookups_1d",
  "lists_1h",
  "lists_1d",
  "requests_1h",
  "requests_1d",
  "agent_threads_30d",
  "agent_requests_1d",
] as const;
export type RuleKey = (typeof RULE_KEYS)[number];

// Those that count what Agents do; the rest count people alone.
export const AGENT_RULES: ReadonlySet<RuleKey> = new Set([
  "agent_threads_30d",
  "agent_requests_1d",
]);

export type Limit = { watch: number | null; ban: number | null };

// What the rules count is of different threads, floors and people: one opened again isn't more.
export const RULES: Record<RuleKey, { label: string; unit: string; usual: number | null } & Limit> =
  {
    threads_10m: {
      label: "10 分钟内打开的不同帖子",
      unit: "个",
      usual: 33,
      watch: 50,
      ban: 100,
    },
    threads_1h: { label: "1 小时内打开的不同帖子", unit: "个", usual: 86, watch: 130, ban: 260 },
    threads_1d: { label: "24 小时内打开的不同帖子", unit: "个", usual: 123, watch: 200, ban: 500 },
    // Someone who sweeps the archive slowly enough for those above. The keenest reader keeps up with
    // what is new; only a program goes through what has been quiet for a week, thread after thread.
    old_7d: {
      label: "7 天内读过的不同旧帖（7 天以上无新回复）",
      unit: "个",
      usual: 89,
      watch: 250,
      ban: 600,
    },
    old_30d: {
      label: "30 天内读过的不同旧帖（7 天以上无新回复）",
      unit: "个",
      usual: 89,
      watch: 500,
      ban: 1200,
    },
    // Everyone sleeps. Counted with a hundred threads in it: a look now and then is no reading.
    hours_1d: {
      label: "24 小时里在看帖的小时数",
      unit: "小时",
      usual: 10,
      watch: 16,
      ban: 20,
    },
    // Likewise: a phone changes networks all day, but no one opens a hundred threads while it does.
    networks_1d: {
      label: "24 小时内大量看帖时换过的网络",
      unit: "个",
      usual: 5,
      watch: 8,
      ban: 20,
    },
    ahead_1d: {
      label: "24 小时内 App 预先加载的不同帖子",
      unit: "个",
      usual: null,
      watch: 400,
      ban: 800,
    },
    posts_1h: { label: "1 小时内逐条获取的不同回复", unit: "条", usual: 53, watch: 120, ban: 300 },
    posts_1d: {
      label: "24 小时内逐条获取的不同回复",
      unit: "条",
      usual: 111,
      watch: 300,
      ban: 800,
    },
    users_1h: { label: "1 小时内打开的不同个人主页", unit: "个", usual: 6, watch: 40, ban: 100 },
    users_1d: { label: "24 小时内打开的不同个人主页", unit: "个", usual: 12, watch: 80, ban: 250 },
    lookups_1d: { label: "24 小时内按名字找人的次数", unit: "次", usual: 1, watch: 60, ban: 300 },
    lists_1h: {
      label: "1 小时内翻过的列表和搜索结果",
      unit: "页",
      usual: 188,
      watch: 300,
      ban: 600,
    },
    lists_1d: {
      label: "24 小时内翻过的列表和搜索结果",
      unit: "页",
      usual: 278,
      watch: 500,
      ban: 1200,
    },
    requests_1h: { label: "1 小时内的请求", unit: "次", usual: 692, watch: 1200, ban: 2500 },
    requests_1d: { label: "24 小时内的请求", unit: "次", usual: 1070, watch: 2500, ban: 6000 },
    // At the most it is allowed in a day (below), an Agent is watched from the fifth day on, and its
    // owner banned from the fifteenth: by then nobody is asking it about anything.
    agent_threads_30d: {
      label: "30 天内 Agent 读过的不同帖子",
      unit: "个",
      usual: null,
      watch: 500,
      ban: 1500,
    },
    // An Agent caught in a loop asks for thousands and reads nothing new: it is watched, not banned.
    agent_requests_1d: {
      label: "24 小时内 Agent 的请求",
      unit: "次",
      usual: 54,
      watch: 3000,
      ban: null,
    },
  };

// How many the rules ban in a day at most: past that an admin has to look first. There has been one
// crawler in the three months before 风控.
export const MOST_BANS = 5;

// Threads in a day before how many hours it took and from how many networks says anything.
export const BUSY_THREADS = 100;

// What a member's Agents may read in a day: different threads and people, and pages of lists. Past
// that they are told to come back tomorrow (pace.ts): an Agent asked for too much is stopped, not its
// owner banned.
export const AGENT_READS_PER_DAY = { thread: 100, user: 50, list: 200, lookup: 30 };

// How many times as far someone may go in the phone app itself, as its login has proven to be
// (auth/genuine.ts). It opens what it has fetched ahead at once, so that people go through threads
// faster there than in a browser; and all it can be made to do is what a finger does on its screen.
export const APP_ROOM = 3;

export type Numbers = Record<RuleKey, number>;

// How someone has been reading in the app itself, or in every other way: the two are counted apart.
export type Read = { genuine: boolean; numbers: Numbers };

export type Tripped = {
  rule: RuleKey;
  level: "watch" | "ban";
  value: number;
  limit: number;
  // In the app itself.
  genuine?: true;
};

// The limits in force: what the owner set, else the rule's own.
export function limitsOf(set: Partial<Record<string, Limit>>, key: RuleKey): Limit {
  const { watch, ban } = RULES[key];
  return set[key] ?? { watch, ban };
}

// The rules over a limit, each with the higher of the two it passed.
export function judge(read: Read[], set: Partial<Record<string, Limit>>): Tripped[] {
  return read.flatMap(({ genuine, numbers }) =>
    RULE_KEYS.flatMap((rule): Tripped[] => {
      const value = numbers[rule];
      const { watch, ban } = limitsOf(set, rule);
      const room = genuine ? APP_ROOM : 1;
      const passed = (level: Tripped["level"], line: number | null): Tripped[] =>
        line === null || value < line * room
          ? []
          : [{ rule, level, value, limit: line * room, ...(genuine && { genuine }) }];
      return [...passed("ban", ban), ...passed("watch", watch)].slice(0, 1);
    }),
  );
}

// What a case holds once more is found: each rule once, at the highest it reached.
export function merged(before: Tripped[], now: Tripped[]): Tripped[] {
  const all = [...before, ...now];
  return [undefined, true].flatMap((genuine) =>
    RULE_KEYS.flatMap((rule) => {
      const both = all.filter((t) => t.rule === rule && t.genuine === genuine);
      return both.length === 0 ? [] : [both.reduce((a, b) => (b.value > a.value ? b : a))];
    }),
  );
}

export function labelOf({ rule, genuine }: Tripped) {
  return `${genuine ? "鼠兜，" : ""}${RULES[rule].label}`;
}

// One of them for people: "10 分钟内打开的不同帖子 180 个（上限 100 个）".
export function saidOf(tripped: Tripped) {
  const { unit } = RULES[tripped.rule];
  const value = Math.round(tripped.value * 10) / 10;
  return `${labelOf(tripped)} ${value} ${unit}（上限 ${tripped.limit} ${unit}）`;
}
