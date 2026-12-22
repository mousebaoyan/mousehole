import type { InferResponseType } from "hono/client";
import type { createApi } from "./api.server.ts";

// What pages get from /api/v1, for components shared between routes.
export type Api = ReturnType<typeof createApi>;

export type ThreadDetail = InferResponseType<Api["threads"][":id"]["$get"], 200>;
export type ThreadItem = InferResponseType<Api["threads"]["$get"], 200>["items"][number];
export type PostItem = InferResponseType<
  Api["threads"][":id"]["posts"]["$get"],
  200
>["items"][number];
export type UserBrief = ThreadItem["posters"][number];
// Someone found by name or QQ number.
export type UserFound = InferResponseType<Api["users"]["$get"], 200>["items"][number];
// A person, or someone anonymous by their number in the thread (design §8.12).
export type Writer = PostItem["author"];
