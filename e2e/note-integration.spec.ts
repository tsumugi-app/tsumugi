/* eslint-disable @typescript-eslint/no-explicit-any */
// 入り口再編 単位2〜5 統合検証: 単位ごとの検証では未確認だった一連シナリオを実UI・実ペイロードで確認する。
//   A. ゴールデンパス: メモ作成→Capture→会話ペイロードに由来Memory→カレンダー/履歴→編集→再Capture→
//      新世代のみ会話へ→記録日不変（同日のseed会話との混在表示を含む）
//   B. 由来Memoryありの削除: 件数表示（数値）→IDB/Vault全ファイルから本文・由来Memory消失＋マーカー残存→
//      会話に出ない→一覧/カレンダー/履歴に出ない→reload後も復活しない。空化経由でも件数表示
//   C. 復元: Vault投影後にIDBの記録を消去→詳細な管理の復元走査でメモ復活（Capture API不使用）→
//      会話ペイロードに含まれる→削除済みメモは現れない
//   D. 伝播: 他端末削除マーカーへの差し替え→同期済みは自動適用で消える／未同期編集ありは警告＋
//      利用停止→設定の競合画面で3選択肢（今は決めない／別メモ保存／削除受入）まで完結する
// 架空データのみ。AI APIはモックし、/api/chat の送信本文をそのままassertする。
import { test, expect, type Page } from "@playwright/test";
import path from "node:path";

const BASE = "http://localhost:3100";
const bundle = path.join(__dirname, ".build/harness.js");
const KEYWORD = "青岳"; // 検索キーワード（要約文字列そのものは発言に含めない）

/** a real OPFS Vault (same seed shape as note-panel.spec.ts) so the app starts connected */
async function seed(page: Page, todayConversation = false) {
  await page.goto(`${BASE}/data`);
  await page.addScriptTag({ path: bundle });
  await page.evaluate(async (today) => {
    const { dbm, bootstrap } = (window as any).D; const root = await navigator.storage.getDirectory();
    const T = new Date(Date.now() - (today ? 5 * 60_000 : 86_400_000)).toISOString();
    const meta = { id: "meta-note-conv", source: "ai-capture", sourceType: "chat", schemaVersion: "0.1", createdAt: T, updatedAt: T };
    await dbm.saveVaultHandle(root); await dbm.markVaultEpochCommitted(0); await dbm.markVaultWorldJournalMigrated();
    await dbm.putConversationWithOutbox({ id: "note-conv-0001", persona: "companion", status: "captured", startedAt: T, endedAt: T, createdAt: T, updatedAt: T, turns: [{ role: "user", content: today ? "同日の種会話（架空）" : "昨日の散歩の話（架空）", timestamp: T }, { role: "ai", content: "そうでしたか。", timestamp: T }], memoryObjectIds: [], metadata: meta });
    await bootstrap.runSaveFoundationBootstrap({ root });
  }, todayConversation);
}

interface CaptureRule { match: string; summaries: string[] }
interface FakeAi { captureBodies: any[]; chatBodies: any[] }

/** fictional AI: /api/capture returns Memories by body-marker rule; /api/chat records the payload and replies */
async function fakeAi(page: Page, rules: CaptureRule[]): Promise<FakeAi> {
  const ai: FakeAi = { captureBodies: [], chatBodies: [] };
  await page.route("**/api/**", async (route) => {
    const url = route.request().url();
    if (url.includes("/api/capture")) {
      const body = JSON.parse(route.request().postData() ?? "{}");
      ai.captureBodies.push(body);
      const text = JSON.stringify(body);
      const rule = rules.find((r) => text.includes(r.match));
      const memories = (rule?.summaries ?? []).map((summary) => ({
        types: ["event"], confidence: 0.9, eventTimeSource: "none",
        content: `${summary}の内容（架空）`, summary, keywords: [KEYWORD], evidenceUserMessageIndexes: [0],
      }));
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ memories }) });
      return;
    }
    if (url.includes("/api/chat")) {
      ai.chatBodies.push(JSON.parse(route.request().postData() ?? "{}"));
      await route.fulfill({ status: 200, contentType: "text/plain; charset=utf-8", body: `応答${ai.chatBodies.length}です（架空）。` });
      return;
    }
    await route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
  });
  return ai;
}

async function openApp(page: Page) {
  await page.goto(BASE);
  await page.getByRole("button", { name: "tsumugiを開く" }).click({ timeout: 60_000 });
  await expect(page.getByText("今日は、どうする？")).toBeVisible({ timeout: 60_000 });
}

async function openNotes(page: Page) {
  await page.getByRole("button", { name: "書き留める", exact: true }).click();
  await expect(page.getByTestId("note-panel")).toBeVisible();
  await expect(page.getByTestId("note-editor")).toBeVisible();
}

async function openHistory(page: Page) {
  await page.getByRole("navigation", { name: "メインナビゲーション" }).getByRole("button", { name: "これまでの記憶を見る" }).click();
  await expect(page.getByText("これまでの記憶", { exact: true })).toBeVisible({ timeout: 30_000 });
}

async function closeHistory(page: Page) {
  // × goes one step back (detail -> list -> closed), so click until the panel is gone
  for (let i = 0; i < 3; i++) {
    if ((await page.getByText("これまでの記憶", { exact: true }).count()) === 0) break;
    await page.getByTestId("panel-close").first().click();
    await page.waitForTimeout(200);
  }
  await expect(page.getByText("これまでの記憶", { exact: true })).toHaveCount(0);
}

/** confirm deletion, ticking the "other editors stopped" checkbox when the dialog shows it */
async function confirmNoteDelete(page: Page) {
  // the dialog first scans the Vault (確認しています…); under parallel
  // load that exceeds the default 5s expect timeout
  await expect(page.getByTestId("note-delete-confirm")).toBeVisible({ timeout: 60_000 });
  const checkbox = page.getByTestId("note-delete-dialog").locator('input[type="checkbox"]');
  if (await checkbox.count()) await checkbox.check();
  await page.getByTestId("note-delete-confirm").click();
  // A background save landing between the review and the execution makes
  // the delete stop as incomplete (by design); follow the person's
  // 削除を続ける exit, which re-reviews, until it completes.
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

/** IndexedDB record state: sources / memories / sync ledger / settings (stringified) */
const idbState = (page: Page) => page.evaluate(async () => {
  const db: IDBDatabase = await new Promise((res, rej) => { const r = indexedDB.open("tsumugi"); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const read = (store: string): Promise<any[]> => new Promise((res, rej) => { const q = db.transaction(store, "readonly").objectStore(store).getAll(); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
  const readKeys = (store: string): Promise<any[]> => new Promise((res, rej) => { const q = db.transaction(store, "readonly").objectStore(store).getAllKeys(); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
  const [sources, memories, syncKeys, syncValues, settingKeys, settingValues] = [
    await read("sources"), await read("memoryObjects"),
    await readKeys("vaultSyncState"), await read("vaultSyncState"),
    await readKeys("settings"), await read("settings"),
  ];
  db.close();
  const sync: Record<string, string> = {};
  syncKeys.forEach((k, i) => { sync[String(k)] = String(syncValues[i]); });
  const settings: Record<string, string> = {};
  settingKeys.forEach((k, i) => { try { settings[String(k)] = JSON.stringify(settingValues[i]) ?? ""; } catch { settings[String(k)] = ""; } });
  return {
    notes: sources.filter((s) => s.sourceType === "note").map((s) => ({
      id: s.id as string, title: s.title as string, content: s.content as string,
      createdAt: s.createdAt as string, updatedAt: s.updatedAt as string,
      deletedAt: (s.sourceDetail?.deletedAt ?? null) as string | null,
    })),
    memories: memories.map((m) => ({ id: m.id as string, sourceId: (m.sourceId ?? m.metadata?.sourceId ?? null) as string | null, summary: m.summary as string })),
    sync, settings,
  };
});

/** every file in the OPFS Vault as path -> text */
const vaultFiles = (page: Page): Promise<Record<string, string>> => page.evaluate(async () => {
  const root = await navigator.storage.getDirectory();
  const out: Record<string, string> = {};
  async function walk(dir: any, prefix: string): Promise<void> {
    try {
      for await (const [name, handle] of dir.entries()) {
        if (handle.kind === "directory") await walk(handle, `${prefix}${name}/`);
        else {
          // a file being deleted mid-walk reads as absent; the next poll re-reads
          try { out[`${prefix}${name}`] = await (await handle.getFile()).text(); } catch { /* gone */ }
        }
      }
    } catch { /* directory removed mid-walk */ }
  }
  await walk(root, "");
  return out;
});
const vaultText = async (page: Page) => Object.entries(await vaultFiles(page)).map(([p, t]) => `${p}\n${t}`).join("\n");

/** create a note from the home entry, 保存 (Capture), and wait for the derived Memory; leaves the blank editor open */
async function createCapturedNote(page: Page, body: string, summary: string): Promise<string> {
  await openNotes(page);
  await page.getByTestId("note-editor").fill(body);
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-save").click();
  await expect(page.getByTestId("note-editor")).toHaveValue("");
  await expect.poll(async () => (await idbState(page)).memories.map((m) => m.summary), { timeout: 30_000 }).toContain(summary);
  const note = (await idbState(page)).notes.find((n) => n.content === body);
  expect(note, "created note exists in IndexedDB").toBeTruthy();
  return note!.id;
}

/**
 * Wait until the note and its Memory have reached the Vault and the sync ledger
 * matches the local version. Note-derived Memory write-back is held until the
 * note Source is confirmed against the Vault (unit 4-1 gate), which the startup
 * classification does, so this reloads once and reopens the writing screen.
 */
async function waitNoteSynced(page: Page, noteId: string, bodyMarker: string, summary: string) {
  // let the Source projection settle first, so the startup classification after
  // the reload sees a quiet Vault and can confirm the note
  await expect.poll(async () => (await vaultText(page)).includes(bodyMarker), { timeout: 60_000 }).toBe(true);
  await openApp(page);
  await expect.poll(async () => {
    const text = await vaultText(page);
    return text.includes(bodyMarker) && text.includes(summary);
  }, { timeout: 90_000 }).toBe(true);
  await expect.poll(async () => {
    const state = await idbState(page);
    const note = state.notes.find((n) => n.id === noteId);
    return !!note && state.sync[`source:${noteId}`] === note.updatedAt;
  }, { timeout: 60_000 }).toBe(true);
  await openNotes(page);
}

/** start (or continue) a conversation and send one message; returns the /api/chat payload */
async function sendChat(page: Page, ai: FakeAi, text: string, startEntry = false): Promise<any> {
  if (startEntry) await page.getByRole("button", { name: "話す", exact: true }).click();
  const before = ai.chatBodies.length;
  await page.locator("footer textarea").fill(text);
  await page.locator("footer").getByRole("button", { name: "送る" }).click();
  await expect.poll(() => ai.chatBodies.length, { timeout: 30_000 }).toBe(before + 1);
  await expect(page.getByText(`応答${before + 1}です（架空）。`)).toBeVisible({ timeout: 30_000 });
  return ai.chatBodies[before];
}

/**
 * Simulate another device deleting the note: replace only the Vault Source file
 * with a strict deletion marker (same id/createdAt, later deletedAt). Runs on
 * /data so the app itself is unmounted while the file changes.
 */
async function replaceVaultSourceWithMarker(page: Page, noteId: string, unsyncedAppend?: string) {
  await page.goto(`${BASE}/data`);
  await page.addScriptTag({ path: bundle });
  const replacedPath = await page.evaluate(async ({ noteId, unsyncedAppend }) => {
    const { markdown } = (window as any).D;
    const db: IDBDatabase = await new Promise((res, rej) => { const r = indexedDB.open("tsumugi"); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const note: any = await new Promise((res, rej) => { const q = db.transaction("sources", "readonly").objectStore("sources").get(noteId); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
    if (unsyncedAppend) {
      // an edit that exists only on this device: body + updatedAt move, the sync ledger does not
      const edited = { ...note, content: `${note.content}\n${unsyncedAppend}`, updatedAt: new Date().toISOString() };
      await new Promise<void>((res, rej) => {
        const tx = db.transaction("sources", "readwrite");
        tx.objectStore("sources").put(edited);
        tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error);
      });
    }
    db.close();
    const deletedAt = new Date(Date.now() + 60_000).toISOString();
    const marker = {
      id: note.id, sourceType: "note", title: "削除済み", content: "",
      sourceDetail: { format: "note/1", deletedAt, currentMemoryIds: "[]" },
      createdAt: note.createdAt, updatedAt: deletedAt,
    };
    const root = await navigator.storage.getDirectory();
    async function walk(dir: any, prefix: string): Promise<string | null> {
      for await (const [name, handle] of dir.entries()) {
        if (handle.kind === "directory") { const hit = await walk(handle, `${prefix}${name}/`); if (hit) return hit; }
        else if (`${prefix}${name}`.startsWith("Sources/")) {
          const text = await (await handle.getFile()).text();
          if (text.includes(noteId)) {
            const w = await handle.createWritable();
            await w.write(markdown.sourceToMarkdown(marker));
            await w.close();
            return `${prefix}${name}`;
          }
        }
      }
      return null;
    }
    return walk(root, "");
  }, { noteId, unsyncedAppend: unsyncedAppend ?? null });
  expect(replacedPath, "vault Source file for the note was found and replaced").toBeTruthy();
  return replacedPath as string;
}

test("integration A: note -> capture -> chat payload -> calendar/history -> edit -> recapture -> only the new generation reaches chat, record day unchanged", async ({ page }) => {
  test.setTimeout(240_000);
  // Pin the day: between midnight and the 04:00 diary boundary a
  // conversation from minutes ago belongs to the previous diary day while
  // a note created now is filed under the calendar day, so "same day"
  // depends on the run hour. Noon UTC is the same diary/calendar day in
  // any timezone.
  await page.clock.setFixedTime(new Date("2026-12-28T12:00:00Z"));
  await seed(page, true); // a same-day conversation is already there
  const ai = await fakeAi(page, [
    { match: "書き換えた本文", summaries: ["青岳新世代の要約"] },
    { match: "青岳登山の計画", summaries: ["青岳旧世代の要約"] },
  ]);
  await openApp(page);

  // create -> autosave -> close captures into a note-derived Memory
  const noteId = await createCapturedNote(page, "青岳登山の計画（架空）\n旧本文の詳細行", "青岳旧世代の要約");
  const createdAt = (await idbState(page)).notes.find((n) => n.id === noteId)!.createdAt;
  await page.getByTestId("note-close").click();
  await expect(page.getByTestId("note-panel")).toHaveCount(0);

  // conversation: the actual /api/chat payload carries the note-derived Memory summary
  const payload1 = await sendChat(page, ai, `${KEYWORD}の話をしよう（架空）`, true);
  expect(JSON.stringify(payload1)).toContain("青岳旧世代の要約");

  // calendar/history for today: the seeded conversation and the note card coexist;
  // the detail shows the full saved body and the record date
  await openHistory(page);
  // the day records load asynchronously after the heading appears; under
  // parallel E2E load that can exceed the default 5s expect timeout
  await expect(page.getByText("同日の種会話（架空）")).toBeVisible({ timeout: 30_000 });
  const cards = page.getByTestId("history-note-card");
  await expect(cards).toHaveCount(1, { timeout: 30_000 });
  await expect(cards.first()).toContainText("書き留める");
  await expect(cards.first()).toContainText("青岳登山の計画（架空）");
  await cards.first().click();
  const detail = page.getByTestId("history-note-detail");
  await expect(detail).toContainText("旧本文の詳細行");
  const detailDate = (await detail.innerText()).match(/\d{4}-\d{2}-\d{2}/)?.[0];
  expect(detailDate, "history detail shows a record date").toBeTruthy();

  // edit from the history detail -> close -> recapture into the new generation
  await page.getByTestId("history-note-edit").click();
  await expect(page.getByTestId("note-editor")).toHaveValue("青岳登山の計画（架空）\n旧本文の詳細行");
  await page.getByTestId("note-editor").fill("青岳登山の計画（架空）\n書き換えた本文の詳細行");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-save").click();
  await expect.poll(async () => (await idbState(page)).memories.map((m) => m.summary), { timeout: 90_000 }).toEqual(["青岳新世代の要約"]);
  await page.getByTestId("note-close").click();
  await expect(page.getByTestId("note-panel")).toHaveCount(0);
  await closeHistory(page); // closing the editor returns to history now

  // conversation again: only the new generation is in the payload, the old one is gone
  const payload2 = await sendChat(page, ai, `${KEYWORD}の続きを話そう（架空）`);
  expect(JSON.stringify(payload2)).toContain("青岳新世代の要約");
  expect(JSON.stringify(payload2)).not.toContain("青岳旧世代の要約");

  // the record day did not move: same createdAt, still on today's calendar with the same detail date
  expect((await idbState(page)).notes.find((n) => n.id === noteId)!.createdAt).toBe(createdAt);
  await openHistory(page);
  await expect(page.getByTestId("history-note-card")).toHaveCount(1);
  await page.getByTestId("history-note-card").first().click();
  await expect(page.getByTestId("history-note-detail")).toContainText("書き換えた本文の詳細行");
  expect((await page.getByTestId("history-note-detail").innerText()).match(/\d{4}-\d{2}-\d{2}/)?.[0]).toBe(detailDate);
  await closeHistory(page);
});

test("integration B: deleting a captured note shows the derived-Memory count, removes body+Memories from IDB and every Vault file (marker stays), never reaches chat/calendar, and does not revive on reload; emptying also shows the count", async ({ page }) => {
  test.setTimeout(240_000);
  await seed(page);
  const ai = await fakeAi(page, [
    { match: "削除対象メモ", summaries: ["削除要約甲", "削除要約乙"] },
    { match: "空化対象メモ", summaries: ["空化要約"] },
  ]);
  await openApp(page);

  const noteId = await createCapturedNote(page, "削除対象メモ（架空）\n消える本文の行", "削除要約甲");
  const derivedIds = (await idbState(page)).memories.filter((m) => m.sourceId === noteId).map((m) => m.id);
  expect(derivedIds).toHaveLength(2);
  // the body and both derived Memories really reached the Vault before deletion
  await waitNoteSynced(page, noteId, "消える本文の行", "削除要約乙");

  // delete from the calendar detail: the dialog states the derived-Memory count as a number
  await page.getByTestId("note-close").click();
  await openHistory(page);
  await page.getByTestId("history-note-card").filter({ hasText: "削除対象メモ" }).first().click();
  await page.getByTestId("history-note-delete").click();
  const dialog = page.getByTestId("note-delete-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("このメモと、ここから生まれた記憶 2 件を削除します。");
  await confirmNoteDelete(page);
  await expect(dialog).toContainText("削除しました");
  await page.getByTestId("note-delete-close").click();
  await expect(page.getByTestId("history-note-card")).toHaveCount(0);
  await closeHistory(page);

  // IndexedDB: derived Memories gone; the Source remains only as the deletion marker
  await expect.poll(async () => {
    const state = await idbState(page);
    const note = state.notes.find((n) => n.id === noteId);
    return {
      memories: state.memories.filter((m) => derivedIds.includes(m.id)).length,
      title: note?.title ?? null, content: note?.content ?? null, deletedAt: !!note?.deletedAt,
    };
  }, { timeout: 60_000 }).toEqual({ memories: 0, title: "削除済み", content: "", deletedAt: true });

  // Vault (every file): body, summaries and Memory ids are gone; the marker remains
  await expect.poll(async () => {
    const text = await vaultText(page);
    return !text.includes("消える本文の行") && !text.includes("削除要約甲") && !text.includes("削除要約乙")
      && derivedIds.every((id) => !text.includes(id));
  }, { timeout: 60_000 }).toBe(true);
  const filesAfter = await vaultFiles(page);
  const markerFile = Object.entries(filesAfter).find(([p, t]) => p.startsWith("Sources/") && t.includes(noteId));
  expect(markerFile, "deletion marker file remains in the Vault").toBeTruthy();
  expect(markerFile![1]).toContain("削除済み");
  expect(markerFile![1]).not.toContain("消える本文の行");

  // conversation payload and calendar/history carry nothing of the deleted note
  const payload = await sendChat(page, ai, `${KEYWORD}の話をしよう（架空）`, true);
  expect(JSON.stringify(payload)).not.toContain("削除要約甲");
  expect(JSON.stringify(payload)).not.toContain("削除要約乙");
  await openHistory(page);
  await expect(page.getByTestId("history-note-card")).toHaveCount(0);
  await expect(page.getByText("消える本文の行")).toHaveCount(0);
  await closeHistory(page);

  // reload: the deleted note does not revive on the calendar
  await openApp(page);
  await openHistory(page);
  await expect(page.getByTestId("history-note-card")).toHaveCount(0);
  await closeHistory(page);

  // emptying a captured note also asks with the derived-Memory count as a number
  await createCapturedNote(page, "空化対象メモ（架空）", "空化要約");
  await page.getByTestId("note-close").click();
  await openHistory(page);
  await page.getByTestId("history-note-card").filter({ hasText: "空化対象メモ" }).first().click();
  await page.getByTestId("history-note-edit").click();
  await page.getByTestId("note-editor").fill("");
  await expect(page.getByTestId("note-save-status")).toContainText("削除するか確認します");
  await page.getByTestId("note-close").click();
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("本文を空にしました");
  await expect(dialog).toContainText("記憶 1 件");
  await confirmNoteDelete(page);
  await expect(dialog).toContainText("削除しました");
  await page.getByTestId("note-delete-close").click();
  await expect(page.getByTestId("note-panel")).toHaveCount(0);
  await expect.poll(async () => (await idbState(page)).memories.map((m) => m.summary), { timeout: 60_000 }).not.toContain("空化要約");
});

test("integration C: after Vault projection, wiping the IDB records and running the restore scan brings the note back (no Capture API), into calendar/chat; the deleted note stays gone", async ({ page }) => {
  test.setTimeout(240_000);
  await seed(page);
  const ai = await fakeAi(page, [
    { match: "復元削除メモ", summaries: ["復元削除要約"] },
    { match: "復元対象メモ", summaries: ["復元要約"] },
  ]);
  await openApp(page);

  const aliveId = await createCapturedNote(page, "復元対象メモ（架空）\n戻ってくる本文の行", "復元要約");
  await waitNoteSynced(page, aliveId, "戻ってくる本文の行", "復元要約");
  await page.getByTestId("note-close").click();

  // a second note is captured and then deleted, so its marker is what the Vault holds
  const deletedId = await createCapturedNote(page, "復元削除メモ（架空）\n戻らない本文の行", "復元削除要約");
  await waitNoteSynced(page, deletedId, "戻らない本文の行", "復元削除要約");
  await page.getByTestId("note-close").click();
  await openHistory(page);
  await page.getByTestId("history-note-card").filter({ hasText: "復元削除メモ" }).first().click();
  await page.getByTestId("history-note-delete").click();
  await expect(page.getByTestId("note-delete-dialog")).toContainText("記憶 1 件");
  await confirmNoteDelete(page);
  await expect(page.getByTestId("note-delete-dialog")).toContainText("削除しました");
  await page.getByTestId("note-delete-close").click();
  await expect.poll(async () => {
    const text = await vaultText(page);
    return text.includes("戻ってくる本文の行") && text.includes("復元要約")
      && !text.includes("戻らない本文の行") && !text.includes("復元削除要約") && text.includes("削除済み");
  }, { timeout: 60_000 }).toBe(true);
  const captureCallsBeforeWipe = ai.captureBodies.length;

  // wipe the IDB records (conversations/memories/sources/ledger/outbox/connect + note
  // bookkeeping settings). The Vault connection itself (handle + epoch/journal keys +
  // identity) is kept, which is the equivalent of reconnecting the same folder.
  await page.goto(`${BASE}/data`);
  await page.evaluate(async () => {
    const db: IDBDatabase = await new Promise((res, rej) => { const r = indexedDB.open("tsumugi"); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const keepSettings = new Set(["activeVaultEpoch", "committedVaultEpoch", "vaultWorldJournalVersion", "registryGenerationEpoch", "vaultRecoveryJournal", "productionBootstrapMigration"]);
    await new Promise<void>((res, rej) => {
      const stores = ["conversations", "memoryObjects", "sources", "vaultSyncState", "vaultOutbox", "connectState", "settings"];
      const tx = db.transaction(stores, "readwrite");
      for (const store of stores) if (store !== "settings") tx.objectStore(store).clear();
      const settings = tx.objectStore("settings");
      const keysReq = settings.getAllKeys();
      keysReq.onsuccess = () => { for (const key of keysReq.result) if (!keepSettings.has(String(key))) settings.delete(key); };
      tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error);
    });
    db.close();
  });
  expect((await idbState(page)).notes).toEqual([]);

  // reload and run the restore scan from 詳細な管理 (dry-run counts, then execute)
  await openApp(page);
  await page.getByRole("navigation", { name: "メインナビゲーション" }).getByRole("button", { name: "設定" }).click();
  await page.getByTestId("vault-management-open").click({ timeout: 60_000 });
  const panel = page.getByTestId("vault-management-panel");
  await expect(panel).toBeVisible();
  await expect(panel.getByText("保存先の記録を端末へ追加", { exact: true })).toBeVisible({ timeout: 30_000 });
  await panel.getByRole("button", { name: "確認する" }).first().click();
  await expect(panel.getByText(/追加予定：記憶 [1-9]\d*件/)).toBeVisible({ timeout: 60_000 });
  await panel.getByRole("button", { name: "端末へ追加する" }).click();
  await expect(panel.getByText(/端末へ追加しました。/)).toBeVisible({ timeout: 60_000 });
  // restoration is state recovery, not re-capture
  expect(ai.captureBodies).toHaveLength(captureCallsBeforeWipe);

  // the alive note is back on today's calendar; the deleted one is not
  await openApp(page);
  await openHistory(page);
  await expect(page.getByTestId("history-note-card")).toHaveCount(1);
  await expect(page.getByTestId("history-note-card").first()).toContainText("復元対象メモ（架空）");
  await expect(page.getByText("戻らない本文の行")).toHaveCount(0);
  await closeHistory(page);

  // and its Memory is usable in conversation again, without any Capture call
  const payload = await sendChat(page, ai, `${KEYWORD}の話をしよう（架空）`, true);
  expect(JSON.stringify(payload)).toContain("復元要約");
  expect(JSON.stringify(payload)).not.toContain("復元削除要約");
  expect(ai.captureBodies).toHaveLength(captureCallsBeforeWipe);
});

test("integration D1: a synced note deleted on another device (Vault file replaced by the marker) is auto-applied on reload and leaves calendar/chat", async ({ page }) => {
  test.setTimeout(240_000);
  await seed(page);
  const ai = await fakeAi(page, [{ match: "伝播同期メモ", summaries: ["伝播同期要約"] }]);
  await openApp(page);

  const noteId = await createCapturedNote(page, "伝播同期メモ（架空）\n伝播で消える本文", "伝播同期要約");
  await waitNoteSynced(page, noteId, "伝播で消える本文", "伝播同期要約");
  await page.getByTestId("note-close").click();

  await replaceVaultSourceWithMarker(page, noteId);
  await openApp(page);

  // classification auto-applies the marker: local Source becomes the marker, derived Memory is deleted
  await expect.poll(async () => {
    const state = await idbState(page);
    const note = state.notes.find((n) => n.id === noteId);
    return { title: note?.title ?? null, content: note?.content ?? null, summaries: state.memories.map((m) => m.summary) };
  }, { timeout: 90_000 }).toEqual({ title: "削除済み", content: "", summaries: [] });
  // the Vault-side derived Memory copy is cleaned up by the resumed deletion plan
  await expect.poll(async () => (await vaultText(page)).includes("伝播同期要約"), { timeout: 90_000 }).toBe(false);

  await openHistory(page);
  await expect(page.getByTestId("history-note-card")).toHaveCount(0);
  await expect(page.getByText("伝播で消える本文")).toHaveCount(0);
  await closeHistory(page);

  const payload = await sendChat(page, ai, `${KEYWORD}の話をしよう（架空）`, true);
  expect(JSON.stringify(payload)).not.toContain("伝播同期要約");
});

test("integration D2: with an unsynced local edit, the other-device deletion warns instead of auto-deleting, suspends the Memory from chat, and the Settings conflict section offers the 3 choices through save-as-new and deletion acceptance", async ({ page }) => {
  test.setTimeout(480_000);
  await seed(page);
  const ai = await fakeAi(page, [
    { match: "未同期の追記", summaries: ["伝播新要約"] },
    { match: "伝播競合メモ", summaries: ["伝播旧要約"] },
  ]);
  await openApp(page);

  const noteId = await createCapturedNote(page, "伝播競合メモ（架空）\n競合する本文", "伝播旧要約");
  const oldMemoryId = (await idbState(page)).memories.find((m) => m.summary === "伝播旧要約")!.id;
  await waitNoteSynced(page, noteId, "競合する本文", "伝播旧要約");
  await page.getByTestId("note-close").click();

  // this device has an unsynced edit; the other device deleted the note
  await replaceVaultSourceWithMarker(page, noteId, "未同期の追記（架空）");
  await openApp(page);

  // the deleted overlay is recorded (body kept, use suspended), not auto-applied
  await expect.poll(async () => {
    const state = await idbState(page);
    const note = state.notes.find((n) => n.id === noteId);
    return {
      content: note?.content ?? null,
      overlay: (state.settings["note-invalidation:v1"] ?? "").includes(noteId),
    };
  }, { timeout: 90_000 }).toEqual({ content: "伝播競合メモ（架空）\n競合する本文\n未同期の追記（架空）", overlay: true });

  // the note under the deleted overlay is excluded from normal calendar display;
  // resolution goes through the Settings conflict section below
  await openHistory(page);
  await expect(page.getByTestId("history-note-card")).toHaveCount(0);
  await expect(page.getByText("競合する本文")).toHaveCount(0);
  await closeHistory(page);

  // the suspended Memory does not reach conversation
  const payload1 = await sendChat(page, ai, `${KEYWORD}の話をしよう（架空）`, true);
  expect(JSON.stringify(payload1)).not.toContain("伝播旧要約");

  // the old Memory still exists locally; it is suspended, not deleted
  expect((await idbState(page)).memories.map((m) => m.id)).toContain(oldMemoryId);

  // Settings surfaces the external change and, after 確認する, the note as
  // needs-confirmation. (The conflict section itself is exercised after the
  // reload below; it used to be unreachable because the consistency report
  // excluded the source-deleted-overlay hold from its findings.)
  await page.getByRole("navigation", { name: "メインナビゲーション" }).getByRole("button", { name: "設定" }).click();
  const externalChange = page.getByText("保存先のファイルが、アプリの外で変更されている可能性があります");
  await expect(externalChange).toBeVisible({ timeout: 60_000 });
  await externalChange.locator("..").getByRole("button", { name: "確認する", exact: true }).click();
  await expect(page.getByText(/素材：伝播競合メモ（架空）：保存先で、外部での変更の確認が必要な状態です/)).toBeVisible({ timeout: 120_000 });

  // after reload the body is still kept (not auto-deleted), still off the calendar
  await openApp(page);
  await openHistory(page);
  await expect(page.getByTestId("history-note-card")).toHaveCount(0);
  await closeHistory(page);
  expect((await idbState(page)).notes.find((n) => n.id === noteId)?.content)
    .toBe("伝播競合メモ（架空）\n競合する本文\n未同期の追記（架空）");
  const payload2 = await sendChat(page, ai, `${KEYWORD}の続きを話そう（架空）`, true);
  expect(JSON.stringify(payload2)).not.toContain("伝播旧要約");

  // the dedicated conflict section is reachable in Settings with all 3 choices
  await page.getByRole("navigation", { name: "メインナビゲーション" }).getByRole("button", { name: "設定" }).click();
  await expect(page.getByTestId("vault-conflicts")).toBeVisible({ timeout: 120_000 });
  await page.getByTestId("vault-conflict-open").click();
  await expect(page.getByTestId("vault-conflict-note-deleted")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("vault-conflict-note-deleted-choice-accept-delete")).toBeVisible();
  await expect(page.getByTestId("vault-conflict-note-deleted-choice-save-as-new-then-accept")).toBeVisible();
  await expect(page.getByTestId("vault-conflict-note-deleted-choice-hold")).toBeVisible();
  // no normal conflict route (adopt-device / adopt-vault) is offered for a marker
  await expect(page.getByTestId("vault-conflict-choice-adopt-device")).toHaveCount(0);
  await expect(page.getByTestId("vault-conflict-choice-adopt-vault")).toHaveCount(0);

  // hold: nothing changes, the body stays and the choice remains available
  await page.getByTestId("vault-conflict-note-deleted-choice-hold").click();
  await expect(page.getByTestId("vault-conflict-message")).toContainText("今は決めないことにしました");
  expect((await idbState(page)).notes.find((n) => n.id === noteId)?.content).toContain("未同期の追記（架空）");
  await page.getByTestId("vault-conflict-open").click();
  await expect(page.getByTestId("vault-conflict-note-deleted")).toBeVisible({ timeout: 30_000 });

  // save as a new note, then accept the deletion of the original
  await page.getByTestId("vault-conflict-note-deleted-choice-save-as-new-then-accept").click();
  await expect(page.getByTestId("vault-conflict-note-deleted-confirmation")).toBeVisible();
  await page.getByTestId("vault-conflict-note-deleted-confirm").click();

  // the body survives under a new id; the original becomes the marker and the
  // old derived Memory is gone (not revived under either id)
  await expect.poll(async () => {
    const state = await idbState(page);
    const original = state.notes.find((n) => n.id === noteId);
    const saved = state.notes.find((n) => n.id !== noteId && n.content.includes("未同期の追記（架空）"));
    return {
      originalTitle: original?.title ?? null,
      originalContent: original?.content ?? null,
      savedId: saved?.id ?? null,
      oldMemoryGone: !state.memories.some((m) => m.id === oldMemoryId),
      oldSummaryGone: !state.memories.some((m) => m.summary === "伝播旧要約"),
    };
  }, { timeout: 90_000 }).toEqual({
    originalTitle: "削除済み",
    originalContent: "",
    savedId: expect.any(String),
    oldMemoryGone: true,
    oldSummaryGone: true,
  });

  // the saved note is a normal note on the calendar; the deleted original is not
  // (panel back is the bottom-right ×)
  await page.getByTestId("panel-close").last().click();
  await page.getByRole("button", { name: "ホームへ戻る" }).click();
  await openHistory(page);
  await expect(page.getByTestId("history-note-card")).toHaveCount(1);
  await page.getByTestId("history-note-card").first().click();
  await expect(page.getByTestId("history-note-detail")).toContainText("未同期の追記（架空）");
  await page.getByTestId("history-note-edit").click();
  await expect(page.getByTestId("note-editor")).toHaveValue("伝播競合メモ（架空）\n競合する本文\n未同期の追記（架空）");
  await expect(page.getByTestId("note-deleted-overlay-warning")).toHaveCount(0);
  await page.getByTestId("note-close").click();
  await closeHistory(page); // closing the editor returns to history now

  // and the old summary does not come back in conversation
  const payload3 = await sendChat(page, ai, `${KEYWORD}の話を続けよう（架空）`, true);
  expect(JSON.stringify(payload3)).not.toContain("伝播旧要約");
});
