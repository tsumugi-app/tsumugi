import assert from "node:assert/strict";
import test from "node:test";
import { searchHistory, type HistorySearchKind } from "./historySearch";
import type { Conversation, Source } from "./types";

/**
 * カレンダー／履歴の検索：種類の絞り込み、キーワード本文検索（AND）、
 * 全期間・新しい順。削除マーカー等の除外は呼び出し側の責務。
 */

const T = "2026-12-15T00:00:00.000Z";

function note(id: string, content: string, createdAt = T): Source {
  return {
    id, sourceType: "note", title: "メモ", content,
    sourceDetail: { format: "note/1", currentMemoryIds: "[]" },
    createdAt, updatedAt: createdAt,
  } as Source;
}

function conversation(id: string, extra: Partial<Conversation> = {}): Conversation {
  return {
    id, persona: "analyst", entryType: "conversation", title: "",
    turns: [{ role: "user", content: "今日は味噌汁を作った", at: T }],
    startedAt: T, updatedAt: T,
    ...extra,
  } as Conversation;
}

test("キーワードはメモ本文・会話本文の両方に当たり、新しい順に並ぶ", () => {
  const { results } = searchHistory({
    notes: [note("n1", "味噌汁のメモ", "2026-12-10T00:00:00.000Z")],
    conversations: [conversation("c1", { startedAt: "2026-12-12T00:00:00.000Z" })],
    kinds: new Set(),
    keyword: "味噌汁",
  });
  assert.deepEqual(results.map((r) => r.id), ["c1", "n1"]);
  assert.deepEqual(results.map((r) => r.kind), ["conversation", "note"]);
});

test("種類で絞れる（書き留める／話す／日記／リアルタイム日記）", () => {
  const conversations = [
    conversation("talk"),
    conversation("diary", { entryType: "diary", persona: "companion" }),
    conversation("realtime", { realtimeDiary: { date: "2026-12-15", text: "味噌汁の日記" } as Conversation["realtimeDiary"] }),
  ];
  const only = (kind: HistorySearchKind) =>
    searchHistory({ notes: [note("n1", "味噌汁")], conversations, kinds: new Set([kind]), keyword: "味噌汁" })
      .results.map((r) => r.id);
  assert.deepEqual(only("note"), ["n1"]);
  assert.deepEqual(only("conversation"), ["talk"]);
  assert.deepEqual(only("diary"), ["diary"]);
  assert.deepEqual(only("realtime-diary"), ["realtime"]);
});

test("キーワードは空白区切りAND、大文字小文字を区別しない", () => {
  const { results } = searchHistory({
    notes: [note("n1", "Apple と Banana"), note("n2", "apple だけ")],
    conversations: [],
    kinds: new Set(),
    keyword: "APPLE banana",
  });
  assert.deepEqual(results.map((r) => r.id), ["n1"]);
});

test("キーワード空・種類指定だけでも一覧になる", () => {
  const { results } = searchHistory({
    notes: [note("n1", "何か")],
    conversations: [conversation("c1")],
    kinds: new Set<HistorySearchKind>(["note"]),
    keyword: "",
  });
  assert.deepEqual(results.map((r) => r.id), ["n1"]);
});

test("記憶するオフのメモも利用者自身の検索では見つかる", () => {
  const off = note("n-off", "秘密の味噌汁メモ");
  off.sourceDetail = { ...off.sourceDetail, memorize: "0" };
  const { results } = searchHistory({
    notes: [off], conversations: [], kinds: new Set(["note"]), keyword: "味噌汁",
  });
  assert.deepEqual(results.map((r) => r.id), ["n-off"]);
});
