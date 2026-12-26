/**
 * Temporal Phase 2A-1：Capture時のEvent Time確定（純粋関数）。時間表現の基準は**その表現をユーザーが発言したMessage Time**だけ。
 *
 * - 固定語（今日・昨日・一昨日・明日・明後日）：`eventTimeQuote`を、**検証済みevidenceのuser turnだけ**に照合し、一致したturnの
 *   timestampのJST暦日を基準に、サーバーが日付を計算する。LLMが返した日付は使わない。
 * - Memory.statedAt（複数evidenceの最新）は基準に使わない：quoteが属する発言とは限らないため。
 * - fail-closed：quoteが無い・どのevidence turnにも一致しない・一致したturnのtimestampが（1件でも）無効・一致したturnが
 *   異なるJST日に割れる、のいずれかなら、固定語の経路ではeventTime/eventTimePrecisionを**必ず除去**する（LLMの値へfallbackしない）。
 * - Capture実行時刻・最後の発言の日付・conversation.startedAtのような、会話全体で共通の「今日」は、時間解釈の基準に一切使わない。
 */
import { normalizeText } from "./profile";
import { jstDateOf } from "./dateModel";
import { isValidEventTimeSource, isValidEventTimeValue, resolveEventTimeSource, type EventTimeSource } from "./eventTimeResolver";
import { validStatedAt } from "./markdown";

interface TurnLike { role?: string; content?: unknown; timestamp?: unknown }

// ---------------------------------------------------------------------------
// 相対日付語の照合（2026-12-25 形成検証強化）
//
// LLMが選んだeventTimeSourceは、quote内にそのsourceに対応する語が実在する場合
// だけ確定させる。「今日の家族行事」というquoteにsource=tomorrowが付いても、
// 決定的計算で+1日を確定させない。競合する相対日付語がquote内に混在する場合、
// 対応語が否定されている場合、対応語が引用（「」『』）の中にある場合は、
// どの日を指すか決定的に見分けられないためeventTimeを付けない（Memory本文と
// evidence発言は残る。eventTime/eventTimePrecisionだけ付けない）。
// ---------------------------------------------------------------------------

type RelativeSource = Exclude<EventTimeSource, "none">;

/** sourceごとの対応語。長い語から照合する（一昨日の中の昨日を二重に数えない）。 */
const RELATIVE_WORDS: readonly { source: RelativeSource; word: string }[] = [
  { source: "day-before-yesterday", word: "一昨日" },
  { source: "day-before-yesterday", word: "おととい" },
  { source: "day-after-tomorrow", word: "明後日" },
  { source: "day-after-tomorrow", word: "あさって" },
  { source: "today", word: "今日" },
  { source: "today", word: "きょう" },
  { source: "today", word: "本日" },
  { source: "yesterday", word: "昨日" },
  { source: "yesterday", word: "きのう" },
  { source: "yesterday", word: "昨夜" },
  { source: "yesterday", word: "昨晩" },
  { source: "tomorrow", word: "明日" },
  { source: "tomorrow", word: "あした" },
  { source: "tomorrow", word: "あす" },
  { source: "this-month", word: "今月" },
  { source: "next-month", word: "来月" },
];

/**
 * 人名の一部である続き方。「明日香さん」「今日子さん」「あすかさん」「きょうこさん」
 * のような人名を日付語と誤認しないための限定。逆に「明日行く」「今日疲れた」
 * 「明日だよ」「来月引っ越す」のような動詞・コピュラ直結は日常の正常形なので、
 * 続き方を助詞等に限定せず、人名の続き方だけを除外する（「明日タクさんに会う」
 * 「明日田中さんに会う」は明日として数える）。
 */
const NAME_CONTINUATION: Partial<Record<string, RegExp>> = {
  "明日": /^[香菜子](?:さん|くん|ちゃん|様|氏|は|が|も|と|に|へ|の|、|。|$)/,
  "今日": /^子(?:さん|くん|ちゃん|様|氏|は|が|も|と|に|へ|の|、|。|$)/,
  "あす": /^か(?:さん|くん|ちゃん|様|氏|は|が|も|と|に|へ|の|、|。|$)/,
  // 「きょうこさん」（人名）と「きょうだい」（兄弟）は今日ではない
  "きょう": /^(?:こ(?:さん|くん|ちゃん|様|氏|は|が|も|と|に|へ|の|、|。|$)|だい)/,
};

/** 対応語の直後が否定（「明日じゃない」「明日ではなく」等）か。 */
const RELATIVE_WORD_NEGATION = /^(?:は|が)?(?:じゃ|では)(?:ない|なく|なかった|ありません)/;

interface RelativeWordOccurrence {
  source: RelativeSource;
  /** 正規化済みquote内の開始位置 */
  index: number;
  negated: boolean;
}

/** 正規化済みテキスト中の相対日付語の出現をすべて拾う（重なる出現は長い語を優先）。 */
function scanRelativeWords(normalized: string): RelativeWordOccurrence[] {
  const occurrences: RelativeWordOccurrence[] = [];
  let i = 0;
  while (i < normalized.length) {
    const hit = RELATIVE_WORDS.find(({ word }) => normalized.startsWith(word, i));
    if (!hit) {
      i += 1;
      continue;
    }
    const after = normalized.slice(i + hit.word.length);
    // 「再来月」は来月ではない。「明日香」等の人名の一部も日付語として数えない。
    const precededBySai = hit.word === "来月" && normalized[i - 1] === "再";
    const nameContinuation = NAME_CONTINUATION[hit.word]?.test(after) ?? false;
    if (!precededBySai && !nameContinuation) {
      occurrences.push({ source: hit.source, index: i, negated: RELATIVE_WORD_NEGATION.test(after) });
    }
    i += hit.word.length;
  }
  return occurrences;
}

/** 位置posが「」『』の引用の中にあるか（対応の取れない閉じ括弧は無視する）。 */
function isInsideQuotation(normalized: string, pos: number): boolean {
  let depth = 0;
  for (let i = 0; i < pos && i < normalized.length; i += 1) {
    const ch = normalized[i];
    if (ch === "「" || ch === "『") depth += 1;
    else if ((ch === "」" || ch === "』") && depth > 0) depth -= 1;
  }
  return depth > 0;
}

/**
 * quoteがsourceの根拠として使えるか。
 * - quote内に対応語が実在し、競合する相対日付語が混在しないこと
 * - 対応語が否定されていないこと
 * - evidence発言の中で、対応語が引用の中にないこと（他者の発言の引用では、
 *   その「明日」が本人の発言日基準とは限らない）。quoteの出現が複数ある場合、
 *   1つでも引用内なら、どの出現が根拠か決められないため使わない。
 */
function relativeQuoteGroundsSource(
  evidenceTurns: readonly TurnLike[],
  rawQuote: unknown,
  source: RelativeSource
): boolean {
  const quote = typeof rawQuote === "string" ? rawQuote.trim() : "";
  if (!quote) return false;
  const nq = normalizeText(quote);
  const occurrences = scanRelativeWords(nq);
  if (occurrences.length === 0) return false;
  // 対応語の肯定の出現が要る（「明日じゃない」だけでは確定しない）。
  if (!occurrences.some((o) => o.source === source && !o.negated)) return false;
  // 競合する相対日付語の肯定の混在は決められない。ただし否定された競合語は
  // 訂正の形（「今日じゃない、明日行く」）として競合に数えない。
  if (occurrences.some((o) => o.source !== source && !o.negated)) return false;

  let foundInTurn = false;
  for (const turn of evidenceTurns) {
    if (turn.role !== "user" || typeof turn.content !== "string") continue;
    const content = normalizeText(turn.content);
    let from = 0;
    for (;;) {
      const at = content.indexOf(nq, from);
      if (at < 0) break;
      foundInTurn = true;
      for (const o of occurrences) {
        if (o.source === source && !o.negated && isInsideQuotation(content, at + o.index)) return false;
      }
      from = at + 1;
    }
  }
  return foundInTurn;
}

/**
 * `evidenceTurns`は検証済みevidenceに対応するuser turnだけ。基準のJST暦日を返す（決められなければnull）。
 * 同じquoteが同じJST日の複数turnに一致する場合は、基準暦日が同じなので解決できる。異なるJST日なら決めない（latest/earliestを選ばない）。
 */
export function resolveEventTimeQuoteBasisJstDate(evidenceTurns: readonly TurnLike[], rawQuote: unknown): string | null {
  const quote = typeof rawQuote === "string" ? rawQuote.trim() : "";
  if (!quote) return null;
  const nq = normalizeText(quote);
  if (!nq) return null;

  const matched = evidenceTurns.filter((turn) => turn.role === "user" && typeof turn.content === "string" && normalizeText(turn.content).includes(nq));
  if (matched.length === 0) return null; // evidence以外・AI発言にしか無い、または存在しない

  const jstDates = new Set<string>();
  for (const turn of matched) {
    const instant = validStatedAt(turn.timestamp); // Phase 1Aと同じ「valid UTC ISO」の条件
    const day = instant === undefined ? null : jstDateOf(instant);
    if (day === null) return null; // 一致したturnのtimestampが1件でも無効なら、その日が違った可能性を排除できない
    jstDates.add(day);
  }
  return jstDates.size === 1 ? [...jstDates][0] : null;
}

/**
 * eventTimeSource / eventTimeQuote / eventTime を確定し、一時的なLLM判定情報（source・quote）を取り除く。
 * 固定語が選ばれた場合：解決できればサーバーが計算した日付、できなければeventTime/eventTimePrecisionを**除去**する
 * （LLMが偽の値を返していても残らない）。none・未指定・不正なsourceの場合は、従来どおり、LLMが会話に明示された内容から
 * 転記した値（あれば）だけをそのまま通す。
 */
export function finalizeEventTimeForMemory(memory: Record<string, unknown>, evidenceTurns: readonly TurnLike[]): Record<string, unknown> {
  const { eventTimeSource, eventTimeQuote, ...rest } = memory;
  if (isValidEventTimeSource(eventTimeSource) && eventTimeSource !== "none") {
    const { eventTime: _llmEventTime, eventTimePrecision: _llmPrecision, ...withoutLlmTime } = rest;
    void _llmEventTime; void _llmPrecision;
    const basisJstDate = resolveEventTimeQuoteBasisJstDate(evidenceTurns, eventTimeQuote);
    // quote内に対応語が実在し、競合・否定・引用で決められなくなる形でない場合だけ確定する。
    if (basisJstDate && relativeQuoteGroundsSource(evidenceTurns, eventTimeQuote, eventTimeSource)) {
      const resolved = resolveEventTimeSource(basisJstDate, eventTimeSource);
      return { ...withoutLlmTime, eventTime: resolved.value, eventTimePrecision: resolved.precision };
    }
    return withoutLlmTime; // 根拠を検証できない → Event Timeを推測せず付けない（LLMの値も残さない）
  }
  return keepOnlyExplicitAbsoluteEventTime(rest, evidenceTurns);
}

/**
 * evidence発言中の絶対日付の出現（年月日・年月・年の各精度）を拾う。
 * 否定された出現（「2026年12月30日じゃない」）と引用の中の出現は数えない。
 * 戻り値は精度ごとの値の集合（"2026-12-30" / "2026-12" / "2026"）。
 */
function scanAbsoluteDates(evidenceTurns: readonly TurnLike[]): { day: Set<string>; month: Set<string>; year: Set<string> } {
  const found = { day: new Set<string>(), month: new Set<string>(), year: new Set<string>() };
  const pattern = /(?<!\d)(\d{4})\s*(?:年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日|年\s*(\d{1,2})\s*月|年|[/.\-]\s*(\d{1,2})\s*[/.\-]\s*(\d{1,2})(?!\d)|[/.\-]\s*(\d{1,2})(?!\d))/g;
  for (const turn of evidenceTurns) {
    if (turn.role !== "user" || typeof turn.content !== "string") continue;
    const content = normalizeText(turn.content);
    for (const match of content.matchAll(pattern)) {
      const after = content.slice(match.index + match[0].length);
      if (RELATIVE_WORD_NEGATION.test(after)) continue;
      if (isInsideQuotation(content, match.index)) continue;
      const [, y, m1, d1, m2, m3, d3, m4] = match;
      const month = m1 ?? m2 ?? m3 ?? m4;
      const day = d1 ?? d3;
      found.year.add(y);
      if (month !== undefined) {
        const mm = month.padStart(2, "0");
        found.month.add(`${y}-${mm}`);
        if (day !== undefined) found.day.add(`${y}-${mm}-${day.padStart(2, "0")}`);
      }
    }
  }
  return found;
}

/**
 * none・未指定・不正なsourceの経路。LLMが転記してよいのは、**発言自体に明示された絶対日付**だけ（「2026年10月5日」「2026年8月」「2024年」）。
 * 照合は精度の範囲まで行う：day精度は年月日が同一の出現として実在すること、month精度は年月、year精度は年。
 * 年だけ実在して月日が発言に無い値は、LLMが補った月日とみなして確定させない。
 * 同じ精度の異なる絶対日付が複数あっても、LLMの値がその1つと正確に一致すれば確定させる
 * （絶対日付にはquoteによる絞り込み手段が無く、一意性を要求すると「12月30日に会って
 * 1月5日に旅行」のような正常な複数日時の発言で全て脱落するため。どの日付がこのMemoryの
 * 出来事かという意味の割り当てはLLMの要約判断に委ね、ここでは実在と精度一致だけを検証する）。
 * 基準日（Capture日・最後の発言の日付・conversation.startedAt）はどこにも使わない。
 */
function keepOnlyExplicitAbsoluteEventTime(memory: Record<string, unknown>, evidenceTurns: readonly TurnLike[]): Record<string, unknown> {
  const { eventTime, eventTimePrecision, ...withoutTime } = memory;
  if (eventTime === undefined && eventTimePrecision === undefined) return memory;
  const year = typeof eventTime === "string" ? /^(\d{4})(?:-|$)/.exec(eventTime)?.[1] : undefined;
  if (year === undefined) return memory; // 形式不正はclient側の既存検証（isValidEventTimeValue）が落とす。ここでは従来どおり通す
  const precision = eventTimePrecision === "day" || eventTimePrecision === "month" || eventTimePrecision === "year"
    ? eventTimePrecision
    : null;
  if (precision !== null && typeof eventTime === "string" && isValidEventTimeValue(eventTime, precision)) {
    const found = scanAbsoluteDates(evidenceTurns)[precision];
    if (found.has(eventTime)) return memory;
    if (found.size > 0) {
      // 絶対日付はあるが、LLMの値と一致しない。
      // 年なし月日として読み直す余地（下のresolveYearlessEventTime）は残すが、
      // 同じ文に年の修飾があればそちらでも確定しない。
      const resolved = resolveYearlessEventTime(eventTime, eventTimePrecision, evidenceTurns);
      return resolved ? { ...withoutTime, eventTime: resolved, eventTimePrecision } : withoutTime;
    }
  }
  // 年が明示されていない月日・月（「12月30日」「1月に」）は、発言自体に月（日）が
  // 実在し、LLMの月（日）と一致する場合だけ、発言日の年から決定的に補う
  // （2026-12-24：約束が日付レコードにならない問題への対応）。年は発言日に
  // 最も近い年を選ぶ（12月に述べた1月は翌年、1月に述べた12月は前年）。
  const resolved = resolveYearlessEventTime(eventTime, eventTimePrecision, evidenceTurns);
  return resolved ? { ...withoutTime, eventTime: resolved, eventTimePrecision } : withoutTime;
}

function resolveYearlessEventTime(
  eventTime: unknown,
  precision: unknown,
  evidenceTurns: readonly TurnLike[]
): string | null {
  if (precision !== "day" && precision !== "month") return null;
  if (!isValidEventTimeValue(eventTime, precision)) return null;
  const [, monthPart, dayPart] = eventTime.split("-");
  const month = Number(monthPart);
  const day = precision === "day" ? Number(dayPart) : null;
  const pattern =
    day !== null
      ? new RegExp(`(?<!\\d)${month}\\s*月\\s*${day}\\s*日|(?<!\\d)${month}\\s*/\\s*${day}(?!\\d)`, "g")
      : new RegExp(`(?<!\\d)${month}\\s*月(?!\\s*\\d\\s*日)`, "g");
  // 「去年の12月30日」「来年は12月30日に会う」のように、同じ文の中で年の
  // 修飾が付いた表現は年なし表現ではない。修飾が月日の直前でなくても、
  // 発言日から年を推測せず、具体化しない（fail-closed）。
  const yearQualifier = /(?:一昨年|去年|昨年|今年|来年|再来年|翌年|前年|同年|\d{4}\s*(?:年|[/.\-]))/;
  const basisDates = new Set<string>();
  for (const turn of evidenceTurns) {
    if (turn.role !== "user" || typeof turn.content !== "string") continue;
    const content = normalizeText(turn.content);
    let matched = false;
    for (const match of content.matchAll(pattern)) {
      // 否定された月日（「12月30日じゃない」）と引用の中の月日は根拠にしない。
      if (RELATIVE_WORD_NEGATION.test(content.slice(match.index + match[0].length))) continue;
      if (isInsideQuotation(content, match.index)) continue;
      const before = content.slice(0, match.index);
      const sentenceStart = Math.max(
        before.lastIndexOf("。"),
        before.lastIndexOf("！"),
        before.lastIndexOf("？"),
        before.lastIndexOf("\n")
      ) + 1;
      if (yearQualifier.test(before.slice(sentenceStart))) return null;
      matched = true;
    }
    if (!matched) continue;
    const instant = validStatedAt(turn.timestamp);
    const basis = instant === undefined ? null : jstDateOf(instant);
    if (basis === null) return null;
    basisDates.add(basis);
  }
  if (basisDates.size !== 1) return null;
  const basis = [...basisDates][0];
  const basisYear = Number(basis.slice(0, 4));
  const basisTime = Date.UTC(basisYear, Number(basis.slice(5, 7)) - 1, Number(basis.slice(8, 10)));
  // 最も近い年は月差ではなく日付全体の距離で選ぶ（7月31日に述べた1月1日は翌年）。
  let best: { value: string; distance: number } | null = null;
  for (const year of [basisYear - 1, basisYear, basisYear + 1]) {
    const value = day !== null ? `${year}-${monthPart}-${dayPart}` : `${year}-${monthPart}`;
    if (!isValidEventTimeValue(value, precision)) continue;
    const candidateTime = Date.UTC(year, month - 1, day ?? 1);
    const distance = Math.abs(candidateTime - basisTime);
    if (best === null || distance < best.distance) best = { value, distance };
  }
  return best?.value ?? null;
}
