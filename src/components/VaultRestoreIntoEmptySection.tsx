"use client";

import { useEffect, useRef, useState } from "react";
import { readBackupDeviceSnapshot, replaceBackupDeviceStores } from "@/lib/db";
import { hasAnyDetachedVaultWriteInFlightAnyTab } from "@/lib/vault";
import { isRecoveryBlockingNormalWrites } from "@/lib/vaultRecoveryJournal";
import { withVaultSaveLock } from "@/lib/vaultSaveLock";
import { runVaultWorldExclusiveWhenIdle } from "@/lib/vaultWorldLock";
import {
  applyRestoreIntoEmpty,
  checkRestoreIntoEmpty,
  restorePlanText,
  restoreRefusalText,
  type RestoreIntoEmptyEnv,
  type RestorePlan,
} from "@/lib/vaultRestoreIntoEmpty";

/**
 * 設定「データ」の「控えから戻す」（空の状態への取り込み、オーナー決定 2026-12-20 案A）。
 * 記録がまだ無い端末にだけ、バックアップの控えを取り込む。ファイル選択は標準の
 * `<input type="file">` で、スマホではOSのファイル選択画面からクラウド（Googleドライブ・
 * iCloud Drive等）上の控えもそのまま選べる。選んだ時点で中身と「空かどうか」を確認して
 * 内容を表示し、利用者が明示的に押した場合だけ実行する。成功後は画面の状態が古くなるため
 * 再読み込みする。
 */
type State =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "confirm"; plan: RestorePlan; bytes: Uint8Array }
  | { kind: "working" }
  | { kind: "done"; preservedCredentialKeys: number }
  | { kind: "failed"; message: string };

const button = "shrink-0 rounded-full border border-stone-300/60 px-3 py-1 text-xs text-stone-600 transition hover:bg-stone-900/5 disabled:opacity-50 dark:border-stone-600/60 dark:text-stone-300 dark:hover:bg-white/5";

/**
 * OPFSで保存先の管理ファイルが壊れているとき（vaultStatus === "metadata-corrupt"）の入口。
 * 控えから戻す途中で止まると、書きかけの管理ファイルが残り、再起動後は保存先に接続できない
 * 状態になる。そのままだと「控えから戻す」自体が画面から消え、同じ控えでやり直せないため、
 * この状態でも入口だけは出す。取り込めるかどうかは通常と同じ確認（端末が空であること、
 * 保存先に残っているのが骨組み・控えと同じ内容・書きかけの残骸だけであること）で決まり、
 * 本物の記録がある場合は従来どおり拒否される。保存先はOPFSのルートを直接取る
 * （接続できていないため、画面側にhandleが無い）。
 */
export function VaultRestoreIntoEmptyOpfsSection({ disabled }: { disabled: boolean }) {
  const [root, setRoot] = useState<FileSystemDirectoryHandle | null>(null);
  useEffect(() => {
    let alive = true;
    navigator.storage?.getDirectory()
      .then((dir) => { if (alive) setRoot(dir); })
      .catch(() => { /* 取れなければ入口を出さない（従来の表示のまま） */ });
    return () => { alive = false; };
  }, []);
  if (!root) return null;
  return (
    <div className="flex flex-col gap-2">
      <p className="text-[11px] leading-relaxed text-stone-400 dark:text-stone-500">
        前回、控えから戻す途中で止まってしまった場合は、同じ控えファイルをもう一度選ぶと、続きから戻すことができます。
      </p>
      <VaultRestoreIntoEmptySection root={root} disabled={disabled} />
    </div>
  );
}

export default function VaultRestoreIntoEmptySection({ root, disabled }: { root: FileSystemDirectoryHandle; disabled: boolean }) {
  const [stored, setState] = useState<State>({ kind: "idle" });
  const [storedRoot, setStoredRoot] = useState(root);
  // 保存先が変わったら、前の保存先で確認した控えは表示しない
  const state: State = storedRoot !== root ? { kind: "idle" } : stored;
  const fileInput = useRef<HTMLInputElement>(null);
  const alive = useRef(true);
  const rootRef = useRef(root);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => { rootRef.current = root; }, [root]);

  const env = (forRoot: FileSystemDirectoryHandle): RestoreIntoEmptyEnv => ({
    root: forRoot,
    readDevice: readBackupDeviceSnapshot,
    applyDevice: replaceBackupDeviceStores,
    async withExclusive(fn) {
      const locked = await runVaultWorldExclusiveWhenIdle(() => withVaultSaveLock(fn));
      return locked.timedOut || locked.result === undefined ? { ok: false } : { ok: true, value: locked.result };
    },
    isDetachedWriteInFlight: hasAnyDetachedVaultWriteInFlightAnyTab,
    isRecoveryBlocking: () => isRecoveryBlockingNormalWrites(),
  });

  async function pick(file: File | undefined) {
    if (!file) return;
    const startedFor = root;
    setStoredRoot(startedFor);
    setState({ kind: "checking" });
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const checked = await checkRestoreIntoEmpty(env(startedFor), bytes);
      if (!alive.current || rootRef.current !== startedFor) return;
      setState(checked.ok ? { kind: "confirm", plan: checked.plan, bytes } : { kind: "failed", message: restoreRefusalText(checked.reason) });
    } catch {
      if (alive.current && rootRef.current === startedFor) setState({ kind: "failed", message: "選んだファイルを読めませんでした。" });
    }
  }

  async function run(bytes: Uint8Array) {
    const startedFor = root;
    setState({ kind: "working" });
    const result = await applyRestoreIntoEmpty(env(startedFor), bytes);
    if (!alive.current || rootRef.current !== startedFor) return;
    if (!result.ok) { setState({ kind: "failed", message: restoreRefusalText(result.reason) }); return; }
    setState({ kind: "done", preservedCredentialKeys: result.preservedCredentialKeys });
    // 画面の状態は取り込み前のもの。再読み込みして、戻した記録で使い始める
    setTimeout(() => window.location.reload(), 2000);
  }

  return (
    <div data-testid="vault-restore-empty" className="flex flex-col gap-2 text-xs text-stone-500 dark:text-stone-400">
      <div className="wa-settings-action flex items-center justify-between gap-4">
        <div className="flex flex-col gap-0.5">
          <span className="wa-settings-title">控えから戻す</span>
          <span className="wa-settings-sub text-[11px] text-stone-400 dark:text-stone-500">
            新しい端末では、端末の外に置いた控え（クラウドやパソコンにあるファイルも選べます）を選ぶと、記録を戻すことができます。記録がまだ無い端末でだけ使えます。
          </span>
        </div>
        <button
          onClick={() => fileInput.current?.click()}
          disabled={disabled || state.kind === "checking" || state.kind === "working" || state.kind === "done"}
          className={button}
        >
          {state.kind === "checking" ? "確認中…" : "控えファイルを選ぶ"}
        </button>
      </div>
      <input ref={fileInput} type="file" accept=".zip,application/zip" className="hidden" data-testid="vault-restore-input"
        onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ""; void pick(file); }} />
      {state.kind === "failed" && <p role="alert" className="text-red-600 dark:text-red-400">{state.message}</p>}
      {state.kind === "confirm" && (
        <div className="flex flex-col gap-1.5 rounded-xl bg-stone-50/80 px-3 py-2 text-stone-600 dark:bg-white/5 dark:text-stone-300">
          <span>{restorePlanText(state.plan)}</span>
          <span className="text-[11px] text-stone-400 dark:text-stone-500">
            戻るのは控えを作った時点の状態です。それより後に消したものや、使わないでほしいと伝えた内容も、控えの時点の状態に戻ります。APIキーは控えに含まれていないため、戻した後に設定で入力し直してください。
          </span>
          <div className="flex flex-wrap gap-2">
            <button onClick={() => void run(state.bytes)} disabled={disabled} className={button}>この控えから戻す</button>
            <button onClick={() => setState({ kind: "idle" })} className={button}>やめる</button>
          </div>
        </div>
      )}
      {state.kind === "working" && <span>戻しています…この画面を閉じないでください。</span>}
      {state.kind === "done" && (
        <div className="flex flex-col gap-1.5 rounded-xl bg-stone-50/80 px-3 py-2 text-stone-600 dark:bg-white/5 dark:text-stone-300">
          <span data-testid="vault-restore-done">控えから記録を戻しました。再読み込みします。他のタブでTsumugiを開いている場合は、そちらも再読み込みしてください。</span>
          {state.preservedCredentialKeys === 0 && (
            <span className="text-[11px] text-stone-400 dark:text-stone-500">APIキーは控えに含まれていません。設定で入力し直してください。</span>
          )}
          <div>
            <button onClick={() => window.location.reload()} className={button}>今すぐ再読み込み</button>
          </div>
        </div>
      )}
    </div>
  );
}
