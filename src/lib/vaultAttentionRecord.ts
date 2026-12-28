/**
 * 保存先警告 単位4：記録単位の「消す」出口（ライブラリ側。表示・案内文は画面側）。
 *
 * 対象は、内容を見て本人が明示的に選んだ場合だけ、次の4形：
 * - repairLater（registry-mismatch / file-shape）で保存先ファイルが1件に特定できる記録
 *   → そのファイルを消す（後始末は #152 の計画をそのまま使う）。
 * - needsChoice / multiple-copies で、同じ記録を含むファイルが2件以上特定できる記録
 *   → 本人が選んだ1件を消す（同上）。
 * - unknown / trace-without-file（状態の記録だけが残り本体が無い）
 *   → 保存先の痕跡（管理情報の参照）だけを消す。端末の記録は消さない。
 *     痕跡が消えれば端末の記録は local-only（repairable）になり、既存の「直す」で書き戻せる。
 * - unknown / invalid-local（端末側の記録が読み取れない）
 *   → 通常の削除経路（deleteFlow）で端末の記録を消す。保存先のコピーも通常削除の計画どおり。
 *
 * それ以外（management-unreadable / save-held / retryable / 場所を特定できない形など）は
 * ここからは消せない。その理由を平易な言葉で返す（無い出口を案内しない）。
 *
 * 安全の土台は #152 と同じ：vaultDeletion の排他区間の中で、対象がまだ同じ警告であること・
 * 内容が確認画面と同一であることを再検証してから書く。自動では絶対に削除しない。
 * 端末の台帳（sync ledger）と保存待ち（outbox）は痕跡後始末では触らない：
 * 台帳は「保存できた版」の記録であり、消すと保存済み判定の根拠が失われる。
 * 痕跡が消えて local-only になれば、通常の保存・修復が台帳と保存待ちを通常どおり進める。
 */
import {
  getAllConversations, getAllMemoryObjects, getAllSources, getConversation, getMemoryObject,
  getSource, readVaultSaveProgress,
} from "./db";
import { executeDelete, prepareDelete, samePlan, type DeleteOutcome, type DeleteReview, type DeleteTarget } from "./deleteFlow";
import { MEMORY_ENTRY_SEPARATOR, parseFrontmatter } from "./markdown";
import { isNoteSource } from "./noteSource";
import { computeMonthAggregate, hashVaultText, type HistoryMonthIndex } from "./vault";
import { vaultExcerptOf } from "./vaultAttentionDetail";
import {
  applyEdits, AttentionFileError, buildAttentionFileDeletionPlan, inventory, ownedRecordIds,
  type AttentionFileEdit,
} from "./vaultAttentionFile";
import {
  classifyConsistency, type ConsistencyFinding, type ConsistencyState,
} from "./vaultConsistency";
import { checkVaultConsistency } from "./vaultConsistencyCheck";
import { withVaultFileDeletionLock } from "./vaultDeletion";
import { createRecoveryApplyEnv, planRecoveryApply } from "./vaultRecoveryApply";
import type { AttentionDetailRef } from "./vaultRecoveryUserView";

export type AttentionRecordDeleteAction = "delete-vault-file" | "delete-traces" | "delete-device-record";

export interface AttentionRecordFileCandidate {
  path: string;
  contentHash: string;
  size: number | null;
  modifiedAt: string | null;
  excerpt: string | null;
  /** このファイルの中で読み取れた記録の件数（同じファイルの他の記録も一緒に消える） */
  readableRecords: number;
  /** 読み取れた記録のうち、この端末にも残っている件数 */
  recordsOnDevice: number;
  /** 他の候補ファイルと全体が同一内容（ファイル全体の一致） */
  sameContentAsOther: boolean;
}

export interface AttentionRecordDeleteInspection {
  action: AttentionRecordDeleteAction | null;
  /** action が null の理由（平易な言葉） */
  notDeletableReason?: string;
  files: AttentionRecordFileCandidate[];
  /** いま自動で直せる記録が他にあるか（削除後の「直す」の案内材料） */
  hadRepairTargets: boolean;
  deviceRecordExists: boolean;
  /** invalid-local のみ：確認画面で見せた端末記録そのもののハッシュ（実行直前に版の一致を再検証する） */
  deviceRecordHash?: string;
  /** invalid-local のみ：通常削除の確認材料 */
  deleteReview?: DeleteReview;
  /** invalid-local で通常削除が今できない理由 */
  blocker?: string;
}

const fail: (code: string) => never = (code) => { throw new AttentionFileError(code); };

/**
 * invalid-local 削除の確認文で、由来の記録がどうなるかを実際の削除範囲どおりに言う（純関数）。
 * 会話は withMemories: false で消すため、由来の記録は消えずに残る（警告の対象でない記録まで
 * 消す範囲拡大はしない）。メモは由来の記録も一緒に消える（件数は保存先だけにある分を含む
 * 合計が分かる場合だけ出し、分からない場合は件数を出さない）。
 */
export function attentionChildMemoriesText(
  review: Pick<DeleteReview, "target" | "childMemories"> & { memoryCount?: number | null },
): string | null {
  const { target, childMemories } = review;
  if (target.kind === "note") {
    const total = review.memoryCount === undefined ? childMemories : review.memoryCount;
    if (total === null) return childMemories > 0 ? "由来の記録も一緒に消えます。" : null;
    return total > 0 ? `由来の記録${total}件も一緒に消えます。` : null;
  }
  if (childMemories <= 0) return null;
  if (target.kind === "conversation" && target.withMemories) {
    return `この会話から作られた記録${childMemories}件も一緒に消えます。`;
  }
  if (target.kind === "conversation") {
    return `この会話から作られた記録${childMemories}件は消えずに、端末と保存先に残ります。`;
  }
  return `由来の記録${childMemories}件は、この操作では消えません。`;
}

/**
 * 削除が拒否されたとき、古い確認結果（inspection）を捨てて再確認に戻すべきか（純関数）。
 * 内容が変わった・警告自体が変わった等、確認材料が古くなった拒否では捨てる
 * （古いハッシュのまま繰り返し失敗して出口がなくなるのを防ぐ）。
 * 保存途中・許可待ちのような一時的な拒否では残し、そのまま再試行できるようにする。
 * 分類できない失敗は安全側で捨てる（再確認からやり直す）。
 */
export function attentionDeleteErrorClearsInspection(error: unknown): boolean {
  const code = error instanceof AttentionFileError ? error.code : "";
  if (code === "save-in-progress" || code === "busy" || code === "locked"
    || code === "permission-required" || code === "detached-write-in-flight" || code === "recovery-pending") {
    return false;
  }
  return true;
}

/**
 * 端末記録の版の指紋（純関数）。確認画面を作った時点の記録そのものをハッシュ化し、
 * 実行直前にいまの記録と比べる。別タブで直ったり更新されたりしていれば一致しない。
 */
export function attentionDeviceRecordHash(record: unknown): string {
  return hashVaultText(JSON.stringify(record) ?? "");
}

/**
 * 通常削除の確認材料が、確認画面で見せたものと変わっていないか（純関数）。
 * 対象・由来の記録の件数・止める理由・保存先の計画がどれか変わっていれば、
 * 古い確認材料では消さず、再確認に戻す。
 */
export function attentionDeleteReviewUnchanged(confirmed: DeleteReview, current: DeleteReview): boolean {
  const memoryCountOf = (r: DeleteReview) =>
    (r as { memoryCount?: number | null }).memoryCount ?? null;
  return JSON.stringify(confirmed.target) === JSON.stringify(current.target)
    && confirmed.childMemories === current.childMemories
    && confirmed.linkedMemories === current.linkedMemories
    && confirmed.blocker === current.blocker
    && memoryCountOf(confirmed) === memoryCountOf(current)
    // 計画は削除時刻を含む tombstone ではなく、実際に変えるもの（samePlan）で比べる
    && (confirmed.plan === null || current.plan === null
      ? confirmed.plan === current.plan
      : samePlan(confirmed.plan, current.plan));
}

const BACKUP_NOTE = "先に「バックアップを作成」で書き出しておくと安心です。";

/** 対象判定の結果（純関数 decideAttentionRecordAction の戻り）。 */
export interface AttentionRecordDecision {
  action: AttentionRecordDeleteAction | null;
  notDeletableReason?: string;
  /** delete-vault-file のとき、消す候補のファイル（重複なし） */
  paths: string[];
}

/**
 * いまの警告1件が、単位4の「消す」対象かどうか（純関数）。
 * finding は再確認した現在の finding（参照だけの ref ではない）。
 * invalid-local の資料（source）は、メモである場合だけ通常削除に乗せられるため、
 * その判定材料を options.sourceIsNote で受ける。
 */
export function decideAttentionRecordAction(
  finding: Pick<ConsistencyFinding, "category" | "reason" | "recordType" | "paths"> | null,
  state: ConsistencyState,
  options: { sourceIsNote?: boolean } = {},
): AttentionRecordDecision {
  if (state !== "attention" && state !== "clean") {
    return { action: null, paths: [], notDeletableReason: "保存の途中かもしれないため、いまは削除できません。少し待って、もう一度確認してください。" };
  }
  if (!finding) {
    return { action: null, paths: [], notDeletableReason: "この記録の警告は、いまの確認では見つかりませんでした。もう一度確認してください。" };
  }
  const paths = [...new Set(finding.paths ?? [])];
  const { category, reason, recordType } = finding;

  if (category === "repairLater" && (reason === "registry-mismatch" || reason === "file-shape")) {
    if (paths.length === 1) return { action: "delete-vault-file", paths };
    return { action: null, paths: [], notDeletableReason: `保存先のどのファイルを消せばよいかを特定できないため、ここからは削除できません。データは変更せず、そのまま残しています。${BACKUP_NOTE}` };
  }
  if (category === "needsChoice" && reason === "multiple-copies") {
    if (paths.length >= 2) return { action: "delete-vault-file", paths };
    return { action: null, paths: [], notDeletableReason: `同じ記録が複数ありますが、消すファイルを特定できない形のため、ここからは削除できません。どのファイルも変更していません。${BACKUP_NOTE}` };
  }
  if (category === "unknown" && reason === "trace-without-file") {
    return { action: "delete-traces", paths: [] };
  }
  if (category === "unknown" && reason === "invalid-local") {
    if (recordType === "conversation" || recordType === "memory" || recordType === "reflection") {
      return { action: "delete-device-record", paths: [] };
    }
    if (recordType === "source" && options.sourceIsNote) {
      return { action: "delete-device-record", paths: [] };
    }
    return { action: null, paths: [], notDeletableReason: `この資料は、ここからは削除できません。データは変更せず、そのまま残しています。${BACKUP_NOTE}` };
  }

  const reasonText = ((): string => {
    switch (reason) {
      case "management-unreadable":
        return "保存先の管理用のファイルが読み取れないため、この記録はここからは削除できません。管理用のファイル自体の確認から進めてください。";
      case "save-held":
        return "保存先への書き込みが止められている記録です。ここからは削除できません。データは変更せず、そのまま残しています。";
      case "place-unknown":
        return "保存先のどこにこの記録があるかを特定できないため、ここからは削除できません。データは変更せず、そのまま残しています。";
      case "record-file-unreadable":
        return "保存先のファイルを読み取れないため、ここからは削除できません。端末の記録は変更していません。";
      case "record-file-missing":
        return "保存先のファイルが見つからないため、ここからは削除できません。端末の記録は変更していません。";
      case "unreadable-file":
        return "保存先のファイルの形式を読み取れません。そのファイル自体の確認から進めてください。";
      case "different-content":
      case "note-deleted":
        return "どちらを残すかの確認が必要な記録です。ここからは削除できません。";
      case "save-pending":
      case "shared-save-pending":
      case "waiting-same-day":
        return "保存待ちの記録です。自動で保存されます。";
      case "local-only":
      case "metadata":
      case "day-file-merge":
        return "自動で直せる記録です。「直す」で直してください。";
      default:
        if (category === "retryable") return "時間をおいて「もう一度確認する」で確認し直してください。いまは削除できません。";
        return "ここからは削除できません。データは変更せず、そのまま残しています。";
    }
  })();
  return { action: null, paths: [], notDeletableReason: `${reasonText}${BACKUP_NOTE}` };
}

/** 候補ファイルの読み取り結果（inspect が実体から作る。候補組み立ては純関数）。 */
export interface AttentionRecordFileInput {
  path: string;
  text: string;
  size: number | null;
  modifiedAt: string | null;
}

/** 候補一覧の組み立て（純関数）。同居記録数・端末残存数・同一内容の判定。 */
export function buildAttentionRecordFileCandidates(
  inputs: readonly AttentionRecordFileInput[],
  deviceRecordIds: ReadonlySet<string>,
): AttentionRecordFileCandidate[] {
  return inputs.map((input) => {
    const ids = [...new Set(ownedRecordIds(input.text))];
    return {
      path: input.path,
      contentHash: hashVaultText(input.text),
      size: input.size,
      modifiedAt: input.modifiedAt,
      excerpt: vaultExcerptOf(input.text),
      readableRecords: ids.length,
      recordsOnDevice: ids.filter((id) => deviceRecordIds.has(id)).length,
      sameContentAsOther: inputs.some((other) => other.path !== input.path && other.text === input.text),
    };
  });
}

const object = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const encode = (v: unknown) => JSON.stringify(v, null, 2);
function parseJsonObject(text: string | undefined): Record<string, unknown> | null {
  if (text === undefined) return null;
  try { const v: unknown = JSON.parse(text); return object(v) ? v : null; } catch { return null; }
}
const splitEntries = (text: string): string[] =>
  text.replace(/\r\n/g, "\n").split(MEMORY_ENTRY_SEPARATOR);
/** 管理情報の行が指すファイルの場所（文字列そのもの、または path を持つ行）。 */
const refPathOf = (entry: unknown): string | null =>
  typeof entry === "string" ? entry : object(entry) && typeof entry.path === "string" ? entry.path : null;

export interface TraceDeletionPlan {
  recordId: string;
  edits: AttentionFileEdit[];
}

/**
 * 痕跡後始末の計画（純関数）。files は保存先の関連ファイル一式（inventory の結果）。
 * 本体のファイルは無い前提で、管理情報に残ったこの記録への参照だけを消す：
 * - registry の世代無効化を最初に行う（#152 と同じ作法）。
 * - index.json / registry-index.json / registry 断片の、この記録の行。
 *   同じ日のファイルの行（day:…）は、指すファイルが存在しない場合だけ消す
 *   （ファイルがある場合は同じ日の他の記録の所在でもあるため触らない。
 *   消さないと、指すファイルが無い行だけが残って別の警告に化ける）。
 * - registry 断片のファイル行：この記録を含む行で、指すファイルが無ければ行ごと、
 *   あればこの記録の参照だけを外す（空になった ok 行は needs-resync）。
 * - history の行と月の集計。件数だけを持つ古い形式は、残っている通常の記録の数で作り直す。
 * 壊れた管理ファイルは触らない（それ自体が別の警告として残る）。
 * 端末の記録・台帳・保存待ちには触れない。
 */
export function buildTraceDeletionPlan(
  files: ReadonlyMap<string, string>,
  recordId: string,
  date?: string,
): TraceDeletionPlan {
  const day = date?.slice(0, 10);
  const dayKey = day ? `day:${day}` : null;
  const edits: AttentionFileEdit[] = [];
  const updateJson = (path: string, transform: (v: Record<string, unknown>) => void): boolean => {
    const before = files.get(path);
    const v = parseJsonObject(before);
    if (before === undefined || !v) return false; // 壊れた管理ファイルは触らない
    const prior = encode(v);
    transform(v);
    if (encode(v) === prior) return false;
    edits.push({ path, before, after: encode(v) });
    return true;
  };

  // 残る通常Memoryの日ごとの件数（件数だけの古い history を作り直すため。#152 と同じ判定：
  // 振り返りと人物シートだけを除き、メモ由来等の通常Memoryは数える）。
  const remainingMemoriesByDay = new Map<string, Set<string>>();
  for (const [path, text] of files) {
    if (!path.endsWith(".md") || path.split("/").some((seg) => seg.startsWith("."))) continue;
    for (const entry of splitEntries(text)) {
      const fm = parseFrontmatter(entry)?.frontmatter;
      if (fm?.tsumugi !== true || typeof fm.id !== "string" || fm.id === recordId || typeof fm.date !== "string") continue;
      if (fm.type === "person" || fm.source === "system-generated") continue;
      const d = fm.date.slice(0, 10);
      const set = remainingMemoriesByDay.get(d) ?? new Set<string>();
      set.add(fm.id);
      remainingMemoriesByDay.set(d, set);
    }
  }

  // registry の世代を先に無効化する（途中で止まっても古い世代を信じない）
  updateJson(".tsumugi/registry-meta.json", (v) => { delete v.registryGeneration; v.dirtyOwnerInstanceId = null; });

  updateJson(".tsumugi/index.json", (v) => { delete v[recordId]; });

  updateJson(".tsumugi/registry-index.json", (v) => {
    if (!object(v.records)) return;
    delete v.records[recordId];
    if (dayKey && dayKey in v.records) {
      const pointed = refPathOf(v.records[dayKey]);
      if (pointed !== null && !files.has(pointed)) delete v.records[dayKey];
    }
  });

  for (const path of files.keys()) {
    if (!/^\.tsumugi\/registry\/[0-9a-f]{2}\.json$/.test(path)) continue;
    updateJson(path, (v) => {
      if (object(v.records)) {
        delete v.records[recordId];
        if (dayKey && dayKey in v.records) {
          const pointed = refPathOf(v.records[dayKey]);
          if (pointed !== null && !files.has(pointed)) delete v.records[dayKey];
        }
      }
      if (!object(v.files)) return;
      for (const [p, row] of Object.entries(v.files)) {
        if (!object(row)) continue;
        const memberIds = Array.isArray(row.memberIds) ? row.memberIds : null;
        const memberHashes = object(row.memberHashes) ? row.memberHashes : null;
        const mentions = (memberIds?.includes(recordId) ?? false) || (memberHashes !== null && recordId in memberHashes);
        if (!mentions) continue; // この記録に触れない行は、指すファイルが無くても触らない
        if (!files.has(p)) { delete v.files[p]; continue; }
        if (memberIds) {
          const members = memberIds.filter((id) => id !== recordId);
          if (members.length !== memberIds.length) {
            row.memberIds = members;
            // 守る対象が空になった行は、ファイルが残っている限り guard として残す（安全側）
            if (!members.length && row.status === "ok") row.status = "needs-resync";
          }
        }
        if (memberHashes) delete memberHashes[recordId];
      }
    });
  }

  // history：この記録の行を消し、変わった月の集計を作り直す。
  const aggregates = new Map<string, { memories: number; conversations: number }>();
  for (const path of files.keys()) {
    const month = /^\.tsumugi\/history\/(\d{4}-\d{2})\.json$/.exec(path)?.[1];
    if (!month) continue;
    let changedMonth: Record<string, unknown> | null = null;
    const changed = updateJson(path, (v) => {
      if (!object(v.days)) return;
      for (const [d, row] of Object.entries(v.days)) {
        if (!object(row)) continue;
        for (const key of ["conversations", "normalMemories", "reflections"]) {
          if (Array.isArray(row[key])) row[key] = row[key].filter((r) => !(object(r) && r.id === recordId));
        }
        if (Array.isArray(row.conversationIds)) row.conversationIds = row.conversationIds.filter((id) => id !== recordId);
        if (Array.isArray(row.reflectionIds)) row.reflectionIds = row.reflectionIds.filter((id) => id !== recordId);
        // 件数だけを持つ古い形式：この記録の日の件数を、残っている通常の記録の数で作り直す
        if (day && d === day && !Array.isArray(row.conversations) && typeof row.normalMemoryCount === "number") {
          const remaining = remainingMemoriesByDay.get(day)?.size ?? 0;
          row.normalMemoryCount = remaining;
          row.memoryCount = remaining + (Array.isArray(row.reflectionIds) ? row.reflectionIds.length : 0);
        }
      }
      changedMonth = v;
    });
    if (changed && changedMonth) {
      try { aggregates.set(month, computeMonthAggregate(changedMonth as unknown as HistoryMonthIndex)); } catch { /* 集計できない形は触らない */ }
    }
  }
  if (aggregates.size) {
    updateJson(".tsumugi/history-meta.json", (v) => {
      if (!object(v.months)) return;
      for (const [month, aggregate] of aggregates) v.months[month] = aggregate;
      const values = Object.values(v.months).filter(object);
      v.totalMemories = values.reduce((n, a) => n + (typeof a.memories === "number" ? a.memories : 0), 0);
      v.totalConversations = values.reduce((n, a) => n + (typeof a.conversations === "number" ? a.conversations : 0), 0);
    });
  }

  return { recordId, edits };
}

async function readFileAt(
  root: FileSystemDirectoryHandle, path: string,
): Promise<AttentionRecordFileInput | null> {
  try {
    const parts = path.split("/");
    let dir = root;
    for (const part of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(part);
    const file = await (await dir.getFileHandle(parts[parts.length - 1])).getFile();
    return {
      path,
      text: await file.text(),
      size: file.size,
      modifiedAt: file.lastModified ? new Date(file.lastModified).toISOString() : null,
    };
  } catch { return null; }
}

async function deviceRecordOf(ref: AttentionDetailRef): Promise<unknown> {
  if (ref.recordId === undefined) return undefined;
  if (ref.recordType === "conversation") return getConversation(ref.recordId);
  if (ref.recordType === "source") return getSource(ref.recordId);
  if (ref.recordType === "file") return undefined;
  return getMemoryObject(ref.recordId);
}

/**
 * 「内容を見る」からの削除確認材料を作る。読み取りのみ。
 * いまの警告を再確認し、ref と同じ記録・同じ理由の警告が無ければ消す対象にしない。
 */
export async function inspectAttentionRecordDelete(
  root: FileSystemDirectoryHandle,
  ref: AttentionDetailRef,
): Promise<AttentionRecordDeleteInspection> {
  const { report } = await checkVaultConsistency(root, () => false);
  const finding = ref.recordId === undefined
    ? null
    : report.findings.find((f) => f.recordId === ref.recordId && f.reason === ref.reason) ?? null;
  const deviceRecord = await deviceRecordOf(ref);
  const deviceRecordExists = deviceRecord !== undefined && deviceRecord !== null;
  const base: AttentionRecordDeleteInspection = {
    action: null,
    files: [],
    hadRepairTargets: report.repairTargets.length > 0,
    deviceRecordExists,
  };

  let sourceIsNote: boolean | undefined;
  if (finding?.reason === "invalid-local" && finding.recordType === "source" && ref.recordId !== undefined) {
    const source = await getSource(ref.recordId);
    sourceIsNote = !!source && isNoteSource(source);
  }
  const decision = decideAttentionRecordAction(finding, report.state, { sourceIsNote });
  if (!decision.action) {
    const reason = finding?.reason === "invalid-local" && finding.recordType === "source" && !deviceRecordExists
      ? "端末にこの資料が見つからないため、ここからは削除できません。もう一度確認してください。"
      : decision.notDeletableReason;
    return { ...base, notDeletableReason: reason };
  }

  if (decision.action === "delete-vault-file") {
    const inputs: AttentionRecordFileInput[] = [];
    for (const path of decision.paths) {
      const input = await readFileAt(root, path);
      if (!input) {
        return { ...base, notDeletableReason: "保存先のファイルを読めなかったため、内容を確認できません。もう一度確認してください。" };
      }
      inputs.push(input);
    }
    const deviceIds = new Set<string>([
      ...(await getAllConversations()).map((c) => c.id),
      ...(await getAllMemoryObjects()).map((m) => m.id),
      ...(await getAllSources()).map((s) => s.id),
    ]);
    return { ...base, action: decision.action, files: buildAttentionRecordFileCandidates(inputs, deviceIds) };
  }

  if (decision.action === "delete-device-record") {
    const id = ref.recordId!;
    const target: DeleteTarget =
      finding!.recordType === "conversation" ? { kind: "conversation", id, withMemories: false }
      : finding!.recordType === "source" ? { kind: "note", id }
      : { kind: "memory", id };
    const deleteReview = await prepareDelete(target, { kind: "ready", root });
    return {
      ...base,
      action: decision.action,
      deviceRecordHash: attentionDeviceRecordHash(deviceRecord),
      deleteReview,
      ...(deleteReview.blocker ? { blocker: deleteReview.blocker } : {}),
    };
  }

  return { ...base, action: decision.action };
}

/**
 * 本人の明示確認のあとにだけ呼ぶこと。対象がまだ同じ警告であることを
 * 再検証してから消す。ファイル・痕跡は排他区間の中で、端末記録は削除を確定する直前に
 * 警告が残っていること・確認した版と一致すること・確認材料が変わっていないことを確かめる
 * （確認後に別タブで直ったり更新されたりした記録を、古い確認材料で消さない）。
 * 削除後の再確認・「直す」の実行は呼び出し側の流れ（ここではしない）。
 */
export async function executeAttentionRecordDelete(
  root: FileSystemDirectoryHandle,
  ref: AttentionDetailRef,
  inspection: AttentionRecordDeleteInspection,
  filePath?: string,
): Promise<{ targetIds: string[]; outcome?: DeleteOutcome }> {
  if (!inspection.action) fail("not-deletable");
  if (ref.recordId === undefined) fail("not-inspected");
  const recordId = ref.recordId;

  if (inspection.action === "delete-device-record") {
    if (!inspection.deleteReview || !inspection.deviceRecordHash) fail("not-inspected");
    // 端末削除を確定する前に再検証する：警告がまだ残っているか、確認した版と一致するか、
    // 確認材料（件数・保存先の計画）が変わっていないか。変わっていたら何も消さずに止まる
    // （record-changed / issue-gone は画面側で確認結果を捨てて再確認に戻る）。
    const { report } = await checkVaultConsistency(root, () => false);
    const finding = report.findings.find((f) => f.recordId === recordId && f.reason === ref.reason) ?? null;
    let sourceIsNote: boolean | undefined;
    if (finding?.reason === "invalid-local" && finding.recordType === "source") {
      const source = await getSource(recordId);
      sourceIsNote = !!source && isNoteSource(source);
    }
    if (decideAttentionRecordAction(finding, report.state, { sourceIsNote }).action !== "delete-device-record") {
      fail("issue-gone");
    }
    const currentRecord = await deviceRecordOf(ref);
    if (currentRecord === undefined || currentRecord === null
      || attentionDeviceRecordHash(currentRecord) !== inspection.deviceRecordHash) {
      fail("record-changed");
    }
    const confirmed = inspection.deleteReview;
    const noteDeletedAt = (confirmed as { deletedAt?: string }).deletedAt;
    const currentReview = await prepareDelete(confirmed.target, { kind: "ready", root }, noteDeletedAt);
    if (!attentionDeleteReviewUnchanged(confirmed, currentReview)) fail("record-changed");
    const outcome = await executeDelete(confirmed, { kind: "ready", root });
    return { targetIds: [recordId], outcome };
  }

  if (inspection.action === "delete-vault-file" && !filePath) fail("file-not-selected");

  return withVaultFileDeletionLock(root, async () => {
    const progress = await readVaultSaveProgress();
    if (progress.outbox.some((e) => e.status === "pending")) fail("save-in-progress");
    const plan = await planRecoveryApply(createRecoveryApplyEnv(root));
    // 排他区間の中では保存は進まないため、走査の前後の進行状況は同じものとして分類する
    const report = classifyConsistency(plan, progress, progress);
    const finding = report.findings.find((f) => f.recordId === recordId && f.reason === ref.reason) ?? null;
    const decision = decideAttentionRecordAction(finding, report.state);
    if (decision.action !== inspection.action) fail("issue-gone");

    const files = await inventory(root);
    if (inspection.action === "delete-traces") {
      const tracePlan = buildTraceDeletionPlan(files, recordId, finding?.date ?? ref.date);
      await applyEdits(root, tracePlan.edits);
      return { targetIds: [recordId] };
    }

    // delete-vault-file
    if (!decision.paths.includes(filePath!)) fail("issue-gone");
    const candidate = inspection.files.find((f) => f.path === filePath);
    if (!candidate) fail("not-inspected");
    if (!files.has(filePath!)) {
      const input = await readFileAt(root, filePath!);
      if (!input) fail("target-missing");
      files.set(filePath!, input.text);
    }
    if (hashVaultText(files.get(filePath!)!) !== candidate.contentHash) fail("content-changed:" + filePath);
    const deletion = buildAttentionFileDeletionPlan(files, filePath!);
    await applyEdits(root, deletion.edits);
    return { targetIds: deletion.targetIds };
  });
}
