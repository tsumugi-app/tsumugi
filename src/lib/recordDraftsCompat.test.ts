/**
 * 出所メタデータ方式Bの先行導入：`recordDrafts` 限定の互換性保護の決定的テスト。
 * 往復保持・外部編集形状・破損fail-soft・競合順序（欠落・マーカー・確認済み）・
 * 混在バージョン模擬・切り戻し形状を固定する。
 * 実行方法：`npm run test:record-drafts-compat`。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { conversationToMarkdown, parseConversationMarkdown, parseFrontmatter } from "./markdown";
import { conversationsSemanticEqual, mergeConversationForApply } from "./vault";
import {
  parseRecordDrafts,
  recordDraftsSemanticallyEqual,
  resolvePreservedRecordDrafts,
  PRESERVED_CONVERSATION_FRONTMATTER_KEYS,
} from "./recordDraftsCompat";
import type { Conversation } from "./types";
import type { RecordDraft } from "./recordDraft";

const TURN_TS = "2026-12-11T01:02:00.000Z";
const draft: RecordDraft = {
  version: 1,
  status: "complete",
  items: [{
    id: "record-item-0",
    text: "駅の近くで少し休める場所を探している。",
    provenance: "person_fact",
    state: "stated",
    evidenceQuote: "少し休める場所を探している",
    evidenceTurnIndex: 0,
  }],
  opinionItems: [],
  validation: { droppedItemCount: 0, reasons: [] },
  derivative: true,
};
const payloadDoc = JSON.stringify({ v: 1, entries: { [TURN_TS]: { payload: draft } } });
const markerDoc = (boundary: string, state = "corrected") =>
  JSON.stringify({ v: 1, entries: { [TURN_TS]: { expired: { state, boundary } } } });

function conversation(preservedRecordDrafts?: string): Conversation {
  return {
    id: "CONV-COMPAT-1",
    persona: "companion",
    startedAt: "2026-12-11T01:00:00.000Z",
    turns: [
      { role: "user", content: "少し休める場所を探している。", timestamp: "2026-12-11T01:00:00.000Z" },
      { role: "ai", content: "駅の近くで少し休める場所を探している。", timestamp: TURN_TS },
    ],
    status: "active",
    memoryObjectIds: [],
    ...(preservedRecordDrafts !== undefined ? { preservedRecordDrafts } : {}),
    metadata: {
      id: "CONV-COMPAT-1",
      schemaVersion: "1",
      source: "ai-capture",
      createdAt: "2026-12-11T01:00:00.000Z",
      updatedAt: "2026-12-11T01:02:00.000Z",
    },
    createdAt: "2026-12-11T01:00:00.000Z",
    updatedAt: "2026-12-11T01:02:00.000Z",
  } as Conversation;
}

/** 方式B形ファイル：現行serializer出力＋frontmatterへ recordDrafts を足したもの。 */
function methodBFile(raw: string): string {
  const base = conversationToMarkdown(conversation());
  return base.replace("\n---\n", `\nrecordDrafts: ${JSON.stringify(raw)}\n---\n`);
}

test("許可リストは recordDrafts のみ（汎用未知キー保持ではない）", () => {
  assert.deepEqual([...PRESERVED_CONVERSATION_FRONTMATTER_KEYS], ["recordDrafts"]);
});

test("現行書き込み挙動は不変：保持していない会話にはキーを書かない", () => {
  const md = conversationToMarkdown(conversation());
  assert.equal(parseFrontmatter(md)?.frontmatter.recordDrafts, undefined);
  // turn側にrecordDraftがあっても、新しいペイロードの書き出しはまだ行わない
  const withDraft = conversation();
  withDraft.turns[1].isRecordTurn = true;
  withDraft.turns[1].recordDraft = draft;
  assert.equal(parseFrontmatter(conversationToMarkdown(withDraft))?.frontmatter.recordDrafts, undefined);
});

test("往復保持：方式B形ファイルの recordDrafts が読み・保存で残る", () => {
  const parsed = parseConversationMarkdown(methodBFile(payloadDoc));
  assert.ok(parsed);
  assert.equal(parsed.preservedRecordDrafts, payloadDoc);
  const rewritten = conversationToMarkdown(parsed);
  assert.equal(parseFrontmatter(rewritten)?.frontmatter.recordDrafts, payloadDoc);
  const reparsed = parseConversationMarkdown(rewritten);
  assert.equal(reparsed?.preservedRecordDrafts, payloadDoc);
  assert.equal(reparsed?.turns.length, 2);
});

test("往復保持：失効マーカーもそのまま残る", () => {
  const raw = markerDoc("2026-12-11T02:00:00.000Z");
  const parsed = parseConversationMarkdown(methodBFile(raw));
  assert.equal(parsed?.preservedRecordDrafts, raw);
  assert.equal(parseFrontmatter(conversationToMarkdown(parsed!))?.frontmatter.recordDrafts, raw);
});

test("外部編集：本文編集ではキーは保持され、本文は編集後の形で読める", () => {
  const edited = methodBFile(payloadDoc).replace("**Tsumugi:** 駅の近くで少し休める場所を探している。", "**Tsumugi:** 編集された記録本文。");
  const parsed = parseConversationMarkdown(edited);
  assert.ok(parsed);
  assert.equal(parsed.turns[1].content, "編集された記録本文。");
  assert.equal(parsed.preservedRecordDrafts, payloadDoc);
});

test("外部編集：キー削除は欠落として読め、本文は壊れない", () => {
  const parsed = parseConversationMarkdown(conversationToMarkdown(conversation()));
  assert.ok(parsed);
  assert.equal(parsed.preservedRecordDrafts, undefined);
  assert.equal(parsed.turns.length, 2);
});

test("外部編集：ペイロード編集（検証落ち）は欠落扱いだが生文字列は保持される", () => {
  const broken = JSON.stringify({ v: 1, entries: { [TURN_TS]: { payload: { version: 2 } } } });
  const parsed = parseConversationMarkdown(methodBFile(broken));
  assert.ok(parsed);
  assert.equal(parseRecordDrafts(parsed.preservedRecordDrafts).kind, "corrupt");
  assert.equal(parseFrontmatter(conversationToMarkdown(parsed))?.frontmatter.recordDrafts, broken);
});

test("破損値fail-soft：JSON破損・数値・巨大文字列・nullでも会話本体は読める", () => {
  for (const raw of ["{broken json", "42", "x".repeat(1_000_001), "null", "[]", JSON.stringify({ v: 2, entries: {} })]) {
    const parsed = parseConversationMarkdown(methodBFile(raw));
    assert.ok(parsed, `raw=${raw.slice(0, 20)}`);
    assert.equal(parsed.turns.length, 2);
    assert.equal(parseRecordDrafts(parsed.preservedRecordDrafts).kind, "corrupt");
  }
  // frontmatter上の数値・真偽値として書かれた形も本文を壊さない
  const numeric = conversationToMarkdown(conversation()).replace("\n---\n", "\nrecordDrafts: 42\n---\n");
  const parsedNumeric = parseConversationMarkdown(numeric);
  assert.ok(parsedNumeric);
  assert.equal(parsedNumeric.turns.length, 2);
});

test("失効マーカーは内容を持てない：余分なキー・不正な状態・不正な境界は検証落ち", () => {
  const withContent = JSON.stringify({ v: 1, entries: { [TURN_TS]: { expired: { state: "deleted", boundary: "2026-12-11T02:00:00.000Z", text: "記録内容" } } } });
  assert.equal(parseRecordDrafts(withContent).kind, "corrupt");
  assert.equal(parseRecordDrafts(markerDoc("2026-12-11T02:00:00.000Z", "unknown_state")).kind, "corrupt");
  assert.equal(parseRecordDrafts(markerDoc("not-a-date")).kind, "corrupt");
  assert.equal(parseRecordDrafts(markerDoc("2026-02-30T02:00:00.000Z")).kind, "corrupt");
  assert.equal(parseRecordDrafts(markerDoc("2026-12-11T02:00:00.000Z", "will_expired")).kind, "valid");
});

test("競合順序：確認済み対欠落は確認済みが残る（欠落は上書きしない）", () => {
  assert.equal(resolvePreservedRecordDrafts(payloadDoc, undefined), payloadDoc);
  assert.equal(resolvePreservedRecordDrafts(undefined, payloadDoc), payloadDoc);
  assert.equal(resolvePreservedRecordDrafts(payloadDoc, "{broken"), payloadDoc);
});

test("競合順序：失効マーカー対確認済みはマーカーが勝ち、意図的失効は復活しない", () => {
  const marker = markerDoc("2026-12-11T02:00:00.000Z");
  assert.equal(resolvePreservedRecordDrafts(marker, payloadDoc), marker);
  assert.equal(resolvePreservedRecordDrafts(payloadDoc, marker), marker);
});

test("競合順序：失効マーカー対欠落はマーカーが残る", () => {
  const marker = markerDoc("2026-12-11T02:00:00.000Z", "deleted");
  assert.equal(resolvePreservedRecordDrafts(marker, undefined), marker);
  assert.equal(resolvePreservedRecordDrafts(undefined, marker), marker);
});

test("競合順序：マーカー同士は境界が新しいものが勝つ", () => {
  const older = markerDoc("2026-12-11T02:00:00.000Z", "corrected");
  const newer = markerDoc("2026-12-11T03:00:00.000Z", "deleted");
  assert.equal(resolvePreservedRecordDrafts(older, newer), newer);
  assert.equal(resolvePreservedRecordDrafts(newer, older), newer);
});

test("競合順序：両方確認済みで食い違う場合は寄せず競合（null）", () => {
  const other = JSON.stringify({ v: 1, entries: { [TURN_TS]: { payload: { ...draft, status: "partial" } } } });
  assert.equal(resolvePreservedRecordDrafts(payloadDoc, other), null);
  assert.equal(resolvePreservedRecordDrafts(payloadDoc, payloadDoc), payloadDoc);
});

test("意味的等価性：キー順序・空白・欠落対検証落ちでは偽の差分を作らない", () => {
  const reordered = JSON.stringify({ entries: { [TURN_TS]: { payload: draft } }, v: 1 });
  assert.equal(recordDraftsSemanticallyEqual(payloadDoc, reordered), true);
  assert.equal(recordDraftsSemanticallyEqual(undefined, "{broken"), true);
  assert.equal(recordDraftsSemanticallyEqual(undefined, JSON.stringify({ v: 1, entries: {} })), true);
  assert.equal(recordDraftsSemanticallyEqual(payloadDoc, undefined), false);
  // 会話レベルの意味的等価性：片側欠落（混在期間）は偽競合にしない
  assert.equal(conversationsSemanticEqual(conversation(payloadDoc), conversation()), true);
  assert.equal(conversationsSemanticEqual(conversation(markerDoc("2026-12-11T02:00:00.000Z")), conversation(payloadDoc)), true);
  const other = JSON.stringify({ v: 1, entries: { [TURN_TS]: { payload: { ...draft, status: "partial" } } } });
  assert.equal(conversationsSemanticEqual(conversation(payloadDoc), conversation(other)), false);
});

test("混在バージョン模擬：保護版と方式A端末（キー無し）の保存で消失・競合化しない", () => {
  // 方式B形ファイルを読む保護版端末
  const fromFile = parseConversationMarkdown(methodBFile(payloadDoc))!;
  // キーを持たない方式A端末の記録と再統合しても確認済みペイロードは残る
  const merged = mergeConversationForApply(fromFile, conversation());
  assert.ok(merged);
  assert.equal(merged.preservedRecordDrafts, payloadDoc);
  // 逆向き（ファイル側がキー無し、端末側が保持）でも残る
  const mergedReverse = mergeConversationForApply(conversation(), conversation(payloadDoc));
  assert.ok(mergedReverse);
  assert.equal(mergedReverse.preservedRecordDrafts, payloadDoc);
  // 保存し直してもキーは残る
  assert.equal(parseFrontmatter(conversationToMarkdown(merged))?.frontmatter.recordDrafts, payloadDoc);
});

test("混在バージョン模擬：端末側の失効マーカーはファイル側の旧ペイロードに勝つ", () => {
  const marker = markerDoc("2026-12-11T02:00:00.000Z", "will_expired");
  const fromFile = parseConversationMarkdown(methodBFile(payloadDoc))!;
  const merged = mergeConversationForApply(fromFile, conversation(marker));
  assert.ok(merged);
  assert.equal(merged.preservedRecordDrafts, marker);
});

test("混在バージョン模擬：両方確認済みで食い違う再統合はconflict（null）", () => {
  const other = JSON.stringify({ v: 1, entries: { [TURN_TS]: { payload: { ...draft, status: "partial" } } } });
  assert.equal(mergeConversationForApply(conversation(payloadDoc), conversation(other)), null);
});

test("切り戻し形状：保護のない旧serializer相当ではキーが落ちる（安全ではない）", () => {
  // 旧コードは preservedRecordDrafts を知らないため、保持値を持たない記録として
  // 保存するとキーは消える。これが「互換性保護がない旧コードへの切り戻しを
  // 安全と扱わない」根拠であり、切り戻し手順ではバックアップ必須とする。
  const parsed = parseConversationMarkdown(methodBFile(payloadDoc))!;
  const oldCodeRecord = { ...parsed, preservedRecordDrafts: undefined } as Conversation;
  const savedByOldCode = conversationToMarkdown(oldCodeRecord);
  assert.equal(parseFrontmatter(savedByOldCode)?.frontmatter.recordDrafts, undefined);
  // 本文自体は壊れない（§9.4実測と同じ形）
  assert.equal(parseConversationMarkdown(savedByOldCode)?.turns.length, 2);
});
