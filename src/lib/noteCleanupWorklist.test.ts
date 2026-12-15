import assert from "node:assert/strict";
import test from "node:test";
import {
  appendNoteCleanupEntry, parseNoteCleanupWorklist, removeNoteCleanupEntry, serializeNoteCleanupWorklist,
  type NoteCleanupWorklistEntry,
} from "./noteCleanupWorklist";
import { noteContentHash } from "./noteSource";

/** 入り口再編・単位4-3：旧世代掃除 worklist の形式（本文なし・破損時fail-closed）。 */

const T = "2026-12-16T00:00:00.000Z";
const entry = (over: Partial<NoteCleanupWorklistEntry> = {}): NoteCleanupWorklistEntry => ({
  sourceId: "note-1",
  capturedHash: noteContentHash("新しい本文"),
  supersededIds: ["old-1", "old-2"],
  landedAt: T,
  ...over,
});

test("worklist: round-trips through settings JSON and holds no body text", () => {
  const raw = serializeNoteCleanupWorklist([entry()]);
  assert.deepEqual(parseNoteCleanupWorklist(raw), [entry()]);
  assert.ok(!raw.includes("新しい本文"), "hash only, never the body");
  assert.deepEqual(parseNoteCleanupWorklist(undefined), []);
  assert.deepEqual(parseNoteCleanupWorklist("[]"), []);
});

test("worklist: corrupt shapes read as null so cleanup retains instead of deleting", () => {
  assert.equal(parseNoteCleanupWorklist("broken"), null);
  assert.equal(parseNoteCleanupWorklist("{}"), null);
  assert.equal(parseNoteCleanupWorklist(JSON.stringify([{ sourceId: "n" }])), null);
  assert.equal(parseNoteCleanupWorklist(JSON.stringify([entry({ capturedHash: "h" })])), null);
  assert.equal(parseNoteCleanupWorklist(JSON.stringify([entry({ supersededIds: [""] })])), null);
  assert.equal(parseNoteCleanupWorklist(JSON.stringify([entry({ landedAt: "garbage" })])), null);
});

test("worklist: append skips empty generations and exact duplicates; remove matches by generation identity", () => {
  assert.deepEqual(appendNoteCleanupEntry([], entry({ supersededIds: [] })), [], "nothing superseded, nothing recorded");
  const once = appendNoteCleanupEntry([], entry());
  assert.equal(once.length, 1);
  assert.equal(appendNoteCleanupEntry(once, entry({ landedAt: "2026-12-17T00:00:00.000Z" })).length, 1, "same generation is not stacked twice");
  const other = appendNoteCleanupEntry(once, entry({ supersededIds: ["old-3"] }));
  assert.equal(other.length, 2, "a later generation is a separate entry (one plan each)");
  assert.deepEqual(removeNoteCleanupEntry(other, entry()), [entry({ supersededIds: ["old-3"] })]);
});
