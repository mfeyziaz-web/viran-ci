import path from "node:path";
import process from "node:process";
import ts from "@typescript/typescript6";

const root = path.resolve(process.env.AST_GUARD_PROJECT_ROOT ?? process.cwd());
const configPath = ts.findConfigFile(root, ts.sys.fileExists, "tsconfig.json");
if (!configPath) throw new Error("tsconfig.json was not found");
const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
if (configFile.error) throw new Error(ts.flattenDiagnosticMessageText(configFile.error.messageText, "\n"));
const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, path.dirname(configPath), { noEmit: true }, configPath);
if (parsed.errors.length) throw new Error(parsed.errors.map(d => ts.flattenDiagnosticMessageText(d.messageText, "\n")).join("\n"));
const program = ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options });
const checker = program.getTypeChecker();
const rootDir = path.resolve(root);
const allowed = process.env.AST_GUARD_LIFECYCLE_PATH ?? "src/services/data-plane-source-lifecycle.ts";
const protectedNames = [
  "beginDataPlaneSourceEnrollment",
  "beginDataPlaneKeyRotation",
  "completeDataPlaneKeyChallenge",
  "revokeDataPlaneSource"
];
const normalize = file => path.relative(rootDir, path.resolve(file)).split(path.sep).join("/");
const lifecycleFile = program.getSourceFiles().find(file => normalize(file.fileName) === allowed);
if (!lifecycleFile) throw new Error("Lifecycle allowlisted module was not included in the TypeScript Program");

const targetSymbols = new Map();
for (const statement of lifecycleFile.statements) {
  if (ts.isFunctionDeclaration(statement) && statement.name && protectedNames.includes(statement.name.text)) {
    const symbol = checker.getSymbolAtLocation(statement.name);
    if (!symbol) throw new Error(`Could not resolve protected declaration: ${statement.name.text}`);
    targetSymbols.set(statement.name.text, symbol);
  }
}
for (const name of protectedNames) if (!targetSymbols.has(name)) throw new Error(`Missing protected function declaration: ${name}`);

function resolveAlias(symbol) {
  let current = symbol;
  const seen = new Set();
  while (current && (current.flags & ts.SymbolFlags.Alias) && !seen.has(current)) {
    seen.add(current);
    current = checker.getAliasedSymbol(current);
  }
  return current;
}
function targetNameAt(node) {
  const symbol = checker.getSymbolAtLocation(node);
  if (!symbol) return null;
  const resolved = resolveAlias(symbol);
  for (const [name, target] of targetSymbols) if (resolved === target) return name;
  return null;
}
function resolvesToLifecycleModule(specifier, containingFile) {
  const resolved = ts.resolveModuleName(specifier, containingFile, parsed.options, ts.sys).resolvedModule;
  return !!resolved && normalize(resolved.resolvedFileName) === allowed;
}
function isProtectedNamedBindings(bindings) {
  if (!bindings) return false;
  if (ts.isNamespaceImport(bindings)) return true;
  return bindings.elements.some(element => protectedNames.includes((element.propertyName ?? element.name).text));
}
function isDangerousModuleEdge(statement) {
  if (ts.isImportDeclaration(statement)) {
    const clause = statement.importClause;
    if (!clause) return true; // side-effect import
    if (clause.name) return true; // default import exposes the module surface
    return isProtectedNamedBindings(clause.namedBindings);
  }
  if (ts.isExportDeclaration(statement)) {
    if (!statement.exportClause || ts.isNamespaceExport(statement.exportClause)) return true;
    if (ts.isNamedExports(statement.exportClause)) {
      return statement.exportClause.elements.some(element =>
        protectedNames.includes((element.propertyName ?? element.name).text)
      );
    }
  }
  return false;
}

const findings = [];
const moduleEdges = [];
const productionFiles = program.getSourceFiles().filter(file => {
  const rel = normalize(file.fileName);
  return rel.startsWith("src/") && !file.isDeclarationFile;
});
for (const sourceFile of productionFiles) {
  const rel = normalize(sourceFile.fileName);
  if (rel === allowed) continue;
  const addFinding = (node, kind, target, detail = "") => {
    const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    findings.push({ path: rel, line: pos.line + 1, column: pos.character + 1, kind, target, detail });
  };
  for (const statement of sourceFile.statements) {
    if ((ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) &&
        statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier) &&
        resolvesToLifecycleModule(statement.moduleSpecifier.text, sourceFile.fileName) &&
        isDangerousModuleEdge(statement)) {
      const isImport = ts.isImportDeclaration(statement);
      const isStar = ts.isExportDeclaration(statement) && !statement.exportClause;
      const kind = isImport ? "import" : isStar ? "export-star" : "re-export";
      moduleEdges.push({ path: rel, specifier: statement.moduleSpecifier.text, kind });
      addFinding(statement, `module-${kind}`, "*", statement.moduleSpecifier.text);
    }
  }
  const visit = node => {
    if (ts.isIdentifier(node)) {
      const name = targetNameAt(node);
      if (name) addFinding(node, "protected-symbol-reference", name);
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const arg = node.arguments[0];
      if (!arg || !ts.isStringLiteralLike(arg)) addFinding(node, "unresolved-dynamic-import", "*", "non-literal module specifier");
      else if (resolvesToLifecycleModule(arg.text, sourceFile.fileName)) addFinding(node, "dynamic-import-lifecycle-module", "*", arg.text);
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "require") {
      const arg = node.arguments[0];
      if (!arg || !ts.isStringLiteralLike(arg)) addFinding(node, "unresolved-require", "*", "non-literal module specifier");
      else if (resolvesToLifecycleModule(arg.text, sourceFile.fileName)) addFinding(node, "require-lifecycle-module", "*", arg.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
}

const summary = {
  sourceFiles: productionFiles.length,
  protectedDeclarations: [...targetSymbols.keys()],
  externalReferences: findings.length,
  moduleEdges: moduleEdges.length,
  findingsByKind: Object.fromEntries([...new Set(findings.map(x => x.kind))].map(kind => [kind, findings.filter(x => x.kind === kind).length]))
};
console.log(JSON.stringify({ probe: "viran-lifecycle-symbol-reference-audit", typescriptVersion: ts.version, summary, findings }, null, 2));
if (findings.length) {
  console.error("Protected Lifecycle symbol/module references or unresolved dynamic module paths were found outside the exact allowlisted module.");
  process.exitCode = 4;
}
