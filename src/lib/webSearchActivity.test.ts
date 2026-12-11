/**
 * Web検索の実使用観測・annotation保持（webSearchActivity.ts）の決定的テスト。
 * 実APIは使わない。Responses APIのstreamingイベント列をフィクスチャとして与える。
 * Run: `npm run test:web-search-activity`.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  carryWebSearchActivityOnMerge,
  createWebSearchActivityTracker,
  encodeWebSearchActivityEnvelope,
  sanitizeWebSearchActivity,
  searchCitationsForDisplay,
  splitStreamEnvelopes,
  streamEnvelopeStart,
  SEARCH_CITATIONS_LABEL,
  WEB_SEARCH_ACTIVITY_DELIMITER,
} from "./webSearchActivity";

const DEBUG_DELIMITER = "\u0000TSUMUGI_DEBUG_ENVELOPE_V1\u0000";

const annotationEvent = (url: string, start: number, end: number, title = "Example") => ({
  type: "response.output_text.annotation.added",
  annotation: { type: "url_citation", url, title, start_index: start, end_index: end },
});

test("tracker: web_search_callとurl_citationを観測し、クエリ本文は保持しない", () => {
  const tracker = createWebSearchActivityTracker();
  tracker.observe({ type: "response.web_search_call.in_progress", item_id: "ws_1" });
  tracker.observe({
    type: "response.output_item.added",
    item: { type: "web_search_call", id: "ws_1", action: { type: "search", query: "個人的な検索クエリ" } },
  });
  tracker.observe({ type: "response.output_text.delta", delta: "本文" });
  tracker.observe(annotationEvent("https://example.com/a", 0, 2));
  tracker.observe({
    type: "response.completed",
    response: { output: [{ type: "web_search_call", id: "ws_1", action: { type: "search", query: "個人的な検索クエリ" } }] },
  });
  const summary = tracker.summary(true);
  assert.equal(summary.execution, "executed");
  assert.equal(summary.executionCount, 1);
  assert.deepEqual(summary.citations, [
    { url: "https://example.com/a", title: "Example", startIndex: 0, endIndex: 2, origin: "provider" },
  ]);
  assert.ok(!JSON.stringify(summary).includes("個人的な検索クエリ"), "query text must not be kept");
});

test("tracker: 完了まで届いて検索が無ければnot-executed、完了前ならunknown", () => {
  const done = createWebSearchActivityTracker();
  done.observe({ type: "response.output_text.delta", delta: "本文" });
  assert.equal(done.summary(true).execution, "not-executed");
  assert.equal(done.summary(true).executionCount, 0);

  const cut = createWebSearchActivityTracker();
  cut.observe({ type: "response.output_text.delta", delta: "本文" });
  assert.equal(cut.summary(false).execution, "unknown");
});

test("tracker: 完了前に検索が観測できていればexecutedを保つ（中断）", () => {
  const tracker = createWebSearchActivityTracker();
  tracker.observe({ type: "response.output_item.done", item: { type: "web_search_call", id: "ws_9" } });
  const summary = tracker.summary(false);
  assert.equal(summary.execution, "executed");
  assert.equal(summary.executionCount, 1);
});

test("tracker: 進捗イベントだけでも実行は観測できるが回数は数え過ぎない", () => {
  const tracker = createWebSearchActivityTracker();
  tracker.observe({ type: "response.web_search_call.searching" });
  tracker.observe({ type: "response.web_search_call.completed" });
  const summary = tracker.summary(true);
  assert.equal(summary.execution, "executed");
  assert.equal(summary.executionCount, 1);
});

test("tracker: annotationだけでも実行観測になる。重複と不正形は落とす", () => {
  const tracker = createWebSearchActivityTracker();
  tracker.observe(annotationEvent("https://example.com/a", 0, 2));
  tracker.observe(annotationEvent("https://example.com/a", 0, 2));
  tracker.observe({ type: "response.output_text.annotation.added", annotation: { type: "file_citation", url: "https://example.com/b" } });
  tracker.observe(annotationEvent("javascript:alert(1)", 0, 2));
  tracker.observe(null);
  tracker.observe({ type: "response.output_text.annotation.added" });
  const summary = tracker.summary(true);
  assert.equal(summary.execution, "executed");
  assert.equal(summary.citations.length, 1);
});

test("tracker: response.completedのoutputからannotationを取りこぼし補完する", () => {
  const tracker = createWebSearchActivityTracker();
  tracker.observe({
    type: "response.completed",
    response: {
      output: [
        { type: "web_search_call", id: "ws_2" },
        {
          type: "message",
          content: [
            {
              type: "output_text",
              text: "本文",
              annotations: [{ type: "url_citation", url: "https://example.com/c", title: "C", start_index: 0, end_index: 2 }],
            },
          ],
        },
      ],
    },
  });
  const summary = tracker.summary(true);
  assert.equal(summary.executionCount, 1);
  assert.equal(summary.citations[0]?.url, "https://example.com/c");
});

test("envelope: 通常応答はバイト同一、activity envelopeは分離できる", () => {
  const plain = "通常の応答です。https://example.com/model-generated";
  assert.deepEqual(splitStreamEnvelopes(plain, DEBUG_DELIMITER), { text: plain, debugTail: "" });
  assert.equal(streamEnvelopeStart(plain, DEBUG_DELIMITER), -1);

  const activity = { execution: "executed" as const, executionCount: 1, citations: [{ url: "https://example.com/a", origin: "provider" as const }] };
  const full = "本文" + encodeWebSearchActivityEnvelope(activity);
  const split = splitStreamEnvelopes(full, DEBUG_DELIMITER);
  assert.equal(split.text, "本文");
  assert.deepEqual(split.activity, activity);
  assert.equal(split.debugTail, "");
  assert.equal(streamEnvelopeStart(full, DEBUG_DELIMITER), 2);
});

test("envelope: debug envelopeと併用しても両方分離できる", () => {
  const activity = { execution: "not-executed" as const, executionCount: 0, citations: [] };
  const full = "本文" + encodeWebSearchActivityEnvelope(activity) + DEBUG_DELIMITER + JSON.stringify({ generationId: "g1" });
  const split = splitStreamEnvelopes(full, DEBUG_DELIMITER);
  assert.equal(split.text, "本文");
  assert.deepEqual(split.activity, activity);
  assert.equal(split.debugTail, DEBUG_DELIMITER + JSON.stringify({ generationId: "g1" }));

  const debugOnly = "本文" + DEBUG_DELIMITER + "{}";
  assert.deepEqual(splitStreamEnvelopes(debugOnly, DEBUG_DELIMITER), { text: "本文", debugTail: DEBUG_DELIMITER + "{}" });
});

test("envelope: 壊れたJSONは表示・保存に混ぜず、activityはunknown（undefined）", () => {
  const full = "本文" + WEB_SEARCH_ACTIVITY_DELIMITER + "{broken";
  const split = splitStreamEnvelopes(full, DEBUG_DELIMITER);
  assert.equal(split.text, "本文");
  assert.equal(split.activity, undefined);
});

test("sanitize: 欠落・不正はundefined（unknown）。上限とhttp/httpsを守る", () => {
  assert.equal(sanitizeWebSearchActivity(undefined), undefined);
  assert.equal(sanitizeWebSearchActivity(null), undefined);
  assert.equal(sanitizeWebSearchActivity({ execution: "searched" }), undefined);
  const many = {
    execution: "executed",
    executionCount: 2,
    citations: Array.from({ length: 30 }, (_, i) => ({ url: `https://example.com/${i}`, origin: "provider" })),
  };
  assert.equal(sanitizeWebSearchActivity(many)?.citations.length, 20);
  const mixed = sanitizeWebSearchActivity({
    execution: "unknown",
    executionCount: -1,
    citations: [{ url: "ftp://example.com/x" }, { url: "https://example.com/ok", title: "x".repeat(400) }],
  });
  assert.equal(mixed?.execution, "unknown");
  assert.equal(mixed?.executionCount, 0);
  assert.equal(mixed?.citations.length, 1);
  assert.equal(mixed?.citations[0]?.title?.length, 300);
});

test("保存往復: JSON往復で保持され、欄が失われればunknown（未実行とは扱わない）", () => {
  const turn = {
    role: "ai",
    content: "本文",
    webSearchActivity: {
      execution: "executed",
      executionCount: 1,
      citations: [{ url: "https://example.com/a", title: "A", origin: "provider" }],
    },
  };
  const restored = JSON.parse(JSON.stringify(turn)) as typeof turn;
  assert.deepEqual(sanitizeWebSearchActivity(restored.webSearchActivity), turn.webSearchActivity);
  // Markdown往復・復元で欄が失われた形
  const { webSearchActivity: _dropped, ...withoutActivity } = turn;
  assert.equal(sanitizeWebSearchActivity((withoutActivity as { webSearchActivity?: unknown }).webSearchActivity), undefined);
});

test("表示: プロバイダー出典だけを出し、保証を主張する文言を使わない", () => {
  assert.equal(searchCitationsForDisplay(undefined), null);
  assert.equal(searchCitationsForDisplay({ execution: "executed", executionCount: 1, citations: [] }), null);
  assert.equal(searchCitationsForDisplay({ execution: "not-executed", executionCount: 0, citations: [] }), null);
  const citations = [{ url: "https://example.com/a", origin: "provider" as const }];
  assert.deepEqual(searchCitationsForDisplay({ execution: "executed", executionCount: 1, citations }), citations);
  assert.ok(!/確認済み|正しい|保証|検証済み/.test(SEARCH_CITATIONS_LABEL));
});

test("envelope: チャンク境界が区切りの途中でも断片は表示に混ざらない", () => {
  const activity = { execution: "executed" as const, executionCount: 1, citations: [{ url: "https://example.com/a", origin: "provider" as const }] };
  const full = "本文です。" + encodeWebSearchActivityEnvelope(activity) + DEBUG_DELIMITER + "{}";
  // 全ての分割位置で、表示側（ChatScreenと同じ切り捨て）に区切り断片が残らない
  for (let cut = 1; cut < full.length; cut++) {
    const received = full.slice(0, cut);
    const idx = streamEnvelopeStart(received, DEBUG_DELIMITER);
    const shown = idx === -1 ? received : received.slice(0, idx);
    assert.ok(!shown.includes("\u0000"), `cut=${cut} shown must not contain separator fragment`);
    assert.ok("本文です。".startsWith(shown) || shown === "本文です。", `cut=${cut} shown=${JSON.stringify(shown)}`);
  }
  // 区切り前半だけ届いた形（再現形状）
  const partial = "本文です。" + "\u0000TSUMUGI_WEB";
  assert.equal(streamEnvelopeStart(partial, DEBUG_DELIMITER), "本文です。".length);
  const partialDebug = "本文です。" + "\u0000TSUMUGI_DEBUG_ENV";
  assert.equal(streamEnvelopeStart(partialDebug, DEBUG_DELIMITER), "本文です。".length);
  // debug無効時はdebug区切りの断片を保留しない（activity区切りだけが対象）
  assert.equal(streamEnvelopeStart("本文" + "\u0000TSUMUGI_DEBUG", ""), -1);
  // 通常本文は保留されない
  assert.equal(streamEnvelopeStart("通常の応答です。", DEBUG_DELIMITER), -1);
});

test("envelope: 区切り途中で中断しても保存本文に断片が残らない", () => {
  // ChatScreenの中断経路の形：表示済み本文（shownText）がそのまま保存本文になる
  const chunks = ["本文です。", "\u0000TSUMUGI_WEB"];
  let full = "";
  let shownText = "";
  for (const chunk of chunks) {
    full += chunk;
    const idx = streamEnvelopeStart(full, DEBUG_DELIMITER);
    shownText = idx === -1 ? full : full.slice(0, idx);
  }
  // ここでread失敗→中断。保存されるのはshownText
  assert.equal(shownText, "本文です。");
  assert.ok(!shownText.includes("\u0000"));
});

test("表示・引き継ぎ: 保存済みの壊れた値は検証を通し、本文編集で失効する", () => {
  const broken = { execution: "executed", executionCount: 1, citations: [{ url: "javascript:alert(1)" }, { url: "https://example.com/ok" }] } as never;
  assert.deepEqual(searchCitationsForDisplay(broken), [{ url: "https://example.com/ok", origin: "provider" }]);
  assert.equal(searchCitationsForDisplay({ execution: "bogus", citations: [{ url: "https://example.com/a" }] } as never), null);

  const saved = { execution: "executed", executionCount: 1, citations: [{ url: "https://example.com/a", origin: "provider" }] };
  assert.deepEqual(carryWebSearchActivityOnMerge(saved, true), saved);
  assert.equal(carryWebSearchActivityOnMerge(saved, false), undefined);
  assert.equal(carryWebSearchActivityOnMerge({ execution: "bogus" }, true), undefined);
  assert.equal(carryWebSearchActivityOnMerge(undefined, true), undefined);
});

test("envelope: 記録ペイロード区切りの部分一致も表示から保留する（組み合わせ中断）", () => {
  const recordDelimiter = "\u0000TSUMUGI_RECORD_PAYLOAD_V1\u0000";
  const partial = "記録しました。" + "\u0000TSUMUGI_RECORD_PAYL";
  assert.equal(
    streamEnvelopeStart(partial, DEBUG_DELIMITER, [recordDelimiter]),
    "記録しました。".length,
  );
  const full = "記録しました。" + recordDelimiter + "{\"version\":1}";
  assert.equal(
    streamEnvelopeStart(full, DEBUG_DELIMITER, [recordDelimiter]),
    "記録しました。".length,
  );
});
