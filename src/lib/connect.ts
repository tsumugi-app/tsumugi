/**
 * Connect（MEMORY_ENGINE.md 2.3 / ROADMAP.md Phase 2）。
 *
 * 新しく生まれたMemoryを起点に、既存Retrieval Engineの候補絞り込みロジックを流用して
 * 過去の候補を探し、AIに「意味のあるつながりか」を判定させる。
 *
 *   New Memory → Retrieval → Candidate Memories → AI Connect → Link
 *
 * という非対称な処理であり、過去のMemoryを毎回全件再処理することはしない。
 *
 * Entity（Theme/Person等）は一切扱わない。MemoryObject同士を直接Linkでつなぐのみ
 * （DATA_MODEL.md §7「MemoryObject同士に限らず…も結べる汎用エッジ」）。
 */
"use client";

import { withVaultSaveLock } from "./vaultSaveLock";
import { assertNoPendingRecovery } from "./vaultRecoveryJournal";
import { reconcileMemoryOutboxEntry, reconcileReflectionOutboxEntry } from "./vaultProjection";
import { ulid } from "ulid";
import { getMemoryObject, addMemoryLinkDurably, getVaultIdentityRecord, getVaultOutboxEntry, markMemoryProjectionSynced } from "./db";
import { isNoteDerivedMemory } from "./noteMemory";
import { isUsableMemoryNow, loadUsableMemoryPool } from "./noteMemoryPool";
import { type VaultWritePriority } from "./vault";
import { retrieveRelevantMemoriesImpl } from "./retrieval";
import { IncompleteVaultWorldError, StaleVaultTabError, withVaultWorldRead } from "./vaultWorldLock";
import { markMemoryConnected, releaseMemoryConnectClaim, tryClaimMemoryForConnect } from "./connectState";
import type { Link, LinkAxis, MemoryObject } from "./types";
import { selectedAiHeaders, type AiRequestOptions } from "./selectedAi";
import { loadProfileWillState } from "./profileWillDevice";
import { memoryPoolDeliveryView, prepareDeliveryWillPlan, textContainsBlockedClaim, willReadStateIsFailClosed, type DeliveryWillPlan } from "./willDelivery";

const CANDIDATE_LIMIT = 5;
const MAX_LINKS_PER_MEMORY = 2;
const STRENGTH_THRESHOLD = 0.5;

interface ConnectJudgment {
  candidateId: string;
  axis: LinkAxis;
  reason: string;
  strength: number;
  contrast: boolean;
}

async function judgeCandidates(
  newMemory: MemoryObject,
  candidates: { id: string; date: string; summary: string; keywords: string[] }[],
  ai?: AiRequestOptions
): Promise<ConnectJudgment[]> {
  const { headers: keyHeaders } = await selectedAiHeaders(ai);
  const res = await fetch("/api/connect", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...keyHeaders,
    },
    body: JSON.stringify({
      newMemory: {
        summary: newMemory.summary,
        content: newMemory.content,
        keywords: newMemory.keywords,
      },
      candidates,
    }),
  });
  if (!res.ok) {
    throw new Error(`connect request failed with status ${res.status}`);
  }
  const data = (await res.json()) as { links: ConnectJudgment[] };
  return data.links ?? [];
}

/**
 * newMemoryを起点にConnectを1回実行する。
 *
 * 候補無し・材料不足等でLinkが結果的に0件でも「失敗」ではないため、
 * その場合も含めて成功時は必ずmarkMemoryConnectedを呼ぶ。
 * AI呼び出し自体が失敗（ネットワークエラー等）した場合のみ未処理のまま残し、
 * 次回のキャッチアップ（アプリ起動時）で再試行できるようにする。
 *
 * 冒頭でtryClaimMemoryForConnectによる排他制御を行う。React StrictModeの
 * useEffect二重実行や複数タブからの同時呼び出しでも、実際にAIを呼ぶのはクレームに
 * 成功した1回だけになる（connectStateへの完了記録は処理の最後にしか起きないため、
 * それだけでは開始時点の競合を防げない）。
 */
/**
 * Vault境界の安全性（H4対応）：共有ロック＋epoch確認で包んだ公開版。実処理は
 * `connectMemoryImpl`（ロックを取得しない内部専用版）。
 */
export async function connectMemory(
  vaultHandle: FileSystemDirectoryHandle | null,
  newMemory: MemoryObject,
  priority: VaultWritePriority = "interactive",
  options?: AiRequestOptions
): Promise<void> {
  return withVaultWorldRead(() => connectMemoryImpl(vaultHandle, newMemory, priority, options));
}

async function connectMemoryImpl(
  vaultHandle: FileSystemDirectoryHandle | null,
  newMemory: MemoryObject,
  _priority: VaultWritePriority = "interactive",
  options?: AiRequestOptions
): Promise<void> {
  // Projection now uses the serialized durable outbox path; keep the public
  // priority parameter compatible with existing callers.
  void _priority;
  // 起点が利用停止中のメモ由来Memoryなら接続しない（編集で世代が替わった後の
  // 古い結果を着地させない。noteMemory.ts）。
  if (isNoteDerivedMemory(newMemory) && !(await isUsableMemoryNow(newMemory))) return;
  // 意思適用（ラインC段階1）：意思が読めない間は過去の記録を形成の材料にしない
  // （claim も取らないので、読めるようになれば再試行できる）。
  const willState = await loadProfileWillState();
  if (willReadStateIsFailClosed(willState)) return;
  const willRecords = willState.status === "readable" ? willState.records : [];
  let willPlan: DeliveryWillPlan | null = null;
  let willPool: MemoryObject[] | undefined;
  if (willRecords.some((r) => r.status === "active")) {
    const universe = await loadUsableMemoryPool(); // 利用停止中のメモ由来Memoryは候補に入れない
    willPlan = prepareDeliveryWillPlan(willRecords, universe);
    willPool = memoryPoolDeliveryView(universe, willPlan);
  }
  const claimed = await tryClaimMemoryForConnect(newMemory.id);
  if (!claimed) return;

  try {
    const queryText = `${newMemory.summary} ${newMemory.keywords.join(" ")}`.trim();
    if (!queryText) {
      await markMemoryConnected(newMemory.id);
      return;
    }

    // ネスト回避のため、公開版retrieveRelevantMemories（ロック付き）ではなく
    // retrieveRelevantMemoriesImpl（ロック無し）を直接呼ぶ（vaultWorldLock.ts参照）。
    const candidates = (await retrieveRelevantMemoriesImpl(queryText, {
      excludeConversationId: newMemory.conversationId,
      // conversationId を持たないメモ由来 Memory は会話単位の除外が効かないため、
      // 起点自身が候補枠を消費しないよう1件多く取り、直後に ID で明示的に除く。
      limit: CANDIDATE_LIMIT + (newMemory.conversationId ? 0 : 1),
      ...(willPool ? { preloadedMemoryPool: willPool } : {}),
    })).filter((candidate) => candidate.id !== newMemory.id && (!willPlan || !textContainsBlockedClaim(candidate.summary, willPlan)));

    if (candidates.length === 0) {
      await markMemoryConnected(newMemory.id);
      return;
    }

    const judgments = await judgeCandidates(newMemory, candidates, options);

    const accepted = judgments
      .filter((judgment) => judgment.strength >= STRENGTH_THRESHOLD && judgment.reason?.trim() && (!willPlan || !textContainsBlockedClaim(judgment.reason, willPlan)))
      .sort((a, b) => b.strength - a.strength)
      .slice(0, MAX_LINKS_PER_MEMORY);

    if (accepted.length === 0) {
      await markMemoryConnected(newMemory.id);
      return;
    }

    const allMemories = await loadUsableMemoryPool(); // 着地時点で利用停止になっていた候補へはLinkを書かない
    const byId = new Map(allMemories.map((memory) => [memory.id, memory]));
    const now = new Date().toISOString();
    const changedIds = new Set<string>();

    // 起点も着地時点で再確認する。判定中に元メモが編集されて利用停止になった
    // 旧世代へは Link を書かない（候補側だけの確認では止まらない）。
    // 単位4-5：起点無効化時は接続済み扱いにもしない（クレームを解放し、
    // 本文が戻る等で再び有効になれば次回キャッチアップで再試行できる）。
    if (!byId.has(newMemory.id)) {
      if (isNoteDerivedMemory(newMemory)) await releaseMemoryConnectClaim(newMemory.id);
      else await markMemoryConnected(newMemory.id);
      return;
    }

    for (const judgment of accepted) {
      const target = byId.get(judgment.candidateId);
      // 候補取得後に削除された等、既に存在しない場合はスキップする。
      if (!target) continue;

      const link: Link = {
        id: ulid(),
        sourceId: newMemory.id,
        targetId: target.id,
        axis: judgment.axis,
        reason: judgment.reason,
        contrast: judgment.contrast,
        strength: judgment.strength,
        createdBy: "ai-inference",
        createdAt: now,
      };

      await withVaultSaveLock(async () => {
        await assertNoPendingRecovery();
        const updated = await addMemoryLinkDurably(link);
        for (const memory of updated) changedIds.add(memory.id);
      });
    }

    // 単位4-5：プール再読後〜Link tx の狭い窓で起点が無効化され、Link が
    // 1件も着地しなかった場合は接続済み扱いにしない（tx 内確認が書かなかった）。
    if (changedIds.size === 0 && isNoteDerivedMemory(newMemory) && !(await isUsableMemoryNow(newMemory))) {
      await releaseMemoryConnectClaim(newMemory.id);
      return;
    }

    // Every accepted Link is durable before projection starts. A projection failure
    // leaves the outbox for bootstrap; it must not rerun the AI and duplicate Links.
    if (vaultHandle) for (const id of changedIds) {
      try {
        await withVaultSaveLock(async () => {
          await assertNoPendingRecovery();
          const current = await getMemoryObject(id);
          if (!current) return;
          const kind = current.metadata.source === "system-generated" ? "reflection" : "memory";
          const entry = await getVaultOutboxEntry(`${kind}:${id}`);
          if (!entry) throw new Error("connect-outbox-missing");
          const env = { root: vaultHandle, vaultIdentity: await getVaultIdentityRecord() ?? null };
          const result = entry.recordType === "reflection"
            ? await reconcileReflectionOutboxEntry(env, entry)
            : await reconcileMemoryOutboxEntry(env, entry);
          if (result.status === "done") await markMemoryProjectionSynced(kind, id, current.updatedAt);
        });
      } catch (error) {
        if (error instanceof StaleVaultTabError || error instanceof IncompleteVaultWorldError) throw error;
        console.warn("[Tsumugi] Connect projection deferred; durable outbox retained.");
      }
    }

    await markMemoryConnected(newMemory.id);
  } catch (error) {
    // 失敗時はクレームを解放し、次回のキャッチアップ等で再試行できるようにする。
    await releaseMemoryConnectClaim(newMemory.id);
    throw error;
  }
}
