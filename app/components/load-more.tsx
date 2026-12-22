import { useRef } from "react";
import { useNearView } from "~/near-view";

// The last row of a list from useLoadedPages: for its next page, or why that couldn't be had.
// In a box of its own that scrolls, `seen` loads it as it comes into view, the first page too;
// elsewhere what follows the list would move away.
export function LoadMore({
  list,
  seen = false,
}: {
  list: { done: boolean; busy: boolean; problem: string | null; loadMore: () => void };
  seen?: boolean;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const { done, busy, problem, loadMore } = list;
  useNearView(button, seen && !done && !busy && problem === null, loadMore);
  if (done) return null;
  return (
    <button
      ref={button}
      type="button"
      disabled={busy}
      onClick={loadMore}
      className="text-meta text-muted-foreground hover:text-foreground"
    >
      {busy ? "加载中…" : problem ? `${problem}，点击重试` : "加载更多"}
    </button>
  );
}
