/**
 * 活用経路用の Memory プール取得（入り口再編・単位3）。
 * 利用停止中のメモ由来 Memory を除いて返す（判定は noteMemory.ts）。
 * Vault world lock は呼び出し側の既存作法に従う（ここでは取得しない）。
 * Source の読み取りに失敗した場合は例外を伝播する——判定材料が無いまま
 * 利用停止分を混ぜて返すより、呼び出し側の失敗処理に委ねる方が安全側である。
 */
import { getAllMemoryObjects, getAllSources } from "./db";
import { filterUsableMemories } from "./noteMemory";
import type { MemoryObject } from "./types";

export async function loadUsableMemoryPool(): Promise<MemoryObject[]> {
  const [memories, sources] = await Promise.all([getAllMemoryObjects(), getAllSources()]);
  return filterUsableMemories(memories ?? [], sources ?? []);
}
