/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * 根拠保存 第2段階ステップA（意味の核の引用）＋ステップC（数え方の統一）の単体テスト。
 *
 * 守りたい不変条件：
 * - エクサープトは常に原文の連続部分文字列であり、文の途中で切らない
 *   （1文自体が上限を超える場合だけ、その文を上限で切る）。
 * - 否定・理由の「対象」を含む文は丸ごと残り、対象だけが切り落とされて意味が変わらない。
 * - ヒントが無い／壊れている場合でも、保存結果が現行（先頭窓）より意味保存で悪化しない
 *   （保護形の保持数で先頭窓以上を決定的に保証する）。
 * - 文字数はコードポイントで数え、サロゲートペアの途中で切らない（Capture／訂正で統一）。
 * - サーバが返したエクサープトは、クライアント側で原文との slice 照合を通ったものだけ使う。
 */
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import Module from "node:module";

const ROOT = path.join(__dirname, "..");
const mod = Module as unknown as { _resolveFilename: (request: string, ...rest: unknown[]) => string };
const origResolve = mod._resolveFilename;
mod._resolveFilename = function (request, ...rest) {
  return origResolve.call(this, request.startsWith("@/") ? path.join(ROOT, request.slice(2)) : request, ...rest);
};
const ex = require(path.join(ROOT, "lib/evidenceExcerpt.js")) as typeof import("./evidenceExcerpt");
const rr = require(path.join(ROOT, "lib/recordRelevance.js")) as typeof import("./recordRelevance");
const es = require(path.join(ROOT, "lib/evidenceSelection.js")) as typeof import("./evidenceSelection");
const markdown = require(path.join(ROOT, "lib/markdown.js")) as typeof import("./markdown");
const correction = require(path.join(ROOT, "lib/correction.js")) as typeof import("./correction");
type MemoryObject = import("./types").MemoryObject;

// Capture Luna 実測 F11 の発言（形状A：意味の核が200字より後ろにある）
const F11_U1 = "今日は午前中に歯医者に行って、午後は買い物をして、それから銀行で住所変更の手続きをしてきた。歯医者では奥歯の詰め物が取れかけていると言われて、来週もう一度行くことになった。買い物では頼まれていた洗剤と、切らしていた醤油と味噌を買った。銀行では手続きに思ったより時間がかかって、窓口で40分くらい待たされた。帰りに駅前の本屋に寄って、予約していた本を受け取ってきた。そんな一日だったんだけど、一つだけ言っておきたいことがある。誤解しないでほしいんだけど、部長が嫌いなわけじゃないんだ。評価の付け方に納得がいかないだけで、部長本人への不満じゃない。";
const F11_U2 = "週末の同窓会の幹事を頼まれたんだけど、結局断ってしまった。幹事を頼んできたのは高校時代の友人で、卒業以来ずっと年賀状のやり取りだけは続いていた人だ。同窓会自体は3年に一度くらいのペースで開かれていて、前回は仕事で行けなかった。会場は昔よく通った駅前の店になるらしいと聞いているし、懐かしい顔ぶれにも会いたい気持ちはある。当日の進行や会費の集め方など、幹事の仕事は思ったより多いとも聞いた。みんなには申し訳なかったけど、断った理由はお金がもったいないからじゃないんだ。来月から母の介護が始まるから、週末は実家に通うことになっていて、幹事の仕事まで引き受ける余裕がないんだ。";
const F11_CONTENT1 = "部長が嫌いなわけではなく、評価の付け方に納得がいかない。部長本人への不満ではない。";
const F11_CONTENT2 = "同窓会の幹事を断った。理由はお金がもったいないからではなく、来月から母の介護が始まるため。";

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const protectiveCount = (text: string): number => rr.sentences(text).filter((s) => ex.isProtectiveSentence(s)).length;

test("sentenceSpansOf: 区切り規則が sentences() と一致し、span は原文の部分文字列", () => {
  const samples = [
    F11_U1,
    F11_U2,
    "1行目です。\n2行目です!\n3行目ですか?",
    "「行く。」と言った。次に進んだ。",
    "区切りが無い文章",
    "本当ですか?はい!そうです。",
    "𐮷野家に行った。混んでいた。",
  ];
  for (const sample of samples) {
    const spans = ex.sentenceSpansOf(sample);
    assert.deepEqual(spans.map((s) => sample.slice(s.start, s.end)), rr.sentences(sample), `sentences() と一致: ${sample.slice(0, 20)}`);
    for (let i = 1; i < spans.length; i++) assert.ok(spans[i].start >= spans[i - 1].end, "span は重ならず単調");
  }
});

test("sentenceSpansOf: NFKCで形が変わる文字でも、span は原文の連続部分文字列のまま", () => {
  const text = "ｶﾀｶﾅで書いた。次の文です。";
  const spans = ex.sentenceSpansOf(text);
  assert.equal(spans.length, 2);
  for (const span of spans) assert.ok(text.slice(span.start, span.end).length > 0);
  assert.equal(text.slice(spans[0].start, spans[0].end), "ｶﾀｶﾅで書いた。");
});

test("pickExcerpt(ヒント): F11の否定文・理由文を含む区間が、連続部分文字列として切り出される", () => {
  const e1 = ex.pickExcerpt(F11_U1, { hint: { from: 6, to: 7 } });
  assert.ok(e1);
  assert.ok(e1.text.includes("部長が嫌いなわけじゃないんだ"), "否定文が丸ごと入る");
  assert.ok(e1.text.includes("部長本人への不満じゃない"), "否定の対象を含む文が丸ごと入る");
  assert.equal(F11_U1.slice(e1.start, e1.end), e1.text, "原文の連続部分文字列");
  assert.ok(ex.codePointLength(e1.text) <= 200);
  assert.ok(e1.start > 200, "先頭窓では届かない位置から始まる");
  const e2 = ex.pickExcerpt(F11_U2, { hint: { from: 5, to: 6 } });
  assert.ok(e2);
  assert.ok(e2.text.includes("断った理由はお金がもったいないからじゃないんだ"), "理由文が丸ごと入る");
  assert.ok(e2.text.includes("来月から母の介護が始まるから"), "理由の対象（介護）が入る");
  assert.equal(F11_U2.slice(e2.start, e2.end), e2.text);
  assert.ok(ex.codePointLength(e2.text) <= 200);
});

test("pickExcerpt(壊れたヒント): 候補は落とさず、ヒントだけを捨ててフォールバックと同一になる", () => {
  const fallback = ex.pickExcerpt(F11_U1, { content: F11_CONTENT1 });
  for (const hint of [
    { from: 99, to: 100 },
    { from: 3, to: 1 },
    { from: -1, to: 2 },
    { from: 0.5, to: 1 },
    { from: 0, to: 8 },
  ]) {
    assert.deepEqual(ex.pickExcerpt(F11_U1, { hint, content: F11_CONTENT1 }), fallback, `壊れたヒント ${JSON.stringify(hint)} はフォールバックと同一`);
  }
  // 未知 index へのヒントは、その発言のフォールバックに影響しない
  const computed = ex.computeEvidenceExcerpts([F11_U1], [0], [{ index: 7, from: 0, to: 1 }], F11_CONTENT1);
  assert.equal(computed.length, 1);
  assert.equal(computed[0].text, fallback?.text);
});

test("pickExcerpt(フォールバック): F11形状では先頭窓が失う意味の核が残り、先頭窓より悪化しない", () => {
  const head = ex.headWindowText(F11_U1);
  assert.ok(!head.includes("わけじゃない"), "先頭窓は否定文を含まない（実測された喪失の再現）");
  const fb = ex.pickExcerpt(F11_U1, { content: F11_CONTENT1 });
  assert.ok(fb);
  assert.ok(fb.text.includes("部長が嫌いなわけじゃないんだ"), "フォールバックは否定文を含む");
  assert.ok(fb.text.includes("部長本人への不満じゃない"), "否定の対象を含む");
  assert.ok(protectiveCount(fb.text) >= protectiveCount(head), "保護形の保持数で先頭窓以上");
  const fb2 = ex.pickExcerpt(F11_U2, { content: F11_CONTENT2 });
  assert.ok(fb2);
  assert.ok(fb2.text.includes("断った理由はお金がもったいないからじゃないんだ"));
  assert.ok(fb2.text.includes("来月から母の介護が始まるから"), "理由の対象が残る");
});

test("pickExcerpt(フォールバック): content の語を繰り返すだけの前文より、保護形の文が優先される", () => {
  // 先頭の長い文は content の語（写真・撮影）を繰り返すが保護形を持たず、末尾の短い文だけが否定を持つ。
  // 先頭200コードポイントは末尾の文に届かない寸法にする。
  const filler = "写真の撮影は楽しい。" + "写真".repeat(90) + "の撮影記録を整理した一日だった。";
  const text = `${filler}彼のことが嫌いなわけじゃない。`;
  const content = "写真の撮影記録を整理した。";
  const fb = ex.pickExcerpt(text, { content });
  assert.ok(fb);
  assert.ok(fb.text.includes("嫌いなわけじゃない"), "bigram 重なりだけでは外れる保護形が、保護形優先で残る");
  const headSentences = rr.sentences(ex.headWindowText(text));
  assert.ok(!headSentences.some((s) => s.includes("わけじゃない")), "先頭窓は否定文を含まない形のフィクスチャであること");
});

test("pickExcerpt(フォールバック): 切り捨てられた文末の保護形を保持と数えず、先頭窓の否定を失わない", () => {
  // 長い文の末尾にある保護形は、上限で切り捨てられると保存文字列には残らない。
  // 原文の文で数えると幽霊の保護形に引きずられ、先頭窓が残す否定を捨ててしまう形。
  const text = "部長が嫌いなわけじゃない。" + "写真の撮影記録".repeat(35) + "本当は写真の撮影が好きではない。";
  const fb = ex.pickExcerpt(text, { content: "写真の撮影記録" });
  assert.ok(fb);
  assert.ok(fb.text.includes("部長が嫌いなわけじゃない"), "先頭窓が残す否定をフォールバックも残す");
  assert.ok(protectiveCount(fb.text) >= protectiveCount(ex.headWindowText(text)), "保存される文字列同士の比較でも先頭窓以上");
});

test("pickExcerpt(フォールバック): 上限が文の途中にかかる場合も、実際の先頭窓が残す保護形を落とさない", () => {
  // 先頭窓（200コードポイント）は2つ目の文の途中まで届き、その文の保護形も残す。
  // 文単位の窓だけではどちらか一方の否定を落としてしまう形。
  const text = "部長が嫌いなわけじゃない。" + "写真の撮影が好きではない、" + "撮影記録".repeat(60) + "。";
  const head = ex.headWindowText(text);
  assert.ok(head.includes("好きではない"), "先頭窓は2つ目の文の保護形も残す形であること");
  for (const content of [undefined, "写真の撮影記録"]) {
    const fb = ex.pickExcerpt(text, { content });
    assert.ok(fb);
    assert.ok(fb.text.includes("部長が嫌いなわけじゃない"), "1つ目の否定が残る");
    assert.ok(fb.text.includes("好きではない"), "2つ目の否定が残る");
    assert.ok(protectiveCount(fb.text) >= protectiveCount(head), "先頭窓以上");
  }
});

test("pickExcerpt(窓の素材化): 上限超過時は保護形を両端に残し、決定的に同じ結果になる", () => {
  const filler = "途中の経緯を長々と説明する文で、特に新しい情報はないのだが、場面の説明として置かれている。";
  const text = `本当は賛成じゃない。${filler}${filler}理由は時間が足りないからだ。`;
  const spans = ex.sentenceSpansOf(text);
  const hint = { from: 0, to: spans.length - 1 };
  const a = ex.pickExcerpt(text, { hint });
  const b = ex.pickExcerpt(text, { hint });
  assert.deepEqual(a, b, "決定的");
  assert.ok(a);
  assert.ok(a.text.includes("本当は賛成じゃない"), "先頭の保護形が残る");
  assert.ok(a.text.includes("理由は時間が足りないからだ"), "末尾の保護形（理由）が残る");
  assert.ok(ex.codePointLength(a.text) <= 200);
  assert.equal(text.slice(a.start, a.end), a.text, "連続部分文字列のまま");
});

test("pickExcerpt: 1文自体が上限を超える場合だけ、その文を上限で切る", () => {
  const longSentence = "あ".repeat(250) + "からだ。";
  const choice = ex.pickExcerpt(longSentence, { hint: { from: 0, to: 0 } });
  assert.ok(choice);
  assert.equal(ex.codePointLength(choice.text), 200, "上限ちょうどで切れる");
  assert.ok(longSentence.startsWith(choice.text), "その文の先頭からの切り捨て");
});

test("数え方の統一(ステップC): 先頭窓はコードポイントで数え、サロゲートペアを割らない", () => {
  const text = "あ".repeat(199) + "𐮷" + "い".repeat(10);
  const head = ex.headWindowText(text);
  assert.equal(ex.codePointLength(head), 200, "200コードポイント");
  assert.ok(!LONE_SURROGATE.test(head), "サロゲートペアを割らない");
  assert.ok(head.endsWith("𐮷"));
  // 従来の UTF-16 slice ではペアの途中で切れていたこと（統一で解消される差分）
  assert.ok(LONE_SURROGATE.test(text.slice(0, 200)), "旧来の数え方では割れていた形であること");
  assert.equal(ex.takeCodePoints("𐮷野家", 1), "𐮷");
});

test("数え方の統一(ステップC): 訂正側の保存上限もコードポイントで共有定数に従う", () => {
  assert.equal(ex.VERBATIM_COPY_MAX_CHARS, 200);
  const quote = "訂正文です。".repeat(30) + "𐮷" + "あ".repeat(100);
  const at = "2026-09-25T10:00:00.000Z";
  const out = correction.sanitizeStoredCorrections([
    { id: "c1", targetMemoryId: "m1", quote, statedAt: at, sourceConversationId: "conv", recordedAt: at, schemaVersion: 1 },
  ]);
  assert.equal(out.length, 1);
  assert.equal(Array.from(out[0].quote).length, 200, "200コードポイントで切れる");
  assert.ok(!LONE_SURROGATE.test(out[0].quote), "サロゲートペアを割らない");
});

test("validateServerEvidenceExcerpts: slice照合を通った項目だけを採用し、壊れた項目は個別に捨てる", () => {
  const messages = [F11_U1, "短い発言。"];
  const good = ex.computeEvidenceExcerpts(messages, [0], [{ index: 0, from: 6, to: 7 }], F11_CONTENT1);
  assert.equal(good.length, 1);
  const valid = ex.validateServerEvidenceExcerpts(good, messages);
  assert.equal(valid.get(0)?.text, good[0].text);
  const tampered = [
    { ...good[0], text: "書き換えられた文字列" },
    { index: 0, start: 0, end: 10, text: F11_U1.slice(0, 10) },
    { index: 5, start: 0, end: 1, text: "あ" },
    { index: 1, start: 0.5, end: 2, text: "短い" },
    { index: 1, start: 0, end: 999, text: "短い発言。" },
    "garbage",
    null,
  ];
  const out = ex.validateServerEvidenceExcerpts(tampered, messages);
  assert.equal(out.size, 1, "slice が一致する項目だけが残る");
  assert.equal(out.get(0)?.text, F11_U1.slice(0, 10));
  assert.equal(ex.validateServerEvidenceExcerpts("not-an-array", messages).size, 0);
  assert.equal(ex.validateServerEvidenceExcerpts(undefined, messages).size, 0, "旧応答（欠落）は空＝先頭窓");
});

function mem(extra: Partial<MemoryObject>): MemoryObject {
  const at = "2026-09-25T10:00:00.000Z";
  return {
    id: "01EXCERPTEXCERPTEXCERPTEX", date: at, types: ["conversation"], conversationId: "CONV-EX",
    content: "本文", summary: "要約", keywords: [], themeIds: [], personIds: [], emotionIds: [], goalIds: [], ideaIds: [], eventIds: [], links: [],
    createdAt: at, updatedAt: at,
    metadata: { id: "meta-ex", schemaVersion: "0.1", source: "ai-capture", createdAt: at, updatedAt: at },
    ...extra,
  } as MemoryObject;
}

test("markdown往復: 実際の区間を持つ位置情報が往復で保たれ、再シリアライズが安定する", () => {
  const excerpt = ex.pickExcerpt(F11_U1, { hint: { from: 6, to: 7 } });
  assert.ok(excerpt);
  const m = mem({
    evidenceQuotes: [excerpt.text],
    evidenceSelection: [{ index: 0, sourceChars: ex.codePointLength(F11_U1), fingerprint: "0123456789abcdef", timestamp: "2026-09-25T10:00:00.000Z" }],
    evidencePositions: [{ index: 0, start: excerpt.start, end: excerpt.end, fingerprint: es.sha256FingerprintSync(excerpt.text) }],
  });
  const text = markdown.memoryObjectToMarkdown(m);
  const back = markdown.parseMemoryObjectMarkdown(text);
  assert.deepEqual(back?.evidenceQuotes, [excerpt.text]);
  assert.deepEqual(back?.evidencePositions, m.evidencePositions, "start>0 の位置情報が往復で保たれる");
  const text2 = back && markdown.memoryObjectToMarkdown(back);
  const back2 = text2 && markdown.parseMemoryObjectMarkdown(text2);
  assert.equal(back2 && markdown.memoryObjectToMarkdown(back2), text2, "書く→読む→書くで安定（2回目以降）");
});

test("markdown往復: quote が外部編集で差し替わると、古い位置情報は残らない（quote は残る）", () => {
  const excerpt = ex.pickExcerpt(F11_U1, { hint: { from: 6, to: 7 } });
  assert.ok(excerpt);
  const m = mem({
    evidenceQuotes: [excerpt.text],
    evidencePositions: [{ index: 0, start: excerpt.start, end: excerpt.end, fingerprint: es.sha256FingerprintSync(excerpt.text) }],
  });
  const text = markdown.memoryObjectToMarkdown(m);
  const tampered = text.replace(excerpt.text, "差し替えられた別の文章です");
  assert.notEqual(tampered, text);
  const back = markdown.parseMemoryObjectMarkdown(tampered);
  assert.deepEqual(back?.evidenceQuotes, ["差し替えられた別の文章です"], "quote 自体は残る");
  assert.equal(back?.evidencePositions, undefined, "対応の壊れた位置情報は落ちる");
});
