/**
 * Provider差し替えの責務をここに閉じ込める。
 * - 送り先のAIは、要求が`X-AI-Provider`で名指ししたものだけ（利用者が選んだAI）。名指しのない要求に既定のAIは無い
 * - Providerごとの実装（geminiProvider/openaiProvider）の取得
 * - APIキー・モデル名のprovider別解決
 * route.ts側はここの関数だけを使い、`@google/genai`やGemini固有の詳細を知らない。
 */
import { AI_MODEL_HEADER, AI_PROVIDER_HEADER, API_KEY_HEADER_BY_PROVIDER, USER_KEY_ONLY_HEADER, isSafeApiKeyHeaderValue } from "@/lib/apiKeyHeader";
import { geminiProvider } from "./providers/gemini";
import { openaiProvider } from "./providers/openai";
import type { AIProvider, AIProviderName } from "./types";

export function getProvider(name: AIProviderName): AIProvider {
  switch (name) {
    case "gemini":
      return geminiProvider;
    case "openai":
      return openaiProvider;
    case "claude":
      throw new Error("Claude provider is not implemented yet.");
  }
}

/**
 * Beta提供キー。提供キーはproviderごとにあり、その環境変数が設定されている
 * providerでのみ有効になる（どちらを提供するかは運営の環境変数だけで決まり、
 * 環境変数を外せばそのproviderの提供は止まる。コードの変更は要らない）。
 * 名指ししたproviderの提供キーだけを使い、別のAIの提供キーへ回ることは無い。
 * 利用者自身のキーがないときだけ使う。
 */
const API_KEY_ENV_FALLBACK: Partial<Record<AIProviderName, string | undefined>> = {
  gemini: process.env.GOOGLE_API_KEY,
  openai: process.env.OPENAI_API_KEY,
};

/**
 * `allowEnvFallback: false`はapi-key/test/route.ts専用（検証中のキー自体を
 * 使わせたいので、サーバーの既定キーへ黙ってフォールバックしてはいけない）。
 * `USER_KEY_ONLY_HEADER`付きの要求（自動の処理）も同じく、運営側のキーを使わない。
 */
export function resolveApiKey(
  request: Request,
  provider: AIProviderName,
  options?: { allowEnvFallback?: boolean }
): string | undefined {
  const headerName = API_KEY_HEADER_BY_PROVIDER[provider];
  const fromHeader = headerName ? request.headers.get(headerName)?.trim() : undefined;
  if (fromHeader) return fromHeader;
  if (options?.allowEnvFallback === false || request.headers.get(USER_KEY_ONLY_HEADER) === "1") return undefined;
  return API_KEY_ENV_FALLBACK[provider] || undefined;
}

/**
 * 要求が`X-AI-Provider`で名指しした、利用者の選んだAI。AIを使う全てのrouteが、これだけで送り先を決める。
 * 名指しが無い・Tsumugiが呼べないAIの場合はundefinedで、routeは何も送らずに断る（暗黙の既定AIは無い）。
 */
export function resolveRequestedProvider(request: Request): AIProviderName | undefined {
  const raw = request.headers.get(AI_PROVIDER_HEADER)?.trim();
  if (raw === "gemini" || raw === "openai") return raw;
  return undefined;
}

const MODEL_ENV: Partial<Record<AIProviderName, string | undefined>> = {
  gemini: process.env.GEMINI_MODEL,
  openai: process.env.OPENAI_MODEL,
};

/**
 * 裏側処理（Capture・Reflection・抽出・Revisit・Connect・Synthesis）用モデルの
 * 環境変数。会話モデル（MODEL_ENV）と分け、提供キー利用時の運営原価を制御する。
 * 未設定なら裏側も従来通りMODEL_ENV→既定に倒れる（切り戻しは環境変数を外すだけ）。
 */
const BACKGROUND_MODEL_ENV: Partial<Record<AIProviderName, string | undefined>> = {
  gemini: process.env.GEMINI_BACKGROUND_MODEL,
  openai: process.env.OPENAI_BACKGROUND_MODEL,
};

/** 既定モデルは、環境変数で上書きしない限り使われる最小限のフォールバック1つだけにする。 */
const DEFAULT_MODEL: Partial<Record<AIProviderName, string>> = {
  gemini: "gemini-3.1-flash-lite",
  openai: "gpt-6-luna",
};

export function resolveModel(provider: AIProviderName, override?: string): string {
  const model = override ?? MODEL_ENV[provider] ?? DEFAULT_MODEL[provider];
  if (!model) {
    throw new Error(`No default model configured for provider: ${provider}`);
  }
  return model;
}

/**
 * 利用者が設定で選んだモデル（`X-AI-Model`ヘッダー）。各routeが`resolveModel`の
 * overrideとして渡すための解決で、優先順位は「利用者の選択 > 環境変数 > 既定」。
 *
 * 自分のキーのときだけ効く：この要求が利用者自身のキー（キーヘッダー）で動いている
 * 場合に限る。運営側の提供キー（環境変数フォールバック）で動く要求では、利用者が
 * 高いモデル名を送ってきても運営の請求に乗せないよう、選択は無視してundefinedを
 * 返し、運営側の解決（環境変数→既定）に委ねる。`api-key/test`のように検証中の
 * キー自体でしか動かないrouteでも、キーがヘッダーにあるため同じ規則で効く。
 * モデル名としてあり得ない値（長すぎる・ヘッダーに載せられない文字）は選択なしと
 * 同じ扱いにし、黙って既定へ倒す（エラーにはしない）。
 */
export function resolveUserModel(request: Request, provider: AIProviderName): string | undefined {
  const ownKey = request.headers.get(API_KEY_HEADER_BY_PROVIDER[provider])?.trim();
  if (!ownKey) return undefined;
  const model = request.headers.get(AI_MODEL_HEADER)?.trim();
  if (!model || model.length > 200 || !isSafeApiKeyHeaderValue(model)) return undefined;
  return model;
}

/**
 * 裏側処理routeが`resolveModel`のoverrideとして渡すための解決。
 * 自分のキーで動く要求では利用者の選択をそのまま尊重する（resolveUserModel）。
 * 提供キーで動く要求では、裏側用環境変数（OPENAI_BACKGROUND_MODEL等）が
 * 設定されていればそのモデル、未設定ならundefinedを返し、従来の解決
 * （MODEL_ENV→既定）に委ねる。会話routeはこれを使わず従来通り。
 */
export function resolveBackgroundModelOverride(request: Request, provider: AIProviderName): string | undefined {
  const ownKey = request.headers.get(API_KEY_HEADER_BY_PROVIDER[provider])?.trim();
  if (ownKey) return resolveUserModel(request, provider);
  const background = BACKGROUND_MODEL_ENV[provider]?.trim();
  return background || undefined;
}
