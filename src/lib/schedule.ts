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
  /** 安定した由来ベースの同一性（Memory ID／メモSource ID＋行）。文章類似では作らない。 */
  identity?: string;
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
  const byOriginSummary = new Map<string, { item: ScheduleItem; stated: string }>();
  for (const memory of memories) {
    if (memory.metadata?.source === "system-generated") continue;
    const { eventTime, eventTimePrecision } = memory;
    if (!eventTime || (eventTimePrecision !== "day" && eventTimePrecision !== "month")) continue;
    if (!isValidEventTimeValue(eventTime, eventTimePrecision)) continue;
    const summary = normalizeSummary(memory.summary ?? "");
    if (!summary) continue;
    if (options?.excludeMemory?.(memory)) continue;
    const originId = memory.sourceId ?? memory.metadata?.sourceDetail?.sourceId ?? memory.conversationId ?? memory.id;
    const item: ScheduleItem = {
      memoryId: memory.id,
      identity: `memory:${memory.id}`,
      originId,
      date: eventTime,
      precision: eventTimePrecision,
      summary: summary.length > SUMMARY_MAX ? `${summary.slice(0, SUMMARY_MAX)}…` : summary,
    };
    // 同一性は由来を基本とする。別Source／別会話の同名・同日予定は別予定として残し、
    // 同じ由来で要約が完全一致する場合だけ、最新言明を訂正として選ぶ。
    const key = `${originId}\u0000${summary}`;
    const stated = statedKey(memory);
    const existing = byOriginSummary.get(key);
    if (!existing || stated >= existing.stated) byOriginSummary.set(key, { item, stated });
  }
  // 訂正（同じ要約の最新言明）を先に選び、その後で過去日付を外す。
  // 未来→過去へ訂正された予定の古い未来日付を残さないため。
  const items = [...byOriginSummary.values()]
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
 * 「予定から外す」意思。対象Vaultと由来ベースの予定同一性にだけ限定し、
 * origin全体・同日同名・別Vaultへ広げない。Source／Memory自体は削除しない。
 * soleOriginは、外した時点でその由来の予定が1件だけだった場合の形成置換用。
 */
export interface ScheduleDismissal {
  vaultId: string | null;
  identity: string;
  originId: string;
  memoryId: string;
  date: string;
  precision: "day" | "month";
  summary: string;
  soleOrigin: boolean;
}

export const SCHEDULE_DISMISSED_STORAGE_KEY = "tsumugi:scheduleDismissed:v2";

function normalizeIdentityText(text: string): string {
  return text.normalize("NFKC").replace(/[\s、。・:：\-—]/g, "").trim();
}

export function scheduleDismissalForItem(
  item: ScheduleItem,
  items: readonly ScheduleItem[],
  vaultId: string | null
): ScheduleDismissal {
  const originId = item.originId ?? item.memoryId;
  return {
    vaultId,
    identity: item.identity ?? `memory:${item.memoryId}`,
    originId,
    memoryId: item.memoryId,
    date: item.date,
    precision: item.precision,
    summary: normalizeIdentityText(item.summary),
    soleOrigin: items.filter((candidate) => (candidate.originId ?? candidate.memoryId) === originId).length === 1,
  };
}

export function parseScheduleDismissals(raw: string | null): ScheduleDismissal[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((value): value is ScheduleDismissal => {
        if (!value || typeof value !== "object") return false;
        const d = value as Partial<ScheduleDismissal>;
        return (
          (d.vaultId === null || typeof d.vaultId === "string") &&
          typeof d.identity === "string" && d.identity !== "" &&
          typeof d.originId === "string" && d.originId !== "" &&
          typeof d.memoryId === "string" && d.memoryId !== "" &&
          typeof d.date === "string" &&
          (d.precision === "day" || d.precision === "month") &&
          typeof d.summary === "string" &&
          typeof d.soleOrigin === "boolean"
        );
      })
      .slice(-200);
  } catch {
    return [];
  }
}

export function filterDismissedScheduleItems<T extends ScheduleItem>(
  items: readonly T[],
  dismissals: readonly ScheduleDismissal[],
  vaultId: string | null
): T[] {
  if (dismissals.length === 0) return [...items];
  return items.filter((item) => {
    const originId = item.originId ?? item.memoryId;
    const identity = item.identity ?? `memory:${item.memoryId}`;
    const summary = normalizeIdentityText(item.summary);
    const soleOrigin = items.filter((candidate) => (candidate.originId ?? candidate.memoryId) === originId).length === 1;
    return !dismissals.some((dismissal) => {
      if (dismissal.vaultId !== vaultId) return false;
      if (dismissal.identity === identity || dismissal.memoryId === item.memoryId) return true;
      if (dismissal.originId !== originId) return false;
      // 同じ由来の形成置換は、同日で要約完全一致か、単独由来で同日
      // （言い換え形成）か、単独由来で要約完全一致（日付訂正）の場合だけ
      // 同一予定とみなす。別日・同名の別occurrenceや部分一致では消さない。
      const sameDate = dismissal.precision === item.precision && dismissal.date === item.date;
      if (sameDate && dismissal.summary !== "" && dismissal.summary === summary) return true;
      if (dismissal.soleOrigin && soleOrigin && sameDate) return true;
      return dismissal.soleOrigin && soleOrigin && dismissal.summary !== "" && dismissal.summary === summary;
    });
  });
}

/**
 * 会話配送用：近い予定（今日から14日先まで、month精度はその範囲に重なる月まで）
 * を最大5件。無ければ null（通常ターンのプロンプトは従来と同一）。
 */
export function buildScheduleContext(
  memories: readonly MemoryObject[],
  todayJst: string,
  options?: {
    excludeMemory?: (memory: MemoryObject) => boolean;
    dismissals?: readonly ScheduleDismissal[];
    vaultId?: string | null;
  }
): ScheduleContext | null {
  const horizon = addDays(todayJst, SCHEDULE_CONTEXT_HORIZON_DAYS);
  const horizonMonth = horizon.slice(0, 7);
  const extracted = extractUpcomingSchedule(memories, todayJst, {
    limit: 200,
    excludeMemory: options?.excludeMemory,
  });
  const items = filterDismissedScheduleItems(extracted, options?.dismissals ?? [], options?.vaultId ?? null)
    .slice(0, SCHEDULE_LIST_MAX)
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

/**
 * 一覧表示用に、左の日付ラベルと重複する先頭の日付表現だけを落とす。
 * 保存済み Memory／メモ本文は変更しない。対象日と一致しない日付、落とすと
 * 空になる場合、意味が曖昧な場合は元の要約をそのまま返す。
 */
export function scheduleDisplaySummary(
  item: { date: string; precision: "day" | "month"; summary: string },
  todayJst: string
): string {
  const summary = item.summary.trim();
  const [year, month, day] = item.date.split("-").map(Number);
  const separator = String.raw`(?:\s*[（(][日月火水木金土][）)]\s*(?:は|に|へ|の)?|\s*(?:は|に|へ|の|、|:|：|-)|\s+)\s*`;
  const patterns: RegExp[] = [];
  if (item.precision === "day") {
    patterns.push(
      new RegExp(`^${year}年${month}月${day}日${separator}`),
      new RegExp(`^${month}月${day}日${separator}`),
      new RegExp(`^${day}日${separator}`)
    );
    const relative: Array<[string, number]> = [["今日", 0], ["明日", 1], ["明後日", 2]];
    const [ty, tm, td] = todayJst.split("-").map(Number);
    const diff = Math.round((Date.UTC(year, month - 1, day) - Date.UTC(ty, tm - 1, td)) / 86_400_000);
    for (const [word, offset] of relative) {
      if (diff === offset) patterns.push(new RegExp(`^${word}${separator}`));
    }
  } else {
    patterns.push(
      new RegExp(`^${year}年${month}月${separator}`),
      new RegExp(`^${month}月${separator}`)
    );
  }
  for (const pattern of patterns) {
    if (!pattern.test(summary)) continue;
    const rest = summary.replace(pattern, "").trim();
    // 「12月28日は」のように落とすと意味が残らない場合は元のまま。
    if (rest.length >= 2) return rest;
    return summary;
  }
  return summary;
}
