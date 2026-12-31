/**
 * 広域想起（broadRecall.ts）のテスト。
 * 実例（2026-12-19）：「今まで話してきた内容から探してみてほしい」で車・ガンダム等の
 * 過去話題が渡らず直前話題のみに狭まった失敗を回帰テスト化する。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { buildBroadRecallContext, classifyBroadOverviewContinuation, detectBroadOverviewMode, detectBroadRecallKind, detectBroadRecallRequest, sanitizeBroadRecallContext } from "./broadRecall";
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

function personMem(name: string, keywords: string[], summary: string, date: string): MemoryObject {
  const m = mem(keywords, summary, date);
  (m as unknown as Record<string, unknown>).personMentions = [{
    id: `pm-${m.id}`, groupingKey: name, displayName: name, assertion: "mention", stated: "explicit",
    quote: summary, statedAt: date, sourceConversationId: m.conversationId, recordedAt: date,
    origin: "ai-extracted", schemaVersion: 1,
  }];
  return m;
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
    personMem("咲さん", ["距離"], "咲さんとの距離を考えた", "2026-12-17T03:00:00.000Z"),
    personMem("咲さん", ["関係"], "一度変わった距離をもう一度近づけたい", "2026-12-18T03:00:00.000Z"),
    personMem("咲さん", ["気持ち"], "咲さんが笑顔で話しかけてくれた", "2026-12-18T05:00:00.000Z"),
  ];
}

test("実例4ターン：3ターン目で広域想起が発火し、車・ガンダムが話題索引に入る", () => {
  const turns = [
    "noteのネタになりそうなテーマありそう？",
    "いや、ダイエットの話だけじゃなく。",
    "今まで話してきた内容から探してみてほしい",
    "いや、車の話とかガンダムの話とかあるでしょ。",
  ];
  assert.equal(detectBroadRecallKind(turns[0], []), "creative", "1ターン目は創作要求として発火（第2弾）");
  assert.equal(detectBroadRecallRequest(turns[1], [turns[0]]), false, "「ダイエットの話だけじゃなく」は広げ要求の形でないため発火しない");
  assert.equal(detectBroadRecallRequest(turns[2], turns.slice(0, 2)), true, "3ターン目で発火");
  const ctx = buildBroadRecallContext(fixture(), turns[2], turns.slice(0, 2), { excludeConversationId: "NOW" });
  assert.ok(ctx);
  const keywords = ctx!.topics.map((t) => t.keyword);
  assert.ok(keywords.includes("車"), `車が索引に入る: ${keywords}`);
  assert.ok(keywords.includes("ガンダム"), `ガンダムが索引に入る: ${keywords}`);
  assert.ok(!keywords.includes("日常"), "一般語は索引に載せない");
  const saki = ctx!.topics.find((t) => t.kind === "person");
  assert.ok(saki && saki.keyword === "咲さん", `人物話題が索引に入る: ${JSON.stringify(ctx!.topics)}`);
  assert.equal(saki!.conversationCount, 3);
  assert.ok(saki!.representativeSummary.includes("笑顔"), "人物の代表要約は最新の記録");
  assert.equal(ctx!.suppressWebSearch, true, "明示的な記憶内探索では検索を抑止");
  const car = ctx!.topics.find((t) => t.keyword === "車")!;
  assert.equal(car.conversationCount, 2);
  assert.ok(car.representativeSummary.includes("ランクル300"), "代表要約は最新の記録");
  assert.ok(ctx!.topics.length <= 10);
});

test("誤発火なし：通常相談・日常会話・否定では材料が付かない", () => {
  for (const text of ["今日は疲れた", "車を買おうか迷っている", "過去の話はやめて", "明日の天気は？", "アイデアが浮かんだ", "旅行のアイデアをWebで調べて"]) {
    assert.equal(detectBroadRecallRequest(text, []), false, text);
    assert.equal(buildBroadRecallContext(fixture(), text, []), null, text);
  }
  // 対象限定の現在情報要求は広域想起にしない（Web検索を抑止しないため）
  for (const text of ["以前話した車の最新価格を教えて", "前に話したカフェの営業時間を教えて", "過去に話したあの店の在庫を確認して", "以前話した会社についてWebで調べて教えて", "以前話したスマホの新製品について教えて", "以前話した会社について調べて教えて", "過去に話したあの製品をネットで検索して教えて", "過去に話した車の最新価格を探して", "過去に話した車の新型はもう出た？"]) {
    assert.equal(detectBroadRecallRequest(text, []), false, text);
    assert.equal(buildBroadRecallContext(fixture(), text, []), null, text);
  }
  // 全体探索が明示されていれば現在情報の語があっても広域想起
  assert.equal(detectBroadRecallRequest("記憶の中から最新のネタを探して考えてほしい"), true);
  assert.equal(detectBroadRecallRequest("記憶の中から探して考えてほしい"), true);
  assert.equal(detectBroadRecallRequest("記憶の中から調べて考えてほしい"), true);
  assert.equal(detectBroadRecallRequest("これまで話したことからテーマを選んで"), true);
});

test("明示的な記憶探索の形：「記録の中を」「記録を振り返って」等もmemoryで発火する", () => {
  // Codex再レビュー指摘（PR #141、対象は#140の検出器）の3例
  for (const text of ["記録の中を探して", "記憶の中を探して考えてほしい", "記録を振り返って"]) {
    assert.equal(detectBroadRecallKind(text), "memory", text);
    assert.equal(buildBroadRecallContext(fixture(), text, [])?.suppressWebSearch, true, text);
  }
  // 自然な変形（の中を／の中から／を × 探す・振り返る・思い出す・考える・選ぶ・調べる）
  for (const text of [
    "記録の中から探して",
    "記憶を振り返って",
    "蓄積の中を探して",
    "記録の中を探して考えて",
    "蓄積の中を振り返って",
    "記録の中を思い出して",
    "記憶の中を選んで考えて",
    "記録の中を調べて考えてほしい",
    "記録を探して",
    "記録を思い出して",
    "蓄積を振り返って",
  ]) {
    assert.equal(detectBroadRecallKind(text), "memory", text);
  }
  // 誤発火なし：対象限定の現在情報要求・明示外部検索・否定・単なる言及
  for (const text of [
    "以前話した車の最新価格を探して",
    "Webで調べて",
    "記録は振り返らないで",
    "探さないで",
    "記録の中を探さないで",
    "記録の中を探してほしくない",
    "記録を振り返らなくていい",
    "記録を付けた",
    "記憶が曖昧",
    "男子100mの最新の世界記録を探して",
    "世界記録を探して",
  ]) {
    assert.equal(detectBroadRecallRequest(text, []), false, text);
    assert.equal(buildBroadRecallContext(fixture(), text, []), null, text);
  }
});

test("否定の範囲：検索側の否定では記憶探索を落とさない", () => {
  assert.equal(detectBroadRecallKind("Web検索は必要ないので、今までの会話からアイデアを出して"), "memory");
  assert.equal(detectBroadRecallRequest("記録の中を探してほしくない", []), false);
  assert.equal(detectBroadRecallRequest("記録を振り返る必要はない", []), false);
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
    id: "will-long-1", kind: "refuse-profile", slot: "household:child", category: "household",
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

test("第2弾実例：アイデア単独・以外・人物枠", () => {
  // 「なんかアイデア出して」単独で発火し、検索は抑止しない
  assert.equal(detectBroadRecallKind("なんかアイデア出して"), "creative");
  const creative = buildBroadRecallContext(fixture(), "なんかアイデア出して", [], { excludeConversationId: "NOW" });
  assert.ok(creative);
  assert.equal(creative!.suppressWebSearch, false, "創作要求ではWeb検索を抑止しない");
  assert.ok(creative!.topics.some((t) => t.kind === "person" && t.keyword === "咲さん"), "創作要求でも人物枠が入る");
  // 「車とガンダム以外なんか無かったっけ？」は直近の創作入口で再発火し、除外対象が下位に回る
  const turns = ["noteのネタになりそうなテーマありそう？", "車とガンダム以外なんか無かったっけ？"];
  assert.equal(detectBroadRecallKind(turns[1], [turns[0]]), "creative");
  const expanded = buildBroadRecallContext(fixture(), turns[1], [turns[0]], { excludeConversationId: "NOW" });
  assert.ok(expanded);
  const names = expanded!.topics.map((t) => t.keyword);
  assert.ok(names.includes("咲さん"), `以外に応えて人物話題が出る: ${names}`);
  const sakiIdx = names.indexOf("咲さん");
  for (const excluded of ["車", "ガンダム"]) {
    const idx = names.indexOf(excluded);
    assert.ok(idx === -1 || idx > sakiIdx, `除外対象 ${excluded} は下位: ${names}`);
  }
  // 除外対象の会話数が多くても、最終並びで上位に戻らない
  seq = 0;
  const demoteFixture = [
    mem(["車"], "車の話1", "2026-12-01T03:00:00.000Z"),
    mem(["車"], "車の話2", "2026-12-02T03:00:00.000Z"),
    mem(["車"], "車の話3", "2026-12-03T03:00:00.000Z"),
    mem(["カフェ"], "カフェの話", "2026-12-04T03:00:00.000Z"),
    mem(["ガンダム"], "ガンダムの話", "2026-12-05T03:00:00.000Z"),
  ];
  const demotedCtx = buildBroadRecallContext(demoteFixture, "車以外なんか無い？", ["なんかアイデア出して"], { excludeConversationId: "NOW" });
  assert.ok(demotedCtx);
  const demotedNames = demotedCtx!.topics.map((t) => t.keyword);
  assert.equal(demotedNames[demotedNames.length - 1], "車", `除外対象は最下位: ${demotedNames}`);
  // 多様性枠（古い話題）でも除外対象が代替話題を押し出さない
  seq = 0;
  const diversityFixture = [
    mem(["車"], "古い車の話", "2026-01-01T03:00:00.000Z"),
    ...Array.from({ length: 10 }, (_, i) => mem([`話題${i}`], `話題${i}の話`, `2026-12-${String(i + 1).padStart(2, "0")}T03:00:00.000Z`)),
  ];
  const diversityCtx = buildBroadRecallContext(diversityFixture, "車以外なんか無い？", ["なんかアイデア出して"], { excludeConversationId: "NOW" });
  assert.ok(diversityCtx);
  assert.ok(!diversityCtx!.topics.some((t) => t.keyword === "車"), `除外対象が多様性枠に入らない: ${diversityCtx!.topics.map((t) => t.keyword)}`);
  assert.equal(diversityCtx!.topics.length, 10);
  // 除外対象が人物の場合、人物枠の予約が非除外キーワード話題を押し出さない
  seq = 0;
  const personExclusionFixture = [
    personMem("咲さん", ["距離"], "咲さんとの距離を考えた", "2026-12-17T03:00:00.000Z"),
    ...Array.from({ length: 10 }, (_, i) => mem([`話題${i}`], `話題${i}の話`, `2026-12-${String(i + 1).padStart(2, "0")}T03:00:00.000Z`)),
  ];
  const personExclusionCtx = buildBroadRecallContext(personExclusionFixture, "咲さん以外なんか無い？", ["なんかアイデア出して"], { excludeConversationId: "NOW" });
  assert.ok(personExclusionCtx);
  assert.ok(!personExclusionCtx!.topics.some((t) => t.keyword === "咲さん"), `除外人物が枠を予約しない: ${personExclusionCtx!.topics.map((t) => t.keyword)}`);
  assert.equal(personExclusionCtx!.topics.length, 10, "非除外話題10件で索引が埋まる");
  // 枠が埋まらないときは除外人物も埋め合わせで入る（下位）
  seq = 0;
  const personFillerFixture = [
    personMem("咲さん", ["距離"], "咲さんとの距離を考えた", "2026-12-17T03:00:00.000Z"),
    mem(["カフェ"], "カフェの話", "2026-12-04T03:00:00.000Z"),
  ];
  const personFillerCtx = buildBroadRecallContext(personFillerFixture, "咲さん以外なんか無い？", ["なんかアイデア出して"], { excludeConversationId: "NOW" });
  assert.ok(personFillerCtx);
  const fillerNames = personFillerCtx!.topics.map((t) => t.keyword);
  assert.equal(fillerNames[fillerNames.length - 1], "咲さん", `除外人物は埋め合わせで最下位: ${fillerNames}`);
  // 非除外人物が予約枠を超える場合、除外キーワードが残りの非除外人物を押し出さない
  seq = 0;
  const keywordExclusionFixture = [
    mem(["車"], "車の話", "2026-12-01T03:00:00.000Z"),
    ...Array.from({ length: 10 }, (_, i) =>
      personMem(`人物${i}さん`, ["日常"], `人物${i}さんとの話`, `2026-12-${String(i + 2).padStart(2, "0")}T03:00:00.000Z`)
    ),
  ];
  const keywordExclusionCtx = buildBroadRecallContext(keywordExclusionFixture, "車以外なんか無い？", ["なんかアイデア出して"], { excludeConversationId: "NOW" });
  assert.ok(keywordExclusionCtx);
  assert.ok(!keywordExclusionCtx!.topics.some((t) => t.keyword === "車"), `除外キーワードが非除外人物を押し出さない: ${keywordExclusionCtx!.topics.map((t) => t.keyword)}`);
  assert.equal(keywordExclusionCtx!.topics.length, 10, "非除外人物10件で索引が埋まる");
  assert.ok(keywordExclusionCtx!.topics.every((t) => t.kind === "person"), "索引は人物話題のみ");
  // 文脈なしの「以外」は発火しない
  assert.equal(detectBroadRecallRequest("車以外なんか無い？", []), false);
  // 明示外部検索・現在情報は創作要求でも発火しない
  assert.equal(detectBroadRecallRequest("旅行のアイデアをWebで調べて出して"), false);
  assert.equal(detectBroadRecallKind("最新のスマホのアイデア出して"), "creative", "現在情報寄りの創作要求は索引＋Web併用");
});

test("人物枠：表記ゆれは統合せず、同名キーワードは人物側に寄せる", () => {
  seq = 0;
  const pool = [
    personMem("咲さん", ["咲"], "咲さんの話1", "2026-12-01T03:00:00.000Z"),
    personMem("咲さん", ["距離"], "咲さんの話2", "2026-12-02T03:00:00.000Z"),
    personMem("さきさん", ["距離"], "さきさんの話", "2026-12-03T03:00:00.000Z"),
    mem(["車"], "車の話", "2026-12-04T03:00:00.000Z"),
  ];
  const ctx = buildBroadRecallContext(pool, "今まで話してきた内容から探して", [], { excludeConversationId: "NOW" })!;
  const persons = ctx.topics.filter((t) => t.kind === "person").map((t) => t.keyword);
  assert.ok(persons.includes("咲さん") && persons.includes("さきさん"), `表記ゆれは別枠のまま: ${persons}`);
  assert.ok(!ctx.topics.some((t) => t.kind === "keyword" && t.keyword === "咲"), "同名キーワードは人物側に寄せて重複しない");
});

test("意思遮断：遮断人物は名前・件数・期間・代表要約のどこにも出ない", () => {
  const canary = "造語カナリアさん";
  const pool = [...fixture(), personMem(canary, ["距離"], `${canary}の記録`, "2026-12-01T03:00:00.000Z")];
  const record = {
    id: "will-person-1", kind: "refuse-delivery", anchorTerms: [],
    createdAt: "2026-01-02T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z",
    status: "active", targetTerms: [canary],
  } as unknown as ProfileWillRecord;
  const plan = prepareDeliveryWillPlan([record], pool);
  const view = memoryPoolDeliveryView(pool, plan);
  const ctx = finalCheckBroadRecall(
    buildBroadRecallContext(view, "今まで話してきた内容から探して", [], {
      excludeConversationId: "NOW",
      excludeRepresentative: (m) => explicitSearchMemoryBlocked(m, plan),
    }),
    plan
  );
  assert.ok(ctx);
  assert.ok(!JSON.stringify(ctx).includes(canary), "遮断人物が索引のどこにも現れない");
  const raw = buildBroadRecallContext(pool, "今まで話してきた内容から探して", [], { excludeConversationId: "NOW" });
  assert.ok(JSON.stringify(raw).includes(canary), "前提：未濾過では出る");
  assert.ok(!JSON.stringify(finalCheckBroadRecall(raw, plan)).includes(canary), "最終検査でも落とす");
});

test("選定是正：一般語が候補枠を消費せず、8位の継続話題が残る", () => {
  seq = 0;
  const pool: MemoryObject[] = [];
  // 一般語を大量に置いても、実話題が候補20件から押し出されない
  for (const g of ["日常", "生活", "気持ち", "感情", "悩み", "迷い", "内省", "将来", "振り返り", "予定", "週末", "今日", "昨日", "最近", "夜", "朝", "平日"]) {
    for (let i = 0; i < 5; i++) pool.push(mem([g], `${g}の記録${i}`, "2026-12-01T03:00:00.000Z"));
  }
  const topics = ["話題1", "話題2", "話題3", "話題4", "話題5", "話題6", "話題7", "話題8", "話題9", "話題10", "話題11"];
  topics.forEach((t, i) => {
    for (let j = 0; j < topics.length - i; j++) pool.push(mem([t], `${t}の記録${j}`, "2026-12-10T03:00:00.000Z"));
  });
  pool.push(mem(["古い話題"], "古い話題の記録", "2026-01-01T03:00:00.000Z"));
  const ctx = buildBroadRecallContext(pool, "今まで話してきた内容から探して", [], { excludeConversationId: "NOW" })!;
  const names = ctx.topics.map((t) => t.keyword);
  assert.ok(names.includes("話題8"), `8位の継続話題が残る: ${names}`);
  assert.ok(names.includes("古い話題"), `古い話題も1件混ざる: ${names}`);
  assert.ok(!names.includes("日常"), "一般語は載らない");
});

test("sanitize：kind・suppressWebSearchを保持し、旧payloadは抑止側に倒す", () => {
  const ctx = buildBroadRecallContext(fixture(), "なんかアイデア出して", [])!;
  const round = sanitizeBroadRecallContext(JSON.parse(JSON.stringify(ctx)));
  assert.equal(round?.suppressWebSearch, false);
  assert.ok(round?.topics.some((t) => t.kind === "person"));
  const legacy = JSON.parse(JSON.stringify(ctx));
  delete legacy.suppressWebSearch;
  assert.equal(sanitizeBroadRecallContext(legacy)?.suppressWebSearch, true, "旧payloadは従来どおり抑止");
});


test("検索抑止の分岐：明示的な記憶内探索だけ抑止し、流行り等はWeb併用", () => {
  // 明示的な記憶内探索 → memory（検索抑止）
  for (const text of ["今までの会話からアイデア出して", "記憶からネタを探して", "過去に話した内容からテーマを選んで", "今まで話してきた内容から探してみてほしい"]) {
    assert.equal(detectBroadRecallKind(text), "memory", text);
    assert.equal(buildBroadRecallContext(fixture(), text, [])?.suppressWebSearch, true, text);
  }
  // アイデア単独・流行り・現在情報寄り → creative（索引は渡すが検索は抑止しない）
  for (const text of ["なんかアイデア出して", "流行りのネタ出して", "流行りのテーマでアイデアほしい", "トレンドを踏まえたアイデア出して"]) {
    assert.equal(detectBroadRecallKind(text), "creative", text);
    const ctx = buildBroadRecallContext(fixture(), text, []);
    assert.ok(ctx && ctx.topics.length > 0, `索引は渡る: ${text}`);
    assert.equal(ctx?.suppressWebSearch, false, text);
  }
  // 対象限定の現在情報要求・明示外部検索は発火しない
  for (const text of ["以前話した車の最新価格を教えて", "流行りの店をWebで調べて"]) {
    assert.equal(detectBroadRecallRequest(text), false, text);
  }
});

test("全体俯瞰：興味一覧・話題一覧・続きで候補と被覆が渡る", () => {
  const many = fixture();
  for (let i = 0; i < 25; i += 1) many.push(mem([`話題${i}`], i === 24 ? "パンが好きでよく食べたい" : `話題${i}の記録`, `2026-08-${String((i % 28) + 1).padStart(2, "0")}T03:00:00.000Z`));
  const first = buildBroadRecallContext(many, "自分が今まで興味を持ったことって一覧にできる？", [], { excludeConversationId: "NOW" })!;
  assert.equal(first.overview?.mode, "interest");
  assert.ok(first.topics.length >= 15 && first.topics.length <= 20);
  assert.ok(first.overview!.candidateCount > first.topics.length);
  assert.equal(first.overview?.hasMore, true);
  assert.ok(first.topics.some((t) => t.keyword === "車" && t.stanceSignals.includes("interest")));
  const second = buildBroadRecallContext(many, "他にもあるでしょ", ["自分が今まで興味を持ったことって一覧にできる？"], { excludeConversationId: "NOW" })!;
  assert.equal(second.overview?.mode, "continuation");
  const firstIds = new Set(first.topics.map((t) => t.candidateId));
  assert.ok(second.topics.every((t) => !firstIds.has(t.candidateId)), "続きで提示済み候補を繰り返さない");
  const topics = buildBroadRecallContext(many, "他に話題に出したものは？", ["自分が今まで興味を持ったことって一覧にできる？"], { excludeConversationId: "NOW" })!;
  assert.ok(topics.overview);
  assert.equal(buildBroadRecallContext(many, "今日は疲れた", []), null, "通常会話へ俯瞰材料を残さない");
  const round = sanitizeBroadRecallContext(JSON.parse(JSON.stringify(first)))!;
  assert.equal(round.overview?.mode, "interest");
  assert.ok(round.topics[0].candidateId);
  assert.ok(first.overview!.candidateCount > 20, "分析用20件上限を超えて候補を収集する");
  assert.equal(detectBroadRecallKind("最新の人気の話題ランキングを教えて"), null, "現在の外部ランキングで検索を抑止しない");
  const stale = buildBroadRecallContext([
    mem(["車"], "車が好き", "2026-01-01T03:00:00.000Z"),
    mem(["車"], "車を売却した", "2026-02-01T03:00:00.000Z"),
  ], "今まで話してきた内容から探して", [], { excludeConversationId: "NOW" })!;
  assert.ok(stale.topics.find((t) => t.keyword === "車")!.representativeSummary.includes("売却"), "興味俯瞰以外では最新の代表記録を使う");
  const independent = buildBroadRecallContext(many, "他にもあるでしょ", [
    "自分が今まで興味を持ったことって一覧にできる？",
    "他にもあるでしょ",
    "今までの話題を一覧にして",
  ], { excludeConversationId: "NOW" })!;
  assert.equal(independent.overview?.presentedFrom, 19, "独立した俯瞰要求で続きのoffsetを累積しない");
  const exhausted = buildBroadRecallContext(many, "他にもあるでしょ", [
    "自分が今まで興味を持ったことって一覧にできる？",
    "他にもあるでしょ",
    "他にもあるでしょ",
    "他にもあるでしょ",
  ], { excludeConversationId: "NOW" })!;
  assert.equal(exhausted.topics.length, 0);
  assert.ok(exhausted.overview!.candidateCount > 0, "候補末尾でも候補集合があったことを保持する");
  assert.equal(exhausted.overview?.hasMore, false);
  const personHeavy = many.filter((m) => !(m as unknown as Record<string, unknown>).personMentions);
  for (const name of ["甲さん", "乙さん", "丙さん"]) personHeavy.push(personMem(name, [`${name}の話題`], `${name}と話した`, "2026-07-01T03:00:00.000Z"));
  const guaranteed = buildBroadRecallContext(personHeavy, "今までの話題を一覧にして", [], { excludeConversationId: "NOW" })!;
  for (const name of ["甲さん", "乙さん", "丙さん"]) assert.ok(guaranteed.topics.some((t) => t.keyword === name), `${name}の人物枠を上書きしない`);
});

test("全体俯瞰の状態遷移：検索分離・除外追加・続き・リセット", () => {
  const many = fixture();
  for (let i = 0; i < 40; i += 1) many.push(mem([`話題${i}`], `話題${i}の記録`, `2026-08-${String((i % 28) + 1).padStart(2, "0")}T03:00:00.000Z`));
  const firstText = "自分が今まで興味を持ったことって一覧にできる？";
  const first = buildBroadRecallContext(many, firstText, [], { excludeConversationId: "NOW" })!;
  // 現在情報への話題変更は俯瞰の続きにせず、検索を抑止しない（材料自体を付けない）。
  assert.equal(detectBroadOverviewMode("他に最新のニュースはある？", [firstText]), null);
  assert.equal(buildBroadRecallContext(many, "他に最新のニュースはある？", [firstText], { excludeConversationId: "NOW" }), null);
  // 記憶と外部情報の混合要求は、俯瞰材料を渡しつつ検索を抑止しない。
  const mixed = buildBroadRecallContext(many, "今までの興味を一覧にして、最新のニュースも教えて", [], { excludeConversationId: "NOW" })!;
  assert.ok(mixed.overview);
  assert.equal(mixed.suppressWebSearch, false);
  // 続き途中での除外条件追加：配送済みと重ならず、除外対象を出さず、枠は次候補で埋まる。
  const excluded = buildBroadRecallContext(many, "車以外で他にもあるでしょ", [firstText], { excludeConversationId: "NOW" })!;
  const firstIds = new Set(first.topics.map((t) => t.candidateId));
  assert.ok(excluded.topics.every((t) => !firstIds.has(t.candidateId)), "除外追加で配送済みを繰り返さない");
  assert.ok(excluded.topics.every((t) => t.keyword !== "車"), "除外対象を出さない");
  assert.equal(excluded.topics.length, 18, "除外で空いた枠を次候補で埋める");
  // 除外は連鎖で累積し、複数回の続きでも重複しない。
  const third = buildBroadRecallContext(many, "他にもあるでしょ", [firstText, "車以外で他にもあるでしょ"], { excludeConversationId: "NOW" })!;
  const seen = new Set([...firstIds, ...excluded.topics.map((t) => t.candidateId)]);
  assert.ok(third.topics.every((t) => !seen.has(t.candidateId)), "複数回の続きで重複しない");
  assert.ok(third.topics.every((t) => t.keyword !== "車"), "除外条件が連鎖で維持される");
  // 独立した新しい俯瞰要求（目的変更）は最初から数え直す。
  const reset = buildBroadRecallContext(many, "今までの話題をランキングにして", [firstText, "他にもあるでしょ"], { excludeConversationId: "NOW" })!;
  assert.equal(reset.overview?.presentedFrom, 1);
  // 通常会話へ戻ったら俯瞰材料を残さない。
  assert.equal(buildBroadRecallContext(many, "今日は疲れた", [firstText, "他にもあるでしょ"]), null);
  // 話題変更を挟んだ後の広げ要求は、過去の俯瞰要求の続きにしない。
  assert.equal(detectBroadOverviewMode("他にもあるでしょ", [firstText, "夕飯どうしようかな"]), null, "話題変更で連鎖が切れる");
  assert.equal(buildBroadRecallContext(many, "他に夕飯のアイデアある？", [firstText, "夕飯どうしようかな"], { excludeConversationId: "NOW" }), null);
  // 新しい主語を含む広げ要求は、直前が俯瞰でも続きにしない（検索抑止も残さない）。
  assert.equal(detectBroadOverviewMode("他に夕飯のアイデアある？", [firstText]), null);
  assert.equal(buildBroadRecallContext(many, "他に夕飯のアイデアある？", [firstText], { excludeConversationId: "NOW" }), null);
  // 主語なしの続きと除外形の続きは従来どおり連鎖する。
  assert.equal(detectBroadOverviewMode("他にもあるでしょ", [firstText, "他にもあるでしょ"]), "continuation");
  assert.equal(detectBroadOverviewMode("車以外で他にもあるでしょ", [firstText]), "continuation");
});

test("全体俯瞰：否定された興味・好みを姿勢信号にしない", () => {
  const negated = buildBroadRecallContext([
    mem(["車"], "車には興味がない", "2026-09-01T03:00:00.000Z"),
    mem(["パン"], "パンは好きではない", "2026-09-02T03:00:00.000Z"),
    mem(["コーヒー"], "コーヒーは飲みたくないし、気にならない", "2026-09-03T03:00:00.000Z"),
    mem(["ガンダム"], "ガンダムが好きで、もっと知りたい", "2026-09-04T03:00:00.000Z"),
  ], "自分が今まで興味を持ったことって一覧にできる？", [], { excludeConversationId: "NOW" })!;
  const byKeyword = new Map(negated.topics.map((t) => [t.keyword, t.stanceSignals]));
  assert.ok(!byKeyword.get("車")!.includes("curiosity"), "「興味がない」を好奇心信号にしない");
  assert.ok(!byKeyword.get("パン")!.includes("interest"), "「好きではない」を興味信号にしない");
  assert.ok(!byKeyword.get("コーヒー")!.includes("curiosity"), "「気にならない」を好奇心信号にしない");
  assert.ok(byKeyword.get("ガンダム")!.includes("interest"), "肯定の好みは信号に残る");
  assert.ok(byKeyword.get("ガンダム")!.includes("curiosity"), "肯定の知りたいは信号に残る");
});

test("全体俯瞰：敬称の有無だけで異なる候補は別IDになる", () => {
  const ctx = buildBroadRecallContext([
    mem(["リュウ"], "リュウの話", "2026-09-01T03:00:00.000Z"),
    mem(["リュウさん"], "リュウさんの話", "2026-09-02T03:00:00.000Z"),
  ], "今までの話題を一覧にして", [], { excludeConversationId: "NOW" })!;
  const ids = ctx.topics.filter((t) => t.keyword.startsWith("リュウ")).map((t) => t.candidateId);
  assert.equal(ids.length, 2);
  assert.equal(new Set(ids).size, 2, "敬称の有無だけで候補IDを同一にしない");
  const round = sanitizeBroadRecallContext(JSON.parse(JSON.stringify(ctx)))!;
  const roundIds = round.topics.filter((t) => t.keyword.startsWith("リュウ")).map((t) => t.candidateId);
  assert.equal(new Set(roundIds).size, 2, "sanitize後も別IDを保つ");
});

test("明示的な創作要求は広げ要求の早期除外で落とさない", () => {
  assert.equal(detectBroadRecallKind("もっと面白いアイデア出して"), "creative");
  assert.equal(detectBroadRecallKind("もっと面白いアイデア出して", ["自分が今まで興味を持ったことって一覧にできる？"]), "creative");
  assert.equal(detectBroadOverviewMode("もっと面白いアイデア出して", ["自分が今まで興味を持ったことって一覧にできる？"]), null, "俯瞰の続きにはしない");
  // 新しい主語の有無の問いは従来どおり索引を付けない。
  assert.equal(detectBroadRecallKind("他に夕飯のアイデアある？", ["自分が今まで興味を持ったことって一覧にできる？"]), null);
});

test("全体俯瞰：期間限定要求を全期間集計の新しい俯瞰経路に入れない", () => {
  for (const text of [
    "去年のキーワードランキングを教えて",
    "今年興味を持ったことを一覧にして",
    "先月の話題をランキングにして",
    "過去1年の関心事を整理して",
    "2025年の話題を一覧にして",
    "12月のキーワードランキングを見たい",
  ]) {
    assert.equal(detectBroadOverviewMode(text), null, text);
    assert.equal(detectBroadRecallKind(text), null, text);
    assert.equal(buildBroadRecallContext(fixture(), text, [], { excludeConversationId: "NOW" }), null, text);
  }
  // 全期間の俯瞰は従来どおり発火する。
  assert.equal(detectBroadOverviewMode("今までのキーワードランキングを教えて"), "ranking");
  assert.equal(detectBroadOverviewMode("自分が今まで興味を持ったことって一覧にできる？"), "interest");
});

test("全体俯瞰：対象限定の一般一覧を記憶俯瞰にせず検索を抑止しない", () => {
  for (const text of [
    "Pythonのキーワード一覧を教えて",
    "英会話で使える話題を一覧にして",
    "車に関する話題を一覧にして",
    "自分のPythonのキーワード一覧を教えて",
    "キーワード一覧を教えて",
    "話題を一覧にして",
  ]) {
    assert.equal(detectBroadOverviewMode(text), null, text);
    assert.equal(detectBroadRecallKind(text), null, text);
    assert.equal(buildBroadRecallContext(fixture(), text, [], { excludeConversationId: "NOW" }), null, text);
  }
  // 個人・記憶範囲が明示された俯瞰と、一人称が含意される興味表現は従来どおり。
  assert.equal(detectBroadOverviewMode("今までの話題を一覧にして"), "topics");
  assert.equal(detectBroadOverviewMode("今までの車の話題を一覧にして"), "topics");
  assert.equal(detectBroadOverviewMode("興味を持ったことを一覧にして"), "interest");
  assert.equal(detectBroadOverviewMode("今までのキーワードランキングを教えて"), "ranking");
});

/** 俯瞰の続き（複数ページ）を検証できる候補数の多いプール。 */
function overviewPool(topicCount = 70): MemoryObject[] {
  seq = 0;
  const pool = [
    mem(["車"], "車が好きで乗りたい", "2026-09-10T03:00:00.000Z"),
    mem(["仕事"], "仕事の調整をした", "2026-09-09T03:00:00.000Z"),
    mem(["ガンダム"], "ガンダムが好き", "2026-09-08T03:00:00.000Z"),
  ];
  for (let i = 0; i < topicCount; i += 1) {
    pool.push(mem([`話題${i}`], `話題${i}の記録`, `2026-08-${String((i % 28) + 1).padStart(2, "0")}T03:00:00.000Z`));
  }
  return pool;
}

test("継続目的：興味一覧→「いや、もっと全部出して」→「違う、気になったことを一覧にして」で俯瞰が維持される", () => {
  const pool = overviewPool();
  const turns = [
    "自分が今まで興味を持ったことって一覧にできる？",
    "いや、もっと全部出して",
    "違う、気になったことを一覧にして",
    "他にもあるでしょ",
  ];
  const contexts = turns.map((text, i) => buildBroadRecallContext(pool, text, turns.slice(0, i), { excludeConversationId: "NOW" })!);
  // 初回は独立した興味俯瞰、2ターン目は拡大（続きの候補）、3ターン目は言い換え（最初から出し直し）。
  assert.equal(contexts[0].overview?.mode, "interest");
  assert.equal(contexts[0].overview?.purpose, undefined);
  assert.equal(classifyBroadOverviewContinuation(turns[1], turns.slice(0, 1)), "expand");
  assert.equal(contexts[1].overview?.mode, "continuation");
  assert.equal(contexts[1].overview?.purpose, "expand");
  assert.equal(classifyBroadOverviewContinuation(turns[2], turns.slice(0, 2)), "rephrase");
  assert.equal(contexts[2].overview?.mode, "interest", "言い換えは連鎖の目的（興味）を引き継ぐ");
  assert.equal(contexts[2].overview?.purpose, "rephrase");
  for (const ctx of contexts) {
    assert.ok(ctx.overview, "全ターンで俯瞰材料が付く");
    assert.equal(ctx.suppressWebSearch, true, "記憶俯瞰の継続では検索を抑止する");
  }
  const ids = contexts.map((ctx) => new Set(ctx.topics.map((t) => t.candidateId)));
  assert.equal(contexts[0].overview?.presentedFrom, 1);
  assert.equal(contexts[1].overview?.presentedFrom, 19, "拡大は続きの候補を渡す");
  assert.ok(contexts[1].topics.every((t) => !ids[0].has(t.candidateId)), "拡大で配送済み候補を繰り返さない");
  assert.equal(contexts[2].overview?.presentedFrom, 1, "言い換えは最初から出し直す");
  assert.deepEqual([...ids[2]].sort(), [...ids[0]].sort(), "言い換えで先頭候補が欠落しない");
  // 言い換え後の続きは、言い換え後の提示を基準に数える（3ページ目に飛ばない）。
  assert.equal(contexts[3].overview?.purpose, "expand");
  assert.equal(contexts[3].overview?.presentedFrom, 19);
  assert.ok(contexts[3].topics.every((t) => !ids[2].has(t.candidateId)), "言い換え後の続きで配送済みを繰り返さない");
  // 目的は sanitize を通っても保持され、不正な目的は落とされる。
  assert.equal(sanitizeBroadRecallContext(JSON.parse(JSON.stringify(contexts[1])))?.overview?.purpose, "expand");
  assert.equal(sanitizeBroadRecallContext(JSON.parse(JSON.stringify(contexts[2])))?.overview?.purpose, "rephrase");
  const invalid = JSON.parse(JSON.stringify(contexts[1]));
  invalid.overview.purpose = "new-topic";
  assert.equal(sanitizeBroadRecallContext(invalid)?.overview?.purpose, undefined);
});

test("継続目的の分類：拡大・不足・条件・言い換えを形で分け、連鎖の外では発火しない", () => {
  const head = "自分が今まで興味を持ったことって一覧にできる？";
  const cases: [string, string][] = [
    ["もっと全部出して", "expand"],
    ["全部出して", "expand"],
    ["残りも出して", "expand"],
    ["いや、他にもあるでしょ", "expand"],
    ["少ない", "insufficiency"],
    ["それだけじゃないでしょ", "insufficiency"],
    ["まだあるでしょ", "insufficiency"],
    ["少ない、もっと出して", "insufficiency"],
    ["車以外で他にもあるでしょ", "condition"],
    ["仕事関係は除いて他にもあるでしょ", "condition"],
    ["人物は除いて他にもあるでしょ", "condition"],
    ["仕事関係だけ出して", "condition"],
    ["違う、気になったことを一覧にして", "rephrase"],
    ["引っかかったもの一覧にして", "rephrase"],
    ["心に残った話題を一覧にして", "rephrase"],
    ["キーワードを一覧にして", "rephrase"],
    ["違う、車以外で一覧にして", "rephrase"],
    ["今までの話題をランキングにして", "rephrase"],
  ];
  for (const [text, purpose] of cases) {
    assert.equal(classifyBroadOverviewContinuation(text, [head]), purpose, text);
    assert.ok(detectBroadOverviewMode(text, [head]), `俯瞰が維持される: ${text}`);
    assert.equal(detectBroadRecallKind(text, [head]), "memory", text);
  }
  // 同じ形でも連鎖が無ければ俯瞰にしない（個人・記憶範囲は連鎖が供給する）。
  for (const text of ["もっと全部出して", "少ない", "気になったことを一覧にして", "キーワードを一覧にして", "車は除いて"]) {
    assert.equal(classifyBroadOverviewContinuation(text, []), null, text);
    assert.equal(detectBroadOverviewMode(text, []), null, text);
    assert.equal(buildBroadRecallContext(overviewPool(), text, [], { excludeConversationId: "NOW" }), null, text);
  }
  // 訂正標識付きの主語なし拡大は、創作の連鎖でも続きとして読める。
  assert.equal(detectBroadRecallKind("いや、もっと全部出して", ["なんかアイデア出して"]), "creative");
  assert.equal(detectBroadRecallKind("もっと全部出して", []), null);
  // 言い換えで明示された mode は引き継ぎより優先する。
  assert.equal(detectBroadOverviewMode("今までの話題をランキングにして", [head]), "ranking");
  // 範囲明示の無い言い換えでも、明示されたランキング操作は興味順より優先する。
  assert.equal(detectBroadOverviewMode("キーワードをランキングにして", [head]), "ranking");
  assert.equal(detectBroadOverviewMode("話題を多い順に並べて", [head]), "ranking");
  const ranked = buildBroadRecallContext(overviewPool(), "キーワードをランキングにして", [head], { excludeConversationId: "NOW" })!;
  assert.equal(ranked.overview?.mode, "ranking");
  assert.equal(ranked.overview?.purpose, "rephrase");
  assert.equal(detectBroadOverviewMode("違う、気になったことを一覧にして", ["今までのキーワードランキングを教えて"]), "ranking", "明示が無い言い換えは連鎖の mode を引き継ぐ");
});

test("継続目的の配送：不足→条件→拡大でページが進み、除外条件が累積する", () => {
  const pool = overviewPool();
  const turns = [
    "自分が今まで興味を持ったことって一覧にできる？",
    "少ない",
    "車以外で他にもあるでしょ",
    "もっと全部出して",
  ];
  const contexts = turns.map((text, i) => buildBroadRecallContext(pool, text, turns.slice(0, i), { excludeConversationId: "NOW" })!);
  assert.deepEqual(contexts.map((ctx) => ctx.overview?.purpose), [undefined, "insufficiency", "condition", "expand"]);
  assert.deepEqual(contexts.map((ctx) => ctx.overview?.presentedFrom), [1, 19, 37, 55]);
  const seen = new Set<string>();
  for (const ctx of contexts) {
    for (const topic of ctx.topics) {
      assert.ok(!seen.has(topic.candidateId), `候補を繰り返さない: ${topic.keyword}`);
      seen.add(topic.candidateId);
    }
  }
  assert.ok(contexts[0].topics.some((t) => t.keyword === "車"), "前提：車は先頭ページにある");
  assert.ok(contexts[2].topics.every((t) => t.keyword !== "車"), "条件で除外対象を出さない");
  assert.ok(contexts[3].topics.every((t) => t.keyword !== "車"), "除外条件が次の拡大でも維持される");
  // 条件＋一覧操作は最初から出し直し、条件を適用する。
  const revised = buildBroadRecallContext(pool, "違う、仕事関係は除いて一覧にして", [turns[0]], { excludeConversationId: "NOW" })!;
  assert.equal(revised.overview?.purpose, "rephrase");
  assert.equal(revised.overview?.presentedFrom, 1);
  assert.ok(revised.topics.every((t) => t.keyword !== "仕事"), "出し直しでも除外条件を適用する");
  assert.ok(revised.topics.some((t) => t.keyword === "車"), "除外していない先頭候補は残る");
  // 種別そのものの除外（人物）は、続きの候補から人物話題を外す。
  seq = 0;
  const personPool: MemoryObject[] = [];
  for (let i = 0; i < 6; i += 1) {
    for (let j = 0; j < 3; j += 1) personPool.push(personMem(`人物${i}さん`, ["日常"], `人物${i}さんと仕事の調整をした${j}`, "2026-09-01T03:00:00.000Z"));
  }
  for (let i = 0; i < 50; i += 1) personPool.push(mem([`話題${i}`], i < 25 ? `話題${i}が好き` : `話題${i}の記録`, "2026-08-01T03:00:00.000Z"));
  const plainNext = buildBroadRecallContext(personPool, "他にもあるでしょ", [turns[0]], { excludeConversationId: "NOW" })!;
  assert.ok(plainNext.topics.some((t) => t.kind === "person"), "前提：通常の続きには人物話題が残る");
  const noPersons = buildBroadRecallContext(personPool, "人物は除いて他にもあるでしょ", [turns[0]], { excludeConversationId: "NOW" })!;
  assert.equal(noPersons.overview?.purpose, "condition");
  assert.ok(noPersons.topics.every((t) => t.kind !== "person"), "人物除外で人物話題を出さない");
  assert.equal(noPersons.topics.length, 18, "除外で空いた枠を次候補で埋める");
});

test("継続目的の切断：新しい話題・外部要求・期間変更で連鎖を切り、検索を抑止しない", () => {
  const pool = overviewPool();
  const head = "自分が今まで興味を持ったことって一覧にできる？";
  for (const text of ["他に夕飯のアイデアある？", "もっと面白いアイデア出して", "今日は疲れた", "違う、夕飯の候補を一覧にして", "Pythonのキーワード一覧にして", "もう一覧はやめて"]) {
    assert.equal(classifyBroadOverviewContinuation(text, [head]), "new-topic", text);
    assert.equal(detectBroadOverviewMode(text, [head]), null, text);
  }
  assert.equal(detectBroadRecallKind("もっと面白いアイデア出して", [head]), "creative", "新しい創作要求は俯瞰の続きにせず創作入口として扱う");
  for (const text of ["他に最新のニュースはある？", "Webで調べて", "車の最新価格を教えて", "流行りの話題を一覧にして", "ニュースを一覧にして"]) {
    assert.equal(classifyBroadOverviewContinuation(text, [head]), "external", text);
    assert.equal(detectBroadOverviewMode(text, [head]), null, text);
    assert.equal(buildBroadRecallContext(pool, text, [head], { excludeConversationId: "NOW" }), null, `外部要求で俯瞰材料を付けず検索を抑止しない: ${text}`);
  }
  // 期間限定への範囲変更は全期間集計の続きにしない。
  for (const text of ["違う、去年の気になったことを一覧にして", "最近気になったことを一覧にして", "今日の分ももっと全部出して"]) {
    assert.equal(classifyBroadOverviewContinuation(text, [head]), "new-topic", text);
    assert.equal(buildBroadRecallContext(pool, text, [head], { excludeConversationId: "NOW" }), null, text);
  }
  // 話題変更を挟んだ後の拡大要求は、過去の俯瞰の続きにしない。
  assert.equal(classifyBroadOverviewContinuation("他にもあるでしょ", [head, "今日は疲れた"]), null);
  assert.equal(detectBroadOverviewMode("いや、もっと全部出して", [head, "他に最新のニュースはある？"]), null);
  // 記憶俯瞰と現在情報の混合要求は俯瞰を維持しつつ検索を抑止しない。
  const mixed = buildBroadRecallContext(pool, "今までの興味を一覧にして、最新のニュースも教えて", [head], { excludeConversationId: "NOW" })!;
  assert.equal(mixed.overview?.purpose, "rephrase");
  assert.equal(mixed.suppressWebSearch, false);
});

test("継続目的の絞り込み：条件・言い換えのどちらでも一致候補だけを先頭から渡し、続きでも保持する", () => {
  const pool = overviewPool();
  const head = "自分が今まで興味を持ったことって一覧にできる？";
  const first = buildBroadRecallContext(pool, head, [], { excludeConversationId: "NOW" })!;
  assert.ok(first.topics.some((t) => t.keyword === "仕事"), "前提：仕事は先頭ページにある");
  // 条件形は未配送の続きではなく、配送済みの一致候補も含めて先頭から渡す。
  const narrowed = buildBroadRecallContext(pool, "仕事関係だけ出して", [head], { excludeConversationId: "NOW" })!;
  assert.equal(narrowed.overview?.purpose, "condition");
  assert.deepEqual(narrowed.topics.map((t) => t.keyword), ["仕事"], "無関係な話題を絞り込み結果として渡さない");
  assert.equal(narrowed.overview?.presentedFrom, 1);
  assert.equal(narrowed.overview?.candidateCount, 1);
  assert.equal(narrowed.overview?.hasMore, false);
  // 言い換え形でも同じく絞り込みを適用する。
  const rephrased = buildBroadRecallContext(pool, "仕事関係だけ一覧にして", [head], { excludeConversationId: "NOW" })!;
  assert.equal(rephrased.overview?.purpose, "rephrase");
  assert.deepEqual(rephrased.topics.map((t) => t.keyword), ["仕事"]);
  assert.equal(rephrased.overview?.presentedFrom, 1);
  // 話題名での絞り込みも、配送済み候補を欠落させない。
  const carOnly = buildBroadRecallContext(pool, "車だけ出して", [head], { excludeConversationId: "NOW" })!;
  assert.deepEqual(carOnly.topics.map((t) => t.keyword), ["車"]);
  // 一致候補が多い場合は、絞り込み後の続きも条件を保持してページが進む。
  seq = 0;
  const workPool: MemoryObject[] = [];
  for (let i = 0; i < 25; i += 1) workPool.push(mem([`仕事話題${i}`], `仕事の調整をした${i}`, "2026-09-01T03:00:00.000Z"));
  for (let i = 0; i < 40; i += 1) workPool.push(mem([`話題${i}`], `話題${i}が好き`, "2026-08-01T03:00:00.000Z"));
  const workFirst = buildBroadRecallContext(workPool, "仕事関係だけ出して", [head], { excludeConversationId: "NOW" })!;
  assert.equal(workFirst.topics.length, 18);
  assert.ok(workFirst.topics.every((t) => t.keyword.startsWith("仕事話題")), "絞り込み先頭ページは一致候補だけ");
  assert.equal(workFirst.overview?.candidateCount, 25);
  assert.equal(workFirst.overview?.hasMore, true);
  const workNext = buildBroadRecallContext(workPool, "他にもあるでしょ", [head, "仕事関係だけ出して"], { excludeConversationId: "NOW" })!;
  assert.equal(workNext.overview?.purpose, "expand");
  assert.equal(workNext.overview?.presentedFrom, 19, "続きは絞り込み後の配送済みを基準に数える");
  assert.equal(workNext.topics.length, 7);
  assert.ok(workNext.topics.every((t) => t.keyword.startsWith("仕事話題")), "続きでも絞り込み条件を保持する");
  const delivered = new Set(workFirst.topics.map((t) => t.candidateId));
  assert.ok(workNext.topics.every((t) => !delivered.has(t.candidateId)), "絞り込み後の続きで候補を繰り返さない");
});

test("継続目的の切断：具体的な新しい対象の〜もの／〜こと一覧を言い換えにせず検索を抑止しない", () => {
  const pool = overviewPool();
  const head = "自分が今まで興味を持ったことって一覧にできる？";
  for (const text of [
    "旅行に必要なものを一覧にして",
    "引っ越しでやることを一覧にして",
    "旅行に持っていくものを一覧にして",
    "買い物で買うものを一覧にして",
    "旅行で買ったものを一覧にして",
    "夕飯の候補だけ一覧にして",
    "旅行に必要なものだけ出して",
    "車への興味を一覧にして",
  ]) {
    assert.equal(classifyBroadOverviewContinuation(text, [head]), "new-topic", text);
    assert.equal(detectBroadOverviewMode(text, [head]), null, text);
    assert.equal(buildBroadRecallContext(pool, text, [head], { excludeConversationId: "NOW" }), null, `俯瞰材料を付けず検索を抑止しない: ${text}`);
  }
  // 過去・現在の自分の状態を表す基準の言い換えは従来どおり維持する。
  for (const text of ["気になったことを一覧にして", "気になることを一覧にして", "好きなものを一覧にして", "考えてきたことを一覧にして", "違う、引っかかったのだよ"]) {
    assert.equal(classifyBroadOverviewContinuation(text, [head]), "rephrase", text);
    assert.ok(detectBroadOverviewMode(text, [head]), text);
  }
});

/** カテゴリ（仕事関係）と具体名（株式会社A）の両方を含むプール。 */
function conditionPool(extraTopics = 0): MemoryObject[] {
  seq = 0;
  const pool = [
    mem(["株式会社A"], "株式会社Aと契約の話をした", "2026-09-12T03:00:00.000Z"),
    mem(["株式会社B"], "株式会社Bと契約の話をした", "2026-09-11T03:00:00.000Z"),
    mem(["商談"], "会社で商談の調整をした", "2026-09-10T03:00:00.000Z"),
    mem(["車"], "車が好きで乗りたい", "2026-09-09T03:00:00.000Z"),
    mem(["ガンダム"], "ガンダムが好き", "2026-09-08T03:00:00.000Z"),
    mem(["コーヒー"], "コーヒーが好き", "2026-09-07T03:00:00.000Z"),
  ];
  for (let i = 0; i < extraTopics; i += 1) {
    pool.push(mem([`話題${i}`], `話題${i}が好き`, "2026-08-01T03:00:00.000Z"));
  }
  return pool;
}

test("条件対象の共通判定：カテゴリ除外は姿勢信号の候補まで外れ、具体名の包含は名前の中の一般語で広がらない", () => {
  const pool = conditionPool();
  const head = "自分が今まで興味を持ったことって一覧にできる？";
  const names = (text: string, recent: string[] = [head]) =>
    buildBroadRecallContext(pool, text, recent, { excludeConversationId: "NOW" })!.topics.map((t) => t.keyword);
  // 前提：仕事の姿勢を持つ候補（商談・株式会社A/B）は通常の俯瞰に含まれる。
  const first = buildBroadRecallContext(pool, head, [], { excludeConversationId: "NOW" })!;
  assert.deepEqual(new Set(first.topics.map((t) => t.keyword)), new Set(["株式会社A", "株式会社B", "商談", "車", "ガンダム", "コーヒー"]));
  assert.ok(first.topics.filter((t) => ["株式会社A", "株式会社B", "商談"].includes(t.keyword)).every((t) => t.stanceSignals.includes("work")));
  // (1) カテゴリ除外：話題名に「仕事」を含まない商談・株式会社A/Bも、包含側と同じ
  // カテゴリ判定で外れる（文字列一致だけの除外にしない）。
  const excluded = buildBroadRecallContext(pool, "仕事関係は除いて一覧にして", [head], { excludeConversationId: "NOW" })!;
  assert.equal(excluded.overview?.purpose, "rephrase");
  assert.equal(excluded.overview?.presentedFrom, 1);
  assert.deepEqual(new Set(excluded.topics.map((t) => t.keyword)), new Set(["車", "ガンダム", "コーヒー"]));
  assert.equal(excluded.overview?.candidateCount, 3);
  // カテゴリ包含は従来どおり広く拾う（除外と対称）。
  assert.deepEqual(new Set(names("仕事関係だけ出して")), new Set(["株式会社A", "株式会社B", "商談"]));
  assert.deepEqual(new Set(names("会社関係だけ一覧にして")), new Set(["株式会社A", "株式会社B", "商談"]));
  // (2) 具体名の包含：「株式会社A」の中の「会社」から仕事カテゴリを推測せず、
  // 株式会社B・商談を含めない。条件形・言い換え形のどちらでも同じ。
  const onlyA = buildBroadRecallContext(pool, "株式会社Aだけ出して", [head], { excludeConversationId: "NOW" })!;
  assert.equal(onlyA.overview?.purpose, "condition");
  assert.deepEqual(onlyA.topics.map((t) => t.keyword), ["株式会社A"]);
  assert.deepEqual(onlyA.topics.map((t) => t.candidateId), ["keyword:株式会社a"], "候補IDは従来どおり");
  assert.equal(onlyA.overview?.candidateCount, 1);
  assert.equal(onlyA.overview?.hasMore, false);
  assert.deepEqual(names("株式会社Aだけ一覧にして"), ["株式会社A"]);
  // 具体名の除外も対称に、名前全体が当たる候補だけを外す。
  assert.deepEqual(new Set(names("株式会社Aは除いて一覧にして")), new Set(["株式会社B", "商談", "車", "ガンダム", "コーヒー"]));
  // 複数対象でもカテゴリと具体名を同じ判定で扱う。
  assert.deepEqual(new Set(names("仕事関係と車は除いて一覧にして")), new Set(["ガンダム", "コーヒー"]));
  assert.deepEqual(new Set(names("車とガンダムだけ出して")), new Set(["車", "ガンダム"]));
  // 短い話題名＋カテゴリの並びも語順によらず分割する（除外でも同じ）。
  assert.deepEqual(new Set(names("車と仕事だけ出して")), new Set(["車", "商談", "株式会社A", "株式会社B"]));
  assert.deepEqual(new Set(names("仕事と車だけ出して")), new Set(["車", "商談", "株式会社A", "株式会社B"]));
  assert.ok(!names("車と仕事は除いて一覧にして").includes("商談"));
  // 種別も包含・除外で同じ判定（このプールに人物話題は無い）。
  assert.deepEqual(names("人物だけ出して"), []);
  assert.deepEqual(names("人は除いて一覧にして"), names("キーワードだけ出して"));
  // 検索分離は不変：記憶俯瞰の条件変更では検索を抑止する。
  assert.equal(excluded.suppressWebSearch, true);
  assert.equal(onlyA.suppressWebSearch, true);
});

test("条件対象の共通判定：同条件の継続では条件を保持し、条件変更では先頭から出し直す", () => {
  const head = "自分が今まで興味を持ったことって一覧にできる？";
  // カテゴリ除外の同条件継続：続きのページにも仕事の姿勢の候補が戻らない。
  const pool = conditionPool(25);
  const excludedFirst = buildBroadRecallContext(pool, "仕事関係は除いて一覧にして", [head], { excludeConversationId: "NOW" })!;
  assert.equal(excludedFirst.topics.length, 18);
  assert.ok(excludedFirst.topics.every((t) => !t.stanceSignals.includes("work")), "先頭ページに仕事関係が無い");
  assert.equal(excludedFirst.overview?.candidateCount, 28);
  const excludedNext = buildBroadRecallContext(pool, "他にもあるでしょ", [head, "仕事関係は除いて一覧にして"], { excludeConversationId: "NOW" })!;
  assert.equal(excludedNext.overview?.purpose, "expand");
  assert.equal(excludedNext.overview?.presentedFrom, 19, "同条件の継続は続きを渡す");
  assert.equal(excludedNext.topics.length, 10);
  assert.ok(excludedNext.topics.every((t) => !t.stanceSignals.includes("work")), "続きでも仕事関係が戻らない");
  const delivered = new Set(excludedFirst.topics.map((t) => t.candidateId));
  assert.ok(excludedNext.topics.every((t) => !delivered.has(t.candidateId)), "同条件の継続で候補を繰り返さない");
  // 具体名包含の同条件継続：続きで株式会社B・商談が紛れ込まない。
  const small = conditionPool();
  const onlyA = buildBroadRecallContext(small, "株式会社Aだけ出して", [head], { excludeConversationId: "NOW" })!;
  const onlyANext = buildBroadRecallContext(small, "他にもあるでしょ", [head, "株式会社Aだけ出して"], { excludeConversationId: "NOW" })!;
  assert.equal(onlyANext.overview?.purpose, "expand");
  assert.deepEqual(onlyANext.topics, [], "具体名の条件を保持し、無関係な候補で埋めない");
  assert.equal(onlyANext.overview?.candidateCount, 1);
  assert.equal(onlyANext.overview?.hasMore, false);
  assert.equal(onlyA.topics.length, 1);
  // 条件変更：カテゴリ除外の後でも、具体名の絞り込み＋一覧は基準を替えて先頭から出し直す。
  const changed = buildBroadRecallContext(small, "株式会社Aだけ一覧にして", [head, "仕事関係は除いて一覧にして"], { excludeConversationId: "NOW" })!;
  assert.equal(changed.overview?.purpose, "rephrase");
  assert.deepEqual(changed.topics.map((t) => t.keyword), ["株式会社A"]);
  assert.equal(changed.overview?.presentedFrom, 1);
  // 条件変更：具体名包含の後のカテゴリ除外＋一覧は、旧条件を引き継がず先頭から出し直す。
  const changedBack = buildBroadRecallContext(small, "仕事関係は除いて一覧にして", [head, "株式会社Aだけ出して"], { excludeConversationId: "NOW" })!;
  assert.equal(changedBack.overview?.purpose, "rephrase");
  assert.deepEqual(new Set(changedBack.topics.map((t) => t.keyword)), new Set(["車", "ガンダム", "コーヒー"]));
  assert.equal(changedBack.overview?.presentedFrom, 1);
});

test("条件対象の共通判定：俯瞰でない索引の下位化でもカテゴリと具体名を同じ判定で扱う", () => {
  const pool = conditionPool();
  const recent = ["なんかアイデア出して"];
  // 具体名の除外は、その名前の候補だけを最下位に回す（株式会社B・商談は下位化しない）。
  const onlyAOut = buildBroadRecallContext(pool, "株式会社A以外なんか無い？", recent, { excludeConversationId: "NOW" })!;
  const aNames = onlyAOut.topics.map((t) => t.keyword);
  assert.equal(aNames[aNames.length - 1], "株式会社A", `具体名だけが最下位: ${aNames}`);
  assert.ok(aNames.indexOf("株式会社B") < aNames.length - 1 && aNames.indexOf("商談") < aNames.length - 1);
  // カテゴリの除外は、仕事の姿勢を持つ候補をまとめて下位に回す。
  const workOut = buildBroadRecallContext(pool, "仕事関係以外なんか無い？", recent, { excludeConversationId: "NOW" })!;
  const workNames = workOut.topics.map((t) => t.keyword);
  assert.deepEqual(new Set(workNames.slice(-3)), new Set(["株式会社A", "株式会社B", "商談"]), `仕事関係が下位: ${workNames}`);
  assert.deepEqual(new Set(workNames.slice(0, 3)), new Set(["車", "ガンダム", "コーヒー"]));
});

test("条件対象の分割：敬称付き短名の内部の「と／や」を並びの区切りにしない", () => {
  seq = 0;
  const pool = [
    mem(["あやかさん"], "あやかさんと話した", "2026-09-12T03:00:00.000Z"),
    mem(["あきさん"], "あきさんと話した", "2026-09-11T03:00:00.000Z"),
    mem(["さとみさん"], "さとみさんと話した", "2026-09-10T03:00:00.000Z"),
    mem(["ゆうとさん"], "ゆうとさんと話した", "2026-09-09T12:00:00.000Z"),
    mem(["ゆうこさん"], "ゆうこさんと話した", "2026-09-09T11:00:00.000Z"),
    mem(["車"], "車が好きで乗りたい", "2026-09-09T03:00:00.000Z"),
    mem(["ガンダム"], "ガンダムが好き", "2026-09-08T03:00:00.000Z"),
  ];
  const head = "自分が今まで興味を持ったことって一覧にできる？";
  const names = (text: string) =>
    buildBroadRecallContext(pool, text, [head], { excludeConversationId: "NOW" })!.topics.map((t) => t.keyword);
  // 「あやかさん」を「あ」と「かさん」に割ると、先頭一致で「あきさん」まで含んでしまう。
  assert.deepEqual(names("あやかさんだけ出して"), ["あやかさん"]);
  assert.deepEqual(names("さとみさんだけ出して"), ["さとみさん"]);
  // 除外でも同じ分割判定で、「あやかさん」だけを外し「あきさん」は残す。
  assert.deepEqual(new Set(names("あやかさんは除いて一覧にして")), new Set(["あきさん", "さとみさん", "ゆうとさん", "ゆうこさん", "車", "ガンダム"]));
  // 区切り文字の直後が敬称だけになる名前（ゆうとさん）も割らない。
  assert.deepEqual(names("ゆうとさんだけ出して"), ["ゆうとさん"]);
  assert.ok(names("ゆうとさんは除いて一覧にして").includes("ゆうこさん"));
  // 本物の複数対象は従来どおり分ける（敬称付き同士・敬称付きと話題名・話題名同士）。
  assert.deepEqual(new Set(names("あやかさんとあきさんだけ出して")), new Set(["あやかさん", "あきさん"]));
  assert.deepEqual(new Set(names("あやかさんと車だけ出して")), new Set(["あやかさん", "車"]));
  assert.deepEqual(new Set(names("車とガンダムだけ出して")), new Set(["車", "ガンダム"]));
});

test("集約候補の構成語名：代表ラベルでない構成語でも絞り込み・除外が当たる", () => {
  seq = 0;
  const aggMem = (keywords: string[], summary: string, date: string) => {
    const m = mem(keywords, summary, date);
    (m as unknown as Record<string, unknown>).topicId = "T1";
    return m;
  };
  const pool = [
    aggMem(["ろくろ"], "ろくろを回した", "2026-08-01T03:00:00.000Z"),
    aggMem(["釉薬"], "釉薬の色を見た", "2026-08-05T03:00:00.000Z"),
    aggMem(["窯元", "ろくろ"], "窯元でろくろを見た", "2026-08-09T03:00:00.000Z"),
    mem(["車"], "車が好きで乗りたい", "2026-08-08T03:00:00.000Z"),
    mem(["ガンダム"], "ガンダムが好き", "2026-08-07T03:00:00.000Z"),
  ];
  const head = "自分が今まで興味を持ったことって一覧にできる？";
  const topics = (text: string) =>
    buildBroadRecallContext(pool, text, [head], { excludeConversationId: "NOW" })!.topics;
  // 前提：ろくろ／釉薬／窯元は1つの集約候補で、代表ラベルは構成語の先頭。
  const all = buildBroadRecallContext(pool, head, [], { excludeConversationId: "NOW" })!.topics;
  const agg = all.find((t) => (t.memberKeywords?.length ?? 0) >= 2);
  assert.ok(agg, JSON.stringify(all));
  assert.deepEqual([...agg!.memberKeywords!].sort(), ["ろくろ", "釉薬", "窯元"].sort());
  // 構成語名での絞り込み（包含）：代表ラベルでない「釉薬」「窯元」でも集約候補だけが残る。
  for (const name of ["釉薬", "窯元"]) {
    const only = topics(`${name}だけ出して`);
    assert.equal(only.length, 1, `${name}だけ: ${JSON.stringify(only.map((t) => t.keyword))}`);
    assert.ok((only[0].memberKeywords ?? []).includes(name), `${name}を含む集約候補`);
    // 絞り込んだ構成語が見出しと代表要約に残る（材料から消えない）。
    assert.equal(only[0].keyword, name, `${name}が見出しに昇格する`);
    assert.ok(only[0].representativeSummary.includes(name), `${name}の代表要約: ${only[0].representativeSummary}`);
  }
  // 構成語名での除外：集約候補が外れ、無関係な候補は残る。
  const excluded = topics("釉薬は除いて一覧にして");
  assert.ok(!excluded.some((t) => (t.memberKeywords ?? []).includes("釉薬")), "釉薬を含む集約候補は除外される");
  assert.deepEqual(new Set(excluded.map((t) => t.keyword)), new Set(["車", "ガンダム"]));
});

test("一般提案相談：今週何しようかで過去材料がproposalとして渡る", () => {
  for (const text of [
    "今週何しようかな",
    "来週何に取り組もうかな",
    "今度の休み、どう過ごそうか",
    "今月の目標、どうしようかな",
    "何か提案して",
    "何しようかな",
  ]) {
    assert.equal(detectBroadOverviewMode(text), "proposal", text);
  }
  const ctx = buildBroadRecallContext(fixture(), "今週何しようかな", [], { excludeConversationId: "NOW" });
  assert.ok(ctx);
  assert.equal(ctx.overview?.mode, "proposal");
  assert.equal(ctx.suppressWebSearch, false, "提案相談では検索判断を塞がない");
  assert.ok(ctx.topics.length <= 8);
  assert.ok(ctx.topics.some((t) => t.keyword === "車"));
  const sanitized = sanitizeBroadRecallContext(JSON.parse(JSON.stringify(ctx)));
  assert.equal(sanitized?.overview?.mode, "proposal");
  // 続きでも候補材料が消えない
  assert.equal(detectBroadOverviewMode("他にもある？", ["今週何しようかな"]), "continuation");
  // 続きでも proposal のページサイズ（8件）を保つ。18件に変わると残り候補が
  // 配送済み扱いになり、続きで何も届かなくなる。
  const twelve = Array.from({ length: 12 }, (_, i) =>
    mem([`候補話題${i}`], `候補話題${i}が好きで取り組みたい`, `2026-12-${String(i + 1).padStart(2, "0")}T03:00:00.000Z`));
  const proposalFirst = buildBroadRecallContext(twelve, "今週何しようかな", [], { excludeConversationId: "NOW" })!;
  assert.equal(proposalFirst.topics.length, 8);
  assert.equal(proposalFirst.overview?.hasMore, true);
  const proposalNext = buildBroadRecallContext(twelve, "他にもある？", ["今週何しようかな"], { excludeConversationId: "NOW" })!;
  assert.equal(proposalNext.topics.length, 4, "続きで残り4件が届く");
  const proposalFirstIds = new Set(proposalFirst.topics.map((t) => t.candidateId));
  assert.ok(proposalNext.topics.every((t) => !proposalFirstIds.has(t.candidateId)), "続きで配送済みを繰り返さない");
});

test("一般提案相談の境界：具体対象・現在情報・否定ではproposalにしない", () => {
  for (const text of [
    "今週末、映画何見ようかな",
    "今日の夕飯何しようかな",
    "来週の旅行先、おすすめある？",
    "今週の天気どうかな",
    "提案はいらない、今週は休む",
    "今週は仕事が忙しい",
  ]) {
    assert.notEqual(detectBroadOverviewMode(text), "proposal", text);
  }
});
