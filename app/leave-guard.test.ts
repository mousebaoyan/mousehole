import type { RouteConfigEntry } from "@react-router/dev/routes";
import { expect, test } from "vitest";
import { outsideForum } from "./leave-guard.ts";
import routes from "./routes.ts";

function paths(entries: RouteConfigEntry[], parent = ""): string[] {
  return entries.flatMap(({ path, children }) => {
    const here = path === undefined ? parent : `${parent}/${path}`;
    return children ? paths(children, here) : [here || "/"];
  });
}

test("去没有编辑器的页面前都会先问没保存的编辑，在论坛里换页面不问", () => {
  const forum = routes.filter((entry) => entry.file === "routes/forum-layout.tsx");
  // Only fetched, never gone to.
  const others = routes.filter((entry) => !forum.includes(entry) && entry.path !== "similar");
  expect(paths(forum).filter((path) => outsideForum("/", path))).toEqual([]);
  expect(paths(others).filter((path) => !outsideForum("/", path))).toEqual([]);
});
