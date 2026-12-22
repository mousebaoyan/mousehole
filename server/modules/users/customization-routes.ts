import { z } from "@hono/zod-openapi";
import {
  actorOf,
  createRouter,
  errorResponse,
  jsonBody,
  jsonResponse,
} from "../../platform/http.ts";
import { createRoute, may } from "../../platform/route.ts";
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
    createRoute(may.moderate, {
      method: "delete",
      path: "/users/{user}/customization/{item}",
      summary: "清除不合适的个性化",
      description:
        "总体设计 §8.16。`item` 为 `background`、`status` 或 `showcase`，带 `{ reason }`，理由必填，记操作日志",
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
      const { viewer } = c.var;
      const { user, item } = c.req.valid("param");
      await clearCustomization(actorOf(c, viewer), user, item, c.req.valid("json").reason);
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute(may.post, {
      method: "put",
      path: "/me/avatar",
      summary: "上传头像",
      description:
        "multipart 的 `file` 字段，最大 20MB，格式同图片上传，裁成 96px 的方图；之后不再跟着 QQ 刷新。动图只留第一帧，兑换了动态头像的照常会动，压缩后超过 200KB 返回 `400 avatar_too_large`。返回 `{ avatar_url }`",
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
      const { viewer } = c.var;
      rateLimit(`upload:${viewer.id}`, 30, 10 * 60_000);
      const file = Buffer.from(await c.req.valid("form").file.arrayBuffer());
      return c.json({ avatar_url: await uploadAvatar(actorOf(c, viewer), file) }, 200);
    },
  )
  .openapi(
    createRoute(may.post, {
      method: "put",
      path: "/me/background",
      summary: "上传背景",
      description:
        "总体设计 §8.16。multipart 的 `file` 字段，格式和大小同图片上传；`card`、`profile` 是在原图（按 EXIF 转正以后）上裁的区域 `x,y,宽,高`，单位像素，`card` 是方形 1:1（资料卡和手机上的主页用），`profile` 是横版 3:1（宽屏的主页用）。返回 `{ card_url, profile_url }`。L3 以下返回 `403 cosmetic_locked`；裁的区域超出图片返回 `400 invalid_crop`；没兑换上传背景的动态版时动图只留第一帧；动图压缩后方形超过 800KB 或横版超过 1MB 返回 `400 background_too_large`；每人每小时最多 10 次",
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
      const { viewer } = c.var;
      rateLimit(`background:${viewer.id}`, 10, 60 * 60_000);
      const { file, card, profile } = c.req.valid("form");
      const picture = Buffer.from(await file.arrayBuffer());
      return c.json(await uploadBackground(actorOf(c, viewer), picture, { card, profile }), 200);
    },
  )
  .openapi(
    createRoute(may.onWeb.act, {
      method: "post",
      path: "/me/looks",
      summary: "用鼠币兑换动态版",
      description:
        "总体设计 §8.16。`{ kind, key }`，`kind` 为 `background`、`frame` 或 `avatar`，上传背景的和动态头像的 `key` 为 `custom`，兑换后可以上传动图。只是兑换，换上照常用 `PATCH /me`。返回设置，同 `GET /me/settings`。这一款没有动态版返回 `400 invalid_request`；还没够得上这一款的等级返回 `403 cosmetic_locked`；鼠币不够返回 `403 coins_insufficient`；兑换过了返回 `409 look_owned`",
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
      const { viewer } = c.var;
      await buyLook(actorOf(c, viewer), c.req.valid("json"));
      return c.json(await settingsJson(viewer.id), 200);
    },
  )
  .openapi(
    createRoute(may.act, {
      method: "delete",
      path: "/me/avatar",
      summary: "头像改回跟着 QQ",
      description:
        "立刻拉一次 QQ 头像，返回 `{ avatar_url }`；拉取失败返回 `502 fetch_failed`，头像不变",
      responses: {
        200: jsonResponse("QQ 头像", AvatarSchema),
        502: errorResponse("QQ 头像获取失败"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      return c.json({ avatar_url: await restoreQqAvatar(actorOf(c, viewer)) }, 200);
    },
  );
