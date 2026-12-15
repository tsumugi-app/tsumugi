"use client";

/**
 * メモ削除の確認ダイアログ（入り口再編・単位4-2）。一覧・エディタの削除導線と、
 * 本文を空にした既存メモを閉じようとしたときの1段確認（オーナー判断7）で共用する。
 *
 * 文言は保証範囲と一致させる：対象はこの端末と、いま接続している保存先にある分。
 * 件数が確定できないときは不正確な件数を出さず、「ここから生まれた記憶も削除
 * されます」とだけ伝える。ほかの記録から生まれた記憶は削除されない。
 * 削除操作で保管版・バックアップは新たに作らない（既存の削除計画経路のみ）。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { getTombstone } from "@/lib/db";
import {
  continueDelete, executeNoteDelete, explainDeletionError, finishContinuedDelete, prepareNoteDelete, resolveVaultAccess,
  type ContinueReview, type NoteDeleteReview, type VaultAccess,
} from "@/lib/deleteFlow";
import { getVaultBackend } from "@/lib/vault";

const BTN = "inline-flex min-h-10 items-center justify-center rounded-full border border-stone-300/70 px-4 py-2 text-sm text-stone-600 transition hover:bg-stone-900/5 disabled:cursor-not-allowed disabled:opacity-50 dark:border-stone-600/70 dark:text-stone-300 dark:hover:bg-white/10";
const BTN_DANGER = "inline-flex min-h-10 items-center justify-center rounded-full bg-red-700 px-4 py-2 text-sm text-white transition hover:bg-red-800 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-red-600";

type Step =
  | { s: "loading" }
  | { s: "review"; review: NoteDeleteReview }
  | { s: "continue-review"; review: ContinueReview }
  | { s: "running" }
  | { s: "done"; text: string }
  | { s: "incomplete"; message: string }
  | { s: "refused"; message: string };

export interface DeleteNoteDialogProps {
  noteId: string;
  /** 本文を空にした既存メモを閉じようとしたときの確認（選択肢は「削除する／編集を続ける」） */
  emptied?: boolean;
  /** changed=true はこの端末の削除が確定した（保存先の分が未完了でも true） */
  onClose: (result: { changed: boolean }) => void;
}

export default function DeleteNoteDialog({ noteId, emptied = false, onClose }: DeleteNoteDialogProps) {
  const [step, setStep] = useState<Step>({ s: "loading" });
  const [editorsStopped, setEditorsStopped] = useState(false);
  const [access, setAccess] = useState<VaultAccess>({ kind: "none" });
  const changed = useRef(false);
  const working = useRef(false);
  const needsEditorsStopped = getVaultBackend() !== "opfs";

  const prepare = useCallback(async () => {
    setStep({ s: "loading" });
    try {
      const resolved = await resolveVaultAccess();
      setAccess(resolved);
      setStep({ s: "review", review: await prepareNoteDelete(noteId, resolved) });
    } catch (e) {
      setStep({ s: "refused", message: explainDeletionError(e) });
    }
  }, [noteId]);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const resolved = await resolveVaultAccess();
        const review = await prepareNoteDelete(noteId, resolved);
        if (alive) { setAccess(resolved); setStep({ s: "review", review }); }
      } catch (e) {
        if (alive) setStep({ s: "refused", message: explainDeletionError(e) });
      }
    })();
    return () => { alive = false; };
  }, [noteId]);

  async function runDelete(review: NoteDeleteReview) {
    if (working.current) return;
    working.current = true;
    setStep({ s: "running" });
    try {
      const outcome = await executeNoteDelete(review, access);
      if (outcome.status === "done") {
        changed.current = true;
        setStep({
          s: "done",
          text: outcome.vault === "deleted"
            ? "この端末と保存先から、メモとここから生まれた記憶を削除しました。"
            : "この端末のメモと、ここから生まれた記憶を削除しました。保存先に接続したときに、保存先にある分も削除を続けます。",
        });
      } else if (outcome.status === "incomplete") {
        changed.current = true;
        setStep({ s: "incomplete", message: outcome.message });
      } else {
        setStep({ s: "refused", message: outcome.message });
      }
    } catch (e) {
      setStep({ s: "incomplete", message: explainDeletionError(e) });
    } finally {
      working.current = false;
    }
  }

  async function startContinue() {
    setStep({ s: "loading" });
    try {
      let resolved = access;
      if (resolved.kind !== "ready") { resolved = await resolveVaultAccess(); setAccess(resolved); }
      const tombstone = await getTombstone("source", noteId);
      if (!tombstone) throw new Error("deletion-intent-changed");
      setEditorsStopped(false);
      setStep({ s: "continue-review", review: await continueDelete(tombstone, resolved) });
    } catch (e) {
      setStep({ s: "incomplete", message: explainDeletionError(e) });
    }
  }

  async function runContinue(review: ContinueReview) {
    if (working.current) return;
    working.current = true;
    setStep({ s: "running" });
    try {
      const outcome = await finishContinuedDelete(access, review);
      if (outcome.status === "done") {
        changed.current = true;
        setStep({ s: "done", text: "保存先の分も含めて、削除を完了しました。" });
      } else if (outcome.status === "incomplete") {
        setStep({ s: "incomplete", message: outcome.message });
      } else {
        setStep({ s: "refused", message: outcome.message });
      }
    } catch (e) {
      setStep({ s: "incomplete", message: explainDeletionError(e) });
    } finally {
      working.current = false;
    }
  }

  const close = () => onClose({ changed: changed.current });
  const busy = step.s === "loading" || step.s === "running";
  const title = step.s === "done" ? "削除しました"
    : step.s === "incomplete" ? "削除を完了できませんでした"
    : emptied ? "本文を空にしました"
    : "このメモを削除しますか？";
  const cancelLabel = emptied ? "編集を続ける" : "キャンセル";

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 sm:items-center" onClick={() => { if (!busy) close(); }}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="delete-note-dialog-title"
        data-testid="note-delete-dialog"
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[90vh] w-full max-w-md flex-col gap-3 overflow-y-auto rounded-t-3xl bg-[var(--background)] p-5 text-stone-700 shadow-xl sm:rounded-3xl dark:text-stone-200"
      >
        <h2 id="delete-note-dialog-title" className="text-base font-medium text-stone-800 dark:text-stone-100">{title}</h2>

        {step.s === "loading" && <p role="status" className="text-sm text-stone-500">確認しています…</p>}
        {step.s === "running" && <p role="status" className="text-sm text-stone-500">削除しています。このままお待ちください…</p>}
        {step.s === "refused" && <p role="alert" className="text-sm text-red-700 dark:text-red-300">{step.message}</p>}
        {step.s === "incomplete" && (
          <>
            <p role="alert" className="text-sm">{step.message}</p>
            <p className="text-xs text-stone-500">この端末では削除が確定していて、削除した内容が戻ることはありません。</p>
          </>
        )}
        {step.s === "done" && <p role="status" className="text-sm">{step.text}</p>}

        {step.s === "review" && (() => {
          const r = step.review;
          if (r.blocker) {
            return (
              <>
                <p role="alert" className="text-sm text-red-700 dark:text-red-300">{r.blocker}</p>
                <button className={BTN} onClick={close}>閉じる</button>
              </>
            );
          }
          return (
            <>
              <p className="text-sm">
                {emptied ? "このメモを削除しますか？" : ""}
                {r.memoryCount !== null
                  ? `このメモと、ここから生まれた記憶 ${r.memoryCount} 件を削除します。`
                  : "ここから生まれた記憶も削除されます。"}
                ほかの記録から生まれた記憶は削除されません。
              </p>
              <p className="text-xs leading-relaxed text-stone-500">
                {r.plan
                  ? "この端末と、いま接続している保存先にある分が対象です。"
                  : access.kind === "ready"
                    ? "保存先の分を確認できなかったため、まずこの端末の分を削除し、保存先の分はあとで続けます。"
                    : "この端末にある分を削除します。保存先にある分は、次に接続したときに削除を続けます。"}
                削除は取り消せません。過去に作ったバックアップなど、この端末と保存先の外にあるコピーは対象になりません。
              </p>
              {r.plan && (r.files.length > 0 || r.metadataFiles > 0) && (
                <details className="text-xs text-stone-500">
                  <summary className="cursor-pointer">変更される保存先のファイル（{r.files.length} 件{r.metadataFiles > 0 ? `・索引や履歴 ${r.metadataFiles} 件` : ""}）</summary>
                  <ul className="mt-1 flex flex-col gap-1">{r.files.map((f) => <li key={f} className="break-all">{f}</li>)}</ul>
                </details>
              )}
              {r.plan && needsEditorsStopped && (
                <label className="flex items-start gap-2 text-xs">
                  <input type="checkbox" className="mt-0.5 size-4 shrink-0" checked={editorsStopped} onChange={(e) => setEditorsStopped(e.target.checked)} />
                  <span>Obsidianなど、他のアプリや端末でこの保存先を開いている場合は、閉じました。</span>
                </label>
              )}
              <div className="grid grid-cols-2 gap-2 pt-1">
                <button className={BTN} data-testid="note-delete-cancel" onClick={close}>{cancelLabel}</button>
                <button
                  className={BTN_DANGER}
                  data-testid="note-delete-confirm"
                  disabled={!!r.plan && needsEditorsStopped && !editorsStopped}
                  onClick={() => void runDelete(r)}
                >
                  削除する
                </button>
              </div>
            </>
          );
        })()}

        {step.s === "continue-review" && (() => {
          const r = step.review;
          return (
            <>
              <p className="text-sm">
                {r.repair
                  ? "削除が途中で止まり、ファイルが中途半端な状態です。現在の内容と、確定済みの削除後の内容を確認してください。"
                  : "止まっていた削除を、続きから行います。保存先の次のファイルを更新・削除します。"}
              </p>
              <details className="text-xs text-stone-500" open={r.repair}>
                <summary className="cursor-pointer">変更される保存先のファイル（{r.files.length} 件{r.metadataFiles > 0 ? `・索引や履歴 ${r.metadataFiles} 件` : ""}）</summary>
                <ul className="mt-1 flex flex-col gap-1">{r.files.map((f) => <li key={f} className="break-all">{f}</li>)}</ul>
                {r.repair && r.plan.edits.filter((e) => e.before !== e.after).map((e) => (
                  <details key={e.path} className="mt-2">
                    <summary>{e.path} の内容を確認</summary>
                    <p>現在の内容</p>
                    <pre className="max-h-40 overflow-auto whitespace-pre-wrap">{e.before ?? "（ファイルなし）"}</pre>
                    <p>削除後の内容</p>
                    <pre className="max-h-40 overflow-auto whitespace-pre-wrap">{e.after ?? "（ファイルを削除）"}</pre>
                  </details>
                ))}
              </details>
              {needsEditorsStopped && (
                <label className="flex items-start gap-2 text-xs">
                  <input type="checkbox" className="mt-0.5 size-4 shrink-0" checked={editorsStopped} onChange={(e) => setEditorsStopped(e.target.checked)} />
                  <span>Obsidianなど、他のアプリや端末でこの保存先を開いている場合は、閉じました。</span>
                </label>
              )}
              <div className="grid grid-cols-2 gap-2 pt-1">
                <button className={BTN} onClick={close}>あとで</button>
                <button
                  className={BTN_DANGER}
                  data-testid="note-delete-continue-confirm"
                  disabled={needsEditorsStopped && !editorsStopped}
                  onClick={() => void runContinue(r)}
                >
                  削除を続ける
                </button>
              </div>
            </>
          );
        })()}

        {step.s === "done" && <button className={BTN} data-testid="note-delete-close" onClick={close}>閉じる</button>}
        {step.s === "refused" && (
          <div className="grid grid-cols-2 gap-2 pt-1">
            <button className={BTN} onClick={close}>{cancelLabel}</button>
            <button className={BTN} data-testid="note-delete-recheck" onClick={() => void prepare()}>もう一度確認する</button>
          </div>
        )}
        {step.s === "incomplete" && (
          <div className="grid grid-cols-2 gap-2 pt-1">
            <button className={BTN} onClick={close}>あとで</button>
            <button className={BTN_DANGER} data-testid="note-delete-continue" onClick={() => void startContinue()}>削除を続ける</button>
          </div>
        )}
      </div>
    </div>
  );
}
