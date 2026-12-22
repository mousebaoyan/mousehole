import type { Viewer } from "../../platform/access.ts";
import { AppError, forbidden } from "../../platform/errors.ts";
import { reaches, STAFF } from "../../platform/site.ts";
import type { Writer } from "../users/service.ts";
import { whyUnmergeable } from "./merge-rules.ts";
import { POST_ACTIONS, THREAD_ACTIONS } from "./types.ts";
import type { PostAction, Status, ThreadAction, ThreadKind } from "./types.ts";

// What someone may do to a thread or a floor (design §6.6, §8.1, §8.4): each rule gives why not, or
// null. The services refuse by them, and the API lists what they leave as `can`, which pages go by.
// What holds an account back everywhere (frozen, muted, a token's scopes) is checked before.

// `staff`: they act as a moderator here, which a moderator's token may not let them.
export type Who = { viewer: Viewer; staff: boolean };

export type ThreadState = { kind: ThreadKind; status: Status; locked: boolean; author_id: number };
type Written = { author_id: number; author: Writer };
type Thread = ThreadState &
  Written & { author_anonymous: boolean; anonymous_replies: boolean; reply_count: number };
type Post = Written & {
  floor: number;
  status: Status;
  accepted: boolean;
  deleted_at: Date | null;
  thread: ThreadState;
};

type Refusal = AppError | null;

function threadLocked() {
  return new AppError(403, "thread_locked", "帖子已锁定");
}

export function pollNotFound() {
  return new AppError(404, "poll_not_found", "这个帖子没有投票");
}

export function lotteryNotFound() {
  return new AppError(404, "lottery_not_found", "这个帖子没有抽奖");
}

function invalid(message: string) {
  return new AppError(400, "invalid_request", message);
}

// The power a level gives over someone else's content, from L3 up: the viewer's level when the
// writer is below it and not a moderator or admin, else 0. Nothing anonymous, whose writer's
// level would show in what is allowed.
export function levelPower(viewer: Viewer, by: Written) {
  if (viewer.level < 3 || "anonymous" in by.author || by.author_id === viewer.id) return 0;
  return reaches(by.author, viewer.level) ? 0 : viewer.level;
}

// Authors change their own content; moderators anyone's. A locked thread is moderators' only.
function changing({ viewer, staff }: Who, authorId: number, locked: boolean): Refusal {
  if (staff) return null;
  if (authorId !== viewer.id) return forbidden("只能修改自己发的内容");
  return locked ? threadLocked() : null;
}

function changingThread(who: Who, thread: ThreadState) {
  return changing(who, thread.author_id, thread.locked);
}

// Replying, accepting an answer and reviewing a reply wait until the thread itself is public.
function waiting(thread: ThreadState): Refusal {
  return thread.status === "visible" ? null : forbidden("帖子待审核或已隐藏，暂不能进行此操作");
}

function joining(thread: ThreadState): Refusal {
  return waiting(thread) ?? (thread.locked ? threadLocked() : null);
}

// L4 edits threads by those below them, locked ones from L5 up.
function editing(who: Who, thread: Thread): Refusal {
  const power = who.staff ? 0 : levelPower(who.viewer, thread);
  if (power < 4) return changingThread(who, thread);
  return thread.locked && power < 5 ? threadLocked() : null;
}

function answering(who: Who, thread: ThreadState): Refusal {
  return (
    changingThread(who, thread) ??
    waiting(thread) ??
    (thread.kind === "question" ? null : invalid("只有问答帖子能采纳答案"))
  );
}

export const threadRules = {
  edit: editing,
  suggest: ({ viewer }: Who, thread: Thread) => {
    if (levelPower(viewer, thread) < 3) {
      return forbidden("L3 起才能建议修改等级比自己低的人的帖子");
    }
    return thread.locked ? threadLocked() : null;
  },
  // A change someone suggested for it.
  decide: changingThread,
  move: (who: Who, thread: Thread) =>
    who.staff || levelPower(who.viewer, thread) >= 4
      ? editing(who, thread)
      : forbidden("只有版主和 L4 能移动帖子，L4 只能移动等级比自己低的人的帖子"),
  lock: (who: Who, thread: Thread) =>
    who.staff || levelPower(who.viewer, thread) >= 5
      ? null
      : forbidden("只有版主和 L5 能锁定帖子，L5 只能锁定等级比自己低的人的帖子"),
  feature: ({ staff }: Who) => (staff ? null : forbidden("只有版主能置顶和加精")),
  review: ({ staff }: Who) => (staff ? null : forbidden("只有版主能审核和隐藏帖子")),
  merge: ({ staff }: Who, thread: Thread) => {
    if (!staff) return forbidden("只有版主能合并帖子");
    const why = whyUnmergeable(thread);
    return why === null ? null : invalid(why);
  },
  delete: (who: Who, thread: Thread) =>
    changingThread(who, thread) ??
    (who.staff || thread.reply_count === 0
      ? null
      : forbidden("帖子已有回复，不能删除；如需删除请联系版主")),
  // Moderators also reply in locked threads, whatever they write through.
  reply: ({ viewer }: Who, thread: ThreadState) =>
    STAFF.includes(viewer.role) ? waiting(thread) : joining(thread),
  accept: answering,
  vote: (_: Who, thread: ThreadState) =>
    thread.kind === "poll" ? joining(thread) : pollNotFound(),
  close_poll: ({ viewer, staff }: Who, thread: ThreadState) => {
    if (thread.kind !== "poll") return pollNotFound();
    return staff || thread.author_id === viewer.id ? null : forbidden("只有楼主和版主能结束投票");
  },
  // The level it asks for, and whether it is still open, are the lottery's own.
  enter_lottery: ({ viewer }: Who, thread: ThreadState) => {
    if (thread.kind !== "lottery") return lotteryNotFound();
    return thread.author_id === viewer.id ? forbidden("不能参与自己发起的抽奖") : joining(thread);
  },
  cancel_lottery: ({ viewer, staff }: Who, thread: ThreadState) => {
    if (thread.kind !== "lottery") return lotteryNotFound();
    return staff || thread.author_id === viewer.id ? null : forbidden("只有楼主和版主能取消抽奖");
  },
} satisfies Record<ThreadAction, (who: Who, thread: Thread) => Refusal>;

export const postRules = {
  // L5 edits the floors of those below them.
  edit: (who: Who, post: Post) =>
    levelPower(who.viewer, post) >= 5 ? null : changing(who, post.author_id, post.thread.locked),
  delete: (who: Who, post: Post) =>
    post.floor === 1
      ? invalid("主楼不能单独删除，可以删除整个帖子")
      : changing(who, post.author_id, post.thread.locked),
  history: ({ viewer, staff }: Who, post: Post) =>
    staff || post.author_id === viewer.id ? null : forbidden("只有作者和版主能看编辑记录"),
  // Taking one back works on a floor hidden since.
  accept: (who: Who, post: Post) =>
    answering(who, post.thread) ??
    (post.floor > 1 && (post.accepted || post.status === "visible")
      ? null
      : invalid("只能采纳此帖子中公开的回复")),
  review: ({ staff }: Who, post: Post) => {
    if (!staff) return forbidden("只有版主能审核和隐藏回复");
    return post.floor === 1
      ? invalid("主楼的状态随帖子变化，请修改帖子的状态")
      : waiting(post.thread);
  },
  remove_boosts: ({ staff }: Who) => (staff ? null : forbidden("只有版主能移除别人的短评")),
} satisfies Record<PostAction, (who: Who, post: Post) => Refusal>;

export function assertAllowed(refusal: Refusal) {
  if (refusal) throw refusal;
}

// Guests may do nothing until they log in.
export function threadCan(who: Who | null, thread: Thread) {
  return who ? THREAD_ACTIONS.filter((action) => threadRules[action](who, thread) === null) : [];
}

export function postCan(who: Who | null, post: Post) {
  if (!who || post.deleted_at !== null) return [];
  return POST_ACTIONS.filter((action) => postRules[action](who, post) === null);
}
