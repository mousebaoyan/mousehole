import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { cn } from "~/cn";
import { Check, Flag, Rocket, Trash2, X } from "~/components/icons";
import type { PostItem, Writer } from "~/api-types";
import { Dropdown, menuItem, useDismiss } from "~/components/disclosure";
import { EmojiButton, insertEmoji } from "~/components/emoji-button";
import { Button } from "~/components/ui/button";
import { UserAvatar } from "~/components/user-avatar";
import { isMine, useShown } from "~/components/writer";
import { useMe } from "~/forum";
import { browserApi } from "~/browser-api";
import { answered, useLoaded, useSavedValue, useSending } from "~/requests";
import { confirmDialog } from "~/components/ui/dialog";
import { toast } from "~/components/ui/toast";
import { loginPath } from "~/login";

const BOOST_MAX = 16;

// Counts what people see as characters, so an emoji is one.
const graphemes = new Intl.Segmenter("zh", { granularity: "grapheme" });

// The reader's own boost has no id here when it was just left; it is changed through the
// rocket, never by id.
type Shown = {
  id: number | null;
  user: Writer | { id: number; display_name: string; avatar_url: string | null };
  body: string;
};

// How the reader writes in a thread: their number there, and whether they write anonymously.
export type Self = { alias: number | null; anonymous: boolean };

// The floor's boosts as loaded, or all of them once asked for, with the reader's own as it
// stands: in its place when changed, last when new.
export function useBoosts(post: PostItem, self: Self) {
  const me = useMe();
  const param = { id: String(post.id) };
  const all = useLoaded(async () => {
    const res = await answered(browserApi.posts[":id"].boosts.$get({ param }));
    return (await res.json()).items;
  }, toast);
  const { value: mine, save } = useSavedValue(post.my_boost, (body) => {
    const { boost } = browserApi.posts[":id"];
    return body === null
      ? answered(boost.$delete({ param }))
      : answered(boost.$put({ param, json: { body } }));
  });
  const loaded: Shown[] = all.data ?? post.boosts;
  let shown = loaded;
  if (me) {
    const own = loaded.findIndex((b) => isMine(b.user, me, self.alias));
    if (own >= 0) {
      shown = loaded.flatMap((b, i) =>
        i !== own ? [b] : mine === null ? [] : [{ ...b, body: mine }],
      );
    } else if (mine !== null && (post.my_boost === null || all.data)) {
      // Otherwise it is among the ones not loaded yet.
      const user = self.anonymous
        ? {
            anonymous: true as const,
            number: self.alias ?? 0,
            display_name: self.alias === null ? "匿名" : `匿名鼠 ${self.alias}`,
          }
        : me;
      shown = [...loaded, { id: null, user, body: mine }];
    }
  }
  const count = post.boost_count + (mine === null ? 0 : 1) - (post.my_boost === null ? 0 : 1);

  return {
    shown,
    hidden: count - shown.length,
    mine,
    save,
    loadingAll: all.loading,
    loadAll: all.load,
  };
}

const chip =
  "inline-flex items-center gap-1.5 rounded-full bg-secondary py-0.5 pr-2.5 pl-0.5 text-meta";

// One boost. Other people's have a menu: members can report one, moderators remove it.
export function BoostChip({
  boost,
  threadId,
  removable,
  onReport,
}: {
  boost: Shown;
  threadId: number;
  removable: boolean;
  // Missing for one's own boosts and for guests.
  onReport?: () => void;
}) {
  const [removed, setRemoved] = useState(false);
  const removing = useSending(toast);
  const user = useShown()(boost.user);
  if (removing.busy || removed) return null;

  const content = (
    <>
      <UserAvatar user={user} thread={threadId} className="size-5 text-2xs" />
      {boost.body}
    </>
  );
  const id = boost.id;
  if (id === null || (!removable && !onReport)) {
    return (
      <li title={user.display_name} className={chip}>
        {content}
      </li>
    );
  }
  return (
    <li title={user.display_name}>
      <Dropdown
        label={`${user.display_name} 的短评：${boost.body}`}
        align="start"
        triggerClassName={cn(chip, "hover:bg-accent")}
        trigger={content}
      >
        {(close) => (
          <>
            {onReport && (
              <button
                type="button"
                className={menuItem}
                onClick={() => {
                  close();
                  onReport();
                }}
              >
                <Flag /> 举报短评
              </button>
            )}
            {removable && (
              <button
                type="button"
                className={cn(menuItem, "text-destructive [&_svg]:text-destructive")}
                onClick={async () => {
                  close();
                  if (!(await confirmDialog("删除这条短评？", "删除"))) return;
                  const param = { id: String(id) };
                  void removing.send(
                    () => answered(browserApi.boosts[":id"].$delete({ param, json: {} })),
                    () => setRemoved(true),
                  );
                }}
              >
                <Trash2 /> 删除短评
              </button>
            )}
          </>
        )}
      </Dropdown>
    </li>
  );
}

// Floats over the content below instead of pushing it down, like linux.do's. It is placed
// against the row it is in rather than the button, so it fits on narrow screens. The reader's
// boost, if any, is changed or deleted here.
export function BoostButton({
  mine,
  onSave,
}: {
  mine: string | null;
  onSave: (body: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const root = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const me = useMe();
  const navigate = useNavigate();
  useDismiss(open, () => setOpen(false), root);
  const body = text.trim();
  // Counted only while it's being written: every floor has this button.
  const length = open ? [...graphemes.segment(body)].length : 0;

  useEffect(() => {
    if (open) input.current?.focus();
  }, [open]);

  return (
    <div ref={root}>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={mine === null ? "短评" : "修改短评"}
        title={mine === null ? "短评" : "修改短评"}
        aria-expanded={open}
        onClick={() => {
          if (!me) {
            void navigate(loginPath(location));
            return;
          }
          setText(mine ?? "");
          setOpen(!open);
        }}
      >
        <Rocket />
      </Button>
      {open && (
        <form
          className="absolute top-full left-0 z-30 mt-2 flex w-[min(24rem,100%)] items-center gap-1 rounded-full border bg-popover py-1 pr-1 pl-1.5 shadow-lg animate-in fade-in zoom-in-95"
          onSubmit={(e) => {
            e.preventDefault();
            if (body !== mine) onSave(body);
            setOpen(false);
          }}
        >
          {me && <UserAvatar user={me} className="size-7" />}
          <input
            ref={input}
            value={text}
            onChange={(e) => setText(e.target.value)}
            aria-label="短评"
            placeholder="短评…"
            className="min-w-0 flex-1 bg-transparent px-1.5 text-sm outline-none placeholder:text-muted-foreground"
          />
          {length > BOOST_MAX - 4 && (
            <span
              className={cn(
                "text-xs tabular-nums",
                length > BOOST_MAX ? "text-destructive" : "text-muted-foreground",
              )}
            >
              {length}/{BOOST_MAX}
            </span>
          )}
          <EmojiButton onSelect={(emoji) => insertEmoji(input, emoji, setText)} />
          {mine !== null && (
            <Button
              variant="ghost"
              size="icon-sm"
              className="rounded-full"
              aria-label="删除短评"
              title="删除短评"
              onClick={() => {
                onSave(null);
                setOpen(false);
              }}
            >
              <Trash2 />
            </Button>
          )}
          <Button
            type="submit"
            size="icon-sm"
            className="rounded-full"
            aria-label="发送"
            disabled={length === 0 || length > BOOST_MAX}
          >
            <Check />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            className="rounded-full"
            aria-label="取消"
            onClick={() => setOpen(false)}
          >
            <X />
          </Button>
        </form>
      )}
    </div>
  );
}
