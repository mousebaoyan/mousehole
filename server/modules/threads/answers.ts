import { sql } from "kysely";
import type { Actor, Reader, Viewer } from "../../platform/access.ts";
import { db } from "../../platform/db.ts";
import { AppError } from "../../platform/errors.ts";
import { recordAudit } from "../audit/service.ts";
import { notifyOnPost } from "../notifications/service.ts";
import { countAnswers } from "./counters.ts";
import { threadSolved } from "./events.ts";
import { assertMayChange, assertPublic, getThread } from "./service.ts";

// The asker, or a moderator, accepts the floors that answered a question, as many as answered
// it (design §8.1), or takes one back. Each writer accepted hears of it.
export async function setAnswer(
  actor: Actor,
  viewer: Viewer,
  staff: boolean,
  reach: number,
  threadId: number,
  postId: number,
  accepted: boolean,
) {
  const reader: Reader = { reach, id: viewer.id, staff };
  const thread = await getThread(threadId, reader);
  assertMayChange(staff, viewer, thread.author_id, thread.locked);
  assertPublic(thread);
  if (thread.kind !== "question") {
    throw new AppError(400, "invalid_request", "只有问答帖子能采纳答案");
  }
  await db.transaction().execute(async (trx) => {
    const answer = await trx
      .updateTable("posts")
      // Accepting again keeps when and by whom it was first accepted.
      .set({
        accepted_at: accepted ? sql<Date>`coalesce(accepted_at, now())` : null,
        accepted_by: accepted ? sql<number>`coalesce(accepted_by, ${viewer.id})` : null,
      })
      .where("id", "=", postId)
      .where("thread_id", "=", threadId)
      .where("floor", ">", 1)
      .where("deleted_at", "is", null)
      // Taking one back works on a floor hidden since.
      .$if(accepted, (qb) => qb.where("status", "=", "visible"))
      .returning(["id", "author_id", "status", sql<boolean>`old.accepted_at IS NOT NULL`.as("was")])
      .executeTakeFirst();
    if (!answer) throw new AppError(400, "invalid_request", "只能采纳此帖子中公开的回复");
    if (answer.was === accepted) return;
    // A hidden one is already out of the count (countReply).
    if (answer.status === "visible") await countAnswers(trx, threadId, accepted ? 1 : -1);
    if (accepted) {
      await threadSolved(trx, answer.id);
      await notifyOnPost(
        trx,
        "solved",
        { id: answer.id, thread_id: threadId, author_id: answer.author_id },
        viewer.id,
        // The author accepting, by their number when anonymous.
        viewer.id === thread.author_id && thread.author_anonymous ? 1 : null,
        {},
      );
    }
    await recordAudit(trx, actor, {
      action: accepted ? "thread.solve" : "thread.unsolve",
      target_type: "thread",
      target_id: threadId,
      data: { post_id: answer.id },
    });
  });
  return getThread(threadId, reader);
}
