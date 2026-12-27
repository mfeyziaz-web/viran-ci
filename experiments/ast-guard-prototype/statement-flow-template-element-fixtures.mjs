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
declare const dynamicMethod: string;

db[\`prepare\`]("SELECT template prepare")[\`first\`]();
db[\`prepare\`]("SELECT template bind") [\`bind\`](1)[\`all\`]();
db.prepare("SELECT template dynamic method")[\`first\${dynamicMethod}\`]();
`;
const rootDir = "/ast-guard-template-element-access-fixture";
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

if (result.correlatedSinks !== 2) throw new Error(`Expected 2 no-substitution-template correlations, got ${result.correlatedSinks}`);
if (result.unresolvedFlows !== 1) throw new Error(`Expected 1 dynamic-template finding, got ${result.unresolvedFlows}`);
if (!result.flows.some(flow => flow.sql === JSON.stringify("SELECT template prepare"))) throw new Error("Missing no-substitution-template prepare correlation");
if (!result.flows.some(flow => flow.sql === JSON.stringify("SELECT template bind"))) throw new Error("Missing no-substitution-template bind correlation");
if (!result.findings.some(finding => finding.reason === "computed-sink-method-not-statically-known")) {
  throw new Error("Dynamic template-element sink method was not rejected fail-closed");
}
console.log("PASS no-substitution-template prepare/first correlation");
console.log("PASS no-substitution-template prepare/bind/all correlation");
console.log("PASS interpolated template-element method rejected fail-closed");
console.log("All 3 template-element-access statement-flow fixtures passed.");
