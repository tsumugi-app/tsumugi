/* eslint-disable @typescript-eslint/no-explicit-any */
// Design trial theme (owner decision 2026-12-29): ?theme=wa restyles the app
// as light paper + mincho for the owner's device only; without the flag the
// current design is unchanged, and removing the flag is the whole rollback.
// Appearance only. The AI is never called: /api/* are fictional stand-ins.
import { test, expect, type Page } from "@playwright/test";
import path from "node:path";

const BASE = "http://localhost:3100";
const bundle = path.join(__dirname, ".build/harness.js");

test.use({ timezoneId: "Asia/Tokyo" });

async function seed(page: Page) {
  await page.goto(`${BASE}/data`);
  await page.addScriptTag({ path: bundle });
  await page.evaluate(async () => {
    const { dbm, bootstrap } = (window as any).D; const root = await navigator.storage.getDirectory();
    const T = new Date(Date.now() - 86_400_000).toISOString();
    const meta = { id: "meta-wa-theme-conv", source: "ai-capture", sourceType: "chat", schemaVersion: "0.1", createdAt: T, updatedAt: T };
    await dbm.saveVaultHandle(root); await dbm.markVaultEpochCommitted(0); await dbm.markVaultWorldJournalMigrated();
    await dbm.putConversationWithOutbox({ id: "wa-theme-conv-0001", persona: "companion", status: "captured", startedAt: T, endedAt: T, createdAt: T, updatedAt: T, turns: [{ role: "user", content: "昨日の散歩の話（架空）", timestamp: T }, { role: "ai", content: "そうでしたか。", timestamp: T }], memoryObjectIds: [], metadata: meta });
    await bootstrap.runSaveFoundationBootstrap({ root });
    const identity = await dbm.getVaultIdentityRecord();
    if (!identity?.vaultId) throw new Error("vault identity was not created by bootstrap");
    const rules = [0, 1, 2].map((i) => ({
      id: `wa-rule-${i + 1}`,
      kind: i === 0 ? "daily" : "scene",
      ...(i === 0 ? { lastDoneDate: "2026-12-29" } : {}),
      title: `架空のルール${i + 1}番目`,
      instruction: i === 0
        ? "架空のルール1番目の指示"
        : "架空の長い指示文です。".repeat(16),
      triggerTerms: [],
      quote: `架空のルール${i + 1}番目をルール化して`,
      createdAt: T,
      updatedAt: T,
      enabled: i !== 2,
      status: "active",
      schemaVersion: 1,
    }));
    await dbm.updatePreferenceRulesRaw(identity.vaultId, () => ({
      value: JSON.stringify({ version: 1, rules }),
      result: undefined,
    }));
  });
}

async function fakeApi(page: Page) {
  await page.route("**/api/**", async (route) => {
    await route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
  });
}

test("wa theme: flag on restyles home (title, entries, rules, nav) even in dark mode", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.clock.setFixedTime(new Date("2026-12-29T10:00:00+09:00"));
  await seed(page);
  await fakeApi(page);
  await page.goto(`${BASE}/?theme=wa`);
  await expect(page.locator(".wa-launch-name")).toBeVisible();
  // about: big tagline, item rows, long text folded but beta limits visible
  // (owner 2026-12-29: 強弱つけて見やすく)
  await page.getByRole("button", { name: "Tsumugiについて" }).click();
  const about = page.getByTestId("about-panel");
  await expect(about).toBeVisible();
  const tagline = about.locator(".wa-about-tagline");
  await expect(tagline).toHaveText("もう一人の自分と、話せる。");
  expect(await tagline.evaluate((el) => getComputedStyle(el).fontSize)).toBe("22px");
  await expect(about.getByText("日常の出来事や気持ち、相談を自由に話せます。過去の話から関係する記憶を取り出して返します。")).toBeVisible();
  const talkFull = about.locator("p", { hasText: /区切らずに画面を閉じると/ }).first();
  await expect(talkFull).toBeHidden();
  await expect(about.getByText(/累計50ターン・14日間までです/).first()).toBeVisible();
  await expect(about.getByText("データはあなたのもの")).toBeVisible();
  await page.getByTestId("panel-close").click();
  await expect(page.locator(".wa-launch-name")).toBeVisible();
  // the start prompt is a real button: keyboard users can focus and press
  // Enter on it (the logo button is hidden in wa; PR #196 review)
  const launchTap = page.getByRole("button", { name: "タップして始める" });
  await expect(launchTap).toBeVisible();
  await launchTap.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByText("今日は、どうする？")).toBeVisible();

  // name at the top left with the date; the centred logo is gone
  const title = page.getByTestId("wa-home-title");
  await expect(title).toBeVisible();
  await expect(title).toContainText("つむぎ");
  await expect(title).toContainText("Tsumugi");
  await expect(title).toContainText("2026年12月29日");
  const titleBox = (await title.boundingBox())!;
  expect(titleBox.x).toBeLessThan(60);

  // light paper even though the OS is dark; mincho stack on the body
  const bodyBg = await page.evaluate(() => getComputedStyle(document.body).backgroundImage);
  expect(bodyBg).toContain("linear-gradient");
  // the mincho stack must reach the actual text, not just a CSS variable:
  // body and a button both compute to it (PR #194 review)
  const bodyFont = await page.evaluate(() => getComputedStyle(document.body).fontFamily);
  expect(bodyFont).toContain("Mincho");
  expect(await page.getByRole("button", { name: /^話す/ }).evaluate((el) => getComputedStyle(el).fontFamily)).toContain("Mincho");

  // entries: 話す deep green + 書き留める sumi side by side, diary full width below
  const talk = page.getByRole("button", { name: /^話す/ });
  const note = page.getByRole("button", { name: /^書き留める/ });
  const diary = page.getByRole("button", { name: /リアルタイム日記を始める|今日の続きを書く/ });
  expect(await talk.evaluate((el) => getComputedStyle(el).backgroundImage)).toContain("103, 121, 90");
  expect(await note.evaluate((el) => getComputedStyle(el).backgroundImage)).toContain("122, 122, 122");
  const talkBox = (await talk.boundingBox())!;
  const noteBox = (await note.boundingBox())!;
  const diaryBox = (await diary.boundingBox())!;
  expect(Math.abs(talkBox.y - noteBox.y)).toBeLessThanOrEqual(2);
  expect(diaryBox.y).toBeGreaterThan(talkBox.y + talkBox.height - 2);
  expect(diaryBox.width).toBeGreaterThan(talkBox.width + noteBox.width - 20);
  // demo structure, not a recolour: single 480px column starting at the top,
  // entry cards at least 104px tall with sub-lines, 19px question
  expect(talkBox.height).toBeGreaterThanOrEqual(104);
  expect(talkBox.x).toBeGreaterThanOrEqual(20);
  expect(talkBox.x).toBeLessThanOrEqual(28);
  await expect(talk).toContainText("思っていることを、");
  await expect(note).toContainText("返事はいらない、");
  const question = page.getByText("今日は、どうする？");
  expect(await question.evaluate((el) => getComputedStyle(el).fontSize)).toBe("19px");
  const questionBox = (await question.boundingBox())!;
  expect(questionBox.y).toBeLessThan(320); // top-aligned, no vertical centring (premise question above)

  // rules: heading shown, done rule greyed only (no label), still pressable
  await expect(page.getByText("ルール", { exact: true })).toBeVisible();
  const ruleButtons = page.getByTestId("preference-rule-buttons").getByRole("button");
  await expect(ruleButtons).toHaveCount(2);
  await expect(ruleButtons.nth(0)).not.toContainText("今日済み");
  expect(await ruleButtons.nth(0).evaluate((el) => getComputedStyle(el).opacity)).toBe("0.42");
  // rule cards: full-width vertical list with dot, sub-line and chevron
  const ruleBox0 = (await ruleButtons.nth(0).boundingBox())!;
  const ruleBox1 = (await ruleButtons.nth(1).boundingBox())!;
  expect(ruleBox0.width).toBeGreaterThan(320);
  expect(ruleBox1.y).toBeGreaterThan(ruleBox0.y + ruleBox0.height);
  await expect(ruleButtons.nth(0)).toContainText("架空のルール1番目の指示");
  await expect(ruleButtons.nth(0)).toContainText("›");
  // a long instruction stays a one-line ellipsis inside its card; the generic
  // span.wa-only visibility rule must not leave the subtitle inline (PR #195)
  const longSub = ruleButtons.nth(1).locator(".wa-rule-sub");
  const subStyle = await longSub.evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      display: cs.display,
      overflow: cs.overflow,
      textOverflow: cs.textOverflow,
      whiteSpace: cs.whiteSpace,
      clientWidth: el.clientWidth,
      scrollWidth: el.scrollWidth,
    };
  });
  expect(subStyle).toMatchObject({
    display: "block",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  });
  expect(subStyle.scrollWidth).toBeGreaterThan(subStyle.clientWidth);
  const subBox = (await longSub.boundingBox())!;
  const chevronBox = (await ruleButtons.nth(1).locator(".wa-rule-chevron").boundingBox())!;
  expect(subBox.x + subBox.width).toBeLessThanOrEqual(chevronBox.x);
  expect(subBox.x + subBox.width).toBeLessThanOrEqual(ruleBox1.x + ruleBox1.width);
  await expect(page.getByRole("button", { name: "カレンダーを見る" })).toBeVisible();

  // bottom nav: calendar + quiet import labels; about reachable from home
  const nav = page.getByRole("navigation", { name: "メインナビゲーション" });
  await expect(nav.getByText("ホーム")).toBeVisible();
  await expect(nav.getByText("カレンダー")).toBeVisible();
  await expect(nav.getByText("取り込む")).toBeVisible();
  await expect(nav.locator(".wa-nav-label", { hasText: "設定" })).toBeVisible();
  // bottom bar flush with the viewport bottom, four equal items
  const navBox = (await nav.boundingBox())!;
  expect(Math.abs(navBox.y + navBox.height - 780)).toBeLessThanOrEqual(2);
  expect(navBox.width).toBeGreaterThanOrEqual(388);
  const navItems = nav.getByRole("button");
  await expect(navItems).toHaveCount(4);
  // import ＋ is drawn centred in its circle (pseudo-elements), not the
  // off-centre fullwidth glyph; same 21px box as the other nav icons
  const plus = nav.locator(".wa-import-plus");
  const plusBox = (await plus.boundingBox())!;
  expect(Math.round(plusBox.width)).toBe(21);
  expect(Math.round(plusBox.height)).toBe(21);
  const plusStyle = await plus.evaluate((el) => ({
    fontSize: getComputedStyle(el).fontSize,
    before: getComputedStyle(el, "::before").content,
    after: getComputedStyle(el, "::after").content,
  }));
  expect(plusStyle.fontSize).toBe("0px");
  expect(plusStyle.before).not.toBe("none");
  expect(plusStyle.after).not.toBe("none");
  // About lives only on the launch screen (demo); home has no about link
  await expect(page.getByTestId("about-open-home-wa")).toHaveCount(0);
  // talk screen: sub bar (home / 話す / ×), no calendar/import/settings items
  await talk.click();
  await expect(page.locator(".wa-chat-title")).toBeVisible();
  await expect(page.locator(".wa-fade-overlay")).toBeHidden();
  const subNav = page.getByRole("navigation", { name: "メインナビゲーション" });
  await expect(subNav.locator(".wa-subnav-title")).toHaveText("話す");
  await expect(subNav.getByText("カレンダー")).toBeHidden();
  await expect(page.getByPlaceholder("思っていることを、そのまま")).toBeVisible();
  await page.getByTestId("conversation-close").click();
  await expect(page.getByText("今日は、どうする？")).toBeVisible();

  // drawer is the demo item list, not stacked premise/rules/schedule;
  // each row navigates to its own page (owner 2026-12-29)
  await page.getByTestId("home-menu-button").click();
  const drawer = page.locator(".wa-drawer");
  await expect(drawer).toBeVisible();
  for (const label of ["前提と意思", "ルール", "予定", "カレンダー", "設定"]) {
    await expect(drawer.getByRole("button", { name: new RegExp(label) })).toBeVisible();
  }
  await expect(page.getByText("前提・ルール・予定")).toHaveCount(0);
  // premise page: short description, full text behind 詳しく, no pill button
  await drawer.getByRole("button", { name: /前提と意思/ }).click();
  await expect(page.locator(".wa-menu-page-title")).toHaveText("前提と意思");
  await expect(page.locator(".wa-premise-desc > p")).toBeVisible();
  await expect(page.getByText("詳しく")).toBeVisible();
  await expect(page.getByRole("button", { name: "反映しない", exact: true })).toHaveCount(0);
  await page.getByTestId("panel-close").click();
  await expect(page.getByText("今日は、どうする？")).toBeVisible();
  // schedule page: rows only page
  await page.getByTestId("home-menu-button").click();
  await page.locator(".wa-drawer").getByRole("button", { name: /予定/ }).click();
  await expect(page.locator(".wa-menu-page-title")).toHaveText("予定");
  await page.getByTestId("panel-close").click();
  // rules row opens the management page: a stopped rule is absent from the
  // home launch buttons, so stop / resume / delete must stay reachable here
  // (PR #197 review)
  await page.getByTestId("home-menu-button").click();
  await page.locator(".wa-drawer").getByRole("button", { name: /ルール/ }).click();
  await expect(page.locator(".wa-menu-page-title")).toHaveText("ルール");
  await expect(page.getByText("架空のルール3番目停止中")).toBeVisible();
  await expect(page.getByText("停止中")).toBeVisible();
  await expect(page.getByRole("button", { name: "再開する" })).toBeVisible();
  await expect(page.getByRole("button", { name: "止める" })).toHaveCount(2);
  await expect(page.getByRole("button", { name: "消す" })).toHaveCount(3);
  await page.getByTestId("panel-close").click();
  await expect(page.getByText("今日は、どうする？")).toBeVisible();

  // settings: heading + hairline rows, no per-item cards (owner 2026-12-29:
  // 一つ一つ囲まなくてもいい / データの下の文章は囲みいらない). 保存先・
  // 最新の状態・詳細な管理 are rows of one group; long text is folded.
  await nav.getByRole("button", { name: "設定" }).click();
  const settings = page.locator(".wa-panel-settings");
  await expect(settings).toBeVisible();
  await expect(settings.getByText("自分のAPIキーを使いたい場合のみ設定してください。").first()).toBeVisible();
  const rowStyle = (text: string) =>
    settings.evaluate((root, t) => {
      const el = [...root.querySelectorAll("section > div")].find((d) => d.textContent?.includes(t));
      if (!el) return null;
      const cs = getComputedStyle(el);
      return { backgroundColor: cs.backgroundColor, borderRadius: cs.borderRadius, borderBottomWidth: cs.borderBottomWidth };
    }, text);
  // 保存先・最新の状態 are hairline rows; 詳細な管理 closes the group
  // (last row, no hairline under it). None of them is a card.
  for (const [label, border] of [["保存先：", "1px"], ["最新の状態です", "1px"], ["詳細な管理", "0px"]] as const) {
    expect(await rowStyle(label)).toEqual({
      backgroundColor: "rgba(0, 0, 0, 0)",
      borderRadius: "0px",
      borderBottomWidth: border,
    });
  }
  await expect(settings.getByRole("button", { name: "確認する", exact: true })).toBeVisible();
  await expect(settings.getByRole("button", { name: /詳細な管理/ })).toBeVisible();
  // データ explanation: unboxed short text, full text behind 詳しく
  const dataDesc = settings.locator(".wa-settings-desc", { hasText: "会話と記憶は、この端末の中だけに保存され" });
  await dataDesc.scrollIntoViewIfNeeded();
  await expect(dataDesc).toBeVisible();
  expect(await dataDesc.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe("rgba(0, 0, 0, 0)");
  const dataFull = settings.locator("p", { hasText: /端末をなくしたり/ }).first();
  await expect(dataFull).toBeHidden();
  await dataDesc.getByText("詳しく").click();
  await expect(dataFull).toBeVisible();
  // backup / restore / danger exits stay reachable
  await expect(settings.getByRole("button", { name: "バックアップを作成" })).toBeVisible();
  await expect(settings.getByRole("button", { name: "控えファイルを選ぶ" })).toBeVisible();
  await expect(settings.getByRole("button", { name: "削除する…" })).toBeVisible();
});

test("wa theme: without the flag the current design is unchanged (dark stays dark)", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 });
  await page.emulateMedia({ colorScheme: "dark" });
  await seed(page);
  await fakeApi(page);
  await page.goto(BASE);
  await page.getByRole("button", { name: "tsumugiを開く" }).click();
  await expect(page.getByText("今日は、どうする？")).toBeVisible();
  await expect(page.getByTestId("wa-home-title")).toBeHidden();
  await expect(page.getByTestId("about-open-home-wa")).toHaveCount(0);
  await expect(page.getByText("思っていることを、")).toBeHidden();
  await expect(page.getByRole("button", { name: "カレンダーを見る" })).toBeHidden();
  const talk = page.getByRole("button", { name: "話す", exact: true });
  expect(await talk.evaluate((el) => getComputedStyle(el).backgroundImage)).toBe("none");
  const bg = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--background").trim());
  expect(bg).toBe("#1b1815");
  // without the flag the home menu stays the stacked premise/rules/schedule
  await page.getByTestId("home-menu-button").click();
  await expect(page.getByText("前提・ルール・予定").first()).toBeVisible();
  await expect(page.locator(".wa-drawer")).toHaveCount(0);
  // without the flag settings keeps the full explanations unfolded
  await page.getByTestId("panel-close").click();
  await page.getByRole("button", { name: "設定" }).click();
  await expect(page.locator("p", { hasText: /端末をなくしたり/ }).last()).toBeVisible();
  await expect(page.getByText(/会話と記憶は、この端末の中だけに保存され/)).toBeHidden();
});

test("wa theme: calendar dots only where records are (talk green, note-only sumi, empty none)", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 });
  await page.clock.setFixedTime(new Date("2026-12-29T10:00:00+09:00"));
  await seed(page); // conversation on 2026-12-28
  await fakeApi(page);
  await page.goto(`${BASE}/?theme=wa`);
  await expect(page.locator(".wa-launch-name")).toBeVisible();
  await page.locator(".wa-launch-tap").click();
  await expect(page.getByText("今日は、どうする？")).toBeVisible();

  // a note today (2026-12-29), no conversation today
  await page.getByRole("button", { name: /^書き留める/ }).click();
  await page.getByTestId("note-editor").fill("今日のメモ（架空）");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-save").click();
  await expect(page.getByTestId("note-editor")).toHaveValue("");
  await page.getByTestId("panel-home").click();
  await expect(page.getByText("今日は、どうする？")).toBeVisible();

  const nav = page.getByRole("navigation", { name: "メインナビゲーション" });
  await nav.getByRole("button", { name: "これまでの記憶を見る" }).click();
  await expect(page.locator(".wa-cal-title")).toContainText("カレンダー");
  await expect(page.locator(".wa-cal-chips")).toBeHidden();
  await expect(page.getByPlaceholder("記録を検索")).toBeVisible();
  // compact calendar (owner 2026-12-29): the grid no longer takes most of
  // the screen, the history below gets a wide visible region, and the
  // frame's scroll viewport ends above the sub-nav bar so history does
  // not show through its blur (day cells stay a 44px tap target)
  const calGeometry = await page.evaluate(() => {
    const frame = document.querySelector(".wa-cal-frame")!;
    const scroll = document.querySelector("[data-testid='history-day-scroll']")!;
    const bar = document.querySelector(".wa-panel-calendar .wa-subnav")!;
    const day = document.querySelector(".wa-cal-day")!;
    return {
      frameBottom: frame.getBoundingClientRect().bottom,
      scrollBottom: scroll.getBoundingClientRect().bottom,
      scrollHeight: scroll.getBoundingClientRect().height,
      barTop: bar.getBoundingClientRect().top,
      dayHeight: day.getBoundingClientRect().height,
    };
  });
  expect(calGeometry.dayHeight).toBeLessThanOrEqual(46);
  expect(calGeometry.dayHeight).toBeGreaterThanOrEqual(44);
  expect(calGeometry.scrollHeight).toBeGreaterThanOrEqual(220);
  expect(calGeometry.frameBottom).toBeLessThanOrEqual(calGeometry.barTop + 1);
  expect(calGeometry.scrollBottom).toBeLessThanOrEqual(calGeometry.barTop + 1);

  // move selection off today so the 29th shows its unselected dot colours
  await page.evaluate(() => {
    [...document.querySelectorAll("button")]
      .find((b) => b.querySelector("span")?.textContent === "20" && b.querySelector(".wa-dot-talk"))
      ?.click();
  });

  const dots = (day: string) =>
    page.evaluate((d) => {
      const btn = [...document.querySelectorAll("button")].find(
        (b) => b.querySelector("span")?.textContent === d && b.querySelector(".wa-dot-talk"),
      );
      if (!btn) return null;
      const read = (sel: string) => {
        const el = btn.querySelector(sel);
        if (!el) return null;
        const cs = getComputedStyle(el);
        return { display: cs.display, backgroundColor: cs.backgroundColor };
      };
      return { talk: read(".wa-dot-talk"), note: read(".wa-dot-note") };
    }, day);

  // 28th: conversation -> deep-green talk dot, no sumi dot
  await expect.poll(async () => (await dots("28"))?.talk?.backgroundColor).toBe("rgb(66, 84, 58)");
  expect((await dots("28"))?.note).toBeNull();
  // 29th: note only -> sumi dot, talk dot hidden (not green)
  await expect.poll(async () => (await dots("29"))?.note?.backgroundColor).toBe("rgb(92, 92, 92)");
  expect((await dots("29"))?.talk?.display).toBe("none");
  // 20th: no record -> no visible dot at all
  const empty = await dots("20");
  expect(empty?.talk?.display).toBe("none");
  expect(empty?.note).toBeNull();
});

test("wa theme: short screens scroll as a whole instead of crushing content (PR #196)", async ({ page }) => {
  // 320x568: launch content and the 300px note editor + foot stay reachable
  await page.setViewportSize({ width: 320, height: 568 });
  await page.clock.setFixedTime(new Date("2026-08-29T10:00:00+09:00"));
  await seed(page);
  await fakeApi(page);
  await page.goto(`${BASE}/?theme=wa`);
  await expect(page.locator(".wa-launch-name")).toBeVisible();
  const launchTap = page.getByRole("button", { name: "タップして始める" });
  await launchTap.scrollIntoViewIfNeeded();
  await expect(launchTap).toBeVisible();
  await launchTap.click();
  await expect(page.getByText("今日は、どうする？")).toBeVisible();

  await page.getByRole("button", { name: /^書き留める/ }).click();
  const editor = page.getByTestId("note-editor");
  await expect(editor).toBeVisible();
  expect((await editor.boundingBox())!.height).toBeGreaterThanOrEqual(300);
  const noteGeometry = await page.evaluate(() => {
    const inner = document.querySelector(".wa-note-inner")!;
    inner.scrollTop = inner.scrollHeight;
    const save = document.querySelector("[data-testid='note-save']")!.getBoundingClientRect();
    const bar = document.querySelector(".wa-panel-note .wa-subnav")!.getBoundingClientRect();
    return { scrollable: inner.scrollHeight > inner.clientHeight, saveBottom: save.bottom, barTop: bar.top };
  });
  expect(noteGeometry.scrollable).toBe(true);
  expect(noteGeometry.saveBottom).toBeLessThanOrEqual(noteGeometry.barTop + 1);
  await page.getByTestId("panel-home").click();
  await expect(page.getByText("今日は、どうする？")).toBeVisible();

  // 360x640 with a six-week month (2026-08): the day detail keeps a visible
  // region and the whole calendar frame scrolls to it
  await page.setViewportSize({ width: 360, height: 640 });
  const nav = page.getByRole("navigation", { name: "メインナビゲーション" });
  await nav.getByRole("button", { name: "これまでの記憶を見る" }).click();
  await expect(page.locator(".wa-cal-title")).toContainText("カレンダー");
  const calGeometry = await page.evaluate(() => {
    const frame = document.querySelector(".wa-cal-frame")!;
    const scroll = document.querySelector("[data-testid='history-day-scroll']")!;
    const before = {
      dayHeight: scroll.getBoundingClientRect().height,
      scrollable: frame.scrollHeight > frame.clientHeight,
    };
    frame.scrollTop = frame.scrollHeight;
    const bar = document.querySelector(".wa-panel-calendar .wa-subnav")!.getBoundingClientRect();
    return { ...before, dayBottom: scroll.getBoundingClientRect().bottom, barTop: bar.top };
  });
  expect(calGeometry.dayHeight).toBeGreaterThanOrEqual(160);
  expect(calGeometry.scrollable).toBe(true);
  expect(calGeometry.dayBottom).toBeLessThanOrEqual(calGeometry.barTop + 1);
});
