/**
 * 「控えから戻す」：バックアップZIPを、記録がまだ無い端末にだけ取り込む（オーナー決定 2026-12-20、案A）。
 *
 * 機種変更・紛失・ブラウザのデータ消去からの復旧用。既存の記録とは決して混ぜない：
 * - 端末に会話・Memory・資料・保存待ち・保存状態の台帳のいずれかがある、または意思記録・
 *   削除記録・希望ルール・人物情報に中身がある場合は、取り込みを拒否する（上書き・消した記録の
 *   復活・意思記録の巻き戻しを構造的に起こさないため）。
 * - 保存先にも記録のファイルがある場合は拒否する。新しい保存先の骨組み（管理ファイルの初期状態）、
 *   控えとまったく同じ内容のファイル、そして途中まで進んだ取り込み自身が残し得る残骸（控えが書く
 *   はずのパスにある空ファイル・控えの内容の先頭部分だけが書かれたファイル）だけは上書きを許す。
 *   残骸は控えの内容に含まれない情報を持たないため、上書きで失われるものは無く、同じ控えでの
 *   やり直しが完結する。控えの内容に何かが付け足されたファイルは、本物の記録として拒否する。
 * - 書き込み前にZIP全体を検証する（構造・CRC・目録・照合値・記録の形・ZIP内パス）。検証を通らない
 *   ものは一切書かない。改変されたZIP（中身と照合値を両方書き換えたもの）は照合を通りうるため、
 *   記録の形の検証とパスの検証を別途行い、認証情報らしい設定キーが入っていたら拒否する
 *   （本物の控えにはAPIキーは含まれない）。
 * - 順序は「保存先ファイル → 端末データ（1つのtransaction）」。端末データの置き換えが確定点で、
 *   途中で止まっても端末は空のまま（保存先には控えと同じファイルか、空・部分書き込みの残骸が
 *   残るだけ）なので、同じ控えでもう一度実行すれば続きから完結する。再起動を挟んでも同じ
 *   （起動時同期が立てる「読み取れなかった」目印は記録ではないため、空の判定を妨げない）。
 *   初期化してやり直すこともできる。
 * - 端末固有の調整用キー（epoch等）と認証情報は今の端末のものを残す。旧端末の処理途中状態
 *   （Recovery journal）は持ち込まない。意思記録・削除記録・設定は控えの時点の状態をそのまま戻す。
 * - 実行は world lock の排他区間＋保存ロックの中（配線側）で、detached-write gate を入口で確認する。
 *   取り込み後は画面の状態が古くなるため、呼び出し側が再読み込みする。
 */
import {
  BACKUP_DEVICE_STORES,
  isCredentialSettingKey,
  type BackupDeviceSnapshot,
  type BackupDeviceStore,
} from "./db";
import {
  BACKUP_FORMAT,
  BACKUP_FORMAT_VERSION,
  isBackedUpVaultPath,
  verifyBackupZip,
  type BackupManifest,
  type BackupSummary,
} from "./vaultBackup";
import { readZipEntries, ZipFormatError } from "./zip";
import { writeFileHandleContent } from "./vaultWriter";

export type RestoreRefusalReason =
  | "not-a-backup" // Tsumugiの控えではないファイル
  | "unsupported-version" // 控えだが、このアプリでは読めない形式
  | "corrupt" // 壊れている・途中で欠けている
  | "unsafe-path" // ZIP内のパスが危険（保存先の外を指す等）
  | "invalid-records" // 記録の形が想定と違う（改変の疑いを含む）
  | "device-not-empty" // この端末に既に記録がある
  | "vault-not-empty" // 保存先に既に記録がある
  | "vault-unreadable" // 保存先を読めなかった
  | "busy" // 他の処理が実行中（detached write / ロック取得失敗）
  | "recovery-in-progress" // 修復が進行中
  | "write-failed" // 書き込みに失敗（同じ控えでやり直せる）
  | "error";

export interface RestorePlan {
  manifest: BackupManifest;
  summary: BackupSummary;
  createdAt: string;
  /** 控えの端末データ（検証済み） */
  device: Record<BackupDeviceStore, { key: string; value: unknown }[]>;
  /** 控えの保存先ファイル（保存先相対パス） */
  vaultFiles: { path: string; data: Uint8Array }[];
}

export type RestoreParseResult = { ok: true; plan: RestorePlan } | { ok: false; reason: RestoreRefusalReason };
export type RestoreCheckResult =
  | { ok: true; plan: RestorePlan; /** 保存先へ実際に書くファイルのパス（既に同じ内容のものは除く） */ vaultWrites: string[]; /** 控えに無い初期ファイル（新しい保存先の骨組み等。控えの状態に合わせるため消す） */ vaultDeletes: string[] }
  | { ok: false; reason: RestoreRefusalReason };
export type RestoreApplyResult =
  | { ok: true; summary: BackupSummary; createdAt: string; preservedCredentialKeys: number }
  | { ok: false; reason: RestoreRefusalReason };

export interface RestoreIntoEmptyEnv {
  root: FileSystemDirectoryHandle;
  readDevice(): Promise<BackupDeviceSnapshot>;
  applyDevice(
    stores: Record<BackupDeviceStore, { key: string; value: unknown }[]>,
    options: { preserveSettingKeys: readonly string[]; dropSettingKeys: readonly string[] }
  ): Promise<{ preservedCredentialKeys: number }>;
  /** world lock排他＋保存ロックの区間。取得できなければ { ok: false } */
  withExclusive<T>(fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false }>;
  isDetachedWriteInFlight(): Promise<boolean>;
  isRecoveryBlocking(): Promise<boolean>;
}

/** 今の端末の値を残す設定キー（端末固有の調整用。控え側の値は使わない） */
export const RESTORE_PRESERVE_SETTING_KEYS = [
  "activeVaultEpoch",
  "committedVaultEpoch",
  "vaultWorldJournalVersion",
  "androidOpfsVaultInitialized",
] as const;
/** 控えから持ち込まない設定キー（旧端末の処理途中状態） */
export const RESTORE_DROP_SETTING_KEYS = ["vaultRecoveryJournal"] as const;

const MAX_VAULT_FILES = 20000;
const MAX_DEPTH = 64;
const decoder = new TextDecoder("utf-8", { fatal: true });

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isNonEmptyString = (v: unknown): v is string => typeof v === "string" && v.length > 0;

/** ZIP内パスが安全か：相対パスで、空・`.`・`..` の区切り、バックスラッシュ、制御文字を含まない */
export function isSafeZipPath(path: string): boolean {
  if (!path || path.startsWith("/") || path.includes("\\")) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(path)) return false;
  return path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function validRecordRow(store: BackupDeviceStore, row: unknown): row is { key: string; value: unknown } {
  if (!isRecord(row) || !isNonEmptyString(row.key) || !("value" in row)) return false;
  const v = row.value;
  switch (store) {
    case "settings":
    case "vaultSyncState":
      return typeof v === "string";
    case "connectState":
      return isRecord(v) && (v.status === "in-progress" || v.status === "done") && typeof v.updatedAt === "string";
    case "vaultIdentity":
      return isRecord(v) && v.id === row.key && (v.vaultId === null || typeof v.vaultId === "string");
    case "migrationJournal":
      return isRecord(v) && v.id === row.key && typeof v.status === "string";
    case "vaultOutbox":
      return isRecord(v) && v.id === row.key && isNonEmptyString(v.recordType) && isNonEmptyString(v.recordId)
        && typeof v.recordUpdatedAt === "string" && typeof v.status === "string" && isRecord(v.steps);
    case "conversations":
      return isRecord(v) && v.id === row.key && typeof v.updatedAt === "string"
        && Array.isArray(v.turns) && v.turns.every((t) => isRecord(t) && typeof t.content === "string" && typeof t.role === "string");
    case "memoryObjects":
      return isRecord(v) && v.id === row.key && typeof v.updatedAt === "string"
        && typeof v.content === "string" && typeof v.summary === "string" && typeof v.date === "string";
    case "sources":
      return isRecord(v) && v.id === row.key && typeof v.updatedAt === "string"
        && typeof v.title === "string" && typeof v.content === "string";
  }
}

/**
 * 控えのZIPを読み、書き込み前の検証を全部終える（何も書かない）。
 * 構造・CRC・目録・照合値は verifyBackupZip、ここでは加えて形式の版、ZIP内パス、
 * 記録の形、認証情報の混入を確かめる。
 */
export async function parseBackupForRestore(bytes: Uint8Array): Promise<RestoreParseResult> {
  let entries: { path: string; data: Uint8Array }[];
  try { entries = readZipEntries(bytes); }
  catch (error) { return { ok: false, reason: error instanceof ZipFormatError ? "corrupt" : "error" }; }
  for (const entry of entries) if (!isSafeZipPath(entry.path)) return { ok: false, reason: "unsafe-path" };
  if (new Set(entries.map((e) => e.path)).size !== entries.length) return { ok: false, reason: "corrupt" };
  const byPath = new Map(entries.map((e) => [e.path, e.data]));
  const manifestBytes = byPath.get("manifest.json");
  if (!manifestBytes) return { ok: false, reason: "not-a-backup" };
  let manifest: BackupManifest;
  try { manifest = JSON.parse(decoder.decode(manifestBytes)) as BackupManifest; }
  catch { return { ok: false, reason: "corrupt" }; }
  if (!isRecord(manifest) || manifest.format !== BACKUP_FORMAT) return { ok: false, reason: "not-a-backup" };
  if (manifest.formatVersion !== BACKUP_FORMAT_VERSION) return { ok: false, reason: "unsupported-version" };
  const verified = await verifyBackupZip(bytes);
  if (!verified.ok) return { ok: false, reason: "corrupt" };

  const device = {} as RestorePlan["device"];
  for (const name of BACKUP_DEVICE_STORES) {
    const data = byPath.get(`device/${name}.json`);
    if (!data) return { ok: false, reason: "corrupt" };
    let rows: unknown;
    try { rows = JSON.parse(decoder.decode(data)); } catch { return { ok: false, reason: "corrupt" }; }
    if (!Array.isArray(rows)) return { ok: false, reason: "invalid-records" };
    const seen = new Set<string>();
    for (const row of rows) {
      if (!validRecordRow(name, row) || seen.has(row.key)) return { ok: false, reason: "invalid-records" };
      seen.add(row.key);
      // 本物の控えに認証情報は含まれない。入っていたら改変されたものとして拒否する
      if (name === "settings" && isCredentialSettingKey(row.key)) return { ok: false, reason: "invalid-records" };
    }
    device[name] = rows as { key: string; value: unknown }[];
  }
  const knownDeviceEntries = new Set(BACKUP_DEVICE_STORES.map((name) => `device/${name}.json`));
  const vaultFiles: RestorePlan["vaultFiles"] = [];
  for (const entry of entries) {
    if (entry.path === "manifest.json" || knownDeviceEntries.has(entry.path)) continue;
    // 目録に載っていても、想定外の場所のものは取り込まない（改変の疑いとして拒否）
    if (!entry.path.startsWith("vault/")) return { ok: false, reason: "invalid-records" };
    const path = entry.path.slice("vault/".length);
    if (!isSafeZipPath(path) || !isBackedUpVaultPath(path)) return { ok: false, reason: "unsafe-path" };
    vaultFiles.push({ path, data: entry.data });
  }
  if (vaultFiles.length > MAX_VAULT_FILES) return { ok: false, reason: "invalid-records" };
  return { ok: true, plan: { manifest, summary: manifest.summary, createdAt: manifest.createdAt, device, vaultFiles } };
}

/** 設定値が「中身が無い」ことを証明できるか（読めない・形が違うものは証明できない＝中身あり扱い） */
function settingValueIsProvablyEmpty(key: string, value: unknown): boolean {
  // 「読み取れなかった」目印は記録そのものではなく、起動時同期が立てる fail-closed のフラグ。
  // 取り込みの途中で再起動すると、保存先の識別子が控えのものに置き換わった状態で起動時同期が
  // ペアリング確認に失敗し、この目印が立つ。目印自体は利用者の記録ではないため空を妨げない
  // （本物の意思記録・希望ルールは profileWill:v1: 等の行と保存先ファイルの確認で従来どおり止まる）。
  if ((key.startsWith("profileWillUnavailable:v1:") || key.startsWith("preferenceRulesUnavailable:v1:")) && value === "1") return true;
  if (typeof value !== "string" || value === "") return value === "";
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { return false; }
  if (!isRecord(parsed)) return false;
  if (key === "tombstones:v1") return Object.keys(parsed).length === 0;
  if (key.startsWith("profileWill:v1:")) return Array.isArray(parsed.records) && parsed.records.length === 0;
  if (key.startsWith("preferenceRules:v1:")) return Array.isArray(parsed.rules) && parsed.rules.length === 0;
  if (key.startsWith("people:v1:")) {
    return Array.isArray(parsed.people) && parsed.people.length === 0 && Array.isArray(parsed.pending) && parsed.pending.length === 0;
  }
  return false;
}

/** 意思記録・削除記録・希望ルール・人物情報など、利用者の記録に属する設定キーか */
function isUserDataSettingKey(key: string): boolean {
  return key === "tombstones:v1" || key === "divergence:v1"
    || key.startsWith("profileWill:v1:") || key.startsWith("profileWillUnavailable:v1:")
    || key.startsWith("preferenceRules:v1:") || key.startsWith("preferenceRulesUnavailable:v1:")
    || key.startsWith("people:v1:")
    || key === "note-cleanup:worklist:v1" || key === "note-invalidation:v1" || key === "note-confirmed-sources:v1";
}

/**
 * 「空」の定義（端末側）：会話・Memory・資料・保存待ち・保存状態の台帳がすべて0件で、
 * 意思記録・削除記録・希望ルール・人物情報に中身が無いこと。初回起動で書かれる初期値・
 * 接続状態・epoch・好みの設定（AIの選択等）と、起動時同期の「読み取れなかった」目印
 * （取り込み途中の再起動で立つフラグ。記録そのものではない）は空を妨げない
 * （取り込みで控えの設定に置き換わる。認証情報とepochは今の端末のものを残す）。
 */
export function isDeviceEmptyForRestore(snapshot: BackupDeviceSnapshot): boolean {
  const s = snapshot.stores;
  if (s.conversations.length > 0 || s.memoryObjects.length > 0 || s.sources.length > 0) return false;
  if (s.vaultOutbox.length > 0 || s.vaultSyncState.length > 0) return false;
  for (const row of s.settings) {
    const key = String(row.key);
    if (isUserDataSettingKey(key) && !settingValueIsProvablyEmpty(key, row.value)) return false;
  }
  return true;
}

/** 保存先の、控えの対象になるファイルを全部読む（バックアップ作成と同じ対象範囲） */
async function readVaultFiles(root: FileSystemDirectoryHandle): Promise<{ files: Map<string, Uint8Array>; unreadable: number }> {
  const files = new Map<string, Uint8Array>();
  let unreadable = 0;
  const walk = async (dir: FileSystemDirectoryHandle, prefix: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH) { unreadable++; return; }
    try {
      for await (const [name, handle] of (dir as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries()) {
        const path = prefix ? `${prefix}/${name}` : name;
        if (handle.kind === "directory") {
          if (path === ".tsumugi/repair-backup") continue;
          const insideTsumugi = path.startsWith(".tsumugi/") || path.startsWith(".tsumugi-archive/");
          if (name.startsWith(".") && !insideTsumugi && !(prefix === "" && (name === ".tsumugi" || name === ".tsumugi-archive"))) continue;
          await walk(handle as FileSystemDirectoryHandle, path, depth + 1);
          continue;
        }
        if (name.endsWith(".crswap") || !isBackedUpVaultPath(path)) continue;
        try {
          files.set(path, new Uint8Array(await (await (handle as FileSystemFileHandle).getFile()).arrayBuffer()));
        } catch { unreadable++; }
      }
    } catch { unreadable++; }
  };
  await walk(root, "", 0);
  return { files, unreadable };
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.byteLength === b.byteLength && a.every((v, i) => v === b[i]);

/**
 * 途中まで進んだ取り込み自身が残し得る残骸か：控えが書くはずのパスに、空ファイルか、
 * 控えの内容の先頭部分だけが書かれたファイルが残っている状態（新規作成直後の書き込み失敗、
 * 部分書き込み）。どちらも控えの内容に含まれない情報を持たないため、控えの内容で上書きしても
 * 失われるものは無い。逆に控えの内容へ付け足されたファイルは、本物の記録として扱い許さない。
 */
function isRestoreResidue(existing: Uint8Array, incoming: Uint8Array): boolean {
  return existing.byteLength < incoming.byteLength
    && existing.every((v, i) => v === incoming[i]);
}

/**
 * 新しい保存先の骨組み・初期状態として上書きを許すファイルか。
 * 記録そのもの（Markdown、意思記録・希望ルールのファイル等）はここに含めない。
 * 中身が「空」であることを証明できるものだけを許す（管理ファイルのうち、記録の一覧を
 * 持たないものは、控えの管理ファイルで置き換えるのが一貫した状態になる）。
 */
export function isInitialVaultFile(path: string, data: Uint8Array): boolean {
  if (data.byteLength === 0) return path.startsWith(".tsumugi/");
  let parsed: unknown;
  try { parsed = JSON.parse(decoder.decode(data)); } catch { return false; }
  if (!isRecord(parsed)) return false;
  switch (path) {
    case ".tsumugi/schema-version.json":
      return typeof parsed.schemaVersion === "string" && Object.keys(parsed).length === 1;
    case ".tsumugi/index.json":
      return Object.keys(parsed).length === 0;
    case ".tsumugi/history-meta.json":
      return parsed.totalMemories === 0 && parsed.totalConversations === 0;
    case ".tsumugi/registry-meta.json":
      // 記録の一覧を持たない管理ファイル（版と時刻だけ）。新しい保存先のものは控えのもので置き換える
      return typeof parsed.schemaVersion === "number";
    case ".tsumugi/registry-index.json":
      // 記録の一覧を持つため、中身が空のときだけ初期状態として扱う
      return isRecord(parsed.records) && Object.keys(parsed.records).length === 0;
    case ".tsumugi/vault-identity.json":
      // 保存先の識別子だけを持つ管理ファイル。控えの保存先の識別子に置き換える
      return typeof parsed.vaultId === "string";
    case ".tsumugi/profile-will.json":
      return Array.isArray(parsed.records) && parsed.records.length === 0;
    case ".tsumugi/preference-rules.json":
      return Array.isArray(parsed.rules) && parsed.rules.length === 0;
    default:
      if (/^\.tsumugi\/registry\/[0-9a-f]{2}\.json$/.test(path)) {
        return isRecord(parsed.records) && Object.keys(parsed.records).length === 0
          && isRecord(parsed.files) && Object.keys(parsed.files).length === 0;
      }
      return false;
  }
}

/**
 * 取り込み前の確認（何も書かない）：控えの検証、端末が空であること、保存先に記録が無いこと。
 * 保存先に残ってよいのは、骨組みの初期ファイル、控えとまったく同じ内容のファイル、そして
 * 途中まで進んだ取り込みの残骸（控えが書くはずのパスにある空・部分書き込みのファイル）だけ
 * （同じ控えでのやり直しを完結させるため）。
 */
export async function checkRestoreIntoEmpty(
  env: Pick<RestoreIntoEmptyEnv, "root" | "readDevice">,
  bytes: Uint8Array
): Promise<RestoreCheckResult> {
  const parsed = await parseBackupForRestore(bytes);
  if (!parsed.ok) return parsed;
  const { plan } = parsed;
  let snapshot: BackupDeviceSnapshot;
  try { snapshot = await env.readDevice(); } catch { return { ok: false, reason: "error" }; }
  if (!isDeviceEmptyForRestore(snapshot)) return { ok: false, reason: "device-not-empty" };
  const { files, unreadable } = await readVaultFiles(env.root);
  if (unreadable > 0) return { ok: false, reason: "vault-unreadable" };
  const backupByPath = new Map(plan.vaultFiles.map((f) => [f.path, f.data]));
  const vaultWrites: string[] = [];
  const vaultDeletes: string[] = [];
  for (const [path, existing] of files) {
    const incoming = backupByPath.get(path);
    if (incoming && sameBytes(existing, incoming)) continue;
    if (incoming && isRestoreResidue(existing, incoming)) {
      // 途中まで進んだ取り込みの残骸（空・部分書き込み）。控えの内容で上書きして完結させる
      vaultWrites.push(path);
      continue;
    }
    if (isInitialVaultFile(path, existing)) {
      // 控えにあるものは控えの内容で置き換え、控えに無い初期ファイルは消して控えの状態に合わせる
      // （新しい保存先で先に作られた管理情報が、戻した記録と食い違わないように）
      if (incoming) vaultWrites.push(path); else vaultDeletes.push(path);
      continue;
    }
    return { ok: false, reason: "vault-not-empty" };
  }
  for (const file of plan.vaultFiles) if (!files.has(file.path)) vaultWrites.push(file.path);
  return { ok: true, plan, vaultWrites, vaultDeletes };
}

async function deleteVaultFile(root: FileSystemDirectoryHandle, path: string): Promise<void> {
  const parts = path.split("/");
  let dir = root;
  for (const part of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(part);
  try { await dir.removeEntry(parts[parts.length - 1]); }
  catch (error) { if (!(error instanceof DOMException && error.name === "NotFoundError")) throw error; }
}

async function writeVaultFile(root: FileSystemDirectoryHandle, path: string, data: Uint8Array): Promise<void> {
  const parts = path.split("/");
  let dir = root;
  for (const part of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(part, { create: true });
  const handle = await dir.getFileHandle(parts[parts.length - 1], { create: true });
  await writeFileHandleContent(handle, data);
}

/**
 * 取り込みの実行。排他区間の中で全部を再確認してから、保存先ファイル→端末データの順に書く。
 * 途中で失敗しても端末は空のままなので、同じ控えでもう一度実行すれば続きから完結する。
 */
export async function applyRestoreIntoEmpty(env: RestoreIntoEmptyEnv, bytes: Uint8Array): Promise<RestoreApplyResult> {
  const locked = await env.withExclusive(async (): Promise<RestoreApplyResult> => {
    if (await env.isRecoveryBlocking()) return { ok: false, reason: "recovery-in-progress" };
    if (await env.isDetachedWriteInFlight()) return { ok: false, reason: "busy" };
    const checked = await checkRestoreIntoEmpty(env, bytes);
    if (!checked.ok) return checked;
    const { plan } = checked;
    const writeSet = new Set(checked.vaultWrites);
    try {
      for (const file of plan.vaultFiles) {
        if (writeSet.has(file.path)) await writeVaultFile(env.root, file.path, file.data);
      }
      for (const path of checked.vaultDeletes) await deleteVaultFile(env.root, path);
    } catch (error) {
      console.error("[Tsumugi] restore into empty: writing the Vault files failed; the device is still empty and the same backup can be retried", error);
      return { ok: false, reason: "write-failed" };
    }
    let preservedCredentialKeys = 0;
    // 照合用の期待値：設定は「控えの設定（除外キーを除く）＋この端末で保持するキー」になる。
    // 件数だけでは保持・除外の分だけ正常に増減するため、キー集合で確かめる。
    const before = await env.readDevice().catch(() => null);
    const currentPreservedKeys = new Set(
      (before?.stores.settings ?? []).map((row) => String(row.key))
        .filter((key) => (RESTORE_PRESERVE_SETTING_KEYS as readonly string[]).includes(key))
    );
    const expectedSettingKeys = new Set<string>(currentPreservedKeys);
    for (const row of plan.device.settings) {
      const key = String(row.key);
      if (!(RESTORE_DROP_SETTING_KEYS as readonly string[]).includes(key) && !currentPreservedKeys.has(key)) expectedSettingKeys.add(key);
    }
    try {
      ({ preservedCredentialKeys } = await env.applyDevice(plan.device, {
        preserveSettingKeys: RESTORE_PRESERVE_SETTING_KEYS,
        dropSettingKeys: RESTORE_DROP_SETTING_KEYS,
      }));
    } catch (error) {
      console.error("[Tsumugi] restore into empty: writing the device data failed; the same backup can be retried", error);
      return { ok: false, reason: "write-failed" };
    }
    // 読み戻して照合：記録の件数が控えと一致し、設定のキーが期待どおり揃っていること
    try {
      const after = await env.readDevice();
      const countsMatch = (Object.keys(plan.device) as BackupDeviceStore[]).every((name) =>
        name === "settings" || after.stores[name].length === plan.device[name].length);
      const afterSettingKeys = new Set(after.stores.settings.map((row) => String(row.key)));
      const settingsMatch = [...expectedSettingKeys].every((key) => afterSettingKeys.has(key));
      if (!countsMatch || !settingsMatch) return { ok: false, reason: "write-failed" };
    } catch {
      return { ok: false, reason: "write-failed" };
    }
    return { ok: true, summary: plan.summary, createdAt: plan.createdAt, preservedCredentialKeys };
  });
  return locked.ok ? locked.value : { ok: false, reason: "busy" };
}

/** 画面の文言（平易に。件数と日付だけを出し、本文・ID・パスは出さない） */
export function restoreRefusalText(reason: RestoreRefusalReason): string {
  switch (reason) {
    case "not-a-backup": return "選んだファイルは、Tsumugiの控えではありません。バックアップで書き出したファイルを選んでください。";
    case "unsupported-version": return "この控えは、今のTsumugiでは読めない形式です。アプリを新しいものにしてから、もう一度お試しください。";
    case "corrupt": return "選んだファイルは途中で欠けているか、壊れています。別の控えを選んでください。";
    case "unsafe-path":
    case "invalid-records": return "選んだファイルの中身を確認できませんでした。安全のため取り込みません。別の控えを選んでください。";
    case "device-not-empty": return "この端末には既に記録があるため、控えを取り込むことはできません。今ある記録と混ざらないよう、記録がまだ無い端末でだけ使えます。";
    case "vault-not-empty": return "保存先に既に記録があるため、控えを取り込むことはできません。新しい保存先（空のフォルダ）を接続してからお試しください。";
    case "vault-unreadable": return "保存先を読み取れませんでした。時間をおいてもう一度お試しください。";
    case "busy": return "ほかの処理が実行中のため、今は取り込めません。少し待ってからもう一度お試しください。";
    case "recovery-in-progress": return "保存先の修復が進行中のため、今は取り込めません。修復が終わってからお試しください。";
    case "write-failed": return "取り込みの途中で失敗しました。記録はまだ戻っていません。同じ控えでもう一度お試しください（続きから進みます）。";
    default: return "取り込めませんでした。もう一度お試しください。";
  }
}

export function restorePlanText(plan: RestorePlan): string {
  const date = new Date(plan.createdAt);
  const when = Number.isNaN(date.getTime()) ? "日時不明" : `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
  const s = plan.summary;
  const parts = [`会話${s.conversations}件`, `Memory ${s.memories}件`];
  if (s.sources > 0) parts.push(`資料${s.sources}件`);
  return `${when}に作った控えです（${parts.join("・")}）。`;
}
