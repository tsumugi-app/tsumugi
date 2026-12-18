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
import { isNoteDeletionMarker, isNoteMemorizeEnabled, isNoteSource, noteContentHash, readNoteCaptureState, NOTE_SOURCE_TYPE } from "./noteSource";
import type { NoteOverlayState } from "./noteInvalidation";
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
/**
 * overlay 減算の材料。`overlay` は現在のペアリングに適用できる状態だけを
 * 渡すこと（vaultId 不一致のものは呼び出し側で空状態に落とす）。
 * 破損（null）は fail-closed：メモ由来は全て利用停止側に倒す。
 * 省略時は overlay なしとして従来どおり判定する（純粋判定の単体利用向け。
 * 本番の活用プールは noteMemoryPool が必ず overlay を読んで渡す）。
 */
export type NoteOverlayInput = NoteOverlayState | null | undefined;

export function usableNoteMemoryIds(sources: readonly Source[], overlay?: NoteOverlayInput): Set<string> {
  const usable = new Set<string>();
  if (overlay === null) return usable;
  for (const source of sources) {
    if (!isNoteSource(source)) continue;
    if (isNoteDeletionMarker(source)) continue;
    // 「記憶する」オフ：由来Memoryは即座に利用停止（物理掃除は旧世代掃除が担う）
    if (!isNoteMemorizeEnabled(source)) continue;
    const entry = overlay?.entries[source.id];
    if (entry?.kind === "deleted") continue;
    const state = readNoteCaptureState(source);
    if (!state?.capturedHash) continue;
    if (state.capturedHash !== noteContentHash(source.content)) continue;
    // 世代交代 overlay：減算のみ。overlay の現行集合にも含まれるものだけ通す
    // （新世代は本文反映まで有効化されない）。
    const overlayIds = entry?.kind === "superseded" ? new Set(entry.currentMemoryIds) : null;
    for (const id of state.currentMemoryIds) {
      if (overlayIds && !overlayIds.has(id)) continue;
      usable.add(id);
    }
  }
  return usable;
}

/**
 * 活用プールから利用停止中のメモ由来 Memory を除く。メモ由来でない Memory は
 * そのまま通す（順序も変えない）。
 */
export function filterUsableMemories<T extends MemoryObject>(memories: readonly T[], sources: readonly Source[], overlay?: NoteOverlayInput): T[] {
  if (!memories.some(isNoteDerivedMemory)) return [...memories];
  const usable = usableNoteMemoryIds(sources, overlay);
  return memories.filter((memory) => !isNoteDerivedMemory(memory) || usable.has(memory.id));
}

/** 単体判定（起点 Memory の直接読みなど、プールを経由しない経路用）。 */
export function isUsableMemory(memory: MemoryObject, sources: readonly Source[], overlay?: NoteOverlayInput): boolean {
  if (!isNoteDerivedMemory(memory)) return true;
  return usableNoteMemoryIds(sources, overlay).has(memory.id);
}

/**
 * 着地前確認（単位4-5）：処理開始時に材料として保持したメモ由来 Memory ID のうち、
 * 現在の有効集合から外れたもの。空でなければ、材料送出後に編集・削除・世代交代・
 * overlay 記録で無効化された材料に依存する結果であり、着地させてはいけない。
 * 材料 ID を直接持たない派生材料（前提・人物・話題・検索・分析・Synthesis 仮説）は
 * 全て有効プールから組み立てられるため、組み立て前後の有効集合の版（下の
 * `noteIdSetChanged`）と合わせて保持すれば漏れない。
 */
export function invalidatedNoteMaterialIds(
  materialIds: Iterable<string>,
  usableIds: ReadonlySet<string>,
): string[] {
  return [...materialIds].filter((id) => !usableIds.has(id));
}

/** 有効集合の版が変わったか（追加・除去のどちらも変化として扱う）。 */
export function noteIdSetChanged(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return true;
  for (const id of a) if (!b.has(id)) return true;
  return false;
}

/**
 * 利用停止中のメモ由来 Memory ID 集合（表示漏れ最終確認、単位4-5）。
 * 端末内にあるメモ由来 Memory のうち有効でないものに加え、本文未捕捉・マーカー・
 * 削除 overlay の Source の現行集合 ID（Memory 本体がこの端末に無くても、履歴の
 * 索引行のような ID だけの表示から除外できるように）と、世代交代 overlay で
 * 減算された ID を含む。overlay 破損（null）は fail-closed で全メモ由来を止める。
 */
export function suspendedNoteMemoryIds(
  memories: readonly MemoryObject[],
  sources: readonly Source[],
  overlay?: NoteOverlayInput,
): Set<string> {
  const usable = usableNoteMemoryIds(sources, overlay);
  const suspended = new Set<string>();
  for (const memory of memories) {
    if (isNoteDerivedMemory(memory) && !usable.has(memory.id)) suspended.add(memory.id);
  }
  for (const source of sources) {
    if (!isNoteSource(source)) continue;
    const state = readNoteCaptureState(source);
    for (const id of state?.currentMemoryIds ?? []) {
      if (!usable.has(id)) suspended.add(id);
    }
  }
  return suspended;
}
