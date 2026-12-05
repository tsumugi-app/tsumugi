"use client";

import { autoRepairOutcomeView, type AutoRepairOutcome } from "@/lib/vaultAutoRepair";
import type { VaultBackend } from "@/lib/vault";
import type { LocalOnlyUiStatus, VaultRestoreUiStatus, VaultStatus } from "./ChatScreen";
import { VaultKeptVersions } from "./VaultConflictSection";

/**
 * 詳細な管理（Issue #70 案B）。通常の設定画面から移した「解決済みの記録」「過去の実行結果」
 * 「能動的な管理操作」を置く場所。役割分離：通常の設定画面は現在の保存状態を確認する場所、
 * ここは必要に応じてデータを確認・管理する場所。
 *
 * 表示の移設だけであり、書き込みの判断・実行は従来どおりChatScreen側のhandlerが行う
 * （このコンポーネントは書き込み関数を持たない）。開閉状態はChatScreenが持ち、
 * 設定画面の上に重なって開き、閉じると設定に戻る。
 *
 * - 保管している版：競合の解決時に退避した版の一覧（0件のときは「ありません」と明示する）。
 * - 実行結果：修復・競合解決の結果。通常の設定画面では再チェック完了までの一時表示で、
 *   ここではこのアプリを開いている間（セッション中）残る。保存はしない（履歴ストアは持たない）。
 * - 保存先の記録を端末へ追加（追加専用復元）と、保存先にない記録の追加（逆方向）：
 *   どちらも「確認する（何も書き込まない）→ 明示の実行」の2段構えで、文言・条件は移設前と同じ。
 */
export function VaultManagementPanel({
  onClose,
  vaultStatus,
  vaultHandle,
  vaultBackend,
  vaultActionsDisabled = false,
  vaultRestoreStatus,
  onRunVaultRestoreDryRun,
  onExecuteVaultRestore,
  localOnlyStatus,
  onRunLocalOnlyDryRun,
  onToggleLocalOnlyExcluded,
  onExecuteAppendLocal,
  autoRepairOutcome = null,
  conflictResult = null,
}: {
  onClose: () => void;
  vaultStatus: VaultStatus;
  vaultHandle: FileSystemDirectoryHandle | null;
  vaultBackend: VaultBackend | null;
  vaultActionsDisabled?: boolean;
  vaultRestoreStatus: VaultRestoreUiStatus;
  onRunVaultRestoreDryRun: () => void;
  onExecuteVaultRestore: () => void;
  localOnlyStatus: LocalOnlyUiStatus;
  onRunLocalOnlyDryRun: () => void;
  onToggleLocalOnlyExcluded: (key: string) => void;
  onExecuteAppendLocal: () => void;
  /** 直前の「修復する」の結果（ChatScreen側で保持）。 */
  autoRepairOutcome?: AutoRepairOutcome | null;
  /** 直前の競合解決の結果テキストと、その結果が生じた時刻（ChatScreen側で保持）。 */
  conflictResult?: { text: string; at: number } | null;
}) {
  return (
    <div data-testid="vault-management-panel" className="flex h-dvh flex-col bg-[var(--background)] text-[var(--foreground)]">
      <div className="mx-auto flex w-full max-w-md shrink-0 items-center justify-between px-5 pt-8 pb-4">
        <p className="text-lg text-stone-800 dark:text-stone-100">詳細な管理</p>
        <button
          type="button"
          onClick={onClose}
          data-testid="vault-management-close"
          className="rounded-full border border-black/10 px-4 py-1.5 text-sm text-stone-600 transition hover:bg-black/5 dark:border-white/15 dark:text-stone-300 dark:hover:bg-white/10"
        >
          閉じる
        </button>
      </div>
      <div className="flex-1 overflow-y-auto px-5 pb-8">
        <div className="mx-auto flex w-full max-w-md flex-col gap-6">
          <p className="text-xs leading-relaxed text-stone-500 dark:text-stone-400">
            保存先の詳しい管理を行います。ここにある記録は、通常の設定画面では表示していないものです。ここに表示するかどうかで、記録そのものが変わることはありません。
          </p>

          {vaultHandle && (
            <VaultKeptVersions root={vaultHandle} refreshKey={conflictResult?.at ?? 0} showEmptyState />
          )}

          {(autoRepairOutcome || conflictResult) && (
            <div className="flex flex-col gap-2">
              <span className="text-sm text-stone-500 dark:text-stone-400">実行結果</span>
              <span className="text-[11px] text-stone-400 dark:text-stone-500">このアプリを開いている間の実行結果です。</span>
              {autoRepairOutcome && (() => {
                const view = autoRepairOutcomeView(autoRepairOutcome, vaultBackend);
                return (
                  <div
                    data-testid="vault-management-repair-outcome"
                    data-clean={view.clean ? "true" : "false"}
                    className="flex flex-col gap-1 rounded-xl bg-stone-50/80 px-3 py-2 text-xs text-stone-600 dark:bg-white/5 dark:text-stone-300"
                  >
                    <span className="text-sm">{view.headline}</span>
                    {view.lines.map((line) => (
                      <span key={line}>{line}</span>
                    ))}
                    {view.warning && (
                      <span role="alert" className="text-amber-700 dark:text-amber-400">
                        {view.warning}
                      </span>
                    )}
                  </div>
                );
              })()}
              {conflictResult && (
                <span
                  role="status"
                  data-testid="vault-management-conflict-outcome"
                  className="rounded-xl bg-stone-50/80 px-3 py-2 text-xs text-stone-600 dark:bg-white/5 dark:text-stone-300"
                >
                  {conflictResult.text}
                </span>
              )}
            </div>
          )}
          {/*
            保存先の記録を端末へ追加（追加専用復元）。保存先にあり、この端末に無い記録だけを
            追加する。この端末にある記録・保存先のファイルは変更しない。「確認する」は何も
            書き込まず件数を表示するだけで、「端末へ追加する」を押した場合だけ書き込む。
          */}
          {vaultStatus === "connected" && vaultHandle && (
            <div className="flex flex-col gap-2 border-t border-black/5 pt-4 dark:border-white/10">
              <div className="flex items-center justify-between gap-4">
                <div className="flex flex-col gap-0.5">
                  <span className="text-sm text-stone-600 dark:text-stone-300">保存先の記録を端末へ追加</span>
                  <span className="text-[11px] text-stone-400 dark:text-stone-500">
                    保存先にあり、この端末に無い記録だけを追加します。この端末にある記録は変更しません。
                  </span>
                </div>
                <button
                  onClick={onRunVaultRestoreDryRun}
                  disabled={vaultActionsDisabled || vaultRestoreStatus.kind === "scanning" || vaultRestoreStatus.kind === "restoring"}
                  className="shrink-0 rounded-full border border-stone-400/60 px-3 py-1 text-xs text-stone-700 transition hover:bg-stone-900/5 disabled:opacity-50 dark:border-stone-500/60 dark:text-stone-200 dark:hover:bg-white/5"
                >
                  {vaultRestoreStatus.kind === "scanning" ? "確認中…" : "確認する"}
                </button>
              </div>

              {vaultRestoreStatus.kind === "dry-run" && (
                <div className="flex flex-col gap-2 rounded-xl bg-amber-50/60 px-3 py-2 text-xs text-stone-700 dark:bg-amber-950/20 dark:text-stone-300">
                  <span>
                    追加予定：記憶 {vaultRestoreStatus.counts.memoriesToAdd}件・会話 {vaultRestoreStatus.counts.conversationsToAdd}件・素材{" "}
                    {vaultRestoreStatus.counts.sourcesToAdd}件
                  </span>
                  <span className="text-stone-500 dark:text-stone-400">
                    この端末に既にあるためスキップ：記憶 {vaultRestoreStatus.counts.existingSkipped.memories}件・会話{" "}
                    {vaultRestoreStatus.counts.existingSkipped.conversations}件・素材 {vaultRestoreStatus.counts.existingSkipped.sources}件
                  </span>
                  <span className="text-stone-500 dark:text-stone-400">
                    重複を整理：記憶 {vaultRestoreStatus.counts.duplicatesResolved.memories}件・会話{" "}
                    {vaultRestoreStatus.counts.duplicatesResolved.conversations}件・素材 {vaultRestoreStatus.counts.duplicatesResolved.sources}件
                    {vaultRestoreStatus.counts.unreadableFiles > 0 ? `／読み込めなかったファイル ${vaultRestoreStatus.counts.unreadableFiles}件` : ""}
                  </span>
                  {vaultRestoreStatus.counts.memoriesToAdd + vaultRestoreStatus.counts.conversationsToAdd + vaultRestoreStatus.counts.sourcesToAdd > 0 ? (
                    <button
                      onClick={onExecuteVaultRestore}
                      disabled={vaultActionsDisabled}
                      className="self-start rounded-full border border-stone-400/60 px-3 py-1 text-xs text-stone-700 transition hover:bg-stone-900/5 disabled:opacity-50 dark:border-stone-500/60 dark:text-stone-200 dark:hover:bg-white/5"
                    >
                      端末へ追加する
                    </button>
                  ) : (
                    <span>追加が必要な記録はありません。</span>
                  )}
                </div>
              )}

              {vaultRestoreStatus.kind === "restoring" && (
                <div className="rounded-xl bg-amber-50/60 px-3 py-2 text-xs text-stone-700 dark:bg-amber-950/20 dark:text-stone-300">追加しています…</div>
              )}

              {vaultRestoreStatus.kind === "done" && (
                <div className="rounded-xl bg-stone-100 px-3 py-2 text-xs text-stone-600 dark:bg-stone-900 dark:text-stone-400">
                  {vaultRestoreStatus.interrupted ? "追加を途中で中断しました。" : "端末へ追加しました。"}
                  記憶 {vaultRestoreStatus.inserted.memories}件・会話 {vaultRestoreStatus.inserted.conversations}件・素材{" "}
                  {vaultRestoreStatus.inserted.sources}件
                  {vaultRestoreStatus.skippedExisting > 0 ? `（既にあったため ${vaultRestoreStatus.skippedExisting}件はスキップ）` : ""}
                </div>
              )}

              {vaultRestoreStatus.kind === "error" && (
                <div className="flex items-center justify-between gap-4 rounded-xl bg-red-50/60 px-3 py-2 text-xs text-red-600 dark:bg-red-950/20 dark:text-red-400">
                  <span>{vaultRestoreStatus.message}</span>
                  <button
                    onClick={onRunVaultRestoreDryRun}
                    disabled={vaultActionsDisabled}
                    className="shrink-0 rounded-full border border-red-400/60 px-3 py-1 text-xs text-red-600 transition hover:bg-red-900/5 disabled:opacity-50 dark:border-red-500/60 dark:text-red-400 dark:hover:bg-white/5"
                  >
                    もう一度確認する
                  </button>
                </div>
              )}
            </div>
          )}

          {/*
            保存先にない記録の追加（この端末 → 保存先。IndexedDB → Vault）。「保存先の記録を端末へ追加」
            （保存先 → この端末）とは逆方向。この端末にあって、保存先には無い記録（保存先の設定前に作られた
            記録など）を、確認した上で保存先へ追加する。「確認する」は何も書き込まず、「保存先に追加する」を
            押した場合だけ書き込む。追加できない記録（確認が必要な記録）は、理由を表示する（今回は解決までは
            行わない）。
          */}
          {vaultStatus === "connected" && vaultHandle && (
            <div className="flex flex-col gap-2 border-t border-black/5 pt-4 dark:border-white/10">
              <div className="flex items-center justify-between gap-4">
                <div className="flex flex-col gap-0.5">
                  <span className="text-sm text-stone-600 dark:text-stone-300">保存先にない記録の追加</span>
                  <span className="text-[11px] text-stone-400 dark:text-stone-500">
                    この端末にあって、保存先にない記録を、保存先へ追加します（「保存先の記録を端末へ追加」とは逆方向です）。
                  </span>
                </div>
                <button
                  onClick={onRunLocalOnlyDryRun}
                  disabled={vaultActionsDisabled || localOnlyStatus.kind === "scanning" || localOnlyStatus.kind === "executing"}
                  className="shrink-0 rounded-full border border-stone-400/60 px-3 py-1 text-xs text-stone-700 transition hover:bg-stone-900/5 disabled:opacity-50 dark:border-stone-500/60 dark:text-stone-200 dark:hover:bg-white/5"
                >
                  {localOnlyStatus.kind === "scanning" ? "確認中…" : "確認する"}
                </button>
              </div>

              {localOnlyStatus.kind === "plan" && (
                <div className="flex flex-col gap-2 rounded-xl bg-amber-50/60 px-3 py-2 text-xs text-stone-700 dark:bg-amber-950/20 dark:text-stone-300">
                  {localOnlyStatus.plan.adoptable.length > 0 && (
                    <>
                      <span>
                        この端末に、保存先にない記録が{localOnlyStatus.plan.adoptable.length}件あります
                        （{[
                          localOnlyStatus.plan.counts.conversations > 0 ? `会話${localOnlyStatus.plan.counts.conversations}件` : null,
                          localOnlyStatus.plan.counts.memories > 0 ? `記憶${localOnlyStatus.plan.counts.memories}件` : null,
                          localOnlyStatus.plan.counts.sources > 0 ? `素材${localOnlyStatus.plan.counts.sources}件` : null,
                        ]
                          .filter((part): part is string => part !== null)
                          .join("・")}）
                      </span>
                      <span className="text-stone-500 dark:text-stone-400">
                        保存先を設定する前に作成された記録などです。元の日時のまま、保存先に追加します。
                      </span>
                      <details className="text-stone-600 dark:text-stone-300">
                        <summary className="cursor-pointer">内容を確認</summary>
                        <div className="mt-2 flex flex-col gap-3">
                          {localOnlyStatus.plan.adoptable.map((item) => (
                            <div key={item.record.key} className="flex flex-col gap-1">
                              <label className="flex items-start gap-2">
                                <input
                                  type="checkbox"
                                  checked={!localOnlyStatus.excluded.includes(item.record.key)}
                                  onChange={() => onToggleLocalOnlyExcluded(item.record.key)}
                                  className="mt-0.5"
                                />
                                <span className="flex flex-col gap-0.5">
                                  <span>
                                    {item.record.day}　{item.record.title}
                                  </span>
                                  <span className="text-stone-500 dark:text-stone-400">
                                    作成 {item.record.createdAt.slice(0, 16).replace("T", " ")}（元の日時のまま追加）
                                  </span>
                                </span>
                              </label>
                              <div className="ml-6 flex flex-col gap-0.5 rounded-lg bg-white/60 px-2 py-1 text-stone-600 dark:bg-black/20 dark:text-stone-300">
                                {item.record.lines.map((line, i) => (
                                  <span key={i} className="break-words whitespace-pre-wrap">
                                    {line}
                                  </span>
                                ))}
                              </div>
                            </div>
                          ))}
                        </div>
                      </details>
                      <button
                        onClick={onExecuteAppendLocal}
                        disabled={
                          vaultActionsDisabled ||
                          localOnlyStatus.plan.adoptable.every((item) => localOnlyStatus.excluded.includes(item.record.key))
                        }
                        className="self-start rounded-full border border-stone-400/60 px-3 py-1 text-xs text-stone-700 transition hover:bg-stone-900/5 disabled:opacity-50 dark:border-stone-500/60 dark:text-stone-200 dark:hover:bg-white/5"
                      >
                        保存先に追加する
                        {localOnlyStatus.excluded.length > 0
                          ? `（${localOnlyStatus.plan.adoptable.length - localOnlyStatus.excluded.length}件）`
                          : ""}
                      </button>
                    </>
                  )}

                  {localOnlyStatus.plan.blocked.length > 0 && (
                    <details className="text-stone-700 dark:text-stone-300">
                      <summary className="cursor-pointer">確認が必要な記録が{localOnlyStatus.plan.blocked.length}件あります</summary>
                      <div className="mt-1 flex flex-col gap-1 text-stone-500 dark:text-stone-400">
                        {localOnlyStatus.plan.blocked.map((item) => (
                          <span key={item.record.key} className="break-all">
                            {item.record.day}　{item.record.title}：{item.block?.message}
                            {item.block?.detail ? `（${item.block.detail}）` : ""}
                          </span>
                        ))}
                        <span>これらは今回は追加せず、そのまま残します。</span>
                      </div>
                    </details>
                  )}

                  {localOnlyStatus.plan.items.length === 0 && <span>保存先にない記録はありません。</span>}
                </div>
              )}

              {localOnlyStatus.kind === "executing" && (
                <div className="rounded-xl bg-amber-50/60 px-3 py-2 text-xs text-stone-700 dark:bg-amber-950/20 dark:text-stone-300">追加しています…</div>
              )}

              {localOnlyStatus.kind === "done" && (
                <div className="flex flex-col gap-1 rounded-xl bg-stone-100 px-3 py-2 text-xs text-stone-600 dark:bg-stone-900 dark:text-stone-400">
                  <span>
                    {localOnlyStatus.result.status === "nothing-to-do"
                      ? "追加する記録はありませんでした。"
                      : localOnlyStatus.result.status === "interrupted"
                        ? "追加を途中で中断しました。もう一度「確認する」から実行すると、続きから完了できます。"
                        : localOnlyStatus.result.failedCount + localOnlyStatus.result.skippedCount > 0
                          ? `${localOnlyStatus.result.writtenCount}件を保存先に追加しました。追加できなかった記録があります。`
                          : `${localOnlyStatus.result.writtenCount}件を保存先に追加しました。`}
                  </span>
                  {localOnlyStatus.result.items
                    .filter((item) => item.outcome !== "written")
                    .map((item) => (
                      <span key={item.key} className="break-all text-red-600 dark:text-red-400">
                        {item.message}
                      </span>
                    ))}
                  {localOnlyStatus.result.remaining && localOnlyStatus.result.remaining.blocked > 0 && (
                    <span>確認が必要な記録が{localOnlyStatus.result.remaining.blocked}件あります（「確認する」で理由を確認できます）。</span>
                  )}
                  {localOnlyStatus.result.postChecks.length > 0 && (
                    <details>
                      <summary className="cursor-pointer">実行後の確認</summary>
                      <div className="mt-1 flex flex-col gap-0.5">
                        {localOnlyStatus.result.postChecks.map((check) => (
                          <span key={check.name} className="break-all">
                            {check.ok ? "OK" : "NG"}　{check.name}
                            {check.detail ? `（${check.detail}）` : ""}
                          </span>
                        ))}
                      </div>
                    </details>
                  )}
                </div>
              )}

              {localOnlyStatus.kind === "error" && (
                <div className="flex items-center justify-between gap-4 rounded-xl bg-red-50/60 px-3 py-2 text-xs text-red-600 dark:bg-red-950/20 dark:text-red-400">
                  <span>{localOnlyStatus.message}</span>
                  <button
                    onClick={onRunLocalOnlyDryRun}
                    disabled={vaultActionsDisabled}
                    className="shrink-0 rounded-full border border-red-400/60 px-3 py-1 text-xs text-red-600 transition hover:bg-red-900/5 disabled:opacity-50 dark:border-red-500/60 dark:text-red-400 dark:hover:bg-white/5"
                  >
                    もう一度確認する
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
