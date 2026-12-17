import type { EvidenceQuotePosition, EvidenceSelectionRecord } from "./types";

/**
 * 根拠保存 第1段階（選択レコード、オーナー承認 2026-12-09）。
 *
 * 目的は1つだけ：Evidence Boundary の検証を通過して採用された証拠選択の「全件」を、
 * 逐語の複製（evidenceQuotes）とは別に、軽量なレコードとして保持する。
 * 根拠保存 再設計（2026-12-11、保持契約の再確定）：evidenceQuotes は保存上限なしで
 * 全文字列を保持する（旧設計の保存12件・退去は廃止）。12件は用途別採用上限の暫定値
 * として採用層（evidenceAdoption.ts）が担う。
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
/**
 * 位置情報の保存上限（暫定512件、選択レコード上限と揃える。2026-12-11 再設計で
 * 64件から引き上げ）。上限超過時は位置情報が対応しなくなり位置情報だけが落ちる。
 * quote 文字列自体は上限によらず全件保持される（超過が quote 喪失につながらない）。
 */
export const MAX_STORED_EVIDENCE_POSITIONS = 512;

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

// ---- 同期版 SHA-256 ----
//
// Markdown の parse は同期処理のため `crypto.subtle`（非同期）を使えない。保存された
// 位置情報のフィンガープリント照合を parse 時点で行うために、同一仕様の SHA-256 を
// 同期実装する。脅威モデルは攻撃ではなく偶発的なずれの検出であり、実装の正しさは
// テストで `crypto.subtle` 版と多様な入力で突き合わせて保証する（evidenceSelection.test.ts）。

const SHA256_K: readonly number[] = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

/** SHA-256 hex フル長（64桁）の同期版。本文ハッシュ（noteSource）等、切り詰めない用途向け。 */
export function sha256HexSync(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const bitLengthLow = (bytes.length << 3) >>> 0;
  const bitLengthHigh = Math.floor(bytes.length / 0x20000000) >>> 0;
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLength);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLength - 8, bitLengthHigh);
  view.setUint32(paddedLength - 4, bitLengthLow);
  const rotr = (x: number, n: number): number => (x >>> n) | (x << (32 - n));
  const w = new Uint32Array(64);
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  for (let block = 0; block < paddedLength; block += 64) {
    for (let t = 0; t < 16; t++) w[t] = view.getUint32(block + t * 4);
    for (let t = 16; t < 64; t++) {
      const s0 = rotr(w[t - 15], 7) ^ rotr(w[t - 15], 18) ^ (w[t - 15] >>> 3);
      const s1 = rotr(w[t - 2], 17) ^ rotr(w[t - 2], 19) ^ (w[t - 2] >>> 10);
      w[t] = (w[t - 16] + s0 + w[t - 7] + s1) | 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let t = 0; t < 64; t++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[t] + w[t]) | 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) | 0;
      h = g; g = f; f = e; e = (d + temp1) | 0;
      d = c; c = b; b = a; a = (temp1 + temp2) | 0;
    }
    h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0; h5 = (h5 + f) | 0; h6 = (h6 + g) | 0; h7 = (h7 + h) | 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((x) => (x >>> 0).toString(16).padStart(8, "0")).join("");
}

/** `sha256Fingerprint` の同期版（SHA-256 hex の先頭16桁）。parse 時点の照合用。 */
export function sha256FingerprintSync(text: string): string {
  return sha256HexSync(text).slice(0, 16);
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
 * - 区間の長さが、対応する quote の長さと一致しない
 * - 位置情報のフィンガープリントが、対応する quote 自身のフィンガープリントと一致しない
 *   （Vault 編集で quote が同じ長さの別文章に差し替わった場合・同じ長さの quote が
 *   並べ替えられた場合の検出。フィンガープリントは quote 文字列自体の SHA-256 のため、
 *   parse が同期処理でも同期版で照合できる）
 *
 * ここで照合できるのは「ファイル内での quote と位置情報の内部整合」までである。位置情報が
 * 指す出典発言の区間そのものの正しさは、出典と突き合わせる経路（Capture UPDATE の
 * 対応付け、および将来の参照解決）が担う。また、文字列が完全に同一の quote 同士が
 * 入れ替わった場合は、ファイル内の情報だけでは原理的に検出できない（quote が同一なら
 * 対応付けの意味も同一に近く、実害は出典 index の帰属に限られる）。
 */
export function evidencePositionsCorrespondToQuotes(
  quotes: readonly string[],
  positions: readonly EvidenceQuotePosition[],
): boolean {
  if (quotes.length === 0 || positions.length !== quotes.length) return false;
  return positions.every(
    (p, i) => p.end - p.start === quotes[i].length && p.fingerprint === sha256FingerprintSync(quotes[i]),
  );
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
