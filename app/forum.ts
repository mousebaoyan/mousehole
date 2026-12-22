import { useRouteLoaderData } from "react-router";
import type { loader } from "./routes/forum-layout.tsx";

// What the forum layout loads once for every page under it.
function useForum() {
  const data = useRouteLoaderData<typeof loader>("routes/forum-layout");
  if (!data) throw new Error("Used outside the forum layout");
  return data;
}

export type Board = ReturnType<typeof useBoards>[number];

// The signed-in reader; null for guests.
export function useMe() {
  return useForum().me;
}

export function useBoards() {
  return useForum().boards;
}

// The boards the reader may start threads in, or move them to.
export function usePostableBoards() {
  return useBoards().filter((b) => b.can_post);
}

export function useTags() {
  return useForum().tags;
}

// How many frequent questions there are.
export function useFrequentCount() {
  return useForum().frequent;
}
