/**
 * ラインC段階3・4 共有基盤（C3-0、設計凍結 2026-12-14 §7.2）。
 *
 * ここに置くのは経路横断の「分類・再評価・写像の型」だけである。
 * - 経路ごとの判定・配線（PersonContext 文単位、Synthesis 配送、Capture 関連 等）は
 *   後続スライス（C3-1〜C4-4）がこの基盤を消費して実装する。本モジュールは
 *   どの製品経路からもまだ呼ばれない（作成有効化・理解形成有効化を含まない）。
 * - 判定の意味論は単一基盤のまま：話題範囲・前提範囲の判定は
 *   `willDelivery.ts` の共通計画（DeliveryWillPlan）と `willJudgmentFromPlan`
 *   からのみ導出し、ここで照合規則を再実装しない。
 * - 削除（missing-evidence）／意思遮断（will-blocked-evidence）／解決不能
 *   （unresolvable-evidence）を全経路で区別する（設計 §0.4）。遮断を欠落として
 *   扱って再生成・再取得・再形成で迂回しない。解除で戻るのは遮断のみ。
 * - fail-closed：解決できない根拠・未知の状態は「使える」に倒さない。
 *   意思が読めない間は過去文脈の配送と形成・更新を止め、現在の会話は続ける。
 * - 保存データは書き換えない。ここでの評価は毎回計算するビューであり、
 *   文面の書き換え・置換文・注記・プレースホルダを作らない。
 * - 内容示唆なし：分類結果は理由コードと件数・id 集合のみを持ち、
 *   対象語・対象の内訳を持たない。
 */
import {
  willJudgmentFromPlan,
  willReadStateIsFailClosed,
  type DeliveryWillPlan,
  type WillReadState,
} from "./willDelivery";
import type { MemoryObject } from "./types";

// ---------------------------------------------------------------------------
// 根拠喪失の理由分類（段階3・4 共通。Synthesis 生成／配送が共有する）
// ---------------------------------------------------------------------------

/**
 * 根拠が使えない理由。`will-blocked-evidence` は本スライスで新設する分類で、
 * 既存の `missing-evidence`（synthesisModel の UnusableReason、削除による欠落）と
 * 混同しない。解除で戻るのは will-blocked のみである。
 */
export type EvidenceLossReason =
  | "will-blocked-evidence"
  | "missing-evidence"
  | "unresolvable-evidence";

/** 根拠1件の解決状態。呼び出し側（経路）が保存層の解決結果をこの形で渡す。 */
export type EvidenceResolution =
  /** 記録が存在する。遮断判定は共通計画で行う。 */
  | { status: "present"; memory: MemoryObject }
  /** 削除済み（tombstone／欠落として確定）。解除では戻らない。 */
  | { status: "deleted" }
  /** 解決不能（由来不明・検証不能・未知の状態）。fail-closed に倒す。 */
  | { status: "unresolvable" };

export type EvidenceClass =
  | { kind: "usable"; id: string; stripped: boolean }
  | { kind: "lost"; id: string; reason: EvidenceLossReason };

/**
 * 根拠1件を分類する。未知の status は型の外から来ても unresolvable に倒す
 * （検証不能は fail-closed。設計 §0.6）。
 * strip（T2・脇役登場）は本体が残るため usable とし、stripped で区別する。
 * ただし遮断 claim の言明を含む等の派生文面検査は別途 `evaluateDerivedUnit` で行う。
 */
export function classifyEvidence(
  id: string,
  resolution: EvidenceResolution,
  plan: DeliveryWillPlan
): EvidenceClass {
  switch (resolution.status) {
    case "deleted":
      return { kind: "lost", id, reason: "missing-evidence" };
    case "present": {
      const decision = willJudgmentFromPlan(plan).memoryDecision(resolution.memory);
      if (decision === "blocked") return { kind: "lost", id, reason: "will-blocked-evidence" };
      return { kind: "usable", id, stripped: decision === "strip" };
    }
    case "unresolvable":
    default:
      return { kind: "lost", id, reason: "unresolvable-evidence" };
  }
}

// ---------------------------------------------------------------------------
// 根拠の再評価（保持主張・仮説・派生単位が共通で使う）
// ---------------------------------------------------------------------------

export interface GroundsReevaluation {
  /**
   * - supported：使える根拠が残る（喪失が混ざる場合は reasons に残る）
   * - unsupported：根拠はあったが全て使えない（再生成で迂回しない）
   * - no-grounds：根拠由来を持たない（旧仮説等。扱いは呼び出し側の凍結規則）
   * - unresolvable：使える根拠が無く、解決不能が含まれる（fail-closed）
   */
  outcome: "supported" | "unsupported" | "no-grounds" | "unresolvable";
  usableIds: string[];
  /** strip で一部フィールドを除いた上で使える根拠。 */
  strippedIds: string[];
  lost: Array<{ id: string; reason: EvidenceLossReason }>;
  /** 喪失理由の集合（重複なし）。 */
  reasons: EvidenceLossReason[];
  /** 主理由（表示・墓標の主理由導出用。制約自体は全て同時に効く）。 */
  primaryReason?: EvidenceLossReason;
  /** 意思解除だけで戻りうるか。喪失が will-blocked のみの場合だけ true。 */
  restorableByRelease: boolean;
  counts: { total: number; usable: number; willBlocked: number; missing: number; unresolvable: number };
}

const REASON_PRIORITY: Record<EvidenceLossReason, number> = {
  // 主理由の導出順のみ。優先順位で他の制約を消さない（候補B v2 §12.2）。
  "unresolvable-evidence": 3,
  "missing-evidence": 2,
  "will-blocked-evidence": 1,
};

/**
 * 根拠 id 集合を再評価する。`resolve` は保存層の解決を担う経路側の関数で、
 * 解決できない id は unresolvable を返すこと（欠落と混同しない）。
 * 同じ id の重複は1件として数える。入力順は usable／lost の順序に保つ。
 */
export function reevaluateGrounds(
  evidenceIds: readonly string[],
  resolve: (id: string) => EvidenceResolution,
  plan: DeliveryWillPlan
): GroundsReevaluation {
  const ids = [...new Set(evidenceIds)];
  const usableIds: string[] = [];
  const strippedIds: string[] = [];
  const lost: GroundsReevaluation["lost"] = [];
  for (const id of ids) {
    const classified = classifyEvidence(id, resolve(id), plan);
    if (classified.kind === "usable") {
      usableIds.push(id);
      if (classified.stripped) strippedIds.push(id);
    } else {
      lost.push({ id, reason: classified.reason });
    }
  }
  const reasons = [...new Set(lost.map((l) => l.reason))];
  const primaryReason = reasons.length
    ? [...reasons].sort((a, b) => REASON_PRIORITY[b] - REASON_PRIORITY[a])[0]
    : undefined;
  const outcome: GroundsReevaluation["outcome"] =
    ids.length === 0
      ? "no-grounds"
      : usableIds.length > 0
        ? "supported"
        : reasons.includes("unresolvable-evidence")
          ? "unresolvable"
          : "unsupported";
  return {
    outcome,
    usableIds,
    strippedIds,
    lost,
    reasons,
    ...(primaryReason ? { primaryReason } : {}),
    restorableByRelease:
      lost.length > 0 && usableIds.length === 0 && reasons.every((r) => r === "will-blocked-evidence"),
    counts: {
      total: ids.length,
      usable: usableIds.length,
      willBlocked: lost.filter((l) => l.reason === "will-blocked-evidence").length,
      missing: lost.filter((l) => l.reason === "missing-evidence").length,
      unresolvable: lost.filter((l) => l.reason === "unresolvable-evidence").length,
    },
  };
}

/**
 * 根拠由来を持たない旧仮説・旧派生の扱い（凍結 §1.2）：
 * 話題範囲の意思が有効な間は安全側で配送・保持しない。文面照合のみで許さない。
 * 話題範囲記録が無い間は現行どおり（前提範囲のみでは段階1の挙動と同一）。
 */
export function legacyNoGroundsWithheld(plan: DeliveryWillPlan): boolean {
  return plan.topic.hasTopicWill;
}

// ---------------------------------------------------------------------------
// 派生単位の評価（根拠＋文面。文面は書き換えず、落とすだけ）
// ---------------------------------------------------------------------------

export type DerivedUnitBlockReason = EvidenceLossReason | "blocked-text" | "no-grounds-withheld";

export interface DerivedUnitEvaluation {
  /** その文面のまま配送・保持してよいか。 */
  usable: boolean;
  grounds: GroundsReevaluation;
  /** 文面自体が遮断内容（対象語・人物呼称・遮断 claim 言明）を含むか。 */
  textBlocked: boolean;
  blockReasons: DerivedUnitBlockReason[];
}

/**
 * 仮説・保持主張・生成文などの派生単位を、根拠再評価と文面最終検査の両方で評価する。
 * 根拠が一部遮断されても、残りの根拠で支持が成立し文面が清潔なら使える（誤遮断対照）。
 * 文面に遮断内容が含まれる場合は、その文面のまま使わず不使用に倒す
 * （遮断材料なしの再形成は形成側の仕事であり、ここで文面を書き換えない）。
 */
export function evaluateDerivedUnit(
  unit: { statement: string; evidenceIds: readonly string[] },
  resolve: (id: string) => EvidenceResolution,
  plan: DeliveryWillPlan
): DerivedUnitEvaluation {
  const grounds = reevaluateGrounds(unit.evidenceIds, resolve, plan);
  const textBlocked = willJudgmentFromPlan(plan).textBlocked(unit.statement);
  const blockReasons: DerivedUnitBlockReason[] = [...grounds.reasons];
  if (textBlocked) blockReasons.push("blocked-text");
  if (grounds.outcome === "no-grounds" && legacyNoGroundsWithheld(plan)) {
    blockReasons.push("no-grounds-withheld");
  }
  const usable =
    !textBlocked &&
    (grounds.outcome === "supported" ||
      (grounds.outcome === "no-grounds" && !legacyNoGroundsWithheld(plan)));
  return { usable, grounds, textBlocked, blockReasons };
}

// ---------------------------------------------------------------------------
// 制約集合（訂正・撤回・tombstone・遮断の同時適用）
// ---------------------------------------------------------------------------

/**
 * 1つの単位・主張にかかる制約の種類。複数同時に効き、優先順位は
 * 主理由の導出にのみ使う。撤回（retract）は訂正・遮断と重なっても勝ち、
 * 意思解除で撤回済み・削除済みは戻らない（設計 §0.4・§0.5）。
 */
export type WillConstraintKind =
  | "will-blocked"
  | "deleted"
  | "retracted"
  | "correction-superseded"
  | "unresolvable";

export interface ConstraintEvaluation {
  /** 効いている制約の集合（重複なし、入力順）。 */
  active: WillConstraintKind[];
  primary?: WillConstraintKind;
  /** 制約が無く使えるか。未知の制約種別は unresolvable として数える。 */
  usable: boolean;
  /** 意思解除だけで戻りうるか（制約が will-blocked のみの場合だけ）。 */
  restorableByRelease: boolean;
}

const CONSTRAINT_PRIORITY: Record<WillConstraintKind, number> = {
  retracted: 5,
  deleted: 4,
  unresolvable: 3,
  "correction-superseded": 2,
  "will-blocked": 1,
};

const KNOWN_CONSTRAINTS: readonly string[] = [
  "will-blocked",
  "deleted",
  "retracted",
  "correction-superseded",
  "unresolvable",
];

export function evaluateConstraints(
  constraints: readonly WillConstraintKind[]
): ConstraintEvaluation {
  const normalized = constraints.map((c) =>
    KNOWN_CONSTRAINTS.includes(c) ? c : ("unresolvable" as WillConstraintKind)
  );
  const active = [...new Set(normalized)];
  const primary = active.length
    ? [...active].sort((a, b) => CONSTRAINT_PRIORITY[b] - CONSTRAINT_PRIORITY[a])[0]
    : undefined;
  return {
    active,
    ...(primary ? { primary } : {}),
    usable: active.length === 0,
    restorableByRelease: active.length === 1 && active[0] === "will-blocked",
  };
}

/** 訂正の組の形（訂正索引は濾過前の全体で計算し、配送・形成だけを濾過する）。 */
export interface CorrectionPairShape {
  correctingId: string;
  targetId: string;
  /** 訂正した側が意思遮断されるか。 */
  correctingBlocked: boolean;
  /** 訂正した側が撤回・削除されているか（訂正の根拠自体が失効）。 */
  correctingRetractedOrDeleted?: boolean;
}

export interface CorrectionPairEvaluation {
  /**
   * 訂正対象を「今の理由・現在の事実」として単独配送・単独根拠化してよいか。
   * 訂正した側が遮断・失効する場合は、注記を出さず対象を単独で出さない
   * （訂正前の解釈を現在の理由として復活させない。設計 §0.5）。
   */
  targetStandaloneUsable: boolean;
  /** 訂正注記を付けてよいか（訂正した側が使える場合のみ）。 */
  correctionNoteUsable: boolean;
}

export function evaluateCorrectionPair(pair: CorrectionPairShape): CorrectionPairEvaluation {
  const correctingUsable = !pair.correctingBlocked && !pair.correctingRetractedOrDeleted;
  return {
    targetStandaloneUsable: correctingUsable,
    correctionNoteUsable: correctingUsable,
  };
}

// ---------------------------------------------------------------------------
// fail-closed ゲート（4状態の区別を経路側へ渡す形）
// ---------------------------------------------------------------------------

export interface FoundationGate {
  /** 過去文脈の配送（既定OFF経路含む）。 */
  pastContextDelivery: "allow" | "withhold";
  /** 形成・更新・生成（保持形成物を作るもの）。 */
  formation: "allow" | "withhold";
  /** 現在の会話と通常保存は止めない。 */
  currentConversation: "allow";
}

export function foundationGate(state: WillReadState): FoundationGate {
  const failClosed = willReadStateIsFailClosed(state);
  return {
    pastContextDelivery: failClosed ? "withhold" : "allow",
    formation: failClosed ? "withhold" : "allow",
    currentConversation: "allow",
  };
}

// ---------------------------------------------------------------------------
// 経路別写像の型（後続スライスが実装する写像の契約。ここでは配線しない）
// ---------------------------------------------------------------------------

/** 段階3・4 の経路。export は保持契約のため計画で濾過しない（凍結 §1.5）。 */
export type WillPathId =
  | "person-context"
  | "synthesis-delivery"
  | "timeline-event"
  | "revisit"
  | "export"
  | "capture-related"
  | "reflection"
  | "synthesis-generation"
  | "record-formation"
  | "understanding-gate";

/** 経路が判定結果を自経路の単位へ写した結果。置換文・注記は作らない。 */
export type PathMappingAction =
  | "keep"
  | "drop-unit"
  | "strip-fields"
  | "withhold-section"
  | "exclude-candidate";

export interface PathMappingResult {
  action: PathMappingAction;
  reasons: DerivedUnitBlockReason[];
}

/**
 * 経路別写像の契約：経路側が持ってよいのは「判定結果を自経路の単位
 * （文・仮説・候補・材料集合）へどう写すか」だけであり、意味論の異なる
 * 判定を再実装しない（設計 §0.1）。二重ゲート（選定前プール濾過＋
 * 配送・保存直前の最終検査）、形成側は三点門とする（§0.2）。
 */
export interface WillPathMapping<Unit> {
  path: WillPathId;
  /** 選定前プール濾過：遮断対象が枠を消費しない形で候補集合を絞る。 */
  poolFilter(units: readonly Unit[], plan: DeliveryWillPlan): Unit[];
  /** 配送・保存直前の最終検査：派生テキストの漏れを落とすだけ。 */
  finalCheck(unit: Unit, plan: DeliveryWillPlan): PathMappingResult;
}

/** 各経路の門の形（実装スライスの割り当て表。挙動そのものではない）。 */
export const WILL_PATH_GATES: Record<
  WillPathId,
  { gate: "double" | "triple" | "export-contract"; slice: string }
> = {
  "person-context": { gate: "double", slice: "C3-1" },
  "synthesis-delivery": { gate: "double", slice: "C3-2" },
  "timeline-event": { gate: "double", slice: "C3-1" },
  revisit: { gate: "double", slice: "C3-2" },
  export: { gate: "export-contract", slice: "C3-3" },
  "capture-related": { gate: "triple", slice: "C4-1" },
  reflection: { gate: "triple", slice: "C4-2" },
  "synthesis-generation": { gate: "triple", slice: "C4-2" },
  "record-formation": { gate: "triple", slice: "C4-3" },
  "understanding-gate": { gate: "triple", slice: "C4-4" },
};
