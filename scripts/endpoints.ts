import { readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { describeApi } from "../server/app.ts";
import { db } from "../server/platform/db.ts";

// Writes docs/endpoints.md from what the routes and their schemas say of themselves; with
// --verify, only checks that it is up to date.

const outFile = "docs/endpoints.md";

type Document = ReturnType<typeof describeApi>;
type Schema = NonNullable<NonNullable<Document["components"]>["schemas"]>[string];

const HEAD = `# 接口清单

> 由 \`pnpm docs:api\` 从代码里各接口的定义生成，不要手改。约定、bot 的认证和代操作、成员同步、事件流和令牌见[接口](api.md)；请求和响应的完整结构见运行中的 \`/api/v1/openapi.json\`。

路径省略 \`/api/v1\` 前缀。「权限」一栏是网页用户需要的身份 / token 需要的范围，「成员」指已登录、没被冻结的账号；写着「版主」而范围是 \`act\` 的，token 要以版主的身份做，还得有 \`moderate\`。「对象」一栏是成功时返回的[对象](#对象)。
`;

// By the start of the path; the first that fits.
const SECTIONS: [title: string, starts: RegExp][] = [
  ["登录与账号", /^\/(?:auth|oauth|me)\b(?!\/sponsorships)/],
  ["用户", /^\/(?:users|badges|coins)\b/],
  ["版块与标签", /^\/(?:site|boards|tags)\b/],
  ["帖子", /^\/(?:threads|suggestions)\b/],
  ["楼层", /^\/(?:posts|boosts|preview)\b/],
  ["搜索", /^\/search\b/],
  ["上传", /^\/uploads\b/],
  ["通知", /^\/(?:notifications|stream|mail|sites)\b/],
  ["赞助", /^\/(?:me\/|admin\/)?sponsor/],
  ["管理后台", /^\/admin\b/],
  ["bot 专用", /^\/bot\b/],
];

const METHODS = ["get", "post", "put", "patch", "delete"] as const;

function cell(text: string) {
  return text.replaceAll("|", "\\|");
}

function nameOf(ref: string) {
  return ref.slice(ref.lastIndexOf("/") + 1);
}

function isRef(schema: Schema): schema is Extract<Schema, { $ref: string }> {
  return "$ref" in schema;
}

function linkTo(name: string) {
  return `[${name}](#${name.toLowerCase()})`;
}

// How a named object that may be null adds that.
const ANYTHING = "object | null";

// What a field says of itself; a named object says it beside the name.
function noteOf(schema: Schema): string {
  if (isRef(schema)) return "";
  return schema.description ?? schema.allOf?.map(noteOf).find((note) => note !== "") ?? "";
}

function typeOf(schema: Schema): string {
  if (isRef(schema)) return nameOf(schema.$ref);
  if (schema.allOf) {
    const types = schema.allOf.map(typeOf);
    const named = types.filter((type) => type !== "" && type !== ANYTHING);
    return named.join(" & ") + (types.includes(ANYTHING) ? " | null" : "");
  }
  const either = schema.anyOf ?? schema.oneOf;
  if (either) return either.map(typeOf).join(" | ");
  if (schema.enum) {
    const values: unknown[] = schema.enum;
    const unlisted = schema.type?.includes("null") && !values.includes(null) ? [null] : [];
    return [...values, ...unlisted].map((value) => JSON.stringify(value)).join(" | ");
  }
  const types = [schema.type ?? []].flat().map((type) => {
    if (type === "array") {
      if (schema.prefixItems) return `[${schema.prefixItems.map(typeOf).join(", ")}]`;
      const item = schema.items ? typeOf(schema.items) : "unknown";
      return / [|&] /.test(item) ? `(${item})[]` : `${item}[]`;
    }
    if (type !== "object") return type;
    if (schema.properties) return `{ ${Object.keys(schema.properties).join(", ")} }`;
    const { additionalProperties: values } = schema;
    return typeof values === "object" ? `{ [key]: ${typeOf(values)} }` : "object";
  });
  return types.join(" | ");
}

// A schema's fields, and those within them that say something of themselves.
function fieldsOf(schema: Schema, within = ""): string[] {
  if (isRef(schema)) return [];
  if (schema.items) return fieldsOf(schema.items, `${within.slice(0, -1)}[].`);
  return Object.entries(schema.properties ?? {}).flatMap(([name, field]) => {
    const optional = schema.required?.includes(name) ? "" : "?";
    const row = `| \`${within}${name}${optional}\` | \`${cell(typeOf(field))}\` | ${cell(noteOf(field))} |`;
    const inner = fieldsOf(field, `${within}${name}.`);
    return inner.some((line) => !line.endsWith("|  |")) ? [row, ...inner] : [row];
  });
}

function tableOf(schema: Schema) {
  const rows = fieldsOf(schema);
  return rows.length === 0
    ? []
    : [["| 字段 | 类型 | 说明 |", "| --- | --- | --- |", ...rows].join("\n")];
}

function objectOf([name, schema]: [string, Schema]) {
  const lines = [`### ${name}`];
  if (isRef(schema)) return lines;
  if (schema.description) lines.push(schema.description);
  const either = schema.anyOf ?? schema.oneOf;
  if (either) {
    lines.push("以下几种之一：", ...either.flatMap(tableOf));
  } else if (schema.allOf) {
    const base = schema.allOf.flatMap((part) => (isRef(part) ? [nameOf(part.$ref)] : []));
    lines.push(`${base.map(linkTo).join("、")} 的字段，加上：`);
    lines.push(...schema.allOf.flatMap(tableOf));
  } else {
    lines.push(...tableOf(schema));
  }
  return lines;
}

function objectsIn(schema: Schema): string[] {
  if (isRef(schema)) return [nameOf(schema.$ref)];
  return [
    ...(schema.allOf ?? []),
    ...(schema.anyOf ?? []),
    ...(schema.items ? [schema.items] : []),
    ...Object.values(schema.properties ?? {}),
  ].flatMap(objectsIn);
}

// What a response in JSON holds; the document's own types leave responses open.
const Json = z
  .object({ content: z.object({ "application/json": z.object({ schema: z.custom<Schema>() }) }) })
  .transform((response) => response.content["application/json"].schema);

function sectionsOf(document: Document) {
  const rows = new Map(SECTIONS.map(([title]): [string, string[]] => [title, []]));
  for (const [path, item] of Object.entries(document.paths ?? {})) {
    const section = SECTIONS.find(([, starts]) => starts.test(path));
    if (!section) throw new Error(`No section for ${path}`);
    for (const method of METHODS) {
      const route = item[method];
      if (!route) continue;
      const { summary, description, responses } = route;
      const says = description ? `${summary}<br>${description}` : summary;
      const objects = Object.entries(responses ?? {})
        .filter(([status]) => status.startsWith("2"))
        .flatMap(([, response]) => objectsIn(Json.safeParse(response).data ?? {}));
      const cells = [
        method.toUpperCase(),
        `\`${path}\``,
        says,
        [...new Set(objects)].map(linkTo).join("、"),
        route["x-access"],
      ];
      rows.get(section[0])?.push(`| ${cells.map((text) => cell(String(text))).join(" | ")} |`);
    }
  }
  const head = ["| 方法 | 路径 | 说明 | 对象 | 权限 |", "| --- | --- | --- | --- | --- |"];
  return [...rows].flatMap(([title, lines]) => [`## ${title}`, [...head, ...lines].join("\n")]);
}

const document = describeApi();
const schemas = Object.entries(document.components?.schemas ?? {});
const written = `${[HEAD.trim(), ...sectionsOf(document), "## 对象", ...schemas.flatMap(objectOf)].join("\n\n")}\n`;
if (!process.argv.includes("--verify")) writeFileSync(outFile, written);
else if (readFileSync(outFile, "utf8") !== written) {
  console.error(`${outFile} 和代码对不上，运行 pnpm docs:api 重新生成`);
  process.exitCode = 1;
}
await db.destroy();
