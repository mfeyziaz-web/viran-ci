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
interface D1Database { prepare(sql: string): D1PreparedStatement; }
declare const db: D1Database;

db.prepare("SELECT direct raw").raw();
db.prepare("SELECT bound raw").bind(1).raw({ columnNames: true });
db.prepare("SELECT bracket raw")["raw"]();
`;
const rootDir = "/ast-guard-raw-sink-fixture";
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

if (result.correlatedSinks !== 3) throw new Error(`Expected three raw() correlations, got ${result.correlatedSinks}`);
if (result.unresolvedFlows !== 0) throw new Error(`Expected zero unresolved raw() flows, got ${result.unresolvedFlows}`);
if (result.flows.filter(flow => flow.sink === "raw").length !== 3) throw new Error("All three raw() sinks were not classified");
console.log("PASS direct raw() query execution sink");
console.log("PASS bound raw() query execution sink");
console.log("PASS literal element-access raw() query execution sink");
console.log("All 3 raw() sink fixtures passed.");
