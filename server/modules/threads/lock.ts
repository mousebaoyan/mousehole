import type { Transaction } from "kysely";
import type { DB } from "../../../db/types.ts";
import { AppError } from "../../platform/errors.ts";

// Apart from the service so that what the service uses can lock a thread too.

export function threadNotFound() {
  return new AppError(404, "thread_not_found", "帖子不存在");
}

// A thread as it is now, its row locked until the transaction ends. Whatever changes a thread, or
// what is in it, starts here and goes by what this returns: what was read before the transaction
// may have changed since, and changes locking floors and threads in different orders would wait
// for each other.
export async function lockThread(trx: Transaction<DB>, threadId: number) {
  const thread = await lockThreadIfThere(trx, threadId);
  if (!thread) throw threadNotFound();
  return thread;
}

export type LockedThread = Awaited<ReturnType<typeof lockThread>>;

// For what goes on by itself, which a thread deleted meanwhile has no use for.
export async function lockThreadIfThere(trx: Transaction<DB>, threadId: number) {
  return trx
    .selectFrom("threads")
    .selectAll()
    .where("id", "=", threadId)
    .where("deleted_at", "is", null)
    .forNoKeyUpdate()
    .executeTakeFirst();
}
