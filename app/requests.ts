import { useEffect, useRef, useState } from "react";
import { toast } from "~/components/ui/toast";

type Refusal = { ok: false; json(): Promise<{ error: { message: string } }> };
export type Answer = { ok: true } | Refusal;

class Refused extends Error {
  readonly refusal: Refusal;

  constructor(refusal: Refusal) {
    super("The API refused a request");
    this.refusal = refusal;
  }
}

function assertAccepted<R extends Answer>(res: R): asserts res is Extract<R, { ok: true }> {
  if (!res.ok) throw new Refused(res);
}

// The answer to a request that went through. The hooks below say why one didn't, so this is only
// used within them.
export async function answered<R extends Answer>(request: Promise<R>) {
  const res = await request;
  assertAccepted(res);
  return res;
}

// Does what was asked for: null once it is done, or why it was refused.
async function refusalOf(work: () => Promise<unknown>) {
  try {
    await work();
    return null;
  } catch (error) {
    if (error instanceof Refused) return (await error.refusal.json()).error.message;
    throw error;
  }
}

// Something the reader asked for by a click: `busy` while it is on its way, `problem` when it was
// refused, which `tell` says too when given. `then` gets the answer, unless the reader has left
// what they clicked: it may open another page or put something else in the place of what they are
// reading by now.
export function useSending(tell?: (problem: string) => void) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const shown = useRef(false);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);
  return {
    busy,
    problem,
    send: async <T>(request: () => Promise<T>, then: (answer: T) => unknown) => {
      setBusy(true);
      setProblem(null);
      const refusal = await refusalOf(async () => {
        const answer = await request();
        if (shown.current) await then(answer);
      });
      setBusy(false);
      setProblem(refusal);
      if (refusal !== null) tell?.(refusal);
    },
  };
}

// Something loaded only once it is asked for. Where nothing on the page can say why it couldn't be,
// `tell` does.
export function useLoaded<T>(load: () => Promise<T>, tell?: (problem: string) => void) {
  const [data, setData] = useState<T>();
  const { busy, problem, send } = useSending(tell);
  return {
    data,
    loading: busy,
    problem,
    load: () => {
      if (!busy) void send(load, setData);
    },
  };
}

// A list loaded a page at a time, once it is asked for; `from` is where a page starts, `next`
// where the one after it does, null after the last.
export function useLoadedPages<T, From>(
  loadPage: (from: From | null) => Promise<{ items: T[]; next: From | null }>,
) {
  const [list, setList] = useState<{ items: T[]; next: From | null } | null>(null);
  const { busy, problem, send } = useSending();
  function load(from: From | null) {
    if (busy) return;
    void send(
      () => loadPage(from),
      (page) =>
        setList((shown) => ({
          next: page.next,
          items: from !== null && shown ? [...shown.items, ...page.items] : page.items,
        })),
    );
  }
  return {
    items: list?.items ?? null,
    done: list !== null && list.next === null,
    busy,
    problem,
    // From the start again.
    load: () => load(null),
    loadMore: () => load(list?.next ?? null),
  };
}

// A value the reader changes: it shows as changed at once. One the server refuses goes back to
// the value saved before, saying why. Changes are sent one after another, so the last one made is
// the last one saved. `told`, when given, is what to say once a value is saved.
export function useSavedValue<T>(
  initial: T,
  save: (value: T) => Promise<unknown>,
  told?: (saved: T) => string,
) {
  const [saved, setSaved] = useState(initial);
  const [change, setChange] = useState<{ to: T } | null>(null);
  const last = useRef(Promise.resolve());
  async function saveAfter(previous: Promise<void>, made: { to: T }) {
    await previous;
    const refusal = await refusalOf(() => save(made.to));
    if (refusal === null) setSaved(made.to);
    setChange((latest) => (latest === made ? null : latest));
    if (refusal !== null) toast(refusal);
    else if (told) toast(told(made.to));
  }
  return {
    value: change ? change.to : saved,
    save: (to: T) => {
      const made = { to };
      setChange(made);
      last.current = saveAfter(last.current, made);
    },
  };
}
