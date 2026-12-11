import { test } from "node:test";
import assert from "node:assert/strict";
import { detectLinkFailureReport } from "./needsWebSearch";
import {
  buildLinkFailureSceneSection,
  detectLinkFailureScene,
  extractPresentedUrls,
} from "./linkFailureScene";

const AI_WITH_URL = "こちらです。\n[店舗ページ](https://example.jp/shop/?id=42)";

test("detector: explicit defect forms fire", () => {
  for (const text of ["押したら404が出た", "リンク切れてるみたい", "画面が真っ白のまま進まない", "別のページに飛んじゃう", "サイトにアクセスできない"]) {
    assert.equal(detectLinkFailureReport(text, AI_WITH_URL), true, text);
  }
});

test("detector: everyday sentences do not fire", () => {
  for (const text of ["明日は仕事で行けない", "その映画、もう見れないんだ", "日曜はその店開かないよ", "ドアが開かない", "404円だった", "リンク切れてないよ、開けた"]) {
    assert.equal(detectLinkFailureReport(text, AI_WITH_URL), false, text);
  }
});

test("detector: cafe shapes and reference-rescued ambiguous forms fire", () => {
  for (const text of ["リンクでないよ", "飛べない", "いや、いけない", "URL開けない", "そのページ見れない"]) {
    assert.equal(detectLinkFailureReport(text, AI_WITH_URL), true, text);
  }
  assert.equal(detectLinkFailureReport("飛べない", "URLなしの返答"), false);
});

test("scene: failure report builds block with presented URLs; normal turn adds zero", () => {
  const prior = [
    { role: "user" as const, content: "カフェある？" },
    { role: "ai" as const, content: AI_WITH_URL },
  ];
  const section = buildLinkFailureSceneSection("飛べない", prior, true);
  assert.match(section, /リンク失敗の報告/);
  assert.match(section, /https:\/\/example\.jp\/shop\/\?id=42/);
  assert.match(section, /Web検索が使えるか: 使える/);
  assert.equal(buildLinkFailureSceneSection("今日は疲れた", prior, true), "");
  assert.equal(buildLinkFailureSceneSection("開けたよ、ありがとう", prior, true), "");
});

test("scene: cause question continues only after a failure report", () => {
  const prior = [
    { role: "user" as const, content: "カフェある？" },
    { role: "ai" as const, content: AI_WITH_URL },
    { role: "user" as const, content: "飛べない" },
    { role: "ai" as const, content: "すみません、こちらです https://example.jp/shops/" },
  ];
  assert.equal(detectLinkFailureScene("何がダメだったの？", prior)?.phase, "cause-question");
  const noFailure = [
    { role: "user" as const, content: "カフェある？" },
    { role: "ai" as const, content: AI_WITH_URL },
  ];
  assert.equal(detectLinkFailureScene("何がダメだったの？", noFailure), null);
});

test("extractPresentedUrls dedupes by normalisation", () => {
  const urls = extractPresentedUrls(
    "[a](https://example.jp/shop/?utm_source=x&id=1) と https://example.jp/shop/?id=1 と https://example.jp/other/"
  );
  assert.equal(urls.length, 2);
});
