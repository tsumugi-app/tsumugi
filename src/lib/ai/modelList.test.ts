// The model list for the setup panel: provider list responses are filtered to conversation
// models by ID shape and capability metadata only; the cache round-trips; the built-in
// fallback always contains the defaults. Fixtures are fictional, shaped like the real APIs.
import test from "node:test";
import assert from "node:assert/strict";
import {
  CURATED_MODELS,
  DEFAULT_MODEL_ID,
  filterGeminiModels,
  filterOpenAIModelIds,
  modelOptionsFor,
  parseModelListCache,
  serializeModelListCache,
} from "./modelList";

test("OpenAI list: conversation families stay; embeddings, audio, image, search and fine-tunes go", () => {
  const ids = [
    "gpt-6-luna",
    "gpt-6-sol",
    "gpt-6.1-terra",
    "gpt-5.4-mini",
    "gpt-4.1-mini",
    "gpt-4o",
    "chatgpt-4o-latest",
    "o3",
    "o4-mini",
    "text-embedding-3-small",
    "whisper-1",
    "gpt-4o-audio-preview",
    "gpt-4o-mini-tts",
    "dall-e-3",
    "gpt-image-1",
    "gpt-4o-search-preview",
    "gpt-5-codex",
    "gpt-5-pro", // Responses API only — the adapter speaks Chat Completions
    "o1-pro",
    "o3-pro",
    "o3-deep-research",
    "gpt-3.5-turbo-instruct",
    "omni-moderation-latest",
    "ft:gpt-4.1-mini:personal",
    "gpt-6-luna", // duplicate in the response collapses
  ];
  assert.deepEqual(filterOpenAIModelIds(ids), [
    "o4-mini",
    "o3",
    "gpt-6.1-terra",
    "gpt-6-sol",
    "gpt-6-luna",
    "gpt-5.4-mini",
    "gpt-4o",
    "gpt-4.1-mini",
    "chatgpt-4o-latest",
  ]);
});

test("OpenAI list: pre-Structured-Outputs generations go — generateStructured sends json_schema unconditionally", () => {
  const ids = [
    // incapable: JSON mode at best (gpt-3.5 / gpt-4 lines), no response_format at all (o1-mini / o1-preview)
    "gpt-3.5-turbo",
    "gpt-3.5-turbo-0125",
    "gpt-3.5-turbo-16k",
    "gpt-4",
    "gpt-4-0613",
    "gpt-4-32k",
    "gpt-4-turbo",
    "gpt-4-1106-preview",
    "gpt-4-vision-preview",
    "gpt-4o-2024-05-13", // the one gpt-4o snapshot predating Structured Outputs
    "o1-mini",
    "o1-mini-2024-09-12",
    "o1-preview",
    // capable neighbours stay
    "gpt-4o",
    "gpt-4o-2024-08-06",
    "gpt-4.1",
    "o1",
    "o1-2024-12-17",
  ];
  assert.deepEqual(filterOpenAIModelIds(ids), ["o1-2024-12-17", "o1", "gpt-4o-2024-08-06", "gpt-4o", "gpt-4.1"]);
});

test("OpenAI list: Responses-only pro models go, including dated snapshots", () => {
  const ids = [
    // unusable: the pro tier is Responses-only, with or without a dated snapshot suffix
    "gpt-5-pro",
    "gpt-5-pro-2025-10-06",
    "o1-pro",
    "o1-pro-2025-03-19",
    "o3-pro",
    // a dated snapshot of another excluded class stays excluded (substring rules are date-proof)
    "computer-use-preview-2025-03-11",
    // capable neighbours stay
    "gpt-6-luna",
    "gpt-5.4-mini",
    "o3",
    "o4-mini",
    "gpt-4o",
    "gpt-4o-2024-08-06",
  ];
  assert.deepEqual(filterOpenAIModelIds(ids), ["o4-mini", "o3", "gpt-6-luna", "gpt-5.4-mini", "gpt-4o-2024-08-06", "gpt-4o"]);
});

test("Gemini list: generateContent models of the gemini family stay; image, embedding, live and gemma go", () => {
  const models = [
    { name: "models/gemini-3.1-flash-lite", supportedGenerationMethods: ["generateContent", "countTokens"] },
    { name: "models/gemini-3.8-flash", supportedGenerationMethods: ["generateContent"] },
    { name: "models/gemini-3.1-pro-preview", supportedGenerationMethods: ["generateContent"] },
    { name: "models/gemini-2.5-flash-image", supportedGenerationMethods: ["generateContent"] },
    { name: "models/gemini-2.5-flash-preview-tts", supportedGenerationMethods: ["generateContent"] },
    { name: "models/gemini-2.0-flash-live", supportedGenerationMethods: ["generateContent"] },
    { name: "models/gemini-embedding-001", supportedGenerationMethods: ["embedContent"] },
    { name: "models/gemma-3-27b-it", supportedGenerationMethods: ["generateContent"] },
    { name: "models/aqa", supportedGenerationMethods: ["generateContent"] },
    { name: "gemini-3.1-flash-lite" }, // no models/ prefix: not a list entry
    { supportedGenerationMethods: ["generateContent"] }, // no name at all
    { name: "models/gemini-3.1-flash-lite", supportedGenerationMethods: ["generateContent"] }, // duplicate collapses
  ];
  assert.deepEqual(filterGeminiModels(models), ["gemini-3.8-flash", "gemini-3.1-pro-preview", "gemini-3.1-flash-lite"]);
});

test("the cache round-trips, and a broken cache is no cache", () => {
  const at = new Date("2026-12-05T00:00:00.000Z");
  assert.deepEqual(parseModelListCache(serializeModelListCache(["gpt-6-luna"], at)), { models: ["gpt-6-luna"], fetchedAt: "2026-12-05T00:00:00.000Z" });
  assert.equal(parseModelListCache(undefined), undefined);
  assert.equal(parseModelListCache("not json"), undefined);
  assert.equal(parseModelListCache(JSON.stringify({ models: [], fetchedAt: "2026-12-05T00:00:00.000Z" })), undefined, "an empty list is not a usable cache");
  assert.equal(parseModelListCache(JSON.stringify({ models: ["x"] })), undefined, "no fetch date: not a usable cache");
  assert.equal(parseModelListCache(JSON.stringify({ models: [1], fetchedAt: "2026-12-05T00:00:00.000Z" })), undefined);
});

test("options keep a saved choice that is no longer in the list, at the head", () => {
  assert.deepEqual(modelOptionsFor(["a", "b"], "custom-x"), ["custom-x", "a", "b"]);
  assert.deepEqual(modelOptionsFor(["a", "b"], "a"), ["a", "b"]);
  assert.deepEqual(modelOptionsFor(["a", "b"], undefined), ["a", "b"]);
});

test("the built-in fallback contains each provider's default", () => {
  for (const provider of ["gemini", "openai"] as const) {
    assert.ok(CURATED_MODELS[provider].includes(DEFAULT_MODEL_ID[provider]), `${provider}: the default is in the fallback list`);
  }
  assert.equal(DEFAULT_MODEL_ID.openai, "gpt-6-luna");
  assert.equal(DEFAULT_MODEL_ID.gemini, "gemini-3.1-flash-lite");
});
