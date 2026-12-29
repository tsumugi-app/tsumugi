/* eslint-disable @typescript-eslint/no-explicit-any */
// 「書き留める」（入り口再編・単位2+3、2026-12-16 UX改訂）: home entry opens the writing
// screen directly (no list); autosave to IndexedDB; 「保存」 confirms + captures + blank new
// note; reopening is via calendar/history; an empty new note creates no record; emptying an
// existing note asks once before closing; saving works with the AI API unreachable.
// Unit 3: saving/closing a created/edited note captures it into Memories (mocked
// /api/capture); an unchanged open/close calls no API; failure shows
// 記憶に反映できていません with manual retry in the calendar note detail.
// Unit 4-2: deleting from the editor/calendar detail (with derived-Memory count).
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

/** fictional AI: every /api/* call fails, except Capture succeeds after
 *  `captureFailures` failed attempts when that is given; returns the URLs
 *  requested (resettable by the caller) */
async function fakeApi(page: Page, captureFailures = Number.POSITIVE_INFINITY): Promise<string[]> {
  const requests: string[] = [];
  let captures = 0;
  await page.route("**/api/**", async (route) => {
    requests.push(route.request().url());
    if (route.request().url().includes("/api/capture") && ++captures > captureFailures) {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ memories: [] }) });
    } else {
      await route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
    }
  });
  return requests;
}

async function openApp(page: Page) {
  await page.goto(BASE);
  await page.getByRole("button", { name: "tsumugiを開く" }).click();
  await expect(page.getByText("今日は、どうする？")).toBeVisible();
}

async function openNotes(page: Page) {
  await page.getByRole("button", { name: "書き留める", exact: true }).click();
  await expect(page.getByTestId("note-panel")).toBeVisible();
  await expect(page.getByTestId("note-editor")).toBeVisible();
}

/** open a note from calendar/history (today) into the NotePanel editor */
async function openNoteFromHistory(page: Page, text: string) {
  // editing a note from history overlays the editor and returns to history,
  // so history may already be open (on the note detail) here
  if (await page.getByTestId("history-note-detail").count()) {
    await page.getByTestId("panel-close").first().click();
  } else if ((await page.getByText("これまでの記憶", { exact: true }).count()) === 0) {
    const nav = page.getByRole("navigation", { name: "メインナビゲーション" });
    await nav.getByRole("button", { name: "これまでの記憶を見る" }).click();
  }
  await expect(page.getByText("これまでの記憶", { exact: true })).toBeVisible();
  await page.getByTestId("history-note-card").filter({ hasText: text }).first().click();
  await expect(page.getByTestId("history-note-detail")).toBeVisible();
  await page.getByTestId("history-note-edit").click();
  await expect(page.getByTestId("note-panel")).toBeVisible();
}

/** confirm deletion, ticking the "other editors stopped" checkbox when the dialog shows it */
async function confirmNoteDelete(page: Page) {
  // the dialog first scans the Vault (確認しています…); at real scale /
  // under parallel load that exceeds the default 5s expect timeout
  await expect(page.getByTestId("note-delete-confirm")).toBeVisible({ timeout: 60_000 });
  const checkbox = page.getByTestId("note-delete-dialog").locator('input[type="checkbox"]');
  if (await checkbox.count()) await checkbox.check();
  await page.getByTestId("note-delete-confirm").click();
  // A background save landing between the review and the execution makes
  // the delete stop as incomplete (by design: it does not delete over a
  // changed Vault). The person's exit is 削除を続ける, which re-reviews;
  // follow it until the deletion completes, as every caller asserts.
  const dialog = page.getByTestId("note-delete-dialog");
  for (let i = 0; i < 3; i++) {
    await expect(dialog).toContainText(/削除しました|削除を完了できませんでした/, { timeout: 60_000 });
    if ((await dialog.innerText()).includes("削除しました")) return;
    await page.getByTestId("note-delete-continue").click();
    await expect(page.getByTestId("note-delete-continue-confirm")).toBeVisible({ timeout: 60_000 });
    if (await checkbox.count()) await checkbox.check();
    await page.getByTestId("note-delete-continue-confirm").click();
  }
}

/** note bodies currently in IndexedDB (the sources store), newest content match first */
const sourceContents = (page: Page) => page.evaluate(async () => {
  const db: IDBDatabase = await new Promise((res, rej) => { const r = indexedDB.open("tsumugi"); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const all: any[] = await new Promise((res, rej) => { const q = db.transaction("sources", "readonly").objectStore("sources").getAll(); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
  db.close();
  return all.map((s) => s.content as string);
});

test("note panel: write -> autosave -> 保存 captures and blanks; reopen via calendar keeps body; unchanged close retries a failed capture, then does not capture again", async ({ page }) => {
  await seed(page);
  // Capture fails twice (保存 and the edit-close), then succeeds: closing
  // an unchanged but still-uncaptured note is an explicit retry
  // (「保存って打ったら反映されないと」2026-12-26), and only once the note
  // is captured does an unchanged close call no API.
  const apiRequests = await fakeApi(page, 2);
  await openApp(page);
  await page.waitForTimeout(500); // let startup settle, then only count requests caused by note operations
  apiRequests.length = 0;

  await openNotes(page);
  // no list in the writing screen; the editor is ready immediately
  await expect(page.getByTestId("note-list-item")).toHaveCount(0);
  const editor = page.getByTestId("note-editor");
  await expect(editor).toHaveValue("");
  await expect(page.getByTestId("note-memorize-switch")).toHaveAttribute("aria-checked", "true");
  await editor.fill("買い物のメモ（架空）\n牛乳と卵");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await expect.poll(() => sourceContents(page)).toContain("買い物のメモ（架空）\n牛乳と卵");

  // 保存: confirms, shows 保存しました。 briefly, attempts Memory capture
  // (503 fake API fails), and blanks for the next note
  await page.getByTestId("note-save").click();
  await expect(page.getByTestId("note-saved-confirmation")).toHaveText("保存しました。");
  await expect(editor).toHaveValue("");
  await expect(page.getByTestId("note-saved-confirmation")).toHaveCount(0);
  await expect.poll(() => apiRequests.filter((u) => u.includes("/api/capture")).length).toBe(1);
  await page.getByTestId("note-close").click();
  await expect(page.getByTestId("note-panel")).toHaveCount(0);

  // reopen via calendar/history: body persisted; failure + retry live in the note detail
  const nav = page.getByRole("navigation", { name: "メインナビゲーション" });
  await nav.getByRole("button", { name: "これまでの記憶を見る" }).click();
  await page.getByTestId("history-note-card").filter({ hasText: "買い物のメモ" }).first().click();
  await expect(page.getByTestId("history-note-capture-failed")).toContainText("記憶に反映できていません");
  await expect(page.getByTestId("history-note-capture-retry")).toBeVisible();
  await page.getByTestId("history-note-edit").click();
  await expect(editor).toHaveValue("買い物のメモ（架空）\n牛乳と卵");
  await editor.fill("買い物のメモ（架空）\n牛乳と卵とパン");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-close").click();
  await expect(page.getByTestId("note-panel")).toHaveCount(0);
  await expect.poll(() => sourceContents(page)).toContain("買い物のメモ（架空）\n牛乳と卵とパン");
  // wait for the edit-close capture to fire before counting (integration timing)
  await expect.poll(() => apiRequests.filter((u) => u.includes("/api/capture")).length).toBe(2);

  // closing without changes retries the capture that failed before (the
  // note is still uncaptured), and this time it lands
  await openNoteFromHistory(page, "買い物のメモ");
  await expect(editor).toHaveValue("買い物のメモ（架空）\n牛乳と卵とパン");
  await page.getByTestId("note-close").click();
  await expect.poll(() => apiRequests.filter((u) => u.includes("/api/capture")).length).toBe(3);
  await page.waitForTimeout(500);
  // now captured: closing without changes must not call the API again
  // (no unintended consumption)
  const captureCalls = apiRequests.filter((u) => u.includes("/api/capture")).length;
  await openNoteFromHistory(page, "買い物のメモ");
  await expect(editor).toHaveValue("買い物のメモ（架空）\n牛乳と卵とパン");
  await page.getByTestId("note-close").click();
  await page.waitForTimeout(500);
  expect(apiRequests.filter((u) => u.includes("/api/capture"))).toHaveLength(captureCalls);
});

test("note panel: an empty new note creates no record, and emptying an existing note asks once before closing", async ({ page }) => {
  await seed(page);
  await fakeApi(page);
  await openApp(page);
  await openNotes(page);

  await page.getByTestId("note-editor").fill("   \n  ");
  await page.getByTestId("note-save").click();
  // empty save creates no record and shows no confirmation
  await expect(page.getByTestId("note-saved-confirmation")).toHaveCount(0);
  await expect(page.getByTestId("note-editor")).toHaveValue("");
  expect((await sourceContents(page)).filter((c) => c.trim() === "")).toEqual([]);

  await page.getByTestId("note-editor").fill("消さないでほしいメモ（架空）");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-save").click();
  await expect(page.getByTestId("note-saved-confirmation")).toBeVisible();
  // typing during the confirmation starts the next note immediately
  await page.keyboard.type("次");
  await expect(page.getByTestId("note-editor")).toHaveValue("次");
  await page.getByTestId("note-editor").fill("");
  await page.getByTestId("note-close").click();
  await openNoteFromHistory(page, "消さないでほしいメモ");
  await page.getByTestId("note-editor").fill("");
  await expect(page.getByTestId("note-save-status")).toContainText("削除するか確認します");
  // closing asks once, with the derived-Memory count; 編集を続ける keeps the original
  await page.getByTestId("note-close").click();
  const dialog = page.getByTestId("note-delete-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("本文を空にしました");
  await expect(dialog).toContainText("ここから生まれた記憶");
  await expect(dialog).toContainText("ほかの記録から生まれた記憶は削除されません");
  await page.getByTestId("note-delete-cancel").click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId("note-editor")).toBeVisible();
  await expect.poll(() => sourceContents(page)).toContain("消さないでほしいメモ（架空）");
  // asking again and choosing 削除する deletes it
  await page.getByTestId("note-close").click();
  await expect(dialog).toBeVisible();
  await confirmNoteDelete(page);
  await expect(dialog).toContainText("削除しました");
  await page.getByTestId("note-delete-close").click();
  await expect(page.getByTestId("note-panel")).toHaveCount(0);
  expect(await sourceContents(page)).not.toContain("消さないでほしいメモ（架空）");
});

test("note panel: typing during the saved confirmation carries only the new input, regardless of cursor position", async ({ page }) => {
  await seed(page);
  await fakeApi(page);
  await openApp(page);
  await openNotes(page);

  const editor = page.getByTestId("note-editor");
  await editor.fill("前半後半（架空）");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  // edit in the middle of the body, then save: the cursor sits inside the saved text
  await editor.evaluate((el: HTMLTextAreaElement) => { el.focus(); el.setSelectionRange(2, 2); });
  await page.getByTestId("note-save").click();
  await expect(page.getByTestId("note-saved-confirmation")).toBeVisible();
  // typing during the confirmation must start the next note with only the new input,
  // never mixing in the saved body around the old cursor position
  await page.keyboard.type("次");
  await expect(editor).toHaveValue("次");
  await expect.poll(() => sourceContents(page)).toContain("次");
  expect(await sourceContents(page)).toContain("前半後半（架空）");
  expect(await sourceContents(page)).not.toContain("前半次後半（架空）");

  // pasting (insertText) during the confirmation is likewise only the pasted text
  await page.getByTestId("note-save").click();
  await expect(page.getByTestId("note-saved-confirmation")).toBeVisible();
  await page.keyboard.insertText("貼り付け分");
  await expect(editor).toHaveValue("貼り付け分");
  await expect.poll(() => sourceContents(page)).toContain("貼り付け分");

  // deletion keys during the confirmation do not modify the saved note
  await page.getByTestId("note-save").click();
  await expect(page.getByTestId("note-saved-confirmation")).toBeVisible();
  await page.keyboard.press("Backspace");
  await expect(editor).toHaveValue("");
  await expect(page.getByTestId("note-saved-confirmation")).toHaveCount(0);
  await expect(editor).toHaveValue("");
  expect(await sourceContents(page)).toContain("貼り付け分");
});

test("note panel: delete from the calendar detail and from the editor removes the note", async ({ page }) => {
  await seed(page);
  await fakeApi(page);
  await openApp(page);
  await openNotes(page);

  await page.getByTestId("note-editor").fill("カレンダーから消すメモ（架空）");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-close").click();
  const nav = page.getByRole("navigation", { name: "メインナビゲーション" });
  await nav.getByRole("button", { name: "これまでの記憶を見る" }).click();
  await page.getByTestId("history-note-card").filter({ hasText: "カレンダーから消すメモ" }).first().click();
  await page.getByTestId("history-note-delete").click();
  const dialog = page.getByTestId("note-delete-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("このメモを削除しますか？");
  await expect(dialog).toContainText("ほかの記録から生まれた記憶は削除されません");
  await confirmNoteDelete(page);
  await expect(dialog).toContainText("削除しました");
  await page.getByTestId("note-delete-close").click();
  await expect(page.getByTestId("history-note-card")).toHaveCount(0);
  expect(await sourceContents(page)).not.toContain("カレンダーから消すメモ（架空）");
  await page.getByTestId("panel-close").click();

  await openNotes(page);
  await page.getByTestId("note-editor").fill("編集画面から消すメモ（架空）");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-editor-delete").click();
  await expect(dialog).toBeVisible();
  await confirmNoteDelete(page);
  await expect(dialog).toContainText("削除しました");
  await page.getByTestId("note-delete-close").click();
  await expect(page.getByTestId("note-editor")).toHaveValue("");
  expect(await sourceContents(page)).not.toContain("編集画面から消すメモ（架空）");
});

test("note panel: saving works while every AI API request is blocked", async ({ page }) => {
  await seed(page);
  await page.route("**/api/**", async (route) => {
    await route.abort();
  });
  await openApp(page);
  await openNotes(page);
  await page.getByTestId("note-editor").fill("APIなしでも保存できるメモ（架空）");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-save").click();
  await expect(page.getByTestId("note-editor")).toHaveValue("");
  await expect.poll(() => sourceContents(page)).toContain("APIなしでも保存できるメモ（架空）");
});

test("note panel: a second tab saving first is not overwritten; the stale editor can save as a new note", async ({ page, context }) => {
  await seed(page);
  await fakeApi(page);
  await openApp(page);
  await openNotes(page);
  await page.getByTestId("note-editor").fill("共有メモ（架空）");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-save").click();
  await page.getByTestId("note-close").click();
  await openNoteFromHistory(page, "共有メモ"); // first tab keeps the editor open on this version

  const other = await context.newPage();
  await fakeApi(other);
  await openApp(other);
  await openNoteFromHistory(other, "共有メモ");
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
  await page.getByTestId("note-editor").fill("登山の計画を立てた（架空）");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-save").click();
  await expect(page.getByTestId("note-editor")).toHaveValue("");

  await expect.poll(async () => (await noteMemoryState(page)).memories.length).toBe(1);
  const state = await noteMemoryState(page);
  expect(state.memories[0].sourceId).toBe(state.noteId);
  expect(state.memories[0].conversationId).toBeNull();
  expect(state.capturedHash).toMatch(/^sha256:[0-9a-f]{64}$/);
  expect(JSON.parse(state.currentMemoryIds)).toEqual([state.memories[0].id]);
  expect(bodies).toHaveLength(1);
  expect(bodies[0].origin).toBe("note");

  // normal state stays quiet: no failure/retry in the calendar detail
  await page.getByTestId("note-close").click();
  const nav = page.getByRole("navigation", { name: "メインナビゲーション" });
  await nav.getByRole("button", { name: "これまでの記憶を見る" }).click();
  await page.getByTestId("history-note-card").filter({ hasText: "登山の計画" }).first().click();
  await expect(page.getByTestId("history-note-capture-failed")).toHaveCount(0);
  await expect(page.getByTestId("history-note-memorize-switch")).toHaveAttribute("aria-checked", "true");
});

test("note panel: failed capture can be retried manually and then lands", async ({ page }) => {
  await seed(page);
  const apiRequests = await fakeApi(page); // every /api/* fails first
  await openApp(page);
  await openNotes(page);
  await page.getByTestId("note-editor").fill("登山の計画を立てた（架空）");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-save").click();
  await expect.poll(() => apiRequests.filter((u) => u.includes("/api/capture")).length).toBe(1);
  expect((await noteMemoryState(page)).memories).toEqual([]);
  await page.getByTestId("note-close").click();

  // failure + manual retry live in the calendar note detail
  const nav = page.getByRole("navigation", { name: "メインナビゲーション" });
  await nav.getByRole("button", { name: "これまでの記憶を見る" }).click();
  await page.getByTestId("history-note-card").filter({ hasText: "登山の計画" }).first().click();
  await expect(page.getByTestId("history-note-capture-failed")).toContainText("記憶に反映できていません");

  // API recovers; manual retry lands the Memory
  await page.unroute("**/api/**");
  const bodies: any[] = [];
  await fakeCaptureApi(page, bodies);
  await page.getByTestId("history-note-capture-retry").click();
  await expect(page.getByTestId("history-note-capture-failed")).toHaveCount(0);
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
  await page.getByTestId("note-editor").fill("登山の計画を立てた（架空）");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-close").click();
  await expect.poll(() => bodies.length).toBe(1); // Capture is in flight, response held

  // reopen before completion: the panel holds the pre-Capture version of the Source
  await openNoteFromHistory(page, "登山の計画");
  await expect(page.getByTestId("note-editor")).toHaveValue("登山の計画を立てた（架空）");

  gate.release();
  await expect.poll(async () => (await noteMemoryState(page)).memories.length).toBe(1);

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
  await page.getByTestId("note-editor").fill("最初の本文（架空）");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-close").click();
  await expect.poll(() => bodies.length).toBe(1); // Capture of the first body is in flight

  // reopen, edit to a different body, and close again while the first Capture runs
  await openNoteFromHistory(page, "最初の本文");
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

  await openNoteFromHistory(page, "書き換えた本文");
  await expect(page.getByTestId("note-editor")).toHaveValue("書き換えた本文（架空）");
});

/** every text file in the OPFS Vault, concatenated (for old-generation disappearance checks) */
const vaultText = (page: Page) => page.evaluate(async () => {
  const root = await navigator.storage.getDirectory();
  const texts: string[] = [];
  async function walk(dir: any, prefix: string): Promise<void> {
    try {
      for await (const [name, handle] of dir.entries()) {
        if (handle.kind === "directory") await walk(handle, `${prefix}${name}/`);
        else {
          // a file being deleted mid-walk reads as absent; the next poll re-reads
          try { texts.push(`${prefix}${name}\n${await (await handle.getFile()).text()}`); } catch { /* gone */ }
        }
      }
    } catch { /* directory removed mid-walk */ }
  }
  await walk(root, "");
  return texts.join("\n");
});

test("note panel: editing and recapturing physically removes the old generation from the Vault (unit 4-3)", async ({ page }) => {
  await seed(page);
  const bodies: any[] = [];
  await page.route("**/api/**", async (route) => {
    const url = route.request().url();
    if (url.includes("/api/capture")) {
      const body = JSON.parse(route.request().postData() ?? "{}");
      bodies.push(body);
      const isNew = JSON.stringify(body).includes("書き換えた本文");
      await route.fulfill({
        status: 200, contentType: "application/json",
        body: JSON.stringify({ memories: [{ types: ["event"], confidence: 0.9, eventTimeSource: "none", content: isNew ? "新しい内容を書いた" : "古い内容を書いた", summary: isNew ? "新世代の要約" : "旧世代の要約", keywords: ["メモ"], evidenceUserMessageIndexes: [0] }] }),
      });
      return;
    }
    await route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
  });
  await openApp(page);
  await openNotes(page);
  await page.getByTestId("note-editor").fill("最初の本文（架空）");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-save").click();
  await expect.poll(async () => (await noteMemoryState(page)).memories.map((m) => m.summary)).toEqual(["旧世代の要約"]);
  const oldId = (await noteMemoryState(page)).memories[0].id;
  // the first generation reaches the Vault
  await expect.poll(async () => (await vaultText(page)).includes(oldId), { timeout: 30_000 }).toBe(true);

  // edit -> close -> recapture: the new generation lands and the old one is
  // physically removed from the device and the Vault by the cleanup trigger
  await page.getByTestId("note-close").click();
  await openNoteFromHistory(page, "最初の本文");
  await page.getByTestId("note-editor").fill("書き換えた本文（架空）");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-save").click();
  await expect.poll(async () => (await noteMemoryState(page)).memories.map((m) => m.summary), { timeout: 30_000 }).toEqual(["新世代の要約"]);
  await expect.poll(async () => (await vaultText(page)).includes("新しい内容を書いた"), { timeout: 30_000 }).toBe(true);
  await expect.poll(async () => (await vaultText(page)).includes(oldId), { timeout: 30_000 }).toBe(false);
  expect(await vaultText(page)).not.toContain("古い内容を書いた");
  expect(bodies).toHaveLength(2);
});

test("unit 4-5: editing the note while a reply is generating discards the reply, keeps the user turn, and offers retry", async ({ page }) => {
  await seed(page);
  let releaseChat!: () => void;
  const chatGate = new Promise<void>((resolve) => { releaseChat = resolve; });
  const chats: any[] = [];
  await page.route("**/api/**", async (route) => {
    const url = route.request().url();
    if (url.includes("/api/capture")) {
      await route.fulfill({
        status: 200, contentType: "application/json",
        body: JSON.stringify({ memories: [{ types: ["event"], confidence: 0.9, eventTimeSource: "none", content: "登山の計画を立てたと書いた", summary: "登山の計画", keywords: ["登山"], evidenceUserMessageIndexes: [0] }] }),
      });
      return;
    }
    if (url.includes("/api/chat")) {
      chats.push(JSON.parse(route.request().postData() ?? "{}"));
      if (chats.length === 1) await chatGate;
      await route.fulfill({
        status: 200, contentType: "text/plain; charset=utf-8",
        body: chats.length === 1 ? "無効化材料の応答です。" : "再試行の応答です。",
      });
      return;
    }
    await route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
  });
  await openApp(page);
  await openNotes(page);
  await page.getByTestId("note-editor").fill("登山の計画を立てた（架空）");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-save").click();
  await expect.poll(async () => (await noteMemoryState(page)).memories.length).toBe(1);
  await page.getByTestId("note-close").click();
  await expect(page.getByTestId("note-panel")).toHaveCount(0);

  // start a conversation; the reply is held in flight
  await page.getByRole("button", { name: "話す", exact: true }).click();
  await page.locator("footer textarea").fill("登山の話をしよう（架空）");
  await page.locator("footer").getByRole("button", { name: "送る" }).click();
  await expect.poll(() => chats.length).toBe(1);

  // the note is edited (another tab / autosave) while the reply generates:
  // the note-derived Memory becomes suspended before the reply lands
  await page.evaluate(async () => {
    const db: IDBDatabase = await new Promise((res, rej) => { const r = indexedDB.open("tsumugi"); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const all: any[] = await new Promise((res, rej) => { const q = db.transaction("sources", "readonly").objectStore("sources").getAll(); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
    const note = all.find((s) => s.sourceType === "note");
    await new Promise<void>((res, rej) => {
      const tx = db.transaction("sources", "readwrite");
      tx.objectStore("sources").put({ ...note, content: "登山はやめた（架空）", updatedAt: new Date().toISOString() });
      tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error);
    });
    db.close();
  });
  releaseChat();

  // the reply is discarded with a brief notice; the user turn stays; retry is offered
  await expect(page.getByText("応答の材料にしたメモが途中で変わったため、この応答は保存しませんでした。")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText("登山の話をしよう（架空）")).toBeVisible();
  await expect(page.getByText("無効化材料の応答です。")).toHaveCount(0);
  const retry = page.getByRole("button", { name: "もう一度試す" });
  await expect(retry).toBeVisible();
  const turnsAfterDiscard = await page.evaluate(async () => {
    const db: IDBDatabase = await new Promise((res, rej) => { const r = indexedDB.open("tsumugi"); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const all: any[] = await new Promise((res, rej) => { const q = db.transaction("conversations", "readonly").objectStore("conversations").getAll(); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
    db.close();
    return all.flatMap((c) => c.turns.map((t: any) => `${t.role}:${t.content}`));
  });
  expect(turnsAfterDiscard).toContain("user:登山の話をしよう（架空）");
  expect(turnsAfterDiscard.join("\n")).not.toContain("無効化材料の応答です。");

  // retrying (manual, once) generates from current material and lands normally
  await retry.click();
  await expect(page.getByText("再試行の応答です。")).toBeVisible({ timeout: 30_000 });
  expect(chats).toHaveLength(2);
});

test("unit 5: notes appear in the calendar/history for their day, open to the full body, edit via NotePanel, and deleted notes disappear", async ({ page }) => {
  await seed(page);
  await fakeApi(page);
  await openApp(page);

  // two notes on the same day stay independent records
  await openNotes(page);
  await page.getByTestId("note-editor").fill("朝のメモ（架空）\n一行目だけでは分からない続きの本文");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-save").click();
  await expect(page.getByTestId("note-editor")).toHaveValue("");
  await page.getByTestId("note-editor").fill("夜のメモ（架空）");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-close").click();
  await expect(page.getByTestId("note-panel")).toHaveCount(0);

  // calendar/history (today is selected by default) shows both notes as 書き留める cards
  const nav = page.getByRole("navigation", { name: "メインナビゲーション" });
  await nav.getByRole("button", { name: "これまでの記憶を見る" }).click();
  await expect(page.getByText("これまでの記憶", { exact: true })).toBeVisible();
  const cards = page.getByTestId("history-note-card");
  await expect(cards).toHaveCount(2);
  await expect(cards.first()).toContainText("書き留める");
  await expect(cards.first()).toContainText("朝のメモ（架空）");

  // opening a card shows the saved body in full (the excerpt is display-only)
  await cards.first().click();
  const detail = page.getByTestId("history-note-detail");
  await expect(detail).toContainText("一行目だけでは分からない続きの本文");

  // 編集する leads into the existing NotePanel editor for that note
  await page.getByTestId("history-note-edit").click();
  await expect(page.getByTestId("note-panel")).toBeVisible();
  await expect(page.getByTestId("note-editor")).toHaveValue("朝のメモ（架空）\n一行目だけでは分からない続きの本文");
  await page.getByTestId("note-close").click();
  await expect(page.getByTestId("note-panel")).toHaveCount(0);

  // delete the other note from the calendar detail; its marker must not appear in history
  // (closing the editor returns to the history detail, so step back to the list)
  await page.getByTestId("panel-close").first().click();
  await page.getByTestId("history-note-card").filter({ hasText: "夜のメモ" }).first().click();
  await page.getByTestId("history-note-delete").click();
  await confirmNoteDelete(page);
  await expect(page.getByTestId("note-delete-dialog")).toContainText("削除しました");
  await page.getByTestId("note-delete-close").click();
  await expect(page.getByTestId("history-note-card")).toHaveCount(1);
  await expect(page.getByTestId("history-note-card").first()).toContainText("朝のメモ（架空）");
  await expect(page.getByText("夜のメモ（架空）")).toHaveCount(0);
  await expect(page.getByText("削除済み", { exact: true })).toHaveCount(0);
});

test("note panel: 記憶する off skips capture; toggling off suspends and cleans derived Memories; back on recaptures", async ({ page }) => {
  await seed(page);
  const bodies: any[] = [];
  await fakeCaptureApi(page, bodies);
  await openApp(page);
  await openNotes(page);

  // off before writing: saved, but never sent to the AI
  await page.getByTestId("note-memorize-switch").click();
  await expect(page.getByTestId("note-memorize-switch")).toHaveAttribute("aria-checked", "false");
  await page.getByTestId("note-editor").fill("記憶しないメモ（架空）");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-save").click();
  await page.waitForTimeout(800);
  expect(bodies).toHaveLength(0);
  expect((await noteMemoryState(page)).memories).toEqual([]);
  // the switch resets to on for the next blank note
  await expect(page.getByTestId("note-memorize-switch")).toHaveAttribute("aria-checked", "true");

  // a memorized note, then toggled off from the calendar detail
  await page.getByTestId("note-editor").fill("登山の計画を立てた（架空）");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-save").click();
  await expect.poll(async () => (await noteMemoryState(page)).memories.length).toBe(1);
  const derivedId = (await noteMemoryState(page)).memories[0].id;
  await page.getByTestId("note-close").click();
  const nav = page.getByRole("navigation", { name: "メインナビゲーション" });
  await nav.getByRole("button", { name: "これまでの記憶を見る" }).click();
  await page.getByTestId("history-note-card").filter({ hasText: "登山の計画" }).first().click();
  await expect(page.getByTestId("history-note-memorize-switch")).toHaveAttribute("aria-checked", "true");
  await page.getByTestId("history-note-memorize-switch").click();
  await expect(page.getByTestId("history-note-memorize-switch")).toHaveAttribute("aria-checked", "false");
  // derived Memory is suspended immediately and physically cleaned in the background
  await expect.poll(async () => (await noteMemoryState(page)).memories.length, { timeout: 60_000 }).toBe(0);
  expect(JSON.parse((await noteMemoryState(page)).currentMemoryIds ?? "[]")).toEqual([]);

  // back on: Memory formation runs at that moment, with a new generation
  const bodiesBefore = bodies.length;
  await page.getByTestId("history-note-memorize-switch").click();
  await expect(page.getByTestId("history-note-memorize-switch")).toHaveAttribute("aria-checked", "true");
  await expect.poll(async () => (await noteMemoryState(page)).memories.length, { timeout: 30_000 }).toBe(1);
  expect((await noteMemoryState(page)).memories[0].id).not.toBe(derivedId);
  expect(bodies.length).toBeGreaterThan(bodiesBefore);
});

test("history search: keyword and kind chips find notes and conversations across days", async ({ page }) => {
  await seed(page);
  await fakeApi(page);
  await openApp(page);
  await openNotes(page);
  await page.getByTestId("note-editor").fill("青岳の味噌汁メモ（架空）");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-close").click();

  const nav = page.getByRole("navigation", { name: "メインナビゲーション" });
  await nav.getByRole("button", { name: "これまでの記憶を見る" }).click();
  await expect(page.getByText("これまでの記憶", { exact: true })).toBeVisible();

  // keyword hits the note body
  await page.getByTestId("history-search-input").fill("味噌汁");
  const results = page.getByTestId("history-search-result");
  await expect(results).toHaveCount(1);
  await expect(results.first()).toContainText("書き留める");
  await expect(results.first()).toContainText("青岳の味噌汁メモ");

  // kind chip narrows it out / back in
  await page.getByTestId("history-search-kind-conversation").click();
  await expect(results).toHaveCount(0);
  await page.getByTestId("history-search-kind-conversation").click();
  await expect(results).toHaveCount(1);

  // seeded conversation (yesterday) is found by keyword across days
  await page.getByTestId("history-search-input").fill("昨日の散歩");
  await expect(results).toHaveCount(1);
  await expect(results.first()).toContainText("日記");

  // opening a note result goes to its detail
  await page.getByTestId("history-search-input").fill("味噌汁");
  await expect(results).toHaveCount(1);
  await results.first().click();
  await expect(page.getByTestId("history-note-detail")).toContainText("青岳の味噌汁メモ（架空）");
});

test("history search: focusing the search input collapses the calendar so results stay visible above the keyboard", async ({ page }) => {
  await seed(page);
  await fakeApi(page);
  await openApp(page);
  await openNotes(page);
  await page.getByTestId("note-editor").fill("青岳の味噌汁メモ（架空）");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-close").click();

  const nav = page.getByRole("navigation", { name: "メインナビゲーション" });
  await nav.getByRole("button", { name: "これまでの記憶を見る" }).click();
  await expect(page.getByText("これまでの記憶", { exact: true })).toBeVisible();
  await expect(page.getByTestId("history-calendar")).toBeVisible();

  // focusing the search input collapses the calendar and lifts the search bar
  const input = page.getByTestId("history-search-input");
  const calendarBox = await page.getByTestId("history-calendar").boundingBox();
  await input.click();
  await expect(page.getByTestId("history-calendar")).toHaveCount(0);
  const inputBox = await input.boundingBox();
  expect(inputBox).not.toBeNull();
  expect(calendarBox).not.toBeNull();
  expect(inputBox!.y).toBeLessThan(calendarBox!.y + calendarBox!.height);

  // results are visible while searching, and stay expanded after blur
  await input.fill("味噌汁");
  await expect(page.getByTestId("history-search-result")).toHaveCount(1);
  await expect(page.getByTestId("history-search-result").first()).toBeVisible();
  await page.getByText("これまでの記憶", { exact: true }).click();
  await expect(page.getByTestId("history-calendar")).toHaveCount(0);
  await expect(page.getByTestId("history-search-result").first()).toBeVisible();

  // the unified home / back navigation stays reachable, and × steps back
  // out of search mode: keyword cleared, calendar returns, panel stays open
  await expect(page.getByTestId("panel-home")).toBeVisible();
  await page.getByTestId("panel-close").click();
  await expect(page.getByTestId("history-calendar")).toBeVisible();
  await expect(input).toHaveValue("");

  // an internal tap that does not transfer focus (Safari) keeps search mode;
  // a real external blur with an empty keyword restores the calendar
  await input.click();
  await expect(page.getByTestId("history-calendar")).toHaveCount(0);
  await page.getByText("これまでの記憶", { exact: true }).click();
  await expect(page.getByTestId("history-calendar")).toHaveCount(0);
  await input.click();
  await page.waitForTimeout(600);
  await input.evaluate((element) => (element as HTMLElement).blur());
  await expect(page.getByTestId("history-calendar")).toBeVisible();
});

test("history: returning from a detail restores the list scroll position (day list, search, and note edit overlay)", async ({ page }) => {
  await seed(page);
  await fakeApi(page);
  // 24 notes today, directly in IndexedDB, so both lists scroll
  await page.evaluate(async () => {
    const db: IDBDatabase = await new Promise((res, rej) => { const r = indexedDB.open("tsumugi"); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const tx = db.transaction("sources", "readwrite");
    const store = tx.objectStore("sources");
    for (let i = 1; i <= 24; i++) {
      const at = new Date(Date.now() - (24 - i) * 1000).toISOString();
      store.put({
        id: `scroll-note-${String(i).padStart(2, "0")}`,
        sourceType: "note",
        title: `スクロール復元メモ${i}（架空）`,
        content: `スクロール復元メモ${i}（架空）\n本文${i}`,
        sourceDetail: { format: "note/1" },
        createdAt: at,
        updatedAt: at,
      });
    }
    await new Promise<void>((res, rej) => { tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); });
    db.close();
  });
  await openApp(page);
  const nav = page.getByRole("navigation", { name: "メインナビゲーション" });
  await nav.getByRole("button", { name: "これまでの記憶を見る" }).click();
  await expect(page.getByText("これまでの記憶", { exact: true })).toBeVisible();
  const cards = page.getByTestId("history-note-card");
  await expect(cards).toHaveCount(24);

  // day list: scroll down, open a lower card, × returns to the same place
  const dayScroll = page.getByTestId("history-day-scroll");
  await dayScroll.evaluate((element) => { element.scrollTop = element.scrollHeight; });
  const dayTarget = cards.filter({ hasText: "スクロール復元メモ22" }).first();
  const dayBoxBefore = await dayTarget.boundingBox();
  const dayScrollBefore = await dayScroll.evaluate((element) => element.scrollTop);
  expect(dayScrollBefore).toBeGreaterThan(0);
  await dayTarget.click();
  await expect(page.getByTestId("history-note-detail")).toContainText("スクロール復元メモ22");
  await page.getByTestId("panel-close").first().click();
  await expect(cards).toHaveCount(24);
  await expect.poll(() => dayScroll.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  const dayBoxAfter = await dayTarget.boundingBox();
  expect(Math.abs(dayBoxAfter!.y - dayBoxBefore!.y)).toBeLessThan(6);
  await expect(cards.filter({ hasText: "スクロール復元メモ23" }).first()).toBeVisible();

  // search results: same restoration, calendar stays collapsed
  await page.getByTestId("history-search-input").fill("スクロール復元メモ");
  const results = page.getByTestId("history-search-result");
  await expect(results).toHaveCount(24);
  await expect(page.getByTestId("history-calendar")).toHaveCount(0);
  const searchScroll = page.getByTestId("history-search-results");
  await searchScroll.evaluate((element) => { element.scrollTop = element.scrollHeight; });
  const searchTarget = results.filter({ hasText: "スクロール復元メモ3" }).first();
  const searchBoxBefore = await searchTarget.boundingBox();
  await searchTarget.click();
  await expect(page.getByTestId("history-note-detail")).toContainText("スクロール復元メモ3");
  await page.getByTestId("panel-close").first().click();
  await expect(results).toHaveCount(24);
  await expect(page.getByTestId("history-calendar")).toHaveCount(0);
  await expect.poll(() => searchScroll.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  const searchBoxAfter = await searchTarget.boundingBox();
  expect(Math.abs(searchBoxAfter!.y - searchBoxBefore!.y)).toBeLessThan(6);

  // editing from the detail overlays the editor; closing returns to the
  // same detail (with the edit), and × returns to the same search position
  await searchTarget.click();
  await expect(page.getByTestId("history-note-detail")).toContainText("スクロール復元メモ3");
  await page.getByTestId("history-note-edit").click();
  await expect(page.getByTestId("note-panel")).toBeVisible();
  // long enough that the detail itself overflows and can scroll
  await page.getByTestId("note-editor").fill(
    "スクロール復元メモ3（架空）\n編集後の本文\n" + "長い本文の行（架空）\n".repeat(80)
  );
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-close").click();
  await expect(page.getByTestId("note-panel")).toHaveCount(0);
  await expect(page.getByTestId("history-note-detail")).toContainText("編集後の本文");
  await page.getByTestId("panel-close").first().click();
  await expect(results).toHaveCount(24);
  await expect.poll(() => searchScroll.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  const searchBoxFinal = await searchTarget.boundingBox();
  expect(Math.abs(searchBoxFinal!.y - searchBoxBefore!.y)).toBeLessThan(6);

  // updating the same detail (記憶する toggle) must not jump back to the top
  // (PR #146 Codex P2)
  await searchTarget.click();
  await expect(page.getByTestId("history-note-detail")).toContainText("編集後の本文");
  await dayScroll.evaluate((element) => { element.scrollTop = 120; });
  expect(await dayScroll.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await page.getByTestId("history-note-memorize-switch").click();
  await expect(page.getByTestId("history-note-memorize-switch")).toHaveAttribute("aria-checked", "false");
  await page.waitForTimeout(300);
  expect(await dayScroll.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);

  // deleting a note opened from a scrolled list returns to the top, because
  // the item is gone (PR #146 Codex P2)
  await page.getByTestId("history-note-delete").click();
  const dialog = page.getByTestId("note-delete-dialog");
  await expect(dialog).toBeVisible();
  await confirmNoteDelete(page);
  await expect(dialog).toContainText("削除しました");
  await page.getByTestId("note-delete-close").click();
  await expect(results).toHaveCount(23);
  await expect.poll(() => searchScroll.evaluate((element) => element.scrollTop)).toBe(0);
});

test("note panel: toggling 記憶する off during the first autosave persists to the Source (PR #128 P2)", async ({ page }) => {
  await seed(page);
  const bodies: any[] = [];
  await fakeCaptureApi(page, bodies);
  await openApp(page);
  await openNotes(page);

  // hold the vault-world exclusive lock so the first autosave (which builds the
  // Source with 記憶する on) stays in flight while the switch is toggled off
  await page.evaluate(() => {
    (window as any).__holdRelease = null;
    (window as any).__holdAcquired = false;
    void navigator.locks.request("tsumugi-vault-world", { mode: "exclusive" }, () => new Promise<void>((resolve) => {
      (window as any).__holdAcquired = true;
      (window as any).__holdRelease = resolve;
    }));
  });
  await expect.poll(() => page.evaluate(() => (window as any).__holdAcquired === true)).toBe(true);

  await page.getByTestId("note-editor").fill("初回保存中に切るメモ（架空）");
  // wait past the 800ms autosave debounce so the first save has started and
  // built the Source (with 記憶する on), then confirm it is waiting on the lock
  await page.waitForTimeout(1_600);
  await expect.poll(() => page.evaluate(async () => {
    const state = await navigator.locks.query();
    return (state.pending ?? []).some((l) => l.name === "tsumugi-vault-world" && l.mode === "shared");
  })).toBe(true);

  await page.getByTestId("note-memorize-switch").click();
  await expect(page.getByTestId("note-memorize-switch")).toHaveAttribute("aria-checked", "false");

  await page.evaluate(() => (window as any).__holdRelease());
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");

  // the displayed off state must be what was persisted, not just the screen state
  const memorizeFlag = await page.evaluate(async () => {
    const db: IDBDatabase = await new Promise((res, rej) => { const r = indexedDB.open("tsumugi"); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const all: any[] = await new Promise((res, rej) => { const q = db.transaction("sources", "readonly").objectStore("sources").getAll(); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
    db.close();
    return all.find((s) => s.content?.includes("初回保存中に切るメモ"))?.sourceDetail?.memorize ?? null;
  });
  expect(memorizeFlag).toBe("0");

  // closing with the same body must not send it to the AI, and reopening stays off
  await page.getByTestId("note-close").click();
  await expect(page.getByTestId("note-panel")).toHaveCount(0);
  await page.waitForTimeout(800);
  expect(bodies).toHaveLength(0);
  const nav = page.getByRole("navigation", { name: "メインナビゲーション" });
  await nav.getByRole("button", { name: "これまでの記憶を見る" }).click();
  await page.getByTestId("history-note-card").filter({ hasText: "初回保存中に切るメモ" }).first().click();
  await expect(page.getByTestId("history-note-memorize-switch")).toHaveAttribute("aria-checked", "false");
});

test("note panel: rapid on->off->on keeps only the new generation; off note stays user-searchable", async ({ page }) => {
  await seed(page);
  const bodies: any[] = [];
  await fakeCaptureApi(page, bodies);
  await openApp(page);
  await openNotes(page);
  await page.getByTestId("note-editor").fill("高速切替のメモ（架空）");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-save").click();
  await expect.poll(async () => (await noteMemoryState(page)).memories.length).toBe(1);
  const oldId = (await noteMemoryState(page)).memories[0].id;
  await page.getByTestId("note-close").click();

  const nav = page.getByRole("navigation", { name: "メインナビゲーション" });
  await nav.getByRole("button", { name: "これまでの記憶を見る" }).click();
  await page.getByTestId("history-note-card").filter({ hasText: "高速切替" }).first().click();
  // off and immediately back on, without waiting for physical cleanup
  await page.getByTestId("history-note-memorize-switch").click();
  await expect(page.getByTestId("history-note-memorize-switch")).toHaveAttribute("aria-checked", "false");
  // while off, the owner can still find the note by search
  await page.getByTestId("panel-close").click(); // × goes one step back: detail -> list
  await page.getByTestId("history-search-input").fill("高速切替");
  await expect(page.getByTestId("history-search-result")).toHaveCount(1);
  await page.getByTestId("history-search-input").fill("");
  await page.getByTestId("history-note-card").filter({ hasText: "高速切替" }).first().click();
  await page.getByTestId("history-note-memorize-switch").click();
  await expect(page.getByTestId("history-note-memorize-switch")).toHaveAttribute("aria-checked", "true");
  // exactly one current Memory, and it is not the old generation
  await expect.poll(async () => {
    const s = await noteMemoryState(page);
    return JSON.parse(s.currentMemoryIds ?? "[]").length;
  }, { timeout: 30_000 }).toBe(1);
  const state = await noteMemoryState(page);
  expect(JSON.parse(state.currentMemoryIds ?? "[]")).not.toContain(oldId);
  await expect.poll(async () => (await noteMemoryState(page)).memories.length, { timeout: 60_000 }).toBe(1);
  expect((await noteMemoryState(page)).memories[0].id).not.toBe(oldId);
});

test("note panel: input stays disabled until the edit target finishes loading (PR #128 P2)", async ({ page }) => {
  await seed(page);
  await fakeApi(page);
  await openApp(page);

  await openNotes(page);
  await page.getByTestId("note-editor").fill("読み込み待ちのメモ（架空）");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-close").click();
  await expect(page.getByTestId("note-panel")).toHaveCount(0);

  const nav = page.getByRole("navigation", { name: "メインナビゲーション" });
  await nav.getByRole("button", { name: "これまでの記憶を見る" }).click();
  await page.getByTestId("history-note-card").filter({ hasText: "読み込み待ちのメモ" }).first().click();
  await expect(page.getByTestId("history-note-detail")).toBeVisible();

  // hold a readwrite transaction on the sources store so the editor's initial
  // IndexedDB read (getAllSources) cannot complete until released
  await page.evaluate(() => {
    (window as any).__holdSourcesRelease = false;
    (window as any).__holdSourcesAcquired = false;
    const open = indexedDB.open("tsumugi");
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("sources", "readwrite");
      const store = tx.objectStore("sources");
      const keepAlive = () => {
        const req = store.get("__hold__");
        req.onsuccess = () => {
          (window as any).__holdSourcesAcquired = true;
          if (!(window as any).__holdSourcesRelease) keepAlive();
          else db.close();
        };
      };
      keepAlive();
    };
  });
  await expect.poll(() => page.evaluate(() => (window as any).__holdSourcesAcquired === true)).toBe(true);

  await page.getByTestId("history-note-edit").click();
  await expect(page.getByTestId("note-panel")).toBeVisible();
  const editor = page.getByTestId("note-editor");
  // while loading, the empty textarea must not accept input that the loaded
  // body would then overwrite; save and the memorize switch wait too
  await expect(editor).toBeDisabled();
  await expect(page.getByTestId("note-save")).toBeDisabled();
  await expect(page.getByTestId("note-memorize-switch")).toBeDisabled();
  await editor.click({ force: true });
  await page.keyboard.type("先に入力した分");
  await expect(editor).toHaveValue("");

  await page.evaluate(() => { (window as any).__holdSourcesRelease = true; });
  await expect(editor).toBeEnabled();
  await expect(editor).toHaveValue("読み込み待ちのメモ（架空）");

  // input after loading is kept and autosaved
  await editor.fill("読み込み待ちのメモ（架空）\n読み込み後に追記");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-close").click();
  await expect(page.getByTestId("note-panel")).toHaveCount(0);
  expect(await sourceContents(page)).toContain("読み込み待ちのメモ（架空）\n読み込み後に追記");
});

test("note capture failure finishing while history is open shows failure + retry without reopening (PR #128 Codex P2)", async ({ page }) => {
  await seed(page);
  // hold /api/capture until released, then fail it; every other /api/* fails at once
  let releaseCapture!: () => void;
  const captureGate = new Promise<void>((resolve) => { releaseCapture = resolve; });
  let captureRequested = false;
  await page.route("**/api/**", async (route) => {
    if (route.request().url().includes("/api/capture")) {
      captureRequested = true;
      await captureGate;
    }
    await route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
  });
  await openApp(page);
  await page.waitForTimeout(500);

  await openNotes(page);
  const editor = page.getByTestId("note-editor");
  await editor.fill("反映待ちのメモ（架空）");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-save").click();
  await expect(editor).toHaveValue("");
  await expect.poll(() => captureRequested).toBe(true);
  await page.getByTestId("note-close").click();
  await expect(page.getByTestId("note-panel")).toHaveCount(0);

  // open history and the note detail while Capture is still in flight
  const nav = page.getByRole("navigation", { name: "メインナビゲーション" });
  await nav.getByRole("button", { name: "これまでの記憶を見る" }).click();
  await expect(page.getByText("これまでの記憶", { exact: true })).toBeVisible();
  await page.getByTestId("history-note-card").filter({ hasText: "反映待ちのメモ" }).first().click();
  await expect(page.getByTestId("history-note-detail")).toBeVisible();
  await expect(page.getByTestId("history-note-capture-failed")).toHaveCount(0);

  // Capture now fails: the open detail must show failure + retry on its own,
  // without reopening history or reselecting the day
  releaseCapture();
  await expect(page.getByTestId("history-note-capture-failed")).toContainText("記憶に反映できていません");
  await expect(page.getByTestId("history-note-capture-retry")).toBeVisible();
});

test("note panel: toggling 記憶する after another tab edited the note does not overwrite that edit on close (PR #128 Codex P1)", async ({ page }) => {
  await seed(page);
  await fakeApi(page);
  await openApp(page);
  await page.waitForTimeout(500);

  await openNotes(page);
  const editor = page.getByTestId("note-editor");
  await editor.fill("競合メモ（架空）\n最初の本文");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-save").click();
  await expect(editor).toHaveValue("");
  await page.getByTestId("note-close").click();
  await expect(page.getByTestId("note-panel")).toHaveCount(0);

  // reopen in the editor, then another tab saves a newer body underneath
  await openNoteFromHistory(page, "競合メモ");
  await expect(editor).toHaveValue("競合メモ（架空）\n最初の本文");
  await page.evaluate(async () => {
    const db: IDBDatabase = await new Promise((res, rej) => { const r = indexedDB.open("tsumugi"); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    await new Promise<void>((res, rej) => {
      const tx = db.transaction("sources", "readwrite");
      const store = tx.objectStore("sources");
      const get = store.getAll();
      get.onsuccess = () => {
        const note = get.result.find((s: any) => s.content?.includes("競合メモ"));
        note.content = "競合メモ（架空）\n別タブで書き換えた本文";
        note.updatedAt = new Date(Date.now() + 60_000).toISOString();
        store.put(note);
      };
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    });
    db.close();
  });

  // toggling 記憶する must not adopt the other tab's version as this screen's
  // save baseline while the editor still shows the old body
  await page.getByTestId("note-memorize-switch").click();
  await expect(page.getByTestId("note-save-status")).toHaveText("保存できていません");
  await expect(editor).toHaveValue("競合メモ（架空）\n最初の本文");

  await page.getByTestId("note-close").click();
  await expect(page.getByTestId("note-panel")).toHaveCount(0);
  const contents = await sourceContents(page);
  expect(contents).toContain("競合メモ（架空）\n別タブで書き換えた本文");
  expect(contents).not.toContain("競合メモ（架空）\n最初の本文");
});

test("note panel: saving a conflicted note as a new note still captures it on close (PR #128 Codex P2)", async ({ page }) => {
  await seed(page);
  const captureBodies: any[] = [];
  await fakeCaptureApi(page, captureBodies);
  await openApp(page);
  await page.waitForTimeout(500);

  await openNotes(page);
  const editor = page.getByTestId("note-editor");
  await editor.fill("競合保存メモ（架空）\n最初の本文");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-save").click();
  await expect(editor).toHaveValue("");
  await expect.poll(() => captureBodies.length).toBe(1); // captured once on 保存
  await page.getByTestId("note-close").click();
  await expect(page.getByTestId("note-panel")).toHaveCount(0);

  // reopen without editing, then another tab saves a newer body underneath
  await openNoteFromHistory(page, "競合保存メモ");
  await expect(editor).toHaveValue("競合保存メモ（架空）\n最初の本文");
  await page.evaluate(async () => {
    const db: IDBDatabase = await new Promise((res, rej) => { const r = indexedDB.open("tsumugi"); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    await new Promise<void>((res, rej) => {
      const tx = db.transaction("sources", "readwrite");
      const store = tx.objectStore("sources");
      const get = store.getAll();
      get.onsuccess = () => {
        const note = get.result.find((s: any) => s.content?.includes("競合保存メモ"));
        note.content = "競合保存メモ（架空）\n別タブで書き換えた本文";
        note.updatedAt = new Date(Date.now() + 60_000).toISOString();
        store.put(note);
      };
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    });
    db.close();
  });

  // toggling 記憶する conflicts without changing the displayed body
  await page.getByTestId("note-memorize-switch").click();
  await expect(page.getByTestId("note-save-status")).toHaveText("保存できていません");
  await expect(editor).toHaveValue("競合保存メモ（架空）\n最初の本文");

  // saving as a new note: the body equals the opened baseline, but it is a
  // brand-new note, so closing must capture it (記憶する is still on)
  await page.getByTestId("note-save-as-new").click();
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-close").click();
  await expect(page.getByTestId("note-panel")).toHaveCount(0);
  await expect.poll(() => captureBodies.length).toBe(2);
  const contents = await sourceContents(page);
  expect(contents).toContain("競合保存メモ（架空）\n別タブで書き換えた本文");
  expect(contents).toContain("競合保存メモ（架空）\n最初の本文");
});
