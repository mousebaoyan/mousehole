import { createContext, useEffect, useRef } from "react";
import { type Location, useBlocker, useLocation } from "react-router";
import { chooseDialog } from "~/components/ui/dialog";

type Loses = (from: string, to: string) => boolean;
type Save = () => Promise<boolean>;

// The pages without forum-layout.tsx, which holds the composer, and signing out, after which nothing
// can be saved.
export function outsideForum(_from: string, to: string) {
  return /^\/(admin|login|logout|oauth|unsubscribe|who)\b/.test(to);
}

// One for each thing unsaved on the page now.
const guards = new Set<{ loses: Loses; save?: Save }>();

// Asks before what is `unsaved` is lost by a navigation, which `loses` tells by the paths; a
// function that stays the same. What `save` can still save first is not asked about.
export function useLeaveGuard(unsaved: boolean, loses: Loses, save?: Save) {
  useEffect(() => {
    if (!unsaved) return undefined;
    const guard = { loses, save };
    guards.add(guard);
    return () => {
      guards.delete(guard);
    };
  }, [unsaved, loses, save]);
}

// Asks before what is `unsaved` is lost by closing or reloading the tab.
export function useCloseGuard(unsaved: boolean) {
  useEffect(() => {
    if (!unsaved) return undefined;
    // Browsers ask in their own words; Chrome before 119 goes by returnValue instead.
    const ask = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "unsaved";
    };
    addEventListener("beforeunload", ask);
    return () => removeEventListener("beforeunload", ask);
  }, [unsaved]);
}

function asked() {
  return chooseDialog("有未保存的修改，离开后将丢失。", [
    { value: "", label: "继续编辑", variant: "ghost" },
    { value: "leave", label: "放弃修改并离开", variant: "destructive" },
  ]);
}

// True from the click on a link that loses something until its page is there, or it is called off:
// what was saved for it stays as it is.
export const LeavingContext = createContext(false);

// In the root, for all of them: the router only heeds one blocker. Returns whether one is on its way.
export function useLeaveQuestion() {
  const { pathname } = useLocation();
  const latest = useRef<Location>(undefined);
  const blocker = useBlocker(({ currentLocation, nextLocation }) => {
    latest.current = nextLocation;
    return [...guards].some((guard) =>
      guard.loses(currentLocation.pathname, nextLocation.pathname),
    );
  });
  useEffect(() => {
    if (blocker.state !== "blocked") return undefined;
    const ended = new AbortController();
    void (async () => {
      const losing = [...guards].filter((g) => g.loses(pathname, blocker.location.pathname));
      const saved = await Promise.all(losing.map(async (g) => (await g.save?.()) ?? false));
      // Another page may have been gone to meanwhile, and be loading.
      const wanted = () => !ended.signal.aborted && latest.current === blocker.location;
      const leaves = wanted() && (saved.every(Boolean) || (await asked()) === "leave") && wanted();
      if (ended.signal.aborted) return;
      if (leaves) blocker.proceed();
      else blocker.reset();
    })();
    return () => ended.abort();
  }, [blocker, pathname]);
  return blocker.state !== "unblocked";
}
