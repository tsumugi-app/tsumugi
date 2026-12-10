/**
 * 人物名の照合キーと、その照合候補（修正 T1：敬称・検索の修正）。
 *
 * ここで扱うのは「照合」だけ。保存名・groupingKey・人物の同一性は一切変えない
 * （人物の束ね直しは従来どおり本人の確定した別名だけ。personAlias.ts）。
 *
 * 「お／御」の丁寧接頭辞は、保存名と発言で有無が揺れる（保存名「お義父さん」× 発言「義父の病気」）。
 * そのため、既知のキーに対してだけ「お／御を外した形」を照合候補として追加する。
 * 意味を変える接頭要素（「義」など）は対象にしない（外すのは「お／御」だけ）。
 * 候補が衝突する場合（外した形が別の既知のキーと一致する／2つ以上のキーから同じ形が作られる）は、
 * 候補を捨てて完全一致に倒す（fail-closed。父／義父・母／義母のような近接ペアを誤って同一人物にしない）。
 */

/** 人物名の照合キー：NFKC・空白除去のうえ、末尾の敬称（さん等）を、残りが2文字以上のときだけ外す。 */
export function personNameKey(name: string): string {
  const base = name.normalize("NFKC").replace(/\s+/g, "").trim();
  const stripped = base.replace(/(さん|ちゃん|くん|君|様|氏)$/, "");
  return Array.from(stripped).length >= 2 ? stripped : base;
}

/** 「お／御」を外した形。残りが2文字未満なら null（1文字は候補にしない。「お父」→「父」は作らない）。 */
export function stripPolitePrefix(key: string): string | null {
  const chars = Array.from(key ?? "");
  if (chars[0] !== "お" && chars[0] !== "御") return null;
  const rest = chars.slice(1).join("");
  return Array.from(rest).length >= 2 ? rest : null;
}

/**
 * 各キーの照合候補（元のキー＋、衝突しない場合だけ「お／御」を外した形）。
 * 候補は既知のキーに対してだけ作り、衝突したらその候補は捨てる（完全一致のみに倒す）。
 */
export function personMatchKeys(keys: readonly string[]): Map<string, string[]> {
  const unique = [...new Set(keys)];
  const keySet = new Set(unique);
  const strippedCount = new Map<string, number>();
  for (const key of unique) {
    const stripped = stripPolitePrefix(key);
    if (stripped !== null) strippedCount.set(stripped, (strippedCount.get(stripped) ?? 0) + 1);
  }
  const result = new Map<string, string[]>();
  for (const key of unique) {
    const stripped = stripPolitePrefix(key);
    const usable = stripped !== null && !keySet.has(stripped) && (strippedCount.get(stripped) ?? 0) === 1;
    result.set(key, usable ? [key, stripped] : [key]);
  }
  return result;
}
