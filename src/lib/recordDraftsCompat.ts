/**
 * 出所メタデータ方式Bの先行導入：`recordDrafts` 限定の互換性保護
 * （tsumugi-record-provenance-storage-comparison.md §10 案B、オーナー承認 2026-12-11）。
 *
 * 目的は「方式Bが Markdown frontmatter へ `recordDrafts` を書き始める前に、
 * そのキーを素通しで保持・書き戻すコードを行き渡らせる」ことだけである。
 * - 本モジュール搭載版は、ファイルに既に存在する `recordDrafts` を保持して
 *   書き戻すが、新しいペイロードの書き出しは行わない（方式Bの書き込み開始は
 *   互換性保護の本番反映と証拠確認後の別途判断）。
 * - 汎用未知キー保持は行わない。保持対象は許可リスト
 *   （PRESERVED_CONVERSATION_FRONTMATTER_KEYS）に明示登録されたキーだけであり、
 *   新しい frontmatter キーを追加する変更では許可リスト登録を必須とする
 *   （登録忘れは無言喪失の再発になる。未登録キーの書き出し検出はテスト側）。
 * - 保持した値は表示・Capture・形成のいずれにも使わない（採用判定と使用判定は
 *   方式B側の責務）。ここでは意味論のうち競合解決に必要な部分だけを固定する：
 *   欠落と明示的失効（内容を持たない失効マーカー）を区別し、解決順序は
 *   「失効マーカー（境界が新しいもの）＞確認済みペイロード＞欠落」とする。
 *   欠落が負けるのは確認済みペイロードに対してのみであり、意図的に失効させた
 *   情報が欠落側との統合で復活する経路は作らない。
 * - 失効マーカーは状態列挙値＋境界時刻のみを持ち、記録内容・根拠引用・対象語・
 *   派生物を含めない（余分なキーを持つマーカーは検証落ち＝欠落として扱う）。
 * - 破損値（JSON破損・型違い・巨大値）は欠落として扱い、会話本文の読み込みは
 *   決して失敗させない（fail-soft）。ただし生の文字列自体は保持して書き戻す
 *   （意味を理解できない値を黙って消さない。確認済み側と競合した場合は
 *   確認済み側が勝つ）。
 * - 互換性保護を持たない旧コードへの切り戻しは安全ではない：旧コード保存1回で
 *   `recordDrafts` は落ちる（§9.4実測）。切り戻し手順ではバックアップ必須。
 */
import { sanitizeRecordDraft, type RecordDraft } from "./recordDraft";

/** 許可リスト：意味を理解しないコードでも素通しで保持・書き戻す frontmatter キー。 */
export const PRESERVED_CONVERSATION_FRONTMATTER_KEYS = ["recordDrafts"] as const;

/** 失効マーカーの状態。記録内容を含まない列挙値のみ。 */
export type RecordDraftExpiryState = "corrected" | "will_expired" | "deleted" | "invalidated";

const EXPIRY_STATES: ReadonlySet<string> = new Set(["corrected", "will_expired", "deleted", "invalidated"]);

/** 内容を持たない失効マーカー（状態列挙値＋境界時刻のみ）。 */
export interface RecordDraftExpiryMarker {
  state: RecordDraftExpiryState;
  /** 失効境界の時刻（ISO 8601 UTC）。これより前の材料からの復活を止める境界。 */
  boundary: string;
}

export type RecordDraftsEntry =
  | { payload: RecordDraft }
  | { expired: RecordDraftExpiryMarker };

/** `recordDrafts` の値：turn timestamp → エントリ。frontmatter 上は JSON 文字列。 */
export interface RecordDraftsDocument {
  v: 1;
  entries: Record<string, RecordDraftsEntry>;
}

export type ParsedRecordDrafts =
  | { kind: "absent" }
  | { kind: "corrupt"; raw: string }
  | { kind: "valid"; raw: string; document: RecordDraftsDocument; normalized: string };

const MAX_RAW_CHARS = 1_000_000;
const MAX_ENTRIES = 1000;
const BOUNDARY_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function validBoundary(value: unknown): value is string {
  if (typeof value !== "string" || !BOUNDARY_PATTERN.test(value)) return false;
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return false;
  const normalizedInput = value.replace(/(?:\.(\d{1,3}))?Z$/, (_, fraction: string | undefined) =>
    `.${(fraction ?? "").padEnd(3, "0")}Z`);
  return new Date(timestamp).toISOString() === normalizedInput;
}

/** frontmatter から読んだ生値を、保持・書き戻し用の生文字列へ寄せる。 */
export function recordDraftsRawString(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value.length > 0 ? value : undefined;
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

function parseEntry(value: unknown): RecordDraftsEntry | null {
  if (!isPlainObject(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== 1) return null;
  if (keys[0] === "payload") {
    const payload = sanitizeRecordDraft(value.payload);
    return payload ? { payload } : null;
  }
  if (keys[0] === "expired") {
    const marker = value.expired;
    if (!isPlainObject(marker)) return null;
    // 内容を持たないことの強制：状態と境界以外のキー（記録内容・派生物）は許さない。
    if (Object.keys(marker).sort().join(",") !== "boundary,state") return null;
    if (typeof marker.state !== "string" || !EXPIRY_STATES.has(marker.state)) return null;
    if (!validBoundary(marker.boundary)) return null;
    return { expired: { state: marker.state as RecordDraftExpiryState, boundary: marker.boundary } };
  }
  return null;
}

/** 検証＋正規化を通った形の JSON 文字列（意味的比較・書き戻しの正規形）。 */
export function normalizeRecordDraftsDocument(document: RecordDraftsDocument): string {
  const entries: Record<string, RecordDraftsEntry> = {};
  for (const key of Object.keys(document.entries).sort()) entries[key] = document.entries[key];
  return JSON.stringify({ v: 1, entries });
}

/**
 * 生値の解析。検証落ちはすべて corrupt（意味論上は欠落）として扱い、
 * 例外は投げない（会話本文の読み込みを失敗させない fail-soft）。
 */
export function parseRecordDrafts(value: unknown): ParsedRecordDrafts {
  const raw = recordDraftsRawString(value);
  if (raw === undefined) return { kind: "absent" };
  if (raw.length > MAX_RAW_CHARS) return { kind: "corrupt", raw };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { kind: "corrupt", raw };
  }
  if (!isPlainObject(parsed) || parsed.v !== 1 || !isPlainObject(parsed.entries)) return { kind: "corrupt", raw };
  if (Object.keys(parsed).some((key) => key !== "v" && key !== "entries")) return { kind: "corrupt", raw };
  const entryKeys = Object.keys(parsed.entries);
  if (entryKeys.length > MAX_ENTRIES) return { kind: "corrupt", raw };
  const entries: Record<string, RecordDraftsEntry> = {};
  for (const key of entryKeys) {
    if (!key) return { kind: "corrupt", raw };
    const entry = parseEntry(parsed.entries[key]);
    if (!entry) return { kind: "corrupt", raw };
    entries[key] = entry;
  }
  const document: RecordDraftsDocument = { v: 1, entries };
  return { kind: "valid", raw, document, normalized: normalizeRecordDraftsDocument(document) };
}

const entryNormalized = (entry: RecordDraftsEntry): string => JSON.stringify(entry);

/**
 * 2つの生値の競合・混在解決（§9.2・§10の順序）。
 * エントリ単位で「失効マーカー（境界が新しいもの）＞確認済みペイロード＞欠落」。
 * - 欠落（キー無し・検証落ち）は確認済みペイロードを上書きしない。
 * - 失効マーカーは確認済みペイロードに勝つ（意図的失効の復活経路を作らない）。
 * - 両方確認済みで食い違う、または境界同時刻で状態の違うマーカー同士は競合
 *   （null を返し、呼び出し側が conflict として表面化させる。黙って寄せない）。
 * 戻り値は保持・書き戻し用の生文字列（正規形）。保持すべきものが無ければ undefined。
 */
export function resolvePreservedRecordDrafts(a: unknown, b: unknown): string | undefined | null {
  const pa = parseRecordDrafts(a);
  const pb = parseRecordDrafts(b);
  const validA = pa.kind === "valid" ? pa : null;
  const validB = pb.kind === "valid" ? pb : null;
  if (!validA && !validB) {
    // どちらも意味を持たない：生文字列があれば片方を保持する（黙って消さない）。
    if (pa.kind === "corrupt") return pa.raw;
    if (pb.kind === "corrupt") return pb.raw;
    return undefined;
  }
  if (validA && !validB) return validA.normalized;
  if (!validA && validB) return validB.normalized;
  const entries: Record<string, RecordDraftsEntry> = {};
  const keys = new Set([...Object.keys(validA!.document.entries), ...Object.keys(validB!.document.entries)]);
  for (const key of keys) {
    const ea = validA!.document.entries[key];
    const eb = validB!.document.entries[key];
    if (!ea) { entries[key] = eb; continue; }
    if (!eb) { entries[key] = ea; continue; }
    if (entryNormalized(ea) === entryNormalized(eb)) { entries[key] = ea; continue; }
    const markerA = "expired" in ea ? ea.expired : null;
    const markerB = "expired" in eb ? eb.expired : null;
    if (markerA && markerB) {
      if (markerA.boundary === markerB.boundary) return null; // 同時刻で状態が違う：寄せない
      entries[key] = markerA.boundary > markerB.boundary ? ea : eb;
      continue;
    }
    if (markerA) { entries[key] = ea; continue; }
    if (markerB) { entries[key] = eb; continue; }
    return null; // 両方確認済みで食い違う：競合として表面化させる
  }
  if (Object.keys(entries).length === 0) return undefined;
  return normalizeRecordDraftsDocument({ v: 1, entries });
}

/**
 * 意味的等価性：検証＋正規化を通った形同士で比べる。
 * 欠落と検証落ち（corrupt）はどちらも「意味を持たない」ため等しい。
 * 空エントリの文書も欠落と等しい。キー順序・空白の違いでは偽の差分を作らない。
 */
export function recordDraftsSemanticallyEqual(a: unknown, b: unknown): boolean {
  const pa = parseRecordDrafts(a);
  const pb = parseRecordDrafts(b);
  const form = (p: ParsedRecordDrafts): string | null =>
    p.kind === "valid" && Object.keys(p.document.entries).length > 0 ? p.normalized : null;
  return form(pa) === form(pb);
}
