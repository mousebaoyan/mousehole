import {
  type ComponentProps,
  createContext,
  type ReactNode,
  use,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useLocation, useNavigate } from "react-router";
import { browserApi } from "~/browser-api";
import {
  type ComposerTarget,
  type Content,
  EMPTY,
  KINDS,
  type SaveState,
  type ThreadRef,
  type Writing,
} from "~/components/composer-content";
import { ComposerPanel } from "~/components/composer-panel";
import { PenSquare } from "~/components/icons";
import { Button } from "~/components/ui/button";
import { chooseDialog, confirmDialog } from "~/components/ui/dialog";
import { useMe } from "~/forum";
import { useHydrated } from "~/hydrated";
import { useLeaveGuard } from "~/leave-guard";

// The drafts on the server as the forum layout lists them.
type DraftList = { thread: ThreadRef | null }[];

// `new`, or the thread a reply is for. Edits keep no draft: the floor itself still has the text.
function draftKey(target: ComposerTarget) {
  if (target.mode === "edit") return null;
  return target.mode === "thread" ? "new" : String(target.thread.id);
}

function writingKey(target: ComposerTarget) {
  return target.mode === "edit" ? `edit ${target.post.id}` : draftKey(target);
}

// An edit not saved yet, which is lost once something else takes its place.
function unsavedEdit({ target, content }: Writing) {
  return target.mode === "edit" && content.text !== target.post.markdown;
}

// The pages without the composer, and signing out, after which nothing can be saved.
function outsideForum(_from: string, to: string) {
  return /^\/(admin|login|logout)\b/.test(to);
}

async function mayDrop(writing: Writing) {
  return !unsavedEdit(writing) || confirmDialog("正在编辑的楼层有未保存的修改，要放弃吗？", "放弃");
}

function isEmpty(content: Content) {
  const { fields, schools } = content.positioning;
  return (
    !content.text.trim() &&
    !content.title.trim() &&
    (content.kind !== "positioning" ||
      (Object.values(fields).every((v) => !v.trim()) && schools.every((s) => !s.trim())))
  );
}

function draftBody({ target, content }: Writing) {
  if (target.mode === "thread") {
    const { text, title, board, kind, poll, lottery, positioning, tags } = content;
    return {
      body: text,
      title,
      board: board || null,
      kind,
      poll: kind === "poll" ? poll : null,
      lottery: kind === "lottery" ? lottery : null,
      positioning: kind === "positioning" ? positioning : null,
      tags,
      author_anonymous: content.anonymous,
      anonymous_replies: content.anonymousReplies,
    };
  }
  return {
    body: content.text,
    reply_to_id: target.mode === "reply" ? (target.replyTo?.id ?? null) : null,
    // For a reply, whether it goes out anonymously.
    author_anonymous: content.anonymous,
  };
}

const SAVE_AFTER_MS = 2000;

const ComposerContext = createContext<{
  open: (target: ComposerTarget, collapsed?: boolean) => void;
  // For what has to be fetched first: what this returns opens it, unless something else was asked
  // for meanwhile.
  openLater: () => (target: ComposerTarget) => void;
  drafts: Map<string, ThreadRef | null>;
}>({ open: () => {}, openLater: () => () => {}, drafts: new Map() });

export function useComposer() {
  return use(ComposerContext);
}

// The reader's drafts by key, with the thread each reply is for.
export function useDrafts() {
  return use(ComposerContext).drafts;
}

// "发帖", or "继续草稿" while a new thread is among the drafts. The board is where the reader is.
export function NewThreadButton({
  board,
  ...props
}: { board: string | null } & Omit<ComponentProps<typeof Button>, "onClick" | "children">) {
  const { open, drafts } = use(ComposerContext);
  return (
    <Button {...props} onClick={() => open({ mode: "thread", board })}>
      <PenSquare /> {drafts.has("new") ? "继续草稿" : "发帖"}
    </Button>
  );
}

function keyed(list: DraftList) {
  return new Map(list.map((d) => [d.thread === null ? "new" : String(d.thread.id), d.thread]));
}

// Lives in the forum layout, so what is being written stays docked while the reader moves to
// other pages, and is gone only when posted or closed. Drafts go to the server two seconds after
// typing stops, and what is left unsaved goes out as the page closes (design §8.2).
export function ComposerProvider({
  drafts: listed,
  children,
}: {
  drafts: DraftList;
  children: ReactNode;
}) {
  const [writing, setWriting] = useState<Writing | null>(null);
  // How many were opened so far: what one closed still has under way is not for the next.
  const [nth, setNth] = useState(0);
  const latest = useRef({ writing, nth });
  useLayoutEffect(() => {
    latest.current = { writing, nth };
  }, [writing, nth]);
  const asked = useRef(0);
  const [saveState, setSaveState] = useState<SaveState>(null);
  // The layout lists the drafts again after each submission; saves in between add and remove.
  const [drafts, setDrafts] = useState(() => ({ listed, keys: keyed(listed) }));
  if (drafts.listed !== listed) setDrafts({ listed, keys: keyed(listed) });
  const textarea = useRef<HTMLTextAreaElement>(null);
  // What is waiting to be saved, and what each draft was when last saved.
  const pending = useRef<{ key: string; writing: Writing } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const saved = useRef(new Map<string, string>());
  // The key of a draft being fetched into the composer.
  const [restoring, setRestoring] = useState<string | null>(null);
  const me = useMe();
  const navigate = useNavigate();
  const { pathname } = useLocation();

  function setKey(key: string, thread: ThreadRef | null, present: boolean) {
    setDrafts((d) => {
      const keys = new Map(d.keys);
      if (present) keys.set(key, thread);
      else keys.delete(key);
      return { ...d, keys };
    });
  }

  // Sends what is waiting, unless it is what was saved last; an emptied draft is deleted.
  // `keepalive` lets the request go out while the page is closing.
  function flush(keepalive = false) {
    clearTimeout(timer.current);
    const next = pending.current;
    pending.current = null;
    if (!next) return;
    const { key, writing: w } = next;
    const json = JSON.stringify(draftBody(w));
    if (saved.current.get(key) === json) return;
    const thread = w.target.mode === "reply" ? w.target.thread : null;
    const param = { key };
    const options = { init: { keepalive } };
    if (isEmpty(w.content)) {
      saved.current.delete(key);
      setKey(key, thread, false);
      void browserApi.me.drafts[":key"].$delete({ param }, options);
      return;
    }
    setSaveState("saving");
    void (async () => {
      const res = await browserApi.me.drafts[":key"].$put({ param, json: draftBody(w) }, options);
      if (res.ok) {
        saved.current.set(key, json);
        setKey(key, thread, true);
      }
      setSaveState(res.ok ? "saved" : "failed");
    })();
  }

  function change(next: Writing) {
    setWriting(next);
    const key = draftKey(next.target);
    if (key === null) return;
    pending.current = { key, writing: next };
    clearTimeout(timer.current);
    timer.current = setTimeout(flush, SAVE_AFTER_MS);
  }

  // For an image uploaded to the nth writing, which may have changed or been closed since.
  function replace(of: number, part: string, by: string) {
    const now = latest.current;
    if (!now.writing || now.nth !== of) return;
    const { content } = now.writing;
    const text = content.text.replace(part, () => by);
    change({ ...now.writing, content: { ...content, text } });
  }

  useLeaveGuard(writing !== null && unsavedEdit(writing), outsideForum);
  useEffect(() => {
    const leaving = () => flush(true);
    addEventListener("pagehide", leaving);
    return () => removeEventListener("pagehide", leaving);
  });

  function focus() {
    requestAnimationFrame(() => textarea.current?.focus());
  }

  function openLater() {
    asked.current += 1;
    const ask = asked.current;
    return (target: ComposerTarget) => {
      if (asked.current === ask) void open(target);
    };
  }

  async function open(target: ComposerTarget, collapsed = false) {
    if (!me) {
      void navigate("/login");
      return;
    }
    asked.current += 1;
    const now = latest.current.writing;
    if (now && writingKey(now.target) === writingKey(target)) {
      // Replying to another floor of the thread changes whom the same draft answers.
      change({ ...now, target, collapsed });
      if (!collapsed) focus();
      return;
    }
    if (now && !(await mayDrop(now))) return;
    flush();
    const content =
      target.mode === "edit"
        ? { ...EMPTY, text: target.post.markdown }
        : {
            ...EMPTY,
            board: target.mode === "thread" ? (target.board ?? "") : "",
            // Where each reply chooses, it is anonymous unless unticked, as is safer.
            anonymous: target.mode === "reply" && target.thread.my_anonymity === "optional",
          };
    show({ target, content, collapsed });
    if (!collapsed) focus();
  }

  function show(opened: Writing) {
    setSaveState(null);
    setWriting(opened);
    setNth((n) => n + 1);
    const key = draftKey(opened.target);
    if (key !== null && drafts.keys.has(key)) setRestoring(key);
  }

  // Fills the composer just opened with its saved draft, unless typing has begun meanwhile.
  useEffect(() => {
    if (restoring === null) return;
    const key = restoring;
    void (async () => {
      const res = await browserApi.me.drafts[":key"].$get({ param: { key } });
      setRestoring(null);
      if (!res.ok) return;
      const draft = await res.json();
      const content: Content = {
        text: draft.body,
        title: draft.title,
        board: draft.board ?? "",
        kind: KINDS.find((k) => k.kind === draft.kind)?.kind ?? "discussion",
        poll: draft.poll ?? EMPTY.poll,
        lottery: draft.lottery ?? EMPTY.lottery,
        positioning: draft.positioning ?? EMPTY.positioning,
        tags: draft.tags,
        anonymous: draft.author_anonymous,
        anonymousReplies: draft.anonymous_replies,
      };
      // As the server has it, so opening it again sends nothing.
      const stored: ComposerTarget =
        key === "new"
          ? { mode: "thread", board: null }
          : {
              mode: "reply",
              thread: { id: Number(key), title: "", my_anonymity: null },
              replyTo: draft.reply_to,
            };
      saved.current.set(
        key,
        JSON.stringify(draftBody({ target: stored, content, collapsed: false })),
      );
      setWriting((w) => {
        if (!w || draftKey(w.target) !== key || !isEmpty(w.content)) return w;
        const target =
          w.target.mode === "reply" && w.target.replyTo === null
            ? { ...w.target, replyTo: draft.reply_to }
            : w.target;
        return { ...w, target, content: { ...content, board: content.board || w.content.board } };
      });
    })();
  }, [restoring, saved]);

  // Arriving at a thread with a reply among the drafts, the composer waits at the bottom, folded;
  // in the browser only, so the page still hydrates as the server rendered it.
  const threadId = /^\/t\/(\d+)/.exec(pathname)?.[1];
  const [arrivedAt, setArrivedAt] = useState<string>();
  const hydrated = useHydrated();
  if (hydrated && threadId !== arrivedAt) {
    setArrivedAt(threadId);
    const thread = threadId === undefined ? undefined : drafts.keys.get(threadId);
    if (writing === null && thread) {
      show({ target: { mode: "reply", thread, replyTo: null }, content: EMPTY, collapsed: true });
    }
  }

  async function close() {
    if (!writing) return;
    if (!(await mayDrop(writing))) return;
    if (writing.target.mode !== "edit" && !isEmpty(writing.content)) {
      const choice = await chooseDialog("内容尚未发布，要保存为草稿吗？", [
        { value: "", label: "继续编辑", variant: "ghost" },
        { value: "discard", label: "放弃", variant: "destructive" },
        { value: "save", label: "保存草稿", variant: "default" },
      ]);
      if (choice === null) return;
      if (choice === "discard") change({ ...writing, content: EMPTY });
    }
    flush();
    setWriting(null);
  }

  // The server ends the draft along with posting it.
  function posted(to: string) {
    if (!writing) return;
    clearTimeout(timer.current);
    pending.current = null;
    const key = draftKey(writing.target);
    if (key !== null) {
      saved.current.delete(key);
      setKey(key, null, false);
    }
    setWriting(null);
    void navigate(to);
  }

  return (
    <ComposerContext value={{ open, openLater, drafts: drafts.keys }}>
      {children}
      {writing && (
        <ComposerPanel
          // Whether it starts full-screen, and what is still on its way, go with this writing.
          key={nth}
          writing={writing}
          saveState={draftKey(writing.target) === null ? null : saveState}
          textarea={textarea}
          onChange={(content) => change({ ...writing, content })}
          onReplace={(part, by) => replace(nth, part, by)}
          onCollapse={(collapsed) => {
            setWriting({ ...writing, collapsed });
            if (!collapsed) focus();
          }}
          onClose={close}
          onPosted={posted}
        />
      )}
    </ComposerContext>
  );
}
