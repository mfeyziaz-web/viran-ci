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

const { stmt: destructured } = { stmt: db.prepare("SELECT destructured alias") };
destructured.first();

const holder = { stmt: db.prepare("SELECT object property") };
holder.stmt.all();

const statements = [db.prepare("SELECT array element")];
statements[0].run();

function consumeStatement(parameter: D1PreparedStatement) {
  parameter.first();
}
consumeStatement(db.prepare("SELECT parameter source"));
`;
const rootDir = "/ast-guard-indirect-flow-fixture";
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

if (result.correlatedSinks !== 0) {
  throw new Error(`Expected 0 correlations for indirect flows, got ${result.correlatedSinks}`);
}
if (result.unresolvedFlows !== 4) {
  throw new Error(`Expected 4 fail-closed findings, got ${result.unresolvedFlows}`);
}
const expectedReasons = [
  "statement-alias-has-no-local-initializer",
  "unsupported-statement-expression"
];
for (const reason of expectedReasons) {
  if (!result.findings.some(x => x.reason === reason)) {
    throw new Error(`Expected fail-closed reason not found: ${reason}`);
  }
}
console.log("PASS destructured statement alias rejected fail-closed");
console.log("PASS object-property statement flow rejected fail-closed");
console.log("PASS array-element statement flow rejected fail-closed");
console.log("PASS function-parameter statement flow rejected fail-closed");
console.log("All 4 indirect statement-flow fixtures passed.");
