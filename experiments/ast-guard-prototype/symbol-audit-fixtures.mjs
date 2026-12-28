import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const audit = path.join(here, "symbol-audit.mjs");
const lifecycle = `export function beginDataPlaneSourceEnrollment() {}
export function beginDataPlaneKeyRotation() {}
export function completeDataPlaneKeyChallenge() {}
export function revokeDataPlaneSource() {}
`;
const cases = [
  { name: "clean production source and test-only import", source: "export const safe = true;", test: 'import { revokeDataPlaneSource } from "../src/lifecycle"; void revokeDataPlaneSource;', pass: true },
  { name: "named pure-helper import", source: 'import { buildDataPlaneKeyChallengeMessage } from "./lifecycle"; void buildDataPlaneKeyChallengeMessage;', pass: true },
  { name: "named import", source: 'import { revokeDataPlaneSource } from "./lifecycle"; revokeDataPlaneSource();' },
  { name: "aliased import", source: 'import { revokeDataPlaneSource as revoke } from "./lifecycle"; revoke();' },
  { name: "namespace property access", source: 'import * as lifecycle from "./lifecycle"; lifecycle.revokeDataPlaneSource();' },
  { name: "unused namespace import", source: 'import * as lifecycle from "./lifecycle"; void lifecycle;' },
  { name: "named re-export", source: 'export { revokeDataPlaneSource as revoke } from "./lifecycle";' },
  { name: "export star", source: 'export * from "./lifecycle";' },
  { name: "side-effect import", source: 'import "./lifecycle";' },
  { name: "literal dynamic import", source: 'export async function load() { return import("./lifecycle"); }' },
  { name: "literal require", source: 'const lifecycle = require("./lifecycle"); void lifecycle;' },
  { name: "non-literal dynamic import", source: 'export async function load(path: string) { return import(path); }' },
  { name: "non-literal require", source: 'declare const path: string; const lifecycle = require(path); void lifecycle;' }
];

for (const testCase of cases) {
  const root = await mkdtemp(path.join(os.tmpdir(), "viran-ast-guard-"));
  try {
    await mkdir(path.join(root, "src"), { recursive: true });
    await mkdir(path.join(root, "test"), { recursive: true });
    await writeFile(path.join(root, "tsconfig.json"), JSON.stringify({
      compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler", strict: true, skipLibCheck: true },
      include: ["src/**/*.ts", "test/**/*.ts"]
    }));
    await writeFile(path.join(root, "src", "lifecycle.ts"), lifecycle);
    await writeFile(path.join(root, "src", "case.ts"), testCase.source);
    if (testCase.test) await writeFile(path.join(root, "test", "ignored.ts"), testCase.test);
    const result = spawnSync(process.execPath, [audit], {
      cwd: path.dirname(here),
      encoding: "utf8",
      env: { ...process.env, AST_GUARD_PROJECT_ROOT: root, AST_GUARD_LIFECYCLE_PATH: "src/lifecycle.ts" }
    });
    const passed = result.status === 0;
    assert.equal(passed, testCase.pass === true, `${testCase.name}: expected ${testCase.pass ? "pass" : "block"}, got status ${result.status}\n${result.stdout}\n${result.stderr}`);
    console.log(`PASS ${testCase.name}`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
console.log(`All ${cases.length} isolated symbol-audit fixtures passed.`);
