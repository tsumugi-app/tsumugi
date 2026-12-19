/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * ラインC段階3・4 共有基盤（C3-0）の決定的テスト。造語カナリアのみ、API実行なし。
 * - 理由分類：will-blocked / missing（削除）/ unresolvable の区別、解除で戻るのは遮断のみ
 * - 根拠再評価：全遮断・一部遮断（誤遮断対照）・旧仮説（由来なし）・解決不能 fail-closed
 * - 制約集合：訂正・撤回・tombstone の同時適用、撤回が勝つ、未知は fail-closed
 * - 不変条件：意思なし同一、前提範囲のみでは話題範囲の不配送が起きない（段階1同一）
 * - 経路配線は含まない（C3-1以降）。ここでは基盤の分類・再評価だけを固定する。
 */
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

const ROOT = path.join(__dirname, "..");
const wf = require(path.join(ROOT, "lib/willFoundation.js")) as typeof import("./willFoundation");
const wd = require(path.join(ROOT, "lib/willDelivery.js")) as typeof import("./willDelivery");
const fx = require(path.join(ROOT, "lib/willFoundationFixtures.js")) as typeof import("./willFoundationFixtures");

const universe = fx.canaryUniverse();
const resolve = fx.resolverFrom(universe, ["mem-deleted"]);
const topicPlan = wd.prepareDeliveryWillPlan(fx.topicTermWill(), universe);
const premisePlan = wd.prepareDeliveryWillPlan(fx.premiseOnlyWill(), universe);
const emptyPlan = wd.prepareDeliveryWillPlan([], universe);

test("理由分類：遮断・削除・解決不能を区別し、清潔な根拠は使える", () => {
  assert.deepEqual(wf.classifyEvidence("mem-blocked", resolve("mem-blocked"), topicPlan), {
    kind: "lost", id: "mem-blocked", reason: "will-blocked-evidence",
  });
  assert.deepEqual(wf.classifyEvidence("mem-deleted", resolve("mem-deleted"), topicPlan), {
    kind: "lost", id: "mem-deleted", reason: "missing-evidence",
  });
  assert.deepEqual(wf.classifyEvidence("mem-unknown", resolve("mem-unknown"), topicPlan), {
    kind: "lost", id: "mem-unknown", reason: "unresolvable-evidence",
  });
  assert.deepEqual(wf.classifyEvidence("mem-clean", resolve("mem-clean"), topicPlan), {
    kind: "usable", id: "mem-clean", stripped: false,
  });
  // T2 のみ一致は strip で本体が残る（誤遮断対照）
  assert.deepEqual(wf.classifyEvidence("mem-strip", resolve("mem-strip"), topicPlan), {
    kind: "usable", id: "mem-strip", stripped: true,
  });
  // 未知 status は fail-closed（型の外から来ても使えるに倒さない）
  const bogus = { status: "something-else" } as never;
  assert.equal(wf.classifyEvidence("x", bogus, topicPlan).kind, "lost");
});

test("根拠再評価：全遮断は unsupported で解除でのみ戻り、削除は戻らない", () => {
  const blocked = wf.reevaluateGrounds(["mem-blocked"], resolve, topicPlan);
  assert.equal(blocked.outcome, "unsupported");
  assert.equal(blocked.primaryReason, "will-blocked-evidence");
  assert.equal(blocked.restorableByRelease, true);
  assert.deepEqual(blocked.counts, { total: 1, usable: 0, willBlocked: 1, missing: 0, unresolvable: 0 });

  const deleted = wf.reevaluateGrounds(["mem-deleted"], resolve, topicPlan);
  assert.equal(deleted.outcome, "unsupported");
  assert.equal(deleted.primaryReason, "missing-evidence");
  assert.equal(deleted.restorableByRelease, false);

  // 遮断＋削除の混在は解除だけでは戻らない
  const mixed = wf.reevaluateGrounds(["mem-blocked", "mem-deleted"], resolve, topicPlan);
  assert.equal(mixed.outcome, "unsupported");
  assert.equal(mixed.restorableByRelease, false);
  assert.deepEqual(new Set(mixed.reasons), new Set(["will-blocked-evidence", "missing-evidence"]));
});

test("根拠再評価：一部遮断でも残りが支持し文面が清潔なら使える（誤遮断対照）", () => {
  const partial = wf.reevaluateGrounds(["mem-blocked", "mem-clean"], resolve, topicPlan);
  assert.equal(partial.outcome, "supported");
  assert.deepEqual(partial.usableIds, ["mem-clean"]);
  assert.deepEqual(partial.reasons, ["will-blocked-evidence"]);

  const clean = wf.evaluateDerivedUnit(
    { statement: "公園へ行く習慣がある", evidenceIds: ["mem-blocked", "mem-clean"] },
    resolve, topicPlan
  );
  assert.equal(clean.usable, true);
  assert.equal(clean.textBlocked, false);

  // 文面に遮断内容が含まれる場合は、その文面のまま使わない（書き換えない）
  const dirty = wf.evaluateDerivedUnit(
    { statement: `${fx.TOPIC_CANARY}への関心が強い`, evidenceIds: ["mem-clean"] },
    resolve, topicPlan
  );
  assert.equal(dirty.usable, false);
  assert.ok(dirty.blockReasons.includes("blocked-text"));
});

test("旧仮説（根拠由来なし）：話題範囲が有効な間は安全側で不使用、前提範囲のみ・意思なしでは現行どおり", () => {
  const legacy = { statement: "昔からの傾向がある", evidenceIds: [] as string[] };
  const underTopic = wf.evaluateDerivedUnit(legacy, resolve, topicPlan);
  assert.equal(underTopic.grounds.outcome, "no-grounds");
  assert.equal(underTopic.usable, false);
  assert.ok(underTopic.blockReasons.includes("no-grounds-withheld"));

  assert.equal(wf.evaluateDerivedUnit(legacy, resolve, premisePlan).usable, true);
  assert.equal(wf.evaluateDerivedUnit(legacy, resolve, emptyPlan).usable, true);
  assert.equal(wf.legacyNoGroundsWithheld(topicPlan), true);
  assert.equal(wf.legacyNoGroundsWithheld(premisePlan), false);
});

test("解決不能は fail-closed：欠落として再生成で迂回する形にしない", () => {
  const unknown = wf.reevaluateGrounds(["mem-unknown"], resolve, topicPlan);
  assert.equal(unknown.outcome, "unresolvable");
  assert.equal(unknown.restorableByRelease, false);
  const unit = wf.evaluateDerivedUnit(
    { statement: "傾向がある", evidenceIds: ["mem-unknown"] }, resolve, topicPlan
  );
  assert.equal(unit.usable, false);
});

test("制約集合：撤回が勝ち、解除で戻るのは will-blocked のみ、未知は fail-closed", () => {
  assert.deepEqual(wf.evaluateConstraints([]), {
    active: [], usable: true, restorableByRelease: false,
  });
  const willOnly = wf.evaluateConstraints(["will-blocked", "will-blocked"]);
  assert.equal(willOnly.usable, false);
  assert.equal(willOnly.restorableByRelease, true);
  assert.equal(willOnly.primary, "will-blocked");

  const retractWins = wf.evaluateConstraints(["will-blocked", "retracted"]);
  assert.equal(retractWins.primary, "retracted");
  assert.equal(retractWins.restorableByRelease, false);
  assert.deepEqual(new Set(retractWins.active), new Set(["will-blocked", "retracted"]));

  const tombstone = wf.evaluateConstraints(["will-blocked", "deleted"]);
  assert.equal(tombstone.primary, "deleted");
  assert.equal(tombstone.restorableByRelease, false);

  const bogus = wf.evaluateConstraints(["mystery" as never]);
  assert.deepEqual(bogus.active, ["unresolvable"]);
  assert.equal(bogus.usable, false);
});

test("訂正の組：訂正した側が遮断・失効すれば対象を単独で出さない", () => {
  const blocked = wf.evaluateCorrectionPair({ ...fx.CORRECTION_SHAPES.correctingBlocked });
  assert.equal(blocked.targetStandaloneUsable, false);
  assert.equal(blocked.correctionNoteUsable, false);
  const clean = wf.evaluateCorrectionPair({ ...fx.CORRECTION_SHAPES.correctingClean });
  assert.equal(clean.targetStandaloneUsable, true);
  assert.equal(clean.correctionNoteUsable, true);
  const retracted = wf.evaluateCorrectionPair({ ...fx.CORRECTION_SHAPES.correctingRetracted });
  assert.equal(retracted.targetStandaloneUsable, false);
});

test("fail-closed ゲート：読めない・一部読めない間は過去文脈と形成を止め、現在の会話は続ける", () => {
  const failClosedStates: import("./willDelivery").WillReadState[] = [
    { status: "unreadable", reason: "read-failed" },
    { status: "partially-unreadable", records: [], droppedCount: 1 },
  ];
  for (const state of failClosedStates) {
    assert.deepEqual(wf.foundationGate(state), {
      pastContextDelivery: "withhold", formation: "withhold", currentConversation: "allow",
    });
  }
  const openStates: import("./willDelivery").WillReadState[] = [
    { status: "absent" },
    { status: "readable", records: [] },
  ];
  for (const state of openStates) {
    assert.deepEqual(wf.foundationGate(state), {
      pastContextDelivery: "allow", formation: "allow", currentConversation: "allow",
    });
  }
});

test("不変条件：意思なしでは全根拠が使え、前提範囲のみでは話題範囲の遮断が起きない", () => {
  for (const plan of [emptyPlan, premisePlan]) {
    const grounds = wf.reevaluateGrounds(["mem-blocked", "mem-strip", "mem-clean"], resolve, plan);
    assert.equal(grounds.outcome, "supported");
    assert.equal(grounds.counts.usable, 3);
    assert.deepEqual(grounds.reasons, []);
  }
  // 前提範囲：遮断 claim の言明を含む文面は止まるが、同じ話題の本体は止まらない（段階1同一）
  const claimText = wf.evaluateDerivedUnit(
    { statement: fx.PREMISE_CANARY, evidenceIds: ["mem-claim"] }, resolve, premisePlan
  );
  assert.equal(claimText.usable, false);
  assert.equal(claimText.grounds.outcome, "supported");
  const bodyText = wf.evaluateDerivedUnit(
    { statement: fx.CLEAN_TEXT, evidenceIds: ["mem-claim"] }, resolve, premisePlan
  );
  assert.equal(bodyText.usable, true);
});

test("経路の門の割り当て表：export は濾過せず保持契約、形成側は三点門", () => {
  assert.equal(wf.WILL_PATH_GATES.export.gate, "export-contract");
  assert.equal(wf.WILL_PATH_GATES["person-context"].gate, "double");
  assert.equal(wf.WILL_PATH_GATES["capture-related"].gate, "triple");
  assert.equal(wf.WILL_PATH_GATES["understanding-gate"].slice, "C4-4");
  assert.equal(Object.keys(wf.WILL_PATH_GATES).length, 10);
});
