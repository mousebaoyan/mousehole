import { z } from "@hono/zod-openapi";
import {
  actorOf,
  createRouter,
  errorResponse,
  IdParam,
  jsonResponse,
  readerOf,
  whoIs,
} from "../../platform/http.ts";
import { createRoute, may, only } from "../../platform/route.ts";
import { UserBriefSchema } from "../users/schemas.ts";
import { cancelLottery, enter, getLottery, leave, listEntries } from "./lotteries.ts";
import { lotteryJson, LotterySchema } from "./schemas.ts";
import { getThread } from "./service.ts";

const lotteryResponse = jsonResponse("抽奖", LotterySchema);

const notFound = errorResponse("帖子不存在，或者不是抽奖帖");

export const lotteryRoutes = createRouter()
  .openapi(
    createRoute(may.post, {
      method: "put",
      path: "/threads/{id}/lottery/entry",
      summary: "参与抽奖",
      description:
        "已经参与的不变。只用于 `entry` 为 `button` 的抽奖，回复参与的返回 `403`。楼主、帖子锁定（`thread_locked`）、待审核或已隐藏返回 `403`，等级不够返回 `403 level_required`，已开奖、过了开奖时间或已取消返回 `403 lottery_closed`；不是抽奖帖返回 `404 lottery_not_found`。返回抽奖",
      request: { params: IdParam },
      responses: {
        200: lotteryResponse,
        403: errorResponse(
          "不是成员、被禁言、是楼主、等级不够（level_required）、已开奖或已取消（lottery_closed）、帖子已锁定或不公开，或者是回复参与的抽奖",
        ),
        404: notFound,
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      const thread = await getThread(c.req.valid("param").id, readerOf(c));
      await enter(actorOf(c, viewer), whoIs(c, viewer), thread.id);
      return c.json(lotteryJson(await getLottery(thread.id, viewer.id)), 200);
    },
  )
  .openapi(
    createRoute(may.act, {
      method: "delete",
      path: "/threads/{id}/lottery/entry",
      summary: "退出抽奖",
      description: "没参与的不变。错误同参与抽奖。返回抽奖",
      request: { params: IdParam },
      responses: {
        200: lotteryResponse,
        403: errorResponse("已开奖或已取消（lottery_closed），或者是回复参与的抽奖"),
        404: notFound,
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      const thread = await getThread(c.req.valid("param").id, readerOf(c));
      await leave(actorOf(c, viewer), viewer, thread.id);
      return c.json(lotteryJson(await getLottery(thread.id, viewer.id)), 200);
    },
  )
  .openapi(
    createRoute(only("楼主、版主", may.act), {
      method: "post",
      path: "/threads/{id}/lottery/cancel",
      summary: "开奖前取消抽奖",
      description: "参与的人收到站内通知。已开奖或已取消返回 `403 lottery_closed`。返回抽奖",
      request: { params: IdParam },
      responses: {
        200: lotteryResponse,
        403: errorResponse("不是楼主或版主，或者已开奖、已取消（lottery_closed）"),
        404: notFound,
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      const thread = await getThread(c.req.valid("param").id, readerOf(c));
      await cancelLottery(actorOf(c, viewer), whoIs(c, viewer), thread.id);
      return c.json(lotteryJson(await getLottery(thread.id, viewer.id)), 200);
    },
  )
  .openapi(
    createRoute(only("成员", may.read), {
      method: "get",
      path: "/threads/{id}/lottery/entries",
      summary: "参与抽奖的人",
      description:
        "`{ items: [{ user, prize }] }`，`prize` 是中了第几个奖项（从 0 数），没中为 `null`。开奖前按参与的先后，开奖后按抽中的先后，就是复核时排出的顺序",
      request: { params: IdParam },
      responses: {
        200: jsonResponse(
          "参与的人",
          z.object({
            items: z.array(
              z.object({
                user: UserBriefSchema,
                prize: z
                  .number()
                  .nullable()
                  .meta({ description: "中了第几个奖项，从 0 数；没中为 null" }),
              }),
            ),
          }),
        ),
        401: errorResponse("没有登录"),
        404: notFound,
      },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      const thread = await getThread(id, readerOf(c));
      return c.json({ items: await listEntries(thread.lottery, id) }, 200);
    },
  );
