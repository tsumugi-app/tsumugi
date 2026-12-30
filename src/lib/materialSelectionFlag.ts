/**
 * 統一材料選定器の実配送（前提＋Retrieval等を予算内で選定）。
 * 2026-12-30に標準化（全部オン）。既定ONで、`?materialSelection=0` を一度開くとこのブラウザではOFFが保存され、`?materialSelection=1` で戻る（Memory Timelineと同じ形）。
 * 保存値は "0"（OFF）／"1"（ON）。キーなしはON。ストレージが使えなくてもURL指定はその読み込みで効き、既定はON。
 * OFFのときは従来どおり（この機能の材料は会話に渡らない／生成もしない）。
 */
export const MATERIAL_SELECTION_FLAG_KEY = "tsumugi.materialSelection";

export function materialSelectionEnabled(): boolean {
  let param: string | null = null;
  try {
    param = new URLSearchParams(window.location.search).get("materialSelection");
  } catch {
    /* no readable URL: fall through to the stored opt-out / default */
  }
  if (param === "1" || param === "0") {
    try {
      window.localStorage.setItem(MATERIAL_SELECTION_FLAG_KEY, param);
    } catch {
      /* storage unavailable: the parameter still decides this load */
    }
    return param === "1";
  }
  try {
    return window.localStorage.getItem(MATERIAL_SELECTION_FLAG_KEY) !== "0";
  } catch {
    return true;
  }
}
