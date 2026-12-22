import type { InferRequestType } from "hono/client";
import type { Api } from "~/api-types";
import { browserApi } from "~/browser-api";
import type { SaveState, ThreadRef } from "~/components/composer-content";

type Body = InferRequestType<Api["me"]["drafts"][":key"]["$put"]>["json"];

// A draft as it is to be on the server: gone without a body. `thread` is the one a reply is for.
export type Draft = { key: string; thread: ThreadRef | null; body: Body | null };

const SAVE_AFTER_MS = 2000;
const RETRY_AFTER_MS = 15_000;
// Browsers refuse to keep sending more than 64 KB once the page is gone.
const KEPT_ALIVE_BYTES = 60_000;

// Takes drafts to the server one request after another, so that what was written last is what
// stays there. One that couldn't be saved is kept unless something came after it, and tried again
// when the network was why. `told` hears how saving goes, `stored` of each draft now on the
// server, or gone from it.
export function draftSaver(told: (state: SaveState) => void, stored: (draft: Draft) => void) {
  // As the server has them, in JSON.
  const known = new Map<string, string>();
  let waiting: Draft | null = null;
  let newest: Draft | null = null;
  let sending: { draft: Draft; abort: AbortController } | null = null;
  let last = Promise.resolve(true);
  let timer: ReturnType<typeof setTimeout> | undefined;

  function later(ms: number) {
    clearTimeout(timer);
    timer = setTimeout(() => void flush(), ms);
  }

  // Whether the server has it so.
  async function send(draft: Draft, closing: boolean) {
    const { key, body } = draft;
    const json = JSON.stringify(body);
    if (known.get(key) === json) return true;
    const abort = new AbortController();
    sending = { draft, abort };
    told(body && "saving");
    const param = { key };
    const keepalive = closing && new Blob([json]).size < KEPT_ALIVE_BYTES;
    const options = { init: { signal: abort.signal, keepalive } };
    const res = body
      ? await browserApi.me.drafts[":key"].$put({ param, json: body }, options)
      : await browserApi.me.drafts[":key"].$delete({ param }, options);
    if (abort.signal.aborted) return false;
    sending = null;
    // Nothing to delete is as good as deleted.
    const done = res.ok || (!body && res.status === 404);
    if (done) {
      if (body) known.set(key, json);
      else known.delete(key);
      stored(draft);
    } else if (body && !waiting && draft === newest) {
      waiting = draft;
      if ((await res.json()).error.code === "unreachable") later(RETRY_AFTER_MS);
    }
    told(body && (done ? "saved" : "failed"));
    return done;
  }

  function enqueue(draft: Draft) {
    clearTimeout(timer);
    waiting = null;
    newest = draft;
    last = last.then(() => send(draft, false));
    return last;
  }

  // Sends what is waiting; whether nothing is left unsaved after it.
  async function flush() {
    if (waiting) void enqueue(waiting);
    await last;
    return waiting === null;
  }

  // Once typing stops.
  function save(draft: Draft) {
    waiting = draft;
    later(SAVE_AFTER_MS);
  }

  // Whether it is gone from the server.
  function remove(key: string) {
    return enqueue({ key, thread: null, body: null });
  }

  // What was read from the server.
  function read(key: string, body: Body) {
    known.set(key, JSON.stringify(body));
  }

  // The page is closing: it can't wait its turn, so it goes out over what is under way.
  function leave() {
    clearTimeout(timer);
    const next = waiting ?? sending?.draft;
    if (!next) return;
    sending?.abort.abort();
    waiting = null;
    newest = next;
    last = send(next, true);
  }

  // Posting ends the draft on the server. Nothing saved may get there after it, so what is under
  // way goes first, and what waits is saved only if the post is refused.
  async function post<T>(key: string, request: () => Promise<T>) {
    const held = waiting;
    waiting = null;
    clearTimeout(timer);
    await last;
    clearTimeout(timer);
    const unsaved = held ?? waiting;
    waiting = null;
    let posted = false;
    try {
      const answer = await request();
      posted = true;
      known.delete(key);
      return answer;
    } finally {
      if (!posted && unsaved) void enqueue(unsaved);
    }
  }

  return { flush, save, remove, read, leave, post };
}
