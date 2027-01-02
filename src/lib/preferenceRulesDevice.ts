/**
 * 希望ルールの端末側（preferenceRules.ts が規則）。
 * 意思記録（profileWillDevice.ts）と同じ置き方：端末側は IndexedDB の settings に
 * Vault ごとのキーで持ち、Vault 側は .tsumugi/preference-rules.json と起動時に同期する。
 * 読めない既存データは上書きせず、配信・形成を止める（fail-closed）。
 */
"use client";

import { ulid } from "ulid";
import {
  getVaultIdentityRecord,
  loadHomeQuestionStateRaw,
  readPreferenceRulesRaw,
  readPreferenceRulesUnavailableRaw,
  saveHomeQuestionStateRaw,
  updatePreferenceRulesRaw,
  writePreferenceRulesUnavailableRaw,
} from "./db";
import {
  addPreferenceRule,
  emptyPreferenceRulesState,
  isPreferenceRulesMissingFileError,
  markPreferenceRuleDone,
  mergePreferenceRulesStates,
  parsePreferenceRulesStateStrict,
  removePreferenceRule,
  renamePreferenceRule,
  serializePreferenceRulesState,
  setPreferenceRuleEnabled,
  setRuleHistoryMemo,
  type RuleHistoryMemo,
  type AddRuleResult,
  type PreferenceRuleCandidate,
  type PreferenceRulesState,
} from "./preferenceRules";
import { parseHomeQuestionState, type HomeQuestionState } from "./homePersonalQuestion";
import { vaultProjectionPrimitives } from "./vault";
import { isRecoveryBlockingNormalWrites } from "./vaultRecoveryJournal";
import { withVaultSaveLock } from "./vaultSaveLock";

export const PREFERENCE_RULES_FILE = "preference-rules.json";

interface PreferenceRulesStoreEnv {
  readStateStrict(): Promise<PreferenceRulesState | null>;
  updateState<T>(fn: (state: PreferenceRulesState) => { state: PreferenceRulesState; result: T }): Promise<T>;
}

export function devicePreferenceRulesStore(vaultId: string): PreferenceRulesStoreEnv {
  return {
    async readStateStrict() {
      return parsePreferenceRulesStateStrict(await readPreferenceRulesRaw(vaultId));
    },
    updateState<T>(fn: (state: PreferenceRulesState) => { state: PreferenceRulesState; result: T }) {
      return updatePreferenceRulesRaw(vaultId, (raw) => {
        if (raw !== null && raw !== undefined && raw !== "" && parsePreferenceRulesStateStrict(raw) === null) {
          throw new Error("preference rules state is unreadable; refusing to overwrite it");
        }
        const out = fn(parsePreferenceRulesStateStrict(raw) ?? emptyPreferenceRulesState());
        return { value: serializePreferenceRulesState(out.state), result: out.result };
      });
    },
  };
}

async function currentVaultId(): Promise<string | null> {
  const id = (await getVaultIdentityRecord())?.vaultId;
  return typeof id === "string" && id ? id : null;
}

/**
 * 配信・形成・表示用の読み取り。読めない／Vault側が読めなかった目印がある場合は null
 * （「ルールなし」と取り違えず、発火・形成を止める）。Vault未選択はルールなしとして扱う。
 */
export async function loadPreferenceRulesState(): Promise<PreferenceRulesState | null> {
  try {
    const vaultId = await currentVaultId();
    if (!vaultId) return { ...emptyPreferenceRulesState(), persistenceAvailable: false };
    if ((await readPreferenceRulesUnavailableRaw(vaultId)) != null) return null;
    return await devicePreferenceRulesStore(vaultId).readStateStrict();
  } catch {
    return null;
  }
}

export async function addPreferenceRuleFromCandidate(
  candidate: PreferenceRuleCandidate,
  sourceConversationId?: string
): Promise<AddRuleResult | { ok: false; reason: "no-vault" | "unreadable" }> {
  const vaultId = await currentVaultId();
  if (!vaultId) return { ok: false, reason: "no-vault" };
  if ((await readPreferenceRulesUnavailableRaw(vaultId)) != null) return { ok: false, reason: "unreadable" };
  try {
    return await devicePreferenceRulesStore(vaultId).updateState((state) => {
      const out = addPreferenceRule(state, candidate, {
        newId: ulid,
        now: new Date().toISOString(),
        sourceConversationId,
      });
      return { state: out.ok ? out.state : state, result: out };
    });
  } catch {
    return { ok: false, reason: "unreadable" };
  }
}

export async function setPreferenceRuleEnabledOnDevice(id: string, enabled: boolean): Promise<void> {
  const vaultId = await currentVaultId();
  if (!vaultId) return;
  await devicePreferenceRulesStore(vaultId).updateState((state) => ({
    state: setPreferenceRuleEnabled(state, id, enabled, new Date().toISOString()),
    result: undefined,
  }));
}

export async function removePreferenceRuleOnDevice(id: string): Promise<void> {
  const vaultId = await currentVaultId();
  if (!vaultId) return;
  await devicePreferenceRulesStore(vaultId).updateState((state) => ({
    state: removePreferenceRule(state, id, new Date().toISOString()),
    result: undefined,
  }));
}

export async function renamePreferenceRuleOnDevice(id: string, displayTitle: string): Promise<void> {
  const vaultId = await currentVaultId();
  if (!vaultId) return;
  await devicePreferenceRulesStore(vaultId).updateState((state) => ({
    state: renamePreferenceRule(state, id, displayTitle, new Date().toISOString()),
    result: undefined,
  }));
}

export async function saveRuleHistoryMemoOnDevice(id: string, memo: RuleHistoryMemo): Promise<void> {
  const vaultId = await currentVaultId();
  if (!vaultId) return;
  await devicePreferenceRulesStore(vaultId).updateState((state) => ({
    state: setRuleHistoryMemo(state, id, memo),
    result: undefined,
  }));
}

export async function markPreferenceRuleDoneOnDevice(id: string, date: string, reply?: string): Promise<void> {
  const vaultId = await currentVaultId();
  if (!vaultId) return;
  await devicePreferenceRulesStore(vaultId).updateState((state) => ({
    state: markPreferenceRuleDone(state, id, date, new Date().toISOString(), reply),
    result: undefined,
  }));
}

// ---------------------------------------------------------------------------
// ホームのパーソナル質問の表示状態（端末のみ）
// ---------------------------------------------------------------------------

export async function loadHomeQuestionState(): Promise<HomeQuestionState> {
  try {
    return parseHomeQuestionState(await loadHomeQuestionStateRaw());
  } catch {
    return { answeredIds: [] };
  }
}

export async function saveHomeQuestionState(state: HomeQuestionState): Promise<void> {
  await saveHomeQuestionStateRaw(JSON.stringify(state)).catch(() => undefined);
}

// ---------------------------------------------------------------------------
// Vault 同期（意思記録と同じ門番：ペアリング確認・読めない側は上書きしない）
// ---------------------------------------------------------------------------

interface PreferenceRulesVaultEnv {
  readFile(): Promise<string | null>;
  writeFile(text: string): Promise<void>;
  isPairedVault(): Promise<boolean>;
}

export function vaultPreferenceRulesEnv(root: FileSystemDirectoryHandle, vaultId: string): PreferenceRulesVaultEnv {
  return {
    async readFile() {
      try {
        const dir = await root.getDirectoryHandle(".tsumugi", { create: false });
        return await (await (await dir.getFileHandle(PREFERENCE_RULES_FILE, { create: false })).getFile()).text();
      } catch (error) {
        if (isPreferenceRulesMissingFileError(error)) return null;
        throw error;
      }
    },
    async writeFile(text: string) {
      const dir = await root.getDirectoryHandle(".tsumugi", { create: true });
      await vaultProjectionPrimitives.writeFileInDir(dir, PREFERENCE_RULES_FILE, text, "preference rules write");
    },
    async isPairedVault() {
      try {
        if (await isRecoveryBlockingNormalWrites()) return false;
        const paired = (await getVaultIdentityRecord())?.vaultId;
        if (!paired || paired !== vaultId) return false;
        const dir = await root.getDirectoryHandle(".tsumugi", { create: false });
        const text = await (await (await dir.getFileHandle("vault-identity.json", { create: false })).getFile()).text();
        const onDisk = (JSON.parse(text) as { vaultId?: unknown }).vaultId;
        return typeof onDisk === "string" && onDisk === paired;
      } catch {
        return false;
      }
    },
  };
}

export async function syncPreferenceRulesWithVault(
  store: PreferenceRulesStoreEnv,
  env: PreferenceRulesVaultEnv
): Promise<{ merged: number; wroteVault: boolean }> {
  const deviceState = await store.readStateStrict();
  if (deviceState === null) throw new Error("preference rules device state is unreadable; sync skipped");
  if (!(await env.isPairedVault())) throw new Error("preference rules vault pairing is not verified; sync skipped");
  const vaultText = await env.readFile();
  const vaultState = vaultText === null ? emptyPreferenceRulesState() : parsePreferenceRulesStateStrict(vaultText);
  if (vaultState === null) throw new Error("preference rules vault file is unreadable; sync skipped");
  let finalState = deviceState;
  await store.updateState((current) => {
    finalState = mergePreferenceRulesStates(current, vaultState);
    return { state: finalState, result: undefined };
  });
  const finalText = serializePreferenceRulesState(finalState);
  let wroteVault = false;
  if (vaultText !== finalText) {
    await env.writeFile(finalText);
    wroteVault = true;
  }
  return { merged: finalState.rules.length, wroteVault };
}

const RULES_LOCK = "tsumugi-preference-rules-sync";

/** 保存基盤の bootstrap の後に呼ぶ。例外を投げない。失敗時は目印を立てて配信を止める。 */
export async function syncPreferenceRulesOnStartup(
  root: FileSystemDirectoryHandle
): Promise<{ merged: number; wroteVault: boolean } | null> {
  const vaultId = await currentVaultId().catch(() => null);
  if (!vaultId) return null;
  const run = () =>
    withVaultSaveLock(async () => syncPreferenceRulesWithVault(devicePreferenceRulesStore(vaultId), vaultPreferenceRulesEnv(root, vaultId)));
  try {
    const result = typeof navigator !== "undefined" && navigator.locks ? await navigator.locks.request(RULES_LOCK, run) : await run();
    await writePreferenceRulesUnavailableRaw(vaultId, false).catch(() => undefined);
    return result;
  } catch (error) {
    console.error("[PreferenceRules] sync with the Vault failed; the rules stay on this device and are tried again at the next start", error);
    await writePreferenceRulesUnavailableRaw(vaultId, true).catch(() => undefined);
    return null;
  }
}
