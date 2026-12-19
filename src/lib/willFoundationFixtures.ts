/**
 * ラインC段階3・4 共通フィクスチャ（C3-0）。造語カナリアのみ、実データは使わない。
 * 後続スライス（C3-1〜C4-4）の決定的テストが、カナリア対（遮断＋誤遮断対照）と
 * 訂正・撤回・tombstone の形を共有するために置く。製品経路からは import しない。
 */
import type { MemoryObject, ProfileClaim } from "./types";
import type { ProfileWillRecord } from "./profileWill";
import type { EvidenceResolution } from "./willFoundation";

/** 話題範囲カナリア（本人確認済み対象語として使う造語）。 */
export const TOPIC_CANARY = "ゾルバナ栽培";
/** 前提範囲カナリア（遮断 claim の言明）。 */
export const PREMISE_CANARY = "子どもが二人いる";
/** 清潔な対照テキスト（カナリアを含まない）。 */
export const CLEAN_TEXT = "週末に公園へ行った";

export function fixtureMemory(over: Partial<MemoryObject> = {}): MemoryObject {
  return {
    id: "mem-clean",
    date: "2026-01-01",
    types: [],
    conversationId: "conv-old",
    content: `${CLEAN_TEXT}話。`,
    summary: CLEAN_TEXT,
    keywords: ["公園"],
    themeIds: [], personIds: [], emotionIds: [], goalIds: [], ideaIds: [], eventIds: [],
    links: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...over,
  } as MemoryObject;
}

export function fixtureClaim(over: Partial<ProfileClaim> = {}): ProfileClaim {
  return {
    id: "claim-child",
    category: "household",
    slot: "household:child",
    value: "二人",
    statement: PREMISE_CANARY,
    tense: "current",
    change: "new",
    stated: "explicit",
    quote: `${PREMISE_CANARY}んだ`,
    statedAt: "2026-01-01T00:00:00.000Z",
    sourceConversationId: "conv-old",
    recordedAt: "2026-01-01T00:00:00.000Z",
    origin: "capture",
    schemaVersion: 1,
    ...over,
  } as ProfileClaim;
}

export function fixtureWillRecord(over: Partial<ProfileWillRecord> = {}): ProfileWillRecord {
  return {
    id: "will-1",
    kind: "refuse-use",
    slot: "household:child",
    category: "household",
    anchorTerms: ["子ども"],
    createdAt: "2026-01-02T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    status: "active",
    ...over,
  };
}

/** 前提範囲のみの意思（段階1の挙動と同一であることの不変条件に使う）。 */
export function premiseOnlyWill(): ProfileWillRecord[] {
  return [fixtureWillRecord()];
}

/** 話題範囲（対象語）の意思。 */
export function topicTermWill(): ProfileWillRecord[] {
  return [
    fixtureWillRecord({
      id: "will-topic",
      kind: "refuse-delivery",
      slot: undefined,
      category: undefined,
      anchorTerms: [],
      targetTerms: [TOPIC_CANARY],
    }),
  ];
}

/**
 * カナリア対の universe：
 * - mem-blocked：対象語が summary（T1）に現れる＝全体遮断
 * - mem-strip：対象語が content（T2）にのみ現れる＝フィールド除去で本体は残る
 * - mem-clean：清潔な対照（誤遮断しないこと）
 * - mem-claim：前提範囲 claim を持つ（前提範囲のみでは本体は止まらない）
 */
export function canaryUniverse(): MemoryObject[] {
  return [
    fixtureMemory({
      id: "mem-blocked",
      summary: `${TOPIC_CANARY}の記録`,
      content: `${TOPIC_CANARY}について話した。`,
      keywords: [TOPIC_CANARY],
    }),
    fixtureMemory({
      id: "mem-strip",
      summary: CLEAN_TEXT,
      content: `${CLEAN_TEXT}。帰りに${TOPIC_CANARY}の話も出た。`,
    }),
    fixtureMemory({ id: "mem-clean" }),
    fixtureMemory({
      id: "mem-claim",
      summary: "家族の話をした",
      content: "家族の話をした。",
      profileClaims: [fixtureClaim()],
    }),
  ];
}

/** universe から解決関数を作る。deletedIds は削除済み、それ以外で不在は解決不能。 */
export function resolverFrom(
  universe: readonly MemoryObject[],
  deletedIds: readonly string[] = []
): (id: string) => EvidenceResolution {
  const byId = new Map(universe.map((m) => [m.id, m] as const));
  const deleted = new Set(deletedIds);
  return (id) => {
    if (deleted.has(id)) return { status: "deleted" };
    const memory = byId.get(id);
    return memory ? { status: "present", memory } : { status: "unresolvable" };
  };
}

/** 訂正の組：訂正した側が話題範囲で遮断される形と、清潔な形。 */
export const CORRECTION_SHAPES = {
  correctingBlocked: { correctingId: "mem-blocked", targetId: "mem-clean", correctingBlocked: true },
  correctingClean: { correctingId: "mem-clean", targetId: "mem-strip", correctingBlocked: false },
  correctingRetracted: {
    correctingId: "mem-clean",
    targetId: "mem-strip",
    correctingBlocked: false,
    correctingRetractedOrDeleted: true,
  },
} as const;
