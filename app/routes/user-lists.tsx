import type { InferResponseType } from "hono/client";
import { Link } from "react-router";
import type { Api } from "~/api-types";
import { cn } from "~/cn";
import { TIER_STYLES } from "~/components/badge-chip";
import { Award, Heart, Search } from "~/components/icons";
import { Pages } from "~/components/pages";
import { ThreadPages } from "~/components/thread-feed";
import { UserAvatar } from "~/components/user-avatar";
import { useMe } from "~/forum";
import { ago } from "~/time";
import { TIER_NAMES } from "../../server/platform/site.ts";
import type { Route } from "./+types/user.ts";
import { REACTIONS } from "./reactions.tsx";
import { VisitRecords } from "./user-visits.tsx";

// What the page lists below the profile, ?tab=; likes and people only for members, and only
// when the person shows them (design §9); visits only for the owner (design §10.1).
export const TABS = [
  { tab: "threads", label: "帖子", only: null },
  { tab: "posts", label: "回复", only: null },
  { tab: "solved", label: "被采纳", only: null },
  { tab: "badges", label: "徽章", only: null },
  { tab: "likes", label: "赞过", only: "relations" },
  { tab: "summary", label: "概要", only: null },
  { tab: "people", label: "关系", only: "relations" },
  { tab: "visits", label: "访问", only: "owner" },
] as const;
export type Tab = (typeof TABS)[number]["tab"];

export const PEOPLE = [
  { list: "following", label: "TA 关注的" },
  { list: "followers", label: "粉丝" },
  { list: "endorsing", label: "TA 认可的" },
  { list: "endorsers", label: "认可 TA 的" },
] as const;
export type PeopleList = (typeof PEOPLE)[number]["list"];

export type LoaderData = Route.ComponentProps["loaderData"];
// A page of floors or people, as the next pages of those tabs load.
type ListPage = Pick<LoaderData, "posts" | "people" | "next_cursor" | "now">;
// The pages of those tabs each entry of the history showed (components/pages.tsx).
const kept = new Map<string, ListPage[]>();
// A floor of theirs, or one they liked, which says with what and when.
type UserPost = InferResponseType<Api["users"][":user"]["posts"]["$get"], 200>["items"][number] & {
  emoji?: string;
  liked_at?: number;
};
type Person = NonNullable<LoaderData["people"]>[number];

export type ProfileUser = Extract<LoaderData["user"], { members_only: false }>;

// Their threads, floors, badges and the rest, a tab at a time.
export function ProfileLists({
  user,
  tab,
  list,
  threads,
  posts,
  summary,
  people,
  badges,
  visits,
  next_cursor,
  now,
}: Omit<LoaderData, "user" | "showcase" | "progress"> & { user: ProfileUser }) {
  const me = useMe();
  // Members only, and only when they show them; theirs to themselves always.
  const relationsShown = user.relations_public === true || me?.id === user.id;
  const { stats } = user;
  const tabCounts: Partial<Record<Tab, number>> = {
    threads: stats.threads,
    posts: stats.posts,
    solved: stats.solved,
    badges: stats.badges,
  };
  return (
    <section>
      {/* Switching lists keeps the reader where they are, below the profile. */}
      <nav
        aria-label="TA 的内容和关系"
        className="-mx-1 mb-3 flex gap-1 overflow-x-auto px-2 [scrollbar-width:none]"
      >
        {TABS.filter(
          (t) =>
            t.only === null || (t.only === "relations" ? relationsShown : me?.role === "owner"),
        ).map((t) => (
          <Link
            key={t.tab}
            to={t.tab === "threads" ? "." : `?tab=${t.tab}`}
            preventScrollReset
            aria-current={t.tab === tab ? "page" : undefined}
            className={cn(
              "shrink-0 rounded-full px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground",
              t.tab === tab && "bg-secondary font-medium text-foreground",
            )}
          >
            {t.label}
            {(tabCounts[t.tab] ?? 0) > 0 && (
              <span className="ml-1 text-muted-foreground tabular-nums">{tabCounts[t.tab]}</span>
            )}
          </Link>
        ))}
        <Link
          to={`/search?author=${user.id}`}
          className="ml-auto inline-flex shrink-0 items-center gap-1 rounded-full px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground"
        >
          <Search className="size-4" /> 搜索 TA 的帖子
        </Link>
      </nav>
      {threads &&
        (threads.length === 0 ? (
          <Empty />
        ) : (
          <ThreadPages first={{ threads, next_cursor, now }} showBoard />
        ))}
      {posts &&
        (posts.length === 0 ? (
          <Empty />
        ) : (
          <ul className="stagger">
            <Pages<ListPage>
              kept={kept}
              first={{ posts, people, next_cursor, now }}
              next={(page) => page.next_cursor}
            >
              {(page) => page.posts && <PostRows posts={page.posts} now={page.now} />}
            </Pages>
          </ul>
        ))}
      {summary && <Summary summary={summary} now={now} />}
      {badges && (badges.length === 0 ? <Empty /> : <BadgeList badges={badges} now={now} />)}
      {visits && <VisitRecords first={{ visits, next_cursor, now }} />}
      {people && (
        <>
          <nav aria-label="名单" className="mb-2 flex flex-wrap gap-1 px-1">
            {PEOPLE.map((p) => (
              <Link
                key={p.list}
                to={`?tab=people&list=${p.list}`}
                preventScrollReset
                aria-current={p.list === list ? "page" : undefined}
                className="rounded-full border px-3 py-1 text-meta text-muted-foreground hover:text-foreground aria-[current]:border-foreground/30 aria-[current]:text-foreground"
              >
                {p.label}
              </Link>
            ))}
          </nav>
          {people.length === 0 ? (
            <Empty />
          ) : (
            <ul className="stagger">
              <Pages<ListPage>
                kept={kept}
                first={{ posts, people, next_cursor, now }}
                next={(page) => page.next_cursor}
              >
                {(page) => page.people && <PeopleRows people={page.people} now={page.now} />}
              </Pages>
            </ul>
          )}
        </>
      )}
    </section>
  );
}

// Every badge they have, gold first; those earned per floor list the latest floors.
function BadgeList({ badges, now }: { badges: NonNullable<LoaderData["badges"]>; now: number }) {
  return (
    <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2">
      {badges.map((b) => (
        <li key={b.id} className="min-w-0 rounded-2xl border bg-card px-4 py-3">
          <div className="flex items-start gap-3">
            <span
              className={cn(
                "mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-full",
                TIER_STYLES[b.tier],
              )}
            >
              <Award className="size-5" aria-label={`${TIER_NAMES[b.tier]}徽章`} />
            </span>
            <div className="min-w-0 flex-1">
              <Link to={`/badges/${b.id}`} className="font-medium hover:underline">
                {b.name}
                {b.count > 1 && (
                  <span className="ml-1 text-meta font-normal text-muted-foreground">
                    ×{b.count}
                  </span>
                )}
              </Link>
              <p className="text-meta text-muted-foreground">{b.description}</p>
              <p className="mt-0.5 text-xs text-muted-foreground">{ago(b.granted_at, now)}获得</p>
              {b.posts.length > 0 && (
                <ul className="mt-1.5 flex flex-col gap-0.5">
                  {b.posts.map((p) => (
                    <li key={p.post_id} className="truncate text-meta">
                      <Link
                        to={`/t/${p.thread_id}?floor=${p.floor}`}
                        className="text-link hover:underline"
                      >
                        {p.title} #{p.floor}
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </li>
      ))}
    </ul>
  );
}

function Empty() {
  return <p className="py-16 text-center text-sm text-muted-foreground">暂无内容</p>;
}

// Liked floors say with what, and when rather than when they were written.
function PostRows({ posts, now }: { posts: UserPost[]; now: number }) {
  return posts.map((p) => (
    <li
      key={p.id}
      className="relative rounded-xl px-3 py-3.5 before:absolute before:inset-x-3 before:bottom-0 before:h-px before:bg-border/70 last:before:hidden transition-colors hover:bg-accent/60 sm:px-4"
    >
      <Link
        to={`/t/${p.thread.id}?floor=${p.floor}`}
        className="line-clamp-2 font-medium after:absolute after:inset-0"
      >
        {p.thread.title}
      </Link>
      <p className="mt-1 line-clamp-2 text-meta text-foreground/80">{p.excerpt}</p>
      <p className="mt-1.5 flex items-center gap-3 text-xs text-muted-foreground">
        {p.emoji !== undefined && <span>{REACTIONS.find((r) => r.key === p.emoji)?.emoji}</span>}
        <span>#{p.floor}</span>
        <span>{ago(p.liked_at ?? p.created_at, now)}</span>
        {p.like_count > 0 && (
          <span className="inline-flex items-center gap-1 tabular-nums">
            <Heart className="size-3" /> {p.like_count}
          </span>
        )}
      </p>
    </li>
  ));
}

function PeopleRows({ people, now }: { people: Person[]; now: number }) {
  return people.map((p) => (
    <li key={p.user.id}>
      <Link
        to={`/u/${p.user.id}`}
        className="flex items-center gap-3 rounded-xl px-3 py-2.5 hover:bg-accent/60 sm:px-4"
      >
        <UserAvatar user={p.user} className="size-9" />
        <span className="min-w-0 flex-1 truncate font-medium">{p.user.display_name}</span>
        <span className="shrink-0 text-xs text-muted-foreground">{ago(p.created_at, now)}</span>
      </Link>
    </li>
  ));
}

function Summary({ summary, now }: { summary: NonNullable<LoaderData["summary"]>; now: number }) {
  const { top_posts, likers, liked } = summary;
  return (
    <div className="flex flex-col gap-6">
      <div>
        <h2 className="px-1 text-sm font-medium">获赞最多</h2>
        {top_posts.length === 0 ? (
          <Empty />
        ) : (
          <ul className="mt-1">
            <PostRows posts={top_posts} now={now} />
          </ul>
        )}
      </div>
      {likers && liked && (
        <div className="grid gap-6 sm:grid-cols-2">
          <Tally title="最常赞 TA 的人" people={likers} />
          <Tally title="TA 最常赞的人" people={liked} />
        </div>
      )}
    </div>
  );
}

function Tally({
  title,
  people,
}: {
  title: string;
  people: NonNullable<NonNullable<LoaderData["summary"]>["likers"]>;
}) {
  return (
    <div>
      <h2 className="px-1 text-sm font-medium">{title}</h2>
      {people.length === 0 ? (
        <p className="px-1 py-6 text-meta text-muted-foreground">暂无</p>
      ) : (
        <ul className="mt-1">
          {people.map((p) => (
            <li key={p.user.id}>
              <Link
                to={`/u/${p.user.id}`}
                className="flex items-center gap-3 rounded-xl px-1 py-1.5 hover:bg-accent/60"
              >
                <UserAvatar user={p.user} className="size-7" />
                <span className="min-w-0 flex-1 truncate text-sm">{p.user.display_name}</span>
                <span className="inline-flex items-center gap-1 text-xs text-muted-foreground tabular-nums">
                  <Heart className="size-3" /> {p.count}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
