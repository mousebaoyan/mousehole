import { describe, expect, test } from "vitest";
import { readQuery, schoolsIn, type School } from "./schools.ts";

const SCHOOLS: School[] = [
  { id: 1, name: "南京大学", short_names: ["南大", "NJU"] },
  { id: 2, name: "东南大学", short_names: ["东南", "东大", "SEU"] },
  { id: 3, name: "东北大学", short_names: ["东北", "东大", "NEU"] },
  { id: 4, name: "北京大学", short_names: ["北大", "PKU"] },
  { id: 5, name: "北京师范大学", short_names: ["北师", "北师大"] },
  { id: 6, name: "北京师范大学珠海校区", short_names: ["北师珠"] },
  { id: 7, name: "上海大学", short_names: ["上大"] },
  { id: 8, name: "东北师范大学", short_names: [] },
];

// The schools read in a query, and the words besides.
function read(q: string, schools = SCHOOLS) {
  const { named, rest } = readQuery(q, schools);
  return [named.map((n) => n.tagIds.join("、")).join(" "), rest];
}

function mentioned(text: string) {
  return schoolsIn(text, SCHOOLS).map((s) => s.id);
}

describe("搜索词里的学校", () => {
  test("全称、简称、英文缩写都认，后面连着别的词也认，几所一起也认", () => {
    expect(read("南京大学")).toEqual(["1", ""]);
    expect(read("Nju 机试")).toEqual(["1", "'机试'"]);
    expect(read("南大机试")).toEqual(["1", "'机试'"]);
    expect(read("四非北京大学")).toEqual(["4", "'四非'"]);
    expect(read("南大东南 SEU")).toEqual(["1 2 2", ""]);
    expect(read("neu计")).toEqual(["3", "'计':*"]);
  });

  test("名字取最长的；简称只在一串汉字的开头认，后面是「学」的不算", () => {
    expect(read("东南大学")).toEqual(["2", ""]);
    expect(read("北师珠")).toEqual(["6", ""]);
    expect(read("河南大学")).toEqual(["", "'河南' <-> '南大' <-> '大学'"]);
    expect(read("河北师院")).toEqual(["", "'河北' <-> '北师' <-> '师院'"]);
    expect(read("上大学期间")).toEqual(["", "'上大' <-> '大学' <-> '学期' <-> '期间'"]);
    expect(read("上大学长")).toEqual(["7", "'学长'"]);
    expect(read("seuss")).toEqual(["", "'seuss'"]);
  });

  test("两所学校共用的简称两所都找，搜其中一所时不拿它去找", () => {
    expect(read("东大")).toEqual(["2、3", ""]);
    expect(readQuery("东大", SCHOOLS).named[0].names).toContain("东大");
    expect(readQuery("东北大学", SCHOOLS).named[0].names).toEqual(["东北大学", "东北", "neu"]);
  });

  test("落在别的校名里面的不算，自己的校区里的算", () => {
    expect(readQuery("PKU", SCHOOLS).named[0].anywhere).toBe(
      "'pku' | '北京' <-> '京大' <-> '大学' | !('东北') <-> '北大'",
    );
    expect(readQuery("NEU", SCHOOLS).named[0].anywhere).toBe(
      "'neu' | '东北' <-> '北大' <-> '大学' | '东北' <-> !('北师')",
    );
    expect(readQuery("北师", SCHOOLS).named[0].anywhere).toBe(
      "!('东北') <-> '北师' | '北京' <-> '京师' <-> '师范' <-> '范大' <-> '大学' | '北师' <-> '师大'",
    );
  });

  test("只搜标题时每个词都只在标题里找", () => {
    const { rest, named } = readQuery("NJU 机试", SCHOOLS, true);
    expect(rest).toBe("'机试':A");
    expect(named[0].inTitle).toBe(
      "'nju':A | '南京':A <-> '京大':A <-> '大学':A | !('东南':A) <-> '南大':A",
    );
  });

  test("整段话里在哪都认，取最长的", () => {
    expect(mentioned("7 月套磁南大都回没名额，东南大学呢")).toEqual([1, 2]);
    expect(mentioned("上大学以后才知道海南大学")).toEqual([]);
  });

  test("标签名里有生僻字、标点或者只有标点，也照常读完", () => {
    const odd = [
      { id: 1, name: "𠮷林大学", short_names: ["𠮷大"] },
      { id: 2, name: "!!!", short_names: [] },
      { id: 3, name: "北岭大学(珠海)", short_names: [] },
      { id: 4, name: "（云岭大学）", short_names: [] },
      { id: 5, name: "【（云岭大学）】", short_names: [] },
    ];
    expect(readQuery("去𠮷大", odd).named).toEqual([]);
    expect(readQuery("𠮷大 机试", odd).named[0].tagIds).toEqual([1]);
    expect(read("!!! 机试", odd)).toEqual(["", "'机试'"]);
    expect(readQuery("北岭大学(珠海)", odd).named[0].anywhere).toBe(
      "'北岭' <-> '岭大' <-> '大学' <-> '珠海'",
    );
    expect(readQuery("（云岭大学）", odd).named[0].anywhere).toBe("'云岭' <-> '岭大' <-> '大学'");
  });

  test("没有学校时和原来一样", () => {
    expect(read("保研 夏令营", [])).toEqual(["", "'保研' & '夏令' <-> '令营'"]);
  });
});
