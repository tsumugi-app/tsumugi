/**
 * 「控えから戻す」（空の状態への取り込み、オーナー決定 2026-12-20 案A）の回帰テスト。架空データのみ。
 * 実行：`npm run test:vault-restore-empty`。
 * 空の端末・空の保存先にだけ取り込めること、既存データと決して混ざらないこと、検証を通らない
 * ZIP（壊れた・改変・危険パス・未知形式・認証情報入り）は一切書かないこと、途中失敗から同じ
 * 控えでやり直せること、往復で会話・Memory・意思記録・削除記録・設定が控え時点と一致し
 * APIキーは含まれないことを確かめる。
 */
/* eslint-disable @typescript-eslint/no-require-imports */
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import Module from "node:module";

const OUT = path.join(__dirname, "..");
const origResolve = (Module as unknown as { _resolveFilename: (request: string, ...rest: unknown[]) => string })._resolveFilename;
(Module as unknown as { _resolveFilename: (request: string, ...rest: unknown[]) => string })._resolveFilename = function (request: string, ...rest: unknown[]) {
  return origResolve.call(this, request.startsWith("@/") ? path.join(OUT, request.slice(2)) : request, ...rest);
};
const mod = Module as unknown as { _load: (request: string, parent?: { filename?: string }, isMain?: boolean) => unknown };
const origLoad = mod._load;
mod._load = function (request, parent, isMain) {
  if (request === "idb") return require(path.join(OUT, "lib/fakeIdb.js"));
  return origLoad.call(this, request, parent, isMain);
};

import type { BackupDeviceSnapshot } from "./db";
const backup = require("./vaultBackup") as typeof import("./vaultBackup");
const restore = require("./vaultRestoreIntoEmpty") as typeof import("./vaultRestoreIntoEmpty");
const zip = require("./zip") as typeof import("./zip");
const db = require("./db") as typeof import("./db");

const T = "2026-10-20T09:15:00.000Z";
const enc = new TextEncoder();
const bytes = (s: string) => enc.encode(s);

/** メモリ上の架空の保存先（vaultBackup.test.ts と同じ形。removeEntry 付き） */
class MemVault {
  files = new Map<string, Uint8Array>();
  dirs = new Set<string>([""]);
  written: string[] = [];
  removed: string[] = [];
  failWrites = false;
  /** このパスへの書き込みだけ失敗させる（新規作成直後なら空ファイルが残る） */
  failWritePaths = new Set<string>();
  /** このパスへは先頭部分だけ書いてから失敗させる（部分書き込みの残骸） */
  partialWritePaths = new Set<string>();
  constructor(files: Record<string, string | Uint8Array> = {}) {
    for (const [p, v] of Object.entries(files)) this.put(p, typeof v === "string" ? bytes(v) : v);
  }
  put(p: string, data: Uint8Array) {
    this.files.set(p, data);
    const parts = p.split("/");
    for (let i = 1; i < parts.length; i++) this.dirs.add(parts.slice(0, i).join("/"));
  }
  notFound(): never { throw Object.assign(new Error("not found"), { name: "NotFoundError" }); }
  dir(prefix = ""): FileSystemDirectoryHandle {
    const self = this;
    const join = (name: string) => (prefix ? `${prefix}/${name}` : name);
    const fileHandle = (p: string) => ({
      kind: "file", name: p.split("/").pop(),
      async getFile() {
        const data = self.files.get(p) ?? self.notFound();
        return { size: data.byteLength, async arrayBuffer() { return data.slice().buffer; }, async text() { return new TextDecoder().decode(data); } };
      },
      async createWritable() {
        let buffer = new Uint8Array(0);
        return {
          async write(d: Uint8Array) { buffer = new Uint8Array(d); },
          async close() {
            if (self.partialWritePaths.has(p)) {
              self.put(p, buffer.subarray(0, Math.max(1, Math.floor(buffer.byteLength / 2))));
              throw new Error("fictional partial write failure");
            }
            if (self.failWrites || self.failWritePaths.has(p)) throw new Error("fictional write failure");
            self.put(p, buffer); self.written.push(p);
          },
          async abort() { /* nothing written */ },
        };
      },
    });
    return {
      kind: "directory", name: prefix.split("/").pop() ?? "",
      async getDirectoryHandle(name: string, options?: { create?: boolean }) {
        const p = join(name);
        if (!self.dirs.has(p)) { if (!options?.create) self.notFound(); self.dirs.add(p); }
        return self.dir(p);
      },
      async getFileHandle(name: string, options?: { create?: boolean }) {
        const p = join(name);
        if (!self.files.has(p)) { if (!options?.create) self.notFound(); self.put(p, new Uint8Array(0)); }
        return fileHandle(p);
      },
      async removeEntry(name: string) {
        const p = join(name);
        if (!self.files.delete(p)) self.notFound();
        self.removed.push(p);
      },
      async *entries() {
        const children = new Map<string, "file" | "directory">();
        for (const d of self.dirs) if (d !== prefix && d.startsWith(prefix ? prefix + "/" : "") && !d.slice(prefix ? prefix.length + 1 : 0).includes("/")) children.set(d.split("/").pop()!, "directory");
        for (const f of self.files.keys()) if (f.startsWith(prefix ? prefix + "/" : "") && !f.slice(prefix ? prefix.length + 1 : 0).includes("/")) children.set(f.split("/").pop()!, "file");
        for (const [name, kind] of children) yield [name, kind === "file" ? fileHandle(join(name)) : self.dir(join(name))];
      },
    } as unknown as FileSystemDirectoryHandle;
  }
}

const memory = (id: string, summary: string) => ({ id, date: T, types: ["conversation"], conversationId: "conv-1", content: `本文 ${summary}`, summary, keywords: [], themeIds: [], personIds: [], emotionIds: [], goalIds: [], ideaIds: [], eventIds: [], links: [], createdAt: T, updatedAt: T, metadata: { id: `meta-${id}`, source: "ai-capture", sourceType: "chat", schemaVersion: "0.1", createdAt: T, updatedAt: T } });
const outbox = (recordType: string, recordId: string, status: string) => ({ id: `${recordType}:${recordId}`, recordType, recordId, recordUpdatedAt: T, status, steps: {}, attempt: { count: 0, lastError: null, lastAttemptAt: null }, heldReason: null, createdAt: T, updatedAt: T });

/** 控え元の端末データ（会話・Memory・意思記録・削除記録・希望ルール・設定入り） */
function sourceDevice(): BackupDeviceSnapshot {
  return {
    stores: {
      conversations: [{ key: "conv-1", value: { id: "conv-1", persona: "companion", status: "captured", startedAt: T, endedAt: T, createdAt: T, updatedAt: T, turns: [{ role: "user", content: "架空の散歩の話", timestamp: T }], memoryObjectIds: ["mem-1"], metadata: { id: "meta-conv-1", source: "ai-capture", sourceType: "chat", schemaVersion: "0.1", createdAt: T, updatedAt: T } } }],
      memoryObjects: [{ key: "mem-1", value: memory("mem-1", "架空の記録ひとつ") }],
      sources: [],
      vaultOutbox: [{ key: "conversation:conv-1", value: outbox("conversation", "conv-1", "done") }, { key: "memory:mem-1", value: outbox("memory", "mem-1", "done") }],
      vaultSyncState: [{ key: "memory:mem-1", value: T }],
      vaultIdentity: [{ key: "current", value: { id: "current", vaultId: "fictional-vault", activeVaultEpoch: 7, registryGeneration: "g", pairedAt: T, pendingCandidateVaultId: null, updatedAt: T } }],
      migrationJournal: [],
      connectState: [{ key: "mem-1", value: { status: "done", updatedAt: T } }],
      settings: [
        { key: "chatProvider", value: "gemini" },
        { key: "tombstones:v1", value: JSON.stringify({ "memory:mem-deleted": { deletedAt: T } }) },
        { key: "profileWill:v1:fictional-vault", value: JSON.stringify({ version: 1, records: [{ id: "will-1", kind: "refuse-use", target: { summary: "架空の前提" }, createdAt: T, updatedAt: T }] }) },
        { key: "preferenceRules:v1:fictional-vault", value: JSON.stringify({ version: 1, rules: [{ id: "rule-1" }] }) },
        { key: "activeVaultEpoch", value: "7" },
        { key: "committedVaultEpoch", value: "7" },
        { key: "vaultWorldJournalVersion", value: "1" },
        { key: "vaultRecoveryJournal", value: "{\"old\":true}" },
      ],
    },
    excludedCredentialKeys: 1,
    handleKeys: ["vault"],
  } as BackupDeviceSnapshot;
}
const SOURCE_VAULT = {
  "Conversations/2026/10/2026-10-20-conv-1.md": "---\nid: conv-1\n---\n架空の散歩の話\n",
  "Memories/2026/10/2026-10-20.md": "---\nid: mem-1\n---\n本文 架空の記録ひとつ\n",
  ".tsumugi/vault-identity.json": JSON.stringify({ vaultId: "fictional-vault", createdAt: T }),
  ".tsumugi/schema-version.json": JSON.stringify({ schemaVersion: "0.1" }, null, 2),
  ".tsumugi/index.json": JSON.stringify({ "memory:mem-1": "Memories/2026/10/2026-10-20.md" }),
  ".tsumugi/profile-will.json": JSON.stringify({ version: 1, records: [{ id: "will-1" }] }),
  ".tsumugi/registry-meta.json": JSON.stringify({ schemaVersion: 1, updatedAt: T, lastFullResyncAt: T, baselineEstablishedAt: "2026-01-01T00:00:00.000Z" }),
  ".tsumugi/registry/0a.json": JSON.stringify({ records: { "memory:mem-1": "Memories/2026/10/2026-10-20.md" }, files: {} }),
};
/** 新しい端末の保存先（骨組みだけ） */
const FRESH_VAULT = {
  ".tsumugi/schema-version.json": JSON.stringify({ schemaVersion: "0.1" }, null, 2),
  ".tsumugi/index.json": "{}",
  ".tsumugi/vault-identity.json": JSON.stringify({ vaultId: "brand-new-vault", createdAt: T }),
  ".tsumugi/registry-meta.json": JSON.stringify({ schemaVersion: 1, updatedAt: T, lastFullResyncAt: null, baselineEstablishedAt: T }),
  ".tsumugi/history-meta.json": JSON.stringify({ totalMemories: 0, totalConversations: 0, months: {} }),
};

async function makeBackupZip(): Promise<Uint8Array> {
  const vault = new MemVault(SOURCE_VAULT);
  const r = await backup.createVaultBackup({
    root: vault.dir(),
    readDevice: async () => structuredClone(sourceDevice()),
    withWorldRead: async (fn) => fn(),
    now: () => "2026-11-01T00:00:00.000Z",
    runId: () => "backup-20261101-000000-test",
    build: "test", backend: "opfs",
    sleep: async () => undefined,
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  if (!r.ok) throw new Error("backup failed");
  return r.zip;
}

/** 端末側の置き換え先（メモリ上。db.ts の replaceBackupDeviceStores と同じ約束） */
class MemDevice {
  stores: Record<string, { key: string; value: unknown }[]>;
  constructor(settings: { key: string; value: unknown }[] = []) {
    this.stores = Object.fromEntries(
      ["conversations", "memoryObjects", "sources", "vaultOutbox", "vaultSyncState", "vaultIdentity", "migrationJournal", "connectState", "settings"]
        .map((name) => [name, name === "settings" ? settings : []])
    );
  }
  snapshot(): BackupDeviceSnapshot {
    return { stores: structuredClone(this.stores), excludedCredentialKeys: 0, handleKeys: [] } as BackupDeviceSnapshot;
  }
  async apply(stores: Record<string, { key: string; value: unknown }[]>, options: { preserveSettingKeys: readonly string[]; dropSettingKeys: readonly string[] }) {
    const kept = this.stores.settings.filter((row) => db.isCredentialSettingKey(row.key) || options.preserveSettingKeys.includes(row.key));
    const keptKeys = new Set(kept.map((r) => r.key));
    const next: typeof this.stores = {};
    for (const [name, rows] of Object.entries(stores)) {
      next[name] = rows.filter((row) => name !== "settings" || (!db.isCredentialSettingKey(row.key) && !options.dropSettingKeys.includes(row.key) && !keptKeys.has(row.key)));
    }
    next.settings = [...next.settings, ...kept];
    this.stores = structuredClone(next);
    return { preservedCredentialKeys: kept.filter((r) => db.isCredentialSettingKey(r.key)).length };
  }
}

function restoreEnv(vault: MemVault, device: MemDevice, extra: Partial<import("./vaultRestoreIntoEmpty").RestoreIntoEmptyEnv> = {}) {
  return {
    root: vault.dir(),
    readDevice: async () => device.snapshot(),
    applyDevice: (stores: never, options: never) => device.apply(stores, options),
    withExclusive: async <T,>(fn: () => Promise<T>) => ({ ok: true as const, value: await fn() }),
    isDetachedWriteInFlight: async () => false,
    isRecoveryBlocking: async () => false,
    ...extra,
  } as import("./vaultRestoreIntoEmpty").RestoreIntoEmptyEnv;
}

const FRESH_SETTINGS = [
  { key: "activeVaultEpoch", value: "0" },
  { key: "committedVaultEpoch", value: "0" },
  { key: "vaultWorldJournalVersion", value: "1" },
  { key: "chatProvider", value: "openai" },
];

test("round trip into an empty device: conversations, Memory, will, tombstones, rules and settings return as of the backup; the API key is not in the backup and a key already entered stays", async () => {
  const zipBytes = await makeBackupZip();
  assert.ok(!Buffer.from(zipBytes).toString("utf8").includes("FICTIONAL"), "no credential material in the backup");
  const vault = new MemVault(FRESH_VAULT);
  const device = new MemDevice([...FRESH_SETTINGS, { key: "geminiApiKey", value: "FICTIONAL-NEW-DEVICE-KEY" }]);
  const checked = await restore.checkRestoreIntoEmpty(restoreEnv(vault, device), zipBytes);
  assert.equal(checked.ok, true, JSON.stringify(checked));
  const r = await restore.applyRestoreIntoEmpty(restoreEnv(vault, device), zipBytes);
  assert.equal(r.ok, true, JSON.stringify(r));
  if (!r.ok) return;
  assert.equal(r.preservedCredentialKeys, 1);
  const s = device.stores;
  assert.deepEqual(s.conversations.map((row) => row.key), ["conv-1"]);
  assert.deepEqual(s.memoryObjects.map((row) => (row.value as { summary: string }).summary), ["架空の記録ひとつ"]);
  const settings = new Map(s.settings.map((row) => [row.key, row.value]));
  assert.match(String(settings.get("tombstones:v1")), /mem-deleted/, "deletion record returns");
  assert.match(String(settings.get("profileWill:v1:fictional-vault")), /will-1/, "will record returns");
  assert.match(String(settings.get("preferenceRules:v1:fictional-vault")), /rule-1/, "preference rule returns");
  assert.equal(settings.get("chatProvider"), "gemini", "settings return as of the backup");
  assert.equal(settings.get("geminiApiKey"), "FICTIONAL-NEW-DEVICE-KEY", "a key entered on the new device is kept");
  assert.equal(settings.get("activeVaultEpoch"), "0", "epoch stays this device's own");
  assert.equal(settings.has("vaultRecoveryJournal"), false, "the old device's in-progress repair state is not carried over");
  // Vault files are the backup's, byte-exact; the fresh skeleton identity was replaced, the fresh-only history meta removed
  for (const [p, content] of Object.entries(SOURCE_VAULT)) assert.equal(new TextDecoder().decode(vault.files.get(p)), content, p);
  assert.equal(vault.files.has(".tsumugi/history-meta.json"), false);
  // restoring again is refused: the device is no longer empty (never merged)
  const again = await restore.applyRestoreIntoEmpty(restoreEnv(vault, device), zipBytes);
  assert.deepEqual(again, { ok: false, reason: "device-not-empty" });
});

test("empty check: initial settings do not block; any record, pending save, ledger entry, will, tombstone, rule or people state does", async () => {
  const empty = (settings: { key: string; value: unknown }[] = FRESH_SETTINGS) => new MemDevice(settings).snapshot();
  assert.equal(restore.isDeviceEmptyForRestore(empty()), true, "fresh device with initial settings");
  assert.equal(restore.isDeviceEmptyForRestore(empty([...FRESH_SETTINGS, { key: "tombstones:v1", value: "{}" }])), true);
  assert.equal(restore.isDeviceEmptyForRestore(empty([...FRESH_SETTINGS, { key: "profileWill:v1:x", value: JSON.stringify({ version: 1, records: [] }) }])), true);
  assert.equal(restore.isDeviceEmptyForRestore(empty([...FRESH_SETTINGS, { key: "tombstones:v1", value: JSON.stringify({ "memory:a": {} }) }])), false, "a deletion record is data");
  assert.equal(restore.isDeviceEmptyForRestore(empty([...FRESH_SETTINGS, { key: "profileWill:v1:x", value: JSON.stringify({ version: 1, records: [{ id: "w" }] }) }])), false, "a will record is data");
  assert.equal(restore.isDeviceEmptyForRestore(empty([...FRESH_SETTINGS, { key: "preferenceRules:v1:x", value: JSON.stringify({ version: 1, rules: [{ id: "r" }] }) }])), false);
  assert.equal(restore.isDeviceEmptyForRestore(empty([...FRESH_SETTINGS, { key: "people:v1:x", value: JSON.stringify({ people: [{ id: "p" }], pending: [] }) }])), false);
  assert.equal(restore.isDeviceEmptyForRestore(empty([...FRESH_SETTINGS, { key: "tombstones:v1", value: "not json" }])), false, "unreadable user data fails closed");
  // The startup sync's fail-closed flags are not records: an interrupted restore followed by a
  // restart leaves them behind (pairing check fails against the backup's vault identity), and
  // they must not block the retry. Any other value fails closed.
  assert.equal(restore.isDeviceEmptyForRestore(empty([...FRESH_SETTINGS,
    { key: "profileWillUnavailable:v1:brand-new-vault", value: "1" },
    { key: "preferenceRulesUnavailable:v1:brand-new-vault", value: "1" }])), true, "unavailable flags are not data");
  assert.equal(restore.isDeviceEmptyForRestore(empty([...FRESH_SETTINGS,
    { key: "profileWillUnavailable:v1:brand-new-vault", value: "yes" }])), false, "an unknown flag value fails closed");
  assert.equal(restore.isDeviceEmptyForRestore(empty([...FRESH_SETTINGS,
    { key: "profileWillUnavailable:v1:brand-new-vault", value: "1" },
    { key: "profileWill:v1:brand-new-vault", value: JSON.stringify({ version: 1, records: [{ id: "w" }] }) }])), false, "real will records still block even with the flag set");
  const withRecord = empty(); withRecord.stores.conversations.push({ key: "c", value: {} });
  assert.equal(restore.isDeviceEmptyForRestore(withRecord), false);
  const withLedger = empty(); withLedger.stores.vaultSyncState.push({ key: "memory:a", value: T });
  assert.equal(restore.isDeviceEmptyForRestore(withLedger), false, "a ledger entry means this device wrote to a Vault before");
  const withOutbox = empty(); withOutbox.stores.vaultOutbox.push({ key: "memory:a", value: {} });
  assert.equal(restore.isDeviceEmptyForRestore(withOutbox), false);
});

test("refuses when the device or the Vault already holds records; nothing is written", async () => {
  const zipBytes = await makeBackupZip();
  // device has a record
  const device = new MemDevice(FRESH_SETTINGS);
  device.stores.memoryObjects.push({ key: "mem-x", value: memory("mem-x", "既にある記録") });
  const vault = new MemVault(FRESH_VAULT);
  assert.deepEqual(await restore.applyRestoreIntoEmpty(restoreEnv(vault, device), zipBytes), { ok: false, reason: "device-not-empty" });
  assert.deepEqual(vault.written, []);
  // Vault has a record file
  const vault2 = new MemVault({ ...FRESH_VAULT, "Memories/2026/10/2026-10-21.md": "---\nid: mem-x\n---\n既にある記録\n" });
  assert.deepEqual(await restore.applyRestoreIntoEmpty(restoreEnv(vault2, new MemDevice(FRESH_SETTINGS)), zipBytes), { ok: false, reason: "vault-not-empty" });
  assert.deepEqual(vault2.written, []);
  // Vault will file with records (differs from the backup) is data, never overwritten
  const vault3 = new MemVault({ ...FRESH_VAULT, ".tsumugi/profile-will.json": JSON.stringify({ version: 1, records: [{ id: "other-will" }] }) });
  assert.deepEqual(await restore.applyRestoreIntoEmpty(restoreEnv(vault3, new MemDevice(FRESH_SETTINGS)), zipBytes), { ok: false, reason: "vault-not-empty" });
  assert.deepEqual(vault3.written, []);
});

test("broken, foreign, unknown-version, unsafe-path, tampered and credential-carrying ZIPs are refused before anything is written", async () => {
  const zipBytes = await makeBackupZip();
  const attempt = async (bytesIn: Uint8Array) => {
    const vault = new MemVault(FRESH_VAULT);
    const r = await restore.applyRestoreIntoEmpty(restoreEnv(vault, new MemDevice(FRESH_SETTINGS)), bytesIn);
    assert.deepEqual(vault.written, [], "nothing written");
    return r;
  };
  assert.deepEqual(await attempt(zipBytes.subarray(0, zipBytes.length - 100)), { ok: false, reason: "corrupt" });
  assert.deepEqual(await attempt(zip.createZipBytes([{ path: "hello.txt", content: "hi" }])), { ok: false, reason: "not-a-backup" });
  // unknown format version (manifest rewritten, hashes recomputed by rebuilding entries is overkill: version check runs before hash verification)
  const entries = zip.readZipEntries(zipBytes).map((e) => e.path === "manifest.json"
    ? { path: e.path, content: new TextDecoder().decode(e.data).replace('"formatVersion": 1', '"formatVersion": 99') }
    : { path: e.path, content: e.data });
  assert.deepEqual(await attempt(zip.createZipBytes(entries)), { ok: false, reason: "unsupported-version" });
  // unsafe path entry
  const withTraversal = [...zip.readZipEntries(zipBytes).map((e) => ({ path: e.path, content: e.data })), { path: "vault/../evil.md", content: "x" }];
  assert.deepEqual(await attempt(zip.createZipBytes(withTraversal)), { ok: false, reason: "unsafe-path" });
  const withAbsolute = [...zip.readZipEntries(zipBytes).map((e) => ({ path: e.path, content: e.data })), { path: "/tmp/evil.md", content: "x" }];
  assert.deepEqual(await attempt(zip.createZipBytes(withAbsolute)), { ok: false, reason: "unsafe-path" });
  // tampered record shape with recomputed hashes (build a fresh backup whose device data is malformed)
  const badDevice = sourceDevice();
  (badDevice.stores.memoryObjects[0].value as { summary: unknown }).summary = 42;
  const badVault = new MemVault(SOURCE_VAULT);
  const badBackup = await backup.createVaultBackup({
    root: badVault.dir(), readDevice: async () => structuredClone(badDevice), withWorldRead: async (fn) => fn(),
    now: () => "2026-11-01T00:00:00.000Z", runId: () => "backup-bad", build: "test", backend: "opfs", sleep: async () => undefined,
  });
  assert.equal(badBackup.ok, true);
  if (badBackup.ok) assert.deepEqual(await attempt(badBackup.zip), { ok: false, reason: "invalid-records" });
  // a credential setting smuggled into the backup is refused
  const credDevice = sourceDevice();
  credDevice.stores.settings.push({ key: "geminiApiKey", value: "FICTIONAL-SMUGGLED" });
  const credVault = new MemVault(SOURCE_VAULT);
  const credBackup = await backup.createVaultBackup({
    root: credVault.dir(), readDevice: async () => structuredClone(credDevice), withWorldRead: async (fn) => fn(),
    now: () => "2026-11-01T00:00:00.000Z", runId: () => "backup-cred", build: "test", backend: "opfs", sleep: async () => undefined,
  });
  assert.equal(credBackup.ok, true);
  if (credBackup.ok) assert.deepEqual(await attempt(credBackup.zip), { ok: false, reason: "invalid-records" });
});

test("a failure while writing the Vault leaves the device empty, and the same backup completes on retry", async () => {
  const zipBytes = await makeBackupZip();
  const vault = new MemVault(FRESH_VAULT);
  const device = new MemDevice(FRESH_SETTINGS);
  vault.failWrites = true;
  assert.deepEqual(await restore.applyRestoreIntoEmpty(restoreEnv(vault, device), zipBytes), { ok: false, reason: "write-failed" });
  assert.equal(device.stores.conversations.length, 0, "device untouched");
  vault.failWrites = false;
  const r = await restore.applyRestoreIntoEmpty(restoreEnv(vault, device), zipBytes);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(device.stores.conversations.length, 1);
});

test("retry completes over residue of a failed attempt (empty and partially written files at paths the backup writes), while real records are still refused", async () => {
  const zipBytes = await makeBackupZip();
  const convPath = "Conversations/2026/10/2026-10-20-conv-1.md";
  const memPath = "Memories/2026/10/2026-10-20.md";
  // A write failure right after creating a new record file leaves an empty file behind;
  // the retry with the same backup must complete instead of refusing as vault-not-empty.
  const vault = new MemVault(FRESH_VAULT);
  const device = new MemDevice(FRESH_SETTINGS);
  vault.failWritePaths.add(convPath);
  assert.deepEqual(await restore.applyRestoreIntoEmpty(restoreEnv(vault, device), zipBytes), { ok: false, reason: "write-failed" });
  assert.equal(vault.files.get(convPath)?.byteLength, 0, "the newly created empty file remains");
  assert.equal(device.stores.conversations.length, 0, "device untouched");
  vault.failWritePaths.clear();
  const retried = await restore.applyRestoreIntoEmpty(restoreEnv(vault, device), zipBytes);
  assert.equal(retried.ok, true, JSON.stringify(retried));
  assert.equal(new TextDecoder().decode(vault.files.get(convPath)), SOURCE_VAULT[convPath as keyof typeof SOURCE_VAULT]);
  assert.equal(device.stores.conversations.length, 1);
  // A partial write (only the head of the backup content landed) is residue too.
  const vault2 = new MemVault(FRESH_VAULT);
  const device2 = new MemDevice(FRESH_SETTINGS);
  vault2.partialWritePaths.add(memPath);
  assert.deepEqual(await restore.applyRestoreIntoEmpty(restoreEnv(vault2, device2), zipBytes), { ok: false, reason: "write-failed" });
  const partial = vault2.files.get(memPath)!;
  assert.ok(partial.byteLength > 0 && partial.byteLength < bytes(SOURCE_VAULT[memPath as keyof typeof SOURCE_VAULT]).byteLength, "partial content remains");
  vault2.partialWritePaths.clear();
  const retried2 = await restore.applyRestoreIntoEmpty(restoreEnv(vault2, device2), zipBytes);
  assert.equal(retried2.ok, true, JSON.stringify(retried2));
  assert.equal(new TextDecoder().decode(vault2.files.get(memPath)), SOURCE_VAULT[memPath as keyof typeof SOURCE_VAULT]);
  // Real records are still refused: backup content with something appended is data, not residue,
  // and an empty record file the backup does not write is not this restore's residue either.
  const appended = new MemVault({ ...FRESH_VAULT, [memPath]: `${SOURCE_VAULT[memPath as keyof typeof SOURCE_VAULT]}後から書き足した記録\n` });
  assert.deepEqual(
    await restore.applyRestoreIntoEmpty(restoreEnv(appended, new MemDevice(FRESH_SETTINGS)), zipBytes),
    { ok: false, reason: "vault-not-empty" });
  assert.deepEqual(appended.written, []);
  const foreignEmpty = new MemVault({ ...FRESH_VAULT, "Memories/2026/10/2026-10-22.md": new Uint8Array(0) });
  assert.deepEqual(
    await restore.applyRestoreIntoEmpty(restoreEnv(foreignEmpty, new MemDevice(FRESH_SETTINGS)), zipBytes),
    { ok: false, reason: "vault-not-empty" });
  assert.deepEqual(foreignEmpty.written, []);
});

test("retry after a restart completes: vault files already replaced, startup sync flags left behind, same backup finishes", async () => {
  const zipBytes = await makeBackupZip();
  const vault = new MemVault(FRESH_VAULT);
  const device = new MemDevice(FRESH_SETTINGS);
  // The restore stops after the Vault files (including vault-identity.json) are replaced but
  // before the device transaction commits.
  const interrupted = await restore.applyRestoreIntoEmpty(
    restoreEnv(vault, device, { applyDevice: async () => { throw new Error("fictional interruption before the device commit"); } }),
    zipBytes);
  assert.deepEqual(interrupted, { ok: false, reason: "write-failed" });
  assert.equal(device.stores.conversations.length, 0, "device still empty");
  // On restart, the startup syncs cannot verify pairing against the backup's vault identity and
  // persist their fail-closed flags under the fresh vault id.
  device.stores.settings.push(
    { key: "profileWillUnavailable:v1:brand-new-vault", value: "1" },
    { key: "preferenceRulesUnavailable:v1:brand-new-vault", value: "1" });
  const retried = await restore.applyRestoreIntoEmpty(restoreEnv(vault, device), zipBytes);
  assert.equal(retried.ok, true, JSON.stringify(retried));
  assert.equal(device.stores.conversations.length, 1);
  const settings = new Map(device.stores.settings.map((row) => [row.key, row.value]));
  assert.match(String(settings.get("profileWill:v1:fictional-vault")), /will-1/, "will record returns after the restart retry");
  assert.equal(settings.has("profileWillUnavailable:v1:brand-new-vault"), false, "the stale flag is replaced by the backup settings");
});

test("interrupted while writing a skeleton JSON, then restart: the partial file is residue and the same backup completes on retry", async () => {
  const zipBytes = await makeBackupZip();
  const vault = new MemVault(FRESH_VAULT);
  const device = new MemDevice(FRESH_SETTINGS);
  // The restore is cut off halfway through .tsumugi/index.json (in-place OPFS write).
  // On restart this partial JSON makes the Vault unconnectable (metadata-corrupt), so the
  // Settings entry must still be shown; the retry itself must accept the partial file as
  // this restore's own residue (a strict prefix of the backup content) and complete.
  vault.partialWritePaths.add(".tsumugi/index.json");
  assert.deepEqual(await restore.applyRestoreIntoEmpty(restoreEnv(vault, device), zipBytes), { ok: false, reason: "write-failed" });
  const partial = vault.files.get(".tsumugi/index.json")!;
  assert.throws(() => JSON.parse(new TextDecoder().decode(partial)), "the partial skeleton JSON no longer parses (restart sees metadata-corrupt)");
  assert.equal(device.stores.conversations.length, 0, "device still empty");
  vault.partialWritePaths.clear();
  const retried = await restore.applyRestoreIntoEmpty(restoreEnv(vault, device), zipBytes);
  assert.equal(retried.ok, true, JSON.stringify(retried));
  assert.equal(new TextDecoder().decode(vault.files.get(".tsumugi/index.json")), SOURCE_VAULT[".tsumugi/index.json"]);
  assert.equal(device.stores.conversations.length, 1);
  // Negative control: a broken skeleton JSON that is NOT a prefix of the backup content is
  // not provably this restore's residue, so it is never overwritten.
  const foreign = new MemVault({ ...FRESH_VAULT, ".tsumugi/index.json": "{\"someone-else\":" });
  assert.deepEqual(
    await restore.applyRestoreIntoEmpty(restoreEnv(foreign, new MemDevice(FRESH_SETTINGS)), zipBytes),
    { ok: false, reason: "vault-not-empty" });
  assert.deepEqual(foreign.written, []);
});

test("busy / recovery-in-progress refuse before writing", async () => {
  const zipBytes = await makeBackupZip();
  const vault = new MemVault(FRESH_VAULT);
  assert.deepEqual(
    await restore.applyRestoreIntoEmpty(restoreEnv(vault, new MemDevice(FRESH_SETTINGS), { isDetachedWriteInFlight: async () => true }), zipBytes),
    { ok: false, reason: "busy" });
  assert.deepEqual(
    await restore.applyRestoreIntoEmpty(restoreEnv(vault, new MemDevice(FRESH_SETTINGS), { isRecoveryBlocking: async () => true }), zipBytes),
    { ok: false, reason: "recovery-in-progress" });
  assert.deepEqual(vault.written, []);
});

test("the production device replacement is one transaction: credentials and epoch survive, the old journal does not", async () => {
  await db.saveApiKey("FICTIONAL-PROD-KEY", "gemini");
  const parsed = await restore.parseBackupForRestore(await makeBackupZip());
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  const r = await db.replaceBackupDeviceStores(parsed.plan.device, {
    preserveSettingKeys: restore.RESTORE_PRESERVE_SETTING_KEYS,
    dropSettingKeys: restore.RESTORE_DROP_SETTING_KEYS,
  });
  assert.equal(r.preservedCredentialKeys, 1);
  assert.equal(await db.loadApiKey("gemini"), "FICTIONAL-PROD-KEY");
  const snap = await db.readBackupDeviceSnapshot();
  assert.equal(snap.stores.conversations.length, 1);
  assert.equal(snap.stores.memoryObjects.length, 1);
  const settings = new Map(snap.stores.settings.map((row) => [String(row.key), row.value]));
  assert.equal(settings.has("vaultRecoveryJournal"), false);
  assert.match(String(settings.get("profileWill:v1:fictional-vault")), /will-1/);
});
