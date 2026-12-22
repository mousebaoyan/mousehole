import { useEffect } from "react";

// Closing or reloading the tab with something unsaved: browsers ask in their own words.
export function useUnloadGuard(unsaved: boolean) {
  useEffect(() => {
    if (!unsaved) return undefined;
    const ask = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      // What Chrome before 119 goes by instead.
      e.returnValue = "unsaved";
    };
    addEventListener("beforeunload", ask);
    return () => removeEventListener("beforeunload", ask);
  }, [unsaved]);
}
