import path from "node:path";
import ts from "@typescript/typescript6";
import { analyzeStatementFlows } from "./statement-flow-audit.mjs";

const sources = new Map([
  ["/ast-guard-type-parameter-fixture/src/types.ts", `export interface D1PreparedStatement {
    bind(...values: unknown[]): D1PreparedStatement;
    first<T = unknown>(): Promise<T | null>;
    all<T = unknown>(): Promise<{ results: T[] }>;
    run(): Promise<unknown>;
  }
  export type PreparedAlias = D1PreparedStatement;`],
  ["/ast-guard-type-parameter-fixture/src/fixture.ts", `import type { D1PreparedStatement, PreparedAlias } from "./types.js";
  interface D1Database { prepare(sql: string): D1PreparedStatement; }
  declare const db: D1Database;
  const importedAlias: PreparedAlias = db.prepare("SELECT imported alias");
  importedAlias.first();
  function inspectGeneric<T extends D1PreparedStatement>(statement: T) {
    statement.run();
  }`]
]);
const rootDir = "/ast-guard-type-parameter-fixture";
const options = { strict: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, noEmit: true, skipLibCheck: true };
const host = ts.createCompilerHost(options);
const originalGetSourceFile = host.getSourceFile.bind(host);
host.getSourceFile = (name, languageVersion, onError, fresh) => {
  const source = sources.get(path.resolve(name));
  return source !== undefined ? ts.createSourceFile(name, source, languageVersion, true) : originalGetSourceFile(name, languageVersion, onError, fresh);
};
const originalFileExists = host.fileExists.bind(host);
host.fileExists = name => sources.has(path.resolve(name)) || originalFileExists(name);
const originalReadFile = host.readFile.bind(host);
host.readFile = name => sources.get(path.resolve(name)) ?? originalReadFile(name);
host.resolveModuleNames = (moduleNames, containingFile) => moduleNames.map(moduleName => {
  if (moduleName === "./types.js" && path.resolve(containingFile) === path.resolve(rootDir, "src/fixture.ts")) {
    return { resolvedFileName: path.resolve(rootDir, "src/types.ts"), extension: ts.Extension.Ts, isExternalLibraryImport: false };
  }
  return ts.resolveModuleName(moduleName, containingFile, options, host).resolvedModule;
});
const program = ts.createProgram([...sources.keys()], options, host);
const result = analyzeStatementFlows(ts, program.getTypeChecker(), program, rootDir);
if (result.correlatedSinks !== 1 || result.unresolvedFlows !== 1 || result.findings[0]?.reason !== "statement-alias-has-no-local-initializer") {
  throw new Error("Expected imported alias to correlate and generic parameter sink to fail closed; got " + JSON.stringify(result));
}
console.log("PASS imported type alias resolves across source modules");
console.log("PASS constrained generic parameter is recognized and unresolved origin fails closed");
console.log("All 2 generic/imported identity fixtures passed.");
