"use client";

import { useCallback, useState, type ReactNode } from "react";
import { APP_BUILD_ID } from "@/lib/recoveryBackgroundCheck";
import type { VaultBackend } from "@/lib/vault";
import { inspectAttentionDetail, type AttentionDetail } from "@/lib/vaultAttentionDetail";
import { AttentionFileError, resettleHeldAfterAttentionDeletion } from "@/lib/vaultAttentionFile";
import {
  attentionChildMemoriesText, attentionDeleteErrorClearsInspection,
  executeAttentionRecordDelete, executeAttentionRecordSaveExit, inspectAttentionRecordDelete,
  type AttentionRecordDeleteInspection, type AttentionRecordFileCandidate,
} from "@/lib/vaultAttentionRecord";
import { runProductionVaultAutoRepair, settleRequeuedSaves } from "@/lib/vaultAutoRepairRun";
import { checkVaultConsistency } from "@/lib/vaultConsistencyCheck";
import { attentionDetailExplanation, RECORD_TYPE_TEXT, REASON_TEXT, type AttentionDetailRef } from "@/lib/vaultRecoveryUserView";

/**
 * 保存先警告の1件ごとの特定表示。開いたときに実体を読み直し、日付・冒頭・何が起きているかを見せる。
 * 「この警告を消す方法を見る」を押したときだけ消す方法を調べ（開くたびの全走査を避ける）、
 * 内容を確認して本人が明示的に選んだときだけ消す。自動では絶対に消さない。
 */
const button = "shrink-0 rounded-full border border-stone-400/60 px-3 py-1 text-xs text-stone-700 transition hover:bg-stone-900/5 disabled:opacity-50 dark:border-stone-500/60 dark:text-stone-300 dark:hover:bg-white/10";
const buttonDanger = "shrink-0 rounded-full border border-red-700 px-3 py-1 text-xs text-red-700 transition hover:bg-red-50 disabled:opacity-50 dark:border-red-400 dark:text-red-300 dark:hover:bg-red-950";
const pre = "max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-stone-100/70 p-2 text-[11px] leading-relaxed dark:bg-black/20";

const refKey = (r: AttentionDetailRef) => `${r.recordType}:${r.recordId ?? r.path ?? ""}:${r.reason}`;
const formatSize = (size: number | null) => size === null ? "大きさ不明" : size < 1024 ? `${size}バイト` : `${(size / 1024).toFixed(1)}KB`;
const formatDate = (iso: string | null) => {
  if (!iso) return "日時は分かりません";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "日時は分かりません" : `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}ごろに書かれたもの`;
};

function errorText(error: unknown): string {
  const code = error instanceof AttentionFileError ? error.code : "";
  if (code.startsWith("content-changed") || code === "record-changed" || code === "changed") return "確認している間に内容が変わりました。何も消していません。もう一度「この警告を消す方法を見る」から確認してください。";
  if (code === "issue-gone") return "状態が変わりました。何も消していません。もう一度確認してください。";
  if (code === "save-in-progress" || code === "busy" || code === "locked") return "保存の途中です。何も消していません。少し待って、もう一度確認してください。";
  if (code === "permission-required") return "保存先への書き込みの許可が必要です。何も消していません。";
  if (code === "detached-write-in-flight" || code === "recovery-pending") return "保存中の書き込みがまだ終わっていないため、いまは消せません。何も消していません。記録自体は端末に残っています。少し待って、もう一度確認してください。終わらない場合は、他のタブでTsumugiを開いていればそちらも閉じてから、アプリを開き直して、もう一度確認してください。開き直す前に書き込みが保存先へ届いている場合も、届いていない場合もあります。届いていない記録は保存待ちや要確認として残るため、開き直した後の表示で確認してください。";
  if (code === "not-deletable" || code === "blocked") return "この警告は消せませんでした。何も消していません。もう一度確認してください。";
  if (code === "target-missing") return "対象のファイルが見つかりませんでした。何も消していません。もう一度確認してください。";
  if (code === "not-inspected" || code === "file-not-selected") return "確認が終わっていません。何も消していません。もう一度「この警告を消す方法を見る」から確認してください。";
  if (code === "orphan-cleanup-failed") return "痕跡は消しましたが、保存の記録を整理できませんでした。もう一度確認してください。";
  return "完了できませんでした。もう一度確認してください。";
}

/** 消す前の確認パネル（バックアップ案内＋明示チェック＋消す／やめる）。VaultAttentionFileSection と同型。 */
function ConfirmPanel({ lines, checkLabel, deleteLabel, busyLabel = "消しています…", busy, disabled, onDelete, onCancel }: {
  lines: ReactNode; checkLabel: string; deleteLabel: string; busyLabel?: string;
  busy: boolean; disabled: boolean; onDelete: () => void; onCancel: () => void;
}) {
  const [acknowledged, setAcknowledged] = useState(false);
  return (
    <div data-testid="vault-attention-record-delete-confirm" className="flex flex-col gap-2 rounded-md border border-red-300 bg-red-50 p-2.5 dark:border-red-800 dark:bg-red-950/40">
      {lines}
      <span>先に、下の「データ」にある「バックアップを作成」で端末の外へ書き出しておくと安心です。</span>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          data-testid="vault-attention-record-delete-backup"
          onClick={() => document.querySelector('[data-testid="vault-backup"]')?.scrollIntoView({ behavior: "smooth", block: "center" })}
          className={button}
        >
          バックアップの場所へ移動
        </button>
      </div>
      <label className="flex items-start gap-2">
        <input type="checkbox" data-testid="vault-attention-record-delete-acknowledge" className="mt-0.5 size-4 shrink-0" checked={acknowledged} onChange={(e) => setAcknowledged(e.target.checked)} />
        <span>{checkLabel}</span>
      </label>
      <div className="flex flex-wrap gap-2">
        <button type="button" data-testid="vault-attention-record-delete-execute" onClick={onDelete} disabled={disabled || busy || !acknowledged} className={buttonDanger}>
          {busy ? busyLabel : deleteLabel}
        </button>
        <button type="button" data-testid="vault-attention-record-delete-cancel" onClick={onCancel} disabled={busy} className={button}>
          やめる
        </button>
      </div>
    </div>
  );
}

function DetailItem({ root, backend, target, disabled, onChanged }: {
  root: FileSystemDirectoryHandle; backend: VaultBackend | null;
  target: AttentionDetailRef; disabled: boolean; onChanged: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState<AttentionDetail | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [inspection, setInspection] = useState<AttentionRecordDeleteInspection | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [deleteMessage, setDeleteMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    setDetail(null);
    setMessage(null);
    try { setDetail(await inspectAttentionDetail(root, target)); }
    catch (error) { console.error("[Tsumugi] attention detail: could not read the record", error); setMessage("内容を読み取れませんでした。何も変更していません。"); }
  }, [root, target]);

  async function inspectDelete() {
    if (busy) return;
    setBusy(true); setDeleteMessage(null); setConfirming(null);
    try { setInspection(await inspectAttentionRecordDelete(root, target)); }
    catch (error) {
      console.error("[Tsumugi] attention record delete: could not inspect", error);
      setInspection(null);
      setDeleteMessage("消す方法を確認できませんでした。何も変更していません。もう一度確認してください。");
    } finally { setBusy(false); }
  }

  async function remove(filePath?: string) {
    if (busy || !inspection?.action) return;
    const action = inspection.action;
    setBusy(true); setDeleteMessage(null);
    try {
      const result = await executeAttentionRecordDelete(root, target, inspection, filePath);
      setConfirming(null);
      if (action === "delete-device-record") {
        // 端末の記録そのものを消した場合は、保留の解消も自動修復もしない。再確認だけする
        const { report } = await checkVaultConsistency(root, () => false);
        setInspection(null);
        const outcome = result.outcome;
        setDeleteMessage(outcome && outcome.status !== "done"
          ? outcome.message
          : report.state === "clean"
            ? "この記録を端末と保存先から消しました。再確認したところ、問題はありません。"
            : "この記録を端末と保存先から消しました。残りの表示は、もう一度確認してください。");
        onChanged();
        return;
      }
      // 消えた保存先のコピーとの食い違いで保留になっていた保存は、端末の記録を書き戻す
      await resettleHeldAfterAttentionDeletion(root, result.targetIds);
      // 消した後に再確認する。削除の結果として新しく生じた「直せる」状態だけ、既存の「直す」を続けて表示を消す
      let { report } = await checkVaultConsistency(root, () => false);
      if (report.state === "attention" && report.repairTargets.length > 0 && !inspection.hadRepairTargets) {
        const outcome = await runProductionVaultAutoRepair({
          root, backend: backend ?? "unknown", build: APP_BUILD_ID, isCancelled: () => false,
        });
        if (outcome.after) report = outcome.after;
      }
      setInspection(null);
      const done = action === "delete-traces"
        ? (inspection.orphanEntryCleanup ? "痕跡と保存の記録を整理しました。" : "痕跡を消しました。")
        : "ファイルを消しました。";
      setDeleteMessage(report.state === "clean"
        ? `${done}再確認したところ、問題はありません。`
        : report.state === "attention" && report.repairTargets.length > 0
          ? `${done}端末に残っている記録は「直す」で保存先へ書き戻せます。`
          : `${done}残りの表示は、もう一度確認してください。`);
      onChanged();
    } catch (error) {
      // 確認材料が古くなった拒否では古い確認結果を捨て、「この警告を消す方法を見る」から
      // 再確認できるようにする（古い内容のまま繰り返し失敗して出口がなくなるのを防ぐ）
      if (attentionDeleteErrorClearsInspection(error)) { setInspection(null); setConfirming(null); }
      setDeleteMessage(errorText(error));
    } finally { setBusy(false); }
  }

  async function saveExit(kind: "retry-save" | "give-up-save") {
    if (busy || !inspection || target.recordId === undefined) return;
    setBusy(true); setDeleteMessage(null);
    try {
      const result = await executeAttentionRecordSaveExit(root, target, inspection, kind);
      setConfirming(null);
      if (kind === "retry-save" && result.result === "retried") {
        // その記録だけ通常の保存処理を1回流す（通常の保存と同じ確認をして書く）
        await settleRequeuedSaves(root, [{ recordType: result.entryType as never, recordId: target.recordId }]);
      }
      const { report } = await checkVaultConsistency(root, () => false);
      setInspection(null);
      if (kind === "give-up-save") {
        setDeleteMessage(report.state === "clean"
          ? "この記録の保存をやめました。記録は端末に残っています。再確認したところ、問題はありません。"
          : "この記録の保存をやめました。記録は端末に残っています。残りの表示は、もう一度確認してください。");
      } else if (result.result === "held") {
        setDeleteMessage("保存をやり直しましたが、まだ止められています。もう一度確認してください。");
      } else {
        setDeleteMessage(report.state === "clean"
          ? "保存をやり直しました。再確認したところ、問題はありません。"
          : "保存をやり直しました。残りの表示は、もう一度確認してください。");
      }
      onChanged();
    } catch (error) {
      if (attentionDeleteErrorClearsInspection(error)) { setInspection(null); setConfirming(null); }
      setDeleteMessage(errorText(error));
    } finally { setBusy(false); }
  }

  const date = detail?.date ?? target.date?.slice(0, 10);
  const blocker = inspection?.blocker ?? inspection?.deleteReview?.blocker ?? null;
  const review = inspection?.deleteReview;

  const fileCandidate = (candidate: AttentionRecordFileCandidate) => (
    <div key={candidate.path} data-testid="vault-attention-record-delete-file-candidate" className="flex flex-col gap-1.5 rounded-lg border border-stone-300/70 bg-white/60 p-2.5 dark:border-stone-600/60 dark:bg-stone-900/40">
      <span className="break-all font-medium">{candidate.path}</span>
      <span className="text-stone-500 dark:text-stone-400">{formatSize(candidate.size)}／{formatDate(candidate.modifiedAt)}</span>
      {candidate.excerpt
        ? <div className="flex flex-col gap-0.5"><span className="text-stone-500 dark:text-stone-400">冒頭</span><p className={pre}>{candidate.excerpt}</p></div>
        : <span className="text-stone-500 dark:text-stone-400">冒頭を表示できません。</span>}
      {candidate.readableRecords > 0
        ? <span>
            このファイルの中で読み取れた記録が{candidate.readableRecords}件あります。このファイルを消すと、その記録の保存先のコピーも一緒に消えます。
            {candidate.recordsOnDevice > 0
              ? `うち${candidate.recordsOnDevice}件はこの端末にも残っているため、消したあと自動で保存先へ書き直します。`
              : "この端末には残っていないため、消すと戻せません。"}
          </span>
        : <span>このファイルの中で読み取れた記録はありません。</span>}
      {candidate.sameContentAsOther && <span>他のファイルとまったく同じ内容です。</span>}
      {confirming !== candidate.path && (
        <div className="flex flex-wrap gap-2">
          <button type="button" data-testid="vault-attention-record-delete-file" onClick={() => setConfirming(candidate.path)} disabled={disabled || busy} className={button}>
            このファイルを消す…
          </button>
        </div>
      )}
      {confirming === candidate.path && inspection && (
        <ConfirmPanel
          key={candidate.path}
          lines={<>
            <span>{target.reason === "multiple-copies" ? "このファイルだけを消します。残すファイルはそのまま残ります。" : "このファイルだけを消します。"}</span>
            <span>{inspection.deviceRecordExists
              ? "保存先のコピーを消して、端末の記録から書き直します。"
              : "この記録は消えて戻せません。"}</span>
            {candidate.readableRecords > candidate.recordsOnDevice && inspection.deviceRecordExists && (
              <span>このファイルの中の記録のうち、端末に残っていないものは消えて戻せません。</span>
            )}
          </>}
          checkLabel="内容を確認しました。このファイルを消します。"
          deleteLabel="このファイルを消す"
          busy={busy} disabled={disabled}
          onDelete={() => void remove(candidate.path)}
          onCancel={() => setConfirming(null)}
        />
      )}
    </div>
  );

  return (
    <div data-testid="vault-attention-detail-item" className="flex flex-col gap-2 rounded-lg border border-stone-300/50 p-2 text-xs dark:border-stone-600/50">
      <div className="flex items-center justify-between gap-2">
        <span>{RECORD_TYPE_TEXT[target.recordType]}{date ? `（${date}）` : ""}：{REASON_TEXT[target.reason]}</span>
        <button className={button} data-testid="vault-attention-detail-open" disabled={disabled} onClick={() => { const next = !open; setOpen(next); if (next) void load(); }}>{open ? "閉じる" : "内容を見る"}</button>
      </div>
      {message && <span role="status" className="text-amber-700 dark:text-amber-400">{message}</span>}
      {open && !detail && !message && <span>読み込んでいます…</span>}
      {/* 詳細の読み取りに失敗しても、消す方法の確認には進めるようにする。
          壊れた記録こそ削除の対象なので、表示の失敗で出口を塞がない。 */}
      {open && (detail || message) && (
        <div className="flex flex-col gap-2">
          <span>{attentionDetailExplanation(target, { backend })}</span>
          {!detail && <span className="text-stone-500 dark:text-stone-400">この記録の内容は表示できませんでした。消すかどうかは、下の確認で範囲を見てから選べます。</span>}
          {detail && target.recordType !== "file" && (
            detail.deviceMissing
              ? <span className="text-stone-500 dark:text-stone-400">この端末には、この記録がありません。</span>
              : detail.deviceExcerpt
                ? <div className="flex flex-col gap-0.5"><span className="text-stone-500 dark:text-stone-400">この端末の記録の冒頭</span><p className={pre}>{detail.deviceExcerpt}</p></div>
                : <span className="text-stone-500 dark:text-stone-400">この端末の記録に、表示できる本文がありません。</span>
          )}
          {detail && (detail.vaultMissing
            ? <span className="text-stone-500 dark:text-stone-400">保存先に、この記録のファイルが見つかりません。</span>
            : detail.vaultUnreadable
              ? <span className="text-stone-500 dark:text-stone-400">保存先のファイルを読み取れませんでした。</span>
              : detail.vaultExcerpt
                ? <div className="flex flex-col gap-0.5"><span className="text-stone-500 dark:text-stone-400">保存先のファイルの冒頭</span><p className={pre}>{detail.vaultExcerpt}</p></div>
                : <span className="text-stone-500 dark:text-stone-400">保存先のファイルに、表示できる本文がありません。</span>)}
          {detail?.vaultPath && <span className="text-[11px] text-stone-400 dark:text-stone-500">保存先の場所：{detail.vaultPath}</span>}

          {!inspection && (
            <div className="flex flex-wrap gap-2">
              <button type="button" data-testid="vault-attention-record-delete-inspect" onClick={() => void inspectDelete()} disabled={disabled || busy} className={button}>
                {busy ? "確認しています…" : "この警告を消す方法を見る"}
              </button>
            </div>
          )}
          {inspection && inspection.action === null && !inspection.canRetrySave && !inspection.canGiveUpSave && !inspection.reselectVault && (
            <span data-testid="vault-attention-record-delete-not-deletable" className="text-stone-500 dark:text-stone-400">
              {inspection.notDeletableReason ?? "この警告は、今のバージョンでは画面から消すことができません。データは変更せず、そのまま残しています。"}
            </span>
          )}
          {inspection?.reselectVault && (
            <span data-testid="vault-attention-record-reselect-vault" className="text-stone-500 dark:text-stone-400">
              {backend === "opfs"
                ? "この端末では保存先を選び直す先が無いため、ここでは直せません。この記録は端末にだけ残っています。先に「バックアップを作成」で書き出しておくと安心です。"
                : "上の「保存先」の「変更する」から、前に使っていた保存先を選び直してください。選び直すまでは、この記録は端末にだけ残ります。"}
            </span>
          )}
          {inspection?.canRetrySave && (
            <div data-testid="vault-attention-record-retry-save" className="flex flex-col gap-1.5">
              <span>通常の保存をやり直すことができます。保存先の状態によっては、また止められる場合があります。</span>
              <div className="flex flex-wrap gap-2">
                <button type="button" data-testid="vault-attention-record-retry-save-execute" onClick={() => void saveExit("retry-save")} disabled={disabled || busy} className={button}>
                  {busy ? "保存をやり直しています…" : "保存をやり直す"}
                </button>
              </div>
            </div>
          )}
          {inspection?.canGiveUpSave && (
            <div data-testid="vault-attention-record-give-up-save" className="flex flex-col gap-1.5">
              <span>この記録の保存をやめて、警告を消すこともできます。記録自体は端末に残りますが、この版は保存先へ保存されません。記録を書き換えると、保存が再開します。</span>
              {confirming !== "give-up-save" && (
                <div className="flex flex-wrap gap-2">
                  <button type="button" data-testid="vault-attention-record-give-up-save-open" onClick={() => setConfirming("give-up-save")} disabled={disabled || busy} className={button}>
                    この記録の保存をやめて、警告を消す…
                  </button>
                </div>
              )}
              {confirming === "give-up-save" && (
                <ConfirmPanel
                  key="give-up-save"
                  lines={<span>この記録の保存をやめて、警告を消します。記録自体は端末に残りますが、この版は保存先へ保存されません。保存先のファイルは変更しません。記録を書き換えると、保存が再開します。</span>}
                  checkLabel="内容を確認しました。この記録の保存をやめます。"
                  deleteLabel="この記録の保存をやめて、警告を消す"
                  busyLabel="保存をやめています…"
                  busy={busy} disabled={disabled}
                  onDelete={() => void saveExit("give-up-save")}
                  onCancel={() => setConfirming(null)}
                />
              )}
            </div>
          )}
          {inspection?.action === "delete-vault-file" && (inspection.files.length > 0
            ? inspection.files.map(fileCandidate)
            : <span data-testid="vault-attention-record-delete-not-deletable" className="text-stone-500 dark:text-stone-400">消せるファイルが見つかりませんでした。データは変更せず、そのまま残しています。もう一度確認してください。</span>)}
          {inspection?.action === "delete-traces" && (
            <div data-testid="vault-attention-record-delete-traces" className="flex flex-col gap-1.5">
              <span>{inspection.deviceRecordExists
                ? "痕跡だけを消して、端末の記録を保存先へ書き直すことができます。本体のファイルは存在しないので、消すことで失うものはありません。端末の記録は残ります。"
                : "痕跡だけを消すことができます。本体のファイルは存在しないので、消すことで失うものはありません。"}</span>
              {confirming !== "traces" && (
                <div className="flex flex-wrap gap-2">
                  <button type="button" data-testid="vault-attention-record-delete-traces-open" onClick={() => setConfirming("traces")} disabled={disabled || busy} className={button}>
                    痕跡だけを消す…
                  </button>
                </div>
              )}
              {confirming === "traces" && (
                <ConfirmPanel
                  key="traces"
                  lines={<span>{inspection.deviceRecordExists
                    ? "痕跡だけを消して、端末の記録を保存先へ書き直します。本体のファイルは存在しないので、消すことで失うものはありません。端末の記録は残ります。"
                    : "痕跡だけを消します。本体のファイルは存在しないので、消すことで失うものはありません。"}</span>}
                  checkLabel="内容を確認しました。痕跡だけを消します。"
                  deleteLabel="痕跡だけを消す"
                  busy={busy} disabled={disabled}
                  onDelete={() => void remove()}
                  onCancel={() => setConfirming(null)}
                />
              )}
            </div>
          )}
          {inspection?.action === "delete-device-record" && (
            <div data-testid="vault-attention-record-delete-device-record" className="flex flex-col gap-1.5">
              {blocker
                ? <span data-testid="vault-attention-record-delete-blocker" className="text-stone-500 dark:text-stone-400">{blocker}</span>
                : <>
                    <span>この記録を端末と保存先から消すことができます。保存先のコピーも一緒に消えます。消すと戻せません。</span>
                    {review && attentionChildMemoriesText(review) && <span>{attentionChildMemoriesText(review)}</span>}
                    {review && review.linkedMemories > 0 && <span>つながっている記録が{review.linkedMemories}件あります。</span>}
                    {review && review.files.length > 0 && (
                      <span className="break-all text-stone-500 dark:text-stone-400">消えるファイル：{review.files.join("、")}</span>
                    )}
                    {confirming !== "device-record" && (
                      <div className="flex flex-wrap gap-2">
                        <button type="button" data-testid="vault-attention-record-delete-device-record-open" onClick={() => setConfirming("device-record")} disabled={disabled || busy} className={button}>
                          この記録を端末と保存先から消す…
                        </button>
                      </div>
                    )}
                    {confirming === "device-record" && (
                      <ConfirmPanel
                        key="device-record"
                        lines={<>
                          <span>この記録を端末と保存先から消します。保存先のコピーも一緒に消えます。消すと戻せません。</span>
                          {review && attentionChildMemoriesText(review) && <span>{attentionChildMemoriesText(review)}</span>}
                          {review && review.linkedMemories > 0 && <span>つながっている記録が{review.linkedMemories}件あります。</span>}
                          {review && review.files.length > 0 && (
                            <span className="break-all">消えるファイル：{review.files.join("、")}</span>
                          )}
                        </>}
                        checkLabel={detail?.deviceExcerpt || detail?.vaultExcerpt
                          ? "内容を確認しました。この記録を端末と保存先から消します。"
                          : "内容は表示できませんでしたが、消える範囲を確認しました。この記録を端末と保存先から消します。"}
                        deleteLabel="この記録を端末と保存先から消す"
                        busy={busy} disabled={disabled}
                        onDelete={() => void remove()}
                        onCancel={() => setConfirming(null)}
                      />
                    )}
                  </>}
            </div>
          )}
          {deleteMessage && <span role="status" data-testid="vault-attention-record-delete-message">{deleteMessage}</span>}
        </div>
      )}
    </div>
  );
}

export default function VaultAttentionDetailSection({ root, backend, refs, disabled, onChanged }: {
  root: FileSystemDirectoryHandle; backend: VaultBackend | null;
  refs: AttentionDetailRef[]; disabled: boolean; onChanged: () => void;
}) {
  if (refs.length === 0) return null;
  return (
    <div data-testid="vault-attention-detail" className="flex flex-col gap-2">
      {refs.map((ref) => <DetailItem key={refKey(ref)} root={root} backend={backend} target={ref} disabled={disabled} onChanged={onChanged} />)}
    </div>
  );
}
