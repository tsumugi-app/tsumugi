/**
 * スケジュール一覧（2026-12-24 オーナー決定）：内部の約束レコード（未来の
 * eventTime を持つ Memory）を、日付順に静かに並べる派生ビュー。新しい保存形式は
 * 作らない。Googleカレンダー連携はしない。
 *
 * - 対象は day 精度（今日以降）と month 精度（今月以降）。year 精度は予定として
 *   粗すぎるため出さない。過去になったものは自然に外れる。
 * - 同じ要約の記録が複数ある場合（訂正・再言明）は、最も新しい言明
 *   （statedAt、無ければ date）のものを残す。日付が変わった訂正は新しい日付で出る。
 * - AIが書いた振り返り（system-generated）は本人の約束ではないため出さない。
 * - 意思・拒否の遮断は呼び出し側がプール濾過・除外判定で担う
 *   （willDelivery.memoryPoolDeliveryView / explicitSearchMemoryBlocked）。
 *   利用停止中のメモ由来Memoryも呼び出し側のプール（loadUsableMemoryPool）で外れる。
 *
 * 会話配送（ScheduleContext）：近い予定だけを背景として渡す。毎回読み上げる
 * ためのものではなく、関係するときに使える形にする（サーバー側の節文面）。
 */
import type { MemoryObject } from "./types";
import { isValidEventTimeValue } from "./eventTimeResolver";

export interface ScheduleItem {
  memoryId: string;
  /** 由来（メモID等）。予定から外した項目が形成後に再表示しないための照合に使う。 */
  originId?: string;
  /** day: "YYYY-MM-DD" / month: "YYYY-MM" */
  date: string;
  precision: "day" | "month";
  summary: string;
}

export interface ScheduleContext {
  items: Array<{ date: string; precision: "day" | "month"; summary: string }>;
}

/** 一覧表示の上限。メモ帳の顔を保つため静かに切る。 */
export const SCHEDULE_LIST_MAX = 20;
/** 会話配送の上限と範囲（今日からこの日数先まで。month精度は範囲内の月まで）。 */
export const SCHEDULE_CONTEXT_MAX = 5;
export const SCHEDULE_CONTEXT_HORIZON_DAYS = 14;

const SUMMARY_MAX = 120;

function normalizeSummary(summary: string): string {
  return summary.normalize("NFKC").replace(/\s+/g, " ").trim();
}

function sortKey(item: ScheduleItem): string {
  // month精度はその月の末尾に置く（日付が決まっている予定を先に見せる）
  return item.precision === "day" ? item.date : `${item.date}-32`;
}

function statedKey(memory: MemoryObject): string {
  return memory.statedAt ?? memory.date ?? "";
}

/**
 * 未来の約束を日付順に抽出する。todayJst は "YYYY-MM-DD"（JST基準）。
 * excludeMemory は意思遮断等の呼び出し側判定（上限・件数の前に外す）。
 */
export function extractUpcomingSchedule(
  memories: readonly MemoryObject[],
  todayJst: string,
  options?: { limit?: number; excludeMemory?: (memory: MemoryObject) => boolean }
): ScheduleItem[] {
  const todayMonth = todayJst.slice(0, 7);
  const bySummary = new Map<string, { item: ScheduleItem; stated: string }>();
  for (const memory of memories) {
    if (memory.metadata?.source === "system-generated") continue;
    const { eventTime, eventTimePrecision } = memory;
    if (!eventTime || (eventTimePrecision !== "day" && eventTimePrecision !== "month")) continue;
    if (!isValidEventTimeValue(eventTime, eventTimePrecision)) continue;
    const summary = normalizeSummary(memory.summary ?? "");
    if (!summary) continue;
    if (options?.excludeMemory?.(memory)) continue;
    const item: ScheduleItem = {
      memoryId: memory.id,
      originId: memory.sourceId ?? memory.metadata?.sourceDetail?.sourceId ?? memory.id,
      date: eventTime,
      precision: eventTimePrecision,
      summary: summary.length > SUMMARY_MAX ? `${summary.slice(0, SUMMARY_MAX)}…` : summary,
    };
    const key = summary;
    const stated = statedKey(memory);
    const existing = bySummary.get(key);
    if (!existing || stated >= existing.stated) bySummary.set(key, { item, stated });
  }
  // 訂正（同じ要約の最新言明）を先に選び、その後で過去日付を外す。
  // 未来→過去へ訂正された予定の古い未来日付を残さないため。
  const items = [...bySummary.values()]
    .map((entry) => entry.item)
    .filter((item) => (item.precision === "day" ? item.date >= todayJst : item.date >= todayMonth));
  items.sort((a, b) => sortKey(a).localeCompare(sortKey(b)) || a.summary.localeCompare(b.summary));
  return items.slice(0, options?.limit ?? SCHEDULE_LIST_MAX);
}

function addDays(dateString: string, days: number): string {
  const [year, month, day] = dateString.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() + days);
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/**
 * 会話配送用：近い予定（今日から14日先まで、month精度はその範囲に重なる月まで）
 * を最大5件。無ければ null（通常ターンのプロンプトは従来と同一）。
 */
export function buildScheduleContext(
  memories: readonly MemoryObject[],
  todayJst: string,
  options?: { excludeMemory?: (memory: MemoryObject) => boolean }
): ScheduleContext | null {
  const horizon = addDays(todayJst, SCHEDULE_CONTEXT_HORIZON_DAYS);
  const horizonMonth = horizon.slice(0, 7);
  const items = extractUpcomingSchedule(memories, todayJst, {
    limit: SCHEDULE_LIST_MAX,
    excludeMemory: options?.excludeMemory,
  })
    .filter((item) => (item.precision === "day" ? item.date <= horizon : item.date <= horizonMonth))
    .slice(0, SCHEDULE_CONTEXT_MAX)
    .map(({ date, precision, summary }) => ({ date, precision, summary }));
  return items.length > 0 ? { items } : null;
}

/** サーバー側の入力検証（クライアント送信値を信用しない）。 */
export function sanitizeScheduleContext(raw: unknown): ScheduleContext | null {
  if (!raw || typeof raw !== "object") return null;
  const itemsRaw = (raw as { items?: unknown }).items;
  if (!Array.isArray(itemsRaw)) return null;
  const items: ScheduleContext["items"] = [];
  for (const entry of itemsRaw.slice(0, SCHEDULE_CONTEXT_MAX)) {
    if (!entry || typeof entry !== "object") continue;
    const { date, precision, summary } = entry as { date?: unknown; precision?: unknown; summary?: unknown };
    if (precision !== "day" && precision !== "month") continue;
    if (!isValidEventTimeValue(date, precision)) continue;
    if (typeof summary !== "string") continue;
    const normalized = normalizeSummary(summary);
    if (!normalized) continue;
    items.push({
      date,
      precision,
      summary: normalized.length > SUMMARY_MAX ? `${normalized.slice(0, SUMMARY_MAX)}…` : normalized,
    });
  }
  return items.length > 0 ? { items } : null;
}

/** 表示用ラベル（例：12月30日（水）／2027年1月／1月）。todayJst と同年なら年を省く。 */
export function scheduleDateLabel(item: { date: string; precision: "day" | "month" }, todayJst: string): string {
  const [year, month, day] = item.date.split("-").map(Number);
  const yearPrefix = year === Number(todayJst.slice(0, 4)) ? "" : `${year}年`;
  if (item.precision === "month") return `${yearPrefix}${month}月`;
  const weekday = ["日", "月", "火", "水", "木", "金", "土"][new Date(Date.UTC(year, month - 1, day)).getUTCDay()];
  return `${yearPrefix}${month}月${day}日（${weekday}）`;
}
