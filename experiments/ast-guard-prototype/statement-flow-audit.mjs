import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import ts from "@typescript/typescript6";

function unwrap(ts, node) {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) ||
    ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node) ||
    ts.isSatisfiesExpression(node)) node = node.expression;
  return node;
}

export function analyzeStatementFlows(ts, checker, program, rootDir) {
  const sinkMethods = new Set(["first", "all", "run", "raw"]);
  const flows = [];
  const findings = [];
  const files = program.getSourceFiles().filter(file => {
    const relative = path.relative(rootDir, file.fileName).split(path.sep).join("/");
    return relative.startsWith("src/") && !file.isDeclarationFile;
  });

  function isD1PreparedStatementType(type, seen = new Set()) {
    if (!type || seen.has(type)) return false;
    seen.add(type);
    let symbol = type.aliasSymbol ?? type.getSymbol?.();
    if (symbol && (symbol.flags & ts.SymbolFlags.Alias)) {
      try { symbol = checker.getAliasedSymbol(symbol); }
      catch { return false; }
    }
    if (symbol?.getName?.() === "D1PreparedStatement") return true;
    if (type.isUnionOrIntersection?.() && type.types.some(member => isD1PreparedStatementType(member, seen))) return true;
    if (symbol && (symbol.flags & ts.SymbolFlags.TypeParameter)) {
      const constraint = checker.getBaseConstraintOfType(type);
      if (constraint && isD1PreparedStatementType(constraint, seen)) return true;
    }
    if (symbol && (symbol.flags & ts.SymbolFlags.TypeAlias)) {
      for (const declaration of symbol.declarations ?? []) {
        if (!ts.isTypeAliasDeclaration(declaration)) continue;
        const typeNode = declaration.type;
        if (ts.isTypeReferenceNode(typeNode)) {
          const referencedSymbol = checker.getSymbolAtLocation(typeNode.typeName);
          if (referencedSymbol) {
            let resolvedSymbol = referencedSymbol;
            if (resolvedSymbol.flags & ts.SymbolFlags.Alias) {
              try { resolvedSymbol = checker.getAliasedSymbol(resolvedSymbol); }
              catch { resolvedSymbol = undefined; }
            }
            if (resolvedSymbol?.getName?.() === "D1PreparedStatement") return true;
          }
        }
        if (isD1PreparedStatementType(checker.getTypeFromTypeNode(typeNode), seen)) return true;
      }
    }
    if (symbol && (symbol.flags & ts.SymbolFlags.Interface)) {
      try { return checker.getBaseTypes(type).some(base => isD1PreparedStatementType(base, seen)); }
      catch { return false; }
    }
    return false;
  }

  function isD1DatabaseType(type, seen = new Set()) {
    if (!type || seen.has(type)) return false;
    seen.add(type);
    let symbol = type.aliasSymbol ?? type.getSymbol?.();
    if (symbol && (symbol.flags & ts.SymbolFlags.Alias)) {
      try { symbol = checker.getAliasedSymbol(symbol); }
      catch { return false; }
    }
    if (symbol?.getName?.() === "D1Database") return true;
    if (type.isUnionOrIntersection?.() && type.types.some(member => isD1DatabaseType(member, seen))) return true;
    if (symbol && (symbol.flags & ts.SymbolFlags.TypeParameter)) {
      const constraint = checker.getBaseConstraintOfType(type);
      if (constraint && isD1DatabaseType(constraint, seen)) return true;
    }
    if (symbol && (symbol.flags & ts.SymbolFlags.TypeAlias)) {
      for (const declaration of symbol.declarations ?? []) {
        if (ts.isTypeAliasDeclaration(declaration) &&
            isD1DatabaseType(checker.getTypeFromTypeNode(declaration.type), seen)) return true;
      }
    }
    if (symbol && (symbol.flags & ts.SymbolFlags.Interface)) {
      try { return checker.getBaseTypes(type).some(base => isD1DatabaseType(base, seen)); }
      catch { return false; }
    }
    return false;
  }

  function memberName(access) {
    if (ts.isPropertyAccessExpression(access)) return access.name.text;
    if (ts.isElementAccessExpression(access) && access.argumentExpression &&
        (ts.isStringLiteral(access.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(access.argumentExpression))) {
      return access.argumentExpression.text;
    }
    return undefined;
  }

  function tracePrepare(expression, seen = new Set()) {
    const node = unwrap(ts, expression);
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const helperSymbol = checker.getSymbolAtLocation(node.expression);
      const declarations = helperSymbol?.declarations ?? [];
      const helper = declarations.find(declaration => ts.isFunctionDeclaration(declaration));
      if (helper && helper.type && helper.body && helper.parameters.length === 0 &&
          isD1PreparedStatementType(checker.getTypeFromTypeNode(helper.type)) &&
          helper.body.statements.length === 1 && ts.isReturnStatement(helper.body.statements[0]) &&
          helper.body.statements[0].expression) {
        return tracePrepare(helper.body.statements[0].expression, seen);
      }
      return { status: "unresolved", reason: "unsupported-statement-helper-call" };
    }
    if (ts.isCallExpression(node) &&
        (ts.isPropertyAccessExpression(node.expression) || ts.isElementAccessExpression(node.expression))) {
      const method = memberName(node.expression);
      const receiver = node.expression.expression;
      if (method === "prepare") {
        const sql = node.arguments[0];
        return sql ? { status: "resolved", sql: sql.getText(), prepareLine: node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1 } : { status: "unresolved", reason: "prepare-without-sql-argument" };
      }
      if (method === "bind") return tracePrepare(receiver, seen);
      if (method === undefined) return { status: "unresolved", reason: "computed-statement-method-not-statically-known" };
    }
    if (ts.isIdentifier(node)) {
      const symbol = checker.getSymbolAtLocation(node);
      if (!symbol || seen.has(symbol)) return { status: "unresolved", reason: "missing-or-cyclic-statement-alias" };
      seen.add(symbol);
      for (const declaration of symbol.declarations ?? []) {
        if (ts.isVariableDeclaration(declaration) && declaration.initializer) {
          const declarationList = declaration.parent;
          if (!ts.isVariableDeclarationList(declarationList) || !(declarationList.flags & ts.NodeFlags.Const)) {
            return { status: "unresolved", reason: "mutable-statement-alias-is-not-statically-stable" };
          }
          return tracePrepare(declaration.initializer, seen);
        }
      }
      return { status: "unresolved", reason: "statement-alias-has-no-local-initializer" };
    }
    return { status: "unresolved", reason: "unsupported-statement-expression" };
  }

  for (const sourceFile of files) {
    const relative = path.relative(rootDir, sourceFile.fileName).split(path.sep).join("/");
    const visit = node => {
      if (ts.isCallExpression(node) &&
          (ts.isPropertyAccessExpression(node.expression) || ts.isElementAccessExpression(node.expression))) {
        const method = memberName(node.expression);
        const receiver = node.expression.expression;
        const type = checker.getTypeAtLocation(receiver);
        const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        if (isD1PreparedStatementType(type)) {
          if (method === undefined) {
            findings.push({ path: relative, sinkLine: pos.line + 1, sink: "<computed>", reason: "computed-sink-method-not-statically-known" });
          } else if (sinkMethods.has(method)) {
            const traced = tracePrepare(receiver);
            if (traced.status === "resolved") flows.push({ path: relative, sinkLine: pos.line + 1, sink: method, ...traced });
            else findings.push({ path: relative, sinkLine: pos.line + 1, sink: method, reason: traced.reason });
          }
        } else if (isD1DatabaseType(type)) {
          if (method === "exec") {
            const sql = node.arguments[0];
            if (sql) flows.push({ path: relative, sinkLine: pos.line + 1, sink: "exec", status: "resolved", sql: sql.getText(), prepareLine: null });
            else findings.push({ path: relative, sinkLine: pos.line + 1, sink: "exec", reason: "exec-without-sql-argument" });
          } else if (method === undefined) {
            findings.push({ path: relative, sinkLine: pos.line + 1, sink: "<computed>", reason: "computed-database-method-not-statically-known" });
          }
        } else if (type.flags === ts.TypeFlags.Any || type.flags === ts.TypeFlags.Unknown) {
          findings.push({ path: relative, sinkLine: pos.line + 1, sink: method ?? "<computed>", reason: "unresolved-sink-receiver-type" });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  return { sourceFiles: files.length, correlatedSinks: flows.length, unresolvedFlows: findings.length, flows, findings };
}

async function main() {
  const root = path.resolve(process.env.AST_GUARD_PROJECT_ROOT ?? process.cwd());
  const configPath = ts.findConfigFile(root, ts.sys.fileExists, "tsconfig.json");
  if (!configPath) throw new Error("tsconfig.json was not found");
  const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
  if (configFile.error) throw new Error(ts.flattenDiagnosticMessageText(configFile.error.messageText, "\n"));
  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, path.dirname(configPath), { noEmit: true }, configPath);
  if (parsed.errors.length) throw new Error(parsed.errors.map(d => ts.flattenDiagnosticMessageText(d.messageText, "\n")).join("\n"));
  const program = ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options });
  const result = analyzeStatementFlows(ts, program.getTypeChecker(), program, root);
  console.log(JSON.stringify({ probe: "viran-d1-prepare-to-sink-correlation", typescriptVersion: ts.version, ...result }, null, 2));
  if (result.findings.length) process.exitCode = 4;
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();
