import { use, useEffect, useState } from "react";
import {
  createPath,
  data,
  type DataRouter,
  isRouteErrorResponse,
  redirect,
  UNSAFE_DataRouterContext,
  useFetcher,
} from "react-router";
import { toast } from "~/components/ui/toast";
import type { Route } from "./+types/root.ts";

// What people are told when the server can't be reached.
export const UNREACHED = "网络异常，请稍后重试";

type Results = Awaited<ReturnType<Parameters<Route.ClientMiddlewareFunction>[1]>>;

// Never got to the server, cut off on the way back, or answered by the proxy while the server
// restarts.
function isUnreached({ type, result }: Results[string]) {
  if (type !== "error") return false;
  if (isRouteErrorResponse(result)) return result.status === 502 || result.status === 504;
  // An action's comes wrapped, as data() would.
  const error = result instanceof Object && "data" in result ? result.data : result;
  return (
    error instanceof TypeError ||
    // What the router makes of an answer that breaks off.
    (error instanceof Error && error.message === "Unable to decode turbo-stream response")
  );
}

// A middleware isn't told what a load is for, so keepPage asks the router, which the root hands over
// as the page comes to life, before anything is loaded.
let router: DataRouter;

export function useRouterForKeepPage() {
  const context = use(UNSAFE_DataRouterContext);
  useEffect(() => {
    if (context) router = context.router;
  }, [context]);
}

// Without ?index, which only the router's own addresses have.
function addressOf({ pathname, search }: { pathname: string; search: string }) {
  const params = new URLSearchParams(search);
  params.delete("index");
  return `${pathname}?${params}`;
}

// For what pages load and forms send through the router, as browser-api.ts is for the rest: the
// router would put an error in the place of the whole page, and what was typed on it be gone.
export const keepPage: Route.ClientMiddlewareFunction = async ({ request, url }, next) => {
  const loads = request.method === "GET";
  const address = addressOf(url);
  // By the router, which says where it is going before it asks for anything there: on the way Back
  // the address bar is there already.
  const { location: shown, navigation } = router.state;
  const here = address === addressOf(shown);
  const goes = !here && navigation.location && address === addressOf(navigation.location);
  const results = await next();
  const failed = Object.keys(results).filter((id) => isUnreached(results[id]));
  if (failed.length === 0) return results;
  for (const id of failed) {
    if (goes) {
      // Another page can't be shown without what it needs: the error boundary says why. A form sent
      // to one, as signing out is, goes back to its own.
      const result = loads ? data(UNREACHED, 503) : redirect(createPath(shown));
      results[id] = { type: "error", result };
    } else if (loads && here) {
      // The page keeps what it has where nothing new comes.
      delete results[id];
    } else {
      // Refused without a word: a form is as it was, with nothing loaded again after it, and a part
      // of the page (usePart) says so itself, told by null, as a fetcher takes undefined for
      // nothing new.
      results[id] = { type: "data", result: data(loads ? null : undefined, 503) };
    }
  }
  if (!loads || here) toast(UNREACHED);
  return results;
};

// A part of the page that loads by itself, as a list's next rows do: what it had last, and whether
// the last try came to nothing.
export function usePart<L>() {
  const { load, state, data: answer } = useFetcher<L>();
  const [had, setHad] = useState(answer);
  if (answer && answer !== had) setHad(answer);
  return {
    load: (href: string) => void load(href),
    loading: state === "loading",
    data: had,
    failed: state === "idle" && answer === null,
  };
}
