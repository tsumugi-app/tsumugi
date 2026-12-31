import assert from "node:assert/strict";
import test from "node:test";
import {
  buildRuleHistoryContext,
  buildRuleHistorySection,
  buildRuleMemoPrompt,
  collectRuleMemoMaterials,
  ruleHistoryUsableMemoryIds,
  sanitizeRuleHistoryContext,
} from "./ruleHistory";
import {
  mergePreferenceRulesStates,
  parsePreferenceRulesStateStrict,
  selectSceneRule,
  serializePreferenceRulesState,
  setRuleHistoryMemo,
  type PreferenceRule,
} from "./preferenceRules";
import type { Conversation, MemoryObject } from "./types";

const rule: PreferenceRule = {
  id: "r1",
  kind: "scene",
  title: "体重・トレーニング",
  instruction: "体重とその日のトレーニングや食べたものなどを伝えていくのでフィードバックをもらいたい",
  triggerTerms: ["体重", "トレーニング"],
  quote: "体重とその日のトレーニングや食べたものなどを伝えていくのでフィードバックをもらいたい。",
  createdAt: "2026-12-19T00:00:00.000Z",
  updatedAt: "2026-12-19T00:00:00.000Z",
  enabled: true,
  status: "active",
  schemaVersion: 1,
};

function conv(id: string, turns: Array<[string, string]>): Conversation {
  return {
    id,
    persona: "analyst",
    startedAt: turns[0][1],
    endedAt: turns[turns.length - 1][1],
    turns: turns.map(([content, timestamp], i) => ({
      role: i % 2 === 0 ? ("user" as const) : ("ai" as const),
      content,
      timestamp,
    })),
    status: "captured",
    memoryObjectIds: [],
    createdAt: turns[0][1],
    updatedAt: turns[turns.length - 1][1],
  } as unknown as Conversation;
}

function mem(id: string, summary: string, date: string, source?: string): MemoryObject {
  return {
    id,
    date,
    types: [],
    content: summary,
    summary,
    keywords: ["体重"],
    themeIds: [],
    personIds: [],
    emotionIds: [],
    goalIds: [],
    ideaIds: [],
    eventIds: [],
    links: [],
    createdAt: date,
    updatedAt: date,
    ...(source ? { metadata: { source } } : {}),
  } as unknown as MemoryObject;
}

test("昨日の数値報告（話題語なし）が直近履歴として拾われる", () => {
  const yesterday = conv("c-yesterday", [
    ["「体重・トレーニング」のルールでお願いします", "2026-12-20T12:00:00.000Z"],
    ["了解", "2026-12-20T12:00:10.000Z"],
    ["74.1キロ。トレーニングなし、昼はそば", "2026-12-20T12:01:00.000Z"],
    ["了解", "2026-12-20T12:01:10.000Z"],
  ]);
  const ctx = buildRuleHistoryContext(rule, {
    memories: [mem("m-nov", "体重74.5kgだった", "2026-11-20T00:00:00.000Z")],
    conversations: [yesterday],
    excludeConversationId: "c-today",
  });
  assert.ok(ctx);
  assert.equal(ctx.items[0].date, "2026-12-20");
  assert.match(ctx.items[0].excerpt, /74\.1キロ/);
  // 発動文そのものは履歴に入らない
  assert.ok(!ctx.items.some((i) => i.excerpt.includes("ルールでお願いします")));
  // 古いMemoryも候補には入るが新しい順で後ろ
  assert.equal(ctx.items[ctx.items.length - 1].date, "2026-11-20");
});

test("数値だけの報告ターンでも場面ルールが発火する", () => {
  const scene = selectSceneRule("74.2キロ。昼にラーメン", [rule], []);
  assert.equal(scene?.id, "r1");
  // 無関係な数値は発火しない
  assert.equal(selectSceneRule("3キロ先の店に行った", [rule], []), null);
});

test("現在の会話・配信済みMemory・意思遮断は除外される", () => {
  const current = conv("c-today", [["体重74.2キロ", "2026-12-21T12:46:00.000Z"]]);
  const ctx = buildRuleHistoryContext(rule, {
    memories: [mem("m1", "体重74.5kgだった", "2026-11-20T00:00:00.000Z")],
    conversations: [current],
    excludeConversationId: "c-today",
    deliveredMemoryIds: new Set(["m1"]),
  });
  assert.equal(ctx, null);

  const blocked = buildRuleHistoryContext(rule, {
    memories: [mem("m1", "体重74.5kgだった", "2026-11-20T00:00:00.000Z")],
    conversations: [],
    excludeConversationId: "c-today",
    excludeText: (t) => t.includes("74.5"),
  });
  assert.equal(blocked, null);
});

test("トリガー語なしルール・一致なしは null（通常ターン無影響）", () => {
  assert.equal(
    buildRuleHistoryContext(
      { title: "x", triggerTerms: [] },
      { memories: [], conversations: [], excludeConversationId: "c" }
    ),
    null
  );
  assert.equal(buildRuleHistorySection(null), "");
});

test("sanitize は形・件数・長さを守り、不正は null", () => {
  assert.equal(sanitizeRuleHistoryContext(null), null);
  assert.equal(sanitizeRuleHistoryContext({ ruleTitle: "x", items: [] }), null);
  const ok = sanitizeRuleHistoryContext({
    ruleTitle: "体重・トレーニング",
    items: [
      { date: "2026-12-20", excerpt: "74.1キロ", source: "conversation" },
      { date: "bad", excerpt: "x" },
      { date: "2026-12-19", excerpt: "74.1キロ", source: "memory" },
      { date: "2026-12-18", excerpt: "74.3キロ" },
      { date: "2026-12-17", excerpt: "74.4キロ" },
    ],
  });
  assert.ok(ok);
  assert.equal(ok.items.length, 3);
  const section = buildRuleHistorySection(ok);
  assert.match(section, /これまでの経緯/);
  assert.match(section, /繋げて理解する/);
  assert.ok(section.length < 900, `section too long: ${section.length}`);
});


test("経緯メモ＋直近生報告が一緒に渡り、比較は義務にしない", () => {
  const withMemo: PreferenceRule = {
    ...rule,
    historyMemo: { text: "11月74.5kgから少しずつ下がり、12月は74kg前後。ラーメンの翌日は一時的に増えやすい。", updatedAt: "2026-12-20T00:00:00.000Z", sourceMemoryIds: [], sourceConversationIds: [] },
  };
  const yesterday = conv("c-y", [
    ["74.1キロ。昼はそば", "2026-12-20T12:00:00.000Z"],
    ["了解", "2026-12-20T12:00:10.000Z"],
  ]);
  const ctx = buildRuleHistoryContext(withMemo, {
    memories: [], conversations: [yesterday], excludeConversationId: "c-today",
  });
  assert.ok(ctx?.memo?.includes("74.5kg"));
  assert.match(ctx!.items[0].excerpt, /74\.1キロ/);
  const section = buildRuleHistorySection(ctx);
  assert.match(section, /毎回比較を言わない/);
  assert.ok(section.length < 1600, `section=${section.length}字`);
});

test("配信文：出所を明示し、今の会話に無いことを理由に取り消させない（2026-12-23サンプル回帰）", () => {
  const section = buildRuleHistorySection({
    ruleTitle: "体重・トレーニング",
    memo: "昨日は風邪気味でトレーニングなし。",
    items: [
      { date: "2026-12-22", excerpt: "73.7キロ　風邪気味なのでトレーニングなし", source: "conversation" },
      { date: "2026-12-21", excerpt: "74.2kgだった", source: "memory" },
    ],
  });
  // 出所の区別（逐語／要約）
  assert.match(section, /2026-12-22（本人の発言）/);
  assert.match(section, /2026-12-21（記録の要約）/);
  // 記録にある範囲では事実として使ってよい／取り消し・謝罪を誘発しない
  assert.match(section, /本人が過去に報告した内容の記録/);
  assert.match(section, /今の会話に見えなくても事実として自然に使ってよい/);
  assert.match(section, /取り消したり謝ったりしない/);
  // 材料に無いことは作らない、は維持
  assert.match(section, /記録に無い変化・理由・心情は作らない/);
  // 似た事柄（風邪気味と咳）を混同して正しい答えを訂正させない（2026-12-24サンプル回帰）
  assert.match(section, /記録ごとに区別し、一方の日付や内容を他方に移さない/);
  assert.match(section, /自分の前の答えが記録と合っているなら、謝って訂正しない/);
  // 物語系の但し書きは報告系には出さない
  assert.doesNotMatch(section, /創作の続き材料/);
});

test("配信文：物語系では事実として使ってよいと言わない", () => {
  const section = buildRuleHistorySection({
    ruleTitle: "今日の物語",
    memo: "主人公ミオが港町を出た。",
    items: [{ date: "2026-12-22", excerpt: "ミオは灯台へ向かった", source: "conversation" }],
    story: true,
  });
  assert.match(section, /創作の続き材料であり、本人の事実ではない/);
  assert.doesNotMatch(section, /事実として自然に使ってよい/);
  // sanitize を通しても story が保持される
  const sanitized = sanitizeRuleHistoryContext({
    ruleTitle: "今日の物語",
    items: [{ date: "2026-12-22", excerpt: "ミオは灯台へ向かった", source: "conversation" }],
    story: true,
  });
  assert.equal(sanitized?.story, true);
});

test("意思遮断に触れる経緯メモは配信しない", () => {
  const withMemo: PreferenceRule = {
    ...rule,
    historyMemo: { text: "秘密の話題の経緯", updatedAt: "2026-12-20T00:00:00.000Z", sourceMemoryIds: [], sourceConversationIds: [] },
  };
  const ctx = buildRuleHistoryContext(withMemo, {
    memories: [], conversations: [], excludeConversationId: "c-today",
    excludeText: (t) => t.includes("秘密"),
  });
  assert.equal(ctx, null);
});

test("物語系：過去の物語本文があらすじ材料になり、事実Memoryは混ぜない", () => {
  const storyRule: PreferenceRule = {
    ...rule, id: "r-story", kind: "daily", title: "今日の物語",
    instruction: "毎日、短い物語を聞かせてほしい", triggerTerms: [],
    historyMemo: { text: "主人公ミオが港町を出て、灯台守と出会った。", updatedAt: "2026-12-20T00:00:00.000Z", sourceMemoryIds: [], sourceConversationIds: [] },
  };
  const past = conv("c-story", [
    ["今日の物語を聞かせて", "2026-12-20T12:00:00.000Z"],
    ["ミオは港町を出て、霧の灯台へ向かった。灯台守の老人は、失くした鍵の話をした。", "2026-12-20T12:00:10.000Z"],
  ]);
  const ctx = buildRuleHistoryContext(storyRule, {
    memories: [mem("m1", "体重74.5kgだった", "2026-11-20T00:00:00.000Z")],
    conversations: [past], excludeConversationId: "c-today",
  });
  assert.ok(ctx?.memo?.includes("ミオ"));
  assert.match(ctx!.items[0].excerpt, /灯台/);
  assert.ok(!ctx!.items.some((i) => i.excerpt.includes("74.5")));
  const materials = collectRuleMemoMaterials(storyRule, { memories: [], conversations: [past] });
  assert.equal(materials.length, 1);
  const prompt = buildRuleMemoPrompt({ ruleTitle: storyRule.title, instruction: storyRule.instruction, story: true, materials });
  assert.match(prompt.system, /本人の事実として書かない/);
});

test("期間を散らした古い記録が直近2件に静かに混ざる", () => {
  const mk = (id: string, text: string, iso: string) => conv(id, [[text, iso], ["了解", iso]]);
  const ctx = buildRuleHistoryContext(rule, {
    memories: [],
    conversations: [
      mk("c1", "74.1キロ", "2026-12-20T12:00:00.000Z"),
      mk("c2", "74.3キロ", "2026-12-19T12:00:00.000Z"),
      mk("c3", "74.4キロ", "2026-12-18T12:00:00.000Z"),
      mk("c4", "75.0キロ", "2026-11-01T12:00:00.000Z"),
    ],
    excludeConversationId: "c-today",
  });
  assert.deepEqual(ctx!.items.map((i) => i.date), ["2026-12-20", "2026-12-19", "2026-11-01"]);
});

test("経緯メモの保存・読み戻し・統合で巻き戻らない", () => {
  const state = setRuleHistoryMemo({ version: 1, rules: [rule] }, rule.id, {
    text: "推移メモ", updatedAt: "2026-12-21T00:00:00.000Z", lastConversationId: "c1",
  });
  const parsed = parsePreferenceRulesStateStrict(serializePreferenceRulesState(state));
  assert.equal(parsed?.rules[0].historyMemo?.text, "推移メモ");
  // メモの無い新しい本体と統合してもメモは残る
  const newer = { version: 1 as const, rules: [{ ...rule, updatedAt: "2026-12-22T00:00:00.000Z" }] };
  const merged = mergePreferenceRulesStates(state, newer);
  assert.equal(merged.rules[0].historyMemo?.text, "推移メモ");
  // 壊れたメモは厳密読み取りで弾く（上書きしない側）
  const broken = JSON.stringify({ version: 1, rules: [{ ...rule, historyMemo: { text: 1 } }] });
  assert.equal(parsePreferenceRulesStateStrict(broken), null);
});

test("sanitize: メモだけの文脈も通し、長さを抑える", () => {
  const ctx = sanitizeRuleHistoryContext({ ruleTitle: "体重", memo: "あ".repeat(2000), items: [] });
  assert.ok(ctx?.memo);
  assert.ok(ctx!.memo!.length <= 600);
  assert.equal(sanitizeRuleHistoryContext({ ruleTitle: "体重", items: [] }), null);
});

test("物語系：別の物語ルールの本文と混在話題の事実回答は材料に入らない", () => {
  const storyRule: PreferenceRule = {
    ...rule, id: "r-story-a", kind: "scene", title: "ミオの物語",
    instruction: "ミオの物語の続きを書いてほしい", triggerTerms: ["ミオ"],
  };
  const mixed = conv("c-mixed", [
    ["ミオの物語の続きを書いて", "2026-12-20T12:00:00.000Z"],
    ["ミオは霧の灯台へ向かい、灯台守の老人と失くした鍵の話をしたのだった。", "2026-12-20T12:00:10.000Z"],
    ["ところで明日の天気は？", "2026-12-20T12:01:00.000Z"],
    ["明日は晴れで、最高気温は12度の見込みです。洗濯物もよく乾くでしょう。", "2026-12-20T12:01:10.000Z"],
    ["続きを書いて", "2026-12-20T12:02:00.000Z"],
    ["ミオは鍵を手に、港町の時計台へ急いだ。鐘の音が霧の中に響いていた。", "2026-12-20T12:02:10.000Z"],
  ]);
  const other = conv("c-other", [
    ["タロウの物語の続きを書いて", "2026-12-19T12:00:00.000Z"],
    ["タロウは山の小屋で、雪に閉ざされた一夜を過ごすことになったのだった。", "2026-12-19T12:00:10.000Z"],
  ]);
  const ctx = buildRuleHistoryContext(storyRule, {
    memories: [], conversations: [mixed, other], excludeConversationId: "c-today",
  });
  assert.ok(ctx!.items.every((i) => i.excerpt.includes("ミオ")));
  assert.ok(!ctx!.items.some((i) => i.excerpt.includes("天気") || i.excerpt.includes("タロウ")));
  const materials = collectRuleMemoMaterials(storyRule, { memories: [], conversations: [mixed, other] });
  assert.equal(materials.length, 2);
  assert.ok(materials.every((m) => m.excerpt.includes("ミオ")));
});

test("材料Memoryが無効化された経緯メモ・由来未記録のメモは配信しない", () => {
  const withMemo: PreferenceRule = {
    ...rule,
    historyMemo: {
      text: "ノート由来の経緯", updatedAt: "2026-12-20T00:00:00.000Z",
      sourceMemoryIds: ["m-note"], sourceConversationIds: [],
    },
  };
  // 材料が利用可能プールに残っている間は配信する
  const ok = buildRuleHistoryContext(withMemo, {
    memories: [mem("m-note", "体重74.5kgだった", "2026-11-20T00:00:00.000Z")],
    conversations: [], excludeConversationId: "c-today",
  });
  assert.equal(ok?.memo, "ノート由来の経緯");
  // ノート編集・削除・記憶するOFFで材料がプールから消えたら、メモも出さない
  const stale = buildRuleHistoryContext(withMemo, {
    memories: [], conversations: [], excludeConversationId: "c-today",
  });
  assert.equal(stale, null);
  // 由来未記録（旧形式）のメモも使わない
  const legacy: PreferenceRule = {
    ...rule,
    historyMemo: { text: "由来不明の経緯", updatedAt: "2026-12-20T00:00:00.000Z" },
  };
  assert.equal(buildRuleHistoryContext(legacy, {
    memories: [], conversations: [], excludeConversationId: "c-today",
  }), null);
});

test("由来IDが上限を超えたメモは切り捨てずメモごと無効化される", () => {
  const ids = Array.from({ length: 65 }, (_, i) => `m${i}`);
  const raw = JSON.stringify({
    version: 1,
    rules: [{ ...rule, historyMemo: { text: "経緯", updatedAt: "2026-12-20T00:00:00.000Z", sourceMemoryIds: ids } }],
  });
  const parsed = parsePreferenceRulesStateStrict(raw);
  assert.equal(parsed?.rules[0].historyMemo, undefined);
  const okRaw = JSON.stringify({
    version: 1,
    rules: [{ ...rule, historyMemo: { text: "経緯", updatedAt: "2026-12-20T00:00:00.000Z", sourceMemoryIds: ids.slice(0, 64) } }],
  });
  assert.equal(parsePreferenceRulesStateStrict(okRaw)?.rules[0].historyMemo?.sourceMemoryIds?.length, 64);
});

test("材料会話が削除された経緯メモは配信しない", () => {
  const withMemo: PreferenceRule = {
    ...rule,
    historyMemo: {
      text: "会話由来の経緯", updatedAt: "2026-12-20T00:00:00.000Z",
      sourceMemoryIds: [], sourceConversationIds: ["c-past"],
    },
  };
  const past = conv("c-past", [["74.1キロ", "2026-12-20T12:00:00.000Z"], ["了解", "2026-12-20T12:00:10.000Z"]]);
  const ok = buildRuleHistoryContext(withMemo, {
    memories: [], conversations: [past], excludeConversationId: "c-today",
  });
  assert.equal(ok?.memo, "会話由来の経緯");
  const stale = buildRuleHistoryContext(withMemo, {
    memories: [], conversations: [], excludeConversationId: "c-today",
  });
  assert.equal(stale, null);
});

test("物語本文は160字で切れず、あらすじ材料と配信に展開・結末まで入る", () => {
  const storyRule: PreferenceRule = {
    ...rule,
    id: "r-story",
    title: "星の物語",
    instruction: "毎回、星の物語の続きを書いてほしい",
    triggerTerms: ["星の物語"],
  };
  const body = "始まり。" + "星空の描写が続く。".repeat(60) + "結末で少女は星に名前を付けた。";
  const past = conv("c-story", [
    ["星の物語の続きを書いて", "2026-12-20T12:00:00.000Z"],
    [body, "2026-12-20T12:00:10.000Z"],
  ]);
  const materials = collectRuleMemoMaterials(storyRule, { memories: [], conversations: [past] });
  assert.equal(materials.length, 1);
  assert.ok(materials[0].excerpt.includes("結末で少女は星に名前を付けた"));
  const ctx = buildRuleHistoryContext(storyRule, {
    memories: [], conversations: [past], excludeConversationId: "c-today",
  });
  assert.ok((ctx?.items[0].excerpt.length ?? 0) > 160);
  const sanitized = sanitizeRuleHistoryContext(ctx);
  assert.ok((sanitized?.items[0].excerpt.length ?? 0) > 160);
});

test("AI生成の振り返りMemoryは経緯材料に入らない（本人の報告として事実化しない）", () => {
  const reflection = mem("m-refl", "体重が減らないのは意志が弱いからだと感じているようだ", "2026-12-21T00:00:00.000Z", "system-generated");
  const ctx = buildRuleHistoryContext(rule, {
    memories: [reflection],
    conversations: [],
    excludeConversationId: "c-now",
  });
  assert.equal(ctx, null);
  const materials = collectRuleMemoMaterials(rule, { memories: [reflection], conversations: [] });
  assert.equal(materials.length, 0);
});

test("振り返りMemoryを材料にした既存の経緯メモは配信されない", () => {
  const reflection = mem("m-refl", "体重が減らないのは意志が弱いからだと感じているようだ", "2026-12-21T00:00:00.000Z", "system-generated");
  const withMemo = {
    ...rule,
    historyMemo: {
      text: "意志が弱くて体重が減らないと感じている。",
      updatedAt: "2026-12-21T01:00:00.000Z",
      sourceMemoryIds: ["m-refl"],
      sourceConversationIds: [],
    },
  };
  const ctx = buildRuleHistoryContext(withMemo, {
    memories: [reflection],
    conversations: [],
    excludeConversationId: "c-now",
  });
  assert.equal(ctx, null);
  assert.equal(ruleHistoryUsableMemoryIds([reflection]).has("m-refl"), false);
});

test("目標ルール発動時は過去会話から提案材料が渡り、報告だけのルールには渡らない", () => {
  const weekly: PreferenceRule = {
    ...rule,
    id: "r-weekly-goal",
    title: "目標",
    instruction: "1週間の始まり、月曜日にその週の目標を立てて、途中報告を挟みつつ、それに対してレビューして。そして週末遂行できたか確認すること",
    triggerTerms: ["目標"],
  };
  const monthly: PreferenceRule = {
    ...rule,
    id: "r-monthly-goal",
    title: "目標・途中経過",
    instruction: "最初にその月の目標を立てて、日々途中経過を報告するからレビューして。そして月末に達成したかどうかを確認すること",
    triggerTerms: ["目標"],
  };
  const memories = [
    { ...mem("m-car", "アウトランダーが気になる。家族で使う車として乗りたい", "2026-12-26T00:00:00.000Z"), keywords: ["アウトランダー"], conversationId: "c-car" },
    { ...mem("m-coffee", "コーヒーが好きで、スターバックスで買って車内で飲むのが楽しみ", "2026-12-25T00:00:00.000Z"), keywords: ["コーヒー"], conversationId: "c-coffee" },
    { ...mem("m-work", "仕事のプレゼン調整が心配で、進め方に迷っている", "2026-12-24T00:00:00.000Z"), keywords: ["プレゼン"], conversationId: "c-work" },
    { ...mem("m-blocked", "秘密の趣味が大好き", "2026-12-27T00:00:00.000Z"), keywords: ["秘密の趣味"], conversationId: "c-blocked" },
  ] as MemoryObject[];
  for (const planningRule of [weekly, monthly]) {
    const ctx = buildRuleHistoryContext(planningRule, {
      memories,
      conversations: [],
      excludeConversationId: "c-today",
      excludeText: (t) => t.includes("秘密"),
    });
    assert.ok(ctx?.proposalItems?.length);
    const keywords = ctx.proposalItems.map((i) => i.keyword);
    assert.ok(keywords.includes("アウトランダー"));
    assert.ok(keywords.includes("コーヒー"));
    assert.ok(!keywords.includes("秘密の趣味"));
    const work = ctx.proposalItems.find((i) => i.keyword === "プレゼン");
    assert.ok(work?.stances.some((s) => s.includes("仕事") || s.includes("気になっている")));
    const section = buildRuleHistorySection(ctx);
    assert.match(section, /候補を2〜3個まで提案してよい/);
    assert.match(section, /勝手に目標として確定しない/);
    assert.match(section, /報告・途中経過・達成確認の段階では、提案を無理に挟まず/);
    const sanitized = sanitizeRuleHistoryContext(JSON.parse(JSON.stringify(ctx)));
    assert.deepEqual(sanitized?.proposalItems, ctx.proposalItems);
  }
  const weightCtx = buildRuleHistoryContext(rule, {
    memories,
    conversations: [],
    excludeConversationId: "c-today",
  });
  assert.equal(weightCtx?.proposalItems, undefined);
});

test("提案しないでというルールと物語ルールには提案材料を足さない", () => {
  const memories = [
    { ...mem("m-coffee", "コーヒーが好き", "2026-12-25T00:00:00.000Z"), keywords: ["コーヒー"], conversationId: "c-coffee" },
  ] as MemoryObject[];
  for (const instruction of [
    "候補は提案しないで、自分で決めた目標だけ確認して",
    "目標は自分で決めるので、候補を提案しないで。達成したかだけ確認して",
    "毎朝、物語の候補を提案して短いお話を作って",
  ]) {
    const ctx = buildRuleHistoryContext(
      { ...rule, title: "確認", instruction, triggerTerms: ["目標"] },
      { memories, conversations: [], excludeConversationId: "c-today" }
    );
    assert.equal(ctx?.proposalItems, undefined, instruction);
  }
});
