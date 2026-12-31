/**
 * 直近ノート配信（2026-12-20 オーナー指示）：「書き留める」で書いた直後に「話す」で
 * 触れても、形成（Capture）は非同期で完了を待たず、形成前ノート本文を渡す経路が
 * 無かったため、内容が会話材料に入らなかった（実例：次男が早く起きすぎる件を
 * 書き留めた直後の「0歳児の次男に困っている」「さっき書き留めるで言ったけど」）。
 *
 * ここでは、発火ターンだけ「直近の書き留め」として本文抜粋を渡す：
 * - 明示言及：「さっき書き留め／メモに書いた」型の決定的検出（24時間以内のノート）。
 *   「って書いた／書いたよ」等の弱い言及は、直近2時間以内のノートがある時だけ
 *   明示扱いにする（手紙等への言及での誤発火を抑える。2026-12-20改善）。
 * - 直近性＋話題一致：更新から2時間以内のノートと、発言・直近ターンの内容語が重なる
 * 条件：「記憶する」オンのノートのみ（オフは明示的意思として絶対に渡さない）、
 * 削除マーカー・削除overlay除外、overlay破損時はfail-closedで渡さない。
 * 形成済みMemoryが既に配送されているノートは重複回避で外す（形成前・未形成中心）。
 * ただし明示言及ターンでは重複回避を外す：本人が明示参照した場面では、要約が
 * 一部配送されていても本文抜粋を正とする（実例：「さっき書いたことは？」で
 * 抜粋が外れて本文が渡らなかった。2026-12-20改善）。明示経路の選定は
 * 話題一致するノートを優先し、残り枠を新しい順で埋める。
 * 通常ターンはnullで、プロンプトは従来とバイト同一。保存形式変更・新規AI呼び出しは無い。
 *
 * 意思制御：呼び出し側が本文全文での遮断判定（excludeNote）を渡し、最終検査
 * （willDelivery.finalCheckRecentNotes）でも抜粋・見出しを落とす。抜粋を切る前に
 * 全文で判定するのは、切った後では上限を超える遮断言明が完全一致をすり抜けるため
 * （広域想起の代表要約と同じ作法）。
 */
import { isNoteCaptured, isNoteDeletionMarker, isNoteMemorizeEnabled, isNoteSource, noteContentHash, noteExcerpt, readNoteCaptureState } from "./noteSource";
import type { NoteOverlayState } from "./noteInvalidation";
import { isGeneralProposalRequest } from "./proposalScene";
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
  /書き留め|書き留めた|書きとめ|メモに書|メモで書|メモした|ノートに書|さっき書いた|先ほど書いた|書いたけど|書いたこと|書いておいた|さっきのメモ|先ほどのメモ|メモの内容/;
/**
 * 弱い言及：「最近よく思うって書いた」「書いたよ」等。書き留めへの言及とは限らない
 * （手紙・メール等でも使う）ため、直近ノートが実在する時だけ明示扱いにする。
 */
const WEAK_NOTE_MENTION = /って書いた|書いたよ|書いたんだけど|書いたやつ|書いたんだ|書いてたけど/;
/** 否定・中止（「書き留めたことは見ないで」等は配信しない）。 */
const NEGATED = /見ないで|読まないで|やめて|触れないで|思い出したくない/;

const normalizeText = (s: string) => (s ?? "").normalize("NFKC").replace(/\s+/g, " ").trim();

/**
 * 明示言及の判定。弱い言及は options.hasRecentNote（直近2時間以内の配信可能な
 * ノートがある）が真の時だけ明示扱いにする。呼び出し側がノート実在を確認できない
 * 場面（形成待ちの判定等）では強い言及だけが真になる。
 */
export function detectExplicitNoteMention(
  text: string,
  options?: { hasRecentNote?: boolean }
): boolean {
  const t = normalizeText(text);
  if (!t || NEGATED.test(t)) return false;
  if (EXPLICIT_NOTE_MENTION.test(t)) return true;
  return options?.hasRecentNote === true && WEAK_NOTE_MENTION.test(t);
}

/** 強い言及か（24時間窓）。弱い言及だけの場合は直近2時間窓で扱う。 */
function hasStrongNoteMention(text: string): boolean {
  return EXPLICIT_NOTE_MENTION.test(normalizeText(text));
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
  /** 既に配送されているMemory id集合。形成済みで配送済みのノートは重複回避で外す（明示言及ターンを除く）。 */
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
  const normalized = normalizeText(text);
  // 「さっき書き留めた話は読まないで」型の明示拒否は、明示経路だけでなく
  // 話題一致経路でも渡さない（否定で明示判定が落ちて暗黙経路に回る迂回を塞ぐ）。
  // 弱い言及（「書いたやつは読まないで」）も同じ扱い。
  if ((EXPLICIT_NOTE_MENTION.test(normalized) || WEAK_NOTE_MENTION.test(normalized)) && NEGATED.test(normalized)) return null;
  const limit = Math.min(RECENT_NOTES_MAX, Math.max(1, Math.floor(options.limit ?? RECENT_NOTES_MAX)));
  const userTexts = [text, ...(options.recentUserTexts ?? []).slice(-2)];
  // まず配信可能なノート（記憶するオン・削除/世代交代overlay除外・意思遮断除外）を集める。
  // 弱い言及を明示扱いにするかは、直近ノートの実在で決めるため先に確定させる。
  const eligible: Array<{ source: Source; updatedMs: number; ageMs: number }> = [];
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
    if (options.excludeNote?.(source)) continue;
    eligible.push({ source, updatedMs, ageMs });
  }
  const hasRecentNote = eligible.some(({ ageMs }) => ageMs <= RECENT_NOTE_TOPIC_WINDOW_MS);
  const explicit = detectExplicitNoteMention(text, { hasRecentNote });
  // 提案相談（「今週何しようかな」）では、直近24時間の書き留めも候補材料にする。
  // 形成済みの古いメモはMemory側の提案材料に入る。記憶するオフ・削除・意思遮断は
  // 上のeligible判定で既に外れている。
  const proposal = !explicit && isGeneralProposalRequest(text);
  // 強い言及は24時間窓、弱い言及だけの場合は直近2時間窓（言及の根拠になった
  // ノートの範囲に限定し、古い無関係ノートまで明示経路で渡さない）。
  const explicitWindowMs = hasStrongNoteMention(text)
    ? RECENT_NOTE_EXPLICIT_WINDOW_MS
    : RECENT_NOTE_TOPIC_WINDOW_MS;
  const candidates: Array<{
    source: Source;
    updatedMs: number;
    pendingFormation: boolean;
    topicMatch: boolean;
    currentTopicMatch: boolean;
  }> = [];
  for (const { source, updatedMs, ageMs } of eligible) {
    const topicMatch = noteTopicMatches(source.content, userTexts);
    // 現在発言自体との一致は、直近ターンの話題一致と分けて扱う
    // （話題を変えて新しいノートを書いた直後の明示言及で、古い会話話題に
    // 一致する旧ノートが最新ノートを押し出さないため）。
    const currentTopicMatch = noteTopicMatches(source.content, [text]);
    if (explicit) {
      if (ageMs > explicitWindowMs) continue;
    } else if (proposal) {
      if (ageMs > RECENT_NOTE_EXPLICIT_WINDOW_MS) continue;
    } else {
      if (ageMs > RECENT_NOTE_TOPIC_WINDOW_MS) continue;
      if (!topicMatch) continue;
    }
    const state = readNoteCaptureState(source);
    const captured = isNoteCaptured(source);
    // 形成済みで、そのMemoryが既に配送されているノートは二重に渡さない。
    // 形成済みでも配送されていない（Retrievalで落ちた）場合は本文抜粋で補う。
    // ただし明示言及ターンでは重複回避を外す：本人が明示参照した場面では、
    // 要約の一部が配送されていても本文抜粋を正とする（二重配送の害より、
    // 「さっき書いたことは？」に本文が渡らない害が大きい）。
    if (
      !explicit &&
      captured &&
      options.deliveredMemoryIds &&
      state!.currentMemoryIds.length > 0 &&
      state!.currentMemoryIds.some((id) => options.deliveredMemoryIds!.has(id))
    ) {
      continue;
    }
    candidates.push({ source, updatedMs, pendingFormation: !captured, topicMatch, currentTopicMatch });
  }
  if (candidates.length === 0) return null;
  // 明示経路の選定順：現在発言と話題一致するノート → 最新ノート →
  // 直近ターンと話題一致するノート → 残りを新しい順。
  // 現在発言に話題が無い明示言及（「さっき書いたことは？」）では、
  // 古い会話話題に一致する旧ノートが、書いたばかりの最新ノートを
  // 押し出さないよう最新ノートの枠を保証する。
  // 話題一致経路は全候補が一致済みなので従来どおり新しい順。
  if (explicit || proposal) {
    const newestMs = Math.max(...candidates.map((c) => c.updatedMs));
    const tier = (c: (typeof candidates)[number]) =>
      c.currentTopicMatch ? 0 : c.updatedMs === newestMs ? 1 : c.topicMatch ? 2 : 3;
    candidates.sort((a, b) => tier(a) - tier(b) || b.updatedMs - a.updatedMs);
  } else {
    candidates.sort((a, b) => b.updatedMs - a.updatedMs);
  }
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
