import { expect, test } from "vitest";
import { describeApi } from "../../app.ts";
import { whatIsRead } from "./reads.ts";

// What gives neither what members wrote nor a way to go through them: the site's own, the reader's
// own, and numbers.
const NOTHING_TO_READ = new Set([
  "/auth/methods",
  "/auth/code",
  "/oauth/authorize",
  "/site",
  "/boards",
  "/boards/{slug}",
  "/tags",
  "/badges",
  "/badges/{id}",
  "/coins/leaderboard",
  "/sponsor",
  "/sponsorships",
  "/stream",
  "/threads/counts",
  "/threads/tags",
  "/threads/frequent/count",
  "/threads/{id}/stream",
  "/notifications",
  "/notifications/unread-count",
]);

test("给得出群友写的内容或能挨个找到人的接口，都在日志、规则和限额共用的表里", () => {
  const missed = Object.entries(describeApi().paths ?? {}).flatMap(([path, item]) => {
    const access = String(item.get?.["x-access"] ?? "");
    // Staff's pages and the plugin's are neither logged as reading nor limited.
    if (!item.get || /^(?:bot|版主|管理员|站长)/.test(access)) return [];
    if (path.startsWith("/me") || NOTHING_TO_READ.has(path)) return [];
    return whatIsRead("GET", `/api/v1${path.replaceAll(/\{\w+\}/g, "12")}`) ? [] : [path];
  });
  expect(missed).toEqual([]);
});

function read(path: string) {
  return whatIsRead("GET", path);
}

test("按路径认出读的是什么：页面和接口一样，编号大得离谱的不认", () => {
  expect(read("/t/42")).toEqual({ kind: "thread", target: "42" });
  expect(read("/api/v1/threads/42/posts")).toEqual({ kind: "thread", target: "42" });
  expect(read("/api/v1/users/qq:12345/summary")).toEqual({ kind: "user", target: "qq:12345" });
  expect(read("/api/v1/users/search")).toEqual({ kind: "lookup", target: null });
  for (const list of ["/", "/b/qa", "/search", "/api/v1/search", "/api/v1/users/12/posts"]) {
    expect(read(list)).toEqual({ kind: "list", target: null });
  }
  expect(read("/api/v1/threads/99999999999")).toBeNull();
  expect(whatIsRead("DELETE", "/api/v1/posts/7")).toBeNull();
  expect(whatIsRead("PATCH", "/api/v1/threads/42")).toEqual({ kind: "thread", target: "42" });
  expect(whatIsRead("POST", "/api/v1/threads/42/read")).toEqual({ kind: "read", target: "42" });
});
