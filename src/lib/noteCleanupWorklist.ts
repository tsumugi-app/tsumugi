/**
 * 旧世代掃除の worklist 形式（入り口再編・単位4-3、設計 §2.3・§8）。
 *
 * Capture 着地で世代が交代したとき、置き換えられた旧世代 Memory の ID 集合を
 * 端末内 settings（`noteCleanup:worklist:v1`）へ1エントリとして記録する。
 * 1エントリ＝1メモの1世代交代であり、掃除はこの単位で1つの削除計画にまとめる
 * （§8.3 世代単位1計画）。本文・要約は持たない（ID・ハッシュ・時刻のみ）。
 *
 * ここに無い由来 Memory（未知・負け世代）は掃除対象にしない（オーナー判断①）。
 * 記録は db.ts の Capture 着地トランザクション内、実行（ゲート判定・物理削除）は
 * noteCleanup.ts が担う。このモジュールは純粋な形式・判定だけを持つ。
 */

export interface NoteCleanupWorklistEntry {
  sourceId: string;
  /** この世代交代を確定した Capture の捕捉済み本文ハッシュ */
  capturedHash: string;
  /** 置き換えられた旧世代 Memory の ID 集合（新世代 ID は含まない） */
  supersededIds: string[];
  /** Capture 着地時刻 */
  landedAt: string;
}

const CAPTURED_HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function parseEntry(v: unknown): NoteCleanupWorklistEntry | null {
  if (!isObj(v)) return null;
  if (typeof v.sourceId !== "string" || v.sourceId.length === 0) return null;
  if (typeof v.capturedHash !== "string" || !CAPTURED_HASH_PATTERN.test(v.capturedHash)) return null;
  if (!Array.isArray(v.supersededIds) || v.supersededIds.some((id) => typeof id !== "string" || id.length === 0)) return null;
  if (typeof v.landedAt !== "string" || !Number.isFinite(Date.parse(v.landedAt))) return null;
  return {
    sourceId: v.sourceId,
    capturedHash: v.capturedHash,
    supersededIds: [...new Set(v.supersededIds as string[])],
    landedAt: v.landedAt,
  };
}

/**
 * worklist を読む。未設定は空、破損（JSON 不正・配列でない・エントリ不正）は
 * null。破損時は掃除を実行せず保持側に倒す（物理削除の安全性を担保できない
 * 場合は利用停止保持を優先する）。Capture 着地側は破損した値を上書きしない。
 */
export function parseNoteCleanupWorklist(raw: unknown): NoteCleanupWorklistEntry[] | null {
  if (raw === undefined || raw === null) return [];
  if (typeof raw !== "string") return null;
  let v: unknown;
  try { v = JSON.parse(raw); } catch { return null; }
  if (!Array.isArray(v)) return null;
  const entries: NoteCleanupWorklistEntry[] = [];
  for (const item of v) {
    const entry = parseEntry(item);
    if (!entry) return null;
    entries.push(entry);
  }
  return entries;
}

export function serializeNoteCleanupWorklist(entries: readonly NoteCleanupWorklistEntry[]): string {
  return JSON.stringify(entries);
}

const sameIdSet = (a: readonly string[], b: readonly string[]): boolean => {
  const sa = new Set(a), sb = new Set(b);
  return sa.size === sb.size && [...sa].every((id) => sb.has(id));
};

/** 同一の世代交代（メモ・捕捉ハッシュ・旧世代集合が一致）か。着地時刻は同一性に含めない。 */
export function sameNoteCleanupEntry(a: NoteCleanupWorklistEntry, b: NoteCleanupWorklistEntry): boolean {
  return a.sourceId === b.sourceId && a.capturedHash === b.capturedHash && sameIdSet(a.supersededIds, b.supersededIds);
}

/**
 * エントリを追記した新しい worklist を返す。旧世代が空の世代交代は記録しない
 * （掃除するものが無い）。同一の世代交代が既にあれば二重に積まない。
 */
export function appendNoteCleanupEntry(
  entries: readonly NoteCleanupWorklistEntry[],
  entry: NoteCleanupWorklistEntry,
): NoteCleanupWorklistEntry[] {
  if (entry.supersededIds.length === 0) return [...entries];
  if (entries.some((e) => sameNoteCleanupEntry(e, entry))) return [...entries];
  return [...entries, { ...entry, supersededIds: [...new Set(entry.supersededIds)] }];
}

/** エントリを取り除いた新しい worklist を返す（掃除完了・対象が現行集合へ戻った場合）。 */
export function removeNoteCleanupEntry(
  entries: readonly NoteCleanupWorklistEntry[],
  entry: NoteCleanupWorklistEntry,
): NoteCleanupWorklistEntry[] {
  return entries.filter((e) => !sameNoteCleanupEntry(e, entry));
}
