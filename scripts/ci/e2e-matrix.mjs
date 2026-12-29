// Emits the stage B E2E job matrix from scripts/ci/e2e-jobs.json so the
// workflow matrix and the aggregate gate can never drift apart: both read
// the same file. Usage in the prepare job:
//   echo "matrix=$(node scripts/ci/e2e-matrix.mjs)" >> "$GITHUB_OUTPUT"
// Spec lists are space-joined file names for the Playwright CLI; every spec
// belongs to exactly one SPEC_GROUPS project, so naming the files selects
// exactly that job's tests in exactly their own projects.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const jobsPath = process.env.E2E_JOBS_FILE ?? join(here, "e2e-jobs.json");
const { jobs } = JSON.parse(readFileSync(jobsPath, "utf8"));
if (!Array.isArray(jobs) || jobs.length === 0) {
  console.error(`::error title=E2E matrix::${jobsPath} has no jobs`);
  process.exit(1);
}
const ids = new Set();
for (const job of jobs) {
  if (!job.id || ids.has(job.id) || !Array.isArray(job.specs) || job.specs.length === 0) {
    console.error(`::error title=E2E matrix::invalid or duplicate job entry: ${JSON.stringify(job)}`);
    process.exit(1);
  }
  ids.add(job.id);
  for (const s of job.specs) {
    if (!/^[\w.-]+\.spec\.ts$/.test(s)) {
      console.error(`::error title=E2E matrix::job ${job.id} names a non-spec file: ${s}`);
      process.exit(1);
    }
  }
}
console.log(
  JSON.stringify(
    jobs.map((job) => ({
      id: job.id,
      label: job.label ?? job.id,
      workers: job.workers ?? 2,
      timeoutMinutes: job.timeoutMinutes ?? 30,
      // Precomputed here: GitHub expressions have no arithmetic operators,
      // so the workflow cannot write timeoutMinutes - 6 (that made the
      // whole workflow fail at startup with no jobs created).
      stepTimeoutMinutes: (job.timeoutMinutes ?? 30) - 6,
      specs: job.specs.join(" "),
    })),
  ),
);
