/**
 * 日付形成と人物帰属の限定的検証強化（2026-12-25）の回帰テスト（架空のデータだけ）。
 * - 相対日付：quote内のsource対応語必須、競合・否定・引用は確定させない
 * - 絶対日付：月日まで照合、複数・否定・引用は確定させない
 * - 人物関係：同じ節の帰属だけ採用、決められなければrelationだけ外す
 * - 構造化候補：quote根拠をevidence発言＋前後1件の範囲に限定できる
 * - 新規語診断：保存拒否ではなく診断として根拠に無い語を拾う
 * 検証失敗時もMemory本文・evidence発言・人物言及が残ることをあわせて確認する。
 * 実行：npm run test:formation-verify
 */
import test from "node:test";
import assert from "node:assert/strict";
import { finalizeEventTimeForMemory } from "./captureEventTime";
import { validatePersonMentionCandidates } from "./person";
import { validateTopicEventQuotes } from "./topicEvent";
import { validatePersonFactCandidates } from "./personBasicFacts";
import { validateProfileCandidates } from "./profile";
import { diagnoseUngroundedTerms } from "./captureGroundingDiagnostic";
import type { ConversationTurn } from "./types";

// JST 2026-12-25 12:00
const TS = "2026-12-25T03:00:00.000Z";
const turn = (content: string, timestamp = TS, role: "user" | "ai" = "user"): ConversationTurn =>
  ({ role, content, timestamp }) as ConversationTurn;

function memoryWith(source: string, quote: string, content: string) {
  return {
    summary: "家族行事の話",
    content,
    evidenceQuotes: [content],
    eventTimeSource: source,
    eventTimeQuote: quote,
    eventTime: "2099-01-01",
    eventTimePrecision: "day",
  };
}

test("相対日付：quoteに対応語が無ければ確定させず、本文と根拠は残る", () => {
  const content = "今日の家族行事が楽しみ";
  const out = finalizeEventTimeForMemory(memoryWith("tomorrow", "今日の家族行事", content), [turn(content)]);
  assert.equal(out.eventTime, undefined);
  assert.equal(out.eventTimePrecision, undefined);
  assert.equal(out.summary, "家族行事の話");
  assert.equal(out.content, content);
  assert.deepEqual(out.evidenceQuotes, [content]);
});

test("相対日付：対応語があれば発言日基準で確定する", () => {
  const cases: [string, string, string, string][] = [
    ["today", "今日の家族行事", "今日の家族行事が楽しみ", "2026-12-25"],
    ["tomorrow", "明日の予定", "明日の予定を決めた", "2026-12-26"],
    ["yesterday", "昨日の話", "昨日の話を思い出した", "2026-12-24"],
    ["day-before-yesterday", "一昨日の話", "一昨日の話を思い出した", "2026-12-23"],
    ["day-after-tomorrow", "明後日の予定", "明後日の予定を決めた", "2026-12-27"],
  ];
  for (const [source, quote, content, expected] of cases) {
    const out = finalizeEventTimeForMemory(memoryWith(source, quote, content), [turn(content)]);
    assert.equal(out.eventTime, expected, source);
    assert.equal(out.eventTimePrecision, "day", source);
  }
  const month = finalizeEventTimeForMemory(
    memoryWith("next-month", "来月の写真展", "来月の写真展が楽しみ"), [turn("来月の写真展が楽しみ")]);
  assert.equal(month.eventTime, "2027-01");
  assert.equal(month.eventTimePrecision, "month");
});

test("相対日付：競合する日付語の混在・否定・引用・人名の一部は確定させない", () => {
  const cases: [string, string, string][] = [
    // 競合（肯定の競合語の混在。否定された競合語は訂正として確定する側のテスト参照）
    ["today", "昨日と今日", "昨日と今日の分をまとめた"],
    ["tomorrow", "明日と明後日", "明日と明後日のどちらか"],
    // 否定
    ["tomorrow", "明日じゃない", "明日じゃない日にする"],
    ["today", "今日ではない", "今日ではない日にする"],
    // 引用の中の「明日」は他者の発言日基準とは限らない
    ["tomorrow", "明日行く", "タクさんが「明日行く」と言っていた"],
    // 人名の一部
    ["tomorrow", "明日香さんと会う", "明日香さんと会う約束をした"],
    // 再来月は来月ではない
    ["next-month", "再来月の予定", "再来月の予定を考えた"],
  ];
  for (const [source, quote, content] of cases) {
    const out = finalizeEventTimeForMemory(memoryWith(source, quote, content), [turn(content)]);
    assert.equal(out.eventTime, undefined, `${source} / ${content}`);
    assert.equal(out.content, content);
  }
});

test("絶対日付：月日まで照合し、一致しない・否定・引用は確定させず、複数日時は一致する値を確定する", () => {
  const base = { summary: "約束", content: "約束した", evidenceQuotes: ["約束した"], eventTimeSource: "none" };
  const run = (eventTime: string, precision: string, content: string) =>
    finalizeEventTimeForMemory({ ...base, eventTime, eventTimePrecision: precision }, [turn(content)]);

  assert.equal(run("2026-12-30", "day", "2026年12月30日に会う").eventTime, "2026-12-30");
  assert.equal(run("2026-12", "month", "2026年12月に会う").eventTime, "2026-12");
  assert.equal(run("2026", "year", "2026年に会った").eventTime, "2026");
  // 年だけ実在して月日が発言に無い（LLMが補った月日）
  assert.equal(run("2026-12-30", "day", "2026年に会う約束をした").eventTime, undefined);
  // 月日が発言と一致しない
  assert.equal(run("2026-12-31", "day", "2026年12月30日に会う").eventTime, undefined);
  // 複数の異なる絶対日付でも、値がその1つと正確に一致すれば確定する
  // （quoteによる絞り込み手段が無く、一意性要求は正常な複数日時を全て落とすため）
  assert.equal(run("2026-12-30", "day", "2026年12月30日に会って、2027年1月5日に旅行する").eventTime, "2026-12-30");
  assert.equal(run("2027-01-05", "day", "2026年12月30日に会って、2027年1月5日に旅行する").eventTime, "2027-01-05");
  // 訂正：否定された日付は数えず、肯定された日付だけが残る
  assert.equal(run("2027-01-05", "day", "2026年12月30日じゃなくて2027年1月5日に会う").eventTime, "2027-01-05");
  assert.equal(run("2026-12-30", "day", "2026年12月30日じゃなくて2027年1月5日に会う").eventTime, undefined);
  // 否定・引用
  assert.equal(run("2026-12-30", "day", "2026年12月30日じゃない日に会う").eventTime, undefined);
  assert.equal(run("2026-12-30", "day", "「2026年12月30日に会う」と言っていた").eventTime, undefined);
  // 年なし月日は従来どおり発言日から補い、否定は確定させない
  assert.equal(run("2026-12-30", "day", "12月30日に会う").eventTime, "2026-12-30");
  assert.equal(run("2026-12-30", "day", "12月30日じゃない日に会う").eventTime, undefined);
});

function mention(content: string, candidate: Record<string, unknown>) {
  return validatePersonMentionCandidates([candidate], { turns: [turn(content)] });
}

test("人物関係：別人物の節の関係語を帰属させず、言及とquoteは残る", () => {
  const content = "ユイさんは同僚でタクさんは先輩だ";
  const yuiColleague = mention(content, { displayName: "ユイさん", relation: "colleague", quote: content });
  assert.equal(yuiColleague.drafts[0]?.relation, "colleague");

  const yuiOther = mention(content, { displayName: "ユイさん", relation: "other", quote: content });
  assert.equal(yuiOther.drafts.length, 1);
  assert.equal(yuiOther.drafts[0]?.relation, undefined);
  assert.equal(yuiOther.drafts[0]?.quote, content);
  assert.equal(yuiOther.relationStripped, 1);

  const takuOther = mention(content, { displayName: "タクさん", relation: "other", quote: content });
  assert.equal(takuOther.drafts[0]?.relation, "other");
  const takuColleague = mention(content, { displayName: "タクさん", relation: "colleague", quote: content });
  assert.equal(takuColleague.drafts[0]?.relation, undefined);
});

test("人物関係：関係語が名前の直前にある形・連なった主語・呼び方自体が関係の形", () => {
  const content = "同僚のユイさんと先輩のタクさんと話した";
  assert.equal(mention(content, { displayName: "ユイさん", relation: "colleague", quote: content }).drafts[0]?.relation, "colleague");
  assert.equal(mention(content, { displayName: "ユイさん", relation: "other", quote: content }).drafts[0]?.relation, undefined);
  assert.equal(mention(content, { displayName: "タクさん", relation: "other", quote: content }).drafts[0]?.relation, "other");

  const chain = "ユイさんとタクさんは同僚だ";
  assert.equal(mention(chain, { displayName: "ユイさん", relation: "colleague", quote: chain }).drafts[0]?.relation, "colleague");

  const spouse = "妻と話した";
  assert.equal(mention(spouse, { displayName: "妻", relation: "spouse", quote: spouse }).drafts[0]?.relation, "spouse");
  const sister = "妻の妹と話した";
  assert.equal(mention(sister, { displayName: "妻", relation: "sibling", quote: sister }).drafts[0]?.relation, undefined);
});

test("人物関係：否定・引用の中の関係語は採用せず、言及は残る", () => {
  const negated = "ユイさんは同僚じゃない";
  const out = mention(negated, { displayName: "ユイさん", relation: "colleague", quote: negated });
  assert.equal(out.drafts.length, 1);
  assert.equal(out.drafts[0]?.relation, undefined);

  const quoted = "ユイさんが「タクさんは同僚だ」と言っていた";
  const q = mention(quoted, { displayName: "タクさん", relation: "colleague", quote: quoted });
  assert.equal(q.drafts.length, 1);
  assert.equal(q.drafts[0]?.relation, undefined);
});

test("人物関係Correction：対象人物の節で否定・置換が確認できる場合だけ成立する", () => {
  const ok = "ユイさんは同僚じゃなくて友達だ";
  const out = mention(ok, {
    displayName: "ユイさん", relation: "friend", quote: ok,
    correction: { invalidatesRelation: "colleague", replacementRelation: "friend" },
  });
  assert.equal(out.drafts[0]?.assertion, "correction");
  assert.equal(out.drafts[0]?.relation, "friend");

  // 置換後の関係語が別人物の節にある場合は成立せず、通常のmentionに格下げされる
  const multi = "ユイさんは同僚じゃなくて、タクさんは友達だ";
  const m = mention(multi, {
    displayName: "ユイさん", relation: "friend", quote: multi,
    correction: { invalidatesRelation: "colleague", replacementRelation: "friend" },
  });
  assert.equal(m.drafts.length, 1);
  assert.equal(m.drafts[0]?.assertion, "mention");
  assert.equal(m.drafts[0]?.relation, undefined);
  assert.equal(m.drafts[0]?.quote, multi);

  // 否定自体が別人物の節にある場合も成立しない
  const other = "タクさんは同僚じゃなくて友達だ。ユイさんは先輩だ";
  const o = mention(other, {
    displayName: "ユイさん", quote: other,
    correction: { invalidatesRelation: "colleague", replacementRelation: "friend" },
  });
  assert.equal(o.drafts[0]?.assertion, "mention");
  assert.equal(o.drafts[0]?.correction, undefined);
});

test("構造化候補：quote根拠をevidence範囲に限定でき、範囲外は落とす", () => {
  const turns = [
    turn("ユイさんは同僚だ"),
    turn("今日は疲れた"),
    turn("タクさんは先輩だ"),
  ];
  const candidate = [{ displayName: "タクさん", relation: "other", quote: "タクさんは先輩だ" }];
  // 範囲指定なし：従来どおり会話全体から根拠が取れる
  assert.equal(validatePersonMentionCandidates(candidate, { turns }).drafts.length, 1);
  // evidence範囲（1件目＋前後）が3件目を含まなければ根拠にならない
  const scoped = validatePersonMentionCandidates(candidate, { turns, evidenceUserTurns: [turns[0], turns[1]] });
  assert.equal(scoped.drafts.length, 0);
  // 範囲に含まれれば採用される
  const inScope = validatePersonMentionCandidates(candidate, { turns, evidenceUserTurns: [turns[1], turns[2]] });
  assert.equal(inScope.drafts[0]?.relation, "other");

  const topic = validateTopicEventQuotes(["タクさんは先輩だ"], { turns, evidenceUserTurns: [turns[0], turns[1]] });
  assert.equal(topic.drafts.length, 0);
});

test("新規語診断：根拠に無い人物名・関係語・日付を拾い、根拠にある語は拾わない", () => {
  const memory = {
    summary: "先輩タクさんと2026年12月26日に写真展へ行く約束",
    content: "ユイさんと写真展の話をした。タクさんも参加する。",
  };
  const found = diagnoseUngroundedTerms(memory, ["ユイさんと写真展の話をした"]);
  const terms = found.map((f) => `${f.kind}:${f.term}`);
  assert.ok(terms.includes("person-name:タクさん"));
  assert.ok(terms.includes("relation:先輩"));
  assert.ok(terms.includes("date:2026年12月26日"));
  assert.ok(!terms.some((t) => t.includes("ユイさん")));
  // 診断はMemoryを変更しない（保存拒否ではない）
  assert.equal(memory.summary, "先輩タクさんと2026年12月26日に写真展へ行く約束");
});

test("相対日付：動詞・コピュラ直結の正常形は確定し、人名の一部は確定させない", () => {
  const ok: [string, string, string][] = [
    ["tomorrow", "明日行く", "明日行くことにした"],
    ["tomorrow", "明日だよ", "明日だよ"],
    ["today", "今日疲れた", "今日疲れた"],
    ["yesterday", "昨日会った", "昨日会った"],
    ["next-month", "来月引っ越す", "来月引っ越す"],
    ["tomorrow", "明日タクさんに会う", "明日タクさんに会う"],
    ["tomorrow", "明日田中さんに会う", "明日田中さんに会う"],
    // 短い回答（質問への回答が日付語だけ／日付語＋コピュラ）
    ["tomorrow", "明日", "うん、明日"],
    ["tomorrow", "明日です", "明日です"],
    // 複数日時：quoteを絞れば確定できる
    ["tomorrow", "明日行く", "今日は準備して、明日行く"],
    // 訂正：否定された競合語は競合に数えない
    ["tomorrow", "今日じゃない、明日行く", "今日じゃない、明日行く"],
    ["today", "明日じゃなくて今日行く", "明日じゃなくて今日行く"],
  ];
  for (const [source, quote, content] of ok) {
    const out = finalizeEventTimeForMemory(memoryWith(source, quote, content), [turn(content)]);
    assert.notEqual(out.eventTime, undefined, `${source} / ${content}`);
    assert.equal(out.content, content);
  }
  const ng: [string, string, string][] = [
    ["tomorrow", "明日香さんと会う", "明日香さんと会う約束をした"],
    ["tomorrow", "明日香と会う", "明日香と会う約束をした"],
    ["today", "今日子さんと話した", "今日子さんと話した"],
    ["tomorrow", "あすかさんと会う", "あすかさんと会う約束をした"],
    // 肯定の競合語が混在するquoteは決められない
    ["tomorrow", "今日は準備して明日行く", "今日は準備して明日行く"],
  ];
  for (const [source, quote, content] of ng) {
    const out = finalizeEventTimeForMemory(memoryWith(source, quote, content), [turn(content)]);
    assert.equal(out.eventTime, undefined, `${source} / ${content}`);
    assert.equal(out.content, content);
  }
});

test("人物関係：複数人物の連なり・主語省略・元関係の扱い", () => {
  const both = "ユイさんもタクさんも同僚だ";
  assert.equal(mention(both, { displayName: "ユイさん", relation: "colleague", quote: both }).drafts[0]?.relation, "colleague");
  assert.equal(mention(both, { displayName: "タクさん", relation: "colleague", quote: both }).drafts[0]?.relation, "colleague");
  // 主語省略的でも対象人物が同じ文で関係語より前にいれば採用する
  const omitted = "ユイさん、同僚なんだ";
  assert.equal(mention(omitted, { displayName: "ユイさん", relation: "colleague", quote: omitted }).drafts[0]?.relation, "colleague");
  // 文をまたぐ主語省略は決められないためrelationだけ外し、言及は残る
  const cross = "ユイさんと話した。同僚なんだ";
  const crossOut = mention(cross, { displayName: "ユイさん", relation: "colleague", quote: cross });
  assert.equal(crossOut.drafts.length, 1);
  assert.equal(crossOut.drafts[0]?.relation, undefined);
  // 「元同僚」は現在の関係として採用しない
  const former = "ユイさんは元同僚だ";
  assert.equal(mention(former, { displayName: "ユイさん", relation: "colleague", quote: former }).drafts[0]?.relation, undefined);
});

test("evidence範囲：取得不能（空配列）は検証不合格と区別し、構造化候補だけを落とす", () => {
  const turns = [turn("ユイさんは同僚だ")];
  const candidate = [{ displayName: "ユイさん", relation: "colleague", quote: "ユイさんは同僚だ" }];
  // 未指定：従来どおり会話全体を見る
  assert.equal(validatePersonMentionCandidates(candidate, { turns }).drafts.length, 1);
  // 空配列＝範囲取得不能：根拠を確認できないため確定事実として採用しない
  const unavailable = validatePersonMentionCandidates(candidate, { turns, evidenceUserTurns: [] });
  assert.equal(unavailable.drafts.length, 0);
  assert.equal(unavailable.dropped["evidence-scope"], 1);
  assert.equal(unavailable.dropped.quote, undefined);
  // 範囲はあるがquoteが範囲外：検証不合格（quote）として区別される
  const outOfScope = validatePersonMentionCandidates(candidate, { turns, evidenceUserTurns: [turn("今日は疲れた")] });
  assert.equal(outOfScope.drafts.length, 0);
  assert.equal(outOfScope.dropped.quote, 1);
  assert.equal(outOfScope.dropped["evidence-scope"], undefined);

  const topic = validateTopicEventQuotes(["ユイさんは同僚だ"], { turns, evidenceUserTurns: [] });
  assert.equal(topic.drafts.length, 0);
  assert.equal(topic.dropped["evidence-scope"], 1);

  const profile = validateProfileCandidates(
    [{ category: "household", relation: "partner", statement: "妻がいる", quote: "妻が心配するから", tense: "current", change: "none", stated: "explicit" }],
    { turns: [turn("妻が心配するから、夕飯は家で食べる")], evidenceUserTurns: [], fallbackStatedAt: TS }
  );
  assert.equal(profile.drafts.length, 0);
  assert.equal(profile.dropped["evidence-scope"], 1);

  const fact = validatePersonFactCandidates(
    [{ displayName: "次男", relation: "child", kind: "age", ageYears: 0, quote: "次男は0歳だよ" }],
    { turns: [turn("次男は0歳だよ")], evidenceUserTurns: [] }
  );
  assert.equal(fact.drafts.length, 0);
  assert.equal(fact.dropped["evidence-scope"], 1);
});

test("人物基本事実：relationも共通の節判定で帰属させ、事実自体は残す", () => {
  const content = "ユイさんは30歳で、タクさんは同僚だ";
  const out = validatePersonFactCandidates(
    [{ displayName: "ユイさん", relation: "colleague", kind: "age", ageYears: 30, quote: content }],
    { turns: [turn(content)] }
  );
  assert.equal(out.drafts.length, 1);
  assert.equal(out.drafts[0]?.ageYears, 30);
  assert.equal(out.drafts[0]?.relation, undefined);
  const own = "同僚のユイさんは30歳だ";
  const ownOut = validatePersonFactCandidates(
    [{ displayName: "ユイさん", relation: "colleague", kind: "age", ageYears: 30, quote: own }],
    { turns: [turn(own)] }
  );
  assert.equal(ownOut.drafts[0]?.relation, "colleague");
});

test("Codex指摘の回帰：きょうだい・昨日ユイさん・3人の並列主語", () => {
  // 「きょうだい」内の「きょう」を競合するtodayとして数えない
  const siblings = finalizeEventTimeForMemory(
    memoryWith("tomorrow", "明日、きょうだいと会う", "明日、きょうだいと会う"), [turn("明日、きょうだいと会う")]);
  assert.equal(siblings.eventTime, "2026-12-26");
  // 「きょうだい」自体は今日の根拠にならない
  const notToday = finalizeEventTimeForMemory(
    memoryWith("today", "きょうだいと会う", "きょうだいと会う"), [turn("きょうだいと会う")]);
  assert.equal(notToday.eventTime, undefined);
  // 直前の語を取り込んだ敬称主語を別人物として重複登録しない
  const became = "昨日ユイさんが私の同僚になった";
  assert.equal(mention(became, { displayName: "ユイさん", relation: "colleague", quote: became }).drafts[0]?.relation, "colleague");
  // 3人の並列主語でも先頭の対象人物に帰属する
  const trio = "ユイさんとタクさんとケンさんは同僚だ";
  assert.equal(mention(trio, { displayName: "ユイさん", relation: "colleague", quote: trio }).drafts[0]?.relation, "colleague");
  assert.equal(mention(trio, { displayName: "タクさん", relation: "colleague", quote: trio }).drafts[0]?.relation, "colleague");
  assert.equal(mention(trio, { displayName: "ケンさん", relation: "colleague", quote: trio }).drafts[0]?.relation, "colleague");
});

test("Codex指摘の回帰：関係語全体（子ども・娘さん）で接続を判定する", () => {
  const child = "うちの子どものユイは5歳です";
  assert.equal(mention(child, { displayName: "ユイ", relation: "child", quote: child }).drafts[0]?.relation, "child");
  const child2 = "子供のユイは5歳です";
  assert.equal(mention(child2, { displayName: "ユイ", relation: "child", quote: child2 }).drafts[0]?.relation, "child");
  const daughter = "娘さんのユイは5歳です";
  assert.equal(mention(daughter, { displayName: "ユイ", relation: "child", quote: daughter }).drafts[0]?.relation, "child");
  const negated = "ユイはうちの子どもじゃない";
  assert.equal(mention(negated, { displayName: "ユイ", relation: "child", quote: negated }).drafts[0]?.relation, undefined);
});
