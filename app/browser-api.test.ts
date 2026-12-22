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
  for (const answer of answers) {
    vi.stubGlobal("fetch", answer);
    const res = await browserApi.users.$get({ query: { q: "鼠" } });
    expect(res.ok).toBe(false);
    expect(await res.json()).toEqual({
      error: { code: "unreachable", message: "网络异常，请稍后重试" },
    });
  }
});
