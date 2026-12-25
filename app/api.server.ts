import { hc } from "hono/client";
import { createContext, data, redirect } from "react-router";
import { app, type ApiType } from "../server/app.ts";
import { asVisitor, type Visitor } from "../server/modules/auth/routes.ts";
import { pagePath } from "../server/platform/page-path.ts";
import { isUnsaid, loginPath, whoPath } from "./login.ts";

const FORWARDED = ["cookie", "user-agent", "signature-agent", "x-real-ip", "origin"];

// The page a request is for, also when only its data is asked for.
function pageOf(request: Request) {
  const { pathname, searchParams } = new URL(request.url);
  searchParams.delete("_routes");
  const search = searchParams.size === 0 ? "" : `?${searchParams.toString()}`;
  return { pathname: pagePath(pathname), search };
}

// Loaders and actions call /api/v1 in-process as the visitor, so pages can do nothing a bot can't.
export function createApi(request: Request, visitor: Visitor) {
  const headers: Record<string, string> = {};
  for (const name of FORWARDED) {
    const value = request.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  return hc<ApiType>("http://localhost/api/v1", {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await app.fetch(asVisitor(new Request(input, init), visitor));
      // Who is reading comes first, and then the page this was for.
      if (await isUnsaid(res)) throw redirect(whoPath(pageOf(request)));
      return res;
    },
    headers,
  });
}

export const apiContext = createContext<ReturnType<typeof createApi>>();

// Login and logout responses carry the session cookie, which has to reach the browser.
export function cookiesFrom(res: Response) {
  const headers = new Headers();
  for (const cookie of res.headers.getSetCookie()) headers.append("set-cookie", cookie);
  return headers;
}

type Failed = { ok: false; status: number; json(): Promise<{ error: { message: string } }> };

// A failed call for the page's error boundary: the API's message, with its status.
export async function apiError(res: Failed) {
  return data((await res.json()).error.message, { status: res.status });
}

// A guest where only members go: to log in, and back here.
export function toLogin(request: Request) {
  return redirect(loginPath(new URL(request.url)));
}

// A failed call as an action answers its form.
export async function failure(res: Failed) {
  return { ok: false as const, message: (await res.json()).error.message };
}
