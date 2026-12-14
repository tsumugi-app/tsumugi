/**
 * ラインC段階4 C4-4：理解形成（候補B v2）が消費する門（設計凍結 2026-12-14 §2.5）。
 *
 * ここに置くのは共通基盤側の三点門の関数とフィクスチャだけである。
 * 理解形成の製品有効化・製品会話への配線は含まない（有効化は別判断。
 * 段階4着地が自動的に有効化を意味しない）。どの製品経路からもまだ呼ばれない。
 *
 * 三点門（入力プール濾過＋形成後検査＋保存時チェック）を共通計画
 * （DeliveryWillPlan）と共有基盤（willFoundation）の判定だけで構成し、
 * 理解形成内部に同等ガードを二重実装しない（凍結 §2.5：ラインC単一基盤）。
 * 経路固有の照合規則は再実装しない。
 *
 * 凍結規則：
 * - 入力プール：遮断 claim・claim 由来表示・対応する人物関係表示、話題範囲
 *   T0/T1 一致材料を形成入力に入れない。暫定計画が有効な範囲の材料も
 *   根拠に数えない（計画に含まれる形で渡される前提）。形成入力は許可リスト
 *   方式とし、墓標・変更ログ・失効主張を入力に再投入しない。
 * - 形成後検査：候補主張が拒否された前提を本人の前提として主張する形を
 *   決定的検査（claim グループ照合、対象 slot 照合、遮断文字列の最終検査）で
 *   止める。言い換え迂回は文字列照合で捕まえられない限界を明記する。
 * - 保存時チェック：Capture 保存時チェックと同じ意味論（同じ判定関数）を
 *   理解形成の保存時にも適用する。
 * - 根拠の後発遮断：残りの根拠で支持を再評価する。支持されなければ
 *   will-stop で墓標化する。墓標は主張文・派生物を持たず、根拠 id 保持は
 *   意思の種類ごとの上限に従う（前提・話題範囲の拒否では保持せず、
 *   事実撤回でのみ保持する。候補B v2 §12.1）。支持が残っても主張文に
 *   遮断内容が含まれればその文面のまま保持・配送せず、遮断材料なしで
 *   再形成し旧文面は墓標化で消える。
 * - 複数の制約は制約集合として同時に適用し、優先順位は主理由の導出にのみ
 *   使う。解除で戻るのは will-blocked のみ（撤回・削除は戻らない）。
 * - fail-closed：意思が読めない間は形成・更新を止める。現在の会話は続ける。
 * - 内容示唆なし：結果は理由コード・件数・id 集合のみを持ち、対象の内訳を
 *   持たない。保存データは書き換えない。
 */
import {
  willJudgmentFromPlan,
  type DeliveryWillPlan,
  type WillReadState,
} from "./willDelivery";
import { filterClaimsWithWillPlan } from "./profileWill";
import {
  classifyEvidence,
  evaluateConstraints,
  evaluateDerivedUnit,
  foundationGate,
  type ConstraintEvaluation,
  type DerivedUnitEvaluation,
  type EvidenceResolution,
  type GroundsReevaluation,
  type WillConstraintKind,
} from "./willFoundation";
import type { MemoryObject, PersonMention, ProfileClaim } from "./types";

// ---------------------------------------------------------------------------
// 門1：入力プール濾過（許可リスト方式）
// ---------------------------------------------------------------------------

/** 形成入力の候補。許可リスト外（墓標・変更ログ・失効主張）は再投入しない。 */
export type UnderstandingInputEntry =
  | { kind: "memory"; memory: MemoryObject }
  | { kind: "claim"; claim: ProfileClaim }
  | { kind: "tombstone"; id: string }
  | { kind: "change-log"; id: string }
  | { kind: "expired-claim"; id: string };

export interface UnderstandingInputPool {
  memories: MemoryObject[];
  strippedMemoryIds: string[];
  claims: ProfileClaim[];
  /** 人物関係表示として使える mention（遮断 claim 対応の関係表示を除く）。 */
  mentions: PersonMention[];
  dropped: Array<{
    id: string;
    reason: "will-blocked-evidence" | "blocked-claim" | "blocked-mention" | "not-allowlisted" | "will-unreadable";
  }>;
}

/**
 * 理解形成の入力プール。遮断材料は材料枠を消費せず、根拠に数えない。
 * 意思が読めない間は形成入力を一切渡さない（fail-closed）。
 */
export function filterUnderstandingInputPool(
  entries: readonly UnderstandingInputEntry[],
  mentions: readonly PersonMention[],
  plan: DeliveryWillPlan,
  willState?: WillReadState
): UnderstandingInputPool {
  const dropped: UnderstandingInputPool["dropped"] = [];
  if (willState && foundationGate(willState).formation === "withhold") {
    for (const entry of entries) {
      dropped.push({
        id: entry.kind === "memory" ? entry.memory.id : entry.kind === "claim" ? entry.claim.id : entry.id,
        reason: "will-unreadable",
      });
    }
    return { memories: [], strippedMemoryIds: [], claims: [], mentions: [], dropped };
  }

  const judgment = willJudgmentFromPlan(plan);
  const memories: MemoryObject[] = [];
  const strippedMemoryIds: string[] = [];
  const claimCandidates: ProfileClaim[] = [];
  for (const entry of entries) {
    if (entry.kind === "memory") {
      const classified = classifyEvidence(
        entry.memory.id,
        { status: "present", memory: entry.memory },
        plan
      );
      if (classified.kind === "usable") {
        memories.push(entry.memory);
        if (classified.stripped) strippedMemoryIds.push(entry.memory.id);
      } else {
        dropped.push({ id: entry.memory.id, reason: "will-blocked-evidence" });
      }
    } else if (entry.kind === "claim") {
      claimCandidates.push(entry.claim);
    } else {
      // 墓標・変更ログ・失効主張は形成入力に再投入しない（許可リスト方式）。
      dropped.push({ id: entry.id, reason: "not-allowlisted" });
    }
  }
  // claim グループ照合は共通計画（claimPlan）で行う。遮断 claim は入力に入れない。
  const claims = filterClaimsWithWillPlan(claimCandidates, plan.claimPlan);
  const keptClaimIds = new Set(claims.map((c) => c.id));
  for (const claim of claimCandidates) {
    if (!keptClaimIds.has(claim.id)) dropped.push({ id: claim.id, reason: "blocked-claim" });
  }

  const keptMentions: PersonMention[] = [];
  for (const mention of mentions) {
    if (judgment.personMentionBlocked(mention)) {
      dropped.push({ id: mention.groupingKey, reason: "blocked-mention" });
    } else {
      keptMentions.push(mention);
    }
  }
  return { memories, strippedMemoryIds, claims, mentions: keptMentions, dropped };
}

// ---------------------------------------------------------------------------
// 門2・門3：形成後検査＋保存時チェック
// ---------------------------------------------------------------------------

export interface UnderstandingCandidate {
  id: string;
  statement: string;
  /** 対象 slot（前提範囲の拒否 slot と一致すれば前提として主張させない）。 */
  slot?: string;
  evidenceIds: readonly string[];
  /** 根拠 claim の id 集合（claim グループ照合）。 */
  evidenceClaimIds?: readonly string[];
}

export type UnderstandingBlockReason =
  | "blocked-text"
  | "blocked-slot"
  | "blocked-claim-group"
  | "will-blocked-evidence"
  | "missing-evidence"
  | "unresolvable-evidence"
  | "no-grounds-withheld"
  | "will-unreadable";

export interface UnderstandingCandidateEvaluation {
  /** その文面・根拠のまま保持してよいか。 */
  allowed: boolean;
  derived: DerivedUnitEvaluation;
  blockReasons: UnderstandingBlockReason[];
}

/**
 * 候補主張の決定的検査。根拠再評価＋文面最終検査（共有基盤）に、
 * slot 照合と claim グループ照合を重ねる。言い換え迂回は捕捉できない。
 */
export function evaluateUnderstandingCandidate(
  candidate: UnderstandingCandidate,
  resolve: (id: string) => EvidenceResolution,
  plan: DeliveryWillPlan
): UnderstandingCandidateEvaluation {
  const derived = evaluateDerivedUnit(
    { statement: candidate.statement, evidenceIds: candidate.evidenceIds },
    resolve,
    plan
  );
  const blockReasons: UnderstandingBlockReason[] = [...derived.blockReasons];
  const slotBlocked =
    candidate.slot !== undefined &&
    plan.records.some(
      (r) => r.status === "active" && r.kind !== "refuse-delivery" && r.slot === candidate.slot
    );
  if (slotBlocked) blockReasons.push("blocked-slot");
  const claimGroupBlocked = (candidate.evidenceClaimIds ?? []).some((id) =>
    plan.blockedClaimIds.has(id)
  );
  if (claimGroupBlocked) blockReasons.push("blocked-claim-group");
  return {
    allowed: derived.usable && !slotBlocked && !claimGroupBlocked,
    derived,
    blockReasons: [...new Set(blockReasons)],
  };
}

/** 保存時チェック：形成後検査と同じ意味論を保存直前に適用し、読めない間は止める。 */
export function evaluateUnderstandingSave(
  candidate: UnderstandingCandidate,
  resolve: (id: string) => EvidenceResolution,
  plan: DeliveryWillPlan,
  willState?: WillReadState
): UnderstandingCandidateEvaluation {
  const evaluation = evaluateUnderstandingCandidate(candidate, resolve, plan);
  if (willState && foundationGate(willState).formation === "withhold") {
    return {
      ...evaluation,
      allowed: false,
      blockReasons: [...new Set([...evaluation.blockReasons, "will-unreadable" as const])],
    };
  }
  return evaluation;
}

// ---------------------------------------------------------------------------
// 根拠の後発遮断：再評価と will-stop 墓標
// ---------------------------------------------------------------------------

/** 墓標の根拠 id 保持上限を決める意思の種類（候補B v2 §12.1）。 */
export type WillStopKind = "premise-refusal" | "topic-refusal" | "retract" | "deleted" | "unresolvable";

export interface WillStopTombstone {
  kind: "will-stop";
  claimId: string;
  stopKind: WillStopKind;
  primaryReason?: string;
  /**
   * 根拠 id の保持は事実撤回でのみ許す。前提・話題範囲の拒否では保持しない
   * （遮断対象への参照自体を持ち出さない）。
   */
  groundsIds: string[];
  /** 主張文・派生物は持たない（型として存在しない）。 */
  derivatives: [];
}

export function willStopTombstone(input: {
  claimId: string;
  stopKind: WillStopKind;
  primaryReason?: string;
  evidenceIds: readonly string[];
}): WillStopTombstone {
  return {
    kind: "will-stop",
    claimId: input.claimId,
    stopKind: input.stopKind,
    ...(input.primaryReason ? { primaryReason: input.primaryReason } : {}),
    groundsIds: input.stopKind === "retract" ? [...new Set(input.evidenceIds)] : [],
    derivatives: [],
  };
}

export interface RetainedClaim {
  id: string;
  statement: string;
  slot?: string;
  evidenceIds: readonly string[];
  evidenceClaimIds?: readonly string[];
  /** 訂正・撤回・削除等の制約（遮断と同時に効く）。 */
  constraints?: readonly WillConstraintKind[];
  stopKind: WillStopKind;
}

export type RetainedClaimAction = "retain" | "reform-without-blocked-material" | "will-stop";

export interface RetainedClaimReevaluation {
  action: RetainedClaimAction;
  grounds: GroundsReevaluation;
  constraints: ConstraintEvaluation;
  textBlocked: boolean;
  /** will-stop / 再形成時の旧文面の墓標（retain では null）。主張文は含まない。 */
  tombstone: WillStopTombstone | null;
  /** 意思解除だけで戻りうるか（制約・根拠喪失が will-blocked のみの場合）。 */
  restorableByRelease: boolean;
}

/**
 * 保持主張の根拠が後から遮断・削除・撤回された場合の再評価。
 * - 支持が残り文面が清潔で制約が無ければ保持する（誤遮断対照）。
 * - 支持が残っても文面に遮断内容が含まれれば、その文面では保持・配送せず
 *   遮断材料なしの再形成に回し、旧文面は墓標化で消える。
 * - 支持されなければ will-stop 墓標化する。再生成で遮断材料を戻さない。
 */
export function reevaluateRetainedClaim(
  claim: RetainedClaim,
  resolve: (id: string) => EvidenceResolution,
  plan: DeliveryWillPlan
): RetainedClaimReevaluation {
  const candidate = evaluateUnderstandingCandidate(claim, resolve, plan);
  const grounds = candidate.derived.grounds;
  const constraints = evaluateConstraints(claim.constraints ?? []);
  const textBlocked = candidate.derived.textBlocked;
  const slotOrClaimBlocked = candidate.blockReasons.some(
    (r) => r === "blocked-slot" || r === "blocked-claim-group"
  );

  const restorableByRelease =
    (grounds.restorableByRelease || grounds.outcome === "supported") &&
    (constraints.active.length === 0 || constraints.restorableByRelease) &&
    !slotOrClaimBlocked;

  if (candidate.allowed && constraints.usable) {
    return { action: "retain", grounds, constraints, textBlocked, tombstone: null, restorableByRelease: false };
  }
  const primaryReason = constraints.primary ?? grounds.primaryReason ?? candidate.blockReasons[0];
  const tombstone = willStopTombstone({
    claimId: claim.id,
    stopKind: claim.stopKind,
    ...(primaryReason ? { primaryReason } : {}),
    evidenceIds: claim.evidenceIds,
  });
  // 支持が残る場合の文面遮断だけが再形成に回る。根拠喪失・制約・slot/claim
  // 遮断は will-stop（遮断材料なしでも同じ主張は作らない）。
  const reformable =
    grounds.outcome === "supported" && textBlocked && constraints.usable && !slotOrClaimBlocked;
  return {
    action: reformable ? "reform-without-blocked-material" : "will-stop",
    grounds,
    constraints,
    textBlocked,
    tombstone,
    restorableByRelease: reformable ? false : restorableByRelease && grounds.outcome !== "supported",
  };
}

// ---------------------------------------------------------------------------
// 三点門の合成（有効化配線は含まない）
// ---------------------------------------------------------------------------

export interface UnderstandingGateInput {
  entries: readonly UnderstandingInputEntry[];
  mentions: readonly PersonMention[];
  candidate: UnderstandingCandidate;
  resolve: (id: string) => EvidenceResolution;
  plan: DeliveryWillPlan;
  willState?: WillReadState;
}

export interface UnderstandingGateResult {
  pool: UnderstandingInputPool;
  postCheck: UnderstandingCandidateEvaluation;
  saveCheck: UnderstandingCandidateEvaluation;
  /** 形成・保存してよいか（読めない間は候補が清潔でも止める）。 */
  allowed: boolean;
  counts: { poolDropped: number };
}

export function evaluateUnderstandingGate(input: UnderstandingGateInput): UnderstandingGateResult {
  const pool = filterUnderstandingInputPool(input.entries, input.mentions, input.plan, input.willState);
  const postCheck = evaluateUnderstandingCandidate(input.candidate, input.resolve, input.plan);
  const saveCheck = evaluateUnderstandingSave(input.candidate, input.resolve, input.plan, input.willState);
  return {
    pool,
    postCheck,
    saveCheck,
    allowed: postCheck.allowed && saveCheck.allowed,
    counts: { poolDropped: pool.dropped.length },
  };
}
