import path from "node:path";
import ts from "@typescript/typescript6";
import { analyzeStatementSinks } from "./statement-sink-audit.mjs";

const source = `
interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = unknown>(): Promise<T | null>;
  all<T = unknown>(): Promise<{ results: T[] }>;
  run(): Promise<unknown>;
}
interface D1Database {
  prepare(sql: string): D1PreparedStatement;
  batch(statements: D1PreparedStatement[]): Promise<unknown>;
}
declare const db: D1Database;
declare const unknownStatement: any;
declare const unrelated: { run(): void };
const bound = db.prepare("SELECT ?").bind(1);
bound.first();
const alias: D1PreparedStatement = db.prepare("SELECT 1");
alias.bind("x").all();
db.prepare("UPDATE t SET x = 1").run();
unknownStatement.run();
unrelated.run();
`;
const rootDir = "/ast-guard-fixture";
const fileName = path.join(rootDir, "src", "fixture.ts");
const options = { strict: true, target: ts.ScriptTarget.ES2022, noEmit: true, skipLibCheck: true };
const host = ts.createCompilerHost(options);
const originalGetSourceFile = host.getSourceFile.bind(host);
host.getSourceFile = (name, languageVersion, onError, shouldCreateNewSourceFile) =>
  path.resolve(name) === path.resolve(fileName)
    ? ts.createSourceFile(name, source, languageVersion, true)
    : originalGetSourceFile(name, languageVersion, onError, shouldCreateNewSourceFile);
const originalFileExists = host.fileExists.bind(host);
host.fileExists = name => path.resolve(name) === path.resolve(fileName) || originalFileExists(name);
const originalReadFile = host.readFile.bind(host);
host.readFile = name => path.resolve(name) === path.resolve(fileName) ? source : originalReadFile(name);
const program = ts.createProgram([fileName], options, host);
const result = analyzeStatementSinks(ts, program.getTypeChecker(), program, rootDir);
const expected = { bind: 2, first: 1, all: 1, run: 1 };
for (const [method, count] of Object.entries(expected)) {
  if (result.counts[method] !== count) throw new Error(`Expected ${method}=${count}, got ${result.counts[method]}`);
}
if (result.executionSinks !== 3) throw new Error(`Expected 3 execution sinks, got ${result.executionSinks}`);
if (result.unresolvedReceivers !== 1) throw new Error(`Expected one unresolved any receiver, got ${result.unresolvedReceivers}`);
if (result.findings[0]?.method !== "run") throw new Error("Unresolved receiver was not classified as run");
console.log("PASS direct prepare-bind-first/all/run chains and local aliases");
console.log("PASS unknown any receiver fails closed");
console.log("PASS unrelated typed run receiver is ignored");
console.log("All 3 statement-sink inventory fixtures passed.");
