/* eslint-disable @typescript-eslint/no-explicit-any */
// Schedule list (2026-12-24): future promise records (Memory with a future eventTime)
// are listed quietly in date order in the management place opened from the round
// watermark button at the home top-right, together with premises and rules.
// Past promises do not appear. The AI is never called: /api/* are fictional stand-ins.
import { test, expect, type Page } from "@playwright/test";
import path from "node:path";

const BASE = "http://localhost:3100";
const bundle = path.join(__dirname, ".build/harness.js");

async function seed(page: Page) {
  await page.goto(`${BASE}/data`);
  await page.addScriptTag({ path: bundle });
  await page.evaluate(async () => {
    const { dbm, bootstrap } = (window as any).D;
    const root = await navigator.storage.getDirectory();
    const T = new Date(Date.now() - 86_400_000).toISOString();
    const jstDay = (offsetDays: number) =>
      new Date(Date.now() + 9 * 3600_000 + offsetDays * 86_400_000).toISOString().slice(0, 10);
    const meta = (id: string) => ({ id: `meta-${id}`, source: "ai-capture", sourceType: "chat", schemaVersion: "0.1", createdAt: T, updatedAt: T });
    await dbm.saveVaultHandle(root);
    await dbm.markVaultEpochCommitted(0);
    await dbm.markVaultWorldJournalMigrated();
    await dbm.putConversationWithOutbox({
      id: "sched-conv-1", persona: "companion", status: "captured", startedAt: T, endedAt: T, createdAt: T, updatedAt: T,
      turns: [{ role: "user", content: "予定の話（架空）", timestamp: T }, { role: "ai", content: "そうでしたか。", timestamp: T }],
      memoryObjectIds: ["sched-mem-1", "sched-mem-2", "sched-mem-3"], metadata: meta("sched-conv-1"),
    });
    const mem = (id: string, summary: string, eventTime: string) => ({
      id, date: T, types: ["event"], conversationId: "sched-conv-1", content: summary, summary,
      keywords: [], themeIds: [], personIds: [], emotionIds: [], goalIds: [], ideaIds: [], eventIds: [], links: [],
      evidenceQuotes: [], eventTime, eventTimePrecision: "day", createdAt: T, updatedAt: T, metadata: meta(id),
    });
    await dbm.putMemoryObjectWithOutbox(mem("sched-mem-1", "衣装合わせの約束", jstDay(6)));
    await dbm.putMemoryObjectWithOutbox(mem("sched-mem-2", "明日の打ち合わせ", jstDay(1)));
    await dbm.putMemoryObjectWithOutbox(mem("sched-mem-3", "昨日の出来事", jstDay(-1)));
    await bootstrap.runSaveFoundationBootstrap({ root });
  });
}

test("schedule: upcoming promises are listed from the home menu button in date order; past ones are not", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await seed(page);
  await page.route("**/api/**", async (route) => {
    await route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
  });
  await page.goto(BASE);
  await page.getByRole("button", { name: /タップして始める|tsumugiを開く/ }).click();
  await expect(page.getByText("今日は、どうする？")).toBeVisible();

  await page.getByTestId("home-menu-button").click();

  // wa drawer: premise / rules / schedule are separate pages
  await expect(page.locator(".wa-drawer-row-label", { hasText: "あなたについて" })).toBeVisible();
  await expect(page.locator(".wa-drawer-row-label", { hasText: "マイルール" })).toBeVisible();
  await page.locator(".wa-drawer-row", { hasText: "予定" }).click();

  const schedule = page.getByTestId("home-menu-schedule");
  await expect(schedule).toBeVisible();
  await expect(page.locator(".wa-menu-page-title")).toHaveText("予定");
  await expect(schedule.getByText("打ち合わせ", { exact: true })).toBeVisible();
  await expect(schedule.getByText("衣装合わせの約束", { exact: true })).toBeVisible();
  await expect(schedule.getByText("昨日の出来事", { exact: true })).toHaveCount(0);
  const text = (await schedule.textContent()) ?? "";
  expect(text.indexOf("打ち合わせ")).toBeLessThan(text.indexOf("衣装合わせの約束"));
});

test("home menu: Settings no longer carries premise/rule entries", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await seed(page);
  await page.route("**/api/**", async (route) => {
    await route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
  });
  await page.goto(BASE);
  await page.getByRole("button", { name: /タップして始める|tsumugiを開く/ }).click();
  await expect(page.getByText("今日は、どうする？")).toBeVisible();
  const nav = page.getByRole("navigation", { name: "メインナビゲーション" });
  await nav.getByRole("button", { name: "設定" }).click();
  await expect(page.getByText("あなたについて", { exact: true })).toHaveCount(0);
  await expect(page.getByText("マイルール", { exact: true })).toHaveCount(0);
});

test("schedule: remove button has a large tap target and removes immediately", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await seed(page);
  await page.route("**/api/**", async (route) => {
    await route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
  });
  page.on("dialog", async (dialog) => {
    expect(dialog.message()).toContain("メモや記録は消えません");
    await dialog.accept();
  });
  await page.goto(BASE);
  await page.getByRole("button", { name: /タップして始める|tsumugiを開く/ }).click();
  await page.getByTestId("home-menu-button").click();
  await page.locator(".wa-drawer-row", { hasText: "予定" }).click();
  const schedule = page.getByTestId("home-menu-schedule");
  const remove = schedule.getByRole("button", { name: "明日の打ち合わせを予定から外す" });
  await expect(schedule.getByText("打ち合わせ", { exact: true })).toBeVisible();
  const box = await remove.boundingBox();
  expect(box?.width).toBeGreaterThanOrEqual(44);
  expect(box?.height).toBeGreaterThanOrEqual(44);
  await remove.click();
  await expect(schedule.getByText("打ち合わせ", { exact: true })).toHaveCount(0);
  await expect(schedule.getByText("衣装合わせの約束", { exact: true })).toBeVisible();
});
