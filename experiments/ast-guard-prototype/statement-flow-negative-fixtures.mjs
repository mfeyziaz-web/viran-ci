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

let reassigned = db.prepare("SELECT initial");
reassigned = db.prepare("SELECT replacement");
reassigned.first();

function consumeParameter(statement: D1PreparedStatement) {
  statement.first();
}

function makeStatement(): D1PreparedStatement {
  return db.prepare("SELECT from helper");
}
makeStatement().first();

const returnedFromHelper = makeStatement();
returnedFromHelper.all();
`;
const rootDir = "/ast-guard-negative-flow-fixture";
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
  throw new Error(`Expected two narrowly supported helper correlations, got ${result.correlatedSinks}`);
}
if (result.unresolvedFlows !== 2) {
  throw new Error(`Expected 2 fail-closed findings, got ${result.unresolvedFlows}`);
}
const reasons = new Set(result.findings.map(x => x.reason));
if (!reasons.has("mutable-statement-alias-is-not-statically-stable")) {
  throw new Error("Mutable alias was not rejected fail-closed");
}
if (!reasons.has("statement-alias-has-no-local-initializer")) {
  throw new Error("Function parameter was not rejected fail-closed");
}
if (result.flows.filter(x => x.sink === "first" || x.sink === "all").length !== 2) {
  throw new Error("Both direct and const-aliased bounded helper calls must correlate");
}
console.log("PASS mutable prepared-statement alias rejected");
console.log("PASS function parameter flow rejected");
console.log("PASS direct bounded helper-return flow correlated");
console.log("PASS const alias of bounded helper-return flow correlated");
console.log("All 4 statement-flow boundary fixtures passed.");
