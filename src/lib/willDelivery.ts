/**
 * 本人の意思の配送適用：共通機構（ラインC段階1＝前提範囲、段階2a＝話題範囲の機構）。
 *
 * 意味論（tsumugi-will-semantics-and-implementation-plan.md、tsumugi-will-stage2a-spec.md）：
 * - 前提パネルの反映スイッチ（refuse-use。作成経路はパネルのみ）は前提の表示と
 *   会話への背景だけに効く。人物情報（mention・基本事実・関係表示）や通常の記憶・
 *   過去の会話は通常どおり使われる（2026-12-23 オーナー決定。人物同一性を言葉の
 *   照合で決めると妹／妹尾さんのような穴が際限なく出るため）。
 * - 会話由来の明示的な保存拒否（refuse-profile）と既存の撤回（retract）は従来どおり、
 *   前提 claim に加えて対応する人物表示・派生表示も止める。区別は記録の kind で行う
 *   （明示拒否の作成経路は refuse-profile のみで、refuse-use は作らない）。
 * - 話題全体の遮断は refuse-delivery（話題範囲）だけが担い、既存記録を遡及拡大しない。
 * - 話題範囲の照合は構造的一致（対象記録id・人物 mention の groupingKey／本人確認済み呼称）と、
 *   本人確認済み対象語の正規化部分文字列一致（複合条件つき）のみ。一般語 anchor 単独・類似度・
 *   AI 連想・未確認呼称の文字列一致では遮断しない。正規化部分一致は意味的同一性を保証しない。
 *   personKey（呼称正規化キー）は確認済み同一性の証明ではない：同名別人の束ねは分けられず、
 *   その範囲は保証対象に含めない。別名は本人確認済み confirmedNames のみ同一人物として扱う。
 * - 人物対象は person-background（背景材料を止め、脇役登場の本体は残す）と
 *   person-topic（主題の記録も止める）を区別する。単なる登場と主題を同一視しない。
 *   判定不能形状の倒れ方：background＝脇役扱い、topic＝主題扱い（過剰遮断の限界を明示する）。
 * - 明示拒否・撤回は配送形が変わっても同じ意味として適用する：遮断 claim そのもの、
 *   slot に対応する人物関係表示、claim の言明をそのまま含む派生表示は、どの経路でも届けない。
 *   同じ話題の通常 Memory 本体（summary・content・quote）は前提範囲では止まらない。
 *   反映スイッチ（refuse-use）では遮断 claim そのものだけを前提から外し、言明を含む
 *   通常の記憶・派生表示は止めない。
 * - retract（事実の撤回）は利用拒否とは区別する：撤回された事実は現在の有効な事実・
 *   人物理解の根拠として復活させない（claim の遮断＋再抽出遮断は既存機構）。
 * - 保存データは書き換えない。配送ビューは毎ターン計算する。進行中会話の履歴も
 *   保存済みは変えず、次回 API への配送ビューからだけ対象の過去ターンを外す。
 * - 意思が読めない場合は fail-closed：過去文脈を止め、現在の会話は続ける。
 * - 意思が無い（永続化済みも暫定も無い）場合は、従来と同一の経路を通す（組み立て側の不変条件）。
 * - 2a は機構のみ：話題範囲の作成 UX は有効化しない。ユーザーへの約束範囲は段階1のまま。
 *   形成側はこの計画の判定関数を消費する（単一基盤。形成経路への適用自体は段階4）。
 */
import {
  deriveStandaloneRefusals,
  filterClaimsWithWillPlan,
  prepareWillApplication,
  REFUSAL_MARKER,
  type ProfileWillRecord,
  type WillApplicationPlan,
} from "./profileWill";
import type { HouseholdRelation, MemoryObject, PersonMention, PersonRelation, RetrievedMemory } from "./types";
import { effectiveProfileSlot, householdFactKeyForRoleWord, normalizeKey } from "./profile";
import type { PersonView } from "./person";
import type { PersonContext } from "./personContext";
import type { TopicTimeline } from "./topicEvent";
import type { SynthesisThemeContext } from "./memorySynthesis";
import type { ExplicitSearchContext } from "./memorySearch";
import type { MemoryAnalyticsContext } from "./memoryAnalytics";
import type { BroadRecallContext } from "./broadRecall";
import type { RecentNotesContext } from "./recentNotes";
import type { TopicContinuityCandidate } from "./topicContinuity";
import type { RecentConversationPayload } from "./recentConversation";
import { relationFromDisplayName } from "./personBasicFacts";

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

/** slot に対応する人物関係表示（明示拒否・撤回のみ。前提スイッチは連動しない）。
 * 対応が無い slot は関係表示を止めない。
 * 旧形式（household:child）は当時の関係全体への拒否として関係全体を遮断する。
 * 新形式の事実ごと slot（household:child:長男、household:partner:配偶者）は
 * 対象の事実・人物だけを遮断し、同じ関係の別人物（次男・母・弟等）へ波及させない。 */
const HOUSEHOLD_RELATION: Record<string, PersonRelation> = {
  child: "child",
  partner: "spouse",
  parent: "parent",
  sibling: "sibling",
  pet: "pet",
};

/** 明示拒否・撤回が対象とする新形式 household slot の個別事実（対象人物の範囲）。 */
export interface BlockedHouseholdFact {
  relation: PersonRelation;
  householdRelation: HouseholdRelation;
  /** slot の事実キー（正規化済み。例：長男、父、配偶者）。 */
  factKey: string;
}

function householdSlotTarget(
  slot: string
): { relation: PersonRelation; householdRelation: HouseholdRelation; factKey?: string } | undefined {
  const m = slot.match(/^household:(child|partner|parent|sibling|pet)(?::(.+))?$/);
  if (!m) return undefined;
  const householdRelation = m[1] as HouseholdRelation;
  return {
    relation: HOUSEHOLD_RELATION[m[1]],
    householdRelation,
    ...(m[2] ? { factKey: normalizeKey(m[2]) } : {}),
  };
}

function normalizeForMatch(s: string): string {
  return s.normalize("NFKC").replace(/\s+/g, "");
}

/** 人物の呼び方が household 個別事実の対象か（役割語の同義寄せ込み。名前らしい呼び方からは推測しない）。 */
function householdFactMatchesName(fact: BlockedHouseholdFact, name: string): boolean {
  const stripped = name.normalize("NFKC").replace(/(?:さん|くん|ちゃん)$/, "");
  const canonical = householdFactKeyForRoleWord(fact.householdRelation, stripped);
  return canonical !== undefined && normalizeKey(canonical) === fact.factKey;
}

/**
 * 明示拒否・撤回で人物表示（mention・基本事実・関係表示）を止めるか。
 * 前提パネルの反映スイッチ（refuse-use）は計画に入らないため、ここでは止まらない。
 * 旧形式の関係全体拒否は関係で、新形式の個別事実は対象人物の呼び方・groupingKey で判定する。
 * 同じ関係の別人物は止めない。
 */
export function householdPersonBlocked(
  plan: DeliveryWillPlan,
  person: { displayName?: string; groupingKey?: string; relation?: PersonRelation; names?: readonly string[] }
): boolean {
  const relation = person.relation ?? (person.displayName ? relationFromDisplayName(person.displayName) : undefined);
  if (relation && plan.blockedRelations.has(relation)) return true;
  if (person.groupingKey && plan.blockedHouseholdPersonKeys.has(person.groupingKey)) return true;
  if (plan.blockedHouseholdFacts.length === 0) return false;
  const names = [...(person.displayName ? [person.displayName] : []), ...(person.names ?? [])];
  return plan.blockedHouseholdFacts.some(
    (fact) =>
      (relation === undefined || relation === fact.relation) &&
      (names.some((name) => householdFactMatchesName(fact, name)) ||
        (person.groupingKey !== undefined && normalizeKey(person.groupingKey) === fact.factKey))
  );
}

/** 話題範囲計画（前提範囲計画と分離して保持する。形成側もこの判定を消費する単一基盤）。 */
export interface TopicWillPlan {
  hasTopicWill: boolean;
  persons: ReadonlyArray<{ personKey: string; confirmedNames: readonly string[]; scope: "person-background" | "person-topic" }>;
  /** 本人確認済み対象語の組（正規化済み）。allOf は同時一致、fields は一致を認めるフィールド範囲。 */
  termGroups: ReadonlyArray<{ terms: readonly string[]; allOf: boolean; fields?: readonly string[] }>;
  recordIds: ReadonlySet<string>;
  /** 計画計算時点で全体遮断と判定された Memory id（Link 端点・訂正対象の判定に使う）。 */
  blockedMemoryIds: ReadonlySet<string>;
}

export interface DeliveryWillPlan {
  /** 永続化済み＋暫定の意思記録（active のみが効く）。 */
  records: readonly ProfileWillRecord[];
  /** claim グループ計画（既存機構の再利用）。 */
  claimPlan: WillApplicationPlan;
  /** 遮断される claim の id 集合。 */
  blockedClaimIds: ReadonlySet<string>;
  /** 明示拒否・撤回で遮断される人物関係表示（旧形式の関係全体への拒否のみ）。 */
  blockedRelations: ReadonlySet<PersonRelation>;
  /** 明示拒否・撤回で遮断される household 個別事実（新形式 slot。対象人物だけに届く）。 */
  blockedHouseholdFacts: readonly BlockedHouseholdFact[];
  /** 個別事実に当たる人物の groupingKey（保存済み mention・基本事実の呼び方から確定した分）。 */
  blockedHouseholdPersonKeys: ReadonlySet<string>;
  /** 明示拒否・撤回で遮断される claim の言明（正規化済み）。派生表示の最終検査に使う。
   * 反映スイッチ（refuse-use）だけの claim 言明は含めない（通常の記憶として使われる）。
   * 一般語 anchor 単独では止めない。 */
  blockedClaimStatements: readonly string[];
  /** 有効な意思が1件でもあるか。 */
  hasActiveWill: boolean;
  /** 話題範囲計画（refuse-delivery のみ。前提範囲とは混同しない）。 */
  topic: TopicWillPlan;
}


// ---------------------------------------------------------------------------
// 話題範囲の判定（単一基盤：配送経路も形成側もこの判定を消費する）
// ---------------------------------------------------------------------------

type TopicPerson = TopicWillPlan["persons"][number];

/** mention が人物対象に構造的一致するか（groupingKey 一致、または本人確認済み呼称の正規化一致）。
 * 本文中の同名文字列だけでは一致としない。未確認の別名・表記ゆれでは広げない。 */
export function topicPersonMentionMatches(mention: PersonMention, person: TopicPerson): boolean {
  if (mention.groupingKey === person.personKey) return true;
  const name = normalizeForMatch(mention.displayName);
  return person.confirmedNames.some((n) => normalizeForMatch(n) === name);
}

/**
 * 人物対象に対する Memory の主題判定（決定的。意味判定は持ち込まない）。
 * - 主題：対象人物の mention のみ、または summary に対象呼称があり他人物の mention が無い。
 * - 脇役：他人物の mention があり主題条件に当たらない。
 * - 判定不能（複数 mention かつ summary に対象呼称）：background＝脇役扱い、topic＝主題扱い。
 * 単なる登場（脇役）と、その人物についての理解・関係・評価を主題とする記録を同一視しない。
 */
export function topicPersonMemoryRole(memory: MemoryObject, person: TopicPerson): "thematic" | "side" | "none" {
  const mentions = memory.personMentions ?? [];
  const mine = mentions.filter((m) => topicPersonMentionMatches(m, person));
  if (mine.length === 0) return "none";
  const others = mentions.filter((m) => !topicPersonMentionMatches(m, person));
  if (others.length === 0) return "thematic";
  const summary = normalizeForMatch(memory.summary);
  const appellations = [...mine.map((m) => m.displayName), ...person.confirmedNames];
  const summaryNamesPerson = appellations.some((n) => {
    const normalized = normalizeForMatch(n);
    return normalized.length > 0 && summary.includes(normalized);
  });
  if (!summaryNamesPerson) return "side";
  // 判定不能形状：保護範囲と過剰遮断の限界は scope ごとの倒れ方で明示する
  return person.scope === "person-topic" ? "thematic" : "side";
}

interface TopicFieldTexts {
  summary: string[];
  keywords: string[];
  personName: string[];
  content: string[];
  quote: string[];
}

function topicFieldTexts(memory: MemoryObject): TopicFieldTexts {
  return {
    summary: [memory.summary],
    keywords: memory.keywords ?? [],
    personName: (memory.personMentions ?? []).map((m) => m.displayName),
    content: [memory.content],
    quote: [...(memory.evidenceQuotes ?? []), ...(memory.topicEvents ?? []).map((e) => e.quote)],
  };
}

const T1_FIELDS = ["summary", "keywords", "personName"] as const;
const T2_FIELDS = ["content", "quote"] as const;

/** 対象語の組が、指定フィールド範囲のテキスト群に一致するか。 */
function termGroupMatchesFields(
  group: TopicWillPlan["termGroups"][number],
  fields: TopicFieldTexts,
  allowed: readonly string[]
): boolean {
  const effective = group.fields ? allowed.filter((f) => group.fields!.includes(f)) : allowed;
  if (effective.length === 0) return false;
  const haystacks = effective.flatMap((f) => fields[f as keyof TopicFieldTexts]).map(normalizeForMatch);
  const hit = (term: string) => haystacks.some((h) => h.includes(term));
  return group.allOf ? group.terms.every(hit) : group.terms.some(hit);
}

/**
 * Memory 単位の話題範囲判定。
 * - blocked：対象記録id一致（T0）、person-topic の主題記録、対象語の T1 一致（summary・keywords・人物名）。
 * - strip：対象語が T2 フィールド（content・quote）にのみ現れる、または人物対象の脇役登場
 *   （該当フィールド・mention だけを除き、本体は残す）。
 * - keep：対象に当たらない。
 */
export function topicMemoryDecision(memory: MemoryObject, plan: DeliveryWillPlan): "blocked" | "strip" | "keep" {
  const topic = plan.topic;
  if (!topic.hasTopicWill) return "keep";
  if (topic.recordIds.has(memory.id)) return "blocked";
  let strip = false;
  for (const person of topic.persons) {
    const role = topicPersonMemoryRole(memory, person);
    if (role === "none") continue;
    if (person.scope === "person-topic" && role === "thematic") return "blocked";
    strip = true; // 脇役登場・background：mention・relation 表示だけを除く
  }
  if (topic.termGroups.length > 0) {
    const fields = topicFieldTexts(memory);
    for (const group of topic.termGroups) {
      if (termGroupMatchesFields(group, fields, T1_FIELDS)) return "blocked";
      if (termGroupMatchesFields(group, fields, T2_FIELDS)) strip = true;
    }
  }
  return strip ? "strip" : "keep";
}

/** テキストが話題範囲の対象語（複合条件つき）または本人確認済み人物呼称を含むか（派生表示の最終検査）。
 * 言い換え・由来を持たない派生テキストは捕捉できない（保証限界）。 */
export function topicTextBlocked(text: string | undefined, plan: DeliveryWillPlan): boolean {
  if (!text || !plan.topic.hasTopicWill) return false;
  const normalized = normalizeForMatch(text);
  for (const group of plan.topic.termGroups) {
    const hit = (term: string) => normalized.includes(term);
    if (group.allOf ? group.terms.every(hit) : group.terms.some(hit)) return true;
  }
  for (const person of plan.topic.persons) {
    for (const name of person.confirmedNames) {
      const normalizedName = normalizeForMatch(name);
      if (normalizedName.length > 0 && normalized.includes(normalizedName)) return true;
    }
  }
  return false;
}

/** 形成側が消費する判定の束（段階4で各形成経路が同じ意味論で使う。2a では型と判定の提供まで）。 */
export interface WillJudgment {
  memoryDecision(memory: MemoryObject): "blocked" | "strip" | "keep";
  textBlocked(text: string | undefined): boolean;
  personMentionBlocked(mention: PersonMention): boolean;
}

export function willJudgmentFromPlan(plan: DeliveryWillPlan): WillJudgment {
  return {
    memoryDecision: (memory) => topicMemoryDecision(memory, plan),
    textBlocked: (text) => topicTextBlocked(text, plan) || textContainsBlockedClaim(text, plan),
    personMentionBlocked: (mention) =>
      plan.topic.persons.some((p) => topicPersonMentionMatches(mention, p)) ||
      householdPersonBlocked(plan, mention),
  };
}

/**
 * 進行中会話の履歴の配送ビュー：対象に当たる過去ターンを交換単位（user＋ai の対）で外す。
 * 保存済み履歴は書き換えない。欠落に印・注記・プレースホルダは付けない。
 * 最後のターン（現在の本人発言）は常に対象外。AI 応答だけが残って拒否済み内容を
 * 再投入する形も、話者対応が崩れる形も作らない。
 */
export function filterHistoryTurnsForDelivery<T extends { role: string; content: string }>(
  turns: readonly T[],
  plan: DeliveryWillPlan
): T[] {
  if (!plan.topic.hasTopicWill || turns.length === 0) return [...turns];
  const drop = new Set<number>();
  const lastIndex = turns.length - 1;
  for (let i = 0; i < lastIndex; i++) {
    if (!topicTextBlocked(turns[i].content, plan)) continue;
    drop.add(i);
    if (turns[i].role === "user" && i + 1 < lastIndex && turns[i + 1].role !== "user") drop.add(i + 1);
    if (turns[i].role !== "user" && i - 1 >= 0 && turns[i - 1].role === "user") drop.add(i - 1);
  }
  return turns.filter((_, i) => !drop.has(i));
}

/** 直前会話（終了済み）の最終検査：対象ターンを交換単位で外し、空ならセクション自体を出さない。 */
export function finalCheckRecentConversation(
  payload: RecentConversationPayload | null,
  plan: DeliveryWillPlan
): RecentConversationPayload | null {
  if (!payload || !plan.topic.hasTopicWill) return payload;
  const drop = new Set<number>();
  payload.turns.forEach((turn, i) => {
    if (!topicTextBlocked(turn.content, plan)) return;
    drop.add(i);
    if (turn.role === "user" && i + 1 < payload.turns.length && payload.turns[i + 1].role === "assistant") drop.add(i + 1);
    if (turn.role === "assistant" && i - 1 >= 0 && payload.turns[i - 1].role === "user") drop.add(i - 1);
  });
  const turns = payload.turns.filter((_, i) => !drop.has(i));
  return turns.length === 0 ? null : { ...payload, turns };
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
  // 人物表示・派生表示まで止めるのは明示拒否（refuse-profile）と撤回（retract）だけ。
  // 前提パネルの反映スイッチ（refuse-use）は前提 claim を外すところまでで、
  // 人物情報や通常の記憶には連動しない（2026-12-23 オーナー決定）。
  const personBlockingRecords = records.filter((r) => r.kind === "refuse-profile" || r.kind === "retract");
  const explicitBlockedClaims =
    personBlockingRecords.length === 0
      ? []
      : (() => {
          const explicitKeptIds = new Set(
            filterClaimsWithWillPlan(allClaims, prepareWillApplication(personBlockingRecords, allClaims)).map((c) => c.id)
          );
          return allClaims.filter((c) => !explicitKeptIds.has(c.id));
        })();
  const blockedRelations = new Set<PersonRelation>();
  const blockedHouseholdFacts: BlockedHouseholdFact[] = [];
  const addHouseholdTarget = (slot: string) => {
    const target = householdSlotTarget(slot);
    if (!target) return;
    if (!target.factKey) {
      // 旧形式の固定 slot は関係全体への拒否（意味を狭めない）
      blockedRelations.add(target.relation);
      return;
    }
    const fact: BlockedHouseholdFact = {
      relation: target.relation,
      householdRelation: target.householdRelation,
      factKey: target.factKey,
    };
    if (!blockedHouseholdFacts.some((f) => f.relation === fact.relation && f.factKey === fact.factKey)) {
      blockedHouseholdFacts.push(fact);
    }
  };
  for (const r of personBlockingRecords) {
    if (r.status !== "active" || !r.slot) continue;
    addHouseholdTarget(r.slot);
  }
  for (const c of explicitBlockedClaims) {
    // 記録に slot が無い経路でも、遮断 claim の実効 slot から対象人物を確定する
    // （旧形式 claim は言明の役割語で個別事実に読み替えるため、関係全体へは広げない）。
    addHouseholdTarget(effectiveProfileSlot(c));
  }
  // 保存済みの呼び方から対象人物の groupingKey を確定する（名前で束ねられた分も届かせる。
  // 呼び方が役割語でない人物は推測で含めない）。
  const blockedHouseholdPersonKeys = new Set<string>();
  if (blockedHouseholdFacts.length > 0) {
    for (const m of universeMemories) {
      for (const person of [...(m.personMentions ?? []), ...(m.personFactClaims ?? [])]) {
        const relation = person.relation ?? relationFromDisplayName(person.displayName);
        if (
          blockedHouseholdFacts.some(
            (fact) =>
              (relation === undefined || relation === fact.relation) &&
              householdFactMatchesName(fact, person.displayName)
          )
        ) {
          blockedHouseholdPersonKeys.add(person.groupingKey);
        }
      }
    }
  }
  // 話題範囲計画：有効な refuse-delivery のみ。暫定計画からは自動生成しない（§6）。
  const topicRecords = records.filter((r) => r.status === "active" && r.kind === "refuse-delivery");
  const topic: TopicWillPlan = {
    hasTopicWill: topicRecords.length > 0,
    persons: topicRecords
      .filter((r) => r.targetPerson)
      .map((r) => ({
        personKey: r.targetPerson!.personKey,
        confirmedNames: r.targetPerson!.confirmedNames ?? [],
        scope: r.targetPerson!.scope,
      })),
    termGroups: topicRecords
      .filter((r) => (r.targetTerms ?? []).length > 0)
      .map((r) => ({
        terms: (r.targetTerms ?? []).map(normalizeForMatch).filter((t) => t.length > 0),
        allOf: r.targetCondition?.allOf === true,
        ...(r.targetCondition?.fields ? { fields: r.targetCondition.fields } : {}),
      }))
      .filter((g) => g.terms.length > 0),
    recordIds: new Set(topicRecords.flatMap((r) => r.targetRecordIds ?? [])),
    blockedMemoryIds: new Set<string>(),
  };
  const plan: DeliveryWillPlan = {
    records,
    claimPlan,
    blockedClaimIds: new Set(blockedClaims.map((c) => c.id)),
    blockedRelations,
    blockedHouseholdFacts,
    blockedHouseholdPersonKeys,
    blockedClaimStatements: explicitBlockedClaims
      .map((c) => normalizeForMatch(c.statement))
      .filter((s) => s.length >= 4),
    hasActiveWill: records.some((r) => r.status === "active"),
    topic,
  };
  if (topic.hasTopicWill) {
    const blocked = new Set<string>();
    for (const m of universeMemories) {
      if (topicMemoryDecision(m, plan) === "blocked") blocked.add(m.id);
    }
    // 訂正した側が話題範囲で遮断される場合、訂正対象を今の理由として単独配送しない。
    // 訂正索引自体は濾過前の全体で計算される現行形を維持し、配送だけを止める。
    for (const m of universeMemories) {
      if (!blocked.has(m.id)) continue;
      for (const correction of m.corrections ?? []) blocked.add(correction.targetMemoryId);
    }
    plan.topic = { ...topic, blockedMemoryIds: blocked };
  }
  return plan;
}

/** テキストが明示拒否・撤回で遮断される claim の言明をそのまま含むか
 * （派生表示の最終検査。一般語 anchor 単独では判定しない。反映スイッチは対象外）。 */
export function textContainsBlockedClaim(text: string | undefined, plan: DeliveryWillPlan): boolean {
  if (!text || plan.blockedClaimStatements.length === 0) return false;
  const normalized = normalizeForMatch(text);
  return plan.blockedClaimStatements.some((s) => normalized.includes(s));
}

/** 派生テキストの最終検査用：明示拒否・撤回の遮断 claim 言明または話題範囲対象を含むか。 */
function blockedText(text: string | undefined, plan: DeliveryWillPlan): boolean {
  return textContainsBlockedClaim(text, plan) || topicTextBlocked(text, plan);
}

/**
 * 選定前のプール濾過ビュー。
 * 前提範囲：遮断 claim を除く。明示拒否・撤回では遮断関係の mention も除くが、
 * 反映スイッチ（refuse-use）では人物情報は通常どおり残す。本体は落とさない。
 * 話題範囲：全体遮断の Memory はプールから外す（裏口＝人物弧・訂正保証・Link・起点を
 * 一括して塞ぐ）。T2／脇役登場は該当フィールド・mention だけを除いたビューにする。
 * Link は端点の一方が遮断対象なら外す（linkReason 配送も追加配送もしない）。
 * 訂正リンクは保持する：訂正索引は濾過前の関係で計算され、訂正前の情報が
 * 現在の事実として復活しないための材料になる。ただし訂正した側が話題範囲で
 * 遮断される記録の訂正対象は、単独配送を避けるため計画側で遮断集合に入っている。
 * 変更が無い Memory は同一参照を返す。保存データは書き換えない。
 */
export function memoryPoolDeliveryView(
  memories: readonly MemoryObject[],
  plan: DeliveryWillPlan
): MemoryObject[] {
  if (!plan.hasActiveWill) return [...memories];
  const out: MemoryObject[] = [];
  for (const m of memories) {
    if (plan.topic.hasTopicWill && (plan.topic.blockedMemoryIds.has(m.id) || topicMemoryDecision(m, plan) === "blocked")) {
      continue;
    }
    const claims = m.profileClaims;
    const keptClaims = claims?.filter(
      (c) => !plan.blockedClaimIds.has(c.id) && !topicTextBlocked(c.statement, plan)
    );
    const mentions = m.personMentions;
    const keptMentions = mentions?.filter(
      (p) =>
        !householdPersonBlocked(plan, p) &&
        !plan.topic.persons.some((person) => topicPersonMentionMatches(p, person))
    );
    // 人物基本事実シート v1：背景材料である基本事実は、person-background／person-topicの
    // 人物対象と、明示拒否・撤回で遮断された関係についてはプールから外す（mentionと同じ扱い。
    // 遮断時は渡さない、fail-closed）。反映スイッチでは外さない。
    const factClaims = m.personFactClaims;
    const keptFactClaims = factClaims?.filter(
      (c) =>
        !householdPersonBlocked(plan, c) &&
        !plan.topic.persons.some(
          (person) =>
            c.groupingKey === person.personKey ||
            person.confirmedNames.some((n) => normalizeForMatch(n) === normalizeForMatch(c.displayName))
        )
    );
    const links = m.links;
    const keptLinks = links?.filter(
      (l) =>
        !textContainsBlockedClaim(l.reason, plan) &&
        !topicTextBlocked(l.reason, plan) &&
        !plan.topic.blockedMemoryIds.has(l.sourceId) &&
        !plan.topic.blockedMemoryIds.has(l.targetId)
    );
    // T2：content・quote にのみ対象語が現れる場合は該当フィールドだけを除く
    let content = m.content;
    let evidenceQuotes = m.evidenceQuotes;
    let topicEvents = m.topicEvents;
    if (plan.topic.hasTopicWill && topicMemoryDecision(m, plan) === "strip") {
      const fields = topicFieldTexts(m);
      const fieldHit = (field: string) =>
        plan.topic.termGroups.some((g) => termGroupMatchesFields(g, fields, [field]));
      if (fieldHit("content")) content = "";
      if (evidenceQuotes && fieldHit("quote")) evidenceQuotes = evidenceQuotes.filter((q) => !topicTextBlocked(q, plan));
      if (topicEvents && fieldHit("quote")) topicEvents = topicEvents.filter((e) => !topicTextBlocked(e.quote, plan));
    }
    const claimsChanged = claims !== undefined && keptClaims !== undefined && keptClaims.length !== claims.length;
    const mentionsChanged = mentions !== undefined && keptMentions !== undefined && keptMentions.length !== mentions.length;
    const factClaimsChanged = factClaims !== undefined && keptFactClaims !== undefined && keptFactClaims.length !== factClaims.length;
    const linksChanged = links !== undefined && keptLinks !== undefined && keptLinks.length !== links.length;
    const contentChanged = content !== m.content;
    const quotesChanged = evidenceQuotes !== m.evidenceQuotes && (evidenceQuotes?.length ?? 0) !== (m.evidenceQuotes?.length ?? 0);
    const eventsChanged = topicEvents !== m.topicEvents && (topicEvents?.length ?? 0) !== (m.topicEvents?.length ?? 0);
    if (!claimsChanged && !mentionsChanged && !factClaimsChanged && !linksChanged && !contentChanged && !quotesChanged && !eventsChanged) {
      out.push(m);
      continue;
    }
    out.push({
      ...m,
      ...(claimsChanged ? { profileClaims: keptClaims } : {}),
      ...(mentionsChanged ? { personMentions: keptMentions } : {}),
      ...(factClaimsChanged ? { personFactClaims: keptFactClaims } : {}),
      ...(linksChanged ? { links: keptLinks } : {}),
      ...(contentChanged ? { content } : {}),
      ...(quotesChanged ? { evidenceQuotes } : {}),
      ...(eventsChanged ? { topicEvents } : {}),
    });
  }
  return out;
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
    if (plan.topic.blockedMemoryIds.has(m.id)) continue;
    if (blockedText(m.summary, plan)) continue;
    if (m.keywords.some((k) => topicTextBlocked(k, plan))) continue;
    if (m.correctionNote && blockedText(m.correctionNote.quote, plan)) continue;
    let next = m;
    if (blockedText(m.quote, plan)) next = { ...next, quote: undefined };
    if (blockedText(m.linkReason, plan)) next = { ...next, linkReason: undefined };
    if (m.persons && m.persons.some((name) => topicTextBlocked(name, plan))) {
      next = { ...next, persons: m.persons.filter((name) => !topicTextBlocked(name, plan)) };
    }
    out.push(next);
  }
  return out;
}

/**
 * 人物ビューの最終検査：明示拒否・撤回の遮断関係の relation 表示を外す（人物自体・別話題の記録は落とさない）。
 * 人物基本事実（basicFacts）は背景材料として、遮断関係に当たる場合と、明示拒否・撤回の遮断 claim の言明・
 * 話題範囲対象を含む場合に外す。話題範囲の人物対象はビューごと外れる（上のfilter）。
 */
export function finalCheckPersonViews(views: readonly PersonView[] | null, plan: DeliveryWillPlan): PersonView[] | null {
  if (!views || !plan.hasActiveWill) return views ? [...views] : views;
  return views
    .filter(
      (v) =>
        !plan.topic.persons.some(
          (person) =>
            v.groupingKey === person.personKey ||
            person.confirmedNames.some((n) => normalizeForMatch(n) === normalizeForMatch(v.displayName))
        )
    )
    .map((v) => {
      const memoryIds = v.memoryIds.filter((id) => !plan.topic.blockedMemoryIds.has(id));
      const personBlocked = householdPersonBlocked(plan, v);
      const relation = personBlocked ? undefined : v.relation;
      const basicFacts =
        v.basicFacts && !personBlocked
          ? v.basicFacts.filter((line) => !blockedText(line, plan))
          : undefined;
      return {
        ...v,
        memoryIds,
        ...(relation !== v.relation ? { relation } : {}),
        ...(basicFacts !== v.basicFacts ? { basicFacts: basicFacts && basicFacts.length > 0 ? basicFacts : undefined } : {}),
      };
    });
}

const RELATION_LABEL: Record<string, PersonRelation> = {
  配偶者: "spouse",
  子ども: "child",
  子供: "child",
  親: "parent",
  兄弟姉妹: "sibling",
  ペット: "pet",
};

/** PersonContext の最終検査：明示拒否・撤回の遮断関係の表示と、その遮断 claim の言明を含む文を落とす。 */
export function finalCheckPersonContexts(contexts: readonly PersonContext[], plan: DeliveryWillPlan): PersonContext[] {
  if (!plan.hasActiveWill) return [...contexts];
  const cleanText = <T extends { text: string }>(items: readonly T[]): T[] =>
    items.filter((i) => !blockedText(i.text, plan));
  return contexts
    .filter(
      (c) =>
        !plan.topic.persons.some(
          (person) =>
            c.key === person.personKey ||
            c.names.some((name) => person.confirmedNames.some((n) => normalizeForMatch(n) === normalizeForMatch(name)))
        )
    )
    .map((c) => {
    const relationBlocked =
      c.relation !== undefined &&
      (householdPersonBlocked(plan, {
        groupingKey: c.key,
        names: c.names,
        relation: RELATION_LABEL[c.relation.label],
      }) ||
        blockedText(c.relation.basis?.text, plan));
    return {
      ...c,
      ...(relationBlocked ? { relation: undefined } : {}),
      conclusions: c.conclusions
        .filter((x) => !blockedText(x.statement.text, plan))
        .map((x) => ({ ...x, reasons: cleanText(x.reasons), aiReadings: cleanText(x.aiReadings) })),
      plans: c.plans
        .filter((x) => !blockedText(x.plan.text, plan))
        .map((x) => (x.outcome && blockedText(x.outcome.text, plan) ? { ...x, outcome: undefined } : x)),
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
    .map((t) => ({ ...t, events: t.events.filter((e) => !blockedText(e.quote, plan)) }))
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
    if (blockedText(c.theme, plan)) continue;
    const state = { ...c.state };
    if (blockedText(state.basisSummary, plan)) {
      delete state.basisSummary;
      delete state.basisMemoryId;
    }
    if (state.earlier) state.earlier = state.earlier.filter((e) => !blockedText(e.summary, plan));
    const timeline = c.timeline.filter((p) => !blockedText(p.summary, plan));
    const items = c.items.filter(
      (i) => !blockedText(i.statement, plan) && !blockedText(i.situationNote, plan)
    );
    const corrections = c.corrections?.filter(
      (x) => !blockedText(x.userQuote, plan) && !blockedText(x.aboutReading, plan)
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
    .map((c) => ({ ...c, memories: c.memories.filter((m) => !blockedText(m.summary, plan)) }))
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
  if (plan.topic.blockedMemoryIds.has(memory.id) || topicMemoryDecision(memory, plan) === "blocked") return true;
  return (
    blockedText(memory.summary, plan) ||
    blockedText(memory.content, plan) ||
    (memory.evidenceQuotes ?? []).some((q) => blockedText(q, plan))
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
      !blockedText(r.summary, plan) &&
      !blockedText(r.detail, plan) &&
      !r.evidenceQuotes.some((q) => blockedText(q, plan))
  );
  const dropped = context.results.length - results.length;
  if (dropped === 0) return context;
  return { ...context, results, total: Math.max(results.length, context.total - dropped) };
}

/** 広域想起の最終検査：遮断話題・遮断言明を含む代表要約の行を落とす。件数・期間は選定前プール濾過で既に除外済み。 */
export function finalCheckBroadRecall(
  context: BroadRecallContext | null,
  plan: DeliveryWillPlan
): BroadRecallContext | null {
  if (!context || !plan.hasActiveWill) return context;
  const topics = context.topics.filter(
    (t) => !topicTextBlocked(t.keyword, plan) && !blockedText(t.keyword, plan) && !blockedText(t.representativeSummary, plan)
      // 集約候補の構成語も遮断対象なら候補ごと落とす（構成語経由の漏れを作らない）。
      && !(t.memberKeywords ?? []).some((name) => topicTextBlocked(name, plan) || blockedText(name, plan))
  );
  if (topics.length === context.topics.length) return context;
  const removed = context.topics.length - topics.length;
  return {
    ...context,
    topics,
    ...(context.overview ? { overview: { ...context.overview, candidateCount: Math.max(topics.length, context.overview.candidateCount - removed), presentedTo: context.overview.presentedFrom ? context.overview.presentedFrom + topics.length - 1 : 0, hasMore: context.overview.candidateCount - removed > context.overview.presentedFrom + topics.length - 1 } } : {}),
  };
}


/**
 * 直近ノートの選定前除外：本文全文が遮断 claim の言明・話題範囲の対象語を含む
 * ノートは、抜粋を切る前に外す（上限を超える遮断言明が抜粋の切り捨てで
 * 最終検査の完全一致をすり抜けないため。広域想起の代表選定と同じ作法）。
 */
export function recentNoteContentBlocked(content: string, plan: DeliveryWillPlan): boolean {
  if (!plan.hasActiveWill) return false;
  return blockedText(content, plan);
}

/** 直近ノートの最終検査（選定前除外の二重防御）：遮断言明を含む抜粋を落とす。 */
export function finalCheckRecentNotes(
  context: RecentNotesContext | null,
  plan: DeliveryWillPlan
): RecentNotesContext | null {
  if (!context || !plan.hasActiveWill) return context;
  const notes = context.notes.filter((n) => !blockedText(n.excerpt, plan));
  if (notes.length === 0) return null;
  return notes.length === context.notes.length ? context : { ...context, notes };
}

/** 集計の最終検査：対象語そのもののキーワード行を落とす。件数は選定前プール濾過で既に除外済み。 */
export function finalCheckMemoryAnalytics(
  context: MemoryAnalyticsContext | null,
  plan: DeliveryWillPlan
): MemoryAnalyticsContext | null {
  if (!context || !plan.topic.hasTopicWill) return context;
  const results = context.results.filter((r) => !topicTextBlocked(r.keyword, plan));
  return results.length === context.results.length ? context : { ...context, results };
}
