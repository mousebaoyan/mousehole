import { type ReactNode, useState } from "react";
import { Link } from "react-router";
import { cn } from "~/cn";
import { Section } from "~/components/form-parts";
import { Button } from "~/components/ui/button";
import { stamp } from "~/time";
import { LineChart, monthDay } from "./stats-chart.tsx";
import { type Data, duration, Figure, number, percent, TopList } from "./stats-parts.tsx";

// How 鼠兜 does on members' phones (design §10.1). The app names what it counts; the words for
// those names are here, and one without any shows as it is.

type Loaded = Extract<Data, { tab: "app" }>;
type AppStats = Loaded["app"];
type Phone = AppStats["phones"][number];
type Told = NonNullable<Phone["told"]>;
type Words = Record<string, string>;

const PAGES: Words = {
  today: "今天",
  forum: "讨论",
  schools: "院校",
  me: "我的",
  thread: "帖子",
  threads: "帖子列表",
  school: "学校",
  college: "学院",
  program: "项目",
  user: "个人主页",
  search: "搜索",
  write: "发帖",
  preview: "发帖预览",
  inbox: "消息",
  drafts: "草稿",
  follows: "关注的学院",
  relations: "关注和认可",
  settings: "设置",
  images: "图片",
  library: "保研资料",
  read: "资料正文",
  join: "加入鼠群",
  badges: "徽章",
  coins: "鼠币",
  requests: "求收录",
  duties: "管理",
  merge: "合并帖子",
  snapshot: "通知原文",
  web: "网页",
};

const USES: Words = {
  post: "发帖",
  reply: "回复",
  edit: "编辑",
  like: "点赞",
  boost: "短评",
  bookmark: "收藏",
  subscribe: "更改帖子的提醒",
  vote: "投票",
  enter: "参与抽奖",
  accept: "采纳回答",
  report: "举报",
  picture: "上传图片",
  follow: "关注成员",
  endorse: "认可成员",
  profile: "修改资料和账号设置",
  college: "关注学院",
  tag: "给学院添加标签",
  request: "提交求收录",
  plan: "加入计划、更新进度",
  mistake: "反馈项目信息有误",
  emoji: "插入表情",
  format: "使用格式",
  expand: "展开整页编辑",
  alarm: "添加提醒时间",
  later: "稍后提醒",
  settle: "逐项更新进度",
  share: "分享",
};

const TODAY: Words = {
  week: "日期条",
  todo: "待办事项",
  new: "最新话题",
  colleges: "关注的学院",
  asked: "等待回答",
  go_on: "继续阅读",
};

const NOTICES: Words = {
  applied: "已报名",
  want: "想报",
  like: "赞",
  reply: "回复",
  dismiss: "关闭倒计时",
  swiped: "清除「后台连接」",
};

const ORIGINS: Words = {
  notification: "点击通知",
  link: "点击链接",
  shortcut: "长按图标",
  selection: "选中文字后搜索",
  share: "从其他应用分享",
};

const KINDS: Words = {
  deadline: "截止提醒",
  event: "活动提醒",
  moved: "截止时间变更",
  reply: "回复我、@我",
  won: "中奖、回答被采纳",
  college: "学院新通知",
  thread: "帖子有新回复",
  likes: "赞、短评、徽章、升级",
  live: "后台连接",
  countdown: "报名倒计时",
  update: "新版本",
};

// What the reminders hang on, in the phone's settings and in the app's.
const REMINDING: Words = {
  notifications: "允许通知",
  exact: "允许准时的闹钟",
  battery: "不限制后台耗电",
  "hearing.live": "实时接收消息",
};

const CHOICES: Words = {
  "hearing.never": "关闭实时接收",
  alarm_clock: "使用闹钟提醒",
  "unseen.once": "未处理时仅提醒一次",
  "unseen.again": "未处理时再次提醒",
  "unseen.on": "未处理时持续响铃",
  quiet: "夜间静音",
  calendar: "同步到系统日历",
  "theme.system": "外观跟随系统",
  "theme.light": "浅色外观",
  "theme.dark": "深色外观",
  large: "放大文字",
  by_floor: "按楼层显示帖子",
  ...Object.fromEntries(Object.entries(KINDS).map(([k, v]) => [`muted.${k}`, `关闭提醒：${v}`])),
  ...Object.fromEntries(
    Object.entries(TODAY).map(([k, v]) => [`hidden.${k}`, `「今天」隐藏：${v}`]),
  ),
};

const ENDS: Words = {
  crashed: "闪退",
  crashed_in_native_code: "系统组件闪退",
  not_responding: "无响应",
  low_memory: "内存不足",
  too_much_of_a_resource: "占用资源过多",
  signaled: "被系统或管家结束",
  asked_for_by_the_user: "用户清理",
  stopped_by_the_user: "用户强行停止",
  by_itself: "正常退出",
  updated: "更新应用",
  other: "其他",
};

// What came of having the phone's hardware vouch for the app (design §6.8).
const PROOFS: Words = {
  yes: "已确认",
  no_key: "手机未能提供证明",
  chain: "证明不是谷歌签发的",
  revoked: "证明的密钥已被吊销",
  expired: "证明已过期",
  software: "手机无安全芯片",
  other: "不是鼠兜",
  unlocked: "手机已解锁",
};

const SITES: Words = { forum: "鼠洞", clock: "鼠钟", home: "官网", elsewhere: "其他" };
const FAILURES: Words = {
  timeout: "超时",
  dns: "域名解析失败",
  tls: "安全连接失败",
  refused: "拒绝连接",
  broken: "连接中断",
  forbidden: "被手机禁止联网",
  down: "网站出错",
  limited: "请求过于频繁",
};
const SOURCES: Words = {
  github: "GitHub",
  github_failed: "GitHub（失败）",
  atomgit: "AtomGit",
  atomgit_failed: "AtomGit（失败）",
};

// The word for a name. Names come from phones, and one may be that of something every object has.
const word = (words: Words, name: string) => (Object.hasOwn(words, name) ? words[name] : name);

const waited = (ms: number) => (ms < 1000 ? `${number(ms)} 毫秒` : `${number(ms / 1000)} 秒`);

export function AppTab({ app, range, now }: Loaded) {
  return (
    <>
      <People app={app} range={range} />
      <Phones phones={app.phones} />
      {app.phones.some((p) => p.told) ? (
        <>
          <Reminders phones={app.phones} />
          <Crashes app={app} now={now} />
          <Speed app={app} />
          <Uses app={app} />
        </>
      ) : (
        <Section
          title="使用数据"
          description="鼠兜 0.2.0 及以上版本发送后，在此显示提醒与后台、意外退出、速度与联网和功能使用"
        >
          <p className="text-sm text-muted-foreground">这段时间暂无手机发送使用数据</p>
        </Section>
      )}
    </>
  );
}

function People({ app, range }: { app: AppStats; range: number }) {
  const before = app.days.slice(0, range);
  const days = app.days.slice(range);
  // Today isn't over, and only shows in the chart.
  const perDay = (some: AppStats["days"], who: "members" | "guests") =>
    some.reduce((sum, d) => sum + d[who], 0) / some.length;
  const tally = (of: (phone: Phone) => string) => {
    const count = new Map<string, number>();
    for (const phone of app.phones) count.set(of(phone), (count.get(of(phone)) ?? 0) + 1);
    return [...count]
      .map(([label, n]) => ({ key: label, label, count: n, detail: `${number(n)} 台` }))
      .sort((a, b) => b.count - a.count);
  };
  return (
    <Section title="使用情况" description="按访问记录统计">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        <Figure
          label="使用过的成员"
          value={app.members.now}
          before={app.members.before}
          className="col-span-2 sm:col-span-1"
        />
        <Figure
          label="日均成员"
          value={perDay(days.slice(0, -1), "members")}
          before={perDay(before, "members")}
        />
        <Figure
          label="日均访客"
          value={perDay(days.slice(0, -1), "guests")}
          before={perDay(before, "guests")}
        />
      </div>
      <div className="mt-6">
        <LineChart
          title="每天使用的人数"
          days={days.map((d) => d.day)}
          series={[
            { label: "成员", color: "var(--chart-1)", values: days.map((d) => d.members) },
            { label: "访客", color: "var(--chart-2)", values: days.map((d) => d.guests) },
          ]}
        />
      </div>
      <div className="mt-6 grid gap-6 sm:grid-cols-3">
        <TopList title="应用版本" items={tally((p) => p.version)} />
        <TopList title="手机" items={tally((p) => p.phone)} />
        <TopList title="安卓版本" items={tally((p) => p.android)} />
        <TopList title="确认是真的鼠兜" items={named(app.counts, "genuine", PROOFS)} />
      </div>
    </Section>
  );
}

// The first column stays put while the figures scroll sideways under it.
const pinned = "sticky left-0 z-10 bg-card py-2 pr-2 pl-5";

function Table({ head, children }: { head: string[]; children: ReactNode }) {
  return (
    <div className="-mx-5 overflow-x-auto overscroll-x-contain">
      <table className="w-full text-sm whitespace-nowrap tabular-nums">
        <thead className="text-left text-meta text-muted-foreground">
          <tr>
            {head.map((label, i) => (
              <th
                key={label}
                className={cn("font-medium", i === 0 ? pinned : "px-2 py-2 text-right last:pr-5")}
              >
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y border-t">{children}</tbody>
      </table>
    </div>
  );
}

// `bad` stands out, as something to see to.
function Cells({ first, rest }: { first: ReactNode; rest: { text: string; bad?: boolean }[] }) {
  return (
    <tr>
      <td className={pinned}>{first}</td>
      {rest.map((cell, i) => (
        <td
          key={i}
          className={cn(
            "px-2 py-2 text-right last:pr-5",
            cell.bad && "font-semibold text-destructive",
          )}
        >
          {cell.text}
        </td>
      ))}
    </tr>
  );
}

const PHONES_SHOWN = 20;
const NOTHING = { text: "—" };

// Of how many reminders how many came late, and by how much at most.
const lateness = ({ rang, late, latest }: Pick<Told, "rang" | "late" | "latest">) =>
  late > 0
    ? { text: `${late} / ${rang}，最长 ${duration(latest ?? 0)}`, bad: true }
    : { text: `0 / ${rang}` };

function Phones({ phones }: { phones: Phone[] }) {
  const [all, setAll] = useState(false);
  const shown = all ? phones : phones.slice(0, PHONES_SHOWN);
  return (
    <Section title="成员的手机" description="显示「—」的暂无使用数据">
      {phones.length === 0 ? (
        <p className="py-6 text-center text-sm text-muted-foreground">这段时间暂无记录</p>
      ) : (
        <Table head={["成员", "版本", "最近使用", "使用天数", "提醒延迟", "后台中断", "意外退出"]}>
          {shown.map((p) => (
            <Cells
              key={`${p.user.id} ${p.phone}`}
              first={
                <Link to={`/u/${p.user.id}`} className="block w-36 sm:w-auto sm:min-w-44">
                  <span className="block truncate font-medium">{p.user.display_name}</span>
                  <span className="block truncate text-meta text-muted-foreground">
                    {p.phone}，安卓 {p.android}
                  </span>
                  {p.told && !p.told.switches.includes("notifications") && (
                    <span className="block text-meta text-destructive">未允许通知</span>
                  )}
                </Link>
              }
              rest={[
                { text: p.version },
                { text: monthDay(p.last_day) },
                { text: number(p.days) },
                p.told ? lateness(p.told) : NOTHING,
                p.told ? { text: number(p.told.cut_off), bad: p.told.cut_off > 0 } : NOTHING,
                p.told ? { text: number(p.told.crashes), bad: p.told.crashes > 0 } : NOTHING,
              ]}
            />
          ))}
        </Table>
      )}
      {shown.length < phones.length && (
        <Button variant="outline" className="mt-3 w-full" onClick={() => setAll(true)}>
          展开其余 {phones.length - shown.length} 台
        </Button>
      )}
    </Section>
  );
}

const share = (part: number, whole: number) => (whole === 0 ? null : (part / whole) * 100);

// Those told of something, each kind of phone on its own: makers differ in what they hold back.
function Reminders({ phones }: { phones: Phone[] }) {
  const kinds = new Map<string, Told[]>();
  for (const { phone, told } of phones) {
    if (told) kinds.set(phone, [...(kinds.get(phone) ?? []), told]);
  }
  const all = [...kinds.values()].flat();
  const sum = (of: Told[], what: "rang" | "late" | "watched" | "cut_off") =>
    of.reduce((total, told) => total + told[what], 0);
  const latest = (of: Told[]) => Math.max(...of.map((told) => told.latest ?? 0));
  return (
    <Section
      title="提醒与后台"
      description="延迟指晚于设定时间 10 分钟以上，不含关机期间。后台连接每 15 分钟检查一次，中断指检查时已经断开，包括清理鼠兜后未自动恢复的"
    >
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Figure label="截止提醒" value={sum(all, "rang")} />
        <Figure
          label="延迟的占比"
          value={share(sum(all, "late"), sum(all, "rang"))}
          format={percent}
        />
        <Figure label="检查后台" value={sum(all, "watched")} />
        <Figure
          label="中断的占比"
          value={share(sum(all, "cut_off"), sum(all, "watched"))}
          format={percent}
        />
      </div>
      {all.length > 0 && (
        <div className="mt-6 grid gap-6">
          <Table head={["手机", "数量", "提醒延迟", "后台中断"]}>
            {[...kinds]
              .map(([phone, told]) => ({ phone, told, cut: sum(told, "cut_off") }))
              .sort((a, b) => b.told.length - a.told.length)
              .map(({ phone, told, cut }) => (
                <Cells
                  key={phone}
                  first={phone}
                  rest={[
                    { text: number(told.length) },
                    lateness({
                      rang: sum(told, "rang"),
                      late: sum(told, "late"),
                      latest: latest(told),
                    }),
                    { text: `${number(cut)} / ${number(sum(told, "watched"))}`, bad: cut > 0 },
                  ]}
                />
              ))}
          </Table>
          <TopList title="手机和应用的开关" items={switchedOn(all, REMINDING)} />
        </div>
      )}
    </Section>
  );
}

function Crashes({ app: { crashes, counts }, now }: { app: AppStats; now: number }) {
  return (
    <Section
      title="意外退出"
      description="位置中的名称经过混淆，在鼠兜的仓库中运行 scripts/retrace.sh 可以还原"
    >
      {crashes.length === 0 ? (
        <p className="text-sm text-muted-foreground">这段时间暂无闪退或无响应的记录</p>
      ) : (
        <ul className="divide-y text-sm">
          {crashes.map((crash) => (
            <li key={`${crash.version} ${crash.trace}`} className="py-3 first:pt-0">
              <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                <span className="font-medium">
                  {crash.frozen ? "无响应" : "闪退"}，{crash.version}
                </span>
                <span className="text-meta text-muted-foreground">
                  {number(crash.count)} 次，最近 {stamp(crash.last_at, now)}
                </span>
              </div>
              <p className="mt-1 text-meta text-muted-foreground">
                {crash.users.map((user, i) => (
                  <span key={user.id}>
                    {i > 0 && "、"}
                    <Link to={`/u/${user.id}`} className="hover:underline">
                      {user.display_name}
                    </Link>
                  </span>
                ))}
                ，{crash.phones.join("、")}
              </p>
              <pre className="mt-2 max-h-40 overflow-auto overscroll-contain rounded-lg bg-muted p-3 text-xs">
                {crash.trace}
              </pre>
            </li>
          ))}
        </ul>
      )}
      <div className="mt-6">
        <TopList title="应用进程结束的原因" items={named(counts, "end", ENDS)} />
      </div>
    </Section>
  );
}

function Speed({ app: { counts, times } }: { app: AppStats }) {
  const starts = times.filter((t) => t.name === "start");
  const waits = times.filter((t) => t.name.startsWith("wait."));
  const opens = new Map(counts.map((c) => [c.name, c.count]));
  const row = (key: string, label: string, t: AppStats["times"][number], how: string) => (
    <Cells
      key={key}
      first={label}
      rest={[{ text: how }, { text: waited(t.median) }, { text: waited(t.slow) }]}
    />
  );
  return (
    <Section
      title="速度与联网"
      description="页面加载只统计本机暂无内容、需要等待的情况。最慢的一成慢于「较慢」一栏"
    >
      <div className="grid gap-6">
        <Table head={["启动", "次数", "中位数", "较慢"]}>
          {starts.map((t) =>
            row(t.version ?? "", t.version ?? "全部版本", t, `${number(t.count)} 次`),
          )}
        </Table>
        <Table head={["页面加载", "次数 / 打开", "中位数", "较慢"]}>
          {waits.map((t) => {
            const page = t.name.slice("wait.".length);
            const opened = opens.get(`page.${page}`) ?? 0;
            return row(
              page,
              word(PAGES, page),
              t,
              `${number(t.count)} / ${number(Math.max(opened, t.count))}`,
            );
          })}
        </Table>
        <div className="grid gap-6 sm:grid-cols-2">
          <TopList
            title="联网失败"
            items={named(counts, "failed", {}, (name) => {
              const [site, why] = name.split(".");
              return `${word(SITES, site)}：${word(FAILURES, why)}`;
            })}
          />
          <TopList title="更新的来源" items={named(counts, "update", SOURCES)} />
        </div>
      </div>
    </Section>
  );
}

function Uses({ app: { counts, phones } }: { app: AppStats }) {
  const told = phones.flatMap((p) => p.told ?? []);
  const seconds = counts.find((c) => c.name === "seconds")?.count ?? 0;
  const opened = counts.find((c) => c.name === "opened");
  return (
    <Section title="功能使用">
      <div className="grid grid-cols-2 gap-3">
        <Figure label="打开应用" value={opened?.count ?? 0} />
        <Figure
          label="每次使用"
          value={opened ? seconds / opened.count : null}
          format={(s) => (s < 60 ? `${number(s)} 秒` : duration(s))}
        />
      </div>
      <div className="mt-6 grid gap-6 sm:grid-cols-2">
        <TopList title="页面" items={named(counts, "page", PAGES)} />
        <TopList title="操作" items={named(counts, "use", USES)} />
        <TopList title="「今天」的栏目" items={named(counts, "today", TODAY)} />
        <TopList title="打开应用的方式" items={named(counts, "from", ORIGINS)} />
        <TopList title="通知上的按钮" items={named(counts, "notice", NOTICES)} />
        <TopList
          title="已开启的设置"
          items={switchedOn(told, CHOICES).filter((s) => s.count > 0)}
        />
        <TopList
          title="页面之间"
          items={named(counts, "way", {}, (name) => {
            const [from, to] = name.split(".");
            return `${word(PAGES, from)} → ${word(PAGES, to)}`;
          }).slice(0, 20)}
        />
      </div>
    </Section>
  );
}

// On how many of the phones each of these is on.
function switchedOn(told: Told[], words: Words) {
  return Object.entries(words)
    .map(([name, label]) => {
      const count = told.filter((t) => t.switches.includes(name)).length;
      return { key: name, label, count, detail: `${count} / ${told.length} 台` };
    })
    .sort((a, b) => b.count - a.count);
}

// What is counted under names that begin with this one.
function named(
  counts: AppStats["counts"],
  first: string,
  words: Words,
  say = (name: string) => word(words, name),
) {
  return counts
    .filter((c) => c.name.startsWith(`${first}.`))
    .map((c) => {
      const name = c.name.slice(first.length + 1);
      return {
        key: name,
        label: say(name),
        count: c.count,
        detail: `${number(c.count)} 次 · ${c.people} 人`,
      };
    });
}
