/**
 * カレンダー／履歴の検索（2026-12-16 実機確認で決定）。
 *
 * 種類（書き留める／話す／日記／リアルタイム日記）で絞り、キーワードは
 * 本文検索（空白区切りAND、大文字小文字を区別しない）、全期間を対象に
 * 日付順（新しい順）の一覧を返す純粋関数。データ取得は呼び出し側が行い、
 * ここでは端末内（IndexedDB）の記録だけを材料にする。削除マーカー・
 * 削除overlay下のメモは、呼び出し側が渡す前に除外すること
 * （selectNoteHistoryRows の結果を使う）。
 */
import { conversationEntryTypeOf } from "./conversationEntryKind";
import { noteExcerpt } from "./noteSource";
import type { Conversation, Source } from "./types";

export type HistorySearchKind = "note" | "conversation" | "diary" | "realtime-diary";

export const HISTORY_SEARCH_KIND_LABEL: Record<HistorySearchKind, string> = {
  note: "書き留める",
  conversation: "話す",
  diary: "日記",
  "realtime-diary": "リアルタイム日記",
};

export const HISTORY_SEARCH_KINDS: HistorySearchKind[] = ["note", "conversation", "diary", "realtime-diary"];

/** 結果の上限。これを超えた分は truncated として呼び出し側が案内する。 */
export const HISTORY_SEARCH_LIMIT = 200;

export interface HistorySearchResult {
  kind: HistorySearchKind;
  id: string;
  /** 並び順・表示日付の基準時刻（ISO）。リアルタイム日記は開始時刻。 */
  at: string;
  /** 一覧に出す書き出し（表示用の省略。保存原文とは分離）。 */
  excerpt: string;
  note?: Source;
  conversation?: Conversation;
}

export function historySearchKindOfConversation(conversation: Conversation): HistorySearchKind {
  if (conversation.realtimeDiary) return "realtime-diary";
  return conversationEntryTypeOf(conversation) === "diary" ? "diary" : "conversation";
}

function conversationSearchText(conversation: Conversation): string {
  const parts = [conversation.title ?? "", conversation.realtimeDiary?.text ?? ""];
  for (const turn of conversation.turns) parts.push(turn.content);
  return parts.join("\n");
}

function conversationExcerpt(conversation: Conversation, keywords: string[]): string {
  const candidates = [
    conversation.realtimeDiary?.text ?? "",
    ...conversation.turns.filter((turn) => turn.role === "user").map((turn) => turn.content),
    conversation.title ?? "",
  ];
  for (const candidate of candidates) {
    if (!candidate.trim()) continue;
    if (keywords.length === 0 || keywords.some((keyword) => candidate.toLowerCase().includes(keyword))) {
      return noteExcerpt(candidate, 80);
    }
  }
  return noteExcerpt(candidates.find((candidate) => candidate.trim()) ?? "", 80);
}

export function searchHistory(input: {
  notes: readonly Source[];
  conversations: readonly Conversation[];
  /** 選択中の種類。空なら全種類。 */
  kinds: ReadonlySet<HistorySearchKind>;
  keyword: string;
}): { results: HistorySearchResult[]; truncated: boolean } {
  const keywords = input.keyword.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const kindEnabled = (kind: HistorySearchKind) => input.kinds.size === 0 || input.kinds.has(kind);
  const matches = (text: string) => {
    if (keywords.length === 0) return true;
    const haystack = text.toLowerCase();
    return keywords.every((keyword) => haystack.includes(keyword));
  };

  const results: HistorySearchResult[] = [];
  if (kindEnabled("note")) {
    for (const note of input.notes) {
      if (!matches(note.content)) continue;
      results.push({
        kind: "note",
        id: note.id,
        at: note.createdAt,
        excerpt: noteExcerpt(note.content, 80),
        note,
      });
    }
  }
  for (const conversation of input.conversations) {
    const kind = historySearchKindOfConversation(conversation);
    if (!kindEnabled(kind)) continue;
    if (!matches(conversationSearchText(conversation))) continue;
    results.push({
      kind,
      id: conversation.id,
      at: conversation.startedAt,
      excerpt: conversationExcerpt(conversation, keywords),
      conversation,
    });
  }
  results.sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id));
  return {
    results: results.slice(0, HISTORY_SEARCH_LIMIT),
    truncated: results.length > HISTORY_SEARCH_LIMIT,
  };
}
