import { useNavigate } from "react-router";
import { cn } from "~/cn";
import { Bell, BellOff, BellRing, Bookmark, Check } from "~/components/icons";
import { Dropdown, menuItem } from "~/components/disclosure";
import { Button, buttonVariants } from "~/components/ui/button";
import { useMe } from "~/forum";
import { browserApi } from "~/browser-api";
import { loginPath } from "~/login";
import { answered, useSavedValue } from "~/requests";
import { NOTIFY_LEVELS, type NotifyLevel } from "../../server/modules/threads/types.ts";

// `shown` is what the button says while the level is chosen.
const LEVELS = {
  watching: { label: "关注", shown: "已关注", note: "有新回复时通知", icon: BellRing },
  normal: { label: "普通", shown: "关注", note: "回复我、@我时通知", icon: Bell },
  muted: { label: "静音", shown: "已静音", note: "不接收任何通知", icon: BellOff },
} satisfies Record<NotifyLevel, object>;

// Guests are sent to log in.
export function BookmarkButton({ threadId, initial }: { threadId: number; initial: boolean }) {
  const me = useMe();
  const navigate = useNavigate();
  const { value, save } = useSavedValue(initial, (bookmarked) => {
    const param = { id: String(threadId) };
    const { bookmark } = browserApi.threads[":id"];
    return answered(bookmarked ? bookmark.$put({ param }) : bookmark.$delete({ param }));
  });
  return (
    <Button
      size="lg"
      variant="outline"
      aria-pressed={value}
      onClick={() => {
        if (me) save(!value);
        else void navigate(loginPath(location));
      }}
    >
      <Bookmark className={cn(value && "fill-brand text-brand")} /> {value ? "已收藏" : "收藏"}
    </Button>
  );
}

// How closely the reader follows the thread, which decides what they are notified of. Guests
// are sent to log in.
export function NotifyButton({ threadId, initial }: { threadId: number; initial: NotifyLevel }) {
  const me = useMe();
  const navigate = useNavigate();
  const { value, save } = useSavedValue(initial, (level) => {
    const param = { id: String(threadId) };
    return answered(browserApi.threads[":id"].subscription.$put({ param, json: { level } }));
  });
  const { label, shown, icon: Icon } = LEVELS[value];
  const trigger = (
    <>
      <Icon className={cn(value === "watching" && "text-brand")} /> {shown}
    </>
  );
  if (!me) {
    return (
      <Button size="lg" variant="outline" onClick={() => void navigate(loginPath(location))}>
        {trigger}
      </Button>
    );
  }
  return (
    <Dropdown
      label={`关注级别：${label}`}
      triggerClassName={buttonVariants({ size: "lg", variant: "outline" })}
      trigger={trigger}
    >
      {(close) =>
        NOTIFY_LEVELS.map((level) => {
          const l = LEVELS[level];
          return (
            <button
              key={level}
              type="button"
              className={cn(menuItem, "items-start")}
              onClick={() => {
                close();
                if (level !== value) save(level);
              }}
            >
              <l.icon className="mt-0.5" />
              <span className="flex-1">
                <span className="block font-medium">{l.label}</span>
                <span className="block text-xs text-muted-foreground">{l.note}</span>
              </span>
              {level === value && <Check className="mt-0.5" />}
            </button>
          );
        })
      }
    </Dropdown>
  );
}
