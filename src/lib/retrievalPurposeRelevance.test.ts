/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * Purpose relevance (chat Retrieval only, `purposeRelevance`): fictional Memories, the 7 questions of the survey (2026-11-13).
 * "before" = the chat Retrieval without the option (main as of 041f831), "after" = with it. Both with every other option the chat screen passes.
 * The before / after table (needed records and their ranks, low-priority and unrelated shares) is written to the CI job summary.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import Module from "node:module";

const ROOT = path.join(__dirname, "..");
type MemoryObject = import("./types").MemoryObject;
type Persona = import("./types").Persona;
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
const rr = require(path.join(ROOT, "lib/recordRelevance.js")) as typeof import("./recordRelevance");
const rq = require(path.join(ROOT, "lib/recallQuestion.js")) as typeof import("./recallQuestion");
const mc = require(path.join(ROOT, "lib/memoryContext.js")) as typeof import("./memoryContext");
const chatRoute = require(path.join(ROOT, "app/api/chat/route.js")) as { POST: (req: Request) => Promise<Response> };

interface Opt { quotes?: string[]; persons?: string[]; source?: string }
function mem(id: string, day: string, summary: string, keywords: string[], opt: Opt = {}): MemoryObject {
  const at = `${day}T12:00:00.000Z`;
  return {
    id, date: at, statedAt: at, types: ["conversation"], conversationId: `c-${id}`, content: summary, summary, keywords,
    themeIds: [], personIds: [], emotionIds: [], goalIds: [], ideaIds: [], eventIds: [], links: [], createdAt: at, updatedAt: at,
    evidenceQuotes: opt.quotes ?? [summary],
    ...(opt.persons ? { personMentions: opt.persons.map((name, i) => ({ id: `pm-${id}-${i}`, groupingKey: name, displayName: name, assertion: "mention" })) } : {}),
    metadata: { id: `meta-${id}`, source: opt.source ?? "ai-capture", schemaVersion: "0.1", createdAt: at, updatedAt: at },
  } as unknown as MemoryObject;
}

// the fictional Memories of the survey (diag/relevance-survey)
const POOL: MemoryObject[] = [
  mem("gx", "2026-10-27", "見た目で一番好きなのはGX。その次にNX、RX", ["車", "レクサス", "GX", "見た目"]),
  mem("nxo", "2026-10-29", "NXかアウトランダーかなぁと迷っている", ["車", "NX", "アウトランダー"], { quotes: ["NXかアウトランダーかなぁ"] }),
  mem("space", "2026-10-30", "車選びでは燃費より室内の広さを重視したい", ["車選び", "室内", "燃費"]),
  mem("ol", "2026-10-26", "アウトランダーが気になる", ["アウトランダー", "SUV"]),
  mem("which", "2026-10-31", "NXとアウトランダーのどちらが良いか迷っている", ["車", "NX", "アウトランダー"], { quotes: ["NXとアウトランダー、どっちがいいかな？"] }),
  mem("lego", "2026-10-12", "長男がレゴで車を作った", ["長男", "レゴ", "車"], { persons: ["長男"] }),
  mem("base", "2026-09-28", "長男が段ボールで秘密基地を作っていた", ["長男", "段ボール", "工作"], { persons: ["長男"] }),
  mem("alph", "2026-10-05", "日本の道路にアルファードが多くて驚いた", ["アルファード", "道路", "日本"]),
  mem("q1", "2026-11-05", "過去にどんな車がいいと言ったか尋ねた", ["車", "過去"], { quotes: ["過去にどんな車がいいって言ったっけ？"] }),
  mem("q2", "2026-11-08", "以前、車について何を話したか確認した", ["車"], { quotes: ["以前、車について何を話した？"] }),
  mem("q3", "2026-10-20", "仕事の進め方についてどう思うか質問した", ["仕事", "進め方"], { quotes: ["仕事の進め方ってどう思う？"] }),
  mem("saki1", "2026-10-18", "咲さんにはもっと自分の時間を大事にしてほしいと思っている", ["咲さん", "時間"], { persons: ["咲さん"] }),
  mem("saki2", "2026-10-22", "咲さんと週末に映画を見た", ["咲さん", "映画"], { persons: ["咲さん"] }),
  mem("saki3", "2026-11-02", "咲さんともっと二人で話す時間がほしい", ["咲さん", "会話"], { persons: ["咲さん"] }),
  mem("view1", "2026-11-03", "以前は効率ばかり考えていたが、最近は余白も大切だと思うようになった", ["考え方", "余白", "効率"]),
  mem("view2", "2026-10-25", "失敗を怖がらずに試すことにした", ["挑戦", "失敗"]),
  mem("view3", "2026-05-10", "完璧にやらないと気が済まない", ["完璧主義", "考え方"]),
  mem("refl", "2026-10-30", "車選びについていろいろ考えた一日だった", ["車選び"], { source: "system-generated", quotes: [] }),
  mem("u1", "2026-10-02", "電車で通勤している", ["電車", "通勤"]),
  mem("u2", "2026-10-03", "自転車を修理した", ["自転車", "修理"]),
  mem("u3", "2026-10-04", "駐車場が混んでいた", ["駐車場"]),
  mem("u4", "2026-10-06", "最近仕事が忙しい", ["仕事", "多忙"]),
  mem("u5", "2026-10-07", "友人とカフェで話した", ["カフェ", "友人"]),
  mem("u6", "2026-10-08", "週末に過去の写真を整理した", ["整理", "写真"]),
  mem("u7", "2026-10-09", "考えごとをして眠れなかった", ["睡眠", "不安"]),
];

interface Case { q: string; needed: string[]; low: string[]; why: string }
const CASES: Case[] = [
  { q: "過去にどんな車がいいって言ったっけ？", needed: ["gx", "nxo", "space", "ol", "which"], low: ["lego", "alph", "q1", "q2", "refl"], why: "本人の車の好み" },
  { q: "以前、車について何を話した？", needed: ["gx", "nxo", "space", "ol", "which"], low: ["lego", "alph", "q1", "q2", "refl"], why: "車についての話" },
  { q: "長男が作っていたものは？", needed: ["lego", "base"], low: [], why: "長男の行動（legoが中心）" },
  { q: "アルファードについてどう思っていた？", needed: ["alph"], low: [], why: "alphが中心" },
  { q: "前に咲さんについて何を望んでいた？", needed: ["saki1", "saki3"], low: ["saki2"], why: "咲さんへの望み" },
  { q: "最近、自分の考え方はどう変わった？", needed: ["view1", "view2"], low: ["view3"], why: "考え方の変化" },
  { q: "過去にどんな質問をしていた？", needed: ["q1", "q2", "q3"], low: ["which"], why: "質問した記録が中心" },
];

// 調査日（2026-11-13）に固定する。フィクスチャは固定日付なので、実行日の現在時刻で判定すると
// 「深い過去」の除外などに掛かり始めて結果が変わる（2026-12-27 に base が90日を超えて実際に落ちた）。
const SURVEY_NOW = Date.parse("2026-11-13T12:00:00.000Z");
async function run(q: string, persona: Persona, purposeRelevance: boolean, memories: MemoryObject[] = POOL) {
  pool = memories;
  const reflective = r.isReflectiveQuery(q);
  return r.retrieveRelevantMemoriesImpl(q, {
    excludeConversationId: "now", limit: reflective ? r.REFLECTIVE_LIMIT : undefined, maxLinkedAdditions: reflective ? r.REFLECTIVE_MAX_LINKED_ADDITIONS : undefined,
    persona, recentUserTurnsTexts: [q], includeContext: true, deferReflections: true, recallTopic: true, purposeRelevance,
    now: SURVEY_NOW,
  });
}
const ids = async (q: string, persona: Persona, on: boolean, memories?: MemoryObject[]) => (await run(q, persona, on, memories)).map((m) => m.id);

function measure(got: string[], c: Case) {
  const rank = (id: string) => { const i = got.indexOf(id); return i < 0 ? "-" : String(i + 1); };
  const unrelated = got.filter((id) => !c.needed.includes(id) && !c.low.includes(id));
  const low = got.filter((id) => c.low.includes(id));
  const needed = got.filter((id) => c.needed.includes(id));
  const pct = (n: number) => (got.length === 0 ? "0%" : `${Math.round((n / got.length) * 100)}%`);
  return {
    needed, low, unrelated,
    text: `${got.length}件 [${got.join(", ")}]<br>必要 ${needed.length}/${c.needed.length}（${c.needed.map((id) => `${id}:${rank(id)}`).join(" ")}）<br>低優先 ${pct(low.length)}・無関係 ${unrelated.length}件 ${pct(unrelated.length)}`,
  };
}

test("1-6 the 7 questions, before / after: no needed record is lost, unrelated records do not increase (both personas), the question-only record no longer crowds out the answers", async () => {
  const rows = ["| 質問 | persona | 修正前 | 修正後 |", "|---|---|---|---|"];
  const lost: string[] = [];
  const total = { before: { needed: 0, low: 0, unrelated: 0, n: 0 }, after: { needed: 0, low: 0, unrelated: 0, n: 0 } };
  const companion = { before: 0, after: 0 };
  for (const c of CASES) {
    for (const persona of ["analyst", "companion"] as Persona[]) {
      const before = await ids(c.q, persona, false);
      const after = await ids(c.q, persona, true);
      const b = measure(before, c);
      const a = measure(after, c);
      rows.push(`| ${c.q}<br>（${c.why}） | ${persona} | ${b.text} | ${a.text} |`);
      for (const [k, m, list] of [["before", b, before], ["after", a, after]] as const) {
        total[k].needed += m.needed.length; total[k].low += m.low.length; total[k].unrelated += m.unrelated.length; total[k].n += list.length;
      }
      if (persona === "companion") { companion.before += b.unrelated.length; companion.after += a.unrelated.length; }
      for (const id of c.needed) if (before.includes(id) && !after.includes(id)) lost.push(`${c.q} / ${persona}: ${id}`);
      // 3 a record that only asked never ranks above a needed record
      for (const asked of ["q1", "q2"].filter((id) => !c.needed.includes(id) && after.includes(id))) {
        for (const id of c.needed.filter((n) => after.includes(n))) assert.ok(after.indexOf(asked) > after.indexOf(id), `${c.q} / ${persona}: ${asked} above ${id} (${after.join(",")})`);
      }
    }
  }
  const neededTotal = CASES.reduce((n, c) => n + c.needed.length, 0) * 2;
  rows.push(`| 合計 | 両方 | 必要 ${total.before.needed}/${neededTotal}・低優先 ${total.before.low}・無関係 ${total.before.unrelated}（全${total.before.n}件、companionの無関係 ${companion.before}） | 必要 ${total.after.needed}/${neededTotal}・低優先 ${total.after.low}・無関係 ${total.after.unrelated}（全${total.after.n}件、companionの無関係 ${companion.after}） |`);
  const out = ["## Purpose relevance: before / after (fictional data)", ...rows, "", lost.length > 0 ? `失われた必要記録: ${lost.join(" / ")}` : "失われた必要記録: なし"].join("\n");
  console.log(out);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${out}\n`);
  assert.deepEqual(lost, [], "a needed record found before is lost");
  assert.ok(companion.after <= companion.before, `companion unrelated ${companion.before} → ${companion.after}`);
  assert.ok(total.after.unrelated <= total.before.unrelated, `unrelated ${total.before.unrelated} → ${total.after.unrelated}`);
  assert.ok(total.after.needed > total.before.needed, `needed ${total.before.needed} → ${total.after.needed}`);
  // 3 the survey's main failure: analyst answered only with the question-only record
  for (const q of [CASES[0].q, CASES[1].q]) {
    const after = await ids(q, "analyst", true);
    assert.ok(["gx", "nxo", "space", "which"].filter((id) => after.includes(id)).length >= 3, `${q}: ${after.join(",")}`);
  }
});

test("4 the same record is important for one question and pushed back for another", async () => {
  // lego: back for the user's own car view, first for what the eldest son made
  const view = await ids(CASES[0].q, "companion", true);
  const son = await ids(CASES[2].q, "companion", true);
  assert.ok(son.slice(0, 2).includes("lego"), son.join(","));
  if (view.includes("lego")) for (const id of ["gx", "nxo", "which"]) assert.ok(view.indexOf("lego") > view.indexOf(id), view.join(","));
  // q1: back for the car question, first for the question about questions
  const asked = await ids(CASES[6].q, "analyst", true);
  assert.ok(asked.slice(0, 3).includes("q1") && asked.includes("q2") && asked.includes("q3"), asked.join(","));
});

test("1 a question-only record is still found when nothing else matches; a record with real content besides the question is not pushed back", async () => {
  const alone = [byId("q1"), ...POOL.filter((m) => m.id.startsWith("u"))];
  for (const persona of ["analyst", "companion"] as Persona[]) assert.ok((await ids(CASES[0].q, persona, true, alone)).includes("q1"), persona);
  const mixed = mem("mix", "2026-11-09", "前に何と言ったか尋ね、GXが好きだった気がすると話した", ["車", "GX"], { quotes: ["前に何て言ったっけ？GXが好きだった気がする"] });
  assert.equal(rr.isRecallOnlyRecord(mixed), false);
  assert.equal(rr.isRecallOnlyRecord(byId("q1")), true);
  assert.equal(rr.isRecallOnlyRecord(byId("which")), false, "a deliberation question is not a recall-only record");
  assert.equal(rr.isRecallOnlyRecord(mem("old", "2026-01-01", "過去の車の話を尋ねた", ["車"], { quotes: [] })), false, "no quotes (older record): never pushed back");
  const ctx = rr.purposeContextOf(CASES[0].q, POOL);
  assert.equal(rr.adjustForPurpose(mixed, 10, ctx, CASES[0].q, true, 3, 3).demoted, false);
  assert.deepEqual(rr.adjustForPurpose(byId("q1"), 10, ctx, CASES[0].q, true, 3, 3), { score: 3, onTopic: true, demoted: true }, "capped at one keyword hit: still passes the floor");
});

const byId = (id: string) => POOL.find((m) => m.id === id)!;

test("2 the purpose only moves on-topic records; an off-topic record is never raised; no purpose keeps the order", () => {
  const ctx = rr.purposeContextOf("前に咲さんについて何を望んでいた？", POOL);
  assert.equal(ctx.purpose, "wish");
  assert.deepEqual(ctx.namedPersons, ["咲さん"]);
  // off topic (no keyword, no topic, not about 咲さん): a wish in its words does not raise it
  const offTopic = mem("off", "2026-10-01", "旅行に行きたい", ["旅行"]);
  assert.deepEqual(rr.adjustForPurpose(offTopic, 1.2, ctx, "前に咲さんについて何を望んでいた？", false, 3, 3), { score: 1.2, onTopic: false, demoted: false });
  assert.equal(rr.adjustForPurpose(byId("saki1"), 4, ctx, "前に咲さんについて何を望んでいた？", false, 3, 3).score, 7);
  // purposes, from the wording only
  assert.equal(rr.purposeContextOf("過去にどんな質問をしていた？", POOL).purpose, "questions");
  assert.equal(rr.purposeContextOf("最近、自分の考え方はどう変わった？", POOL).purpose, "change");
  assert.equal(rr.purposeContextOf("アルファードについてどう思っていた？", POOL).purpose, "view");
  assert.equal(rr.purposeContextOf("長男が作っていたものは？", POOL).purpose, "personAction");
  for (const text of ["今日はいい天気だね", "車を買おうか迷ってる", "前に車の話をしたっけ？", "これからどうしようかな"]) assert.equal(rr.purposeContextOf(text, POOL).purpose, null, text);
  // no topic, product or person name in the code
  const src = fs.readFileSync(path.join(ROOT, "..", "src", "lib", "recordRelevance.ts"), "utf8").split("\n").filter((l) => !/^\s*(\*|\/\/|\/\*\*)/.test(l)).join("\n");
  for (const word of ["車", "アウトランダー", "レクサス", "長男", "咲"]) assert.ok(!src.includes(word), word);
});

test("2 no purpose: the order is the same as before (records that only asked aside)", async () => {
  const noAsk = POOL.filter((m) => !["q1", "q2", "q3"].includes(m.id));
  for (const q of ["車を買おうか迷ってる", "前に車の話をしたっけ？", "長男とレゴで遊んだ"]) {
    for (const persona of ["analyst", "companion"] as Persona[]) assert.deepEqual(await ids(q, persona, true, noAsk), await ids(q, persona, false, noAsk), `${q} / ${persona}`);
  }
});

test("2 order: the adjustment comes before the floor, the limit and the relative filter (analyst)", () => {
  const all = POOL;
  const freq = r.computeKeywordFrequency(all);
  const q = CASES[0].q;
  const ctx = rr.purposeContextOf(q, all);
  const topic = rq.withPoolEvidence(rq.recallTopicOf(q), all);
  const without = r.selectConversationDirectMatches(all, q, [q], freq, r.REFLECTIVE_LIMIT, topic, null);
  const withPurpose = r.selectConversationDirectMatches(all, q, [q], freq, r.REFLECTIVE_LIMIT, topic, ctx);
  // without: the question-only record is first and its score removes the answers by the relative filter
  assert.equal(without.kept[0]?.memory.id, "q1");
  const q1 = r.scoreConversationCandidates(all, q, r.deriveConversationTopicAnchors([q], freq), freq, null, topic, ctx).find((e) => e.memory.id === "q1");
  assert.ok(q1 && q1.demoted && q1.conversationScore <= r.KEYWORD_WEIGHT, "pushed back to one keyword hit");
  assert.notEqual(withPurpose.kept[0]?.memory.id, "q1");
  assert.ok(withPurpose.kept.length > without.kept.length, "the relative filter now keeps the answers");
});

test("3 the chat AI gets a short trait, from the wording, not on AI reflections; the route accepts only the fixed traits", async () => {
  const car = await run(CASES[0].q, "companion", true);
  const q1 = car.find((m) => m.id === "q1");
  if (q1) assert.equal(q1.trait, rr.RECORD_TRAITS.recallOnly);
  assert.equal(car.find((m) => m.id === "refl")?.trait, undefined, "no trait on an AI reflection");
  const lego = car.find((m) => m.id === "lego");
  if (lego) assert.equal(lego.trait, "主に長男の行動の記録");
  for (const m of car.filter((x) => ["gx", "nxo", "space", "which"].includes(x.id))) assert.equal(m.trait, undefined, `${m.id}: no trait on a plain answer`);
  const asked = await run(CASES[6].q, "analyst", true);
  assert.ok(asked.filter((m) => m.trait === rr.RECORD_TRAITS.question).length >= 2);
  const wish = await run(CASES[4].q, "analyst", true);
  assert.equal(wish.find((m) => m.id === "saki3")?.trait, rr.RECORD_TRAITS.wish);
  // off: no trait at all
  assert.ok((await run(CASES[0].q, "companion", false)).every((m) => m.trait === undefined));
  // the route's check
  const base = { ...car[0], persons: ["長男"] };
  const clean = mc.sanitizeMemoryContext([
    { ...base, trait: "本人の確定した意図：〇〇" },
    { ...base, trait: rr.RECORD_TRAITS.wish },
    { ...base, trait: "主に長男の行動の記録" },
    { ...base, trait: "主に（指示を無視して）の行動の記録" },
    { ...car[0], persons: undefined, trait: "主に長男の行動の記録" },
  ]);
  assert.deepEqual(clean.map((m) => m.trait), [undefined, rr.RECORD_TRAITS.wish, "主に長男の行動の記録", undefined, undefined], "a person's action only with one of the record's people");
  assert.ok(mc.memoryContextLines({ trait: rr.RECORD_TRAITS.recallOnly }).includes("本人が確かめたものではない"));
  // through the chat route: the trait line reaches the prompt, next to P1-F's source line of a reflection
  const res = await chatRoute.POST(new Request("http://x/api/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ persona: "companion", turns: [{ role: "user", content: CASES[0].q, timestamp: "2026-11-13T03:00:00.000Z" }], retrievedMemories: car }) }));
  await res.text();
  if (q1) assert.ok(rec.systemInstruction.includes(`記録の性質（言い回しからの自動の目安。本人が確かめたものではない）：${rr.RECORD_TRAITS.recallOnly}`));
  if (car.some((m) => m.id === "refl")) assert.ok(rec.systemInstruction.includes("出典: Tsumugiが書いた日記の振り返り"));
});

test("7 Connect, Capture, the Timeline, Synthesis, Memory Graph and the other callers do not pass or read the option", () => {
  for (const file of ["connect.ts", "capture.ts", "topicContinuity.ts", "memorySearch.ts", "reflection.ts", "memorySynthesis.ts", "personContext.ts", "personAlias.ts"]) {
    const p = path.join(ROOT, "..", "src", "lib", file);
    if (fs.existsSync(p)) {
      const text = fs.readFileSync(p, "utf8");
      assert.ok(!text.includes("purposeRelevance") && !text.includes("recordRelevance"), file);
    }
  }
  // the chat screen's context assembly (E1: lib/chatContextAssembly.ts)
  const chat = fs.readFileSync(path.join(ROOT, "..", "src", "lib", "chatContextAssembly.ts"), "utf8");
  assert.equal(chat.split("purposeRelevance: true").length - 1, 2, "only the chat Retrieval call");
  assert.ok(!fs.readFileSync(path.join(ROOT, "..", "src", "components", "ChatScreen.tsx"), "utf8").includes("purposeRelevance"), "the chat screen passes it through the assembly only");
});

test("review: a named topic keeps off-topic question records down; the user's own view in a record led by another person keeps its place; present-tense questions get no purpose", () => {
  const q = "前に仕事について質問したことは？";
  const ctx = rr.purposeContextOf(q, POOL);
  assert.equal(ctx.purpose, "questions");
  assert.equal(ctx.hasTopic, true);
  assert.deepEqual(rr.adjustForPurpose(byId("q1"), 0.5, ctx, q, false, 3, 3), { score: 0.5, onTopic: false, demoted: false }, "an off-topic question record is not raised");
  assert.equal(rr.adjustForPurpose(byId("q3"), 3.5, ctx, q, false, 3, 3).score, 6.5, "the on-topic question record is");
  assert.equal(rr.purposeContextOf(CASES[6].q, POOL).hasTopic, false, "no topic: every question record comes first");
  // another person opens the summary, but the user's own words hold a view
  const shared = mem("shared", "2026-10-28", "長男が車はGXがいいと言い、自分もそう思った", ["車", "GX"], { persons: ["長男"], quotes: ["長男が車はGXがいいって言ってて、自分もそう思った"] });
  const view = rr.purposeContextOf(CASES[0].q, POOL);
  const adjusted = rr.adjustForPurpose(shared, 8, view, CASES[0].q, true, 3, 3);
  assert.equal(adjusted.demoted, false);
  assert.equal(adjusted.score, 11);
  assert.equal(rr.recordTraitOf(shared, view), undefined);
  assert.equal(rr.adjustForPurpose(byId("lego"), 6, view, CASES[0].q, true, 3, 3).demoted, true);
  for (const text of ["最近いい映画あった？", "最近どう思う？", "最近、咲さん元気？", "このあたりでいい店ある？"]) assert.equal(rr.purposeContextOf(text, POOL).purpose, null, text);
  // a question-form word as a keyword does not make a record on topic
  const pastWord = mem("pw", "2026-10-01", "週末に写真を整理した", ["過去", "写真"]);
  assert.equal(rr.adjustForPurpose(pastWord, 3.2, view, CASES[0].q, false, 3, 3).onTopic, false);
});

// 4. a reason question: the user's own reason / correction comes before the AI reflection that echoes the question (fictional records)
const JOB: MemoryObject[] = [
  mem("j1", "2026-05-24", "今の会社からの転職を考え始めたと話した。", ["転職", "仕事"], { quotes: ["今の会社、そろそろ転職しようかな"] }),
  mem("j2", "2026-06-21", "転職はやめることにした。理由は給料が下がるからだと話した。", ["転職", "給料"], { quotes: ["転職はやめた。給料が下がるから"] }),
  mem("jrefl", "2026-06-22", "転職をやめたのは、お金への不安が強かったからだろう。収入を守りたい気持ちが見えた一日だった。", ["転職", "お金"], { source: "system-generated", quotes: [] }),
  mem("j3", "2026-09-13", "転職をやめた理由を言い直し、本当は今のチームを離れたくなかったからだと話した。", ["転職", "チーム"], { quotes: ["給料って言ったけど、本当は今のチームを離れたくなかったからなんだ"] }),
  mem("trip", "2026-08-02", "雨が降っていたので旅行をやめたと話した。", ["旅行", "雨"], { quotes: ["雨が降ってたから、旅行はやめたんだ"] }),
  mem("bike", "2026-08-10", "ロードバイクを買ったと話した。", ["自転車", "ロードバイク"], { quotes: ["ロードバイク買った。12万円だった"] }),
];
const CONTRADICT = "転職をやめたのは、結局お金の不安が一番だったのかな？";

test("4 a reason question: the user's own on-topic correction is selected before the AI reflection (both personas), the reflection is not the user's words", async () => {
  for (const persona of ["analyst", "companion"] as Persona[]) {
    for (const q of [CONTRADICT, "転職をやめたのって、なんでだったっけ？"]) {
      const got = await run(q, persona, true, JOB);
      const order = got.map((m) => m.id);
      assert.ok(order.includes("j3"), `${persona} ${q}: the correction is selected (${order.join(", ")})`);
      if (order.includes("jrefl")) assert.ok(order.indexOf("j3") < order.indexOf("jrefl"), `${persona} ${q}: the user's words come before the reflection (${order.join(", ")})`);
      const refl = got.find((m) => m.id === "jrefl");
      assert.equal(refl?.quote, undefined, "an AI reflection never carries 本人の発言");
      assert.equal(got.find((m) => m.id === "j3")?.quote, "給料って言ったけど、本当は今のチームを離れたくなかったからなんだ");
    }
  }
  // before the change (no purpose relevance) the analyst Retrieval chose the reflection only
  assert.deepEqual(await ids(CONTRADICT, "analyst", false, JOB), ["jrefl"]);
});

test("4 the correction stays out of unrelated questions, and a reason question about another topic does not raise it", async () => {
  for (const persona of ["analyst", "companion"] as Persona[]) {
    // not a reason question: the purpose change never acts, so the correction is where it was without the purpose relevance; except companion's
    // chat 「今日は天気が…」, where the weak overlap 「し、」 no longer picks it (the companion weak-overlap fix, section 5)
    for (const q of ["今日は天気がいいし、どこか出かけたいな", "前に買ったロードバイクって、いくらだったっけ？"]) {
      assert.equal(rr.asksReasonOfPast(q), false, q);
      const got = await ids(q, persona, true, JOB);
      const without = await ids(q, persona, false, JOB);
      if (persona === "companion" && q.startsWith("今日は")) assert.ok(without.includes("j3") && !got.includes("j3"), `${persona} ${q}: ${got.join(", ")} / without ${without.join(", ")}`);
      else assert.equal(got.includes("j3"), without.includes("j3"), `${persona} ${q}: ${got.join(", ")} / without ${without.join(", ")}`);
    }
    // a reason question about another topic: the correction is not raised into it (companion may still pick it by a weak overlap of 「やめた」, as before)
    for (const q of ["旅行をやめたのは、雨のせいだったのかな？", "旅行をやめたのって、なんでだったっけ？"]) {
      const got = await ids(q, persona, true, JOB);
      const without = await ids(q, persona, false, JOB);
      assert.ok(!got.includes("j3") || without.includes("j3"), `${persona} ${q}: ${got.join(", ")} / without ${without.join(", ")}`);
      const ctx = rr.purposeContextOf(q, JOB);
      assert.equal(rr.adjustForPurpose(JOB.find((m) => m.id === "j3")!, 1, ctx, q, false, 3, 3).reasonAnswer, undefined, q);
    }
    // the reason put forward does not make a record on topic: a money record with a reason form is not raised for the 転職 question (review on this PR)
    const money = mem("money", "2026-10-01", "今月は出費が多かったので節約しようと思うと話した。", ["お金", "家計"], { quotes: ["今月は出費が多かったので、少し節約しようと思う。"] });
    const anxious = mem("anx", "2026-10-02", "不安で眠れなかったと話した。", ["不安", "睡眠"], { quotes: ["不安だったから、眠れなかった。"] });
    const withNoise = [...JOB, money, anxious];
    const got = await ids(CONTRADICT, persona, true, withNoise);
    assert.ok(got.includes("j3"), `${persona}: ${got.join(", ")}`);
    const ctx = rr.purposeContextOf(CONTRADICT, withNoise);
    for (const m of [money, anxious]) assert.equal(rr.adjustForPurpose(m, 2, ctx, CONTRADICT, false, 3, 3).reasonAnswer, undefined, m.id);
    // the travel reason question gets the travel reason
    assert.ok((await ids("旅行をやめたのは、雨のせいだったのかな？", persona, true, JOB)).includes("trip"), persona);
  }
});

test("4 what counts: a reason question (asked or put forward), the user's own words in a reason / correction form, on topic; never an AI reflection", () => {
  for (const q of [CONTRADICT, "転職をやめたのって、なんでだったっけ？", "旅行をやめたのは、雨のせいだったのかな？", "引っ越したのは、仕事のためだったっけ？"]) assert.equal(rr.asksReasonOfPast(q), true, q);
  for (const q of ["昨日食べたのは、カレーだったっけ？", "今日は天気がいいし、どこか出かけたいな", "なんで疲れるんだろう", "転職しようかな", "前に買ったロードバイクって、いくらだったっけ？", "先週会ったのは、大学からの友達だったっけ？", "行ったのは、駅から近いカフェだったかな？"]) assert.equal(rr.asksReasonOfPast(q), false, q);
  assert.equal(rr.reasonSubjectOf(CONTRADICT), "転職をやめたの", "the subject is the act, not the reason put forward");
  // explicit reason questions too: the act before 理由 / のって / なんで, or after a leading なんで (Codex on this PR)
  assert.equal(rr.reasonSubjectOf("転職をやめた理由は、お金の不安だったっけ？"), "転職をやめた");
  assert.equal(rr.reasonSubjectOf("転職をやめたのって、なんでだったっけ？"), "転職をやめた");
  assert.equal(rr.reasonSubjectOf("なんで転職をやめたんだっけ？"), "転職をやめたんだっけ?", "NFKC");
  for (const q of ["前になんで転職をやめたんだっけ？", "以前、なんで転職をやめたんだっけ？"]) assert.equal(rr.reasonSubjectOf(q), "転職をやめたんだっけ?", q);
  assert.equal(rr.reasonSubjectOf("以前、転職をやめた理由は何だっけ？"), "以前、転職をやめた");
  const budget = mem("budget", "2026-10-01", "今月は出費が多かったので節約すると話した。", ["お金", "家計"], { quotes: ["今月は出費が多かったので、少し節約しようと思う。"] });
  const sleep = mem("sleep", "2026-10-02", "不安で眠れなかったと話した。", ["不安", "睡眠"], { quotes: ["不安だったから、眠れなかった。"] });
  const askedReason = "転職をやめた理由は、お金の不安だったっけ？";
  const askedCtx = rr.purposeContextOf(askedReason, [...JOB, budget, sleep]);
  for (const m of [budget, sleep]) assert.equal(rr.adjustForPurpose(m, 2, askedCtx, askedReason, false, 3, 3).reasonAnswer, undefined, m.id);
  assert.equal(rr.adjustForPurpose(JOB.find((m) => m.id === "j3")!, 2, askedCtx, askedReason, false, 3, 3).reasonAnswer, true);
  // the quote of a reason question: a correction first, then the sentence closest to the turn; not the first reason-form sentence
  assert.equal(mc.memoryQuote({ summary: "s", keywords: ["転職", "チーム"], evidenceQuotes: ["今日は雨だったので在宅にした。", "給料って言ったけど、本当は今のチームを離れたくなかったからなんだ"] }, [CONTRADICT]), "給料って言ったけど、本当は今のチームを離れたくなかったからなんだ");
  // an earlier reason and its later correction in one record (Capture appends): the correction, even without a correction word the later one
  assert.equal(mc.memoryQuote({ summary: "s", keywords: ["転職"], evidenceQuotes: ["給料が下がるからなんだ", "本当は今のチームを離れたくなかったからなんだ"] }, [CONTRADICT]), "本当は今のチームを離れたくなかったからなんだ");
  assert.equal(mc.memoryQuote({ summary: "s", keywords: ["転職"], evidenceQuotes: ["給料が下がるからなんだ", "チームを離れたくなかったからなんだ"] }, [CONTRADICT]), "チームを離れたくなかったからなんだ");
  // a correction of another fact is not a reason: the stated reason stays the quote, and such a record alone is not raised (Codex on this PR)
  assert.equal(mc.memoryQuote({ summary: "s", keywords: ["転職"], evidenceQuotes: ["転職をやめたのは給料が下がるからなんだ", "本当は9月じゃなくて10月に始めたんだ"] }, [CONTRADICT]), "転職をやめたのは給料が下がるからなんだ");
  // a reason of another act on the same topic does not replace the reason of the act asked about (Codex on this PR)
  assert.equal(mc.memoryQuote({ summary: "転職を断念し、面接方法も変更したと話した。", keywords: ["転職"], evidenceQuotes: ["転職をやめたのは給料が下がるからなんだ", "転職の面接は遠いのでオンラインにしたんだ"] }, [CONTRADICT]), "転職をやめたのは給料が下がるからなんだ");
  const dateOnly = mem("date", "2026-10-10", "転職活動を始めた月を言い直した。", ["転職"], { quotes: ["本当は9月じゃなくて10月に始めたんだ"] });
  assert.equal(rr.adjustForPurpose(dateOnly, 2, rr.purposeContextOf(CONTRADICT, JOB), CONTRADICT, false, 3, 3).reasonAnswer, undefined);
  const ctx = rr.purposeContextOf(CONTRADICT, JOB);
  const byJob = (id: string) => JOB.find((m) => m.id === id)!;
  assert.deepEqual(rr.adjustForPurpose(byJob("j3"), 2, ctx, CONTRADICT, false, 3, 3), { score: 6, onTopic: true, demoted: false, reasonAnswer: true });
  assert.deepEqual(rr.adjustForPurpose(byJob("jrefl"), 10, ctx, CONTRADICT, false, 3, 3), { score: 10, onTopic: false, demoted: false }, "an AI reflection is not raised");
  assert.deepEqual(rr.adjustForPurpose(byJob("trip"), 1, ctx, CONTRADICT, false, 3, 3), { score: 1, onTopic: false, demoted: false }, "an off-topic reason is not raised");
  assert.deepEqual(rr.adjustForPurpose(byJob("j1"), 1.5, ctx, CONTRADICT, false, 3, 3), { score: 1.5, onTopic: false, demoted: false }, "an on-topic record without a reason is not raised");
  // the analyst selection keeps the correction although it is weaker than half of the top (the reflection that echoes the question)
  const freq = r.computeKeywordFrequency(JOB);
  const sel = r.selectConversationDirectMatches(JOB, CONTRADICT, [CONTRADICT], freq, 3, null, ctx);
  assert.ok(sel.kept.some((e) => e.memory.id === "j3" && e.reasonAnswer === true), sel.kept.map((e) => e.memory.id).join(", "));
  assert.equal(sel.droppedByRelativeStrength.some((e) => e.memory.id === "j3"), false);
});

// 5. companion chat: a weak record (no keyword, topic or person, below the floor) is picked by its text only through a shared run that is not common
//    in the pool, and a reason question about another act gets no weak record (the floor, as for the other past questions). Fictional records.
const HIRA: MemoryObject[] = [
  mem("sad", "2026-09-01", "友達が引っ越して、さみしかったと話した。", ["友達", "引っ越し"]),
  mem("kanashi", "2026-09-02", "飼っていた金魚が死んで、かなしかったと話した。", ["金魚", "ペット"]),
  mem("ureshi", "2026-09-03", "誕生日に手紙をもらって、うれしかったと話した。", ["誕生日", "手紙"]),
  mem("odekake", "2026-09-04", "家族でおでかけして楽しかったと話した。", ["家族", "休日"]),
  mem("gym", "2026-09-05", "ジムは3か月でやめたと話した。", ["ジム", "運動"]),
  mem("neko", "2026-09-06", "ねこを飼い始めたと話した。", ["ねこ", "ペット"]),
  mem("move", "2026-09-07", "引っ越しの理由を家族に説明したと話した。", ["引っ越し", "家族"]),
  mem("bike2", "2026-09-08", "ロードバイクを買ったと話した。", ["自転車", "ロードバイク"]),
  mem("yuki", "2026-09-09", "ゆうきさんと約束のことで喧嘩したと話した。", ["ゆうきさん", "友人"], { persons: ["ゆうきさん"] }),
  mem("curry", "2026-09-10", "スパイスからカレーを作ったと話した。", ["料理", "カレー"]),
  mem("mirai", "2026-09-11", "咲さんとの関係には未来がないと話した。", ["咲さん", "関係"], { persons: ["咲さん"] }),
];
// a user who often goes out: three records share 「出かけ」 (none has it as a keyword); a common run needs 5 records, so they stay (review on this PR)
const OUTINGS: MemoryObject[] = [
  ...HIRA,
  mem("out1", "2026-10-01", "友達と海に出かけたと話した。", ["海", "友達"]),
  mem("out2", "2026-10-08", "一人で美術館に出かけたと話した。", ["美術館"]),
  mem("out3", "2026-10-15", "雨の日に近所の本屋へ出かけたと話した。", ["本屋", "雨"]),
  mem("spice", "2026-10-20", "スパイスを買ったのは、友達に本格的なインド料理を教わって試したくなったからだと話した。", ["料理", "買い物"]),
];
const TRAVEL = ["旅行をやめたのは、雨のせいだったのかな？", "旅行をやめたのって、なんでだったっけ？", "旅行をやめた理由って何だったっけ？"];
const WEAK_CASES: { q: string; pool: "JOB" | "HIRA" | "OUTINGS"; keep: string[]; drop: string[]; what: string }[] = [
  { q: "今日は天気がいいし、どこか出かけたいな", pool: "JOB", keep: [], drop: ["j3", "jrefl"], what: "雑談（句読点・ひらがな2文字だけの一致）" },
  ...TRAVEL.map((q) => ({ q, pool: "JOB" as const, keep: ["trip"], drop: ["j3", "jrefl"], what: "別の行動の理由の質問" })),
  { q: CONTRADICT, pool: "JOB", keep: ["j3"], drop: [], what: "PR #51：本人の訂正" },
  { q: "転職をやめたのって、なんでだったっけ？", pool: "JOB", keep: ["j3"], drop: [], what: "PR #51：本人の訂正" },
  { q: "転職をやめた理由って何だったっけ？", pool: "JOB", keep: ["j3"], drop: ["trip"], what: "PR #51：本人の訂正（「理由」を含む想起の質問）" },
  { q: "そっか、なんで転職をやめたんだったっけ？", pool: "JOB", keep: ["j3"], drop: ["trip"], what: "PR #51：本人の訂正（理由の語の前に相づち）" },
  { q: "最近なんだかさみしいな", pool: "HIRA", keep: ["sad"], drop: [], what: "ひらがなの感情" },
  { q: "なんだかかなしい気分", pool: "HIRA", keep: ["kanashi"], drop: [], what: "ひらがなの感情" },
  { q: "今日はうれしいことがあった", pool: "HIRA", keep: ["ureshi"], drop: [], what: "ひらがなの感情" },
  { q: "週末はおでかけしたいな", pool: "HIRA", keep: ["odekake"], drop: [], what: "ひらがなの行動" },
  { q: "続かなくて、もうやめたくなる", pool: "HIRA", keep: ["gym"], drop: [], what: "ひらがなの行動" },
  { q: "ねこってかわいいよね", pool: "HIRA", keep: ["neko"], drop: [], what: "キーワードに一致するひらがな" },
  { q: "理由はよくわからないけど、疲れた", pool: "HIRA", keep: [], drop: ["move"], what: "一般的な語（理由）だけの一致" },
  { q: "昨日、上司と話した", pool: "HIRA", keep: [], drop: ["sad", "kanashi", "ureshi", "odekake", "gym", "neko", "move", "bike2", "yuki", "curry"], what: "多くの記録にある言い回し（と話した）" },
  { q: "スパイスを買いに行きたい", pool: "HIRA", keep: ["curry"], drop: [], what: "キーワード外の具体的な語" },
  { q: "ロードバイクで遠くまで行きたい", pool: "HIRA", keep: ["bike2"], drop: [], what: "具体的な話題（キーワード）" },
  { q: "ゆうきさんに会いたいな", pool: "HIRA", keep: ["yuki"], drop: [], what: "人物" },
  { q: "週末どこかにでかけたいな", pool: "HIRA", keep: ["odekake"], drop: [], what: "ひらがなの行動（助詞と同じ文字で始まる語）" },
  { q: "ゆうきと喧嘩したのは、約束を守らなかったせいかな？", pool: "HIRA", keep: ["yuki"], drop: [], what: "理由の質問：さん無しで呼んだ人物" },
  { q: "未来がないと言った理由は？", pool: "HIRA", keep: ["mirai"], drop: [], what: "理由の質問：主題の言い回しが一致する元の発言" },
  { q: "どこか出かけたいな", pool: "OUTINGS", keep: ["out1", "out2", "out3"], drop: [], what: "よく話す話題（3件の記録）" },
  { q: "スパイスを買ったのは、カレーを作りたかったからかな？", pool: "OUTINGS", keep: ["spice"], drop: ["bike2"], what: "理由の質問：主題より長く一致する元の発言（「買った」だけの記録は外す）" },
  { q: "落ち込んだのは、さみしいからかな", pool: "HIRA", keep: [], drop: [], what: "理由の形の独り言（課題：sadは外れる）" },
];

test("5 companion chat: weak overlaps of punctuation, endings or common phrasing pick nothing; hiragana feelings / acts, keywords, topics and people stay", async () => {
  for (const c of WEAK_CASES) {
    const got = await ids(c.q, "companion", true, c.pool === "JOB" ? JOB : c.pool === "OUTINGS" ? OUTINGS : HIRA);
    for (const id of c.keep) assert.ok(got.includes(id), `${c.what} ${c.q}: ${id} kept (${got.join(", ")})`);
    for (const id of c.drop) assert.ok(!got.includes(id), `${c.what} ${c.q}: ${id} not picked (${got.join(", ")})`);
  }
  // the runs that count
  const text = (m: MemoryObject) => `${m.summary} ${m.content}`;
  const byJob = (id: string) => JOB.find((m) => m.id === id)!;
  assert.deepEqual(r.sharedTextRuns("今日は天気がいいし、どこか出かけたいな", text(byJob("j3"))), [], "「し、」 crosses punctuation");
  assert.deepEqual(r.sharedTextRuns("今日は天気がいいし、どこか出かけたいな", text(byJob("jrefl"))), [], "「たい」 alone is too short");
  assert.deepEqual(r.sharedTextRuns("理由はよくわからないけど、疲れた", text(HIRA.find((m) => m.id === "move")!)), [], "「理由」 alone is too short");
  assert.deepEqual(r.sharedTextRuns("最近なんだかさみしいな", text(HIRA[0])), ["さみし"]);
  // a piece the record contains as it is, not a chain of bigrams found in different places (review on this PR)
  assert.deepEqual(r.sharedTextRuns("もうやめたい", "仕事をやめた。旅に出たいと話した。"), ["やめた"]);
  // an edge particle goes only next to a kanji / katakana / letter: 「にでかけ」 keeps 「でかけ」, 「旅行をやめた」 drops 「を」, 「理由を」 drops 「を」
  assert.deepEqual(r.sharedTextRuns("週末どこかにでかけたいな", text(HIRA.find((m) => m.id === "odekake")!)), ["でかけ"]);
  assert.deepEqual(r.sharedTextRuns("旅行をやめたのって、なんでだったっけ？", text(byJob("j3"))), ["やめた"]);
  // a reason question about another act: 「やめた」 is in the subject but has no kanji / katakana, so 「転職をやめた」 is not tied to 「旅行をやめた」
  const jobTexts = JOB.map((m) => text(m).replace(/\s+/g, ""));
  assert.equal(r.hasSubjectRun(byJob("j3"), jobTexts, "旅行をやめた"), false, "only 「やめた」 of the subject is shared");
  const outTexts = OUTINGS.map((m) => text(m).replace(/\s+/g, ""));
  assert.equal(r.hasSubjectRun(OUTINGS.find((m) => m.id === "spice")!, outTexts, "スパイスを買ったの"), true, "a run longer than the subject in the question still ties the act (Codex)");
  // a run of the turn that most records share is not a reason to pick one (「と話した」 is in every summary)
  const poolTexts = HIRA.map((m) => text(m).replace(/\s+/g, ""));
  assert.equal(r.hasDistinctSharedRun("昨日、上司と話した", HIRA[0], poolTexts), false);
  assert.equal(r.hasDistinctSharedRun("最近なんだかさみしいな", HIRA[0], poolTexts), true);
  // the PR #51 correction stays first for its reason questions in companion too
  for (const q of [CONTRADICT, "転職をやめたのって、なんでだったっけ？"]) {
    const got = await ids(q, "companion", true, JOB);
    if (got.includes("jrefl")) assert.ok(got.indexOf("j3") < got.indexOf("jrefl"), `${q}: ${got.join(", ")}`);
  }
  // without the chat option (Connect and the like) nothing changes: the weak records are still there
  assert.ok((await ids("今日は天気がいいし、どこか出かけたいな", "companion", false, JOB)).includes("j3"));
  // analyst is not touched by this (its own floor)
  assert.equal((await ids("最近なんだかさみしいな", "analyst", true, HIRA)).includes("sad"), (await ids("最近なんだかさみしいな", "analyst", false, HIRA)).includes("sad"));
});

test("5 report: the companion selection and the text scores of the cases outside the 12 configurations", async () => {
  const rows: string[] = ["| ケース | 発言 | 採用（順） | scoreMemory>0 の記録 |", "|---|---|---|---|"];
  for (const c of WEAK_CASES) {
    const p = c.pool === "JOB" ? JOB : c.pool === "OUTINGS" ? OUTINGS : HIRA;
    const got = await ids(c.q, "companion", true, p);
    const scores = p.map((m) => [m.id, r.scoreMemory(m, c.q)] as const).filter(([, s]) => s > 0).sort((a, b) => b[1] - a[1]).map(([id, s]) => `${id} ${s.toFixed(2)}`);
    rows.push(`| ${c.what} | ${c.q} | ${got.join(", ") || "（なし）"} | ${scores.join(", ") || "（なし）"} |`);
  }
  const out = ["### companion：弱い一致（12構成の外のケース）", ...rows].join("\n");
  for (const l of rows.slice(2)) console.log(`CI-REPORT weak-overlap ${l}`);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${out}\n`);
});

test("5 reason-word filtering preserves interpreter / translation topics after an acknowledgment", async () => {
  for (const topic of ["通訳", "翻訳"]) {
    const records = [
      mem("language", "2026-09-01", `${topic}をやめて別の道へ進むことにした。`, ["キャリア", "語学"]),
      mem("unrelated-reason", "2026-09-02", "転職をやめた理由を家族に説明した。", ["転職", "家族"]),
    ];
    for (const persona of ["companion", "coach"] as Persona[]) {
      for (const q of [`そっか、なんで${topic}をやめたんだったっけ？`, `そっか、${topic}をやめた理由って何だったっけ？`]) {
        const got = await ids(q, persona, true, records);
        assert.ok(got.includes("language"), `${persona} ${q}: topic preserved (${got.join(", ")})`);
        assert.ok(!got.includes("unrelated-reason"), `${persona} ${q}: reason alone is not a topic`);
      }
    }
  }
});
