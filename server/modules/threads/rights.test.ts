import { describe, expect, test } from "vitest";
import type { Viewer } from "../../platform/access.ts";
import type { Role } from "../../platform/site.ts";
import type { Writer } from "../users/service.ts";
import { postCan, threadCan, type Who } from "./rights.ts";

function who(id: number, level: number, role: Role = "user"): Who {
  const viewer: Viewer = {
    id,
    level,
    role,
    member_status: "member",
    restriction: null,
    by: "person",
  };
  return { viewer, staff: role !== "user" };
}

function person(id: number, level: number, role: Role = "user"): Writer {
  return {
    id,
    level,
    role,
    display_name: `用户 ${id}`,
    title: "",
    title_tier: null,
    avatar_url: null,
    user_status: null,
    frame: null,
  };
}

const AUTHOR = 1;
const discussion = {
  kind: "discussion",
  status: "visible",
  locked: false,
  author_id: AUTHOR,
  author: person(AUTHOR, 1),
  author_anonymous: false,
  anonymous_replies: false,
  reply_count: 0,
} as const;
const question = { ...discussion, kind: "question" } as const;
const author = who(AUTHOR, 1);
const moderator = who(9, 1, "moderator");

describe("能对帖子做什么", () => {
  test("访客什么都不能做，别人只能回复", () => {
    expect(threadCan(null, discussion)).toEqual([]);
    expect(threadCan(who(2, 2), discussion)).toEqual(["reply"]);
  });

  test("作者能改能删，有了回复就不能删，锁定后都不能", () => {
    expect(threadCan(author, discussion)).toEqual(["edit", "decide", "delete", "reply"]);
    expect(threadCan(author, { ...discussion, reply_count: 1 })).not.toContain("delete");
    expect(threadCan(author, { ...discussion, locked: true })).toEqual([]);
  });

  test("L3 只能建议，L4 能改和移动，L5 还能锁定，锁定了的只有 L5 能改", () => {
    const locked = { ...discussion, locked: true };
    expect(threadCan(who(2, 3), discussion)).toEqual(["suggest", "reply"]);
    expect(threadCan(who(2, 3), locked)).toEqual([]);
    expect(threadCan(who(2, 4), discussion)).toEqual(["edit", "suggest", "move", "reply"]);
    expect(threadCan(who(2, 4), locked)).toEqual([]);
    expect(threadCan(who(2, 5), locked)).toEqual(["edit", "move", "lock"]);
  });

  test("等级不低于自己的人、版主和匿名的人的帖子，等级管不着", () => {
    const l5 = who(2, 5);
    for (const by of [
      person(AUTHOR, 5),
      person(AUTHOR, 1, "moderator"),
      { anonymous: true as const, number: 1, display_name: "匿名鼠 1" },
    ]) {
      expect(threadCan(l5, { ...discussion, author: by })).toEqual(["reply"]);
    }
  });

  test("没公开的帖子不能回复、采纳和投票，版主也不行", () => {
    const pending = { ...question, status: "pending" } as const;
    expect(threadCan(author, pending)).toEqual(["edit", "decide", "delete"]);
    expect(threadCan(moderator, pending)).not.toContain("reply");
    expect(threadCan(moderator, pending)).not.toContain("accept");
    expect(threadCan(author, { ...discussion, kind: "poll" })).toContain("vote");
    expect(threadCan(author, { ...pending, kind: "poll" })).not.toContain("vote");
  });

  test("楼主不能参与自己的抽奖，能取消", () => {
    const lottery = { ...discussion, kind: "lottery" } as const;
    expect(threadCan(author, lottery)).toContain("cancel_lottery");
    expect(threadCan(author, lottery)).not.toContain("enter_lottery");
    expect(threadCan(who(2, 1), lottery)).toEqual(["reply", "enter_lottery"]);
  });
});

describe("能对楼层做什么", () => {
  const reply = {
    floor: 2,
    status: "visible",
    accepted: false,
    deleted_at: null,
    author_id: 3,
    author: person(3, 1),
    thread: question,
  } as const;

  test("提问的人能采纳公开的回答；隐藏了的只能取消采纳", () => {
    expect(postCan(author, reply)).toEqual(["accept"]);
    expect(postCan(author, { ...reply, status: "hidden" })).toEqual([]);
    expect(postCan(author, { ...reply, status: "hidden", accepted: true })).toEqual(["accept"]);
    expect(postCan(author, { ...reply, floor: 1 })).not.toContain("accept");
  });

  test("自己的楼层能改能删，锁定后只能看编辑记录；L5 能改等级比自己低的人的", () => {
    const locked = { ...reply, thread: { ...question, locked: true } };
    expect(postCan(who(3, 1), reply)).toEqual(["edit", "delete", "history"]);
    expect(postCan(who(3, 1), locked)).toEqual(["history"]);
    expect(postCan(who(2, 4), reply)).toEqual([]);
    expect(postCan(who(2, 5), locked)).toEqual(["edit"]);
  });

  test("版主都能做，主楼的删除和审核随帖子；删掉的楼层什么都不能做", () => {
    expect(postCan(moderator, reply)).toEqual([
      "edit",
      "delete",
      "history",
      "accept",
      "review",
      "remove_boosts",
    ]);
    expect(postCan(moderator, { ...reply, floor: 1 })).toEqual([
      "edit",
      "history",
      "remove_boosts",
    ]);
    expect(postCan(moderator, { ...reply, deleted_at: new Date(0) })).toEqual([]);
  });
});
