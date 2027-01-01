"use client";

import { PanelCloseButton } from "@/components/PanelCloseButton";
import { useEffect, useRef, useState } from "react";
import { loadAiModelListCacheRaw, loadApiKey, loadChatModel, saveAiModelListCacheRaw, saveApiKey, saveChatModel } from "@/lib/db";
import { AI_MODEL_HEADER, AI_PROVIDER_HEADER, API_KEY_HEADER_BY_PROVIDER, isSafeApiKeyHeaderValue } from "@/lib/apiKeyHeader";
import { CURATED_MODELS, DEFAULT_MODEL_ID, modelOptionsFor, parseModelListCache, serializeModelListCache } from "@/lib/ai/modelList";

type TestStatus = "idle" | "testing" | "error";

/** Claudeは今回UIに出さないため、このコンポーネントが扱うproviderはこの2つに限定する。 */
type SupportedProvider = "gemini" | "openai";

const PROVIDER_INFO: Record<
  SupportedProvider,
  {
    label: string;
    intro: string;
    getKeyUrl: string;
    getKeyLabel: string;
    inputPlaceholder: string;
    accountNote: string;
  }
> = {
  gemini: {
    label: "Gemini",
    intro:
      "Geminiを利用するAIに選んでいる間は、あなた自身のAPIキーが必要です（Tsumugiが用意したキーはOpenAI側で使えます）。ここから設定できます。会話・記憶の作成・振り返りなど、AIを使う全ての機能はGeminiへ送られます（OpenAIへは送りません）。",
    getKeyUrl: "https://aistudio.google.com/apikey",
    getKeyLabel: "Google AI StudioでAPIキーを取得する",
    inputPlaceholder: "Gemini APIキーを入力",
    accountNote: "自分のAPIキーは、あなた自身のGoogleアカウントで取得します",
  },
  openai: {
    label: "OpenAI",
    intro: "OpenAIを利用するAIに選んでいる間は、Tsumugiが用意したAPIキーで利用できる場合があり、その場合はあなた自身のAPIキーは必須ではありません。自分のキーを使いたい場合のみ、ここから設定できます。会話・記憶の作成・振り返りなど、AIを使う全ての機能はOpenAIへ送られます（Geminiへは送りません）。",
    getKeyUrl: "https://platform.openai.com/api-keys",
    getKeyLabel: "OpenAI PlatformでAPIキーを取得する",
    inputPlaceholder: "OpenAI APIキーを入力（任意）",
    accountNote: "APIキーはあなた自身のOpenAIアカウントで取得します",
  },
};

export default function ApiKeySetup({
  provider,
  onSaved,
  onClose,
  onHome,
  onCalendar,
}: {
  /** 最初に選択されているタブ（＝どのproviderのキーを登録しようとしているか）。 */
  provider: SupportedProvider;
  onSaved: (provider: SupportedProvider) => void;
  /** Beta：常に設定画面（任意）からのみ開かれるため、基本的に閉じるボタンは常に渡される。 */
  onClose?: () => void;
  onHome?: () => void;
  /** カレンダーへ行く（waの下部バー中央。この画面は閉じずに重ねて開く） */
  onCalendar?: () => void;
}) {
  const [activeProvider, setActiveProvider] = useState<SupportedProvider>(provider);
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [testStatus, setTestStatus] = useState<TestStatus>("idle");
  const [errorMessage, setErrorMessage] = useState("");
  const [existingStatus, setExistingStatus] = useState<Record<SupportedProvider, boolean>>({
    gemini: false,
    openai: false,
  });
  const [helpOpen, setHelpOpen] = useState(false);
  // モデル選択：保存済みの選択（providerごと）、選択肢の一覧（取得済み or 内蔵の予備）、
  // 一覧の取得日（内蔵の予備のときは未設定）、カスタム入力の状態。
  const [savedModel, setSavedModel] = useState<Record<SupportedProvider, string | undefined>>({
    gemini: undefined,
    openai: undefined,
  });
  const [modelList, setModelList] = useState<string[]>(CURATED_MODELS[provider]);
  const [listFetchedAt, setListFetchedAt] = useState<string | undefined>(undefined);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState("");
  const [customMode, setCustomMode] = useState(false);
  const [customModelInput, setCustomModelInput] = useState("");
  // 一覧取得のような非同期の結果を、取得を開始したタブにだけ反映するための現在値。
  const activeProviderRef = useRef(activeProvider);
  useEffect(() => {
    activeProviderRef.current = activeProvider;
  }, [activeProvider]);

  useEffect(() => {
    let cancelled = false;
    Promise.all([loadApiKey("gemini"), loadApiKey("openai")]).then(([gemini, openai]) => {
      if (cancelled) return;
      setExistingStatus({ gemini: !!gemini, openai: !!openai });
    });
    return () => {
      cancelled = true;
    };
  }, [testStatus]);

  /** providerのモデル一覧を、そのproviderのキーでサーバー経由で取得する（キーはヘッダーでのみ渡す）。 */
  async function fetchModelList(target: SupportedProvider, key: string): Promise<string[]> {
    const res = await fetch("/api/ai-models", {
      method: "POST",
      headers: {
        [AI_PROVIDER_HEADER]: target,
        [API_KEY_HEADER_BY_PROVIDER[target]]: key,
      },
    });
    const data = (await res.json()) as { ok: boolean; models?: string[] };
    if (!res.ok || !data.ok || !data.models) throw new Error("model list failed");
    return data.models;
  }

  // タブを開くたびに、そのproviderの保存済みモデルと一覧（キャッシュ→内蔵の予備）を読み、
  // 保存済みのキーがあれば一覧を取り直す（モデルは増え続けるため、一覧の正は取得結果）。
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [saved, cacheRaw, savedKey] = await Promise.all([
        loadChatModel(activeProvider),
        loadAiModelListCacheRaw(activeProvider),
        loadApiKey(activeProvider),
      ]);
      if (cancelled) return;
      setSavedModel((prev) => ({ ...prev, [activeProvider]: saved }));
      // タブを切り替えたら、前のタブの一覧取得中表示は引き継がない（キーが無いタブでは
      // 取得自体が走らず、表示が「取得中…」のまま固まってしまうため、ここで戻す）。
      setListLoading(false);
      const cache = parseModelListCache(cacheRaw);
      setModelList(cache ? cache.models : CURATED_MODELS[activeProvider]);
      setListFetchedAt(cache?.fetchedAt);
      setCustomMode(false);
      setCustomModelInput("");
      setListError("");
      if (!savedKey) return;
      setListLoading(true);
      try {
        const models = await fetchModelList(activeProvider, savedKey);
        if (cancelled) return;
        setModelList(models);
        const fetchedAt = new Date().toISOString();
        setListFetchedAt(fetchedAt);
        await saveAiModelListCacheRaw(activeProvider, serializeModelListCache(models, new Date(fetchedAt)));
      } catch {
        // 取得できなければ、読み込んだキャッシュ（または予備一覧）のまま使う。
      } finally {
        if (!cancelled) setListLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activeProvider]);

  /** 「一覧を更新」：入力中のキー（無ければ保存済みのキー）で取り直す。 */
  async function handleRefreshModelList() {
    if (listLoading) return;
    const target = activeProvider;
    const key = apiKeyInput.trim() || (await loadApiKey(target));
    if (!key) return;
    setListLoading(true);
    setListError("");
    try {
      const models = await fetchModelList(target, key);
      // 取得中にタブが切り替わっていたら、前のproviderの結果で今の一覧を上書きしない
      // （別providerのモデルIDが選択肢に出て、そのまま保存されてしまうのを防ぐ）。
      if (activeProviderRef.current !== target) return;
      setModelList(models);
      const fetchedAt = new Date().toISOString();
      setListFetchedAt(fetchedAt);
      await saveAiModelListCacheRaw(target, serializeModelListCache(models, new Date(fetchedAt)));
    } catch {
      if (activeProviderRef.current === target) setListError("モデル一覧を取得できませんでした。");
    } finally {
      if (activeProviderRef.current === target) setListLoading(false);
    }
  }

  /** モデルの選択は、その場で端末に保存する（キーとは独立に変更できる）。空＝既定に戻す。 */
  async function handleModelSelect(value: string) {
    if (value === "__custom__") {
      setCustomMode(true);
      setCustomModelInput(savedModel[activeProvider] ?? "");
      return;
    }
    setCustomMode(false);
    await saveChatModel(value, activeProvider);
    setSavedModel((prev) => ({ ...prev, [activeProvider]: value.trim() || undefined }));
  }

  async function handleCustomModelChange(value: string) {
    setCustomModelInput(value);
    // ヘッダーに載せられない文字（ゼロ幅スペース等）を含む値は保存しない
    // （送れない選択を残すと、会話リクエスト側でヘッダーを作れず失敗するため）。
    const toSave = isSafeApiKeyHeaderValue(value.trim()) ? value : "";
    await saveChatModel(toSave, activeProvider);
    setSavedModel((prev) => ({ ...prev, [activeProvider]: toSave.trim() || undefined }));
  }

  /** 今の選択（カスタム入力中はその値）。接続確認では、このモデルで確かめる。 */
  const chosenModel = customMode ? customModelInput.trim() : savedModel[activeProvider];

  function switchTab(next: SupportedProvider) {
    if (next === activeProvider) return;
    setActiveProvider(next);
    setApiKeyInput("");
    setTestStatus("idle");
    setErrorMessage("");
  }

  async function handleTestAndSave() {
    const trimmed = apiKeyInput.trim();
    if (testStatus === "testing") return;
    // 新しく入力されたキーがあればそれを、無ければ保存済みのキーを確かめる
    // （モデルだけ変えた場合も、保存済みのキー＋選んだモデルで確認できるように）。
    const keyToTest = trimmed || (existingStatus[activeProvider] ? await loadApiKey(activeProvider) : undefined);
    if (!keyToTest) return;

    // Beta修正：ヘッダー値として安全でない文字（不可視Unicode等）が混入している場合、
    // fetch()がTypeErrorで失敗し「ネットワークエラー」と誤解される問題への対処。
    // キー自体は書き換えず、送信前に読み取り専用でチェックするだけ。
    if (!isSafeApiKeyHeaderValue(keyToTest)) {
      setTestStatus("error");
      setErrorMessage("APIキーに使用できない文字が含まれています。キーをコピーし直して再入力してください。");
      return;
    }

    setTestStatus("testing");
    setErrorMessage("");
    try {
      const res = await fetch("/api/api-key/test", {
        method: "POST",
        headers: {
          [AI_PROVIDER_HEADER]: activeProvider,
          [API_KEY_HEADER_BY_PROVIDER[activeProvider]]: keyToTest,
          // 選んだモデルがあれば、そのモデルで確かめる（モデル名の誤りを設定時点で検出するため）。
          ...(chosenModel ? { [AI_MODEL_HEADER]: chosenModel } : {}),
        },
      });
      const data = (await res.json()) as { ok: boolean; error?: string };
      if (!res.ok || !data.ok) {
        setTestStatus("error");
        setErrorMessage(data.error ?? "接続確認に失敗しました。");
        return;
      }
      // 接続確認に成功した場合のみIndexedDBへ保存する（無効なキーを保存しないため）。
      // 新しいキーの入力が無い場合は、保存済みのキーを上書きしない。
      if (trimmed) await saveApiKey(trimmed, activeProvider);
      setApiKeyInput("");
      setTestStatus("idle");
      onSaved(activeProvider);
    } catch (error) {
      console.error("Failed to verify API key", error);
      setTestStatus("error");
      setErrorMessage("接続確認に失敗しました。ネットワークを確認してください。");
    }
  }

  const info = PROVIDER_INFO[activeProvider];

  return (
    <div className="relative flex h-dvh flex-col items-center justify-center gap-8 bg-[var(--background)] px-5 py-8 text-[var(--foreground)]">
      <div className="flex w-full max-w-md flex-col gap-6">
        <div className="flex flex-col gap-2 text-center">
          <p className="text-xl text-stone-800 dark:text-stone-100">APIキーの設定</p>
          <p className="text-sm leading-relaxed text-stone-500 dark:text-stone-400">{info.intro}</p>
        </div>

        <div className="flex justify-center gap-2">
          {(Object.keys(PROVIDER_INFO) as SupportedProvider[]).map((key) => (
            <button
              key={key}
              type="button"
              onClick={() => switchTab(key)}
              className={`rounded-full border px-4 py-1.5 text-sm transition ${
                activeProvider === key
                  ? "border-stone-800 bg-stone-800 text-stone-50 dark:border-stone-200 dark:bg-stone-200 dark:text-stone-900"
                  : "border-stone-300/70 text-stone-500 hover:bg-stone-900/5 dark:border-stone-700/70 dark:text-stone-400 dark:hover:bg-white/5"
              }`}
            >
              {PROVIDER_INFO[key].label}
              {existingStatus[key] && activeProvider !== key ? "（設定済み）" : ""}
            </button>
          ))}
        </div>

        <div className="flex flex-col gap-1.5 rounded-2xl border border-stone-300/70 bg-white/70 px-4 py-3 text-xs leading-relaxed text-stone-500 dark:border-stone-700/70 dark:bg-stone-900/60 dark:text-stone-400">
          <p>・{info.accountNote}</p>
          <p>・ここで入力したAPIキーはこのブラウザにのみ保存されます。会話の生成のたびに、キーと会話の内容はTsumugiのサーバーを経由してAI提供者へ送られますが、運営が保持することはありません</p>
          <p>・自分のAPIキーを設定した場合、その利用料金・クォータはあなたのアカウントに紐づきます</p>
        </div>

        <div className="flex items-center justify-center gap-4">
          <a
            href={info.getKeyUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="text-center text-xs text-stone-500 underline decoration-stone-300 underline-offset-4 transition hover:text-stone-700 dark:text-stone-400 dark:decoration-stone-700 dark:hover:text-stone-200"
          >
            {info.getKeyLabel}
          </a>
          <button
            type="button"
            onClick={() => setHelpOpen(true)}
            className="text-center text-xs text-stone-400 underline decoration-stone-300 underline-offset-4 transition hover:text-stone-600 dark:text-stone-500 dark:decoration-stone-700 dark:hover:text-stone-300"
          >
            APIキーとは？
          </button>
        </div>

        {existingStatus[activeProvider] && (
          <p className="text-center text-xs text-stone-400 dark:text-stone-500">
            {info.label}のAPIキーは設定済みです。新しく入力すると上書きされます。
          </p>
        )}

        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-2 rounded-2xl border border-stone-300/70 bg-white/70 p-2 shadow-sm dark:border-stone-700/70 dark:bg-stone-900/60">
            <input
              type={showKey ? "text" : "password"}
              value={apiKeyInput}
              onChange={(event) => setApiKeyInput(event.target.value)}
              placeholder={info.inputPlaceholder}
              className="min-w-0 flex-1 bg-transparent px-2 py-2 text-sm outline-none placeholder:text-stone-400"
            />
            <button
              type="button"
              onClick={() => setShowKey((prev) => !prev)}
              className="shrink-0 px-2 text-xs text-stone-400 transition hover:text-stone-600 dark:text-stone-500 dark:hover:text-stone-300"
            >
              {showKey ? "隠す" : "表示"}
            </button>
          </div>

          <button
            type="button"
            onClick={() => void handleTestAndSave()}
            disabled={(!apiKeyInput.trim() && !existingStatus[activeProvider]) || testStatus === "testing"}
            className="shrink-0 rounded-xl bg-stone-800 px-4 py-2 text-sm text-stone-50 transition disabled:opacity-40 dark:bg-stone-200 dark:text-stone-900"
          >
            {testStatus === "testing" ? "接続を確認しています…" : "接続確認"}
          </button>

          {testStatus === "error" && (
            <p className="text-xs text-red-600 dark:text-red-400">{errorMessage}</p>
          )}

        </div>

        <div className="flex flex-col gap-2">
          <p className="text-sm text-stone-700 dark:text-stone-200">モデル</p>
          <div className="flex items-center gap-2">
            <select
              value={customMode ? "__custom__" : (savedModel[activeProvider] ?? "")}
              onChange={(event) => void handleModelSelect(event.target.value)}
              className="min-w-0 flex-1 rounded-2xl border border-stone-300/70 bg-white/70 px-3 py-2.5 text-sm shadow-sm outline-none dark:border-stone-700/70 dark:bg-stone-900/60"
            >
              <option value="">既定（{DEFAULT_MODEL_ID[activeProvider]}）</option>
              {modelOptionsFor(modelList, savedModel[activeProvider]).map((model) => (
                <option key={model} value={model}>
                  {model}
                </option>
              ))}
              <option value="__custom__">カスタム（直接入力）</option>
            </select>
            <button
              type="button"
              onClick={() => void handleRefreshModelList()}
              disabled={listLoading || (!apiKeyInput.trim() && !existingStatus[activeProvider])}
              className="shrink-0 rounded-xl border border-stone-300/70 px-3 py-2 text-xs text-stone-500 transition disabled:opacity-40 hover:bg-stone-900/5 dark:border-stone-700/70 dark:text-stone-400 dark:hover:bg-white/5"
            >
              {listLoading ? "取得中…" : "一覧を更新"}
            </button>
          </div>

          {customMode && (
            <input
              type="text"
              value={customModelInput}
              onChange={(event) => void handleCustomModelChange(event.target.value)}
              placeholder="モデル名を入力"
              className="rounded-2xl border border-stone-300/70 bg-white/70 px-3 py-2.5 text-sm shadow-sm outline-none placeholder:text-stone-400 dark:border-stone-700/70 dark:bg-stone-900/60"
            />
          )}

          <p className="text-xs text-stone-400 dark:text-stone-500">
            {listFetchedAt
              ? `${new Date(listFetchedAt).toLocaleDateString("ja-JP")}に取得したモデル一覧です`
              : "内蔵の一覧です。APIキーを設定すると、最新のモデル一覧を取得できます"}
          </p>
          <p className="text-xs text-stone-400 dark:text-stone-500">
            選んだモデルが使われるのは、あなたのAPIキーで使う場合だけです
          </p>
          {listError && <p className="text-xs text-red-600 dark:text-red-400">{listError}</p>}
        </div>
      </div>

      {onClose && <PanelCloseButton floating onClick={onClose} onHome={onHome} onCalendar={onCalendar} />}
      {helpOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 px-5"
          onClick={() => setHelpOpen(false)}
        >
          <div
            className="flex max-h-[80dvh] w-full max-w-md flex-col gap-4 overflow-y-auto rounded-2xl bg-[var(--background)] p-6 text-sm leading-relaxed text-stone-700 shadow-lg dark:text-stone-300"
            onClick={(event) => event.stopPropagation()}
          >
            <p className="text-base text-stone-800 dark:text-stone-100">APIキーとは？</p>

            <div className="flex flex-col gap-1">
              <p className="text-stone-800 dark:text-stone-100">API・APIキーについて</p>
              <p>
                APIとは、Tsumugiのようなアプリが、Google（Gemini）やOpenAIのAIモデルに
                会話文を送って返答をもらうための仕組みです。APIキーはその利用者本人を
                識別するための、パスワードのような文字列です。
              </p>
            </div>

            <div className="flex flex-col gap-1">
              <p className="text-stone-800 dark:text-stone-100">料金について</p>
              <p>
                Beta版では、選んだAIによっては、Tsumugiが用意したAPIキーで動作する場合があり、
                その場合は自分でAPIキーを用意しなくても利用できます。提供キーが用意されていないAIを使う場合や、
                自分自身のAPIキーを使いたい場合は、あなた自身のAPIキーが必要です。
                その場合、Tsumugiの利用自体に料金は発生しませんが、AIサービス側の利用料金は
                Tsumugiの利用料金とは別に発生します。OpenAIのAPIは基本的に有料利用で
                あり、利用にあたって支払い方法の登録が必要になる場合があります。
                Geminiを含め、料金体系・無料枠・利用条件はサービスによって異なるため、
                利用を始める前に、必ずそれぞれの公式サイトで最新の料金・利用条件を
                ご確認ください。
              </p>
            </div>

            <div className="flex flex-col gap-1">
              <p className="text-stone-800 dark:text-stone-100">安全に使うために</p>
              <p>
                ここで入力したあなた自身のAPIキーは、このブラウザのIndexedDBにのみ保存されます。
                会話の生成のたびに、キーと会話の内容はTsumugiのサーバーを経由してAI提供者へ
                送られますが、運営が保持することはありません。ただし、APIキーが流出すると
                第三者があなたのアカウントでAPIを利用できてしまうため、他人と共有したり、
                公開されるノート・リポジトリなどに貼り付けたりしないよう注意してください。
              </p>
            </div>

            <button
              type="button"
              onClick={() => setHelpOpen(false)}
              className="mt-2 self-end rounded-full border border-stone-300/70 px-4 py-1.5 text-xs text-stone-600 transition hover:bg-stone-900/5 dark:border-stone-600/60 dark:text-stone-300 dark:hover:bg-white/5"
            >
              閉じる
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
