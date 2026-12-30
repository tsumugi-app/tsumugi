/* eslint-disable @typescript-eslint/no-explicit-any */
// UI fixes (2026-12-02), numeric checks (no screenshots):
// 1. Settings (and Import) scroll: the scroll container spans the full window width (scrollbar at the window's right edge,
//    wheel works outside the centered column), and the header row stays fixed while the body scrolls.
// 2. Conversation anchor: after sending, the user's own message sits at the top of the conversation area and the view is
//    NOT dragged to the end of a long streamed reply (the old behaviour). The AI is never called: /api/* are fictional stand-ins.
//    Round 2 (FB-1): the anchor spacer is exactly the measured amount needed, so after a long reply there is no
//    extra blank screen left to scroll into below the end-conversation link.
//    Round 3 (Codex P2): the spacer is also re-measured when the scroll area itself resizes (a multi-line draft
//    expanding ChatInput, rotation, window resize) via ResizeObserver — a stale fixed height must not bring
//    the blank back below the end-conversation link.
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
  let n = 0;
  await page.route("**/api/**", async (route) => {
    const url = route.request().url();
    if (url.includes("/api/chat")) {
      n += 1;
      const lines = Array.from({ length: 30 }, (_, i) => `返答${n}の${i + 1}行目。架空の長い返答です。`);
      await route.fulfill({ status: 200, contentType: "text/plain; charset=utf-8", body: `${lines.join("\n")}\n返答${n}の終わり` });
    } else {
      await route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
    }
  });
}

async function openApp(page: Page) {
  await page.goto(BASE);
  await page.getByRole("button", { name: /タップして始める|tsumugiを開く/ }).click();
  await expect(page.getByText("今日は、どうする？")).toBeVisible();
}

test("settings scroll (PC): full-width scroll container, wheel works outside the column, header stays fixed", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await seed(page);
  await fakeApi(page);
  await openApp(page);
  const nav = page.getByRole("navigation", { name: "メインナビゲーション" });
  await nav.getByRole("button", { name: "設定" }).click();
  const close = page.getByTestId("panel-close").first();
  await expect(close).toBeVisible();

  // exactly one tall scrollable area, and it spans the whole window width (the scrollbar sits at the window's right edge)
  const containers = await page.evaluate(() => {
    const cands = [...document.querySelectorAll("div")].filter((e) => {
      const s = getComputedStyle(e);
      return s.overflowY === "auto" && e.scrollHeight > e.clientHeight + 50;
    });
    return cands.map((e) => { const r = e.getBoundingClientRect(); return { width: r.width, x: r.x }; });
  });
  expect(containers.length).toBe(1);
  expect(Math.abs(containers[0]!.width - 1280)).toBeLessThanOrEqual(2);
  expect(containers[0]!.x).toBeLessThanOrEqual(2);

  // the wheel scrolls even with the pointer over the empty area right of the centered column (max-w-md ≈ 416..864px)
  const headerY0 = (await close.boundingBox())!.y;
  await page.mouse.move(1100, 400);
  await page.mouse.wheel(0, 500);
  await page.waitForTimeout(400);
  const scrolled = await page.evaluate(() => {
    const e = [...document.querySelectorAll("div")].find((el) => getComputedStyle(el).overflowY === "auto" && el.scrollHeight > el.clientHeight + 50);
    return e ? e.scrollTop : -1;
  });
  expect(scrolled).toBeGreaterThan(100);
  // the header (title + close) did not move while the body scrolled
  expect(Math.abs((await close.boundingBox())!.y - headerY0)).toBeLessThanOrEqual(1);
});

for (const [name, size] of [["PC", { width: 1280, height: 800 }], ["Android", { width: 360, height: 780 }]] as const) {
  test(`conversation anchor (${name}): the sent message stays at the top, the view is not dragged to the end of a long reply`, async ({ page }) => {
    await page.setViewportSize(size);
    await seed(page);
    await fakeApi(page);
    await openApp(page);
    await page.getByRole("button", { name: /^話す/ }).click();
    const footer = page.locator("footer");
    const input = footer.locator("textarea");
    const main = page.locator("main");
    for (let i = 1; i <= 3; i++) {
      await input.fill(`メッセージ${i}（架空）`);
      await footer.getByRole("button", { name: "送る" }).click();
      await expect(page.getByText(`返答${i}の終わり`)).toBeVisible({ timeout: 30_000 });
      if (i === 1) {
        // P2-1: 最初の送信でも自分の発言が上端に寄る（スペーサー描画後の配置）。
        // 以前はスペーサーがまだDOMに無い時点で配置していたため、初回だけ寄せきれなかった。
        const firstBox = (await page.getByText("メッセージ1（架空）").boundingBox())!;
        const mainBox1 = (await main.boundingBox())!;
        expect(firstBox.y - mainBox1.y).toBeGreaterThanOrEqual(-2);
        expect(firstBox.y - mainBox1.y).toBeLessThanOrEqual(48);
      }
    }
    await input.fill("メッセージ4（架空）");
    await footer.getByRole("button", { name: "送る" }).click();
    await expect(page.getByText("返答4の終わり")).toBeVisible({ timeout: 30_000 });

    // the user's own 4th message is at the top of the conversation area (within tolerance for padding / scroll-margin)
    const userBox = (await page.getByText("メッセージ4（架空）").boundingBox())!;
    const mainBox = (await main.boundingBox())!;
    expect(userBox.y - mainBox.y).toBeGreaterThanOrEqual(-2);
    expect(userBox.y - mainBox.y).toBeLessThanOrEqual(48);
    // and the view was not dragged to the very end: there is still scroll room below (the reply tail;
    // with a reply this long the exact spacer is already 0, so the room is the reply itself)
    const room = await main.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
    expect(room).toBeGreaterThan(100);

    // FB-1 (round 2): the spacer height is the measured minimum needed to anchor the user turn,
    // not a fixed ~100dvh estimate. After a long reply it is 0, so scrolling to the very end
    // leaves the end-conversation link at the bottom of the visible area with essentially no
    // scroll room below it (the fixed spacer left about a full screen of blank under the link).
    const endLink = page.getByRole("button", { name: "会話を終える" });
    await expect(endLink).toBeVisible({ timeout: 30_000 });
    await main.evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await page.waitForTimeout(300);
    const endBox = (await endLink.boundingBox())!;
    const mainBoxEnd = (await main.boundingBox())!;
    expect(endBox.y).toBeGreaterThanOrEqual(mainBoxEnd.y - 2);
    expect(endBox.y + endBox.height).toBeLessThanOrEqual(mainBoxEnd.y + mainBoxEnd.height + 2);
    expect(mainBoxEnd.y + mainBoxEnd.height - (endBox.y + endBox.height)).toBeLessThanOrEqual(160);
    const roomAtEnd = await main.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
    expect(roomAtEnd).toBeLessThanOrEqual(4);

    if (size.width < 640) {
      // P2-2 (mobile only: the fade overlay is sm:hidden): even with the spacer active,
      // scrolling to the very end must leave the fade band at the bottom-UI boundary,
      // not floating mid-conversation. The solid layer's bottom edge sits on main's
      // bottom edge; the gradient layer ends 24px above it.
      await main.evaluate((el) => { el.scrollTop = el.scrollHeight; });
      await page.waitForTimeout(300);
      const fade = await page.evaluate(() => {
        const m = document.querySelector("main")!;
        const sticky = m.querySelector(".sticky.bottom-0")!;
        const solid = sticky.children[0].getBoundingClientRect();
        const gradient = sticky.children[1].getBoundingClientRect();
        return { mainBottom: m.getBoundingClientRect().bottom, solidBottom: solid.bottom, gradientBottom: gradient.bottom, solidHeight: solid.height };
      });
      // new standard hides the old fade layers; when present they must sit
      // on main's bottom edge, when hidden there is nothing to float
      if (fade.solidHeight > 0) {
        expect(Math.abs(fade.solidBottom - fade.mainBottom)).toBeLessThanOrEqual(3);
        expect(Math.abs(fade.gradientBottom - (fade.mainBottom - 24))).toBeLessThanOrEqual(3);
      }
    }

    // P2-3: going home starts a fresh empty conversation — the previous conversation's
    // spacer must be gone (no leftover blank scroll area on the entry screen).
    if (size.width < 640) {
      await page.getByRole("navigation", { name: "メインナビゲーション" }).getByRole("button", { name: "ホームへ戻る" }).click();
    } else {
      await page.getByRole("button", { name: "トップ画面へ戻る" }).click();
    }
    await expect(page.getByText("今日は、どうする？")).toBeVisible();
    const spacerCount = await page.evaluate(() =>
      [...document.querySelectorAll("main div")].filter((e) => (e as HTMLElement).style.height.includes("100dvh")).length);
    expect(spacerCount).toBe(0);
  });
}

test("conversation anchor (round 3): the spacer is re-measured when the scroll area resizes", async ({ page }) => {
  // a ResizeObserver feedback loop would surface as console / page errors; collect them
  const roErrors: string[] = [];
  page.on("console", (msg) => { if (msg.text().includes("ResizeObserver loop")) roErrors.push(msg.text()); });
  page.on("pageerror", (err) => { if (String(err).includes("ResizeObserver loop")) roErrors.push(String(err)); });

  await page.setViewportSize({ width: 1280, height: 800 });
  await seed(page);
  // a SHORT reply, so the measured spacer stays well above 0 (a long reply would need none)
  await page.route("**/api/**", async (route) => {
    const url = route.request().url();
    if (url.includes("/api/chat")) {
      await route.fulfill({ status: 200, contentType: "text/plain; charset=utf-8", body: "短い返答です（架空）。\n返答の終わり" });
    } else {
      await route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
    }
  });
  await openApp(page);
  await page.getByRole("button", { name: /^話す/ }).click();
  const footer = page.locator("footer");
  const input = footer.locator("textarea");
  const main = page.locator("main");
  await input.fill("短い会話（架空）");
  await footer.getByRole("button", { name: "送る" }).click();
  await expect(page.getByText("返答の終わり")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("button", { name: "会話を終える" })).toBeVisible({ timeout: 30_000 });

  // the spacer is the direct child of main that carries an inline height
  const spacerInfo = () => main.evaluate((m) => {
    const spacer = [...m.children].map((e) => e as HTMLElement).find((e) => e.style.height !== "");
    return spacer ? { style: spacer.style.height, height: spacer.offsetHeight } : { style: "", height: -1 };
  });
  // wait until the measured px height (not the calc() fallback) is in place and meaningfully tall
  await expect.poll(async () => { const s = await spacerInfo(); return s.style.endsWith("px") && s.height > 40 ? s.height : -1; }, { timeout: 10_000 }).toBeGreaterThan(40);
  const spacerH0 = (await spacerInfo()).height;

  // how far the maximum scroll position overshoots the anchor (the latest user turn's top).
  // With the exact spacer this is ~0 (up to the constant gap between the turn wrapper and
  // its text); with a stale spacer after a resize it grows by the resize amount.
  const overshoot = async () => {
    const s = await main.evaluate((el) => ({ scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, scrollTop: el.scrollTop }));
    const userBox = (await page.getByText("短い会話（架空）").boundingBox())!;
    const mainBox = (await main.boundingBox())!;
    const userTopInContent = userBox.y - mainBox.y + s.scrollTop;
    return (s.scrollHeight - s.clientHeight) - userTopInContent;
  };
  await main.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await page.waitForTimeout(300);
  const baseline = await overshoot();
  expect(Math.abs(baseline)).toBeLessThanOrEqual(80);

  // shrink the window by 120px: main shrinks with it, so the needed spacer must shrink too
  // (it stays > 0 here, so the anchor invariant itself is what is checked). Without
  // re-measurement the old height stays and max scroll overshoots the anchor by ~120.
  await page.setViewportSize({ width: 1280, height: 680 });
  await expect.poll(async () => (await spacerInfo()).height, { timeout: 10_000 }).toBeLessThanOrEqual(spacerH0 - 80);
  await main.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await page.waitForTimeout(300);
  const afterResize = await overshoot();
  expect(afterResize).toBeLessThanOrEqual(baseline + 8);
  expect(afterResize).toBeGreaterThanOrEqual(baseline - 8);

  // shrink much further (260px total): the reply + trailing UI now fill more than the
  // shrunken screen below the user turn, so the needed spacer reaches 0 and max scroll
  // legitimately passes the anchor. What must NOT happen is the stale-spacer blank:
  // at max scroll the end link sits at the bottom of the visible area (FB-1 bounds),
  // not a stale-spacer height above it (or scrolled out of view entirely).
  await page.setViewportSize({ width: 1280, height: 540 });
  await expect.poll(async () => (await spacerInfo()).height, { timeout: 10_000 }).toBeLessThanOrEqual(80); // new standard keeps bottom-bar reserve in the measured spacer
  const endLink = page.getByRole("button", { name: "会話を終える" });
  await main.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await page.waitForTimeout(300);
  const endBox = (await endLink.boundingBox())!;
  const mainBox540 = (await main.boundingBox())!;
  expect(endBox.y).toBeGreaterThanOrEqual(mainBox540.y - 2);
  expect(endBox.y + endBox.height).toBeLessThanOrEqual(mainBox540.y + mainBox540.height + 2);
  expect(mainBox540.y + mainBox540.height - (endBox.y + endBox.height)).toBeLessThanOrEqual(160);
  const roomAtEnd = await main.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
  expect(roomAtEnd).toBeLessThanOrEqual(4);

  // the re-measurement converges: the height is stable across a quiet window (no observer loop)
  const h1 = (await spacerInfo()).height;
  await page.waitForTimeout(700);
  const h2 = (await spacerInfo()).height;
  expect(h2).toBe(h1);
  expect(roErrors).toEqual([]);

  // back to the tall window (the spacer grows back), then type a multi-line draft:
  // ChatInput grows locally (no parent re-render) and main shrinks — same re-measurement path.
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect.poll(async () => (await spacerInfo()).height, { timeout: 10_000 }).toBeGreaterThanOrEqual(spacerH0 - 40);
  const spacerH1 = (await spacerInfo()).height;
  await input.fill(Array.from({ length: 10 }, (_, i) => `下書き${i + 1}行目（架空）`).join("\n"));
  await expect.poll(async () => (await spacerInfo()).height, { timeout: 10_000 }).toBeLessThanOrEqual(spacerH1 - 20);
  await main.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await page.waitForTimeout(300);
  const afterDraft = await overshoot();
  expect(afterDraft).toBeLessThanOrEqual(baseline + 8);
  expect(afterDraft).toBeGreaterThanOrEqual(baseline - 8);
  expect(roErrors).toEqual([]);
});
