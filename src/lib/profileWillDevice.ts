/**
 * Personal Profile 本人の意思の管理：端末側（profileWill.ts が規則）。
 * People（personAliasDevice.ts）と同じ置き方：端末側は IndexedDB の settings に Vault ごとのキーで持ち、
 * Vault 側は .tsumugi/profile-will.json と起動時に同期する（意思記録はユーザーデータと一緒に運ばれる）。
 * 読み取り時に適用されるため、古い Memory を復元しても現在の意思で再び濾過される。
 */
"use client";

import { ulid } from "ulid";
import { getVaultIdentityRecord, hasAnyProfileWillDeviceState, readProfileWillRaw, readProfileWillUnavailableRaw, updateProfileWillRaw, writeProfileWillUnavailableRaw } from "./db";
import {
  addWillRecord,
  emptyProfileWillState,
  isProfileWillMissingFileError,
  mergeProfileWillStates,
  parseProfileWillState,
  parseProfileWillStateDetailed,
  parseProfileWillStateStrict,
  releaseWillRecord,
  removeWillRecord,
  serializeProfileWillState,
  type ProfileWillRecord,
  type ProfileWillState,
} from "./profileWill";
import { vaultProjectionPrimitives } from "./vault";
import type { WillReadState } from "./willDelivery";
import { isRecoveryBlockingNormalWrites } from "./vaultRecoveryJournal";
import { withVaultSaveLock } from "./vaultSaveLock";

export const PROFILE_WILL_FILE = "profile-will.json";

interface ProfileWillStoreEnv {
  readState(): Promise<ProfileWillState>;
  /** 読めない既存データがある場合は null（「記録なし」と区別する）。 */
  readStateStrict(): Promise<ProfileWillState | null>;
  updateState<T>(fn: (state: ProfileWillState) => { state: ProfileWillState; result: T }): Promise<T>;
}

export function deviceProfileWillStore(vaultId: string): ProfileWillStoreEnv {
  return {
    async readState() {
      return parseProfileWillState(await readProfileWillRaw(vaultId));
    },
    async readStateStrict() {
      return parseProfileWillStateStrict(await readProfileWillRaw(vaultId));
    },
    updateState<T>(fn: (state: ProfileWillState) => { state: ProfileWillState; result: T }) {
      return updateProfileWillRaw(vaultId, (raw) => {
        // 既存の記録が「存在するのに読めない」状態で上書きすると、読めなかった意思記録ごと
        // 消してしまう。fail-soft な解釈で空として扱わず、書き込み自体を止める（fail-closed）。
        if (raw !== null && raw !== undefined && raw !== "" && parseProfileWillStateStrict(raw) === null) {
          throw new Error("profile will state is unreadable; refusing to overwrite it");
        }
        const out = fn(parseProfileWillState(raw));
        return { value: serializeProfileWillState(out.state), result: out.result };
      });
    },
  };
}

async function currentVaultId(): Promise<string | null> {
  const id = (await getVaultIdentityRecord())?.vaultId;
  return typeof id === "string" && id ? id : null;
}

/** 現在の Vault の意思記録すべて（例外を投げない：読めなければ空）。表示用。 */
export async function loadProfileWillRecords(): Promise<ProfileWillRecord[]> {
  try {
    const vaultId = await currentVaultId();
    return vaultId ? (await deviceProfileWillStore(vaultId).readState()).records : [];
  } catch {
    return [];
  }
}

/**
 * 意思の適用側（前提の配送・Capture の保存判定）用：読み取りに失敗した場合は null を返す。
 * 呼び出し側は null を「記録なし」ではなく「分からない」として扱い、前提を出さない・
 * Profile claim を保存しない側に倒す（拒否されていた前提を復活させない）。
 * Vault 未選択は、そもそも前提が存在しない状態なので空として扱う。
 */
export async function loadProfileWillRecordsStrict(): Promise<ProfileWillRecord[] | null> {
  try {
    const vaultId = await currentVaultId();
    if (!vaultId) return [];
    // Vault 側の意思記録が読めなかったことが分かっている間は、端末側に記録が無くても
    // 「記録なし」とは扱わない（同期が成功して目印が下りるまで fail-closed）。
    if ((await readProfileWillUnavailableRaw(vaultId)) != null) return null;
    const state = await deviceProfileWillStore(vaultId).readStateStrict();
    return state ? state.records : null;
  } catch {
    return null;
  }
}

/**
 * 意思の適用側用の読み取り状態（ラインC段階1）：記録なし／読める／一部だけ読めない／
 * 存在するが読めない、を区別する。Vault 未選択は無条件に「記録なし」としない：
 * 端末側に意思記録の痕跡があるのに現在の Vault が特定できない場合は、以前の意思状態が
 * 不明なものとして fail-closed に倒す（初回利用で痕跡が無い場合だけ「記録なし」）。
 * 読み取り失敗で記録を削除・上書きすることはない（書き込み側の拒否は updateState が担う）。
 */
export async function loadProfileWillState(): Promise<WillReadState> {
  try {
    const vaultId = await currentVaultId();
    if (!vaultId) {
      return (await hasAnyProfileWillDeviceState())
        ? { status: "unreadable", reason: "vault-unselected-unknown" }
        : { status: "absent" };
    }
    if ((await readProfileWillUnavailableRaw(vaultId)) != null) return { status: "unreadable", reason: "vault-unavailable" };
    const raw = await readProfileWillRaw(vaultId);
    if (raw === null || raw === undefined || raw === "") return { status: "absent" };
    if (parseProfileWillStateStrict(raw) === null && parseProfileWillStateDetailed(raw).droppedCount === 0) {
      return { status: "unreadable", reason: "read-failed" };
    }
    const detailed = parseProfileWillStateDetailed(raw);
    if (detailed.droppedCount > 0) {
      return { status: "partially-unreadable", records: detailed.state.records, droppedCount: detailed.droppedCount };
    }
    return detailed.state.records.length === 0 ? { status: "absent" } : { status: "readable", records: detailed.state.records };
  } catch {
    return { status: "unreadable", reason: "read-failed" };
  }
}

/** 意思記録を追加する（端末側。Vault へは次回起動時の同期で書かれる）。 */
export async function addProfileWillRecord(input: {
  kind: ProfileWillRecord["kind"];
  slot?: string;
  category?: string;
  anchorTerms: string[];
  sourceConversationId?: string;
  endedCategoryCurrentAt?: string;
  endedSupersededSlots?: string[];
}): Promise<ProfileWillRecord | { ok: false; reason: "no-vault" }> {
  const vaultId = await currentVaultId();
  if (!vaultId) return { ok: false, reason: "no-vault" };
  return deviceProfileWillStore(vaultId).updateState((state) => {
    const out = addWillRecord(state, input, { newId: ulid, now: new Date().toISOString() });
    return { state: out.state, result: out.record };
  });
}

/** 複数の意思記録をまとめて追加する（Capture で検出した保存拒否など）。 */
export async function addProfileWillRecords(inputs: Parameters<typeof addProfileWillRecord>[0][]): Promise<void> {
  for (const input of inputs) await addProfileWillRecord(input);
}

/** 明示的な再許可（記録を解除する）。 */
export async function releaseProfileWillRecord(id: string): Promise<void> {
  const vaultId = await currentVaultId();
  if (!vaultId) return;
  await deviceProfileWillStore(vaultId).updateState((state) => ({ state: releaseWillRecord(state, id, new Date().toISOString()), result: undefined }));
}

/** 意思記録そのものの削除。 */
export async function removeProfileWillRecord(id: string): Promise<void> {
  const vaultId = await currentVaultId();
  if (!vaultId) return;
  await deviceProfileWillStore(vaultId).updateState((state) => ({ state: removeWillRecord(state, id, new Date().toISOString()), result: undefined }));
}

interface ProfileWillVaultEnv {
  readFile(): Promise<string | null>;
  writeFile(text: string): Promise<void>;
  isPairedVault(): Promise<boolean>;
}

export function vaultProfileWillEnv(root: FileSystemDirectoryHandle, vaultId: string): ProfileWillVaultEnv {
  return {
    async readFile() {
      try {
        const dir = await root.getDirectoryHandle(".tsumugi", { create: false });
        return await (await (await dir.getFileHandle(PROFILE_WILL_FILE, { create: false })).getFile()).text();
      } catch (error) {
        // 「ファイルが無い」場合だけ null（記録なし）。読み取りの失敗（権限・I/O 等）を
        // null と取り違えると、同期が既存の意思記録を空として上書きしてしまうため、
        // それ以外のエラーは呼び出し側へ伝播させ、同期を止めて fail-closed を保つ。
        if (isProfileWillMissingFileError(error)) return null;
        throw error;
      }
    },
    async writeFile(text: string) {
      const dir = await root.getDirectoryHandle(".tsumugi", { create: true });
      await vaultProjectionPrimitives.writeFileInDir(dir, PROFILE_WILL_FILE, text, "profile will write");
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

export interface ProfileWillSyncResult {
  merged: number;
  wroteVault: boolean;
}

/** 起動時同期：端末側と Vault 側の意思記録を統合し、両方へ反映する。
 * どちら側も「存在するのに読めない」場合は統合せずに例外で止める（読めなかった記録を
 * 空として扱って上書きし、意思を意図せず失わせない）。呼び出し側が次回起動で再試行する。 */
export async function syncProfileWillWithVault(store: ProfileWillStoreEnv, env: ProfileWillVaultEnv): Promise<ProfileWillSyncResult> {
  const deviceState = await store.readStateStrict();
  if (deviceState === null) throw new Error("profile will device state is unreadable; sync skipped");
  // ペアリングが確認できたフォルダからだけ取り込む（書き戻しだけでなく取り込みも門番する）。
  // 無関係なフォルダの記録を取り込むと、現在の利用者の前提が無関係な意思で抑えられてしまう。
  // 確認できない場合は同期自体を止め、fail-closed の目印に委ねる（次回起動で再試行する）。
  if (!(await env.isPairedVault())) throw new Error("profile will vault pairing is not verified; sync skipped");
  const vaultText = await env.readFile();
  const vaultState = vaultText === null ? emptyProfileWillState() : parseProfileWillStateStrict(vaultText);
  if (vaultState === null) throw new Error("profile will vault file is unreadable; sync skipped");
  // 統合はトランザクションの中で「現在の」端末状態に対して行う。先に読んだスナップショットで
  // 上書きすると、Vault 読み取り待ちの間に別タブで追加・解除された意思を失わせたり、
  // 解除済みのものを復活させたりする。Vault への書き戻しも、統合後の最終状態を使う。
  let finalState = deviceState;
  await store.updateState((current) => {
    finalState = mergeProfileWillStates(current, vaultState);
    return { state: finalState, result: undefined };
  });
  const finalText = serializeProfileWillState(finalState);
  let wroteVault = false;
  if (vaultText !== finalText) {
    await env.writeFile(finalText);
    wroteVault = true;
  }
  return { merged: finalState.records.length, wroteVault };
}

const WILL_LOCK = "tsumugi-profile-will-sync";

/** 保存基盤の bootstrap の後に呼ぶ。Vault save lock の内側で、タブ間は1つだけ。例外を投げない。
 * 同期に失敗した場合（Vault 側・端末側いずれかの意思記録が読めない場合を含む）は、
 * 「読み取れなかった」という目印を端末に立て、同期が成功するまで適用側を fail-closed に保つ。
 * 目印がないと、端末側に記録がない新しい端末では、読めなかった Vault 側の拒否が無いものとして扱われてしまう。 */
export async function syncProfileWillOnStartup(root: FileSystemDirectoryHandle): Promise<ProfileWillSyncResult | null> {
  const vaultId = await currentVaultId().catch(() => null);
  if (!vaultId) return null;
  const run = () =>
    withVaultSaveLock(async () => syncProfileWillWithVault(deviceProfileWillStore(vaultId), vaultProfileWillEnv(root, vaultId)));
  try {
    const result = typeof navigator !== "undefined" && navigator.locks ? await navigator.locks.request(WILL_LOCK, run) : await run();
    await writeProfileWillUnavailableRaw(vaultId, false).catch(() => undefined);
    return result;
  } catch (error) {
    console.error("[ProfileWill] sync with the Vault failed; the records stay on this device and are tried again at the next start", error);
    await writeProfileWillUnavailableRaw(vaultId, true).catch(() => undefined);
    return null;
  }
}
