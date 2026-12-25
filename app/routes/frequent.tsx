import { FilterMenu } from "~/components/filter-menu";
import { Sparkle, Users } from "~/components/icons";
import { Pages, type Loaded } from "~/components/pages";
import { ThreadList, ThreadRow } from "~/components/thread-list";
import { shareMeta } from "~/share-meta";
import { unixNow } from "~/time";
import { apiContext, apiError, toLogin } from "../api.server.ts";
import type { Route } from "./+types/frequent.ts";

export function meta({ loaderData }: Route.MetaArgs) {
  const { tag } = loaderData;
  return shareMeta([...(tag === null ? [] : [`#${tag}`]), "高频问题"], "群里反复问到的问题");
}

export async function loader({ request, context }: Route.LoaderArgs) {
  const params = new URL(request.url).searchParams;
  const tag = params.get("tag");
  const res = await context.get(apiContext).threads.frequent.$get({
    query: { tag: tag ?? undefined, cursor: params.get("cursor") ?? undefined },
  });
  if (res.status === 401) return toLogin(request);
  if (!res.ok) throw await apiError(res);
  const page = await res.json();
  return { tag, ...page, now: unixNow() };
}

// The pages each entry of the history showed (components/pages.tsx).
const kept = new Map<string, Loaded<typeof loader>[]>();

function pageUrl(tag: string | null) {
  return tag === null ? "/frequent" : `/frequent?tag=${encodeURIComponent(tag)}`;
}

export default function Frequent({ loaderData }: Route.ComponentProps) {
  const { tag, topics, items } = loaderData;
  return (
    <section className="flex flex-col gap-4">
      <div className="flex items-center justify-between gap-4 px-1">
        <h1 className="text-xl font-semibold">高频问题</h1>
        {topics.length > 0 && (
          <FilterMenu
            label="按标签筛选"
            trigger={tag === null ? "全部标签" : `#${tag}`}
            choices={[
              { to: pageUrl(null), label: "全部标签", chosen: tag === null },
              ...topics.map((t) => ({
                to: pageUrl(t.name),
                label: `#${t.name}`,
                chosen: t.name === tag,
                count: t.count,
              })),
            ]}
          />
        )}
      </div>
      {items.length === 0 ? (
        <p className="py-16 text-center text-sm text-muted-foreground">暂无高频问题</p>
      ) : (
        <ThreadList>
          <Pages<typeof loader> kept={kept} first={loaderData} next={(page) => page.next_cursor}>
            {(page) =>
              page.items.map(({ thread, askers, lead }) => (
                <ThreadRow
                  key={thread.id}
                  thread={thread}
                  now={page.now}
                  showBoard
                  meta={
                    <span className="flex items-center gap-1 font-medium text-primary">
                      <Users className="size-3.5" />
                      {askers} 人问过
                    </span>
                  }
                >
                  {lead !== null && (
                    <p className="mt-1.5 flex items-center gap-1.5 text-meta text-muted-foreground">
                      <Sparkle
                        aria-label="AI 总结"
                        className="size-3.5 shrink-0 text-brand-strong"
                      />
                      <span className="min-w-0 truncate">{lead}</span>
                    </p>
                  )}
                </ThreadRow>
              ))
            }
          </Pages>
        </ThreadList>
      )}
    </section>
  );
}
