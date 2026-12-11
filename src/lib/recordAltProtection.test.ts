/**
 * 代替保護A・Bの決定的テスト。
 * 検出漏れ形状の自由文記録が無害化されること、通常会話が記録として
 * 誤確定されないこと、発言本文が書き換えられないことを固定する。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  captureContextLineForAiTurn,
  classifyAiTurnRecordState,
  isConfirmedRecordTurn,
  looksLikeFreeTextRecord,
  missingProvenanceNoteForTurn,
  shouldNeutraliseInProviderHistory,
} from "./recordAltProtection";
import { buildRecordDraft, renderRecordDraft, type RecordTurnLike } from "./recordDraft";

const turns: RecordTurnLike[] = [
  { role: "user", content: "今日は撮影だった。無難に終えた。", timestamp: "2026-12-11T09:00:00.000Z" },
  { role: "user", content: "ここまで残しておいて。", timestamp: "2026-12-11T09:01:00.000Z" },
];

function structuredTurn() {
  const draft = buildRecordDraft(
    JSON.stringify({
      items: [
        { text: "今日は撮影で、無難に終えた。", provenance: "person_fact", state: "experienced", evidenceQuote: "無難に終えた" },
      ],
      opinionItems: [],
    }),
    turns
  );
  return { role: "ai", content: renderRecordDraft(draft), isRecordTurn: true, recordDraft: draft };
}

test("A: 検証済みペイロードを持つターンだけが記録として確定する", () => {
  const turn = structuredTurn();
  assert.equal(classifyAiTurnRecordState(turn), "structured");
  assert.equal(isConfirmedRecordTurn(turn), true);
  const line = captureContextLineForAiTurn(turn);
  assert.ok(line?.includes("派生物"));
  assert.ok(line?.includes("無難に終えた"));
  assert.equal(missingProvenanceNoteForTurn(turn), null);
});

test("A: 自由文の記録完了主張は記録として確定しない（検出漏れ形状）", () => {
  const turn = { role: "ai", content: "記録しました。今日の撮影は不安だったようですね。" };
  assert.equal(classifyAiTurnRecordState(turn), "free_text_record_like");
  assert.equal(isConfirmedRecordTurn(turn), false);
});

test("A: 旧isRecordTurnフラグだけでは記録として確定しない", () => {
  const turn = { role: "ai", content: "了解、覚えておくね。", isRecordTurn: true };
  assert.equal(isConfirmedRecordTurn(turn), false);
  // ただし履歴無害化の対象には残る（形式継続防止）
  assert.equal(shouldNeutraliseInProviderHistory(turn), true);
});

test("B: 自由文記録風ターンはCapture文脈へ本文を渡さない", () => {
  const turn = { role: "ai", content: "メモしておきました。彼は仕事に不安を感じています。" };
  const line = captureContextLineForAiTurn(turn);
  assert.ok(line?.includes("出所情報なし"));
  assert.ok(!line?.includes("不安"));
  assert.equal(shouldNeutraliseInProviderHistory(turn), true);
  assert.ok(missingProvenanceNoteForTurn(turn)?.includes("出所情報がありません"));
});

test("B: 見出し形式の自由文記録も無害化対象になる", () => {
  const turn = { role: "ai", content: "## 今日の記録\n- 撮影だった\n- 無難に終えた\n- 不安そうだった" };
  assert.equal(classifyAiTurnRecordState(turn), "free_text_record_like");
  assert.equal(shouldNeutraliseInProviderHistory(turn), true);
});

test("B: Markdown往復でペイロードを失った見立て残留も無害化対象になる", () => {
  const turn = { role: "ai", content: "今日は撮影で、無難に終えた。\n\n―― 見立て：仕事に不安があるのだろう。" };
  assert.equal(classifyAiTurnRecordState(turn), "free_text_record_like");
  const line = captureContextLineForAiTurn(turn);
  assert.ok(!line?.includes("不安"));
});

test("通常会話は記録として誤確定されない", () => {
  const normalTexts = [
    "お疲れさま。無難に終えられたならよかったね。",
    "記録的な暑さだね。",
    "メモを取るのが好きなんだね。",
    "保存方法は冷蔵がいいと思うよ。",
    "整理整頓が得意なんだね。",
    "## おすすめの車\n- RAV4\n- ハリアー\n- CX-5",
    "その映画、前に観たよ。ラストがよかった。",
  ];
  for (const content of normalTexts) {
    const turn = { role: "ai", content };
    assert.equal(looksLikeFreeTextRecord(content), false, content);
    assert.equal(classifyAiTurnRecordState(turn), "normal", content);
    assert.equal(captureContextLineForAiTurn(turn), null, content);
    assert.equal(shouldNeutraliseInProviderHistory(turn), false, content);
    assert.equal(missingProvenanceNoteForTurn(turn), null, content);
  }
});

test("ユーザー発言は対象にしない", () => {
  const turn = { role: "user", content: "記録しました、って言ってほしい" };
  assert.equal(classifyAiTurnRecordState(turn), "normal");
  assert.equal(shouldNeutraliseInProviderHistory(turn), false);
});

test("壊れたペイロードは構造化として扱わない", () => {
  const turn = { role: "ai", content: "記録しました。", recordDraft: { version: 1 } };
  assert.equal(classifyAiTurnRecordState(turn), "free_text_record_like");
  assert.equal(isConfirmedRecordTurn(turn), false);
});

test("判定は本文を書き換えない", () => {
  const content = "記録しました。今日の撮影は不安だったようですね。";
  const turn = { role: "ai", content };
  classifyAiTurnRecordState(turn);
  captureContextLineForAiTurn(turn);
  missingProvenanceNoteForTurn(turn);
  assert.equal(turn.content, content);
});
