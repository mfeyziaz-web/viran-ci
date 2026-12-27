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

function makePrepared(): D1PreparedStatement {
  return db.prepare("SELECT explicit helper");
}
makePrepared().first();

function makeAmbiguous(): D1PreparedStatement {
  if (choose) return db.prepare("SELECT helper A");
  return db.prepare("SELECT helper B");
}
makeAmbiguous().run();
`;
const rootDir = "/ast-guard-helper-flow-fixture";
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

if (result.correlatedSinks !== 1 || result.unresolvedFlows !== 1) {
  throw new Error("Expected one explicit helper correlation and one fail-closed helper; got " + JSON.stringify(result));
}
if (!result.flows.some(x => x.sink === "first" && x.sql === '"SELECT explicit helper"')) {
  throw new Error("Explicit single-return helper was not correlated");
}
if (result.findings[0]?.reason !== "unsupported-statement-helper-call") {
  throw new Error("Ambiguous multi-return helper was not rejected fail-closed");
}
console.log("PASS explicit, parameter-free, single-return D1 helper correlation");
console.log("PASS multi-return D1 helper rejected fail-closed");
console.log("All 2 statement-helper fixtures passed.");
