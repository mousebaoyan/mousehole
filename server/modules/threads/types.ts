// What a thread is. Pages use this file too.
export const THREAD_KINDS = ["discussion", "question", "poll", "lottery"] as const;
export type ThreadKind = (typeof THREAD_KINDS)[number];

// Polls and lotteries take a level (design §6.6); 保研定位 is for everyone.
export const KIND_LEVEL = 2;

// Whether a thread or floor shows: to everyone, or to its author and moderators only while it waits
// for review or is hidden (design §8.4).
export const STATUSES = ["visible", "pending", "hidden"] as const;
export type Status = (typeof STATUSES)[number];

// The way content came: from the site, a bot, the groups, or a member's Agent.
export const VIAS = ["web", "bot", "qq", "agent"] as const;

// How closely someone follows a thread (design §8.6).
export const NOTIFY_LEVELS = ["watching", "normal", "muted"] as const;
export type NotifyLevel = (typeof NOTIFY_LEVELS)[number];

// When a poll's results show: to those who voted and once it closes, or always.
export const POLL_RESULTS = ["voted", "always"] as const;
// How one enters a lottery: by a button, or by replying.
export const LOTTERY_ENTRIES = ["button", "reply"] as const;

// What a poll or a lottery is set up with, for the thread it goes under and the draft before it.

export type PollSpec =
  | {
      preset?: undefined;
      options: string[];
      // Rows each rated with the options, one choice a row; null for a plain poll.
      rows: string[] | null;
      multiple: boolean;
      // For a multiple choice, at most this many; null for any.
      max_choices: number | null;
      anonymous: boolean;
      results: (typeof POLL_RESULTS)[number];
      // Unix seconds; null for never.
      closes_at: number | null;
    }
  // 保研定位 (design §8.14): the poster names the schools, the forum sets the rest.
  | { preset: "positioning"; rows: string[] };

export type Prize = { name: string; winners: number };

export type LotterySpec = {
  prizes: Prize[];
  entry: (typeof LOTTERY_ENTRIES)[number];
  min_level: number;
  // Unix seconds.
  draws_at: number;
};
