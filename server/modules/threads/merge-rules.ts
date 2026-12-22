import type { Status, ThreadKind } from "./types.ts";

// Which threads may be merged (design §8.20), without the database, so the merge page can say so
// before anything is chosen. Polls and lotteries keep what is theirs on the thread; two
// threads' anonymous numbers would clash.

export function whyUnmergeable(thread: {
  kind: ThreadKind;
  status: Status;
  author_anonymous: boolean;
  anonymous_replies: boolean;
}) {
  if (thread.kind === "poll" || thread.kind === "lottery") return "投票和抽奖帖不能合并";
  if (thread.author_anonymous || thread.anonymous_replies) return "打开了匿名的帖子不能合并";
  if (thread.status !== "visible") return "待审核和已隐藏的帖子不能合并";
  return null;
}
