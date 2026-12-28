/**
 * 全体俯瞰 単位2（overviewAggregation.ts + broadRecall.ts 候補生成）のテスト。
 * 特定の実話題に依存しない汎用fixtureで、分散集約・低頻度明示・高頻度非好意を固定する。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { buildBroadRecallContext, sanitizeBroadRecallContext } from "./broadRecall";
import { aggregateKeywordComponents, computeStanceEvidence } from "./overviewAggregation";
import { finalCheckBroadRecall, prepareDeliveryWillPlan } from "./willDelivery";
import type { MemoryObject } from "./types";
import type { ProfileWillRecord } from "./profileWill";

let seq = 0;
function mem(keywords: string[], summary: string, date = "2026-09-10T03:00:00.000Z", extra: Record<string, unknown> = {}): MemoryObject {
  seq += 1;
  return {
    id: `M${seq}`, date, types: ["diary"], conversationId: `C${seq}`,
    content: summary, summary, keywords, themeIds: [], personIds: [], emotionIds: [], goalIds: [], ideaIds: [], eventIds: [], links: [],
    createdAt: date, updatedAt: date,
    metadata: { id: `M${seq}`, schemaVersion: "0.1", source: "ai-capture", createdAt: date, updatedAt: date },
    ...extra,
  } as unknown as MemoryObject;
}
const interest = (memories: MemoryObject[]) =>
  buildBroadRecallContext(memories, "自分が今まで興味を持ったことって一覧にできる？", [], { excludeConversationId: "NOW" })!;

test("分散集約：topicIdで結ばれた低頻度語が1候補になり、件数は和集合で二重に数えない", () => {
  seq = 0;
  const memories = [
    mem(["ろくろ"], "ろくろを回した", "2026-08-01T03:00:00.000Z", { topicId: "T1" }),
    mem(["釉薬"], "釉薬の色を見た", "2026-08-05T03:00:00.000Z", { topicId: "T1" }),
    mem(["窯元", "ろくろ"], "窯元でろくろを見た", "2026-08-09T03:00:00.000Z", { topicId: "T1" }),
    mem(["単独話題"], "単独話題の記録", "2026-08-10T03:00:00.000Z"),
  ];
  const ctx = interest(memories);
  const agg = ctx.topics.find((t) => (t.memberKeywords?.length ?? 0) >= 2);
  assert.ok(agg, JSON.stringify(ctx.topics));
  assert.deepEqual([...agg!.memberKeywords!].sort(), ["ろくろ", "釉薬", "窯元"].sort());
  assert.equal(agg!.conversationCount, 3, "3会話の和集合");
  assert.equal(agg!.memoryCount, 3, "同じ記録を構成語ごとに数えない");
  assert.ok(agg!.aggregationBasis?.includes("topicId"));
  assert.ok(!ctx.topics.some((t) => t.keyword === "釉薬" && !t.memberKeywords), "構成語が単独候補として重複しない");
});

test("分散集約：繰り返し共起・link・premiseでも結び、1回共起とcontrast linkでは結ばない", () => {
  seq = 0;
  const co = [
    mem(["朝ラン", "河川敷"], "朝ランで河川敷を走った", "2026-08-01T03:00:00.000Z"),
    mem(["朝ラン", "河川敷"], "朝ラン、河川敷は涼しかった", "2026-08-03T03:00:00.000Z"),
    mem(["一度だけ", "同居語"], "一度だけ同居語と出た", "2026-08-04T03:00:00.000Z"),
  ];
  const components = aggregateKeywordComponents(co);
  assert.ok(components.some((c) => c.memberKeys.includes("朝ラン") && c.memberKeys.includes("河川敷") && c.basis.includes("cooccurrence")));
  assert.ok(!components.some((c) => c.memberKeys.includes("一度だけ")), "1回の共起では集約しない");

  seq = 0;
  const a = mem(["望遠鏡"], "望遠鏡を出した", "2026-08-01T03:00:00.000Z");
  const b = mem(["星空"], "星空を見た", "2026-08-02T03:00:00.000Z");
  (a as unknown as Record<string, unknown>).links = [{ id: "L1", sourceId: a.id, targetId: b.id, axis: "theme", reason: "同じ夜", contrast: false, strength: 0.8, createdBy: "auto-linked", createdAt: a.date }];
  assert.ok(aggregateKeywordComponents([a, b]).some((c) => c.basis.includes("link")));
  ((a as unknown as Record<string, unknown>).links as Record<string, unknown>[])[0].contrast = true;
  assert.equal(aggregateKeywordComponents([a, b]).length, 0, "対比linkでは集約しない");

  seq = 0;
  const premise = mem(["写経", "墨"], "写経と墨の話", "2026-08-01T03:00:00.000Z", {
    profileClaims: [{
      id: "P1", category: "preference", slot: "preference:写経", value: "写経",
      statement: "写経と墨が好き", quote: "写経と墨が好き", tense: "current", change: "none",
      stated: "explicit", statedAt: "2026-08-01T03:00:00.000Z", sourceConversationId: "C1",
      recordedAt: "2026-08-01T03:00:00.000Z", origin: "ai-extracted", schemaVersion: 1,
    }],
  });
  const premiseComponents = aggregateKeywordComponents([premise, mem(["写経"], "写経をした", "2026-08-05T03:00:00.000Z")]);
  assert.ok(premiseComponents.some((c) => c.basis.includes("premise")));
  const evidence = computeStanceEvidence([premise]);
  assert.equal(evidence.get("写経")?.evidence.interest, 1, "前提のpreference言明は明示証拠");
  assert.equal(evidence.get("写経")?.premise, true);
});

test("低頻度明示：1回だけ明示された好みが高頻度の言及・仕事より上に来る", () => {
  seq = 0;
  const memories: MemoryObject[] = [];
  for (let i = 0; i < 8; i += 1) memories.push(mem(["会議資料"], `会議資料の調整をした${i}`, `2026-08-${String(i + 1).padStart(2, "0")}T03:00:00.000Z`));
  for (let i = 0; i < 6; i += 1) memories.push(mem(["在庫確認"], `在庫確認の記録${i}`, `2026-08-${String(i + 10).padStart(2, "0")}T03:00:00.000Z`));
  memories.push(mem(["金継ぎ"], "金継ぎが大好きで、またやりたい", "2026-08-20T03:00:00.000Z"));
  const ctx = interest(memories);
  const order = ctx.topics.map((t) => t.keyword);
  assert.ok(order.indexOf("金継ぎ") >= 0 && order.indexOf("金継ぎ") < order.indexOf("会議資料"), `明示が頻度より上: ${order}`);
  assert.ok(order.indexOf("金継ぎ") < order.indexOf("在庫確認"), `言及のみより上: ${order}`);
  const explicit = ctx.topics.find((t) => t.keyword === "金継ぎ")!;
  assert.ok((explicit.stanceEvidence?.interest ?? 0) >= 1);
  const work = ctx.topics.find((t) => t.keyword === "会議資料")!;
  assert.equal(work.stanceEvidence?.interest ?? 0, 0, "仕事の頻度を興味証拠にしない");
});

test("高頻度非好意：頻度が高くても否定された話題を興味として上位にしない", () => {
  seq = 0;
  const memories: MemoryObject[] = [];
  for (let i = 0; i < 7; i += 1) memories.push(mem(["辛い料理"], `辛い料理の話${i}`, `2026-08-${String(i + 1).padStart(2, "0")}T03:00:00.000Z`));
  memories.push(mem(["辛い料理"], "辛い料理は好きではない", "2026-08-15T03:00:00.000Z"));
  memories.push(mem(["辛い料理"], "辛い料理には興味がない", "2026-08-16T03:00:00.000Z"));
  memories.push(mem(["単なる言及"], "単なる言及の記録", "2026-08-17T03:00:00.000Z"));
  memories.push(mem(["盆栽"], "盆栽が気になる", "2026-08-18T03:00:00.000Z"));
  const ctx = interest(memories);
  const order = ctx.topics.map((t) => t.keyword);
  const disliked = ctx.topics.find((t) => t.keyword === "辛い料理")!;
  assert.equal(disliked.stanceEvidence?.interest ?? 0, 0, "否定形を肯定証拠に数えない");
  assert.ok((disliked.stanceEvidence?.negative ?? 0) >= 2);
  assert.ok(order.indexOf("盆栽") < order.indexOf("辛い料理"), `低頻度明示が上: ${order}`);
  assert.ok(order.indexOf("単なる言及") < order.indexOf("辛い料理"), `否定のみは言及のみより下: ${order}`);
});

test("姿勢証拠の帰属：同じ記録の別話題への好みを移さない", () => {
  seq = 0;
  const m = mem(["編み物", "確定申告"], "編み物が好き。確定申告の書類を整理した", "2026-08-01T03:00:00.000Z");
  const evidence = computeStanceEvidence([m]);
  assert.equal(evidence.get("編み物")?.evidence.interest, 1);
  assert.equal(evidence.get("確定申告")?.evidence.interest ?? 0, 0, "文が違う話題へ好みを帰属しない");

  // 一般語除外後に1語だけ残っても、除外された語の話題への姿勢を帰属しない。
  seq = 0;
  const generic = mem(["日常", "確定申告"], "日常が楽しい。確定申告の書類を整理した", "2026-08-02T03:00:00.000Z");
  const genericEvidence = computeStanceEvidence([generic], new Set(["日常"]));
  assert.equal(genericEvidence.get("確定申告")?.evidence.interest ?? 0, 0,
    "一般語除外後のsingletonで記録全体を帰属しない");
  assert.equal(genericEvidence.has("日常"), false, "除外語自体は証拠にしない");

  // 元々単一キーワードの記録は、文に表記が無くても全体帰属を維持する。
  seq = 0;
  const single = mem(["確定申告"], "書類を整理するのが楽しい", "2026-08-03T03:00:00.000Z");
  assert.equal(computeStanceEvidence([single], new Set(["日常"])).get("確定申告")?.evidence.interest, 1,
    "除外前から単一なら全体帰属");
});

test("巨大成分は集約せず単独候補に戻す／入力順によらず決定的", () => {
  seq = 0;
  const memories: MemoryObject[] = [];
  for (let i = 0; i < 10; i += 1) memories.push(mem([`語${i}`], `語${i}の記録`, "2026-08-01T03:00:00.000Z", { topicId: "BIG" }));
  assert.equal(aggregateKeywordComponents(memories).length, 0, "上限超え成分は集約しない");

  seq = 0;
  const dispersed = [
    mem(["ろくろ"], "ろくろを回した", "2026-08-01T03:00:00.000Z", { topicId: "T1" }),
    mem(["釉薬"], "釉薬の色を見た", "2026-08-05T03:00:00.000Z", { topicId: "T1" }),
    mem(["金継ぎ"], "金継ぎが大好き", "2026-08-06T03:00:00.000Z"),
  ];
  const forward = interest(dispersed).topics.map((t) => t.candidateId);
  const reversed = interest([...dispersed].reverse()).topics.map((t) => t.candidateId);
  assert.deepEqual(reversed, forward, "入力順で候補集合・順序が変わらない");
});

test("否定の前提claim：好きじゃない・苦手は肯定証拠にせずnegativeにする", () => {
  seq = 0;
  const claim = (statement: string, value: string) => ({
    profileClaims: [{
      id: "P1", category: "preference", slot: `preference:${value}`, value,
      statement, quote: statement, tense: "current", change: "none",
      stated: "explicit", statedAt: "2026-08-01T03:00:00.000Z", sourceConversationId: "C1",
      recordedAt: "2026-08-01T03:00:00.000Z", origin: "ai-extracted", schemaVersion: 1,
    }],
  });
  const disliked = mem(["ノア"], "ノアは好きじゃない", "2026-08-01T03:00:00.000Z", claim("ノアは好きじゃない", "ノア"));
  const evidence = computeStanceEvidence([disliked]).get("ノア")!;
  assert.equal(evidence.evidence.interest, 0, "否定のpreferenceを肯定の興味証拠にしない");
  assert.equal(evidence.evidence.positiveConversations, 0);
  assert.equal(evidence.evidence.negative, 1);
  assert.equal(evidence.premise, true);

  seq = 0;
  const weak = mem(["辛い食べ物"], "辛い食べ物が苦手だ", "2026-08-01T03:00:00.000Z", claim("辛い食べ物が苦手だ", "辛い食べ物"));
  const weakEvidence = computeStanceEvidence([weak]).get("辛い食べ物")!;
  assert.equal(weakEvidence.evidence.interest, 0, "苦手のpreferenceを肯定証拠にしない");
  assert.equal(weakEvidence.evidence.negative, 1);
});

test("悩みの否定：不安ではない・心配ではないをnegative証拠にしない", () => {
  seq = 0;
  const memories = [
    mem(["陶芸"], "陶芸は不安ではない", "2026-08-01T03:00:00.000Z"),
    mem(["陶芸"], "陶芸のことは心配ではない", "2026-08-02T03:00:00.000Z"),
    mem(["陶芸"], "陶芸について悩んでいない", "2026-08-03T03:00:00.000Z"),
    mem(["単なる言及"], "単なる言及の記録", "2026-08-04T03:00:00.000Z"),
  ];
  const evidence = computeStanceEvidence(memories).get("陶芸")!;
  assert.equal(evidence.evidence.concern, 0, "否定された悩みを肯定の悩みに数えない");
  assert.equal(evidence.evidence.negative, 0, "悩みの否定を嫌い・興味の無さにしない");
  const order = interest(memories).topics.map((t) => t.keyword);
  assert.ok(order.indexOf("陶芸") < order.indexOf("単なる言及") || order.indexOf("単なる言及") < 0,
    `悩みの否定だけで言及のみより下にしない: ${order}`);
});

test("肯定証拠の会話数：1会話が複数カテゴリに当たっても1会話と数える", () => {
  seq = 0;
  const single = mem(["陶芸"], "陶芸が好きで興味があり、いつか目標にしたい", "2026-08-01T03:00:00.000Z");
  const evidence = computeStanceEvidence([single]).get("陶芸")!;
  assert.equal(evidence.evidence.interest, 1);
  assert.equal(evidence.evidence.curiosity, 1);
  assert.equal(evidence.evidence.goal, 1);
  assert.equal(evidence.evidence.positiveConversations, 1, "カテゴリ別件数の合計（3）ではない");

  // 集約候補でも構成語・カテゴリをまたいだ和集合になる。
  seq = 0;
  const memories = [
    mem(["陶芸", "釉薬"], "陶芸が好きで、釉薬に興味があり、いつか目標にしたい", "2026-08-01T03:00:00.000Z", { topicId: "T1" }),
    mem(["釉薬"], "釉薬の色を見た", "2026-08-05T03:00:00.000Z", { topicId: "T1" }),
  ];
  const agg = interest(memories).topics.find((t) => (t.memberKeywords?.length ?? 0) >= 2)!;
  assert.ok(agg, "集約候補がある");
  assert.equal(agg.stanceEvidence?.positiveConversations, 1, "集約でも1会話を複数に数えない");
  const round = sanitizeBroadRecallContext(JSON.parse(JSON.stringify(interest(memories))))!;
  assert.equal(
    round.topics.find((t) => t.candidateId === agg.candidateId)?.stanceEvidence?.positiveConversations,
    1, "sanitize往復でも和集合が保たれる");
});

test("集約候補の代表：証拠を供給した記録を、後の中立な要約より優先する", () => {
  seq = 0;
  const memories = [
    mem(["陶芸"], "陶芸が好き", "2026-08-01T03:00:00.000Z", { topicId: "T1" }),
    mem(["釉薬"], "釉薬の話", "2026-08-05T03:00:00.000Z", { topicId: "T1" }),
    mem(["陶芸"], "陶芸の道具を片付けた", "2026-08-09T03:00:00.000Z", { topicId: "T1" }),
  ];
  const agg = interest(memories).topics.find((t) => (t.memberKeywords?.length ?? 0) >= 2)!;
  assert.ok(agg, "集約候補がある");
  assert.ok(agg.representativeSummary.includes("陶芸が好き"),
    `明示された好みの言明が代表に残る: ${agg.representativeSummary}`);
  assert.ok(!agg.representativeSummary.includes("片付けた"), "中立な最新要約に置き換えない");
});

test("sanitize往復で集約候補ID・構成語・証拠が保たれ、遮断構成語は最終検査で落ちる", () => {
  seq = 0;
  const memories = [
    mem(["ろくろ"], "ろくろを回した", "2026-08-01T03:00:00.000Z", { topicId: "T1" }),
    mem(["釉薬"], "釉薬の色を見た", "2026-08-05T03:00:00.000Z", { topicId: "T1" }),
  ];
  const ctx = interest(memories);
  const round = sanitizeBroadRecallContext(JSON.parse(JSON.stringify(ctx)))!;
  assert.deepEqual(round.topics.map((t) => t.candidateId), ctx.topics.map((t) => t.candidateId));
  assert.deepEqual(round.topics[0].memberKeywords, ctx.topics[0].memberKeywords);

  const record = {
    id: "W1", kind: "refuse-delivery", anchorTerms: [],
    createdAt: "2026-01-02T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z",
    status: "active", targetTerms: ["釉薬"],
  } as unknown as ProfileWillRecord;
  const plan = prepareDeliveryWillPlan([record], memories);
  const checked = finalCheckBroadRecall(ctx, plan)!;
  assert.ok(!JSON.stringify(checked).includes("釉薬"), "構成語経由でも遮断話題を漏らさない");
});

test("姿勢と無関係なカテゴリの終了claim：居住歴・職歴はnegativeにせず中立にする", () => {
  seq = 0;
  const endedClaim = (category: string, statement: string, value: string, tense = "former", change = "ended") => ({
    profileClaims: [{
      id: `P-${category}`, category, slot: `${category}:${value}`, value,
      statement, quote: statement, tense, change,
      stated: "explicit", statedAt: "2026-08-01T03:00:00.000Z", sourceConversationId: "C1",
      recordedAt: "2026-08-01T03:00:00.000Z", origin: "ai-extracted", schemaVersion: 1,
    }],
  });
  const memories = [
    mem(["大阪"], "以前は大阪に住んでいた", "2026-08-01T03:00:00.000Z",
      endedClaim("residence", "以前は大阪に住んでいた", "大阪")),
    mem(["前職の会社"], "前職の会社を辞めた", "2026-08-02T03:00:00.000Z",
      endedClaim("occupation", "以前は前職の会社で働いていた", "前職の会社")),
    mem(["実家"], "実家を出た", "2026-08-03T03:00:00.000Z",
      endedClaim("household", "以前は実家で暮らしていた", "実家")),
    mem(["単なる言及"], "単なる言及の記録", "2026-08-04T03:00:00.000Z"),
  ];
  const evidence = computeStanceEvidence(memories);
  for (const key of ["大阪", "前職の会社", "実家"]) {
    assert.equal(evidence.get(key)?.evidence.negative, 0, `${key}: 終了を負の興味証拠にしない`);
    assert.equal(evidence.get(key)?.evidence.positiveConversations, 0, `${key}: 肯定証拠にもしない`);
    assert.equal(evidence.get(key)?.premise, true, `${key}: 前提由来であることは保つ`);
  }
  const ctx = interest(memories);
  for (const key of ["大阪", "前職の会社", "実家"]) {
    assert.equal(ctx.topics.find((t) => t.keyword === key)?.stanceEvidence?.negative, 0,
      `${key}: 候補・プロンプト材料にも負の手がかりを出さない`);
  }

  // 姿勢に関わるカテゴリの終了は従来どおり負の信号のまま。
  seq = 0;
  const endedPreference = mem(["釣り"], "釣りの話", "2026-08-01T03:00:00.000Z",
    endedClaim("preference", "以前は釣りが好きだった", "釣り"));
  const prefEvidence = computeStanceEvidence([endedPreference]).get("釣り")!;
  assert.equal(prefEvidence.evidence.negative, 1, "終了した好みはnegativeのまま");
  assert.equal(prefEvidence.evidence.interest, 0, "終了した好みを現在の肯定証拠にしない");

  seq = 0;
  const endedGoal = mem(["マラソン"], "マラソンの話", "2026-08-01T03:00:00.000Z",
    endedClaim("goal", "以前はマラソンを目標にしていた", "マラソン"));
  assert.equal(computeStanceEvidence([endedGoal]).get("マラソン")?.evidence.negative, 1,
    "終了した目標はnegativeのまま");

  // 要約・本文が終了claimを繰り返しても、文単位パスで肯定証拠に戻らない。
  seq = 0;
  const repeated = mem(["釣り"], "以前は釣りが好きだった", "2026-08-01T03:00:00.000Z",
    endedClaim("preference", "以前は釣りが好きだった", "釣り"));
  const repeatedEvidence = computeStanceEvidence([repeated]).get("釣り")!;
  assert.equal(repeatedEvidence.evidence.interest, 0, "要約の繰り返しを現在の好みにしない");
  assert.equal(repeatedEvidence.evidence.positiveConversations, 0, "肯定会話数にも数えない");
  assert.equal(repeatedEvidence.evidence.negative, 1, "終了した好みとしてnegativeに残る");
  assert.equal(repeatedEvidence.positiveMemoryIds.size, 0, "代表記録の肯定証拠にもしない");

  seq = 0;
  const repeatedGoal = mem(["マラソン"], "以前はマラソンを目標にしていた", "2026-08-01T03:00:00.000Z",
    endedClaim("goal", "以前はマラソンを目標にしていた", "マラソン"));
  const repeatedGoalEvidence = computeStanceEvidence([repeatedGoal]).get("マラソン")!;
  assert.equal(repeatedGoalEvidence.evidence.goal, 0, "終了した目標の繰り返しを現在の目標にしない");
  assert.equal(repeatedGoalEvidence.evidence.negative, 1);

  // claimが無くても、過去形の好みそのものは現在の肯定証拠にしない。
  seq = 0;
  const pastOnly = mem(["編み物"], "以前は編み物が好きだった", "2026-08-01T03:00:00.000Z");
  const pastEvidence = computeStanceEvidence([pastOnly]).get("編み物")!;
  assert.equal(pastEvidence.evidence.interest, 0, "好きだったを現在の好みにしない");
  assert.equal(pastEvidence.evidence.negative, 1);

  // 現在・再開の明示がある文は、終了claimがあっても現在の姿勢として残す。
  seq = 0;
  const resumed = mem(["釣り"], "以前は釣りが好きだった。今も釣りが好きで、また再開したい。",
    "2026-08-01T03:00:00.000Z", endedClaim("preference", "以前は釣りが好きだった", "釣り"));
  const resumedEvidence = computeStanceEvidence([resumed]).get("釣り")!;
  assert.equal(resumedEvidence.evidence.interest, 1, "今も好きは現在の肯定証拠");
  assert.equal(resumedEvidence.evidence.negative, 1, "終了した時期もnegativeとして残る");

  // 別の記録で現在の好みが明示されれば、終了claimに引きずられず肯定に数える。
  seq = 0;
  const later = [
    mem(["釣り"], "以前は釣りが好きだった", "2026-08-01T03:00:00.000Z",
      endedClaim("preference", "以前は釣りが好きだった", "釣り")),
    mem(["釣り"], "釣りが好き", "2026-09-01T03:00:00.000Z"),
  ];
  const laterEvidence = computeStanceEvidence(later).get("釣り")!;
  assert.equal(laterEvidence.evidence.interest, 1, "後日の現在の好みは肯定証拠");
  assert.equal(laterEvidence.evidence.negative, 1, "終了した時期はnegativeのまま");
});
