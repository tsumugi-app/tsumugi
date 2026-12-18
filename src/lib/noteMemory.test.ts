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

test("overlay減算（単位4-1）: 削除は全停止、世代交代は交集合のみ、破損はメモ由来だけ停止", () => {
  const source = capturedNote("n1", "本文", ["m1", "m2"]);
  const deleted = { vaultId: "v1", epoch: 0, entries: { n1: { kind: "deleted" as const, deletedAt: T, vaultUpdatedAt: T } } };
  assert.equal(usableNoteMemoryIds([source], deleted).size, 0);
  const superseded = { vaultId: "v1", epoch: 0, entries: { n1: { kind: "superseded" as const, vaultUpdatedAt: T, currentMemoryIds: ["m2", "m-new"], capturedHash: noteContentHash("別本文") } } };
  assert.deepEqual([...usableNoteMemoryIds([source], superseded)], ["m2"], "新世代 m-new は本文反映まで有効化されない");
  assert.equal(usableNoteMemoryIds([source], null).size, 0, "破損 overlay は fail-closed");
  const filtered = filterUsableMemories([noteMem("m1", "n1"), mem("m-conv", { conversationId: "c1" })], [source], null);
  assert.deepEqual(filtered.map((m) => m.id), ["m-conv"], "通常Memoryは止めない");
  // overlay なし（省略）は従来どおり
  assert.deepEqual([...usableNoteMemoryIds([source])].sort(), ["m1", "m2"]);
});

test("unit4-5 landing helpers: invalidated material and set-version change", async () => {
  const { invalidatedNoteMaterialIds, noteIdSetChanged, suspendedNoteMemoryIds } = await import("./noteMemory");
  assert.deepEqual(invalidatedNoteMaterialIds(["m1", "m2"], new Set(["m2"])), ["m1"]);
  assert.deepEqual(invalidatedNoteMaterialIds([], new Set()), []);
  assert.equal(noteIdSetChanged(new Set(["m1"]), new Set(["m1"])), false);
  assert.equal(noteIdSetChanged(new Set(["m1"]), new Set(["m1", "m2"])), true, "有効化も版変化（再組み立て対象）");
  assert.equal(noteIdSetChanged(new Set(["m1", "m2"]), new Set(["m2"])), true, "無効化も版変化");
});

test("unit4-5 suspended ids for display: old generation, edited note current set, overlay subtraction; normal memories excluded", async () => {
  const { suspendedNoteMemoryIds } = await import("./noteMemory");
  const current = capturedNote("n1", "現在の本文", ["m-cur"]);
  const edited = { ...capturedNote("n2", "編集前の本文", ["m-edited"]), content: "編集後の本文" } as Source;
  const suspended = suspendedNoteMemoryIds(
    [noteMem("m-cur", "n1"), noteMem("m-old", "n1"), mem("m-conv", { conversationId: "c1" })],
    [current, edited],
  );
  assert.deepEqual([...suspended].sort(), ["m-edited", "m-old"], "現行と通常Memoryは表示から消さない");
  // Memory本体がこの端末に無くても、未捕捉Sourceの現行集合IDは除外対象になる
  assert.deepEqual([...suspendedNoteMemoryIds([], [edited])], ["m-edited"]);
  // 世代交代overlayで減算されたIDも除外対象
  const overlay = { vaultId: null, epoch: 0, entries: { n1: { kind: "superseded" as const, vaultUpdatedAt: T, currentMemoryIds: ["m-other"], capturedHash: noteContentHash("現在の本文") } } };
  assert.deepEqual([...suspendedNoteMemoryIds([noteMem("m-cur", "n1")], [current], overlay)], ["m-cur"]);
  // overlay破損はfail-closed
  assert.deepEqual([...suspendedNoteMemoryIds([noteMem("m-cur", "n1")], [current], null)], ["m-cur"]);
});

test("記憶するオフのメモ由来Memoryは、現行集合にあっても利用停止する", () => {
  const source = capturedNote("s1", "本文", ["m1"]);
  assert.deepEqual([...usableNoteMemoryIds([source])], ["m1"]);
  const off = { ...source, sourceDetail: { ...source.sourceDetail, memorize: "0" } };
  assert.equal(usableNoteMemoryIds([off]).size, 0);
  assert.equal(isUsableMemory(noteMem("m1", "s1"), [off]), false);
});

test("記憶するOFFは着地前確認の無効化として扱われ、ON→OFF→ONでも旧世代は戻らない", async () => {
  const { invalidatedNoteMaterialIds, suspendedNoteMemoryIds } = await import("./noteMemory");
  const on = capturedNote("s1", "本文", ["m-old"]);
  // 処理開始時の材料 m-old は、生成中にOFFへ切り替わると無効化される
  // （会話応答破棄・Capture着地拒否・Connect/Revisit/Synthesis着地前確認の共通判定）
  const off = { ...on, sourceDetail: { ...on.sourceDetail, memorize: "0", currentMemoryIds: "[]" } };
  assert.deepEqual(invalidatedNoteMaterialIds(["m-old"], usableNoteMemoryIds([off])), ["m-old"]);
  assert.deepEqual([...suspendedNoteMemoryIds([noteMem("m-old", "s1")], [off])], ["m-old"]);
  // 短時間でONへ戻し再Captureが着地しても、現行は新世代だけ。旧世代は
  // 有効集合へ戻らず、利用停止のまま（掃除worklist側で物理削除される）
  const backOn = capturedNote("s1", "本文", ["m-new"]);
  assert.deepEqual([...usableNoteMemoryIds([backOn])], ["m-new"]);
  assert.deepEqual(invalidatedNoteMaterialIds(["m-old"], usableNoteMemoryIds([backOn])), ["m-old"]);
  assert.deepEqual([...suspendedNoteMemoryIds([noteMem("m-old", "s1"), noteMem("m-new", "s1")], [backOn])], ["m-old"]);
});
