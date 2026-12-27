/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * P1-F tests (fictional data only: みおさん / けんたさん are made up):
 *   - chat Retrieval puts the AI's diary reflections after the user's own records; other callers (Connect) keep the old order
 *   - the chat prompt: the order of the material for questions about the user's own past, opinions still allowed, the reflection label
 *   - the debug provenance (`?debugLog=1`): every route, ids, kinds, duplicates, the user's later reasons / corrections, what the route did not pass;
 *     the prompt, the reply and the retrieval are the same with the debug on or off
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import Module from "node:module";

const ROOT = path.join(__dirname, "..");
type MemoryObject = import("./types").MemoryObject;
let pool: MemoryObject[] = [];
const rec: { systemInstruction: string } = { systemInstruction: "" };
const fakeProvider = {
  async generateStream(req: { systemInstruction?: string }) {
    rec.systemInstruction = req.systemInstruction ?? "";
    return (async function* () { yield { text: "返答です。", finishReason: "stop" as const }; })();
  },
};
const stubs: Record<string, unknown> = {
  "@/lib/ai/resolve": { getProvider: () => fakeProvider, resolveApiKey: () => "k", resolveModel: () => "m", resolveUserModel: () => undefined, resolveRequestedProvider: () => "gemini" },
  "./db": { getAllSources: async () => [], getAllMemoryObjects: async () => pool, getAllConversations: async () => [], getMemoryObject: async (id: string) => pool.find((m) => m.id === id) , readNoteInvalidationSnapshot: async () => ({ overlay: { vaultId: null, epoch: 0, entries: {} }, confirmed: { vaultId: null, epoch: 0, sourceIds: [] }, vaultId: null, epoch: 0 }) },
  "./vaultWorldLock": { withVaultWorldRead: async <T,>(fn: () => Promise<T>) => fn() },
};
const mod = Module as unknown as { _load: (request: string, parent?: { filename?: string }, isMain?: boolean) => unknown; _resolveFilename: (request: string, ...rest: unknown[]) => string };
const origLoad = mod._load;
mod._load = function (request, parent, isMain) {
  if (request === "@/lib/ai/resolve") return stubs[request];
  if ((parent?.filename?.startsWith(ROOT) ?? false) && request in stubs) return stubs[request];
  return origLoad.call(this, request, parent, isMain);
};
const origResolve = mod._resolveFilename;
mod._resolveFilename = function (request, ...rest) {
  return origResolve.call(this, request.startsWith("@/") ? path.join(ROOT, request.slice(2)) : request, ...rest);
};
const r = require(path.join(ROOT, "lib/retrieval.js")) as typeof import("./retrieval");
const prov = require(path.join(ROOT, "lib/chatContextProvenance.js")) as typeof import("./chatContextProvenance");
const voice = require(path.join(ROOT, "lib/conversationVoice.js")) as typeof import("./conversationVoice");
const protocol = require(path.join(ROOT, "lib/generationDebugProtocol.js")) as typeof import("./generationDebugProtocol");
const chatRoute = require(path.join(ROOT, "app/api/chat/route.js")) as { POST: (req: Request) => Promise<Response> };

let n = 0;
function mem(o: { id: string; conv: string; summary: string; keywords: string[]; quotes?: string[]; reflection?: boolean; day?: number; links?: unknown[] }): MemoryObject {
  n += 1;
  const at = `2026-0${1 + ((o.day ?? n) % 9)}-1${(o.day ?? n) % 10}T12:00:00.000Z`;
  return {
    id: o.id, date: at, statedAt: at, types: o.reflection ? ["insight"] : ["conversation"], conversationId: o.conv,
    content: o.summary, summary: o.summary, keywords: o.keywords, themeIds: [], personIds: [], emotionIds: [], goalIds: [], ideaIds: [], eventIds: [], links: o.links ?? [],
    ...(o.quotes ? { evidenceQuotes: o.quotes } : {}),
    createdAt: at, updatedAt: at, metadata: { id: `meta-${o.id}`, source: o.reflection ? "system-generated" : "ai-capture", schemaVersion: "0.1", createdAt: at, updatedAt: at },
  } as unknown as MemoryObject;
}

// the user's conclusion, a reflection of the same day that reads a different motive into it, the user's later explanation, other records
const own = mem({ id: "own-conclusion", conv: "c-a", day: 1, summary: "みおさんとの関係に未来がないと思い、距離を置くことにした", keywords: ["みおさん", "距離"], quotes: ["みおさんとの関係に未来がないと思う。距離を置くことにした。"] });
const reflection = mem({ id: "refl-same-day", conv: "c-a", day: 1, reflection: true, keywords: ["みおさん", "関係", "考え方"],
  summary: "みおさんとの関係について、自分が本当は何を望んでいるのか、その考え方が少しずつ変わってきた一日だった。寂しさを埋めたかったのかもしれない。" });
const later = mem({ id: "own-later-reason", conv: "c-b", day: 5, summary: "未来がないと言ったのは、来年転勤で住む場所が離れるからだった", keywords: ["みおさん", "転勤"], quotes: ["未来がないと言ったのは、来年転勤で住む場所が離れるからだ。"] });
const lonelyReflection = mem({ id: "refl-other-day", conv: "c-r", day: 7, reflection: true, keywords: ["みおさん", "関係"], summary: "みおさんとの関係で何を望んでいたのか考えた日の振り返り。" });
const others = [
  mem({ id: "d1", conv: "c-d1", day: 2, summary: "みおさんと話して自分の気持ちを考えた", keywords: ["みおさん"] }),
  mem({ id: "d2", conv: "c-d2", day: 3, summary: "みおさんとの関係で何を大事にしたいか考えた", keywords: ["みおさん"] }),
  mem({ id: "d3", conv: "c-d3", day: 4, summary: "けんたさんと昼ご飯を食べた", keywords: ["けんたさん"] }),
];
const POOL = [own, reflection, later, lonelyReflection, ...others];
const QA = "以前、みおさんとの関係について自分は何を望んでいて、その後どう考え方が変わったと思う？";
const QB = "以前、みおさんとの関係に未来がないと言ったけど、なぜそう考えていたんだっけ？";
const ids = (xs: { id: string }[]) => xs.map((x) => x.id);

test("before: without the chat option (as Connect calls it) the reflection outranks the user's own conclusion, unchanged", async () => {
  pool = POOL;
  const got = ids(await r.retrieveRelevantMemoriesImpl(QA, {}));
  assert.equal(got[0], "refl-same-day", "the old order is kept for other callers");
  const expected = POOL.map((m) => ({ m, s: r.scoreMemory(m, QA) })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s).slice(0, 3).map((x) => x.m.id);
  assert.deepEqual(got.slice(0, 3), expected, "the direct matches are exactly the score order");
  assert.ok(!fs.readFileSync(path.join(ROOT, "../src/lib/connect.ts"), "utf8").includes("deferReflections"), "Connect does not pass the chat option");
  assert.ok(!fs.readFileSync(path.join(ROOT, "../src/lib/capture.ts"), "utf8").includes("deferReflections"), "Capture does not pass the chat option");
});

test("1 a reflection that reads another motive into the user's explicit conclusion does not reach the chat over it (abstract question A)", async () => {
  pool = POOL;
  let trace: import("./chatContextProvenance").ReflectionTrace | null = null;
  const got = await r.retrieveRelevantMemoriesImpl(QA, { deferReflections: true, limit: 6, onReflectionTrace: (t) => { trace = t; } });
  const list = ids(got);
  assert.ok(list.includes("own-conclusion") && list.includes("own-later-reason"), list.join(","));
  assert.ok(!list.includes("refl-same-day"), "the reflection of the same conversation is not sent with the user's own record");
  // reflections come after every record of the user whose keywords match (score ≥ one keyword), but a record that only shares a few characters
  // (d3, about someone else) does not push a relevant reflection out
  const firstReflection = got.findIndex((m) => m.source === "system-generated");
  const strongOwn = got.map((m, i) => ({ m, i })).filter(({ m }) => m.source === "ai-capture" && r.scoreMemory(POOL.find((x) => x.id === m.id)!, QA) >= r.KEYWORD_WEIGHT);
  assert.ok(firstReflection === -1 || strongOwn.every(({ i }) => i < firstReflection), list.join(","));
  assert.ok(list.includes("refl-other-day"), "a relevant reflection of another day keeps a slot");
  if (list.includes("d3")) assert.ok(list.indexOf("d3") > list.indexOf("refl-other-day"), "a weak record does not go before it");
  assert.ok(trace !== null);
  const t = trace as unknown as import("./chatContextProvenance").ReflectionTrace;
  assert.equal(t.asksAboutReflection, false);
  assert.ok(t.dropped.some((d) => d.memoryId === "refl-same-day" && d.why.includes("同じ会話")));
});

test("2 a concrete reason question (B) gets the user's own conclusion and later reason; a reflection only fills a slot that is left", async () => {
  pool = POOL;
  const got = await r.retrieveRelevantMemoriesImpl(QB, { deferReflections: true, limit: 6 });
  const list = ids(got);
  assert.ok(list.includes("own-conclusion") && list.includes("own-later-reason"), list.join(","));
  assert.ok(!list.includes("refl-same-day"));
  // the other day's reflection has no record of its own here, and a slot is left: it may come, but last
  // after every record of the user whose keywords match (a record that only shares a few characters may come after it)
  if (list.includes("refl-other-day")) {
    const strong = list.filter((id) => !id.startsWith("refl-") && r.scoreMemory(POOL.find((m) => m.id === id)!, QB) >= r.KEYWORD_WEIGHT);
    assert.ok(strong.every((id) => list.indexOf(id) < list.indexOf("refl-other-day")), list.join(","));
  }
  // with three slots, the user's records fill them
  const three = ids(await r.retrieveRelevantMemoriesImpl(QB, { deferReflections: true }));
  assert.ok(three.every((id) => !id.startsWith("refl-")), three.join(","));
});

test("3 asking about the reflection itself still finds it (the old order)", async () => {
  pool = POOL;
  let trace: import("./chatContextProvenance").ReflectionTrace | null = null;
  const q = "みおさんとの関係について、あの日の振り返りには何て書いてあった？";
  const got = ids(await r.retrieveRelevantMemoriesImpl(q, { deferReflections: true, onReflectionTrace: (t) => { trace = t; } }));
  assert.deepEqual(got, ids(await r.retrieveRelevantMemoriesImpl(q, {})), "same as without the option");
  assert.ok(got.some((id) => id.startsWith("refl-")));
  assert.equal((trace as unknown as { asksAboutReflection: boolean }).asksAboutReflection, true);
  assert.ok(r.asksAboutReflection("日記に何て書いた？") && !r.asksAboutReflection("みおさんのことどう思う？"));
  assert.ok(!r.asksAboutReflection("今日の日記：みおさんとランチに行った") && !r.asksAboutReflection("今年の振り返りをしたい"), "the word alone is not asking about a reflection");
});

test("4 the analyst path (person-aware selection) also puts reflections after the user's records, without refilling", async () => {
  pool = POOL;
  const before = ids(await r.retrieveRelevantMemoriesImpl(QA, { persona: "analyst", limit: 6 }));
  assert.ok(before.some((id) => id.startsWith("refl-")), `before: a reflection is selected (${before.join(",")})`);
  const after = ids(await r.retrieveRelevantMemoriesImpl(QA, { persona: "analyst", limit: 6, deferReflections: true }));
  assert.ok(!after.includes("refl-same-day") || !after.includes("own-conclusion"));
  assert.ok(after.length <= before.length, "no record is added");
  const firstRefl = after.findIndex((id) => id.startsWith("refl-"));
  assert.ok(firstRefl === -1 || after.slice(firstRefl).every((id) => id.startsWith("refl-")));
});

test("5 a reflection is not brought back through a Connect link when the user's record of its conversation is there", async () => {
  const link = { id: "L1", sourceId: "own-later-reason", targetId: "refl-same-day", axis: "person", reason: "同じ人物についての記録", contrast: false, strength: 0.9, createdBy: "ai-inference", createdAt: "2026-01-01T00:00:00.000Z" };
  const withLink = POOL.map((m) => (m.id === "own-later-reason" ? ({ ...m, links: [link] } as unknown as MemoryObject) : m));
  pool = withLink;
  for (const q of ["転勤で未来がないと言ったのは、みおさんと距離を置くことにしたから？", QA, QB]) {
    for (const limit of [3, 6]) {
      const chat = ids(await r.retrieveRelevantMemoriesImpl(q, { deferReflections: true, limit, maxLinkedAdditions: 2 }));
      assert.ok(!(chat.includes("refl-same-day") && chat.includes("own-conclusion")), `${q} ${limit}: ${chat.join(",")}`);
    }
  }
  // the direct pick of the link's source alone: the link would add the reflection for other callers, not for the chat
  pool = [withLink.find((m) => m.id === "own-later-reason")!, withLink.find((m) => m.id === "own-conclusion")!, withLink.find((m) => m.id === "refl-same-day")!];
  const q = "転勤で住む場所が離れる";
  const old = ids(await r.retrieveRelevantMemoriesImpl(q, { limit: 2 }));
  const chat = ids(await r.retrieveRelevantMemoriesImpl(q, { limit: 2, deferReflections: true }));
  if (old.includes("own-conclusion") && old.includes("refl-same-day")) assert.ok(!chat.includes("refl-same-day"), chat.join(","));
});

test("5b two Connect additions: the user's record and a reflection of the same conversation do not both come in", async () => {
  // one direct match links to both the user's record and the reflection of another conversation (c-a)
  const mk = (id: string, target: string, strength: number) => ({ id, sourceId: "own-later-reason", targetId: target, axis: "person", reason: "同じ人物についての記録", contrast: false, strength, createdBy: "ai-inference", createdAt: "2026-01-01T00:00:00.000Z" });
  const source = { ...later, links: [mk("L1", "refl-same-day", 0.9), mk("L2", "own-conclusion", 0.8)] } as unknown as MemoryObject;
  const unrelated = mem({ id: "x1", conv: "c-x1", day: 6, summary: "転勤の準備で荷物を片付けた", keywords: ["転勤"] });
  pool = [source, own, reflection, unrelated];
  const q = "転勤で住む場所が離れる";
  const old = ids(await r.retrieveRelevantMemoriesImpl(q, { limit: 1, maxLinkedAdditions: 2 }));
  assert.ok(old.includes("refl-same-day") && old.includes("own-conclusion"), `other callers keep both: ${old.join(",")}`);
  const chat = ids(await r.retrieveRelevantMemoriesImpl(q, { limit: 1, maxLinkedAdditions: 2, deferReflections: true }));
  assert.ok(chat.includes("own-conclusion"), chat.join(","));
  assert.ok(!chat.includes("refl-same-day"), chat.join(","));
});

test("5d a reflection picked directly is removed when a Connect link adds the user's record of its conversation", async () => {
  const link = { id: "L9", sourceId: "refl-same-day", targetId: "own-conclusion", axis: "person", reason: "同じ人物についての記録", contrast: false, strength: 0.9, createdBy: "ai-inference", createdAt: "2026-01-01T00:00:00.000Z" };
  const refl = { ...reflection, links: [link] } as unknown as MemoryObject;
  pool = [refl, own];
  const q = "自分が本当は何を望んでいるのか、その考え方が少しずつ変わってきた";
  const old = ids(await r.retrieveRelevantMemoriesImpl(q, { limit: 1 }));
  assert.deepEqual(old, ["refl-same-day", "own-conclusion"], "other callers keep both");
  let trace: import("./chatContextProvenance").ReflectionTrace | null = null;
  const chat = ids(await r.retrieveRelevantMemoriesImpl(q, { limit: 1, deferReflections: true, onReflectionTrace: (t) => { trace = t; } }));
  assert.deepEqual(chat, ["own-conclusion"]);
  const t = trace as unknown as import("./chatContextProvenance").ReflectionTrace;
  assert.ok(t.dropped.some((d) => d.memoryId === "refl-same-day") && !t.deferred.includes("refl-same-day"));
});

test("5e a conversation started from a past record: that record (the origin) removes the reflection of its conversation, and stays", async () => {
  pool = [own, reflection];
  const q = "自分が本当は何を望んでいるのか、その考え方が少しずつ変わってきた";
  for (const persona of ["companion", "analyst"] as const) {
    const old = ids(await r.retrieveRelevantMemoriesImpl(q, { persona, limit: 1, promptedMemoryId: "own-conclusion" }));
    if (persona === "companion") assert.ok(old.includes("refl-same-day") && old.includes("own-conclusion"), `${persona}: other callers keep both: ${old.join(",")}`);
    else if (!old.includes("refl-same-day")) continue; // the analyst selection did not pick the reflection: nothing to check
    let trace: import("./chatContextProvenance").ReflectionTrace | null = null;
    const chat = await r.retrieveRelevantMemoriesImpl(q, { persona, limit: 1, promptedMemoryId: "own-conclusion", deferReflections: true, onReflectionTrace: (t) => { trace = t; } });
    assert.deepEqual(ids(chat), ["own-conclusion"], persona);
    assert.ok(chat[0].isOriginMemory, persona);
    const t = trace as unknown as import("./chatContextProvenance").ReflectionTrace;
    assert.ok(t.dropped.some((d) => d.memoryId === "refl-same-day") && !t.deferred.includes("refl-same-day"), persona);
  }
});

test("5c a user's record that enters the window after a reflection is removed also removes the reflection of its conversation", () => {
  const ownA = mem({ id: "ownA", conv: "c-A", summary: "A", keywords: ["a"] });
  const reflB = mem({ id: "reflB", conv: "c-B", summary: "B", keywords: ["b"], reflection: true });
  const reflA = mem({ id: "reflA", conv: "c-A", summary: "A", keywords: ["a"], reflection: true });
  const ownB = mem({ id: "ownB", conv: "c-B", summary: "B", keywords: ["b"] });
  const scores: Record<string, number> = { ownA: 4, reflB: 6, reflA: 4, ownB: 1 };
  const limit = 3;
  const { items, trace } = r.deferReflectionItems([ownA, reflB, reflA, ownB], (m) => m, limit, (m) => scores[m.id]);
  const window = items.slice(0, limit);
  const ownConvs = new Set(window.filter((m) => !r.isReflectionMemory(m)).map((m) => m.conversationId));
  assert.ok(window.every((m) => !r.isReflectionMemory(m) || !ownConvs.has(m.conversationId)), ids(window).join(","));
  assert.ok(ids(window).includes("ownA") && ids(window).includes("ownB"), ids(window).join(","));
  assert.deepEqual(trace.dropped.map((d) => d.memoryId).sort(), ["reflA", "reflB"]);
});

test("6 the debug trace does not change what retrieval returns", async () => {
  pool = POOL;
  for (const q of [QA, QB]) {
    for (const persona of ["companion", "analyst"] as const) {
      const a = await r.retrieveRelevantMemoriesImpl(q, { persona, deferReflections: true, includeContext: true, limit: 6 });
      const b = await r.retrieveRelevantMemoriesImpl(q, { persona, deferReflections: true, includeContext: true, limit: 6, onReflectionTrace: () => { throw new Error("debug failure"); } });
      assert.deepEqual(a, b, `${persona} ${q}`);
    }
  }
});

// ---------------------------------------------------------------------------------------------------------------------------------
// the chat route
// ---------------------------------------------------------------------------------------------------------------------------------
const T = "2026-10-27T03:00:00.000Z";
async function call(body: Record<string, unknown>) {
  const res = await chatRoute.POST(new Request("http://x/api/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
  const full = await res.text();
  const at = full.indexOf(protocol.DEBUG_ENVELOPE_DELIMITER);
  const envelope = at === -1 ? null : (JSON.parse(full.slice(at + protocol.DEBUG_ENVELOPE_DELIMITER.length)) as import("./generationDebugProtocol").GenerationDebugEnvelope);
  return { systemInstruction: rec.systemInstruction, visible: at === -1 ? full : full.slice(0, at), envelope };
}
const ask = (content: string, persona = "companion") => ({ persona, turns: [{ role: "user", content, timestamp: T }] });
const retrieved = [
  { id: "own-conclusion", date: "2026-02-11T12:00:00.000Z", summary: own.summary, keywords: own.keywords, source: "ai-capture", quote: "みおさんとの関係に未来がないと思う。" },
  { id: "refl-other-day", date: "2026-08-17T12:00:00.000Z", summary: lonelyReflection.summary, keywords: lonelyReflection.keywords, source: "system-generated" },
];
const memoryTimeline = [{
  theme: "みおさん",
  state: { status: "不明" },
  timeline: [
    { memoryId: "own-conclusion", statedAt: "2026-02-11", summary: own.summary, latestSaid: false, retrospective: false, latestEvent: false, stateBasis: false },
    { memoryId: "own-later-reason", statedAt: "2026-06-15", summary: later.summary, latestSaid: true, retrospective: true, latestEvent: false, stateBasis: false },
  ],
  items: [{ kind: "change", theme: "みおさん", statement: "距離を置いた理由が、気持ちから住む場所の事情へと語られ方が変わったのかもしれない", support: "hypothesis", evidenceIds: ["own-conclusion", "own-later-reason"], firstStatedAt: "2026-02-11", lastStatedAt: "2026-06-15" }],
  corrections: [{ kind: "corrected", saidAt: "2026-07-01", userQuote: "寂しかったからじゃなくて、転勤があるからだよ", aboutReading: "寂しさを埋めたかった" }],
}];
const personContext = [{
  key: "みお", names: ["みおさん"],
  conclusions: [{
    statement: { kind: "user", text: "みおさんとの関係に未来がないと思う。", day: "2026-02-11", memoryId: "own-conclusion" }, role: "judgment", stance: "decision",
    reasons: [{ kind: "user", text: "未来がないと言ったのは、来年転勤で住む場所が離れるからだ。", day: "2026-06-15", memoryId: "own-later-reason", when: "later", link: "topic" }],
    aiReadings: [{ kind: "summary", text: "寂しさから距離を置いたのかもしれない。", day: "2026-02-11", memoryId: "own-conclusion" }],
  }],
  plans: [], events: [], candidates: [], memoryIds: [],
}];
const topicTimeline = [{ topicId: "t-mio", events: [{ time: "2026-06-15T12:00:00.000Z", quote: "未来がないと言ったのは、来年転勤で住む場所が離れるからだ。", sourceConversationId: "c-b" }] }];
const topicContext = [{ topicId: "t-mio", memories: [{ date: "2026-06-15T12:00:00.000Z", summary: later.summary, keywords: later.keywords }] }];

test("7 the priority of the material for questions about the user's own past: only with past context; no pretending when nothing was found", async () => {
  const withPast = await call({ ...ask(QB), retrievedMemories: retrieved });
  assert.ok(withPast.systemInstruction.includes(voice.OWN_PAST_PRIORITY_NOTE));
  const note = voice.OWN_PAST_PRIORITY_NOTE;
  const order = ["1. 本人が明示した発言", "2. 後から本人が説明した理由・訂正", "3. AIの要約", "4. AIの仮説・解釈"].map((x) => note.indexOf(x));
  assert.ok(order.every((i, k) => i > 0 && (k === 0 || i > order[k - 1])), "the four tiers in order");
  // "do not pretend it was found" now lives once in the trust core's conditional disclosure,
  // not duplicated in this note (which only fires when past context exists)
  assert.ok(!note.includes("見つかったように装わない"));
  assert.ok(withPast.systemInstruction.includes("確認できない旨は、聞かれたことに材料やこの会話の有効な内容で答えられず"));
  const none = await call(ask(QB));
  assert.ok(!none.systemInstruction.includes(voice.OWN_PAST_PRIORITY_NOTE), "no past context: the note is not added");
  assert.ok(none.systemInstruction.includes(voice.NO_PAST_CONTEXT_NOTE), "the existing note for a turn without past context stays");
});

test("8 an opinion is still asked for and allowed: a view and a hypothesis, kept apart from the user's words, not a general answer", async () => {
  const got = await call({ ...ask(QA), retrievedMemories: retrieved });
  // Conversation candidate (2026-12-18): the old voice section is replaced by
  // the X2 role line + trust-core, which keep the same intent (own view and
  // hypotheses allowed, kept apart from the user's words).
  assert.ok(got.systemInstruction.includes("相談でも何気ない日常の話でも、自分の知識や連想、考え、見方を自然に交わし、思いついたことがあれば「〜してみてもいいかも」「〜してみない？」のように、決めるのは本人に残る形で提案してください。意見を求められたときは、自分の考えをはっきり返してください。"), "the X2 role line asks for the AI's own view");
  assert.ok(got.systemInstruction.includes("見方・仮説・想像は、あなたの見方としてなら述べてよい"), "trust-core allows views/hypotheses as the AI's own");
  assert.ok(voice.OWN_PAST_PRIORITY_NOTE.includes("自分の見解や仮説を具体的に述べてよい"));
  assert.ok(voice.OWN_PAST_PRIORITY_NOTE.includes("本人が言ったことと自分の見方を分けて伝える"));
  assert.ok(voice.OWN_PAST_PRIORITY_NOTE.includes("一般論だけで返さない"));
});

test("9 a reflection is labelled as the AI's diary text; other sources are shown as before", async () => {
  const got = await call({ ...ask(QB), retrievedMemories: retrieved });
  assert.ok(got.systemInstruction.includes("出典: Tsumugiが書いた日記の振り返り（AIの文章。本人の発言ではない）"));
  assert.ok(!got.systemInstruction.includes("source: system-generated"));
  assert.ok(got.systemInstruction.includes("source: ai-capture"));
});

test("10 Timeline, Synthesis and Graph all on: every section reaches the prompt, and the debug provenance shows each route, duplicates and the later reasons", async () => {
  const body = { ...ask(QB), retrievedMemories: retrieved, memoryTimeline, personContext, topicTimeline, topicContext, debugGenerationId: "gen-test" };
  const got = await call(body);
  for (const heading of ["## 関連する過去の記憶", "## 複数の会話にわたる経緯", "## 話題の人物について", "## これまでの経緯", "## 継続中かもしれない話題の候補"]) assert.ok(got.systemInstruction.includes(heading), heading);
  const p = got.envelope?.provenance;
  assert.ok(p, "provenance in the envelope");
  for (const path of ["Retrieval", "Reflection", "Topic Continuity", "Topic Timeline", "Memory Timeline", "Memory Synthesis", "Memory Graph"] as const) assert.ok((p.counts[path] ?? 0) > 0, path);
  const dup = p.duplicates.find((d) => d.memoryId === "own-conclusion");
  assert.ok(dup && dup.paths.includes("Retrieval") && dup.paths.includes("Memory Graph") && dup.paths.includes("Memory Timeline") && dup.paths.includes("Memory Synthesis"), JSON.stringify(dup));
  assert.ok(p.explanations.some((x) => x.path === "Memory Graph" && x.memoryIds.includes("own-later-reason") && x.how.includes("後から本人が説明した理由")));
  assert.ok(p.explanations.some((x) => x.path === "Memory Synthesis" && x.how.includes("訂正")));
  assert.ok(p.entries.some((e) => e.path === "Memory Graph" && e.kind === "AIの推測"), "the AI's reading is marked as such");
  assert.ok(p.entries.some((e) => e.path === "Reflection" && e.kind === "AIの要約" && e.why.includes("AIが書いた日記の振り返り")));
  assert.ok(p.entries.some((e) => e.path === "Memory Synthesis" && e.kind === "AIの推測" && e.why.includes("仮説")));
  assert.ok(p.entries.every((e) => Array.from(e.text).length <= prov.PROVENANCE_LIMITS.clipChars + 1), "only short clips");
  assert.ok(!("provenance" in (got.envelope?.serverAccepted ?? {})), "not in the part the debug log stores in localStorage");
  // the client's view of what it sent, compared with what the route accepted
  const sent = prov.buildContextProvenance({ retrievedMemories: retrieved as never, memoryTimeline: memoryTimeline as never, personContext: personContext as never, topicTimeline, topicContinuity: topicContext });
  assert.deepEqual(prov.notAccepted(sent, p), []);
  const text = prov.formatContextProvenance({ sent, accepted: p, reflection: { asksAboutReflection: false, deferred: ["refl-other-day"], dropped: [{ memoryId: "refl-same-day", why: "同じ会話の本人の記録が選ばれている" }] } });
  for (const part of ["■ Memory Graph", "■ 複数の経路から渡ったMemory", "■ 本人の理由・訂正", "■ Reflection", "refl-same-day：入れなかった", "■ 送ったが会話AIに渡らなかったもの"]) assert.ok(text.includes(part), part);
});

test("11 what the route filtered out (an outside fact without web search) is shown as not passed", async () => {
  const withPrice = [...retrieved, { id: "price", date: T, summary: "みおさんと行った店の価格が上がっていた", keywords: ["みおさん"], source: "ai-capture" }];
  const got = await call({ ...ask(QB), retrievedMemories: withPrice, debugGenerationId: "gen-test" });
  const sent = prov.buildContextProvenance({ retrievedMemories: withPrice as never });
  const missing = prov.notAccepted(sent, got.envelope!.provenance!);
  assert.ok(missing.some((e) => e.memoryIds.includes("price")), JSON.stringify(missing));
  assert.ok(!got.envelope!.provenance!.entries.some((e) => e.memoryIds.includes("price")));
});

test("12 the debug on or off: the same prompt and the same reply text", async () => {
  const body = { ...ask(QA), retrievedMemories: retrieved, memoryTimeline, personContext, topicTimeline, topicContext };
  const off = await call(body);
  const on = await call({ ...body, debugGenerationId: "gen-test" });
  assert.equal(on.systemInstruction, off.systemInstruction);
  assert.equal(on.visible, off.visible);
  assert.equal(off.envelope, null, "nothing extra without the debug");
});

test("13 Graph, Timeline and Synthesis off: their sections are absent, as before", async () => {
  const got = await call({ ...ask(QB), retrievedMemories: retrieved });
  assert.ok(!got.systemInstruction.includes("## 話題の人物について"));
  assert.ok(!got.systemInstruction.includes("## 複数の会話にわたる経緯"));
});

test("14 the client keeps the provenance in the tab's memory only, and the chat screen passes the option only to the chat retrieval", () => {
  const store = fs.readFileSync(path.join(ROOT, "../src/lib/contextProvenanceStore.ts"), "utf8");
  assert.ok(!/localStorage|indexedDB|fetch\(/.test(store.replace(/\/\*[\s\S]*?\*\//g, "")), "no storage, no sending");
  // the chat screen's context assembly (E1: lib/chatContextAssembly.ts, called by ChatScreen only)
  const screen = fs.readFileSync(path.join(ROOT, "../src/lib/chatContextAssembly.ts"), "utf8");
  // 意思適用（ラインC段階1）で組み立てが従来経路と意思適用経路の2つになり、どちらも会話 Retrieval にだけ渡す
  assert.equal(screen.match(/deferReflections: true/g)?.length, 2);
  assert.ok(/flags\.diagnostics\(\) \? \{ onReflectionTrace/.test(screen), "the trace only with the debug");
  assert.ok(fs.readFileSync(path.join(ROOT, "../src/lib/chatContextSources.ts"), "utf8").includes("diagnostics: () => debugLogEnabled()"), "the debug is ?debugLog=1");
  assert.ok(!fs.readFileSync(path.join(ROOT, "../src/components/ChatScreen.tsx"), "utf8").includes("deferReflections"), "the chat screen passes it through the assembly only");
});

test("15 the debug view: a Retrieval item moved to the Explicit Search is not shown as lost; the client's ids are shown for routes without ids", async () => {
  const explicitSearch = { terms: ["みおさん"], total: 1, results: [{ id: "own-conclusion", date: own.date, summary: own.summary, keywords: own.keywords, detail: own.content, evidenceQuotes: ["みおさんとの関係に未来がないと思う。"], matchedOn: ["person"] }] };
  const got = await call({ ...ask("みおさんについて何話した？"), retrievedMemories: retrieved, explicitSearch, topicTimeline, debugGenerationId: "gen-test" });
  const accepted = got.envelope!.provenance!;
  const sent = prov.buildContextProvenance({ retrievedMemories: retrieved as never, explicitSearch: explicitSearch as never, topicTimeline }, { topicTimelineId: () => "own-later-reason" });
  const missing = prov.notAccepted(sent, accepted);
  const moved = missing.filter((e) => e.path === "Retrieval" && e.memoryIds.includes("own-conclusion"));
  assert.ok(accepted.entries.some((e) => e.path === "Explicit Search" && e.memoryIds.includes("own-conclusion")), "the search result reached the AI");
  assert.ok(moved.length > 0 && moved.every((e) => (e.note ?? "").includes("Explicit Search")), JSON.stringify(missing));
  // the server has no id for the Topic Timeline; the shown view takes the client's
  assert.ok(accepted.entries.some((e) => e.path === "Topic Timeline" && e.memoryIds.length === 0));
  const shown = prov.withSentIds(accepted, sent);
  assert.ok(shown.entries.some((e) => e.path === "Topic Timeline" && e.memoryIds.includes("own-later-reason")));
  assert.ok(shown.explanations.some((x) => x.path === "Topic Timeline" && x.memoryIds.includes("own-later-reason")));
});

test("15b the debug view: the same words on two days keep their own ids; texts that share the first 40 characters too", () => {
  const long = "みおさんとの関係について、来年の転勤のことを考えると、どうしても距離を置くしかないと思った。";
  const events = [
    { time: "2026-03-01T12:00:00.000Z", quote: "距離を置くことにした。", sourceConversationId: "c-1" },
    { time: "2026-04-01T12:00:00.000Z", quote: "距離を置くことにした。", sourceConversationId: "c-2" },
    { time: "2026-05-01T12:00:00.000Z", quote: `${long}A`, sourceConversationId: "c-3" },
    { time: "2026-06-01T12:00:00.000Z", quote: `${long}B`, sourceConversationId: "c-4" },
  ];
  const input = { topicTimeline: [{ topicId: "t1", events }] } as unknown as import("./chatContextProvenance").ProvenanceInput;
  const idOf: Record<string, string> = { "c-1": "m1", "c-2": "m2", "c-3": "m3", "c-4": "m4" };
  const sent = prov.buildContextProvenance(input, { topicTimelineId: (e) => idOf[e.sourceConversationId] });
  const accepted = prov.buildContextProvenance(input);
  assert.deepEqual(accepted.entries.map((e) => e.memoryIds), [[], [], [], []], "the server has no ids for this route");
  assert.deepEqual(prov.withSentIds(accepted, sent).entries.map((e) => e.memoryIds), [["m1"], ["m2"], ["m3"], ["m4"]]);
});

test("16 a nameless candidate in the Graph is not listed as the user's reason for this person", () => {
  const p = prov.buildContextProvenance({ personContext: [{ key: "みお", names: ["みおさん"], conclusions: [], plans: [], events: [], memoryIds: [], candidates: [{ kind: "candidate", text: "忙しいから行けないと思う。", day: "2026-03-01", memoryId: "nameless", signals: ["同じ話題", "共通の言葉"] }] }] as never });
  assert.equal(p.explanations.length, 0);
  assert.ok(p.entries.some((e) => e.memoryIds.includes("nameless") && e.candidate === true));
});

test("17 the profile selection explanation masks the user-derived slot key of the multi-valued categories; fixed slots and every measured value stay", () => {
  type Exp = import("./profile").ProfileFactExplanation;
  const base: Exp = { slot: "project:マラソン練習", category: "project", status: "planned", delivered: null, dropReason: "no-match", coreCandidate: false, trigger: false, lex: 0.12 };
  const exps: Exp[] = [
    base,
    { ...base, slot: "goal:英語の資格", category: "goal", status: "planned", delivered: "relevant", dropReason: undefined, trigger: true, lex: 0.5 },
    { ...base, slot: "preference:静かな店", category: "preference", status: "current", delivered: null, dropReason: "cap-overflow", coreCandidate: false, trigger: true, lex: 0.9 },
    { ...base, slot: "household:partner", category: "household", status: "current", delivered: "core", dropReason: undefined, coreCandidate: true, lex: 0 },
    { ...base, slot: "residence:primary", category: "residence", status: "current", delivered: null, dropReason: "contested", coreCandidate: false, lex: 0 },
    { ...base, slot: "occupation:primary", category: "occupation", status: "current", delivered: "core", dropReason: undefined, coreCandidate: true, lex: 0 },
  ];
  const text = prov.formatProfileSelectionExplanation(exps);
  // the user-derived keys never reach the debug text
  for (const secret of ["マラソン練習", "英語の資格", "静かな店"]) assert.ok(!text.includes(secret), `masked: ${secret}`);
  // the masked heads keep category and status
  assert.ok(text.includes("- project:…［project・planned］"), text);
  assert.ok(text.includes("- goal:…［goal・planned］：relevant に配送"), text);
  assert.ok(text.includes("- preference:…［preference・current］"), text);
  // reasons and measured values survive the masking
  assert.ok(text.includes("話題との一致が無いため落選／語彙一致 0.12（閾値 0.34）／トリガーなし／core候補でない"), text);
  assert.ok(text.includes("上限（件数・文字数・slot）で落選／語彙一致 0.90（閾値 0.34）／トリガーあり／core候補でない"), text);
  // fixed-vocabulary slots render unchanged
  assert.ok(text.includes("- household:partner［household・current］：core に配送"), text);
  assert.ok(text.includes("- residence:primary［residence・current］：落ちた（係争中のため除外"), text);
  assert.ok(text.includes("- occupation:primary［occupation・current］：core に配送"), text);
  // the explanations themselves are untouched (display only): the internal slot keeps its key
  assert.equal(exps[0].slot, "project:マラソン練習");
});

test("18 the profile selection explanation also masks the household:other key (a person's name) and any unexpected slot shape", () => {
  type Exp = import("./profile").ProfileFactExplanation;
  const base: Exp = { slot: "household:other:田中花子", category: "household", status: "current", delivered: "core", dropReason: undefined, coreCandidate: true, trigger: false, lex: 0 };
  const exps: Exp[] = [
    base,
    // a dropped household:other fact keeps its reason and measured values, still without the name
    { ...base, delivered: null, dropReason: "no-match", coreCandidate: false, lex: 0.21 },
    // an unexpected category/shape (not producible from today's validated claims) must fail closed: masked by the allowlist
    { ...base, slot: "legacy:秘密の名前", category: "legacy" as Exp["category"], status: "current", delivered: null, dropReason: "status-ineligible", coreCandidate: false },
    // a colon-less slot must not leak either: the head comes from the validated category, never from the slot text
    { ...base, slot: "名前だけの識別子", category: "goal", status: "planned", delivered: null, dropReason: "stale-plan", coreCandidate: false },
  ];
  const text = prov.formatProfileSelectionExplanation(exps);
  for (const secret of ["田中花子", "秘密の名前", "名前だけの識別子"]) assert.ok(!text.includes(secret), `masked: ${secret}`);
  // the household:other head keeps the "other" marker, category and status
  assert.ok(text.includes("- household:other:…［household・current］：core に配送"), text);
  assert.ok(text.includes("- household:other:…［household・current］：落ちた（話題との一致が無いため落選／語彙一致 0.21（閾値 0.34）"), text);
  // unexpected shapes render as the validated category head only
  assert.ok(text.includes("- legacy:…［legacy・current］"), text);
  assert.ok(text.includes("- goal:…［goal・planned］"), text);
  // the explanations themselves are untouched (display only)
  assert.equal(exps[0].slot, "household:other:田中花子");
  assert.equal(exps[2].slot, "legacy:秘密の名前");
});
