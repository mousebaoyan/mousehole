// Search terms without a Chinese tokenizer: runs of Han characters become overlapping pairs
// ("保研夏令营" → 保研 研夏 夏令 令营), other text splits into lowercase words of letters and
// digits, which end where Han begins ("2026年" → 2026 年). Documents and queries go through the
// same steps; see design §8.5.

const PIECES = /\p{Script=Han}+|[[\p{L}\p{N}]--\p{Script=Han}]+/gv;
export const HAN = /\p{Script=Han}/u;
const LONE_HAN = /^\p{Script=Han}$/u;

function bigrams(run: string) {
  const chars = Array.from(run.matchAll(/./gu), ([c]) => c);
  if (chars.length === 1) return chars;
  return chars.slice(1).map((c, i) => chars[i] + c);
}

// The runs of a text as they are written.
export function runs(text: string) {
  return [...text.matchAll(PIECES)].map(([piece]) => piece);
}

// Each term of the text, as the tokens it is indexed under.
export function terms(text: string) {
  return runs(text.toLowerCase()).map((run) => (HAN.test(run) ? bigrams(run) : [run]));
}

// Nothing but one Han character, which documents only have as part of a pair.
export function isLoneHan(text: string) {
  const found = terms(text).flat();
  return found.length === 1 && LONE_HAN.test(found[0]);
}

// For to_tsvector('simple', …).
export function documentTokens(text: string) {
  return terms(text).flat().join(" ");
}

// Tokens one after the other, for to_tsquery('simple', …). They are letters and digits only, so
// they need no quoting beyond this. Titles are indexed with weight A. A lone Han character stands
// for the pairs it begins, as documents have few by themselves.
function sequence(tokens: string[], titleOnly: boolean) {
  return tokens
    .map((token) => {
      const how = `${LONE_HAN.test(token) ? "*" : ""}${titleOnly ? "A" : ""}`;
      return how === "" ? `'${token}'` : `'${token}':${how}`;
    })
    .join(" <-> ");
}

// All of the text as one phrase.
export function phrase(text: string, titleOnly = false) {
  return sequence(terms(text).flat(), titleOnly);
}

// Each term a phrase, and all of them required.
export function phraseQuery(text: string, titleOnly = false) {
  return terms(text)
    .map((tokens) => sequence(tokens, titleOnly))
    .join(" & ");
}

const BREAKER = new Intl.Segmenter("zh", { granularity: "word" });
// By themselves they say nothing: 师范 with 大学 is every other one than the one looked for.
const EMPTY = new Set(["大学", "学院", "学校"]);

// The words of a text by the dictionary Node has, 校外 and 导师 of 校外导师, for when nothing has
// all of a run. The characters it makes nothing of go in pairs, as 四非 and 进组 would.
export function wordsIn(text: string) {
  return runs(text.toLowerCase())
    .flatMap((run) => {
      if (!HAN.test(run)) return [run];
      const found: string[] = [];
      let lone = "";
      for (const { segment } of BREAKER.segment(run)) {
        const single = LONE_HAN.test(segment);
        if (!single) found.push(segment);
        else if (lone !== "") found.push(lone + segment);
        lone = single ? segment : "";
      }
      return found;
    })
    .filter((word) => !EMPTY.has(word));
}

// Any token at all, for finding what a question is like rather than what contains it.
export function anyQuery(text: string) {
  return [...new Set(terms(text).flat())].map((t) => `'${t}'`).join(" | ");
}

// Where a word stands in a text: one of letters and digits only as a whole, as it is indexed.
export function wordPattern(word: string) {
  const itself = RegExp.escape(word);
  return HAN.test(word) ? itself : `(?<![a-z\\d])${itself}(?![a-z\\d])`;
}

// About `width` characters around where the first of the words appears, for a result's snippet;
// the start of the text when none does.
export function snippet(text: string, sought: string[], width = 120) {
  const found = text.search(new RegExp(sought.map(wordPattern).join("|"), "iu"));
  const start = Math.max(0, found - width / 3);
  const end = start + width;
  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}
