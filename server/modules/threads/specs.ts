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
      results: "voted" | "always";
      // Unix seconds; null for never.
      closes_at: number | null;
    }
  // 保研定位 (design §8.14): the poster names the schools, the forum sets the rest.
  | { preset: "positioning"; rows: string[] };

export type Prize = { name: string; winners: number };

export type LotterySpec = {
  prizes: Prize[];
  entry: "button" | "reply";
  min_level: number;
  // Unix seconds.
  draws_at: number;
};
