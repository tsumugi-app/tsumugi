/* eslint-disable @typescript-eslint/no-explicit-any */
// Design unification (owner decision 2026-12-30): the wa design (light
// paper + mincho) is the standard with no flag; ?theme=wa is the same
// design and the previous design stays behind ?theme=old. Appearance only.
// The AI is never called: /api/* are fictional stand-ins.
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
    await dbm.putConversationWithOutbox({ id: "wa-theme-conv-0001", persona: "companion", entryType: "conversation", status: "captured", startedAt: T, endedAt: T, createdAt: T, updatedAt: T, turns: [{ role: "user", content: "昨日の散歩の話（架空）", timestamp: T }, { role: "ai", content: "そうでしたか。", timestamp: T }], memoryObjectIds: [], metadata: meta });
    const T2 = new Date(Date.now() - 2 * 86_400_000).toISOString();
    await dbm.putConversationWithOutbox({ id: "wa-theme-diary-0001", persona: "companion", entryType: "diary", status: "captured", startedAt: T2, endedAt: T2, createdAt: T2, updatedAt: T2, turns: [{ role: "user", content: "一昨日の日記の言葉（架空）", timestamp: T2 }, { role: "ai", content: "そうでしたか。", timestamp: T2 }], memoryObjectIds: [], realtimeDiary: { date: T2.slice(0, 10), text: "一昨日の日記の言葉（架空）", writtenAt: T2 }, metadata: { ...meta, id: "meta-wa-theme-diary" } });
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

// Centres of the unified sub-screen bottom bar items (home / calendar / ×),
// measured inside the given root so overlays underneath do not confuse it.
async function barCentres(page: Page, root: string, items: string[]) {
  return page.evaluate(
    ([rootSel, sels]) => {
      const scope = document.querySelector(rootSel as string)!;
      return (sels as string[]).map((sel) => {
        const r = scope.querySelector(sel)!.getBoundingClientRect();
        return r.left + r.width / 2;
      });
    },
    [root, items] as const,
  );
}

function expectEqualSpacing(centres: number[]) {
  const spacing = centres[1] - centres[0];
  expect(spacing).toBeGreaterThan(60);
  for (let i = 2; i < centres.length; i++) {
    expect(Math.abs(centres[i] - centres[i - 1] - spacing)).toBeLessThanOrEqual(2);
  }
}

test("wa theme: flag on restyles home (title, entries, rules, nav) even in dark mode", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.clock.setFixedTime(new Date("2026-12-29T10:00:00+09:00"));
  await seed(page);
  await fakeApi(page);
  await page.goto(`${BASE}/?theme=wa`);
  await expect(page.locator(".wa-launch-name")).toBeVisible();
  // logo letters mid grey, i dot a green leaf; ruby unchanged (owner 2027-01-02)
  expect(await page.locator(".wa-launch-name").evaluate((el) => getComputedStyle(el).color)).toBe("rgb(107, 107, 107)");
  expect(await page.locator(".wa-launch-name .wa-logo-dot path").getAttribute("fill")).toBe("#2e7d32");
  expect(await page.locator(".wa-launch-kana").evaluate((el) => getComputedStyle(el).color)).toBe("rgb(160, 140, 98)");
  // about: big tagline, confirmed copy shown in full (2027-01-01 rewrite)
  await page.getByRole("button", { name: "Tsumugiについて" }).click();
  const about = page.getByTestId("about-panel");
  await expect(about).toBeVisible();
  const tagline = about.locator(".wa-about-tagline");
  await expect(tagline).toHaveText("もう一人の自分と、話せる。");
  expect(await tagline.evaluate((el) => getComputedStyle(el).fontSize)).toBe("22px");
  await expect(about.getByText(/日常の出来事や気持ち、相談を自由に話せます。過去の話から関係する記憶を取り出して、経緯や変化を踏まえて返します。/)).toBeVisible();
  await expect(about.getByText("マイルール", { exact: true })).toBeVisible();
  await expect(about.getByText("あなたについて", { exact: true })).toBeVisible();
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
  await expect(title).toContainText("つ む ぎ");
  await expect(title.locator(".wa-home-name")).toHaveAttribute("aria-label", "tsumugi");
  await expect(title.locator(".wa-home-name")).toContainText("tsumugı");
  expect(await title.locator(".wa-logo-dot path").getAttribute("fill")).toBe("#2e7d32");
  // logo letters mid grey, ruby keeps its gold, small and close (owner 2027-01-02 / 2026-12-30)
  expect(await title.locator(".wa-home-name").evaluate((el) => getComputedStyle(el).color)).toBe("rgb(107, 107, 107)");
  expect(await title.locator(".wa-home-kana").evaluate((el) => getComputedStyle(el).color)).toBe("rgb(160, 140, 98)");
  expect(await title.locator(".wa-home-kana").evaluate((el) => getComputedStyle(el).fontSize)).toBe("10px");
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
  const diary = page.getByRole("button", { name: /いまいま日記を始める|今日の続きを書く/ });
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
  await expect(page.getByText("マイルール", { exact: true })).toBeVisible();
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
  // settings is a gear line icon, not a sun (owner 2026-12-29), at the
  // same 21px / 1.5 stroke as the other nav icons
  const gear = nav.locator(".wa-settings-gear");
  await expect(gear).toBeVisible();
  const gearBox = (await gear.boundingBox())!;
  expect(Math.round(gearBox.width)).toBe(21);
  expect(Math.round(gearBox.height)).toBe(21);
  expect(await gear.evaluate((el) => getComputedStyle(el).strokeWidth)).toBe("1.5px");
  expect(await gear.locator("path").getAttribute("d")).toContain("19.4 15");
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
  // talk screen: the unified sub bar (home / calendar / ×) in three
  // equal columns, no current-place title in the bar (owner 2026-12-29:
  // 下に話すっていらない); import/settings stay hidden. The calendar is
  // reachable mid-conversation and the half-typed input and the
  // conversation survive the round trip (overlay, not a page change)
  await talk.click();
  await expect(page.locator(".wa-chat-title")).toBeVisible();
  await expect(page.locator(".wa-fade-overlay")).toBeHidden();
  const subNav = page.getByRole("navigation", { name: "メインナビゲーション" });
  await expect(subNav.locator(".wa-subnav-title")).toBeHidden();
  await expect(subNav.getByText("ホーム")).toBeVisible();
  await expect(subNav.getByText("カレンダー")).toBeVisible();
  await expect(subNav.getByText("取り込む")).toBeHidden();
  expectEqualSpacing(
    await barCentres(page, ".wa-nav-sub", [".wa-nav-home-item", ".wa-nav-calendar-item", ".wa-sub-close"]),
  );
  const chatInput = page.getByPlaceholder("思っていることを、そのまま");
  await expect(chatInput).toBeVisible();
  await chatInput.fill("入力途中の架空の下書き");
  await subNav.getByRole("button", { name: "これまでの記憶を見る" }).click();
  await expect(page.locator(".wa-cal-title")).toContainText("カレンダー");
  await page.getByTestId("panel-close").click();
  await expect(chatInput).toHaveValue("入力途中の架空の下書き");
  await page.getByTestId("conversation-close").click();
  await expect(page.getByText("今日は、どうする？")).toBeVisible();

  // drawer is the demo item list, not stacked premise/rules/schedule;
  // each row navigates to its own page (owner 2026-12-29)
  await page.getByTestId("home-menu-button").click();
  const drawer = page.locator(".wa-drawer");
  await expect(drawer).toBeVisible();
  for (const label of ["あなたについて", "マイルール", "予定"]) {
    await expect(drawer.getByRole("button", { name: new RegExp(label) })).toBeVisible();
  }
  await expect(page.getByText("あなたについて・マイルール・予定")).toHaveCount(0);
  // settings / calendar live on the bottom bar, not in the drawer (owner 2027-01-01)
  await expect(drawer.getByRole("button", { name: /カレンダー/ })).toHaveCount(0);
  await expect(drawer.getByRole("button", { name: /設定/ })).toHaveCount(0);
  // premise page: short description, full text behind 詳しく, no pill button
  await drawer.getByRole("button", { name: /あなたについて/ }).click();
  await expect(page.locator(".wa-menu-page-title")).toHaveText("あなたについて");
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
  await page.locator(".wa-drawer").getByRole("button", { name: /マイルール/ }).click();
  await expect(page.locator(".wa-menu-page-title")).toHaveText("マイルール");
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
  // settings has the same unified bar: calendar over it, × returns
  await expect(settings.locator(".wa-subnav-title")).toBeHidden();
  expectEqualSpacing(
    await barCentres(page, ".wa-panel-settings .wa-subnav", [".wa-subnav-home", ".wa-subnav-calendar", ".wa-subnav-close"]),
  );
  await settings.getByTestId("panel-calendar").click();
  await expect(page.locator(".wa-cal-title")).toContainText("カレンダー");
  await page.locator(".wa-panel-calendar").getByTestId("panel-close").click();
  await expect(settings).toBeVisible();
  await settings.getByTestId("panel-close").click();
  await expect(page.getByText("今日は、どうする？")).toBeVisible();

  // note screen: the same unified bar (owner 2026-12-29: 書き留めるにも
  // カレンダー欲しい). The calendar opens over the note, so the
  // half-written text is still there after the round trip
  await note.click();
  const noteEditor = page.getByTestId("note-editor");
  await expect(noteEditor).toBeVisible();
  await expect(page.locator(".wa-panel-note .wa-subnav-title")).toBeHidden();
  await expect(page.locator(".wa-panel-note .wa-subnav").getByText("ホーム")).toBeVisible();
  await expect(page.locator(".wa-panel-note .wa-subnav").getByText("カレンダー")).toBeVisible();
  expectEqualSpacing(
    await barCentres(page, ".wa-panel-note .wa-subnav", [".wa-subnav-home", ".wa-subnav-calendar", ".wa-subnav-close"]),
  );
  await noteEditor.fill("書きかけの架空のメモ");
  await page.locator(".wa-panel-note").getByTestId("panel-calendar").click();
  await expect(page.locator(".wa-cal-title")).toContainText("カレンダー");
  // opened before the 800ms autosave: the save is flushed first, so the
  // just-written note is already in the calendar (PR #200 review)
  await expect(page.locator(".wa-panel-calendar").getByText("書きかけの架空のメモ")).toBeVisible();
  await page.locator(".wa-panel-calendar").getByTestId("panel-close").click();
  await expect(noteEditor).toHaveValue("書きかけの架空のメモ");
  await page.getByTestId("panel-home").click();
  await expect(page.getByText("今日は、どうする？")).toBeVisible();

  // diary screen: the same unified bar, calendar round trip keeps the draft
  await diary.click();
  await expect(page.locator(".wa-chat-title")).toHaveText("いまいま日記");
  await expect(subNav.locator(".wa-subnav-title")).toBeHidden();
  await expect(subNav.getByText("カレンダー")).toBeVisible();
  expectEqualSpacing(
    await barCentres(page, ".wa-nav-sub", [".wa-nav-home-item", ".wa-nav-calendar-item", ".wa-sub-close"]),
  );
  const diaryInput = page.locator("footer textarea");
  await diaryInput.fill("書きかけの架空の日記");
  await subNav.getByRole("button", { name: "これまでの記憶を見る" }).click();
  await expect(page.locator(".wa-cal-title")).toContainText("カレンダー");
  await page.locator(".wa-panel-calendar").getByTestId("panel-close").click();
  await expect(diaryInput).toHaveValue("書きかけの架空の日記");
  await page.getByTestId("conversation-close").click();
  await expect(page.getByText("今日は、どうする？")).toBeVisible();
});

test("wa theme: ?theme=old keeps the previous design (dark stays dark)", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 });
  await page.emulateMedia({ colorScheme: "dark" });
  await seed(page);
  await fakeApi(page);
  await page.goto(`${BASE}/?theme=old`);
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
  // with ?theme=old the home menu stays the stacked premise/rules/schedule
  await page.getByTestId("home-menu-button").click();
  await expect(page.getByText("あなたについて・マイルール・予定").first()).toBeVisible();
  await expect(page.locator(".wa-drawer")).toHaveCount(0);
  // with ?theme=old the calendar search keeps the four kind chips
  await page.getByTestId("panel-close").click();
  await page.getByRole("button", { name: "これまでの記憶を見る" }).click();
  const plainChips = page.locator(".wa-cal-chip");
  await expect(plainChips).toHaveCount(4);
  await expect(plainChips.nth(3)).toHaveText("いまいま日記");
  await expect(page.locator(".wa-chip-dot").first()).toBeHidden();
  await page.getByTestId("panel-close").click();
  // with ?theme=old settings keeps the full explanations unfolded
  await expect(page.locator(".wa-settings-gear")).toBeHidden();
  await page.getByRole("button", { name: "設定" }).click();
  await expect(page.getByTestId("panel-calendar")).toBeHidden();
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
  await expect(page.getByPlaceholder("記録を検索")).toBeVisible();
  // kind chips under the search pill, not a legend (owner 2026-12-29):
  // 話す／書き留める／日記 as filter buttons, each with its dot colour
  const chips = page.locator(".wa-cal-chip");
  await expect(chips).toHaveCount(3);
  await expect(chips.nth(0)).toHaveText("話す");
  await expect(chips.nth(1)).toHaveText("書き留める");
  await expect(chips.nth(2)).toHaveText("日記");
  await expect(page.locator(".wa-cal-legend")).toHaveCount(0);
  const chipDots = await chips.evaluateAll((els) =>
    els.map((el) => getComputedStyle(el.querySelector(".wa-chip-dot")!).backgroundColor),
  );
  expect(chipDots).toEqual(["rgb(66, 84, 58)", "rgb(92, 92, 92)", "rgb(92, 92, 92)"]);
  // compact calendar (owner 2026-12-29: 読みにくいのは、読むために表示
  // されている部分が狭いから): the grid / search / chips / month head
  // give their height to the record area below, and the frame's scroll
  // viewport ends above the sub-nav bar so history does not show through
  // its blur. Day cells are 34px tall — record height first.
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
  expect(calGeometry.dayHeight).toBeLessThanOrEqual(36);
  expect(calGeometry.dayHeight).toBeGreaterThanOrEqual(34);
  expect(calGeometry.scrollHeight).toBeGreaterThanOrEqual(320);
  expect(calGeometry.frameBottom).toBeLessThanOrEqual(calGeometry.barTop + 1);
  expect(calGeometry.scrollBottom).toBeLessThanOrEqual(calGeometry.barTop + 1);

  // the selected day's dot keeps its colour (owner 2026-12-29: 当日の印が
  // 出ない — selected dots were paper-coloured and vanished on paper)
  await page.evaluate(() => {
    [...document.querySelectorAll("button")]
      .find((b) => b.querySelector("span")?.textContent === "28" && b.querySelector(".wa-dot-talk"))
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

  // 28th (selected): conversation -> deep-green talk dot stays visible, no sumi dot
  await expect.poll(async () => (await dots("28"))?.talk?.backgroundColor).toBe("rgb(66, 84, 58)");
  expect((await dots("28"))?.note).toBeNull();
  await page.evaluate(() => {
    [...document.querySelectorAll("button")]
      .find((b) => b.querySelector("span")?.textContent === "20" && b.querySelector(".wa-dot-talk"))
      ?.click();
  });
  // 29th: note only -> sumi dot, talk dot hidden (not green)
  await expect.poll(async () => (await dots("29"))?.note?.backgroundColor).toBe("rgb(92, 92, 92)");
  expect((await dots("29"))?.talk?.display).toBe("none");
  // 20th: no record -> no visible dot at all
  const empty = await dots("20");
  expect(empty?.talk?.display).toBe("none");
  expect(empty?.note).toBeNull();

  // the chips filter by kind with the existing search (owner 2026-12-29):
  // 書き留める alone finds only the note, 日記 alone finds the realtime
  // diary (grouped), 話す alone finds only the conversation
  const results = page.getByTestId("history-search-result");
  await page.getByTestId("history-search-kind-note").click();
  await expect(page.getByTestId("history-search-kind-note")).toHaveAttribute("aria-pressed", "true");
  await expect(results).toHaveCount(1);
  await expect(results.first()).toContainText("今日のメモ");
  await page.getByTestId("history-search-kind-note").click();
  await page.getByTestId("history-search-kind-diary").click();
  await expect(page.getByTestId("history-search-kind-diary")).toHaveAttribute("aria-pressed", "true");
  await expect(results).toHaveCount(1);
  await expect(results.first()).toContainText("一昨日の日記の言葉");
  await page.getByTestId("history-search-kind-diary").click();
  await page.getByTestId("history-search-kind-conversation").click();
  await expect(results).toHaveCount(1);
  await expect(results.first()).toContainText("昨日の散歩の話");
  await page.getByTestId("history-search-kind-conversation").click();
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
  // region above the bar (the compact calendar may now fit without the
  // frame scrolling at all; either way nothing is crushed or clipped)
  await page.setViewportSize({ width: 360, height: 640 });
  const nav = page.getByRole("navigation", { name: "メインナビゲーション" });
  await nav.getByRole("button", { name: "これまでの記憶を見る" }).click();
  await expect(page.locator(".wa-cal-title")).toContainText("カレンダー");
  const calGeometry = await page.evaluate(() => {
    const frame = document.querySelector(".wa-cal-frame")!;
    const scroll = document.querySelector("[data-testid='history-day-scroll']")!;
    const before = {
      dayHeight: scroll.getBoundingClientRect().height,
    };
    frame.scrollTop = frame.scrollHeight;
    const bar = document.querySelector(".wa-panel-calendar .wa-subnav")!.getBoundingClientRect();
    return { ...before, dayBottom: scroll.getBoundingClientRect().bottom, barTop: bar.top };
  });
  expect(calGeometry.dayHeight).toBeGreaterThanOrEqual(160);
  expect(calGeometry.dayBottom).toBeLessThanOrEqual(calGeometry.barTop + 1);
});

test("wa theme: reflection card hierarchy, note paper without ruled lines, toggle knob centred", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 });
  await page.clock.setFixedTime(new Date("2026-12-29T10:00:00+09:00"));
  await seed(page);
  // fictional AI: one reply, one diary-type memory, one reflection
  await page.route("**/api/**", async (route) => {
    const url = route.request().url();
    if (url.includes("/api/chat")) {
      await route.fulfill({ status: 200, contentType: "text/plain; charset=utf-8", body: "架空の返答です。落ち着いた夜ですね。" });
    } else if (url.includes("/api/capture")) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          memories: [{
            topicDecision: "newTopic",
            summary: "細かな買い物をした一日で、落ち着いた（架空）",
            content: "細かな買い物をした一日だった（架空）。",
            keywords: ["買い物"],
            types: ["diary", "event", "emotion"],
            confidence: 0.9,
          }],
        }),
      });
    } else if (url.includes("/api/reflect")) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          title: "落ち着いた一日（架空）",
          reflection: "細かな買い物をした。落ち着いた一日だった（架空）。",
        }),
      });
    } else {
      await route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
    }
  });
  await page.goto(`${BASE}/?theme=wa`);
  await expect(page.locator(".wa-launch-name")).toBeVisible();
  await page.locator(".wa-launch-tap").click();
  await expect(page.getByText("今日は、どうする？")).toBeVisible();

  // note: paper card without the ruled lines (owner 2026-12-29: 横線
  // いらない), and the 記憶する knob centred on its 50x30 track in both
  // states (owner: トグルボタンもズレてる)
  await page.getByRole("button", { name: /^書き留める/ }).click();
  const editor = page.getByTestId("note-editor");
  await expect(editor).toBeVisible();
  expect(await editor.evaluate((el) => getComputedStyle(el).backgroundImage)).toBe("none");
  expect(
    await page.locator(".wa-note-card").evaluate((el) => getComputedStyle(el).backgroundColor),
  ).not.toBe("rgba(0, 0, 0, 0)");
  const toggleGeometry = (testId: string) =>
    page.getByTestId(testId).evaluate((el) => {
      const track = el.getBoundingClientRect();
      const knob = el.querySelector("span")!.getBoundingClientRect();
      return {
        checked: el.getAttribute("aria-checked"),
        trackWidth: track.width,
        trackHeight: track.height,
        knobWidth: knob.width,
        centreDy: Math.abs(track.top + track.height / 2 - (knob.top + knob.height / 2)),
        leftInset: knob.left - track.left,
        rightInset: track.right - knob.right,
      };
    });
  const on = await toggleGeometry("note-memorize-switch");
  expect(on.checked).toBe("true");
  expect(on.trackWidth).toBe(50);
  expect(on.trackHeight).toBe(30);
  expect(on.knobWidth).toBe(24);
  expect(on.centreDy).toBeLessThanOrEqual(0.5);
  expect(Math.abs(on.rightInset - 3)).toBeLessThanOrEqual(0.5);
  await page.getByTestId("note-memorize-switch").click();
  await expect(page.getByTestId("note-memorize-switch")).toHaveAttribute("aria-checked", "false");
  // the knob slides (transition); wait for it to settle at the left inset
  await expect
    .poll(async () => Math.abs((await toggleGeometry("note-memorize-switch")).leftInset - 3))
    .toBeLessThanOrEqual(0.5);
  const off = await toggleGeometry("note-memorize-switch");
  expect(off.centreDy).toBeLessThanOrEqual(0.5);
  await page.getByTestId("note-memorize-switch").click();
  await expect(page.getByTestId("note-memorize-switch")).toHaveAttribute("aria-checked", "true");
  await editor.fill("今日のメモ（架空）");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-save").click();
  await expect(editor).toHaveValue("");
  await page.getByTestId("panel-home").click();
  await expect(page.getByText("今日は、どうする？")).toBeVisible();

  // the same switch in the calendar's note detail is centred too
  const nav = page.getByRole("navigation", { name: "メインナビゲーション" });
  await nav.getByRole("button", { name: "これまでの記憶を見る" }).click();
  await expect(page.locator(".wa-cal-title")).toContainText("カレンダー");
  await page.getByTestId("history-note-card").filter({ hasText: "今日のメモ" }).first().click();
  await expect(page.getByTestId("history-note-memorize-switch")).toBeVisible();
  const historyToggle = await toggleGeometry("history-note-memorize-switch");
  expect(historyToggle.trackWidth).toBe(50);
  expect(historyToggle.knobWidth).toBe(24);
  expect(historyToggle.centreDy).toBeLessThanOrEqual(0.5);
  expect(Math.abs(historyToggle.rightInset - 3)).toBeLessThanOrEqual(0.5);
  await page.goto(`${BASE}/?theme=wa`);
  await expect(page.locator(".wa-launch-name")).toBeVisible();
  await page.locator(".wa-launch-tap").click();
  await expect(page.getByText("今日は、どうする？")).toBeVisible();

  // reflection card: white paper card, heading / body / learned / tags /
  // detail each at their own weight (owner 2026-12-29: 見えにくい)
  await page.getByRole("button", { name: /^話す/ }).click();
  await page.getByPlaceholder("思っていることを、そのまま").fill("今日は細かな買い物をした（架空）");
  await page.locator("footer").getByRole("button", { name: "送る" }).click();
  await expect(page.getByText("架空の返答です。落ち着いた夜ですね。")).toBeVisible();
  await page.getByRole("button", { name: "会話を終える" }).click();
  const card = page.locator(".wa-reflection-card");
  await expect(card).toBeVisible({ timeout: 30_000 });
  await expect(card.locator(".wa-reflection-heading")).toHaveText("振り返り");
  await expect(card.locator(".wa-reflection-body")).toContainText("落ち着いた一日だった（架空）");
  await expect(card.locator(".wa-reflection-learned-heading")).toHaveText("覚えた内容");
  await expect(card.locator(".wa-reflection-tag").first()).toHaveText("日記");
  await expect(card.locator(".wa-reflection-detail")).toHaveText("詳細を見る");
  const cardStyle = await card.evaluate((el) => {
    const cs = getComputedStyle(el);
    const read = (sel: string) => {
      const s = getComputedStyle(el.querySelector(sel)!);
      return {
        fontSize: s.fontSize,
        fontWeight: s.fontWeight,
        color: s.color,
        borderTopWidth: s.borderTopWidth,
        backgroundColor: s.backgroundColor,
      };
    };
    return {
      backgroundColor: cs.backgroundColor,
      borderTopWidth: cs.borderTopWidth,
      paddingTop: cs.paddingTop,
      heading: read(".wa-reflection-heading"),
      body: read(".wa-reflection-body"),
      learned: read(".wa-reflection-learned-heading"),
      tag: read(".wa-reflection-tag"),
      detail: read(".wa-reflection-detail"),
    };
  });
  // the card stands off the paper background instead of dissolving in it
  expect(cardStyle.backgroundColor).toBe("rgba(255, 255, 255, 0.85)");
  expect(cardStyle.borderTopWidth).toBe("1px");
  expect(cardStyle.paddingTop).toBe("20px");
  expect(cardStyle.heading).toMatchObject({ fontSize: "12px", fontWeight: "600", color: "rgb(138, 118, 72)" });
  expect(cardStyle.body).toMatchObject({ fontSize: "14.5px", color: "rgb(46, 42, 36)" });
  expect(cardStyle.learned).toMatchObject({ fontSize: "12px", fontWeight: "600", borderTopWidth: "1px" });
  expect(cardStyle.tag.backgroundColor).toBe("rgba(250, 246, 238, 0.9)");
  expect(cardStyle.detail.color).toBe("rgb(66, 84, 58)");
});

test("wa theme: editing another note from the calendar over an open draft switches the editor, and the menu path does not cover it (PR #200 review)", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 });
  await page.clock.setFixedTime(new Date("2026-12-29T10:00:00+09:00"));
  await seed(page);
  await fakeApi(page);
  await page.goto(`${BASE}/?theme=wa`);
  await page.locator(".wa-launch-tap").click();
  await expect(page.getByText("今日は、どうする？")).toBeVisible();

  // a saved note to edit later
  await page.getByRole("button", { name: /^書き留める/ }).click();
  const editor = page.getByTestId("note-editor");
  await expect(editor).toBeVisible();
  await editor.fill("保存済みの架空メモ甲");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-save").click();
  await expect(editor).toHaveValue("");
  await page.getByTestId("panel-home").click();
  await expect(page.getByText("今日は、どうする？")).toBeVisible();

  // open a fresh draft, then go to the calendar over it and edit the saved
  // note: the editor must switch to that note (not keep the draft, which
  // would save the edit into the wrong record), and the draft must survive
  // as its own record
  await page.getByRole("button", { name: /^書き留める/ }).click();
  await expect(editor).toBeVisible();
  await editor.fill("書きかけの架空の下書き乙");
  await page.locator(".wa-panel-note").getByTestId("panel-calendar").click();
  await expect(page.locator(".wa-cal-title")).toContainText("カレンダー");
  await page.getByTestId("history-note-card").filter({ hasText: "保存済みの架空メモ甲" }).first().click();
  await expect(page.getByTestId("history-note-detail")).toBeVisible();
  await page.getByTestId("history-note-edit").click();
  await expect(editor).toHaveValue("保存済みの架空メモ甲");
  await editor.fill("保存済みの架空メモ甲・編集済み");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-close").click();
  await expect(page.getByTestId("history-note-detail")).toContainText("保存済みの架空メモ甲・編集済み");
  // × steps back one level: detail -> calendar list -> closed
  await page.locator(".wa-panel-calendar").getByTestId("panel-close").click();
  await expect(page.getByTestId("history-note-detail")).toHaveCount(0);
  await page.locator(".wa-panel-calendar").getByTestId("panel-close").click();
  await expect(page.locator(".wa-panel-calendar")).toHaveCount(0);
  await expect(page.getByText("今日は、どうする？")).toBeVisible();
  const contents = await page.evaluate(async () => {
    const db: IDBDatabase = await new Promise((res, rej) => { const r = indexedDB.open("tsumugi"); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const all: any[] = await new Promise((res, rej) => { const q = db.transaction("sources", "readonly").objectStore("sources").getAll(); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
    db.close();
    return all.map((s) => s.content as string);
  });
  expect(contents).toContain("保存済みの架空メモ甲・編集済み");
  expect(contents).toContain("書きかけの架空の下書き乙");
  expect(contents).not.toContain("書きかけの架空の下書き乙・編集済み");

  // menu -> calendar -> edit: the menu must not cover the editor
  await page.getByTestId("home-menu-button").click();
  await page.locator(".wa-drawer").getByRole("button", { name: /カレンダー/ }).click();
  await expect(page.locator(".wa-cal-title")).toContainText("カレンダー");
  await page.getByTestId("history-note-card").filter({ hasText: "書きかけの架空の下書き乙" }).first().click();
  await expect(page.getByTestId("history-note-detail")).toBeVisible();
  await page.getByTestId("history-note-edit").click();
  await expect(editor).toHaveValue("書きかけの架空の下書き乙");
  const editorCentreCovered = await editor.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !(top && (top === el || el.contains(top)));
  });
  expect(editorCentreCovered).toBe(false);
  await editor.click();
  await editor.pressSequentially("・追記");
  await expect(editor).toHaveValue("書きかけの架空の下書き乙・追記");
});


async function confirmNoteDelete(page: Page) {
  await expect(page.getByTestId("note-delete-confirm")).toBeVisible();
  const checkbox = page.getByTestId("note-delete-dialog").locator('input[type="checkbox"]');
  if (await checkbox.count()) await checkbox.check();
  await page.getByTestId("note-delete-confirm").click();
  await page.getByTestId("note-delete-close").click();
}

test("wa theme: emptying a note then editing another from the calendar asks before deleting (PR #200 review)", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 });
  await page.clock.setFixedTime(new Date("2026-12-29T10:00:00+09:00"));
  await seed(page);
  await fakeApi(page);
  await page.goto(`${BASE}/?theme=wa`);
  await page.locator(".wa-launch-tap").click();
  await expect(page.getByText("今日は、どうする？")).toBeVisible();

  // a saved note to edit later
  const editor = page.getByTestId("note-editor");
  await page.getByRole("button", { name: /^書き留める/ }).click();
  await expect(editor).toBeVisible();
  await editor.fill("残す架空メモ丁");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-save").click();
  await expect(editor).toHaveValue("");
  await page.getByTestId("panel-home").click();
  await expect(page.getByText("今日は、どうする？")).toBeVisible();

  // write a note (autosaved), empty it, then open the calendar over it and
  // edit the saved note: the delete confirmation must appear instead of
  // silently switching (which would keep the emptied body and send it to
  // memory capture)
  await page.getByRole("button", { name: /^書き留める/ }).click();
  await expect(editor).toBeVisible();
  await editor.fill("消す予定の架空メモ丙");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await editor.fill("");
  await page.locator(".wa-panel-note").getByTestId("panel-calendar").click();
  await expect(page.locator(".wa-cal-title")).toContainText("カレンダー");
  await page.getByTestId("history-note-card").filter({ hasText: "残す架空メモ丁" }).first().click();
  await expect(page.getByTestId("history-note-detail")).toBeVisible();
  await page.getByTestId("history-note-edit").click();
  await expect(page.getByRole("button", { name: "編集を続ける" })).toBeVisible();
  await expect(editor).toHaveValue("");
  await page.getByRole("button", { name: "編集を続ける" }).click();
  await expect(editor).toHaveValue("");

  // closing asks again; deleting removes the emptied body for good
  await page.getByTestId("note-close").click();
  await confirmNoteDelete(page);
  // back on the calendar, still on the other note's detail
  await expect(page.getByTestId("history-note-detail")).toBeVisible();
  await page.getByTestId("history-note-edit").click();
  await expect(editor).toHaveValue("残す架空メモ丁");
  const contents = await page.evaluate(async () => {
    const db: IDBDatabase = await new Promise((res, rej) => { const r = indexedDB.open("tsumugi"); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const all: any[] = await new Promise((res, rej) => { const q = db.transaction("sources", "readonly").objectStore("sources").getAll(); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
    db.close();
    return all.map((s) => s.content as string);
  });
  expect(contents).toContain("残す架空メモ丁");
  expect(contents).not.toContain("消す予定の架空メモ丙");
});

test("wa theme: confirming deletion of an emptied note resumes switching to the other note (PR #200 review)", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 });
  await page.clock.setFixedTime(new Date("2026-12-29T10:00:00+09:00"));
  await seed(page);
  await fakeApi(page);
  await page.goto(`${BASE}/?theme=wa`);
  await page.locator(".wa-launch-tap").click();
  await expect(page.getByText("今日は、どうする？")).toBeVisible();

  const editor = page.getByTestId("note-editor");
  await page.getByRole("button", { name: /^書き留める/ }).click();
  await expect(editor).toBeVisible();
  await editor.fill("残す架空メモ戊");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await page.getByTestId("note-save").click();
  await expect(editor).toHaveValue("");
  await page.getByTestId("panel-home").click();
  await expect(page.getByText("今日は、どうする？")).toBeVisible();

  await page.getByRole("button", { name: /^書き留める/ }).click();
  await expect(editor).toBeVisible();
  await editor.fill("消す予定の架空メモ己");
  await expect(page.getByTestId("note-save-status")).toHaveText("保存済み");
  await editor.fill("");
  await page.locator(".wa-panel-note").getByTestId("panel-calendar").click();
  await expect(page.locator(".wa-cal-title")).toContainText("カレンダー");
  await page.getByTestId("history-note-card").filter({ hasText: "残す架空メモ戊" }).first().click();
  await expect(page.getByTestId("history-note-detail")).toBeVisible();
  await page.getByTestId("history-note-edit").click();
  await confirmNoteDelete(page);
  // deletion confirmed: the pending switch resumes to the other note
  await expect(editor).toHaveValue("残す架空メモ戊");
  const contents = await page.evaluate(async () => {
    const db: IDBDatabase = await new Promise((res, rej) => { const r = indexedDB.open("tsumugi"); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const all: any[] = await new Promise((res, rej) => { const q = db.transaction("sources", "readonly").objectStore("sources").getAll(); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
    db.close();
    return all.map((s) => s.content as string);
  });
  expect(contents).toContain("残す架空メモ戊");
  expect(contents).not.toContain("消す予定の架空メモ己");
});

test("wa theme: no flag is the new design, and PC widens the column with three entries in a row", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.clock.setFixedTime(new Date("2026-12-30T10:00:00+09:00"));
  await seed(page);
  await fakeApi(page);
  await page.goto(BASE);
  await expect(page.locator(".wa-launch-name")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe("wa");
  await page.getByRole("button", { name: "タップして始める" }).click();
  await expect(page.getByText("今日は、どうする？")).toBeVisible();
  await expect(page.getByTestId("wa-home-title")).toBeVisible();
  // PC: 640px column (not the phone 480px), entries in one row of three
  const mainWidth = await page.locator(".wa-main").evaluate((el) => el.getBoundingClientRect().width);
  expect(mainWidth).toBeGreaterThan(600);
  expect(mainWidth).toBeLessThanOrEqual(640);
  const talkBox = (await page.getByRole("button", { name: /^話す/ }).boundingBox())!;
  const noteBox = (await page.getByRole("button", { name: /^書き留める/ }).boundingBox())!;
  const diaryBox = (await page.getByRole("button", { name: /いまいま日記を始める|今日の続きを書く/ }).boundingBox())!;
  expect(Math.abs(talkBox.y - noteBox.y)).toBeLessThanOrEqual(2);
  expect(Math.abs(talkBox.y - diaryBox.y)).toBeLessThanOrEqual(2);
  expect(noteBox.x).toBeGreaterThan(talkBox.x + talkBox.width);
  expect(diaryBox.x).toBeGreaterThan(noteBox.x + noteBox.width);
});

test("wa theme: no old logo on talk/diary at PC width, drawer head uses the new logo", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.clock.setFixedTime(new Date("2027-01-01T10:00:00+09:00"));
  await seed(page);
  await fakeApi(page);
  await page.goto(BASE);
  await page.getByRole("button", { name: "タップして始める" }).click();
  await expect(page.getByText("今日は、どうする？")).toBeVisible();

  // drawer head: new logo (grey lowercase, green leaf i dot), not capital Tsumugi
  await page.getByRole("button", { name: "あなたについて・マイルール・これからの予定を見る" }).click();
  const drawerName = page.locator(".wa-drawer-name");
  await expect(drawerName).toBeVisible();
  await expect(drawerName).toHaveAttribute("aria-label", "tsumugi");
  await expect(drawerName).toContainText("tsumugı");
  expect(await drawerName.evaluate((el) => getComputedStyle(el).color)).toBe("rgb(107, 107, 107)");
  expect(await drawerName.locator(".wa-logo-dot path").getAttribute("fill")).toBe("#2e7d32");
  await page.mouse.click(100, 450);
  await expect(drawerName).toHaveCount(0);

  // talk screen at PC width: screen title only, the old script logo is gone
  await page.getByRole("button", { name: /^話す/ }).click();
  await expect(page.locator(".wa-chat-title")).toHaveText("話す");
  await expect(page.locator('img[src="/logo.svg"]')).toBeHidden();
  await page.getByTestId("conversation-close").click();
  await expect(page.getByText("今日は、どうする？")).toBeVisible();

  // imaima diary screen: same, title only
  await page.getByRole("button", { name: /いまいま日記を始める|今日の続きを書く/ }).click();
  await expect(page.locator(".wa-chat-title")).toHaveText("いまいま日記");
  await expect(page.locator('img[src="/logo.svg"]')).toBeHidden();

  // ?theme=old keeps the previous design, old logo included
  await page.goto(`${BASE}/?theme=old`);
  await page.getByRole("button", { name: "tsumugiを開く" }).click();
  await page.getByRole("button", { name: /^話す/ }).click();
  await expect(page.locator('img[src="/logo.svg"]').first()).toBeVisible();
});
