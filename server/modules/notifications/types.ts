// What people are told of; see design §8.6. reply: someone replied to my floor; thread_reply: to
// my thread without naming a floor; mention: @ me; like and boost: on my floor; watching: a new
// floor in a thread I watch; following: a new thread by someone I follow; solved: my answer was
// accepted; moderation: something of mine was approved, rejected, hidden or shown again;
// suggestion: a change suggested for my thread, or what became of mine; level: I went up a level;
// lottery: one I entered or started was drawn or called off; badge: I earned a badge; sponsor: a
// sponsorship registered, for the payee, or what became of mine. In the order settings list them.
// Pages use this file too, so it imports nothing.
export const NOTIFICATION_TYPES = [
  "reply",
  "thread_reply",
  "mention",
  "like",
  "boost",
  "watching",
  "following",
  "solved",
  "moderation",
  "suggestion",
  "level",
  "lottery",
  "badge",
  "sponsor",
] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

type Rule = {
  // As settings and emails name it.
  label: string;
  // Whether it goes by email, unless the owner or the person says otherwise; never is final
  // (design §6.6). On the site every type shows unless the person turned it off.
  email: "on" | "off" | "never";
  // While unread, these become one per floor or per thread, counting up, with the latest person in
  // front: "A 等 3 人".
  merged?: "floor" | "thread";
  // About a floor someone else wrote, so reading that floor in the thread has seen it too. The rest
  // are about the reader's own floors, which count as read from the start, or about none.
  seenByReading?: true;
};

export const NOTIFICATIONS: Record<NotificationType, Rule> = {
  reply: { label: "回复我", email: "on", seenByReading: true },
  thread_reply: { label: "回复我的帖子", email: "off", merged: "thread", seenByReading: true },
  mention: { label: "@我", email: "on", seenByReading: true },
  like: { label: "收到赞", email: "off", merged: "floor" },
  boost: { label: "收到短评", email: "off", merged: "floor" },
  watching: { label: "关注的帖子有新回复", email: "off", merged: "thread", seenByReading: true },
  following: { label: "关注的人发新帖", email: "off", seenByReading: true },
  solved: { label: "回答被采纳", email: "on" },
  moderation: { label: "内容被审核或隐藏", email: "on" },
  suggestion: { label: "修改建议", email: "never" },
  level: { label: "升级", email: "on" },
  lottery: { label: "抽奖开奖或取消", email: "on" },
  badge: { label: "获得徽章", email: "off" },
  sponsor: { label: "赞助", email: "on" },
};
