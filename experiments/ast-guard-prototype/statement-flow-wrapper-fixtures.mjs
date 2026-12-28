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

(db.prepare("SELECT parenthesized")).first();
(db.prepare("SELECT as assertion") as D1PreparedStatement).all();
(<D1PreparedStatement>db.prepare("SELECT angle assertion")).run();
(db.prepare("SELECT non-null")!).first();
(db.prepare("SELECT satisfies") satisfies D1PreparedStatement).all();
`;
const rootDir = "/ast-guard-expression-wrapper-fixture";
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
if (result.correlatedSinks !== 5) throw new Error(`Expected 5 wrapper correlations, got ${result.correlatedSinks}`);
if (result.unresolvedFlows !== 0) throw new Error(`Expected 0 unresolved wrapper flows, got ${result.unresolvedFlows}`);
const expectedSql = [
  '"SELECT parenthesized"',
  '"SELECT as assertion"',
  '"SELECT angle assertion"',
  '"SELECT non-null"',
  '"SELECT satisfies"'
];
for (const sql of expectedSql) {
  if (!result.flows.some(flow => flow.sql === sql)) throw new Error(`Missing wrapper correlation for ${sql}`);
}
console.log("PASS parenthesized statement expression");
console.log("PASS as/type assertion wrappers");
console.log("PASS non-null assertion wrapper");
console.log("PASS satisfies expression wrapper");
console.log("All 5 statement-expression wrapper fixtures passed.");
