/**
 * Memory Synthesis（仮説の生成と配送。生成はセッション終了後、最大1日1回。OFFでも生成済みデータは残る）。
 * 2026-12-30に標準化（全部オン）。既定ONで、`?memorySynthesis=0` を一度開くとこのブラウザではOFFが保存され、`?memorySynthesis=1` で戻る（Memory Timelineと同じ形）。
 * 保存値は "0"（OFF）／"1"（ON）。キーなしはON。ストレージが使えなくてもURL指定はその読み込みで効き、既定はON。
 * OFFのときは従来どおり（この機能の材料は会話に渡らない／生成もしない）。
 */
export const MEMORY_SYNTHESIS_FLAG_KEY = "tsumugi.memorySynthesis";

export function memorySynthesisEnabled(): boolean {
  let param: string | null = null;
  try {
    param = new URLSearchParams(window.location.search).get("memorySynthesis");
  } catch {
    /* no readable URL: fall through to the stored opt-out / default */
  }
  if (param === "1" || param === "0") {
    try {
      window.localStorage.setItem(MEMORY_SYNTHESIS_FLAG_KEY, param);
    } catch {
      /* storage unavailable: the parameter still decides this load */
    }
    return param === "1";
  }
  try {
    return window.localStorage.getItem(MEMORY_SYNTHESIS_FLAG_KEY) !== "0";
  } catch {
    return true;
  }
}
