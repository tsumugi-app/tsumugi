/**
 * 入り口再編・単位1（2026-12-15）：終了統一時の自動振り返り条件の回帰テスト。
 *
 * 実行方法： npm run test:end-reflection
 *
 * 守りたい不変条件（オーナー判断 2026-12-15）：
 * - 旧「日記」入口（entryKind="diary"）は材料があれば従来どおり生成する。
 * - 「話す」（entryKind="conversation"）は Capture 結果に "diary" type を含む
 *   場合だけ生成する。"emotion" だけでは生成しない（相談・悩みを日記調にしない）。
 * - 材料（通常 Memory）が無い場合は生成しない。振り返り自体は材料に数えない。
 * - 材料合成は通常 Memory だけを使い、keywords は重複を除く。
 * - reflectionPending は Markdown 往復で保持され、立っていない会話には書かれない。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { buildReflectionSource, existingReflectionOf, normalMemoriesOf, shouldGenerateReflection } from "./endReflection";
import { conversationToMarkdown, parseConversationMarkdown } from "./markdown";
import type { Conversation, MemoryObject, MemoryType } from "./types";

function memory(types: MemoryType[], over: Partial<MemoryObject> = {}): MemoryObject {
  const at = "2026-12-15T00:00:00.000Z";
  return {
    id: `mem-${types.join("-")}-${Math.random()}`,
    date: at,
    types,
    conversationId: "conv-1",
    content: "架空の内容",
    summary: "架空の要約",
    keywords: ["架空"],
    themeIds: [],
    personIds: [],
    emotionIds: [],
    goalIds: [],
    ideaIds: [],
    eventIds: [],
    links: [],
    createdAt: at,
    updatedAt: at,
    metadata: { id: "meta-1", schemaVersion: "0.1", source: "ai-capture", createdAt: at, updatedAt: at },
    ...over,
  } as MemoryObject;
}

const reflection = () =>
  memory(["insight"], {
    metadata: { id: "meta-r", schemaVersion: "0.1", source: "system-generated", createdAt: "2026-12-15T00:00:00.000Z", updatedAt: "2026-12-15T00:00:00.000Z" },
  });

test("diary entry: generates whenever material exists, regardless of types", () => {
  assert.equal(shouldGenerateReflection("diary", [memory(["conversation"])]), true);
  assert.equal(shouldGenerateReflection("diary", [memory(["emotion"])]), true);
});

test("conversation entry: generates only when a captured Memory is diary-typed", () => {
  assert.equal(shouldGenerateReflection("conversation", [memory(["diary"])]), true);
  assert.equal(shouldGenerateReflection("conversation", [memory(["conversation"]), memory(["event", "diary"])]), true);
  assert.equal(shouldGenerateReflection("conversation", [memory(["conversation"])]), false);
  assert.equal(shouldGenerateReflection("conversation", [memory(["idea"]), memory(["goal"])]), false);
});

test("emotion alone never triggers a reflection (consultation stays consultation)", () => {
  assert.equal(shouldGenerateReflection("conversation", [memory(["emotion"])]), false);
  assert.equal(shouldGenerateReflection("conversation", [memory(["emotion", "conversation"])]), false);
});

test("no material, no reflection; an existing reflection is not material", () => {
  assert.equal(shouldGenerateReflection("diary", []), false);
  assert.equal(shouldGenerateReflection("conversation", []), false);
  assert.equal(shouldGenerateReflection("diary", [reflection()]), false);
  assert.equal(shouldGenerateReflection("conversation", [reflection()]), false);
});

test("normalMemoriesOf / existingReflectionOf split by provenance, not by types", () => {
  const normalInsight = memory(["insight"]);
  const all = [normalInsight, reflection()];
  assert.deepEqual(normalMemoriesOf(all), [normalInsight]);
  assert.equal(existingReflectionOf(all)?.metadata.source, "system-generated");
  assert.equal(existingReflectionOf([normalInsight]), undefined);
});

test("buildReflectionSource joins normal Memories only and dedupes keywords", () => {
  const a = memory(["diary"], { summary: "要約A", content: "内容A", keywords: ["猫", "散歩"] });
  const b = memory(["event"], { summary: "要約B", content: "内容B", keywords: ["散歩", "駅"] });
  const source = buildReflectionSource([a, reflection(), b]);
  assert.equal(source.summary, "要約A / 要約B");
  assert.equal(source.content, "内容A\n\n内容B");
  assert.deepEqual(source.keywords, ["猫", "散歩", "駅"]);
});

function conversation(over: Partial<Conversation> = {}): Conversation {
  const at = "2026-12-15T00:00:00.000Z";
  return {
    id: "conv-1",
    persona: "analyst",
    entryType: "conversation",
    startedAt: at,
    endedAt: at,
    turns: [{ role: "user", content: "架空の発言", timestamp: at }],
    status: "captured",
    memoryObjectIds: [],
    createdAt: at,
    updatedAt: at,
    metadata: { id: "meta-c", schemaVersion: "0.1", source: "ai-capture", createdAt: at, updatedAt: at },
    ...over,
  } as Conversation;
}

test("reflectionPending round-trips through Markdown and is absent when not pending", () => {
  const pending = conversationToMarkdown(conversation({ reflectionPending: true }));
  assert.match(pending, /^reflectionPending: true$/m);
  assert.equal(parseConversationMarkdown(pending)?.reflectionPending, true);

  const done = conversationToMarkdown(conversation());
  assert.doesNotMatch(done, /reflectionPending/);
  assert.equal(parseConversationMarkdown(done)?.reflectionPending, undefined);
});
