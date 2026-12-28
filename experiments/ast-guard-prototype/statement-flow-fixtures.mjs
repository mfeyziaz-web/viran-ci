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
const direct = db.prepare("SELECT 1").bind(1);
direct.first();
const base = db.prepare("SELECT * FROM accounts");
const chained = base.bind("x");
chained.all();
db.prepare("UPDATE accounts SET active = 1").run();
`;
const rootDir = "/ast-guard-flow-fixture";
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
if (result.correlatedSinks !== 3) throw new Error(`Expected 3 correlated sinks, got ${result.correlatedSinks}`);
if (result.unresolvedFlows !== 0) throw new Error(`Expected zero unresolved flows, got ${result.unresolvedFlows}`);
if (!result.flows.some(x => x.sink === "first" && x.sql === '"SELECT 1"')) throw new Error("Direct prepare/bind/first correlation failed");
if (!result.flows.some(x => x.sink === "all" && x.sql === '"SELECT * FROM accounts"')) throw new Error("Local alias correlation failed");
if (!result.flows.some(x => x.sink === "run" && x.sql === '"UPDATE accounts SET active = 1"')) throw new Error("Direct run correlation failed");
console.log("PASS direct prepare-bind-sink correlation");
console.log("PASS local prepared-statement alias correlation");
console.log("PASS direct run sink correlation");
console.log("All 3 prepare-to-sink correlation fixtures passed.");
