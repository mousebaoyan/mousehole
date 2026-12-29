// Takes the README's pictures (docs/images) anew, light and dark, on a computer and a phone. With
// `pnpm dev` up over the demo forum of `pnpm mock-bot setup` and `seed`:
//
//   pnpm pictures
import { chromium, devices } from "@playwright/test";
import { sql } from "kysely";
import sharp from "sharp";
import { issueLoginLink } from "../server/modules/auth/service.ts";
import { db } from "../server/platform/db.ts";
import { env } from "../server/platform/env.ts";

const OUT = "docs/images";
// Whose eyes the forum is seen through, and the thread with a table and code.
const MEMBER = 910000003;
const THREAD = "26 届南大 CS 夏令营复盘";
const SCREENS = [
  { prefix: "", ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 }, to: 1600 },
  { prefix: "phone-", ...devices["Pixel 7"], viewport: { width: 390, height: 844 }, to: 600 },
];

const member = await db
  .selectFrom("users")
  .select("id")
  .where("qq", "=", MEMBER)
  .executeTakeFirstOrThrow();
const thread = await db
  .selectFrom("threads")
  .select("id")
  .where("title", "like", `${THREAD}%`)
  .executeTakeFirstOrThrow();
// All of it was posted just now: over the last days instead, the newest first as it is, with views.
await sql`
  WITH aged AS (
    SELECT id, (row_number() OVER (ORDER BY last_post_at DESC) ^ 2 * 17 - 14) * interval '1 minute' AS by
    FROM threads),
  posts AS (UPDATE posts SET created_at = created_at - by FROM aged WHERE thread_id = aged.id)
  UPDATE threads SET last_post_at = last_post_at - by, created_at = created_at - by,
    view_count = 60 + floor_count * 13 + threads.id % 7 * 11
  FROM aged WHERE threads.id = aged.id`.execute(db);
const pages = { home: "/", thread: `/t/${thread.id}`, profile: `/u/${member.id}` };

// As a person: a browser that says a program drives it is told to use the Agents' way in.
const browser = await chromium.launch({
  args: ["--disable-blink-features=AutomationControlled"],
});
for (const colorScheme of ["light", "dark"] as const) {
  for (const { prefix, to, ...screen } of SCREENS) {
    const page = await browser.newPage({
      ...screen,
      baseURL: env.PUBLIC_URL,
      colorScheme,
      deviceScaleFactor: 2,
      locale: "zh-CN",
      timezoneId: "Asia/Shanghai",
    });
    await page.goto(`/login/link?token=${await issueLoginLink(member.id)}`);
    await page.getByRole("button", { name: "确认登录" }).click();
    await page.waitForURL((url) => !url.pathname.startsWith("/login"));
    for (const [name, path] of Object.entries(pages)) {
      await page.goto(path);
      await page.waitForLoadState("networkidle");
      await sharp(await page.screenshot())
        .resize(to)
        .webp({ quality: 86 })
        .toFile(`${OUT}/${prefix}${name}-${colorScheme}.webp`);
    }
    await page.close();
  }
}
await browser.close();
await db.destroy();
