/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * 根拠保存 ステップ D-0（原文参照の検証コア）の単体テスト。
 *
 * 守りたい不変条件（設計整理 §7.2・§8）：
 * - 解決は「フィンガープリント＋出典文字数の一致」と「全アンカー（index・timestamp）と
 *   矛盾しない候補がちょうど 1 件」の両方を要求する。同一文章の双子は推測で決めない。
 * - 記録 index 先の一致でも timestamp が矛盾すれば解決としない。
 * - 失敗の 3 クラス（原文削除／意思で利用不可／単に解決不能）を区別する。
 *   削除・利用不可の発言は入力の時点で本文を持たず、同一文章の別発言で迂回解決しない。
 * - 決定的・読み取り専用：入力を変更せず、例外ではなく結果型で返す。
 */
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import Module from "node:module";

const ROOT = path.join(__dirname, "..");
const mod = Module as unknown as { _resolveFilename: (request: string, ...rest: unknown[]) => string };
const origResolve = mod._resolveFilename;
mod._resolveFilename = function (request, ...rest) {
  return origResolve.call(this, request.startsWith("@/") ? path.join(ROOT, request.slice(2)) : request, ...rest);
};
const er = require(path.join(ROOT, "lib/evidenceReference.js")) as typeof import("./evidenceReference");
const es = require(path.join(ROOT, "lib/evidenceSelection.js")) as typeof import("./evidenceSelection");
type Turn = import("./evidenceReference").EvidenceReferenceTurn;
type Record_ = import("./types").EvidenceSelectionRecord;

const T0 = "2026-09-25T10:00:00.000Z";
const T1 = "2026-09-25T11:00:00.000Z";
const avail = (content: string, timestamp?: string): Turn => ({ status: "available", content, ...(timestamp ? { timestamp } : {}) });
const src = (userTurns: Turn[]) => ({ status: "available" as const, userTurns });
const recordFor = (index: number, content: string, timestamp?: string): Record_ => ({
  index,
  sourceChars: Array.from(content).length,
  fingerprint: es.sha256FingerprintSync(content),
  ...(timestamp ? { timestamp } : {}),
});

test("正常系：記録 index の発言がそのまま解決し、timestamp と区間まで照合できる", () => {
  const text = "今日は撮影が長かった。でも良い絵が撮れたと思う。";
  const turns = [avail("最初の発言"), avail(text, T0), avail("別の発言")];
  const quote = "良い絵が撮れたと思う。";
  const start = text.indexOf(quote);
  const result = er.verifyEvidenceReference(src(turns), recordFor(1, text, T0), {
    index: 1, start, end: start + quote.length, fingerprint: es.sha256FingerprintSync(quote),
  });
  assert.equal(result.status, "resolved");
  if (result.status !== "resolved") return;
  assert.equal(result.index, 1);
  assert.equal(result.relocated, false);
  assert.equal(result.text, text);
  assert.equal(result.timestamp, T0);
  assert.deepEqual(result.span, { start, end: start + quote.length, text: quote });
  assert.equal(result.spanFailure, null);
});

test("位置情報が無い（旧形式・対応ゲートで落ちた）場合は発言レベルの解決のみで span は null", () => {
  const result = er.verifyEvidenceReference(src([avail("発言その1", T0)]), recordFor(0, "発言その1", T0));
  assert.equal(result.status, "resolved");
  if (result.status !== "resolved") return;
  assert.equal(result.span, null);
  assert.equal(result.spanFailure, null);
});

test("再配置：発言の挿入で index がずれても、timestamp アンカーで一意なら解決し relocated が付く", () => {
  const text = "根拠になる発言です";
  // 記録時は index=0 だったが、外部編集で前に発言が挿入された
  const turns = [avail("挿入された発言"), avail(text, T0)];
  const result = er.verifyEvidenceReference(src(turns), recordFor(0, text, T0));
  assert.equal(result.status, "resolved");
  if (result.status !== "resolved") return;
  assert.equal(result.index, 1);
  assert.equal(result.relocated, true);
});

test("同一文章の双子：timestamp で一意に絞れれば解決、絞れなければ曖昧として解決不能", () => {
  const text = "ありがとう";
  // timestamp が片方だけ一致 → 一意
  const one = er.verifyEvidenceReference(
    src([avail(text, T1), avail(text, T0)]),
    recordFor(1, text, T0),
  );
  assert.equal(one.status, "resolved");
  if (one.status === "resolved") assert.equal(one.index, 1);
  // 記録に timestamp が無い双子 → 記録 index に候補があっても推測で決めない
  const twin = er.verifyEvidenceReference(src([avail(text), avail(text)]), recordFor(0, text));
  assert.deepEqual(twin, { status: "unresolvable", reason: "ambiguous", candidateCount: 2 });
  // 同一 timestamp の真の双子も曖昧
  const trueTwin = er.verifyEvidenceReference(
    src([avail(text, T0), avail(text, T0)]),
    recordFor(0, text, T0),
  );
  assert.deepEqual(trueTwin, { status: "unresolvable", reason: "ambiguous", candidateCount: 2 });
});

test("timestamp 矛盾：記録 index 先でフィンガープリントが一致しても、timestamp が矛盾すれば解決としない", () => {
  const text = "同じ文章の別発言";
  const result = er.verifyEvidenceReference(src([avail(text, T1)]), recordFor(0, text, T0));
  assert.deepEqual(result, { status: "unresolvable", reason: "timestamp-contradiction", candidateCount: 1 });
  // 候補側に timestamp が無い場合も、記録のアンカーとは矛盾として扱う
  const missing = er.verifyEvidenceReference(src([avail(text)]), recordFor(0, text, T0));
  assert.deepEqual(missing, { status: "unresolvable", reason: "timestamp-contradiction", candidateCount: 1 });
  // 同じ時刻の別表記（タイムゾーン違い）は矛盾ではない
  const sameInstant = er.verifyEvidenceReference(
    src([avail(text, "2026-09-25T19:00:00.000+09:00")]),
    recordFor(0, text, T0),
  );
  assert.equal(sameInstant.status, "resolved");
});

test("フィンガープリント不一致・出典文字数不一致・index 範囲外は解決不能（理由を区別する）", () => {
  const turns = [avail("書き換えられた発言", T0)];
  const edited = er.verifyEvidenceReference(src(turns), recordFor(0, "元の発言です", T0));
  assert.deepEqual(edited, { status: "unresolvable", reason: "fingerprint-mismatch" });
  // フィンガープリントは合うが出典文字数が違う（片方だけでは足りない）
  const rec = recordFor(0, "書き換えられた発言", T0);
  const charsOnly = er.verifyEvidenceReference(src(turns), { ...rec, sourceChars: rec.sourceChars + 1 });
  assert.deepEqual(charsOnly, { status: "unresolvable", reason: "fingerprint-mismatch" });
  // index 範囲外で候補も無い
  const out = er.verifyEvidenceReference(src(turns), recordFor(5, "存在しない発言"));
  assert.deepEqual(out, { status: "unresolvable", reason: "index-out-of-range" });
  // index 範囲外でも一意な候補があれば再配置として解決する（先行発言の削除で縮んだ場合）
  const shrunk = er.verifyEvidenceReference(src([avail("残った発言", T0)]), recordFor(3, "残った発言", T0));
  assert.equal(shrunk.status, "resolved");
  if (shrunk.status === "resolved") assert.equal(shrunk.relocated, true);
});

test("失敗クラス (a) 原文削除：会話レベル・発言レベルとも original-deleted。同一文章の別発言で迂回しない", () => {
  const text = "削除された発言";
  assert.deepEqual(er.verifyEvidenceReference({ status: "deleted" }, recordFor(0, text)), { status: "original-deleted" });
  const turns: Turn[] = [{ status: "deleted" }, avail(text, T0)];
  assert.deepEqual(er.verifyEvidenceReference(src(turns), recordFor(0, text, T0)), { status: "original-deleted" });
});

test("失敗クラス (b) 意思で利用不可：will-blocked を返し、本文は入力に存在しない。双子で迂回しない", () => {
  const text = "撤回された発言";
  assert.deepEqual(er.verifyEvidenceReference({ status: "will-blocked" }, recordFor(0, text)), { status: "will-blocked" });
  // 利用不可の発言は本文を持たない形でしか渡せない（型の時点で取得経路が無い）。
  // 実行時にも、本文らしき余分なプロパティが付いていても読まれないことを確認する。
  const blocked = { status: "will-blocked", content: text } as unknown as Turn;
  const turns: Turn[] = [blocked, avail(text, T0)];
  assert.deepEqual(er.verifyEvidenceReference(src(turns), recordFor(0, text, T0)), { status: "will-blocked" });
  assert.equal("content" in ({ status: "will-blocked" } as Turn), false);
});

test("区間照合の失敗は発言レベルの解決を潰さず、spanFailure として区別する", () => {
  const text = "区間を照合する発言です";
  const turns = [avail(text, T0)];
  const rec = recordFor(0, text, T0);
  const wrongIndex = er.verifyEvidenceReference(src(turns), rec, {
    index: 1, start: 0, end: 2, fingerprint: es.sha256FingerprintSync(text.slice(0, 2)),
  });
  assert.equal(wrongIndex.status, "resolved");
  if (wrongIndex.status === "resolved") {
    assert.equal(wrongIndex.span, null);
    assert.equal(wrongIndex.spanFailure, "position-index-mismatch");
  }
  const outOfRange = er.verifyEvidenceReference(src(turns), rec, {
    index: 0, start: 0, end: text.length + 1, fingerprint: es.sha256FingerprintSync(text),
  });
  assert.equal(outOfRange.status, "resolved");
  if (outOfRange.status === "resolved") assert.equal(outOfRange.spanFailure, "span-out-of-range");
  const fpMismatch = er.verifyEvidenceReference(src(turns), rec, {
    index: 0, start: 0, end: 2, fingerprint: es.sha256FingerprintSync("別の文字列"),
  });
  assert.equal(fpMismatch.status, "resolved");
  if (fpMismatch.status === "resolved") assert.equal(fpMismatch.spanFailure, "span-fingerprint-mismatch");
});

test("コードポイント数え方：サロゲートペアを含む発言でも出典文字数が一致し、区間は UTF-16 オフセットで切れる", () => {
  const text = "絵文字😀を含む発言です。後半の文です。";
  const rec = recordFor(0, text, T0);
  assert.equal(rec.sourceChars, Array.from(text).length);
  assert.notEqual(rec.sourceChars, text.length, "UTF-16 長とは異なる前提");
  const quote = "後半の文です。";
  const start = text.indexOf(quote);
  const result = er.verifyEvidenceReference(src([avail(text, T0)]), rec, {
    index: 0, start, end: start + quote.length, fingerprint: es.sha256FingerprintSync(quote),
  });
  assert.equal(result.status, "resolved");
  if (result.status === "resolved") assert.equal(result.span?.text, quote);
});

test("壊れた選択レコードは例外ではなく invalid-record として返す", () => {
  const turns = src([avail("発言", T0)]);
  const good = recordFor(0, "発言", T0);
  for (const bad of [
    { ...good, index: -1 },
    { ...good, index: 0.5 },
    { ...good, sourceChars: 0 },
    { ...good, fingerprint: "XYZ" },
    { ...good, timestamp: "not-a-date" },
  ]) {
    assert.deepEqual(er.verifyEvidenceReference(turns, bad), { status: "unresolvable", reason: "invalid-record" });
  }
});

test("決定的・読み取り専用：入力を変更せず、同じ入力からは同じ結果になる", () => {
  const turns = [avail("発言その1", T0), avail("発言その2", T1)];
  const rec = recordFor(1, "発言その2", T1);
  const before = JSON.stringify({ turns, rec });
  const a = er.verifyEvidenceReference(src(turns), rec);
  const b = er.verifyEvidenceReference(src(turns), rec);
  assert.deepEqual(a, b);
  assert.equal(JSON.stringify({ turns, rec }), before, "入力は変更されない");
});

test("監査ラッパ：全レコードの結果と件数を返し、旧形式（選択レコードなし）は空で区別できる", () => {
  const turns = [avail("発言その1", T0), { status: "will-blocked" } as Turn, avail("発言その3", T1)];
  const selection = [recordFor(0, "発言その1", T0), recordFor(1, "撤回された発言"), recordFor(2, "書き換えられた発言", T1)];
  const audit = er.auditEvidenceReferences(src(turns), selection);
  assert.equal(audit.hasSelectionRecords, true);
  assert.deepEqual(audit.counts, { resolved: 1, originalDeleted: 0, willBlocked: 1, unresolvable: 1 });
  assert.equal(audit.results[0].result.status, "resolved");
  assert.equal(audit.results[1].result.status, "will-blocked");
  assert.equal(audit.results[2].result.status, "unresolvable");

  const legacy = er.auditEvidenceReferences(src(turns), undefined);
  assert.equal(legacy.hasSelectionRecords, false);
  assert.deepEqual(legacy.results, []);
  assert.deepEqual(legacy.counts, { resolved: 0, originalDeleted: 0, willBlocked: 0, unresolvable: 0 });
});

test("監査ラッパ：位置情報は index で対応付け、同じ index が複数あれば渡さない（発言レベルのみ検証）", () => {
  const text = "監査対象の発言です";
  const quote = "監査対象";
  const position = { index: 0, start: 0, end: quote.length, fingerprint: es.sha256FingerprintSync(quote) };
  const one = er.auditEvidenceReferences(src([avail(text, T0)]), [recordFor(0, text, T0)], [position]);
  assert.equal(one.results[0].result.status, "resolved");
  if (one.results[0].result.status === "resolved") assert.equal(one.results[0].result.span?.text, quote);
  const dup = er.auditEvidenceReferences(src([avail(text, T0)]), [recordFor(0, text, T0)], [position, position]);
  assert.equal(dup.results[0].result.status, "resolved");
  if (dup.results[0].result.status === "resolved") {
    assert.equal(dup.results[0].result.span, null);
    assert.equal(dup.results[0].result.spanFailure, null);
  }
});
