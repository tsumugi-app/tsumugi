import { sha256FingerprintSync } from "./evidenceSelection";
import type { EvidenceQuotePosition, EvidenceSelectionRecord } from "./types";

/**
 * 根拠保存 ステップ D-0（原文参照の検証コア、オーナー承認 2026-12-11）。
 *
 * 位置づけ（設計整理 `tsumugi-evidence-storage-bd-design-clarification.md` §7.2・§8）：
 * 「手元にある由来会話のユーザー発言列 ＋ 選択レコード 1 件」を入力とする、決定的・
 * 読み取り専用の純粋関数である。会話の読み込み・tombstone／意思の確認といった I/O は
 * 呼び出し側（将来の D 読み込み層、または Capture／UPDATE の保存処理）が担い、本関数は
 * その判定結果を入力の形で受け取るだけである。保存データへの書き戻しは一切しない。
 * 本モジュールはまだどの本番経路からも呼ばれない（B の退去証明と D の監査経路が
 * 同じ検証を共有するための先行実装）。
 *
 * 解決の統一規則（§8.1。再配置かどうかを問わない）：
 * - 候補集合は、同一会話の利用可能なユーザー発言のうち、発言全体のフィンガープリント
 *   **と**出典文字数（コードポイント）の双方が選択レコードと一致するもの全て。
 * - 候補は選択レコードの全アンカー（記録された index、記録された timestamp）で絞る。
 *   timestamp アンカーは「記録に timestamp がある場合、候補の timestamp が同じ時刻で
 *   あること」を要求する（候補側に timestamp が無い・不正な場合は矛盾として扱う。
 *   アンカーが存在しないことと、アンカーが矛盾することは区別する）。
 * - 全アンカーと矛盾しない候補がちょうど 1 件の場合のみ解決とする。複数あれば、
 *   そのうち 1 件が記録された index にあっても推測で決めず、曖昧として解決不能に倒す
 *   （外部編集で index がずれ、同一文章の別発言が記録 index の位置に来た場合と
 *   区別できないため）。解決先が記録 index と異なれば再配置としてフラグを付ける。
 * - 記録 index の発言そのものが削除／意思で利用不可と分かっている場合は、同一文章の
 *   別発言が存在してもそちらで解決しない（帰属の取り違えと、撤回された根拠の
 *   迂回利用を避ける）。失敗クラス (a)／(b) として区別して返す。
 *
 * 失敗の 3 クラス（§8.2。区別を潰すこと自体が安全性のバグになる）：
 * - `original-deleted`（a）：原文が削除された。複製 quote は無条件に有効とは扱わない。
 * - `will-blocked`（b）：本人の意思により利用できない。解決は原文を取得してはならない。
 *   入力型の時点で、削除／利用不可の発言は本文を持たない（呼び出し側が本文を渡す
 *   必要も、渡す余地もない）。
 * - `unresolvable`（c）：単に解決できない。複製 quote が従来どおり既定の証拠であり続け、
 *   使えなくなるのは全文・区間への格上げだけである。
 *
 * フィンガープリントは文字列の同一性の照合手段にすぎず、本人の意思や根拠の現在の
 * 有効性の証明ではない（evidenceSelection.ts と同じ境界）。
 */

/**
 * 由来会話のユーザー発言 1 件（Capture の検証と同じ index 空間。配列の位置が index）。
 * 削除済み・意思で利用不可の発言は、index 空間を保つためのマーカーとして本文なしで
 * 渡す。呼び出し側が発言を配列から除いて index 空間を詰めた場合、記録 index は
 * 別の発言を指すことになるため、その形では渡さないこと（会話全体が削除／利用不可の
 * 場合は `EvidenceReferenceSource` の会話レベル状態を使う）。
 */
export type EvidenceReferenceTurn =
  | { status: "available"; content: string; timestamp?: string }
  | { status: "deleted" }
  | { status: "will-blocked" };

/** 由来会話そのものの状態。会話レベルの削除・意思は、発言列を渡さずにここで表す。 */
export type EvidenceReferenceSource =
  | { status: "available"; userTurns: readonly EvidenceReferenceTurn[] }
  | { status: "deleted" }
  | { status: "will-blocked" };

export type EvidenceReferenceUnresolvableReason =
  /** 選択レコード自体が壊れている（index・出典文字数・フィンガープリント・timestamp の形式不正）。 */
  | "invalid-record"
  /** 記録 index が発言列の範囲外で、一致する候補も無い。 */
  | "index-out-of-range"
  /** フィンガープリント＋出典文字数が一致する発言が会話内に無い（外部編集で文章が変わった等）。 */
  | "fingerprint-mismatch"
  /** 全アンカーと矛盾しない候補が複数ある（同一文章の双子を含む）。推測で決めない。 */
  | "ambiguous"
  /** 一致する候補はあるが、すべて timestamp アンカーと矛盾する（記録 index 先の一致も含め解決としない）。 */
  | "timestamp-contradiction";

export type EvidenceReferenceSpanFailure =
  /** 位置情報の index が選択レコードの index と異なり、この選択の位置情報ではない。 */
  | "position-index-mismatch"
  /** 区間が解決先発言の範囲外、または区間の形式が不正。 */
  | "span-out-of-range"
  /** 区間テキストのフィンガープリントが位置情報のフィンガープリントと一致しない。 */
  | "span-fingerprint-mismatch";

export type EvidenceReferenceResult =
  | {
      status: "resolved";
      /** 解決先発言の index（入力の発言列における位置）。 */
      index: number;
      /** 解決先が記録された index と異なる（発言の挿入・削除でずれた）場合 true。 */
      relocated: boolean;
      /** 解決先発言の全文（逐語）。 */
      text: string;
      /** 解決先 turn の timestamp（有効な ISO の場合のみ。時系列照合の材料であり、判定は利用側の責務）。 */
      timestamp?: string;
      /**
       * 位置情報が与えられ、区間照合まで通った場合の区間。位置情報が無い場合と
       * 区間照合に失敗した場合は null（失敗理由は `spanFailure`。発言レベルの解決
       * 自体は成立しているため、区間の失敗で全体を解決不能にはしない）。
       */
      span: { start: number; end: number; text: string } | null;
      spanFailure: EvidenceReferenceSpanFailure | null;
    }
  | { status: "original-deleted" }
  | { status: "will-blocked" }
  | {
      status: "unresolvable";
      reason: EvidenceReferenceUnresolvableReason;
      /** 曖昧・timestamp 矛盾の場合の、フィンガープリント一致候補の件数（監査用の材料）。 */
      candidateCount?: number;
    };

const FINGERPRINT_PATTERN = /^[0-9a-f]{16}$/;
const isValidIso = (v: unknown): v is string => typeof v === "string" && v.length > 0 && Number.isFinite(Date.parse(v));

function isValidRecord(record: EvidenceSelectionRecord): boolean {
  return (
    typeof record === "object" && record !== null &&
    Number.isSafeInteger(record.index) && record.index >= 0 &&
    Number.isSafeInteger(record.sourceChars) && record.sourceChars > 0 &&
    typeof record.fingerprint === "string" && FINGERPRINT_PATTERN.test(record.fingerprint) &&
    (record.timestamp === undefined || isValidIso(record.timestamp))
  );
}

/**
 * 選択レコード 1 件を、手元の由来会話に対して検証・解決する。
 *
 * `position` は任意（旧形式・位置情報が落ちた Memory では渡さない）。渡された場合は
 * 発言レベルの解決後に区間（UTF-16 オフセット）まで照合する。再配置された場合も、
 * 解決先の文字列はフィンガープリント一致により出典と同一であるため、区間オフセットは
 * そのまま適用できる。
 */
export function verifyEvidenceReference(
  source: EvidenceReferenceSource,
  record: EvidenceSelectionRecord,
  position?: EvidenceQuotePosition,
  // ステップ B の性能条件：発言フィンガープリントの事前計算を呼び出し側で一度だけ行い、
  // レコードごとに発言列を走査して再計算しないための共有入力。意味は変えない
  // （渡された値は発言文字列の SHA-256 先頭 16 桁であることが前提で、欠けた発言は
  // その場で計算する）。
  precomputed?: { turnFingerprints?: readonly (string | undefined)[] },
): EvidenceReferenceResult {
  if (!isValidRecord(record)) return { status: "unresolvable", reason: "invalid-record" };
  if (source.status === "deleted") return { status: "original-deleted" };
  if (source.status === "will-blocked") return { status: "will-blocked" };

  const turns = source.userTurns;
  // 記録 index の発言そのものの状態が分かっている場合は、同一文章の別発言で
  // 解決しない（帰属の取り違え・撤回の迂回を避ける。§8.2 のクラス (a)／(b)）。
  const recorded = record.index < turns.length ? turns[record.index] : undefined;
  if (recorded?.status === "deleted") return { status: "original-deleted" };
  if (recorded?.status === "will-blocked") return { status: "will-blocked" };

  // 候補集合：フィンガープリント＋出典文字数（コードポイント）の双方が一致する
  // 利用可能な発言。片方だけでは足りない（§3 の正当性手順 4）。
  const candidates: { index: number; content: string; timestamp?: string }[] = [];
  for (let index = 0; index < turns.length; index++) {
    const turn = turns[index];
    if (turn.status !== "available" || typeof turn.content !== "string") continue;
    if (Array.from(turn.content).length !== record.sourceChars) continue;
    const turnFingerprint = precomputed?.turnFingerprints?.[index] ?? sha256FingerprintSync(turn.content);
    if (turnFingerprint !== record.fingerprint) continue;
    candidates.push({ index, content: turn.content, ...(isValidIso(turn.timestamp) ? { timestamp: turn.timestamp } : {}) });
  }

  // timestamp アンカー：記録に timestamp がある場合、候補の timestamp が同じ時刻で
  // あることを要求する（候補側の欠落・不正は矛盾として扱う）。
  const recordTime = record.timestamp === undefined ? undefined : Date.parse(record.timestamp);
  const anchorConsistent = candidates.filter(
    (c) => recordTime === undefined || (c.timestamp !== undefined && Date.parse(c.timestamp) === recordTime),
  );

  if (anchorConsistent.length === 0) {
    if (candidates.length > 0) {
      return { status: "unresolvable", reason: "timestamp-contradiction", candidateCount: candidates.length };
    }
    return {
      status: "unresolvable",
      reason: record.index >= turns.length ? "index-out-of-range" : "fingerprint-mismatch",
    };
  }
  if (anchorConsistent.length > 1) {
    return { status: "unresolvable", reason: "ambiguous", candidateCount: anchorConsistent.length };
  }

  const hit = anchorConsistent[0];
  let span: { start: number; end: number; text: string } | null = null;
  let spanFailure: EvidenceReferenceSpanFailure | null = null;
  if (position !== undefined) {
    if (position.index !== record.index) {
      spanFailure = "position-index-mismatch";
    } else if (
      !Number.isSafeInteger(position.start) || !Number.isSafeInteger(position.end) ||
      position.start < 0 || position.end < position.start || position.end > hit.content.length
    ) {
      spanFailure = "span-out-of-range";
    } else {
      const text = hit.content.slice(position.start, position.end);
      if (sha256FingerprintSync(text) !== position.fingerprint) {
        spanFailure = "span-fingerprint-mismatch";
      } else {
        span = { start: position.start, end: position.end, text };
      }
    }
  }

  return {
    status: "resolved",
    index: hit.index,
    relocated: hit.index !== record.index,
    text: hit.content,
    ...(hit.timestamp !== undefined ? { timestamp: hit.timestamp } : {}),
    span,
    spanFailure,
  };
}

/**
 * D の経路 (a)（検証・監査、読み取り専用）の最小ラッパ：Memory の選択レコード全件を
 * 手元の由来会話に対して検証し、レコードごとの結果と件数サマリを返す。何も書き戻さない。
 *
 * 位置情報の対応付けは index で行う。同じ index の位置情報が複数ある場合は、どの
 * 選択に対応するか決定的に知る手段がないため、その選択には位置情報を渡さない
 * （発言レベルの検証のみ行う）。選択レコードを持たない旧形式 Memory では
 * `hasSelectionRecords: false` で結果は空になる（複製から選択を再構成しない）。
 */
export interface EvidenceReferenceAudit {
  hasSelectionRecords: boolean;
  results: { record: EvidenceSelectionRecord; result: EvidenceReferenceResult }[];
  counts: { resolved: number; originalDeleted: number; willBlocked: number; unresolvable: number };
}

export function auditEvidenceReferences(
  source: EvidenceReferenceSource,
  selection: readonly EvidenceSelectionRecord[] | undefined,
  positions?: readonly EvidenceQuotePosition[],
): EvidenceReferenceAudit {
  const records = selection ?? [];
  const positionByIndex = new Map<number, EvidenceQuotePosition | null>();
  for (const p of positions ?? []) {
    positionByIndex.set(p.index, positionByIndex.has(p.index) ? null : p);
  }
  const results = records.map((record) => ({
    record,
    result: verifyEvidenceReference(source, record, positionByIndex.get(record.index) ?? undefined),
  }));
  const counts = { resolved: 0, originalDeleted: 0, willBlocked: 0, unresolvable: 0 };
  for (const { result } of results) {
    if (result.status === "resolved") counts.resolved++;
    else if (result.status === "original-deleted") counts.originalDeleted++;
    else if (result.status === "will-blocked") counts.willBlocked++;
    else counts.unresolvable++;
  }
  return { hasSelectionRecords: records.length > 0, results, counts };
}
