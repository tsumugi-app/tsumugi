import test from "node:test";
import assert from "node:assert/strict";
import {
  AUTO_CAPTURE_DAY_MS, AUTO_CAPTURE_QUIET_MS, AUTO_CAPTURE_WAIT_MS, beginAutoCaptureAttempt, classifyAutoCaptureFailure, emptyAutoCaptureState, finishAutoCaptureAttempt, heldOnlyWith, maySendConversationTo,
  isStopped, isThinConversation, parseAutoCaptureSettings, parseAutoCaptureState, planAutoCaptureBatch, selectAutoCaptureTargets, summarizeAutoCapture, withChatProvider, type AutoCaptureSettings,
} from "./autoCapturePolicy";
import { chatProvidersAfterAdopting } from "./chatProviderRecord";
import type { Conversation } from "./types";

const NOW = Date.parse("2026-11-04T12:00:00Z");
const ON: AutoCaptureSettings = { enabled: true, allowOtherProviders: true };
const conv = (id: string, agoMs = AUTO_CAPTURE_QUIET_MS, extra: Partial<Conversation> = {}) => ({
  id, status: "active", updatedAt: new Date(NOW - agoMs).toISOString(),
  turns: [{ role: "user", content: "架空", timestamp: "t" }, { role: "ai", content: "架空の返答", timestamp: "t" }], memoryObjectIds: [], ...extra,
}) as unknown as Conversation;
const ids = (list: Conversation[]) => list.map((c) => c.id);
const select = (list: Conversation[], state = emptyAutoCaptureState(), settings = ON, manual = false, memory: Set<string> = new Set()) => ids(selectAutoCaptureTargets(list, memory, state, settings, NOW, "gemini", manual));

test("off until the user says otherwise, whatever is stored", () => {
  for (const raw of [undefined, "", "not json", "null", "{}", '{"enabled":"true"}']) assert.deepEqual(parseAutoCaptureSettings(raw), { enabled: false, allowOtherProviders: false });
  assert.equal(parseAutoCaptureSettings('{"enabled":true}').enabled, true);
  assert.deepEqual(parseAutoCaptureState("broken"), emptyAutoCaptureState());
});

test("30 minutes without an update, and no upper age limit", () => {
  assert.deepEqual(select([conv("now", 0), conv("just-under", AUTO_CAPTURE_QUIET_MS - 1), conv("exact"), conv("years", AUTO_CAPTURE_DAY_MS * 1000)]), ["years", "exact"]);
});

test("not sent: already captured, already has a Memory, no user words, no AI reply, blank reply only, ends in a cut reply", () => {
  const list = [
    conv("captured", undefined, { status: "captured" }),
    conv("has-memory"),
    conv("no-reply", undefined, { turns: [{ role: "user", content: "架空", timestamp: "t" }] }),
    conv("blank", undefined, { turns: [{ role: "user", content: "架空", timestamp: "t" }, { role: "ai", content: "  \n", timestamp: "t" }] }),
    conv("no-user", undefined, { turns: [{ role: "ai", content: "架空", timestamp: "t" }] }),
    conv("cut", undefined, { turns: [{ role: "user", content: "架空", timestamp: "t" }, { role: "ai", content: "架空", timestamp: "t", interrupted: true }] }),
  ];
  assert.deepEqual(select(list, undefined, ON, false, new Set(["has-memory"])), []);
});

test("another AI, or no record of which AI, needs the permission", () => {
  const list = [conv("gemini", undefined, { chatProviders: ["gemini"] }), conv("openai", undefined, { chatProviders: ["openai"] }), conv("mixed", undefined, { chatProviders: ["gemini", "openai"] }), conv("unknown")];
  assert.deepEqual(select(list, undefined, { enabled: true, allowOtherProviders: false }), ["gemini"]);
  assert.equal(select(list).length, 4);
  const fresh = conv("x", undefined, { turns: [] });
  assert.equal(heldOnlyWith(withChatProvider(withChatProvider(fresh, "gemini"), "gemini"), "gemini"), true);
  assert.deepEqual(withChatProvider(withChatProvider(fresh, "gemini"), "openai").chatProviders, ["gemini", "openai"]);
  const asked = { ...fresh, chatProviders: [], turns: conv("asked").turns };
  assert.deepEqual(withChatProvider(asked, "gemini").chatProviders, ["gemini"], "a new conversation's first turn may be a past question");
  assert.equal(heldOnlyWith(asked, "gemini"), false, "no AI on record yet");
  assert.deepEqual(withChatProvider(asked, "openai").chatProviders, ["openai"]);
  const resumed = withChatProvider(conv("old"), "gemini");
  assert.deepEqual(resumed.chatProviders, ["unknown", "gemini"], "an old conversation that goes on with Gemini is still unknown");
  assert.equal(heldOnlyWith(resumed, "gemini"), false);
});

test("own key has no daily limit; provided key stops at 20 in 24 hours, older ones no longer count", () => {
  let own = emptyAutoCaptureState();
  for (let i = 0; i < 30; i++) own = beginAutoCaptureAttempt(own, `a${i}`, NOW - 1000);
  assert.deepEqual(select([conv("next")], own), ["next"], "own key: unlimited");
  let provided = emptyAutoCaptureState();
  for (let i = 0; i < 20; i++) provided = beginAutoCaptureAttempt(provided, `p${i}`, NOW - 1000, false, "provided");
  const selectProvided = (state = provided, manual = false) => ids(selectAutoCaptureTargets([conv("next")], new Set(), state, ON, NOW, "gemini", manual, "provided"));
  assert.deepEqual(selectProvided(), []);
  assert.deepEqual(selectProvided(provided, true), [], "the manual batch is held by the same cap");
  assert.deepEqual(selectProvided({ ...provided, providedRuns: (provided.providedRuns ?? []).map(() => new Date(NOW - AUTO_CAPTURE_DAY_MS).toISOString()) }), ["next"]);
  assert.deepEqual(ids(selectAutoCaptureTargets([conv("next")], new Set(), provided, ON, NOW, "gemini", false, "none")), [], "no key at all sends nothing");
});

test("thin conversations batch first (at most 5), a thick one waiting over a week goes before them", () => {
  const thick = (id: string, ago: number) => conv(id, ago, { turns: [
    { role: "user", content: "あ".repeat(600), timestamp: "t" }, { role: "ai", content: "返答", timestamp: "t" },
  ] });
  assert.equal(isThinConversation(conv("thin")), true);
  assert.equal(isThinConversation(thick("thick", AUTO_CAPTURE_QUIET_MS)), false);
  const list = [thick("thick", AUTO_CAPTURE_DAY_MS), ...Array.from({ length: 7 }, (_, i) => conv(`thin${i}`, AUTO_CAPTURE_QUIET_MS * (i + 1)))];
  assert.deepEqual(ids(planAutoCaptureBatch(list, NOW, 5)), ["thin0", "thin1", "thin2", "thin3", "thin4"]);
  const starved = [thick("thick", AUTO_CAPTURE_DAY_MS * 8), conv("thin")];
  assert.deepEqual(ids(planAutoCaptureBatch(starved, NOW, 5)), ["thick", "thin"]);
});

test("never tried first and oldest first, so a failing conversation does not hold back the others", () => {
  const list = [conv("failed-oldest", AUTO_CAPTURE_DAY_MS * 9), conv("new"), conv("old", AUTO_CAPTURE_DAY_MS)];
  const failed = finishAutoCaptureAttempt(beginAutoCaptureAttempt(emptyAutoCaptureState(), "failed-oldest", NOW - AUTO_CAPTURE_WAIT_MS), emptyAutoCaptureState(), "failed-oldest", "http");
  assert.deepEqual(select(list, failed), ["old", "new", "failed-oldest"]);
});

test("after an HTTP failure it waits; after a dropped connection or a closed app it goes at the next start; a refused key costs no attempt", () => {
  const empty = emptyAutoCaptureState();
  const started = beginAutoCaptureAttempt(empty, "c", NOW);
  assert.equal(started.recentRuns.length, 1);
  assert.deepEqual(select([conv("c")], started), ["c"], "closed during the call");
  assert.deepEqual(select([conv("c")], finishAutoCaptureAttempt(started, empty, "c", "network")), ["c"]);
  for (const r of ["http", "all-dropped", "save-failed"] as const) assert.deepEqual(select([conv("c")], finishAutoCaptureAttempt(started, empty, "c", r)), []);
  for (const r of ["key", "changed", "cancelled"] as const) {
    assert.equal(finishAutoCaptureAttempt(started, empty, "c", r).conversations.c, undefined);
    assert.equal(finishAutoCaptureAttempt(started, empty, "c", r).recentRuns.length, 1, "the request was made");
    assert.deepEqual(finishAutoCaptureAttempt(started, empty, "c", r, false), empty, "no request was made");
  }
  for (const r of ["saved", "empty", "deleted", "already"] as const) assert.equal(finishAutoCaptureAttempt(started, empty, "c", r).conversations.c, undefined);
});

test("3 attempts, then only the manual batch, which allows 3 more and covers waiting ones too", () => {
  let state = emptyAutoCaptureState();
  for (let i = 0; i < 3; i++) state = finishAutoCaptureAttempt(beginAutoCaptureAttempt(state, "c", NOW), state, "c", "network");
  assert.ok(isStopped(state, "c"));
  assert.deepEqual(select([conv("c"), conv("other")], state), ["other"]);
  assert.deepEqual(select([conv("c"), conv("other")], state, ON, true), ["other", "c"], "manual covers waiting and stopped; never-tried first");
  const again = beginAutoCaptureAttempt(state, "c", NOW, true);
  assert.equal(again.conversations.c.attempts, 1);
  const full = { ...state, recentRuns: Array(99).fill(new Date(NOW).toISOString()) };
  assert.deepEqual(select([conv("c")], full, ON, true), ["c"], "on the own key an explicit press has no daily limit");
});

test("failures are told apart", () => {
  const http = (status: number) => Object.assign(new Error("x"), { name: "CaptureRequestError", status });
  for (const s of [400, 401, 403]) assert.equal(classifyAutoCaptureFailure(http(s), false), "key");
  for (const s of [429, 500, 503]) assert.equal(classifyAutoCaptureFailure(http(s), false), "http");
  assert.equal(classifyAutoCaptureFailure(Object.assign(new Error("x"), { name: "NoUserKeyError" }), false), "key");
  assert.equal(classifyAutoCaptureFailure(new TypeError("network"), false), "network");
  assert.equal(classifyAutoCaptureFailure(Object.assign(new Error("x"), { name: "AbortError" }), false), "network");
  assert.equal(classifyAutoCaptureFailure(Object.assign(new Error("x"), { name: "AbortError" }), true), "cancelled");
  assert.equal(classifyAutoCaptureFailure(Object.assign(new Error("x"), { name: "TombstonedRecordError" }), false), "deleted");
  assert.equal(classifyAutoCaptureFailure(new Error("indexeddb"), false), "save-failed");
});

test("the summary counts what waits, what needs permission and what stopped", () => {
  let state = emptyAutoCaptureState();
  for (let i = 0; i < 3; i++) state = beginAutoCaptureAttempt(state, "stopped", NOW);
  const list = [conv("stopped", undefined, { chatProviders: ["gemini"] }), conv("ok", undefined, { chatProviders: ["gemini"] }), conv("unknown")];
  assert.deepEqual(summarizeAutoCapture(list, new Set(), state, { enabled: true, allowOtherProviders: false }, "gemini"), { waiting: 1, stopped: 1, needsPermission: 1, heldForMemory: 0 });
});

test("a conversation that refers to Memories is not sent, automatically or by the manual retry, whether or not they are found", () => {
  const refers = conv("refers", undefined, { memoryObjectIds: ["memory-of-it"] });
  assert.deepEqual(select([refers, conv("free")]), ["free"]);
  let state = emptyAutoCaptureState();
  for (let i = 0; i < 3; i++) state = beginAutoCaptureAttempt(state, "refers", NOW);
  assert.deepEqual(select([refers], state, ON, true), [], "not by the manual retry either");
});

test("the summary keeps a conversation whose Memories are missing apart: not waiting, not stopped, not finished", () => {
  const settings = { enabled: true, allowOtherProviders: true };
  const missing = conv("missing", undefined, { memoryObjectIds: ["gone"] });
  assert.deepEqual(summarizeAutoCapture([missing, conv("free")], new Set(), emptyAutoCaptureState(), settings, "gemini", new Set()), { waiting: 1, stopped: 0, needsPermission: 0, heldForMemory: 1 });
  assert.deepEqual(summarizeAutoCapture([missing], new Set(), emptyAutoCaptureState(), settings, "gemini", new Set(["gone"])), { waiting: 0, stopped: 0, needsPermission: 0, heldForMemory: 0 }, "found, under another or no conversationId: nothing is missing");
  assert.deepEqual(summarizeAutoCapture([missing], new Set(["missing"]), emptyAutoCaptureState(), settings, "gemini", new Set()), { waiting: 0, stopped: 0, needsPermission: 0, heldForMemory: 0 }, "it has a Memory");
});

test("adopting a Vault version: the record of the AI stays only while the words are the same", () => {
  const turns = conv("x").turns;
  const other = [turns[0], { ...turns[1], content: "架空の別の返答" }];
  assert.deepEqual(chatProvidersAfterAdopting({ turns, chatProviders: ["gemini"] }, turns.map((t) => ({ ...t }))), ["gemini"], "same words: nothing lost");
  assert.deepEqual(chatProvidersAfterAdopting({ turns, chatProviders: ["gemini"] }, other), ["gemini", "unknown"], "other words: no longer known");
  assert.deepEqual(chatProvidersAfterAdopting({ turns, chatProviders: ["gemini"] }, [...turns, turns[0]]), ["gemini", "unknown"], "more words: no longer known");
  assert.deepEqual(chatProvidersAfterAdopting({ turns: [], chatProviders: [] }, turns), ["unknown"], "a new record taking in words from elsewhere");
  assert.equal(chatProvidersAfterAdopting({ turns, chatProviders: undefined }, other), undefined, "already unknown");
  assert.deepEqual(chatProvidersAfterAdopting({ turns, chatProviders: ["gemini", "unknown"] }, other), ["gemini", "unknown"]);
  assert.equal(heldOnlyWith({ ...conv("y"), chatProviders: chatProvidersAfterAdopting({ turns, chatProviders: ["gemini"] }, other) } as Conversation, "gemini"), false);
});

test("the chosen AI decides: a conversation held only with it may go there; one held with another AI, partly or with no record, needs the permission", () => {
  const held = (...p: string[]) => ({ ...conv("x"), chatProviders: p } as Conversation);
  const off = { allowOtherProviders: false }, on = { allowOtherProviders: true };
  assert.equal(maySendConversationTo(held("openai"), "openai", off), true);
  assert.equal(maySendConversationTo(held("openai", "openai"), "openai", off), true);
  assert.equal(maySendConversationTo(held("openai"), "gemini", off), false, "made with OpenAI, Gemini chosen now: not without the permission");
  assert.equal(maySendConversationTo(held("gemini"), "openai", off), false, "made with Gemini, OpenAI chosen now");
  assert.equal(maySendConversationTo(held("gemini", "openai"), "openai", off), false, "switched during the conversation");
  assert.equal(maySendConversationTo(held(), "openai", off), false, "no AI on record");
  assert.equal(maySendConversationTo({ ...conv("x"), chatProviders: undefined } as Conversation, "gemini", off), false, "an earlier conversation with no record");
  assert.equal(maySendConversationTo(held("gemini", "openai"), "openai", on), true, "the user's permission");
  const list = [{ ...held("openai"), id: "o" }, { ...held("gemini"), id: "g" }] as Conversation[];
  const strict: AutoCaptureSettings = { enabled: true, allowOtherProviders: false };
  assert.deepEqual(ids(selectAutoCaptureTargets(list, new Set(), emptyAutoCaptureState(), strict, NOW, "openai")), ["o"]);
  assert.deepEqual(ids(selectAutoCaptureTargets(list, new Set(), emptyAutoCaptureState(), strict, NOW, "gemini")), ["g"]);
  assert.deepEqual(summarizeAutoCapture(list, new Set(), emptyAutoCaptureState(), strict, "openai"), { waiting: 1, stopped: 0, needsPermission: 1, heldForMemory: 0 });
  assert.deepEqual(ids(selectAutoCaptureTargets(list, new Set(), emptyAutoCaptureState(), ON, NOW, "openai")).sort(), ["g", "o"], "with the permission");
});
test("a run stopped because the chosen AI changed costs nothing and uses up no attempt", () => {
  assert.equal(classifyAutoCaptureFailure(Object.assign(new Error("x"), { name: "AiSelectionChangedError" }), false), "key");
});
