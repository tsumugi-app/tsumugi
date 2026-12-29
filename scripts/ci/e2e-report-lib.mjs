// Shared Playwright JSON report accounting for the E2E gates.
// Used by e2e-summary.mjs (single job, stage A shape; still the gate until
// the stage B workflow is applied) and e2e-aggregate.mjs (stage B: union of
// per-job reports cross-checked against the whole planned list).
// The accounting rules are identical in both: identity is
// project + file + line + column + title as a multiset; failed / timedOut /
// interrupted / skipped / never-run / unaccounted / report-level errors all
// fail the gate; a known-failure registration explains, never greens.

export const collectTests = (rep) => {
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

// Top-level report errors (worker teardown, global setup/teardown, global
// timeout) live outside every test result; without this the gate would
// report an all-pass summary for a run Playwright itself failed.
export const reportErrorsOf = (report) => {
  const errors = [];
  const violations = [];
  if (report.errors !== undefined) {
    if (!Array.isArray(report.errors)) {
      violations.push(
        `report top-level errors is not an array (${typeof report.errors}) — cannot account for run-level errors`,
      );
    } else {
      for (const e of report.errors) {
        const msg = (e?.message ?? e?.stack ?? String(e ?? ""))
          .replace(/\u001b\[[0-9;]*m/g, "")
          .split("\n")[0]
          .slice(0, 300);
        errors.push(msg || "(empty error entry)");
      }
    }
  }
  return { errors, violations };
};

export const identity = (t) => `${t.project}|${t.file}|${t.line}|${t.column ?? ""}|${t.title}`;
export const identityLabel = (t) => `[${t.project}] ${t.file}:${t.line} ${t.title}`;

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

const nameList = (list) =>
  list.slice(0, 50).join("; ") + (list.length > 50 ? `; …and ${list.length - 50} more` : "");

// Multiset identity cross-check: counts alone would miss a lost test masked
// by a duplicated or substituted one (in stage B, also a test executed by
// two jobs or by none).
export const crossCheckViolations = (planned, tests) => {
  const violations = [];
  if (planned.length !== tests.length)
    violations.push(
      `planned ${planned.length} tests but report accounts for ${tests.length} — tests were lost between --list and the run`,
    );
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
  if (missing.length)
    violations.push(`planned tests missing from report (${missing.length} identities): ${nameList(missing)}`);
  if (extra.length)
    violations.push(`report tests not in planned list (${extra.length} identities): ${nameList(extra)}`);
  return violations;
};

const SAFETY = /^(vault-|data-lifecycle)/;

// Full accounting for one set of tests (one job, or the stage B union).
// planned may be null (no planned report; caller decides if that is itself
// a violation). registry is the parsed knownFailures array.
export const analyze = ({ planned, tests, reportErrors, registry, today }) => {
  const violations = [];
  if (planned !== null) violations.push(...crossCheckViolations(planned, tests));
  for (const msg of reportErrors) violations.push(`report-level error (outside any test): ${msg}`);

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
  const gateBad = bad.length + neverRun.length + skipped.length + unaccounted.length + violations.length;
  return { violations, buckets, bad, neverRun, skipped, flaky, unaccounted, unregistered, gateBad };
};

const mins = (ms) => `${(ms / 60000).toFixed(1)}m`;

// Markdown summary shared by both gates. extraLines are inserted after the
// per-project table (stage B puts its per-job table there).
export const renderSummary = ({ title, plannedTotal, tests, reportErrors, registry, analysis, extraLines = [] }) => {
  const { violations, buckets, bad, neverRun, skipped, flaky, unaccounted } = analysis;
  const lines = [];
  lines.push(`## ${title}`);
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
  lines.push(...extraLines);
  if (bad.length) {
    lines.push("", "### Failing tests", "");
    for (const t of bad) {
      const reg = registry.find((e) => t.file.endsWith(e.spec) && t.title.includes(e.titleIncludes));
      lines.push(
        `- [${t.project}] ${t.file}:${t.line} ${t.title} — ${t.resultStatus}, ${mins(t.durationMs)}${reg ? ` (known: ${reg.id}, ${reg.category}, owner ${reg.owner}, expires ${reg.expires}, gate ${reg.gate})` : " (UNREGISTERED)"}${t.job ? ` [job: ${t.job}]` : ""}`,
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
  return lines.join("\n");
};
