import { hc } from "hono/client";
import { createContext, data, redirect } from "react-router";
import { app, type ApiType } from "../server/app.ts";
import { asVisitor, type Visitor } from "../server/modules/auth/routes.ts";
import { loginPath } from "./login.ts";

const FORWARDED = ["cookie", "user-agent", "x-real-ip", "origin"];

// Loaders and actions call /api/v1 in-process as the visitor, so pages can do nothing a bot can't.
export function createApi(request: Request, visitor: Visitor) {
  const headers: Record<string, string> = {};
  for (const name of FORWARDED) {
    const value = request.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  return hc<ApiType>("http://localhost/api/v1", {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) =>
      app.fetch(asVisitor(new Request(input, init), visitor)),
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
