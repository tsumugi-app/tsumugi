"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  ADOPT_VAULT_BLOCK_TEXT, BLOCK_REASON_TEXT, CHOICE_LABEL, choiceExplanation, conflictOutcomeText, HOLD_DONE_TEXT, STOPPED_TEXT, HOLD_LABEL, HOLD_NOTE, inspectConflict, keptVersionExportName, keptVersionExportText, listKeptVersions,
  NOTE_DELETED_CHOICE_LABEL,
  type ConflictChoice, type ConflictOutcome, type ConflictRef, type ConflictSnapshot, type ConflictView, type KeptVersion, type NoteDeletedChoice,
} from "@/lib/vaultConflictResolution";
import { RECORD_TYPE_TEXT } from "@/lib/vaultRecoveryUserView";

/**
 * 設定の「端末と保存先で内容が異なる記録」。両方の中身と差分を見せ、今の実体で安全に実行できる選択肢だけを出す。何も変えない「今は解決しない」はいつでも選べる。
 * 選択肢は場所ではなく中身と「いつ書いたか」で見せる（使う人は保存の仕組みを知らない）。場所は小さな補足に落とす。
 * 選択は1件ずつ、何が変わり何が失われうるかを見せた上で確定する。表示は、実行後にもう一度確認した結果に基づく。
 */
const button = "shrink-0 rounded-full border border-stone-400/60 px-3 py-1 text-xs text-stone-700 transition hover:bg-stone-900/5 disabled:opacity-50 dark:border-stone-500/60 dark:text-stone-300 dark:hover:bg-white/10";
const pre = "max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-stone-100/70 p-2 text-[11px] leading-relaxed dark:bg-black/20";

const refKey = (r: ConflictRef) => `${r.recordType}:${r.recordId}`;

/** 「いつ書いたか」を利用者が思い出せる形に（例：12月3日 14:22）。読めない日時なら null */
const formatWrittenAt = (iso: string | undefined): string | null => {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

/** 候補の見出しは「いつ書いたか」を主役にし、場所（origin）は小さな補足。日時が読めないときだけ場所を見出しにする */
const candidateInfo = (view: ConflictView, choice: "adopt-device" | "adopt-vault") => {
  const origin = choice === "adopt-device" ? "この端末で書いたもの" : "保存先のファイルにあったもの";
  const at = formatWrittenAt(choice === "adopt-device" ? view.deviceUpdatedAt : view.vaultUpdatedAt);
  return { origin, at, heading: at ? `${at}に書いたもの` : origin };
};

export { conflictOutcomeText };

function ConflictItem({ root, target, activeConversationId, disabled, onResolve }: {
  root: FileSystemDirectoryHandle; target: ConflictRef; activeConversationId: string | null; disabled: boolean;
  onResolve: (snapshot: ConflictSnapshot, choice: ConflictChoice | NoteDeletedChoice) => Promise<ConflictOutcome>;
}) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<ConflictView | null>(null);
  const [selected, setSelected] = useState<ConflictChoice | null>(null);
  const [selectedNoteDeleted, setSelectedNoteDeleted] = useState<NoteDeletedChoice | null>(null);
  const [working, setWorking] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    setSelected(null);
    setSelectedNoteDeleted(null);
    setView(null);
    try { setView(await inspectConflict(root, target, activeConversationId)); }
    catch (error) { console.error("[Tsumugi] conflict: could not read the versions", error); setMessage("内容を読み取れませんでした。何も変更していません。"); }
  }, [root, target, activeConversationId]);

  async function run(choice: ConflictChoice | NoteDeletedChoice) {
    if (!view?.snapshot) return;
    setWorking(true);
    setMessage(null);
    try {
      const outcome = await onResolve(view.snapshot, choice);
      setMessage(conflictOutcomeText(outcome));
      await load();
    } catch (error) {
      console.error("[Tsumugi] conflict: the choice did not complete", error);
      setMessage(STOPPED_TEXT);
    } finally { setWorking(false); }
  }

  // 確認表示で、選んだ候補を「いつ書いたか」で指すための情報（resume では使わない）
  const sel = view && selected && selected !== "resume" ? candidateInfo(view, selected) : null;

  return (
    <div data-testid="vault-conflict-item" className="flex flex-col gap-2 rounded-lg border border-stone-300/50 p-2 text-xs dark:border-stone-600/50">
      <div className="flex items-center justify-between gap-2">
        <span>{RECORD_TYPE_TEXT[target.recordType]}{view?.date ? `（${view.date}）` : ""}</span>
        <button className={button} data-testid="vault-conflict-open" onClick={() => { const next = !open; setOpen(next); if (next) void load(); }}>{open ? "閉じる" : "内容を見る"}</button>
      </div>
      {message && <span role="status" data-testid="vault-conflict-message" className="text-amber-700 dark:text-amber-400">{message}</span>}
      {open && !view && !message && <span>読み込んでいます…</span>}
      {open && view && (
        <div className="flex flex-col gap-2">
          {view.state === "blocked" && view.blockReason && <span data-testid="vault-conflict-blocked">{BLOCK_REASON_TEXT[view.blockReason]}</span>}
          {view.state === "same" && <span>端末と保存先の内容は今は同じです。止まっていた保存を再開できます。</span>}
          {view.state === "absent" && <span>保存先にこの記録のファイルがありません。端末の記録を保存し直せます。</span>}
          {view.state === "note-deleted" && (
            <div data-testid="vault-conflict-note-deleted" className="flex flex-col gap-2">
              <span>別の端末で削除されたメモです。</span>
              <span className="text-stone-500 dark:text-stone-400">
                この端末には、まだ保存先へ反映されていない本文が残っています。決めるまでは本文を残し、記憶への反映と保存先への保存は止めています。本文で削除を上書きする選択肢はありません。
              </span>
              <div className="flex flex-wrap gap-2">
                {(view.noteDeletedChoices ?? []).map((choice) => (
                  <button
                    key={choice}
                    data-testid={`vault-conflict-note-deleted-choice-${choice}`}
                    className={button}
                    disabled={disabled || working}
                    onClick={() => {
                      if (choice === "hold") { setSelectedNoteDeleted(null); setOpen(false); setMessage("今は決めないことにしました。何も変更していません。この端末の本文は残っていますが、記憶への反映と保存先への保存は止まったままです。"); }
                      else setSelectedNoteDeleted(choice);
                    }}
                  >
                    {NOTE_DELETED_CHOICE_LABEL[choice]}
                  </button>
                ))}
              </div>
              {selectedNoteDeleted && selectedNoteDeleted !== "hold" && (
                <div data-testid="vault-conflict-note-deleted-confirmation" className="flex flex-col gap-1 rounded-lg bg-stone-100/70 p-2 dark:bg-black/20">
                  <span className="font-medium">「{NOTE_DELETED_CHOICE_LABEL[selectedNoteDeleted]}」を実行すると</span>
                  <span>
                    {selectedNoteDeleted === "save-as-new-then-accept"
                      ? "この端末の本文を新しいメモとして保存してから、元のメモの削除を受け入れます。新しいメモは通常のメモとして記憶に反映できます。元のメモから作られた記憶は戻りません。"
                      : "この端末の本文と、元のメモから作られた記憶を削除します。元に戻すことはできません。"}
                  </span>
                  <span className="text-stone-500 dark:text-stone-400">確認している間に内容が変わっていれば、何も変更せず中止します。</span>
                  <div className="flex gap-2">
                    <button data-testid="vault-conflict-note-deleted-confirm" className={button} disabled={disabled || working} onClick={() => void run(selectedNoteDeleted)}>{working ? "実行しています…" : "実行する"}</button>
                    <button className={button} disabled={working} onClick={() => setSelectedNoteDeleted(null)}>やめる</button>
                  </div>
                </div>
              )}
            </div>
          )}
          {view.state === "differs" && (
            <>
              <span>内容が2つに分かれています。残したい方を選んでください。</span>
              <div data-testid="vault-conflict-diff" className={pre}>
                {(view.diff ?? []).map((line, i) => (
                  <div key={i} className={line.kind === "device" ? "bg-sky-200/50 dark:bg-sky-900/40" : line.kind === "vault" ? "bg-amber-200/60 dark:bg-amber-900/40" : "text-stone-500 dark:text-stone-400"}>
                    {line.kind === "device" ? "端末 " : line.kind === "vault" ? "保存先 " : ""}{line.text || " "}
                  </div>
                ))}
              </div>
              {(["adopt-device", "adopt-vault"] as const).map((choice) => {
                const info = candidateInfo(view, choice);
                return (
                  <div key={choice} data-testid={`vault-conflict-candidate-${choice === "adopt-device" ? "device" : "vault"}`} className="flex flex-col gap-1 rounded-lg border border-stone-300/50 p-2 dark:border-stone-600/50">
                    <span className="font-medium">{info.heading}</span>
                    {info.at && <span className="text-stone-500 dark:text-stone-400">{info.origin}</span>}
                    <details><summary className="cursor-pointer">全文を見る</summary><div data-testid={choice === "adopt-device" ? "vault-conflict-device" : "vault-conflict-vault"} className={pre}>{choice === "adopt-device" ? view.deviceText : view.vaultText}</div></details>
                    {view.choices.includes(choice) && (
                      <div><button data-testid={`vault-conflict-choice-${choice}`} className={button} disabled={disabled || working} onClick={() => setSelected(choice)}>こちらを残す</button></div>
                    )}
                    {choice === "adopt-vault" && view.adoptVaultBlock && <span data-testid="vault-conflict-adopt-note" className="text-stone-500 dark:text-stone-400">{ADOPT_VAULT_BLOCK_TEXT[view.adoptVaultBlock]}</span>}
                  </div>
                );
              })}
              <div className="flex flex-wrap gap-2">
                <button data-testid="vault-conflict-hold" className={button} disabled={working} onClick={() => { setSelected(null); setOpen(false); setMessage(HOLD_DONE_TEXT); }}>{HOLD_LABEL}</button>
              </div>
              <span data-testid="vault-conflict-hold-note" className="text-stone-500 dark:text-stone-400">{HOLD_NOTE}</span>
            </>
          )}
          {view.state !== "differs" && view.choices.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {view.choices.map((choice) => (
                <button key={choice} data-testid={`vault-conflict-choice-${choice}`} className={button} disabled={disabled || working} onClick={() => setSelected(choice)}>
                  {CHOICE_LABEL[choice]}
                </button>
              ))}
            </div>
          )}
          {selected && (
            <div data-testid="vault-conflict-confirmation" className="flex flex-col gap-1 rounded-lg bg-stone-100/70 p-2 dark:bg-black/20">
              <span className="font-medium">{selected === "resume" ? "「保存を再開する」を実行すると" : sel ? `${sel.heading}を残すと` : ""}</span>
              {sel?.at && <span className="text-stone-500 dark:text-stone-400">{sel.origin}</span>}
              <span>{choiceExplanation(selected, view).changes}</span>
              <span>{choiceExplanation(selected, view).mayLose}</span>
              {selected !== "resume" && <span className="text-stone-500 dark:text-stone-400">実行の前に、端末と保存先全体のバックアップを作ります。確認している間に内容が変わっていれば、何も変更せず中止します。</span>}
              <div className="flex gap-2">
                <button data-testid="vault-conflict-confirm" className={button} disabled={disabled || working} onClick={() => void run(selected)}>{working ? "実行しています…" : "実行する"}</button>
                <button className={button} disabled={working} onClick={() => setSelected(null)}>やめる</button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function KeptVersionItem({ version }: { version: KeptVersion }) {
  const [message, setMessage] = useState<string | null>(null);
  const copy = async (text: string) => {
    try { await navigator.clipboard.writeText(text); setMessage("コピーしました。"); }
    catch { setMessage("コピーできませんでした。全文を選択するか、ファイルに書き出してください。"); }
  };
  const exportFile = () => {
    const url = URL.createObjectURL(new Blob([keptVersionExportText(version)], { type: "text/markdown" }));
    const a = document.createElement("a");
    a.href = url; a.download = keptVersionExportName(version);
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    setMessage("ファイルに書き出しました。");
  };
  return (
    <details data-testid="vault-kept-version">
      <summary className="cursor-pointer">{RECORD_TYPE_TEXT[version.recordType]}（{version.createdAt.slice(0, 10)}に残したもの）</summary>
      <div className="flex flex-col gap-1 pt-1">
        <span className="font-medium">保存先の記録</span>
        <div data-testid="vault-kept-vault" className={pre}>{version.vaultText}</div>
        <span className="font-medium">端末の記録</span>
        <div data-testid="vault-kept-device" className={pre}>{version.deviceMarkdown}</div>
        <div className="flex flex-wrap gap-2">
          <button data-testid="vault-kept-copy-vault" className={button} onClick={() => void copy(version.vaultText)}>保存先の記録をコピー</button>
          <button data-testid="vault-kept-copy-device" className={button} onClick={() => void copy(version.deviceMarkdown)}>端末の記録をコピー</button>
          <button data-testid="vault-kept-export" className={button} onClick={exportFile}>両方をファイルに書き出す</button>
        </div>
        {message && <span role="status" data-testid="vault-kept-message">{message}</span>}
      </div>
    </details>
  );
}

/** 解決した後も読めるように、確認が必要な記録の有無に関わらず出す（表示場所は詳細な管理、Issue #70） */
export function VaultKeptVersions({ root, refreshKey, showEmptyState = false }: { root: FileSystemDirectoryHandle; refreshKey: number; showEmptyState?: boolean }) {
  const [kept, setKept] = useState<{ versions: KeptVersion[]; unreadable: number } | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    void listKeptVersions(root).then((list) => { if (alive.current) setKept(list); })
      .catch((error) => console.error("[Tsumugi] conflict: could not list the kept versions", error));
    return () => { alive.current = false; };
  }, [root, refreshKey]);
  if (!kept) return null;
  if (kept.versions.length === 0 && kept.unreadable === 0) {
    // 詳細な管理では、無いことも明示する（showEmptyState）。通常の設定画面では従来どおり何も出さない。
    if (!showEmptyState) return null;
    return (
      <div data-testid="vault-kept-versions" className="flex flex-col gap-1 text-xs">
        <span className="font-medium">残している記録</span>
        <span className="text-stone-500 dark:text-stone-400">残している記録はありません。</span>
      </div>
    );
  }
  return (
    <div data-testid="vault-kept-versions" className="flex flex-col gap-1 text-xs">
      <span className="font-medium">残している記録（{kept.versions.length}件）</span>
      <span className="text-stone-500 dark:text-stone-400">通常の記録には出ていない、以前の内容です。読む・コピーする・ファイルに書き出すことができます。</span>
      {kept.versions.map((v) => <KeptVersionItem key={v.id} version={v} />)}
      {kept.unreadable > 0 && <span className="text-amber-700 dark:text-amber-400">読み取れないファイルが{kept.unreadable}件あります。削除はしていません。</span>}
    </div>
  );
}

export default function VaultConflictSection({ root, conflicts, activeConversationId, disabled, onResolve }: {
  root: FileSystemDirectoryHandle; conflicts: ConflictRef[]; activeConversationId: string | null; disabled: boolean;
  onResolve: (snapshot: ConflictSnapshot, choice: ConflictChoice | NoteDeletedChoice) => Promise<ConflictOutcome>;
}) {
  return (
    <div data-testid="vault-conflicts" className="flex flex-col gap-2">
      {conflicts.map((target) => <ConflictItem key={refKey(target)} root={root} target={target} activeConversationId={activeConversationId} disabled={disabled} onResolve={onResolve} />)}
    </div>
  );
}
