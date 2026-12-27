import assert from "node:assert/strict";
import { analyzeSql, tokenizeSql } from "./sql-parser.mjs";

const protectedTable = "data_plane_signing_keys";
const cases = [
  { name: "plain select is read", sql: "SELECT * FROM data_plane_signing_keys", kind: "read" },
  { name: "explain update is non-mutating", sql: "EXPLAIN UPDATE data_plane_signing_keys SET status='x'", kind: "read" },
  { name: "explain query plan delete is non-mutating", sql: "EXPLAIN QUERY PLAN DELETE FROM data_plane_signing_keys", kind: "read" },
  { name: "with cte then insert", sql: "WITH candidate(id) AS (SELECT ?) INSERT INTO data_plane_source_events(id) SELECT id FROM candidate", kind: "write", table: "data_plane_source_events" },
  { name: "insert target", sql: "INSERT INTO data_plane_source_events(id) VALUES (?)", kind: "write", table: "data_plane_source_events" },
  { name: "insert returning remains write", sql: "INSERT INTO data_plane_signing_keys(key_id) VALUES (?) RETURNING key_id", kind: "write", table: protectedTable },
  { name: "replace target", sql: "REPLACE INTO data_plane_key_challenges(id) VALUES (?)", kind: "write", table: "data_plane_key_challenges" },
  { name: "update target", sql: "UPDATE data_plane_source_instances SET status = ? WHERE id = ?", kind: "write", table: "data_plane_source_instances" },
  { name: "update returning remains write", sql: "UPDATE data_plane_signing_keys SET status='x' RETURNING key_id", kind: "write", table: protectedTable },
  { name: "delete target", sql: "DELETE FROM data_plane_signing_keys WHERE key_id = ?", kind: "write", table: protectedTable },
  { name: "update or conflict clause", sql: "UPDATE OR REPLACE main.data_plane_signing_keys SET status='x'", kind: "write", table: protectedTable },
  { name: "quoted identifier", sql: 'INSERT INTO "data_plane_signing_keys" (key_id) VALUES (?)', kind: "write", table: protectedTable },
  { name: "backtick identifier", sql: "DELETE FROM `data_plane_signing_keys`", kind: "write", table: protectedTable },
  { name: "bracket identifier", sql: "UPDATE [data_plane_signing_keys] SET status='x'", kind: "write", table: protectedTable },
  { name: "comments do not hide target", sql: "/* header */ UPDATE /* middle */ data_plane_signing_keys SET status='x' -- tail", kind: "write", table: protectedTable },
  { name: "with cte then update", sql: "WITH c AS (SELECT 1) UPDATE data_plane_signing_keys SET status='x'", kind: "write", table: protectedTable },
  { name: "multiple ctes then delete", sql: "WITH a(x) AS (SELECT 1), b AS NOT MATERIALIZED (SELECT x FROM a) DELETE FROM data_plane_source_instances", kind: "write", table: "data_plane_source_instances" },
  { name: "recursive cte then delete", sql: "WITH RECURSIVE c(x) AS (SELECT 1) DELETE FROM data_plane_source_instances", kind: "write", table: "data_plane_source_instances" },
  { name: "create table ddl", sql: "CREATE TABLE IF NOT EXISTS data_plane_signing_keys (id TEXT)", kind: "ddl", table: protectedTable },
  { name: "create virtual table ddl", sql: "CREATE VIRTUAL TABLE data_plane_signing_keys USING fts5(x)", kind: "ddl", table: protectedTable },
  { name: "alter table ddl", sql: "ALTER TABLE data_plane_signing_keys ADD COLUMN x TEXT", kind: "ddl", table: protectedTable },
  { name: "drop table ddl", sql: "DROP TABLE IF EXISTS data_plane_signing_keys", kind: "ddl", table: protectedTable },
  { name: "unrelated write remains classified", sql: "INSERT INTO quota_leases(id) VALUES (?)", kind: "write", table: "quota_leases" },
  { name: "string contents are not identifiers", sql: "SELECT 'DELETE FROM data_plane_signing_keys' AS note", kind: "read" },
  { name: "multi statement split", sql: "SELECT 1; DELETE FROM data_plane_signing_keys", multi: true },
  { name: "unsupported statement fails closed", sql: "UPSERT data_plane_signing_keys", kind: "unsupported" },
  { name: "unterminated block comment rejected", sql: "SELECT 1 /*", error: true }
];

for (const testCase of cases) {
  if (testCase.error) {
    assert.throws(() => tokenizeSql(testCase.sql), undefined, testCase.name);
    console.log(`PASS ${testCase.name}`);
    continue;
  }
  const results = analyzeSql(testCase.sql);
  if (testCase.multi) {
    assert.equal(results.length, 2, testCase.name);
    assert.equal(results[1].kind, "write", testCase.name);
    assert.equal(results[1].table, protectedTable, testCase.name);
  } else {
    assert.equal(results[0].kind, testCase.kind, testCase.name);
    if (testCase.table) assert.equal(results[0].table, testCase.table, testCase.name);
  }
  console.log(`PASS ${testCase.name}`);
}
console.log(`All ${cases.length} SQL tokenizer/classifier fixtures passed.`);
