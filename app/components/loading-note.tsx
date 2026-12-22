import { cn } from "~/cn";

// Stands where something is to appear once loaded, or says why it couldn't be.
export function LoadingNote({ problem }: { problem: string | null }) {
  return (
    <span className={cn("text-muted-foreground", problem === null && "animate-pulse")}>
      {problem ?? "加载中…"}
    </span>
  );
}
