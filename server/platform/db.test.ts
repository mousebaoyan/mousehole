import type { Transaction } from "kysely";
import { expect, test } from "vitest";
import type { DB } from "../../db/types.ts";
import { createUser } from "../../test/fixtures.ts";
import { db, transaction } from "./db.ts";

function visit(trx: Transaction<DB>, id: number) {
  return trx
    .updateTable("users")
    .set((eb) => ({ days_visited: eb("days_visited", "+", 1) }))
    .where("id", "=", id)
    .execute();
}

test("两个事务按相反的顺序锁同样的行，被判死锁的那个重跑一次，两边都写成", async () => {
  const [a, b] = [await createUser(), await createUser()];
  // Each holds its first row before either asks for its second.
  let holding = 0;
  const { promise: held, resolve: bothHold } = Promise.withResolvers<void>();
  let runs = 0;
  const run = (first: number, second: number) =>
    transaction(async (trx) => {
      runs += 1;
      await visit(trx, first);
      if (++holding === 2) bothHold();
      await held;
      await visit(trx, second);
    });
  await Promise.all([run(a.id, b.id), run(b.id, a.id)]);
  expect(runs).toBe(3);
  const days = await db
    .selectFrom("users")
    .select("days_visited")
    .where("id", "in", [a.id, b.id])
    .execute();
  expect(days.map((u) => u.days_visited)).toEqual([2, 2]);
});
