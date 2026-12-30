"use client";
/**
 * Memory Synthesis S1: the two places the chat screen touches Synthesis (both only while Memory Synthesis is on (standard since 2026-12-30; `?memorySynthesis=0` opts this browser out), both failure-isolated):
 *   - synthesisContextForTurn: the Memory Timeline selection of this turn, with the usable hypotheses of the selected themes attached
 *     (code only, no AI call; a failure falls back to the plain timeline)
 *   - runSynthesisAfterSession: after a session / conversation ended, a background generation run (at most once a day; never awaited by the UI)
 * Memories and Conversations are only READ here (getAllMemoryObjects / getAllConversations under the Vault read lock).
 */
import { getAllConversations } from "./db";
import { loadUsableMemoryPool } from "./noteMemoryPool";
import { withVaultWorldRead } from "./vaultWorldLock";
import { selectedAiHeaders } from "./selectedAi";
import { memorySynthesisEnabled } from "./memorySynthesisFlag";
import { safeSelectTimelineForTurn, selectSynthesisForTurn, type SynthesisThemeContext } from "./memorySynthesis";
import { attachCorrections, usableItemsForChat } from "./synthesisModel";
import { runSynthesisOnce } from "./synthesisRunner";
import { synthesisStore } from "./synthesisStore";
import type { MemoryObject } from "./types";
import { loadProfileWillState } from "./profileWillDevice";
import { memoryPoolDeliveryView, prepareDeliveryWillPlan, willReadStateIsFailClosed } from "./willDelivery";

export async function synthesisContextForTurn(
  memories: MemoryObject[],
  turn: { userText: string; retrievedMemoryIds: string[] }
): Promise<{ contexts: SynthesisThemeContext[]; shownIds: string[] }> {
  try {
    const state = await synthesisStore.load();
    const { items, hypothesisIdByItem } = usableItemsForChat(state, memories, Date.now());
    // the user's own corrections go with the same theme only (only themes the timeline selected; nothing is added for any other theme)
    const contexts = attachCorrections(selectSynthesisForTurn(items, turn, memories), state.reactions);
    const shownIds = contexts.flatMap((c) => c.items.map((i) => hypothesisIdByItem.get(i)).filter((id): id is string => Boolean(id)));
    return { contexts, shownIds };
  } catch (error) {
    console.error("[Tsumugi] memory synthesis skipped for this turn", error);
    return { contexts: safeSelectTimelineForTurn(memories, turn), shownIds: [] };
  }
}

export function recordSynthesisShown(hypothesisIds: string[], conversationId: string): void {
  if (hypothesisIds.length === 0) return;
  void synthesisStore.markShown(hypothesisIds, conversationId, new Date().toISOString()).catch((error) => console.error("[Tsumugi] memory synthesis: could not record use", error));
}

let running: Promise<unknown> | null = null;

/** fire and forget: never throws, never blocks the UI, one run at a time in this tab (the 24h attempt record covers other tabs) */
export function runSynthesisAfterSession(): void {
  if (running || !memorySynthesisEnabled()) return;
  running = (async () => {
    // 意思適用（ラインC段階1）：意思が読めない間は過去の記録を形成の材料にしない。
    // 読める場合は前提範囲のビューだけを形成材料にする。
    const willState = await loadProfileWillState();
    if (willReadStateIsFailClosed(willState)) return null;
    const willRecords = willState.status === "readable" ? willState.records : [];
    return runSynthesisOnce({
    store: synthesisStore,
    readMemories: async () => {
      // 利用停止中のメモ由来Memoryは形成材料に入れない（noteMemory.ts）
      const memories = await withVaultWorldRead(() => loadUsableMemoryPool());
      if (!willRecords.some((r) => r.status === "active")) return memories;
      return memoryPoolDeliveryView(memories, prepareDeliveryWillPlan(willRecords, memories));
    },
    readConversations: () => withVaultWorldRead(() => getAllConversations()),
    callApi: async (payload) => {
      const res = await fetch("/api/synthesize", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(await selectedAiHeaders()).headers },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error(`synthesize request failed with status ${res.status}`);
      return (await res.json()) as { items?: unknown; reactions?: unknown };
    },
    now: () => Date.now(),
    newId: () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
    });
  })()
    .catch((error) => console.error("[Tsumugi] memory synthesis run skipped", error))
    .finally(() => {
      running = null;
    });
}
