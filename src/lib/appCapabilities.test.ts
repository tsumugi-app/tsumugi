import test from "node:test";
import assert from "node:assert/strict";
import {
  APP_SELF_DESCRIPTION,
  CAPABILITIES_SUMMARY,
  buildAppSelfDescriptionSection,
  isAppSelfDescriptionQuestion,
} from "./appCapabilities";

test("発火する: 機能・使い方・データ保存の質問", () => {
  const positives = [
    "何ができるの？",
    "このアプリって何ができるの？",
    "Tsumugiって何？",
    "使い方が分からない。どう使えばいい？",
    "データはどこに保存される？",
    "会話は運営に見られてるの？",
    "書き留めると話すって何が違うの？",
    "いまいま日記って何？",
    "リアルタイム日記って何？",
    "マイルールって何？",
    "あなたについてって何？",
    "前提と意思って何？",
    "書き出したデータを戻すことはできる？インポートは？",
    "APIキーは自分で用意しないとダメ？",
    "料金はかかるの？無料で使える？",
    "モデルを変えたら記憶は消える？",
    "検索はできるの？",
    "覚えないでって言ったらどうなるの？",
    "控えから戻すことはできる？",
    "控えって何？",
    "ルール化してってどういうこと？",
    "ルール化するとどうなるの？",
    "過去のメモから提案できるの？",
    "過去の会話から提案ってどういうこと？",
  ];
  for (const q of positives) {
    assert.equal(isAppSelfDescriptionQuestion(q), true, q);
    assert.ok(buildAppSelfDescriptionSection(q).includes(APP_SELF_DESCRIPTION), q);
  }
});

test("発火しない: 通常会話（質量追加ゼロ）", () => {
  const negatives = [
    "今日は疲れた。仕事が終わらなくてさ",
    "自分に何ができるか分からなくなってきた",
    "次男が熱を出して泣き叫んでいる",
    "データ分析の仕事ってどう思う？",
    "明日、松戸で美味しいパン屋を探したい",
    "彼女はなんであんなに笑ってくれたんだろう",
    "記憶力が落ちてきた気がする",
    "子供がゲームに課金しすぎて困っている",
    "今週何やったらいいか提案して",
    // 機能を使う依頼そのものは自己説明ではない（PR #210 P2）
    "過去のメモから何か提案して",
    "過去の会話から候補を提案してほしい",
    "毎朝、松戸市で雨が降るか教えてほしい。ルール化して",
    "体重を報告したらフィードバックして。ルール化して",
    "控えから戻して",
    "控えを取っておいて",
    "Netflixの料金を調べて",
    "Excelの使い方を教えて",
    "",
  ];
  for (const q of negatives) {
    assert.equal(isAppSelfDescriptionQuestion(q), false, q);
    assert.equal(buildAppSelfDescriptionSection(q), "", q);
  }
});

test("表示文面: 2027-01-01確定案の見出し・順序・核がそのままある", () => {
  assert.deepEqual(
    CAPABILITIES_SUMMARY.sections.map((s) => s.heading),
    ["話す", "書き留める", "いまいま日記", "マイルール", "記憶と理解", "あなたについて", "見返す・探す", "調べる", "データはあなたのもの", "AIとキー", "まだできないこと"],
  );
  const flatten = (sections: typeof CAPABILITIES_SUMMARY.sections): string =>
    sections.map((s) => s.heading + s.body + (s.subsections ? flatten(s.subsections) : "")).join("");
  const summaryText = CAPABILITIES_SUMMARY.lead + flatten(CAPABILITIES_SUMMARY.sections);
  assert.ok(CAPABILITIES_SUMMARY.lead.includes("会話型メモ帳です"));
  // 本番実態の核：いまいま日記・マイルール・あなたについて・控え復元・過去からの提案
  for (const phrase of ["いまいま日記", "マイルール", "あなたについて", "空の端末に戻すこともできます", "過去の会話やメモから候補を提案", "過去の会話やメモを材料に提案が返ります", "運営は保持しません"]) {
    assert.ok(summaryText.includes(phrase), phrase);
  }
  // 旧名・古い文面を表示に残さない
  for (const stale of ["リアルタイム日記", "希望ルール", "前提と意思", "書き出したデータを戻す機能はまだありません", "ベータ版の形", "既知の制約"]) {
    assert.ok(!summaryText.includes(stale), stale);
  }
  // 「提供者」単独では分からないため「AI提供者」に統一する（オーナー指摘 2026-12-21）
  assert.ok(!/(?<!AI)提供者/.test(summaryText));
  assert.ok(!/(?<!AI)提供者/.test(APP_SELF_DESCRIPTION));
});

test("自己説明資料: 表示文面と同じ事実範囲で、旧名の質問にも答えられる", () => {
  for (const phrase of ["会話型メモ帳", "いまいま日記", "マイルール", "あなたについて", "過去の会話やメモを材料に提案が返る", "記録がまだ無い端末にだけ戻せる", "運営は保持しない", "累計50ターン・14日間", "フィードバック窓口は準備中", "サーバーを経由してAI提供者へ送られるが、運営が保持することはない"]) {
    assert.ok(APP_SELF_DESCRIPTION.includes(phrase), phrase);
  }
  // 旧称の対応付けがある（旧名で聞かれても答えられる）
  assert.ok(APP_SELF_DESCRIPTION.includes("「リアルタイム日記」は「いまいま日記」"));
  assert.ok(APP_SELF_DESCRIPTION.includes("「前提と意思」は「あなたについて」"));
  // 未実装は「まだできない」としてのみ現れる
  assert.ok(APP_SELF_DESCRIPTION.includes("日常会話の中でAIが自分から検索して話題を持ち込むこと、体重のような数値の管理"));
  assert.ok(APP_SELF_DESCRIPTION.includes("必ず検索するわけではない"));
});

test("場面ブロック: 歯止めの指示を含む", () => {
  const section = buildAppSelfDescriptionSection("何ができるの？");
  assert.ok(section.includes("資料に無い機能を「できる」と言わない"));
  assert.ok(section.includes("まだできないと明示する"));
  assert.ok(section.includes("数値を推測しない"));
});
