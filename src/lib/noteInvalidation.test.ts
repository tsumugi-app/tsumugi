import assert from "node:assert/strict";
import test from "node:test";
import {
  applicableOverlayEntry, canReleaseNoteOverlay, deriveNoteOverlayEntry, isNoteSourceConfirmed,
  noteMemoryWriteBackBlock, parseNoteConfirmedSourcesState, parseNoteOverlayState,
  recordNoteOverlayEntry, serializeNoteConfirmedSourcesState, serializeNoteOverlayState,
  type NoteOverlayEntry,
} from "./noteInvalidation";
import { makeNoteDeletionMarker, noteContentHash, withNoteCaptureState } from "./noteSource";
import type { MemoryObject, Source } from "./types";

/**
 * 入り口再編・単位4-1：overlay 2種・確認済み集合・書き戻し遮断述語の純粋判定。
 * 記録・解除・減算の部品（記録の導出配線は単位4-4）。
 */

const T = "2026-12-15T00:00:00.000Z";
const T2 = "2026-12-15T01:00:00.000Z";
const T3 = "2026-12-15T02:00:00.000Z";

const deleted = (vaultUpdatedAt = T2): NoteOverlayEntry => ({ kind: "deleted", deletedAt: T2, vaultUpdatedAt });
const superseded = (vaultUpdatedAt = T2, ids = ["m2"], hash = noteContentHash("新しい本文")): NoteOverlayEntry =>
  ({ kind: "superseded", vaultUpdatedAt, currentMemoryIds: ids, capturedHash: hash });

function noteSource(id: string, content: string, updatedAt = T): Source {
  return {
    id, sourceType: "note", title: "メモ", content,
    sourceDetail: { format: "note/1", currentMemoryIds: "[]" },
    createdAt: T, updatedAt,
  } as Source;
}

test("overlay parse: 不在は空、破損はnull（fail-closed）、往復する", () => {
  assert.deepEqual(parseNoteOverlayState(undefined), { vaultId: null, epoch: 0, entries: {} });
  assert.equal(parseNoteOverlayState("{broken"), null);
  assert.equal(parseNoteOverlayState(JSON.stringify({ vaultId: "v1", epoch: 0, entries: { n1: { kind: "deleted" } } })), null);
  assert.equal(parseNoteOverlayState(JSON.stringify({ vaultId: "v1", epoch: 0, entries: { n1: { kind: "superseded", vaultUpdatedAt: T, currentMemoryIds: "m1", capturedHash: "x" } } })), null);
  const state = { vaultId: "v1", epoch: 3, entries: { n1: deleted(), n2: superseded() } };
  assert.deepEqual(parseNoteOverlayState(serializeNoteOverlayState(state)), state);
});

test("overlay記録: 削除優先・昇格のみ・古い世代交代で巻き戻らない・破損へは書かない", () => {
  let state = recordNoteOverlayEntry({ vaultId: "v1", epoch: 0, entries: {} }, "v1", 0, "n1", superseded(T2))!;
  assert.equal(state.entries.n1.kind, "superseded");
  // 古い vaultUpdatedAt の世代交代は無視
  state = recordNoteOverlayEntry(state, "v1", 0, "n1", superseded(T, ["m-old"]))!;
  assert.deepEqual((state.entries.n1 as { currentMemoryIds: string[] }).currentMemoryIds, ["m2"]);
  // 削除へ昇格
  state = recordNoteOverlayEntry(state, "v1", 1, "n1", deleted(T3))!;
  assert.equal(state.entries.n1.kind, "deleted");
  assert.equal(state.epoch, 1);
  // 削除から世代交代へは降格しない（再編集・古い取り込みで解除しない）
  state = recordNoteOverlayEntry(state, "v1", 1, "n1", superseded(T3))!;
  assert.equal(state.entries.n1.kind, "deleted");
  // 破損状態へは記録しない
  assert.equal(recordNoteOverlayEntry(null, "v1", 0, "n1", deleted()), null);
  // 別Vaultの状態は現在のVaultで置き換える（古いoverlayを持ち越さない）
  const other = recordNoteOverlayEntry({ vaultId: "v-old", epoch: 5, entries: { n9: deleted() } }, "v1", 6, "n1", superseded())!;
  assert.deepEqual(Object.keys(other.entries), ["n1"]);
  assert.equal(other.vaultId, "v1");
});

test("overlay適用: vaultId束縛（不一致は適用しない）、同一Vaultはepochが進んでも保持", () => {
  const state = { vaultId: "v1", epoch: 0, entries: { n1: deleted() } };
  assert.equal(applicableOverlayEntry(state, "v1", "n1")?.kind, "deleted");
  assert.equal(applicableOverlayEntry(state, "v2", "n1"), undefined);
  assert.equal(applicableOverlayEntry(null, "v1", "n1"), undefined);
});

test("overlay解除条件: 削除はマーカー適用／競合で削除受入のみ", () => {
  const entry = deleted();
  assert.equal(canReleaseNoteOverlay(entry, { kind: "marker-applied" }), true);
  assert.equal(canReleaseNoteOverlay(entry, { kind: "conflict-accept-delete" }), true);
  assert.equal(canReleaseNoteOverlay(entry, { kind: "body-reflected", localCurrentMemoryIds: [] }), false);
  assert.equal(canReleaseNoteOverlay(entry, { kind: "conflict-adopt-device", projectionProof: true }), false);
  assert.equal(canReleaseNoteOverlay(entry, { kind: "reedit-capture-projected", localCapturedHash: noteContentHash("再編集"), projectionProof: true }), false);
});

test("overlay解除条件: 世代交代はSource状態確定時のみ（Capture着地だけでは解除しない）", () => {
  const entry = superseded(T2, ["m2"], noteContentHash("新しい本文"));
  assert.equal(canReleaseNoteOverlay(entry, { kind: "body-reflected", localCurrentMemoryIds: ["m2"] }), true);
  assert.equal(canReleaseNoteOverlay(entry, { kind: "body-reflected", localCurrentMemoryIds: ["m1"] }), false);
  assert.equal(canReleaseNoteOverlay(entry, { kind: "conflict-adopt-device", projectionProof: true }), true);
  assert.equal(canReleaseNoteOverlay(entry, { kind: "conflict-adopt-device", projectionProof: false as never }), false);
  assert.equal(canReleaseNoteOverlay(entry, { kind: "reedit-capture-projected", localCapturedHash: noteContentHash("さらに編集"), projectionProof: true }), true);
  assert.equal(canReleaseNoteOverlay(entry, { kind: "reedit-capture-projected", localCapturedHash: noteContentHash("新しい本文"), projectionProof: true }), false,
    "overlayと同じ本文のCapture着地だけでは解除しない");
  assert.equal(canReleaseNoteOverlay(entry, { kind: "reedit-capture-projected", localCapturedHash: noteContentHash("さらに編集"), projectionProof: false as never }), false);
  assert.equal(canReleaseNoteOverlay(entry, { kind: "marker-applied" }), false);
});

test("deriveNoteOverlayEntry: マーカー→削除、捕捉済み新本文→世代交代、それ以外はnull", () => {
  const marker = makeNoteDeletionMarker(noteSource("n1", "本文"), T2);
  assert.deepEqual(deriveNoteOverlayEntry(marker), { kind: "deleted", deletedAt: T2, vaultUpdatedAt: T2 });
  const captured = withNoteCaptureState(noteSource("n1", "新しい本文", T2), { capturedHash: noteContentHash("新しい本文"), currentMemoryIds: ["m2"] });
  assert.deepEqual(deriveNoteOverlayEntry(captured), superseded(T2, ["m2"], noteContentHash("新しい本文")));
  assert.equal(deriveNoteOverlayEntry(noteSource("n1", "未捕捉", T2)), null);
  const edited = { ...captured, content: "捕捉後に編集" } as Source;
  assert.equal(deriveNoteOverlayEntry(edited), null, "本文とハッシュが合わない版からは導出しない");
  assert.equal(deriveNoteOverlayEntry({ ...noteSource("i1", "x"), sourceType: "markdown", sourceDetail: undefined } as Source), null);
});

test("確認済み集合: vaultId・epoch・セッション束縛、破損は未確認", () => {
  const state = { vaultId: "v1", epoch: 2, sessionId: "s1", sourceIds: ["n1"] };
  assert.deepEqual(parseNoteConfirmedSourcesState(serializeNoteConfirmedSourcesState(state)), state);
  assert.equal(isNoteSourceConfirmed(state, "v1", 2, "n1"), true);
  assert.equal(isNoteSourceConfirmed(state, "v1", 2, "n1", "s1"), true);
  assert.equal(isNoteSourceConfirmed(state, "v1", 2, "n1", "s2"), false, "前セッションの確認は再起動で無効");
  assert.equal(isNoteSourceConfirmed(state, "v2", 2, "n1"), false);
  assert.equal(isNoteSourceConfirmed(state, "v1", 3, "n1"), false, "切替（epoch進行）で無効");
  assert.equal(isNoteSourceConfirmed(parseNoteConfirmedSourcesState("{broken"), "v1", 2, "n1"), false);
  assert.deepEqual(parseNoteConfirmedSourcesState(undefined), { vaultId: null, epoch: 0, sessionId: null, sourceIds: [] });
  // 旧形式（sessionId無し）は前セッション扱いで、現セッションの確認にはならない
  const legacy = parseNoteConfirmedSourcesState(JSON.stringify({ vaultId: "v1", epoch: 2, sourceIds: ["n1"] }));
  assert.equal(legacy?.sessionId, null);
  assert.equal(isNoteSourceConfirmed(legacy, "v1", 2, "n1", "s1"), false);
});

test("書き戻し遮断述語: 利用停止が先、未確認が次、通常Memoryは止めない", () => {
  const noteMem = {
    id: "m1", sourceId: "n1",
    metadata: { sourceType: "note", sourceDetail: { sourceId: "n1" } },
  } as unknown as MemoryObject;
  const convMem = { id: "m2", conversationId: "c1", metadata: {} } as unknown as MemoryObject;
  assert.equal(noteMemoryWriteBackBlock(noteMem, new Set(), false), "note-memory-suspended");
  assert.equal(noteMemoryWriteBackBlock(noteMem, new Set(["m1"]), false), "note-source-unconfirmed");
  assert.equal(noteMemoryWriteBackBlock(noteMem, new Set(["m1"]), true), null);
  assert.equal(noteMemoryWriteBackBlock(convMem, new Set(), false), null);
});
