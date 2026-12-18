/**
 * 「書き留める」メモのカレンダー・履歴表示（入り口再編・単位5）の純粋関数。
 *
 * カレンダーは記録を振り返る共通の場所であり、メモも既存の日記表示
 * （記録日時＋本文の書き出し、開くと原文全体）をベースに同じ日付軸へ載せる。
 * ここは表示対象の選別と日付・書き出しの導出だけを行い、保存・Capture・
 * UI は行わない。表示用の省略（excerpt）は保存原文とは分離する
 * （noteSource.ts の noteExcerpt。原文は変更しない）。
 *
 * 表示対象は NotePanel の一覧と同じ選別に揃える：メモ識別
 * （sourceType=note かつ format=note/1）の両一致で、削除マーカーでないもの。
 * 加えて、別端末で削除が確定し本文の扱いが未決定のメモ（削除 overlay）は
 * 通常の記録として表示しない（本文は競合解決まで保持され、NotePanel と
 * 設定の競合解決から扱える。カレンダー・履歴では削除済みとして扱う）。
 * 世代交代 overlay のメモは本文自体が現行の記録なので表示する。
 */
import { jstDateOf } from "./dateModel";
import { isNoteDeletionMarker, isNoteSource, noteExcerpt } from "./noteSource";
import type { Source } from "./types";

/** カレンダー・履歴の1行分。`source` は保存原文そのもの（表示で書き換えない）。 */
export interface NoteHistoryRow {
  id: string;
  /** 記録日時（createdAt。編集しても動かない）。 */
  createdAt: string;
  /** Logical Date（JST、YYYY-MM-DD）。createdAt が不正なら null（表示対象外）。 */
  logicalDay: string;
  /** 本文の書き出し（表示用に畳んで省略したもの。保存原文とは分離）。 */
  excerpt: string;
  source: Source;
}

/**
 * 表示対象のメモ行を選別する。`deletedOverlayIds` は削除 overlay 下の
 * Source id 集合（呼び出し側が overlay snapshot から導出する）。
 * 並びは記録日時の昇順（同日内の時系列。会話カードと同じ向き）。
 * 同日の複数メモはそれぞれ独立した行になる。
 */
export function selectNoteHistoryRows(
  sources: readonly Source[],
  deletedOverlayIds: ReadonlySet<string> = new Set()
): NoteHistoryRow[] {
  const rows: NoteHistoryRow[] = [];
  for (const source of sources) {
    if (!isNoteSource(source) || isNoteDeletionMarker(source)) continue;
    if (deletedOverlayIds.has(source.id)) continue;
    const logicalDay = jstDateOf(source.createdAt);
    if (!logicalDay) continue;
    rows.push({
      id: source.id,
      createdAt: source.createdAt,
      logicalDay,
      excerpt: noteExcerpt(source.content),
      source,
    });
  }
  rows.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  return rows;
}

/** 指定した Logical Date のメモ行だけ（同日の複数メモは独立に残る）。 */
export function noteHistoryRowsForDay(rows: readonly NoteHistoryRow[], logicalDay: string): NoteHistoryRow[] {
  return rows.filter((row) => row.logicalDay === logicalDay);
}

/** メモがある Logical Date の集合（カレンダーの丸印用）。 */
export function noteHistoryDays(rows: readonly NoteHistoryRow[]): ReadonlySet<string> {
  return new Set(rows.map((row) => row.logicalDay));
}
