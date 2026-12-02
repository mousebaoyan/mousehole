import { createRoute, z } from "@hono/zod-openapi";
import {
  actorOf,
  authorize,
  authorizePosting,
  createRouter,
  errorResponse,
  jsonBody,
  jsonResponse,
  requireWeb,
} from "../../platform/http.ts";
import { rateLimit } from "../../platform/rate-limit.ts";
import { restoreQqAvatar, uploadAvatar } from "./avatars.ts";
import { uploadBackground } from "./backgrounds.ts";
import { BACKGROUNDS, CLEARABLE, FRAMES } from "./customization.ts";
import { BackgroundUrls, settingsJson, SettingsSchema, UserParam } from "./routes.ts";
import { buyLook, clearCustomization } from "./settings.ts";

const AvatarSchema = z.object({ avatar_url: z.string().nullable() });

// A region of a picture, as "x,y,width,height" in pixels.
const Region = z
  .string()
  .regex(/^\d{1,5},\d{1,5},[1-9]\d{0,4},[1-9]\d{0,4}$/, "裁剪的区域格式不正确")
  .transform((v) => {
    const [left, top, width, height] = v.split(",").map(Number);
    return { left, top, width, height };
  });

export const customizationRoutes = createRouter()
  .openapi(
    createRoute({
      method: "delete",
      path: "/users/{user}/customization/{item}",
      summary: "清除不合适的状态或展柜，理由必填，记操作日志（总体设计 §8.16）",
      request: {
        params: UserParam.extend({ item: z.enum(CLEARABLE) }),
        body: jsonBody(z.object({ reason: z.string().trim().min(1).max(200) })),
      },
      responses: {
        204: { description: "已清除" },
        403: errorResponse("不是版主"),
        404: errorResponse("用户不存在"),
      },
    }),
    async (c) => {
      const viewer = authorize(c, "moderate");
      const { user, item } = c.req.valid("param");
      await clearCustomization(actorOf(c, viewer), user, item, c.req.valid("json").reason);
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute({
      method: "put",
      path: "/me/avatar",
      summary:
        "上传头像：multipart 的 file 字段，最大 20MB，裁成 96px 的方图；之后不再跟着 QQ。兑换了动态头像的，动图照常会动，压缩后超过 200KB 的不收",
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
        200: jsonResponse("新头像", AvatarSchema),
        400: errorResponse("不是能识别的图片，或者动图压缩后还太大（avatar_too_large）"),
        413: errorResponse("超过 20MB"),
        429: errorResponse("上传太频繁"),
      },
    }),
    async (c) => {
      const viewer = authorizePosting(c);
      rateLimit(`upload:${viewer.id}`, 30, 10 * 60_000);
      const file = Buffer.from(await c.req.valid("form").file.arrayBuffer());
      return c.json({ avatar_url: await uploadAvatar(actorOf(c, viewer), file) }, 200);
    },
  )
  .openapi(
    createRoute({
      method: "put",
      path: "/me/background",
      summary:
        "上传背景：multipart 的 file 字段，格式同图片上传；card、profile 是在转正后的原图上裁的区域「x,y,宽,高」，card 是方形 1:1（资料卡和手机上的主页），profile 是横版 3:1（宽屏的主页）",
      request: {
        body: {
          required: true,
          content: {
            "multipart/form-data": {
              schema: z.object({
                file: z.instanceof(File).openapi({ type: "string", format: "binary" }),
                card: Region,
                profile: Region,
              }),
            },
          },
        },
      },
      responses: {
        200: jsonResponse("两张背景的地址", BackgroundUrls),
        400: errorResponse("不是能识别的图片，裁的区域超出图片，或者动图太大"),
        403: errorResponse("还没到能上传背景的等级"),
        413: errorResponse("超过 20MB"),
        429: errorResponse("上传太频繁"),
      },
    }),
    async (c) => {
      const viewer = authorizePosting(c);
      rateLimit(`background:${viewer.id}`, 10, 60 * 60_000);
      const { file, card, profile } = c.req.valid("form");
      const picture = Buffer.from(await file.arrayBuffer());
      return c.json(await uploadBackground(actorOf(c, viewer), picture, { card, profile }), 200);
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/me/looks",
      summary:
        "用鼠币兑换动态版，换上照常用 PATCH /me；上传背景的（key 为 custom）和头像（kind 为 avatar）兑换后可以上传动图",
      request: {
        body: jsonBody(
          z.discriminatedUnion("kind", [
            z.object({
              kind: z.literal("background"),
              key: z.enum([...BACKGROUNDS, "custom"]),
            }),
            z.object({ kind: z.literal("frame"), key: z.enum(FRAMES) }),
            z.object({ kind: z.literal("avatar"), key: z.literal("custom") }),
          ]),
        ),
      },
      responses: {
        200: jsonResponse("改好的设置", SettingsSchema),
        400: errorResponse("这一款没有动态版"),
        403: errorResponse(
          "还没够得上这一款的等级（cosmetic_locked），或者鼠币不够（coins_insufficient）",
        ),
        409: errorResponse("兑换过了"),
      },
    }),
    async (c) => {
      requireWeb(c);
      const viewer = authorize(c, "act");
      await buyLook(actorOf(c, viewer), c.req.valid("json"));
      return c.json(await settingsJson(viewer.id), 200);
    },
  )
  .openapi(
    createRoute({
      method: "delete",
      path: "/me/avatar",
      summary: "头像改回跟着 QQ，立刻拉一次 QQ 头像",
      responses: {
        200: jsonResponse("QQ 头像", AvatarSchema),
        502: errorResponse("QQ 头像获取失败"),
      },
    }),
    async (c) => {
      const viewer = authorize(c, "act");
      return c.json({ avatar_url: await restoreQqAvatar(actorOf(c, viewer)) }, 200);
    },
  );
