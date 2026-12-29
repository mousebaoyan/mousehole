// Requests to other sites. At times the line out of the server drops some connections whole, for
// hours on end: one that isn't answered within seconds never is, while the next, which may take
// another path, is. So a few short tries, each over a connection of its own, not one long wait.
const TRIES = 3;
const ANSWER_MS = 4_000;

// None of them was answered, which says nothing about what was asked for.
export class Unreached extends Error {
  override name = "Unreached";
}

// The answer, read whole within `ms`. Redirects are errors: the address was checked, and must not
// lead anywhere else.
export async function fetchOutside(url: string | URL, ms: number) {
  let cause: unknown;
  for (let i = 0; i < TRIES; i += 1) {
    const late = new AbortController();
    const timer = setTimeout(() => late.abort(), ANSWER_MS);
    try {
      return await fetch(url, {
        redirect: "error",
        signal: AbortSignal.any([late.signal, AbortSignal.timeout(ms)]),
      });
    } catch (error) {
      cause = error;
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Unreached(`No answer from ${new URL(url).hostname}`, { cause });
}
