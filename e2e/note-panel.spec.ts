/* eslint-disable @typescript-eslint/no-explicit-any */
// 「書き留める」（入り口再編・単位2）: home entry -> note list/editor, autosave to IndexedDB only,
// reopen keeps the body, edits save, an empty new note creates no record, emptying an existing
// note keeps the original (deletion is unit 4), and saving works with the AI API unreachable.
// Unit 2 never calls the AI API and never creates Memories; the /api/* request log asserts that.
import { test, expect, type Page } from "@playwright/test";
import path from "node:path";

const BASE = "http://localhost:3100";
const bundle = path.join(__dirname, ".build/harness.js");

/** a real OPFS Vault (same seed shape as navigation.spec.ts) so the app starts connected */
async function seed(page: Page) {
  await page.goto(`${BASE}/data`);
  await page.addScriptTag({ path: bundle });
  await page.evaluate(async () => {
    const { dbm, bootstrap } = (window as any).D; const root = await navigator.storage.getDirectory();
    const T = new Date(Date.now() - 86_400_000).toISOString();
    const meta = { id: "meta-note-conv", source: "ai-capture", sourceType: "chat", schemaVersion: "0.1", createdAt: T, updatedAt: T };
    await dbm.saveVaultHandle(root); await dbm.markVaultEpochCommitted(0); await dbm.markVaultWorldJournalMigrated();
    await dbm.putConversationWithOutbox({ id: "note-conv-0001", persona: "companion", status: "captured", startedAt: T, endedAt: T, createdAt: T, updatedAt: T, turns: [{ role: "user", content: "昨日の散歩の話（架空）", timestamp: T }, { role: "ai", content: "そうでしたか。", timestamp: T }], memoryObjectIds: [], metadata: meta });
    await bootstrap.runSaveFoundationBootstrap({ root });
  });
}

/** fictional AI: every /api/* call fails; returns the URLs requested (resettable by the caller) */
async function fakeApi(page: Page): Promise<string[]> {
  const requests: string[] = [];
  await page.route("**/api/**", async (route) => {
    requests.push(route.request().url());
    await route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
  });
  return requests;
}

async function openApp(page: Page) {
  await page.goto(BASE);
  await page.getByRole("button", { name: "tsumugiを開く" }).click();
  await expect(page.getByText("今日は、どう話そう？")).toBeVisible();
}

async function openNotes(page: Page) {
  await page.getByRole("button", { name: "書き留める", exact: true }).click();
  await expect(page.getByTestId("note-panel")).toBeVisible();
  await expect(page.getByTestId("note-new")).toBeVisible();
}

/** note bodies currently in IndexedDB (the sources store), newest content match first */
const sourceContents = (page: Page) => page.evaluate(async () => {
  const db: IDBDatabase = await new Promise((res, rej) => { const r = indexedDB.open("tsumugi"); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const all: any[] = await new Promise((res, rej) => { const q = db.transaction("sources", "readonly").objectStore("sources").getAll(); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
  db.close();
  return all.map((s) => s.content as string);
});

test("note panel: create -> autosave -> list -> reopen keeps body -> edit saves, without any AI API call", async ({ page }) => {
  await seed(page);
  const apiRequests = await fakeApi(page);
  await openApp(page);
  await page.waitForTimeout(500); // let startup settle, then only count requests caused by note operations
  apiRequests.length = 0;

  await openNotes(page);
  await expect(page.getByText("まだメモはありません。")).toBeVisible();
  await page.getByTestId("note-new").click();
  const editor = page.getByTestId("note-editor");
  await editor.fill("買い物のメモ（架空）\n牛乳と卵");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await expect.poll(() => sourceContents(page)).toContain("買い物のメモ（架空）\n牛乳と卵");

  await page.getByTestId("note-back").click();
  const item = page.getByTestId("note-list-item");
  await expect(item).toHaveCount(1);
  await expect(item).toContainText("買い物のメモ（架空）");

  await item.click();
  await expect(editor).toHaveValue("買い物のメモ（架空）\n牛乳と卵");
  await editor.fill("買い物のメモ（架空）\n牛乳と卵とパン");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-close").click();
  await expect(page.getByTestId("note-panel")).toHaveCount(0);

  // reopening the panel shows the edited body (persisted, not just in-memory state)
  await openNotes(page);
  await page.getByTestId("note-list-item").click();
  await expect(editor).toHaveValue("買い物のメモ（架空）\n牛乳と卵とパン");
  await expect.poll(() => sourceContents(page)).toContain("買い物のメモ（架空）\n牛乳と卵とパン");

  expect(apiRequests).toEqual([]);
});

test("note panel: an empty new note creates no record, and emptying an existing note keeps the original", async ({ page }) => {
  await seed(page);
  await fakeApi(page);
  await openApp(page);
  await openNotes(page);

  await page.getByTestId("note-new").click();
  await page.getByTestId("note-editor").fill("   \n  ");
  await page.getByTestId("note-back").click();
  await expect(page.getByText("まだメモはありません。")).toBeVisible();
  await expect(page.getByTestId("note-list-item")).toHaveCount(0);
  expect((await sourceContents(page)).filter((c) => c.trim() === "")).toEqual([]);

  await page.getByTestId("note-new").click();
  await page.getByTestId("note-editor").fill("消さないでほしいメモ（架空）");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-back").click();
  await page.getByTestId("note-list-item").click();
  await page.getByTestId("note-editor").fill("");
  await expect(page.getByTestId("note-save-status")).toContainText("元の記録はそのまま残ります");
  await page.getByTestId("note-back").click();
  await expect(page.getByTestId("note-list-item")).toContainText("消さないでほしいメモ（架空）");
  await expect.poll(() => sourceContents(page)).toContain("消さないでほしいメモ（架空）");
});

test("note panel: saving works while every AI API request is blocked", async ({ page }) => {
  await seed(page);
  await page.route("**/api/**", async (route) => {
    await route.abort();
  });
  await openApp(page);
  await openNotes(page);
  await page.getByTestId("note-new").click();
  await page.getByTestId("note-editor").fill("APIなしでも保存できるメモ（架空）");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-back").click();
  await expect(page.getByTestId("note-list-item")).toContainText("APIなしでも保存できるメモ（架空）");
  await expect.poll(() => sourceContents(page)).toContain("APIなしでも保存できるメモ（架空）");
});

test("note panel: a second tab saving first is not overwritten; the stale editor can save as a new note", async ({ page, context }) => {
  await seed(page);
  await fakeApi(page);
  await openApp(page);
  await openNotes(page);
  await page.getByTestId("note-new").click();
  await page.getByTestId("note-editor").fill("共有メモ（架空）");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-back").click();
  await page.getByTestId("note-list-item").click(); // first tab keeps the editor open on this version

  const other = await context.newPage();
  await fakeApi(other);
  await openApp(other);
  await openNotes(other);
  await other.getByTestId("note-list-item").click();
  await other.getByTestId("note-editor").fill("共有メモ（架空）\n別の画面で追記");
  await expect(other.getByTestId("note-save-status")).toHaveText("保存済み");

  // the first tab is now editing a stale version: its autosave must stop, not overwrite
  await page.getByTestId("note-editor").fill("共有メモ（架空）\n古い画面で追記");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存できていません");
  await expect(page.getByText("別の画面で更新されたため")).toBeVisible();
  await expect(page.getByTestId("note-editor")).toHaveValue("共有メモ（架空）\n古い画面で追記"); // body kept on screen
  expect(await sourceContents(page)).toContain("共有メモ（架空）\n別の画面で追記");
  expect(await sourceContents(page)).not.toContain("共有メモ（架空）\n古い画面で追記");

  await page.getByTestId("note-save-as-new").click();
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  const contents = await sourceContents(page);
  expect(contents).toContain("共有メモ（架空）\n別の画面で追記");
  expect(contents).toContain("共有メモ（架空）\n古い画面で追記");
  await other.close();
});

test("note panel: after another tab switches the Vault (epoch moves), this tab's autosave is refused", async ({ page }) => {
  await seed(page);
  await fakeApi(page);
  await openApp(page);
  await openNotes(page);
  await page.getByTestId("note-new").click();
  await page.getByTestId("note-editor").fill("切替前のメモ（架空）");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");

  // simulate the other tab's Vault switch commit: only the shared epoch moves;
  // no notification reaches this tab, so the save path itself must refuse
  await page.evaluate(async () => {
    const db: IDBDatabase = await new Promise((res, rej) => { const r = indexedDB.open("tsumugi"); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    await new Promise<void>((res, rej) => {
      const tx = db.transaction("settings", "readwrite");
      tx.objectStore("settings").put(1, "activeVaultEpoch");
      tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error);
    });
    db.close();
  });

  await page.getByTestId("note-editor").fill("切替前のメモ（架空）\n切替後に書いた分");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存できていません");
  await expect(page.getByText("保存先が切り替わったため、この画面の変更は保存されていません")).toBeVisible();
  await expect(page.getByTestId("note-editor")).toHaveValue("切替前のメモ（架空）\n切替後に書いた分"); // body kept on screen
  expect(await sourceContents(page)).toContain("切替前のメモ（架空）");
  expect(await sourceContents(page)).not.toContain("切替前のメモ（架空）\n切替後に書いた分");
});
