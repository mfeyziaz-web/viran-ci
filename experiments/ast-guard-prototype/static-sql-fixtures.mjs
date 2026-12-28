import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ts from "@typescript/typescript6";
import { resolveStaticStrings } from "./static-sql.mjs";

const branches = (depth, prefix = "") => {
  if (depth === 0) return JSON.stringify(prefix || "leaf");
  return `flag${depth} ? (${branches(depth - 1, prefix + "a")}) : (${branches(depth - 1, prefix + "b")})`;
};
const source = `
const alias = "j";
const suffix = ".id = ?";
const concatenated = alias + suffix;
const templated = \`WHERE ${"${alias}"}${"${suffix}"}\`;
const conditional = flag ? "UPDATE data_plane_signing_keys SET x=1" : "SELECT 1";
const manyBranches = ${branches(6)};
const lookupRows: Array<{ key: string }> = [];
const joinedClauses = lookupRows.map(() => "(key_version = ? AND lookup_hash = ?)").join(" OR ");
function liveLeaseExistsSql(alias = "j") {
  return \`${"${alias}"}.id = ? AND ${"${alias}"}.status = 'processing'\`;
}
const helperResult = liveLeaseExistsSql("job");
const arrowHelper = (table: string) => \`EXISTS (SELECT 1 FROM ${"${table}"} WHERE id = ?)\`;
const arrowResult = arrowHelper("commerce_jobs");
function runtimeValue(input: string) { return input; }
const unresolvedCall = runtimeValue(runtimeInput);
let mutablePart = "UPDATE data_plane_signing_keys SET x=1";
const mutableSql = mutablePart;
const cyclicA = cyclicB;
const cyclicB = cyclicA;
const cyclicSql = cyclicA;
`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "viran-static-sql-"));
const file = path.join(dir, "fixture.ts");
fs.writeFileSync(file, source);
try {
  const program = ts.createProgram([file], { strict: true, target: ts.ScriptTarget.ES2022, noEmit: true });
  const checker = program.getTypeChecker();
  const sf = program.getSourceFile(file);
  const values = new Map();
  for (const statement of sf.statements) {
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.initializer) {
          values.set(declaration.name.text, resolveStaticStrings(ts, checker, declaration.initializer));
        }
      }
    }
  }
  const expect = (name, expected) => {
    assert.deepEqual(values.get(name), expected, name);
    console.log(`PASS ${name}`);
  };
  expect("concatenated", ["j.id = ?"]);
  expect("templated", ["WHERE j.id = ?"]);
  expect("conditional", ["UPDATE data_plane_signing_keys SET x=1", "SELECT 1"]);
  expect("joinedClauses", ["(key_version = ? AND lookup_hash = ?)"]);
  expect("helperResult", ["job.id = ? AND job.status = 'processing'"]);
  expect("arrowResult", ["EXISTS (SELECT 1 FROM commerce_jobs WHERE id = ?)"]);
  expect("manyBranches", null);
  expect("unresolvedCall", null);
  expect("mutableSql", null);
  expect("cyclicSql", null);
  console.log("All 10 bounded static-SQL evaluator fixtures passed.");
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
