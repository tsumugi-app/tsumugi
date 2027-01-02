"use client";

/**
 * 希望ルールの一覧（ホーム右上の丸いボタンから開く管理・確認の場所
 * HomeMenuPanel の中。ProfileWillPanel と同じ流儀。単体でも開ける）。
 * 本人が明示した希望だけが並ぶ。内容・場面・時点が見え（根拠発言は指示文と違う情報があるときだけ）、オンオフ・削除ができる。
 * 名前はタップして表示名だけ変えられる（内容・頻度は変わらない。空にすると自動の名前へ戻る）。
 * 置き換え済みも分かる形で残す（削除済みは表示しない）。
 */
import { PanelCloseButton } from "@/components/PanelCloseButton";
import { useCallback, useEffect, useState } from "react";
import {
  loadPreferenceRulesState,
  removePreferenceRuleOnDevice,
  renamePreferenceRuleOnDevice,
  setPreferenceRuleEnabledOnDevice,
} from "@/lib/preferenceRulesDevice";
import { preferenceRuleDisplayTitle, preferenceRuleQuoteAddsInfo, type PreferenceRule } from "@/lib/preferenceRules";
import { withVaultWorldRead } from "@/lib/vaultWorldLock";

function formatDate(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

export function PreferenceRulesPanel({ onClose, onHome, embedded = false }: { onClose?: () => void; onHome?: () => void; embedded?: boolean }) {
  const [rules, setRules] = useState<PreferenceRule[]>([]);
  const [unreadable, setUnreadable] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState("");

  const reload = useCallback(async () => {
    try {
      const state = await withVaultWorldRead(() => loadPreferenceRulesState());
      setUnreadable(state === null);
      setRules(state ? state.rules.filter((r) => r.status !== "removed") : []);
    } catch {
      setRules([]);
      setUnreadable(true);
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const toggle = async (rule: PreferenceRule) => {
    await withVaultWorldRead(() => setPreferenceRuleEnabledOnDevice(rule.id, !rule.enabled)).catch(() => undefined);
    void reload();
  };

  const startRename = (rule: PreferenceRule) => {
    setEditingId(rule.id);
    setDraftName(preferenceRuleDisplayTitle(rule));
  };

  const saveRename = async (rule: PreferenceRule) => {
    setEditingId(null);
    await withVaultWorldRead(() => renamePreferenceRuleOnDevice(rule.id, draftName)).catch(() => undefined);
    void reload();
  };

  const remove = async (rule: PreferenceRule) => {
    await withVaultWorldRead(() => removePreferenceRuleOnDevice(rule.id)).catch(() => undefined);
    void reload();
  };

  const content = (
        <div className="flex flex-col gap-3">
          <p className="text-xs leading-relaxed text-stone-500 dark:text-stone-400">
            明示した希望だけが残ります。通知はしません。場面に合う発言と、ホームのボタンで発動します。
          </p>
          {unreadable && (
            <p className="text-xs leading-relaxed text-stone-600 dark:text-stone-300">
              マイルールの記録が読み取れないため、今は発動していません。記録は削除も上書きもされていません。保存先を再接続すると読み直されます。
            </p>
          )}
          {loaded && !unreadable && rules.length === 0 && (
            <p className="text-xs text-stone-400 dark:text-stone-500">
              まだマイルールはありません。会話で「次から〜して」と言うと、ここに追加されます。
            </p>
          )}
          {rules.map((rule) => (
            <div key={rule.id} className="flex flex-col gap-1 rounded-xl border border-stone-300/60 px-3 py-2 dark:border-stone-700/60">
              <div className="flex flex-wrap items-center justify-between gap-2">
                {editingId === rule.id ? (
                  <span className="flex w-full min-w-0 flex-col gap-2">
                    <input
                      autoFocus
                      value={draftName}
                      maxLength={24}
                      onChange={(e) => setDraftName(e.target.value)}
                      onKeyDown={(e) => {
                        // IME変換確定のEnter/Escapeで保存・取消しない（keyCode 229は変換中）
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                        if (e.key === "Enter") void saveRename(rule);
                        if (e.key === "Escape") setEditingId(null);
                      }}
                      aria-label="マイルールの名前"
                      placeholder={rule.title}
                      className="w-full min-w-0 rounded-lg border border-stone-400/60 bg-transparent px-2 py-1 text-base text-stone-700 dark:text-stone-200"
                    />
                    <span className="flex gap-2">
                    <button
                      className="shrink-0 rounded-full border border-stone-400/60 px-3 py-1 text-xs text-stone-600 dark:text-stone-300"
                      onClick={() => void saveRename(rule)}
                    >
                      保存
                    </button>
                    <button
                      className="shrink-0 rounded-full border border-stone-400/60 px-3 py-1 text-xs text-stone-600 dark:text-stone-300"
                      onClick={() => setEditingId(null)}
                    >
                      やめる
                    </button>
                    </span>
                  </span>
                ) : (
                  <span className="text-sm text-stone-700 dark:text-stone-200">
                    {rule.status === "active" ? (
                      <button
                        type="button"
                        className="text-left underline decoration-stone-300 decoration-dotted underline-offset-4 dark:decoration-stone-600"
                        onClick={() => startRename(rule)}
                        aria-label={`「${preferenceRuleDisplayTitle(rule)}」の名前を変える`}
                      >
                        {preferenceRuleDisplayTitle(rule)}
                      </button>
                    ) : (
                      preferenceRuleDisplayTitle(rule)
                    )}
                    {rule.status === "superseded" && <span className="ml-2 text-xs text-stone-400">置き換え済み</span>}
                    {rule.status === "active" && !rule.enabled && <span className="ml-2 text-xs text-stone-400">停止中</span>}
                  </span>
                )}
                <span className="flex shrink-0 gap-2">
                  {rule.status === "active" && (
                    <button
                      className="rounded-full border border-stone-400/60 px-3 py-1 text-xs text-stone-600 dark:text-stone-300"
                      onClick={() => void toggle(rule)}
                    >
                      {rule.enabled ? "止める" : "再開する"}
                    </button>
                  )}
                  <button
                    className="rounded-full border border-stone-400/60 px-3 py-1 text-xs text-stone-600 dark:text-stone-300"
                    onClick={() => void remove(rule)}
                  >
                    消す
                  </button>
                </span>
              </div>
              <p className="text-xs leading-relaxed text-stone-500 dark:text-stone-400">{rule.instruction}</p>
              <p className="text-xs text-stone-400 dark:text-stone-500">
                {rule.kind === "daily"
                  ? `1日1回${rule.lastDoneDate ? `（前回 ${rule.lastDoneDate}）` : ""}`
                  : rule.triggerTerms.length > 0
                    ? `場面：${rule.triggerTerms.join("・")}`
                    : "場面：ホームのボタンから"}
                {" ／ "}
                {formatDate(rule.createdAt)}に作成
              </p>
              {preferenceRuleQuoteAddsInfo(rule) && (
                <p className="text-xs text-stone-400 dark:text-stone-500">根拠：「{rule.quote}」</p>
              )}
            </div>
          ))}
        </div>
  );

  if (embedded) {
    return (
      <section className="flex flex-col gap-3">
        <p className="text-sm text-stone-500 dark:text-stone-400">マイルール</p>
        {content}
      </section>
    );
  }
  return (
    <div className="wa-panel flex h-dvh flex-col bg-[var(--background)] text-[var(--foreground)]">
      <div className="mx-auto flex w-full max-w-md shrink-0 items-center justify-between px-5 pt-8 pb-4">
        <p className="text-lg text-stone-800 dark:text-stone-100">マイルール</p>
      </div>
      <div className="flex-1 overflow-y-auto px-5 pb-8">
        <div className="mx-auto w-full max-w-md">{content}</div>
      </div>
      <PanelCloseButton onClick={() => onClose?.()} onHome={onHome} label="マイルール" />
    </div>
  );
}
