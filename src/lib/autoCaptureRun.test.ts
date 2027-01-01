import test from "node:test";
import assert from "node:assert/strict";
import { AUTO_CAPTURE_QUIET_MS, emptyAutoCaptureState, type AutoCaptureResult, type AutoCaptureState } from "./autoCapturePolicy";
import { runAutoCapture, type AutoCaptureDeps } from "./autoCaptureRun";
import type { Conversation } from "./types";

const NOW = Date.parse("2026-11-04T12:00:00Z");
const conv = (id: string, ago = AUTO_CAPTURE_QUIET_MS) => ({
  id, status: "active", updatedAt: new Date(NOW - ago).toISOString(), memoryObjectIds: [], chatProviders: ["gemini"],
  turns: [{ role: "user", content: "架空", timestamp: "t" }, { role: "ai", content: "架空の返答", timestamp: "t" }],
}) as unknown as Conversation;

function setup(list: Conversation[], over: Partial<AutoCaptureDeps> = {}, result: () => AutoCaptureResult | Promise<AutoCaptureResult> = () => "saved") {
  const seen = { captured: [] as string[], statesAtCall: [] as AutoCaptureState[], state: emptyAutoCaptureState() };
  const deps: AutoCaptureDeps = {
    loadSettings: async () => ({ enabled: true, allowOtherProviders: false }),
    selectedProvider: async () => "gemini",
    hasUserKey: async () => true,
    online: () => true,
    blocked: () => false,
    withRunLock: async (fn) => fn(),
    readConversations: async () => list,
    readConversation: async (id) => list.find((c) => c.id === id),
    conversationsWithMemory: async () => new Set(),
    readState: async () => seen.state,
    writeState: async (s) => { seen.state = s; },
    ifConversationFree: async (_id, fn) => ({ ran: true, value: await fn() }),
    vaultFileUnchanged: async () => true,
    capture: async (c, _signal, onRequestSent) => { onRequestSent(); seen.captured.push(c.id); seen.statesAtCall.push(seen.state); return result(); },
    now: () => NOW,
    ...over,
  };
  return { deps, seen };
}

test("own key: every waiting conversation in one run; the attempt is on record before the AI is called and gone after a success", async () => {
  const { deps, seen } = setup([conv("a", AUTO_CAPTURE_QUIET_MS * 2), conv("b")]);
  assert.equal(await runAutoCapture(deps), "saved");
  assert.deepEqual(seen.captured, ["a", "b"]);
  assert.equal(seen.statesAtCall[0].conversations.a.lastKind, "started");
  assert.equal(seen.state.conversations.a, undefined);
  assert.equal(seen.state.recentRuns.length, 2);
  assert.deepEqual(seen.state.providedRuns, [], "own-key runs never count toward the provided-key cap");
});

test("no AI call while off, without a user key, offline, blocked, or in another tab's run", async () => {
  for (const [over, expected] of [
    [{ loadSettings: async () => ({ enabled: false, allowOtherProviders: true }) }, "off"],
    [{ hasUserKey: async () => false }, "no-key"],
    [{ online: () => false }, "offline"],
    [{ blocked: () => true }, "blocked-recovery"],
    [{ withRunLock: async () => null }, "blocked-running"],
  ] as const) {
    const { deps, seen } = setup([conv("a")], over as Partial<AutoCaptureDeps>);
    assert.equal(await runAutoCapture(deps), expected);
    assert.deepEqual(seen.captured, []);
    assert.deepEqual(seen.state, emptyAutoCaptureState());
  }
});

test("a conversation open in another tab is passed over for the next one, with nothing recorded for it", async () => {
  const { deps, seen } = setup([conv("open", AUTO_CAPTURE_QUIET_MS * 2), conv("free")], {
    ifConversationFree: async (id, fn) => (id === "open" ? { ran: false } : { ran: true, value: await fn() }),
  });
  assert.equal(await runAutoCapture(deps), "saved");
  assert.deepEqual(seen.captured, ["free"]);
});

test("decided again on what is stored after the locks: changed in between means no AI call", async () => {
  const { deps, seen } = setup([conv("a")], { readConversation: async () => ({ ...conv("a"), status: "captured" }) as Conversation });
  assert.equal(await runAutoCapture(deps), "nothing");
  assert.deepEqual(seen.captured, []);
  const second = setup([conv("a")], { conversationsWithMemory: (() => { let n = 0; return async () => (n++ === 0 ? new Set<string>() : new Set(["a"])); })() });
  assert.equal(await runAutoCapture(second.deps), "nothing");
  assert.deepEqual(second.seen.captured, []);
});

test("a key/network/http/save/cancel failure stops the run; other results move to the next conversation", async () => {
  for (const result of ["key", "cancelled", "network", "http", "save-failed"] as const) {
    const { deps, seen } = setup([conv("a", AUTO_CAPTURE_QUIET_MS * 2), conv("b")], {}, () => result);
    assert.equal(await runAutoCapture(deps), result);
    assert.deepEqual(seen.captured, ["a"], result);
    assert.equal(seen.state.recentRuns.length, 1, result);
  }
  for (const result of ["changed", "already", "all-dropped", "empty", "deleted", "saved"] as const) {
    const { deps, seen } = setup([conv("a", AUTO_CAPTURE_QUIET_MS * 2), conv("b")], {}, () => result);
    assert.equal(await runAutoCapture(deps), result);
    assert.deepEqual(seen.captured, ["a", "b"], result);
    assert.equal(seen.state.recentRuns.length, 2, result);
  }
});

test("a thrown away result uses no attempt of the conversation, and the words go at the next start", async () => {
  const { deps, seen } = setup([conv("a")], {}, () => "changed");
  await runAutoCapture(deps);
  assert.equal(seen.state.conversations.a, undefined);
  await runAutoCapture(deps);
  assert.deepEqual(seen.captured, ["a", "a"]);
  assert.equal(seen.state.recentRuns.length, 2);
});

test("the key is gone by the time of the request: nothing was sent, nothing is counted, and the run ends", async () => {
  const { deps, seen } = setup([conv("a", AUTO_CAPTURE_QUIET_MS * 2), conv("b")], {
    capture: async (c) => { seen.captured.push(c.id); throw Object.assign(new Error("x"), { name: "NoUserKeyError" }); },
  });
  assert.equal(await runAutoCapture(deps), "key");
  assert.deepEqual(seen.captured, ["a"]);
  assert.deepEqual(seen.state, emptyAutoCaptureState());
});

test("provided key: 5 per run and 20 per 24 hours, thrown away ones included; then daily-limit and nothing is sent", async () => {
  const list = Array.from({ length: 25 }, (_, i) => conv(`c${i}`, AUTO_CAPTURE_QUIET_MS * (30 - i)));
  const { deps, seen } = setup(list, { hasUserKey: async () => false, keyKind: async () => "provided" });
  assert.equal(await runAutoCapture(deps), "saved");
  assert.equal(seen.captured.length, 5, "one start handles at most 5 on the provided key");
  for (let i = 0; i < 3; i++) await runAutoCapture(deps);
  assert.equal(seen.captured.length, 20);
  assert.equal((seen.state.providedRuns ?? []).length, 20);
  assert.equal(await runAutoCapture(deps), "daily-limit");
  assert.equal(await runAutoCapture(deps, { manual: true }), "daily-limit", "the manual batch is held by the same cap");
  assert.equal(seen.captured.length, 20);
});

test("manual batch: waiting and stopped conversations together, own key unlimited", async () => {
  const stoppedState = { conversations: { s: { attempts: 3, lastAttemptAt: new Date(NOW).toISOString(), lastKind: "wait" as const } }, recentRuns: [], providedRuns: [] };
  const { deps, seen } = setup([conv("w", AUTO_CAPTURE_QUIET_MS * 2), conv("s")]);
  seen.state = stoppedState;
  assert.equal(await runAutoCapture(deps, { manual: true }), "saved");
  assert.deepEqual([...seen.captured].sort(), ["s", "w"]);
});

test("what ended before any request costs nothing and gives way to the next conversation", async () => {
  const sent: string[] = [];
  const { deps, seen } = setup([conv("a", AUTO_CAPTURE_QUIET_MS * 2), conv("b")], {
    capture: async (c, _signal, onRequestSent) => {
      if (c.id === "a") return "changed";
      onRequestSent(); sent.push(c.id); return "saved";
    },
  });
  assert.equal(await runAutoCapture(deps), "saved");
  assert.deepEqual(sent, ["b"]);
  assert.equal(seen.state.recentRuns.length, 1);
  assert.equal(seen.state.conversations.a, undefined);
});

test("a Vault file edited from outside: no request for it, nothing recorded, and the next conversation goes", async () => {
  const { deps, seen } = setup([conv("edited", AUTO_CAPTURE_QUIET_MS * 2), conv("b")], { vaultFileUnchanged: async (c) => c.id !== "edited" });
  assert.equal(await runAutoCapture(deps), "saved");
  assert.deepEqual(seen.captured, ["b"]);
  assert.equal(seen.state.recentRuns.length, 1);
});

test("a failure is recorded, not thrown; a stale tab is thrown and costs no attempt", async () => {
  const failing = setup([conv("a")], {}, () => { throw Object.assign(new Error("x"), { name: "CaptureRequestError", status: 503 }); });
  assert.equal(await runAutoCapture(failing.deps), "http");
  assert.equal(failing.seen.state.conversations.a.attempts, 1);
  assert.equal(failing.seen.state.conversations.a.lastKind, "wait");
  const stale = setup([conv("a")], { capture: async () => { throw Object.assign(new Error("x"), { name: "StaleVaultTabError" }); } });
  await assert.rejects(runAutoCapture(stale.deps), /x/);
  assert.deepEqual(stale.seen.state, emptyAutoCaptureState());
  const staleAfter = setup([conv("a")], {}, () => { throw Object.assign(new Error("x"), { name: "StaleVaultTabError" }); });
  await assert.rejects(runAutoCapture(staleAfter.deps), /x/);
  assert.equal(staleAfter.seen.state.conversations.a, undefined);
  assert.equal(staleAfter.seen.state.recentRuns.length, 1, "the request was made");
});

test("a Vault switch cancels the call: no attempt used, and the request stays counted", async () => {
  const { deps, seen } = setup([conv("a")], {
    capture: (_c, signal, onRequestSent) => { onRequestSent(); return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(Object.assign(new Error("x"), { name: "AbortError" })))); },
  });
  assert.equal(await runAutoCapture(deps, { shouldCancel: () => true }), "cancelled");
  assert.equal(seen.state.conversations.a, undefined);
  assert.equal(seen.state.recentRuns.length, 1);
});

test("a conversation that refers to Memories: no request, nothing recorded, and the result is no finished conversation", async () => {
  const refers = { ...conv("refers"), memoryObjectIds: ["gone"] } as Conversation;
  const { deps, seen } = setup([refers]);
  assert.equal(await runAutoCapture(deps), "nothing");
  assert.deepEqual(seen.captured, []);
  assert.deepEqual(seen.state, emptyAutoCaptureState());
});

test("the reference arrives after the list was read: decided again under the lock, so no request", async () => {
  const { deps, seen } = setup([conv("a")], { readConversation: async () => ({ ...conv("a"), memoryObjectIds: ["arrived"] }) as Conversation });
  assert.equal(await runAutoCapture(deps), "nothing");
  assert.deepEqual(seen.captured, []);
  assert.deepEqual(seen.state, emptyAutoCaptureState());
});

test("the whole run uses the AI chosen when it began: its key, its conversations, and that AI is passed to the request", async () => {
  const openaiOnly = { ...conv("o", AUTO_CAPTURE_QUIET_MS * 3), chatProviders: ["openai"] } as Conversation;
  const geminiOnly = { ...conv("g", AUTO_CAPTURE_QUIET_MS * 4), chatProviders: ["gemini"] } as Conversation;
  const asked: string[] = [];
  const sentTo: string[] = [];
  const { deps, seen } = setup([geminiOnly, openaiOnly], {
    selectedProvider: async () => "openai",
    hasUserKey: async (p) => { asked.push(p); return true; },
    capture: async (c, _s, onRequestSent, provider) => { onRequestSent(); sentTo.push(provider); seen.captured.push(c.id); return "saved"; },
  });
  assert.equal(await runAutoCapture(deps), "saved");
  assert.deepEqual(asked, ["openai"], "the OpenAI key is the one checked, not Gemini's");
  assert.deepEqual(seen.captured, ["o"], "the older Gemini conversation is not sent to OpenAI without the permission");
  assert.deepEqual(sentTo, ["openai"]);
});

test("no key for the chosen AI: nothing is sent, even when a key for another AI exists", async () => {
  const { deps, seen } = setup([conv("a")], { selectedProvider: async () => "openai", hasUserKey: async (p) => p === "gemini" });
  assert.equal(await runAutoCapture(deps), "no-key");
  assert.deepEqual(seen.captured, []);
});

test("the AI choice changed before the request: nothing sent, the attempt and the 24 hour count are given back", async () => {
  const { deps, seen } = setup([conv("a")], { capture: async () => { throw Object.assign(new Error("x"), { name: "AiSelectionChangedError" }); } });
  assert.equal(await runAutoCapture(deps), "key");
  assert.deepEqual(seen.state, emptyAutoCaptureState());
});

test("permission withdrawn during the batch: the rest is not sent, automatic or manual", async () => {
  for (const manual of [false, true]) {
    let allowed = true;
    const other = (id: string, ago: number) => ({ ...conv(id, ago), chatProviders: ["openai"] }) as Conversation;
    const { deps, seen } = setup([other("a", AUTO_CAPTURE_QUIET_MS * 2), other("b", AUTO_CAPTURE_QUIET_MS)], {
      loadSettings: async () => ({ enabled: true, allowOtherProviders: allowed }),
      capture: async (c, _s, onRequestSent) => { onRequestSent(); seen.captured.push(c.id); allowed = false; return "saved"; },
    });
    assert.equal(await runAutoCapture(deps, { manual }), "saved");
    assert.deepEqual(seen.captured, ["a"], `manual=${manual}: b stays unsent after the permission is withdrawn`);
    assert.equal(seen.state.recentRuns.length, 1);
  }
});

test("automatic run turned off during the batch: the rest is not sent", async () => {
  let enabled = true;
  const { deps, seen } = setup([conv("a", AUTO_CAPTURE_QUIET_MS * 2), conv("b")], {
    loadSettings: async () => ({ enabled, allowOtherProviders: false }),
    capture: async (c, _s, onRequestSent) => { onRequestSent(); seen.captured.push(c.id); enabled = false; return "saved"; },
  });
  assert.equal(await runAutoCapture(deps), "saved");
  assert.deepEqual(seen.captured, ["a"]);
  assert.equal(seen.state.recentRuns.length, 1);
});

test("blocked reasons are told apart; a manual press runs without a connected Vault but not during recovery or a switch", async () => {
  for (const reason of ["switching", "stale-tab", "outdated", "recovery", "locks"] as const) {
    const { deps, seen } = setup([conv("a")], { blockedReason: () => reason });
    assert.equal(await runAutoCapture(deps, { manual: true }), `blocked-${reason}`);
    assert.deepEqual(seen.captured, []);
  }
  // not-connected stops only the automatic run; the manual press is the user's own operation
  const auto = setup([conv("a")], { blockedReason: (manual) => (manual ? null : "not-connected") });
  assert.equal(await runAutoCapture(auto.deps), "blocked-not-connected");
  assert.deepEqual(auto.seen.captured, []);
  const manualRun = setup([conv("a")], { blockedReason: (manual) => (manual ? null : "not-connected") });
  assert.equal(await runAutoCapture(manualRun.deps, { manual: true }), "saved");
  assert.deepEqual(manualRun.seen.captured, ["a"]);
});
