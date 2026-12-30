/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * Memory Synthesis S1: generation planning, the separation of hypotheses (cache) and the user's reactions (user data), the reaction gates
 * (clear denial only; unclear / agreement change nothing), corrected readings never coming back, failure isolation, the generation route's gates,
 * the full device wipe, and the static boundary (Synthesis code never writes Memories, the Vault, the Outbox or sync).
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import Module from "node:module";
import { fictionalSynthesisMemories } from "./synthesisFictionalData";
import {
  AGREEMENT_ONLY,
  attachCorrections,
  eligibleEvidenceMemories,
  mergeShown,
  gateS1Items,
  keywordThemeId,
  planGeneration,
  SYNTHESIS_DB_NAME,
  themeSnapshot,
  unusableReason,
  usableItemsForChat,
  validateReactions,
  type ReactionCheck,
  type StoredHypothesis,
  type SynthesisState,
} from "./synthesisModel";
import { createMemorySynthesisStore, runSynthesisOnce, type SynthesisRunDeps } from "./synthesisRunner";
import { memorySynthesisEnabled, MEMORY_SYNTHESIS_FLAG_KEY } from "./memorySynthesisFlag";
import { runPendingWipe } from "./dataWipe";
import { buildSynthesisSection, sanitizeSynthesisContext, type SynthesisCluster, type SynthesisThemeContext } from "./memorySynthesis";
import { SYNTHESIS_S1_INSTRUCTIONS } from "./memorySynthesisPrompt";
import type { Conversation, MemoryObject } from "./types";

const NOW = Date.parse("2026-10-27T12:00:00.000Z");
const H = 3_600_000;
const empty = (): SynthesisState => ({ hypotheses: [], reactions: [], exposures: [], themeStates: [], meta: null, epoch: "0" });

/** a fake /api/synthesize: for the "仕事" cluster, one change item over its first and last evidence (+ whatever extra the test asks for) */
function fakeApi(opts: { extraItems?: (c: SynthesisCluster) => unknown[]; reactions?: unknown[]; fail?: boolean } = {}) {
  const calls: { clusters: SynthesisCluster[]; rejected: unknown; checks: ReactionCheck[] }[] = [];
  const callApi: SynthesisRunDeps["callApi"] = async (payload) => {
    calls.push(payload as { clusters: SynthesisCluster[]; rejected: unknown; checks: ReactionCheck[] });
    if (opts.fail) throw new Error("network down");
    const clusters = payload.clusters as SynthesisCluster[];
    const items = clusters.flatMap((c) =>
      c.theme === "仕事"
        ? [{ kind: "change", statement: "以前は会社に残ると話していたが、その後デザインの勉強を始め、異動の話も出ている、と話している。", support: "derived", evidenceIds: [c.evidence[0].id, c.evidence[c.evidence.length - 1].id] }, ...(opts.extraItems?.(c) ?? [])]
        : []
    );
    return { items, reactions: opts.reactions ?? [] };
  };
  return { calls, callApi };
}

function deps(store: ReturnType<typeof createMemorySynthesisStore>, memories: MemoryObject[], api: SynthesisRunDeps["callApi"], now: number, conversations: Conversation[] = []): SynthesisRunDeps {
  let n = 0;
  return { store, readMemories: async () => memories, readConversations: async () => conversations, callApi: api, now: () => now, newId: () => `g${++n}-${now}` };
}

async function firstRun() {
  const memories = fictionalSynthesisMemories();
  const store = createMemorySynthesisStore();
  const api = fakeApi();
  const out = await runSynthesisOnce(deps(store, memories, api.callApi, NOW));
  return { memories, store, api, out };
}

function shownConversation(id: string, shownAt: number, userText: string): Conversation {
  const iso = (t: number) => new Date(t).toISOString();
  return {
    id,
    persona: "analyst",
    turns: [
      { role: "user", content: "今の会社、このままでいいと思う？", timestamp: iso(shownAt - 1000) },
      { role: "ai", content: "迷いの中心は、デザインの仕事に近づけるかどうかにあるように見えます。", timestamp: iso(shownAt + 1000) },
      { role: "user", content: userText, timestamp: iso(shownAt + 2000) },
    ],
  } as unknown as Conversation;
}

// ---------------------------------------------------------------------------

test("planning: a first run picks at most 4 themes by code; within 24h of an attempt nothing is called", () => {
  const memories = fictionalSynthesisMemories();
  const plan = planGeneration(empty(), memories, NOW);
  assert.equal(plan.due, true);
  assert.ok(plan.themes.length >= 1 && plan.themes.length <= 4);
  assert.ok(plan.themes.every((t) => t.reasons.includes("first")));
  assert.deepEqual(plan.clusters.map((c) => keywordThemeId(c.theme)), plan.themes.map((t) => t.themeId));
  const recent = planGeneration({ ...empty(), meta: { schemaVersion: 1, key: "run", lastAttemptAt: new Date(NOW - 2 * H).toISOString() } }, memories, NOW);
  assert.equal(recent.due, false);
  assert.equal(recent.why, "cooldown");
  assert.equal(planGeneration({ ...empty(), meta: { schemaVersion: 1, key: "run", lastAttemptAt: new Date(NOW - 25 * H).toISOString() } }, memories, NOW).due, true);
});

test("a successful run stores hypotheses as an AI cache (never Memories); the Memories it read are unchanged; a second run the same day makes no call", async () => {
  const memories = fictionalSynthesisMemories();
  const before = JSON.stringify(memories);
  const store = createMemorySynthesisStore();
  const api = fakeApi();
  const out = await runSynthesisOnce(deps(store, memories, api.callApi, NOW));
  assert.equal(out.status, "done");
  const s = store.snapshot();
  assert.ok(s.hypotheses.length >= 1);
  for (const h of s.hypotheses) {
    assert.equal(h.origin, "ai-synthesis");
    assert.equal(h.schemaVersion, 1);
    assert.equal(h.status, "active");
    assert.ok(h.evidence.every((e) => memories.some((m) => m.id === e.memoryId && m.updatedAt === e.updatedAt)));
  }
  assert.equal(s.reactions.length, 0);
  assert.equal(JSON.stringify(memories), before, "Memories are only read");
  // nothing changed: nothing to do; something changed but within 24h of the attempt: cooldown. Neither calls the AI.
  assert.equal((await runSynthesisOnce(deps(store, memories, api.callApi, NOW + H))).status, "nothing-to-do");
  const at = "2026-10-27T12:30:00.000Z";
  const more = [1, 2].map((i) => ({ ...memories[0], id: `m-new-${i}`, conversationId: `c-new-${i}`, statedAt: at, date: at, createdAt: at, updatedAt: at, keywords: ["仕事"], summary: `仕事の話をした${i}`, evidenceQuotes: [`仕事の話${i}`] }) as MemoryObject);
  assert.equal((await runSynthesisOnce(deps(store, [...memories, ...more], api.callApi, NOW + H))).status, "cooldown");
  assert.equal(api.calls.length, 1);
});

test("a failed run (network error / app closed) leaves hypotheses and reactions exactly as they were", async () => {
  const { memories, store } = await firstRun();
  const before = store.snapshot();
  const shown = { ...before.hypotheses[0], shownIn: [{ conversationId: "c-x", at: new Date(NOW + 1 * H).toISOString() }] };
  await store.commit({ putHypotheses: [shown] });
  const mid = store.snapshot();
  const out = await runSynthesisOnce(deps(store, memories, fakeApi({ fail: true }).callApi, NOW + 30 * H, [shownConversation("c-x", NOW + 1 * H, "それは違うよ")]));
  assert.equal(out.status, "failed");
  const after = store.snapshot();
  assert.deepEqual(after.hypotheses, mid.hypotheses);
  assert.deepEqual(after.reactions, mid.reactions);
  assert.equal(after.meta?.lastResult, "failed");
});

test("a clear correction is stored as the user's reaction (not as a hypothesis), the corrected reading is no longer used and is not generated again", async () => {
  const { memories, store } = await firstRun();
  const target = store.snapshot().hypotheses[0];
  const shownAt = NOW + 1 * H;
  await store.commit({ putHypotheses: [{ ...target, shownIn: [{ conversationId: "c-x", at: new Date(shownAt).toISOString() }] }] });
  const userText = "いや、デザインは趣味みたいなもので、仕事にしたいわけじゃないよ";
  const api = fakeApi({
    reactions: [{ hypothesisId: target.id, reaction: "corrected", userQuote: "仕事にしたいわけじゃない" }],
    // the model tries the same reading again in other words, and offers one new reading
    extraItems: (c) => [
      { kind: "change", statement: "以前は会社に残ると話していたが、その後デザインの勉強を始め、異動の話も出ていると話している。", support: "derived", evidenceIds: [c.evidence[0].id, c.evidence[c.evidence.length - 1].id] },
    ],
  });
  const out = await runSynthesisOnce(deps(store, memories, api.callApi, NOW + 30 * H, [shownConversation("c-x", shownAt, userText)]));
  assert.equal(out.status, "done");
  assert.equal(api.calls[0].checks.length, 1, "the user's answer was sent for judging, in the same call");
  const s = store.snapshot();
  assert.equal(s.reactions.length, 1);
  assert.equal(s.reactions[0].origin, "user-reaction");
  assert.equal(s.reactions[0].kind, "corrected");
  assert.equal(s.reactions[0].userQuote, "仕事にしたいわけじゃない");
  assert.equal(s.hypotheses.find((h) => h.id === target.id)?.status, "corrected");
  assert.ok(!s.hypotheses.some((h) => h.status === "active" && h.themeId === target.themeId && h.statement.includes("デザインの勉強を始め")), "the corrected reading is not generated again");
  const usable = usableItemsForChat(s, memories, NOW + 31 * H).items;
  assert.ok(!usable.some((i) => i.statement.includes("デザインの勉強を始め")), "and it never reaches a chat turn");
});

test("an unclear answer, an agreement or a quote that is not the user's changes nothing; the hypothesis stays exactly as it was", async () => {
  for (const [userText, quote] of [["うーん、どうだろうね", "どうだろうね"], ["そうかも", "そうかも"], ["そうなのかな", "それは違う"]] as const) {
    const { memories, store } = await firstRun();
    const target = store.snapshot().hypotheses[0];
    const shownAt = NOW + 1 * H;
    await store.commit({ putHypotheses: [{ ...target, shownIn: [{ conversationId: "c-y", at: new Date(shownAt).toISOString() }] }] });
    const api = fakeApi({ reactions: [{ hypothesisId: target.id, reaction: "rejected", userQuote: quote }] });
    // only the reaction check is due (no new Memories): the model would also return items, which must not replace the hypothesis
    await runSynthesisOnce(deps(store, memories, api.callApi, NOW + 30 * H, [shownConversation("c-y", shownAt, userText)]));
    const s = store.snapshot();
    assert.equal(s.reactions.length, 0, userText);
    const kept = s.hypotheses.find((h) => h.id === target.id);
    assert.equal(kept?.status, "active", userText);
    assert.equal(kept?.statement, target.statement, userText);
    assert.ok(kept?.reactionsCheckedThrough, "the answer is judged once, not again on every run");
  }
});

test("validateReactions: only a verbatim, clear denial of the user survives", () => {
  const check: ReactionCheck = { hypothesisId: "h1", theme: "仕事", statement: "x", conversationId: "c", shownAt: "2026-10-26T23:59:00.000Z", tsumugiReply: "y", userTurns: [{ text: "いや、それは違うと思う。趣味で続けたいだけ", at: "2026-10-27T00:00:00.000Z" }, { text: "そうかも", at: "2026-10-27T00:01:00.000Z" }] };
  assert.equal(validateReactions({ reactions: [{ hypothesisId: "h1", reaction: "corrected", userQuote: "それは違うと思う" }] }, [check]).length, 1);
  assert.equal(validateReactions({ reactions: [{ hypothesisId: "h1", reaction: "rejected", userQuote: "そうかも" }] }, [check]).length, 0, "agreement");
  assert.equal(validateReactions({ reactions: [{ hypothesisId: "h1", reaction: "rejected", userQuote: "全然違う" }] }, [check]).length, 0, "not the user's words");
  assert.equal(validateReactions({ reactions: [{ hypothesisId: "h1", reaction: "confirmed", userQuote: "趣味で続けたいだけ" }] }, [check]).length, 0, "confirmed is never stored");
  assert.equal(validateReactions({ reactions: [{ hypothesisId: "h1", reaction: "corrected", userQuote: "趣味で続けたいだけ" }] }, [check]).length, 1, "the corrected part of an answer that denies");
  const soft: ReactionCheck = { ...check, userTurns: [{ text: "趣味で続けたいだけ", at: "2026-10-27T00:00:00.000Z" }, { text: "いや、複雑ってほどじゃないよ。口出しも別に気にしてないし", at: "2026-10-27T00:02:00.000Z" }] };
  assert.equal(validateReactions({ reactions: [{ hypothesisId: "h1", reaction: "rejected", userQuote: "趣味で続けたいだけ" }] }, [soft]).length, 0, "no denial in that answer");
  assert.equal(validateReactions({ reactions: [{ hypothesisId: "h1", reaction: "corrected", userQuote: "口出しも別に気にしてないし" }] }, [soft]).length, 1);
  assert.equal(validateReactions({ reactions: [{ hypothesisId: "other", reaction: "rejected", userQuote: "それは違うと思う" }] }, [check]).length, 0, "unknown hypothesis");
  assert.ok(AGREEMENT_ONLY.test("そうかも。") && AGREEMENT_ONLY.test("たしかに") && !AGREEMENT_ONLY.test("そうかも、でも仕事にはしたくない"));
});

test("gateS1Items: a joined sentence is never 'stated'; an unspoken cause must be a possibility or the item is dropped", () => {
  const cluster: SynthesisCluster = { theme: "仕事", evidence: [
    { id: "e1", conversationId: "c1", statedAt: "2026-04-05T12:00:00.000Z", statedAtIsRecordDate: false, summary: "来年は管理職の試験を受けたいと話した。" },
    { id: "e2", conversationId: "c2", statedAt: "2026-09-06T12:00:00.000Z", statedAtIsRecordDate: false, summary: "9月から時短勤務になったと話した。" },
  ] };
  const base = { kind: "change" as const, theme: "仕事", evidenceIds: ["e1", "e2"], firstStatedAt: "2026-04-05T12:00:00.000Z", lastStatedAt: "2026-09-06T12:00:00.000Z" };
  const plain = gateS1Items([{ ...base, statement: "管理職の試験を受けたいと話していたが、9月から時短勤務になったと話している。", support: "stated" }], [cluster]);
  assert.equal(plain.items[0].support, "derived");
  const cause = gateS1Items([{ ...base, statement: "家庭を優先するために試験を見送り、時短勤務になった。", support: "stated" }], [cluster]);
  assert.equal(cause.items.length, 0);
  assert.equal(cause.dropped, 1);
  const hedged = gateS1Items([{ ...base, statement: "家庭を優先するために、試験より時短勤務を選んだのかもしれない。", support: "derived" }], [cluster]);
  assert.equal(hedged.items[0].support, "hypothesis");
});

test("a hypothesis used in several conversations: a denial in an earlier one counts, and the reaction keeps that conversation", () => {
  const base = { hypothesisId: "h1", theme: "姉", statement: "x", tsumugiReply: "r" };
  const checks: ReactionCheck[] = [
    { ...base, conversationId: "c-early", shownAt: "2026-10-20T00:00:00.000Z", userTurns: [{ text: "それは違うよ", at: "2026-10-20T00:01:00.000Z" }] },
    { ...base, conversationId: "c-late", shownAt: "2026-10-25T00:00:00.000Z", userTurns: [{ text: "そうかも", at: "2026-10-25T00:01:00.000Z" }] },
  ];
  const judged = validateReactions({ reactions: [{ hypothesisId: "h1", reaction: "rejected", userQuote: "それは違う" }] }, checks);
  assert.equal(judged.length, 1);
  assert.equal(judged[0].conversationId, "c-early");
});

test("only examined uses are marked as judged: beyond the per-run limit they stay pending for the next run", async () => {
  const { memories, store } = await firstRun();
  const target = store.snapshot().hypotheses[0];
  const uses = Array.from({ length: 10 }, (_, i) => ({ conversationId: `c-${i}`, at: new Date(NOW + (i + 1) * 60_000).toISOString() }));
  await store.commit({ putHypotheses: [{ ...target, shownIn: uses }] });
  const conversations = uses.map((u, i) => shownConversation(u.conversationId, Date.parse(u.at), i === 9 ? "いや、それは違うよ" : "うーん、どうだろう"));
  const api = fakeApi();
  await runSynthesisOnce(deps(store, memories, api.callApi, NOW + 30 * H, conversations));
  assert.equal(api.calls[0].checks.length, 8);
  const after = store.snapshot().hypotheses.find((h) => h.id === target.id)!;
  assert.equal(after.reactionsCheckedThrough, uses[7].at, "the 9th and 10th uses are still waiting");
  assert.ok(planGeneration({ ...store.snapshot(), meta: null }, memories, NOW + 60 * H).themes.some((t) => t.themeId === target.themeId && t.reasons.includes("reaction-check")));
});

test("a use recorded while a run waits for the AI survives the run's commit, and the exposure record survives clearing the cache", async () => {
  const { memories, store } = await firstRun();
  const target = store.snapshot().hypotheses[0];
  const shownAt = NOW + 1 * H;
  await store.markShown([target.id], "c-x", new Date(shownAt).toISOString());
  const api = fakeApi();
  const lateUse = new Date(NOW + 30 * H + 5000).toISOString();
  const slowApi: SynthesisRunDeps["callApi"] = async (payload) => {
    await store.markShown([target.id], "c-late", lateUse); // the user starts another conversation meanwhile
    return api.callApi(payload);
  };
  await runSynthesisOnce(deps(store, memories, slowApi, NOW + 30 * H, [shownConversation("c-x", shownAt, "うーん、どうだろう")]));
  const after = store.snapshot();
  assert.ok(after.hypotheses.find((h) => h.id === target.id)?.shownIn.some((s) => s.conversationId === "c-late"), "the later use is kept");
  assert.deepEqual(after.exposures.map((e) => e.conversationId).sort(), ["c-late", "c-x"]);
});

test("a use in a conversation that is still open and unanswered stays pending; a replaced hypothesis with unchecked uses is retired, not deleted", async () => {
  const { memories, store } = await firstRun();
  const target = store.snapshot().hypotheses[0];
  const openConv = { ...shownConversation("c-open", NOW + 1 * H, "x"), turns: shownConversation("c-open", NOW + 1 * H, "x").turns.slice(0, 2) } as Conversation; // no answer yet, not ended
  await store.markShown([target.id], "c-open", new Date(NOW + 1 * H).toISOString());
  // two new Memories on the theme: the theme is regenerated in the same run
  const at = "2026-10-27T12:30:00.000Z";
  const more = [1, 2].map((i) => ({ ...memories[0], id: `m-r-${i}`, conversationId: `c-r-${i}`, statedAt: at, date: at, createdAt: at, updatedAt: at, keywords: ["仕事"], summary: `仕事の話をした${i}`, evidenceQuotes: [`仕事の話${i}`] }) as MemoryObject);
  await runSynthesisOnce(deps(store, [...memories, ...more], fakeApi().callApi, NOW + 30 * H, [openConv]));
  const kept = store.snapshot().hypotheses.find((h) => h.id === target.id);
  assert.equal(kept?.status, "retired", "kept for the pending check");
  assert.equal(kept?.reactionsCheckedThrough, undefined, "the open, unanswered use was not marked as judged");
  const { hypothesisIdByItem } = usableItemsForChat(store.snapshot(), [...memories, ...more], NOW + 31 * H);
  assert.ok(![...hypothesisIdByItem.values()].includes(target.id), "a retired hypothesis never reaches a chat turn");
});

test("a reset while a run waits for the AI: the run writes nothing afterwards", async () => {
  const memories = fictionalSynthesisMemories();
  const store = createMemorySynthesisStore();
  const api = fakeApi();
  const resettingApi: SynthesisRunDeps["callApi"] = async (payload) => {
    await store.resetAll(); // the user confirms "すべて初期化" meanwhile
    return api.callApi(payload);
  };
  const out = await runSynthesisOnce(deps(store, memories, resettingApi, NOW));
  assert.equal(out.status, "failed");
  const s = store.snapshot();
  assert.deepEqual([s.hypotheses.length, s.reactions.length, s.themeStates.length], [0, 0, 0]);
});

test("the use history never drops a use that has not been judged yet", () => {
  const uses = Array.from({ length: 30 }, (_, i) => ({ conversationId: "c-long", at: new Date(NOW + i * 60_000).toISOString() }));
  assert.equal(mergeShown([], uses).length, 30, "nothing judged yet: all kept");
  const merged = mergeShown(uses.slice(0, 25), uses.slice(25), uses[19].at);
  assert.ok(merged.some((s) => s.at === uses[20].at) && merged.some((s) => s.at === uses[29].at), "every unjudged use is kept");
  assert.equal(merged.filter((s) => s.at <= uses[19].at).length, 10, "judged ones are trimmed");
});

test("the user's correction goes to the chat with its own theme only, as the user's words with date and the reading it answered; nothing changes without one", () => {
  const ctx = (theme: string): SynthesisThemeContext => ({ theme, state: { status: "不明" }, timeline: [{ memoryId: `m-${theme}`, statedAt: "2026-10-18", statedAtIsRecordDate: false, summary: `${theme}の話をした。`, retrospective: false, latestSaid: true, latestEvent: true, stateBasis: false }], items: [] });
  const reaction = { schemaVersion: 1 as const, origin: "user-reaction" as const, id: "r1", themeId: keywordThemeId("姉"), themeKind: "keyword" as const, themeLabel: "姉", kind: "corrected" as const, hypothesisStatement: "姉に対して複雑な感情を抱いている。", hypothesisEvidenceIds: ["m-姉"], userQuote: "複雑ってほどじゃないよ。姉には普通に感謝してる", conversationId: "c-1", saidAt: "2026-10-27T10:00:00.000Z", recordedAt: "2026-10-28T00:00:00.000Z" };
  const attached = attachCorrections([ctx("姉"), ctx("仕事")], [reaction]);
  assert.equal(attached[0].corrections?.length, 1);
  assert.equal(attached[1].corrections, undefined, "never applied to another theme");
  const section = buildSynthesisSection(attached);
  assert.ok(section.includes("2026-10-27に、Tsumugiの「姉に対して複雑な感情を抱いている。」という見方に対して、ユーザー自身が「複雑ってほどじゃないよ。姉には普通に感謝してる」と訂正した"));
  assert.ok(section.includes("Tsumugiの読みではない") && section.includes("過去の出来事を消したり書き換えたりしない") && section.includes("後で変わることもある"));
  // the route accepts it as sent (and nothing else)
  // the date is the user's (JST) day: 2026-10-27T17:00Z is already 10-28 in Japan
  assert.equal(attachCorrections([ctx("姉")], [{ ...reaction, saidAt: "2026-10-27T17:00:00.000Z" }])[0].corrections?.[0].saidAt, "2026-10-28");
  const roundTrip = sanitizeSynthesisContext(JSON.parse(JSON.stringify(attached)));
  assert.equal(roundTrip[0].corrections?.[0].userQuote, reaction.userQuote);
  assert.equal(roundTrip[1].corrections, undefined);
  // without a correction (Synthesis OFF, Timeline only, or no reaction): byte-for-byte what it was before
  const plain = [ctx("姉"), ctx("仕事")];
  assert.equal(buildSynthesisSection(attachCorrections(plain, [])), buildSynthesisSection(plain));
  assert.ok(!buildSynthesisSection(plain).includes("ユーザー自身の訂正"));
  // malformed corrections are dropped by the route
  const bad = sanitizeSynthesisContext([{ ...ctx("姉"), corrections: [{ kind: "maybe", userQuote: "x", saidAt: "2026-10-27" }, { kind: "corrected", userQuote: "", saidAt: "2026-10-27" }] }]);
  assert.equal(bad[0].corrections, undefined);
});

test("generation instructions: a correction updates the present view and never rewrites the past", () => {
  assert.ok(SYNTHESIS_S1_INSTRUCTIONS.includes("過去の出来事を消したり書き換えたりするものではない"));
  assert.ok(SYNTHESIS_S1_INSTRUCTIONS.includes("「今は気にしていない」から「以前から一度も気にしていなかった」と推論しない"));
  assert.ok(SYNTHESIS_S1_INSTRUCTIONS.includes("「一貫して感謝してきた」"));
  assert.ok(SYNTHESIS_S1_INSTRUCTIONS.includes("変化として書くか、断定を避ける"));
});

test("two tabs ending a session at the same time: only one generation call", async () => {
  const memories = fictionalSynthesisMemories();
  const store = createMemorySynthesisStore();
  const api = fakeApi();
  const [a, b] = await Promise.all([runSynthesisOnce(deps(store, memories, api.callApi, NOW)), runSynthesisOnce(deps(store, memories, api.callApi, NOW))]);
  assert.equal(api.calls.length, 1);
  assert.deepEqual([a.status, b.status].sort(), ["cooldown", "done"]);
});

test("an agreement captured from a conversation where a hypothesis was used is not evidence; the user's substantive words still are", () => {
  const memories = fictionalSynthesisMemories();
  const at = "2026-10-26T12:00:00.000Z";
  const mk = (id: string, quote: string) => ({ ...memories[0], id, conversationId: "c-shown", statedAt: at, date: at, createdAt: at, updatedAt: at, summary: `${quote}と話した。`, content: quote, evidenceQuotes: [quote] }) as MemoryObject;
  const agree = mk("m-agree", "そうかも");
  const said = mk("m-said", "デザインは仕事じゃなくて趣味として続けたい");
  const hyp = { shownIn: [{ conversationId: "c-shown", at }] } as unknown as StoredHypothesis;
  const eligible = eligibleEvidenceMemories([...memories, agree, said], { hypotheses: [hyp], exposures: [] }).map((m) => m.id);
  assert.ok(!eligible.includes("m-agree"));
  assert.ok(eligible.includes("m-said"));
  // the hypothesis cache cleared or regenerated: the exposure record still keeps the agreement out
  const afterClear = eligibleEvidenceMemories([...memories, agree, said], { hypotheses: [], exposures: [{ schemaVersion: 1, conversationId: "c-shown", themeIds: ["kw:仕事"], firstAt: at }] }).map((m) => m.id);
  assert.ok(!afterClear.includes("m-agree"));
});

test("read time: a deleted or edited evidence Memory, a changed theme state, old evidence or a resemblance to a reaction makes a hypothesis unusable", async () => {
  const { memories, store } = await firstRun();
  const s = store.snapshot();
  const h = s.hypotheses[0];
  const byId = (ms: MemoryObject[]) => new Map(ms.map((m) => [m.id, m] as const));
  const fp = themeSnapshot(h.themeLabel, memories).stateFingerprint;
  assert.equal(unusableReason(h, byId(memories), fp, [], NOW), null);
  assert.equal(unusableReason(h, byId(memories.filter((m) => m.id !== h.evidence[0].memoryId)), fp, [], NOW), "missing-evidence");
  assert.equal(unusableReason(h, byId(memories.map((m) => (m.id === h.evidence[0].memoryId ? { ...m, updatedAt: "2026-10-27T00:00:00.000Z" } : m))), fp, [], NOW), "edited-evidence");
  assert.equal(unusableReason(h, byId(memories), "実施済み|other", [], NOW), "state-changed");
  assert.equal(unusableReason(h, byId(memories), fp, [], NOW + 400 * 24 * H), "expired");
  const reaction = { schemaVersion: 1 as const, origin: "user-reaction" as const, id: "r", themeId: h.themeId, themeKind: "keyword" as const, themeLabel: h.themeLabel, kind: "rejected" as const, hypothesisStatement: h.statement, hypothesisEvidenceIds: h.evidence.map((e) => e.memoryId), userQuote: "違う", conversationId: "c", saidAt: "x", recordedAt: "x" };
  assert.equal(unusableReason(h, byId(memories), fp, [reaction], NOW), "resembles-reaction");
  // deleting the evidence Memory also keeps it out of the chat
  assert.equal(usableItemsForChat(s, memories.filter((m) => m.id !== h.evidence[0].memoryId), NOW).items.some((i) => i.statement === h.statement), false);
});

test("a state change of the theme makes the theme due again, ahead of plain new evidence", async () => {
  const { memories, store } = await firstRun();
  const s = store.snapshot();
  const theme = s.themeStates.find((t) => t.themeLabel === "仕事");
  assert.ok(theme);
  const at = "2026-10-26T12:00:00.000Z";
  const decided = { ...memories[0], id: "m-decided", conversationId: "c-new", statedAt: at, date: at, createdAt: at, updatedAt: at, keywords: ["仕事", "異動"], summary: "デザイン部門への異動が正式に決まり、来月から異動になったと話した。", content: "異動になった", evidenceQuotes: ["異動、正式に決まった！"] } as MemoryObject;
  const plan = planGeneration({ ...s, meta: null }, [...memories, decided], NOW + 30 * H);
  const work = plan.themes.find((t) => t.themeLabel === "仕事");
  assert.ok(work && work.reasons.includes("state-changed"));
  assert.equal(plan.themes[0].themeLabel, "仕事", "state changes come first");
});

test("reactions are user data: no generation removes them, and they are kept apart from the hypothesis cache", async () => {
  const { memories, store } = await firstRun();
  const reaction = { schemaVersion: 1 as const, origin: "user-reaction" as const, id: "r-keep", themeId: "kw:仕事", themeKind: "keyword" as const, themeLabel: "仕事", kind: "rejected" as const, hypothesisStatement: "仕事より家族を優先したいのかもしれない", hypothesisEvidenceIds: [], userQuote: "それは違う", conversationId: "c", saidAt: "2026-10-26T00:00:00.000Z", recordedAt: "2026-10-26T00:00:00.000Z" };
  await store.commit({ addReactions: [reaction] });
  const at = "2026-10-26T12:00:00.000Z";
  const more = [1, 2].map((i) => ({ ...memories[0], id: `m-more-${i}`, conversationId: `c-more-${i}`, statedAt: at, date: at, createdAt: at, updatedAt: at, keywords: ["仕事"], summary: `仕事の話をした${i}`, evidenceQuotes: [`仕事の話${i}をした`] }) as MemoryObject);
  await runSynthesisOnce(deps(store, [...memories, ...more], fakeApi().callApi, NOW + 30 * H));
  assert.deepEqual(store.snapshot().reactions, [reaction]);
});

// ---------------------------------------------------------------------------
// the generation route, with a fake AI provider
// ---------------------------------------------------------------------------

const ROOT = path.join(__dirname, "..");
const providerOut = { text: "" };
const resolveStub = { getProvider: () => ({ async generateStructured() { return { text: providerOut.text }; } }), resolveApiKey: () => "k", resolveModel: () => "m", resolveUserModel: () => undefined, resolveBackgroundModelOverride: () => undefined, resolveRequestedProvider: () => "gemini" };
const mod = Module as unknown as { _load: (r: string, p?: { filename?: string }, m?: boolean) => unknown; _resolveFilename: (r: string, ...rest: unknown[]) => string };
const origLoad = mod._load;
mod._load = function (request, parent, isMain) {
  if (request === "@/lib/ai/resolve") return resolveStub;
  return origLoad.call(this, request, parent, isMain);
};
const origResolve = mod._resolveFilename;
mod._resolveFilename = function (request, ...rest) {
  return origResolve.call(this, request.startsWith("@/") ? path.join(ROOT, request.slice(2)) : request, ...rest);
};

test("route: only real evidence, nothing resembling a rejected reading, and only verbatim clear denials come back", async () => {
  const route = require(path.join(ROOT, "app/api/synthesize/route.js")) as { POST: (r: Request) => Promise<Response> };
  const plan = planGeneration(empty(), fictionalSynthesisMemories(), NOW);
  const work = plan.clusters.find((c) => c.theme === "仕事")!;
  const ids = [work.evidence[0].id, work.evidence[work.evidence.length - 1].id];
  providerOut.text = JSON.stringify({
    items: [
      { kind: "change", statement: "会社に残ると話していたが、その後デザインの勉強を始めたと話している。", support: "derived", evidenceIds: ids },
      { kind: "change", statement: "作られた根拠", support: "derived", evidenceIds: ["made-up-1", "made-up-2"] },
      { kind: "change", statement: "仕事より家族を優先したいと考えるようになったと話している。", support: "derived", evidenceIds: ids },
    ],
    reactions: [
      { hypothesisId: "h1", reaction: "corrected", userQuote: "仕事にしたいわけじゃない" },
      { hypothesisId: "h2", reaction: "rejected", userQuote: "どうだろう" },
    ],
  });
  const checks = [
    { hypothesisId: "h1", theme: "仕事", statement: "a", conversationId: "c", shownAt: "2026-10-26T00:00:00.000Z", tsumugiReply: "r", userTurns: [{ text: "デザインは趣味で、仕事にしたいわけじゃない", at: "2026-10-27T00:00:00.000Z" }] },
    { hypothesisId: "h2", theme: "仕事", statement: "b", conversationId: "c", shownAt: "2026-10-26T00:00:00.000Z", tsumugiReply: "r", userTurns: [{ text: "うーん、どうだろう", at: "2026-10-27T00:00:00.000Z" }] },
  ];
  const res = await route.POST(new Request("http://x/api/synthesize", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ clusters: plan.clusters, rejected: [{ theme: "仕事", statement: "仕事より家族を優先したいと考えるようになったと話している。", userQuote: "違う" }], checks }) }));
  const out = (await res.json()) as { items: { statement: string }[]; reactions: { hypothesisId: string }[]; dropped: Record<string, number> };
  assert.deepEqual(out.items.map((i) => i.statement), ["会社に残ると話していたが、その後デザインの勉強を始めたと話している。"]);
  assert.equal(out.dropped["unknown-evidence"], 1);
  assert.equal(out.dropped["resembles-rejected"], 1);
  assert.deepEqual(out.reactions.map((r) => r.hypothesisId), ["h1"]);
  // what the route returns passes the client's own gate unchanged (the client re-checks every response)
  assert.equal(validateReactions({ reactions: out.reactions }, checks).length, 1);
});

// ---------------------------------------------------------------------------
// wipe, switch, static boundary
// ---------------------------------------------------------------------------

test("the full device wipe deletes the Synthesis database too (also where indexedDB.databases() is unavailable)", async () => {
  const deleted: string[] = [];
  const req = () => ({}) as Record<string, ((...a: unknown[]) => void) | unknown>;
  const factory = {
    deleteDatabase(name: string) {
      deleted.push(name);
      const r = req();
      setTimeout(() => (r.onsuccess as () => void)?.());
      return r;
    },
    open() {
      const r = req();
      setTimeout(() => {
        r.transaction = { abort() {} };
        (r.onupgradeneeded as () => void)?.();
        r.result = { close() {} };
        (r.onsuccess as () => void)?.();
      });
      return r;
    },
  } as unknown as IDBFactory;
  const ls = new Map<string, string>([["tsumugi:wipe:v1", "{}"], [MEMORY_SYNTHESIS_FLAG_KEY, "1"]]);
  const storage = { get length() { return ls.size; }, key: (i: number) => [...ls.keys()][i] ?? null, getItem: (k: string) => ls.get(k) ?? null, setItem: (k: string, v: string) => void ls.set(k, v), removeItem: (k: string) => void ls.delete(k) };
  const result = await runPendingWipe({ indexedDB: factory, localStorage: storage, sessionStorage: null, getOpfsRoot: null });
  assert.equal(result.status, "completed");
  assert.ok(deleted.includes(SYNTHESIS_DB_NAME));
  assert.ok(!ls.has(MEMORY_SYNTHESIS_FLAG_KEY), "the trial switch goes with it");
});

test("standard ON since 2026-12-30; ?memorySynthesis=0 opts this browser out, =1 turns it back on", () => {
  const store = new Map<string, string>();
  const win = (search: string) => {
    (globalThis as unknown as { window: unknown }).window = { location: { search }, localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) } };
  };
  win("");
  assert.equal(memorySynthesisEnabled(), true, "default ON");
  win("?memorySynthesis=0");
  assert.equal(memorySynthesisEnabled(), false);
  win("");
  assert.equal(memorySynthesisEnabled(), false, "opt-out persists");
  win("?memorySynthesis=1");
  assert.equal(memorySynthesisEnabled(), true);
});

test("static boundary: Synthesis code reads Memories / Conversations only, never writes them, the Vault, the Outbox or sync, and has its own database", () => {
  const REPO = path.join(__dirname, "..", "..");
  const src = (rel: string) => fs.readFileSync(path.join(REPO, "src", rel), "utf8");
  const files = ["lib/synthesisModel.ts", "lib/synthesisRunner.ts", "lib/synthesisChat.ts", "lib/synthesisStore.ts", "lib/memorySynthesisFlag.ts", "app/api/synthesize/route.ts", "components/SynthesisDataPanel.tsx", "app/synthesis-data/page.tsx"];
  for (const f of files) {
    const text = src(f);
    for (const m of text.matchAll(/from "([^"]+)"/g)) {
      const spec = m[1].replace("vaultWorldLock", "");
      assert.ok(!/vault|outbox|capture|connect|sync|recordAdapter|dataLifecycle|memoryRepair/i.test(spec), `${f} imports ${m[1]}`);
    }
    const dbImport = text.match(/import \{([^}]+)\} from "\.\/db"/);
    // synthesisChat reads Memories through the usable pool (entry redesign unit 3: suspended
    // note-derived Memories never enter Synthesis material); still read-only.
    if (dbImport) assert.deepEqual(dbImport[1].split(",").map((x) => x.trim()).sort(), f === "lib/synthesisChat.ts" ? ["getAllConversations"] : ["getAllConversations", "getAllMemoryObjects"], `${f} may only read from db.ts`);
    if (f === "lib/synthesisChat.ts") assert.match(text, /import \{ loadUsableMemoryPool \} from "\.\/noteMemoryPool"/);
    assert.ok(!/putMemoryObject|deleteMemory|putConversation|enqueue|writeMemoryObjectMarkdown|persistCapture/.test(text), `${f} must not write Memories / Conversations / the Vault`);
  }
  // the AI and its key come from the shared request helper, which reads only the chosen AI and that AI's key
  assert.match(src("lib/synthesisChat.ts"), /from "\.\/selectedAi"/);
  const helper = src("lib/selectedAi.ts").match(/import \{([^}]+)\} from "\.\/db"/);
  assert.deepEqual(helper?.[1].split(",").map((x) => x.trim()), ["loadSelectedAi"]);
  const store = src("lib/synthesisStore.ts");
  assert.ok(/openDB\(SYNTHESIS_DB_NAME/.test(store) && !/openDB\("tsumugi"/.test(store), "its own database, never the Memory database");
  assert.ok(/isWipePending\(\)/.test(store), "never opened while the device wipe is pending");
  assert.ok(/"tsumugi-synthesis"/.test(src("lib/dataWipe.ts")), "the full wipe knows the database by name");
});

test("unit4-5: evidence invalidated during generation is dropped before commit and never delivered", async () => {
  const memories = fictionalSynthesisMemories();
  const store = createMemorySynthesisStore();
  const api = fakeApi();
  let reads = 0;
  let droppedId = "";
  // 1回目の読み（計画・材料）では全件有効。commit直前の再読では、生成項目の
  // 証拠1件が利用停止でプールから外れている（生成中にメモが編集・削除された相当）。
  const d = deps(store, memories, api.callApi, NOW);
  const callApi: SynthesisRunDeps["callApi"] = async (payload) => {
    const work = (payload.clusters as SynthesisCluster[]).find((c) => c.theme === "仕事")!;
    droppedId = work.evidence[0].id;
    return api.callApi(payload);
  };
  const out = await runSynthesisOnce({
    ...d,
    callApi,
    readMemories: async () => {
      reads += 1;
      return reads === 1 ? memories : memories.filter((m) => m.id !== droppedId);
    },
  });
  assert.equal(out.status, "done");
  assert.ok(droppedId, "証拠IDが特定できている");
  const s = store.snapshot();
  assert.ok(
    s.hypotheses.every((h) => h.evidence.every((e) => e.memoryId !== droppedId)),
    "無効化証拠を持つ仮説はcommit前に落とされ着地しない",
  );
  // 配送側の二重防御：仮説が残っていても、証拠がプールに無いものは配送されない
  const { store: store2, memories: memories2 } = await firstRun();
  const hyp = store2.snapshot().hypotheses[0];
  const withoutEvidence = memories2.filter((m) => m.id !== hyp.evidence[0].memoryId);
  const { items } = usableItemsForChat(store2.snapshot(), withoutEvidence, NOW);
  assert.ok(items.every((item) => !item.evidenceIds.includes(hyp.evidence[0].memoryId)), "無効化証拠の仮説は配送されない");
});
