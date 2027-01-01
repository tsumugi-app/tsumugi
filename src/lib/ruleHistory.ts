/**
 * 希望ルール実行時の「直近の同種報告」配信（ルール履歴）。
 *
 * 背景（2026-12-21 実機サンプル）：「体重・トレーニング」のルールで74.2kgを報告したのに、
 * AIは前日の報告ではなく1ヶ月前の74.5kgと比較した。原因は、ルール発火ターンに渡るのが
 * ルール本文1行だけで、過去の同種報告は通常Retrieval任せだったこと。短い数値報告
 * （「74.2キロ…」）は話題語を含まず、Retrievalの最低点を割る／古い記録に負ける。
 * また直前会話（recentConversation）は6時間窓のため「昨日」は届かない。
 *
 * ここでは、ルールが発火したターンだけ、ルールのトリガー語（＋数値報告パターン）に
 * 一致する直近の本人発言（会話）とMemory要約を最大3件、日付付きで渡す。
 * - 会話の本人発言を材料にするため、Captureで形成されていない／既存Memoryへ統合されて
 *   数値の推移が消えた報告でも、時系列として繋げられる（形成側の変更は不要）。
 * - 通常ターン・ルール不発火ターンでは何も渡さない（プロンプトは従来とバイト同一）。
 * - 意思制御：呼び出し側が遮断判定（excludeText）を渡す。遮断対象を含む候補は選定前に外す。
 * - AI推測は入れない。本人の発言・Memory要約の逐語抜粋と日付だけを渡す。
 */
import type { Conversation, MemoryObject } from "./types";
import { computeStanceEvidence, explicitInterestEvidence, keywordsOf } from "./overviewAggregation";
import { PREFERENCE_RULE_LIMITS, ruleSceneMatchesText, type PreferenceRule } from "./preferenceRules";

export const RULE_HISTORY_LIMITS = {
  /** 配信する直近報告の最大件数 */
  maxItems: 3,
  /** 1件の抜粋上限（文字） */
  excerptMax: 160,
  /** サーバー側再検証：1行の上限 */
  lineMax: 700,
  /** 物語本文の配信抜粋上限（冒頭160字では続きの材料にならない） */
  storyExcerptMax: 600,
  /** 経緯メモ生成の材料1件の上限（あらすじに展開・結末まで入れるため配信より長く取る） */
  memoMaterialExcerptMax: 2400,
  /** 目標・計画系ルールで提案材料にする関心候補の最大件数 */
  proposalMaxItems: 6,
  /** 提案材料1件の代表要約上限（文字） */
  proposalExcerptMax: 120,
} as const;

export interface RuleHistoryItem {
  /** YYYY-MM-DD（記録日。出来事の日付とは限らない） */
  date: string;
  /** 本人の発言またはMemory要約の抜粋（逐語） */
  excerpt: string;
  source: "conversation" | "memory";
}

export interface RuleProposalItem {
  /** 既存キーワードそのまま（概念名は作らない） */
  keyword: string;
  /** 姿勢の手がかり（興味・好奇心・目標・気になっている・仕事）。頻度や好き嫌いの確定ではない */
  stances: string[];
  /** 代表記録の日付（記録日） */
  date: string;
  /** 代表記録の要約抜粋 */
  excerpt: string;
}

export interface RuleHistoryContext {
  ruleTitle: string;
  /** 目標・計画を立てる／候補を提案するルールだけ：過去会話由来の提案材料 */
  proposalItems?: RuleProposalItem[];
  /** 経緯メモ（あらすじ／推移）。無ければ省略 */
  memo?: string;
  items: RuleHistoryItem[];
  /** 物語系か。配信文で「本人の事実として使ってよい」と言わないために区別する */
  story?: boolean;
}

/**
 * 経緯メモが今も使えるか。材料Memoryが全て現在の利用可能プールに残っている場合だけ
 * true。由来未記録（旧形式）のメモは、無効化された材料を含み得るため使わない。
 */
export function ruleHistoryMemoStillValid(
  memo: { sourceMemoryIds?: string[]; sourceConversationIds?: string[] } | undefined,
  usableMemoryIds: ReadonlySet<string>,
  existingConversationIds?: ReadonlySet<string>
): boolean {
  if (!memo || !Array.isArray(memo.sourceMemoryIds) || !Array.isArray(memo.sourceConversationIds)) return false;
  if (!memo.sourceMemoryIds.every((id) => usableMemoryIds.has(id))) return false;
  if (existingConversationIds && !memo.sourceConversationIds.every((id) => existingConversationIds.has(id))) return false;
  return true;
}


/** AI生成の振り返り（Reflection）は本人の報告ではないため、経緯材料に入れない。 */
function isReflectionMemory(memory: MemoryObject): boolean {
  return memory.metadata?.source === "system-generated";
}

/**
 * 経緯メモの有効判定に使うMemory ID集合。振り返りMemoryは除く。
 * 除外前に振り返りを材料に作られた既存メモは、由来IDがこの集合に無いため
 * 無効になり、配信・更新の土台のどちらにも使われない（Codex P2）。
 */
export function ruleHistoryUsableMemoryIds(memories: readonly MemoryObject[]): Set<string> {
  return new Set(memories.filter((m) => !isReflectionMemory(m)).map((m) => m.id));
}

export function isStoryRule(rule: Partial<Pick<PreferenceRule, "instruction">>): boolean {
  return /物語|お話|ストーリー/.test(rule.instruction ?? "");
}


/**
 * 物語系の材料は、このルールへの依頼（タイトル・トリガー語。区別できる語が無い
 * ルールだけ物語一般語）直後のAI発言に限る。会話全体を材料にすると、別の物語
 * ルールの本文や、混在した話題への事実回答まであらすじに混ざる（Codex P2）。
 * 「続き」は同じ会話で既にこのルールの物語が始まっている場合だけ数える。
 */
function storyMaterialTurns(
  rule: Pick<PreferenceRule, "title" | "triggerTerms">,
  conversation: Conversation
): Conversation["turns"] {
  const genericOnly = rule.triggerTerms.length === 0 && /物語|お話|ストーリー/.test(rule.title);
  const requestMatches = (text: string) =>
    (rule.title.length >= 2 && text.includes(rule.title)) ||
    rule.triggerTerms.some((t) => t.length >= 2 && text.includes(t)) ||
    (genericOnly && /物語|お話|ストーリー/.test(text));
  const collected: Conversation["turns"] = [];
  let started = false;
  let pending = false;
  for (const turn of conversation.turns) {
    if (turn.role === "user") {
      pending = requestMatches(turn.content) || (started && /続き/.test(turn.content));
      if (pending) started = true;
    } else if (turn.role === "ai") {
      if (pending && turn.content.trim().length >= 30) collected.push(turn);
      pending = false;
    }
  }
  return collected;
}

function dateLabel(iso: string | undefined): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().slice(0, 10);
}

function excerptOf(text: string, max: number = RULE_HISTORY_LIMITS.excerptMax): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? flat.slice(0, max) + "…" : flat;
}


/**
 * 目標・計画を「立てる／決める／候補を出す」段階を含むルールか。
 * 報告・確認だけのルール（体重フィードバック等）には提案材料を足さない。
 * ルール本文は本人が会話で設定した指示なので、発動文（「『目標』のルールで
 * お願いします」）ではなく本文の形で判定する。言い回しの幅を持たせ、否定形
 * （「提案はしないで」等）だけの場合は対象にしない。
 */
export function isPlanningRule(rule: Partial<Pick<PreferenceRule, "title" | "instruction">>): boolean {
  const text = `${rule.title ?? ""} ${rule.instruction ?? ""}`;
  if (!text.trim() || isStoryRule(rule)) return false;
  const planning =
    /(?:目標|計画|やること|取り組みたいこと|テーマ|候補)[^。！!]{0,24}(?:立て|決め|選|提案|候補|考え|作)/.test(text) ||
    /(?:立て|決め|選|提案|考え)[^。！!]{0,24}(?:目標|計画|やること|取り組みたいこと|テーマ|候補)/.test(text) ||
    /候補を(?:出|提案|考え)|提案して|何を(?:やる|取り組む|目指す)か[^。！!]{0,16}(?:決め|考え|選)/.test(text) ||
    /(?:振り返|レビュー)[^。！!]{0,32}(?:次|来週|来月|今後)[^。！!]{0,16}(?:決め|立て|考え|選)/.test(text);
  if (!planning) return false;
  // 明示拒否は、同じ本文に「目標は自分で決める」等の計画表現があっても優先する。
  // 本人が提案を断っているルールへ提案材料・提案指示を付けない。
  const explicitlyRefused =
    /(?:提案|候補)[^。！!]{0,16}(?:しないで|しなくて|出さないで|出さなくて|いらない|不要|やめて|なしで)/.test(text) ||
    /(?:提案|候補)(?:は|も)?(?:しない|出さない)(?:で|こと|ように)/.test(text);
  return !explicitlyRefused;
}

const PROPOSAL_GENERIC_KEYWORDS = new Set([
  "週末", "今日", "昨日", "最近", "夜", "朝", "平日", "予定", "迷い", "悩み", "気持ち", "感情", "内省", "将来", "日常", "生活", "振り返り", "目標", "計画",
]);

/**
 * 提案材料：全体俯瞰（単位2）と同じ姿勢証拠を使い、明示された興味・好奇心・
 * 目標を優先し、気になっていること（concern）と仕事も混同せず別表示で残す。
 * 頻度だけで上位にしない。代表は証拠を供給した記録を優先し、意思遮断
 * （excludeText）と現在の会話・Reflection・配信済みMemoryの代表化を避ける。
 * AI解釈や概念名は作らず、既存キーワード＋代表要約だけを渡す。
 */
export function buildRuleProposalItems(
  rule: Partial<Pick<PreferenceRule, "title" | "instruction">>,
  input: {
    memories: readonly MemoryObject[];
    excludeConversationId: string;
    deliveredMemoryIds?: ReadonlySet<string>;
    excludeText?: (text: string) => boolean;
  }
): RuleProposalItem[] {
  if (!isPlanningRule(rule)) return [];
  const eligible = input.memories.filter(
    (m) => !isReflectionMemory(m) && m.conversationId !== input.excludeConversationId &&
      !input.excludeText?.(m.summary) && !input.excludeText?.(m.content)
  );
  if (eligible.length === 0) return [];
  const evidenceByKey = computeStanceEvidence(eligible, PROPOSAL_GENERIC_KEYWORDS);
  const byKeyword = new Map<string, MemoryObject[]>();
  const surfaceByKey = new Map<string, string>();
  for (const memory of eligible) {
    for (const [key, surface] of keywordsOf(memory, PROPOSAL_GENERIC_KEYWORDS)) {
      if (!surfaceByKey.has(key)) surfaceByKey.set(key, surface);
      const list = byKeyword.get(key) ?? [];
      list.push(memory);
      byKeyword.set(key, list);
    }
  }
  type Scored = RuleProposalItem & { score: number; sortMs: number };
  const scored: Scored[] = [];
  for (const [key, entry] of evidenceByKey) {
    const e = entry.evidence;
    const positive = explicitInterestEvidence(e);
    if (positive === 0 && e.concern === 0 && e.work === 0) continue;
    // 否定・終了が肯定を上回る話題は、目標候補として押し出さない。
    if (e.negative > positive && e.concern === 0) continue;
    const own = byKeyword.get(key) ?? [];
    if (own.length === 0) continue;
    const repPool = own.filter((m) => !input.deliveredMemoryIds?.has(m.id));
    const evidencePool = repPool.filter((m) => entry.positiveMemoryIds.has(m.id));
    const pool = evidencePool.length ? evidencePool : repPool.length ? repPool : own;
    const rep = [...pool].sort((a, b) => String(b.date ?? "").localeCompare(String(a.date ?? "")))[0];
    const date = dateLabel(rep.date);
    if (!date) continue;
    const stances = [
      ...(e.goal > 0 ? ["目標の手がかり"] : []),
      ...(e.interest > 0 ? ["興味・好みの手がかり"] : []),
      ...(e.curiosity > 0 ? ["好奇心の手がかり"] : []),
      ...(e.concern > 0 ? ["気になっている手がかり"] : []),
      ...(e.work > 0 ? ["仕事の手がかり"] : []),
    ];
    const sortMs = Date.parse(rep.date);
    // 明示証拠を主、直近さを従にする。頻度（記録数）は同点の補助だけ。
    const score = positive * 4 + e.goal * 2 + e.concern * 2 + e.work - e.negative * 3;
    scored.push({
      keyword: surfaceByKey.get(key) ?? key,
      stances,
      date,
      excerpt: excerptOf(rep.summary, RULE_HISTORY_LIMITS.proposalExcerptMax),
      score,
      sortMs: Number.isFinite(sortMs) ? sortMs : 0,
    });
  }
  scored.sort((a, b) => b.score - a.score || b.sortMs - a.sortMs || a.keyword.localeCompare(b.keyword));
  return scored.slice(0, RULE_HISTORY_LIMITS.proposalMaxItems).map(({ keyword, stances, date, excerpt }) => ({ keyword, stances, date, excerpt }));
}

/**
 * ルールに一致する直近の同種報告を選ぶ（新しい順、最大3件）。
 * - 会話：現在の会話を除く過去会話の本人発言。トリガー語／数値報告に一致する発言。
 *   同じ会話でルール発動文（「『体重・トレーニング』のルールでお願いします」）だけが
 *   一致した場合は、その会話の数値報告発言も候補にする（発動→報告の形を拾う）。
 * - Memory：要約またはキーワードがトリガー語に一致するもの。既にRetrievalで
 *   配信済みのMemory（deliveredMemoryIds）は重複させない。
 * - 同じ日・同じ抜粋の重複は1件に寄せる（会話とMemoryの二重配信を避ける）。
 */
export function buildRuleHistoryContext(
  rule: Pick<PreferenceRule, "title" | "triggerTerms"> & Partial<Pick<PreferenceRule, "instruction" | "historyMemo">>,
  input: {
    memories: readonly MemoryObject[];
    conversations: readonly Conversation[];
    excludeConversationId: string;
    deliveredMemoryIds?: ReadonlySet<string>;
    /** 意思遮断の判定（全文で判定する。trueなら候補から外す） */
    excludeText?: (text: string) => boolean;
  }
): RuleHistoryContext | null {
  const story = isStoryRule(rule);
  const memoText = rule.historyMemo?.text.trim();
  const memo =
    memoText &&
    ruleHistoryMemoStillValid(
      rule.historyMemo,
      ruleHistoryUsableMemoryIds(input.memories),
      new Set(input.conversations.map((c) => c.id))
    ) &&
    !input.excludeText?.(memoText)
      ? memoText
      : undefined;
  const proposalItems = buildRuleProposalItems(rule, input);
  if (rule.triggerTerms.length === 0 && !story) {
    return memo || proposalItems.length
      ? { ruleTitle: rule.title, ...(memo ? { memo } : {}), items: [], ...(proposalItems.length ? { proposalItems } : {}) }
      : null;
  }
  const excluded = (text: string) => input.excludeText?.(text) === true;
  type Candidate = RuleHistoryItem & { sortMs: number };
  const candidates: Candidate[] = [];

  for (const conversation of input.conversations) {
    if (conversation.id === input.excludeConversationId) continue;
    const userTurns = conversation.turns.filter((t) => t.role === "user" && t.content.trim());
    // 物語系の生材料は、このルールへの依頼直後の物語本文（AI発言）だけ。
    // 創作であり事実ではない（配信文で明示）
    const materialTurns = story ? storyMaterialTurns(rule, conversation) : userTurns;
    const conversationMatches = story
      ? materialTurns.length > 0
      : userTurns.some((t) => ruleSceneMatchesText(rule, t.content));
    if (!conversationMatches) continue;
    for (const turn of materialTurns) {
      if (!story && !ruleSceneMatchesText(rule, turn.content)) continue;
      // ルール発動文そのものは報告ではないので履歴に入れない
      if (/の(?:マイ)?ルールでお願いします$/.test(turn.content.trim())) continue;
      if (excluded(turn.content)) continue;
      const iso = turn.timestamp ?? conversation.endedAt ?? conversation.startedAt;
      const date = dateLabel(iso);
      if (!date) continue;
      candidates.push({
        date,
        excerpt: excerptOf(turn.content, story ? RULE_HISTORY_LIMITS.storyExcerptMax : RULE_HISTORY_LIMITS.excerptMax),
        source: "conversation",
        sortMs: Date.parse(iso),
      });
    }
  }

  for (const memory of story ? [] : input.memories) {
    if (isReflectionMemory(memory)) continue;
    if (memory.conversationId === input.excludeConversationId) continue;
    if (input.deliveredMemoryIds?.has(memory.id)) continue;
    const haystack = [memory.summary, ...memory.keywords].join(" ");
    if (!ruleSceneMatchesText(rule, haystack)) continue;
    if (excluded(memory.summary) || excluded(memory.content)) continue;
    const date = dateLabel(memory.date);
    if (!date) continue;
    candidates.push({
      date,
      excerpt: excerptOf(memory.summary),
      source: "memory",
      sortMs: Date.parse(memory.date),
    });
  }

  candidates.sort((a, b) => b.sortMs - a.sortMs);
  const deduped: Candidate[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const key = candidate.date + "|" + candidate.excerpt.slice(0, 40);
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(candidate);
  }
  // 直近2件＋期間を散らした古い1件（3週間以上前があれば）。比べる義務は課さず、
  // 材料として静かに混ぜる。無ければ単に直近3件。
  const picked = deduped.slice(0, 2);
  const newestMs = deduped[0]?.sortMs ?? 0;
  const scattered = deduped.slice(2).find((c) => newestMs - c.sortMs >= 21 * 24 * 3600 * 1000);
  if (scattered) picked.push(scattered);
  else if (deduped[2]) picked.push(deduped[2]);
  const items = picked.map(({ date, excerpt, source }) => ({ date, excerpt, source }));
  if (items.length === 0 && !memo && proposalItems.length === 0) return null;
  return {
    ruleTitle: rule.title,
    ...(memo ? { memo } : {}),
    items,
    ...(proposalItems.length ? { proposalItems } : {}),
    ...(story ? { story: true } : {}),
  };
}

/** サーバー側の再検証：形・件数・長さだけ守る。不正なら null（従来プロンプトと同一）。 */
export function sanitizeRuleHistoryContext(input: unknown): RuleHistoryContext | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return null;
  const obj = input as Record<string, unknown>;
  if (typeof obj.ruleTitle !== "string" || !obj.ruleTitle.trim()) return null;
  if (!Array.isArray(obj.items)) return null;
  const items: RuleHistoryItem[] = [];
  for (const raw of obj.items) {
    if (items.length >= RULE_HISTORY_LIMITS.maxItems) break;
    if (typeof raw !== "object" || raw === null) continue;
    const item = raw as Record<string, unknown>;
    if (typeof item.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(item.date)) continue;
    if (typeof item.excerpt !== "string" || !item.excerpt.trim()) continue;
    items.push({
      date: item.date,
      excerpt: item.excerpt.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, RULE_HISTORY_LIMITS.storyExcerptMax),
      source: item.source === "memory" ? "memory" : "conversation",
    });
  }
  const proposalItems: RuleProposalItem[] = [];
  if (Array.isArray(obj.proposalItems)) {
    for (const raw of obj.proposalItems) {
      if (proposalItems.length >= RULE_HISTORY_LIMITS.proposalMaxItems) break;
      if (typeof raw !== "object" || raw === null) continue;
      const item = raw as Record<string, unknown>;
      if (typeof item.keyword !== "string" || !item.keyword.trim()) continue;
      if (typeof item.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(item.date)) continue;
      if (typeof item.excerpt !== "string" || !item.excerpt.trim()) continue;
      const stances = Array.isArray(item.stances)
        ? item.stances.filter((x): x is string => typeof x === "string" && x.trim().length > 0).slice(0, 5)
            .map((x) => x.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 24))
        : [];
      proposalItems.push({
        keyword: item.keyword.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 40),
        stances,
        date: item.date,
        excerpt: item.excerpt.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, RULE_HISTORY_LIMITS.proposalExcerptMax),
      });
    }
  }
  const memo =
    typeof obj.memo === "string" && obj.memo.trim()
      ? obj.memo.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").trim().slice(0, PREFERENCE_RULE_LIMITS.historyMemoMax)
      : undefined;
  if (items.length === 0 && !memo && proposalItems.length === 0) return null;
  return {
    ruleTitle: obj.ruleTitle.trim().slice(0, 24),
    ...(memo ? { memo } : {}),
    items,
    ...(proposalItems.length ? { proposalItems } : {}),
    ...(obj.story === true ? { story: true } : {}),
  };
}

/**
 * 配信文（希望ルール節に続けて出す）。前回との変化を踏まえるよう促すが、
 * 日付・数値は記録のとおりに扱わせ、無い変化・因果を作らせない。
 *
 * 出所と扱いの明示（2026-12-23 実機サンプル）：経緯由来で正しく「昨日は風邪気味」と
 * 触れたのに、次ターンで「今見えているやり取りでは確認できなかった。決めつけて
 * ごめん」と取り消した。根拠の役割分担（常時適用）は過去の記憶をAI要約として
 * 慎重に扱わせ、ルール経緯が根拠の一覧に無いため、モデルが「今の会話に無い＝
 * 決めつけ」と判断し得る。ここで材料の出所（本人の過去の報告。逐語／要約／
 * メモの区別）と、記録にある範囲では事実として自然に使ってよいこと、根拠が
 * 今の会話に無いことを理由に取り消したり謝ったりしないことを明示する。
 * 物語系だけは創作材料であり、この許可を出さない。
 */
export function buildRuleHistorySection(context: RuleHistoryContext | null): string {
  if (!context || (context.items.length === 0 && !context.memo && !context.proposalItems?.length)) return "";
  const lines = context.items.map(
    (item) => `- ${item.date}（${item.source === "memory" ? "記録の要約" : "本人の発言"}）「${item.excerpt}」`
  );
  const guidance = context.story
    ? "今回の話は、上の経緯と繋げて理解する。比べる必要があるときだけ自然に触れ、毎回比較を言わない。日付と数値は記録のとおりに扱い、記録に無い変化や理由を作らない。古い記録より直近を優先する。物語のあらすじは創作の続き材料であり、本人の事実ではない。"
    : "上の経緯は、本人が過去に報告した内容の記録である（本人の発言は逐語、記録の要約と経緯メモはそれらをまとめたもの）。今回の話はこの経緯と繋げて理解する。記録にある範囲では、今の会話に見えなくても事実として自然に使ってよい。材料の存在を説明したり、根拠が今の会話に無いことを理由に、触れた内容を取り消したり謝ったりしない。比べる必要があるときだけ自然に触れ、毎回比較を言わない。日付と数値は記録のとおりに扱い、記録に無い変化・理由・心情は作らない。似た事柄でも記録ごとに区別し、一方の日付や内容を他方に移さない（例：風邪気味と咳は別の記録）。自分の前の答えが記録と合っているなら、謝って訂正しない。古い記録より直近を優先する。";
  const proposalLines = (context.proposalItems ?? []).map(
    (item) => `- ${item.keyword}（${item.stances.join("・") || "過去の話題"}／${item.date}）「${item.excerpt}」`
  );
  const proposalGuidance = proposalLines.length
    ? "目標・計画を立てる／決める段階では、上の候補材料と経緯から、本人の過去の関心・気になっていること・仕事上の必要を分けて、根拠が言える候補を2〜3個まで提案してよい。頻繁に出たことだけで好き・やりたいことと決めつけず、悩みや仕事を趣味として扱わない。候補は本人が選ぶ・直すための材料であり、勝手に目標として確定しない。報告・途中経過・達成確認の段階では、提案を無理に挟まず経緯として使う。材料が弱い候補は無理に出さない。"
    : "";
  const section = [
    "",
    "",
    `## 「${context.ruleTitle}」のこれまでの経緯（裏側の材料。本人に見せたり、材料の存在を説明したりしない）`,
    ...(context.memo ? ["", context.memo] : []),
    ...(lines.length > 0 ? ["", "直近の記録（新しい順。古いものが混ざることがある）：", ...lines] : []),
    ...(proposalLines.length > 0 ? ["", "過去の会話から見える候補材料（姿勢の手がかりであり、確定した興味・目標ではない）：", ...proposalLines] : []),
    "",
    guidance,
    ...(proposalGuidance ? [proposalGuidance] : []),
  ].join("\n");
  return section.slice(0, RULE_HISTORY_LIMITS.lineMax + PREFERENCE_RULE_LIMITS.historyMemoMax + RULE_HISTORY_LIMITS.storyExcerptMax * RULE_HISTORY_LIMITS.maxItems + RULE_HISTORY_LIMITS.proposalExcerptMax * RULE_HISTORY_LIMITS.proposalMaxItems + 900);
}

// ---------------------------------------------------------------------------
// 経緯メモの更新・作り直し（材料収集とプロンプト。生成は /api/rule-memo）
// ---------------------------------------------------------------------------

/** メモ更新・再生成の材料：期間を散らして最大12件（古い順）。元の記録だけから作る。 */
export function collectRuleMemoMaterials(
  rule: Pick<PreferenceRule, "title" | "triggerTerms" | "instruction">,
  input: {
    memories: readonly MemoryObject[];
    conversations: readonly Conversation[];
    excludeText?: (text: string) => boolean;
  }
): RuleHistoryItem[] {
  return collectRuleMemoMaterialsWithProvenance(rule, input).items;
}

/** 材料と、その材料に含まれるMemory ID（メモの由来として保存する）。 */
export function collectRuleMemoMaterialsWithProvenance(
  rule: Pick<PreferenceRule, "title" | "triggerTerms" | "instruction">,
  input: {
    memories: readonly MemoryObject[];
    conversations: readonly Conversation[];
    excludeText?: (text: string) => boolean;
  }
): { items: RuleHistoryItem[]; sourceMemoryIds: string[]; sourceConversationIds: string[] } {
  const story = isStoryRule(rule);
  const items: Array<RuleHistoryItem & { sortMs: number; memoryId?: string; conversationId?: string }> = [];
  for (const conversation of input.conversations) {
    const userTurns = conversation.turns.filter((t) => t.role === "user" && t.content.trim());
    const turns = story
      ? storyMaterialTurns(rule, conversation)
      : userTurns.filter((t) => ruleSceneMatchesText(rule, t.content));
    const matches = story
      ? turns.length > 0
      : rule.triggerTerms.length > 0 && userTurns.some((t) => ruleSceneMatchesText(rule, t.content));
    if (!matches) continue;
    for (const turn of turns) {
      if (/の(?:マイ)?ルールでお願いします$/.test(turn.content.trim())) continue;
      if (input.excludeText?.(turn.content)) continue;
      const iso = turn.timestamp ?? conversation.endedAt ?? conversation.startedAt;
      const date = dateLabel(iso);
      if (!date) continue;
      items.push({ date, excerpt: excerptOf(turn.content, story ? RULE_HISTORY_LIMITS.memoMaterialExcerptMax : RULE_HISTORY_LIMITS.excerptMax), source: "conversation", sortMs: Date.parse(iso), conversationId: conversation.id });
    }
  }
  if (!story) {
    for (const memory of input.memories) {
      if (isReflectionMemory(memory)) continue;
      const haystack = [memory.summary, ...memory.keywords].join(" ");
      if (!ruleSceneMatchesText(rule, haystack)) continue;
      if (input.excludeText?.(memory.summary) || input.excludeText?.(memory.content)) continue;
      const date = dateLabel(memory.date);
      if (!date) continue;
      items.push({ date, excerpt: excerptOf(memory.summary), source: "memory", sortMs: Date.parse(memory.date), memoryId: memory.id });
    }
  }
  items.sort((a, b) => a.sortMs - b.sortMs);
  const deduped = items.filter((item, i) => items.findIndex((x) => x.date === item.date && x.excerpt.slice(0, 40) === item.excerpt.slice(0, 40)) === i);
  // 直近8件＋それ以前を等間隔に最大4件（推移・あらすじの幅を残す）
  const recent = deduped.slice(-8);
  const older = deduped.slice(0, -8);
  const step = Math.max(1, Math.floor(older.length / 4));
  const scattered = older.filter((_, i) => i % step === 0).slice(-4);
  const picked = [...scattered, ...recent];
  return {
    items: picked.map(({ date, excerpt, source }) => ({ date, excerpt, source })),
    sourceMemoryIds: [...new Set(picked.flatMap((i) => (i.memoryId ? [i.memoryId] : [])))],
    sourceConversationIds: [...new Set(picked.flatMap((i) => (i.conversationId ? [i.conversationId] : [])))],
  };
}

export function buildRuleMemoPrompt(input: {
  ruleTitle: string;
  instruction: string;
  story: boolean;
  previousMemo?: string;
  materials: readonly RuleHistoryItem[];
}): { system: string; user: string } {
  const system = [
    "あなたはTsumugiの裏側で、希望ルールごとの「経緯メモ」を更新します。メモは本人には見せません。次回そのルールで話すときに、話が繋がるための材料です。",
    input.story
      ? "これは創作（物語）のルールです。メモは物語のあらすじ・登場人物・続きの手がかりだけを書きます。創作内容を本人の事実として書かないでください。"
      : "これは報告・継続のルールです。メモは日付と数値の推移、傾向、続いている事柄だけを書きます。数値と日付は材料のとおりに残してください。",
    "材料に無い事実・理由・心情を作らない。AIの推測や評価を書かない。古い経緯は圧縮してよいが、直近の流れは具体的に残す。",
    `全体で${PREFERENCE_RULE_LIMITS.historyMemoMax}字以内。見出しや前置きなしで、メモ本文だけを返す。`,
  ].join("\n");
  const user = [
    `ルール「${input.ruleTitle}」：${input.instruction}`,
    ...(input.previousMemo ? ["", "これまでの経緯メモ：", input.previousMemo] : []),
    "",
    "材料（古い順）：",
    ...input.materials.map((m) => `- ${m.date}「${m.excerpt}」`),
  ].join("\n");
  return { system, user };
}
