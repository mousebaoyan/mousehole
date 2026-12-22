import { sql } from "kysely";

// What the forum counts as public, as someone's, and as an answer; every query that asks says it
// with these. They take the names the query gives the tables.

// A thread or a floor anyone may be shown who can read its board (design §8.4): not waiting for
// review, hidden or deleted.
export function isPublic(table: string) {
  return sql<boolean>`(${sql.ref(`${table}.status`)} = 'visible'
    AND ${sql.ref(`${table}.deleted_at`)} IS NULL)`;
}

// Public, or their own that is hidden or waits for review.
export function opensTo(table: string, userId: number) {
  return sql<boolean>`((${sql.ref(`${table}.status`)} = 'visible'
    OR ${sql.ref(`${table}.author_id`)} = ${userId}) AND ${sql.ref(`${table}.deleted_at`)} IS NULL)`;
}

// A public floor in a public thread.
export function isShown(post: string, thread: string) {
  return sql<boolean>`(${isPublic(post)} AND ${isPublic(thread)})`;
}

// One that counts for its author: not anonymous either, whose author a count would give away
// (design §8.12).
export function isCredited(post: string, thread: string) {
  return sql<boolean>`(${isShown(post, thread)} AND NOT ${sql.ref(`${post}.anonymous`)})`;
}

// Accepted as an answer to someone else's question, by someone else (design §8.1): an asker's own
// reply, or a moderator's they accepted themselves, only marks the question solved.
export function isAnswer(post: string, thread: string) {
  return sql<boolean>`(${sql.ref(`${post}.accepted_at`)} IS NOT NULL
    AND ${sql.ref(`${post}.author_id`)} <> ${sql.ref(`${thread}.author_id`)}
    AND ${sql.ref(`${post}.accepted_by`)} <> ${sql.ref(`${post}.author_id`)})`;
}
