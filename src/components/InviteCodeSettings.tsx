"use client";

import { useState, useSyncExternalStore } from "react";
import {
  INVITE_CODE_HEADER,
  clearInviteCode,
  isSafeApiKeyHeaderValue,
  saveInviteCode,
  storedInviteCode,
} from "@/lib/apiKeyHeader";

/**
 * 招待コードの入力（設定画面の静かな一区画）。
 * 招待を受けた利用者がコードを入力すると、提供キー無料体験の上限なく利用できる。
 * コードはこの端末にだけ保存し、確認はサーバー側で行う。
 * 使い切り後に入力しても、そのまま続けられる。
 */
export default function InviteCodeSettings() {
  const storedSaved = useSyncExternalStore(
    () => () => {},
    () => !!storedInviteCode(),
    () => false
  );
  const [savedOverride, setSavedOverride] = useState<boolean | null>(null);
  const saved = savedOverride ?? storedSaved;
  const [input, setInput] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);

  async function handleSave() {
    const code = input.trim();
    if (!code) return;
    if (!isSafeApiKeyHeaderValue(code)) {
      setMessage("コードに使用できない文字が含まれています。コピーし直して再入力してください。");
      return;
    }
    setChecking(true);
    setMessage(null);
    try {
      const res = await fetch("/api/invite/verify", {
        method: "POST",
        headers: { [INVITE_CODE_HEADER]: code },
      });
      const body = (await res.json().catch(() => null)) as { status?: string } | null;
      if (body?.status === "valid") {
        saveInviteCode(code);
        setSavedOverride(true);
        setInput("");
        setMessage("招待コードを確認しました。この端末では上限なく利用できます。");
      } else if (body?.status === "expired") {
        setMessage("この招待コードは期限が切れています。");
      } else if (body?.status === "rateLimited") {
        setMessage("確認の回数が多すぎます。しばらく時間を置いてからもう一度お試しください。");
      } else {
        setMessage("招待コードを確認できませんでした。入力内容をご確認ください。");
      }
    } catch {
      setMessage("確認できませんでした。通信状態をご確認のうえ、もう一度お試しください。");
    } finally {
      setChecking(false);
    }
  }

  function handleClear() {
    clearInviteCode();
    setSavedOverride(false);
    setMessage("招待コードをこの端末から削除しました。");
  }

  return (
    <section className="wa-settings-section flex flex-col gap-3 border-t border-black/5 pt-6 dark:border-white/10">
      <p className="wa-settings-heading text-sm text-stone-500 dark:text-stone-400">招待コード</p>
      <p className="wa-settings-desc text-[11px] text-stone-400 dark:text-stone-500">
        招待を受けている方は、コードを入力すると無料体験の上限なく利用できます。コードはこの端末にのみ保存されます。
      </p>
      {saved ? (
        <div className="flex items-center justify-between gap-4 text-xs text-stone-500 dark:text-stone-400">
          <span>招待コード：設定済み</span>
          <button
            type="button"
            onClick={handleClear}
            className="shrink-0 rounded-full border border-stone-300/60 px-3 py-1 text-xs text-stone-500 transition hover:bg-stone-900/5 dark:border-stone-600/60 dark:text-stone-400 dark:hover:bg-white/5"
          >
            削除
          </button>
        </div>
      ) : (
        <div className="flex items-center gap-2">
          <input
            type="text"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="招待コードを入力"
            autoComplete="off"
            className="min-w-0 flex-1 rounded-full border border-stone-300/60 bg-transparent px-3 py-1.5 text-xs text-stone-700 outline-none dark:border-stone-600/60 dark:text-stone-200"
          />
          <button
            type="button"
            onClick={() => void handleSave()}
            disabled={checking || !input.trim()}
            className="shrink-0 rounded-full border border-stone-300/60 px-3 py-1 text-xs text-stone-500 transition hover:bg-stone-900/5 disabled:opacity-40 dark:border-stone-600/60 dark:text-stone-400 dark:hover:bg-white/5"
          >
            {checking ? "確認中…" : "確認して保存"}
          </button>
        </div>
      )}
      {message && <p className="text-[11px] text-stone-400 dark:text-stone-500">{message}</p>}
    </section>
  );
}
