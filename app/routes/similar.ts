import { apiContext, apiError } from "../api.server.ts";
import type { Route } from "./+types/similar.ts";

// Threads like the one being written, for the composer (design §8.5): only what it lists of them.
export async function loader({ request, context }: Route.LoaderArgs) {
  const text = new URL(request.url).searchParams.get("text") ?? "";
  const res = await context.get(apiContext).search.similar.$get({ query: { text } });
  if (!res.ok) throw await apiError(res);
  return (await res.json()).items.map(({ thread }) => ({
    id: thread.id,
    title: thread.title,
    reply_count: thread.reply_count,
    solved: thread.solved,
  }));
}

// Only suggestions: when they can't be had there are none, rather than an error in the place of
// the thread being written.
export function clientLoader({ serverLoader }: Route.ClientLoaderArgs) {
  return serverLoader().catch(() => []);
}
