/**
 * 直近ノート配信（2026-12-20 オーナー指示）：「書き留める」で書いた直後に「話す」で
 * 触れても、形成（Capture）は非同期で完了を待たず、形成前ノート本文を渡す経路が
 * 無かったため、内容が会話材料に入らなかった（実例：次男が早く起きすぎる件を
 * 書き留めた直後の「0歳児の次男に困っている」「さっき書き留めるで言ったけど」）。
 *
 * ここでは、発火ターンだけ「直近の書き留め」として本文抜粋を渡す：
 * - 明示言及：「さっき書き留め／メモに書いた」型の決定的検出（24時間以内のノート）
 * - 直近性＋話題一致：更新から2時間以内のノートと、発言・直近ターンの内容語が重なる
 * 条件：「記憶する」オンのノートのみ（オフは明示的意思として絶対に渡さない）、
 * 削除マーカー・削除overlay除外、overlay破損時はfail-closedで渡さない。
 * 形成済みMemoryが既に配送されているノートは重複回避で外す（形成前・未形成中心）。
 * 通常ターンはnullで、プロンプトは従来とバイト同一。保存形式変更・新規AI呼び出しは無い。
 *
 * 意思制御：呼び出し側が本文全文での遮断判定（excludeNote）を渡し、最終検査
 * （willDelivery.finalCheckRecentNotes）でも抜粋・見出しを落とす。抜粋を切る前に
 * 全文で判定するのは、切った後では上限を超える遮断言明が完全一致をすり抜けるため
 * （広域想起の代表要約と同じ作法）。
 */
import { isNoteCaptured, isNoteDeletionMarker, isNoteMemorizeEnabled, isNoteSource, noteContentHash, noteExcerpt, readNoteCaptureState } from "./noteSource";
import type { NoteOverlayState } from "./noteInvalidation";
import type { Source } from "./types";

export const RECENT_NOTES_INTENT = "recent-notes";
export const RECENT_NOTES_MAX = 3;
/** 本文抜粋の上限（コードポイント数）。 */
export const RECENT_NOTE_EXCERPT_MAX = 600;
/** 話題一致で拾う直近性の窓（更新時刻基準）。 */
export const RECENT_NOTE_TOPIC_WINDOW_MS = 2 * 60 * 60 * 1000;
/** 明示言及で拾う窓（「さっき書き留めた」は少し前でも本人の明示参照）。 */
export const RECENT_NOTE_EXPLICIT_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface RecentNoteEntry {
  /** 書いた（最後に更新した）時刻 ISO。 */
  writtenAt: string;
  /** 本文抜粋（上限600字）。 */
  excerpt: string;
  /** 現在本文がまだMemory形成されていない（形成中・失敗・未着地）か。 */
  pendingFormation: boolean;
}

export interface RecentNotesContext {
  intent: typeof RECENT_NOTES_INTENT;
  /** 明示言及で発火したか（falseは直近性＋話題一致）。 */
  explicit: boolean;
  notes: RecentNoteEntry[];
  /**
   * 端末内だけの由来（Source ID＋本文ハッシュ）。送信ペイロードには含めない
   * （chatContextRequestFields が外す）。応答生成中に編集・削除・記憶するオフへ
   * 変わったノート材料に依存する応答を保存しない着地前確認に使う。
   */
  provenance?: Array<{ sourceId: string; contentHash: string }>;
}

// ---------------------------------------------------------------------------
// 1. 明示言及の検出（決定的・ローカル）
// ---------------------------------------------------------------------------

/** 「書き留める／メモに書いた」への明示言及。単なる「メモ」という語の言及は拾わない。 */
const EXPLICIT_NOTE_MENTION =
  /書き留め|書き留めた|書きとめ|メモに書|メモで書|メモした|ノートに書|さっき書いた|先ほど書いた|書いたけど|書いたこと|書いておいた/;
/** 否定・中止（「書き留めたことは見ないで」等は配信しない）。 */
const NEGATED = /見ないで|読まないで|やめて|触れないで|思い出したくない/;

const normalizeText = (s: string) => (s ?? "").normalize("NFKC").replace(/\s+/g, " ").trim();

export function detectExplicitNoteMention(text: string): boolean {
  const t = normalizeText(text);
  if (!t || NEGATED.test(t)) return false;
  return EXPLICIT_NOTE_MENTION.test(t);
}

// ---------------------------------------------------------------------------
// 2. 話題一致（内容語・bigramの重なり）
// ---------------------------------------------------------------------------

/** 一致の根拠にしない一般的なbigram（助詞・定型表現）。 */
const GENERIC_BIGRAMS = new Set([
  "について", "ている", "ていた", "こと", "もの", "ため", "から", "まで", "けど", "けれど",
  "です", "ます", "した", "して", "する", "ある", "いる", "ない", "たい", "かな", "だね",
  "よね", "んだ", "ので", "のに", "ても", "でも", "とは", "には", "では", "へは",
]);

function bigrams(text: string): Set<string> {
  const chars = Array.from(normalizeText(text).replace(/[\s、。！？!?・…「」『』（）()]/g, ""));
  const out = new Set<string>();
  for (let i = 0; i + 1 < chars.length; i++) {
    const bg = chars[i] + chars[i + 1];
    if (!GENERIC_BIGRAMS.has(bg)) out.add(bg);
  }
  return out;
}

/** 漢字・カタカナ・英数字の連続（2字以上）＝内容語候補。ひらがなだけの語は数えない。 */
function contentTokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of normalizeText(text).matchAll(/[一-龥々]{2,}|[ァ-ヶー]{2,}|[A-Za-z0-9]{2,}/g)) {
    out.add(m[0]);
  }
  return out;
}

/**
 * 発言（＋直近ターン）とノート本文の話題一致。
 * 内容語（2字以上の漢字・カタカナ・英数字）が1つ重なるか、bigramが2つ以上重なれば一致。
 * 「0歳児の次男に困っている」→「次男」、「早く起きすぎ」→「早く」「起き」のbigramで拾える。
 */
export function noteTopicMatches(noteContent: string, userTexts: readonly string[]): boolean {
  const joined = userTexts.join(" ");
  if (!joined.trim()) return false;
  const noteTokens = contentTokens(noteContent);
  for (const token of contentTokens(joined)) {
    if (noteTokens.has(token)) return true;
    // 「起床」と「起きる」のような形違いは、内容語の先頭2字が本文にあれば一致とみなす
    // （2字の内容語そのものは上の完全一致で拾えるため、3字以上だけ）。
    if (Array.from(token).length >= 3 && noteContent.includes(Array.from(token).slice(0, 2).join(""))) return true;
  }
  const noteBigrams = bigrams(noteContent);
  let shared = 0;
  for (const bg of bigrams(joined)) {
    if (noteBigrams.has(bg)) {
      shared += 1;
      if (shared >= 2) return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// 3. 組み立て
// ---------------------------------------------------------------------------

export interface RecentNotesOptions {
  /** 現在時刻（ミリ秒）。 */
  nowMs: number;
  /** 直近の本人発言（現在の発言を除く）。話題一致の材料。 */
  recentUserTexts?: readonly string[];
  /** 既に配送されているMemory id集合。形成済みで配送済みのノートは重複回避で外す。 */
  deliveredMemoryIds?: ReadonlySet<string>;
  /** 本文全文での遮断判定（意思制御）。trueのノートは選定前に外す。 */
  excludeNote?: (source: Source) => boolean;
  limit?: number;
}

/**
 * 発火ターンなら直近ノートの抜粋（最大3件）を組み立てる。そうでなければnull
 * （通常ターンは材料が無く、プロンプトは従来とバイト同一）。
 *
 * overlayが破損（null）の場合はfail-closedでnull（削除・世代交代の減算を保証できない）。
 * overlay省略時は減算なしとして扱う（純粋判定の単体利用向け。本番経路は必ず渡す）。
 */
export function buildRecentNotesContext(
  sources: readonly Source[],
  overlay: NoteOverlayState | null | undefined,
  text: string,
  options: RecentNotesOptions
): RecentNotesContext | null {
  if (overlay === null) return null;
  // 「さっき書き留めた話は読まないで」型の明示拒否は、明示経路だけでなく
  // 話題一致経路でも渡さない（否定で明示判定が落ちて暗黙経路に回る迂回を塞ぐ）。
  if (EXPLICIT_NOTE_MENTION.test(normalizeText(text)) && NEGATED.test(normalizeText(text))) return null;
  const explicit = detectExplicitNoteMention(text);
  const limit = Math.min(RECENT_NOTES_MAX, Math.max(1, Math.floor(options.limit ?? RECENT_NOTES_MAX)));
  const userTexts = [text, ...(options.recentUserTexts ?? []).slice(-2)];
  const candidates: Array<{ source: Source; updatedMs: number; pendingFormation: boolean ;}> = [];
  for (const source of sources) {
    if (!isNoteSource(source) || isNoteDeletionMarker(source)) continue;
    // 「記憶する」オフは明示的な意思表示。明示言及でも絶対に渡さない。
    if (!isNoteMemorizeEnabled(source)) continue;
    if (!source.content.trim()) continue;
    const overlayEntry = overlay?.entries[source.id];
    if (overlayEntry?.kind === "deleted") continue;
    // 世代交代 overlay：別端末の新世代が未反映でローカル本文が旧世代のままなら、
    // 通常プールが減算している旧本文を抜粋で再導入しない。本文が新世代の
    // capturedHash と一致する場合だけ通す。
    if (overlayEntry?.kind === "superseded" && noteContentHash(source.content) !== overlayEntry.capturedHash) continue;
    const updatedMs = Date.parse(source.updatedAt);
    if (!Number.isFinite(updatedMs)) continue;
    const ageMs = options.nowMs - updatedMs;
    if (ageMs < 0) continue;
    if (explicit) {
      if (ageMs > RECENT_NOTE_EXPLICIT_WINDOW_MS) continue;
    } else {
      if (ageMs > RECENT_NOTE_TOPIC_WINDOW_MS) continue;
      if (!noteTopicMatches(source.content, userTexts)) continue;
    }
    if (options.excludeNote?.(source)) continue;
    const state = readNoteCaptureState(source);
    const captured = isNoteCaptured(source);
    // 形成済みで、そのMemoryが既に配送されているノートは二重に渡さない。
    // 形成済みでも配送されていない（Retrievalで落ちた）場合は本文抜粋で補う。
    if (
      captured &&
      options.deliveredMemoryIds &&
      state!.currentMemoryIds.length > 0 &&
      state!.currentMemoryIds.some((id) => options.deliveredMemoryIds!.has(id))
    ) {
      continue;
    }
    candidates.push({ source, updatedMs, pendingFormation: !captured });
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.updatedMs - a.updatedMs);
  const selected = candidates.slice(0, limit).filter(({ source }) => noteExcerpt(source.content, RECENT_NOTE_EXCERPT_MAX));
  if (selected.length === 0) return null;
  const notes = selected.map(({ source, pendingFormation }) => ({
    writtenAt: source.updatedAt,
    excerpt: noteExcerpt(source.content, RECENT_NOTE_EXCERPT_MAX),
    pendingFormation,
  }));
  const provenance = selected.map(({ source }) => ({ sourceId: source.id, contentHash: noteContentHash(source.content) }));
  return { intent: RECENT_NOTES_INTENT, explicit, notes, provenance };
}

/**
 * 由来が今も有効か（着地前確認）。組み立て後に編集（ハッシュ不一致）・削除
 * （マーカー化・削除overlay・消滅）・記憶するオフ・世代交代（新世代未反映）へ
 * 変わったノートが1件でもあれば false。overlay破損（null）も false。
 */
export function recentNoteProvenanceStillValid(
  provenance: readonly { sourceId: string; contentHash: string }[] | undefined,
  sources: readonly Source[],
  overlay: NoteOverlayState | null | undefined
): boolean {
  if (!provenance || provenance.length === 0) return true;
  if (overlay === null) return false;
  const byId = new Map(sources.map((source) => [source.id, source]));
  for (const item of provenance) {
    const source = byId.get(item.sourceId);
    if (!source || !isNoteSource(source) || isNoteDeletionMarker(source)) return false;
    if (!isNoteMemorizeEnabled(source)) return false;
    if (noteContentHash(source.content) !== item.contentHash) return false;
    const entry = overlay?.entries[source.id];
    if (entry?.kind === "deleted") return false;
    if (entry?.kind === "superseded" && entry.capturedHash !== item.contentHash) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// 4. サーバー側の再検証（fail-soft。client payloadを無条件でpromptへ入れない）
// ---------------------------------------------------------------------------

export function sanitizeRecentNotesContext(raw: unknown): RecentNotesContext | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.intent !== RECENT_NOTES_INTENT) return null;
  const notes: RecentNoteEntry[] = [];
  for (const item of Array.isArray(r.notes) ? r.notes : []) {
    if (typeof item !== "object" || item === null) continue;
    const row = item as Record<string, unknown>;
    if (typeof row.excerpt !== "string") continue;
    const excerpt = noteExcerpt(row.excerpt, RECENT_NOTE_EXCERPT_MAX);
    if (!excerpt) continue;
    const writtenAt = typeof row.writtenAt === "string" && Number.isFinite(Date.parse(row.writtenAt)) ? row.writtenAt : "";
    notes.push({ writtenAt, excerpt, pendingFormation: row.pendingFormation === true });
    if (notes.length >= RECENT_NOTES_MAX) break;
  }
  if (notes.length === 0) return null;
  return { intent: RECENT_NOTES_INTENT, explicit: r.explicit === true, notes };
}

/**
 * 実行中の形成を上限付きで待つための純粋ヘルパー（noteCapture.ts が使う）。
 * 上限を超えたら未完了でも返る（応答を止めない）。失敗は握りつぶす。
 */
export async function waitForPromisesWithTimeout(
  promises: readonly Promise<unknown>[],
  timeoutMs: number
): Promise<void> {
  if (promises.length === 0 || timeoutMs <= 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled(promises),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } catch {
    // 待機の失敗で会話送信を止めない
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
