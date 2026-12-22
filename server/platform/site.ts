// Who the forum is, the same in page titles, share cards, the header and emails (design §9).
// Constants rather than settings: only a rebrand would change them.
export const SITE_NAME = "鼠洞";
export const SITE_DESCRIPTION = "四非计算机保研鼠群的论坛";
// The bot in the groups, by name wherever members are told about it; never "机器人".
export const BOT_NAME = "鼬鼬bot";
// 鼠群's own site, which links back to the forum from its header.
export const MAIN_SITE = "https://mousebaoyan.cn";
// The Agent plugin (design §6.7): the GitHub repository its marketplaces are added from, the
// plugin in them, and its skill on its own for dsh, all in what members are told to run.
export const PLUGIN_REPO = "mousebaoyan/mousehole-plugin";
export const PLUGIN_ID = "mousehole@mousebaoyan";
export const PLUGIN_SKILL = `https://raw.githubusercontent.com/${PLUGIN_REPO}/main/skills/mousehole/SKILL.md`;

// The forum's levels L0–L5 (design §6.6), always shown with their number: "L3 硕鼠".
export const LEVEL_NAMES = ["鼠鼠", "小鼠", "学鼠", "硕鼠", "博鼠", "鼠导"];

export function levelName(level: number) {
  return `L${level} ${LEVEL_NAMES[level]}`;
}

// Reading time wherever it is shown: in hours from an hour on, else in minutes.
export function readTime(seconds: number) {
  return seconds >= 3600
    ? { n: Math.round(seconds / 360) / 10, unit: "小时" }
    : { n: Math.round(seconds / 60), unit: "分钟" };
}

// Badge tiers (design §8.8), as in "银徽章".
export const TIERS = ["bronze", "silver", "gold"] as const;
export type Tier = (typeof TIERS)[number];
export const TIER_NAMES: Record<Tier, string> = { gold: "金", silver: "银", bronze: "铜" };

// What someone is on the forum (design §6.4). Moderators and up are staff; the owner runs the system
// and may do whatever admins do.
export const ROLES = ["user", "moderator", "admin", "owner", "bot"] as const;
export type Role = (typeof ROLES)[number];
export const STAFF: Role[] = ["moderator", "admin", "owner"];

// Whether someone has what a level gives (design §6.6); moderators and up aren't held by levels.
export function reaches(user: { level: number; role: Role }, level: number) {
  return user.level >= level || STAFF.includes(user.role);
}

// What a member's Agent puts up takes L3 (design §6.7).
export const AGENT_POSTING_LEVEL = 3;

// In the groups, or no longer: frozen accounts only read (design §6.2).
export const MEMBER_STATUSES = ["member", "frozen"] as const;
export type MemberStatus = (typeof MEMBER_STATUSES)[number];

// Visits are counted by the Umami on the forum's server (design §12), on the real site only, so
// local, CI and staging pages never call it.
export const UMAMI = {
  site: "https://bbs.mousebaoyan.cn",
  origin: "https://umami.juniexd.cn",
  websiteId: "ebf04406-ab5c-4f96-9e38-584911473bb7",
};
