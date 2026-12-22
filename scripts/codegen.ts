import { sql } from "kysely";
import { generate, Logger, PostgresDialect, RawExpressionNode } from "kysely-codegen";
import { env } from "../server/platform/env.ts";

// Writes db/types.ts from the database; with --verify, only checks that it is up to date. Text
// columns whose CHECK lists the values they take get those values as their type.

const outFile = "db/types.ts";
const dialect = new PostgresDialect();
const db = await dialect.introspector.connect({
  connectionString: env.DATABASE_URL,
  dialect,
});

const { rows } = await sql<{ path: string; check: string; generated: boolean }>`
  SELECT c.conrelid::regclass || '.' || a.attname AS path, pg_get_constraintdef(c.oid) AS check,
    a.atthasdef AS generated
  FROM pg_constraint c
  JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
  WHERE c.contype = 'c' AND cardinality(c.conkey) = 1 AND a.atttypid = 'text'::regtype
    AND c.connamespace = 'public'::regnamespace`.execute(db);
const columns: Record<string, RawExpressionNode> = {};
for (const row of rows) {
  if (!/ = (?:ANY \(ARRAY\[)?'/.test(row.check)) continue;
  const type = [...row.check.matchAll(/'([^']*)'::text/g)]
    .map(([, value]) => `"${value}"`)
    .join(" | ");
  columns[row.path] = new RawExpressionNode(row.generated ? `Generated<${type}>` : type);
}

await generate({
  db,
  dialect,
  defaultSchemas: ["public"],
  excludePattern: "public.kysely_*",
  logger: new Logger("info"),
  outFile,
  overrides: { columns },
  typeMapping: { int8: "number" },
  verify: process.argv.includes("--verify"),
});
await db.destroy();
