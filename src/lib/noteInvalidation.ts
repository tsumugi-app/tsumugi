/**
 * 別端末 invalidation overlay と起動時flush再投影窓の保留ゲート
 * （入り口再編・単位4-1 基盤。設計準備報告書 §2.4・§2.5・追加検討 §6.3・§7）。
 *
 * overlay は「保存先（Vault）側で確認できた新しい Source 状態」を、本文反映を
 * 待たずに利用停止・書き戻し遮断へだけ適用するための端末内記録である。効力は
 * 減算のみ：ローカル正の集合で有効なメモ由来 Memory のうち、overlay が示す
 * 現行集合にも含まれるものだけを通す。新世代は本文反映まで有効化されない。
 *
 * 2種を分離する（追加検討 §7.1）：
 *   - 削除 overlay { kind:"deleted", deletedAt, vaultUpdatedAt }
 *     未同期編集があるためマーカー全面適用ができなかった場合。由来全件の
 *     利用停止＋書き戻し遮断＋Capture 抑止。解除はマーカー全面適用の完了か
 *     競合解決で削除を受け入れた完了のみ（再編集・Capture 着地・古い Source
 *     取り込み・時刻前後では解除しない）。
 *   - 世代交代 overlay { kind:"superseded", vaultUpdatedAt, currentMemoryIds, capturedHash }
 *     Vault 側 Source が捕捉済みで本文とハッシュ一致する場合のみ記録。解除は
 *     Source 状態の確定時のみ（本文反映で集合一致／競合解決で端末版採用＋
 *     投影証明／再編集＋Capture 着地＋投影証明。Capture 着地だけでは解除しない）。
 * 削除 overlay は世代交代 overlay より常に優先し、昇格のみ（降格しない）。
 *
 * 保存先束縛（§7.4）：全体に vaultId と epoch を束縛する。vaultId が現在の
 * ペアリングと一致しない overlay は一切適用しない（切替先へ誤適用しない）。
 * 同じ Vault への再接続では vaultId 一致により保持される（epoch が進んでいても
 * 同じ Vault の情報として適用してよい）。切替コミット時の消去は db.ts 側。
 * 破損時は fail-closed：メモ由来 Memory のみ利用停止側に倒し、通常 Memory・
 * インポート Source は止めない（parse が null を返すことで表す）。
 *
 * 確認済み集合（§6.3）：メモ由来 Memory の Vault 書き戻しだけを、その Source の
 * Vault 側状態が確認できるまで保留するゲートの材料。確認の定義は
 * (i) light-check 分類で候補なし＋Registry ok＋ローカル一致
 * (ii) overlay／マーカー／新状態を反映済み
 * (iii) 自セッションで投影し Registry 証明取得
 * のいずれか。集合は vaultId・epoch 束縛で、保存先切替で無効化される。
 * セッション途中に他端末更新が判明したら確認済みを取り消す（invalidate）。
 *
 * このモジュールは純粋な形式・判定だけを持ち、db.ts / vault.ts へ依存しない。
 * 永続化と再キューは db.ts、分類・投影からの配線は vault.ts / vaultProjection.ts。
 */
import { isNoteDeletionMarker, isNoteSource, isValidNoteDeletedAt, noteContentHash, readNoteCaptureState } from "./noteSource";
import type { MemoryObject, Source } from "./types";

export const NOTE_INVALIDATION_KEY = "note-invalidation:v1" as const;
export const NOTE_CONFIRMED_SOURCES_KEY = "note-confirmed-sources:v1" as const;

/** 書き戻し遮断の held 理由（利用停止）。注意喚起一覧・状態集計からは除外する。 */
export const NOTE_MEMORY_SUSPENDED_REASON = "note-memory-suspended" as const;
/** 書き戻し保留の held 理由（Source 状態未確認、§6.3）。同上。 */
export const NOTE_SOURCE_UNCONFIRMED_REASON = "note-source-unconfirmed" as const;
export type NoteWriteBackBlockReason = typeof NOTE_MEMORY_SUSPENDED_REASON | typeof NOTE_SOURCE_UNCONFIRMED_REASON;
/** 非マーカー canonical が削除 overlay の下で投影を止められている held 理由。利用者の選択待ちとして整合性確認では needsChoice に出し、競合経路（単位4-4）へ到達できるようにする。 */
export const SOURCE_DELETED_OVERLAY_REASON = "source-deleted-overlay" as const;

/** メモ無効化まわりの「通常の待ち」held 理由か（問題として数えない）。 */
export function isNoteWriteBackHeldReason(reason: string | null | undefined): boolean {
  return reason === NOTE_MEMORY_SUSPENDED_REASON || reason === NOTE_SOURCE_UNCONFIRMED_REASON || reason === SOURCE_DELETED_OVERLAY_REASON;
}

export type NoteOverlayEntry =
  | { kind: "deleted"; deletedAt: string; vaultUpdatedAt: string }
  | { kind: "superseded"; vaultUpdatedAt: string; currentMemoryIds: string[]; capturedHash: string };

export interface NoteOverlayState {
  vaultId: string | null;
  epoch: number;
  entries: Record<string, NoteOverlayEntry>;
}

export interface NoteConfirmedSourcesState {
  vaultId: string | null;
  epoch: number;
  /**
   * 確認を行ったセッション（ページ読み込み）の識別子。前セッションの確認は
   * 今回の確認として扱わない：閉じている間に他端末が削除・更新した可能性が
   * あるため、起動時の再確認が済むまで由来Memoryの書き戻しを保留する。
   * 旧形式（sessionId無し）は null＝前セッション扱い。
   */
  sessionId: string | null;
  sourceIds: string[];
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const CAPTURED_HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;

function parseOverlayEntry(v: unknown): NoteOverlayEntry | null {
  if (!isObj(v)) return null;
  if (v.kind === "deleted") {
    if (!isValidNoteDeletedAt(v.deletedAt) || !isValidNoteDeletedAt(v.vaultUpdatedAt)) return null;
    return { kind: "deleted", deletedAt: v.deletedAt, vaultUpdatedAt: v.vaultUpdatedAt };
  }
  if (v.kind === "superseded") {
    if (!isValidNoteDeletedAt(v.vaultUpdatedAt)) return null;
    if (typeof v.capturedHash !== "string" || !CAPTURED_HASH_PATTERN.test(v.capturedHash)) return null;
    if (!Array.isArray(v.currentMemoryIds) || v.currentMemoryIds.some((id) => typeof id !== "string" || id.length === 0)) return null;
    return { kind: "superseded", vaultUpdatedAt: v.vaultUpdatedAt, currentMemoryIds: [...new Set(v.currentMemoryIds as string[])], capturedHash: v.capturedHash };
  }
  return null;
}

/**
 * overlay を読む。未設定は空状態、破損（JSON 不正・形式違い・entry 不正）は
 * null（fail-closed。呼び出し側はメモ由来を全て利用停止側に倒すこと）。
 */
export function parseNoteOverlayState(raw: unknown): NoteOverlayState | null {
  if (raw === undefined || raw === null) return { vaultId: null, epoch: 0, entries: {} };
  if (typeof raw !== "string") return null;
  let v: unknown;
  try { v = JSON.parse(raw); } catch { return null; }
  if (!isObj(v)) return null;
  if (!(v.vaultId === null || typeof v.vaultId === "string")) return null;
  if (typeof v.epoch !== "number" || !Number.isSafeInteger(v.epoch) || v.epoch < 0) return null;
  if (!isObj(v.entries)) return null;
  const entries: Record<string, NoteOverlayEntry> = {};
  for (const [sourceId, entry] of Object.entries(v.entries)) {
    const parsed = parseOverlayEntry(entry);
    if (!parsed || sourceId.length === 0) return null;
    entries[sourceId] = parsed;
  }
  return { vaultId: v.vaultId as string | null, epoch: v.epoch, entries };
}

export function serializeNoteOverlayState(state: NoteOverlayState): string {
  return JSON.stringify(state);
}

/**
 * 現在のペアリングに適用できる overlay entry を返す。vaultId 不一致
 * （別 Vault の情報）・破損（null）の場合は entry を返さない。
 * 破損は「entry なし」とは別に扱う必要があるため、呼び出し側は
 * parse 結果が null かどうかを先に見ること（fail-closed）。
 */
export function applicableOverlayEntry(
  state: NoteOverlayState | null,
  currentVaultId: string | null,
  sourceId: string,
): NoteOverlayEntry | undefined {
  if (!state) return undefined;
  if (state.vaultId !== currentVaultId) return undefined;
  return state.entries[sourceId];
}

/**
 * overlay entry の記録（マージ）。記録自体の導出（light-check 分類からの
 * 導出・マーカー自動適用）は 4-4 の範囲で、ここは部品だけを用意する。
 * - 破損状態（null）へは記録しない（fail-closed を上書きで開けない）。
 * - 別 Vault の既存状態は現在の Vault の状態へ置き換える（誤適用防止）。
 * - 削除 overlay は昇格のみ：既存が削除なら世代交代で降格しない。
 * - 世代交代 overlay の更新は、古い分類結果で新しいものを上書きしない：
 *   vaultUpdatedAt が古いものは無視し、同一 vaultUpdatedAt では
 *   capturedHash が一致する場合だけ冪等に受け付ける。
 * 戻り値は新しい状態（変化が無ければ既存状態そのもの）。
 */
export function recordNoteOverlayEntry(
  state: NoteOverlayState | null,
  currentVaultId: string | null,
  epoch: number,
  sourceId: string,
  entry: NoteOverlayEntry,
): NoteOverlayState | null {
  if (!state) return null;
  const base: NoteOverlayState = state.vaultId === currentVaultId
    ? { vaultId: currentVaultId, epoch, entries: { ...state.entries } }
    : { vaultId: currentVaultId, epoch, entries: {} };
  const existing = base.entries[sourceId];
  if (existing?.kind === "deleted" && entry.kind === "superseded") return base;
  if (existing?.kind === "deleted" && entry.kind === "deleted") {
    // 削除の事実は保持する。より新しい Vault 版の情報だけ取り込む。
    if (Date.parse(entry.vaultUpdatedAt) > Date.parse(existing.vaultUpdatedAt)) base.entries[sourceId] = entry;
    return base;
  }
  if (existing?.kind === "superseded" && entry.kind === "superseded") {
    const existingMs = Date.parse(existing.vaultUpdatedAt);
    const entryMs = Date.parse(entry.vaultUpdatedAt);
    if (entryMs < existingMs) return base;
    if (entryMs === existingMs && entry.capturedHash !== existing.capturedHash) return base;
    base.entries[sourceId] = entry;
    return base;
  }
  base.entries[sourceId] = entry;
  return base;
}

/** 削除 overlay の解除理由。これ以外（再編集・Capture 着地・古い取り込み・時刻）では解除しない。 */
export type DeletedOverlayReleaseEvidence =
  | { kind: "marker-applied" }
  | { kind: "conflict-accept-delete" };

/** 世代交代 overlay の解除証拠（Source 状態の確定）。Capture 着地だけは証拠にならない。 */
export type SupersededOverlayReleaseEvidence =
  | { kind: "body-reflected"; localCurrentMemoryIds: readonly string[] }
  | { kind: "conflict-adopt-device"; projectionProof: true }
  | { kind: "reedit-capture-projected"; projectionProof: true; localCapturedHash: string; localCurrentMemoryIds?: readonly string[] };

export type NoteOverlayReleaseEvidence = DeletedOverlayReleaseEvidence | SupersededOverlayReleaseEvidence;

const sameIdSet = (a: readonly string[], b: readonly string[]): boolean => {
  const sa = new Set(a), sb = new Set(b);
  return sa.size === sb.size && [...sa].every((id) => sb.has(id));
};

/**
 * overlay を解除してよいか（§7.2・§7.3）。
 * - 削除 overlay：マーカー全面適用の完了／競合解決で削除を受け入れた完了のみ。
 * - 世代交代 overlay：本文反映でローカル現行集合が overlay 集合と一致／
 *   競合解決で端末版採用＋投影証明／再編集＋Capture 着地＋投影証明
 *   （ローカルの捕捉済みハッシュが overlay のものと違う＝追い越しが確定）。
 */
export function canReleaseNoteOverlay(entry: NoteOverlayEntry, evidence: NoteOverlayReleaseEvidence): boolean {
  if (entry.kind === "deleted") {
    return evidence.kind === "marker-applied" || evidence.kind === "conflict-accept-delete";
  }
  switch (evidence.kind) {
    case "body-reflected":
      return sameIdSet(evidence.localCurrentMemoryIds, entry.currentMemoryIds);
    case "conflict-adopt-device":
      return evidence.projectionProof === true;
    case "reedit-capture-projected":
      // 投影証明があればVaultはローカル状態へ収束している。捕捉済みハッシュが
      // 同じでも現行集合が違えば（並行Captureで端末版が勝った場合）確定としてよい。
      return evidence.projectionProof === true
        && (evidence.localCapturedHash !== entry.capturedHash
          || (evidence.localCurrentMemoryIds !== undefined
            && !sameIdSet(evidence.localCurrentMemoryIds, entry.currentMemoryIds)));
    default:
      return false;
  }
}

/**
 * Vault 側 Source から overlay entry を導出する部品（記録の配線は 4-4）。
 * マーカーなら削除 overlay、メモで捕捉済みハッシュが本文と一致する場合だけ
 * 世代交代 overlay。状態不明・未捕捉・メモでない場合は作らない（null）。
 */
export function deriveNoteOverlayEntry(vaultSource: Source): NoteOverlayEntry | null {
  if (isNoteDeletionMarker(vaultSource)) {
    return { kind: "deleted", deletedAt: vaultSource.sourceDetail!.deletedAt, vaultUpdatedAt: vaultSource.updatedAt };
  }
  if (!isNoteSource(vaultSource)) return null;
  const state = readNoteCaptureState(vaultSource);
  if (!state?.capturedHash) return null;
  if (state.capturedHash !== noteContentHash(vaultSource.content)) return null;
  return { kind: "superseded", vaultUpdatedAt: vaultSource.updatedAt, currentMemoryIds: [...state.currentMemoryIds], capturedHash: state.capturedHash };
}

/** 確認済み集合を読む。未設定は空、破損は null（未確認として扱う＝保留側）。 */
export function parseNoteConfirmedSourcesState(raw: unknown): NoteConfirmedSourcesState | null {
  if (raw === undefined || raw === null) return { vaultId: null, epoch: 0, sessionId: null, sourceIds: [] };
  if (typeof raw !== "string") return null;
  let v: unknown;
  try { v = JSON.parse(raw); } catch { return null; }
  if (!isObj(v)) return null;
  if (!(v.vaultId === null || typeof v.vaultId === "string")) return null;
  if (typeof v.epoch !== "number" || !Number.isSafeInteger(v.epoch) || v.epoch < 0) return null;
  if (!(v.sessionId === undefined || v.sessionId === null || (typeof v.sessionId === "string" && v.sessionId.length > 0))) return null;
  if (!Array.isArray(v.sourceIds) || v.sourceIds.some((id) => typeof id !== "string" || id.length === 0)) return null;
  return { vaultId: v.vaultId as string | null, epoch: v.epoch, sessionId: (v.sessionId as string | null | undefined) ?? null, sourceIds: [...new Set(v.sourceIds as string[])] };
}

export function serializeNoteConfirmedSourcesState(state: NoteConfirmedSourcesState): string {
  return JSON.stringify(state);
}

/** その Source の Vault 側状態が確認済みか（vaultId・epoch・セッション束縛。切替と再起動で無効化）。 */
export function isNoteSourceConfirmed(
  state: NoteConfirmedSourcesState | null,
  currentVaultId: string | null,
  epoch: number,
  sourceId: string,
  sessionId?: string,
): boolean {
  if (!state) return false;
  if (state.vaultId !== currentVaultId || state.epoch !== epoch) return false;
  if (sessionId !== undefined && state.sessionId !== sessionId) return false;
  return state.sourceIds.includes(sourceId);
}

/**
 * メモ由来 Memory の書き戻し遮断述語（§2.5＋§6.3）。
 * 遮断理由を返す（null = 書き戻してよい）：
 *   - "note-memory-suspended"：メモ由来で現時点で有効でない
 *     （正の集合外・未捕捉・状態不明・Source 不在・マーカー由来・overlay 減算・
 *     overlay 破損 fail-closed）
 *   - "note-source-unconfirmed"：有効だが Source の Vault 側状態が未確認
 *     （起動時 flush 再投影窓の保留。確認できれば自動再開する）
 * メモ由来でない Memory は常に null（通常 Memory・会話由来を誤って止めない）。
 * `usableIds` は overlay 減算済みの有効集合（noteMemory.usableNoteMemoryIds）。
 */
export function noteMemoryWriteBackBlock(
  memory: Pick<MemoryObject, "id" | "sourceId" | "metadata">,
  usableIds: ReadonlySet<string>,
  confirmed: boolean,
): NoteWriteBackBlockReason | null {
  if (!memory.sourceId || memory.metadata?.sourceType !== "note") return null;
  if (!usableIds.has(memory.id)) return NOTE_MEMORY_SUSPENDED_REASON;
  if (!confirmed) return NOTE_SOURCE_UNCONFIRMED_REASON;
  return null;
}
