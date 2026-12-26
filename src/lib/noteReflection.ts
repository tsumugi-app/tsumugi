/**
 * 「保存って打ったら反映されないと」（2026-12-26 オーナー受け入れ条件）への
 * 純粋ロジック。LLM 形成（noteCapture.ts）は非同期で、保存直後にアプリが
 * 殺されれば着地しない。そこで：
 *
 * 1. 決定的な予定反映：日付表現が一意に決まるメモ行は、保存済み本文から
 *    その場で予定項目を導出する（新しい保存形式は作らない派生表示）。
 *    LLM 形成が着地すれば Memory 由来項目と重複排除して置き換わる。
 *    曖昧な表現（競合する日付・範囲・過去修飾など）は fail-closed で出さない。
 * 2. 次回起動での拾い直し対象の選定：未捕捉／日付あり・eventTime 無しで
 *    着地したメモだけを、直近・件数上限・失敗クールダウン付きで選ぶ
 *    （一括再抽出・費用暴走をしない。「記憶する」オフは対象外）。
 * 3. メモ詳細の診断状態（反映中／失敗理由／日付なしで保存済み等）。
 *
 * 日付の基準はメモの最終更新時刻（本文が確定した時刻）の JST 暦日。
 * 開き直した日を基準にしないため、後日見ても日付がずれない。
 */
import { hasExplicitDateExpression } from "./captureEventTime";
import { jstDateOf } from "./dateModel";
import { isValidEventTimeValue } from "./eventTimeResolver";
import {
  isNoteCaptured,
  isNoteDeletionMarker,
  isNoteMemorizeEnabled,
  isNoteSource,
  normalizeNoteContent,
  noteContentEditedAt,
  noteContentHash,
  readNoteCaptureState,
} from "./noteSource";
import type { ScheduleItem } from "./schedule";
import type { MemoryObject, Source } from "./types";

export interface NoteScheduleItem extends ScheduleItem {
  noteId: string;
  /** 由来のメモ行（will 遮断判定と重複排除に使う） */
  line: string;
}

const LINE_MAX = 80;
const SUMMARY_MAX = 120;

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function dayValue(year: number, month: number, day: number): string | null {
  const value = `${year}-${pad2(month)}-${pad2(day)}`;
  return isValidEventTimeValue(value, "day") ? value : null;
}

function monthValue(year: number, month: number): string | null {
  const value = `${year}-${pad2(month)}`;
  return isValidEventTimeValue(value, "month") ? value : null;
}

function addDays(dateString: string, days: number): string {
  const [y, m, d] = dateString.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d + days));
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
}

/** 年なし月日：基準日に最も近い年（12月に述べた1月は翌年）。同距離は決めない。 */
function nearestYearDay(basis: string, month: number, day: number): string | null {
  const basisYear = Number(basis.slice(0, 4));
  const basisTime = Date.UTC(basisYear, Number(basis.slice(5, 7)) - 1, Number(basis.slice(8, 10)));
  let best: { value: string; distance: number } | null = null;
  let tied = false;
  for (const year of [basisYear - 1, basisYear, basisYear + 1]) {
    const value = dayValue(year, month, day);
    if (!value) continue;
    const distance = Math.abs(Date.UTC(year, month - 1, day) - basisTime);
    if (best === null || distance < best.distance) {
      best = { value, distance };
      tied = false;
    } else if (distance === best.distance) tied = true;
  }
  return best === null || tied ? null : best.value;
}

function nearestYearMonth(basis: string, month: number): string | null {
  const basisYear = Number(basis.slice(0, 4));
  const basisTime = Date.UTC(basisYear, Number(basis.slice(5, 7)) - 1, 1);
  let best: { value: string; distance: number } | null = null;
  let tied = false;
  for (const year of [basisYear - 1, basisYear, basisYear + 1]) {
    const value = monthValue(year, month);
    if (!value) continue;
    const distance = Math.abs(Date.UTC(year, month - 1, 1) - basisTime);
    if (best === null || distance < best.distance) {
      best = { value, distance };
      tied = false;
    } else if (distance === best.distance) tied = true;
  }
  return best === null || tied ? null : best.value;
}

/** 日だけ表現：基準日に最も近い年月。半月より離れる・同距離は決めない（captureEventTime と同じ規則）。 */
function nearestMonthDay(basis: string, day: number): string | null {
  const [basisYear, basisMonth, basisDay] = basis.split("-").map(Number);
  const basisTime = Date.UTC(basisYear, basisMonth - 1, basisDay);
  let best: { value: string; distance: number } | null = null;
  let tied = false;
  for (const offset of [-1, 0, 1]) {
    const candidate = new Date(Date.UTC(basisYear, basisMonth - 1 + offset, 1));
    const value = dayValue(candidate.getUTCFullYear(), candidate.getUTCMonth() + 1, day);
    if (!value) continue;
    const distance = Math.abs(Date.UTC(candidate.getUTCFullYear(), candidate.getUTCMonth(), day) - basisTime);
    if (best === null || distance < best.distance) {
      best = { value, distance };
      tied = false;
    } else if (distance === best.distance) tied = true;
  }
  if (best === null || tied || best.distance > 15 * 24 * 60 * 60 * 1000) return null;
  return best.value;
}

interface ParsedLineDate {
  date: string;
  precision: "day" | "month";
  /** 日付表現そのもの（要約から取り除く） */
  expression: string;
}

/**
 * 1行の日付を一意に決める。決められない行は null（fail-closed）。
 * - 競合：同じ行に別の日付表現が並ぶ／範囲（〜から〜まで）／過去修飾
 *   （去年・先月など。予定として未来へ寄せない）
 * - 対応：一意な絶対日付・年月日・月日・日だけ・今日/明日/明後日・
 *   今年/来年＋月日・今月/来月（＋日）・月だけ
 */
export function parseUnambiguousNoteLineDate(rawLine: string, basisJstDate: string): ParsedLineDate | null {
  const line = rawLine.normalize("NFKC").replace(/\s+/g, " ").trim();
  if (!line || Array.from(line).length > LINE_MAX) return null;
  if (/(?:一昨年|去年|昨年|先々月|先月|昨日|一昨日)/.test(line)) return null;
  // 範囲表現は開始日を予定日と決めない
  if (/(?:\d{1,2}\s*日|今日|明日|明後日)\s*から/.test(line) && /(?:まで|〜|~)/.test(line)) return null;

  const basisYear = Number(basisJstDate.slice(0, 4));
  const basisMonth = Number(basisJstDate.slice(5, 7));
  const found: ParsedLineDate[] = [];
  const consumed: Array<[number, number]> = [];
  const push = (date: string | null, precision: "day" | "month", match: RegExpMatchArray): boolean => {
    if (date === null || match.index === undefined) return false;
    found.push({ date, precision, expression: match[0] });
    consumed.push([match.index, match.index + match[0].length]);
    return true;
  };
  const overlaps = (match: RegExpMatchArray) =>
    match.index !== undefined && consumed.some(([s, e]) => match.index! < e && s < match.index! + match[0].length);

  // 絶対日付 YYYY年M月D日 / YYYY/M/D / YYYY-M-D
  for (const m of line.matchAll(/(?<!\d)(\d{4})\s*(?:年|[/.\-])\s*(\d{1,2})\s*(?:月|[/.\-])\s*(\d{1,2})\s*日?/g)) {
    if (!push(dayValue(Number(m[1]), Number(m[2]), Number(m[3])), "day", m)) return null;
  }
  // 今年/来年 M月D日
  for (const m of line.matchAll(/(今年|来年|再来年)\s*(?:の)?\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/g)) {
    if (overlaps(m)) continue;
    const year = basisYear + (m[1] === "今年" ? 0 : m[1] === "来年" ? 1 : 2);
    if (!push(dayValue(year, Number(m[2]), Number(m[3])), "day", m)) return null;
  }
  // 今月/来月 D日
  for (const m of line.matchAll(/(今月|来月|再来月)\s*(?:の)?\s*(\d{1,2})\s*日/g)) {
    if (overlaps(m)) continue;
    const total = basisYear * 12 + (basisMonth - 1) + (m[1] === "今月" ? 0 : m[1] === "来月" ? 1 : 2);
    if (!push(dayValue(Math.floor(total / 12), (total % 12) + 1, Number(m[2])), "day", m)) return null;
  }
  // M月のD日（年なし）
  for (const m of line.matchAll(/(?<!\d)(\d{1,2})\s*月\s*の\s*(\d{1,2})\s*日/g)) {
    if (overlaps(m)) continue;
    const month = Number(m[1]);
    if (month < 1 || month > 12) return null;
    if (!push(nearestYearDay(basisJstDate, month, Number(m[2])), "day", m)) return null;
  }
  // M月D日 / M/D（年なし）
  for (const m of line.matchAll(/(?<!\d)(\d{1,2})\s*月\s*(\d{1,2})\s*日|(?<!\d)(\d{1,2})\s*\/\s*(\d{1,2})(?!\d)/g)) {
    if (overlaps(m)) continue;
    const month = Number(m[1] ?? m[3]);
    const day = Number(m[2] ?? m[4]);
    if (month < 1 || month > 12) return null;
    if (!push(nearestYearDay(basisJstDate, month, day), "day", m)) return null;
  }
  // 固定語
  for (const m of line.matchAll(/(今日|明日|明後日)/g)) {
    if (overlaps(m)) continue;
    push(addDays(basisJstDate, m[1] === "今日" ? 0 : m[1] === "明日" ? 1 : 2), "day", m);
  }
  // 日だけ（月日・固定語が無い行だけ。期間「3日間」「3日後」は除く）
  if (found.length === 0) {
    for (const m of line.matchAll(/(?<!\d)(\d{1,2})\s*日(?!\s*(?:間|後|前))/g)) {
      if (Number(m[1]) < 1 || Number(m[1]) > 31) return null;
      push(nearestMonthDay(basisJstDate, Number(m[1])), "day", m);
    }
  }
  // 年修飾＋月（月精度）：2028年1月 / 来年12月
  if (found.length === 0) {
    for (const m of line.matchAll(/(?<!\d)(\d{4})\s*年\s*(\d{1,2})\s*月(?!\s*\d{1,2}\s*日)/g)) {
      const month = Number(m[2]);
      if (month < 1 || month > 12) return null;
      push(monthValue(Number(m[1]), month), "month", m);
    }
    for (const m of line.matchAll(/(今年|来年|再来年)\s*(?:の)?\s*(\d{1,2})\s*月(?!\s*\d{1,2}\s*日)/g)) {
      if (overlaps(m)) continue;
      const month = Number(m[2]);
      if (month < 1 || month > 12) return null;
      push(monthValue(basisYear + (m[1] === "今年" ? 0 : m[1] === "来年" ? 1 : 2), month), "month", m);
    }
  }
  // 月だけ（日精度が無い行だけ）：M月 / 今月 / 来月
  if (found.length === 0) {
    for (const m of line.matchAll(/(今月|来月|再来月)/g)) {
      const total = basisYear * 12 + (basisMonth - 1) + (m[1] === "今月" ? 0 : m[1] === "来月" ? 1 : 2);
      push(monthValue(Math.floor(total / 12), (total % 12) + 1), "month", m);
    }
    for (const m of line.matchAll(/(?<!\d)(\d{1,2})\s*月(?!\s*\d{1,2}\s*日)/g)) {
      if (overlaps(m)) continue;
      const month = Number(m[1]);
      if (month < 1 || month > 12) return null;
      push(nearestYearMonth(basisJstDate, month), "month", m);
    }
  }

  if (found.length === 0) return null;
  // 消費されていない別の日・月表現が残る行は競合として決めない
  // （例：「12月28日か29日」）。期間「3日間」「3日後」は除く。
  for (const m of line.matchAll(/(?<!\d)\d{1,2}\s*日(?!\s*(?:間|後|前))|(?<!\d)\d{1,2}\s*月/g)) {
    if (!overlaps(m)) return null;
  }
  const distinct = new Set(found.map((f) => `${f.precision}:${f.date}`));
  if (distinct.size !== 1) return null; // 競合する日付は決めない
  return found[0];
}

/** 日付表現を取り除いた要約（「12月28日は仕事納め」→「仕事納め」）。 */
export function noteLineSummary(line: string, expression: string): string {
  const normalized = line.normalize("NFKC").replace(/\s+/g, " ").trim();
  let summary = normalized.replace(expression, " ").replace(/\s+/g, " ").trim();
  summary = summary.replace(/^[はがにへとをの、。・:：\-—\s]+/, "").replace(/[、。・\s]+$/, "").trim();
  if (!summary) summary = normalized;
  const chars = Array.from(summary);
  return chars.length > SUMMARY_MAX ? `${chars.slice(0, SUMMARY_MAX).join("")}…` : summary;
}

/**
 * 保存済みメモから決定的に導出する予定項目。「記憶する」オフ・削除マーカー・
 * メモでない Source からは作らない（will／削除 overlay の遮断は呼び出し側）。
 * 過去日付の除外は表示側（extractUpcomingSchedule と同じ規則）で行うため、
 * ここでは todayJst 以降だけを返す。
 */
export function deriveNoteScheduleItems(source: Source, todayJst: string): NoteScheduleItem[] {
  if (!isNoteSource(source) || isNoteDeletionMarker(source) || !isNoteMemorizeEnabled(source)) return [];
  const basis = jstDateOf(noteContentEditedAt(source)) ?? jstDateOf(source.createdAt);
  if (!basis) return [];
  const items: NoteScheduleItem[] = [];
  const seen = new Set<string>();
  for (const rawLine of normalizeNoteContent(source.content).split("\n")) {
    const parsed = parseUnambiguousNoteLineDate(rawLine, basis);
    if (!parsed) continue;
    if (parsed.precision === "day" ? parsed.date < todayJst : parsed.date < todayJst.slice(0, 7)) continue;
    const summary = noteLineSummary(rawLine, parsed.expression);
    const key = `${parsed.date}:${summary}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({
      memoryId: `note:${source.id}:${parsed.date}:${summary}`,
      originId: source.id,
      noteId: source.id,
      date: parsed.date,
      precision: parsed.precision,
      summary,
      line: rawLine.normalize("NFKC").replace(/\s+/g, " ").trim(),
    });
  }
  return items;
}

/**
 * 記録単位の意思遮断（targetRecordIds 等で Memory が遮断された場合）を
 * メモ由来の決定的導出で迂回しないための照合。遮断された Memory と同じ
 * 由来メモ・同じ日付（精度込み）の導出項目は出さない。遮断 Memory に
 * 日付が無い場合は対応を特定できないため、そのメモ由来の項目を全て止める
 * （fail-closed）。由来メモ自体が遮断対象IDの場合も止める。
 */
export function filterWillBlockedNoteScheduleItems(
  items: readonly NoteScheduleItem[],
  memories: readonly MemoryObject[],
  blockedMemoryIds: ReadonlySet<string>,
  blockedRecordIds: ReadonlySet<string> = new Set()
): NoteScheduleItem[] {
  if (blockedMemoryIds.size === 0 && blockedRecordIds.size === 0) return [...items];
  const blocked = memories.filter((m) => blockedMemoryIds.has(m.id));
  return items.filter((item) => {
    if (blockedRecordIds.has(item.noteId)) return false;
    return !blocked.some((memory) => {
      const originId = memory.sourceId ?? memory.metadata?.sourceDetail?.sourceId;
      if (originId !== item.noteId) return false;
      if (!memory.eventTime || (memory.eventTimePrecision !== "day" && memory.eventTimePrecision !== "month")) return true;
      return memory.eventTime === item.date && memory.eventTimePrecision === item.precision;
    });
  });
}

function normalizeForDedupe(text: string): string {
  return text.normalize("NFKC").replace(/[\s、。・:：\-—]/g, "").trim();
}

/**
 * Memory 由来項目とメモ由来項目の統合。同じ日付で要約が包含関係にある
 * メモ由来項目は、LLM 形成が着地したものとして落とす（二重表示防止）。
 * 日付なしで着地したメモは Memory 項目が無いため、メモ由来が残る。
 */
export function mergeScheduleItems(
  memoryItems: readonly ScheduleItem[],
  noteItems: readonly NoteScheduleItem[],
  limit: number
): ScheduleItem[] {
  const keptNotes = noteItems.filter((note) => {
    const noteSummary = normalizeForDedupe(note.summary);
    return !memoryItems.some((memory) => {
      if (memory.precision !== note.precision) return false;
      const memorySummary = normalizeForDedupe(memory.summary);
      // 要約が一致する Memory 項目は extractUpcomingSchedule の最新言明選択を
      // 通ったもの。日付が違う場合は訂正後の日付なので、旧日付の導出項目は落とす。
      if (
        memorySummary === noteSummary ||
        (noteSummary.length >= 2 && memorySummary.includes(noteSummary)) ||
        (memorySummary.length >= 2 && noteSummary.includes(memorySummary))
      ) return true;
      if (memory.date !== note.date) return false;
      // 言い換え形成でも二重表示しない：同じ由来・同じ日付の項目が双方1件だけなら同一予定とみなす。
      // 複数ある場合は取り違えを避け、要約が合うものだけを落とす。
      if (!note.originId || memory.originId !== note.originId) return false;
      const sameOriginNotes = noteItems.filter((n) => n.originId === note.originId && n.date === note.date && n.precision === note.precision);
      const sameOriginMemories = memoryItems.filter((m) => m.originId === note.originId && m.date === note.date && m.precision === note.precision);
      return sameOriginNotes.length === 1 && sameOriginMemories.length === 1;
    });
  });
  const sortKey = (item: ScheduleItem) => (item.precision === "day" ? item.date : `${item.date}-32`);
  return [...memoryItems, ...keptNotes]
    .sort((a, b) => sortKey(a).localeCompare(sortKey(b)) || a.summary.localeCompare(b.summary))
    .slice(0, limit);
}

/**
 * 予定項目を「予定から外す」ための端末ローカルな非表示キー。
 * メモ・Memory 本体は消さず、予定一覧の派生表示だけから外す。
 * キーは日付＋要約で、メモ由来項目が形成後に Memory 由来項目へ
 * 置き換わっても再表示しないよう、包含関係でも照合する。
 */
export const SCHEDULE_DISMISSED_STORAGE_KEY = "tsumugi:scheduleDismissed:v1";

export function scheduleDismissalKey(item: Pick<ScheduleItem, "date" | "precision" | "summary" | "originId">): string {
  return `${item.precision}:${item.date}:${item.originId ?? ""}:${normalizeForDedupe(item.summary)}`;
}

export function parseScheduleDismissedKeys(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.filter((v): v is string => typeof v === "string" && /^(day|month):/.test(v)))].slice(-200);
  } catch {
    return [];
  }
}

export function filterDismissedScheduleItems<T extends ScheduleItem>(items: readonly T[], dismissedKeys: readonly string[]): T[] {
  if (dismissedKeys.length === 0) return [...items];
  const dismissed = dismissedKeys.map((key) => {
    const [precision, date, ...rest] = key.split(":");
    // 新形式 precision:date:originId:summary / 旧形式 precision:date:summary
    return rest.length >= 2
      ? { precision, date, originId: rest[0], summary: rest.slice(1).join(":") }
      : { precision, date, originId: "", summary: rest.join(":") };
  });
  return items.filter((item) => {
    const summary = normalizeForDedupe(item.summary);
    return !dismissed.some((d) => {
      if (d.precision !== item.precision || d.date !== item.date) return false;
      if (
        d.summary === summary ||
        (d.summary.length >= 2 && summary.includes(d.summary)) ||
        (summary.length >= 2 && d.summary.includes(summary))
      ) return true;
      // 由来ID照合（言い換え形成後も再表示しない）は、同じ由来・日付の項目が
      // 1件だけ、または全件が外されている場合に限る。複数予定のうち1件だけ
      // 外したときに他まで消さないため。
      if (d.originId === "" || d.originId !== item.originId) return false;
      const sameOriginItems = items.filter((i) => i.originId === item.originId && i.date === item.date && i.precision === item.precision);
      const sameOriginDismissed = dismissed.filter((x) => x.originId === item.originId && x.date === item.date && x.precision === item.precision);
      return sameOriginItems.length === 1 || sameOriginDismissed.length >= sameOriginItems.length;
    });
  });
}

/**
 * Capture 結果への決定的 eventTime 補完の対象判定。候補が1件だけ、または
 * 日付行と要約が重なる候補が1件だけの場合に、その候補へ付ける日付を返す。
 * 既に eventTime を持つ候補があれば補完しない（LLM の確定を上書きしない）。
 */
export function deterministicEventTimeComplement(
  source: Source,
  memories: readonly MemoryObject[]
): { memoryId: string; eventTime: string; eventTimePrecision: "day" | "month" } | null {
  if (memories.length === 0) return null;
  if (memories.some((m) => m.eventTime && (m.eventTimePrecision === "day" || m.eventTimePrecision === "month"))) return null;
  const basis = jstDateOf(noteContentEditedAt(source)) ?? jstDateOf(source.createdAt);
  if (!basis) return null;
  const parsedLines: Array<{ parsed: ParsedLineDate; summary: string }> = [];
  for (const rawLine of normalizeNoteContent(source.content).split("\n")) {
    const parsed = parseUnambiguousNoteLineDate(rawLine, basis);
    if (parsed) parsedLines.push({ parsed, summary: noteLineSummary(rawLine, parsed.expression) });
  }
  const distinct = new Set(parsedLines.map((p) => `${p.parsed.precision}:${p.parsed.date}`));
  if (distinct.size !== 1) return null;
  const { parsed, summary } = parsedLines[0];
  let target: MemoryObject | null = null;
  const nonEmptyLines = normalizeNoteContent(source.content).split("\n").filter((l) => l.trim() !== "");
  if (memories.length === 1 && nonEmptyLines.length === 1) {
    // 1行メモの唯一の候補はその行の記憶とみなせる。複数行では重なりを要求する。
    target = memories[0];
  } else {
    const noteSummary = normalizeForDedupe(summary);
    const overlapping = memories.filter((m) => {
      const memorySummary = normalizeForDedupe(m.summary ?? "");
      return (
        memorySummary.length >= 2 &&
        noteSummary.length >= 2 &&
        (memorySummary.includes(noteSummary) || noteSummary.includes(memorySummary))
      );
    });
    if (overlapping.length !== 1) return null;
    target = overlapping[0];
  }
  // 前提（profileClaims）を持つ Memory は約束レコードではないため付けない
  if (target.profileClaims && target.profileClaims.length > 0) return null;
  return { memoryId: target.id, eventTime: parsed.date, eventTimePrecision: parsed.precision };
}

/** 現行世代の Memory に day/month 精度の eventTime があるか。 */
export function noteCurrentMemoriesHaveEventTime(
  source: Source,
  memoriesById: ReadonlyMap<string, MemoryObject>
): boolean {
  const state = readNoteCaptureState(source);
  if (!state) return false;
  return state.currentMemoryIds.some((id) => {
    const memory = memoriesById.get(id);
    return !!memory?.eventTime && (memory.eventTimePrecision === "day" || memory.eventTimePrecision === "month");
  });
}

export type NoteCaptureAttemptResult = "failed" | "all-dropped" | "no-key" | "rate-limited" | "no-event-time";

export interface NoteCaptureAttemptLike {
  hash: string;
  attempts: number;
  lastAttemptAt: string;
  lastResult: NoteCaptureAttemptResult;
}

/** 自動拾い直しの上限と範囲（費用暴走防止）。手動再試行には掛からない。 */
export const NOTE_RESUME_MAX_PER_SWEEP = 3;
export const NOTE_RESUME_RECENT_DAYS = 14;
export const NOTE_RESUME_FAILURE_COOLDOWN_MS = 60 * 60 * 1000;

export interface NoteResumeCandidate {
  sourceId: string;
  reason: "uncaptured" | "date-without-event-time";
}

/**
 * 次回起動・復帰時に拾い直すメモの選定（純粋関数）。
 * - 対象：直近 NOTE_RESUME_RECENT_DAYS 日に更新された、「記憶する」オンの
 *   未捕捉メモと、日付表現があるのに eventTime 付き Memory が無い捕捉済みメモ
 * - 同じ本文で失敗記録がありクールダウン内なら自動では再試行しない
 *   （記録が無い＝保存直後に殺された等は即対象）
 * - 日付入りを先に、新しい順に、最大 NOTE_RESUME_MAX_PER_SWEEP 件
 * 削除 overlay の除外は呼び出し側（deletedIds）。
 */
export function selectNoteResumeCandidates(
  sources: readonly Source[],
  attempts: Readonly<Record<string, NoteCaptureAttemptLike>>,
  memoriesById: ReadonlyMap<string, MemoryObject>,
  options: { now: Date; deletedIds?: ReadonlySet<string> }
): NoteResumeCandidate[] {
  const cutoff = options.now.getTime() - NOTE_RESUME_RECENT_DAYS * 24 * 60 * 60 * 1000;
  const candidates: Array<NoteResumeCandidate & { updatedAt: string; dateBearing: boolean }> = [];
  for (const source of sources) {
    if (!isNoteSource(source) || isNoteDeletionMarker(source) || !isNoteMemorizeEnabled(source)) continue;
    if (options.deletedIds?.has(source.id)) continue;
    if (normalizeNoteContent(source.content).trim() === "") continue;
    const updatedMs = Date.parse(source.updatedAt);
    if (!Number.isFinite(updatedMs) || updatedMs < cutoff) continue;
    const dateBearing = hasExplicitDateExpression(source.content);
    let reason: NoteResumeCandidate["reason"] | null = null;
    if (!isNoteCaptured(source)) reason = "uncaptured";
    else if (dateBearing && !noteCurrentMemoriesHaveEventTime(source, memoriesById)) reason = "date-without-event-time";
    if (!reason) continue;
    const attempt = attempts[source.id];
    if (attempt && attempt.hash === noteContentHash(source.content)) {
      const lastMs = Date.parse(attempt.lastAttemptAt);
      if (Number.isFinite(lastMs) && options.now.getTime() - lastMs < NOTE_RESUME_FAILURE_COOLDOWN_MS) continue;
    }
    candidates.push({ sourceId: source.id, reason, updatedAt: source.updatedAt, dateBearing });
  }
  candidates.sort(
    (a, b) =>
      Number(b.dateBearing) - Number(a.dateBearing) ||
      Number(b.reason === "uncaptured") - Number(a.reason === "uncaptured") ||
      b.updatedAt.localeCompare(a.updatedAt)
  );
  return candidates
    .slice(0, NOTE_RESUME_MAX_PER_SWEEP)
    .map(({ sourceId, reason }) => ({ sourceId, reason }));
}

export type NoteCaptureDiagnostic =
  | { kind: "memorize-off" }
  | { kind: "reflecting" }
  | { kind: "empty" }
  | { kind: "failed"; reason: NoteCaptureAttemptResult }
  | { kind: "saved-without-date" }
  | { kind: "pending" }
  | { kind: "captured" };

/**
 * メモ詳細に出す形成状態。画面から区別できなかった3つの止まり方
 * （未発火／API失敗／eventTime無し着地）を分けて返す。
 */
export function noteCaptureDiagnostic(
  source: Source,
  attempt: NoteCaptureAttemptLike | undefined,
  options: { reflecting: boolean; currentMemoriesHaveEventTime: boolean }
): NoteCaptureDiagnostic {
  if (!isNoteMemorizeEnabled(source)) return { kind: "memorize-off" };
  if (options.reflecting) return { kind: "reflecting" };
  if (normalizeNoteContent(source.content).trim() === "") return { kind: "empty" };
  const attemptForCurrent = attempt && attempt.hash === noteContentHash(source.content) ? attempt : undefined;
  if (isNoteCaptured(source)) {
    if (hasExplicitDateExpression(source.content) && !options.currentMemoriesHaveEventTime) {
      return { kind: "saved-without-date" };
    }
    return { kind: "captured" };
  }
  if (attemptForCurrent) return { kind: "failed", reason: attemptForCurrent.lastResult };
  return { kind: "pending" };
}

export const NOTE_CAPTURE_FAILURE_LABEL: Record<NoteCaptureAttemptResult, string> = {
  failed: "AIへの送信または保存に失敗しました",
  "all-dropped": "日付を含む内容を記憶として取り出せませんでした",
  "no-key": "AIのキーまたは選択を確認してください",
  "rate-limited": "利用上限に達しています。時間をおいて試してください",
  "no-event-time": "記憶は保存されましたが、日付が付きませんでした",
};
