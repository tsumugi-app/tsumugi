// Regression tests for scripts/ci/e2e-aggregate.mjs (stage B gate).
// Run via `npm run test:ci-scripts` (picked up by scripts/ci/run-tests.mjs).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = join(dirname(fileURLToPath(import.meta.url)), "e2e-aggregate.mjs");

const spec = (file, line, title, status = "expected", resultStatus = "passed") => ({
  file,
  line,
  column: 1,
  title,
  tests: [
    {
      projectName: "mixed-ui-harness",
      status,
      results: resultStatus === "never-run" ? [] : [{ status: resultStatus, duration: 10, attachments: [] }],
    },
  ],
});
const report = (specs, extra = {}) => ({ suites: [{ file: specs[0]?.file, specs }], errors: [], ...extra });

const A = spec("a.spec.ts", 1, "alpha");
const B = spec("b.spec.ts", 1, "beta");

// Builds an artifacts dir: planned (A+B), job one (A), job two (B).
const build = (mutate = () => {}) => {
  const dir = mkdtempSync(join(tmpdir(), "e2e-aggregate-test-"));
  const jobsFile = join(dir, "jobs.json");
  writeFileSync(
    jobsFile,
    JSON.stringify({
      jobs: [
        { id: "one", specs: ["a.spec.ts"], workers: 2, timeoutMinutes: 30 },
        { id: "two", specs: ["b.spec.ts"], workers: 2, timeoutMinutes: 30 },
      ],
    }),
  );
  const registry = join(dir, "known.json");
  writeFileSync(registry, JSON.stringify({ knownFailures: [] }));
  const artifacts = join(dir, "artifacts");
  const put = (rel, content) => {
    const p = join(artifacts, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content);
  };
  put("e2e-planned-1-1/planned.json", JSON.stringify(report([A, B])));
  for (const [job, s] of [
    ["one", A],
    ["two", B],
  ]) {
    put(`e2e-job-${job}-1-1/test-results/results.json`, JSON.stringify(report([s])));
    put(`e2e-job-${job}-1-1/test-results/junit.xml`, "<testsuites/>");
    put(`e2e-job-${job}-1-1/playwright-report/index.html`, "<html/>");
  }
  mutate({ artifacts, put });
  const env = { ...process.env, E2E_JOBS_FILE: jobsFile, E2E_KNOWN_FAILURES: registry };
  delete env.GITHUB_STEP_SUMMARY;
  return spawnSync(process.execPath, [script, artifacts], { encoding: "utf8", env });
};

test("complete split run, union equals planned, exits 0", () => {
  const r = build();
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /planned 2 \| total 2 \| passed 2/);
  assert.match(r.stdout, /\| one \| 1 \| 1 \|/);
});

test("missing job artifact fails instead of passing on partial evidence", () => {
  const r = build(({ artifacts }) => {
    spawnSync("rm", ["-rf", join(artifacts, "e2e-job-two-1-1")]);
  });
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /job two: expected exactly 1/);
  assert.match(r.stdout, /planned tests missing from report/);
});

test("same test executed by two jobs fails the identity check", () => {
  const r = build(({ put }) => {
    put("e2e-job-two-1-1/test-results/results.json", JSON.stringify(report([A])));
  });
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /report tests not in planned list/);
});

test("never-run and report-level errors in one job fail the aggregate", () => {
  const r = build(({ put }) => {
    put(
      "e2e-job-two-1-1/test-results/results.json",
      JSON.stringify(report([spec("b.spec.ts", 1, "beta", "expected", "never-run")], { errors: [{ message: "global timeout" }] })),
    );
  });
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /never-run 1/);
  assert.match(r.stdout, /\[job two\] global timeout/);
});

test("missing junit/html in a job fails the aggregate", () => {
  const r = build(({ artifacts }) => {
    spawnSync("rm", ["-rf", join(artifacts, "e2e-job-one-1-1/playwright-report")]);
  });
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /job one: report missing or empty: playwright-report\/index\.html/);
});
