"use client";

import { useCallback, useState } from "react";
import { inspectAttentionDetail, type AttentionDetail } from "@/lib/vaultAttentionDetail";
import { attentionDetailExplanation, RECORD_TYPE_TEXT, REASON_TEXT, type AttentionDetailRef } from "@/lib/vaultRecoveryUserView";

/**
 * 保存先警告の1件ごとの特定表示。開いたときに実体を読み直し、日付・冒頭・何が起きているかを見せる。
 * 読み取りのみで、直す・消すの操作はここには無い。
 */
const button = "shrink-0 rounded-full border border-stone-400/60 px-3 py-1 text-xs text-stone-700 transition hover:bg-stone-900/5 disabled:opacity-50 dark:border-stone-500/60 dark:text-stone-300 dark:hover:bg-white/10";
const pre = "max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-stone-100/70 p-2 text-[11px] leading-relaxed dark:bg-black/20";

const refKey = (r: AttentionDetailRef) => `${r.recordType}:${r.recordId ?? r.path ?? ""}:${r.reason}`;

function DetailItem({ root, target, disabled }: {
  root: FileSystemDirectoryHandle; target: AttentionDetailRef; disabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState<AttentionDetail | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    setDetail(null);
    setMessage(null);
    try { setDetail(await inspectAttentionDetail(root, target)); }
    catch (error) { console.error("[Tsumugi] attention detail: could not read the record", error); setMessage("内容を読み取れませんでした。何も変更していません。"); }
  }, [root, target]);

  const date = detail?.date ?? target.date?.slice(0, 10);
  return (
    <div data-testid="vault-attention-detail-item" className="flex flex-col gap-2 rounded-lg border border-stone-300/50 p-2 text-xs dark:border-stone-600/50">
      <div className="flex items-center justify-between gap-2">
        <span>{RECORD_TYPE_TEXT[target.recordType]}{date ? `（${date}）` : ""}：{REASON_TEXT[target.reason]}</span>
        <button className={button} data-testid="vault-attention-detail-open" disabled={disabled} onClick={() => { const next = !open; setOpen(next); if (next) void load(); }}>{open ? "閉じる" : "内容を見る"}</button>
      </div>
      {message && <span role="status" className="text-amber-700 dark:text-amber-400">{message}</span>}
      {open && !detail && !message && <span>読み込んでいます…</span>}
      {open && detail && (
        <div className="flex flex-col gap-2">
          <span>{attentionDetailExplanation(target)}</span>
          {target.recordType !== "file" && (
            detail.deviceMissing
              ? <span className="text-stone-500 dark:text-stone-400">この端末には、この記録がありません。</span>
              : detail.deviceExcerpt
                ? <div className="flex flex-col gap-0.5"><span className="text-stone-500 dark:text-stone-400">この端末の記録の冒頭</span><p className={pre}>{detail.deviceExcerpt}</p></div>
                : <span className="text-stone-500 dark:text-stone-400">この端末の記録に、表示できる本文がありません。</span>
          )}
          {detail.vaultMissing
            ? <span className="text-stone-500 dark:text-stone-400">保存先に、この記録のファイルが見つかりません。</span>
            : detail.vaultUnreadable
              ? <span className="text-stone-500 dark:text-stone-400">保存先のファイルを読み取れませんでした。</span>
              : detail.vaultExcerpt
                ? <div className="flex flex-col gap-0.5"><span className="text-stone-500 dark:text-stone-400">保存先のファイルの冒頭</span><p className={pre}>{detail.vaultExcerpt}</p></div>
                : <span className="text-stone-500 dark:text-stone-400">保存先のファイルに、表示できる本文がありません。</span>}
          {detail.vaultPath && <span className="text-[11px] text-stone-400 dark:text-stone-500">保存先の場所：{detail.vaultPath}</span>}
        </div>
      )}
    </div>
  );
}

export default function VaultAttentionDetailSection({ root, refs, disabled }: {
  root: FileSystemDirectoryHandle; refs: AttentionDetailRef[]; disabled: boolean;
}) {
  if (refs.length === 0) return null;
  return (
    <div data-testid="vault-attention-detail" className="flex flex-col gap-2">
      {refs.map((ref) => <DetailItem key={refKey(ref)} root={root} target={ref} disabled={disabled} />)}
    </div>
  );
}
