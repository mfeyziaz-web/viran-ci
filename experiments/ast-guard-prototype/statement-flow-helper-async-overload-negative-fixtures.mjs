import path from "node:path";
import ts from "@typescript/typescript6";
import { analyzeStatementFlows } from "./statement-flow-audit.mjs";

const source = `
interface D1PreparedStatement {
  first<T = unknown>(): Promise<T | null>;
}
interface D1Database { prepare(sql: string): D1PreparedStatement; }
declare const db: D1Database;

async function makeAsync(): Promise<D1PreparedStatement> {
  return db.prepare("SELECT async helper");
}
function makeOverloaded(): D1PreparedStatement;
function makeOverloaded(mode: boolean): D1PreparedStatement;
function makeOverloaded(mode?: boolean): D1PreparedStatement {
  return db.prepare("SELECT overloaded helper");
}

(await makeAsync()).first();
makeOverloaded().first();
`;
const rootDir = "/ast-guard-helper-async-overload-negative-fixture";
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

if (result.correlatedSinks !== 0) throw new Error(`Expected zero unsupported helper correlations, got ${result.correlatedSinks}`);
if (result.unresolvedFlows !== 2) throw new Error(`Expected two fail-closed helper findings, got ${result.unresolvedFlows}`);
if (result.findings.filter(finding => finding.reason === "unsupported-statement-expression").length !== 1) {
  throw new Error("Async/await helper result was not rejected as an unsupported statement expression");
}
if (result.findings.filter(finding => finding.reason === "unsupported-statement-helper-call").length !== 1) {
  throw new Error("Overloaded helper was not rejected as an unsupported helper call");
}
console.log("PASS async/await helper result rejected fail-closed");
console.log("PASS overloaded function helper rejected fail-closed");
console.log("All 2 async/overload helper fixtures passed.");
