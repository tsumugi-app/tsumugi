/**
 * Recovery通常ユーザー向け表示の回帰テスト（純粋関数＋表示条件のsource-inspection。DOM/Reactのtest harnessは無い）。
 * 表示の元になる確認結果（ConsistencyReport）の分類そのものは`vaultConsistency.test.ts`。
 * 実行方法：`npm run test:recovery-ui-text`。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { attentionDetailExplanation, attentionSections, saveHeldReasonText, CATEGORY_TEXT, DELETE_EXIT_ACTION_TEXT, deriveRecoveryUserView, MULTIPLE_COPIES_ACTION_TEXT, NO_EXIT_YET_ACTION_TEXT, recoveryAllowsLatest, RECOVERY_ATTENTION_TEXT, RECOVERY_REPAIR_BUTTON, UNREADABLE_FILE_ACTION_TEXT } from "./vaultRecoveryUserView";
import { NEXT_ACTION_TEXT } from "./vaultAutoRepair";
import type { ConsistencyCategory, ConsistencyReport, ConsistencyState } from "./vaultConsistency";

const report = (state: ConsistencyState, counts: Partial<Record<ConsistencyCategory, number>> = {}, repairableIds: string[] = []): ConsistencyReport => {
  const all = { saving: 0, repairable: 0, repairLater: 0, needsChoice: 0, retryable: 0, unknown: 0, ...counts };
  return {
    state, settled: state !== "unsettled", findings: [], counts: all, repairableIds,
    repairTargets: repairableIds.map((recordId) => ({ action: "apply" as const, reason: "local-only" as const, recordType: "memory" as const, recordId })),
    groups: (Object.entries(all) as [ConsistencyCategory, number][]).filter(([, n]) => n > 0).map(([category, count]) => ({ category, reason: "other", recordType: "memory", count })),
  };
};
const strip = (src: string) => src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
const userBlock = () => {
  const settings = fs.readFileSync("src/components/SettingsPanel.tsx", "utf8");
  return strip(settings.slice(settings.indexOf("Recovery（通常ユーザー向け）"), settings.indexOf('{showAdvancedVaultTools && vaultStatus === "connected" && vaultHandle && (')));
};

test("A: 正常（確定した確認で問題なし）→ Recovery表示なし、「最新」を出してよい", () => {
  for (const [status, r] of [[{ kind: "clean" }, null], [{ kind: "plan" }, report("clean")], [{ kind: "done" }, report("clean")]] as const) {
    const view = deriveRecoveryUserView(status, r); assert.deepEqual(view, { kind: "none" }); assert.equal(recoveryAllowsLatest(view), true);
  }
});
test("未確認・確認中は「最新」と断定しない（確認できなかった場合は、何も断定せず理由を示す）", () => {
  for (const kind of ["idle", "scanning"]) { const view = deriveRecoveryUserView({ kind }, null); assert.equal(view.kind, "pending"); assert.equal(recoveryAllowsLatest(view), false); }
  const failed = deriveRecoveryUserView({ kind: "idle" }, null, { detectionFailed: true });
  assert.deepEqual(failed, { kind: "unknown" }); assert.equal(recoveryAllowsLatest(failed), false);
});
test("B: 確認が必要な記録あり／修復の途中 → 異常表示。「最新」は出さない。修復ボタンは直せる記録があるときだけ", () => {
  const needsChoice = deriveRecoveryUserView({ kind: "plan" }, report("attention", { needsChoice: 2 }));
  assert.ok(needsChoice.kind === "attention" && !needsChoice.canRepair); assert.equal(recoveryAllowsLatest(needsChoice), false);
  const repairable = deriveRecoveryUserView({ kind: "plan" }, report("attention", { repairable: 3 }, ["a", "b", "c"]));
  assert.ok(repairable.kind === "attention" && repairable.canRepair);
  assert.equal(deriveRecoveryUserView({ kind: "interrupted" }, null).kind, "interrupted");
  assert.equal(RECOVERY_ATTENTION_TEXT, "保存先に確認が必要な記録があります"); assert.equal(RECOVERY_REPAIR_BUTTON, "直す");
});
test("保存待ち・未確定は異常とも成功とも言わない", () => {
  const saving = deriveRecoveryUserView({ kind: "plan" }, report("saving", { saving: 4 }));
  assert.deepEqual(saving, { kind: "saving", count: 4, checking: false }); assert.equal(recoveryAllowsLatest(saving), false);
  const unsettled = deriveRecoveryUserView({ kind: "plan" }, report("unsettled", { needsChoice: 1 }));
  assert.equal(unsettled.kind, "unsettled"); assert.equal(recoveryAllowsLatest(unsettled), false);
});
test("修復中は修復中表示。「最新」は出さない", () => {
  const view = deriveRecoveryUserView({ kind: "executing" }, report("attention", { repairable: 1 }, ["a"])); assert.equal(view.kind, "repairing"); assert.equal(recoveryAllowsLatest(view), false);
});
test("C: 修復成功後（確認し直して問題なし）→ Recovery表示が消え、最新に戻る", () => {
  assert.equal(deriveRecoveryUserView({ kind: "plan" }, report("attention", { repairable: 1 }, ["a"])).kind, "attention");
  assert.deepEqual(deriveRecoveryUserView({ kind: "clean" }, report("clean")), { kind: "none" });
});
test("D: 修復失敗 → 最新と誤表示せず、理由を出し、結果を隠さない", () => {
  const view = deriveRecoveryUserView({ kind: "error", message: "復旧を開始できませんでした。" }, report("attention", { repairable: 1 }, ["a"]));
  assert.ok(view.kind === "attention" && view.message === "復旧を開始できませんでした。" && !view.canRepair && view.sections.length === 1);
  assert.equal(recoveryAllowsLatest(view), false);
  const noReport = deriveRecoveryUserView({ kind: "error", message: "x" }, null);
  assert.ok(noReport.kind === "attention" && noReport.message === "x");
});
test("E: 開発者向け診断は debugLog=1（showAdvancedVaultTools）の中だけにあり、通常UIには出ない", () => {
  const settings = fs.readFileSync("src/components/SettingsPanel.tsx", "utf8");
  const devStart = settings.indexOf('{showAdvancedVaultTools && vaultStatus === "connected" && vaultHandle && (');
  assert.ok(devStart > 0, "the old Recovery block is behind showAdvancedVaultTools");
  const userStart = settings.indexOf("Recovery（通常ユーザー向け）");
  assert.ok(userStart > 0 && userStart < devStart, "the user-facing block sits before the developer block");
  const user = userBlock(), dev = settings.slice(devStart);
  for (const text of ["この端末に残っている古い記録の確認", "古い記録のうち", "古い記録を整理する", "RecoveryMemoryDiagnosticPanel", "recoveryHeadingText", "onRunRecoveryDryRun", "onExecuteRecoveryApply"]) assert.ok(!user.includes(text), `user UI must not contain: ${text}`);
  assert.ok(dev.includes("recoveryHeadingText") && dev.includes("古い記録を整理する") && dev.includes("RecoveryMemoryDiagnosticPanel"), "developer tools are kept");
  assert.ok(user.includes("RECOVERY_REPAIR_BUTTON") && user.includes("onUserRepair") && user.includes("onRecheckRecovery"));
  assert.ok(!/この端末に残っている古い記録の確認/.test(settings.slice(0, devStart).replace(/\/\*[\s\S]*?\*\//g, "")), "no always-on heading outside the developer block");
});
test("「✓ 最新の状態です」はRecoveryの異常・保存待ち・未確認の間は出ない（保存先の統合表示にだけ依存して誤表示しない）", () => {
  const settings = fs.readFileSync("src/components/SettingsPanel.tsx", "utf8");
  assert.ok(settings.includes('vaultStatusView.kind === "latest" && recoveryAllowsLatest(recoveryUserView)'));
});
test("Settingsを開くこととRecovery確認は結びつかない。背景の確認はstartup後に、読み取りの確認だけを行う", () => {
  const chat = strip(fs.readFileSync("src/components/ChatScreen.tsx", "utf8"));
  const start = chat.indexOf("async function startRecoveryBackgroundCheck("), end = chat.indexOf("async function handleUserRepair()");
  const check = chat.slice(start, end);
  assert.ok(start > 0 && end > start);
  assert.ok(!/settingsOpen/.test(check) && !/settingsOpen[^\n]*recoveryDetection|recoveryDetection[^\n]*settingsOpen/.test(chat), "no Settings-open trigger");
  assert.ok(check.includes("runBackgroundRecoveryCheck(") && !/applyRecovery\(|resumeNarrowRepairForUser|runLegacyHeldCleanup|executeNarrow/.test(check), "the background check never repairs or cleans up");
  assert.ok(/runProductionBootstrapOnce\(vaultHandle\)[\s\S]*\.then\(\(\) => startRecoveryBackgroundCheck\(vaultHandle\)\)/.test(chat), "started after the normal startup (bootstrap) settles");
});
test("ユーザー向け「修復する」は、今のバージョンで直せる記録だけを自動修復で直す（限定修復は途中で止まったものの続きだけ）", () => {
  const chat = strip(fs.readFileSync("src/components/ChatScreen.tsx", "utf8"));
  const handler = chat.slice(chat.indexOf("async function handleUserRepair()"), chat.indexOf("async function handleExecuteRecoveryApply("));
  assert.ok(handler.includes("report.repairTargets.length === 0") && handler.includes("runProductionVaultAutoRepair("), "only the repair targets, through the auto repair (backup first)");
  assert.ok(!handler.includes("handleExecuteRecoveryApply(") || handler.includes('resumed === "not-repairable"'), "the plain Recovery Apply is only used to resume an interrupted one");
  assert.ok(handler.includes("resumeNarrowRepairForUser(") && !handler.includes("runNarrowRepairPreflight") && !handler.includes("runExplicitMemoryRepair"));
});
test("通常UIの再確認は読み取りだけの「もう一度確認する」。開発者向けの「確認する」（dry-run）や古い記録の整理は出さない", () => {
  const user = userBlock();
  for (const text of ["古い記録", "onRunRecoveryDryRun", "確認してください"]) assert.ok(!user.includes(text), text);
  const chat = strip(fs.readFileSync("src/components/ChatScreen.tsx", "utf8"));
  const recheck = chat.slice(chat.indexOf("function handleRecheckRecovery()"), chat.indexOf("async function handleUserRepair()"));
  assert.ok(recheck.includes("startRecoveryBackgroundCheck(vaultHandle, true)") && !/applyRecovery|handleExecuteRecoveryApply|resumeNarrow/.test(recheck), "read-only re-check");
});
test("「もう一度確認する」は、前回の確認が終わっていれば必ずもう一度確認し、実行中は待ちに入れて終わり次第もう一度確認する。走査は重ねない", () => {
  const chat = strip(fs.readFileSync("src/components/ChatScreen.tsx", "utf8"));
  const recheck = chat.slice(chat.indexOf("function handleRecheckRecovery()"), chat.indexOf("async function handleUserRepair()"));
  assert.ok(recheck.includes("recoveryRecheckQueueRef.current.request(recoveryCheckInFlightRef.current, vaultGenerationRef.current)"), "an in-flight press is queued, not dropped");
  assert.ok(recheck.includes("recoveryDetectionRanRef.current = false;"), "a press after the check finished re-checks");
  const start = chat.slice(chat.indexOf("async function startRecoveryBackgroundCheck("), chat.indexOf("async function runRecoveryBackgroundCheckOnce("));
  assert.ok(start.includes("recoveryCheckInFlightRef.current = generation;") && /finally \{\s+if \(recoveryCheckInFlightRef\.current === generation\) recoveryCheckInFlightRef\.current = null;/.test(start), "the in-flight mark is always cleared");
  assert.ok(start.includes("recoveryRecheckQueueRef.current.take(generation, vaultGenerationRef.current)") && start.includes("void startRecoveryBackgroundCheck(handle, true);"), "the queued press runs once the current check finishes");
});

test("同じ記録が複数のファイルにある場合：「内容を見る」で確認でき、余分なものを選んで消せることを案内する。選べる記録が混ざれば両方を案内する", () => {
  const withGroups = (reasons: ("multiple-copies" | "different-content")[]) => attentionSections({ ...report("attention", { needsChoice: reasons.length }), groups: reasons.map((reason) => ({ category: "needsChoice" as const, reason, recordType: "memory" as const, count: 1 })) });
  assert.equal(withGroups(["multiple-copies"])[0].action, MULTIPLE_COPIES_ACTION_TEXT);
  assert.ok(withGroups(["multiple-copies"])[0].action?.includes("「内容を見る」で、どの記録か確認できます"));
  assert.ok(withGroups(["multiple-copies"])[0].action?.includes("余分なものを選んで消すこともできます"));
  assert.ok(!withGroups(["multiple-copies"])[0].action?.includes("消すことはできません"));
  assert.ok(withGroups(["multiple-copies", "different-content"])[0].action?.includes("内容を見る"));
  assert.equal(withGroups(["different-content"])[0].action, undefined);
});

test("単位5：repairLaterは出口がある理由（消す・やり直す・やめる）と無い理由（read-during-save）を分けて案内する", () => {
  const withReasons = (reasons: string[]) => attentionSections({ ...report("attention", { repairLater: reasons.length }), groups: reasons.map((reason) => ({ category: "repairLater" as const, reason: reason as never, recordType: "memory" as const, count: 1 })) })[0].action;
  for (const reason of ["registry-mismatch", "file-shape", "management-unreadable", "save-held", "place-unknown", "save-retrying", "read-error", "record-changed"]) {
    assert.equal(withReasons([reason]), DELETE_EXIT_ACTION_TEXT, reason);
  }
  assert.equal(withReasons(["read-during-save"]), NO_EXIT_YET_ACTION_TEXT);
  const mixed = withReasons(["registry-mismatch", "read-during-save"]) ?? "";
  assert.ok(mixed.includes(DELETE_EXIT_ACTION_TEXT) && mixed.includes(`それ以外の記録は、${NO_EXIT_YET_ACTION_TEXT}`), mixed);
});

test("単位5：unknownは消す出口（trace/invalid-local/record-file-*）・ファイル削除（unreadable-file）・出口なし（other）を混在でも分けて案内する", () => {
  const withReasons = (reasons: string[]) => attentionSections({ ...report("attention", { unknown: reasons.length }), groups: reasons.map((reason) => ({ category: "unknown" as const, reason: reason as never, recordType: "memory" as const, count: 1 })) })[0].action;
  assert.equal(withReasons(["trace-without-file"]), DELETE_EXIT_ACTION_TEXT);
  assert.equal(withReasons(["invalid-local"]), DELETE_EXIT_ACTION_TEXT);
  assert.equal(withReasons(["trace-without-file", "invalid-local"]), DELETE_EXIT_ACTION_TEXT);
  assert.equal(withReasons(["unreadable-file"]), UNREADABLE_FILE_ACTION_TEXT);
  assert.equal(withReasons(["record-file-missing"]), DELETE_EXIT_ACTION_TEXT);
  assert.equal(withReasons(["record-file-unreadable"]), DELETE_EXIT_ACTION_TEXT);
  assert.equal(withReasons(["unreadable-file", "record-file-unreadable"]), `${UNREADABLE_FILE_ACTION_TEXT} ${DELETE_EXIT_ACTION_TEXT}`);
  const fileAndTrace = withReasons(["unreadable-file", "trace-without-file"]) ?? "";
  assert.ok(fileAndTrace.includes(UNREADABLE_FILE_ACTION_TEXT) && fileAndTrace.includes(DELETE_EXIT_ACTION_TEXT) && !fileAndTrace.includes(NO_EXIT_YET_ACTION_TEXT), fileAndTrace);
  const traceAndNoExit = withReasons(["trace-without-file", "other"]) ?? "";
  assert.ok(traceAndNoExit.includes(DELETE_EXIT_ACTION_TEXT) && traceAndNoExit.includes(`それ以外の記録は、${NO_EXIT_YET_ACTION_TEXT}`), traceAndNoExit);
  const all = withReasons(["unreadable-file", "invalid-local", "other"]) ?? "";
  assert.ok(all.includes(UNREADABLE_FILE_ACTION_TEXT) && all.includes(DELETE_EXIT_ACTION_TEXT) && all.includes(NO_EXIT_YET_ACTION_TEXT), all);
});

test("単位5：詳細の説明は出口があるものを「この警告を消す方法を見る」へ案内する", () => {
  const explain = (reason: string, heldReason?: string) => attentionDetailExplanation({ category: "repairLater", reason: reason as never, recordType: "memory", ...(heldReason ? { heldReason } : {}) });
  for (const reason of ["registry-mismatch", "file-shape", "trace-without-file", "invalid-local", "multiple-copies"]) {
    assert.match(explain(reason), /「この警告を消す方法を見る」で、.*消せるかどうか確認できます/, reason);
    assert.doesNotMatch(explain(reason), /消すことはできません/, reason);
  }
  assert.match(explain("registry-mismatch", "ledger-differs"), /消せるかどうか確認できます/);
  for (const reason of ["management-unreadable", "place-unknown", "record-file-unreadable", "record-file-missing"]) {
    assert.match(explain(reason), /「この警告を消す方法を見る」で、「この記録の保存をやめて、警告を消す」を選べる場合があります/, reason);
  }
});

test("単位4：分類の注記と次の操作は、消せるものと消せないものが混ざる前提で「内容を見る」確認を案内する", () => {
  for (const category of ["repairLater", "unknown"] as const) {
    assert.match(CATEGORY_TEXT[category].note, /消す選択肢があるものは、「内容を見る」で確認できます/);
    assert.match(NEXT_ACTION_TEXT[category], /「内容を見る」で、どの記録か、消せるかどうか確認できます/);
    assert.doesNotMatch(NEXT_ACTION_TEXT[category], /直したり消したりすることはできません/);
  }
  assert.match(CATEGORY_TEXT.repairLater.note, /今のバージョンでは自動で直せません/);
});

test("単位5：保存が止められた理由は平易な言葉に翻訳され、生値は出ない", () => {
  const cases: [string, RegExp][] = [
    ["vault-identity-mismatch", /前に使っていた保存先と違うため/],
    ["canonical-record-missing", /端末に記録が見つからないため/],
    ["markdown-write-failed", /書き込みに失敗したため/],
    ["registry-write-failed", /書き込みに失敗したため/],
    ["verify-history-mismatch", /書き込んだ後の確認で食い違い/],
    ["verify-markdown-mismatch", /書き込んだ後の確認で食い違い/],
    ["markdown-unreadable", /保存先のファイルを読み取れないため/],
    ["memory-dayfile-unreadable", /保存先のファイルを読み取れないため/],
    ["registry-unreadable", /管理用のファイルを読み取れないため/],
    ["history-meta-unreadable", /管理用のファイルを読み取れないため/],
    ["memory-dayfile-not-mergeable", /同じ日のファイルへ、この記録を追加できないため/],
    ["markdown-conflict", /食い違うため、自動では上書きせず/],
    ["source-tombstoned", /削除済みの記録のため/],
    ["unknown-record-type:person", /種類を今のバージョンでは扱えないため/],
  ];
  for (const [heldReason, pattern] of cases) {
    const text = saveHeldReasonText(heldReason);
    assert.ok(text, heldReason);
    assert.match(text, pattern, heldReason);
    assert.doesNotMatch(text, new RegExp(heldReason.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "生値を出さない");
  }
  assert.equal(saveHeldReasonText(undefined), null);
  assert.equal(saveHeldReasonText("something-else"), null);
});

test("単位5：save-held の詳細説明は理由別出口を案内する（やり直す／やめる／痕跡／選び直し）", () => {
  const explain = (heldReason: string, backend?: string) =>
    attentionDetailExplanation({ category: "repairLater", reason: "save-held", recordType: "conversation", heldReason }, { backend });
  assert.match(explain("markdown-write-failed"), /書き込みに失敗したため/);
  assert.match(explain("markdown-write-failed"), /「保存をやり直す」か「この記録の保存をやめて、警告を消す」を選べます/);
  assert.match(explain("canonical-record-missing"), /痕跡だけを消せるかどうか/);
  assert.match(explain("vault-identity-mismatch"), /「変更する」から選び直せます/);
  assert.doesNotMatch(explain("vault-identity-mismatch", "opfs"), /「変更する」/);
  assert.match(explain("vault-identity-mismatch", "opfs"), /バックアップを作成/);
  assert.match(explain("source-tombstoned"), /詳細な管理/);
});

test("単位5：上限移行後の詳細説明は、繰り返したことと出口を言う。単発は再確認のまま", () => {
  const repeated = (reason: string) => attentionDetailExplanation(
    { category: "repairLater", reason: reason as never, recordType: "memory", repeated: true });
  assert.match(repeated("read-error"), /何度確認しても保存先のファイルを読めない/);
  assert.match(repeated("read-error"), /消せるかどうか確認できます/);
  assert.match(repeated("record-changed"), /保存をやめて、警告を消す/);
  assert.match(repeated("read-during-save"), /ここからは消せません/);
  const single = attentionDetailExplanation({ category: "retryable", reason: "read-error", recordType: "memory" });
  assert.match(single, /もう一度確認する/);
  assert.doesNotMatch(single, /何度確認しても/);
});
