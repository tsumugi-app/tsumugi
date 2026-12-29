// Detects tests that exist but never run:
// 1. Unit: every src/**/*.test.ts(x) must be named by exactly one `test:*`
//    script in package.json (scripts/ci/run-tests.mjs runs exactly those),
//    or listed in EXCLUDED below with a reason. Matching is by the compiled
//    path (.test-out/<path under src>.test.js), not by basename, so a
//    same-named file elsewhere cannot mask an orphan; wiring the same test
//    file into two suites is also an error (one test, one owner suite —
//    duplicate execution hides which suite is responsible for it). A test
//    file in a tsconfig but in no script compiles and silently never
//    executes — that is the orphan this catches.
// 2. E2E: every e2e/*.spec.ts must be classified in exactly one SPEC_GROUPS
//    project in e2e/playwright.config.ts, and every classified file must exist.
// 3. Suites: every `test:*` script is run by CI except run-tests.mjs's SKIP set;
//    print that set so the exclusion is visible in the log, not buried.
// 4. Exclusions inside specs: test.only fails here; test.skip/fixme/fail
//    annotations are printed (the summary gate fails on actually-skipped
//    tests). Per-project setTimeout budget is printed against the job window
//    so timeout growth is visible before it eats the summary reserve.
// CI wiring: scripts/ci/run-tests.mjs runs this first (the ci.yml `test`
// job therefore always executes it on a PR, with no workflow change), and
// the proposed e2e workflow (docs/e2e-workflow-proposed.yml) runs it again
// in the e2e job so that job independently refuses unclassified specs.
// Usage: node scripts/ci/check-test-orphans.mjs   (exit 1 on any orphan)
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

// Explicit, reasoned exclusions only. Adding a line here is a decision, not a default.
const EXCLUDED = new Map([
  // ["src/lib/example.test.ts", "reason + issue + expiry"],
]);

const walk = (dir, pred, out = []) => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, pred, out);
    else if (pred(name)) out.push(relative(root, p));
  }
  return out;
};

const problems = [];

// 1. Unit orphans.
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const scripts = Object.entries(pkg.scripts ?? {}).filter(([k]) => k.startsWith("test:"));
// compiled test path -> suites that run it (rootDir is src/, outDir .test-out/)
const wiredBy = new Map();
for (const [name, cmd] of scripts) {
  for (const js of cmd.match(/\.test-out\/[^\s]+\.js/g) ?? []) {
    const owners = wiredBy.get(js) ?? [];
    if (!owners.includes(name)) owners.push(name);
    wiredBy.set(js, owners);
  }
}
const unitTests = walk(join(root, "src"), (n) => /\.test\.tsx?$/.test(n)).sort();
for (const f of unitTests) {
  const js = `.test-out/${f.replace(/^src\//, "").replace(/\.tsx?$/, ".js")}`;
  const owners = wiredBy.get(js) ?? [];
  if (owners.length === 0 && !EXCLUDED.has(f)) {
    problems.push(`unit orphan (no test:* script runs it): ${f} (expected ${js} in a test:* script)`);
  }
  if (owners.length > 1) {
    problems.push(`unit test wired into ${owners.length} suites (${owners.join(", ")}): ${f} — keep exactly one owner suite`);
  }
}

// 2. E2E classification. Parse the config text (importing it needs @playwright/test).
const config = readFileSync(join(root, "e2e/playwright.config.ts"), "utf8");
const groupsBlock = config.match(/SPEC_GROUPS[^=]*=\s*\{([\s\S]*?)\n\};/)?.[1] ?? "";
const classified = [...groupsBlock.matchAll(/"([\w.-]+\.spec\.ts)"/g)].map((m) => m[1]);
const specs = readdirSync(join(root, "e2e")).filter((n) => n.endsWith(".spec.ts")).sort();
for (const s of specs) {
  const n = classified.filter((c) => c === s).length;
  if (n === 0) problems.push(`e2e spec unclassified (add to SPEC_GROUPS): e2e/${s}`);
  if (n > 1) problems.push(`e2e spec classified ${n} times: e2e/${s}`);
}
for (const c of classified) {
  if (!specs.includes(c)) problems.push(`SPEC_GROUPS names a missing spec: e2e/${c}`);
}

// 2b. Stage B job assignment: every spec in exactly one job of
// scripts/ci/e2e-jobs.json, every assigned spec exists, job ids unique.
// A spec in no job would silently never run after the split; a spec in two
// jobs would run twice and the aggregate identity check would (correctly)
// fail every run. Catch both here, before CI.
try {
  const { jobs } = JSON.parse(readFileSync(join(root, "scripts/ci/e2e-jobs.json"), "utf8"));
  if (!Array.isArray(jobs) || jobs.length === 0) throw new Error("jobs is not a non-empty array");
  const jobIds = new Set();
  const assigned = [];
  for (const job of jobs) {
    if (!job.id || jobIds.has(job.id)) problems.push(`e2e-jobs.json: duplicate or missing job id: ${job.id ?? "?"}`);
    jobIds.add(job.id);
    if (!Array.isArray(job.specs) || job.specs.length === 0)
      problems.push(`e2e-jobs.json: job ${job.id} has no specs`);
    if (!(job.workers >= 1) || !(job.timeoutMinutes >= 10))
      problems.push(`e2e-jobs.json: job ${job.id} has implausible workers/timeoutMinutes`);
    for (const s of job.specs ?? []) assigned.push(s);
  }
  for (const s of specs) {
    const n = assigned.filter((a) => a === s).length;
    if (n === 0) problems.push(`e2e spec assigned to no stage B job (add to scripts/ci/e2e-jobs.json): e2e/${s}`);
    if (n > 1) problems.push(`e2e spec assigned to ${n} stage B jobs: e2e/${s}`);
  }
  for (const a of assigned) {
    if (!specs.includes(a)) problems.push(`e2e-jobs.json names a missing spec: e2e/${a}`);
  }
  console.log(`e2e stage B jobs: ${jobs.map((j) => `${j.id} (${j.specs.length} specs, workers ${j.workers}, ${j.timeoutMinutes}m)`).join(", ")}`);
} catch (e) {
  problems.push(`scripts/ci/e2e-jobs.json unusable: ${e.message}`);
}

// 3. Visible suite exclusions.
const runTests = readFileSync(join(root, "scripts/ci/run-tests.mjs"), "utf8");
const skip = runTests.match(/const SKIP = new Set\(\[([^\]]*)\]\)/)?.[1] ?? "";
// 4. In-spec exclusions + timeout budget visibility.
let timeoutBudgetMs = 0;
for (const spec of specs) {
  const text = readFileSync(join(root, "e2e", spec), "utf8");
  for (const kind of ["only", "skip", "fixme", "fail"]) {
    const n = [...text.matchAll(new RegExp(`\\btest\\.${kind}\\b|\\btest\\.describe\\.${kind}\\b`, "g"))].length;
    if (n && kind === "only") problems.push(`e2e/${spec}: test.only x${n} would silently exclude the rest of the suite`);
    else if (n) console.log(`e2e/${spec}: test.${kind} annotations x${n} (excluded tests are named by e2e-summary; skipped = gate failure)`);
  }
  for (const m of text.matchAll(/setTimeout\(\s*([0-9_]+)/g)) timeoutBudgetMs += Number(m[1].replace(/_/g, ""));
}
console.log(`e2e setTimeout budget sum (serial worst case, explicit timeouts only): ${(timeoutBudgetMs / 60000).toFixed(0)}m across ${specs.length} specs; job window is 40m total — globalTimeout + summary reserve bound the run, this number shows the pressure`);
const skipNames = [...skip.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
for (const name of skipNames)
  if (!scripts.some(([k]) => k === name)) problems.push(`run-tests.mjs SKIP names a missing suite: ${name} (stale exclusion)`);
console.log(`unit test files: ${unitTests.length}, test:* suites: ${scripts.length}, e2e specs: ${specs.length}`);
console.log(`run-tests.mjs SKIP (suites CI does not run): ${skip.trim() || "(none)"}`);
if (EXCLUDED.size) console.log(`orphan-check exclusions: ${[...EXCLUDED].map(([f, r]) => `${f} (${r})`).join("; ")}`);

if (problems.length) {
  for (const p of problems) console.log(`::error title=test orphans::${p}`);
  process.exit(1);
}
console.log("no test orphans");
