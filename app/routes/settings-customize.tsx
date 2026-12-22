import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Link, useFetcher, useRevalidator } from "react-router";
import { cn } from "~/cn";
import { TIER_STYLES } from "~/components/badge-chip";
import { EmojiButton } from "~/components/emoji-button";
import { Field } from "~/components/form-parts";
import { ArrowDown, ArrowUp, Award, Check, ChevronRight, Coins, Plus, X } from "~/components/icons";
import { Button } from "~/components/ui/button";
import { Dialog } from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Select } from "~/components/ui/select";
import { Textarea } from "~/components/ui/textarea";
import { toast } from "~/components/ui/toast";
import type { FullProfile } from "~/components/user-card";
import { stamp } from "~/time";
import {
  DEFAULT_THEME_NAME,
  type Look,
  PINS_MAX,
  SHOWCASE_MAX,
  SHOWN_BADGES,
  STATUS_MAX,
  THEME_NAMES,
  THEMES,
} from "../../server/modules/users/customization.ts";
import { BackgroundField, buyLook, FrameField } from "./settings-looks.tsx";
import { LookPreview, type TryOn } from "./settings-preview.tsx";
import type { loader as settingsLoader } from "./settings.tsx";
import type { loader as userLoader } from "./user.tsx";
import type { Tier } from "../../server/platform/site.ts";

// The settings page's 个性化 section (design §8.16).

// A value of the settings form kept by a control of its own, in a hidden input. Like a native
// field, it tells the form when it changes and goes back to where it started when the form is
// reset.
function useFormValue<T>(initial: T) {
  const [value, setValue] = useState(initial);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const form = input.current?.form;
    if (!form) return undefined;
    const reset = () => setValue(initial);
    form.addEventListener("reset", reset);
    return () => form.removeEventListener("reset", reset);
  }, [initial]);
  function change(next: T) {
    // The hidden input has to hold the new value before the form looks at it.
    flushSync(() => setValue(next));
    input.current?.dispatchEvent(new Event("input", { bubbles: true }));
  }
  return { value, change, input };
}

type Badge = { id: number; name: string; tier: Tier };

// The badges on their card: the best ones unless they pick, in the order picked; picking none
// shows none. Sent as "auto" or the IDs.
function ShownBadgesField({ badges, shown }: { badges: Badge[]; shown: number[] | null }) {
  const { value, change, input } = useFormValue(shown);
  return (
    <div className="flex flex-col gap-1.5 text-sm">
      <span className="font-medium">展示徽章</span>
      <input
        ref={input}
        type="hidden"
        name="shown_badges"
        value={value === null ? "auto" : value.join(",")}
      />
      <Select
        aria-label="展示徽章"
        value={value === null ? "auto" : "pick"}
        onValueChange={(mode) => change(mode === "auto" ? null : (shown ?? []))}
        options={[
          { value: "auto", label: "自动选择" },
          { value: "pick", label: "自己选择" },
        ]}
      />
      {value !== null &&
        (badges.length === 0 ? (
          <span className="text-meta text-muted-foreground">暂无徽章</span>
        ) : (
          <>
            <div className="mt-1 flex flex-wrap gap-1.5">
              {badges.map((b) => {
                const at = value.indexOf(b.id);
                return (
                  <button
                    key={b.id}
                    type="button"
                    aria-pressed={at >= 0}
                    disabled={at < 0 && value.length >= SHOWN_BADGES}
                    onClick={() =>
                      change(at >= 0 ? value.filter((id) => id !== b.id) : [...value, b.id])
                    }
                    className={cn(
                      "inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium ring-offset-2 ring-offset-card disabled:opacity-40",
                      TIER_STYLES[b.tier],
                      at >= 0 && "ring-2 ring-current",
                    )}
                  >
                    {at >= 0 ? (
                      <span className="flex size-3.5 items-center justify-center rounded-full bg-current">
                        <span className="text-[0.625rem] text-card tabular-nums">{at + 1}</span>
                      </span>
                    ) : (
                      <Award className="size-3.5" aria-hidden />
                    )}
                    {b.name}
                  </button>
                );
              })}
            </div>
            <span className="text-meta text-muted-foreground">最多展示 {SHOWN_BADGES} 枚</span>
          </>
        ))}
    </div>
  );
}

// One swatch per theme, in its own colour; the site's own sea teal is no theme.
function ThemeField({ theme }: { theme: string | null }) {
  return (
    <fieldset className="flex flex-col gap-1.5 text-sm">
      <legend className="font-medium">主题色</legend>
      <div className="mt-1.5 grid grid-cols-9 gap-1 sm:flex sm:gap-2.5">
        {[
          { key: "", name: DEFAULT_THEME_NAME },
          ...THEMES.map((key) => ({ key, name: THEME_NAMES[key] })),
        ].map((t) => (
          <label
            key={t.key}
            className={cn(
              "flex cursor-pointer flex-col items-center gap-1",
              t.key && `theme-${t.key}`,
            )}
          >
            <input
              type="radio"
              name="theme"
              value={t.key}
              defaultChecked={(theme ?? "") === t.key}
              className="peer sr-only"
            />
            <span className="flex size-7 items-center justify-center rounded-full bg-primary text-primary-foreground sm:size-9 ring-primary ring-offset-2 ring-offset-card peer-checked:ring-2 peer-focus-visible:ring-2 [&>svg]:hidden peer-checked:[&>svg]:block">
              <Check className="size-4" />
            </span>
            <span className="text-xs text-muted-foreground">{t.name}</span>
          </label>
        ))}
      </div>
      <span className="text-meta text-muted-foreground">用于你的资料卡和个人主页</span>
    </fieldset>
  );
}

// When a status clears by itself, from now. One already set keeps its time unless changed.
const CLEARS = [
  { value: "never", label: "不清除" },
  { value: "today", label: "今天结束后清除" },
  { value: "3d", label: "3 天后清除" },
  { value: "7d", label: "一周后清除" },
];

export const DEFAULT_STATUS_EMOJI = "💬";

function StatusField({
  status,
  now,
}: {
  status: { emoji: string; text: string; until: number | null } | null;
  now: number;
}) {
  const {
    value: emoji,
    change: setEmoji,
    input,
  } = useFormValue(status?.emoji ?? DEFAULT_STATUS_EMOJI);
  return (
    <div className="flex flex-col gap-1.5 text-sm">
      <span className="font-medium">状态</span>
      <input ref={input} type="hidden" name="status_emoji" value={emoji} />
      <input type="hidden" name="status_was" value={status?.until ?? ""} />
      <div className="flex flex-wrap gap-2">
        <div className="flex min-w-0 flex-1 basis-56 gap-1.5">
          <EmojiButton label="状态的表情" onSelect={setEmoji}>
            <span className="text-lg leading-none">{emoji}</span>
          </EmojiButton>
          <Input
            name="status_text"
            aria-label="状态"
            defaultValue={status?.text ?? ""}
            maxLength={STATUS_MAX}
            placeholder="例如：夏令营冲刺中"
          />
        </div>
        <Select
          name="status_until"
          aria-label="自动清除"
          defaultValue={status?.until ? "keep" : "never"}
          options={[
            ...(status?.until
              ? [{ value: "keep", label: `${stamp(status.until, now)} 清除` }]
              : []),
            ...CLEARS,
          ]}
          className="w-36 shrink-0 max-sm:flex-1"
        />
      </div>
      <span className="text-meta text-muted-foreground">显示在你的名字旁边</span>
    </div>
  );
}

type Pin = { id: number; title: string };

// The threads on their page, in order: moved up and down, taken off, or added from their own.
function PinsField({ pins, userId }: { pins: Pin[]; userId: number }) {
  const { value, change, input } = useFormValue(pins);
  const dialog = useRef<HTMLDialogElement>(null);
  const [picking, setPicking] = useState(false);
  function move(at: number, by: number) {
    const next = [...value];
    [next[at], next[at + by]] = [next[at + by], next[at]];
    change(next);
  }
  function open() {
    setPicking(true);
    dialog.current?.showModal();
  }
  return (
    <div className="flex flex-col gap-1.5 text-sm">
      <span className="font-medium">代表作</span>
      <input ref={input} type="hidden" name="pins" value={value.map((p) => p.id).join(",")} />
      {value.length > 0 && (
        <ol className="flex flex-col divide-y rounded-xl border">
          {value.map((p, i) => (
            <li key={p.id} className="flex items-center gap-1 py-1 pr-1 pl-3">
              <span className="w-4 shrink-0 text-xs text-muted-foreground tabular-nums">
                {i + 1}
              </span>
              <Link to={`/t/${p.id}`} className="min-w-0 flex-1 truncate hover:text-link">
                {p.title}
              </Link>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="上移"
                disabled={i === 0}
                onClick={() => move(i, -1)}
              >
                <ArrowUp />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="下移"
                disabled={i === value.length - 1}
                onClick={() => move(i, 1)}
              >
                <ArrowDown />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="移除"
                onClick={() => change(value.filter((q) => q.id !== p.id))}
              >
                <X />
              </Button>
            </li>
          ))}
        </ol>
      )}
      {value.length < PINS_MAX && (
        <Button type="button" variant="outline" size="sm" className="self-start" onClick={open}>
          <Plus /> 添加代表作
        </Button>
      )}
      <span className="text-meta text-muted-foreground">
        选择自己的帖子展示在个人主页上，最多 {PINS_MAX} 个
      </span>
      <Dialog
        ref={dialog}
        onClose={() => setPicking(false)}
        className="w-[min(28rem,calc(100%-2rem))]"
      >
        <h2 className="font-semibold">添加代表作</h2>
        {picking && (
          <ul className="-mx-2 mt-3 max-h-[60svh] overflow-y-auto">
            <ThreadChoices
              userId={userId}
              cursor={null}
              chosen={value}
              onPick={(thread) => {
                change([...value, thread]);
                if (value.length + 1 >= PINS_MAX) dialog.current?.close();
              }}
            />
          </ul>
        )}
        <div className="mt-4 flex justify-end">
          <Button type="button" variant="ghost" onClick={() => dialog.current?.close()}>
            完成
          </Button>
        </div>
      </Dialog>
    </div>
  );
}

// Their own threads a page at a time, the next page loading when asked, as the user page lists
// them.
function ThreadChoices({
  userId,
  cursor,
  chosen,
  onPick,
}: {
  userId: number;
  cursor: string | null;
  chosen: Pin[];
  onPick: (thread: Pin) => void;
}) {
  const { load, data, state } = useFetcher<typeof userLoader>();
  const [more, setMore] = useState(false);
  const href = `/u/${userId}${cursor === null ? "" : `?cursor=${cursor}`}`;
  useEffect(() => {
    void load(href);
  }, [load, href]);
  if (!data?.threads) {
    return (
      <li className="px-2 py-6 text-center text-meta text-muted-foreground">
        {state === "loading" ? "加载中…" : "暂无帖子"}
      </li>
    );
  }
  if (cursor === null && data.threads.length === 0) {
    return (
      <li className="px-2 py-6 text-center text-meta text-muted-foreground">
        暂无可选的帖子，匿名帖子不可选
      </li>
    );
  }
  const full = chosen.length >= PINS_MAX;
  return (
    <>
      {data.threads.map((t) => {
        const picked = chosen.some((p) => p.id === t.id);
        return (
          <li key={t.id}>
            <button
              type="button"
              disabled={picked || full}
              onClick={() => onPick({ id: t.id, title: t.title })}
              className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-sm hover:bg-accent disabled:pointer-events-none"
            >
              <span
                className={cn(
                  "min-w-0 flex-1 truncate",
                  (picked || full) && "text-muted-foreground",
                )}
              >
                {t.title}
              </span>
              {picked && <Check className="size-4 shrink-0 text-success" />}
            </button>
          </li>
        );
      })}
      {data.next_cursor !== null &&
        (more ? (
          <ThreadChoices
            userId={userId}
            cursor={data.next_cursor}
            chosen={chosen}
            onPick={onPick}
          />
        ) : (
          <li className="py-2 text-center">
            <button
              type="button"
              onClick={() => setMore(true)}
              className="text-meta text-muted-foreground hover:text-foreground"
            >
              加载更多
            </button>
          </li>
        ))}
    </>
  );
}

function ShowcaseField({ showcase }: { showcase: string | null }) {
  return (
    <Field label="展柜" hint="显示在个人主页上，支持 Markdown，不显示图片">
      <Textarea
        name="showcase"
        defaultValue={showcase ?? ""}
        maxLength={SHOWCASE_MAX}
        placeholder="介绍你的方向、经历和去向"
        className="min-h-28"
      />
    </Field>
  );
}

type Settings = Exclude<Awaited<ReturnType<typeof settingsLoader>>, Response>["settings"];

// The section itself: the looks, and the preview of them beside, sharing what is tried on. A
// moving look bought is worn once saved, as any other change here; it is the one picked.
export function Customize({
  settings,
  profile,
  me,
  now,
}: {
  settings: Settings;
  profile: FullProfile | null;
  me: { id: number; display_name: string; avatar_url: string | null } | null;
  now: number;
}) {
  const [tryOn, setTryOn] = useState<TryOn | null>(null);
  const { revalidate } = useRevalidator();

  async function buy(look: Look, price: number, what: string) {
    if (!(await buyLook(look, price, what))) return;
    setTryOn(null);
    const worn = look.kind === "frame" ? settings.frame : settings.background;
    toast(
      look.key === "custom"
        ? "兑换成功，现在可以上传动图"
        : `已兑换${what}${worn === look.key ? "" : "，保存后生效"}`,
    );
    await revalidate();
  }

  const looks = { tryOn, onTryOn: setTryOn, coins: settings.coins, onBuy: buy };
  return (
    <div className="lg:grid lg:grid-cols-[minmax(0,1fr)_18rem] lg:items-start lg:gap-6">
      {profile && (
        <LookPreview
          profile={profile}
          settings={settings}
          tryOn={tryOn}
          className="lg:order-last"
        />
      )}
      <div className="flex flex-col gap-5 max-lg:mt-3">
        <StatusField status={settings.user_status} now={now} />
        <p className="flex items-center gap-1.5 rounded-lg bg-muted/60 px-3 py-2 text-meta text-muted-foreground">
          <Coins className="size-4" />
          我的鼠币
          <span className="font-semibold text-foreground tabular-nums">{settings.coins}</span>
          <Link to="/coins" className="ml-auto inline-flex items-center hover:text-foreground">
            明细
            <ChevronRight className="size-4" />
          </Link>
        </p>
        <BackgroundField
          key={`${settings.background}:${settings.background_urls?.card_url}`}
          {...looks}
          background={settings.background}
          opacity={settings.background_opacity}
          urls={settings.background_urls}
          unlocked={settings.unlocked}
          owned={settings.owned.backgrounds}
        />
        {me && (
          <FrameField
            key={settings.frame}
            {...looks}
            frame={settings.frame}
            unlocked={settings.unlocked.frames}
            owned={settings.owned.frames}
            me={me}
          />
        )}
        <ThemeField theme={settings.theme} />
        <ShownBadgesField badges={settings.badges} shown={settings.shown_badge_ids} />
        {me && <PinsField pins={settings.pins} userId={me.id} />}
        <ShowcaseField showcase={settings.showcase} />
      </div>
    </div>
  );
}
