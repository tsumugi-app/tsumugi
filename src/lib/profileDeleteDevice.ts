/**
 * 前提の削除（端末側）：撤回（retract）の意思記録を先に残し、そのうえで根拠 claim を
 * 全 Memory から物理的に取り除いて outbox 経由で保存先へ書き戻す。
 * 意思記録が先にあるため、書き戻しが失敗・遅延しても前提としては出ず、
 * 再形成・古いデータの復元でも復活しない（読み取り時適用）。
 * 「使わない」（refuse-use）とは別操作で、こちらは前提そのものを無くす。
 */
"use client";

import { getAllMemoryObjects, putMemoryObjectWithOutbox } from "./db";
import { removeProfileFactClaims, type ProfileFact } from "./profile";
import { addProfileWillRecord } from "./profileWillDevice";

export async function deleteProfileFact(fact: ProfileFact): Promise<void> {
  await addProfileWillRecord({
    kind: "retract",
    slot: fact.slot,
    category: fact.category,
    // 照合の断片は値まで。前提の文そのものは意思の記録に複写しない。
    anchorTerms: [fact.value].filter((x): x is string => typeof x === "string" && x.length > 0),
  });
  const all = await getAllMemoryObjects();
  const updated = removeProfileFactClaims(all, fact, new Date().toISOString());
  for (const memory of updated) await putMemoryObjectWithOutbox(memory);
}
