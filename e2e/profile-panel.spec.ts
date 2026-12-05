/* eslint-disable @typescript-eslint/no-explicit-any */
// Profile premise panel (2026-12-04): the 「前提と記憶の意思」 section moved out of SettingsPanel's long scroll into its
// own overlay panel. Settings keeps only an entry row; the panel opens above Settings (the ApiKeySetup pattern) and
// closing it returns to Settings, not to the chat. The premise content itself is unchanged (here: no Memories are
// seeded, so the panel shows its empty state). The AI is never called: /api/* are fictional stand-ins.
import { test, expect, type Page } from "@playwright/test";
import path from "node:path";

const BASE = "http://localhost:3100";
const bundle = path.join(__dirname, ".build/harness.js");

async function seed(page: Page) {
  await page.goto(`${BASE}/data`);
  await page.addScriptTag({ path: bundle });
  await page.evaluate(async () => {
    const { dbm, bootstrap } = (window as any).D; const root = await navigator.storage.getDirectory();
    const T = new Date(Date.now() - 86_400_000).toISOString();
    const meta = { id: "meta-nav-conv", source: "ai-capture", sourceType: "chat", schemaVersion: "0.1", createdAt: T, updatedAt: T };
    await dbm.saveVaultHandle(root); await dbm.markVaultEpochCommitted(0); await dbm.markVaultWorldJournalMigrated();
    await dbm.putConversationWithOutbox({ id: "nav-conv-0001", persona: "companion", status: "captured", startedAt: T, endedAt: T, createdAt: T, updatedAt: T, turns: [{ role: "user", content: "昨日の散歩の話（架空）", timestamp: T }, { role: "ai", content: "そうでしたか。", timestamp: T }], memoryObjectIds: [], metadata: meta });
    await bootstrap.runSaveFoundationBootstrap({ root });
  });
}

async function fakeApi(page: Page) {
  await page.route("**/api/**", async (route) => {
    await route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
  });
}

async function openApp(page: Page) {
  await page.goto(BASE);
  await page.getByRole("button", { name: "tsumugiを開く" }).click();
  await expect(page.getByText("今日は、どう話そう？")).toBeVisible();
}

for (const [name, size] of [["PC", { width: 1280, height: 800 }], ["Android", { width: 360, height: 780 }]] as const) {
  test(`profile panel (${name}): Settings shows only the entry row; the panel opens above Settings and closing it returns to Settings`, async ({ page }) => {
    await page.setViewportSize(size);
    await seed(page);
    await fakeApi(page);
    await openApp(page);

    const nav = page.getByRole("navigation", { name: "メインナビゲーション" });
    await nav.getByRole("button", { name: "設定" }).click();

    // Settings: the entry row is there (label + 確認する pill button, the Settings house style),
    // and the premise content is NOT rendered inline any more
    const entrySection = page.locator("section", { has: page.getByText("前提と記憶の意思", { exact: true }) });
    const entry = entrySection.getByRole("button", { name: "確認する" });
    await expect(entry).toBeVisible();
    await expect(page.getByText("前提と記憶の意思", { exact: true })).toHaveCount(1);
    await expect(page.getByText(/前提は、以前の会話であなた自身が述べた事実です/)).toHaveCount(0);
    await expect(page.getByText("現在の前提はありません。")).toHaveCount(0);

    // open the panel: its header carries the same title (now twice in the DOM: entry row + panel header)
    // and the premise content lives here (empty state, as no Memories are seeded)
    await entry.click();
    await expect(page.getByText("現在の前提はありません。")).toBeVisible();
    await expect(page.getByText(/前提は、以前の会話であなた自身が述べた事実です/)).toBeVisible();
    await expect(page.getByText("前提と記憶の意思", { exact: true })).toHaveCount(2);

    // close the panel (its 閉じる is the last one in the DOM: the panel renders after Settings)
    // → back at Settings, which is still open with its entry row
    await page.getByRole("button", { name: "閉じる" }).last().click();
    await expect(page.getByText("現在の前提はありません。")).toHaveCount(0);
    await expect(page.getByText("前提と記憶の意思", { exact: true })).toHaveCount(1);
    await expect(entry).toBeVisible();

    // closing Settings from here returns to the chat entry screen
    await page.getByRole("button", { name: "閉じる" }).first().click();
    await expect(page.getByText("今日は、どう話そう？")).toBeVisible();
    await expect(entry).toHaveCount(0);
  });
}
