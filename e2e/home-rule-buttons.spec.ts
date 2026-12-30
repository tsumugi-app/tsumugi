/* eslint-disable @typescript-eslint/no-explicit-any */
// Home rule buttons (owner report 2026-12-28): with several rules (and the premise
// question above them) the buttons were pushed out of sight. The entry screen must
// keep the bottom navigation on screen and let every rule button be reached by
// scrolling the home area itself, however many rules there are.
// The AI is never called: /api/* are fictional stand-ins.
import { test, expect, type Page } from "@playwright/test";
import path from "node:path";

const BASE = "http://localhost:3100";
const bundle = path.join(__dirname, ".build/harness.js");

const RULE_COUNT = 12;

test.use({ timezoneId: "Asia/Tokyo" });

async function seed(page: Page, ruleCount = RULE_COUNT, doneTodayDate?: string) {
  await page.goto(`${BASE}/data`);
  await page.addScriptTag({ path: bundle });
  await page.evaluate(async ({ ruleCount, doneTodayDate }) => {
    const { dbm, bootstrap } = (window as any).D; const root = await navigator.storage.getDirectory();
    const T = new Date(Date.now() - 86_400_000).toISOString();
    const meta = { id: "meta-home-rules-conv", source: "ai-capture", sourceType: "chat", schemaVersion: "0.1", createdAt: T, updatedAt: T };
    await dbm.saveVaultHandle(root); await dbm.markVaultEpochCommitted(0); await dbm.markVaultWorldJournalMigrated();
    await dbm.putConversationWithOutbox({ id: "home-rules-conv-0001", persona: "companion", status: "captured", startedAt: T, endedAt: T, createdAt: T, updatedAt: T, turns: [{ role: "user", content: "昨日の散歩の話（架空）", timestamp: T }, { role: "ai", content: "そうでしたか。", timestamp: T }], memoryObjectIds: [], metadata: meta });
    await bootstrap.runSaveFoundationBootstrap({ root });
    const identity = await dbm.getVaultIdentityRecord();
    if (!identity?.vaultId) throw new Error("vault identity was not created by bootstrap");
    const rules = Array.from({ length: ruleCount }, (_, i) => ({
      id: `home-rule-${i + 1}`,
      kind: doneTodayDate && i === 0 ? "daily" : "scene",
      ...(doneTodayDate && i === 0 ? { lastDoneDate: doneTodayDate } : {}),
      title: `架空のルール${i + 1}番目`,
      instruction: `架空のルール${i + 1}番目の指示`,
      triggerTerms: [],
      quote: `架空のルール${i + 1}番目をルール化して`,
      createdAt: T,
      updatedAt: T,
      enabled: true,
      status: "active",
      schemaVersion: 1,
    }));
    await dbm.updatePreferenceRulesRaw(identity.vaultId, () => ({
      value: JSON.stringify({ version: 1, rules }),
      result: undefined,
    }));
  }, { ruleCount, doneTodayDate });
}

async function fakeApi(page: Page) {
  await page.route("**/api/**", async (route) => {
    await route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
  });
}

test("home rule buttons: many rules stay reachable by scrolling home, bottom navigation stays on screen", async ({ page }) => {
  // a short phone viewport: logo + entries + 12 rule buttons cannot all fit at once
  await page.setViewportSize({ width: 360, height: 640 });
  await seed(page);
  await fakeApi(page);
  await page.goto(BASE);
  await page.getByRole("button", { name: /タップして始める|tsumugiを開く/ }).click();
  await expect(page.getByText("今日は、どうする？")).toBeVisible();

  const ruleButtons = page.getByTestId("preference-rule-buttons").getByRole("button");
  await expect(ruleButtons).toHaveCount(RULE_COUNT);

  // the bottom navigation is part of the home screen, not pushed below the fold
  const nav = page.getByRole("navigation", { name: "メインナビゲーション" });
  const navBox = (await nav.boundingBox())!;
  expect(navBox.y + navBox.height).toBeLessThanOrEqual(640 + 2);

  // scrolling the home area to its end brings the last rule button into view,
  // above the bottom navigation
  const main = page.locator("main");
  await main.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await page.waitForTimeout(300);
  const lastBox = (await ruleButtons.last().boundingBox())!;
  const mainBox = (await main.boundingBox())!;
  expect(lastBox.y).toBeGreaterThanOrEqual(mainBox.y - 2);
  expect(lastBox.y + lastBox.height).toBeLessThanOrEqual(mainBox.y + mainBox.height + 2);
  expect(lastBox.y + lastBox.height).toBeLessThanOrEqual(navBox.y + 2);

  // and scrolling back to the top brings the first entry back into view
  await main.evaluate((el) => { el.scrollTop = 0; });
  await page.waitForTimeout(300);
  const firstEntryBox = (await page.getByRole("button", { name: /^話す/ }).boundingBox())!;
  expect(firstEntryBox.y).toBeGreaterThanOrEqual(mainBox.y - 2);
  expect(firstEntryBox.y + firstEntryBox.height).toBeLessThanOrEqual(mainBox.y + mainBox.height + 2);
});

test("home rule buttons: with the premise question shown, two rules are reachable by scrolling", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await page.clock.setFixedTime(new Date("2026-12-28T10:00:00+09:00"));
  await seed(page, 2);
  await fakeApi(page);
  await page.goto(BASE);
  await page.getByRole("button", { name: /タップして始める|tsumugiを開く/ }).click();
  await expect(page.getByText("今日は、どうする？")).toBeVisible();
  const ruleButtons = page.getByTestId("preference-rule-buttons").getByRole("button");
  await expect(ruleButtons).toHaveCount(2);
  const questionInput = page.getByPlaceholder("ここに入力してください");
  await expect(questionInput).toBeVisible();
  // iPhone Safari auto-zooms on focus when the input font is under 16px
  const questionFontSize = await questionInput.evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  expect(questionFontSize).toBeGreaterThanOrEqual(16);
  // fixed entry layout on phone widths (owner decision 2026-12-28): 話す・書き留める
  // on the top row, リアルタイム日記 below
  const talkBox = (await page.getByRole("button", { name: /^話す/ }).boundingBox())!;
  const noteBox = (await page.getByRole("button", { name: /^書き留める/ }).boundingBox())!;
  const diaryBox = (await page.getByRole("button", { name: /リアルタイム日記を始める|今日の続きを書く/ }).boundingBox())!;
  expect(Math.abs(talkBox.y - noteBox.y)).toBeLessThanOrEqual(2);
  expect(diaryBox.y).toBeGreaterThan(talkBox.y + talkBox.height - 2);
  // wa home is taller (title, entry cards, diary band): with the premise
  // question shown the rules sit below the fold, but scrolling reaches them
  // and they never hide under the bottom bar
  const navBox = (await page.getByRole("navigation", { name: "メインナビゲーション" }).boundingBox())!;
  for (let i = 0; i < 2; i++) {
    await ruleButtons.nth(i).scrollIntoViewIfNeeded();
    const box = (await ruleButtons.nth(i).boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(navBox.y + 2);
  }
});

test("home entries: same fixed layout at a wider phone width", async ({ page }) => {
  await page.setViewportSize({ width: 430, height: 740 });
  await seed(page, 0);
  await fakeApi(page);
  await page.goto(BASE);
  await page.getByRole("button", { name: /タップして始める|tsumugiを開く/ }).click();
  await expect(page.getByText("今日は、どうする？")).toBeVisible();
  const talkBox = (await page.getByRole("button", { name: /^話す/ }).boundingBox())!;
  const noteBox = (await page.getByRole("button", { name: /^書き留める/ }).boundingBox())!;
  const diaryBox = (await page.getByRole("button", { name: /リアルタイム日記を始める|今日の続きを書く/ }).boundingBox())!;
  expect(Math.abs(talkBox.y - noteBox.y)).toBeLessThanOrEqual(2);
  expect(diaryBox.y).toBeGreaterThan(talkBox.y + talkBox.height - 2);
  // the note editor is also a text input: 16px or more, so iPhone does not auto-zoom
  await page.getByRole("button", { name: /^書き留める/ }).click();
  const noteEditor = page.getByTestId("note-editor");
  await expect(noteEditor).toBeVisible();
  const noteFontSize = await noteEditor.evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  expect(noteFontSize).toBeGreaterThanOrEqual(16);
});

test("home rule buttons: a daily rule done today stays, greyed without a label, and can be pressed again", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await page.clock.setFixedTime(new Date("2026-12-28T10:00:00+09:00"));
  await seed(page, 2, "2026-12-28");
  await fakeApi(page);
  await page.goto(BASE);
  await page.getByRole("button", { name: /タップして始める|tsumugiを開く/ }).click();
  await expect(page.getByText("今日は、どうする？")).toBeVisible();
  const ruleButtons = page.getByTestId("preference-rule-buttons").getByRole("button");
  // done today: still there (not vanished), greyed only (no 今日済み label), pressable again
  await expect(ruleButtons).toHaveCount(2);
  await expect(ruleButtons.nth(0)).not.toContainText("今日済み");
  await expect(ruleButtons.nth(0)).toHaveAttribute("data-done-today", "true");
  await expect(ruleButtons.nth(0)).toBeEnabled();
  // wa greys a done rule by fading the whole card (opacity), not by colour
  const doneOpacity = await ruleButtons.nth(0).evaluate((el) => getComputedStyle(el).opacity);
  const plainOpacity = await ruleButtons.nth(1).evaluate((el) => getComputedStyle(el).opacity);
  expect(parseFloat(doneOpacity)).toBeLessThan(parseFloat(plainOpacity));
  await expect(ruleButtons.nth(1)).not.toContainText("今日済み");
});

test("home entries: one row of three at PC width", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await seed(page, 0);
  await fakeApi(page);
  await page.goto(BASE);
  await page.getByRole("button", { name: /タップして始める|tsumugiを開く/ }).click();
  await expect(page.getByText("今日は、どうする？")).toBeVisible();
  const talkBox = (await page.getByRole("button", { name: /^話す/ }).boundingBox())!;
  const noteBox = (await page.getByRole("button", { name: /^書き留める/ }).boundingBox())!;
  const diaryBox = (await page.getByRole("button", { name: /リアルタイム日記を始める|今日の続きを書く/ }).boundingBox())!;
  expect(Math.abs(talkBox.y - noteBox.y)).toBeLessThanOrEqual(2);
  expect(Math.abs(talkBox.y - diaryBox.y)).toBeLessThanOrEqual(2);
  expect(noteBox.x).toBeGreaterThan(talkBox.x + talkBox.width - 2);
  expect(diaryBox.x).toBeGreaterThan(noteBox.x + noteBox.width - 2);
});

test("rule cards: a quote that only repeats the instruction is not shown again", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await seed(page, 2);
  await fakeApi(page);
  await page.goto(BASE);
  await page.getByRole("button", { name: /タップして始める|tsumugiを開く/ }).click();
  await expect(page.getByText("今日は、どうする？")).toBeVisible();
  await page.getByTestId("home-menu-button").click();
  await page.locator(".wa-drawer-row", { hasText: "ルール" }).click();
  await expect(page.locator(".wa-menu-page-title")).toHaveText("ルール");
  await expect(page.locator("p", { hasText: "架空のルール1番目の指示" })).toBeVisible();
  // the seeded quote is the instruction plus ルール化して: no second copy on the card
  await expect(page.getByText(/根拠：/)).toHaveCount(0);
});
