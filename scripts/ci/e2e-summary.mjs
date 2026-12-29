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
// Usage: node scripts/ci/e2e-summary.mjs [results.json] [planned.json]
// Appends to $GITHUB_STEP_SUMMARY when set.
import { appendFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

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

const collect = (rep) => {
  const tests = [];
  const walk = (suite, file) => {
    const f = suite.file ?? file;
    for (const spec of suite.specs ?? []) {
      for (const t of spec.tests ?? []) {
        const results = t.results ?? [];
        const last = results[results.length - 1];
        tests.push({
          file: spec.file ?? f,
          line: spec.line,
          column: spec.column,
          title: spec.title,
          project: t.projectName ?? "?",
          status: results.length === 0 ? "never-run" : t.status,
          resultStatus: last?.status ?? "never-run",
          durationMs: results.reduce((a, r) => a + (r.duration ?? 0), 0),
          error: (last?.error?.message ?? "").replace(/\u001b\[[0-9;]*m/g, "").split("\n")[0].slice(0, 300),
          attachments: (last?.attachments ?? []).map((a) => a.name),
        });
      }
    }
    for (const s of suite.suites ?? []) walk(s, f);
  };
  for (const s of rep.suites ?? []) walk(s, undefined);
  return tests;
};

const tests = collect(report);
if (tests.length === 0) fail(`JSON report at ${reportPath} contains zero tests — treated as no report`);

const violations = [];

// Top-level report errors (worker teardown, global setup/teardown) live
// outside every test result; without this the gate would report an
// all-pass summary for a run Playwright itself failed.
const reportErrors = [];
if (report.errors !== undefined) {
  if (!Array.isArray(report.errors)) {
    violations.push(`report top-level errors is not an array (${typeof report.errors}) — cannot account for run-level errors`);
  } else {
    for (const e of report.errors) {
      const msg = (e?.message ?? e?.stack ?? String(e ?? ""))
        .replace(/\u001b\[[0-9;]*m/g, "")
        .split("\n")[0]
        .slice(0, 300);
      reportErrors.push(msg || "(empty error entry)");
    }
  }
}
for (const msg of reportErrors) violations.push(`report-level error (outside any test): ${msg}`);

const identity = (t) => `${t.project}|${t.file}|${t.line}|${t.column ?? ""}|${t.title}`;
const identityLabel = (t) => `[${t.project}] ${t.file}:${t.line} ${t.title}`;
let plannedTotal = null;
if (existsSync(plannedPath)) {
  let planned = null;
  try {
    planned = collect(JSON.parse(readFileSync(plannedPath, "utf8")));
    plannedTotal = planned.length;
  } catch (e) {
    violations.push(`planned report ${plannedPath} unparseable: ${e.message}`);
  }
  if (planned !== null) {
    if (plannedTotal !== tests.length)
      violations.push(
        `planned ${plannedTotal} tests but report accounts for ${tests.length} — tests were lost between --list and the run`,
      );
    // Multiset identity check: counts alone would miss a lost test masked
    // by a duplicated or substituted one.
    const tally = (list) => {
      const m = new Map();
      for (const t of list) {
        const k = identity(t);
        const e = m.get(k) ?? { n: 0, label: identityLabel(t) };
        e.n += 1;
        m.set(k, e);
      }
      return m;
    };
    const plannedById = tally(planned);
    const executedById = tally(tests);
    const missing = [];
    const extra = [];
    for (const [k, e] of plannedById) {
      const got = executedById.get(k)?.n ?? 0;
      if (got < e.n) missing.push(`${e.label} (planned x${e.n}, in report x${got})`);
    }
    for (const [k, e] of executedById) {
      const want = plannedById.get(k)?.n ?? 0;
      if (e.n > want) extra.push(`${e.label} (planned x${want}, in report x${e.n})`);
    }
    const nameList = (list) =>
      list.slice(0, 50).join("; ") + (list.length > 50 ? `; …and ${list.length - 50} more` : "");
    if (missing.length)
      violations.push(`planned tests missing from report (${missing.length} identities): ${nameList(missing)}`);
    if (extra.length)
      violations.push(`report tests not in planned list (${extra.length} identities): ${nameList(extra)}`);
  }
} else if (process.env.E2E_REQUIRE_PLANNED === "1") {
  violations.push(`planned report missing at ${plannedPath} (E2E_REQUIRE_PLANNED=1)`);
}

if (process.env.E2E_REQUIRE_REPORTS === "1") {
  for (const rel of ["e2e/test-results/junit.xml", "e2e/playwright-report/index.html"]) {
    const p = join(root, rel);
    if (!existsSync(p) || statSync(p).size === 0) violations.push(`report missing or empty: ${rel}`);
  }
}

const count = (pred) => tests.filter(pred).length;
const buckets = {
  passed: count((t) => t.status === "expected" && t.resultStatus === "passed"),
  flaky: count((t) => t.status === "flaky"),
  failed: count((t) => t.resultStatus === "failed"),
  timedOut: count((t) => t.resultStatus === "timedOut"),
  interrupted: count((t) => t.resultStatus === "interrupted"),
  skipped: count((t) => t.status === "skipped" || t.resultStatus === "skipped"),
  neverRun: count((t) => t.status === "never-run"),
};
const bad = tests.filter((t) => ["failed", "timedOut", "interrupted"].includes(t.resultStatus));
const neverRun = tests.filter((t) => t.status === "never-run");
const skipped = tests.filter((t) => t.status === "skipped" || t.resultStatus === "skipped");
const flaky = tests.filter((t) => t.status === "flaky");
// Every test must land in exactly one accounted bucket. Anything else —
// Playwright "unexpected" (e.g. a test.fail annotation that passed), an
// unknown status, a double-counted combination — is named and fails the
// gate instead of silently rounding to green.
const accounted = (t) =>
  (t.status === "expected" && t.resultStatus === "passed") ||
  t.status === "flaky" ||
  ["failed", "timedOut", "interrupted"].includes(t.resultStatus) ||
  t.status === "skipped" ||
  t.resultStatus === "skipped" ||
  t.status === "never-run";
const unaccounted = tests.filter((t) => !accounted(t));
for (const t of unaccounted)
  violations.push(
    `unaccounted test status: ${identityLabel(t)} status=${t.status} result=${t.resultStatus} — not a pass`,
  );

let registry = [];
if (existsSync(registryPath)) {
  try {
    registry = JSON.parse(readFileSync(registryPath, "utf8")).knownFailures ?? [];
    if (!Array.isArray(registry)) throw new Error("knownFailures is not an array");
  } catch (e) {
    violations.push(`known-failures registry ${registryPath} unparseable: ${e.message}`);
    registry = [];
  }
}
const SAFETY = /^(vault-|data-lifecycle)/;
const today = new Date().toISOString().slice(0, 10);
const matched = new Set();
for (const entry of registry) {
  for (const field of ["id", "spec", "titleIncludes", "category", "issue", "owner", "expires", "gate", "reason"]) {
    if (!entry[field]) violations.push(`known-failures ${entry.id ?? "?"}: missing ${field}`);
  }
  if (entry.expires && entry.expires < today)
    violations.push(`known-failures ${entry.id}: expired ${entry.expires} (owner ${entry.owner})`);
  if (SAFETY.test(entry.spec ?? "") && entry.gate !== "blocking")
    violations.push(`known-failures ${entry.id}: storage-safety spec ${entry.spec} must stay gate=blocking`);
  const hit = bad.find((t) => t.file.endsWith(entry.spec) && t.title.includes(entry.titleIncludes));
  if (hit) matched.add(hit);
  else
    violations.push(
      `known-failures ${entry.id}: registered failure did not fail this run (${entry.spec} / ${entry.titleIncludes}) — remove or update the registration`,
    );
}
const unregistered = bad.filter((t) => !matched.has(t));

const mins = (ms) => `${(ms / 60000).toFixed(1)}m`;
const lines = [];
lines.push(`## E2E summary`);
lines.push("");
lines.push(
  `planned ${plannedTotal ?? "(no planned report)"} | total ${tests.length} | passed ${buckets.passed} | flaky ${buckets.flaky} | failed ${buckets.failed} | timedOut ${buckets.timedOut} | interrupted ${buckets.interrupted} | skipped ${buckets.skipped} | never-run ${buckets.neverRun} | unaccounted ${unaccounted.length} | report-errors ${reportErrors.length}`,
);
lines.push("");
lines.push("| project | total | passed | flaky | failed | timedOut | interrupted | skipped | never-run |");
lines.push("|---|---|---|---|---|---|---|---|---|");
for (const p of [...new Set(tests.map((t) => t.project))].sort()) {
  const ts = tests.filter((t) => t.project === p);
  const c = (s) => ts.filter((t) => t.resultStatus === s).length;
  lines.push(
    `| ${p} | ${ts.length} | ${ts.filter((t) => t.status === "expected" && t.resultStatus === "passed").length} | ${ts.filter((t) => t.status === "flaky").length} | ${c("failed")} | ${c("timedOut")} | ${c("interrupted")} | ${ts.filter((t) => t.status === "skipped" || t.resultStatus === "skipped").length} | ${ts.filter((t) => t.status === "never-run").length} |`,
  );
}
if (bad.length) {
  lines.push("", "### Failing tests", "");
  for (const t of bad) {
    const reg = registry.find((e) => t.file.endsWith(e.spec) && t.title.includes(e.titleIncludes));
    lines.push(
      `- [${t.project}] ${t.file}:${t.line} ${t.title} — ${t.resultStatus}, ${mins(t.durationMs)}${reg ? ` (known: ${reg.id}, ${reg.category}, owner ${reg.owner}, expires ${reg.expires}, gate ${reg.gate})` : " (UNREGISTERED)"}`,
    );
    if (t.error) lines.push(`  - ${t.error}`);
    if (t.attachments.length) lines.push(`  - attachments: ${t.attachments.join(", ")}`);
  }
}
if (reportErrors.length) {
  lines.push("", `### Report-level errors (${reportErrors.length}) — outside any test, not a pass`, "");
  for (const msg of reportErrors) lines.push(`- ${msg}`);
}
if (flaky.length) {
  lines.push("", `### Flaky (passed on retry) (${flaky.length})`, "");
  for (const t of flaky) lines.push(`- [${t.project}] ${t.file}:${t.line} ${t.title}`);
}
if (skipped.length) {
  lines.push("", `### Skipped (${skipped.length}) — excluded from execution, not a pass`, "");
  for (const t of skipped) lines.push(`- [${t.project}] ${t.file}:${t.line} ${t.title}`);
}
if (neverRun.length) {
  lines.push("", `### Never ran (${neverRun.length}) — global timeout or cancellation, not a pass`, "");
  const bySpec = {};
  for (const t of neverRun) bySpec[t.file] = (bySpec[t.file] ?? 0) + 1;
  for (const [f, n] of Object.entries(bySpec).sort()) lines.push(`- ${f}: ${n}`);
}
if (violations.length) {
  lines.push("", "### Violations", "");
  for (const v of violations) lines.push(`- ${v}`);
}
const out = lines.join("\n");
console.log(out);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, out + "\n");
if (unregistered.length)
  console.log(
    `::warning title=E2E::${unregistered.length} unregistered failure(s); register cause/owner/deadline in e2e/known-failures.json or fix`,
  );
const gateBad = bad.length + neverRun.length + skipped.length + unaccounted.length + violations.length;
process.exit(gateBad ? 1 : 0);
