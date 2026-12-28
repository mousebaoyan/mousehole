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
import { flushSync } from "react-dom";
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
import { type Draft, draftSaver } from "~/components/draft-saver";
import { PenSquare } from "~/components/icons";
import { Button } from "~/components/ui/button";
import { hasUploads, withoutUploads } from "~/components/markdown-editor";
import { chooseDialog, confirmDialog } from "~/components/ui/dialog";
import { toast } from "~/components/ui/toast";
import { useMe } from "~/forum";
import { useHydrated } from "~/hydrated";
import { LeavingContext, outsideForum, useCloseGuard, useLeaveGuard } from "~/leave-guard";
import { loginPath } from "~/login";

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

// A draft saved now would be without the images on their way.
function uploading({ target, content }: Writing) {
  return target.mode !== "edit" && hasUploads(content.text);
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

// What goes to the server of what is written; an emptied draft is deleted. Null for an edit.
function draftOf(writing: Writing) {
  const { target, content } = writing;
  const key = draftKey(target);
  if (key === null) return null;
  const thread = target.mode === "reply" ? target.thread : null;
  return { key, thread, body: isEmpty(content) ? null : draftBody(writing) };
}

const ComposerContext = createContext<{
  open: (target: ComposerTarget, collapsed?: boolean) => void;
  // For what has to be fetched first: what this returns opens it, unless something else was asked
  // for meanwhile.
  openLater: () => (target: ComposerTarget) => void;
  // Saves and closes what replies to one of these threads, whose drafts the server is about to
  // change; whether it could be saved.
  shelve: (threadIds: number[]) => Promise<boolean>;
  drafts: Map<string, ThreadRef | null>;
}>({
  open: () => {},
  openLater: () => () => {},
  shelve: () => Promise.resolve(true),
  drafts: new Map(),
});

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

// The drafts once this one is on the server, or gone from it.
function relisted({ key, thread, body }: Draft) {
  return (drafts: { listed: DraftList; keys: Map<string, ThreadRef | null> }) => {
    const keys = new Map(drafts.keys);
    if (body) keys.set(key, thread);
    else keys.delete(key);
    return { ...drafts, keys };
  };
}

// Lives in the forum layout, so what is being written stays docked while the reader moves to
// other pages, and is gone only when posted or closed. Drafts go to the server two seconds after
// typing stops, and what is left unsaved goes out as the page closes (design §8.2). Something else
// only takes the place of what is written once that is saved.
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
  // The draft being fetched into the composer, and why it couldn't be.
  const [restoring, setRestoring] = useState<{ key: string; problem: string | null } | null>(null);
  // While it is posted, or saved to be closed or left, what is written stays as it is.
  const [busy, setBusy] = useState(false);
  const held = use(LeavingContext) || busy;
  const me = useMe();
  const navigate = useNavigate();
  const { pathname } = useLocation();

  const [saver] = useState(() => draftSaver(setSaveState, (draft) => setDrafts(relisted(draft))));

  function change(next: Writing) {
    setWriting(next);
    const draft = draftOf(next);
    if (draft) saver.save(draft);
  }

  // For an image uploaded to the nth writing, which may have changed or been closed since.
  function replace(of: number, part: string, by: string) {
    const now = latest.current;
    if (!now.writing || now.nth !== of) return;
    const { content } = now.writing;
    const text = content.text.replace(part, () => by);
    change({ ...now.writing, content: { ...content, text } });
  }

  // An edit is only saved by submitting it, a draft by itself.
  const unsavable = writing !== null && (unsavedEdit(writing) || uploading(writing));
  useLeaveGuard(writing !== null, outsideForum, async () => !unsavable && saver.flush());
  useCloseGuard(unsavable || (writing !== null && saveState === "failed"));
  useEffect(() => {
    addEventListener("pagehide", saver.leave);
    return () => {
      removeEventListener("pagehide", saver.leave);
      void saver.flush();
    };
  }, [saver]);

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
      void navigate(loginPath(location));
      return;
    }
    if (held) return;
    asked.current += 1;
    const now = latest.current.writing;
    if (now && writingKey(now.target) === writingKey(target)) {
      // Replying to another floor of the thread changes whom the same draft answers; one still
      // being fetched is not replaced by the empty text here.
      const next = { ...now, target, collapsed };
      if (restoring) setWriting(next);
      else change(next);
      if (!collapsed) focus();
      return;
    }
    if (now && !((await mayDrop(now)) && (await savedAll()))) return;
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

  async function shelve(threadIds: number[]) {
    const target = latest.current.writing?.target;
    if (target?.mode !== "reply" || !threadIds.includes(target.thread.id)) return true;
    if (!(await savedAll())) return false;
    setRestoring(null);
    setWriting(null);
    return true;
  }

  // Nothing else is opened, and nothing closed, over what couldn't be saved.
  async function savedAll() {
    const now = latest.current.writing;
    if (now && uploading(now)) {
      toast("图片上传中，请稍后重试");
      return false;
    }
    setBusy(true);
    const saved = await saver.flush();
    setBusy(false);
    if (!saved) toast("草稿保存失败，请稍后重试");
    return saved;
  }

  function show(opened: Writing) {
    setSaveState(null);
    setWriting(opened);
    setNth((n) => n + 1);
    const key = draftKey(opened.target);
    setRestoring(key !== null && drafts.keys.has(key) ? { key, problem: null } : null);
  }

  // Fills the composer just opened with its saved draft; nothing is written in it before that.
  useEffect(() => {
    if (restoring === null || restoring.problem !== null) return undefined;
    const { key } = restoring;
    const closed = new AbortController();
    void (async () => {
      const res = await browserApi.me.drafts[":key"].$get(
        { param: { key } },
        { init: { signal: closed.signal } },
      );
      const problem = res.ok || res.status === 404 ? null : (await res.json()).error.message;
      const draft = res.ok ? await res.json() : null;
      const now = latest.current.writing;
      if (closed.signal.aborted || !now) return;
      // At once, so that the text can take the focus.
      flushSync(() => setRestoring(problem === null ? null : { key, problem }));
      if (problem !== null) return;
      if (!now.collapsed) textarea.current?.focus();
      // Posted or deleted elsewhere.
      if (draft === null) {
        setDrafts(relisted({ key, thread: null, body: null }));
        return;
      }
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
      const { target, collapsed } = now;
      const answering = (replyTo: typeof draft.reply_to): ComposerTarget =>
        target.mode === "reply" ? { ...target, replyTo } : target;
      // As the server has it, so opening it again sends nothing.
      saver.read(key, draftBody({ target: answering(draft.reply_to), content, collapsed }));
      const filled = {
        target: answering((target.mode === "reply" && target.replyTo) || draft.reply_to),
        content: {
          ...content,
          text: withoutUploads(content.text),
          board: content.board || now.content.board,
        },
        collapsed,
      };
      setWriting(filled);
      // Whom it answers may have changed.
      saver.save({
        key,
        thread: target.mode === "reply" ? target.thread : null,
        body: draftBody(filled),
      });
    })();
    return () => closed.abort();
  }, [restoring, saver, latest, textarea]);

  // Arriving at a thread with a reply among the drafts, as listed by then, the composer waits at
  // the bottom, folded; in the browser only, so the page still hydrates as the server rendered it.
  // Its merge page is not the thread yet: what became of the draft shows on leaving that.
  const threadId = /^\/t\/(\d+)(?!\d|\/merge\/?$)/.exec(pathname)?.[1];
  const [arrivedAt, setArrivedAt] = useState<string>();
  const hydrated = useHydrated();
  if (hydrated && threadId !== arrivedAt && drafts.listed === listed) {
    setArrivedAt(threadId);
    const thread = threadId === undefined ? undefined : drafts.keys.get(threadId);
    if (writing === null && thread) {
      show({ target: { mode: "reply", thread, replyTo: null }, content: EMPTY, collapsed: true });
    }
  }

  async function close() {
    if (!writing || held) return;
    if (!(await mayDrop(writing))) return;
    const draft = draftOf(writing);
    if (draft?.body) {
      const choice = await chooseDialog("内容尚未发布，要保存为草稿吗？", [
        { value: "", label: "继续编辑", variant: "ghost" },
        { value: "discard", label: "放弃", variant: "destructive" },
        { value: "save", label: "保存草稿", variant: "default" },
      ]);
      if (choice === null) return;
      if (choice === "save" && !(await savedAll())) return;
      if (choice === "discard") {
        setBusy(true);
        const gone = await saver.remove(draft.key);
        setBusy(false);
        if (!gone && drafts.keys.has(draft.key)) toast("草稿未能删除，请稍后在草稿页删除");
      }
    } else if (draft && !restoring && !(await savedAll())) return;
    setRestoring(null);
    setWriting(null);
  }

  // The server ends the draft along with posting it.
  async function post(target: ComposerTarget, request: () => Promise<string>) {
    const key = draftKey(target);
    if (key === null) return request();
    setBusy(true);
    try {
      const to = await saver.post(key, request);
      setDrafts(relisted({ key, thread: null, body: null }));
      return to;
    } finally {
      setBusy(false);
    }
  }

  return (
    <ComposerContext value={{ open, openLater, shelve, drafts: drafts.keys }}>
      {children}
      {writing && (
        <ComposerPanel
          // Whether it starts full-screen, and what is still on its way, go with this writing.
          key={nth}
          writing={writing}
          saveState={draftKey(writing.target) === null ? null : saveState}
          held={held}
          restoring={restoring}
          onRestore={() => restoring && setRestoring({ ...restoring, problem: null })}
          textarea={textarea}
          onChange={(content) => change({ ...writing, content })}
          onReplace={(part, by) => replace(nth, part, by)}
          onCollapse={(collapsed) => {
            setWriting({ ...writing, collapsed });
            if (!collapsed) focus();
          }}
          onClose={close}
          post={(request) => post(writing.target, request)}
          onPosted={(to) => {
            setWriting(null);
            void navigate(to);
          }}
        />
      )}
    </ComposerContext>
  );
}
