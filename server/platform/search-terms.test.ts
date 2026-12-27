import { describe, expect, test } from "vitest";
import { anyQuery, documentTokens, phraseQuery, snippet, terms, wordsIn } from "./search-terms.ts";

describe("搜索分词", () => {
  test("汉字两两切分，英文和数字按词，统一小写，标点去掉", () => {
    expect(terms("保研夏令营 Rank 30%，华五")).toEqual([
      ["保研", "研夏", "夏令", "令营"],
      ["rank"],
      ["30"],
      ["华五"],
    ]);
    expect(documentTokens("中")).toBe("中");
  });

  test("汉字前后的数字和英文单独成词", () => {
    expect(terms("2026年夏令营CS")).toEqual([["2026"], ["年夏", "夏令", "令营"], ["cs"]]);
    expect(phraseQuery("夏令营")).toBe("'夏令' <-> '令营'");
  });

  test("查询：每个词是一个短语，词之间都要有；相似问题是任意一个", () => {
    expect(phraseQuery("华东师范 cv")).toBe("'华东' <-> '东师' <-> '师范' & 'cv'");
    expect(anyQuery("夏令营夏令")).toBe("'夏令' | '令营' | '营夏'");
  });

  test("和别的词一起的单个汉字，找以它开头的词", () => {
    expect(phraseQuery("导师 刘")).toBe("'导师' & '刘':*");
    expect(phraseQuery("导师 刘", true)).toBe("'导师':A & '刘':*A");
  });

  test("连着写的拆成词：词典里没有的字两两一组，单独没有意义的不要", () => {
    expect(wordsIn("校外导师")).toEqual(["校外", "导师"]);
    expect(wordsIn("四非实习 GPA")).toEqual(["四非", "实习", "gpa"]);
    expect(wordsIn("曲阜师范大学")).toEqual(["曲阜", "师范"]);
    expect(wordsIn("聊")).toEqual([]);
  });

  test("片段从最先命中的词附近开始，字母和数字的词要整个对上", () => {
    const text = `white ${"无关的话".repeat(30)}去 HIT 读研${"后面的话".repeat(30)}`;
    expect(snippet(text, ["哈工大", "hit"])).toMatch(/^….*去 HIT 读研.*…$/s);
    expect(snippet(text, ["white"])).toMatch(/^white /);
  });

  test("引号和运算符进不了查询", () => {
    expect(phraseQuery("a'b | !c & (d)")).toBe("'a' & 'b' & 'c' & 'd'");
  });
});
