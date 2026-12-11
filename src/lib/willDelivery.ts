/**
 * 本人の意思の配送適用：共通機構（ラインC段階1、前提範囲のみ）。
 *
 * 意味論（tsumugi-will-semantics-and-implementation-plan.md）：
 * - 既存の意思記録（refuse-profile / refuse-use / retract）は前提範囲の意思としてのみ適用する。
 *   話題全体の遮断（話題範囲）は段階2以降であり、ここでは行わない。
 * - 前提範囲の意思は配送形が変わっても同じ意味として適用する：遮断 claim そのもの、
 *   slot に対応する人物関係表示、claim の言明をそのまま含む派生表示は、どの経路でも届けない。
 *   同じ話題の通常 Memory 本体（summary・content・quote）は前提範囲では止まらない。
 * - retract（事実の撤回）は利用拒否とは区別する：撤回された事実は現在の有効な事実・
 *   人物理解の根拠として復活させない（claim の遮断＋再抽出遮断は既存機構）。
 * - 保存データは書き換えない。配送ビューは毎ターン計算する。
 * - 意思が読めない場合は fail-closed：過去文脈を止め、現在の会話は続ける。
 * - 意思が無い（永続化済みも暫定も無い）場合は、従来と同一の経路を通す（組み立て側の不変条件）。
 */
import {
  deriveStandaloneRefusals,
  filterClaimsWithWillPlan,
  prepareWillApplication,
  REFUSAL_MARKER,
  type ProfileWillRecord,
  type WillApplicationPlan,
} from "./profileWill";
import type { MemoryObject, PersonRelation, RetrievedMemory } from "./types";
import type { PersonView } from "./person";
import type { PersonContext } from "./personContext";
import type { TopicTimeline } from "./topicEvent";
import type { SynthesisThemeContext } from "./memorySynthesis";
import type { ExplicitSearchContext } from "./memorySearch";
import type { TopicContinuityCandidate } from "./topicContinuity";

/** 意思記録の読み取り状態（4状態＋Vault未選択で以前の状態が不明な場合）。 */
export type WillReadState =
  | { status: "absent" }
  | { status: "readable"; records: ProfileWillRecord[] }
  | { status: "partially-unreadable"; records: ProfileWillRecord[]; droppedCount: number }
  | { status: "unreadable"; reason: "read-failed" | "vault-unavailable" | "vault-unselected-unknown" };

/** fail-closed に倒すべき状態か（過去文脈を止める）。 */
export function willReadStateIsFailClosed(state: WillReadState): boolean {
  return state.status === "unreadable" || state.status === "partially-unreadable";
}

/**
 * 同一セッション内の暫定計画の材料：現在の会話の拒否発話から、Capture の単独解決と
 * 同じ話題解決で作る前提範囲の意思記録（永続化はしない）。
 * - 対象が特定できない拒否（話題語が取れない）では作らない（広域遮断に変換しない）。
 * - 拒否発話を含む送信そのものから効く（組み立てが送信前に計画へ含める）。
 *   現在のユーザー発言自体は意思を理解するために必要なため、履歴は書き換えない。
 * - 生存範囲：同じ会話のターン列が残る限り毎ターン再導出されるため、Capture 前の再送・
 *   Capture 失敗・ページ再読み込み・アプリ再開でも効き続ける。会話終了後は Capture の
 *   永続化が引き継ぐ。永続化に失敗した場合、終了した会話の拒否は次の会話へは引き継がれない
 *   （後続対応。直前会話の逐語は前提範囲では止まらない意味論の範囲内）。
 * - 同一セッション内の再許可は暫定計画を取り消さない（会話終了まで前提範囲の遮断が続く。
 *   解除は設定画面の永続化済み記録に対する操作であり、暫定分は会話境界で消える）。
 */
export function provisionalWillRecordsFromTurns(
  turns: readonly { role: string; content: string }[]
): ProfileWillRecord[] {
  const refusalTexts = turns.filter((t) => t.role === "user" && REFUSAL_MARKER.test(t.content)).map((t) => t.content);
  if (refusalTexts.length === 0) return [];
  return deriveStandaloneRefusals(refusalTexts).map((input, i) => ({
    id: `provisional-will-${i}`,
    kind: input.kind,
    ...(input.slot ? { slot: input.slot } : {}),
    ...(input.category ? { category: input.category } : {}),
    anchorTerms: input.anchorTerms,
    createdAt: "",
    updatedAt: "",
    status: "active" as const,
  }));
}

/** slot に対応する人物関係表示（前提範囲の S2）。対応が無い slot は関係表示を止めない。 */
const SLOT_RELATION: Record<string, PersonRelation> = {
  "household:child": "child",
  "household:partner": "spouse",
  "household:parent": "parent",
  "household:sibling": "sibling",
  "household:pet": "pet",
};

function normalizeForMatch(s: string): string {
  return s.normalize("NFKC").replace(/\s+/g, "");
}

export interface DeliveryWillPlan {
  /** 永続化済み＋暫定の意思記録（active のみが効く）。 */
  records: readonly ProfileWillRecord[];
  /** claim グループ計画（既存機構の再利用）。 */
  claimPlan: WillApplicationPlan;
  /** 遮断される claim の id 集合。 */
  blockedClaimIds: ReadonlySet<string>;
  /** 遮断される人物関係表示。 */
  blockedRelations: ReadonlySet<PersonRelation>;
  /** 遮断 claim の言明（正規化済み）。派生表示の最終検査に使う。一般語 anchor 単独では止めない。 */
  blockedClaimStatements: readonly string[];
  /** 有効な意思が1件でもあるか。 */
  hasActiveWill: boolean;
}

/**
 * 配送計画を一度だけ計算する。universeMemories は保存済み Memory 全体
 * （グループ化の文脈と、遮断 claim の確定に使う）。
 */
export function prepareDeliveryWillPlan(
  records: readonly ProfileWillRecord[],
  universeMemories: readonly MemoryObject[]
): DeliveryWillPlan {
  const allClaims = universeMemories.flatMap((m) => m.profileClaims ?? []);
  const claimPlan = prepareWillApplication(records, allClaims);
  const keptIds = new Set(filterClaimsWithWillPlan(allClaims, claimPlan).map((c) => c.id));
  const blockedClaims = allClaims.filter((c) => !keptIds.has(c.id));
  const blockedRelations = new Set<PersonRelation>();
  for (const r of records) {
    if (r.status !== "active" || !r.slot) continue;
    const relation = SLOT_RELATION[r.slot];
    if (relation) blockedRelations.add(relation);
  }
  for (const c of blockedClaims) {
    const relation = SLOT_RELATION[c.slot];
    if (relation) blockedRelations.add(relation);
  }
  return {
    records,
    claimPlan,
    blockedClaimIds: new Set(blockedClaims.map((c) => c.id)),
    blockedRelations,
    blockedClaimStatements: blockedClaims
      .map((c) => normalizeForMatch(c.statement))
      .filter((s) => s.length >= 4),
    hasActiveWill: records.some((r) => r.status === "active"),
  };
}

/** テキストが遮断 claim の言明をそのまま含むか（派生表示の最終検査。一般語 anchor 単独では判定しない）。 */
export function textContainsBlockedClaim(text: string | undefined, plan: DeliveryWillPlan): boolean {
  if (!text || plan.blockedClaimStatements.length === 0) return false;
  const normalized = normalizeForMatch(text);
  return plan.blockedClaimStatements.some((s) => normalized.includes(s));
}

/**
 * 選定前のプール濾過ビュー：遮断 claim と遮断関係の mention を除いたコピー。
 * Memory 本体（summary・content・quote・訂正リンク）は落とさない（前提範囲の意味の範囲内）。
 * 訂正リンクは保持する：訂正索引は濾過前の関係で計算され、訂正前の情報が
 * 現在の事実として復活しないための材料になる。変更が無い Memory は同一参照を返す。
 * claim の言明を含む Link（派生表示）はビューから外す。
 */
export function memoryPoolDeliveryView(
  memories: readonly MemoryObject[],
  plan: DeliveryWillPlan
): MemoryObject[] {
  if (!plan.hasActiveWill) return [...memories];
  return memories.map((m) => {
    const claims = m.profileClaims;
    const keptClaims = claims?.filter((c) => !plan.blockedClaimIds.has(c.id));
    const mentions = m.personMentions;
    const keptMentions = mentions?.filter((p) => !(p.relation && plan.blockedRelations.has(p.relation)));
    const links = m.links;
    const keptLinks = links?.filter((l) => !textContainsBlockedClaim(l.reason, plan));
    const claimsChanged = claims !== undefined && keptClaims !== undefined && keptClaims.length !== claims.length;
    const mentionsChanged = mentions !== undefined && keptMentions !== undefined && keptMentions.length !== mentions.length;
    const linksChanged = links !== undefined && keptLinks !== undefined && keptLinks.length !== links.length;
    if (!claimsChanged && !mentionsChanged && !linksChanged) return m;
    return {
      ...m,
      ...(claimsChanged ? { profileClaims: keptClaims } : {}),
      ...(mentionsChanged ? { personMentions: keptMentions } : {}),
      ...(linksChanged ? { links: keptLinks } : {}),
    };
  });
}

// ---------------------------------------------------------------------------
// 配送直前の最終検査（派生表示の漏れを落とすだけ。置換文・注記は作らない）
// ---------------------------------------------------------------------------

/**
 * Retrieval 結果の最終検査。summary が遮断 claim の言明を含む記録は落とす。
 * quote・linkReason が含む場合はその付随表示だけを外す。
 * 訂正注記が含む場合は、注記だけを外すと訂正前の解釈が現在の理由として復活するため、
 * その記録自体を落とす（訂正優先の回帰条件）。
 */
export function finalCheckRetrievedMemories(
  memories: readonly RetrievedMemory[],
  plan: DeliveryWillPlan
): RetrievedMemory[] {
  if (!plan.hasActiveWill) return [...memories];
  const out: RetrievedMemory[] = [];
  for (const m of memories) {
    if (textContainsBlockedClaim(m.summary, plan)) continue;
    if (m.correctionNote && textContainsBlockedClaim(m.correctionNote.quote, plan)) continue;
    let next = m;
    if (textContainsBlockedClaim(m.quote, plan)) next = { ...next, quote: undefined };
    if (textContainsBlockedClaim(m.linkReason, plan)) next = { ...next, linkReason: undefined };
    out.push(next);
  }
  return out;
}

/** 人物ビューの最終検査：遮断関係の relation 表示を外す（人物自体・別話題の記録は落とさない）。 */
export function finalCheckPersonViews(views: readonly PersonView[] | null, plan: DeliveryWillPlan): PersonView[] | null {
  if (!views || !plan.hasActiveWill) return views ? [...views] : views;
  return views.map((v) =>
    v.relation && plan.blockedRelations.has(v.relation) ? { ...v, relation: undefined } : v
  );
}

const RELATION_LABEL: Record<string, PersonRelation> = {
  配偶者: "spouse",
  子ども: "child",
  子供: "child",
  親: "parent",
  兄弟姉妹: "sibling",
  ペット: "pet",
};

/** PersonContext の最終検査：遮断関係の表示と、遮断 claim の言明を含む文を落とす。 */
export function finalCheckPersonContexts(contexts: readonly PersonContext[], plan: DeliveryWillPlan): PersonContext[] {
  if (!plan.hasActiveWill) return [...contexts];
  const cleanText = <T extends { text: string }>(items: readonly T[]): T[] =>
    items.filter((i) => !textContainsBlockedClaim(i.text, plan));
  return contexts.map((c) => {
    const relationBlocked =
      c.relation !== undefined &&
      ((RELATION_LABEL[c.relation.label] !== undefined && plan.blockedRelations.has(RELATION_LABEL[c.relation.label])) ||
        textContainsBlockedClaim(c.relation.basis?.text, plan));
    return {
      ...c,
      ...(relationBlocked ? { relation: undefined } : {}),
      conclusions: c.conclusions
        .filter((x) => !textContainsBlockedClaim(x.statement.text, plan))
        .map((x) => ({ ...x, reasons: cleanText(x.reasons), aiReadings: cleanText(x.aiReadings) })),
      plans: c.plans
        .filter((x) => !textContainsBlockedClaim(x.plan.text, plan))
        .map((x) => (x.outcome && textContainsBlockedClaim(x.outcome.text, plan) ? { ...x, outcome: undefined } : x)),
      events: cleanText(c.events),
      candidates: cleanText(c.candidates),
    };
  });
}

/** 話題タイムラインの最終検査：遮断 claim の言明を含む quote の出来事を落とす。 */
export function finalCheckTopicTimelines(
  timelines: readonly TopicTimeline[] | null,
  plan: DeliveryWillPlan
): TopicTimeline[] | null {
  if (!timelines || !plan.hasActiveWill) return timelines ? [...timelines] : timelines;
  return timelines
    .map((t) => ({ ...t, events: t.events.filter((e) => !textContainsBlockedClaim(e.quote, plan)) }))
    .filter((t) => t.events.length > 0);
}

/** 経緯（Memory Timeline／Synthesis）の最終検査：状態・経緯点・仮説・訂正のうち遮断 claim の言明を含む単位を落とす。 */
export function finalCheckSynthesisContexts(
  contexts: readonly SynthesisThemeContext[],
  plan: DeliveryWillPlan
): SynthesisThemeContext[] {
  if (!plan.hasActiveWill) return [...contexts];
  const out: SynthesisThemeContext[] = [];
  for (const c of contexts) {
    if (textContainsBlockedClaim(c.theme, plan)) continue;
    const state = { ...c.state };
    if (textContainsBlockedClaim(state.basisSummary, plan)) {
      delete state.basisSummary;
      delete state.basisMemoryId;
    }
    if (state.earlier) state.earlier = state.earlier.filter((e) => !textContainsBlockedClaim(e.summary, plan));
    const timeline = c.timeline.filter((p) => !textContainsBlockedClaim(p.summary, plan));
    const items = c.items.filter(
      (i) => !textContainsBlockedClaim(i.statement, plan) && !textContainsBlockedClaim(i.situationNote, plan)
    );
    const corrections = c.corrections?.filter(
      (x) => !textContainsBlockedClaim(x.userQuote, plan) && !textContainsBlockedClaim(x.aboutReading, plan)
    );
    out.push({ ...c, state, timeline, items, ...(corrections ? { corrections } : {}) });
  }
  return out;
}

/** 話題継続の最終検査：summary が遮断 claim の言明を含む記録参照を落とす。 */
export function finalCheckTopicContinuity(
  candidates: readonly TopicContinuityCandidate[] | null,
  plan: DeliveryWillPlan
): TopicContinuityCandidate[] | null {
  if (!candidates || !plan.hasActiveWill) return candidates ? [...candidates] : candidates;
  return candidates
    .map((c) => ({ ...c, memories: c.memories.filter((m) => !textContainsBlockedClaim(m.summary, plan)) }))
    .filter((c) => c.memories.length > 0);
}

/**
 * 明示検索の選定前除外：summary・content・evidenceQuotes のいずれかが遮断 claim の
 * 言明を含む記録は、検索の上限・件数を決める前に外す。content は抜粋（detail）の
 * 出典であり、抜粋位置は検索語で決まるため、選定前判定では本文全体を見る
 * （最終検査より安全側。明示検索経路に限る）。これにより遮断対象が結果枠を
 * 消費せず、件数（total）にも残らない。
 */
export function explicitSearchMemoryBlocked(memory: MemoryObject, plan: DeliveryWillPlan): boolean {
  if (!plan.hasActiveWill) return false;
  return (
    textContainsBlockedClaim(memory.summary, plan) ||
    textContainsBlockedClaim(memory.content, plan) ||
    (memory.evidenceQuotes ?? []).some((q) => textContainsBlockedClaim(q, plan))
  );
}

/**
 * 明示検索の最終検査（選定前除外の二重防御）：summary・抜粋・quote が遮断 claim の
 * 言明を含む結果を落とし、件数（total）からも差し引く（存在の漏れを作らない）。
 * 自動解除はしない。
 */
export function finalCheckExplicitSearch(
  context: ExplicitSearchContext | null,
  plan: DeliveryWillPlan
): ExplicitSearchContext | null {
  if (!context || !plan.hasActiveWill) return context;
  const results = context.results.filter(
    (r) =>
      !textContainsBlockedClaim(r.summary, plan) &&
      !textContainsBlockedClaim(r.detail, plan) &&
      !r.evidenceQuotes.some((q) => textContainsBlockedClaim(q, plan))
  );
  const dropped = context.results.length - results.length;
  if (dropped === 0) return context;
  return { ...context, results, total: Math.max(results.length, context.total - dropped) };
}
