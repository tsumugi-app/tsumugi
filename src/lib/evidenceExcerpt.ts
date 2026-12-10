import { CORRECTION_FORM, REASON_FORM } from "./personStance";

/**
 * 根拠保存 第2段階ステップA（意味の核の引用）＋ステップC（数え方の統一）、
 * オーナー承認 2026-12-10。設計：`tsumugi-evidence-storage-later-steps-plan-v2.md` §2・§4。
 *
 * 目的：保存される逐語 quote を「発言の先頭200字」から「記録の意味の核を含む区間
 * （原文の連続部分文字列）」に変える。切り出しと検証はすべて決定的処理であり、
 * モデルの役割は「文の範囲のヒント」を任意で出すことだけに限る。ヒントが悪くても、
 * フォールバックの窓選択が現行（先頭窓）より意味保存で悪化しないことを設計条件とする。
 *
 * 意味の核の決定的な目印は「保護形」：否定形・訂正形・理由形の語彙判定だけを使う
 * （形式の判定であり、意味の解釈はしない）。否定・理由については、対象を含む文を
 * 文単位で丸ごと残すことで「対象が切り落とされて意味が変わる」ことを防ぐ。
 * 引用は常に原文の連続部分文字列であり、離れた文をつなげて逐語とすることはない。
 */

/**
 * 逐語複製の窓上限（コードポイント単位）。capture.ts の根拠 quote と correction.ts の
 * 訂正 quote で共有し、二度と乖離させないための単一定義。
 * これは「複製の量」の暫定的な上限であり、理解に必要な情報の上限ではない
 * （選択そのものの情報は選択レコードが別に保持する）。
 */
export const VERBATIM_COPY_MAX_CHARS = 200;

/** コードポイント単位の文字数（サロゲートペアは1文字として数える）。UTF-16 の位置情報とは混同しない。 */
export const codePointLength = (text: string): number => Array.from(text).length;

/** 先頭から最大 `max` コードポイント。サロゲートペアの途中で切ることはない。 */
export function takeCodePoints(text: string, max: number): string {
  if (max <= 0) return "";
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max).join("");
}

/** 現行の「先頭窓」。数え方だけを UTF-16 からコードポイントに統一したもの（ステップC）。 */
export const headWindowText = (text: string, maxChars: number = VERBATIM_COPY_MAX_CHARS): string =>
  takeCodePoints(text, maxChars);

/** 原文における文の区間（UTF-16 オフセット、end は排他）。 */
export interface SentenceSpan {
  start: number;
  end: number;
}

const SENTENCE_DELIMITERS = new Set(["。", "！", "？", "!", "?", "\n"]);
const TRAILING_PUNCTUATION = new Set(["。", "！", "？", "!", "?"]);

/**
 * 原文（raw）に対する文スパン。区切り規則は `recordRelevance.ts` の `sentences()` と揃える
 * （。！？!? と改行で区切り、末尾の句読点は文に含め、前後の空白は詰める）が、
 * `sentences()` の返却文字列（NFKC 正規化＋trim 済み）は原文の部分文字列とは限らないため、
 * 切り出しはこちらで原文のオフセットとして計算する。
 */
export function sentenceSpansOf(text: string): SentenceSpan[] {
  const spans: SentenceSpan[] = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    while (i < n && SENTENCE_DELIMITERS.has(text[i])) i += 1;
    if (i >= n) break;
    let j = i;
    while (j < n && !SENTENCE_DELIMITERS.has(text[j])) j += 1;
    while (j < n && TRAILING_PUNCTUATION.has(text[j])) j += 1;
    let start = i;
    let end = j;
    while (start < end && /\s/.test(text[start])) start += 1;
    while (end > start && /\s/.test(text[end - 1])) end -= 1;
    if (end > start) spans.push({ start, end });
    i = j;
  }
  return spans;
}

/**
 * 否定の目印（内容を打ち消す形）。CORRECTION_FORM が持つ「じゃなくて／ではなく」に加え、
 * 「わけじゃない／ではない／のではない」のように、対象への否定が文の核になる形を持つ。
 */
const NEGATION_FORM = /じゃない|ではない|じゃなく|ではなく|わけじゃな|わけではな|のではない/;

/** 保護形（否定形・訂正形・理由形）を含む文か。決定的な語彙判定のみ（意味の解釈はしない）。 */
export const isProtectiveSentence = (sentence: string): boolean =>
  CORRECTION_FORM.test(sentence) || REASON_FORM.test(sentence) || NEGATION_FORM.test(sentence);

const normalizeForBigrams = (text: string): string => text.normalize("NFKC").replace(/\s+/g, "");

/** 文字 bigram の集合（NFKC 正規化・空白除去のうえで作る。フォールバック窓の比較専用）。 */
export function charBigrams(text: string): Set<string> {
  const normalized = normalizeForBigrams(text);
  const set = new Set<string>();
  for (let i = 0; i + 1 < normalized.length; i += 1) set.add(normalized.slice(i, i + 2));
  return set;
}

/** `text` の bigram のうち `contentBigrams` と重なるものの数（重複は数えない）。 */
export function bigramOverlap(text: string, contentBigrams: ReadonlySet<string>): number {
  let count = 0;
  for (const bigram of charBigrams(text)) if (contentBigrams.has(bigram)) count += 1;
  return count;
}

interface MaterialisedRange {
  from: number;
  to: number;
  start: number;
  end: number;
  text: string;
}

const spanText = (text: string, span: SentenceSpan): string => text.slice(span.start, span.end);
const rangeLength = (text: string, spans: readonly SentenceSpan[], from: number, to: number): number =>
  codePointLength(text.slice(spans[from].start, spans[to].end));

/**
 * 文の範囲 [from, to] を窓として素材化する。範囲が上限を超える場合は、
 * (a) 保護形を含む文を優先して残し、(b) 範囲の両端の文から落とす。
 * (c) 1文自体が上限を超える場合だけ、その文を上限で切る。
 * 返る文字列は常に原文の連続部分文字列である。
 */
function materialiseRange(
  text: string,
  spans: readonly SentenceSpan[],
  from: number,
  to: number,
  maxChars: number,
): MaterialisedRange {
  let lo = from;
  let hi = to;
  while (hi > lo && rangeLength(text, spans, lo, hi) > maxChars) {
    const firstProtective = isProtectiveSentence(spanText(text, spans[lo]));
    const lastProtective = isProtectiveSentence(spanText(text, spans[hi]));
    if (lastProtective && !firstProtective) lo += 1;
    else if (firstProtective && !lastProtective) hi -= 1;
    else if (codePointLength(spanText(text, spans[lo])) > codePointLength(spanText(text, spans[hi]))) lo += 1;
    else hi -= 1;
  }
  const start = spans[lo].start;
  let end = spans[hi].end;
  let excerpt = text.slice(start, end);
  if (codePointLength(excerpt) > maxChars) {
    excerpt = takeCodePoints(excerpt, maxChars);
    end = start + excerpt.length;
  }
  return { from: lo, to: hi, start, end, text: excerpt };
}

/** 中心の文から、前後の文を上限まで広げた範囲（決定的：後ろ→前の順に試す）。 */
function expandAround(text: string, spans: readonly SentenceSpan[], center: number, maxChars: number): { from: number; to: number } {
  let lo = center;
  let hi = center;
  for (;;) {
    if (hi + 1 < spans.length && rangeLength(text, spans, lo, hi + 1) <= maxChars) {
      hi += 1;
      continue;
    }
    if (lo - 1 >= 0 && rangeLength(text, spans, lo - 1, hi) <= maxChars) {
      lo -= 1;
      continue;
    }
    break;
  }
  return { from: lo, to: hi };
}

export interface ExcerptChoice {
  start: number;
  end: number;
  text: string;
  sentenceFrom: number;
  sentenceTo: number;
}

/**
 * 1つの発言から保存 quote（エクサープト）を決定的に選ぶ。
 *
 * - ヒント（文の範囲）が妥当なら、その範囲を素材化する。
 * - ヒントが無い／壊れている場合はフォールバック：候補窓（先頭窓／content との bigram
 *   重なりが最大の文を中心とする窓／最初の保護形の文を中心とする窓）を素材化し、
 *   「保護形の文の数 → bigram 重なりの大きさ」の順で最も良いものを選ぶ。同点なら先頭窓。
 *   先頭窓自身も候補に含まれるため、保護形の保持数では現行より悪化しない。
 * - 文として分割できない発言（区切りだけ等）は先頭窓にする。
 */
export function pickExcerpt(
  text: string,
  opts: { hint?: { from: number; to: number }; content?: string; maxChars?: number } = {},
): ExcerptChoice | undefined {
  const maxChars = opts.maxChars ?? VERBATIM_COPY_MAX_CHARS;
  if (!text) return undefined;
  const spans = sentenceSpansOf(text);
  // 発言全体が上限に収まる場合は、従来どおり全文をそのまま保存する（空白も含め正確に保つ。
  // 文単位の切り出しで端の空白を落とさない）。
  if (codePointLength(text) <= maxChars) {
    return { start: 0, end: text.length, text, sentenceFrom: 0, sentenceTo: spans.length - 1 };
  }
  if (spans.length === 0) {
    const head = headWindowText(text, maxChars);
    return { start: 0, end: head.length, text: head, sentenceFrom: 0, sentenceTo: -1 };
  }
  const hint =
    opts.hint &&
    Number.isSafeInteger(opts.hint.from) &&
    Number.isSafeInteger(opts.hint.to) &&
    opts.hint.from >= 0 &&
    opts.hint.from <= opts.hint.to &&
    opts.hint.to < spans.length
      ? opts.hint
      : undefined;
  if (hint) {
    const w = materialiseRange(text, spans, hint.from, hint.to, maxChars);
    return { start: w.start, end: w.end, text: w.text, sentenceFrom: w.from, sentenceTo: w.to };
  }

  const contentBigrams = opts.content ? charBigrams(opts.content) : new Set<string>();
  const candidates: MaterialisedRange[] = [];
  // 現行の先頭窓そのもの（上限コードポイントでの切り捨て）を必ず候補に含める。文単位の窓は、
  // 上限が文の途中にかかる場合に現行の先頭窓が残す保護形を落とし得るため、実際の先頭窓を
  // 比較の土台にし、同点では先頭窓を優先する（フォールバックが現行より悪化しない保証）。
  const actualHead = headWindowText(text, maxChars);
  let actualHeadTo = 0;
  for (let i = 0; i < spans.length; i += 1) if (spans[i].start < actualHead.length) actualHeadTo = i;
  candidates.push({ from: 0, to: actualHeadTo, start: 0, end: actualHead.length, text: actualHead });
  // 先頭窓（文単位）：文単位で上限まで（最初の文自体が超える場合は素材化側で切る）。
  let headTo = 0;
  while (headTo + 1 < spans.length && rangeLength(text, spans, 0, headTo + 1) <= maxChars) headTo += 1;
  candidates.push(materialiseRange(text, spans, 0, headTo, maxChars));
  if (opts.content) {
    let best = 0;
    let bestOverlap = -1;
    for (let i = 0; i < spans.length; i += 1) {
      const overlap = bigramOverlap(spanText(text, spans[i]), contentBigrams);
      if (overlap > bestOverlap) {
        bestOverlap = overlap;
        best = i;
      }
    }
    const around = expandAround(text, spans, best, maxChars);
    candidates.push(materialiseRange(text, spans, around.from, around.to, maxChars));
  }
  const firstProtective = spans.findIndex((span) => isProtectiveSentence(spanText(text, span)));
  if (firstProtective >= 0) {
    const around = expandAround(text, spans, firstProtective, maxChars);
    candidates.push(materialiseRange(text, spans, around.from, around.to, maxChars));
  }
  const score = (w: MaterialisedRange): { protective: number; overlap: number } => {
    // スコアは素材化後の文字列そのもので数える。1文が上限を超えて切り捨てられた場合に、
    // 切り落とされた先にある保護形まで「保持した」と数えると、先頭窓が実際に残す否定より
    // 悪い候補を選んでしまうため、原文の文ではなく保存される文字列で数える。
    let protective = 0;
    for (const span of sentenceSpansOf(w.text)) if (isProtectiveSentence(w.text.slice(span.start, span.end))) protective += 1;
    return { protective, overlap: opts.content ? bigramOverlap(w.text, contentBigrams) : 0 };
  };
  let chosen = candidates[0];
  let chosenScore = score(chosen);
  for (const candidate of candidates.slice(1)) {
    const s = score(candidate);
    if (s.protective > chosenScore.protective || (s.protective === chosenScore.protective && s.overlap > chosenScore.overlap)) {
      chosen = candidate;
      chosenScore = s;
    }
  }
  return { start: chosen.start, end: chosen.end, text: chosen.text, sentenceFrom: chosen.from, sentenceTo: chosen.to };
}

/** モデル出力の文範囲ヒントのうち、`index` の発言に対する最初の妥当な形のもの（文の数での検証は pickExcerpt 側）。 */
export function hintForIndex(raw: unknown, index: number): { from: number; to: number } | undefined {
  if (!Array.isArray(raw)) return undefined;
  for (const item of raw) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const m = item as Record<string, unknown>;
    if (m.index !== index) continue;
    if (typeof m.from === "number" && typeof m.to === "number") return { from: m.from, to: m.to };
  }
  return undefined;
}

/** サーバが検証済み index ごとに返すエクサープト（出典発言内の区間と、その文字列そのもの）。 */
export interface EvidenceExcerpt {
  index: number;
  start: number;
  end: number;
  text: string;
}

/**
 * サーバ側：検証済み index ごとにエクサープトを決定的に切り出す。
 * ヒントが壊れていても候補（index）自体は破棄しない——文範囲は位置の助言であり、
 * 出所の保証はここの切り出しと、クライアント側の slice 照合が担う。
 */
export function computeEvidenceExcerpts(
  userMessages: readonly string[],
  indexes: readonly number[],
  rawRanges: unknown,
  content: string | undefined,
): EvidenceExcerpt[] {
  const out: EvidenceExcerpt[] = [];
  for (const index of indexes) {
    const text = userMessages[index];
    if (typeof text !== "string" || !text) continue;
    const choice = pickExcerpt(text, { hint: hintForIndex(rawRanges, index), content });
    if (!choice) continue;
    out.push({ index, start: choice.start, end: choice.end, text: choice.text });
  }
  return out;
}

const MAX_VALIDATED_EXCERPTS = 512;

/**
 * クライアント側：サーバが返したエクサープトを、手元の原文と slice で照合して再検証する。
 * 照合できない項目は、その項目だけを捨てる（fail-soft：その発言の quote は先頭窓になる。
 * 候補や Capture 自体は落とさない）。採用条件はすべて決定的：
 * index が範囲内／start・end が整数で原文の範囲内／原文の slice が text と完全一致／
 * text が窓上限（コードポイント）以内。
 */
export function validateServerEvidenceExcerpts(raw: unknown, userMessages: readonly string[]): Map<number, EvidenceExcerpt> {
  const out = new Map<number, EvidenceExcerpt>();
  if (!Array.isArray(raw)) return out;
  for (const item of raw) {
    if (out.size >= MAX_VALIDATED_EXCERPTS) break;
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const m = item as Record<string, unknown>;
    const { index, start, end, text } = m;
    if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0 || index >= userMessages.length) continue;
    if (typeof start !== "number" || !Number.isSafeInteger(start) || start < 0) continue;
    if (typeof end !== "number" || !Number.isSafeInteger(end) || end <= start) continue;
    if (typeof text !== "string" || text.length === 0) continue;
    const source = userMessages[index];
    if (typeof source !== "string" || end > source.length) continue;
    if (source.slice(start, end) !== text) continue;
    if (codePointLength(text) > VERBATIM_COPY_MAX_CHARS) continue;
    if (!out.has(index)) out.set(index, { index, start, end, text });
  }
  return out;
}
