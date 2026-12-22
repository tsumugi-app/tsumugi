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

// ---- 太字と表（オーナー決定 2026-12-22、表示専用の最小Markdown対応） ----

import { parseReplyBlocks } from "./replyLinkify";

test("太字 **...** が bold セグメントになる（前後の文はそのまま）", () => {
  assert.deepEqual(splitReplyText("前回からは **−0.5 kg**。目標まであと少し"), [
    { kind: "text", text: "前回からは " },
    { kind: "text", text: "−0.5 kg", bold: true },
    { kind: "text", text: "。目標まであと少し" },
  ]);
});

test("***...*** も太字になる", () => {
  assert.deepEqual(splitReplyText("***大事***だね"), [
    { kind: "text", text: "大事", bold: true },
    { kind: "text", text: "だね" },
  ]);
});

test("太字の中のリンクもリンクのまま太字になる", () => {
  assert.deepEqual(splitReplyText("**[公式](https://example.com)** を見て"), [
    { kind: "link", text: "公式", href: "https://example.com", bold: true },
    { kind: "text", text: " を見て" },
  ]);
  assert.deepEqual(splitReplyText("[**公式**](https://example.com)"), [
    { kind: "link", text: "公式", href: "https://example.com", bold: true },
  ]);
});

test("閉じのない ** や空白に接する ** は記号のまま", () => {
  for (const text of ["これは **閉じていない", "2 ** 3 は冪乗", "** 空白から始まる**", "単独の * アスタリスク"]) {
    assert.deepEqual(splitReplyText(text), [{ kind: "text", text }], text);
  }
});

test("段落を跨いだ ** 同士は太字にならない", () => {
  const text = "**開いたまま\n\n次の段落で閉じる**";
  assert.deepEqual(splitReplyText(text), [{ kind: "text", text }]);
});

test("コード内・フェンス内の ** は太字にならない", () => {
  for (const text of ["`**not bold**`", "```\n**not bold**\n```"]) {
    assert.deepEqual(splitReplyText(text), [{ kind: "text", text }], text);
  }
});

test("太字の中のインラインコードにある ** で太字が途中で閉じない", () => {
  // Codex P2（PR #158）: コード内の ** を閉じと誤認すると、後段のコード内URLが
  // リンク化されてしまう
  const text = "**Use `**` for bold and `https://example.com` for a URL**";
  assert.deepEqual(splitReplyText(text), [
    { kind: "text", text: "Use `**` for bold and `https://example.com` for a URL", bold: true },
  ]);
});

test("体重推移の表がブロックとして切り出される（配置指定・セル内太字込み）", () => {
  const text = [
    "うん。並べるね。",
    "",
    "| 時期 | 体重 | スタートから |",
    "|---|---:|---:|",
    "| 2026年5月末（スタート） | 84.5 kg | — |",
    "| 2026年12月22日 | 73.7 kg | **−10.8 kg** |",
    "",
    "前回からは **−0.5 kg**。",
  ].join("\n");
  const blocks = parseReplyBlocks(text);
  assert.equal(blocks.length, 3);
  assert.deepEqual(blocks[0], { kind: "text", text: "うん。並べるね。\n" });
  assert.deepEqual(blocks[1], {
    kind: "table",
    header: ["時期", "体重", "スタートから"],
    aligns: [null, "right", "right"],
    rows: [
      ["2026年5月末（スタート）", "84.5 kg", "—"],
      ["2026年12月22日", "73.7 kg", "**−10.8 kg**"],
    ],
  });
  assert.deepEqual(blocks[2], { kind: "text", text: "\n前回からは **−0.5 kg**。" });
  // セル内の太字はインライン分解で効く
  const table = blocks[1];
  if (table.kind === "table") {
    assert.deepEqual(splitReplyText(table.rows[1][2]), [{ kind: "text", text: "−10.8 kg", bold: true }]);
  }
});

test("配置指定（左・中央・右・なし）を解釈する", () => {
  const blocks = parseReplyBlocks("| a | b | c | d |\n|:--|:-:|--:|---|\n| 1 | 2 | 3 | 4 |");
  assert.deepEqual(blocks, [
    { kind: "table", header: ["a", "b", "c", "d"], aligns: ["left", "center", "right", null], rows: [["1", "2", "3", "4"]] },
  ]);
});

test("行頭・行末のパイプ省略、列数の不足・超過、セル内の \\| に対応する", () => {
  const blocks = parseReplyBlocks("a | b\n--- | ---\n1 |\n2 | x \\| y | 余分");
  assert.deepEqual(blocks, [
    { kind: "table", header: ["a", "b"], aligns: [null, null], rows: [["1", ""], ["2", "x | y"]] },
  ]);
});

test("表らしくない | を含む通常文は表にならない", () => {
  for (const text of [
    "選択肢は A | B | C のどれかだね",
    "| これは | 表のつもり |\nでも区切り行がない",
    "| a | b |\n|---|", // 列数が合わない区切り行
    "---\n水平線のつもり",
  ]) {
    assert.deepEqual(parseReplyBlocks(text), [{ kind: "text", text }], text);
  }
});

test("ストリーミング途中（区切り行が未完成）は通常テキストのまま", () => {
  for (const text of ["| 時期 | 体重 |\n|---", "| 時期 | 体重 |", "| 時期 | 体重 |\n|---|:"]) {
    assert.deepEqual(parseReplyBlocks(text), [{ kind: "text", text }], text);
  }
  // 区切り行が揃えば表になる（本文行はまだ無くてよい）
  assert.deepEqual(parseReplyBlocks("| 時期 | 体重 |\n|---|---|"), [
    { kind: "table", header: ["時期", "体重"], aligns: [null, null], rows: [] },
  ]);
});

test("コードフェンス内の表記法は表にならない", () => {
  const text = "例:\n```\n| a | b |\n|---|---|\n| 1 | 2 |\n```\n以上";
  assert.deepEqual(parseReplyBlocks(text), [{ kind: "text", text }]);
});

test("表の後の通常文・リンクは従来どおり（表は空行で終わる）", () => {
  const blocks = parseReplyBlocks("| a |\n|---|\n| [公式](https://example.com) |\n\n詳しくは https://example.com/top");
  assert.equal(blocks.length, 2);
  assert.deepEqual(blocks[0], { kind: "table", header: ["a"], aligns: [null], rows: [["[公式](https://example.com)"]] });
  assert.deepEqual(blocks[1], { kind: "text", text: "\n詳しくは https://example.com/top" });
});
