/**
 * 設定画面のモデル選択で使う一覧まわりの純粋関数（取得そのものはサーバーの
 * `/api/ai-models` routeが行い、ここは整形・絞り込み・予備一覧だけを持つ）。
 *
 * 一覧の正は「利用者自身のキーでproviderのAPIから取得したもの」。モデルは
 * 増え続けるため、コードに固定した一覧はキー未設定・取得失敗のときの予備
 * （CURATED_MODELS）としてだけ使う。取得した一覧は端末にキャッシュし、
 * 取得日と一緒に保持する（db.tsのRaw保存）。
 */
import type { AIProviderName } from "./types";

/** モデル選択をUIに出すprovider（ClaudeはUIに出さないため対象外）。 */
export type ModelListProvider = Exclude<AIProviderName, "claude">;

/**
 * 選択が無いときの既定モデル（表示用）。サーバー側の正は resolve.ts の
 * DEFAULT_MODEL で、値はそちらと揃える。
 */
export const DEFAULT_MODEL_ID: Record<ModelListProvider, string> = {
  gemini: "gemini-3.1-flash-lite",
  openai: "gpt-6-luna",
};

/**
 * 内蔵の予備一覧（2026-12時点の主要モデル）。取得できない場合にだけ使うため、
 * 網羅はしない。新しいモデルは取得した一覧かカスタム入力で選べる。
 */
export const CURATED_MODELS: Record<ModelListProvider, string[]> = {
  gemini: ["gemini-3.1-flash-lite", "gemini-3.8-flash", "gemini-3.5-flash-lite", "gemini-3.1-pro-preview"],
  openai: ["gpt-6-luna", "gpt-6-sol", "gpt-6.1-terra", "gpt-6.1-sol", "gpt-5.4-mini", "gpt-4.1-mini"],
};

/**
 * OpenAIの一覧API（GET /v1/models）は能力のメタデータを返さないため、IDの形だけで
 * 会話・文章生成に使えるモデルへ保守的に絞る。接頭辞が会話系の系統（gpt- / chatgpt- /
 * o数字）で、非会話の用途を示す部分文字列を含まないものだけを残す。迷うものは落とす
 * （落としたモデルもカスタム入力では選べる）。
 */
const OPENAI_EXCLUDED_PARTS = [
  "embedding", // 埋め込み専用
  "whisper", // 音声認識専用
  "tts", // 音声合成専用
  "dall-e", // 画像生成専用
  "moderation", // モデレーション専用
  "image", // 画像生成・編集専用
  "realtime", // Realtime API専用
  "audio", // 音声入出力専用
  "transcribe", // 文字起こし専用
  "sora", // 動画生成専用
  "search", // 検索専用（Chat Completionsでも特殊な応答になる）
  "codex", // Responses APIのコーディング専用
  "computer-use", // 画面操作専用
  "deep-research", // Responses APIの調査専用
  "instruct", // 旧来の補完専用
];

/**
 * 構造化出力（response_format の json_schema）に対応しない旧世代。
 * Structured Outputs は gpt-4o の 2024-08-06 スナップショット以降の機能で、
 * それ以前の世代は JSON モード（json_object）までしか対応しない。このアプリの
 * generateStructured（Capture/Connect/Reflection 等）は json_schema を無条件に
 * 送るため、これらを選ぶと会話はできても構造化の呼び出しが壊れる。一覧からは
 * 落とす（カスタム入力で選ぶことは妨げない）。
 */
const OPENAI_NO_STRUCTURED_OUTPUT: RegExp[] = [
  /^gpt-3\.5/, // gpt-3.5 系は全スナップショットが json_schema 非対応
  /^gpt-4($|-)/, // gpt-4 無印・そのスナップショット・ターボ系（gpt-4o / gpt-4.1 等は対象外）
  /^gpt-4o-2024-05-13$/, // gpt-4o の初期スナップショットだけは json_schema 非対応
  /^o1-(mini|preview)/, // o1-mini / o1-preview は response_format 自体に非対応（o1 本体は対応）
];

export function filterOpenAIModelIds(ids: string[]): string[] {
  const kept = ids.filter((id) => {
    if (typeof id !== "string" || id.startsWith("ft:")) return false; // ft: は個人のファインチューニング（カスタム入力で選べる）
    if (!/^(gpt-|chatgpt-|o[0-9])/.test(id)) return false;
    if (OPENAI_NO_STRUCTURED_OUTPUT.some((pattern) => pattern.test(id))) return false;
    // Responses API 専用の pro 系（gpt-5-pro / o1-pro / o3-pro 等）は、このアプリの
    // 接続（Chat Completions）では使えないため落とす。末尾一致だけでは日付付き
    // スナップショット（gpt-5-pro-2025-10-06 等）を取りこぼすため、日付サフィックスを
    // 外した素のIDで判定する。他の除外規則は部分文字列・接頭辞の判定なので、日付付き
    // スナップショットでもそのまま効く（例：computer-use-preview-2025-03-11）。
    const baseId = id.replace(/-\d{4}-\d{2}-\d{2}$/, "");
    if (/-pro$/.test(baseId)) return false;
    const lower = id.toLowerCase();
    return !OPENAI_EXCLUDED_PARTS.some((part) => lower.includes(part));
  });
  // 新しい世代が上に来やすいよう、IDの降順にする（完全な新旧判定ではない）。
  return [...new Set(kept)].sort().reverse();
}

/** Geminiの一覧API（ListModels）の1件分。使う項目だけを型にする。 */
export interface GeminiModelEntry {
  name?: unknown;
  supportedGenerationMethods?: unknown;
}

const GEMINI_EXCLUDED_PARTS = [
  "embedding", // 埋め込み専用
  "image", // 画像生成専用（generateContentでも画像が主用途）
  "tts", // 音声合成専用
  "live", // Live API専用
  "aqa", // 質問応答の評価専用
  "robotics", // ロボティクス専用
  "computer-use", // 画面操作専用
];

/**
 * Geminiの一覧は `supportedGenerationMethods` を返すため、文章生成
 * （generateContent）に対応するものだけを残し、`models/` 接頭辞を外してIDにする。
 * さらに画像・音声など会話以外の用途が名前に出るものと、gemini系統以外の
 * モデル（gemma等）は保守的に落とす（カスタム入力では選べる）。
 */
export function filterGeminiModels(models: GeminiModelEntry[]): string[] {
  const kept: string[] = [];
  for (const entry of models) {
    if (typeof entry?.name !== "string" || !entry.name.startsWith("models/")) continue;
    const methods = Array.isArray(entry.supportedGenerationMethods) ? entry.supportedGenerationMethods : [];
    if (!methods.includes("generateContent")) continue;
    const id = entry.name.slice("models/".length);
    if (!id.startsWith("gemini-")) continue;
    const lower = id.toLowerCase();
    if (GEMINI_EXCLUDED_PARTS.some((part) => lower.includes(part))) continue;
    kept.push(id);
  }
  return [...new Set(kept)].sort().reverse();
}

/** 端末にキャッシュする取得済み一覧（db.tsにはJSON文字列のまま保存する）。 */
export interface ModelListCache {
  models: string[];
  /** 取得日（ISO文字列）。画面に「いつ取得した一覧か」を出すために持つ。 */
  fetchedAt: string;
}

export function serializeModelListCache(models: string[], fetchedAt: Date = new Date()): string {
  return JSON.stringify({ models, fetchedAt: fetchedAt.toISOString() });
}

/** 壊れたキャッシュは「キャッシュなし」と同じ扱いにし、予備一覧へ倒す。 */
export function parseModelListCache(raw: string | undefined): ModelListCache | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<ModelListCache>;
    if (!Array.isArray(parsed.models) || parsed.models.length === 0 || !parsed.models.every((m) => typeof m === "string")) return undefined;
    if (typeof parsed.fetchedAt !== "string") return undefined;
    return { models: parsed.models, fetchedAt: parsed.fetchedAt };
  } catch {
    return undefined;
  }
}

/**
 * 選択肢の一覧。保存済みの選択が一覧に無い場合（カスタム入力や、一覧の更新で
 * 消えたモデル）でも、その選択自体は先頭に足して選べる状態を保つ。
 */
export function modelOptionsFor(list: string[], current: string | undefined): string[] {
  return current && !list.includes(current) ? [current, ...list] : [...list];
}
