/**
 * 保存先の整合性確認（vaultConsistency.ts）と、その通常ユーザー向け表示（vaultRecoveryUserView.ts）の回帰テスト。
 * 架空のデータだけを使う（実Vault・実IndexedDBは使わない。実ブラウザでの確認はe2e/vault-consistency.spec.ts）。
 * 実行方法：`npm run test:vault-consistency`。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  classifyConsistency, heldReasonDisplay, hasPendingSaves, heldReasonKind, runConsistencyCheck, saveProgressFingerprint, STALLED_SAVE_ATTEMPTS, ConsistencyCheckCancelledError,
  applyRetryableEscalation, RETRYABLE_ESCALATION_LIMIT, type ConsistencyReport, type RetryableCounts,
  type ConsistencyPlanLike, type SaveProgress, type SaveProgressEntry,
} from "./vaultConsistency";
import { attentionDetailExplanation, attentionDetailRefsOf, attentionSections, conflictRefsOf, deriveRecoveryUserView, recoveryAllowsLatest, RECOVERY_ATTENTION_TEXT, RECOVERY_REPAIR_BUTTON } from "./vaultRecoveryUserView";
import { heldSaveNeedsRecheck, isAppOutdated, runBackgroundRecoveryCheck } from "./recoveryBackgroundCheck";
import { doneIntegrityIsDue } from "./vaultStartupState";

type Rec = ConsistencyPlanLike["plan"]["records"][number];
const rec = (recordType: string, recordId: string, classification: string, extra: Partial<Rec> = {}): Rec => ({
  recordType, recordId, classification, reasons: [], syncState: { savedUpdatedAt: null, matchesLocal: null }, ...extra,
});
const plan = (p: Partial<{ records: Rec[]; ops: ConsistencyPlanLike["ops"]; held: ConsistencyPlanLike["held"]; issues: ConsistencyPlanLike["plan"]["issues"]; scanCompleted: boolean }> = {}): ConsistencyPlanLike => ({
  plan: { scanCompleted: p.scanCompleted ?? true, issues: p.issues ?? [], records: p.records ?? [] },
  ops: p.ops ?? [], held: p.held ?? [],
});
const entry = (id: string, status: string, extra: Partial<SaveProgressEntry> = {}): SaveProgressEntry => ({
  id, status, recordUpdatedAt: "2026-10-01T00:00:00.000Z", attempts: 0, lastError: null, updatedAt: "2026-10-01T00:00:00.000Z", ...extra,
});
const progress = (outbox: SaveProgressEntry[] = [], ledger: Record<string, string> = {}): SaveProgress => ({ outbox, ledger });
const idle = progress([entry("memory:m1", "done"), entry("conversation:c1", "done")], { "memory:m1": "t1", "conversation:c1": "t1" });

// ---------------------------------------------------------------------------
// 分類
// ---------------------------------------------------------------------------
test("正常な保存完了後：保留も復旧対象も無く、保存待ちも無い → clean（「最新」を出してよい）", () => {
  const r = classifyConsistency(plan({ records: [rec("memory", "m1", "equivalent-existing"), rec("conversation", "c1", "equivalent-existing")] }), idle, idle);
  assert.equal(r.state, "clean"); assert.equal(r.settled, true); assert.deepEqual(r.findings, []);
  const view = deriveRecoveryUserView({ kind: "plan" }, r); assert.deepEqual(view, { kind: "none" }); assert.equal(recoveryAllowsLatest(view), true);
});

test("Outboxで保存済み（done・同じ版）の記録に、旧経路の台帳（sync ledger）だけが無いのは不整合ではない → clean", () => {
  const T = "2026-10-01T00:00:00.000Z";
  const notNeeded = { markdown: "not-needed", index: "not-needed", history: "not-needed", registry: "not-needed" };
  const ledgerOnly = { kind: "repair", members: [{ id: "m1", recordType: "memory", updatedAt: T }], steps: { ...notNeeded, ledger: "pending" } };
  const done = progress([entry("memory:m1", "done", { recordUpdatedAt: T })]);
  assert.equal(classifyConsistency(plan({ records: [rec("memory", "m1", "equivalent-existing")], ops: [ledgerOnly] }), done, done).state, "clean");
  // 版が違う・Outbox entryが無い・台帳以外の管理情報も不足 → これまでどおり「自動で直せる記録」
  const older = progress([entry("memory:m1", "done", { recordUpdatedAt: "2026-09-01T00:00:00.000Z" })]);
  assert.equal(classifyConsistency(plan({ ops: [ledgerOnly] }), older, older).counts.repairable, 1);
  assert.equal(classifyConsistency(plan({ ops: [ledgerOnly] }), progress(), progress()).counts.repairable, 1);
  const registryToo = { ...ledgerOnly, steps: { ...notNeeded, registry: "pending", ledger: "pending" } };
  assert.equal(classifyConsistency(plan({ ops: [registryToo] }), done, done).counts.repairable, 1);
  assert.equal(classifyConsistency(plan({ ops: [{ ...ledgerOnly, kind: "create" }] }), done, done).counts.repairable, 1);
});

test("Outboxに保存待ちがある記録の差分は、破損ではなく保存待ち（conflict / 日付ファイル統合 / 保存先に無い記録のどれでも）", () => {
  const pending = progress([entry("memory:m1", "pending"), entry("memory:m2", "pending"), entry("conversation:c1", "pending")]);
  const r = classifyConsistency(plan({
    records: [rec("memory", "m1", "conflict"), rec("memory", "m2", "memory-dayfile-merge-required"), rec("conversation", "c1", "local-only-safe")],
    held: [{ recordType: "memory", recordId: "m1", reason: "conflict" }, { recordType: "memory", recordId: "m2", reason: "memory-dayfile-merge-required" }],
    ops: [{ kind: "create", members: [{ id: "c1" }] }],
  }), pending, pending);
  assert.equal(r.state, "saving"); assert.equal(r.counts.saving, 3);
  for (const c of ["repairable", "needsChoice", "repairLater", "unknown", "retryable"] as const) assert.equal(r.counts[c], 0, c);
  assert.deepEqual(r.repairableIds, [], "a record that is still being saved is never a repair target");
  const view = deriveRecoveryUserView({ kind: "plan" }, r);
  assert.deepEqual(view, { kind: "saving", count: 3, checking: false }); assert.equal(recoveryAllowsLatest(view), false, "saving is not success");
});

test("走査の前後で保存の進行状況が変わった（保存処理と重なった）→ unsettled。異常として確定しない", () => {
  const before = progress([entry("memory:m1", "done")], { "memory:m1": "t1" });
  const after = progress([entry("memory:m1", "done", { recordUpdatedAt: "2026-10-02T00:00:00.000Z", updatedAt: "2026-10-02T00:00:00.000Z" })], { "memory:m1": "t2" });
  const r = classifyConsistency(plan({ records: [rec("memory", "m1", "conflict")], held: [{ recordType: "memory", recordId: "m1", reason: "conflict" }] }), before, after);
  assert.equal(r.settled, false); assert.equal(r.state, "unsettled");
  assert.equal(r.counts.needsChoice, 0, "the record that moved during the scan is saving, not a conflict");
  assert.equal(deriveRecoveryUserView({ kind: "plan" }, r).kind, "unsettled");
  // 別の記録の保存（別タブ等）と重なっただけでも、走査全体を確定させない
  const other = classifyConsistency(plan({ records: [rec("memory", "m9", "conflict")], held: [{ recordType: "memory", recordId: "m9", reason: "conflict" }] }), before, after);
  assert.equal(other.state, "unsettled"); assert.equal(other.counts.needsChoice, 1, "the finding is still shown, but not as a settled result");
});

test("sync ledgerだけの旧保存経路：一度保存できた記録の新しい版がまだ反映されていない → 保存待ち。ledgerの前後の変化も保存中", () => {
  const r = classifyConsistency(plan({
    records: [rec("conversation", "c1", "conflict", { syncState: { savedUpdatedAt: "t0", matchesLocal: false } })],
    held: [{ recordType: "conversation", recordId: "c1", reason: "conflict" }],
  }), progress(), progress());
  assert.equal(r.counts.saving, 1); assert.equal(r.state, "saving");
});

test("真正の不整合は隠さない：保存が終わっている（Outbox done・ledger一致）のに内容が違う → 要確認（どちらを残すか）", () => {
  const r = classifyConsistency(plan({ records: [rec("memory", "m1", "conflict")], held: [{ recordType: "memory", recordId: "m1", reason: "conflict" }] }), idle, idle);
  assert.equal(r.state, "attention"); assert.equal(r.counts.needsChoice, 1);
  assert.deepEqual(r.groups, [{ category: "needsChoice", reason: "different-content", recordType: "memory", count: 1 }]);
  const view = deriveRecoveryUserView({ kind: "plan" }, r);
  assert.equal(view.kind, "attention"); assert.equal(recoveryAllowsLatest(view), false);
  if (view.kind === "attention") {
    assert.equal(view.canRepair, false, "nothing that the current version can repair -> no 修復する button");
    assert.deepEqual(view.sections.map((s) => s.category), ["needsChoice"]);
    assert.match(view.sections[0].lines[0], /^記録 1件：端末と保存先で内容が異なります$/);
  }
});

test("分類：自動で直せる／対応待ち／確認が必要／再試行／原因未特定を区別する（件数・日付・ファイル名に依存しない）", () => {
  const records = [
    rec("conversation", "c1", "local-only-safe"), rec("memory", "m1", "equivalent-existing"),
    rec("memory", "m2", "memory-dayfile-merge-required"), rec("source", "s1", "unreadable / indeterminate", { reasons: ["orphan-registry-key"] }),
    rec("memory", "m3", "unreadable / indeterminate", { reasons: ["multiple-memory-files-for-day"] }),
    rec("memory", "m4", "unreadable / indeterminate", { reasons: ["metadata-trace-without-confirmed-markdown"] }),
    rec("reflection", "r1", "unreadable / indeterminate", { reasons: ["invalid-local-record"] }),
    rec("conversation", "c2", "conflict"), rec("memory", "m5", "conflict"),
  ];
  const outbox = [entry("conversation:c2", "pending", { attempts: STALLED_SAVE_ATTEMPTS, lastError: "NotReadableError" }), entry("memory:m5", "held")];
  const p = progress(outbox);
  const r = classifyConsistency(plan({
    records,
    ops: [{ kind: "create", members: [{ id: "c1" }] }, { kind: "repair", members: [{ id: "m1" }] }],
    held: [
      { recordType: "memory", recordId: "m2", reason: "memory-dayfile-merge-required" },
      { recordType: "source", recordId: "s1", reason: "unreadable-or-indeterminate" },
      { recordType: "memory", recordId: "m3", reason: "unreadable-or-indeterminate" },
      { recordType: "memory", recordId: "m4", reason: "unreadable-or-indeterminate" },
      { recordType: "reflection", recordId: "r1", reason: "unreadable-or-indeterminate" },
      { recordType: "conversation", recordId: "c2", reason: "conflict" },
      { recordType: "memory", recordId: "m5", reason: "conflict" },
    ],
  }), p, p);
  const by = Object.fromEntries(r.findings.map((f) => [f.recordId ?? "-", `${f.category}/${f.reason}`]));
  assert.deepEqual(by, {
    c1: "repairable/local-only", m1: "repairable/metadata",
    m2: "repairable/day-file-merge", s1: "repairLater/registry-mismatch",
    m3: "needsChoice/multiple-copies", m4: "unknown/trace-without-file", r1: "unknown/invalid-local",
    c2: "retryable/save-retrying", m5: "repairLater/save-held",
  });
  assert.deepEqual(r.repairableIds.sort(), ["c1", "m1"]);
  assert.deepEqual(r.repairTargets.map((t) => `${t.action}:${t.recordType}:${t.recordId}`).sort(), ["apply:conversation:c1", "apply:memory:m1", "resave:memory:m2"]);
  assert.equal(r.state, "attention");
  const view = deriveRecoveryUserView({ kind: "plan" }, r);
  assert.ok(view.kind === "attention" && view.canRepair, "the 修復する button appears only because repairable records exist");
  if (view.kind === "attention") assert.deepEqual(view.sections.map((s) => s.category), ["repairable", "needsChoice", "repairLater", "retryable", "unknown"]);
});

test("Registry stat drift（day-file）: 計画側で修復opになった記録は「自動で直せる記録」、保留のままの記録は「今は自動で直せない記録」として特定表示される", () => {
  // 修正後の計画の形：memberがrepair op（Registry step不足）に載り、保留には入らない。
  const T = "2026-10-01T00:00:00.000Z";
  const notNeeded = { markdown: "not-needed", index: "not-needed", history: "not-needed", registry: "not-needed" };
  const registryOnly = { kind: "repair", members: [{ id: "m1", recordType: "memory", updatedAt: T }], steps: { ...notNeeded, registry: "pending", ledger: "not-needed" } };
  const fixed = classifyConsistency(plan({ records: [rec("memory", "m1", "equivalent-existing")], ops: [registryOnly] }), idle, idle);
  assert.equal(fixed.counts.repairable, 1);
  assert.equal(fixed.counts.unknown, 0);
  assert.deepEqual(fixed.repairTargets.map((t) => `${t.action}:${t.recordType}:${t.recordId}`), ["apply:memory:m1"]);
  // 修正前の計画の形：inspectRegistryの矛盾（registry-size-differs）で保留された記録は、
  // 管理情報の食い違いとして特定表示される（単位1。直す対象化は単位3）。
  const wedged = classifyConsistency(plan({
    records: [rec("memory", "m1", "equivalent-existing")],
    held: [{ recordType: "memory", recordId: "m1", reason: "registry-size-differs" }],
  }), idle, idle);
  assert.equal(wedged.counts.unknown, 0);
  assert.equal(wedged.counts.repairLater, 1);
  assert.deepEqual(wedged.groups, [{ category: "repairLater", reason: "registry-mismatch", recordType: "memory", count: 1 }]);
  assert.equal(wedged.counts.repairable, 0);
});

test("読めないファイル：一時的な読取失敗は再試行、保存中に見た形式エラーは再試行、確定した走査の形式エラーだけが原因未特定", () => {
  const records = [rec("memory", "m1", "unreadable / indeterminate", { reasons: ["vault-scan-incomplete", "strict-read-or-parse-failure"] })];
  const held = [{ recordType: "memory", recordId: "m1", reason: "unreadable-or-indeterminate" }];
  const readError = classifyConsistency(plan({ records, held, scanCompleted: false, issues: [{ path: "Memories", status: "read-error", error: "NotReadableError" }] }), idle, idle);
  assert.deepEqual(readError.groups, [{ category: "retryable", reason: "read-error", recordType: "file", count: 1 }], "records held only because of the whole-scan problem are not counted as their own problem");
  const parse = plan({ records, held, issues: [{ path: "Memories/x.md", status: "invalid", error: "markdown-parse-or-shape-failure" }] });
  assert.deepEqual(classifyConsistency(parse, idle, idle).groups, [{ category: "unknown", reason: "unreadable-file", recordType: "file", count: 1 }]);
  const saving = progress([entry("memory:m7", "pending")]);
  const during = classifyConsistency(parse, saving, saving);
  assert.deepEqual(during.groups.filter((g) => g.category !== "saving"), [{ category: "retryable", reason: "read-during-save", recordType: "file", count: 1 }]);
  assert.equal(during.counts.saving, 1, "the pending save itself is shown as saving");
});

test("走査全体の保留（scan-incomplete / not-confirmed）だけの記録は、その記録自身の不整合として数えない", () => {
  const r = classifyConsistency(plan({
    records: [rec("memory", "m1", "local-only-safe")], issues: [{ path: ".tsumugi/registry-meta.json", status: "parse-error" }],
    held: [{ recordType: "memory", recordId: "m1", reason: "scan-incomplete" }, { recordType: "memory", recordId: "m2", reason: "not-confirmed" }],
  }), idle, idle);
  assert.equal(r.findings.length, 1); assert.equal(r.findings[0].recordType, "file");
});

test("指紋：Outboxの状態・版・試行回数・更新時刻とledgerのどれが変わっても変わる。順序には依存しない", () => {
  const a = progress([entry("a", "done"), entry("b", "pending")], { x: "1", y: "2" });
  const b = progress([entry("b", "pending"), entry("a", "done")], { y: "2", x: "1" });
  assert.equal(saveProgressFingerprint(a), saveProgressFingerprint(b));
  for (const changed of [
    progress([entry("a", "done"), entry("b", "done")], { x: "1", y: "2" }),
    progress([entry("a", "done"), entry("b", "pending", { attempts: 1 })], { x: "1", y: "2" }),
    progress([entry("a", "done"), entry("b", "pending")], { x: "1", y: "3" }),
  ]) assert.notEqual(saveProgressFingerprint(a), saveProgressFingerprint(changed));
  assert.equal(hasPendingSaves(a), true);
  assert.equal(hasPendingSaves(progress([entry("b", "pending", { attempts: STALLED_SAVE_ATTEMPTS, lastError: "x" })])), false, "a stalled save does not keep the check waiting");
});

// ---------------------------------------------------------------------------
// 確認の流れ（待つ・やり直すは有限回。何も書かない）
// ---------------------------------------------------------------------------
function harness(opts: { pendingPolls?: number; unsettledScans?: number } = {}) {
  let polls = 0, scans = 0, slept = 0;
  const calls: string[] = [];
  const deps = {
    readProgress: async () => {
      calls.push("progress"); polls++;
      const drainLeft = (opts.pendingPolls ?? 0) - polls >= 0;
      const moving = scans > 0 && scans <= (opts.unsettledScans ?? 0);
      return progress([entry("memory:m1", drainLeft ? "pending" : "done", moving && calls[calls.length - 2] === "plan" ? { updatedAt: `moved-${scans}` } : {})]);
    },
    plan: async () => { calls.push("plan"); scans++; return plan({ records: [rec("memory", "m1", "equivalent-existing")] }); },
    sleep: async (ms: number) => { slept += ms; },
    isCancelled: () => false,
  };
  return { deps, stats: () => ({ polls, scans, slept }), calls };
}

test("保存待ちが解消されれば確認する（解消を待ってから走査）", async () => {
  const h = harness({ pendingPolls: 3 });
  const { report } = await runConsistencyCheck(h.deps, { drainWaitMs: 60_000, pollMs: 1_000 });
  assert.equal(report.state, "clean"); assert.equal(h.stats().scans, 1); assert.equal(h.stats().slept, 3_000);
});

test("保存待ちが長期間解消されなくても無期限に待たない（上限で走査し、保存待ちとして表示する）", async () => {
  const h = harness({ pendingPolls: Number.MAX_SAFE_INTEGER });
  const { report } = await runConsistencyCheck(h.deps, { drainWaitMs: 5_000, pollMs: 1_000, attempts: 2, retryDelayMs: 1_000 });
  assert.equal(h.stats().slept <= 5_000 + 1_000, true, "bounded waiting");
  assert.equal(report.state, "saving", "a save that never finishes is shown as saving, never as success");
  assert.equal(deriveRecoveryUserView({ kind: "plan" }, report).kind, "saving");
});

test("保存待ちの進行が止まっている（指紋が変わらない）場合は、上限まで待たずに走査へ進む", async () => {
  // pendingのまま進行状況が一切変わらない＝保存を駆動する処理が既に終わっている。
  // この状態でdrainWaitMsいっぱい待っても解消しないため、指紋が2回連続で同じに
  // なった時点で走査へ進む（走査は保存待ちをsavingとして表示するだけで、異常とは
  // 断定しない）。
  const h = harness({ pendingPolls: Number.MAX_SAFE_INTEGER });
  const { report } = await runConsistencyCheck(h.deps, { drainWaitMs: 60_000, pollMs: 1_000 });
  assert.equal(h.stats().slept, 10_000, "stops waiting once the save progress has been unchanged for the stall window (10s at 1s polls)");
  assert.equal(h.stats().scans, 1);
  assert.equal(report.state, "saving");
});

test("保存待ちの進行が動いている間は、従来どおり解消を待ってから走査する", async () => {
  // pollのたびに進行状況（updatedAt）が変わる＝保存処理が実際に進んでいる。
  // その間は静止判定で早く切り上げず、解消するまで待つ。
  let polls = 0;
  let frozenAt: number | null = null;
  const deps = {
    readProgress: async () => {
      polls++;
      // 保存処理が進んでいる間は、保存対象の記録自身の進行状況が変わる
      // （attempts・updatedAt）。attemptsが変わる＝指紋が変わるため、静止判定には当たらない。
      // 解消した後は進行状況は止まる（走査の前後比較が確定できるように）。
      if (polls > 4 && frozenAt === null) frozenAt = polls;
      const n = frozenAt ?? polls;
      return progress([entry("memory:m1", polls <= 4 ? "pending" : "done", { attempts: n, updatedAt: `t-${n}` })]);
    },
    plan: async () => plan({ records: [rec("memory", "m1", "equivalent-existing")] }),
    sleep: async (_ms: number) => {},
    isCancelled: () => false,
  };
  const { report } = await runConsistencyCheck(deps, { drainWaitMs: 60_000, pollMs: 1_000, attempts: 1 });
  assert.equal(report.state, "clean");
  assert.equal(polls >= 5, true, "kept waiting while the save progress kept changing");
});

test("保存処理と重なった走査は有限回やり直す。落ち着けば確定、落ち着かなければ未確定のまま返す", async () => {
  const settles = harness({ unsettledScans: 1 });
  const first = await runConsistencyCheck(settles.deps, { attempts: 3, retryDelayMs: 10 });
  assert.equal(first.report.settled, true); assert.equal(settles.stats().scans, 2);
  const never = harness({ unsettledScans: 99 });
  const last = await runConsistencyCheck(never.deps, { attempts: 3, retryDelayMs: 10 });
  assert.equal(last.report.state, "unsettled"); assert.equal(never.stats().scans, 3, "at most `attempts` scans");
});

test("タブ・保存先が切り替わったら途中で止める（cancel）", async () => {
  const h = harness();
  await assert.rejects(runConsistencyCheck({ ...h.deps, isCancelled: () => true }), ConsistencyCheckCancelledError);
  assert.equal(h.stats().scans, 0);
});

test("確認の依存は読み取りだけ（readProgress・plan）。書き込みの口を持たない", () => {
  const src = fs.readFileSync("src/lib/vaultConsistency.ts", "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
  assert.ok(!/\bimport\b/.test(src), "the classifier is pure (no imports)");
  for (const w of [/\.put\(/, /objectStore|indexedDB/, /\.delete\(/, /createWritable/, /removeEntry/, /setRecoveryCheckMarker/]) assert.ok(!w.test(src), String(w));
  const wiring = fs.readFileSync("src/lib/vaultConsistencyCheck.ts", "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
  assert.ok(wiring.includes("withVaultWorldRead(() => planRecoveryApply(createRecoveryApplyEnv(root)))") && wiring.includes("readVaultSaveProgress"));
  assert.ok(!/withVaultSaveLock|runVaultWorldExclusive|applyRecovery\(|executeNarrow|runLegacyHeldCleanup/.test(wiring), "no save lock held across the scan; no repair");
});

// ---------------------------------------------------------------------------
// Timeline・Synthesisは判定に関わらない
// ---------------------------------------------------------------------------
test("Timeline・SynthesisのON/OFFで診断が変わらない：判定・配線・表示のどこもフラグとSynthesisのデータベースを読まない", () => {
  for (const f of ["src/lib/vaultConsistency.ts", "src/lib/vaultConsistencyCheck.ts", "src/lib/recoveryBackgroundCheck.ts", "src/lib/vaultRecoveryUserView.ts", "src/lib/vaultRecovery.ts", "src/lib/vaultRecoveryApply.ts"]) {
    const src = fs.readFileSync(f, "utf8");
    assert.ok(!/memoryTimeline|memorySynthesis|synthesisStore|tsumugi-synthesis|localStorage/.test(src), f);
  }
  // 同じ入力なら、何度でも同じ結果（隠れた状態を持たない）
  const p = plan({ records: [rec("memory", "m1", "conflict")], held: [{ recordType: "memory", recordId: "m1", reason: "conflict" }] });
  assert.deepEqual(classifyConsistency(p, idle, idle), classifyConsistency(p, idle, idle));
});

// ---------------------------------------------------------------------------
// 表示
// ---------------------------------------------------------------------------
test("表示：未確認・確認中・確認できなかった・修復中・修復の途中は「最新」と言わない", () => {
  for (const [status, report, opts, kind] of [
    [{ kind: "idle" }, null, {}, "pending"], [{ kind: "idle" }, null, { checking: true }, "checking"], [{ kind: "idle" }, null, { detectionFailed: true }, "unknown"],
    [{ kind: "executing" }, null, {}, "repairing"], [{ kind: "interrupted" }, null, {}, "interrupted"],
  ] as const) {
    const view = deriveRecoveryUserView(status, report, opts); assert.equal(view.kind, kind); assert.equal(recoveryAllowsLatest(view), false);
  }
  assert.deepEqual(deriveRecoveryUserView({ kind: "clean" }, null), { kind: "none" }, "a build/Vault already confirmed clean");
  assert.equal(RECOVERY_ATTENTION_TEXT, "保存先に確認が必要な記録があります"); assert.equal(RECOVERY_REPAIR_BUTTON, "直す");
});

test("表示：確認中も既知の結果を隠さない。修復の失敗メッセージは結果と一緒に出し、修復ボタンは出さない", () => {
  const r = classifyConsistency(plan({ records: [rec("conversation", "c1", "local-only-safe")], ops: [{ kind: "create", members: [{ id: "c1" }] }] }), idle, idle);
  const checking = deriveRecoveryUserView({ kind: "plan" }, r, { checking: true });
  assert.ok(checking.kind === "attention" && checking.checking && checking.canRepair);
  const failed = deriveRecoveryUserView({ kind: "error", message: "他の操作が実行中のため開始できませんでした。" }, r);
  assert.ok(failed.kind === "attention" && !failed.canRepair && failed.message === "他の操作が実行中のため開始できませんでした。" && failed.sections.length === 1);
});

test("通常の「修復する」は限定修復を新しく実行しない：途中で止まった限定修復の続きだけ。直せる記録が無ければ何もしない", () => {
  const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "");
  const chat = strip(fs.readFileSync("src/components/ChatScreen.tsx", "utf8"));
  const handler = chat.slice(chat.indexOf("async function handleUserRepair()"), chat.indexOf("async function handleExecuteRecoveryApply("));
  assert.ok(handler.length > 100);
  assert.ok(!/runNarrowRepairForUser|runExplicitMemoryRepair|executeNarrowMemoryRepair|runNarrowRepairPreflight/.test(handler), "no new narrow repair from the normal button");
  assert.ok(handler.includes("resumeNarrowRepairForUser(vaultHandle)") && handler.includes('recoveryStatus.kind === "interrupted"'));
  assert.ok(handler.includes("report.repairTargets.length === 0") && handler.includes("runProductionVaultAutoRepair("), "only the records the current version can repair (through the backed-up auto repair)");
  const narrow = strip(fs.readFileSync("src/lib/memoryNarrowRepair.ts", "utf8"));
  const resume = narrow.slice(narrow.indexOf("export async function resumeNarrowRepairForUser"), narrow.indexOf("export async function runRawHeldMemoryDiagnostic"));
  assert.ok(resume.includes('if (!resuming) return { status: "not-repairable" };') && resume.includes("executeNarrowMemoryRepair(env, null)") && !resume.includes("runNarrowRepairPreflight"), "resume only");
  assert.ok(!/export async function runNarrowRepairForUser/.test(narrow));
  const panel = fs.readFileSync("src/components/RecoveryMemoryDiagnosticPanel.tsx", "utf8");
  assert.ok(panel.includes("window.confirm(") && narrow.includes('get("debugLog") !== "1"'), "the developer-only run needs ?debugLog=1 and an explicit confirmation");
});

test("背景の確認は読み取りだけ。修復・整理・限定修復を呼ばず、保存待ち・未確定のときだけ有限回確認し直す", () => {
  const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "");
  const chat = strip(fs.readFileSync("src/components/ChatScreen.tsx", "utf8"));
  const check = chat.slice(chat.indexOf("async function startRecoveryBackgroundCheck("), chat.indexOf("function handleRecheckRecovery()"));
  assert.ok(check.includes("runBackgroundRecoveryCheck(productionRecoveryBackgroundDeps(() => checkVaultConsistency(handle, cancelled)), force)"));
  assert.ok(!/applyRecovery\(|resumeNarrowRepairForUser|runLegacyHeldCleanup|executeNarrow|handleExecuteRecoveryApply/.test(check), "never repairs");
  assert.ok(check.includes("recoveryRecheckCountRef.current < RECOVERY_RECHECK_LIMIT"), "bounded automatic re-checks");
  assert.ok(/runProductionBootstrapOnce\(vaultHandle\)[\s\S]*\.then\(\(\) => startRecoveryBackgroundCheck\(vaultHandle\)\)/.test(chat), "started after the normal startup (bootstrap) settles");
});

test("設定画面：要確認では種類・件数・理由と「もう一度確認する」。修復ボタンは直せる記録があるときだけ。開発者向けの道具は通常UIに出ない", () => {
  const settings = fs.readFileSync("src/components/SettingsPanel.tsx", "utf8");
  const userStart = settings.indexOf("Recovery（通常ユーザー向け）"), devStart = settings.indexOf('{showAdvancedVaultTools && vaultStatus === "connected" && vaultHandle && (');
  assert.ok(userStart > 0 && devStart > userStart);
  const user = settings.slice(userStart, devStart).replace(/\{\/\*[\s\S]*?\*\/\}/g, "");
  assert.ok(user.includes('recoveryUserView.kind === "attention" && recoveryUserView.canRepair') && user.includes("RECOVERY_REPAIR_BUTTON"));
  assert.ok(user.includes("onRecheckRecovery") && user.includes("RECOVERY_RECHECK_BUTTON") && user.includes("section.lines.map") && user.includes("RECOVERY_DATA_KEPT_TEXT"));
  for (const text of ["RecoveryMemoryDiagnosticPanel", "古い記録を整理する", "onRunRecoveryDryRun", "onExecuteRecoveryApply", "検証済み10件"]) assert.ok(!user.includes(text), text);
  assert.ok(settings.includes('vaultStatusView.kind === "latest" && recoveryAllowsLatest(recoveryUserView)'), "「✓ 最新の状態です」 only when the check is clean");
});

test("同じday-fileの別のMemoryが保存中の間は、保存済みのMemoryの差分も確定した異常にしない（別の日の保存中では隠さない）", () => {
  const records = [rec("memory", "a", "equivalent-existing", { date: "2026-10-20T09:00:00.000Z" }), rec("memory", "b", "local-only-safe", { date: "2026-10-20T11:00:00.000Z" }), rec("memory", "c", "local-only-safe", { date: "2026-10-21T11:00:00.000Z" })];
  const held = [{ recordType: "memory", recordId: "a", reason: "history-row-differs" }];
  const sameDay = progress([entry("memory:a", "done"), entry("memory:b", "pending")]);
  const r = classifyConsistency(plan({ records, held }), sameDay, sameDay);
  assert.deepEqual(r.findings.map((f) => `${f.recordId}:${f.category}:${f.reason}`).sort(), ["a:saving:shared-save-pending", "b:saving:save-pending"]);
  assert.equal(r.state, "saving");
  const otherDay = progress([entry("memory:a", "done"), entry("memory:c", "pending")]);
  const o = classifyConsistency(plan({ records, held }), otherDay, otherDay);
  assert.equal(o.findings.find((f) => f.recordId === "a")?.category, "repairLater", "a save on another day does not hide a genuine difference");
  assert.equal(o.state, "attention");
  const stalled = progress([entry("memory:a", "done"), entry("memory:b", "pending", { attempts: STALLED_SAVE_ATTEMPTS, lastError: "x" })]);
  assert.equal(classifyConsistency(plan({ records, held }), stalled, stalled).findings.find((f) => f.recordId === "a")?.category, "repairLater", "a stalled save does not hide it either");
});

test("History月ファイルの集計の差分：同じ月の保存中なら保存待ち（別の日でも）、別の月の保存中では隠さない。全体の件数・Historyの管理情報の更新は保存中なら保存待ち", () => {
  const records = [rec("memory", "a", "equivalent-existing", { date: "2026-06-14T09:00:00.000Z" }), rec("memory", "b", "local-only-safe", { date: "2026-06-15T09:00:00.000Z" }), rec("memory", "c", "local-only-safe", { date: "2026-07-02T09:00:00.000Z" })];
  const month = [{ recordType: "memory", recordId: "a", reason: "history-meta-month-mismatch" }];
  const sameMonth = progress([entry("memory:a", "done"), entry("memory:b", "pending")]);
  assert.equal(classifyConsistency(plan({ records, held: month }), sameMonth, sameMonth).findings.find((f) => f.recordId === "a")?.reason, "shared-save-pending");
  const otherMonth = progress([entry("memory:a", "done"), entry("memory:c", "pending")]);
  const o = classifyConsistency(plan({ records, held: month }), otherMonth, otherMonth);
  assert.equal(o.findings.find((f) => f.recordId === "a")?.category, "repairLater"); assert.equal(o.state, "attention");
  const total = [{ recordType: "memory", recordId: "a", reason: "history-meta-total-mismatch" }];
  assert.equal(classifyConsistency(plan({ records, held: total }), otherMonth, otherMonth).findings.find((f) => f.recordId === "a")?.category, "saving");
  const done = progress([entry("memory:a", "done")]);
  assert.equal(classifyConsistency(plan({ records, held: total }), done, done).state, "attention", "without any save in progress it is a confirmed difference");
  const historyOp = [{ kind: "repair", members: [{ id: "a", recordType: "memory" }], steps: { markdown: "not-needed", registry: "not-needed", index: "not-needed", history: "pending", ledger: "not-needed" } }];
  assert.equal(classifyConsistency(plan({ records, ops: historyOp }), otherMonth, otherMonth).findings.find((f) => f.recordId === "a")?.category, "saving");
  assert.equal(classifyConsistency(plan({ records, ops: historyOp }), done, done).findings.find((f) => f.recordId === "a")?.category, "repairable");
});

test("保存が保留された記録：理由の形だけで分ける（読めなかった→保存のやり直し、内容が違う→確認が必要、それ以外→自動では直さない）", () => {
  const records = ["m1", "m2", "m3", "m4"].map((id) => rec("memory", id, "conflict"));
  const held = records.map((r) => ({ recordType: "memory", recordId: r.recordId, reason: "conflict" }));
  const p = progress([
    entry("memory:m1", "held", { heldReason: "memory-dayfile-unreadable" }),
    entry("reflection:m2", "held", { heldReason: "registry-unreadable" }),
    entry("memory:m3", "held", { heldReason: "memory-member-conflict" }),
    entry("memory:m4", "held", { heldReason: "vault-identity-mismatch" }),
  ]);
  const r = classifyConsistency(plan({ records, held }), p, p);
  const by = Object.fromEntries(r.findings.map((f) => [f.recordId ?? "-", `${f.category}/${f.reason}/${f.action ?? "-"}`]));
  assert.deepEqual(by, { m1: "repairable/save-held/resave", m2: "repairLater/save-held/-", m3: "needsChoice/different-content/-", m4: "repairLater/save-held/-" });
  assert.deepEqual(r.repairTargets, [{ action: "resave", reason: "save-held", recordType: "memory", recordId: "m1" }], "only normal Memories: a rewrite of the other types can not be checked for lost content");
  const c = progress([entry("conversation:c1", "held", { heldReason: "markdown-unreadable" }), entry("source:s1", "held", { heldReason: "source-markdown-unreadable" })]);
  const other = classifyConsistency(plan(), c, c);
  assert.deepEqual(other.repairTargets, []);
  assert.deepEqual(other.findings.map((f) => `${f.category}/${f.reason}`), ["repairLater/save-held", "repairLater/save-held"]);
  assert.deepEqual(r.repairableIds, [], "resave targets never go to the Recovery Apply");
});

test("修復の確認の後に書き直せなくなって保留された記録も、理由を調べ直せるよう修復の対象に残す", () => {
  assert.equal(heldReasonKind("memory-dayfile-not-mergeable"), "retry");
});

test("保存が保留された記録は、走査で差分として見えなくても隠さない（保留が残る間は「最新」にしない）", () => {
  const p = progress([
    entry("memory:m1", "done"),
    entry("memory:m2", "held", { heldReason: "memory-dayfile-unreadable" }),
    entry("conversation:c3", "held", { heldReason: "markdown-conflict" }),
  ]);
  const r = classifyConsistency(plan(), p, p);
  assert.equal(r.state, "attention");
  const by = Object.fromEntries(r.findings.map((f) => [f.recordId ?? "-", `${f.category}/${f.reason}/${f.action ?? "-"}`]));
  assert.deepEqual(by, { m2: "repairable/save-held/resave", c3: "needsChoice/different-content/-" });
  assert.deepEqual(r.repairTargets, [{ action: "resave", reason: "save-held", recordType: "memory", recordId: "m2" }]);
  const again = classifyConsistency(plan({ records: [rec("memory", "m2", "conflict")], held: [{ recordType: "memory", recordId: "m2", reason: "conflict" }] }), p, p);
  assert.equal(again.findings.filter((f) => f.recordId === "m2").length, 1, "counted once when the scan also saw it");
});

test("削除overlay下のメモ本文は選択待ちとして出す（競合セクションへ到達できる）。由来Memoryの利用停止・未確認保留は通常の待ちのまま出さない", () => {
  const p = progress([
    entry("source:n1", "held", { heldReason: "source-deleted-overlay" }),
    entry("memory:m1", "held", { heldReason: "note-memory-suspended" }),
    entry("memory:m2", "held", { heldReason: "note-source-unconfirmed" }),
  ]);
  // 走査側でも同じ記録が差分として見えていても、修復対象にはせず1件だけ数える
  const r = classifyConsistency(plan({
    records: [rec("source", "n1", "conflict"), rec("memory", "m1", "conflict")],
    held: [{ recordType: "source", recordId: "n1", reason: "conflict" }, { recordType: "memory", recordId: "m1", reason: "conflict" }],
    ops: [{ kind: "repair", members: [{ id: "n1", recordType: "source" }, { id: "m1", recordType: "memory" }] }],
  }), p, p);
  assert.equal(r.state, "attention");
  assert.deepEqual(r.findings, [{ category: "needsChoice", reason: "note-deleted", recordType: "source", recordId: "n1" }]);
  assert.deepEqual(r.repairTargets, [], "never an auto-repair target: writing the body back would undo the deletion");
  assert.deepEqual(r.repairableIds, []);
  assert.deepEqual(conflictRefsOf(r), [{ recordType: "source", recordId: "n1" }], "the conflict section gets the note as its target");
  const view = deriveRecoveryUserView({ kind: "plan" }, r);
  assert.equal(view.kind, "attention");
  if (view.kind === "attention") {
    assert.deepEqual(view.sections.map((s) => [s.category, s.lines]), [["needsChoice", ["資料 1件：別の端末で削除されたメモです"]]]);
    assert.match(view.sections[0].action ?? "", /削除を受け入れるか、別のメモとして保存/);
  }
});

test("世代交代overlay（由来Memoryの利用停止・未確認保留だけ）は選択待ちにしない", () => {
  const p = progress([
    entry("memory:m1", "held", { heldReason: "note-memory-suspended" }),
    entry("memory:m2", "held", { heldReason: "note-source-unconfirmed" }),
  ]);
  const r = classifyConsistency(plan(), p, p);
  assert.equal(r.state, "clean");
  assert.deepEqual(r.findings, []);
  assert.deepEqual(conflictRefsOf(r), []);
});

test("記録済みの「正常」を信じない保留：削除overlay下のメモ本文は含め、利用停止・未確認の由来Memoryは含めない", () => {
  assert.equal(heldSaveNeedsRecheck({ heldReason: "source-deleted-overlay", recordType: "source" }), true);
  assert.equal(heldSaveNeedsRecheck({ heldReason: "note-memory-suspended", recordType: "memory" }), false);
  assert.equal(heldSaveNeedsRecheck({ heldReason: "note-source-unconfirmed", recordType: "memory" }), false);
  assert.equal(heldSaveNeedsRecheck({ heldReason: "markdown-conflict", recordType: "conversation" }), true);
  assert.equal(heldSaveNeedsRecheck({ heldReason: null, recordType: "memory" }), true);
});

test("isAppOutdated：配信中のビルドと違うときだけ。確かめられない・開発用のビルドでは言わない", () => {
  assert.equal(isAppOutdated("new", "old"), true);
  assert.equal(isAppOutdated("same", "same"), false);
  assert.equal(isAppOutdated(null, "old"), false);
  assert.equal(isAppOutdated("dev", "old"), false);
});

test("doneIntegrityIsDue：同じビルドで期限内なら照合しない。ビルドの変更・期限切れ・読めない記録・未来の日時では照合する", () => {
  const now = "2026-11-03T12:00:00.000Z", day = 86_400_000;
  const marker = (build: string, at: string) => JSON.stringify({ build, at });
  assert.equal(doneIntegrityIsDue(marker("b", "2026-11-03T00:00:00.000Z"), "b", now, day), false);
  assert.equal(doneIntegrityIsDue(marker("a", "2026-11-03T00:00:00.000Z"), "b", now, day), true);
  assert.equal(doneIntegrityIsDue(marker("b", "2026-11-02T00:00:00.000Z"), "b", now, day), true);
  assert.equal(doneIntegrityIsDue(marker("b", "2026-11-04T00:00:00.000Z"), "b", now, day), true);
  assert.equal(doneIntegrityIsDue(undefined, "b", now, day), true);
  assert.equal(doneIntegrityIsDue(JSON.stringify({ build: "b", at: "2026-11-03T00:00:00.000Z", missing: 1 }), "b", now, day, 1), false, "a moved file stays counted");
  assert.equal(doneIntegrityIsDue(JSON.stringify({ build: "b", at: "2026-11-03T00:00:00.000Z", missing: 1 }), "b", now, day, 2), true, "one more is missing");
  assert.equal(doneIntegrityIsDue("{not json", "b", now, day), true);
});

test("単位1：現行コードの全保留理由が振り分けられ、unknown/otherに落ちない", () => {
  const heldReasons = [
    // planRecoveryApply の hold() 直接
    "day-has-unresolved-member", "path-collision", "path-unresolved", "markdown-unreadable", "dayfile-unparseable",
    // inspect の conflict detail
    "markdown-missing", "markdown-changed", "target-exists-with-other-content",
    "index-unreadable", "index-differs",
    "history-unreadable", "history-malformed", "history-v1-day", "history-row-differs", "history-extra-rows",
    "history-incomplete-day", "history-missing-for-multi-member-dayfile-out-of-scope-v1",
    "history-meta-unreadable", "history-meta-malformed", "history-meta-month-mismatch", "history-meta-total-mismatch",
    "registry-unreadable", "registry-malformed", "registry-entry-differs", "registry-entry-missing",
    "registry-path-differs", "registry-path-owned-by-other-key", "registry-recordtype-differs",
    "registry-member-hash-differs", "registry-memberhashes-missing", "registry-size-differs",
    "registry-mtime-differs", "registry-stat-unavailable", "registry-index-contradiction",
    "ledger-unreadable", "ledger-differs",
  ];
  for (const reason of heldReasons) {
    const display = heldReasonDisplay(reason);
    assert.ok(display, reason);
    assert.notEqual(display.reason, "other", reason);
  }
  assert.equal(heldReasonDisplay("some-future-reason"), null, "将来の未知の理由だけが other の受け皿に残る");
});

test("単位4：実機の形（equivalent-existing＋管理情報の食い違い）は特定表示になり、消せるかどうか確認できることを案内する", () => {
  const r = classifyConsistency(plan({
    records: [rec("memory", "m1", "equivalent-existing")],
    held: [{ recordType: "memory", recordId: "m1", reason: "ledger-differs" }],
  }), idle, idle);
  assert.equal(r.state, "attention");
  const sections = attentionSections(r);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].title, "今は自動で直せない記録");
  assert.deepEqual(sections[0].lines, ["記録 1件：保存先の状態の記録と、実際のファイルが一致しません"]);
  assert.match(sections[0].action ?? "", /「内容を見る」で、消せるかどうか確認できます/);
  assert.doesNotMatch(sections[0].action ?? "", /削除して表示を消す/);
  assert.doesNotMatch(sections[0].action ?? "", /画面から直したり消したりすることはできません/);
});

test("単位4：案内文は実態と合う（unreadable-fileはファイル削除、traceは消せるか確認、multiple-copiesはフォルダ操作を案内しない）", () => {
  const fileOnly = classifyConsistency(plan({ issues: [{ path: "Memories/x.md", status: "invalid", error: "markdown-parse-or-shape-failure" }] }), idle, idle);
  assert.match(attentionSections(fileOnly)[0].action ?? "", /「内容を見る」から中身を確認して、削除して表示を消すこともできます/);
  const trace = classifyConsistency(plan({
    records: [rec("memory", "m1", "unreadable / indeterminate", { reasons: ["metadata-trace-without-confirmed-markdown"] })],
    held: [{ recordType: "memory", recordId: "m1", reason: "unreadable-or-indeterminate" }],
  }), idle, idle);
  assert.match(attentionSections(trace)[0].action ?? "", /「内容を見る」で、消せるかどうか確認できます/);
  assert.doesNotMatch(attentionSections(trace)[0].action ?? "", /削除して表示を消す/);
  const copies = classifyConsistency(plan({
    records: [rec("memory", "m1", "unreadable / indeterminate", { reasons: ["multiple-memory-files-for-day"] })],
    held: [{ recordType: "memory", recordId: "m1", reason: "unreadable-or-indeterminate" }],
  }), idle, idle);
  assert.doesNotMatch(attentionSections(copies)[0].action ?? "", /保存先のフォルダで/);
});

test("単位1：day-has-unresolved-member は異常ではなく待ちとして表示される", () => {
  const r = classifyConsistency(plan({
    records: [rec("memory", "m1", "local-only-safe")],
    held: [{ recordType: "memory", recordId: "m1", reason: "day-has-unresolved-member" }],
  }), idle, idle);
  assert.equal(r.state, "saving");
  assert.deepEqual(r.groups, [{ category: "saving", reason: "waiting-same-day", recordType: "memory", count: 1 }]);
});

test("単位2：管理情報の食い違い1件は、保留理由・日付つきで詳細参照になり、平易な説明が付く", () => {
  const r = classifyConsistency(plan({
    records: [rec("memory", "m1", "equivalent-existing", { date: "2026-12-20T09:00:00.000Z" })],
    held: [{ recordType: "memory", recordId: "m1", reason: "ledger-differs" }],
  }), idle, idle);
  const refs = attentionDetailRefsOf(r);
  assert.equal(refs.length, 1);
  assert.equal(refs[0].recordId, "m1");
  assert.equal(refs[0].heldReason, "ledger-differs");
  assert.equal(refs[0].date, "2026-12-20T09:00:00.000Z");
  const explanation = attentionDetailExplanation(refs[0]);
  assert.match(explanation, /保存した時刻の記録が古くなっています/);
  assert.doesNotMatch(explanation, /ledger-differs/, "生の保留理由は画面に出さない");
  const view = deriveRecoveryUserView({ kind: "plan" }, r);
  assert.ok(view.kind === "attention" && view.detailRefs.length === 1);
});

test("単位2：既存の詳細経路があるもの（競合選択・ファイル削除）は詳細参照に入らない", () => {
  const conflict = classifyConsistency(plan({
    records: [rec("memory", "m1", "conflict")],
    held: [{ recordType: "memory", recordId: "m1", reason: "conflict" }],
  }), idle, idle);
  assert.deepEqual(attentionDetailRefsOf(conflict), []);
  const file = classifyConsistency(plan({ issues: [{ path: "Memories/x.md", status: "invalid", error: "markdown-parse-or-shape-failure" }] }), idle, idle);
  assert.deepEqual(attentionDetailRefsOf(file), [], "unreadable-file は #152 の経路がある");
  const copies = classifyConsistency(plan({
    records: [rec("memory", "m1", "unreadable / indeterminate", { reasons: ["multiple-memory-files-for-day"], date: "2026-12-20T09:00:00.000Z", vaultPaths: ["Memories/2026-12-20.md", "Memories/2026-12-20-copy.md"] })],
    held: [{ recordType: "memory", recordId: "m1", reason: "unreadable-or-indeterminate" }],
  }), idle, idle);
  const copyRefs = attentionDetailRefsOf(copies);
  assert.equal(copyRefs.length, 1, "multiple-copies は詳細参照に入る");
  assert.deepEqual(copyRefs[0].paths, ["Memories/2026-12-20.md", "Memories/2026-12-20-copy.md"], "走査で見つかった場所を詳細参照に保持する");
  const readError = classifyConsistency(plan({ issues: [{ path: "Memories/y.md", status: "read-error" }] }), idle, idle);
  const fileRefs = attentionDetailRefsOf(readError);
  assert.equal(fileRefs.length, 1);
  assert.equal(fileRefs[0].path, "Memories/y.md");
});

// ---------------------------------------------------------------------------
// 単位5：save-held の特定材料と、保存をやめた版の扱い
// ---------------------------------------------------------------------------
test("単位5：save-held の finding は保留理由とファイルの場所を持ち、詳細で理由別に説明できる", () => {
  const heldProgress = progress([entry("conversation:c1", "held", { heldReason: "vault-identity-mismatch" })]);
  const r = classifyConsistency(plan({
    records: [rec("conversation", "c1", "local-only-safe", { vaultPaths: ["Conversations/c1.md"] })],
  }), heldProgress, heldProgress);
  const f = r.findings.find((x) => x.reason === "save-held");
  assert.ok(f, "save-held finding");
  assert.equal(f.category, "repairLater");
  assert.equal(f.heldReason, "vault-identity-mismatch");
  assert.deepEqual(f.paths, ["Conversations/c1.md"]);
  const refs = attentionDetailRefsOf(r);
  assert.equal(refs[0].heldReason, "vault-identity-mismatch");
  assert.match(attentionDetailExplanation(refs[0]), /前に使っていた保存先と違うため/);
  assert.match(attentionDetailExplanation(refs[0]), /「変更する」から選び直せます/);
  assert.doesNotMatch(attentionDetailExplanation(refs[0], { backend: "opfs" }), /「変更する」/);
  assert.match(attentionDetailExplanation(refs[0], { backend: "opfs" }), /選び直す先が無い/);
});

test("単位5：保存の再試行中は最後の失敗理由を持ち、書き込み失敗として説明できる", () => {
  const retrying = progress([entry("memory:m1", "pending", { attempts: STALLED_SAVE_ATTEMPTS, lastError: "memory-dayfile-write-failed" })]);
  const r = classifyConsistency(plan({ records: [rec("memory", "m1", "local-only-safe")] }), retrying, retrying);
  const f = r.findings.find((x) => x.reason === "save-retrying");
  assert.ok(f);
  assert.equal(f.heldReason, "memory-dayfile-write-failed");
});

test("単位5：保存をやめた版の警告は出さない。版が変われば通常どおり出る。壊れた記録・重複は隠さない", () => {
  const T = "2026-10-01T00:00:00.000Z";
  const givenUp: SaveProgress = {
    outbox: [entry("memory:m1", "done", { recordUpdatedAt: T })],
    ledger: {},
    givenUpSaves: { "memory:m1": T },
  };
  // 管理情報の食い違い（held）と書き出し対象（op）は、その版の間だけ出ない
  const heldPlan = plan({
    records: [rec("memory", "m1", "equivalent-existing", { updatedAt: T })],
    held: [{ recordType: "memory", recordId: "m1", reason: "registry-entry-differs" }],
  });
  assert.equal(classifyConsistency(heldPlan, givenUp, givenUp).state, "clean");
  const opPlan = plan({
    records: [rec("memory", "m1", "local-only-safe", { updatedAt: T })],
    ops: [{ kind: "create", members: [{ id: "m1", updatedAt: T }] }],
  });
  assert.equal(classifyConsistency(opPlan, givenUp, givenUp).state, "clean");
  // 見送り後に編集した新版：Outbox entryが旧版のまま閉じていても、新版の不整合は抑制しない
  const T2 = "2026-10-03T00:00:00.000Z";
  const editedHeld = plan({
    records: [rec("memory", "m1", "equivalent-existing", { updatedAt: T2 })],
    held: [{ recordType: "memory", recordId: "m1", reason: "registry-entry-differs" }],
  });
  assert.equal(classifyConsistency(editedHeld, givenUp, givenUp).counts.repairLater, 1, "新版のheldは出る");
  const editedOp = plan({
    records: [rec("memory", "m1", "local-only-safe", { updatedAt: T2 })],
    ops: [{ kind: "create", members: [{ id: "m1", updatedAt: T2 }] }],
  });
  const editedOpReport = classifyConsistency(editedOp, givenUp, givenUp);
  assert.equal(editedOpReport.counts.repairable, 1, "新版は修復対象に戻る");
  assert.deepEqual(editedOpReport.repairableIds, ["m1"]);
  // 現在の版が分からない場合は抑制しない（未反映を「問題なし」にしない）
  const unknownVersion = plan({
    records: [rec("memory", "m1", "equivalent-existing")],
    held: [{ recordType: "memory", recordId: "m1", reason: "registry-entry-differs" }],
  });
  assert.equal(classifyConsistency(unknownVersion, givenUp, givenUp).counts.repairLater, 1);
  // 版が変わった（記録を書き換えた）ら通常どおり出る
  const newer: SaveProgress = { ...givenUp, outbox: [entry("memory:m1", "done", { recordUpdatedAt: "2026-10-02T00:00:00.000Z" })] };
  assert.equal(classifyConsistency(heldPlan, newer, newer).counts.repairLater, 1);
  // entry が閉じていない（保存待ちに戻った）ら出る
  const pendingAgain: SaveProgress = { ...givenUp, outbox: [entry("memory:m1", "pending", { recordUpdatedAt: T })] };
  assert.equal(classifyConsistency(heldPlan, pendingAgain, pendingAgain).counts.saving, 1);
  // 壊れた記録・重複は、本人の選択の範囲を超えるため隠さない
  for (const reason of ["invalid-local-record", "duplicate-or-cross-type-id", "multiple-memory-files-for-day"]) {
    const broken = plan({
      records: [rec("memory", "m1", "unreadable / indeterminate", { reasons: [reason], updatedAt: T })],
      held: [{ recordType: "memory", recordId: "m1", reason: "unreadable-or-indeterminate" }],
    });
    const r = classifyConsistency(broken, givenUp, givenUp);
    assert.equal(r.state, "attention", reason);
    assert.equal(r.findings.length, 1, reason);
  }
  // ファイル単位の問題は隠さない
  const fileIssue = plan({ issues: [{ path: "Memories/x.md", status: "invalid" }] });
  assert.equal(classifyConsistency(fileIssue, givenUp, givenUp).counts.unknown, 1);
});

// ---------------------------------------------------------------------------
// 単位5：retryable の繰り返し上限（設計 §3.8）
// ---------------------------------------------------------------------------
const retryableReport = (findings: ConsistencyReport["findings"], state: ConsistencyReport["state"] = "attention"): ConsistencyReport => ({
  state, settled: state !== "unsettled", findings,
  counts: { saving: 0, repairable: 0, repairLater: 0, needsChoice: 0, retryable: findings.length, unknown: 0 },
  groups: [], repairableIds: [], repairTargets: [],
});

test("単位5：同じ記録・同じ理由の retryable は3回連続で「今は自動で直せない記録」へ移る。単発・2回は再確認のまま", () => {
  assert.equal(RETRYABLE_ESCALATION_LIMIT, 3);
  const report = retryableReport([{ category: "retryable", reason: "save-retrying", recordType: "memory", recordId: "m1", heldReason: "memory-dayfile-write-failed" }]);
  let counts: RetryableCounts = {};
  for (let i = 1; i <= 2; i++) {
    const r = applyRetryableEscalation(report, counts);
    counts = r.counts;
    assert.equal(r.report.findings[0].category, "retryable", `${i}回目`);
    assert.equal(counts["memory:m1"].count, i);
  }
  const third = applyRetryableEscalation(report, counts);
  assert.equal(third.report.findings[0].category, "repairLater", "3回目で移る");
  assert.equal(third.report.findings[0].reason, "save-retrying", "具体的な理由のまま");
  assert.equal(third.report.findings[0].repeated, true);
  assert.equal(third.report.counts.repairLater, 1);
  assert.equal(third.report.counts.retryable, 0);
  // 4回目以降も移ったまま（戻らない）
  const fourth = applyRetryableEscalation(report, third.counts);
  assert.equal(fourth.report.findings[0].category, "repairLater");
  // 詳細参照に repeated が乗り、説明が出口を案内する
  const refs = attentionDetailRefsOf(third.report);
  assert.equal(refs[0].repeated, true);
  assert.match(attentionDetailExplanation(refs[0]), /何度確認しても保存できていない/);
  assert.match(attentionDetailExplanation(refs[0]), /保存先への書き込みに失敗したため/);
});

test("単位5：retryable の回数は、理由が変わる・出なくなる・clean で数え直す。一時状態では数えず消さない", () => {
  const saveRetrying = retryableReport([{ category: "retryable", reason: "save-retrying", recordType: "memory", recordId: "m1" }]);
  const readError = retryableReport([{ category: "retryable", reason: "read-error", recordType: "memory", recordId: "m1" }]);
  let counts = applyRetryableEscalation(saveRetrying, {}).counts;
  counts = applyRetryableEscalation(saveRetrying, counts).counts;
  assert.equal(counts["memory:m1"].count, 2);
  // 理由が変わったら数え直す
  const changed = applyRetryableEscalation(readError, counts);
  assert.equal(changed.counts["memory:m1"].count, 1);
  assert.equal(changed.report.findings[0].category, "retryable");
  // 出なくなったら（別の警告だけ）回数は消える
  const other = retryableReport([{ category: "repairLater", reason: "registry-mismatch", recordType: "memory", recordId: "m2" }]);
  assert.deepEqual(applyRetryableEscalation(other, counts).counts, {});
  // clean で消える
  assert.deepEqual(applyRetryableEscalation(retryableReport([], "clean"), counts).counts, {});
  // 一時状態（saving / unsettled）は数えず、回数も消さない（処理中の一時的な食い違いを確定させない）
  for (const state of ["saving", "unsettled"] as const) {
    const transient = applyRetryableEscalation(retryableReport(saveRetrying.findings, state), counts);
    assert.deepEqual(transient.counts, counts, state);
    assert.equal(transient.report.findings[0].category, "retryable", state);
  }
  // 一時状態を挟んでも、確定した確認の連続としては数える（本当の警告を数え直しにしない）
  const third = applyRetryableEscalation(saveRetrying, counts);
  assert.equal(third.report.findings[0].category, "repairLater");
});

test("単位5：ファイル単位の read-error は上限で unreadable-file 相当（#152経路）へ。read-during-save は削除経路へ送らない", () => {
  const fileReadError = retryableReport([{ category: "retryable", reason: "read-error", recordType: "file", path: "Memories/x.md" }]);
  let counts: RetryableCounts = {};
  for (let i = 0; i < 2; i++) counts = applyRetryableEscalation(fileReadError, counts).counts;
  const third = applyRetryableEscalation(fileReadError, counts);
  assert.equal(third.report.findings[0].category, "unknown");
  assert.equal(third.report.findings[0].reason, "unreadable-file");
  assert.equal(third.report.findings[0].path, "Memories/x.md");
  assert.deepEqual(attentionDetailRefsOf(third.report), [], "#152 のファイル経路が扱う");

  const duringSave = retryableReport([{ category: "retryable", reason: "read-during-save", recordType: "file", path: "Memories/y.md" }]);
  counts = {};
  for (let i = 0; i < 2; i++) counts = applyRetryableEscalation(duringSave, counts).counts;
  const thirdDuring = applyRetryableEscalation(duringSave, counts);
  assert.equal(thirdDuring.report.findings[0].category, "repairLater", "保存中かもしれないものは削除経路へ送らない");
  assert.equal(thirdDuring.report.findings[0].reason, "read-during-save");
  assert.match(attentionDetailExplanation(attentionDetailRefsOf(thirdDuring.report)[0]), /ここからは消せません/);

  // 場所の分からないファイル問題（走査未完了）は数えない
  const noPath = retryableReport([{ category: "retryable", reason: "read-error", recordType: "file" }]);
  counts = {};
  for (let i = 0; i < 3; i++) {
    const r = applyRetryableEscalation(noPath, counts);
    counts = r.counts;
    assert.equal(r.report.findings[0].category, "retryable");
  }
  assert.deepEqual(counts, {});
});

test("単位5：背景確認は marker の回数で数え、3回目の確定確認で移行して記録する。一時状態は記録しない", async () => {
  let marker: { build: string; clean: boolean; retryable?: RetryableCounts } | undefined;
  const report = retryableReport([{ category: "retryable", reason: "save-retrying", recordType: "memory", recordId: "m1" }]);
  const deps = (r: ConsistencyReport) => ({
    build: "b1",
    worldKey: async () => "w1",
    readMarker: async () => marker,
    writeMarker: async (_k: string, m: typeof marker) => { marker = m; },
    check: async () => ({ report: r, plan: null }),
  });
  for (let i = 1; i <= 2; i++) {
    const result = await runBackgroundRecoveryCheck(deps(report), true);
    assert.equal(result.kind, "checked");
    if (result.kind === "checked") assert.equal(result.report.findings[0].category, "retryable", `${i}回目`);
    assert.equal(marker?.retryable?.["memory:m1"].count, i, "marker に回数が残る");
    assert.equal(marker?.clean, false);
  }
  // 一時状態（unsettled）は数えず、marker も書き換えない
  const unsettled = await runBackgroundRecoveryCheck(deps(retryableReport(report.findings, "unsettled")), true);
  assert.equal(unsettled.kind, "checked");
  assert.equal(marker?.retryable?.["memory:m1"].count, 2, "一時状態で回数が進まない・消えない");
  // 3回目の確定確認で移行する
  const third = await runBackgroundRecoveryCheck(deps(report), true);
  assert.equal(third.kind, "checked");
  if (third.kind === "checked") {
    assert.equal(third.report.findings[0].category, "repairLater");
    assert.equal(third.report.findings[0].repeated, true);
  }
  assert.equal(marker?.retryable?.["memory:m1"].count, 3);
  // clean になったら回数は消える
  await runBackgroundRecoveryCheck(deps(retryableReport([], "clean")), true);
  assert.equal(marker?.clean, true);
  assert.equal(marker?.retryable, undefined);
});
