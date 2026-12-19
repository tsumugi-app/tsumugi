/**
 * 広域想起（broadRecall.ts）のテスト。
 * 実例（2026-12-19）：「今まで話してきた内容から探してみてほしい」で車・ガンダム等の
 * 過去話題が渡らず直前話題のみに狭まった失敗を回帰テスト化する。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { buildBroadRecallContext, detectBroadRecallRequest, sanitizeBroadRecallContext } from "./broadRecall";
import { isReflectiveQuery, selectConversationDirectMatches } from "./retrieval";
import { isRecallQuestion, recallTopicOf } from "./recallQuestion";
import { explicitSearchMemoryBlocked, finalCheckBroadRecall, memoryPoolDeliveryView, prepareDeliveryWillPlan } from "./willDelivery";
import type { MemoryObject } from "./types";
import type { ProfileWillRecord } from "./profileWill";

let seq = 0;
function mem(keywords: string[], summary: string, date = "2026-09-10T03:00:00.000Z", conversationId?: string): MemoryObject {
  seq += 1;
  return {
    id: `M${seq}`, date, types: ["diary"], conversationId: conversationId ?? `C${seq}`,
    content: summary, summary, keywords, themeIds: [], personIds: [], emotionIds: [], goalIds: [], ideaIds: [], eventIds: [], links: [],
    createdAt: date, updatedAt: date,
    metadata: { id: `M${seq}`, schemaVersion: "0.1", source: "ai-capture", createdAt: date, updatedAt: date },
  } as unknown as MemoryObject;
}

function fixture(): MemoryObject[] {
  seq = 0;
  return [
    mem(["体重", "トレーニング"], "体重74.1kg、トレーニングなしの日", "2026-12-19T03:00:00.000Z"),
    mem(["体重"], "体重の推移を見た", "2026-12-18T03:00:00.000Z"),
    mem(["車", "SUV"], "SUV候補を比べた。ランクル300とGXが好き", "2026-12-19T01:00:00.000Z"),
    mem(["車"], "車の補助金の話", "2026-12-13T03:00:00.000Z"),
    mem(["ガンダム"], "ガンダムの話で盛り上がった", "2026-12-11T03:00:00.000Z"),
    mem(["日常"], "日常の記録", "2026-12-10T03:00:00.000Z"),
    mem(["カフェ"], "松戸のカフェを探した", "2026-12-15T03:00:00.000Z"),
  ];
}

test("実例4ターン：3ターン目で広域想起が発火し、車・ガンダムが話題索引に入る", () => {
  const turns = [
    "noteのネタになりそうなテーマありそう？",
    "いや、ダイエットの話だけじゃなく。",
    "今まで話してきた内容から探してみてほしい",
    "いや、車の話とかガンダムの話とかあるでしょ。",
  ];
  assert.equal(detectBroadRecallRequest(turns[0], []), false, "1ターン目は従来どおり発火しない");
  assert.equal(detectBroadRecallRequest(turns[1], [turns[0]]), false, "2ターン目も発火しない");
  assert.equal(detectBroadRecallRequest(turns[2], turns.slice(0, 2)), true, "3ターン目で発火");
  const ctx = buildBroadRecallContext(fixture(), turns[2], turns.slice(0, 2), { excludeConversationId: "NOW" });
  assert.ok(ctx);
  const keywords = ctx!.topics.map((t) => t.keyword);
  assert.ok(keywords.includes("車"), `車が索引に入る: ${keywords}`);
  assert.ok(keywords.includes("ガンダム"), `ガンダムが索引に入る: ${keywords}`);
  assert.ok(!keywords.includes("日常"), "一般語は索引に載せない");
  const car = ctx!.topics.find((t) => t.keyword === "車")!;
  assert.equal(car.conversationCount, 2);
  assert.ok(car.representativeSummary.includes("ランクル300"), "代表要約は最新の記録");
  assert.ok(ctx!.topics.length <= 10);
});

test("誤発火なし：通常相談・日常会話・否定では材料が付かない", () => {
  for (const text of ["今日は疲れた", "車を買おうか迷っている", "過去の話はやめて", "明日の天気は？", "noteのネタになりそうなテーマありそう？"]) {
    assert.equal(detectBroadRecallRequest(text, []), false, text);
    assert.equal(buildBroadRecallContext(fixture(), text, []), null, text);
  }
  // 対象限定の現在情報要求は広域想起にしない（Web検索を抑止しないため）
  for (const text of ["以前話した車の最新価格を教えて", "前に話したカフェの営業時間を教えて", "過去に話したあの店の在庫を確認して", "以前話した会社についてWebで調べて教えて", "以前話したスマホの新製品について教えて", "以前話した会社について調べて教えて", "過去に話したあの製品をネットで検索して教えて"]) {
    assert.equal(detectBroadRecallRequest(text, []), false, text);
    assert.equal(buildBroadRecallContext(fixture(), text, []), null, text);
  }
  // 全体探索が明示されていれば現在情報の語があっても広域想起
  assert.equal(detectBroadRecallRequest("記憶の中から最新のネタを探して考えてほしい"), true);
  assert.equal(detectBroadRecallRequest("記憶の中から探して考えてほしい"), true);
  assert.equal(detectBroadRecallRequest("記憶の中から調べて考えてほしい"), true);
  assert.equal(detectBroadRecallRequest("これまで話したことからテーマを選んで"), true);
});

test("isReflectiveQuery：「今まで」＋依頼形で枠が広がる", () => {
  assert.equal(isReflectiveQuery("今まで話してきた内容から探してみてほしい"), true);
  assert.equal(isReflectiveQuery("今日は疲れた"), false);
});

test("話題名指し：「車の話とかガンダムの話とかあるでしょ」が想起質問になる", () => {
  const text = "いや、車の話とかガンダムの話とかあるでしょ。";
  assert.equal(isRecallQuestion(text), true);
  const topic = recallTopicOf(text);
  assert.ok(topic?.terms.includes("車"));
  assert.ok(topic?.terms.includes("ガンダム"));
});

test("広域想起では直近アンカー加点が止まる", () => {
  const pool = fixture();
  const recent = ["体重とトレーニングの話", "体重74.1キロ、トレーニングなし"];
  const freq = new Map<string, number>();
  for (const m of pool) for (const k of m.keywords) freq.set(k, (freq.get(k) ?? 0) + 1);
  const withAnchor = selectConversationDirectMatches(pool, "今まで話してきた内容から探してみてほしい", recent, freq, 6);
  const suppressed = selectConversationDirectMatches(pool, "今まで話してきた内容から探してみてほしい", recent, freq, 6, null, null, { suppressAnchor: true });
  assert.ok(withAnchor.anchors.length > 0, "前提：アンカーが立つ");
  assert.deepEqual(suppressed.anchors, []);
  assert.ok(suppressed.kept.every((e) => e.anchorBonus === 0));
});

test("意思遮断：遮断話題が索引・件数・期間に出ない", () => {
  const canary = "造語カナリア話題";
  const pool = [...fixture(), mem([canary], `${canary}の記録`, "2026-12-01T03:00:00.000Z")];
  const record = {
    id: "will-topic-1", kind: "refuse-delivery", anchorTerms: [],
    createdAt: "2026-01-02T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z",
    status: "active", targetTerms: [canary],
  } as unknown as ProfileWillRecord;
  const plan = prepareDeliveryWillPlan([record], pool);
  const view = memoryPoolDeliveryView(pool, plan);
  const ctx = finalCheckBroadRecall(
    buildBroadRecallContext(view, "今まで話してきた内容から探してみてほしい", [], { excludeConversationId: "NOW" }),
    plan
  );
  assert.ok(ctx);
  assert.ok(!JSON.stringify(ctx).includes(canary), "遮断話題が索引のどこにも現れない");
  // 最終検査単体でも落とす（二重防御）
  const raw = buildBroadRecallContext(pool, "今まで話してきた内容から探してみてほしい", [], { excludeConversationId: "NOW" });
  assert.ok(JSON.stringify(raw).includes(canary), "前提：未濾過では出る");
  assert.ok(!JSON.stringify(finalCheckBroadRecall(raw, plan)).includes(canary));
});

test("sanitize：不正payloadはnull、話題は10件・要約80字で切る", () => {
  assert.equal(sanitizeBroadRecallContext(null), null);
  assert.equal(sanitizeBroadRecallContext({ intent: "x" }), null);
  const ctx = buildBroadRecallContext(fixture(), "今まで話してきた内容から探してみてほしい", [])!;
  const round = sanitizeBroadRecallContext(JSON.parse(JSON.stringify(ctx)));
  assert.deepEqual(round?.topics.map((t) => t.keyword), ctx.topics.map((t) => t.keyword));
});

test("意思遮断P1回帰：80字を超える遮断言明が代表要約の切り捨てで漏れない", () => {
  const statement = "造語カナリア言明" + "あ".repeat(93); // 101字
  const claimMemory = mem(["家族"], statement, "2026-12-05T03:00:00.000Z");
  (claimMemory as unknown as Record<string, unknown>).profileClaims = [{
    id: "claim-long", category: "household", slot: "household:child", value: "x",
    statement, tense: "current", change: "new", stated: "explicit",
    quote: statement, statedAt: "2026-12-05T03:00:00.000Z",
    sourceConversationId: "C-old", recordedAt: "2026-12-05T03:00:00.000Z",
    origin: "capture", schemaVersion: 1,
  }];
  const pool = [...fixture(), claimMemory];
  const record = {
    id: "will-long-1", kind: "refuse-use", slot: "household:child", category: "household",
    anchorTerms: ["家族"], createdAt: "2026-12-06T00:00:00.000Z",
    updatedAt: "2026-12-06T00:00:00.000Z", status: "active",
  } as unknown as ProfileWillRecord;
  const plan = prepareDeliveryWillPlan([record], pool);
  const view = memoryPoolDeliveryView(pool, plan);
  const ctx = finalCheckBroadRecall(
    buildBroadRecallContext(view, "今まで話してきた内容から探してみてほしい", [], {
      excludeConversationId: "NOW",
      excludeRepresentative: (m) => explicitSearchMemoryBlocked(m, plan),
    }),
    plan
  );
  assert.ok(ctx);
  assert.ok(!JSON.stringify(ctx).includes("造語カナリア言明"), "遮断言明の先頭80字も漏れない");
});

test("訂正P2回帰：訂正で打ち消された記録が代表要約にならない", () => {
  const old = mem(["転職", "お金"], "転職の理由はお金の不安", "2026-11-01T03:00:00.000Z");
  const fixing = mem(["転職", "仕事内容"], "転職の理由は仕事内容への不満", "2026-12-01T03:00:00.000Z");
  (fixing as unknown as Record<string, unknown>).corrections = [{
    id: "corr-1", targetMemoryId: old.id, quote: "理由はお金じゃなく仕事内容",
    statedAt: "2026-12-01T03:00:00.000Z", sourceConversationId: fixing.conversationId,
    recordedAt: "2026-12-01T03:00:00.000Z", schemaVersion: 1,
  }];
  const ctx = buildBroadRecallContext([...fixture(), old, fixing], "今まで話してきた内容から探してみてほしい", [], { excludeConversationId: "NOW" })!;
  const money = ctx.topics.find((t) => t.keyword === "お金");
  assert.ok(!money || !money.representativeSummary.includes("お金の不安"), "訂正前の理由が代表にならない");
  const job = ctx.topics.find((t) => t.keyword === "転職");
  assert.ok(job && job.representativeSummary.includes("仕事内容"), "訂正側が代表になる");
});
