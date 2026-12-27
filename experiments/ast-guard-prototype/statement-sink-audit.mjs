import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import ts from "@typescript/typescript6";

export function analyzeStatementSinks(ts, checker, program, rootDir) {
  const methods = new Set(["bind", "first", "all", "run"]);
  const observations = [];
  const findings = [];
  const files = program.getSourceFiles().filter(file => {
    const relative = path.relative(rootDir, file.fileName).split(path.sep).join("/");
    return relative.startsWith("src/") && !file.isDeclarationFile;
  });
  function classify(node) {
    const type = checker.getTypeAtLocation(node);
    const symbol = type.aliasSymbol?.getName() ?? type.getSymbol()?.getName() ?? "";
    const name = checker.typeToString(type, node, ts.TypeFormatFlags.NoTruncation);
    const descriptor = symbol + " " + name;
    if (/\\bD1PreparedStatement\\b/.test(descriptor)) return "d1-statement";
    if (type.flags === ts.TypeFlags.Any || type.flags === ts.TypeFlags.Unknown) return "unresolved";
    return "other";
  }
  for (const sourceFile of files) {
    const relative = path.relative(rootDir, sourceFile.fileName).split(path.sep).join("/");
    const visit = node => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const method = node.expression.name.text;
        if (methods.has(method)) {
          const classification = classify(node.expression.expression);
          const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
          if (classification === "d1-statement") observations.push({ path: relative, line: pos.line + 1, method, classification });
          else if (classification === "unresolved") findings.push({ path: relative, line: pos.line + 1, method, rule: "D1_STATEMENT_RECEIVER_UNRESOLVED" });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  const counts = Object.fromEntries([...methods].map(method => [method, observations.filter(x => x.method === method).length]));
  return { sourceFiles: files.length, counts, executionSinks: counts.first + counts.all + counts.run,
    unresolvedReceivers: findings.length, observations, findings };
}

async function main() {
  const root = path.resolve(process.env.AST_GUARD_PROJECT_ROOT ?? process.cwd());
  const configPath = ts.findConfigFile(root, ts.sys.fileExists, "tsconfig.json");
  if (!configPath) throw new Error("tsconfig.json was not found");
  const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
  if (configFile.error) throw new Error(ts.flattenDiagnosticMessageText(configFile.error.messageText, "\\n"));
  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, path.dirname(configPath), { noEmit: true }, configPath);
  if (parsed.errors.length) throw new Error(parsed.errors.map(d => ts.flattenDiagnosticMessageText(d.messageText, "\\n")).join("\\n"));
  const program = ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options });
  const result = analyzeStatementSinks(ts, program.getTypeChecker(), program, root);
  console.log(JSON.stringify({ probe: "viran-d1-prepared-statement-sink-inventory", typescriptVersion: ts.version, ...result }, null, 2));
  if (result.findings.length) process.exitCode = 4;
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();
