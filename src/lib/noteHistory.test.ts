/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * 入り口再編・単位5（カレンダー・履歴統合）の単体テスト。
 *
 * 対象：noteHistory.ts（表示対象の選別・マーカー／削除 overlay 除外・
 * 同日複数メモ・Logical Date・省略表示と保存原文の分離）。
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
const history = require(path.join(ROOT, "lib/noteHistory.js")) as typeof import("./noteHistory");
type Source = import("./types").Source;

// JST 2026-12-15 16:31 / 同日 23:30 / 翌日 00:30（JST）
const T1 = "2026-12-15T07:31:00.000Z";
const T2 = "2026-12-15T14:30:00.000Z";
const T3 = "2026-12-15T15:30:00.000Z";

test("selectNoteHistoryRows: メモだけを選び、インポートSource・削除マーカー・削除overlayを除外する", () => {
  const kept = note.createNoteSource("残るメモ", T1, "note-kept");
  const marker = note.makeNoteDeletionMarker(note.createNoteSource("消えたメモ", T1, "note-marker"), T2);
  const overlayDeleted = note.createNoteSource("別端末で削除されたメモ", T1, "note-overlay");
  const imported: Source = {
    id: "imported-1",
    sourceType: "import",
    title: "取り込んだ素材",
    content: "素材本文",
    createdAt: T1,
    updatedAt: T1,
  };
  const rows = history.selectNoteHistoryRows([kept, marker, overlayDeleted, imported], new Set(["note-overlay"]));
  assert.deepEqual(rows.map((row) => row.id), ["note-kept"]);
});

test("selectNoteHistoryRows: 同日の複数メモは独立した行になり、記録日時の昇順に並ぶ", () => {
  const later = note.createNoteSource("夜のメモ", T2, "note-later");
  const earlier = note.createNoteSource("夕方のメモ", T1, "note-earlier");
  const rows = history.selectNoteHistoryRows([later, earlier]);
  assert.deepEqual(rows.map((row) => row.id), ["note-earlier", "note-later"]);
  assert.deepEqual(
    history.noteHistoryRowsForDay(rows, "2026-12-15").map((row) => row.id),
    ["note-earlier", "note-later"]
  );
});

test("logicalDay: 記録日時のJST日付。編集（updatedAt進行）では日付が動かない", () => {
  const created = note.createNoteSource("深夜のメモ", T3, "note-night");
  const edited = note.updateNoteSource(created, "深夜のメモ（翌日に編集）", "2026-12-20T00:00:00.000Z");
  const rows = history.selectNoteHistoryRows([edited]);
  assert.equal(rows[0].logicalDay, "2026-12-16");
  assert.equal(rows[0].createdAt, T3);
  assert.deepEqual([...history.noteHistoryDays(rows)], ["2026-12-16"]);
});

test("excerpt: 表示用に畳んで省略するが、保存原文は変更しない", () => {
  const body = `  先頭の空白と\n\n空行を含む、${"長い本文".repeat(40)}`;
  const source = note.createNoteSource(body, T1, "note-long");
  const rows = history.selectNoteHistoryRows([source]);
  assert.ok(rows[0].excerpt.endsWith("…"));
  assert.ok(!rows[0].excerpt.includes("\n"));
  assert.equal(rows[0].source.content, body);
  assert.equal(source.content, body);
});

test("selectNoteHistoryRows: createdAtが不正なメモは表示対象にしない（fail-soft）", () => {
  const broken = { ...note.createNoteSource("壊れた日時", T1, "note-broken"), createdAt: "not-a-date" };
  assert.deepEqual(history.selectNoteHistoryRows([broken]), []);
});
