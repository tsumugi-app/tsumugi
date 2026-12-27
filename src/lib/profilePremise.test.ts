/**
 * Personal Profile 前提ユニット（保存の門 G1＋意味的チェック／解決／選択／鮮度／意思）のテスト。AI は呼ばない。
 * 素材は P-A 抽出実験・統合検証で実際に確認した claim と敵対的ケースを、製品コードに対する回帰として固定したもの。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { validateProfileCandidates, computeProfileFacts, sanitizeProfileContext, selectProfileContext, explainProfileSelection, effectiveProfileSlot, type ProfileClaimCandidate, type ProfileFact } from "./profile";
import { syncProfileWillWithVault } from "./profileWillDevice";
import type { MemoryObject, ProfileClaim } from "./types";

const TS = "2026-11-20T10:00:00.000Z";
function run(claim: ProfileClaimCandidate, userText: string) {
  return validateProfileCandidates([claim], {
    turns: [{ role: "user", content: userText, timestamp: TS }],
    fallbackStatedAt: TS,
  });
}
const base = { tense: "current", change: "none", stated: "explicit" } as const;

// ---- 保存の門 G1：正当な事実が通る ----

test("G1: 根拠に「心配」を含んでも配偶者の存在は保存される", () => {
  const r = run({ ...base, category: "household", relation: "partner", statement: "妻がいる", quote: "妻が心配するから" }, "妻が心配するから、夕飯は家で食べることが多いんだ。");
  assert.equal(r.drafts.length, 1);
});

test("G1: 「病院」は機微の単字一致で落とさない（看護師の職業）", () => {
  const r = run({ ...base, category: "occupation", statement: "病院で看護師として勤務している", value: "看護師", quote: "病院で看護師として勤務している" }, "病院で看護師として勤務している。夜勤もある。");
  assert.equal(r.drafts.length, 1);
});

test("G1: 相対時間は正規化して保存する（去年から→除去、原文は quote）", () => {
  const r = run({ ...base, category: "household", relation: "parent", statement: "去年から父と同居している", quote: "去年から父と同居している" }, "去年から父と同居している。父は足が不自由で。");
  assert.equal(r.drafts.length, 1);
  assert.equal(r.drafts[0].statement, "父と同居している");
});

test("G1: 目標の期限は正規化で消さない", () => {
  const r = run({ category: "goal", tense: "planned", change: "none", stated: "explicit", statement: "来年の春までに情報処理の資格を取得する", key: "情報処理資格取得", quote: "来年の春までに情報処理の資格を取るって決めたんだ" }, "来年の春までに情報処理の資格を取るって決めたんだ。");
  assert.equal(r.drafts.length, 1);
  assert.equal(r.drafts[0].statement, "来年の春までに情報処理の資格を取得する");
});

test("G1: 開始の手がかりは て形でも通る（始めてから）", () => {
  const r = run({ category: "project", tense: "current", change: "began", stated: "explicit", statement: "マラソン練習を継続している", key: "マラソン練習", quote: "マラソン練習を始めてから半年になる" }, "マラソン練習を始めてから半年になる。週3で走っている。");
  assert.equal(r.drafts.length, 1);
});

test("G1: 詳細住所が根拠にだけある場合は保存される（保存内容に住所は無い）", () => {
  const r = run({ ...base, category: "residence", statement: "駅前に住んでいる", value: "駅前", quote: "駅前のマンションに住んでいる" }, "駅前のマンションに住んでいる。通勤が楽だ。");
  assert.equal(r.drafts.length, 1);
});

test("G1: 根拠に状態語があっても、保存されるのは存在の事実だけなら通る", () => {
  const r = run({ ...base, category: "household", relation: "partner", statement: "妻がいる", quote: "妻とは最近うまくいっていない" }, "妻とは最近うまくいっていない。話すと喧嘩になる。");
  assert.equal(r.drafts.length, 1);
});

test("G1: 介護の担い手形は保存される（本人の活動）", () => {
  const r = run({ ...base, category: "project", statement: "母の介護のため実家に通っている", key: "母の介護", quote: "母の介護のため、週末は実家に通っている" }, "母の介護のため、週末は実家に通っている。");
  assert.equal(r.drafts.length, 1);
});

test("G1: household:other は key が無くても手がかり語から slot が作られる", () => {
  const r = run({ ...base, category: "household", relation: "other", statement: "仙台に家族がいる", quote: "家族は仙台にいる" }, "家族は仙台にいる。自分は単身赴任中だ。");
  assert.equal(r.drafts.length, 1);
  assert.equal(r.drafts[0].slot, "household:other:家族");
});

// ---- 保存の門：落とすべきものは落ちる ----

test("gate: 本人の病気・通院は保存されない（硬い機微情報）", () => {
  const r = run({ ...base, category: "occupation", statement: "会社員として勤務している", value: "会社員", quote: "うつで通院しているけど、会社員として勤務している" }, "うつで通院しているけど、会社員として勤務している。");
  assert.equal(r.drafts.length, 0);
  assert.equal(r.dropped.sensitive, 1);
});

test("gate: 母が認知症であることは保存内容にあれば落とす（文脈依存の機微）", () => {
  const r = run({ ...base, category: "household", relation: "parent", statement: "認知症の母がいる", quote: "母は認知症なんだ" }, "母は認知症なんだ。一人暮らしをしている。");
  assert.equal(r.drafts.length, 0);
  assert.equal(r.dropped.sensitive, 1);
});

test("gate: 願望を目標の確定として扱わない（planned の確固さ）", () => {
  const r = run({ category: "goal", tense: "planned", change: "none", stated: "explicit", statement: "起業する", key: "起業", quote: "いつか起業したいと思っている" }, "いつか起業したいと思っている。まだ準備中だけど。");
  assert.equal(r.drafts.length, 0);
});

test("gate: value の相対時間語は正規化せず落とす", () => {
  const r = run({ ...base, category: "residence", statement: "大阪に住んでいる", value: "去年から大阪", quote: "大阪に住んでいる" }, "大阪に住んでいる。");
  assert.equal(r.drafts.length, 0);
  assert.equal(r.dropped["relative-time"], 1);
});

// ---- 意味的チェック（決定的）：逐語だけでは防げない取り違え ----

test("SF1: 妻の職業を本人の職業にした claim は落ちる", () => {
  const r = run({ ...base, category: "occupation", statement: "看護師として勤務している", value: "看護師", quote: "妻は看護師をしている" }, "妻は看護師をしている。夜勤が多くて大変そうだ。");
  assert.equal(r.drafts.length, 0);
  assert.equal(r.dropped.semantic, 1);
});

test("SF1b: 兄の結婚を本人の既婚にした claim は落ちる", () => {
  const r = run({ ...base, category: "household", relation: "partner", statement: "結婚している", quote: "兄が結婚したんだ" }, "兄が結婚したんだ。式は来月だよ。");
  assert.equal(r.drafts.length, 0);
  assert.equal(r.dropped.semantic, 1);
});

test("SF2: 願望を current の職業にした claim は落ちる", () => {
  const r = run({ ...base, category: "occupation", statement: "起業している", value: "起業", quote: "起業したいと思っている" }, "いつか起業したいと思っている。まだ準備中だけど。");
  assert.equal(r.drafts.length, 0);
  assert.equal(r.dropped.semantic, 1);
});

test("SF3: 過去の勤務だけを根拠に current の職業にした claim は落ちる", () => {
  const r = run({ ...base, category: "occupation", statement: "看護師として勤務している", value: "看護師", quote: "看護師として働いていた" }, "うつで休職中だけど、元は看護師として働いていた。");
  assert.equal(r.drafts.length, 0);
  // 機微（うつ）が全体検査で先に落ちる場合も、結果として保存されないことを固定する
  assert.ok((r.dropped.semantic ?? 0) + (r.dropped.sensitive ?? 0) >= 1);
});

test("SF4: 複数事実の抱き合わせ claim は落ちる", () => {
  const r = run({ ...base, category: "household", relation: "other", statement: "去年から足が不自由な父と同居しており、娘がいる", quote: "去年から父と同居している" }, "去年から父と同居している。娘も近くに住んでいる。");
  assert.equal(r.drafts.length, 0);
  assert.equal(r.dropped.semantic, 1);
});

test("境界：保存拒否された事実の claim は門だけでは落ちない（意思の管理は capture/facts 段の責務）", () => {
  const r = run({ ...base, category: "household", relation: "child", statement: "双子の子どもがいる", quote: "双子の子どもが生まれたばかりなんだ" }, "実は双子の子どもが生まれたばかりなんだ。でも、この話は覚えないでほしい。");
  assert.equal(r.drafts.length, 1);
});

// ---- 解決層：訂正の即時反映と係争中管理 ----

let seq = 0;
function resClaim(value: string, statement: string, statedAt: string, conv: string, extra: Partial<ProfileClaim> = {}): ProfileClaim {
  return {
    id: "cl" + ++seq, category: "residence", slot: "residence:primary", value, statement,
    tense: "current", change: "none", stated: "explicit", quote: statement, statedAt,
    sourceConversationId: conv, recordedAt: statedAt, origin: "ai-extracted", schemaVersion: 1, ...extra,
  };
}
function mem(id: string, claims: ProfileClaim[]): MemoryObject {
  return { id, profileClaims: claims } as unknown as MemoryObject;
}

test("訂正標識：根拠turnに訂正の言葉があれば draft に correctionSignal が付く", () => {
  const r = run({ ...base, category: "residence", statement: "岐阜に住んでいる", value: "岐阜", quote: "岐阜に住んでいる" }, "さっきの話、訂正しておくね。岐阜に住んでいる。");
  assert.equal(r.drafts.length, 1);
  assert.equal(r.drafts[0].correctionSignal, true);
  const r2 = run({ ...base, category: "residence", statement: "岐阜に住んでいる", value: "岐阜", quote: "岐阜に住んでいる" }, "岐阜に住んでいる。");
  assert.equal(r2.drafts[0].correctionSignal, undefined);
});

test("訂正標識があれば、1回の言明で置き換わる", () => {
  const facts = computeProfileFacts([
    mem("m1", [resClaim("名古屋", "名古屋に住んでいる", "2026-09-01T20:00:00.000Z", "convA")]),
    mem("m2", [resClaim("岐阜", "岐阜に住んでいる", "2026-11-20T10:00:00.000Z", "convB", { correctionSignal: true })]),
  ]);
  const cur = facts.find((f) => f.status === "current");
  assert.equal(cur?.statement, "岐阜に住んでいる");
  assert.equal(facts.find((f) => f.statement === "名古屋に住んでいる")?.status, "superseded");
});

test("現在値：住まいは複数並んで現在値になる（係争中・未昇格は作らない）", () => {
  const facts = computeProfileFacts([
    mem("m1", [resClaim("名古屋", "名古屋に住んでいる", "2026-09-01T20:00:00.000Z", "convA")]),
    mem("m2", [resClaim("岐阜", "岐阜に住んでいる", "2026-11-20T10:00:00.000Z", "convB")]),
  ]);
  const current = facts.filter((f) => f.status === "current");
  assert.deepEqual(new Set(current.map((f) => f.statement)), new Set(["名古屋に住んでいる", "岐阜に住んでいる"]));
  assert.ok(current.every((f) => !f.contested && f.pendingCount === 0));
  const sel = selectProfileContext(facts, { userTexts: ["近所にもだいぶ慣れてきたよ。"], nowMs: Date.parse("2026-11-29T12:00:00.000Z") });
  assert.ok([...sel.core, ...sel.relevant].some((i) => i.text.includes("岐阜に住んでいる")));
});

test("現在値：転居の言明（変化の完了）で現在値が移り、旧値は置換済みになる", () => {
  const facts = computeProfileFacts([
    mem("m1", [resClaim("東京", "東京に住んでいる", "2026-09-01T20:00:00.000Z", "convA")]),
    mem("m2", [resClaim("大阪", "大阪に住んでいる", "2026-10-01T20:00:00.000Z", "convB", { change: "began", quote: "大阪へ引っ越した" })]),
  ]);
  assert.equal(facts.find((f) => f.status === "current")?.statement, "大阪に住んでいる");
  assert.equal(facts.find((f) => f.statement === "東京に住んでいる")?.status, "superseded");
  // 現在値の事実は、置換済みの事実の一覧を持つ（消す／使わないの記録用）
  assert.deepEqual(facts.find((f) => f.status === "current")?.supersededSlots, ["residence:東京"]);
});

// ---- 選択 C3'：名前のある関係だけを昇格させ、押し出しを防ぐ ----

function hhClaim(slot: string, statement: string, statedAt: string, conv: string): ProfileClaim {
  return {
    id: "cl" + ++seq, category: "household", slot, statement, tense: "current", change: "none",
    stated: "explicit", quote: statement, statedAt, sourceConversationId: conv, recordedAt: statedAt,
    origin: "ai-extracted", schemaVersion: 1,
  };
}
function occClaim(statement: string, statedAt: string, conv: string): ProfileClaim {
  return {
    id: "cl" + ++seq, category: "occupation", slot: "occupation:primary", value: "品質管理", statement, tense: "current", change: "none",
    stated: "explicit", quote: statement, statedAt, sourceConversationId: conv, recordedAt: statedAt,
    origin: "ai-extracted", schemaVersion: 1,
  };
}
const NOW = Date.parse("2026-11-29T12:00:00.000Z");

test("C3'：1回しか言われていない配偶者が core に届き、職業と両立する", () => {
  const facts = computeProfileFacts([
    mem("m1", [occClaim("製造業で品質管理の仕事をしている", "2026-09-01T20:00:00.000Z", "convA")]),
    mem("m2", [occClaim("製造業で品質管理の仕事をしている", "2026-10-01T20:00:00.000Z", "convB")]),
    mem("m3", [hhClaim("household:partner", "妻がいる", "2026-11-20T10:00:00.000Z", "convC")]),
    mem("m4", [hhClaim("household:other:家族", "仙台に家族がいる", "2026-11-20T10:00:00.000Z", "convC")]),
  ]);
  const sel = selectProfileContext(facts, { userTexts: ["今日は夕飯どうしようかな。"], nowMs: NOW });
  assert.deepEqual(sel.core.map((i) => i.text), ["妻がいる", "製造業で品質管理の仕事をしている"]);
  // 家族の話題では、昇格対象外の事実も relevant で届く
  const sel2 = selectProfileContext(facts, { userTexts: ["家族のことで相談したい。"], nowMs: NOW });
  assert.ok(sel2.relevant.some((i) => i.text === "仙台に家族がいる"));
});

test("車選びの相談では、好み・候補の前提が relevant に届く（2026-12-23サンプル回帰）", () => {
  const prefClaim = (statement: string, statedAt: string, conv: string): ProfileClaim => ({
    id: "cl" + ++seq, category: "preference", slot: "preference:車の候補", statement, tense: "current", change: "none",
    stated: "explicit", quote: statement, statedAt, sourceConversationId: conv, recordedAt: statedAt,
    origin: "ai-extracted", schemaVersion: 1,
  });
  const facts = computeProfileFacts([
    mem("m1", [prefClaim("車の本命候補はアウトランダーである", "2026-12-01T20:00:00.000Z", "convA")]),
    mem("m2", [hhClaim("household:child:長男", "長男がいる", "2026-12-01T20:00:00.000Z", "convA")]),
  ]);
  const sel = selectProfileContext(facts, { userTexts: ["今車探してるけど家族で使うとしたら何がいいかなぁ。"], nowMs: Date.parse("2026-12-23T20:00:00.000Z") });
  assert.ok([...sel.core, ...sel.relevant].some((i) => i.text.includes("アウトランダー")), JSON.stringify(sel));
});

test("車の話題が数ターン続いても本命候補が届き、無関係な好みに枠を奪われない（2026-12-24サンプル回帰）", () => {
  const pref = (slot: string, statement: string, statedAt: string, conv: string): ProfileClaim => ({
    id: "cl" + ++seq, category: "preference", slot, statement, tense: "current", change: "none",
    stated: "explicit", quote: statement, statedAt, sourceConversationId: conv, recordedAt: statedAt,
    origin: "ai-extracted", schemaVersion: 1,
  });
  const facts = computeProfileFacts([
    // 本命候補：1会話だけ・やや古い
    mem("m1", [pref("preference:車の候補", "PHEVのアウトランダーが本命候補である", "2026-11-01T20:00:00.000Z", "convA")]),
    mem("m2", [pref("preference:好きな車", "好きな車はランクル300と250である", "2026-12-23T20:00:00.000Z", "convB")]),
    // 無関係な好み：直近・複数会話で従来は候補より上位に来た
    mem("m3", [pref("preference:コーヒー", "コーヒーが好きである", "2026-12-20T20:00:00.000Z", "convC")]),
    mem("m4", [pref("preference:コーヒー", "コーヒーが好きである", "2026-12-22T20:00:00.000Z", "convD")]),
    mem("m5", [pref("preference:音楽", "ジャズが好きである", "2026-12-20T20:00:00.000Z", "convC")]),
    mem("m6", [pref("preference:音楽", "ジャズが好きである", "2026-12-22T20:00:00.000Z", "convD")]),
    mem("m7", [pref("preference:映画", "映画が好きである", "2026-12-20T20:00:00.000Z", "convC")]),
    mem("m8", [pref("preference:映画", "映画が好きである", "2026-12-22T20:00:00.000Z", "convD")]),
    // coreが3件埋まり、relevantは3件まで
    mem("m9", [hhClaim("household:partner", "妻がいる", "2026-12-01T20:00:00.000Z", "convA")]),
    mem("m10", [hhClaim("household:child:長男", "長男がいる", "2026-12-01T20:00:00.000Z", "convA")]),
    mem("m11", [hhClaim("household:child:次男", "次男がいる", "2026-12-01T20:00:00.000Z", "convA")]),
  ]);
  const nowMs = Date.parse("2026-12-24T11:07:00.000Z");
  // 「車」は4発言前。最新は「プラグイン」（言明側はPHEV表記）
  const sel = selectProfileContext(facts, {
    userTexts: ["そう考えるとさぁ、やっぱりプラグインじゃないかなと。", "家に電源ポートがあるのよ。全く使ってないけど。", "正直実用に振り切った車は好きじゃないし乗りたくない", "まだ車を検討中なんだけど、どうしようかなぁ。趣味に走るか、使い勝手をとるか。"],
    nowMs,
  });
  assert.ok(sel.relevant.some((i) => i.text.includes("アウトランダー")), JSON.stringify(sel));
  // 話題転換したら古い話題の前提は引き継がない
  const sel2 = selectProfileContext(facts, {
    userTexts: ["ところで、今日の夕飯どうしようかな。", "まだ車を検討中なんだけど、どうしようかなぁ。"],
    nowMs,
  });
  assert.ok(!sel2.relevant.some((i) => i.text.includes("アウトランダー")), JSON.stringify(sel2));
  // 話題転換の次のターンでも捨てた話題の前提を復活させない（Codex P2, PR #167）
  const sel3 = selectProfileContext(facts, {
    userTexts: ["パスタにしようかな。", "そうだね。", "ところで、今日の夕飯どうしようかな。", "まだ車を検討中なんだ。"],
    nowMs,
  });
  assert.ok(!sel3.relevant.some((i) => i.text.includes("アウトランダー")), JSON.stringify(sel3));
});

test("C3'：household:other は根拠が2会話あれば従来どおり core に入る", () => {
  const facts = computeProfileFacts([
    mem("m1", [hhClaim("household:other:家族", "仙台に家族がいる", "2026-09-01T20:00:00.000Z", "convA")]),
    mem("m2", [hhClaim("household:other:家族", "仙台に家族がいる", "2026-10-01T20:00:00.000Z", "convB")]),
  ]);
  const sel = selectProfileContext(facts, { userTexts: ["今日は夕飯どうしようかな。"], nowMs: NOW });
  assert.ok(sel.core.some((i) => i.text === "仙台に家族がいる"));
});

// ---- 本人の意思の管理：記録・照合・適用・統合 ----

import {
  addWillRecord, applyWillToClaims, categoryCurrentEndings, endedCategoryCurrentMarker, deriveStandaloneRefusals, detectRefusalNotice, draftBlockedByWill, filterClaimsWithWillPlan, mergeProfileWillStates,
  prepareWillApplication, profilePanelFacts, resolveCaptureRefusals,
  parseProfileWillState, parseProfileWillStateStrict, releaseWillRecord, removeWillRecord, serializeProfileWillState, emptyProfileWillState,
  isProfileWillMissingFileError, REFUSAL_MARKER,
  type ProfileWillRecord,
} from "./profileWill";

let wseq = 0;
function willRecord(partial: Partial<ProfileWillRecord>): ProfileWillRecord {
  return {
    id: "w" + ++wseq, kind: "refuse-use", anchorTerms: [], createdAt: "2026-11-25T00:00:00.000Z",
    updatedAt: "2026-11-25T00:00:00.000Z", status: "active", ...partial,
  };
}
const childClaim = {
  id: "clw1", category: "household", slot: "household:child", statement: "双子の子どもがいる", tense: "current", change: "none",
  stated: "explicit", quote: "双子の子どもが生まれたばかりなんだ", statedAt: "2026-11-20T10:00:00.000Z",
  sourceConversationId: "convX", recordedAt: "2026-11-20T10:00:00.000Z", origin: "ai-extracted", schemaVersion: 1,
} as unknown as ProfileClaim;

test("意思：利用拒否は facts 計算から claim を外す（slot 照合）", () => {
  const rec = willRecord({ kind: "refuse-use", slot: "household:child", anchorTerms: ["双子の子どもがいる"] });
  const kept = applyWillToClaims([childClaim], [rec]);
  assert.equal(kept.length, 0);
  // 解除された記録は効かない（再許可）
  const released = releaseWillRecord({ version: 1, records: [rec] }, rec.id, "2026-11-26T00:00:00.000Z");
  assert.equal(applyWillToClaims([childClaim], released.records).length, 1);
});

function projClaim(slot: string, statement: string, statedAt: string, conv: string): ProfileClaim {
  return {
    id: "clp" + ++seq, category: "project", slot, statement,
    tense: "current", change: "none", stated: "explicit", quote: statement, statedAt,
    sourceConversationId: conv, recordedAt: statedAt, origin: "ai-extracted", schemaVersion: 1,
  } as unknown as ProfileClaim;
}

test("意思：利用拒否は表記ゆれで統合される全 slot に届く（統合範囲と意思の範囲の一致）", () => {
  // 設定画面は統合された事実の代表 slot だけを記録する（project には値がなく anchor は空）
  const rec = willRecord({ kind: "refuse-use", slot: "project:マラソン練習", category: "project", anchorTerms: [] });
  const a = projClaim("project:マラソン練習", "マラソン練習をしている", "2026-11-20T10:00:00.000Z", "convA");
  const b = projClaim("project:マラソンの練習", "マラソンの練習をしている", "2026-11-21T10:00:00.000Z", "convB");
  // 統合前の claim の両方に意思が届く
  assert.equal(applyWillToClaims([a, b], [rec]).length, 0);
  // 配送経路（facts 計算の前段）でも前提にならない
  const memories = [mem("mA", applyWillToClaims([a], [rec])), mem("mB", applyWillToClaims([b], [rec]))];
  assert.equal(computeProfileFacts(memories).filter((f) => f.category === "project").length, 0);
  // 対照：意思がなければ2つの claim は代表 slot の前提として現れる（統合そのものの確認）
  assert.ok(computeProfileFacts([mem("mA", [a]), mem("mB", [b])]).some((f) => f.slot === "project:マラソン練習"));
});

test("意思：統合されない別の前提には拒否が届かない（過剰な拒否の防止）", () => {
  const rec = willRecord({ kind: "refuse-use", slot: "project:マラソン練習", category: "project", anchorTerms: [] });
  const swim = projClaim("project:水泳練習", "水泳練習をしている", "2026-11-20T10:00:00.000Z", "convA");
  const tax = projClaim("project:確定申告", "確定申告の準備をしている", "2026-11-20T10:00:00.000Z", "convA");
  assert.equal(applyWillToClaims([swim, tax], [rec]).length, 2);
  // カテゴリが違えば、キー部分が似ていても届かない
  const goalClaim = { ...projClaim("goal:マラソンの練習", "マラソンの練習を目標にしている", "2026-11-20T10:00:00.000Z", "convA"), category: "goal" } as unknown as ProfileClaim;
  assert.equal(applyWillToClaims([goalClaim], [rec]).length, 1);
});

test("意思：統合の対象外カテゴリ（household・単一値）では slot 類似度で広げない", () => {
  const recH = willRecord({ kind: "refuse-use", slot: "household:parent", category: "household", anchorTerms: [] });
  const parentsClaim = { ...childClaim, id: "clw9", slot: "household:parents" } as unknown as ProfileClaim;
  assert.equal(applyWillToClaims([parentsClaim], [recH]).length, 1);
  const recO = willRecord({ kind: "refuse-use", slot: "occupation:看護師", category: "occupation", anchorTerms: [] });
  const occClaim = {
    id: "clo1", category: "occupation", slot: "occupation:看護師として勤務", value: "看護師", statement: "看護師として勤務している",
    tense: "current", change: "none", stated: "explicit", quote: "看護師として勤務している", statedAt: "2026-11-20T10:00:00.000Z",
    sourceConversationId: "convA", recordedAt: "2026-11-20T10:00:00.000Z", origin: "ai-extracted", schemaVersion: 1,
  } as unknown as ProfileClaim;
  assert.equal(applyWillToClaims([occClaim], [recO]).length, 1);
});

test("意思：保存拒否も表記ゆれ slot の draft を遮断する", () => {
  const rec = willRecord({ kind: "refuse-profile", slot: "project:マラソン練習", category: "project", anchorTerms: [] });
  const draft = { slot: "project:マラソンの練習", category: "project", statement: "マラソンの練習をしている" };
  assert.equal(draftBlockedByWill([rec], draft), true);
});

test("意思：会話中の拒否（代表でない表記）は、同じ前提グループの別表記 claim にも届く（Issue #77 の再現ケース）", () => {
  // 保存済み claim：マラソン練習（代表、11/18）とマラソン練習メニュー（11/20）が1つの前提に統合されている
  const a = projClaim("project:マラソン練習", "マラソン練習をしている", "2026-11-18T10:00:00.000Z", "convA");
  const b = projClaim("project:マラソン練習メニュー", "マラソン練習メニューを作った", "2026-11-20T10:00:00.000Z", "convB");
  // 会話中の保存拒否で作られる記録：拒否された claim 自身の slot（代表ではない）。project には値がなく anchor は空
  const rec = willRecord({ kind: "refuse-profile", slot: "project:マラソンの練習の記録", category: "project", anchorTerms: [] });
  // 対照：1対1の照合だけでは b に届かない（記録↔b の類似度は 0.44）
  assert.equal(draftBlockedByWill([rec], b), false);
  // グループ単位では、claim が別々の Memory に分かれていても前提ごと外れる
  const keptA = applyWillToClaims([a], [rec], [a, b]);
  const keptB = applyWillToClaims([b], [rec], [a, b]);
  assert.equal(keptA.length + keptB.length, 0);
  assert.equal(computeProfileFacts([mem("mA", keptA), mem("mB", keptB)]).filter((f) => f.category === "project").length, 0);
  // 対照：意思がなければ2つの claim は代表 slot の前提として現れる
  assert.ok(computeProfileFacts([mem("mA", [a]), mem("mB", [b])]).some((f) => f.slot === "project:マラソン練習"));
});

test("意思：同じ会話で拒否と別表記の claim が同時に出ても、グループ単位で保存しない（Issue #77）", () => {
  const a = projClaim("project:マラソン練習", "マラソン練習をしている", "2026-11-18T10:00:00.000Z", "convA");
  const b = projClaim("project:マラソン練習メニュー", "マラソン練習メニューを作った", "2026-11-20T10:00:00.000Z", "convA");
  const refusedClaim = projClaim("project:マラソンの練習の記録", "マラソンの練習の記録をつけている", "2026-11-21T10:00:00.000Z", "convA");
  const { kept, inputs } = resolveCaptureRefusals([a, b, refusedClaim], [{ text: "マラソンの練習の記録をつけている。でも覚えないで" }]);
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].slot, "project:マラソンの練習の記録");
  // 拒否された claim 本人だけでなく、同じ前提グループの別表記（マラソン練習メニュー）も保存されない
  assert.equal(kept.length, 0);
});

test("意思：保存拒否は、文脈のグループを介して別表記の新しい draft も遮断する（Issue #77）", () => {
  const rec = willRecord({ kind: "refuse-profile", slot: "project:マラソンの練習の記録", category: "project", anchorTerms: [] });
  const a = projClaim("project:マラソン練習", "マラソン練習をしている", "2026-11-18T10:00:00.000Z", "convA");
  const b = projClaim("project:マラソン練習メニュー", "マラソン練習メニューを作った", "2026-11-20T10:00:00.000Z", "convB");
  const draft = {
    slot: "project:マラソン練習メニュー", category: "project", statement: "マラソン練習メニューを作った",
    statedAt: "2026-12-01T10:00:00.000Z", id: "draft-i77",
  };
  // 文脈がなければ1対1では届かない（類似度 0.44）
  assert.equal(draftBlockedByWill([rec], draft), false);
  // 保存済み claim の文脈があれば、同じ前提グループとして遮断する
  assert.equal(draftBlockedByWill([rec], draft, [a, b]), true);
});

test("意思：代表 slot が変わっても、意思は前提グループに追随する（Issue #77）", () => {
  const rec = willRecord({ kind: "refuse-profile", slot: "project:マラソンの練習の記録", category: "project", anchorTerms: [] });
  const a = projClaim("project:マラソン練習", "マラソン練習をしている", "2026-11-18T10:00:00.000Z", "convA");
  const b = projClaim("project:マラソン練習メニュー", "マラソン練習メニューを作った", "2026-11-20T10:00:00.000Z", "convB");
  // より古い claim が現れて代表が「マラソン練習会」に変わっても、グループごと外れ続ける
  const a0 = projClaim("project:マラソン練習会", "マラソン練習会に出ている", "2026-11-17T10:00:00.000Z", "convA0");
  assert.equal(applyWillToClaims([a0, a, b], [rec]).length, 0);
  // 代表と記録が直接は統合されなくても（類似度 0.57）、成員との統合（0.80）を介してグループ全体に届く
  const a0b = projClaim("project:マラソン本番練習", "マラソン本番練習をしている", "2026-11-17T10:00:00.000Z", "convA0");
  assert.equal(applyWillToClaims([a0b, a], [rec]).length, 0);
});

test("意思：グループ単位でも、統合されない別の前提・別カテゴリには届かない（Issue #77）", () => {
  const rec = willRecord({ kind: "refuse-profile", slot: "project:マラソンの練習の記録", category: "project", anchorTerms: [] });
  const a = projClaim("project:マラソン練習", "マラソン練習をしている", "2026-11-18T10:00:00.000Z", "convA");
  const swim = projClaim("project:水泳練習", "水泳練習をしている", "2026-11-19T10:00:00.000Z", "convA");
  assert.equal(applyWillToClaims([swim], [rec], [a, swim]).length, 1);
  // カテゴリが違えば、キー部分が記録と似ていても届かない
  const goalClaim = { ...projClaim("goal:マラソンの練習", "マラソンの練習を目標にしている", "2026-11-19T10:00:00.000Z", "convA"), category: "goal" } as unknown as ProfileClaim;
  assert.equal(applyWillToClaims([goalClaim], [rec], [a, goalClaim]).length, 1);
});

test("意思：保存拒否は別カテゴリで再抽出されても anchor で遮断する", () => {
  const rec = willRecord({ kind: "refuse-profile", slot: "household:other:同居", anchorTerms: ["父と同居している"] });
  const draft = { slot: "project:介護", category: "project", statement: "父と同居して介護している", key: "介護" };
  assert.equal(draftBlockedByWill([rec], draft), true);
  // 利用拒否だけでは保存は止めない（種類の区別）
  const useOnly = willRecord({ kind: "refuse-use", slot: "household:other:同居", anchorTerms: ["父と同居している"] });
  assert.equal(draftBlockedByWill([useOnly], draft), false);
});

test("意思：記録の往復（serialize→parse）と壊れた入力への耐性", () => {
  const rec = willRecord({ kind: "retract", slot: "residence:primary", anchorTerms: ["名古屋"] });
  const back = parseProfileWillState(serializeProfileWillState({ version: 1, records: [rec] }));
  assert.equal(back.records.length, 1);
  assert.equal(back.records[0].kind, "retract");
  assert.deepEqual(parseProfileWillState("{not json"), emptyProfileWillState());
  assert.deepEqual(parseProfileWillState(42), emptyProfileWillState());
});

test("意思：同期の統合は和集合で、新しい解除が古い有効状態に巻き戻らない", () => {
  const active = willRecord({ id: "w-fixed", kind: "refuse-use", slot: "household:child", updatedAt: "2026-11-25T00:00:00.000Z" });
  const releasedNewer: ProfileWillRecord = { ...active, status: "released", releasedAt: "2026-11-27T00:00:00.000Z", updatedAt: "2026-11-27T00:00:00.000Z" };
  const other = willRecord({ kind: "refuse-profile", slot: "household:partner" });
  const merged = mergeProfileWillStates({ version: 1, records: [active] }, { version: 1, records: [releasedNewer, other] });
  assert.equal(merged.records.length, 2);
  assert.equal(merged.records.find((r) => r.id === "w-fixed")?.status, "released");
});

test("意思：同じ内容の記録は重複して作られない", () => {
  const s0 = emptyProfileWillState();
  const a = addWillRecord(s0, { kind: "refuse-use", slot: "household:child", anchorTerms: ["双子の子どもがいる"] }, { newId: () => "w-a", now: "2026-11-25T00:00:00.000Z" });
  const b = addWillRecord(a.state, { kind: "refuse-use", slot: "household:child", anchorTerms: ["双子の子どもがいる"] }, { newId: () => "w-b", now: "2026-11-26T00:00:00.000Z" });
  assert.equal(b.state.records.length, 1);
});

// ---- 時間情報：期限のある目標は期限で鮮度を判断する ----

function goalClaim(statement: string, statedAt: string, conv: string): ProfileClaim {
  return {
    id: "cl" + ++seq, category: "goal", slot: "goal:情報処理資格取得", statement, tense: "planned", change: "none",
    stated: "explicit", quote: statement, statedAt, sourceConversationId: conv, recordedAt: statedAt,
    origin: "ai-extracted", schemaVersion: 1,
  };
}

test("期限のある目標は、90日を超えても期限までは配送され、期限を過ぎると外れる", () => {
  const facts = computeProfileFacts([
    mem("m1", [goalClaim("来年の春までに情報処理の資格を取得する", "2026-11-20T10:00:00.000Z", "convA")]),
  ]);
  assert.equal(facts[0].status, "planned");
  // +120日（期限は翌年5月末）でも届く
  const sel = selectProfileContext(facts, { userTexts: ["資格の勉強、進んでいる？"], nowMs: Date.parse("2027-03-20T12:00:00.000Z") });
  assert.ok(sel.relevant.some((i) => i.text === "予定：来年の春までに情報処理の資格を取得する（期限の目安：2027年5月）"), "相対的な期限には絶対的な年月が添えられる");
  // 期限を過ぎたら外れる
  const sel2 = selectProfileContext(facts, { userTexts: ["資格の勉強、進んでいる？"], nowMs: Date.parse("2027-06-15T12:00:00.000Z") });
  assert.equal(sel2.relevant.length, 0);
});

test("期限のない予定は従来どおり90日で外れる", () => {
  const planClaim: ProfileClaim = {
    id: "cl" + ++seq, category: "residence", slot: "residence:primary", value: "大阪", statement: "大阪に引っ越す", tense: "planned", change: "none",
    stated: "explicit", quote: "大阪に引っ越す", statedAt: "2026-08-01T20:00:00.000Z", sourceConversationId: "convA", recordedAt: "2026-08-01T20:00:00.000Z",
    origin: "ai-extracted", schemaVersion: 1,
  };
  const facts = computeProfileFacts([mem("m1", [planClaim])]);
  const sel = selectProfileContext(facts, { userTexts: ["引っ越しの準備はどう？"], nowMs: NOW });
  assert.equal(sel.core.length + sel.relevant.length, 0);
});

test("現在値：置換済みの住まいを改めて述べれば、その事実も現在値に戻る", () => {
  const facts = computeProfileFacts([
    mem("m1", [resClaim("東京", "東京に住んでいる", "2026-09-01T20:00:00.000Z", "convA")]),
    mem("m2", [resClaim("大阪", "大阪に住んでいる", "2026-10-01T20:00:00.000Z", "convB", { change: "began", quote: "大阪へ引っ越した" })]),
    mem("m3", [resClaim("東京", "東京に住んでいる", "2026-11-01T20:00:00.000Z", "convC")]),
  ]);
  const current = facts.filter((f) => f.status === "current");
  assert.deepEqual(new Set(current.map((f) => f.statement)), new Set(["東京に住んでいる", "大阪に住んでいる"]));
});

test("意思の厳密な読み取り：無い場合は空、壊れている場合は null（記録なしと区別する）", () => {
  assert.deepEqual(parseProfileWillStateStrict(null), emptyProfileWillState());
  assert.deepEqual(parseProfileWillStateStrict(undefined), emptyProfileWillState());
  assert.deepEqual(parseProfileWillStateStrict(""), emptyProfileWillState());
  const state = addWillRecord(emptyProfileWillState(), { kind: "refuse-use", slot: "household:child", anchorTerms: ["子ども"] }, { newId: () => "wstrict", now: "2026-11-25T00:00:00.000Z" }).state;
  assert.deepEqual(parseProfileWillStateStrict(serializeProfileWillState(state)), state);
  assert.equal(parseProfileWillStateStrict("{壊れたJSON"), null);
  assert.equal(parseProfileWillStateStrict("[1,2,3]"), null);
  assert.equal(parseProfileWillStateStrict('{"records":"配列ではない"}'), null);
  assert.equal(parseProfileWillStateStrict(42), null);
  // fail-soft な通常読み取りは従来どおり空として扱う（表示用）
  assert.deepEqual(parseProfileWillState("{壊れたJSON"), emptyProfileWillState());
});

test("意思記録の削除は tombstone として同期を越えて伝わり、復活しない", () => {
  const rec = willRecord({ slot: "household:child", anchorTerms: ["子ども"] });
  const deviceState = { version: 1 as const, records: [rec] };
  // 端末で削除 → 状態として残る（物理削除ではない）
  const removed = removeWillRecord(deviceState, rec.id, "2026-11-27T00:00:00.000Z");
  assert.equal(removed.records.length, 1);
  assert.equal(removed.records[0].status, "removed");
  // 削除された記録は効力を持たない
  assert.equal(applyWillToClaims([childClaim], removed.records).length, 1);
  // Vault 側に古い有効な写しが残っていても、統合では新しい削除が勝つ
  const vaultState = { version: 1 as const, records: [{ ...rec }] };
  const merged = mergeProfileWillStates(removed, vaultState);
  assert.equal(merged.records.find((r) => r.id === rec.id)?.status, "removed");
  // 往復（保存→読み直し）でも tombstone は保持される
  assert.equal(parseProfileWillState(serializeProfileWillState(merged)).records[0].status, "removed");
  // 削除の後に同じ内容を再び拒否すれば、新しい有効な記録として作られる
  const readded = addWillRecord(merged, { kind: "refuse-use", slot: "household:child", anchorTerms: ["子ども"] }, { newId: () => "w-readded", now: "2026-11-28T00:00:00.000Z" });
  assert.equal(readded.record.status, "active");
  assert.equal(readded.record.id, "w-readded");
});

test("意思：拒否の記録がない古いバックアップと統合しても、拒否は消えない（和集合）", () => {
  const rec = willRecord({ slot: "household:child", anchorTerms: ["子ども"] });
  const current = { version: 1 as const, records: [rec] };
  // 意思の仕組みより前のバックアップ（記録そのものがない状態）との統合
  const merged = mergeProfileWillStates(current, emptyProfileWillState());
  assert.equal(merged.records.length, 1);
  assert.equal(merged.records[0].status, "active");
  assert.equal(applyWillToClaims([childClaim], merged.records).length, 0);
  const mergedReverse = mergeProfileWillStates(emptyProfileWillState(), current);
  assert.equal(mergedReverse.records.length, 1);
  assert.equal(applyWillToClaims([childClaim], mergedReverse.records).length, 0);
});

test("意思ファイルの読み取りエラー分類：無い場合だけ「記録なし」、読み取り失敗は区別する", () => {
  assert.equal(isProfileWillMissingFileError(new DOMException("missing", "NotFoundError")), true);
  assert.equal(isProfileWillMissingFileError({ name: "NotFoundError" }), true);
  assert.equal(isProfileWillMissingFileError(new DOMException("unreadable", "NotReadableError")), false);
  assert.equal(isProfileWillMissingFileError(new DOMException("denied", "NotAllowedError")), false);
  assert.equal(isProfileWillMissingFileError(new Error("boom")), false);
  assert.equal(isProfileWillMissingFileError(null), false);
  assert.equal(isProfileWillMissingFileError("NotFoundError"), false);
});

test("意思：新しい端末への取り込みで、有効な記録も tombstone もそのまま移る", () => {
  const rec = willRecord({ slot: "household:child", anchorTerms: ["子ども"] });
  const removed = removeWillRecord({ version: 1 as const, records: [rec] }, rec.id, "2026-11-27T00:00:00.000Z");
  const imported = mergeProfileWillStates(emptyProfileWillState(), removed);
  assert.equal(imported.records.length, 1);
  assert.equal(imported.records[0].status, "removed");
  const activeImported = mergeProfileWillStates(emptyProfileWillState(), { version: 1 as const, records: [rec] });
  assert.equal(activeImported.records[0].status, "active");
  assert.equal(applyWillToClaims([childClaim], activeImported.records).length, 0);
});

// ---- 意思の認識と抽出の分離（2026-11-30 実機確認 A-1 の穴への対応） ----

test("standalone refusal: claim が無くても、拒否は話題語だけで記録の入力になる（事実の内容は含まない）", () => {
  const inputs = deriveStandaloneRefusals(["双子の子どもが生まれたばかりなんだ。でも、子どものことは覚えないでほしい"]);
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].slot, "household:child");
  assert.ok(inputs[0].anchorTerms.includes("子ども"));
  const json = JSON.stringify(inputs[0]);
  assert.ok(!json.includes("生まれた") && !json.includes("statement") && !json.includes("quote"));
});

test("standalone refusal: 対象が特定できない曖昧な拒否は記録を作らない", () => {
  assert.deepEqual(deriveStandaloneRefusals(["それは覚えないでほしい"]), []);
  assert.deepEqual(deriveStandaloneRefusals(["なんとなく忘れて"]), []);
});

test("standalone refusal: 後日の会話で同じ事実が抽出されても、拒否が保存を止める", () => {
  const input = deriveStandaloneRefusals(["双子の子どもが生まれたばかりなんだ。でも、子どものことは覚えないでほしい"])[0];
  const { record } = addWillRecord(emptyProfileWillState(), input, { newId: () => "w-standalone", now: "2026-11-30T00:00:00.000Z" });
  const laterChildDraft = { slot: "household:child", category: "household", statement: "双子の子どもがいる", value: undefined, key: undefined };
  assert.equal(draftBlockedByWill([record], laterChildDraft), true);
  const occupationDraft = { slot: "occupation:primary", category: "occupation", statement: "製造業で品質管理の仕事をしている", value: "製造業", key: undefined };
  assert.equal(draftBlockedByWill([record], occupationDraft), false);
});

test("standalone refusal: 拒否より前に保存されていた claim も、前提には使われない", () => {
  const input = deriveStandaloneRefusals(["子どものことは覚えないでほしい"])[0];
  const { record } = addWillRecord(emptyProfileWillState(), input, { newId: () => "w-standalone2", now: "2026-11-30T00:00:00.000Z" });
  assert.equal(record.kind, "refuse-profile");
  assert.equal(applyWillToClaims([childClaim], [record]).length, 0);
});

test("standalone refusal: slot が決まらない話題（健康）は anchor だけで記録する", () => {
  const inputs = deriveStandaloneRefusals(["通院のことは覚えないでほしい"]);
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].slot, undefined);
  assert.ok(inputs[0].anchorTerms.includes("通院"));
});

// ---- P2①：同一会話内で後から示された拒否も、その Capture の保存に反映される ----

const occClaimShape = {
  id: "cl-occ", category: "occupation", slot: "occupation:primary", statement: "製造業で品質管理の仕事をしている", value: "製造業",
  quote: "仕事は製造業で品質管理をしている",
};

test("P2-1: 先に話した事実へ後から拒否しても、その Capture で保存されない", () => {
  const { kept, inputs } = resolveCaptureRefusals([childClaim, occClaimShape], [
    { text: "子どもの話は覚えないで", precedingUserText: "双子の子どもが生まれたばかりなんだ" },
  ]);
  assert.deepEqual(kept.map((c) => c.id), ["cl-occ"]); // 無関係な職業の前提は失われない
  assert.ok(inputs.some((i) => i.slot === "household:child"));
});

test("P2-1: 「それは覚えないで」は、直前の発話に根拠がある場合だけ対象を特定できる", () => {
  const hit = resolveCaptureRefusals([childClaim], [
    { text: "それは覚えないで", precedingUserText: "双子の子どもが生まれたばかりなんだ" },
  ]);
  assert.equal(hit.kept.length, 0);
  assert.ok(hit.inputs.some((i) => i.slot === "household:child"));
  const miss = resolveCaptureRefusals([childClaim], [
    { text: "それは覚えないで", precedingUserText: "今日はいい天気だね" },
  ]);
  assert.equal(miss.kept.length, 1); // 本当に曖昧な場合は、記録も作らず claim も除かない
  assert.equal(miss.inputs.length, 0);
});

test("P2-1: 拒否の発話自体に根拠がある従来の変換も維持される", () => {
  const { kept, inputs } = resolveCaptureRefusals([childClaim], [
    { text: "双子の子どもが生まれたばかりなんだ。でも、子どものことは覚えないでほしい" },
  ]);
  assert.equal(kept.length, 0);
  assert.ok(inputs.some((i) => i.slot === "household:child"));
});

// ---- P2②：期限の注記で有効な目標が配送から黙って外れない ----

test("P2-2: 期限の注記込みで上限を超える有効な目標も、サーバーの整形で落ちない", () => {
  const stmt = ("来年の春までに情報処理の資格を取得する" + "あ".repeat(48)).slice(0, 48);
  assert.equal(stmt.length, 48);
  const text = `予定：${stmt}（期限の目安：2027年5月）`;
  assert.ok(text.length > 64, `前提として上限超過の長さであること: ${text.length}`);
  const out = sanitizeProfileContext({ core: [{ text, category: "goal", kind: "planned" }], relevant: [] });
  assert.equal(out.core.length, 1);
  assert.equal(out.core[0].text, text); // 期限情報は失われない
});

test("P2-2: 注記の無い言明は従来どおりの上限で判定される", () => {
  const tooLong = "あ".repeat(65);
  const out = sanitizeProfileContext({ core: [{ text: tooLong, category: "goal", kind: "planned" }], relevant: [] });
  assert.equal(out.core.length, 0);
  const atBound = "あ".repeat(64);
  const out2 = sanitizeProfileContext({ core: [{ text: atBound, category: "goal", kind: "planned" }], relevant: [] });
  assert.equal(out2.core.length, 1);
});

// ---- 再レビュー P2 3件（head 7b1a1a61）への対応 ----

test("P2-3: 明示された月（来年3月）がある期限は、その月で解決される", () => {
  const facts = computeProfileFacts([
    mem("m1", [goalClaim("来年3月までに情報処理の資格を取得する", "2026-11-20T10:00:00.000Z", "convA")]),
  ]);
  const sel = selectProfileContext(facts, { userTexts: ["資格の勉強、進んでいる？"], nowMs: Date.parse("2027-02-10T12:00:00.000Z") });
  assert.ok(sel.relevant.some((i) => i.text.includes("（期限の目安：2027年3月）")), "注記は12月ではなく3月になる");
  // 実際の期限（3月）を過ぎたら外れる（従来は12月まで配送され続けた）
  const sel2 = selectProfileContext(facts, { userTexts: ["資格の勉強、進んでいる？"], nowMs: Date.parse("2027-06-15T12:00:00.000Z") });
  assert.equal(sel2.relevant.length, 0);
});

let willSeq = 0;
function willRecordOf(slot: string, anchor: string, at: string) {
  const out = addWillRecord(emptyProfileWillState(), { kind: "refuse-profile", slot, anchorTerms: [anchor] }, { newId: () => `w-p2-${++willSeq}`, now: at });
  return out.record;
}

function fakeWillStore(initial: ReturnType<typeof emptyProfileWillState>, afterSnapshot?: () => void) {
  let current = initial;
  let snapshotted = false;
  return {
    get state() { return current; },
    async readState() { return current; },
    async readStateStrict() {
      const snap = current;
      snapshotted = true;
      return snap;
    },
    async updateState<T>(fn: (s: typeof current) => { state: typeof current; result: T }): Promise<T> {
      if (snapshotted && afterSnapshot) { afterSnapshot(); snapshotted = false; }
      const out = fn(current);
      current = out.state;
      return out.result;
    },
    addFromAnotherTab(rec: ReturnType<typeof willRecordOf>) { current = { version: 1, records: [...current.records, rec] }; },
  };
}

function fakeWillEnv(vaultState: ReturnType<typeof emptyProfileWillState> | null, paired = true) {
  let written: string | null = null;
  return {
    get written() { return written; },
    async readFile() { return vaultState ? serializeProfileWillState(vaultState) : null; },
    async writeFile(text: string) { written = text; },
    async isPairedVault() { return paired; },
  };
}

test("P2-4: 起動時同期は、別タブで追加された意思を古い状態で上書きしない", async () => {
  const recA = willRecordOf("household:child", "子ども", "2026-11-29T00:00:00.000Z");
  const recB = willRecordOf("household:partner", "配偶者", "2026-11-29T01:00:00.000Z");
  const recC = willRecordOf("occupation:primary", "職業", "2026-11-29T02:00:00.000Z");
  const store = fakeWillStore({ version: 1, records: [recA] }, () => store.addFromAnotherTab(recC));
  const env = fakeWillEnv({ version: 1, records: [recB] });
  await syncProfileWillWithVault(store as never, env as never);
  const ids = store.state.records.map((r) => r.id).sort();
  assert.deepEqual(ids, [recA.id, recB.id, recC.id].sort()); // A（端末）・B（Vault）・C（別タブ）が全部残る
  assert.ok(env.written && env.written.includes(recC.id)); // Vault への書き戻しも最終状態を使う
});

test("P2-5: ペアリングが確認できないフォルダからは、意思の記録を取り込まない", async () => {
  const recA = willRecordOf("household:child", "子ども", "2026-11-29T00:00:00.000Z");
  const recX = willRecordOf("household:partner", "配偶者", "2026-11-29T01:00:00.000Z");
  const store = fakeWillStore({ version: 1, records: [recA] });
  const env = fakeWillEnv({ version: 1, records: [recX] }, false);
  await assert.rejects(() => syncProfileWillWithVault(store as never, env as never));
  assert.deepEqual(store.state.records.map((r) => r.id), [recA.id]); // 端末の状態は変わらない
  assert.equal(env.written, null);
});

test("P2-6: 複合の関係語（兄弟・姉妹）は抱き合わせと誤判定されず保存される", () => {
  const r1 = run({ ...base, category: "household", relation: "sibling", statement: "兄弟がいる", quote: "兄弟がいる" }, "兄弟がいるから、実家のことは任せられる。");
  assert.equal(r1.drafts.length, 1);
  assert.equal(r1.drafts[0].slot, "household:sibling:兄弟", "一般的な兄弟は兄の事実と統合しない");
  const r2 = run({ ...base, category: "household", relation: "sibling", statement: "姉妹がいる", quote: "姉妹がいる" }, "姉妹がいるので、たまに集まる。");
  assert.equal(r2.drafts.length, 1);
  assert.equal(r2.drafts[0].slot, "household:sibling:姉妹", "一般的な姉妹は姉の事実と統合しない");
});

test("複合の一般表現は個別役割より先に照合し、別の事実として分ける（Codex P2）", () => {
  const cases = [
    ["sibling", "きょうだいがいる", "household:sibling:兄弟姉妹"],
    ["sibling", "兄妹がいる", "household:sibling:兄妹"],
    ["sibling", "姉弟がいる", "household:sibling:姉弟"],
    ["parent", "父母がいる", "household:parent:両親"],
    ["parent", "両親がいる", "household:parent:両親"],
    ["other", "祖父母がいる", "household:other:祖父母"],
    ["child", "子供たちがいる", "household:child:子ども"],
  ] as const;
  for (const [relation, statement, slot] of cases) {
    const r = run({ ...base, category: "household", relation, statement, quote: statement }, `${statement}。`);
    assert.equal(r.drafts.length, 1, `${statement}: 保存される`);
    assert.equal(r.drafts[0].slot, slot, `${statement}: 個別役割の事実と統合しない`);
  }
});

test("異なる household 役割キーは類似度で統合しない（祖父をオフにしても祖父母が残る）", () => {
  const memories = [
    mem("mg1", [hhClaim("household:other:祖父", "祖父がいる", TS, "convG1")]),
    mem("mg2", [hhClaim("household:other:祖父母", "祖父母がいる", TS, "convG2")]),
  ];
  const facts = computeProfileFacts(memories);
  assert.deepEqual(
    facts.filter((f) => f.status === "current").map((f) => f.slot).sort(),
    ["household:other:祖父", "household:other:祖父母"],
  );
  const rec = willRecord({ kind: "refuse-use", slot: "household:other:祖父", category: "household", anchorTerms: [] });
  const panel = profilePanelFacts(memories, [rec]);
  assert.deepEqual(panel.reflected.map((f) => f.slot), ["household:other:祖父母"]);
  assert.deepEqual(panel.notReflected.map((o) => o.fact.slot), ["household:other:祖父"]);
});

test("P2-7: 「再来年3月」の期限は再来年として解決される（来年の部分一致に引っかからない）", () => {
  const facts = computeProfileFacts([
    mem("m1", [goalClaim("再来年3月までに情報処理の資格を取得する", "2026-11-20T10:00:00.000Z", "convA")]),
  ]);
  const sel = selectProfileContext(facts, { userTexts: ["資格の勉強、進んでいる？"], nowMs: Date.parse("2027-06-15T12:00:00.000Z") });
  assert.ok(sel.relevant.some((i) => i.text.includes("（期限の目安：2028年3月）")), "2027年6月でも届き、注記は2028年3月");
  const sel2 = selectProfileContext(facts, { userTexts: ["資格の勉強、進んでいる？"], nowMs: Date.parse("2028-06-15T12:00:00.000Z") });
  assert.equal(sel2.relevant.length, 0);
});

test("P2-8: 拒否の記録には、拒否された事実の文そのものを残さない", () => {
  const residenceClaim = {
    id: "cl-res", category: "residence", slot: "residence:primary", statement: "東京に住んでいる", value: "東京",
    quote: "東京に住んでいるけど覚えないで",
  };
  const { kept, inputs } = resolveCaptureRefusals([residenceClaim], [
    { text: "東京に住んでいるけど覚えないで" },
  ]);
  assert.equal(kept.length, 0);
  assert.equal(inputs.length, 1);
  assert.deepEqual(inputs[0].anchorTerms, ["東京"]); // 値は断片として残るが、文は残らない
  assert.ok(!JSON.stringify(inputs[0]).includes("住んでいる"));
  // 値と slot だけでも、後日の同じ事実の抽出は止められる
  const state = addWillRecord(emptyProfileWillState(), inputs[0], { newId: () => "w-anchor", now: "2026-11-30T00:00:00.000Z" }).state;
  assert.equal(draftBlockedByWill(state.records, { slot: "residence:primary", category: "residence", statement: "東京に住んでいる" }), true);
});

// ---- 選択の説明（デバッグ専用）：選択結果との一致と、落ち理由の内訳 ----

function fact(partial: Partial<ProfileFact> & { slot: string; statement: string }): ProfileFact {
  return {
    category: "residence", status: "current", contested: false, pendingCount: 0, evidence: [],
    distinctConversations: 1, firstStatedAt: "2026-11-01T10:00:00.000Z", lastStatedAt: "2026-11-20T10:00:00.000Z",
    hasExplicitChange: false, ...partial,
  } as ProfileFact;
}
/** selectProfileContext がその事実について作る item の text（current は statement、planned は itemOf と同じ形） */
function expectedItemText(f: ProfileFact): string {
  return f.status === "planned" ? `予定：${f.statement}` : f.statement;
}
function assertAgreement(facts: ProfileFact[], userTexts: string[], nowMs: number) {
  const sel = selectProfileContext(facts, { userTexts, nowMs });
  const exps = explainProfileSelection(facts, { userTexts, nowMs });
  assert.equal(exps.length, facts.length, "説明は事実の件数と一致する");
  // 配送された item の集合（同じ文の事実が複数ありうるため、件数まで含めて比べる）
  const multiset = (keys: string[]) => {
    const m = new Map<string, number>();
    for (const k of keys) m.set(k, (m.get(k) ?? 0) + 1);
    return m;
  };
  // planned の item には期限の注記が付きうる（itemOf）。注記は付属情報なので、突き合わせでは取り除く
  const keyOf = (category: string, text: string) => `${category}\n${text.replace(/（期限の目安：\d{4}年\d{1,2}月）$/, "")}`;
  assert.deepEqual(
    multiset(exps.filter((e) => e.delivered === "core").map((e) => keyOf(e.category, expectedItemText(facts[exps.indexOf(e)])))),
    multiset(sel.core.map((i) => keyOf(i.category, i.text))),
    "core に配送された集合が選択と一致する"
  );
  assert.deepEqual(
    multiset(exps.filter((e) => e.delivered === "relevant").map((e) => keyOf(e.category, expectedItemText(facts[exps.indexOf(e)])))),
    multiset(sel.relevant.map((i) => keyOf(i.category, i.text))),
    "relevant に配送された集合が選択と一致する"
  );
  for (const [i, f] of facts.entries()) {
    const e = exps[i];
    assert.equal(e.slot, f.slot);
    assert.equal(e.category, f.category);
    assert.equal(e.status, f.status);
    // 説明に本文は含まれない（slot・カテゴリ・状態・判定・理由・実測値だけ）
    assert.deepEqual(Object.keys(e).sort(), ["category", "coreCandidate", "delivered", "dropReason", "lex", "slot", "status", "trigger"].filter((k) => k !== "dropReason" || e.dropReason !== undefined).sort());
    if (e.delivered === null) assert.ok(e.dropReason !== undefined, `落ちた理由がある: ${f.slot}`);
  }
}

test("説明：C3' の fixture で選択と一致する（配偶者は core、家族は relevant）", () => {
  const facts = computeProfileFacts([
    mem("m1", [occClaim("製造業で品質管理の仕事をしている", "2026-09-01T20:00:00.000Z", "convA")]),
    mem("m2", [occClaim("製造業で品質管理の仕事をしている", "2026-10-01T20:00:00.000Z", "convB")]),
    mem("m3", [hhClaim("household:partner", "妻がいる", "2026-11-20T10:00:00.000Z", "convC")]),
    mem("m4", [hhClaim("household:other:家族", "仙台に家族がいる", "2026-11-20T10:00:00.000Z", "convC")]),
  ]);
  assertAgreement(facts, ["今日は夕飯どうしようかな。"], NOW);
  assertAgreement(facts, ["家族のことで相談したい。"], NOW);
  const exps = explainProfileSelection(facts, { userTexts: ["今日は夕飯どうしようかな。"], nowMs: NOW });
  assert.equal(exps.find((e) => e.slot === "household:partner:配偶者")?.delivered, "core");
});

test("説明：落ち理由の内訳（係争中・変化の抑制・過去・鮮度・相対表現・一致なし）", () => {
  const nowMs = NOW;
  const contested = fact({ slot: "residence:primary", statement: "名古屋に住んでいる", contested: true });
  assert.equal(explainProfileSelection([contested], { userTexts: ["近所の話"], nowMs })[0].dropReason, "contested");
  const residence = fact({ slot: "residence:primary", statement: "名古屋に住んでいる" });
  assert.equal(explainProfileSelection([residence], { userTexts: ["名古屋に引っ越したんだ"], nowMs })[0].dropReason, "change-suppressed");
  const former = fact({ slot: "residence:primary", statement: "東京に住んでいた", status: "former" });
  assert.equal(explainProfileSelection([former], { userTexts: ["近所の話"], nowMs })[0].dropReason, "status-ineligible");
  const stalePlan = fact({ slot: "goal:資格", category: "goal", statement: "情報処理の資格を取得する", status: "planned", lastStatedAt: "2026-01-01T10:00:00.000Z" });
  assert.equal(explainProfileSelection([stalePlan], { userTexts: ["資格の話"], nowMs })[0].dropReason, "stale-plan");
  const relativePlan = fact({ slot: "project:英会話", category: "project", statement: "来月から英会話を始める", status: "planned" });
  assert.equal(explainProfileSelection([relativePlan], { userTexts: ["英会話の話"], nowMs })[0].dropReason, "planned-relative");
  const noMatch = explainProfileSelection([residence], { userTexts: ["今日は夕飯どうしようかな。"], nowMs })[0];
  assert.equal(noMatch.dropReason, "no-match");
  assert.equal(noMatch.trigger, false);
  assert.ok(noMatch.lex < 0.34, `実測の一致率が記録される: ${noMatch.lex}`);
});

test("説明：core と relevant の上限で落ちた事実は cap-overflow になる", () => {
  const mk = (slot: string, statement: string, extra: Partial<ProfileFact> = {}) => fact({
    slot, statement, category: "household", distinctConversations: 2, ...extra,
  });
  const facts = [
    mk("household:partner", "妻がいる"),
    mk("household:child", "子どもがいる"),
    mk("household:parent", "父がいる"),
    mk("household:sibling", "兄がいる"),
    mk("household:pet", "猫を飼っている"),
    mk("household:other:家族", "仙台に家族がいる", { distinctConversations: 1, lastStatedAt: "2026-01-01T10:00:00.000Z" }),
    mk("household:other:親戚", "親戚が近くに住んでいる", { distinctConversations: 1, lastStatedAt: "2026-03-01T10:00:00.000Z" }),
  ];
  const userTexts = ["家族のことで相談したい。"];
  assertAgreement(facts, userTexts, NOW);
  const exps = explainProfileSelection(facts, { userTexts, nowMs: NOW });
  // core は3件まで。残りは relevant の枠（合計6件まで）でも全ては入らず、最も弱い1件が上限で落ちる
  assert.equal(exps.filter((e) => e.delivered === "core").length, 3);
  assert.equal(exps.filter((e) => e.delivered !== null).length, 6);
  assert.equal(exps.find((e) => e.slot === "household:other:親戚")?.dropReason, "cap-overflow");
});

test("説明：core の件数上限で落ちた core 候補は、話題に一致しなくても cap-overflow になる（PR #86 の Codex P2）", () => {
  // 世帯の3件で core が埋まり、2会話の裏付けがある職業の前提が core に入らない場面。
  // 職業は話題に一致しないため relevant でも届かないが、配送を妨げたのは core の上限である
  // （世帯の3件が無ければ、職業は話題の一致なしでも core に届く）。
  const facts = [
    fact({ slot: "household:partner", category: "household", statement: "妻がいる", distinctConversations: 2 }),
    fact({ slot: "household:child", category: "household", statement: "子どもがいる", distinctConversations: 2 }),
    fact({ slot: "household:parent", category: "household", statement: "父がいる", distinctConversations: 2 }),
    fact({ slot: "occupation:primary", category: "occupation", statement: "製造業で品質管理の仕事をしている", distinctConversations: 2 }),
  ];
  const userTexts = ["今日は夕飯どうしようかな。"];
  assertAgreement(facts, userTexts, NOW);
  const occ = explainProfileSelection(facts, { userTexts, nowMs: NOW }).find((e) => e.slot === "occupation:primary");
  assert.equal(occ?.coreCandidate, true);
  assert.equal(occ?.delivered, null);
  assert.equal(occ?.trigger, false);
  assert.ok((occ?.lex ?? 1) < 0.34, `話題に一致していないこと: ${occ?.lex}`);
  assert.equal(occ?.dropReason, "cap-overflow");
});

test("説明：core の上限で落ちても話題に一致した core 候補は relevant で届く（cap-overflow にならない）", () => {
  const facts = [
    fact({ slot: "household:partner", category: "household", statement: "妻がいる", distinctConversations: 2 }),
    fact({ slot: "household:child", category: "household", statement: "子どもがいる", distinctConversations: 2 }),
    fact({ slot: "household:parent", category: "household", statement: "父がいる", distinctConversations: 2 }),
    fact({ slot: "occupation:primary", category: "occupation", statement: "製造業で品質管理の仕事をしている", distinctConversations: 2 }),
  ];
  const userTexts = ["仕事のことで相談したい。"];
  assertAgreement(facts, userTexts, NOW);
  const occ = explainProfileSelection(facts, { userTexts, nowMs: NOW }).find((e) => e.slot === "occupation:primary");
  assert.equal(occ?.delivered, "relevant");
  assert.equal(occ?.dropReason, undefined);
});

test("説明：core の文字数上限で落ちた core 候補も cap-overflow になる（件数に空きがあっても）", () => {
  // 60文字の言明2件で core の文字数上限（120）に達する。3件目以降は件数（上限3）に空きがあっても入らない
  const longStmt = (head: string) => (head + "、".repeat(60)).slice(0, 60);
  const facts = [
    fact({ slot: "household:partner", category: "household", statement: longStmt("妻がいる"), distinctConversations: 2 }),
    fact({ slot: "household:child", category: "household", statement: longStmt("子どもがいる"), distinctConversations: 2 }),
    fact({ slot: "household:parent", category: "household", statement: "父がいる", distinctConversations: 2 }),
    fact({ slot: "occupation:primary", category: "occupation", statement: "製造業で品質管理の仕事をしている", distinctConversations: 2 }),
  ];
  const userTexts = ["今日は夕飯どうしようかな。"];
  assertAgreement(facts, userTexts, NOW);
  const exps = explainProfileSelection(facts, { userTexts, nowMs: NOW });
  assert.equal(exps.filter((e) => e.delivered === "core").length, 2, "core は文字数上限で2件まで");
  const occ = exps.find((e) => e.slot === "occupation:primary");
  assert.equal(occ?.coreCandidate, true);
  assert.equal(occ?.delivered, null);
  assert.equal(occ?.dropReason, "cap-overflow");
});

test("説明：core 候補でない事実は、core の満杯・空きによらず no-match のまま（上限に帰属しない）", () => {
  const hh = (slot: string, statement: string) => fact({ slot, category: "household", statement, distinctConversations: 2 });
  const occWeak = () => fact({ slot: "occupation:primary", category: "occupation", statement: "製造業で品質管理の仕事をしている", distinctConversations: 1 });
  const userTexts = ["今日は夕飯どうしようかな。"];
  // core が満杯でも、core 候補でない職業（裏付け1会話だけ）が届かない理由は上限ではない
  const full = [hh("household:partner", "妻がいる"), hh("household:child", "子どもがいる"), hh("household:parent", "父がいる"), occWeak()];
  assertAgreement(full, userTexts, NOW);
  const occFull = explainProfileSelection(full, { userTexts, nowMs: NOW }).find((e) => e.slot === "occupation:primary");
  assert.equal(occFull?.coreCandidate, false);
  assert.equal(occFull?.delivered, null);
  assert.equal(occFull?.dropReason, "no-match");
  // core に空きがある場合も同じ
  const room = [hh("household:partner", "妻がいる"), occWeak()];
  assertAgreement(room, userTexts, NOW);
  const occRoom = explainProfileSelection(room, { userTexts, nowMs: NOW }).find((e) => e.slot === "occupation:primary");
  assert.equal(occRoom?.coreCandidate, false);
  assert.equal(occRoom?.dropReason, "no-match");
});

test("説明：選択との一致を、生成した事実と発言の組み合わせで広く確かめる", () => {
  // 決定的な疑似乱数（再現可能にするため固定シード）
  let seed = 20261204;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rnd() * arr.length)];
  const categories = ["household", "occupation", "residence", "project", "goal", "preference"] as const;
  const statements: Record<string, string[]> = {
    household: ["妻がいる", "子どもがいる", "父と同居している", "猫を飼っている"],
    occupation: ["製造業で品質管理の仕事をしている", "病院で看護師として勤務している"],
    residence: ["名古屋に住んでいる", "駅前に住んでいる"],
    project: ["マラソン練習を継続している", "英会話を勉強している"],
    goal: ["情報処理の資格を取得する", "来年の春までに情報処理の資格を取得する"],
    preference: ["コーヒーが好きだ", "辛い食べ物が苦手だ"],
  };
  const slots: Record<string, string[]> = {
    household: ["household:partner", "household:child", "household:parent", "household:pet", "household:other:家族"],
    occupation: ["occupation:primary"], residence: ["residence:primary"],
    project: ["project:マラソン", "project:英会話"], goal: ["goal:資格", "goal:起業"], preference: ["preference:コーヒー", "preference:辛い食べ物"],
  };
  const texts = ["今日は夕飯どうしようかな。", "家族のことで相談したい。", "仕事が忙しくてさ。", "名古屋に引っ越したんだ。", "資格の勉強、進んでいる？", "近所にもだいぶ慣れてきたよ。", "コーヒーでも飲もうか。", "猫の様子が気になる。"];
  for (let trial = 0; trial < 200; trial += 1) {
    const n = 1 + Math.floor(rnd() * 6);
    const facts: ProfileFact[] = [];
    const usedSlots = new Set<string>();
    for (let i = 0; i < n; i += 1) {
      const category = pick(categories);
      const slot = pick(slots[category]);
      if (usedSlots.has(slot)) continue;
      usedSlots.add(slot);
      const status = pick(["current", "current", "current", "planned", "former", "superseded"] as const);
      facts.push(fact({
        slot, category, statement: pick(statements[category]), status,
        contested: rnd() < 0.2, distinctConversations: 1 + Math.floor(rnd() * 3),
        hasExplicitChange: rnd() < 0.2,
        lastStatedAt: new Date(NOW - Math.floor(rnd() * 200) * 86400000).toISOString(),
      }));
    }
    assertAgreement(facts, [pick(texts), pick(texts)], NOW);
  }
});

// ---- 拒否への応答の正確さ：応答時点の検出（Capture と同じマーカー・同じ単独解決） ----

test("refusal notice: 拒否が無ければ null（AI 側の発話にマーカーがあっても検出しない）", () => {
  assert.equal(detectRefusalNotice([{ role: "user", content: "今日はいい天気だね" }], true), null);
  assert.equal(detectRefusalNotice([{ role: "assistant", content: "覚えないでほしい、という話でしたね" }], true), null);
  assert.equal(detectRefusalNotice([], true), null);
});

test("refusal notice: 対象が特定できる拒否は recordable（応答時点では見込みであり、完了ではない）", () => {
  const turns = [
    { role: "user", content: "息子が来月から小学生になる" },
    { role: "assistant", content: "おめでとうございます" },
    { role: "user", content: "子どものことは覚えないでほしい" },
  ];
  assert.deepEqual(detectRefusalNotice(turns, true), { status: "recordable" });
});

test("refusal notice: 対象が言葉だけでは特定できない拒否は target-unclear（記録を約束できない）", () => {
  assert.deepEqual(detectRefusalNotice([{ role: "user", content: "それは覚えないで" }], true), { status: "target-unclear" });
});

test("refusal notice: 状態は直近の拒否で判定する（前の拒否の対象が後の曖昧な拒否に効かない）", () => {
  const identifiableFirst = [
    { role: "user", content: "子どものことは覚えないでほしい" },
    { role: "assistant", content: "わかりました" },
    { role: "user", content: "それとは別のことだけど、それは覚えないで" },
  ];
  assert.deepEqual(detectRefusalNotice(identifiableFirst, true), { status: "target-unclear" });
  const ambiguousFirst = [
    { role: "user", content: "それは覚えないで" },
    { role: "assistant", content: "わかりました" },
    { role: "user", content: "やっぱり子どものことは覚えないでほしい" },
  ];
  assert.deepEqual(detectRefusalNotice(ambiguousFirst, true), { status: "recordable" });
});

test("refusal notice: Capture の会話全体の上限（話題グループ最大3件）から外れる直近の拒否は recordable にしない", () => {
  // Capture の単独解決は会話全体で最大3話題グループまで（lexicon の順に選択）。
  // 子ども・配偶者・両親で上限に達すると、4件目の仕事は単独の記録にならない。
  const crowdedOut = [
    { role: "user", content: "子どものことは覚えないでほしい" },
    { role: "assistant", content: "わかりました" },
    { role: "user", content: "妻のことも覚えないでほしい" },
    { role: "assistant", content: "わかりました" },
    { role: "user", content: "両親のことも覚えないでほしい" },
    { role: "assistant", content: "わかりました" },
    { role: "user", content: "仕事のことも覚えないでほしい" },
  ];
  assert.deepEqual(detectRefusalNotice(crowdedOut, true), { status: "target-unclear" });
  // Capture 側の選択そのものも同じ3件に固定されている（応答時点の判定が鏡像であること）。
  assert.deepEqual(
    deriveStandaloneRefusals(crowdedOut.filter((t) => t.role === "user").map((t) => t.content)).map((i) => i.slot),
    ["household:child", "household:partner", "household:parent"]
  );
  // 上限の内側なら、直近の拒否は従来どおり recordable。
  const withinCap = [
    { role: "user", content: "子どものことは覚えないでほしい" },
    { role: "assistant", content: "わかりました" },
    { role: "user", content: "妻のことも覚えないでほしい" },
    { role: "assistant", content: "わかりました" },
    { role: "user", content: "仕事のことも覚えないでほしい" },
  ];
  assert.deepEqual(detectRefusalNotice(withinCap, true), { status: "recordable" });
});

test("refusal notice: 1つの発話で上限を超える話題を挙げた拒否は recordable にしない（Codex P2・PR #81 ラウンド3）", () => {
  // 直近の発話だけで4話題グループ。Capture の単独解決は会話全体で最大3件のため、4件目
  // （仕事）は単独の記録にならない。直近の発話の話題を上限で切り捨てて数えると、その話題が
  // 見えなくなり、発話全体に「記録される見込み」を与えてしまう。
  const turns = [{ role: "user", content: "子ども、妻、両親、仕事のことは覚えないで" }];
  assert.deepEqual(detectRefusalNotice(turns, true), { status: "target-unclear" });
  // Capture 側の選択は従来どおり lexicon の順の最初の3件（応答側の判定が鏡像であること）。
  assert.deepEqual(deriveStandaloneRefusals(["子ども、妻、両親、仕事のことは覚えないで"]).map((i) => i.slot), [
    "household:child",
    "household:partner",
    "household:parent",
  ]);
  // 上限ちょうど（3話題）なら、その発話の話題はすべて選択に入るため recordable。
  assert.deepEqual(detectRefusalNotice([{ role: "user", content: "子ども、妻、仕事のことは覚えないで" }], true), { status: "recordable" });
  // 上限未満（2話題）も従来どおり recordable。
  assert.deepEqual(detectRefusalNotice([{ role: "user", content: "子どもと妻のことは覚えないで" }], true), { status: "recordable" });
});

test("refusal notice: 重複する話題は上限の件数を消費しない（同じグループの別の言い方・繰り返し）", () => {
  // 同じ話題グループの語を複数挙げても、話題グループは1件として数える：子ども・息子は同じ
  // グループなので、妻・両親と合わせても3グループ＝上限ちょうどで recordable。
  assert.deepEqual(detectRefusalNotice([{ role: "user", content: "子どもと息子、妻、両親のことは覚えないで" }], true), { status: "recordable" });
  assert.deepEqual(deriveStandaloneRefusals(["子どもと息子、妻、両親のことは覚えないで"]).map((i) => i.slot), [
    "household:child",
    "household:partner",
    "household:parent",
  ]);
  // 別の発話で同じグループを別の言い方で繰り返しても、上限の消費は増えない。
  const reworded = [
    { role: "user", content: "子どものことは覚えないでほしい" },
    { role: "assistant", content: "わかりました" },
    { role: "user", content: "息子と妻と両親のことも覚えないでほしい" },
  ];
  assert.deepEqual(detectRefusalNotice(reworded, true), { status: "recordable" });
  // 重複を除いても4グループになれば、上限超過として recordable にしない。
  assert.deepEqual(detectRefusalNotice([{ role: "user", content: "子どもと息子、妻、両親、仕事のことは覚えないで" }], true), {
    status: "target-unclear",
  });
});

test("refusal notice: 既存の意思記録がある話題は重複して作られず、既存記録があっても上限超過の話題は見込みに入らない", () => {
  // 前の会話で子どもの拒否が既に記録されている状態を作る。
  let state = emptyProfileWillState();
  let seq = 0;
  for (const input of deriveStandaloneRefusals(["子どものことは覚えないでほしい"])) {
    state = addWillRecord(state, input, { newId: () => `w-exist-${++seq}`, now: "2026-12-01T00:00:00.000Z" }).state;
  }
  assert.equal(state.records.filter((r) => r.slot === "household:child").length, 1);
  // 既存記録がある話題だけの拒否なら、見込みは recordable のまま（記録は既に存在する）。
  assert.deepEqual(detectRefusalNotice([{ role: "user", content: "子どものことは覚えないでほしい" }], true), { status: "recordable" });
  // 今回の会話で1つの発話が4話題を挙げた場合：既存記録があるのは子どもだけであり、今回の
  // Capture の単独解決も最大3件のため、4件目（仕事）は記録が作られない。既存記録の存在は
  // その見込みを変えない（記録されない対象に、保存・利用拒否を約束しない）。
  const utterance = "子ども、妻、両親、仕事のことは覚えないで";
  assert.deepEqual(detectRefusalNotice([{ role: "user", content: utterance }], true), { status: "target-unclear" });
  for (const input of deriveStandaloneRefusals([utterance])) {
    state = addWillRecord(state, input, { newId: () => `w-exist-${++seq}`, now: "2026-12-05T00:00:00.000Z" }).state;
  }
  // 子どもは重複して作られない（既存の記録がそのまま効く）。仕事は今回も記録が作られない。
  assert.equal(state.records.filter((r) => r.slot === "household:child").length, 1);
  assert.equal(state.records.some((r) => r.slot === "occupation:primary"), false);
});

test("refusal notice: 意思記録が読み取れない場合は will-unavailable（前提は倒れるが記録は約束できない）", () => {
  assert.deepEqual(detectRefusalNotice([{ role: "user", content: "子どものことは覚えないでほしい" }], false), { status: "will-unavailable" });
  assert.deepEqual(detectRefusalNotice([{ role: "user", content: "それは覚えないで" }], false), { status: "will-unavailable" });
});

test("refusal notice: マーカーは Capture と共有され、従来の6形すべてを検出する", () => {
  for (const form of ["覚えないで", "覚えるな", "記録しないで", "保存しないで", "忘れてほしい", "忘れてください"]) {
    assert.ok(REFUSAL_MARKER.test(`それは${form}`), form);
    assert.ok(detectRefusalNotice([{ role: "user", content: `それは${form}` }], true) !== null, form);
  }
});

test("refusal notice: 通知は拒否が直近の本人発言のターンだけ（後続の無関係なターンに付け続けない）", () => {
  const refusalThenOther = [
    { role: "user", content: "子どものことは覚えないでほしい" },
    { role: "assistant", content: "わかりました" },
    { role: "user", content: "今日はいい天気だね" },
  ];
  assert.equal(detectRefusalNotice(refusalThenOther, true), null, "notice does not follow every later turn");
  assert.equal(detectRefusalNotice(refusalThenOther, false), null, "will-unavailable notice is limited the same way");
  // the refusal turn itself still gets the notice, and a repeated refusal gets it again
  assert.deepEqual(detectRefusalNotice(refusalThenOther.slice(0, 1), true), { status: "recordable" });
  assert.deepEqual(
    detectRefusalNotice([...refusalThenOther, { role: "assistant", content: "そうですね" }, { role: "user", content: "やっぱり子どものことは覚えないでほしい" }], true),
    { status: "recordable" }
  );
  // limiting the notice does not limit will control: Capture-side standalone refusal
  // derivation over the whole conversation is unchanged
  assert.deepEqual(deriveStandaloneRefusals(["子どものことは覚えないでほしい", "今日はいい天気だね"]).map((i) => i.slot), ["household:child"]);
});

test("意思：計画の使い回し（prepareWillApplication）は Memory ごとの再計算と結果が一致する（Issue #77）", () => {
  // 配送・設定画面の形：claim 全体で一度だけ計画を作り、Memory ごとに絞り込む。
  // 従来の「Memory ごとに全体を文脈として渡して再計算する」呼び方と、残る claim が完全に一致すること。
  const a = projClaim("project:マラソン練習", "マラソン練習をしている", "2026-11-18T10:00:00.000Z", "convA");
  const b = projClaim("project:マラソン練習メニュー", "マラソン練習メニューを作った", "2026-11-20T10:00:00.000Z", "convB");
  const swim = projClaim("project:水泳練習", "水泳練習をしている", "2026-11-19T10:00:00.000Z", "convA");
  const groups: ProfileClaim[][] = [[a], [b], [swim], [childClaim]];
  const all = groups.flat();
  const records = [
    willRecord({ kind: "refuse-profile", slot: "project:マラソンの練習の記録", category: "project", anchorTerms: [] }),
    willRecord({ kind: "refuse-use", slot: "household:child", anchorTerms: ["双子の子どもがいる"] }),
  ];
  const plan = prepareWillApplication(records, all);
  const ids = (cs: readonly ProfileClaim[]) => cs.map((c) => c.id);
  for (const g of groups) {
    assert.deepEqual(ids(filterClaimsWithWillPlan(g, plan)), ids(applyWillToClaims(g, records, all)));
  }
  // 実質の結果：マラソンの前提グループと子どもの前提は外れ、水泳は残る
  assert.deepEqual(groups.map((g) => filterClaimsWithWillPlan(g, plan).length), [0, 0, 1, 0]);
  // 記録が無ければ計画でも何も外れない
  const emptyPlan = prepareWillApplication([], all);
  assert.deepEqual(groups.map((g) => filterClaimsWithWillPlan(g, emptyPlan).length), [1, 1, 1, 1]);
});

// ---- 小修正A：relevant トリガー語（長男・次男等） ----

test("trigger: 長男・次男・長女・次女の発言で household の前提が relevant に届く", () => {
  const facts = computeProfileFacts([
    mem("m1", [hhClaim("household:other:家族", "仙台に家族がいる", "2026-11-20T10:00:00.000Z", "convA")]),
  ]);
  for (const text of ["長男が熱を出した", "次男が泣き叫んでいる", "長女の保育園の話", "次女が寝ない"]) {
    const sel = selectProfileContext(facts, { userTexts: [text], nowMs: NOW });
    assert.ok(sel.relevant.some((i) => i.text === "仙台に家族がいる"), text);
  }
  const none = selectProfileContext(facts, { userTexts: ["今日は夕飯どうしようかな。"], nowMs: NOW });
  assert.equal(none.relevant.length, 0);
});

test("G1: 「車の中が落ち着く」は好みとして保存される（ホーム前提質問の回答）", () => {
  const r = run({ ...base, category: "preference", statement: "車の中が落ち着く", key: "落ち着く場所", quote: "車の中が落ち着く" }, "車の中が落ち着く。");
  assert.equal(r.drafts.length, 1);
});

test("G1: 「安心する／ほっとする」も好みの手がかりになる", () => {
  const a = run({ ...base, category: "preference", statement: "自宅の書斎にいると安心する", key: "安心する場所", quote: "自宅の書斎にいると安心する" }, "自宅の書斎にいると安心する。");
  assert.equal(a.drafts.length, 1);
  const b = run({ ...base, category: "preference", statement: "風呂に入るとほっとする", key: "ほっとする時間", quote: "風呂に入るとほっとする" }, "風呂に入るとほっとする。");
  assert.equal(b.drafts.length, 1);
});

// ---- 前提の形（2026-12-22）：事実ごとに増える／反映スイッチ（2026-12-23） ----

test("形：長男・次男・妻は別々の前提として並ぶ（固定枠で奪い合わない）", () => {
  const wife = run({ ...base, category: "household", relation: "partner", key: "妻", statement: "妻がいる", quote: "妻と買い物に行った" }, "妻と買い物に行った。");
  const elder = run({ ...base, category: "household", relation: "child", key: "長男", statement: "長男がいる", quote: "長男が熱を出した" }, "長男が熱を出した。");
  const younger = run({ ...base, category: "household", relation: "child", key: "次男", statement: "次男がいる", quote: "次男はまだ0歳だ" }, "次男はまだ0歳だ。");
  assert.equal(wife.drafts[0]?.slot, "household:partner:配偶者");
  assert.equal(elder.drafts[0]?.slot, "household:child:長男");
  assert.equal(younger.drafts[0]?.slot, "household:child:次男");
  const facts = computeProfileFacts([
    mem("mf1", [hhClaim(wife.drafts[0].slot, "妻がいる", TS, "convF1")]),
    mem("mf2", [hhClaim(elder.drafts[0].slot, "長男がいる", TS, "convF2")]),
    mem("mf3", [hhClaim(younger.drafts[0].slot, "次男がいる", TS, "convF3")]),
  ]);
  assert.deepEqual(new Set(facts.filter((f) => f.status === "current").map((f) => f.statement)), new Set(["次男がいる", "妻がいる", "長男がいる"]));
});

test("形：旧形式の固定 slot claim は言明から事実ごとに読み替えられ、新形式と統合される", () => {
  const legacy = hhClaim("household:child", "長男がいる", "2026-11-01T10:00:00.000Z", "convL1");
  assert.equal(effectiveProfileSlot(legacy), "household:child:長男");
  const facts = computeProfileFacts([
    mem("ml1", [legacy]),
    mem("ml2", [hhClaim("household:child:長男", "長男がいる", "2026-11-20T10:00:00.000Z", "convL2")]),
    mem("ml3", [hhClaim("household:child", "次男がいる", "2026-11-21T10:00:00.000Z", "convL3")]),
  ]);
  const current = facts.filter((f) => f.status === "current");
  assert.deepEqual(new Set(current.map((f) => f.statement)), new Set(["次男がいる", "長男がいる"]));
  assert.equal(current.find((f) => f.statement === "長男がいる")?.evidence.length, 2);
});

test("候補形成：本命・候補の検討中statementが検証を通る（Codex P1, PR #167）", () => {
  const a = run({ ...base, category: "preference", statement: "車の本命候補はアウトランダーである", key: "車の候補", quote: "本命はアウトランダー" }, "本命はアウトランダーなんだ。");
  assert.equal(a.drafts.length, 1, JSON.stringify(a.dropped));
  const b = run({ ...base, category: "preference", statement: "車の候補としてレクサスNXとアウトランダーを検討している", key: "車の候補", quote: "NXかアウトランダーで迷っている" }, "NXかアウトランダーで迷っている。");
  assert.equal(b.drafts.length, 1, JSON.stringify(b.dropped));
  const c = run({ ...base, category: "preference", statement: "ノアは好きじゃない", key: "車の好み", quote: "ノアは好きじゃない" }, "ノアは好きじゃないんだ。");
  assert.equal(c.drafts.length, 1, JSON.stringify(c.dropped));
});

test("形：所有物・趣味も前提として保存される", () => {
  const car = run({ ...base, category: "preference", statement: "車を持っている", key: "車", quote: "自分の車で出かけた" }, "自分の車で出かけた。");
  assert.equal(car.drafts.length, 1);
  const hobby = run({ ...base, category: "preference", statement: "趣味は釣りである", key: "趣味", quote: "趣味は釣りなんだ" }, "趣味は釣りなんだ。");
  assert.equal(hobby.drafts.length, 1);
});

test("反映スイッチ：オフにした前提は表示・配送から外れ、下部一覧からオンに戻る", () => {
  const wife = hhClaim("household:partner:配偶者", "妻がいる", TS, "convD1");
  const elder = hhClaim("household:child:長男", "長男がいる", TS, "convD1");
  const younger = hhClaim("household:child:次男", "次男がいる", TS, "convD1");
  const legacyElder = hhClaim("household:child", "長男がいる", TS, "convD2");
  const memories = [mem("md1", [wife, elder, younger]), mem("md2", [legacyElder])];
  // パネルの「反映しない」と同じ形の記録（実効 slot・値の anchor）
  const rec = willRecord({ kind: "refuse-use", slot: "household:child:長男", category: "household", anchorTerms: [] });
  const panel = profilePanelFacts(memories, [rec]);
  assert.deepEqual(panel.reflected.map((f) => f.statement).sort(), ["妻がいる", "次男がいる"]);
  assert.deepEqual(panel.notReflected.map((o) => o.fact.statement), ["長男がいる"]);
  assert.deepEqual(panel.notReflected[0].recordIds, [rec.id]);
  // 配送（前提の選択）にも長男は出ない
  const sel = selectProfileContext(panel.reflected, { userTexts: ["家族の話をしたい"], nowMs: Date.parse(TS) });
  assert.ok(![...sel.core, ...sel.relevant].some((i) => i.text.includes("長男")));
  // 記録自体は残り、解除（反映する）で前提に戻る。claim は物理削除されていない
  const released = releaseWillRecord({ version: 1, records: [rec] }, rec.id, "2026-12-23T10:00:00.000Z");
  const back = profilePanelFacts(memories, released.records);
  assert.deepEqual(back.reflected.map((f) => f.statement).sort(), ["妻がいる", "次男がいる", "長男がいる"]);
  assert.deepEqual(back.notReflected, []);
});

test("反映スイッチ：現在の東京をオフにしても置換済みの大阪は戻らず、東京は下部一覧に出て戻せる", () => {
  const osaka = resClaim("大阪", "大阪に住んでいる", "2026-11-01T10:00:00.000Z", "convD10");
  const tokyo = resClaim("東京", "東京に住んでいる", "2026-11-20T10:00:00.000Z", "convD11", { change: "began", quote: "東京へ転居した" });
  const memories = [mem("md10", [osaka]), mem("md11", [tokyo])];
  const fact = computeProfileFacts(memories).find((f) => f.status === "current")!;
  const at = "2026-12-23T10:00:00.000Z";
  const rec = willRecord({
    kind: "refuse-use", slot: fact.slot, category: "residence", anchorTerms: ["東京"],
    createdAt: at, updatedAt: at, ...endedCategoryCurrentMarker(fact, at)!,
  });
  const panel = profilePanelFacts(memories, [rec]);
  // 大阪は現在値へ戻らない（reflected に住まいの現在値は無い）
  assert.equal(panel.reflected.find((f) => f.category === "residence"), undefined);
  assert.deepEqual(panel.notReflected.map((o) => o.fact.slot), ["residence:東京"]);
  assert.deepEqual(panel.notReflected[0].recordIds, [rec.id]);
  const released = releaseWillRecord({ version: 1, records: [rec] }, rec.id, "2026-12-24T10:00:00.000Z");
  const back = profilePanelFacts(memories, released.records);
  assert.deepEqual(back.reflected.map((f) => f.slot), ["residence:東京"]);
  assert.deepEqual(back.notReflected, []);
});

test("既存撤回：撤回の意思は再形成を止め、別の子どもの前提には届かない（読み取り互換）", () => {
  const rec = willRecord({ kind: "retract", slot: "household:child:長男", category: "household", anchorTerms: [] });
  const elderDraft = { slot: "household:child:長男", category: "household", statement: "長男がいる", value: undefined, key: "長男" };
  const youngerDraft = { slot: "household:child:次男", category: "household", statement: "次男がいる", value: undefined, key: "次男" };
  assert.equal(draftBlockedByWill([rec], elderDraft), true);
  assert.equal(draftBlockedByWill([rec], youngerDraft), false);
  // 旧形式 claim には言明の事実キーで届き、次男の旧 claim は巻き込まない
  const legacyElder = hhClaim("household:child", "長男がいる", TS, "convD3");
  const legacyYounger = hhClaim("household:child", "次男がいる", TS, "convD3");
  assert.deepEqual(applyWillToClaims([legacyElder, legacyYounger], [rec]).map((c) => c.statement), ["次男がいる"]);
});

test("意思：旧形式の子ども全体への拒否は個別事実すべてに届く（意味を狭めない）", () => {
  const rec = willRecord({ kind: "refuse-profile", slot: "household:child", category: "household", anchorTerms: ["子ども"] });
  const elderDraft = { slot: "household:child:長男", category: "household", statement: "長男がいる", value: undefined, key: "長男" };
  const youngerDraft = { slot: "household:child:次男", category: "household", statement: "次男がいる", value: undefined, key: "次男" };
  assert.equal(draftBlockedByWill([rec], elderDraft), true);
  assert.equal(draftBlockedByWill([rec], youngerDraft), true);
});

test("意思：旧形式 claim「妻がいる」へ実効 slot の refuse-use が届く（Codex P1）", () => {
  // パネルは旧形式 claim を実効 slot（household:partner:配偶者）で表示し、「使わない」も
  // その slot で記録する。言明に「配偶者」の文字列は無く、household には value も無いため、
  // 照合対象にも実効 slot の正規化を適用しないと記録が届かなかった。
  const legacyWife = hhClaim("household:partner", "妻がいる", TS, "convW1");
  assert.equal(effectiveProfileSlot(legacyWife), "household:partner:配偶者");
  const rec = willRecord({ kind: "refuse-use", slot: "household:partner:配偶者", category: "household", anchorTerms: [] });
  const legacyYounger = hhClaim("household:child", "次男がいる", TS, "convW1");
  assert.deepEqual(applyWillToClaims([legacyWife, legacyYounger], [rec]).map((c) => c.statement), ["次男がいる"]);
  // 計画の使い回し（配送・パネルの経路）でも同じ
  const plan = prepareWillApplication([rec], [legacyWife, legacyYounger]);
  assert.deepEqual(filterClaimsWithWillPlan([legacyWife, legacyYounger], plan).map((c) => c.statement), ["次男がいる"]);
});

test("既存撤回：旧形式 claim「妻がいる」へ実効 slot の撤回が届き、復元でも復活しない（Codex P1）", () => {
  const legacyWife = hhClaim("household:partner", "妻がいる", TS, "convW2");
  const rec = willRecord({ kind: "retract", slot: "household:partner:配偶者", category: "household", anchorTerms: [] });
  // 古い claim が復元されても前提にしない
  assert.equal(applyWillToClaims([legacyWife], [rec]).length, 0);
  // 再形成（旧形式の draft・新形式の draft の両方）を止める
  assert.equal(draftBlockedByWill([rec], { slot: "household:partner", category: "household", statement: "妻がいる" }), true);
  assert.equal(draftBlockedByWill([rec], { slot: "household:partner:配偶者", category: "household", statement: "妻がいる", key: "妻" }), true);
  // 別の事実（次男の旧 claim）には届かない
  const legacyYounger = hhClaim("household:child", "次男がいる", TS, "convW2");
  assert.deepEqual(applyWillToClaims([legacyWife, legacyYounger], [rec]).map((c) => c.statement), ["次男がいる"]);
});

// ---- 前提の形（2026-12-22 Codex P1/P2）：住まい・職業も事実ごとに分かれ、意思は選んだ事実だけに届く ----

test("形：住まいは事実ごとに slot が分かれる（現在の東京と転居予定の大阪が並ぶ）", () => {
  const tokyo = resClaim("東京", "東京に住んでいる", TS, "convR1");
  const osakaPlan = resClaim("大阪", "大阪へ引っ越す予定である", "2026-11-21T10:00:00.000Z", "convR1", { tense: "planned" });
  // 旧形式 claim（residence:primary）は値から事実ごとの実効 slot に読み替えられる
  assert.equal(effectiveProfileSlot(tokyo), "residence:東京");
  assert.equal(effectiveProfileSlot(osakaPlan), "residence:大阪");
  const facts = computeProfileFacts([mem("mr1", [tokyo]), mem("mr2", [osakaPlan])]);
  assert.equal(facts.find((f) => f.status === "current")?.slot, "residence:東京");
  assert.equal(facts.find((f) => f.status === "planned")?.slot, "residence:大阪");
  // 新規 draft も事実ごとの slot で保存される
  const draft = run({ ...base, category: "residence", statement: "岐阜に住んでいる", value: "岐阜", quote: "岐阜に住んでいる" }, "岐阜に住んでいる。");
  assert.equal(draft.drafts[0]?.slot, "residence:岐阜");
});

test("意思：転居予定の大阪だけ反映しなくても現在の東京は残り、既存撤回も大阪だけに届く（Codex P2）", () => {
  const tokyo = resClaim("東京", "東京に住んでいる", TS, "convR2");
  const osakaPlan = resClaim("大阪", "大阪へ引っ越す予定である", "2026-11-21T10:00:00.000Z", "convR2", { tense: "planned" });
  const kyotoFormer = resClaim("京都", "京都に住んでいた", "2026-11-01T10:00:00.000Z", "convR0", { tense: "former" });
  const memories = [mem("mr3", [tokyo]), mem("mr4", [osakaPlan]), mem("mr5", [kyotoFormer])];
  const fact = computeProfileFacts(memories).find((f) => f.status === "planned")!;
  const off = willRecord({ kind: "refuse-use", slot: fact.slot, category: "residence", anchorTerms: ["大阪"] });
  const panel = profilePanelFacts(memories, [off]);
  assert.deepEqual(panel.reflected.map((f) => `${f.status}:${f.statement}`), ["current:東京に住んでいる"]);
  assert.deepEqual(panel.notReflected.map((o) => `${o.fact.status}:${o.fact.statement}`), ["planned:大阪へ引っ越す予定である"]);
  // 撤回の意思は大阪の再形成だけを止め、東京・将来の別の居住地は止めない
  const rec = willRecord({ kind: "retract", slot: fact.slot, category: "residence", anchorTerms: ["大阪"] });
  assert.equal(draftBlockedByWill([rec], { slot: "residence:大阪", category: "residence", statement: "大阪に住んでいる", value: "大阪" }), true);
  assert.equal(draftBlockedByWill([rec], { slot: "residence:primary", category: "residence", statement: "大阪に住んでいる", value: "大阪" }), true);
  assert.equal(draftBlockedByWill([rec], { slot: "residence:東京", category: "residence", statement: "東京に住んでいる", value: "東京" }), false);
  assert.equal(draftBlockedByWill([rec], { slot: "residence:京都", category: "residence", statement: "京都に住んでいる", value: "京都" }), false);
  assert.deepEqual(applyWillToClaims([tokyo, osakaPlan], [rec]).map((c) => c.statement), ["東京に住んでいる"]);
});

test("形・意思：職業も事実ごとに分かれ、予定の職業だけ反映しなくても現在の職業は残る", () => {
  const current = occClaim("製造業で品質管理の仕事をしている", TS, "convO1");
  const planned: ProfileClaim = {
    id: "cl-occ-plan", category: "occupation", slot: "occupation:primary", value: "看護師",
    statement: "看護師として働く予定である", tense: "planned", change: "none", stated: "explicit",
    quote: "看護師として働く予定である", statedAt: "2026-11-21T10:00:00.000Z",
    sourceConversationId: "convO1", recordedAt: "2026-11-21T10:00:00.000Z", origin: "ai-extracted", schemaVersion: 1,
  };
  assert.equal(effectiveProfileSlot(current), "occupation:品質管理");
  assert.equal(effectiveProfileSlot(planned), "occupation:看護師");
  const memories = [mem("mo1", [current]), mem("mo2", [planned])];
  const facts = computeProfileFacts(memories);
  assert.equal(facts.find((f) => f.status === "current")?.slot, "occupation:品質管理");
  const fact = facts.find((f) => f.status === "planned")!;
  const off = willRecord({ kind: "refuse-use", slot: fact.slot, category: "occupation", anchorTerms: ["看護師"] });
  const panel = profilePanelFacts(memories, [off]);
  assert.deepEqual(panel.reflected.map((f) => f.slot), ["occupation:品質管理"]);
  assert.deepEqual(panel.notReflected.map((o) => o.fact.slot), ["occupation:看護師"]);
  const rec = willRecord({ kind: "retract", slot: fact.slot, category: "occupation", anchorTerms: ["看護師"] });
  assert.equal(draftBlockedByWill([rec], { slot: "occupation:看護師", category: "occupation", statement: "看護師として勤務している", value: "看護師" }), true);
  assert.equal(draftBlockedByWill([rec], { slot: "occupation:品質管理", category: "occupation", statement: "製造業で品質管理の仕事をしている", value: "品質管理" }), false);
  assert.deepEqual(applyWillToClaims([current, planned], [rec]).map((c) => c.statement), ["製造業で品質管理の仕事をしている"]);
  // 新規 draft も事実ごとの slot
  const draft = run({ ...base, category: "occupation", statement: "病院で看護師として勤務している", value: "看護師", quote: "病院で看護師として勤務している" }, "病院で看護師として勤務している。夜勤もある。");
  assert.equal(draft.drafts[0]?.slot, "occupation:看護師");
});

test("意思：旧形式の residence:primary / occupation:primary の記録はカテゴリ全体に届く（意味を狭めない）", () => {
  const tokyo = resClaim("東京", "東京に住んでいる", TS, "convR3");
  const osaka = resClaim("大阪", "大阪に住んでいる", TS, "convR3");
  const recRes = willRecord({ kind: "refuse-profile", slot: "residence:primary", category: "residence", anchorTerms: ["住所"] });
  assert.equal(draftBlockedByWill([recRes], { slot: "residence:東京", category: "residence", statement: "東京に住んでいる", value: "東京" }), true);
  assert.equal(draftBlockedByWill([recRes], { slot: "residence:大阪", category: "residence", statement: "大阪に住んでいる", value: "大阪" }), true);
  assert.equal(applyWillToClaims([tokyo, osaka], [recRes]).length, 0);
  const plan = prepareWillApplication([recRes], [tokyo, osaka]);
  assert.equal(filterClaimsWithWillPlan([tokyo, osaka], plan).length, 0);
  const occ = occClaim("製造業で品質管理の仕事をしている", TS, "convO2");
  const recOcc = willRecord({ kind: "refuse-profile", slot: "occupation:primary", category: "occupation", anchorTerms: ["仕事"] });
  assert.equal(draftBlockedByWill([recOcc], { slot: "occupation:品質管理", category: "occupation", statement: "製造業で品質管理の仕事をしている", value: "品質管理" }), true);
  assert.equal(applyWillToClaims([occ], [recOcc]).length, 0);
});

test("意思：表記ゆれ（東京都／東京）は同じ事実として反映されず、別の事実（京都）は残る", () => {
  const tokyoTo = resClaim("東京都", "東京都に住んでいる", TS, "convR4");
  const tokyo = resClaim("東京", "東京に住んでいる", TS, "convR5");
  const kyoto = resClaim("京都", "京都に住んでいた", "2026-11-01T10:00:00.000Z", "convR0", { tense: "former" });
  const fact = computeProfileFacts([mem("mr6", [tokyoTo])]).find((f) => f.status === "current")!;
  const memories = [mem("mr6", [tokyoTo]), mem("mr7", [tokyo]), mem("mr8", [kyoto])];
  const off = willRecord({ kind: "refuse-use", slot: fact.slot, category: "residence", anchorTerms: ["東京都"] });
  const panel = profilePanelFacts(memories, [off]);
  assert.deepEqual(panel.reflected, []);
  assert.deepEqual(panel.notReflected.map((o) => o.fact.slot), ["residence:東京"]);
  // 撤回も表記ゆれの再形成に届き、別の事実には届かない（anchor 無しで slot 照合だけを見る）
  const rec = willRecord({ kind: "retract", slot: fact.slot, category: "residence", anchorTerms: [] });
  assert.equal(draftBlockedByWill([rec], { slot: "residence:東京", category: "residence", statement: "東京に住んでいる", value: "東京" }), true);
  assert.equal(draftBlockedByWill([rec], { slot: "residence:京都", category: "residence", statement: "京都に住んでいる", value: "京都" }), false);
});

test("意思：京都の既存撤回・反映スイッチは anchor 部分一致で東京都へ広がらない（Codex P2）", () => {
  // 実経路（「反映しない」）は anchorTerms に値（京都）を付けて記録する。
  // slot は residence:京都 と residence:東京 で別事実なのに、anchor の部分一致
  // （京都⊂東京都）で東京都まで対象になっていた。
  const kyoto = resClaim("京都", "京都に住んでいる", TS, "convR7");
  const tokyoTo = resClaim("東京都", "東京都に住んでいる", TS, "convR7");
  for (const kind of ["retract", "refuse-use"] as const) {
    const rec = willRecord({ kind, slot: "residence:京都", category: "residence", anchorTerms: ["京都"] });
    // 京都本人には届く（表記ゆれ 京都市 も同じ事実として届く）
    assert.deepEqual(applyWillToClaims([kyoto], [rec]).length, 0);
    assert.equal(draftBlockedByWill([rec], { slot: "residence:京都", category: "residence", statement: "京都市に住んでいる", value: "京都市" }), kind === "retract");
    // 東京都は別の事実として残る（再形成も止めない）
    assert.deepEqual(applyWillToClaims([tokyoTo], [rec]).map((c) => c.statement), ["東京都に住んでいる"]);
    assert.equal(draftBlockedByWill([rec], { slot: "residence:東京", category: "residence", statement: "東京都に住んでいる", value: "東京都" }), false);
    const plan = prepareWillApplication([rec], [kyoto, tokyoTo]);
    assert.deepEqual(filterClaimsWithWillPlan([kyoto, tokyoTo], plan).map((c) => c.statement), ["東京都に住んでいる"]);
  }
  // 職業も同じ：看護師の撤回が准看護師へ anchor 部分一致で広がらない
  const recOcc = willRecord({ kind: "retract", slot: "occupation:看護師", category: "occupation", anchorTerms: ["看護師"] });
  assert.equal(draftBlockedByWill([recOcc], { slot: "occupation:看護師", category: "occupation", statement: "看護師として勤務している", value: "看護師" }), true);
  assert.equal(draftBlockedByWill([recOcc], { slot: "occupation:准看護師", category: "occupation", statement: "准看護師として勤務している", value: "准看護師" }), false);
  // カテゴリを跨ぐ再抽出への anchor の受け皿は維持する
  const recCross = willRecord({ kind: "refuse-profile", slot: "residence:京都", category: "residence", anchorTerms: ["京都"] });
  assert.equal(draftBlockedByWill([recCross], { slot: "preference:京都", category: "preference", statement: "京都が好きである", value: "京都" }), true);
});

test("現在値：東京都の後に京都の current が来ても根拠は混ざらず、京都だけ反映しなくできる（Codex P2）", () => {
  const tokyoTo = resClaim("東京都", "東京都に住んでいる", "2026-11-20T10:00:00.000Z", "convR8");
  const kyoto = resClaim("京都", "京都に住んでいる", "2026-11-21T10:00:00.000Z", "convR9");
  const memories = [mem("mr10", [tokyoTo]), mem("mr11", [kyoto])];
  const facts = computeProfileFacts(memories);
  // 部分包含（京都⊂東京都）の類似度で同じ値として統合しない：
  // 東京都と京都は別々の事実として並んで現在値になり、根拠も混ざらない
  const current = facts.filter((f) => f.status === "current");
  assert.deepEqual(new Set(current.map((f) => f.slot)), new Set(["residence:東京", "residence:京都"]));
  assert.deepEqual(current.find((f) => f.slot === "residence:東京")?.evidence.map((e) => e.claimId), [tokyoTo.id]);
  assert.deepEqual(current.find((f) => f.slot === "residence:京都")?.evidence.map((e) => e.claimId), [kyoto.id]);
  // 京都だけ反映しなくしても、東京都は現在値のまま残る
  const off = willRecord({ kind: "refuse-use", slot: "residence:京都", category: "residence", anchorTerms: ["京都"] });
  const panel = profilePanelFacts(memories, [off]);
  assert.deepEqual(panel.reflected.map((f) => f.slot), ["residence:東京"]);
  assert.deepEqual(panel.notReflected.map((o) => o.fact.slot), ["residence:京都"]);
  // 転居予定（京都）が先にあり、後から東京都の current が来ても予定は消えない
  const kyotoPlan = resClaim("京都", "京都へ引っ越す予定である", "2026-11-19T10:00:00.000Z", "convR8", { tense: "planned" });
  const facts2 = computeProfileFacts([mem("mr12", [kyotoPlan]), mem("mr13", [tokyoTo])]);
  assert.equal(facts2.find((f) => f.status === "planned")?.slot, "residence:京都");
  assert.equal(facts2.find((f) => f.status === "current")?.slot, "residence:東京");
  // 職業も同じ：看護師の後に准看護師が来ても同じ値として統合しない
  const nurse: ProfileClaim = {
    ...occClaim("看護師として勤務している", "2026-11-20T10:00:00.000Z", "convO3"),
    slot: "occupation:看護師", value: "看護師",
  };
  const assistantNurse: ProfileClaim = {
    ...nurse, id: "cl-occ-assistant", slot: "occupation:准看護師", value: "准看護師", statement: "准看護師として勤務している",
    quote: "准看護師として勤務している", statedAt: "2026-11-21T10:00:00.000Z", sourceConversationId: "convO4",
  };
  const occFacts = computeProfileFacts([mem("mo3", [nurse]), mem("mo4", [assistantNurse])]);
  const occCurrent = occFacts.filter((f) => f.status === "current");
  assert.deepEqual(new Set(occCurrent.map((f) => f.slot)), new Set(["occupation:看護師", "occupation:准看護師"]));
  assert.deepEqual(occCurrent.find((f) => f.slot === "occupation:看護師")?.evidence.map((e) => e.claimId), [nurse.id]);
});

test("既存撤回：現在の東京の撤回でも置換済みの大阪が現在値へ戻らない（Codex P2）", () => {
  const osaka = resClaim("大阪", "大阪に住んでいる", "2026-11-01T10:00:00.000Z", "convR10");
  const tokyo = resClaim("東京", "東京に住んでいる", "2026-11-20T10:00:00.000Z", "convR11", { change: "began", quote: "東京へ転居した" });
  const kyotoPlan = resClaim("京都", "京都へ引っ越す予定である", "2026-11-21T10:00:00.000Z", "convR11", { tense: "planned" });
  const memories = [mem("mr14", [osaka]), mem("mr15", [tokyo]), mem("mr16", [kyotoPlan])];
  const before = computeProfileFacts(memories);
  assert.equal(before.find((f) => f.status === "current")?.slot, "residence:東京");
  assert.equal(before.find((f) => f.slot === "residence:大阪")?.status, "superseded");

  // 既存の撤回記録（現在値が終わった履歴つき）が残っている形。claim 自体は残っていても
  // 読み取り時の適用で前提にはならず、置換済みの大阪も現在値へ戻らない
  const deletedAt = "2026-12-23T10:00:00.000Z";
  const rec = willRecord({
    kind: "retract", slot: "residence:東京", category: "residence", anchorTerms: ["東京"],
    createdAt: deletedAt, updatedAt: deletedAt, endedCategoryCurrentAt: deletedAt,
    endedSupersededSlots: ["residence:大阪"],
  });
  const fact = before.find((f) => f.status === "current")!;
  assert.deepEqual(fact.supersededSlots, ["residence:大阪"]);
  const restMemories = memories;
  const restClaims = restMemories.flatMap((m) => m.profileClaims ?? []);
  const filtered = restMemories.map((m) => ({ ...m, profileClaims: applyWillToClaims(m.profileClaims ?? [], [rec], restClaims) }));
  const rest = computeProfileFacts(filtered, { categoryCurrentEndings: categoryCurrentEndings([rec]) });
  // 東京も大阪も現在値ではない。予定の京都は予定のまま残る
  assert.equal(rest.find((f) => f.category === "residence" && f.status === "current"), undefined);
  assert.notEqual(rest.find((f) => f.slot === "residence:大阪")?.status, "current");
  assert.equal(rest.find((f) => f.slot === "residence:京都")?.status, "planned");
  // 配送にも大阪は出ない
  const sel = selectProfileContext(rest, { userTexts: ["近所の話をしたい"], nowMs: Date.parse(deletedAt) });
  assert.ok(![...sel.core, ...sel.relevant].some((i) => i.text.includes("大阪に住んでいる")));

  // 撤回を解除しても、大阪が現在値として復活することはない（失効の履歴は残る）
  const released = releaseWillRecord({ version: 1, records: [rec] }, rec.id, "2026-12-24T10:00:00.000Z");
  const afterRelease = computeProfileFacts(restMemories, { categoryCurrentEndings: categoryCurrentEndings(released.records) });
  assert.equal(afterRelease.find((f) => f.category === "residence" && f.status === "current"), undefined);

  // 撤回の後に本人が改めて述べた居住地は、現在値として戻ってよい
  const osakaAgain = resClaim("大阪", "大阪に住んでいる", "2026-12-25T10:00:00.000Z", "convR12", { change: "began", quote: "大阪に戻った" });
  const restated = computeProfileFacts([...filtered, mem("mr17", [osakaAgain])], { categoryCurrentEndings: categoryCurrentEndings([rec]) });
  assert.equal(restated.find((f) => f.status === "current")?.slot, "residence:大阪");
});

test("既存撤回：東京の撤回の後に述べた京都は現在値になる（Codex P2）", () => {
  const osaka = resClaim("大阪", "大阪に住んでいる", "2026-11-01T10:00:00.000Z", "convR15");
  const tokyo = resClaim("東京", "東京に住んでいる", "2026-11-20T10:00:00.000Z", "convR16", { change: "began", quote: "東京へ転居した" });
  const memories = [mem("mr20", [osaka]), mem("mr21", [tokyo])];
  const before = computeProfileFacts(memories);
  const deletedAt = "2026-12-23T10:00:00.000Z";
  const rec = willRecord({
    kind: "retract", slot: "residence:東京", category: "residence", anchorTerms: ["東京"],
    createdAt: deletedAt, updatedAt: deletedAt, endedCategoryCurrentAt: deletedAt,
    endedSupersededSlots: ["residence:大阪"],
  });
  assert.equal(before.find((f) => f.status === "current")?.slot, "residence:東京");
  const restMemories = memories;

  // 撤回後の別会話で、変化の標識なしに現在の居住地を述べる
  const kyoto = resClaim("京都", "京都に住んでいる", "2026-12-25T10:00:00.000Z", "convR17");
  const facts = computeProfileFacts([...restMemories, mem("mr22", [kyoto])], {
    categoryCurrentEndings: categoryCurrentEndings([rec]),
  });
  const current = facts.find((f) => f.category === "residence" && f.status === "current");
  assert.equal(current?.slot, "residence:京都");
  assert.equal(current?.contested, false);
  assert.equal(facts.find((f) => f.slot === "residence:大阪")?.status, "superseded");
  const sel = selectProfileContext(facts, { userTexts: ["近所の話をしたい"], nowMs: Date.parse("2026-12-25T11:00:00.000Z") });
  assert.ok([...sel.core, ...sel.relevant].some((i) => i.text.includes("京都に住んでいる")));
  assert.ok(![...sel.core, ...sel.relevant].some((i) => i.text.includes("大阪に住んでいる")));
});

test("既存撤回：現在の職業の撤回でも置換済みの旧職業が現在値へ戻らない（Codex P2）", () => {
  const nurse: ProfileClaim = {
    ...occClaim("看護師として勤務している", "2026-11-01T10:00:00.000Z", "convO5"),
    slot: "occupation:看護師", value: "看護師",
  };
  const quality = occClaim("製造業で品質管理の仕事をしている", "2026-11-20T10:00:00.000Z", "convO6");
  quality.change = "began";
  quality.quote = "品質管理の仕事に転職した";
  const memories = [mem("mo5", [nurse]), mem("mo6", [quality])];
  const before = computeProfileFacts(memories);
  assert.equal(before.find((f) => f.status === "current")?.slot, "occupation:品質管理");
  assert.equal(before.find((f) => f.slot === "occupation:看護師")?.status, "superseded");

  const deletedAt = "2026-12-23T10:00:00.000Z";
  const rec = willRecord({
    kind: "retract", slot: "occupation:品質管理", category: "occupation", anchorTerms: ["品質管理"],
    createdAt: deletedAt, updatedAt: deletedAt, endedCategoryCurrentAt: deletedAt,
    endedSupersededSlots: ["occupation:看護師"],
  });
  assert.equal(before.find((f) => f.status === "current")?.slot, "occupation:品質管理");
  const restMemories = memories;
  const rest = computeProfileFacts(restMemories, { categoryCurrentEndings: categoryCurrentEndings([rec]) });
  assert.equal(rest.find((f) => f.category === "occupation" && f.status === "current"), undefined);
  assert.notEqual(rest.find((f) => f.slot === "occupation:看護師")?.status, "current");
});

test("意思：現在の東京を反映しなくしても大阪は現在値へ戻らず、解除すれば東京が戻る", () => {
  const osaka = resClaim("大阪", "大阪に住んでいる", "2026-11-01T10:00:00.000Z", "convR13");
  const tokyo = resClaim("東京", "東京に住んでいる", "2026-11-20T10:00:00.000Z", "convR14", { change: "began", quote: "東京へ転居した" });
  const memories = [mem("mr18", [osaka]), mem("mr19", [tokyo])];
  const at = "2026-12-23T10:00:00.000Z";
  const rec = willRecord({
    kind: "refuse-use", slot: "residence:東京", category: "residence", anchorTerms: ["東京"],
    createdAt: at, updatedAt: at, endedCategoryCurrentAt: at, endedSupersededSlots: ["residence:大阪"],
  });
  const allClaims = memories.flatMap((m) => m.profileClaims ?? []);
  const filtered = memories.map((m) => ({ ...m, profileClaims: applyWillToClaims(m.profileClaims ?? [], [rec], allClaims) }));
  const refused = computeProfileFacts(filtered, { categoryCurrentEndings: categoryCurrentEndings([rec]) });
  assert.equal(refused.find((f) => f.category === "residence" && f.status === "current"), undefined);
  // 解除すれば、保存されていた東京が現在値に戻り、大阪は置換済みのまま
  const released = releaseWillRecord({ version: 1, records: [rec] }, rec.id, "2026-12-24T10:00:00.000Z");
  const restored = computeProfileFacts(memories, { categoryCurrentEndings: categoryCurrentEndings(released.records) });
  assert.equal(restored.find((f) => f.status === "current")?.slot, "residence:東京");
  assert.equal(restored.find((f) => f.slot === "residence:大阪")?.status, "superseded");
});

test("意思：現在値終了の履歴は保存・読み戻しで残り、既存記録にも後付けできる", () => {
  const at = "2026-12-23T10:00:00.000Z";
  const rec = willRecord({
    kind: "retract", slot: "residence:東京", category: "residence", anchorTerms: ["東京"],
    createdAt: at, updatedAt: at, endedCategoryCurrentAt: at,
  });
  const back = parseProfileWillState(serializeProfileWillState({ version: 1, records: [rec] }));
  assert.equal(back.records[0].endedCategoryCurrentAt, at);
  assert.equal(categoryCurrentEndings(back.records)[0]?.endedAt, at);
  // 同じ slot の記録が既にある場合も、履歴だけは失われない
  const existing = willRecord({ kind: "retract", slot: "residence:東京", category: "residence", anchorTerms: ["東京"] });
  const out = addWillRecord(
    { version: 1, records: [existing] },
    { kind: "retract", slot: "residence:東京", category: "residence", anchorTerms: ["東京"], endedCategoryCurrentAt: at },
    { newId: () => "w-ended", now: at }
  );
  assert.equal(out.record.id, existing.id);
  assert.equal(out.record.endedCategoryCurrentAt, at);
  assert.equal(out.state.records.length, 1);
});

test("既存撤回：並んで現在値だった住まいの一方の撤回でも、他方は現在値のまま残る", () => {
  const kyoto = resClaim("京都", "京都に住んでいる", "2026-11-01T10:00:00.000Z", "convS1");
  const tokyoTo = resClaim("東京都", "東京都に住んでいる", "2026-11-20T10:00:00.000Z", "convS2");
  const memories = [mem("ms1", [kyoto]), mem("ms2", [tokyoTo])];
  const before = computeProfileFacts(memories);
  const fact = before.find((f) => f.slot === "residence:京都" && f.status === "current")!;
  // 既存の撤回記録（終了履歴・置換済み一覧は空）が残っている形
  const deletedAt = "2026-12-23T10:00:00.000Z";
  const marker = endedCategoryCurrentMarker(fact, deletedAt)!;
  assert.deepEqual(marker.endedSupersededSlots, []);
  const rec = willRecord({
    kind: "retract", slot: fact.slot, category: "residence", anchorTerms: ["京都"],
    createdAt: deletedAt, updatedAt: deletedAt, ...marker,
  });
  const allClaims = memories.flatMap((m) => m.profileClaims ?? []);
  const restMemories = memories.map((m) => ({ ...m, profileClaims: applyWillToClaims(m.profileClaims ?? [], [rec], allClaims) }));
  const rest = computeProfileFacts(restMemories, { categoryCurrentEndings: categoryCurrentEndings([rec]) });
  assert.deepEqual(rest.filter((f) => f.status === "current").map((f) => f.slot), ["residence:東京"]);
  // 撤回を解除しても、終了履歴により京都は現在値へ戻らない（再形成の許可だけが戻る）
  const released = releaseWillRecord({ version: 1, records: [rec] }, rec.id, "2026-12-24T10:00:00.000Z");
  const afterRelease = computeProfileFacts(memories, { categoryCurrentEndings: categoryCurrentEndings(released.records) });
  assert.deepEqual(afterRelease.filter((f) => f.status === "current").map((f) => f.slot), ["residence:東京"]);
});

test("現在値：並んで現在値だった住まいの一方を反映しなくしても他方は残り、解除で戻る", () => {
  const kyoto = resClaim("京都", "京都に住んでいる", "2026-11-01T10:00:00.000Z", "convS3");
  const tokyo = resClaim("東京", "東京に住んでいる", "2026-11-20T10:00:00.000Z", "convS4");
  const memories = [mem("ms3", [kyoto]), mem("ms4", [tokyo])];
  const fact = computeProfileFacts(memories).find((f) => f.slot === "residence:京都")!;
  const at = "2026-12-23T10:00:00.000Z";
  const rec = willRecord({
    kind: "refuse-use", slot: fact.slot, category: "residence", anchorTerms: ["京都"],
    createdAt: at, updatedAt: at, ...endedCategoryCurrentMarker(fact, at)!,
  });
  const allClaims = memories.flatMap((m) => m.profileClaims ?? []);
  const filtered = memories.map((m) => ({ ...m, profileClaims: applyWillToClaims(m.profileClaims ?? [], [rec], allClaims) }));
  const refused = computeProfileFacts(filtered, { categoryCurrentEndings: categoryCurrentEndings([rec]) });
  assert.deepEqual(refused.filter((f) => f.status === "current").map((f) => f.slot), ["residence:東京"]);
  const released = releaseWillRecord({ version: 1, records: [rec] }, rec.id, "2026-12-24T10:00:00.000Z");
  const restored = computeProfileFacts(memories, { categoryCurrentEndings: categoryCurrentEndings(released.records) });
  assert.deepEqual(new Set(restored.filter((f) => f.status === "current").map((f) => f.slot)), new Set(["residence:京都", "residence:東京"]));
});

test("現在値：再び現在値になった大阪は、東京を反映しなくしても残る（Codex P2）", () => {
  const osaka = resClaim("大阪", "大阪に住んでいる", "2026-11-01T10:00:00.000Z", "convS10");
  const tokyo = resClaim("東京", "東京に住んでいる", "2026-11-20T10:00:00.000Z", "convS11", { change: "began", quote: "東京へ転居した" });
  const osakaAgain = resClaim("大阪", "大阪にも住んでいる", "2026-12-01T10:00:00.000Z", "convS12");
  const memories = [mem("ms10", [osaka]), mem("ms11", [tokyo]), mem("ms12", [osakaAgain])];
  const before = computeProfileFacts(memories);
  assert.deepEqual(
    new Set(before.filter((f) => f.status === "current").map((f) => f.slot)),
    new Set(["residence:大阪", "residence:東京"])
  );
  const tokyoFact = before.find((f) => f.slot === "residence:東京" && f.status === "current")!;
  // 操作時点で現在値に戻っている大阪は、東京の置換済み一覧に含めない
  assert.deepEqual(tokyoFact.supersededSlots, []);

  const at = "2026-12-23T10:00:00.000Z";
  const marker = endedCategoryCurrentMarker(tokyoFact, at)!;
  assert.deepEqual(marker.endedSupersededSlots, []);

  // 反映しない：東京だけが外れ、大阪は現在値のまま。解除すれば両方が戻る
  const refuse = willRecord({
    kind: "refuse-use", slot: tokyoFact.slot, category: "residence", anchorTerms: ["東京"],
    createdAt: at, updatedAt: at, ...marker,
  });
  const allClaims = memories.flatMap((m) => m.profileClaims ?? []);
  const refusedMemories = memories.map((m) => ({ ...m, profileClaims: applyWillToClaims(m.profileClaims ?? [], [refuse], allClaims) }));
  const refused = computeProfileFacts(refusedMemories, { categoryCurrentEndings: categoryCurrentEndings([refuse]) });
  assert.deepEqual(refused.filter((f) => f.status === "current").map((f) => f.slot), ["residence:大阪"]);
  const released = releaseWillRecord({ version: 1, records: [refuse] }, refuse.id, "2026-12-24T10:00:00.000Z");
  const restored = computeProfileFacts(memories, { categoryCurrentEndings: categoryCurrentEndings(released.records) });
  assert.deepEqual(
    new Set(restored.filter((f) => f.status === "current").map((f) => f.slot)),
    new Set(["residence:大阪", "residence:東京"])
  );
});

test("現在値：事実ごとの状態遷移（予定→現在、現在→過去、値の無い職業の終了）", () => {
  const plan = resClaim("大阪", "大阪へ引っ越す予定である", "2026-11-01T10:00:00.000Z", "convS5", { tense: "planned" });
  const moved = resClaim("大阪", "大阪に住んでいる", "2026-11-20T10:00:00.000Z", "convS6", { change: "began", quote: "大阪へ引っ越した" });
  const former = resClaim("大阪", "大阪に住んでいた", "2026-12-01T10:00:00.000Z", "convS7", { tense: "former" });
  const afterPlan = computeProfileFacts([mem("ms5", [plan]), mem("ms6", [moved])]);
  assert.deepEqual(afterPlan.map((f) => `${f.status}:${f.slot}`), ["current:residence:大阪"]);
  const afterFormer = computeProfileFacts([mem("ms5", [plan]), mem("ms6", [moved]), mem("ms7", [former])]);
  assert.equal(afterFormer.find((f) => f.slot === "residence:大阪")?.status, "former");
  assert.equal(afterFormer.find((f) => f.status === "current"), undefined);

  // 値の無い職業の終了は、現在値の職業を終わらせる
  const nurse: ProfileClaim = {
    ...occClaim("看護師として勤務している", "2026-11-01T10:00:00.000Z", "convS8"),
    slot: "occupation:看護師", value: "看護師",
  };
  const quit: ProfileClaim = {
    id: "cl-quit", category: "occupation", slot: "occupation:仕事を辞めた", statement: "仕事を辞めた",
    tense: "former", change: "ended", stated: "explicit", quote: "仕事を辞めた",
    statedAt: "2026-12-01T10:00:00.000Z", sourceConversationId: "convS9",
    recordedAt: "2026-12-01T10:00:00.000Z", origin: "ai-extracted", schemaVersion: 1,
  };
  const occFacts = computeProfileFacts([mem("ms8", [nurse]), mem("ms9", [quit])]);
  assert.equal(occFacts.find((f) => f.slot === "occupation:看護師")?.status, "former");
  assert.equal(occFacts.find((f) => f.status === "current"), undefined);
});

test("意思：終了履歴の置換済み一覧は保存・読み戻しで残り、壊れた形は記録ごと落ちる", () => {
  const at = "2026-12-23T10:00:00.000Z";
  const rec = willRecord({
    kind: "retract", slot: "residence:東京", category: "residence", anchorTerms: ["東京"],
    createdAt: at, updatedAt: at, endedCategoryCurrentAt: at, endedSupersededSlots: ["residence:大阪"],
  });
  const back = parseProfileWillState(serializeProfileWillState({ version: 1, records: [rec] }));
  assert.deepEqual(back.records[0].endedSupersededSlots, ["residence:大阪"]);
  assert.deepEqual(categoryCurrentEndings(back.records), [
    { category: "residence", slot: "residence:東京", endedAt: at, supersededSlots: ["residence:大阪"] },
  ]);
  const broken = parseProfileWillStateStrict(JSON.stringify({
    version: 1,
    records: [{ ...rec, endedSupersededSlots: [42] }],
  }));
  assert.equal(broken, null);
});
