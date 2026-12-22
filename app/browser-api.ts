import { hc } from "hono/client";
import type { ApiType } from "../server/app.ts";

// Resolves once the whole answer is here, so reading it can't fail halfway.
async function fetchWhole(input: RequestInfo | URL, init?: RequestInit) {
  const res = await fetch(input, init);
  await res.clone().arrayBuffer();
  return res;
}

// One that never reached the server, whose answer was cut off, or that the proxy answered while
// the server restarts, comes back like any the API refuses.
async function send(input: RequestInfo | URL, init?: RequestInit) {
  const res = await fetchWhole(input, init).catch(() => null);
  if (res && (res.ok || res.headers.get("content-type")?.startsWith("application/json")))
    return res;
  const error = { code: "unreachable", message: "网络异常，请稍后重试" };
  return new Response(JSON.stringify({ error }), {
    status: 503,
    headers: { "content-type": "application/json" },
  });
}

// What the reader does on a page goes straight to /api/v1 with this; app/requests.ts has the hooks
// around it. What a page shows first, and forms that make a page of their own, go through loaders
// and actions (docs/development.md §4).
export const browserApi = hc<ApiType>("/api/v1", { fetch: send });
