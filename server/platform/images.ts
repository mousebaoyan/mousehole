import sharp, { type Sharp } from "sharp";
import { AppError } from "./errors.ts";

// libvips caches decoded images and uses a thread per core by default; this process has little
// memory to spare, so one thread, and one image at a time: the largest allowed take 200MB.
sharp.cache(false);
sharp.concurrency(1);

// The large copy is this long, or longer where its short side would come out under READABLE:
// fitted whole, a long screenshot would be too narrow to read. No WebP is longer than WEBP_MAX.
const LARGE = 2048;
const READABLE = 1080;
const WEBP_MAX = 16_383;
// The page's copy: twice and more what shows there (uploads/service.ts).
const DISPLAY = { width: 960, height: 1400 };
// A still picture taller than this many of its widths is a long screenshot: the page has its top.
export const TALLEST = 2.5;

export function isLong({ width, height }: Size) {
  return height > width * TALLEST;
}
// Rejects decompression bombs: a small file that decodes into a huge picture.
const MAX_PIXELS = 40_000_000;
const FORMATS = new Set(["jpeg", "png", "webp", "gif", "avif"]);

let last: Promise<unknown> = Promise.resolve();

function inTurn<T>(job: () => Promise<T>) {
  const result = last.then(job);
  last = result.catch(() => {});
  return result;
}

function invalid(): never {
  throw new AppError(400, "invalid_image", "只能上传 JPEG、PNG、WebP、GIF 或 AVIF 图片");
}

// Decoding checks it really is an image. Out comes WebP without metadata, turned upright: the
// large copy, and for still images the page's. Animated ones keep their frames and only the large
// copy.
export async function processImage(input: Buffer) {
  return inTurn(async () => {
    const image = sharp(input, { animated: true, limitInputPixels: MAX_PIXELS, failOn: "error" });
    const meta = await image.metadata().catch(invalid);
    if (!FORMATS.has(meta.format)) invalid();
    const animated = (meta.pages ?? 1) > 1;
    const { width, height } = meta.autoOrient;
    // An animated picture's height covers every frame stacked.
    const frame = meta.pageHeight ?? height;
    const ratio = Math.max(width, frame) / Math.min(width, frame);
    const side = Math.min(WEBP_MAX, Math.max(LARGE, Math.round(READABLE * ratio)));
    const large = await image
      .clone()
      .autoOrient()
      .resize({ width: side, height: side, fit: "inside", withoutEnlargement: true })
      .webp({ quality: 80 })
      .toBuffer({ resolveWithObject: true })
      .catch(invalid);
    // What is stored, which the post's HTML goes by as well.
    const size = {
      width: large.info.width,
      height: large.info.pageHeight ?? large.info.height,
    };
    const display = animated
      ? null
      : await pageCopy(image.clone().autoOrient(), { width, height }, isLong(size)).catch(invalid);
    return { large: large.data, display, ...size, animated };
  });
}

function pageCopy(image: Sharp, { width, height }: Size, long: boolean) {
  const top = { left: 0, top: 0, width, height: Math.min(height, Math.round(width * TALLEST)) };
  return (long ? image.extract(top) : image)
    .resize({ ...DISPLAY, fit: "inside", withoutEnlargement: true })
    .webp({ quality: 78 })
    .toBuffer();
}

// Avatars show at 40px at most, so 96px covers screens at twice the density. An animated
// picture keeps its frames when `animate` allows, else only its first.
const AVATAR = 96;

export async function processAvatar(input: Buffer, animate: boolean) {
  return inTurn(async () => {
    const image = sharp(input, {
      animated: animate,
      limitInputPixels: MAX_PIXELS,
      failOn: "error",
    });
    const meta = await image.metadata().catch(invalid);
    if (!FORMATS.has(meta.format)) invalid();
    const animated = animate && (meta.pages ?? 1) > 1;
    const file = await image
      .autoOrient()
      .resize(AVATAR, AVATAR, { fit: "cover" })
      .webp({ quality: animated ? 60 : 80 })
      .toBuffer()
      .catch(invalid);
    return { animated, file };
  });
}

type Size = { width: number; height: number };
export type Region = Size & { left: number; top: number };

// Cuts each region out of the picture turned upright, and fits it to its size without enlarging
// it: `still` for a still picture, `moving` for an animated one, which keeps its frames when
// `animate` allows, else only its first. Regions are in pixels of the upright picture.
export async function cropImage(
  input: Buffer,
  crops: { region: Region; still: Size; moving: Size }[],
  animate: boolean,
) {
  return inTurn(async () => {
    const image = sharp(input, {
      animated: animate,
      limitInputPixels: MAX_PIXELS,
      failOn: "error",
    });
    const meta = await image.metadata().catch(invalid);
    if (!FORMATS.has(meta.format)) invalid();
    const animated = animate && (meta.pages ?? 1) > 1;
    // An animated picture's height covers every frame stacked; such pictures carry no EXIF.
    const { width } = meta.autoOrient;
    const height = animated ? (meta.pageHeight ?? meta.height) : meta.autoOrient.height;
    if (crops.some(({ region: r }) => r.left + r.width > width || r.top + r.height > height)) {
      throw new AppError(400, "invalid_crop", "裁剪的区域超出了图片");
    }
    const files: Buffer[] = [];
    for (const { region, still, moving } of crops) {
      files.push(
        await image
          .clone()
          .autoOrient()
          .extract(region)
          .resize({ ...(animated ? moving : still), fit: "cover", withoutEnlargement: true })
          .webp({ quality: animated ? 60 : 78 })
          .toBuffer()
          .catch(invalid),
      );
    }
    return { animated, files };
  });
}
