/**
 * 自動評価基盤 E1：会話の画面が assembleChatContext（chatContextAssembly.ts）へ渡す、実際の読み込み先と試験設定の判定。
 * 切り出す前の ChatScreen が直接呼んでいた関数を、そのまま並べただけ（処理は変えていない）。
 */
import { getAllConversations, getAllSources, readNoteInvalidationSnapshot } from "./db";
import { isNoteSource } from "./noteSource";
import { RECENT_NOTE_EXPLICIT_WINDOW_MS } from "./recentNotes";
import { waitForPendingNoteCaptures } from "./noteCapture";
import { parseScheduleDismissals, SCHEDULE_DISMISSED_STORAGE_KEY } from "./schedule";
import { loadUsableMemoryPool } from "./noteMemoryPool";
import { loadProfileWillState } from "./profileWillDevice";
import { loadPreferenceRulesState } from "./preferenceRulesDevice";
import { retrieveRelevantMemories } from "./retrieval";
import { loadConfirmedAliasLists } from "./personAliasDevice";
import { recordSynthesisShown, synthesisContextForTurn } from "./synthesisChat";
import { withVaultWorldRead } from "./vaultWorldLock";
import { memoryGraphEnabled } from "./memoryGraphFlag";
import { memoryTimelineEnabled } from "./memoryTimelineFlag";
import { memorySynthesisEnabled } from "./memorySynthesisFlag";
import { debugLogEnabled } from "./generationDebugLog";
import type { ChatContextFlags, ChatContextSources } from "./chatContextAssembly";

export const deviceChatContextSources: ChatContextSources = {
  retrieve: (text, options) => retrieveRelevantMemories(text, options),
  loadConfirmedAliasLists: () => loadConfirmedAliasLists(),
  loadConversations: () => withVaultWorldRead(() => getAllConversations()),
  // 利用停止中のメモ由来Memoryは会話配送・検索・分析の材料に入れない（noteMemory.ts）
  loadMemories: () => withVaultWorldRead(() => loadUsableMemoryPool()),
  loadProfileWill: () => loadProfileWillState(),
  loadPreferenceRules: () => withVaultWorldRead(() => loadPreferenceRulesState()),
  synthesisContextForTurn: (memories, turn) => synthesisContextForTurn(memories, turn),
  recordSynthesisShown: (ids, conversationId) => recordSynthesisShown(ids, conversationId),
  // 直近ノート配信：明示言及の窓（24時間）内のメモだけを材料にする（本文の全件読みを避ける）。
  // 判定の本体（記憶するオフ・削除・話題一致・意思遮断）は recentNotes.ts / 組み立て側。
  loadRecentNotes: () =>
    withVaultWorldRead(async () => {
      const [sources, gate] = await Promise.all([getAllSources(), readNoteInvalidationSnapshot()]);
      const cutoff = Date.now() - RECENT_NOTE_EXPLICIT_WINDOW_MS;
      return {
        sources: (sources ?? []).filter(
          (source) => isNoteSource(source) && Date.parse(source.updatedAt) >= cutoff
        ),
        overlay: gate.overlay,
      };
    }),
  waitForPendingNoteCapture: (timeoutMs) => waitForPendingNoteCaptures(timeoutMs),
  loadScheduleDismissals: () =>
    withVaultWorldRead(async () => {
      const gate = await readNoteInvalidationSnapshot();
      return {
        vaultId: gate.vaultId,
        dismissals: parseScheduleDismissals(
          typeof localStorage === "undefined" ? null : localStorage.getItem(SCHEDULE_DISMISSED_STORAGE_KEY)
        ),
      };
    }),
};

export const deviceChatContextFlags: ChatContextFlags = {
  memoryGraph: () => memoryGraphEnabled(),
  memoryTimeline: () => memoryTimelineEnabled(),
  memorySynthesis: () => memorySynthesisEnabled(),
  diagnostics: () => debugLogEnabled(),
};
