import { afterEach, describe, expect, test, vi } from "vitest";
import { fetchOutside, Unreached } from "./outside.ts";

// Connections that get no answer, as many as given; the ones after them do.
function silent(first: number) {
  let asked = 0;
  vi.stubGlobal("fetch", (_: string, { signal }: { signal: AbortSignal }) => {
    asked += 1;
    if (asked > first) return Promise.resolve(new Response("图片"));
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("aborted")));
    });
  });
  return () => asked;
}

describe("访问外网", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  test("一条连接几秒没有回音就换一条，三条都没有才算连不上", async () => {
    vi.useFakeTimers();
    const asked = silent(2);
    const answer = fetchOutside("https://gchat.qpic.cn/1", 15_000);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(await (await answer).text()).toBe("图片");
    expect(asked()).toBe(3);

    silent(3);
    const none = expect(fetchOutside("https://gchat.qpic.cn/1", 15_000)).rejects.toThrow(Unreached);
    await vi.advanceTimersByTimeAsync(12_000);
    await none;
  });
});
