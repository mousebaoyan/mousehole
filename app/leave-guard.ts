import { useEffect } from "react";
import { useBlocker } from "react-router";
import { chooseDialog } from "~/components/ui/dialog";

type Loses = (from: string, to: string) => boolean;

// One for each thing unsaved on the page now.
const guards = new Set<{ loses: Loses }>();

// Asks before what is `unsaved` is lost, by a navigation that `loses` it or by closing or reloading
// the tab. `loses` gets the paths, and is a function that stays the same.
export function useLeaveGuard(unsaved: boolean, loses: Loses) {
  useEffect(() => {
    if (!unsaved) return undefined;
    const guard = { loses };
    guards.add(guard);
    // Browsers ask in their own words; Chrome before 119 goes by returnValue instead.
    const ask = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "unsaved";
    };
    addEventListener("beforeunload", ask);
    return () => {
      guards.delete(guard);
      removeEventListener("beforeunload", ask);
    };
  }, [unsaved, loses]);
}

// In the root, for all of them: the router only heeds one blocker.
export function useLeaveQuestion() {
  const blocker = useBlocker(({ currentLocation, nextLocation }) =>
    [...guards].some((guard) => guard.loses(currentLocation.pathname, nextLocation.pathname)),
  );
  useEffect(() => {
    if (blocker.state !== "blocked") return;
    void chooseDialog("有未保存的修改，离开后将丢失。", [
      { value: "", label: "继续编辑", variant: "ghost" },
      { value: "leave", label: "放弃修改并离开", variant: "destructive" },
    ]).then((choice) => (choice === "leave" ? blocker.proceed() : blocker.reset()));
  }, [blocker]);
}
