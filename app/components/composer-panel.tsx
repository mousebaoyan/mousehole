import { type RefObject, useEffect, useId, useRef, useState } from "react";
import { Link, useFetcher } from "react-router";
import { cn } from "~/cn";
import {
  type ComposerTarget,
  type Content,
  deadlineOf,
  filledOptions,
  filledPrizes,
  filledSchools,
  type LotteryDraft,
  lotteryReady,
  type PollDraft,
  positioningBody,
  type PositioningDraft,
  positioningReady,
  positioningTitle,
  type SaveState,
  type Writing,
} from "~/components/composer-content";
import {
  LotteryPrizes,
  LotterySettings,
  PollOptions,
  PollSettings,
  PositioningFields,
} from "~/components/composer-kind-fields";
import { ThreadFields } from "~/components/composer-thread-fields";
import {
  ChevronDown,
  ChevronUp,
  Maximize2,
  Minimize2,
  Pencil,
  PenSquare,
  Reply,
  Send,
  X,
} from "~/components/icons";
import { MarkdownEditor, PHONE } from "~/components/markdown-editor";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";

const HEIGHT_KEY = "composer-height";

const MIN_HEIGHT = 240;

const COLLAPSED_HEIGHT = 48;

// Room for a new thread's title, board and tags, or a poll's or lottery's settings and a few
// options or prizes, besides the text.
const SETUP_HEIGHT = 560;

function clampHeight(height: number) {
  return Math.round(Math.min(Math.max(height, MIN_HEIGHT), innerHeight * 0.85));
}

const SAVE_TEXT = { saving: "正在保存草稿…", saved: "草稿已保存", failed: "草稿保存失败" };

const SEND = {
  thread: { label: "发布", Icon: Send, field: "正文" },
  reply: { label: "回复", Icon: Reply, field: "回复内容" },
  edit: { label: "保存", Icon: Pencil, field: "修改内容" },
};

// The part of the window the on-screen keyboard leaves free: how far up from the bottom it ends,
// and how tall it is. iOS lays the keyboard over the page without resizing it, so the docked
// composer is lifted by hand; Android browsers resize the page instead (interactive-widget in
// root.tsx), which leaves nothing to lift.
function useFreeViewport() {
  const [free, setFree] = useState(() => ({ bottom: 0, height: innerHeight }));
  useEffect(() => {
    const viewport = visualViewport;
    // Missing in some older in-app browsers, which then behave like a desktop.
    if (!viewport) return undefined;
    const update = () =>
      setFree({
        bottom: Math.max(0, innerHeight - viewport.height - viewport.offsetTop),
        height: viewport.height,
      });
    update();
    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
    return () => {
      viewport.removeEventListener("resize", update);
      viewport.removeEventListener("scroll", update);
    };
  }, []);
  return free;
}

// What the page actions answer: the new thread's ID, or the floor posted or changed.
type Sent = { ok: true; id?: number; floor?: number } | { ok: false; message: string };

// Docked at the bottom like Discourse's: the page stays readable above it, a spacer of the
// same height keeps the end of the page reachable, and the dragged height is remembered. On a
// phone a new thread, with its many fields, takes the whole screen. Swipes on the composer
// never move the page behind it. Only mounted after a click, so reading localStorage and the
// screen's width while rendering is safe.
export function ComposerPanel({
  writing,
  saveState,
  textarea,
  onChange,
  onCollapse,
  onClose,
  onPosted,
}: {
  writing: Writing;
  saveState: SaveState;
  textarea: RefObject<HTMLTextAreaElement | null>;
  onChange: (content: Content) => void;
  onCollapse: (collapsed: boolean) => void;
  onClose: () => void;
  onPosted: (to: string) => void;
}) {
  const [height, setHeight] = useState(() =>
    clampHeight(Number(localStorage.getItem(HEIGHT_KEY)) || 360),
  );
  const [full, setFull] = useState(
    () => writing.target.mode === "thread" && matchMedia(PHONE).matches,
  );
  const free = useFreeViewport();
  const drag = useRef<{ y: number; height: number } | null>(null);
  const sending = useFetcher<Sent>();
  const { target, content, collapsed } = writing;
  const busy = sending.state !== "idle";
  const { label, Icon, field } = SEND[target.mode];
  // Whether a reply's author may choose to be anonymous, and whether it goes out so: said on the
  // send button, where it can't be missed (design §8.12).
  const choosing = target.mode === "reply" && target.thread.my_anonymity === "optional";
  const anonymousReply =
    target.mode === "reply" &&
    (target.thread.my_anonymity === "anonymous" || (choosing && content.anonymous));
  const anonymousId = useId();
  const withPoll = target.mode === "thread" && content.kind === "poll";
  const withLottery = target.mode === "thread" && content.kind === "lottery";
  const withPositioning = target.mode === "thread" && content.kind === "positioning";
  // A 保研定位 thread's body is mostly its table, so the rest may stay empty.
  const ready = withPositioning
    ? content.board !== "" && positioningReady(content.positioning)
    : content.text.trim() !== "" &&
      (target.mode !== "thread" ||
        (content.board !== "" &&
          (content.kind !== "poll" || filledOptions(content.poll).length >= 2) &&
          (content.kind !== "lottery" || lotteryReady(content.lottery))));
  const setPoll = (next: PollDraft) => onChange({ ...content, poll: next });
  const setLottery = (next: LotteryDraft) => onChange({ ...content, lottery: next });
  const setPositioning = (next: PositioningDraft) => onChange({ ...content, positioning: next });

  useEffect(() => {
    if (sending.state !== "idle" || !sending.data?.ok) return;
    const { id, floor } = sending.data;
    onPosted(target.mode === "thread" ? `/t/${id}` : `/t/${target.thread.id}?floor=${floor}`);
  }, [sending.state, sending.data, target, onPosted]);

  function send() {
    if (!ready || busy) return;
    const options = { method: "post", defaultShouldRevalidate: false } as const;
    if (target.mode === "thread") {
      const form = new FormData();
      form.set(
        "title",
        withPositioning && !content.title.trim()
          ? positioningTitle(content.positioning)
          : content.title,
      );
      form.set("board", content.board);
      form.set("kind", content.kind);
      form.set(
        "markdown",
        withPositioning ? positioningBody(content.positioning, content.text) : content.text,
      );
      for (const tag of content.tags) form.append("tags", tag);
      form.set("anonymous", String(content.anonymous));
      form.set("anonymous_replies", String(content.anonymousReplies));
      if (content.kind === "poll") {
        const { poll } = content;
        for (const option of filledOptions(poll)) form.append("options", option);
        form.set("multiple", String(poll.multiple));
        form.set("max_choices", poll.multiple ? String(poll.max_choices ?? "") : "");
        form.set("poll_anonymous", String(poll.anonymous));
        form.set("results", poll.results);
        form.set("closes_at", String(deadlineOf(poll.days, poll.closes_at) ?? ""));
      }
      if (withPositioning) {
        for (const school of filledSchools(content.positioning)) form.append("schools", school);
      }
      if (content.kind === "lottery") {
        const { lottery } = content;
        for (const prize of filledPrizes(lottery)) {
          form.append("prize_names", prize.name);
          form.append("prize_winners", String(prize.winners));
        }
        form.set("entry", lottery.entry);
        form.set("min_level", String(lottery.min_level));
        form.set("draws_at", String(deadlineOf(lottery.days, lottery.draws_at) ?? ""));
      }
      void sending.submit(form, { ...options, action: "/new" });
    } else if (target.mode === "edit") {
      const { id, floor } = target.post;
      void sending.submit(
        { intent: "edit-post", post_id: id, floor, markdown: content.text },
        { ...options, action: `/t/${target.thread.id}` },
      );
    } else {
      void sending.submit(
        {
          markdown: content.text,
          ...(target.replyTo && { reply_to_id: target.replyTo.id }),
          ...(choosing && { anonymous: content.anonymous }),
        },
        { ...options, action: `/t/${target.thread.id}/reply` },
      );
    }
  }

  function resize(next: number) {
    const clamped = clampHeight(next);
    setHeight(clamped);
    setFull(false);
    return clamped;
  }

  const open = target.mode === "thread" ? Math.max(height, clampHeight(SETUP_HEIGHT)) : height;
  const shown = collapsed ? COLLAPSED_HEIGHT : open;
  return (
    <>
      <div aria-hidden="true" style={{ height: shown }} />
      <section
        aria-label={target.mode === "thread" ? "发帖" : target.mode === "edit" ? "编辑" : "回复"}
        className="fixed inset-x-0 bottom-0 z-40 mx-auto flex max-w-5xl flex-col rounded-t-2xl border border-b-0 bg-card shadow-[0_-12px_40px_-16px_rgb(0_0_0/0.25)] animate-in slide-in-from-bottom-8"
        style={{
          bottom: free.bottom,
          height: full && !collapsed ? free.height : Math.min(shown, free.height),
        }}
      >
        {!collapsed && (
          <button
            type="button"
            aria-label="拖动或用方向键调整高度"
            className="flex h-3 shrink-0 cursor-row-resize touch-none items-center justify-center rounded-t-2xl outline-none focus-visible:bg-accent"
            onPointerDown={(e) => {
              e.currentTarget.setPointerCapture(e.pointerId);
              drag.current = { y: e.clientY, height: open };
            }}
            onPointerMove={(e) => {
              if (drag.current) resize(drag.current.height + drag.current.y - e.clientY);
            }}
            onPointerUp={() => {
              drag.current = null;
              localStorage.setItem(HEIGHT_KEY, String(height));
            }}
            onKeyDown={(e) => {
              const step = { ArrowUp: 40, ArrowDown: -40 }[e.key];
              if (step) localStorage.setItem(HEIGHT_KEY, String(resize(open + step)));
            }}
          >
            <span className="h-1 w-10 rounded-full bg-border" />
          </button>
        )}

        <header
          className={cn(
            "flex min-w-0 touch-none items-center gap-2 px-4 text-sm",
            collapsed ? "h-12" : "pb-2",
          )}
        >
          <Heading target={target} title={content.title} />
          <div className="ml-auto flex shrink-0 items-center text-muted-foreground">
            {!collapsed && (
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={full ? "还原" : "全屏"}
                title={full ? "还原" : "全屏"}
                onClick={() => setFull(!full)}
              >
                {full ? <Minimize2 /> : <Maximize2 />}
              </Button>
            )}
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={collapsed ? "展开" : "收起"}
              title={collapsed ? "展开" : "收起"}
              onClick={() => onCollapse(!collapsed)}
            >
              {collapsed ? <ChevronUp /> : <ChevronDown />}
            </Button>
            <Button variant="ghost" size="icon-sm" aria-label="关闭" title="关闭" onClick={onClose}>
              <X />
            </Button>
          </div>
        </header>

        {!collapsed && (
          <>
            {/* On a phone all below the header scrolls as one. Elsewhere the fields stay put and
                the rest scrolls when a poll's options or lottery's prizes leave the editor too
                little room. */}
            <div className="flex min-h-0 flex-1 flex-col max-sm:overflow-y-auto max-sm:overscroll-contain">
              {target.mode === "thread" && (
                <ThreadFields
                  content={content}
                  onChange={onChange}
                  onLeave={() => onCollapse(true)}
                />
              )}
              {withPoll && <PollSettings poll={content.poll} onChange={setPoll} />}
              {withLottery && <LotterySettings lottery={content.lottery} onChange={setLottery} />}
              <div className="flex min-h-0 flex-1 flex-col max-sm:min-h-auto sm:overflow-y-auto sm:overscroll-contain">
                {withPoll && <PollOptions poll={content.poll} onChange={setPoll} />}
                {withLottery && <LotteryPrizes lottery={content.lottery} onChange={setLottery} />}
                {withPositioning && (
                  <PositioningFields positioning={content.positioning} onChange={setPositioning} />
                )}
                <MarkdownEditor
                  value={content.text}
                  onChange={(text) => onChange({ ...content, text })}
                  onSubmit={send}
                  label={withPositioning ? "补充说明" : field}
                  textarea={textarea}
                  className="min-h-40 flex-1 border-t max-sm:min-h-auto"
                />
              </div>
            </div>
            <footer className="flex touch-none items-center gap-3 border-t px-4 py-2.5">
              <Button onClick={send} disabled={busy || !ready}>
                <Icon /> {busy ? "发送中…" : anonymousReply ? "匿名回复" : label}
              </Button>
              {choosing && (
                <span className="flex shrink-0 items-center gap-2 text-sm">
                  <Checkbox
                    id={anonymousId}
                    checked={content.anonymous}
                    onChange={(e) => onChange({ ...content, anonymous: e.target.checked })}
                  />
                  <label htmlFor={anonymousId}>匿名</label>
                </span>
              )}
              {sending.data && !sending.data.ok ? (
                <p role="alert" className="min-w-0 truncate text-meta text-destructive">
                  {sending.data.message}
                </p>
              ) : (
                saveState && (
                  <p className="text-meta text-muted-foreground">{SAVE_TEXT[saveState]}</p>
                )
              )}
            </footer>
          </>
        )}
      </section>
    </>
  );
}

function Heading({ target, title }: { target: ComposerTarget; title: string }) {
  if (target.mode === "thread") {
    return (
      <>
        <PenSquare className="size-4 shrink-0 text-muted-foreground" />
        <span className="shrink-0">发帖</span>
        <span className="min-w-0 truncate text-muted-foreground">{title}</span>
      </>
    );
  }
  return (
    <>
      {target.mode === "edit" ? (
        <Pencil className="size-4 shrink-0 text-muted-foreground" />
      ) : (
        <Reply className="size-4 shrink-0 text-muted-foreground" />
      )}
      {/* A long name is cut short rather than pushing the buttons off a phone's screen. */}
      <span className="flex min-w-0 items-baseline whitespace-pre">
        {target.mode === "edit" ? (
          <>
            编辑 <span className="text-muted-foreground tabular-nums">#{target.post.floor}</span>
          </>
        ) : target.replyTo ? (
          <>
            回复 <span className="truncate font-medium">{target.replyTo.name}</span>
            <span className="ml-1 shrink-0 text-muted-foreground tabular-nums">
              #{target.replyTo.floor}
            </span>
          </>
        ) : (
          "回复帖子"
        )}
      </span>
      <Link
        to={`/t/${target.thread.id}`}
        className="min-w-0 flex-1 truncate text-muted-foreground hover:text-foreground"
      >
        {target.thread.title}
      </Link>
    </>
  );
}
