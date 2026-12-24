import { glob, readFile } from "node:fs/promises";
import { parseSync, traverse, types } from "@babel/core";
import { expect, test } from "vitest";

// Everything written in these is for people; in the rest of the server, what errors say is.
const FOR_PEOPLE =
  /^app\/|^server\/modules\/(?:auth\/service|notifications\/reminders|weekly\/letter)\.ts$/;
const ERRORS = new Set(["AppError", "forbidden", "levelRequired"]);

// What a file says to people, by line: its strings, templates and JSX, of which comments are none.
function texts(file: string, source: string) {
  const found: { line: number; text: string }[] = [];
  const ast = parseSync(source, {
    babelrc: false,
    configFile: false,
    parserOpts: { plugins: file.endsWith(".tsx") ? ["typescript", "jsx"] : ["typescript"] },
  });
  if (!ast) throw new Error("Nothing parsed");
  traverse(ast, {
    "StringLiteral|TemplateElement|JSXText"(path) {
      const said =
        FOR_PEOPLE.test(file) ||
        path.find(
          ({ listKey, parent }) =>
            listKey === "arguments" &&
            (types.isNewExpression(parent) || types.isCallExpression(parent)) &&
            types.isIdentifier(parent.callee) &&
            ERRORS.has(parent.callee.name),
        );
      if (!said) return;
      const { node } = path;
      const text = types.isTemplateElement(node)
        ? node.value.raw
        : types.isStringLiteral(node) || types.isJSXText(node)
          ? node.value
          : "";
      found.push({ line: node.loc?.start.line ?? 0, text });
    },
  });
  return found;
}

test("给人看的文字里没有 AGENTS.md「文案」列出的口语", async () => {
  const table = /\| 写成 \| 不写 \|\n(.+?)\n\n/s.exec(await readFile("AGENTS.md", "utf8"))?.[1];
  const spoken = (table ?? "")
    .split("\n")
    .slice(1)
    .flatMap((row) => row.split("|")[2].split("、"))
    .map((word) => word.trim());
  expect(spoken).toContain("没");

  const wrong = [];
  for await (const file of glob("{app,server}/**/*.{ts,tsx}", {
    exclude: (name) => name.endsWith(".test.ts"),
  })) {
    for (const { line, text } of texts(file, await readFile(file, "utf8"))) {
      // 识别的 has no 别的 in it.
      const word = spoken.find((w) => text.replaceAll("识别", "").includes(w));
      if (word) wrong.push(`${file}:${line} ${word}`);
    }
  }
  expect(wrong).toEqual([]);
});
