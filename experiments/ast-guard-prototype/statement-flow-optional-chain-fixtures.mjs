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
declare const db: D1Database | undefined;

db?.prepare("SELECT optional property prepare")?.first();
db?.["prepare"]("SELECT optional element prepare")?.["all"]();
db?.prepare("SELECT optional terminal call")?.first?.();
db.prepare?.("SELECT optional prepare call")?.first();
db.prepare("SELECT optional bind call").bind?.(1).first();
db.prepare("SELECT optional bind chain").bind?.(1)?.first();
`;
const rootDir = "/ast-guard-optional-chain-fixture";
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

if (result.correlatedSinks !== 6) throw new Error(`Expected 6 optional-chain correlations, got ${result.correlatedSinks}`);
if (result.unresolvedFlows !== 0) throw new Error(`Expected 0 unresolved optional-chain flows, got ${result.unresolvedFlows}`);
for (const expected of [
  "SELECT optional property prepare",
  "SELECT optional element prepare",
  "SELECT optional terminal call",
  "SELECT optional prepare call",
  "SELECT optional bind call",
  "SELECT optional bind chain"
]) {
  if (!result.flows.some(flow => flow.sql === JSON.stringify(expected))) throw new Error(`Missing optional-chain correlation: ${expected}`);
}
console.log("PASS optional property-access chain");
console.log("PASS optional element-access chain");
console.log("PASS optional terminal call");
console.log("PASS optional prepare call");
console.log("PASS optional bind call");
console.log("PASS optional bind chain");
console.log("All 6 optional-chain statement-flow fixtures passed.");
