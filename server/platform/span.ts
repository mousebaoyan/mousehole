import { type Expression, sql } from "kysely";
import { UnixSecondsParam } from "./http.ts";

// The span of time a list is narrowed to, for the query of its route: from `since` up to `until`,
// that moment not in it.
export const SpanParams = {
  since: UnixSecondsParam.optional().meta({ description: "只要这一刻起的，Unix 秒" }),
  until: UnixSecondsParam.optional().meta({ description: "只要这一刻以前的，Unix 秒" }),
};
export type Span = { since?: number; until?: number };

export function inSpan(at: Expression<Date | null>, { since, until }: Span) {
  const from = since === undefined ? sql`true` : sql`${at} >= ${new Date(since * 1000)}`;
  const to = until === undefined ? sql`true` : sql`${at} < ${new Date(until * 1000)}`;
  return sql<boolean>`(${from} AND ${to})`;
}
