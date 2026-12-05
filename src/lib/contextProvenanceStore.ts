"use client";
/**
 * P1-F: the per-route provenance of recent chat turns (`?debugLog=1` only), kept in this tab's memory and nowhere else: no localStorage, no IndexedDB,
 * no Vault, nothing sent anywhere. It is gone on reload. At most MAX_TURNS turns.
 */
import type { ContextProvenance, ReflectionTrace } from "./chatContextProvenance";
import type { ProfileFactExplanation } from "./profile";

export interface ContextProvenanceRecord {
  sent: ContextProvenance;
  accepted: ContextProvenance | null;
  reflection: ReflectionTrace | null;
  /** Personal Profile の選択の説明（診断のときだけ。slot・カテゴリ・理由・実測値だけ。本文は含めない） */
  profileSelection?: ProfileFactExplanation[] | null;
}

const MAX_TURNS = 20;
const records = new Map<string, ContextProvenanceRecord>();

export function rememberContextProvenance(turnTimestamp: string, record: ContextProvenanceRecord): void {
  records.delete(turnTimestamp);
  records.set(turnTimestamp, record);
  while (records.size > MAX_TURNS) records.delete(records.keys().next().value as string);
}

export function contextProvenanceFor(turnTimestamp: string): ContextProvenanceRecord | undefined {
  return records.get(turnTimestamp);
}
