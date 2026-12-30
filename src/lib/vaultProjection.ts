/**
 * Vault Projection Engine（新保存基盤 Phase 3-3〜3-7）。
 *
 * IndexedDB canonical record（`conversations`等） + `vaultOutbox`（Phase 3-1）から、
 * Vault側（Markdown本体・Registry・`.tsumugi/index.json`・History）を「あるべき状態」へ
 * 収束させる。既存の`writeConversationMarkdownImpl`（baseline gate・4段階非atomic書き込み）
 * はラップしない——read（実体を読む）→compare（canonicalと比較する）→decide（create/
 * update/no-op/conflict/heldを判定する）→project（必要な分だけ書く）→verify（書いた後に
 * 実際に整合しているか確認する）を、このファイルで明示的に実装する。
 *
 * 対象：Conversation（Phase 3-3）・normal Memory day-file（Phase 3-6）・
 * Reflection／Source（Phase 3-7、1 canonical = 1 fileの共通engine `SingleFileRecordConfig`
 * を介して実装。下記「1 canonical = 1 fileの汎用engine」参照）。
 *
 * 重要：baselineEstablishedAtはwrite permissionとして一切使わない（Phase 1で特定した
 * 今回のiPhone事故の根本原因）。projection許可条件は (1) Vault identityが一致
 * (2) canonical recordが存在 (3) 対象Vault実体との比較でconflictがない、の3つだけ。
 *
 * このファイルはまだどの本番経路（ChatScreen.tsx／capture.ts／起動処理）からも呼ばれない
 * （テストから呼べるlibraryとして完成させるところまで）。
 */
import { findRecordInVault } from "./dataLifecycle";
import { isWipePending, WipeInProgressError } from "./wipeState";
import { getAcceptedDivergences, getGivenUpSaves, isSaveGivenUp, getConversation, getMemoryObject, getSource, getPendingVaultOutboxEntries, getDoneVaultOutboxEntries, getHeldVaultOutboxEntries, getProjectionHeldReevaluationMarker, setProjectionHeldReevaluationMarker, putProjectionOutcome, IntentMarkerCorruptError, sourceWriteBlockReason, markNoteSourcesConfirmed, releaseNoteOverlay, readNoteInvalidationSnapshot, getNoteDeletionGuard } from "./db";
import { noteWriteBackBlockNow } from "./noteMemoryPool";
import { applicableOverlayEntry, isNoteWriteBackHeldReason, SOURCE_DELETED_OVERLAY_REASON } from "./noteInvalidation";
import { isNoteDeletionMarker, isNoteSource, noteContentHash, noteDeletionMarkerOverwriteIsUnconfirmed, readNoteCaptureState } from "./noteSource";
import { conversationEntryTypeOf } from "./conversationEntryKind";
import type { VaultOutboxEntry, ProjectionStepName, ProjectionStepState } from "./vaultOutbox";
import type { VaultIdentityRecord } from "./vaultIdentity";
import type { Conversation, MemoryObject, Source } from "./types";
import {
  conversationToMarkdown,
  parseConversationMarkdown,
  memoryObjectToMarkdown,
  memoryObjectToMarkdownWithoutRelatedLinks,
  memoryRelatedLinksUpgradeForm,
  parseMemoryObjectMarkdown,
  parseMemoryDayFile,
  sourceToMarkdown,
  parseSourceMarkdown,
} from "./markdown";
import { validStatedAt } from "./markdown";
import { isSourceLegitimateSuccessor } from "./noteSource";
import { CONVERSATION_EVOLVING_KEYS, MEMORY_EVOLVING_KEYS, nextMemberHashes, planDayFileMemberWrite, readVaultFileText, singleFileRewriteIsSafe, takesBackFinishedConversation, withMemoryDayFileLock } from "./vaultRewriteSafety";
import { fileNameFor, dayFileNameFor, dayFileRegistryKey, vaultRegistryBucketOf, hashVaultText, truncateHistoryPreview, normalizedSourceType, vaultProjectionPrimitives, isAlreadySyncedToVault, hasDetachedVaultWriteInFlightAnyTab, runProjectionWriteWithTimeout, RECOVERY_WRITE_SEQUENCE_KEY, vaultSyncKeyFor, VaultManagedIndexUnreadableError, isVaultIndexShape, isHistoryMonthIndexShape, isHistoryMetaShape, type HistoryIndexUpdate, type HistoryMeta, type HistoryMonthIndex, type VaultSyncKind } from "./vault";

// ---------------------------------------------------------------------------
// path
// ---------------------------------------------------------------------------

const INDEX_PATH = ".tsumugi/index.json";
const HISTORY_META_PATH = ".tsumugi/history-meta.json";
const VAULT_IDENTITY_PATH = ".tsumugi/vault-identity.json";
const historyMonthPath = (day: string) => `.tsumugi/history/${day.slice(0, 7)}.json`;
const registryShardPath = (bucket: number) => `.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`;
const defaultConversationPath = (c: Conversation) => `Conversations/${fileNameFor(c.id, c.startedAt)}`;

// ---------------------------------------------------------------------------
// 実体の読み込み（ok/absent/errorを区別する。既存vault.tsの`readJSON`はparse失敗も
// 「不在」として握りつぶすため、ここでは使わずこのファイル専用に実装する——月ファイル等の
// 破損を「空」と取り違えると、無関係な既存データを消してしまう危険があるため）。
// ---------------------------------------------------------------------------

type TextRead = { state: "ok"; text: string } | { state: "absent" } | { state: "error" };
type JsonRead = { state: "ok"; value: Record<string, unknown> } | { state: "absent" } | { state: "error" };

function isNotFoundError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "NotFoundError";
}

/**
 * ONE reconcile pass may remember the files it has already read, so that the SAME small shared file (identity, index.json, a registry shard, a History month,
 * history-meta, a day file) is not read again for every one of hundreds of records. The memory is deliberately narrow:
 *   - it exists only inside `reconcileOutboxEntries` (one pass, a few seconds) and is dropped at its end; nothing is remembered between passes or startups;
 *   - every write the engine makes (or is about to make) clears it;
 *   - it may only justify "this record is already in order": an entry is first evaluated against remembered reads, and if that evaluation would WRITE anything
 *     (or end in anything but "done": a conflict, a hold, a retry) the remembered reads are thrown away and the entry is evaluated again from fresh reads,
 *     exactly as it always was. So no write, hold or conflict is ever decided from remembered content.
 * Errors are never remembered. Content equality is always decided from the text that was actually read (never from size / modified time).
 */
interface PassState { map: Map<string, TextRead>; gen: number; cachedOnly: boolean }
const passStates = new WeakMap<ProjectionEnv, PassState>();
const cachedOnlyEntries = new WeakSet<object>();
/** thrown inside a remembered-reads evaluation the moment it would write or conclude anything other than "done"; the entry is then evaluated again from fresh reads */
class NeedsFreshRead extends Error {}

/** read counters (file bodies actually read from the Vault / reads answered from the pass memory): for tests and measurement only */
export const projectionReadStats = { fileReads: 0, cacheHits: 0, idbWritesSkipped: 0 };
export function resetProjectionReadStats(): void { projectionReadStats.fileReads = 0; projectionReadStats.cacheHits = 0; projectionReadStats.idbWritesSkipped = 0; }

async function readTextFromDisk(root: FileSystemDirectoryHandle, path: string): Promise<TextRead> {
  const segments = path.split("/");
  try {
    let dir = root;
    for (const name of segments.slice(0, -1)) dir = await dir.getDirectoryHandle(name, { create: false });
    const fileHandle = await dir.getFileHandle(segments[segments.length - 1], { create: false });
    const file = await fileHandle.getFile();
    return { state: "ok", text: await readVaultFileText(file) };
  } catch (error) {
    return isNotFoundError(error) ? { state: "absent" } : { state: "error" };
  }
}

async function readTextAt(env: ProjectionEnv, path: string): Promise<TextRead> {
  const pass = passStates.get(env);
  const hit = pass?.map.get(path);
  if (hit) { projectionReadStats.cacheHits += 1; return hit; }
  const generation = pass?.gen;
  const result = await readTextFromDisk(env.root, path);
  projectionReadStats.fileReads += 1;
  // a write that happened while this read was in flight may have made it stale: remember only if nothing was written meanwhile
  if (pass && result.state !== "error" && pass.gen === generation) pass.map.set(path, result);
  return result;
}

/** 0byteファイルは「不在」として扱う（Vault全体で共通の既存の規約）。 */
async function readJsonAt(env: ProjectionEnv, path: string): Promise<JsonRead> {
  const raw = await readTextAt(env, path);
  if (raw.state !== "ok") return raw;
  if (raw.text.trim() === "") return { state: "absent" };
  try {
    const value = JSON.parse(raw.text);
    if (typeof value !== "object" || value === null) return { state: "error" };
    return { state: "ok", value: value as Record<string, unknown> };
  } catch {
    return { state: "error" };
  }
}

/**
 * Issue #69対応（修正ラウンド6）：このenvで現在処理中のentryの「書き込み対象
 * キー」（キューの順序キーと同じ文字列：Conversation／Source／Reflectionは
 * 記録単位、通常Memoryはday-file単位）。各reconcile entry関数は、canonicalを
 * 読み終えた時点（＝最初の書き込みが起こり得るより前）で必ず設定し、開始時に
 * 前のentryのものを消す。`writing()`はこのキーが無ければ書き込みを拒否する
 * ——ラウンド3・5で「キー無し」が残り処理の追跡漏れになった教訓から、暗黙の
 * フォールバックは置かない。entryの処理はenvごとに直列であり（pass内は
 * 1件ずつawaitされる。pass外の直接呼び出しも呼び出し元が1件ずつawaitする）、
 * 1つのenvに対して同時に2件のentryが走ることはないため、この受け渡しで
 * 取り違えることはない。
 */
const writeTargetKeys = new WeakMap<ProjectionEnv, string>();

/** every write the engine makes goes through here: a remembered-reads evaluation never writes (it is redone from fresh reads), and a write clears the memory */
async function writing<T>(env: ProjectionEnv, write: () => Promise<T>): Promise<T> {
  // 全削除markerの実行時点再確認（投影はキューを通らないため、書き込み choke point で見る）
  if (isWipePending()) throw new WipeInProgressError();
  const pass = passStates.get(env);
  if (pass?.cachedOnly) throw new NeedsFreshRead();
  try {
    // Issue #69対応（修正ラウンド6、Codex再レビュー[P1]）：reconcileの書き込み
    // にも、キューの書き込みと同じ上限（120秒）と残り処理の追跡を付ける。
    // 従来は投影primitiveを直接呼んでいたため、実I/O（writableのclose等）が
    // 止まると、保存ロックを保持したまま駆動全体が無期限に止まり得た。
    // タイムアウトした書き込みは対象キーの残り処理として登録されてから
    // 失敗になるため、このentryはpendingに倒れて駆動は有限時間で返り、
    // 裏で続く実I/Oも後続の書き込み・reconcile・共通ゲートから見える。
    const sequenceKey = writeTargetKeys.get(env);
    if (!sequenceKey) throw new ProjectionRetryableError("projection-write-target-unregistered");
    return await runProjectionWriteWithTimeout(sequenceKey, write);
  } finally { if (pass) { pass.map.clear(); pass.gen += 1; } }
}

async function dirAndFileNameFor(root: FileSystemDirectoryHandle, path: string, create: boolean): Promise<{ dir: FileSystemDirectoryHandle; fileName: string }> {
  const segments = path.split("/");
  let dir = root;
  for (const name of segments.slice(0, -1)) dir = await dir.getDirectoryHandle(name, { create });
  return { dir, fileName: segments[segments.length - 1] };
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
type Obj = Record<string, unknown>;

// ---------------------------------------------------------------------------
// Vault Identity（req 7・req 13：既にpair済みの場合のみ照合する。legacy Vaultの
// 安全なpairingはPhase 3-4）
// ---------------------------------------------------------------------------

export interface ProjectionEnv {
  root: FileSystemDirectoryHandle;
  /** このIndexedDBが今書き込もうとしているVaultのidentity（既にpair済みのもの）。未pairはnull。 */
  vaultIdentity: VaultIdentityRecord | null;
  now?: () => string;
  /**
   * 任意：trueを返したら、reconcileのpassはentryの境目で穏やかに止まる。
   * セッション中の駆動（`reconcilePendingOutboxInSession`）がbackground flushの
   * 中止要求に応えるためのもの。中止は「1件の処理の途中を打ち切る」のではなく
   * 「残りのentryに手をつけない」形でのみ行う——reconcileはentry単位で冪等・
   * 再開可能であり、未処理のentryはpendingのまま次の駆動／起動で収束する。
   * 起動時bootstrapの駆動では渡さない（最後まで走らせる）。
   */
  shouldStop?: () => boolean;
}

async function vaultIdentityMatches(env: ProjectionEnv): Promise<boolean> {
  if (!env.vaultIdentity || !env.vaultIdentity.vaultId) return false;
  const read = await readJsonAt(env, VAULT_IDENTITY_PATH);
  if (read.state !== "ok") return false; // 不在／読めない場合も「一致を確認できた」わけではないため、安全側でfalse
  const onDiskVaultId = read.value.vaultId;
  return typeof onDiskVaultId === "string" && onDiskVaultId === env.vaultIdentity.vaultId;
}

// ---------------------------------------------------------------------------
// エラー分類（req 9）：retryable（一時的失敗）とnon-retryable（genuine conflict）を
// 明確に分ける。canonical dataを削除する経路はどちらにも無い。
// ---------------------------------------------------------------------------

export class ProjectionRetryableError extends Error {}
export class ProjectionConflictError extends Error {}

/**
 * 管理index（index.json／History月／history-meta）の事前確認。書き手
 * （updateIndex／updateHistoryIndex）と同じ形状判定を共有し、parseはできても
 * 書き戻せない形（daysが配列、monthsが配列等）はここでconflict（保留）に分類する。
 * 以前は形状不正が書き手で初めて拒否され、retryableとしてpendingのまま
 * 再試行され続け、要確認の削除出口（pendingがある間は削除不可）にも到達できなかった。
 */
function assertManagedIndexReadable(read: JsonRead, hasUsableShape: (value: unknown) => boolean, reason: string): void {
  if (read.state === "error" || (read.state === "ok" && !hasUsableShape(read.value))) {
    throw new ProjectionConflictError(reason);
  }
}

/**
 * 管理index書き込みの失敗分類。決定的な破損（0バイト・形状不正）は再試行しても
 * 直らないためconflict（保留）として表面化させ、要確認の特定・削除・修復の出口へ
 * 接続する。一時的な読み取り失敗の可能性があるものは従来どおりretryable。
 * （事前読みが0バイトを不在とみなすため、0バイトは書き手側で初めて分かる。）
 */
function managedIndexWriteError(error: unknown, fallback: string): Error {
  if (error instanceof VaultManagedIndexUnreadableError && error.kind !== "unreadable") {
    const reason = error.file === INDEX_PATH ? "index-unreadable"
      : error.file === HISTORY_META_PATH ? "history-meta-unreadable"
      : "history-unreadable";
    return new ProjectionConflictError(reason);
  }
  return new ProjectionRetryableError(error instanceof Error ? error.message : fallback);
}

// ---------------------------------------------------------------------------
// Conversation：Markdown判定（req 3）
// ---------------------------------------------------------------------------

/**
 * `onDisk`が、`canonical`の正当な旧version（Assistant turn追加等で単純に後続turnが
 * 追記されただけ）と言えるか。id・persona・startedAtが一致し、`onDisk.turns`が
 * `canonical.turns`の厳密な先頭一致（prefix）であることを要求する——外部で発言内容が
 * 書き換えられた・turnが削除された・順序が変わった場合は、prefix一致が崩れるため
 * 必ずfalseになり、conflictとして保留される（req 3の「無条件上書きしない」を満たす）。
 */
/**
 * Phase 3-5（Production Bootstrap Migration）もこの判定を共有する
 * （`vaultIdentityAdoption.ts`・`vaultProductionMigration.ts`が同じ意味論の判定を
 * 二重実装しないため、export する）。
 */
export function isLegitimatePredecessor(onDisk: Conversation, canonical: Conversation): boolean {
  if (onDisk.id !== canonical.id) return false;
  if (onDisk.persona !== canonical.persona) return false;
  if (onDisk.startedAt !== canonical.startedAt) return false;
  if (onDisk.turns.length > canonical.turns.length) return false;
  return onDisk.turns.every((turn, i) => {
    const other = canonical.turns[i];
    return other && other.role === turn.role && other.content === turn.content && other.timestamp === turn.timestamp;
  });
}

type MarkdownVerdict =
  | { kind: "create" | "update"; path: string }
  | { kind: "no-op"; path: string };

/** Registryに記録された、Tsumugiが最後に書いた内容のハッシュ（読めない・無いときはundefined。証明できないだけで、書いてよいことにはならない） */
async function registeredContentHash(env: ProjectionEnv, registryKey: string, path: string): Promise<unknown> {
  const read = await readJsonAt(env, registryShardPath(vaultRegistryBucketOf(registryKey)));
  if (read.state !== "ok" || !isObj(read.value.records) || !isObj(read.value.files) || read.value.records[registryKey] !== path) return undefined;
  const entry = read.value.files[path];
  // conflictの行のハッシュは、競合を記録するときにファイルの実体から計算されたもの：Tsumugiが書いた証拠にならない
  return isObj(entry) && entry.status !== "conflict" ? entry.contentHash : undefined;
}

async function decideMarkdown(env: ProjectionEnv, canonical: Conversation, registryPath: string | undefined): Promise<MarkdownVerdict> {
  const path = registryPath ?? defaultConversationPath(canonical);
  const expectedContent = conversationToMarkdown(canonical);
  const read = await readTextAt(env, path);
  if (read.state === "error") throw new ProjectionConflictError("markdown-unreadable");
  if (read.state === "absent") {
    // 保存済みの記録が記録された場所に無く、別の場所にある：移動された。ここに作り直すと二重になる（「確認する」で移動を反映すると保存できる）
    if (registryPath && (await findRecordInVault(env.root, canonical.id)) !== "absent") throw new ProjectionRetryableError("markdown-moved");
    return { kind: "create", path };
  }
  if (read.text === expectedContent) return { kind: "no-op", path };
  const parsed = parseConversationMarkdown(read.text);
  if (!parsed) throw new ProjectionConflictError("markdown-unreadable");
  if (!isLegitimatePredecessor(parsed, canonical)) throw new ProjectionConflictError("markdown-conflict");
  // 登録hashとの比較は、Registry基準の規則（LF正規化済みテキストのハッシュ）で行う（ラウンド5監査）。生テキストのままだと、CRLF化されただけの登録済みファイルが「登録版ではない」と誤判定され、正当な更新までmarkdown-conflictになる。
  if (takesBackFinishedConversation(parsed, canonical) && hashVaultText(read.text.replace(/\r\n/g, "\n")) !== (await registeredContentHash(env, canonical.id, path)) && takesBackFinishedConversation(parsed, (await getConversation(canonical.id)) ?? canonical)) throw new ProjectionConflictError("markdown-conflict");
  if (!singleFileRewriteIsSafe(read.text, expectedContent, { hash: hashVaultText, registeredHash: await registeredContentHash(env, canonical.id, path), evolvingKeys: CONVERSATION_EVOLVING_KEYS, body: "extends", reserialized: conversationToMarkdown(parsed) })) throw new ProjectionConflictError("markdown-edited-conflict");
  return { kind: "update", path };
}

async function projectMarkdown(env: ProjectionEnv, canonical: Conversation, verdict: MarkdownVerdict): Promise<void> {
  if (verdict.kind === "no-op") return;
  const { dir, fileName } = await dirAndFileNameFor(env.root, verdict.path, true);
  try {
    await writing(env, () => vaultProjectionPrimitives.writeFileInDir(dir, fileName, conversationToMarkdown(canonical), "projection markdown"));
  } catch (error) {
    throw new ProjectionRetryableError(error instanceof Error ? error.message : "markdown-write-failed");
  }
}

// ---------------------------------------------------------------------------
// Conversation：Registry判定（req 4）
// ---------------------------------------------------------------------------

async function decideAndProjectRegistry(env: ProjectionEnv, canonical: Conversation, path: string, fileWritten: boolean): Promise<void> {
  const bucket = vaultRegistryBucketOf(canonical.id);
  const shardPath = registryShardPath(bucket);
  const read = await readJsonAt(env, shardPath);
  if (read.state === "error") throw new ProjectionConflictError("registry-unreadable");
  const records = read.state === "ok" && isObj(read.value.records) ? (read.value.records as Record<string, unknown>) : {};
  const files = read.state === "ok" && isObj(read.value.files) ? (read.value.files as Record<string, unknown>) : {};
  const currentPath = records[canonical.id];
  // 対象外key・対象外pathには一切触れない（`upsertVaultRegistryRecord`自身が
  // read-modify-writeでこのregistryKey分のentryだけを更新するため、他recordの
  // 行は構造的に保護される）。
  const content = conversationToMarkdown(canonical);
  const expected = { recordType: "conversation" as const, mtime: 0, size: 0, contentHash: hashVaultText(content), memberIds: [canonical.id], status: "ok" as const };
  const currentEntry = typeof currentPath === "string" ? files[currentPath] : undefined;
  const alreadyCorrect =
    currentPath === path &&
    isObj(currentEntry) &&
    currentEntry.recordType === expected.recordType &&
    currentEntry.contentHash === expected.contentHash &&
    currentEntry.status === "ok" &&
    Array.isArray(currentEntry.memberIds) &&
    currentEntry.memberIds.length === 1 &&
    currentEntry.memberIds[0] === canonical.id;
  if (alreadyCorrect && !fileWritten) return; // no-op (a file written again, e.g. a lost copy put back, has a new mtime for the Registry row)
  // the file stat is only needed when the Registry row has to be written: an already-correct row is decided without it (one operation less per record)
  const { dir, fileName } = await dirAndFileNameFor(env.root, path, false);
  let stat: { mtime: number; size: number };
  try {
    stat = await vaultProjectionPrimitives.readVaultFileStat(dir, fileName);
  } catch (error) {
    throw new ProjectionRetryableError(error instanceof Error ? error.message : "markdown-stat-failed");
  }
  Object.assign(expected, { mtime: stat.mtime, size: stat.size });
  try {
    await writing(env, () => vaultProjectionPrimitives.upsertVaultRegistryRecord(env.root, { registryKey: canonical.id, path, ...expected }));
  } catch (error) {
    throw new ProjectionRetryableError(error instanceof Error ? error.message : "registry-write-failed");
  }
}

// ---------------------------------------------------------------------------
// Conversation：index.json判定
// ---------------------------------------------------------------------------

async function decideAndProjectIndex(env: ProjectionEnv, canonical: Conversation, path: string): Promise<void> {
  const read = await readJsonAt(env, INDEX_PATH);
  assertManagedIndexReadable(read, isVaultIndexShape, "index-unreadable");
  const current = read.state === "ok" ? read.value[canonical.id] : undefined;
  if (current === path) return; // no-op（対象外の他keyには一切触れない——updateIndexも読み込んだ全体をそのまま書き戻すread-modify-writeのため保護される）
  try {
    await writing(env, () => vaultProjectionPrimitives.updateIndex(env.root, canonical.id, path));
  } catch (error) {
    throw managedIndexWriteError(error, "index-write-failed");
  }
}

// ---------------------------------------------------------------------------
// Conversation：History判定
// ---------------------------------------------------------------------------

/**
 * The History rows (month file + history-meta) were just read OK; if the update the writer would apply changes nothing, the read-modify-write (its own lock and two
 * more file reads) is skipped. Anything unproven (a missing day / file, an odd shape) still goes to the writer exactly as before.
 */
function historyAlreadyExact(monthRead: JsonRead, metaRead: JsonRead, update: HistoryIndexUpdate): boolean {
  return monthRead.state === "ok" && metaRead.state === "ok"
    && vaultProjectionPrimitives.historyIndexUpdateIsNoop(monthRead.value as unknown as HistoryMonthIndex, metaRead.value as unknown as HistoryMeta, update);
}

async function decideAndProjectHistory(env: ProjectionEnv, canonical: Conversation): Promise<void> {
  const day = canonical.startedAt.slice(0, 10);
  const monthPath = historyMonthPath(day);
  // 月ファイル・meta双方が「構造として読めるか」をここで確認し、読めなければ
  // conflict（保留）として分類する（書き手`updateHistoryIndex`自身もstrictに読み、
  // 破損を「空」に丸めて他日・他月のentryを落とすことはない。ここでの事前確認は
  // その安全策ではなく、保留理由の分類のために残す。読めることさえ確認できれば、以降の実際の更新判断
  // （変化が無ければ書かない）は既存のupdateHistoryIndexの絶対値書き込みに任せてよい
  // ——同じday・同じ入力からは常に同じ結果になるため、他の日・他月には触れない）。
  const monthRead = await readJsonAt(env, monthPath);
  assertManagedIndexReadable(monthRead, isHistoryMonthIndexShape, "history-unreadable");
  const metaRead = await readJsonAt(env, HISTORY_META_PATH);
  assertManagedIndexReadable(metaRead, isHistoryMetaShape, "history-meta-unreadable");
  const mode = conversationEntryTypeOf(canonical);
  const update: HistoryIndexUpdate = { kind: "conversation", id: canonical.id, day, mode, turnCount: canonical.turns.length, ...(canonical.realtimeDiary ? { diaryDate: canonical.realtimeDiary.date } : {}) };
  if (historyAlreadyExact(monthRead, metaRead, update)) return;
  try {
    await writing(env, () => vaultProjectionPrimitives.updateHistoryIndex(env.root, update));
  } catch (error) {
    throw managedIndexWriteError(error, "history-write-failed");
  }
}

// ---------------------------------------------------------------------------
// 最終verify（req 8）：全stepを処理しただけでdoneにしない。実際に整合しているかを
// 読み直して確認する。
// ---------------------------------------------------------------------------

async function finalVerify(env: ProjectionEnv, canonical: Conversation, path: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  const expectedContent = conversationToMarkdown(canonical);
  const markdownRead = await readTextAt(env, path);
  if (markdownRead.state !== "ok" || markdownRead.text !== expectedContent) return { ok: false, reason: "verify-markdown-mismatch" };

  const bucket = vaultRegistryBucketOf(canonical.id);
  const registryRead = await readJsonAt(env, registryShardPath(bucket));
  if (registryRead.state !== "ok") return { ok: false, reason: "verify-registry-missing" };
  const records = isObj(registryRead.value.records) ? registryRead.value.records : {};
  const files = isObj(registryRead.value.files) ? registryRead.value.files : {};
  const entry = records[canonical.id] === path ? files[path] : undefined;
  if (!isObj(entry) || entry.status !== "ok" || entry.contentHash !== hashVaultText(expectedContent)) return { ok: false, reason: "verify-registry-mismatch" };

  const indexRead = await readJsonAt(env, INDEX_PATH);
  if (indexRead.state !== "ok" || indexRead.value[canonical.id] !== path) return { ok: false, reason: "verify-index-mismatch" };

  const day = canonical.startedAt.slice(0, 10);
  const historyRead = await readJsonAt(env, historyMonthPath(day));
  if (historyRead.state !== "ok") return { ok: false, reason: "verify-history-missing" };
  const days = isObj(historyRead.value.days) ? historyRead.value.days : {};
  const dayEntry = days[day];
  const row = isObj(dayEntry) && Array.isArray(dayEntry.conversations) ? dayEntry.conversations.find((r) => isObj(r) && r.id === canonical.id) : undefined;
  const expectedMode = conversationEntryTypeOf(canonical);
  if (!isObj(row) || row.mode !== expectedMode || row.turnCount !== canonical.turns.length) return { ok: false, reason: "verify-history-mismatch" };

  return { ok: true };
}

// ---------------------------------------------------------------------------
// outbox entryの更新
// ---------------------------------------------------------------------------

function emptySteps(): Record<ProjectionStepName, ProjectionStepState> {
  return { markdown: "pending", registry: "pending", history: "pending", index: "pending", ledger: "not-needed" };
}

/**
 * READ ONLY診断（Projection dry-run）専用の出力フック。診断が渡した「そのentryオブジェクト」に限り、outboxを
 * IndexedDBへ書く代わりに結果をsinkへ渡す。それ以外のentry（実際のreconcile）は従来どおり永続化する
 * （診断中に通常の保存が走っても、その結果は失われない）。productionのreconcile経路は何も変わらない。
 */
export interface ProjectionDryRunOutcome { steps: Record<ProjectionStepName, ProjectionStepState>; status: "done" | "pending" | "held"; reason: string | null }
const dryRunSinks = new WeakMap<object, (outcome: ProjectionDryRunOutcome) => void>();
export function registerProjectionDryRun(entry: VaultOutboxEntry, sink: (outcome: ProjectionDryRunOutcome) => void): () => void {
  dryRunSinks.set(entry, sink);
  return () => { dryRunSinks.delete(entry); };
}

const PROJECTION_STEP_NAMES_FOR_COMPARE: ProjectionStepName[] = ["markdown", "registry", "history", "index", "ledger"];

const quietHolds = new WeakSet<object>();

// 検証済みstale-entry前進（台帳＋実ファイル完全一致）の前進元版。保存済みentryは
// まだ前進元版のままなので、結果確定時はこれをCAS期待値として渡す。渡さないと
// putProjectionOutcomeの版比較で拒否され、pending/heldのまま照合が繰り返される。
const verifiedAdvancementFrom = new WeakMap<object, string>();

async function persistOutcome(entry: VaultOutboxEntry, steps: Record<ProjectionStepName, ProjectionStepState>, status: "done" | "pending" | "held", reason: string | null, now: string): Promise<void> {
  const dryRunSink = dryRunSinks.get(entry);
  if (dryRunSink) { dryRunSink({ steps: { ...steps }, status, reason }); return; }
  // an evaluation that rests on remembered reads may only conclude "done"; a hold / retry / conflict is always decided again from fresh reads
  if (cachedOnlyEntries.has(entry) && status !== "done") throw new NeedsFreshRead();
  // 検証済み前進が未永続化の間は書き込み省略をしない（保存済みentryは前進元版のまま）
  const advancementFrom = verifiedAdvancementFrom.get(entry);
  // already "done" with exactly these steps: nothing changed, so nothing is written (the record was only re-verified)
  if (advancementFrom === undefined && status === "done" && entry.status === "done" && entry.heldReason === null && PROJECTION_STEP_NAMES_FOR_COMPARE.every((name) => entry.steps[name] === steps[name])) {
    projectionReadStats.idbWritesSkipped += 1;
    return;
  }
  // the same hold again at the start-up re-evaluation: nothing changed, so nothing is written
  if (advancementFrom === undefined && quietHolds.has(entry) && status === "held" && entry.heldReason === reason) return;
  // a note write-back hold repeated: normal waiting, not a new failure (no attempt increment)
  if (advancementFrom === undefined && status === "held" && entry.status === "held" && entry.heldReason === reason && isNoteWriteBackHeldReason(reason)) return;
  const attempt = status === "done" ? entry.attempt : { count: entry.attempt.count + 1, lastError: reason, lastAttemptAt: now };
  // 結果確定は全種別で同じ入口（版CAS＋保存断念ガード）。古い結果は捨てられ新しいpendingが残る。
  await putProjectionOutcome({ ...entry, steps, status, heldReason: status === "held" ? reason : null, attempt, updatedAt: now }, advancementFrom);
  verifiedAdvancementFrom.delete(entry);
}

/**
 * 投影の実行時点ガード（保存先警告 単位5・案M）：本人がその版の自動保存をやめている entry は、
 * 駆動側（bootstrap・自動修復・接続時等）が何を選んでいてもここで止める。駆動側の事前除外
 * （done 整合性確認の givenUp 除外等）は件数・効率のためであり、安全性の根拠ではない。
 * 結果は done（警告を出さない）として返し、ファイル・台帳は一切書かない。outcome の永続化も
 * db 側の givenUpOutcomeIsStaleInTx が同じ判定で止めるため、「やめた」確定は上書きされない。
 * entry の版と canonical の版の両方を見る（古い entry が、やめた新しい版へ前進する形も止める）。
 */
async function saveGivenUpOutcome(entry: VaultOutboxEntry, now: string, canonicalUpdatedAt: string | null): Promise<ReconcileConversationResult | null> {
  const ids = entry.recordType === "memory" || entry.recordType === "reflection"
    ? [`memory:${entry.recordId}`, `reflection:${entry.recordId}`]
    : [entry.id];
  let givenUp: boolean;
  try {
    // 判定は現在版に対して行う：旧版を見送った後に編集された新版は見送り対象ではない
    // （entry版で判定すると新版の投影・検証済み前進まで永久に止まる。PR #201 Codex P2）。
    // canonical不在のときだけentry版で判定する。
    givenUp = await isSaveGivenUp(ids, canonicalUpdatedAt ?? entry.recordUpdatedAt);
  } catch (error) {
    // 意思marker破損：自動投影は止め、pendingのまま残す（held警告にも失敗にもしない。attemptも増やさない）
    if (error instanceof IntentMarkerCorruptError) return { status: "pending", reason: "intent-marker-corrupt" };
    throw error;
  }
  if (!givenUp) return null;
  const steps: Record<ProjectionStepName, ProjectionStepState> = { markdown: "not-needed", registry: "not-needed", history: "not-needed", index: "not-needed", ledger: "not-needed" };
  await persistOutcome(entry, steps, "done", null, now);
  return { status: "done" };
}

// ---------------------------------------------------------------------------
// 公開API
// ---------------------------------------------------------------------------

export type ReconcileConversationResult =
  | { status: "done" }
  | { status: "pending"; reason: string }
  | { status: "held"; reason: string };

// ---------------------------------------------------------------------------
// Issue #69対応（stale entryの前進）：canonicalがOutboxを経由しないwriter
// （通常の`putConversation`等）で進むと、entryの`recordUpdatedAt`が古いまま残り、
// 従来は次回起動時のmigration ensureまでpendingのままだった。以下の2条件を
// 両方満たす場合に限り、その場でentryを現在版へ進めて通常フローへ合流させる：
//   1. 同期台帳（vaultSyncState）が、その正確な現在版を同期済みと記録している
//   2. Vault上の実ファイルがcanonicalの内容と完全一致する（読み取り専用の照合）
// どちらか欠ければ従来どおりpending（fail-closed）。
// entryオブジェクト自体は差し替えない：`persistOutcome`のdry-run／quiet／
// cached-only管理はentryの同一性（WeakMap/WeakSetのキー）に依存するため、
// `recordUpdatedAt`プロパティだけを書き換える。書き換え自体は永続化しない——
// 後段の通常フローが全ステップを改めて検証し、done/pending/heldのいずれかで
// `persistOutcome`が保存する。cached-onlyパスでdone以外に傾いた場合は
// NeedsFreshReadで捨てられ、新規読みで再判定される。
// ---------------------------------------------------------------------------

/** 台帳が「その正確な版」を同期済みと記録しているか（読み取りのみ。読めなければfalse＝安全側）。 */
async function ledgerRecordsVersionSynced(kind: VaultSyncKind, id: string, updatedAt: string): Promise<boolean> {
  try {
    return await isAlreadySyncedToVault(kind, id, updatedAt);
  } catch {
    return false;
  }
}

/** 証明済み前進を記録する。前進元版は結果確定のCAS期待値になる（最古の前進元を保持）。 */
function advanceVerifiedEntry(entry: VaultOutboxEntry, canonicalUpdatedAt: string): void {
  if (!verifiedAdvancementFrom.has(entry)) verifiedAdvancementFrom.set(entry, entry.recordUpdatedAt);
  entry.recordUpdatedAt = canonicalUpdatedAt;
}

/** Conversation版：台帳＋実ファイル完全一致のときだけentryを現在版へ進める。 */
async function tryAdvanceStaleConversationEntry(env: ProjectionEnv, entry: VaultOutboxEntry, canonical: Conversation, registryPath: string | undefined): Promise<boolean> {
  if (!(await ledgerRecordsVersionSynced("conversation", canonical.id, canonical.updatedAt))) return false;
  let fileMatches = false;
  try {
    fileMatches = (await decideMarkdown(env, canonical, registryPath)).kind === "no-op";
  } catch {
    fileMatches = false;
  }
  if (!fileMatches) return false;
  advanceVerifiedEntry(entry, canonical.updatedAt);
  return true;
}

/** Memory版：台帳＋day-file内のmemberがcanonicalと同一のときだけentryを現在版へ進める。 */
async function tryAdvanceStaleMemoryEntry(env: ProjectionEnv, entry: VaultOutboxEntry, canonical: MemoryObject): Promise<boolean> {
  if (!(await ledgerRecordsVersionSynced("memory", canonical.id, canonical.updatedAt))) return false;
  let fileMatches = false;
  try {
    const dayRead = await readTextAt(env, memoryDayFilePath(canonical));
    if (dayRead.state === "ok") {
      const member = parseMemoryDayFile(dayRead.text).find((m) => m.id === canonical.id);
      fileMatches = member !== undefined && isMemorySame(member, canonical);
    }
  } catch {
    fileMatches = false;
  }
  if (!fileMatches) return false;
  advanceVerifiedEntry(entry, canonical.updatedAt);
  return true;
}

/** 単一ファイル版（Reflection／Source）：台帳の種別はReflection＝"memory"、Source＝"source"（`vaultSyncKindOf`の規約と同じ）。 */
async function tryAdvanceStaleSingleFileEntry<T extends { id: string; createdAt: string; updatedAt: string }>(env: ProjectionEnv, entry: VaultOutboxEntry, canonical: T, config: SingleFileRecordConfig<T>, registryPath: string | undefined): Promise<boolean> {
  const kind: VaultSyncKind = config.recordType === "reflection" ? "memory" : "source";
  if (!(await ledgerRecordsVersionSynced(kind, canonical.id, canonical.updatedAt))) return false;
  let fileMatches = false;
  try {
    fileMatches = (await decideSingleFileMarkdown(env, canonical, registryPath, config)).kind === "no-op";
  } catch {
    fileMatches = false;
  }
  if (!fileMatches) return false;
  advanceVerifiedEntry(entry, canonical.updatedAt);
  return true;
}

/**
 * Issue #69対応（修正ラウンド3）：Recovery全体の残り処理が裏で続いている間は、
 * どの記録も書かない。Recoveryは複数の記録と共有ファイルに跨るため対象を
 * 絞れず、ここで書くと後からRecoveryの旧い内容が着地して巻き戻す事故が起きる。
 * journalが完了扱いになった後でも、残り処理の実体が終わるまではこの確認が効く。
 */
async function hasRecoveryWriteInFlight(): Promise<boolean> {
  return hasDetachedVaultWriteInFlightAnyTab(RECOVERY_WRITE_SEQUENCE_KEY);
}

/**
 * outbox entry 1件を、実際にVaultへ収束させる（Conversationのみ対応）。
 *
 * 呼び出しのたびに必ずread/compare/decideをやり直す——`entry.steps`の既存の値
 * （前回どこまで進んだか）は一切の判断材料にしない（Invariant 3：outboxの進捗記録は
 * ヒントであって真実ではない）。これにより、「Markdown write成功→Safari kill→
 * outbox markdown stepをdoneにする前に停止」しても、次回はここから普通に
 * 再実行するだけで、Markdownが既にcanonicalと一致していることを検出して
 * no-op（step done）として扱える（req 7）。
 */
export async function reconcileConversationOutboxEntry(env: ProjectionEnv, entry: VaultOutboxEntry): Promise<ReconcileConversationResult> {
  const now = (env.now ?? (() => new Date().toISOString()))();
  const steps = emptySteps();
  // 書き込み対象キーはentryごとに設定し直す（`writeTargetKeys`のコメント参照）。
  writeTargetKeys.delete(env);
  const canonical = await getConversation(entry.recordId);
  const givenUpAtStart = await saveGivenUpOutcome(entry, now, canonical?.updatedAt ?? null);
  if (givenUpAtStart) return givenUpAtStart;

  if (!(await vaultIdentityMatches(env))) {
    // req L：1バイトもwriteしない。ここまでの`vaultIdentityMatches`自体は
    // 読み取りのみ（`.tsumugi/vault-identity.json`の存在確認）。
    await persistOutcome(entry, steps, "held", "vault-identity-mismatch", now);
    return { status: "held", reason: "vault-identity-mismatch" };
  }

  if (!canonical) {
    await persistOutcome(entry, steps, "held", "canonical-record-missing", now);
    return { status: "held", reason: "canonical-record-missing" };
  }
  // Issue #69対応（遅延着地）：この記録へのlegacy書き込みがタイムアウトして
  // 裏で続いている間は書かない。ここで新しい版を書くと、後から旧版が着地して
  // 上書きし、entryだけがdoneになる逆行が起きる（次回起動のintegrity確認まで
  // 見えない）。entry自体は何も変えずpendingとして返し、残り処理が終わった
  // 後のdrive／起動時bootstrapで改めて収束させる。
  if (await hasDetachedVaultWriteInFlightAnyTab(vaultSyncKeyFor("conversation", canonical.id)) || await hasRecoveryWriteInFlight()) {
    return { status: "pending", reason: "vault-write-in-flight" };
  }
  // 以後の書き込みはこの記録のキーの残り処理として追跡する（ラウンド6）。
  writeTargetKeys.set(env, vaultSyncKeyFor("conversation", canonical.id));
  // Registryに既存entryがあれば、そのpathをMarkdownの対象にする（新しく生成する
  // 既定pathを別途作らない。Registry不在はここではまだ判定しない——decideMarkdown
  // 内部で改めてMarkdownの実在を確認し、baselineに頼らずcreate/update/no-op/
  // conflict/heldを決める）。読み取りのみのため、stale判定より前に置く。
  const bucket = vaultRegistryBucketOf(canonical.id);
  const registryPeek = await readJsonAt(env, registryShardPath(bucket));
  const registryPath =
    registryPeek.state === "ok" && isObj(registryPeek.value.records) && typeof registryPeek.value.records[canonical.id] === "string"
      ? (registryPeek.value.records[canonical.id] as string)
      : undefined;

  if (canonical.updatedAt !== entry.recordUpdatedAt) {
    // 通常のwrite path（Invariant 1/2）ではcanonical更新のたびに必ずoutboxも
    // 同時に進むため起こらないはずだが、Outboxを経由しないwriterでcanonicalが
    // 進んだ場合は実際に起こる。台帳が現在版を同期済みと記録し、実ファイルが
    // canonicalと完全一致する場合に限りentryを現在版へ進めて通常フローへ合流
    // させる（Issue #69）。それ以外は安全側（pending）にする——古いentryの
    // まま誤ってdoneにしない。
    if (!(await tryAdvanceStaleConversationEntry(env, entry, canonical, registryPath))) {
      await persistOutcome(entry, steps, "pending", "outbox-entry-stale", now);
      return { status: "pending", reason: "outbox-entry-stale" };
    }
  }

  try {
    const markdownVerdict = await decideMarkdown(env, canonical, registryPath);
    await projectMarkdown(env, canonical, markdownVerdict);
    steps.markdown = "done";

    await decideAndProjectRegistry(env, canonical, markdownVerdict.path, markdownVerdict.kind !== "no-op");
    steps.registry = "done";

    await decideAndProjectIndex(env, canonical, markdownVerdict.path);
    steps.index = "done";

    await decideAndProjectHistory(env, canonical);
    steps.history = "done";

    const verify = await finalVerify(env, canonical, markdownVerdict.path);
    if (!verify.ok) {
      await persistOutcome(entry, steps, "pending", verify.reason, now);
      return { status: "pending", reason: verify.reason };
    }

    await persistOutcome(entry, steps, "done", null, now);
    return { status: "done" };
  } catch (error) {
    if (error instanceof ProjectionConflictError) {
      await persistOutcome(entry, steps, "held", error.message, now);
      return { status: "held", reason: error.message };
    }
    const reason = error instanceof Error ? error.message : "unknown-projection-error";
    await persistOutcome(entry, steps, "pending", reason, now);
    return { status: "pending", reason };
  }
}

// ---------------------------------------------------------------------------
// Startup Reconcile（req 10）：まだChatScreen/app startupへは接続しない
// （テストから呼べるlibraryとして完成させるところまで）。
// ---------------------------------------------------------------------------

export interface ReconcileAllResult {
  done: number;
  pending: number;
  held: number;
}

/** `conversation`種別のpending outbox entryだけを対象に、1件ずつreconcileする。 */
export async function reconcilePendingConversations(env: ProjectionEnv): Promise<ReconcileAllResult> {
  const pending = await getPendingVaultOutboxEntries();
  const result: ReconcileAllResult = { done: 0, pending: 0, held: 0 };
  for (const entry of pending) {
    if (entry.recordType !== "conversation") continue;
    const outcome = await reconcileConversationOutboxEntry(env, entry);
    result[outcome.status] += 1;
  }
  return result;
}

// ===========================================================================
// Memory day-file Projection（新保存基盤 Phase 3-6）
//
// Conversationとの最大の違い：canonicalは個々のMemoryObject（1 record）だが、
// projection先（day-file）は複数recordを共有する。したがって「canonicalからday-file
// を丸ごと再生成して上書き」は禁止（req 1）——read existing day-file→parse members→
// 対象memberだけ比較→unknown membersを保持→safe merge→write→verify、という
// read-modify-writeを、対象memberの数だけ繰り返す設計にする。
// ===========================================================================

// ---------------------------------------------------------------------------
// req 5：Lock。同一day-fileへの複数member projectionが、互いのwriteを
// 消し合わない（lost update防止）よう、day単位の専用lockで直列化する。
// 既存のwithVaultRegistryLock/withHistoryIndexLock（vault.ts、非export）と
// 同じ`navigator.locks`パターンをこのEngine専用のlock nameで再利用する
// （Phase 3-6はまだ本番write queueへ未接続のため、Engine自身の直列化が必要）。
// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// req 9：Memory version判定。
//
// ConversationのprefixチェックはMemoryへは使えない（turnsのような追記専用構造が
// 無いため）。day-fileの各member entryは`memoryObjectToMarkdown`でシリアライズ
// される（`serializeMemoryDayFile`参照）ため、「same」はConversationと同じく
// 全文一致で判定する。
//
// 「legitimate successor」はcontent（捕捉した事実の本文）が一致していることを
// 必須とする——content以外（summary・types・keywords・links・themeIds・
// personIds・emotionIds・goalIds・ideaIds・eventIds・topicId・
// evidenceQuotes・personMentions・topicEvents・profileClaims・metadata等）は
// Tsumugi自身の後続処理（topic付与・person mention紐付け・感情/目標/アイデア/
// 出来事抽出・evidence検証等）が事実を変えずに随時更新しうる項目であり、
// これらだけが変化した更新は「証明できないupdateの無理な上書き」には当たらない。
// 一方、content自体が変わっている場合は、Tsumugi自身の後続処理が本文を書き換える
// 設計にはなっていない以上、正当な更新か外部編集かをこの判定だけでは区別できない
// ため、安全側でconflictとして保留する（Conversationのturn内容保護と同じ考え方）。
// ---------------------------------------------------------------------------

/**
 * Memoryの「同じ」「Registryのmember hash」「最終verify」の共通の比較基準（`isMemorySame` / migration / final verify / memberHashesが全てこれを使う）。
 * 直列化は従来どおり厳密に比べるが、`metadata.sourceType`だけは、パーサがVault上で行う推定（未設定→`source`から推定）と
 * 同じ`normalizedSourceType`で両側を揃えてから直列化する。canonicalの未設定とパーサの推定値の差を意味差として扱わないためで、
 * 他の項目・明示されたsourceTypeの本当の差は従来どおり不一致になる。実際にVaultへ書くMarkdown（`memoryObjectToMarkdown`）は変えない。
 */
function memoryEntryMarkdown(m: MemoryObject): string {
  return memoryObjectToMarkdown({ ...m, metadata: { ...m.metadata, sourceType: normalizedSourceType(m.metadata.source, m.metadata.sourceType) as MemoryObject["metadata"]["sourceType"] } });
}

/** Registryのmember hashは、新しい保存（`memoryEntryMarkdown`）と従来の書き込み（`memoryObjectToMarkdown`）のどちらの形でも書かれている。
 * 本文末尾の「関連：」表示セクション導入前に書かれたhash（セクション無しの形）も同じ記録の版として受け入れる。 */
function memberHashMatches(stored: unknown, member: MemoryObject): boolean {
  if (typeof stored !== "string") return false;
  const normalized = { ...member, metadata: { ...member.metadata, sourceType: normalizedSourceType(member.metadata.source, member.metadata.sourceType) as MemoryObject["metadata"]["sourceType"] } };
  return stored === hashVaultText(memoryEntryMarkdown(member))
    || stored === hashVaultText(memoryObjectToMarkdown(member))
    || stored === hashVaultText(memoryObjectToMarkdownWithoutRelatedLinks(normalized))
    || stored === hashVaultText(memoryObjectToMarkdownWithoutRelatedLinks(member));
}

export function isMemorySame(onDisk: MemoryObject, canonical: MemoryObject): boolean {
  return memoryEntryMarkdown(onDisk) === memoryEntryMarkdown(canonical);
}

/**
 * Temporal Phase 1A.5：「statedAtだけが欠落している」Vault member（canonicalをVaultへ再投影してよいsafe successor）。
 * 旧build（statedAtを知らないparser）が日ファイルを読み直して書くと、同じ日の全memberからstatedAtが落ちる。それを、
 * 新しいbuildのProjectionが、他の何も壊さずに復元できるようにする。
 *
 * 条件（全て満たす場合だけtrue）：
 * - canonicalにvalidなstatedAtがある（日時のvalidationはPhase 1Aのserializer/parserと同じ`validStatedAt`を使う）
 * - Vault memberにvalidなstatedAtが無い
 * - canonicalからstatedAtだけを除いた直列化（`memoryEntryMarkdown`）が、Vault memberの直列化と**完全一致**する
 *   ——content・summary・keywords・evidenceQuotes・eventTime・topicId・person/profile/topic・createdAt・updatedAt等、
 *   Markdownに書かれる他の項目が1つでも違えば成立しない（statedAtを比較から単純に除外するのとは違う）。
 * 逆方向（canonicalに無く、Vaultにある）と、両側に別の値がある場合は成立しない。
 */
export function isMemoryStatedAtOnlyMissing(onDisk: MemoryObject, canonical: MemoryObject): boolean {
  if (validStatedAt(canonical.statedAt) === undefined) return false;
  if (validStatedAt(onDisk.statedAt) !== undefined) return false;
  return memoryEntryMarkdown(onDisk) === memoryEntryMarkdown({ ...canonical, statedAt: undefined });
}

/**
 * Phase 3-6のmigration（vaultProductionMigration.ts）もこの判定を共有する（二重実装しない）。
 *
 * `date`は日付部分（`YYYY-MM-DD`）だけをMarkdown frontmatterへ書く
 * （`memoryObjectToMarkdown`）ため、`onDisk`（day-fileから読み直した実体）の`date`は
 * 常に時刻部分が`T00:00:00.000Z`へ正規化済みになる。`canonical`（IndexedDB上の値、
 * 例：会話開始時刻など元の時刻を保持している場合がある）とここを完全一致で比較すると、
 * 内容として同一のmemberが時刻精度の違いだけでconflict誤判定される
 * （`decideAndProjectMemoryHistory`で発見した同じ根本原因）。日付部分だけを比較する。
 */
export function isMemoryLegitimateSuccessor(onDisk: MemoryObject, canonical: MemoryObject): boolean {
  if (onDisk.id !== canonical.id) return false;
  // Temporal Phase 1A.5：Vault側にあるstatedAt（Memory.statedAt）を、canonicalが同じ値で持っていない限り、successorとして
  // 上書きして消さない（canonicalにstatedAtが無い／別の値の場合）。updatedAtが新しくても同じ。Vaultの方が情報が多い可能性があるため、
  // conflict / HOLD（安全側）に残す。statedAtを持つMemoryがまだ無い間は、この条件は常に偽で挙動は変わらない。
  const vaultStatedAt = validStatedAt(onDisk.statedAt);
  if (vaultStatedAt !== undefined && validStatedAt(canonical.statedAt) !== vaultStatedAt) return false;
  // 人物基本事実シート v1：Vault側にある基本事実claimを、canonicalが同じidで持っていない限り、
  // successorとして上書きして消さない（基本事実を知らない旧buildが書き戻したcanonicalで
  // 記録が失われないように。statedAtと同じ保護。conflict / HOLDの安全側に残す）。
  const vaultFactIds = (onDisk.personFactClaims ?? []).map((c) => c.id);
  if (vaultFactIds.length > 0) {
    const canonicalFactIds = new Set((canonical.personFactClaims ?? []).map((c) => c.id));
    if (vaultFactIds.some((id) => !canonicalFactIds.has(id))) return false;
  }
  // Temporal Phase 1A.5：statedAtだけが欠落したVault memberは、canonicalから再投影できる安全なsuccessor（下記）。
  if (isMemoryStatedAtOnlyMissing(onDisk, canonical)) return true;
  if (onDisk.date.slice(0, 10) !== canonical.date.slice(0, 10)) return false;
  if (onDisk.createdAt !== canonical.createdAt) return false;
  if (onDisk.content !== canonical.content) return false;
  return canonical.updatedAt > onDisk.updatedAt;
}

// ---------------------------------------------------------------------------
// req 2〜4：member単位の判定とsafe merge
// ---------------------------------------------------------------------------

export const memoryDayFilePath = (m: MemoryObject) => `Memories/${dayFileNameFor(m.date)}`;

export type MemoryMemberVerdictKind = "create" | "append" | "no-op" | "update";

interface MemoryMergeResult {
  path: string;
  verdict: MemoryMemberVerdictKind;
  /** merge後のday-file全member（既知canonical＋未知member。安定した順序＝createdAt昇順）。 */
  finalMembers: MemoryObject[];
  finalContent: string;
}

/**
 * 対象1 memberを、day-fileの現在の実体へ安全にmergeする。既存の未知member
 * （IndexedDBに存在しないid）は一切削除しない（req 3、最重要）。呼び出しの
 * たびに必ずday-fileを読み直す（`withMemoryDayFileLock`と組み合わせることで、
 * req 4の「常に最新実体を基準にする」を満たす）。
 */
async function mergeMemoryIntoDayFile(env: ProjectionEnv, canonical: MemoryObject, path: string): Promise<MemoryMergeResult> {
  const read = await readTextAt(env, path);
  if (read.state === "error") throw new ProjectionConflictError("memory-dayfile-unreadable");

  const registered = await readRegisteredMemberHashes(env, canonical.date.slice(0, 10), path);
  const plan = planDayFileMemberWrite(read.state === "ok" ? read.text : null, canonical, {
    isSame: isMemorySame,
    isSuccessor: isMemoryLegitimateSuccessor,
    isRegisteredVersion: (onDisk) => memberHashMatches(registered[onDisk.id], onDisk),
  });
  if (plan.kind === "refuse") throw new ProjectionConflictError(plan.reason);

  if (plan.kind === "write") {
    const { dir, fileName } = await dirAndFileNameFor(env.root, path, true);
    try {
      await writing(env, () => vaultProjectionPrimitives.writeFileInDir(dir, fileName, plan.content, "projection memory day-file"));
    } catch (error) {
      throw new ProjectionRetryableError(error instanceof Error ? error.message : "memory-dayfile-write-failed");
    }
  }

  return { path, verdict: plan.kind === "write" ? plan.verdict : "no-op", finalMembers: plan.members, finalContent: plan.content };
}

/** Registryに記録された、その日の記録ごとのハッシュ（読めない・無いときは空。証明できないだけで、書いてよいことにはならない） */
async function readRegisteredMemberHashes(env: ProjectionEnv, day: string, path: string): Promise<Obj> {
  const registryKey = dayFileRegistryKey(day);
  const read = await readJsonAt(env, registryShardPath(vaultRegistryBucketOf(registryKey)));
  if (read.state !== "ok" || !isObj(read.value.records) || !isObj(read.value.files) || read.value.records[registryKey] !== path) return {};
  const entry = read.value.files[path];
  return isObj(entry) && entry.status !== "conflict" && isObj(entry.memberHashes) ? entry.memberHashes : {};
}

// ---------------------------------------------------------------------------
// req 6：Registry。memberIds/memberHashesは、最終day-file実体（known+unknown
// member全員）から構築する——対象memberだけを直す際に、他member（未知member含む）
// のRegistry情報を落とさない。
// ---------------------------------------------------------------------------

async function decideAndProjectMemoryRegistry(env: ProjectionEnv, path: string, finalMembers: MemoryObject[], finalContent: string, targetId: string, fileWritten: boolean): Promise<void> {
  const day = finalMembers[0]?.date.slice(0, 10) ?? "";
  const registryKey = dayFileRegistryKey(day);
  const bucket = vaultRegistryBucketOf(registryKey);
  const shardPath = registryShardPath(bucket);
  const read = await readJsonAt(env, shardPath);
  if (read.state === "error") throw new ProjectionConflictError("registry-unreadable");
  const records = read.state === "ok" && isObj(read.value.records) ? (read.value.records as Record<string, unknown>) : {};
  const files = read.state === "ok" && isObj(read.value.files) ? (read.value.files as Record<string, unknown>) : {};
  const currentPath = records[registryKey];

  const memberIds = finalMembers.map((m) => m.id);
  const memberHashes = await nextMemberHashes(typeof currentPath === "string" && isObj(files[currentPath]) ? (files[currentPath] as Obj).memberHashes : undefined, finalMembers, targetId, (m) => hashVaultText(memoryEntryMarkdown(m)), async (m) => {
    const device = await getMemoryObject(m.id);
    return !device || isMemorySame(m, device);
  });
  // contentHashはRegistryの規則（LF正規化形のハッシュ）で記録する。finalContentは、planがno-opのときは実ファイルの生テキスト（CRLFのことがある）であり、そのままハッシュすると基準が生ハッシュへ置き換わってしまう（N-2と同型の汚染。ラウンド7の間接経路監査 N-4）
  const expected = { recordType: "memory-day" as const, mtime: 0, size: 0, contentHash: hashVaultText(finalContent.replace(/\r\n/g, "\n")), memberIds, memberHashes, status: "ok" as const };

  const currentEntry = typeof currentPath === "string" ? files[currentPath] : undefined;
  const alreadyCorrect =
    currentPath === path &&
    isObj(currentEntry) &&
    currentEntry.recordType === expected.recordType &&
    currentEntry.contentHash === expected.contentHash &&
    currentEntry.status === "ok" &&
    Array.isArray(currentEntry.memberIds) &&
    sameStringSet(currentEntry.memberIds as unknown[], memberIds) &&
    isObj(currentEntry.memberHashes) &&
    memberIds.every((id) => (currentEntry.memberHashes as Obj)[id] === memberHashes[id]);
  if (alreadyCorrect && !fileWritten) return;
  // the file stat is only needed when the Registry row has to be written: an already-correct row is decided without it (one operation less per record)
  const { dir, fileName } = await dirAndFileNameFor(env.root, path, false);
  let stat: { mtime: number; size: number };
  try {
    stat = await vaultProjectionPrimitives.readVaultFileStat(dir, fileName);
  } catch (error) {
    throw new ProjectionRetryableError(error instanceof Error ? error.message : "memory-dayfile-stat-failed");
  }
  Object.assign(expected, { mtime: stat.mtime, size: stat.size });

  try {
    await writing(env, () => vaultProjectionPrimitives.upsertVaultRegistryRecord(env.root, { registryKey, path, ...expected }));
  } catch (error) {
    throw new ProjectionRetryableError(error instanceof Error ? error.message : "registry-write-failed");
  }
}

function sameStringSet(a: unknown[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  return b.every((x) => setA.has(x));
}

/** 配列の要素順序まで一致するかを見る（`types`は保存時に順序が保たれる前提のため）。 */
function sameStringArray(a: unknown, b: unknown[]): boolean {
  if (!Array.isArray(a)) return false;
  if (a.length !== b.length) return false;
  return a.every((x, i) => x === b[i]);
}

// ---------------------------------------------------------------------------
// index.json：対象canonical memberの自分自身のid→pathだけを確認・更新する
// （他memberのentryには一切触れない。updateIndex自体がread-modify-writeで
// 他keyを保護する）。
// ---------------------------------------------------------------------------

async function decideAndProjectMemoryIndex(env: ProjectionEnv, canonical: MemoryObject, path: string): Promise<void> {
  const read = await readJsonAt(env, INDEX_PATH);
  assertManagedIndexReadable(read, isVaultIndexShape, "index-unreadable");
  const current = read.state === "ok" ? read.value[canonical.id] : undefined;
  if (current === path) return;
  try {
    await writing(env, () => vaultProjectionPrimitives.updateIndex(env.root, canonical.id, path));
  } catch (error) {
    throw managedIndexWriteError(error, "index-write-failed");
  }
}

// ---------------------------------------------------------------------------
// req 7：History。day-fileの最終実体（known+unknown member全員）からnormalMemories
// 行を再構築する——`updateHistoryIndex`自体が絶対値書き込みで、対象日のnormalMemories
// 配列以外（同じ日のconversations/reflections行、他の日・他の月）には一切触れない
// （Recovery B1の「対象外rowを変更しない」と同じ既存の安全性を、この同じprimitiveの
// 再利用によってそのまま引き継ぐ）。
// ---------------------------------------------------------------------------

async function decideAndProjectMemoryHistory(env: ProjectionEnv, day: string, finalMembers: MemoryObject[]): Promise<void> {
  const monthPath = historyMonthPath(day);
  const monthRead = await readJsonAt(env, monthPath);
  assertManagedIndexReadable(monthRead, isHistoryMonthIndexShape, "history-unreadable");
  const metaRead = await readJsonAt(env, HISTORY_META_PATH);
  assertManagedIndexReadable(metaRead, isHistoryMetaShape, "history-meta-unreadable");
  // `date`は日付部分だけをMarkdown frontmatterへ書く（`memoryObjectToMarkdown`）ため、
  // day-fileから再読み込みしたmember（`mergeMemoryIntoDayFile`がparse経由で返す既存member）
  // の`date`は常に`T00:00:00.000Z`へ正規化済みになる。一方、まだ一度もday-fileへ
  // 書かれていない直近canonical（`finalMembers`に含まれる、たった今追加/更新した
  // member）は、IndexedDB上の`date`（会話開始時刻等、時刻付きの場合がある）を
  // そのまま持つ。この2つの由来が混在するmemberの間で`date`の粒度が食い違うと、
  // 同じ内容のはずのHistory rowが「毎回変化した」と誤判定され、無限にrewriteし続ける
  // （実際にProjection Memory B/Rのmutation testingで検出：2回目の何もしないはずの
  // reconcileで、この不一致だけを理由にHistory月ファイルが再書き込みされていた）。
  // 呼び出し元の由来に関わらず、ここで一律に日付部分だけへ正規化することで、
  // 常に同じ値へ収束させる（真の冪等性。Invariant 3）。
  const rows = finalMembers.map((m) => ({ id: m.id, types: m.types, preview: truncateHistoryPreview(m.summary), createdAt: m.createdAt, date: `${m.date.slice(0, 10)}T00:00:00.000Z` }));
  const update: HistoryIndexUpdate = { kind: "memory", day, normalMemories: rows };
  if (historyAlreadyExact(monthRead, metaRead, update)) return;
  try {
    await writing(env, () => vaultProjectionPrimitives.updateHistoryIndex(env.root, update));
  } catch (error) {
    throw managedIndexWriteError(error, "history-write-failed");
  }
}

// ---------------------------------------------------------------------------
// req 10：final verify。対象memberについて、doneにする前に必ずday-file・Registry・
// index・Historyが実際に整合していることを確認する。
// ---------------------------------------------------------------------------

async function finalVerifyMemory(env: ProjectionEnv, canonical: MemoryObject, path: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  const dayRead = await readTextAt(env, path);
  if (dayRead.state !== "ok") return { ok: false, reason: "verify-memory-dayfile-missing" };
  const members = parseMemoryDayFile(dayRead.text);
  const member = members.find((m) => m.id === canonical.id);
  if (!member || memoryEntryMarkdown(member) !== memoryEntryMarkdown(canonical)) return { ok: false, reason: "verify-memory-member-mismatch" };

  const day = canonical.date.slice(0, 10);
  const registryKey = dayFileRegistryKey(day);
  const bucket = vaultRegistryBucketOf(registryKey);
  const registryRead = await readJsonAt(env, registryShardPath(bucket));
  if (registryRead.state !== "ok") return { ok: false, reason: "verify-registry-missing" };
  const records = isObj(registryRead.value.records) ? registryRead.value.records : {};
  const files = isObj(registryRead.value.files) ? registryRead.value.files : {};
  const entry = records[registryKey] === path ? files[path] : undefined;
  if (!isObj(entry) || entry.status !== "ok" || !isObj(entry.memberHashes) || (entry.memberHashes as Obj)[canonical.id] !== hashVaultText(memoryEntryMarkdown(canonical))) {
    return { ok: false, reason: "verify-registry-mismatch" };
  }

  const indexRead = await readJsonAt(env, INDEX_PATH);
  if (indexRead.state !== "ok" || indexRead.value[canonical.id] !== path) return { ok: false, reason: "verify-index-mismatch" };

  const historyRead = await readJsonAt(env, historyMonthPath(day));
  if (historyRead.state !== "ok") return { ok: false, reason: "verify-history-missing" };
  const days = isObj(historyRead.value.days) ? historyRead.value.days : {};
  const dayEntry = days[day];
  const row = isObj(dayEntry) && Array.isArray(dayEntry.normalMemories) ? dayEntry.normalMemories.find((r) => isObj(r) && r.id === canonical.id) : undefined;
  if (!isObj(row) || row.preview !== truncateHistoryPreview(canonical.summary) || !sameStringArray(row.types, canonical.types)) return { ok: false, reason: "verify-history-mismatch" };

  return { ok: true };
}

// ---------------------------------------------------------------------------
// 公開API
// ---------------------------------------------------------------------------

/**
 * outbox entry 1件（1 canonical MemoryObject）を、実際にVaultへ収束させる。
 *
 * req 8（conflict isolation）：day-file内の他memberが本当のconflictであっても、
 * このmemberの安全なrepairを妨げない——`mergeMemoryIntoDayFile`は対象memberだけを
 * 判定し、他memberはunknown/preservedとしてそのまま素通りする（他memberの内容比較・
 * conflict判定はこの関数の責務ではない。他member自身のoutbox entryが別途あれば、
 * その member自身のreconcile呼び出しが独立して判定する）。read-modify-write +
 * final verifyの組み合わせにより、「対象memberだけの安全なrepair」であることを
 * 実行のたびに証明してからdoneにする（証明できなければpending/heldのまま。
 * day-file単位で一律holdにはしない——1 memberのconflict/一時失敗が、同じ
 * day-fileの他の安全なmemberの収束を妨げないため）。
 */
export async function reconcileMemoryOutboxEntry(env: ProjectionEnv, entry: VaultOutboxEntry): Promise<ReconcileConversationResult> {
  const now = (env.now ?? (() => new Date().toISOString()))();
  const steps = emptySteps();
  // 書き込み対象キーはentryごとに設定し直す（`writeTargetKeys`のコメント参照）。
  writeTargetKeys.delete(env);
  const canonical = await getMemoryObject(entry.recordId);
  const givenUpAtStart = await saveGivenUpOutcome(entry, now, canonical?.updatedAt ?? null);
  if (givenUpAtStart) return givenUpAtStart;

  if (!(await vaultIdentityMatches(env))) {
    await persistOutcome(entry, steps, "held", "vault-identity-mismatch", now);
    return { status: "held", reason: "vault-identity-mismatch" };
  }

  if (!canonical) {
    await persistOutcome(entry, steps, "held", "canonical-record-missing", now);
    return { status: "held", reason: "canonical-record-missing" };
  }
  // 単位4-1 §2.5/§6.3：利用停止中・Source状態未確認のメモ由来Memoryは書き戻さない。
  // 有効化・確認が済めば db 側が自動で再キューする（注意喚起・状態集計には数えない）。
  const noteBlock = await noteWriteBackBlockNow(canonical);
  if (noteBlock) {
    await persistOutcome(entry, steps, "held", noteBlock, now);
    return { status: "held", reason: noteBlock };
  }
  // Issue #69対応（遅延着地）：同じday-fileへのlegacy書き込みの残り処理がある
  // 間は、そのdayを書かない（Conversation版と同じ理由。対象はday-file単位）。
  if (await hasDetachedVaultWriteInFlightAnyTab(`memory-day:${canonical.date.slice(0, 10)}`) || await hasRecoveryWriteInFlight()) {
    return { status: "pending", reason: "vault-write-in-flight" };
  }
  // 以後の書き込みはこのday-fileのキーの残り処理として追跡する（ラウンド6）。
  writeTargetKeys.set(env, `memory-day:${canonical.date.slice(0, 10)}`);
  if (canonical.updatedAt !== entry.recordUpdatedAt) {
    // Issue #69：台帳＋day-file memberの完全一致が証明できる場合に限り前進させる。
    if (!(await tryAdvanceStaleMemoryEntry(env, entry, canonical))) {
      await persistOutcome(entry, steps, "pending", "outbox-entry-stale", now);
      return { status: "pending", reason: "outbox-entry-stale" };
    }
  }

  const path = memoryDayFilePath(canonical);
  const day = canonical.date.slice(0, 10);

  try {
    const merge = await withMemoryDayFileLock(day, () => mergeMemoryIntoDayFile(env, canonical, path));
    steps.markdown = "done";

    await decideAndProjectMemoryRegistry(env, merge.path, merge.finalMembers, merge.finalContent, canonical.id, merge.verdict !== "no-op");
    steps.registry = "done";

    await decideAndProjectMemoryIndex(env, canonical, path);
    steps.index = "done";

    await decideAndProjectMemoryHistory(env, day, merge.finalMembers);
    steps.history = "done";

    const verify = await finalVerifyMemory(env, canonical, path);
    if (!verify.ok) {
      await persistOutcome(entry, steps, "pending", verify.reason, now);
      return { status: "pending", reason: verify.reason };
    }

    await persistOutcome(entry, steps, "done", null, now);
    return { status: "done" };
  } catch (error) {
    if (error instanceof ProjectionConflictError) {
      await persistOutcome(entry, steps, "held", error.message, now);
      return { status: "held", reason: error.message };
    }
    const reason = error instanceof Error ? error.message : "unknown-projection-error";
    await persistOutcome(entry, steps, "pending", reason, now);
    return { status: "pending", reason };
  }
}

/** `memory`種別のpending outbox entryだけを対象に、1件ずつreconcileする。まだ本番未接続。 */
export async function reconcilePendingMemories(env: ProjectionEnv): Promise<ReconcileAllResult> {
  const pending = await getPendingVaultOutboxEntries();
  const result: ReconcileAllResult = { done: 0, pending: 0, held: 0 };
  for (const entry of pending) {
    if (entry.recordType !== "memory") continue;
    const outcome = await reconcileMemoryOutboxEntry(env, entry);
    result[outcome.status] += 1;
  }
  return result;
}

// ===========================================================================
// 1 canonical = 1 fileの汎用engine（新保存基盤 Phase 3-7）
//
// Reflection・Sourceはどちらも「1 canonical record = 1 Vault file」であり、
// Conversationと同じ安全モデル（read→compare→decide→project→verify）がそのまま
// 成立する。record typeごとの違い（path・registryKeyの作り方・Markdown
// シリアライズ／パース・「legitimate successor」の意味・Historyを持つかどうか）
// だけを`SingleFileRecordConfig`という設定オブジェクトへ吸収し、実際のdecide/
// project/verifyロジックは1つだけ実装する（Conversation固有の既存関数
// `decideMarkdown`等は、既にtest済みの経路を壊さないためそのまま残す——
// この汎用engineが後からConversationを飲み込むことはしない）。
// ===========================================================================

export interface SingleFileRecordConfig<T extends { id: string; createdAt: string; updatedAt: string }> {
  recordType: "reflection" | "source";
  pathFor: (canonical: T) => string;
  registryKeyFor: (canonical: T) => string;
  toMarkdown: (record: T) => string;
  /** parse不能は`null`を返すこと（Sourceの`parseSourceMarkdown`は例外を投げるため、configの実装側でtry/catchしてnullへ変換する）。 */
  parseMarkdown: (text: string) => T | null;
  /**
   * `null`は「legitimate successor概念自体が存在しない」ことを意味する
   * （内容が一致しない全てのケースを無条件でconflictとして扱う）。
   * successor判定がtrueでも上書き可否は決まらず、`singleFileRewriteIsSafe`の
   * Registry hash証明（実ファイル＝Tsumugiが最後に書いた版）を別途要求する。
   */
  isLegitimateSuccessor: ((onDisk: T, canonical: T) => boolean) | null;
  /**
   * Extra overwrite refusal checked before the successor rule (Source deletion
   * marker guard, unit 4-2): true means the on-disk copy must not be overwritten
   * by this background projection even as a legitimate successor; held as conflict.
   */
  overwriteRefused?: (onDisk: T, canonical: T) => Promise<boolean>;
  /** Historyへ計上するrecord type（Reflectionのみ）。Sourceは存在しないため省略する。 */
  historyRowFor?: (canonical: T) => { day: string; preview: string; createdAt: string };
  getCanonical: (id: string) => Promise<T | undefined>;
}

type SingleFileMarkdownVerdict<T> =
  | { kind: "create" | "update"; path: string }
  | { kind: "no-op"; path: string; onDisk: T };

async function decideSingleFileMarkdown<T extends { id: string; createdAt: string; updatedAt: string }>(
  env: ProjectionEnv,
  canonical: T,
  registryPath: string | undefined,
  config: SingleFileRecordConfig<T>
): Promise<SingleFileMarkdownVerdict<T>> {
  const path = registryPath ?? config.pathFor(canonical);
  const expectedContent = config.toMarkdown(canonical);
  const read = await readTextAt(env, path);
  if (read.state === "error") throw new ProjectionConflictError(`${config.recordType}-markdown-unreadable`);
  if (read.state === "absent") {
    if (registryPath && (await findRecordInVault(env.root, canonical.id)) !== "absent") throw new ProjectionRetryableError("markdown-moved");
    return { kind: "create", path };
  }
  const parsed = config.parseMarkdown(read.text);
  if (read.text === expectedContent) return { kind: "no-op", path, onDisk: parsed ?? canonical };
  // 「関連：」表示セクションの無い旧形式Memory（振り返り）は、セクションだけを
  // 付けた形が期待内容と一致すれば同じ内容（形式の版の違いだけでconflictにしない）。
  if (memoryRelatedLinksUpgradeForm(read.text) === expectedContent) return { kind: "no-op", path, onDisk: parsed ?? canonical };
  if (!parsed) throw new ProjectionConflictError(`${config.recordType}-markdown-unreadable`);
  if (config.overwriteRefused && await config.overwriteRefused(parsed, canonical)) {
    throw new ProjectionConflictError(`${config.recordType}-markdown-conflict`);
  }
  if (config.isLegitimateSuccessor && config.isLegitimateSuccessor(parsed, canonical)) {
    if (!singleFileRewriteIsSafe(read.text, expectedContent, { hash: hashVaultText, registeredHash: await registeredContentHash(env, config.registryKeyFor(canonical), path), evolvingKeys: MEMORY_EVOLVING_KEYS, body: "same", reserialized: config.toMarkdown(parsed) })) throw new ProjectionConflictError(`${config.recordType}-markdown-edited-conflict`);
    return { kind: "update", path };
  }
  throw new ProjectionConflictError(`${config.recordType}-markdown-conflict`);
}

async function projectSingleFileMarkdown<T extends { id: string; createdAt: string; updatedAt: string }>(
  env: ProjectionEnv,
  canonical: T,
  verdict: SingleFileMarkdownVerdict<T>,
  config: SingleFileRecordConfig<T>
): Promise<void> {
  if (verdict.kind === "no-op") return;
  const { dir, fileName } = await dirAndFileNameFor(env.root, verdict.path, true);
  try {
    await writing(env, () => vaultProjectionPrimitives.writeFileInDir(dir, fileName, config.toMarkdown(canonical), `projection ${config.recordType}`));
  } catch (error) {
    throw new ProjectionRetryableError(error instanceof Error ? error.message : `${config.recordType}-write-failed`);
  }
}

async function decideAndProjectSingleFileRegistry<T extends { id: string; createdAt: string; updatedAt: string }>(
  env: ProjectionEnv,
  canonical: T,
  path: string,
  config: SingleFileRecordConfig<T>,
  fileWritten: boolean
): Promise<void> {
  const registryKey = config.registryKeyFor(canonical);
  const bucket = vaultRegistryBucketOf(registryKey);
  const shardPath = registryShardPath(bucket);
  const read = await readJsonAt(env, shardPath);
  if (read.state === "error") throw new ProjectionConflictError("registry-unreadable");
  const records = read.state === "ok" && isObj(read.value.records) ? (read.value.records as Record<string, unknown>) : {};
  const files = read.state === "ok" && isObj(read.value.files) ? (read.value.files as Record<string, unknown>) : {};
  const currentPath = records[registryKey];
  const content = config.toMarkdown(canonical);
  // RegistryのcontentHashはLF正規化形のハッシュ（A-02の規則）。本文にCRLFを
  // 含む記録でも、記録側と最終検証側で同じ正規化を使う。
  // 「関連：」表示セクションの無い旧形式ファイルがno-opで残る場合は、新形式
  // 直列化ではなく実ファイル（LF正規化形）のhashを記録する。実体と違うhashを
  // 記録すると、最終検証が一致せず保留が解けなくなるため。
  let expectedHash = hashVaultText(content.replace(/\r\n/g, "\n"));
  if (!fileWritten) {
    const physical = await readTextAt(env, path);
    if (physical.state === "ok" && physical.text !== content && memoryRelatedLinksUpgradeForm(physical.text) === content) {
      expectedHash = hashVaultText(physical.text.replace(/\r\n/g, "\n"));
    }
  }
  const expected = { recordType: config.recordType, mtime: 0, size: 0, contentHash: expectedHash, memberIds: [registryKey], status: "ok" as const };
  const currentEntry = typeof currentPath === "string" ? files[currentPath] : undefined;
  const alreadyCorrect =
    currentPath === path &&
    isObj(currentEntry) &&
    currentEntry.recordType === expected.recordType &&
    currentEntry.contentHash === expected.contentHash &&
    currentEntry.status === "ok" &&
    Array.isArray(currentEntry.memberIds) &&
    currentEntry.memberIds.length === 1 &&
    currentEntry.memberIds[0] === registryKey;
  if (alreadyCorrect && !fileWritten) return;
  // the file stat is only needed when the Registry row has to be written
  const { dir, fileName } = await dirAndFileNameFor(env.root, path, false);
  let stat: { mtime: number; size: number };
  try {
    stat = await vaultProjectionPrimitives.readVaultFileStat(dir, fileName);
  } catch (error) {
    throw new ProjectionRetryableError(error instanceof Error ? error.message : `${config.recordType}-stat-failed`);
  }
  Object.assign(expected, { mtime: stat.mtime, size: stat.size });
  try {
    await writing(env, () => vaultProjectionPrimitives.upsertVaultRegistryRecord(env.root, { registryKey, path, ...expected }));
  } catch (error) {
    throw new ProjectionRetryableError(error instanceof Error ? error.message : "registry-write-failed");
  }
}

async function decideAndProjectSingleFileIndex<T extends { id: string }>(env: ProjectionEnv, canonical: T, path: string): Promise<void> {
  const read = await readJsonAt(env, INDEX_PATH);
  assertManagedIndexReadable(read, isVaultIndexShape, "index-unreadable");
  const current = read.state === "ok" ? read.value[canonical.id] : undefined;
  if (current === path) return;
  try {
    await writing(env, () => vaultProjectionPrimitives.updateIndex(env.root, canonical.id, path));
  } catch (error) {
    throw managedIndexWriteError(error, "index-write-failed");
  }
}

/** Historyを持つrecord type（Reflection）専用。Sourceはこの関数自体を呼ばない。 */
async function decideAndProjectSingleFileHistory<T extends { id: string; createdAt: string; updatedAt: string }>(
  env: ProjectionEnv,
  canonical: T,
  config: SingleFileRecordConfig<T>
): Promise<void> {
  const row = config.historyRowFor!(canonical);
  const monthPath = historyMonthPath(row.day);
  const monthRead = await readJsonAt(env, monthPath);
  assertManagedIndexReadable(monthRead, isHistoryMonthIndexShape, "history-unreadable");
  const metaRead = await readJsonAt(env, HISTORY_META_PATH);
  assertManagedIndexReadable(metaRead, isHistoryMetaShape, "history-meta-unreadable");
  const update: HistoryIndexUpdate = { kind: "reflection", id: canonical.id, day: row.day, preview: row.preview, createdAt: row.createdAt };
  if (historyAlreadyExact(monthRead, metaRead, update)) return;
  try {
    await writing(env, () => vaultProjectionPrimitives.updateHistoryIndex(env.root, update));
  } catch (error) {
    throw managedIndexWriteError(error, "history-write-failed");
  }
}

async function finalVerifySingleFile<T extends { id: string; createdAt: string; updatedAt: string }>(
  env: ProjectionEnv,
  canonical: T,
  path: string,
  config: SingleFileRecordConfig<T>
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const expectedContent = config.toMarkdown(canonical);
  const markdownRead = await readTextAt(env, path);
  // 「関連：」表示セクションの無い旧形式ファイルは、セクションだけを付けた形が
  // 期待内容と一致すれば同じ内容として検証を通す（no-opで残した実体を認める）。
  const physicalMatches = markdownRead.state === "ok"
    && (markdownRead.text === expectedContent || memoryRelatedLinksUpgradeForm(markdownRead.text) === expectedContent);
  if (!physicalMatches) return { ok: false, reason: `verify-${config.recordType}-markdown-mismatch` };

  const registryKey = config.registryKeyFor(canonical);
  const bucket = vaultRegistryBucketOf(registryKey);
  const registryRead = await readJsonAt(env, registryShardPath(bucket));
  if (registryRead.state !== "ok") return { ok: false, reason: "verify-registry-missing" };
  const records = isObj(registryRead.value.records) ? registryRead.value.records : {};
  const files = isObj(registryRead.value.files) ? registryRead.value.files : {};
  const entry = records[registryKey] === path ? files[path] : undefined;
  // RegistryのcontentHashは実ファイル（LF正規化形）のhashであること
  if (!isObj(entry) || entry.status !== "ok" || entry.contentHash !== hashVaultText(markdownRead.text.replace(/\r\n/g, "\n"))) return { ok: false, reason: "verify-registry-mismatch" };

  const indexRead = await readJsonAt(env, INDEX_PATH);
  if (indexRead.state !== "ok" || indexRead.value[canonical.id] !== path) return { ok: false, reason: "verify-index-mismatch" };

  if (config.historyRowFor) {
    const row = config.historyRowFor(canonical);
    const historyRead = await readJsonAt(env, historyMonthPath(row.day));
    if (historyRead.state !== "ok") return { ok: false, reason: "verify-history-missing" };
    const days = isObj(historyRead.value.days) ? historyRead.value.days : {};
    const dayEntry = days[row.day];
    const historyRow = isObj(dayEntry) && Array.isArray(dayEntry.reflections) ? dayEntry.reflections.find((r) => isObj(r) && r.id === canonical.id) : undefined;
    if (!isObj(historyRow) || historyRow.preview !== row.preview) return { ok: false, reason: "verify-history-mismatch" };
  }

  return { ok: true };
}

async function reconcileSingleFileOutboxEntry<T extends { id: string; createdAt: string; updatedAt: string }>(
  env: ProjectionEnv,
  entry: VaultOutboxEntry,
  config: SingleFileRecordConfig<T>
): Promise<ReconcileConversationResult> {
  const now = (env.now ?? (() => new Date().toISOString()))();
  const steps = emptySteps();
  // 書き込み対象キーはentryごとに設定し直す（`writeTargetKeys`のコメント参照）。
  writeTargetKeys.delete(env);
  const canonical = await config.getCanonical(entry.recordId);
  const givenUpAtStart = await saveGivenUpOutcome(entry, now, canonical?.updatedAt ?? null);
  if (givenUpAtStart) return givenUpAtStart;

  if (!(await vaultIdentityMatches(env))) {
    await persistOutcome(entry, steps, "held", "vault-identity-mismatch", now);
    return { status: "held", reason: "vault-identity-mismatch" };
  }

  if (!canonical) {
    await persistOutcome(entry, steps, "held", "canonical-record-missing", now);
    return { status: "held", reason: "canonical-record-missing" };
  }
  // Issue #69対応（遅延着地）：この記録へのlegacy書き込みの残り処理がある間は
  // 書かない（Conversation版と同じ理由。Reflectionの台帳キーは"memory"側）。
  if (await hasDetachedVaultWriteInFlightAnyTab(vaultSyncKeyFor(config.recordType === "reflection" ? "memory" : "source", canonical.id)) || await hasRecoveryWriteInFlight()) {
    return { status: "pending", reason: "vault-write-in-flight" };
  }
  // 以後の書き込みはこの記録のキーの残り処理として追跡する（ラウンド6）。
  writeTargetKeys.set(env, vaultSyncKeyFor(config.recordType === "reflection" ? "memory" : "source", canonical.id));
  const registryKey = config.registryKeyFor(canonical);
  const bucket = vaultRegistryBucketOf(registryKey);
  const registryPeek = await readJsonAt(env, registryShardPath(bucket));
  const registryPath =
    registryPeek.state === "ok" && isObj(registryPeek.value.records) && typeof registryPeek.value.records[registryKey] === "string"
      ? (registryPeek.value.records[registryKey] as string)
      : undefined;

  if (canonical.updatedAt !== entry.recordUpdatedAt) {
    // Issue #69：台帳＋実ファイルの完全一致が証明できる場合に限り前進させる。
    if (!(await tryAdvanceStaleSingleFileEntry(env, entry, canonical, config, registryPath))) {
      await persistOutcome(entry, steps, "pending", "outbox-entry-stale", now);
      return { status: "pending", reason: "outbox-entry-stale" };
    }
  }

  try {
    const markdownVerdict = await decideSingleFileMarkdown(env, canonical, registryPath, config);
    await projectSingleFileMarkdown(env, canonical, markdownVerdict, config);
    steps.markdown = "done";

    await decideAndProjectSingleFileRegistry(env, canonical, markdownVerdict.path, config, markdownVerdict.kind !== "no-op");
    steps.registry = "done";

    await decideAndProjectSingleFileIndex(env, canonical, markdownVerdict.path);
    steps.index = "done";

    if (config.historyRowFor) {
      await decideAndProjectSingleFileHistory(env, canonical, config);
      steps.history = "done";
    } else {
      steps.history = "not-needed";
    }

    const verify = await finalVerifySingleFile(env, canonical, markdownVerdict.path, config);
    if (!verify.ok) {
      await persistOutcome(entry, steps, "pending", verify.reason, now);
      return { status: "pending", reason: verify.reason };
    }

    await persistOutcome(entry, steps, "done", null, now);
    return { status: "done" };
  } catch (error) {
    if (error instanceof ProjectionConflictError) {
      await persistOutcome(entry, steps, "held", error.message, now);
      return { status: "held", reason: error.message };
    }
    const reason = error instanceof Error ? error.message : "unknown-projection-error";
    await persistOutcome(entry, steps, "pending", reason, now);
    return { status: "pending", reason };
  }
}

// ---------------------------------------------------------------------------
// Reflection：1record1file、`Memories/`配下（既存`writeMemoryObjectMarkdownImpl`の
// `isReflectionSummary`分岐と同じpath規則）。MemoryObjectそのものであり、Markdown
// シリアライズ／パースはnormal Memoryと完全に同一（`memoryObjectToMarkdown`／
// `parseMemoryObjectMarkdown`）。「legitimate successor」もPhase 3-6で定義した
// `isMemoryLegitimateSuccessor`をそのまま再利用する（req 2：ConversationのPrefix
// 判定を無理に流用せず、実データ構造＝MemoryObjectとしての判定を自然に適用した結果、
// Memory day-fileと同じ関数がそのまま使える）。
// ---------------------------------------------------------------------------

const reflectionConfig: SingleFileRecordConfig<MemoryObject> = {
  recordType: "reflection",
  pathFor: (r) => `Memories/${fileNameFor(r.id, r.date)}`,
  registryKeyFor: (r) => r.id,
  toMarkdown: memoryObjectToMarkdown,
  parseMarkdown: parseMemoryObjectMarkdown,
  isLegitimateSuccessor: isMemoryLegitimateSuccessor,
  historyRowFor: (r) => ({ day: r.date.slice(0, 10), preview: truncateHistoryPreview(r.summary), createdAt: r.createdAt }),
  getCanonical: getMemoryObject,
};

export async function reconcileReflectionOutboxEntry(env: ProjectionEnv, entry: VaultOutboxEntry): Promise<ReconcileConversationResult> {
  const canonical = await getMemoryObject(entry.recordId);
  const givenUp = await saveGivenUpOutcome(entry, (env.now ?? (() => new Date().toISOString()))(), canonical?.updatedAt ?? null);
  if (givenUp) return givenUp;
  if (canonical) {
    const noteBlock = await noteWriteBackBlockNow(canonical);
    if (noteBlock) {
      const now = (env.now ?? (() => new Date().toISOString()))();
      await persistOutcome(entry, emptySteps(), "held", noteBlock, now);
      return { status: "held", reason: noteBlock };
    }
  }
  return reconcileSingleFileOutboxEntry(env, entry, reflectionConfig);
}

export async function reconcilePendingReflections(env: ProjectionEnv): Promise<ReconcileAllResult> {
  const pending = await getPendingVaultOutboxEntries();
  const result: ReconcileAllResult = { done: 0, pending: 0, held: 0 };
  for (const entry of pending) {
    if (entry.recordType !== "reflection") continue;
    const outcome = await reconcileReflectionOutboxEntry(env, entry);
    result[outcome.status] += 1;
  }
  return result;
}

// ---------------------------------------------------------------------------
// Source：1record1file、`Sources/`配下。`Metadata`を持たない最小構成のため
// Historyを持たない（`writeSourceMarkdownImpl`にHistory呼び出しが無いのと同じ）。
// 入り口再編・単位2（「書き留める」メモの編集）で successor 判定を新設した：
// 同一id/createdAt/sourceType/attachmentIdでcanonicalのupdatedAtが厳密に新しい
// 版だけを正当な後継とし、それでも上書きは`decideSingleFileMarkdown`の
// `singleFileRewriteIsSafe`（Registry hashと実ファイルの一致証明）を通った
// 場合だけに限る。外部編集・未登録の差異は従来どおりheld（conflict）で、
// 既存インポートSourceのedited/conflictでもデータを失わない。
// ---------------------------------------------------------------------------

const sourceConfig: SingleFileRecordConfig<Source> = {
  recordType: "source",
  pathFor: (s) => `Sources/${fileNameFor(s.id, s.createdAt)}`,
  registryKeyFor: (s) => s.id,
  toMarkdown: sourceToMarkdown,
  parseMarkdown: (text) => {
    try {
      return parseSourceMarkdown(text);
    } catch {
      return null;
    }
  },
  isLegitimateSuccessor: isSourceLegitimateSuccessor,
  // Deletion-marker guard (unit 4-2): a Vault revision newer than the version the
  // user confirmed deleting (saved by another device before the deletion) is never
  // overwritten by marker projection; it stays for the incomplete-deletion review,
  // whose explicit re-confirmation runs the deletion plan instead.
  overwriteRefused: async (onDisk, canonical) =>
    isNoteDeletionMarker(canonical)
    && noteDeletionMarkerOverwriteIsUnconfirmed(onDisk, await getNoteDeletionGuard(canonical.id)),
  getCanonical: getSource,
};

export async function reconcileSourceOutboxEntry(env: ProjectionEnv, entry: VaultOutboxEntry): Promise<ReconcileConversationResult> {
  // 削除済み（tombstone）のSourceはVaultへ書き戻さない。ただし厳密な削除
  // マーカーは tombstone の Vault 表現そのものなので、通常の successor＋
  // Registry 証明で投影する（単位4-1 §2.1）。ただし削除確認版より新しい
  // Vault版は未確認として上書きせず conflict で保留する（単位4-2 ガード）。
  // tombstone store 破損時は
  // fail-closed でマーカー例外も開かない。非マーカー canonical が削除
  // overlay の下にある間も本文を書き戻さない。
  const canonical = await getSource(entry.recordId);
  const givenUp = await saveGivenUpOutcome(entry, (env.now ?? (() => new Date().toISOString()))(), canonical?.updatedAt ?? null);
  if (givenUp) return givenUp;
  if (canonical) {
    const block = await sourceWriteBlockReason(canonical);
    if (block) {
      const reason = block === "deleted-overlay" ? SOURCE_DELETED_OVERLAY_REASON : "source-tombstoned";
      const now = (env.now ?? (() => new Date().toISOString()))();
      await persistOutcome(entry, emptySteps(), "held", reason, now);
      return { status: "held", reason };
    }
  }
  const outcome = await reconcileSingleFileOutboxEntry(env, entry, sourceConfig);
  if (outcome.status === "done" && canonical && isNoteSource(canonical) && !dryRunSinks.has(entry)) {
    // §6.3 (iii)：自セッションで投影し Registry 証明を得た Source は確認済み。
    // 世代交代 overlay は、投影証明つきで端末版が Vault の状態になった時点で
    // 解除できる（本文反映で集合一致、または再編集＋Capture 着地後の投影）。
    // 削除 overlay は投影では解除しない。
    const now = (env.now ?? (() => new Date().toISOString()))();
    const gate = await readNoteInvalidationSnapshot();
    const overlayEntry = applicableOverlayEntry(gate.overlay, gate.vaultId, canonical.id);
    if (overlayEntry?.kind === "superseded" && !isNoteDeletionMarker(canonical)) {
      const state = readNoteCaptureState(canonical);
      if (state?.capturedHash && state.capturedHash === noteContentHash(canonical.content)) {
        const sameSet = state.currentMemoryIds.length === overlayEntry.currentMemoryIds.length
          && state.currentMemoryIds.every((id) => overlayEntry.currentMemoryIds.includes(id));
        if (sameSet) await releaseNoteOverlay(canonical.id, { kind: "body-reflected", localCurrentMemoryIds: state.currentMemoryIds }, now);
        else {
          await releaseNoteOverlay(canonical.id, { kind: "reedit-capture-projected", localCurrentMemoryIds: state.currentMemoryIds, localCapturedHash: state.capturedHash, projectionProof: true }, now);
        }
      }
    }
    await markNoteSourcesConfirmed([canonical.id], undefined, now);
  }
  return outcome;
}

export async function reconcilePendingSources(env: ProjectionEnv): Promise<ReconcileAllResult> {
  const pending = await getPendingVaultOutboxEntries();
  const result: ReconcileAllResult = { done: 0, pending: 0, held: 0 };
  for (const entry of pending) {
    if (entry.recordType !== "source") continue;
    const outcome = await reconcileSourceOutboxEntry(env, entry);
    result[outcome.status] += 1;
  }
  return result;
}

// ---------------------------------------------------------------------------
// Unified Reconcile（Phase 3-7 req 6）：Conversation/Memory/Reflection/Sourceの
// pending outboxを、record typeごとの適切なProjectionへdispatchしてまとめて処理する。
// 1件のheld/conflictが他recordのsafe reconcileを止めないこと（`for`ループの中で
// 1件ずつ例外を握りつぶす——各reconcile*OutboxEntry自体が既に内部でtry/catchして
// pending/heldを返す設計だが、想定外の例外に対する最後の防波堤として、ここでも
// 1件のthrowでループ全体を止めない）。
// ---------------------------------------------------------------------------

export interface ReconcileAllRecordTypesResult {
  processed: number;
  done: number;
  pending: number;
  held: number;
  /** 想定外の例外（reconcile*OutboxEntry自体は通常throwしない設計のため、フェイルセーフ用）。 */
  failed: number;
  byRecordType: Record<string, { done: number; pending: number; held: number; failed: number }>;
}

function emptyReconcileAllRecordTypesResult(): ReconcileAllRecordTypesResult {
  return { processed: 0, done: 0, pending: 0, held: 0, failed: 0, byRecordType: {} };
}

function bumpRecordTypeTally(result: ReconcileAllRecordTypesResult, recordType: string, key: "done" | "pending" | "held" | "failed"): void {
  const bucket = result.byRecordType[recordType] ?? { done: 0, pending: 0, held: 0, failed: 0 };
  bucket[key] += 1;
  result.byRecordType[recordType] = bucket;
}

/**
 * entry一覧を、record typeに応じた適切なProjectionへdispatchしてまとめて処理する
 * 共通実装（`reconcilePendingVaultOutbox`・`reconcileDoneVaultOutboxIntegrity`の
 * どちらも、対象entryの集め方が違うだけで、処理自体はこの1つを共有する）。
 */
async function dispatchEntry(env: ProjectionEnv, entry: VaultOutboxEntry): Promise<ReconcileConversationResult> {
  switch (entry.recordType) {
    case "conversation":
      return reconcileConversationOutboxEntry(env, entry);
    case "memory":
      return reconcileMemoryOutboxEntry(env, entry);
    case "reflection":
      return reconcileReflectionOutboxEntry(env, entry);
    case "source":
      return reconcileSourceOutboxEntry(env, entry);
    default:
      // 未知record type（将来のPerson/Topic等がoutboxへ紛れ込んだ場合の防御）。
      // このEngineはまだ対応していないrecord typeを黙って処理済み扱いにはしない。
      return { status: "held", reason: `unknown-record-type:${entry.recordType}` };
  }
}

/**
 * One entry inside a pass. An entry that is already "done" is first re-verified against the reads this pass has remembered (cheap: nothing is read twice, nothing
 * is written); the moment that evaluation would write, or would end in anything but "done", it is thrown away and the entry is evaluated again with the remembered
 * reads cleared, i.e. from fresh reads, exactly as before. Every other entry (new / changed / held / retry) starts from cleared memory.
 */
async function reconcileEntryInPass(env: ProjectionEnv, entry: VaultOutboxEntry): Promise<ReconcileConversationResult> {
  const pass = passStates.get(env);
  if (!pass) return dispatchEntry(env, entry);
  if (entry.status === "done") {
    pass.cachedOnly = true;
    cachedOnlyEntries.add(entry);
    try { return await dispatchEntry(env, entry); }
    catch (error) { if (!(error instanceof NeedsFreshRead)) throw error; }
    finally { pass.cachedOnly = false; cachedOnlyEntries.delete(entry); }
  }
  pass.map.clear();
  pass.gen += 1;
  return dispatchEntry(env, entry);
}

const PREFETCH_CONCURRENCY = 6;
const PREFETCH_MIN_ENTRIES = 8;

/**
 * READ ONLY read-ahead for a re-verification pass: the files every entry is going to read anyway (identity, index, history-meta, and per record the day file / conversation
 * file, the registry shard and the History month) are read ONCE, a few at a time in parallel (no writes, bounded concurrency), instead of one after the other in the
 * per-record loop. The set is derived from the records themselves; nothing else in the Vault is scanned. A read that fails is simply not remembered (the entry reads it
 * itself, as before).
 */
async function prefetchPassReads(env: ProjectionEnv, entries: VaultOutboxEntry[]): Promise<void> {
  if (!passStates.get(env) || entries.length < PREFETCH_MIN_ENTRIES) return;
  const paths = new Set<string>([VAULT_IDENTITY_PATH, INDEX_PATH, HISTORY_META_PATH]);
  for (const entry of entries) {
    try {
      if (entry.recordType === "memory") {
        const m = await getMemoryObject(entry.recordId);
        if (m) { const day = m.date.slice(0, 10); paths.add(memoryDayFilePath(m)); paths.add(registryShardPath(vaultRegistryBucketOf(dayFileRegistryKey(day)))); paths.add(historyMonthPath(day)); }
      } else if (entry.recordType === "conversation") {
        const c = await getConversation(entry.recordId);
        if (c) { paths.add(defaultConversationPath(c)); paths.add(registryShardPath(vaultRegistryBucketOf(c.id))); paths.add(historyMonthPath(c.startedAt.slice(0, 10))); }
      }
    } catch { /* the entry will read what it needs itself */ }
  }
  const list = [...paths];
  let next = 0;
  const worker = async () => { while (next < list.length) { const path = list[next++]; try { await readTextAt(env, path); } catch { /* not remembered */ } } };
  await Promise.all(Array.from({ length: Math.min(PREFETCH_CONCURRENCY, list.length) }, worker));
}

async function reconcileOutboxEntries(env: ProjectionEnv, entries: VaultOutboxEntry[], options: { prefetch?: boolean } = {}): Promise<ReconcileAllRecordTypesResult> {
  const result = emptyReconcileAllRecordTypesResult();
  const ownsPass = !passStates.has(env);
  if (ownsPass) passStates.set(env, { map: new Map(), gen: 0, cachedOnly: false });
  try {
    if (options.prefetch && !env.shouldStop?.()) await prefetchPassReads(env, entries);
    for (const entry of entries) {
      // 中止はentryの境目でのみ効かせる（処理中の1件は最後まで終わらせる）。
      // 止まった場合、残りのentryは数にも入れずpendingのまま残る。
      if (env.shouldStop?.()) break;
      result.processed += 1;
      try {
        const outcome = await reconcileEntryInPass(env, entry);
        result[outcome.status] += 1;
        bumpRecordTypeTally(result, entry.recordType, outcome.status);
      } catch (error) {
        result.failed += 1;
        bumpRecordTypeTally(result, entry.recordType, "failed");
        console.error(`[Tsumugi] reconcileOutboxEntries: unexpected error for ${entry.recordType}:${entry.recordId}, continuing with other records:`, error);
      }
    }
  } finally {
    if (ownsPass) passStates.delete(env);
  }
  return result;
}

export async function reconcilePendingVaultOutbox(env: ProjectionEnv): Promise<ReconcileAllRecordTypesResult> {
  return reconcileOutboxEntries(env, await getPendingVaultOutboxEntries());
}

/**
 * Phase 3-7.1：done outbox entryのintegrity検証。
 *
 * 原則（req 1）：outbox `status === "done"`は「最後に確認した時点では整合していた」
 * というcache/progress hintであって、永続的truthではない。`getPendingVaultOutboxEntries()`
 * は`status==="pending"`のindexしか見ないため、doneになった後でVault実体（Markdown・
 * Registry・History・index）の一部が外部から欠落・破損しても、通常のpending-only
 * reconcileは二度とそのentryへ到達しない——これがPhase 3-7で発見した自己修復の
 * gapであり、この関数で閉じる。
 *
 * 新しい整合性判定は作らない（req 6）：doneのentryも、既存の
 * `reconcile{Conversation,Memory,Reflection,Source}OutboxEntry`へそのまま渡すだけで
 * よい——これらは元々entryの`status`を一切信用せず、呼ばれるたびに必ず
 * read→compare→decide→project→verifyをやり直す設計（Invariant 3、Phase 3-3で
 * 確立・Phase 3-6/3-7でも踏襲）。したがって：
 *   - Registry/History/index欠落 → 該当stepだけ再生成される（req 3-A/B）
 *   - Markdown欠落 → canonicalから安全に再projectionされる（req 3-C）
 *   - 内容が対象外の形で食い違う（genuine conflict） → held、上書きしない（req 3-D）
 *   - parse不能・読めない → held（req 3-E）
 *   - 実体が既に正しい → 各stepの既存のno-op検出により、1byteも書き込まれない（req 3-F）
 * のいずれも、この関数自身は何も新しく判定しない——単に「doneも対象に含める」
 * ことだけが新しい振る舞い。
 *
 * コスト（req 2、詳細はPhase 3-7.1報告参照）：`by-status`indexによる
 * `getDoneVaultOutboxEntries()`自体は軽量（indexed range query）。実際のI/Oコストは
 * 1 entryあたり最大4回のVault read（Markdown・Registry shard・index.json・History
 * 月ファイル。Source等Historyを持たないrecord typeはさらに少ない）で、Beta規模
 * （個人ユーザー1人あたりのConversation/Memory総数）では、これをbootstrapのたびに
 * 全件行っても許容範囲と判断した（過剰設計をしない。req 5）。将来的にrecord数が
 * 増えた場合は、rotating verification・Registry mtimeベースのdirty detection等への
 * 発展余地を残すに留め、今回は実装しない。
 */
/**
 * 比較ルールが変わったときに、「過去のルールではheldだった」entryを現在のルールで再評価する（既存の`reconcile*OutboxEntry`をそのまま使う。
 * 競合は従来どおり上書きせず、再びheldになる）。
 */
export async function reconcileHeldVaultOutbox(env: ProjectionEnv): Promise<ReconcileAllRecordTypesResult> {
  return reconcileOutboxEntries(env, await getHeldVaultOutboxEntries());
}

/** held outboxの再評価を行う比較ルールのversion。Projectionの「同じ」の定義を変えたときだけ上げる。 */
export const PROJECTION_HELD_RULE_VERSION = "memory-sourcetype-normalized-v1";

/**
 * 現在のルールversionでまだ再評価していなければ、heldを1回だけ再評価して記録する。
 * 同じversionでは二度と行わない（真の競合のheldを毎起動で再試行しない）。再評価を最後まで終えた後にだけ記録するため、
 * 途中で中断すれば次回また行う（reconcile自体が冪等）。
 */
export async function reevaluateHeldOutboxOnce(env: ProjectionEnv, ruleVersion: string = PROJECTION_HELD_RULE_VERSION): Promise<ReconcileAllRecordTypesResult | null> {
  if (await getProjectionHeldReevaluationMarker(ruleVersion)) {
    await reevaluateRewriteHeldOutbox(env);
    return null;
  }
  const result = await reconcileHeldVaultOutbox(env);
  await setProjectionHeldReevaluationMarker(ruleVersion, (env.now ?? (() => new Date().toISOString()))());
  return result;
}

/**
 * 書き込みの安全条件で保留になった記録を、起動ごとに1回だけ判定し直す（ユーザーがファイルを直した後に、保存を自動で再開するため）。
 * 判定が変わらなければ何も書かない。1回の起動で1回だけなので、繰り返しにはならない。
 */
export async function reevaluateRewriteHeldOutbox(env: ProjectionEnv): Promise<ReconcileAllRecordTypesResult> {
  const entries = (await getHeldVaultOutboxEntries()).filter((e) => /(-conflict|markdown-unreadable|memory-dayfile-unreadable|-not-mergeable)$/.test(e.heldReason ?? ""));
  for (const entry of entries) quietHolds.add(entry);
  return reconcileOutboxEntries(env, entries);
}

export async function reconcileDoneVaultOutboxIntegrity(env: ProjectionEnv): Promise<ReconcileAllRecordTypesResult> {
  // 「両方そのままにする」でユーザーが受け入れた食い違い（その版に限る）は、再びheldに戻さない。recordが新しい版へ進めば、通常どおり再projectionされる。
  // Only the CONTENT comparison is skipped: an accepted entry whose Vault copy is gone ("absent") is checked like any other done entry (so a lost copy is re-projected
  // and the local record is not the only one); "present" and "unknown" (unreadable / too large to decide) leave it alone.
  let accepted: Record<string, string>;
  let givenUp: Record<string, string>;
  try {
    accepted = await getAcceptedDivergences();
    givenUp = await getGivenUpSaves();
  } catch (error) {
    // 意思marker破損中はdone整合性の再投影をしない（止めた保存を再開しない）
    if (error instanceof IntentMarkerCorruptError) return emptyReconcileAllRecordTypesResult();
    throw error;
  }
  // 「この記録の保存をやめて、警告を消す」を本人が選んだ版は、保存先にコピーが無くても保存し直さない
  // （記録は端末に残る。新しい版へ進めば通常どおり再projectionされる）。
  const entries: VaultOutboxEntry[] = [];
  for (const e of await getDoneVaultOutboxEntries()) {
    // 意思markerは現在版と比較する：旧版の見送り・受容で、編集後の新版の整合性投影を止めない
    const canonical = e.recordType === "conversation" ? await getConversation(e.recordId)
      : e.recordType === "source" ? await getSource(e.recordId)
      : await getMemoryObject(e.recordId);
    const currentVersion = canonical?.updatedAt ?? e.recordUpdatedAt;
    if (givenUp[e.id] === currentVersion) continue;
    if (accepted[e.id] !== currentVersion) { entries.push(e); continue; }
    if ((await findRecordInVault(env.root, e.recordId)) === "absent") entries.push(e);
  }
  return reconcileOutboxEntries(env, entries, { prefetch: true });
}
