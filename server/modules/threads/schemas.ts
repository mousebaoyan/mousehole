import { z } from "@hono/zod-openapi";
import { unix } from "../../platform/http.ts";
import { BOUNTY_DAYS } from "../coins/rules.ts";
import { UserBriefSchema, WriterSchema } from "../users/schemas.ts";
import type { Lottery } from "./lotteries.ts";
import type { Poll } from "./polls.ts";
import type { threadsByIds } from "./lists.ts";
import type { Suggestion } from "./suggestions.ts";
import { LOTTERY_ENTRIES, POLL_RESULTS, THREAD_KINDS } from "./types.ts";

export const BoardBriefSchema = z.object({ slug: z.string(), name: z.string(), color: z.string() });

// The tags a list or a search is narrowed to: threads with all of them.
export const TagsParam = z
  .union([z.string(), z.array(z.string()).max(5)])
  .optional()
  .transform((tag) => (tag === undefined ? [] : [tag].flat()))
  .meta({ description: "标签名；重复带几个（最多 5 个）时，只要同时有这几个标签的" });

export const ThreadLineSchema = z
  .discriminatedUnion("kind", [
    z.object({ kind: z.literal("summary"), text: z.string() }),
    z.object({
      kind: z.literal("reply"),
      text: z.string().meta({ description: "回复的纯文本，最多 80 个字" }),
      author: WriterSchema,
      floor: z.number(),
    }),
  ])
  .meta({
    description:
      "标题下的一句话：summary 是 AI 总结的第一句；没有总结的是 reply，赞最多的一条回复，都没有赞时是第一个回答，不算楼主自己的",
  })
  .openapi("ThreadLine");

// A thread as lists show it; also used by search results.
export const ThreadSchema = z
  .object({
    id: z.number(),
    board: BoardBriefSchema,
    kind: z
      .enum(THREAD_KINDS)
      .meta({ description: "discussion：讨论；question：问答；poll：投票；lottery：抽奖" }),
    title: z.string(),
    author: WriterSchema,
    posters: z
      .array(UserBriefSchema)
      .meta({ description: "作者以外最近公开回复的最多 4 个人，不含匿名回复的" }),
    tags: z.array(z.string()),
    pinned: z.number().meta({ description: "0：不置顶；1：版块内置顶；2：全站置顶" }),
    featured: z.boolean(),
    locked: z.boolean(),
    solved: z.boolean().meta({ description: "问答帖有被采纳、公开的回答" }),
    bounty_until: z
      .number()
      .nullable()
      .meta({ description: "悬赏的截止时间；没有悬赏或已经结束时为 null" }),
    reply_count: z.number(),
    floor_count: z.number(),
    view_count: z.number(),
    like_count: z.number(),
    last_post_at: z.number(),
    created_at: z.number(),
    last_read_floor: z
      .number()
      .optional()
      .meta({ description: "自己读过的最高一楼，没打开过为 0；只在登录时有" }),
    line: ThreadLineSchema.nullable()
      .optional()
      .meta({ description: "只在 `lines=true` 时有；还没人回的为 null" }),
  })
  .openapi("Thread");

// As the lists of threads show one. A guest finds threads on them that only members may open, with
// nothing told of who wrote them (design §8.10).
export const ListedThreadSchema = ThreadSchema.extend({
  author: WriterSchema.nullable().meta({
    description:
      "访客只看得到标题的帖子为 null，`posters` 是空的，`line` 也为 null；登录的成员和 bot 总有",
  }),
  listed_at: z
    .number()
    .optional()
    .meta({ description: "自己最后读它的时间（`view=read`）或收藏它的时间（`view=bookmarked`）" }),
}).openapi("ListedThread");

type ThreadItem = NonNullable<ReturnType<Awaited<ReturnType<typeof threadsByIds>>["get"]>>;

function bountyUntil(started: Date | null) {
  if (started === null) return null;
  const until = started.getTime() + BOUNTY_DAYS * 86_400_000;
  return until > Date.now() ? Math.floor(until / 1000) : null;
}

// What is the reader's own comes only to someone signed in.
export function threadJson(t: ThreadItem, signedIn: boolean) {
  return {
    id: t.id,
    board: { slug: t.board_slug, name: t.board_name, color: t.board_color },
    kind: t.kind,
    title: t.title,
    author: t.author,
    posters: t.posters,
    tags: t.tags,
    pinned: t.pinned,
    featured: t.featured,
    locked: t.locked,
    solved: t.accepted_count > 0,
    bounty_until: bountyUntil(t.bounty_at),
    reply_count: t.reply_count,
    floor_count: t.floor_count,
    view_count: t.view_count,
    like_count: t.like_count,
    last_post_at: unix(t.last_post_at),
    created_at: unix(t.created_at),
    ...(signedIn && { last_read_floor: t.last_read_floor ?? 0 }),
  };
}

export const PollSchema = z
  .object({
    multiple: z.boolean().meta({ description: "多选" }),
    max_choices: z.number().nullable().meta({ description: "多选时最多选几项；null 不限" }),
    anonymous: z.boolean().meta({ description: "匿名投票：只有票数，看不到谁投了什么" }),
    results: z.enum(POLL_RESULTS).meta({
      description: "voted 投过票或结束后才看得到结果，always 随时公开",
    }),
    rows: z
      .array(z.string())
      .nullable()
      .meta({ description: "分行投票的各行，每行各有一组选项；普通投票为 null" }),
    preset: z
      .literal("positioning")
      .nullable()
      .meta({ description: "生成它的预设：positioning 保研定位；普通投票为 null" }),
    closes_at: z.number().nullable().meta({ description: "截止时间；null 不限" }),
    closed: z.boolean(),
    voter_count: z.number().meta({ description: "一共多少人投了票" }),
    options: z.array(
      z.object({
        id: z.number(),
        row: z.number().meta({ description: "第几行，从 0 起；普通投票都是 0" }),
        label: z.string(),
        votes: z.number().nullable().meta({ description: "票数；还看不到结果时为 null" }),
        abstain: z.boolean().meta({
          description: "弃权，即保研定位的「不清楚」：算投过票，不计入这一行的结果",
        }),
      }),
    ),
    my_votes: z
      .array(z.number())
      .nullable()
      .meta({ description: "自己投的选项；访客为 null，没投为空数组" }),
  })
  .openapi("Poll");

export function pollJson(p: Poll) {
  return { ...p, closes_at: p.closes_at && unix(p.closes_at) };
}

export const LotterySchema = z
  .object({
    prizes: z.array(
      z.object({
        name: z.string(),
        winners: z.number().meta({ description: "抽几人" }),
        won_by: z
          .array(UserBriefSchema)
          .nullable()
          .meta({ description: "中奖的人，按抽中的先后；开奖前为 null" }),
      }),
    ),
    entry: z
      .enum(LOTTERY_ENTRIES)
      .meta({ description: "button 点按钮参与，reply 回复帖子就算参与" }),
    min_level: z.number().meta({ description: "参与要几级；版主和管理员不受限制" }),
    draws_at: z.number().meta({ description: "开奖时间" }),
    drawn_at: z.number().nullable().meta({ description: "实际开奖的时间；没开奖为 null" }),
    cancelled: z.boolean(),
    seed_hash: z.string().meta({ description: "种子的 SHA-256，发帖时就公布" }),
    seed: z.string().nullable().meta({
      description:
        '种子，开奖后公开；之前为 null。复核：它的 SHA-256 等于 seed_hash；参与的人按 SHA-256("种子:用户 ID") 的十六进制从小到大排，依次抽满各个奖项',
    }),
    entry_count: z.number().meta({ description: "参与人数" }),
    entered: z.boolean().nullable().meta({ description: "自己是否参与了；访客为 null" }),
  })
  .openapi("Lottery");

export function lotteryJson(l: Lottery) {
  return { ...l, draws_at: unix(l.draws_at), drawn_at: l.drawn_at && unix(l.drawn_at) };
}

// A change waiting for a thread's author or a moderator (design §6.6).
export const SuggestionSchema = z
  .object({
    id: z.number(),
    user: UserBriefSchema.meta({ description: "提建议的人" }),
    title: z.string().nullable(),
    board: BoardBriefSchema.nullable(),
    tags: z.array(z.string()).nullable(),
    reason: z.string().nullable(),
    created_at: z.number(),
  })
  .openapi("Suggestion", { description: "待处理的修改建议；没建议改的字段为 null" });

export function suggestionJson(s: Suggestion) {
  return {
    id: s.id,
    user: s.user,
    title: s.title,
    board: s.board,
    tags: s.tags,
    reason: s.reason,
    created_at: unix(s.created_at),
  };
}
