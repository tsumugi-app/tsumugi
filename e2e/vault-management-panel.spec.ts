/* eslint-disable @typescript-eslint/no-explicit-any */
// Issue #70 案B: 「詳細な管理」パネルは `?debugLog=1` なしで通常の設定画面から到達でき、
// 復元スキャン（保存先の記録を端末へ追加）もその中で使える。通常の設定画面は、正常な保存先では
// 「✓ 最新の状態です」だけが簡潔に出て、残している記録は出ない。架空データのみ。
import { test, expect } from "@playwright/test";
import path from "node:path";

const BASE = "http://localhost:3100";
const bundle = path.join(__dirname, ".build/harness.js");

test("詳細な管理: reachable from Settings without debugLog, the restore scan works inside it, and a healthy vault keeps Settings simple", async ({ page }) => {
  test.setTimeout(180_000);
  await page.goto(`${BASE}/data`);
  await page.addScriptTag({ path: bundle });
  await page.evaluate(async () => {
    const { dbm, bootstrap } = (window as any).D;
    const root = await navigator.storage.getDirectory();
    const T = new Date(Date.now() - 86_400_000).toISOString();
    const meta = (id: string) => ({ id: `meta-${id}`, source: "ai-capture", sourceType: "chat", schemaVersion: "0.1", createdAt: T, updatedAt: T });
    await dbm.saveVaultHandle(root);
    await dbm.markVaultEpochCommitted(0);
    await dbm.markVaultWorldJournalMigrated();
    await dbm.putConversationWithOutbox({ id: "mgmt-conv", persona: "companion", status: "captured", startedAt: T, endedAt: T, createdAt: T, updatedAt: T, memoryObjectIds: ["mgmt-mem"], turns: [{ role: "user", content: "架空の話", timestamp: T }], metadata: meta("mgmt-conv") });
    await dbm.putMemoryObjectWithOutbox({ id: "mgmt-mem", date: T, types: ["conversation"], conversationId: "mgmt-conv", content: "架空の本文", summary: "架空の要約", keywords: [], themeIds: [], personIds: [], emotionIds: [], goalIds: [], ideaIds: [], eventIds: [], links: [], createdAt: T, updatedAt: T, metadata: meta("mgmt-mem") });
    await bootstrap.runSaveFoundationBootstrap({ root });
  });
  await page.goto(BASE);
  await page.getByRole("button", { name: /タップして始める|tsumugiを開く/ }).click();
  await page.getByRole("navigation", { name: "メインナビゲーション" }).getByRole("button", { name: "設定" }).click();
  // a healthy vault: Settings shows only the simple current state, no kept versions
  await expect(page.getByText("✓ 最新の状態です")).toBeVisible({ timeout: 90_000 });
  await expect(page.getByTestId("vault-kept-versions")).toHaveCount(0);
  // the panel opens from the entry row (no ?debugLog=1 in this URL)
  await page.getByTestId("vault-management-open").click();
  const panel = page.getByTestId("vault-management-panel");
  await expect(panel).toBeVisible();
  await expect(panel.getByText("残している記録はありません。")).toBeVisible({ timeout: 30_000 });
  // the restore scan is reachable inside the panel and its dry run writes nothing
  await expect(panel.getByText("保存先の記録を端末へ追加", { exact: true })).toBeVisible();
  await expect(panel.getByText("保存先にあり、この端末に無い記録だけを追加します。この端末にある記録は変更しません。")).toBeVisible();
  await panel.getByRole("button", { name: "確認する" }).first().click();
  await expect(panel.getByText("追加が必要な記録はありません。")).toBeVisible({ timeout: 60_000 });
  // closing the panel returns to the Settings screen
  await page.getByTestId("vault-management-close").click();
  await expect(panel).toHaveCount(0);
  await expect(page.getByTestId("vault-management-open")).toBeVisible();
});
