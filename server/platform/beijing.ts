import { type Expression, sql } from "kysely";

// Days are Beijing days wherever people see or count them; the server and the database run on UTC.

const OFFSET_MS = 8 * 3600_000;

// The day an instant falls on.
export function dayOf(at: Expression<Date | null>) {
  return sql<Date>`(${at} AT TIME ZONE 'Asia/Shanghai')::date`;
}

export const TODAY = dayOf(sql<Date>`now()`);

export function hourOf(at: Expression<Date>) {
  return sql<number>`extract(hour FROM ${at} AT TIME ZONE 'Asia/Shanghai')`;
}

// The instant a day begins.
export function dayStart(day: Expression<Date>) {
  return sql<Date>`((${day})::timestamp AT TIME ZONE 'Asia/Shanghai')`;
}

// The day an instant falls on, as YYYY-MM-DD.
export function isoDay(instant: Date) {
  return new Date(instant.getTime() + OFFSET_MS).toISOString().slice(0, 10);
}

// An instant as messages say it.
export function localTime(instant: Date) {
  return instant.toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" });
}
