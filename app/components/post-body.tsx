import { useEffect, useRef, useState } from "react";
import { useDismiss } from "~/components/disclosure";
import { ImageViewer, type ViewerImage } from "~/components/image-viewer";
import { type Card, CardPanel, loadCard } from "~/components/user-card";

const MENTION = /^\/u\/(\d+)$/;

// The card's width, w-72.
const CARD_REM = 18;

// The buttons have no text, so the block's is the code's.
async function copyCode(code: Element, button: Element) {
  await navigator.clipboard.writeText(code.textContent);
  button.classList.add("copied");
  setTimeout(() => button.classList.remove("copied"), 1500);
}

// A post's rendered HTML. A mention opens the person's card, as their avatar does, and an image
// opens the viewer; with a modifier key, or before the page's script runs, they stay links. A
// spoiler tapped stays shown, and a link in one only shows it. A code block's buttons copy it and
// show the rest of a long one.
export function PostBody({ html, className }: { html: string; className?: string }) {
  const area = useRef<HTMLDivElement>(null);
  const cardRoot = useRef<HTMLDivElement>(null);
  const [card, setCard] = useState<{ id: number; shows: Card; top: number; left: number } | null>(
    null,
  );
  const [viewing, setViewing] = useState<{ images: ViewerImage[]; start: number } | null>(null);
  const body = useRef<HTMLDivElement>(null);
  useDismiss(card !== null, () => setCard(null), cardRoot);

  function onClick(e: MouseEvent) {
    if (e.button !== 0 || !(e.target instanceof Element)) return;
    const spoiler = e.target.closest(".spoiler:not(.shown)");
    if (spoiler) {
      e.preventDefault();
      spoiler.classList.add("shown");
      return;
    }
    const code = e.target.closest(".code");
    const button = e.target.closest("button");
    if (code && button?.classList.contains("code-copy")) {
      void copyCode(code, button);
      return;
    }
    if (code && button?.classList.contains("code-more")) {
      // Folding it back leaves its end, where the button was, in view.
      if (!code.classList.toggle("open")) button.scrollIntoView({ block: "nearest" });
      return;
    }
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const link = e.target.closest("a");
    const box = area.current?.getBoundingClientRect();
    if (!link || !box || !body.current) return;

    // A footnote, or the way back from one. Not left to the browser: the thread page changes the
    // address without the router (routes/thread.tsx), which would take this for another page.
    const href = link.getAttribute("href") ?? "";
    if (href.startsWith("#")) {
      e.preventDefault();
      document.getElementById(href.slice(1))?.scrollIntoView();
      return;
    }

    const mention = link.classList.contains("mention") ? MENTION.exec(href) : null;
    if (mention) {
      e.preventDefault();
      const at = link.getBoundingClientRect();
      const width = CARD_REM * parseFloat(getComputedStyle(document.documentElement).fontSize);
      const left = Math.max(0, Math.min(at.left - box.left, box.width - width));
      const id = Number(mention[1]);
      setCard({ id, shows: loadCard(id), top: at.bottom - box.top + 6, left });
      return;
    }

    // Only images uploaded here are shown, each inside a link to its large copy.
    const shown = [...body.current.querySelectorAll("a")].flatMap((a) =>
      a.firstElementChild instanceof HTMLImageElement ? [{ a, img: a.firstElementChild }] : [],
    );
    const start = shown.findIndex((s) => s.a === link);
    if (start === -1) return;
    e.preventDefault();
    setViewing({
      images: shown.map(({ a, img }) => ({
        src: img.src,
        href: a.href,
        alt: img.alt,
        long: a.classList.contains("long"),
      })),
      start,
    });
  }

  // On the links' own clicks, which the keyboard gives them too.
  useEffect(() => {
    const element = body.current;
    element?.addEventListener("click", onClick);
    return () => element?.removeEventListener("click", onClick);
  });

  return (
    <div ref={area} className="relative">
      <div ref={body} className={className} dangerouslySetInnerHTML={{ __html: html }} />
      {card && (
        <div ref={cardRoot} className="absolute z-50" style={{ top: card.top, left: card.left }}>
          <CardPanel key={card.id} card={card.shows} />
        </div>
      )}
      {viewing && <ImageViewer {...viewing} onClose={() => setViewing(null)} />}
    </div>
  );
}
