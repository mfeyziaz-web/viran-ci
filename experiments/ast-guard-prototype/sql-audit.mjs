import path from "node:path";
import process from "node:process";
import ts from "@typescript/typescript6";
import { analyzeSql } from "./sql-parser.mjs";
import { resolveStaticStrings } from "./static-sql.mjs";

export function analyzeD1Sql(ts, checker, program, rootDir) {
const allowed = process.env.AST_GUARD_LIFECYCLE_PATH ?? "src/services/data-plane-source-lifecycle.ts";
const protectedTables = new Set([
  "data_plane_source_instances",
  "data_plane_signing_keys",
  "data_plane_key_challenges",
  "data_plane_source_events"
]);
const normalize = file => path.relative(rootDir, path.resolve(file)).split(path.sep).join("/");
const productionFiles = program.getSourceFiles().filter(file => {
  const rel = normalize(file.fileName);
  return rel.startsWith("src/") && !file.isDeclarationFile;
});
const findings = [];
const counts = { sourceFiles: productionFiles.length, d1Prepare: 0, d1Exec: 0, d1Batch: 0, sqlStatements: 0, protectedWrites: 0, dynamicSql: 0, unsupportedSql: 0, unresolvedD1Receivers: 0 };

function hasNamedType(type, expectedName, seen = new Set()) {
  if (!type || seen.has(type)) return false;
  seen.add(type);
  let symbol = type.aliasSymbol ?? type.getSymbol?.();
  if (symbol && (symbol.flags & ts.SymbolFlags.Alias)) {
    try { symbol = checker.getAliasedSymbol(symbol); }
    catch { return false; }
  }
  if (symbol?.getName?.() === expectedName) return true;
  if (type.isUnionOrIntersection?.() &&
      type.types.some(member => hasNamedType(member, expectedName, seen))) return true;
  if (symbol && (symbol.flags & ts.SymbolFlags.TypeParameter)) {
    const constraint = checker.getBaseConstraintOfType(type);
    if (constraint && hasNamedType(constraint, expectedName, seen)) return true;
  }
  if (symbol && (symbol.flags & ts.SymbolFlags.TypeAlias)) {
    for (const declaration of symbol.declarations ?? []) {
      if (ts.isTypeAliasDeclaration(declaration) &&
          hasNamedType(checker.getTypeFromTypeNode(declaration.type), expectedName, seen)) return true;
    }
  }
  if (symbol && (symbol.flags & (ts.SymbolFlags.Interface | ts.SymbolFlags.Class))) {
    try { return checker.getBaseTypes(type).some(base => hasNamedType(base, expectedName, seen)); }
    catch { return false; }
  }
  return false;
}

function receiverClass(receiver) {
  const type = checker.getTypeAtLocation(receiver);
  if (hasNamedType(type, "D1Database")) return "d1-database";
  if (hasNamedType(type, "SqlStorage")) return "do-sqlite";
  if (type.flags === ts.TypeFlags.Any || type.flags === ts.TypeFlags.Unknown) return "unresolved";
  return "other";
}

function staticSqlArguments(arg) {
  if (!arg) return { ok: false, reason: "missing SQL argument" };
  const values = resolveStaticStrings(ts, checker, arg);
  if (!values || values.length === 0 || values.length > 32) {
    return { ok: false, reason: "SQL expression cannot be resolved to a bounded set of static strings" };
  }
  return { ok: true, sqlValues: [...new Set(values)] };
}

function memberName(expression) {
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  if (ts.isElementAccessExpression(expression) && expression.argumentExpression &&
      (ts.isStringLiteral(expression.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(expression.argumentExpression))) {
    return expression.argumentExpression.text;
  }
  return undefined;
}

for (const sourceFile of productionFiles) {
  const rel = normalize(sourceFile.fileName);
  const visit = node => {
    if (ts.isCallExpression(node) &&
        (ts.isPropertyAccessExpression(node.expression) || ts.isElementAccessExpression(node.expression))) {
      const method = memberName(node.expression);
      const receiver = node.expression.expression;
      const classification = receiverClass(receiver);
      if (classification === "d1-database" && (method === "prepare" || method === "exec" || method === "batch" || method === undefined)) {
        if (method === undefined) {
          const position = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
          counts.unresolvedD1Receivers++;
          findings.push({ path: rel, line: position.line + 1, column: position.character + 1, rule: "D1_METHOD_DYNAMIC_UNRESOLVED", detail: "D1Database method is not statically known" });
        } else {
          if (method === "prepare") counts.d1Prepare++;
          if (method === "exec") counts.d1Exec++;
          if (method === "batch") counts.d1Batch++;
          if (method !== "batch") {
            const position = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
            const add = (rule, detail) => findings.push({ path: rel, line: position.line + 1, column: position.character + 1, rule, detail });
            const arg = staticSqlArguments(node.arguments[0]);
            if (!arg.ok) {
              counts.dynamicSql++;
              add("D1_SQL_DYNAMIC_UNRESOLVED", arg.reason);
            } else {
              let statements = [];
              let tokenizationFailed = false;
              for (const sql of arg.sqlValues) {
                try { statements.push(...analyzeSql(sql)); }
                catch (error) {
                  tokenizationFailed = true;
                  counts.unsupportedSql++;
                  add("D1_SQL_TOKENIZATION_FAILED", error.message);
                }
              }
              if (tokenizationFailed) add("D1_SQL_TOKENIZATION_INCOMPLETE", "a bounded SQL alternative could not be tokenized");
              for (const statement of statements) {
                if (statement.kind === "empty") continue;
                counts.sqlStatements++;
                if (statement.kind === "unsupported" || statement.kind === "ddl-other") {
                  counts.unsupportedSql++;
                  add("D1_SQL_SYNTAX_UNSUPPORTED", statement.reason);
                  continue;
                }
                if ((statement.kind === "write" || statement.kind === "ddl") && protectedTables.has(statement.table)) {
                  counts.protectedWrites++;
                  if (statement.kind === "ddl") add("PROTECTED_D1_TABLE_DDL", statement.table);
                  else if (rel !== allowed) add("PROTECTED_D1_TABLE_WRITE_OUTSIDE_ALLOWLIST", statement.table);
                }
              }
            }
          }
        }
      } else if (classification === "unresolved" &&
          (method === "prepare" || method === "exec" || method === "batch" || method === undefined)) {
        counts.unresolvedD1Receivers++;
        const position = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        findings.push({ path: rel, line: position.line + 1, column: position.character + 1, rule: "D1_RECEIVER_TYPE_UNRESOLVED", detail: method ?? "<computed>" });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
}
findings.sort((a,b) => a.path.localeCompare(b.path) || a.line-b.line || a.column-b.column || a.rule.localeCompare(b.rule));
return { counts, findings };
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
  const result = analyzeD1Sql(ts, program.getTypeChecker(), program, root);
  console.log(JSON.stringify({ probe: "viran-protected-d1-sql-audit", typescriptVersion: ts.version, ...result }, null, 2));
  if (result.findings.length) {
    console.error("Protected D1 SQL audit found violations or unresolved analysis paths.");
    process.exitCode = 5;
  }
}
if (process.argv[1] && import.meta.url === new URL(`file://${path.resolve(process.argv[1])}`).href) await main();
