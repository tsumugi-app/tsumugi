/**
 * 広域想起（Broad Recall）：「今まで話してきた内容から探して考えて」のように、特定の話題ではなく
 * 蓄積したMemory**全体**を俯瞰して探し、考え、アウトプットすることを求める場面。
 *
 * 通常のRetrieval（retrieval.ts）は「今の発言に一致する記録を最大3件」返す設計で、話題の広がり
 * 自体を渡す材料が無い。キーワードランキング（memoryAnalytics.ts）は発火条件が狭く代表要約も無い。
 * ここでは既存の集計（computeKeywordRanking）を土台に、話題名・会話数・期間・代表Memoryの要約1件を
 * 最大10話題、発火ターンだけ渡す。保存形式の変更・新規AI呼び出しは無い（純粋関数のみ）。
 *
 * 意思制御：呼び出し側が意思適用済みプール（memoryPoolDeliveryView）から組み立て、最終検査
 * （willDelivery.finalCheckBroadRecall）で遮断話題を落とす。集計・代表選定の前に遮断対象が
 * 外れているため、件数・期間からの漏れも作らない。
 */
import { computeKeywordRanking, normalizeAnalyticsKeyword } from "./memoryAnalytics";
import { correctionIndexOf } from "./correction";
import { jstDateOf } from "./dateModel";
import type { MemoryObject } from "./types";

export const BROAD_RECALL_INTENT = "broad-recall";
export const BROAD_RECALL_MAX_TOPICS = 10;
/** 集計の候補プール（一般語除外と期間分散の選定前）。 */
const CANDIDATE_LIMIT = 20;
const SUMMARY_MAX = 80;
const KEYWORD_MAX = 60;

/** WHEN/HOWを表す語（memorySynthesis.ts の GENERIC_THEMES と同じ集合）。話題の索引には載せない。 */
const GENERIC_TOPICS = new Set(["週末", "今日", "昨日", "最近", "夜", "朝", "平日", "予定", "迷い", "悩み", "気持ち", "感情", "内省", "将来", "日常", "生活", "振り返り"]);

export interface BroadRecallTopic {
  keyword: string;
  conversationCount: number;
  memoryCount: number;
  firstDate: string | null;
  lastDate: string | null;
  /** 代表Memory（その話題で最新の通常Memory）の要約。80字まで。 */
  representativeSummary: string;
  representativeDate: string | null;
}

export interface BroadRecallContext {
  intent: typeof BROAD_RECALL_INTENT;
  topics: BroadRecallTopic[];
  scope: { memoryCount: number; conversationCount: number };
}

// ---------------------------------------------------------------------------
// 1. 場面検出（決定的・ローカル）
// ---------------------------------------------------------------------------

/** 過去全体への言及 */
const PAST_SCOPE = /今まで|これまで|過去|以前|昔|蓄積|これまでの|今までの/;
/** 話してきた内容・記録そのものへの言及 */
const PAST_MATERIAL = /話してきた|話した|会話|内容|記録|記憶|日記|メモ/;
/** 探して・考えて・アウトプットしてほしいという依頼 */
const SEARCH_OR_CREATE = /探し|探して|振り返|思い出|見て|考え|選ん|選んで|教え|出して|作って|書いて|ネタ|テーマ|話題|アイデア/;
/** ネタ・テーマ等の創作入口（過去全体の言及と組み合わさったときだけ広域想起） */
const CREATIVE_ENTRY = /ネタ|テーマ|話題|アイデア|題材/;
/** 否定・中止（「過去の話はやめて」等は広域想起にしない） */
const NEGATED = /やめて|しないで|探さない|思い出したくない|振り返らない|見ないで/;
/**
 * 現在情報を求める語（needsWebSearch.ts の STRONG_TRIGGERS と同じ方向）。
 * 「以前話した車の最新価格を教えて」のような対象限定の現在情報要求は、過去全体の俯瞰ではなく
 * Web検索で答えるべき場面。広域想起にすると索引が付き、/api/chat が検索を抑止してしまうため除外する。
 * ただし「記憶の中から最新のネタを探して」のように全体探索が明示されていれば広域想起のまま。
 */
const CURRENT_INFO = /最新|価格|値段|在庫|営業|天気|発売|予約|いくら|相場|新型|新作|新製品|新モデル|リニューアル|発表され|公開され|リリースされ|開催され|もう出た|現行|販売中|開催日時|調べて|検索して|ぐぐって|ググって|確認してみて|見てみて/;
const WHOLE_EXPLORATION = /(?:全体|の中から|の中を|ネタ|テーマ|アイデア|題材)[^。？?！!]*(?:探|考え|選|出|振り返|思い出)/;
/**
 * 明示的な外部検索要求（「Webで調べて」等）。全体探索の言い回しが混ざっていても、
 * 外部で確認してほしいという明示要求を優先し、広域想起で検索を抑止しない。
 */
const EXPLICIT_EXTERNAL_LOOKUP = /(?:web|ウェブ|ネット|インターネット|オンライン)で[^。？?！!]*(?:調べ|検索|確認|見て)/i;

/**
 * 発言が「蓄積した記憶全体から探して考えてほしい」場面らしいかを判定する。
 * - 現在発言に「過去全体への言及＋話してきた内容・記録＋探す/考える依頼」が揃う、または
 * - 現在発言が創作入口（ネタ・テーマ等）で、直近2発言（本人）に過去全体への言及がある、または
 * - 「記憶／記録の中から探して・考えて」型。
 * 単なる「noteのネタになりそうなテーマありそう？」（過去全体への言及なし）は発火しない。
 */
export function detectBroadRecallRequest(text: string, recentUserTexts: readonly string[] = []): boolean {
  const t = (text ?? "").normalize("NFKC").replace(/\s+/g, " ").trim();
  if (!t || NEGATED.test(t)) return false;
  if (EXPLICIT_EXTERNAL_LOOKUP.test(t)) return false;
  if (CURRENT_INFO.test(t) && !WHOLE_EXPLORATION.test(t)) return false;
  if (/(?:記憶|記録|蓄積)(?:の中|から|を)[^。？?！!]*(?:探|考え|選|出|振り返|思い出)/.test(t)) return true;
  if (PAST_SCOPE.test(t) && PAST_MATERIAL.test(t) && SEARCH_OR_CREATE.test(t)) return true;
  if (CREATIVE_ENTRY.test(t) && SEARCH_OR_CREATE.test(t)) {
    const recent = recentUserTexts.slice(-2).map((s) => (s ?? "").normalize("NFKC")).join(" ");
    if (PAST_SCOPE.test(recent) && PAST_MATERIAL.test(recent)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// 2. 俯瞰材料の組み立て
// ---------------------------------------------------------------------------

function isReflection(memory: MemoryObject): boolean {
  return memory.metadata?.source === "system-generated";
}

const clip = (s: string, max: number) => {
  const chars = Array.from((s ?? "").replace(/\s+/g, " ").trim());
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : chars.join("");
};

/**
 * 広域想起の場面なら、話題の索引（最大10話題）を組み立てる。そうでなければnull
 * （通常ターンは材料が無く、プロンプトは従来とバイト同一）。
 * 並びは会話数の多い順を基本に、直近話題だけに寄らないよう期間の古い話題も混ぜる
 * （上位7件＋残り候補から lastDate の古い順に最大3件）。
 */
export function buildBroadRecallContext(
  memories: readonly MemoryObject[],
  text: string,
  recentUserTexts: readonly string[] = [],
  options: { excludeConversationId?: string; limit?: number; excludeRepresentative?: (memory: MemoryObject) => boolean } = {}
): BroadRecallContext | null {
  if (!detectBroadRecallRequest(text, recentUserTexts)) return null;
  const limit = Math.min(BROAD_RECALL_MAX_TOPICS, Math.max(1, Math.floor(options.limit ?? BROAD_RECALL_MAX_TOPICS)));
  const { results, scope } = computeKeywordRanking(memories, {
    limit: CANDIDATE_LIMIT,
    excludeConversationId: options.excludeConversationId,
  });
  // 代表Memory：その話題で最新の通常Memory（Reflection・現在の会話を除く。集計と同じ母集団）。
  // 訂正で打ち消された記録は代表にしない（訂正前の理由を根拠として渡さない）。
  // 遮断判定（excludeRepresentative）は要約を80字に切る**前**の全文で行う：
  // 切った後では、80字を超える遮断言明が最終検査の完全一致をすり抜けるため。
  const supersededIds = new Set(correctionIndexOf(memories).keys());
  const representative = new Map<string, MemoryObject>();
  for (const memory of memories) {
    if (isReflection(memory)) continue;
    if (supersededIds.has(memory.id)) continue;
    if (options.excludeRepresentative?.(memory)) continue;
    if (options.excludeConversationId !== undefined && memory.conversationId === options.excludeConversationId) continue;
    for (const raw of memory.keywords ?? []) {
      if (typeof raw !== "string") continue;
      const key = normalizeAnalyticsKeyword(raw);
      if (!key) continue;
      const prev = representative.get(key);
      if (!prev || String(memory.date ?? "") > String(prev.date ?? "")) representative.set(key, memory);
    }
  }
  const candidates = results
    .filter((row) => !GENERIC_TOPICS.has(normalizeAnalyticsKeyword(row.keyword)))
    .map((row): BroadRecallTopic => {
      const rep = representative.get(normalizeAnalyticsKeyword(row.keyword));
      return {
        keyword: clip(row.keyword, KEYWORD_MAX),
        conversationCount: row.conversationCount,
        memoryCount: row.memoryCount,
        firstDate: row.firstDate,
        lastDate: row.lastDate,
        representativeSummary: rep ? clip(rep.summary ?? "", SUMMARY_MAX) : "",
        representativeDate: rep && typeof rep.date === "string" ? jstDateOf(rep.date) : null,
      };
    })
    .filter((topic) => topic.keyword.length > 0);
  if (candidates.length === 0) {
    return { intent: BROAD_RECALL_INTENT, topics: [], scope: { memoryCount: scope.memoryCount, conversationCount: scope.conversationCount } };
  }
  const headCount = Math.min(candidates.length, Math.max(1, limit - 3));
  const head = candidates.slice(0, headCount);
  const rest = candidates
    .slice(headCount)
    .sort((a, b) => String(a.lastDate ?? "9999") < String(b.lastDate ?? "9999") ? -1 : String(a.lastDate ?? "9999") > String(b.lastDate ?? "9999") ? 1 : b.conversationCount - a.conversationCount)
    .slice(0, limit - head.length);
  const topics = [...head, ...rest].sort(
    (a, b) => b.conversationCount - a.conversationCount || b.memoryCount - a.memoryCount || String(b.lastDate ?? "") .localeCompare(String(a.lastDate ?? ""))
  );
  return { intent: BROAD_RECALL_INTENT, topics, scope: { memoryCount: scope.memoryCount, conversationCount: scope.conversationCount } };
}

// ---------------------------------------------------------------------------
// 3. サーバー側の再検証（fail-soft。client payloadを無条件でpromptへ入れない）
// ---------------------------------------------------------------------------

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const asCount = (value: unknown): number | null =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 1_000_000_000 ? value : null;
const asDate = (value: unknown): string | null => {
  if (typeof value !== "string" || !DATE_PATTERN.test(value)) return null;
  const [y, m, d] = value.split("-").map(Number);
  const check = new Date(Date.UTC(y, m - 1, d));
  return check.getUTCFullYear() === y && check.getUTCMonth() === m - 1 && check.getUTCDate() === d ? value : null;
};

export function sanitizeBroadRecallContext(raw: unknown): BroadRecallContext | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.intent !== BROAD_RECALL_INTENT) return null;
  if (typeof r.scope !== "object" || r.scope === null || Array.isArray(r.scope)) return null;
  const s = r.scope as Record<string, unknown>;
  const memoryCount = asCount(s.memoryCount);
  const conversationCount = asCount(s.conversationCount);
  if (memoryCount === null || conversationCount === null) return null;
  const topics: BroadRecallTopic[] = [];
  for (const item of Array.isArray(r.topics) ? r.topics : []) {
    if (typeof item !== "object" || item === null) continue;
    const row = item as Record<string, unknown>;
    if (typeof row.keyword !== "string") continue;
    const keyword = clip(row.keyword, KEYWORD_MAX);
    if (!keyword) continue;
    const rowConversations = asCount(row.conversationCount);
    const rowMemories = asCount(row.memoryCount);
    if (rowConversations === null || rowMemories === null || rowConversations > rowMemories) continue;
    topics.push({
      keyword,
      conversationCount: rowConversations,
      memoryCount: rowMemories,
      firstDate: asDate(row.firstDate),
      lastDate: asDate(row.lastDate),
      representativeSummary: typeof row.representativeSummary === "string" ? clip(row.representativeSummary, SUMMARY_MAX) : "",
      representativeDate: asDate(row.representativeDate),
    });
    if (topics.length >= BROAD_RECALL_MAX_TOPICS) break;
  }
  return { intent: BROAD_RECALL_INTENT, topics, scope: { memoryCount, conversationCount } };
}
