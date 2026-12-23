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
  await expect(page.getByText("今日は、どうする？")).toBeVisible();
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
    await expect(page.getByText(/前提は、会話や「書き留める」であなた自身が述べた事実です/)).toHaveCount(0);
    await expect(page.getByText("現在の前提はありません。")).toHaveCount(0);

    // open the panel: its header carries the same title (now twice in the DOM: entry row + panel header)
    // and the premise content lives here (empty state, as no Memories are seeded)
    await entry.click();
    await expect(page.getByText("現在の前提はありません。")).toBeVisible();
    await expect(page.getByText(/前提は、会話や「書き留める」であなた自身が述べた事実です/)).toBeVisible();
    await expect(page.getByText("前提と記憶の意思", { exact: true })).toHaveCount(2);

    // close the panel (its × is the last panel-close in the DOM: the panel renders after Settings)
    // → back at Settings, which is still open with its entry row
    await page.getByTestId("panel-close").last().click();
    await expect(page.getByText("現在の前提はありません。")).toHaveCount(0);
    await expect(page.getByText("前提と記憶の意思", { exact: true })).toHaveCount(1);
    await expect(entry).toBeVisible();

    // closing Settings from here returns to the chat entry screen
    await page.getByTestId("panel-close").first().click();
    await expect(page.getByText("今日は、どうする？")).toBeVisible();
    await expect(entry).toHaveCount(0);
  });
}

// Premise shape (2026-12-22): facts accumulate per fact (wife / elder son / younger son side by side,
// no fixed household slot). Reflect switch (2026-12-23): no premise deletion; turning one off moves it
// to the quiet 「反映していない前提」 list at the panel bottom, and it can be turned back on there.
test("profile panel: wife, elder son and younger son premises stand side by side; switching one off and back on", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${BASE}/data`);
  await page.addScriptTag({ path: bundle });
  await page.evaluate(async () => {
    const { dbm, bootstrap } = (window as any).D; const root = await navigator.storage.getDirectory();
    const T = new Date(Date.now() - 86_400_000).toISOString();
    const meta = (id: string) => ({ id: `meta-${id}`, source: "ai-capture", sourceType: "chat", schemaVersion: "0.1", createdAt: T, updatedAt: T });
    const claim = (id: string, slot: string, statement: string) => ({ id, category: "household", slot, statement, tense: "current", change: "none", stated: "explicit", quote: statement, statedAt: T, sourceConversationId: "premise-conv-1", recordedAt: T, origin: "ai-extracted", schemaVersion: 1 });
    await dbm.saveVaultHandle(root); await dbm.markVaultEpochCommitted(0); await dbm.markVaultWorldJournalMigrated();
    await dbm.putConversationWithOutbox({ id: "premise-conv-1", persona: "companion", status: "captured", startedAt: T, endedAt: T, createdAt: T, updatedAt: T, turns: [{ role: "user", content: "家族の話（架空）", timestamp: T }, { role: "ai", content: "そうでしたか。", timestamp: T }], memoryObjectIds: ["premise-mem-1"], metadata: meta("premise-conv-1") });
    await dbm.putMemoryObjectWithOutbox({ id: "premise-mem-1", date: T, types: ["conversation"], conversationId: "premise-conv-1", content: "家族の話", summary: "家族の話", keywords: ["家族"], themeIds: [], personIds: [], emotionIds: [], goalIds: [], ideaIds: [], eventIds: [], links: [], evidenceQuotes: [], createdAt: T, updatedAt: T, metadata: meta("premise-mem-1"),
      profileClaims: [
        claim("premise-claim-wife", "household:partner:配偶者", "妻がいる"),
        claim("premise-claim-elder", "household:child:長男", "長男がいる"),
        claim("premise-claim-younger", "household:child:次男", "次男がいる"),
      ] });
    await bootstrap.runSaveFoundationBootstrap({ root });
  });
  await fakeApi(page);
  await openApp(page);

  const nav = page.getByRole("navigation", { name: "メインナビゲーション" });
  await nav.getByRole("button", { name: "設定" }).click();
  const entrySection = page.locator("section", { has: page.getByText("前提と記憶の意思", { exact: true }) });
  await entrySection.getByRole("button", { name: "確認する" }).click();

  await expect(page.getByText("妻がいる", { exact: true })).toBeVisible();
  await expect(page.getByText("長男がいる", { exact: true })).toBeVisible();
  await expect(page.getByText("次男がいる", { exact: true })).toBeVisible();

  // no deletion operation exists; the switch is the only per-premise operation
  await expect(page.getByRole("button", { name: "消す", exact: true })).toHaveCount(0);

  // switch the elder-son premise off: it leaves the reflected list and appears
  // under 「反映していない前提」; the others stay reflected
  const elderRow = page.locator("div", { has: page.getByText("長男がいる", { exact: true }) }).last();
  await elderRow.getByRole("button", { name: "反映しない", exact: true }).click();
  await expect(page.getByText("反映していない前提", { exact: true })).toBeVisible();
  await expect(page.getByText("長男がいる", { exact: true })).toBeVisible();
  await expect(page.getByText("妻がいる", { exact: true })).toBeVisible();
  await expect(page.getByText("次男がいる", { exact: true })).toBeVisible();
  // the off premise is not duplicated in the will-record list
  await expect(page.getByText("前提として反映しない：", { exact: false })).toHaveCount(0);

  // switch it back on from the bottom list: the section disappears and all three stand reflected
  const offRow = page.locator("div", { has: page.getByText("長男がいる", { exact: true }) }).last();
  await offRow.getByRole("button", { name: "反映する", exact: true }).click();
  await expect(page.getByText("反映していない前提", { exact: true })).toHaveCount(0);
  await expect(page.getByText("長男がいる", { exact: true })).toBeVisible();
  await expect(page.getByText("妻がいる", { exact: true })).toBeVisible();
  await expect(page.getByText("次男がいる", { exact: true })).toBeVisible();
});
