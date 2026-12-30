"use client";

import { PanelCloseButton } from "@/components/PanelCloseButton";
import { isSupersededTurn } from "@/lib/aiReplyOutcome";
import { InterruptedTurn } from "@/components/InterruptedTurn";
import { ReplyText } from "@/components/ReplyText";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { decodeTime } from "ulid";
import { formatDiaryStarted, formatDiaryTime } from "@/lib/realtimeDiary";
import DeleteConversationDialog, { type DeleteRequest } from "@/components/DeleteConversationDialog";
import {
  isHistoryDayIndexV2,
  readConversationById,
  readHistoryMonthIndex,
  readMemoriesForDay,
  lookupVaultRegistryRecord,
  readReflectionById,
  truncateHistoryPreview,
  upgradeHistoryDayToV2,
} from "@/lib/vault";
import type { HistoryDayIndex, HistoryDayIndexV2, HistoryMonthIndex } from "@/lib/vault";
import type { Conversation, ConversationTurn, MemoryObject, MemoryType } from "@/lib/types";
import { getJstTodayDateString, getJstYearMonth } from "@/lib/jstDate";
import { JST_TIME_ZONE, addDaysToDateKey, jstDateOf, monthKeyOfDateKey, previousDateKey } from "@/lib/dateModel";
import {
  conversationEntryTypeOf,
  conversationEntryTypeLabel,
  CONVERSATION_ENTRY_KIND_LABEL,
  type ConversationEntryKind,
} from "@/lib/conversationEntryKind";
import { buildReflectionMap, conversationHeading, conversationLogicalDay, filterUnseenKeywords, historyMonthIndexesCoverDay, indexEntryHasConversationOnDay, isNearDuplicateText, memoryDisplayTexts, resolveConversationMemories, resolvePrimaryReflection, selectConversationReflection } from "@/lib/historyConversationCard";
import { getConversation, getMemoryObject } from "@/lib/db";
import { loadSuspendedNoteMemoryIds } from "@/lib/noteMemoryPool";
import { getAllConversations, getAllMemoryObjects, getAllSources, readNoteInvalidationSnapshot, setNoteMemorize } from "@/lib/db";
import DeleteNoteDialog from "@/components/DeleteNoteDialog";
import { HISTORY_SEARCH_KINDS, HISTORY_SEARCH_KIND_LABEL, searchHistory, type HistorySearchKind, type HistorySearchResult } from "@/lib/historySearch";
import { isNoteMemorizeEnabled } from "@/lib/noteSource";
import { isNoteReflecting, loadNoteCaptureAttempts, noteCaptureActivityVersion, requestNoteCapture, subscribeNoteCaptureActivity, type NoteCaptureAttempts } from "@/lib/noteCapture";
import { noteCaptureDiagnostic, noteCurrentMemoriesHaveEventTime, NOTE_CAPTURE_FAILURE_LABEL } from "@/lib/noteReflection";
import { autoResumeNoteCleanupDeletions } from "@/lib/noteCleanup";
import { withVaultWorldRead } from "@/lib/vaultWorldLock";
import type { AIProviderName } from "@/lib/ai/types";
import { applicableOverlayEntry } from "@/lib/noteInvalidation";
import { noteHistoryDays, noteHistoryRowsForDay, selectNoteHistoryRows, type NoteHistoryRow } from "@/lib/noteHistory";
import type { Source } from "@/lib/types";

/** MemoryType（英語の列挙値）をUI表示用の日本語ラベルへ変換する。既存のtypes.tsの語彙のみを使う。 */
const MEMORY_TYPE_LABEL: Record<MemoryType, string> = {
  conversation: "会話",
  diary: "日記",
  idea: "アイデア",
  emotion: "感情",
  goal: "目標",
  person: "人物",
  event: "出来事",
  insight: "気づき",
};

// History上のConversation表示名（「日記」／「会話」）は`conversationEntryTypeLabel`
// （`conversationEntryKind.ts`、Conversation全体を受け取りentryType優先・legacy
// personaはfallback、要件8）を直接使う。以前ここにあった`personaModeLabel`
// （persona単体からの変換）は、2026-10-01のEntry Type / Persona分離により、
// 新規Conversationのcanonical classificationとして不正確になったため削除した。

/**
 * Conversation History（STEP 3、2026-10-01 STEP 3Bで色調整）：entry kind（日記／会話）を
 * 一瞬で識別するための、控えめな視覚区別（card左端の細いborderと、ラベル文字色だけ）。
 * 既存のstone基調のデザインを壊さないよう、card全面やbadgeの塗りつぶしはしない。
 * 新しい色トークンは追加せず、Tailwindの既存パレットを使う最小限の追加にとどめる。
 *
 * 実機（Production）での確認を受け、当初のrose/sky（彩度が高くTsumugiの落ち着いた
 * UIから浮いて見えた）から、よりmutedな色へ変更した：
 * - diary：暖色（amber、dusty brown寄り）。opacityを下げて彩度を抑える。
 * - conversation：寒色（slate、muted blue-gray）。同じくopacityを下げる。
 * 色だけでなくopacityも使い、「色を見れば違いは分かるが、色そのものが最初に
 * 目に入らない」程度に抑える。card全面着色・原色は引き続き使わない。
 */
const ENTRY_KIND_ACCENT: Record<ConversationEntryKind, { text: string; borderLeft: string }> = {
  diary: {
    text: "text-amber-800/80 dark:text-amber-200/70",
    borderLeft: "border-l-amber-700/40 dark:border-l-amber-400/30",
  },
  conversation: {
    text: "text-slate-600/80 dark:text-slate-300/70",
    borderLeft: "border-l-slate-500/40 dark:border-l-slate-400/30",
  },
};

/**
 * 任意の時刻（ISO文字列・epoch ms）から、Asia/Tokyo基準の時刻（HH:MM）だけを取り出す。
 * `jstDateOf`（日付のみ）の時刻版。Conversation card表示用（STEP 3）。
 * 不正な入力の場合はnull（fail-soft。例外は投げない）。
 */
function jstTimeOf(instant: string | number): string | null {
  const date = new Date(instant);
  if (Number.isNaN(date.getTime())) return null;
  const parts = new Intl.DateTimeFormat("ja-JP", {
    timeZone: JST_TIME_ZONE,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? "";
  const hour = get("hour");
  const minute = get("minute");
  if (!hour || !minute) return null;
  return `${hour}:${minute}`;
}

/**
 * ULID（`conversation.id`）の生成時刻からJST時刻を近似する（`jstDateOfUlid`と同じ
 * 考え方）。History Index v2のConversation行は`startedAt`を持たないため、本体を
 * 読まずにConversation card上へ時刻を表示するために使う。decode失敗時はnull。
 */
function jstTimeOfUlid(id: string): string | null {
  try {
    return jstTimeOf(decodeTime(id));
  } catch {
    return null;
  }
}

/** リアルタイム日記のカードの時刻：始めた時刻（本体が無ければULIDの生成時刻）を端末のローカル時刻で */
function diaryCardTime(full: Conversation | undefined, id: string, diaryDate: string): string | null {
  let at = full ? Date.parse(full.startedAt) : NaN;
  if (!Number.isFinite(at)) {
    try { at = decodeTime(id); } catch { return null; }
  }
  return formatDiaryTime(new Date(at), diaryDate);
}

// fallbackConversationTitle・buildReflectionMap（要件4/7）は、`node --test`で検証できる
// よう`src/lib/historyConversationCard.ts`（JSX/DOM非依存の純粋関数）へ分離した。

const WEEKDAY_LABELS = ["日", "月", "火", "水", "木", "金", "土"];

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/**
 * 画面上の「今日」はAsia/Tokyo（JST）基準で判定する（`@/lib/jstDate`、日本時間0:00〜8:59に
 * UTC日付が前日にずれる不具合の修正）。
 *
 * JST日付モデル Phase 1（Logical Date / Storage Bucket分離）：このコンポーネント内で
 * `selectedDay`・カレンダーのマス目・`todayKey()`が表す日付は、すべて**Logical
 * Date**（JST）である。一方、Vault内のMarkdown命名規則・History Indexのkey
 * （`fileNameFor`/`dayFileNameFor`、`src/lib/vault.ts`）は、既存Vaultとの後方互換の
 * ため引き続きUTC基準の日付文字列（**Storage Bucket**）のまま変更していない。
 * そのため、Logical Date 1日分のレコードは、Storage Bucket上ではその日自身と前日
 * （`@/lib/dateModel`の`previousDateKey`）の2つのbucketにまたがって存在しうる。
 * 下記`resolveBucketDayRecords`・`loadLogicalDay`が、この2bucket分をまとめて読み、
 * 各レコードの実時刻からLogical Dateを計算して選び直す（詳細は各関数のコメント参照）。
 */
function todayKey(): string {
  return getJstTodayDateString();
}

function monthKeyOf(year: number, month: number): string {
  return `${year}-${pad2(month)}`;
}

function dayKeyOf(year: number, month: number, day: number): string {
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

/**
 * 日曜始まりの月カレンダーを、週ごと（7列、無い日はnull）の配列として生成する。
 * 外部カレンダーAPI・ライブラリは使わず、`Date`の計算だけで求める（祝日表示は無し）。
 * カレンダーのグリッド自体はユーザーのローカル時刻の「その月」を表示する
 * （Vault側の日付バケット＝UTC基準の日付文字列とは独立した、純粋な表示上の月送り）。
 */
function buildMonthGrid(year: number, month: number): (string | null)[][] {
  const daysInMonth = new Date(year, month, 0).getDate();
  const startWeekday = new Date(year, month - 1, 1).getDay();
  const cells: (string | null)[] = [];
  for (let i = 0; i < startWeekday; i++) cells.push(null);
  for (let day = 1; day <= daysInMonth; day++) cells.push(dayKeyOf(year, month, day));
  while (cells.length % 7 !== 0) cells.push(null);
  const weeks: (string | null)[][] = [];
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));
  return weeks;
}

function addMonths(year: number, month: number, delta: number): { year: number; month: number } {
  const total = year * 12 + (month - 1) + delta;
  return { year: Math.floor(total / 12), month: (total % 12) + 1 };
}

/**
 * Conversation一覧行（History Index v2）。v2の日はHistory Indexの
 * `HistoryConversationSummary`から直接作る（`full`は未設定＝本体未読）。v1
 * fallbackの日はConversation本体を読み終えているため`full`を設定し、詳細表示時に
 * 追加のreadを発生させない。
 *
 * `bucketDay`（JST日付モデル Phase 1追加）：このrowが実際に存在するStorage Bucket
 * （UTC基準の日付文字列。`selectedDay`＝Logical Dateとは別物）。詳細読み込み時に
 * `readConversationById(handle, id, bucketDay)`へそのまま渡す——Vault側の
 * `fileNameFor`/Registryのfallback pathはStorage Bucket基準のため、Logical Date
 * を渡すと誤ったファイル名を組み立ててしまう。
 */
/** 「11月7日」 */
function diaryDayLabel(date: string): string {
  const [, m, d] = date.split("-").map(Number);
  return `${m}月${d}日`;
}

interface ConversationRow {
  id: string;
  modeLabel: string;
  turnCount: number;
  bucketDay: string;
  /** リアルタイム日記の対象日（History Indexか本体から） */
  diaryDate?: string;
  full?: Conversation;
}

/**
 * 通常Memory／Reflection共通の一覧行。`origin`で詳細表示時にどちらの本体read経路
 * （`readMemoriesForDay`+find／`readReflectionById`）を使うかを判定する
 * （`types`だけでは判別できない——通常Memoryも`types`に"insight"を持ちうるため）。
 *
 * `bucketDay`：`ConversationRow`と同じ理由（Storage Bucket、詳細read時のpath解決に使う）。
 * `date`（JST日付モデル Phase 1追加、通常Memoryのみ）：`MemoryObject.date`
 * （Conversation Date）。History Index v2の`HistoryMemorySummary.date`、または
 * v1 fallbackで読んだ本体の`.date`をそのまま持つ。Reflectionは設定しない
 * （ReflectionのLogical Dateは`createdAt`＝生成時刻そのもの、という既存の意味を
 * 変えないため）。`logicalDateOfMemoryRow`参照。
 */
interface MemoryRow {
  id: string;
  types: MemoryType[];
  preview: string;
  createdAt: string;
  date?: string;
  origin: "normal" | "reflection";
  bucketDay: string;
  full?: MemoryObject;
}

/**
 * ConversationのLogical Date（JST）。本体を読み終えている（`full`）場合は
 * `startedAt`から正確に求める。未読（v2の一覧行）の場合は、追加のMarkdown readを
 * 行わず、`id`（ULID）の生成時刻から近似する（`conversation.id`は`conversation.startedAt`
 * とほぼ同時に採番されるため、実務上ずれない。`src/lib/dateModel.ts`の
 * `jstDateOfUlid`コメント参照）。いずれも失敗した場合は`bucketDay`（Storage Bucket）
 * へfail-softにfallbackする（表示上「1日ずれる可能性はあるが、記録自体は必ずどこかに
 * 表示される」ことを優先する）。
 */
function logicalDateOfConversationRow(row: ConversationRow): string {
  return conversationLogicalDay(row.id, row.full?.startedAt, row.bucketDay, row.full?.realtimeDiary?.date ?? row.diaryDate);
}

/**
 * 通常Memory/ReflectionのLogical Date（JST）。
 * - 通常Memory：`Memory.date`（＝Conversation Date、由来Conversationの開始時刻）を
 *   基準にする（`row.date`、または本体を読み終えていれば`row.full.date`）。
 * - Reflection：`createdAt`（生成時刻）を基準にする（既存の意味のまま、変更しない）。
 * いずれもparse失敗時は`bucketDay`へfail-softにfallbackする。
 */
function logicalDateOfMemoryRow(row: MemoryRow): string {
  if (row.origin === "reflection") {
    return jstDateOf(row.createdAt) ?? row.bucketDay;
  }
  const basis = row.full?.date ?? row.date ?? row.createdAt;
  return jstDateOf(basis) ?? row.bucketDay;
}

/** 同一History表示セッション内だけの短期キャッシュ1件分。 */
interface DayCacheEntry {
  conversationRows: ConversationRow[];
  memoryRows: MemoryRow[];
}

/**
 * 「いつ何を話したかを見る場所」という時間軸中心のHistory UI（Vault読込方式の
 * 再設計、History Index v2）。
 *
 * v2の日：`.tsumugi/history/YYYY-MM.json`（月Index）に、一覧表示に必要な軽量データ
 * （Conversationのmode/turnCount、通常Memory/Reflectionのtypes/preview）を直接持つ
 * ため、日付タップ時にVault本体（Conversation/Reflection/通常MemoryのMarkdown）を
 * 一切読まずに一覧を描画できる。
 *
 * v1の日（History Index v2導入より前の既存Vaultで、まだ一度も開かれていない日）：
 * 従来通りid経由でMarkdown本体を読むfallbackで一覧を組み立てる。Vault全体のscan・
 * 月全体のbackfillは行わない——実際にユーザーがその日を開いた時だけ、fallbackで
 * 取得済みのデータ（追加のMarkdown readなし）からv2 entryを組み立て、その日だけを
 * 月Indexへ永続化する（lazy upgrade）。次回以降、アプリを再読み込みしてもその日は
 * v2として即座に表示される。
 *
 * 詳細表示（Conversationの本文turns、通常Memory/Reflectionの本文content）は、
 * 一覧行がタップされた時だけ、その1件分のMarkdownを読む。
 */
export default function HistoryPanel({
  onClose,
  onHome,
  vaultHandle,
  initialMemoryId,
  refreshToken,
  noteReloadToken,
  sessionCapturedMemories = [],
  onRetryReflection,
  onConversationDeleted,
  onOpenNote,
  onNoteMemoriesCaptured,
  onTrackMemoryTask,
  onRequestVaultFlush,
}: {
  onClose: () => void;
  /** ホームへ直接戻る（下部バー左下）。×は一つ戻る（詳細→一覧、一覧→閉じる） */
  onHome?: () => void;
  /**
   * ChatScreen.tsx側の既存Vault state（変更なし）をそのまま渡してもらうだけ。
   * このコンポーネント自身はVault切替ロジックを一切持たない——propが変わった
   * （＝別Vaultへ切り替わった）ことだけを検知して、表示状態を作り直す。
   */
  vaultHandle: FileSystemDirectoryHandle | null;
  /** 「記憶しました」カードの「詳細を見る」から開かれた場合のみ渡される。渡された場合は
   * 今日の日付を開いた上で、該当するMemoryObjectの詳細を直接開く。 */
  initialMemoryId?: string;
  /** 手動restore等でVault内容がIndexedDBへ反映された場合に、ChatScreen側で
   * インクリメントされるカウンタ。渡された場合、現在表示中の月・日を読み直すきっかけに
   * 使う（値自体に意味は無い）。 */
  refreshToken?: number;
  /**
   * 履歴の上に重ねた書き留める（メモ詳細の「編集する」）を閉じたときに
   * インクリメントされるカウンタ。メモ行と開いているメモ詳細だけを
   * 読み直す（refreshTokenと違い、選択状態・検索・スクロール位置は残す）。
   */
  noteReloadToken?: number;
  /**
   * 「今日」だけの安全な例外的マージ用（Step 1で検討した設計の、必要最小限の実装）。
   * Vault write（`awaitVaultSync=false`）が完了する前でも、ユーザー操作の完了と
   * 同時にIndexedDBへは既に保存されているCapture結果（ChatScreen.tsxの
   * `sessionCapturedMemories` stateをそのまま渡してもらう）。IndexedDBを新たに
   * 読み込むことはせず、既に手元にあるReact stateを描画時にマージするだけ
   * （IndexedDB全件取得は行わない。今日の日付のものだけを対象にidで重複排除する）。
   */
  sessionCapturedMemories?: MemoryObject[];
  /**
   * 入り口再編・単位1：終了時に振り返りが未生成のまま残った会話
   * （reflectionPending）の再試行。ChatScreen側がCapture再実行→条件判定→
   * 生成までを行う。true＝未生成状態が解消した（生成済み、または条件を
   * 満たさないことが確定した）。
   */
  onRetryReflection?: (conversationId: string) => Promise<boolean>;
  /** 会話の削除が完了した（または途中まで進んだ）とき。ChatScreen側が、保持している表示用の状態を整理し、一覧を読み直させる。 */
  onConversationDeleted?: (conversationId: string | undefined) => void;
  /**
   * メモ詳細の「編集する」導線（入り口再編・単位5）。編集自体は既存の
   * NotePanel経路へつなぐため、ChatScreen側で履歴を閉じてNotePanelを
   * そのメモのエディタで開く。渡されなければ編集ボタンは出さない。
   */
  onOpenNote?: (noteId: string) => void;
  /** メモ詳細の「記憶する」切替・Memory形成再試行の送り先AI（NotePanelと同じ条件）。 */
  provider?: AIProviderName;
  /** Memory化が着地したときの後処理（Vault flush・Connect・Revisit生成）。 */
  onNoteMemoriesCaptured?: (memories: MemoryObject[]) => void;
  /** ノートCaptureをVault切替drainへ登録する（単位3 P1修正と同じ理由）。 */
  onTrackMemoryTask?: <T>(promise: Promise<T>) => Promise<T>;
  /** Vault projectionの駆動依頼（メモ詳細の削除・スイッチ切替後）。 */
  onRequestVaultFlush?: () => void;
}) {
  const [waTheme] = useState(() => typeof document !== "undefined" && document.documentElement.dataset.theme !== "old");
  const [viewYear, setViewYear] = useState(() => getJstYearMonth().year);
  const [viewMonth, setViewMonth] = useState(() => getJstYearMonth().month);
  const [selectedDay, setSelectedDay] = useState<string | null>(todayKey());
  /**
   * visibilitychange時に「JSTの今日が変わったか」を判定するための、直近に把握していた
   * JST今日の日付。ユーザーが過去の月・日を意図的に閲覧している場合は、日付が変わっても
   * 表示を今日へ強制的に戻さないための基準値として使う（後述のuseEffect参照）。
   */
  const lastKnownTodayRef = useRef(todayKey());
  const [selectedMemory, setSelectedMemory] = useState<MemoryObject | null>(null);
  const [selectedConversation, setSelectedConversation] = useState<Conversation | null>(null);
  /** 「削除」ダイアログ。削除の対象は常に「その記録の元になった会話全体」（会話単位の削除に一本化）。 */
  const [deleteRequest, setDeleteRequest] = useState<DeleteRequest | null>(null);
  /**
   * Conversation History（STEP 3、要件10）：Conversation detail内の「会話全文を見る」。
   * trueの間だけraw Conversation（既存のturns＋HistoryTurnBubble表示、Layer 3）を見せる。
   * `selectedConversation`が変わる・クリアされる全箇所で、既存のfalseへ一緒にリセットする
   * （詳細は各setSelectedConversation呼び出し箇所のコメント参照）。
   */
  const [rawConversationView, setRawConversationView] = useState(false);
  /** 振り返り再試行（入り口再編・単位1）の実行中／直近の失敗。対象会話が変わったら失敗表示は消す。 */
  const [retryingReflection, setRetryingReflection] = useState(false);
  const [reflectionRetryFailedFor, setReflectionRetryFailedFor] = useState<string | null>(null);
  /**
   * 振り返りがある会話の詳細で、個別の記憶を開いて見せている会話ID
   * （2026-12-26：振り返りと記憶がほぼ同じ内容で並ぶため、振り返りを主に見せて
   * 記憶は畳む。会話が変わればIDが一致しなくなり、自然に畳んだ状態へ戻る）。
   */
  const [expandedMemoriesFor, setExpandedMemoriesFor] = useState<string | null>(null);
  /**
   * Conversation History（STEP 3、要件3/5/7、2026-10-01修正）：選択中の日のConversation
   * card・detailへ表示するための、本体（title・persona・turns）とReflectionの、
   * オンデマンド読み込み結果だけを持つ生state。`id`で一度読み終えた
   * （成功／失敗問わず）行はキーとして記録され、二重読み込み・無限retryを防ぐ
   * （失敗時は値をnullとして記録し、「未試行」とは区別する）。ここには`effect`からしか
   * 書き込まない（常に非同期read結果の反映としてのみ`setState`する——早期returnでの
   * 同期的な`setState`はしない。react-hooks/set-state-in-effect対応）。
   * 実際にcard/detailが参照する値（canonical source、要件5）は、下記の
   * `conversationFullById`/`reflectionByConversationId`（このstateとHistory Index v2の
   * 軽量行から導出するderived value）であり、この生state自体を直接は参照しない。
   */
  const [fetchedConversationById, setFetchedConversationById] = useState<Map<string, Conversation | null>>(new Map());
  const [fetchedReflectionById, setFetchedReflectionById] = useState<Map<string, MemoryObject | null>>(new Map());
  /**
   * Conversation History v1：詳細を開いたConversationの、primary relation（`Conversation.memoryObjectIds`→Reflection）で
   * 解決した結果（解決できなかった場合はnull。キーが無い間は解決中）。READ ONLY。`effect`の非同期読み取り結果からだけ更新する。
   */
  const [primaryReflectionByConversationId, setPrimaryReflectionByConversationId] = useState<Map<string, MemoryObject | null>>(new Map());
  /** Conversation History v2：「会話」Conversationの詳細に出す通常Memory（`memoryObjectIds`から解決。READ ONLY）。 */
  const [memoriesByConversationId, setMemoriesByConversationId] = useState<Map<string, MemoryObject[]>>(new Map());

  const [monthIndex, setMonthIndex] = useState<HistoryMonthIndex | null>(null);
  /**
   * JST日付モデル Phase 1追加：表示中の月（`viewYear`/`viewMonth`、Logical Date基準）の
   * 1つ前の月のStorage Bucket月Index。月初日（Logical Dateの1日）のLogical Dateを
   * 解決するには、前日にあたるStorage Bucket（前月最終日になりうる）も見る必要があるため
   * （`previousDateKey`/`resolveBucketDayRecords`参照）。`monthIndex`と同じ読み込み
   * effectでペアとして取得・破棄する。
   */
  const [prevMonthIndex, setPrevMonthIndex] = useState<HistoryMonthIndex | null>(null);
  /** 翌月の月Index：月末日のリアルタイム日記は、端末の時間帯によって翌月1日のStorage Bucketにある（対象日は月末日） */
  const [nextMonthIndex, setNextMonthIndex] = useState<HistoryMonthIndex | null>(null);
  const [monthLoading, setMonthLoading] = useState(true);
  /**
   * 現在保持している月Index一式が「どのVault・表示月・refreshTokenに対して
   * 取得済みか」。月IndexのsetStateと同じタイミングでのみ更新する。
   * 日付詳細effectは、選択日と表示月が同時に変わる経路（検索結果を開く、
   * 日付跨ぎで今日へ進む等）やVault切替・refreshToken変化の直後のコミットでも
   * 古い月IndexとmonthLoading=falseのまま走りうるため、monthLoadingだけでは
   * 「対象月の索引が揃った」ことを判定できない（PR #128 Codex P2）。
   * このキーと表示状態が一致し、かつ選択日の全bucket月が取得済みになるまで
   * 日付詳細の読み込みを開始しない。
   */
  const [loadedMonthKey, setLoadedMonthKey] = useState<{
    handle: FileSystemDirectoryHandle;
    year: number;
    month: number;
    refreshToken: number | undefined;
  } | null>(null);
  const [conversationRows, setConversationRows] = useState<ConversationRow[]>([]);
  const [memoryRows, setMemoryRows] = useState<MemoryRow[]>([]);
  /**
   * 「書き留める」メモの表示行（入り口再編・単位5）。メモは端末内
   * （IndexedDB）が正であり、Vault projectionの完了を待たずに表示する。
   * 保存先が未接続でもメモだけはカレンダー・履歴に出る（書き留める自体が
   * 保存先なしで成立するため）。削除マーカー・削除overlay下のメモは
   * selectNoteHistoryRows が除外する。
   */
  const [noteRows, setNoteRows] = useState<NoteHistoryRow[]>([]);
  /** メモ詳細（原文全体の閲覧）。開いている間だけ保持する。 */
  const [selectedNote, setSelectedNote] = useState<Source | null>(null);
  /** メモ詳細の削除確認ダイアログ（件数つき、DeleteNoteDialog共用）。 */
  const [noteDeleteOpen, setNoteDeleteOpen] = useState(false);
  /** Memory化の試行記録（メモ詳細の失敗表示・手動再試行の判定用）。 */
  const [noteCaptureAttempts, setNoteCaptureAttempts] = useState<NoteCaptureAttempts>({});
  /** 現行世代Memoryに日付（eventTime）があるか。メモ詳細の診断表示用。 */
  const [noteHasEventTime, setNoteHasEventTime] = useState<Record<string, boolean>>({});
  /** 検索（2026-12-16決定）：キーワードと種類チップ。どちらか有効なら検索結果一覧を表示する。 */
  const [searchKeyword, setSearchKeyword] = useState("");
  const [searchKinds, setSearchKinds] = useState<ReadonlySet<HistorySearchKind>>(new Set());
  /**
   * 検索モード（カレンダーを畳んだ状態）。検索入力へのフォーカス、または
   * キーワード／種類チップの有効化で入る。抜ける条件は下のcalendarCollapsed参照。
   */
  const [searchMode, setSearchMode] = useState(false);
  const panelRootRef = useRef<HTMLDivElement>(null);
  // Safariではボタンをタップしてもフォーカスが移らず、検索入力のblurで
  // relatedTargetがnullになる。パネル内ポインタ操作の直後なら、パネル外へ
  // 出たとは扱わない（カレンダー復帰のレイアウトずれでタップが外れるため）。
  const pointerInsidePanelAtRef = useRef(0);
  /**
   * 一覧→詳細→戻るで選択した場所へ戻るためのスクロール復元（オーナー観測
   * 2026-12-20：戻ると一番上に戻ってしまい、その次、その次と見ていけない）。
   * 検索結果一覧と日付一覧は別のスクロール容器で、詳細表示中は一覧が
   * アンマウントされる／内容が差し替わって位置が失われるため、開いた項目と
   * その画面内位置（容器上端からの距離）を記録し、一覧へ戻った時点で同じ
   * 位置へ合わせる。項目が削除・伝播で消えていたら一番上へ戻す。
   */
  const searchScrollRef = useRef<HTMLDivElement>(null);
  const dayScrollRef = useRef<HTMLDivElement>(null);
  const pendingListRestoreRef = useRef<{
    container: "search" | "day";
    itemKey: string;
    itemOffset: number;
  } | null>(null);
  const captureListScroll = (
    container: "search" | "day",
    itemKey: string,
    event: React.MouseEvent<HTMLButtonElement>
  ) => {
    const scrollElement = container === "search" ? searchScrollRef.current : dayScrollRef.current;
    if (!scrollElement) return;
    pendingListRestoreRef.current = {
      container,
      itemKey,
      itemOffset: event.currentTarget.getBoundingClientRect().top - scrollElement.getBoundingClientRect().top,
    };
  };
  /** 検索用に読み込んだ全期間の会話（端末内）。検索が有効な間だけ保持する。 */
  const [searchConversations, setSearchConversations] = useState<Conversation[] | null>(null);
  const [dayLoading, setDayLoading] = useState(false);
  /** 一覧行タップ時のオンデマンド詳細読み込み中だけtrue（v2の日、または本体未読の行）。 */
  const [detailLoading, setDetailLoading] = useState(false);
  /**
   * 実機不具合対応（原則B）：一覧行をタップしたが本体を読めなかった場合にtrue。
   * History上には行として残っている（存在した記録）にもかかわらず読めない場合、
   * 無言で何も起きなかったように見せず「この記録は現在開けません。」とだけ表示する。
   *
   * Codex監査対応（M1）：read failureは、Registry statusがok以外・ファイル不存在・
   * 権限/I-O失敗・parse失敗・day-file内に対象recordが存在しない、等の複数の原因が
   * null/空の戻り値へ集約されており、History側では実際の原因を判別できない。
   * そのため原因を断定する文言や、解決手段の無い「設定を開く」導線は出さない
   * （以前は「Vaultを再同期してください」と案内していたが、Settingsには対応する
   * 復旧操作が無く誤誘導だったため削除した）。
   */
  const [detailUnavailable, setDetailUnavailable] = useState(false);

  /**
   * 実機不具合対応（stale detail修正）：`refreshToken`（Vault再同期完了時等に
   * ChatScreen側でインクリメントされる）が変わった時点で、直前に開いていた
   * detail画面のstateをリセットする。理由：`refreshToken`変化を検知する
   * 既存effect（下記、月/日一覧の再取得用）は`conversationRows`/`memoryRows`等
   * 一覧側のstateしか更新せず、`selectedConversation`/`selectedMemory`/
   * `detailUnavailable`（1行タップ時にだけ設定される、detail画面固有のstate）は
   * 一切触れない。そのため、「この記録は現在開けません。」を表示したまま裏で
   * Vault側の状態が解決してHistoryへ戻ると、この画面には古いエラー表示が残り
   * 続けていた。自動的な再オープンは行わない（「戻る」を押して行を選び直せば
   * 最新状態で読み直される）——ここでは古い状態を残さないことだけを保証する。
   */
  useEffect(() => {
    setDetailUnavailable(false);
    setSelectedConversation(null);
    setSelectedMemory(null);
    setSelectedNote(null);
    setRawConversationView(false);
  }, [refreshToken]);

  /**
   * メモ行の読み込み（単位5）。マウント時・refreshToken変化時・保存先切替時に
   * 端末内のSourceと削除overlayを読み直す。読み込み失敗時はメモ行を空にする
   * （会話・日記の表示は止めない）。
   */
  // reloadNoteRowsの競合対策：後から始めた読み直しだけを反映する。切替・削除の
  // 前に始めた読み直しが後から解決して、古い本文・古い「記憶する」状態で
  // 詳細表示を上書きしないようにする。
  const noteReloadRequestRef = useRef(0);
  const reloadNoteRows = async () => {
    const requestId = ++noteReloadRequestRef.current;
    try {
      const [sources, gate, attempts, memories] = await Promise.all([
        getAllSources(),
        readNoteInvalidationSnapshot(),
        loadNoteCaptureAttempts(),
        getAllMemoryObjects(),
      ]);
      if (noteReloadRequestRef.current !== requestId) return; // 後発の読み直しが優先
      const deletedIds = new Set(
        sources.filter((s) => applicableOverlayEntry(gate.overlay, gate.vaultId, s.id)?.kind === "deleted").map((s) => s.id)
      );
      setNoteRows(selectNoteHistoryRows(sources, deletedIds));
      setNoteCaptureAttempts(attempts);
      const memoriesById = new Map((memories ?? []).map((memory) => [memory.id, memory]));
      setNoteHasEventTime(
        Object.fromEntries(sources.map((source) => [source.id, noteCurrentMemoriesHaveEventTime(source, memoriesById)]))
      );
      // 開いているメモ詳細が削除伝播・外部変更で通常表示から外れたら閉じる
      // （PR #128 Codex P2：背景の削除伝播後に古い本文を表示し続けない）。
      // ただし切替・編集の確定結果より古い版（updatedAtが前）では上書きしない
      // （読み直しの開始が確定前で、解決だけが後になった場合の巻き戻し防止）。
      setSelectedNote((current) => {
        if (!current) return current;
        const fresh = sources.find((source) => source.id === current.id);
        if (!fresh || deletedIds.has(current.id)) return null;
        return fresh.updatedAt >= current.updatedAt ? fresh : current;
      });
    } catch (error) {
      if (noteReloadRequestRef.current !== requestId) return;
      console.error("Failed to load notes for history", error);
      setNoteRows([]);
    }
  };
  // メモCaptureの開始・終了を購読する（PR #128 Codex P2）。メモを閉じた後の
  // Capture進行中に履歴を開くと、失敗しても試行記録が再取得されず、履歴を
  // 開き直すまで「記憶に反映できていません」と再試行ボタンが出なかった。
  const captureActivityVersion = useSyncExternalStore(subscribeNoteCaptureActivity, noteCaptureActivityVersion, noteCaptureActivityVersion);
  useEffect(() => {
    void reloadNoteRows();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vaultHandle, refreshToken, captureActivityVersion, noteReloadToken]);

  const searchActive = searchKeyword.trim() !== "" || searchKinds.size > 0;
  /**
   * 検索中はカレンダーを畳む（オーナー観測2026-12-20：スマホで検索入力を始めると
   * キーボードで検索結果が見えない）。フォーカスした時点で畳むのは、入力が始まる
   * 前からキーボードが結果領域を覆うため。種類チップだけの検索でも結果を広く
   * 見せるため、検索が有効になったら検索モードへ入る。
   *
   * 抜ける条件：入力が空で、フォーカスがパネル外へ移ったとき。パネル内の
   * カードやチップをタップした瞬間にカレンダーが戻ると、レイアウトがずれて
   * タップが外れるため、パネル内へのフォーカス移動では戻さない。検索が
   * 有効なままのときは、下部バーの×（一段戻る）で検索を終えてカレンダーを戻す。
   */
  const calendarCollapsed = searchMode;
  useEffect(() => {
    if (searchActive) setSearchMode(true);
  }, [searchActive]);
  useEffect(() => {
    if (!searchActive) {
      setSearchConversations(null);
      return;
    }
    let cancelled = false;
    void getAllConversations()
      .then((conversations) => {
        if (!cancelled) setSearchConversations(conversations);
      })
      .catch((error) => {
        console.error("Failed to load conversations for history search", error);
        if (!cancelled) setSearchConversations([]);
      });
    return () => {
      cancelled = true;
    };
  }, [searchActive, refreshToken]);

  const searchResults = useMemo(() => {
    if (!searchActive) return null;
    return searchHistory({
      // 削除マーカー・削除overlay下のメモは noteRows の時点で除外済み
      notes: noteRows.map((row) => row.source),
      conversations: searchConversations ?? [],
      kinds: searchKinds,
      keyword: searchKeyword,
    });
  }, [searchActive, noteRows, searchConversations, searchKinds, searchKeyword]);

  const toggleSearchKinds = (kinds: HistorySearchKind[]) => {
    setSearchKinds((prev) => {
      const next = new Set(prev);
      const allActive = kinds.every((kind) => next.has(kind));
      for (const kind of kinds) {
        if (allActive) next.delete(kind);
        else next.add(kind);
      }
      return next;
    });
  };
  // wa試行テーマ（オーナー指摘2026-12-29）：検索の下の種別は凡例ではなく、
  // デモ通り 話す／書き留める／日記 の3チップで絞り込めるボタンにする。
  // 日記チップは既存の diary と realtime-diary をまとめて切り替えるだけで、
  // 絞り込み自体は既存の searchKinds のまま。フラグなしは従来の4チップ。
  const searchKindChips: { key: string; label: string; kinds: HistorySearchKind[] }[] = waTheme
    ? [
        { key: "conversation", label: "話す", kinds: ["conversation"] },
        { key: "note", label: "書き留める", kinds: ["note"] },
        { key: "diary", label: "日記", kinds: ["diary", "realtime-diary"] },
      ]
    : HISTORY_SEARCH_KINDS.map((kind) => ({ key: kind, label: HISTORY_SEARCH_KIND_LABEL[kind], kinds: [kind] }));

  const openSearchResult = (result: HistorySearchResult) => {
    setDetailUnavailable(false);
    setRawConversationView(false);
    if (result.kind === "note" && result.note) {
      setSelectedConversation(null);
      setSelectedMemory(null);
      setSelectedNote(result.note);
      const day = jstDateOf(result.note.createdAt);
      if (day) {
        setSelectedDay(day);
        setViewYear(Number(day.slice(0, 4)));
        setViewMonth(Number(day.slice(5, 7)));
      }
      return;
    }
    if (result.conversation) {
      const conversation = result.conversation;
      setSelectedNote(null);
      setSelectedMemory(null);
      const day = conversationLogicalDay(conversation.id, conversation.startedAt, jstDateOf(conversation.startedAt) ?? todayKey(), conversation.realtimeDiary?.date);
      setSelectedDay(day);
      setViewYear(Number(day.slice(0, 4)));
      setViewMonth(Number(day.slice(5, 7)));
      setSelectedConversation(conversation);
    }
  };

  /** メモ詳細の「記憶する」スイッチ（NotePanelと同じ意味・同じ永続化経路）。 */
  const toggleNoteMemorize = async (note: Source, enabled: boolean) => {
    try {
      const result = await withVaultWorldRead(() => setNoteMemorize(note.id, enabled));
      if (result.outcome === "refused") return;
      setSelectedNote(result.source);
      onRequestVaultFlush?.();
      if (!enabled) {
        void autoResumeNoteCleanupDeletions().catch(() => { /* held safely; retried on the next trigger */ });
      } else {
        const capture = requestNoteCapture(result.source.id, { trigger: "explicit", onCaptured: onNoteMemoriesCaptured });
        void (onTrackMemoryTask ? onTrackMemoryTask(capture) : capture).then(() => {
          void reloadNoteRows();
        });
      }
      void reloadNoteRows();
    } catch (error) {
      console.error("Failed to toggle note memorize", error);
    }
  };

  /** メモ詳細からのMemory形成手動再試行（失敗時のみ表示）。 */
  const retryNoteCapture = async (note: Source) => {
    const capture = requestNoteCapture(note.id, { trigger: "explicit", onCaptured: onNoteMemoriesCaptured });
    await (onTrackMemoryTask ? onTrackMemoryTask(capture) : capture);
    void reloadNoteRows();
  };

  // race対策：月Index読み込み・日付詳細読み込み・詳細（Conversation/Memory本体）読み込み
  // それぞれについて、呼び出しごとにインクリメントするリクエストID。resolve/reject時に
  // 「今も自分が最新の要求か」を確認してからsetStateすることで、月移動・日付切替・
  // Vault切替の後に旧readが遅れて完了しても新しい画面へ混入しない（H4のepoch/generation
  // のような大掛かりな仕組みは使わず、このコンポーネント内で完結する最小限の
  // cancellationトークン）。
  const monthRequestRef = useRef(0);
  const dayRequestRef = useRef(0);
  const detailRequestRef = useRef(0);
  // 同一History表示セッション（このコンポーネントがマウントされている間）だけの
  // 短期メモリキャッシュ。History Index・Vaultデータそのものを置き換えるものではなく、
  // 「A→B→A」のように同じ日を行き来した際にVault I/Oを省略するためだけの一時キャッシュ。
  // アンマウントで自然に消える（この変数自体がuseRefの初期値として再生成される）。
  const dayCacheRef = useRef<Map<string, DayCacheEntry>>(new Map());
  // 現在選択中の日について、日付詳細の実読み込みeffectを走らせる必要が無い
  // （＝dayCacheRefにヒットした、またはvaultHandle/selectedDayが無い）ことを示す
  // フラグ。日付リセットeffectが同期的に設定し、直後に同一コミット内で走る
  // 読み込みeffectがこれを見て自身のfetchを省略する。
  const skipDayFetchRef = useRef(false);
  // vaultHandleが実際に変わった（別Vaultへ切替）ことを検知するためだけの参照。
  const previousVaultHandleRef = useRef<FileSystemDirectoryHandle | null>(null);
  // Vault切替を検知するたびに増やす、このコンポーネント内だけの世代カウンタ。
  // 切替直後、リセットしたviewYear/viewMonthへReact stateが追いつくまでの間に
  // 同じ月Indexを2回読んでしまわないようにするための重複排除キー
  // （`${vaultGeneration}:${year}-${month}:${refreshToken}`）に使う。
  const vaultGenerationRef = useRef(0);
  const lastMonthFetchKeyRef = useRef<string>("");
  // initialMemoryIdは「一度だけ」該当日を見つけて開く用途のため、既に処理済みなら
  // 再度自動オープンしない（ユーザーが手動で別のMemoryを開いた後に、古いターゲットへ
  // 引き戻さないため）。vaultHandleが変わった場合はpropの値へ再度リセットする。
  const pendingInitialMemoryIdRef = useRef<string | undefined>(initialMemoryId);
  // dayCacheRefを「vaultHandleまたはrefreshTokenが実際に変わった時」だけ丸ごと破棄する
  // ための直前値の記録（selectedDayだけが変わった場合はキャッシュを破棄しない——
  // それこそがこのキャッシュの存在意義であるA→B→Aの再訪高速化のため）。
  const previousVaultHandleForCacheRef = useRef<FileSystemDirectoryHandle | null>(null);
  const previousRefreshTokenForCacheRef = useRef<number | undefined>(refreshToken);

  /**
   * Vault境界の安全性＋月Index二重読込の解消：vaultHandleが変わった（別Vaultへ切替）
   * 瞬間、旧Vaultの表示が一切残らないよう月・詳細選択をリセットしてから、今月の
   * month indexを読み直す。
   *
   * Vault切替を検知した場合は「今月」をこのeffectの実行内でローカル変数として直接
   * 計算し、setViewYear/setViewMonth（stateへの反映は次のレンダーまで遅れる）を
   * 待たずに、その場でその月のmonth indexを読む。setViewYear/setViewMonthの反映に
   * より同じ内容でこのeffectが再度呼ばれても、`lastMonthFetchKeyRef`（vault世代＋
   * 年月＋refreshTokenの組）で重複読込を検知して読み直さない。通常の前月/翌月移動・
   * refreshTokenによる再読込はキーが変わるため従来通り正しく再読込される。
   *
   * H4のepoch/world isolationには一切触れない——このコンポーネントはVault切替の
   * 成否判定を行わず、ChatScreen.tsx側で既に確定した`vaultHandle`をそのまま信頼する。
   */
  useEffect(() => {
    if (!vaultHandle) {
      previousVaultHandleRef.current = null;
      lastMonthFetchKeyRef.current = "";
      monthRequestRef.current += 1;
      setMonthIndex(null);
      setPrevMonthIndex(null);
      setNextMonthIndex(null);
      setLoadedMonthKey(null);
      setMonthLoading(false);
      return;
    }

    const vaultChanged = previousVaultHandleRef.current !== vaultHandle;
    previousVaultHandleRef.current = vaultHandle;

    let targetYear = viewYear;
    let targetMonth = viewMonth;

    if (vaultChanged) {
      vaultGenerationRef.current += 1;
      // JST日付モデル Phase 1修正：以前は`new Date().getFullYear()/getMonth()`という
      // 端末のローカルタイムゾーン基準の「今月」を使っていた（デバイスが海外時間帯に
      // 設定されている場合、JSTの「今月」とずれうる）。Logical Dateは常にJST基準の
      // ため、ここも`getJstYearMonth()`に揃える。
      const jstNow = getJstYearMonth();
      targetYear = jstNow.year;
      targetMonth = jstNow.month;
      setSelectedDay(todayKey());
      setSelectedMemory(null);
      setSelectedConversation(null);
      setSelectedNote(null);
      setRawConversationView(false);
      setDetailUnavailable(false);
      setMonthIndex(null);
      setPrevMonthIndex(null);
      setNextMonthIndex(null);
      setLoadedMonthKey(null);
      pendingInitialMemoryIdRef.current = initialMemoryId;
      if (targetYear !== viewYear || targetMonth !== viewMonth) {
        setViewYear(targetYear);
        setViewMonth(targetMonth);
      }
    }

    const fetchKey = `${vaultGenerationRef.current}:${targetYear}-${targetMonth}:${refreshToken ?? 0}`;
    if (fetchKey === lastMonthFetchKeyRef.current) return; // 直前と同じ内容の重複読込を防ぐ
    lastMonthFetchKeyRef.current = fetchKey;

    const requestId = ++monthRequestRef.current;
    const handle = vaultHandle;
    // JST日付モデル Phase 1：前月のStorage Bucket月Indexも合わせて読む（月初日の
    // Logical Dateが前月最終日のStorage Bucketに属しうるため。`prevMonthIndex`の
    // コメント参照）。取得失敗時はその月に記録が無いのと同じ扱い（月末境界のみ影響、
    // 詳細な安全側の扱いは`monthLoading`ガードで既存の日詳細effectに委ねる）。
    const prevYearMonth = addMonths(targetYear, targetMonth, -1);
    const nextYearMonth = addMonths(targetYear, targetMonth, 1);
    setMonthLoading(true);
    Promise.all([
      readHistoryMonthIndex(handle, monthKeyOf(targetYear, targetMonth)),
      readHistoryMonthIndex(handle, monthKeyOf(prevYearMonth.year, prevYearMonth.month)),
      readHistoryMonthIndex(handle, monthKeyOf(nextYearMonth.year, nextYearMonth.month)),
    ])
      .then(([index, prevIndex, nextIndex]) => {
        if (monthRequestRef.current !== requestId) return; // 月移動／Vault切替で既に無効化された要求
        setMonthIndex(index);
        setPrevMonthIndex(prevIndex);
        setNextMonthIndex(nextIndex);
        // 索引一式と「取得済み」キーを同じコミットで揃える。日付詳細effectは
        // このキーが現在の表示状態と一致するまで開始しない（loadedMonthKey参照）。
        setLoadedMonthKey({ handle, year: targetYear, month: targetMonth, refreshToken });
        setMonthLoading(false);
      })
      .catch((error) => {
        if (monthRequestRef.current !== requestId) return;
        console.error("Failed to load history month index", error);
        setMonthIndex(null);
        setPrevMonthIndex(null);
        setNextMonthIndex(null);
        // 取得失敗時は「取得済み」にしない。索引なしで日付詳細を解決すると
        // v1索引のIDを空と誤認して不完全なv2化を招くため、読み込み中表示の
        // まま止める（readHistoryMonthIndex自体は失敗を空索引へfallbackする
        // ため、通常この経路には入らない）。
        setLoadedMonthKey(null);
        setMonthLoading(false);
      });
    // initialMemoryIdは「vaultHandleが変わった時にリセットする」という目的だけで
    // 参照しており、依存に含めるとinitialMemoryIdの変化のたびに月・日表示まで
    // リセットしてしまうため、意図的に依存配列から外す。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vaultHandle, viewYear, viewMonth, refreshToken]);

  /**
   * PWAがバックグラウンドから復帰した際（`visibilitychange`でhidden→visibleになった時）に、
   * JST基準の「今日」が変わっていないかを確認する（`useState`の初期値はmount時に固定され、
   * 自動では再計算されないため）。`setInterval`によるポーリングは行わない。
   *
   * 日付が変わっていた場合でも、無条件に「今日」へ表示を戻すことはしない。ユーザーが
   * 過去の月・日を意図的に閲覧中の場合（例：9/10を見ている最中に日付が9/17へ進んだ場合）は
   * 表示を変更しない。「今日」を見ていた（＝表示中のviewYear/viewMonth/selectedDayが、
   * 直前まで把握していた今日の日付と一致していた）場合にのみ、新しい今日へ表示を進める
   * （例：9/16を「今日」として見ていた状態で日付が9/17に変わった場合は9/17へ進める）。
   */
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState !== "visible") return;

      const previousToday = lastKnownTodayRef.current;
      const newToday = todayKey();
      if (newToday === previousToday) return;

      const [previousYear, previousMonth] = previousToday.split("-").map(Number);
      const wasFollowingToday = viewYear === previousYear && viewMonth === previousMonth && selectedDay === previousToday;

      lastKnownTodayRef.current = newToday;

      if (wasFollowingToday) {
        const { year: newYear, month: newMonth } = getJstYearMonth();
        setViewYear(newYear);
        setViewMonth(newMonth);
        setSelectedDay(newToday);
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => document.removeEventListener("visibilitychange", handleVisibilityChange);
  }, [viewYear, viewMonth, selectedDay]);

  /**
   * 日付詳細読み込み・その1（リセット＋キャッシュ確認）：選択日／Vault／refreshTokenが
   * 変わるたびに走る。
   *
   * キャッシュ（`dayCacheRef`、同一History表示セッション内だけの短期メモリキャッシュ。
   * History Index・Vaultデータそのものを置き換えるものではない）は、vaultHandleまたは
   * refreshTokenが実際に変わった場合だけ丸ごと破棄する（selectedDayだけの変化では
   * 破棄しない——これがA→B→Aの再訪でVault I/Oを省略できる理由そのもの）。
   *
   * 選択日がキャッシュにヒットすれば、Vaultへは一切アクセスせずその場でstateを復元し、
   * `dayLoading`をtrueへ戻さない（要求通り、既読日の再表示は即時）。ヒットしなければ
   * 状態をクリアしてdayLoadingをtrueにし、`skipDayFetchRef`をfalseにして下の
   * 読み込みeffectに実際の解決（v2直読み、またはv1 fallback）を行わせる。
   */
  useEffect(() => {
    const cacheInvalidated =
      previousVaultHandleForCacheRef.current !== vaultHandle || previousRefreshTokenForCacheRef.current !== refreshToken;
    previousVaultHandleForCacheRef.current = vaultHandle;
    previousRefreshTokenForCacheRef.current = refreshToken;
    if (cacheInvalidated) {
      dayCacheRef.current.clear();
    }

    dayRequestRef.current += 1;
    detailRequestRef.current += 1; // 進行中のオンデマンド詳細readも無効化する

    if (!vaultHandle || !selectedDay) {
      skipDayFetchRef.current = true;
      setConversationRows([]);
      setMemoryRows([]);
      setDayLoading(false);
      return;
    }

    const cached = dayCacheRef.current.get(selectedDay);
    if (cached) {
      skipDayFetchRef.current = true;
      setConversationRows(cached.conversationRows);
      setMemoryRows(cached.memoryRows);
      setDayLoading(false);
      return;
    }

    skipDayFetchRef.current = false;
    setConversationRows([]);
    setMemoryRows([]);
    setDayLoading(true);
  }, [vaultHandle, selectedDay, refreshToken]);

  /**
   * 日付詳細読み込み・その2（解決、JST日付モデル Phase 1で全面改訂）：`selectedDay`は
   * Logical Date（JST）。この1日分の記録は、Storage Bucket上では`selectedDay`自身と
   * その前日（`previousDateKey`、JST 0:00〜8:59台の記録が置かれるbucket）の2つに
   * またがって存在しうるため、両方のbucketを独立して解決してから、各レコードの
   * 実時刻から計算したLogical Dateで`selectedDay`に一致するものだけへ絞り込み、
   * マージする。
   *
   * bucket単位の解決自体（v2ならVault本体read 0回、v1ならid経由でMarkdown本体を
   *読むfallback＋lazy upgrade）は、既存のロジックを`resolveBucketDayRecords`
   * （bucket 1つ分）へそのまま移しただけで、read経路・lazy upgradeの発火条件は
   * 変更していない。upgradeHistoryDayToV2は引き続きbucket day単位（Storage Bucket
   * のkeyそのもの）で書き込む——Logical Dateでbucketを書き換えることは無い
   * （Storage Bucketは後方互換のため変更しない、という前提を保つ）。
   *
   * monthLoading完了を待つ（月Index・前月Indexが無いとv1/v2の判定自体ができないため）。
   * `skipDayFetchRef`がtrue（キャッシュヒット、またはvaultHandle/selectedDayが無い）
   * の場合は何もしない。
   *
   * さらに、保持中の月Index一式が現在のVault・表示月・refreshTokenに対して
   * 取得済みであり（`loadedMonthKey`一致）、選択日の全bucket月をカバーして
   * いることを開始条件にする（PR #128 Codex P2）。検索結果（メモ・会話）を
   * 開いて選択日と表示月が同時に変わる経路では、このeffectが古い月Indexと
   * monthLoading=falseのまま走り、対象日のv1索引を未登録と誤認して
   * 会話・ReflectionのIDを空として読み、通常Memoryだけの不完全な結果で
   * lazy upgrade（v2化）まで実行して既存の会話・日記を索引から失いうる。
   * 同種経路（カレンダーの月移動は選択日をnullにするため対象外、日付跨ぎで
   * 今日へ進む経路・Vault切替・refreshToken変化）も同じ条件で塞ぐ。
   * 条件を満たさない間は開始せず、月Index取得完了時の再実行に委ねる
   * （依存配列にloadedMonthKey・viewYear・viewMonth・各月Indexを含む）。
   */
  useEffect(() => {
    if (!vaultHandle || !selectedDay || monthLoading || skipDayFetchRef.current) return;
    if (
      !loadedMonthKey ||
      loadedMonthKey.handle !== vaultHandle ||
      loadedMonthKey.year !== viewYear ||
      loadedMonthKey.month !== viewMonth ||
      loadedMonthKey.refreshToken !== refreshToken
    ) {
      return;
    }
    if (!historyMonthIndexesCoverDay(selectedDay, [monthIndex?.month, prevMonthIndex?.month, nextMonthIndex?.month])) return;
    const requestId = dayRequestRef.current;
    const handle = vaultHandle;
    const logicalDay = selectedDay;
    const monthIndexAtStart = monthIndex;
    const prevMonthIndexAtStart = prevMonthIndex;
    const nextMonthIndexAtStart = nextMonthIndex;

    /** `bucketDay`（Storage Bucket）が属する月Indexのスナップショットを選ぶ。
     *  `HistoryMonthIndex.month`フィールド（そのIndex自身が表す月）で判定するため、
     *  `viewYear`/`viewMonth`（表示中の月、Logical Date基準）とは独立に正しく解決できる。 */
    function snapshotFor(bucketDay: string): { snapshot: HistoryMonthIndex | null; isCurrent: boolean } {
      const bucketMonth = monthKeyOfDateKey(bucketDay);
      if (monthIndexAtStart && monthIndexAtStart.month === bucketMonth) {
        return { snapshot: monthIndexAtStart, isCurrent: true };
      }
      if (prevMonthIndexAtStart && prevMonthIndexAtStart.month === bucketMonth) {
        return { snapshot: prevMonthIndexAtStart, isCurrent: false };
      }
      // 翌月（月末日のリアルタイム日記だけのため）。lazy upgradeの画面上の反映は行わない（次に開いたときに読み直す）
      if (nextMonthIndexAtStart && nextMonthIndexAtStart.month === bucketMonth) {
        return { snapshot: nextMonthIndexAtStart, isCurrent: false };
      }
      return { snapshot: null, isCurrent: true };
    }

    /**
     * Storage Bucket 1日分を解決する（既存のv2直読み／v1 fallback＋lazy upgradeの
     * ロジックそのもの、bucket単位に切り出しただけ）。返す行はLogical Dateによる
     * 絞り込みをまだ行っていない未フィルタの状態（呼び出し側がまとめて絞り込む）。
     */
    async function resolveBucketDayRecords(
      bucketDay: string
    ): Promise<{ conversations: ConversationRow[]; memories: MemoryRow[] }> {
      const { snapshot, isCurrent } = snapshotFor(bucketDay);
      const dayEntry: HistoryDayIndex | undefined = snapshot?.days[bucketDay];

      if (dayEntry && isHistoryDayIndexV2(dayEntry)) {
        // v2：Vault本体read 0回で一覧を構築する。
        const conversations: ConversationRow[] = dayEntry.conversations.map((c) => ({
          id: c.id,
          modeLabel: CONVERSATION_ENTRY_KIND_LABEL[c.mode],
          turnCount: c.turnCount,
          bucketDay,
          ...(c.diaryDate ? { diaryDate: c.diaryDate } : {}),
        }));
        const memories: MemoryRow[] = [
          ...dayEntry.normalMemories.map((m) => ({
            id: m.id,
            types: m.types,
            preview: m.preview,
            createdAt: m.createdAt,
            date: m.date,
            origin: "normal" as const,
            bucketDay,
          })),
          ...dayEntry.reflections.map((m) => ({
            id: m.id,
            types: m.types,
            preview: m.preview,
            createdAt: m.createdAt,
            origin: "reflection" as const,
            bucketDay,
          })),
        ];
        return { conversations, memories };
      }

      // v1（またはエントリ未登録）：既存のfallback経路で本体を直接読む。
      const reflectionIds = dayEntry?.reflectionIds ?? [];
      const conversationIds = dayEntry?.conversationIds ?? [];

      const [memoriesDir, conversationsDir] = await Promise.all([
        reflectionIds.length > 0
          ? handle.getDirectoryHandle("Memories", { create: false }).catch(() => undefined)
          : Promise.resolve(undefined),
        conversationIds.length > 0
          ? handle.getDirectoryHandle("Conversations", { create: false }).catch(() => undefined)
          : Promise.resolve(undefined),
      ]);
      const [normalMemoriesFull, reflectionResults, conversationResults] = await Promise.all([
        readMemoriesForDay(handle, bucketDay),
        Promise.all(reflectionIds.map((id) => readReflectionById(handle, id, bucketDay, memoriesDir))),
        Promise.all(conversationIds.map((id) => readConversationById(handle, id, bucketDay, conversationsDir))),
      ]);

      const reflectionsFull = reflectionResults.filter((memory): memory is MemoryObject => memory !== null);
      const conversationsFull = conversationResults.filter(
        (conversation): conversation is Conversation => conversation !== null
      );

      const conversations: ConversationRow[] = conversationsFull.map((c) => ({
        id: c.id,
        modeLabel: conversationEntryTypeLabel(c),
        turnCount: c.turns.length,
        full: c,
        bucketDay,
        ...(c.realtimeDiary ? { diaryDate: c.realtimeDiary.date } : {}),
      }));
      const memories: MemoryRow[] = [
        ...normalMemoriesFull.map((m) => ({
          id: m.id,
          types: m.types,
          preview: m.summary,
          createdAt: m.createdAt,
          date: m.date,
          origin: "normal" as const,
          full: m,
          bucketDay,
        })),
        ...reflectionsFull.map((m) => ({
          id: m.id,
          types: m.types,
          preview: m.summary,
          createdAt: m.createdAt,
          origin: "reflection" as const,
          full: m,
          bucketDay,
        })),
      ];

      // lazy upgrade：fallbackで既に取得済みのデータだけから組み立てる（追加read無し）。
      // v1エントリが元々存在した日、または（エントリ未登録でも）何かデータが
      // 見つかった日だけを対象にする——完全に空の日を新規に書き込む必要は無いため。
      const hadExistingEntry = !!dayEntry;
      const hasAnyData = conversationsFull.length > 0 || normalMemoriesFull.length > 0 || reflectionsFull.length > 0;
      // 防御：bucket月の索引スナップショットが無い状態では絶対にv2化しない。
      // 索引未取得を「未登録」と誤認した不完全な結果（会話・ReflectionのIDが
      // 空）でupgradeすると、既存v1索引の会話・日記が失われ修復できない
      // （PR #128 Codex P2。開始条件のゲートで通常は到達しない）。
      if (snapshot !== null && (hadExistingEntry || hasAnyData)) {
        const v2Entry: HistoryDayIndexV2 = {
          conversations: conversationsFull.map((c) => ({
            id: c.id,
            mode: conversationEntryTypeOf(c),
            turnCount: c.turns.length,
            ...(c.realtimeDiary ? { diaryDate: c.realtimeDiary.date } : {}),
          })),
          normalMemories: normalMemoriesFull.map((m) => ({
            id: m.id,
            types: m.types,
            preview: truncateHistoryPreview(m.summary),
            createdAt: m.createdAt,
            date: m.date,
          })),
          reflections: reflectionsFull.map((m) => ({
            id: m.id,
            types: m.types,
            preview: truncateHistoryPreview(m.summary),
            createdAt: m.createdAt,
          })),
        };
        void upgradeHistoryDayToV2(handle, bucketDay, v2Entry)
          .then(() => {
            // 対応するスナップショット自体が（Vault切替・月移動・別のupgrade等で）
            // 既に別のものへ変わっていれば何もしない（stale patchを防ぐ。参照の一致で判定する）。
            const setter = isCurrent ? setMonthIndex : setPrevMonthIndex;
            setter((current) => {
              if (current !== snapshot || !current) return current;
              return { ...current, days: { ...current.days, [bucketDay]: v2Entry } };
            });
          })
          .catch((error) => {
            // 失敗してもHistory表示自体（既にfallbackで確定している表示）は
            // 失敗させない。次にこの日を開いた時、再度fallback→upgradeを試みる。
            console.error("[Tsumugi] failed to lazily upgrade history day index (display unaffected):", error);
          });
      }

      return { conversations, memories };
    }

    (async () => {
      try {
        // リアルタイム日記は対象日の翌日（午前4時まで）に始まることがあり、端末の時間帯によっては翌日のbucketにある
        const bucketDays = [addDaysToDateKey(logicalDay, 1), logicalDay, previousDateKey(logicalDay)];
        const perBucket = await Promise.all(bucketDays.map((bucketDay) => resolveBucketDayRecords(bucketDay)));
        if (dayRequestRef.current !== requestId) return; // 日付切替／Vault切替で既に無効化された要求

        const conversationRowsNext = perBucket
          .flatMap((r) => r.conversations)
          .filter((row) => logicalDateOfConversationRow(row) === logicalDay)
          // Conversation History（STEP 3）：card一覧を時系列順にする（idのULIDは
          // 生成時刻で辞書順ソート可能。既存のmemoryRowsNextのcreatedAtソートと同じ考え方）。
          .sort((a, b) => a.id.localeCompare(b.id));
        // 表示漏れ最終確認（単位4-5）：利用停止中のメモ由来Memory（編集で置き換わった
        // 旧世代・削除済みメモ由来等）は、Vault day-fileや履歴索引に残っていても
        // 通常の記録として表示しない。マーカー自体はSourceであり履歴に出ない。
        const suspendedNoteIds = await loadSuspendedNoteMemoryIds();
        // 追加の非同期読み取りの間にも日付が変わりうる。state・キャッシュを
        // 更新する前にリクエストの有効性を再確認する（PR #128 Codex P2）。
        if (dayRequestRef.current !== requestId) return;
        const memoryRowsNext = perBucket
          .flatMap((r) => r.memories)
          .filter((row) => !suspendedNoteIds.has(row.id))
          .filter((row) => logicalDateOfMemoryRow(row) === logicalDay)
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

        setConversationRows(conversationRowsNext);
        setMemoryRows(memoryRowsNext);
        dayCacheRef.current.set(logicalDay, { conversationRows: conversationRowsNext, memoryRows: memoryRowsNext });
        setDayLoading(false);
      } catch (error) {
        if (dayRequestRef.current !== requestId) return;
        console.error("Failed to load day records", error);
        setConversationRows([]);
        setMemoryRows([]);
        setDayLoading(false);
      }
    })();
  }, [vaultHandle, selectedDay, monthIndex, prevMonthIndex, nextMonthIndex, monthLoading, refreshToken, loadedMonthKey, viewYear, viewMonth]);

  // Conversation History（STEP 3）：v1 fallback由来の行は`row.full`に本体が既に
  // 入っているため、追加readなしで即座に使える（seed）。純粋な導出値（setStateしない）。
  const seededConversations = useMemo(
    () =>
      new Map(
        conversationRows
          .filter((row): row is ConversationRow & { full: Conversation } => !!row.full)
          .map((row) => [row.id, row.full])
      ),
    [conversationRows]
  );
  const seededReflections = useMemo(
    () =>
      memoryRows
        .filter((row): row is MemoryRow & { full: MemoryObject } => row.origin === "reflection" && !!row.full)
        .map((row) => row.full),
    [memoryRows]
  );

  /**
   * Conversation History（STEP 3、要件5）：card・detailが実際に参照するcanonical
   * source。`seeded*`（v1 fallback、読み込み済み）と`fetched*`（下のeffectがオンデマンドで
   * 読んだv2高速パス由来の行、READ ONLY）を合成するだけの純粋な導出値——`useMemo`で
   * 計算し、この合成自体のための`setState`は発生しない（2026-10-01修正、
   * react-hooks/set-state-in-effect対応）。HistoryDayIndexV2.modeは参照しない。
   */
  const conversationFullById = useMemo(() => {
    if (fetchedConversationById.size === 0) return seededConversations;
    const merged = new Map(seededConversations);
    for (const [id, value] of fetchedConversationById) {
      if (value) merged.set(id, value);
    }
    return merged;
  }, [seededConversations, fetchedConversationById]);

  const reflectionByConversationId = useMemo(() => {
    const fetchedOnly = [...fetchedReflectionById.values()].filter((m): m is MemoryObject => m !== null);
    return buildReflectionMap([...seededReflections, ...fetchedOnly]);
  }, [seededReflections, fetchedReflectionById]);

  /**
   * Conversation History（STEP 3）：選択中の日のConversation card・detailに必要な、
   * title・persona・Reflectionを読み込む（READ ONLY。Vault/IndexedDBへの書き込みは
   * 一切行わない）。読み込み範囲は「選択中の日に実在する、まだ未読のv2高速パス由来の
   * 行数分」だけに限定する（Vault全体のscanはしない）——History一覧カードにtitleと
   * Reflection previewを表示するというSTEP 3の要件上、この追加readは避けられない
   * （詳細は完了報告参照）。
   *
   * 2026-10-01修正（react-hooks/set-state-in-effect対応）：このeffect本体は非同期read
   * 結果の反映（`setFetchedConversationById`/`setFetchedReflectionById`、常に
   * Promise解決後のみ）だけを担当し、同期的な早期returnでの`setState`は一切行わない
   * （「何も読む必要が無い」場合は、ただ`return`するだけで良い——`conversationFullById`/
   * `reflectionByConversationId`は上のderived値が常に正しい状態を表すため、この効果が
   * 何もしなくても表示は壊れない）。`id`ごとに一度読んだ行（成功／失敗問わず、失敗時は
   * `null`を記録）は`fetched*ById`のキーとして残るため、同じ行を無限に再読込しない。
   * 書き込み結果はrecord idで一意なため（day/選択には依存しない）、日付切替後に遅れて
   * 届いても古い表示へ混入する心配が無く、cancellationトークンは不要。
   */
  useEffect(() => {
    if (!vaultHandle) return;
    const conversationsToFetch = conversationRows.filter((row) => !row.full && !fetchedConversationById.has(row.id));
    const reflectionsToFetch = memoryRows.filter(
      (row) => row.origin === "reflection" && !row.full && !fetchedReflectionById.has(row.id)
    );
    if (conversationsToFetch.length === 0 && reflectionsToFetch.length === 0) return;

    const handle = vaultHandle;
    (async () => {
      const [fetchedConversations, fetchedReflections] = await Promise.all([
        Promise.all(conversationsToFetch.map((row) => readConversationById(handle, row.id, row.bucketDay))),
        Promise.all(reflectionsToFetch.map((row) => readReflectionById(handle, row.id, row.bucketDay))),
      ]);

      if (conversationsToFetch.length > 0) {
        setFetchedConversationById((prev) => {
          const next = new Map(prev);
          conversationsToFetch.forEach((row, index) => next.set(row.id, fetchedConversations[index]));
          return next;
        });
      }
      if (reflectionsToFetch.length > 0) {
        setFetchedReflectionById((prev) => {
          const next = new Map(prev);
          reflectionsToFetch.forEach((row, index) => next.set(row.id, fetchedReflections[index]));
          return next;
        });
      }
    })();
  }, [vaultHandle, conversationRows, memoryRows, fetchedConversationById, fetchedReflectionById]);

  useEffect(() => {
    // 入り口再編・単位1：「話す」（conversation）にも振り返りが生成されうるため、
    // entry kindを問わずReflectionを解決する。存在しなければ表示されない
    // （過去の会話に遡及生成はしない）。
    if (!vaultHandle || !selectedConversation) return;
    const conversation = selectedConversation;
    if (primaryReflectionByConversationId.has(conversation.id)) return;
    const handle = vaultHandle;
    void (async () => {
      const found = await resolvePrimaryReflection(conversation, {
        hasRegistryEntry: async (id) => (await lookupVaultRegistryRecord(handle, id)).entry !== undefined,
        // Registry entryがあるIDだけが渡される。entryがある場合、`readReflectionById`は日付のヒントを使わない。
        readById: (id) => readReflectionById(handle, id, ""),
      });
      setPrimaryReflectionByConversationId((prev) => new Map(prev).set(conversation.id, found));
    })();
  }, [vaultHandle, selectedConversation, primaryReflectionByConversationId]);

  useEffect(() => {
    if (!vaultHandle || !selectedConversation || conversationEntryTypeOf(selectedConversation) !== "conversation") return;
    const conversation = selectedConversation;
    if (memoriesByConversationId.has(conversation.id)) return;
    const handle = vaultHandle;
    void (async () => {
      const found = await resolveConversationMemories(conversation, (day) => readMemoriesForDay(handle, day), sessionCapturedMemories);
      setMemoriesByConversationId((prev) => new Map(prev).set(conversation.id, found));
    })();
  }, [vaultHandle, selectedConversation, memoriesByConversationId, sessionCapturedMemories]);

  /**
   * 一覧行タップ時のオンデマンド詳細読み込み。`full`が既に設定済み（v1 fallbackで
   * 本体を読み終えている）ならその場で使い、追加のreadは発生させない。未設定
   * （v2の日、Vault本体read 0回で構築した行）の場合だけ、その1件分のMarkdownを読む。
   */
  async function openConversationRow(row: ConversationRow) {
    // Conversation History（STEP 3）：card表示用に既に読み終えている本体
    // （`conversationFullById`、要件5のcanonical source）があればそれを使う。
    setRawConversationView(false);
    const enriched = conversationFullById.get(row.id) ?? row.full;
    if (enriched) {
      setSelectedConversation(enriched);
      return;
    }
    if (!vaultHandle || !selectedDay) return;
    const requestId = ++detailRequestRef.current;
    setDetailLoading(true);
    setDetailUnavailable(false);
    try {
      // JST日付モデル Phase 1：`selectedDay`（Logical Date）ではなく`row.bucketDay`
      // （Storage Bucket、この行が実際に置かれているVaultファイルの日付キー）を渡す。
      const conversation = await readConversationById(vaultHandle, row.id, row.bucketDay);
      if (detailRequestRef.current !== requestId) return;
      // 実機不具合対応（原則B）：一覧に行として存在する（＝過去に記録された）
      // Conversationであるにもかかわらず本体が読めない場合、無言で何も起きな
      // かったように見せない。外部でMarkdownが移動・編集・削除された等の理由で
      // Vault Registryが安全のため読み取りを保留している可能性が高いため。
      if (conversation) setSelectedConversation(conversation);
      else setDetailUnavailable(true);
    } finally {
      if (detailRequestRef.current === requestId) setDetailLoading(false);
    }
  }

  async function openMemoryRow(row: MemoryRow) {
    if (row.full) {
      setSelectedMemory(row.full);
      return;
    }
    if (!vaultHandle || !selectedDay) return;
    const requestId = ++detailRequestRef.current;
    setDetailLoading(true);
    setDetailUnavailable(false);
    try {
      // JST日付モデル Phase 1：ここも`row.bucketDay`（Storage Bucket）を使う
      // （理由は`openConversationRow`と同じ）。
      if (row.origin === "reflection") {
        const memory = await readReflectionById(vaultHandle, row.id, row.bucketDay);
        if (detailRequestRef.current !== requestId) return;
        if (memory) setSelectedMemory(memory);
        else setDetailUnavailable(true);
      } else {
        // 通常Memoryは1日1Markdown（複数件統合）のため、1件だけを取り出すファイル形式が
        // 無い。そのbucket dayのday-fileを1回読み、対象idをfindする（既存の
        // readMemoriesForDayを再利用するだけで、新しいvault.ts関数は追加しない）。
        const dayMemories = await readMemoriesForDay(vaultHandle, row.bucketDay);
        if (detailRequestRef.current !== requestId) return;
        const memory = dayMemories.find((m) => m.id === row.id);
        if (memory) setSelectedMemory(memory);
        else setDetailUnavailable(true);
      }
    } finally {
      if (detailRequestRef.current === requestId) setDetailLoading(false);
    }
  }

  /**
   * 「記憶しました」カードの「詳細を見る」から開かれた場合の自動オープン。
   * `memoryRows`が確定して`dayLoading`がfalseになった時点で、対象idの行を探し
   * オンデマンド詳細読み込み（`openMemoryRow`、v1 fallback済みなら追加read無し）を行う。
   */
  useEffect(() => {
    if (dayLoading) return;
    if (!pendingInitialMemoryIdRef.current) return;
    const targetId = pendingInitialMemoryIdRef.current;
    pendingInitialMemoryIdRef.current = undefined;
    const row = memoryRows.find((memoryRow) => memoryRow.id === targetId);
    if (row) {
      void openMemoryRow(row);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dayLoading, memoryRows]);

  /** メモがある日の集合（丸印用）と、選択日のメモ行（単位5）。 */
  const noteDays = useMemo(() => noteHistoryDays(noteRows), [noteRows]);
  const selectedDayNoteRows = useMemo(
    () => (selectedDay ? noteHistoryRowsForDay(noteRows, selectedDay) : []),
    [noteRows, selectedDay]
  );

  const detailOpen = !!(selectedNote || selectedConversation || selectedMemory || detailUnavailable);
  // 詳細を開いたら詳細の先頭から見せる（日付一覧と詳細は同じ容器のため、
  // 一覧をスクロールした位置のまま詳細の中ほどが表示されるのを防ぐ）。
  // 全文→詳細の戻りでも先頭へ。復元用の記録はここでは消さない。
  // 依存は選択の同一性（id）だけにする。本文更新（記憶する切替・編集からの
  // 戻り・Capture活動の読み直し）で同じ詳細を見ている間は位置を保つ
  // （PR #146 Codex P2）。
  const selectedConversationId = selectedConversation?.id;
  const selectedMemoryId = selectedMemory?.id;
  const selectedNoteId = selectedNote?.id;
  useLayoutEffect(() => {
    if (detailOpen || rawConversationView) dayScrollRef.current?.scrollTo({ top: 0 });
  }, [detailOpen, rawConversationView, selectedConversationId, selectedMemoryId, selectedNoteId]);
  // 一覧へ戻った時点で、開いた項目が同じ画面内位置に来るよう復元する。
  // 読み込み中は一覧が確定していないため待つ。項目が無ければ一番上へ。
  useLayoutEffect(() => {
    const pending = pendingListRestoreRef.current;
    if (!pending || detailOpen || rawConversationView) return;
    if (pending.container === "search") {
      if (!searchActive || searchConversations === null) return;
      const container = searchScrollRef.current;
      if (!container) return;
      const item = container.querySelector<HTMLElement>(`[data-history-item-key="${pending.itemKey}"]`);
      if (item) {
        container.scrollTop +=
          item.getBoundingClientRect().top - container.getBoundingClientRect().top - pending.itemOffset;
      } else {
        container.scrollTop = 0;
      }
      pendingListRestoreRef.current = null;
      return;
    }
    if (searchActive || monthLoading || dayLoading || detailLoading) return;
    const container = dayScrollRef.current;
    if (!container) return;
    const item = container.querySelector<HTMLElement>(`[data-history-item-key="${pending.itemKey}"]`);
    if (item) {
      container.scrollTop +=
        item.getBoundingClientRect().top - container.getBoundingClientRect().top - pending.itemOffset;
    } else {
      container.scrollTop = 0;
    }
    pendingListRestoreRef.current = null;
  }, [
    detailOpen,
    rawConversationView,
    searchActive,
    searchConversations,
    searchResults,
    monthLoading,
    dayLoading,
    detailLoading,
    conversationRows,
    selectedDayNoteRows,
    calendarCollapsed,
  ]);


  /**
   * カレンダーのマス目1日分（Logical Date）に記録があるかどうか（丸印の表示用）。
   * JST日付モデル Phase 1：Logical Date `day`自身のStorage Bucketに加え、前日の
   * Storage Bucket（JST 0:00〜8:59台の記録の置き場所）も見る。
   *
   * 精度：Conversation・Reflection・v2の通常Memoryは、実時刻（ULID生成時刻／
   * `date`／`createdAt`）から正確にLogical Dateを判定する。v1（まだ一度もその日を
   * 開いていない既存Vaultの日）の通常Memoryは、個々のidを持たない`normalMemoryCount`
   * （件数のみ）でしか把握できないため、Storage Bucket日＝Logical Dateとして
   * 近似する（その日を一度開けばv2へlazy upgradeされ、以降は正確になる。既知の
   * Phase 1の制約——最終報告のリスク欄参照）。
   */
  // wa試行テーマ（2026-12-29）：カレンダーの点を話す（深緑）と
  // 書き留める・日記（墨）で色分けするため、由来を分けて判定する。
  // 表示のみで、記録の読み方・絞り込みは変えない。
  function dayHasRecord(day: string): boolean {
    // 単位5：その日にメモがあればドットを付ける（カレンダーは記録を振り返る共通の場所。
    // メモだけの日も見つけられるようにする）。
    return dayHasNoteRecord(day) || dayHasConversationRecord(day);
  }
  function dayHasNoteRecord(day: string): boolean {
    return noteDays.has(day);
  }
  function dayHasConversationRecord(day: string): boolean {
    // Conversation History v2：ドット ＝ その日にHistoryで表示するConversationが1件以上ある。
    // 日付一覧がConversationの行を絞り込むのと同じ論理日の判定（`conversationLogicalDay`）を使い、
    // 通常Memory・Reflectionだけを理由にはドットを付けない。
    const buckets = [addDaysToDateKey(day, 1), day, previousDateKey(day)];
    for (const bucketDay of buckets) {
      const bucketMonth = monthKeyOfDateKey(bucketDay);
      const entry =
        monthIndex && monthIndex.month === bucketMonth
          ? monthIndex.days[bucketDay]
          : prevMonthIndex && prevMonthIndex.month === bucketMonth
            ? prevMonthIndex.days[bucketDay]
            : nextMonthIndex && nextMonthIndex.month === bucketMonth
              ? nextMonthIndex.days[bucketDay]
              : undefined;
      if (entry && indexEntryHasConversationOnDay(entry, bucketDay, day)) return true;
    }
    return false;
  }

  // Memoryの由来会話（日時・モード）を一言添えるための索引。既に本体を読み終えている
  // （`full`が設定済みの）Conversationからだけ作る（追加のVault読み込みは行わない。
  // v2の日で由来会話がまだ詳細表示されていない場合は、この一覧に無いため表示を省略
  // する——UIの完全再現ではなく「その日の記録を確認できる」ことを優先する方針）。
  // Conversation History（STEP 3）：`conversationFullById`（enrichment効果、要件5の
  // canonical source）を優先し、まだそこに無い行だけ`row.full`（v1 fallback由来）で補う。
  const conversationById = new Map<string, Conversation>([
    ...conversationRows
      .filter((row): row is ConversationRow & { full: Conversation } => !!row.full)
      .map((row): [string, Conversation] => [row.id, row.full]),
    ...conversationFullById,
  ]);

  // Conversation History（STEP 3）：Conversation detail表示用の派生値。entry kindは
  // 必ず`selectedConversation.persona`（canonical）から導出する（要件5）。titleは
  // 無ければ表示専用fallback（`fallbackConversationTitle`、canonicalへは保存しない）。
  const selectedConversationEntryKind = selectedConversation ? conversationEntryTypeOf(selectedConversation) : null;
  // Conversation History v2：見出しはAI生成titleではなく、最初のユーザー発言（取得できない場合だけ既存title）。
  const selectedConversationTitle = selectedConversation ? conversationHeading(selectedConversation) : null;
  // primary（`memoryObjectIds`→Reflection）で解決できなかった場合だけ、既存の`conversationId`関連付けを使う。
  const selectedConversationReflection = selectedConversation
    ? selectConversationReflection(
        selectedConversation,
        primaryReflectionByConversationId.get(selectedConversation.id),
        reflectionByConversationId.get(selectedConversation.id)
      )
    : undefined;
  const selectedConversationMemories =
    selectedConversation && selectedConversationEntryKind === "conversation" ? memoriesByConversationId.get(selectedConversation.id) : undefined;
  // 振り返りがある会話では振り返りを主に見せ、個別の記憶は畳む（開けば見える）。
  // 振り返りが無い会話では、記憶がその会話の記録そのものなので従来どおり出す。
  const memoriesExpanded = !selectedConversationReflection || expandedMemoriesFor === selectedConversation?.id;
  // キーワードは画面で一度だけ出す：振り返りのものを先にし、記憶側は重ならない分だけ。
  const selectedReflectionKeywords = selectedConversationReflection
    ? filterUnseenKeywords(selectedConversationReflection.keywords, new Set())
    : [];
  const selectedConversationMemoryRows = (() => {
    if (!selectedConversationMemories) return undefined;
    const seen = new Set(selectedReflectionKeywords);
    return selectedConversationMemories.map((memory) => {
      const keywords = filterUnseenKeywords(memory.keywords, seen);
      for (const keyword of keywords) seen.add(keyword);
      return { memory, keywords };
    });
  })();

  const monthGrid = useMemo(() => buildMonthGrid(viewYear, viewMonth), [viewYear, viewMonth]);

  /**
   * 月を移動する際、選択中の日付を必ず解除する（重要：データ整合性バグ対応）。
   *
   * 以前はselectedDayを保持したまま月だけ移動できたため、「新しいmonthIndex」と
   * 「古い月のselectedDay」という組み合わせが一時的に成立し得た。この状態で
   * 「日付詳細・その2（解決）」effectが発火すると、新しい月のmonthIndexの中に
   * 古い日付のdayEntryを探すことになり、ほぼ確実にundefinedとなってv1 fallback
   * 経路（readMemoriesForDay等）へ進んでしまう。fallback自体はmonthをまたいで
   * 直接day-fileを読むため一部のデータ（通常Memory）だけが見つかることがあり、
   * その不完全な結果（Conversation/Reflectionは常に空）でlazy upgradeが実行される
   * と、その日が本来v1で持っていたconversationIds/reflectionIdsを失った、
   * 空のconversations/reflectionsを持つv2 entryとしてHistory Indexへ書き込まれて
   * しまう。`isHistoryDayIndexV2`は一度v2になったentryを二度とv1 fallbackへ
   * 戻さないため、この誤ったv2化は通常の操作では二度と修復されない
   * （データ整合性バグ）。
   *
   * ここでselectedDayをnullにすることで、「日付詳細・その2」effectの冒頭ガード
   * （`if (!vaultHandle || !selectedDay || ...) return;`）が即座に働き、上記の
   * 誤ったfallback読み込み・誤ったlazy upgradeは一切発生しなくなる。
   * conversationRows/memoryRows/dayLoadingは、selectedDayを依存に持つ既存の
   * 「日付詳細・その1（リセット＋キャッシュ確認）」effectがselectedDay===nullの
   * 分岐で自動的にクリアするため、ここで重複して手動クリアはしない。
   * selectedMemory/selectedConversationは、selectedDayの変化だけでは自動的に
   * クリアされる既存effectが無い（表示は`{selectedDay && (...)}`のゲートで
   * 隠れるだけでstate自体は残る）ため、`selectDay()`と同様にここで明示的に
   * クリアする。
   */
  function goToMonth(delta: number) {
    pendingListRestoreRef.current = null;
    const next = addMonths(viewYear, viewMonth, delta);
    setViewYear(next.year);
    setViewMonth(next.month);
    setSelectedDay(null);
    setSelectedMemory(null);
    setSelectedConversation(null);
    setSelectedNote(null);
    setRawConversationView(false);
    setDetailUnavailable(false);
  }

  function selectDay(day: string) {
    pendingListRestoreRef.current = null;
    setSelectedDay(day);
    setSelectedMemory(null);
    setSelectedConversation(null);
    setSelectedNote(null);
    setRawConversationView(false);
    setDetailUnavailable(false);
    // 前の日付の表示が一瞬でも残らないよう、ここで即座に更新する（実際の
    // requestId発行・skipDayFetchRefの確定は、直後に走るreset effect
    // （selectedDayの変化を検知して発火する）が同じ判定を行う）。
    const cached = dayCacheRef.current.get(day);
    if (cached) {
      setConversationRows(cached.conversationRows);
      setMemoryRows(cached.memoryRows);
      setDayLoading(false);
    } else {
      setConversationRows([]);
      setMemoryRows([]);
      setDayLoading(true);
    }
  }

  return (
    <div ref={panelRootRef} onPointerDownCapture={() => { pointerInsidePanelAtRef.current = Date.now(); }} className="wa-panel wa-panel-calendar relative flex h-dvh flex-col items-center justify-center bg-[var(--background)] px-5 py-8 text-[var(--foreground)]">
      <div className="wa-cal-frame flex h-[85dvh] w-full max-w-md flex-col overflow-hidden">
        {/*
          レイアウト安定化（案B）：外枠の高さを固定（h-[85dvh]）＋overflow-hiddenにした
          上で、内部をflex columnで「上段＝見出し・月移動・曜日・カレンダーグリッド
          （shrink-0、自然な高さのまま）」「下段＝選択日の履歴（flex-1＋min-h-0＋
          overflow-y-auto、この部分だけが独立してスクロールする）」の2領域に分割する。
          カレンダー本体は一切スクロールせず、外枠の高さも履歴の長さに関わらず常に
          一定のため、カレンダー位置が画面内で動かない。
        */}
        <div className="wa-cal-top flex shrink-0 flex-col gap-2">
          <div className="wa-cal-title-row flex items-center justify-between">
            <p className="wa-cal-title text-lg text-stone-800 dark:text-stone-100"><span className="wa-hide">これまでの記憶</span><span className="wa-only">カレンダー</span></p>
          </div>

          {!vaultHandle && (
            <p className="text-sm text-stone-400 dark:text-stone-500">
              保存先が接続されていません。書き留めたメモだけを表示しています。
            </p>
          )}
          {!calendarCollapsed && (
          <div className="wa-cal-month flex flex-col gap-2" data-testid="history-calendar">
              <div className="wa-cal-month-head flex items-center justify-between">
                <button
                  type="button"
                  aria-label="前月"
                  onClick={() => goToMonth(-1)}
                  className="wa-cal-month-btn rounded-full border border-stone-300/60 px-3 py-1 text-xs text-stone-500 transition hover:bg-stone-900/5 dark:border-stone-600/60 dark:text-stone-400 dark:hover:bg-white/5"
                >
                  <span className="wa-hide">前月</span><span aria-hidden="true" className="wa-only">‹</span>
                </button>
                <p className="wa-cal-month-label text-sm text-stone-700 dark:text-stone-300">
                  {viewYear}年{viewMonth}月
                </p>
                <button
                  type="button"
                  aria-label="翌月"
                  onClick={() => goToMonth(1)}
                  className="wa-cal-month-btn rounded-full border border-stone-300/60 px-3 py-1 text-xs text-stone-500 transition hover:bg-stone-900/5 dark:border-stone-600/60 dark:text-stone-400 dark:hover:bg-white/5"
                >
                  <span className="wa-hide">翌月</span><span aria-hidden="true" className="wa-only">›</span>
                </button>
              </div>

              <div className="wa-cal-weekdays grid grid-cols-7 gap-1 text-center text-[11px] leading-3 text-stone-400 dark:text-stone-500">
                {WEEKDAY_LABELS.map((label) => (
                  <span key={label}>{label}</span>
                ))}
              </div>

              <div className="wa-cal-grid flex flex-col gap-0">
                {monthGrid.map((week, weekIndex) => (
                  <div key={weekIndex} className="wa-cal-week grid grid-cols-7 gap-x-1 gap-y-0">
                    {week.map((day, dayIndex) => {
                      if (!day) {
                        return <div key={dayIndex} />;
                      }
                      const dayNumber = Number(day.slice(8, 10));
                      const isSelected = day === selectedDay;
                      const hasRecord = dayHasRecord(day);
                      const hasConversation = dayHasConversationRecord(day);
                      const hasNote = dayHasNoteRecord(day);
                      return (
                        <button
                          key={day}
                          type="button"
                          onClick={() => selectDay(day)}
                          data-selected-day={isSelected || undefined}
                          data-today={day === todayKey() || undefined}
                          className={`wa-cal-day flex flex-col items-center gap-0.5 rounded-xl border px-1 py-1 text-xs transition ${
                            isSelected
                              ? "border-stone-800 bg-stone-800 text-stone-50 dark:border-stone-200 dark:bg-stone-200 dark:text-stone-900"
                              : "border-transparent text-stone-600 hover:bg-stone-900/5 dark:text-stone-300 dark:hover:bg-white/5"
                          }`}
                        >
                          <span className="wa-cal-day-num">{dayNumber}</span>
                          <span className="wa-cal-dots flex h-1 items-center gap-0.5">
                            <span
                              data-has-talk={hasConversation || undefined}
                              data-selected={isSelected || undefined}
                              className={`wa-dot-talk h-1 w-1 rounded-full ${
                                hasRecord ? (isSelected ? "bg-stone-50 dark:bg-stone-900" : "bg-stone-500 dark:bg-stone-400") : ""
                              }`}
                            />
                            {hasNote && <span data-selected={isSelected || undefined} className="wa-dot-note h-1 w-1 rounded-full" />}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                ))}
              </div>
          </div>
          )}
        </div>

        <div className="wa-cal-search mt-3 flex shrink-0 flex-col gap-2">
          <input
            type="search"
            data-testid="history-search-input"
            aria-label="記録を検索"
            value={searchKeyword}
            onChange={(event) => setSearchKeyword(event.target.value)}
            onFocus={() => setSearchMode(true)}
            onBlur={(event) => {
              if (
                !searchActive &&
                !panelRootRef.current?.contains(event.relatedTarget as Node | null) &&
                Date.now() - pointerInsidePanelAtRef.current > 500
              ) {
                setSearchMode(false);
              }
            }}
            placeholder={waTheme ? "記録を検索" : "キーワードで検索"}
            className="wa-cal-search-input w-full rounded-full border border-stone-300/70 bg-white/70 px-4 py-2 text-sm text-stone-800 outline-none placeholder:text-stone-400 focus:border-stone-500 dark:border-stone-700/70 dark:bg-stone-900/60 dark:text-stone-100 dark:focus:border-stone-400"
          />
          <div className="wa-cal-chips flex flex-wrap gap-1.5">
            {searchKindChips.map((chip) => {
              const active = chip.kinds.every((kind) => searchKinds.has(kind));
              return (
                <button
                  key={chip.key}
                  type="button"
                  data-testid={`history-search-kind-${chip.key}`}
                  data-wa-chip={chip.key}
                  aria-pressed={active}
                  onClick={() => toggleSearchKinds(chip.kinds)}
                  className={`wa-cal-chip rounded-full border px-3 py-1 text-xs transition ${
                    active
                      ? "border-stone-800 bg-stone-800 text-stone-50 dark:border-stone-200 dark:bg-stone-200 dark:text-stone-900"
                      : "border-stone-300/70 text-stone-500 hover:bg-stone-900/5 dark:border-stone-600/60 dark:text-stone-400 dark:hover:bg-white/5"
                  }`}
                >
                  <span aria-hidden="true" className={`wa-only wa-chip-dot wa-chip-dot-${chip.key}`} />
                  {chip.label}
                </button>
              );
            })}
          </div>
        </div>

        {searchActive && !selectedNote && !selectedConversation && !selectedMemory ? (
          <div ref={searchScrollRef} className="mt-3 min-h-0 flex-1 overflow-y-auto" data-testid="history-search-results">
            <div className="flex flex-col gap-2 border-t border-black/5 pt-3 dark:border-white/10">
              {searchConversations === null ? (
                <p className="text-sm text-stone-400 dark:text-stone-500">読み込んでいます…</p>
              ) : !searchResults || searchResults.results.length === 0 ? (
                <p className="text-sm text-stone-400 dark:text-stone-500">見つかりませんでした。</p>
              ) : (
                <>
                  {searchResults.results.map((result) => (
                    <button
                      key={`${result.kind}-${result.id}`}
                      type="button"
                      data-testid="history-search-result"
                      data-history-item-key={`search:${result.kind}:${result.id}`}
                      onClick={(event) => {
                        captureListScroll("search", `search:${result.kind}:${result.id}`, event);
                        openSearchResult(result);
                      }}
                      className="flex flex-col gap-1.5 rounded-2xl border border-l-[3px] border-stone-300/70 border-l-stone-400/40 px-4 py-3 text-left transition hover:border-stone-500 hover:bg-stone-100 dark:border-stone-700/70 dark:border-l-stone-500/40 dark:hover:border-stone-400 dark:hover:bg-stone-900"
                    >
                      <span className="flex items-center justify-between gap-2">
                        <span className="text-[11px] font-medium text-stone-500 dark:text-stone-400">
                          {HISTORY_SEARCH_KIND_LABEL[result.kind]}
                        </span>
                        <span className="shrink-0 text-[11px] text-stone-400 dark:text-stone-500">
                          {jstDateOf(result.at) ?? result.at.slice(0, 10)}
                          {jstTimeOf(result.at) ? `・${jstTimeOf(result.at)}` : ""}
                        </span>
                      </span>
                      <span className="wa-record-excerpt line-clamp-2 whitespace-pre-wrap break-words text-sm text-stone-800 dark:text-stone-100">
                        {result.excerpt || "（本文なし）"}
                      </span>
                    </button>
                  ))}
                  {searchResults.truncated && (
                    <p className="text-xs text-stone-400 dark:text-stone-500">
                      多いため新しい順に一部だけ表示しています。キーワードを絞ってください。
                    </p>
                  )}
                </>
              )}
            </div>
          </div>
        ) : selectedDay && (
          <div ref={dayScrollRef} className="mt-3 min-h-0 flex-1 overflow-y-auto" data-testid="history-day-scroll">
            <div className="flex flex-col gap-3 border-t border-black/5 pt-3 dark:border-white/10">
              <p className="text-xs text-stone-400 dark:text-stone-500">{selectedDay}</p>

              {monthLoading || dayLoading || detailLoading ? (
                <p className="text-sm text-stone-400 dark:text-stone-500">読み込んでいます…</p>
              ) : detailUnavailable ? (
                <div className="flex flex-col gap-3">
                  <div className="flex flex-col gap-2 rounded-xl bg-amber-50/60 px-4 py-3 text-sm text-stone-700 dark:bg-amber-950/20 dark:text-stone-300">
                    <p>この記録は現在開けません。</p>
                  </div>
                </div>
              ) : selectedConversation && rawConversationView ? (
                // Conversation History（STEP 3、要件10）：raw Conversation（Layer 3）。
                // 既存のturns＋HistoryTurnBubble表示をそのまま再利用し、新しいレンダラーは
                // 作らない。下部バーの×はConversation detailへ戻る（一覧へは戻らない）。
                <div className="flex flex-col gap-3">
                  <p className="text-xs text-stone-400 dark:text-stone-500">
                    {jstDateOf(selectedConversation.startedAt) ?? selectedConversation.startedAt.slice(0, 10)}・
                    {conversationEntryTypeLabel(selectedConversation)}
                  </p>
                  <div className="flex flex-col gap-3">
                    {selectedConversation.turns.map((turn, index) => (
                      <HistoryTurnBubble key={index} turn={turn} superseded={isSupersededTurn(selectedConversation.turns, index)} />
                    ))}
                  </div>
                </div>
              ) : selectedConversation ? (
                // Conversation History（STEP 3B、要件9/16/18）：Conversation detail。
                // entry kind → title → 日付/時刻 → title+Reflectionを1つの記録として
                // → raw Conversationへの導線、という順番。raw Conversationは最初から
                // 全面表示しない。「振り返り」のような独立section labelは置かない。
                // ReflectionがないConversationは、titleだけで完結した記録として扱う
                // （「振り返りがありません」のような強い表示はしない。要件19）。
                <div className="flex flex-col gap-4">
                  <div className="flex flex-col gap-2">
                    <div className="flex items-center gap-2 text-xs">
                      {selectedConversationEntryKind && (
                        <span className={`font-medium ${ENTRY_KIND_ACCENT[selectedConversationEntryKind].text}`}>
                          {CONVERSATION_ENTRY_KIND_LABEL[selectedConversationEntryKind]}
                        </span>
                      )}
                      <span className="text-stone-400 dark:text-stone-500">
                        {selectedConversation.realtimeDiary && Number.isFinite(Date.parse(selectedConversation.startedAt))
                          ? // リアルタイム日記は端末のローカル時刻（対象日を決めたのと同じ時計）。通常の会話は日本時間のまま
                            formatDiaryStarted(new Date(selectedConversation.startedAt))
                          : <>
                              {jstDateOf(selectedConversation.startedAt) ?? selectedConversation.startedAt.slice(0, 10)}
                              {jstTimeOf(selectedConversation.startedAt) ? `・${jstTimeOf(selectedConversation.startedAt)}` : ""}
                            </>}
                      </span>
                    </div>
                    {/* リアルタイム日記：対象日と、日記を終えたときにAIが書いた本文（Memoryとは別） */}
                    {selectedConversation.realtimeDiary && (
                      <div data-testid="history-realtime-diary" className="flex flex-col gap-2 pt-2">
                        <p className="text-xs text-stone-400 dark:text-stone-500">リアルタイム日記（{diaryDayLabel(selectedConversation.realtimeDiary.date)}）</p>
                        {selectedConversation.realtimeDiary.text ? (
                          <p className="wa-record-body whitespace-pre-wrap text-sm leading-relaxed text-stone-700 dark:text-stone-300">{selectedConversation.realtimeDiary.text}</p>
                        ) : (
                          <p className="text-sm text-stone-500 dark:text-stone-400">
                            {selectedConversation.endedAt ? "日記の本文はまだできていません。ホームの「日記を仕上げる」から作れます。" : "書きかけの日記です。"}
                          </p>
                        )}
                      </div>
                    )}
                    {/* 会話：最初のユーザー発言を見出しにする。日記では出さない（振り返りと内容が重複して見えるため）。 */}
                    {selectedConversationEntryKind !== "diary" && (
                      <p className="whitespace-pre-wrap text-lg text-stone-800 dark:text-stone-100">{selectedConversationTitle}</p>
                    )}
                    {/* Reflection（本文＋既存keywords）。存在する場合のみ表示（過去の会話には無い）。 */}
                    {selectedConversationReflection && (
                      <div className="flex flex-col gap-2 pt-2">
                        <p className="text-xs text-stone-400 dark:text-stone-500">振り返り</p>
                        <p className="wa-record-body whitespace-pre-wrap text-sm leading-relaxed text-stone-700 dark:text-stone-300">
                          {selectedConversationReflection.content}
                        </p>
                        {/* キーワードは新しく生成せず、Reflection（MemoryObject）が既に持つkeywordsを表示する（重複は除く）。 */}
                        {selectedReflectionKeywords.length > 0 && (
                          <div className="flex flex-col gap-1.5 pt-1">
                            <p className="text-xs text-stone-400 dark:text-stone-500">キーワード</p>
                            <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-stone-600 dark:text-stone-300">
                              {selectedReflectionKeywords.map((keyword) => (
                                <span key={keyword}>{keyword}</span>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                    {/* conversation（話す／過去の会話）：そのConversationから作られた通常Memory。振り返りがあるときは畳んで出す。 */}
                    {/* 入り口再編・単位1：振り返り未生成（reflectionPending）の再試行導線。 */}
                    {selectedConversation.reflectionPending && !selectedConversationReflection && onRetryReflection && (
                      <div className="flex flex-col items-start gap-1.5 pt-2">
                        <p className="text-xs text-stone-500 dark:text-stone-400">
                          {reflectionRetryFailedFor === selectedConversation.id
                            ? "振り返りを作れませんでした。会話と記憶は保存されています。"
                            : "この会話の振り返りは、まだ作られていません。"}
                        </p>
                        <button
                          type="button"
                          disabled={retryingReflection}
                          onClick={() => {
                            const targetId = selectedConversation.id;
                            setRetryingReflection(true);
                            void onRetryReflection(targetId)
                              .then(async (settled) => {
                                if (settled) {
                                  setReflectionRetryFailedFor(null);
                                  // Codex P2：reflectionPendingだけを更新すると、生成された
                                  // 振り返りのIDが選択中ConversationのmemoryObjectIdsに
                                  // 無いため詳細に表示されない。保存後のConversation本体を
                                  // 読み直して選択状態へ反映し、新しい振り返りも解決する
                                  // （Vault反映前でも端末内保存から読める）。
                                  const fresh = await getConversation(targetId).catch(() => undefined);
                                  setSelectedConversation((prev) =>
                                    prev && prev.id === targetId
                                      ? (fresh ?? { ...prev, reflectionPending: undefined })
                                      : prev
                                  );
                                  const reflection = fresh
                                    ? (
                                        await Promise.all(
                                          fresh.memoryObjectIds.map((id) => getMemoryObject(id).catch(() => undefined))
                                        )
                                      ).find((memory) => memory?.metadata.source === "system-generated")
                                    : undefined;
                                  setPrimaryReflectionByConversationId((prev) => {
                                    const next = new Map(prev);
                                    if (reflection) next.set(targetId, reflection);
                                    else next.delete(targetId);
                                    return next;
                                  });
                                  setMemoriesByConversationId((prev) => {
                                    const next = new Map(prev);
                                    next.delete(targetId);
                                    return next;
                                  });
                                } else {
                                  setReflectionRetryFailedFor(targetId);
                                }
                              })
                              .catch(() => setReflectionRetryFailedFor(targetId))
                              .finally(() => setRetryingReflection(false));
                          }}
                          className="text-xs text-stone-400 underline decoration-stone-300 underline-offset-4 transition hover:text-stone-600 disabled:opacity-50 dark:text-stone-500 dark:decoration-stone-700 dark:hover:text-stone-300"
                        >
                          {retryingReflection ? "振り返っています…" : "振り返りを作る"}
                        </button>
                      </div>
                    )}
                    {selectedConversationMemories && selectedConversationMemories.length > 0 && (
                      <div className="flex flex-col gap-3 pt-2">
                        {selectedConversationReflection ? (
                          // 振り返りが主。個別の記憶は畳んでおき、見たいときだけ開く
                          // （同じ内容が振り返り・要約・本文・キーワードと並ばないように）。
                          <button
                            type="button"
                            data-testid="history-memories-toggle"
                            aria-expanded={memoriesExpanded}
                            onClick={() => setExpandedMemoriesFor(memoriesExpanded ? null : selectedConversation.id)}
                            className="self-start text-xs text-stone-400 underline decoration-stone-300 underline-offset-4 transition hover:text-stone-600 dark:text-stone-500 dark:decoration-stone-700 dark:hover:text-stone-300"
                          >
                            記憶（{selectedConversationMemories.length}件）{memoriesExpanded ? "を閉じる" : "を見る"}
                          </button>
                        ) : (
                          <p className="text-xs text-stone-400 dark:text-stone-500">記憶</p>
                        )}
                        {memoriesExpanded &&
                          selectedConversationMemoryRows?.map(({ memory, keywords }) => (
                            <div key={memory.id} className="flex flex-col gap-1.5">
                              {memoryDisplayTexts(memory.summary, memory.content).map((text, index) => (
                                <p
                                  key={index}
                                  className={
                                    index === 0
                                      ? "whitespace-pre-wrap text-sm text-stone-800 dark:text-stone-100"
                                      : "wa-record-body whitespace-pre-wrap text-sm leading-relaxed text-stone-700 dark:text-stone-300"
                                  }
                                >
                                  {text}
                                </p>
                              ))}
                              {keywords.length > 0 && (
                                <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-stone-500 dark:text-stone-400">
                                  {keywords.map((keyword) => (
                                    <span key={keyword}>{keyword}</span>
                                  ))}
                                </div>
                              )}
                            </div>
                          ))}
                      </div>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setRawConversationView(true)}
                      className="self-start rounded-full border border-stone-300/60 px-4 py-1.5 text-xs text-stone-500 transition hover:bg-stone-900/5 dark:border-stone-600/60 dark:text-stone-400 dark:hover:bg-white/5"
                    >
                      会話全文を見る
                    </button>
                    <button
                      type="button"
                      onClick={() => setDeleteRequest({ type: "delete-conversation", conversationId: selectedConversation.id })}
                      className="self-start rounded-full border border-stone-300/60 px-4 py-1.5 text-xs text-stone-500 transition hover:bg-stone-900/5 dark:border-stone-600/60 dark:text-stone-400 dark:hover:bg-white/5"
                    >
                      削除
                    </button>
                  </div>
                </div>
              ) : selectedMemory ? (
                <div className="flex flex-col gap-3">
                  <div className="flex flex-wrap items-center gap-2 text-[11px] text-stone-400 dark:text-stone-500">
                    <span>{jstDateOf(selectedMemory.date) ?? selectedMemory.date.slice(0, 10)}</span>
                    {selectedMemory.types.map((type) => (
                      <span
                        key={type}
                        className="rounded-full border border-stone-300/60 px-2 py-0.5 dark:border-stone-600/60"
                      >
                        {MEMORY_TYPE_LABEL[type] ?? type}
                      </span>
                    ))}
                  </div>
                  {/* 要約と本文がほぼ同じなら長い方だけを出す（追加の事実を失わない）。 */}
                  {memoryDisplayTexts(selectedMemory.summary, selectedMemory.content).map((text, index) => (
                    <p
                      key={index}
                      className={
                        index === 0 && memoryDisplayTexts(selectedMemory.summary, selectedMemory.content).length > 1
                          ? "text-base text-stone-800 dark:text-stone-100"
                          : "wa-record-body whitespace-pre-wrap text-sm leading-relaxed text-stone-700 dark:text-stone-300"
                      }
                    >
                      {text}
                    </p>
                  ))}
                  {filterUnseenKeywords(selectedMemory.keywords, new Set()).length > 0 && (
                    <div className="flex flex-wrap gap-2 pt-2">
                      {filterUnseenKeywords(selectedMemory.keywords, new Set()).map((keyword) => (
                        <span
                          key={keyword}
                          className="rounded-full border border-stone-300/60 px-3 py-1 text-xs text-stone-500 dark:border-stone-600/60 dark:text-stone-400"
                        >
                          {keyword}
                        </span>
                      ))}
                    </div>
                  )}
                  {selectedMemory.conversationId &&
                    (() => {
                      const origin = conversationById.get(selectedMemory.conversationId);
                      if (!origin) return null;
                      return (
                        <p className="border-t border-black/5 pt-3 text-xs text-stone-400 dark:border-white/10 dark:text-stone-500">
                          由来：{jstDateOf(origin.startedAt) ?? origin.startedAt.slice(0, 10)}の
                          {conversationEntryTypeLabel(origin)}の会話
                        </p>
                      );
                    })()}
                  <button
                    type="button"
                    onClick={() => setDeleteRequest({ type: "delete-memory", memoryId: selectedMemory.id })}
                    className="self-start rounded-full border border-stone-300/60 px-4 py-1.5 text-xs text-stone-500 transition hover:bg-stone-900/5 dark:border-stone-600/60 dark:text-stone-400 dark:hover:bg-white/5"
                  >
                    削除
                  </button>
                </div>
              ) : selectedNote ? (
                // メモ詳細（単位5）：記録日時と保存された本文全体。表示用の省略は
                // 一覧側だけであり、ここでは原文をそのまま出す。編集は既存の
                // NotePanel経路へつなぐ（重複実装を避ける）。
                <div className="flex flex-col gap-3" data-testid="history-note-detail">
                  <div className="flex items-center gap-2 text-xs">
                    <span className="font-medium text-stone-500 dark:text-stone-400">書き留める</span>
                    <span className="text-stone-400 dark:text-stone-500">
                      {jstDateOf(selectedNote.createdAt) ?? selectedNote.createdAt.slice(0, 10)}
                      {jstTimeOf(selectedNote.createdAt) ? `・${jstTimeOf(selectedNote.createdAt)}` : ""}
                    </span>
                  </div>
                  <p className="wa-record-body whitespace-pre-wrap text-sm leading-relaxed text-stone-700 dark:text-stone-300">
                    {selectedNote.content}
                  </p>
                  {(() => {
                    const memorizeEnabled = isNoteMemorizeEnabled(selectedNote);
                    const diagnostic = noteCaptureDiagnostic(selectedNote, noteCaptureAttempts[selectedNote.id], {
                      reflecting: isNoteReflecting(selectedNote.id),
                      currentMemoriesHaveEventTime: noteHasEventTime[selectedNote.id] ?? false,
                    });
                    const retryButton = (
                      <button
                        type="button"
                        data-testid="history-note-capture-retry"
                        onClick={() => void retryNoteCapture(selectedNote)}
                        className="ml-2 underline decoration-stone-300 underline-offset-4 hover:text-stone-800 dark:decoration-stone-700 dark:hover:text-stone-100"
                      >
                        もう一度反映する
                      </button>
                    );
                    return (
                      <>
                        {diagnostic.kind === "reflecting" && (
                          <p data-testid="history-note-reflecting" className="text-xs text-stone-500 dark:text-stone-400" aria-live="polite">
                            記憶へ反映中…
                          </p>
                        )}
                        {diagnostic.kind === "failed" && (
                          <p data-testid="history-note-capture-failed" className="text-xs text-stone-500 dark:text-stone-400" aria-live="polite">
                            記憶に反映できていません（{NOTE_CAPTURE_FAILURE_LABEL[diagnostic.reason]}）
                            {retryButton}
                          </p>
                        )}
                        {diagnostic.kind === "saved-without-date" && (
                          <p data-testid="history-note-saved-without-date" className="text-xs text-stone-500 dark:text-stone-400" aria-live="polite">
                            記憶は保存されましたが、日付が付いていません
                            {retryButton}
                          </p>
                        )}
                        {diagnostic.kind === "pending" && (
                          <p data-testid="history-note-capture-pending" className="text-xs text-stone-500 dark:text-stone-400" aria-live="polite">
                            まだ記憶へ反映されていません
                            {retryButton}
                          </p>
                        )}
                        {diagnostic.kind === "captured" && (
                          <p data-testid="history-note-captured" className="text-xs text-stone-400 dark:text-stone-500" aria-live="polite">
                            記憶へ反映済み
                          </p>
                        )}
                        <label className="flex items-center gap-2 text-sm text-stone-600 dark:text-stone-300">
                          <button
                            type="button"
                            role="switch"
                            aria-checked={memorizeEnabled}
                            aria-label="記憶する"
                            data-testid="history-note-memorize-switch"
                            onClick={() => void toggleNoteMemorize(selectedNote, !memorizeEnabled)}
                            className={`wa-toggle relative h-6 w-11 shrink-0 rounded-full transition ${memorizeEnabled ? "bg-stone-700 dark:bg-stone-300" : "bg-stone-300 dark:bg-stone-600"}`}
                          >
                            <span
                              className={`absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition-all ${memorizeEnabled ? "left-[22px]" : "left-0.5"}`}
                            />
                          </button>
                          記憶する
                        </label>
                        <div className="flex flex-wrap items-center gap-2">
                          {onOpenNote && (
                            <button
                              type="button"
                              data-testid="history-note-edit"
                              onClick={() => onOpenNote(selectedNote.id)}
                              className="self-start rounded-full border border-stone-300/60 px-4 py-1.5 text-xs text-stone-500 transition hover:bg-stone-900/5 dark:border-stone-600/60 dark:text-stone-400 dark:hover:bg-white/5"
                            >
                              編集する
                            </button>
                          )}
                          <button
                            type="button"
                            data-testid="history-note-delete"
                            onClick={() => setNoteDeleteOpen(true)}
                            className="self-start rounded-full border border-stone-300/60 px-4 py-1.5 text-xs text-stone-500 transition hover:bg-stone-900/5 dark:border-stone-600/60 dark:text-stone-400 dark:hover:bg-white/5"
                          >
                            削除
                          </button>
                        </div>
                      </>
                    );
                  })()}
                </div>
              ) : conversationRows.length === 0 && selectedDayNoteRows.length === 0 ? (
                <p className="text-sm text-stone-400 dark:text-stone-500">この日の記録はありません。</p>
              ) : (
                <div className="flex flex-col gap-4">
                  {conversationRows.length > 0 && (
                    <div className="flex flex-col gap-2">
                      <p className="text-xs text-stone-400 dark:text-stone-500">会話</p>
                      {conversationRows.map((row) => (
                        <ConversationCard
                          key={row.id}
                          row={row}
                          full={conversationFullById.get(row.id)}
                          reflection={reflectionByConversationId.get(row.id)}
                          loading={!row.full && !fetchedConversationById.has(row.id)}
                          itemKey={`day:conversation:${row.id}`}
                          onClick={(event) => {
                            captureListScroll("day", `day:conversation:${row.id}`, event);
                            void openConversationRow(row);
                          }}
                        />
                      ))}
                    </div>
                  )}
                  {selectedDayNoteRows.length > 0 && (
                    <div className="flex flex-col gap-2">
                      <p className="text-xs text-stone-400 dark:text-stone-500">書き留める</p>
                      {selectedDayNoteRows.map((row) => (
                        <NoteCard
                          key={row.id}
                          row={row}
                          itemKey={`day:note:${row.id}`}
                          onClick={(event) => {
                            captureListScroll("day", `day:note:${row.id}`, event);
                            setSelectedNote(row.source);
                          }}
                        />
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
      {/* 下部バーは中央寄せボックスの下端ではなく、下部ナビと同じライン（画面下端）に置く。
          ×は一つ戻る：全文→詳細→一覧の順に一段ずつ戻り、一覧では閉じる。ホームは直接ホームへ */}
      <PanelCloseButton
        label="カレンダー"
        floating
        onHome={onHome}
        onClick={() => {
          if (rawConversationView) setRawConversationView(false);
          else if (detailUnavailable) setDetailUnavailable(false);
          else if (selectedConversation) {
            setSelectedConversation(null);
            setRawConversationView(false);
          } else if (selectedMemory) setSelectedMemory(null);
          else if (selectedNote) setSelectedNote(null);
          else if (searchMode) {
            // 検索モードから一段戻る：検索を終えてカレンダーを戻す（パネルは閉じない）
            setSearchKeyword("");
            setSearchKinds(new Set());
            setSearchMode(false);
          } else onClose();
        }}
      />
      {noteDeleteOpen && selectedNote && (
        <DeleteNoteDialog
          noteId={selectedNote.id}
          onClose={(result) => {
            setNoteDeleteOpen(false);
            if (result.changed) {
              // 削除した行を同期的に外してから詳細を閉じる。非同期の読み直しを
              // 待つと、復元effectが古い行を見つけて位置を復元し、項目が消えた
              // 場合の「一番上へ」が効かなくなる（PR #146 Codex P2）。
              const deletedId = selectedNote.id;
              setNoteRows((prev) => prev.filter((row) => row.source.id !== deletedId));
              setSelectedNote(null);
              onRequestVaultFlush?.();
              void reloadNoteRows();
            }
          }}
        />
      )}
      {deleteRequest && (
        <DeleteConversationDialog
          request={deleteRequest}
          onClose={(result) => {
            setDeleteRequest(null);
            if (result.changed) {
              // 詳細画面は閉じる（削除した会話・記憶を表示し続けない）。一覧の読み直しは、ChatScreen側のrefreshTokenで行う。
              // 削除した行は同期的に外す（メモ削除と同じ理由：復元effectが古い行で
              // 位置を復元してしまうのを防ぐ。PR #146 Codex P2）。
              setSearchConversations((prev) =>
                prev ? prev.filter((conversation) => conversation.id !== result.conversationId) : prev
              );
              setConversationRows((prev) => prev.filter((row) => row.id !== result.conversationId));
              setSelectedMemory(null);
              setSelectedConversation(null);
              setSelectedNote(null);
              setRawConversationView(false);
              onConversationDeleted?.(result.conversationId);
            }
          }}
        />
      )}
    </div>
  );
}

/**
 * Conversation History（STEP 3）のConversation card。本体（`full`）が読み終わるまでは
 * 控えめなskeleton表示にし、entry kind（色付きラベル）・title・Reflection previewは
 * 読み終わった本体からだけ組み立てる——`row`（History Index v2由来の軽量情報）の
 * `modeLabel`はcanonical sourceとして使わず（要件5）、`full`が無い間の控えめな
 * 一時的fallbackとしてのみ使う。時刻はConversation.startedAt（`full`があれば）、
 * 無ければULID生成時刻から、追加readなしで即座に表示する。
 */
function ConversationCard({
  row,
  full,
  reflection,
  loading,
  itemKey,
  onClick,
}: {
  row: ConversationRow;
  full: Conversation | undefined;
  /** その日の振り返り（読み込み済みのものだけ。無ければ題だけのカードになる）。 */
  reflection?: MemoryObject;
  loading: boolean;
  itemKey?: string;
  onClick: (event: React.MouseEvent<HTMLButtonElement>) => void;
}) {
  // リアルタイム日記は端末のローカル時刻で（対象日と違う暦日に始めたものは月日も）。通常の会話は日本時間のまま
  const diaryDate = full?.realtimeDiary?.date ?? row.diaryDate;
  const time = diaryDate ? diaryCardTime(full, row.id, diaryDate) : (full ? jstTimeOf(full.startedAt) : null) ?? jstTimeOfUlid(row.id);
  const entryKind = full ? conversationEntryTypeOf(full) : null;
  const accent = entryKind ? ENTRY_KIND_ACCENT[entryKind] : null;
  // 見出しは最初のユーザー発言（Conversation History v2）。保存データは書き換えない。
  const displayTitle = full ? conversationHeading(full) : null;

  return (
    <button
      type="button"
      data-history-item-key={itemKey}
      onClick={onClick}
      className={`flex flex-col gap-1.5 rounded-2xl border border-l-[3px] px-4 py-3 text-left transition hover:border-stone-500 hover:bg-stone-100 dark:hover:border-stone-400 dark:hover:bg-stone-900 ${
        accent
          ? `border-stone-300/70 dark:border-stone-700/70 ${accent.borderLeft}`
          : "border-stone-300/70 border-l-stone-300 dark:border-stone-700/70 dark:border-l-stone-600"
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <span className={`text-[11px] font-medium ${accent ? accent.text : "text-stone-400 dark:text-stone-500"}`}>
          {entryKind ? CONVERSATION_ENTRY_KIND_LABEL[entryKind] : loading ? "…" : row.modeLabel}
        </span>
        <span className="shrink-0 text-[11px] text-stone-400 dark:text-stone-500">{time ?? ""}</span>
      </div>
      {/*
        一覧は会話の題と振り返りの要約くらいまで（2026-12-26）。個別の記憶は
        一覧には出さず、詳細の中で必要なときだけ開ける。振り返りが題とほぼ同じ
        内容なら繰り返さない。
      */}
      <p className="wa-record-excerpt line-clamp-2 whitespace-pre-wrap break-words text-sm text-stone-800 dark:text-stone-100">
        {displayTitle ?? (loading ? "読み込んでいます…" : "詳細を読み込めませんでした")}
      </p>
      {reflection && displayTitle && !isNearDuplicateText(displayTitle, reflection.content) && (
        <p className="wa-record-excerpt line-clamp-2 whitespace-pre-wrap break-words text-xs leading-relaxed text-stone-500 dark:text-stone-400">
          {reflection.content}
        </p>
      )}
    </button>
  );
}

/**
 * メモのカード（入り口再編・単位5）。既存の日記・会話カードと同じ形で、
 * 種類（書き留める）・記録時刻・本文の書き出しだけを出す。書き出しは
 * 表示用の省略であり、保存原文は詳細でそのまま確認できる。
 */
function NoteCard({
  row,
  itemKey,
  onClick,
}: {
  row: NoteHistoryRow;
  itemKey?: string;
  onClick: (event: React.MouseEvent<HTMLButtonElement>) => void;
}) {
  return (
    <button
      type="button"
      data-testid="history-note-card"
      data-history-item-key={itemKey}
      onClick={onClick}
      className="flex flex-col gap-1.5 rounded-2xl border border-l-[3px] border-stone-300/70 border-l-stone-400/40 px-4 py-3 text-left transition hover:border-stone-500 hover:bg-stone-100 dark:border-stone-700/70 dark:border-l-stone-500/40 dark:hover:border-stone-400 dark:hover:bg-stone-900"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-medium text-stone-500 dark:text-stone-400">書き留める</span>
        <span className="shrink-0 text-[11px] text-stone-400 dark:text-stone-500">{jstTimeOf(row.createdAt) ?? ""}</span>
      </div>
      <p className="wa-record-excerpt line-clamp-2 whitespace-pre-wrap break-words text-sm text-stone-800 dark:text-stone-100">
        {row.excerpt || "（本文なし）"}
      </p>
    </button>
  );
}

/**
 * ChatScreen.tsxのTurnBubbleと同じ見た目の吹き出し。ChatScreen.tsxはHistoryPanelを
 * importしているため、循環importを避けるためにここでは同じ見た目を再実装する
 * （ロジックを持たない純粋な表示コンポーネントで、双方の見た目は意図的に揃えている）。
 */
function HistoryTurnBubble({ turn, superseded }: { turn: ConversationTurn; superseded: boolean }) {
  if (turn.interrupted) return <InterruptedTurn content={turn.content} superseded={superseded} />;
  if (turn.role === "user") {
    return (
      <div className="flex justify-end">
        <div className="max-w-[80%] whitespace-pre-wrap break-words rounded-2xl bg-stone-800 px-4 py-2 text-sm text-stone-50 dark:bg-stone-200 dark:text-stone-900">
          {turn.content}
        </div>
      </div>
    );
  }
  return (
    <div className="max-w-[85%] wa-record-body whitespace-pre-wrap text-sm leading-relaxed text-stone-700 dark:text-stone-300">
      <ReplyText content={turn.content} />
    </div>
  );
}
