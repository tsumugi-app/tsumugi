import { test } from "node:test";
import assert from "node:assert/strict";
import { decideSearchState, detectLinkFailureReport, needsWebSearch, type SearchPriorTurn } from "./needsWebSearch";

/**
 * S-1/S-2（検索可能状態の用意と話題継続）の回帰テスト。
 * 実会話2件（2026-12-11 カフェ／SUV）の発言形状をフィクスチャ化したもの。
 * AIターンは、そのターンの検索可能状態を webSearchRequested として保存する
 * 本番の形を模す（実際に検索したかどうかは表さない）。
 */
function runConversation(userMessages: string[], aiReplies: string[]): { searchable: boolean; reason: string }[] {
  const turns: SearchPriorTurn[] = [];
  const decisions: { searchable: boolean; reason: string }[] = [];
  userMessages.forEach((message, i) => {
    const decision = decideSearchState(message, turns);
    decisions.push(decision);
    turns.push({ role: "user", content: message });
    turns.push({ role: "ai", content: aiReplies[i] ?? "（返答）", webSearchRequested: decision.searchable });
  });
  return decisions;
}

test("SUV: every turn reaches searchable state; closing releases it", () => {
  const decisions = runConversation(
    [
      "最近新しく出てきたsuvについて考えたい",
      "500万円未満でおすすめある？",
      "なんか小さいな。もう少し大きいのは？",
      "諸経費込みで500万円",
      "中古もありだが、出せても250万で年式は5年以内",
      "あってる",
      "URLとかない？",
      "レクサスのURL出して",
      "違う。ブランドの",
      "ありがとう。",
    ],
    Array(10).fill("（候補の提示）")
  );
  assert.deepEqual(
    decisions.map((d) => d.searchable),
    [true, true, true, true, true, true, true, true, true, false]
  );
  // 冒頭は最近の発売場面としてdetector、条件変更・追撃はdetectorまたはcontinuity
  assert.equal(decisions[0].reason, "detector");
  assert.equal(decisions[2].reason, "continuity");
  assert.equal(decisions[5].reason, "continuity");
  assert.equal(decisions[9].reason, "none");
});

test("cafe: link-failure turns and cause question stay searchable; record request releases", () => {
  const withUrl = "候補はこちらです。https://example.jp/shop/?scd=000131";
  const decisions = runConversation(
    [
      "今相模大野にいるけど、おすすめのカフェある？",
      "サンマルクのリンクでないよ",
      "飛べない",
      "いや、いけない",
      "飛べない。間違ってない？",
      "いけた。何がダメだった？",
      "ロカーレはいいね。地図出せる？",
      "記録しておいて",
    ],
    [withUrl, withUrl, withUrl, withUrl, "公式はこちら https://example.jp/official/", "（説明）", "地図はこちら https://maps.example.jp/", "（記録）"]
  );
  assert.deepEqual(
    decisions.map((d) => d.searchable),
    [true, true, true, true, true, true, true, false]
  );
  assert.equal(decisions[1].reason, "link-failure");
  assert.equal(decisions[2].reason, "link-failure");
  assert.equal(decisions[5].reason, "continuity");
  assert.equal(decisions[7].reason, "none");
});

test("detector coverage: scenes that previously leaked", () => {
  assert.equal(needsWebSearch("最近新しく出てきたsuvについて考えたい"), true);
  assert.equal(needsWebSearch("500万円未満でおすすめある？"), true);
  assert.equal(needsWebSearch("諸経費込みで500万円"), true);
  assert.equal(needsWebSearch("中古もありだが、出せても250万で年式は5年以内"), true);
  assert.equal(needsWebSearch("URLとかない？"), true);
  assert.equal(needsWebSearch("レクサスのURL出して"), true);
  assert.equal(needsWebSearch("ロカーレはいいね。地図出せる？"), true);
  assert.equal(needsWebSearch("おすすめのカフェある？"), true);
  assert.equal(needsWebSearch("CX-5とRAV4、どっちがいい？"), true);
  assert.equal(needsWebSearch("この車の燃費は？"), true);
  assert.equal(needsWebSearch("違う。ブランドの"), true);
});

test("detector: public scheme amount/eligibility/deadline questions (subsidy miss)", () => {
  // 実会話の取りこぼし：「？」も時間語も無い金額の問い
  assert.equal(needsWebSearch("補助金っていくら出る"), true);
  assert.equal(needsWebSearch("補助金はいくら？"), true);
  assert.equal(needsWebSearch("補助金ってどれくらい出るの"), true);
  assert.equal(needsWebSearch("助成金の上限は"), true);
  assert.equal(needsWebSearch("給付金は対象になる？"), true);
  assert.equal(needsWebSearch("現在の制度だと受給金額はいくら"), true);
  assert.equal(needsWebSearch("受給金額は？"), true);
  assert.equal(needsWebSearch("今の制度ではいくらもらえるの"), true);
  assert.equal(needsWebSearch("現行制度の対象条件は"), true);
  assert.equal(needsWebSearch("補助金の申請期限はいつまで"), true);
  assert.equal(needsWebSearch("助成金ってまだある"), true);
  assert.equal(needsWebSearch("給付金はいつ出る"), true);
  assert.equal(needsWebSearch("今年度の補助金について教えて"), true);
});

test("detector does not fire on everyday reports merely mentioning a scheme", () => {
  assert.equal(needsWebSearch("補助金が振り込まれた。助かった"), false);
  assert.equal(needsWebSearch("助成金の申請で疲れた"), false);
  assert.equal(needsWebSearch("子供の給付金、もう使っちゃった"), false);
  assert.equal(needsWebSearch("制度が変わって大変だった"), false);
  assert.equal(needsWebSearch("会社の制度ってどうなってる？"), false);
});

test("scheme conversation: condition follow-ups keep searchable state, closing releases", () => {
  const decisions = runConversation(
    ["補助金っていくら出る", "年収いくらまで対象？", "子供が2人いる場合", "PHEVだと上限変わる？", "ありがとう。"],
    Array(5).fill("（制度の説明）")
  );
  assert.deepEqual(
    decisions.map((d) => d.searchable),
    [true, true, true, true, false]
  );
  assert.equal(decisions[0].reason, "detector");
  assert.equal(decisions[2].reason, "continuity");
});

test("detector does not fire on everyday reports merely containing amounts or time words", () => {
  assert.equal(needsWebSearch("昨日500円のパン買った"), false);
  assert.equal(needsWebSearch("今日は仕事で疲れた"), false);
  assert.equal(needsWebSearch("最近よく眠れない"), false);
  assert.equal(needsWebSearch("家賃を払った。8万円だった"), false);
  assert.equal(needsWebSearch("ガンダムSEEDディスティニーを観てるんだけど、残念すぎる"), false);
  assert.equal(needsWebSearch("回想が多すぎる"), false);
});

test("link failure requires a URL in the prior AI turn", () => {
  assert.equal(detectLinkFailureReport("飛べない", "こちらです https://example.jp/"), true);
  assert.equal(detectLinkFailureReport("飛べない", "リンクは出していません"), false);
  assert.equal(detectLinkFailureReport("今日は行けない", "予定の話"), false);
  assert.equal(detectLinkFailureReport("開けない", null), false);
});

test("continuity: only after a searchable turn, only for follow-up shapes", () => {
  const searchablePrior: SearchPriorTurn[] = [
    { role: "user", content: "おすすめのカフェある？" },
    { role: "ai", content: "候補です", webSearchRequested: true },
  ];
  assert.equal(decideSearchState("もう少し大きいのは？", searchablePrior).reason, "continuity");
  assert.equal(decideSearchState("それ何時から？", searchablePrior).searchable, true);
  // 話題変更・記録依頼・締めでは解除
  assert.equal(decideSearchState("話は変わるけど、今日は疲れた", searchablePrior).searchable, false);
  assert.equal(decideSearchState("記録しておいて", searchablePrior).searchable, false);
  assert.equal(decideSearchState("ありがとう。", searchablePrior).searchable, false);
  // 長い自己完結した日記報告は追撃としない
  assert.equal(
    decideSearchState(
      "今日は朝から会議が続いて、昼に同僚と近くの定食屋でご飯を食べて、夕方は資料作りで残業になって、帰りの電車も混んでいて本当に疲れた一日だった",
      searchablePrior
    ).searchable,
    false
  );
  // 直前が検索可能でなければ継続しない（旧Conversationの未設定も同様）
  const plainPrior: SearchPriorTurn[] = [
    { role: "user", content: "疲れた" },
    { role: "ai", content: "お疲れさま", webSearchRequested: false },
  ];
  assert.equal(decideSearchState("もう少し大きいのは？", plainPrior).searchable, false);
  const unknownPrior: SearchPriorTurn[] = [
    { role: "user", content: "疲れた" },
    { role: "ai", content: "お疲れさま" },
  ];
  assert.equal(decideSearchState("もう少し大きいのは？", unknownPrior).searchable, false);
});

test("continuity chain persists through follow-ups and releases after a non-searchable turn", () => {
  const decisions = runConversation(
    ["おすすめのカフェある？", "もう少し駅に近いのは？", "ありがとう。", "もう少し大きいのは？"],
    ["候補です", "別の候補です", "どういたしまして", "（返答）"]
  );
  assert.deepEqual(
    decisions.map((d) => d.searchable),
    [true, true, false, false]
  );
});

test("ルール発動ターン：定型の発動文でも検索可能状態を用意する（強い指示は付けない）", () => {
  const activation = "「その日に雨が降るか」のルールでお願いします";
  // 発動文だけでは検索判定に当たらない（現行の不具合の形）
  assert.equal(decideSearchState(activation, []).searchable, false);
  // ルール発動ターンであることが渡れば、指示文の中身によらず検索可能状態になる
  const decision = decideSearchState(activation, [], { preferenceRuleActivated: true });
  assert.equal(decision.searchable, true);
  assert.equal(decision.reason, "rule-activation");
  // 発動でないターンは従来どおり
  assert.equal(decideSearchState(activation, [], { preferenceRuleActivated: false }).searchable, false);
  assert.equal(decideSearchState("今日は疲れた", [], {}).searchable, false);
});
