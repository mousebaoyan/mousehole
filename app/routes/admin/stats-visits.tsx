import { Link } from "react-router";
import { Section } from "~/components/form-parts";
import { LineChart } from "./stats-chart.tsx";
import { type Day, Figure, hours, MB, recordedSince, type Stats, TopList } from "./stats-parts.tsx";

export function VisitsTab({ stats }: { stats: Stats }) {
  const { days, totals } = stats;
  const dates = days.map((d) => d.day);
  return (
    <>
      <Visits stats={stats} dates={dates} />
      <Section title="阅读">
        <div className="grid grid-cols-2 gap-3">
          <Figure
            label="阅读时长（小时）"
            value={hours(totals.now.read_seconds)}
            before={hours(totals.before.read_seconds)}
          />
          <Figure
            label="读过的楼层"
            value={totals.now.posts_read}
            before={totals.before.posts_read}
          />
        </div>
        <div className="mt-6">
          <LineChart
            title="每天的阅读时长（小时）"
            days={dates}
            series={[
              {
                label: "阅读时长",
                color: "var(--chart-1)",
                values: days.map((d) => hours(d.read_seconds)),
              },
            ]}
          />
        </div>
      </Section>
      <Logins stats={stats} dates={dates} />
      <Bandwidth stats={stats} dates={dates} />
    </>
  );
}

// What the forum sends, as the bandwidth chart shows it, in this order.
const SENT = [
  { kind: "page", label: "页面", color: "var(--chart-1)" },
  { kind: "api", label: "接口", color: "var(--chart-2)" },
  { kind: "image", label: "图片", color: "var(--chart-3)" },
  { kind: "asset", label: "静态文件", color: "var(--chart-4)" },
] as const;

function Visits({ stats, dates }: { stats: Stats; dates: string[] }) {
  const { range, days, totals, referrers, landings, devices } = stats;
  const { now, before } = totals;
  const since = recordedSince(days, (d) => d.guests !== null, "访问");
  return (
    <Section
      title="访问"
      description={`访客指未登录的 IP + User-Agent（不含爬虫），浏览量指打开页面的次数${since ? `。${since}` : ""}`}
    >
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        <Figure label="日均访客" value={now.guests} before={before.guests} />
        <Figure label="访客日均浏览" value={now.guest_views} before={before.guest_views} />
        <Figure label="成员日均浏览" value={now.member_views} before={before.member_views} />
      </div>
      <div className="mt-6 grid gap-6">
        <LineChart
          title="每天的访客"
          days={dates}
          series={[{ label: "访客", color: "var(--chart-1)", values: days.map((d) => d.guests) }]}
        />
        <LineChart
          title="每天的浏览量"
          days={dates}
          series={[
            { label: "访客", color: "var(--chart-1)", values: days.map((d) => d.guest_views) },
            { label: "成员", color: "var(--chart-2)", values: days.map((d) => d.member_views) },
          ]}
        />
      </div>
      <div className="mt-6 grid gap-6 sm:grid-cols-2">
        <TopList
          title="访客的来源网站"
          items={referrers.map((r) => ({ key: r.host, label: r.host, count: r.visits }))}
        />
        <TopList
          title="访客的入口页面"
          items={landings.map((l) => ({
            key: l.path,
            label: (
              <Link to={l.path} title={l.path} className="hover:underline">
                {l.title ?? (l.path === "/" ? "首页" : l.path)}
              </Link>
            ),
            count: l.visits,
          }))}
        />
        {(["guests", "members"] as const).map((who) => (
          <TopList
            key={who}
            title={who === "guests" ? "访客的设备" : "成员的设备"}
            items={devices[who].map((d) => ({ key: d.device, label: d.device, count: d.visits }))}
          />
        ))}
      </div>
      <p className="mt-4 text-meta text-muted-foreground">
        以上列表按人次统计，每人每天算一次。
        {range > 90 && "访客的记录只保留 90 天，列表中的访客仅含最近 90 天。"}
      </p>
    </Section>
  );
}

// The ways to log in, as the login page names them, in this order.
const LOGINS = [
  { method: "code", label: "口令", color: "var(--chart-1)" },
  { method: "link", label: "链接", color: "var(--chart-2)" },
  { method: "email", label: "QQ 邮箱", color: "var(--chart-3)" },
] as const;

function loginsInAll({ code, link, email }: Day["logins"]) {
  return code + link + email;
}

function Logins({ stats, dates }: { stats: Stats; dates: string[] }) {
  const { days, totals } = stats;
  const { now, before } = totals;
  return (
    <Section title="登录" description="按次统计，同一成员多次登录分别计算">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Figure
          label="合计"
          value={loginsInAll(now.logins)}
          before={loginsInAll(before.logins)}
          neutral
        />
        {LOGINS.map((l) => (
          <Figure
            key={l.method}
            label={l.label}
            value={now.logins[l.method]}
            before={before.logins[l.method]}
            neutral
          />
        ))}
      </div>
      <div className="mt-6">
        <LineChart
          title="每天的登录次数"
          days={dates}
          series={LOGINS.map((l) => ({
            label: l.label,
            color: l.color,
            values: days.map((d) => d.logins[l.method]),
          }))}
        />
      </div>
    </Section>
  );
}

// Bytes sent, of one kind or in all, in MB.
function megabytes(bytes: Day["bytes"], kind?: (typeof SENT)[number]["kind"]) {
  if (bytes === null) return null;
  return (kind ? bytes[kind] : bytes.page + bytes.api + bytes.image + bytes.asset) / MB;
}

function Bandwidth({ stats, dates }: { stats: Stats; dates: string[] }) {
  const { days, totals } = stats;
  const { now, before } = totals;
  const since = recordedSince(days, (d) => d.bytes !== null, "流量");
  return (
    <Section
      title="带宽"
      description={`论坛平均每天发出的流量（MB），图片含正文图、头像和背景${since ? `。${since}` : ""}`}
    >
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
        <Figure
          label="合计"
          value={megabytes(now.bytes)}
          before={megabytes(before.bytes)}
          neutral
          className="col-span-2 sm:col-span-1"
        />
        {SENT.map((s) => (
          <Figure
            key={s.kind}
            label={s.label}
            value={megabytes(now.bytes, s.kind)}
            before={megabytes(before.bytes, s.kind)}
            neutral
          />
        ))}
      </div>
      <div className="mt-6">
        <LineChart
          title="每天发出的流量（MB）"
          days={dates}
          series={SENT.map((s) => ({
            label: s.label,
            color: s.color,
            values: days.map((d) => megabytes(d.bytes, s.kind)),
          }))}
        />
      </div>
    </Section>
  );
}
