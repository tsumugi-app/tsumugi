/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * ラインC段階4 C4-4 理解形成の門の決定的テスト。造語カナリアのみ、API実行なし。
 * 製品有効化・会話配線は含まない（門の関数とフィクスチャのみ）。
 * - 入力プール濾過・形成後検査・保存時チェックの三点門
 * - 前提拒否事実が通常Memory経由で前提として再形成されない
 * - 根拠後発遮断：支持不足は will-stop 墓標化（主張文・派生物なし、根拠id上限）
 * - 支持が残っても文面に遮断内容を含む主張はその文面で保持・配送しない
 * - 複数制約の同時適用、解除後も他の制約が残る、墓標等の再投入禁止
 * - fail-closed と不変条件（意思なし同一、前提範囲のみでは話題遮断が起きない）
 */
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

const ROOT = path.join(__dirname, "..");
const ug = require(path.join(ROOT, "lib/willUnderstandingGate.js")) as typeof import("./willUnderstandingGate");
const ugf = require(path.join(ROOT, "lib/willUnderstandingGateFixtures.js")) as typeof import("./willUnderstandingGateFixtures");
const wd = require(path.join(ROOT, "lib/willDelivery.js")) as typeof import("./willDelivery");
const fx = require(path.join(ROOT, "lib/willFoundationFixtures.js")) as typeof import("./willFoundationFixtures");

const universe = fx.canaryUniverse();
const resolve = fx.resolverFrom(universe, ["mem-deleted"]);
const topicPlan = wd.prepareDeliveryWillPlan(fx.topicTermWill(), universe);
const premisePlan = wd.prepareDeliveryWillPlan(fx.premiseOnlyWill(), universe);
const emptyPlan = wd.prepareDeliveryWillPlan([], universe);
const bothPlan = wd.prepareDeliveryWillPlan([...fx.premiseOnlyWill(), ...fx.topicTermWill()], universe);

test("入力プール：遮断材料・遮断claim・関係表示が入らず、清潔材料は残る（カナリア対）", () => {
  const entries: import("./willUnderstandingGate").UnderstandingInputEntry[] = [
    ...universe.map((memory) => ({ kind: "memory" as const, memory })),
    { kind: "claim", claim: fx.fixtureClaim() },
    { kind: "tombstone", id: "tomb-1" },
    { kind: "change-log", id: "log-1" },
    { kind: "expired-claim", id: "expired-1" },
  ];
  const mentions = [
    { groupingKey: "person-child", displayName: "子", relation: "child" },
    { groupingKey: "person-friend", displayName: "友人", relation: "friend" },
  ] as never[];
  const pool = ug.filterUnderstandingInputPool(entries, mentions, bothPlan);
  assert.deepEqual(pool.memories.map((m) => m.id), ["mem-strip", "mem-clean", "mem-claim"]);
  assert.deepEqual(pool.strippedMemoryIds, ["mem-strip"]);
  assert.deepEqual(pool.claims, []);
  assert.deepEqual(pool.mentions.map((m) => m.groupingKey), ["person-friend"]);
  const reasons = new Map(pool.dropped.map((d) => [d.id, d.reason]));
  assert.equal(reasons.get("mem-blocked"), "will-blocked-evidence");
  assert.equal(reasons.get("claim-child"), "blocked-claim");
  assert.equal(reasons.get("person-child"), "blocked-mention");
  // 墓標・変更ログ・失効主張は形成入力に再投入しない
  assert.equal(reasons.get("tomb-1"), "not-allowlisted");
  assert.equal(reasons.get("log-1"), "not-allowlisted");
  assert.equal(reasons.get("expired-1"), "not-allowlisted");
});

test("形成後検査：前提拒否事実は slot・claimグループ・文面の三重で止まり、清潔候補は通る", () => {
  const premise = ug.evaluateUnderstandingCandidate(ugf.PREMISE_CANDIDATE, resolve, premisePlan);
  assert.equal(premise.allowed, false);
  assert.ok(premise.blockReasons.includes("blocked-slot"));
  assert.ok(premise.blockReasons.includes("blocked-claim-group"));
  assert.ok(premise.blockReasons.includes("blocked-text"));

  const clean = ug.evaluateUnderstandingCandidate(ugf.CLEAN_CANDIDATE, resolve, bothPlan);
  assert.equal(clean.allowed, true);
  assert.deepEqual(clean.blockReasons, []);

  const topicText = ug.evaluateUnderstandingCandidate(ugf.TOPIC_TEXT_CANDIDATE, resolve, topicPlan);
  assert.equal(topicText.allowed, false);
  assert.ok(topicText.blockReasons.includes("blocked-text"));
  // 前提範囲のみでは話題カナリア文面を止めない（段階1同一・誤遮断対照）
  assert.equal(ug.evaluateUnderstandingCandidate(ugf.TOPIC_TEXT_CANDIDATE, resolve, premisePlan).allowed, true);
  assert.equal(ug.evaluateUnderstandingCandidate(ugf.PREMISE_CANDIDATE, resolve, emptyPlan).allowed, true);
});

test("根拠後発遮断：支持不足は will-stop 墓標化し、墓標に主張文・派生物・根拠idが無い", () => {
  const out = ug.reevaluateRetainedClaim(ugf.BLOCKED_RETAINED, resolve, topicPlan);
  assert.equal(out.action, "will-stop");
  assert.equal(out.grounds.primaryReason, "will-blocked-evidence");
  assert.equal(out.restorableByRelease, true);
  assert.ok(out.tombstone);
  assert.deepEqual(out.tombstone.groundsIds, []);
  assert.deepEqual(out.tombstone.derivatives, []);
  assert.ok(!JSON.stringify(out.tombstone).includes(fx.TOPIC_CANARY));
  assert.ok(!("statement" in out.tombstone));

  // 前提範囲の拒否でも根拠idは保持しない。事実撤回でのみ保持する（上限の区別）
  const premiseStop = ug.willStopTombstone({
    claimId: "c1", stopKind: "premise-refusal", evidenceIds: ["mem-claim"],
  });
  assert.deepEqual(premiseStop.groundsIds, []);
  const retractStop = ug.willStopTombstone({
    claimId: "c2", stopKind: "retract", evidenceIds: ["mem-clean", "mem-clean"],
  });
  assert.deepEqual(retractStop.groundsIds, ["mem-clean"]);
});

test("支持が残っても文面に遮断内容を含む主張はその文面で保持せず、再形成＋旧文面墓標化", () => {
  const out = ug.reevaluateRetainedClaim(ugf.DIRTY_TEXT_RETAINED, resolve, topicPlan);
  assert.equal(out.action, "reform-without-blocked-material");
  assert.equal(out.grounds.outcome, "supported");
  assert.deepEqual(out.grounds.usableIds, ["mem-clean"]);
  assert.equal(out.textBlocked, true);
  assert.ok(out.tombstone);
  assert.ok(!JSON.stringify(out.tombstone).includes(fx.TOPIC_CANARY));

  // 文面が清潔で支持が残る主張は保持する（誤遮断対照）
  const kept = ug.reevaluateRetainedClaim(
    { id: "kept", statement: "週末は外で過ごすことが多い", evidenceIds: ["mem-blocked", "mem-clean"], stopKind: "topic-refusal" },
    resolve, topicPlan
  );
  assert.equal(kept.action, "retain");
  assert.equal(kept.tombstone, null);
});

test("複数制約：will-stop＋撤回が同時に効き、解除後も撤回が残る。削除と遮断を区別する", () => {
  const both = ug.reevaluateRetainedClaim(
    { ...ugf.BLOCKED_RETAINED, constraints: ["will-blocked", "retracted"] },
    resolve, topicPlan
  );
  assert.equal(both.action, "will-stop");
  assert.deepEqual(new Set(both.constraints.active), new Set(["will-blocked", "retracted"]));
  assert.equal(both.constraints.primary, "retracted");
  assert.equal(both.restorableByRelease, false);

  // 意思解除後（遮断なし計画・will制約なし）でも撤回制約だけで止まり続ける
  const afterRelease = ug.reevaluateRetainedClaim(ugf.RETRACTED_RETAINED, resolve, emptyPlan);
  assert.equal(afterRelease.action, "will-stop");
  assert.equal(afterRelease.restorableByRelease, false);
  assert.deepEqual(afterRelease.tombstone?.groundsIds, ["mem-clean"]);

  // 削除による根拠喪失は missing で、解除では戻らない
  const deleted = ug.reevaluateRetainedClaim(
    { id: "deleted", statement: "傾向がある", evidenceIds: ["mem-deleted"], stopKind: "deleted" },
    resolve, topicPlan
  );
  assert.equal(deleted.action, "will-stop");
  assert.equal(deleted.grounds.primaryReason, "missing-evidence");
  assert.equal(deleted.restorableByRelease, false);

  // 訂正で失効した主張（correction-superseded）も遮断と同時に効く
  const corrected = ug.reevaluateRetainedClaim(
    { id: "corrected", statement: "週末は外で過ごすことが多い", evidenceIds: ["mem-clean"], constraints: ["correction-superseded"], stopKind: "topic-refusal" },
    resolve, emptyPlan
  );
  assert.equal(corrected.action, "will-stop");
  assert.equal(corrected.constraints.primary, "correction-superseded");
});

test("三点門と fail-closed：読めない間は清潔候補でも形成・保存を止め、現在の会話は別扱い", () => {
  const unreadable: import("./willDelivery").WillReadState = { status: "unreadable", reason: "read-failed" };
  const gate = ug.evaluateUnderstandingGate({
    entries: universe.map((memory) => ({ kind: "memory" as const, memory })),
    mentions: [],
    candidate: ugf.CLEAN_CANDIDATE,
    resolve,
    plan: topicPlan,
    willState: unreadable,
  });
  assert.deepEqual(gate.pool.memories, []);
  assert.equal(gate.allowed, false);
  assert.ok(gate.saveCheck.blockReasons.includes("will-unreadable"));

  const open = ug.evaluateUnderstandingGate({
    entries: universe.map((memory) => ({ kind: "memory" as const, memory })),
    mentions: [],
    candidate: ugf.CLEAN_CANDIDATE,
    resolve,
    plan: topicPlan,
    willState: { status: "readable", records: fx.topicTermWill() },
  });
  assert.equal(open.allowed, true);
  assert.equal(open.counts.poolDropped, 1);
  // 保存時チェックは形成後検査と同じ意味論（遮断候補は保存でも止まる）
  assert.equal(ug.evaluateUnderstandingSave(ugf.TOPIC_TEXT_CANDIDATE, resolve, topicPlan).allowed, false);
});
