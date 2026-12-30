"use client";

import { useState } from "react";
import { APP_BUILD_ID } from "@/lib/recoveryBackgroundCheck";
import type { VaultBackend } from "@/lib/vault";
import {
  AttentionFileError, deleteAttentionFile, inspectAttentionFiles, resettleHeldAfterAttentionDeletion,
  type AttentionFileCandidate, type AttentionFileInspection,
} from "@/lib/vaultAttentionFile";
import { runProductionVaultAutoRepair } from "@/lib/vaultAutoRepairRun";
import { checkVaultConsistency } from "@/lib/vaultConsistencyCheck";

/**
 * 「要確認」のうち、保存先のファイルの形式を読み取れないものへのクリア経路
 * （オーナー判断 2026-12-21）。内容を見て、本人が明示的に選んだときだけ、そのファイル
 * 1件を削除する。自動では絶対に削除しない。削除後は再確認し、端末に記録が残っていて
 * 「直す」で書き戻せる状態になっていたら、既存の自動修復を続けて走らせて表示を消す。
 */
const BTN = "shrink-0 rounded-full border border-stone-400/60 px-3 py-1 text-xs text-stone-700 transition hover:bg-stone-900/5 disabled:opacity-50 dark:border-stone-500/60 dark:text-stone-300";
const BTN_DANGER = "shrink-0 rounded-full border border-red-700 px-3 py-1 text-xs text-red-700 transition hover:bg-red-50 disabled:opacity-50 dark:border-red-400 dark:text-red-300 dark:hover:bg-red-950";

const formatSize = (size: number | null) => size === null ? "大きさ不明" : size < 1024 ? `${size}バイト` : `${(size / 1024).toFixed(1)}KB`;
const formatDate = (iso: string | null) => {
  if (!iso) return "日時は分かりません";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "日時は分かりません" : `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}ごろに書かれたもの`;
};

/**
 * 管理ファイル削除の案内（F2合成検証の実測に合わせる）。history月ファイルは
 * 「消しても作り直せる」とは言い切れない：作り直せるのはこの端末にある記録の日だけで、
 * 同じ日に複数の記録がある日と、この端末に無い記録の日は自動では戻らない。
 */
function managementFileNote(path: string): string | null {
  if (/^\.tsumugi\/history\/\d{4}-\d{2}\.json$/.test(path)) {
    return "これは、その月の履歴の目次です。削除するとその月の目次が消えます（記録自体は消えません）。削除のあと「直す」で、この端末にある記録から目次を作り直せますが、同じ日に複数の記録がある日や、この端末に無い記録の日は自動では戻りません。";
  }
  if (path === ".tsumugi/history-meta.json") {
    return "これは、履歴の集計です。削除しても記録や月の目次は消えず、集計は残っている月の目次から作り直せます。";
  }
  if (path === ".tsumugi/index.json") {
    return "これは、記録の場所の目次です。削除しても記録自体は消えません。この端末にある記録の分は作り直せますが、この端末に無い記録の分は戻りません。";
  }
  return null;
}

function errorText(error: unknown): string {
  const code = error instanceof AttentionFileError ? error.code : "";
  if (code.startsWith("content-changed")) return "確認している間にファイルが変わりました。何も削除していません。もう一度「内容を見る」から確認してください。";
  if (code === "issue-gone") return "状態が変わりました。何も削除していません。もう一度確認してください。";
  if (code === "save-in-progress") return "保存の途中です。何も削除していません。少し待って、もう一度確認してください。";
  if (code === "permission-required") return "保存先への書き込みの許可が必要です。何も削除していません。";
  if (code === "detached-write-in-flight" || code === "recovery-pending") return "保存中の書き込みがまだ終わっていないため、いまは削除できません。何も削除していません。記録自体は端末に残っています。少し待って、もう一度確認してください。終わらない場合は、他のタブでTsumugiを開いていればそちらも閉じてから、アプリを開き直して、もう一度確認してください。開き直す前に書き込みが保存先へ届いている場合も、届いていない場合もあります。届いていない記録は保存待ちや要確認として残るため、開き直した後の表示で確認してください。";
  return "削除を完了できませんでした。もう一度確認してください。";
}

export default function VaultAttentionFileSection({ root, backend, disabled, onChanged }: {
  root: FileSystemDirectoryHandle;
  backend: VaultBackend | null;
  disabled: boolean;
  onChanged: () => void;
}) {
  const [inspection, setInspection] = useState<AttentionFileInspection | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  async function inspect() {
    if (busy) return;
    setBusy(true); setMessage(null); setConfirming(null); setAcknowledged(false);
    try {
      const result = await inspectAttentionFiles(root, backend);
      setInspection(result);
      if (!result.candidates.length) setMessage("読み取れないファイルは見つかりませんでした。もう一度確認してください。");
    } catch {
      setMessage("内容を確認できませんでした。もう一度確認してください。");
    } finally { setBusy(false); }
  }

  async function remove(candidate: AttentionFileCandidate) {
    if (busy || !inspection) return;
    setBusy(true); setMessage(null);
    try {
      const hadRepairTargets = inspection.report.repairTargets.length > 0;
      const deleted = await deleteAttentionFile(root, candidate);
      // 消えた保存先のコピーとの食い違いで保留になっていた保存は、端末の記録を書き戻す
      await resettleHeldAfterAttentionDeletion(root, deleted.targetIds);
      setConfirming(null); setAcknowledged(false);
      // 削除後に再確認する。端末に記録が残っていて書き戻せる状態（削除の結果として
      // 新しく生じた「直せる」状態）なら、既存の「直す」を続けて表示を消す。
      let { report } = await checkVaultConsistency(root, () => false);
      if (report.state === "attention" && report.repairTargets.length > 0 && !hadRepairTargets) {
        const outcome = await runProductionVaultAutoRepair({
          root, backend: backend ?? "unknown", build: APP_BUILD_ID, isCancelled: () => false,
        });
        if (outcome.after) report = outcome.after;
      }
      setInspection(null);
      setMessage(report.state === "clean"
        ? "ファイルを削除しました。再確認したところ、問題はありません。"
        : report.state === "attention" && report.repairTargets.length > 0
          ? "ファイルを削除しました。端末に残っている記録は「直す」で保存先へ書き戻せます。"
          : "ファイルを削除しました。残りの表示は、もう一度確認してください。");
      onChanged();
    } catch (error) {
      setMessage(errorText(error));
    } finally { setBusy(false); }
  }

  return (
    <div data-testid="vault-attention-file" className="flex flex-col gap-2 text-xs">
      {!inspection && (
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={() => void inspect()} disabled={disabled || busy} className={BTN}>
            {busy ? "確認しています…" : "内容を見る"}
          </button>
          <span className="text-stone-500 dark:text-stone-400">読み取れないファイルの中身を確認して、削除して表示を消すこともできます。</span>
        </div>
      )}
      {inspection && inspection.candidates.map((candidate) => (
        <div key={candidate.path} className="flex flex-col gap-1.5 rounded-lg border border-stone-300/70 bg-white/60 p-2.5 dark:border-stone-600/60 dark:bg-stone-900/40">
          <span className="break-all font-medium">{candidate.path}</span>
          <span>{candidate.reason}</span>
          {managementFileNote(candidate.path) && <span>{managementFileNote(candidate.path)}</span>}
          <span className="text-stone-500 dark:text-stone-400">{formatSize(candidate.size)}／{formatDate(candidate.modifiedAt)}</span>
          {candidate.readableRecords > 0 && (
            <span>
              このファイルの中で読み取れた記録が{candidate.readableRecords}件あります。削除すると、その記録の保存先のコピーも一緒に消えます。
              {candidate.recordsOnDevice > 0
                ? `うち${candidate.recordsOnDevice}件はこの端末にも残っているため、削除のあと自動で保存先へ書き戻します。`
                : "この端末には残っていないため、削除すると戻せません。"}
            </span>
          )}
          {candidate.preview !== null && (
            <details>
              <summary className="cursor-pointer">中身の冒頭を見る</summary>
              <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-all rounded bg-stone-100 p-2 text-[11px] dark:bg-stone-800">{candidate.preview}</pre>
            </details>
          )}
          {candidate.deletable && confirming !== candidate.path && (
            <div className="flex flex-wrap gap-2">
              <button type="button" onClick={() => { setConfirming(candidate.path); setAcknowledged(false); }} disabled={disabled || busy} className={BTN}>
                削除して表示を消す…
              </button>
            </div>
          )}
          {candidate.deletable && confirming === candidate.path && (
            <div className="flex flex-col gap-2 rounded-md border border-red-300 bg-red-50 p-2.5 dark:border-red-800 dark:bg-red-950/40">
              <span>このファイルだけを削除します。削除すると戻せません。先に、下の「データ」にある「バックアップを作成」で端末の外へ書き出しておくと安心です。</span>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => document.querySelector('[data-testid="vault-backup"]')?.scrollIntoView({ behavior: "smooth", block: "center" })}
                  className={BTN}
                >
                  バックアップの場所へ移動
                </button>
              </div>
              <label className="flex items-start gap-2">
                <input type="checkbox" className="mt-0.5 size-4 shrink-0" checked={acknowledged} onChange={(e) => setAcknowledged(e.target.checked)} />
                <span>内容を確認しました。このファイルを削除します。</span>
              </label>
              <div className="flex flex-wrap gap-2">
                <button type="button" onClick={() => void remove(candidate)} disabled={disabled || busy || !acknowledged} className={BTN_DANGER}>
                  {busy ? "削除しています…" : "このファイルを削除する"}
                </button>
                <button type="button" onClick={() => { setConfirming(null); setAcknowledged(false); }} disabled={busy} className={BTN}>
                  やめる
                </button>
              </div>
            </div>
          )}
          {!candidate.deletable && candidate.notDeletableReason && (
            <span className="text-stone-500 dark:text-stone-400">{candidate.notDeletableReason}</span>
          )}
        </div>
      ))}
      {message && <span role="status">{message}</span>}
    </div>
  );
}
