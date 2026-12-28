import path from "node:path";
import ts from "@typescript/typescript6";
import { analyzeStatementFlows } from "./statement-flow-audit.mjs";

const source = `
interface D1PreparedStatement {
  first<T = unknown>(): Promise<T | null>;
}
interface D1Database { prepare(sql: string): D1PreparedStatement; }
declare const db: D1Database;

const makeArrow = (): D1PreparedStatement => db.prepare("SELECT arrow helper");
const makeFunction = function (): D1PreparedStatement {
  return db.prepare("SELECT function-expression helper");
};
const helpers = {
  make(): D1PreparedStatement {
    return db.prepare("SELECT object-method helper");
  }
};
class StatementFactory {
  make(): D1PreparedStatement {
    return db.prepare("SELECT class-method helper");
  }
}
const factory = new StatementFactory();

makeArrow().first();
makeFunction().first();
helpers.make().first();
factory.make().first();
`;
const rootDir = "/ast-guard-helper-shape-negative-fixture";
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
if (result.unresolvedFlows !== 4) throw new Error(`Expected four fail-closed helper findings, got ${result.unresolvedFlows}`);
if (result.findings.filter(finding => finding.reason === "unsupported-statement-helper-call").length !== 2) {
  throw new Error("Arrow and function-expression helpers were not both rejected as unsupported helper calls");
}
if (result.findings.filter(finding => finding.reason === "unsupported-statement-expression").length !== 2) {
  throw new Error("Object and class method helpers were not both rejected as unsupported statement expressions");
}
console.log("PASS arrow-function helper rejected fail-closed");
console.log("PASS function-expression helper rejected fail-closed");
console.log("PASS object-method helper rejected fail-closed");
console.log("PASS class-method helper rejected fail-closed");
console.log("All 4 unsupported helper-shape fixtures passed.");
