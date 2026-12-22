import { useEffect } from "react";
import { useBlocker, useLocation } from "react-router";
import { chooseDialog } from "~/components/ui/dialog";

type Loses = (from: string, to: string) => boolean;
type Save = () => Promise<boolean>;

// The pages without forum-layout.tsx, which holds the composer, and signing out, after which nothing
// can be saved.
export function outsideForum(_from: string, to: string) {
  return /^\/(admin|login|logout|oauth|unsubscribe)\b/.test(to);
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

async function mayLeave(from: string, to: string) {
  const losing = [...guards].filter((guard) => guard.loses(from, to));
  const saved = await Promise.all(losing.map(async (guard) => (await guard.save?.()) ?? false));
  if (saved.every(Boolean)) return true;
  const choice = await chooseDialog("有未保存的修改，离开后将丢失。", [
    { value: "", label: "继续编辑", variant: "ghost" },
    { value: "leave", label: "放弃修改并离开", variant: "destructive" },
  ]);
  return choice === "leave";
}

// In the root, for all of them: the router only heeds one blocker.
export function useLeaveQuestion() {
  const { pathname } = useLocation();
  const blocker = useBlocker(({ currentLocation, nextLocation }) =>
    [...guards].some((guard) => guard.loses(currentLocation.pathname, nextLocation.pathname)),
  );
  useEffect(() => {
    if (blocker.state !== "blocked") return undefined;
    // Another link may be clicked while something is being saved.
    const replaced = new AbortController();
    void (async () => {
      const leaves = await mayLeave(pathname, blocker.location.pathname);
      if (replaced.signal.aborted) return;
      if (leaves) blocker.proceed();
      else blocker.reset();
    })();
    return () => replaced.abort();
  }, [blocker, pathname]);
}
