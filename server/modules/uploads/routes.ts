import { readFile } from "node:fs/promises";
import { z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { env } from "../../platform/env.ts";
import { AppError } from "../../platform/errors.ts";
import { createRouter, errorResponse, jsonBody, jsonResponse } from "../../platform/http.ts";
import { createRoute, may } from "../../platform/route.ts";
import { rateLimit } from "../../platform/rate-limit.ts";
import { fetchUpload, storeUpload, UPLOADS_DIR } from "./service.ts";
import { SITE_NAME } from "../../platform/site.ts";

const UploadSchema = z
  .object({ id: z.number(), url: z.string(), width: z.number(), height: z.number() })
  .openapi("Upload");

export const uploadsRoutes = createRouter()
  .openapi(
    createRoute(may.post, {
      method: "post",
      path: "/uploads",
      summary: "上传图片",
      description:
        "multipart 的 `file` 字段（JPEG、PNG、WebP、GIF、AVIF，最大 20MB）。返回的 `url` 是大图的地址，写进正文用它，同一张图再传返回同一个。不是能识别的图片返回 `400 invalid_image`；每人 10 分钟最多 30 张",
      request: {
        body: {
          required: true,
          content: {
            "multipart/form-data": {
              schema: z.object({
                file: z.instanceof(File).openapi({ type: "string", format: "binary" }),
              }),
            },
          },
        },
      },
      responses: {
        201: jsonResponse(
          "url 是大图的地址，写进正文时用它；页面上显示的是 960px 宽的一档",
          UploadSchema,
        ),
        400: errorResponse("不是能识别的图片"),
        413: errorResponse("超过 20MB"),
        429: errorResponse("上传太频繁"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      rateLimit(`upload:${viewer.id}`, 30, 10 * 60_000);
      const { file } = c.req.valid("form");
      return c.json(await storeUpload(viewer.id, Buffer.from(await file.arrayBuffer())), 201);
    },
  )
  .openapi(
    createRoute(may.post, {
      method: "post",
      path: "/uploads/fetch",
      summary: "转存 QQ 的图片",
      description:
        "`{ url }`。论坛下载并转存，只接受 QQ 的图片域名（`multimedia.nt.qq.com.cn`、`gchat.qpic.cn`、`gxh.vip.qq.com`），不跟随跳转，15 秒超时；下载失败返回 `502 fetch_failed`",
      request: {
        body: jsonBody(z.object({ url: z.string().max(2000) })),
      },
      responses: {
        201: jsonResponse("同上传", UploadSchema),
        400: errorResponse("不是 QQ 的图片地址，或者不是图片"),
        502: errorResponse("下载失败，链接可能已经过期"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      rateLimit(`upload:${viewer.id}`, 30, 10 * 60_000);
      return c.json(await fetchUpload(viewer.id, c.req.valid("json").url), 201);
    },
  );

const SITE = new URL(env.PUBLIC_URL).origin;

// The files themselves. Their names come from their content, so they never change and can be
// cached for a year. The route's pattern admits only such names. Other sites' pages may not
// show them (design §11.2); opened directly, as from QQ, there is no Referer and they show.
export async function serveUpload(c: Context) {
  const referer = c.req.header("referer");
  if (referer !== undefined && URL.parse(referer)?.origin !== SITE) {
    throw new AppError(403, "forbidden", `图片只能在${SITE_NAME}的页面中显示`);
  }
  const path = `${UPLOADS_DIR}/${c.req.param("dir")}/${c.req.param("file")}`;
  const file = await readFile(path).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw new AppError(404, "not_found", "图片不存在");
    }
    throw error;
  });
  return c.body(file, 200, {
    "content-type": "image/webp",
    "cache-control": "public, max-age=31536000, immutable",
  });
}
