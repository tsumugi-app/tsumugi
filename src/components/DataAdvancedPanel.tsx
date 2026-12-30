"use client";

import { useCallback, useEffect, useState } from "react";
import {
  clearCorruptIntentMarkers, deleteConversationByUser, deleteMemoryByUser, inspectIntentMarkers,
  listOutboxNeedingAttention, listTombstones, loadVaultHandle, retryOutboxEntry,
  type AttentionEntry, type Tombstone,
} from "@/lib/db";
import { confirmAcceptOutboxDivergence, confirmRemoveOrphanOutboxEntry } from "@/lib/vaultAttentionRecord";
import { allowBack, checkNoteDeletionMarkerInVault, findRecordInVault, isSourceCascadeTombstone, keepVaultCopy, purgeDecision, purgeEligibleTombstones, recordKindLabel, tombstoneKindLabel, verifyTombstone } from "@/lib/dataLifecycle";
import { getVaultBackend } from "@/lib/vault";
import { isRecoveryBlockingNormalWrites } from "@/lib/vaultRecoveryJournal";
import { previewVaultDeletion, previewVaultDeletionRepair, confirmVaultDeletion, retryVaultDeletion, type VaultDeletionPlan } from "@/lib/vaultDeletion";

/**
 * 詳細な管理（上級者向け・通常は閉じている）。同期が止まった項目の解決と、削除済みの記録（復活防止）の個別操作。通常の削除は DataReviewPanel の一本化された流れで行う。
 * 元の説明：データの管理（/data）。ユーザー自身が、記憶・会話を削除し、同期が止まった項目（保留・競合）を解決し、削除済みの記録の後始末をする画面。
 * ChatScreen・Capture・Connect・起動処理は一切動かさない（この画面だけで完結）。何も自動では削除しない：すべてボタン操作（二段階確認つき）。
 * Vaultの削除は対象一覧を確認した後の別操作。失敗した操作は削除済み一覧から再試行する。
 */
const REASONS: Record<string, string> = {
  "vault-identity-mismatch": "保存先が、この端末が使っていた保存先と別のものに見えます",
  "canonical-record-missing": "同期する対象の記録が、この端末にありません",
};
const reasonText = (e: AttentionEntry) =>
  e.status === "pending" ? `同期を${e.attempts}回試しましたが、完了していません` : (e.heldReason && REASONS[e.heldReason]) || "保存先のファイルと内容が食い違っているなどの理由で、同期を止めています";
const tail = (id: string) => id.slice(-6);

// Presentation only (no behaviour): one tap-sized button style, one card style, one section style. One column on phones, wider from `sm`.
const BTN = "inline-flex min-h-10 items-center justify-center rounded-md border border-stone-300 px-3 py-1.5 text-sm hover:bg-stone-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-stone-600 dark:hover:bg-stone-800";
const BTN_DANGER = "inline-flex min-h-10 items-center justify-center rounded-md border border-red-700 px-3 py-1.5 text-sm text-red-700 hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-red-400 dark:text-red-300 dark:hover:bg-red-950";
const CARD = "flex flex-col gap-2 rounded-lg border border-stone-300 bg-white/60 p-3 dark:border-stone-700 dark:bg-stone-900/40";
const SECTION = "flex flex-col gap-3 rounded-xl border border-stone-200 p-4 dark:border-stone-700";
const CONFIRM = "flex flex-col gap-3 rounded-md border border-red-300 bg-red-50 p-3 text-sm dark:border-red-800 dark:bg-red-950/40";
const ACTIONS = "grid grid-cols-2 gap-2 sm:flex sm:flex-wrap";
const TEXT = "min-w-0 flex-1 break-words [overflow-wrap:anywhere]";

export default function DataAdvancedPanel({ refreshKey, onChanged }: { refreshKey: number; onChanged: () => void }) {
  const [attention, setAttention] = useState<AttentionEntry[]>([]);
  const [tombstones, setTombstones] = useState<Tombstone[]>([]);
  const [blocked, setBlocked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [deletionPlan, setDeletionPlan] = useState<VaultDeletionPlan | null>(null);
  const [editorsStopped, setEditorsStopped] = useState(false);
  const [corruptMarkers, setCorruptMarkers] = useState<{ key: string; label: string; rawPreview: string }[]>([]);

  const load = useCallback(async () => {
    try {
      setBlocked(await isRecoveryBlockingNormalWrites());
      setAttention(await listOutboxNeedingAttention());
      setCorruptMarkers(await inspectIntentMarkers());
      setTombstones(await listTombstones());
    } catch (e) { setMessage("読み込めませんでした: " + ((e as Error)?.name ?? "error")); }
  }, []);
  useEffect(() => { void Promise.resolve().then(load); }, [load, refreshKey]);

  async function act(fn: () => Promise<string>) {
    if (busy) return;
    setBusy(true); setMessage(null); setConfirming(null);
    try { setMessage(await fn()); } catch (e) { const n = (e as Error)?.name ?? "error"; setMessage(n === "RecoveryPendingError" ? "メンテナンス中、または復旧が必要な状態のため、今はできません。" : n === "TombstonedRecordError" ? "削除済みの記録のため、できません。" : (/journal-world-mismatch/.test((e as Error)?.message ?? "") ? "保存先に接続し直したため、そのまま再試行はできません。何も変更していません。「保存先の削除対象を確認…」から、内容を確認して再開してください。" : "完了していません。接続・権限・ファイルの変更を確認し、対象を再確認してから再試行してください: " + ((e as Error)?.message ?? n))); }
    finally { setBusy(false); await load(); onChanged(); }
  }
  async function vaultRoot(mode: "read" | "readwrite" = "read"): Promise<FileSystemDirectoryHandle | null> {
    // the app's own (origin-private) storage is the Vault on devices without a folder picker: its root is not a stored handle
    if (getVaultBackend() === "opfs") { try { return await navigator.storage.getDirectory(); } catch { return null; } }
    const h = await loadVaultHandle();
    if (!h) return null;
    const p = (await (h as unknown as { requestPermission?: (o: { mode: string }) => Promise<string> }).requestPermission?.({ mode })) ?? "granted";
    return p === "granted" ? h : null;
  }

  const now = new Date().toISOString();

  return (
    <div className="flex flex-col gap-6 text-sm text-stone-700 dark:text-stone-200">
      {blocked && <p role="alert" className="rounded border border-amber-400 px-3 py-2 text-amber-700">メンテナンス中、または復旧が必要な状態のため、削除と解決はできません。</p>}
      {message && <p role="status" className="rounded border border-stone-300 px-3 py-2">{message}</p>}
      {deletionPlan && <section role="region" aria-label="保存先の削除確認" className="flex flex-col gap-3 rounded-xl border border-red-500 p-4">
        <p>次のファイルから対象の記録を削除し、履歴・索引も更新します。取り消せません。同じファイルの別の記憶は残します。</p>
        <ul className="flex flex-col gap-1 text-xs">{deletionPlan.edits.map((e) => <li key={e.path} className="break-all">{e.path}（{e.after === null ? "ファイルを削除" : "対象箇所を更新"}）</li>)}</ul>
        {deletionPlan.repairOf && <>
          <p role="alert">中断した変更を、前回確定した削除結果に修復します。中断後の追加編集は失われる可能性があります。各ファイルの現在の内容と修復後の内容を確認してください。</p>
          {deletionPlan.edits.filter((e) => e.before !== e.after).map((e) => <details key={e.path}>
            <summary>{e.path} の内容を確認</summary>
            <p>現在の内容</p><pre className="max-h-60 overflow-auto whitespace-pre-wrap">{e.before ?? "（ファイルなし）"}</pre>
            <p>修復後の内容</p><pre className="max-h-60 overflow-auto whitespace-pre-wrap">{e.after ?? "（ファイルを削除）"}</pre>
          </details>)}
        </>}
        <p>対象 {deletionPlan.ids.length} 件。復旧用アーカイブや外部バックアップは残ります。復活を防ぐ記録は保持します。</p>
        <label className="flex items-start gap-2 text-sm"><input type="checkbox" className="mt-1 size-4 shrink-0" checked={editorsStopped} onChange={(e) => setEditorsStopped(e.target.checked)} /> 内容を確認し、他のアプリ・端末で、この保存先の編集と同期を停止しました</label>
        <div className="flex flex-col gap-2 sm:flex-row">
          <button disabled={busy || blocked || !editorsStopped} className={BTN_DANGER} onClick={() => void act(async () => {
            const plan = deletionPlan; setDeletionPlan(null);
            const root = await vaultRoot("readwrite"); if (!root) return "書き込みの許可が必要です。まだ保存先から削除していません。";
            await confirmVaultDeletion(root, plan); return "保存先の削除と履歴・索引の更新が完了しました。";
          })}>保存先からも完全に削除する</button>
          <button disabled={busy} className={BTN} onClick={() => setDeletionPlan(null)}>取り消す</button>
        </div>
      </section>}

      <section aria-labelledby="attention-h" className={SECTION}>
        <h2 id="attention-h" className="text-base font-medium">確認が必要な項目 ({attention.length})</h2>
        {attention.length === 0 && <p className="text-xs text-stone-500">同期が止まっている項目はありません。</p>}
        <ul className="flex flex-col gap-3">
          {attention.map((e) => (
            <li key={e.id} className={CARD}>
              <p>{recordKindLabel(e.recordType, e.sourceType)} …{tail(e.recordId)}：{reasonText(e)}</p>
              <p className="text-xs text-stone-500">{e.recordExists ? "この端末には記録があります。" : "この端末に記録がありません。"}{e.tombstoned ? " 削除済みとして記録されています。" : ""}</p>
              <div className={ACTIONS}>
                {e.recordExists && <button disabled={busy || blocked} className={BTN} onClick={() => void act(async () => ((await retryOutboxEntry(e.id)) === "retried" ? "もう一度同期を試す状態にしました。" : "項目が見つかりませんでした。"))}>再試行</button>}
                {e.recordExists && <button disabled={busy || blocked} className={BTN} onClick={() => void act(async () => {
                  const root = await vaultRoot();
                  if (!root) return "保存先（Vault）を読めないため、この操作はできません。保存先に記録があることを確認できないと、同期を終了できません。";
                  if ((await findRecordInVault(root, e.recordId)) !== "present") return "保存先に、この記録のコピーが見つかりません。このまま同期を終了すると、この端末の記録が保存先に残らなくなるため、できません。「もう一度試す」を使ってください。";
                  const r = e.recordUpdatedAt === null ? "changed" : await confirmAcceptOutboxDivergence(e.id, e.updatedAt, e.recordUpdatedAt);
                  return r === "accepted" ? "この端末と保存先をそのままにして、同期を終了しました。" : r === "detached-write-in-flight" ? "保存中の書き込みがまだ終わっていないため、いまは確定できません。何も変更していません。記録自体は端末に残っています。少し待って、もう一度確認してください。終わらない場合は、他のタブでTsumugiを開いていればそちらも閉じてから、アプリを開き直して、もう一度確認してください。開き直す前に書き込みが保存先へ届いている場合も、届いていない場合もあります。届いていない記録は保存待ちや要確認として残るため、開き直した後の表示で確認してください。" : r === "changed" ? "確認している間に、この項目が更新されました。もう一度内容を確認してください。" : "できませんでした。";
                })}>両方そのままにする</button>}
                {e.recordExists && e.recordType !== "source" && confirming !== `del:${e.id}` && <button disabled={busy || blocked} className={BTN} onClick={() => setConfirming(`del:${e.id}`)}>この端末から削除…</button>}
                {e.recordExists && confirming === `del:${e.id}` && (<>
                  <span className="col-span-2 text-red-700 dark:text-red-300">本当に削除しますか？</span>
                  <button disabled={busy || blocked} className={BTN_DANGER} onClick={() => void act(async () => {
                    const r = e.recordType === "conversation" ? await deleteConversationByUser(e.recordId) : await deleteMemoryByUser(e.recordId);
                    return r.status === "deleted" ? "削除しました。" : "見つかりませんでした。";
                  })}>削除する</button>
                  <button className={BTN} onClick={() => setConfirming(null)}>やめる</button>
                </>)}
                {!e.recordExists && <button disabled={busy || blocked} className={BTN} onClick={() => void act(async () => { const r = await confirmRemoveOrphanOutboxEntry(e.id, { tombstone: true, seenOutboxUpdatedAt: e.updatedAt }); return r === "removed" ? "削除済みとして整理しました。保存先に残っていても、この端末には戻りません。" : r === "detached-write-in-flight" ? "保存中の書き込みがまだ終わっていないため、いまは整理できません。何も変更していません。少し待って、もう一度確認してください。終わらない場合は、他のタブでTsumugiを開いていればそちらも閉じてから、アプリを開き直して、もう一度確認してください。開き直す前に書き込みが保存先へ届いている場合も、届いていない場合もあります。届いていない記録は保存待ちや要確認として残るため、開き直した後の表示で確認してください。" : "できませんでした。"; })}>削除済みとして整理</button>}
                {!e.recordExists && <button disabled={busy || blocked} className={BTN} onClick={() => void act(async () => { const r = await confirmRemoveOrphanOutboxEntry(e.id, { seenOutboxUpdatedAt: e.updatedAt }); return r === "removed" ? "この項目だけを整理しました。" : r === "detached-write-in-flight" ? "保存中の書き込みがまだ終わっていないため、いまは整理できません。何も変更していません。少し待って、もう一度確認してください。終わらない場合は、他のタブでTsumugiを開いていればそちらも閉じてから、アプリを開き直して、もう一度確認してください。開き直す前に書き込みが保存先へ届いている場合も、届いていない場合もあります。届いていない記録は保存待ちや要確認として残るため、開き直した後の表示で確認してください。" : "できませんでした。"; })}>この項目だけ整理</button>}
              </div>
            </li>
          ))}
        </ul>
      </section>

      {corruptMarkers.length > 0 && <section aria-labelledby="intent-marker-h" className={SECTION}>
        <h2 id="intent-marker-h" className="text-base font-medium">読み取れない印 ({corruptMarkers.length})</h2>
        <p className="text-xs text-stone-500">保存をやめた・そのままにした記録の印を読み取れないため、その意思を確認できません。自動保存は止めたままにしています。記録自体は端末に残っています。中身を確認して、読み取れない印だけを消せます。消すと、止めていた自動保存が再開する場合があります。</p>
        {corruptMarkers.map((m) => (
          <div key={m.key} className={CARD}>
            <p>{m.label}</p>
            <details><summary>中身を確認</summary><pre className="max-h-40 overflow-auto whitespace-pre-wrap text-xs">{m.rawPreview}</pre></details>
          </div>
        ))}
        {confirming !== "clear-corrupt-markers" && <button disabled={busy || blocked} className={BTN} onClick={() => setConfirming("clear-corrupt-markers")}>読み取れない印だけを消す…</button>}
        {confirming === "clear-corrupt-markers" && <div className={CONFIRM}>
          <p>読み取れない印だけを消します。記録と保存先は変更しません。消した後は、印で止めていた自動保存が再開する場合があります。</p>
          <div className={ACTIONS}>
            <button disabled={busy || blocked} className={BTN_DANGER} onClick={() => void act(async () => { const cleared = await clearCorruptIntentMarkers(); return cleared.length > 0 ? "読み取れない印を消しました。もう一度確認してください。" : "読み取れない印はもうありませんでした。"; })}>消す</button>
            <button className={BTN} onClick={() => setConfirming(null)}>やめる</button>
          </div>
        </div>}
      </section>}

      <section aria-labelledby="tomb-h" className={SECTION}>
        <h2 id="tomb-h" className="text-base font-medium">削除済みの記録 ({tombstones.length})</h2>
        <p className="text-xs text-stone-500">削除した記録は、保存先に残っていても、勝手にこの端末へ戻りません。保存先も削除した場合、この復活防止の記録は自動では整理しません。</p>
        <ul className="flex flex-col gap-2">
          {tombstones.map((t) => {
            const d = purgeDecision(t, now, undefined, tombstones);
            const sourceCascade = isSourceCascadeTombstone(t, tombstones);
            const parent = t.physicalDeletionParent ? tombstones.find((x) => x.id === t.physicalDeletionParent && (x.kind === "conversation" || x.kind === "source")) : undefined;
            return (
              <li key={`${t.kind}:${t.id}`} className={CARD}>
                <p>{tombstoneKindLabel(t)} …{tail(t.id)}（{t.deletedAt.slice(0, 10)}に削除）：{t.vault === "absent" ? "保存先にも見つかりません" : t.vault === "kept" ? "保存先のコピーを残す設定です" : "保存先にコピーが残っている可能性があります"}</p>
                <div className={ACTIONS}>
                  <button disabled={busy || blocked || !!t.physicalDeletionParent} className={BTN} onClick={() => void act(async () => {
                    const root = await vaultRoot(); if (!root) return "保存先の読み取りの許可が必要です。";
                    const plan = await previewVaultDeletion(root, t); setEditorsStopped(false); setDeletionPlan(plan);
                    return "削除対象を確認してください。まだ保存先のファイルは変更していません。";
                  })}>保存先の削除対象を確認…</button>
                  {t.physicalDeletionParent && <p className="col-span-2 text-xs">{parent ? tombstoneKindLabel(parent) : "親の記録"} …{tail(t.physicalDeletionParent)} の削除と一緒に処理します。その項目から再試行してください。</p>}
                  {t.physicalDeletion === "pending" && !t.physicalDeletionParent && <>
                    <span role="alert" className="col-span-2 text-red-700 dark:text-red-300">保存先の削除は未完了です。復活防止の記録を保持しています。</span>
                    <button disabled={busy || blocked} className={BTN} onClick={() => void act(async () => {
                      const root = await vaultRoot("readwrite"); if (!root) return "書き込みの許可が必要です。";
                      await retryVaultDeletion(root, t); return "保存先の削除と履歴・索引の更新が完了しました。";
                    })}>確定済みの削除を再試行</button>
                    <button disabled={busy || blocked} className={BTN} onClick={() => void act(async () => {
                      const root = await vaultRoot(); if (!root) return "保存先の読み取りの許可が必要です。";
                      setDeletionPlan(await previewVaultDeletionRepair(root, t)); setEditorsStopped(false);
                      return "現在の内容と修復後の内容を確認してください。まだファイルは変更していません。";
                    })}>中断した変更を確認して修復…</button>
                  </>}
                  <button disabled={busy} className={BTN} onClick={() => void act(async () => {
                    const root = await vaultRoot();
                    if (!root) return "保存先を確認できませんでした（接続と読み取りの許可が必要です）。";
                    if (t.kind === "source" && t.cascade === true) {
                      const marker = await checkNoteDeletionMarkerInVault(root, t.id);
                      return marker === "marker" ? "削除マーカーが残っています（本文はありません）"
                        : marker === "body" ? "保存先に本文が残っています。「削除を続ける」で削除マーカーへ戻せます。"
                        : marker === "absent" ? "保存先にも見つかりませんでした。"
                        : "保存先を確認できませんでした。";
                    }
                    const p = await verifyTombstone(root, t.kind, t.id);
                    return p === "absent" ? "保存先にも見つかりませんでした。" : p === "present" ? "保存先にファイルが残っています。「保存先の削除対象を確認…」で確認できます。" : "保存先を確認できませんでした。";
                  })}>保存先を確認</button>
                  {!sourceCascade && t.vault !== "kept" && <button disabled={busy || t.physicalDeletion === "pending"} className={BTN} onClick={() => void act(async () => ((await keepVaultCopy(t, undefined, tombstones)) ? "保存先のコピーを残す設定にしました。" : "別の画面で状態が変わりました。もう一度確認してください。"))}>保存先のコピーは残す</button>}
                  {!sourceCascade && <button disabled={busy || t.physicalDeletion === "pending"} className={BTN} onClick={() => void act(async () => {
                    const r = await allowBack(t);
                    return r === "parent-guard" ? "この記憶は、親の記録と一緒に削除されたため、先にその記録の削除保護を解除する必要があります。「削除済みの記録」の親の項目で「戻せるようにする」を押してください。まだ何も変更していません。"
                      : r ? "この記録を、保存先から戻せるようにしました（記録そのものは、戻すまで復元されません）。" : "別の画面で状態が変わりました。もう一度確認してください。";
                  })}>戻せるようにする</button>}
                  {d.purgeable && <button disabled={busy} className={BTN} onClick={() => void act(async () => {
                    const root = await vaultRoot();
                    if (!root) return "保存先を確認できないため、整理できません（接続と読み取りの許可が必要です）。";
                    const n = (await purgeEligibleTombstones(root)).length;
                    return n > 0 ? `${n} 件を整理しました。` : "保存先にコピーが戻っていないか確認しましたが、整理できる記録はありませんでした。";
                  })}>整理する</button>}
                </div>
              </li>
            );
          })}
        </ul>
      </section>
    </div>
  );
}
