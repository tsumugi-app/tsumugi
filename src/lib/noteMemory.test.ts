import assert from "node:assert/strict";
import test from "node:test";
import { filterUsableMemories, isNoteDerivedMemory, isUsableMemory, usableNoteMemoryIds } from "./noteMemory";
import { noteContentHash, withNoteCaptureState } from "./noteSource";
import type { MemoryObject, Source } from "./types";

/**
 * 入り口再編・単位3：メモ由来 Memory の現行判定（正の集合）と利用停止。
 * 現行 = メモ Source の Capture 状態が読め、capturedHash が現在の本文と一致し、
 * その currentMemoryIds に含まれるものだけ。それ以外は活用経路に出さない。
 */

const T = "2026-12-15T00:00:00.000Z";

function note(id: string, content: string): Source {
  return {
    id, sourceType: "note", title: "メモ", content,
    sourceDetail: { format: "note/1", currentMemoryIds: "[]" },
    createdAt: T, updatedAt: T,
  } as Source;
}

function capturedNote(id: string, content: string, ids: string[]): Source {
  return withNoteCaptureState(note(id, content), { capturedHash: noteContentHash(content), currentMemoryIds: ids });
}

function mem(id: string, extra: Partial<MemoryObject> = {}): MemoryObject {
  return {
    id, type: "fact", title: id, body: `body ${id}`, date: T, tags: [], importance: 3,
    createdAt: T, updatedAt: T,
    metadata: { evidence: [], confidence: 0.8, source: "ai_extracted" },
    ...extra,
  } as MemoryObject;
}

function noteMem(id: string, sourceId: string): MemoryObject {
  return mem(id, {
    sourceId,
    metadata: { evidence: [], confidence: 0.8, source: "ai_extracted", sourceType: "note", sourceDetail: { sourceId } },
  } as unknown as Partial<MemoryObject>);
}

test("isNoteDerivedMemory: only sourceId + sourceType=note counts (imported Source memories unaffected)", () => {
  assert.equal(isNoteDerivedMemory(noteMem("m1", "n1")), true);
  // インポート Source 由来（sourceId のみ、明示識別なし）は対象外
  assert.equal(isNoteDerivedMemory(mem("m2", { sourceId: "imported-1" })), false);
  // sourceType=note でも sourceId が無ければ対象外
  assert.equal(isNoteDerivedMemory(mem("m3", {
    metadata: { evidence: [], confidence: 0.8, source: "ai_extracted", sourceType: "note" },
  } as unknown as Partial<MemoryObject>)), false);
  assert.equal(isNoteDerivedMemory(mem("m4", { conversationId: "c1" })), false);
});

test("usable set: current generation usable, old generation suspended", () => {
  const source = capturedNote("n1", "新しい本文", ["m-new"]);
  const usable = usableNoteMemoryIds([source]);
  assert.deepEqual([...usable], ["m-new"]);
  const filtered = filterUsableMemories(
    [noteMem("m-new", "n1"), noteMem("m-old", "n1"), mem("m-conv", { conversationId: "c1" })],
    [source],
  );
  assert.deepEqual(filtered.map((m) => m.id), ["m-new", "m-conv"], "旧世代は出ない、会話由来はそのまま");
});

test("edited after capture (hash mismatch): whole generation suspended until re-capture", () => {
  const source = { ...capturedNote("n1", "転職したい", ["m1"]), content: "転職するつもりはない" } as Source;
  assert.equal(usableNoteMemoryIds([source]).size, 0);
  assert.deepEqual(filterUsableMemories([noteMem("m1", "n1")], [source]), []);
  assert.equal(isUsableMemory(noteMem("m1", "n1"), [source]), false);
});

test("uncaptured / state unknown / malformed: suspended (safe side)", () => {
  const cases: Source[] = [
    note("n1", "未捕捉"), // capturedHash なし
    { ...note("n1", "本文"), sourceDetail: { format: "note/1" } } as Source, // 状態キーなし
    { ...note("n1", "本文"), sourceDetail: undefined } as Source, // メモ識別も欠ける
    { ...note("n1", "本文"), sourceDetail: { format: "note/1", capturedHash: "sha256:short", currentMemoryIds: '["m1"]' } } as Source,
    { ...note("n1", "本文"), sourceDetail: { format: "note/1", capturedHash: noteContentHash("本文"), currentMemoryIds: "not-json" } } as Source,
    { ...note("n1", "本文"), sourceDetail: { format: "note/1", capturedHash: noteContentHash("本文") } } as Source, // ハッシュのみ
  ];
  for (const source of cases) {
    assert.equal(usableNoteMemoryIds([source]).size, 0, JSON.stringify(source.sourceDetail));
    assert.deepEqual(filterUsableMemories([noteMem("m1", "n1")], [source]), []);
  }
});

test("source missing (deleted / other device not yet synced): suspended, normal memories pass", () => {
  const filtered = filterUsableMemories([noteMem("m1", "gone"), mem("m2", { conversationId: "c1" })], []);
  assert.deepEqual(filtered.map((m) => m.id), ["m2"]);
});

test("non-note Source never makes memories usable, even with a note-like state", () => {
  const imported = {
    id: "imp1", sourceType: "document", title: "資料", content: "本文",
    sourceDetail: { format: "note/1", capturedHash: noteContentHash("本文"), currentMemoryIds: '["m1"]' },
    createdAt: T, updatedAt: T,
  } as Source;
  assert.equal(usableNoteMemoryIds([imported]).size, 0);
  // format 不一致（sourceType=note のみ）もメモではない
  const halfNote = { ...capturedNote("n1", "本文", ["m1"]), sourceDetail: { capturedHash: noteContentHash("本文"), currentMemoryIds: '["m1"]' } } as Source;
  assert.equal(usableNoteMemoryIds([halfNote]).size, 0);
});

test("normal 0-item capture: empty set, old generation stays suspended", () => {
  const source = capturedNote("n1", "本文", []);
  assert.deepEqual(filterUsableMemories([noteMem("m-old", "n1")], [source]), []);
});

test("multiple notes: each note's set judged independently; order preserved", () => {
  const a = capturedNote("na", "A本文", ["ma"]);
  const b = { ...capturedNote("nb", "B旧", ["mb"]), content: "B新" } as Source;
  const filtered = filterUsableMemories(
    [noteMem("mb", "nb"), mem("mc", { conversationId: "c1" }), noteMem("ma", "na")],
    [a, b],
  );
  assert.deepEqual(filtered.map((m) => m.id), ["mc", "ma"]);
});

test("no note-derived memories: pool passes through untouched (sources not consulted)", () => {
  const pool = [mem("m1", { conversationId: "c1" }), mem("m2", { sourceId: "imported-1" })];
  assert.deepEqual(filterUsableMemories(pool, []).map((m) => m.id), ["m1", "m2"]);
  assert.equal(isUsableMemory(pool[0], []), true);
  assert.equal(isUsableMemory(pool[1], []), true);
});
