/**
 * 旧世代 Memory の物理掃除（入り口再編・単位4-3、設計 §2.3・§3.2・§3.6・§8）。
 *
 * Capture 着地で世代が交代すると、旧世代は利用停止のまま保持され、worklist
 * （noteCleanupWorklist.ts）に記録される。ここはその旧世代を、安全性が
 * 確認できた場合にだけ物理削除する実行側である：
 *
 * 掃除ゲート（全て満たす場合のみ削除する。担保できない場合は利用停止保持）：
 *   (a) Source がメモでマーカーでなく、現在本文が捕捉済みで、対象 ID が
 *       現行集合に無い（overlay 現行集合へ戻った ID も消さない）
 *   (b) Vault 接続時は Source の Registry 行が status:"ok" で contentHash が
 *       現在の Source Markdown と一致し、Registry 経由で読み直した実ファイルも
 *       同じ捕捉済みハッシュ・現行集合である（投影 held／競合中は保持する）
 *   (c) 新世代 Memory がローカルにある場合はその outbox が done
 *       （新世代が Vault に無い状態で旧世代だけを消して空白を作らない）
 * Vault 未接続時はローカル削除のみ＋tombstone 保持とし、後日接続時の
 * 自動再開で Vault 側も収束させる。未知・負け世代（worklist に無い由来
 * Memory）は対象にしない（オーナー判断①。メモ削除時の cascade で消える）。
 *
 * 実行は世代単位1計画（worklist の1エントリ＝1つの削除計画、§8.3）。
 * ローカル削除 tx 内で現行集合を再確認し、Vault 計画の実行直前にも Source
 * ファイルを読み直してゲート時点と一致することを確認する。不一致・
 * content-changed・torn write では自動修復せず止まり、未完了削除 UI へ委ねる。
 *
 * トリガ：主は Capture 着地後の flush 完了時。起動時・パネル表示時は
 * 「確認済み集合が揃い、他に保留中の Vault 書き込みがない」タイミングまで
 * 遅らせる（requireQuiescent）。1セッションで処理するエントリ数に上限を
 * 置き、残りは次回へ回す。Vault 自動アクセスは権限 granted 時のみで、
 * 確認ダイアログは出さない（確認済み範囲の自動再開、オーナー判断⑧）。
 */
import {
  bindTombstoneVaultIdIfUnbound, deleteSupersededNoteMemories, getMemoryObject, getPendingVaultOutboxEntries,
  getSource, getTombstone, getVaultIdentityRecord, getVaultOutboxEntry, listTombstones,
  loadNoteCleanupWorklist, readNoteInvalidationSnapshot, removeNoteCleanupWorklistEntry,
  type NoteCleanupWorklistEntry, type Tombstone,
} from "./db";
import { resolveGrantedVaultAccess, type VaultAccess } from "./deleteFlow";
import { parseSourceMarkdown, sourceToMarkdown } from "./markdown";
import { applicableOverlayEntry, isNoteSourceConfirmed } from "./noteInvalidation";
import { isNoteDeletionMarker, isNoteSource, noteContentHash, readNoteCaptureState } from "./noteSource";
import { hashVaultText, lookupVaultRegistryRecord } from "./vault";
import { vaultOutboxIdFor } from "./vaultOutbox";
import { confirmVaultDeletion, previewVaultDeletion, retryVaultDeletion } from "./vaultDeletion";

/** 1セッションで実行する掃除エントリ数の上限（§8.3。残りは次回トリガへ） */
export const NOTE_CLEANUP_SESSION_LIMIT = 3;

export interface NoteCleanupRunResult {
  /** 世代掃除が完了したエントリ数（Vault 計画完了＋未接続ローカル完了） */
  cleaned: number;
  /** うち Vault 未接続でローカル削除のみ完了した数（後日接続で収束） */
  localOnly: number;
  /** ゲート前提を満たさず保持した数（次回トリガで再判定） */
  held: number;
  /** 実行を試みたが前提変化・計画不一致で止まった数（未完了削除 UI へ） */
  stopped: number;
  /** セッション上限・静穏条件で次回へ回した数 */
  deferred: number;
  /** 対象が現行集合へ戻っていた等で worklist から落とした数 */
  dropped: number;
}

export interface NoteCleanupGateSnapshot {
  capturedHash: string;
  currentMemoryIds: string[];
}

export type NoteCleanupGateResult =
  | { ok: true; snapshot: NoteCleanupGateSnapshot }
  | { ok: false; reason: string };

let sessionProcessed = 0;
let inFlight: Promise<NoteCleanupRunResult> | null = null;

/** テスト用：セッション上限のカウンタを戻す（本番経路では呼ばない）。 */
export function resetNoteCleanupSessionForTests(): void {
  sessionProcessed = 0;
}

async function readVaultText(root: FileSystemDirectoryHandle, path: string): Promise<string | null> {
  const parts = path.split("/");
  if (parts.some((p) => p === "" || p === "." || p === ".." || p.includes("\\"))) return null;
  try {
    let dir = root;
    for (const p of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(p);
    return await (await (await dir.getFileHandle(parts[parts.length - 1])).getFile()).text();
  } catch {
    return null;
  }
}

/**
 * Vault 側 Source の読み直し確認（§8.1）：Registry 行が ok で、実ファイルの
 * ハッシュが Registry と一致し、捕捉済みハッシュと現行集合がゲート時点の
 * スナップショットと一致する場合だけ true。Source ファイル自体は削除計画の
 * edit 対象に含まれないため、この確認が無いと Source だけ変わった場合に
 * 計画がそのまま実行され得る。
 */
async function vaultSourceMatchesSnapshot(
  root: FileSystemDirectoryHandle,
  sourceId: string,
  snapshot: NoteCleanupGateSnapshot,
  localMarkdownHash?: string,
): Promise<boolean> {
  const lookup = await lookupVaultRegistryRecord(root, sourceId);
  if (!lookup.path || !lookup.entry || lookup.entry.status !== "ok") return false;
  if (localMarkdownHash !== undefined && lookup.entry.contentHash !== localMarkdownHash) return false;
  const text = await readVaultText(root, lookup.path);
  if (text === null || hashVaultText(text) !== lookup.entry.contentHash) return false;
  let vaultSource;
  try { vaultSource = parseSourceMarkdown(text); } catch { return false; }
  if (vaultSource.id !== sourceId || !isNoteSource(vaultSource) || isNoteDeletionMarker(vaultSource)) return false;
  const state = readNoteCaptureState(vaultSource);
  if (!state?.capturedHash || state.capturedHash !== snapshot.capturedHash) return false;
  if (state.capturedHash !== noteContentHash(vaultSource.content)) return false;
  const a = [...state.currentMemoryIds].sort();
  const b = [...snapshot.currentMemoryIds].sort();
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

/** 掃除ゲート判定（読み取りのみ）。理由は内部用で、画面には出さない。 */
export async function checkNoteCleanupGate(
  entry: NoteCleanupWorklistEntry,
  access: VaultAccess,
  options: { requireConfirmed?: boolean } = {},
): Promise<NoteCleanupGateResult> {
  const source = await getSource(entry.sourceId);
  if (!source || !isNoteSource(source)) return { ok: false, reason: "source-missing" };
  if (isNoteDeletionMarker(source)) return { ok: false, reason: "source-marker" };
  if (await getTombstone("source", entry.sourceId)) return { ok: false, reason: "source-tombstoned" };
  const gate = await readNoteInvalidationSnapshot();
  if (gate.overlay === null) return { ok: false, reason: "overlay-corrupt" };
  const overlayEntry = applicableOverlayEntry(gate.overlay, gate.vaultId, entry.sourceId);
  if (overlayEntry?.kind === "deleted") return { ok: false, reason: "deleted-overlay" };
  const state = readNoteCaptureState(source);
  if (!state?.capturedHash || state.capturedHash !== noteContentHash(source.content)) {
    return { ok: false, reason: "source-not-captured" };
  }
  const snapshot: NoteCleanupGateSnapshot = { capturedHash: state.capturedHash, currentMemoryIds: [...state.currentMemoryIds] };
  if (access.kind !== "ready") return { ok: true, snapshot };
  if (options.requireConfirmed && !isNoteSourceConfirmed(gate.confirmed, gate.vaultId, gate.epoch, entry.sourceId)) {
    return { ok: false, reason: "source-unconfirmed" };
  }
  // 投影 held／競合中は旧世代を保持する（競合解決で旧本文へ戻っても失わない）
  const sourceOutbox = await getVaultOutboxEntry(vaultOutboxIdFor("source", entry.sourceId));
  if (sourceOutbox && sourceOutbox.status !== "done") return { ok: false, reason: "projection-held" };
  // 新世代がローカルにある場合は投影完了（outbox done）まで旧世代を消さない
  for (const id of state.currentMemoryIds) {
    if (!(await getMemoryObject(id))) continue;
    const outbox = await getVaultOutboxEntry(vaultOutboxIdFor("memory", id));
    if (!outbox || outbox.status !== "done") return { ok: false, reason: "new-generation-not-projected" };
  }
  const localMarkdownHash = hashVaultText(sourceToMarkdown(source));
  if (!(await vaultSourceMatchesSnapshot(access.root, entry.sourceId, snapshot, localMarkdownHash))) {
    return { ok: false, reason: "registry-proof" };
  }
  return { ok: true, snapshot };
}

interface CleanupJob {
  entry: NoteCleanupWorklistEntry;
  /** worklist 由来か（false はローカル確定済み tombstone からの自動再開） */
  fromWorklist: boolean;
  owner?: Tombstone;
}

async function collectJobs(worklist: NoteCleanupWorklistEntry[]): Promise<CleanupJob[]> {
  const jobs: CleanupJob[] = worklist.map((entry) => ({ entry, fromWorklist: true }));
  const covered = new Set(worklist.flatMap((e) => e.supersededIds));
  for (const t of await listTombstones()) {
    if (t.kind !== "memory" || t.noteCleanup !== true || !t.cleanupIds?.length || !t.cleanupSourceId) continue;
    if (t.physicalDeletion === "complete" || t.vault === "kept" || t.vault === "absent") continue;
    if (t.cleanupIds.every((id) => covered.has(id))) continue;
    jobs.push({
      entry: {
        sourceId: t.cleanupSourceId,
        capturedHash: t.cleanupCapturedHash ?? "",
        supersededIds: [...t.cleanupIds],
        landedAt: t.deletedAt,
      },
      fromWorklist: false,
      owner: t,
    });
  }
  return jobs;
}

export interface NoteCleanupRunOptions {
  /** 起動時等の遅延条件：確認済み集合が揃い、保留中の Vault 書き込みが無い場合だけ実行する */
  requireQuiescent?: boolean;
  /** セッション上限の上書き（テスト用） */
  maxEntries?: number;
  now?: string;
}

/**
 * 掃除の実行（トリガ共通）。確認済み範囲だけを自動実行し、前提が崩れた
 * エントリは止まって残る。Vault アクセスは権限 granted 時のみ（プロンプトなし）。
 */
export function runNoteCleanup(access?: VaultAccess, options: NoteCleanupRunOptions = {}): Promise<NoteCleanupRunResult> {
  if (inFlight) return inFlight;
  inFlight = (async (): Promise<NoteCleanupRunResult> => {
    const result: NoteCleanupRunResult = { cleaned: 0, localOnly: 0, held: 0, stopped: 0, deferred: 0, dropped: 0 };
    const vaultAccess = access ?? await resolveGrantedVaultAccess();
    if (vaultAccess.kind === "denied") return result;
    const worklist = await loadNoteCleanupWorklist();
    if (worklist === null) { result.stopped += 1; return result; }
    const jobs = await collectJobs(worklist);
    if (jobs.length === 0) return result;
    if (options.requireQuiescent && vaultAccess.kind === "ready"
      && (await getPendingVaultOutboxEntries()).length > 0) {
      result.deferred += jobs.length;
      return result;
    }
    const limit = options.maxEntries ?? NOTE_CLEANUP_SESSION_LIMIT;
    for (const job of jobs) {
      // 既に完全削除済みの世代はゲート判定なしに worklist から落とす
      // （未完了削除 UI の「削除を続ける」で先に完了した場合の収束）
      if (job.fromWorklist) {
        const tombs = await Promise.all(job.entry.supersededIds.map((id) => getTombstone("memory", id)));
        if (tombs.length > 0 && tombs.every((t) => t?.physicalDeletion === "complete")) {
          await removeNoteCleanupWorklistEntry(job.entry);
          result.dropped += 1;
          continue;
        }
      }
      const gate = await checkNoteCleanupGate(job.entry, vaultAccess, { requireConfirmed: options.requireQuiescent });
      if (!gate.ok) { result.held += 1; continue; }
      if (sessionProcessed >= limit) { result.deferred += 1; continue; }
      sessionProcessed += 1;
      try {
        const outcome = await executeCleanupJob(job, vaultAccess, gate.snapshot, options.now);
        if (outcome === "cleaned") result.cleaned += 1;
        else if (outcome === "local-only") { result.cleaned += 1; result.localOnly += 1; }
        else if (outcome === "dropped") result.dropped += 1;
        else if (outcome === "held") result.held += 1;
        else result.stopped += 1;
      } catch {
        // content-changed / torn write / 計画不一致：自動修復せず未完了削除 UI へ
        result.stopped += 1;
      }
    }
    return result;
  })().finally(() => { inFlight = null; });
  return inFlight;
}

/** 確認済み旧世代掃除の自動再開（再起動・再接続後）。静穏条件付きで実行する。 */
export function autoResumeNoteCleanupDeletions(access?: VaultAccess): Promise<NoteCleanupRunResult> {
  return runNoteCleanup(access, { requireQuiescent: true });
}

async function executeCleanupJob(
  job: CleanupJob,
  access: VaultAccess,
  snapshot: NoteCleanupGateSnapshot,
  now?: string,
): Promise<"cleaned" | "local-only" | "dropped" | "held" | "stopped"> {
  let entry = job.entry;
  let owner = job.owner;
  if (job.fromWorklist) {
    const local = await deleteSupersededNoteMemories(entry, now);
    if (local.status === "dropped") return "dropped";
    if (local.status === "held") {
      if (local.reason !== "plan-pending") return "held";
      // ジャーナル済み計画の再開へ進む（owner は対象先頭の tombstone）
      owner = await getTombstone("memory", entry.supersededIds[0]);
      if (!owner) return "stopped";
    } else {
      entry = local.entry;
      owner = await getTombstone("memory", local.ownerId);
      if (!owner) return "stopped";
    }
  }
  if (!owner) return "stopped";
  // Re-read: a parallel trigger / explicit continue may have completed it.
  owner = (await getTombstone("memory", owner.id)) ?? owner;
  if (owner.physicalDeletion === "complete") {
    if (job.fromWorklist) await removeNoteCleanupWorklistEntry(entry);
    return "dropped";
  }
  if (access.kind !== "ready") {
    // Vault 未接続：ローカル削除＋tombstone 保持で完了。worklist から落とし、
    // 後日接続時の自動再開（tombstone 起点）で Vault 側を収束させる。
    if (job.fromWorklist) await removeNoteCleanupWorklistEntry(entry);
    return "local-only";
  }
  const identity = await getVaultIdentityRecord();
  if (!identity?.vaultId) return "stopped";
  if (owner.vaultId == null) {
    const bound = await bindTombstoneVaultIdIfUnbound(owner, identity.vaultId);
    if (!bound) return "stopped";
    owner = bound;
  }
  if (owner.vaultId !== identity.vaultId) return "stopped";
  // 計画実行直前の Source 読み直し（§8.1）。不一致なら実行せず次回再判定。
  if (!(await vaultSourceMatchesSnapshot(access.root, entry.sourceId, snapshot))) return "stopped";
  if (owner.physicalDeletion === "pending") {
    await retryVaultDeletion(access.root, owner);
  } else {
    const plan = await previewVaultDeletion(access.root, owner);
    if (!(await vaultSourceMatchesSnapshot(access.root, entry.sourceId, snapshot))) return "stopped";
    await confirmVaultDeletion(access.root, plan);
  }
  if (job.fromWorklist) await removeNoteCleanupWorklistEntry(entry);
  return "cleaned";
}
