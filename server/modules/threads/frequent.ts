import { sql } from "kysely";
import { db } from "../../platform/db.ts";
import { badCursor, narrowingsOf, PAGE_SIZE, scopeOf } from "./lists.ts";
import { inScope } from "./scope.ts";
import { selectThreads, visibleThreads, withUsers } from "./service.ts";
import { isPublic } from "./visibility.ts";
import { dayOf } from "../../platform/beijing.ts";

// Frequent questions (design §8.22): questions several people asked, on several Beijing days.
// Asked again in a group, a question is collected into the thread it already has, as a floor that
// replies to none and that the answers reply to; one by someone else, on another day than the
// opening post, worded as a question, that a third person answered counts as asking again.
// Answers to the opening post reply to none either, hence the wording. People are told apart as
// readers see them: named and anonymous are two, so that the count gives no anonymous floor away.
// Discussions are left out: a daily check-in thread has floors every day, but nobody asks it.
// Counted every hour into memory, away from the pages that read it; visibility and the tag still
// apply when the list is read.

const FREQUENT_MIN_ASKERS = 3;
// Apart from the people, so that a question many asked over a day or two as news broke, such as
// whether a school's places were gone, isn't one that keeps being asked.
const FREQUENT_MIN_DAYS = 3;
// Since the last time it was asked: what nobody asks any more drops out.
const FREQUENT_WITHIN_DAYS = 90;
// Far more than anyone reads through.
const FREQUENT_MAX = 200;
let frequent: { ids: number[]; askers: number[] } = { ids: [], askers: [] };

// The words the plugin picks questions in the groups by (its suggest.py), any of them.
const ASKING =
  "[?？]|吗|嘛|呢|怎么|怎样|如何|哪|多少|几|什么|啥|能不能|可不可以|是不是|有没有|要不要|会不会|求";

const askedOn = (table: string) => dayOf(sql.ref<Date>(`${table}.created_at`));
const person = (table: string) =>
  sql`(${sql.ref(`${table}.author_id`)}, ${sql.ref(`${table}.anonymous`)})`;

export async function countFrequent() {
  const askers = sql<number>`count(DISTINCT ${person("asks")})::integer`;
  const rows = await db
    .with("opening", (qc) =>
      qc
        .selectFrom("posts")
        .innerJoin("threads", "threads.id", "posts.thread_id")
        .select(["posts.thread_id", "posts.author_id", "posts.anonymous", "posts.created_at"])
        .where("posts.floor", "=", 1)
        .where("threads.kind", "=", "question")
        .where(isPublic("threads")),
    )
    .with("asks", (qc) =>
      qc
        .selectFrom("opening")
        .select(["thread_id", "author_id", "anonymous", "created_at"])
        .unionAll(
          qc
            .selectFrom("posts as again")
            .innerJoin("opening", "opening.thread_id", "again.thread_id")
            .select(["again.thread_id", "again.author_id", "again.anonymous", "again.created_at"])
            .where("again.reply_to_id", "is", null)
            .where(person("again"), "<>", person("opening"))
            .where(askedOn("again"), "<>", askedOn("opening"))
            .where("again.body", "~", ASKING)
            .where(isPublic("again"))
            .where((eb) =>
              eb.exists(
                eb
                  .selectFrom("posts as answer")
                  .select("answer.id")
                  .whereRef("answer.reply_to_id", "=", "again.id")
                  .where(person("answer"), "<>", person("opening"))
                  .where(person("answer"), "<>", person("again"))
                  .where(isPublic("answer")),
              ),
            ),
        ),
    )
    .selectFrom("asks")
    .select(["asks.thread_id as id", askers.as("askers")])
    .groupBy("asks.thread_id")
    .having(askers, ">=", FREQUENT_MIN_ASKERS)
    .having(sql`count(DISTINCT ${askedOn("asks")})`, ">=", FREQUENT_MIN_DAYS)
    .having(
      sql`max(asks.created_at)`,
      ">",
      sql<Date>`now() - make_interval(days => ${FREQUENT_WITHIN_DAYS})`,
    )
    .orderBy("askers", "desc")
    .orderBy(sql`max(asks.created_at)`, "desc")
    .limit(FREQUENT_MAX)
    .execute();
  frequent = { ids: rows.map((r) => r.id), askers: rows.map((r) => r.askers) };
}

// A page of them, most asked first, each with how many asked it. The cursor is an offset, as for
// `hot`.
export async function listFrequent(
  reach: number,
  userId: number | null,
  filter: { tag: string[]; cursor?: string },
) {
  if (filter.cursor !== undefined && !/^\d{1,9}$/.test(filter.cursor)) badCursor();
  const offset = Number(filter.cursor ?? 0);
  const { ids, askers } = frequent;
  const rank = sql<number>`array_position(${ids}::integer[], threads.id)`;
  const rows = await selectThreads(visibleThreads(reach), userId)
    .select(sql<number>`(${askers}::integer[])[${rank}]`.as("askers"))
    .where("threads.id", "=", sql<number>`any(${ids}::integer[])`)
    .where(inScope(await scopeOf(reach, filter)))
    .orderBy(rank)
    .offset(offset)
    .limit(PAGE_SIZE)
    .execute();
  return {
    items: await withUsers(rows),
    next_cursor: rows.length === PAGE_SIZE ? String(offset + PAGE_SIZE) : null,
  };
}

// What they can be narrowed to, as for the other lists.
export async function frequentNarrowings(reach: number, filter: { tag: string[] }) {
  return narrowingsOf(
    visibleThreads(reach)
      .where("threads.id", "=", sql<number>`any(${frequent.ids}::integer[])`)
      .where(inScope(await scopeOf(reach, filter))),
  );
}

// How many of them the reader can open.
export async function frequentCount(reach: number) {
  const { ids } = frequent;
  const { count } = await visibleThreads(reach)
    .select(sql<number>`count(*)::integer`.as("count"))
    .where("threads.id", "=", sql<number>`any(${ids}::integer[])`)
    .executeTakeFirstOrThrow();
  return count;
}

// The topic tags among them, with how many of them the reader can open, most first.
export async function frequentTopics(reach: number) {
  const { ids } = frequent;
  return visibleThreads(reach)
    .innerJoin("thread_tags", "thread_tags.thread_id", "threads.id")
    .innerJoin("tags", "tags.id", "thread_tags.tag_id")
    .select(["tags.name", sql<number>`count(*)::integer`.as("count")])
    .where("threads.id", "=", sql<number>`any(${ids}::integer[])`)
    .where("tags.kind", "=", "topic")
    .groupBy("tags.name")
    .orderBy("count", "desc")
    .orderBy("tags.name")
    .execute();
}
