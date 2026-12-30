/**
 * The ONE user-facing deletion flow: the user presses "delete" on a memory or a conversation, sees what will be removed, confirms once, and the record is removed
 * from this device AND from the Vault (Markdown, index, history, registry) by the existing, safety-checked engines. The flow only orchestrates them:
 *
 *   prepareDelete   read-only. Counts the impact and, when a Vault is connected, builds the exact Vault plan with a dry run (identity / permission / ownership /
 *                   malformed-metadata checks). If it can not be built the screen shows the reason and NOTHING can be deleted.
 *   executeDelete   one transaction removes the record from this device and writes the tombstone (resurrection guard); then the real plan is rebuilt from the
 *                   tombstone and must be IDENTICAL to the plan the user confirmed, otherwise the Vault is not touched; then the engine runs it. Only when every
 *                   step succeeded is the result "done".
 *   continueDelete  after a failure: re-verifies the Vault, the files and the saved plan, and returns the plan to show again; nothing is rerun without consent.
 *
 * The tombstone stays in every case: an interrupted deletion never lets the record come back. No secret or record text is logged here.
 */
import {
  bindTombstoneVaultIdIfUnbound, deleteConversationByUser, deleteConversationWithMemoriesByUser, deleteMemoryByUser, deleteNoteByUser,
  getAllMemoryObjects, getConversation, getMemoryObject, getSource, getTombstone, getVaultIdentityRecord,
  listTombstones, loadVaultHandle, memoryOriginSourceId, type Tombstone,
} from "./db";
import { confirmVaultDeletion, dryRunVaultDeletion, previewVaultDeletion, previewVaultDeletionRepair, retryVaultDeletion, type VaultDeletionPlan } from "./vaultDeletion";
import { isNoteDeletionMarker, isNoteSource, makeNoteDeletionMarker, noteContentHash } from "./noteSource";
import { getVaultBackend } from "./vault";

export type DeleteTarget = { kind: "memory"; id: string } | { kind: "conversation"; id: string; withMemories: boolean } | { kind: "note"; id: string };
export type VaultAccess = { kind: "none" } | { kind: "ready"; root: FileSystemDirectoryHandle } | { kind: "denied" };

export interface DeleteReview {
  target: DeleteTarget;
  /** memory: how many other memories link to it. conversation: how many memories were made from it (on this device). */
  linkedMemories: number;
  childMemories: number;
  /** null when no Vault is connected (this device only) */
  plan: VaultDeletionPlan | null;
  /** user-facing files the plan changes (internal index / history files are summarised by `metadataFiles`) */
  files: string[];
  metadataFiles: number;
  /** why nothing can be deleted right now (Japanese); null when the deletion can be confirmed */
  blocker: string | null;
}

export type DeleteOutcome =
  | { status: "done"; vault: "deleted" | "not-connected" }
  /** removed from this device and protected from coming back, but the Vault part is not complete */
  | { status: "incomplete"; message: string }
  | { status: "refused"; message: string };

/** Vault root for reading / writing. Must be called from a user gesture on devices whose Vault is a user-selected folder (the permission prompt). */
export async function resolveVaultAccess(): Promise<VaultAccess> {
  if (getVaultBackend() === "opfs") {
    try { return { kind: "ready", root: await navigator.storage.getDirectory() }; } catch { return { kind: "denied" }; }
  }
  const handle = await loadVaultHandle();
  if (!handle) return { kind: "none" };
  const h = handle as unknown as { queryPermission?: (o: { mode: string }) => Promise<string>; requestPermission?: (o: { mode: string }) => Promise<string> };
  let state = (await h.queryPermission?.({ mode: "readwrite" })) ?? "granted";
  if (state !== "granted") state = (await h.requestPermission?.({ mode: "readwrite" })) ?? "granted";
  return state === "granted" ? { kind: "ready", root: handle } : { kind: "denied" };
}

/**
 * Vault access WITHOUT asking: only an already-granted permission (or OPFS) counts.
 * Automatic resume (unit 4-2) uses this and never prompts.
 */
export async function resolveGrantedVaultAccess(): Promise<VaultAccess> {
  if (getVaultBackend() === "opfs") {
    try { return { kind: "ready", root: await navigator.storage.getDirectory() }; } catch { return { kind: "denied" }; }
  }
  const handle = await loadVaultHandle();
  if (!handle) return { kind: "none" };
  const h = handle as unknown as { queryPermission?: (o: { mode: string }) => Promise<string> };
  const state = (await h.queryPermission?.({ mode: "readwrite" })) ?? "granted";
  return state === "granted" ? { kind: "ready", root: handle } : { kind: "denied" };
}

/** Internal engine error codes -> an explanation that tells the user what is wrong and what to do. Never shows a raw code. */
export function explainDeletionError(error: unknown): string {
  const name = (error as Error)?.name ?? "";
  const message = (error as Error)?.message ?? "";
  if (name === "RecoveryPendingError") return "復旧またはメンテナンスの処理中のため、いまは削除できません。完了してからもう一度お試しください。";
  if (name === "TombstonedRecordError") return "すでに削除された記録です。";
  if (name === "TombstoneStoreCorruptError") return "削除の記録を安全に読み取れないため、削除を止めました。アプリを開き直してもう一度お試しください。";
  const code = (/^vault-deletion:([a-z-]+)/.exec(message)?.[1]) ?? (/^(deletion-intent-changed|unconfirmed-cascade|cascade-child-owner-changed)/.exec(message)?.[1]) ?? "";
  switch (code) {
    case "locks-unavailable": return "このブラウザでは、保存先を安全に操作できません。別のブラウザで開いてください。";
    case "permission-required": return "保存先への書き込みの許可がありません。もう一度「削除を続ける」を押して、許可してください。";
    case "recovery-pending": return "復旧またはメンテナンスの処理中のため、いまは削除できません。完了してからもう一度お試しください。";
    case "detached-write-in-flight": return "保存中の書き込みがまだ終わっていないため、いまは削除できません。記録自体は端末に残っています。少し待ってからもう一度お試しください。終わらない場合は、他のタブでTsumugiを開いていればそちらも閉じてから、アプリを開き直して、もう一度確認してください。開き直す前に書き込みが保存先へ届いている場合も、届いていない場合もあります。届いていない記録は保存待ちや要確認として残るため、開き直した後の表示で確認してください。";
    case "incomplete-world": return "保存先の切り替えが完了していません。アプリを開き直し、少し待ってからもう一度お試しください。";
    case "unpaired-vault": return "この端末と保存先の紐づけが、まだ完了していません。トップ画面を開いて、同期が終わるまでしばらく待ってから、もう一度お試しください。それでも進まない場合は、保存先に別のデータが入っている可能性があります。";
    case "vault-handle-changed": return "いま接続している保存先が、削除を始めたときの保存先と違います。元の保存先を接続し直してから、もう一度お試しください。";
    case "vault-identity-mismatch": return "接続している保存先が、この端末が覚えている保存先と一致しません。別の保存先を誤って削除しないように、削除を止めました。";
    case "deletion-intent-changed": return "削除の状態が、別の画面で変わっています。画面を開き直して、もう一度確認してください。";
    case "parent-deletion-required": return "この記憶は、元の記録と一緒に削除されます。元の記録の項目の「削除を続ける」から進めてください。";
    case "journal-world-mismatch": return "保存先に接続し直したため、そのままでは再開できません。「削除を続ける」を押して、内容をもう一度確認してください。";
    case "journal-missing": return "削除の途中経過の記録が見つかりません。画面を開き直して、もう一度お試しください。";
    case "content-review-required":
    case "content-changed": return "保存先のファイルが、削除を始めたときと違う内容になっています(途中で中断したか、他のアプリで編集された可能性があります)。「削除を続ける」で、現在の内容と削除後の内容を確認してください。";
    case "preview-changed":
    case "vault-world-changed": return "確認したあとに、保存先の内容が変わりました。保存先は変更していません。もう一度「削除を続ける」で内容を確認してください。";
    case "verification-failed":
    case "final-verification-failed": return "書き込んだ内容を確認できませんでした。データは保護されたままです。もう一度「削除を続ける」を押してください。";
    case "source-changed": return "保存先にあるこのメモが、削除を確認したときより新しい内容になっています（別の端末で編集された可能性があります）。保存先は変更していません。「削除を続ける」で、現在の内容を確認してから進めてください。";
    case "cleanup-target-current": return "整理しようとした古い記憶が、別の端末で再び現在の記憶に戻っています。現在有効な記憶を消さないため、整理を止めました。保存先は変更していません。";
    case "cleanup-source-state-unknown":
    case "cleanup-source-unreadable": return "メモの現在の状態を保存先で確認できないため、古い記憶の整理を止めました。何も削除していません。";
    case "copy-reappeared": return "削除したはずの記録のファイルが、保存先にもう一度現れました(他のアプリや別の端末の同期の可能性があります)。同期を止めてから、もう一度「削除を続ける」を押してください。";
    case "matching-record-not-owned": return "保存先に同じIDのファイルがありますが、Tsumugiが作ったものと確認できないため、削除していません。";
    case "scan-too-large":
    case "scan-too-deep": return "保存先のファイルが多すぎて、安全に確認できません。何も削除していません。";
    case "unsafe-path": return "保存先に、安全に扱えないファイル名があります。何も削除していません。";
    case "unconfirmed-cascade":
    case "cascade-child-owner-changed": return "会話に属する記憶の状態が変わったため、削除を止めました。画面を開き直して、もう一度確認してください。";
    default:
      if (/^vault-deletion:(malformed|ambiguous|registry|missing-id|reference)/.test(message)) return "保存先の管理ファイルの形式を安全に判断できないため、何も変更していません。";
      return "削除を完了できませんでした。データは安全に保護されています。時間をおいて、もう一度お試しください。";
  }
}

const isMetadata = (path: string) => path.startsWith(".tsumugi/");

export async function prepareDelete(target: DeleteTarget, access: VaultAccess, now: string = new Date().toISOString()): Promise<DeleteReview> {
  if (target.kind === "note") return prepareNoteDelete(target.id, access, now);
  const base: DeleteReview = { target, linkedMemories: 0, childMemories: 0, plan: null, files: [], metadataFiles: 0, blocker: null };
  let prospective: Tombstone;
  if (target.kind === "memory") {
    const m = await getMemoryObject(target.id);
    if (!m) return { ...base, blocker: "この記憶は、すでに削除されているか見つかりません。" };
    base.linkedMemories = (await getAllMemoryObjects()).filter((o) => o.id !== m.id && (o.links ?? []).some((l) => l.sourceId === m.id || l.targetId === m.id)).length;
    prospective = { v: 1, kind: "memory", id: m.id, deletedAt: now, date: m.date, conversationId: m.conversationId, vault: "unverified" };
  } else {
    const c = await getConversation(target.id);
    if (!c) return { ...base, blocker: "この会話は、すでに削除されているか見つかりません。" };
    base.childMemories = (await getAllMemoryObjects()).filter((o) => o.conversationId === c.id).length;
    prospective = { v: 1, kind: "conversation", id: c.id, deletedAt: now, startedAt: c.startedAt, ...(target.withMemories ? { cascade: true } : {}), vault: "unverified" };
  }
  if (access.kind === "none") return base;
  if (access.kind === "denied") return { ...base, blocker: "保存先への書き込みの許可が必要です。許可してから、もう一度「削除」を押してください。" };
  try {
    const plan = await dryRunVaultDeletion(access.root, prospective);
    const paths = plan.edits.map((e) => e.path);
    return { ...base, plan, files: paths.filter((p) => !isMetadata(p)), metadataFiles: paths.filter(isMetadata).length };
  } catch (e) {
    return { ...base, blocker: explainDeletionError(e) };
  }
}

/** The plan the user confirmed and the plan rebuilt from the real tombstone must change exactly the same things. */
export function samePlan(a: VaultDeletionPlan, b: VaultDeletionPlan): boolean {
  return a.vaultId === b.vaultId && JSON.stringify(a.edits) === JSON.stringify(b.edits) && JSON.stringify([...a.ids].sort()) === JSON.stringify([...b.ids].sort());
}

export async function executeDelete(review: DeleteReview, access: VaultAccess, now: string = new Date().toISOString()): Promise<DeleteOutcome> {
  if (review.target.kind === "note") return executeNoteDelete(review as NoteDeleteReview, access);
  if (review.blocker) return { status: "refused", message: review.blocker };
  const { target } = review;
  // 1. this device + tombstone, in one transaction (nothing is left half-deleted here)
  let removed: boolean;
  try {
    removed = target.kind === "memory" ? (await deleteMemoryByUser(target.id, now)).status === "deleted"
      : target.withMemories ? (await deleteConversationWithMemoriesByUser(target.id, now)).conversation.status === "deleted"
      : (await deleteConversationByUser(target.id, now)).status === "deleted";
  } catch (e) { return { status: "refused", message: explainDeletionError(e) }; }
  if (!removed) return { status: "refused", message: "すでに削除されているか、見つかりませんでした。" };
  if (!review.plan || access.kind !== "ready") return { status: "done", vault: "not-connected" };
  // 2. the Vault: the real plan must equal the confirmed one
  try {
    const tombstone = await getTombstone(target.kind, target.id);
    if (!tombstone) return { status: "incomplete", message: explainDeletionError(new Error("deletion-intent-changed")) };
    const real = await previewVaultDeletion(access.root, tombstone);
    if (!samePlan(review.plan, real)) return { status: "incomplete", message: "確認したあとに、保存先の内容が変わりました。保存先のファイルは変更していません。「削除を続ける」で、変更内容をもう一度確認してください。" };
    await confirmVaultDeletion(access.root, real);
    return { status: "done", vault: "deleted" };
  } catch (e) { return { status: "incomplete", message: explainDeletionError(e) }; }
}


// ---- Note deletion (entry redesign unit 4-2) ---------------------------------------------------------------------------------------------
// The note and every Memory made from it (all generations, including copies that exist only
// in the Vault) are deleted; Memories from other records are never touched. The Source file
// is not removed: it becomes the deletion marker, so the deletion propagates through normal
// sync and the body can not return. Without a connected/granted Vault the local deletion
// still completes (marker outbox + tombstone remain) and converges on a later connection
// through marker projection and automatic resume.

export interface NoteDeleteReview extends DeleteReview {
  noteId: string;
  /** the exact version the user is confirming (re-checked inside the deletion transaction) */
  expectedUpdatedAt: string;
  expectedContentHash: string;
  /** deletion timestamp fixed at confirmation time, so the marker is identical in the dry-run plan and the real plan */
  deletedAt: string;
  /** derived Memories on this device */
  localMemoryCount: number;
  /**
   * Total derived Memories (this device + Vault-only copies from the dry-run plan).
   * null when the total can not be determined (no Vault plan): the screen must not show
   * an inaccurate count then.
   */
  memoryCount: number | null;
  /** why the Vault plan could not be built (the local deletion can still proceed) */
  vaultBlocker: string | null;
}

export async function prepareNoteDelete(noteId: string, access: VaultAccess, now: string = new Date().toISOString()): Promise<NoteDeleteReview> {
  const base: NoteDeleteReview = {
    target: { kind: "note", id: noteId }, linkedMemories: 0, childMemories: 0, plan: null, files: [], metadataFiles: 0, blocker: null,
    noteId, expectedUpdatedAt: "", expectedContentHash: "", deletedAt: now, localMemoryCount: 0, memoryCount: null, vaultBlocker: null,
  };
  const source = await getSource(noteId);
  if (!source || !isNoteSource(source) || isNoteDeletionMarker(source)) {
    return { ...base, blocker: "このメモは、すでに削除されているか見つかりません。" };
  }
  const localIds = new Set((await getAllMemoryObjects()).filter((m) => memoryOriginSourceId(m) === noteId).map((m) => m.id));
  const marker = makeNoteDeletionMarker(source, now);
  const review: NoteDeleteReview = {
    ...base, childMemories: localIds.size, localMemoryCount: localIds.size,
    expectedUpdatedAt: source.updatedAt, expectedContentHash: noteContentHash(source.content),
  };
  if (access.kind !== "ready") return review;
  const prospective: Tombstone = {
    v: 1, kind: "source", id: source.id, deletedAt: now, sourceType: "note", cascade: true,
    markerCreatedAt: marker.createdAt, markerUpdatedAt: marker.updatedAt,
    deletedSourceUpdatedAt: source.updatedAt, deletedSourceHash: noteContentHash(source.content),
    vault: "unverified",
  };
  try {
    const plan = await dryRunVaultDeletion(access.root, prospective);
    const paths = plan.edits.map((e) => e.path);
    const allIds = new Set([...localIds, ...plan.ids.filter((id) => id !== noteId)]);
    return { ...review, plan, files: paths.filter((p) => !isMetadata(p)), metadataFiles: paths.filter(isMetadata).length, memoryCount: allIds.size };
  } catch (e) {
    // The Vault part can not be confirmed right now (changed copy, malformed metadata, ...).
    // The local deletion is still safe and proceeds; the Vault part stays as an incomplete
    // deletion for the user to continue. No count is shown.
    return { ...review, vaultBlocker: explainDeletionError(e) };
  }
}

export async function executeNoteDelete(review: NoteDeleteReview, access: VaultAccess): Promise<DeleteOutcome> {
  if (review.blocker) return { status: "refused", message: review.blocker };
  let removed;
  try {
    removed = await deleteNoteByUser(
      { id: review.noteId, updatedAt: review.expectedUpdatedAt, contentHash: review.expectedContentHash },
      review.deletedAt,
    );
  } catch (e) { return { status: "refused", message: explainDeletionError(e) }; }
  if (removed.status === "version-changed") {
    return { status: "refused", message: "確認したあとに、このメモが別の画面で更新されました。何も削除していません。もう一度確認してください。" };
  }
  if (removed.status !== "deleted") return { status: "refused", message: "すでに削除されているか、見つかりませんでした。" };
  if (access.kind !== "ready") return { status: "done", vault: "not-connected" };
  if (!review.plan) {
    return { status: "incomplete", message: review.vaultBlocker ?? "保存先の分を確認できなかったため、この端末の分だけを削除しました。「削除を続ける」で保存先の分を進めてください。" };
  }
  try {
    const tombstone = await getTombstone("source", review.noteId);
    if (!tombstone) return { status: "incomplete", message: explainDeletionError(new Error("deletion-intent-changed")) };
    const real = await previewVaultDeletion(access.root, tombstone);
    if (!samePlan(review.plan, real)) return { status: "incomplete", message: "確認したあとに、保存先の内容が変わりました。保存先のファイルは変更していません。「削除を続ける」で、変更内容をもう一度確認してください。" };
    await confirmVaultDeletion(access.root, real);
    return { status: "done", vault: "deleted" };
  } catch (e) { return { status: "incomplete", message: explainDeletionError(e) }; }
}

/** Deletions that still need the user: the Vault part is pending (interrupted), or was never started although a Vault was paired. Children of a cascade follow their parent. */
export async function listIncompleteDeletions(): Promise<Tombstone[]> {
  // A note deleted while no Vault was paired converges on a later connection (unit 4-2);
  // it is only "incomplete" once a Vault is actually paired (before that, the local
  // deletion is complete and there is nothing for the user to continue).
  const paired = typeof (await getVaultIdentityRecord())?.vaultId === "string";
  return (await listTombstones()).filter((t) =>
    !t.physicalDeletionParent && t.physicalDeletion !== "complete" && t.vault !== "kept" && t.vault !== "absent"
    && (t.physicalDeletion === "pending" || typeof t.vaultId === "string"
      || (paired && t.kind === "source" && t.cascade === true)
      // Unit 4-3: a superseded-generation cleanup owner deleted while unpaired
      // converges on the Vault connected later, like a note deletion.
      || (paired && t.kind === "memory" && t.noteCleanup === true && !!t.cleanupIds?.length)));
}

export interface ContinueReview { tombstone: Tombstone; plan: VaultDeletionPlan; repair: boolean; files: string[]; metadataFiles: number; allowSourceChanged?: boolean }
/** "Continue deleting": re-verifies the Vault, the current files and the saved plan, then returns what would change. Nothing is written. */
export async function continueDelete(seen: Tombstone, access: VaultAccess): Promise<ContinueReview> {
  if (access.kind === "none") throw new Error("vault-deletion:vault-handle-changed");
  if (access.kind === "denied") throw new Error("vault-deletion:permission-required");
  let t = (await getTombstone(seen.kind, seen.id)) ?? seen;
  // A note deleted while disconnected binds to the Vault now connected, on this explicit path.
  if (t.vaultId == null) {
    const identity = await getVaultIdentityRecord();
    if (identity?.vaultId) t = (await bindTombstoneVaultIdIfUnbound(t, identity.vaultId)) ?? t;
  }
  let plan: VaultDeletionPlan; let repair = false;
  // Continuing is an explicit re-confirmation with the current state in front of the user,
  // so a Vault copy that changed after the original confirmation may be included here.
  try { plan = await previewVaultDeletion(access.root, t, { allowSourceChanged: true }); }
  catch (e) {
    // a file in an unexpected state (torn write / outside edit): the existing content review + repair flow
    if (/content-review-required/.test((e as Error)?.message ?? "") && t.physicalDeletion === "pending") { plan = await previewVaultDeletionRepair(access.root, t); repair = true; }
    else throw e;
  }
  const paths = plan.edits.map((e) => e.path);
  return { tombstone: t, plan, repair, files: paths.filter((p) => !isMetadata(p)), metadataFiles: paths.filter(isMetadata).length, allowSourceChanged: true };
}
export async function finishContinuedDelete(access: VaultAccess, review: ContinueReview): Promise<DeleteOutcome> {
  if (access.kind !== "ready") return { status: "refused", message: explainDeletionError(new Error("vault-deletion:permission-required")) };
  try { await confirmVaultDeletion(access.root, review.plan, { allowSourceChanged: review.allowSourceChanged }); return { status: "done", vault: "deleted" }; }
  catch (e) { return { status: "incomplete", message: explainDeletionError(e) }; }
}

export interface AutoResumeResult { resumed: number; stopped: number }
let autoResumeInFlight: Promise<AutoResumeResult> | null = null;
/**
 * Automatic resume of CONFIRMED note deletions after a restart / reconnect (unit 4-2,
 * owner decision 8). Only note Source cascade tombstones are resumed; the existing
 * conversation-deletion resume behaviour is unchanged. The resume never exceeds what the
 * user already confirmed:
 *  - a journaled plan is replayed exactly (retryVaultDeletion); a torn write, a changed
 *    file or an unknown reappearance stops it and leaves the incomplete-deletion UI;
 *  - a plan that was never built is built once from the confirmed cascade (the note plus
 *    every Memory derived from it, including Vault-only copies) and must rebuild
 *    identically at confirmation time (confirmVaultDeletion's internal comparison);
 *  - a Vault copy of the note newer than the confirmed version stops the plan
 *    (source-changed) instead of being overwritten.
 * Vault access must already be granted; this never prompts.
 */
export function autoResumeNoteDeletions(access?: VaultAccess): Promise<AutoResumeResult> {
  if (autoResumeInFlight) return autoResumeInFlight;
  autoResumeInFlight = (async (): Promise<AutoResumeResult> => {
    const result: AutoResumeResult = { resumed: 0, stopped: 0 };
    const vaultAccess = access ?? await resolveGrantedVaultAccess();
    if (vaultAccess.kind !== "ready") return result;
    const identity = await getVaultIdentityRecord();
    if (!identity?.vaultId) return result;
    const targets = (await listTombstones()).filter((t) =>
      t.kind === "source" && t.cascade === true && !t.physicalDeletionParent
      && t.physicalDeletion !== "complete" && t.vault !== "kept" && t.vault !== "absent");
    for (const seen of targets) {
      try {
        let t = seen;
        if (t.vaultId == null) {
          const bound = await bindTombstoneVaultIdIfUnbound(t, identity.vaultId);
          if (!bound) { result.stopped += 1; continue; }
          t = bound;
        }
        if (t.vaultId !== identity.vaultId) { result.stopped += 1; continue; }
        if (t.physicalDeletion === "pending") {
          await retryVaultDeletion(vaultAccess.root, t);
        } else {
          const plan = await previewVaultDeletion(vaultAccess.root, t);
          await confirmVaultDeletion(vaultAccess.root, plan);
        }
        result.resumed += 1;
      } catch {
        // Stopped safely: the incomplete-deletion UI owns it from here.
        result.stopped += 1;
      }
    }
    return result;
  })().finally(() => { autoResumeInFlight = null; });
  return autoResumeInFlight;
}

// ---- Conversation-centred deletion: the only deletion the user sees ---------------------------------------------------------------------------------------------
// What is deleted is decided by OWNERSHIP, never by matching titles or text: the conversation, and every Memory / Reflection whose `conversationId` is that
// conversation (a Memory's lineage never changes, see db.ts assertMemoryLineage). Other conversations that talk about the same topic are not touched; their
// Memories that link to a deleted Memory only lose the link (done by the engine). A Memory whose origin can not be established is never deleted by guess.

export interface ConversationPreview { title: string; date: string; excerpt: string }
export interface ConversationDeleteReview extends DeleteReview {
  conversationId: string;
  preview: ConversationPreview;
  /** normal Memories owned by the conversation (device + Vault-only copies found by the dry run) */
  memoryCount: number;
  reflectionCount: number;
  /** Memories listed by the conversation whose origin is another conversation / unknown: they are kept */
  keptUnverified: number;
}
export type ConversationResolution = { ok: true; conversationId: string } | { ok: false; message: string };

const jstDate = (iso: string): string => { const t = Date.parse(iso); return Number.isFinite(t) ? new Date(t + 9 * 3600_000).toISOString().slice(0, 10) : iso.slice(0, 10); };
const clip = (text: string, n: number) => (text.length > n ? `${text.slice(0, n)}…` : text);

/** "Delete" was pressed on a Memory (calendar detail): which conversation does it belong to? Unknown origin -> nothing is deleted, with the reason. */
export async function resolveConversationOfMemory(memoryId: string): Promise<ConversationResolution> {
  const m = await getMemoryObject(memoryId);
  if (!m) return { ok: false, message: "この記憶は、この端末にまだ取り込まれていません。同期が終わってから、もう一度お試しください。何も削除していません。" };
  if (m.sourceId && !m.conversationId) return { ok: false, message: "この記憶は、会話ではなく取り込んだ素材から作られたため、ここからは削除できません。何も削除していません。" };
  if (!m.conversationId) return { ok: false, message: "この記憶の元の会話を確認できないため、削除する範囲を確定できません。何も削除していません。" };
  if (!(await getConversation(m.conversationId))) return { ok: false, message: "この記憶の元の会話が、この端末にまだ取り込まれていません。同期が終わってから、もう一度お試しください。何も削除していません。" };
  return { ok: true, conversationId: m.conversationId };
}

export async function prepareConversationDelete(conversationId: string, access: VaultAccess, now: string = new Date().toISOString()): Promise<ConversationDeleteReview> {
  const c = await getConversation(conversationId);
  const empty: ConversationDeleteReview = {
    target: { kind: "conversation", id: conversationId, withMemories: true }, linkedMemories: 0, childMemories: 0, plan: null, files: [], metadataFiles: 0, blocker: null,
    conversationId, preview: { title: "", date: "", excerpt: "" }, memoryCount: 0, reflectionCount: 0, keptUnverified: 0,
  };
  if (!c) return { ...empty, blocker: "この会話は、この端末にまだ取り込まれていないか、すでに削除されています。同期が終わってから、もう一度お試しください。何も削除していません。" };
  const base = await prepareDelete({ kind: "conversation", id: conversationId, withMemories: true }, access, now);
  const all = await getAllMemoryObjects();
  const owned = all.filter((m) => m.conversationId === conversationId);
  const reflections = owned.filter((m) => m.metadata.source === "system-generated").length;
  let memories = owned.length - reflections;
  if (base.plan) memories += Math.max(0, base.plan.ids.length - 1 - owned.length);             // copies that exist only in the Vault
  const byId = new Map(all.map((m) => [m.id, m]));
  const keptUnverified = (c.memoryObjectIds ?? []).filter((id) => { const m = byId.get(id); return !!m && m.conversationId !== conversationId; }).length;
  const firstUser = c.turns.find((t) => t.role === "user")?.content ?? "";
  const excerpt = c.turns.slice(0, 2).map((t) => t.content).join(" / ");
  return { ...base, conversationId, preview: { title: clip(firstUser || "(発言なし)", 60), date: jstDate(c.startedAt), excerpt: clip(excerpt, 140) }, memoryCount: memories, reflectionCount: reflections, keptUnverified };
}
