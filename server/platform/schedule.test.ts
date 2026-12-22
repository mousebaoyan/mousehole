import { sql } from "kysely";
import { afterEach, expect, test, vi } from "vitest";
import { db } from "./db.ts";
import { every, runDaily } from "./schedule.ts";

afterEach(() => {
  vi.useRealTimers();
});

test("上一次还没跑完时跳过这一次，跑完后照常", async () => {
  vi.useFakeTimers();
  let runs = 0;
  const first = Promise.withResolvers<void>();
  every(1000, "测试", () => {
    runs++;
    return first.promise;
  });

  await vi.advanceTimersByTimeAsync(3000);
  expect(runs).toBe(1);
  first.resolve();
  await vi.advanceTimersByTimeAsync(1000);
  expect(runs).toBe(2);
});

test("每天的任务一天只跑一次，失败的下次再跑，不耽误后面的", async () => {
  const ran: string[] = [];
  let broken = true;
  const jobs = {
    first: () => {
      ran.push("first");
      return broken ? Promise.reject(new Error("失败")) : Promise.resolve();
    },
    second: () => Promise.resolve(ran.push("second")),
  };
  await runDaily(jobs);
  broken = false;
  await runDaily(jobs);
  await runDaily(jobs);
  expect(ran).toEqual(["first", "second", "first"]);

  await db
    .updateTable("job_runs")
    .set({ ran_at: sql<Date>`now() - interval '25 hours'` })
    .where("name", "=", "second")
    .execute();
  await runDaily(jobs);
  expect(ran).toEqual(["first", "second", "first", "second"]);
});
