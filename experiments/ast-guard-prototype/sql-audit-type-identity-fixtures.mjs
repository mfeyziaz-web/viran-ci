import assert from "node:assert/strict";
import path from "node:path";
import ts from "@typescript/typescript6";
import { analyzeD1Sql } from "./sql-audit.mjs";

const source = `
interface D1PreparedStatement { first<T = unknown>(): Promise<T | null>; }
interface D1Database {
  prepare(sql: string): D1PreparedStatement;
  exec(query: string): Promise<{ count: number; duration: number }>;
  batch<T>(statements: D1PreparedStatement[]): Promise<T[]>;
}
interface SqlStorage { exec(query: string): unknown; }
type DatabaseAlias = D1Database;
interface ExtendedDatabase extends D1Database {}
type IntersectedDatabase = D1Database & { marker: true };
declare const aliasDb: DatabaseAlias;
declare const extendedDb: ExtendedDatabase;
declare const intersectedDb: IntersectedDatabase;
declare const maybeDb: D1Database | undefined;
declare const statement: D1PreparedStatement;
declare const doSql: SqlStorage;
declare const fakeDb: { prepare(sql: string): D1PreparedStatement };
declare const anyDb: any;
declare const dynamicMethod: string;

aliasDb.prepare("SELECT 1");
extendedDb.exec("SELECT 2");
intersectedDb.prepare("SELECT 3");
maybeDb?.prepare("SELECT 4");
statement.first();
doSql.exec("DELETE FROM data_plane_signing_keys");
fakeDb.prepare("SELECT 5");
anyDb.prepare("SELECT 6");
aliasDb[dynamicMethod]("SELECT 7");
`;
const rootDir = "/ast-guard-d1-type-identity-fixture";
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
const result = analyzeD1Sql(ts, program.getTypeChecker(), program, rootDir);

assert.equal(result.counts.d1Prepare, 3, "aliases, intersections and optional unions must resolve as D1Database");
assert.equal(result.counts.d1Exec, 1, "an interface extending D1Database must resolve");
assert.equal(result.counts.sqlStatements, 4, "only recognized D1Database SQL calls must be parsed");
assert.equal(result.counts.unresolvedD1Receivers, 2, "any and computed D1 methods must fail closed");
assert.equal(result.findings.filter(item => item.rule === "D1_RECEIVER_TYPE_UNRESOLVED").length, 1);
assert.equal(result.findings.filter(item => item.rule === "D1_METHOD_DYNAMIC_UNRESOLVED").length, 1);
assert.equal(result.findings.filter(item => item.rule === "PROTECTED_D1_TABLE_WRITE_OUTSIDE_ALLOWLIST").length, 0,
  "DO SqlStorage must not be misclassified as a D1 writer");
console.log("PASS D1Database aliases, interface inheritance, intersections and optional unions");
console.log("PASS D1PreparedStatement and DO SqlStorage remain distinct from D1Database");
console.log("PASS structural lookalikes are not accepted as D1Database");
console.log("PASS any receivers and dynamic D1 methods fail closed");
console.log("All 4 D1 SQL receiver type-identity fixtures passed.");
