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
type PreparedAlias = D1PreparedStatement;
interface ExtendedStatement extends D1PreparedStatement { marker: true; }

const aliased: PreparedAlias = db.prepare("SELECT aliased type");
aliased.first();

const extended: ExtendedStatement = db.prepare("SELECT extended interface");
extended.all();
`;
const rootDir = "/ast-guard-type-alias-fixture";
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

if (result.correlatedSinks !== 2 || result.unresolvedFlows !== 0) {
  throw new Error(`Expected 2 correlated aliased sinks and 0 findings, got ${result.correlatedSinks} and ${result.unresolvedFlows}`);
}
console.log("PASS type-alias D1PreparedStatement sink recognition");
console.log("PASS extended-interface D1PreparedStatement sink recognition");
console.log("All 2 type identity fixtures passed.");
