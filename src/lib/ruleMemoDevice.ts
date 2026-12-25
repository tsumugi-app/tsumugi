/**
 * ルール経緯メモの端末側更新。ルールが発火した会話の応答保存後に呼ばれる（区切り）。
 * 同じ会話では1回だけ。失敗・意思が読めない・遮断時は静かに何もしない
 * （会話・保存を止めない）。作り直し（rebuild）は元の記録だけから再生成する。
 */
"use client";

import { getAllConversations } from "./db";
import { loadUsableMemoryPool } from "./noteMemoryPool";
import { loadPreferenceRulesState, saveRuleHistoryMemoOnDevice } from "./preferenceRulesDevice";
import { ruleBlockedByWill } from "./preferenceRules";
import { loadProfileWillRecordsStrict } from "./profileWillDevice";
import { collectRuleMemoMaterialsWithProvenance, ruleHistoryMemoStillValid, ruleHistoryUsableMemoryIds } from "./ruleHistory";
import { selectedAiHeaders } from "./selectedAi";
import { memoryPoolDeliveryView, prepareDeliveryWillPlan, textContainsBlockedClaim, topicTextBlocked } from "./willDelivery";

async function generateAndSave(ruleId: string, conversationId: string | undefined, rebuild: boolean): Promise<boolean> {
  const [state, willRecords] = await Promise.all([loadPreferenceRulesState(), loadProfileWillRecordsStrict()]);
  if (!state || willRecords === null) return false; // 意思が読めない間は更新しない
  const rule = state.rules.find((r) => r.id === ruleId && r.status === "active" && r.enabled);
  if (!rule || ruleBlockedByWill(rule, willRecords)) return false;
  if (!rebuild && conversationId && rule.historyMemo?.lastConversationId === conversationId) return false;

  const [memories, conversations] = await Promise.all([loadUsableMemoryPool(), getAllConversations()]);
  const plan = willRecords.some((r) => r.status === "active") ? prepareDeliveryWillPlan(willRecords, memories) : null;
  const excludeText = plan
    ? (text: string) => textContainsBlockedClaim(text, plan) || topicTextBlocked(text, plan)
    : undefined;
  // Memory単位の意思遮断（targetRecordIds等）も適用し、遮断内容をメモへ残さない
  const usableMemories = plan ? memoryPoolDeliveryView(memories, plan) : memories;
  const { items: materials, sourceMemoryIds, sourceConversationIds } = collectRuleMemoMaterialsWithProvenance(rule, {
    memories: usableMemories,
    conversations,
    excludeText,
  });
  if (materials.length === 0) return false;
  // 既存メモは、遮断対象に触れず、材料Memoryが全て今も利用可能な場合だけ土台にする。
  // 材料が無効化されたメモを土台にすると、消えた内容が更新のたびに残り続ける。
  const previousUsable =
    !rebuild &&
    rule.historyMemo &&
    // 由来IDが上限を超える場合は土台にせず、今回の材料だけで作り直す
    new Set([...sourceMemoryIds, ...(rule.historyMemo.sourceMemoryIds ?? [])]).size <= 64 &&
    new Set([...sourceConversationIds, ...(rule.historyMemo.sourceConversationIds ?? [])]).size <= 64 &&
    ruleHistoryMemoStillValid(
      rule.historyMemo,
      // 振り返りMemory由来の既存メモは土台にしない（除外後の材料から作り直す）
      ruleHistoryUsableMemoryIds(usableMemories),
      new Set(conversations.map((c) => c.id))
    ) &&
    !excludeText?.(rule.historyMemo.text);
  const previousMemo = previousUsable ? rule.historyMemo!.text : undefined;

  const { headers } = await selectedAiHeaders();
  const res = await fetch("/api/rule-memo", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ ruleTitle: rule.title, instruction: rule.instruction, previousMemo, materials }),
  });
  if (!res.ok) return false;
  const data = (await res.json().catch(() => null)) as { memo?: unknown } | null;
  const memo = typeof data?.memo === "string" ? data.memo.trim() : "";
  if (!memo || excludeText?.(memo)) return false;
  await saveRuleHistoryMemoOnDevice(ruleId, {
    text: memo,
    updatedAt: new Date().toISOString(),
    // 由来: 今回の材料＋土台にした既存メモの材料（無効化でメモごと止まるように）
    sourceMemoryIds: [
      ...new Set([...sourceMemoryIds, ...(previousUsable ? rule.historyMemo!.sourceMemoryIds! : [])]),
    ],
    sourceConversationIds: [
      ...new Set([...sourceConversationIds, ...(previousUsable ? rule.historyMemo!.sourceConversationIds! : [])]),
    ],
    ...(conversationId ? { lastConversationId: conversationId } : {}),
  });
  return true;
}

/** ルール発火ターンの応答保存後。例外を投げない。 */
export async function updateRuleMemoAfterTurn(ruleId: string, conversationId: string): Promise<void> {
  try { await generateAndSave(ruleId, conversationId, false); } catch { /* 静かに諦める */ }
}

/** 経緯メモを元の記録から作り直す（内部用）。例外を投げない。 */
export async function rebuildRuleHistoryMemo(ruleId: string): Promise<boolean> {
  try { return await generateAndSave(ruleId, undefined, true); } catch { return false; }
}
