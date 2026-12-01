import { useEffect, useId, useRef } from "react";
import { Link, useFetcher } from "react-router";
import { cn } from "~/cn";
import { type Content, type Kind, KINDS, positioningTitle } from "~/components/composer-content";
import { CircleCheck, Lightbulb } from "~/components/icons";
import { TagPicker } from "~/components/tag-picker";
import { Checkbox } from "~/components/ui/checkbox";
import { Input } from "~/components/ui/input";
import { Select } from "~/components/ui/select";
import { useMe, usePostableBoards, useTags } from "~/forum";
import type { loader as similarLoader } from "~/routes/similar";
import { QUESTION_COST } from "../../server/modules/coins/rules.ts";
import { STAFF } from "../../server/platform/site.ts";

// Where 保研定位 threads go, and the tag they come with, when the forum has them (design §8.14).
const POSITIONING_BOARD = "qa";

const POSITIONING_TAG = "定位";

// The shortest title a thread may have; threads like a shorter one aren't looked up.
const TITLE_MIN = 4;

const TITLE_PAUSE_MS = 1000;

const RELATED_SHOWN = 3;

// 保研定位 titles are made up from the table, and lotteries ask nothing.
function asking(kind: Kind) {
  return kind !== "positioning" && kind !== "lottery";
}

// A new thread's title, board, kind and tags above its body. Picking a board takes its kind,
// unless a poll or lottery is being set up. `onLeave` is for opening a related thread.
export function ThreadFields({
  content,
  onChange,
  onLeave,
}: {
  content: Content;
  onChange: (content: Content) => void;
  onLeave: () => void;
}) {
  const me = useMe();
  const staff = me !== null && STAFF.includes(me.role);
  const boards = usePostableBoards();
  const forumTags = useTags();
  const id = useId();
  const positioning = content.kind === "positioning";
  const related = useFetcher<typeof similarLoader>();
  const pause = useRef<ReturnType<typeof setTimeout>>(undefined);
  const lookedUp = useRef("");
  useEffect(() => () => clearTimeout(pause.current), []);
  // Threads like this one, looked up once its title is written: as the field is left, typing
  // pauses or the kind turns to one that asks, not at every character (design §8.5).
  function lookUp(title: string, kind: Kind) {
    clearTimeout(pause.current);
    const text = title.trim();
    if (!asking(kind) || text.length < TITLE_MIN || text === lookedUp.current) return;
    lookedUp.current = text;
    void related.load(`/similar?text=${encodeURIComponent(text)}`);
  }
  const shown =
    asking(content.kind) && content.title.trim().length >= TITLE_MIN
      ? (related.data ?? []).slice(0, RELATED_SHOWN)
      : [];
  return (
    <div className="flex flex-col gap-2 border-t px-4 py-2.5">
      <Input
        value={content.title}
        onChange={(e) => {
          const title = e.target.value;
          onChange({ ...content, title });
          clearTimeout(pause.current);
          pause.current = setTimeout(() => lookUp(title, content.kind), TITLE_PAUSE_MS);
        }}
        onBlur={(e) => lookUp(e.target.value, content.kind)}
        aria-label="标题"
        placeholder={
          positioning
            ? `标题，不填则为「${positioningTitle(content.positioning)}」`
            : "标题，把问题写清楚，比如「rank 30% 能冲华五的夏令营吗」"
        }
        maxLength={80}
        className="h-9 text-base md:text-base"
      />
      {shown.length > 0 && (
        <section aria-label="相关的帖子" className="rounded-lg bg-secondary/60 px-3 py-2">
          <div className="flex items-center gap-1.5 text-meta text-muted-foreground">
            <Lightbulb className="size-3.5 text-warning" />
            相关的帖子
            <span className="ml-auto text-2xs">点开查看，草稿会保留</span>
          </div>
          <ul className="mt-1">
            {shown.map((t) => (
              <li key={t.id} className="flex items-center gap-2 py-0.5 text-sm">
                <Link
                  to={`/t/${t.id}`}
                  onClick={onLeave}
                  className="min-w-0 truncate hover:text-primary hover:underline"
                >
                  {t.title}
                </Link>
                {t.solved && (
                  <CircleCheck aria-label="已解决" className="size-3.5 shrink-0 text-success" />
                )}
                <span className="ml-auto shrink-0 text-meta text-muted-foreground tabular-nums">
                  {t.reply_count} 条回复
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Select
          value={content.board}
          onValueChange={(slug) => {
            const board = boards.find((b) => b.slug === slug);
            const kind = board?.default_kind === "question" ? "question" : "discussion";
            const kept = content.kind !== "discussion" && content.kind !== "question";
            onChange({ ...content, board: slug, kind: kept ? content.kind : kind });
          }}
          options={boards.map((b) => ({ value: b.slug, label: b.name }))}
          placeholder="选择版块"
          aria-label="版块"
          className="w-40"
        />
        <fieldset className="flex rounded-full bg-secondary p-0.5 text-sm">
          <legend className="sr-only">类型</legend>
          {KINDS.map((k) => {
            // Polls and lotteries come with L2 (design §6.6); 保研定位 is for everyone.
            const held =
              (k.kind === "poll" || k.kind === "lottery") && !staff && (me?.level ?? 0) < 2;
            return (
              <label
                key={k.kind}
                title={held ? `L2 起才能发${k.label}帖` : undefined}
                className="cursor-pointer rounded-full px-3.5 py-1 text-muted-foreground has-checked:bg-card has-checked:font-medium has-checked:text-foreground has-checked:shadow-sm has-disabled:cursor-not-allowed has-disabled:opacity-50"
              >
                <input
                  type="radio"
                  name="kind"
                  value={k.kind}
                  checked={content.kind === k.kind}
                  disabled={held}
                  onChange={() => {
                    onChange({
                      ...content,
                      kind: k.kind,
                      // Lotteries can't be anonymous (design §8.13).
                      ...(k.kind === "lottery" && { anonymous: false, anonymousReplies: false }),
                      // Only 保研定位 starts with its author anonymous.
                      ...(positioning && { anonymous: false }),
                      // Few would show their rank under their name.
                      ...(k.kind === "positioning" && {
                        anonymous: true,
                        board: boards.some((b) => b.slug === POSITIONING_BOARD)
                          ? POSITIONING_BOARD
                          : content.board,
                        tags:
                          forumTags.some((t) => t.name === POSITIONING_TAG) &&
                          !content.tags.includes(POSITIONING_TAG)
                            ? [...content.tags, POSITIONING_TAG].slice(0, 5)
                            : content.tags,
                      }),
                    });
                    lookUp(content.title, k.kind);
                  }}
                  className="sr-only"
                />
                {k.label}
              </label>
            );
          })}
        </fieldset>
        <TagPicker chosen={content.tags} onChange={(tags) => onChange({ ...content, tags })} />
      </div>
      {/* A question costs a coin (design §8.17). */}
      {content.kind === "question" && me && (
        <p
          className={cn(
            "text-meta",
            me.coins < QUESTION_COST ? "text-destructive" : "text-muted-foreground",
          )}
        >
          {me.coins < QUESTION_COST
            ? `发布问答帖需要 ${QUESTION_COST} 鼠币，当前余额不足，可以先发讨论帖。每天访问论坛即可签到获得鼠币`
            : `发布问答帖消耗 ${QUESTION_COST} 鼠币，当前余额 ${me.coins}`}
        </p>
      )}
      {/* Fixed once posted, so said up front (design §8.12); lotteries have none. */}
      <div
        hidden={content.kind === "lottery"}
        className="flex flex-wrap items-center gap-x-5 gap-y-1 text-sm"
      >
        <span className="flex items-center gap-2">
          <Checkbox
            id={`${id}-author`}
            checked={content.anonymous}
            onChange={(e) => onChange({ ...content, anonymous: e.target.checked })}
          />
          <label htmlFor={`${id}-author`}>楼主匿名</label>
        </span>
        <span className="flex items-center gap-2">
          <Checkbox
            id={`${id}-replies`}
            checked={content.anonymousReplies}
            onChange={(e) => onChange({ ...content, anonymousReplies: e.target.checked })}
          />
          <label htmlFor={`${id}-replies`}>
            {content.kind === "question" ? "回答匿名" : "回复匿名"}
          </label>
        </span>
        {(content.anonymous || content.anonymousReplies) && (
          <span className="text-meta text-muted-foreground">
            发布后不能更改，管理员仍能看到匿名者的身份
          </span>
        )}
      </div>
    </div>
  );
}
