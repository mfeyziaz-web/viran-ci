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

function parameterized(value: string): D1PreparedStatement {
  return db.prepare(value);
}
parameterized("SELECT parameterized").first();

function inferredReturn() {
  return db.prepare("SELECT inferred");
}
inferredReturn().all();

function multipleStatements(): D1PreparedStatement {
  const local = db.prepare("SELECT multi statement");
  return local;
}
multipleStatements().run();

function conditionalReturn(): D1PreparedStatement {
  if (choose) return db.prepare("SELECT branch A");
  return db.prepare("SELECT branch B");
}
conditionalReturn().first();
`;
const rootDir = "/ast-guard-helper-negative-fixture";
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

if (result.correlatedSinks !== 0 || result.unresolvedFlows !== 4) {
  throw new Error("Expected all four unsupported helper forms to fail closed; got " + JSON.stringify(result));
}
if (result.findings.some(x => x.reason !== "unsupported-statement-helper-call")) {
  throw new Error("Unsupported helper forms produced an unexpected finding reason: " + JSON.stringify(result.findings));
}
console.log("PASS parameterized helper rejected");
console.log("PASS inferred-return helper rejected");
console.log("PASS multi-statement helper rejected");
console.log("PASS conditional-return helper rejected");
console.log("All 4 unsupported-helper fail-closed fixtures passed.");
