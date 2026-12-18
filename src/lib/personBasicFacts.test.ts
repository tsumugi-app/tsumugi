/**
 * 人物基本事実シート v1 の回帰テスト（架空のデータだけ）。
 * 形成（逐語検証の門）・畳み込み（訂正・更新・競合）・時点表示・配信文・シート本文・
 * Markdown往復・PersonView相乗り・意思遮断（プール濾過と最終検査）を確認する。
 * 実行：npm run test:person-basic-facts
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  computePersonBasicFacts,
  draftsToPersonFactClaims,
  mergePersonFactClaims,
  relatedPersonNames,
  renderPersonBasicFactsSheet,
  sanitizeStoredPersonFactClaims,
  validatePersonFactCandidates,
} from "./personBasicFacts";
import { computePersonViews, sanitizePersonViewContext } from "./person";
import { memoryObjectToMarkdown, parseMemoryObjectMarkdown } from "./markdown";
import { finalCheckPersonViews, memoryPoolDeliveryView, prepareDeliveryWillPlan } from "./willDelivery";
import type { ConversationTurn, MemoryObject, PersonFactClaim } from "./types";
import type { ProfileWillRecord } from "./profileWill";

const turn = (content: string, timestamp = "2026-12-18T03:00:00.000Z", role: "user" | "ai" = "user"): ConversationTurn =>
  ({ role, content, timestamp }) as ConversationTurn;

let seq = 0;
function claim(partial: Partial<PersonFactClaim>): PersonFactClaim {
  seq += 1;
  return {
    id: `pf-${seq}`,
    groupingKey: "次男",
    displayName: "次男",
    kind: "age",
    ageYears: 0,
    stated: "explicit",
    quote: "次男は0歳だよ",
    statedAt: "2026-12-18T03:00:00.000Z",
    sourceConversationId: "conv-1",
    recordedAt: "2026-12-18T04:00:00.000Z",
    origin: "ai-extracted",
    schemaVersion: 1,
    ...partial,
  };
}

function memory(partial: Partial<MemoryObject>): MemoryObject {
  seq += 1;
  return {
    id: `mem-${seq}`,
    date: "2026-12-18T00:00:00.000Z",
    types: ["person"],
    conversationId: "conv-1",
    content: "次男の話",
    summary: "次男の話",
    keywords: [],
    themeIds: [],
    personIds: [],
    emotionIds: [],
    goalIds: [],
    ideaIds: [],
    eventIds: [],
    links: [],
    createdAt: "2026-12-18T00:00:00.000Z",
    updatedAt: "2026-12-18T00:00:00.000Z",
    metadata: { id: `meta-${seq}`, schemaVersion: "1", source: "ai-capture", createdAt: "2026-12-18T00:00:00.000Z", updatedAt: "2026-12-18T00:00:00.000Z" },
    ...partial,
  } as MemoryObject;
}

// ---------------------------------------------------------------------------
// 形成：逐語検証の門
// ---------------------------------------------------------------------------

test("formation: an explicit age statement is accepted with its verbatim quote", () => {
  const turns = [turn("次男はまだ0歳で、夜泣きがすごいんだ")];
  const result = validatePersonFactCandidates(
    [{ displayName: "次男", relation: "child", kind: "age", ageYears: 0, quote: "次男はまだ0歳で" }],
    { turns }
  );
  assert.equal(result.drafts.length, 1);
  assert.equal(result.drafts[0].groupingKey, "次男");
  assert.equal(result.drafts[0].ageYears, 0);
  assert.equal(result.drafts[0].relation, "child");
  assert.equal(result.drafts[0].statedAt, "2026-12-18T03:00:00.000Z");
});

test("formation: baby months, birth year-month, grade and affiliation are accepted only with their cue in the quote", () => {
  const turns = [
    turn("次男は生後6か月になった"),
    turn("長男は2020年4月生まれで、小学1年だよ"),
    turn("長女はひまわり保育園に通っている"),
  ];
  const result = validatePersonFactCandidates(
    [
      { displayName: "次男", kind: "age", ageYears: 0, ageMonths: 6, quote: "次男は生後6か月になった" },
      { displayName: "長男", kind: "birth", birthYearMonth: "2020-04", quote: "長男は2020年4月生まれで" },
      { displayName: "長男", kind: "grade", grade: "小学1年", quote: "長男は2020年4月生まれで、小学1年だよ" },
      { displayName: "長女", kind: "affiliation", affiliation: "ひまわり保育園", quote: "長女はひまわり保育園に通っている" },
      // 値がquoteに無い候補は落ちる
      { displayName: "長男", kind: "age", ageYears: 6, quote: "長男は2020年4月生まれで、小学1年だよ" },
      { displayName: "長女", kind: "affiliation", affiliation: "さくら保育園", quote: "長女はひまわり保育園に通っている" },
    ],
    { turns, maxItems: 10 }
  );
  assert.equal(result.drafts.length, 4);
  assert.equal(result.dropped.value, 2);
  assert.equal(result.drafts[0].ageMonths, 6);
});

test("formation: AI-only quotes, hedges, past and future values are dropped (fail-closed)", () => {
  const turns = [
    turn("次男の話をしていた"),
    turn("次男は0歳くらいだと思う", "2026-12-18T03:00:00.000Z", "ai"),
    turn("長男が1歳のときは大変だった"),
    turn("次男は来月1歳になる"),
    turn("次男は0歳かも"),
  ];
  const result = validatePersonFactCandidates(
    [
      { displayName: "次男", kind: "age", ageYears: 0, quote: "次男は0歳くらいだと思う" },
      { displayName: "長男", kind: "age", ageYears: 1, quote: "長男が1歳のときは大変だった" },
      { displayName: "次男", kind: "age", ageYears: 1, quote: "次男は来月1歳になる" },
      { displayName: "次男", kind: "age", ageYears: 0, quote: "次男は0歳かも" },
      { displayName: "次男", kind: "age", ageYears: 0, quote: "次男は0歳だよ" },
    ],
    { turns, maxItems: 10 }
  );
  assert.equal(result.drafts.length, 0);
  assert.equal(result.dropped["not-user"], 1);
  assert.equal(result.dropped.value, 2);
  assert.equal(result.dropped.hedge, 1);
  assert.equal(result.dropped.quote, 1);
});

test("formation: an ungrounded relation or age-months part is stripped, the claim itself is kept", () => {
  const turns = [turn("さきさんは30歳だよ")];
  const result = validatePersonFactCandidates(
    [{ displayName: "さきさん", relation: "spouse", kind: "age", ageYears: 30, ageMonths: 3, quote: "さきさんは30歳だよ" }],
    { turns }
  );
  assert.equal(result.drafts.length, 1);
  assert.equal(result.drafts[0].relation, undefined);
  assert.equal(result.drafts[0].ageMonths, undefined);
  assert.equal(result.stripped, 2);
});

test("formation: a correction marker in the quote becomes correctionSignal (deterministic, not LLM-declared)", () => {
  const turns = [turn("次男は1歳じゃなくて、まだ0歳だよ")];
  const result = validatePersonFactCandidates(
    [{ displayName: "次男", kind: "age", ageYears: 0, quote: "次男は1歳じゃなくて、まだ0歳だよ" }],
    { turns }
  );
  assert.equal(result.drafts.length, 1);
  assert.equal(result.drafts[0].correctionSignal, true);
});

test("formation: a shorter number inside a longer numeric token does not ground a fact", () => {
  const turns = [turn("次男は10歳だよ。次男は2020年11月生まれだよ")];
  const result = validatePersonFactCandidates(
    [
      { displayName: "次男", kind: "age", ageYears: 0, quote: "次男は10歳だよ" },
      { displayName: "次男", kind: "birth", birthYearMonth: "2020-01", quote: "次男は2020年11月生まれだよ" },
      { displayName: "次男", kind: "age", ageYears: 10, quote: "次男は10歳だよ" },
      { displayName: "次男", kind: "birth", birthYearMonth: "2020-11", quote: "次男は2020年11月生まれだよ" },
    ],
    { turns, maxItems: 10 }
  );
  assert.equal(result.drafts.length, 2);
  assert.equal(result.drafts[0].ageYears, 10);
  assert.equal(result.drafts[1].birthYearMonth, "2020-11");
  assert.equal(result.dropped.value, 2);
});

test("formation: an explicitly negated old value is rejected and gets no correction authority", () => {
  const turns = [turn("次男は1歳じゃなくて0歳だよ")];
  const result = validatePersonFactCandidates(
    [
      { displayName: "次男", kind: "age", ageYears: 1, quote: "次男は1歳じゃなくて0歳だよ" },
      { displayName: "次男", kind: "age", ageYears: 0, quote: "次男は1歳じゃなくて0歳だよ" },
    ],
    { turns, maxItems: 10 }
  );
  assert.equal(result.drafts.length, 1);
  assert.equal(result.drafts[0].ageYears, 0);
  assert.equal(result.drafts[0].correctionSignal, true);
  assert.equal(result.dropped.value, 1);
});

// ---------------------------------------------------------------------------
// 畳み込み：更新・競合・時点表示
// ---------------------------------------------------------------------------

test("view: age is delivered with its as-of month, never converted to a current value", () => {
  const facts = computePersonBasicFacts([memory({ personFactClaims: [claim({})] })]);
  assert.equal(facts.length, 1);
  assert.equal(facts[0].line, "0歳（2026年12月時点）");
});

test("view: a plausible newer age replaces the older one; birth supersedes age", () => {
  const older = claim({ ageYears: 0, statedAt: "2026-06-01T03:00:00.000Z" });
  const newer = claim({ ageYears: 1, quote: "次男は1歳になった", statedAt: "2027-05-01T03:00:00.000Z" });
  const facts = computePersonBasicFacts([memory({ personFactClaims: [older, newer] })]);
  assert.equal(facts[0].line, "1歳（2027年5月時点）");

  const birth = claim({ kind: "birth", ageYears: undefined, birthYearMonth: "2026-05", quote: "次男は2026年5月生まれ", statedAt: "2026-06-01T03:00:00.000Z" });
  const withBirth = computePersonBasicFacts([memory({ personFactClaims: [older, birth] })]);
  assert.equal(withBirth[0].line, "2026年5月生まれ");
});

test("view: an age that decreases or jumps beyond elapsed time is contested and not delivered", () => {
  const first = claim({ ageYears: 5, quote: "次男は5歳だよ", statedAt: "2026-01-01T03:00:00.000Z" });
  const decreased = claim({ ageYears: 0, statedAt: "2026-06-01T03:00:00.000Z" });
  const facts = computePersonBasicFacts([memory({ personFactClaims: [first, decreased] })]);
  assert.equal(facts[0].line, "");
  assert.deepEqual(facts[0].contestedKinds, ["age"]);

  // 本人の明示的な訂正だけが競合を解消する
  const correction = claim({ ageYears: 0, quote: "次男は5歳じゃなくて0歳だよ", correctionSignal: true, statedAt: "2026-07-01T03:00:00.000Z" });
  const resolved = computePersonBasicFacts([memory({ personFactClaims: [first, decreased, correction] })]);
  assert.equal(resolved[0].line, "0歳（2026年7月時点）");
  assert.deepEqual(resolved[0].contestedKinds, []);
});

test("formation: a value from another person's clause is not bound to the named person", () => {
  const turns = [turn("次男は0歳で、長男は5歳だよ")];
  const result = validatePersonFactCandidates(
    [
      { displayName: "次男", kind: "age", ageYears: 5, quote: "次男は0歳で、長男は5歳だよ" },
      { displayName: "次男", kind: "age", ageYears: 0, quote: "次男は0歳で、長男は5歳だよ" },
      { displayName: "長男", kind: "age", ageYears: 5, quote: "次男は0歳で、長男は5歳だよ" },
    ],
    { turns, maxItems: 10 }
  );
  assert.equal(result.drafts.length, 2);
  assert.equal(result.drafts[0].ageYears, 0);
  assert.equal(result.drafts[1].displayName, "長男");
  assert.equal(result.dropped.value, 1);
});

test("view: adding a birth month to a year-only birth claim refines it instead of contesting", () => {
  const yearOnly = claim({ kind: "birth", ageYears: undefined, birthYearMonth: "2020", quote: "次男は2020年生まれ" });
  const refined = claim({ kind: "birth", ageYears: undefined, birthYearMonth: "2020-04", quote: "次男は2020年4月生まれ", statedAt: "2027-01-01T03:00:00.000Z" });
  const facts = computePersonBasicFacts([memory({ personFactClaims: [yearOnly, refined] })]);
  assert.equal(facts[0].line, "2020年4月生まれ");
  assert.deepEqual(facts[0].contestedKinds, []);
});

test("formation: affiliation requires a positive organisation cue; health facts never pass as affiliation", () => {
  const turns = [
    turn("父は糖尿病です"),
    turn("母は高血圧だよ"),
    turn("妻はABC商事に勤めている"),
    turn("妻の勤務先はXYZだよ"),
    turn("長男はひまわり小学校だよ"),
    turn("父は糖尿病で、母はABC商事に勤めている"),
  ];
  const result = validatePersonFactCandidates(
    [
      // 肯定的な所属の手がかりが無い機微情報は、denyリスト不在では通らない
      { displayName: "父", kind: "affiliation", affiliation: "糖尿病", quote: "父は糖尿病です" },
      { displayName: "母", kind: "affiliation", affiliation: "高血圧", quote: "母は高血圧だよ" },
      // 組織名らしい語尾＋勤務文脈
      { displayName: "妻", kind: "affiliation", affiliation: "ABC商事", quote: "妻はABC商事に勤めている" },
      // 語尾が無くても、出現に隣接する勤務先文脈があれば通る
      { displayName: "妻", kind: "affiliation", affiliation: "XYZ", quote: "妻の勤務先はXYZだよ" },
      // 学校名の語尾だけでも通る
      { displayName: "長男", kind: "affiliation", affiliation: "ひまわり小学校", quote: "長男はひまわり小学校だよ" },
      // 別の節の勤務文脈では機微情報を通さない
      { displayName: "父", kind: "affiliation", affiliation: "糖尿病", quote: "父は糖尿病で、母はABC商事に勤めている" },
    ],
    { turns, maxItems: 10 }
  );
  assert.equal(result.drafts.length, 3);
  assert.deepEqual(result.drafts.map((d) => d.affiliation), ["ABC商事", "XYZ", "ひまわり小学校"]);
  assert.equal(result.dropped.value, 3);
});

test("view: baby-months and a plain 0歳 are consistent restatements, not a contest", () => {
  const baby = claim({ ageYears: 0, ageMonths: 6, quote: "次男は生後6か月になった", statedAt: "2026-11-01T03:00:00.000Z" });
  const plain = claim({ ageYears: 0, quote: "次男は0歳だよ", statedAt: "2026-12-01T03:00:00.000Z" });
  const facts = computePersonBasicFacts([memory({ personFactClaims: [baby, plain] })]);
  assert.equal(facts[0].line, "0歳（2026年12月時点）");
  assert.deepEqual(facts[0].contestedKinds, []);

  // 逆順（0歳→生後6か月）は詳細化として月齢つきを採用する
  const refined = computePersonBasicFacts([memory({ personFactClaims: [
    claim({ ageYears: 0, statedAt: "2026-11-01T03:00:00.000Z" }),
    claim({ ageYears: 0, ageMonths: 6, quote: "次男は生後6か月になった", statedAt: "2026-12-01T03:00:00.000Z" }),
  ] })]);
  assert.equal(refined[0].line, "0歳6か月（2026年12月時点）");
  assert.deepEqual(refined[0].contestedKinds, []);

  // 精密な月齢と矛盾する年齢は引き続き競合（生後6か月の直後に1歳／1歳の後に生後6か月）
  const jump = computePersonBasicFacts([memory({ personFactClaims: [
    baby,
    claim({ ageYears: 1, quote: "次男は1歳だよ", statedAt: "2026-11-08T03:00:00.000Z" }),
  ] })]);
  assert.equal(jump[0].line, "");
  assert.deepEqual(jump[0].contestedKinds, ["age"]);

  const back = computePersonBasicFacts([memory({ personFactClaims: [
    claim({ ageYears: 1, quote: "次男は1歳だよ", statedAt: "2026-11-01T03:00:00.000Z" }),
    claim({ ageYears: 0, ageMonths: 6, quote: "次男は生後6か月だよ", statedAt: "2026-12-01T03:00:00.000Z" }),
  ] })]);
  assert.equal(back[0].line, "");
  assert.deepEqual(back[0].contestedKinds, ["age"]);
});

test("formation: birth year and month must belong to the same birth expression", () => {
  const turns = [turn("次男は2020年11月生まれで、1月から保育園です")];
  const result = validatePersonFactCandidates(
    [
      // 別節の「1月」を生まれ月に流用しない
      { displayName: "次男", kind: "birth", birthYearMonth: "2020-01", quote: "次男は2020年11月生まれで、1月から保育園です" },
      { displayName: "次男", kind: "birth", birthYearMonth: "2020-11", quote: "次男は2020年11月生まれで、1月から保育園です" },
    ],
    { turns, maxItems: 10 }
  );
  assert.equal(result.drafts.length, 1);
  assert.equal(result.drafts[0].birthYearMonth, "2020-11");
  assert.equal(result.dropped.value, 1);
});

test("view: a coarse restatement does not erase the precise baby-months constraint", () => {
  const facts = computePersonBasicFacts([memory({ personFactClaims: [
    claim({ ageYears: 0, ageMonths: 6, quote: "次男は生後6か月です", statedAt: "2026-12-01T03:00:00.000Z" }),
    claim({ ageYears: 0, quote: "次男は0歳です", statedAt: "2026-12-01T03:05:00.000Z" }),
    claim({ ageYears: 1, quote: "次男は1歳です", statedAt: "2026-12-01T03:10:00.000Z" }),
  ] })]);
  assert.equal(facts[0].line, "");
  assert.deepEqual(facts[0].contestedKinds, ["age"]);

  // 経過時間と整合する進行（生後6か月→0歳→半年後に1歳）は競合にしない
  const ok = computePersonBasicFacts([memory({ personFactClaims: [
    claim({ ageYears: 0, ageMonths: 6, quote: "次男は生後6か月です", statedAt: "2026-06-01T03:00:00.000Z" }),
    claim({ ageYears: 0, quote: "次男は0歳です", statedAt: "2026-07-01T03:00:00.000Z" }),
    claim({ ageYears: 1, quote: "次男は1歳です", statedAt: "2026-12-15T03:00:00.000Z" }),
  ] })]);
  assert.equal(ok[0].line, "1歳（2026年12月時点）");
  assert.deepEqual(ok[0].contestedKinds, []);
});

test("formation: future or past baby-month expressions do not ground a current age", () => {
  const turns = [
    turn("次男は来月生後6か月になる"),
    turn("次男は生後6か月のとき入院した"),
    turn("次男は生後6か月になった"),
  ];
  const result = validatePersonFactCandidates(
    [
      { displayName: "次男", kind: "age", ageYears: 0, ageMonths: 6, quote: "次男は来月生後6か月になる" },
      { displayName: "次男", kind: "age", ageYears: 0, ageMonths: 6, quote: "次男は生後6か月のとき入院した" },
      { displayName: "次男", kind: "age", ageYears: 0, ageMonths: 6, quote: "次男は生後6か月になった" },
    ],
    { turns, maxItems: 10 }
  );
  assert.equal(result.drafts.length, 1);
  assert.equal(result.drafts[0].ageMonths, 6);
  assert.equal(result.dropped.value, 2);
});

test("formation: the month component must belong to the affirmed age expression", () => {
  const turns = [
    turn("次男は2歳で、保育園に通い始めて3か月です"),
    turn("次男は2歳3か月です"),
    turn("次男は2歳半です"),
  ];
  const result = validatePersonFactCandidates(
    [
      // 無関係な期間を月齢として流用しない（月齢だけ外して年齢は採用）
      { displayName: "次男", kind: "age", ageYears: 2, ageMonths: 3, quote: "次男は2歳で、保育園に通い始めて3か月です" },
      { displayName: "次男", kind: "age", ageYears: 2, ageMonths: 3, quote: "次男は2歳3か月です" },
      { displayName: "次男", kind: "age", ageYears: 2, ageMonths: 6, quote: "次男は2歳半です" },
    ],
    { turns, maxItems: 10 }
  );
  assert.equal(result.drafts.length, 3);
  assert.equal(result.drafts[0].ageMonths, undefined);
  assert.equal(result.drafts[1].ageMonths, 3);
  assert.equal(result.drafts[2].ageMonths, 6);
  assert.equal(result.stripped, 1);
});

test("formation: temporal suffixes are checked after the complete compound age", () => {
  const turns = [
    turn("次男は2歳3か月のとき入院した"),
    turn("次男は2歳3か月になる"),
    turn("次男は2歳半のとき入院した"),
    turn("次男は2歳3か月になった"),
  ];
  const result = validatePersonFactCandidates(
    [
      { displayName: "次男", kind: "age", ageYears: 2, ageMonths: 3, quote: "次男は2歳3か月のとき入院した" },
      { displayName: "次男", kind: "age", ageYears: 2, ageMonths: 3, quote: "次男は2歳3か月になる" },
      { displayName: "次男", kind: "age", ageYears: 2, ageMonths: 6, quote: "次男は2歳半のとき入院した" },
      { displayName: "次男", kind: "age", ageYears: 2, ageMonths: 3, quote: "次男は2歳3か月になった" },
    ],
    { turns, maxItems: 10 }
  );
  assert.equal(result.drafts.length, 1);
  assert.equal(result.drafts[0].ageMonths, 3);
  assert.equal(result.dropped.value, 3);
});

test("formation: a truncated quote cannot hide negation, future, past or hedge qualifiers in the source", () => {
  const turns = [
    turn("次男は2歳になる"),
    turn("次男は2歳じゃない"),
    turn("次男は2歳かも"),
    turn("次男は2歳3か月のとき入院した"),
    turn("来月次男は2歳だ"),
    turn("次男は2歳だよ", "2026-12-19T03:00:00.000Z"),
  ];
  const candidate = { displayName: "次男", kind: "age", ageYears: 2, quote: "次男は2歳" };
  const result = validatePersonFactCandidates(
    [candidate, candidate, candidate, candidate, candidate, candidate],
    { turns, maxItems: 10 }
  );
  // 限定のない出現（最後のturn）を根拠に1件だけ通る。候補の重複は別々に数える
  assert.equal(result.drafts.length, 6);
  assert.equal(result.drafts[0].statedAt, turns[5].timestamp);

  const blockedOnly = validatePersonFactCandidates([candidate], { turns: turns.slice(0, 5), maxItems: 10 });
  assert.equal(blockedOnly.drafts.length, 0);
  assert.equal(blockedOnly.dropped.value, 1);
});

test("formation: correction authority is scoped to the person and fact being corrected", () => {
  const turns = [
    turn("次男は2021年4月生まれで、長男は5歳じゃなくて6歳だよ"),
    turn("次男は1歳じゃなくて、まだ0歳だよ"),
  ];
  const result = validatePersonFactCandidates(
    [
      // 別人の訂正では次男の生年月に訂正権威を与えない
      { displayName: "次男", kind: "birth", birthYearMonth: "2021-04", quote: "次男は2021年4月生まれで、長男は5歳じゃなくて6歳だよ" },
      { displayName: "長男", kind: "age", ageYears: 6, quote: "次男は2021年4月生まれで、長男は5歳じゃなくて6歳だよ" },
      // 節をまたぐ本人の訂正は認める
      { displayName: "次男", kind: "age", ageYears: 0, quote: "次男は1歳じゃなくて、まだ0歳だよ" },
    ],
    { turns, maxItems: 10 }
  );
  assert.equal(result.drafts.length, 3);
  assert.equal(result.drafts[0].correctionSignal, undefined);
  assert.equal(result.drafts[1].correctionSignal, true);
  assert.equal(result.drafts[2].correctionSignal, true);
});

test("formation: a planned or future birth is not stored as an established birth date", () => {
  const turns = [
    turn("次男は2026年5月に生まれる予定です", "2026-04-01T03:00:00.000Z"),
    turn("次男は2026年5月生まれです", "2026-04-01T03:00:00.000Z"),
    turn("次男は2026年3月生まれです", "2026-04-01T03:00:00.000Z"),
  ];
  const result = validatePersonFactCandidates(
    [
      { displayName: "次男", kind: "birth", birthYearMonth: "2026-05", quote: "次男は2026年5月に生まれる予定です" },
      { displayName: "次男", kind: "birth", birthYearMonth: "2026-05", quote: "次男は2026年5月生まれです" },
      { displayName: "次男", kind: "birth", birthYearMonth: "2026-03", quote: "次男は2026年3月生まれです" },
    ],
    { turns, maxItems: 10 }
  );
  assert.equal(result.drafts.length, 1);
  assert.equal(result.drafts[0].birthYearMonth, "2026-03");
  assert.equal(result.dropped.value, 2);
});

test("will: omitting relation does not bypass a household:child refusal", () => {
  // 形成時：relation省略でも呼び方から関係が付く
  const formed = validatePersonFactCandidates(
    [{ displayName: "次男", kind: "age", ageYears: 0, quote: "次男は0歳だよ" }],
    { turns: [turn("次男は0歳だよ")] }
  );
  assert.equal(formed.drafts[0].relation, "child");

  // 配送時：relationの無い保存済みclaimでも、呼び方から関係を解決して遮断する
  const mem = memory({ personFactClaims: [claim({ relation: undefined })] });
  const plan = prepareDeliveryWillPlan([willRecord({ slot: "household:child" })], [mem]);
  assert.equal(memoryPoolDeliveryView([mem], plan)[0].personFactClaims?.length ?? 0, 0);
  const checked = finalCheckPersonViews(computePersonViews([mem]), plan);
  assert.equal(checked?.[0].basicFacts, undefined);
});

test("formation: past-tense employment or enrolment is not a current affiliation", () => {
  const turns = [
    turn("父はA商事で働いていた"),
    turn("長女はひまわり保育園に通っていた"),
    turn("父はA商事で働いている"),
  ];
  const result = validatePersonFactCandidates(
    [
      { displayName: "父", kind: "affiliation", affiliation: "A商事", quote: "父はA商事で働いていた" },
      { displayName: "長女", kind: "affiliation", affiliation: "ひまわり保育園", quote: "長女はひまわり保育園に通っていた" },
      // 切り取りquoteでも過去形の限定を隠せない
      { displayName: "父", kind: "affiliation", affiliation: "A商事", quote: "父はA商事" },
      { displayName: "父", kind: "affiliation", affiliation: "A商事", quote: "父はA商事で働いている" },
    ],
    { turns, maxItems: 10 }
  );
  // 切り取りquoteは現在形の出現を根拠に通る。過去形だけの候補は落ちる
  assert.equal(result.drafts.length, 2);
  assert.equal(result.drafts[0].affiliation, "A商事");
  assert.equal(result.dropped.value, 2);

  const pastOnly = validatePersonFactCandidates(
    [{ displayName: "父", kind: "affiliation", affiliation: "A商事", quote: "父はA商事" }],
    { turns: turns.slice(0, 1), maxItems: 10 }
  );
  assert.equal(pastOnly.drafts.length, 0);
});

test("formation: planned affiliations are not current affiliations", () => {
  const turns = [
    turn("父はA商事に入社する予定です"),
    turn("長女はひまわり保育園に通う予定です"),
    turn("父は来月からA商事に勤める"),
  ];
  const result = validatePersonFactCandidates(
    [
      { displayName: "父", kind: "affiliation", affiliation: "A商事", quote: "父はA商事に入社する予定です" },
      { displayName: "長女", kind: "affiliation", affiliation: "ひまわり保育園", quote: "長女はひまわり保育園に通う予定です" },
      { displayName: "父", kind: "affiliation", affiliation: "A商事", quote: "父はA商事" },
    ],
    { turns, maxItems: 10 }
  );
  assert.equal(result.drafts.length, 0);
  assert.equal(result.dropped.value, 3);
});

test("view: two different birth year-months are contested until an explicit correction", () => {
  const a = claim({ kind: "birth", ageYears: undefined, birthYearMonth: "2026-05", quote: "次男は2026年5月生まれ" });
  const b = claim({ kind: "birth", ageYears: undefined, birthYearMonth: "2026-06", quote: "次男は2026年6月生まれ", statedAt: "2027-01-01T03:00:00.000Z" });
  const facts = computePersonBasicFacts([memory({ personFactClaims: [a, b] })]);
  assert.equal(facts[0].line, "");
  assert.deepEqual(facts[0].contestedKinds, ["birth"]);
});

test("view: grade and affiliation carry their as-of month; affiliation change is a normal update", () => {
  const grade = claim({ groupingKey: "長男", displayName: "長男", kind: "grade", ageYears: undefined, grade: "小学3年", quote: "長男は小学3年だよ" });
  const affOld = claim({ groupingKey: "長男", displayName: "長男", kind: "affiliation", ageYears: undefined, affiliation: "ひまわり小学校", quote: "長男はひまわり小学校だよ", statedAt: "2026-04-01T03:00:00.000Z" });
  const affNew = claim({ groupingKey: "長男", displayName: "長男", kind: "affiliation", ageYears: undefined, affiliation: "さくら小学校", quote: "長男はさくら小学校に転校した" });
  const facts = computePersonBasicFacts([memory({ personFactClaims: [grade, affOld, affNew] })]);
  assert.equal(facts[0].line, "小学3年（2026年12月時点）、所属：さくら小学校（2026年12月時点）");
});

// ---------------------------------------------------------------------------
// 保存形式：sanitize / merge / Markdown往復
// ---------------------------------------------------------------------------

test("storage: broken stored claims are dropped one by one; merge is append-only with dedupe", () => {
  const good = claim({});
  const stored = sanitizeStoredPersonFactClaims([good, { ...good, id: "x", ageYears: 999 }, null, { ...good, id: "y", kind: "personality" }]);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].id, good.id);

  const merged = mergePersonFactClaims([good], [good, claim({ ageYears: 1, quote: "次男は1歳になった" })]);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].id, good.id);
});

test("storage: personFactClaims round-trip through Memory Markdown; absent claims write no key", () => {
  const withFacts = memory({ personFactClaims: [claim({ relation: "child" })] });
  const md = memoryObjectToMarkdown(withFacts);
  assert.ok(md.includes("personFacts:"));
  const parsed = parseMemoryObjectMarkdown(md);
  assert.equal(parsed?.personFactClaims?.length, 1);
  assert.equal(parsed?.personFactClaims?.[0].ageYears, 0);
  assert.equal(parsed?.personFactClaims?.[0].relation, "child");

  const without = memoryObjectToMarkdown(memory({}));
  assert.ok(!without.includes("personFacts:"));
  assert.equal(parseMemoryObjectMarkdown(without)?.personFactClaims, undefined);
});

// ---------------------------------------------------------------------------
// 配信：PersonView相乗りとsanitizer
// ---------------------------------------------------------------------------

test("delivery: PersonView carries the basic-facts line; a fact-only person gets a view", () => {
  const mention = {
    id: "pm-1", groupingKey: "次男", displayName: "次男", relation: "child" as const, assertion: "mention" as const,
    stated: "explicit" as const, quote: "次男は0歳だよ", statedAt: "2026-12-18T03:00:00.000Z",
    sourceConversationId: "conv-1", recordedAt: "2026-12-18T04:00:00.000Z", origin: "ai-extracted" as const, schemaVersion: 1 as const,
  };
  const views = computePersonViews([memory({ personMentions: [mention], personFactClaims: [claim({ relation: "child" })] })]);
  assert.equal(views.length, 1);
  assert.deepEqual(views[0].basicFacts, ["0歳（2026年12月時点）"]);

  const factOnly = computePersonViews([memory({ personFactClaims: [claim({ relation: "child" })] })]);
  assert.equal(factOnly.length, 1);
  assert.equal(factOnly[0].relation, "child");
  assert.deepEqual(factOnly[0].basicFacts, ["0歳（2026年12月時点）"]);

  const sanitized = sanitizePersonViewContext([
    { groupingKey: "次男", displayName: "次男", relation: "child", relationContested: false, memoryIds: [], basicFacts: ["0歳（2026年12月時点）", "x".repeat(300), "三行目"] },
  ]);
  assert.equal(sanitized[0].basicFacts?.length, 2);
  assert.ok((sanitized[0].basicFacts?.[1].length ?? 0) <= 100);
});

// ---------------------------------------------------------------------------
// 意思遮断：person-background／前提範囲
// ---------------------------------------------------------------------------

const willRecord = (partial: Partial<ProfileWillRecord>): ProfileWillRecord =>
  ({ id: "will-1", kind: "refuse-profile", anchorTerms: [], createdAt: "", updatedAt: "", status: "active", ...partial }) as ProfileWillRecord;

test("will: a household:child refusal strips the child's basic facts from the pool and the final check", () => {
  const mem = memory({ personFactClaims: [claim({ relation: "child" })] });
  const plan = prepareDeliveryWillPlan([willRecord({ slot: "household:child" })], [mem]);
  const pool = memoryPoolDeliveryView([mem], plan);
  assert.equal(pool[0].personFactClaims?.length ?? 0, 0);

  const views = computePersonViews([mem]);
  const checked = finalCheckPersonViews(views, plan);
  assert.equal(checked?.[0].basicFacts, undefined);
  assert.equal(checked?.[0].relation, undefined);
});

test("will: a person-background refusal removes the person's view (and facts) entirely", () => {
  const mem = memory({ personFactClaims: [claim({ relation: "child" })] });
  const plan = prepareDeliveryWillPlan(
    [willRecord({ kind: "refuse-delivery", targetPerson: { personKey: "次男", confirmedNames: ["次男"], scope: "person-background" } })],
    [mem]
  );
  const pool = memoryPoolDeliveryView([mem], plan);
  assert.equal(pool[0].personFactClaims?.length ?? 0, 0);
  const checked = finalCheckPersonViews(computePersonViews([mem]), plan);
  assert.equal(checked?.length, 0);
});

test("will: no active will leaves basic facts untouched", () => {
  const mem = memory({ personFactClaims: [claim({ relation: "child" })] });
  const plan = prepareDeliveryWillPlan([], [mem]);
  assert.equal(memoryPoolDeliveryView([mem], plan)[0].personFactClaims?.length, 1);
  assert.deepEqual(finalCheckPersonViews(computePersonViews([mem]), plan)?.[0].basicFacts, ["0歳（2026年12月時点）"]);
});

// ---------------------------------------------------------------------------
// シート本文（読めるMarkdown＋機械可読JSON＋[[リンク]]）
// ---------------------------------------------------------------------------

test("sheet: readable facts, verbatim history, related [[links]] and a machine-readable JSON layer", () => {
  const factClaim = claim({ relation: "child" });
  const mem = memory({
    personFactClaims: [factClaim],
    personMentions: [{
      id: "pm-2", groupingKey: "長男", displayName: "長男", assertion: "mention", stated: "explicit",
      quote: "長男と次男", statedAt: "2026-12-18T03:00:00.000Z", sourceConversationId: "conv-1",
      recordedAt: "2026-12-18T04:00:00.000Z", origin: "ai-extracted", schemaVersion: 1,
    }],
  });
  const facts = computePersonBasicFacts([mem])[0];
  const sheet = renderPersonBasicFactsSheet({
    displayName: "次男",
    facts: facts.facts,
    contestedKinds: facts.contestedKinds,
    history: [factClaim],
    relatedNames: relatedPersonNames([mem], "次男"),
  });
  assert.ok(sheet.includes("# 次男"));
  assert.ok(sheet.includes("- 0歳（2026年12月時点）"));
  assert.ok(sheet.includes("「次男は0歳だよ」"));
  assert.ok(sheet.includes("- [[長男]]"));
  assert.ok(sheet.includes("<!-- tsumugi-person-basic-facts"));
  const json = sheet.split("<!-- tsumugi-person-basic-facts")[1].split("-->")[0].trim();
  const parsed = JSON.parse(json) as { kind: string; ageYears: number }[];
  assert.equal(parsed[0].kind, "age");
  assert.equal(parsed[0].ageYears, 0);
});

test("drafts become claims with deterministic ids and timestamps", () => {
  const turns = [turn("次男はまだ0歳で、夜泣きがすごいんだ")];
  const { drafts } = validatePersonFactCandidates(
    [{ displayName: "次男", kind: "age", ageYears: 0, quote: "次男はまだ0歳で" }],
    { turns }
  );
  let n = 0;
  const claims = draftsToPersonFactClaims(drafts, { conversationId: "conv-9", recordedAt: "2026-12-18T05:00:00.000Z", newId: () => `id-${++n}` });
  assert.equal(claims[0].id, "id-1");
  assert.equal(claims[0].sourceConversationId, "conv-9");
  assert.equal(claims[0].stated, "explicit");
});
