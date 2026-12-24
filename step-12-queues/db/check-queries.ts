import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as salesQueries from "../src/sales-queries";
import * as retrievalQueries from "../src/retrieval-queries";
import * as importQueries from "../src/imports-queries";
import {
  findInlineBusinessSql,
  isScopedByOrgId,
  looksLikeBusinessQuery,
  preview,
} from "./query-check";

/**
 * The query-level check from book lesson 19.12: row-level security hides the
 * other company's rows even when a business query forgets `org_id`, so the data
 * matrix alone cannot catch that bug. This static scan does.
 *
 * Rule: every business query lives in src/sales-queries.ts, exports a *_SQL
 * constant (or a SUMMARY_QUERIES entry), and contains an org_id predicate.
 */

function fail(message: string): void {
  console.error(`FAIL  ${message}`);
  process.exitCode = 1;
}

function pass(message: string): void {
  console.log(`PASS  ${message}`);
}

function checkSql(name: string, sql: string): boolean {
  if (!looksLikeBusinessQuery(sql)) return false;
  if (!isScopedByOrgId(sql)) {
    fail(`${name} has no org_id filter: ${preview(sql)}...`);
    return true;
  }
  pass(`${name} includes org_id`);
  return true;
}

let sqlExportCount = 0;
for (const [name, value] of Object.entries(salesQueries)) {
  if (name.endsWith("_SQL") && typeof value === "string") {
    if (checkSql(name, value)) sqlExportCount += 1;
  }
}

for (const [name, value] of Object.entries(retrievalQueries)) {
  if (name.endsWith("_SQL") && typeof value === "string") {
    if (checkSql(`retrieval:${name}`, value)) sqlExportCount += 1;
  }
}

for (const [name, value] of Object.entries(importQueries)) {
  if (name.endsWith("_SQL") && typeof value === "string") {
    if (checkSql(`imports:${name}`, value)) sqlExportCount += 1;
  }
}

for (const [groupBy, spec] of Object.entries(salesQueries.SUMMARY_QUERIES)) {
  if (checkSql(`SUMMARY_QUERIES.${groupBy}`, spec.sql)) sqlExportCount += 1;
}

if (sqlExportCount === 0) {
  fail("No business SQL constants were found. Did sales-queries.ts move?");
}

// Every business query must be in sales-queries.ts, retrieval-queries.ts or
// imports-queries.ts. Scan the rest of src/ so an inline query added to any
// other module is caught, not only one added to index.ts.
const srcDir = resolve(process.cwd(), "src");
const queryModules = new Set([
  "sales-queries.ts",
  "retrieval-queries.ts",
  "imports-queries.ts",
]);
const otherSourceFiles = readdirSync(srcDir)
  .filter((name) => name.endsWith(".ts"))
  .filter((name) => !queryModules.has(name));

let inlineFound = false;
for (const file of otherSourceFiles) {
  const source = readFileSync(resolve(srcDir, file), "utf8");
  const inline = findInlineBusinessSql(source);
  if (inline) {
    inlineFound = true;
    fail(
      `src/${file} contains inline business SQL (${inline}). Move it to src/sales-queries.ts, src/retrieval-queries.ts or src/imports-queries.ts so it is checked.`
    );
  }
  if (/client\.query\s*\(\s*`/.test(source)) {
    inlineFound = true;
    fail(
      `src/${file} passes a template-literal query to client.query. Business SQL must use a checked constant.`
    );
  }
}
if (!inlineFound) {
  pass("src/*.ts (other than the query modules) has no inline business SQL");
}

if (process.exitCode === 1) {
  console.error(
    `\nQuery check failed. Checked ${sqlExportCount} business SQL statements.`
  );
} else {
  console.log(
    `\nQuery check passed. Checked ${sqlExportCount} business SQL statements; every one scopes by org_id.`
  );
}
