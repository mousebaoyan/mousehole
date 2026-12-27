// What schools are called (design §8.5). People write 北邮 a hundred times for each 北京邮电大学, so
// a school's name in a search stands for all it goes by: its tag's name and short names.

import { HAN, phrase, phraseQuery, wordPattern, words } from "../../platform/search-terms.ts";

export type School = { id: number; name: string; short_names: string[] };

// Whose each name is, in lower case: 东大 is two schools'.
type Names = Map<string, School[]>;

// A tag's name may be anything, but one without a letter in it can't be looked for.
function namesOf(school: School) {
  const names = [school.name, ...school.short_names].map((name) => name.toLowerCase());
  return [...new Set(names)].filter((name) => words(name).length > 0);
}

function namesOfAll(schools: School[]) {
  const names: Names = new Map();
  for (const school of schools) {
    for (const name of namesOf(school)) names.set(name, [...(names.get(name) ?? []), school]);
  }
  return names;
}

// After a short name's 大, 学 makes it the end of a longer one, 河南大学, or going to college,
// 上大学, unless it begins a word of its own: 厦大学长.
const NOT_COLLEGE = "(?!学(?![长姐弟妹生硕术费位历院科籍制]))";

// A text taken apart into the schools' names in it, the longest at each place, and what is between
// them. Within a run of Han characters only a whole name is sure: `anywhere` takes the short ones
// too, for where a wrong guess does little harm.
function takeApart(text: string, names: Names, anywhere: boolean) {
  const isWhole = (name: string) => names.get(name)?.some((s) => s.name.toLowerCase() === name);
  const patterns = [...names.keys()]
    .toSorted((a, b) => b.length - a.length)
    .map((name) => wordPattern(name) + (name.endsWith("大") && !isWhole(name) ? NOT_COLLEGE : ""));
  // Without "u", which would step back from the middle of a rare character's two halves.
  const any = new RegExp(patterns.join("|") || "(?!)", "g");
  const lower = text.toLowerCase();
  const parts: { text: string; schools: School[] }[] = [];
  let from = 0;
  for (let found = any.exec(lower); found; found = any.exec(lower)) {
    const [name] = found;
    const within = found.index > from && HAN.test(name) && HAN.test(lower[found.index - 1]);
    if (within && !anywhere && !isWhole(name)) {
      any.lastIndex = found.index + 1;
      continue;
    }
    parts.push({ text: lower.slice(from, found.index), schools: [] });
    parts.push({ text: name, schools: names.get(name) ?? [] });
    from = any.lastIndex;
  }
  parts.push({ text: lower.slice(from), schools: [] });
  return parts;
}

const PAIR = /^\p{Script=Han}{2}$/u;

// A name in a document, for to_tsquery, but not where it is only a piece of another school's, as
// 北大 is in 东北大学: there it stands next to a character that makes it that one's. The parts of a
// school are its own, as 北京师范大学珠海校区 is 北京师范大学's.
function nameQuery(name: string, names: Names, titleOnly: boolean) {
  const owners = names.get(name) ?? [];
  const before = new Set<string>();
  const after = new Set<string>();
  for (const [longer, theirs] of names) {
    const at = longer.indexOf(name);
    if (at < 0 || longer === name || !HAN.test(name)) continue;
    if (theirs.some((other) => owners.some((owner) => other.name.startsWith(owner.name)))) continue;
    const start = at > 0 ? at - 1 : name.length - 1;
    const pair = longer.slice(start, start + 2);
    if (PAIR.test(pair)) (at > 0 ? before : after).add(pair);
  }
  const not = (pairs: Set<string>) =>
    pairs.size === 0
      ? []
      : [`!(${Array.from(pairs, (pair) => phrase(pair, titleOnly)).join(" | ")})`];
  return [...not(before), phrase(name, titleOnly), ...not(after)].join(" <-> ");
}

// What a search looks for: the words in `rest`, and each school in `named` by any of its names or
// by its tag. `all` is both, for one text to have; `words` are what to mark in it, the longest
// first.
export function readQuery(q: string, schools: School[], titleOnly = false) {
  const names = namesOfAll(schools);
  const parts = takeApart(q, names, false);
  const typed = parts.filter((part) => part.schools.length === 0).map((part) => part.text);
  const rest = typed
    .map((text) => phraseQuery(text, titleOnly))
    .filter((query) => query !== "")
    .join(" & ");
  const named = parts
    .filter((part) => part.schools.length > 0)
    .map((part) => {
      // A name two schools share is looked for only when it is what was typed.
      const own = part.schools.flatMap(namesOf).filter((name) => names.get(name)?.length === 1);
      const known = [...new Set([part.text, ...own])];
      return {
        tagIds: part.schools.map((s) => s.id),
        names: known,
        query: `(${known.map((name) => nameQuery(name, names, titleOnly)).join(" | ")})`,
      };
    });
  return {
    rest,
    named,
    all: [rest, ...named.map((n) => n.query)].filter((query) => query !== "").join(" & "),
    words: [...new Set([...typed.flatMap(words), ...named.flatMap((n) => n.names)])].toSorted(
      (a, b) => b.length - a.length,
    ),
  };
}

// The schools a longer text names, wherever in it.
export function schoolsIn(text: string, schools: School[]) {
  return [...new Set(takeApart(text, namesOfAll(schools), true).flatMap((part) => part.schools))];
}
