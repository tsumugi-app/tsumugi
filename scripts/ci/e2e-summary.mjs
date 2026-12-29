// Decomposes a Playwright JSON report into a readable summary:
// passed / failed / timedOut / interrupted / skipped / flaky / never-run,
// per project and per spec, with the failing tests named (spec:line, title,
// status, duration, first error line).
//
// This script is a gate, not just a report. It exits 1 when:
// - the JSON report is missing, unparseable, or contains zero tests
//   (report never generated / job killed before Playwright flushed);
// - the executed set differs from the planned set
//   (e2e/planned.json, produced by `playwright test --list`; it lives
//   OUTSIDE test-results/ because Playwright wipes its outputDir at run
//   start, which would delete a planned list stored there)
//   before the run; required when E2E_REQUIRE_PLANNED=1). Identity is
//   project + file + line + column + title as a multiset, not just the
//   count: a swapped/duplicated/lost test with the same total still fails;
// - the report carries top-level errors (Playwright `errors` array:
//   worker teardown / global setup failures outside any single test) —
//   all tests passing does not make a run with teardown errors green;
// - any test failed, timed out, was interrupted, was skipped, never ran,
//   or ended in a status this script cannot account for exactly once
//   (e.g. Playwright "unexpected": a test.fail annotation that passed)
//   (never-run and skipped are not passes; a known-failure registration
//   explains a failure, it never turns this gate green);
// - JUnit/HTML reports are missing when E2E_REQUIRE_REPORTS=1;
// - e2e/known-failures.json is violated: a registered failure that now
//   passes (stale), an expired registration, missing cause/owner/deadline,
//   or a storage-safety spec (vault-*, data-lifecycle) labelled
//   gate=non-blocking.
// Flaky tests (passed on retry) are named but do not fail the gate by
// themselves; retries are currently 0, so any flaky entry is itself news.
//
// Stage B note: this single-report gate stays as-is so the stage A workflow
// keeps working until the owner applies the stage B workflow; the split
// jobs are gated by scripts/ci/e2e-aggregate.mjs, which shares the exact
// accounting via scripts/ci/e2e-report-lib.mjs.
// Usage: node scripts/ci/e2e-summary.mjs [results.json] [planned.json]
// Appends to $GITHUB_STEP_SUMMARY when set.
import { appendFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { analyze, collectTests, renderSummary, reportErrorsOf } from "./e2e-report-lib.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const reportPath = process.argv[2] ?? join(root, "e2e/test-results/results.json");
const plannedPath =
  process.argv[3] ?? process.env.E2E_PLANNED_REPORT ?? join(root, "e2e/planned.json");
const registryPath = join(root, "e2e/known-failures.json");

const fail = (msg) => {
  console.log(`::error title=E2E summary::${msg}`);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## E2E summary\n\n${msg}\n`);
  process.exit(1);
};

if (!existsSync(reportPath))
  fail(`no JSON report at ${reportPath} (job killed before Playwright flushed, or E2E never started)`);
let report;
try {
  report = JSON.parse(readFileSync(reportPath, "utf8"));
} catch (e) {
  fail(`JSON report at ${reportPath} is unparseable: ${e.message}`);
}

const tests = collectTests(report);
if (tests.length === 0) fail(`JSON report at ${reportPath} contains zero tests — treated as no report`);

const { errors: reportErrors, violations: reportErrorViolations } = reportErrorsOf(report);
const preViolations = [...reportErrorViolations];

let planned = null;
let plannedTotal = null;
if (existsSync(plannedPath)) {
  try {
    planned = collectTests(JSON.parse(readFileSync(plannedPath, "utf8")));
    plannedTotal = planned.length;
  } catch (e) {
    preViolations.push(`planned report ${plannedPath} unparseable: ${e.message}`);
  }
} else if (process.env.E2E_REQUIRE_PLANNED === "1") {
  preViolations.push(`planned report missing at ${plannedPath} (E2E_REQUIRE_PLANNED=1)`);
}

if (process.env.E2E_REQUIRE_REPORTS === "1") {
  for (const rel of ["e2e/test-results/junit.xml", "e2e/playwright-report/index.html"]) {
    const p = join(root, rel);
    if (!existsSync(p) || statSync(p).size === 0) preViolations.push(`report missing or empty: ${rel}`);
  }
}

let registry = [];
if (existsSync(registryPath)) {
  try {
    registry = JSON.parse(readFileSync(registryPath, "utf8")).knownFailures ?? [];
    if (!Array.isArray(registry)) throw new Error("knownFailures is not an array");
  } catch (e) {
    preViolations.push(`known-failures registry ${registryPath} unparseable: ${e.message}`);
    registry = [];
  }
}

const analysis = analyze({
  planned,
  tests,
  reportErrors,
  registry,
  today: new Date().toISOString().slice(0, 10),
});
analysis.violations.unshift(...preViolations);

const out = renderSummary({ title: "E2E summary", plannedTotal, tests, reportErrors, registry, analysis });
console.log(out);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, out + "\n");
if (analysis.unregistered.length)
  console.log(
    `::warning title=E2E::${analysis.unregistered.length} unregistered failure(s); register cause/owner/deadline in e2e/known-failures.json or fix`,
  );
process.exit(analysis.gateBad + preViolations.length ? 1 : 0);
