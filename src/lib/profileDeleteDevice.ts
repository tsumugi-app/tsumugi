/**
 * 前提の削除（端末側）：撤回（retract）の意思記録を先に残し、そのうえで根拠 claim を
 * 全 Memory から物理的に取り除いて outbox 経由で保存先へ書き戻す。
 * 意思記録が先にあるため、書き戻しが失敗・遅延しても前提としては出ず、
 * 再形成・古いデータの復元でも復活しない（読み取り時適用）。
 * 「使わない」（refuse-use）とは別操作で、こちらは前提そのものを無くす。
 *
 * 全体を Vault 世代確認付きの共有ロック（withVaultWorldRead）で囲む：別タブで
 * 保存先を切り替えた後の古いタブで「消す」を押しても、切り替え先 Vault の
 * 同じ事実を消してしまわないよう、世代が表示時点と違う場合は実行せず止める。
 * ロックの内側（意思記録・読み取り・書き戻し）から同名ロックを再要求しないこと
 * （vaultWorldLock.ts のデッドロック回避原則）。
 */
"use client";

import { getAllMemoryObjects, putMemoryObjectWithOutbox } from "./db";
import { removeProfileFactClaims, type ProfileFact } from "./profile";
import { endedCategoryCurrentMarker } from "./profileWill";
import { addProfileWillRecord } from "./profileWillDevice";
import { withVaultWorldRead } from "./vaultWorldLock";

export async function deleteProfileFact(fact: ProfileFact): Promise<void> {
  await withVaultWorldRead(async () => {
    await addProfileWillRecord({
      kind: "retract",
      slot: fact.slot,
      category: fact.category,
      // 照合の断片は値まで。前提の文そのものは意思の記録に複写しない。
      anchorTerms: [fact.value].filter((x): x is string => typeof x === "string" && x.length > 0),
      // 現在値だった住まい・職業を消す場合は、置換済みの旧値が現在値へ戻らないよう
      // 現在値が終わった履歴だけを残す（消す事実そのものは残さない）。
      endedCategoryCurrentAt: endedCategoryCurrentMarker(fact, new Date().toISOString()),
    });
    const all = await getAllMemoryObjects();
    const updated = removeProfileFactClaims(all, fact, new Date().toISOString());
    for (const memory of updated) await putMemoryObjectWithOutbox(memory);
  });
}
