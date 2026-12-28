import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import ts from "@typescript/typescript6";
import { analyzeBatchCalls } from "./batch-flow-audit.mjs";

const root = await mkdtemp(path.join(os.tmpdir(), "viran-batch-flow-"));
const cases = [
  ["direct-array", "async function run(db: D1Database) { await db.batch([db.prepare('SELECT 1')]); }", true],
  ["const-array-push", "async function run(db: D1Database) { const items: D1PreparedStatement[] = []; items.push(db.prepare('SELECT 1')); await db.batch(items); }", true],
  ["nested-function-push-before-batch", "async function run(db: D1Database) { const items: D1PreparedStatement[] = []; function add() { items.push(db.prepare('SELECT 1')); } await db.batch(items); }", false],
  ["nested-function-push-after-batch", "async function run(db: D1Database) { const items: D1PreparedStatement[] = []; function add() { items.push(db.prepare('SELECT 1')); } await db.batch(items); add(); }", false],
  ["helper-return", "async function run(db: D1Database) { function make(): D1PreparedStatement { return db.prepare('SELECT 1'); } const items: D1PreparedStatement[] = []; items.push(make()); await db.batch(items); }", true],
  ["async-helper-return", "async function run(db: D1Database) { async function make(): Promise<D1PreparedStatement> { return db.prepare('SELECT 1'); } const items: D1PreparedStatement[] = []; items.push(await make()); await db.batch(items); }", true],
  ["local-alias", "async function run(db: D1Database) { const items: D1PreparedStatement[] = [db.prepare('SELECT 1')]; const alias = items; await db.batch(alias); }", true],
  ["alias-push-before-batch", "async function run(db: D1Database) { const items: D1PreparedStatement[] = []; const alias = items; alias.push(db.prepare('SELECT alias')); await db.batch(items); }", true],
  ["conditional-push-before-batch", "async function run(db: D1Database, condition: boolean) { const items: D1PreparedStatement[] = []; if (condition) items.push(db.prepare('SELECT conditional')); await db.batch(items); }", false],
  ["loop-push-before-batch", "async function run(db: D1Database, count: number) { const items: D1PreparedStatement[] = []; for (let i = 0; i < count; i++) items.push(db.prepare('SELECT loop')); await db.batch(items); }", false],
  ["logical-short-circuit-push", "async function run(db: D1Database, condition: boolean) { const items: D1PreparedStatement[] = []; condition && items.push(db.prepare('SELECT short circuit')); await db.batch(items); }", false],
  ["alias-push-after-batch", "async function run(db: D1Database) { const items: D1PreparedStatement[] = []; const alias = items; await db.batch(items); alias.push(db.prepare('SELECT late alias')); }", false],
  ["alias-push-inside-closure", "async function run(db: D1Database) { const items: D1PreparedStatement[] = []; const alias = items; function add() { alias.push(db.prepare('SELECT closure alias')); } await db.batch(items); }", false],
  ["root-array-reassignment", "async function run(db: D1Database, other: D1PreparedStatement[]) { let items: D1PreparedStatement[] = []; items = other; await db.batch(items); }", false],
  ["alias-reassignment", "async function run(db: D1Database, other: D1PreparedStatement[]) { let items: D1PreparedStatement[] = []; let alias = items; alias = other; await db.batch(items); }", false],
  ["alias-reassignment-after-batch", "async function run(db: D1Database, other: D1PreparedStatement[]) { let items: D1PreparedStatement[] = []; let alias = items; await db.batch(items); alias = other; }", false],
  ["alias-escape-to-helper", "async function run(db: D1Database) { const items: D1PreparedStatement[] = []; const alias = items; mutate(alias); await db.batch(items); } declare function mutate(items: D1PreparedStatement[]): void;", false],
  ["returned-array-direct", "async function run(db: D1Database) { await db.batch(makeStatements(db)); } function makeStatements(db: D1Database): D1PreparedStatement[] { return [db.prepare('SELECT returned')]; }", false],
  ["returned-array-local", "async function run(db: D1Database) { const items = makeStatements(db); await db.batch(items); } function makeStatements(db: D1Database): D1PreparedStatement[] { return [db.prepare('SELECT returned local')]; }", false],
  ["typed-map-array", "async function run(db: D1Database, steps: string[]) { const statements = steps.map(step => db.prepare(step)); await db.batch(statements); }", true],
  ["map-any-array", "async function run(db: D1Database, steps: any[]) { const statements = steps.map(step => step); await db.batch(statements); }", false],
  ["unknown-any-element", "async function run(db: D1Database, unknownValue: any) { const items: any[] = []; items.push(unknownValue); await db.batch(items); }", false],
  ["spread-array-element", "async function run(db: D1Database, items: D1PreparedStatement[]) { await db.batch([...items]); }", false],
  ["spread-push", "async function run(db: D1Database, items: D1PreparedStatement[], other: D1PreparedStatement[]) { items.push(...other); await db.batch(items); }", false],
  ["unsupported-mutator", "async function run(db: D1Database) { const items: D1PreparedStatement[] = []; items.unshift(db.prepare('SELECT 1')); await db.batch(items); }", false],
  ["array-escape", "async function run(db: D1Database) { const items: D1PreparedStatement[] = []; mutate(items); await db.batch(items); } declare function mutate(items: D1PreparedStatement[]): void;", false],
  ["indexed-write", "async function run(db: D1Database) { const items: D1PreparedStatement[] = []; items[0] = db.prepare('SELECT 1'); await db.batch(items); }", false],
  ["string-element-access", "async function run(db: D1Database) { await db[\"batch\"]([db.prepare('SELECT 1')]); }", true],
  ["template-element-access", "async function run(db: D1Database) { await db[\`batch\`]([db.prepare('SELECT 1')]); }", true],
  ["optional-property-access", "async function run(db: D1Database) { await db?.batch([db.prepare('SELECT 1')]); }", true],
  ["database-type-alias", "type DbAlias = D1Database; async function run(db: DbAlias) { await db.batch([db.prepare('SELECT 1')]); }", true],
  ["database-interface-extends", "interface ChildDatabase extends D1Database {} async function run(db: ChildDatabase) { await db.batch([db.prepare('SELECT 1')]); }", true],
  ["prepared-statement-type-alias", "type StatementAlias = D1PreparedStatement; async function run(db: D1Database) { const items: StatementAlias[] = [db.prepare('SELECT 1')]; await db.batch(items); }", true],
  ["mapped-prepared-statement-type-alias", "type StatementAlias = D1PreparedStatement; async function run(db: D1Database, steps: string[]) { const statements = steps.map(step => db.prepare(step) as StatementAlias); await db.batch(statements); }", true],
  ["dynamic-database-method", "async function run(db: D1Database, method: string) { await db[method]([db.prepare('SELECT 1')]); }", false]
];

try {
  await mkdir(path.join(root, "src"), { recursive: true });
  const globals = path.join(root, "globals.d.ts");
  await writeFile(globals, "interface D1PreparedStatement {} interface D1Database { prepare(sql: string): D1PreparedStatement; batch(items: D1PreparedStatement[]): Promise<void>; }");
  const sourcePaths = [];
  for (const [name, body] of cases) {
    const file = path.join(root, "src", name + ".ts");
    await writeFile(file, body);
    sourcePaths.push(file);
  }
  const options = { strict: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler, skipLibCheck: true, noEmit: true };
  const program = ts.createProgram({ rootNames: [globals, ...sourcePaths], options });
  const result = analyzeBatchCalls(ts, program.getTypeChecker(), program, root);
  assert.equal(result.batchCalls, cases.length, "all batch call sites should be discovered");
  assert.equal(result.resolvedBatchCalls, cases.filter(x => x[2]).length, "positive cases should resolve");
  assert.equal(result.unresolvedBatchCalls, cases.filter(x => !x[2]).length, "negative cases should fail closed");
  for (let i = 0; i < cases.length; i++) {
    const actual = result.summaries.find(x => x.path.endsWith(cases[i][0] + ".ts"));
    assert.ok(actual, "missing fixture " + cases[i][0]);
    assert.equal(actual.resolved, cases[i][2], "unexpected classification for " + cases[i][0]);
    console.log("PASS " + cases[i][0]);
  }
  console.log("All " + cases.length + " D1 batch flow fixtures passed.");
} finally {
  await rm(root, { recursive: true, force: true });
}
