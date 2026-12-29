import {
  isRouteErrorResponse,
  Links,
  Meta,
  Outlet,
  Scripts,
  ScrollRestoration,
  useNavigation,
  useRouteLoaderData,
} from "react-router";
import { use, useEffect } from "react";
import type { Route } from "./+types/root.ts";
import { browserApi } from "./browser-api.ts";
import { LeavingContext, useLeaveQuestion } from "./leave-guard.ts";
import { Nonce } from "./nonce.ts";
import { SITE_URL } from "./site.server.ts";
import { Button } from "~/components/ui/button";
import { DialogHost } from "~/components/ui/dialog";
import { Toaster } from "~/components/ui/toast";
import { pageTitle } from "~/share-meta";
import { sendReading } from "./routes/reading.ts";
import { keepPage, useRouterForKeepPage } from "./unreached.ts";
import "./app.css";
import { SITE_NAME, UMAMI } from "../server/platform/site.ts";

// Runs before first paint so the page never flashes the wrong theme, or in the phone app the site's
// own header (design §6.8). Same key as the main site.
const themeScript = `if(/\\bMousepocket\\//.test(navigator.userAgent))document.documentElement.dataset.app="";try{document.documentElement.dataset.theme=localStorage.getItem("theme")||(matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light")}catch{}`;

// For the analytics, a thread opened by the bot's link is the same page as by its own address, and
// the pass is no business of theirs (design §8.10).
const umamiScript = `function withoutPass(type,payload){for(const k of["url","referrer"])payload[k]=payload[k]?.replace(/(\\/t\\/\\d+)\\/\\w{8}(?!\\w)/,"$1");return payload}`;

export function loader() {
  return { site: SITE_URL };
}

// What was just read on a thread is saved before the next page loads, so a list shows it read.
export const clientMiddleware: Route.ClientMiddlewareFunction[] = [
  async () => {
    await sendReading();
  },
  keepPage,
];

// The site's address doesn't change.
export function shouldRevalidate() {
  return false;
}

export function Layout({ children }: { children: React.ReactNode }) {
  const nonce = use(Nonce);
  useRouterForKeepPage();
  // Missing when the page failed before the root loader ran.
  const site = useRouteLoaderData<typeof loader>("root")?.site;
  return (
    // themeScript sets data-theme and data-app before hydration; this only silences those.
    <html lang="zh-CN" suppressHydrationWarning>
      <head>
        <meta charSet="utf-8" />
        <meta
          name="viewport"
          content="width=device-width, initial-scale=1, interactive-widget=resizes-content"
        />
        <meta name="theme-color" content="#fefdfb" media="(prefers-color-scheme: light)" />
        <meta name="theme-color" content="#161b1a" media="(prefers-color-scheme: dark)" />
        <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
        <meta property="og:site_name" content={SITE_NAME} />
        {site && <meta property="og:image" content={`${site}/logo.png`} />}
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: themeScript }} />
        {site === UMAMI.site && (
          <>
            <script nonce={nonce} dangerouslySetInnerHTML={{ __html: umamiScript }} />
            {/* Without the query and hash: login links carry their token there, searches their
                words. */}
            <script
              defer
              src={`${UMAMI.origin}/script.js`}
              data-website-id={UMAMI.websiteId}
              data-exclude-search="true"
              data-exclude-hash="true"
              data-before-send="withoutPass"
            />
          </>
        )}
        <Meta />
        <Links />
      </head>
      <body>
        {children}
        <DialogHost />
        <Toaster />
        <ScrollRestoration nonce={nonce} />
        <Scripts nonce={nonce} />
      </body>
    </html>
  );
}

export default function App() {
  const leaving = useLeaveQuestion();
  const loading = useNavigation().state === "loading";
  // Opened from a link in an email: the click is told once, and the mark comes off the address
  // (design §8.6). Replaced directly: a router navigation would load the page again.
  useEffect(() => {
    const url = new URL(location.href);
    const mail = url.searchParams.get("m");
    if (mail === null) return;
    void browserApi.mail.clicks.$post({ json: { mail } });
    url.searchParams.delete("m");
    history.replaceState(history.state, "", url);
  }, []);
  return (
    <LeavingContext value={leaving}>
      {loading && <div aria-hidden="true" className="nav-progress" />}
      <Outlet />
    </LeavingContext>
  );
}

const TITLES: Partial<Record<number, string>> = {
  403: "无访问权限",
  404: "页面不存在",
  429: "暂时无法查看",
  503: "无法打开页面",
};

export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  const response = isRouteErrorResponse(error) ? error : null;
  const title = (response && TITLES[response.status]) ?? "页面出错";
  const detail =
    typeof response?.data === "string"
      ? response.data
      : response?.status === 404
        ? "链接有误，或内容已被删除。"
        : "请稍后重试。";
  return (
    <main className="mx-auto max-w-3xl p-6">
      {/* The failed route has no title of its own; React puts this one in the head. */}
      <title>{pageTitle(title)}</title>
      <h1 className="text-2xl font-semibold">{title}</h1>
      <p className="mt-2 text-muted-foreground">{detail}</p>
      {response?.status === 503 && (
        <Button variant="outline" className="mt-4" onClick={() => location.reload()}>
          重新加载
        </Button>
      )}
    </main>
  );
}
