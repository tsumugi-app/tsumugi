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
import { isValidEventTimeSource, isValidEventTimeValue, resolveEventTimeSource } from "./eventTimeResolver";
import { validStatedAt } from "./markdown";

interface TurnLike { role?: string; content?: unknown; timestamp?: unknown }

/** normalizeTextは改行を空白化するため、文境界として改行を保持した正規化を使う。 */
function normalizePreservingLines(text: string): string {
  return text.split(/\r\n|\r|\n/).map((line) => normalizeText(line)).join("\n");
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
    if (basisJstDate) {
      const resolved = resolveEventTimeSource(basisJstDate, eventTimeSource);
      return { ...withoutLlmTime, eventTime: resolved.value, eventTimePrecision: resolved.precision };
    }
    return withoutLlmTime; // 根拠を検証できない → Event Timeを推測せず付けない（LLMの値も残さない）
  }
  return keepOnlyExplicitAbsoluteEventTime(rest, evidenceTurns);
}

/**
 * none・未指定・不正なsourceの経路。LLMが転記してよいのは、**発言自体に年が明示された絶対日付**だけ（「2026年10月5日」「2026年8月」「2024年」）。
 * eventTimeの年が、検証済みevidenceのuser発言の中に「YYYY年」（または YYYY/ YYYY- YYYY.）として実在しなければ、LLMが
 * Message Timeなしに補った年（「10月5日」「去年」「今年」「来年」の具体化）とみなして、eventTime/eventTimePrecisionを除去する。
 * 基準日（Capture日・最後の発言の日付・conversation.startedAt）はどこにも使わない。
 */
function keepOnlyExplicitAbsoluteEventTime(memory: Record<string, unknown>, evidenceTurns: readonly TurnLike[]): Record<string, unknown> {
  const { eventTime, eventTimePrecision, ...withoutTime } = memory;
  if (eventTime === undefined && eventTimePrecision === undefined) return memory;
  const year = typeof eventTime === "string" ? /^(\d{4})(?:-|$)/.exec(eventTime)?.[1] : undefined;
  if (year === undefined) return memory; // 形式不正はclient側の既存検証（isValidEventTimeValue）が落とす。ここでは従来どおり通す
  const marker = new RegExp(`(?<!\\d)${year}\\s*[年/.\\-]`);
  const grounded = evidenceTurns.some((turn) => turn.role === "user" && typeof turn.content === "string" && marker.test(normalizeText(turn.content)));
  if (grounded) return memory;
  // 年が明示されていない月日・月（「12月30日」「1月に」）は、発言自体に月（日）が
  // 実在し、LLMの月（日）と一致する場合だけ、発言日の年から決定的に補う
  // （2026-12-24：約束が日付レコードにならない問題への対応）。年は発言日に
  // 最も近い年を選ぶ（12月に述べた1月は翌年、1月に述べた12月は前年）。
  const resolved =
    resolveYearlessEventTime(eventTime, eventTimePrecision, evidenceTurns) ??
    resolveDayOnlyEventTime(eventTime, eventTimePrecision, evidenceTurns);
  return resolved ? { ...withoutTime, eventTime: resolved, eventTimePrecision } : withoutTime;
}

/**
 * 日だけの表現（「28日が仕事納め」）の決定的解決（2026-12-26）。
 * LLMのeventTimeの日が発言中の「◯日」と一致する場合だけ、発言日に最も近い
 * 年月を補う（LLMの年月は使わない）。fail-closed条件：
 * - 同じ文に年月修飾（去年・来月・12月など）がある場合は月を推測しない
 * - 同じ文に競合する別の日付表現がある場合は付けない
 * - 根拠発言のJST日が複数日に割れる場合は付けない
 * - 最も近い候補が同距離で割れる、または半月（15日）より離れている場合は付けない
 */
function resolveDayOnlyEventTime(
  eventTime: unknown,
  precision: unknown,
  evidenceTurns: readonly TurnLike[]
): string | null {
  if (precision !== "day") return null;
  if (!isValidEventTimeValue(eventTime, precision)) return null;
  const day = Number(eventTime.split("-")[2]);
  const qualifier = /(?:一昨年|去年|昨年|今年|来年|再来年|翌年|前年|同年|先々月|先月|今月|来月|再来月|翌月|前月|\d{4}\s*(?:年|[/.\-])|\d{1,2}\s*\/\s*\d{1,2})/;
  const basisDates = new Set<string>();
  const explicitMonths = new Set<number>();
  let found = false;
  for (const turn of evidenceTurns) {
    if (turn.role !== "user" || typeof turn.content !== "string") continue;
    const content = normalizePreservingLines(turn.content);
    for (const match of content.matchAll(/(?<!\d)(\d{1,2})\s*日(?!\s*(?:間|後|前))/g)) {
      if (Number(match[1]) !== day) continue;
      const before = content.slice(0, match.index);
      const sentenceStart = Math.max(
        before.lastIndexOf("。"),
        before.lastIndexOf("！"),
        before.lastIndexOf("？"),
        before.lastIndexOf("!"),
        before.lastIndexOf("?"),
        before.lastIndexOf("\n")
      ) + 1;
      const after = content.slice(match.index + match[0].length);
      const sentenceEndOffset = after.search(/[。！？!?\n]/);
      const sentence = content.slice(
        sentenceStart,
        sentenceEndOffset === -1 ? content.length : match.index + match[0].length + sentenceEndOffset
      );
      if (qualifier.test(sentence)) return null;
      // 同じ文に別の日の表現が競合する場合は、どちらが中心か決めない
      const competingDays = new Set(
        [...sentence.matchAll(/(?<!\d)(\d{1,2})\s*日(?!\s*(?:間|後|前))/g)].map((m) => Number(m[1]))
      );
      if (competingDays.size > 1) return null;
      // 「12月の28日」のように月が明示されている場合は、その月を使う
      for (const monthMatch of sentence.matchAll(/(?<!\d)(\d{1,2})\s*月/g)) {
        explicitMonths.add(Number(monthMatch[1]));
      }
      if (explicitMonths.size > 1) return null;
      found = true;
      const instant = validStatedAt(turn.timestamp);
      const basis = instant === undefined ? null : jstDateOf(instant);
      if (basis === null) return null;
      basisDates.add(basis);
    }
  }
  if (!found || basisDates.size !== 1) return null;
  const basis = [...basisDates][0];
  const basisYear = Number(basis.slice(0, 4));
  const basisMonth = Number(basis.slice(5, 7));
  const basisTime = Date.UTC(basisYear, basisMonth - 1, Number(basis.slice(8, 10)));
  let best: { value: string; distance: number } | null = null;
  let tied = false;
  const explicitMonth = explicitMonths.size === 1 ? [...explicitMonths][0] : null;
  const candidates: { year: number; month: number }[] =
    explicitMonth !== null
      ? [basisYear - 1, basisYear, basisYear + 1].map((year) => ({ year, month: explicitMonth }))
      : [-1, 0, 1].map((monthOffset) => {
          const candidate = new Date(Date.UTC(basisYear, basisMonth - 1 + monthOffset, 1));
          return { year: candidate.getUTCFullYear(), month: candidate.getUTCMonth() + 1 };
        });
  for (const { year, month } of candidates) {
    const value = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    if (!isValidEventTimeValue(value, precision)) continue;
    const distance = Math.abs(Date.UTC(year, month - 1, day) - basisTime);
    if (best === null || distance < best.distance) {
      best = { value, distance };
      tied = false;
    } else if (distance === best.distance) {
      tied = true;
    }
  }
  if (best === null || tied) return null;
  if (explicitMonth === null && best.distance > 15 * 24 * 60 * 60 * 1000) return null;
  return best.value;
}

/**
 * 本文に明示的な日付表現があるか（日付入りメモが候補0件で着地した場合の
 * 再試行判定に使う）。固定語・年月日・月日・日だけ表現を対象にする。
 */
export function hasExplicitDateExpression(text: string): boolean {
  const content = normalizeText(text);
  return (
    /(?:今日|昨日|一昨日|明日|明後日|今月|来月)/.test(content) ||
    /(?<!\d)\d{4}\s*(?:年|[/.\-])/.test(content) ||
    /(?<!\d)\d{1,2}\s*月(?:\s*\d{1,2}\s*日)?/.test(content) ||
    /(?<!\d)\d{1,2}\s*日(?!\s*(?:間|後|前))/.test(content)
  );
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
    const content = normalizePreservingLines(turn.content);
    let matched = false;
    for (const match of content.matchAll(pattern)) {
      const before = content.slice(0, match.index);
      const sentenceStart = Math.max(
        before.lastIndexOf("。"),
        before.lastIndexOf("！"),
        before.lastIndexOf("？"),
        before.lastIndexOf("!"),
        before.lastIndexOf("?"),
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
