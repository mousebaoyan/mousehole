import { expect, test } from "vitest";
import { loginPath, nextPath } from "./login.ts";

const SITE = "https://forum.example";

function after(next: string) {
  return nextPath(new Request(`${SITE}/login?next=${encodeURIComponent(next)}`));
}

test("登录后回到来的页面，带着它的筛选；没有来处的去首页", () => {
  const here = { pathname: "/b/qa", search: "?view=hot&tag=夏令营" };
  const back = nextPath(new Request(SITE + loginPath(here)));
  expect(new URL(back, SITE).searchParams.get("tag")).toBe("夏令营");
  expect(after("/oauth/authorize?client_id=1&state=a%26b")).toBe(
    "/oauth/authorize?client_id=1&state=a%26b",
  );
  expect(nextPath(new Request(`${SITE}/login`))).toBe("/");
});

test("不跳到别的网站，也不认浏览器会读成别的网站的写法", () => {
  for (const elsewhere of [
    "https://evil.example/",
    "//evil.example",
    "/\\evil.example",
    "/\t/evil.example",
    "\t//evil.example",
    "/.//evil.example",
    "/a/..//evil.example",
    "javascript:alert(1)",
  ]) {
    expect(after(elsewhere)).toBe("/");
  }
});
