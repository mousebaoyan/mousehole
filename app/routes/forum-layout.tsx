import { useEffect } from "react";
import { Outlet, type ShouldRevalidateFunctionArgs, useRevalidator } from "react-router";
import { AGENT_READS_PER_DAY } from "../../server/modules/risk/rules.ts";
import { apiContext } from "../api.server.ts";
import { browserApi } from "~/browser-api";
import { ComposerProvider } from "~/components/composer";
import { ForumNav } from "~/components/forum-nav";
import { PageTransition } from "~/components/page-transition";
import { SiteHeader } from "~/components/site-header";
import type { Route } from "./+types/forum-layout.ts";

export async function loader({ context }: Route.LoaderArgs) {
  const api = context.get(apiContext);
  const [me, boards, tags, unread, site, drafts, frequent] = await Promise.all([
    api.me.$get(),
    api.boards.$get(),
    api.tags.$get(),
    api.notifications["unread-count"].$get(),
    api.site.$get(),
    api.me.drafts.$get(),
    api.threads.frequent.count.$get(),
  ]);
  return {
    banner: (await site.json()).banner,
    me: me.ok ? await me.json() : null,
    unread: unread.ok ? (await unread.json()).count : 0,
    boards: (await boards.json()).items,
    tags: (await tags.json()).items,
    // Members only.
    frequent: frequent.ok ? (await frequent.json()).count : 0,
    // Which drafts there are, for the composer and the sidebar.
    drafts: drafts.ok ? (await drafts.json()).items.map((d) => ({ thread: d.thread })) : [],
  };
}

// The reader, boards and tags don't change with the page or its filters, only after a submission
// or when a page asks to load again (useRevalidator), which keeps the address.
export function shouldRevalidate({
  formMethod,
  currentUrl,
  nextUrl,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  return defaultShouldRevalidate && (formMethod !== undefined || currentUrl.href === nextUrl.href);
}

// A browser that a program drives says so to its pages: what this login reads is an Agent's then.
function useAdmitProgram(asPerson: boolean) {
  const { revalidate } = useRevalidator();
  useEffect(() => {
    if (!navigator.webdriver || !asPerson) return;
    void browserApi.me.reader.$put({ json: { reader: "agent" } }).then(revalidate);
  }, [asPerson, revalidate]);
}

export default function ForumLayout({
  loaderData: { me, unread, banner, drafts },
}: Route.ComponentProps) {
  useAdmitProgram(me !== null && me.by !== "agent");
  return (
    // Someone signing in or out starts with nothing open.
    <ComposerProvider key={me?.id} drafts={drafts}>
      <SiteHeader me={me} unread={unread} />
      {banner && (
        <p className="bg-brand/10 px-4 py-2 text-center text-meta text-brand-strong">{banner}</p>
      )}
      {me?.by === "agent" && (
        <p className="bg-warning/15 px-4 py-2 text-center text-meta">
          此次登录由 AI 助手使用，每天最多读 {AGENT_READS_PER_DAY.thread} 个帖子。请改用 MCP
          或令牌，见
          <a href="/agent.md" className="text-link hover:underline">
            接入说明
          </a>
          。如由本人浏览，请退出后重新登录
        </p>
      )}
      <div className="mx-auto flex max-w-7xl gap-8 px-2 sm:px-5">
        <aside className="sticky top-14 hidden h-[calc(100svh-3.5rem)] w-52 shrink-0 overflow-y-auto py-6 [scrollbar-width:none] lg:block">
          <ForumNav />
        </aside>
        <div className="min-w-0 flex-1 pt-4 pb-16 sm:pt-6">
          <PageTransition>
            <Outlet />
          </PageTransition>
        </div>
      </div>
    </ComposerProvider>
  );
}
