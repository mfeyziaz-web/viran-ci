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
declare const choose: boolean;

db.prepare("SELECT nested direct").bind(1).bind(2).first();

const captured = db.prepare("SELECT closure capture");
function readCaptured() {
  captured.all();
}

const branched = choose
  ? db.prepare("SELECT branch A")
  : db.prepare("SELECT branch B");
branched.first();

const fromIife = (() => db.prepare("SELECT IIFE return"))();
fromIife.run();
`;
const rootDir = "/ast-guard-complex-flow-fixture";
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

if (result.correlatedSinks !== 2) {
  throw new Error(`Expected 2 safe correlations, got ${result.correlatedSinks}`);
}
if (result.unresolvedFlows !== 2) {
  throw new Error(`Expected 2 fail-closed findings, got ${result.unresolvedFlows}`);
}
if (!result.flows.some(x => x.sink === "first" && x.sql === '"SELECT nested direct"')) {
  throw new Error("Nested bind chain was not correlated");
}
if (!result.flows.some(x => x.sink === "all" && x.sql === '"SELECT closure capture"')) {
  throw new Error("Closure capture of immutable statement was not correlated");
}
const reasons = new Set(result.findings.map(x => x.reason));
if (!reasons.has("unsupported-statement-expression")) {
  throw new Error("Conditional/IIFE flow was not rejected fail-closed");
}
console.log("PASS nested bind chain correlation");
console.log("PASS immutable closure capture correlation");
console.log("PASS conditional statement selection rejected fail-closed");
console.log("PASS IIFE-returned statement rejected fail-closed");
console.log("All 4 complex statement-flow fixtures passed.");
