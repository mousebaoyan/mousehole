import { z } from "@hono/zod-openapi";

export const TagKind = z.enum(["topic", "school", "major"]);
