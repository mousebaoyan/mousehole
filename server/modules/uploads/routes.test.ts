import { existsSync } from "node:fs";
import { testClient } from "hono/testing";
import sharp from "sharp";
import { beforeAll, describe, expect, test, vi } from "vitest";
import { as, createUser, login } from "../../../test/fixtures.ts";
import { app } from "../../app.ts";
import { db } from "../../platform/db.ts";
import { env } from "../../platform/env.ts";
import { clearUnusedUploads, UPLOADS_DIR } from "./service.ts";

const api = testClient(app).api.v1;

let member = as("");

beforeAll(async () => {
  member = as(await login((await createUser()).id));
});

function picture(width: number, height: number, background: string) {
  return sharp({ create: { width, height, channels: 4, background } });
}

// Frames stacked in raw pixels, each a different color so the encoder keeps them all.
function animation(width: number, height: number, frames: number) {
  const pixels = Buffer.alloc(width * height * frames * 4);
  for (let i = 0; i < width * height * frames; i++) {
    pixels.set([Math.floor(i / (width * height)) * 80, 120, 200, 255], i * 4);
  }
  return sharp(pixels, {
    raw: { width, height: height * frames, channels: 4, pageHeight: height },
  });
}

async function upload(data: Buffer, name = "图.png") {
  const res = await api.uploads.$post(
    { form: { file: new File([new Uint8Array(data)], name) } },
    member,
  );
  if (!res.ok) throw new Error(`status ${res.status}: ${await res.text()}`);
  return res.json();
}

function fromQq() {
  return api.uploads.fetch.$post({ json: { url: "https://gchat.qpic.cn/1" } }, member);
}

function file(url: string) {
  return `${UPLOADS_DIR}/${url.slice("/uploads/".length)}`;
}

describe("上传图片", () => {
  test("转成 WebP：大图长边 2048，另有 960 宽的一档；同一张图再传还是同一个", async () => {
    const png = await picture(3000, 2000, "#e07b53").png().toBuffer();
    const first = await upload(png);
    expect(first).toMatchObject({ width: 2048, height: 1365 });
    expect(first.url).toMatch(/^\/uploads\/[0-9a-f]{2}\/[0-9a-f]{64}\.webp$/);

    const large = await sharp(file(first.url)).metadata();
    const display = await sharp(file(first.url.replace(".webp", "-960.webp"))).metadata();
    expect([large.format, large.width, display.width, display.height]).toEqual([
      "webp",
      2048,
      960,
      640,
    ]);
    expect((await upload(png)).id).toBe(first.id);
  });

  test("长截图的大图短边不小于 1080；正文里只取顶上一段，并标成长图", async () => {
    const top = await picture(1200, 3000, "#ff0000").png().toBuffer();
    const { url, width, height } = await upload(
      await picture(1200, 6000, "#0000ff")
        .composite([{ input: top, left: 0, top: 0 }])
        .png()
        .toBuffer(),
    );
    expect([width, height]).toEqual([1080, 5400]);

    const display = sharp(file(url.replace(".webp", "-960.webp")));
    const [red, , blue] = (await display.stats()).channels;
    expect(await display.metadata()).toMatchObject({ width: 560, height: 1400 });
    expect([red.min > 200, blue.max < 50]).toEqual([true, true]);

    const res = await api.preview.$post({ json: { markdown: `![图](${url})` } }, member);
    if (!res.ok) throw new Error(`status ${res.status}`);
    expect((await res.json()).html).toContain(
      `<a href="${url}" class="long"><img src="${url.replace(".webp", "-960.webp")}" alt="图" width="140" height="350"`,
    );
  });

  test("比 WebP 能存的还长的图缩到它的上限", async () => {
    const { width, height } = await upload(await picture(300, 20_000, "#3f8f7a").png().toBuffer());
    expect([width, height]).toEqual([246, 16_383]);
  });

  test("别的网站的页面不能引用图片；本站页面和直接打开都可以", async () => {
    const { url } = await upload(await picture(200, 100, "#3f8f7a").png().toBuffer());
    const from = (referer?: string) =>
      app.request(url, { headers: referer === undefined ? {} : { referer } });
    expect((await from()).status).toBe(200);
    expect((await from(`${env.PUBLIC_URL}/t/1`)).status).toBe(200);
    expect((await from("https://example.com/page")).status).toBe(403);
  });

  test("动图保留每一帧，只存大图", async () => {
    const gif = await animation(120, 80, 3).gif().toBuffer();
    const { url, width, height } = await upload(gif, "动图.gif");
    expect([width, height]).toEqual([120, 80]);
    expect((await sharp(file(url)).metadata()).pages).toBe(3);
    expect(existsSync(file(url.replace(".webp", "-960.webp")))).toBe(false);
  });

  test("转存 QQ 的图片；读到一半断开的和连不上一样，说明下载失败", async () => {
    const png = await picture(20, 10, "#5a7fa6").png().toBuffer();
    const cutOff = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(png.subarray(0, 20)));
        controller.error(new TypeError("terminated"));
      },
    });
    const qq = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(cutOff));
    const failed = await fromQq();
    expect(failed.status).toBe(502);
    expect(await failed.json()).toMatchObject({ error: { code: "fetch_failed" } });

    qq.mockResolvedValue(new Response(new Uint8Array(png)));
    expect((await fromQq()).status).toBe(201);
    qq.mockRestore();
  });

  test("不是图片的文件被拒绝", async () => {
    const res = await api.uploads.$post(
      { form: { file: new File(["<svg></svg>"], "图.svg") } },
      member,
    );
    expect(await res.json()).toMatchObject({ error: { code: "invalid_image" } });
  });

  test("帖子里显示上传的图片并写明大小；一天内没被用上的图片被清理掉，再传一次重新算一天", async () => {
    const used = await upload(await picture(1200, 600, "#5a7fa6").jpeg().toBuffer());
    const unused = await upload(await picture(400, 400, "#ad7a9f").jpeg().toBuffer());
    const again = await picture(300, 300, "#7a9fad").jpeg().toBuffer();
    const reused = await upload(again);
    const admin = as(await login((await createUser("admin")).id));
    await api.boards.$post({ json: { slug: "pics", name: "图片" } }, admin);
    const thread = await api.threads.$post(
      { json: { board: "pics", title: "带图的帖子", content: { markdown: `![图](${used.url})` } } },
      member,
    );
    if (!thread.ok) throw new Error(`status ${thread.status}`);
    const posts = await api.threads[":id"].posts.$get({
      param: { id: String((await thread.json()).id) },
      query: {},
    });
    if (!posts.ok) throw new Error(`status ${posts.status}`);
    expect((await posts.json()).items[0].html).toContain(
      `<img src="${used.url.replace(".webp", "-960.webp")}" alt="图" width="560" height="280"`,
    );

    await db
      .updateTable("uploads")
      .set({ created_at: new Date(Date.now() - 2 * 86_400_000) })
      .where("id", "in", [used.id, unused.id, reused.id])
      .execute();
    expect(await upload(again)).toEqual(reused);
    await clearUnusedUploads();
    const left = await db
      .selectFrom("uploads")
      .select("id")
      .where("id", "in", [used.id, unused.id, reused.id])
      .orderBy("id")
      .execute();
    expect(left).toEqual([{ id: used.id }, { id: reused.id }]);
    expect(existsSync(file(unused.url))).toBe(false);
    expect(existsSync(file(used.url))).toBe(true);
  });

  test("只在草稿或编辑记录里的图片留着", async () => {
    const drafted = await upload(await picture(20, 10, "#10b981").png().toBuffer());
    const replaced = await upload(await picture(20, 10, "#6366f1").png().toBuffer());
    const res = await api.threads.$post(
      {
        json: {
          board: "pics",
          title: "换掉图片的帖子",
          content: { markdown: `![图](${replaced.url})` },
        },
      },
      member,
    );
    if (!res.ok) throw new Error(`status ${res.status}`);
    const opening = await db
      .selectFrom("posts")
      .select("id")
      .where("thread_id", "=", (await res.json()).id)
      .executeTakeFirstOrThrow();
    const edited = await api.posts[":id"].$patch(
      { param: { id: String(opening.id) }, json: { content: { markdown: "不要图了" } } },
      member,
    );
    expect(edited.status).toBe(200);
    await api.me.drafts[":key"].$put(
      { param: { key: "new" }, json: { body: `![图](${drafted.url})` } },
      member,
    );

    await db
      .updateTable("uploads")
      .set({ created_at: new Date(Date.now() - 2 * 86_400_000) })
      .where("id", "in", [drafted.id, replaced.id])
      .execute();
    await clearUnusedUploads();
    expect(existsSync(file(drafted.url))).toBe(true);
    expect(existsSync(file(replaced.url))).toBe(true);
  });

  test("几个人同时传同一张图，都成功", async () => {
    const png = await picture(1200, 600, "#f59e0b").png().toBuffer();
    const all = await Promise.all([upload(png), upload(png), upload(png)]);
    expect(new Set(all.map((u) => u.id)).size).toBe(1);
    expect(existsSync(file(all[0].url))).toBe(true);
  });
});
