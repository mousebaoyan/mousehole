import { type Expression, type Kysely, sql } from "kysely";
import type { DB } from "../../db/types.ts";
import { db } from "./db.ts";
import { log } from "./log.ts";

// Jobs that run every so often inside this one process. A failed run is logged and the next one
// tries again. A run still going when the next is due skips that one, so a long run (avatars for
// a newly synced group) isn't joined by a second doing the same work.
export function every(ms: number, name: string, job: () => Promise<unknown>) {
  let running = false;
  setInterval(() => {
    if (running) return;
    running = true;
    job()
      .catch((error: unknown) => log("error", `${name} failed`, { error }))
      .finally(() => {
        running = false;
      });
  }, ms).unref();
}

// Runs those of the jobs that haven't in a day, one after another. By when each last did, kept in
// job_runs under its name, so a restart doesn't put it off by another day; one that fails is due
// again the next time.
export async function runDaily(jobs: Record<string, () => Promise<unknown>>) {
  const recent = await db
    .selectFrom("job_runs")
    .select("name")
    .where("ran_at", ">", sql<Date>`now() - interval '1 day'`)
    .execute();
  const ran = new Set(recent.map((r) => r.name));
  for (const [name, job] of Object.entries(jobs)) {
    if (ran.has(name)) continue;
    try {
      await job();
      await recordRun(db, name, sql<Date>`now()`);
    } catch (error) {
      log("error", `Daily job ${name} failed`, { error });
    }
  }
}

// How far a job that mustn't repeat, or must know where it left off, got: in the transaction of
// the work it records.
export async function recordRun(
  executor: Kysely<DB>,
  name: string,
  ranAt: Date | Expression<Date>,
) {
  await executor
    .insertInto("job_runs")
    .values({ name, ran_at: ranAt })
    .onConflict((oc) => oc.column("name").doUpdateSet({ ran_at: ranAt }))
    .execute();
}
