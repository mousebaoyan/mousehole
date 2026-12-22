import type { InferRequestType } from "hono/client";
import type { Api } from "~/api-types";
import { unixNow } from "~/time";

// `my_anonymity` as in the thread's details: how one's replies there go out (design §8.12).
export type ThreadRef = {
  id: number;
  title: string;
  my_anonymity: "named" | "anonymous" | "optional" | null;
};
type ReplyRef = { id: number; floor: number; name: string };
export type Kind = "discussion" | "question" | "poll" | "positioning" | "lottery";

// A poll being set up, as the API takes it (design §8.11); blank options are left out on posting.
// It closes some days after posting or at a time of the author's; neither is never.
export type PollDraft = {
  options: string[];
  multiple: boolean;
  max_choices: number | null;
  anonymous: boolean;
  results: "voted" | "always";
  days: number | null;
  closes_at: number | null;
};

// A lottery being set up (design §8.13); prizes without a name are left out on posting. Like a
// poll's end, it is drawn some days after posting or at a time of the author's.
export type LotteryDraft = {
  prizes: { name: string; winners: number }[];
  entry: "button" | "reply";
  min_level: number;
  days: number | null;
  draws_at: number | null;
};

// A 保研定位 thread being filled in (design §8.14): the background it asks for, by BACKGROUND's
// keys, and the schools to rate, blank ones left out on posting.
export type PositioningDraft = { fields: Record<string, string>; schools: string[] };

// A new thread, a reply to one, or a change to a floor already posted.
export type ComposerTarget =
  | { mode: "thread"; board: string | null }
  | { mode: "reply"; thread: ThreadRef; replyTo: ReplyRef | null }
  | { mode: "edit"; thread: ThreadRef; post: { id: number; floor: number; markdown: string } };

// What is in the editor; the rest only matters for a new thread.
export type Content = {
  text: string;
  title: string;
  board: string;
  kind: Kind;
  poll: PollDraft;
  lottery: LotteryDraft;
  positioning: PositioningDraft;
  tags: string[];
  // Design §8.12: the author, and everyone else replying.
  anonymous: boolean;
  anonymousReplies: boolean;
};

export type Writing = { target: ComposerTarget; content: Content; collapsed: boolean };

export type SaveState = "saving" | "saved" | "failed" | null;

export const EMPTY: Content = {
  text: "",
  title: "",
  board: "",
  kind: "discussion",
  poll: {
    options: ["", ""],
    multiple: false,
    max_choices: null,
    anonymous: false,
    results: "voted",
    days: null,
    closes_at: null,
  },
  lottery: {
    prizes: [{ name: "", winners: 1 }],
    entry: "button",
    min_level: 0,
    days: 3,
    draws_at: null,
  },
  positioning: { fields: {}, schools: [""] },
  tags: [],
  anonymous: false,
  anonymousReplies: false,
};

export function filledOptions(poll: PollDraft) {
  return poll.options.map((o) => o.trim()).filter(Boolean);
}

export function filledPrizes(lottery: LotteryDraft) {
  return lottery.prizes.filter((p) => p.name.trim());
}

// What a 保研定位 thread asks of its author, in the order of the table its body opens with. Every
// one is filled in, "无" where there is nothing to say; the schools go between the last two.
export const BACKGROUND = [
  {
    key: "level",
    label: "本科层次与专业",
    note: "只写层次，地域选填",
    hint: "例如：山东 双非 计算机科学与技术",
  },
  { key: "rank", label: "专业排名", note: "注明综合或绩点排名", hint: "例如：3/120（2.5%）" },
  { key: "english", label: "英语", hint: "例如：六级 520" },
  { key: "awards", label: "竞赛奖项", hint: "如无请填「无」" },
  { key: "research", label: "科研与论文", hint: "如无请填「无」" },
  { key: "notes", label: "补充信息", hint: "如无请填「无」" },
] as const;

export function filledSchools(positioning: PositioningDraft) {
  return positioning.schools.map((s) => s.trim()).filter(Boolean);
}

export function positioningReady(positioning: PositioningDraft) {
  return (
    BACKGROUND.every((f) => positioning.fields[f.key]?.trim()) &&
    filledSchools(positioning).length > 0
  );
}

// What a 保研定位 thread is called unless its author names it.
export function positioningTitle(positioning: PositioningDraft) {
  const schools = filledSchools(positioning);
  return `求定位：${schools[0] ?? ""}${schools.length > 1 ? "等" : ""}`;
}

// A line of a two-column Markdown table; a "|" typed in would end its cell.
function tableRow(label: string, value: string) {
  return `| ${label} | ${value.trim().replaceAll("|", "\\|")} |`;
}

// The body a 保研定位 thread is posted with: its background as a table, then whatever else the
// author wrote.
export function positioningBody(positioning: PositioningDraft, text: string) {
  const rows = BACKGROUND.map((f) => tableRow(f.label, positioning.fields[f.key] ?? ""));
  rows.splice(-1, 0, tableRow("目标院校", filledSchools(positioning).join("、")));
  return [["| 项目 | 内容 |", "| --- | --- |", ...rows].join("\n"), text.trim()]
    .filter(Boolean)
    .join("\n\n");
}

export function lotteryReady(lottery: LotteryDraft) {
  const prizes = filledPrizes(lottery);
  return prizes.length > 0 && prizes.every((p) => p.winners >= 1 && p.winners <= 100);
}

// Unix seconds: some days from now, or the time picked.
export function deadlineOf(days: number | null, at: number | null) {
  return days === null ? at : unixNow() + days * 86_400;
}

type NewThread = InferRequestType<Api["threads"]["$post"]>["json"];

// What each kind adds to a new thread. A 保研定位 thread is a poll the forum sets up (design §8.14).
const KIND_FIELDS: Record<Kind, (content: Content) => Partial<NewThread>> = {
  discussion: () => ({ kind: "discussion" }),
  question: () => ({ kind: "question" }),
  poll: ({ poll }) => ({
    kind: "poll",
    poll: {
      options: filledOptions(poll),
      multiple: poll.multiple,
      max_choices: poll.multiple ? poll.max_choices : null,
      anonymous: poll.anonymous,
      results: poll.results,
      closes_at: deadlineOf(poll.days, poll.closes_at),
    },
  }),
  positioning: ({ positioning, title, text }) => ({
    kind: "poll",
    poll: { preset: "positioning", rows: filledSchools(positioning) },
    title: title.trim() ? title : positioningTitle(positioning),
    content: { markdown: positioningBody(positioning, text) },
  }),
  lottery: ({ lottery }) => ({
    kind: "lottery",
    lottery: {
      prizes: filledPrizes(lottery),
      entry: lottery.entry,
      min_level: lottery.min_level,
      // No time picked yet is refused as one already past.
      draws_at: deadlineOf(lottery.days, lottery.draws_at) ?? 0,
    },
  }),
};

// A new thread as the API takes it.
export function newThread(content: Content): NewThread {
  return {
    board: content.board,
    title: content.title,
    content: { markdown: content.text },
    tags: content.tags,
    anonymous: content.anonymous,
    anonymous_replies: content.anonymousReplies,
    ...KIND_FIELDS[content.kind](content),
  };
}

export const KINDS = [
  { kind: "discussion", label: "讨论" },
  { kind: "question", label: "问答" },
  { kind: "poll", label: "投票" },
  { kind: "positioning", label: "保研定位" },
  { kind: "lottery", label: "抽奖" },
] as const;
