import { type ExpressionBuilder, sql } from "kysely";
import type { DB } from "../../../db/types.ts";

// Which threads a list is narrowed to, for the lists and for the search, which is of them too.

type Threads = ExpressionBuilder<DB, "threads">;

// Of a board, and with all of these tags.
export function inScope({ boardId, tagIds }: { boardId?: number; tagIds: number[] }) {
  return (eb: Threads) =>
    eb.and([
      ...(boardId === undefined ? [] : [eb("threads.board_id", "=", boardId)]),
      ...tagIds.map((tagId) =>
        eb.exists(
          eb
            .selectFrom("thread_tags")
            .whereRef("thread_tags.thread_id", "=", "threads.id")
            .where("thread_tags.tag_id", "=", tagId),
        ),
      ),
    ]);
}

// The threads someone started or replied in, deleted replies aside.
export function postedIn(eb: Threads, userId: number | null) {
  return eb
    .selectFrom("posts")
    .select("posts.thread_id")
    .where(sql<boolean>`posts.author_id = ${userId}`)
    .where("posts.deleted_at", "is", null);
}

// One's own lists that can be searched: read, started or replied in, bookmarked.
export const MINE = ["read", "posted", "bookmarked"] as const;

export function isMine(view: (typeof MINE)[number], userId: number) {
  return (eb: Threads) => {
    if (view === "posted") return eb("threads.id", "in", postedIn(eb, userId));
    return eb.exists(
      eb
        .selectFrom("thread_users")
        .whereRef("thread_users.thread_id", "=", "threads.id")
        .where("thread_users.user_id", "=", userId)
        .where(
          view === "read" ? "thread_users.last_read_at" : "thread_users.bookmarked_at",
          "is not",
          null,
        ),
    );
  };
}
