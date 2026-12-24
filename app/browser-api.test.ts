import { afterEach, expect, test, vi } from "vitest";
import { browserApi } from "./browser-api.ts";

afterEach(() => vi.unstubAllGlobals());

test("没连上、回答读到一半断了、代理给的错误页，都当成接口拒绝了", async () => {
  const cut = new ReadableStream({
    pull(controller) {
      controller.error(new TypeError("network error"));
    },
  });
  const answers = [
    () => Promise.reject(new TypeError("Failed to fetch")),
    () => Promise.resolve(new Response(cut, { headers: { "content-type": "application/json" } })),
    () => Promise.resolve(new Response("<h1>502</h1>", { status: 502 })),
  ];
  vi.stubGlobal("location", new URL("http://localhost/"));
  for (const answer of answers) {
    vi.stubGlobal("fetch", answer);
    const res = await browserApi.users.$get({ query: { q: "鼠" } });
    expect(res.ok).toBe(false);
    expect(await res.json()).toEqual({
      error: { code: "unreachable", message: "网络异常，请稍后重试" },
    });
  }
});

// The pass that a request from the page at `address` carries.
async function sent(address: string) {
  let pass: string | null = null;
  vi.stubGlobal("location", new URL(address, "http://localhost"));
  vi.stubGlobal("fetch", (_url: string, init?: RequestInit) => {
    pass = new Headers(init?.headers).get("x-pass");
    return Promise.resolve(Response.json({ items: [] }));
  });
  await browserApi.threads[":id"].posts.$get({ param: { id: "12" }, query: { after: "20" } });
  return pass;
}

test("从 bot 的链接打开的帖子，页面接着要的东西带上地址里的通行码；别的页面不带", async () => {
  expect(await sent("/t/12/abcd1234?floor=5")).toBe("12.abcd1234");
  expect(await sent("/t/12?floor=5")).toBeNull();
});
