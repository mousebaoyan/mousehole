import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";
import type { SaveState } from "./composer-content.ts";
import { draftSaver } from "./draft-saver.ts";

type Sent = { method: string; body?: string; signal: AbortSignal };
const Draft = z.object({ body: z.string() });

// The server's drafts, and the requests on their way to it, each answered when a test says so.
let server: Map<string, string>;
let requests: {
  method: string;
  body: string | null;
  answer: (status?: 204 | 404 | "cut") => Promise<void>;
}[];

beforeEach(() => {
  vi.useFakeTimers();
  server = new Map();
  requests = [];
  vi.stubGlobal("location", new URL("http://localhost/"));
  vi.stubGlobal("fetch", (url: string, init: Sent) => {
    const { promise, resolve, reject } = Promise.withResolvers<Response>();
    init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    const key = url.split("/").at(-1) ?? "";
    const { method } = init;
    const body = init.body === undefined ? null : Draft.parse(JSON.parse(init.body)).body;
    requests.push({
      method,
      body,
      answer: async (status: 204 | 404 | "cut" = 204) => {
        if (status === "cut") reject(new TypeError("Failed to fetch"));
        else {
          if (status === 204) {
            if (body === null) server.delete(key);
            else server.set(key, body);
          }
          const error = JSON.stringify({ error: { code: "x", message: "出错" } });
          resolve(
            new Response(status === 204 ? null : error, {
              status,
              headers: { "content-type": "application/json" },
            }),
          );
        }
        await vi.advanceTimersByTimeAsync(0);
      },
    });
    return promise;
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function start() {
  const states: SaveState[] = [];
  const saver = draftSaver(
    (state) => states.push(state),
    () => {},
  );
  const write = (text: string) =>
    saver.save({ key: "new", thread: null, body: text ? { body: text } : null });
  return { saver, states, write };
}

const settle = () => vi.advanceTimersByTimeAsync(0);
const typingStops = () => vi.advanceTimersByTimeAsync(2000);

describe("保存草稿", () => {
  test("一次只存一份：前一次还没存完，后写的排在它后面，留下的是后写的", async () => {
    const { write } = start();
    write("旧的");
    await typingStops();
    write("新的");
    await typingStops();
    expect(requests).toHaveLength(1);
    await requests[0].answer();
    expect(requests.map((r) => r.body)).toEqual(["旧的", "新的"]);
    await requests[1].answer();
    expect(server.get("new")).toBe("新的");
  });

  test("没存上的留着：告诉要关编辑器的人还没存上，连不上时过一会儿再存", async () => {
    const { saver, states, write } = start();
    write("唯一的一份");
    const closing = saver.flush();
    await settle();
    await requests[0].answer("cut");
    expect(await closing).toBe(false);
    expect(states.at(-1)).toBe("failed");
    await vi.advanceTimersByTimeAsync(15_000);
    await requests[1].answer();
    expect(server.get("new")).toBe("唯一的一份");
    expect(await saver.flush()).toBe(true);
  });

  test("旧的没存上、后面排着新的或删除时，旧的不再补存", async () => {
    const { saver, write } = start();
    write("旧的");
    await typingStops();
    write("新的");
    await typingStops();
    await requests[0].answer("cut");
    await requests[1].answer();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.get("new")).toBe("新的");
    expect(requests).toHaveLength(2);

    write("不要了");
    await typingStops();
    const removing = saver.remove("new");
    await requests[2].answer("cut");
    await requests[3].answer();
    expect(await removing).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.has("new")).toBe(false);
    expect(requests).toHaveLength(4);
  });

  test("发布前先把草稿存全，之后不再保存；没存上也照发，发不成时再补存", async () => {
    const { saver, write } = start();
    write("第一版");
    await typingStops();
    write("第二版");
    const post = vi.fn(async () => {
      server.delete("new");
    });
    const posting = saver.post("new", post);
    await settle();
    expect(post).not.toHaveBeenCalled();
    await requests[0].answer();
    expect(post).not.toHaveBeenCalled();
    await requests[1].answer();
    await posting;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.has("new")).toBe(false);
    expect(requests).toHaveLength(2);

    write("第三版");
    const refused = expect(
      saver.post("new", () => Promise.reject(new Error("refused"))),
    ).rejects.toThrow();
    await settle();
    await requests[2].answer("cut");
    await refused;
    await settle();
    await requests[3].answer();
    expect(server.get("new")).toBe("第三版");
  });

  test("发布前的保存在路上时关了页面又回来：等关页面时发的那次到了才发布", async () => {
    const { saver, write } = start();
    write("要发的");
    const post = vi.fn(async () => {
      server.delete("new");
    });
    const posting = saver.post("new", post);
    await settle();
    saver.leave();
    await settle();
    expect(post).not.toHaveBeenCalled();
    await requests[1].answer();
    await posting;
    expect(server.has("new")).toBe(false);
  });

  test("放弃时删除排在在路上的保存后面；本来就没有的算删掉了", async () => {
    const { saver, write } = start();
    write("不要了");
    await typingStops();
    const removing = saver.remove("new");
    await requests[0].answer();
    expect(requests[1].method).toBe("DELETE");
    await requests[1].answer(404);
    expect(await removing).toBe(true);
  });

  test("清空的草稿删掉才算存好；从没存过的不用删", async () => {
    const { saver, states, write } = start();
    write("写了又清空");
    write("");
    expect(await saver.flush()).toBe(true);
    expect(requests).toHaveLength(0);

    write("存过的");
    await typingStops();
    await requests[0].answer();
    write("");
    const closing = saver.flush();
    await settle();
    await requests[1].answer("cut");
    expect(await closing).toBe(false);
    expect(states.at(-1)).toBe("failed");
    await vi.advanceTimersByTimeAsync(15_000);
    await requests[2].answer();
    expect(server.has("new")).toBe(false);
  });

  test("没等到回音的不当作存好了：改回原来的内容也要再存一次", async () => {
    const { write } = start();
    write("原来的");
    await typingStops();
    await requests[0].answer();
    write("改过的");
    await typingStops();
    server.set("new", "改过的");
    await requests[1].answer("cut");
    write("原来的");
    await typingStops();
    await requests[2].answer();
    expect(server.get("new")).toBe("原来的");
  });

  test("关页面时在路上的、排着的和没存的合成一次发出去", async () => {
    const { saver, write } = start();
    write("第一版");
    await typingStops();
    write("第二版");
    await typingStops();
    saver.leave();
    await settle();
    expect(requests.map((r) => r.body)).toEqual(["第一版", "第二版"]);
    await requests[1].answer();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(requests).toHaveLength(2);
    expect(server.get("new")).toBe("第二版");
  });
});
