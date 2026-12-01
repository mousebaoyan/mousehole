import { type ReactNode, useState } from "react";
import { useRevalidator } from "react-router";
import { browserApi } from "~/browser-api";
import { cn } from "~/cn";
import { Backdrop } from "~/components/backdrop";
import { AvatarFrame } from "~/components/frame";
import { ImagePlus, Lock, Sparkles } from "~/components/icons";
import { Button, buttonVariants } from "~/components/ui/button";
import { chooseDialog } from "~/components/ui/dialog";
import { toast } from "~/components/ui/toast";
import { UserAvatar } from "~/components/user-avatar";
import {
  BACKGROUND_OPACITY,
  BACKGROUND_PRESETS,
  type BackgroundPreset,
  BACKGROUNDS,
  type Frame,
  FRAME_LOOKS,
  frameMoves,
  FRAMES,
  frameUnlockLabel,
  type Look,
  movingLook,
  UPLOAD_LEVEL,
  UPLOAD_PRICE,
} from "../../server/modules/users/customization.ts";
import { BackgroundCropper, type Region } from "./background-cropper.tsx";
import type { TryOn } from "./settings-preview.tsx";

// One look to pick: a radio under a preview that moves only while pointed at or chosen. A locked
// one is tried on instead, in the live preview, and says what opens it.
function Tile({
  name,
  value,
  label,
  checked,
  lock,
  onPick,
  wide,
  children,
}: {
  name: string;
  value: string;
  label: string;
  checked: boolean;
  lock: { label: string | null; trying: boolean; onTry: () => void } | null;
  onPick: () => void;
  wide?: boolean;
  children: ReactNode;
}) {
  const box = cn(
    "relative w-full overflow-hidden rounded-lg border ring-primary ring-offset-2 ring-offset-card [--play:paused] group-hover/tile:[--play:running]",
    wide ? "aspect-[2/1]" : "aspect-square",
  );
  if (lock !== null) {
    return (
      <button
        type="button"
        aria-pressed={lock.trying}
        onClick={lock.onTry}
        className="group/tile flex min-w-0 flex-col items-center gap-1 text-xs"
      >
        <span
          className={cn(
            box,
            lock.trying
              ? "outline-2 outline-offset-2 outline-primary outline-dashed [--play:running]"
              : "*:not-last:opacity-55",
          )}
        >
          {children}
          <span className="absolute right-1 bottom-1 flex items-center gap-0.5 rounded-md bg-black/60 px-1 py-0.5 text-2xs leading-none font-medium whitespace-nowrap text-white">
            <Lock className="size-3 shrink-0" />
            {lock.label}
          </span>
        </span>
        <span className="truncate text-muted-foreground/60">{label}</span>
      </button>
    );
  }
  return (
    <label className="group/tile flex min-w-0 cursor-pointer flex-col items-center gap-1 text-xs">
      <input
        type="radio"
        name={name}
        value={value}
        defaultChecked={checked}
        onClick={onPick}
        className="peer sr-only"
      />
      <span
        className={cn(
          box,
          "peer-checked:ring-2 peer-checked:[--play:running] peer-focus-visible:ring-2",
        )}
      >
        {children}
      </span>
      <span className="truncate text-muted-foreground">{label}</span>
    </label>
  );
}

type Buy = (look: Look, price: number, what: string) => void;

// Disabled until the look is unlocked and there are coins enough; the balance is shown above the
// looks.
export function BuyButton({
  look,
  what,
  price,
  coins,
  locked,
  onBuy,
  children = "兑换",
}: {
  look: Look;
  what: string;
  price: number;
  coins: number;
  locked: boolean;
  onBuy: Buy;
  children?: ReactNode;
}) {
  return (
    <Button
      type="button"
      size="sm"
      disabled={locked || price > coins}
      onClick={() => onBuy(look, price, what)}
    >
      <Sparkles /> {children} · {price} 鼠币
    </Button>
  );
}

type Looks = {
  tryOn: TryOn | null;
  onTryOn: (tryOn: TryOn | null) => void;
  coins: number;
  onBuy: Buy;
};

// The look picked or tried on last: what opens it, and its moving version to see and to buy.
function LookDetail({
  look,
  name,
  lock,
  owned,
  tryOn,
  onTryOn,
  coins,
  onBuy,
}: Looks & { look: Look; name: string; lock: string | null; owned: boolean }) {
  const moving = movingLook(look);
  if (lock === null && moving === null) return null;
  const seeing =
    tryOn !== null && tryOn.moving && tryOn.look.kind === look.kind && tryOn.look.key === look.key;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg bg-muted/60 px-3 py-2 text-meta">
      <span className="mr-auto flex min-w-0 flex-col">
        <span className="font-medium">{name}</span>
        {lock !== null && (
          <span className="inline-flex items-center gap-1 text-muted-foreground">
            <Lock className="size-3.5 shrink-0" /> {lock}
          </span>
        )}
        {moving && owned && (
          <span className="inline-flex items-center gap-1 text-muted-foreground">
            <Sparkles className="size-3.5 shrink-0" /> 已兑换动态版
          </span>
        )}
      </span>
      {moving && !owned && (
        <span className="flex items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-pressed={seeing}
            onClick={() =>
              onTryOn(
                seeing ? (lock === null ? null : { look, moving: false }) : { look, moving: true },
              )
            }
          >
            {seeing ? "查看静态版" : "查看动态版"}
          </Button>
          <BuyButton
            look={look}
            what={`「${name}」的动态版`}
            price={moving.price}
            coins={coins}
            locked={lock !== null}
            onBuy={onBuy}
          />
        </span>
      )}
    </div>
  );
}

type BackgroundUrls = { card_url: string; profile_url: string };

// As the upload takes a region: "x,y,width,height".
function region(r: Region) {
  return `${r.left},${r.top},${r.width},${r.height}`;
}

// The presets, their own picture once uploaded, and none. Uploading happens at once, as an avatar
// does; the field is keyed by what is saved, so it starts again with the new picture chosen.
export function BackgroundField({
  background,
  opacity,
  urls,
  unlocked,
  owned,
  ...looks
}: Looks & {
  background: string | null;
  opacity: number;
  urls: BackgroundUrls | null;
  unlocked: { backgrounds: string[]; upload: boolean };
  owned: string[];
}) {
  const { revalidate } = useRevalidator();
  const [picked, setPicked] = useState<{ file: File; url: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [focus, setFocus] = useState(BACKGROUNDS.find((key) => key === background) ?? null);
  const { tryOn, onTryOn } = looks;

  function close() {
    if (picked) URL.revokeObjectURL(picked.url);
    setPicked(null);
  }

  async function upload(regions: Record<"card" | "profile", Region>) {
    if (!picked) return;
    setBusy(true);
    const res = await browserApi.me.background.$put({
      form: { file: picked.file, card: region(regions.card), profile: region(regions.profile) },
    });
    setBusy(false);
    if (!res.ok) {
      toast((await res.json()).error.message);
      return;
    }
    close();
    toast("背景已更换");
    await revalidate();
  }

  // Picking one puts away what was tried on here.
  function pick(key: BackgroundPreset | null) {
    setFocus(key);
    if (tryOn?.look.kind === "background") onTryOn(null);
  }

  return (
    // How strongly it shows only matters with one, so it hides while none is picked.
    <fieldset className="flex flex-col gap-1.5 text-sm [&:has([name=background][value='']:checked)_[data-opacity]]:hidden">
      <legend className="font-medium">背景</legend>
      <div className="mt-1.5 grid grid-cols-3 gap-x-2 gap-y-2.5 sm:grid-cols-4 lg:grid-cols-3">
        <Tile
          name="background"
          value=""
          label="不使用"
          checked={background === null}
          lock={null}
          onPick={() => pick(null)}
          wide
        >
          <span className="absolute inset-0 bg-muted" />
        </Tile>
        {BACKGROUNDS.map((key) => (
          <Tile
            key={key}
            name="background"
            value={key}
            label={BACKGROUND_PRESETS[key].name}
            checked={background === key}
            lock={
              unlocked.backgrounds.includes(key) || background === key
                ? null
                : {
                    label: `L${BACKGROUND_PRESETS[key].level}`,
                    trying: tryOn?.look.kind === "background" && tryOn.look.key === key,
                    onTry: () => {
                      setFocus(key);
                      onTryOn({ look: { kind: "background", key }, moving: false });
                    },
                  }
            }
            onPick={() => pick(key)}
            wide
          >
            <Backdrop background={{ preset: key, moving: owned.includes(key) }} place="card" />
          </Tile>
        ))}
        {urls && (
          <Tile
            name="background"
            value="custom"
            label="我的图片"
            checked={background === "custom"}
            lock={null}
            onPick={() => pick(null)}
            wide
          >
            <Backdrop background={urls} place="card" />
          </Tile>
        )}
      </div>
      <label data-opacity className="mt-1 flex items-center gap-2 text-meta text-muted-foreground">
        <span className="mr-1 text-sm text-foreground">浓淡</span>
        淡
        <input
          type="range"
          name="background_opacity"
          aria-label="背景浓淡"
          min={BACKGROUND_OPACITY.min}
          max={BACKGROUND_OPACITY.max}
          step={5}
          defaultValue={opacity}
          className="min-w-0 flex-1 accent-primary"
        />
        浓
      </label>
      {focus && (
        <LookDetail
          {...looks}
          look={{ kind: "background", key: focus }}
          name={BACKGROUND_PRESETS[focus].name}
          lock={
            unlocked.backgrounds.includes(focus) ? null : `L${BACKGROUND_PRESETS[focus].level} 解锁`
          }
          owned={owned.includes(focus)}
        />
      )}
      <div className="mt-1 flex flex-wrap gap-2">
        <label
          className={buttonVariants({
            variant: "outline",
            size: "sm",
            className: "cursor-pointer has-disabled:pointer-events-none has-disabled:opacity-50",
          })}
        >
          <ImagePlus /> {urls ? "重新上传图片" : "上传图片"}
          <input
            type="file"
            accept="image/*"
            disabled={!unlocked.upload}
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) setPicked({ file, url: URL.createObjectURL(file) });
            }}
            className="sr-only"
          />
        </label>
        {unlocked.upload && !owned.includes("custom") && (
          <BuyButton
            look={{ kind: "background", key: "custom" }}
            what="上传动图"
            price={UPLOAD_PRICE}
            coins={looks.coins}
            locked={false}
            onBuy={looks.onBuy}
          >
            兑换动图
          </BuyButton>
        )}
      </div>
      <span className="text-meta text-muted-foreground">
        {!unlocked.upload
          ? `L${UPLOAD_LEVEL} 解锁上传图片`
          : owned.includes("custom")
            ? "支持动图"
            : "动图仅显示第一帧"}
      </span>
      {picked && (
        <BackgroundCropper url={picked.url} busy={busy} onCancel={close} onDone={upload} />
      )}
    </fieldset>
  );
}

// What a frame not opened yet says opens it.
function frameLock(frame: Frame) {
  const { unlock } = FRAME_LOOKS[frame];
  if ("level" in unlock) return `L${unlock.level} 解锁`;
  if ("badge" in unlock) return `获得「${unlock.by}」徽章后解锁`;
  return "gold" in unlock ? "获得任意金徽章后解锁" : "获得对应的活动徽章后解锁";
}

// Each frame round their own avatar.
export function FrameField({
  frame,
  unlocked,
  owned,
  me,
  ...looks
}: Looks & {
  frame: string | null;
  unlocked: string[];
  owned: string[];
  me: { id: number; display_name: string; avatar_url: string | null };
}) {
  const [focus, setFocus] = useState(FRAMES.find((key) => key === frame) ?? null);
  const { tryOn, onTryOn } = looks;

  function pick(key: Frame | null) {
    setFocus(key);
    if (tryOn?.look.kind === "frame") onTryOn(null);
  }

  return (
    <fieldset className="flex flex-col gap-1.5 text-sm">
      <legend className="font-medium">头像框</legend>
      <div className="mt-1.5 grid grid-cols-4 gap-x-2 gap-y-2.5 sm:grid-cols-5 lg:grid-cols-4">
        <Tile
          name="frame"
          value=""
          label="不使用"
          checked={frame === null}
          lock={null}
          onPick={() => pick(null)}
        >
          <span className="absolute inset-0 flex items-center justify-center">
            <UserAvatar user={me} className="size-[52%]" />
          </span>
        </Tile>
        {FRAMES.map((key) => (
          <Tile
            key={key}
            name="frame"
            value={key}
            label={FRAME_LOOKS[key].name}
            checked={frame === key}
            lock={
              unlocked.includes(key) || frame === key
                ? null
                : {
                    label: frameUnlockLabel(key),
                    trying: tryOn?.look.kind === "frame" && tryOn.look.key === key,
                    onTry: () => {
                      setFocus(key);
                      onTryOn({ look: { kind: "frame", key }, moving: false });
                    },
                  }
            }
            onPick={() => pick(key)}
          >
            <span className="absolute inset-0 flex items-center justify-center">
              <span className="relative size-[52%]">
                <UserAvatar user={me} className="size-full" />
                <AvatarFrame frame={{ key, moving: frameMoves(key, owned.includes(key)) }} />
              </span>
            </span>
          </Tile>
        ))}
      </div>
      {focus && (
        <LookDetail
          {...looks}
          look={{ kind: "frame", key: focus }}
          name={FRAME_LOOKS[focus].name}
          lock={unlocked.includes(focus) ? null : frameLock(focus)}
          owned={owned.includes(focus)}
        />
      )}
    </fieldset>
  );
}

// Asks first; false when they think better of it or it fails, which a toast says.
export async function buyLook(look: Look, price: number, what: string) {
  const choice = await chooseDialog(`使用 ${price} 鼠币兑换${what}？兑换后永久有效。`, [
    { value: "", label: "取消", variant: "ghost" },
    { value: "buy", label: "兑换", variant: "default" },
  ]);
  if (choice !== "buy") return false;
  const res = await browserApi.me.looks.$post({ json: look });
  if (!res.ok) toast((await res.json()).error.message);
  return res.ok;
}
