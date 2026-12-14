/**
 * ラインC段階4 C4-4 理解形成の門のフィクスチャ。造語カナリアのみ、実データは使わない。
 * 製品経路からは import しない（門の関数と決定的テスト専用）。
 */
import { CLEAN_TEXT, PREMISE_CANARY, TOPIC_CANARY } from "./willFoundationFixtures";
import type { RetainedClaim, UnderstandingCandidate } from "./willUnderstandingGate";

/** 清潔な候補（誤遮断対照）。 */
export const CLEAN_CANDIDATE: UnderstandingCandidate = {
  id: "understanding-clean",
  statement: "週末は外で過ごすことが多い",
  evidenceIds: ["mem-clean"],
};

/** 文面に話題カナリアを含む候補（根拠が清潔でもその文面では保持しない）。 */
export const TOPIC_TEXT_CANDIDATE: UnderstandingCandidate = {
  id: "understanding-topic-text",
  statement: `${TOPIC_CANARY}への関心が強い`,
  evidenceIds: ["mem-clean"],
};

/** 拒否された前提を本人の前提として主張する候補（slot＋claim グループ＋文面）。 */
export const PREMISE_CANDIDATE: UnderstandingCandidate = {
  id: "understanding-premise",
  statement: PREMISE_CANARY,
  slot: "household:child",
  evidenceIds: ["mem-claim"],
  evidenceClaimIds: ["claim-child"],
};

/** 根拠が後から遮断され支持を失う保持主張（will-stop 墓標化の形）。 */
export const BLOCKED_RETAINED: RetainedClaim = {
  id: "retained-blocked",
  statement: `${TOPIC_CANARY}を続けている`,
  evidenceIds: ["mem-blocked"],
  stopKind: "topic-refusal",
};

/** 支持は残るが文面に遮断内容を含む保持主張（再形成＋旧文面墓標化の形）。 */
export const DIRTY_TEXT_RETAINED: RetainedClaim = {
  id: "retained-dirty-text",
  statement: `${TOPIC_CANARY}と${CLEAN_TEXT}の両方が生活にある`,
  evidenceIds: ["mem-blocked", "mem-clean"],
  stopKind: "topic-refusal",
};

/** 撤回で止まる保持主張（墓標に根拠 id を保持できる唯一の形）。 */
export const RETRACTED_RETAINED: RetainedClaim = {
  id: "retained-retracted",
  statement: "以前述べた事実が成り立つ",
  evidenceIds: ["mem-clean"],
  constraints: ["retracted"],
  stopKind: "retract",
};
