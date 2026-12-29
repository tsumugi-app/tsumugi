// Regression tests for scripts/ci/e2e-summary.mjs gate behaviour.
// Run via `npm run test:ci-scripts` (picked up by scripts/ci/run-tests.mjs).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = join(dirname(fileURLToPath(import.meta.url)), "e2e-summary.mjs");

const passingReport = (extra = {}) => ({
  suites: [
    {
      file: "example.spec.ts",
      specs: [
        {
          file: "example.spec.ts",
          line: 1,
          column: 1,
          title: "passes",
          tests: [
            {
              projectName: "chromium",
              status: "expected",
              results: [{ status: "passed", duration: 10, attachments: [] }],
            },
          ],
        },
      ],
    },
  ],
  ...extra,
});

const run = (report) => {
  const dir = mkdtempSync(join(tmpdir(), "e2e-summary-test-"));
  const results = join(dir, "results.json");
  const planned = join(dir, "planned.json");
  writeFileSync(results, JSON.stringify(report));
  writeFileSync(planned, JSON.stringify(passingReport()));
  const env = { ...process.env };
  delete env.GITHUB_STEP_SUMMARY;
  delete env.E2E_REQUIRE_PLANNED;
  delete env.E2E_REQUIRE_REPORTS;
  delete env.E2E_PLANNED_REPORT;
  return spawnSync(process.execPath, [script, results, planned], { encoding: "utf8", env });
};

test("all-pass report with no top-level errors exits 0", () => {
  const r = run(passingReport({ errors: [] }));
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /report-errors 0/);
});

test("all-pass report with a top-level teardown error fails the gate", () => {
  const r = run(passingReport({ errors: [{ message: "worker teardown failed: boom" }] }));
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /report-errors 1/);
  assert.match(r.stdout, /Report-level errors \(1\)/);
  assert.match(r.stdout, /worker teardown failed: boom/);
});

test("non-array top-level errors fails the gate instead of being ignored", () => {
  const r = run(passingReport({ errors: "boom" }));
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /top-level errors is not an array/);
});
