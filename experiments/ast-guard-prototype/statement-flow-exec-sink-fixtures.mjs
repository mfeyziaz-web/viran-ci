import path from "node:path";
import ts from "@typescript/typescript6";
import { analyzeStatementFlows } from "./statement-flow-audit.mjs";

const source = `
interface D1PreparedStatement {
  first<T = unknown>(): Promise<T | null>;
  all<T = unknown>(): Promise<{ results: T[] }>;
  run(): Promise<unknown>;
  raw<T = unknown>(options?: { columnNames?: boolean }): Promise<T[]>;
  bind(...values: unknown[]): D1PreparedStatement;
}
interface D1Database {
  prepare(sql: string): D1PreparedStatement;
  exec(query: string): Promise<{ count: number; duration: number }>;
}
declare const db: D1Database;
declare const dynamicMethod: string;

db.exec("DELETE FROM direct_exec_static");
db["exec"](`UPDATE direct_exec_template SET value = 1`);
db[dynamicMethod]("SELECT dynamic method");
`;
const rootDir = "/ast-guard-d1-exec-sink-fixture";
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

if (result.correlatedSinks !== 2) throw new Error(`Expected two direct exec correlations, got ${result.correlatedSinks}`);
if (result.unresolvedFlows !== 1) throw new Error(`Expected one unresolved computed method, got ${result.unresolvedFlows}`);
if (result.flows.filter(flow => flow.sink === "exec").length !== 2) throw new Error("Both exec calls were not classified");
if (result.findings[0]?.reason !== "computed-database-method-not-statically-known") throw new Error("Dynamic D1Database method did not fail closed");
console.log("PASS direct D1Database.exec query sink");
console.log("PASS literal element-access D1Database.exec query sink");
console.log("PASS dynamic D1Database method rejected fail-closed");
console.log("All 3 D1Database.exec sink fixtures passed.");
