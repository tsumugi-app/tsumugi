/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * REORG candidate core on the real assembly path (staging trial).
 * Deterministic only: scene mass must not leak into normal turns, record
 * section stays always-on (intermediate form), envelope stays conditional,
 * materials reach the prompt byte-identical.
 */
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import Module from "node:module";

const ROOT = path.join(__dirname, "..");
const rec: { systemInstruction: string } = { systemInstruction: "" };
const fakeProvider = {
  async generateStream(req: { systemInstruction?: string }) {
    rec.systemInstruction = req.systemInstruction ?? "";
    return (async function* () { yield { text: "ok", finishReason: "stop" as const }; })();
  },
};
const stubs: Record<string, unknown> = {
  "@/lib/ai/resolve": { getProvider: () => fakeProvider, resolveApiKey: () => "k", resolveModel: () => "m", resolveUserModel: () => undefined, resolveRequestedProvider: () => "gemini" },
  "./db": { getAllMemoryObjects: async () => [], getAllConversations: async () => [], getMemoryObject: async () => undefined },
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
const reorg = require(path.join(ROOT, "lib/reorgCandidatePrompt.js")) as typeof import("./reorgCandidatePrompt");
const chatRoute = require(path.join(ROOT, "app/api/chat/route.js")) as { POST: (req: Request) => Promise<Response> };

async function call(body: Record<string, unknown>) {
  const res = await chatRoute.POST(new Request("http://x/api/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
  await res.text();
  return rec.systemInstruction;
}
const T = "2026-10-27T03:00:00.000Z";
const turn = (content: string, persona = "analyst") => ({ persona, turns: [{ role: "user", content, timestamp: T }] });

test("everyday turn: candidate core present, production control mass absent, record section always-on", async () => {
  const s = await call(turn("なんか眠いな"));
  assert.ok(s.includes(reorg.REORG_ROLE_A));
  assert.ok(s.includes(reorg.REORG_TRUST_B));
  assert.ok(s.includes(reorg.REORG_MATERIALS_E));
  assert.ok(s.includes(reorg.REORG_WEB_OFF));
  assert.ok(!s.includes("## 会話の進め方"), "conversation-progression checklist removed");
  assert.ok(!s.includes("「固有名詞＋について」は特に"), "Web-off decision tree removed (S1 core-isation)");
  assert.ok(!s.includes("Analyst」ペルソナ"), "persona triple definition removed");
  assert.ok(s.includes("### 記録モード"), "record section always-on intermediate form");
  assert.ok(!s.includes("=== 記録の出力形式（このターンのみ） ==="), "envelope instruction absent on non-record turn");
  console.log("everyday no-materials chars:", s.length);
  assert.ok(s.length < 5500, `everyday mass ${s.length} well below production 8056`);
});

test("consultation with materials: materials delivered, analyst wrapper gone, past procedure present", async () => {
  const s = await call({ ...turn("姉に相談すべきか迷ってる、どう思う？"), retrievedMemories: [{ id: "m1", date: T, summary: "姉に相談した", keywords: ["姉"], source: "ai-capture" }] });
  assert.ok(s.includes("姉に相談した"));
  assert.ok(s.includes("=== CURRENT RETRIEVED MEMORIES ==="));
  assert.ok(!s.includes("今回「過去のユーザー情報」として利用してよいのは"), "analyst wrapper abolished");
  assert.ok(s.includes("## 本人の過去の理由・考え・変化・訂正を聞かれたとき"), "past-answer procedure at production condition");
  console.log("consultation with-materials chars:", s.length);
});

test("record request: envelope instruction conditional-on, record section present", async () => {
  const s = await call(turn("今日のことを記録しておいて"));
  assert.ok(s.includes("### 記録モード"));
  assert.ok(s.includes("=== 記録の出力形式（このターンのみ） ==="), "envelope instruction present on record turn");
  console.log("record chars:", s.length);
});

test("search turn: production Web-on section transplanted, Web-off core absent", async () => {
  const s = await call(turn("今のガソリン価格を調べて"));
  assert.ok(s.includes("### Web検索（現在の情報）"), "web-on transplant");
  assert.ok(!s.includes(reorg.REORG_WEB_OFF));
  console.log("search chars:", s.length);
});

test("companion and realtime diary get thin A' modifiers only", async () => {
  const diary = await call(turn("今日は走った", "companion"));
  assert.ok(diary.includes(reorg.REORG_MODE_A_PRIME.companion));
  assert.ok(!diary.includes("Companion」ペルソナ"));
  const rt = await call({ ...turn("朝ごはん食べた", "companion"), conversationVoiceMode: "realtime-diary" });
  assert.ok(rt.includes(reorg.REORG_MODE_A_PRIME["realtime-diary"]));
  assert.ok(!rt.includes("リアルタイム日記での返し方"));
});

test("trust core scope: grounds required for personal facts only, other classes usable with per-type certainty", () => {
  const b = reorg.REORG_TRUST_B;
  // personal facts: grounds required
  assert.ok(b.includes("ユーザー本人・登場人物についての事実として述べてよいのは、今回のユーザー発言と、渡された材料に実際に書かれていることだけ"));
  assert.ok(b.includes("材料に無い過去の出来事・心理・因果・他の人の内面を、事実として断定しない"));
  // scope limit explicit: restriction is about personal-fact grounds only
  assert.ok(b.includes("この制限は個人事実の根拠についてのもので"));
  // general knowledge / web-verified external info / opinion / association usable,
  // each with its own certainty qualifier
  assert.ok(b.includes("一般知識"));
  assert.ok(b.includes("今回Web検索で確認した外部情報（確認できた範囲・出典の確かさの範囲で）"));
  assert.ok(b.includes("あなたの意見・見方"));
  assert.ok(b.includes("連想・想像・仮説（その旨が分かる形で）"));
  assert.ok(b.includes("利用まで禁じるものではありません"));
  // certainty per type maintained elsewhere in B
  assert.ok(b.includes("確認していない、時間とともに変わる具体的な外部事実（価格、予定、現在の状況など）を断定しない"));
  assert.ok(b.includes("見方を事実のように断定しない"));
});

test("builder order: datetime, A, B, E, materials, record, web, scenes", () => {
  const s = reorg.buildReorgSystemInstruction({
    datetime: "DT", persona: "analyst", realtimeDiary: false,
    materials: ["MAT"], recordSection: "REC", webOnSection: "WEBON", searchNeeded: false,
    sceneSections: ["SCENE"],
  });
  const idx = ["DT", "あなたは Tsumugi", "## 事実と見方", "## この人について", "MAT", "REC", "## Web 検索", "SCENE"].map((m) => s.indexOf(m));
  assert.ok(idx.every((v, i) => v >= 0 && (i === 0 || v > idx[i - 1])), JSON.stringify(idx));
});
