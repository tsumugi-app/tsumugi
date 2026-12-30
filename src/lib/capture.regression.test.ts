/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * Capture回帰テスト（M1：別Conversationの既存Memoryを破壊しない／Evidence Boundary retry）。
 *
 * 実行方法（Node組み込みのtest runnerのみ。新しい依存は無い。外部AI APIも呼ばない）：
 *   npm run test:capture
 * （tsconfig.test.jsonでCapture本体とこのファイルを`.test-out/`へコンパイルし、`node --test`で実行する）
 *
 * 守りたい不変条件：
 * - 別Conversation由来のMemory（relatedMemories）は、topic判定・topicId継承の参考情報にしか使わず、
 *   content/summary/keywords/typesを書き換えない。LLMが誤ってそのidをexistingMemoryIdに返しても同じ。
 * - 別Conversationで新しく得た情報・状態変化は、常に新しいMemoryとして保存する（Current State判定はしない）。
 * - Evidence参照の「件数」だけを理由に候補をdropしない（長い会話で5件以上の正しい引用が返る）。
 *   ただし1件でも不正なindexなら、件数によらず候補全体をdropする（検証は緩めない）。
 * - 「正常に0件」と「候補は出たがvalidationで全drop」を区別し、後者はConversation.statusをcapturedにしない。
 * - Evidence Boundary（User原文参照）は緩めない。retryは「提案あり・採用0・参照contract違反」の
 *   ときだけ最大1回で、retry結果も同じ検証を通ったものだけを採用する。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import Module from "node:module";

type Json = Record<string, unknown>;
interface StoredMemory extends Json {
  id: string;
}
interface CaptureResult {
  conversation: { memoryObjectIds: string[]; status: string };
  memoryObjects: StoredMemory[];
  outcome: { kind: "saved" | "empty" | "all-dropped"; proposed: number; dropped: number; partialDrop: boolean };
}
interface ProviderRequest {
  systemInstruction: string;
  userContent: string;
  schema: unknown;
}
type Step = { memories: Json[] } | { text: string } | { throw: true };

// コンパイル後の配置：.test-out/lib/capture.regression.test.js → ROOTは.test-out
const ROOT = path.join(__dirname, "..");
const rec: { script: Step[] | null; fixed: Json[]; allMemories: Json[]; allSources: Json[]; requests: ProviderRequest[] } = {
  script: null,
  fixed: [],
  allMemories: [],
  allSources: [],
  requests: [],
};

const fakeProvider = {
  async generateStructured(req: ProviderRequest) {
    rec.requests.push(req);
    if (rec.script) {
      const step: Step = rec.script.length > 0 ? rec.script.shift()! : { throw: true }; // 台本を超える呼び出し（＝想定外の3回目）は失敗させる
      if ("throw" in step) throw new Error("scripted provider failure");
      if ("text" in step) return { text: step.text };
      return { text: JSON.stringify({ memories: step.memories }) };
    }
    return { text: JSON.stringify({ memories: rec.fixed }) };
  },
};
let debugEpoch = 1;
const stubs: Record<string, unknown> = {
  "@/lib/ai/resolve": { getProvider: () => fakeProvider, resolveApiKey: () => "k", resolveModel: () => "m", resolveUserModel: () => undefined, resolveBackgroundModelOverride: () => undefined, resolveRequestedProvider: () => "gemini" },
  "./db": new Proxy({ loadApiKey: async () => "k", loadSelectedAi: async () => ({ provider: "gemini", key: "k" }), getAllMemoryObjects: async () => rec.allMemories, getAllSources: async () => rec.allSources, readNoteInvalidationSnapshot: async () => ({ overlay: { vaultId: null, epoch: 0, entries: {} }, confirmed: { vaultId: null, epoch: 0, sourceIds: [] }, vaultId: null, epoch: 0 }) }, { get: (t: Record<string, unknown>, k: string) => (k in t ? t[k] : async () => undefined) }),
  "./vault": { isReflectionSummary: (m: { metadata: { source: string } }) => m.metadata.source === "system-generated" },
  "./vaultWorldLock": { getTabVaultEpoch: () => debugEpoch, withVaultWorldRead: async <T,>(fn: () => Promise<T>) => fn() },
  "./debugTimingLog": { logTimingEvent: () => {} },
};
const mod = Module as unknown as {
  _load: (request: string, parent?: { filename?: string }, isMain?: boolean) => unknown;
  _resolveFilename: (request: string, ...rest: unknown[]) => string;
};
const origLoad = mod._load;
mod._load = function (request, parent, isMain) {
  const inTree = parent?.filename?.startsWith(ROOT) ?? false;
  if (request === "@/lib/ai/resolve") return stubs[request];
  if (inTree && request in stubs) return stubs[request];
  return origLoad.call(this, request, parent, isMain);
};
const origResolve = mod._resolveFilename;
mod._resolveFilename = function (request, ...rest) {
  return origResolve.call(this, request.startsWith("@/") ? path.join(ROOT, request.slice(2)) : request, ...rest);
};
const captureRoute = require(path.join(ROOT, "app/api/capture/route.js")) as { POST: (req: Request) => Promise<Response> };
const captureClient = require(path.join(ROOT, "lib/capture.js")) as {
  captureConversation: (conv: unknown, existing: unknown[]) => Promise<CaptureResult>;
  captureNote: (source: unknown, options?: unknown) => Promise<{ memoryObjects: StoredMemory[]; outcome: CaptureResult["outcome"] }>;
};
const noteSourceMod = require(path.join(ROOT, "lib/noteSource.js")) as typeof import("./noteSource");

// ---- 補助 ----
const T0 = "2026-09-25T10:00:00.000Z";
const user = (content: string) => ({ role: "user" as const, content, timestamp: T0 });
const ai = (content: string) => ({ role: "ai" as const, content, timestamp: T0 });
const clone = <T,>(o: T): T => JSON.parse(JSON.stringify(o));

/** 過去のConversationから生成済みで、IndexedDBに存在するMemory */
function pastMemory(o: { id?: string; content: string; summary: string; keywords: string[]; topicId?: string; conversationId?: string }): StoredMemory {
  const t = "2026-09-21T16:42:43.000Z";
  return {
    id: o.id ?? "01AAAAAAAAAAAAAAAAAAAAAAAA", date: t, types: ["person"], conversationId: o.conversationId ?? "CONV-A",
    content: o.content, summary: o.summary, keywords: o.keywords,
    themeIds: [], personIds: [], emotionIds: [], goalIds: [], ideaIds: [], eventIds: [], links: [],
    ...(o.topicId ? { topicId: o.topicId } : {}), createdAt: t, updatedAt: t,
    metadata: { id: "meta", schemaVersion: "0.1", source: "ai-capture", aiProvider: "gemini", confidence: 1, createdAt: t, updatedAt: t },
  };
}
const BASE = { types: ["person", "emotion"], confidence: 0.9, eventTimeSource: "none" };

interface RunOptions {
  allMemories?: Json[];
  existing?: Json[];
  script?: Step[];
}
async function runCapture(turns: unknown[], llmMemories: Json[] | null, opts: RunOptions = {}) {
  rec.allMemories = opts.allMemories ?? [];
  rec.fixed = llmMemories ?? [];
  rec.script = opts.script ? [...opts.script] : null;
  rec.requests = [];
  const seen = { retryHeader: null as string | null };
  const prevFetch = global.fetch;
  global.fetch = (async (url: string, init: RequestInit) => {
    const res = await captureRoute.POST(new Request("http://x" + url, init));
    seen.retryHeader = res.headers.get("X-Tsumugi-Evidence-Retry");
    return res;
  }) as typeof fetch;
  try {
    const conv = { id: "CONV-B", persona: "analyst", startedAt: T0, status: "active", createdAt: T0, updatedAt: T0, memoryObjectIds: [], turns, metadata: { id: "x", schemaVersion: "0.1", source: "user", createdAt: T0, updatedAt: T0 } };
    const out = await captureClient.captureConversation(conv, opts.existing ?? []);
    return { out, seen, calls: rec.requests.length, firstReq: rec.requests[0] };
  } finally {
    global.fetch = prevFetch;
    rec.script = null;
  }
}

// ===========================================================================
// M1：別Conversationの既存Memoryを破壊しない
// ===========================================================================

test("M1: 別Conversation由来のMemoryは、LLMがexistingMemoryIdで指してもUPDATEされない。新しい情報は新規Memoryとして保存される", async () => {
  const A = pastMemory({ content: "7月に、さきさんから「あなたには私の機嫌は関係ない」と言われた。", summary: "さきさんから「機嫌は関係ない」と言われた", keywords: ["さきさん", "機嫌"] });
  const before = clone(A);
  const { out, firstReq } = await runCapture(
    [user("まだ修復したいとは思っているけど、向こうはそれを望んでない可能性もある。さきさんとは…"), ai("そうなんですね")],
    [{ ...BASE, existingMemoryId: A.id, topicDecision: "newTopic", summary: "さきさんとの関係を修復したいが、相手は望んでいないかもしれない", content: "修復したい気持ちがあるが、相手が望んでいない可能性を感じている。", keywords: ["さきさん", "修復"], evidenceUserMessageIndexes: [0] }],
    { allMemories: [A] }
  );
  assert.deepEqual(A, before, "過去Memoryのcontent/summary/keywords/typesが不変");
  assert.equal(out.memoryObjects.length, 1);
  assert.notEqual(out.memoryObjects[0].id, A.id);
  assert.ok(!out.memoryObjects.some((m) => m.id === A.id), "保存対象に過去Memoryが含まれない");
  assert.equal(out.memoryObjects[0].conversationId, "CONV-B");
  assert.deepEqual(out.conversation.memoryObjectIds, [out.memoryObjects[0].id]);
  assert.ok(firstReq.userContent.includes(A.id), "relatedMemoryは参考情報としてLLMに渡っている");
});

test("M1: 同じ人物・同じ話題の関係変化（線を引かれた／自分も引いた）も、UPDATEせず新規Memoryとして保存される", async () => {
  const A = pastMemory({ content: "さきさんとは距離を置いている。", summary: "さきさんとは距離を置いている", keywords: ["さきさん", "距離"] });
  const before = clone(A);
  const { out } = await runCapture(
    [user("さきさんに、線を引かれた。そこから自分が耐えられなくなって引いていった。"), ai("そうだったんですね")],
    [{ ...BASE, existingMemoryId: A.id, topicDecision: "sameTopic", sameTopicMemoryId: A.id, summary: "さきさんに線を引かれ、耐えられず自分も距離を取った", content: "さきさんから線を引かれ、それに耐えられなくなって自分も距離を取った。", keywords: ["さきさん", "距離"], evidenceUserMessageIndexes: [0] }],
    { allMemories: [A] }
  );
  assert.deepEqual(A, before);
  assert.equal(out.memoryObjects.length, 1);
  assert.notEqual(out.memoryObjects[0].id, A.id);
  assert.match(String(out.memoryObjects[0].content), /線を引かれ/);
});

test("M1: Current Stateが変化しても、古いMemoryを上書きしない（両方残る。Current Stateの判定はしない）", async () => {
  const A = pastMemory({ content: "さきさんとの関係を修復したい。", summary: "さきさんとの関係を修復したい", keywords: ["さきさん", "修復"] });
  const before = clone(A);
  const { out } = await runCapture(
    [user("さきさんのことは、もう修復したいとは思っていない。"), ai("そうなんですね")],
    [{ ...BASE, existingMemoryId: A.id, topicDecision: "sameTopic", sameTopicMemoryId: A.id, summary: "さきさんとの関係は、もう修復したいとは思っていない", content: "さきさんとの関係を、もう修復したいとは思っていない。", keywords: ["さきさん", "修復"], evidenceUserMessageIndexes: [0] }],
    { allMemories: [A] }
  );
  assert.deepEqual(A, before, "古い『修復したい』は不変");
  assert.equal(out.memoryObjects.length, 1);
  assert.equal(out.memoryObjects[0].summary, "さきさんとの関係は、もう修復したいとは思っていない");
  assert.notEqual(out.memoryObjects[0].id, A.id);
});

test("M1: 同じtopicの続きは、新規Memoryのまま既存のtopicIdを継承する（既存Memory側へは書き戻さない）", async () => {
  const withTopic = pastMemory({ content: "さきさんとは距離を置いている。", summary: "さきさんとは距離を置いている", keywords: ["さきさん", "距離"], topicId: "TOPIC-SAKI" });
  const noTopic = pastMemory({ id: "01BBBBBBBBBBBBBBBBBBBBBBBB", content: "さきさんの話。", summary: "さきさんの話", keywords: ["さきさん", "話"] });
  const beforeWith = clone(withTopic);
  const beforeNo = clone(noTopic);
  const llm = (extra: Json) => ({ ...BASE, summary: "線を引かれた", content: "さきさんに線を引かれた。", keywords: ["さきさん"], evidenceUserMessageIndexes: [0], ...extra });
  const turns = [user("さきさんに、線を引かれた。"), ai("…")];

  // sameTopic＋sameTopicMemoryId
  const a = await runCapture(turns, [llm({ topicDecision: "sameTopic", sameTopicMemoryId: withTopic.id })], { allMemories: [withTopic] });
  assert.equal(a.out.memoryObjects[0].topicId, "TOPIC-SAKI");
  assert.notEqual(a.out.memoryObjects[0].id, withTopic.id);
  // LLMがsameTopicMemoryIdではなくexistingMemoryIdで関連候補を指した場合も、同じ話題として継承（UPDATEはしない）
  const b = await runCapture(turns, [llm({ topicDecision: "sameTopic", existingMemoryId: withTopic.id })], { allMemories: [withTopic] });
  assert.equal(b.out.memoryObjects[0].topicId, "TOPIC-SAKI");
  assert.notEqual(b.out.memoryObjects[0].id, withTopic.id);
  // 参照先にtopicIdが無い場合は、新しいtopicIdを発行し、既存Memoryへbackfillしない
  const c = await runCapture(turns, [llm({ topicDecision: "sameTopic", sameTopicMemoryId: noTopic.id })], { allMemories: [noTopic] });
  assert.match(String(c.out.memoryObjects[0].topicId), /^[0-9A-Z]{26}$/);
  assert.deepEqual(withTopic, beforeWith);
  assert.deepEqual(noTopic, beforeNo);
  // newTopic / uncertain の従来挙動
  const n = await runCapture(turns, [llm({ topicDecision: "newTopic" })], { allMemories: [withTopic] });
  assert.ok(n.out.memoryObjects[0].topicId && n.out.memoryObjects[0].topicId !== "TOPIC-SAKI");
  const u = await runCapture(turns, [llm({ topicDecision: "uncertain" })], { allMemories: [withTopic] });
  assert.equal(u.out.memoryObjects[0].topicId, undefined);
});

test("M1: このConversation自身のMemoryへのUPDATEは従来どおり動く。存在しないid・Reflectionは更新対象にならない", async () => {
  const own = pastMemory({ id: "01OWNOWNOWNOWNOWNOWNOWNOWN", content: "さきさんと会った。", summary: "さきさんと会った", keywords: ["さきさん"], conversationId: "CONV-B" });
  const upd = await runCapture(
    [user("さきさんと会った。話しやすかった。"), ai("…")],
    [{ ...BASE, existingMemoryId: own.id, topicDecision: "uncertain", summary: "さきさんと会い、話しやすかった", content: "さきさんと会った。話しやすかった。", keywords: ["さきさん"], evidenceUserMessageIndexes: [0] }],
    { existing: [own], allMemories: [own] }
  );
  assert.equal(upd.out.memoryObjects[0].id, own.id);
  assert.deepEqual(upd.out.conversation.memoryObjectIds, []);

  const reflection = pastMemory({ id: "01REFLREFLREFLREFLREFLREFL", content: "振り返り", summary: "さきさんの振り返り", keywords: ["さきさん", "距離"] });
  (reflection.metadata as Json).source = "system-generated";
  const beforeReflection = clone(reflection);
  const r = await runCapture(
    [user("さきさんと距離を置いている。"), ai("…")],
    [{ ...BASE, existingMemoryId: reflection.id, topicDecision: "uncertain", summary: "s", content: "c", keywords: ["さきさん"], evidenceUserMessageIndexes: [0] }, { ...BASE, existingMemoryId: "01ZZZZZZZZZZZZZZZZZZZZZZZZ", topicDecision: "uncertain", summary: "s2", content: "c2", keywords: ["さきさん"], evidenceUserMessageIndexes: [0] }],
    { allMemories: [reflection] }
  );
  assert.deepEqual(reflection, beforeReflection);
  assert.equal(r.out.memoryObjects.length, 2);
  assert.ok(r.out.memoryObjects.every((m) => m.id !== reflection.id && m.id !== "01ZZZZZZZZZZZZZZZZZZZZZZZZ"));
  assert.ok(!r.firstReq.userContent.includes(reflection.id), "Reflectionは関連候補としてLLMに渡らない");
});

test("M1: プロンプトは、関連Memory候補を『更新対象ではない』と明示している", async () => {
  const A = pastMemory({ content: "さきさんとは距離を置いている。", summary: "さきさんとは距離を置いている", keywords: ["さきさん", "距離"], topicId: "T" });
  const { firstReq } = await runCapture([user("さきさんに、線を引かれた。"), ai("…")], [{ ...BASE, topicDecision: "uncertain", summary: "s", content: "c", keywords: ["さきさん"], evidenceUserMessageIndexes: [0] }], { allMemories: [A] });
  const sys = firstReq.systemInstruction.replace(/\n/g, ""); // 表示上の折り返しの改行を除いて照合する
  assert.ok(sys.includes("これは**更新対象ではない**"));
  assert.ok(sys.includes("existingMemoryIdに設定してはいけない"));
  assert.ok(!sys.includes("その候補のidをexistingMemoryIdに設定して更新してよい"), "旧来の『関連候補を更新してよい』指示が残っていない");
  assert.ok(firstReq.userContent.includes("更新対象ではない"));
  assert.ok(JSON.stringify(firstReq.schema).includes("関連Memory候補（別Conversation由来）のidは指定しない"));
});

// ===========================================================================
// Evidence Boundary retry
// ===========================================================================

const RETRY_TURNS = [user("今日は暑かった"), ai("それは大変でしたね"), user("駅前で猫を見た")];
const GOOD = (summary = "採用されるMemory"): Json => ({ ...BASE, types: ["diary"], topicDecision: "newTopic", summary, content: "本文", keywords: ["暑い"], evidenceUserMessageIndexes: [0, 1] });
const NOT_FOUND = (summary = "indexが範囲外のMemory"): Json => ({ ...GOOD(summary), evidenceUserMessageIndexes: [99] });
async function callRetry(script: Step[]) {
  rec.script = [...script];
  rec.requests = [];
  try {
    const res = await captureRoute.POST(new Request("http://x/api/capture", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ persona: "companion", turns: RETRY_TURNS, existingMemories: [] }) }));
    const body = (await res.json()) as { memories?: Array<{ summary: string }> };
    return { status: res.status, memories: body.memories ?? [], calls: rec.requests.length, retry: res.headers.get("X-Tsumugi-Evidence-Retry"), evidence: res.headers.get("X-Tsumugi-Evidence") };
  } finally {
    rec.script = null;
  }
}

test("retry: 1回目が全件index不正なら1回だけ再試行し、同じ検証を通った2回目のMemoryを採用する", async () => {
  const r = await callRetry([{ memories: [NOT_FOUND()] }, { memories: [GOOD("2回目で採用")] }]);
  assert.equal(r.status, 200);
  assert.equal(r.calls, 2);
  assert.deepEqual(r.memories.map((m) => m.summary), ["2回目で採用"]);
  assert.equal(r.retry, "attempted=1;recovered=1");
  assert.equal(r.evidence, "proposed=1;accepted=1;dropped=0");
});

test("retry: retryで救済された結果も、別Conversationの既存MemoryをUPDATEせず、新規Memoryとして保存される（topicIdは継承）", async () => {
  const A = pastMemory({ content: "さきさんとは距離を置いている。", summary: "さきさんとは距離を置いている", keywords: ["さきさん", "距離"], topicId: "TOPIC-SAKI" });
  const before = clone(A);
  const good: Json = { ...BASE, existingMemoryId: A.id, topicDecision: "sameTopic", sameTopicMemoryId: A.id, summary: "retryで採用", content: "自分が距離を取った判断が正しかったのか迷っている。", keywords: ["さきさん", "距離"], evidenceUserMessageIndexes: [0] };
  const bad: Json = { ...good, evidenceUserMessageIndexes: [-1] };
  const { out, seen, calls } = await runCapture([user("どんどん距離が遠くなっていく。そうしたのは自分だけど。これが正しかったのかもわからない。"), ai("…")], null, { allMemories: [A], script: [{ memories: [bad] }, { memories: [good] }] });
  assert.equal(calls, 2);
  assert.equal(seen.retryHeader, "attempted=1;recovered=1");
  assert.deepEqual(A, before);
  assert.equal(out.memoryObjects.length, 1);
  assert.notEqual(out.memoryObjects[0].id, A.id);
  assert.equal(out.memoryObjects[0].topicId, "TOPIC-SAKI");
});

test("retry: valid/empty/partial success is not retried; missing/type/index errors retry once", async () => {
  for (const memories of [[GOOD()], [], [GOOD(), NOT_FOUND()]]) {
    const r = await callRetry([{ memories }, { memories: [GOOD("unused")] }]);
    assert.equal(r.calls, 1);
    assert.equal(r.retry, null);
  }
  const missing = { ...GOOD() }; delete missing.evidenceUserMessageIndexes;
  for (const m of [missing, ...[[], null, "0", ["0"], [-1], [0.5], [0, 99]].map(raw => ({ ...GOOD(), evidenceUserMessageIndexes: raw }))]) {
    const r = await callRetry([{ memories: [m] }, { memories: [GOOD()] }]);
    assert.equal(r.calls, 2);
    assert.equal(r.memories.length, 1);
    assert.equal(r.retry, "attempted=1;recovered=1");
  }
});

test("retry: invalid references after retry reject entire candidate; maximum two calls", async () => {
  for (const raw of [[99], [0, 99], [null], []]) {
    const r = await callRetry([{ memories: [NOT_FOUND()] }, { memories: [{ ...GOOD(), evidenceUserMessageIndexes: raw }] }, { memories: [GOOD("unused")] }]);
    assert.equal(r.calls, 2);
    assert.equal(r.memories.length, 0);
    assert.equal(r.retry, "attempted=1;recovered=0");
  }
});

test("retry: retry自体の失敗（例外・空応答・不正JSON）は、再試行を重ねず、200・0件で安全に終了する。1回目自体の失敗は従来どおり502で再試行しない", async () => {
  for (const failure of [{ throw: true } as Step, { text: "" }, { text: "これはJSONではない" }]) {
    const r = await callRetry([{ memories: [NOT_FOUND()] }, failure, { memories: [GOOD("3回目は呼ばれてはいけない")] }]);
    assert.equal(r.status, 200);
    assert.equal(r.calls, 2);
    assert.equal(r.memories.length, 0);
    assert.equal(r.retry, "attempted=1;recovered=0");
    const first = await callRetry([failure, { memories: [GOOD()] }]);
    assert.equal(first.status, 502);
    assert.equal(first.calls, 1);
    assert.equal(first.retry, null);
  }
});


// ===========================================================================
// evidenceQuotesの件数超過（長い会話）／正常0件と全dropの区別／根拠quoteの追跡
// ===========================================================================

const markdownMod = require(path.join(ROOT, "lib/markdown.js")) as {
  memoryObjectToMarkdown: (m: unknown) => string;
  parseMemoryObjectMarkdown: (raw: string) => { evidenceQuotes?: string[]; content: string } | null;
};

// Sadowsky型：同じ話題が長く続き、LLMが1つの大きなMemoryに5件以上の逐語quoteを付ける。
const SADOWSKY_USER = [
  "Sadowskyのベースについて話したい。TYO Modern Edge 4stを持ってる。",
  "シリアルは2桁なんだよね。",
  "ボディはメイプルとアッシュ。",
  "菊池さんのサイン入りなんだ。",
  "でも当時20万くらいで中古で買ったよ。",
  "そう。このベースにはなぜか所有している喜びがある。",
  "レイクランドのSLシリーズも持ってたけど、売ってしまった。",
];
const SADOWSKY_TURNS = SADOWSKY_USER.flatMap((u, i) => [user(u), ai(`AIの整理${i}：Sadowsky NYCは一般に…と言われています。タル・ウィルケンフェルドのスペックに近いと言われます。`)]);
const SADOWSKY_MEMORY: Json = {
  ...BASE, types: ["idea", "diary"], topicDecision: "newTopic",
  summary: "SadowskyのTYO Modern Edge 4stを所有している。約20万円で中古購入し、所有する喜びがある。以前Lakland SLシリーズも所有していたが売った",
  content: "Sadowsky TYO Modern Edge 4stを所有している。当時20万くらいで中古で買った。このベースにはなぜか所有している喜びがある。レイクランドのSLシリーズも持っていたが、売ってしまった。",
  keywords: ["Sadowsky", "TYO Modern Edge", "中古", "所有", "Lakland"],
  evidenceUserMessageIndexes: [0, 3, 4, 5, 6], // 5 User turns
};

test("evidence: 5件以上の正しい逐語quoteは、件数だけを理由にdropされない（Sadowsky型・長い会話）。回収されるべき4つの意味が残る", async () => {
  assert.ok((SADOWSKY_MEMORY.evidenceUserMessageIndexes as number[]).length >= 5);
  const { out } = await runCapture(SADOWSKY_TURNS, [SADOWSKY_MEMORY]);
  assert.equal(out.memoryObjects.length, 1);
  assert.equal(out.outcome.kind, "saved");
  const text = String(out.memoryObjects[0].content) + String(out.memoryObjects[0].summary);
  for (const claim of ["Sadowsky", "TYO Modern Edge 4st", "20万", "中古", "所有している喜び", "レイクランドのSLシリーズ", "売って"]) {
    assert.ok(text.includes(claim), `回収されている: ${claim}`);
  }
});

test("evidence: one invalid index among many rejects the whole candidate", async () => {
  for (const raw of [[0, 3, 4, 5, 6, 99], [0, 3, "4"], []]) {
    const { out } = await runCapture(SADOWSKY_TURNS, [{ ...SADOWSKY_MEMORY, evidenceUserMessageIndexes: raw }]);
    assert.equal(out.memoryObjects.length, 0);
    assert.equal(out.outcome.kind, "all-dropped");
  }
});

test("outcome: 正常0件（AIが候補を出さない）はcaptured。候補が全dropされた場合はcapturedにせず、activeのまま再Captureできる。一部dropはsaved+partialDrop", async () => {
  const empty = await runCapture([user("こんにちは"), ai("こんにちは")], []);
  assert.equal(empty.out.outcome.kind, "empty");
  assert.equal(empty.out.conversation.status, "captured");

  const dropped = await runCapture(SADOWSKY_TURNS, [{ ...SADOWSKY_MEMORY, evidenceUserMessageIndexes: [99] }], {});
  assert.equal(dropped.out.outcome.kind, "all-dropped");
  assert.equal(dropped.out.outcome.proposed, 1);
  assert.equal(dropped.out.conversation.status, "active", "全dropは正常処理済みとして不可逆にcapturedにしない");
  assert.deepEqual(dropped.out.conversation.memoryObjectIds, []);

  const partial = await runCapture(SADOWSKY_TURNS, [SADOWSKY_MEMORY, { ...SADOWSKY_MEMORY, summary: "別候補", evidenceUserMessageIndexes: [99] }]);
  assert.equal(partial.out.outcome.kind, "saved");
  assert.equal(partial.out.outcome.partialDrop, true);
  assert.equal(partial.out.conversation.status, "captured");
});

test("evidence: 根拠quote（検証済みのユーザー発言）がMemoryObjectへ保存され、Markdownを往復しても保たれる。conversationIdと合わせて根拠を追跡できる", async () => {
  const { out } = await runCapture(SADOWSKY_TURNS, [SADOWSKY_MEMORY]);
  const m = out.memoryObjects[0];
  assert.equal(m.conversationId, "CONV-B");
  const stored = m.evidenceQuotes as string[];
  assert.equal(stored.length, (SADOWSKY_MEMORY.evidenceUserMessageIndexes as number[]).length);
  for (const q of stored) assert.ok(SADOWSKY_USER.some((u) => u.includes(q)), `保存quoteはユーザー発言の逐語: ${q}`);
  const md = markdownMod.memoryObjectToMarkdown(m);
  const back = markdownMod.parseMemoryObjectMarkdown(md);
  assert.deepEqual(back?.evidenceQuotes, stored);
  // 旧形式（evidenceキーが無いMarkdown）はそのまま読める
  const legacy = md.split("\n").filter((l) => !l.startsWith("evidence:")).join("\n");
  assert.equal(markdownMod.parseMemoryObjectMarkdown(legacy)?.evidenceQuotes, undefined);
});

// さきさん型：ユーザー発言の強さを変えない。AI由来の推論・言っていない心理・因果はdropされる。
const SAKI_USER = [
  "さきさんに線を引かれた。そこから自分が耐えられなくなって引いていった。",
  "まだ修復したいとは思っているけど、向こうはそれを望んでない可能性もある。",
  "自分の判断が正しかったのかはわからない。",
];
const SAKI_TURNS = SAKI_USER.flatMap((u) => [user(u), ai("さきさんに拒絶されて傷つき、自分を守るために距離を取ったのかもしれませんね。")]);
const SAKI_MEMORY: Json = {
  ...BASE, topicDecision: "newTopic",
  summary: "さきさんから線を引かれたことをきっかけに、自分も距離を取るようになったと捉えている。まだ修復したいが、相手は望んでいない可能性もあり、自分の判断が正しかったかはわからない",
  content: "さきさんに線を引かれた。そこから自分が耐えられなくなって引いていった。まだ修復したいとは思っているが、向こうはそれを望んでいない可能性もある。自分の判断が正しかったのかはわからない。",
  keywords: ["さきさん", "距離", "修復"],
  evidenceUserMessageIndexes: [0, 1, 2],
};

test("さきさん型：線を引かれた／自分も距離を取った／修復したい／相手は望んでいないかも／判断が正しかったかわからない が、強さを変えずに回収される", async () => {
  const { out } = await runCapture(SAKI_TURNS, [SAKI_MEMORY]);
  assert.equal(out.memoryObjects.length, 1);
  const text = String(out.memoryObjects[0].content);
  for (const claim of ["線を引かれた", "引いていった", "修復したい", "望んでいない可能性", "正しかったのかはわからない"]) assert.ok(text.includes(claim), claim);
  assert.equal((out.memoryObjects[0].evidenceQuotes as string[]).length, 3);
});

test("evidence: model quote text cannot substitute for index contract or inject Assistant evidence", async () => {
  const { evidenceUserMessageIndexes: omitted, ...legacyCandidate } = SAKI_MEMORY;
  void omitted;
  const bad = { ...legacyCandidate, evidenceQuotes: ["さきさんに拒絶されて傷つき、自分を守るために距離を取った"] };
  const rejected = await runCapture(SAKI_TURNS, [bad]);
  assert.equal(rejected.out.memoryObjects.length, 0);
  const accepted = await runCapture(SAKI_TURNS, [{ ...SAKI_MEMORY, evidenceQuotes: bad.evidenceQuotes }]);
  assert.deepEqual(accepted.out.memoryObjects[0].evidenceQuotes, SAKI_USER);
});

test("evidence: prompt and schema require indexes, retain factual Boundary, no quote generation", async () => {
  const { firstReq } = await runCapture(SADOWSKY_TURNS, [SADOWSKY_MEMORY]);
  const prompt = firstReq.systemInstruction;
  assert.ok(prompt.includes("5件以上でもよい"));
  assert.ok(prompt.includes("evidenceQuotes本文を生成しない"));
  assert.ok(prompt.includes("禁止：心情の追加／因果関係の追加"));
  const schemaText = JSON.stringify(firstReq.schema);
  assert.ok(schemaText.includes('"evidenceUserMessageIndexes"'));
  assert.ok(!schemaText.includes('"evidenceQuotes":'));
  assert.ok(!schemaText.includes("maxItems"));
});

// Capture Debugger: observation must not change extraction/adoption/persistence.
const captureDebug = require(path.join(ROOT, "lib/captureDebug.js")) as {
  getCaptureDebugText: () => Promise<string>;
  clearCaptureDebug: () => void;
};
async function withCaptureDebug(fn: () => Promise<void>) {
  const old = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { location: { search: "?debugLog=1" } } });
  captureDebug.clearCaptureDebug();
  try { await fn(); }
  finally {
    captureDebug.clearCaptureDebug();
    if (old) Object.defineProperty(globalThis, "window", old);
    else Reflect.deleteProperty(globalThis, "window");
  }
}
function debugEntry(text: string): Json {
  return JSON.parse(text.replace("[D] Capture Debug\n", "")) as Json;
}
const DEBUG_GOOD = { ...BASE, summary: "所有している喜び", content: "このベースを所有している喜びがある", keywords: ["ベース"], evidenceUserMessageIndexes: [0] };
const DEBUG_BAD = { ...DEBUG_GOOD, summary: "候補だが根拠不一致", evidenceUserMessageIndexes: [99] };

test("Capture Debug: opt-in retains proposed/drop detail without changing prompt or accepted output", async () => {
  const turns = [user("このベースには所有している喜びがある"), ai("そうなんですね")];
  const normal = await runCapture(turns, [DEBUG_GOOD, DEBUG_BAD]);
  assert.equal(await captureDebug.getCaptureDebugText(), "");
  await withCaptureDebug(async () => {
    const debug = await runCapture(turns, [DEBUG_GOOD, DEBUG_BAD]);
    assert.deepEqual(debug.firstReq, normal.firstReq); // prompt, transcript, schema unchanged
    assert.deepEqual(debug.out.outcome, normal.out.outcome);
    assert.deepEqual(debug.out.memoryObjects.map(m => [m.summary, m.content, m.evidenceQuotes]), normal.out.memoryObjects.map(m => [m.summary, m.content, m.evidenceQuotes]));
    const text = await captureDebug.getCaptureDebugText();
    const entry = debugEntry(text);
    assert.equal(entry.conversationId, "CONV-B");
    assert.equal(entry.turnCount, 2);
    assert.equal(entry.userMessageCount, 1);
    assert.equal(entry.assistantMessageCount, 1);
    assert.deepEqual(entry.userMessages, ["このベースには所有している喜びがある"]);
    const server = entry.server as { attempts: Array<{ candidates: Json[]; validation: Json[] }>; selectedAttempt: number };
    assert.equal(server.attempts[0].candidates.length, 2);
    assert.equal(server.attempts[0].validation[1].verdict, "dropped");
    assert.equal(server.attempts[0].validation[1].reason, "out-of-range");
    assert.deepEqual(server.attempts[0].validation[1].rawEvidenceUserMessageIndexes, [99]);
    assert.deepEqual(server.attempts[0].validation[0].resolvedOriginalEvidenceQuotes, [turns[0].content]);
    assert.equal((entry.memories as Json[])[0].proposedIndex, 0);
    debugEpoch = 2;
    assert.equal(await captureDebug.getCaptureDebugText(), "");
    debugEpoch = 1;
  });
});

test("Capture Debug: retry preserves both attempts and selects only recovered output", async () => {
  await withCaptureDebug(async () => {
    await runCapture([user("所有している喜びがある")], null, { script: [{ memories: [DEBUG_BAD] }, { memories: [DEBUG_GOOD] }] });
    const entry = debugEntry(await captureDebug.getCaptureDebugText());
    const server = entry.server as { attempts: unknown[]; selectedAttempt: number };
    assert.equal(server.attempts.length, 2);
    assert.equal(server.selectedAttempt, 2);
    assert.deepEqual(entry.totals, { proposed: 1, accepted: 1, dropped: 0, saved: 0 });
  });
});

test("Capture Debug: parse failure is observable, with no raw model response or secrets", async () => {
  await withCaptureDebug(async () => {
    await assert.rejects(runCapture([user("所有している喜びがある")], null, { script: [{ text: "invalid JSON secret-marker" }] }));
    const text = await captureDebug.getCaptureDebugText();
    assert.ok(text.includes("parse-error"));
    assert.ok(!text.includes("secret-marker"));
  });
});

test("Capture Debug: Profile section aggregates the gate's drop reasons and counts will-blocks separately", async () => {
  const turns = [
    user("妻が心配するから、夕飯は家で食べることが多いんだ。"),
    ai("そうなんですね"),
    user("名古屋に住んでいる。"),
    user("うつで通院している。"),
  ];
  const claim = (o: Json): Json => ({ tense: "current", change: "none", stated: "explicit", ...o });
  const canned = [{
    ...BASE, summary: "前提の候補", content: "前提の候補を含む記録", keywords: ["前提"], topicDecision: "uncertain",
    profileClaims: [
      claim({ category: "household", relation: "partner", statement: "妻がいる", quote: "妻が心配するから" }),
      claim({ category: "residence", statement: "名古屋に住んでいる", value: "名古屋", quote: "名古屋に住んでいる" }),
      claim({ category: "occupation", statement: "会社員として勤務している", value: "会社員", quote: "うつで通院している" }),
      claim({ category: "residence", statement: "岐阜に住んでいる", value: "岐阜", quote: "岐阜に引っ越した" }),
      claim({ category: "household", relation: "partner", statement: "妻がいる", quote: "妻が心配するから" }),
    ],
  }];
  const will = [{ id: "w-res", kind: "refuse-profile", slot: "residence:primary", anchorTerms: [] as string[], createdAt: T0, updatedAt: T0, status: "active" }];
  const runWithCannedResponse = async () => {
    rec.allMemories = [];
    rec.fixed = [];
    rec.script = null;
    rec.requests = [];
    const prevFetch = global.fetch;
    global.fetch = (async () => new Response(JSON.stringify({ memories: canned }), { status: 200, headers: { "Content-Type": "application/json" } })) as typeof fetch;
    try {
      const conv = { id: "CONV-B", persona: "analyst", startedAt: T0, status: "active", createdAt: T0, updatedAt: T0, memoryObjectIds: [], turns, metadata: { id: "x", schemaVersion: "0.1", source: "user", createdAt: T0, updatedAt: T0 } };
      const client = captureClient as unknown as { captureConversation: (conv: unknown, existing: unknown[], options?: unknown) => Promise<CaptureResult> };
      return await client.captureConversation(conv, [], { profileWill: will });
    } finally {
      global.fetch = prevFetch;
    }
  };
  // debug off: no entry at all, and the stored claims are the same as with the debug on
  const off = await runWithCannedResponse();
  assert.equal(await captureDebug.getCaptureDebugText(), "");
  assert.equal((off.memoryObjects[0] as Json).profileClaims !== undefined, true);
  const offClaims = (off.memoryObjects[0] as unknown as { profileClaims: Json[] }).profileClaims;
  assert.deepEqual(offClaims.map((c) => c.slot), ["household:partner:配偶者"], "only the spouse claim is stored (residence is will-blocked)");
  await withCaptureDebug(async () => {
    const on = await runWithCannedResponse();
    assert.deepEqual((on.memoryObjects[0] as unknown as { profileClaims: Json[] }).profileClaims.map((c) => c.slot), ["household:partner:配偶者"], "the debug does not change what is stored");
    const entry = debugEntry(await captureDebug.getCaptureDebugText());
    // 件数と理由だけの節（deepEqual で、本文・quote が含まれないことも固定する）
    assert.deepEqual(entry.profile, {
      proposed: 5,
      accepted: 1,
      gateDropped: { sensitive: 1, quote: 1, duplicate: 1 },
      willBlocked: 1,
    });
  });
});

test("Capture Debug: Profile section is finalized after a same-conversation refusal removes a new claim", async () => {
  const turns = [
    user("名古屋に住んでいる。"),
    ai("そうなんですね"),
    user("今の話は覚えないで"),
  ];
  const canned = [{
    ...BASE, summary: "前提の候補", content: "前提の候補を含む記録", keywords: ["前提"], topicDecision: "uncertain",
    profileClaims: [
      { tense: "current", change: "none", stated: "explicit", category: "residence", statement: "名古屋に住んでいる", value: "名古屋", quote: "名古屋に住んでいる" },
    ],
  }];
  const runWithCannedResponse = async () => {
    rec.allMemories = [];
    rec.fixed = [];
    rec.script = null;
    rec.requests = [];
    const prevFetch = global.fetch;
    global.fetch = (async () => new Response(JSON.stringify({ memories: canned }), { status: 200, headers: { "Content-Type": "application/json" } })) as typeof fetch;
    try {
      const conv = { id: "CONV-B", persona: "analyst", startedAt: T0, status: "active", createdAt: T0, updatedAt: T0, memoryObjectIds: [], turns, metadata: { id: "x", schemaVersion: "0.1", source: "user", createdAt: T0, updatedAt: T0 } };
      const client = captureClient as unknown as { captureConversation: (conv: unknown, existing: unknown[], options?: unknown) => Promise<CaptureResult> };
      return await client.captureConversation(conv, [], { profileWill: [] });
    } finally {
      global.fetch = prevFetch;
    }
  };
  await withCaptureDebug(async () => {
    const out = await runWithCannedResponse();
    // 保存自体は従来どおり：拒否された claim は残らない
    assert.deepEqual((out.memoryObjects[0] as unknown as { profileClaims?: Json[] }).profileClaims ?? [], []);
    const entry = debugEntry(await captureDebug.getCaptureDebugText());
    // 拒否で外れた新規 claim は accepted に数えず、willBlocked に数える
    assert.deepEqual(entry.profile, { proposed: 1, accepted: 0, gateDropped: {}, willBlocked: 1 });
  });
});

test("意思：共有グループ経由の拒否は、関連情報の濾過後も保存時に届く（再形成防止）", async () => {
  // 保存済み claim 2件が1つの前提グループに統合されている（Issue #77 の形）。
  // 拒否記録の slot は代表でも成員でもない表記で、1対1では新しい draft に届かず、
  // グループ文脈があって初めて届く。関連情報の濾過ビューでは遮断 claim が消えるため、
  // 保存時チェックが濾過後の文脈を使うと拒否が届かず再保存される（Codex [P1]）。
  const storedClaim = (id: string, slot: string, statement: string, statedAt: string, conv: string): Json => ({
    id, category: "project", slot, statement, tense: "current", change: "none", stated: "explicit",
    quote: statement, statedAt, sourceConversationId: conv, recordedAt: statedAt, origin: "ai-extracted", schemaVersion: 1,
  });
  const pastA = {
    ...pastMemory({ id: "PAST-A", conversationId: "CONV-A", content: "マラソン練習をしている。", summary: "マラソン練習をしている", keywords: ["マラソン"] }),
    profileClaims: [storedClaim("cl-a", "project:マラソン練習", "マラソン練習をしている", "2026-11-18T10:00:00.000Z", "CONV-A")],
  };
  const pastB = {
    ...pastMemory({ id: "PAST-B", conversationId: "CONV-C", content: "マラソン練習メニューを作った。", summary: "マラソン練習メニューを作った", keywords: ["マラソン"] }),
    profileClaims: [storedClaim("cl-b", "project:マラソン練習メニュー", "マラソン練習メニューを作った", "2026-11-20T10:00:00.000Z", "CONV-C")],
  };
  const will = [{ id: "w-marathon", kind: "refuse-profile", slot: "project:マラソンの練習の記録", category: "project", anchorTerms: [] as string[], createdAt: T0, updatedAt: T0, status: "active" }];
  const canned = [{
    ...BASE, summary: "マラソン練習メニューの話", content: "マラソン練習メニューを作った話。", keywords: ["マラソン"], topicDecision: "uncertain",
    profileClaims: [
      { tense: "current", change: "none", stated: "explicit", category: "project", statement: "マラソン練習メニューを作った", key: "マラソン練習メニュー", quote: "マラソン練習メニューを作った" },
    ],
  }];
  rec.allMemories = [pastA, pastB] as unknown as Json[];
  rec.fixed = [];
  rec.script = null;
  rec.requests = [];
  let requestBody = "";
  const prevFetch = global.fetch;
  global.fetch = (async (_url: string, init: RequestInit) => {
    requestBody = String(init.body ?? "");
    return new Response(JSON.stringify({ memories: canned }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    const conv = { id: "CONV-B", persona: "analyst", startedAt: T0, status: "active", createdAt: T0, updatedAt: T0, memoryObjectIds: [], turns: [user("マラソン練習メニューを作った")], metadata: { id: "x", schemaVersion: "0.1", source: "user", createdAt: T0, updatedAt: T0 } };
    const client = captureClient as unknown as { captureConversation: (conv: unknown, existing: unknown[], options?: unknown) => Promise<CaptureResult> };
    const out = await client.captureConversation(conv, [], { profileWill: will });
    // AI へ渡る関連情報は濾過済み（遮断された過去記録は含まれない）
    const sent = JSON.parse(requestBody) as { relatedMemories?: { id: string }[] };
    assert.deepEqual(sent.relatedMemories ?? [], [], "AI リクエストの関連情報に遮断記録が含まれない");
    // 保存時チェックは未濾過のグループ文脈で届き、拒否された前提は再保存されない
    assert.deepEqual((out.memoryObjects[0] as unknown as { profileClaims?: Json[] }).profileClaims ?? [], [], "共有グループ経由の拒否が保存時に届く");
  } finally {
    global.fetch = prevFetch;
  }
});

test("Capture Debug: Profile section carries the server gate's breakdown when every candidate fell server-side", async () => {
  const turns = [user("名古屋に住んでいる。")];
  const runWithCannedResponse = async () => {
    rec.allMemories = [];
    rec.fixed = [];
    rec.script = null;
    rec.requests = [];
    const prevFetch = global.fetch;
    global.fetch = (async () => new Response(JSON.stringify({
      memories: [],
      captureDebug: { userMessages: ["名古屋に住んでいる。"], attempts: [], selectedAttempt: 1, finalized: [], profile: { proposed: 3, accepted: 0, dropped: { quote: 2, sensitive: 1 } } },
    }), { status: 200, headers: { "Content-Type": "application/json" } })) as typeof fetch;
    try {
      const conv = { id: "CONV-B", persona: "analyst", startedAt: T0, status: "active", createdAt: T0, updatedAt: T0, memoryObjectIds: [], turns, metadata: { id: "x", schemaVersion: "0.1", source: "user", createdAt: T0, updatedAt: T0 } };
      const client = captureClient as unknown as { captureConversation: (conv: unknown, existing: unknown[], options?: unknown) => Promise<CaptureResult> };
      return await client.captureConversation(conv, [], { profileWill: [] });
    } finally {
      global.fetch = prevFetch;
    }
  };
  await withCaptureDebug(async () => {
    await runWithCannedResponse();
    const entry = debugEntry(await captureDebug.getCaptureDebugText());
    // クライアントには候補が届いていないが、サーバーの門の内訳で「どの段階で落ちたか」が判定できる
    assert.deepEqual(entry.profile, { proposed: 0, accepted: 0, gateDropped: {}, willBlocked: 0, serverProposed: 3, serverGateDropped: { quote: 2, sensitive: 1 } });
  });
});

test("Capture Debug: observes IndexedDB success/failure and Vault success/held/failure/deferred", async () => {
  await withCaptureDebug(async () => {
    const db = stubs["./db"] as Record<string, unknown>;
    const vault = stubs["./vault"] as Record<string, unknown>;
    // 新保存基盤 Phase 3-9：capture.tsのcanonical writeが`db.putMemoryObject`から
    // `db.putCapturedMemoryWithOutbox`（canonical + vaultOutboxのatomic commit）へ
    // 切り替わったため、stub対象もそれに合わせる（呼び出し側の引数はrecordType等が
    // 増えるが、このstub自体は件数・成否だけを模すため、シグネチャは変えずそのまま使える）。
    const oldPut = db.putCapturedMemoryWithOutbox;
    const oldWrite = vault.writeMemoryObjectMarkdown;
    const oldConversationWrite = vault.writeConversationMarkdown;
    vault.writeConversationMarkdown = async () => {};
    const persist = (captureClient as unknown as { persistCapture: (handle: unknown, conversation: unknown, memories: unknown[], priority: string, awaitSync: boolean) => Promise<{ failedMemoryIds: string[]; backgroundSyncPromise: Promise<void> | null }> }).persistCapture;
    try {
      for (const mode of ["success", "held", "failed", "deferred", "idb-failed"]) {
        captureDebug.clearCaptureDebug();
        db.putCapturedMemoryWithOutbox = async () => { if (mode === "idb-failed") throw new Error("test IDB failure"); };
        vault.writeMemoryObjectMarkdown = async () => {
          if (mode === "held") { const e = new Error("test hold"); e.name = "VaultRecordNeedsResyncError"; throw e; }
          if (mode === "failed") throw new Error("test Vault failure");
        };
        const { out } = await runCapture([user("所有している喜びがある")], [DEBUG_GOOD]);
        const saved = await persist(mode === "deferred" ? null : {}, out.conversation, out.memoryObjects, "interactive", false);
        if (saved.backgroundSyncPromise) await saved.backgroundSyncPromise;
        const entry = debugEntry(await captureDebug.getCaptureDebugText());
        const memory = (entry.memories as Json[])[0];
        assert.equal(memory.indexedDB, mode === "idb-failed" ? "failed" : "success");
        assert.equal((entry.totals as Json).saved, mode === "idb-failed" ? 0 : 1);
        assert.equal(memory.vault, mode === "idb-failed" ? "not-attempted: canonical commit failed" : mode === "deferred" ? "deferred: no connected vault" : mode === "held" ? "held" : mode === "failed" ? "failed (write or sync bookkeeping)" : "success");
        assert.equal(saved.failedMemoryIds.length, mode === "idb-failed" ? 1 : 0);
      }
    } finally { db.putCapturedMemoryWithOutbox = oldPut; vault.writeMemoryObjectMarkdown = oldWrite; vault.writeConversationMarkdown = oldConversationWrite; }
  });
});

test("Capture retry: invalid index is reported; corrected references are revalidated", async () => {
  const turns = [user("ベースを所有している。"), ai("どのモデルですか"), user("sadowsky tyo モダンエッジ4st")];
  const bad = { ...DEBUG_GOOD, content: "根拠未確認の旧content", evidenceUserMessageIndexes: [0, 9] };
  const good = { ...DEBUG_GOOD, content: "Sadowsky TYO モダンエッジ4stを所有。", evidenceUserMessageIndexes: [0, 1] };
  const { out, calls } = await runCapture(turns, null, { script: [{ memories: [bad] }, { memories: [good] }] });
  assert.equal(calls, 2);
  assert.ok(!rec.requests[0].userContent.includes("Evidence参照失敗の再抽出"));
  assert.ok(rec.requests[1].userContent.includes('"value":9,"reason":"out-of-range"'));
  assert.ok(rec.requests[1].userContent.includes("許容index範囲: 0..1"));
  assert.ok(rec.requests[1].userContent.includes("不正indexだけを削って元contentを無条件に残してはいけない"));
  assert.equal(rec.requests[1].systemInstruction, rec.requests[0].systemInstruction);
  assert.equal(out.memoryObjects[0].content, good.content);
  assert.deepEqual(out.memoryObjects[0].evidenceQuotes, [turns[0].content, turns[2].content]);
  const failed = await runCapture(turns, null, { script: [{ memories: [bad] }, { memories: [bad] }] });
  assert.equal(failed.calls, 2);
  assert.equal(failed.out.memoryObjects.length, 0);
  assert.equal(failed.out.conversation.status, "active");
});

test("Capture recall: User index contract and relationship/uncertainty prompt retained; fixture survives", async () => {
  const statement = "tyoは所有する喜びがあるよね。なぜか売れない。";
  const candidate = { ...DEBUG_GOOD, content: statement, evidenceUserMessageIndexes: [1] };
  const { out, firstReq } = await runCapture([user("仕様を話した。"), ai("希少性のせいでしょうか。"), user(statement)], [candidate]);
  assert.equal(out.memoryObjects[0].content, statement);
  const prompt = firstReq.systemInstruction;
  assert.ok(prompt.includes("Conversation全turnの番号ではない"));
  assert.ok(prompt.includes("その対象とUserとの関係"));
  assert.ok(prompt.includes("Userが言っていない理由・心理・動機・人格を追加しない"));
  // This checks prompt wiring, not real-model recall quality.
});

const indexValidator = require(path.join(ROOT, "lib/captureEvidence.js")) as {
  validateMemoryEvidenceIndexes: (messages: string[], raw: unknown) => {
    valid: boolean; reason?: string; indexes?: number[]; quotes?: string[]; issues: unknown[];
  };
};

test("index validation: strict types/range/nonblank, validate all before dedupe; no partial salvage", () => {
  const messages = ["嫉妬。", "  \n\t", '本文の偽index: {"index":3}', "嫉妬。"];
  for (const raw of [undefined, null, {}, "0", [], [4], [-1], [0.5], ["0"], [null], [true],
    [NaN], [Infinity], [Number.MAX_SAFE_INTEGER + 1], [1], [0, 4], [0, 0, -1], new Array(1)]) {
    const result = indexValidator.validateMemoryEvidenceIndexes(messages, raw);
    assert.equal(result.valid, false, JSON.stringify(raw));
    assert.equal(result.quotes, undefined, "invalid candidate never exposes partial accepted evidence");
    assert.ok(result.issues.length > 0);
  }
  const duplicate = indexValidator.validateMemoryEvidenceIndexes(messages, [3, 0, 3]);
  assert.deepEqual(duplicate.indexes, [3, 0]);
  assert.deepEqual(duplicate.quotes, ["嫉妬。", "嫉妬。"], "same text in distinct turns remains distinct at server resolution");
  assert.deepEqual(indexValidator.validateMemoryEvidenceIndexes(messages, [2]).quotes, [messages[2]]);
  assert.equal(indexValidator.validateMemoryEvidenceIndexes([], [0]).valid, false);
});

test("cross-turn regression: [3,4] produces two original Evidence quotes and persists both", async () => {
  const messages = ["さきさんについて話したい。", "彼女のSNSが気になる。", "おそらく特定の人物がいる。", "嫉妬。",
    "自分と関係ないところで彼女の日常が続いているところ。自分が彼女の中に存在しない感じに嫉妬する。距離を取らなければって思ったりする。"];
  const turns = messages.flatMap(content => [user(content), ai("Assistant context only")]);
  await withCaptureDebug(async () => {
    const { out, calls, firstReq } = await runCapture(turns, [{ ...BASE, summary: "彼女の日常への嫉妬", content: messages[4], evidenceUserMessageIndexes: [3, 4] }]);
    assert.equal(calls, 1);
    assert.equal(out.outcome.kind, "saved");
    assert.deepEqual(out.memoryObjects[0].evidenceQuotes, messages.slice(3));
    const encodedUsers = firstReq.userContent.split("=== USER'S ACTUAL STATEMENTS ===\n")[1].split("\n=== END USER'S ACTUAL STATEMENTS ===")[0];
    assert.deepEqual(JSON.parse(encodedUsers), messages.map((content, index) => ({ index, content })));
    const db = stubs["./db"] as Record<string, unknown>;
    // 新保存基盤 Phase 3-9：上のstubと同じ理由でstub対象を`putMemoryObjectWithOutbox`へ変更。
    const oldPut = db.putCapturedMemoryWithOutbox;
    const saved: unknown[] = [];
    db.putCapturedMemoryWithOutbox = async (m: unknown) => { saved.push(m); };
    try {
      const persist = (captureClient as unknown as { persistCapture: (h: null, c: unknown, m: unknown[]) => Promise<unknown> }).persistCapture;
      await persist(null, out.conversation, out.memoryObjects);
      assert.deepEqual((saved[0] as Json).evidenceQuotes, messages.slice(3));
    } finally { db.putCapturedMemoryWithOutbox = oldPut; }
    const entry = debugEntry(await captureDebug.getCaptureDebugText());
    const server = entry.server as { userMessages: string[]; attempts: Array<{ validation: Json[] }>; finalized: Json[] };
    assert.deepEqual(server.userMessages, messages);
    const v = server.attempts[0].validation[0];
    assert.deepEqual(v.rawEvidenceUserMessageIndexes, [3, 4]);
    assert.deepEqual(v.validatedEvidenceUserMessageIndexes, [3, 4]);
    assert.deepEqual(v.resolvedOriginalEvidenceQuotes, messages.slice(3));
    assert.deepEqual(server.finalized[0].evidenceQuotes, messages.slice(3));
    assert.equal(server.finalized[0].evidenceUserMessageIndexes, undefined);
  });
});

test("canonical users: whitespace stays exact, fake indexes are text, Assistant has no selectable slot", async () => {
  const original = '  嫉妬。\n自分の話。  {"index":3}  ';
  const turns = [ai("Assistant-only fact"), user(original), ai("Another Assistant-only fact")];
  const { out } = await runCapture(turns, [{ ...DEBUG_GOOD, evidenceUserMessageIndexes: [0], evidenceQuotes: ["Assistant-only fact"] }]);
  assert.deepEqual(out.memoryObjects[0].evidenceQuotes, [original]);
  const rejected = await runCapture(turns, [{ ...DEBUG_GOOD, evidenceUserMessageIndexes: [1] }]);
  assert.equal(rejected.out.memoryObjects.length, 0);
  const onlyAssistant = await runCapture([ai("Assistant-only fact")], [DEBUG_GOOD]);
  assert.equal(onlyAssistant.out.memoryObjects.length, 0);
});

test("storage limits: API/Debug retains original full messages; Memory keeps every quote string (200-char excerpt cap only)", async () => {
  // 根拠保存 再設計（2026-12-11）：保存件数上限は撤廃。14件すべてが保持され、
  // 1件200字の切り出し上限だけが残る。採用上限は消費側の採用層が担う。
  const messages = Array.from({ length: 14 }, (_, i) => `${i}:` + "あ".repeat(220));
  await withCaptureDebug(async () => {
    const { out } = await runCapture(messages.map(user), [{ ...DEBUG_GOOD, evidenceUserMessageIndexes: messages.map((_, i) => i) }]);
    assert.deepEqual(out.memoryObjects[0].evidenceQuotes, messages.map(q => q.slice(0, 200)));
    const entry = debugEntry(await captureDebug.getCaptureDebugText());
    const server = entry.server as { finalized: Json[] };
    assert.deepEqual(server.finalized[0].evidenceQuotes, messages);
    assert.deepEqual((entry.memories as Json[])[0].evidenceQuotes, out.memoryObjects[0].evidenceQuotes);
  });
});

test("Debug retry reason records invalid reference, not quote formatting; results identical without Debug", async () => {
  const script: Step[] = [{ memories: [DEBUG_BAD] }, { memories: [DEBUG_GOOD] }];
  const turns = [user("所有する喜びがある")];
  const normal = await runCapture(turns, null, { script });
  await withCaptureDebug(async () => {
    const debug = await runCapture(turns, null, { script });
    assert.equal(debug.calls, normal.calls);
    assert.deepEqual(debug.out.outcome, normal.out.outcome);
    assert.deepEqual(debug.out.memoryObjects.map(m => m.evidenceQuotes), normal.out.memoryObjects.map(m => m.evidenceQuotes));
    const entry = debugEntry(await captureDebug.getCaptureDebugText());
    const server = entry.server as { attempts: Array<{ retryReason: Json[] }> };
    assert.equal(server.attempts[0].retryReason[0].reason, "out-of-range");
    assert.deepEqual(server.attempts[0].retryReason[0].rawEvidenceUserMessageIndexes, [99]);
  });
});

test("index endpoint: invalid contract cases fail closed, duplicates alone pass without retry", async () => {
  const turns = [user("嫉妬。"), ai("Assistant-only"), user(" \n ")];
  for (const raw of [99, {}, null, [], [2], [-1], [0.5], ["0"], [null], [0, 2], [0, 0, 1]]) {
    const { out, calls } = await runCapture(turns, [{ ...DEBUG_GOOD, evidenceUserMessageIndexes: raw }]);
    assert.equal(out.memoryObjects.length, 0, JSON.stringify(raw));
    assert.equal(calls, 2);
  }
  const duplicate = await runCapture(turns, [{ ...DEBUG_GOOD, evidenceUserMessageIndexes: [0, 0] }]);
  assert.equal(duplicate.calls, 1);
  assert.deepEqual(duplicate.out.memoryObjects[0].evidenceQuotes, ["嫉妬。"]);
});

test("identical User turns: server retains distinct references; storage keeps distinct occurrences", async () => {
  await withCaptureDebug(async () => {
    const { out } = await runCapture([user("嫉妬。"), ai("…"), user("嫉妬。")], [{ ...DEBUG_GOOD, evidenceUserMessageIndexes: [0, 1, 0] }]);
    const entry = debugEntry(await captureDebug.getCaptureDebugText());
    const server = entry.server as { attempts: Array<{ validation: Json[] }>; finalized: Json[] };
    assert.deepEqual(server.attempts[0].validation[0].validatedEvidenceUserMessageIndexes, [0, 1]);
    assert.deepEqual(server.finalized[0].evidenceQuotes, ["嫉妬。", "嫉妬。"]);
    // 根拠保存 再設計の最終ゲート（2026-12-11）：同一文字列でも出典発言が異なる出現は
    // 独立した根拠として保存層にも並存する（旧・文字列dedupeは反復の独立性を消していた）。
    assert.deepEqual(out.memoryObjects[0].evidenceQuotes, ["嫉妬。", "嫉妬。"]);
    assert.deepEqual(
      (out.memoryObjects[0].evidencePositions as Array<{ index: number }>).map((p) => p.index),
      [0, 1],
    );
  });
});

// ===========================================================================
// Temporal Phase 1B：Memory.statedAt（ユーザーがその情報を述べた時刻）。検証済みevidence indexのuser turn timestampだけから決める。
// ===========================================================================
const evidenceMod = require(path.join(ROOT, "lib/captureEvidence.js")) as typeof import("./captureEvidence");
const userAt = (content: string, timestamp: string | undefined) => ({ role: "user" as const, content, ...(timestamp !== undefined ? { timestamp } : {}) });
const aiAt = (content: string, timestamp: string) => ({ role: "ai" as const, content, timestamp });
const TS = { t1000: "2026-08-26T01:00:00.000Z", t1020: "2026-08-26T01:20:00.000Z", t1100: "2026-08-26T02:00:00.000Z", nextDay: "2026-08-27T15:30:00.000Z" };
const stamps = (...v: (string | undefined)[]) => v.map((timestamp) => ({ timestamp }));

test("StatedAt A1-A5: single evidence = that timestamp; multiple = the latest instant (order of indexes is irrelevant); duplicates and cross-day evidence", () => {
  const turns = stamps(TS.t1000, TS.t1100, TS.t1020, TS.nextDay);
  assert.equal(evidenceMod.resolveStatedAtFromEvidence(turns, [2]), TS.t1020, "1: single evidence, returned unchanged");
  assert.equal(evidenceMod.resolveStatedAtFromEvidence(turns, [0, 2]), TS.t1020, "2: latest of 10:00 and 10:20");
  assert.equal(evidenceMod.resolveStatedAtFromEvidence(turns, [0, 1]), TS.t1100, "2: 10:00 + 11:00 -> 11:00 (the later statement)");
  assert.equal(evidenceMod.resolveStatedAtFromEvidence(turns, [2, 0, 1]), TS.t1100, "3: unordered indexes -> by timestamp, not by index order");
  assert.equal(evidenceMod.resolveStatedAtFromEvidence(turns, [1, 0, 1, 0]), TS.t1100, "4: duplicate indexes");
  assert.equal(evidenceMod.resolveStatedAtFromEvidence(turns, [0, 3]), TS.nextDay, "5: evidence across JST days -> the latest instant");
  assert.equal(evidenceMod.resolveStatedAtFromEvidence(stamps("2026-08-26T01:00:00Z"), [0]), "2026-08-26T01:00:00Z", "no rounding / rewriting of a valid UTC ISO value");
});
test("StatedAt A6-A9: one missing / empty / invalid / non-existent timestamp among the evidence -> undefined (never salvage the valid ones)", () => {
  const good = TS.t1000;
  for (const [label, bad] of [["missing", undefined], ["empty", ""], ["invalid ISO", "yesterday"], ["no timezone", "2026-08-26T01:00:00"], ["offset", "2026-08-26T10:00:00+09:00"], ["non-existent date", "2026-02-30T01:00:00.000Z"], ["non-string", 12345 as unknown as string]] as const) {
    assert.equal(evidenceMod.resolveStatedAtFromEvidence(stamps(good, bad as string | undefined), [0, 1]), undefined, label);
    assert.equal(evidenceMod.resolveStatedAtFromEvidence(stamps(bad as string | undefined), [0]), undefined, `${label} (single)`);
  }
  assert.equal(evidenceMod.resolveStatedAtFromEvidence(stamps(good), [5]), undefined, "an index outside the user turns never resolves");
  assert.equal(evidenceMod.resolveStatedAtFromEvidence(stamps(good), []), undefined, "no evidence");
});

// ---- 直接サーバー（/api/capture）を呼ぶ ----
async function callRoute(turns: unknown[], llmMemories: Json[], script?: Step[]) {
  rec.allMemories = []; rec.fixed = llmMemories; rec.script = script ? [...script] : null; rec.requests = [];
  try {
    const res = await captureRoute.POST(new Request("http://x/api/capture", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ persona: "analyst", turns, existingMemories: [], relatedMemories: [] }) }));
    return { status: res.status, body: (await res.json()) as { memories: Json[] } };
  } finally { rec.script = null; }
}
const STATED_BASE = { ...BASE, summary: "黄金湯に行った", content: "黄金湯に行った", keywords: ["黄金湯"] };

test("StatedAt B10-B12 / C13: invalid evidence is still dropped as before; an Assistant timestamp can never become statedAt; a model-supplied statedAt is never trusted", async () => {
  const turns = [aiAt("先に話すAI", "2026-08-27T00:00:00.000Z"), userAt("昨日、黄金湯に行った", TS.t1000), aiAt("いいですね", "2026-08-27T00:01:00.000Z")];
  for (const bad of [[7], [-1], [0.5], ["0"], []]) {
    const { body } = await callRoute(turns, [{ ...STATED_BASE, evidenceUserMessageIndexes: bad }]);
    assert.equal(body.memories.length, 0, `dropped as before: ${JSON.stringify(bad)}`);
  }
  // index 1 does not exist (only one user message): the Assistant turn is not selectable, so its timestamp can never be used
  assert.equal((await callRoute(turns, [{ ...STATED_BASE, evidenceUserMessageIndexes: [1] }])).body.memories.length, 0);
  const ok = (await callRoute(turns, [{ ...STATED_BASE, evidenceUserMessageIndexes: [0], statedAt: "2030-01-01T00:00:00.000Z" }])).body.memories[0];
  assert.equal(ok.statedAt, TS.t1000, "the user turn's timestamp, not the model's value nor the Assistant turn's");
  // evidence whose timestamp is unusable: the model's value must not survive either
  const noStamp = (await callRoute([userAt("昨日、黄金湯に行った", undefined), aiAt("…", TS.t1000)], [{ ...STATED_BASE, evidenceUserMessageIndexes: [0], statedAt: "2030-01-01T00:00:00.000Z" }])).body.memories[0];
  assert.equal("statedAt" in noStamp, false, "fail closed: no fallback and no model value");
});
test("StatedAt C14-C16: statedAt comes only from validated evidence; the retry path does the same; evidenceUserMessageIndexes never leaves the server", async () => {
  const turns = [userAt("最近、黄金湯によく行く", TS.t1000), aiAt("そうなんですね", TS.t1000), userAt("先週も行った", TS.t1020), aiAt("…", TS.nextDay), userAt("関係ない話", TS.nextDay)];
  const multi = (await callRoute(turns, [{ ...STATED_BASE, evidenceUserMessageIndexes: [1, 0] }])).body.memories[0];
  assert.equal(multi.statedAt, TS.t1020, "14: latest of the validated evidence (user 0 and user 1), not of the whole conversation");
  assert.equal("evidenceUserMessageIndexes" in multi, false, "16: the indexes are not in the response");
  assert.deepEqual(multi.evidenceQuotes, ["先週も行った", "最近、黄金湯によく行く"]);
  // 15: first attempt has an invalid index -> one retry -> the recovered candidate gets its own statedAt
  const retried = await callRoute(turns, [], [{ memories: [{ ...STATED_BASE, evidenceUserMessageIndexes: [99] }] }, { memories: [{ ...STATED_BASE, evidenceUserMessageIndexes: [2] }] }]);
  assert.equal(retried.body.memories.length, 1);
  assert.equal(retried.body.memories[0].statedAt, TS.nextDay);
  assert.equal("evidenceUserMessageIndexes" in retried.body.memories[0], false);
});
test("StatedAt C17: eventTime is unchanged and independent (yesterday relative to the evidence turn's JST day) while statedAt is the instant itself", async () => {
  const said = "2026-08-26T11:15:00.000Z"; // JST 8/26 20:15
  const turns = [userAt("昨日、黄金湯に行った", said), aiAt("いいですね", "2026-08-26T11:16:00.000Z")];
  const m = (await callRoute(turns, [{ ...STATED_BASE, evidenceUserMessageIndexes: [0], eventTimeSource: "yesterday", eventTimeQuote: "昨日" }])).body.memories[0];
  assert.equal(m.eventTime, "2026-08-25"); assert.equal(m.eventTimePrecision, "day");
  assert.equal(m.statedAt, said, "the exact instant, not the JST date and not eventTime");
  const without = (await callRoute(turns, [{ ...STATED_BASE, evidenceUserMessageIndexes: [0] }])).body.memories[0];
  assert.equal(without.eventTime, undefined, "eventTime logic untouched when there is no eventTimeSource");
});

test("StatedAt D18-D21: the client keeps only a valid UTC ISO that equals a real user turn's timestamp; recomputation never happens; Memory.date is unchanged", async () => {
  const turns = [userAt("昨日、黄金湯に行った", TS.t1000), aiAt("いいですね", TS.t1020), userAt("先週も行った", TS.t1100)];
  const { out } = await runCapture(turns, [{ ...STATED_BASE, evidenceUserMessageIndexes: [0, 1] }]);
  assert.equal(out.memoryObjects[0].statedAt, TS.t1100, "18: stored on the new Memory");
  assert.equal(out.memoryObjects[0].date, T0, "Memory.date is still conversation.startedAt");
  // a statedAt that the server could not have produced from this conversation is ignored by the client
  const trusted = (v: unknown) => evidenceMod.trustedStatedAt(v, turns);
  assert.equal(trusted(TS.t1000), TS.t1000);
  assert.equal(trusted("2026-08-26T05:00:00.000Z"), undefined, "19: valid but not any user turn's timestamp");
  assert.equal(trusted(TS.t1020), undefined, "an Assistant turn's timestamp is not a user timestamp");
  for (const bad of ["yesterday", "", "2026-02-30T01:00:00.000Z", "2026-08-26T01:00:00+09:00", null, 5]) assert.equal(trusted(bad), undefined, `20: ${JSON.stringify(bad)}`);
  // 21: Reflection / Source never carry statedAt (Phase 1B generates it for new normal Memory in Capture only)
  const reflectionSrc = require("node:fs").readFileSync("src/lib/reflection.ts", "utf8");
  assert.ok(!reflectionSrc.includes("statedAt"), "Reflection is untouched");
});
test("StatedAt: a Memory without a usable evidence timestamp is still saved (statedAt undefined, no fallback)", async () => {
  const turns = [userAt("昨日、黄金湯に行った", "not-a-timestamp"), aiAt("いいですね", TS.t1020)];
  const { out } = await runCapture(turns, [{ ...STATED_BASE, evidenceUserMessageIndexes: [0] }]);
  assert.equal(out.outcome.kind, "saved");
  assert.equal("statedAt" in out.memoryObjects[0], false);
  assert.notEqual(out.memoryObjects[0].statedAt, T0);
});
test("StatedAt E22: the captured Memory's statedAt reaches IndexedDB (putMemoryObjectWithOutbox) and the Vault Markdown, and survives parsing", async () => {
  const turns = [userAt("昨日、黄金湯に行った", TS.t1000), aiAt("いいですね", TS.t1020)];
  const { out } = await runCapture(turns, [{ ...STATED_BASE, evidenceUserMessageIndexes: [0] }]);
  const db = stubs["./db"] as Record<string, unknown>;
  const oldPut = db.putCapturedMemoryWithOutbox; const saved: Json[] = [];
  db.putCapturedMemoryWithOutbox = async (m: Json) => { saved.push(m); };
  try {
    const persist = (captureClient as unknown as { persistCapture: (h: null, c: unknown, m: unknown[]) => Promise<unknown> }).persistCapture;
    await persist(null, out.conversation, out.memoryObjects);
  } finally { db.putCapturedMemoryWithOutbox = oldPut; }
  assert.equal(saved[0].statedAt, TS.t1000, "IndexedDB / Outbox write receives statedAt");
  const md = markdownMod.memoryObjectToMarkdown(out.memoryObjects[0] as never);
  assert.ok(md.includes(`statedAt: "${TS.t1000}"`));
  assert.equal((markdownMod.parseMemoryObjectMarkdown(md) as unknown as { statedAt?: string } | null)?.statedAt, TS.t1000);
});

// ===========================================================================
// Temporal Phase 2A-1：eventTimeの基準は「quoteが発言されたuser turnのMessage Time」だけ
// ===========================================================================
const ET_BASE = { ...STATED_BASE };
async function etOf(turns: unknown[], over: Json): Promise<Json> {
  const r = await callRoute(turns, [{ ...ET_BASE, evidenceUserMessageIndexes: [0], ...over }]);
  assert.equal(r.body.memories.length, 1);
  return r.body.memories[0];
}
const one = (said: string, content: string) => [userAt(content, said), aiAt("そうなんですね", said)];
const FIVE: [string, string, number][] = [["today", "今日", 0], ["yesterday", "昨日", -1], ["day-before-yesterday", "一昨日", -2], ["tomorrow", "明日", 1], ["day-after-tomorrow", "明後日", 2]];
const addDays = (ymd: string, d: number) => new Date(Date.parse(ymd + "T00:00:00Z") + d * 86400000).toISOString().slice(0, 10);

test("EventTime 1: the five fixed tokens resolve from the Message Time's JST day (daytime)", async () => {
  const said = "2026-08-26T03:00:00.000Z"; // JST 8/26 12:00
  for (const [src, word, off] of FIVE) {
    const m = await etOf(one(said, `${word}、黄金湯に行った`), { eventTimeSource: src, eventTimeQuote: word });
    assert.equal(m.eventTime, addDays("2026-08-26", off), src); assert.equal(m.eventTimePrecision, "day");
  }
});
test("EventTime 2-4: JST 23:59 / JST 00:01 / UTC date differs from JST date", async () => {
  const cases: [string, string][] = [["2026-08-26T14:59:00.000Z", "2026-08-26"], ["2026-08-26T15:01:00.000Z", "2026-08-27"], ["2026-08-26T16:30:00.000Z", "2026-08-27"], ["2026-08-26T14:00:00.000Z", "2026-08-26"]];
  for (const [said, jst] of cases) for (const [src, word, off] of FIVE) {
    const m = await etOf(one(said, `${word}のこと`), { eventTimeSource: src, eventTimeQuote: word });
    assert.equal(m.eventTime, addDays(jst, off), `${said} ${src}`);
  }
});
test("EventTime 5-6: a conversation spanning midnight uses the evidence turn's own day; Capture on a later day gives the same result", async () => {
  const turns = [userAt("今日は忙しかった", "2026-08-26T14:00:00.000Z"), aiAt("…", "2026-08-26T14:01:00.000Z"), userAt("明日は休み", "2026-08-26T16:00:00.000Z")];
  const a = await etOf(turns, { evidenceUserMessageIndexes: [0], eventTimeSource: "today", eventTimeQuote: "今日" });
  const b = await etOf(turns, { evidenceUserMessageIndexes: [1], eventTimeSource: "tomorrow", eventTimeQuote: "明日" });
  assert.equal(a.eventTime, "2026-08-26"); assert.equal(b.eventTime, "2026-08-28", "JST 8/27 01:00 + 1");
  // Capture date is not an input: shifting the system clock a month later changes nothing
  const RealDate = Date; const later = new RealDate("2026-10-06T12:00:00Z").getTime();
  (globalThis as { Date: unknown }).Date = class extends RealDate { constructor(...args: unknown[]) { if (args.length === 0) super(later); else super(...(args as [string])); } static now() { return later; } };
  try {
    const a2 = await etOf(turns, { evidenceUserMessageIndexes: [0], eventTimeSource: "today", eventTimeQuote: "今日" });
    assert.equal(a2.eventTime, "2026-08-26");
  } finally { (globalThis as { Date: unknown }).Date = RealDate; }
});
test("EventTime 7-8: the quote is matched only against the validated evidence turns; a non-evidence duplicate is ignored", async () => {
  const turns = [userAt("昨日、黄金湯に行った", "2026-08-26T03:00:00.000Z"), aiAt("…", "2026-08-26T03:01:00.000Z"), userAt("昨日は雨だった", "2026-08-30T03:00:00.000Z")];
  const m = await etOf(turns, { evidenceUserMessageIndexes: [0], eventTimeSource: "yesterday", eventTimeQuote: "昨日" });
  assert.equal(m.eventTime, "2026-08-25", "turn 1 (later day) is not evidence, so it cannot make the quote ambiguous");
  const m2 = await etOf(turns, { evidenceUserMessageIndexes: [1], eventTimeSource: "yesterday", eventTimeQuote: "昨日" });
  assert.equal(m2.eventTime, "2026-08-29", "only the evidence turn is used");
  // a quote that exists only in a non-evidence turn does not resolve
  const m3 = await etOf([userAt("黄金湯に行った", "2026-08-26T03:00:00.000Z"), aiAt("…", "2026-08-26T03:01:00.000Z"), userAt("昨日は雨", "2026-08-30T03:00:00.000Z")], { eventTimeSource: "yesterday", eventTimeQuote: "昨日" });
  assert.equal("eventTime" in m3, false);
});
test("EventTime 9-10: the same quote on different JST days inside the evidence -> no eventTime; the same JST day (several matches) -> resolves", async () => {
  const diff = [userAt("昨日、黄金湯に行った", "2026-08-26T03:00:00.000Z"), aiAt("…", "2026-08-26T03:01:00.000Z"), userAt("昨日もよかった", "2026-08-28T03:00:00.000Z")];
  const m = await etOf(diff, { evidenceUserMessageIndexes: [0, 1], eventTimeSource: "yesterday", eventTimeQuote: "昨日" });
  assert.equal("eventTime" in m, false); assert.equal("eventTimePrecision" in m, false);
  const same = [userAt("昨日、黄金湯に行った", "2026-08-26T03:00:00.000Z"), aiAt("…", "2026-08-26T03:01:00.000Z"), userAt("昨日もよかった", "2026-08-26T09:00:00.000Z")];
  const s = await etOf(same, { evidenceUserMessageIndexes: [0, 1], eventTimeSource: "yesterday", eventTimeQuote: "昨日" });
  assert.equal(s.eventTime, "2026-08-25");
  // same instant-day expressed across the UTC boundary is still one JST day
  const edge = [userAt("昨日", "2026-08-26T14:30:00.000Z"), aiAt("…", "2026-08-26T14:31:00.000Z"), userAt("昨日", "2026-08-26T01:00:00.000Z")];
  assert.equal((await etOf(edge, { evidenceUserMessageIndexes: [0, 1], eventTimeSource: "yesterday", eventTimeQuote: "昨日" })).eventTime, "2026-08-25");
});
test("EventTime 11-13: quote mismatch / invalid timestamp -> no eventTime, and the LLM's own eventTime is never retained", async () => {
  const fake = { eventTime: "2030-01-01", eventTimePrecision: "day" };
  const ts = "2026-08-26T03:00:00.000Z";
  const mismatch = await etOf(one(ts, "黄金湯に行った"), { eventTimeSource: "yesterday", eventTimeQuote: "昨日", ...fake });
  assert.equal("eventTime" in mismatch, false, "quote not in the evidence turn"); assert.equal("eventTimePrecision" in mismatch, false);
  assert.equal("eventTimeSource" in mismatch, false); assert.equal("eventTimeQuote" in mismatch, false);
  for (const bad of ["not-a-timestamp", "2026-08-26T03:00:00+09:00", undefined]) {
    const m = await etOf([userAt("昨日、黄金湯に行った", bad), aiAt("…", ts)], { eventTimeSource: "yesterday", eventTimeQuote: "昨日", ...fake });
    assert.equal("eventTime" in m, false, String(bad)); assert.equal("eventTimePrecision" in m, false, String(bad));
  }
  const blank = await etOf(one(ts, "昨日、黄金湯に行った"), { eventTimeSource: "yesterday", eventTimeQuote: "   ", ...fake });
  assert.equal("eventTime" in blank, false);
});
test("EventTime 14-16: fixed source never falls back to the LLM value (quote failure, timestamp failure); explicit absolute dates on the none path still pass", async () => {
  const ts = "2026-08-26T03:00:00.000Z";
  const quoteFail = await etOf(one(ts, "黄金湯に行った"), { eventTimeSource: "today", eventTimeQuote: "今日", eventTime: "2026-01-01", eventTimePrecision: "day" });
  assert.equal(quoteFail.eventTime, undefined);
  const tsFail = await etOf([userAt("今日、黄金湯に行った", "bad"), aiAt("…", ts)], { eventTimeSource: "today", eventTimeQuote: "今日", eventTime: "2026-01-01", eventTimePrecision: "day" });
  assert.equal(tsFail.eventTime, undefined);
  const abs = await etOf(one(ts, "2026年10月5日に黄金湯に行った"), { eventTimeSource: "none", eventTime: "2026-10-05", eventTimePrecision: "day" });
  assert.equal(abs.eventTime, "2026-10-05"); assert.equal(abs.eventTimePrecision, "day");
});
test("EventTime 17-19: Phase 1B statedAt is unchanged by eventTime resolution; statedAt = the instant, eventTime = the previous JST day; Memory.date is untouched", async () => {
  const said = "2026-08-26T11:15:00.000Z";
  const turns = [userAt("昨日、黄金湯に行った", said), aiAt("いいですね", "2026-08-26T11:16:00.000Z"), userAt("関係ない", "2026-08-29T01:00:00.000Z")];
  const m = await etOf(turns, { evidenceUserMessageIndexes: [0], eventTimeSource: "yesterday", eventTimeQuote: "昨日" });
  assert.equal(m.statedAt, said); assert.equal(m.eventTime, "2026-08-25");
  // statedAt is the LATEST evidence timestamp (here turn 1), but eventTime still follows the turn that contains the quote
  const two = await etOf(turns, { evidenceUserMessageIndexes: [0, 1], eventTimeSource: "yesterday", eventTimeQuote: "昨日" });
  assert.equal(two.statedAt, "2026-08-29T01:00:00.000Z", "Phase 1B rule unchanged");
  assert.equal(two.eventTime, "2026-08-25", "statedAt is NOT used as the eventTime anchor");
  const { out } = await runCapture(turns, [{ ...ET_BASE, evidenceUserMessageIndexes: [0], eventTimeSource: "yesterday", eventTimeQuote: "昨日" }]);
  assert.equal(out.memoryObjects[0].date, T0, "Memory.date is still conversation.startedAt");
});
test("EventTime 20: the prompt carries no global 'today' (Capture day / last message day / startedAt); the year-less and relative-year rules forbid supplying a year", async () => {
  await callRoute(one("2026-08-26T16:00:00.000Z", "昨日の話"), []);
  const { userContent, systemInstruction } = rec.requests[0];
  for (const needle of ["本日の日付", "この会話の日付", "2026-08-27", "2026-08-26", new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10)]) assert.ok(!userContent.includes(needle), `userContent has no date anchor: ${needle}`);
  assert.ok(systemInstruction.includes("年はTsumugi側が発言日から決定的に補う"));
});
test("EventTime A: a later message never becomes the anchor of an earlier statement (来年 is not concretised)", async () => {
  const turns = [userAt("来年、引っ越そうかな", "2026-10-05T03:00:00.000Z"), aiAt("…", "2026-10-05T03:01:00.000Z"), userAt("今日は仕事が忙しかった", "2026-10-08T03:00:00.000Z")];
  for (const idx of [[0], [0, 1]]) {
    const m = await etOf(turns, { evidenceUserMessageIndexes: idx, eventTimeSource: "none", eventTime: "2027", eventTimePrecision: "year" });
    assert.equal("eventTime" in m, false, "an LLM-supplied year that the user never said is dropped"); assert.equal("eventTimePrecision" in m, false);
  }
  // 今年・去年は具体化しない（年なし月日は下のScheduleテストで発言日から解決する）
  for (const [said, et, prec] of [["今年行った", "2026", "year"], ["去年行った", "2025", "year"], ["去年の夏に行った", "2025", "year"]]) {
    const m = await etOf(one("2026-10-08T03:00:00.000Z", said), { eventTimeSource: "none", eventTime: et, eventTimePrecision: prec });
    assert.equal("eventTime" in m, false, said);
  }
});
test("EventTime B: an absolute date the user actually said is kept as before, whatever the later messages are", async () => {
  const later = [userAt("2026年10月4日に黄金湯へ行った", "2026-10-05T03:00:00.000Z"), aiAt("…", "2026-10-05T03:01:00.000Z"), userAt("別の話", "2026-10-08T03:00:00.000Z")];
  const m = await etOf(later, { eventTimeSource: "none", eventTime: "2026-10-04", eventTimePrecision: "day" });
  assert.equal(m.eventTime, "2026-10-04"); assert.equal(m.eventTimePrecision, "day");
  for (const [said, et, prec] of [["2026年8月に行った", "2026-08", "month"], ["2024年に行った", "2024", "year"], ["２０２６年１０月５日に行った", "2026-10-05", "day"], ["2026/10/05に行った", "2026-10-05", "day"]]) {
    const r = await etOf(one("2026-10-08T03:00:00.000Z", said), { eventTimeSource: "none", eventTime: et, eventTimePrecision: prec });
    assert.equal(r.eventTime, et, said);
  }
  // 年なし月日は evidence の発言日から解決する（非evidenceの年は使わない）
  const other = [userAt("10月4日に行った", "2026-10-05T03:00:00.000Z"), aiAt("…", "2026-10-05T03:01:00.000Z"), userAt("2026年の話", "2026-10-08T03:00:00.000Z")];
  assert.equal((await etOf(other, { eventTimeSource: "none", eventTime: "2026-10-04", eventTimePrecision: "day" })).eventTime, "2026-10-04");
});
test("EventTime C: changing the last user message's date does not change a fixed token's eventTime from an earlier evidence turn", async () => {
  const mk = (lastStamp: string) => [userAt("昨日、黄金湯に行った", "2026-10-05T03:00:00.000Z"), aiAt("…", "2026-10-05T03:01:00.000Z"), userAt("別の話", lastStamp)];
  for (const last of ["2026-10-05T04:00:00.000Z", "2026-10-08T03:00:00.000Z", "2027-03-01T03:00:00.000Z"]) {
    const m = await etOf(mk(last), { eventTimeSource: "yesterday", eventTimeQuote: "昨日" });
    assert.equal(m.eventTime, "2026-10-04", last);
  }
});
test("EventTime D: changing the Capture day does not change the result (fixed token and absolute date)", async () => {
  const RealDate = Date;
  const turns = [userAt("昨日、2026年10月3日の話もした", "2026-10-05T03:00:00.000Z"), aiAt("…", "2026-10-05T03:01:00.000Z")];
  for (const now of ["2026-10-06T00:00:00Z", "2027-01-01T12:00:00Z", "2026-10-05T03:00:00Z"]) {
    const t = new RealDate(now).getTime();
    (globalThis as { Date: unknown }).Date = class extends RealDate { constructor(...a: unknown[]) { if (a.length === 0) super(t); else super(...(a as [string])); } static now() { return t; } };
    try {
      assert.equal((await etOf(turns, { eventTimeSource: "yesterday", eventTimeQuote: "昨日" })).eventTime, "2026-10-04", now);
      assert.equal((await etOf(turns, { eventTimeSource: "none", eventTime: "2026-10-03", eventTimePrecision: "day" })).eventTime, "2026-10-03", now);
    } finally { (globalThis as { Date: unknown }).Date = RealDate; }
  }
});

test("Schedule: 来月・今月 resolve at month precision from the statement day; yearless month-day resolves to the nearest year", async () => {
  const dec = "2026-12-24T03:00:00.000Z"; // JST 12/24
  const next = await etOf(one(dec, "来月、写真展がある"), { eventTimeSource: "next-month", eventTimeQuote: "来月" });
  assert.equal(next.eventTime, "2027-01"); assert.equal(next.eventTimePrecision, "month");
  const thisM = await etOf(one(dec, "今月中に終わらせる"), { eventTimeSource: "this-month", eventTimeQuote: "今月" });
  assert.equal(thisM.eventTime, "2026-12"); assert.equal(thisM.eventTimePrecision, "month");
  const fitting = await etOf(one(dec, "12月30日に衣装合わせがある"), { eventTimeSource: "none", eventTime: "2026-12-30", eventTimePrecision: "day" });
  assert.equal(fitting.eventTime, "2026-12-30");
  const jan = await etOf(one(dec, "1月5日に会う約束"), { eventTimeSource: "none", eventTime: "2026-01-05", eventTimePrecision: "day" });
  assert.equal(jan.eventTime, "2027-01-05", "December statement about January is next year");
  const monthOnly = await etOf(one(dec, "1月に写真展がある"), { eventTimeSource: "none", eventTime: "2026-01", eventTimePrecision: "month" });
  assert.equal(monthOnly.eventTime, "2027-01");
  // 月日が発言に無い場合は具体化しない
  const ungrounded = await etOf(one(dec, "そのうち会う約束"), { eventTimeSource: "none", eventTime: "2026-12-30", eventTimePrecision: "day" });
  assert.equal("eventTime" in ungrounded, false);
  // 年の修飾がある月日・月は、発言日から年を推測しない
  for (const [said, et, prec] of [
    ["去年の12月30日に行った", "2026-12-30", "day"],
    ["来年の1月5日に会う約束", "2027-01-05", "day"],
    ["今年の12月に終わらせる", "2026-12", "month"],
    ["2025年の12月30日に行った", "2026-12-30", "day"],
  ]) {
    const qualified = await etOf(one(dec, said), { eventTimeSource: "none", eventTime: et, eventTimePrecision: prec });
    assert.equal("eventTime" in qualified, false, said);
    assert.equal("eventTimePrecision" in qualified, false, said);
  }
  // 年の修飾が月日の直前でなくても、同じ文の中にあれば年を推測しない
  const separatedQualifier = await etOf(
    one("2026-01-10T03:00:00.000Z", "来年は12月30日に会う約束"),
    { eventTimeSource: "none", eventTime: "2025-12-30", eventTimePrecision: "day" }
  );
  assert.equal("eventTime" in separatedQualifier, false);
  assert.equal("eventTimePrecision" in separatedQualifier, false);
  // 最も近い年は月差ではなく日付全体の距離で選ぶ
  const nearest = await etOf(
    one("2026-07-31T03:00:00.000Z", "1月1日に会う約束"),
    { eventTimeSource: "none", eventTime: "2026-01-01", eventTimePrecision: "day" }
  );
  assert.equal(nearest.eventTime, "2027-01-01");
});

// ===========================================================================
// Temporal Phase 2A-2：Profile validFromSourceの基準は、claimのquoteを発言したuser turnのMessage Time
// ===========================================================================
const PF_QUOTE = "明日からジムに通う予定";
const pfClaim = (over: Json = {}): Json => ({ category: "goal", key: "ジム通い", statement: "ジムに通う予定", tense: "planned", change: "none", stated: "explicit", quote: PF_QUOTE, validFromSource: "tomorrow", ...over });
const pfMemory = (claim: Json = pfClaim(), idx = [0]): Json => ({ ...STATED_BASE, evidenceUserMessageIndexes: idx, profileClaims: [claim] });
async function pfRoute(turns: unknown[], claim: Json = pfClaim(), idx = [0]): Promise<Json | undefined> {
  const r = await callRoute(turns, [pfMemory(claim, idx)]);
  assert.equal(r.body.memories.length, 1);
  return ((r.body.memories[0].profileClaims as Json[] | undefined) ?? [])[0];
}
const pfTurns = (said: string | undefined, content = PF_QUOTE) => [userAt(content, said), aiAt("いいですね", "2026-10-06T03:01:00.000Z")];
async function withClock<T>(iso: string, fn: () => Promise<T>): Promise<T> {
  const RealDate = Date; const t = new RealDate(iso).getTime();
  (globalThis as { Date: unknown }).Date = class extends RealDate { constructor(...a: unknown[]) { if (a.length === 0) super(t); else super(...(a as [string])); } static now() { return t; } };
  try { return await fn(); } finally { (globalThis as { Date: unknown }).Date = RealDate; }
}

test("Profile validFrom 1-2: 10/6 『明日から』 -> 10/7 whatever the Capture day is (server and end-to-end client)", async () => {
  const said = "2026-10-06T03:00:00.000Z"; // JST 10/6 12:00
  for (const now of ["2026-10-08T03:00:00.000Z", "2027-02-01T03:00:00.000Z", said]) {
    await withClock(now, async () => {
      const c = await pfRoute(pfTurns(said));
      assert.equal(c?.validFrom, "2026-10-07", now); assert.equal(c?.validFromPrecision, "day");
      const { out } = await runCapture(pfTurns(said), [pfMemory()]);
      const claim = (out.memoryObjects[0].profileClaims as Json[])[0];
      assert.equal(claim.validFrom, "2026-10-07", `client keeps it: ${now}`);
    });
  }
});
test("Profile validFrom 3-5: JST 23:59 / JST 00:01 / UTC date differs from JST date, for all five tokens", async () => {
  const OFF: Record<string, [string, number]> = { today: ["今日", 0], yesterday: ["昨日", -1], "day-before-yesterday": ["一昨日", -2], tomorrow: ["明日", 1], "day-after-tomorrow": ["明後日", 2] };
  const cases: [string, string][] = [["2026-10-06T14:59:00.000Z", "2026-10-06"], ["2026-10-06T15:01:00.000Z", "2026-10-07"], ["2026-10-06T16:30:00.000Z", "2026-10-07"]];
  for (const [said, jst] of cases) for (const [src, [word, off]] of Object.entries(OFF)) {
    const quote = `${word}からジムに通う予定`;
    const c = await pfRoute(pfTurns(said, quote), pfClaim({ quote, validFromSource: src }));
    assert.equal(c?.validFrom, addDays(jst, off), `${said} ${src}`);
  }
});
test("Profile validFrom 6-7: a conversation spanning days uses the sourceTurn's own day; later turns on other days change nothing", async () => {
  const turns = [userAt("今日は雑談", "2026-10-05T03:00:00.000Z"), aiAt("…", "2026-10-05T03:01:00.000Z"), userAt(PF_QUOTE, "2026-10-06T03:00:00.000Z"), aiAt("…", "2026-10-06T03:01:00.000Z"), userAt("また別の日の話", "2026-10-20T03:00:00.000Z")];
  const c = await pfRoute(turns, pfClaim(), [1]);
  assert.equal(c?.validFrom, "2026-10-07");
  const c2 = await pfRoute(turns, pfClaim(), [1, 2]);
  assert.equal(c2?.validFrom, "2026-10-07", "a later evidence turn is not the anchor");
  // same quote on different JST days -> no validFrom, but the claim itself stays
  const dup = [userAt(PF_QUOTE, "2026-10-06T03:00:00.000Z"), aiAt("…", "2026-10-06T03:01:00.000Z"), userAt(PF_QUOTE, "2026-10-09T03:00:00.000Z")];
  const c3 = await pfRoute(dup, pfClaim(), [0, 1]);
  assert.ok(c3, "claim kept"); assert.equal("validFrom" in c3!, false);
});
test("Profile validFrom 8-9: invalid / missing / timezone-less / impossible timestamp -> no validFrom, never the Capture day; the claim itself is kept", async () => {
  await withClock("2026-10-08T03:00:00.000Z", async () => {
    for (const bad of [undefined, "", "not-a-timestamp", "2026-10-06T12:00:00", "2026-10-06T12:00:00+09:00", "2026-02-30T01:00:00.000Z"]) {
      const c = await pfRoute(pfTurns(bad as string | undefined), pfClaim({ validFrom: "2030-01-01", validFromPrecision: "day" }));
      // A claim needs a parseable statedAt (existing rule, unchanged), so a totally unparseable timestamp drops the claim as before.
      // Whenever the claim survives (Date.parse accepts it, e.g. timezone-less / offset), it must carry no validFrom at all.
      if (c !== undefined) { assert.equal("validFrom" in c, false, `no validFrom: ${String(bad)}`); assert.equal("validFromPrecision" in c, false); }
      else assert.ok(["", "not-a-timestamp", "2026-02-30T01:00:00.000Z"].includes(String(bad)) || bad === undefined, `unexpected drop: ${String(bad)}`);
      if (bad === "2026-10-06T12:00:00" || bad === "2026-10-06T12:00:00+09:00") assert.ok(c, `claim kept (statedAt rule unchanged): ${bad}`);
    }
  });
  // end to end: the stored claim has no validFrom either, and no Capture-day value
  const { out } = await withClock("2026-10-08T03:00:00.000Z", () => runCapture(pfTurns(undefined), [pfMemory()]));
  const claim = ((out.memoryObjects[0].profileClaims ?? []) as Json[])[0];
  assert.equal("validFrom" in (claim ?? {}), false);
});
test("Profile validFrom 10-12: ProfileClaim.statedAt is still the source turn's timestamp; Memory.statedAt and Memory eventTime (Phase 2A-1) are unaffected", async () => {
  const said = "2026-10-06T03:00:00.000Z";
  const turns = [userAt("昨日、黄金湯に行った", "2026-10-05T03:00:00.000Z"), aiAt("…", "2026-10-05T03:01:00.000Z"), userAt(PF_QUOTE, said), aiAt("…", "2026-10-06T03:01:00.000Z")];
  const mem = { ...STATED_BASE, evidenceUserMessageIndexes: [0, 1], eventTimeSource: "yesterday", eventTimeQuote: "昨日", profileClaims: [pfClaim()] };
  const { out } = await withClock("2026-12-25T03:00:00.000Z", () => runCapture(turns, [mem]));
  const m = out.memoryObjects[0];
  const claim = (m.profileClaims as Json[])[0];
  assert.equal(claim.statedAt, said, "10: the source turn's timestamp");
  assert.equal(claim.validFrom, "2026-10-07");
  assert.equal(m.statedAt, said, "11: Memory.statedAt = latest evidence timestamp (Phase 1B)");
  assert.equal(m.eventTime, "2026-10-04", "12: Phase 2A-1 eventTime from the quote's own turn (10/5 - 1)");
  assert.equal(m.date, T0);
});

// ===========================================================================
// Capture Memory Boundary：関連Memory候補（他のConversationのMemory）は、Evidenceでも事実・語彙の出典でもない
// ===========================================================================
const FILO_USER = "最近フィロコフィアのことを調べてて、4:6メソッドを今度試してみようと思ってる。";
const FILO_RELATED = () => pastMemory({ id: "01RELATEDFILO0000000000000", content: "フィロコフィアの4:6メソッドを試したい。", summary: "フィロコフィアの4:6メソッドを実際に試してみたいと考えている", keywords: ["フィロコフィア", "4:6メソッド", "コーヒー", "抽出", "実験"], conversationId: "CONV-A" });
const FILO_OUT = (keywords: string[]): Json => ({ ...BASE, types: ["idea"], topicDecision: "sameTopic", sameTopicMemoryId: "01RELATEDFILO0000000000000", summary: "フィロコフィアの4:6メソッドを今度試してみようと考えている", content: FILO_USER, keywords, evidenceUserMessageIndexes: [0] });
const relatedSection = (userContent: string) => userContent.slice(userContent.indexOf("=== 関連Memory候補"), userContent.indexOf("=== END 関連Memory候補"));

test("Boundary 1-2: the client sends related Memories as id + summary only (no keywords); the summary stays as a Topic reference", async () => {
  const bodies: Json[] = [];
  rec.allMemories = [FILO_RELATED()]; rec.fixed = [FILO_OUT(["フィロコフィア", "4:6メソッド", "試す"])]; rec.script = null; rec.requests = [];
  const prev = global.fetch;
  global.fetch = (async (url: string, init: RequestInit) => { bodies.push(JSON.parse(String(init.body))); return captureRoute.POST(new Request("http://x" + url, init)); }) as typeof fetch;
  try {
    const conv = { id: "CONV-B", persona: "analyst", startedAt: T0, status: "active", createdAt: T0, updatedAt: T0, memoryObjectIds: [], turns: [user(FILO_USER), ai("抽出の変数化に興味がありますね。コーヒーの味を実験のように分解するのは面白そうです。")], metadata: { id: "x", schemaVersion: "0.1", source: "user", createdAt: T0, updatedAt: T0 } };
    await captureClient.captureConversation(conv, []);
  } finally { global.fetch = prev; }
  const related = bodies[0].relatedMemories as Json[];
  assert.equal(related.length, 1);
  assert.deepEqual(Object.keys(related[0]).sort(), ["id", "summary"], "id + summary only");
  const section = relatedSection(rec.requests[0].userContent);
  assert.ok(section.includes("フィロコフィアの4:6メソッドを実際に試してみたいと考えている"), "the summary is kept for Topic judgement");
  assert.ok(section.includes("01RELATEDFILO0000000000000"), "the id is kept (sameTopicMemoryId / topic inheritance)");
  for (const w of ["keywords", "コーヒー", "抽出", "実験"]) assert.ok(!section.includes(w), `related section has no ${w}`);
});
test("Boundary 2b: a server that still receives keywords (older client) never shows them; the Memory's OWN existing keywords are unchanged", async () => {
  rec.allMemories = []; rec.fixed = []; rec.script = null; rec.requests = [];
  const res = await captureRoute.POST(new Request("http://x/api/capture", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ persona: "analyst", turns: [user(FILO_USER)], existingMemories: [{ id: "OWN1", summary: "この会話のMemory", keywords: ["自分のkeyword"] }], relatedMemories: [{ id: "REL1", summary: "関連の要約", keywords: ["コーヒー", "抽出", "実験"] }] }) }));
  assert.equal(res.status, 200);
  const uc = rec.requests[0].userContent;
  const section = relatedSection(uc);
  assert.ok(section.includes("関連の要約") && !section.includes("keywords") && !section.includes("コーヒー"));
  assert.ok(uc.includes("keywords: 自分のkeyword"), "this conversation's own existing Memory still shows its keywords (UPDATE of the same conversation is unaffected)");
});
test("Boundary 3: the prompt states related Memories are not Evidence / not a source of facts, meaning or vocabulary, with the real NG examples", async () => {
  const { firstReq } = await runCapture([user(FILO_USER), ai("…")], [FILO_OUT(["フィロコフィア"])], { allMemories: [FILO_RELATED()] });
  const sys = firstReq.systemInstruction.replace(/\s+/g, "");
  for (const needle of [
    "関連Memory候補は、Evidenceではない。新しいMemoryの事実・意味・語彙の出典ではない",
    "関連Memory候補にしか存在しない事実を、新しいMemoryへ追加しない",
    "関連Memory候補にしか存在しない関係・原因・意図・感情・属性",
    "関連Memory候補のsummaryの表現を、新しいMemoryのsummary/contentへコピーしない",
    "今回のConversationのUSER'S ACTUAL STATEMENTSだけを根拠に作る",
    "言い換え（paraphrase）と、意味を増やさない自然な抽象化は、これまでどおり許可される",
    "関連Memory候補やAI RESPONSESにしか存在しない概念を、新しいkeywordとして追加しない",
    "keywordsに「コーヒー」「抽出」「実験」を足さない",
    "NG例3（関連Memory候補の表現をsummaryへ持ち込む場合）",
    "「特定の」「関係性」「不安」はUser発言に無く、関連Memory候補からの持ち込み",
  ].map((n) => n.replace(/\s+/g, ""))) assert.ok(sys.includes(needle), needle);
  assert.ok(firstReq.userContent.includes("Evidenceではなく、新しいMemoryの事実・意味・語彙の出典でもない"));
});
test("Boundary 4-5: no new drop / trim / retry — a candidate whose keywords match the related Memory is accepted unchanged; accept/drop logic and Evidence validation are untouched", async () => {
  const kws = ["フィロコフィア", "コーヒー", "抽出", "実験"];
  const { out, calls } = await runCapture([user(FILO_USER), ai("…")], [FILO_OUT(kws)], { allMemories: [FILO_RELATED()] });
  assert.equal(out.outcome.kind, "saved"); assert.equal(out.outcome.dropped, 0); assert.equal(calls, 1, "no retry added");
  assert.deepEqual(out.memoryObjects[0].keywords, kws, "keywords are not trimmed or filtered");
  // an invalid evidence reference is still dropped exactly as before
  const bad = await runCapture([user(FILO_USER), ai("…")], [{ ...FILO_OUT(kws), evidenceUserMessageIndexes: [9] }], { allMemories: [FILO_RELATED()], script: [{ memories: [{ ...FILO_OUT(kws), evidenceUserMessageIndexes: [9] }] }, { memories: [{ ...FILO_OUT(kws), evidenceUserMessageIndexes: [9] }] }] });
  assert.equal(bad.out.outcome.kind, "all-dropped"); assert.equal(bad.out.memoryObjects.length, 0);
});

// ===========================================================================
// M1+：契約の強制（existingMemoryObjectsは、このConversation自身のMemoryだけ）と、敵対的なAI応答
// ===========================================================================
test("M1+: 呼び出し側が誤って別Conversation由来のMemoryをexistingとして渡しても、UPDATEされず新規Memoryとして保存される（契約の強制）", async () => {
  const foreign = pastMemory({ content: "別の会話で話した内容。", summary: "別の会話の要約", keywords: ["別"], conversationId: "CONV-A" });
  const before = clone(foreign);
  const { out } = await runCapture(
    [user("今日は新しいことを話した。"), ai("…")],
    [{ ...BASE, existingMemoryId: foreign.id, topicDecision: "uncertain", summary: "新しい話", content: "今日は新しいことを話した。", keywords: ["新しい"], evidenceUserMessageIndexes: [0] }],
    { existing: [foreign], allMemories: [foreign] }
  );
  assert.deepEqual(foreign, before, "別Conversation由来のMemoryは不変");
  assert.equal(out.memoryObjects.length, 1);
  assert.notEqual(out.memoryObjects[0].id, foreign.id);
  assert.equal(out.memoryObjects[0].conversationId, "CONV-B");
  assert.deepEqual(out.conversation.memoryObjectIds, [out.memoryObjects[0].id]);
});

test("M1+: 敵対的なAI応答（他Conversation・Reflection・存在しないid・自Conversationのid・topic参照の併用）でも、更新されるのはこのConversation自身のMemoryだけ。出力は全てCONV-B", async () => {
  const foreign = pastMemory({ id: "01FOREIGNFOREIGNFOREIGNFO", content: "別の会話の内容。", summary: "別の会話の要約", keywords: ["別"], conversationId: "CONV-A", topicId: "TOPIC-X" });
  const reflection = pastMemory({ id: "01REFLECTREFLECTREFLECT01", content: "振り返り", summary: "振り返りの要約", keywords: ["振り返り"], conversationId: "CONV-A" });
  (reflection.metadata as Json).source = "system-generated";
  const own = pastMemory({ id: "01OWNOWNOWNOWNOWNOWNOWNOW1", content: "この会話の最初のメモ。", summary: "この会話の最初のメモ", keywords: ["メモ"], conversationId: "CONV-B" });
  const snapshots = clone([foreign, reflection]);
  const item = (n: number, extra: Json): Json => ({ ...BASE, topicDecision: "uncertain", summary: `要約${n}`, content: `内容${n}`, keywords: [`語${n}`], evidenceUserMessageIndexes: [0], ...extra });
  const llm = [
    item(1, { existingMemoryId: foreign.id }),
    item(2, { existingMemoryId: reflection.id }),
    item(3, { existingMemoryId: "01NOSUCHNOSUCHNOSUCHNOSU" }),
    item(4, { existingMemoryId: own.id }),
    item(5, { existingMemoryId: foreign.id, topicDecision: "sameTopic", sameTopicMemoryId: foreign.id }),
  ];
  const { out } = await runCapture([user("今日の出来事を話した。"), ai("…")], llm, { existing: [own], allMemories: [foreign, reflection, own] });
  assert.deepEqual([foreign, reflection], snapshots, "他Conversation由来のMemoryとReflectionは不変");
  assert.ok(out.memoryObjects.length > 0);
  const ids = out.memoryObjects.map((m) => m.id);
  assert.ok(!ids.includes(foreign.id) && !ids.includes(reflection.id), "他Conversation由来のMemory・Reflectionは保存対象に含まれない");
  assert.ok(ids.filter((id) => id === own.id).length <= 1, "自Conversationのidが指された場合だけ、1件がUPDATEとして扱われる");
  for (const m of out.memoryObjects) assert.equal(m.conversationId, "CONV-B", "出力は全てこのConversation由来");
  assert.equal(new Set(out.conversation.memoryObjectIds).has(foreign.id), false);
});

test("N6訂正: 本人が過去の理由・AIの解釈を言い直したら、新規Memoryに訂正リンク（corrections）が付く。対象Memoryは書き換えられない", async () => {
  const reasonTarget = {
    ...pastMemory({ id: "01TARGETREASON0000000000A", content: "転職はやめた。給料が下がるから", summary: "転職はやめることにした。理由は給料が下がるからだと話した。", keywords: ["転職", "給料"] }),
    evidenceQuotes: ["転職はやめた。理由は給料が下がるからだ"], statedAt: "2026-09-21T16:42:43.000Z",
  };
  const reflectionTarget = pastMemory({ id: "01TARGETREFLECTION000000A", content: "転職をやめたのは、お金への不安が強かったからだろう。", summary: "転職をやめたのは、お金への不安が強かったからだろう。", keywords: ["転職", "お金"] });
  (reflectionTarget.metadata as Json).source = "system-generated";
  const snapshots = clone([reasonTarget, reflectionTarget]);
  const { out } = await runCapture(
    [user("給料って言ったけど、本当は今のチームを離れたくなかったからなんだ"), ai("そうだったんですね")],
    [{ ...BASE, topicDecision: "newTopic", summary: "転職をやめた理由を言い直し、本当は今のチームを離れたくなかったからだと話した", content: "転職をやめた理由を言い直した。", keywords: ["転職", "チーム"], evidenceUserMessageIndexes: [0] }],
    { allMemories: [reasonTarget, reflectionTarget] }
  );
  assert.deepEqual([reasonTarget, reflectionTarget], snapshots, "訂正対象のMemoryは一切書き換えられない（リンクは訂正した側にだけ付く）");
  assert.equal(out.memoryObjects.length, 1);
  const created = out.memoryObjects[0] as unknown as { corrections?: { targetMemoryId: string; quote: string }[] };
  assert.ok(created.corrections, "新規Memoryに corrections が保存される");
  assert.deepEqual(created.corrections.map((c) => c.targetMemoryId).sort(), [reasonTarget.id, reflectionTarget.id].sort(), "本人の理由の記録とAIの振り返りの両方へリンクする");
  assert.ok(created.corrections.every((c) => c.quote.includes("本当は")), "リンクには本人の訂正の逐語が入る");
});

test("N6訂正: 時間で気持ちが変わっただけの言い方は、訂正リンクを作らない（過去の記録を無効化しない）", async () => {
  const reasonTarget = {
    ...pastMemory({ id: "01TARGETREASON0000000000B", content: "転職はやめた。給料が下がるから", summary: "転職はやめることにした。理由は給料が下がるからだと話した。", keywords: ["転職", "給料"] }),
    evidenceQuotes: ["転職はやめた。理由は給料が下がるからだ"], statedAt: "2026-09-21T16:42:43.000Z",
  };
  const { out } = await runCapture(
    [user("というより、前は給料のことが気になってたけど、今はチームの雰囲気のほうが気になる"), ai("そうなんですね")],
    [{ ...BASE, topicDecision: "newTopic", summary: "給料よりチームの雰囲気が気になるようになった", content: "気持ちの変化。", keywords: ["転職", "チーム"], evidenceUserMessageIndexes: [0] }],
    { allMemories: [reasonTarget] }
  );
  assert.equal(out.memoryObjects.length, 1);
  const created = out.memoryObjects[0] as unknown as { corrections?: unknown[] };
  assert.equal(created.corrections, undefined, "変化の言い方では corrections は付かない");
});

test("N6訂正: 理由の追加（〜だけじゃなくて〜も）は、訂正リンクを作らない", async () => {
  const reasonTarget = {
    ...pastMemory({ id: "01TARGETREASON0000000000C", content: "転職はやめた。給料が下がるから", summary: "転職はやめることにした。理由は給料が下がるからだと話した。", keywords: ["転職", "給料"] }),
    evidenceQuotes: ["転職はやめた。理由は給料が下がるからだ"], statedAt: "2026-09-21T16:42:43.000Z",
  };
  const { out } = await runCapture(
    [user("あと、給料だけじゃなくて、通勤時間も長かったからなんだ"), ai("そうなんですね")],
    [{ ...BASE, topicDecision: "newTopic", summary: "転職をやめた理由に通勤時間も加えた", content: "理由の追加。", keywords: ["転職", "給料", "通勤"], evidenceUserMessageIndexes: [0] }],
    { allMemories: [reasonTarget] }
  );
  assert.equal(out.memoryObjects.length, 1);
  const created = out.memoryObjects[0] as unknown as { corrections?: unknown[] };
  assert.equal(created.corrections, undefined, "追加の言い方では corrections は付かない");
});

test("M1+: 会話境界のCaptureは、このConversation自身のMemoryが無い前提（existingは空）で呼ばれる。この前提を変える変更は、ここで検出されレビューされる", () => {
  const raw = fs.readFileSync(path.join(ROOT, "..", "src", "components", "ChatScreen.tsx"), "utf8");
  const src = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");   // コメント中の言及は数えない
  const all = (src.match(/\bcaptureConversation\(\s*[^)\s]/g) ?? []).length;
  const emptyExisting = (src.match(/\bcaptureConversation\(\s*[\w.]+\s*,\s*\[\]\s*(,[^)]*)?\)/g) ?? []).length;
  assert.ok(all >= 1, "呼び出し元が存在する");
  assert.equal(emptyExisting, all, "captureConversationの全呼び出しで、既存Memory引数は空配列（UPDATE対象が構造的に存在しない）");
});

// ===========================================================================
// Issue #69：直接書き込み失敗時のセッション内flush再試行（Mechanism 3）
// `./vault`スタブへ書き込み系を追加で差し込む（capture.jsは同じexports
// オブジェクトを参照するため、後からの追加が呼び出し時に見える）。
// fake flushは「失敗した直接書き込みの対象が、flushで着地する」実挙動を模す。
// ===========================================================================

const capturePersist = require(path.join(ROOT, "lib/capture.js")) as {
  persistConversation: (h: unknown, c: unknown, p?: string, a?: boolean) => Promise<{ conversationFailed: boolean; backgroundSyncPromise: Promise<void> | null }>;
  persistCapture: (h: unknown, c: unknown, ms: unknown[], p?: string, a?: boolean) => Promise<{ conversationFailed: boolean; failedMemoryIds: string[]; backgroundSyncPromise: Promise<void> | null }>;
};

const vaultFake = {
  files: new Map<string, unknown>(),
  pending: new Map<string, unknown>(),
  failConversation: 0,
  failMemory: 0,
  flushCalls: 0,
  reset() {
    this.files.clear();
    this.pending.clear();
    this.failConversation = 0;
    this.failMemory = 0;
    this.flushCalls = 0;
  },
};

function installVaultWriteFakes() {
  const vaultStub = stubs["./vault"] as Record<string, unknown>;
  vaultStub.writeConversationMarkdown = async (_h: unknown, c: { id: string }) => {
    if (vaultFake.failConversation > 0) {
      vaultFake.failConversation -= 1;
      vaultFake.pending.set(`conv:${c.id}`, c);
      throw new Error("simulated direct write failure");
    }
    vaultFake.files.set(`conv:${c.id}`, c);
  };
  vaultStub.writeMemoryObjectMarkdown = async (_h: unknown, m: { id: string }) => {
    if (vaultFake.failMemory > 0) {
      vaultFake.failMemory -= 1;
      vaultFake.pending.set(`mem:${m.id}`, m);
      throw new Error("simulated direct write failure");
    }
    vaultFake.files.set(`mem:${m.id}`, m);
  };
  vaultStub.flushPendingToVault = async () => {
    vaultFake.flushCalls += 1;
    for (const [k, v] of vaultFake.pending) vaultFake.files.set(k, v);
    vaultFake.pending.clear();
    return { writtenCount: 0, failedCount: 0, heldCount: 0, heldByReason: null };
  };
}

function i69Conversation(id: string): Json {
  return {
    id, persona: "companion", status: "active", startedAt: T0, endedAt: T0, createdAt: T0, updatedAt: T0,
    turns: [user("こんにちは")], memoryObjectIds: [],
    metadata: { id: "meta", source: "ai-capture", schemaVersion: "0.1", createdAt: T0, updatedAt: T0 },
  };
}

test("Issue69 Capture: 会話の直接書き込みが失敗しても、セッション内のflush再試行で着地する", async () => {
  installVaultWriteFakes();
  vaultFake.reset();
  vaultFake.failConversation = 1;
  const result = await capturePersist.persistConversation({}, i69Conversation("I69-CONV-1"));
  assert.equal(result.conversationFailed, false);
  assert.equal(vaultFake.flushCalls, 1, "失敗を検知してflushが1回駆動される");
  assert.ok(vaultFake.files.has("conv:I69-CONV-1"), "再試行でファイルが着地する");
});

test("Issue69 Capture: 背景sync経路でも、直接書き込みの失敗がflush再試行で着地する", async () => {
  installVaultWriteFakes();
  vaultFake.reset();
  vaultFake.failConversation = 1;
  const result = await capturePersist.persistConversation({}, i69Conversation("I69-CONV-2"), "background", false);
  assert.ok(result.backgroundSyncPromise);
  await result.backgroundSyncPromise;
  assert.equal(vaultFake.flushCalls, 1);
  assert.ok(vaultFake.files.has("conv:I69-CONV-2"));
});

test("Issue69 Capture: Memoryの直接書き込みが失敗しても、セッション内のflush再試行で着地する", async () => {
  installVaultWriteFakes();
  vaultFake.reset();
  vaultFake.failMemory = 1;
  const memory = pastMemory({ id: "I69MEM000000000000000001", content: "内容", summary: "要約", keywords: [] });
  const result = await capturePersist.persistCapture({}, i69Conversation("I69-CONV-3"), [memory]);
  assert.deepEqual(result.failedMemoryIds, []);
  assert.equal(vaultFake.flushCalls, 1);
  assert.ok(vaultFake.files.has("mem:I69MEM000000000000000001"));
});

test("Issue69 Capture: 直接書き込みが成功した場合はflushを駆動しない", async () => {
  installVaultWriteFakes();
  vaultFake.reset();
  const result = await capturePersist.persistConversation({}, i69Conversation("I69-CONV-4"));
  assert.equal(result.conversationFailed, false);
  assert.equal(vaultFake.flushCalls, 0);
  assert.ok(vaultFake.files.has("conv:I69-CONV-4"));
});

test("残存判断点: canonical確定（IndexedDB保存）失敗はconversationFailedで明示され、保持した入力の再試行で保存できる", async () => {
  installVaultWriteFakes();
  vaultFake.reset();
  // 保存先書き込みは実vault.tsの版一致ガードで止まる（canonical不在拒否はstorage-p1で固定）。
  // ここでは「失敗が呼び出し側へ明示されること」と「保持した同じ入力の再試行で着地すること」を固定する。
  const vaultStub = stubs["./vault"] as Record<string, unknown>;
  const realWrite = vaultStub.writeConversationMarkdown;
  vaultStub.writeConversationMarkdown = async () => { throw new Error("stale-snapshot-canonical-missing"); };
  const dbStub = stubs["./db"] as Record<string, unknown>;
  let failPut = true;
  dbStub.putConversation = async () => { if (failPut) throw new Error("simulated IndexedDB failure"); };
  try {
    const conv = i69Conversation("R-CONV-1");
    const failed = await capturePersist.persistConversation({}, conv);
    assert.equal(failed.conversationFailed, true, "保存失敗を成功と混同しない（画面のsaveFailed表示の材料）");
    assert.ok(!vaultFake.files.has("conv:R-CONV-1"), "canonical未確定の版は保存先へ書かれていない");
    // 入力は呼び出し側（画面の会話）に保持されたまま。再試行（次の発言の保存等）で同じ入力が着地する
    failPut = false;
    vaultStub.writeConversationMarkdown = realWrite;
    const retried = await capturePersist.persistConversation({}, conv);
    assert.equal(retried.conversationFailed, false);
    assert.ok(vaultFake.files.has("conv:R-CONV-1"), "再試行で保存できる");
  } finally {
    delete dbStub.putConversation;
    vaultStub.writeConversationMarkdown = realWrite;
  }
  // 画面側：conversationFailedを受けて保存失敗を明示する配線があること
  const chat = fs.readFileSync(path.join(ROOT, "..", "src", "components", "ChatScreen.tsx"), "utf8");
  assert.ok(chat.includes('setSendStatus("saveFailed")'), "保存失敗を画面に明示する");
  assert.ok(chat.includes("会話を端末に保存できませんでした"), "保存失敗の文言がある");
  assert.ok(chat.includes("次の発言を送ると、まとめて保存を試み直します"), "再試行の案内がある");
  // 「会話を終える」経路でも同じ失敗を捨てない：終了の保存が失敗したら
  // 終えたことにせず、追加の発言なしで保存を試み直す導線を出す。
  assert.ok(chat.includes('setSendStatus("endSaveFailed")'), "会話終了時の保存失敗を画面に明示する");
  assert.ok(chat.includes("会話を終えるための保存ができませんでした"), "終了時保存失敗の文言がある");
  assert.ok(chat.includes("保存をもう一度試す"), "追加の発言を必要としない再試行導線がある");
});

test("保存先の「確認する」は背景確認・他操作と競合しても無言で終わらない（合流・確認中表示・失敗明示）", () => {
  const chat = fs.readFileSync(path.join(ROOT, "..", "src", "components", "ChatScreen.tsx"), "utf8");
  // 押し直しは実行中の確認へ合流する（joinInFlight自体の挙動はwaitUntilIdle.testで固定）
  assert.ok(chat.includes("joinInFlight(vaultStatusCheckInFlightRef"), "確認中の押し直しは実行中の確認へ合流する");
  // 起動時・日次の背景確認の完了へ合流してから測る
  assert.ok(chat.includes("startupVaultWorkRef.current || startupBootstrapRef.current || vaultLightCheckInFlightRef.current || recoveryCheckPromiseRef.current"), "起動処理と背景確認の完了を待ってから測る");
  assert.ok(chat.includes("preserveManualResult"), "起動時・接続時の背景確認は手動確認の結果を消さない");
  // 押した直後から確認中を表示する（待機中も無反応に見せない）
  const once = chat.slice(chat.indexOf("async function checkVaultStatusOnce"));
  assert.ok(once.indexOf('setVaultStatusCheck({ kind: "checking" })') < once.indexOf("waitUntilIdle("), "待機に入る前に確認中を表示する");
  // 待ち切れない・切り替わった場合は理由を表示する（無言で「確認する」へ戻さない）
  assert.ok(chat.includes("ほかの確認が終わらなかったため、確認できませんでした"), "背景確認の待ち切れを明示する");
  assert.ok(chat.includes("ほかの処理が終わらなかったため、確認できませんでした"), "他操作の待ち切れを明示する");
  assert.ok(chat.includes("保存先が切り替わったため、確認できませんでした"), "切替による中止を明示する");
  // 背景確認が後から終わっても、手動確認の結果を上書きしない
  assert.ok(chat.includes("supersededByManualCheck"), "古い背景確認の表示反映を捨てる");
});

// ===========================================================================
// 根拠保存 第1段階（選択レコード、オーナー承認 2026-12-09）
// 守りたい不変条件：
// - 検証済み選択は全件が選択レコードに残る（複製 quote の12件枠を超えても情報は失われない）。
// - 複製 quote の保存上限（12件・先頭200字）と、会話・Capture・Retrieval・訂正検出の挙動は従来どおり。
// - UPDATE の和集合は「現在の保存済みレコード＋今回の検証済み選択」だけで作る。取り除かれた
//   レコードは、新たな検証済み選択が無い限り戻らない（復活経路を作らない）。
// ===========================================================================

const sha16 = async (text: string): Promise<string> => {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 16);
};

const SEL_USER = Array.from({ length: 13 }, (_, i) => `選択レコード確認用の発言${i}番目です。`);
const SEL_TURNS = SEL_USER.flatMap((u) => [user(u), ai("了解しました。")]);
const SEL_MEMORY: Json = {
  ...BASE, topicDecision: "newTopic",
  summary: "選択レコード確認用の記録", content: "選択レコード確認用の記録の本文。",
  keywords: ["選択レコード"],
  evidenceUserMessageIndexes: SEL_USER.map((_, i) => i), // 13件すべて
};

test("選択レコード: 13件の検証済み選択は、quote文字列も選択レコードも全件残る（保存上限撤廃）", async () => {
  const { out } = await runCapture(SEL_TURNS, [SEL_MEMORY]);
  assert.equal(out.memoryObjects.length, 1);
  const m = out.memoryObjects[0];
  // 根拠保存 再設計（2026-12-11）：保存件数上限は撤廃され、13件目も文字列として保持される。
  assert.equal((m.evidenceQuotes as string[]).length, 13);
  const selection = m.evidenceSelection as { index: number; sourceChars: number; fingerprint: string; timestamp?: string }[];
  assert.equal(selection.length, 13, "選択情報は枠を超えても全件保全される");
  for (let i = 0; i < 13; i++) {
    assert.equal(selection[i].index, i);
    assert.equal(selection[i].sourceChars, Array.from(SEL_USER[i]).length);
    assert.equal(selection[i].fingerprint, await sha16(SEL_USER[i]));
    assert.equal(selection[i].timestamp, T0);
  }
  // 位置情報は保存 quote と位置で対応する（第1段階では先頭窓：start=0、end=保存文字列の長さ）。
  const positions = m.evidencePositions as { index: number; start: number; end: number; fingerprint: string }[];
  const quotes = m.evidenceQuotes as string[];
  assert.equal(positions.length, quotes.length);
  for (let i = 0; i < quotes.length; i++) {
    assert.equal(positions[i].index, i);
    assert.equal(positions[i].start, 0);
    assert.equal(positions[i].end, quotes[i].length);
    assert.equal(positions[i].fingerprint, await sha16(quotes[i]));
  }
  // Markdown を往復しても選択レコード・位置情報は保たれ、再シリアライズで安定する。
  const md = markdownMod.memoryObjectToMarkdown(m);
  const back = markdownMod.parseMemoryObjectMarkdown(md) as unknown as StoredMemory;
  assert.deepEqual(back?.evidenceSelection, selection);
  assert.deepEqual(back?.evidencePositions, positions);
  // 往復の安定性は2回目の書き出し以降で見る（parse時の sourceType 推論など既存の補完が初回往復で入るため）。
  const md2 = markdownMod.memoryObjectToMarkdown(back);
  const back2 = markdownMod.parseMemoryObjectMarkdown(md2) as unknown as StoredMemory;
  assert.equal(markdownMod.memoryObjectToMarkdown(back2), md2, "往復保存が安定する（書く→読む→書くで同一・2回目以降）");
});

test("選択レコード: UPDATEは選択レコードの和集合になり、quoteの統合も従来どおり行われる", async () => {
  const first = await runCapture(SEL_TURNS, [{ ...SEL_MEMORY, evidenceUserMessageIndexes: [0] }]);
  const own = first.out.memoryObjects[0];
  assert.equal((own.evidenceSelection as unknown[]).length, 1);
  const upd = await runCapture(
    SEL_TURNS,
    [{ ...SEL_MEMORY, existingMemoryId: own.id, topicDecision: "uncertain", summary: "更新後の記録", evidenceUserMessageIndexes: [1] }],
    { existing: [own], allMemories: [own] },
  );
  assert.equal(upd.out.memoryObjects.length, 1);
  const merged = upd.out.memoryObjects[0];
  assert.equal(merged.id, own.id);
  const indexes = (merged.evidenceSelection as { index: number }[]).map((r) => r.index);
  assert.deepEqual(indexes, [0, 1], "既存の選択と新しい選択の和集合");
  assert.deepEqual(merged.evidenceQuotes, [SEL_USER[0], SEL_USER[1]]);
  const positions = merged.evidencePositions as { index: number }[];
  assert.deepEqual(positions.map((p) => p.index), [0, 1], "位置情報も統合後のquoteに対応する");
});

test("選択レコード: 取り除かれたレコードは、後のUPDATEの和集合では戻らない（復活経路を作らない）", async () => {
  const first = await runCapture(SEL_TURNS, [{ ...SEL_MEMORY, evidenceUserMessageIndexes: [0, 1] }]);
  const own = clone(first.out.memoryObjects[0]);
  assert.deepEqual((own.evidenceSelection as { index: number }[]).map((r) => r.index), [0, 1]);
  // 訂正・編集・削除によって index=1 のレコードが取り除かれた状態を再現する。
  own.evidenceSelection = (own.evidenceSelection as { index: number }[]).filter((r) => r.index !== 1);
  own.evidenceQuotes = [SEL_USER[0]];
  own.evidencePositions = (own.evidencePositions as { index: number }[]).filter((p) => p.index !== 1);
  const upd = await runCapture(
    SEL_TURNS,
    [{ ...SEL_MEMORY, existingMemoryId: own.id, topicDecision: "uncertain", summary: "再更新後の記録", evidenceUserMessageIndexes: [0] }],
    { existing: [own], allMemories: [own] },
  );
  const merged = upd.out.memoryObjects[0];
  assert.deepEqual((merged.evidenceSelection as { index: number }[]).map((r) => r.index), [0], "取り除かれた選択は、今回の選択に含まれない限り戻らない");
  assert.deepEqual(merged.evidenceQuotes, [SEL_USER[0]]);
});

// ---- 根拠保存 第2段階ステップA/C：意味の核の引用・数え方の統一（2026-12-10 承認） ----
// F11（Capture Luna 実測）と同じ形状：意味の核（否定・理由）が200字より後ろにある発言。
const AC_U1 = "今日は午前中に歯医者に行って、午後は買い物をして、それから銀行で住所変更の手続きをしてきた。歯医者では奥歯の詰め物が取れかけていると言われて、来週もう一度行くことになった。買い物では頼まれていた洗剤と、切らしていた醤油と味噌を買った。銀行では手続きに思ったより時間がかかって、窓口で40分くらい待たされた。帰りに駅前の本屋に寄って、予約していた本を受け取ってきた。そんな一日だったんだけど、一つだけ言っておきたいことがある。誤解しないでほしいんだけど、部長が嫌いなわけじゃないんだ。評価の付け方に納得がいかないだけで、部長本人への不満じゃない。";
const AC_U2 = "週末の同窓会の幹事を頼まれたんだけど、結局断ってしまった。幹事を頼んできたのは高校時代の友人で、卒業以来ずっと年賀状のやり取りだけは続いていた人だ。同窓会自体は3年に一度くらいのペースで開かれていて、前回は仕事で行けなかった。会場は昔よく通った駅前の店になるらしいと聞いているし、懐かしい顔ぶれにも会いたい気持ちはある。当日の進行や会費の集め方など、幹事の仕事は思ったより多いとも聞いた。みんなには申し訳なかったけど、断った理由はお金がもったいないからじゃないんだ。来月から母の介護が始まるから、週末は実家に通うことになっていて、幹事の仕事まで引き受ける余裕がないんだ。";
const AC_TURNS = [
  { role: "user", content: AC_U1 },
  { role: "assistant", content: "そうだったんですね。" },
];
const AC_EXCERPT1 = "誤解しないでほしいんだけど、部長が嫌いなわけじゃないんだ。評価の付け方に納得がいかないだけで、部長本人への不満じゃない。";
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

test("根拠A: 文範囲ヒントがあると、意味の核を含む区間が保存 quote になり、位置情報が実区間を指す", async () => {
  const rec = await runCapture(AC_TURNS, [{
    ...BASE, topicDecision: "newTopic", summary: "部長本人への不満ではなく、評価の付け方に納得していない",
    content: "部長が嫌いなわけではなく、評価の付け方に納得がいかない。部長本人への不満ではない。",
    keywords: ["部長", "評価"], evidenceUserMessageIndexes: [0],
    evidenceSentenceRanges: [{ index: 0, from: 6, to: 7 }],
  }]);
  const m = rec.out.memoryObjects[0];
  assert.deepEqual(m.evidenceQuotes, [AC_EXCERPT1], "ヒントの区間がそのまま保存される");
  const pos = m.evidencePositions as { index: number; start: number; end: number; fingerprint: string }[];
  assert.equal(pos.length, 1);
  assert.ok(pos[0].start > 200, "先頭窓では届かない位置から始まる");
  assert.equal(AC_U1.slice(pos[0].start, pos[0].end), AC_EXCERPT1, "位置情報が原文の実区間を指す");
  assert.equal(pos[0].fingerprint, await sha16(AC_EXCERPT1), "フィンガープリントは quote 自身のもの");
  const selection = m.evidenceSelection as { index: number; sourceChars: number }[];
  assert.equal(selection.length, 1, "選択レコードは第1段階のまま付く");
  assert.equal(selection[0].sourceChars, Array.from(AC_U1).length, "sourceChars は発言全体のコードポイント数");
});

test("根拠A: ヒントが無くても、意味の核を含む窓が選ばれ、先頭窓の喪失が起きない", async () => {
  const rec = await runCapture(AC_TURNS, [{
    ...BASE, topicDecision: "newTopic", summary: "部長本人への不満ではなく、評価の付け方に納得していない",
    content: "部長が嫌いなわけではなく、評価の付け方に納得がいかない。部長本人への不満ではない。",
    keywords: ["部長", "評価"], evidenceUserMessageIndexes: [0],
  }]);
  const m = rec.out.memoryObjects[0];
  const quote = (m.evidenceQuotes as string[])[0];
  assert.ok(quote.includes("部長が嫌いなわけじゃないんだ"), "否定文が保存される");
  assert.ok(quote.includes("部長本人への不満じゃない"), "否定の対象を含む文が保存される");
  assert.ok(AC_U1.includes(quote), "保存 quote は原文の連続部分文字列");
  assert.ok(!quote.startsWith("今日は午前中"), "先頭窓ではない");
});

test("根拠A: 壊れたヒントは候補を落とさず、ヒント無しと同じ結果になる", async () => {
  const mem = {
    ...BASE, topicDecision: "newTopic", summary: "部長本人への不満ではなく、評価の付け方に納得していない",
    content: "部長が嫌いなわけではなく、評価の付け方に納得がいかない。部長本人への不満ではない。",
    keywords: ["部長", "評価"], evidenceUserMessageIndexes: [0],
  };
  const broken = await runCapture(AC_TURNS, [{ ...mem, evidenceSentenceRanges: [{ index: 0, from: 99, to: 100 }] }]);
  const noHint = await runCapture(AC_TURNS, [mem]);
  assert.equal(broken.out.memoryObjects.length, 1, "候補は落とされない");
  assert.deepEqual(broken.out.memoryObjects[0].evidenceQuotes, noHint.out.memoryObjects[0].evidenceQuotes, "ヒント無しと同一の quote");
});

test("根拠C: サロゲートペア境界でも保存 quote は200コードポイントで割れない", async () => {
  const utterance = "あ".repeat(199) + "𐮷" + "い".repeat(30) + "。";
  const rec = await runCapture([
    { role: "user", content: utterance },
    { role: "assistant", content: "はい。" },
  ], [{
    ...BASE, topicDecision: "newTopic", summary: "文字の確認をした", content: "文字の確認をした。",
    keywords: ["確認"], evidenceUserMessageIndexes: [0],
  }]);
  const quote = (rec.out.memoryObjects[0].evidenceQuotes as string[])[0];
  assert.equal(Array.from(quote).length, 200, "200コードポイント");
  assert.ok(!LONE_SURROGATE_RE.test(quote), "サロゲートペアを割らない");
  assert.ok(quote.endsWith("𐮷"), "ペアは丸ごと入る（旧来のUTF-16 sliceでは割れていた）");
});

test("根拠A: UPDATE でエクサープト quote が統合されても、位置情報と quote の対応が保たれる", async () => {
  const turns = [
    { role: "user", content: AC_U1 },
    { role: "assistant", content: "そうだったんですね。" },
    { role: "user", content: AC_U2 },
    { role: "assistant", content: "なるほど。" },
  ];
  const first = await runCapture(turns, [{
    ...BASE, topicDecision: "newTopic", summary: "部長本人への不満ではない",
    content: "部長が嫌いなわけではなく、評価の付け方に納得がいかない。",
    keywords: ["部長", "評価"], evidenceUserMessageIndexes: [0],
    evidenceSentenceRanges: [{ index: 0, from: 6, to: 7 }],
  }]);
  const own = first.out.memoryObjects[0];
  const upd = await runCapture(turns, [{
    ...BASE, topicDecision: "newTopic", existingMemoryId: own.id, summary: "幹事を断った理由は介護",
    content: "同窓会の幹事を断った。理由はお金がもったいないからではなく、来月から母の介護が始まるため。",
    keywords: ["同窓会", "介護"], evidenceUserMessageIndexes: [1],
    evidenceSentenceRanges: [{ index: 1, from: 5, to: 6 }],
  }], { existing: [own], allMemories: [own] });
  const merged = upd.out.memoryObjects[0];
  const quotes = merged.evidenceQuotes as string[];
  assert.equal(quotes.length, 2, "既存 quote が先、新規 quote が後");
  assert.equal(quotes[0], AC_EXCERPT1);
  assert.ok(quotes[1].includes("来月から母の介護が始まるから"), "理由の対象を含む新規エクサープト");
  const positions = merged.evidencePositions as { index: number; start: number; end: number; fingerprint: string }[];
  assert.equal(positions.length, 2, "統合後も全 quote に対応する位置情報が残る");
  for (let i = 0; i < positions.length; i++) {
    const p = positions[i];
    assert.equal(p.fingerprint, await sha16(quotes[i]), `位置情報${i}のフィンガープリントが quote と一致`);
    assert.equal(p.end - p.start, quotes[i].length, `位置情報${i}の長さが quote と一致`);
  }
  assert.ok(positions[0].start > 200, "既存エクサープトの実区間が UPDATE 後も保たれる");
  assert.equal(positions[1].index, 1);
});

test("根拠A: 200字より後ろの訂正文がエクサープト経由で保存され、訂正検知が届く", async () => {
  const reasonTarget = {
    ...pastMemory({
      id: "01TARGETREASON0000000000C", conversationId: "CONV-AC-A",
      content: "転職はやめた。給料が下がるから", summary: "転職はやめることにした。理由は給料が下がるからだと話した。",
      keywords: ["転職", "給料"],
    }),
    evidenceQuotes: ["転職はやめた。理由は給料が下がるからだ"], statedAt: "2026-09-21T16:42:43.000Z",
  };
  const filler = [
    "今日の午前中は会議が二つ続いて、資料の修正に追われていた。",
    "昼休みは同僚と近くの店で定食を食べて、午後の打ち合わせの段取りを話した。",
    "午後は新しい企画書のたたき台を作って、上司に一度見てもらった。",
    "そのあと取引先からの問い合わせに対応して、見積書を送り直した。",
    "夕方になってから、来週の出張の手配と宿の確認をした。",
    "帰り道では週末の買い物リストを考えながら電車に乗っていた。",
    "夕食のあとは洗濯物を畳んで、明日の準備を済ませた。",
    "家に着いてから、転職のことを少し考えていた。",
  ];
  const correctionSentence = "給料って言ったけど、本当は今のチームを離れたくなかったからなんだ。";
  const utterance = [...filler, correctionSentence].join("");
  const rec = await runCapture([
    { role: "user", content: utterance },
    { role: "assistant", content: "そうだったんですね。" },
  ], [{
    ...BASE, topicDecision: "newTopic", summary: "転職をやめた理由を言い直した",
    content: "転職をやめた理由は、給料ではなく今のチームを離れたくなかったからだ。",
    keywords: ["転職", "チーム"], evidenceUserMessageIndexes: [0],
    evidenceSentenceRanges: [{ index: 0, from: 8, to: 8 }],
  }], { allMemories: [reasonTarget] });
  const created = rec.out.memoryObjects[0];
  assert.deepEqual(created.evidenceQuotes, [correctionSentence], "訂正文だけがエクサープトとして保存される");
  const positions = created.evidencePositions as { start: number }[];
  assert.ok(positions[0].start > 200, "訂正文は先頭窓の外にある");
  const corrections = created.corrections as { targetMemoryId: string }[] | undefined;
  assert.equal(corrections?.length, 1, "訂正リンクが付く（先頭200字しか無かった従来は届かなかった）");
  assert.equal(corrections?.[0].targetMemoryId, reasonTarget.id);
});

// ===========================================================================
// 入り口再編・単位3：メモCapture（由来一般化・provenance・形成範囲）
// ===========================================================================

async function runNoteCapture(source: Json, llmMemories: Json[] | null, opts: RunOptions & { allSources?: Json[]; script?: Step[] } = {}) {
  rec.allMemories = opts.allMemories ?? [];
  rec.allSources = opts.allSources ?? [];
  rec.fixed = llmMemories ?? [];
  rec.script = opts.script ? [...opts.script] : null;
  rec.requests = [];
  const prevFetch = global.fetch;
  global.fetch = (async (url: string, init: RequestInit) => captureRoute.POST(new Request("http://x" + url, init))) as typeof fetch;
  try {
    const out = await captureClient.captureNote(source);
    return { out, calls: rec.requests.length, firstReq: rec.requests[0] };
  } finally {
    global.fetch = prevFetch;
    rec.script = null;
    rec.allSources = [];
  }
}

const NOTE_T = "2026-12-10T09:00:00.000Z";
function noteSource(id: string, content: string): Json {
  return {
    id, sourceType: "note", title: "メモ", content,
    sourceDetail: { format: "note/1", currentMemoryIds: "[]" },
    createdAt: NOTE_T, updatedAt: "2026-12-15T09:00:00.000Z",
  };
}

test("単位3: メモCaptureは sourceId＋明示識別を持ち、会話血統を持たず、記録日時はメモ作成日時になる", async () => {
  const body = "今日、転職を本気で考えた。給料よりも時間の使い方を変えたい。";
  const { out, firstReq } = await runNoteCapture(noteSource("NOTE-1", body), [
    { ...BASE, content: "転職を本気で考え、給料より時間の使い方を変えたいと書いた", summary: "転職と時間の使い方", keywords: ["転職", "時間"], evidenceUserMessageIndexes: [0] },
  ]);
  assert.equal(out.outcome.kind, "saved");
  assert.equal(out.memoryObjects.length, 1);
  const m = out.memoryObjects[0] as Json;
  assert.equal(m.sourceId, "NOTE-1");
  assert.equal(m.conversationId, undefined, "会話由来の血統を持たない");
  assert.equal(m.date, NOTE_T, "記録日時はメモ作成日時（編集日時ではない）");
  const metadata = m.metadata as Json;
  assert.equal(metadata.sourceType, "note", "メモ由来の明示識別");
  assert.equal((metadata.sourceDetail as Json).sourceId, "NOTE-1", "sourceId複写");
  assert.ok(firstReq.userContent.includes("「書き留める」に書いたメモの本文"), "サーバへメモ由来として渡る");
  assert.ok(firstReq.userContent.includes(body));
});

test("単位3: メモ由来でも前提は形成する。人物・話題は形成せず、意思形成もしない", async () => {
  const body = "妻と話した。もうこの話は覚えないでほしいと引用した。田中さんと来週会う。";
  const full = JSON.stringify({
    memories: [{ ...BASE, content: "妻と話し、田中さんと来週会う予定を書いた", summary: "妻との話と田中さんとの予定", keywords: ["妻", "田中さん"], evidenceUserMessageIndexes: [0],
      profileClaims: [{ category: "household", relation: "partner", key: "妻", statement: "妻がいる", tense: "current", change: "none", stated: "explicit", quote: "妻と話した" }],
      personMentions: [{ displayName: "田中さん", quote: "田中さんと来週会う" }],
      topicEvents: [{ quote: "田中さんと来週会う" }],
    }],
  });
  const { out, firstReq } = await runNoteCapture(noteSource("NOTE-2", body), null, { script: [{ text: full }] });
  assert.equal(out.memoryObjects.length, 1);
  const m = out.memoryObjects[0] as Json;
  const claims = m.profileClaims as Json[] | undefined;
  assert.equal(claims?.length, 1, "書き留める由来でも前提claimを形成する");
  assert.equal(claims?.[0].slot, "household:partner:配偶者");
  assert.deepEqual(m.personIds, [], "人物言及を形成しない");
  assert.equal((out as Json).profileWillRefusals, undefined, "メモ本文から意思を形成しない");
  assert.ok(firstReq.systemInstruction.includes("積極的に候補に入れる"), "前提形成の指示が出る");
});

test("前提の形: 書き留めるに長男・次男を書くと別々の前提が形成される", async () => {
  const body = "長男が熱を出した。次男はまだ0歳で、夜中に何度も起きる。";
  const { out } = await runNoteCapture(noteSource("NOTE-2B", body), [
    { ...BASE, content: "長男が熱を出し、次男は0歳で夜中に起きると書いた", summary: "長男の熱と次男", keywords: ["長男", "次男"], evidenceUserMessageIndexes: [0],
      profileClaims: [
        { category: "household", relation: "child", key: "長男", statement: "長男がいる", tense: "current", change: "none", stated: "explicit", quote: "長男が熱を出した" },
        { category: "household", relation: "child", key: "次男", statement: "次男がいる", tense: "current", change: "none", stated: "explicit", quote: "次男はまだ0歳で" },
      ] },
  ]);
  const m = out.memoryObjects[0] as Json;
  const claims = (m.profileClaims as Json[] | undefined) ?? [];
  assert.deepEqual(claims.map((c) => c.slot).sort(), ["household:child:次男", "household:child:長男"]);
});

test("単位3: 旧世代MemoryをexistingMemoryIdで指しても上書きせず、新世代として形成する", async () => {
  const old = {
    ...pastMemory({ id: "OLD-GEN", content: "転職したいと書いた", summary: "転職したい", keywords: ["転職"] }),
    conversationId: undefined, sourceId: "NOTE-3",
    metadata: { id: "meta", schemaVersion: "0.1", source: "ai-capture", sourceType: "note", sourceDetail: { sourceId: "NOTE-3" }, createdAt: NOTE_T, updatedAt: NOTE_T },
  } as Json;
  const body = "転職するつもりはないと書き直した。";
  const { out } = await runNoteCapture(noteSource("NOTE-3", body), [
    { ...BASE, existingMemoryId: "OLD-GEN", content: "転職するつもりはないと書き直した", summary: "転職しない", keywords: ["転職"], evidenceUserMessageIndexes: [0] },
  ], { allMemories: [old] });
  assert.equal(out.memoryObjects.length, 1);
  assert.notEqual(out.memoryObjects[0].id, "OLD-GEN", "旧世代を上書きしない（世代交代）");
  assert.equal((out.memoryObjects[0] as Json).sourceId, "NOTE-3");
});

test("単位3: 利用停止中のメモ由来Memoryは関連候補に入らず、現行のものだけが材料になる", async () => {
  const usableNote = {
    ...noteSource("NOTE-OK", "登山の計画を立てた"),
    sourceDetail: { format: "note/1", capturedHash: noteSourceMod.noteContentHash("登山の計画を立てた"), currentMemoryIds: '["MEM-OK"]' },
  } as Json;
  const suspendedNote = {
    ...noteSource("NOTE-NG", "編集前の本文"),
    sourceDetail: { format: "note/1", capturedHash: noteSourceMod.noteContentHash("編集前の本文"), currentMemoryIds: '["MEM-NG"]' },
    content: "編集後の本文（未捕捉）",
  } as Json;
  const mk = (id: string, sourceId: string, summary: string) => ({
    ...pastMemory({ id, content: summary, summary, keywords: ["登山", "計画"] }),
    conversationId: undefined, sourceId,
    metadata: { id: "meta", schemaVersion: "0.1", source: "ai-capture", sourceType: "note", sourceDetail: { sourceId }, createdAt: NOTE_T, updatedAt: NOTE_T },
  }) as Json;
  const body = "登山の計画をさらに詰めた。装備を買い足す。";
  const { firstReq } = await runNoteCapture(noteSource("NOTE-4", body), [
    { ...BASE, content: "登山の計画を詰め、装備を買い足すと書いた", summary: "登山計画と装備", keywords: ["登山"], evidenceUserMessageIndexes: [0] },
  ], {
    allMemories: [mk("MEM-OK", "NOTE-OK", "登山の計画を立てた現行メモ"), mk("MEM-NG", "NOTE-NG", "登山の計画の旧世代メモ")],
    allSources: [usableNote, suspendedNote],
  });
  assert.ok(firstReq.userContent.includes("現行メモ"), "現行世代は関連材料になる");
  assert.ok(!firstReq.userContent.includes("旧世代メモ"), "利用停止中は材料に漏れない");
});
