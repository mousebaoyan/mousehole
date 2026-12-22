import { sql, type RawBuilder } from "kysely";
import { isCredited, isPublic } from "../server/modules/threads/visibility.ts";
import { db } from "../server/platform/db.ts";

// The counts kept with threads, floors, boards, tags and people, and the threads' last activity,
// against what they come from. They are kept up as things happen; a difference is a bug in what does
// so. Reads only, so it can run on any copy of the database.

const floors = (condition: RawBuilder<boolean>) => sql`(SELECT count(*) FROM posts
  JOIN threads ON threads.id = posts.thread_id WHERE ${condition})`;

const lastPost = (column: string) => sql`(SELECT ${sql.ref(column)} FROM posts
  WHERE posts.thread_id = threads.id AND ${isPublic("posts")}
  ORDER BY posts.created_at DESC, posts.id DESC LIMIT 1)`;

const COUNTS: Record<string, { of: string; where?: RawBuilder<boolean>; is: RawBuilder<unknown> }> =
  {
    "threads.reply_count": {
      of: "threads",
      where: sql`threads.deleted_at IS NULL`,
      is: sql`(SELECT count(*) FROM posts
        WHERE posts.thread_id = threads.id AND posts.floor > 1 AND ${isPublic("posts")})`,
    },
    "threads.accepted_count": {
      of: "threads",
      where: sql`threads.deleted_at IS NULL`,
      is: sql`(SELECT count(*) FROM posts
        WHERE posts.thread_id = threads.id AND posts.accepted_at IS NOT NULL
          AND ${isPublic("posts")})`,
    },
    "threads.like_count": {
      of: "threads",
      where: sql`threads.deleted_at IS NULL`,
      is: sql`(SELECT like_count FROM posts WHERE posts.thread_id = threads.id AND posts.floor = 1)`,
    },
    "threads.last_post_at": {
      of: "threads",
      where: isPublic("threads"),
      is: lastPost("created_at"),
    },
    "threads.last_poster_id": {
      of: "threads",
      where: isPublic("threads"),
      is: lastPost("author_id"),
    },
    "posts.reply_count": {
      of: "posts",
      is: sql`(SELECT count(*) FROM posts reply
        WHERE reply.reply_to_id = posts.id AND ${isPublic("reply")})`,
    },
    "posts.like_count": {
      of: "posts",
      is: sql`(SELECT count(*) FROM reactions WHERE reactions.post_id = posts.id)`,
    },
    "posts.boost_count": {
      of: "posts",
      is: sql`(SELECT count(*) FROM boosts WHERE boosts.post_id = posts.id)`,
    },
    "boards.thread_count": {
      of: "boards",
      is: sql`(SELECT count(*) FROM threads
        WHERE threads.board_id = boards.id AND ${isPublic("threads")})`,
    },
    "boards.post_count": {
      of: "boards",
      is: sql`(SELECT coalesce(sum(threads.reply_count), 0) FROM threads
        WHERE threads.board_id = boards.id AND ${isPublic("threads")})`,
    },
    "tags.thread_count": {
      of: "tags",
      is: sql`(SELECT count(*) FROM thread_tags JOIN threads ON threads.id = thread_tags.thread_id
        WHERE thread_tags.tag_id = tags.id AND ${isPublic("threads")})`,
    },
    "users.thread_count": {
      of: "users",
      is: floors(
        sql`posts.author_id = users.id AND posts.floor = 1 AND ${isCredited("posts", "threads")}`,
      ),
    },
    "users.post_count": {
      of: "users",
      is: floors(
        sql`posts.author_id = users.id AND posts.floor > 1 AND ${isCredited("posts", "threads")}`,
      ),
    },
    // Likes stay counted when the floor they are on goes.
    "users.like_received": {
      of: "users",
      is: sql`(SELECT count(*) FROM reactions JOIN posts ON posts.id = reactions.post_id
        WHERE posts.author_id = users.id AND NOT posts.anonymous)`,
    },
  };

// The IDs whose count is off, by count; none when all is well.
export async function wrongCounts() {
  const wrong: Record<string, number[]> = {};
  for (const [name, { of, where = sql<boolean>`true`, is }] of Object.entries(COUNTS)) {
    const { rows } = await sql<{ id: number }>`SELECT id FROM ${sql.table(of)}
      WHERE ${where} AND ${sql.ref(name)} <> ${is} ORDER BY id`.execute(db);
    if (rows.length > 0) wrong[name] = rows.map((r) => r.id);
  }
  return wrong;
}

if (import.meta.main) {
  const wrong = await wrongCounts();
  for (const name of Object.keys(COUNTS)) {
    const ids = wrong[name] ?? [];
    console.log(
      ids.length === 0
        ? `${name}：一致`
        : `${name}：${ids.length} 处不一致，ID ${ids.slice(0, 20).join("、")}`,
    );
  }
  await db.destroy();
  if (Object.keys(wrong).length > 0) process.exitCode = 1;
}
