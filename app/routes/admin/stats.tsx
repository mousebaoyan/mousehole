import { Link } from "react-router";
import { cn } from "~/cn";
import { pageTitle } from "~/share-meta";
import { unixNow } from "~/time";
import { apiContext } from "../../api.server.ts";
import type { Route } from "./+types/stats.ts";
import { AppTab } from "./stats-app.tsx";
import { ContentTab } from "./stats-content.tsx";
import { OperationsTab } from "./stats-operations.tsx";
import { OverviewTab } from "./stats-overview.tsx";
import { useHref } from "./stats-parts.tsx";
import { ActiveUsers, USER_COLUMNS } from "./stats-users.tsx";
import { VisitsTab } from "./stats-visits.tsx";

export function meta() {
  return [{ title: pageTitle("数据", "管理后台") }];
}

const RANGES = [
  { range: "7", label: "7 天" },
  { range: "30", label: "30 天" },
  { range: "90", label: "90 天" },
  { range: "365", label: "一年" },
] as const;

// The page's tabs, the first by default; each but the last two shows some of the figures.
const TABS = [
  { tab: "overview", label: "概况" },
  { tab: "visits", label: "访问" },
  { tab: "content", label: "内容" },
  { tab: "operations", label: "运营" },
  { tab: "app", label: "鼠兜" },
  { tab: "users", label: "活跃用户" },
] as const;

export async function loader({ context, request }: Route.LoaderArgs) {
  const search = new URL(request.url).searchParams;
  const range = RANGES.find((r) => r.range === search.get("range"))?.range ?? "30";
  const tab = TABS.find((t) => t.tab === search.get("tab"))?.tab ?? "overview";
  // The layout already checked that this is an admin.
  const api = context.get(apiContext).admin.stats;
  if (tab === "users") {
    const sort = USER_COLUMNS.find((c) => c.sort === search.get("sort"))?.sort;
    const staff = search.get("staff") === "false" ? "false" : undefined;
    const res = await api.users.$get({ query: { range, sort, staff } });
    if (!res.ok) throw new Error("Active users failed");
    const { items } = await res.json();
    return {
      tab,
      range: Number(range),
      users: items,
      sort: sort ?? "posts",
      staff: staff === undefined,
    };
  }
  if (tab === "app") {
    const res = await api.app.$get({ query: { range } });
    if (!res.ok) throw new Error("App stats failed");
    return { tab, range: Number(range), app: await res.json(), now: unixNow() };
  }
  const res = await api.$get({ query: { range } });
  if (!res.ok) throw new Error("Admin stats failed");
  return { tab, range: Number(range), stats: await res.json() };
}

// One of a row of links to choose from, the chosen one filled in.
function choice(chosen: boolean) {
  return cn(
    "shrink-0 rounded-full px-3 py-1 text-sm whitespace-nowrap text-muted-foreground hover:text-foreground",
    chosen && "bg-secondary font-medium text-foreground",
  );
}

export default function StatsPage({ loaderData }: Route.ComponentProps) {
  const { tab, range } = loaderData;
  const href = useHref();
  const period = RANGES.find((r) => r.range === String(range))?.label;
  return (
    <>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <h1 className="mr-auto text-xl font-semibold">数据</h1>
        <nav aria-label="时间范围" className="flex gap-0.5 rounded-full border p-0.5">
          {RANGES.map((r) => (
            <Link
              key={r.range}
              to={href({ range: r.range })}
              preventScrollReset
              aria-current={r.range === String(range) ? "page" : undefined}
              className={choice(r.range === String(range))}
            >
              {r.label}
            </Link>
          ))}
        </nav>
      </div>
      <p className="mt-1 text-meta text-muted-foreground">
        按北京时间统计{tab !== "users" && `，箭头表示与之前 ${period}相比的变化`}
      </p>
      <nav
        aria-label="栏目"
        className="-mx-1 mt-4 flex gap-1 overflow-x-auto px-1 [scrollbar-width:none]"
      >
        {TABS.map((t) => (
          <Link
            key={t.tab}
            to={href({ tab: t.tab === "overview" ? "" : t.tab, sort: "", staff: "" })}
            preventScrollReset
            aria-current={t.tab === tab ? "page" : undefined}
            className={cn(choice(t.tab === tab), "px-3.5 py-1.5")}
          >
            {t.label}
          </Link>
        ))}
      </nav>
      {loaderData.tab === "overview" && <OverviewTab stats={loaderData.stats} />}
      {loaderData.tab === "visits" && <VisitsTab stats={loaderData.stats} />}
      {loaderData.tab === "content" && <ContentTab stats={loaderData.stats} />}
      {loaderData.tab === "operations" && <OperationsTab stats={loaderData.stats} />}
      {loaderData.tab === "app" && <AppTab {...loaderData} />}
      {loaderData.tab === "users" && <ActiveUsers {...loaderData} />}
    </>
  );
}
