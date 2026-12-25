import type { InferResponseType } from "hono/client";
import { useRef, useState, type ReactNode, type Ref } from "react";
import { useNavigate } from "react-router";
import { cn } from "~/cn";
import {
  ArrowDown,
  ArrowUp,
  Bot,
  ChevronDown,
  ChevronUp,
  CircleCheck,
  Clock,
  Ellipsis,
  EyeOff,
  Flag,
  Forward,
  MessagesSquare,
  Pencil,
  Reply,
  Trash2,
  X,
} from "~/components/icons";
import { CopyLinkButton } from "~/components/copy-link-button";
import { Dropdown, menuItem } from "~/components/disclosure";
import { PROSE } from "~/components/prose";
import { UserAvatar } from "~/components/user-avatar";
import { PostBody } from "~/components/post-body";
import { UserCard } from "~/components/user-card";
import { StatusEmoji } from "~/components/user-status";
import { UserBadges } from "~/components/user-badges";
import { isMine, useShown } from "~/components/writer";
import { Button, buttonVariants } from "~/components/ui/button";
import type { Api, PostItem } from "~/api-types";
import { browserApi } from "~/browser-api";
import { useMe } from "~/forum";
import { toast } from "~/components/ui/toast";
import { answered, useLoaded, useLoadedPages, useSavedValue, useSending } from "~/requests";
import { Dialog } from "~/components/ui/dialog";
import { stamp } from "~/time";
import { BoostButton, BoostChip, useBoosts, type Self } from "./boosts.tsx";
import { LikeButton, ReactionSummary, useReaction } from "./reactions.tsx";
import { ReportDialog, type ReportTarget } from "./report-dialog.tsx";
import { ReviewItems, type Review } from "./review-items.tsx";
import { LoadingNote } from "~/components/loading-note";
import { LoadMore } from "~/components/load-more";
import { loginPath } from "~/login";
import { FLOOR_BATCH } from "../../server/modules/threads/types.ts";

// `parent` is the floor this one replies to when it is on the page; otherwise it is fetched when
// the reader opens it. The floors that reply to this one are fetched the same way.
// `removable` is whether the reader may delete it, the opening post with its thread. `unread` is
// left out for guests, whose reading isn't tracked; `onReply` when the thread takes no replies.
// `landed` is whether the page was opened at this floor.
export function PostCard({
  post,
  threadId,
  op,
  unread,
  landed,
  now,
  parent,
  removable,
  self,
  card,
  onReply,
  onJump,
  onEdit,
  onAccept,
  onDelete,
  onReview,
}: {
  post: PostItem;
  threadId: number;
  op: boolean;
  unread: boolean | undefined;
  landed: boolean;
  now: number;
  parent: PostItem | undefined;
  removable: boolean;
  self: Self;
  // A poll's or lottery's card, under its opening post.
  card: ReactNode;
  onReply: (() => void) | undefined;
  onJump: (floor: number) => void;
  // Called as the edit is asked for; what it returns opens it with the Markdown.
  onEdit: () => (markdown: string) => void;
  onAccept: () => void;
  onDelete: () => void;
  onReview: (review: Review) => void;
}) {
  const [parentOpen, setParentOpen] = useState(false);
  const [repliesOpen, setRepliesOpen] = useState(false);
  const [unfolded, setUnfolded] = useState(landed);
  const api = browserApi.posts[":id"];
  const param = { id: String(post.id) };
  const fetchedParent = useLoaded(async () => {
    const id = String(post.reply_to?.id);
    return (await answered(api.$get({ param: { id }, query: {} }))).json();
  });
  const replies = useLoadedPages(async (after: number | null) => {
    const query = { after: after === null ? undefined : String(after) };
    const { items } = await (await answered(api.replies.$get({ param, query }))).json();
    return { items, next: items.length < FLOOR_BATCH ? null : (items.at(-1)?.floor ?? null) };
  });
  const [reporting, setReporting] = useState<ReportTarget | null>(null);
  const reportBoost = (id: number, body: string) => () =>
    setReporting({ boostId: id, label: `短评「${body}」` });
  const history = useRef<HTMLDialogElement>(null);
  const revisions = useLoaded(
    async () => (await (await answered(api.revisions.$get({ param }))).json()).items,
  );
  // Fetches the Markdown to edit.
  const editing = useSending(toast);
  const edit = () => {
    const open = onEdit();
    void editing.send(
      async () => (await answered(api.$get({ param, query: { body: "markdown" } }))).json(),
      ({ body }) => open(body ?? ""),
    );
  };
  const me = useMe();
  const navigate = useNavigate();
  const reaction = useReaction(post);
  const boosts = useBoosts(post, self);
  const own = isMine(post.author, me, self.alias);
  const { accepted } = post;
  // The asker accepting their own reply only marks the question solved, so that is tucked in the
  // menu; a moderator's own reply in someone else's question gets the button like anyone's (design
  // §8.1).
  const acceptable = post.can.includes("accept");
  const askers = own && op;
  const shown = useShown();
  const author = shown(post.author);
  const boostButton = <BoostButton mine={boosts.mine} onSave={boosts.save} />;
  const replyTo = post.reply_to;
  // Waiting for review or hidden, so only its author and moderators see it: its writer and words
  // faded, back in full under the pointer, while menus and buttons keep theirs. A reply says so in
  // a dashed frame, as an accepted one does in a solid one; the opening post's state is the
  // thread's, said above it.
  const unseen = post.status !== "visible";
  const framed = unseen && post.floor > 1;
  const faded = unseen && "opacity-60 transition-opacity group-hover/unseen:opacity-100";
  const target = parent ?? fetchedParent.data;

  // Its author keeps their content from guests (design §8.10).
  if (post.deleted || post.members_only) {
    return (
      <li
        id={`floor-${post.floor}`}
        data-floor={post.floor}
        className="relative scroll-mt-20 px-3 py-4 text-meta text-muted-foreground sm:px-4"
      >
        <span className="tabular-nums">#{post.floor}</span>{" "}
        {post.deleted ? "该楼层已删除" : "仅成员可见，登录后查看"}
      </li>
    );
  }

  // A hidden reply is folded to a line, out of the way of the rest, unless the page was opened at
  // it: then it was gone to on purpose, from a notice or the admin's pages.
  const hidden = framed && post.status === "hidden";
  if (hidden && !unfolded) {
    return (
      <li
        id={`floor-${post.floor}`}
        data-floor={post.floor}
        className="scroll-mt-20 py-2 [&+li]:before:hidden"
      >
        <button
          type="button"
          aria-expanded={false}
          onClick={() => setUnfolded(true)}
          className="flex w-full items-center gap-2 rounded-2xl border border-dashed border-warning/50 px-3 py-2.5 text-left text-meta hover:bg-warning/5 sm:px-4"
        >
          <EyeOff className="size-4 shrink-0 text-warning" />
          <span className="shrink-0 font-medium text-warning">已隐藏</span>
          <span className="shrink-0 text-muted-foreground tabular-nums">#{post.floor}</span>
          <span className="truncate text-muted-foreground">{author.display_name}</span>
          <span className="ml-auto inline-flex shrink-0 items-center gap-0.5 text-muted-foreground">
            展开 <ChevronDown className="size-4" />
          </span>
        </button>
      </li>
    );
  }

  return (
    <li
      id={`floor-${post.floor}`}
      data-floor={post.floor}
      className={cn(
        // A faint rule above each post, starting under the name like the body does.
        "group/unseen relative scroll-mt-20 px-3 py-5 before:absolute before:top-0 before:right-3 before:left-3 before:h-px before:bg-border/70 first:before:hidden sm:px-4 sm:before:right-4 sm:before:left-[4.25rem]",
        (accepted || framed) && "my-2 rounded-2xl border before:hidden [&+li]:before:hidden",
        framed
          ? "border-dashed border-warning/50"
          : accepted && "border-success/30 bg-success/[0.04]",
      )}
    >
      {framed && (
        <div className="mb-3 flex items-center gap-1 text-meta font-medium text-warning">
          {post.status === "pending" ? (
            <>
              <Clock className="size-4" /> 正在审核，通过后他人可见
            </>
          ) : (
            <>
              <EyeOff className="size-4" /> 已隐藏，仅作者和版主可见
            </>
          )}
          {hidden && (
            <button
              type="button"
              aria-expanded
              onClick={() => setUnfolded(false)}
              className="-my-1 ml-auto inline-flex shrink-0 items-center gap-0.5 rounded-full px-2 py-1 font-normal text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              收起 <ChevronUp className="size-4" />
            </button>
          )}
        </div>
      )}
      {accepted && (
        <div className="mb-3 inline-flex items-center gap-1 text-meta font-medium text-success">
          <CircleCheck className="size-4" /> 已采纳
        </div>
      )}
      {/* On phones the time and the rest go on a line of their own, under the name; on wider
          screens too, at the right, when they don't fit beside it. */}
      <div className="flex flex-wrap items-center gap-x-2 sm:gap-y-1">
        {/* A long name is cut short rather than pushing the badges onto a line of their own. */}
        <div className="flex min-w-0 grow items-center gap-x-2 max-sm:basis-full">
          {/* Avatar and name are one control, so either opens the same card in the same place. */}
          <UserCard
            user={author}
            className="flex max-w-full min-w-0 items-center gap-3 rounded-lg text-left"
          >
            <UserAvatar
              user={author}
              thread={threadId}
              className={cn("size-10 shrink-0 max-sm:size-9", faded)}
              frame
            />
            <span className={cn("truncate text-body font-semibold", faded)}>
              {author.display_name}
            </span>
          </UserCard>
          <div className="flex shrink-0 items-center gap-x-1.5">
            {"user_status" in author && author.user_status && (
              <StatusEmoji status={author.user_status} />
            )}
            <UserBadges user={author} op={op} mine={own} />
          </div>
        </div>
        <span className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs whitespace-nowrap text-muted-foreground max-sm:-mt-1.5 max-sm:basis-full max-sm:pl-12 sm:ml-auto">
          {replyTo && (
            <button
              type="button"
              aria-expanded={parentOpen}
              title={`回复 #${replyTo.floor}，点击查看`}
              onClick={() => {
                if (!target) fetchedParent.load();
                setParentOpen(!parentOpen);
              }}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full py-0.5 pr-2 pl-1 hover:bg-accent hover:text-foreground",
                parentOpen && "bg-accent text-foreground",
              )}
            >
              <Forward className="size-3.5" />
              <UserAvatar
                user={shown(replyTo.author)}
                thread={threadId}
                className="size-5 text-2xs"
              />
              {/* A long group card would crowd out the author's name. */}
              <span className="max-w-24 truncate sm:max-w-40">
                {shown(replyTo.author).display_name}
              </span>
            </button>
          )}
          {post.via === "qq" && <Archived post={post} />}
          {post.via === "agent" && (
            <span
              title="通过本人的 Agent 发布"
              className="inline-flex items-center gap-1 rounded-full bg-secondary px-2 py-0.5 text-2xs"
            >
              <Bot className="size-3" />
              Agent
            </span>
          )}
          {post.edited_at !== null &&
            (post.can.includes("history") ? (
              <button
                type="button"
                aria-label="编辑记录"
                title={`编辑于 ${stamp(post.edited_at, now)}，查看编辑记录`}
                onClick={() => {
                  revisions.load();
                  history.current?.showModal();
                }}
                className="-m-1 rounded p-1 hover:bg-accent hover:text-foreground"
              >
                <Pencil className="size-3.5" />
              </button>
            ) : (
              <span title={`编辑于 ${stamp(post.edited_at, now)}`}>
                <Pencil className="size-3.5" aria-label="已编辑" />
              </span>
            ))}
          {stamp(post.created_at, now)}
          <a
            href={`?floor=${post.floor}`}
            className="-m-1.5 p-1.5 tabular-nums hover:text-foreground"
          >
            #{post.floor}
          </a>
          {unread !== undefined && (
            <span
              title={unread ? "未读" : undefined}
              className={cn(
                "-ml-1 size-2 rounded-full bg-primary transition-opacity duration-1000",
                !unread && "opacity-0",
              )}
            />
          )}
        </span>
      </div>

      {/* Indented under the name on wider screens; full width on phones. */}
      <div className="sm:pl-[3.25rem]">
        {replyTo && parentOpen && (
          <div className="mt-3 rounded-xl border-l-2 border-border bg-secondary/40 px-3 py-1">
            {target ? (
              <PostPreview post={target} jump="up" onJump={onJump} />
            ) : (
              <p className="py-3 text-meta">
                <LoadingNote problem={fetchedParent.problem} />
              </p>
            )}
          </div>
        )}
        <PostBody html={post.html ?? ""} className={cn(PROSE, "mt-2", faded)} />
        {card}

        {/* Relative: the boost input floats from this row when there are no boosts yet. */}
        <div className="relative mt-4 flex flex-wrap items-center gap-x-1 gap-y-2">
          <ReactionSummary sorted={reaction.sorted} postId={post.id} />
          {post.reply_count > 0 && (
            <Button
              variant="ghost"
              size="sm"
              aria-expanded={repliesOpen}
              onClick={() => {
                if (!replies.items) replies.load();
                setRepliesOpen(!repliesOpen);
              }}
              className={cn("text-muted-foreground", repliesOpen && "bg-accent text-foreground")}
            >
              {post.reply_count} 条回复 {repliesOpen ? <ChevronUp /> : <ChevronDown />}
            </Button>
          )}
          {boosts.shown.length === 0 && <div className="text-muted-foreground">{boostButton}</div>}
          {acceptable && !askers && !accepted && (
            <Button variant="ghost" size="sm" className="text-success" onClick={onAccept}>
              <CircleCheck /> 采纳
            </Button>
          )}
          <div className="ml-auto flex items-center text-muted-foreground">
            {!own && (
              <LikeButton
                mine={reaction.mine}
                onChange={(emoji) => {
                  if (!me) {
                    void navigate(loginPath(location));
                    return;
                  }
                  reaction.choose(emoji);
                }}
              />
            )}
            <CopyLinkButton
              path={post.floor === 1 ? `/t/${threadId}` : `/t/${threadId}?floor=${post.floor}`}
              size="icon-sm"
            />
            <Dropdown
              label="更多"
              triggerClassName={buttonVariants({ variant: "ghost", size: "icon-sm" })}
              trigger={<Ellipsis />}
            >
              {(close) => (
                <>
                  {post.can.includes("edit") && (
                    <button
                      type="button"
                      className={menuItem}
                      onClick={() => {
                        close();
                        edit();
                      }}
                    >
                      <Pencil /> 编辑
                    </button>
                  )}
                  {acceptable && (accepted || askers) && (
                    <button
                      type="button"
                      className={menuItem}
                      onClick={() => {
                        close();
                        onAccept();
                      }}
                    >
                      <CircleCheck /> {accepted ? "取消采纳" : "采纳为答案"}
                    </button>
                  )}
                  {post.can.includes("review") && (
                    <ReviewItems status={post.status} close={close} onReview={onReview} />
                  )}
                  {removable && (
                    <button
                      type="button"
                      className={cn(menuItem, "text-destructive [&_svg]:text-destructive")}
                      onClick={() => {
                        close();
                        onDelete();
                      }}
                    >
                      <Trash2 /> {post.floor === 1 ? "删除帖子" : "删除"}
                    </button>
                  )}
                  <button
                    type="button"
                    className={menuItem}
                    onClick={() => {
                      close();
                      setReporting({ postId: post.id, label: ` #${post.floor}` });
                    }}
                  >
                    <Flag /> 举报
                  </button>
                </>
              )}
            </Dropdown>
            {onReply && (
              <Button variant="ghost" size="sm" onClick={onReply}>
                <Reply /> 回复
              </Button>
            )}
          </div>
        </div>

        {/* Boosts, with the rocket at the end; the boost input floats from this row. */}
        {boosts.shown.length > 0 && (
          <ul className="relative mt-2 flex flex-wrap items-center gap-1.5">
            {boosts.shown.map((b) => (
              <BoostChip
                key={"anonymous" in b.user ? `a${b.user.number}` : b.user.id}
                boost={b}
                threadId={threadId}
                removable={post.can.includes("remove_boosts") && !isMine(b.user, me, self.alias)}
                onReport={
                  me && !isMine(b.user, me, self.alias) && b.id !== null
                    ? reportBoost(b.id, b.body)
                    : undefined
                }
              />
            ))}
            {boosts.hidden > 0 && (
              <li>
                <button
                  type="button"
                  disabled={boosts.loadingAll}
                  onClick={boosts.loadAll}
                  aria-label={`还有 ${boosts.hidden} 条短评`}
                  className="h-6 rounded-full px-2 text-meta text-muted-foreground tabular-nums hover:bg-accent hover:text-foreground"
                >
                  +{boosts.hidden}
                </button>
              </li>
            )}
            <li className="text-muted-foreground">{boostButton}</li>
          </ul>
        )}

        {repliesOpen && (
          // A rule down the avatars ties the replies to this floor.
          <ol className="relative mt-3 animate-in fade-in slide-in-from-top-2 duration-300 before:absolute before:top-4 before:bottom-8 before:left-[1.125rem] before:w-0.5 before:rounded-full before:bg-border">
            {replies.items?.map((r) => (
              <li key={r.id}>
                <PostPreview post={r} jump="down" onJump={onJump} />
              </li>
            ))}
            <li className="py-3 pl-12 empty:hidden">
              <LoadMore list={replies} />
            </li>
          </ol>
        )}
      </div>

      {reporting && <ReportDialog target={reporting} onClose={() => setReporting(null)} />}
      {post.edited_at !== null && post.can.includes("history") && (
        <HistoryDialog
          ref={history}
          floor={post.floor}
          revisions={revisions.data}
          problem={revisions.problem}
          now={now}
        />
      )}
    </li>
  );
}

// A floor collected from the group chats says so, and members can flag it as wrongly collected
// with the flag in that label, pressing again to take that back (design §6.5). Phones show no
// tooltip, so a saved flag says what it did.
function Archived({ post }: { post: PostItem }) {
  const me = useMe();
  const { value: flagged, save } = useSavedValue(
    post.my_archive_flag ?? false,
    (on) => {
      const param = { id: String(post.id) };
      const flag = browserApi.posts[":id"]["archive-flag"];
      return answered(on ? flag.$put({ param }) : flag.$delete({ param }));
    },
    (saved) => (saved ? "已反馈收录有误，再次点击可撤回" : "已撤回反馈"),
  );
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full bg-secondary py-0.5 pl-2 text-2xs",
        me ? "pr-1.5" : "pr-2",
      )}
    >
      <MessagesSquare className="size-3" />
      群聊收录
      {me && (
        <button
          type="button"
          aria-label="收录有误"
          aria-pressed={flagged}
          title={
            flagged ? "已反馈收录有误，再次点击可撤回" : "串台、截断或答非所问时，反馈收录有误"
          }
          onClick={() => save(!flagged)}
          className={cn(
            "relative ml-0.5 border-l border-foreground/15 pl-1.5 after:absolute after:-inset-x-1.5 after:-inset-y-2 hover:text-foreground",
            flagged && "text-warning hover:text-warning",
          )}
        >
          <Flag className={cn("size-3", flagged && "fill-current")} />
        </button>
      )}
    </span>
  );
}

// Each version as it was before a change, newest first, in Markdown.
function HistoryDialog({
  ref,
  floor,
  revisions,
  problem,
  now,
}: {
  ref: Ref<HTMLDialogElement>;
  floor: number;
  revisions: InferResponseType<Api["posts"][":id"]["revisions"]["$get"], 200>["items"] | undefined;
  problem: string | null;
  now: number;
}) {
  return (
    <Dialog
      ref={ref}
      className="max-h-[min(40rem,calc(100svh-2rem))] w-[min(36rem,calc(100%-2rem))] overflow-auto p-0"
    >
      <div className="flex items-center border-b px-5 py-3">
        <h2 className="font-semibold">#{floor} 的编辑记录</h2>
        <form method="dialog" className="ml-auto">
          <Button type="submit" variant="ghost" size="icon-sm" aria-label="关闭">
            <X />
          </Button>
        </form>
      </div>
      <ol className="divide-y overflow-y-auto">
        {revisions === undefined && (
          <li className="px-5 py-4 text-meta">
            <LoadingNote problem={problem} />
          </li>
        )}
        {revisions?.map((r) => (
          <li key={r.rev} className="px-5 py-4">
            <div className="flex items-center gap-2 text-meta text-muted-foreground">
              <UserAvatar user={r.editor} className="size-5 text-2xs" />
              {r.editor.display_name} · {stamp(r.created_at, now)} 修改，修改前为：
            </div>
            {r.title !== null && <p className="mt-2 font-medium">标题：{r.title}</p>}
            <pre className="mt-2 font-sans text-body leading-7 whitespace-pre-wrap">{r.body}</pre>
          </li>
        ))}
      </ol>
    </Dialog>
  );
}

// A compact copy of another floor, with a way to jump to where it sits in the thread.
function PostPreview({
  post,
  jump,
  onJump,
}: {
  post: PostItem;
  jump: "up" | "down";
  onJump: (floor: number) => void;
}) {
  const Arrow = jump === "up" ? ArrowUp : ArrowDown;
  const author = useShown()(post.author);
  return (
    <div className="relative flex gap-3 py-3">
      <UserAvatar user={author} thread={post.thread_id} className="size-9 ring-4 ring-background" />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
          <span className="text-sm font-semibold">{author.display_name}</span>
          <UserBadges user={author} />
          <a
            href={`?floor=${post.floor}`}
            onClick={(e) => {
              e.preventDefault();
              onJump(post.floor);
            }}
            className="ml-auto inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
          >
            <Arrow className="size-3.5" /> 跳转到 #{post.floor}
          </a>
        </div>
        {post.deleted || post.members_only ? (
          <p className="mt-1 text-meta text-muted-foreground">
            {post.deleted ? "该楼层已删除" : "仅成员可见"}
          </p>
        ) : (
          <PostBody html={post.html ?? ""} className={cn(PROSE, "mt-1")} />
        )}
      </div>
    </div>
  );
}
