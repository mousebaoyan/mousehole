import { STAFF, type Role, type Tier } from "../../platform/site.ts";

// What people can make their card and page look like (design §8.16). Pages import this too, so
// it holds only constants and what follows from them; the database keeps the keys.

// Looks unlocked by level are open to moderators and admins, as levels' permissions are.
export function reaches(user: { level: number; role: Role }, level: number) {
  return user.level >= level || STAFF.includes(user.role);
}

// Accent colours besides the site's own sea teal, which is no theme at all. app.css has them.
export const THEMES = [
  "apricot",
  "ink",
  "sakura",
  "sky",
  "wisteria",
  "vermilion",
  "graphite",
] as const;
export type Theme = (typeof THEMES)[number];
export const THEME_NAMES: Record<Theme, string> = {
  apricot: "杏黄",
  ink: "墨绿",
  sakura: "樱粉",
  sky: "天蓝",
  wisteria: "紫藤",
  vermilion: "朱红",
  graphite: "石墨",
};
export const DEFAULT_THEME_NAME = "海青";

// What moderators clear when it isn't fit to show.
export const CLEARABLE = ["background", "status", "showcase"] as const;
export type Clearable = (typeof CLEARABLE)[number];

// The most badges a card shows, picked or by the default rule (design §8.8).
export const SHOWN_BADGES = 3;
export const STATUS_MAX = 30;
export const PINS_MAX = 6;
export const SHOWCASE_MAX = 1000;

// Backgrounds drawn by app/components/backdrop.tsx: the level each opens at, still, and what
// its moving version costs in coins (design §8.16); paper has none.
export const BACKGROUNDS = [
  "mist",
  "paper",
  "waves",
  "sunrise",
  "stars",
  "aurora",
  "shimmer",
  "gilded",
] as const;
export type BackgroundPreset = (typeof BACKGROUNDS)[number];
export const BACKGROUND_PRESETS: Record<
  BackgroundPreset,
  { name: string; level: number; price: number | null }
> = {
  mist: { name: "晨雾", level: 0, price: 14 },
  paper: { name: "纸笺", level: 0, price: null },
  waves: { name: "海浪", level: 1, price: 20 },
  sunrise: { name: "日出", level: 2, price: 30 },
  stars: { name: "星空", level: 3, price: 40 },
  aurora: { name: "极光", level: 3, price: 40 },
  shimmer: { name: "流光", level: 4, price: 60 },
  gilded: { name: "鎏金", level: 5, price: 90 },
};

// One's own picture, from this level; animated ones once its moving version is bought.
export const UPLOAD_LEVEL = 3;
export const UPLOAD_PRICE = 60;

// Animated avatars once bought, open to all as uploading an avatar is; they show everywhere, so
// only so large.
export const MOVING_AVATAR_PRICE = 60;
export const MOVING_AVATAR_MAX = 200 * 1024;

// What an uploaded picture is cut into, each covering all it lies under: a square one for the card
// and for the page on phones, both about as wide as tall, and a wide one for the page on wider
// screens. Still pictures at about twice the size they show at; animated ones smaller, and only so
// large.
export const BACKGROUND_CROPS = {
  card: {
    ratio: 1,
    label: "方形 1:1",
    still: { width: 800, height: 800 },
    moving: { width: 400, height: 400 },
    movingMax: 800 * 1024,
  },
  profile: {
    ratio: 3,
    label: "横版 3:1",
    still: { width: 1200, height: 400 },
    moving: { width: 900, height: 300 },
    movingMax: 1024 * 1024,
  },
};

// How strongly a background shows, in percent: fainter lets the text on it read more easily.
export const BACKGROUND_OPACITY = { min: 20, max: 100 };

// Avatar frames drawn by app/components/frame.tsx, and what opens each: a level, a badge, any gold
// badge, or an event badge an admin gave the frame to. Those of badges move; those of levels stand
// still unless their moving version is bought, which teal has none of.
export const FRAMES = [
  "teal",
  "apricot",
  "flow",
  "breath",
  "laurel",
  "sprout",
  "gilt",
  "trophy",
  "wreath",
  "confetti",
  "medal",
] as const;
export type Frame = (typeof FRAMES)[number];
export const EVENT_FRAMES = ["trophy", "wreath", "confetti", "medal"] as const;

// `by` is what a locked one says opens it.
type Unlock =
  | { level: number; price: number | null }
  | { badge: string; by: string }
  | { gold: true }
  | { event: true };
export const FRAME_LOOKS: Record<Frame, { name: string; unlock: Unlock }> = {
  teal: { name: "青环", unlock: { level: 1, price: null } },
  apricot: { name: "杏环", unlock: { level: 2, price: 20 } },
  flow: { name: "流转", unlock: { level: 3, price: 40 } },
  breath: { name: "呼吸", unlock: { level: 4, price: 60 } },
  laurel: { name: "桂冠", unlock: { level: 5, price: 90 } },
  sprout: { name: "新芽", unlock: { badge: "seed", by: "种子用户" } },
  gilt: { name: "金边", unlock: { gold: true } },
  trophy: { name: "奖杯", unlock: { event: true } },
  wreath: { name: "花环", unlock: { event: true } },
  confetti: { name: "彩带", unlock: { event: true } },
  medal: { name: "纪念章", unlock: { event: true } },
};

// The short label on a locked frame's tile: its level, if a level opens it. The badges opening
// the others take too many words for the tile; it says them once picked.
export function frameUnlockLabel(frame: Frame) {
  const { unlock } = FRAME_LOOKS[frame];
  return "level" in unlock ? `L${unlock.level}` : null;
}

// Which frames someone may pick, given the badges they have.
export function unlockedFrames(
  user: { level: number; role: Role },
  badges: { slug: string | null; tier: Tier; frame: string | null }[],
) {
  return FRAMES.filter((key) => {
    const { unlock } = FRAME_LOOKS[key];
    if ("level" in unlock) return reaches(user, unlock.level);
    if ("badge" in unlock) return badges.some((b) => b.slug === unlock.badge);
    if ("gold" in unlock) return badges.some((b) => b.tier === "gold");
    return badges.some((b) => b.frame === key);
  });
}

export function frameMoves(frame: Frame, bought: boolean) {
  return bought || !("level" in FRAME_LOOKS[frame].unlock);
}

// A look to buy the moving version of; "custom" is their own picture.
export type Look =
  | { kind: "background"; key: BackgroundPreset | "custom" }
  | { kind: "frame"; key: Frame }
  | { kind: "avatar"; key: "custom" };

// What its moving version costs and the level opening the look, if it has one.
export function movingLook(look: Look) {
  if (look.kind === "avatar") return { level: 0, price: MOVING_AVATAR_PRICE };
  if (look.kind === "frame") {
    const { unlock } = FRAME_LOOKS[look.key];
    return "level" in unlock ? priced(unlock) : null;
  }
  return look.key === "custom"
    ? { level: UPLOAD_LEVEL, price: UPLOAD_PRICE }
    : priced(BACKGROUND_PRESETS[look.key]);
}

function priced({ level, price }: { level: number; price: number | null }) {
  return price === null ? null : { level, price };
}
