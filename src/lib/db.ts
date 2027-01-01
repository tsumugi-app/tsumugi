/**
 * IndexedDB層。STORAGE.md §2.3の通り、役割は検索・結合の高速化のみ。
 * Markdownが正であり、ここは常に「後から書き込まれる」派生キャッシュとして扱う
 * （書き込み順序の担保は capture.ts 側の責務）。
 */
"use client";

import { keepsEveryTurn } from "./realtimeDiary";
import { chatProviderToPersistBeforeApiKeyDeletion, chatProviderToPersistOnApiKeySave, resolveChatProvider } from "./chatProviderDefault";
import { openDB, type DBSchema, type IDBPDatabase } from "idb";
import { hiddenFlag, logTimingEvent } from "./debugTimingLog";
import { isWipePending, WipeInProgressError } from "./wipeState";
import type { Conversation, MemoryObject, Source, Link } from "./types";
import { inferSourceType } from "./markdown";
import type { AIProviderName } from "./ai/types";
import { type VaultOutboxEntry, vaultOutboxIdFor, buildOutboxEntryForUpdate } from "./vaultOutbox";
import { type VaultIdentityRecord, VAULT_IDENTITY_RECORD_ID } from "./vaultIdentity";
import type { MigrationJournalEntry } from "./vaultMigrationJournal";
import { isNoteDeletionMarker, isNoteMemorizeEnabled, isNoteSource, makeNoteDeletionMarker, noteContentHash, readNoteCaptureState, withNoteCaptureState, withNoteMemorize, type NoteDeletionGuard } from "./noteSource";
import { invalidatedNoteMaterialIds, isNoteDerivedMemory, usableNoteMemoryIds } from "./noteMemory";
import {
  appendNoteCleanupEntry, parseNoteCleanupWorklist, removeNoteCleanupEntry, serializeNoteCleanupWorklist,
  type NoteCleanupWorklistEntry,
} from "./noteCleanupWorklist";
export type { NoteCleanupWorklistEntry } from "./noteCleanupWorklist";
import {
  applicableOverlayEntry, canReleaseNoteOverlay, deriveNoteOverlayEntry, isNoteSourceConfirmed, isNoteWriteBackHeldReason,
  noteMemoryWriteBackBlock, parseNoteConfirmedSourcesState, parseNoteOverlayState, recordNoteOverlayEntry,
  serializeNoteConfirmedSourcesState, serializeNoteOverlayState,
  NOTE_CONFIRMED_SOURCES_KEY, NOTE_INVALIDATION_KEY, SOURCE_DELETED_OVERLAY_REASON,
  type NoteConfirmedSourcesState, type NoteOverlayEntry, type NoteOverlayReleaseEvidence,
  type NoteOverlayState, type NoteWriteBackBlockReason,
} from "./noteInvalidation";

interface TsumugiDB extends DBSchema {
  conversations: {
    key: string;
    value: Conversation;
    indexes: { "by-startedAt": string };
  };
  memoryObjects: {
    key: string;
    value: MemoryObject;
    indexes: { "by-date": string };
  };
  /**
   * Source基盤（最小構成）。MemoryObjectとは別ストアであり、Import/Attachments/検索等の
   * 実処理は今回のスコープ外（型・DB基盤のみ）。Sourceに`date`フィールドが無いため、
   * `by-date`ではなく`Timestamped.createdAt`を索引する。
   */
  sources: {
    key: string;
    value: Source;
    indexes: { "by-createdAt": string };
  };
  handles: {
    key: string;
    value: FileSystemDirectoryHandle;
  };
  /**
   * Connect処理状態（ROADMAP.md Phase 2）。id → 処理状態のみを持つ、内部管理用ストア。
   * "in-progress"は「開始前のクレーム」であり、完了時にのみ"done"へ書き換わる
   * （claimConnectStateのコメント参照）。
   */
  connectState: {
    key: string;
    value: ConnectStateRecord;
  };
  /**
   * Beta：ユーザー自身のGemini APIキー等、ブラウザにのみ保持する設定値。
   * Conversation/MemoryObjectとは完全に別ストアであり、Vault Markdownへは一切書き出さない。
   */
  settings: {
    key: string;
    value: string;
  };
  /**
   * TEMP-TEST：Android実機で確認された「起動時flushPendingToVaultが、変更の無い
   * データまで毎回無条件で全件Vaultへ書き直し、ユーザー操作の保存を待たせる」問題への対応。
   * 「このid（Conversation/MemoryObject/Source）は、どのupdatedAtまでは確実にVaultへの
   * 書き込みに成功したか」だけを記録する台帳。Vault Markdown自体の内容は一切読まない
   * （読んで比較するとAndroidの遅いI/Oで新たなコストになるため）。
   * key: `conversation:<id>` / `memory:<id>` / `source:<id>`。value: 成功時のupdatedAt。
   * 必ずVaultへの書き込みが実際に成功した後にのみ書き込むこと（楽観的な事前記録は禁止）。
   */
  vaultSyncState: {
    key: string;
    value: string;
  };
  /**
   * 新保存基盤（Phase 3）：Vault Outbox。canonical record（conversations/memoryObjects/
   * sources）が更新されるたびに、対応するprojection taskをここへupsertする。必ず
   * canonical record本体と同一transactionで書く（`putCanonicalRecordWithOutbox`参照。
   * Invariant 1/2）。Phase 3-1時点ではまだどの保存経路からもこのstoreへ書き込まれない
   * （基盤のみ。既存の保存経路には一切影響しない）。
   */
  vaultOutbox: {
    key: string;
    value: VaultOutboxEntry;
    indexes: { "by-status": string };
  };
  /**
   * 新保存基盤（Phase 3）：Vault Identity。このIndexedDBが今どのVaultとペア済みかを
   * 記録する（singleton、key固定）。実際の照合ロジックはPhase 3-4で実装する。
   */
  vaultIdentity: {
    key: string;
    value: VaultIdentityRecord;
  };
  /**
   * 新保存基盤（Phase 3）：schema migrationの進捗journal。実際のmigration runnerは
   * Phase 3-6で実装する。
   */
  migrationJournal: {
    key: string;
    value: MigrationJournalEntry;
    indexes: { "by-status": string };
  };
}

export interface ConnectStateRecord {
  status: "in-progress" | "done";
  updatedAt: string;
}

let dbPromise: Promise<IDBPDatabase<TsumugiDB>> | null = null;

/**
 * TEMP-TEST：Android実機で`boot:start`の後に`boot:end`まで到達しない事象の原因切り分け用。
 * IndexedDBのバージョンアップグレード（4→5）が、同一originの別接続（別タブ・古いページ
 * インスタンス等）によって"blocked"状態のまま止まっていないかを直接確認するための
 * 最小限のログ。db.ts・upgrade処理・Vault/Chat処理には一切手を加えない
 * （openDB呼び出しの前後にログを追加するだけ）。原因調査が終わり次第削除すること。
 */
function getDB() {
  // 完全削除が開始済み（durable markerあり）なら、接続が既にキャッシュされていても、新規に開く場合でも、
  // 以降のIndexedDBアクセスを全て拒否する。削除中・削除後に遅れて動く古い処理（Capture/Connect/
  // Reflection/revisitPrompt/会話保存等）が、消したデータを書き戻す・空DBを作り直すことを防ぐ。
  if (isWipePending()) return Promise.reject(new WipeInProgressError());
  if (!dbPromise) {
    const openStart = Date.now();
    console.log(`[DB] open:start hidden=${hiddenFlag()}`);
    logTimingEvent("DB open:start", { hidden: hiddenFlag() });

    dbPromise = openDB<TsumugiDB>("tsumugi", 6, {
      upgrade(db, oldVersion) {
        if (oldVersion < 1) {
          const conversations = db.createObjectStore("conversations", {
            keyPath: "id",
          });
          conversations.createIndex("by-startedAt", "startedAt");

          const memoryObjects = db.createObjectStore("memoryObjects", {
            keyPath: "id",
          });
          memoryObjects.createIndex("by-date", "date");

          db.createObjectStore("handles");
        }
        if (oldVersion < 2) {
          db.createObjectStore("connectState");
        }
        if (oldVersion < 3) {
          db.createObjectStore("settings");
        }
        if (oldVersion < 4) {
          const sources = db.createObjectStore("sources", {
            keyPath: "id",
          });
          sources.createIndex("by-createdAt", "createdAt");
        }
        if (oldVersion < 5) {
          db.createObjectStore("vaultSyncState");
        }
        if (oldVersion < 6) {
          // 新保存基盤（Phase 3-1）。既存store（conversations/memoryObjects/sources/
          // vaultSyncState等）は一切変更しない——新storeの追加のみで、既存の保存経路の
          // 挙動には影響しない。
          const outbox = db.createObjectStore("vaultOutbox", { keyPath: "id" });
          outbox.createIndex("by-status", "status");

          db.createObjectStore("vaultIdentity", { keyPath: "id" });

          const migrations = db.createObjectStore("migrationJournal", { keyPath: "id" });
          migrations.createIndex("by-status", "status");
        }
      },
      // 同一originの別接続（古いバージョンを開いたままの別タブ・ページインスタンス等）が
      // 存在し、このアップグレードが待たされている間に発火する。
      blocked() {
        const durationMs = Date.now() - openStart;
        console.log(`[DB] open:blocked hidden=${hiddenFlag()} durationMs=${durationMs}`);
        logTimingEvent("DB open:blocked", { hidden: hiddenFlag(), durationMs });
      },
      // 逆に、この接続（古いバージョン側）が新しいバージョンの接続をblockしている場合に
      // 発火する。ここでは何もクローズしない（回復処理はしない、計測のみ）。
      blocking() {
        const durationMs = Date.now() - openStart;
        console.log(`[DB] open:blocking hidden=${hiddenFlag()} durationMs=${durationMs}`);
        logTimingEvent("DB open:blocking", { hidden: hiddenFlag(), durationMs });
        // 完全削除（deleteDatabase）が別タブから要求されている間だけ、接続を閉じて削除を通す。
        // それ以外（通常のアップグレード待ち等）の挙動は変えない。
        if (isWipePending()) {
          const pending = dbPromise;
          dbPromise = null;
          void pending?.then((db) => db.close()).catch(() => undefined);
        }
      },
      terminated() {
        const durationMs = Date.now() - openStart;
        console.log(`[DB] open:terminated hidden=${hiddenFlag()} durationMs=${durationMs}`);
        logTimingEvent("DB open:terminated", { hidden: hiddenFlag(), durationMs });
      },
    });

    // dbPromise自体は書き換えない（既存の戻り値・失敗時の伝播は無変更）。
    // ここでは成功/失敗を観測してログを残すだけの別購読。
    dbPromise.then(
      () => {
        const durationMs = Date.now() - openStart;
        console.log(`[DB] open:success hidden=${hiddenFlag()} durationMs=${durationMs}`);
        logTimingEvent("DB open:success", { hidden: hiddenFlag(), durationMs });
      },
      () => {
        const durationMs = Date.now() - openStart;
        console.log(`[DB] open:error hidden=${hiddenFlag()} durationMs=${durationMs}`);
        logTimingEvent("DB open:error", { hidden: hiddenFlag(), durationMs });
      }
    );
  }
  return dbPromise;
}

/** Thrown when a write would (re)create a record the user deleted. Nothing is written. */
export class TombstonedRecordError extends Error {
  constructor(public readonly kind: "memory" | "conversation" | "source", public readonly recordId: string) { super("record-is-tombstoned"); this.name = "TombstonedRecordError"; }
}
/** Plain conversation write (Capture's persistence). Refuses a conversation the user deleted (an in-flight Capture must not silently undo a deletion). */
/** A write by the app itself (e.g. a chat tab holding an older snapshot) must not bring back a reference to a Memory the user deleted. The write is the new version, so no version bump is needed. */
function withoutDeletedMemoryRefs(c: Conversation, map: TombstoneMap | null): Conversation {
  if (!map) return c;
  const kept = (c.memoryObjectIds ?? []).filter((id) => !map[tombstoneId("memory", id)]);
  return kept.length === (c.memoryObjectIds ?? []).length ? c : { ...c, memoryObjectIds: kept };
}

/**
 * A realtime diary that another tab or device has ended (its text and Memory are being or were made from those words) is never written back as open by a screen that is behind:
 * whole-record saves of an open diary are refused when the stored one is ended (checked inside the same transaction). Saves that end it, and other conversations, are unchanged.
 */
/** 書きかけのリアルタイム日記の保存の前に、同じtransactionの中で読んだ記録と比べる（RealtimeDiaryEndedError参照） */
function assertOpenRealtimeDiarySave(stored: Conversation | undefined, next: Conversation) {
  if (!stored) return;
  if (stored.endedAt) throw new RealtimeDiaryEndedError(next.id);
  if (!keepsEveryTurn(stored.turns, next.turns)) throw new RealtimeDiaryEndedError(next.id, "words-missing");
}

/**
 * 書きかけのリアルタイム日記の保存を、保存されている記録の上では断る（画面の写しが古い）。"ended"：別のタブ・端末が既に終えた。
 * "words-missing"：別のタブで同じ日記に書き足された発言が、この保存には無い（上書きすると消える）。どちらも保存されている記録はそのまま残る。
 */
export class RealtimeDiaryEndedError extends Error {
  constructor(readonly id: string, readonly reason: "ended" | "words-missing" = "ended") { super(`realtime-diary-${reason}`); this.name = "RealtimeDiaryEndedError"; }
}

export async function putConversation(conversation: Conversation) {
  const db = await getDB();
  const tx = db.transaction(["conversations", "settings"], "readwrite");
  try {
    const tombs = parseTombstoneMap(await tx.objectStore("settings").get(TOMBSTONES_KEY));
    if (blockedByTombstone(tombs, "conversation", conversation.id)) throw new TombstonedRecordError("conversation", conversation.id);
    if (conversation.realtimeDiary && !conversation.endedAt) assertOpenRealtimeDiarySave((await tx.objectStore("conversations").get(conversation.id)) as Conversation | undefined, conversation);
    await tx.objectStore("conversations").put(withoutDeletedMemoryRefs(conversation, tombs));
  } catch (error) { await abortAndSettleTransaction(tx, error); }
  await tx.done;
}

export async function getConversation(id: string) {
  const db = await getDB();
  return db.get("conversations", id);
}

export async function getAllConversations() {
  const db = await getDB();
  return db.getAll("conversations");
}

/**
 * STORAGE-LAYER INVARIANT (root cause of the 2026 Memory contamination): a Memory's lineage (the conversation it came from) never changes. Any write
 * that would replace a STORED Memory with one from ANOTHER conversation is refused here, whoever the caller is (Capture, restore, apply, repair). The
 * original bug let an AI-chosen id overwrite another conversation's Memory; with this check the same mistake in any future writer fails loudly and
 * writes nothing, instead of destroying data. Pure; the caller passes the stored record it read INSIDE its transaction.
 */
export class MemoryLineageViolationError extends Error {
  constructor(public readonly memoryId: string) { super("memory-lineage-violation"); this.name = "MemoryLineageViolationError"; }
}
export function assertMemoryLineage(stored: { id: string; conversationId?: string | null } | undefined, incoming: { id: string; conversationId?: string | null }): void {
  if (stored?.conversationId && incoming.conversationId !== stored.conversationId) throw new MemoryLineageViolationError(incoming.id);
}
/** Thrown when a write that was computed from an earlier read finds the stored record changed in the meantime (lost-update protection). */
export class ConcurrentModificationError extends Error {
  constructor(public readonly recordId: string) { super("concurrent-modification"); this.name = "ConcurrentModificationError"; }
}

export async function putMemoryObject(memoryObject: MemoryObject) {
  const db = await getDB();
  const tx = db.transaction(["memoryObjects"], "readwrite");
  try {
    assertMemoryLineage(await tx.objectStore("memoryObjects").get(memoryObject.id), memoryObject);
    await tx.objectStore("memoryObjects").put(memoryObject);
  } catch (error) { await abortAndSettleTransaction(tx, error); }
  await tx.done;
}

/**
 * Restore-from-Vault writers (the user pressed "restore"). A stored record is replaced ONLY by a version that is strictly newer IN TIME (timestamps are
 * parsed, never compared as strings, so different UTC offsets order correctly); a record that is identical is left as it is; anything else is kept:
 * an older copy, a copy with the SAME version but different content (a local-only change such as a revisit prompt does not advance `updatedAt`),
 * and a copy whose timestamp can not be parsed (fail closed). A Memory also passes the lineage invariant. Nothing local is silently discarded.
 */
export type RestoreWriteResult = "written" | "kept-local" | "tombstoned";
/** Strict ISO-8601 instant (`YYYY-MM-DDTHH:MM:SS[.fff](Z|±HH:MM)`) with a REAL calendar date and clock time; anything else is null (Date.parse alone would normalise "2026-02-30" to March 2). */
const ISO_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|[+-](\d{2}):(\d{2}))$/;
export function strictInstantOf(iso: unknown): number | null {
  if (typeof iso !== "string") return null;
  const m = ISO_INSTANT.exec(iso);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])];
  const day = new Date(Date.UTC(y, mo - 1, d));
  if (mo < 1 || mo > 12 || day.getUTCFullYear() !== y || day.getUTCMonth() !== mo - 1 || day.getUTCDate() !== d || h > 23 || mi > 59 || s > 59) return null;
  if (m[7] !== undefined && (Number(m[7]) > 23 || Number(m[8]) > 59)) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
}
const instantOf = strictInstantOf;
/** true only when `incoming` is strictly newer than `stored` as a point in time; equal, older or unparseable => false */
export function isStrictlyNewerVersion(stored: { updatedAt: string }, incoming: { updatedAt: string }): boolean {
  const a = instantOf(stored.updatedAt), b = instantOf(incoming.updatedAt);
  return a !== null && b !== null && b > a;
}
const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
async function sanitizeIncoming<T>(tx: { objectStore(name: string): any }, store: "conversations" | "memoryObjects" | "sources", record: T, tombs: TombstoneMap | null): Promise<T> {   // eslint-disable-line @typescript-eslint/no-explicit-any
  if (store === "memoryObjects") return (await sanitizeTombstonedLinksInTx(tx, record as unknown as MemoryObject, tombs)).memory as unknown as T;
  if (store === "conversations") return (await sanitizeTombstonedMemoryRefsInTx(tx, record as unknown as Conversation, tombs)).conversation as unknown as T;
  return record;
}
async function restoreIfNotNewer<T extends { id: string; updatedAt: string }>(store: "conversations" | "memoryObjects" | "sources", record: T, check?: (stored: T | undefined) => void): Promise<RestoreWriteResult> {
  const db = await getDB();
  const tx = db.transaction(store === "memoryObjects" || store === "conversations" ? [store, "settings", "vaultOutbox"] : [store, "settings", "vaultIdentity"], "readwrite");
  let result: RestoreWriteResult = "written";
  try {
    const os = tx.objectStore(store) as unknown as { get(id: string): Promise<T | undefined>; put(v: T): Promise<unknown> };
    const stored = await os.get(record.id);
    check?.(stored);
    const kind: TombstoneKind = store === "conversations" ? "conversation" : store === "memoryObjects" ? "memory" : "source";
    const tombs = parseTombstoneMap(await tx.objectStore("settings").get(TOMBSTONES_KEY));
    if (kind === "source" ? (await sourceWriteBlockInTx(tx, record as unknown as Source, stored as unknown as Source | undefined)) !== null
      : kind === "memory" ? memoryBlocked(tombs, record as unknown as MemoryObject) : blockedByTombstone(tombs, kind, record.id)) result = "tombstoned";   // deleted by the user: not restored (a strict deletion marker is the one exception)
    else if (stored === undefined) await os.put(await sanitizeIncoming(tx, store, record, tombs));
    else if (sameJson(stored, record)) result = "written";             // identical: nothing to do
    else if (isStrictlyNewerVersion(stored, record)) await os.put(await sanitizeIncoming(tx, store, record, tombs));
    else result = "kept-local";
  } catch (error) { await abortAndSettleTransaction(tx, error); }
  await tx.done;
  return result;
}
export const restoreConversationIfNotNewer = (conversation: Conversation) => restoreIfNotNewer("conversations", conversation);
export const restoreMemoryObjectIfNotNewer = (memoryObject: MemoryObject) => restoreIfNotNewer("memoryObjects", memoryObject, (stored) => assertMemoryLineage(stored, memoryObject));
export const restoreSourceIfNotNewer = (source: Source) => restoreIfNotNewer("sources", source);

export async function getAllMemoryObjects() {
  const db = await getDB();
  return db.getAll("memoryObjects");
}

export async function getMemoryObject(id: string) {
  const db = await getDB();
  return db.get("memoryObjects", id);
}

/**
 * Source基盤（最小構成）のCRUD。Vault保存・Importer・検索は今回のスコープ外
 * （IndexedDBへの保存・取得のみ。putMemoryObject等と同じ薄いラッパーパターンを踏襲する）。
 */
export async function saveSource(source: Source) {
  const db = await getDB();
  const tx = db.transaction(["sources", "settings", "vaultIdentity"], "readwrite");
  try {
    // 削除済み（tombstone）のSourceは、古い画面・遅延書き込みで復活させない。
    // 厳密な削除マーカーだけが例外。tombstone store破損時はfail-closed（マーカー例外も開かない）。
    const stored = (await tx.objectStore("sources").get(source.id)) as Source | undefined;
    await assertSourceWriteAllowedInTx(tx, source, stored);
    await tx.objectStore("sources").put(source);
  } catch (error) { await abortAndSettleTransaction(tx, error); }
  await tx.done;
}

export async function getSource(id: string) {
  const db = await getDB();
  return db.get("sources", id);
}

export async function getAllSources() {
  const db = await getDB();
  return db.getAll("sources");
}

export async function deleteSource(id: string) {
  const db = await getDB();
  await db.delete("sources", id);
}

export interface MissingRecordsToImport {
  conversations: Conversation[];
  memoryObjects: MemoryObject[];
  sources: Source[];
}

export interface ImportMissingRecordsResult {
  insertedConversations: number;
  insertedMemoryObjects: number;
  insertedSources: number;
  skippedConversations: number;
  skippedMemoryObjects: number;
  skippedSources: number;
}

/**
 * Android Vault問題（db.ts transaction失敗時のsettle回収）：`tx.store.get()`/
 * `tx.store.add()`のいずれかがthrowした場合、そのtransaction自体の完了/abortを
 * 未回収のまま放置しない（`tx.done`をawaitしないまま関数を抜けると、後から
 * transactionが自動abortして`tx.done`がrejectした際にunhandled rejectionとして
 * 残ってしまう）。
 *
 * 明示的に`tx.abort()`を呼び、`tx.done`のresolve/rejectを必ず（catchして）
 * 回収してから、元のerrorをそのまま呼び出し元へ再throwする——エラーの中身は
 * 一切変えず、正常経路のtransaction原子性（get→addの間に何も割り込めない）にも
 * 影響しない。`tx.abort()`自体が失敗する場合（既にtransactionが完了/abort済み等）は
 * 無視してよい（目的はあくまで`tx.done`を確実に解決させることだけのため）。
 */
async function abortAndSettleTransaction(tx: { abort(): void; done: Promise<void> }, error: unknown): Promise<never> {
  try {
    tx.abort();
  } catch {
    // 既にfinished状態のtransactionへのabort()呼び出しは例外を投げることがあるが、
    // ここでは無視してよい。
  }
  await tx.done.catch(() => {
    // abortに伴うtx.doneのrejectをここで確実に回収する（unhandled rejection防止）。
    // 元のerror自体は下でそのままthrowする。
  });
  throw error;
}

// ===========================================================================================================
// Data lifecycle: tombstones (the user's deletion intent). One settings value (`tombstones:v1`) holds a map "kind:id" -> Tombstone. A tombstone holds
// ids, dates and states only, never record text. While a tombstone exists, NO path that copies records from the Vault into IndexedDB (auto import,
// resync add, manual restore) may re-insert that record: a deleted record can not come back by itself. A corrupt tombstone store fails CLOSED
// (every re-insertion is refused) instead of silently disabling the guard.
// ===========================================================================================================
// "source"は入り口再編・単位2で追加。単位4-1で削除マーカー例外・非マーカー上書き禁止の共通述語（下記 sourceWriteBlock）と sourceId/sourceType を追加。
export type TombstoneKind = "memory" | "conversation" | "source";
export type TombstoneVaultState = "unverified" | "absent" | "kept";
export interface Tombstone {
  v: 1;
  /** Physical deletion is explicit and resumable. Keep this guard until an explicit allow-back. */
  physicalDeletion?: "pending" | "complete";
  /** A Vault-only cascade child's pending work is owned by this conversation's journal. */
  physicalDeletionParent?: string;
  kind: TombstoneKind;
  id: string;
  deletedAt: string;
  /** where the Vault copy lives, for the read-only check (memory: its date -> day file; conversation: its start) */
  date?: string;
  startedAt?: string;
  conversationId?: string;
  /** memory tombstones only: the Source this Memory was made from (cascade judgement and display; unit 4-1) */
  sourceId?: string;
  /** memory tombstones: the origin Source type for display ("note" shows as メモ); source tombstones: the Source's own type */
  sourceType?: string;
  /** conversation tombstones only: the user deleted the conversation TOGETHER with its Memories, so a Memory of this conversation that is not on this device yet is not imported either */
  cascade?: boolean;
  /** note Source cascade tombstones only (unit 4-2): the deletion marker's identity, so the Vault plan can rebuild the exact marker Markdown (ids/dates only, never text) */
  markerCreatedAt?: string;
  markerUpdatedAt?: string;
  /** note Source cascade tombstones only: the version the user confirmed deleting; a Vault copy NEWER than this (edited elsewhere after the confirmation) stops the plan instead of being overwritten */
  deletedSourceUpdatedAt?: string;
  deletedSourceHash?: string;
  /** note old-generation cleanup tombstones only (unit 4-3): this Memory was superseded by a newer Capture generation of the note and is being physically removed; never liftable back */
  noteCleanup?: true;
  /** note cleanup tombstones only: the note Source whose generation change superseded this Memory */
  cleanupSourceId?: string;
  /** note cleanup tombstones only: the capturedHash of the generation that superseded this Memory */
  cleanupCapturedHash?: string;
  /** the cleanup plan OWNER tombstone only: every superseded Memory id of that one generation change (the generation is one deletion plan, design §8.3) */
  cleanupIds?: string[];
  /** "unverified": the Vault may still hold a copy; "absent": verified gone; "kept": the user chose to keep the Vault copy (it can not come back into the app) */
  vault: TombstoneVaultState;
  vaultCheckedAt?: string;
  /** the Vault this device was paired with when the user deleted the record (null: not paired / unknown). A check against a DIFFERENT Vault says nothing about this one, so it never lets the tombstone be forgotten. */
  vaultId?: string | null;
}
export const TOMBSTONES_KEY = "tombstones:v1";
const deletionJournalKey = (kind: TombstoneKind, id: string) => `physical-deletion:v1:${kind}:${id}`;
export async function readPhysicalDeletionJournal(kind: TombstoneKind, id: string): Promise<string | undefined> {
  return (await getDB()).get("settings", deletionJournalKey(kind, id));
}
/** The confirmed plan and the non-liftable guard commit together, BEFORE any Vault mutation. */
export async function beginPhysicalDeletion(expected: Tombstone, journal: string, discoveredMemoryIds: string[] = []): Promise<void> {
  const tx = (await getDB()).transaction([...LIFECYCLE_STORES], "readwrite");
  try {
    await assertNoPendingRecoveryInTx(tx);
    const s = tx.objectStore("settings");
    const map = parseTombstoneMap(await s.get(TOMBSTONES_KEY));
    if (!map || JSON.stringify(map[tombstoneId(expected.kind, expected.id)]) !== JSON.stringify(expected)) throw new Error("deletion-intent-changed");
    // Unit 4-3: one superseded generation is one plan. The owner tombstone carries
    // cleanupIds; only those ids may join the plan, and only while their origin is
    // still the note that superseded them.
    const cleanup = expected.kind === "memory" && expected.noteCleanup === true && !!expected.cleanupSourceId && !!expected.cleanupIds?.length;
    if (discoveredMemoryIds.length && !cleanup && ((expected.kind !== "conversation" && expected.kind !== "source") || !expected.cascade)) throw new Error("unconfirmed-cascade");
    if (cleanup && discoveredMemoryIds.some((id) => !expected.cleanupIds!.includes(id))) throw new Error("unconfirmed-cascade");
    for (const id of discoveredMemoryIds) {
      const m = await tx.objectStore("memoryObjects").get(id);
      if (m && (cleanup ? memoryOriginSourceId(m) !== expected.cleanupSourceId : expected.kind === "source" ? memoryOriginSourceId(m) !== expected.id : m.conversationId !== expected.id)) throw new Error("cascade-child-owner-changed");
      const old = map[tombstoneId("memory", id)];
      await removeMemoryInTx(tx, cleanup
        ? (m ? { ...m, sourceId: expected.cleanupSourceId, metadata: { ...m.metadata, sourceType: m.metadata?.sourceType ?? "note" } } : { id, sourceId: expected.cleanupSourceId, metadata: { sourceType: "note" } })
        : m
        ? (expected.kind === "source" ? { ...m, sourceId: expected.id, metadata: { ...m.metadata, sourceType: m.metadata?.sourceType ?? expected.sourceType } } : m)
        : (expected.kind === "source" ? { id, sourceId: expected.id, metadata: { sourceType: expected.sourceType } } : { id, conversationId: expected.id }), expected.deletedAt, map, { status: "deleted", countersUpdated: 0, conversationUpdated: false });
      if (old?.physicalDeletion === "pending" && !old.physicalDeletionParent) map[tombstoneId("memory", id)] = old;
      else map[tombstoneId("memory", id)] = {
        ...map[tombstoneId("memory", id)],
        ...(map[tombstoneId("memory", id)].date === undefined && old?.date !== undefined ? { date: old.date } : {}),
        ...(old?.noteCleanup ? { noteCleanup: true as const, cleanupSourceId: old.cleanupSourceId, cleanupCapturedHash: old.cleanupCapturedHash } : {}),
        vaultId: expected.vaultId, physicalDeletion: "pending", physicalDeletionParent: expected.id,
      };
    }
    map[tombstoneId(expected.kind, expected.id)] = { ...expected, physicalDeletion: "pending" };
    await s.put(JSON.stringify(map), TOMBSTONES_KEY);
    await s.put(journal, deletionJournalKey(expected.kind, expected.id));
  } catch (e) { await abortAndSettleTransaction(tx, e); }
  await tx.done;
}
export async function finishPhysicalDeletion(expected: Tombstone): Promise<void> {
  const tx = (await getDB()).transaction(["settings"], "readwrite");
  try {
    const s = tx.objectStore("settings");
    const map = parseTombstoneMap(await s.get(TOMBSTONES_KEY));
    const t = map?.[tombstoneId(expected.kind, expected.id)];
    if (!map || !t || t.deletedAt !== expected.deletedAt || t.physicalDeletion !== "pending") throw new Error("deletion-intent-changed");
    map[tombstoneId(t.kind, t.id)] = { ...t, physicalDeletion: "complete", vault: "absent" };
    for (const child of Object.values(map)) if ((((t.kind === "conversation" || t.kind === "source") && t.cascade) || (t.kind === "memory" && t.noteCleanup === true && !!t.cleanupIds?.length)) && child.physicalDeletionParent === t.id && (child.deletedAt === t.deletedAt || (t.noteCleanup === true && child.noteCleanup === true && child.cleanupSourceId === t.cleanupSourceId)) && child.physicalDeletion === "pending") {
      child.physicalDeletion = "complete"; child.vault = "absent"; delete child.physicalDeletionParent;
    }
    await s.put(JSON.stringify(map), TOMBSTONES_KEY);
    await s.delete(deletionJournalKey(t.kind, t.id));
  } catch (e) { await abortAndSettleTransaction(tx, e); }
  await tx.done;
}
const tombstoneId = (kind: TombstoneKind, id: string) => `${kind}:${id}`;
type TombstoneMap = Record<string, Tombstone>;
/** null = the stored value is corrupt (callers must fail closed) */
function parseTombstoneMap(raw: unknown): TombstoneMap | null {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "string") return null;
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as TombstoneMap) : null;
  } catch { return null; }
}
export class TombstoneStoreCorruptError extends Error { constructor() { super("tombstone-store-corrupt"); this.name = "TombstoneStoreCorruptError"; } }
const blockedByTombstone = (map: TombstoneMap | null, kind: TombstoneKind, id: string) => map === null || Object.prototype.hasOwnProperty.call(map, tombstoneId(kind, id));
/** The Source a Memory came from: top-level sourceId, or the metadata.sourceDetail.sourceId copy (either alone is enough for the cascade guard). */
export function memoryOriginSourceId(m: { sourceId?: string | null; metadata?: { sourceDetail?: Record<string, string> } | null }): string | undefined {
  return m.sourceId ?? m.metadata?.sourceDetail?.sourceId ?? undefined;
}
/** a Memory is blocked by its own tombstone OR by a cascade deletion of the conversation / Source it belongs to */
const memoryBlocked = (map: TombstoneMap | null, m: { id: string; conversationId?: string | null; sourceId?: string | null; metadata?: { sourceDetail?: Record<string, string> } | null }) =>
  blockedByTombstone(map, "memory", m.id)
  || (!!m.conversationId && map !== null && map[tombstoneId("conversation", m.conversationId)]?.cascade === true)
  || (!!memoryOriginSourceId(m) && map !== null && map[tombstoneId("source", memoryOriginSourceId(m)!)]?.cascade === true);
/** true when the Memory must not be (re)inserted: tombstoned itself, deleted with its conversation/Source, or the tombstone store is unreadable (fail closed) */
export async function isMemoryBlockedByTombstone(m: { id: string; conversationId?: string | null; sourceId?: string | null; metadata?: { sourceDetail?: Record<string, string> } | null }): Promise<boolean> {
  const db = await getDB();
  return memoryBlocked(parseTombstoneMap(await db.get("settings", TOMBSTONES_KEY)), m);
}

export async function listTombstones(): Promise<Tombstone[]> {
  const db = await getDB();
  const map = parseTombstoneMap(await db.get("settings", TOMBSTONES_KEY));
  if (map === null) throw new TombstoneStoreCorruptError();
  return Object.values(map).sort((a, b) => a.deletedAt.localeCompare(b.deletedAt));
}
export async function getTombstone(kind: TombstoneKind, id: string): Promise<Tombstone | undefined> {
  const db = await getDB();
  const map = parseTombstoneMap(await db.get("settings", TOMBSTONES_KEY));
  if (map === null) throw new TombstoneStoreCorruptError();
  return map[tombstoneId(kind, id)];
}
/**
 * The confirmed-deletion guard for a note marker write (unit 4-2): the version the
 * user confirmed deleting, from the source cascade tombstone. Undefined when there
 * is no such tombstone (or it carries no confirmed version) — the background marker
 * writers then refuse to overwrite any body copy (fail closed; see
 * noteDeletionMarkerOverwriteIsUnconfirmed). A corrupt tombstone store throws.
 */
export async function getNoteDeletionGuard(id: string): Promise<NoteDeletionGuard | undefined> {
  const t = await getTombstone("source", id);
  if (!t || t.cascade !== true || !t.deletedSourceUpdatedAt) return undefined;
  return { deletedSourceUpdatedAt: t.deletedSourceUpdatedAt, deletedSourceHash: t.deletedSourceHash };
}
/** true when the record is tombstoned, and also when the tombstone store is unreadable (fail closed) */
export async function isTombstoned(kind: TombstoneKind, id: string): Promise<boolean> {
  const db = await getDB();
  return blockedByTombstone(parseTombstoneMap(await db.get("settings", TOMBSTONES_KEY)), kind, id);
}
// ===========================================================================================================
// 入り口再編・単位4-1：削除マーカー例外＋非マーカー版上書き禁止の共通述語と、
// overlay / 確認済み集合（noteInvalidation.ts）の永続化・書き戻し遮断。
//
// マーカーは tombstone の Vault 表現であり復活ではない：厳密なマーカー形で
// 同一 id/createdAt/sourceType のメモだけが tombstone の下でも保存・投影・
// 取り込みできる。逆に既存 canonical がマーカーなら、非マーカー版の書き込みは
// tombstone の有無によらず拒否する。tombstone store 破損時は fail-closed で、
// マーカー例外も開かない。削除 overlay のあるメモへの非マーカー版取り込みも
// 同じ述語で止める（§7.2：古い Source 読み込みで削除を解除しない）。
// ===========================================================================================================

/** Thrown when a non-marker version would overwrite a deletion-marker canonical (or a marker of another identity). Nothing is written. */
export class SourceMarkerOverwriteError extends Error {
  constructor(public readonly recordId: string) { super("source-deletion-marker-overwrite-refused"); this.name = "SourceMarkerOverwriteError"; }
}
/** Thrown when the note-invalidation overlay store is corrupt and a Capture landing must fail closed. Nothing is written. */
export class NoteOverlayCorruptError extends Error {
  constructor() { super("note-invalidation-overlay-corrupt"); this.name = "NoteOverlayCorruptError"; }
}

export type SourceWriteBlock = "tombstone-corrupt" | "tombstoned" | "marker-overwrite" | "deleted-overlay";

/**
 * The ONE predicate every Source write path applies (design §2.1). `stored` is the
 * canonical record read inside the caller's transaction (undefined when absent).
 * Returns the block reason, or null when the write may proceed.
 */
export function sourceWriteBlock(
  tombs: TombstoneMap | null,
  overlay: NoteOverlayState | null,
  currentVaultId: string | null,
  incoming: Source,
  stored: Source | undefined,
): SourceWriteBlock | null {
  const incomingMarker = isNoteDeletionMarker(incoming);
  const storedMarker = stored !== undefined && isNoteDeletionMarker(stored);
  if (storedMarker && !incomingMarker) return "marker-overwrite";
  if (incomingMarker && stored && (stored.createdAt !== incoming.createdAt || stored.sourceType !== incoming.sourceType)) return "marker-overwrite";
  if (incomingMarker && storedMarker && Date.parse(incoming.updatedAt) < Date.parse(stored!.updatedAt)) return "marker-overwrite";
  if (tombs === null) return "tombstone-corrupt";
  if (tombs[tombstoneId("source", incoming.id)] && !incomingMarker) return "tombstoned";
  if (!incomingMarker && overlay && applicableOverlayEntry(overlay, currentVaultId, incoming.id)?.kind === "deleted") return "deleted-overlay";
  return null;
}

/** Throws the refusal for a blocked Source write (tombstone / marker overwrite / deleted overlay). */
function throwSourceWriteBlock(block: SourceWriteBlock, id: string): never {
  if (block === "marker-overwrite") throw new SourceMarkerOverwriteError(id);
  throw new TombstonedRecordError("source", id);
}

/**
 * このページ読み込み（セッション）の識別子。確認済み集合はセッション束縛：
 * 前セッションで確認済みでも、閉じている間に他端末が削除・更新した可能性が
 * あるため、再起動後は Source の再確認が済むまで由来Memoryの書き戻しを
 * 保留する（起動時 flush の再投影窓を塞ぐ）。モジュール読み込み＝セッション
 * 開始なので、起動処理の順序に依存せず最初から無効化されている。
 */
let noteGateSessionId: string = globalThis.crypto?.randomUUID?.() ?? `session-${Date.now()}-${Math.random()}`;

/** 新しいセッションとして扱い直す（再起動の再現・テスト用）。前セッションの確認済みは無効になる。 */
export function beginNewNoteGateSession(sessionId?: string): string {
  noteGateSessionId = sessionId ?? globalThis.crypto?.randomUUID?.() ?? `session-${Date.now()}-${Math.random()}`;
  return noteGateSessionId;
}

interface NoteGateState {
  /** applicable overlay (vaultId-mismatched state reads as empty), or null when corrupt (fail-closed) */
  overlay: NoteOverlayState | null;
  confirmed: NoteConfirmedSourcesState | null;
  vaultId: string | null;
  epoch: number;
}

/** Reads overlay / confirmed set / pairing inside the caller's transaction (must include "settings" and "vaultIdentity"). */
async function readNoteGateInTx(tx: { objectStore(name: string): any }): Promise<NoteGateState> {   // eslint-disable-line @typescript-eslint/no-explicit-any
  const settings = tx.objectStore("settings");
  const [overlayRaw, confirmedRaw, epochRaw, identity] = await Promise.all([
    settings.get(NOTE_INVALIDATION_KEY),
    settings.get(NOTE_CONFIRMED_SOURCES_KEY),
    settings.get(ACTIVE_VAULT_EPOCH_KEY),
    tx.objectStore("vaultIdentity").get(VAULT_IDENTITY_RECORD_ID),
  ]);
  const vaultId = (identity as VaultIdentityRecord | undefined)?.vaultId ?? null;
  const parsedOverlay = parseNoteOverlayState(overlayRaw);
  const overlay = parsedOverlay === null ? null
    : parsedOverlay.vaultId === vaultId ? parsedOverlay
    : { vaultId, epoch: parsedOverlay.epoch, entries: {} };
  const epochStatus = parseStoredEpoch(epochRaw);
  const parsedConfirmed = parseNoteConfirmedSourcesState(confirmedRaw);
  // 前セッションの確認は今回の確認ではない（再起動で無効化。overlay自体は保持される）
  const confirmed = parsedConfirmed && parsedConfirmed.sessionId !== noteGateSessionId
    ? { ...parsedConfirmed, sourceIds: [] }
    : parsedConfirmed;
  return {
    overlay,
    confirmed,
    vaultId,
    epoch: epochStatus.status === "valid" ? epochStatus.epoch : epochStatus.status === "missing" ? 0 : -1,
  };
}

/** The source-write block for `incoming`, read inside the caller's transaction (must include "settings" and "vaultIdentity"). */
async function sourceWriteBlockInTx(tx: { objectStore(name: string): any }, incoming: Source, stored: Source | undefined): Promise<SourceWriteBlock | null> {   // eslint-disable-line @typescript-eslint/no-explicit-any
  const tombs = parseTombstoneMap(await tx.objectStore("settings").get(TOMBSTONES_KEY));
  const gate = await readNoteGateInTx(tx);
  return sourceWriteBlock(tombs, gate.overlay, gate.vaultId, incoming, stored);
}

/** Asserts a Source write may proceed; throws (writing nothing) when blocked. */
async function assertSourceWriteAllowedInTx(tx: { objectStore(name: string): any }, incoming: Source, stored: Source | undefined): Promise<void> {   // eslint-disable-line @typescript-eslint/no-explicit-any
  const block = await sourceWriteBlockInTx(tx, incoming, stored);
  if (block) throwSourceWriteBlock(block, incoming.id);
}

/**
 * Why a note-derived Memory must not be written back to the Vault right now
 * (design §2.5 suspended / §6.3 unconfirmed), or null when it may.
 * Reads inside the caller's transaction (must include "settings", "sources", "vaultIdentity").
 */
async function noteWriteBackBlockInTx(tx: { objectStore(name: string): any }, memory: MemoryObject): Promise<NoteWriteBackBlockReason | null> {   // eslint-disable-line @typescript-eslint/no-explicit-any
  if (!isNoteDerivedMemory(memory)) return null;
  const gate = await readNoteGateInTx(tx);
  const sources = (await tx.objectStore("sources").getAll()) as Source[];
  const usable = usableNoteMemoryIds(sources, gate.overlay);
  return noteMemoryWriteBackBlock(memory, usable, isNoteSourceConfirmed(gate.confirmed, gate.vaultId, gate.epoch, memory.sourceId!));
}

/**
 * Thrown when a result that was generated from note-derived material must not land
 * because that material was invalidated while the result was being produced
 * (entry redesign unit 4-5, owner decision 5). Nothing is written; the caller
 * keeps the user's own input and offers a retry instead of saving the result.
 */
export class NoteMaterialInvalidatedError extends Error {
  constructor(public readonly invalidatedIds: string[]) { super("note-material-invalidated"); this.name = "NoteMaterialInvalidatedError"; }
}

/**
 * Landing check inside the caller's transaction (must include "settings",
 * "sources", "vaultIdentity"): which of `materialIds` (note-derived Memories the
 * result was generated from) are no longer usable — edited / deleted /
 * superseded / overlay-subtracted / individually tombstoned since they were
 * read. Checking inside the landing transaction leaves no race window between
 * the check and the write: a note edit is itself a write to "sources" /
 * "settings", so it serialises either before this transaction (and is seen) or
 * after it (and the result legitimately landed first).
 */
async function invalidatedNoteMaterialInTx(
  tx: { objectStore(name: string): any },   // eslint-disable-line @typescript-eslint/no-explicit-any
  materialIds: readonly string[],
  tombs: TombstoneMap | null,
): Promise<string[]> {
  if (materialIds.length === 0) return [];
  const gate = await readNoteGateInTx(tx);
  const sources = (await tx.objectStore("sources").getAll()) as Source[];
  const invalidated = invalidatedNoteMaterialIds(materialIds, usableNoteMemoryIds(sources, gate.overlay));
  for (const id of materialIds) {
    if (!invalidated.includes(id) && blockedByTombstone(tombs, "memory", id)) invalidated.push(id);
  }
  return invalidated;
}

/** Adjusts a freshly built outbox entry for the note write-back block: pending becomes held; a note-held entry that may write again becomes pending. */
function adjustEntryForNoteBlock(entry: VaultOutboxEntry, block: NoteWriteBackBlockReason | null, now: string): VaultOutboxEntry {
  if (block && entry.status === "pending") return { ...entry, status: "held", heldReason: block, updatedAt: now };
  if (block && entry.status === "held" && isNoteWriteBackHeldReason(entry.heldReason) && entry.heldReason !== block) return { ...entry, heldReason: block, updatedAt: now };
  if (!block && entry.status === "held" && isNoteWriteBackHeldReason(entry.heldReason)) return { ...entry, status: "pending", heldReason: null, updatedAt: now };
  return entry;
}

/**
 * Brings held/pending note-derived Memory outbox entries in line with the current
 * gate state, inside the caller's transaction (must include "settings", "sources",
 * "memoryObjects", "vaultOutbox", "vaultIdentity"): blocked pending entries become
 * held (suspended / unconfirmed), note-held entries that may write again are
 * re-queued as pending (automatic resume). Done entries and other holds are untouched.
 */
async function reconcileNoteMemoryOutboxInTx(tx: { objectStore(name: string): any }, now: string, onlySourceIds?: ReadonlySet<string>): Promise<void> {   // eslint-disable-line @typescript-eslint/no-explicit-any
  const gate = await readNoteGateInTx(tx);
  const sources = (await tx.objectStore("sources").getAll()) as Source[];
  const usable = usableNoteMemoryIds(sources, gate.overlay);
  const outbox = tx.objectStore("vaultOutbox");
  for (const entry of (await outbox.getAll()) as VaultOutboxEntry[]) {
    if (entry.recordType !== "memory" && entry.recordType !== "reflection") continue;
    if (entry.status === "done") continue;
    if (entry.status === "held" && !isNoteWriteBackHeldReason(entry.heldReason)) continue;
    const memory = (await tx.objectStore("memoryObjects").get(entry.recordId)) as MemoryObject | undefined;
    if (!memory || !isNoteDerivedMemory(memory)) continue;
    if (onlySourceIds && !onlySourceIds.has(memory.sourceId!)) continue;
    const block = noteMemoryWriteBackBlock(memory, usable, isNoteSourceConfirmed(gate.confirmed, gate.vaultId, gate.epoch, memory.sourceId!));
    const adjusted = adjustEntryForNoteBlock(entry, block, now);
    if (adjusted !== entry) await outbox.put(adjusted);
  }
}

export interface NoteInvalidationSnapshot {
  overlay: NoteOverlayState | null;
  confirmed: NoteConfirmedSourcesState | null;
  vaultId: string | null;
  epoch: number;
}

/** Read-only snapshot of the overlay / confirmed gate for the current pairing. */
export async function readNoteInvalidationSnapshot(): Promise<NoteInvalidationSnapshot> {
  const db = await getDB();
  const tx = db.transaction(["settings", "vaultIdentity"], "readonly");
  const gate = await readNoteGateInTx(tx);
  await tx.done;
  return gate;
}

const NOTE_GATE_STORES = ["settings", "sources", "memoryObjects", "vaultOutbox", "vaultIdentity"] as const;

/** Marks Sources as Vault-state-confirmed inside the caller's transaction and re-queues held note Memories that may write again. */
async function markNoteSourcesConfirmedInTx(tx: { objectStore(name: string): any }, sourceIds: readonly string[], now: string): Promise<void> {   // eslint-disable-line @typescript-eslint/no-explicit-any
  if (sourceIds.length === 0) return;
  const gate = await readNoteGateInTx(tx);
  const base: NoteConfirmedSourcesState = gate.confirmed && gate.confirmed.vaultId === gate.vaultId && gate.confirmed.epoch === gate.epoch && gate.confirmed.sessionId === noteGateSessionId
    ? gate.confirmed : { vaultId: gate.vaultId, epoch: gate.epoch, sessionId: noteGateSessionId, sourceIds: [] };
  const merged = [...new Set([...base.sourceIds, ...sourceIds])];
  await tx.objectStore("settings").put(serializeNoteConfirmedSourcesState({ ...base, sourceIds: merged }), NOTE_CONFIRMED_SOURCES_KEY);
  await reconcileNoteMemoryOutboxInTx(tx, now, new Set(sourceIds));
}

/**
 * Records Sources whose Vault-side state is now confirmed (design §6.3 (i)/(ii)/(iii)),
 * and automatically re-queues their held note-derived Memories. When `expectedVaultId` /
 * `expectedEpoch` are given (a classification that started before a Vault switch), a
 * mismatch means the confirmation belongs to the old world and is ignored.
 */
export async function markNoteSourcesConfirmed(sourceIds: readonly string[], expected?: { vaultId: string | null; epoch: number }, now: string = new Date().toISOString()): Promise<void> {
  if (sourceIds.length === 0) return;
  const db = await getDB();
  const tx = db.transaction([...NOTE_GATE_STORES], "readwrite");
  try {
    if (expected) {
      const gate = await readNoteGateInTx(tx);
      if (gate.vaultId !== expected.vaultId || gate.epoch !== expected.epoch) { await tx.done; return; }
    }
    await markNoteSourcesConfirmedInTx(tx, sourceIds, now);
  } catch (error) { await abortAndSettleTransaction(tx, error); }
  await tx.done;
}

/**
 * Session-mid invalidation (§6.3 confirmation follow-up): another device's update
 * became known after confirmation, so the confirmed state is withdrawn and pending
 * note-derived Memories of those Sources are held again until re-confirmation.
 */
export async function invalidateNoteSourcesConfirmed(sourceIds: readonly string[], now: string = new Date().toISOString()): Promise<void> {
  if (sourceIds.length === 0) return;
  const db = await getDB();
  const tx = db.transaction([...NOTE_GATE_STORES], "readwrite");
  try {
    const gate = await readNoteGateInTx(tx);
    if (gate.confirmed && gate.confirmed.vaultId === gate.vaultId && gate.confirmed.epoch === gate.epoch) {
      const kept = gate.confirmed.sourceIds.filter((id) => !sourceIds.includes(id));
      if (kept.length !== gate.confirmed.sourceIds.length) {
        await tx.objectStore("settings").put(serializeNoteConfirmedSourcesState({ ...gate.confirmed, sourceIds: kept }), NOTE_CONFIRMED_SOURCES_KEY);
      }
    }
    await reconcileNoteMemoryOutboxInTx(tx, now, new Set(sourceIds));
  } catch (error) { await abortAndSettleTransaction(tx, error); }
  await tx.done;
}

/**
 * Records an invalidation overlay entry (derivation from classification and marker
 * auto-apply are unit 4-4; this is the storage part). The overlay itself is a
 * confirmation (§6.3 (ii)): Memories still usable under it may write back, the
 * subtracted ones are held. Returns false when the overlay store is corrupt
 * (fail-closed is never opened by overwriting).
 */
export async function recordNoteOverlay(sourceId: string, entry: NoteOverlayEntry, now: string = new Date().toISOString()): Promise<boolean> {
  const db = await getDB();
  const tx = db.transaction([...NOTE_GATE_STORES], "readwrite");
  let recorded = false;
  try {
    const settings = tx.objectStore("settings");
    const gate = await readNoteGateInTx(tx);
    const raw = parseNoteOverlayState(await settings.get(NOTE_INVALIDATION_KEY));
    if (raw !== null) {
      const merged = recordNoteOverlayEntry(raw, gate.vaultId, gate.epoch, sourceId, entry);
      if (merged) {
        await settings.put(serializeNoteOverlayState(merged), NOTE_INVALIDATION_KEY);
        recorded = true;
      }
    }
    if (recorded) {
      await markNoteSourcesConfirmedInTx(tx, [sourceId], now);
      await reconcileNoteMemoryOutboxInTx(tx, now, new Set([sourceId]));
    }
  } catch (error) { await abortAndSettleTransaction(tx, error); }
  await tx.done;
  return recorded;
}

/**
 * Releases an overlay entry only on the evidence design §7.2/§7.3 allows
 * (deleted: marker applied / conflict accept-delete; superseded: body reflected
 * with matching set / adopt-device + projection proof / re-edit Capture +
 * projection proof). Re-editing, Capture landing alone, importing an old Source
 * and timestamps never release. On release the Source counts as confirmed and
 * held note Memories are re-queued.
 */
export async function releaseNoteOverlay(sourceId: string, evidence: NoteOverlayReleaseEvidence, now: string = new Date().toISOString()): Promise<boolean> {
  const db = await getDB();
  const tx = db.transaction([...NOTE_GATE_STORES], "readwrite");
  let released = false;
  try {
    const settings = tx.objectStore("settings");
    const gate = await readNoteGateInTx(tx);
    const raw = parseNoteOverlayState(await settings.get(NOTE_INVALIDATION_KEY));
    if (raw !== null && raw.vaultId === gate.vaultId) {
      const entry = raw.entries[sourceId];
      if (entry && canReleaseNoteOverlay(entry, evidence)) {
        const entries = { ...raw.entries };
        delete entries[sourceId];
        await settings.put(serializeNoteOverlayState({ ...raw, epoch: gate.epoch, entries }), NOTE_INVALIDATION_KEY);
        released = true;
      }
    }
    if (released) {
      await markNoteSourcesConfirmedInTx(tx, [sourceId], now);
      await reconcileNoteMemoryOutboxInTx(tx, now, new Set([sourceId]));
    }
  } catch (error) { await abortAndSettleTransaction(tx, error); }
  await tx.done;
  return released;
}

/** Clears overlay + confirmed state (Vault switch commit; same-Vault reconnect keeps them). */
export async function clearNoteInvalidationState(): Promise<void> {
  const db = await getDB();
  const tx = db.transaction(["settings"], "readwrite");
  try {
    await tx.objectStore("settings").delete(NOTE_INVALIDATION_KEY);
    await tx.objectStore("settings").delete(NOTE_CONFIRMED_SOURCES_KEY);
  } catch (error) { await abortAndSettleTransaction(tx, error); }
  await tx.done;
}

/** Tombstone state for a Source, distinguishing a corrupt store (fail-closed, marker exception closed) from a present tombstone. */
export async function getSourceTombstoneState(id: string): Promise<"corrupt" | "tombstoned" | "none"> {
  const db = await getDB();
  const map = parseTombstoneMap(await db.get("settings", TOMBSTONES_KEY));
  if (map === null) return "corrupt";
  return map[tombstoneId("source", id)] ? "tombstoned" : "none";
}

/**
 * Why an incoming Source version must not be written/imported right now
 * (the common predicate, read outside a transaction), or null when it may.
 * Used by resync apply so a blocked version neither lands nor commits the Registry.
 */
export async function sourceWriteBlockReason(incoming: Source): Promise<SourceWriteBlock | null> {
  const db = await getDB();
  const tx = db.transaction(["sources", "settings", "vaultIdentity"], "readonly");
  const stored = (await tx.objectStore("sources").get(incoming.id)) as Source | undefined;
  const block = await sourceWriteBlockInTx(tx, incoming, stored);
  await tx.done;
  return block;
}

/** The Vault queue can hold an old snapshot after deletion cleaned the canonical references. */
export async function hasDeletedMemoryReferences(ids: string[]): Promise<boolean> {
  const map = parseTombstoneMap(await (await getDB()).get("settings", TOMBSTONES_KEY));
  return map === null || ids.some((id) => blockedByTombstone(map, "memory", id));
}
async function mutateTombstones(fn: (map: TombstoneMap) => void): Promise<void> {
  const db = await getDB();
  const tx = db.transaction(["settings"], "readwrite");
  try {
    const store = tx.objectStore("settings");
    const map = parseTombstoneMap(await store.get(TOMBSTONES_KEY));
    if (map === null) throw new TombstoneStoreCorruptError();
    fn(map);
    await store.put(JSON.stringify(map), TOMBSTONES_KEY);
  } catch (error) { await abortAndSettleTransaction(tx, error); }
  await tx.done;
}
/**
 * Binds a tombstone that was created while no Vault was paired (`vaultId: null`) to the Vault
 * now paired, ONLY if it is still exactly the expected tombstone (unit 4-2: a note deleted
 * while disconnected converges when a Vault is connected later; the cascade discovery then
 * finds that Vault's derived Memories). A tombstone already bound to another Vault is never
 * rebound. Returns the bound tombstone, or undefined when nothing was bound.
 */
export async function bindTombstoneVaultIdIfUnbound(expected: Tombstone, vaultId: string): Promise<Tombstone | undefined> {
  let bound: Tombstone | undefined;
  await mutateTombstones((map) => {
    const key = tombstoneId(expected.kind, expected.id);
    const cur = map[key];
    if (cur && cur.vaultId == null && JSON.stringify(cur) === JSON.stringify(expected)) {
      bound = { ...cur, vaultId };
      map[key] = bound;
    } else if (cur && cur.vaultId === vaultId) bound = cur;
  });
  return bound;
}
/** Records a verification verdict ONLY if the tombstone is still exactly the one that was scanned (a decision made meanwhile in another tab is never overwritten). */
export async function setTombstoneVaultStateIfUnchanged(expected: Tombstone, vault: TombstoneVaultState, now: string = new Date().toISOString()): Promise<boolean> {
  let changed = false;
  await mutateTombstones((map) => {
    const key = tombstoneId(expected.kind, expected.id);
    if (map[key] && expected.physicalDeletion !== "pending" && JSON.stringify(map[key]) === JSON.stringify(expected)) { map[key] = { ...expected, vault, vaultCheckedAt: now }; changed = true; }
  });
  return changed;
}
export const setTombstoneVaultState = (kind: TombstoneKind, id: string, vault: TombstoneVaultState, now: string = new Date().toISOString()) =>
  mutateTombstones((map) => { const t = map[tombstoneId(kind, id)]; if (t) map[tombstoneId(kind, id)] = { ...t, vault, vaultCheckedAt: now }; });
/** Removes a tombstone: the record may then be restored from the Vault again ("undelete" - the record itself is NOT recreated here) or, after the purge conditions, forgotten. */
export const clearTombstone = (kind: TombstoneKind, id: string) => mutateTombstones((map) => {
  const cur = map[tombstoneId(kind, id)];
  // Source cascade tombstones and their child Memory tombstones are never lifted here (unit 4-1).
  // Note old-generation cleanup tombstones are never lifted either (unit 4-3): the superseded
  // summary must not return while the note's current generation stands.
  if (cur?.noteCleanup === true) return;
  if (cur?.kind === "source" && cur.cascade === true) return;
  if (cur?.kind === "memory" && cur.sourceId && map[tombstoneId("source", cur.sourceId)]?.cascade === true) return;
  if (cur?.physicalDeletion !== "pending") delete map[tombstoneId(kind, id)];
});
/** Purge: clears the tombstone ONLY if it is still exactly the one the eligibility decision was made on (another tab may have changed its Vault state meanwhile). */
/**
 * "Allow it back" for the user. Same as clearTombstoneIfUnchanged, except that a Memory whose owning Conversation still has a CASCADE tombstone is refused
 * ("parent-guard"): that guard would keep rejecting the Memory anyway, so lifting only the Memory's own record would report success without restoring anything.
 * There is no per-Memory exception and no automatic lifting: the Conversation's guard has to be lifted first.
 */
export async function clearTombstoneForRestoreIfUnchanged(expected: Tombstone): Promise<boolean | "parent-guard"> {
  let result: boolean | "parent-guard" = false;
  await mutateTombstones((map) => {
    const cur = map[tombstoneId(expected.kind, expected.id)];
    if (!cur || cur.physicalDeletion === "pending" || JSON.stringify(cur) !== JSON.stringify(expected)) return;
    if (cur.noteCleanup === true) { result = "parent-guard"; return; }
    if (cur.kind === "source" && cur.cascade === true) { result = "parent-guard"; return; }
    if (cur.kind === "memory" && cur.conversationId && map[tombstoneId("conversation", cur.conversationId)]?.cascade === true) { result = "parent-guard"; return; }
    if (cur.kind === "memory" && cur.sourceId && map[tombstoneId("source", cur.sourceId)]?.cascade === true) { result = "parent-guard"; return; }
    delete map[tombstoneId(expected.kind, expected.id)]; result = true;
  });
  return result;
}
export async function clearTombstoneIfUnchanged(expected: Tombstone): Promise<boolean> {
  let cleared = false;
  await mutateTombstones((map) => {
    const cur = map[tombstoneId(expected.kind, expected.id)];
    const sourceCascade = cur?.noteCleanup === true || cur?.kind === "source" && cur.cascade === true
      || cur?.kind === "memory" && !!cur.sourceId && map[tombstoneId("source", cur.sourceId)]?.cascade === true;
    if (cur && !sourceCascade && cur.physicalDeletion !== "pending" && JSON.stringify(cur) === JSON.stringify(expected)) { delete map[tombstoneId(expected.kind, expected.id)]; cleared = true; }
  });
  return cleared;
}

// ===========================================================================================================
// Data lifecycle: user-initiated deletion, with every reference kept consistent in ONE transaction, and the resolution of stuck Outbox entries.
// Nothing here deletes anything by itself: every call is the user's explicit decision (the /data screen). Vault files are NOT touched here; the tombstone
// records the intent, guards against resurrection and lets the screen verify / guide the removal of the Vault copy.
// ===========================================================================================================
export interface UserDeleteResult { status: "deleted" | "not-found"; countersUpdated: number; conversationUpdated: boolean }

/**
 * Removes one Memory INSIDE the caller's transaction: the record, the link on the OTHER end of each of its links (queued for the Vault), its entry in the
 * owning conversation (queued), its Outbox entries and sync ledger, and records the tombstone in `map` (the caller writes `map` back). Returns false when the Memory is absent.
 */
async function removeMemoryInTx(
  tx: { objectStore(name: string): any },   // eslint-disable-line @typescript-eslint/no-explicit-any
  m: Pick<MemoryObject, "id" | "conversationId" | "sourceId"> & { date?: string; metadata?: { sourceType?: string } }, now: string, map: TombstoneMap, result: UserDeleteResult
): Promise<void> {
  const memories = tx.objectStore("memoryObjects"), conversations = tx.objectStore("conversations"), outbox = tx.objectStore("vaultOutbox"), ledger = tx.objectStore("vaultSyncState");
  // every Memory that links to this one is corrected, whether or not this Memory holds the reciprocal copy of the link (imports can leave one-sided links)
  for (const other of (await memories.getAll()) as MemoryObject[]) {
    if (other.id === m.id) continue;
    const kept = (other.links ?? []).filter((l) => l.sourceId !== m.id && l.targetId !== m.id);
    if (kept.length === (other.links ?? []).length) continue;
    const at = strictlyLaterInstant(other.updatedAt, now);
    const next: MemoryObject = { ...other, links: kept, updatedAt: at, metadata: { ...other.metadata, updatedAt: at } };
    await memories.put(next);
    const type = next.metadata.source === "system-generated" ? "reflection" : "memory";
    const entry = buildOutboxEntryForUpdate(await outbox.get(vaultOutboxIdFor(type, next.id)), type, next.id, at, at);
    await outbox.put(adjustEntryForNoteBlock(entry, await noteWriteBackBlockInTx(tx, next), at));
    result.countersUpdated += 1;
  }
  for (const c of (await conversations.getAll()) as Conversation[]) {
    if (c.memoryObjectIds.includes(m.id)) {
      const at = strictlyLaterInstant(c.updatedAt, now);
      const next: Conversation = { ...c, memoryObjectIds: c.memoryObjectIds.filter((id) => id !== m.id), updatedAt: at, metadata: { ...c.metadata, updatedAt: at } };
      await conversations.put(next);
      await outbox.put(buildOutboxEntryForUpdate(await outbox.get(vaultOutboxIdFor("conversation", c.id)), "conversation", c.id, at, at));
      result.conversationUpdated = true;
    }
  }
  await memories.delete(m.id);
  await tx.objectStore("connectState").delete(m.id);                         // bookkeeping of the Connect step for this Memory (no content)
  for (const type of ["memory", "reflection"]) await outbox.delete(vaultOutboxIdFor(type, m.id));
  await ledger.delete(`memory:${m.id}`);
  map[tombstoneId("memory", m.id)] = { v: 1, kind: "memory", id: m.id, deletedAt: now, date: m.date, conversationId: m.conversationId, sourceId: m.sourceId, sourceType: m.metadata?.sourceType, vault: "unverified" };
  await deleteAcceptedDivergenceInTx(tx, `memory:${m.id}`);
  await deleteAcceptedDivergenceInTx(tx, `reflection:${m.id}`);
}

// ---- Accepted divergence: "keep both as they are" is DURABLE. The marker (outbox id -> the record version the user accepted) lives in settings; the
// startup integrity reconcile skips a done entry whose marker matches its version, so the same mismatch is not re-held. A later change of the record
// (a new version) no longer matches and is projected normally. The marker is dropped with the record.
export const ACCEPTED_DIVERGENCE_KEY = "divergence:v1";
/**
 * 意思marker（保存断念・受容済み食い違い）のstrict parse（第1段階統合）。
 * 不在（undefined/null）だけが「意思なし」。文字列でない・JSON不正・配列・
 * 値が文字列でない項目を含むものは null＝破損として区別する。破損を空として
 * 読むと、止めた自動保存が再開する（fail-open）ため、自動書き手は止まる側へ倒し、
 * 破損値自体はRMWで上書きしない。出口は内容確認のうえで破損markerだけを消す
 * 明示操作（clearCorruptIntentMarkers、DataAdvancedPanel）。
 */
function parseDivergence(raw: unknown): Record<string, string> | null {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "string") return null;
  let v: unknown;
  try { v = JSON.parse(raw); } catch { return null; }
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  for (const value of Object.values(v as Record<string, unknown>)) if (typeof value !== "string") return null;
  return v as Record<string, string>;
}
export class IntentMarkerCorruptError extends Error {
  readonly markerKey: string;
  constructor(markerKey: string) { super(`intent-marker-corrupt:${markerKey}`); this.name = "IntentMarkerCorruptError"; this.markerKey = markerKey; }
}
function requireDivergence(raw: unknown, key: string): Record<string, string> {
  const map = parseDivergence(raw);
  if (map === null) throw new IntentMarkerCorruptError(key);
  return map;
}
export async function getAcceptedDivergences(): Promise<Record<string, string>> {
  const db = await getDB();
  return requireDivergence(await db.get("settings", ACCEPTED_DIVERGENCE_KEY), ACCEPTED_DIVERGENCE_KEY);
}
/** 破損した意思markerの特定（内容確認用）。正常・不在のmarkerは含めない。何も書かない。 */
export async function inspectIntentMarkers(): Promise<{ key: string; label: string; rawPreview: string }[]> {
  const db = await getDB();
  const out: { key: string; label: string; rawPreview: string }[] = [];
  for (const [key, label] of [[GIVEN_UP_SAVE_KEY, "保存をやめた記録の印"], [ACCEPTED_DIVERGENCE_KEY, "両方そのままにした記録の印"]] as const) {
    const raw = await db.get("settings", key);
    if (parseDivergence(raw) === null) out.push({ key, label, rawPreview: String(raw).slice(0, 2000) });
  }
  return out;
}
/**
 * 破損markerの出口（明示操作専用）：内容を確認した本人が選んだときだけ、破損している
 * markerだけを消す。正常なmarker・記録・保存先には触れない。消すと、その印で止まって
 * いた自動保存は通常どおり再開し得る（画面でその旨を伝えること）。
 */
export async function clearCorruptIntentMarkers(): Promise<string[]> {
  const db = await getDB();
  const tx = db.transaction(["settings"], "readwrite");
  const cleared: string[] = [];
  try {
    for (const key of [GIVEN_UP_SAVE_KEY, ACCEPTED_DIVERGENCE_KEY]) {
      const raw = await tx.objectStore("settings").get(key);
      if (parseDivergence(raw) === null) { await tx.objectStore("settings").delete(key); cleared.push(key); }
    }
  } catch (e) { await abortAndSettleTransaction(tx, e); }
  await tx.done;
  return cleared;
}
async function deleteAcceptedDivergenceInTx(tx: { objectStore(name: string): any }, outboxId: string): Promise<void> {   // eslint-disable-line @typescript-eslint/no-explicit-any
  const store = tx.objectStore("settings");
  const map = parseDivergence(await store.get(ACCEPTED_DIVERGENCE_KEY));
  if (map === null) return; // 破損値は上書きしない（出口は明示操作 clearCorruptIntentMarkers）
  if (outboxId in map) { delete map[outboxId]; await store.put(JSON.stringify(map), ACCEPTED_DIVERGENCE_KEY); }
}

// ---- Given-up save: 本人が内容を見て「この記録の保存をやめて、警告を消す」を選んだ記録（保存先警告 単位5、案Mで共通原則化）。
// marker（outbox id -> そのときの記録の版）は settings に置く。意味は「その版の自動保存をやめる」ことだけであり、
// 記録の削除でも、保存先コピーの削除でもない。記録自体は端末に残り、保存先は変更しない。
// 有効範囲：その版の間だけ、自動の書き手（旧経路の通常保存・flush、投影、自動修復の再キュー／書き出し、
// 起動時の整合性確認）はその版を保存先へ書かず、整合性確認はその記録の警告を出さない。
// 対象外：本人が明示的に選んだ1回限りの操作（端末記録の追加選択、競合解消で選んだ版の適用、復旧・復元の
// 確認済み計画、削除、バックアップ作成）はこの印で止めない。ただしそれらは自動保存の再開ではないので印は残る。
// 再開：記録を書き換えれば新しい版として通常どおり保存が再開する（版が一致しなくなるため）。
// 「保存をやり直す」（retryOutboxEntry）と競合解消の「保存を再開する」は印を消してから再開する。
// 保証の置き場所は呼び出し側の事前確認ではなく、各書き手の実行時点（キュー実行時・保存ロック内・
// 投影の entry 実行時・再キューの同一 tx）である。書き手の全列挙と分類は vaultWriterRegistry.ts。
export const GIVEN_UP_SAVE_KEY = "saveGivenUp:v1";
export async function getGivenUpSaves(): Promise<Record<string, string>> {
  const db = await getDB();
  return requireDivergence(await db.get("settings", GIVEN_UP_SAVE_KEY), GIVEN_UP_SAVE_KEY);
}
/**
 * 実行時点ガードの共通判定：この版の自動保存を本人がやめているか。
 * outbox id は複数渡せる（通常Memory／Reflection は同じ記録でも entry が分かれるため両方見る）。
 * 読み取り自体に失敗した場合は例外を伝播させる（tombstone 確認と同じく、その書き込みは失敗として
 * 後で再試行される。意思が読めない状態で書く方向へ倒さない）。
 */
export async function isSaveGivenUp(outboxIds: readonly string[], recordUpdatedAt: string): Promise<boolean> {
  if (typeof recordUpdatedAt !== "string" || recordUpdatedAt === "") return false;
  const givenUp = await getGivenUpSaves();
  return outboxIds.some((id) => typeof givenUp[id] === "string" && givenUp[id] === recordUpdatedAt);
}
async function deleteGivenUpSaveInTx(tx: { objectStore(name: string): any }, outboxId: string): Promise<void> {   // eslint-disable-line @typescript-eslint/no-explicit-any
  const store = tx.objectStore("settings");
  const map = parseDivergence(await store.get(GIVEN_UP_SAVE_KEY));
  if (map === null) return; // 破損値は上書きしない
  if (outboxId in map) { delete map[outboxId]; await store.put(JSON.stringify(map), GIVEN_UP_SAVE_KEY); }
}

/** 同じ tx 内で、その版の自動保存を本人がやめているか（Memory／Reflection は両方の entry id を見る）。 */
async function givenUpVersionInTx(tx: { objectStore(name: string): any }, recordType: string, recordId: string, recordUpdatedAt: string): Promise<boolean> {   // eslint-disable-line @typescript-eslint/no-explicit-any
  const givenUp = parseDivergence(await tx.objectStore("settings").get(GIVEN_UP_SAVE_KEY));
  if (givenUp === null) return true; // 意思が読めない間は自動の再キューを止める（fail-closed）
  const ids = recordType === "memory" || recordType === "reflection"
    ? [vaultOutboxIdFor("memory", recordId), vaultOutboxIdFor("reflection", recordId)]
    : [vaultOutboxIdFor(recordType, recordId)];
  return typeof recordUpdatedAt === "string" && recordUpdatedAt !== "" && ids.some((id) => typeof givenUp[id] === "string" && givenUp[id] === recordUpdatedAt);
}

/**
 * projection の古い outcome が「保存をやめた」確定を上書きしないための判定（同じ tx 内）。
 * 判定は現在版基準：本人が保存をやめた版そのものの outcome は書かないが、見送り後に
 * 編集された現在版の outcome（検証済み前進の done・pending・held）は、既存 done entry が
 * 旧 marker に一致していても書く。既存 entry の一致だけで拒否すると、旧経路で保存済みの
 * 新版でも outbox が旧版のまま前進せず、新版の結果が捨てられ続ける（PR #201 Codex P2）。
 * 現在版でない outcome は従来どおり「やめた」確定（done）を上書きしない。
 * Memory／Reflection は同じ記録でも entry が分かれるため、両方の marker を見る。
 * 「保存をやり直す」は retryOutboxEntry が marker を消してから行うため、ここでは弾かれない。
 */
async function givenUpOutcomeIsStaleInTx(tx: { objectStore(name: string): any }, entry: VaultOutboxEntry): Promise<boolean> {   // eslint-disable-line @typescript-eslint/no-explicit-any
  const givenUp = parseDivergence(await tx.objectStore("settings").get(GIVEN_UP_SAVE_KEY));
  if (givenUp === null) return true; // 破損中は投影結果で確定を上書きしない
  const ids = entry.recordType === "memory" || entry.recordType === "reflection"
    ? [vaultOutboxIdFor("memory", entry.recordId), vaultOutboxIdFor("reflection", entry.recordId)]
    : [entry.id];
  const markers = ids.map((id) => givenUp[id]).filter((m): m is string => typeof m === "string");
  if (markers.length === 0) return false;
  if (markers.includes(entry.recordUpdatedAt)) return true;
  const storeName = entry.recordType === "conversation" ? "conversations"
    : entry.recordType === "source" ? "sources" : "memoryObjects";
  const canonical = await tx.objectStore(storeName).get(entry.recordId) as { updatedAt?: string } | undefined;
  if (canonical?.updatedAt === entry.recordUpdatedAt) return false;
  const existing = await tx.objectStore("vaultOutbox").get(entry.id) as VaultOutboxEntry | undefined;
  return existing?.status === "done" && markers.includes(existing.recordUpdatedAt);
}

/** Thrown by the lifecycle mutators while a maintenance window / recovery owns the durable gate. Nothing is written. */
export class RecoveryPendingError extends Error { constructor() { super("recovery-or-maintenance-in-progress"); this.name = "RecoveryPendingError"; } }
/** Must equal RECOVERY_JOURNAL_VERSION in vaultRecoveryJournal.ts (asserted by a test; db.ts can not import that module: it imports db.ts). */
export const GATE_JOURNAL_VERSION = 1;
/**
 * The same decision as vaultRecoveryJournal.isRecoveryBlockingNormalWrites, but taken INSIDE the caller's transaction (it must include "settings"):
 * no journal / completed / abandoned -> allowed; an unfinished journal of the CURRENT Vault world -> refused; an unfinished journal of an older Vault
 * world (the Vault was switched since) -> allowed (it no longer concerns this Vault); an unreadable / malformed journal, or an unreadable epoch -> refused.
 */
async function assertNoPendingRecoveryInTx(tx: { objectStore(name: string): any }): Promise<void> {   // eslint-disable-line @typescript-eslint/no-explicit-any
  const settings = tx.objectStore("settings");
  const raw = await settings.get(VAULT_RECOVERY_JOURNAL_KEY);
  if (raw === undefined) return;
  let v: any;   // eslint-disable-line @typescript-eslint/no-explicit-any
  try { v = JSON.parse(String(raw)); } catch { throw new RecoveryPendingError(); }
  const obj = (x: unknown) => typeof x === "object" && x !== null && !Array.isArray(x);
  const w = v?.world;
  const wellFormed = obj(v) && v.version === GATE_JOURNAL_VERSION && typeof v.operationId === "string" && ["in-progress", "completed", "abandoned"].includes(v.status)
    && obj(w) && typeof w.activeVaultEpoch === "number" && Array.isArray(v.ops) && Array.isArray(v.held) && obj(v.baselineAtStart) && obj(v.managedBefore);
  if (!wellFormed) throw new RecoveryPendingError();
  if (v.status !== "in-progress") return;
  const epoch = parseStoredEpoch(await settings.get(ACTIVE_VAULT_EPOCH_KEY));
  if (epoch.status === "invalid") throw new RecoveryPendingError();
  if ((epoch.status === "missing" ? 0 : epoch.epoch) === w.activeVaultEpoch) throw new RecoveryPendingError();
}

/** An instant strictly later than `prev` (offset-aware: ISO strings are not compared as text). `now` when it is already later. */
function strictlyLaterInstant(prev: string, now: string): string {
  const p = Date.parse(prev), n = Date.parse(now);
  if (!Number.isFinite(p)) return now;
  return Number.isFinite(n) && n > p ? now : new Date(p + 1).toISOString();
}

/**
 * A Memory copied in from the Vault may still carry a link to a Memory the user deleted. Such a link would dangle on this device, so it is dropped before the
 * insert: the stored copy gets a new updatedAt and is queued for the Vault in the same transaction (the Vault copy still has the link until that is projected).
 * Returns the record to store and whether it changed. Only the other end's OWN tombstone counts here.
 */
async function sanitizeTombstonedLinksInTx(tx: { objectStore(name: string): any }, m: MemoryObject, map: TombstoneMap | null): Promise<{ memory: MemoryObject; changed: boolean }> {   // eslint-disable-line @typescript-eslint/no-explicit-any
  if (!map) return { memory: m, changed: false };
  const kept = (m.links ?? []).filter((l) => {
    const otherId = l.sourceId === m.id ? l.targetId : l.sourceId;
    return otherId === m.id || !map[tombstoneId("memory", otherId)];
  });
  if (kept.length === (m.links ?? []).length) return { memory: m, changed: false };
  const at = strictlyLaterInstant(m.updatedAt, new Date().toISOString());
  const next: MemoryObject = { ...m, links: kept, updatedAt: at, metadata: { ...m.metadata, updatedAt: at } };
  const type = next.metadata.source === "system-generated" ? "reflection" : "memory";
  const outbox = tx.objectStore("vaultOutbox");
  await outbox.put(buildOutboxEntryForUpdate(await outbox.get(vaultOutboxIdFor(type, next.id)), type, next.id, next.updatedAt, next.updatedAt));
  return { memory: next, changed: true };
}

/**
 * The same for a Conversation copied in from the Vault: references to Memories the user deleted are dropped (new version, queued for the Vault in the same transaction).
 */
async function sanitizeTombstonedMemoryRefsInTx(tx: { objectStore(name: string): any }, c: Conversation, map: TombstoneMap | null): Promise<{ conversation: Conversation; changed: boolean }> {   // eslint-disable-line @typescript-eslint/no-explicit-any
  if (!map) return { conversation: c, changed: false };
  const kept = (c.memoryObjectIds ?? []).filter((id) => !map[tombstoneId("memory", id)]);
  if (kept.length === (c.memoryObjectIds ?? []).length) return { conversation: c, changed: false };
  const at = strictlyLaterInstant(c.updatedAt, new Date().toISOString());
  const next: Conversation = { ...c, memoryObjectIds: kept, updatedAt: at, metadata: { ...c.metadata, updatedAt: at } };
  const outbox = tx.objectStore("vaultOutbox");
  await outbox.put(buildOutboxEntryForUpdate(await outbox.get(vaultOutboxIdFor("conversation", next.id)), "conversation", next.id, at, at));
  return { conversation: next, changed: true };
}

/**
 * The reference cleanup of a user deletion for a Memory whose record is ALREADY missing (an orphan Outbox entry): every Memory that links to it loses the
 * link, every Conversation that lists it loses the id, each as a new version queued for the Vault, inside the caller's transaction. Nothing is deleted.
 */
async function cleanReferencesToMissingMemoryInTx(tx: { objectStore(name: string): any }, memoryId: string, now: string): Promise<void> {   // eslint-disable-line @typescript-eslint/no-explicit-any
  const memories = tx.objectStore("memoryObjects"), conversations = tx.objectStore("conversations"), outbox = tx.objectStore("vaultOutbox");
  for (const other of (await memories.getAll()) as MemoryObject[]) {
    if (other.id === memoryId) continue;
    const kept = (other.links ?? []).filter((l) => l.sourceId !== memoryId && l.targetId !== memoryId);
    if (kept.length === (other.links ?? []).length) continue;
    const at = strictlyLaterInstant(other.updatedAt, now);
    const next: MemoryObject = { ...other, links: kept, updatedAt: at, metadata: { ...other.metadata, updatedAt: at } };
    await memories.put(next);
    const type = next.metadata.source === "system-generated" ? "reflection" : "memory";
    await outbox.put(buildOutboxEntryForUpdate(await outbox.get(vaultOutboxIdFor(type, next.id)), type, next.id, at, at));
  }
  for (const c of (await conversations.getAll()) as Conversation[]) {
    if (!(c.memoryObjectIds ?? []).includes(memoryId)) continue;
    const at = strictlyLaterInstant(c.updatedAt, now);
    const next: Conversation = { ...c, memoryObjectIds: c.memoryObjectIds.filter((id) => id !== memoryId), updatedAt: at, metadata: { ...c.metadata, updatedAt: at } };
    await conversations.put(next);
    await outbox.put(buildOutboxEntryForUpdate(await outbox.get(vaultOutboxIdFor("conversation", c.id)), "conversation", c.id, at, at));
  }
}

const LIFECYCLE_STORES = ["memoryObjects", "conversations", "vaultOutbox", "vaultSyncState", "settings", "vaultIdentity", "connectState", "sources"] as const;

/** Tombstones created in this transaction remember which Vault this device was paired with. */
async function stampNewTombstonesInTx(tx: { objectStore(name: string): any }, map: TombstoneMap, now: string): Promise<void> {   // eslint-disable-line @typescript-eslint/no-explicit-any
  const vaultId = ((await tx.objectStore("vaultIdentity").get(VAULT_IDENTITY_RECORD_ID)) as VaultIdentityRecord | undefined)?.vaultId ?? null;
  for (const t of Object.values(map)) if (t.deletedAt === now && t.vaultId === undefined) t.vaultId = vaultId;
}

/** Deletes one Memory (see removeMemoryInTx) in ONE transaction and writes the tombstone. */
export async function deleteMemoryByUser(memoryId: string, now: string = new Date().toISOString()): Promise<UserDeleteResult> {
  const db = await getDB();
  const tx = db.transaction([...LIFECYCLE_STORES], "readwrite");
  const result: UserDeleteResult = { status: "not-found", countersUpdated: 0, conversationUpdated: false };
  try {
    await assertNoPendingRecoveryInTx(tx);
    const settings = tx.objectStore("settings");
    const map = parseTombstoneMap(await settings.get(TOMBSTONES_KEY));
    if (map === null) throw new TombstoneStoreCorruptError();
    const m = await tx.objectStore("memoryObjects").get(memoryId);
    if (m) {
      await removeMemoryInTx(tx, m, now, map, result);
      await stampNewTombstonesInTx(tx, map, now);
      await settings.put(JSON.stringify(map), TOMBSTONES_KEY);
      result.status = "deleted";
    }
  } catch (error) { await abortAndSettleTransaction(tx, error); }
  await tx.done;
  return result;
}

/** Deletes one Conversation record (its Memories are NOT touched: see deleteConversationWithMemoriesByUser) with its Outbox entry and sync ledger; writes the tombstone. */
export async function deleteConversationByUser(conversationId: string, now: string = new Date().toISOString()): Promise<UserDeleteResult & { memoryIds: string[] }> {
  const db = await getDB();
  const tx = db.transaction([...LIFECYCLE_STORES], "readwrite");
  const result: UserDeleteResult & { memoryIds: string[] } = { status: "not-found", countersUpdated: 0, conversationUpdated: false, memoryIds: [] };
  try {
    await assertNoPendingRecoveryInTx(tx);
    const settings = tx.objectStore("settings");
    const map = parseTombstoneMap(await settings.get(TOMBSTONES_KEY));
    if (map === null) throw new TombstoneStoreCorruptError();
    const c = await tx.objectStore("conversations").get(conversationId);
    if (c) {
      result.memoryIds = (await tx.objectStore("memoryObjects").getAll()).filter((m) => m.conversationId === c.id).map((m) => m.id);
      await removeConversationInTx(tx, c, now, map);
      await stampNewTombstonesInTx(tx, map, now);
      await settings.put(JSON.stringify(map), TOMBSTONES_KEY);
      result.status = "deleted";
    }
  } catch (error) { await abortAndSettleTransaction(tx, error); }
  await tx.done;
  return result;
}
async function removeConversationInTx(tx: { objectStore(name: string): any }, c: Conversation, now: string, map: TombstoneMap, cascade = false): Promise<void> {   // eslint-disable-line @typescript-eslint/no-explicit-any
  await tx.objectStore("conversations").delete(c.id);
  await tx.objectStore("vaultOutbox").delete(vaultOutboxIdFor("conversation", c.id));
  await tx.objectStore("vaultSyncState").delete(`conversation:${c.id}`);
  map[tombstoneId("conversation", c.id)] = { v: 1, kind: "conversation", id: c.id, deletedAt: now, startedAt: c.startedAt, ...(cascade ? { cascade: true } : {}), vault: "unverified" };
  await deleteAcceptedDivergenceInTx(tx, `conversation:${c.id}`);
}

/**
 * The user chose to delete a conversation AND the Memories made from it: ALL of it in ONE transaction (the Memories are read inside the transaction, so a
 * Memory added by another tab can not be left dangling, and an interruption commits nothing or everything).
 */
export async function deleteConversationWithMemoriesByUser(conversationId: string, now: string = new Date().toISOString()): Promise<{ conversation: UserDeleteResult; memoriesDeleted: number }> {
  const db = await getDB();
  const tx = db.transaction([...LIFECYCLE_STORES], "readwrite");
  const conversation: UserDeleteResult = { status: "not-found", countersUpdated: 0, conversationUpdated: false };
  let memoriesDeleted = 0;
  try {
    await assertNoPendingRecoveryInTx(tx);
    const settings = tx.objectStore("settings");
    const map = parseTombstoneMap(await settings.get(TOMBSTONES_KEY));
    if (map === null) throw new TombstoneStoreCorruptError();
    const c = await tx.objectStore("conversations").get(conversationId);
    if (c) {
      const mems = (await tx.objectStore("memoryObjects").getAll()).filter((m) => m.conversationId === c.id);
      for (const m of mems) {
        const fresh = await tx.objectStore("memoryObjects").get(m.id);      // earlier deletions in this transaction may have changed it (links)
        if (fresh) { await removeMemoryInTx(tx, fresh, now, map, conversation); memoriesDeleted += 1; }
      }
      const cNow = (await tx.objectStore("conversations").get(c.id)) ?? c;
      await removeConversationInTx(tx, cNow, now, map, true);          // cascade: Memories of this conversation that are not on this device yet are not imported either
      await stampNewTombstonesInTx(tx, map, now);
      await settings.put(JSON.stringify(map), TOMBSTONES_KEY);
      conversation.status = "deleted";
    }
  } catch (error) { await abortAndSettleTransaction(tx, error); }
  await tx.done;
  return { conversation, memoriesDeleted };
}

/** メモ Capture の試行記録（端末だけの値。noteCapture.ts が解釈する）。 */
export const NOTE_CAPTURE_ATTEMPTS_KEY = "noteCapture:attempts";
/**
 * 旧世代掃除の worklist（単位4-3）。値は `{sourceId, capturedHash, supersededIds,
 * landedAt}` の配列で、本文は持たない（形式は noteCleanupWorklist.ts）。
 * Capture 着地 tx 内で追記し、掃除完了（または対象が現行集合へ戻った）時点で
 * 除去する。メモ削除時の該当分除去は 4-2 の配線のまま。
 */
export const NOTE_CLEANUP_WORKLIST_KEY = "noteCleanup:worklist:v1";

/** settings 内の JSON 記録（試行記録・worklist）から対象メモ分だけを取り除く。読めない形は触らない（削除自体を止めない）。 */
async function removeNoteBookkeepingInTx(tx: { objectStore(name: string): any }, sourceId: string): Promise<void> {   // eslint-disable-line @typescript-eslint/no-explicit-any
  const settings = tx.objectStore("settings");
  const attemptsRaw = await settings.get(NOTE_CAPTURE_ATTEMPTS_KEY);
  if (typeof attemptsRaw === "string") {
    try {
      const attempts = JSON.parse(attemptsRaw) as unknown;
      if (attempts && typeof attempts === "object" && !Array.isArray(attempts) && sourceId in (attempts as Record<string, unknown>)) {
        delete (attempts as Record<string, unknown>)[sourceId];
        await settings.put(JSON.stringify(attempts), NOTE_CAPTURE_ATTEMPTS_KEY);
      }
    } catch { /* unreadable attempts are left as they are */ }
  }
  const worklistRaw = await settings.get(NOTE_CLEANUP_WORKLIST_KEY);
  if (typeof worklistRaw === "string") {
    try {
      const worklist = JSON.parse(worklistRaw) as unknown;
      if (Array.isArray(worklist)) {
        const kept = worklist.filter((e) => !(e && typeof e === "object" && (e as { sourceId?: unknown }).sourceId === sourceId));
        if (kept.length !== worklist.length) await settings.put(JSON.stringify(kept), NOTE_CLEANUP_WORKLIST_KEY);
      } else if (worklist && typeof worklist === "object" && sourceId in (worklist as Record<string, unknown>)) {
        delete (worklist as Record<string, unknown>)[sourceId];
        await settings.put(JSON.stringify(worklist), NOTE_CLEANUP_WORKLIST_KEY);
      }
    } catch { /* unreadable worklist is left as it is */ }
  }
}

export type NoteDeleteResult =
  | { status: "deleted"; memoriesDeleted: number; marker: Source }
  | { status: "not-found" | "version-changed" };

/**
 * メモ削除のローカル確定（入り口再編・単位4-2、設計 §3.3）。1トランザクションで：
 * (a) 対象 Source の版（updatedAt＋本文ハッシュ）が確認時と一致するか再確認する
 *     （別タブ編集があれば何も書かず version-changed。呼び出し側は再確認へ戻す）、
 * (b) ローカル由来 Memory を全件削除する（現行世代・旧世代・未知世代、top-level
 *     sourceId が無く metadata 複写だけの形も含む。Link 他端・会話参照の掃除は
 *     removeMemoryInTx が担う。他記録由来 Memory・意思記録・他メモには触れない）、
 * (c) Source を削除マーカー化して outbox へ登録する（通常同期で他端末へ伝わる）、
 * (d) source tombstone（cascade:true）と Memory tombstone 群を書く
 *     （Capture 実行中の着地は commitNoteCaptureResult の tombstone 拒否で止まる）、
 * (e) Capture 試行記録と旧世代掃除 worklist の該当分を取り除く。
 * Vault 側（マーカー置換＋由来 Memory の物理削除）は vaultDeletion の計画が担う。
 */
export async function deleteNoteByUser(
  expected: { id: string; updatedAt: string; contentHash: string },
  now: string = new Date().toISOString(),
): Promise<NoteDeleteResult> {
  const db = await getDB();
  const tx = db.transaction([...LIFECYCLE_STORES], "readwrite");
  let result: NoteDeleteResult = { status: "not-found" };
  try {
    await assertNoPendingRecoveryInTx(tx);
    const settings = tx.objectStore("settings");
    const map = parseTombstoneMap(await settings.get(TOMBSTONES_KEY));
    if (map === null) throw new TombstoneStoreCorruptError();
    const stored = (await tx.objectStore("sources").get(expected.id)) as Source | undefined;
    if (stored && isNoteSource(stored) && !isNoteDeletionMarker(stored)) {
      if (stored.updatedAt !== expected.updatedAt || noteContentHash(stored.content) !== expected.contentHash) {
        result = { status: "version-changed" };
      } else {
        const counters: UserDeleteResult = { status: "deleted", countersUpdated: 0, conversationUpdated: false };
        const derived = ((await tx.objectStore("memoryObjects").getAll()) as MemoryObject[])
          .filter((m) => memoryOriginSourceId(m) === expected.id);
        let memoriesDeleted = 0;
        for (const m of derived) {
          const fresh = (await tx.objectStore("memoryObjects").get(m.id)) as MemoryObject | undefined;
          if (!fresh || memoryOriginSourceId(fresh) !== expected.id) continue;
          // tombstone には由来を必ず残す（metadata 複写だけの形でも sourceId/sourceType を付ける）
          await removeMemoryInTx(tx, {
            ...fresh, sourceId: expected.id,
            metadata: { ...fresh.metadata, sourceType: fresh.metadata?.sourceType ?? "note" },
          }, now, map, counters);
          memoriesDeleted += 1;
        }
        const marker = makeNoteDeletionMarker(stored, now);
        await tx.objectStore("sources").put(marker);
        const outbox = tx.objectStore("vaultOutbox");
        const entryId = vaultOutboxIdFor("source", marker.id);
        await outbox.put(buildOutboxEntryForUpdate(await outbox.get(entryId), "source", marker.id, marker.updatedAt, now));
        map[tombstoneId("source", stored.id)] = {
          v: 1, kind: "source", id: stored.id, deletedAt: now, sourceType: "note", cascade: true,
          markerCreatedAt: marker.createdAt, markerUpdatedAt: marker.updatedAt,
          deletedSourceUpdatedAt: stored.updatedAt, deletedSourceHash: noteContentHash(stored.content),
          vault: "unverified",
        };
        await removeNoteBookkeepingInTx(tx, stored.id);
        // 削除overlay下のメモを本人が削除した場合は、そのoverlayもここで解消する
        // （マーカーcanonical＋tombstoneが以後を守る。別Vaultのoverlayには触れない）。
        const overlayRaw = await settings.get(NOTE_INVALIDATION_KEY);
        const overlay = parseNoteOverlayState(overlayRaw);
        const identity = (await tx.objectStore("vaultIdentity").get(VAULT_IDENTITY_RECORD_ID)) as VaultIdentityRecord | undefined;
        if (overlay && overlay.vaultId === (identity?.vaultId ?? null) && overlay.entries[stored.id]) {
          delete overlay.entries[stored.id];
          await settings.put(serializeNoteOverlayState(overlay), NOTE_INVALIDATION_KEY);
        }
        await stampNewTombstonesInTx(tx, map, now);
        await settings.put(JSON.stringify(map), TOMBSTONES_KEY);
        result = { status: "deleted", memoriesDeleted, marker };
      }
    }
  } catch (error) { await abortAndSettleTransaction(tx, error); }
  await tx.done;
  return result;
}

/** 旧世代掃除 worklist を読む。破損時は null（掃除は実行せず保持側に倒す）。 */
export async function loadNoteCleanupWorklist(): Promise<NoteCleanupWorklistEntry[] | null> {
  const db = await getDB();
  return parseNoteCleanupWorklist(await db.get("settings", NOTE_CLEANUP_WORKLIST_KEY));
}

/** 掃除が完了した（または対象が現行集合へ戻った）worklist エントリを取り除く。 */
export async function removeNoteCleanupWorklistEntry(entry: NoteCleanupWorklistEntry): Promise<void> {
  const db = await getDB();
  const tx = db.transaction(["settings"], "readwrite");
  try {
    const settings = tx.objectStore("settings");
    const entries = parseNoteCleanupWorklist(await settings.get(NOTE_CLEANUP_WORKLIST_KEY));
    if (entries) {
      const kept = removeNoteCleanupEntry(entries, entry);
      if (kept.length !== entries.length) await settings.put(serializeNoteCleanupWorklist(kept), NOTE_CLEANUP_WORKLIST_KEY);
    }
  } catch (error) { await abortAndSettleTransaction(tx, error); }
  await tx.done;
}

export type NoteCleanupLocalResult =
  /** ローカル削除が確定した（または前回確定済み）。ownerId の tombstone が世代単位の Vault 計画を持つ */
  | { status: "deleted"; ownerId: string; entry: NoteCleanupWorklistEntry; deletedIds: string[]; droppedIds: string[] }
  /** 対象が全て現行集合（または overlay 現行集合）へ戻っていた／既に完全削除済み。worklist から落とした */
  | { status: "dropped"; droppedIds: string[] }
  /** ゲート前提が崩れている。何も消さず worklist に残す（次回トリガで再判定） */
  | { status: "held"; reason: string };

/**
 * 旧世代掃除のローカル確定（入り口再編・単位4-3、設計 §2.3・§8.1）。
 * 1トランザクションで現行集合を再確認してから旧世代を削除する：
 * - Source がメモでマーカーでなく、現在本文が捕捉済みであること
 * - 対象 ID が現行集合にも overlay 現行集合にも無いこと
 *   （戻っていた ID は削除せず worklist から落とす。競合解決で旧本文へ
 *   戻っても記憶を失わないための最終確認）
 * - ローカルに実在する対象は由来がこのメモであること（他記録由来を巻き込まない）
 * 削除した Memory には掃除由来の印（noteCleanup / cleanupSourceId /
 * cleanupCapturedHash）付き tombstone を残し、世代の先頭 ID を計画 owner と
 * して cleanupIds に世代全体を持たせる（世代単位1計画）。worklist エントリ
 * 自体は Vault 計画完了まで残す（中断・再起動後の自動再開の材料）。
 * 既に同じ掃除の tombstone がある ID は前回確定分として再利用する。
 * 別の削除（個別削除・メモ削除 cascade）が所有する tombstone の ID は
 * この計画へ取り込まず worklist から落とす。
 */
export async function deleteSupersededNoteMemories(
  entry: NoteCleanupWorklistEntry,
  now: string = new Date().toISOString(),
): Promise<NoteCleanupLocalResult> {
  const db = await getDB();
  const tx = db.transaction([...LIFECYCLE_STORES], "readwrite");
  let result: NoteCleanupLocalResult = { status: "held", reason: "source-missing" };
  try {
    await assertNoPendingRecoveryInTx(tx);
    const settings = tx.objectStore("settings");
    const map = parseTombstoneMap(await settings.get(TOMBSTONES_KEY));
    if (map === null) throw new TombstoneStoreCorruptError();
    const gate = await readNoteGateInTx(tx);
    const stored = (await tx.objectStore("sources").get(entry.sourceId)) as Source | undefined;
    const overlayEntry = gate.overlay ? applicableOverlayEntry(gate.overlay, gate.vaultId, entry.sourceId) : undefined;
    if (gate.overlay === null) result = { status: "held", reason: "overlay-corrupt" };
    else if (!stored || !isNoteSource(stored)) result = { status: "held", reason: "source-missing" };
    else if (isNoteDeletionMarker(stored)) result = { status: "held", reason: "source-marker" };
    else if (map[tombstoneId("source", entry.sourceId)]) result = { status: "held", reason: "source-tombstoned" };
    else if (overlayEntry?.kind === "deleted") result = { status: "held", reason: "deleted-overlay" };
    else {
      const state = readNoteCaptureState(stored);
      if (!state?.capturedHash || state.capturedHash !== noteContentHash(stored.content)) {
        result = { status: "held", reason: "source-not-captured" };
      } else {
        const currentIds = new Set(state.currentMemoryIds);
        const overlayIds = new Set(overlayEntry?.kind === "superseded" ? overlayEntry.currentMemoryIds : []);
        const droppedIds: string[] = [];
        const targetIds: string[] = [];
        for (const id of entry.supersededIds) {
          if (currentIds.has(id) || overlayIds.has(id)) { droppedIds.push(id); continue; }
          const existing = map[tombstoneId("memory", id)];
          if (existing && existing.noteCleanup !== true) { droppedIds.push(id); continue; }
          if (existing?.physicalDeletion === "complete") { droppedIds.push(id); continue; }
          const local = (await tx.objectStore("memoryObjects").get(id)) as MemoryObject | undefined;
          if (local && memoryOriginSourceId(local) !== entry.sourceId) { droppedIds.push(id); continue; }
          targetIds.push(id);
        }
        if (targetIds.some((id) => map[tombstoneId("memory", id)]?.physicalDeletion === "pending")) {
          // Vault 計画がジャーナル済みで進行中。ローカル側は触らず、計画の再開に委ねる
          result = { status: "held", reason: "plan-pending" };
          await tx.done;
          return result;
        }
        // worklist を現在の対象集合へ揃える（落とした ID は二度と対象にしない）
        const worklist = parseNoteCleanupWorklist(await settings.get(NOTE_CLEANUP_WORKLIST_KEY));
        const nextEntry: NoteCleanupWorklistEntry = { ...entry, supersededIds: targetIds };
        if (worklist) {
          const kept = removeNoteCleanupEntry(worklist, entry);
          const next = targetIds.length ? [...kept, nextEntry] : kept;
          if (JSON.stringify(next) !== JSON.stringify(worklist)) {
            await settings.put(serializeNoteCleanupWorklist(next), NOTE_CLEANUP_WORKLIST_KEY);
          }
        }
        if (targetIds.length === 0) {
          result = { status: "dropped", droppedIds };
        } else {
          const ownerId = targetIds[0];
          const counters: UserDeleteResult = { status: "deleted", countersUpdated: 0, conversationUpdated: false };
          const deletedIds: string[] = [];
          for (const id of targetIds) {
            const existing = map[tombstoneId("memory", id)];
            const local = (await tx.objectStore("memoryObjects").get(id)) as MemoryObject | undefined;
            if (local) {
              await removeMemoryInTx(tx, {
                ...local, sourceId: entry.sourceId,
                metadata: { ...local.metadata, sourceType: local.metadata?.sourceType ?? "note" },
              }, now, map, counters);
              deletedIds.push(id);
            } else if (!existing) {
              // ローカルに無い旧世代（Vault のみに残る分）も tombstone で守り、計画の対象にする
              await removeMemoryInTx(tx, { id, sourceId: entry.sourceId, metadata: { sourceType: "note" } }, now, map, counters);
              deletedIds.push(id);
            }
            const tomb = map[tombstoneId("memory", id)];
            map[tombstoneId("memory", id)] = {
              ...tomb,
              sourceId: entry.sourceId, sourceType: "note",
              noteCleanup: true, cleanupSourceId: entry.sourceId, cleanupCapturedHash: entry.capturedHash,
              ...(id === ownerId ? { cleanupIds: [...targetIds] } : { physicalDeletionParent: ownerId }),
            };
            if (id !== ownerId && map[tombstoneId("memory", id)].cleanupIds) delete map[tombstoneId("memory", id)].cleanupIds;
            if (id === ownerId) delete map[tombstoneId("memory", id)].physicalDeletionParent;
          }
          await stampNewTombstonesInTx(tx, map, now);
          await settings.put(JSON.stringify(map), TOMBSTONES_KEY);
          result = { status: "deleted", ownerId, entry: nextEntry, deletedIds, droppedIds };
        }
      }
    }
  } catch (error) { await abortAndSettleTransaction(tx, error); }
  await tx.done;
  return result;
}

// ===========================================================================================================
// 入り口再編・単位4-4：端末間伝播のローカル確定。
//
// Vault側で確認できたメモSource状態（light-check分類 records[].parsed / resync
// apply / 競合解決の専用経路）を、この端末へ安全に反映する唯一の入口。
//   - 削除マーカー＋ローカル未同期編集なし → 確認なしで全面自動適用
//     （マーカー化＋由来Memory全件削除＋tombstone群＋worklist除去を1tx）。
//     Vault側に由来Memoryが残っていれば、ここで作るsource cascade tombstoneを
//     材料に削除計画の自動再開（deleteFlow）が消す。
//   - 削除マーカー＋未同期編集あり／判定不明 → 自動削除せず削除overlayだけを
//     記録する（利用停止・書き戻し遮断・Capture抑止。本文は競合解決へ）。
//   - 世代交代（捕捉済みハッシュがVault本文と一致する場合だけ）→ overlay記録。
//     本文反映なしに旧世代の利用と書き戻しを止める（減算のみ・可逆）。
//   - 状態不明・未捕捉 → overlayを作らない（呼び出し側が確認済みを取り消す）。
// 古い分類結果で新しいoverlay・新しいローカル世代を上書きしない。
// ===========================================================================================================

export type NoteVaultPropagationStatus =
  | "marker-applied"      // マーカー全面適用が完了した（由来Memoryもローカル削除済み）
  | "deleted-overlay"     // 未同期編集があるため削除overlayだけを記録した
  | "superseded-overlay"  // 世代交代overlayを記録した（既存の新しいoverlayを保持した場合を含む）
  | "already-reflected"   // ローカルが既にその状態（overlay解除・確認済み化のみ）
  | "no-overlay"          // 状態不明・未捕捉・古い世代のため何も記録しない
  | "blocked";            // 破損・identity不一致・復活等で安全側に止めた

export interface NoteVaultPropagationResult {
  status: NoteVaultPropagationStatus;
  sourceId: string;
  memoriesDeleted: number;
  overlayReleased: boolean;
}

const propagationResult = (
  status: NoteVaultPropagationStatus, sourceId: string, memoriesDeleted = 0, overlayReleased = false,
): NoteVaultPropagationResult => ({ status, sourceId, memoriesDeleted, overlayReleased });

const sameIdSetLocal = (a: readonly string[], b: readonly string[]): boolean => {
  const sa = new Set(a), sb = new Set(b);
  return sa.size === sb.size && [...sa].every((id) => sb.has(id));
};

/** 由来Memory（metadata複写だけの形を含む）を全件削除し、tombstoneをmapへ書く。進行中の物理削除の印は保持する。 */
async function deleteNoteDerivedMemoriesInTx(
  tx: { objectStore(name: string): any },   // eslint-disable-line @typescript-eslint/no-explicit-any
  sourceId: string, now: string, map: TombstoneMap, vaultId: string | null,
): Promise<number> {
  const derived = ((await tx.objectStore("memoryObjects").getAll()) as MemoryObject[])
    .filter((m) => memoryOriginSourceId(m) === sourceId);
  const counters: UserDeleteResult = { status: "deleted", countersUpdated: 0, conversationUpdated: false };
  let deleted = 0;
  for (const m of derived) {
    const fresh = (await tx.objectStore("memoryObjects").get(m.id)) as MemoryObject | undefined;
    if (!fresh || memoryOriginSourceId(fresh) !== sourceId) continue;
    const old = map[tombstoneId("memory", m.id)];
    await removeMemoryInTx(tx, {
      ...fresh, sourceId,
      metadata: { ...fresh.metadata, sourceType: fresh.metadata?.sourceType ?? "note" },
    }, now, map, counters);
    const tomb = map[tombstoneId("memory", m.id)];
    map[tombstoneId("memory", m.id)] = {
      ...tomb, sourceId, sourceType: "note", vaultId,
      ...(old?.physicalDeletion ? { physicalDeletion: old.physicalDeletion } : {}),
      ...(old?.physicalDeletionParent ? { physicalDeletionParent: old.physicalDeletionParent } : {}),
    };
    deleted += 1;
  }
  return deleted;
}

/** overlay entryを記録し、確認済み化＋保留outbox再キューまでを同じtxで行う。破損時はfalse。 */
async function recordOverlayEntryInTx(
  tx: { objectStore(name: string): any },   // eslint-disable-line @typescript-eslint/no-explicit-any
  gate: NoteGateState, sourceId: string, entry: NoteOverlayEntry, now: string,
): Promise<boolean> {
  const settings = tx.objectStore("settings");
  const raw = parseNoteOverlayState(await settings.get(NOTE_INVALIDATION_KEY));
  if (raw === null) return false;
  const merged = recordNoteOverlayEntry(raw, gate.vaultId, gate.epoch, sourceId, entry);
  if (!merged) return false;
  await settings.put(serializeNoteOverlayState(merged), NOTE_INVALIDATION_KEY);
  await markNoteSourcesConfirmedInTx(tx, [sourceId], now);
  await reconcileNoteMemoryOutboxInTx(tx, now, new Set([sourceId]));
  return true;
}

/** overlay entryを証拠（§7.2/§7.3）で解除し、確認済み化＋再キューまでを同じtxで行う。 */
async function releaseOverlayEntryInTx(
  tx: { objectStore(name: string): any },   // eslint-disable-line @typescript-eslint/no-explicit-any
  gate: NoteGateState, sourceId: string, evidence: NoteOverlayReleaseEvidence, now: string,
): Promise<boolean> {
  const settings = tx.objectStore("settings");
  const raw = parseNoteOverlayState(await settings.get(NOTE_INVALIDATION_KEY));
  if (raw === null || raw.vaultId !== gate.vaultId) return false;
  const entry = raw.entries[sourceId];
  if (!entry || !canReleaseNoteOverlay(entry, evidence)) return false;
  const entries = { ...raw.entries };
  delete entries[sourceId];
  await settings.put(serializeNoteOverlayState({ ...raw, epoch: gate.epoch, entries }), NOTE_INVALIDATION_KEY);
  await markNoteSourcesConfirmedInTx(tx, [sourceId], now);
  await reconcileNoteMemoryOutboxInTx(tx, now, new Set([sourceId]));
  return true;
}

/**
 * 削除マーカーの全面適用（1tx内）。identity確認は呼び出し側。
 * tombstoneのdeletedAtはマーカー自身のdeletedAtに揃える（Vault削除計画が
 * 同じマーカーを再構築できるように）。由来Memoryのtombstoneも同じ時刻。
 */
async function applyNoteDeletionMarkerInTx(
  tx: { objectStore(name: string): any },   // eslint-disable-line @typescript-eslint/no-explicit-any
  marker: Source, stored: Source | undefined, now: string, map: TombstoneMap, gate: NoteGateState,
): Promise<{ memoriesDeleted: number; overlayReleased: boolean }> {
  const deletedAt = marker.sourceDetail!.deletedAt;
  const memoriesDeleted = await deleteNoteDerivedMemoriesInTx(tx, marker.id, deletedAt, map, gate.vaultId);
  await tx.objectStore("sources").put(marker);
  await tx.objectStore("vaultSyncState").put(marker.updatedAt, `source:${marker.id}`);
  const outbox = tx.objectStore("vaultOutbox");
  const entryId = vaultOutboxIdFor("source", marker.id);
  const base = buildOutboxEntryForUpdate(await outbox.get(entryId), "source", marker.id, marker.updatedAt, now);
  await outbox.put({
    ...base, status: "done" as const, heldReason: null, updatedAt: now,
    steps: { markdown: "done", registry: "done", history: "not-needed", index: "done", ledger: "done" } as VaultOutboxEntry["steps"],
  });
  const existing = map[tombstoneId("source", marker.id)];
  const storedBody = stored && !isNoteDeletionMarker(stored) ? stored : undefined;
  map[tombstoneId("source", marker.id)] = {
    ...(existing?.physicalDeletion ? { physicalDeletion: existing.physicalDeletion } : {}),
    v: 1, kind: "source", id: marker.id, deletedAt, sourceType: "note", cascade: true,
    markerCreatedAt: marker.createdAt, markerUpdatedAt: marker.updatedAt,
    ...(storedBody
      ? { deletedSourceUpdatedAt: storedBody.updatedAt, deletedSourceHash: noteContentHash(storedBody.content) }
      : existing?.deletedSourceUpdatedAt
        ? { deletedSourceUpdatedAt: existing.deletedSourceUpdatedAt, deletedSourceHash: existing.deletedSourceHash }
        : {}),
    vault: existing?.physicalDeletion === "complete" ? "absent" : "unverified",
    vaultId: gate.vaultId,
  };
  await removeNoteBookkeepingInTx(tx, marker.id);
  const overlayReleased = await releaseOverlayEntryInTx(tx, gate, marker.id, { kind: "marker-applied" }, now);
  await markNoteSourcesConfirmedInTx(tx, [marker.id], now);
  await reconcileNoteMemoryOutboxInTx(tx, now, new Set([marker.id]));
  return { memoriesDeleted, overlayReleased };
}

/**
 * 本文反映後の現行集合外ローカル由来Memoryの掃除（1tx内）。
 * ローカル削除＋tombstoneのみで、Vault分は消さない：未知・負け世代のVault
 * コピーは初版では残す（vault:"kept"で未完了削除にも出さない）。worklistに
 * ある旧世代は、後段のdeleteSupersededNoteMemoriesがこのtombstoneを引き継いで
 * 世代単位計画へ接続する。進行中の物理削除が所有するIDには触れない。
 */
async function sweepOutOfCurrentSetInTx(
  tx: { objectStore(name: string): any },   // eslint-disable-line @typescript-eslint/no-explicit-any
  source: Source, now: string, map: TombstoneMap, gate: NoteGateState,
): Promise<number> {
  const state = readNoteCaptureState(source);
  if (!state?.capturedHash || state.capturedHash !== noteContentHash(source.content)) return 0;
  const overlayEntry = gate.overlay ? applicableOverlayEntry(gate.overlay, gate.vaultId, source.id) : undefined;
  if (overlayEntry?.kind === "deleted") return 0; // 削除の判断待ち。本文側の掃除で先回りしない
  const keep = new Set([...state.currentMemoryIds, ...(overlayEntry?.kind === "superseded" ? overlayEntry.currentMemoryIds : [])]);
  const derived = ((await tx.objectStore("memoryObjects").getAll()) as MemoryObject[])
    .filter((m) => memoryOriginSourceId(m) === source.id && !keep.has(m.id));
  const counters: UserDeleteResult = { status: "deleted", countersUpdated: 0, conversationUpdated: false };
  let swept = 0;
  for (const m of derived) {
    const existing = map[tombstoneId("memory", m.id)];
    if (existing?.physicalDeletion === "pending" || existing?.cleanupIds?.length || existing?.physicalDeletionParent) continue;
    const fresh = (await tx.objectStore("memoryObjects").get(m.id)) as MemoryObject | undefined;
    if (!fresh || memoryOriginSourceId(fresh) !== source.id || keep.has(fresh.id)) continue;
    await removeMemoryInTx(tx, {
      ...fresh, sourceId: source.id,
      metadata: { ...fresh.metadata, sourceType: fresh.metadata?.sourceType ?? "note" },
    }, now, map, counters);
    const tomb = map[tombstoneId("memory", m.id)];
    const next: Tombstone = {
      ...tomb, sourceId: source.id, sourceType: "note",
      noteCleanup: true, cleanupSourceId: source.id, cleanupCapturedHash: state.capturedHash,
      vault: "kept", vaultId: null,
    };
    delete next.cleanupIds;
    delete next.physicalDeletionParent;
    delete next.physicalDeletion;
    map[tombstoneId("memory", m.id)] = next;
    swept += 1;
  }
  return swept;
}

/**
 * Vault側メモSource状態の伝播（単位4-4）。分類・apply・競合専用経路から呼ぶ。
 * `forceAcceptDelete`は競合解決で利用者が削除を受け入れた場合だけ（未同期編集の
 * 有無によらずマーカーを全面適用する）。
 */
export async function propagateNoteVaultSource(
  vaultSource: Source,
  now: string = new Date().toISOString(),
  options: { forceAcceptDelete?: boolean } = {},
): Promise<NoteVaultPropagationResult> {
  if (!isNoteSource(vaultSource)) return propagationResult("no-overlay", vaultSource.id);
  const db = await getDB();
  const tx = db.transaction([...LIFECYCLE_STORES], "readwrite");
  let result = propagationResult("blocked", vaultSource.id);
  try {
    await assertNoPendingRecoveryInTx(tx);
    const settings = tx.objectStore("settings");
    const map = parseTombstoneMap(await settings.get(TOMBSTONES_KEY));
    const gate = await readNoteGateInTx(tx);
    if (map === null || gate.overlay === null) {
      result = propagationResult("blocked", vaultSource.id); // 破損時はfail-closed（何も書かない）
    } else {
      const stored = (await tx.objectStore("sources").get(vaultSource.id)) as Source | undefined;
      const overlayEntry = applicableOverlayEntry(gate.overlay, gate.vaultId, vaultSource.id);
      if (isNoteDeletionMarker(vaultSource)) {
        if (stored && (stored.createdAt !== vaultSource.createdAt || stored.sourceType !== vaultSource.sourceType)) {
          result = propagationResult("blocked", vaultSource.id);
        } else if (stored && isNoteDeletionMarker(stored) && Date.parse(vaultSource.updatedAt) < Date.parse(stored.updatedAt)) {
          // 古いマーカーのコピー。新しいマーカーcanonicalを降格しない（計画再開がVault側を戻す）。
          await markNoteSourcesConfirmedInTx(tx, [vaultSource.id], now);
          result = propagationResult("already-reflected", vaultSource.id);
        } else {
          const ledger = (await tx.objectStore("vaultSyncState").get(`source:${vaultSource.id}`)) as string | undefined;
          const storedBody = stored && !isNoteDeletionMarker(stored) ? stored : undefined;
          // 未同期編集の判定：台帳が現在のローカル版と一致するときだけ「無し」と言える。
          // 台帳なし・不一致は判定不明として安全側（自動適用しない）。
          const unsyncedOrUnknown = storedBody !== undefined && ledger !== storedBody.updatedAt;
          if (unsyncedOrUnknown && !options.forceAcceptDelete) {
            const entry = deriveNoteOverlayEntry(vaultSource)!;
            const recorded = await recordOverlayEntryInTx(tx, gate, vaultSource.id, entry, now);
            if (recorded && storedBody) {
              // 本文の投影も止める（held理由は整合性確認で選択待ちとして競合経路へつなぐ）。
              const outbox = tx.objectStore("vaultOutbox");
              const entryId = vaultOutboxIdFor("source", vaultSource.id);
              const base = buildOutboxEntryForUpdate(await outbox.get(entryId), "source", vaultSource.id, storedBody.updatedAt, now);
              await outbox.put({ ...base, status: "held" as const, heldReason: SOURCE_DELETED_OVERLAY_REASON, updatedAt: now });
            }
            result = propagationResult(recorded ? "deleted-overlay" : "blocked", vaultSource.id);
          } else {
            const derivedRemain = ((await tx.objectStore("memoryObjects").getAll()) as MemoryObject[])
              .some((m) => memoryOriginSourceId(m) === vaultSource.id);
            const already = stored !== undefined && isNoteDeletionMarker(stored)
              && stored.updatedAt === vaultSource.updatedAt
              && map[tombstoneId("source", vaultSource.id)]?.cascade === true && !derivedRemain;
            if (already) {
              const released = await releaseOverlayEntryInTx(tx, gate, vaultSource.id, { kind: "marker-applied" }, now);
              await markNoteSourcesConfirmedInTx(tx, [vaultSource.id], now);
              result = propagationResult("already-reflected", vaultSource.id, 0, released);
            } else {
              const applied = await applyNoteDeletionMarkerInTx(tx, vaultSource, stored, now, map, gate);
              await settings.put(JSON.stringify(map), TOMBSTONES_KEY);
              result = propagationResult("marker-applied", vaultSource.id, applied.memoriesDeleted, applied.overlayReleased);
            }
          }
        }
      } else if (stored && isNoteDeletionMarker(stored)) {
        result = propagationResult("blocked", vaultSource.id); // 外部復活・古いコピー。削除計画再開がマーカーへ戻す
      } else if (map[tombstoneId("source", vaultSource.id)]) {
        result = propagationResult("blocked", vaultSource.id);
      } else {
        const entry = deriveNoteOverlayEntry(vaultSource);
        if (!entry || entry.kind !== "superseded") {
          result = propagationResult("no-overlay", vaultSource.id); // 状態不明・未捕捉では作らない
        } else if (overlayEntry?.kind === "deleted") {
          result = propagationResult("blocked", vaultSource.id); // 削除overlayは本文の再出現で解除しない
        } else {
          const localState = stored ? readNoteCaptureState(stored) : null;
          const reflected = !!stored && !!localState?.capturedHash
            && localState.capturedHash === entry.capturedHash
            && sameIdSetLocal(localState.currentMemoryIds, entry.currentMemoryIds)
            && noteContentHash(stored.content) === entry.capturedHash;
          if (reflected) {
            const released = overlayEntry
              ? await releaseOverlayEntryInTx(tx, gate, vaultSource.id, { kind: "body-reflected", localCurrentMemoryIds: localState!.currentMemoryIds }, now)
              : false;
            const swept = overlayEntry ? await sweepOutOfCurrentSetInTx(tx, stored!, now, map, gate) : 0;
            if (swept > 0) await settings.put(JSON.stringify(map), TOMBSTONES_KEY);
            await markNoteSourcesConfirmedInTx(tx, [vaultSource.id], now);
            await reconcileNoteMemoryOutboxInTx(tx, now, new Set([vaultSource.id]));
            result = propagationResult("already-reflected", vaultSource.id, swept, released);
          } else if (overlayEntry?.kind === "superseded"
            && (Date.parse(entry.vaultUpdatedAt) < Date.parse(overlayEntry.vaultUpdatedAt)
              || (Date.parse(entry.vaultUpdatedAt) === Date.parse(overlayEntry.vaultUpdatedAt) && entry.capturedHash !== overlayEntry.capturedHash))) {
            // 古い分類結果。新しいoverlayを保持し、確認済みのままにする。
            await markNoteSourcesConfirmedInTx(tx, [vaultSource.id], now);
            result = propagationResult("superseded-overlay", vaultSource.id);
          } else if (stored && localState?.capturedHash && localState.capturedHash === noteContentHash(stored.content)
            && localState.capturedHash !== entry.capturedHash
            && Date.parse(entry.vaultUpdatedAt) <= Date.parse(stored.updatedAt)) {
            result = propagationResult("no-overlay", vaultSource.id); // ローカルの方が新しい世代。古いVault状態で減算しない
          } else {
            const ledger = (await tx.objectStore("vaultSyncState").get(`source:${vaultSource.id}`)) as string | undefined;
            const staleAgainstLedger = !!stored && !!ledger
              && Date.parse(entry.vaultUpdatedAt) <= Date.parse(ledger)
              && localState?.capturedHash !== entry.capturedHash;
            if (staleAgainstLedger) {
              result = propagationResult("no-overlay", vaultSource.id);
            } else {
              const recorded = await recordOverlayEntryInTx(tx, gate, vaultSource.id, entry, now);
              result = propagationResult(recorded ? "superseded-overlay" : "blocked", vaultSource.id);
            }
          }
        }
      }
    }
  } catch (error) { await abortAndSettleTransaction(tx, error); }
  await tx.done;
  return result;
}

/**
 * 本文反映完了後の後始末（単位4-4）：overlay解除（集合一致時）＋現行集合外の
 * ローカル由来Memory掃除＋確認済み化。マーカーcanonicalなら由来全件を消して
 * cascade tombstoneを揃える。掃除した件数を返す。
 */
export async function sweepNoteDerivedMemoriesAfterReflection(
  sourceId: string, now: string = new Date().toISOString(),
): Promise<number> {
  const db = await getDB();
  const tx = db.transaction([...LIFECYCLE_STORES], "readwrite");
  let swept = 0;
  try {
    await assertNoPendingRecoveryInTx(tx);
    const settings = tx.objectStore("settings");
    const map = parseTombstoneMap(await settings.get(TOMBSTONES_KEY));
    const gate = await readNoteGateInTx(tx);
    const stored = (await tx.objectStore("sources").get(sourceId)) as Source | undefined;
    if (map !== null && gate.overlay !== null && stored && isNoteSource(stored)) {
      if (isNoteDeletionMarker(stored)) {
        const applied = await applyNoteDeletionMarkerInTx(tx, stored, stored, now, map, gate);
        swept = applied.memoriesDeleted;
        await settings.put(JSON.stringify(map), TOMBSTONES_KEY);
      } else {
        const state = readNoteCaptureState(stored);
        if (state?.capturedHash && state.capturedHash === noteContentHash(stored.content)) {
          await releaseOverlayEntryInTx(tx, gate, sourceId, { kind: "body-reflected", localCurrentMemoryIds: state.currentMemoryIds }, now);
          swept = await sweepOutOfCurrentSetInTx(tx, stored, now, map, gate);
          if (swept > 0) await settings.put(JSON.stringify(map), TOMBSTONES_KEY);
          await markNoteSourcesConfirmedInTx(tx, [sourceId], now);
          await reconcileNoteMemoryOutboxInTx(tx, now, new Set([sourceId]));
        }
      }
    }
  } catch (error) { await abortAndSettleTransaction(tx, error); }
  await tx.done;
  return swept;
}

/**
 * 復元・端末移行後のinvalidation走査（単位4-4）。復元は明示操作のため自動整理可：
 * マーカー由来・現行集合外のローカルMemoryを削除＋tombstoneし、マーカーと
 * 新世代状態は通常Sourceとして復元されたまま確認済みにする。状態不明・未捕捉の
 * メモには触れない（利用停止のまま保持する）。
 */
export async function sweepRestoredNoteInvalidations(now: string = new Date().toISOString()): Promise<number> {
  const db = await getDB();
  const tx = db.transaction([...LIFECYCLE_STORES], "readwrite");
  let swept = 0;
  try {
    await assertNoPendingRecoveryInTx(tx);
    const settings = tx.objectStore("settings");
    const map = parseTombstoneMap(await settings.get(TOMBSTONES_KEY));
    const gate = await readNoteGateInTx(tx);
    if (map !== null && gate.overlay !== null) {
      const notes = ((await tx.objectStore("sources").getAll()) as Source[]).filter(isNoteSource);
      for (const note of notes) {
        if (isNoteDeletionMarker(note)) {
          const applied = await applyNoteDeletionMarkerInTx(tx, note, note, now, map, gate);
          swept += applied.memoriesDeleted;
        } else {
          const state = readNoteCaptureState(note);
          if (state?.capturedHash && state.capturedHash === noteContentHash(note.content)) {
            await releaseOverlayEntryInTx(tx, gate, note.id, { kind: "body-reflected", localCurrentMemoryIds: state.currentMemoryIds }, now);
            swept += await sweepOutOfCurrentSetInTx(tx, note, now, map, gate);
            await markNoteSourcesConfirmedInTx(tx, [note.id], now);
            await reconcileNoteMemoryOutboxInTx(tx, now, new Set([note.id]));
          }
        }
      }
      await settings.put(JSON.stringify(map), TOMBSTONES_KEY);
    }
  } catch (error) { await abortAndSettleTransaction(tx, error); }
  await tx.done;
  return swept;
}

export interface AttentionEntry {
  id: string; recordType: string; recordId: string; status: "pending" | "held"; heldReason: string | null;
  attempts: number; lastError: string | null; recordExists: boolean; tombstoned: boolean; updatedAt: string;
  /** canonical record version seen in this listing; confirm actions must pass it back as evidence (null when record missing) */
  recordUpdatedAt: string | null;
  /** source entries only: the canonical Source type, for the display label （メモ/素材） */
  sourceType?: string;
}
/** Outbox entries that will not resolve by themselves: held (conflict / mismatch / missing record) or pending after many failed attempts. */
export async function listOutboxNeedingAttention(minAttempts: number = 10): Promise<AttentionEntry[]> {
  const db = await getDB();
  // Note write-back holds (suspended / unconfirmed) are normal waiting, not problems.
  const entries = (await db.getAll("vaultOutbox")).filter((e) => (e.status === "held" && !isNoteWriteBackHeldReason(e.heldReason)) || (e.status === "pending" && e.attempt.count >= minAttempts));
  const tombstones = parseTombstoneMap(await db.get("settings", TOMBSTONES_KEY));
  const out: AttentionEntry[] = [];
  for (const e of entries) {
    const memoryLike = e.recordType === "memory" || e.recordType === "reflection";
    const exists = memoryLike ? (await db.get("memoryObjects", e.recordId)) !== undefined
      : e.recordType === "conversation" ? (await db.get("conversations", e.recordId)) !== undefined
      : e.recordType === "source" ? (await db.get("sources", e.recordId)) !== undefined : false;
    const tombKind: TombstoneKind | null = memoryLike ? "memory" : e.recordType === "conversation" ? "conversation" : e.recordType === "source" ? "source" : null;
    const sourceType = e.recordType === "source" ? ((await db.get("sources", e.recordId)) as Source | undefined)?.sourceType : undefined;
    const recordUpdatedAt = memoryLike ? ((await db.get("memoryObjects", e.recordId)) as MemoryObject | undefined)?.updatedAt ?? null
      : e.recordType === "conversation" ? ((await db.get("conversations", e.recordId)) as Conversation | undefined)?.updatedAt ?? null
      : e.recordType === "source" ? ((await db.get("sources", e.recordId)) as Source | undefined)?.updatedAt ?? null : null;
    out.push({ id: e.id, recordType: e.recordType, recordId: e.recordId, status: e.status as "pending" | "held", heldReason: e.heldReason, attempts: e.attempt.count, lastError: e.attempt.lastError,
      recordExists: exists, tombstoned: tombKind ? blockedByTombstone(tombstones, tombKind, e.recordId) : false, updatedAt: e.updatedAt, recordUpdatedAt, sourceType });
  }
  return out.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
}

/**
 * "Try again": the entry becomes pending with a fresh attempt counter (the normal projection retries it).
 * The queued version is the current canonical version, read in the same transaction: a stale entry
 * (canonical advanced without the outbox) must queue the reviewed current version, or the retry only
 * resets accounting and hits outbox-entry-stale again (PR #201 Codex P2). When the caller confirmed a
 * specific version, a canonical that moved beyond it is "changed" and nothing is queued.
 */
export async function retryOutboxEntry(id: string, now: string = new Date().toISOString(), evidence?: { seenRecordUpdatedAt?: string }): Promise<"retried" | "held" | "not-found" | "changed"> {
  const db = await getDB();
  const tx = db.transaction(["vaultOutbox", "settings", "sources", "memoryObjects", "conversations", "vaultIdentity"], "readwrite");
  let result: "retried" | "held" | "not-found" | "changed" = "not-found";
  try {
    await assertNoPendingRecoveryInTx(tx);
    const store = tx.objectStore("vaultOutbox");
    const e = await store.get(id);
    if (e && e.status !== "done") {
      const memoryLike = e.recordType === "memory" || e.recordType === "reflection";
      const canonical = memoryLike ? (await tx.objectStore("memoryObjects").get(e.recordId)) as MemoryObject | undefined
        : e.recordType === "conversation" ? (await tx.objectStore("conversations").get(e.recordId)) as Conversation | undefined
        : e.recordType === "source" ? (await tx.objectStore("sources").get(e.recordId)) as Source | undefined : undefined;
      if (evidence?.seenRecordUpdatedAt !== undefined && canonical?.updatedAt !== evidence.seenRecordUpdatedAt) {
        result = "changed";
      } else {
        let noteBlock: NoteWriteBackBlockReason | null = null;
        if (memoryLike && canonical) noteBlock = await noteWriteBackBlockInTx(tx, canonical as MemoryObject);
        // A body under a deleted overlay (or a tombstoned/marker Source) is never
        // re-queued by a manual retry: the deletion decision / plan owns it.
        let sourceBlock: SourceWriteBlock | null = null;
        if (e.recordType === "source" && canonical) sourceBlock = await sourceWriteBlockInTx(tx, canonical as Source, canonical as Source);
        const queued = canonical && canonical.updatedAt !== e.recordUpdatedAt
          ? buildOutboxEntryForUpdate(e, e.recordType, e.recordId, canonical.updatedAt, now)
          : e;
        if (sourceBlock) {
          await store.put({ ...queued, status: "held", heldReason: sourceBlock === "deleted-overlay" ? SOURCE_DELETED_OVERLAY_REASON : "source-tombstoned", updatedAt: now });
          result = "held";
        } else if (noteBlock) { await store.put(adjustEntryForNoteBlock({ ...queued, status: "pending", heldReason: null }, noteBlock, now)); result = "held"; }
        else { await deleteAcceptedDivergenceInTx(tx, id); await deleteGivenUpSaveInTx(tx, id); await store.put({ ...queued, status: "pending", heldReason: null, attempt: { count: 0, lastError: null, lastAttemptAt: null }, updatedAt: now }); result = "retried"; }
      }
    }
  } catch (error) { await abortAndSettleTransaction(tx, error); }
  await tx.done;
  return result;
}

/**
 * "Keep both as they are": the user accepts that the Vault copy and this device differ; the entry is closed (no projection needed) and the sync ledger points at the current version. A later change re-queues it normally.
 * Closing the entry means this device stops trying to write the record to the Vault, so it is allowed ONLY when the caller has just verified that the Vault really holds a copy
 * (`vaultCopyVerified: true`, obtained from dataLifecycle.findRecordInVault === "present"); otherwise the local record could be the only copy and would never be saved.
 */
export async function acceptOutboxDivergence(id: string, evidence: { vaultCopyVerified: true; seenOutboxUpdatedAt: string; seenRecordUpdatedAt: string }, now: string = new Date().toISOString()): Promise<"accepted" | "not-found" | "record-missing" | "changed"> {
  if (evidence?.vaultCopyVerified !== true || typeof evidence.seenOutboxUpdatedAt !== "string" || typeof evidence.seenRecordUpdatedAt !== "string") throw new Error("vault-copy-not-verified");
  const db = await getDB();
  const tx = db.transaction(["vaultOutbox", "memoryObjects", "conversations", "sources", "vaultSyncState", "settings", "vaultIdentity"], "readwrite");
  let result: "accepted" | "not-found" | "record-missing" | "changed" = "not-found";
  try {
    await assertNoPendingRecoveryInTx(tx);
    const store = tx.objectStore("vaultOutbox");
    const e = await store.get(id);
    if (e && e.updatedAt !== evidence.seenOutboxUpdatedAt) result = "changed";       // the entry moved on since the Vault copy was verified (another tab): the check no longer applies
    else if (e) {
      const memoryLike = e.recordType === "memory" || e.recordType === "reflection";
      const rec = memoryLike ? await tx.objectStore("memoryObjects").get(e.recordId)
        : e.recordType === "conversation" ? await tx.objectStore("conversations").get(e.recordId)
        : e.recordType === "source" ? await tx.objectStore("sources").get(e.recordId) : undefined;
      const tombs = parseTombstoneMap(await tx.objectStore("settings").get(TOMBSTONES_KEY));
      const blocked = !rec ? false
        : e.recordType === "source" ? (await sourceWriteBlockInTx(tx, rec as Source, rec as Source)) !== null
        : memoryLike ? memoryBlocked(tombs, rec as MemoryObject) || (await noteWriteBackBlockInTx(tx, rec as MemoryObject)) !== null
        : blockedByTombstone(tombs, "conversation", e.recordId);
      if (!rec) result = "record-missing";
      else if (rec.updatedAt !== evidence.seenRecordUpdatedAt) result = "changed";   // canonical edited since confirmation (outbox time alone does not move): unconfirmed version is never closed
      else if (blocked) result = "changed";   // deleted / marker / suspended note Memory: never closed as accepted divergence
      else {
        const accepted = requireDivergence(await tx.objectStore("settings").get(ACCEPTED_DIVERGENCE_KEY), ACCEPTED_DIVERGENCE_KEY);
        const steps = { ...e.steps }; for (const k of Object.keys(steps) as (keyof typeof steps)[]) steps[k] = "not-needed";
        await store.put({ ...e, recordUpdatedAt: rec.updatedAt, status: "done", heldReason: null, steps, updatedAt: now });
        await tx.objectStore("vaultSyncState").put(rec.updatedAt, `${memoryLike ? "memory" : e.recordType}:${e.recordId}`);
        accepted[e.id] = rec.updatedAt;
        await tx.objectStore("settings").put(JSON.stringify(accepted), ACCEPTED_DIVERGENCE_KEY);
        result = "accepted";
      }
    }
  } catch (error) { await abortAndSettleTransaction(tx, error); }
  await tx.done;
  return result;
}

/**
 * 「この記録の保存をやめて、警告を消す」（保存先警告 単位5）。本人が内容を見て明示的に選んだときだけ呼ぶ。
 * その記録の今の版の保存を止める：Outbox entry を閉じ（done）、「保存をやめた版」を記録する。記録自体は
 * 端末に残し、保存先のファイル・台帳（sync ledger）は変更しない（保存できたとは言わない）。
 * 記録を書き換えれば新しい版として通常どおり保存が再開する。
 * 次の場合は何も書かずに止まる：確認した entry から変わった（changed）／端末に記録が無い（record-missing。
 * その場合は痕跡の後始末が出口）／削除済み・メモの待ち・保存先の食い違い等、保存をやめる判断の対象でない
 * 保留（blocked。保存先の食い違いは保存先の選び直しが出口であり、ここで閉じると別の保存先へ書き出す
 * 「直す」を招くため対象にしない）。
 */
export async function giveUpVaultSave(id: string, evidence: { seenOutboxUpdatedAt: string; seenRecordUpdatedAt: string }, now: string = new Date().toISOString()): Promise<"given-up" | "not-found" | "record-missing" | "changed" | "blocked"> {
  if (typeof evidence?.seenOutboxUpdatedAt !== "string" || typeof evidence.seenRecordUpdatedAt !== "string") throw new Error("seen-version-evidence-required");
  const db = await getDB();
  const tx = db.transaction(["vaultOutbox", "memoryObjects", "conversations", "sources", "settings", "vaultIdentity"], "readwrite");
  let result: "given-up" | "not-found" | "record-missing" | "changed" | "blocked" = "not-found";
  try {
    await assertNoPendingRecoveryInTx(tx);
    const store = tx.objectStore("vaultOutbox");
    const e = await store.get(id);
    if (e && e.updatedAt !== evidence.seenOutboxUpdatedAt) result = "changed";
    else if (e) {
      const memoryLike = e.recordType === "memory" || e.recordType === "reflection";
      const rec = memoryLike ? await tx.objectStore("memoryObjects").get(e.recordId)
        : e.recordType === "conversation" ? await tx.objectStore("conversations").get(e.recordId)
        : e.recordType === "source" ? await tx.objectStore("sources").get(e.recordId) : undefined;
      const tombs = parseTombstoneMap(await tx.objectStore("settings").get(TOMBSTONES_KEY));
      const blocked = !rec ? false
        : e.heldReason === "vault-identity-mismatch" || e.heldReason === "canonical-record-missing"
          || isNoteWriteBackHeldReason(e.heldReason) || e.heldReason === "source-tombstoned"
          || (typeof e.heldReason === "string" && e.heldReason.startsWith("unknown-record-type"))
          ? true
        : e.recordType === "source" ? (await sourceWriteBlockInTx(tx, rec as Source, rec as Source)) !== null
        : memoryLike ? memoryBlocked(tombs, rec as MemoryObject) || (await noteWriteBackBlockInTx(tx, rec as MemoryObject)) !== null
        : blockedByTombstone(tombs, "conversation", e.recordId);
      if (!rec) result = "record-missing";
      else if (rec.updatedAt !== evidence.seenRecordUpdatedAt) result = "changed";   // canonical edited since confirmation: unconfirmed version is never given up
      else if (blocked) result = "blocked";
      else {
        const givenUp = requireDivergence(await tx.objectStore("settings").get(GIVEN_UP_SAVE_KEY), GIVEN_UP_SAVE_KEY);
        const steps = { ...e.steps }; for (const k of Object.keys(steps) as (keyof typeof steps)[]) steps[k] = "not-needed";
        await store.put({ ...e, recordUpdatedAt: rec.updatedAt, status: "done", heldReason: null, steps, updatedAt: now });
        givenUp[e.id] = rec.updatedAt;
        await tx.objectStore("settings").put(JSON.stringify(givenUp), GIVEN_UP_SAVE_KEY);
        result = "given-up";
      }
    }
  } catch (error) { await abortAndSettleTransaction(tx, error); }
  await tx.done;
  return result;
}

/** An Outbox entry whose record does not exist (orphan bookkeeping): removed together with its ledger entry. Refuses if the record exists. Optionally records the user's deletion intent. */
export async function removeOrphanOutboxEntry(id: string, options: { tombstone?: boolean } = {}, now: string = new Date().toISOString()): Promise<"removed" | "not-found" | "record-exists"> {
  const db = await getDB();
  const tx = db.transaction(["vaultOutbox", "memoryObjects", "conversations", "sources", "vaultSyncState", "settings", "vaultIdentity"], "readwrite");
  let result: "removed" | "not-found" | "record-exists" = "not-found";
  try {
    await assertNoPendingRecoveryInTx(tx);
    const store = tx.objectStore("vaultOutbox");
    const e = await store.get(id);
    if (e) {
      const memoryLike = e.recordType === "memory" || e.recordType === "reflection";
      const rec = memoryLike ? await tx.objectStore("memoryObjects").get(e.recordId)
        : e.recordType === "conversation" ? await tx.objectStore("conversations").get(e.recordId)
        : e.recordType === "source" ? await tx.objectStore("sources").get(e.recordId) : undefined;
      if (rec) result = "record-exists";
      else {
        await store.delete(id);
        await tx.objectStore("vaultSyncState").delete(`${memoryLike ? "memory" : e.recordType}:${e.recordId}`);
        const tombKind: TombstoneKind | null = memoryLike ? "memory" : e.recordType === "conversation" ? "conversation" : e.recordType === "source" ? "source" : null;
        if (options.tombstone && !tombKind) throw new Error("tombstone-unsupported-for-this-record-type");
        if (options.tombstone && tombKind) {
          const map = parseTombstoneMap(await tx.objectStore("settings").get(TOMBSTONES_KEY));
          if (map === null) throw new TombstoneStoreCorruptError();
          if (tombKind === "memory") await cleanReferencesToMissingMemoryInTx(tx, e.recordId, now);   // same reference consistency as an ordinary deletion; any failure rolls everything back
          if (!map[tombstoneId(tombKind, e.recordId)]) map[tombstoneId(tombKind, e.recordId)] = { v: 1, kind: tombKind, id: e.recordId, deletedAt: now, vault: "unverified", ...(tombKind === "source" ? { cascade: true } : {}) };
          await stampNewTombstonesInTx(tx, map, now);
          await tx.objectStore("settings").put(JSON.stringify(map), TOMBSTONES_KEY);
        }
        result = "removed";
      }
    }
  } catch (error) { await abortAndSettleTransaction(tx, error); }
  await tx.done;
  return result;
}

/**
 * Android Vault問題（自動取り込みの原子化）専用。Vaultからの自動import
 * （ChatScreen.tsxのautoImportMissingRecords）でだけ使う——手動restore
 * （handleRestoreFromVault、Vault側の内容で無条件に上書きする既存仕様）は
 * これまでどおり`putConversation`/`putMemoryObject`/`saveSource`を使い続け、
 * この関数は一切経由しない（手動restoreの挙動を変えないため）。
 *
 * 「そのIDが今すでに存在するかどうかの確認」と「無ければ追加する」を、
 * ストアごとに1つの`readwrite`トランザクション内で行う。IndexedDBの
 * readwriteトランザクションは同一ストアに対して直列化されるため、この
 * トランザクションが実行されている間、他のトランザクション（別のCapture・
 * 別タブ等）がこのストアへ割り込むことはない——「missing判定の時点では
 * 存在しなかったが、実際にinsertするまでの間に他所から作成／更新された」
 * というレースを構造的に閉じる。
 *
 * 既存キーが見つかった場合は`add()`を一切呼ばず、無条件でskipする（絶対に
 * 上書きしない）。存在しないことをこの関数自身の`get()`で確認した直後にだけ
 * `add()`する（`put()`ではなく`add()`を使うことで、万一の実装ミスがあっても
 * 「既存キーへの書き込みはIndexedDB自身がConstraintErrorで拒否する」という
 * 構造的な保証を重ねる。ただし正常経路では、直前の`get()`で不在を確認済みの
 * ため`add()`が失敗することは無い想定）。
 *
 * 各ストアのtransactionが途中で失敗した場合の後始末（`tx.done`の未回収防止）は
 * `abortAndSettleTransaction`に集約している。
 */
export async function importMissingRecordsIfAbsent(
  candidates: MissingRecordsToImport
): Promise<ImportMissingRecordsResult> {
  const db = await getDB();

  let insertedConversations = 0;
  let skippedConversations = 0;
  if (candidates.conversations.length > 0) {
    const tx = db.transaction(["conversations", "settings", "vaultOutbox"], "readwrite");
    try {
      const tombstones = parseTombstoneMap(await tx.objectStore("settings").get(TOMBSTONES_KEY));
      for (const conversation of candidates.conversations) {
        const existing = await tx.objectStore("conversations").get(conversation.id);
        if (blockedByTombstone(tombstones, "conversation", conversation.id)) {
          skippedConversations += 1;                      // the user deleted it: it does not come back from the Vault
        } else if (existing === undefined) {
          await tx.objectStore("conversations").add((await sanitizeTombstonedMemoryRefsInTx(tx, conversation, tombstones)).conversation);
          insertedConversations += 1;
        } else {
          skippedConversations += 1;
        }
      }
    } catch (error) {
      await abortAndSettleTransaction(tx, error);
    }
    await tx.done;
  }

  let insertedMemoryObjects = 0;
  let skippedMemoryObjects = 0;
  if (candidates.memoryObjects.length > 0) {
    const tx = db.transaction(["memoryObjects", "settings", "vaultOutbox"], "readwrite");
    try {
      const tombstones = parseTombstoneMap(await tx.objectStore("settings").get(TOMBSTONES_KEY));
      for (const memoryObject of candidates.memoryObjects) {
        const existing = await tx.objectStore("memoryObjects").get(memoryObject.id);
        if (memoryBlocked(tombstones, memoryObject)) {
          skippedMemoryObjects += 1;                      // the user deleted it: it does not come back from the Vault
        } else if (existing === undefined) {
          await tx.objectStore("memoryObjects").add((await sanitizeTombstonedLinksInTx(tx, memoryObject, tombstones)).memory);
          insertedMemoryObjects += 1;
        } else {
          skippedMemoryObjects += 1;
        }
      }
    } catch (error) {
      await abortAndSettleTransaction(tx, error);
    }
    await tx.done;
  }

  let insertedSources = 0;
  let skippedSources = 0;
  if (candidates.sources.length > 0) {
    const tx = db.transaction(["sources", "settings", "vaultIdentity"], "readwrite");
    try {
      const tombstones = parseTombstoneMap(await tx.objectStore("settings").get(TOMBSTONES_KEY));
      const gate = await readNoteGateInTx(tx);
      for (const source of candidates.sources) {
        const existing = await tx.objectStore("sources").get(source.id);
        if (sourceWriteBlock(tombstones, gate.overlay, gate.vaultId, source, existing as Source | undefined)) {
          skippedSources += 1;                      // the user deleted it: it does not come back from the Vault
        } else if (existing === undefined) {
          await tx.objectStore("sources").add(source);
          insertedSources += 1;
        } else {
          skippedSources += 1;
        }
      }
    } catch (error) {
      await abortAndSettleTransaction(tx, error);
    }
    await tx.done;
  }

  return {
    insertedConversations,
    insertedMemoryObjects,
    insertedSources,
    skippedConversations,
    skippedMemoryObjects,
    skippedSources,
  };
}

/**
 * 「この端末に保存されているtsumugiのデータを削除」機能に伴い、IndexedDB側の
 * 派生キャッシュ（Vault Markdownと同じデータを検索・結合用に複製したもの）も
 * 揃えて空にする。`settings`（APIキー・使用するAI・chatProvider等のブラウザ設定）と
 * `handles`（PC/Android用Vaultフォルダの参照）はここでは削除しない。
 * これらはMemory/Conversationの記憶データではなく、ユーザーの「保存先・接続設定」
 * そのものであり、「保存されているデータを削除する」の対象外と判断したため
 * （呼び出し元はOPFSバックエンド時のみ使う想定。PC/Androidの`handles`ストアには
 * この関数自体は一切触れない）。
 */
export async function clearMemoryData() {
  const db = await getDB();
  await Promise.all([
    db.clear("conversations"),
    db.clear("memoryObjects"),
    db.clear("sources"),
    db.clear("connectState"),
    db.clear("vaultSyncState"),
  ]);
  // Vault switch commit: overlay / confirmed state belong to the old pairing
  // (same-Vault reconnect never calls this and keeps them).
  await clearNoteInvalidationState();
}

/**
 * TEMP-TEST：Vault同期済み台帳（vaultSyncState）のCRUD。key/valueの意味は
 * TsumugiDBのvaultSyncStoreのコメントを参照。呼び出し元（vault.ts）の責務として、
 * setVaultSyncStateは必ずVaultへの実書き込みが成功した後にのみ呼ぶこと。
 */
export async function getVaultSyncState(key: string): Promise<string | undefined> {
  const db = await getDB();
  return db.get("vaultSyncState", key);
}

async function vaultSyncStateWriteBlocked(tx: { objectStore(name: string): any }, key: string, updatedAt: string): Promise<boolean> {   // eslint-disable-line @typescript-eslint/no-explicit-any
  const colon = key.indexOf(":"); const kind = key.slice(0, colon); const id = key.slice(colon + 1);
  const map = parseTombstoneMap(await tx.objectStore("settings").get(TOMBSTONES_KEY));
  let blocked = (kind === "memory" || kind === "conversation" || kind === "source") && blockedByTombstone(map, kind, id);
  if (blocked && kind === "source" && map !== null) {
    const canonical = (await tx.objectStore("sources").get(id)) as Source | undefined;
    if (canonical && isNoteDeletionMarker(canonical) && canonical.updatedAt === updatedAt) blocked = false;
  }
  return blocked;
}

/** 明示的な再基準化（resync／Recovery／受容済み食い違いがVault版を採用したとき等）。値の新旧によらず置き直す。単調化はかけない。 */
export async function setVaultSyncState(key: string, updatedAt: string): Promise<void> {
  const db = await getDB();
  const tx = db.transaction(["vaultSyncState", "settings", "sources", "vaultIdentity"], "readwrite");
  try {
    if (!(await vaultSyncStateWriteBlocked(tx, key, updatedAt))) await tx.objectStore("vaultSyncState").put(updatedAt, key);
  } catch (e) { await abortAndSettleTransaction(tx, e); }
  await tx.done;
}

/**
 * 通常保存の成功記録（台帳の前進、F4）。台帳は単調にしか進まない：古い版の
 * 書き込みが後から成功しても新しい版の「反映済み」を巻き戻さない。比較と
 * 書き込みは同一tx内。順序判定できない値同士では既存を上書きしない。
 */
export async function advanceVaultSyncState(key: string, updatedAt: string): Promise<void> {
  const db = await getDB();
  const tx = db.transaction(["vaultSyncState", "settings", "sources", "vaultIdentity"], "readwrite");
  try {
    if (!(await vaultSyncStateWriteBlocked(tx, key, updatedAt))) {
      const existing = (await tx.objectStore("vaultSyncState").get(key)) as string | undefined;
      const existingMs = existing === undefined ? NaN : Date.parse(existing);
      const nextMs = Date.parse(updatedAt);
      if (existing === undefined || existing === updatedAt || (Number.isFinite(existingMs) && Number.isFinite(nextMs) && nextMs > existingMs)) {
        await tx.objectStore("vaultSyncState").put(updatedAt, key);
      }
    }
  } catch (e) { await abortAndSettleTransaction(tx, e); }
  await tx.done;
}

/**
 * Step 4b（Vault resync apply）専用：record本体とvaultSyncStateを同一の
 * IndexedDB transactionでまとめて書く。この2つを別々のtransactionで行うと、
 * 「record本体は新しい値に更新できたがvaultSyncStateだけ書き込みに失敗した」
 * という中間状態が生じうる。この中間状態では、次回resyncの「local unsynced」
 * 判定（IndexedDBの現在updatedAt と vaultSyncStateの記録値を比較するだけの
 * 単純な仕組み）が、実際には正しく適用できた変更を誤ってunsynced＝conflict
 * 候補と誤判定してしまう。record本体とvaultSyncStateを同一transaction内で
 * 書くことで、この中間状態自体を構造的に発生させない。
 *
 * 既存の`putConversation`/`putMemoryObject`/`saveSource`（record本体のみ）・
 * `setVaultSyncState`（ledgerのみ）は無変更のまま維持し、通常の書込経路
 * （vault.tsのwrite関数群）には一切影響しない。
 */
export async function putConversationAndMarkSynced(conversation: Conversation, syncKey: string, expectedStored?: Conversation): Promise<void> {
  const db = await getDB();
  const tx = db.transaction(["conversations", "vaultSyncState", "settings", "vaultOutbox"], "readwrite");
  try {
    // `expectedStored`: the COMPLETE snapshot the caller's merge was computed from (not just its version: local-only changes such as a revisit prompt do not
    // advance `updatedAt`); a record that differs now is never overwritten with a stale merge
    if (expectedStored !== undefined && JSON.stringify(await tx.objectStore("conversations").get(conversation.id)) !== JSON.stringify(expectedStored)) throw new ConcurrentModificationError(conversation.id);
    const s = await sanitizeTombstonedMemoryRefsInTx(tx, conversation, parseTombstoneMap(await tx.objectStore("settings").get(TOMBSTONES_KEY)));
    await tx.objectStore("conversations").put(s.conversation);
    if (!s.changed) await tx.objectStore("vaultSyncState").put(conversation.updatedAt, syncKey);
  } catch (error) {
    await abortAndSettleTransaction(tx, error);
  }
  await tx.done;
}

export async function putMemoryObjectAndMarkSynced(memoryObject: MemoryObject, syncKey: string, expectedStored?: MemoryObject): Promise<void> {
  const db = await getDB();
  const tx = db.transaction(["memoryObjects", "vaultSyncState", "settings", "vaultOutbox"], "readwrite");
  try {
    const stored = await tx.objectStore("memoryObjects").get(memoryObject.id);
    assertMemoryLineage(stored, memoryObject);
    if (expectedStored !== undefined && JSON.stringify(stored) !== JSON.stringify(expectedStored)) throw new ConcurrentModificationError(memoryObject.id);
    // an edit that came from the Vault may still link to a Memory the user deleted: the link is dropped and the correction queued instead of marking the copy synced
    const s = await sanitizeTombstonedLinksInTx(tx, memoryObject, parseTombstoneMap(await tx.objectStore("settings").get(TOMBSTONES_KEY)));
    await tx.objectStore("memoryObjects").put(s.memory);
    if (!s.changed) await tx.objectStore("vaultSyncState").put(memoryObject.updatedAt, syncKey);
  } catch (error) {
    await abortAndSettleTransaction(tx, error);
  }
  await tx.done;
}

export async function saveSourceAndMarkSynced(source: Source, syncKey: string): Promise<void> {
  const db = await getDB();
  const tx = db.transaction(["sources", "vaultSyncState", "settings", "vaultIdentity"], "readwrite");
  try {
    const stored = (await tx.objectStore("sources").get(source.id)) as Source | undefined;
    await assertSourceWriteAllowedInTx(tx, source, stored);
    await tx.objectStore("sources").put(source);
    await tx.objectStore("vaultSyncState").put(source.updatedAt, syncKey);
  } catch (error) {
    await abortAndSettleTransaction(tx, error);
  }
  await tx.done;
}

/**
 * 「IndexedDBに存在しなければ挿入し、同時にvaultSyncStateも確立する」を
 * 同一transactionで行う（Vault resyncの外部record import専用）。既に
 * 存在する場合は何もせずfalseを返す——`importMissingRecordsIfAbsent`と同じ
 * 「絶対に上書きしない」方針で、`add()`を使い構造的にも上書きを拒否させる。
 * 「insertはできたがvaultSyncStateだけ失敗した」という中間状態を作らないため、
 * 上のput系と同じく1つのtransactionにまとめている。
 */
export async function addConversationIfAbsentAndMarkSynced(
  conversation: Conversation,
  syncKey: string
): Promise<boolean> {
  const db = await getDB();
  const tx = db.transaction(["conversations", "vaultSyncState", "settings", "vaultOutbox"], "readwrite");
  let inserted = false;
  try {
    const store = tx.objectStore("conversations");
    const existing = await store.get(conversation.id);
    const tombs = parseTombstoneMap(await tx.objectStore("settings").get(TOMBSTONES_KEY));
    if (blockedByTombstone(tombs, "conversation", conversation.id)) {
      // deleted by the user: never re-inserted from the Vault
    } else if (existing === undefined) {
      const s = await sanitizeTombstonedMemoryRefsInTx(tx, conversation, tombs);
      await store.add(s.conversation);
      if (!s.changed) await tx.objectStore("vaultSyncState").put(conversation.updatedAt, syncKey);   // a corrected copy differs from the Vault: queued, not "synced"
      inserted = true;
    }
  } catch (error) {
    await abortAndSettleTransaction(tx, error);
  }
  await tx.done;
  return inserted;
}

export async function addMemoryObjectIfAbsentAndMarkSynced(
  memoryObject: MemoryObject,
  syncKey: string
): Promise<boolean> {
  const db = await getDB();
  const tx = db.transaction(["memoryObjects", "vaultSyncState", "settings", "vaultOutbox"], "readwrite");
  let inserted = false;
  try {
    const store = tx.objectStore("memoryObjects");
    const existing = await store.get(memoryObject.id);
    const tombs = parseTombstoneMap(await tx.objectStore("settings").get(TOMBSTONES_KEY));
    if (memoryBlocked(tombs, memoryObject)) {
      // deleted by the user: never re-inserted from the Vault
    } else if (existing === undefined) {
      const s = await sanitizeTombstonedLinksInTx(tx, memoryObject, tombs);
      await store.add(s.memory);
      if (!s.changed) await tx.objectStore("vaultSyncState").put(memoryObject.updatedAt, syncKey);   // a changed copy differs from the Vault: it is not "synced", it is queued
      inserted = true;
    }
  } catch (error) {
    await abortAndSettleTransaction(tx, error);
  }
  await tx.done;
  return inserted;
}

export async function addSourceIfAbsentAndMarkSynced(source: Source, syncKey: string): Promise<boolean> {
  const db = await getDB();
  const tx = db.transaction(["sources", "vaultSyncState", "settings", "vaultIdentity"], "readwrite");
  let inserted = false;
  try {
    const store = tx.objectStore("sources");
    const existing = await store.get(source.id);
    const tombs = parseTombstoneMap(await tx.objectStore("settings").get(TOMBSTONES_KEY));
    const gate = await readNoteGateInTx(tx);
    if (sourceWriteBlock(tombs, gate.overlay, gate.vaultId, source, existing as Source | undefined)) {
      // deleted by the user: never re-inserted from the Vault
    } else if (existing === undefined) {
      await store.add(source);
      await tx.objectStore("vaultSyncState").put(source.updatedAt, syncKey);
      inserted = true;
    }
  } catch (error) {
    await abortAndSettleTransaction(tx, error);
  }
  await tx.done;
  return inserted;
}

// ---------------------------------------------------------------------------
// 新保存基盤（Phase 3-1）：Vault Outbox / Vault Identity / Migration Journal
//
// Phase 3-1時点ではまだどの既存保存経路からも呼ばれない（基盤のみ。既存の
// `putConversation`/`putConversationAndMarkSynced`等・既存のVault保存経路
// （vault.ts）には一切影響しない）。
// ---------------------------------------------------------------------------

export async function getVaultOutboxEntry(id: string): Promise<VaultOutboxEntry | undefined> {
  const db = await getDB();
  return db.get("vaultOutbox", id);
}

/**
 * 無条件のentry書き込み。投影結果の確定には使わない（確定は putProjectionOutcome が正）。
 * 本番の結果確定経路からは外れており、テストの種付け等だけが使う。撤去は種付け整理と合わせて後続判断。
 */
export async function putVaultOutboxEntry(entry: VaultOutboxEntry): Promise<void> {
  const db = await getDB();
  const tx = db.transaction(["vaultOutbox", "settings", "sources", "memoryObjects", "conversations", "vaultIdentity"], "readwrite");
  try {
    if (await givenUpOutcomeIsStaleInTx(tx, entry)) { await tx.done; return; }
    const map = parseTombstoneMap(await tx.objectStore("settings").get(TOMBSTONES_KEY));
    let next: VaultOutboxEntry | null = entry;
    if (entry.recordType === "source") {
      const canonical = (await tx.objectStore("sources").get(entry.recordId)) as Source | undefined;
      if (!canonical) { if (blockedByTombstone(map, "source", entry.recordId)) next = null; }
      else {
        const gate = await readNoteGateInTx(tx);
        const block = sourceWriteBlock(map, gate.overlay, gate.vaultId, canonical, canonical);
        // A body preserved under a deleted overlay keeps its held entry (the
        // deletion decision owns it); other blocked writes drop the entry.
        if (block === "deleted-overlay") next = { ...entry, status: "held", heldReason: SOURCE_DELETED_OVERLAY_REASON };
        else if (block) next = null;
      }
    } else if (entry.recordType === "memory" || entry.recordType === "reflection") {
      const memory = (await tx.objectStore("memoryObjects").get(entry.recordId)) as MemoryObject | undefined;
      if (memoryBlocked(map, memory ?? { id: entry.recordId })) next = null;
      else if (memory && entry.status === "pending") {
        const block = await noteWriteBackBlockInTx(tx, memory);
        if (block) next = adjustEntryForNoteBlock(entry, block, entry.updatedAt);
      }
    } else if (entry.recordType === "conversation" && blockedByTombstone(map, "conversation", entry.recordId)) next = null;
    if (next) await tx.objectStore("vaultOutbox").put(next);
  } catch (e) { await abortAndSettleTransaction(tx, e); }
  await tx.done;
}

/** `status:"pending"`のentryだけを取得する（起動時reconcileが全record走査をしなくて済むための索引）。 */
export async function getPendingVaultOutboxEntries(): Promise<VaultOutboxEntry[]> {
  const db = await getDB();
  return db.getAllFromIndex("vaultOutbox", "by-status", "pending");
}

/** held entryの一覧（`by-status`インデックス。bootstrapの「ルール変更後の1回限りの再評価」専用）。 */
export async function getHeldVaultOutboxEntries(): Promise<VaultOutboxEntry[]> {
  const db = await getDB();
  return db.getAllFromIndex("vaultOutbox", "by-status", "held");
}

/**
 * 保存の進行状況（Outboxの全entryとsync ledger）を1つのreadonly transactionで読む。整合性確認（vaultConsistency.ts）が、
 * 走査の前後で保存処理が動いたか・その記録が保存待ちかを判定するためだけに使う。何も書かない。
 */
export async function readVaultSaveProgress(): Promise<import("./vaultConsistency").SaveProgress> {
  const db = await getDB();
  const tx = db.transaction(["vaultOutbox", "vaultSyncState", "settings"], "readonly");
  const [entries, keys, values, givenUpRaw, acceptedRaw] = await Promise.all([
    tx.objectStore("vaultOutbox").getAll(),
    tx.objectStore("vaultSyncState").getAllKeys(),
    tx.objectStore("vaultSyncState").getAll(),
    tx.objectStore("settings").get(GIVEN_UP_SAVE_KEY),
    tx.objectStore("settings").get(ACCEPTED_DIVERGENCE_KEY),
  ]);
  await tx.done;
  const ledger: Record<string, string> = {};
  keys.forEach((key, i) => { if (typeof values[i] === "string") ledger[String(key)] = values[i] as string; });
  return {
    outbox: (entries as VaultOutboxEntry[]).map((e) => ({ id: e.id, status: e.status, recordUpdatedAt: e.recordUpdatedAt, attempts: e.attempt?.count ?? 0, lastError: e.attempt?.lastError ?? null, updatedAt: e.updatedAt, heldReason: e.heldReason ?? null })),
    ledger,
    givenUpSaves: parseDivergence(givenUpRaw) ?? {},
    intentMarkersCorrupt: parseDivergence(givenUpRaw) === null || parseDivergence(acceptedRaw) === null,
  };
}

/** 同期台帳の全件（flushの「保存済みか」の判定を1回の読み取りで済ませる）。読むだけ。 */
export async function readVaultSyncLedger(): Promise<Map<string, string>> {
  const db = await getDB();
  const tx = db.transaction("vaultSyncState", "readonly");
  const store = tx.objectStore("vaultSyncState");
  const [keys, values] = await Promise.all([store.getAllKeys(), store.getAll()]);
  await tx.done;
  const ledger = new Map<string, string>();
  // 文字列でない値は「台帳なし」として落とさない：順序判定できない不正値として
  // 空文字で表し、flush側が書き直しを繰り返さず保留にできるようにする（残存判断点）。
  keys.forEach((key, i) => { ledger.set(String(key), typeof values[i] === "string" ? values[i] as string : ""); });
  return ledger;
}

const DONE_INTEGRITY_MARKER_KEY = "doneIntegrityVerified";
export async function getDoneIntegrityMarker(): Promise<unknown> {
  const db = await getDB();
  return db.get("settings", DONE_INTEGRITY_MARKER_KEY);
}
export async function setDoneIntegrityMarker(marker: { build: string; at: string; missing: number }): Promise<void> {
  const db = await getDB();
  await db.put("settings", JSON.stringify(marker), DONE_INTEGRITY_MARKER_KEY);
}

/**
 * 自動修復（保存先の汎用修復 段階3）の「もう一度保存する」。記録そのものは一切変えず、その記録の今の版をOutboxの保存待ち（pending）にするだけ
 * （以後は通常の保存処理が、通常どおりの確認をしてから保存先へ書く）。1つのtransactionで、次のどれかなら何も書かない：
 *   記録が無い（`record-missing`）／削除済み（`tombstoned`）／確認した版から変わった（`changed`：確認後に別タブ等で更新された）／
 *   本人がその版の保存をやめている（`save-given-up`。自動の再キューでは復活させない）／
 *   修復・Recoveryのjournalが進行中（例外）。既にその版で保存待ちなら何も書かない（`already-pending`）。同じ版で何度呼んでも結果は同じ（冪等）。
 * `explicitResume` は本人が明示的に「保存を再開する」を選んだ場合だけ（競合解消）：同じ tx で印を消してから保存待ちにする。
 */
export async function requeueRecordForVault(
  recordType: "conversation" | "memory" | "reflection" | "source", recordId: string, expectedUpdatedAt: string, now: string = new Date().toISOString(),
  options: { explicitResume?: boolean } = {}
): Promise<"queued" | "already-pending" | "record-missing" | "tombstoned" | "changed" | "held" | "save-given-up"> {
  const db = await getDB();
  const store = recordType === "conversation" ? "conversations" : recordType === "source" ? "sources" : "memoryObjects";
  const tx = db.transaction([store, "vaultOutbox", "settings", "sources", "memoryObjects", "vaultIdentity"], "readwrite");
  let result: "queued" | "already-pending" | "record-missing" | "tombstoned" | "changed" | "held" | "save-given-up" = "record-missing";
  try {
    await assertNoPendingRecoveryInTx(tx);
    const rec = (await tx.objectStore(store).get(recordId)) as { id: string; updatedAt: string; conversationId?: string | null } | undefined;
    const tombs = parseTombstoneMap(await tx.objectStore("settings").get(TOMBSTONES_KEY));
    const sourceBlock = rec && recordType === "source" ? await sourceWriteBlockInTx(tx, rec as unknown as Source, rec as unknown as Source) : null;
    const noteBlock = rec && (recordType === "memory" || recordType === "reflection") ? await noteWriteBackBlockInTx(tx, rec as unknown as MemoryObject) : null;
    if (!rec) result = "record-missing";
    else if (recordType === "conversation" ? blockedByTombstone(tombs, "conversation", recordId) : recordType === "source" ? sourceBlock !== null : memoryBlocked(tombs, rec as unknown as MemoryObject)) result = "tombstoned";
    else if (rec.updatedAt !== expectedUpdatedAt) result = "changed";
    else if (!options.explicitResume && await givenUpVersionInTx(tx, recordType, recordId, rec.updatedAt)) result = "save-given-up";
    else {
      const outbox = tx.objectStore("vaultOutbox");
      const id = vaultOutboxIdFor(recordType, recordId);
      if (options.explicitResume) {
        await deleteGivenUpSaveInTx(tx, vaultOutboxIdFor("memory", recordId));
        await deleteGivenUpSaveInTx(tx, vaultOutboxIdFor("reflection", recordId));
        await deleteGivenUpSaveInTx(tx, id);
      }
      const existing = (await outbox.get(id)) as VaultOutboxEntry | undefined;
      if (noteBlock) {
        const base = existing && existing.recordUpdatedAt === rec.updatedAt ? existing : buildOutboxEntryForUpdate(undefined, recordType, recordId, rec.updatedAt, now);
        await outbox.put(adjustEntryForNoteBlock({ ...base, status: "pending", heldReason: null }, noteBlock, now));
        result = "held";
      } else if (existing && existing.status === "pending" && existing.recordUpdatedAt === rec.updatedAt) {
        result = "already-pending";
      } else {
        const fresh = buildOutboxEntryForUpdate(undefined, recordType, recordId, rec.updatedAt, now);
        await outbox.put({ ...fresh, createdAt: existing?.createdAt ?? now });
        result = "queued";
      }
    }
  } catch (error) { await abortAndSettleTransaction(tx, error); }
  await tx.done;
  return result;
}

/** バックアップの対象にするIndexedDBのstore（`handles`は保存先フォルダのhandleで、JSONにできないため名前だけを残す）。 */
export const BACKUP_DEVICE_STORES = ["conversations", "memoryObjects", "sources", "vaultOutbox", "vaultSyncState", "vaultIdentity", "migrationJournal", "connectState", "settings"] as const;
export type BackupDeviceStore = (typeof BACKUP_DEVICE_STORES)[number];
/** Outboxの`recordType`→そのcanonical recordが入っているstore（保存待ちの記録が退避されたことの確認に使う） */
export const BACKUP_STORE_OF_RECORD_TYPE: Record<string, BackupDeviceStore> = { conversation: "conversations", memory: "memoryObjects", reflection: "memoryObjects", source: "sources" };
/** 認証情報（APIキー等）はバックアップに含めない。名前が認証情報らしいsettingsのキーも、念のため除く。 */
export function isCredentialSettingKey(key: unknown): boolean {
  return Object.values(API_KEY_STORAGE_KEY).includes(String(key)) || /api.?key|secret|token|password|credential/i.test(String(key));
}
export interface BackupDeviceSnapshot {
  stores: Record<BackupDeviceStore, { key: IDBValidKey; value: unknown }[]>;
  /** バックアップから除いた認証情報のキーの数（キー名も値も残さない） */
  excludedCredentialKeys: number;
  /** `handles`のキー（保存先フォルダのhandle自体はJSONにできないため、名前だけ） */
  handleKeys: string[];
}
/**
 * バックアップ用に、端末のデータ（会話・Memory・Source・Outbox・ledger・Vault identity・migration journal・settings）を
 * 1つのreadonly transactionで読む（同じ瞬間の一貫した内容。保存処理とは並行に動き、何も書かない・止めない）。認証情報は読み出した時点で除く。
 */
export async function readBackupDeviceSnapshot(): Promise<BackupDeviceSnapshot> {
  const db = await getDB();
  const tx = db.transaction([...BACKUP_DEVICE_STORES, "handles"], "readonly");
  const read = async (name: BackupDeviceStore | "handles") => {
    const store = tx.objectStore(name);
    const [keys, values] = await Promise.all([store.getAllKeys(), store.getAll()]);
    return keys.map((key, i) => ({ key, value: values[i] as unknown }));
  };
  const rows = await Promise.all([...BACKUP_DEVICE_STORES.map((name) => read(name)), tx.objectStore("handles").getAllKeys()]);
  await tx.done;
  const stores = {} as BackupDeviceSnapshot["stores"];
  BACKUP_DEVICE_STORES.forEach((name, i) => { stores[name] = rows[i] as { key: IDBValidKey; value: unknown }[]; });
  const excludedCredentialKeys = stores.settings.filter((row) => isCredentialSettingKey(row.key)).length;
  stores.settings = stores.settings.filter((row) => !isCredentialSettingKey(row.key));
  return { stores, excludedCredentialKeys, handleKeys: (rows[BACKUP_DEVICE_STORES.length] as IDBValidKey[]).map(String) };
}

/**
 * 「控えから戻す」（空の状態への取り込み）専用：バックアップの端末データを、対象store全体を
 * 1つのreadwrite transactionで置き換える。呼び出し側（vaultRestoreIntoEmpty.ts）が「この端末に
 * 記録が無いこと」とZIPの中身の検証を済ませていることが前提で、ここでは併合・照合はしない
 * （記録そのものは控えの時点のまま書き戻すだけ。Outbox・意思記録・削除記録・設定も同じ
 * transactionで揃って戻るため、途中状態は残らない）。
 * - 認証情報（APIキー等）と `preserveSettingKeys`（epoch等の端末固有の調整用キー）は、今の端末の
 *   値を残す。控え側に同名キーがあっても使わない（認証情報は控えに含まれないのが正常）。
 * - `dropSettingKeys` は控え側からも今の端末からも持ち込まない（旧端末の処理途中状態など）。
 * - `handles`（保存先フォルダのhandle）には触れない。
 */
export async function replaceBackupDeviceStores(
  stores: Record<BackupDeviceStore, { key: IDBValidKey; value: unknown }[]>,
  options: { preserveSettingKeys: readonly string[]; dropSettingKeys: readonly string[] }
): Promise<{ preservedCredentialKeys: number }> {
  const db = await getDB();
  const tx = db.transaction([...BACKUP_DEVICE_STORES], "readwrite");
  let preservedCredentialKeys = 0;
  try {
    const settings = tx.objectStore("settings");
    const [currentKeys, currentValues] = await Promise.all([settings.getAllKeys(), settings.getAll()]);
    const preserve = new Set(options.preserveSettingKeys);
    const drop = new Set(options.dropSettingKeys);
    const kept = currentKeys
      .map((key, i) => ({ key, value: currentValues[i] as unknown }))
      .filter((row) => isCredentialSettingKey(row.key) || preserve.has(String(row.key)));
    preservedCredentialKeys = kept.filter((row) => isCredentialSettingKey(row.key)).length;
    const keptKeys = new Set(kept.map((row) => String(row.key)));
    // keyPathを持つstoreは値の中のidがキーになる（明示キーを渡すと実ブラウザで例外になる）
    const keyPathStores = new Set<BackupDeviceStore>(["conversations", "memoryObjects", "sources", "vaultOutbox", "vaultIdentity", "migrationJournal"]);
    for (const name of BACKUP_DEVICE_STORES) {
      const store = tx.objectStore(name);
      for (const key of await store.getAllKeys()) await store.delete(key);
      for (const row of stores[name]) {
        if (name === "settings" && (isCredentialSettingKey(row.key) || drop.has(String(row.key)) || keptKeys.has(String(row.key)))) continue;
        if (keyPathStores.has(name)) await store.put(row.value as never);
        else await store.put(row.value as never, row.key as never);
      }
    }
    for (const row of kept) await settings.put(row.value as never, row.key as never);
  } catch (error) { await abortAndSettleTransaction(tx, error); }
  await tx.done;
  return { preservedCredentialKeys };
}

/**
 * Projectionの比較ルールのversionごとに「held outboxを再評価済みか」を記録する（settingsの1キー。DB schema変更なし）。
 * ルールが変わらない限り、heldは毎起動では再試行されない。
 */
const projectionHeldReevaluationKey = (ruleVersion: string) => `projectionHeldReevaluated:${ruleVersion}`;
export async function getProjectionHeldReevaluationMarker(ruleVersion: string): Promise<string | undefined> {
  const db = await getDB();
  const raw = await db.get("settings", projectionHeldReevaluationKey(ruleVersion));
  return typeof raw === "string" ? raw : undefined;
}
export async function setProjectionHeldReevaluationMarker(ruleVersion: string, at: string): Promise<void> {
  const db = await getDB();
  await db.put("settings", at, projectionHeldReevaluationKey(ruleVersion));
}

/**
 * Phase 3-7.1：`status:"done"`のentry一覧（done outbox integrity検証専用）。
 * `by-status`は同じ`status`フィールド上のindexのため、"pending"と同じくindexed
 * range query1回で済み、全件走査（`getAll`＋フィルタ）より軽量。
 */
export async function getDoneVaultOutboxEntries(): Promise<VaultOutboxEntry[]> {
  const db = await getDB();
  return db.getAllFromIndex("vaultOutbox", "by-status", "done");
}

export async function deleteVaultOutboxEntry(id: string): Promise<void> {
  const db = await getDB();
  await db.delete("vaultOutbox", id);
}

export async function getVaultIdentityRecord(): Promise<VaultIdentityRecord | undefined> {
  const db = await getDB();
  return db.get("vaultIdentity", VAULT_IDENTITY_RECORD_ID);
}

export async function putVaultIdentityRecord(record: VaultIdentityRecord): Promise<void> {
  const db = await getDB();
  await db.put("vaultIdentity", record);
}

export async function getMigrationJournalEntry(id: string): Promise<MigrationJournalEntry | undefined> {
  const db = await getDB();
  return db.get("migrationJournal", id);
}

export async function putMigrationJournalEntry(entry: MigrationJournalEntry): Promise<void> {
  const db = await getDB();
  await db.put("migrationJournal", entry);
}

export async function getPendingMigrationJournalEntries(): Promise<MigrationJournalEntry[]> {
  const db = await getDB();
  return db.getAllFromIndex("migrationJournal", "by-status", "pending");
}

/** canonical storeの名前と、そこに入るrecordの型を対応付ける（下の関数群の型安全のためだけに使う）。 */
interface CanonicalStoreValueMap {
  conversations: Conversation;
  memoryObjects: MemoryObject;
  sources: Source;
}

/**
 * 新保存基盤 Invariant 1・Invariant 2の実装本体：
 *   Invariant 1：canonical recordとoutbox enqueueは同一IndexedDB transaction。
 *   Invariant 2：canonical更新がcommitされたのにoutboxが存在しない状態を、
 *                通常write pathでは作れない。
 *
 * `addSourceIfAbsentAndMarkSynced`（上）・`putConversationAndMarkSynced`（下）と
 * 同じ、既存の「record本体と付随する台帳を同一transactionで書く」パターンを、
 * 通常の保存経路向けに一般化したものである。IndexedDBのtransactionはstore横断で
 * atomicなため、このtransactionが失敗すれば（例：vaultOutbox側のput失敗）、
 * canonical record側の書き込みも一切反映されない——「canonical recordだけ更新
 * できたがoutboxへの登録に失敗した」という中間状態は構造的に発生しない
 * （`vaultOutbox.test.ts`・`db.foundation.test.ts`のInvariant 1/2テスト参照）。
 *
 * `record.updatedAt`が既存outbox entryの`recordUpdatedAt`と異なる場合、
 * 既存entryの進捗（steps/status/attempt）に関わらず必ず新しいpending entryへ
 * 差し替える（`buildOutboxEntryForUpdate`参照）——「Vault projection不要な
 * canonical更新」という特殊状態を作らないため。
 */
async function putCanonicalRecordWithOutboxInternal<S extends keyof CanonicalStoreValueMap>(
  storeName: S,
  recordType: string,
  record: CanonicalStoreValueMap[S] & { id: string; updatedAt: string },
  now: string,
  /** checked INSIDE the transaction before anything is written (e.g. the tombstones); a throw writes nothing */
  guard?: (tx: { objectStore(name: string): any }) => Promise<CanonicalStoreValueMap[S] | void>,   // eslint-disable-line @typescript-eslint/no-explicit-any
  /** startup re-registration only: when the outbox entry is for this exact version AND the stored record is identical, nothing is written (the guard above still runs) */
  skipIfUnchanged = false
): Promise<VaultOutboxEntry> {
  const db = await getDB();
  const outboxId = vaultOutboxIdFor(recordType, record.id);
  const tx = db.transaction(guard ? [storeName, "vaultOutbox", "settings", "sources", "vaultIdentity"] : [storeName, "vaultOutbox"], "readwrite");
  let entry: VaultOutboxEntry;
  try {
    const replaced = guard ? await guard(tx) : undefined;
    if (replaced) record = replaced as typeof record;
    const outboxStore = tx.objectStore("vaultOutbox");
    const existing = await outboxStore.get(outboxId);
    if (storeName === "memoryObjects") assertMemoryLineage(await tx.objectStore(storeName).get(record.id) as MemoryObject | undefined, record as unknown as MemoryObject);
    // 本人が保存をやめた版と同一内容の再登録では、done の entry を pending へ戻さない
    // （警告の復活防止。内容が違う同一版は従来どおり pending にして表面化させる）。
    const givenUpSameVersion = guard !== undefined && existing?.status === "done"
      && await givenUpVersionInTx(tx, recordType, record.id, record.updatedAt);
    if ((skipIfUnchanged || givenUpSameVersion) && existing && existing.recordUpdatedAt === record.updatedAt
      && !(existing.status === "held" && (isNoteWriteBackHeldReason(existing.heldReason) || existing.heldReason === "source-tombstoned"))) {
      const stored = await tx.objectStore(storeName).get(record.id);
      if (stored !== undefined && JSON.stringify(stored) === JSON.stringify(record)) { entry = existing; await tx.done; return entry; }
    }
    entry = buildOutboxEntryForUpdate(existing, recordType, record.id, record.updatedAt, now);
    if (storeName === "memoryObjects") {
      // canonical saving is never stopped; only the Vault write-back is held
      // while the note-derived Memory is suspended / its Source unconfirmed.
      entry = adjustEntryForNoteBlock(entry, await noteWriteBackBlockInTx(tx, record as unknown as MemoryObject), now);
    }
    if (storeName === "sources" && guard && !isNoteDeletionMarker(record as unknown as Source)) {
      // A body kept on this device under a deleted overlay (unit 4-4) is saved
      // locally only: its projection stays held until the deletion decision.
      const gate = await readNoteGateInTx(tx);
      if (gate.overlay && applicableOverlayEntry(gate.overlay, gate.vaultId, record.id)?.kind === "deleted") {
        entry = { ...entry, status: "held", heldReason: SOURCE_DELETED_OVERLAY_REASON, updatedAt: now };
      }
    }
    await Promise.all([tx.objectStore(storeName).put(record), outboxStore.put(entry)]);
  } catch (error) {
    await abortAndSettleTransaction(tx, error);
  }
  await tx.done;
  return entry!;
}

export async function putConversationWithOutbox(
  conversation: Conversation,
  now: string = new Date().toISOString(),
  skipIfUnchanged = false,
  options: { noteMaterialIds?: readonly string[] } = {},
): Promise<VaultOutboxEntry> {
  // a conversation the user deleted is never recreated by a stale chat tab / an in-flight request (the check runs inside the same transaction)
  return putCanonicalRecordWithOutboxInternal("conversations", "conversation", conversation, now, async (tx) => {
    const tombs = parseTombstoneMap(await tx.objectStore("settings").get(TOMBSTONES_KEY));
    if (blockedByTombstone(tombs, "conversation", conversation.id)) throw new TombstonedRecordError("conversation", conversation.id);
    // Unit 4-5: an AI reply generated from note-derived material that was
    // invalidated while it was being produced is never saved as a formal
    // record. The check runs inside this save transaction (sources + settings
    // are already in scope), so no race window remains between check and write.
    const invalidated = await invalidatedNoteMaterialInTx(tx, options.noteMaterialIds ?? [], tombs);
    if (invalidated.length > 0) throw new NoteMaterialInvalidatedError(invalidated);
    if (conversation.realtimeDiary && !conversation.endedAt) assertOpenRealtimeDiarySave((await tx.objectStore("conversations").get(conversation.id)) as Conversation | undefined, conversation);
    return withoutDeletedMemoryRefs(conversation, tombs);
  }, skipIfUnchanged);
}

/** Why a realtime diary text was not added: the stored record is gone, is not a finished realtime diary, or already has its text (kept; no regeneration). */
export class RealtimeDiaryTextNotAddedError extends Error {
  constructor(readonly reason: "missing" | "not-ended" | "already" | "words-changed") { super(`realtime-diary-text-${reason}`); this.name = "RealtimeDiaryTextNotAddedError"; }
}

/**
 * Realtime diary: adds the diary text to the conversation AS STORED (read inside the same transaction), with its Outbox entry. Only the diary text (and a title when there is none) changes:
 * the words, the Capture result and anything another writer set stay as stored. A text already there is never replaced. A deleted conversation is not recreated.
 * `from` is the words the text was written from: when the stored words are no longer those (an edit taken in meanwhile), nothing is added.
 */
export async function addRealtimeDiaryTextWithOutbox(id: string, diary: { text: string; aiProvider: string; title?: string }, from: Conversation["turns"], now: string = new Date().toISOString()): Promise<Conversation> {
  let saved: Conversation | undefined;
  const placeholder = { id, updatedAt: now } as Conversation;
  await putCanonicalRecordWithOutboxInternal("conversations", "conversation", placeholder, now, async (tx) => {
    const tombs = parseTombstoneMap(await tx.objectStore("settings").get(TOMBSTONES_KEY));
    if (blockedByTombstone(tombs, "conversation", id)) throw new TombstonedRecordError("conversation", id);
    const stored = (await tx.objectStore("conversations").get(id)) as Conversation | undefined;
    if (!stored) throw new RealtimeDiaryTextNotAddedError("missing");
    if (!stored.realtimeDiary || !stored.endedAt) throw new RealtimeDiaryTextNotAddedError("not-ended");
    if (stored.realtimeDiary.text) throw new RealtimeDiaryTextNotAddedError("already");
    // 本文はAIへ送った言葉から書かれている。その間に言葉が変わっていたら（外部の編集の取り込みなど）、古い言葉の本文を付けない
    if (stored.turns.length !== from.length || stored.turns.some((t, i) => t.role !== from[i].role || t.content !== from[i].content)) throw new RealtimeDiaryTextNotAddedError("words-changed");
    saved = withoutDeletedMemoryRefs({
      ...stored,
      title: stored.title || diary.title || undefined,
      realtimeDiary: { ...stored.realtimeDiary, text: diary.text, writtenAt: now, aiProvider: diary.aiProvider },
      updatedAt: now,
    }, tombs);
    return saved;
  });
  return saved!;
}

/**
 * Realtime diary: ends it (sets `endedAt`) on the record AS STORED, read inside the same transaction, with its Outbox entry. Already ended (another tab or device finished it):
 * nothing is written and the stored record is returned, so a screen's older copy never takes back its text, its Capture result or its Memory references.
 * The screen's copy is used only for words the store does not have yet (a turn's own save still on its way); what Capture or the diary text set on the stored record stays.
 */
class RealtimeDiaryAlreadyEndedError extends Error {
  constructor() { super("realtime-diary-already-ended"); this.name = "RealtimeDiaryAlreadyEndedError"; }
}
export async function endRealtimeDiaryWithOutbox(snapshot: Conversation, now: string = new Date().toISOString()): Promise<Conversation> {
  let result: Conversation | undefined;
  try {
    await putCanonicalRecordWithOutboxInternal("conversations", "conversation", { ...snapshot, updatedAt: now }, now, async (tx) => {
      const tombs = parseTombstoneMap(await tx.objectStore("settings").get(TOMBSTONES_KEY));
      if (blockedByTombstone(tombs, "conversation", snapshot.id)) throw new TombstonedRecordError("conversation", snapshot.id);
      const stored = (await tx.objectStore("conversations").get(snapshot.id)) as Conversation | undefined;
      if (stored?.endedAt) { result = stored; throw new RealtimeDiaryAlreadyEndedError(); }
      const base: Conversation = stored && stored.turns.length >= snapshot.turns.length
        ? stored
        : { ...snapshot, status: stored?.status ?? snapshot.status, memoryObjectIds: stored?.memoryObjectIds ?? snapshot.memoryObjectIds, realtimeDiary: stored?.realtimeDiary ?? snapshot.realtimeDiary, title: stored?.title ?? snapshot.title };
      result = withoutDeletedMemoryRefs({ ...base, endedAt: now, updatedAt: now }, tombs);
      return result;
    });
  } catch (error) {
    if (!(error instanceof RealtimeDiaryAlreadyEndedError)) throw error;
  }
  return result!;
}

/** The device record moved on since the user chose the Vault version (another tab saved): nothing is written. */
export class VaultVersionChangedError extends Error {
  constructor() { super("vault-version-changed"); this.name = "VaultVersionChangedError"; }
}

/**
 * The user chose the Vault version of a conflicting record (vaultConflictResolution.ts, after the two versions were kept and backed up). Writes the record and its Outbox entry in one
 * transaction, only if the stored record is still exactly the version the user saw; a tombstone or a pending recovery refuses it like any other write. Returns the record as stored.
 */
export async function adoptVaultVersionWithOutbox<T extends Conversation | MemoryObject | Source>(recordType: "conversation" | "memory" | "reflection" | "source", record: T, expectedUpdatedAt: string, now: string = new Date().toISOString()): Promise<T> {
  const storeName = recordType === "conversation" ? "conversations" : recordType === "source" ? "sources" : "memoryObjects";
  let stored = record;
  await putCanonicalRecordWithOutboxInternal(storeName as "memoryObjects", recordType, record as never, now, (async (tx: Parameters<typeof assertNoPendingRecoveryInTx>[0]) => {
    await assertNoPendingRecoveryInTx(tx);
    const current = (await tx.objectStore(storeName).get(record.id)) as { updatedAt: string } | undefined;
    if (!current || current.updatedAt !== expectedUpdatedAt) throw new VaultVersionChangedError();
    const tombs = parseTombstoneMap(await tx.objectStore("settings").get(TOMBSTONES_KEY));
    if (recordType === "conversation") {
      if (blockedByTombstone(tombs, "conversation", record.id)) throw new TombstonedRecordError("conversation", record.id);
      stored = ((withoutDeletedMemoryRefs(record as Conversation, tombs) as T | undefined) ?? record);
    } else if (recordType === "source") {
      const gate = await readNoteGateInTx(tx);
      const block = sourceWriteBlock(tombs, gate.overlay, gate.vaultId, record as Source, current as unknown as Source);
      if (block) throwSourceWriteBlock(block, record.id);
    } else {
      if (memoryBlocked(tombs, record as MemoryObject)) throw new TombstonedRecordError("memory", record.id);
      stored = ((await withoutDeletedLinksInTx(tx, record as MemoryObject, tombs, now)) as T | undefined) ?? record;
    }
    return stored;
  }) as never);
  return stored;
}

/** `recordType`は既定で`"memory"`（normal Memory）。Reflectionを書く場合は`"reflection"`を渡す。 */
/**
 * The write API for Memories PRODUCED BY A CAPTURE. The conversation that produced the content is passed independently of the record: the record's own
 * `conversationId` can be copied from a stored Memory (the 2026 bug spread a stored Memory of conversation A and replaced its content with text derived
 * from conversation B, so the copied lineage still said A). Content produced by B can only be saved under B's lineage, and the stored Memory (if any)
 * must be B's own - otherwise nothing is written (the transaction, including the Outbox entry, is rolled back).
 */
export async function putCapturedMemoryWithOutbox(
  memoryObject: MemoryObject,
  producedByConversationId: string,
  recordType: "memory" | "reflection" = "memory",
  now: string = new Date().toISOString(),
  skipIfUnchanged = false
): Promise<VaultOutboxEntry> {
  if (!producedByConversationId || memoryObject.conversationId !== producedByConversationId) throw new MemoryLineageViolationError(memoryObject.id);
  return putCanonicalRecordWithOutboxInternal("memoryObjects", recordType, memoryObject, now, async (tx) => {
    const tombstones = parseTombstoneMap(await tx.objectStore("settings").get(TOMBSTONES_KEY));
    // neither the producing conversation nor the Memory id may be a record the user deleted
    if (blockedByTombstone(tombstones, "conversation", producedByConversationId)) throw new TombstonedRecordError("conversation", producedByConversationId);
    if (memoryBlocked(tombstones, memoryObject)) throw new TombstonedRecordError("memory", memoryObject.id);
    // a Capture that read this Memory before the AI call must not bring back a link to a Memory the user deleted while it was running
    return withoutDeletedLinksInTx(tx, memoryObject, tombstones, now);
  });
}

export type CaptureCommitResult =
  | { outcome: "committed"; conversation: Conversation; memories: MemoryObject[] }
  | { outcome: "already-captured" | "conversation-changed" | "related-invalidated" };

/**
 * The result of a Capture is saved whole or not at all: the conversation's status, its Memories and their Outbox entries, in one transaction. A stop or a failed write leaves
 * the conversation as it was, ready for another try; it can never be `captured` without its Memories, or have Memories while still open for another Capture.
 * Read again inside the transaction: a conversation another tab finished is left alone, and so is one whose words changed after the AI call (more turns, or a Vault version the user adopted),
 * because the result does not cover them. With `onlyIfNoMemory` (the automatic run), so is one that has come to have a Memory. `snapshotUpdatedAt` is the version Capture read: fewer stored turns are accepted only when the stored record is not newer than that (a turn's own save still on its way).
 */
export async function commitCaptureResult(
  conversation: Conversation,
  memories: { memory: MemoryObject; recordType: "memory" | "reflection" }[],
  snapshotUpdatedAt: string,
  now: string = new Date().toISOString(),
  options: { onlyIfNoMemory?: boolean; relatedNoteCandidateIds?: readonly string[] } = {},
): Promise<CaptureCommitResult> {
  const db = await getDB();
  // "sources" + "vaultIdentity" join the transaction for the unit 4-5 related-
  // candidate landing check (overlay included), so the check and the write are atomic.
  const tx = db.transaction(["conversations", "memoryObjects", "vaultOutbox", "settings", "sources", "vaultIdentity"], "readwrite");
  let result: CaptureCommitResult;
  try {
    const tombs = parseTombstoneMap(await tx.objectStore("settings").get(TOMBSTONES_KEY));
    if (blockedByTombstone(tombs, "conversation", conversation.id)) throw new TombstonedRecordError("conversation", conversation.id);
    const conversations = tx.objectStore("conversations");
    const stored = await conversations.get(conversation.id);
    if (stored?.status === "captured") result = { outcome: "already-captured" };
    else if (stored && (
      stored.turns.length > conversation.turns.length
      || stored.turns.some((turn, i) => turn.role !== conversation.turns[i].role || turn.content !== conversation.turns[i].content)
      || (stored.turns.length < conversation.turns.length && stored.updatedAt > snapshotUpdatedAt)
    )) result = { outcome: "conversation-changed" };
    // the automatic run started from a conversation with no Memory: one, or a reference to one, that came back during the AI call (a Vault restore or sync) means the result would be a duplicate
    else if (options.onlyIfNoMemory && ((stored?.memoryObjectIds?.length ?? 0) > 0 || (await tx.objectStore("memoryObjects").getAll()).some((m) => m.conversationId === conversation.id))) result = { outcome: "conversation-changed" };
    // Unit 4-5 (owner decision 6): a note-derived related candidate sent to the
    // AI was invalidated while Capture was running. The whole result does not
    // land (no partial removal: the old summary may have shaped new Memories,
    // topic inheritance and premise/person/topic formation). The conversation
    // stays uncaptured, so it is a retry target under the existing policy.
    else if ((await invalidatedNoteMaterialInTx(tx, options.relatedNoteCandidateIds ?? [], tombs)).length > 0) result = { outcome: "related-invalidated" };
    else {
      const outbox = tx.objectStore("vaultOutbox");
      const store = tx.objectStore("memoryObjects");
      const saved: MemoryObject[] = [];
      for (const { memory, recordType } of memories) {
        if (memory.conversationId !== conversation.id) throw new MemoryLineageViolationError(memory.id);
        if (memoryBlocked(tombs, memory)) continue;
        assertMemoryLineage(await store.get(memory.id), memory);
        const record = (await withoutDeletedLinksInTx(tx, memory, tombs, now)) ?? memory;
        const id = vaultOutboxIdFor(recordType, record.id);
        await Promise.all([store.put(record), outbox.put(buildOutboxEntryForUpdate(await outbox.get(id), recordType, record.id, record.updatedAt, now))]);
        saved.push(record);
      }
      const savedIds = new Set(saved.map((m) => m.id));
      const requested = new Set(memories.map((m) => m.memory.id));
      const memoryObjectIds = conversation.memoryObjectIds.filter((id) => !requested.has(id) || savedIds.has(id));
      // the same turns: only what Capture decides changes, so a field another writer set on the stored record stays. Fewer stored turns: a turn's own save is still on its way.
      const base = stored && stored.turns.length === conversation.turns.length ? stored : conversation;
      const next = withoutDeletedMemoryRefs({ ...base, status: conversation.status, memoryObjectIds, updatedAt: conversation.updatedAt }, tombs);
      const id = vaultOutboxIdFor("conversation", next.id);
      await Promise.all([conversations.put(next), outbox.put(buildOutboxEntryForUpdate(await outbox.get(id), "conversation", next.id, next.updatedAt, now))]);
      result = { outcome: "committed", conversation: next, memories: saved };
    }
  } catch (error) {
    await abortAndSettleTransaction(tx, error);
  }
  await tx.done;
  return result!;
}

export type NoteCaptureCommitResult =
  | { outcome: "committed"; source: Source; memories: MemoryObject[] }
  | { outcome: "already-captured" | "source-changed" | "source-missing" | "related-invalidated" };

/**
 * The result of a note Capture （書き留める, entry redesign unit 3) is saved whole or not at all:
 * the new Memories, their Outbox entries, and the Source's Capture state (capturedHash +
 * currentMemoryIds, the positive set) in one transaction. Read again inside the transaction:
 * a note another tab already captured for this exact body is left alone (`already-captured`,
 * the double-landing guard), and so is one whose body changed after the AI call
 * (`source-changed` — the result does not cover the current words; the old generation stays
 * suspended by the positive set until a Capture of the current body lands). A tombstoned
 * Source throws, so a Capture in flight during deletion never resurrects it.
 * The previous generation is NOT physically deleted here: it falls out of the positive set
 * and is suspended from every use path, and the superseded ids are recorded in the cleanup
 * worklist in this same transaction (unit 4-3; noteCleanup.ts removes them only after the
 * new generation is safely projected).
 * `snapshot` is the Source version Capture read; only its id and content are compared.
 */
export async function commitNoteCaptureResult(
  snapshot: Source,
  memories: MemoryObject[],
  now: string = new Date().toISOString(),
  options: { relatedNoteCandidateIds?: readonly string[]; allowRecapture?: boolean } = {},
): Promise<NoteCaptureCommitResult> {
  const db = await getDB();
  const tx = db.transaction(["sources", "memoryObjects", "vaultOutbox", "settings", "vaultIdentity"], "readwrite");
  let result: NoteCaptureCommitResult;
  try {
    const tombs = parseTombstoneMap(await tx.objectStore("settings").get(TOMBSTONES_KEY));
    if (blockedByTombstone(tombs, "source", snapshot.id)) throw new TombstonedRecordError("source", snapshot.id);
    const sources = tx.objectStore("sources");
    const stored = (await sources.get(snapshot.id)) as Source | undefined;
    const gate = await readNoteGateInTx(tx);
    if (stored && isNoteDeletionMarker(stored)) throw new TombstonedRecordError("source", snapshot.id);
    if (gate.overlay === null) throw new NoteOverlayCorruptError();
    if (applicableOverlayEntry(gate.overlay, gate.vaultId, snapshot.id)?.kind === "deleted") throw new TombstonedRecordError("source", snapshot.id);
    if (!stored || !isNoteSource(stored)) result = { outcome: "source-missing" };
    // 「記憶する」が生成中にオフへ切り替わっていたら着地させない（意思表示を
    // 後から覆さない）。本文は未捕捉のまま残り、オンへ戻した時点で再形成できる。
    else if (!isNoteMemorizeEnabled(stored)) result = { outcome: "source-changed" };
    else if (stored.content !== snapshot.content) result = { outcome: "source-changed" };
    else {
      const state = readNoteCaptureState(stored);
      const hash = noteContentHash(stored.content);
      // allowRecapture: 日付表現があるのに eventTime 無しで着地した本文の再形成だけが使う
      // （noteCapture.ts が判定する）。通常の二重着地防止は従来どおり。
      if (state?.capturedHash === hash && !options.allowRecapture) result = { outcome: "already-captured" };
      // Unit 4-5 (owner decision 6): same related-candidate landing check as the
      // conversation Capture. The note itself is unchanged and stays uncaptured,
      // so the existing manual-retry path applies (no automatic re-extraction).
      else if ((await invalidatedNoteMaterialInTx(tx, options.relatedNoteCandidateIds ?? [], tombs)).length > 0) result = { outcome: "related-invalidated" };
      else {
        const outbox = tx.objectStore("vaultOutbox");
        const store = tx.objectStore("memoryObjects");
        const saved: MemoryObject[] = [];
        const records: MemoryObject[] = [];
        for (const memory of memories) {
          // lineage: a note Capture may only save Memories of this note, explicitly marked as note-derived
          if (memory.sourceId !== snapshot.id || memory.conversationId || memory.metadata?.sourceType !== "note") throw new MemoryLineageViolationError(memory.id);
          if (memoryBlocked(tombs, memory)) continue;
          const existing = (await store.get(memory.id)) as MemoryObject | undefined;
          if (existing && existing.sourceId !== memory.sourceId) throw new MemoryLineageViolationError(memory.id);
          records.push((await withoutDeletedLinksInTx(tx, memory, tombs, now)) ?? memory);
        }
        // the Capture state is a new version of the Source (successor judgement needs a strictly later updatedAt)
        const next = { ...withNoteCaptureState(stored, { capturedHash: hash, currentMemoryIds: records.map((m) => m.id) }), updatedAt: strictlyLaterInstant(stored.updatedAt, now) };
        // write-back gate for the new generation: held while the Source state is
        // unconfirmed or a superseded overlay subtracts these ids (Capture landing
        // alone never releases the overlay).
        const usable = usableNoteMemoryIds([next], gate.overlay);
        const confirmed = isNoteSourceConfirmed(gate.confirmed, gate.vaultId, gate.epoch, next.id);
        for (const record of records) {
          const id = vaultOutboxIdFor("memory", record.id);
          const entry = adjustEntryForNoteBlock(
            buildOutboxEntryForUpdate(await outbox.get(id), "memory", record.id, record.updatedAt, now),
            noteMemoryWriteBackBlock(record, usable, confirmed), now);
          await Promise.all([store.put(record), outbox.put(entry)]);
          saved.push(record);
        }
        const id = vaultOutboxIdFor("source", next.id);
        await Promise.all([sources.put(next), outbox.put(buildOutboxEntryForUpdate(await outbox.get(id), "source", next.id, next.updatedAt, now))]);
        // Unit 4-3: record the superseded generation for physical cleanup in the
        // SAME transaction (a normal zero-Memory Capture counts too; all-dropped /
        // failed Captures never land, so they never add an entry). Only ids that
        // were the previous current set are recorded — unknown generations are
        // never cleanup targets. A corrupt worklist is left untouched: landing
        // still succeeds and the old generation stays suspended (retention first).
        const newIds = new Set(records.map((m) => m.id));
        const supersededIds = (state?.currentMemoryIds ?? []).filter((oldId) => !newIds.has(oldId));
        if (supersededIds.length > 0) {
          const settings = tx.objectStore("settings");
          const worklist = parseNoteCleanupWorklist(await settings.get(NOTE_CLEANUP_WORKLIST_KEY));
          if (worklist) {
            const nextWorklist = appendNoteCleanupEntry(worklist, {
              sourceId: next.id, capturedHash: hash, supersededIds, landedAt: now,
            });
            if (nextWorklist.length !== worklist.length) {
              await settings.put(serializeNoteCleanupWorklist(nextWorklist), NOTE_CLEANUP_WORKLIST_KEY);
            }
          }
        }
        result = { outcome: "committed", source: next, memories: saved };
      }
    }
  } catch (error) {
    await abortAndSettleTransaction(tx, error);
  }
  await tx.done;
  return result!;
}

export type SetNoteMemorizeResult =
  | { outcome: "updated"; source: Source; supersededIds: string[] }
  | { outcome: "unchanged"; source: Source }
  | { outcome: "refused"; reason: string };

/**
 * 「記憶する」スイッチの切り替え（2026-12-16 実機確認で決定）。
 *
 * オフへ切り替える場合：設定を Source へ永続化し、現行集合を空にして
 * 由来 Memory を即座に利用停止する。旧現行集合は旧世代掃除の worklist へ
 * 同じトランザクションで記録し、物理掃除は既存の安全機構（noteCleanup）に
 * 委ねる（担保できない間は利用停止保持）。capturedHash は現在本文の
 * ハッシュに揃える——「この本文は意図的に記憶しない」状態として確定させ、
 * 掃除ゲート（捕捉済み本文・現行集合外）を満たすためであり、本文を
 * AI へ送ったという意味ではない。
 *
 * オンへ戻す場合：設定を落とし、capturedHash を外して未捕捉に戻す。
 * 呼び出し側がその時点で Capture を要求する。現行集合はそのまま残し、
 * 次の着地で世代交代として掃除記録される。
 *
 * 削除マーカー・削除overlay・overlay破損・tombstone のあるメモでは
 * 切り替えない（削除意思の伝播を邪魔しない）。
 *
 * expectedContent を渡した場合は、保存済み本文がそれと一致するときだけ
 * 切り替える（PR #128 Codex P1）。編集画面が古い本文を表示したまま切替結果を
 * 保存基準に採用すると、閉じるときに古い本文で別タブの変更を競合なしに
 * 上書きしてしまうため、版チェックはこのトランザクション内で行う。
 */
export async function setNoteMemorize(
  sourceId: string,
  enabled: boolean,
  now: string = new Date().toISOString(),
  expectedContent?: string,
): Promise<SetNoteMemorizeResult> {
  const db = await getDB();
  const tx = db.transaction(["sources", "vaultOutbox", "settings", "vaultIdentity"], "readwrite");
  let result: SetNoteMemorizeResult = { outcome: "refused", reason: "source-missing" };
  try {
    const tombs = parseTombstoneMap(await tx.objectStore("settings").get(TOMBSTONES_KEY));
    if (blockedByTombstone(tombs, "source", sourceId)) throw new TombstonedRecordError("source", sourceId);
    const sources = tx.objectStore("sources");
    const stored = (await sources.get(sourceId)) as Source | undefined;
    const gate = await readNoteGateInTx(tx);
    if (!stored || !isNoteSource(stored)) result = { outcome: "refused", reason: "source-missing" };
    else if (isNoteDeletionMarker(stored)) result = { outcome: "refused", reason: "source-marker" };
    else if (gate.overlay === null) result = { outcome: "refused", reason: "overlay-corrupt" };
    else if (applicableOverlayEntry(gate.overlay, gate.vaultId, sourceId)?.kind === "deleted") {
      result = { outcome: "refused", reason: "deleted-overlay" };
    } else if (expectedContent !== undefined && stored.content !== expectedContent) {
      result = { outcome: "refused", reason: "version-conflict" };
    } else if (isNoteMemorizeEnabled(stored) === enabled) {
      result = { outcome: "unchanged", source: stored };
    } else {
      const state = readNoteCaptureState(stored);
      const hash = noteContentHash(stored.content);
      let next: Source;
      let supersededIds: string[] = [];
      if (!enabled) {
        supersededIds = [...(state?.currentMemoryIds ?? [])];
        next = withNoteMemorize(withNoteCaptureState(stored, { capturedHash: hash, currentMemoryIds: [] }), false);
        if (supersededIds.length > 0) {
          const settings = tx.objectStore("settings");
          const worklist = parseNoteCleanupWorklist(await settings.get(NOTE_CLEANUP_WORKLIST_KEY));
          if (worklist) {
            const nextWorklist = appendNoteCleanupEntry(worklist, {
              sourceId, capturedHash: hash, supersededIds, landedAt: now,
            });
            if (nextWorklist.length !== worklist.length) {
              await settings.put(serializeNoteCleanupWorklist(nextWorklist), NOTE_CLEANUP_WORKLIST_KEY);
            }
          }
        }
      } else {
        next = withNoteMemorize(
          withNoteCaptureState(stored, { currentMemoryIds: [...(state?.currentMemoryIds ?? [])] }),
          true,
        );
      }
      next = { ...next, updatedAt: strictlyLaterInstant(stored.updatedAt, now) };
      const outbox = tx.objectStore("vaultOutbox");
      const id = vaultOutboxIdFor("source", next.id);
      await Promise.all([
        sources.put(next),
        outbox.put(buildOutboxEntryForUpdate(await outbox.get(id), "source", next.id, next.updatedAt, now)),
      ]);
      result = { outcome: "updated", source: next, supersededIds };
    }
  } catch (error) {
    await abortAndSettleTransaction(tx, error);
  }
  await tx.done;
  return result;
}

/**
 * A write by the app of a Memory snapshot taken earlier (another tab, a long-running migration, a Capture waiting for the AI) must not bring back a link to a Memory
 * the user deleted meanwhile: the link is dropped, as a NEW version later than both the snapshot and what is stored now, so the corrected record is what the Vault
 * receives. Runs inside the writer's transaction. Returns the record to store, or undefined when nothing has to change. Content and other links are kept.
 */
async function withoutDeletedLinksInTx(tx: { objectStore(name: string): any }, memoryObject: MemoryObject, tombs: TombstoneMap | null, now: string): Promise<MemoryObject | undefined> {   // eslint-disable-line @typescript-eslint/no-explicit-any
  if (!tombs) return undefined;
  const kept = (memoryObject.links ?? []).filter((l) => {
    const otherId = l.sourceId === memoryObject.id ? l.targetId : l.sourceId;
    return otherId === memoryObject.id || !tombs[tombstoneId("memory", otherId)];
  });
  if (kept.length === (memoryObject.links ?? []).length) return undefined;
  const stored = (await tx.objectStore("memoryObjects").get(memoryObject.id)) as MemoryObject | undefined;
  const base = stored && Date.parse(stored.updatedAt) > Date.parse(memoryObject.updatedAt) ? stored.updatedAt : memoryObject.updatedAt;
  const at = strictlyLaterInstant(base, now);
  return { ...memoryObject, links: kept, updatedAt: at, metadata: { ...memoryObject.metadata, updatedAt: at } };
}

export async function putMemoryObjectWithOutbox(
  memoryObject: MemoryObject,
  recordType: "memory" | "reflection" = "memory",
  now: string = new Date().toISOString(),
  skipIfUnchanged = false
): Promise<VaultOutboxEntry> {
  return putCanonicalRecordWithOutboxInternal("memoryObjects", recordType, memoryObject, now, async (tx) => {
    const tombs = parseTombstoneMap(await tx.objectStore("settings").get(TOMBSTONES_KEY));
    if (memoryBlocked(tombs, memoryObject)) throw new TombstonedRecordError("memory", memoryObject.id);
    return withoutDeletedLinksInTx(tx, memoryObject, tombs, now);
  }, skipIfUnchanged);
}

/**
 * READ ONLY (one transaction for the whole batch). The startup re-registration (`put*WithOutbox(..., skipIfUnchanged)`) opens one read-write transaction per record even when
 * it ends up writing nothing. This answers, for a whole list at once, which records would end up writing NOTHING: the outbox entry is for exactly this version, the stored
 * record is identical, no tombstone blocks it, and the deleted-reference / deleted-link guard would not change it. Everything else (changed, new, blocked, lineage problem, any
 * doubt) is NOT in the returned set and goes through the normal read-write path unchanged. A record that changes right after this check is simply written by the normal path
 * that changed it (every change goes through its own put-with-outbox).
 */
export async function findUnchangedRegistrations(kind: "conversation" | "memory" | "reflection" | "source", records: Array<Conversation | MemoryObject | Source>): Promise<Set<string>> {
  const unchanged: string[] = [];
  if (records.length === 0) return new Set();
  const storeName = kind === "conversation" ? "conversations" : kind === "source" ? "sources" : "memoryObjects";
  const db = await getDB();
  const tx = db.transaction([storeName, "vaultOutbox", "settings", "vaultIdentity"], "readonly");
  const tombs = parseTombstoneMap(await tx.objectStore("settings").get(TOMBSTONES_KEY));
  const gate = await readNoteGateInTx(tx);
  const [storedAll, outboxAll] = await Promise.all([
    tx.objectStore(storeName).getAll() as Promise<Array<{ id: string }>>,
    tx.objectStore("vaultOutbox").getAll() as Promise<VaultOutboxEntry[]>,
  ]);
  await tx.done;
  const stored = new Map(storedAll.map((r) => [r.id, r]));
  const outbox = new Map(outboxAll.map((e) => [e.id, e]));
  for (const record of records) {
    try {
      const entry = outbox.get(vaultOutboxIdFor(kind, record.id));
      const current = stored.get(record.id);
      if (!entry || !current || entry.recordUpdatedAt !== record.updatedAt) continue;
      // a note-held / source-tombstoned held entry may have become writable: re-register through the normal path
      if (entry.status === "held" && (isNoteWriteBackHeldReason(entry.heldReason) || entry.heldReason === "source-tombstoned")) continue;
      if (kind === "conversation") {
        if (blockedByTombstone(tombs, "conversation", record.id)) continue;
        if (withoutDeletedMemoryRefs(record as Conversation, tombs) !== record) continue;
      } else if (kind === "source") {
        if (sourceWriteBlock(tombs, gate.overlay, gate.vaultId, record as Source, current as Source)) continue;
      } else if (kind === "memory" || kind === "reflection") {
        if (memoryBlocked(tombs, record as MemoryObject)) continue;
        // the link guard returns the record itself ("nothing to remove") only when none of its links points at a deleted Memory
        if (tombs && ((record as MemoryObject).links ?? []).some((l) => {
          const otherId = l.sourceId === record.id ? l.targetId : l.sourceId;
          return otherId !== record.id && !!tombs[tombstoneId("memory", otherId)];
        })) continue;
      }
      if (JSON.stringify(current) !== JSON.stringify(record)) continue;
      unchanged.push(record.id);
    } catch { /* any doubt: the normal path decides */ }
  }
  return new Set(unchanged);
}

export async function putSourceWithOutbox(source: Source, now: string = new Date().toISOString(), skipIfUnchanged = false): Promise<VaultOutboxEntry> {
  // a Source the user deleted is never recreated by a stale screen / a delayed autosave (the check runs inside the same transaction)
  return putCanonicalRecordWithOutboxInternal("sources", "source", source, now, async (tx) => {
    const stored = (await tx.objectStore("sources").get(source.id)) as Source | undefined;
    await assertSourceWriteAllowedInTx(tx, source, stored);
  }, skipIfUnchanged);
}

/** The stored Source is no longer the version an editor started from (another tab/screen saved first). Nothing was written. */
export class SourceVersionConflictError extends Error {
  constructor(public readonly recordId: string) { super("source-version-conflict"); this.name = "SourceVersionConflictError"; }
}

/**
 * Editor save with an optimistic-concurrency check, inside the same transaction as the
 * canonical + outbox write: the stored record must still be exactly `expected`
 * (`null` = a brand-new record that must not exist yet). If another tab saved the same
 * Source meanwhile, this throws SourceVersionConflictError and writes nothing — the
 * earlier save is never silently overwritten by a stale editor (which would otherwise
 * also win Vault projection as a legitimate successor via its newer updatedAt).
 * The whole record is compared, not just updatedAt: a same-timestamp external change,
 * or a Capture-state update in sourceDetail, must not be clobbered either.
 */
export async function putSourceWithOutboxIfCurrent(source: Source, expected: Source | null, now: string = new Date().toISOString()): Promise<VaultOutboxEntry> {
  return putCanonicalRecordWithOutboxInternal("sources", "source", source, now, async (tx) => {
    const stored = (await tx.objectStore("sources").get(source.id)) as Source | undefined;
    const unchanged = expected === null ? stored === undefined : stored !== undefined && JSON.stringify(stored) === JSON.stringify(expected);
    if (!unchanged) throw new SourceVersionConflictError(source.id);
    const block = await sourceWriteBlockInTx(tx, source, stored);
    if (block === "deleted-overlay" && stored && expected
      && isNoteSource(stored) && isNoteSource(source)
      && !isNoteDeletionMarker(stored) && !isNoteDeletionMarker(source)
      && stored.createdAt === source.createdAt) {
      // Unit 4-4: the body of a note deleted on another device is preserved on
      // this device until the user decides. Local editing may continue; the
      // outbox entry is held (source-deleted-overlay) and Capture stays
      // suppressed, so nothing is written back and the overlay never releases.
      return;
    }
    if (block) throwSourceWriteBlock(block, source.id);
  });
}

/**
 * 新しいVaultフォルダを選択した直後にのみ呼ぶこと（同じVaultへの再認可では呼ばない）。
 * 台帳はどのフォルダに対する同期状況かを区別しないため、フォルダが変わった場合に
 * クリアしないと「新フォルダには実際は書き込まれていないのに同期済み」と誤判定し、
 * 書き込みが漏れる事故につながる。
 */
/**
 * vaultSyncState（Vault同期済み台帳）に1件でも記録があるか。読み取りのみ（readonly transaction）。
 * 台帳が空＝「この端末は、現在の保存先へ書き込んだ記録を持たない」ことを意味する
 * （保存先の新規接続・別Vaultへの切替では、直前に`clearVaultSyncState`されるため空になる）。
 * `ensureVaultBaseline`（vault.ts）が、空に見えるだけの「失われたVault」と本当に新しい空Vaultを
 * 区別するために使う。
 */
export async function hasAnyVaultSyncState(): Promise<boolean> {
  const db = await getDB();
  const cursor = await db.transaction("vaultSyncState", "readonly").store.openKeyCursor();
  return cursor !== null;
}

/**
 * vaultSyncState（Vault同期済み台帳）から、1件のキーだけを削除する。記録本体（conversations等）には
 * 一切触れない。`vaultOrphanCleanup.ts`が、本体が存在しない記録の台帳だけを整理するために使う。
 */
export async function deleteVaultSyncState(key: string): Promise<void> {
  const db = await getDB();
  await db.delete("vaultSyncState", key);
}

export async function clearVaultSyncState(): Promise<void> {
  const db = await getDB();
  await db.clear("vaultSyncState");
}

export async function saveVaultHandle(handle: FileSystemDirectoryHandle) {
  const db = await getDB();
  await db.put("handles", handle, "vaultRoot");
}

export async function loadVaultHandle(): Promise<FileSystemDirectoryHandle | undefined> {
  const db = await getDB();
  return db.get("handles", "vaultRoot");
}

export async function clearVaultHandle() {
  const db = await getDB();
  await db.delete("handles", "vaultRoot");
}

/**
 * Beta：ユーザー自身のAPIキー。ブラウザ（IndexedDB）にのみ保持し、
 * Tsumugi側のサーバーには永続保存しない（API Routeへはリクエストヘッダーで都度渡す）。
 *
 * providerごとに別のキーとして保存する。Geminiのキー名は既存ユーザーのデータを
 * 壊さないよう、Gemini単独運用時から使っていた"geminiApiKey"をそのまま流用する
 * （新しい命名規則へ移行する必要が無いため、マイグレーション処理も不要）。
 * 引数を省略した場合は常にGeminiを指す（chat以外の既存呼び出し元は無変更のまま
 * Geminiだけを使い続けられる）。
 */
const API_KEY_STORAGE_KEY: Record<AIProviderName, string> = {
  gemini: "geminiApiKey",
  openai: "openaiApiKey",
  claude: "claudeApiKey",
};

const CHAT_PROVIDER_KEY = "chatProvider";

export async function saveApiKey(apiKey: string, provider: AIProviderName) {
  const db = await getDB();
  // キーの追加で送り先が黙って変わらないよう、選択未保存の端末では
  // 解決済みのAIを同じトランザクションで固定する（chatProviderDefault.ts）。
  const tx = db.transaction(["settings"], "readwrite");
  try {
    const store = tx.objectStore("settings");
    const [savedProvider, geminiKey] = await Promise.all([
      store.get(CHAT_PROVIDER_KEY),
      store.get(API_KEY_STORAGE_KEY.gemini),
    ]);
    const persist = chatProviderToPersistOnApiKeySave(savedProvider, provider, !!geminiKey);
    if (persist) await store.put(persist, CHAT_PROVIDER_KEY);
    await store.put(apiKey, API_KEY_STORAGE_KEY[provider]);
  } catch (error) {
    await abortAndSettleTransaction(tx, error);
  }
  await tx.done;
}

export async function loadApiKey(provider: AIProviderName): Promise<string | undefined> {
  const db = await getDB();
  return db.get("settings", API_KEY_STORAGE_KEY[provider]);
}

export async function clearApiKey(provider: AIProviderName) {
  const db = await getDB();
  // キーの削除で送り先が黙って変わらないよう、選択未保存の端末では
  // 削除前に解決されているAIを同じトランザクションで固定してから消す
  // （自分のGeminiキーを消してもOpenAIへ切り替わらない。PR #214指摘）。
  const tx = db.transaction(["settings"], "readwrite");
  try {
    const store = tx.objectStore("settings");
    const [savedProvider, geminiKey] = await Promise.all([
      store.get(CHAT_PROVIDER_KEY),
      store.get(API_KEY_STORAGE_KEY.gemini),
    ]);
    const persist = chatProviderToPersistBeforeApiKeyDeletion(savedProvider, !!geminiKey);
    if (persist) await store.put(persist, CHAT_PROVIDER_KEY);
    await store.delete(API_KEY_STORAGE_KEY[provider]);
  } catch (error) {
    await abortAndSettleTransaction(tx, error);
  }
  await tx.done;
}

/**
 * 利用者が選んだモデル。APIキーと同じくブラウザ（IndexedDB）にのみ保持し、
 * providerごとに別の値として保存する。未設定・空文字は「選んでいない」ことと
 * 同じで、その場合はサーバー側の解決（環境変数→既定）に委ねられる。
 * 選んだモデルが効くのは、要求が利用者自身のキーで動く場合だけ
 * （src/lib/ai/resolve.ts の `resolveUserModel`）。
 */
const CHAT_MODEL_STORAGE_KEY: Record<AIProviderName, string> = {
  gemini: "geminiChatModel",
  openai: "openaiChatModel",
  claude: "claudeChatModel",
};

export async function saveChatModel(model: string, provider: AIProviderName) {
  const db = await getDB();
  const trimmed = model.trim();
  if (!trimmed) {
    await db.delete("settings", CHAT_MODEL_STORAGE_KEY[provider]);
    return;
  }
  await db.put("settings", trimmed, CHAT_MODEL_STORAGE_KEY[provider]);
}

export async function loadChatModel(provider: AIProviderName): Promise<string | undefined> {
  const db = await getDB();
  const value = await db.get("settings", CHAT_MODEL_STORAGE_KEY[provider]);
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed || undefined;
}

export async function clearChatModel(provider: AIProviderName) {
  const db = await getDB();
  await db.delete("settings", CHAT_MODEL_STORAGE_KEY[provider]);
}

/**
 * providerのAPIから取得したモデル一覧の端末キャッシュ（JSON文字列のまま持ち、
 * 値の解釈は ai/modelList.ts の parseModelListCache）。モデル名と取得日だけの
 * 値で、秘密は含まない。
 */
const AI_MODEL_LIST_CACHE_KEY: Record<AIProviderName, string> = {
  gemini: "geminiAiModelList",
  openai: "openaiAiModelList",
  claude: "claudeAiModelList",
};

export async function loadAiModelListCacheRaw(provider: AIProviderName): Promise<string | undefined> {
  const db = await getDB();
  return db.get("settings", AI_MODEL_LIST_CACHE_KEY[provider]);
}

export async function saveAiModelListCacheRaw(provider: AIProviderName, json: string) {
  const db = await getDB();
  await db.put("settings", json, AI_MODEL_LIST_CACHE_KEY[provider]);
}

/**
 * 利用者が選んだAI。会話だけでなく、Capture・Connect・Reflection・問いかけ生成・Synthesis・起動時のMemory作成まで、
 * AIを使う全ての機能の送り先になる（`loadSelectedAi`）。未設定の端末の既定は、提供キーが効くOpenAI
 * （自分のGeminiキーが登録済みの端末だけ、これまでどおりGemini。`chatProviderDefault.ts`）。
 */
export async function saveChatProvider(provider: AIProviderName) {
  const db = await getDB();
  await db.put("settings", provider, CHAT_PROVIDER_KEY);
}

const AUTO_CAPTURE_SETTINGS_KEY = "autoCapture:settings";
const AUTO_CAPTURE_STATE_KEY = "autoCapture:state";

/** 起動時のMemory作成（docs/startup-memory-capture.md）の設定と試行回数。端末だけの値でVaultには書かない。値の解釈はautoCapturePolicy.ts。 */
export async function loadAutoCaptureRaw(): Promise<{ settings: string | undefined; state: string | undefined }> {
  const db = await getDB();
  return { settings: await db.get("settings", AUTO_CAPTURE_SETTINGS_KEY), state: await db.get("settings", AUTO_CAPTURE_STATE_KEY) };
}
export async function saveAutoCaptureSettingsRaw(json: string) {
  const db = await getDB();
  await db.put("settings", json, AUTO_CAPTURE_SETTINGS_KEY);
}
export async function saveAutoCaptureStateRaw(json: string) {
  const db = await getDB();
  await db.put("settings", json, AUTO_CAPTURE_STATE_KEY);
}

/** メモ Capture の試行記録（端末だけの値で Vault には書かない）。値の解釈は noteCapture.ts。 */
export async function loadNoteCaptureAttemptsRaw(): Promise<string | undefined> {
  const db = await getDB();
  return db.get("settings", NOTE_CAPTURE_ATTEMPTS_KEY);
}
export async function saveNoteCaptureAttemptsRaw(json: string) {
  const db = await getDB();
  await db.put("settings", json, NOTE_CAPTURE_ATTEMPTS_KEY);
}

/**
 * 試行記録の読み書きを1つのトランザクションで行う（PR #128 Codex P2）。
 * 別メモ同士のCaptureが同時完了しても、後勝ちで一方の失敗記録が消えない。
 * update が null を返した場合は書き込まない。記録形式は従来どおり
 * （JSON文字列）で、解釈は noteCapture.ts が担う。
 */
let noteCaptureAttemptsChain: Promise<void> = Promise.resolve();
export function updateNoteCaptureAttemptsRaw(
  update: (raw: string | undefined) => string | null,
): Promise<void> {
  // 同一タブ内の同時完了は直列化し、別タブとはIndexedDBの
  // readwriteトランザクション直列化に委ねる。
  const run = async (): Promise<void> => {
    const db = await getDB();
    const tx = db.transaction(["settings"], "readwrite");
    try {
      const store = tx.objectStore("settings");
      const next = update(await store.get(NOTE_CAPTURE_ATTEMPTS_KEY));
      if (next !== null) await store.put(next, NOTE_CAPTURE_ATTEMPTS_KEY);
    } catch (error) {
      await abortAndSettleTransaction(tx, error);
    }
    await tx.done;
  };
  const result = noteCaptureAttemptsChain.then(run, run);
  noteCaptureAttemptsChain = result.catch(() => undefined);
  return result;
}

/**
 * Memory Graph P1-B（personAliasStore.ts）：本人が確定した人物の別名の、端末側の写し（Vaultの`People/`が正本）。値の解釈はpersonAliasStore.ts。
 * 読み書きは1つのtransactionで行う（同じ端末の別タブの確定と混ざっても、どちらも失わない）。
 */
// Vaultごとに別のキー（別のVaultへ切り替えても、前のVaultの確定は混ざらない。戻せば前の確定と未保存の決定がそのまま使える）
const peopleStateKey = (vaultId: string) => `people:v1:${vaultId}`;
export async function readPeopleStateRaw(vaultId: string): Promise<unknown> {
  const db = await getDB();
  return db.get("settings", peopleStateKey(vaultId));
}
export async function updatePeopleStateRaw<T>(vaultId: string, fn: (raw: unknown) => { value: string; result: T }): Promise<T> {
  const db = await getDB();
  const tx = db.transaction(["settings"], "readwrite");
  let result: T;
  try {
    const out = fn(await tx.objectStore("settings").get(peopleStateKey(vaultId)));
    await tx.objectStore("settings").put(out.value, peopleStateKey(vaultId));
    result = out.result;
  } catch (error) {
    await abortAndSettleTransaction(tx, error);
  }
  await tx.done;
  return result!;
}

// Personal Profile 本人の意思の記録（profileWill.ts）も、Peopleと同じ置き方をする：
// 端末側は settings store に Vault ごとのキーで持ち、Vault 側は .tsumugi/profile-will.json と同期する。
const profileWillStateKey = (vaultId: string) => `profileWill:v1:${vaultId}`;
export async function readProfileWillRaw(vaultId: string): Promise<unknown> {
  const db = await getDB();
  return db.get("settings", profileWillStateKey(vaultId));
}
export async function updateProfileWillRaw<T>(vaultId: string, fn: (raw: unknown) => { value: string; result: T }): Promise<T> {
  const db = await getDB();
  const tx = db.transaction(["settings"], "readwrite");
  let result: T;
  try {
    const out = fn(await tx.objectStore("settings").get(profileWillStateKey(vaultId)));
    await tx.objectStore("settings").put(out.value, profileWillStateKey(vaultId));
    result = out.result;
  } catch (error) {
    await abortAndSettleTransaction(tx, error);
  }
  await tx.done;
  return result!;
}

// 意思記録が「読み取れなかった」ことを端末に残す目印。Vault 側のファイルが読めない場合、
// 端末側に記録が無くても「記録なし」とは言えないため、同期が成功するまでこの目印を立て、
// 適用側（前提の配送・Capture）は fail-closed に倒す。
const profileWillUnavailableKey = (vaultId: string) => `profileWillUnavailable:v1:${vaultId}`;
export async function readProfileWillUnavailableRaw(vaultId: string): Promise<unknown> {
  const db = await getDB();
  return db.get("settings", profileWillUnavailableKey(vaultId));
}
/** 端末側に意思記録（または読み取り不能の目印）が、どの Vault のものか分からない形で残っているか。
 * Vault 未選択を「記録なし」と取り違えないための確認（ラインC段階1）。 */
export async function hasAnyProfileWillDeviceState(): Promise<boolean> {
  const db = await getDB();
  const keys = await db.transaction("settings").objectStore("settings").getAllKeys();
  return keys.some((k) => typeof k === "string" && (k.startsWith("profileWill:v1:") || k.startsWith("profileWillUnavailable:v1:")));
}

export async function writeProfileWillUnavailableRaw(vaultId: string, unavailable: boolean): Promise<void> {
  const db = await getDB();
  if (unavailable) await db.put("settings", "1", profileWillUnavailableKey(vaultId));
  else await db.delete("settings", profileWillUnavailableKey(vaultId));
}

// 希望ルール（preferenceRules.ts）も意思記録と同じ置き方：端末側は settings store に
// Vault ごとのキーで持ち、Vault 側は .tsumugi/preference-rules.json と同期する。
const preferenceRulesStateKey = (vaultId: string) => `preferenceRules:v1:${vaultId}`;
export async function readPreferenceRulesRaw(vaultId: string): Promise<unknown> {
  const db = await getDB();
  return db.get("settings", preferenceRulesStateKey(vaultId));
}
export async function updatePreferenceRulesRaw<T>(vaultId: string, fn: (raw: unknown) => { value: string; result: T }): Promise<T> {
  const db = await getDB();
  const tx = db.transaction(["settings"], "readwrite");
  let result: T;
  try {
    const out = fn(await tx.objectStore("settings").get(preferenceRulesStateKey(vaultId)));
    await tx.objectStore("settings").put(out.value, preferenceRulesStateKey(vaultId));
    result = out.result;
  } catch (error) {
    await abortAndSettleTransaction(tx, error);
  }
  await tx.done;
  return result!;
}
const preferenceRulesUnavailableKey = (vaultId: string) => `preferenceRulesUnavailable:v1:${vaultId}`;
export async function readPreferenceRulesUnavailableRaw(vaultId: string): Promise<unknown> {
  const db = await getDB();
  return db.get("settings", preferenceRulesUnavailableKey(vaultId));
}
export async function writePreferenceRulesUnavailableRaw(vaultId: string, unavailable: boolean): Promise<void> {
  const db = await getDB();
  if (unavailable) await db.put("settings", "1", preferenceRulesUnavailableKey(vaultId));
  else await db.delete("settings", preferenceRulesUnavailableKey(vaultId));
}

// ホームのパーソナル質問の表示状態（homePersonalQuestion.ts）。表示制御であり
// ユーザーデータではないため端末だけに持つ（lastPromptedMemoryIds と同じ扱い）。
const HOME_QUESTION_STATE_KEY = "homePersonalQuestion:v1";
export async function loadHomeQuestionStateRaw(): Promise<unknown> {
  const db = await getDB();
  return db.get("settings", HOME_QUESTION_STATE_KEY);
}
export async function saveHomeQuestionStateRaw(json: string) {
  const db = await getDB();
  await db.put("settings", json, HOME_QUESTION_STATE_KEY);
}

const REALTIME_DIARY_AUTO_SETTINGS_KEY = "realtimeDiaryAuto:settings";
const REALTIME_DIARY_AUTO_STATE_KEY = "realtimeDiaryAuto:state";

/** リアルタイム日記の自動の仕上げ（PR-C、realtimeDiaryAuto.ts）の許可と試行回数。端末だけの値でVaultには書かない。標準はオフ */
export async function loadRealtimeDiaryAutoRaw(): Promise<{ settings: string | undefined; state: string | undefined }> {
  const db = await getDB();
  return { settings: await db.get("settings", REALTIME_DIARY_AUTO_SETTINGS_KEY), state: await db.get("settings", REALTIME_DIARY_AUTO_STATE_KEY) };
}
export async function saveRealtimeDiaryAutoSettingsRaw(json: string) {
  const db = await getDB();
  await db.put("settings", json, REALTIME_DIARY_AUTO_SETTINGS_KEY);
}
export async function saveRealtimeDiaryAutoStateRaw(json: string) {
  const db = await getDB();
  await db.put("settings", json, REALTIME_DIARY_AUTO_STATE_KEY);
}

export async function loadChatProvider(): Promise<AIProviderName> {
  const db = await getDB();
  const value = await db.get("settings", CHAT_PROVIDER_KEY);
  if (value === "gemini" || value === "openai") return value;
  return resolveChatProvider(value, !!(await loadApiKey("gemini")));
}

/** 利用者が選んだAIと、そのAIのキーとモデルだけ（他のAIのものは読まない）。全ての機能の送り先・キー・モデルはここで決まる。 */
export async function loadSelectedAi(): Promise<{ provider: AIProviderName; key: string | undefined; model: string | undefined }> {
  const provider = await loadChatProvider();
  return { provider, key: await loadApiKey(provider), model: await loadChatModel(provider) };
}

/**
 * Vault境界の安全性（H4：複数タブ間でのVault privacy boundary対応）。
 *
 * 「現在アクティブなVaultの世代」を表す単調増加のカウンタ。既存の`settings`ストア
 * （汎用KVストア）へ1キー追加するだけで、DB schemaの変更は行わない。
 * 別Vaultへの切替が確定した瞬間（`navigator.locks`の排他ロック内、IndexedDBの
 * clearより前）にのみ`bumpActiveVaultEpoch()`でインクリメントする。
 *
 * 各タブは、この値を自分の「タブローカルな信じているepoch」（vaultWorldLock.tsの
 * `tabVaultEpoch`）と比較することで、「自分のVault世界は今も共有ストレージの
 * アクティブなVaultと一致しているか」を、Memory Worldへの読み書きの直前に
 * 都度確認する（`withVaultWorldRead`/`runVaultSwitchExclusive`参照）。
 *
 * 未設定（アプリ初回起動、一度もVault操作をしていない状態）は0として扱う。
 */
const ACTIVE_VAULT_EPOCH_KEY = "activeVaultEpoch";

/**
 * Codexレビュー指摘（journal値validation）対応：epochとして「valid」とみなすのは
 * finite・integer・0以上・Number.isSafeInteger、かつ保存文字列が`String(parsed)`と
 * 完全一致するもの（roundtrip確認）だけにする。roundtrip確認を入れる理由：
 * `Number("")`は`0`、`Number(" 5")`は`5`になる等、`Number(...)`だけでは
 * 空文字列・前後空白付き文字列・16進数表記等の「一見数値だが本来は不正な入力」を
 * 弾けないため（`String(0) !== ""`となることを利用して弾く）。
 */
function isValidStoredEpochValue(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const parsed = Number(raw);
  return (
    Number.isFinite(parsed) &&
    Number.isInteger(parsed) &&
    Number.isSafeInteger(parsed) &&
    parsed >= 0 &&
    String(parsed) === raw
  );
}

export type VaultEpochStatus = { status: "missing" } | { status: "valid"; epoch: number } | { status: "invalid" };

function parseStoredEpoch(raw: unknown): VaultEpochStatus {
  if (raw === undefined) return { status: "missing" };
  if (!isValidStoredEpochValue(raw)) return { status: "invalid" };
  return { status: "valid", epoch: Number(raw) };
}

/**
 * Codexレビュー指摘（journal値validation）対応：未設定（一度もbumpされていない、
 * アプリ初回起動）は0として扱う（正常な初期状態）。保存値が存在するのに壊れている
 * （上記validationを満たさない）場合は、0へ黙って丸めず例外を投げる——呼び出し元は
 * 必ずこれをcatchして安全側（Memory World操作の拒否）に倒すこと。既存の呼び出し元
 * （withVaultWorldRead・各Vault切替の排他ロックコールバック等）は全てこの契約に
 * 従って実装されている（詳細はそれぞれのコメント参照）。
 */
export async function getActiveVaultEpoch(): Promise<number> {
  const db = await getDB();
  const raw = await db.get("settings", ACTIVE_VAULT_EPOCH_KEY);
  const status = parseStoredEpoch(raw);
  if (status.status === "missing") return 0;
  if (status.status === "invalid") {
    throw new Error(`[Tsumugi] invalid activeVaultEpoch value in storage: ${JSON.stringify(raw)}`);
  }
  return status.epoch;
}

/**
 * 別Vaultへの切替コミット（`navigator.locks`の排他ロック内）からのみ呼ぶこと。
 * 複数タブから同時に呼ばれないことは、呼び出し元が排他ロックで保証する。
 *
 * Codexレビュー指摘（再発、High）対応：以前は`getActiveVaultEpoch()`が例外を
 * 投げた場合（＝保存値が壊れている場合）に0へfallbackして1から数え直していたが、
 * これはepochの単調増加という大前提を崩す——古いepoch世代の値を偶然にも
 * 再利用してしまい、その古い世代を"覚えている"タブ（tabVaultEpochが偶然その値と
 * 一致するタブ）が誤って再承認されうる。ここでは一切fallbackせず、
 * `getActiveVaultEpoch()`の例外（IndexedDB read failure・invalid stored value等）を
 * そのままrejectさせる（fail-fast）。
 *
 * `expectedEpoch`（Codexレビュー指摘：expected epoch付きbump）：呼び出し元が
 * 排他ロック内で確認済みの「今のactiveVaultEpochはこの値のはず」を渡すこと。
 * 内部で改めてactiveVaultEpochを読み直し、`expectedEpoch`と一致しない場合は
 * 例外を投げる（呼び出し元はstale扱いにすること）。一致した場合のみ
 * `expectedEpoch + 1`を書き込む。これにより「呼び出し元がepochを確認した
 * 瞬間」と「実際にbumpする瞬間」の間に想定外の変更が入っていないかを、
 * このAPI自体でも再確認できる（排他ロック下では通常起こらないはずだが、
 * APIとしての安全側の設計として持たせる）。
 *
 * epoch overflow（`expectedEpoch + 1`が`Number.MAX_SAFE_INTEGER`を超える場合）も
 * 例外を投げる。wrap・resetは行わない。
 */
export async function bumpActiveVaultEpoch(expectedEpoch: number): Promise<number> {
  const db = await getDB();
  const current = await getActiveVaultEpoch();
  if (current !== expectedEpoch) {
    throw new Error(
      `[Tsumugi] bumpActiveVaultEpoch: expected activeVaultEpoch=${expectedEpoch} but found ${current}; refusing (stale).`
    );
  }
  const next = current + 1;
  if (!Number.isSafeInteger(next)) {
    throw new Error(`[Tsumugi] bumpActiveVaultEpoch: epoch overflow (current=${current})`);
  }
  await db.put("settings", String(next), ACTIVE_VAULT_EPOCH_KEY);
  return next;
}

/**
 * Codexレビュー指摘（Medium→H4クローズ条件：handle/epoch/sync state failure
 * consistency）対応：「activeVaultEpochを何番まで、実際にhandle保存・IndexedDB
 * clear等の副作用を含めて完全にcommitし終えたか」を表す、小さなjournal。
 * 既存の`settings`ストアへ1キー追加するだけで、DB schemaの変更・vaultId
 * namespace導入は行わない。
 *
 * 使い方（呼び出し元＝ChatScreen.tsxのVault切替コミット）：
 * `bumpActiveVaultEpoch()`で新epochへ進めた後、そのepochに対応する副作用
 * （IndexedDB clear・新Vault handle保存・sync state clear等）が"全て"成功した
 * 最後にだけ`markVaultEpochCommitted(newEpoch)`を呼ぶ。途中のどこか
 * （awaitの合間・例外・タブクラッシュ・リロード等）で中断した場合、
 * `committedVaultEpoch`は古いままになる。
 *
 * 起動時（ChatScreen.tsxの起動effect）・および各Memory World操作の直前
 * （vaultWorldLock.tsのwithVaultWorldRead）は、`getActiveVaultEpoch()`と
 * `getCommittedVaultEpoch()`を読み比べ、一致しない場合（＝直前のswitchが
 * 完了しないまま終了した形跡）は、保存済みhandleを信用せず「未接続」として
 * 扱う（fail-closed。new epoch + 古い/不整合なhandleを正常worldとして採用しない）。
 *
 * Codexレビュー指摘（再発、High）対応：「journal keyが存在しない＝missing」を
 * 安易に0へ変換してはいけない。missingには2つの全く異なる意味がありうる：
 *   (a) legacy：この端末でjournal方式自体がまだ有効化されていない
 *       （既存Betaからの初回起動。9c07299時点のユーザーはこちら）。
 *   (b) 新方式が既に有効化された後の、最初のswitch中の失敗でjournalが
 *       書き込まれないまま終了した（＝本物のincomplete）。
 * (a)と(b)を区別できないまま「missing→0扱い」にすると、(b)のケースを
 * 誤って安全な状態として通してしまう（今回Codexが指摘したHigh-2）。
 * この区別は`isVaultWorldJournalMigrated()`（下記）という別のmigration
 * markerで行う——`getCommittedVaultEpoch()`自体は「missing/valid/invalid」の
 * 3状態を正直に返すだけにする（呼び出し元がmigration markerと組み合わせて
 * legacy/incompleteを判定する）。
 */
const COMMITTED_VAULT_EPOCH_KEY = "committedVaultEpoch";

/** activeVaultEpochと同じ意味の3状態（`VaultEpochStatus`をそのまま再利用）。 */
export type CommittedVaultEpochStatus = VaultEpochStatus;

/**
 * Codexレビュー指摘（journal値validation）対応：activeVaultEpochと同じ厳密な
 * validation（`parseStoredEpoch`）を使う。「missing→0」への変換は絶対に行わない
 * （呼び出し元がmissing/valid/invalidを明示的に区別して判定する）。
 */
export async function getCommittedVaultEpoch(): Promise<CommittedVaultEpochStatus> {
  const db = await getDB();
  const raw = await db.get("settings", COMMITTED_VAULT_EPOCH_KEY);
  return parseStoredEpoch(raw);
}

/**
 * そのepochへのswitchに伴う副作用（IndexedDB clear・handle保存・sync state clear等）が
 * 全て成功した後、必ず最後に（`navigator.locks`の排他ロックを保持したまま）呼ぶこと。
 */
export async function markVaultEpochCommitted(epoch: number): Promise<void> {
  const db = await getDB();
  await db.put("settings", String(epoch), COMMITTED_VAULT_EPOCH_KEY);
}

/**
 * C1（軽量Registry index・多tab安全性設計のbootstrap/rebuild foundation）対応：
 * `activeVaultEpoch`（Vault切替の世代管理）とは完全に別物の、Registry
 * ownership用の単調増加カウンタ。既存の`settings`ストアへ1キー追加するだけで、
 * DB schemaの変更は行わない。`activeVaultEpoch`の意味・読み書き経路（H4の
 * Vault切替判定）には一切触れない。
 *
 * bumpするのは、`registry-meta.json`の`registryGeneration`が進む操作
 * （full resync/rebuildの成功commit、将来のG成功）だけ。C1では
 * `resyncVaultRegistry`からのbumpのみを実装し、read/checkする消費側
 * （将来のOWNED_DIRTY mutationのfast path）はまだ実装しない。
 *
 * 未設定（一度もbumpされていない）は0として扱う。validation・CAS方式の
 * bump（`expectedEpoch`一致時のみ進める、overflow検出）は`activeVaultEpoch`と
 * 完全に同じ契約にする（`parseStoredEpoch`/`isValidStoredEpochValue`を
 * そのまま再利用）。
 */
const REGISTRY_GENERATION_EPOCH_KEY = "registryGenerationEpoch";

export async function getRegistryGenerationEpoch(): Promise<number> {
  const db = await getDB();
  const raw = await db.get("settings", REGISTRY_GENERATION_EPOCH_KEY);
  const status = parseStoredEpoch(raw);
  if (status.status === "missing") return 0;
  if (status.status === "invalid") {
    throw new Error(`[Tsumugi] invalid registryGenerationEpoch value in storage: ${JSON.stringify(raw)}`);
  }
  return status.epoch;
}

/**
 * C1では`resyncVaultRegistry`の成功commitの最終ステップ（`runVaultWorldExclusive`
 * 排他ロック保持中、registry-index.json/registry-meta.json書き込み成功後）から
 * のみ呼ぶ。`activeVaultEpoch`の`bumpActiveVaultEpoch`と同じCAS契約：
 * `expectedEpoch`と現在値が一致した場合のみ`+1`する。一致しない場合・
 * overflowの場合は例外を投げ、fallbackしない（fail-fast、単調増加を崩さない）。
 *
 * Medium修正（Codexレビュー指摘）：read→比較→incrementの一連を単一の
 * readwrite transaction内で完結させる（`getRegistryGenerationEpoch()`＋
 * `db.put()`という2つの独立したtransactionに分けない）。これにより、
 * 同じ`expectedEpoch`を持つ2つの呼び出しが本当に同時に実行された場合でも、
 * IndexedDBのtransaction直列化によって必ず一方だけが成功し、もう一方は
 * transaction commit後に読み直した値が既に進んでいるため
 * `expected mismatch`として確実に失敗する（2つの独立readのtransactionでは、
 * 両方が同じ「古い」値を読んでしまい両方成功するTOCTOUが起こり得た）。
 *
 * Medium再修正（Codexレビュー再指摘）：`store.get`/`store.put`のreject・
 * invalid・expected mismatch・overflowのいずれの失敗パスでも、
 * transactionを未回収のまま放置しない。既存の`abortAndSettleTransaction`
 * （`importMissingRecordsIfAbsent`等で既に確立済みのpattern）へ処理を
 * 集約し、`tx.abort()`→`tx.done`のreject回収→元errorの再throw、という
 * 既存の後始末を全失敗パスで行う。成功パスのみ`tx.done`をawaitして
 * commitまで待つ（committed後に`next`を返す）。
 *
 * TypeScript修正（Vercel build指摘・Codexレビュー対応）：`next`を`try`の
 * 外側で`let`宣言し、失敗パス側の`abortAndSettleTransaction`（戻り値
 * `Promise<never>`、必ずthrowする）に実質的な後始末を任せる構成では、
 * TypeScriptのdefinite assignment解析が「`next`はcatch節を経由しても
 * 必ず代入済みである」ことを認識できず、`return next;`が
 * "used before being assigned"として型エラーになった（実機のVercel build
 * で確認）。CAS契約（単一readwrite transaction内でget→validate→expected
 * compare→next算出→put→tx.done、失敗時は`abortAndSettleTransaction`で
 * 後始末しrethrow）自体は一切変更せず、`next`の算出・`tx.done`のawait・
 * `return`を全て同じ`try`ブロック内で完結させることで、「成功経路でのみ
 * `next`を使い、そのまま返す」という構造をTypeScriptが素直に検証できる
 * 形にした。
 *
 * TypeScript再修正（Vercel build再指摘対応）：上記の対応後も、catch節が
 * `await abortAndSettleTransaction(tx, error);`のみで終わる構成では、
 * TypeScriptの「関数が値を返さずに終わりうるかどうか」のcontrol flow解析が
 * `Promise<never>`をawaitした式の直後を十分にnarrowできず、"Function lacks
 * ending return statement and return type does not include 'undefined'"
 * という型エラーになった（実機のVercel buildで確認）。`abortAndSettleTransaction`
 * 自体の実装・semantics（`tx.abort()`→`tx.done`のreject回収→`throw error;`で
 * 必ず終わる）は一切変更していない——catch節の末尾に、TypeScriptが構文上
 * 確実に「ここで関数が終わらない」と認識できる明示的な`throw error;`を
 * 追加しただけである。`abortAndSettleTransaction`は内部で必ず`throw error;`
 * するため、この`throw error;`はruntime上到達しない（既存のCAS/後始末の
 * 挙動には一切影響しない）が、TypeScriptの静的解析上は「この関数はここで
 * 必ず終了する」ことを曖昧さ無く保証する。
 */
export async function bumpRegistryGenerationEpoch(expectedEpoch: number): Promise<number> {
  const db = await getDB();
  const tx = db.transaction("settings", "readwrite");
  const store = tx.objectStore("settings");

  try {
    const raw = await store.get(REGISTRY_GENERATION_EPOCH_KEY);
    const status = parseStoredEpoch(raw);
    if (status.status === "invalid") {
      throw new Error(`[Tsumugi] invalid registryGenerationEpoch value in storage: ${JSON.stringify(raw)}`);
    }
    const current = status.status === "missing" ? 0 : status.epoch;
    if (current !== expectedEpoch) {
      throw new Error(
        `[Tsumugi] bumpRegistryGenerationEpoch: expected registryGenerationEpoch=${expectedEpoch} but found ${current}; refusing (stale).`
      );
    }
    const next = current + 1;
    if (!Number.isSafeInteger(next)) {
      throw new Error(`[Tsumugi] bumpRegistryGenerationEpoch: epoch overflow (current=${current})`);
    }
    await store.put(String(next), REGISTRY_GENERATION_EPOCH_KEY);
    await tx.done;
    return next;
  } catch (error) {
    await abortAndSettleTransaction(tx, error);
    // 到達しない（abortAndSettleTransactionは内部で必ずthrowする）。TypeScriptの
    // control flow解析へ「この関数はここで正常終了しない」ことを明示するためだけの
    // 冗長なthrow。
    throw error;
  }
}

/**
 * Codexレビュー指摘（既存Beta migration）対応：「committedVaultEpochキー自体が
 * まだ存在しない」を、常に安全な"legacy"とみなしてよいのは、この端末で
 * journal方式（committedVaultEpoch）がまだ一度も有効化されていない場合だけ。
 * 一度有効化された後にjournalが失われた（＝本物のincomplete）場合と
 * 区別するため、journal方式自体の有効化を示す別マーカーを持つ。
 *
 * 値の中身自体は問わず、キーの存在だけを見る（一度でも
 * `markVaultWorldJournalMigrated()`されていれば、二度と"legacy"扱いへは
 * 戻さない——後述のmigration手順が「起動のたびに現在のhandleを無条件に
 *信用し直す」という危険な繰り返しにならないようにするため）。
 */
const VAULT_WORLD_JOURNAL_VERSION_KEY = "vaultWorldJournalVersion";
/** 数値として持つ（将来のmigrationで比較・分岐しやすくするため）。保存形式は他のepoch値と
 * 同じ文字列化した数値。 */
const CURRENT_VAULT_WORLD_JOURNAL_VERSION = 1;

export type VaultWorldJournalVersionStatus =
  | { status: "missing" }
  | { status: "current" }
  | { status: "unexpected"; raw: string };

/**
 * Codexレビュー指摘（migration version marker）対応：「キーが存在するか」だけでなく、
 * 値そのものを検証する。
 * - missing：この端末でjournal方式自体がまだ一度も有効化されていない
 *   （legacy／partial migration判定へ進む）。
 * - current：現在のjournal方式（version 1）が正しく有効化済み。
 * - unexpected：キーは存在するが、想定するversion番号と一致しない
 *   （壊れた値、または将来のversion番号だが今のコードが対応していない等）。
 *   legacy扱いは絶対にせず、fail-closedへ倒す（「一度migrated済みの端末を
 *   二度とlegacy扱いへ戻さない」という既存の原則の一部）。
 */
export async function getVaultWorldJournalVersion(): Promise<VaultWorldJournalVersionStatus> {
  const db = await getDB();
  const raw = await db.get("settings", VAULT_WORLD_JOURNAL_VERSION_KEY);
  if (raw === undefined) return { status: "missing" };
  if (raw === String(CURRENT_VAULT_WORLD_JOURNAL_VERSION)) return { status: "current" };
  return { status: "unexpected", raw };
}

/**
 * legacy migration（既存Betaからの初回起動）が、現在のVault world（handle/epoch）を
 * 正常に確認し終えた最後にだけ呼ぶこと。`markVaultEpochCommitted()`より必ず後に
 * 呼ぶこと（途中で中断した場合、"committedVaultEpochは書けたがmigrated markerは
 * 書けていない"という状態の方が安全——次回起動時、migration処理をもう一度
 * 現在のhandleから正しくやり直せる。逆順だと"migrated済みなのにcommitted無し"
 * という、通常のincomplete判定と見分けが付かない状態を作ってしまう）。
 */
export async function markVaultWorldJournalMigrated(): Promise<void> {
  const db = await getDB();
  await db.put("settings", String(CURRENT_VAULT_WORLD_JOURNAL_VERSION), VAULT_WORLD_JOURNAL_VERSION_KEY);
}

/**
 * Vault Recovery Apply（旧記録の安全な復旧）の永続journal。既存の`settings`ストアへ1キー追加するだけで、
 * DB schemaの変更は行わない。値はJSON文字列1つ（内容の解釈・検証は`vaultRecoveryJournal.ts`の責務）。
 * Vault切替でIndexedDBのMemory dataをclearしても、このキーは消えない（journal自身がworld epochを
 * 持ち、別のworldのjournalは通常の書き込みを止めない）。完全削除ではDB全体が消えるため一緒に消える。
 */
const VAULT_RECOVERY_JOURNAL_KEY = "vaultRecoveryJournal";

/**
 * Recovery背景検査の「検査済み」記録（Vaultごと）。値は`{ build, clean, retryable? }`のJSON文字列1つ。`build`はアプリのビルド識別子
 * （新しいバージョンになったら1回だけ再検査する）、`clean`は検査結果（正常か）。plan本体や件数は保存しない。
 * `retryable` は「時間をおくと解決する可能性がある記録」の連続回数だけ（記録・ファイルの参照と理由・回数。本文は含まない）。
 * 上限まで繰り返したら「今は自動で直せない記録」へ移すため（vaultConsistency.ts `applyRetryableEscalation`）。
 */
export interface RecoveryCheckMarker {
  build: string;
  clean: boolean;
  retryable?: Record<string, { reason: string; count: number }>;
}
const recoveryCheckKey = (worldKey: string) => `recoveryCheck:${worldKey}`;
/**
 * Recovery検査の記録の鍵。Vault identityがあれば`vaultId`、まだ無ければ（identityが保留の保存先でも検査できるよう）
 * このorigin・このIndexedDBの世界を表す`world:<activeVaultEpoch>`。identityの有無・端末種別には依存しない。
 */
export async function getRecoveryCheckWorldKey(): Promise<string> {
  const identity = await getVaultIdentityRecord();
  if (identity?.vaultId) return identity.vaultId;
  return `world:${await getActiveVaultEpoch()}`;
}
export async function getRecoveryCheckMarker(vaultId: string): Promise<RecoveryCheckMarker | undefined> {
  const db = await getDB();
  const raw = await db.get("settings", recoveryCheckKey(vaultId));
  if (typeof raw !== "string") return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || typeof (value as RecoveryCheckMarker).build !== "string" || typeof (value as RecoveryCheckMarker).clean !== "boolean") return undefined;
    const marker: RecoveryCheckMarker = { build: (value as RecoveryCheckMarker).build, clean: (value as RecoveryCheckMarker).clean };
    const retryable = (value as RecoveryCheckMarker).retryable;
    if (retryable && typeof retryable === "object" && !Array.isArray(retryable)) {
      const counts: Record<string, { reason: string; count: number }> = {};
      for (const [key, entry] of Object.entries(retryable)) {
        if (entry && typeof entry === "object" && typeof entry.reason === "string"
          && typeof entry.count === "number" && Number.isFinite(entry.count) && entry.count > 0) {
          counts[key] = { reason: entry.reason, count: Math.floor(entry.count) };
        }
      }
      if (Object.keys(counts).length) marker.retryable = counts;
    }
    return marker;
  } catch { return undefined; }
}
export async function setRecoveryCheckMarker(vaultId: string, marker: RecoveryCheckMarker): Promise<void> {
  const db = await getDB();
  await db.put("settings", JSON.stringify({
    build: marker.build, clean: marker.clean,
    ...(marker.retryable && Object.keys(marker.retryable).length ? { retryable: marker.retryable } : {}),
  }), recoveryCheckKey(vaultId));
}

export async function readRecoveryJournalRaw(): Promise<string | undefined> {
  const db = await getDB();
  const raw = await db.get("settings", VAULT_RECOVERY_JOURNAL_KEY);
  return typeof raw === "string" ? raw : undefined;
}

export async function writeRecoveryJournalRaw(text: string): Promise<void> {
  const db = await getDB();
  await db.put("settings", text, VAULT_RECOVERY_JOURNAL_KEY);
}

/**
 * 新保存基盤 Phase 3-5：Production Bootstrap Migrationの永続状態。既存Recovery
 * journalと同じパターン（`settings`ストアへ1キー、値はJSON文字列1つ）で、
 * `vaultProductionMigration.ts`がrestartable/idempotentなmigrationを行うために使う。
 */
const PRODUCTION_MIGRATION_STATE_KEY = "productionBootstrapMigration";

export async function readProductionMigrationStateRaw(): Promise<string | undefined> {
  const db = await getDB();
  const raw = await db.get("settings", PRODUCTION_MIGRATION_STATE_KEY);
  return typeof raw === "string" ? raw : undefined;
}

export async function writeProductionMigrationStateRaw(text: string): Promise<void> {
  const db = await getDB();
  await db.put("settings", text, PRODUCTION_MIGRATION_STATE_KEY);
}

/**
 * Android保存方式の見直し：Androidの既定Vault backendをFile System Access
 * （SAF/document provider経由）からOPFS（この端末専有の内部領域）へ切り替えるにあたり、
 * 新しい空のOPFS VaultについてRegistry baseline（`resyncVaultRegistry`の初回実行）を
 * 確立済みかどうかを、端末ごとに一度だけ記録する。`VAULT_WORLD_JOURNAL_VERSION_KEY`と
 * 同じパターンで、値の中身自体は問わず、キーの存在だけを見る。
 * 既存IndexedDBデータ（conversations/memoryObjects/sources）・旧外部Vaultへは
 * このmarker自体は一切触れない。
 */
const ANDROID_OPFS_VAULT_INITIALIZED_KEY = "androidOpfsVaultInitialized";

export async function isAndroidOpfsVaultInitialized(): Promise<boolean> {
  const db = await getDB();
  const raw = await db.get("settings", ANDROID_OPFS_VAULT_INITIALIZED_KEY);
  return raw !== undefined;
}

/**
 * Registry baseline確立（`resyncVaultRegistry`の初回実行）が正常に完了したと
 * 呼び出し元（vault.ts）が確認した後にのみ呼ぶこと。途中失敗した場合はこの関数を
 * 呼ばないことで、次回起動時に再試行できるようにする（`markVaultWorldJournalMigrated`
 * と同じ「成功確認後にのみmarkerを立てる」原則）。
 */
export async function markAndroidOpfsVaultInitialized(): Promise<void> {
  const db = await getDB();
  await db.put("settings", "true", ANDROID_OPFS_VAULT_INITIALIZED_KEY);
}

/** 「過去からの問いかけ」機能が直近に表示したMemory IDの一覧（新しいものが末尾）。同じMemoryの連続表示を避けるためだけに使う。 */
const LAST_PROMPTED_MEMORY_IDS_KEY = "lastPromptedMemoryIds";
const MAX_LAST_PROMPTED_MEMORY_IDS = 5;

export async function loadLastPromptedMemoryIds(): Promise<string[]> {
  const db = await getDB();
  const raw = await db.get("settings", LAST_PROMPTED_MEMORY_IDS_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

export async function saveLastPromptedMemoryIds(ids: string[]) {
  const db = await getDB();
  const trimmed = ids.slice(-MAX_LAST_PROMPTED_MEMORY_IDS);
  await db.put("settings", JSON.stringify(trimmed), LAST_PROMPTED_MEMORY_IDS_KEY);
}

/**
 * idのConnect処理を開始してよいかを、1つのreadwriteトランザクション内のread→writeで判定する。
 * IndexedDBのトランザクションは同一ストアに対して直列化されるため、React StrictModeによる
 * useEffectの二重実行や、複数タブから同時に呼ばれた場合でも、trueを返すのは必ず1回だけになる
 * （connectStateへの完了記録を待ってから判定するのでは、この2ケースの競合を防げないため）。
 *
 * 既存の"done"はクレームしない。"in-progress"はstaleAfterMsより新しければ他の処理中とみなし
 * クレームしない。staleAfterMsより古い"in-progress"は、異常終了（クラッシュ等）からの回復として
 * 再クレームを許可する。
 */
export async function claimConnectState(id: string, staleAfterMs: number): Promise<boolean> {
  const db = await getDB();
  const tx = db.transaction("connectState", "readwrite");
  const store = tx.objectStore("connectState");
  const existing = await store.get(id);

  let shouldClaim = true;
  if (existing) {
    if (existing.status === "done") {
      shouldClaim = false;
    } else {
      const age = Date.now() - new Date(existing.updatedAt).getTime();
      shouldClaim = age >= staleAfterMs;
    }
  }

  if (shouldClaim) {
    await store.put({ status: "in-progress", updatedAt: new Date().toISOString() }, id);
  }
  await tx.done;
  return shouldClaim;
}

export async function markConnectStateDone(id: string) {
  const db = await getDB();
  await db.put("connectState", { status: "done", updatedAt: new Date().toISOString() }, id);
}

/** Connect処理が失敗した際に呼ぶ。クレームを解放し、次回のキャッチアップ等で再試行できるようにする。 */
export async function releaseConnectState(id: string) {
  const db = await getDB();
  await db.delete("connectState", id);
}

export async function getConnectStateRecords(): Promise<Record<string, ConnectStateRecord>> {
  const db = await getDB();
  const keys = await db.getAllKeys("connectState");
  const result: Record<string, ConnectStateRecord> = {};
  for (const key of keys) {
    const value = await db.get("connectState", key);
    if (value) result[key] = value;
  }
  return result;
}

/**
 * Auxiliary updates must never replace a Memory snapshot captured before an API call.
 * Unit 4-5: the write-back transaction also re-checks note suspension
 * (sources + settings tombstone/overlay in scope). A prompt generated from a
 * note-derived Memory that was edited/deleted meanwhile is not written and
 * `undefined` (still ungenerated) is returned, so a later generation from the
 * current generation remains possible.
 */
export async function updateMemoryRevisitPrompt(id: string, prompt: string): Promise<MemoryObject | undefined> {
  const db = await getDB();
  const tx = db.transaction(["memoryObjects", "sources", "settings", "vaultIdentity"], "readwrite");
  let result: MemoryObject | undefined;
  try {
    const current = await tx.objectStore("memoryObjects").get(id);
    if (current) {
      const tombs = parseTombstoneMap(await tx.objectStore("settings").get(TOMBSTONES_KEY));
      const suspended = isNoteDerivedMemory(current)
        && (await invalidatedNoteMaterialInTx(tx, [current.id], tombs)).length > 0;
      if (!suspended) {
        result = current.revisitPrompt ? current : { ...current, revisitPrompt: prompt };
        if (!current.revisitPrompt) await tx.objectStore("memoryObjects").put(result);
      }
    }
  } catch (error) { await abortAndSettleTransaction(tx, error); }
  await tx.done;
  return result;
}

/** Both endpoints and their outboxes commit atomically; no stale whole-record writes. */
export async function addMemoryLinkDurably(link: Link): Promise<MemoryObject[]> {
  const db = await getDB();
  const tx = db.transaction(["memoryObjects", "vaultOutbox", "settings", "sources", "vaultIdentity"], "readwrite");
  const result: MemoryObject[] = [];
  try {
    const memories = tx.objectStore("memoryObjects"), outbox = tx.objectStore("vaultOutbox");
    const a = await memories.get(link.sourceId), b = await memories.get(link.targetId);
    // Unit 4-5: both endpoints are re-checked inside the Link transaction
    // (sources + settings tombstone/overlay already in scope). A note-derived
    // endpoint invalidated during the AI judgment gets no Link, even in the
    // narrow window after the caller's pool re-read.
    const tombs = parseTombstoneMap(await tx.objectStore("settings").get(TOMBSTONES_KEY));
    const noteEndpointIds = [a, b].filter((m) => m && isNoteDerivedMemory(m)).map((m) => m!.id);
    const suspended = (await invalidatedNoteMaterialInTx(tx, noteEndpointIds, tombs)).length > 0;
    // Revalidate pair existence after the AI call, including partial-retry cases.
    // Do not create a second edge for an already connected pair in either direction.
    if (!suspended && a && b && a.id !== b.id && [a, b].every(m => !m.links.some(l =>
      l.sourceId === a.id && l.targetId === b.id || l.sourceId === b.id && l.targetId === a.id))) {
      for (const current of [a, b]) {
        const sameId = current.links.filter(l => l.id === link.id);
        if (sameId.length > 1 || sameId.some(l => JSON.stringify(l) !== JSON.stringify(link))) throw new Error("link-conflict");
        if (sameId.length) { result.push(current); continue; }
        const clock = Date.parse(current.updatedAt), now = Date.parse(link.createdAt);
        if (!Number.isFinite(clock) || !Number.isFinite(now)) throw new Error("link-time-invalid");
        const updated = { ...current, links: [...current.links, link], updatedAt: new Date(Math.max(clock + 1, now)).toISOString() };
        const type = current.metadata.source === "system-generated" ? "reflection" : "memory";
        const old = await outbox.get(vaultOutboxIdFor(type, current.id));
        await memories.put(updated);
        const entry = buildOutboxEntryForUpdate(old, type, current.id, updated.updatedAt, link.createdAt);
        await outbox.put(adjustEntryForNoteBlock(entry, await noteWriteBackBlockInTx(tx, updated), link.createdAt));
        result.push(updated);
      }
    }
  } catch (error) { await abortAndSettleTransaction(tx, error); }
  await tx.done;
  return result;
}

/** Exact journalled storage states. null means a proven absent entry.
 * Comparisons are JSON-based, so every state is built with the same key order (outbox, ledger). */
export type MemoryRepairStorage = { ledger: string | null; outbox: VaultOutboxEntry | null };
export type MemoryRepairExpectation = {
  id: string; before: MemoryRepairStorage; intermediate: MemoryRepairStorage; after: MemoryRepairStorage;
};
export async function readMemoryRepairStorage(id: string): Promise<MemoryRepairStorage> {
  const db = await getDB();
  const tx = db.transaction(["vaultOutbox", "vaultSyncState"], "readonly");
  const outbox = await tx.objectStore("vaultOutbox").get(vaultOutboxIdFor("memory", id));
  const ledger = await tx.objectStore("vaultSyncState").get(`memory:${id}`);
  await tx.done;
  return { outbox: outbox ?? null, ledger: ledger ?? null };
}
export function memoryRepairExpectation(before: MemoryObject, after: MemoryObject, storage: MemoryRepairStorage, now: string): MemoryRepairExpectation {
  if (storage.ledger !== null && storage.ledger !== before.updatedAt && storage.ledger !== after.updatedAt) throw new Error("repair-ledger-changed");
  const old = storage.outbox;
  if (old && (old.id !== vaultOutboxIdFor("memory", before.id) || old.recordId !== before.id || old.recordType !== "memory" ||
    old.recordUpdatedAt !== before.updatedAt && old.recordUpdatedAt !== after.updatedAt)) throw new Error("repair-outbox-changed");
  const pending = buildOutboxEntryForUpdate(undefined, "memory", after.id, after.updatedAt, now);
  const done: VaultOutboxEntry = { ...pending, status: "done", heldReason: null,
    steps: { markdown: "done", registry: "done", index: "done", history: "done", ledger: "done" } };
  return { id: before.id, before: storage, intermediate: { outbox: pending, ledger: storage.ledger }, after: { outbox: done, ledger: after.updatedAt } };
}

/**
 * 投影結果の確定（F4版CAS＋案M保存断念ガード合流、第1段階統合）。全記録種別共通：
 * 結果（done／pending／held）は既存entry版＝結果の版＝canonical版の場合のみ確定する。
 * 例外は検証済みstale-entry前進（台帳＋実ファイル完全一致を証明済み）のみ：
 * 前進元の版をCAS期待値として明示した場合に限り、既存entry版＝前進元・
 * 結果の版＝canonical版で確定できる（保存済みentryがpending/heldのまま残り
 * 照合が繰り返されるのを防ぐ。証明なしの版飛ばしは従来どおり拒否）。
 * 投影中に新しい版が確定していたら古い結果は捨て、新しい版のpendingが残る。
 * canonical不在では held（canonical-record-missing）の記録だけ確定でき、doneは確定しない
 * （削除済み復活・未反映の反映済み化を防ぐ）。意思ガード（保存断念・tombstone・
 * メモ保留／削除overlay）も同じtxで一本化する。版同一性はupdatedAt一致（形式不変）。
 */
export async function putProjectionOutcome(entry: VaultOutboxEntry, verifiedAdvancementFrom?: string): Promise<void> {
  const db = await getDB();
  const tx = db.transaction(["conversations", "memoryObjects", "vaultOutbox", "settings", "sources", "vaultIdentity"], "readwrite");
  try {
    const existing = await tx.objectStore("vaultOutbox").get(entry.id);
    if (existing && existing.recordUpdatedAt !== entry.recordUpdatedAt && existing.recordUpdatedAt !== verifiedAdvancementFrom) { await tx.done; return; }
    if (await givenUpOutcomeIsStaleInTx(tx, entry)) { await tx.done; return; }
    const tombs = parseTombstoneMap(await tx.objectStore("settings").get(TOMBSTONES_KEY));
    let next: VaultOutboxEntry | null = entry;
    const canonicalMissing = () => { if (!(entry.status === "held" && entry.heldReason === "canonical-record-missing")) next = null; };
    // canonicalがentryより新しい版へ進んでいて結果がpending（outbox-entry-stale等）の場合、
    // 結果そのものは確定しないが、再試行の記録（attempt・時刻）は既存entryへ残す。
    // 捨てると照合が繰り返されてもattemptが進まず、要確認にも上がらない（PR #201 Codex P2）。
    // entryの版・状態の意味は変えない（done化も版前進もしない）。見送り確定した現在版では残さない。
    const stalePending = async (canonicalUpdatedAt: string) => {
      if (entry.status !== "pending" || !existing || existing.recordUpdatedAt !== entry.recordUpdatedAt || existing.status === "done") { next = null; return; }
      const givenUp = parseDivergence(await tx.objectStore("settings").get(GIVEN_UP_SAVE_KEY));
      if (givenUp === null || givenUp[entry.id] === canonicalUpdatedAt) { next = null; return; }
      next = { ...existing, status: "pending", heldReason: null, attempt: entry.attempt, updatedAt: entry.updatedAt };
    };
    if (entry.recordType === "conversation") {
      const current = (await tx.objectStore("conversations").get(entry.recordId)) as Conversation | undefined;
      if (!current) { canonicalMissing(); if (next && blockedByTombstone(tombs, "conversation", entry.recordId)) next = null; }
      else if (current.updatedAt !== entry.recordUpdatedAt) await stalePending(current.updatedAt);
      else if (blockedByTombstone(tombs, "conversation", entry.recordId)) next = null;
    } else if (entry.recordType === "source") {
      const current = (await tx.objectStore("sources").get(entry.recordId)) as Source | undefined;
      if (!current) { canonicalMissing(); if (next && blockedByTombstone(tombs, "source", entry.recordId)) next = null; }
      else if (current.updatedAt !== entry.recordUpdatedAt) await stalePending(current.updatedAt);
      else {
        const gate = await readNoteGateInTx(tx);
        const block = sourceWriteBlock(tombs, gate.overlay, gate.vaultId, current, current);
        if (block === "deleted-overlay") next = { ...entry, status: "held", heldReason: SOURCE_DELETED_OVERLAY_REASON };
        else if (block) next = null;
      }
    } else {
      const current = (await tx.objectStore("memoryObjects").get(entry.recordId)) as MemoryObject | undefined;
      if (!current) { canonicalMissing(); if (next && memoryBlocked(tombs, { id: entry.recordId })) next = null; }
      else if (current.updatedAt !== entry.recordUpdatedAt) await stalePending(current.updatedAt);
      else if (memoryBlocked(tombs, current)) next = null;
      else if (entry.status === "pending") {
        const block = await noteWriteBackBlockInTx(tx, current);
        if (block) next = adjustEntryForNoteBlock(entry, block, entry.updatedAt);
      }
    }
    if (next) await tx.objectStore("vaultOutbox").put(next);
  } catch (error) { await abortAndSettleTransaction(tx, error); }
  await tx.done;
}

/** 互換名（Memory専用だった頃の呼び出し元用）。実体は全種別共通のputProjectionOutcome。 */
export const putMemoryProjectionOutcome = putProjectionOutcome;

/** Connect's verified projection may mark only that exact canonical/outbox version synced.
 * Reflection uses the existing memory ledger key, just like writeMemoryObjectMarkdown.
 */
export async function markMemoryProjectionSynced(recordType: "memory" | "reflection", id: string, version: string): Promise<boolean> {
  const db = await getDB();
  const tx = db.transaction(["memoryObjects", "vaultOutbox", "vaultSyncState"], "readwrite");
  let marked = false;
  try {
    const current = await tx.objectStore("memoryObjects").get(id);
    const outbox = await tx.objectStore("vaultOutbox").get(vaultOutboxIdFor(recordType, id));
    if (current?.updatedAt === version && outbox?.recordUpdatedAt === version && outbox.status === "done") {
      await tx.objectStore("vaultSyncState").put(version, `memory:${id}`);
      marked = true;
    }
  } catch (error) { await abortAndSettleTransaction(tx, error); }
  await tx.done;
  return marked;
}

/** Narrow repair CAS. Caller holds exclusive world lock and a durable Recovery journal.
 * This is never called by bootstrap/projection. Both before and after are exact snapshots.
 */
/** Allowed difference between canonical `before` and `after`: `links` and `updatedAt`, and, only when `before` has no
 * `metadata.sourceType`, the parser's own inferred value (`inferSourceType`, the normal Vault -> canonical rule). */
export function memoryRepairScopeOk(before: MemoryObject, after: MemoryObject): boolean {
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const base = { ...before, links: after.links, updatedAt: after.updatedAt };
  if (same(base, after)) return true;
  return before.metadata.sourceType === undefined && after.metadata.sourceType === inferSourceType(before.metadata.source)
    && same({ ...base, metadata: { ...before.metadata, sourceType: after.metadata.sourceType } }, after);
}

export async function commitMemoryLinkRestoration(
  changes: { before: MemoryObject; after: MemoryObject }[],
  counterparts: MemoryObject[], now: string, finalize: boolean, expectations: MemoryRepairExpectation[]
): Promise<void> {
  const db = await getDB();
  const tx = db.transaction(["memoryObjects", "vaultOutbox", "vaultSyncState"], "readwrite");
  try {
    const memories = tx.objectStore("memoryObjects"), outbox = tx.objectStore("vaultOutbox");
    const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
    for (const c of counterparts) {
      const expected = changes.find(x => x.before.id === c.id);
      const actual = await memories.get(c.id);
      if (!equal(actual, c) && !(expected && equal(actual, expected.after))) throw new Error("counterpart-changed");
    }
    if (expectations.length !== changes.length) throw new Error("repair-storage-missing");
    for (const { before, after } of changes) {
      if (!memoryRepairScopeOk(before, after)) throw new Error("repair-field-scope");
      const current = await memories.get(before.id);
      if (!equal(current, after) && (finalize || !equal(current, before))) throw new Error("canonical-changed");
      const id = vaultOutboxIdFor("memory", before.id);
      const expected = expectations.find(e => e.id === before.id);
      if (!expected || !equal(expected, memoryRepairExpectation(before, after, expected.before, now))) throw new Error("repair-storage-invalid");
      const storage: MemoryRepairStorage = { outbox: await outbox.get(id) ?? null, ledger: await tx.objectStore("vaultSyncState").get(`memory:${before.id}`) ?? null };
      const isBefore = equal(current, before) && equal(storage, expected.before);
      const isIntermediate = equal(current, after) && equal(storage, expected.intermediate);
      const isAfter = equal(current, after) && equal(storage, expected.after);
      if (!(isAfter || isIntermediate || !finalize && isBefore)) throw new Error("repair-storage-changed");
      if (isAfter) continue;
      if (!finalize) {
        await memories.put(after);
        await outbox.put(expected.intermediate.outbox!);
      } else {
        await outbox.put(expected.after.outbox!);
        await tx.objectStore("vaultSyncState").put(expected.after.ledger!, `memory:${after.id}`);
      }
    }
  } catch (error) { await abortAndSettleTransaction(tx, error); }
  await tx.done;
}

// ---------------------------------------------------------------------------
// One-shot Memory repair / backfill commit (memoryContaminationRepair.ts / memoryBackfill.ts).
// NEVER called from startup, bootstrap, projection, Capture or any UI: only the explicit runner (memoryRepairRunner.ts)
// can reach it. All-or-nothing: canonical records + their Outbox entries + backup + ledger live in ONE IndexedDB
// transaction, so there is no partially repaired item and the Vault only ever sees data through the normal Outbox.
// ---------------------------------------------------------------------------
export interface MemoryRepairTransaction {
  /** Per-item idempotency ledger (settings store). Present with `ledgerValue` => the item is already done. */
  ledgerKey: string;
  ledgerValue: string;
  /** Receives the pre-repair canonical records and Outbox entries (JSON). Written in the same transaction. */
  backupKey: string;
  replaceMemories: { before: MemoryObject; after: MemoryObject }[];
  addMemories: MemoryObject[];
  replaceConversations: { before: Conversation; after: Conversation }[];
  /** Conversations that must still have no Memory of their own (other than `addMemories`) at commit time. */
  requireNoOtherMemoryFor?: string[];
  now: string;
}
export type MemoryRepairCommitResult = "committed" | "already-done";

export async function commitMemoryRepairTransaction(t: MemoryRepairTransaction): Promise<MemoryRepairCommitResult> {
  const db = await getDB();
  const tx = db.transaction(["memoryObjects", "conversations", "vaultOutbox", "settings"], "readwrite");
  const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  let result: MemoryRepairCommitResult = "committed";
  try {
    const memories = tx.objectStore("memoryObjects"), conversations = tx.objectStore("conversations");
    const outbox = tx.objectStore("vaultOutbox"), settings = tx.objectStore("settings");
    const ledger = await settings.get(t.ledgerKey);
    if (ledger !== undefined) {
      if (ledger !== t.ledgerValue) throw new Error("repair-ledger-conflict");
      result = "already-done";
    } else {
      const backup: { memories: MemoryObject[]; conversations: Conversation[]; outbox: (VaultOutboxEntry | null)[]; absentMemoryIds: string[]; afterMemories: MemoryObject[]; afterConversations: Conversation[]; addedMemories: MemoryObject[] } = { memories: [], conversations: [], outbox: [], absentMemoryIds: [], afterMemories: [], afterConversations: [], addedMemories: [] };
      for (const { before, after } of t.replaceMemories) {
        const current = await memories.get(before.id);
        if (!equal(current, before)) throw new Error("repair-precondition-changed");
        if (after.id !== before.id) throw new Error("repair-id-changed");
        assertMemoryLineage(before, after);
        backup.memories.push(before); backup.afterMemories.push(after);
      }
      for (const { before, after } of t.replaceConversations) {
        const current = await conversations.get(before.id);
        if (!equal(current, before)) throw new Error("repair-precondition-changed");
        if (after.id !== before.id) throw new Error("repair-id-changed");
        backup.conversations.push(before); backup.afterConversations.push(after);
      }
      for (const added of t.addMemories) {
        const existing = await memories.get(added.id);
        if (existing !== undefined && !equal(existing, added)) throw new Error("repair-id-conflict");
        if (existing === undefined) { backup.absentMemoryIds.push(added.id); backup.addedMemories.push(added); }
      }
      if (t.requireNoOtherMemoryFor?.length) {
        const addedIds = new Set(t.addMemories.map((m) => m.id));
        const all = await memories.getAll();
        if (all.some((m) => m.conversationId && t.requireNoOtherMemoryFor!.includes(m.conversationId) && !addedIds.has(m.id) && m.metadata.source !== "system-generated")) throw new Error("repair-conversation-already-has-memory");
      }
      const enqueue = async (recordType: "memory" | "reflection" | "conversation", record: { id: string; updatedAt: string }, snapshot: boolean) => {
        const id = vaultOutboxIdFor(recordType, record.id);
        const existing = await outbox.get(id);
        if (snapshot) backup.outbox.push(existing ?? null);
        await outbox.put(buildOutboxEntryForUpdate(existing, recordType, record.id, record.updatedAt, t.now));
      };
      for (const { after } of t.replaceMemories) { await memories.put(after); await enqueue(after.metadata.source === "system-generated" ? "reflection" : "memory", after, true); }
      for (const added of t.addMemories) { if (await memories.get(added.id) === undefined) { await memories.put(added); await enqueue("memory", added, false); } }
      for (const { after } of t.replaceConversations) { await conversations.put(after); await enqueue("conversation", after, true); }
      await settings.put(JSON.stringify({ at: t.now, ...backup }), t.backupKey);
      await settings.put(t.ledgerValue, t.ledgerKey);
    }
  } catch (error) { await abortAndSettleTransaction(tx, error); }
  await tx.done;
  return result;
}

/** Read-only: the settings entries (ledger / backup) of the repair, for dry-run and resume decisions. */
export async function readMemoryRepairSettings(keys: string[]): Promise<Record<string, string | undefined>> {
  const db = await getDB();
  const out: Record<string, string | undefined> = {};
  for (const key of keys) out[key] = await db.get("settings", key);
  return out;
}

/**
 * Maintenance write-ahead evidence (src/lib/maintenance/*): the hash of every content a maintenance window is ABOUT to write to a Vault file, kept
 * durably BEFORE the write, so a recovery after a dead tab can tell "written by that window" from "changed by someone else". One settings value per
 * window (key = `maintenance-evidence:<operation id>`, JSON {path: [hashes]}); holds hashes only, never content. Read-modify-write in one transaction.
 */
export const maintenanceEvidenceKey = (operationId: string) => `maintenance-evidence:${operationId}`;
export async function appendMaintenanceEvidence(operationId: string, path: string, hash: string): Promise<void> {
  const db = await getDB();
  const tx = db.transaction(["settings"], "readwrite");
  try {
    const store = tx.objectStore("settings");
    const cur = await store.get(maintenanceEvidenceKey(operationId));
    const map = (typeof cur === "string" ? JSON.parse(cur) : {}) as Record<string, string[]>;
    const list = (map[path] ??= []);
    if (!list.includes(hash)) list.push(hash);
    await store.put(JSON.stringify(map), maintenanceEvidenceKey(operationId));
  } catch (error) { await abortAndSettleTransaction(tx, error); }
  await tx.done;
}
export async function readMaintenanceEvidence(operationId: string): Promise<Record<string, string[]>> {
  const db = await getDB();
  const cur = await db.get("settings", maintenanceEvidenceKey(operationId));
  try { return typeof cur === "string" ? (JSON.parse(cur) as Record<string, string[]>) : {}; } catch { return {}; }
}
export async function deleteMaintenanceEvidence(operationId: string): Promise<void> {
  const db = await getDB();
  await db.delete("settings", maintenanceEvidenceKey(operationId));
}

/**
 * Maintenance strict restore (src/lib/maintenance/restoreEngine.ts). Never called by startup, projection or any normal screen.
 * ONE transaction over every store the repair + sync touch. Each entry names the value it expects to find RIGHT NOW (compared as JSON, no
 * await on anything but IndexedDB inside the transaction); if any entry differs nothing at all is written. `target: null` deletes.
 */
export interface MaintenanceRestoreTransaction {
  memories: { id: string; expectCurrent: MemoryObject | null; target: MemoryObject | null }[];
  conversations: { id: string; expectCurrent: Conversation | null; target: Conversation | null }[];
  outbox: { id: string; expectCurrent: VaultOutboxEntry | null; target: VaultOutboxEntry | null }[];
  syncLedger: { key: string; expectCurrent: string | null; target: string | null }[];
  settings: { key: string; expectCurrent: string | null; target: string | null }[];
}
export async function commitMaintenanceRestore(t: MaintenanceRestoreTransaction): Promise<void> {
  const db = await getDB();
  const tx = db.transaction(["memoryObjects", "conversations", "vaultOutbox", "vaultSyncState", "settings"], "readwrite");
  const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  try {
    const memories = tx.objectStore("memoryObjects"), conversations = tx.objectStore("conversations"), outbox = tx.objectStore("vaultOutbox");
    const ledger = tx.objectStore("vaultSyncState"), settings = tx.objectStore("settings");
    for (const e of t.memories) if (!equal((await memories.get(e.id)) ?? null, e.expectCurrent)) throw new Error("restore-precondition-changed");
    for (const e of t.conversations) if (!equal((await conversations.get(e.id)) ?? null, e.expectCurrent)) throw new Error("restore-precondition-changed");
    for (const e of t.outbox) if (!equal((await outbox.get(e.id)) ?? null, e.expectCurrent)) throw new Error("restore-precondition-changed");
    for (const e of t.syncLedger) if (!equal((await ledger.get(e.key)) ?? null, e.expectCurrent)) throw new Error("restore-precondition-changed");
    for (const e of t.settings) if (!equal((await settings.get(e.key)) ?? null, e.expectCurrent)) throw new Error("restore-precondition-changed");
    for (const e of t.memories) { if (e.target === null) await memories.delete(e.id); else await memories.put(e.target); }
    for (const e of t.conversations) { if (e.target === null) await conversations.delete(e.id); else await conversations.put(e.target); }
    for (const e of t.outbox) { if (e.target === null) await outbox.delete(e.id); else await outbox.put(e.target); }
    for (const e of t.syncLedger) { if (e.target === null) await ledger.delete(e.key); else await ledger.put(e.target, e.key); }
    for (const e of t.settings) { if (e.target === null) await settings.delete(e.key); else await settings.put(e.target, e.key); }
  } catch (error) { await abortAndSettleTransaction(tx, error); }
  await tx.done;
}
