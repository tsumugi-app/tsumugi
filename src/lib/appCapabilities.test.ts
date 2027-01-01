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
    "Netflixの料金を調べて",
    "Excelの使い方を教えて",
    "",
  ];
  for (const q of negatives) {
    assert.equal(isAppSelfDescriptionQuestion(q), false, q);
    assert.equal(buildAppSelfDescriptionSection(q), "", q);
  }
});

test("自己説明資料: 未実装をできると書かない・要約と整合", () => {
  // 未実装・標準OFFは「まだない／まだできない」としてのみ現れる
  assert.ok(APP_SELF_DESCRIPTION.includes("記録がまだ無い端末にだけ戻せる"));
  assert.ok(APP_SELF_DESCRIPTION.includes("自発的に検索して話題を持ち込む機能はない"));
  const flatten = (sections: typeof CAPABILITIES_SUMMARY.sections): string =>
    sections.map((s) => s.heading + s.body + (s.subsections ? flatten(s.subsections) : "")).join("");
  const summaryText = CAPABILITIES_SUMMARY.lead + flatten(CAPABILITIES_SUMMARY.sections);
  assert.ok(summaryText.includes("控えから戻す"));
  // 入口3つが両方にある
  for (const entry of ["話す", "書き留める", "いまいま日記"]) {
    assert.ok(APP_SELF_DESCRIPTION.includes(entry), entry);
    assert.ok(summaryText.includes(entry), entry);
  }
  // 入口3つは他の説明と並列ではなく「使い方」の小見出しとして区切られている
  const usage = CAPABILITIES_SUMMARY.sections.find((s) => s.heading === "使い方");
  assert.ok(usage, "使い方セクションがある");
  assert.deepEqual(
    usage.subsections?.map((s) => s.heading),
    ["話す", "書き留める", "いまいま日記"],
  );
  for (const entry of ["話す", "書き留める", "いまいま日記"]) {
    assert.ok(
      !CAPABILITIES_SUMMARY.sections.some((s) => s.heading === entry),
      `${entry}が最上位見出しに並んでいない`,
    );
  }
  assert.ok(APP_SELF_DESCRIPTION.includes("使い方（入口は3つです）："));
  // データ所有の核が両方にある
  assert.ok(APP_SELF_DESCRIPTION.includes("運営は保持しない"));
  assert.ok(summaryText.includes("運営は保持しません"));
});

test("ベータ版ページ: ベータの形・APIキー・制約・窓口が要約と自己説明で整合", () => {
  const headings = CAPABILITIES_SUMMARY.sections.map((s) => s.heading);
  for (const heading of ["ベータ版の形", "自分のAPIキーについて", "データはあなたのもの", "既知の制約", "フィードバック"]) {
    assert.ok(headings.includes(heading), heading);
  }
  const flatten = (sections: typeof CAPABILITIES_SUMMARY.sections): string =>
    sections.map((s) => s.heading + s.body + (s.subsections ? flatten(s.subsections) : "")).join("");
  const summaryText = CAPABILITIES_SUMMARY.lead + flatten(CAPABILITIES_SUMMARY.sections);
  // 無料体験の範囲と、その後の続け方
  assert.ok(summaryText.includes("累計50ターン・14日間"));
  assert.ok(APP_SELF_DESCRIPTION.includes("累計50ターン・14日間"));
  assert.ok(summaryText.includes("自分のAPIキーを設定すれば"));
  // キーの扱いは「サーバーを通らない」とは書かず、経由するが保持しないと書く
  assert.ok(summaryText.includes("サーバーを経由してAI提供者へ送られますが、運営が保持することはありません"));
  assert.ok(!summaryText.includes("サーバーには送信・保存されず"));
  // モデル選択は自分のキーの場合だけ
  assert.ok(summaryText.includes("選べるのは、自分のキーを使う場合だけ"));
  // 「提供者」単独では分からないため「AI提供者」に統一する（オーナー指摘 2026-12-21）
  assert.ok(!/(?<!AI)提供者/.test(summaryText));
  assert.ok(!/(?<!AI)提供者/.test(APP_SELF_DESCRIPTION));
  // 復元は空の端末への取り込みのみ、フィードバック窓口は準備中
  assert.ok(summaryText.includes("控えから戻す"));
  assert.ok(summaryText.includes("窓口は準備中です"));
  assert.ok(APP_SELF_DESCRIPTION.includes("フィードバック窓口は準備中"));
  // Web検索は「必ず」ではない
  assert.ok(summaryText.includes("必ず検索するわけではありません"));
});

test("場面ブロック: 歯止めの指示を含む", () => {
  const section = buildAppSelfDescriptionSection("何ができるの？");
  assert.ok(section.includes("資料に無い機能を「できる」と言わない"));
  assert.ok(section.includes("まだできないと明示する"));
  assert.ok(section.includes("数値を推測しない"));
});
