import { hc } from "hono/client";
import type { ApiType } from "../server/app.ts";
import { isUnsaid, whoPath } from "./login.ts";
import { UNREACHED } from "./unreached.ts";

// A thread opened by a link from the bot has a pass at the end of its address, which what the page
// asks for next needs too (design §8.10).
function withPass(init?: RequestInit) {
  const address = /^\/t\/(\d+)\/([^/]+)$/.exec(location.pathname);
  if (!address) return init;
  const headers = new Headers(init?.headers);
  headers.set("x-pass", `${address[1]}.${address[2]}`);
  return { ...init, headers };
}

// Resolves once the whole answer is here, so reading it can't fail halfway.
async function fetchWhole(input: RequestInfo | URL, init?: RequestInit) {
  const res = await fetch(input, withPass(init));
  await res.clone().arrayBuffer();
  return res;
}

// One that never reached the server, whose answer was cut off, or that the proxy answered while
// the server restarts, comes back like any the API refuses.
async function send(input: RequestInfo | URL, init?: RequestInit) {
  const res = await fetchWhole(input, init).catch(() => null);
  if (res && (res.ok || res.headers.get("content-type")?.startsWith("application/json"))) {
    if (await isUnsaid(res)) location.assign(whoPath(location));
    return res;
  }
  const error = { code: "unreachable", message: UNREACHED };
  return new Response(JSON.stringify({ error }), {
    status: 503,
    headers: { "content-type": "application/json" },
  });
}

// What the reader does on a page goes straight to /api/v1 with this; app/requests.ts has the hooks
// around it. What a page shows first, and forms that make a page of their own, go through loaders
// and actions (docs/development.md §4).
export const browserApi = hc<ApiType>("/api/v1", { fetch: send });
