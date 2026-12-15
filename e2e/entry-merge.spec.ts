/* eslint-disable @typescript-eslint/no-explicit-any */
// Entry redesign unit 1 (owner approval 2026-12-15): 日記/会話 merge into 話す, and the end action
// unifies into 会話を終える. Ending saves endedAt first, runs Capture, and generates the 振り返り
// automatically only when the Capture result contains a "diary"-typed Memory (emotion alone does
// not). A reflection failure leaves the conversation ended and its Memories intact, and the retry
// on the result card finishes it. The AI is never called; every word here is fictional.
import { test, expect, type Page } from "@playwright/test";
import path from "node:path";

const BASE = "http://localhost:3100";
const bundle = path.join(__dirname, ".build/harness.js");

/** a device in normal use (a real OPFS Vault with its Registry baseline) and a fictional key */
async function seed(page: Page) {
  await page.goto(`${BASE}/data`);
  await page.addScriptTag({ path: bundle });
  await page.evaluate(async () => {
    const { dbm, bootstrap } = (window as any).D; const root = await navigator.storage.getDirectory();
    const OLDEST = new Date(Date.now() - 86_400_000 * 500).toISOString();
    await dbm.saveVaultHandle(root); await dbm.markVaultEpochCommitted(0); await dbm.markVaultWorldJournalMigrated();
    await dbm.saveAutoCaptureSettingsRaw(JSON.stringify({ enabled: true, allowOtherProviders: true }));
    await dbm.saveApiKey("fictional-test-key", "gemini");
    await bootstrap.runSaveFoundationBootstrap({ root });
    const d = await root.getDirectoryHandle(".tsumugi", { create: true });
    const w = await (await d.getFileHandle("registry-meta.json", { create: true })).createWritable();
    await w.write(JSON.stringify({ schemaVersion: 1, updatedAt: OLDEST, lastFullResyncAt: null, baselineEstablishedAt: OLDEST })); await w.close();
  });
}

/** fictional AI: Capture answers with the given Memory types; /api/reflect fails while `reflectFails` is set */
async function fakeApi(page: Page, captureTypes: string[]) {
  const calls = { capture: 0, reflect: 0, reflectFails: false, captureGate: null as null | Promise<void>, reflectGate: null as null | Promise<void> };
  await page.route("**/api/**", async (route) => {
    const url = route.request().url();
    if (url.includes("/api/chat")) {
      await route.fulfill({ status: 200, contentType: "text/plain; charset=utf-8", body: "架空の返答です。" }).catch(() => undefined);
    } else if (url.includes("/api/capture")) {
      calls.capture++;
      if (calls.captureGate) await calls.captureGate;
      const memory = { topicDecision: "newTopic", summary: "架空の要約", content: "架空の記憶", keywords: ["架空"], types: captureTypes, confidence: 0.9 };
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ memories: [memory] }) }).catch(() => undefined);
    } else if (url.includes("/api/reflect")) {
      calls.reflect++;
      if (calls.reflectGate) await calls.reflectGate;
      if (calls.reflectFails) await route.fulfill({ status: 503, contentType: "application/json", body: "{}" }).catch(() => undefined);
      else await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ title: "架空の題", reflection: "架空の振り返りです。" }) }).catch(() => undefined);
    } else {
      await route.fulfill({ status: 503, contentType: "application/json", body: "{}" }).catch(() => undefined);
    }
  });
  return calls;
}

async function startApp(page: Page) {
  await page.goto(BASE);
  await page.getByRole("button", { name: "tsumugiを開く" }).click({ timeout: 60_000 });
  await expect(page.getByText("今日は、どうする？")).toBeVisible({ timeout: 60_000 });
}
async function talkAndEnd(page: Page, words: string) {
  await page.getByRole("button", { name: "話す", exact: true }).click();
  await expect(page.getByText("今日は、どんなことを話そうか？")).toBeVisible();
  await page.locator("footer textarea").fill(words);
  await page.locator("footer").getByRole("button", { name: "送る" }).click();
  await expect(page.getByText("架空の返答です。")).toHaveCount(1, { timeout: 30_000 });
  await page.getByRole("button", { name: "会話を終える" }).click();
}
const rows = (page: Page, store: string) => page.evaluate(async (s) => {
  const db: IDBDatabase = await new Promise((res, rej) => { const r = indexedDB.open("tsumugi"); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const out: any[] = await new Promise((res, rej) => { const q = db.transaction(s).objectStore(s).getAll(); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
  db.close(); return out;
}, store);
const conversationWith = async (page: Page, words: string) =>
  (await rows(page, "conversations")).find((c) => c.turns.some((t: any) => t.content === words));

test.describe("entry redesign unit 1: 話す and the unified end", () => {
  test("home offers 話す and the realtime diary, not 日記/会話", async ({ page }) => {
    test.setTimeout(120_000);
    await seed(page);
    await fakeApi(page, ["conversation"]);
    await startApp(page);
    await expect(page.getByRole("button", { name: "話す", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "リアルタイム日記を始める" })).toBeVisible();
    await expect(page.getByRole("button", { name: "日記", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "会話", exact: true })).toHaveCount(0);
  });

  test("diary-typed Capture: ending generates the 振り返り and shows it with the learned content", async ({ page }) => {
    test.setTimeout(180_000);
    await seed(page);
    const calls = await fakeApi(page, ["diary"]);
    await startApp(page);
    await talkAndEnd(page, "架空の一日の出来事です");
    await expect(page.getByText("架空の振り返りです。")).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText("覚えた内容")).toBeVisible();
    await expect(page.getByText("・架空の要約")).toBeVisible();
    expect(calls.reflect).toBe(1);
    const c = await conversationWith(page, "架空の一日の出来事です");
    expect(c.entryType).toBe("conversation");
    expect(c.endedAt).toBeTruthy();
    expect(c.reflectionPending).toBeFalsy();
    const insight = (await rows(page, "memoryObjects")).find((m) => m.types?.includes("insight"));
    expect(insight?.conversationId).toBe(c.id);
  });

  test("conversation-typed Capture (emotion included): no 振り返り is generated", async ({ page }) => {
    test.setTimeout(180_000);
    await seed(page);
    const calls = await fakeApi(page, ["conversation", "emotion"]);
    await startApp(page);
    await talkAndEnd(page, "架空の相談です");
    await expect(page.getByText("ここまでを記憶しました。")).toBeVisible({ timeout: 60_000 });
    await page.waitForTimeout(3_000);
    expect(calls.reflect).toBe(0);
    const c = await conversationWith(page, "架空の相談です");
    expect(c.endedAt).toBeTruthy();
    expect(c.reflectionPending).toBeFalsy();
  });

  test("reflection failure: the conversation still ends, Memories stay, and the retry finishes it", async ({ page }) => {
    test.setTimeout(180_000);
    await seed(page);
    const calls = await fakeApi(page, ["diary"]);
    calls.reflectFails = true;
    await startApp(page);
    await talkAndEnd(page, "架空の振り返り失敗の話です");
    await expect(page.getByText(/振り返りの生成に失敗しました/)).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText("・架空の要約")).toBeVisible();
    const before = await conversationWith(page, "架空の振り返り失敗の話です");
    expect(before.endedAt, "ended even though the reflection failed").toBeTruthy();
    expect(before.reflectionPending).toBe(true);
    expect((await rows(page, "memoryObjects")).filter((m) => m.conversationId === before.id).length).toBeGreaterThan(0);

    calls.reflectFails = false;
    await page.getByRole("button", { name: "もう一度試す" }).click();
    await expect(page.getByText("架空の振り返りです。")).toBeVisible({ timeout: 60_000 });
    const after = await conversationWith(page, "架空の振り返り失敗の話です");
    expect(after.reflectionPending).toBeFalsy();
    expect(calls.capture, "the retry does not re-capture an already captured conversation").toBe(1);
  });

  // Codex P1: the reflection target is pinned to the ended conversation's ID. Going home
  // during the Capture wait must not attach the reflection to whatever is on screen next.
  test("going home during the end Capture: the reflection still belongs to the ended conversation", async ({ page }) => {
    test.setTimeout(180_000);
    await seed(page);
    const calls = await fakeApi(page, ["diary"]);
    let releaseCapture!: () => void;
    calls.captureGate = new Promise<void>((resolve) => { releaseCapture = resolve; });
    await startApp(page);
    await talkAndEnd(page, "架空の終了待ちの話です");
    await expect.poll(() => calls.capture, { timeout: 30_000 }).toBe(1);
    await page.getByRole("button", { name: "ホームへ戻る" }).first().click();
    await expect(page.getByText("今日は、どうする？")).toBeVisible({ timeout: 30_000 });
    releaseCapture();
    await expect.poll(() => calls.reflect, { timeout: 60_000 }).toBe(1);
    const ended = await conversationWith(page, "架空の終了待ちの話です");
    await expect.poll(async () => (await rows(page, "memoryObjects")).some((m) => m.types?.includes("insight")), { timeout: 30_000 }).toBe(true);
    const insight = (await rows(page, "memoryObjects")).find((m) => m.types?.includes("insight"));
    expect(insight?.conversationId, "the reflection is attached to the ended conversation").toBe(ended.id);
    expect((await conversationWith(page, "架空の終了待ちの話です")).reflectionPending).toBeFalsy();

    // a new conversation afterwards shows no reflection from the ended one
    await page.getByRole("button", { name: "話す", exact: true }).click();
    await page.locator("footer textarea").fill("架空の次の話です");
    await page.locator("footer").getByRole("button", { name: "送る" }).click();
    await expect(page.getByText("架空の返答です。")).toHaveCount(1, { timeout: 30_000 });
    await expect(page.getByText("架空の振り返りです。")).toHaveCount(0);
    const next = await conversationWith(page, "架空の次の話です");
    expect((await rows(page, "memoryObjects")).filter((m) => m.types?.includes("insight") && m.conversationId === next.id)).toHaveLength(0);
  });

  // Codex P1: retrying only the reflection must apply the same other-AI send permission
  // as Capture. Switching the chosen AI after a reflection failure must not send the
  // Memory body to the other AI without allowOtherProviders.
  test("reflection retry after switching AI: nothing is sent to the other AI without permission", async ({ page }) => {
    test.setTimeout(180_000);
    await seed(page);
    const calls = await fakeApi(page, ["diary"]);
    calls.reflectFails = true;
    await startApp(page);
    await talkAndEnd(page, "架空のAI切替の話です");
    await expect(page.getByText(/振り返りの生成に失敗しました/)).toBeVisible({ timeout: 60_000 });
    expect(calls.reflect).toBe(1);

    await page.addScriptTag({ path: bundle });
    await page.evaluate(async () => {
      const { dbm } = (window as any).D;
      await dbm.saveChatProvider("openai");
      await dbm.saveAutoCaptureSettingsRaw(JSON.stringify({ enabled: true, allowOtherProviders: false }));
    });
    calls.reflectFails = false;
    await page.getByRole("button", { name: "もう一度試す" }).click();
    await expect(page.getByText(/いま選んでいるAI以外で話した部分があるため、振り返りのためにAIへは送っていません/)).toBeVisible({ timeout: 30_000 });
    expect(calls.reflect, "the other AI received nothing").toBe(1);
    expect((await conversationWith(page, "架空のAI切替の話です")).reflectionPending).toBe(true);

    // back with the AI the conversation was held with, the retry goes through
    await page.evaluate(async () => { await (window as any).D.dbm.saveChatProvider("gemini"); });
    await page.getByRole("button", { name: "もう一度試す" }).click();
    await expect(page.getByText("架空の振り返りです。")).toBeVisible({ timeout: 60_000 });
    expect(calls.reflect).toBe(2);
    expect((await conversationWith(page, "架空のAI切替の話です")).reflectionPending).toBeFalsy();
  });

  // Codex P2: a successful retry from the history detail reloads the conversation, so the
  // newly generated reflection is shown instead of only the retry button disappearing.
  test("history detail retry: the generated reflection is shown in the detail", async ({ page }) => {
    test.setTimeout(180_000);
    await seed(page);
    const calls = await fakeApi(page, ["diary"]);
    calls.reflectFails = true;
    await startApp(page);
    await talkAndEnd(page, "架空の履歴再試行の話です");
    await expect(page.getByText(/振り返りの生成に失敗しました/)).toBeVisible({ timeout: 60_000 });

    await page.getByRole("button", { name: "これまでの記憶を見る" }).click();
    await page.getByRole("button", { name: /架空の履歴再試行の話です/ }).first().click({ timeout: 30_000 });
    await expect(page.getByRole("button", { name: "振り返りを作る" })).toBeVisible({ timeout: 30_000 });
    calls.reflectFails = false;
    await page.getByRole("button", { name: "振り返りを作る" }).click();
    // the result card behind the history shows it too; the detail is the later one
    await expect(page.getByText("架空の振り返りです。").last()).toBeVisible({ timeout: 60_000 });
    await expect(page.getByRole("button", { name: "振り返りを作る" })).toHaveCount(0);
    const stored = await conversationWith(page, "架空の履歴再試行の話です");
    const insight = (await rows(page, "memoryObjects")).find((m) => m.types?.includes("insight"));
    expect(insight?.conversationId).toBe(stored.id);
    expect(stored.memoryObjectIds).toContain(insight?.id);
    expect(stored.reflectionPending).toBeFalsy();
  });

  // Codex P2: while the end action is generating the reflection, reflectionPending is
  // still set, so the history detail offers 振り返りを作る. Pressing it must not generate
  // a second reflection for the same conversation (nor write back a stale
  // memoryObjectIds that drops the first reflection's association).
  test("history retry during end generation: no duplicate reflection is generated", async ({ page }) => {
    test.setTimeout(180_000);
    await seed(page);
    const calls = await fakeApi(page, ["diary"]);
    let releaseReflect!: () => void;
    calls.reflectGate = new Promise<void>((resolve) => { releaseReflect = resolve; });
    await startApp(page);
    await talkAndEnd(page, "架空の生成中再試行の話です");
    await expect.poll(() => calls.reflect, { timeout: 60_000 }).toBe(1);

    await page.getByRole("button", { name: "これまでの記憶を見る" }).click();
    await page.getByRole("button", { name: /架空の生成中再試行の話です/ }).first().click({ timeout: 30_000 });
    await expect(page.getByRole("button", { name: "振り返りを作る" })).toBeVisible({ timeout: 30_000 });
    await page.getByRole("button", { name: "振り返りを作る" }).click();
    await page.waitForTimeout(3_000);
    expect(calls.reflect, "the retry waits for the in-flight generation instead of generating again").toBe(1);

    releaseReflect();
    await expect(page.getByText("架空の振り返りです。").last()).toBeVisible({ timeout: 60_000 });
    await expect(page.getByRole("button", { name: "振り返りを作る" })).toHaveCount(0);
    expect(calls.reflect, "exactly one reflection generation in total").toBe(1);
    const stored = await conversationWith(page, "架空の生成中再試行の話です");
    const insights = (await rows(page, "memoryObjects")).filter((m) => m.types?.includes("insight") && m.conversationId === stored.id);
    expect(insights, "exactly one reflection is saved").toHaveLength(1);
    expect(stored.memoryObjectIds, "the reflection stays associated with the conversation").toContain(insights[0]?.id);
    expect(stored.reflectionPending).toBeFalsy();
  });
});
