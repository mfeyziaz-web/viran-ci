import path from "node:path";
import process from "node:process";
import ts from "@typescript/typescript6";
import { analyzeBatchCalls } from "./batch-flow-audit.mjs";

const root = path.resolve(process.env.AST_GUARD_PROJECT_ROOT ?? process.cwd());
const configPath = ts.findConfigFile(root, ts.sys.fileExists, "tsconfig.json");
if (!configPath) throw new Error("tsconfig.json was not found");
const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
if (configFile.error) throw new Error(ts.flattenDiagnosticMessageText(configFile.error.messageText, "\n"));
const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, path.dirname(configPath), { noEmit: true }, configPath);
if (parsed.errors.length) throw new Error(parsed.errors.map(d => ts.flattenDiagnosticMessageText(d.messageText, "\n")).join("\n"));
const program = ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options });
const result = analyzeBatchCalls(ts, program.getTypeChecker(), program, root);
const conditionalOnly = result.findings.length > 0 &&
  result.findings.every(finding =>
    finding.rule === "D1_BATCH_FLOW_UNRESOLVED" &&
    finding.detail === "array mutation is conditional or repeated; execution and batch membership are not statically proven"
  );
const auditStatus = result.findings.length === 0
  ? "clean"
  : conditionalOnly
    ? "completed_with_explicit_conditional_membership_findings"
    : "failed_unresolved_or_unsupported";
console.log(JSON.stringify({
  probe: "viran-d1-batch-statement-flow",
  typescriptVersion: ts.version,
  expectedInventoryFromTypeProbe: 21,
  auditStatus,
  ...result
}, null, 2));
if (result.unresolvedBatchCalls > 0 && !conditionalOnly) {
  console.error("D1.batch statement flow contains unresolved or unsupported paths beyond explicitly reported conditional membership.");
  process.exitCode = 6;
} else if (conditionalOnly) {
  console.warn("Audit completed with explicit conditional/repeated membership findings; these call sites are NOT statically proven and must remain blocked from clean AST-guard acceptance.");
}
if (result.batchCalls === 0) {
  console.error("No D1.batch call sites were analyzed.");
  process.exitCode = 7;
}
