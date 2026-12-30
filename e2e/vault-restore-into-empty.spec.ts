/* eslint-disable @typescript-eslint/no-explicit-any */
// 「控えから戻す」（空の状態への取り込み、オーナー決定 2026-12-20 案A）in a real browser: real IndexedDB, Web Locks and OPFS.
// A backup made from a seeded world restores into an emptied device + fresh Vault skeleton; restoring again (data exists) and a broken
// file are refused. The app-level test drives Settings on Android: create + download a backup, wipe the device and Vault, then pick the
// downloaded file through the standard file input and get the record back. Fictional data only.
import { test, expect, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";

const BASE = "http://localhost:3100";
const bundle = path.join(__dirname, ".build/harness.js");
const ANDROID_UA = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

test("harness: a backup restores into an empty device and fresh Vault; a second restore and a broken file are refused", async ({ page }) => {
  test.setTimeout(150_000);
  await page.goto(`${BASE}/data`); await page.addScriptTag({ path: bundle });
  const r: any = await page.evaluate(async () => {
    const { dbm, proj, lockMod, backup, restore, saveLock, journal, vault } = (window as any).D;
    const T = "2026-10-20T00:00:00.000Z";
    const opfs = await navigator.storage.getDirectory();
    for (const name of ["restore-vault", "restore-vault-fresh"]) { try { await opfs.removeEntry(name, { recursive: true }); } catch { /* not there */ } }
    const root = await opfs.getDirectoryHandle("restore-vault", { create: true });
    const write = async (dir: any, p: string, text: string) => {
      const parts = p.split("/"); let d = dir; for (const part of parts.slice(0, -1)) d = await d.getDirectoryHandle(part, { create: true });
      const w = await (await d.getFileHandle(parts.at(-1), { create: true })).createWritable(); await w.write(text); await w.close();
    };
    await write(root, ".tsumugi/vault-identity.json", JSON.stringify({ vaultId: "fictional-restore", createdAt: T }));
    await write(root, ".tsumugi/registry-meta.json", JSON.stringify({ schemaVersion: 1, updatedAt: T, lastFullResyncAt: null, baselineEstablishedAt: "2026-01-01T00:00:00.000Z" }));
    const ident = { id: "current", vaultId: "fictional-restore", activeVaultEpoch: 0, registryGeneration: "g", pairedAt: T, pendingCandidateVaultId: null, updatedAt: T };
    await dbm.putVaultIdentityRecord(ident); await dbm.markVaultEpochCommitted(0); await dbm.markVaultWorldJournalMigrated(); lockMod.setTabVaultEpoch(0);
    const mem = { id: "rs-mem-1", date: "2026-10-20T09:15:00.000Z", types: ["conversation"], conversationId: "fictional-conv", content: "本文 架空の戻す記録", summary: "架空の戻す記録", keywords: [], themeIds: [], personIds: [], emotionIds: [], goalIds: [], ideaIds: [], eventIds: [], links: [], createdAt: T, updatedAt: T, metadata: { id: "meta-rs-mem-1", source: "ai-capture", sourceType: "chat", schemaVersion: "0.1", createdAt: T, updatedAt: T } };
    const seeded = await proj.reconcileMemoryOutboxEntry({ root, vaultIdentity: ident, now: () => T }, await dbm.putMemoryObjectWithOutbox(mem, "memory"));
    if (seeded.status !== "done") throw new Error("seed-not-done:" + JSON.stringify(seeded));
    await dbm.saveApiKey("FICTIONAL-E2E-KEY-1111", "gemini");
    const made = await backup.createVaultBackup({ root, readDevice: dbm.readBackupDeviceSnapshot, withWorldRead: lockMod.withVaultWorldRead, now: () => new Date().toISOString(), runId: () => `backup-restore-e2e-${Date.now()}`, build: "e2e", backend: "opfs", sleep: (ms: number) => new Promise((res) => setTimeout(res, ms)) }, { retryDelayMs: 200, attempts: 5 });
    if (!made.ok) throw new Error("backup-failed:" + JSON.stringify(made));
    const zipBytes: Uint8Array = made.zip;
    // a new device: device stores emptied (epoch + API key stay), a fresh Vault skeleton
    const empty = Object.fromEntries(dbm.BACKUP_DEVICE_STORES.map((n: string) => [n, []]));
    await dbm.replaceBackupDeviceStores(empty, { preserveSettingKeys: restore.RESTORE_PRESERVE_SETTING_KEYS, dropSettingKeys: restore.RESTORE_DROP_SETTING_KEYS });
    const fresh = await opfs.getDirectoryHandle("restore-vault-fresh", { create: true });
    await write(fresh, ".tsumugi/schema-version.json", JSON.stringify({ schemaVersion: "0.1" }, null, 2));
    await write(fresh, ".tsumugi/index.json", "{}");
    await write(fresh, ".tsumugi/vault-identity.json", JSON.stringify({ vaultId: "brand-new", createdAt: T }));
    await write(fresh, ".tsumugi/registry-meta.json", JSON.stringify({ schemaVersion: 1, updatedAt: T, lastFullResyncAt: null, baselineEstablishedAt: T }));
    const env = {
      root: fresh, readDevice: dbm.readBackupDeviceSnapshot, applyDevice: dbm.replaceBackupDeviceStores,
      withExclusive: async (fn: any) => { const locked = await lockMod.runVaultWorldExclusiveWhenIdle(() => saveLock.withVaultSaveLock(fn)); return locked.timedOut || locked.result === undefined ? { ok: false } : { ok: true, value: locked.result }; },
      isDetachedWriteInFlight: vault.hasAnyDetachedVaultWriteInFlightAnyTab,
      isRecoveryBlocking: () => journal.isRecoveryBlockingNormalWrites(),
    };
    const broken = await restore.applyRestoreIntoEmpty(env, zipBytes.subarray(0, zipBytes.length - 50));
    const restored = await restore.applyRestoreIntoEmpty(env, zipBytes);
    const again = await restore.applyRestoreIntoEmpty(env, zipBytes);
    const back = await dbm.getMemoryObject("rs-mem-1");
    let vaultMd = "";
    const walk = async (dir: any, prefix: string): Promise<void> => { for await (const [n, h] of dir.entries()) { if (h.kind === "directory") await walk(h, prefix + n + "/"); else if (n.endsWith(".md")) vaultMd += await (await h.getFile()).text(); } };
    await walk(fresh, "");
    return { broken, restored: restored.ok ? { ok: true, preserved: restored.preservedCredentialKeys } : restored, again, summary: back?.summary ?? null, vaultMd, key: await dbm.loadApiKey("gemini") };
  });
  expect(r.broken).toEqual({ ok: false, reason: "corrupt" });
  expect(r.restored).toEqual({ ok: true, preserved: 1 });
  expect(r.again).toEqual({ ok: false, reason: "device-not-empty" });
  expect(r.summary).toBe("架空の戻す記録");
  expect(r.vaultMd).toContain("本文 架空の戻す記録");
  expect(r.key).toBe("FICTIONAL-E2E-KEY-1111");
});

/** app world: one conversation and its Memory, saved normally (as in vault-backup.spec) */
async function seedApp(page: Page) {
  await page.goto(`${BASE}/data`); await page.addScriptTag({ path: bundle });
  await page.evaluate(async () => {
    const { dbm, bootstrap } = (window as any).D; const root = await navigator.storage.getDirectory();
    const T = new Date(Date.now() - 86_400_000).toISOString();
    const meta = (id: string) => ({ id: `meta-${id}`, source: "ai-capture", sourceType: "chat", schemaVersion: "0.1", createdAt: T, updatedAt: T });
    await dbm.saveVaultHandle(root); await dbm.markVaultEpochCommitted(0); await dbm.markVaultWorldJournalMigrated();
    await dbm.putConversationWithOutbox({ id: "app-rs-conv", persona: "companion", status: "captured", startedAt: T, endedAt: T, createdAt: T, updatedAt: T, turns: [{ role: "user", content: "架空の散歩の話", timestamp: T }, { role: "ai", content: "そうでしたか。", timestamp: T }], memoryObjectIds: ["app-rs-mem"], metadata: meta("app-rs-conv") });
    await dbm.putMemoryObjectWithOutbox({ id: "app-rs-mem", date: T, types: ["conversation"], conversationId: "app-rs-conv", content: "本文 架空の散歩の記録", summary: "架空の散歩の記録", keywords: [], themeIds: [], personIds: [], emotionIds: [], goalIds: [], ideaIds: [], eventIds: [], links: [], evidenceQuotes: [], createdAt: T, updatedAt: T, metadata: meta("app-rs-mem") });
    await bootstrap.runSaveFoundationBootstrap({ root });
  });
}
async function openSettings(page: Page) {
  await page.goto(BASE);
  await page.getByRole("button", { name: /タップして始める|tsumugiを開く/ }).click();
  await page.getByRole("navigation", { name: "メインナビゲーション" }).getByRole("button", { name: "設定" }).click();
}

test.describe("Android app (Settings)", () => {
  test.use({ userAgent: ANDROID_UA, viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true, acceptDownloads: true });
  test("download a backup, wipe the device, then restore from the picked file; restoring again and a broken file are refused in plain words", async ({ page }) => {
    test.setTimeout(240_000);
    await page.addInitScript(() => { Object.defineProperty(window, "showSaveFilePicker", { value: undefined, configurable: true }); Object.defineProperty(navigator, "canShare", { value: () => false, configurable: true }); });
    await seedApp(page);
    await openSettings(page);
    await page.getByRole("button", { name: "バックアップを作成" }).click();
    await expect(page.getByText("バックアップを作成し、読み戻して内容を確認しました。")).toBeVisible({ timeout: 60_000 });
    const downloading = page.waitForEvent("download");
    await page.getByRole("button", { name: "端末の外に書き出す" }).click();
    const download = await downloading;
    const saved = test.info().outputPath("restore-backup.zip"); await download.saveAs(saved);
    // a new device: empty the device stores and the Vault (OPFS root), keeping only epoch/handle
    await page.goto(`${BASE}/data`); await page.addScriptTag({ path: bundle });
    await page.evaluate(async () => {
      const { dbm, restore } = (window as any).D;
      const empty = Object.fromEntries(dbm.BACKUP_DEVICE_STORES.map((n: string) => [n, []]));
      await dbm.replaceBackupDeviceStores(empty, { preserveSettingKeys: restore.RESTORE_PRESERVE_SETTING_KEYS, dropSettingKeys: restore.RESTORE_DROP_SETTING_KEYS });
      const root = await navigator.storage.getDirectory();
      for await (const [name] of (root as any).entries()) await root.removeEntry(name, { recursive: true });
    });
    await openSettings(page);
    const section = page.getByTestId("vault-restore-empty");
    await expect(section).toContainText("控えから戻す", { timeout: 60_000 });
    await expect(section).toContainText("クラウドやパソコンにあるファイルも選べます");
    // a broken file is refused before anything is written
    const broken = test.info().outputPath("broken.zip");
    fs.writeFileSync(broken, fs.readFileSync(saved).subarray(0, 200));
    await page.getByTestId("vault-restore-input").setInputFiles(broken);
    await expect(section).toContainText("壊れています", { timeout: 60_000 });
    // the real backup: confirm screen, then restore
    await page.getByTestId("vault-restore-input").setInputFiles(saved);
    await expect(section).toContainText("会話1件・Memory 1件", { timeout: 60_000 });
    await expect(section).toContainText("戻るのは控えを作った時点の状態です");
    await page.getByRole("button", { name: "この控えから戻す" }).click();
    await expect(page.getByTestId("vault-restore-done")).toBeVisible({ timeout: 60_000 });
    // the app reloads itself; the record is back on the device
    await page.waitForLoadState("load");
    await page.goto(`${BASE}/data`); await page.addScriptTag({ path: bundle });
    const counts = await page.evaluate(async () => {
      const snap = await (window as any).D.dbm.readBackupDeviceSnapshot();
      return { conversations: snap.stores.conversations.length, memories: snap.stores.memoryObjects.length };
    });
    expect(counts).toEqual({ conversations: 1, memories: 1 });
    // restoring again is refused: the device already has records (never merged)
    await openSettings(page);
    await page.getByTestId("vault-restore-input").setInputFiles(saved);
    await expect(page.getByTestId("vault-restore-empty")).toContainText("既に記録があるため", { timeout: 60_000 });
  });

  test("interrupted restore leaving a partial skeleton JSON: after restart the entry is still shown and the same backup completes", async ({ page }) => {
    test.setTimeout(240_000);
    await page.addInitScript(() => { Object.defineProperty(window, "showSaveFilePicker", { value: undefined, configurable: true }); Object.defineProperty(navigator, "canShare", { value: () => false, configurable: true }); });
    await seedApp(page);
    await openSettings(page);
    await page.getByRole("button", { name: "バックアップを作成" }).click();
    await expect(page.getByText("バックアップを作成し、読み戻して内容を確認しました。")).toBeVisible({ timeout: 60_000 });
    const downloading = page.waitForEvent("download");
    await page.getByRole("button", { name: "端末の外に書き出す" }).click();
    const download = await downloading;
    const saved = test.info().outputPath("restore-backup-interrupted.zip"); await download.saveAs(saved);
    // a new device where a previous restore was cut off halfway through .tsumugi/index.json:
    // device stores emptied, and only the partial skeleton JSON (a prefix of the backup's) remains
    await page.goto(`${BASE}/data`); await page.addScriptTag({ path: bundle });
    await page.evaluate(async () => {
      const { dbm, restore } = (window as any).D;
      const empty = Object.fromEntries(dbm.BACKUP_DEVICE_STORES.map((n: string) => [n, []]));
      await dbm.replaceBackupDeviceStores(empty, { preserveSettingKeys: restore.RESTORE_PRESERVE_SETTING_KEYS, dropSettingKeys: restore.RESTORE_DROP_SETTING_KEYS });
      const root = await navigator.storage.getDirectory();
      for await (const [name] of (root as any).entries()) await root.removeEntry(name, { recursive: true });
      const tsumugi = await root.getDirectoryHandle(".tsumugi", { create: true });
      const w = await (await tsumugi.getFileHandle("index.json", { create: true })).createWritable();
      await w.write("{"); await w.close();
    });
    // restart: the Vault cannot connect (partial JSON), but the restore entry must still be reachable
    await openSettings(page);
    await expect(page.getByText("保存先の中の、Tsumugiが使うファイルが壊れているため")).toBeVisible({ timeout: 60_000 });
    const section = page.getByTestId("vault-restore-empty");
    await expect(section).toContainText("控えから戻す", { timeout: 60_000 });
    await expect(page.getByText("同じ控えファイルをもう一度選ぶと、続きから戻すことができます")).toBeVisible();
    await page.getByTestId("vault-restore-input").setInputFiles(saved);
    await expect(section).toContainText("会話1件・Memory 1件", { timeout: 60_000 });
    await page.getByRole("button", { name: "この控えから戻す" }).click();
    await expect(page.getByTestId("vault-restore-done")).toBeVisible({ timeout: 60_000 });
    await page.waitForLoadState("load");
    await page.goto(`${BASE}/data`); await page.addScriptTag({ path: bundle });
    const counts = await page.evaluate(async () => {
      const snap = await (window as any).D.dbm.readBackupDeviceSnapshot();
      return { conversations: snap.stores.conversations.length, memories: snap.stores.memoryObjects.length };
    });
    expect(counts).toEqual({ conversations: 1, memories: 1 });
  });
});
