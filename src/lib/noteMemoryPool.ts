/**
 * 活用経路用の Memory プール取得（入り口再編・単位3）。
 * 利用停止中のメモ由来 Memory を除いて返す（判定は noteMemory.ts）。
 * 単位4-1：他端末の削除・世代交代 overlay（noteInvalidation.ts）も減算する。
 * overlay 破損時は fail-closed（メモ由来のみ利用停止側）。
 * Vault world lock は呼び出し側の既存作法に従う（ここでは取得しない）。
 * Source / overlay の読み取りに失敗した場合は例外を伝播する——判定材料が無いまま
 * 利用停止分を混ぜて返すより、呼び出し側の失敗処理に委ねる方が安全側である。
 */
import { getAllMemoryObjects, getAllSources, readNoteInvalidationSnapshot } from "./db";
import { filterUsableMemories, invalidatedNoteMaterialIds, isNoteDerivedMemory, isUsableMemory, suspendedNoteMemoryIds, usableNoteMemoryIds } from "./noteMemory";
import { isNoteSourceConfirmed, noteMemoryWriteBackBlock, type NoteWriteBackBlockReason } from "./noteInvalidation";
import { recentNoteProvenanceStillValid } from "./recentNotes";
import type { MemoryObject } from "./types";

export async function loadUsableMemoryPool(): Promise<MemoryObject[]> {
  const [memories, sources, gate] = await Promise.all([getAllMemoryObjects(), getAllSources(), readNoteInvalidationSnapshot()]);
  return filterUsableMemories(memories ?? [], sources ?? [], gate.overlay);
}

/**
 * 着地前確認（単位4-5）の材料スナップショット：この端末に実在し、現在有効な
 * メモ由来 Memory の ID 集合。会話材料は全て有効プールから組み立てられる
 * （前提・人物・話題・検索・分析・Synthesis 仮説の証拠も含む）ため、この集合を
 * 組み立て前に保持し、fetch 直前・保存前に再読と比べれば、材料 ID を直接
 * 持たない派生材料の無効化も漏らさない。
 */
export async function loadUsableNoteMemoryIds(): Promise<Set<string>> {
  const pool = await loadUsableMemoryPool();
  return new Set(pool.filter(isNoteDerivedMemory).map((memory) => memory.id));
}

/**
 * 材料スナップショットのうち現在無効化された ID（空なら着地してよい）。
 * 有効集合（Source の正の集合＋overlay）で判定し、Memory 本体の実在は問わない
 * （物理削除はマーカー化・tombstone を伴い、有効集合からも外れる）。
 */
export async function invalidatedNoteMaterialNow(materialIds: Iterable<string>): Promise<string[]> {
  const ids = [...materialIds];
  if (ids.length === 0) return [];
  const [sources, gate] = await Promise.all([getAllSources(), readNoteInvalidationSnapshot()]);
  return invalidatedNoteMaterialIds(ids, usableNoteMemoryIds(sources ?? [], gate.overlay));
}

/**
 * 直近ノート抜粋の由来が今も有効か（着地前確認）。組み立て後に編集・削除・
 * 記憶するオフ・世代交代へ変わっていたら false（応答を保存しない）。
 */
export async function recentNoteProvenanceValidNow(
  provenance: readonly { sourceId: string; contentHash: string }[] | undefined
): Promise<boolean> {
  if (!provenance || provenance.length === 0) return true;
  const [sources, gate] = await Promise.all([getAllSources(), readNoteInvalidationSnapshot()]);
  return recentNoteProvenanceStillValid(provenance, sources ?? [], gate.overlay);
}

/** 表示漏れ最終確認（単位4-5）：履歴等の既存表示から除外すべき利用停止 ID 集合。 */
export async function loadSuspendedNoteMemoryIds(): Promise<Set<string>> {
  const [memories, sources, gate] = await Promise.all([getAllMemoryObjects(), getAllSources(), readNoteInvalidationSnapshot()]);
  return suspendedNoteMemoryIds(memories ?? [], sources ?? [], gate.overlay);
}

/** 単体判定の本番経路（起点 Memory の直接読みなど）。overlay 減算込み。 */
export async function isUsableMemoryNow(memory: MemoryObject): Promise<boolean> {
  const [sources, gate] = await Promise.all([getAllSources(), readNoteInvalidationSnapshot()]);
  return isUsableMemory(memory, sources ?? [], gate.overlay);
}

/**
 * 書き戻し遮断ゲート（単位4-1 §2.5/§6.3）の読み取り側。
 * projection dispatch / legacy writer / flush が共通で使う。
 */
export interface NoteWriteBackGate {
  block(memory: MemoryObject): NoteWriteBackBlockReason | null;
}

export async function loadNoteWriteBackGate(): Promise<NoteWriteBackGate> {
  const [sources, gate] = await Promise.all([getAllSources(), readNoteInvalidationSnapshot()]);
  const usable = usableNoteMemoryIds(sources ?? [], gate.overlay);
  return {
    block: (memory) => noteMemoryWriteBackBlock(
      memory, usable,
      isNoteDerivedMemory(memory) && isNoteSourceConfirmed(gate.confirmed, gate.vaultId, gate.epoch, memory.sourceId!),
    ),
  };
}

export async function noteWriteBackBlockNow(memory: MemoryObject): Promise<NoteWriteBackBlockReason | null> {
  if (!isNoteDerivedMemory(memory)) return null;
  return (await loadNoteWriteBackGate()).block(memory);
}
