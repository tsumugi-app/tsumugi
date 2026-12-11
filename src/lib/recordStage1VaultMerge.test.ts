/**
 * 記録汚染対策 段階1：Vault Markdown 外部編集時の recordDraft ペイロード失効の回帰テスト。
 * 記録ターン自体の編集だけでなく、根拠となった本人ターンだけの編集でも
 * 古いペイロードが残らないことを固定する（独立差分確認 2026-12-11 の残余）。
 * 実行方法：`npm run test:record-stage1-vault`。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mergeConversationForApply } from "./vault";
import type { Conversation } from "./types";
import type { RecordDraft } from "./recordDraft";

const draft: RecordDraft = {
  version: 1,
  status: "complete",
  items: [
    {
      id: "record-item-0",
      text: "駅の近くで少し休める場所を探している。",
      provenance: "person_fact",
      state: "stated",
      evidenceQuote: "少し休める場所を探している",
      evidenceTurnIndex: 0,
    },
  ],
  opinionItems: [],
  validation: { droppedItemCount: 0, reasons: [] },
  derivative: true,
};

function conversation(turnContents: Array<{ role: "user" | "ai"; content: string }>): Conversation {
  return {
    id: "CONV-RECORD-1",
    persona: "companion",
    startedAt: "2026-12-11T01:00:00.000Z",
    turns: turnContents.map((t) => ({ ...t, timestamp: "2026-12-11T01:00:00.000Z" })),
    status: "active",
    memoryObjectIds: [],
    metadata: {
      id: "CONV-RECORD-1",
      schemaVersion: "1",
      source: "ai-capture",
      createdAt: "2026-12-11T01:00:00.000Z",
      updatedAt: "2026-12-11T01:02:00.000Z",
    },
    createdAt: "2026-12-11T01:00:00.000Z",
    updatedAt: "2026-12-11T01:02:00.000Z",
  } as Conversation;
}

function localConversation(): Conversation {
  const l = conversation([
    { role: "user", content: "駅の近くで少し休める場所を探している。" },
    { role: "user", content: "記録しておいて。" },
    { role: "ai", content: "駅の近くで少し休める場所を探している。" },
  ]);
  l.turns[2].isRecordTurn = true;
  l.turns[2].recordDraft = draft;
  return l;
}

test("Markdown側が未編集なら recordDraft ペイロードは保持される", () => {
  const f = conversation([
    { role: "user", content: "駅の近くで少し休める場所を探している。" },
    { role: "user", content: "記録しておいて。" },
    { role: "ai", content: "駅の近くで少し休める場所を探している。" },
  ]);
  const merged = mergeConversationForApply(f, localConversation());
  assert.ok(merged);
  assert.equal(merged.turns[2].recordDraft?.status, "complete");
});

test("記録ターン自体がMarkdown側で編集されていたらペイロードは失効する", () => {
  const f = conversation([
    { role: "user", content: "駅の近くで少し休める場所を探している。" },
    { role: "user", content: "記録しておいて。" },
    { role: "ai", content: "編集された記録本文。" },
  ]);
  const merged = mergeConversationForApply(f, localConversation());
  assert.ok(merged);
  assert.equal(merged.turns[2].recordDraft, undefined);
  assert.equal(merged.turns[2].content, "編集された記録本文。");
});

test("根拠となった本人ターンだけが編集されていたらペイロードは失効する", () => {
  const f = conversation([
    { role: "user", content: "駅の近くで少し休める場所は探していない。" },
    { role: "user", content: "記録しておいて。" },
    { role: "ai", content: "駅の近くで少し休める場所を探している。" },
  ]);
  const merged = mergeConversationForApply(f, localConversation());
  assert.ok(merged);
  assert.equal(merged.turns[2].recordDraft, undefined);
});

test("根拠ターンの位置が確認できない項目があるペイロードは失効する（安全側）", () => {
  const l = localConversation();
  const items = draft.items.map(({ evidenceTurnIndex: _ignored, ...rest }) => rest);
  l.turns[2].recordDraft = { ...draft, items };
  const f = conversation([
    { role: "user", content: "駅の近くで少し休める場所を探している。" },
    { role: "user", content: "記録しておいて。" },
    { role: "ai", content: "駅の近くで少し休める場所を探している。" },
  ]);
  const merged = mergeConversationForApply(f, l);
  assert.ok(merged);
  assert.equal(merged.turns[2].recordDraft, undefined);
});
