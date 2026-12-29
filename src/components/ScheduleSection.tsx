"use client";

/**
 * これからの予定（2026-12-24 オーナー決定）：未来の約束レコード
 * （eventTime を持つ Memory）を日付順に静かに並べる。置き場所はホーム右上の
 * 丸いボタンから開く管理・確認の場所（HomeMenuPanel）の中。
 * 新しい保存形式は作らず、既存の約束レコードの派生表示（lib/schedule.ts）。
 * 過去になったものは自然に外れる。訂正・削除は既存の仕組み（会話での訂正、
 * カレンダーからの記録削除）に従い、ここに専用の編集UIは置かない。
 * 意思・拒否の遮断対象は表示にも出さない。意思記録が読めない間は出さない
 * （fail-closed。会話配送と同じ扱い）。
 *
 * 2026-12-26「保存って打ったら反映されないと」：LLM 形成の着地を待たず、
 * 日付が一意に決まる保存済みメモ行からも予定を決定的に導出して統合する
 * （lib/noteReflection.ts）。形成が着地すれば重複排除で Memory 由来へ
 * 置き換わり、日付なしで着地しても予定は消えない。読み込み失敗・意思記録が
 * 読めない状態は「予定はありません」と区別して表示する。
 */
import { useEffect, useState, useSyncExternalStore } from "react";
import { getAllSources, readNoteInvalidationSnapshot } from "@/lib/db";
import { getJstTodayDateString } from "@/lib/jstDate";
import { applicableOverlayEntry } from "@/lib/noteInvalidation";
import { noteContentHash } from "@/lib/noteSource";
import { deriveNoteScheduleItems, filterDismissedScheduleItems, filterWillBlockedNoteScheduleItems, mergeScheduleItems, parseScheduleDismissals, scheduleDismissalForItem, SCHEDULE_DISMISSED_STORAGE_KEY } from "@/lib/noteReflection";
import { noteCaptureActivityVersion, subscribeNoteCaptureActivity } from "@/lib/noteCapture";
import { loadUsableMemoryPool } from "@/lib/noteMemoryPool";
import { loadProfileWillState } from "@/lib/profileWillDevice";
import { extractUpcomingSchedule, scheduleDateLabel, scheduleDisplaySummary, SCHEDULE_LIST_MAX, type ScheduleItem } from "@/lib/schedule";
import type { MemoryObject } from "@/lib/types";
import { withVaultWorldRead } from "@/lib/vaultWorldLock";
import { explicitSearchMemoryBlocked, memoryPoolDeliveryView, prepareDeliveryWillPlan, willReadStateIsFailClosed } from "@/lib/willDelivery";

type ScheduleLoadState =
  | { kind: "loading" }
  | { kind: "ready"; items: ScheduleItem[]; allItems: ScheduleItem[]; vaultId: string | null }
  | { kind: "will-unreadable" }
  | { kind: "load-failed" };

export function ScheduleSection() {
  const [state, setState] = useState<ScheduleLoadState>({ kind: "loading" });
  const [optimisticallyDismissed, setOptimisticallyDismissed] = useState<ReadonlySet<string>>(new Set());
  const [dismissError, setDismissError] = useState(false);
  const today = getJstTodayDateString();
  // 「書き留める」の形成は裏側で非同期に着地する。開いたまま形成が終わっても
  // 新しい予定が出るよう、形成活動を購読して再読み込みする（2026-12-26）。
  const captureActivityVersion = useSyncExternalStore(
    subscribeNoteCaptureActivity,
    noteCaptureActivityVersion,
    noteCaptureActivityVersion
  );

  useEffect(() => {
    let cancelled = false;
    void withVaultWorldRead(async (): Promise<ScheduleLoadState> => {
      const [pool, willState, sources, gate] = await Promise.all([
        loadUsableMemoryPool(),
        loadProfileWillState(),
        getAllSources(),
        readNoteInvalidationSnapshot(),
      ]);
      if (willReadStateIsFailClosed(willState)) return { kind: "will-unreadable" };
      const records =
        willState.status === "readable" || willState.status === "partially-unreadable" ? willState.records : [];
      const plan = records.some((r) => r.status === "active") ? prepareDeliveryWillPlan(records, pool) : null;
      const view = plan ? memoryPoolDeliveryView(pool, plan) : pool;
      const todayJst = getJstTodayDateString();
      const memoryItems = extractUpcomingSchedule(view, todayJst, {
        limit: 200,
        ...(plan ? { excludeMemory: (memory: MemoryObject) => explicitSearchMemoryBlocked(memory, plan) } : {}),
      });
      // メモ由来の決定的導出。削除 overlay・overlay 破損（fail-closed）・
      // 意思遮断に当たる行は出さない。
      const blockedMemoryIds = new Set(
        plan ? pool.filter((memory) => explicitSearchMemoryBlocked(memory, plan)).map((memory) => memory.id) : []
      );
      const derivedNoteItems =
        gate.overlay === null
          ? []
          : (sources ?? [])
              .filter((source) => {
                const entry = applicableOverlayEntry(gate.overlay, gate.vaultId, source.id);
                if (entry?.kind === "deleted") return false;
                // 世代交代 overlay：別端末の新世代が未反映でローカル本文が旧世代なら、
                // 旧本文から予定を導出しない（recentNotes と同じ扱い）。
                if (entry?.kind === "superseded" && noteContentHash(source.content) !== entry.capturedHash) return false;
                return true;
              })
              .flatMap((source) => deriveNoteScheduleItems(source, todayJst));
      // 記録単位の意思遮断は由来 Memory の provenance で照合し、決定的導出で迂回しない。
      const noteItems = filterWillBlockedNoteScheduleItems(
        derivedNoteItems,
        pool,
        blockedMemoryIds,
        plan?.topic.recordIds ?? new Set()
      ).filter(
                (item) =>
                  !plan ||
                  !explicitSearchMemoryBlocked(
                    { id: item.memoryId, summary: item.summary, content: item.line } as MemoryObject,
                    plan
                  )
              );
      const dismissed = parseScheduleDismissals(
        typeof localStorage === "undefined" ? null : localStorage.getItem(SCHEDULE_DISMISSED_STORAGE_KEY)
      );
      const allItems = mergeScheduleItems(memoryItems, noteItems, 200);
      return {
        kind: "ready",
        allItems,
        vaultId: gate.vaultId,
        items: filterDismissedScheduleItems(allItems, dismissed, gate.vaultId),
      };
    })
      .then((loaded) => {
        if (!cancelled) setState(loaded);
      })
      .catch((error) => {
        if (!cancelled) {
          console.error("Failed to load schedule", error);
          setState({ kind: "load-failed" });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [captureActivityVersion]);

  const visibleItems =
    state.kind === "ready"
      ? state.items.filter((item) => !optimisticallyDismissed.has(item.identity ?? item.memoryId)).slice(0, SCHEDULE_LIST_MAX)
      : [];

  return (
    <section className="wa-schedule flex flex-col gap-2" data-testid="home-menu-schedule">
      <p className="wa-schedule-heading text-sm text-stone-500 dark:text-stone-400">これからの予定</p>
      {state.kind === "will-unreadable" && (
        <p data-testid="home-menu-schedule-will-unreadable" className="text-xs text-stone-400 dark:text-stone-500">
          意思の記録が読み取れないため、予定を表示していません。
        </p>
      )}
      {state.kind === "load-failed" && (
        <p data-testid="home-menu-schedule-load-failed" className="text-xs text-stone-400 dark:text-stone-500">
          予定を読み込めませんでした。開き直すと再び読み込みます。
        </p>
      )}
      {dismissError && (
        <p role="alert" className="text-xs text-red-600 dark:text-red-400">
          予定から外せませんでした。もう一度お試しください。
        </p>
      )}
      {state.kind === "ready" && visibleItems.length === 0 && (
        <>
          <p className="wa-hide text-xs text-stone-400 dark:text-stone-500">これからの予定はありません。会話や「書き留める」で話した約束が、ここに日付順に並びます。</p>
          <p className="wa-only wa-schedule-empty">これからの予定はありません。</p>
        </>
      )}
      {state.kind === "ready" &&
        visibleItems.map((item) => (
          <p key={item.identity ?? item.memoryId} className="wa-schedule-row flex items-center gap-2 text-sm text-stone-700 dark:text-stone-300">
            <span className="wa-schedule-date shrink-0 text-stone-400 dark:text-stone-500">{scheduleDateLabel(item, today)}</span>
            <span className="flex-1">{scheduleDisplaySummary(item, today)}</span>
            <button
              type="button"
              aria-label={`${item.summary}を予定から外す`}
              title="予定から外す（メモや記録は消えません）"
              className="-my-2 flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-lg leading-none text-stone-400 hover:text-stone-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-stone-400 dark:text-stone-500 dark:hover:text-stone-200"
              onClick={() => {
                if (!window.confirm(`「${item.summary}」を予定から外しますか？\nメモや記録は消えません。`)) return;
                const optimisticKey = item.identity ?? item.memoryId;
                setDismissError(false);
                setOptimisticallyDismissed((current) => new Set(current).add(optimisticKey));
                try {
                  const dismissals = parseScheduleDismissals(localStorage.getItem(SCHEDULE_DISMISSED_STORAGE_KEY));
                  const dismissal = scheduleDismissalForItem(item, state.allItems, state.vaultId);
                  const next = [...dismissals.filter((d) => !(d.vaultId === dismissal.vaultId && d.identity === dismissal.identity)), dismissal].slice(-200);
                  localStorage.setItem(SCHEDULE_DISMISSED_STORAGE_KEY, JSON.stringify(next));
                } catch (error) {
                  console.error("Failed to dismiss schedule item", error);
                  setOptimisticallyDismissed((current) => {
                    const next = new Set(current);
                    next.delete(optimisticKey);
                    return next;
                  });
                  setDismissError(true);
                }
              }}
            >
              ×
            </button>
          </p>
        ))}
    </section>
  );
}
