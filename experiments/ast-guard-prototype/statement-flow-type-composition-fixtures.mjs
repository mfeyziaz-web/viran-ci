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

type GenericPrepared<T extends D1PreparedStatement = D1PreparedStatement> = T;
type NullablePrepared = D1PreparedStatement | null;
type BrandedPrepared = D1PreparedStatement & { readonly marker: true };

const generic: GenericPrepared = db.prepare("SELECT generic alias");
generic.run();

const nullable: NullablePrepared = db.prepare("SELECT union member");
nullable?.first();

const branded: BrandedPrepared = db.prepare("SELECT intersection member");
branded.all();
`;
const rootDir = "/ast-guard-type-composition-fixture";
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

if (result.correlatedSinks !== 3 || result.unresolvedFlows !== 0) {
  throw new Error("Expected 3 correlated composed-type sinks and 0 findings, got " + result.correlatedSinks + " and " + result.unresolvedFlows);
}
console.log("PASS generic constrained type-alias identity");
console.log("PASS union member D1PreparedStatement identity");
console.log("PASS intersection member D1PreparedStatement identity");
console.log("All 3 type-composition fixtures passed.");
