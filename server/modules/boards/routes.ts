import { z } from "@hono/zod-openapi";
import { reachOf, GUEST } from "../../platform/access.ts";
import {
  actorOf,
  type Asking,
  changesTo,
  createRouter,
  errorResponse,
  IdParam,
  Int,
  jsonBody,
  jsonResponse,
} from "../../platform/http.ts";
import { createRoute, may } from "../../platform/route.ts";
import { TagKind } from "./schemas.ts";
import {
  createBoard,
  createTag,
  deleteBoard,
  deleteTag,
  getBoard,
  listBoards,
  listTags,
  mergeTag,
  updateBoard,
  updateTag,
  postingRefusal,
} from "./service.ts";

const Visibility = z.enum(["public", "members"]);
const PostRole = z.enum(["user", "moderator"]);
const DefaultKind = z.enum(["discussion", "question"]);
const ReviewMode = z.enum(["after", "before"]);

const BoardSchema = z
  .object({
    id: z.number(),
    slug: z.string(),
    name: z.string(),
    description: z.string(),
    color: z.string(),
    visibility: Visibility.meta({ description: "public：公开；members：仅成员" }),
    read_level: z.number().meta({
      description: "仅成员的版块还要几级才能看，0 不限；版主和管理员不受限",
    }),
    post_role: PostRole.meta({ description: "谁能发帖。user：成员；moderator：版主" }),
    post_level: z.number().meta({ description: "成员要几级才能发帖，0 不限" }),
    default_kind: DefaultKind.meta({ description: "发帖时默认的类型：discussion 或 question" }),
    review_mode: ReviewMode.meta({
      description: "after：先发后审；before：先审后发，版主以外的人发的内容通过审核才公开",
    }),
    thread_count: z.number(),
    can_read: z.boolean().meta({ description: "自己的等级够不够看；列表里也有还看不了的版块" }),
    can_post: z.boolean().meta({ description: "自己能不能在这里发帖、把帖子移到这里" }),
  })
  .openapi("Board");

const TagSchema = z
  .object({
    id: z.number(),
    name: z.string(),
    kind: TagKind.meta({ description: "topic：话题；school：院校；major：方向" }),
    short_names: z.array(z.string()).meta({
      description: "院校的简称，搜索和选标签时和全称一样用；其他标签没有",
    }),
    thread_count: z.number(),
  })
  .openapi("Tag");

const BoardFields = z.object({
  name: z.string().trim().min(1).max(20),
  description: z.string().trim().max(100),
  color: z
    .string()
    .regex(/^#[0-9a-f]{6}$/i, "颜色要写成 #rrggbb")
    .transform((c) => c.toLowerCase()),
  visibility: Visibility,
  read_level: z
    .number()
    .int()
    .min(0)
    .max(5)
    .meta({ description: "大于 0 时版块自动变为仅成员；改成公开时归零" }),
  post_role: PostRole,
  post_level: z.number().int().min(0).max(5),
  default_kind: DefaultKind,
  review_mode: ReviewMode,
});

// One run of characters each, as a search is taken apart (search/schools.ts).
const ShortName = z
  .string()
  .trim()
  .max(20)
  .regex(
    /^(?:\p{Script=Han}{2,}|[a-z\d]{2,})$/iu,
    "简称请写两个字以上，只用汉字，或者只用字母和数字",
  );

const TagFields = z.object({
  name: z.string().trim().min(1).max(20),
  kind: TagKind,
  short_names: z.array(ShortName).max(10, "简称最多 10 个").optional(),
});

const SlugParam = z.object({ slug: z.string() });

// With what the visitor may do there.
function boardJson(c: Asking, board: Awaited<ReturnType<typeof getBoard>>) {
  const { viewer, token } = c.var;
  const reach = reachOf(viewer, token);
  return {
    ...board,
    can_read: reach === GUEST || board.read_level <= reach,
    can_post: viewer !== null && postingRefusal(viewer, board) === null,
  };
}

const boardResponse = jsonResponse("版块", BoardSchema);

const tagResponse = jsonResponse("标签", TagSchema);

export const boardsRoutes = createRouter()
  .openapi(
    createRoute(may.guest, {
      method: "get",
      path: "/boards",
      summary: "版块列表，按后台排好的顺序",
      description: "访客看不到仅成员版块，成员看得到等级不够的版块（`read_level` 比自己高）",
      responses: {
        200: jsonResponse("全部版块", z.object({ items: z.array(BoardSchema) })),
      },
    }),
    async (c) => {
      const boards = await listBoards(reachOf(c.var.viewer, c.var.token));
      return c.json({ items: boards.map((b) => boardJson(c, b)) }, 200);
    },
  )
  .openapi(
    createRoute(may.guest, {
      method: "get",
      path: "/boards/{slug}",
      summary: "版块信息",
      description: "访客看仅成员版块返回 `404 board_not_found`",
      request: { params: SlugParam },
      responses: { 200: boardResponse, 404: errorResponse("版块不存在，或者访客看仅成员版块") },
    }),
    async (c) => {
      const board = await getBoard(c.req.valid("param").slug, reachOf(c.var.viewer, c.var.token));
      return c.json(boardJson(c, board), 200);
    },
  )
  .openapi(
    createRoute(may.admin, {
      method: "post",
      path: "/boards",
      summary: "新建版块",
      description:
        "`slug`（小写字母、数字和短横线，建好后不能改）、`name`，以及可选的 `description`、`color`、`visibility`、`read_level`、`post_role`、`post_level`、`default_kind`、`review_mode`（不带时先发后审）。`read_level` 大于 0 时版块自动是仅成员，`visibility` 改成公开时 `read_level` 归零；排在最后。地址重复返回 `409 board_exists`",
      request: {
        body: jsonBody(
          BoardFields.partial().extend({
            slug: z
              .string()
              .regex(/^[a-z][a-z0-9-]{0,31}$/, "地址只能用小写字母、数字和短横线，以字母开头"),
            name: BoardFields.shape.name,
          }),
        ),
      },
      responses: {
        201: boardResponse,
        403: errorResponse("不是管理员"),
        409: errorResponse("这个地址已经有版块在用了"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      return c.json(boardJson(c, await createBoard(actorOf(c, viewer), c.req.valid("json"))), 201);
    },
  )
  .openapi(
    createRoute(may.admin, {
      method: "patch",
      path: "/boards/{slug}",
      summary: "修改版块，只改带了的字段",
      description: "`position` 把版块移到第几位（从 0 开始），其他版块依次顺延",
      request: {
        params: SlugParam,
        body: jsonBody(
          BoardFields.partial().extend({ position: z.number().int().min(0).optional() }),
        ),
      },
      responses: {
        200: boardResponse,
        403: errorResponse("不是管理员"),
        404: errorResponse("版块不存在"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      const { slug } = c.req.valid("param");
      const board = await updateBoard(actorOf(c, viewer), slug, c.req.valid("json"));
      return c.json(boardJson(c, board), 200);
    },
  )
  .openapi(
    createRoute(may.admin, {
      method: "delete",
      path: "/boards/{slug}",
      summary: "删除版块",
      description: "有过帖子（包括已删除的）的版块返回 `409 board_not_empty`",
      request: { params: SlugParam },
      responses: {
        204: { description: "已删除" },
        403: errorResponse("不是管理员"),
        404: errorResponse("版块不存在"),
        409: errorResponse("版块里有过帖子"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      await deleteBoard(actorOf(c, viewer), c.req.valid("param").slug);
      return c.body(null, 204);
    },
  )
  .openapi(
    createRoute(may.guest, {
      method: "get",
      path: "/tags",
      summary: "标签列表",
      description: "话题、院校、方向依次排列，同一类里用得多的在前",
      responses: {
        200: jsonResponse("全部标签", z.object({ items: z.array(TagSchema) })),
      },
    }),
    async (c) => c.json({ items: await listTags() }, 200),
  )
  .openapi(
    createRoute(may.moderate, {
      method: "post",
      path: "/tags",
      summary: "新建标签",
      description:
        "`{ name, kind, short_names? }`，`short_names` 是院校的简称；重名返回 `409 tag_exists`",
      request: { body: jsonBody(TagFields) },
      responses: {
        201: tagResponse,
        403: errorResponse("不是版主"),
        409: errorResponse("已经有这个标签了"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      return c.json(await createTag(actorOf(c, viewer), c.req.valid("json")), 201);
    },
  )
  .openapi(
    createRoute(may.moderate, {
      method: "patch",
      path: "/tags/{id}",
      summary: "修改标签的名字、类别或简称，只改带了的字段",
      description: "新名字已有标签在用时返回 `409 tag_exists`",
      request: { params: IdParam, body: jsonBody(changesTo(TagFields)) },
      responses: {
        200: tagResponse,
        403: errorResponse("不是版主"),
        404: errorResponse("标签不存在"),
        409: errorResponse("新名字已经有标签在用了，可以合并过去"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      const { id } = c.req.valid("param");
      return c.json(await updateTag(actorOf(c, viewer), id, c.req.valid("json")), 200);
    },
  )
  .openapi(
    createRoute(may.moderate, {
      method: "post",
      path: "/tags/{id}/merge",
      summary: "把标签合并到另一个",
      description: "`{ into }`。帖子都改用那个标签，这个标签删除",
      request: { params: IdParam, body: jsonBody(z.object({ into: Int })) },
      responses: {
        200: { ...tagResponse, description: "合并后的标签" },
        403: errorResponse("不是版主"),
        404: errorResponse("标签不存在"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      const { id } = c.req.valid("param");
      return c.json(await mergeTag(actorOf(c, viewer), id, c.req.valid("json").into), 200);
    },
  )
  .openapi(
    createRoute(may.moderate, {
      method: "delete",
      path: "/tags/{id}",
      summary: "删除标签",
      description: "帖子上的这个标签一并去掉",
      request: { params: IdParam },
      responses: {
        204: { description: "已删除" },
        403: errorResponse("不是版主"),
        404: errorResponse("标签不存在"),
      },
    }),
    async (c) => {
      const { viewer } = c.var;
      await deleteTag(actorOf(c, viewer), c.req.valid("param").id);
      return c.body(null, 204);
    },
  );
