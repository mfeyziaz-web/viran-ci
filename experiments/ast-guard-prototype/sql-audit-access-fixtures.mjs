import assert from "node:assert/strict";
import path from "node:path";
import ts from "@typescript/typescript6";
import { analyzeD1Sql } from "./sql-audit.mjs";

const source = `
interface D1PreparedStatement {
  run(): Promise<unknown>;
}
interface D1Database {
  prepare(sql: string): D1PreparedStatement;
  exec(query: string): Promise<{ count: number; duration: number }>;
  batch<T>(statements: D1PreparedStatement[]): Promise<T[]>;
}
declare const db: D1Database;
declare const dynamicMethod: string;

db["exec"]("DELETE FROM data_plane_signing_keys WHERE key_id = 'computed-static'");
db[${"`exec`"}]("UPDATE data_plane_source_instances SET status = 'blocked'");
db[dynamicMethod]("DELETE FROM data_plane_key_challenges");
`;
const rootDir = "/ast-guard-d1-sql-access-fixture";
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

assert.equal(result.counts.d1Exec, 2, "both statically named exec calls must be counted");
assert.equal(result.counts.protectedWrites, 2, "both protected writes must be detected");
assert.equal(result.counts.unresolvedD1Receivers, 1, "computed dynamic method must fail closed");
assert.equal(result.findings.filter(item => item.rule === "PROTECTED_D1_TABLE_WRITE_OUTSIDE_ALLOWLIST").length, 2);
assert.equal(result.findings.filter(item => item.rule === "D1_METHOD_DYNAMIC_UNRESOLVED").length, 1);
console.log("PASS string-literal element-access D1 exec is audited");
console.log("PASS no-substitution-template element-access D1 exec is audited");
console.log("PASS dynamic D1 method access fails closed");
console.log("All 3 D1 SQL access fixtures passed.");
