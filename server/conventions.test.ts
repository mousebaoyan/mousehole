import { globSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path/posix";
import { expect, test } from "vitest";

// Rules of docs/development.md that the code can be checked against.

const sources = globSync("**/*.ts", { cwd: import.meta.dirname })
  .filter((file) => !file.endsWith(".test.ts"))
  .map((file) => ({
    file,
    text: readFileSync(`${import.meta.dirname}/${file}`, "utf8").replaceAll(/(^|\s)\/\/.*$/gm, ""),
  }));

// SQL is written with its keywords in capitals.
test("每张表只由一个模块写入", () => {
  const writers = new Map<string, Set<string>>();
  for (const { file, text } of sources) {
    const module = /^modules\/([^/]+)\//.exec(file)?.[1] ?? file.split("/")[0];
    const writes = text.matchAll(
      /(?:\.(?:insertInto|updateTable|deleteFrom)\(\s*"|\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+)([a-z_]+)/g,
    );
    for (const [, table] of writes) {
      writers.set(table, (writers.get(table) ?? new Set()).add(module));
    }
  }
  expect(writers.get("notifications")).toEqual(new Set(["notifications"]));
  const shared = [...writers].filter(([, modules]) => modules.size > 1);
  expect(shared).toEqual([]);
});

test("代码里的错误码都写进了接口文档", () => {
  const api = ["api.md", "endpoints.md"]
    .map((file) => readFileSync(`${import.meta.dirname}/../docs/${file}`, "utf8"))
    .join("\n");
  const codes = new Set(
    sources.flatMap(({ text }) =>
      [...text.matchAll(/(?:new AppError\(\s*\d+,\s*|error:\s*\{\s*code:\s*)"([a-z_]+)"/g)].map(
        ([, code]) => code,
      ),
    ),
  );
  expect(codes).toContain("thread_not_found");
  expect(codes).toContain("internal_error");
  expect([...codes].filter((code) => !new RegExp(`\\b${code}\\b`).test(api))).toEqual([]);
});

test("公开、被采纳和北京时间的写法只在各自的文件里", () => {
  const rules = [
    {
      home: "modules/threads/visibility.ts",
      pattern:
        /status(?:"\), "=", "|", "=", "| = ')visible["']\)?\s*(?:AND|\.where\()\s*[\w."]*deleted_at/,
    },
    {
      home: "modules/threads/visibility.ts",
      pattern:
        /deleted_at(?:", "is", null\)\s*\.where\("| IS NULL\s+AND )[\w.]*status(?:", "=", "| = ')visible/,
    },
    { home: "modules/threads/visibility.ts", pattern: /accepted_by\S*\s*(?:<>|", "<>")/ },
    { home: "platform/beijing.ts", pattern: /Asia\/Shanghai/ },
  ];
  for (const { home, pattern } of rules) {
    const files = sources.filter(({ text }) => pattern.test(text)).map(({ file }) => file);
    expect(files.filter((file) => file !== home)).toEqual([]);
  }
});

// The files of server/ each file imports, types included.
const imports = new Map(
  sources.map(({ file, text }) => [
    file,
    [...text.matchAll(/from\s+"(\.[^"]+)"/g)].map(([, path]) => join(dirname(file), path)),
  ]),
);

function reaches(file: string, target: string, seen = new Set<string>()): boolean {
  if (file === target) return true;
  if (seen.has(file)) return false;
  seen.add(file);
  return (imports.get(file) ?? []).some((next) => reaches(next, target, seen));
}

function moduleOf(file: string) {
  return file.split("/")[1];
}

// Routes and what they answer with sit above every module's services; a file that never reaches the
// database is rules or types, which anyone may use. What is left are the services.
const services = [...imports.keys()].filter(
  (file) =>
    file.startsWith("modules/") &&
    !/(?:^|[/-])(?:routes|schemas)\.ts$/.test(file) &&
    reaches(file, "platform/db.ts"),
);

test("服务不引用接口文件，模块的服务之间不成环", () => {
  const uses = new Map<string, Set<string>>();
  for (const file of services) {
    const module = moduleOf(file);
    for (const next of imports.get(file) ?? []) {
      expect(next, `${file} 引用了接口文件`).not.toMatch(/routes\.ts$/);
      if (!services.includes(next) || moduleOf(next) === module) continue;
      uses.set(module, (uses.get(module) ?? new Set()).add(moduleOf(next)));
    }
  }
  expect(uses.get("threads")).toContain("users");
  function cycle(module: string, path: string[]): string[] | undefined {
    if (path.includes(module)) return [...path.slice(path.indexOf(module)), module];
    for (const next of uses.get(module) ?? []) {
      const found = cycle(next, [...path, module]);
      if (found) return found;
    }
    return undefined;
  }
  expect([...uses.keys()].map((module) => cycle(module, [])).find(Boolean)).toBeUndefined();
});

// The files and packages a file takes something from when it runs, not only types.
function takenBy(path: string) {
  const text = readFileSync(path, "utf8");
  return [...text.matchAll(/^(?:import|export)\s+(?!type\b)([^;"]*?)\s*from\s+"([^"]+)"/gm)]
    .filter(([, names]) => !/^\{(?:\s*type\s[^,}]+,?)+\s*\}$/.test(names))
    .map(([, , from]) => (from.startsWith(".") ? join(dirname(path), from) : from));
}

// It goes into the pages' bundle, where a package the server uses would travel for nothing.
test("页面引用的服务端文件不带上任何包", () => {
  const root = `${import.meta.dirname}/..`;
  const queue = globSync("app/**/*.{ts,tsx}", { cwd: root })
    .filter((file) => !/\.(?:server|test)\./.test(file))
    .flatMap((file) => takenBy(`${root}/${file}`))
    .filter((from) => from.startsWith(`${import.meta.dirname}/`));
  expect(queue).toContain(`${import.meta.dirname}/platform/site.ts`);
  const seen = new Set<string>();
  for (let file = queue.pop(); file; file = queue.pop()) {
    if (seen.has(file)) continue;
    seen.add(file);
    for (const from of takenBy(file)) {
      expect(from, `${file} 引用了 ${from}`).toMatch(/^\//);
      queue.push(from);
    }
  }
});

test("向外部网站取东西都经过 platform/outside.ts", () => {
  const asking = sources.filter(({ text }) => /(?<![.\w])fetch\(/.test(text));
  expect(asking.map(({ file }) => file)).toEqual(["platform/outside.ts"]);
});
