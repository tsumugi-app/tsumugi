// F3 stage B aggregate gate: the `maintenance-panel` check.
//
// The E2E suite runs as parallel jobs (scripts/ci/e2e-jobs.json); this
// script runs in the aggregate job with if: always(), so it executes even
// when a split job failed, was cancelled, or never uploaded its report.
// It never reports success on partial evidence:
// - every job in e2e-jobs.json must have an artifact with a parseable,
//   non-empty results.json plus junit.xml and the HTML report;
// - the union of executed test identities (project + file + line + column
//   + title, as a multiset) must equal the whole planned list exactly —
//   a test run by two jobs, by no job, or substituted fails here;
// - failed / timedOut / interrupted / skipped / never-run / unaccounted /
//   report-level errors fail, with the same accounting as the stage A
//   single-job gate (scripts/ci/e2e-report-lib.mjs);
// - known-failure registrations explain, never green.
// Usage: node scripts/ci/e2e-aggregate.mjs <artifacts-dir>
//   artifacts-dir contains one subdirectory per downloaded artifact:
//   e2e-planned-<run>-<attempt>/planned.json and
//   e2e-job-<job-id>-<run>-<attempt>/test-results/results.json etc.
// Appends to $GITHUB_STEP_SUMMARY when set.
import { appendFileSync, existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { analyze, collectTests, renderSummary, reportErrorsOf } from "./e2e-report-lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const artifactsDir = process.argv[2];
const jobsPath = process.env.E2E_JOBS_FILE ?? join(here, "e2e-jobs.json");
const registryPath = process.env.E2E_KNOWN_FAILURES ?? join(root, "e2e/known-failures.json");

const emit = (out) => {
  console.log(out);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, out + "\n");
};
const fail = (msg) => {
  console.log(`::error title=E2E aggregate::${msg}`);
  emit(`## E2E aggregate (maintenance-panel)\n\n${msg}\n`);
  process.exit(1);
};

if (!artifactsDir || !existsSync(artifactsDir))
  fail(`artifacts directory missing: ${artifactsDir ?? "(no argument)"} — no job evidence to aggregate`);

let jobs;
try {
  jobs = JSON.parse(readFileSync(jobsPath, "utf8")).jobs;
  if (!Array.isArray(jobs) || jobs.length === 0) throw new Error("jobs is not a non-empty array");
} catch (e) {
  fail(`job definitions ${jobsPath} unusable: ${e.message}`);
}

const subdirs = readdirSync(artifactsDir).filter((n) => statSync(join(artifactsDir, n)).isDirectory());
const violations = [];

// Planned list (whole suite, produced by the prepare job before any split
// job ran). Without it there is nothing to cross-check against: fail.
let planned = null;
let plannedTotal = null;
const plannedDirs = subdirs.filter((n) => n.startsWith("e2e-planned-"));
if (plannedDirs.length !== 1) {
  violations.push(`expected exactly 1 e2e-planned-* artifact, found ${plannedDirs.length} (${plannedDirs.join(", ") || "none"})`);
} else {
  const p = join(artifactsDir, plannedDirs[0], "planned.json");
  if (!existsSync(p)) violations.push(`planned artifact has no planned.json at ${p}`);
  else {
    try {
      planned = collectTests(JSON.parse(readFileSync(p, "utf8")));
      plannedTotal = planned.length;
      if (plannedTotal === 0) violations.push("planned list contains zero tests — treated as no planned list");
    } catch (e) {
      violations.push(`planned report ${p} unparseable: ${e.message}`);
    }
  }
}

// Per-job reports.
const tests = [];
const reportErrors = [];
const jobRows = [];
const seenJobDirs = new Set();
for (const job of jobs) {
  const prefix = `e2e-job-${job.id}-`;
  const dirs = subdirs.filter((n) => n.startsWith(prefix));
  if (dirs.length !== 1) {
    violations.push(
      `job ${job.id}: expected exactly 1 ${prefix}* artifact, found ${dirs.length} (${dirs.join(", ") || "none"}) — job failed, was cancelled, or never uploaded; not a pass`,
    );
    jobRows.push({ id: job.id, total: 0, passed: 0, bad: 0, skipped: 0, neverRun: 0, note: "NO REPORT" });
    continue;
  }
  seenJobDirs.add(dirs[0]);
  const dir = join(artifactsDir, dirs[0]);
  for (const rel of ["test-results/junit.xml", "playwright-report/index.html"]) {
    const p = join(dir, rel);
    if (!existsSync(p) || statSync(p).size === 0)
      violations.push(`job ${job.id}: report missing or empty: ${rel}`);
  }
  const resultsPath = join(dir, "test-results/results.json");
  if (!existsSync(resultsPath)) {
    violations.push(`job ${job.id}: no results.json (job killed before Playwright flushed, or E2E never started)`);
    jobRows.push({ id: job.id, total: 0, passed: 0, bad: 0, skipped: 0, neverRun: 0, note: "NO REPORT" });
    continue;
  }
  let report;
  try {
    report = JSON.parse(readFileSync(resultsPath, "utf8"));
  } catch (e) {
    violations.push(`job ${job.id}: results.json unparseable: ${e.message}`);
    jobRows.push({ id: job.id, total: 0, passed: 0, bad: 0, skipped: 0, neverRun: 0, note: "UNPARSEABLE" });
    continue;
  }
  const jobTests = collectTests(report);
  if (jobTests.length === 0) violations.push(`job ${job.id}: results.json contains zero tests — treated as no report`);
  for (const t of jobTests) t.job = job.id;
  tests.push(...jobTests);
  const { errors, violations: errViolations } = reportErrorsOf(report);
  for (const msg of errors) reportErrors.push(`[job ${job.id}] ${msg}`);
  violations.push(...errViolations.map((v) => `job ${job.id}: ${v}`));
  jobRows.push({
    id: job.id,
    total: jobTests.length,
    passed: jobTests.filter((t) => t.status === "expected" && t.resultStatus === "passed").length,
    bad: jobTests.filter((t) => ["failed", "timedOut", "interrupted"].includes(t.resultStatus)).length,
    skipped: jobTests.filter((t) => t.status === "skipped" || t.resultStatus === "skipped").length,
    neverRun: jobTests.filter((t) => t.status === "never-run").length,
    note: "",
  });
}
// Artifacts that match no defined job are evidence of drift between the
// workflow matrix and e2e-jobs.json; name them instead of ignoring them.
for (const n of subdirs) {
  if (n.startsWith("e2e-job-") && !seenJobDirs.has(n))
    violations.push(`unexpected job artifact ${n} matches no job in e2e-jobs.json (or duplicates one)`);
}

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

const analysis = analyze({
  planned,
  tests,
  reportErrors,
  registry,
  today: new Date().toISOString().slice(0, 10),
});
analysis.violations.unshift(...violations);

const extraLines = [
  "",
  "| job | total | passed | failed/timedOut/interrupted | skipped | never-run | note |",
  "|---|---|---|---|---|---|---|",
  ...jobRows.map(
    (r) => `| ${r.id} | ${r.total} | ${r.passed} | ${r.bad} | ${r.skipped} | ${r.neverRun} | ${r.note} |`,
  ),
];
const out = renderSummary({
  title: "E2E aggregate (maintenance-panel)",
  plannedTotal,
  tests,
  reportErrors,
  registry,
  analysis,
  extraLines,
});
emit(out);
if (analysis.unregistered.length)
  console.log(
    `::warning title=E2E::${analysis.unregistered.length} unregistered failure(s); register cause/owner/deadline in e2e/known-failures.json or fix`,
  );
process.exit(analysis.gateBad + violations.length ? 1 : 0);
