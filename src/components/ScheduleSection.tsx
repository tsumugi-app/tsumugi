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
 */
import { useEffect, useState, useSyncExternalStore } from "react";
import { getJstTodayDateString } from "@/lib/jstDate";
import { noteCaptureActivityVersion, subscribeNoteCaptureActivity } from "@/lib/noteCapture";
import { loadUsableMemoryPool } from "@/lib/noteMemoryPool";
import { loadProfileWillState } from "@/lib/profileWillDevice";
import { extractUpcomingSchedule, scheduleDateLabel, type ScheduleItem } from "@/lib/schedule";
import type { MemoryObject } from "@/lib/types";
import { withVaultWorldRead } from "@/lib/vaultWorldLock";
import { explicitSearchMemoryBlocked, memoryPoolDeliveryView, prepareDeliveryWillPlan, willReadStateIsFailClosed } from "@/lib/willDelivery";

export function ScheduleSection() {
  const [items, setItems] = useState<ScheduleItem[] | null>(null);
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
    void withVaultWorldRead(async () => {
      const [pool, willState] = await Promise.all([loadUsableMemoryPool(), loadProfileWillState()]);
      if (willReadStateIsFailClosed(willState)) return [];
      const records =
        willState.status === "readable" || willState.status === "partially-unreadable" ? willState.records : [];
      const plan = records.some((r) => r.status === "active") ? prepareDeliveryWillPlan(records, pool) : null;
      const view = plan ? memoryPoolDeliveryView(pool, plan) : pool;
      return extractUpcomingSchedule(view, getJstTodayDateString(), {
        ...(plan ? { excludeMemory: (memory: MemoryObject) => explicitSearchMemoryBlocked(memory, plan) } : {}),
      });
    })
      .then((loaded) => {
        if (!cancelled) setItems(loaded);
      })
      .catch((error) => {
        if (!cancelled) {
          console.error("Failed to load schedule", error);
          setItems([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [captureActivityVersion]);

  return (
    <section className="flex flex-col gap-2" data-testid="home-menu-schedule">
      <p className="text-sm text-stone-500 dark:text-stone-400">これからの予定</p>
      {items !== null && items.length === 0 && (
        <p className="text-xs text-stone-400 dark:text-stone-500">これからの予定はありません。会話や「書き留める」で話した約束が、ここに日付順に並びます。</p>
      )}
      {items?.map((item) => (
        <p key={item.memoryId} className="flex gap-3 text-sm text-stone-700 dark:text-stone-300">
          <span className="shrink-0 text-stone-400 dark:text-stone-500">{scheduleDateLabel(item, today)}</span>
          <span>{item.summary}</span>
        </p>
      ))}
    </section>
  );
}
