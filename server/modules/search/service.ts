import { sql, type Transaction } from "kysely";
import type { DB } from "../../../db/types.ts";
import { db } from "../../platform/db.ts";
import { plainText } from "../../platform/markdown.ts";
import {
  anyQuery,
  documentTokens,
  isLoneHan,
  snippet,
  terms,
} from "../../platform/search-terms.ts";
import { listSchools, readable } from "../boards/service.ts";
import { isoDay, TODAY } from "../../platform/beijing.ts";
import { inScope, isMine, type MINE } from "../threads/scope.ts";
import { isShown } from "../threads/visibility.ts";
import { inSpan } from "../../platform/span.ts";
import { readQuery, schoolsIn } from "./schools.ts";

// ---- The index: one row per post, its text and, for an opening post, its thread's title weighted
// above it. Kept in step in the writer's transaction; see docs/data-model.md.

export async function indexPost(trx: Transaction<DB>, postId: number) {
  const post = await trx
    .selectFrom("posts")
    .innerJoin("threads", "threads.id", "posts.thread_id")
    .select(["posts.html", "posts.floor", "threads.title"])
    .where("posts.id", "=", postId)
    .executeTakeFirstOrThrow();
  const title = post.floor === 1 ? post.title : "";
  const document = sql<string>`setweight(to_tsvector('simple', ${documentTokens(title)}), 'A')
    || to_tsvector('simple', ${documentTokens(plainText(post.html))})`;
  await trx
    .insertInto("post_search")
    .values({ post_id: postId, document })
    .onConflict((oc) => oc.column("post_id").doUpdateSet({ document }))
    .execute();
}

export async function unindexPost(trx: Transaction<DB>, postId: number) {
  await trx.deleteFrom("post_search").where("post_id", "=", postId).execute();
}

// At start-up: posts written before the index was, or since it was emptied to be built anew.
export async function indexMissingPosts() {
  for (;;) {
    const missing = await db
      .selectFrom("posts")
      .leftJoin("post_search", "post_search.post_id", "posts.id")
      .select("posts.id")
      .where("post_search.post_id", "is", null)
      .where("posts.deleted_at", "is", null)
      .limit(500)
      .execute();
    if (missing.length === 0) return;
    await db.transaction().execute(async (trx) => {
      for (const { id } of missing) await indexPost(trx, id);
    });
  }
}

// ---- Searching. See design §8.5.

const PAGE = 20;
const SIMILAR = 5;

// Posts members may see: published, not deleted, in a thread and board they can open. The same
// rules as the threads module's lists.
function visiblePosts(reach: number) {
  return db
    .selectFrom("post_search")
    .innerJoin("posts", "posts.id", "post_search.post_id")
    .innerJoin("threads", "threads.id", "posts.thread_id")
    .innerJoin("boards", "boards.id", "threads.board_id")
    .where(isShown("posts", "threads"))
    .where(readable(reach));
}

export const SORTS = ["relevance", "created", "last_post", "hot"] as const;

// Relevance puts older ones gradually behind. Hot weighs replies, likes and views as the lists'
// 热门 does, without its decay: a search reaches back years (design §8.5).
const ORDERS = {
  relevance: sql`rank / (1 + extract(epoch FROM now() - created_at) / 86400 / 365)`,
  created: sql`created_at`,
  last_post: sql`last_post_at`,
  hot: sql`reply_count * 2 + like_count + view_count / 20.0`,
};

const SINCE = { week: "7 days", month: "1 month", year: "1 year" } as const;

export type SearchFilter = {
  boardId?: number;
  tagIds: number[];
  // One of the reader's own lists.
  view?: (typeof MINE)[number];
  // The thread's author, 楼主.
  authorId?: number;
  kind?: "discussion" | "question";
  // False is a question still waiting for its answer.
  solved?: boolean;
  // A while back from now, or the moment itself.
  since?: keyof typeof SINCE | number;
  until?: number;
  titleOnly?: boolean;
  sort: (typeof SORTS)[number];
};

function has(query: string) {
  return sql<boolean>`post_search.document @@ to_tsquery('simple', ${query})`;
}

function hasTag(thread: "posts.thread_id" | "best.thread_id", tagIds: number[]) {
  return sql<boolean>`${sql.ref(thread)} IN (
    SELECT thread_id FROM thread_tags WHERE tag_id = ANY(${tagIds}::integer[]))`;
}

// Threads with the best-matching post of each; the cursor is how many were shown. By relevance,
// older ones gradually behind, or by one of the threads' own orders. A single Han character is
// too short to index, so it is looked for in titles instead. A post is about a school when it
// names it or its thread has the tag.
export async function search(
  reach: number,
  userId: number,
  q: string,
  filter: SearchFilter,
  offset: number,
) {
  if (terms(q).length === 0) return { hits: [], words: [], next_cursor: null };
  const single = isLoneHan(q);
  const { rest, named, words } = readQuery(q, await listSchools(), filter.titleOnly);
  // A school's tag and its name in the title count as ts_rank_cd counts a word in the title, its
  // name in the text as one there. Not by ts_rank_cd itself: it clears 32 KB for each operand of
  // the query, which for all that a school goes by took the server half a millisecond a post.
  const rank = sql.join(
    [
      rest === "" ? sql`0` : sql`ts_rank_cd(post_search.document, to_tsquery('simple', ${rest}))`,
      ...named.flatMap((n) => [
        sql`(${hasTag("posts.thread_id", n.tagIds)})::integer`,
        sql`CASE WHEN ${has(n.inTitle)} THEN 1 WHEN ${has(n.anywhere)} THEN 0.1 ELSE 0 END`,
      ]),
    ],
    sql` + `,
  );
  let matches = visiblePosts(reach).select([
    "posts.thread_id",
    "posts.id as post_id",
    "posts.floor",
    "posts.html",
    "threads.created_at",
    "threads.last_post_at",
    "threads.reply_count",
    "threads.like_count",
    "threads.view_count",
    single ? sql<number>`1`.as("rank") : sql<number>`${rank}`.as("rank"),
  ]);
  if (single) {
    matches = matches.where("posts.floor", "=", 1).where("threads.title", "ilike", `%${q.trim()}%`);
  } else {
    if (rest !== "") matches = matches.where(has(rest));
    for (const n of named) {
      // A union rather than an "or", which no index serves.
      matches = matches.where(
        filter.titleOnly
          ? has(n.inTitle)
          : sql<boolean>`posts.id IN (
              SELECT post_id FROM post_search WHERE ${has(n.anywhere)}
              UNION
              SELECT posts.id FROM thread_tags JOIN posts USING (thread_id)
              WHERE tag_id = ANY(${n.tagIds}::integer[]))`,
      );
    }
  }
  matches = matches.where(inScope(filter));
  if (filter.view !== undefined) matches = matches.where(isMine(filter.view, userId));
  if (filter.authorId !== undefined) {
    matches = matches
      .where("threads.author_id", "=", filter.authorId)
      .where("threads.author_anonymous", "=", false);
  }
  if (filter.kind !== undefined) matches = matches.where("threads.kind", "=", filter.kind);
  if (filter.solved === true) matches = matches.where("threads.accepted_count", ">", 0);
  if (filter.solved === false) {
    matches = matches
      .where("threads.kind", "=", "question")
      .where("threads.accepted_count", "=", 0);
  }
  const { since, until } = filter;
  if (typeof since === "string") {
    matches = matches.where(
      "threads.created_at",
      ">",
      sql<Date>`now() - ${SINCE[since]}::interval`,
    );
  }
  const span = { since: typeof since === "number" ? since : undefined, until };
  matches = matches.where(inSpan(sql.ref("threads.created_at"), span));
  const rows = await db
    .selectFrom(
      matches
        .distinctOn("posts.thread_id")
        .orderBy("posts.thread_id")
        .orderBy("rank", "desc")
        .orderBy("posts.floor")
        .as("best"),
    )
    .selectAll()
    .orderBy(ORDERS[filter.sort], "desc")
    .orderBy("thread_id", "desc")
    .offset(offset)
    .limit(PAGE)
    .execute();
  return {
    hits: rows.map((r) => ({
      thread_id: r.thread_id,
      post_id: r.post_id,
      floor: r.floor,
      snippet: snippet(plainText(r.html), words),
    })),
    words,
    next_cursor: rows.length === PAGE ? String(offset + PAGE) : null,
  };
}

// The threads most like a question, for the bot to point to before anyone answers it again.
// Any shared token counts, against the post's length, as long posts have nearly every token;
// the score is between 0 and 1. Not ts_rank_cd: over the hundreds of tokens of a long question
// it takes minutes. Threads tagged with a school the question names count about twice.
export async function similar(reach: number, text: string) {
  const schools = schoolsIn(text, await listSchools());
  // Not the whole names, whose 大学 and 北京 would drown what is asked.
  const query = anyQuery([text, ...schools.flatMap((s) => s.short_names)].join(" "));
  if (query === "") return [];
  const tsquery = sql`to_tsquery('simple', ${query})`;
  const posts = visiblePosts(reach)
    .select([
      "posts.thread_id",
      sql<number>`ts_rank(post_search.document, ${tsquery}, 1 | 32)`.as("score"),
    ])
    .where(sql<boolean>`post_search.document @@ ${tsquery}`);
  return db
    .selectFrom(
      db
        .selectFrom(posts.as("matches"))
        .select(["thread_id", (eb) => eb.fn.max("score").as("score")])
        .groupBy("thread_id")
        .as("best"),
    )
    .select([
      "thread_id",
      sql<number>`CASE WHEN ${hasTag(
        "best.thread_id",
        schools.map((s) => s.id),
      )} THEN score * (2 - score) ELSE score END`.as("score"),
    ])
    .orderBy("score", "desc")
    .limit(SIMILAR)
    .execute();
}

// ---- Search terms for the admin's stats (design §10.1): what is searched for on the site and
// how often nothing is found, without who. Each person counts once a Beijing day for a term, so
// that changing the filters or the order doesn't count again; who that was is kept in memory only.

const KEEP_DAYS = 400;

let searched = { day: "", by: new Set<string>() };

export async function recordSearch(userId: number, q: string, empty: boolean) {
  const term = q.trim().replace(/\s+/g, " ").toLowerCase();
  const day = isoDay(new Date());
  if (searched.day !== day) searched = { day, by: new Set() };
  const key = `${userId} ${term}`;
  if (searched.by.has(key)) return;
  searched.by.add(key);
  await sql`INSERT INTO search_terms AS s (day, term, searches, empty)
    VALUES (${day}, ${term}, 1, ${empty ? 1 : 0})
    ON CONFLICT (day, term) DO UPDATE
    SET searches = s.searches + 1, empty = s.empty + excluded.empty`.execute(db);
}

export async function clearOldSearchTerms() {
  await db
    .deleteFrom("search_terms")
    .where("day", "<=", sql<Date>`${TODAY} - ${KEEP_DAYS}::integer`)
    .execute();
}
