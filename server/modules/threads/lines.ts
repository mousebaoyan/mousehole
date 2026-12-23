import { GUEST } from "../../platform/access.ts";
import { db } from "../../platform/db.ts";
import { excerpt } from "../../platform/markdown.ts";
import { summaryLeads } from "../summaries/service.ts";
import { shownToGuests, userBriefs, writer, type Writer } from "../users/service.ts";
import { isPublic } from "./visibility.ts";

const LINE = 80;

export type ThreadLine =
  | { kind: "summary"; text: string }
  | { kind: "reply"; text: string; author: Writer; floor: number };

// A line under each title that tells what was said without opening the thread (design §6.8): its
// summary's first sentence, else the reply liked most, which with no likes at all is the first.
// Never the asker's own.
export async function threadLines(ids: number[], reach: number) {
  const lines = new Map<number, ThreadLine>();
  for (const [id, text] of await summaryLeads(ids, reach)) lines.set(id, { kind: "summary", text });
  const rest = ids.filter((id) => !lines.has(id));
  if (rest.length === 0) return lines;
  const rows = await db
    .selectFrom("posts")
    .innerJoin("threads", "threads.id", "posts.thread_id")
    .leftJoin("thread_aliases as alias", (join) =>
      join
        .onRef("alias.thread_id", "=", "posts.thread_id")
        .onRef("alias.user_id", "=", "posts.author_id")
        .on("posts.anonymous", "=", true),
    )
    .distinctOn("posts.thread_id")
    .select([
      "posts.thread_id",
      "posts.floor",
      "posts.html",
      "posts.author_id",
      "alias.number as alias",
    ])
    .where("posts.thread_id", "in", rest)
    .where("posts.floor", ">", 1)
    .where(isPublic("posts"))
    .whereRef("posts.author_id", "<>", "threads.author_id")
    .$if(reach === GUEST, (qb) => qb.where(shownToGuests("posts.author_id")))
    .orderBy("posts.thread_id")
    .orderBy("posts.like_count", "desc")
    .orderBy("posts.floor")
    .execute();
  const user = await userBriefs(rows.map((r) => r.author_id));
  for (const r of rows) {
    lines.set(r.thread_id, {
      kind: "reply",
      text: excerpt(r.html, LINE),
      author: writer(user, r.author_id, r.alias),
      floor: r.floor,
    });
  }
  return lines;
}
