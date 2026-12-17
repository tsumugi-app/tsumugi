/**
 * 入り口再編・単位1（2026-12-15）：終了操作を「会話を終える」1つに統一した際の、
 * 自動振り返り（Reflection）の要否判定と材料合成。ChatScreen の終了処理から使う
 * 純粋ロジックだけを置く（AI呼び出し・保存は行わない）。
 *
 * 条件（オーナー判断 2026-12-15「diaryを軸に検討。emotionを含むだけでは生成しない」）：
 * - 旧「日記」入口の会話（entryType = "diary"、legacy は persona からの推定を含む
 *   解決済み entry kind）は、従来どおり振り返りを生成する。
 * - 「話す」の会話は、Capture 結果の通常 Memory の types に "diary" を含む場合だけ
 *   生成する。"diary" は DATA_MODEL.md で「一日の振り返り、独白的な内容」と定義
 *   されており、振り返り（日記調の文章）の材料として定義上一致する。
 * - "emotion" だけでは生成しない（相談・悩みの会話まで日記調にしないため）。
 * - 材料が無い（通常 Memory 0件）場合は生成しない。
 * 判定は Capture 結果だけから決定的に行い、判定専用の追加 API 呼び出しはしない。
 */
import type { MemoryObject } from "./types";
import type { ConversationEntryKind } from "./conversationEntryKind";

/** 振り返り自体（system-generated の insight）を除いた、Capture 由来の通常 Memory。 */
export function normalMemoriesOf(memories: MemoryObject[]): MemoryObject[] {
  return memories.filter((memory) => memory.metadata.source !== "system-generated");
}

/** 既に生成済みの振り返り（冪等ガード用）。 */
export function existingReflectionOf(memories: MemoryObject[]): MemoryObject | undefined {
  return memories.find((memory) => memory.metadata.source === "system-generated");
}

/**
 * 終了時に振り返りを自動生成するか。`entryKind` は
 * `conversationEntryTypeOf(conversation)` で解決済みの値を渡す
 * （legacy 会話は persona から推定されるため、旧日記は "diary" になる）。
 * `memories` はこの会話由来の Memory（通常＋振り返り混在可）。
 */
export function shouldGenerateReflection(entryKind: ConversationEntryKind, memories: MemoryObject[]): boolean {
  const normal = normalMemoriesOf(memories);
  if (normal.length === 0) return false;
  if (entryKind === "diary") return true;
  return normal.some((memory) => memory.types.includes("diary"));
}

/**
 * /api/reflect は MemoryObject を1件受け取る既存設計のため、複数 Memory を
 * 1つの材料に合成する（従来 handleEndSession の合成と同じ形）。
 * 呼び出し側は通常 Memory が1件以上あることを保証すること。
 */
export function buildReflectionSource(memories: MemoryObject[]): MemoryObject {
  const normal = normalMemoriesOf(memories);
  return {
    ...normal[0],
    summary: normal.map((memory) => memory.summary).join(" / "),
    content: normal.map((memory) => memory.content).join("\n\n"),
    keywords: [...new Set(normal.flatMap((memory) => memory.keywords))],
  };
}
