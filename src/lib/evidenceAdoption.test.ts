import test from "node:test";
import assert from "node:assert/strict";
import { isMeaningSentence, replenishmentPreservesMeaning, selectEvidenceFrame, type EvidenceFrameInput } from "./evidenceAdoption";
import { sha256FingerprintSync } from "./evidenceSelection";
import type { EvidenceQuotePosition, EvidenceSelectionRecord } from "./types";

// 根拠保存ステップ B（採用枠の再素材化）の決定的テスト。
// 退去条件・意思見送り・意味維持ゲート・保持契約・復活させないこと・旧形式に触れないことを固定する。

const ts = (i: number): string => new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString();
const shortText = (i: number): string => `記録${i}番目の発言です。`;
const protectiveText = (i: number): string => `記録${i}番目は行かないことにした。理由は疲れているからだ。`;

function recordFor(index: number, text: string): EvidenceSelectionRecord {
  return { index, sourceChars: Array.from(text).length, fingerprint: sha256FingerprintSync(text), timestamp: ts(index) };
}
function positionFor(index: number, quote: string, start = 0): EvidenceQuotePosition {
  return { index, start, end: start + quote.length, fingerprint: sha256FingerprintSync(quote) };
}
function turnsOf(texts: readonly string[]): { content: string; timestamp: string }[] {
  return texts.map((content, i) => ({ content, timestamp: ts(i) }));
}
/** 短い発言 n 件すべてが選択され、先頭 m 件が素材化済みの入力。 */
function shortInput(n: number, materialised: number, overrides: Partial<EvidenceFrameInput> = {}): EvidenceFrameInput {
  const texts = Array.from({ length: n }, (_, i) => shortText(i));
  return {
    existingQuotes: texts.slice(0, materialised),
    existingPositions: texts.slice(0, materialised).map((q, i) => positionFor(i, q)),
    selection: texts.map((t, i) => recordFor(i, t)),
    newQuotes: [],
    userTurns: turnsOf(texts),
    willSkip: false,
    ...overrides,
  };
}

test("意思見送り：willSkip の回は B を丸ごと見送る（null。保存は従来マージで続く）", () => {
  assert.equal(selectEvidenceFrame(shortInput(5, 2, { willSkip: true })), null);
});

test("旧形式・位置情報なし・対応崩れには作用しない（外部編集 quote を含む）", () => {
  // 位置情報が無い旧形式
  assert.equal(selectEvidenceFrame(shortInput(5, 2, { existingPositions: undefined })), null);
  // 位置情報が部分対応
  const partial = shortInput(5, 2);
  assert.equal(selectEvidenceFrame({ ...partial, existingPositions: [positionFor(0, shortText(0))] }), null);
  // 外部編集された quote（位置情報のフィンガープリントと不一致）
  const edited = shortInput(5, 2);
  assert.equal(
    selectEvidenceFrame({ ...edited, existingQuotes: ["利用者が書き換えた文字列です。", shortText(1)] }),
    null,
  );
  // 枠を超えた既存 quote は縮小しない
  assert.equal(selectEvidenceFrame(shortInput(13, 13)), null);
  // 選択レコードが無い
  assert.equal(selectEvidenceFrame(shortInput(5, 2, { selection: [] })), null);
});

test("補充：空きスロットへ過去選択を素材化し、位置情報が全件対応する", () => {
  const frame = selectEvidenceFrame(shortInput(5, 2));
  assert.ok(frame);
  assert.equal(frame.quotes.length, 5);
  assert.equal(frame.replenishedCount, 3);
  assert.equal(frame.evictedCount, 0);
  frame.quotes.forEach((q, i) => {
    assert.equal(frame.positions[i].fingerprint, sha256FingerprintSync(q));
    assert.equal(frame.positions[i].end - frame.positions[i].start, q.length);
  });
  assert.deepEqual(frame.quotes, [0, 1, 2, 3, 4].map(shortText));
});

test("退去：保護形の過去選択を補充するため、優先度の低い複製だけが退去する", () => {
  const texts = [...Array.from({ length: 12 }, (_, i) => shortText(i)), protectiveText(12)];
  const frame = selectEvidenceFrame({
    existingQuotes: texts.slice(0, 12),
    existingPositions: texts.slice(0, 12).map((q, i) => positionFor(i, q)),
    selection: texts.map((t, i) => recordFor(i, t)),
    newQuotes: [],
    userTurns: turnsOf(texts),
    willSkip: false,
  });
  assert.ok(frame);
  assert.equal(frame.quotes.length, 12);
  assert.equal(frame.evictedCount, 1);
  assert.equal(frame.replenishedCount, 1);
  assert.ok(frame.quotes.includes(protectiveText(12)), "保護形が枠に入る");
  assert.ok(frame.quotes.includes(shortText(0)), "最初が残る");
  assert.ok(frame.quotes.includes(shortText(11)), "最後（非保護形）が残る");
});

test("優先順位：保護形を先に確保し、残りは最初と最後を含めて均等に選ぶ。決定性も保つ", () => {
  const texts = Array.from({ length: 20 }, (_, i) => (i === 7 || i === 15 ? protectiveText(i) : shortText(i)));
  const input: EvidenceFrameInput = {
    existingQuotes: [texts[0]],
    existingPositions: [positionFor(0, texts[0])],
    selection: texts.map((t, i) => recordFor(i, t)),
    newQuotes: [],
    userTurns: turnsOf(texts),
    willSkip: false,
  };
  const frame = selectEvidenceFrame(input);
  assert.ok(frame);
  assert.equal(frame.quotes.length, 12);
  assert.ok(frame.quotes.includes(protectiveText(7)));
  assert.ok(frame.quotes.includes(protectiveText(15)));
  assert.ok(frame.quotes.includes(shortText(0)), "最初が含まれる");
  assert.ok(frame.quotes.includes(shortText(19)), "最後が含まれる");
  assert.deepEqual(selectEvidenceFrame(input), frame, "同じ入力からは常に同じ枠");
});

test("ピン留め：出典を解決できない複製（ピン b）は退去しない", () => {
  // 既存 quote の出典発言が外部編集で変わり、選択レコードと一致しない
  const texts = Array.from({ length: 13 }, (_, i) => shortText(i));
  const editedTurns = [...texts];
  editedTurns[3] = "編集されて変わった発言です。";
  const frame = selectEvidenceFrame({
    existingQuotes: texts.slice(0, 12),
    existingPositions: texts.slice(0, 12).map((q, i) => positionFor(i, q)),
    selection: texts.map((t, i) => recordFor(i, t)),
    newQuotes: [{ text: protectiveText(99), index: 12 }],
    userTurns: turnsOf([...editedTurns.slice(0, 12), protectiveText(99)]),
    willSkip: false,
  });
  assert.ok(frame);
  assert.ok(frame.quotes.includes(shortText(3)), "解決できない複製は唯一の複製かもしれないため残る");
  assert.equal(frame.quotes.length, 12);
});

test("意味維持ゲート：補充し直すと以前の quote の文が落ちる複製は退去しない", () => {
  // 以前の quote は発言中盤の意味の核の文。ヒント無しフォールバックは先頭窓になり、その文を含まない。
  const filler = "今日は朝から会議が続いて、資料の確認と連絡の対応に追われていた一日だった。";
  const core = "でも本当は行きたくなかった。";
  const original = filler.repeat(3) + core + filler.repeat(2);
  const coreStart = original.indexOf(core);
  const texts = [original, ...Array.from({ length: 11 }, (_, i) => shortText(i + 1)), protectiveText(12)];
  const frame = selectEvidenceFrame({
    existingQuotes: [core, ...texts.slice(1, 12)],
    existingPositions: [positionFor(0, core, coreStart), ...texts.slice(1, 12).map((q, i) => positionFor(i + 1, q))],
    selection: texts.map((t, i) => recordFor(i, t)),
    newQuotes: [],
    userTurns: turnsOf(texts),
    willSkip: false,
  });
  assert.ok(frame);
  assert.ok(frame.quotes.includes(core), "意味維持を確認できない複製はピン留めされる");
  assert.ok(frame.quotes.includes(protectiveText(12)), "保護形の補充は別の複製の退去で行う");
  assert.equal(frame.evictedCount, 1);
});

test("補充の意味維持ゲート：意味の核が窓に収まらない過去選択は素材化しない", () => {
  const filler = "今日は朝から会議が続いて、資料の確認と連絡の対応に追われていた一日だった。";
  const longOriginal = "行きたくない。" + filler.repeat(6) + "理由は疲れているからだ。";
  const texts = [shortText(0), longOriginal, shortText(2)];
  const frame = selectEvidenceFrame({
    existingQuotes: [shortText(0)],
    existingPositions: [positionFor(0, shortText(0))],
    selection: texts.map((t, i) => recordFor(i, t)),
    newQuotes: [],
    userTurns: turnsOf(texts),
    willSkip: false,
  });
  assert.ok(frame);
  assert.ok(!frame.quotes.some((q) => q.includes("行きたくない")), "核をすべて含めない補充はしない");
  assert.ok(frame.quotes.includes(shortText(2)), "他の候補は補充される");
});

test("復活させない：選択レコードに無い発言は補充対象にならず、対応付けできない既存 quote は保持される", () => {
  const texts = [shortText(0), shortText(1), shortText(2)];
  const frame = selectEvidenceFrame({
    existingQuotes: [shortText(0), "選択レコードの無い既存の文字列です。"],
    existingPositions: [positionFor(0, shortText(0)), positionFor(1, "選択レコードの無い既存の文字列です。")],
    // index 1 の選択は取り除かれている（訂正・意思等）。index 2 のみが過去選択。
    selection: [recordFor(0, shortText(0)), recordFor(2, shortText(2))],
    newQuotes: [],
    userTurns: turnsOf(texts),
    willSkip: false,
  });
  assert.ok(frame);
  assert.ok(frame.quotes.includes("選択レコードの無い既存の文字列です。"), "ピン留めで保持");
  assert.ok(!frame.quotes.includes(shortText(1)), "取り除かれた選択は復活しない");
  assert.ok(frame.quotes.includes(shortText(2)), "生存する選択は補充される");
});

test("新規 quote：保護形の新規選択が枠に入り、位置情報が付く。index 無しが混ざる回は見送る", () => {
  const texts = [...Array.from({ length: 12 }, (_, i) => shortText(i)), protectiveText(12)];
  const base: EvidenceFrameInput = {
    existingQuotes: texts.slice(0, 12),
    existingPositions: texts.slice(0, 12).map((q, i) => positionFor(i, q)),
    selection: texts.map((t, i) => recordFor(i, t)),
    newQuotes: [{ text: protectiveText(12), index: 12 }],
    userTurns: turnsOf(texts),
    willSkip: false,
  };
  const frame = selectEvidenceFrame(base);
  assert.ok(frame);
  assert.ok(frame.quotes.includes(protectiveText(12)));
  assert.equal(frame.evictedCount, 1);
  const pos = frame.positions[frame.quotes.indexOf(protectiveText(12))];
  assert.equal(pos.index, 12);
  assert.equal(pos.fingerprint, sha256FingerprintSync(protectiveText(12)));
  assert.equal(selectEvidenceFrame({ ...base, newQuotes: [{ text: protectiveText(12) }] }), null);
});

test("再配置・曖昧な選択には作用しない", () => {
  // 記録 index 5 の発言が index 2 に移っている（再配置）。帰属の曖昧さを避けて補充しない。
  const target = shortText(50);
  const texts = [shortText(0), shortText(1), target, shortText(3), shortText(4), shortText(5)];
  const relocatedRecord: EvidenceSelectionRecord = {
    index: 5,
    sourceChars: Array.from(target).length,
    fingerprint: sha256FingerprintSync(target),
    timestamp: ts(2),
  };
  const frame = selectEvidenceFrame({
    existingQuotes: [shortText(0)],
    existingPositions: [positionFor(0, shortText(0))],
    selection: [recordFor(0, shortText(0)), relocatedRecord],
    newQuotes: [],
    userTurns: turnsOf(texts),
    willSkip: false,
  });
  assert.ok(frame);
  assert.ok(!frame.quotes.includes(target), "再配置した選択は補充しない");

  // 同一文章・同一 timestamp の双子は曖昧として補充しない。
  const twin = shortText(60);
  const twinTurns = [
    { content: shortText(0), timestamp: ts(0) },
    { content: twin, timestamp: ts(1) },
    { content: twin, timestamp: ts(1) },
  ];
  const twinFrame = selectEvidenceFrame({
    existingQuotes: [shortText(0)],
    existingPositions: [positionFor(0, shortText(0))],
    selection: [recordFor(0, shortText(0)), { index: 1, sourceChars: Array.from(twin).length, fingerprint: sha256FingerprintSync(twin), timestamp: ts(1) }],
    newQuotes: [],
    userTurns: twinTurns,
    willSkip: false,
  });
  assert.ok(twinFrame);
  assert.ok(!twinFrame.quotes.includes(twin), "曖昧な選択は補充しない");
});

test("補充文字列が以前と異なる場合、位置情報は補充区間そのものを指す", () => {
  const filler = "今日は朝から会議が続いて、資料の確認と連絡の対応に追われていた一日だった。";
  const original = filler.repeat(2) + "理由は疲れているからだ。";
  const texts = [shortText(0), original];
  const frame = selectEvidenceFrame({
    existingQuotes: [shortText(0)],
    existingPositions: [positionFor(0, shortText(0))],
    selection: texts.map((t, i) => recordFor(i, t)),
    newQuotes: [],
    userTurns: turnsOf(texts),
    willSkip: false,
  });
  assert.ok(frame);
  const replenished = frame.quotes.find((q) => q.includes("理由は疲れているからだ"));
  assert.ok(replenished, "保護形を含む区間が補充される");
  const pos = frame.positions[frame.quotes.indexOf(replenished)];
  assert.equal(original.slice(pos.start, pos.end), replenished, "位置情報は実際の区間を指す");
  assert.equal(pos.fingerprint, sha256FingerprintSync(replenished), "同一 quote であるかのようには扱わない");
});

test("意味維持ゲート単体：否定の対象・条件・両極の脱落を検出する", () => {
  const original = "その案には賛成できない。理由は費用がかかるからだ。";
  // 否定文だけを切り取って理由を落とす補充は不可（原文の核をすべて含まない）
  assert.equal(
    replenishmentPreservesMeaning(original, null, { start: 0, end: 12, text: original.slice(0, 12) }),
    false,
  );
  // 全文なら可
  assert.equal(
    replenishmentPreservesMeaning(original, null, { start: 0, end: original.length, text: original }),
    true,
  );
  // 以前の quote の文が候補に無ければ不可
  const previous = "嬉しかった。でも不安もあった。";
  const longOriginal = previous + "今日は朝から会議が続いて、資料の確認と連絡の対応に追われていた一日だった。".repeat(4);
  assert.equal(
    replenishmentPreservesMeaning(longOriginal, previous, { start: 0, end: 6, text: longOriginal.slice(0, 6) }),
    false,
    "両極の一方が落ちる切り出しは不可",
  );
  // 原文の slice と一致しない候補は不可
  assert.equal(
    replenishmentPreservesMeaning(original, null, { start: 0, end: 5, text: "書き換えた文" }),
    false,
  );
});

test("規模：選択レコード 512 件でも決定的に枠が決まる（事前計算共有の前提）", () => {
  const texts = Array.from({ length: 512 }, (_, i) => shortText(i));
  const fingerprints = new Map(texts.map((t) => [t, sha256FingerprintSync(t)]));
  const input: EvidenceFrameInput = {
    existingQuotes: texts.slice(0, 12),
    existingPositions: texts.slice(0, 12).map((q, i) => positionFor(i, q)),
    selection: texts.map((t, i) => recordFor(i, t)),
    newQuotes: [],
    userTurns: turnsOf(texts),
    willSkip: false,
    fingerprints,
  };
  const frame = selectEvidenceFrame(input);
  assert.ok(frame);
  assert.equal(frame.quotes.length, 12);
  assert.deepEqual(selectEvidenceFrame(input), frame);
});

test("意味の核の判定：状況説明の文は核に含めない（stanceOf の role を固定しない）", () => {
  assert.equal(isMeaningSentence("今日は会議の日です。"), false);
  assert.equal(isMeaningSentence("今日は朝から会議が続いていた一日だった。"), false);
  assert.equal(isMeaningSentence("でも不安もあった。"), true);
  assert.equal(isMeaningSentence("行きたくない。"), true);
});

test("退去ゲートは補充ゲートと同一：補充し直せない複製は退去しない（Codex P2）", () => {
  // 以前の quote は先頭窓そのものだが、原文の後方に意味の核の文があり、
  // ヒント無しフォールバックでは補充できない。退去させると二度と戻らないためピン留めする。
  const filler = "今日は朝から会議が続いて、資料の確認と連絡の対応に追われていた一日だった。";
  const original = filler.repeat(6) + "でも不安もあった。";
  const headQuote = Array.from(original).slice(0, 200).join("");
  const texts = [...Array.from({ length: 10 }, (_, i) => shortText(i)), original, shortText(11), protectiveText(12)];
  const frame = selectEvidenceFrame({
    existingQuotes: [...texts.slice(0, 10), headQuote, shortText(11)],
    existingPositions: [
      ...texts.slice(0, 10).map((q, i) => positionFor(i, q)),
      positionFor(10, headQuote),
      positionFor(11, shortText(11)),
    ],
    selection: texts.map((t, i) => recordFor(i, t)),
    newQuotes: [],
    userTurns: turnsOf(texts),
    willSkip: false,
  });
  assert.ok(frame);
  assert.ok(frame.quotes.includes(headQuote), "補充し直せない複製は退去しない");
  assert.ok(frame.quotes.includes(protectiveText(12)));
  assert.equal(frame.evictedCount, 1, "退去するのは補充可能な複製だけ");
});
