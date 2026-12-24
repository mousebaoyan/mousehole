import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";
import {
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Maximize,
  X,
  ZoomIn,
  ZoomOut,
} from "~/components/icons";
import { Button } from "~/components/ui/button";
import { cn } from "~/cn";

// An image of a post: what it shows on the page, the large copy, its description, and whether it is
// a long screenshot, of which the page has the top.
export type ViewerImage = { src: string; href: string; alt: string; long: boolean };

const MAX_SCALE = 8;
// How far a finger moves before it's a drag rather than a tap, and a swipe to the next image.
const DRAG = 6;
const SWIPE = 60;
// A flick goes on for this many milliseconds at the finger's speed.
const FLICK = 300;

type View = { scale: number; x: number; y: number };
const FIT: View = { scale: 1, x: 0, y: 0 };

// Under a finger, after a button or the wheel, and after a flick.
const MOTIONS = {
  none: "none",
  ease: "transform 200ms ease-out",
  flick: "transform 700ms cubic-bezier(0.1, 0.7, 0.3, 1)",
};

// The images of a post, full screen: the wheel, a pinch, the buttons or a double tap zoom in
// around where they point; dragging moves what is larger than the screen; arrows, the keys or a
// swipe go through the post's images. A long screenshot starts at its top, as wide as is good to
// read, and the wheel or a flick runs down it. Shows the page's copy until the large one has loaded.
export function ImageViewer({
  images,
  start,
  onClose,
}: {
  images: ViewerImage[];
  start: number;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const sheet = useRef<HTMLDivElement>(null);
  const picture = useRef<HTMLImageElement>(null);
  const [index, setIndex] = useState(start);
  const [view, setView] = useState(FIT);
  const [loaded, setLoaded] = useState<string | null>(null);
  const [motion, setMotion] = useState<"none" | "ease" | "flick">("ease");
  const pointers = useRef(new Map<number, { x: number; y: number; at: number }>());
  const gesture = useRef<{
    view: View;
    moved: boolean;
    spread: number;
    startX: number;
    startY: number;
    speed: { x: number; y: number };
    onImage: boolean;
  } | null>(null);
  const lastTap = useRef(0);
  // Set by a tap on the dark; the viewer closes on the click that follows, as closing sooner leaves
  // that click to the page below, where it can open an image again.
  const closing = useRef(false);
  const image = images[index];

  useEffect(() => dialog.current?.showModal(), []);

  // The large copy, swapped in once it has loaded.
  useEffect(() => {
    const large = new Image();
    large.addEventListener("load", () => setLoaded(image.href));
    large.src = image.href;
  }, [image.href]);

  // What is larger than the screen can be moved until its edge shows, and no further. A long
  // screenshot hangs from the top, starting under the buttons, the others are in the middle.
  function hold({ scale, x, y }: View): View {
    if (!stage.current || !sheet.current || !picture.current) return FIT;
    const { clientWidth, clientHeight } = stage.current;
    const height = image.long ? sheet.current.scrollHeight : picture.current.offsetHeight;
    const over = Math.max(height * scale - clientHeight, 0);
    const side = Math.max(picture.current.offsetWidth * scale - clientWidth, 0) / 2;
    const top = image.long ? (clientHeight * (scale - 1)) / 2 : over / 2;
    return {
      scale,
      x: Math.min(Math.max(x, -side), side),
      y: Math.min(Math.max(y, top - over), top),
    };
  }

  function move(dx: number, dy: number) {
    setView((v) => hold({ ...v, x: v.x + dx, y: v.y + dy }));
  }

  // A phone turned, or a window made smaller, may leave it off the screen.
  useEffect(() => {
    const onResize = () => move(0, 0);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  });

  // Zooms to `scale`, keeping the point at (cx, cy) on the screen where it is.
  function zoomAt(scale: number, cx: number, cy: number) {
    setView((v) => {
      const box = stage.current?.getBoundingClientRect();
      if (!box) return FIT;
      const next = Math.min(Math.max(scale, 1), MAX_SCALE);
      // From the stage's center, which the image is scaled around.
      const px = cx - box.left - box.width / 2;
      const py = cy - box.top - box.height / 2;
      const ratio = next / v.scale;
      return hold({ scale: next, x: px - (px - v.x) * ratio, y: py - (py - v.y) * ratio });
    });
  }

  function zoomBy(factor: number) {
    const box = stage.current?.getBoundingClientRect();
    if (box) zoomAt(view.scale * factor, box.left + box.width / 2, box.top + box.height / 2);
  }

  function go(step: number) {
    setIndex((i) => (i + step + images.length) % images.length);
    setView(FIT);
  }

  // The wheel zooms rather than scrolls, but for a long screenshot, where a trackpad's pinch, which
  // comes as the wheel with Ctrl, still does; React's wheel handler can't stop the page scrolling.
  useEffect(() => {
    const element = stage.current;
    if (!element) return undefined;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      setMotion("ease");
      if (image.long && !e.ctrlKey) move(-e.deltaX, -e.deltaY);
      else zoomAt(view.scale * Math.exp(-e.deltaY / 300), e.clientX, e.clientY);
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  });

  function onDown(e: PointerEvent<HTMLDivElement>) {
    e.currentTarget.setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY, at: e.timeStamp });
    // Its target before the capture, which sends the rest of the pointer's events to the stage.
    const onImage = e.target instanceof HTMLImageElement;
    // Where it is by now, which a flick or a zoom still under way hasn't got to `view` with.
    const now = sheet.current ? new DOMMatrix(getComputedStyle(sheet.current).transform) : null;
    const held = now ? { scale: now.a, x: now.e, y: now.f } : view;
    setView(held);
    gesture.current = {
      view: held,
      moved: false,
      spread: spread(),
      startX: e.clientX,
      startY: e.clientY,
      speed: { x: 0, y: 0 },
      onImage,
    };
    closing.current = false;
    setMotion("none");
  }

  function onMove(e: PointerEvent<HTMLDivElement>) {
    const was = pointers.current.get(e.pointerId);
    const g = gesture.current;
    if (!was || !g) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY, at: e.timeStamp });
    if (pointers.current.size === 2) {
      g.moved = true;
      const [a, b] = [...pointers.current.values()];
      zoomAt((g.view.scale * spread()) / g.spread, (a.x + b.x) / 2, (a.y + b.y) / 2);
      return;
    }
    if (Math.hypot(e.clientX - g.startX, e.clientY - g.startY) > DRAG) g.moved = true;
    const [dx, dy] = [e.clientX - was.x, e.clientY - was.y];
    const took = Math.max(e.timeStamp - was.at, 1);
    g.speed = { x: dx / took, y: dy / took };
    move(dx, dy);
  }

  function onUp(e: PointerEvent<HTMLDivElement>) {
    const last = pointers.current.get(e.pointerId);
    pointers.current.delete(e.pointerId);
    const g = gesture.current;
    if (pointers.current.size > 0 || !g) return;
    gesture.current = null;
    setMotion("ease");
    const dx = e.clientX - g.startX;
    const across = Math.abs(dx) > Math.abs(e.clientY - g.startY);
    if (view.scale === 1 && images.length > 1 && across && Math.abs(dx) > SWIPE) {
      return go(dx < 0 ? 1 : -1);
    }
    // A finger that rested before it left stops there.
    if (g.moved && last && e.timeStamp - last.at < 50) {
      setMotion("flick");
      move(g.speed.x * FLICK, g.speed.y * FLICK);
    }
    if (g.moved) return;
    // A tap: twice in a row zooms in or back; once on the dark around the image closes.
    if (e.timeStamp - lastTap.current < 300) {
      lastTap.current = 0;
      zoomAt(view.scale > 1 ? 1 : 2.5, e.clientX, e.clientY);
    } else {
      lastTap.current = e.timeStamp;
      closing.current = !g.onImage;
    }
  }

  function spread() {
    if (pointers.current.size < 2) return 1;
    const [a, b] = [...pointers.current.values()];
    return Math.hypot(a.x - b.x, a.y - b.y);
  }

  return (
    <dialog
      ref={dialog}
      aria-label="查看图片"
      onClose={onClose}
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft" && images.length > 1) go(-1);
        if (e.key === "ArrowRight" && images.length > 1) go(1);
        if (e.key === "ArrowUp") move(0, 120);
        if (e.key === "ArrowDown") move(0, -120);
      }}
      className="m-0 size-full max-h-none max-w-none bg-black/95 p-0 text-white backdrop:bg-transparent open:animate-in open:fade-in"
    >
      <div
        ref={stage}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={onUp}
        onClick={() => {
          if (closing.current) onClose();
        }}
        role="presentation"
        className="h-full w-full touch-none overflow-hidden select-none"
      >
        {/* As large as the stage, so that zooming is around the screen's center whatever is in it. */}
        <div
          key={image.href}
          ref={sheet}
          className={cn(
            "flex size-full justify-center",
            image.long ? "items-start pt-14" : "items-center",
          )}
          style={{
            transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
            transition: MOTIONS[motion],
          }}
        >
          <img
            ref={picture}
            src={loaded === image.href ? image.href : image.src}
            alt={image.alt}
            draggable={false}
            className={cn(
              "animate-in zoom-in-95 fade-in",
              image.long ? "w-full max-w-180" : "max-h-full max-w-full",
            )}
            style={{ cursor: image.long || view.scale > 1 ? "grab" : "zoom-in" }}
          />
        </div>
      </div>

      <div className="absolute inset-x-0 top-0 flex items-center gap-1 bg-gradient-to-b from-black/70 from-60% to-transparent p-3 pt-[max(0.75rem,env(safe-area-inset-top))] pb-8">
        <span className="mr-auto px-2 text-sm text-white/80 tabular-nums">
          {images.length > 1 && `${index + 1} / ${images.length}`}
        </span>
        <span className="w-12 text-center text-xs text-white/70 tabular-nums">
          {Math.round(view.scale * 100)}%
        </span>
        <ToolButton label="缩小" onClick={() => zoomBy(1 / 1.5)}>
          <ZoomOut />
        </ToolButton>
        <ToolButton label="放大" onClick={() => zoomBy(1.5)}>
          <ZoomIn />
        </ToolButton>
        <ToolButton label="适应屏幕" onClick={() => setView(FIT)}>
          <Maximize />
        </ToolButton>
        <a
          href={image.href}
          target="_blank"
          rel="noopener"
          aria-label="打开原图"
          title="打开原图"
          className="flex size-8 items-center justify-center rounded-lg hover:bg-white/15"
        >
          <ExternalLink className="size-4" />
        </a>
        <ToolButton label="关闭" onClick={onClose}>
          <X />
        </ToolButton>
      </div>

      {images.length > 1 &&
        (
          [
            { step: -1, label: "上一张", Icon: ChevronLeft, side: "left-3" },
            { step: 1, label: "下一张", Icon: ChevronRight, side: "right-3" },
          ] as const
        ).map(({ step, label, Icon, side }) => (
          <Button
            key={step}
            variant="ghost"
            size="icon-lg"
            aria-label={label}
            onClick={() => go(step)}
            className={`absolute top-1/2 ${side} -translate-y-1/2 rounded-full bg-black/40 text-white hover:bg-black/60 hover:text-white max-sm:hidden`}
          >
            <Icon />
          </Button>
        ))}
    </dialog>
  );
}

function ToolButton({
  label,
  onClick,
  children,
}: {
  label: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Button
      variant="ghost"
      size="icon"
      aria-label={label}
      title={label}
      onClick={onClick}
      className="text-white hover:bg-white/15 hover:text-white"
    >
      {children}
    </Button>
  );
}
