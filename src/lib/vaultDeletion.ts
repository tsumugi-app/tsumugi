/** Explicit Vault erasure. No startup worker: preview, confirmation, then a durable,
 * replayable compare-before-write plan. All browser writers are excluded by world
 * + save locks. OS applications do not participate in Web Locks (see lifecycle doc).
 */
import {
  beginPhysicalDeletion, finishPhysicalDeletion, getTombstone, readPhysicalDeletionJournal,
  getVaultIdentityRecord, getActiveVaultEpoch, getCommittedVaultEpoch, getVaultWorldJournalVersion,
  getRegistryGenerationEpoch, bumpRegistryGenerationEpoch, loadVaultHandle, getSource, type Tombstone,
} from "./db";
import { isRecoveryBlockingNormalWrites } from "./vaultRecoveryJournal";
import { withVaultSaveLock } from "./vaultSaveLock";
import { writeFileHandleContent } from "./vaultWriter";
import type { MemoryObject, Source } from "./types";
import { parseFrontmatter, parseMemoryDayFile, memoryObjectToMarkdown, memoryObjectToMarkdownWithoutRelatedLinks, parseSourceMarkdown, sourceToMarkdown } from "./markdown";
import { isNoteDeletionMarker, isNoteSource, makeNoteDeletionMarker, noteContentHash, readNoteCaptureState, NOTE_CURRENT_MEMORY_IDS_KEY, NOTE_DELETED_AT_KEY, NOTE_DELETION_MARKER_TITLE, NOTE_FORMAT, NOTE_FORMAT_KEY } from "./noteSource";
import { computeMonthAggregate, fileNameFor, getVaultBackend, hashVaultText, dayFileRegistryKey, vaultRegistryBucketOf, hasAnyDetachedVaultWriteInFlightAnyTab, type HistoryMonthIndex } from "./vault";

export interface DeletionEdit { path: string; before: string | null; after: string | null }
export interface VaultDeletionPlan {
  version: 1; tombstone: Tombstone; vaultId: string; epoch: number;
  ids: string[]; edits: DeletionEdit[];
  /** Days (YYYY-MM-DD) whose History counts the plan corrects. Kept in the saved plan so a continuation rebuilt later still corrects them, even after the Markdown that named them is gone. */
  affectedDays?: string[];
  /** A fresh explicit review can repair a partial Worker write; bound to the saved plan. */
  repairOf?: string;
}
const fail = (reason: string): never => { throw new Error(`vault-deletion:${reason}`); };
const object = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v); // eslint-disable-line @typescript-eslint/no-explicit-any
const json = (s: string) => { const v: unknown = JSON.parse(s); if (!object(v)) return fail("malformed-metadata"); return v; };
const encode = (v: unknown) => JSON.stringify(v, null, 2);
const safePath = (p: string) => p.length > 0 && !p.includes("\\") && p.split("/").every((x) => x !== "" && x !== "." && x !== "..");
async function parent(root: FileSystemDirectoryHandle, path: string, create = false) {
  if (!safePath(path)) return fail("unsafe-path");
  const parts = path.split("/"); let dir = root;
  for (const p of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(p, { create });
  return { dir, name: parts.at(-1)! };
}
async function read(root: FileSystemDirectoryHandle, path: string): Promise<string | null> {
  try { const { dir, name } = await parent(root, path); return await (await (await dir.getFileHandle(name)).getFile()).text(); }
  catch (e) { if ((e as Error).name === "NotFoundError") return null; throw e; }
}
async function write(root: FileSystemDirectoryHandle, e: DeletionEdit) {
  const { dir, name } = await parent(root, e.path, e.after !== null);
  if (e.after === null) { await dir.removeEntry(name); return; }
  const file = await dir.getFileHandle(name, { create: true });
  if (typeof file.createWritable !== "function") {
    // Existing OPFS Worker writer verifies readback and attempts rollback on a live failure.
    // A killed Worker is recovered only by an explicit, content-reviewed repair below.
    await writeFileHandleContent(file, e.after); return;
  }
  const stream = await file.createWritable();
  try { await stream.write(e.after); await stream.close(); }
  catch (error) { try { await stream.abort(); } catch { /* retain the original failure */ } throw error; }
}
/** Complete enumeration or throw. Hidden archives are deliberately never erased. */
async function inventory(root: FileSystemDirectoryHandle): Promise<Map<string, string>> {
  const files = new Map<string, string>(); let count = 0;
  async function walk(dir: FileSystemDirectoryHandle, prefix = "", depth = 0): Promise<void> {
    if (depth > 64) return fail("scan-too-deep");
    for await (const [name, h] of dir.entries()) {
      if (++count > 20000) return fail("scan-too-large");
      if (name.startsWith(".") && !(prefix === "" && name === ".tsumugi")) continue;
      const path = prefix + name;
      if (h.kind === "directory") {
        if (!path.startsWith(".tsumugi/") || path === ".tsumugi/history" || path === ".tsumugi/registry") await walk(h as FileSystemDirectoryHandle, path + "/", depth + 1);
      } else if (path.toLowerCase().endsWith(".md") || /^\.tsumugi\/(index|history-meta|registry-meta|vault-identity)\.json$/.test(path) || /^\.tsumugi\/(history|registry)\/[^/]+\.json$/.test(path)) {
        files.set(path, await (await (h as FileSystemFileHandle).getFile()).text());
      }
    }
  }
  await walk(root); return files;
}
interface Entry { raw: string; separator: string; fm?: Record<string, unknown> }
/** エントリ区切りは改行形式に寛容に分割する（復元parserと同じ境界）。CRLFのday-fileをLF固定の文字列で
 * 分割すると全体が1エントリになり、削除対象の特定を誤る（残るはずの記録まで消す／対象が消えない）。
 * 各エントリの生バイトと、実際に前にあった区切り文字列そのものを保持し、残すエントリは一切書き換えない。 */
const ENTRY_SEPARATOR_SPLIT = /(\r?\n<!-- tsumugi:entry -->\r?\n\r?\n)/;
function entries(text: string): Entry[] {
  const first = parseFrontmatter(text.trim())?.frontmatter;
  // Conversations, Reflections and Sources are single records, even when their prose contains a day separator.
  if (typeof first?.startedAt === "string" || first?.source === "system-generated"
    || (typeof first?.sourceType === "string" && typeof first?.createdAt === "string" && typeof first?.date !== "string")) {
    return [{ raw: text, separator: "", fm: first }];
  }
  const parts = text.split(ENTRY_SEPARATOR_SPLIT);
  const result: Entry[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    result.push({ raw: parts[i], separator: i === 0 ? "" : parts[i - 1], fm: parseFrontmatter(parts[i].trim())?.frontmatter });
  }
  return result;
}
type EntryKind = "conversation" | "memory" | "source";
const entryKind = (f: Record<string, unknown>): EntryKind | null =>
  typeof f.startedAt === "string" ? "conversation"
  : typeof f.date === "string" ? "memory"
  : typeof f.sourceType === "string" && typeof f.createdAt === "string" ? "source" : null;
/** The Source a Memory entry came from: top-level sourceId, or the metadata.sourceDetail.sourceId copy alone. */
function entryOriginSourceId(f: Record<string, unknown>): string | undefined {
  if (typeof f.sourceId === "string" && f.sourceId) return f.sourceId;
  if (typeof f.sourceDetail === "string") {
    try {
      const detail = JSON.parse(f.sourceDetail) as unknown;
      if (object(detail) && typeof detail.sourceId === "string" && detail.sourceId) return detail.sourceId;
    } catch { /* unreadable detail: no origin evidence */ }
  }
  return undefined;
}
const isSourceCascade = (t: Tombstone) => t.kind === "source" && t.cascade === true;
/**
 * Unit 4-3 old-generation cleanup: the owner Memory tombstone carries every
 * superseded id of ONE generation change, so the whole generation is removed
 * by one plan (design §8.3) instead of one inventory scan per Memory. Only
 * those exact ids are targets — unknown / losing generations derived from the
 * same note are never discovered or deleted by this plan.
 */
const isNoteCleanupPlan = (t: Tombstone) => t.kind === "memory" && t.noteCleanup === true && !!t.cleanupSourceId && !!t.cleanupIds?.length;
/**
 * What the plan does with one entry: "delete" (remove it), "marker" (a note Source file is
 * REPLACED by its deletion marker, never removed — unit 4-2), or "keep".
 */
function entryAction(p: Entry, t: Tombstone): "keep" | "delete" | "marker" {
  const f = p.fm;
  if (!f) return "keep";
  if (isNoteCleanupPlan(t)) {
    if (typeof f.id !== "string" || !t.cleanupIds!.includes(f.id)) return "keep";
    // The id alone is not ownership evidence: the entry must be a Tsumugi Memory
    // derived from the very note whose generation change superseded it.
    if (f.tsumugi !== true) return fail("matching-record-not-owned");
    if (entryKind(f) !== "memory" || entryOriginSourceId(f) !== t.cleanupSourceId) return fail("ambiguous-record-kind");
    return "delete";
  }
  const idMatch = f.id === t.id;
  const conversationChild = t.kind === "conversation" && t.cascade === true && f.conversationId === t.id;
  const sourceChild = isSourceCascade(t) && entryKind(f) === "memory" && entryOriginSourceId(f) === t.id;
  if (!idMatch && !conversationChild && !sourceChild) return "keep";
  // An ID mention / hand-written document is not ownership evidence.
  if (f.tsumugi !== true) return fail("matching-record-not-owned");
  const kind = entryKind(f);
  if (!kind || (idMatch && kind !== t.kind)) return fail("ambiguous-record-kind");
  if (sourceChild) return "delete";
  if (conversationChild && !idMatch) return kind === "memory" ? "delete" : "keep";
  if (isSourceCascade(t)) {
    // Only a note Source is replaced by a marker; anything else under this id stops the plan.
    let source: Source;
    try { source = parseSourceMarkdown(p.raw); } catch { return fail("ambiguous-record-kind"); }
    if (!isNoteSource(source) && !isNoteDeletionMarker(source)) return fail("ambiguous-record-kind");
    return isNoteDeletionMarker(source) ? "keep" : "marker";
  }
  return "delete";
}
const target = (p: Entry, t: Tombstone): boolean => entryAction(p, t) !== "keep";

/**
 * Unit 4-3 cleanup re-verification (every execution path: first run, manual
 * "continue deleting", repair, one-click retry): a cleanup target must still
 * be OUTSIDE the note's current Memory set in the Vault copy of the Source.
 * Another device may have restored the id into the current set after the
 * local deletion; the Source file is not itself a plan edit, so plan
 * rebuild/equality alone cannot catch that. A marker's current set is empty.
 * An unreadable capture state stops the plan (cannot confirm). No Source
 * file in the Vault means no current set exists there to restore into.
 * Note deletion (source cascade, all derived Memories) is unaffected.
 */
function assertCleanupTargetsNotCurrent(files: Map<string, string>, t: Tombstone): void {
  if (!isNoteCleanupPlan(t)) return;
  const targets = new Set(t.cleanupIds!);
  for (const [path, text] of files) {
    if (!path.toLowerCase().endsWith(".md") || path.startsWith(".tsumugi/")) continue;
    for (const p of entries(text)) {
      if (!p.fm || p.fm.id !== t.cleanupSourceId || entryKind(p.fm) !== "source") continue;
      if (p.fm.tsumugi !== true) return fail("matching-record-not-owned");
      let source: Source;
      try { source = parseSourceMarkdown(p.raw); } catch { return fail("cleanup-source-unreadable"); }
      if (isNoteDeletionMarker(source)) continue;
      if (!isNoteSource(source)) return fail("ambiguous-record-kind");
      const state = readNoteCaptureState(source);
      if (!state) return fail("cleanup-source-state-unknown");
      if (state.currentMemoryIds.some((id) => targets.has(id))) return fail("cleanup-target-current");
    }
  }
}

/** The same re-verification against the local canonical Source (preview/confirm). */
async function assertCleanupTargetsNotCurrentLocally(t: Tombstone): Promise<void> {
  if (!isNoteCleanupPlan(t)) return;
  const local = await getSource(t.cleanupSourceId!);
  if (!local || isNoteDeletionMarker(local)) return;
  if (!isNoteSource(local)) return fail("ambiguous-record-kind");
  const state = readNoteCaptureState(local);
  if (!state) return fail("cleanup-source-state-unknown");
  const targets = new Set(t.cleanupIds!);
  if (state.currentMemoryIds.some((id) => targets.has(id))) return fail("cleanup-target-current");
}

/** Change only known reference fields in frontmatter; body and unknown fields stay byte-for-byte. */
function withoutDeletedReferences(entry: Entry, ids: Set<string>): Entry {
  const f = entry.fm; if (f?.tsumugi !== true) return entry;
  let raw = entry.raw;
  const replace = (key: string, value: string) => {
    const block = /^(\s*---\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$))/.exec(raw);
    if (!block) return fail("reference-frontmatter-unreadable");
    const pattern = new RegExp(`^[ \\t]*${key}[ \\t]*:[^\\r\\n]*`, "gm");
    if ([...block[2].matchAll(pattern)].length !== 1) return fail("ambiguous-reference-field");
    raw = block[1] + block[2].replace(pattern, `${key}: ${value}`) + block[3] + raw.slice(block[0].length);
  };
  if (Array.isArray(f.memoryObjectIds)) {
    const kept = f.memoryObjectIds.filter((id) => typeof id !== "string" || !ids.has(id));
    if (kept.length !== f.memoryObjectIds.length) replace("memoryObjectIds", JSON.stringify(kept));
  }
  if (typeof f.links === "string") {
    const links: unknown = JSON.parse(f.links);
    if (!Array.isArray(links) || links.some((l) => !object(l))) return fail("malformed-links");
    const kept = links.filter((l) => !ids.has(l.sourceId) && !ids.has(l.targetId));
    if (kept.length !== links.length) replace("links", JSON.stringify(JSON.stringify(kept)));
  }
  return { ...entry, raw };
}

/**
 * 残る記録のハッシュ：記録済みの値が今の版と一致する記録（Tsumugiが書いた版）は、この削除が書く内容へ進める。一致しない記録（手で編集された可能性がある）は記録済みの値のまま、
 * 記録の無い記録には足さない（ファイルから計算すると、手で編集された記録を「Tsumugiが書いた版」と取り違える）。
 */
const survivingMemberHashes = (prior: unknown, before: string | undefined, members: MemoryObject[]): Record<string, string> => {
  const known = object(prior) ? prior : {};
  const hashOf = (m: MemoryObject) => hashVaultText(memoryObjectToMarkdown(m));
  // 「関連：」表示セクション導入前に記録されたhash（セクション無しの形）も同じ版として証明に使う
  const proven = new Set((typeof before === "string" ? parseMemoryDayFile(before) : []).filter((m) => known[m.id] === hashOf(m) || known[m.id] === hashVaultText(memoryObjectToMarkdownWithoutRelatedLinks(m))).map((m) => m.id));
  return Object.fromEntries(members.flatMap((m) => (proven.has(m.id) ? [[m.id, hashOf(m)]] : typeof known[m.id] === "string" ? [[m.id, known[m.id] as string]] : [])));
};

export interface VaultDeletionPlanOptions {
  /**
   * Explicit re-confirmation only (the "continue deleting" review): the Vault copy of the
   * note changed after the deletion was confirmed, and the user is confirming again with
   * that state in front of them. Automatic resume and the first execution never set this.
   */
  allowSourceChanged?: boolean;
}

/** The exact deletion-marker Markdown for a note cascade tombstone (unit 4-2). */
function markerMarkdown(t: Tombstone, vaultSource?: Source): string | null {
  if (t.markerCreatedAt && t.markerUpdatedAt) {
    return sourceToMarkdown({
      id: t.id, sourceType: "note", title: NOTE_DELETION_MARKER_TITLE, content: "",
      sourceDetail: { [NOTE_FORMAT_KEY]: NOTE_FORMAT, [NOTE_DELETED_AT_KEY]: t.deletedAt, [NOTE_CURRENT_MEMORY_IDS_KEY]: "[]" },
      createdAt: t.markerCreatedAt, updatedAt: t.markerUpdatedAt,
    });
  }
  // A tombstone without marker identity (e.g. orphan cleanup): derive from the Vault copy itself.
  return vaultSource ? sourceToMarkdown(makeNoteDeletionMarker(vaultSource, t.deletedAt)) : null;
}

/** Pure plan builder used by both browser and fault-injection tests. No file is created. */
export function buildVaultDeletionPlan(files: Map<string, string>, t: Tombstone, vaultId: string, epoch: number, priorIds: string[] = [], priorDays: string[] = [], options: VaultDeletionPlanOptions = {}): VaultDeletionPlan {
  assertCleanupTargetsNotCurrent(files, t);
  const sourceCascade = isSourceCascade(t);
  // Records actually removed. For a note cascade the Source itself is NOT removed: its file
  // becomes the deletion marker and its index/Registry rows are retained with the marker hash.
  const deletedIds = new Set<string>(priorIds.filter((id) => !sourceCascade || id !== t.id));
  if (!sourceCascade) deletedIds.add(t.id);
  if (isNoteCleanupPlan(t)) for (const id of t.cleanupIds!) deletedIds.add(id);
  const edits: DeletionEdit[] = []; const changedPaths = new Map<string, string | null>();
  const affectedDays = new Set<string>(priorDays);
  if (t.date) affectedDays.add(t.date.slice(0, 10));
  const remainingByDay = new Map<string, Set<string>>();
  const remainingPathsByDay = new Map<string, Set<string>>();
  let sourceEntrySeen = false;
  // Discover the complete cascade before editing references in an earlier file.
  for (const [path, text] of files) if (path.toLowerCase().endsWith(".md") && !path.startsWith(".tsumugi/")) {
    for (const p of entries(text)) {
      const action = entryAction(p, t);
      if (action === "delete" && typeof p.fm?.id === "string") deletedIds.add(p.fm.id);
      if (sourceCascade && p.fm?.id === t.id && entryKind(p.fm) === "source") sourceEntrySeen = true;
    }
  }
  for (const [path, text] of files) {
    if (!path.toLowerCase().endsWith(".md") || path.startsWith(".tsumugi/")) continue;
    const parts = entries(text);
    const kept: Entry[] = [];
    for (const p of parts) {
      const action = entryAction(p, t);
      if (action === "delete") {
        if (typeof p.fm?.id !== "string") return fail("missing-id");
        deletedIds.add(p.fm.id);
        if (typeof p.fm.date === "string") affectedDays.add(p.fm.date.slice(0, 10));
        continue;
      }
      if (action === "marker") {
        const vaultSource = parseSourceMarkdown(p.raw);
        if (t.markerCreatedAt && vaultSource.createdAt !== t.markerCreatedAt) return fail("ambiguous-record-kind");
        // A Vault copy newer than the version the user confirmed deleting (edited on another
        // device after the confirmation), or a same-timestamp different body, stops the plan:
        // it is never overwritten silently. An older (stale, not yet projected) copy is replaced.
        if (!options.allowSourceChanged && t.deletedSourceUpdatedAt
          && (Date.parse(vaultSource.updatedAt) > Date.parse(t.deletedSourceUpdatedAt)
            || (vaultSource.updatedAt === t.deletedSourceUpdatedAt && t.deletedSourceHash && noteContentHash(vaultSource.content) !== t.deletedSourceHash))) {
          return fail("source-changed");
        }
        const after = markerMarkdown(t, vaultSource);
        if (after === null) return fail("ambiguous-record-kind");
        kept.push({ ...p, raw: after });
        continue;
      }
      kept.push(withoutDeletedReferences(p, deletedIds));
    }
    for (const p of kept) {
      const f = p.fm;
      if (f?.tsumugi === true && typeof f.date === "string" && typeof f.id === "string" && f.source !== "system-generated") {
        const day = f.date.slice(0, 10); const set = remainingByDay.get(day) ?? new Set<string>(); set.add(f.id); remainingByDay.set(day, set);
        const paths = remainingPathsByDay.get(day) ?? new Set<string>(); paths.add(path); remainingPathsByDay.set(day, paths);
      }
    }
    const after = kept.length ? kept.map((p, i) => (i === 0 ? "" : p.separator) + p.raw).join("") : null;
    if (after !== text) {
      edits.push({ path, before: text, after }); changedPaths.set(path, after);
    }
  }
  // The note file is not in the Vault (never projected, or removed elsewhere): the marker is
  // still placed at the canonical path so the deletion propagates and the body cannot return.
  if (sourceCascade && !sourceEntrySeen) {
    const after = markerMarkdown(t);
    if (after !== null && t.markerCreatedAt) {
      const path = `Sources/${fileNameFor(t.id, t.markerCreatedAt)}`;
      const before = files.get(path);
      if (before !== undefined && before !== after) return fail("matching-record-not-owned");
      if (before === undefined) { edits.push({ path, before: null, after }); changedPaths.set(path, after); }
    }
  }
  const update = (path: string, transform: (v: Record<string, any>) => void) => { // eslint-disable-line @typescript-eslint/no-explicit-any
    const before = files.get(path); if (before === undefined) return;
    const v = json(before); const prior = encode(v); transform(v);
    if (encode(v) !== prior) edits.push({ path, before, after: encode(v) });
  };
  update(".tsumugi/index.json", (v) => { for (const id of deletedIds) delete v[id]; });
  for (const path of files.keys()) if (/^\.tsumugi\/registry\/[0-9a-f]{2}\.json$/.test(path)) update(path, (v) => {
    if (v.schemaVersion !== 1 || !object(v.records) || !object(v.files)) return fail("malformed-registry");
    for (const [p, row] of Object.entries(v.files)) {
      if (!object(row) || !Array.isArray(row.memberIds)) return fail("malformed-registry-row");
      const members = row.memberIds.filter((id: string) => !deletedIds.has(id));
      if (members.length === row.memberIds.length && !changedPaths.has(p)) continue;
      const content = changedPaths.has(p) ? changedPaths.get(p) : files.get(p);
      if (!members.length && (content === null || content === undefined)) {
        delete v.files[p]; for (const [key, value] of Object.entries(v.records)) if (value === p) delete v.records[key];
      } else {
        const actual = typeof content === "string" && row.recordType === "memory-day" ? parseMemoryDayFile(content) : [];
        row.memberIds = [...new Set([...members, ...actual.map((m) => m.id)])];
        // A surviving container retains its path guard even if the registry never knew its added members.
        if (row.status === "ok" && (!members.length || actual.some((m) => !members.includes(m.id)))) row.status = "needs-resync";
        if (object(row.memberHashes)) for (const id of deletedIds) delete row.memberHashes[id];
        // Exact confirmed content, with a deliberately stale stat so the write gate reads its hash.
        if (typeof content === "string") {
          // A deletion is not permission to adopt an unrelated external edit as a safe baseline.
          if (row.status === "ok" && row.contentHash !== hashVaultText(files.get(p) ?? "")) row.status = "needs-resync";
          row.contentHash = hashVaultText(content); row.size = new TextEncoder().encode(content).length; row.mtime = 0;
          if (row.recordType === "memory-day") row.memberHashes = survivingMemberHashes(row.memberHashes, files.get(p), parseMemoryDayFile(content));
        }
        // Existing conflict/needs-resync states are never relaxed by deletion.
      }
    }
    for (const id of deletedIds) delete v.records[id];
  });
  // Every surviving affected day container needs a guard, including a moved or previously
  // unregistered file. Do not make "all registered members were deleted" mean "safe new day".
  for (const day of affectedDays) {
    const survivors: { path: string; content: string }[] = [];
    for (const path of remainingPathsByDay.get(day) ?? []) {
      const before = files.get(path);
      const content = changedPaths.has(path) ? changedPaths.get(path) : before;
      if (typeof content === "string") survivors.push({ path, content });
    }
    if (!survivors.length) continue;
    const key = dayFileRegistryKey(day); const bucket = vaultRegistryBucketOf(key);
    const path = `.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`;
    const previous = edits.find((e) => e.path === path);
    const original = files.get(path) ?? null;
    const current = previous ? previous.after : original;
    const shard = current === null ? { schemaVersion: 1, bucket, records: {}, files: {} } : json(current);
    if (shard.schemaVersion !== 1 || !object(shard.records) || !object(shard.files)) return fail("malformed-registry");
    const guardedPath = shard.records[key];
    if (survivors.length === 1 && guardedPath === survivors[0].path && object(shard.files[guardedPath])) continue;
    for (const survivor of survivors) {
      const existing = shard.files[survivor.path];
      if (existing && (!object(existing) || existing.recordType !== "memory-day")) return fail("registry-path-collision");
      const members = parseMemoryDayFile(survivor.content);
      shard.files[survivor.path] = {
        ...existing, recordType: "memory-day", mtime: 0, size: new TextEncoder().encode(survivor.content).length,
        contentHash: hashVaultText(survivor.content), memberIds: members.map((m) => m.id),
        memberHashes: survivingMemberHashes(existing?.memberHashes, files.get(survivor.path), members),
        status: survivors.length > 1 || existing?.status === "conflict" ? "conflict" : "needs-resync",
      };
    }
    shard.records[key] = survivors[0].path;
    const next: DeletionEdit = { path, before: original, after: encode(shard) };
    if (previous) Object.assign(previous, next); else edits.push(next);
  }
  const aggregates: Record<string, { memories: number; conversations: number }> = {};
  for (const path of files.keys()) if (/^\.tsumugi\/history\/\d{4}-\d{2}\.json$/.test(path)) update(path, (v) => {
    if (!object(v.days)) return fail("malformed-history");
    for (const [day, row] of Object.entries(v.days)) {
      if (!object(row)) return fail("malformed-history-day");
      if (Array.isArray(row.conversations)) {
        for (const key of ["conversations", "normalMemories", "reflections"]) {
          if (!Array.isArray(row[key]) || row[key].some((r: unknown) => !object(r) || typeof r.id !== "string")) return fail("malformed-history-row");
          row[key] = row[key].filter((r: { id: string }) => !deletedIds.has(r.id));
        }
      } else {
        if (!Array.isArray(row.conversationIds) || !Array.isArray(row.reflectionIds) || typeof row.normalMemoryCount !== "number") return fail("malformed-history-v1");
        row.conversationIds = row.conversationIds.filter((id: string) => !deletedIds.has(id)); row.reflectionIds = row.reflectionIds.filter((id: string) => !deletedIds.has(id));
        if (affectedDays.has(day)) row.normalMemoryCount = remainingByDay.get(day)?.size ?? 0;
        row.memoryCount = row.normalMemoryCount + row.reflectionIds.length;
      }
    }
    aggregates[path.slice(-12, -5)] = computeMonthAggregate(v as HistoryMonthIndex);
  });
  update(".tsumugi/history-meta.json", (v) => {
    if (!object(v.months)) return fail("malformed-history-meta");
    for (const [month, aggregate] of Object.entries(aggregates)) v.months[month] = aggregate;
    if (Object.values(v.months).some((a) => !object(a) || typeof a.memories !== "number" || typeof a.conversations !== "number")) return fail("malformed-history-meta");
    v.totalMemories = Object.values(v.months).reduce((n, a) => n + a.memories, 0);
    v.totalConversations = Object.values(v.months).reduce((n, a) => n + a.conversations, 0);
  });
  // Invalidate the old generation BEFORE any Markdown / derived-data edit.
  const before = files.get(".tsumugi/registry-meta.json");
  if (before !== undefined) {
    const v = json(before); delete v.registryGeneration; v.dirtyOwnerInstanceId = null;
    edits.unshift({ path: ".tsumugi/registry-meta.json", before, after: encode(v) });
  }
  return { version: 1, tombstone: t, vaultId, epoch, ids: [t.id, ...[...deletedIds].filter((id) => id !== t.id)], edits, affectedDays: [...affectedDays].sort() };
}

/** Exact comparison, not a non-cryptographic hash. Accept before OR after for crash replay. */
export async function applyVaultDeletionEdits(root: FileSystemDirectoryHandle, plan: VaultDeletionPlan): Promise<void> {
  for (const e of plan.edits) {
    if (!safePath(e.path)) return fail("unsafe-path");
    const current = await read(root, e.path);
    if (current !== e.before && current !== e.after) return fail("content-changed:" + e.path);
  }
  for (const e of plan.edits) {
    const current = await read(root, e.path);
    if (current === e.after) continue;
    if (current !== e.before) return fail("content-changed:" + e.path);
    await write(root, e);
    if (await read(root, e.path) !== e.after) return fail("verification-failed:" + e.path);
  }
}

async function locked<T>(root: FileSystemDirectoryHandle, fn: (vaultId: string, epoch: number) => Promise<T>, mode: "read" | "readwrite" = "read"): Promise<T> {
  if (!navigator.locks) return fail("locks-unavailable");
  const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 15000);
  try { return await navigator.locks.request("tsumugi-vault-world", { mode: "exclusive", signal: controller.signal }, () => withVaultSaveLock(async () => {
    clearTimeout(timer);
    if (root.queryPermission && await root.queryPermission({ mode }) !== "granted") return fail("permission-required");
    if (await isRecoveryBlockingNormalWrites()) return fail("recovery-pending");
    // Issue #69 修正ラウンド4（直接書き込み共通gate）：削除は計画時点の内容を前提に
    // compare-before-writeで書き換えるため、同じファイルへの保存の残り処理（タイム
    // アウトした書き込みの遅れて着地する分）が残っていると、削除したメンバーが
    // 残り処理の着地で復活する。world＋保存ロック保持下では新しい残り処理は
    // 生まれないので、ここで1件でも残っていれば削除を始めずに拒否する
    // （Codex再レビュー[P1]、head e6a3f284）。
    if (await hasAnyDetachedVaultWriteInFlightAnyTab()) return fail("detached-write-in-flight");
    const epoch = await getActiveVaultEpoch(); const committed = await getCommittedVaultEpoch();
    if (committed.status !== "valid" || committed.epoch !== epoch || (await getVaultWorldJournalVersion()).status !== "current") return fail("incomplete-world");
    const identity = await getVaultIdentityRecord();
    if (!identity?.vaultId || identity.activeVaultEpoch !== epoch) return fail("unpaired-vault");
    const current = getVaultBackend() === "opfs" ? await navigator.storage.getDirectory() : await loadVaultHandle();
    if (!current || !await root.isSameEntry(current)) return fail("vault-handle-changed");
    const disk = await read(root, ".tsumugi/vault-identity.json");
    if (disk === null || json(disk).vaultId !== identity.vaultId) return fail("vault-identity-mismatch");
    return fn(identity.vaultId, epoch);
  })); } finally { clearTimeout(timer); }
}
/**
 * The same exclusive section (world-exclusive + save lock, permission, recovery-journal block, detached-write gate,
 * epoch/world/identity/handle checks) for the one other user-confirmed Vault file deletion: removing a single
 * unreadable file the user inspected from the save-state warning (vaultAttentionFile.ts). Nothing runs inside it
 * except that deletion, which re-verifies the file it was shown before writing.
 */
export async function withVaultFileDeletionLock<T>(root: FileSystemDirectoryHandle, fn: (vaultId: string, epoch: number) => Promise<T>): Promise<T> {
  return locked(root, fn, "readwrite");
}
/**
 * Read-only dry run for the FIRST confirmation screen, before anything has been deleted: builds the plan the engine would run for a record that is about to be
 * deleted (a prospective tombstone), under the same Vault / permission / world / identity checks, and writes nothing. It throws (and the caller deletes nothing)
 * when the Vault can not be verified, when ownership is unclear or when the metadata is malformed. The plan that is really executed is rebuilt from the real
 * tombstone afterwards and must equal this one (see deleteFlow.ts).
 */
export async function dryRunVaultDeletion(root: FileSystemDirectoryHandle, prospective: Tombstone): Promise<VaultDeletionPlan> {
  return locked(root, async (vaultId, epoch) => buildVaultDeletionPlan(await inventory(root), { ...prospective, vaultId }, vaultId, epoch));
}
export async function previewVaultDeletion(root: FileSystemDirectoryHandle, seen: Tombstone, options: VaultDeletionPlanOptions = {}): Promise<VaultDeletionPlan> {
  return locked(root, async (vaultId, epoch) => {
    const t = await getTombstone(seen.kind, seen.id);
    if (!t || JSON.stringify(t) !== JSON.stringify(seen) || t.vaultId !== vaultId) return fail("deletion-intent-changed");
    if (t.physicalDeletionParent) return fail("parent-deletion-required");
    const prior = await readPhysicalDeletionJournal(t.kind, t.id);
    const saved: VaultDeletionPlan | null = prior ? JSON.parse(prior) : null;
    if (saved) validateSavedPlan(saved, t, vaultId, epoch, true);
    if (saved) await assertReplayable(root, saved);
    const priorIds = saved?.ids ?? [];
    await assertCleanupTargetsNotCurrentLocally(t);
    return buildVaultDeletionPlan(await inventory(root), t, vaultId, epoch, priorIds, saved?.affectedDays ?? [], options);
  });
}
export async function confirmVaultDeletion(root: FileSystemDirectoryHandle, confirmed: VaultDeletionPlan, options: VaultDeletionPlanOptions = {}): Promise<void> {
  return locked(root, async (vaultId, epoch) => {
    if (confirmed.tombstone.physicalDeletionParent) return fail("parent-deletion-required");
    if (vaultId !== confirmed.vaultId || epoch !== confirmed.epoch) return fail("vault-world-changed");
    if (!confirmed.repairOf && confirmed.tombstone.physicalDeletion === "pending") {
      const raw = await readPhysicalDeletionJournal(confirmed.tombstone.kind, confirmed.tombstone.id);
      if (!raw) return fail("journal-missing");
      const saved: VaultDeletionPlan = JSON.parse(raw); validateSavedPlan(saved, confirmed.tombstone, vaultId, epoch, true);
      await assertReplayable(root, saved);
    }
    await assertCleanupTargetsNotCurrentLocally(confirmed.tombstone);
    const now = confirmed.repairOf
      ? await buildRepairPlan(root, confirmed.tombstone, vaultId, epoch)
      : buildVaultDeletionPlan(await inventory(root), confirmed.tombstone, vaultId, epoch, confirmed.ids, confirmed.affectedDays ?? [], options);
    if (JSON.stringify(now) !== JSON.stringify(confirmed)) return fail("preview-changed");
    await beginPhysicalDeletion(confirmed.tombstone, JSON.stringify(confirmed), ((confirmed.tombstone.kind === "conversation" || confirmed.tombstone.kind === "source") && confirmed.tombstone.cascade) || isNoteCleanupPlan(confirmed.tombstone) ? confirmed.ids.filter((id) => id !== confirmed.tombstone.id) : []);
    await execute(root, confirmed);
  }, "readwrite");
}
async function assertReplayable(root: FileSystemDirectoryHandle, saved: VaultDeletionPlan): Promise<void> {
  for (const e of saved.edits) {
    const current = await read(root, e.path);
    if (current !== e.before && current !== e.after) return fail("content-review-required:" + e.path);
  }
}
/**
 * `rebindEpoch` is true ONLY on the paths where the user reviews and explicitly confirms the changes again (preview, confirmation, repair preview): the saved plan was
 * made under an older world epoch (the same Vault was reconnected since), and the confirmed plan is rebuilt under the CURRENT epoch. Everything else is unchanged:
 * the Vault must be the very one the plan was made for (vaultId), the tombstone must be the same one, and (checked by the callers) every file must still be exactly
 * in its saved before or after state. The one-click retry keeps the strict epoch match, so nothing is resumed automatically after a reconnect.
 */
function validateSavedPlan(plan: VaultDeletionPlan, seen: Tombstone, vaultId: string, epoch: number, rebindEpoch = false): void {
  if (plan.version !== 1 || plan.vaultId !== vaultId || typeof plan.epoch !== "number" || (!rebindEpoch && plan.epoch !== epoch) || plan.tombstone.deletedAt !== seen.deletedAt || plan.tombstone.id !== seen.id || plan.tombstone.kind !== seen.kind || plan.tombstone.cascade !== seen.cascade || plan.tombstone.noteCleanup !== seen.noteCleanup || plan.tombstone.cleanupSourceId !== seen.cleanupSourceId || JSON.stringify(plan.tombstone.cleanupIds ?? null) !== JSON.stringify(seen.cleanupIds ?? null)) return fail("journal-world-mismatch");
  if (!Array.isArray(plan.edits) || !Array.isArray(plan.ids) || plan.ids.some((id) => typeof id !== "string") || plan.edits.some((e) => typeof e.path !== "string" || (e.before !== null && typeof e.before !== "string") || (e.after !== null && typeof e.after !== "string") || !safePath(e.path) || !(e.path.toLowerCase().endsWith(".md") && !e.path.split("/").some((p) => p.startsWith(".")) || /^\.tsumugi\/(index|history-meta|registry-meta)\.json$/.test(e.path) || /^\.tsumugi\/(history\/\d{4}-\d{2}|registry\/[0-9a-f]{2})\.json$/.test(e.path)))) return fail("journal-malformed");
}
async function journalDigest(raw: string): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw))), (b) => b.toString(16).padStart(2, "0")).join("");
}
async function buildRepairPlan(root: FileSystemDirectoryHandle, seen: Tombstone, vaultId: string, epoch: number): Promise<VaultDeletionPlan> {
  const current = await getTombstone(seen.kind, seen.id);
  if (!current || JSON.stringify(current) !== JSON.stringify(seen) || current.physicalDeletion !== "pending") return fail("deletion-intent-changed");
  if (current.physicalDeletionParent) return fail("parent-deletion-required");
  const raw = await readPhysicalDeletionJournal(seen.kind, seen.id); if (!raw) return fail("journal-missing");
  const saved: VaultDeletionPlan = JSON.parse(raw); validateSavedPlan(saved, seen, vaultId, epoch, true);
  // Repair replays saved edits without rebuilding the plan, so re-verify here too.
  assertCleanupTargetsNotCurrent(await inventory(root), current);
  await assertCleanupTargetsNotCurrentLocally(current);
  const edits: DeletionEdit[] = [];
  // Preserve the previously confirmed AFTER text. No parsing/reserializing a possibly torn file.
  for (const e of saved.edits) edits.push({ ...e, before: await read(root, e.path) });
  return { ...saved, epoch, tombstone: current, edits, repairOf: await journalDigest(raw) };
}
/** Read-only preview of restoring the already-confirmed results after a torn write.
 * UI must display current/desired text, and confirmation rechecks both journal and files.
 */
export async function previewVaultDeletionRepair(root: FileSystemDirectoryHandle, seen: Tombstone): Promise<VaultDeletionPlan> {
  return locked(root, (vaultId, epoch) => buildRepairPlan(root, seen, vaultId, epoch));
}
async function execute(root: FileSystemDirectoryHandle, plan: VaultDeletionPlan): Promise<void> {
  // A stale in-memory registry mirror cannot authorize writes after this point.
  await bumpRegistryGenerationEpoch(await getRegistryGenerationEpoch());
  await applyVaultDeletionEdits(root, plan);
  const files = await inventory(root);
  for (const e of plan.edits) if (await read(root, e.path) !== e.after) return fail("final-verification-failed:" + e.path);
  for (const [path, text] of files) if (path.toLowerCase().endsWith(".md") && !path.startsWith(".tsumugi/") && entries(text).some((p) => target(p, plan.tombstone))) return fail("copy-reappeared");
  await finishPhysicalDeletion(plan.tombstone);
}
export async function retryVaultDeletion(root: FileSystemDirectoryHandle, seen: Tombstone): Promise<void> {
  return locked(root, async (vaultId, epoch) => {
    const current = await getTombstone(seen.kind, seen.id);
    if (!current || JSON.stringify(current) !== JSON.stringify(seen) || current.physicalDeletion !== "pending") return fail("deletion-intent-changed");
    if (current.physicalDeletionParent) return fail("parent-deletion-required");
    const raw = await readPhysicalDeletionJournal(seen.kind, seen.id);
    if (!raw) return fail("journal-missing");
    const plan: VaultDeletionPlan = JSON.parse(raw);
    validateSavedPlan(plan, seen, vaultId, epoch);
    // One-click retry replays the saved plan; re-verify the current set first.
    assertCleanupTargetsNotCurrent(await inventory(root), current);
    await assertCleanupTargetsNotCurrentLocally(current);
    await execute(root, plan);
  }, "readwrite");
}
