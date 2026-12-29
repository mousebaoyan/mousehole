import { execFileSync } from "node:child_process";
import { chromium, expect, test, type Page } from "@playwright/test";
import { Client } from "pg";
import { BASE, SERVER_ENV } from "./env.ts";

// Through the bootstrap command's one-time link: --owner as on a new server, --qq for an admin.
async function signIn(page: Page, args: string[]) {
  const output = execFileSync("node", ["scripts/bootstrap.ts", ...args], {
    env: { ...process.env, ...SERVER_ENV },
    encoding: "utf8",
  });
  const link = /\/login\/link\?token=\S+/.exec(output);
  if (!link) throw new Error("bootstrap printed no link");
  await page.goto(link[0]);
  await page.getByRole("button", { name: "确认登录" }).click();
  await page.waitForURL((url) => !url.pathname.startsWith("/login"));
}

// What a list asks for its next page by.
function nextPage(url: URL) {
  return url.searchParams.has("cursor");
}

// Does `act` while what asks for `path` is cut off, till something was.
async function cutOff(page: Page, path: string, act: () => Promise<unknown>) {
  const asks = (url: URL) => url.pathname === path;
  await page.route(asks, (route) => route.abort());
  const cut = page.waitForEvent("requestfailed", (request) => asks(new URL(request.url())));
  await act();
  await cut;
  await page.unroute(asks);
}

// Two floors by someone else in a new board: the thread's ID and the opening floor's.
async function threadWithTypos(qq: number, board: string) {
  const db = new Client({ connectionString: SERVER_ENV.DATABASE_URL });
  await db.connect();
  const { rows } = await db.query<{ thread_id: number; id: number }>(
    `WITH author AS (INSERT INTO users (qq, display_name) VALUES ($1, '写错字的人') RETURNING id),
      board AS (INSERT INTO boards (slug, name) VALUES ($2, '网速慢') RETURNING id),
      thread AS (
        INSERT INTO threads (board_id, author_id, title, last_poster_id, floor_count)
        SELECT board.id, author.id, '有错字的帖子', author.id, 2 FROM board, author
        RETURNING id, author_id),
      floors AS (
        INSERT INTO posts (thread_id, floor, author_id, body, html)
        SELECT id, floor, author_id, '错字 ' || floor, '<p>错字</p>'
        FROM thread, generate_series(1, 2) floor
        RETURNING thread_id, id, floor)
    SELECT thread_id, id FROM floors WHERE floor = 1`,
    [qq, board],
  );
  await db.end();
  return rows[0];
}

test("站长设公告，管理员建版块、发帖再回复，从通知打开别人的回复，读完回到列表", async ({
  page,
}) => {
  await signIn(page, ["--owner"]);
  await page.goto("/admin/site");
  await page.getByLabel("公告横幅").fill("端到端测试的公告");
  await page.getByRole("button", { name: "保存" }).click();
  await expect(page.getByText("已保存，立即生效")).toBeVisible();

  await signIn(page, ["--qq", "10001"]);
  await page.goto("/admin/boards");
  const create = page.locator("form", { has: page.getByRole("button", { name: "创建" }) });
  await create.getByLabel("地址").fill("e2e");
  await create.getByLabel("名称").fill("端到端");
  await create.getByRole("button", { name: "创建" }).click();
  await expect(page.getByText("已创建")).toBeVisible();

  await page.goto("/");
  await page.getByRole("button", { name: "发帖" }).click();
  const composer = page.getByRole("region", { name: "发帖" });
  await composer.getByRole("button", { name: "版块" }).click();
  await composer.getByRole("button", { name: "端到端" }).click();
  await page.getByLabel("标题").fill("端到端测试发的帖子");
  await page.getByLabel("正文").fill("**正文**里有加粗");
  await page.getByRole("button", { name: "发布" }).click();
  await page.waitForURL(/\/t\/\d+$/);
  await expect(page.getByRole("heading", { name: "端到端测试发的帖子" })).toBeVisible();
  await expect(page.locator("#floor-1 strong")).toHaveText("正文");
  await expect(page.getByText("端到端测试的公告")).toBeVisible();

  await page.getByRole("button", { name: "回复", exact: true }).last().click();
  await page.getByLabel("回复内容").fill("一楼说得对");
  await page.locator("footer").getByRole("button", { name: "回复" }).click();
  await expect(page.locator("#floor-2")).toContainText("一楼说得对");

  // Someone else replies; the notification opens the thread at that floor, not at the top.
  const thread = page.url();
  await signIn(page, ["--qq", "10002"]);
  await page.goto(thread);
  await page.getByRole("button", { name: "回复", exact: true }).last().click();
  await page.getByLabel("回复内容").fill("楼上说得对");
  await page.locator("footer").getByRole("button", { name: "回复" }).click();
  await expect(page.locator("#floor-3")).toContainText("楼上说得对");

  await signIn(page, ["--qq", "10001"]);
  await page.setViewportSize({ width: 390, height: 400 });
  await page.goto("/notifications");
  await page.locator('a[href$="?floor=3"]').click();
  await expect(page.locator("#floor-3")).toBeInViewport();

  // Read there, then straight back by the sidebar: what was read goes out on the way, and the
  // list already knows.
  await page.setViewportSize({ width: 1280, height: 720 });
  await expect(page.locator("#floor-3").getByTitle("未读")).toHaveCount(0);
  const read = `${new URL(thread).pathname.replace("/t/", "/api/v1/threads/")}/read`;
  const reported = page.waitForResponse(
    (res) => res.request().method() === "POST" && new URL(res.url()).pathname === read,
  );
  await page.getByRole("link", { name: "全部帖子" }).click();
  expect((await reported).status()).toBe(204);
  const row = page.getByRole("link", { name: /端到端测试发的帖子/ });
  await expect(row).toBeVisible();
  await expect(row).not.toContainText("层未读");
  // Loaded afresh, the list goes by what the server kept.
  await page.reload();
  await expect(row).toBeVisible();
  await expect(row).not.toContainText("层未读");
});

test("列表的下一页没取到时点一下重试；成员翻过的列表，退出后后退，访客看不到只对成员开放的帖子", async ({
  page,
}) => {
  // More questions than a page holds in a board guests aren't told of, and one anyone reads.
  const db = new Client({ connectionString: SERVER_ENV.DATABASE_URL });
  await db.connect();
  await db.query(`
    WITH author AS (INSERT INTO users (qq, display_name) VALUES (20001, '提问的人') RETURNING id),
      added AS (
        INSERT INTO boards (slug, name, visibility, read_level)
        VALUES ('inner', '内部', 'members', 1), ('open', '公开', 'public', 0) RETURNING id, slug)
    INSERT INTO threads (board_id, author_id, title, last_poster_id, kind, created_at, last_post_at)
    SELECT added.id, author.id, title, author.id, 'question', at, at
    FROM author, added, LATERAL (
      SELECT '内部的提问 ' || i, now() - i * interval '1 minute' FROM generate_series(1, 31) i
      WHERE added.slug = 'inner'
      UNION ALL SELECT '公开的提问', now() - interval '1 hour' WHERE added.slug = 'open'
    ) asked (title, at)`);
  await db.query(`
    INSERT INTO posts (thread_id, floor, author_id, body, html, created_at)
    SELECT id, 1, author_id, '怎么办', '<p>怎么办</p>', created_at FROM threads
    WHERE title LIKE '%的提问%'`);
  await db.end();

  await signIn(page, ["--qq", "10003"]);
  // The next page can't be had at first: the list stays, and a click asks for it again.
  await page.route(nextPage, (route) => route.abort());
  await page.goto("/?view=unsolved");
  await page.locator("a", { hasText: /加载更多|无法加载/ }).scrollIntoViewIfNeeded();
  await expect(page.getByRole("link", { name: "无法加载，点击重试" })).toBeVisible();
  await page.unroute(nextPage);
  await page.getByRole("link", { name: "无法加载，点击重试" }).click();
  await expect(page.getByRole("link", { name: /内部的提问/ })).toHaveCount(31);
  await page.getByRole("button", { name: "我的账号" }).click();
  await page.getByRole("button", { name: "退出" }).click();
  await page.waitForURL((url) => url.pathname === "/" && url.search === "");
  await page.goBack();
  await expect(page.getByRole("link", { name: "待解答" })).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("link", { name: /公开的提问/ })).toBeVisible();
  await expect(page.getByRole("link", { name: /内部的提问/ })).toHaveCount(0);
});

test("站长登记鼠钟；登录了的打开授权页直接带着授权码回到鼠钟，没登录的带着 login_required 回去", async ({
  page,
  browser,
}) => {
  // Somewhere the browser can land: Playwright doesn't intercept the request a redirect leads to.
  const callback = `${BASE}/healthz`;
  await signIn(page, ["--owner"]);
  await page.goto("/admin/apps");
  await page.getByLabel("名称").fill("鼠钟");
  await page.getByLabel("回调地址").fill(callback);
  await page.getByRole("button", { name: "登记", exact: true }).click();
  const clientId = await page.locator("output dd").first().textContent();
  if (!clientId) throw new Error("no client_id shown");

  const authorize = (extra: Record<string, string> = {}) =>
    `/oauth/authorize?${new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: callback,
      state: "e2e",
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      code_challenge_method: "S256",
      ...extra,
    })}`;
  const back = (url: URL) => url.href.startsWith(callback);

  await page.goto(authorize());
  await page.waitForURL(back);
  const signedIn = new URL(page.url()).searchParams;
  expect(signedIn.get("code")).toBeTruthy();
  expect(signedIn.get("state")).toBe("e2e");

  const guest = await browser.newPage();
  await guest.goto(authorize({ prompt: "none" }));
  await guest.waitForURL(back);
  expect(new URL(guest.url()).searchParams.get("error")).toBe("login_required");
  await guest.goto(authorize());
  await guest.waitForURL((url) => url.pathname === "/login");
  expect(new URL(guest.url()).searchParams.get("next")).toMatch(/^\/oauth\/authorize\?/);
});

test("在帖子里投票、回应、短评、收藏、关注和编辑，刷新后都在；没存上的退回原样并说明", async ({
  page,
}) => {
  const db = new Client({ connectionString: SERVER_ENV.DATABASE_URL });
  await db.connect();
  const { rows } = await db.query<{ id: number }>(`
    WITH author AS (INSERT INTO users (qq, display_name) VALUES (20002, '发投票的人') RETURNING id),
      board AS (INSERT INTO boards (slug, name) VALUES ('polls', '投票') RETURNING id),
      thread AS (
        INSERT INTO threads (board_id, author_id, title, last_poster_id, kind, floor_count)
        SELECT board.id, author.id, '去哪个城市', author.id, 'poll', 50 FROM board, author
        RETURNING id, author_id),
      poll AS (INSERT INTO polls (thread_id) SELECT id FROM thread RETURNING thread_id),
      options AS (
        INSERT INTO poll_options (thread_id, position, label)
        SELECT thread_id, position, label
        FROM poll, (VALUES (1, '北京'), (2, '上海')) o (position, label)),
      floors AS (
        INSERT INTO posts (thread_id, floor, author_id, body, html)
        SELECT id, floor, author_id, '第 ' || floor || ' 层', '<p>第 ' || floor || ' 层</p>'
          || CASE floor WHEN 50 THEN '<p>见注<sup class="footnote-ref"><a href="#fn-e2e-1">[1]</a>'
            || '</sup></p>' || repeat('<p>很长</p>', 60) || '<section class="footnotes"><ol>'
            || '<li id="fn-e2e-1">脚注的内容</li></ol></section>' ELSE '' END
        FROM thread, generate_series(1, 50) floor)
    SELECT id FROM thread`);
  await db.end();
  const thread = `/t/${rows[0]?.id}`;
  const floor = page.locator("#floor-2");

  await signIn(page, ["--qq", "10004"]);
  await page.goto(thread);
  await page.getByLabel("北京").check();
  await page.getByRole("button", { name: "投票", exact: true }).click();
  await expect(page.getByText("1 人投票")).toBeVisible();
  await floor.getByRole("button", { name: "赞", exact: true }).click();
  await floor.getByRole("button", { name: "短评", exact: true }).click();
  await floor.getByRole("textbox", { name: "短评" }).fill("说得好");
  await floor.getByRole("button", { name: "发送" }).click();
  await floor.getByRole("button", { name: "发投票的人 的资料卡" }).click();
  await floor.getByRole("button", { name: "关注", exact: true }).click();
  await expect(floor.getByRole("button", { name: "已关注" })).toBeVisible();
  await page.keyboard.press("Escape");
  await floor.getByRole("button", { name: "更多" }).click();
  await floor.getByRole("button", { name: "编辑", exact: true }).click();
  await page.getByLabel("修改内容").fill("改过的**第二层**");
  await expect(page.locator("section[aria-label=编辑] strong")).toHaveText("第二层");
  await page.locator("footer").getByRole("button", { name: "保存" }).click();
  await expect(floor.locator("strong")).toHaveText("第二层");

  // The rest of the floors join as the reader gets to them.
  await page.locator("#floor-20").scrollIntoViewIfNeeded();
  await page.locator("#floor-40").scrollIntoViewIfNeeded();
  await page.locator("#floor-50").scrollIntoViewIfNeeded();
  // A footnote is gone to on the page as it is, with every floor still there.
  await page.getByRole("link", { name: "[1]" }).click();
  await expect(page.getByText("脚注的内容")).toBeInViewport();
  await expect(page.locator('[id^="floor-"]')).toHaveCount(50);
  await page.getByRole("button", { name: "收藏", exact: true }).click();
  await expect(page.getByRole("button", { name: "已收藏" })).toBeVisible();

  await page.goto(thread);
  await expect(page.getByText("1 人投票")).toBeVisible();
  await expect(floor.getByRole("button", { name: /^已回应/ })).toBeVisible();
  await expect(floor).toContainText("说得好");
  await floor.getByRole("button", { name: "1 个表情回应，查看名单" }).click();
  await expect(floor.getByRole("link", { name: "10004" })).toBeVisible();
  await page.keyboard.press("Escape");
  await floor.getByRole("button", { name: "发投票的人 的资料卡" }).click();
  await expect(floor.getByRole("button", { name: "已关注" })).toBeVisible();
  await page.keyboard.press("Escape");

  await page.route("**/api/v1/posts/*/reaction", (route) => route.abort());
  await floor.getByRole("button", { name: /^已回应/ }).click();
  await expect(page.getByText("网络异常，请稍后重试")).toBeVisible();
  await expect(floor.getByRole("button", { name: /^已回应/ })).toBeVisible();
});

test("图片上传时接着写的标题和正文都在；没保存的编辑先问才换掉；编辑还没打开就改编辑别的楼层，或者离开了的，不再打开", async ({
  page,
}) => {
  const typos = await threadWithTypos(20003, "slow");
  await signIn(page, ["--qq", "10005"]);

  const uploaded = Promise.withResolvers<void>();
  let uploads = 0;
  await page.route("**/api/v1/uploads", async (route) => {
    await uploaded.promise;
    uploads += 1;
    await route.fulfill({ status: 201, json: { url: `/uploads/${uploads}.webp` } });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "发帖" }).click();
  const image = { mimeType: "image/png", buffer: Buffer.from("png") };
  await page.locator('input[type="file"]').setInputFiles([
    { name: "左.png", ...image },
    { name: "右.png", ...image },
  ]);
  const body = page.getByLabel("正文");
  await expect(body).toHaveValue("![上传中：左.png…]()\n![上传中：右.png…]()");
  await page.getByLabel("标题").fill("传图时写的标题");
  await body.press("ControlOrMeta+End");
  await body.pressSequentially("和正文");
  // A draft saved now would be without the images.
  await page.getByRole("link", { name: "管理后台" }).click();
  await expect(page.getByText("离开后将丢失")).toBeVisible();
  await page.getByRole("button", { name: "继续编辑" }).click();
  await page.getByRole("region", { name: "发帖" }).getByRole("button", { name: "关闭" }).click();
  await page.getByRole("button", { name: "保存草稿" }).click();
  await expect(page.getByText("图片上传中，请稍后重试")).toBeVisible();
  uploaded.resolve();
  await expect(body).toHaveValue("![左](/uploads/1.webp)\n![右](/uploads/2.webp)和正文");
  await expect(page.getByLabel("标题")).toHaveValue("传图时写的标题");

  // Tall enough for the floors to stay clear of the editor docked over the page.
  await page.setViewportSize({ width: 1280, height: 1200 });
  await page.goto(`/t/${typos.thread_id}`);
  const markdown = `**/api/v1/posts/${typos.id}?body=markdown`;
  let answered = Promise.withResolvers<void>();
  const edit = async (floor: number) => {
    const card = page.locator(`#floor-${floor}`);
    await card.getByRole("button", { name: "更多" }).click();
    await card.getByRole("button", { name: "编辑", exact: true }).click();
  };
  // Edits the first floor, does something else while its Markdown is on the way, and waits for it.
  const editSlowly = async (meanwhile: () => Promise<void>) => {
    answered = Promise.withResolvers<void>();
    const slow = page.waitForRequest(markdown);
    await edit(1);
    const request = await slow;
    await meanwhile();
    answered.resolve();
    await (await request.response())?.finished();
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 100)));
  };
  await page.route(markdown, async (route) => {
    await answered.promise;
    await route.continue();
  });
  const editor = page.getByLabel("修改内容");
  await editSlowly(async () => {
    await edit(2);
    await expect(editor).toHaveValue("错字 2");
    await editor.fill("改好的 2");
  });
  await expect(editor).toHaveValue("改好的 2");

  // Nothing takes the place of an unsaved edit without asking.
  const reply = page.locator("#floor-1").getByRole("button", { name: "回复", exact: true });
  await reply.click();
  await expect(page.getByText("有未保存的修改")).toBeVisible();
  await page.getByRole("button", { name: "取消" }).click();
  await expect(editor).toHaveValue("改好的 2");
  await edit(2);
  await expect(editor).toHaveValue("改好的 2");
  await page.getByRole("link", { name: "管理后台" }).click();
  await expect(page.getByText("离开后将丢失")).toBeVisible();
  await page.getByRole("button", { name: "继续编辑" }).click();
  await expect(editor).toHaveValue("改好的 2");
  await reply.click();
  await page.getByRole("button", { name: "放弃" }).click();
  await expect(page.getByLabel("回复内容")).toHaveValue("");
  await page.getByRole("region", { name: "回复" }).getByRole("button", { name: "关闭" }).click();
  await edit(2);
  await expect(editor).toHaveValue("错字 2");
  await page.getByRole("region", { name: "编辑" }).getByRole("button", { name: "关闭" }).click();
  await expect(editor).toHaveCount(0);

  await editSlowly(async () => {
    await page.getByRole("link", { name: "全部帖子" }).click();
    await page.waitForURL("/");
  });
  await expect(editor).toHaveCount(0);

  // Signing out asks as well, and leaves nothing open for whoever comes next.
  await page.goto(`/t/${typos.thread_id}`);
  await edit(2);
  await editor.fill("改好的 2");
  await page.getByRole("button", { name: "我的账号" }).click();
  await page.getByRole("button", { name: "退出" }).click();
  await page.getByRole("button", { name: "放弃修改并离开" }).click();
  await expect(page.getByRole("banner").getByRole("link", { name: "登录" })).toBeVisible();
  await expect(editor).toHaveCount(0);
});

test("刚写的草稿，马上退出登录或者发布中关掉标签页，都还在", async ({ page, context }) => {
  await signIn(page, ["--qq", "10001"]);
  const { thread_id } = await threadWithTypos(20004, "left");
  const drafting = async (tab: Page, text: string) => {
    await tab.goto(`/t/${thread_id}`);
    await tab.locator("#floor-1").getByRole("button", { name: "回复", exact: true }).click();
    await tab.getByLabel("回复内容").fill(text);
  };
  await drafting(page, "退出前写的");
  // Another link clicked while it is saved for the admin pages goes there instead.
  const saving = Promise.withResolvers<void>();
  await page.route("**/me/drafts/*", async (route) => {
    await saving.promise;
    await route.continue();
  });
  const save = page.waitForRequest("**/me/drafts/*");
  await page.getByRole("link", { name: "管理后台" }).click();
  await save;
  await page.getByRole("link", { name: "通知" }).first().click();
  await page.waitForURL("/notifications");
  saving.resolve();
  const writing = page.getByLabel("回复内容");
  await expect(writing).toHaveValue("退出前写的");
  await expect(writing).toBeEditable();
  expect(new URL(page.url()).pathname).toBe("/notifications");

  // Nothing can be written after what was saved for signing out.
  const leaving = Promise.withResolvers<void>();
  await page.route("**/logout*", async (route) => {
    await leaving.promise;
    await route.continue();
  });
  await writing.fill("退出前写的，又改了改");
  await page.getByRole("button", { name: "我的账号" }).click();
  const out = page.waitForRequest("**/logout*");
  await page.getByRole("button", { name: "退出" }).click();
  await out;
  await expect(writing).not.toBeEditable();
  leaving.resolve();
  await expect(page.getByRole("banner").getByRole("link", { name: "登录" })).toBeVisible();
  await signIn(page, ["--qq", "10001"]);
  await page.goto("/drafts");
  await expect(page.getByText("退出前写的，又改了改")).toBeVisible();

  const tab = await context.newPage();
  await drafting(tab, "发布中关掉的");
  const posting = tab.waitForRequest(
    (request) => request.method() === "POST" && request.url().endsWith("/posts"),
  );
  await tab.route("**/posts", () => new Promise(() => {}));
  await tab.locator("footer").getByRole("button", { name: "回复" }).click();
  await posting;
  await tab.close();
  await page.reload();
  await expect(page.getByText("发布中关掉的")).toBeVisible();
});

test("合并两个写了一半回复的帖子，存下的和正开着的拼成一份，停在合并后的帖子底部", async ({
  page,
}) => {
  await signIn(page, ["--qq", "10001"]);
  const kept = await threadWithTypos(20006, "kept");
  const gone = await threadWithTypos(20007, "gone");
  const writing = page.getByLabel("回复内容");
  const composer = page.getByRole("region", { name: "回复" });
  await page.goto(`/t/${gone.thread_id}`);
  await page.locator("#floor-1").getByRole("button", { name: "回复", exact: true }).click();
  await writing.fill("存下的");
  await composer.getByRole("button", { name: "关闭" }).click();
  await page.getByRole("button", { name: "保存草稿" }).click();
  await expect(composer).toHaveCount(0);

  await page.goto(`/t/${kept.thread_id}`);
  await page.locator("#floor-1").getByRole("button", { name: "回复", exact: true }).click();
  await writing.fill("正开着的");
  await page.getByRole("button", { name: "管理帖子" }).click();
  await page.getByRole("link", { name: "合并帖子…" }).click();
  await page.getByLabel("另一个帖子").fill(String(gone.thread_id));
  await page.getByRole("button", { name: "查找" }).click();
  await page.getByRole("button", { name: "合并", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "合并" }).click();
  await page.waitForURL(/\?floor=/);
  await composer.getByRole("button", { name: "展开" }).click();
  await expect(writing).toHaveValue("正开着的\n\n存下的");
});

// As the rules do of whoever reads as no person does.
async function askEveryone() {
  const db = new Client({ connectionString: SERVER_ENV.DATABASE_URL });
  await db.connect();
  await db.query("UPDATE sessions SET reader = 'asked'");
  await db.end();
}

test("连不上服务器时：填好的表单还在并说明原因，打不开的页面能重新加载，列表和退出时的页面还在，等着确认的登录口令不受影响", async ({
  page,
  browser,
}) => {
  await signIn(page, ["--qq", "10001"]);
  await page.goto("/settings");
  const bio = page.getByLabel("个性签名");
  const save = page.getByRole("button", { name: "保存" });
  await bio.fill("断网时写的签名");
  await cutOff(page, "/settings.data", () => save.click());
  await expect(page.getByText("网络异常，请稍后重试")).toBeVisible();
  await expect(bio).toHaveValue("断网时写的签名");
  await save.click();
  await expect(page.getByText("已保存")).toBeVisible();
  // Once more after one that was saved: it is still not saved, whatever else is changed and put back.
  await bio.fill("没存上的签名");
  await cutOff(page, "/settings.data", () => save.click());
  await bio.fill("没存上的签名，又改了");
  await bio.fill("没存上的签名");
  await expect(page.getByText("有未保存的修改")).toBeVisible();
  await page.getByRole("button", { name: "撤销" }).click();
  await expect(bio).toHaveValue("断网时写的签名");

  const notices = page.getByRole("link", { name: "通知" }).first();
  const unopened = page.getByRole("heading", { name: "无法打开页面" });
  await cutOff(page, "/notifications.data", () => notices.click());
  await expect(unopened).toBeVisible();
  await page.goBack();
  await expect(bio).toHaveValue("断网时写的签名");
  await notices.click();
  await page.waitForURL("/notifications");
  // On the way back the address is there before the page is.
  await cutOff(page, "/settings.data", () => page.goBack());
  await expect(unopened).toBeVisible();
  await page.getByRole("button", { name: "重新加载" }).click();
  await expect(bio).toHaveValue("断网时写的签名");

  // The third page of a list is cut off after the second came, then the second as all are read.
  const db = new Client({ connectionString: SERVER_ENV.DATABASE_URL });
  await db.connect();
  await db.query(
    `INSERT INTO notifications (user_id, type, data)
    SELECT id, 'level', '{"level": 5}' FROM users, generate_series(1, 61) WHERE qq = 10001`,
  );
  await page.goto("/notifications");
  const levels = page.getByText("你已升级到");
  const more = page.locator("a", { hasText: /加载更多|无法加载/ });
  let asked = 0;
  await page.route(nextPage, (route) => {
    asked += 1;
    return asked === 1 ? route.continue() : route.abort();
  });
  await more.scrollIntoViewIfNeeded();
  await expect(levels).toHaveCount(60);
  await more.scrollIntoViewIfNeeded();
  await expect(more).toHaveText("无法加载，点击重试");
  expect(asked).toBe(2);
  const readAll = page.getByRole("button", { name: "全部标为已读" });
  await readAll.click();
  await expect.poll(() => asked).toBeGreaterThan(2);
  await expect(readAll).toBeEnabled();
  await expect(levels).toHaveCount(30);

  // Signing out posts to an address of its own.
  await page.getByRole("button", { name: "我的账号" }).click();
  await cutOff(page, "/logout.data", () => page.getByRole("button", { name: "退出" }).click());
  await expect(readAll).toBeEnabled();
  await expect(page).toHaveURL("/notifications");

  const guest = await browser.newPage({ baseURL: BASE });
  await guest.goto("/login?next=/settings");
  const code = guest.getByText(/^\d{6}$/);
  await expect(code).toBeVisible();
  const said = await code.innerText();
  for (const tab of ["链接", "口令"]) {
    await cutOff(guest, "/api/v1/auth/code", () => guest.getByRole("tab", { name: tab }).click());
  }
  await expect(code).toHaveText(said);
  // As the bot confirms it.
  await db.query(
    "UPDATE login_tickets SET user_id = (SELECT id FROM users WHERE qq = 10001) WHERE code = $1",
    [said],
  );
  await db.end();
  await guest.waitForURL("/settings");
  await expect(guest.getByLabel("个性签名")).toHaveValue("断网时写的签名");
  await guest.close();
});

test("翻得不像真人的先确认：说是本人的回到原来的页面，说是 AI 助手的按上限接着看", async ({
  page,
}) => {
  await signIn(page, ["--qq", "10001"]);
  const { thread_id } = await threadWithTypos(20005, "who");
  const title = page.getByRole("heading", { name: "有错字的帖子" });

  await askEveryone();
  await page.goto(`/t/${thread_id}?floor=2`);
  await expect(page.getByRole("heading", { name: "请确认浏览者" })).toBeVisible();
  await page.getByRole("button", { name: "我是真人，继续浏览" }).click();
  await expect(title).toBeVisible();
  expect(new URL(page.url()).search).toBe("?floor=2");

  // Also on the way to another page.
  await askEveryone();
  await page.getByRole("link", { name: "网速慢" }).first().click();
  await page.getByRole("button", { name: "我是 AI 助手，按上限继续" }).click();
  await page.waitForURL("/b/slow");
  await expect(page.getByText("此次登录由 AI 助手使用")).toBeVisible();
});

test("由程序控制的浏览器，登录后按 Agent 算，页面上说明怎么接入", async () => {
  // Without what the others start with to pass for people.
  const browser = await chromium.launch({ args: [] });
  const page = await browser.newPage({ baseURL: BASE });
  await page.goto("/login");
  await expect(page.getByText("AI 助手请勿在此登录")).toBeVisible();
  await signIn(page, ["--qq", "10002"]);
  await expect(page.getByText("此次登录由 AI 助手使用")).toBeVisible();
  await browser.close();
});
