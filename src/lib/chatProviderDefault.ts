/**
 * 利用するAIの既定（2027-01-01）。
 *
 * 提供キーはOpenAI側（会話Sol・裏側Luna）で効くため、まだ何も選んでいない
 * 端末の既定はOpenAIにする。保存済みの選択はそのまま尊重し、勝手に
 * 切り替えない。選択が保存されていない端末でも、自分のGeminiキーが
 * 登録済みなら、これまでどおりGeminiで使う（既定がGeminiだった頃に
 * 自分のキーで使っていた利用者の送り先を変えないため）。
 * "claude"等の扱えない保存値は「選んでいない」と同じに倒す。
 */
export function resolveChatProvider(saved: unknown, hasOwnGeminiKey: boolean): "gemini" | "openai" {
  if (saved === "gemini" || saved === "openai") return saved;
  return hasOwnGeminiKey ? "gemini" : "openai";
}

/**
 * キーの追加・削除で送り先が黙って変わらないよう、選択が未保存の端末では
 * その時点で解決されているAIを保存してからキーを変える（PR #214指摘）。
 * 保存済みの選択がある端末では何も書かない。
 *
 * 削除：削除前の解決をそのまま固定する（自分のGeminiキーを消しても、
 * Geminiで使っていた端末がOpenAIへ切り替わらない）。
 */
export function chatProviderToPersistBeforeApiKeyDeletion(
  saved: unknown,
  hasOwnGeminiKey: boolean,
): "gemini" | "openai" | undefined {
  if (saved === "gemini" || saved === "openai") return undefined;
  return resolveChatProvider(saved, hasOwnGeminiKey);
}

/**
 * 保存：保存後の状態で解決されるAIを固定する。未設定端末でGeminiキーを
 * 保存した場合は、その保存自体がGeminiを選ぶ操作なのでGeminiを固定し、
 * OpenAIキーを保存した場合は、保存前の解決（GeminiキーありならGemini）を
 * 固定する（利用するAIの切替は、保存完了後の明示的な選択に委ねる）。
 */
export function chatProviderToPersistOnApiKeySave(
  saved: unknown,
  savedProvider: string,
  hasOwnGeminiKey: boolean,
): "gemini" | "openai" | undefined {
  if (saved === "gemini" || saved === "openai") return undefined;
  return resolveChatProvider(saved, hasOwnGeminiKey || savedProvider === "gemini");
}
