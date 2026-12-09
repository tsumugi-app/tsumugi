import type { EvidenceQuotePosition, EvidenceSelectionRecord } from "./types";

/**
 * 根拠保存 第1段階（選択レコード、オーナー承認 2026-12-09）。
 *
 * 目的は1つだけ：Evidence Boundary の検証を通過して採用された証拠選択の「全件」を、
 * 逐語の複製（evidenceQuotes、最大12件・先頭200字）とは別に、軽量なレコードとして保持する。
 * これにより「複製の量の制限」と「選択されたという情報の喪失」を分離する。
 *
 * 境界（絶対条件）：
 * - レコードは、サーバが検証した index の集合からのみ作る。棄却された候補の index は記録しない。
 * - フィンガープリントは出典の照合手段にすぎない。本人の意思や、根拠の現在の有効性の
 *   証明として使う経路を作らない（削除・訂正・意思の判定は、従来どおり保存基盤と
 *   意思適用の経路だけが担う）。
 * - このモジュールは読み書きの付随情報だけを扱い、Retrieval・生成・訂正検出の入力は変えない。
 */

const FINGERPRINT_PATTERN = /^[0-9a-f]{16}$/;
/** 壊れた保存データが無制限に膨らまないための上限（通常の選択件数は会話の発言数以下）。 */
export const MAX_STORED_EVIDENCE_SELECTION = 512;
/** 位置情報は保存 quote（最大12件）と対になるもの。通常値を大きく超えたら壊れている。 */
export const MAX_STORED_EVIDENCE_POSITIONS = 64;

const isValidIso = (v: unknown): v is string => typeof v === "string" && v.length > 0 && Number.isFinite(Date.parse(v));

/**
 * SHA-256（hex）の先頭16桁。脅威モデルは攻撃ではなく、外部編集・復元・同期による
 * 偶発的なずれの検出である。`crypto.subtle` が使えない環境では undefined を返し、
 * 呼び出し側は「フィンガープリント無しのレコードは作らない」フォールバックにする
 * （不完全なレコードを保存するより、付けない方が従来挙動と一致する）。
 */
export async function sha256Fingerprint(text: string): Promise<string | undefined> {
  try {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) return undefined;
    const digest = await subtle.digest("SHA-256", new TextEncoder().encode(text));
    const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    return hex.slice(0, 16);
  } catch {
    return undefined;
  }
}

/** 複数の文字列についてフィンガープリントをまとめて計算する（重複は1回だけ計算）。 */
export async function fingerprintMapFor(texts: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const text of new Set(texts)) {
    const fp = await sha256Fingerprint(text);
    if (fp !== undefined) out.set(text, fp);
  }
  return out;
}

/**
 * /api/capture が additive に返す検証済み index を、クライアント側でも再検証する
 * （profileClaims等と同じ二重検証のパターン）。配列でない・範囲外・非整数が1つでも
 * 混ざっていれば全体を信用しない（undefined）。この値は付随情報の材料であり、
 * ここで落ちても Capture 自体（quote の保存）は従来どおり続く。
 */
export function validateServerEvidenceIndexes(raw: unknown, userMessageCount: number): number[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: number[] = [];
  for (let position = 0; position < raw.length; position++) {
    const value: unknown = raw[position];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value >= userMessageCount) return undefined;
    if (!out.includes(value)) out.push(value);
  }
  return out;
}

/**
 * 検証済み index から選択レコードを組み立てる。出典発言のフィンガープリントが
 * 得られない index は、照合手段を欠くため記録しない（fail-soft：その index の
 * 選択情報だけが残らない。quote の保存には影響しない）。
 */
export function buildEvidenceSelectionRecords(
  userTurns: readonly { content: string; timestamp?: unknown }[],
  indexes: readonly number[],
  fingerprints: ReadonlyMap<string, string>,
): EvidenceSelectionRecord[] {
  const out: EvidenceSelectionRecord[] = [];
  for (const index of indexes) {
    const turn = Number.isSafeInteger(index) ? userTurns[index] : undefined;
    if (!turn || typeof turn.content !== "string") continue;
    const fingerprint = fingerprints.get(turn.content);
    if (fingerprint === undefined) continue;
    out.push({
      index,
      sourceChars: Array.from(turn.content).length,
      fingerprint,
      ...(isValidIso(turn.timestamp) ? { timestamp: turn.timestamp } : {}),
    });
  }
  return out;
}

const selectionKey = (r: EvidenceSelectionRecord): string => `${r.index}:${r.fingerprint}`;

/** 保存済み（Markdown・IndexedDB）の選択レコードを検証して読み込む。壊れた項目は、その項目だけ捨てる（例外を投げない）。 */
export function sanitizeStoredEvidenceSelection(raw: unknown): EvidenceSelectionRecord[] {
  if (!Array.isArray(raw)) return [];
  const out: EvidenceSelectionRecord[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (out.length >= MAX_STORED_EVIDENCE_SELECTION) break;
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const m = item as Record<string, unknown>;
    if (
      typeof m.index !== "number" || !Number.isSafeInteger(m.index) || m.index < 0 ||
      typeof m.sourceChars !== "number" || !Number.isSafeInteger(m.sourceChars) || m.sourceChars <= 0 ||
      typeof m.fingerprint !== "string" || !FINGERPRINT_PATTERN.test(m.fingerprint)
    ) {
      continue;
    }
    const record: EvidenceSelectionRecord = {
      index: m.index,
      sourceChars: m.sourceChars,
      fingerprint: m.fingerprint,
      ...(isValidIso(m.timestamp) ? { timestamp: m.timestamp } : {}),
    };
    const key = selectionKey(record);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(record);
  }
  return out;
}

/** 保存済みの位置情報を検証して読み込む。壊れた項目は、その項目だけ捨てる（例外を投げない）。 */
export function sanitizeStoredEvidencePositions(raw: unknown): EvidenceQuotePosition[] {
  if (!Array.isArray(raw)) return [];
  const out: EvidenceQuotePosition[] = [];
  for (const item of raw) {
    if (out.length >= MAX_STORED_EVIDENCE_POSITIONS) break;
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const m = item as Record<string, unknown>;
    if (
      typeof m.index !== "number" || !Number.isSafeInteger(m.index) || m.index < 0 ||
      typeof m.start !== "number" || !Number.isSafeInteger(m.start) || m.start < 0 ||
      typeof m.end !== "number" || !Number.isSafeInteger(m.end) || m.end < m.start ||
      typeof m.fingerprint !== "string" || !FINGERPRINT_PATTERN.test(m.fingerprint)
    ) {
      continue;
    }
    out.push({ index: m.index, start: m.start, end: m.end, fingerprint: m.fingerprint });
  }
  return out;
}

/**
 * 保存された位置情報が、保存 quote の配列と完全に対応しているか（読み込み側の保持条件）。
 *
 * 位置情報は quote と位置で対応する併記情報であり、対応が壊れた位置情報は「ずれた対応付けを
 * 有効に見せる」ため、以下のいずれかなら全体を落とす（quote 自体は落とさない）：
 * - 件数が quote と一致しない（壊れた要素が sanitize で落ちて、残りの要素が quote に対して
 *   ずれた場合を含む）
 * - 区間の長さが、対応する quote の長さと一致しない（Vault 編集で quote が差し替え・
 *   並べ替えられた場合の検出）
 *
 * フィンガープリント自体の照合はここでは行わない（parse は同期処理のため）。quote の文字列が
 * 同じ長さで差し替わった場合の検出は、利用側（Capture UPDATE の対応付け）が quote 自身の
 * フィンガープリントと照合して担う。
 */
export function evidencePositionsCorrespondToQuotes(
  quotes: readonly string[],
  positions: readonly EvidenceQuotePosition[],
): boolean {
  if (quotes.length === 0 || positions.length !== quotes.length) return false;
  return positions.every((p, i) => p.end - p.start === quotes[i].length);
}

/**
 * Capture UPDATE時の選択レコードの和集合マージ。
 *
 * 和集合の入力は「現在の保存済みレコード（existing）」と「今回の Capture で新たに
 * 検証された選択（incoming）」の2つだけである。Markdown ファイルや他の会話、
 * evidenceQuotes の文字列からは再構成しない。したがって、訂正・編集・削除によって
 * existing から取り除かれたレコードは、incoming に同じ発言の新たな検証済み選択が
 * 含まれない限り、和集合では戻らない（復活経路を作らない）。
 * 重複判定は index＋フィンガープリント（同一発言の再選択は1件に畳む）。
 */
export function mergeEvidenceSelection(
  existing: readonly EvidenceSelectionRecord[] | undefined,
  incoming: readonly EvidenceSelectionRecord[],
): EvidenceSelectionRecord[] {
  const out: EvidenceSelectionRecord[] = [];
  const seen = new Set<string>();
  for (const record of [...sanitizeStoredEvidenceSelection(existing ?? []), ...sanitizeStoredEvidenceSelection(incoming)]) {
    const key = selectionKey(record);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(record);
    if (out.length >= MAX_STORED_EVIDENCE_SELECTION) break;
  }
  return out;
}
