/* eslint-disable @typescript-eslint/no-explicit-any */
// 「書き留める」（入り口再編・単位2+3）: home entry -> note list/editor, autosave to IndexedDB,
// reopen keeps the body, edits save, an empty new note creates no record, emptying an existing
// note keeps the original (deletion is unit 4), and saving works with the AI API unreachable.
// Unit 3: closing a created/edited note captures it into Memories (mocked /api/capture);
// an unchanged open/close calls no API; failure shows 記憶に反映できていません with manual retry.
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

test("note panel: create -> autosave -> list -> reopen keeps body -> edit saves; closing captures, unchanged reopen does not", async ({ page }) => {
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
  // closing a created note attempts Memory capture; the 503 fake API makes it fail visibly
  await expect(page.getByTestId("note-list-memory-status")).toHaveText("記憶に反映できていません");
  expect(apiRequests.filter((u) => u.includes("/api/capture"))).toHaveLength(1);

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
  // the failed capture is shown in the editor with a manual retry, apart from the save state
  await expect(page.getByTestId("note-memory-status")).toContainText("記憶に反映できていません");
  await expect(page.getByTestId("note-capture-retry")).toBeVisible();
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");

  // closing without changes must not call the API again (no unintended consumption)
  const captureCalls = apiRequests.filter((u) => u.includes("/api/capture")).length;
  await page.getByTestId("note-back").click();
  await page.waitForTimeout(500);
  expect(apiRequests.filter((u) => u.includes("/api/capture"))).toHaveLength(captureCalls);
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

/** note-derived Memories + note Capture state currently in IndexedDB */
const noteMemoryState = (page: Page) => page.evaluate(async () => {
  const db: IDBDatabase = await new Promise((res, rej) => { const r = indexedDB.open("tsumugi"); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const read = (store: string): Promise<any[]> => new Promise((res, rej) => { const q = db.transaction(store, "readonly").objectStore(store).getAll(); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
  const [memories, sources] = [await read("memoryObjects"), await read("sources")];
  db.close();
  const note = sources.find((s) => s.sourceType === "note");
  return {
    memories: memories.filter((m) => m.metadata?.sourceType === "note").map((m) => ({ id: m.id, sourceId: m.sourceId, conversationId: m.conversationId ?? null, summary: m.summary })),
    noteId: note?.id ?? null,
    capturedHash: note?.sourceDetail?.capturedHash ?? null,
    currentMemoryIds: note?.sourceDetail?.currentMemoryIds ?? null,
  };
});

/** fictional capture API: succeeds with one Memory extracted from the note body */
async function fakeCaptureApi(page: Page, bodies: any[]) {
  await page.route("**/api/**", async (route) => {
    const url = route.request().url();
    if (url.includes("/api/capture")) {
      bodies.push(JSON.parse(route.request().postData() ?? "{}"));
      await route.fulfill({
        status: 200, contentType: "application/json",
        body: JSON.stringify({ memories: [{ types: ["event"], confidence: 0.9, eventTimeSource: "none", content: "登山の計画を立てたと書いた", summary: "登山の計画", keywords: ["登山"], evidenceUserMessageIndexes: [0] }] }),
      });
      return;
    }
    await route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
  });
}

test("note panel: closing a note forms a note-derived Memory and records the positive set", async ({ page }) => {
  await seed(page);
  const bodies: any[] = [];
  await fakeCaptureApi(page, bodies);
  await openApp(page);
  await openNotes(page);
  await page.getByTestId("note-new").click();
  await page.getByTestId("note-editor").fill("登山の計画を立てた（架空）");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-back").click();

  await expect.poll(async () => (await noteMemoryState(page)).memories.length).toBe(1);
  const state = await noteMemoryState(page);
  expect(state.memories[0].sourceId).toBe(state.noteId);
  expect(state.memories[0].conversationId).toBeNull();
  expect(state.capturedHash).toMatch(/^sha256:[0-9a-f]{64}$/);
  expect(JSON.parse(state.currentMemoryIds)).toEqual([state.memories[0].id]);
  expect(bodies).toHaveLength(1);
  expect(bodies[0].origin).toBe("note");

  // reopening shows the reflected state; the list stays quiet in the normal state
  await expect(page.getByTestId("note-list-memory-status")).toHaveCount(0);
  await page.getByTestId("note-list-item").click();
  await expect(page.getByTestId("note-memory-status")).toContainText("記憶に反映済み");
  await expect(page.getByTestId("note-capture-retry")).toHaveCount(0);
});

test("note panel: failed capture can be retried manually and then lands", async ({ page }) => {
  await seed(page);
  const apiRequests = await fakeApi(page); // every /api/* fails first
  await openApp(page);
  await openNotes(page);
  await page.getByTestId("note-new").click();
  await page.getByTestId("note-editor").fill("登山の計画を立てた（架空）");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-back").click();
  await expect(page.getByTestId("note-list-memory-status")).toHaveText("記憶に反映できていません");
  expect((await noteMemoryState(page)).memories).toEqual([]);

  // API recovers; manual retry from the editor lands the Memory
  await page.unroute("**/api/**");
  const bodies: any[] = [];
  await fakeCaptureApi(page, bodies);
  await page.getByTestId("note-list-item").click();
  await page.getByTestId("note-capture-retry").click();
  await expect(page.getByTestId("note-memory-status")).toContainText("記憶に反映済み");
  await expect.poll(async () => (await noteMemoryState(page)).memories.length).toBe(1);
  expect(bodies).toHaveLength(1);
  expect(apiRequests.filter((u) => u.includes("/api/capture")).length).toBeGreaterThan(0);
});

/** capture API whose first response is held until released (a slow in-flight Capture) */
async function gatedCaptureApi(page: Page, bodies: any[]) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let captureCount = 0;
  await page.route("**/api/**", async (route) => {
    const url = route.request().url();
    if (url.includes("/api/capture")) {
      bodies.push(JSON.parse(route.request().postData() ?? "{}"));
      captureCount += 1;
      if (captureCount === 1) await gate;
      await route.fulfill({
        status: 200, contentType: "application/json",
        body: JSON.stringify({ memories: [{ types: ["event"], confidence: 0.9, eventTimeSource: "none", content: "メモに書いた", summary: "メモの内容", keywords: ["メモ"], evidenceUserMessageIndexes: [0] }] }),
      });
      return;
    }
    await route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
  });
  return { release: () => release() };
}

test("note panel: reopening while Capture is in flight refreshes the editor base on completion", async ({ page }) => {
  await seed(page);
  const bodies: any[] = [];
  const gate = await gatedCaptureApi(page, bodies);
  await openApp(page);
  await openNotes(page);
  await page.getByTestId("note-new").click();
  await page.getByTestId("note-editor").fill("登山の計画を立てた（架空）");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-close").click();
  await expect.poll(() => bodies.length).toBe(1); // Capture is in flight, response held

  // reopen before completion: the panel holds the pre-Capture version of the Source
  await openNotes(page);
  await page.getByTestId("note-list-item").click();
  await expect(page.getByTestId("note-editor")).toHaveValue("登山の計画を立てた（架空）");
  await expect(page.getByTestId("note-memory-status")).toContainText("記憶に反映中");

  gate.release();
  // completion notification re-fetches the Source: reflected state shows without reopening
  await expect(page.getByTestId("note-memory-status")).toContainText("記憶に反映済み");

  // editing afterwards saves against the refreshed base (no spurious version conflict)
  await page.getByTestId("note-editor").fill("登山の計画を立てた（架空）\n持ち物を追加");
  await expect.poll(() => sourceContents(page)).toContain("登山の計画を立てた（架空）\n持ち物を追加");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await expect(page.getByText("別の画面で更新されたため")).toHaveCount(0);
});

test("note panel: editing to a new body and closing during Capture queues the new body", async ({ page }) => {
  await seed(page);
  const bodies: any[] = [];
  const gate = await gatedCaptureApi(page, bodies);
  await openApp(page);
  await openNotes(page);
  await page.getByTestId("note-new").click();
  await page.getByTestId("note-editor").fill("最初の本文（架空）");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-close").click();
  await expect.poll(() => bodies.length).toBe(1); // Capture of the first body is in flight

  // reopen, edit to a different body, and close again while the first Capture runs
  await openNotes(page);
  await page.getByTestId("note-list-item").click();
  await page.getByTestId("note-editor").fill("書き換えた本文（架空）");
  await expect.poll(() => sourceContents(page)).toContain("書き換えた本文（架空）");
  await page.getByTestId("note-close").click();
  await expect(page.getByTestId("note-panel")).toHaveCount(0);

  gate.release();
  // the first result is refused as source-changed; the queued explicit request
  // then captures the latest body instead of leaving it uncaptured
  await expect.poll(() => bodies.length).toBe(2);
  expect(JSON.stringify(bodies[1])).toContain("書き換えた本文（架空）");
  await expect.poll(async () => (await noteMemoryState(page)).memories.length).toBe(1);
  const state = await noteMemoryState(page);
  expect(state.capturedHash).toMatch(/^sha256:[0-9a-f]{64}$/);
  expect(JSON.parse(state.currentMemoryIds)).toEqual([state.memories[0].id]);

  await openNotes(page);
  await page.getByTestId("note-list-item").click();
  await expect(page.getByTestId("note-editor")).toHaveValue("書き換えた本文（架空）");
  await expect(page.getByTestId("note-memory-status")).toContainText("記憶に反映済み");
});
