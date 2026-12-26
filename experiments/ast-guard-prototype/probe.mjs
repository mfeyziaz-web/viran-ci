import path from "node:path";
import process from "node:process";
import nativeTs from "typescript";
import ts from "@typescript/typescript6";

const root = process.cwd();
const configPath = ts.findConfigFile(root, ts.sys.fileExists, "tsconfig.json");
if (!configPath) throw new Error("tsconfig.json was not found");

const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
if (configFile.error) {
  throw new Error(ts.flattenDiagnosticMessageText(configFile.error.messageText, "\n"));
}

const parsed = ts.parseJsonConfigFileContent(
  configFile.config,
  ts.sys,
  path.dirname(configPath),
  { noEmit: true },
  configPath
);
if (parsed.errors.length) {
  throw new Error(parsed.errors.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n")).join("\n"));
}

const program = ts.createProgram({
  rootNames: parsed.fileNames,
  options: parsed.options
});
const checker = program.getTypeChecker();
const sourceFiles = program.getSourceFiles().filter((file) => {
  const relative = path.relative(root, file.fileName).split(path.sep).join("/");
  return relative.startsWith("src/") && !file.isDeclarationFile;
});

const observations = [];
for (const sourceFile of sourceFiles) {
  const relative = path.relative(root, sourceFile.fileName).split(path.sep).join("/");
  const visit = (node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      if (method === "prepare" || method === "batch" || method === "exec") {
        const receiver = node.expression.expression;
        const type = checker.getTypeAtLocation(receiver);
        const typeName = checker.typeToString(type, receiver, ts.TypeFormatFlags.NoTruncation);
        const symbolName = type.aliasSymbol?.getName() ?? type.getSymbol()?.getName() ?? "";
        const descriptor = `${symbolName} ${typeName}`;
        let classification = "unresolved";
        if (/\bD1Database\b|\bD1PreparedStatement\b/.test(descriptor)) {
          classification = "d1";
        } else if (/\bSqlStorage\b/.test(descriptor)) {
          classification = "do-sqlite";
        } else if (type.aliasSymbol || type.getSymbol()) {
          classification = "other";
        } else if (type.flags === ts.TypeFlags.Any || type.flags === ts.TypeFlags.Unknown) {
          classification = "unresolved";
        } else {
          classification = "other";
        }
        const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        observations.push({
          path: relative,
          line: line + 1,
          column: character + 1,
          method,
          receiverType: typeName,
          classification
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
}

const counts = {
  sourceFiles: sourceFiles.length,
  d1Prepare: observations.filter((x) => x.classification === "d1" && x.method === "prepare").length,
  d1Batch: observations.filter((x) => x.classification === "d1" && x.method === "batch").length,
  doSqliteExec: observations.filter((x) => x.classification === "do-sqlite" && x.method === "exec").length,
  unresolved: observations.filter((x) => x.classification === "unresolved").length,
  otherTypedCalls: observations.filter((x) => x.classification === "other").length
};

console.log(JSON.stringify({
  probe: "viran-ast-guard-type-resolution",
  nativeTypescriptVersion: nativeTs.version,
  compilerApiTypescriptVersion: ts.version,
  nodeVersion: process.version,
  compilerApiAvailable: typeof ts.createProgram === "function" && typeof ts.createCompilerHost === "function",
  counts,
  observations: observations.filter((x) => x.classification !== "other")
}, null, 2));

if (!counts.d1Prepare || !counts.d1Batch || !counts.doSqliteExec) {
  console.error("Expected D1 prepare/batch and Durable Object SqlStorage exec examples were not all type-resolved.");
  process.exitCode = 2;
}
if (counts.unresolved) {
  console.error("Some prepare/batch/exec receiver types were unresolved; review the report before treating the probe as conclusive.");
  process.exitCode = 3;
}
