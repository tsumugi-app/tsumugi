/**
 * Web検索の実使用観測・annotation保持（webSearchActivity.ts）の決定的テスト。
 * 実APIは使わない。Responses APIのstreamingイベント列をフィクスチャとして与える。
 * Run: `npm run test:web-search-activity`.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  carryWebSearchActivityOnMerge,
  classifySearchObservation,
  synthesizeSearchObservation,
  createWebSearchActivityTracker,
  encodeWebSearchActivityEnvelope,
  sanitizeWebSearchActivity,
  searchCitationsForDisplay,
  shouldShowSearchCitationList,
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

test("表示: 本文に引用リンクがあれば末尾一覧は出さず、無ければ出す", () => {
  const citations = [{ url: "https://example.com/a", origin: "provider" as const, title: "A" }];
  const activity = { execution: "executed" as const, executionCount: 1, citations };
  // 本文にリンクあり（utm付きでも）→ 一覧なし
  assert.equal(shouldShowSearchCitationList("おすすめです。([example.com](https://example.com/a?utm_source=openai))", activity), null);
  assert.equal(shouldShowSearchCitationList("https://example.com/a を見て", activity), null);
  // 本文にリンクなし → 一覧が唯一の出典表示として出る
  assert.deepEqual(shouldShowSearchCitationList("おすすめです。営業時間は7時からです。", activity), citations);
  // 出典自体が無い → 出さない
  assert.equal(shouldShowSearchCitationList("おすすめです。", undefined), null);
  // 前方一致の別ページ・別クエリでは一覧を消さない（Codex P2, PR #132）
  const queryCitations = [{ url: "https://example.com/article?id=123", origin: "provider" as const, title: "A" }];
  const queryActivity = { execution: "executed" as const, executionCount: 1, citations: queryCitations };
  assert.deepEqual(shouldShowSearchCitationList("[x](https://example.com/article?id=456)", queryActivity), queryCitations);
  assert.deepEqual(shouldShowSearchCitationList("[x](https://example.com/article-other)", queryActivity), queryCitations);
  assert.equal(shouldShowSearchCitationList("[x](https://example.com/article?id=123&utm_source=openai)", queryActivity), null);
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

// --- 検索観測D（2026-12-14）: 状態分類・成否・結果取得の決定的テスト ---

test("tracker D: web_search_callのstatusとsources件数から成否・結果取得を観測する（URL/クエリは保持しない）", () => {
  const tracker = createWebSearchActivityTracker();
  tracker.observe({
    type: "response.output_item.done",
    item: {
      type: "web_search_call",
      id: "ws_1",
      status: "completed",
      action: { type: "search", query: "個人的な検索クエリ", sources: [{ url: "https://example.com/x" }, { url: "https://example.com/y" }] },
    },
  });
  const summary = tracker.summary(true);
  assert.equal(summary.outcome, "succeeded");
  assert.equal(summary.resultsObtained, true);
  assert.equal(summary.sourceCount, 2);
  assert.ok(!JSON.stringify(summary).includes("個人的な検索クエリ"));
  assert.ok(!JSON.stringify(summary).includes("example.com/x"), "source URLs are counted, not kept");
});

test("tracker D: 失敗statusとresponse.failedはfailed、出典なし・sources未観測は結果unknown", () => {
  const failed = createWebSearchActivityTracker();
  failed.observe({ type: "response.output_item.done", item: { type: "web_search_call", id: "ws_2", status: "failed" } });
  assert.equal(failed.summary(false).outcome, "failed");

  const noSources = createWebSearchActivityTracker();
  noSources.observe({ type: "response.web_search_call.completed" });
  const summary = noSources.summary(true);
  assert.equal(summary.outcome, "succeeded");
  assert.equal(summary.resultsObtained, "unknown", "no citations does not prove no results");
});

test("classify D: 対象外／未付与／付与済み未使用／失敗／結果と出典の各状態を区別する", () => {
  assert.equal(classifySearchObservation({ webSearchRequested: false }).state, "out-of-scope");
  assert.equal(
    classifySearchObservation({ webSearchRequested: false, activity: synthesizeSearchObservation({ scope: "detector", toolAttached: false }) }).state,
    "tool-not-attached"
  );
  assert.equal(
    classifySearchObservation({
      webSearchRequested: true,
      activity: { execution: "not-executed", executionCount: 0, citations: [], scope: "detector", toolAttached: true },
    }).state,
    "attached-unused"
  );
  assert.equal(
    classifySearchObservation({
      webSearchRequested: true,
      activity: { execution: "executed", executionCount: 1, citations: [], scope: "continuity", toolAttached: true, outcome: "failed" },
    }).state,
    "executed-failed"
  );
  const attached = classifySearchObservation({
    webSearchRequested: true,
    activity: {
      execution: "executed",
      executionCount: 1,
      citations: [{ url: "https://example.com/a", origin: "provider" }],
      scope: "detector",
      toolAttached: true,
      outcome: "succeeded",
      resultsObtained: true,
    },
  });
  assert.equal(attached.state, "executed-results-obtained-sources-attached");
  assert.equal(attached.resultUse, "sources-attached");
  const obtainedNoSources = classifySearchObservation({
    webSearchRequested: true,
    activity: { execution: "executed", executionCount: 1, citations: [], scope: "detector", toolAttached: true, outcome: "succeeded", resultsObtained: true, sourceCount: 3 },
  });
  assert.equal(obtainedNoSources.state, "executed-results-obtained-no-sources");
  // 観測が無い検索可能ターンは未使用と断定しない
  assert.equal(classifySearchObservation({ webSearchRequested: true }).state, "unknown");
  assert.equal(
    classifySearchObservation({ webSearchRequested: true, activity: synthesizeSearchObservation({ scope: "detector", toolAttached: true }) }).state,
    "unknown"
  );
});

test("sanitize D: 列挙・真偽・件数だけを通し、本文・クエリ等の未知キーは落とす", () => {
  const sanitized = sanitizeWebSearchActivity({
    execution: "executed",
    executionCount: 1,
    citations: [],
    scope: "detector",
    toolAttached: true,
    outcome: "succeeded",
    resultsObtained: true,
    sourceCount: 2,
    query: "個人的な検索クエリ",
    content: "会話本文",
    scope2: "detector",
  });
  assert.deepEqual(sanitized, {
    execution: "executed",
    executionCount: 1,
    citations: [],
    scope: "detector",
    toolAttached: true,
    outcome: "succeeded",
    resultsObtained: true,
    sourceCount: 2,
  });
  const invalid = sanitizeWebSearchActivity({
    execution: "executed",
    executionCount: 1,
    citations: [],
    scope: "bogus",
    outcome: "maybe",
    resultsObtained: "yes",
    sourceCount: -1,
  });
  assert.deepEqual(invalid, { execution: "executed", executionCount: 1, citations: [] });
});

test("文面A: 信頼核の適用範囲（5分類）とおすすめ検索・強い指示の出口限定がrouteに固定されている", async () => {
  const { readFileSync } = await import("node:fs");
  const route = readFileSync("src/app/api/chat/route.ts", "utf8");
  // 個人事実の根拠規則が一般知識・検索確認済み外部情報を抑制しないこと
  // （適用範囲の文面は信頼コア reorgCandidatePrompt.ts に一本化されている）
  const trustCore = readFileSync("src/lib/reorgCandidatePrompt.ts", "utf8");
  assert.ok(trustCore.includes("この制限は個人事実の根拠についてだけで"));
  assert.ok(trustCore.includes("今回Web検索で確認した外部情報（確認できた範囲・出典の確かさの範囲で）"));
  assert.ok(trustCore.includes("一般知識") && trustCore.includes("は禁じません"));
  // おすすめ・候補提示が必ず使う列挙に入っていること
  assert.ok(route.includes("おすすめ・候補提示を求める質問"));
  // 「確認できなかった」は検索実行後の出口であり、未検索の回避に使えないこと
  assert.ok(route.includes("検索を行ったうえで確認できない情報は一般知識で補完せず"));
  assert.ok(route.includes("検索せずに「確認できていない」と述べて回答を回避しないこと"));
  // tool_choice強制は入れていないこと
  assert.ok(!route.includes("tool_choice"));
});

test("tracker D: 進捗イベント後にresponse.failedが来たら成功ではなくfailed（Codex P2回帰）", () => {
  const tracker = createWebSearchActivityTracker();
  tracker.observe({ type: "response.web_search_call.in_progress" });
  tracker.observe({ type: "response.web_search_call.searching" });
  tracker.observe({ type: "response.failed" });
  const summary = tracker.summary(false);
  assert.equal(summary.execution, "executed");
  assert.equal(summary.outcome, "failed");
  const progressOnly = createWebSearchActivityTracker();
  progressOnly.observe({ type: "response.web_search_call.searching" });
  assert.equal(progressOnly.summary(false).outcome, "unknown", "progress alone is not completion");
});
