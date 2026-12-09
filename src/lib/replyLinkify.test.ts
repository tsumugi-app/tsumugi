// AI応答のリンク化（表示専用）の検証。http/https の裸URLとMarkdownリンクだけが
// リンクになり、危険なスキーム・コード内・既存リンク内側はリンク化されず、
// 日本語の句読点や括弧が隣接してもURLに取り込まれないこと。保存データには触れない。
import test from "node:test";
import assert from "node:assert/strict";

import { splitReplyText, type ReplyTextSegment } from "./replyLinkify";

const links = (segments: ReplyTextSegment[]) => segments.filter((s) => s.kind === "link");
const hrefs = (text: string) => links(splitReplyText(text)).map((s) => (s.kind === "link" ? s.href : ""));
/** セグメントを戻すと（リンクはその表示テキストで）元の文字列と一致すること。 */
const roundTrip = (text: string) =>
  splitReplyText(text)
    .map((s) => s.text)
    .join("");

test("裸のURLが1つのリンクになる（前後の文はテキストのまま）", () => {
  const segments = splitReplyText("詳しくはこちら https://example.com/page を見てね");
  assert.deepEqual(segments, [
    { kind: "text", text: "詳しくはこちら " },
    { kind: "link", text: "https://example.com/page", href: "https://example.com/page" },
    { kind: "text", text: " を見てね" },
  ]);
});

test("URLがなければテキストのみ", () => {
  assert.deepEqual(splitReplyText("ただの文章です"), [{ kind: "text", text: "ただの文章です" }]);
  assert.deepEqual(splitReplyText(""), []);
});

test("クエリ・トラッキングパラメータは欠かさずリンク先に残る", () => {
  const url = "https://example.com/article?utm_source=search&utm_medium=cpc&id=123#frag";
  assert.deepEqual(hrefs(`出典: ${url}`), [url]);
});

test("既存のMarkdownリンクは二重リンク化されず、ラベルが表示テキストになる", () => {
  const segments = splitReplyText("[公式サイト](https://example.com/top) を参照");
  assert.deepEqual(segments, [
    { kind: "link", text: "公式サイト", href: "https://example.com/top" },
    { kind: "text", text: " を参照" },
  ]);
});

test("Markdownリンクのラベル内のURLも二重リンク化されない", () => {
  const segments = splitReplyText("[https://a.example.com](https://b.example.com)");
  assert.deepEqual(segments, [
    { kind: "link", text: "https://a.example.com", href: "https://b.example.com" },
  ]);
});

test("Markdownリンクの宛先が括弧を含んでも正しく読む", () => {
  assert.deepEqual(hrefs("[wiki](https://example.com/a_(b))"), ["https://example.com/a_(b)"]);
});

test("危険なスキームはリンクにならない（裸・Markdown宛先とも）", () => {
  for (const text of [
    "javascript:alert(1)",
    "data:text/html;base64,PHNjcmlwdD4=",
    "file:///etc/passwd",
    "[click](javascript:alert(1))",
    "[click](data:text/html,hi)",
    "<javascript:alert(1)>",
  ]) {
    assert.deepEqual(links(splitReplyText(text)), [], text);
    assert.equal(roundTrip(text), text, text);
  }
});

test("インラインコード内のURLはリンクにならない", () => {
  const text = "コマンドは `curl https://example.com` です";
  assert.deepEqual(links(splitReplyText(text)), []);
  assert.equal(roundTrip(text), text);
});

test("コードフェンス内のURLはリンクにならない", () => {
  const text = "例:\n```\nfetch('https://example.com/api')\n```\n以上";
  assert.deepEqual(links(splitReplyText(text)), []);
  assert.equal(roundTrip(text), text);
});

test("フェンス内の ``` は閉じフェンスにならず、フェンス後のURLはリンクになる", () => {
  const text = "```\nconst ticks = \"```\";\nconst u = 'https://inside.example.com';\n```\n後 https://after.example.com";
  assert.deepEqual(hrefs(text), ["https://after.example.com"]);
  assert.equal(roundTrip(text), text);
});

test("4つの開きフェンスは3つの列では閉じない", () => {
  const text = "````\n```\nhttps://inside.example.com\n````\n後 https://after.example.com";
  assert.deepEqual(hrefs(text), ["https://after.example.com"]);
  assert.equal(roundTrip(text), text);
});

test("閉じられないフェンスは末尾までコードとして扱う", () => {
  const text = "```\nhttps://inside.example.com";
  assert.deepEqual(links(splitReplyText(text)), []);
  assert.equal(roundTrip(text), text);
});

test("日本語の句読点・括弧がURLに隣接しても取り込まれない", () => {
  assert.deepEqual(hrefs("見てhttps://example.com/a。次"), ["https://example.com/a"]);
  assert.deepEqual(hrefs("（https://example.com/a）"), ["https://example.com/a"]);
  assert.deepEqual(hrefs("参考：https://example.com/a、以上です"), ["https://example.com/a"]);
  assert.deepEqual(hrefs("「https://example.com/a」"), ["https://example.com/a"]);
  assert.deepEqual(hrefs("https://example.com/aです"), ["https://example.com/a"]);
});

test("英語の句読点・括弧も取り込まれないが、対応の取れた括弧は残る", () => {
  assert.deepEqual(hrefs("see https://example.com/a."), ["https://example.com/a"]);
  assert.deepEqual(hrefs("(https://example.com/a)"), ["https://example.com/a"]);
  assert.deepEqual(hrefs("https://example.com/a_(b)"), ["https://example.com/a_(b)"]);
});

test("山括弧オートリンク <https://...> がリンクになる", () => {
  assert.deepEqual(splitReplyText("<https://example.com/x>"), [
    { kind: "link", text: "https://example.com/x", href: "https://example.com/x" },
  ]);
});

test("複数のURLがそれぞれリンクになる", () => {
  assert.deepEqual(hrefs("https://a.example.com と https://b.example.com/path"), [
    "https://a.example.com",
    "https://b.example.com/path",
  ]);
});

test("http（httpsでない）もリンクになる", () => {
  assert.deepEqual(hrefs("http://example.com/old"), ["http://example.com/old"]);
});

test("どの入力でもセグメントの表示テキストを繋ぐと元に戻る（Markdownリンク以外）", () => {
  for (const text of [
    "前 https://example.com/a?x=1&y=2 後",
    "`https://code.example.com` と https://bare.example.com。",
    "```\nhttps://fence.example.com\n```\nhttps://after.example.com",
    "URLなしの文章（括弧）だけ。",
    "https://example.com/a_(b)）と日本語",
  ]) {
    assert.equal(roundTrip(text), text, text);
  }
});
