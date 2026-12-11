/**
 * 三値記録検出器の影導入の決定的テスト。
 * 守ること：(1) 影観測が挙動を変えない（結果を返さず、例外でも止まらない）、
 * (2) 保存形状が件数のみで本文・人物名・検索語を持ち得ない、
 * (3) 保持期間と削除手段、(4) v5 形状（見返目的節・宣言形・要約のみ）の判定。
 * 分類分布は分類精度ではない（件数から正誤は主張しない）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  addRecordDetectorShadowCount,
  binaryRecordRequestGuess,
  detectRecordRequest,
  observeRecordDetectorShadow,
  pruneRecordDetectorShadowCounts,
  sanitizeRecordDetectorShadowCounts,
  RECORD_DETECTOR_SHADOW_EXTERNAL_SENDING_ENABLED,
  RECORD_DETECTOR_SHADOW_RETENTION_DAYS,
} from "./recordDetectorShadow";

test("見返目的節は閲覧要求に誤読されず、記録依頼フレームが勝つ", () => {
  assert.equal(detectRecordRequest("メモしといて、あとで見返すから").value, "record");
  assert.equal(detectRecordRequest("あとで見返せるように残しておいて").value, "record");
  assert.equal(detectRecordRequest("前の記録、見返したい").value, "not_record");
  assert.equal(detectRecordRequest("保存したメモを見せて").value, "not_record");
});

test("宣言形・要約のみは indeterminate、取消は not_record", () => {
  assert.equal(detectRecordRequest("メモしとくね").value, "indeterminate");
  assert.equal(detectRecordRequest("まとめてほしい").value, "indeterminate");
  assert.equal(detectRecordRequest("整理して残して").value, "record");
  assert.equal(detectRecordRequest("メモしておいて。あ、やっぱりいいや").value, "not_record");
  assert.equal(detectRecordRequest("記録しないで").value, "not_record");
  assert.equal(detectRecordRequest("これは自分で控えておくね").value, "not_record");
});

test("影観測は結果を返さず、保存先が無くても例外を投げない（挙動不変）", () => {
  // Node 環境には window が無い：観測は静かに何もしない
  assert.equal(observeRecordDetectorShadow("記録しておいて"), undefined);
  assert.equal(observeRecordDetectorShadow(""), undefined);
  assert.equal(RECORD_DETECTOR_SHADOW_EXTERNAL_SENDING_ENABLED, false);
});

test("件数加算は分類・操作・二値不一致のみを数え、本文を持たない", () => {
  let counts = addRecordDetectorShadowCount(
    { days: {} }, "2026-12-11",
    detectRecordRequest("メモしといて、あとで見返すから"),
    binaryRecordRequestGuess("メモしといて、あとで見返すから"));
  counts = addRecordDetectorShadowCount(
    counts, "2026-12-11",
    detectRecordRequest("メモしとくね"), binaryRecordRequestGuess("メモしとくね"));
  const day = counts.days["2026-12-11"];
  assert.equal(day.total, 2);
  assert.equal(day.record, 1);
  assert.equal(day.indeterminate, 1);
  assert.equal(day.binaryDisagree, 1); // 二値は「メモしといて」を見逃す
  const serialised = JSON.stringify(counts);
  assert.ok(!serialised.includes("見返す"));
  assert.ok(!serialised.includes("メモ"));
});

test("保存形状の検証は件数以外の欄を落とす", () => {
  const dirty = {
    days: {
      "2026-12-11": {
        total: 3, record: 1, notRecord: 1, indeterminate: 1,
        operations: { create: 1, "本文": 5 },
        binaryAgree: 2, binaryDisagree: 1,
        text: "会話本文", person: "人物名",
      },
      "not-a-date": { total: 99 },
    },
    extra: "x",
  };
  const clean = sanitizeRecordDetectorShadowCounts(dirty);
  assert.deepEqual(Object.keys(clean.days), ["2026-12-11"]);
  assert.deepEqual(clean.days["2026-12-11"].operations, { create: 1 });
  assert.ok(!JSON.stringify(clean).includes("会話本文"));
  assert.ok(!JSON.stringify(clean).includes("人物名"));
});

test("保持期間を超えたバケットは捨てられる", () => {
  const counts = {
    days: {
      "2026-01-01": { total: 1, record: 1, notRecord: 0, indeterminate: 0, operations: {}, binaryAgree: 1, binaryDisagree: 0 },
      "2026-12-11": { total: 2, record: 0, notRecord: 2, indeterminate: 0, operations: {}, binaryAgree: 2, binaryDisagree: 0 },
    },
  };
  const pruned = pruneRecordDetectorShadowCounts(counts, "2026-12-11");
  assert.deepEqual(Object.keys(pruned.days), ["2026-12-11"]);
  assert.equal(RECORD_DETECTOR_SHADOW_RETENTION_DAYS, 90);
});
