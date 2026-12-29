// Browser E2E against a production build (`next start`), with dummy credentials that exist only in this CI job.
// Run by .github/workflows/e2e.yml; not part of the app (excluded from the app's tsconfig, @playwright/test is installed with --no-save in CI).
//
// Visibility rules (F3 stage A, 2026-12-28):
// - Every spec belongs to exactly one project below, named after what it actually does
//   (real UI operation vs harness-driven processing checks vs heavy real-scale).
//   scripts/ci/check-test-orphans.mjs fails if a spec is unclassified or classified twice.
// - JSON + JUnit + HTML reports and failure trace/screenshot are always produced so a red job
//   can be decomposed into failed / timed-out / interrupted / never-run without re-running.
// - globalTimeout fires BEFORE the GitHub job timeout so Playwright itself writes the report
//   instead of the runner killing the job with no summary.
import { defineConfig } from "@playwright/test";
import path from "node:path";

const APP = path.join(__dirname, "..");   // `next start` runs in the app directory

const PW = process.env.E2E_PW ?? "local-e2e-only-password";

// Spec classification: keep in sync with reality, not with the job name.
// - maintenance-ui: real UI operation of the maintenance panel, no harness injection.
// - harness-contract: no UI clicks; production modules driven through the injected harness
//   against real IndexedDB/OPFS/Web Locks. Processing verification, not a user journey.
// - heavy-real-scale: real-scale data volumes; timeouts here are minutes, not seconds.
// - mixed-ui-harness: harness-seeded state, then real UI operation (and/or harness assertions).
export const SPEC_GROUPS: Record<string, string[]> = {
  "maintenance-ui": ["maintenance-step6.spec.ts"],
  "harness-contract": [
    "vault-consistency.spec.ts",
    "vault-session.spec.ts",
    "vault-write-safety.spec.ts",
  ],
  "heavy-real-scale": ["vault-real-scale.spec.ts"],
  "mixed-ui-harness": [
    "calendar-delete.spec.ts",
    "data-lifecycle.spec.ts",
    "design-theme-wa.spec.ts",
    "empty-ai-reply.spec.ts",
    "entry-merge.spec.ts",
    "history-memory-reflection.spec.ts",
    "home-rule-buttons.spec.ts",
    "navigation.spec.ts",
    "note-integration.spec.ts",
    "note-panel.spec.ts",
    "profile-panel.spec.ts",
    "realtime-diary.spec.ts",
    "schedule.spec.ts",
    "startup-capture.spec.ts",
    "ui-scroll.spec.ts",
    "vault-auto-repair.spec.ts",
    "vault-backup.spec.ts",
    "vault-conflict-resolution.spec.ts",
    "vault-consistency-app.spec.ts",
    "vault-deletion.spec.ts",
    "vault-management-panel.spec.ts",
    "vault-restore-into-empty.spec.ts",
  ],
};

export default defineConfig({
  testDir: ".",
  testMatch: /.*\.spec\.ts/,
  timeout: 60_000,
  // CI job timeout is 40 min for the WHOLE job (setup + tests + summary +
  // artifact upload). The workflow computes E2E_GLOBAL_TIMEOUT_MS from the
  // job start time minus a summary/artifact reserve, so a slow setup phase
  // shrinks the test phase instead of pushing the summary past the job limit.
  // Fallback (CI without the workflow computation): 30 min.
  globalTimeout: process.env.E2E_GLOBAL_TIMEOUT_MS
    ? Number(process.env.E2E_GLOBAL_TIMEOUT_MS)
    : process.env.CI
      ? 30 * 60_000
      : 0,
  forbidOnly: !!process.env.CI,
  // Retries stay 0 until the suite is split (stage B): with the current timeout
  // budget a retry of every failure cannot fit the job window, and a half-retried
  // run is harder to read than an honest single pass. Flake vs real failure is
  // distinguished from the JSON report across runs until then.
  retries: 0,
  // Stage B: each split job sets E2E_WORKERS from scripts/ci/e2e-jobs.json.
  // Default stays 2 (stage A value); heavy-real-scale runs 1 so real-scale
  // volumes do not contend with themselves. Workers are never raised to
  // buy speed: stage A timeouts worsened under load.
  workers: process.env.E2E_WORKERS ? Number(process.env.E2E_WORKERS) : 2,
  outputDir: "test-results",
  reporter: [
    ["list"],
    ["github"],
    ["json", { outputFile: "test-results/results.json" }],
    ["junit", { outputFile: "test-results/junit.xml" }],
    ["html", { outputFolder: "playwright-report", open: "never" }],
  ],
  use: {
    browserName: "chromium",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "off",
  },
  projects: Object.entries(SPEC_GROUPS).map(([name, files]) => ({
    name,
    testMatch: files.map((f) => new RegExp(`(^|/)${f.replace(/\./g, "\\.")}$`)),
  })),
  webServer: [
    // maintenance ENABLED (dummy, job-local credentials)
    { command: "npx next start -p 3100", port: 3100, reuseExistingServer: false, timeout: 120_000, cwd: APP,
      env: { MAINTENANCE_ENABLED: "1", MAINTENANCE_BASIC_USER: "e2e-user", MAINTENANCE_BASIC_PASSWORD: PW } },
    // maintenance DISABLED (no variables): the area must be a 404
    { command: "npx next start -p 3101", port: 3101, reuseExistingServer: false, timeout: 120_000, cwd: APP,
      env: { MAINTENANCE_ENABLED: "", MAINTENANCE_BASIC_USER: "", MAINTENANCE_BASIC_PASSWORD: "" } },
  ],
});
