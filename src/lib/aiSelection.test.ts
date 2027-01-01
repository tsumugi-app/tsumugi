// The AI the user chose is the only place anything is sent, with that AI's key only. The real routes and the real resolver run, with a Beta
// provided key set for each AI on the server. Only the two SDKs are fake: each records which AI and which key a request reached.
import test from "node:test";
import assert from "node:assert/strict";
import Module from "node:module";
import path from "node:path";
import { chatProviderToPersistBeforeApiKeyDeletion, chatProviderToPersistOnApiKeySave, resolveChatProvider } from "./chatProviderDefault";

const SERVER_GEMINI = "fictional-server-gemini-key";
process.env.GOOGLE_API_KEY = SERVER_GEMINI;
process.env.OPENAI_API_KEY = "fictional-server-openai-key"; // must never be used: only Gemini has a provided key
const USER_GEMINI = "fictional-user-gemini-key";
const USER_OPENAI = "fictional-user-openai-key";
const SERVER_OPENAI = process.env.OPENAI_API_KEY as string;
process.env.OPENAI_MODEL = "fictional-operator-model";
process.env.OPENAI_BACKGROUND_MODEL = "fictional-background-model";
delete process.env.GEMINI_MODEL;
delete process.env.GEMINI_BACKGROUND_MODEL;

const ROOT = path.join(__dirname, "..");
const reached: string[] = [];
const reachedModels: string[] = [];
const ANSWER = JSON.stringify({ memories: [], links: [], title: "架空", reflection: "架空の振り返り", diary: "架空の日記です。", userMentioned: false, assistantMentioned: false, desire: "unknown", action: "unknown", evaluation: "unknown", items: [], reactions: [] });

class GoogleGenAI {
  constructor({ apiKey }: { apiKey: string }) { reached.push(`gemini:${apiKey}`); }
  models = {
    generateContent: async (params: { model: string }) => { reachedModels.push(params.model); return { text: ANSWER }; },
    generateContentStream: async (params: { model: string }) => { reachedModels.push(params.model); return (async function* () { yield { text: "架空の返答です。", candidates: [{ finishReason: "STOP" }] }; })(); },
  };
}
class FakeOpenAI {
  constructor({ apiKey }: { apiKey: string }) { reached.push(`openai:${apiKey}`); }
  chat = {
    completions: {
      create: async (params: { stream?: boolean; model: string }) => { reachedModels.push(params.model); return params.stream
        ? (async function* () { yield { choices: [{ delta: { content: "架空の返答です。" }, finish_reason: "stop" }] }; })()
        : { choices: [{ message: { content: ANSWER } }] }; },
    },
  };
  responses = { create: async (params: { model: string }) => { reachedModels.push(params.model); return (async function* () { yield { type: "response.output_text.delta", delta: "架空の返答です。" }; })(); } };
}
class ErrorStub extends Error {}
const mod = Module as unknown as {
  _load: (request: string, parent?: unknown, isMain?: boolean) => unknown;
  _resolveFilename: (request: string, ...rest: unknown[]) => string;
};
const origLoad = mod._load;
mod._load = function (request, parent, isMain) {
  if (request === "@google/genai") return { GoogleGenAI, Type: new Proxy({}, { get: (_t, k) => String(k) }) };
  if (request === "openai") {
    return { __esModule: true, default: FakeOpenAI, AuthenticationError: ErrorStub, BadRequestError: ErrorStub, InternalServerError: ErrorStub, NotFoundError: ErrorStub, PermissionDeniedError: ErrorStub, RateLimitError: ErrorStub, UnprocessableEntityError: ErrorStub };
  }
  return origLoad.call(this, request, parent, isMain);
};
const origResolve = mod._resolveFilename;
mod._resolveFilename = function (request, ...rest) {
  return origResolve.call(this, request.startsWith("@/") ? path.join(ROOT, request.slice(2)) : request, ...rest);
};
const keys = require(path.join(ROOT, "lib/apiKeyHeader.js")) as typeof import("./apiKeyHeader");
const route = (name: string) => require(path.join(ROOT, `app/api/${name}/route.js`)) as { POST: (r: Request) => Promise<Response> };

const MEMORY = { summary: "架空の要約", content: "架空の記憶", keywords: ["架空"], date: "2026-01-01" };
const TURNS = [{ role: "user", content: "架空の話題です", timestamp: "2026-01-01T00:00:00Z" }, { role: "ai", content: "架空の返答です。", timestamp: "2026-01-01T00:00:01Z" }];
/** every route that sends to an AI, with a body that gets as far as the AI call */
const ROUTES: Record<string, unknown> = {
  chat: { persona: "analyst", turns: [{ role: "user", content: "架空の相談です", timestamp: "2026-01-01T00:00:00Z" }] },
  capture: { persona: "companion", turns: TURNS, existingMemories: [], relatedMemories: [] },
  connect: { newMemory: MEMORY, candidates: [{ id: "a", date: "2026-01-01", summary: "架空", keywords: ["架空"] }] },
  prompt: MEMORY,
  reflect: { persona: "companion", ...MEMORY },
  "fact-extract": { subject: "架空", turns: TURNS },
  "semantic-interpret": { fact: { id: "f", subject: "架空", evidence: [{ quote: "架空の話題です" }] } },
  diary: { date: "2026-01-01", turns: TURNS },
  "api-key/test": {},
};
/** reached only with a non-empty Memory Synthesis plan; its refusals are checked, and it shares the resolver with the others */
const ALL = [...Object.keys(ROUTES), "synthesize"];

async function call(name: string, headers: Record<string, string>) {
  reached.length = 0;
  reachedModels.length = 0;
  const res = await route(name).POST(new Request(`http://localhost/api/${name}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(ROUTES[name] ?? {}) }));
  if (res.body) await res.text();
  return { status: res.status, reached: [...new Set(reached)] };
}
const G = keys.GEMINI_API_KEY_HEADER, O = keys.OPENAI_API_KEY_HEADER, P = keys.AI_PROVIDER_HEADER, ONLY = keys.USER_KEY_ONLY_HEADER, M = keys.AI_MODEL_HEADER;

for (const name of ALL) {
  test(`${name}: a request that names no AI is refused and reaches no AI, though it carries a Gemini key and the server has one`, async () => {
    assert.deepEqual(await call(name, { [G]: USER_GEMINI }), { status: 400, reached: [] });
    assert.deepEqual(await call(name, {}), { status: 400, reached: [] });
  });
  test(`${name}: an AI Tsumugi cannot call is refused, never replaced by another`, async () => {
    assert.deepEqual(await call(name, { [P]: "claude", [G]: USER_GEMINI }), { status: 400, reached: [] });
  });
  test(`${name}: OpenAI chosen but only a Gemini key: nothing goes to Gemini — the provided OpenAI key serves it (api-key/test never falls back)`, async () => {
    if (name === "api-key/test") { // the key check answers 400 when no key was typed, and never uses a provided key
      assert.deepEqual(await call(name, { [P]: "openai", [G]: USER_GEMINI }), { status: 400, reached: [] });
      assert.deepEqual(await call(name, { [P]: "openai" }), { status: 400, reached: [] });
    } else if (name === "synthesize") { // an empty plan needs no call, but the AI check passes on the provided key
      assert.deepEqual(await call(name, { [P]: "openai", [G]: USER_GEMINI }), { status: 200, reached: [] });
      assert.deepEqual(await call(name, { [P]: "openai" }), { status: 200, reached: [] });
    } else {
      assert.deepEqual((await call(name, { [P]: "openai", [G]: USER_GEMINI })).reached, [`openai:${SERVER_OPENAI}`]);
      assert.deepEqual((await call(name, { [P]: "openai" })).reached, [`openai:${SERVER_OPENAI}`]);
    }
  });
}
for (const name of Object.keys(ROUTES)) {
  test(`${name}: OpenAI chosen with its key: only OpenAI, with the user's key, is reached`, async () => {
    const r = await call(name, { [P]: "openai", [O]: USER_OPENAI });
    assert.notEqual(r.status, 400); assert.notEqual(r.status, 401);
    assert.deepEqual(r.reached, [`openai:${USER_OPENAI}`]);
  });
  test(`${name}: both keys on the device: the chosen AI's key only goes to the chosen AI`, async () => {
    assert.deepEqual((await call(name, { [P]: "openai", [O]: USER_OPENAI, [G]: USER_GEMINI })).reached, [`openai:${USER_OPENAI}`]);
    assert.deepEqual((await call(name, { [P]: "gemini", [O]: USER_OPENAI, [G]: USER_GEMINI })).reached, [`gemini:${USER_GEMINI}`]);
  });
  test(`${name}: Gemini chosen with the user's key: only that key`, async () => {
    assert.deepEqual((await call(name, { [P]: "gemini", [G]: USER_GEMINI })).reached, [`gemini:${USER_GEMINI}`]);
  });
  if (name !== "api-key/test") {
    test(`${name}: Gemini chosen with no key: the Beta key serves it; marked automatic, it does not`, async () => {
      assert.deepEqual((await call(name, { [P]: "gemini" })).reached, [`gemini:${SERVER_GEMINI}`]);
      assert.deepEqual(await call(name, { [P]: "gemini", [ONLY]: "1" }), { status: 401, reached: [] });
    });
    test(`${name}: OpenAI chosen with no key: the provided key serves it; marked automatic, it does not`, async () => {
      assert.deepEqual((await call(name, { [P]: "openai" })).reached, [`openai:${SERVER_OPENAI}`]);
      assert.deepEqual(await call(name, { [P]: "openai", [ONLY]: "1" }), { status: 401, reached: [] });
    });
  }
}
test("api-key/test checks the key typed in only, never a provided key", async () => {
  assert.deepEqual(await call("api-key/test", { [P]: "gemini" }), { status: 400, reached: [] });
  assert.deepEqual(await call("api-key/test", { [P]: "openai" }), { status: 400, reached: [] });
});

// --- the model the user chose: it applies only when the request runs on the user's own key ---
const USER_MODEL = "fictional-user-model-x";
for (const name of Object.keys(ROUTES)) {
  test(`${name}: the chosen model reaches the AI on the user's own key`, async () => {
    await call(name, { [P]: "openai", [O]: USER_OPENAI, [M]: USER_MODEL });
    assert.ok(reachedModels.length > 0, "the AI was called");
    assert.ok(reachedModels.every((m) => m === USER_MODEL), `every call used the chosen model: ${reachedModels}`);
  });
  if (name !== "api-key/test") {
    test(`${name}: on the Beta key the chosen model is ignored; the operator default serves`, async () => {
      const r = await call(name, { [P]: "gemini", [M]: USER_MODEL });
      assert.deepEqual(r.reached, [`gemini:${SERVER_GEMINI}`]);
      assert.ok(reachedModels.length > 0, "the AI was called");
      assert.ok(reachedModels.every((m) => m === "gemini-3.1-flash-lite"), `the default served: ${reachedModels}`);
    });
    test(`${name}: on the provided OpenAI key the chosen model is ignored; the operator model serves (background routes: the background model)`, async () => {
      const r = await call(name, { [P]: "openai", [M]: USER_MODEL });
      assert.deepEqual(r.reached, [`openai:${SERVER_OPENAI}`]);
      assert.ok(reachedModels.length > 0, "the AI was called");
      const expected = ["chat", "diary"].includes(name) ? "fictional-operator-model" : "fictional-background-model";
      assert.ok(reachedModels.every((m) => m === expected), `the operator model served: ${reachedModels}`);
    });
  }
}
test("resolveModel: the user's choice wins; then the operator env model", () => {
  const resolve = require(path.join(ROOT, "lib/ai/resolve.js")) as typeof import("./ai/resolve");
  assert.equal(resolve.resolveModel("openai", "chosen-model"), "chosen-model");
  assert.equal(resolve.resolveModel("openai"), "fictional-operator-model", "OPENAI_MODEL env serves when no choice");
  assert.equal(resolve.resolveModel("gemini"), "gemini-3.1-flash-lite");
  assert.equal(resolve.resolveModel("gemini", "chosen-gemini"), "chosen-gemini");
});
test("resolveUserModel: only a request carrying the chosen AI's own key yields the chosen model", () => {
  const resolve = require(path.join(ROOT, "lib/ai/resolve.js")) as typeof import("./ai/resolve");
  const req = (headers: Record<string, string>) => new Request("http://localhost", { headers });
  assert.equal(resolve.resolveUserModel(req({ [O]: USER_OPENAI, [M]: "  gpt-6-luna  " }), "openai"), "gpt-6-luna");
  assert.equal(resolve.resolveUserModel(req({ [M]: "gpt-6-luna" }), "openai"), undefined, "no key: the operator's resolution serves");
  assert.equal(resolve.resolveUserModel(req({ [G]: USER_GEMINI, [M]: "gpt-6-luna" }), "openai"), undefined, "another AI's key does not count");
  assert.equal(resolve.resolveUserModel(req({ [O]: USER_OPENAI }), "openai"), undefined, "no model chosen");
  assert.equal(resolve.resolveUserModel(req({ [O]: USER_OPENAI, [M]: "x".repeat(201) }), "openai"), undefined, "an implausible length is no choice");
});
test("resolveBackgroundModelOverride: provided key uses the background env model; own key respects the user's choice; unset env falls back", () => {
  const resolve = require(path.join(ROOT, "lib/ai/resolve.js")) as typeof import("./ai/resolve");
  const req = (headers: Record<string, string>) => new Request("http://localhost", { headers });
  assert.equal(resolve.resolveBackgroundModelOverride(req({ [M]: USER_MODEL }), "openai"), "fictional-background-model", "provided key: background env model, user choice ignored");
  assert.equal(resolve.resolveBackgroundModelOverride(req({ [O]: USER_OPENAI, [M]: USER_MODEL }), "openai"), USER_MODEL, "own key: the user's choice is respected");
  assert.equal(resolve.resolveBackgroundModelOverride(req({ [O]: USER_OPENAI }), "openai"), undefined, "own key, no choice:the previous resolution serves");
  assert.equal(resolve.resolveBackgroundModelOverride(req({}), "gemini"), undefined, "background env unset:the previous resolution serves");
  assert.equal(resolve.resolveModel("gemini", resolve.resolveBackgroundModelOverride(req({}), "gemini")), "gemini-3.1-flash-lite", "unset background env is identical to before");
});

// --- the model list for the setup panel: fetched with the user's own key only, filtered to chat models ---
test("ai-models: no AI named, or no own key: refused, and nothing is fetched", async () => {
  let fetches = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { fetches += 1; throw new Error("must not be called"); };
  try {
    assert.deepEqual(await call("ai-models", { [G]: USER_GEMINI }), { status: 400, reached: [] });
    assert.deepEqual(await call("ai-models", { [P]: "openai" }), { status: 400, reached: [] });
    assert.equal(fetches, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
test("ai-models: the list is fetched with the user's key and filtered to conversation models", async () => {
  const originalFetch = globalThis.fetch;
  const seen: { url: string; credential: string | undefined }[] = [];
  globalThis.fetch = (async (url: unknown, init?: { headers?: Record<string, string> }) => {
    const headers = init?.headers ?? {};
    seen.push({ url: String(url), credential: headers.Authorization ?? headers["x-goog-api-key"] });
    if (String(url).includes("api.openai.com")) {
      return { ok: true, json: async () => ({ data: [{ id: "gpt-6-luna" }, { id: "gpt-4.1-mini" }, { id: "o4-mini" }, { id: "text-embedding-3-small" }, { id: "whisper-1" }, { id: "gpt-4o-audio-preview" }] }) };
    }
    return { ok: true, json: async () => ({ models: [
      { name: "models/gemini-3.1-flash-lite", supportedGenerationMethods: ["generateContent", "countTokens"] },
      { name: "models/gemini-2.5-flash-image", supportedGenerationMethods: ["generateContent"] },
      { name: "models/gemini-embedding-001", supportedGenerationMethods: ["embedContent"] },
      { name: "models/gemma-3-27b-it", supportedGenerationMethods: ["generateContent"] },
    ] }) };
  }) as typeof fetch;
  try {
    const openaiRes = await route("ai-models").POST(new Request("http://localhost/api/ai-models", { method: "POST", headers: { [P]: "openai", [O]: USER_OPENAI } }));
    assert.deepEqual(await openaiRes.json(), { ok: true, models: ["o4-mini", "gpt-6-luna", "gpt-4.1-mini"] });
    const geminiRes = await route("ai-models").POST(new Request("http://localhost/api/ai-models", { method: "POST", headers: { [P]: "gemini", [G]: USER_GEMINI } }));
    assert.deepEqual(await geminiRes.json(), { ok: true, models: ["gemini-3.1-flash-lite"] });
    assert.deepEqual(seen, [
      { url: "https://api.openai.com/v1/models", credential: `Bearer ${USER_OPENAI}` },
      { url: "https://generativelanguage.googleapis.com/v1beta/models", credential: USER_GEMINI },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
test("ai-models: the Gemini list follows pagination across pages and collapses duplicates", async () => {
  const originalFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (url: unknown) => {
    urls.push(String(url));
    if (String(url).includes("pageToken=page-2")) {
      return { ok: true, json: async () => ({ models: [
        { name: "models/gemini-3.8-flash", supportedGenerationMethods: ["generateContent"] },
        { name: "models/gemini-3.1-flash-lite", supportedGenerationMethods: ["generateContent"] }, // duplicate of a page-1 entry
      ] }) };
    }
    return { ok: true, json: async () => ({ models: [
      { name: "models/gemini-3.1-flash-lite", supportedGenerationMethods: ["generateContent", "countTokens"] },
    ], nextPageToken: "page-2" }) };
  }) as typeof fetch;
  try {
    const res = await route("ai-models").POST(new Request("http://localhost/api/ai-models", { method: "POST", headers: { [P]: "gemini", [G]: USER_GEMINI } }));
    assert.deepEqual(await res.json(), { ok: true, models: ["gemini-3.8-flash", "gemini-3.1-flash-lite"] });
    assert.equal(urls.length, 2);
    assert.equal(urls[0], "https://generativelanguage.googleapis.com/v1beta/models");
    assert.ok(urls[1].includes("pageToken=page-2"), "the second page is requested with the token");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
test("ai-models: a failure on a later Gemini page fails the whole list (no partial list is served)", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown) => {
    if (String(url).includes("pageToken=")) return { ok: false, status: 500, json: async () => ({}) };
    return { ok: true, json: async () => ({ models: [
      { name: "models/gemini-3.1-flash-lite", supportedGenerationMethods: ["generateContent"] },
    ], nextPageToken: "page-2" }) };
  }) as unknown as typeof fetch;
  try {
    const res = await route("ai-models").POST(new Request("http://localhost/api/ai-models", { method: "POST", headers: { [P]: "gemini", [G]: USER_GEMINI } }));
    assert.equal(res.status, 502);
    assert.deepEqual(await res.json(), { ok: false, error: "モデル一覧を取得できませんでした。" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});
test("ai-models: a repeated Gemini page token fails the list instead of looping", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => ({ ok: true, json: async () => ({ models: [
    { name: "models/gemini-3.1-flash-lite", supportedGenerationMethods: ["generateContent"] },
  ], nextPageToken: "same-token" }) })) as unknown as typeof fetch;
  try {
    const res = await route("ai-models").POST(new Request("http://localhost/api/ai-models", { method: "POST", headers: { [P]: "gemini", [G]: USER_GEMINI } }));
    assert.equal(res.status, 502);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
test("ai-models: an upstream failure answers 502 and leaks nothing of the key or the upstream body", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => ({ ok: false, status: 401, json: async () => ({ detail: "upstream body" }) })) as unknown as typeof fetch;
  try {
    const res = await route("ai-models").POST(new Request("http://localhost/api/ai-models", { method: "POST", headers: { [P]: "openai", [O]: USER_OPENAI } }));
    assert.equal(res.status, 502);
    assert.deepEqual(await res.json(), { ok: false, error: "モデル一覧を取得できませんでした。" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});
test("synthesize: Gemini with no key and OpenAI with its key pass the AI check (an empty plan then needs no call)", async () => {
  assert.equal((await call("synthesize", { [P]: "gemini" })).status, 200);
  assert.equal((await call("synthesize", { [P]: "openai", [O]: USER_OPENAI })).status, 200);
  assert.equal((await call("synthesize", { [P]: "openai" })).status, 200, "OpenAI with no key passes on the provided key");
});

test("in the app, a request names the chosen AI and carries that AI's key only", () => {
  assert.deepEqual(keys.aiRequestHeaders("openai", USER_OPENAI), { [P]: "openai", [O]: USER_OPENAI });
  assert.deepEqual(keys.aiRequestHeaders("gemini", USER_GEMINI), { [P]: "gemini", [G]: USER_GEMINI });
  assert.deepEqual(keys.aiRequestHeaders("openai", undefined), { [P]: "openai" }, "no key: no key header is sent, and nothing is sent to another AI");
  assert.deepEqual(keys.aiRequestHeaders("gemini", undefined), { [P]: "gemini" });
});
test("in the app, an automatic request is built only with a usable key of the chosen AI, and always with the mark", () => {
  for (const provider of ["gemini", "openai"] as const) {
    for (const key of [undefined, "", "   ", "架空のキー", "key​"]) assert.throws(() => keys.aiRequestHeaders(provider, key, true), { name: "NoUserKeyError" });
  }
  assert.deepEqual(keys.aiRequestHeaders("openai", USER_OPENAI, true), { [P]: "openai", [O]: USER_OPENAI, [ONLY]: "1" });
});
test("in the app, the chosen model rides along only when chosen, trimmed, and header-safe", () => {
  assert.deepEqual(keys.aiRequestHeaders("openai", USER_OPENAI, false, "gpt-6-luna"), { [P]: "openai", [O]: USER_OPENAI, [M]: "gpt-6-luna" });
  assert.deepEqual(keys.aiRequestHeaders("gemini", USER_GEMINI, false, "  gemini-3.8-flash "), { [P]: "gemini", [G]: USER_GEMINI, [M]: "gemini-3.8-flash" });
  assert.deepEqual(keys.aiRequestHeaders("openai", USER_OPENAI, false, "架空のモデル"), { [P]: "openai", [O]: USER_OPENAI }, "a value that cannot ride a header is not sent");
  assert.deepEqual(keys.aiRequestHeaders("openai", USER_OPENAI, false, "   "), { [P]: "openai", [O]: USER_OPENAI }, "a blank choice is no choice");
  assert.deepEqual(keys.aiRequestHeaders("openai", USER_OPENAI, true, "gpt-6-luna"), { [P]: "openai", [O]: USER_OPENAI, [ONLY]: "1", [M]: "gpt-6-luna" });
});

// the app side: the choice and the key are read just before sending; a run that began with another AI sends nothing
const store: Record<string, string | undefined> = {};
test("resolveChatProvider: a saved choice stands; unset defaults to the provided-key AI (OpenAI), keeping an own Gemini key on Gemini", () => {
  assert.equal(resolveChatProvider("gemini", false), "gemini", "saved Gemini stands");
  assert.equal(resolveChatProvider("openai", true), "openai", "saved OpenAI stands");
  assert.equal(resolveChatProvider(undefined, false), "openai", "empty device: OpenAI, where the provided key works");
  assert.equal(resolveChatProvider(undefined, true), "gemini", "unset but an own Gemini key is registered: stays on Gemini");
  assert.equal(resolveChatProvider("claude", false), "openai", "an unusable saved value counts as unset");
  assert.equal(resolveChatProvider("claude", true), "gemini");
});
test("deleting a key never changes the resolved AI: an unsaved choice is persisted first (PR #214)", () => {
  for (const saved of [undefined, "claude", "gemini", "openai"] as const) {
    for (const hasGeminiKey of [false, true]) {
      for (const deleteTarget of ["gemini", "openai"] as const) {
        const before = resolveChatProvider(saved, hasGeminiKey);
        const persist = chatProviderToPersistBeforeApiKeyDeletion(saved, hasGeminiKey);
        const savedAfter = persist ?? saved;
        const hasGeminiAfter = hasGeminiKey && deleteTarget !== "gemini";
        assert.equal(
          resolveChatProvider(savedAfter, hasGeminiAfter),
          before,
          `saved=${String(saved)} geminiKey=${hasGeminiKey} delete=${deleteTarget}: stays on ${before}`,
        );
        if (saved === "gemini" || saved === "openai") assert.equal(persist, undefined, "a saved choice is not rewritten");
      }
    }
  }
  // the reported case, spelled out: legacy Gemini key, no saved choice, key deleted
  assert.equal(chatProviderToPersistBeforeApiKeyDeletion(undefined, true), "gemini");
});
test("saving a key never silently changes the resolved AI either", () => {
  for (const saved of [undefined, "claude", "gemini", "openai"] as const) {
    for (const hasGeminiKey of [false, true]) {
      for (const savedProvider of ["gemini", "openai"] as const) {
        const before = resolveChatProvider(saved, hasGeminiKey);
        const persist = chatProviderToPersistOnApiKeySave(saved, savedProvider, hasGeminiKey);
        const savedAfter = persist ?? saved;
        const hasGeminiAfter = hasGeminiKey || savedProvider === "gemini";
        const after = resolveChatProvider(savedAfter, hasGeminiAfter);
        // Saving a Gemini key on an unset device is itself choosing Gemini;
        // every other combination keeps the AI resolved before the save.
        const expected = before === "openai" && savedProvider === "gemini" && saved !== "openai" ? "gemini" : before;
        assert.equal(after, expected, `saved=${String(saved)} geminiKey=${hasGeminiKey} save=${savedProvider}`);
        if (saved === "gemini" || saved === "openai") assert.equal(persist, undefined, "a saved choice is not rewritten");
      }
    }
  }
});
const dbStub = {
  loadChatProvider: async () => resolveChatProvider(store.chatProvider, !!store["key:gemini"]),
  loadApiKey: async (p: string) => store[`key:${p}`],
  loadSelectedAi: async () => { const provider = await dbStub.loadChatProvider(); return { provider, key: store[`key:${provider}`], model: store[`model:${provider}`] }; },
};
test("selectedAiHeaders: the chosen AI and its key; a changed choice stops an automatic run before anything is sent", async () => {
  const withFakes = mod._load;
  mod._load = function (request, parent, isMain) {
    if (request === "./db" && (parent as { filename?: string } | undefined)?.filename?.endsWith("selectedAi.js")) return dbStub;
    return withFakes.call(this, request, parent, isMain);
  };
  const { selectedAiHeaders } = require(path.join(ROOT, "lib/selectedAi.js")) as typeof import("./selectedAi");
  Object.assign(store, { chatProvider: "openai", "key:openai": USER_OPENAI, "key:gemini": USER_GEMINI });
  assert.deepEqual(await selectedAiHeaders(), { provider: "openai", headers: { [P]: "openai", [O]: USER_OPENAI } });
  assert.deepEqual((await selectedAiHeaders({ provider: "openai", requireUserKey: true })).headers, { [P]: "openai", [O]: USER_OPENAI, [ONLY]: "1" });
  await assert.rejects(selectedAiHeaders({ provider: "gemini", requireUserKey: true }), { name: "AiSelectionChangedError" });
  await assert.rejects(selectedAiHeaders({ provider: "gemini" }), { name: "AiSelectionChangedError" }, "the end of a conversation checked the AI it decided on");
  store["key:openai"] = undefined;
  await assert.rejects(selectedAiHeaders({ provider: "openai", requireUserKey: true }), { name: "NoUserKeyError" }, "no fallback to the Gemini key on the device");
  assert.deepEqual(await selectedAiHeaders(), { provider: "openai", headers: { [P]: "openai" } });
  store.chatProvider = undefined;
  assert.deepEqual(await selectedAiHeaders(), { provider: "gemini", headers: { [P]: "gemini", [G]: USER_GEMINI } }, "unset with an own Gemini key stays on Gemini");
  store["key:gemini"] = undefined;
  assert.deepEqual(await selectedAiHeaders(), { provider: "openai", headers: { [P]: "openai" } }, "empty device defaults to OpenAI with no key header, so the provided key serves it");
});

test("selectedAiHeaders: the model chosen for the chosen AI rides along; the other AI's model never does", async () => {
  const { selectedAiHeaders } = require(path.join(ROOT, "lib/selectedAi.js")) as typeof import("./selectedAi");
  Object.assign(store, { chatProvider: "openai", "key:openai": USER_OPENAI, "key:gemini": USER_GEMINI, "model:openai": "gpt-6-luna", "model:gemini": "gemini-3.8-flash" });
  assert.deepEqual(await selectedAiHeaders(), { provider: "openai", headers: { [P]: "openai", [O]: USER_OPENAI, [M]: "gpt-6-luna" } });
  assert.deepEqual((await selectedAiHeaders({ provider: "openai", requireUserKey: true })).headers, { [P]: "openai", [O]: USER_OPENAI, [ONLY]: "1", [M]: "gpt-6-luna" });
  store.chatProvider = "gemini";
  assert.deepEqual(await selectedAiHeaders(), { provider: "gemini", headers: { [P]: "gemini", [G]: USER_GEMINI, [M]: "gemini-3.8-flash" } });
});
