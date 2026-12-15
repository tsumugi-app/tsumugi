/**
 * メモ由来 Memory の有効性判定（入り口再編・単位3）。
 *
 * メモ（書き留める）から形成された Memory は、由来 Source の Capture 状態
 * （`sourceDetail` 内の捕捉済み本文ハッシュ＋現行世代 ID 集合＝正の集合、
 * noteSource.ts）で有効性が決まる。次の全てを満たす場合にだけ「現在有効な
 * 記憶」として活用経路（会話配送・検索・Connect・Revisit・Synthesis・分析・
 * Capture 関連候補）へ渡す：
 *   1. 由来 Source が存在する
 *   2. Source がメモである（sourceType=note かつ format=note/1）
 *   3. Capture 状態が読める（欠落・破損は状態不明として利用停止）
 *   4. 現在本文のハッシュが捕捉済みハッシュと一致する（編集後・外部編集
 *      取り込み後・再 Capture 失敗中は未捕捉として全て利用停止）
 *   5. 自身の ID が現行集合（currentMemoryIds）に含まれる
 * それ以外は経路を問わず利用停止する（保持と有効利用の分離。物理削除は
 * 単位4の掃除が担い、ここでは消さない）。
 *
 * メモ由来の識別は Memory 単体で行う：`sourceId` を持ち、かつ
 * `metadata.sourceType === "note"` を明示的に持つもの。形成時にこの2点と
 * `metadata.sourceDetail.sourceId` の複写を必ず書く（capture.ts）ため、
 * Source が届いていない端末でも安全側に倒せる。`sourceId` を持たない通常
 * Memory と、メモでない Source 由来（インポート等）の Memory はこの規則の
 * 対象外であり、誤って止めない。
 *
 * 利用停止は意思（will）の濾過とは独立した無条件の基礎プール濾過として、
 * プール取得の各箇所で適用する（意思が無い通常ケースでも効くため）。
 */
import { isNoteSource, noteContentHash, readNoteCaptureState, NOTE_SOURCE_TYPE } from "./noteSource";
import type { MemoryObject, Source } from "./types";

/** メモ由来 Memory か。形成時に明示する2点（sourceId＋metadata.sourceType=note）で判定する。 */
export function isNoteDerivedMemory(memory: Pick<MemoryObject, "sourceId" | "metadata"> | null | undefined): boolean {
  return !!memory && !!memory.sourceId && memory.metadata?.sourceType === NOTE_SOURCE_TYPE;
}

/**
 * 現在有効なメモ由来 Memory の ID 集合。メモ Source ごとに、Capture 状態が
 * 読めて現在本文が捕捉済みの場合だけ、その現行集合を有効とする。
 * 状態不明（null）・未捕捉の Source は何も有効にしない。
 */
export function usableNoteMemoryIds(sources: readonly Source[]): Set<string> {
  const usable = new Set<string>();
  for (const source of sources) {
    if (!isNoteSource(source)) continue;
    const state = readNoteCaptureState(source);
    if (!state?.capturedHash) continue;
    if (state.capturedHash !== noteContentHash(source.content)) continue;
    for (const id of state.currentMemoryIds) usable.add(id);
  }
  return usable;
}

/**
 * 活用プールから利用停止中のメモ由来 Memory を除く。メモ由来でない Memory は
 * そのまま通す（順序も変えない）。
 */
export function filterUsableMemories<T extends MemoryObject>(memories: readonly T[], sources: readonly Source[]): T[] {
  if (!memories.some(isNoteDerivedMemory)) return [...memories];
  const usable = usableNoteMemoryIds(sources);
  return memories.filter((memory) => !isNoteDerivedMemory(memory) || usable.has(memory.id));
}

/** 単体判定（起点 Memory の直接読みなど、プールを経由しない経路用）。 */
export function isUsableMemory(memory: MemoryObject, sources: readonly Source[]): boolean {
  if (!isNoteDerivedMemory(memory)) return true;
  return usableNoteMemoryIds(sources).has(memory.id);
}
