/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * 入り口再編・単位2（「書き留める」保存基盤）の単体テスト。
 *
 * 対象：noteSource.ts（メモ識別・title/excerpt・本文ハッシュ・Capture状態形式・
 * successor判定）と markdown.ts（Source本文の原文保持往復、Memory sourceIdの
 * top-level＋sourceDetail複写往復）。実serializer/parserで往復させる。
 * db/vault/projection側（tombstone・successor着地・semantic equal）は
 * db.foundation.test.ts / vaultProjection.test.ts 側で検証する。
 *
 * 実行方法：`npm run test:note-source`
 */
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import Module from "node:module";

const ROOT = path.join(__dirname, "..");
const mod = Module as unknown as { _resolveFilename: (request: string, ...rest: unknown[]) => string };
const origResolve = mod._resolveFilename;
mod._resolveFilename = function (request, ...rest) {
  return origResolve.call(this, request.startsWith("@/") ? path.join(ROOT, request.slice(2)) : request, ...rest);
};
const note = require(path.join(ROOT, "lib/noteSource.js")) as typeof import("./noteSource");
const markdown = require(path.join(ROOT, "lib/markdown.js")) as typeof import("./markdown");
type Source = import("./types").Source;
type MemoryObject = import("./types").MemoryObject;

const T = "2026-12-15T00:00:00.000Z";
const T2 = "2026-12-15T01:00:00.000Z";

// ===========================================================================
// メモ識別・生成・編集
// ===========================================================================

test("isNoteSource: sourceTypeとformatの両一致でのみメモ。インポートSourceはメモにならない", () => {
  const created = note.createNoteSource("本文", T, "note-1");
  assert.equal(note.isNoteSource(created), true);
  assert.equal(created.sourceType, "note");
  assert.equal(created.sourceDetail?.format, "note/1");
  // 既存インポート済みSource（markdown/text等）はformatがあってもメモではない
  assert.equal(note.isNoteSource({ ...created, sourceType: "markdown" }), false);
  assert.equal(note.isNoteSource({ ...created, sourceType: "text", sourceDetail: { fileName: "a.md" } }), false);
  // sourceTypeだけnoteでformatが無い／違うものもメモではない（厳密判定）
  assert.equal(note.isNoteSource({ ...created, sourceDetail: undefined }), false);
  assert.equal(note.isNoteSource({ ...created, sourceDetail: { format: "note/2" } }), false);
  assert.equal(note.isNoteSource(null), false);
  assert.equal(note.isNoteSource(undefined), false);
});

test("createNoteSource: CRLFのみ正規化し、title生成・Capture状態初期形式を持つ", () => {
  const s = note.createNoteSource("  一行目  \r\n二行目\r\n", T, "note-2");
  assert.equal(s.content, "  一行目  \n二行目\n", "先頭・末尾空白は原文のまま");
  assert.equal(s.title, "一行目");
  assert.equal(s.createdAt, T);
  assert.equal(s.updatedAt, T);
  assert.deepEqual(Object.keys(s.sourceDetail!), ["format", "currentMemoryIds", "contentEditedAt"]);
  assert.deepEqual(note.readNoteCaptureState(s), { currentMemoryIds: [] });
  assert.equal(note.isNoteCaptured(s), false);
});

test("noteTitle: 最初の非空行・単一行・上限・空なら無題。本文は変えない", () => {
  assert.equal(note.noteTitle("\n\n  \n見出し\n本文"), "見出し");
  assert.equal(note.noteTitle(""), "無題");
  assert.equal(note.noteTitle("  \n\t\n"), "無題");
  assert.equal(note.noteTitle("## Content"), "## Content");
  const long = "あ".repeat(200);
  assert.equal(Array.from(note.noteTitle(long)).length, note.NOTE_TITLE_MAX_LENGTH);
  assert.equal(note.noteTitle("a".repeat(200)).includes("\n"), false);
});

test("noteExcerpt: 表示用に畳んで切り、空は空文字列。保存原文とは分離", () => {
  assert.equal(note.noteExcerpt("一行目\n\n二行目   三"), "一行目 二行目 三");
  assert.equal(note.noteExcerpt(""), "");
  assert.equal(note.noteExcerpt("  \n "), "");
  assert.equal(note.noteExcerpt("あ".repeat(100), 10), `${"あ".repeat(10)}…`);
  assert.equal(note.noteExcerpt("短い", 10), "短い");
});

test("updateNoteSource: id/createdAt/Capture状態を維持しtitle再生成・updatedAtを厳密に進める", () => {
  const created = note.createNoteSource("旧本文", T, "note-3");
  const captured = note.withNoteCaptureState(created, {
    capturedHash: note.noteContentHash("旧本文"),
    currentMemoryIds: ["m1"],
  });
  // 同一ミリ秒の編集でも版が進む（successor判定の前提）
  const edited = note.updateNoteSource(captured, "新本文\r\n続き", T);
  assert.equal(edited.id, "note-3");
  assert.equal(edited.createdAt, T);
  assert.equal(edited.content, "新本文\n続き");
  assert.equal(edited.title, "新本文");
  assert.ok(Date.parse(edited.updatedAt) > Date.parse(T), "updatedAtが厳密に進む");
  assert.deepEqual(note.readNoteCaptureState(edited), {
    capturedHash: note.noteContentHash("旧本文"),
    currentMemoryIds: ["m1"],
  });
  assert.equal(note.isNoteCaptured(edited), false, "編集後は未捕捉に戻る");
  // 内容同一（CRLF差だけ含む）は同一オブジェクト＝無駄書き込み回避
  assert.equal(note.updateNoteSource(edited, "新本文\n続き", T2), edited);
  assert.equal(note.updateNoteSource(edited, "新本文\r\n続き", T2), edited);
});

test("noteContentHash: sha256:フル長形式・CRLF不変・空白差は本文変更として検出", () => {
  assert.match(note.noteContentHash("本文"), /^sha256:[0-9a-f]{64}$/);
  assert.equal(note.noteContentHash("a\r\nb"), note.noteContentHash("a\nb"));
  assert.notEqual(note.noteContentHash("本文"), note.noteContentHash("本文 "));
  assert.notEqual(note.noteContentHash("本文"), note.noteContentHash(" 本文"));
  assert.notEqual(note.noteContentHash(""), note.noteContentHash("\n"));
});

// ===========================================================================
// Capture状態形式
// ===========================================================================

test("Capture状態: キー順序固定・無関係キー保持・保存復元（Markdown往復）で残る", () => {
  const base = note.createNoteSource("本文", T, "note-4");
  const withOthers: Source = { ...base, sourceDetail: { zeta: "z", format: "note/1", alpha: "a" } };
  const stated = note.withNoteCaptureState(withOthers, {
    capturedHash: note.noteContentHash("本文"),
    currentMemoryIds: ["m2", "m1", "m2"],
  });
  assert.deepEqual(Object.keys(stated.sourceDetail!), ["format", "capturedHash", "currentMemoryIds", "alpha", "zeta"]);
  assert.equal(stated.sourceDetail!.alpha, "a");
  assert.equal(stated.sourceDetail!.zeta, "z");
  assert.deepEqual(note.readNoteCaptureState(stated), {
    capturedHash: note.noteContentHash("本文"),
    currentMemoryIds: ["m2", "m1"],
  });
  assert.equal(note.isNoteCaptured(stated), true);
  // 実serializer/parser往復でも状態・順序がそのまま残る（旧版書き戻し耐性の前提）
  const roundTripped = markdown.parseSourceMarkdown(markdown.sourceToMarkdown(stated));
  assert.deepEqual(roundTripped.sourceDetail, stated.sourceDetail);
  assert.deepEqual(Object.keys(roundTripped.sourceDetail!), Object.keys(stated.sourceDetail!));
  assert.equal(note.isNoteCaptured(roundTripped), true);
  // 元オブジェクトは変更されない
  assert.equal(withOthers.sourceDetail!.capturedHash, undefined);
});

test("Capture状態: 欠落は安全側（未捕捉・現行集合空）、形式不正はnull", () => {
  const base = note.createNoteSource("本文", T, "note-5");
  const noState: Source = { ...base, sourceDetail: { format: "note/1" } };
  assert.deepEqual(note.readNoteCaptureState(noState), { currentMemoryIds: [] });
  assert.equal(note.isNoteCaptured(noState), false);
  const idsOnly: Source = { ...base, sourceDetail: { format: "note/1", currentMemoryIds: '["m1"]' } };
  assert.deepEqual(note.readNoteCaptureState(idsOnly), { currentMemoryIds: ["m1"] });
  assert.equal(note.isNoteCaptured(idsOnly), false, "capturedHashが無ければ現行集合として有効にならない");
  const broken = (detail: Record<string, string>): Source => ({ ...base, sourceDetail: { format: "note/1", ...detail } });
  assert.equal(note.readNoteCaptureState(broken({ capturedHash: "bogus", currentMemoryIds: "[]" })), null);
  // 旧形式（16桁切り詰め）は形式不正として状態不明に倒す（一般公開前の形式確定。捕捉済みと誤認しない）
  assert.equal(note.readNoteCaptureState(broken({ capturedHash: "sha256:0123456789abcdef", currentMemoryIds: '["m1"]' })), null);
  assert.equal(note.readNoteCaptureState(broken({ capturedHash: note.noteContentHash("本文") })), null, "hashだけあって集合が無い形は状態不明");
  assert.equal(note.readNoteCaptureState(broken({ currentMemoryIds: "not json" })), null);
  assert.equal(note.readNoteCaptureState(broken({ currentMemoryIds: '{"a":1}' })), null);
  assert.equal(note.readNoteCaptureState(broken({ currentMemoryIds: '["m1", 2]' })), null);
  assert.equal(note.readNoteCaptureState(broken({ currentMemoryIds: '[""]' })), null);
  // メモでないSourceの状態は読まない
  assert.equal(note.readNoteCaptureState({ ...base, sourceType: "markdown" }), null);
});

// ===========================================================================
// Markdown原文保持（実serializer/parser往復）
// ===========================================================================

test("Source Markdown往復: 先頭・末尾空白/空行/タブ/全角空白/空白のみを原文保持する", () => {
  const cases = [
    "通常の本文",
    "",
    " ",
    "\n",
    "  字下げ\n次の行",
    "\n\n先頭空行",
    "末尾スペース   ",
    "末尾空行\n\n",
    "\tタブ字下げ\n行末タブ\t",
    "行内末尾空白   \n次行",
    "　全角空白の行　\n　",
    " NBSP ",
    "   \n\t\n  ",
    "本文の途中の\n\n## Content\nという見出し行",
    "## Content",
    "## Content\nで始まる本文",
    "# 見出し\n\n---\nfrontmatter様の行",
    "単独CR\rを含む",
    "末尾改行1つ\n",
    "末尾改行2つ\n\n",
  ];
  for (const content of cases) {
    const source = note.createNoteSource(content, T, "note-roundtrip");
    const parsed = markdown.parseSourceMarkdown(markdown.sourceToMarkdown(source));
    assert.equal(parsed.content, note.normalizeNoteContent(content), `content=${JSON.stringify(content)}`);
    assert.equal(parsed.title, source.title);
    assert.deepEqual(parsed.sourceDetail, source.sourceDetail);
    // 往復を繰り返しても固定点（増殖・欠落しない）
    const again = markdown.parseSourceMarkdown(markdown.sourceToMarkdown(parsed));
    assert.equal(again.content, parsed.content);
    assert.equal(markdown.sourceToMarkdown(again), markdown.sourceToMarkdown(parsed));
  }
});

test("Source Markdown往復: CRLFはLF化のみ。titleが## Content等でも本文を誤読しない", () => {
  const crlf = note.createNoteSource("一行目\r\n二行目\r\n", T, "note-crlf");
  assert.equal(markdown.parseSourceMarkdown(markdown.sourceToMarkdown(crlf)).content, "一行目\n二行目\n");
  // ファイル全体がCRLF化されても同じ本文
  const crlfFile = markdown.sourceToMarkdown(crlf).replace(/\n/g, "\r\n");
  assert.equal(markdown.parseSourceMarkdown(crlfFile).content, "一行目\n二行目\n");

  for (const title of ["## Content", "x ## Content", "## Summary", "注入\n## Content\n偽本文"]) {
    const source: Source = {
      id: "note-title", sourceType: "markdown", title, content: "本物の本文",
      createdAt: T, updatedAt: T,
    };
    const parsed = markdown.parseSourceMarkdown(markdown.sourceToMarkdown(source));
    assert.equal(parsed.title, title, `title=${JSON.stringify(title)}`);
    assert.equal(parsed.content, "本物の本文", `title=${JSON.stringify(title)}`);
  }
});

test("Source Markdown: 外部編集のEOF改行増減は本文末尾改行の増減として現れる（検出可能）", () => {
  const source = note.createNoteSource("本文", T, "note-eof");
  const file = markdown.sourceToMarkdown(source);
  assert.equal(markdown.parseSourceMarkdown(file).content, "本文");
  assert.equal(markdown.parseSourceMarkdown(`${file}\n`).content, "本文\n");
  assert.equal(markdown.parseSourceMarkdown(file.replace(/\n$/, "")).content, "本文");
  assert.notEqual(note.noteContentHash("本文"), note.noteContentHash("本文\n"), "ハッシュ変化として未捕捉化する安全側");
});

test("既存インポートSource: 本文・sourceDetailが従来形式のまま往復する", () => {
  const imported: Source = {
    id: "import-1", sourceType: "markdown", title: "取り込んだノート",
    content: "# 見出し\n\n本文です。", sourceDetail: { fileName: "note.md" },
    createdAt: T, updatedAt: T,
  };
  const parsed = markdown.parseSourceMarkdown(markdown.sourceToMarkdown(imported));
  assert.deepEqual(parsed, { ...imported, attachmentId: undefined });
  assert.equal(note.isNoteSource(parsed), false);
});

// ===========================================================================
// Memory sourceId往復
// ===========================================================================

function memory(overrides: Partial<MemoryObject> = {}): MemoryObject {
  return {
    id: "mem-1", date: T, types: ["event"], content: "記憶の本文", summary: "要約",
    keywords: [], themeIds: [], personIds: [], emotionIds: [], goalIds: [], ideaIds: [], eventIds: [],
    links: [], createdAt: T, updatedAt: T,
    metadata: { id: "meta", schemaVersion: "0.1", source: "ai-capture", sourceType: "note", createdAt: T, updatedAt: T },
    ...overrides,
  } as MemoryObject;
}

test("Memory sourceId: top-levelとsourceDetail複写の両方へ書き、往復で復元する", () => {
  const m = memory({ sourceId: "note-9", metadata: { id: "meta", schemaVersion: "0.1", source: "ai-capture", sourceType: "note", sourceDetail: { origin: "note" }, createdAt: T, updatedAt: T } });
  const text = markdown.memoryObjectToMarkdown(m);
  assert.match(text, /^sourceId: note-9$/m);
  const parsed = markdown.parseMemoryObjectMarkdown(text)!;
  assert.equal(parsed.sourceId, "note-9");
  assert.deepEqual(parsed.metadata.sourceDetail, { origin: "note", sourceId: "note-9" });
  // 再シリアライズは固定点
  assert.equal(markdown.memoryObjectToMarkdown(parsed), text);
});

test("Memory sourceId: top-levelが落ちた旧版書き戻し形でも複写から復元する", () => {
  const m = memory({ sourceId: "note-9" });
  const text = markdown.memoryObjectToMarkdown(m);
  const oldVersionForm = text.replace(/^sourceId: note-9\n/m, "");
  assert.ok(!/^sourceId:/m.test(oldVersionForm));
  const parsed = markdown.parseMemoryObjectMarkdown(oldVersionForm)!;
  assert.equal(parsed.sourceId, "note-9", "複写から帰属が復元される");
  assert.equal(markdown.memoryObjectToMarkdown(parsed), text, "新版で書き戻せば元の形に戻る");
});

test("Memory sourceId: top-level優先。sourceId無し既存Memoryの出力は不変", () => {
  const both = memory({ sourceId: "note-top", metadata: { id: "meta", schemaVersion: "0.1", source: "ai-capture", sourceType: "note", sourceDetail: { sourceId: "note-copy" }, createdAt: T, updatedAt: T } });
  const parsedBoth = markdown.parseMemoryObjectMarkdown(markdown.memoryObjectToMarkdown(both))!;
  assert.equal(parsedBoth.sourceId, "note-top");
  assert.equal(parsedBoth.metadata.sourceDetail?.sourceId, "note-top", "複写はtop-levelへ揃う");

  const plain = memory({ conversationId: "conv-1", metadata: { id: "meta", schemaVersion: "0.1", source: "ai-capture", sourceType: "chat", sourceDetail: { k: "v" }, createdAt: T, updatedAt: T } });
  const text = markdown.memoryObjectToMarkdown(plain);
  assert.ok(!/^sourceId:/m.test(text), "sourceIdキーを書かない");
  assert.ok(!text.includes('"sourceId"'), "複写も書かない");
  const parsedPlain = markdown.parseMemoryObjectMarkdown(text)!;
  assert.equal(parsedPlain.sourceId, undefined);
  assert.deepEqual(parsedPlain.metadata.sourceDetail, { k: "v" });
  assert.equal(markdown.memoryObjectToMarkdown(parsedPlain), text);
});

test("Memory Summary抽出は従来どおりtrimする（Source Contentだけ原文保持）", () => {
  const m = memory({ content: "  本文  " });
  const parsed = markdown.parseMemoryObjectMarkdown(markdown.memoryObjectToMarkdown(m))!;
  assert.equal(parsed.content, "本文");
});

// ===========================================================================
// successor判定（純粋部）
// ===========================================================================

test("isSourceLegitimateSuccessor: 同一記録の新しい版だけtrue", () => {
  const onDisk = note.createNoteSource("旧", T, "note-succ");
  const newer = note.updateNoteSource(onDisk, "新", T2);
  assert.equal(note.isSourceLegitimateSuccessor(onDisk, newer), true);
  assert.equal(note.isSourceLegitimateSuccessor(newer, onDisk), false, "古い版は後継ではない");
  assert.equal(note.isSourceLegitimateSuccessor(onDisk, { ...newer, updatedAt: T }), false, "同版の食い違いは後継ではない");
  assert.equal(note.isSourceLegitimateSuccessor(onDisk, { ...newer, id: "other" }), false);
  assert.equal(note.isSourceLegitimateSuccessor(onDisk, { ...newer, createdAt: T2 }), false);
  assert.equal(note.isSourceLegitimateSuccessor(onDisk, { ...newer, sourceType: "markdown" }), false);
  assert.equal(note.isSourceLegitimateSuccessor(onDisk, { ...newer, attachmentId: "att-1" }), false);
  assert.equal(note.isSourceLegitimateSuccessor(onDisk, { ...newer, updatedAt: "not-a-date" }), false);
  // インポートSourceでも判定自体は同じ（上書き可否はRegistry証明側で決まる）
  const imported: Source = { id: "imp", sourceType: "markdown", title: "t", content: "a", createdAt: T, updatedAt: T };
  assert.equal(note.isSourceLegitimateSuccessor(imported, { ...imported, content: "b", updatedAt: T2 }), true);
});

test("noteDeletionMarkerOverwriteIsUnconfirmed: 削除確認版より新しいVault版・同版食い違い・ガード無しは未確認、確認版そのものと古い版とマーカーは上書き可", () => {
  const confirmed = note.createNoteSource("確認した本文", T, "note-guard");
  const guard = { deletedSourceUpdatedAt: T, deletedSourceHash: note.noteContentHash("確認した本文") };
  // 確認した版そのもの
  assert.equal(note.noteDeletionMarkerOverwriteIsUnconfirmed(confirmed, guard), false);
  // 別端末が削除前に保存した新しい版（マーカーよりは古いので successor に見える）
  const newer = note.updateNoteSource(confirmed, "別端末の本文", T2);
  assert.equal(note.noteDeletionMarkerOverwriteIsUnconfirmed(newer, guard), true);
  // 同じ updatedAt で本文が違う版
  assert.equal(note.noteDeletionMarkerOverwriteIsUnconfirmed({ ...confirmed, content: "食い違う本文" }, guard), true);
  // ハッシュが記録されていない同版は証明できないので未確認側
  assert.equal(note.noteDeletionMarkerOverwriteIsUnconfirmed(confirmed, { deletedSourceUpdatedAt: T }), true);
  // 確認版より古い未投影の版は置き換えてよい（削除計画と同じ規則）
  const older = { ...confirmed, content: "古い本文", updatedAt: "2026-01-01T00:00:00.000Z" };
  assert.equal(note.noteDeletionMarkerOverwriteIsUnconfirmed(older, guard), false);
  // ガード自体が無い（確認された版が存在しない）場合は fail-closed
  assert.equal(note.noteDeletionMarkerOverwriteIsUnconfirmed(confirmed, undefined), true);
  assert.equal(note.noteDeletionMarkerOverwriteIsUnconfirmed(confirmed, null), true);
  assert.equal(note.noteDeletionMarkerOverwriteIsUnconfirmed(confirmed, {}), true);
  // 壊れた時刻も fail-closed
  assert.equal(note.noteDeletionMarkerOverwriteIsUnconfirmed({ ...confirmed, updatedAt: "not-a-date" }, guard), true);
  // Vault側が既にマーカーならこのガードでは止めない（マーカー伝播）
  const marker = note.makeNoteDeletionMarker(newer, T2);
  assert.equal(note.noteDeletionMarkerOverwriteIsUnconfirmed(marker, guard), false);
  assert.equal(note.noteDeletionMarkerOverwriteIsUnconfirmed(marker, undefined), false);
});

// ===========================================================================
// 削除マーカー（単位4-1 §2.2）
// ===========================================================================

test("makeNoteDeletionMarker: 形式どおり（id/createdAt保持・本文空・title固定・detailは3キーのみ・updatedAt厳密進行）", () => {
  const captured = note.withNoteCaptureState(
    { ...note.createNoteSource("秘密の本文", T, "note-del"), attachmentId: "att-1" } as Source,
    { capturedHash: note.noteContentHash("秘密の本文"), currentMemoryIds: ["m1"] },
  );
  const marker = note.makeNoteDeletionMarker(captured, T2);
  assert.equal(note.isNoteDeletionMarker(marker), true);
  assert.equal(marker.id, "note-del");
  assert.equal(marker.createdAt, T);
  assert.equal(marker.updatedAt, T2);
  assert.equal(marker.title, "削除済み");
  assert.equal(marker.content, "");
  assert.equal(marker.attachmentId, undefined);
  assert.deepEqual(marker.sourceDetail, { format: "note/1", deletedAt: T2, currentMemoryIds: "[]" });
  assert.deepEqual(note.readNoteCaptureState(marker), { currentMemoryIds: [] }, "未捕捉・現行集合空として読める（派生Memoryは利用停止）");
  // deletedAt が古くても updatedAt は厳密に進む
  const stale = note.makeNoteDeletionMarker({ ...captured, updatedAt: T2 }, T);
  assert.ok(Date.parse(stale.updatedAt) > Date.parse(T2));
  assert.throws(() => note.makeNoteDeletionMarker(captured, "not-a-date"), TypeError);
  assert.throws(() => note.makeNoteDeletionMarker(captured, "2026-02-30T00:00:00.000Z"), TypeError);
});

test("isNoteDeletionMarker: 厳密判定（deletedAt付き本文あり・現行集合あり・余分キー・不正日時はマーカーでない）", () => {
  const base = note.makeNoteDeletionMarker(note.createNoteSource("本文", T, "note-strict"), T2);
  assert.equal(note.isNoteDeletionMarker({ ...base, content: "残っている本文" }), false);
  assert.equal(note.isNoteDeletionMarker({ ...base, sourceDetail: { ...base.sourceDetail, currentMemoryIds: '["m1"]' } }), false);
  assert.equal(note.isNoteDeletionMarker({ ...base, sourceDetail: { ...base.sourceDetail, capturedHash: note.noteContentHash("") } }), false);
  assert.equal(note.isNoteDeletionMarker({ ...base, sourceDetail: { ...base.sourceDetail, extra: "x" } }), false);
  assert.equal(note.isNoteDeletionMarker({ ...base, sourceDetail: { format: "note/1", deletedAt: "2026-13-01T00:00:00.000Z", currentMemoryIds: "[]" } }), false);
  assert.equal(note.isNoteDeletionMarker({ ...base, sourceDetail: { format: "note/1", deletedAt: "2026-12-15", currentMemoryIds: "[]" } }), false);
  assert.equal(note.isNoteDeletionMarker({ ...base, attachmentId: "att-1" }), false);
  assert.equal(note.isNoteDeletionMarker({ ...base, sourceType: "markdown" }), false);
  assert.equal(note.isNoteDeletionMarker(note.createNoteSource("", T, "note-empty")), false, "空メモはマーカーではない");
  assert.equal(note.isNoteDeletionMarker(null), false);
});

test("削除マーカー: Markdown往復で厳密判定を保ち、本文は残らない", () => {
  const marker = note.makeNoteDeletionMarker(note.createNoteSource("消える本文", T, "note-roundtrip"), T2);
  const text = markdown.sourceToMarkdown(marker);
  assert.ok(!text.includes("消える本文"));
  const parsed = markdown.parseSourceMarkdown(text);
  assert.equal(note.isNoteDeletionMarker(parsed), true);
  assert.deepEqual({ ...parsed, attachmentId: undefined }, { ...marker, attachmentId: undefined });
});

test("isSourceLegitimateSuccessor: マーカーは後継になれるが、本文版はマーカーを上書きできない", () => {
  const body = { ...note.createNoteSource("本文", T, "note-succ-del"), attachmentId: "att-1" } as Source;
  const marker = note.makeNoteDeletionMarker(body, T2);
  assert.equal(note.isSourceLegitimateSuccessor(body, marker), true, "attachmentId除去はマーカーの設計どおり許す");
  const resurrected = { ...note.createNoteSource("復活", T, "note-succ-del"), updatedAt: "2026-12-15T02:00:00.000Z" };
  assert.equal(note.isSourceLegitimateSuccessor(marker, resurrected), false);
});

test("記憶するスイッチ: デフォルトはオン、オフだけ memorize=0 を書き、往復で保たれる", () => {
  const base = note.createNoteSource("本文", T, "note-mem-1");
  assert.equal(note.isNoteMemorizeEnabled(base), true);
  assert.equal(base.sourceDetail?.[note.NOTE_MEMORIZE_KEY], undefined);

  const off = note.withNoteMemorize(base, false);
  assert.equal(note.isNoteMemorizeEnabled(off), false);
  assert.equal(off.sourceDetail?.[note.NOTE_MEMORIZE_KEY], "0");
  // Capture状態は付け替えない（現行集合の空化はdb側の責務）
  assert.deepEqual(note.readNoteCaptureState(off), { currentMemoryIds: [] });

  const backOn = note.withNoteMemorize(off, true);
  assert.equal(note.isNoteMemorizeEnabled(backOn), true);
  assert.equal(backOn.sourceDetail?.[note.NOTE_MEMORIZE_KEY], undefined);
  assert.deepEqual(backOn.sourceDetail, base.sourceDetail);

  // Markdown往復でも設定が残る（Vault投影・復元・他端末伝播）
  const restored = markdown.parseSourceMarkdown(markdown.sourceToMarkdown(off));
  assert.equal(note.isNoteMemorizeEnabled(restored), false);

  // 明示的な不正値は意思不明：オンとして読まない（オフ意思の破損でCaptureを再開しない）。
  // キー不在の既定オンだけがオンであり、"1" 等の明示値も現行形式では不正として止まる。
  for (const value of ["yes", "1", "", "false", "00"]) {
    const broken = { ...base, sourceDetail: { ...base.sourceDetail, [note.NOTE_MEMORIZE_KEY]: value } };
    assert.equal(note.isNoteMemorizeEnabled(broken), false, `memorize=${JSON.stringify(value)} は意思不明として止める`);
    // メモ本文の編集・保存は妨げない（不正値はそのまま保持され、本文だけ進む）
    const edited = note.updateNoteSource(broken, "編集後の本文", T2);
    assert.equal(edited.content, "編集後の本文");
    assert.equal(edited.sourceDetail?.[note.NOTE_MEMORIZE_KEY], value, "本文保存で意思不明の値を勝手に直さない");
    // 回復経路：本人がオンへ切り替え直せばキーが落ちて通常のオンへ戻る
    assert.equal(note.isNoteMemorizeEnabled(note.withNoteMemorize(broken, true)), true);
  }

  // マーカー化では設定も落とす
  const marker = note.makeNoteDeletionMarker(off, T2);
  assert.equal(marker.sourceDetail?.[note.NOTE_MEMORIZE_KEY], undefined);
  assert.equal(note.isNoteDeletionMarker(marker), true);
});

test("記憶する切替の版は後継として伝播し、古い版は新しい設定を上書きできない", () => {
  const base = note.createNoteSource("本文", T, "note-mem-2");
  const off = { ...note.withNoteMemorize(base, false), updatedAt: T2 };
  assert.equal(note.isSourceLegitimateSuccessor(base, off), true, "オフ版はオン版の後継");
  assert.equal(note.isSourceLegitimateSuccessor(off, base), false, "古いオン版はオフ版を上書きできない");
  const backOn = { ...note.withNoteMemorize(off, true), updatedAt: "2026-12-15T03:00:00.000Z" };
  assert.equal(note.isSourceLegitimateSuccessor(off, backOn), true);
  assert.equal(note.isSourceLegitimateSuccessor(backOn, off), false);
});
