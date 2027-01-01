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
