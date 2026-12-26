/* eslint-disable @typescript-eslint/no-explicit-any */
// 記憶と振り返りの重複表示の整理（2026-12-26オーナー指摘）：
// 短い会話では振り返り・記憶の要約・記憶の本文・キーワードがほぼ同じ内容で並ぶ。
// 一覧は会話の題と振り返りの要約くらいまで、詳細は振り返りを主に見せて
// 個別の記憶は畳む（開けば見える）。記憶そのものは消えない。架空データのみ。
import { test, expect, type Page } from "@playwright/test";
import path from "node:path";

const BASE = "http://localhost:3100";
const bundle = path.join(__dirname, ".build/harness.js");
const CONV = "hist-conv-000001", REF = "hist-ref-0000011", MEM = "hist-mem-0000011";
const TITLE = "体重のことを話した";
const REFLECTION = "体重は73.5キロで、トレーニングはしなかった。ケンタッキーとケーキを食べた。";
const SUMMARY = "体重73.5キロ、トレーニングなし。ケンタッキーとケーキを食べた";
const CONTENT = "体重は73.5キロ。トレーニングはしていない。ケンタッキーとケーキを食べた。";

async function seed(page: Page) {
  await page.goto(`${BASE}/data`);
  await page.addScriptTag({ path: bundle });
  await page.evaluate(async ([CONV, REF, MEM, TITLE, REFLECTION, SUMMARY, CONTENT]) => {
    const { dbm, bootstrap } = (window as any).D;
    const root = await navigator.storage.getDirectory();
    const day = new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10); // today (JST)
    const T = `${day}T03:00:00.000Z`;
    const meta = (id: string, source: string) => ({ id: `meta-${id}`, source, sourceType: "chat", schemaVersion: "0.1", createdAt: T, updatedAt: T });
    const base = { date: T, conversationId: CONV, themeIds: [], personIds: [], emotionIds: [], goalIds: [], ideaIds: [], eventIds: [], links: [], evidenceQuotes: [], createdAt: T, updatedAt: T };
    await dbm.saveVaultHandle(root);
    await dbm.markVaultEpochCommitted(0);
    await dbm.markVaultWorldJournalMigrated();
    await dbm.putConversationWithOutbox({
      id: CONV, persona: "analyst", entryType: "conversation", status: "captured",
      startedAt: T, endedAt: T, createdAt: T, updatedAt: T,
      turns: [
        { role: "user", content: TITLE, timestamp: T },
        { role: "ai", content: "そうでしたか。", timestamp: T },
      ],
      memoryObjectIds: [MEM, REF], metadata: meta(CONV, "ai-capture"),
    });
    await dbm.putMemoryObjectWithOutbox({
      ...base, id: MEM, types: ["conversation"], summary: SUMMARY, content: CONTENT,
      keywords: ["体重", "トレーニング"], metadata: meta(MEM, "ai-capture"),
    });
    await dbm.putMemoryObjectWithOutbox({
      ...base, id: REF, types: ["insight"], summary: REFLECTION, content: REFLECTION,
      keywords: ["体重", "トレーニング", "ルール"], metadata: meta(REF, "system-generated"),
    });
    const result = await bootstrap.runSaveFoundationBootstrap({ root });
    if (result.identity.kind !== "newly-paired" && result.identity.kind !== "identified") throw new Error("identity: " + result.identity.kind);
  }, [CONV, REF, MEM, TITLE, REFLECTION, SUMMARY, CONTENT]);
}

test("history: list shows title + reflection summary; detail folds the memories until opened, without repeating near-duplicate text or keywords", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await seed(page);
  await page.goto(BASE);
  await page.getByRole("button", { name: "tsumugiを開く" }).click();
  const history = page.getByRole("button", { name: "これまでの記憶を見る" });
  if (!(await history.isVisible())) await page.getByRole("button", { name: "話す", exact: true }).click();
  await history.click();

  // 一覧：題と振り返りの要約だけ。個別の記憶は出ない
  const card = page.getByRole("button", { name: new RegExp(TITLE) });
  await expect(card).toBeVisible({ timeout: 30_000 });
  await expect(card).toContainText(REFLECTION);
  await expect(page.getByText(SUMMARY, { exact: true })).toHaveCount(0);

  // 詳細：振り返りが主。記憶は畳まれていて、開くまで並ばない
  await card.click();
  await expect(page.getByText("振り返り", { exact: true })).toBeVisible();
  await expect(page.getByText(REFLECTION, { exact: true })).toBeVisible();
  const toggle = page.getByTestId("history-memories-toggle");
  await expect(toggle).toContainText("記憶（1件）を見る");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByText(SUMMARY, { exact: true })).toHaveCount(0);
  // キーワードは一度だけ
  await expect(page.getByText("体重", { exact: true })).toHaveCount(1);

  // 開くと記憶が見える。近重複の要約・本文は長い方（本文）だけ残し、
  // 重なるキーワードは繰り返さない
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByText(CONTENT, { exact: true })).toBeVisible();
  await expect(page.getByText(SUMMARY, { exact: true })).toHaveCount(0);
  await expect(page.getByText("体重", { exact: true })).toHaveCount(1);

  // 閉じればまた畳まれる（記憶そのものは消えていない）
  await toggle.click();
  await expect(page.getByText(CONTENT, { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "会話全文を見る" })).toBeVisible();
});
