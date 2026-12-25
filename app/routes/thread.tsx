import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { data, Link, redirect, useLocation, useNavigate, useParams } from "react-router";
import { ArrowDown, Lock, Reply } from "~/components/icons";
import { apiContext, apiError } from "../api.server.ts";
import type { UserBrief } from "~/api-types";
import { useComposer } from "~/components/composer";
import { CopyLinkButton } from "~/components/copy-link-button";
import { ThreadList, ThreadRows } from "~/components/thread-list";
import { Button, buttonVariants } from "~/components/ui/button";
import { useMe } from "~/forum";
import { loginPath } from "~/login";
import { useNearView } from "~/near-view";
import { type Answer, answered, useSending } from "~/requests";
import { shareMeta } from "~/share-meta";
import { stamp, unixNow } from "~/time";
import type { Route } from "./+types/thread.ts";
import { FloorNav, FloorProgress, useCurrentFloor, type Floors } from "./floor-timeline.tsx";
import { BookmarkButton, NotifyButton } from "./follow-buttons.tsx";
import { LotteryCard } from "./lottery-card.tsx";
import { PollCard } from "./poll-card.tsx";
import { PostCard } from "./post-card.tsx";
import { useReading } from "./reading.ts";
import { ThreadHeader } from "./thread-header.tsx";
import { confirmDialog } from "~/components/ui/dialog";
import { toast } from "~/components/ui/toast";
import { browserApi } from "~/browser-api";
import { isMine, RevealContext, sameWriter } from "~/components/writer";
import { MAIN_SITE } from "../../server/platform/site.ts";

// Floors come 20 at a time; see design §9.
const BATCH = 20;

export function meta({ loaderData }: Route.MetaArgs) {
  if (loaderData.thread === null) {
    return [
      ...shareMeta([loaderData.closed.title ?? "仅成员可查看"], "登录后查看正文"),
      // Search engines let go of what they kept of the thread while guests could read it.
      { name: "robots", content: "noindex" },
    ];
  }
  const { thread } = loaderData;
  return [
    ...shareMeta([thread.title, thread.board.name], thread.excerpt),
    { property: "og:type", content: "article" },
    { property: "og:url", content: thread.url },
  ];
}

// The largest floor number the API takes, so a ?floor= past it still opens on the last floors.
const LAST_FLOOR = 2 ** 31 - 1;

export function headers({ loaderHeaders }: Route.HeadersArgs) {
  return loaderHeaders;
}

// The page opens at ?floor=N, or the opening post, and shows the 20 floors from there. Near the
// end it takes the floors before too, so it doesn't open on a lone floor. A link from the bot ends
// in a pass, which opens the thread to whoever isn't logged in (design §8.10).
export async function loader({ params, request, context }: Route.LoaderArgs) {
  const api = context.get(apiContext);
  const asked = Math.trunc(Number(new URL(request.url).searchParams.get("floor")) || 1);
  const start = Math.min(LAST_FLOOR, Math.max(1, asked));
  const param = { id: params.id };
  const pass = params.pass ? { headers: { "x-pass": `${params.id}.${params.pass}` } } : undefined;
  const [threadRes, afterRes, latestRes] = await Promise.all([
    api.threads[":id"].$get({ param }, pass),
    api.threads[":id"].posts.$get({ param, query: { after: String(start - 1) } }, pass),
    // Enough for the five suggestions below, this one and pinned ones aside.
    api.threads.$get({ query: { limit: "6" } }),
  ]);
  // For members, and this is a guest; or for a higher level (design §8.10). Not kept in the guest
  // page cache, which counts a view of what it serves.
  if (threadRes.status === 401 || threadRes.status === 403) {
    const { error, title } = await threadRes.json();
    const closed = {
      title: title ?? null,
      message: error.message,
      guest: threadRes.status === 401,
    };
    return data({ thread: null, closed }, { headers: { "cache-control": "no-store" } });
  }
  // Merged into another (design §8.20): on to where the floor asked for is now.
  if (afterRes.status === 404) {
    const { thread_id, floor } = await afterRes.json();
    if (thread_id !== undefined && floor !== undefined) {
      return redirect(`/t/${thread_id}${floor > 1 ? `?floor=${floor}` : ""}`, 301);
    }
  }
  if (!threadRes.ok) throw await apiError(threadRes);
  if (!afterRes.ok) throw await apiError(afterRes);
  const thread = await threadRes.json();
  const after = (await afterRes.json()).items;
  let posts = after;
  if (after.length < BATCH && start > 1) {
    const query = { before: String(after.at(0)?.floor ?? start) };
    const beforeRes = await api.threads[":id"].posts.$get({ param, query }, pass);
    if (beforeRes.ok) posts = [...(await beforeRes.json()).items, ...after];
  }
  const latest = latestRes.ok ? (await latestRes.json()).items : [];
  return {
    thread,
    posts,
    start: after.at(0)?.floor ?? posts.at(-1)?.floor ?? 1,
    moreAfter: after.length === BATCH,
    suggested: latest.filter((t) => t.id !== thread.id && t.pinned === 0).slice(0, 5),
    now: unixNow(),
  };
}

export default function Thread({ loaderData }: Route.ComponentProps) {
  return loaderData.thread === null ? (
    <Closed {...loaderData.closed} />
  ) : (
    <Open loaded={loaderData} />
  );
}

type Loaded = Route.ComponentProps["loaderData"];
type Opened = Extract<Loaded, { thread: { id: number } }>;

// What is left of a thread for someone who can't open it: the title, if they may see it, and the
// way in.
function Closed({ title, message, guest }: Extract<Loaded, { thread: null }>["closed"]) {
  const here = useLocation();
  return (
    <section className="flex flex-col items-center gap-4 px-4 py-16 text-center">
      <Lock className="size-8 text-muted-foreground" />
      {title !== null && <h1 className="max-w-2xl text-xl font-semibold text-pretty">{title}</h1>}
      <p className="text-muted-foreground">{message}</p>
      {guest && (
        <div className="flex gap-2">
          <Link to={loginPath(here)} className={buttonVariants({ size: "lg" })}>
            登录
          </Link>
          <a
            href={`${MAIN_SITE}/join`}
            className={buttonVariants({ size: "lg", variant: "outline" })}
          >
            加入鼠群
          </a>
        </div>
      )}
    </section>
  );
}

function Open({ loaded }: { loaded: Opened }) {
  // Out here, so what was read carries over the page's fresh starts.
  const read = useReading(loaded.thread.id, loaded.thread.read_floors);
  // Each load starts afresh: a jump to a floor that isn't on the page, or a change to one.
  const [load, setLoad] = useState({ data: loaded, nth: 1 });
  if (load.data !== loaded) setLoad({ data: loaded, nth: load.nth + 1 });
  return <ThreadPage key={load.nth} {...loaded} read={read} />;
}

// `read` is null for guests, whose reading isn't tracked.
function ThreadPage({
  thread,
  posts: initial,
  start,
  moreAfter,
  suggested,
  now,
  read,
}: Opened & { read: Set<number> | null }) {
  const { open: openComposer, openLater } = useComposer();
  const navigate = useNavigate();
  const me = useMe();
  // How the reader writes here (design §8.12).
  const myAlias = thread.my_alias ?? null;
  const authored = isMine(thread.author, me, myAlias);
  const self = {
    alias: myAlias,
    anonymous: authored ? thread.author_anonymous : thread.anonymous_replies,
  };
  // Who the anonymous people are, once an admin asks; logged on the server.
  const [revealed, setRevealed] = useState<Map<number, UserBrief> | null>(null);
  const anonymity = thread.author_anonymous || thread.anonymous_replies;
  async function toggleReveal() {
    if (revealed) {
      setRevealed(null);
      return;
    }
    const res = await browserApi.threads[":id"].aliases.$get({ param: { id: String(thread.id) } });
    if (res.ok) setRevealed(new Map((await res.json()).items.map((a) => [a.number, a.user])));
    else toast((await res.json()).error.message);
  }
  const api = browserApi.threads[":id"];
  const param = { id: String(thread.id) };
  // Changes to a floor: the page then opens again where `to` says, with the change in it.
  const changing = useSending(toast);
  const change = (to: string, request: () => Promise<Answer>) =>
    void changing.send(
      () => answered(request()),
      () => navigate(to, { replace: true }),
    );
  const [posts, setPosts] = useState(initial);
  const [atEnd, setAtEnd] = useState(!moreAfter);
  const top = useRef<HTMLLIElement>(null);
  const bottom = useRef<HTMLLIElement>(null);
  const first = posts.at(0)?.floor ?? 1;
  const last = posts.at(-1)?.floor ?? 0;

  // Before the current floor is measured, so it is measured from here. In a microtask: on a
  // navigation, <ScrollRestoration> scrolls to the top in a layout effect that runs after this
  // one, and the microtask comes after the whole commit but still before the page is painted.
  useLayoutEffect(() => {
    const element = start > 1 && document.getElementById(`floor-${start}`);
    if (element) {
      queueMicrotask(() => element.scrollIntoView());
      flash(element);
    }
  }, [start]);
  const [current, setCurrent] = useCurrentFloor(start);
  // Told live to whoever may open the thread without a pass, which is for what is there.
  const member = me?.member_status === "member";
  const live = useParams().pass === undefined || member;
  const newest = useNewestFloor(thread.id, thread.floor_count, live);

  // The address follows the floor being read, so a refresh, a shared link or Back returns to it.
  // Replaced directly: a router navigation would load the page again. The pass comes off for members,
  // who don't need it and may copy the address to anyone.
  useEffect(() => {
    const url = new URL(location.href);
    if (member) url.pathname = `/t/${thread.id}`;
    if (current > 1) url.searchParams.set("floor", String(current));
    else url.searchParams.delete("floor");
    history.replaceState(history.state, "", url);
  }, [current, member, thread.id]);

  // Floors join the ones on the page as the reader scrolls. Once some couldn't be fetched, it is
  // left to the links in their place.
  const later = useSending(toast);
  const earlier = useSending(toast);
  useNearView(bottom, !atEnd && !later.busy && later.problem === null, () => {
    void later.send(
      async () =>
        (await answered(api.posts.$get({ param, query: { after: String(last) } }))).json(),
      ({ items }) => {
        setPosts((shown) => [...shown, ...items]);
        setAtEnd(items.length < BATCH);
      },
    );
  });
  useNearView(top, first > 1 && !earlier.busy && earlier.problem === null, () => {
    void earlier.send(
      async () =>
        (await answered(api.posts.$get({ param, query: { before: String(first) } }))).json(),
      ({ items }) => setPosts((shown) => [...items, ...shown]),
    );
  });

  // Floors put above keep what was being read in place: the first floor that was on the page is
  // moved back to where it was. Done here rather than by the browser's scroll anchoring, which
  // Safari, and so QQ on iPhones, doesn't have. Offsets are from the top of the document, so
  // scrolling while the floors load doesn't matter.
  const firstOffset = useRef<{ floor: number; offset: number } | null>(null);
  useLayoutEffect(() => {
    const before = firstOffset.current;
    const old = before && document.getElementById(`floor-${before.floor}`);
    if (before && old && first < before.floor) scrollBy(0, documentTop(old) - before.offset);
    const element = document.getElementById(`floor-${first}`);
    firstOffset.current = element && { floor: first, offset: documentTop(element) };
  }, [first]);

  function jump(floor: number) {
    const element = document.getElementById(`floor-${floor}`);
    if (element) {
      element.scrollIntoView();
      flash(element);
      setCurrent(floor);
    } else {
      void navigate(`?floor=${floor}`, { preventScrollReset: true });
    }
  }

  const target = { id: thread.id, title: thread.title, my_anonymity: thread.my_anonymity };
  // Guests are asked to log in once they press it.
  const replying = me ? thread.can.includes("reply") : !thread.locked;
  const acceptHint =
    authored &&
    thread.accepted_floors.length === 0 &&
    posts.some((p) => p.can.includes("accept") && !sameWriter(p.author, thread.author));
  const floors: Floors = {
    posts,
    total: thread.floor_count,
    current,
    jump,
    first: stamp(thread.created_at, now),
    last: stamp(thread.last_post_at, now),
    now,
  };

  return (
    <RevealContext value={revealed}>
      <div className="flex gap-8">
        <article className="min-w-0 flex-1">
          <ThreadHeader
            thread={thread}
            current={current}
            now={now}
            acceptHint={acceptHint}
            reveal={
              me?.role === "admin" && anonymity
                ? { shown: revealed !== null, toggle: () => void toggleReveal() }
                : null
            }
          />

          {/* No browser scroll anchoring: floors put above are compensated for by hand. */}
          <ol className="flex flex-col [overflow-anchor:none]">
            {first > 1 && (
              <li ref={top} className="py-3 text-center text-meta">
                <a
                  href={`?floor=${Math.max(1, first - BATCH)}`}
                  className="text-muted-foreground hover:text-foreground"
                >
                  {earlier.busy ? "加载中…" : `加载前 ${Math.min(first - 1, BATCH)} 层`}
                </a>
              </li>
            )}
            {posts.map((post) => (
              <PostCard
                key={post.id}
                post={post}
                threadId={thread.id}
                op={sameWriter(post.author, thread.author)}
                unread={read === null ? undefined : !read.has(post.floor)}
                landed={post.floor === start}
                now={now}
                parent={posts.find((p) => p.id === post.reply_to?.id)}
                self={self}
                // The opening post goes with its thread.
                removable={
                  post.floor === 1 ? thread.can.includes("delete") : post.can.includes("delete")
                }
                onJump={jump}
                onEdit={() => {
                  const openEdit = openLater();
                  return (markdown) =>
                    openEdit({
                      mode: "edit",
                      thread: target,
                      post: { id: post.id, floor: post.floor, markdown },
                    });
                }}
                onAccept={() =>
                  change(`?floor=${post.floor}`, () => {
                    const answer = { param: { ...param, post: String(post.id) } };
                    const { $put, $delete } = api.answers[":post"];
                    return post.accepted ? $delete(answer) : $put(answer);
                  })
                }
                onDelete={async () => {
                  const question = post.floor === 1 ? "删除这个帖子？" : `删除 #${post.floor}？`;
                  if (!(await confirmDialog(question, "删除"))) return;
                  if (post.floor === 1) {
                    change(`/b/${thread.board.slug}`, () => api.$delete({ param }));
                  } else {
                    change(`?floor=${post.floor}`, () =>
                      browserApi.posts[":id"].$delete({ param: { id: String(post.id) } }),
                    );
                  }
                }}
                onReview={(json) =>
                  change(`?floor=${post.floor}`, () =>
                    browserApi.posts[":id"].$patch({ param: { id: String(post.id) }, json }),
                  )
                }
                card={
                  post.floor !== 1 ? null : thread.poll ? (
                    <PollCard
                      poll={thread.poll}
                      threadId={thread.id}
                      canVote={thread.can.includes("vote")}
                      canClose={thread.can.includes("close_poll")}
                      now={now}
                    />
                  ) : thread.lottery ? (
                    <LotteryCard
                      lottery={thread.lottery}
                      threadId={thread.id}
                      me={me}
                      canEnter={thread.can.includes("enter_lottery")}
                      canCancel={thread.can.includes("cancel_lottery")}
                      now={now}
                    />
                  ) : null
                }
                onReply={
                  replying
                    ? () =>
                        openComposer({
                          mode: "reply",
                          thread: target,
                          replyTo: {
                            id: post.id,
                            floor: post.floor,
                            name: post.author.display_name,
                          },
                        })
                    : undefined
                }
              />
            ))}
            {!atEnd && (
              <li ref={bottom} className="py-3 text-center text-meta">
                <a
                  href={`?floor=${last + 1}`}
                  className="text-muted-foreground hover:text-foreground"
                >
                  {later.busy ? "加载中…" : "加载后 20 层"}
                </a>
              </li>
            )}
          </ol>

          {/* Lined up with the avatars above. */}
          <div className="mt-4 flex flex-wrap items-center gap-2 border-t px-3 pt-5 sm:px-4">
            {replying && (
              <Button
                size="lg"
                onClick={() => openComposer({ mode: "reply", thread: target, replyTo: null })}
              >
                <Reply /> 回复
              </Button>
            )}
            <BookmarkButton threadId={thread.id} initial={thread.bookmarked ?? false} />
            <NotifyButton threadId={thread.id} initial={thread.notify_level ?? "normal"} />
            <CopyLinkButton path={`/t/${thread.id}`} size="icon-lg" />
          </div>

          {suggested.length > 0 && (
            <section className="mt-12">
              <h2 className="px-3 font-semibold sm:px-4">推荐帖子</h2>
              <div className="mt-3">
                <ThreadList>
                  <ThreadRows threads={suggested} now={now} showBoard />
                </ThreadList>
              </div>
            </section>
          )}
        </article>

        <aside className="hidden w-56 shrink-0 xl:block">
          <nav aria-label="楼层" className="sticky top-20 rounded-2xl border bg-card p-3 text-meta">
            <FloorNav floors={floors} />
          </nav>
        </aside>
        <FloorProgress floors={floors} />
        {newest > thread.floor_count && (
          // Opens the page again from the first new floor, with all that came since.
          <button
            type="button"
            onClick={() => void navigate(`?floor=${thread.floor_count + 1}`)}
            className="fixed bottom-6 left-1/2 z-20 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full bg-primary px-4 py-2 text-sm font-medium text-primary-foreground shadow-lg animate-in fade-in slide-in-from-bottom-2"
          >
            <ArrowDown className="size-4" /> {newest - thread.floor_count} 条新回复
          </button>
        )}
      </div>
    </RevealContext>
  );
}

// The highest floor of the thread, as it was loaded and then as the server tells of new ones.
function useNewestFloor(threadId: number, loaded: number, live: boolean) {
  const [newest, setNewest] = useState(loaded);
  useEffect(() => {
    if (!live) return undefined;
    const stream = new EventSource(`/api/v1/threads/${threadId}/stream`);
    stream.addEventListener("post.created", (e) => {
      setNewest((n) => Math.max(n, Number(e.data)));
    });
    return () => stream.close();
  }, [threadId, live]);
  return newest;
}

// Plays the glow again even when the same floor is jumped to twice.
function flash(element: HTMLElement) {
  element.classList.remove("floor-flash");
  void element.offsetWidth;
  element.classList.add("floor-flash");
}

function documentTop(element: HTMLElement) {
  return element.getBoundingClientRect().top + scrollY;
}
