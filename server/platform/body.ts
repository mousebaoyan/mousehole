import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { createMiddleware } from "hono/factory";
import { AppError } from "./errors.ts";

const MB = 1024 * 1024;
const gunzipAsync = promisify(gunzip);

// Images up to 20MB; a full member list is the largest JSON a bot sends. Anyone may register an
// Agent, and what it says of itself is short.
function limitFor(path: string) {
  if (["/api/v1/uploads", "/api/v1/me/avatar", "/api/v1/me/background"].includes(path)) {
    return 20 * MB;
  }
  if (path === "/oauth/register") return 4 * 1024;
  return /^\/api\/v1\/bot\/groups\/[^/]+\/members$/.test(path) ? 4 * MB : MB;
}

function tooLarge(): never {
  throw new AppError(413, "payload_too_large", "请求内容过大");
}

// Reads a stream whole, giving up with `overflow` once it passes `maxSize` bytes.
export async function readCapped(
  stream: ReadableStream<Uint8Array>,
  maxSize: number,
  overflow: () => never,
) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.byteLength;
    if (size > maxSize) overflow();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// Caps request bodies and unpacks `Content-Encoding: gzip`. The cap applies to the unpacked
// size too, so a small compressed body can't expand without bound.
export const requestBody = createMiddleware(async (c, next) => {
  const raw = c.req.raw;
  if (!raw.body) return next();
  const maxSize = limitFor(c.req.path);
  const length = raw.headers.get("content-length");
  const gzip = raw.headers.get("content-encoding") === "gzip";
  if (Number(length) > maxSize) tooLarge();
  if (length !== null && !gzip) return next();

  // The size isn't known up front, or what counts is the unpacked size: read it all here.
  const read = await readCapped(raw.body, maxSize, tooLarge);
  const body = gzip
    ? await gunzipAsync(read, { maxOutputLength: maxSize }).catch((error: unknown) => {
        if (error instanceof RangeError) tooLarge();
        throw new AppError(400, "invalid_request", "gzip 请求体无法解压", { cause: error });
      })
    : read;
  const headers = new Headers(raw.headers);
  headers.delete("content-encoding");
  headers.delete("transfer-encoding");
  headers.set("content-length", String(body.byteLength));
  // From the URL, not the request: the Node server's lightweight requests can't be copied
  // into a real Request.
  c.req.raw = new Request(raw.url, { method: raw.method, headers, body });
  return next();
});

// What PostgreSQL can't hold: U+0000 in text, half of a surrogate pair in jsonb. In JSON they are
// always written as escapes, which browsers use for little else.
function storable(json: string) {
  let fine = true;
  try {
    JSON.parse(json, (key, value: unknown) => {
      for (const text of [key, value]) {
        if (typeof text === "string" && (text.includes("\0") || !text.isWellFormed())) fine = false;
      }
      return value;
    });
  } catch {
    // Not JSON at all, which the route's own check says.
    return true;
  }
  return fine;
}

export const storableText = createMiddleware(async (c, next) => {
  const json = c.req.header("content-type")?.startsWith("application/json")
    ? await c.req.text()
    : "";
  if (c.req.url.includes("%00") || (json.includes("\\u") && !storable(json))) {
    throw new AppError(400, "invalid_request", "内容里有无法保存的字符");
  }
  return next();
});
