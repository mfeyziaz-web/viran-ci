import path from "node:path";
import ts from "@typescript/typescript6";
import { analyzeStatementFlows } from "./statement-flow-audit.mjs";

const source = `
interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = unknown>(): Promise<T | null>;
  all<T = unknown>(): Promise<{ results: T[] }>;
  run(): Promise<unknown>;
}
interface D1Database { prepare(sql: string): D1PreparedStatement; }
declare const db: D1Database;

const statement = db.prepare("SELECT outer binding");
statement.all();

function shadowedScope() {
  const statement = db.prepare("SELECT shadowed binding");
  statement.first();
}

const firstAlias = db.prepare("SELECT alias chain");
const secondAlias = firstAlias;
const thirdAlias = secondAlias;
thirdAlias.run();

const shared = db.prepare("SELECT shared closure");
function closureOne() { shared.first(); }
function closureTwo() { shared.all(); }

let mutableShared = db.prepare("SELECT mutable shared closure");
function closureWithMutableCapture() { mutableShared.run(); }
`;
const rootDir = "/ast-guard-scope-fixture";
const fileName = path.join(rootDir, "src", "fixture.ts");
const options = { strict: true, target: ts.ScriptTarget.ES2022, noEmit: true, skipLibCheck: true };
const host = ts.createCompilerHost(options);
const originalGetSourceFile = host.getSourceFile.bind(host);
host.getSourceFile = (name, languageVersion, onError, fresh) =>
  path.resolve(name) === path.resolve(fileName) ? ts.createSourceFile(name, source, languageVersion, true) :
  originalGetSourceFile(name, languageVersion, onError, fresh);
const originalFileExists = host.fileExists.bind(host);
host.fileExists = name => path.resolve(name) === path.resolve(fileName) || originalFileExists(name);
const originalReadFile = host.readFile.bind(host);
host.readFile = name => path.resolve(name) === path.resolve(fileName) ? source : originalReadFile(name);
const program = ts.createProgram([fileName], options, host);
const result = analyzeStatementFlows(ts, program.getTypeChecker(), program, rootDir);

if (result.correlatedSinks !== 6) {
  throw new Error(`Expected 6 safe correlations, got ${result.correlatedSinks}`);
}
if (result.unresolvedFlows !== 1) {
  throw new Error(`Expected 1 fail-closed finding, got ${result.unresolvedFlows}`);
}
const sqls = result.flows.map(x => x.sql);
for (const sql of [
  '"SELECT outer binding"',
  '"SELECT shadowed binding"',
  '"SELECT alias chain"',
  '"SELECT shared closure"'
]) {
  if (!sqls.includes(sql)) throw new Error(`Missing expected lexical binding: ${sql}`);
}
if (!result.findings.some(x => x.reason === "mutable-statement-alias-is-not-statically-stable")) {
  throw new Error("Mutable shared closure capture was not rejected fail-closed");
}
console.log("PASS lexical shadowing resolves to the correct declaration");
console.log("PASS transitive const alias chain correlation");
console.log("PASS shared immutable capture across multiple closures");
console.log("PASS mutable shared closure capture rejected fail-closed");
console.log("All 4 scope and closure fixtures passed.");
