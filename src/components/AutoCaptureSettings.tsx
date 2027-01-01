"use client";

import { useEffect, useRef, useState } from "react";
import { AUTO_CAPTURE_PROVIDED_PER_DAY, AUTO_CAPTURE_PROVIDED_PER_RUN, parseAutoCaptureSettings, parseAutoCaptureState, providedRunCount, summarizeAutoCapture, type AutoCaptureKeyKind, type AutoCaptureSettings as Settings, type AutoCaptureSummary } from "@/lib/autoCapturePolicy";
import { isUsableUserKey } from "@/lib/apiKeyHeader";
import { getAllConversations, getAllMemoryObjects, loadApiKey, loadAutoCaptureRaw, saveAutoCaptureSettingsRaw } from "@/lib/db";
import type { AIProviderName } from "@/lib/ai/types";
import { withVaultWorldRead } from "@/lib/vaultWorldLock";

/** 利用するAIの表示名（設定画面の「使用するAI」と同じ） */
const AI_LABEL: Record<string, string> = { gemini: "Gemini", openai: "OpenAI" };

const RETRY_MESSAGE: Record<string, string> = {
  saved: "Memoryを作成しました。",
  empty: "残す内容はありませんでした。処理は完了しています。",
  "no-key": "利用するAIのAPIキーを登録すると試せます。",
  offline: "通信できるときに試してください。",
  blocked: "今は実行できません。少し待ってからもう一度試してください。",
  "blocked-not-connected": "保存先につながっていません。保存先をつなぐと処理できます。",
  "blocked-switching": "保存先を切り替えている途中です。終わってからもう一度試してください。",
  "blocked-stale-tab": "この画面は古くなっています。開き直してからもう一度試してください。",
  "blocked-outdated": "新しい版があります。開き直してからもう一度試してください。",
  "blocked-recovery": "保存先の確認や直す作業が終わっていないため、今は処理できません。終わってからもう一度試してください。",
  "blocked-locks": "このブラウザでは、重ならないように処理する仕組みが使えません。",
  "blocked-running": "別の画面で処理中です。終わってからもう一度試してください。",
  nothing: "今は試せる会話がありません。",
  "daily-limit": "提供キーでの今日の上限まで処理しました。明日また進みます。自分のAPIキーを登録すると上限なく処理できます。",
};

/** 会話を終了しなかったときのMemory作成。標準はオフで、ここでオンにした端末だけ自動で動く。 */
/** `selectedProvider`：設定画面で今選ばれているAI。切り替えたら、許可の文言と件数をそのAIで数え直す（開いたままでも古いAIの表示を残さない）。 */
export default function AutoCaptureSettings({ onRetry, selectedProvider }: { onRetry: () => Promise<string>; selectedProvider: string }) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [summary, setSummary] = useState<AutoCaptureSummary | null>(null);
  const [keyKind, setKeyKind] = useState<AutoCaptureKeyKind>("provided");
  const [providedToday, setProvidedToday] = useState(0);
  const [retrying, setRetrying] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const latest = useRef(0);

  const refresh = async (current?: Settings) => {
    const run = ++latest.current;
    const chosen = selectedProvider;
    const raw = await loadAutoCaptureRaw();
    const loaded = current ?? parseAutoCaptureSettings(raw.settings);
    setSettings(loaded);
    const { conversations, memories } = await withVaultWorldRead(async () => ({ conversations: await getAllConversations(), memories: await getAllMemoryObjects() }));
    const withMemory = new Set(memories.flatMap((m) => (m.conversationId ? [m.conversationId] : [])));
    // a newer refresh (another AI chosen meanwhile) decides what is shown
    if (run !== latest.current) return;
    const state = parseAutoCaptureState(raw.state);
    setSummary(summarizeAutoCapture(conversations, withMemory, state, loaded, chosen, new Set(memories.map((m) => m.id))));
    setProvidedToday(providedRunCount(state, Date.now()));
    setKeyKind(isUsableUserKey(await loadApiKey(chosen as AIProviderName)) ? "own" : chosen === "claude" ? "none" : "provided");
  };

  useEffect(() => {
    void refresh().catch(() => setSettings((s) => s ?? parseAutoCaptureSettings(undefined)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedProvider]);

  const change = async (next: Settings) => {
    setSettings(next);
    await saveAutoCaptureSettingsRaw(JSON.stringify(next));
    await refresh(next).catch(() => undefined);
  };
  const retry = async () => {
    setRetrying(true);
    setMessage(null);
    try {
      const outcome = await onRetry();
      setMessage(RETRY_MESSAGE[outcome] ?? "作成できませんでした。時間をおいてもう一度試してください。");
      await refresh().catch(() => undefined);
    } finally {
      setRetrying(false);
    }
  };

  if (!settings) return null;
  const ai = AI_LABEL[selectedProvider] ?? selectedProvider;
  return (
    <section className="wa-settings-section flex flex-col gap-3 border-t border-black/5 pt-6 dark:border-white/10" data-testid="auto-capture">
      <p className="wa-settings-heading text-sm text-stone-500 dark:text-stone-400">閉じた会話の記憶</p>
      <label className="flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          className="mt-1"
          checked={settings.enabled}
          data-testid="auto-capture-enabled"
          onChange={(e) => void change({ ...settings, enabled: e.target.checked })}
        />
        <span>終了操作をしなかった会話からも、次回の起動時にMemoryを作成する</span>
      </label>
      {/* waでは短く＋詳しくに畳む（オーナー指摘 2026-12-29）。全文は同じ。 */}
      <div className="wa-only wa-settings-desc">
        <p>対象の会話を利用するAIへ送ってMemoryを作成します。自分のAPIキーがあれば上限なく、なければ提供キーで1日{AUTO_CAPTURE_PROVIDED_PER_DAY}件まで処理します。</p>
        <details className="wa-settings-details">
          <summary>詳しく</summary>
          <p>最後の更新から30分以上経った会話を利用するAI（いまは{ai}）へ送ります。自分の{ai} APIキーが登録されていれば上限なくまとめて処理し、なければ提供キーで1回に{AUTO_CAPTURE_PROVIDED_PER_RUN}件、24時間で{AUTO_CAPTURE_PROVIDED_PER_DAY}件まで処理します。短い会話はまとめて先に処理します。失敗した会話は3回まで試します。</p>
        </details>
      </div>
      <p className="wa-hide text-xs text-stone-500 dark:text-stone-400">
        最後の更新から30分以上経った会話を利用するAI（いまは{ai}）へ送ります。自分の{ai} APIキーが登録されていれば上限なくまとめて処理し、なければ提供キーで1回に{AUTO_CAPTURE_PROVIDED_PER_RUN}件、24時間で{AUTO_CAPTURE_PROVIDED_PER_DAY}件まで処理します。短い会話はまとめて先に処理します。失敗した会話は3回まで試します。
      </p>
      <label className="flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          className="mt-1"
          checked={settings.allowOtherProviders}
          data-testid="auto-capture-other-providers"
          onChange={(e) => void change({ ...settings, allowOtherProviders: e.target.checked })}
        />
        <span>{ai}以外のAIでも話した会話と、どのAIで話したか記録がない以前の会話も{ai}へ送る</span>
      </label>
      {summary && (
        <p className="wa-settings-note text-xs text-stone-500 dark:text-stone-400" data-testid="auto-capture-summary">
          未処理 {summary.waiting} 件 ／ 許可待ち {summary.needsPermission} 件 ／ 停止中 {summary.stopped} 件
        </p>
      )}
      {summary && summary.heldForMemory > 0 && (
        <p className="wa-settings-note text-xs text-stone-500 dark:text-stone-400" data-testid="auto-capture-held">
          作成済みのMemoryが見つからない会話 {summary.heldForMemory} 件は、重複を防ぐため新しく作らず、元のMemoryが戻るのを待っています。
        </p>
      )}
      {summary && summary.waiting + summary.stopped > 0 && (
        <p className="wa-settings-note text-xs text-stone-500 dark:text-stone-400" data-testid="auto-capture-reason">
          {!settings.enabled
            ? "自動作成はオフです。下のボタンで今すぐまとめて処理できます。会話そのものは保存されています。"
            : keyKind === "none"
              ? `${ai}のAPIキーを登録すると処理できます。会話そのものは保存されています。`
              : keyKind === "provided" && providedToday >= AUTO_CAPTURE_PROVIDED_PER_DAY
                ? `提供キーでの今日の上限（${AUTO_CAPTURE_PROVIDED_PER_DAY}件）まで処理しました。明日また進みます。自分のAPIキーを登録すると上限なく処理できます。`
                : keyKind === "provided"
                  ? `提供キーで処理します（今日はあと${AUTO_CAPTURE_PROVIDED_PER_DAY - providedToday}件まで）。次回の起動でも進みます。`
                  : "自分のAPIキーで上限なく処理します。次回の起動でも進みます。"}
        </p>
      )}
      {summary && summary.waiting + summary.stopped > 0 && (
        <button
          type="button"
          disabled={retrying}
          data-testid="auto-capture-retry"
          onClick={() => void retry()}
          className="self-start rounded-full border border-black/10 px-4 py-2 text-sm disabled:opacity-50 dark:border-white/15"
        >
          {retrying ? "処理しています…" : "今すぐまとめて処理する"}
        </button>
      )}
      {message && <p className="text-xs text-stone-500 dark:text-stone-400" role="status">{message}</p>}
    </section>
  );
}
