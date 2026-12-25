// What a request gives to read, by its method and path: the one list that the log (log.ts), and so
// the rules, and the limits (pace.ts) go by, so that nothing is given out that one of them misses.
// A new route that gives what members wrote, or who they are, belongs here (reads.test.ts).

export type Kind =
  // A thread: its floors, what is told of it without them, or who took part in its poll or draw.
  | "thread"
  // A floor by its ID, or what others left on it.
  | "post"
  // Someone's page, or a part of it.
  | "user"
  // A page of a list: of threads or search results, each with a line of what was said, of what
  // someone wrote or liked, or of whom they follow.
  | "list"
  // Looking people up by name, which gives their QQ numbers.
  | "lookup"
  // Not given but told: that floors of a thread were read.
  | "read";

const GIVEN: [RegExp, Kind][] = [
  [/^\/t\/(\d{1,9})$/, "thread"],
  [
    /^\/api\/v1\/threads\/(\d{1,9})(?:\/(?:posts|poll\/options\/\d+\/voters|lottery\/entries))?$/,
    "thread",
  ],
  [/^\/api\/v1\/posts\/(\d{1,9})(?:\/(?:replies|boosts|reactions|revisions))?$/, "post"],
  [/^\/u\/(\d{1,9})$/, "user"],
  [/^\/api\/v1\/users(?:\/search)?$/, "lookup"],
  [/^\/api\/v1\/users\/[\w:]+\/(?:threads|posts|likes|relations)$/, "list"],
  [/^\/api\/v1\/users\/(\d{1,9}|qq:\d{1,12})(?:\/\w+)?$/, "user"],
  [/^\/(?:b\/[\w-]+|my\/\w+|search|frequent)?$/, "list"],
  [/^\/api\/v1\/(?:threads(?:\/new|\/frequent)?|search(?:\/similar)?)$/, "list"],
];
const TOLD = /^\/api\/v1\/threads\/(\d{1,9})\/read$/;

// The kind, and the ID or QQ number asked for, where there is one.
export function whatIsRead(
  method: string,
  path: string,
): { kind: Kind; target: string | null } | null {
  if (method === "POST") {
    const told = TOLD.exec(path);
    return told && { kind: "read", target: told[1] };
  }
  // Editing answers with what was edited.
  if (method !== "GET" && method !== "PATCH") return null;
  for (const [pattern, kind] of GIVEN) {
    const found = pattern.exec(path);
    // A path without a group in its pattern has no target.
    if (found) return { kind, target: found.at(1) ?? null };
  }
  return null;
}
