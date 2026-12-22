import { expect, test } from "vitest";
import { getSettings, saveSettings } from "./settings.ts";

test("保存还没提交时有人读到旧的，提交后读到的是新的", async () => {
  const { site } = await getSettings();
  await saveSettings({ site: { ...site, banner: "新公告" } }, async () => {
    expect((await getSettings()).site.banner).toBe(site.banner);
  });
  expect((await getSettings()).site.banner).toBe("新公告");
});
