/**
 * 保存先の整合性確認（READ ONLY）。既存のRecovery plan（`planRecoveryApply`。走査も分類もそのまま）に、保存の進行状況
 * （Outboxとsync ledger）を重ねて、記録ごとに「保存中・保存待ち」と「真正の不整合」を分け、不整合を種類と理由で分類する。
 * 何も書かない（marker の記録は呼び出し元：recoveryBackgroundCheck.ts）。特定の件数・日付・ファイル名・既知の不具合には依存しない。
 *
 * 保存処理との競合（ロックを取らない理由）：
 *   canonical（IndexedDB）の更新は必ず同じtransactionでOutbox entryを書き（db.ts Invariant 1）、保存先への反映が終わると
 *   Outbox（status/steps）かsync ledgerが変わる。そこで走査の「前」と「後」に保存の進行状況を読み、
 *   - 前後で1件でも変わっていれば、その走査は保存処理と重なった（settled=false）。結果を確定した異常として扱わない。
 *   - 前後で変わっていなくても、Outboxが`pending`の記録は保存待ち（異常ではない）。
 *   保存ロック（`withVaultSaveLock`）を走査の間ずっと持つと、その間すべての保存が止まるため取らない（Web Locksの順序
 *   world→save にも触れない。world lockは呼び出し元が共有モードで持つ＝従来どおり）。IndexedDBはタブ間で共有のため、
 *   別タブの保存もこの前後比較で検出できる。
 */

/** Note write-back hold reasons (noteInvalidation.ts; duplicated here to keep this classifier import-free and pure). */
const isNoteWriteBackHeldReason = (reason: string | null | undefined): boolean =>
  reason === "note-memory-suspended" || reason === "note-source-unconfirmed" || reason === "source-deleted-overlay";
/**
 * A note body held under a deleted overlay is not normal waiting: the user
 * must choose (accept the deletion / save as a new note / decide later), so
 * it surfaces as a needsChoice finding that reaches the conflict section.
 * Suspended / unconfirmed note Memories stay excluded (they resolve by
 * themselves once the Source state is settled; there is no user choice).
 */
const isNoteDeletedOverlayHold = (e: SaveProgressEntry): boolean =>
  e.status === "held" && e.heldReason === "source-deleted-overlay" && e.id.startsWith("source:");

/** 保存の進行状況（Outboxとsync ledger）。読み取りのみ（db.ts `readVaultSaveProgress`）。 */
export interface SaveProgressEntry {
  id: string;
  status: string;
  recordUpdatedAt: string;
  attempts: number;
  lastError: string | null;
  updatedAt: string;
  /** 保存処理が保留（held）にした理由（`*-unreadable`・`*-conflict`等）。held以外ではnull。 */
  heldReason?: string | null;
}
export interface SaveProgress {
  outbox: SaveProgressEntry[];
  ledger: Record<string, string>;
  /**
   * 本人が「この記録の保存をやめて、警告を消す」を選んだ記録（Outbox entry id → そのときの記録の版）。
   * その版の間だけ、その記録の警告を出さない（記録自体は端末に残る。記録を書き換えれば新しい版として
   * 通常どおり保存が再開し、警告も通常どおり出る）。壊れた記録・重複の警告は隠さない（classifyConsistency）。
   */
  givenUpSaves?: Record<string, string>;
  /** 意思marker（保存断念・受容済み食い違い）が破損して読めない。空として扱わず警告に出す。 */
  intentMarkersCorrupt?: boolean;
}

/** 分類に必要なRecovery planの形（`RecoveryApplyPlan`の部分集合）。 */
export interface ConsistencyPlanLike {
  plan: {
    scanCompleted: boolean;
    issues: readonly { path: string; status: string; error?: string }[];
    records: readonly {
      recordType: string;
      recordId: string;
      /** 現在の記録の版（canonical、無ければ保存先の版）。見送り版との比較に使う。 */
      updatedAt?: string;
      /** 記録の日付（Memoryのday-fileの日）。 */
      date?: string;
      /** 走査で実際に見つかった、この記録を含むファイルの場所。 */
      vaultPaths?: readonly string[];
      classification: string;
      reasons: readonly string[];
      syncState: { savedUpdatedAt: string | null; matchesLocal: boolean | null };
    }[];
  };
  ops: readonly { kind: string; members: readonly { id: string; recordType?: string; updatedAt?: string }[]; steps?: Readonly<Record<string, string>> }[];
  held: readonly { recordType: string; recordId: string; reason: string }[];
}

/**
 * 分類（ユーザーに見せる区別）。
 *   saving      保存中・保存待ち。異常ではない（通常の保存が自動で反映する）
 *   repairable  今のバージョンで安全に自動修復できる。修復の方法（`RepairTarget.action`）は2つ：
 *               apply   既存の復旧（`applyRecovery`）：保存先に無い記録の書き出し・管理情報の更新（journal・compare-and-set）
 *               resave  通常の保存をやり直す（記録は変えずOutboxを保存待ちに戻す。書き込みは通常の保存処理が、通常どおりの確認をして行う）：
 *                       同じ日のファイルへの追加が必要な記録、ファイルを読めず保存が保留された記録
 *   repairLater 自動修復の対象だが、今のバージョンでは未対応（データは変更せず保持）
 *   needsChoice 端末と保存先に異なる版がある等、どちらを残すかの確認が必要（内容が異なる記録はvaultConflictResolution.tsで選べる。選ぶまで両方の版を変更せず保持）
 *   retryable   時間をおいて確認し直せば解決しうる（一時的な読取失敗・保存の再試行中・確認中の変化）
 *   unknown     原因を特定できない（データは変更せず保持）
 */
export type ConsistencyCategory = "saving" | "repairable" | "repairLater" | "needsChoice" | "retryable" | "unknown";
export const CONSISTENCY_CATEGORIES: readonly ConsistencyCategory[] = ["saving", "repairable", "repairLater", "needsChoice", "retryable", "unknown"];

export type ConsistencyReason =
  | "save-pending" | "shared-save-pending" | "save-retrying" | "read-error" | "read-during-save" | "record-changed"
  | "local-only" | "metadata"
  | "day-file-merge" | "registry-mismatch" | "save-held" | "management-unreadable" | "file-shape" | "place-unknown" | "waiting-same-day" | "record-file-unreadable" | "record-file-missing"
  | "different-content" | "multiple-copies" | "note-deleted"
  | "unreadable-file" | "trace-without-file" | "invalid-local" | "intent-marker-unreadable" | "other";

export type ConsistencyRecordType = "conversation" | "memory" | "reflection" | "source" | "file";

export type RepairAction = "apply" | "resave";
export interface RepairTarget {
  action: RepairAction;
  reason: ConsistencyReason;
  /** Outboxの種類（memory / reflectionを区別する）。 */
  recordType: Exclude<ConsistencyRecordType, "file">;
  recordId: string;
}

export interface ConsistencyFinding {
  category: ConsistencyCategory;
  reason: ConsistencyReason;
  recordType: ConsistencyRecordType;
  /** repairableのときだけ：修復の方法 */
  action?: RepairAction;
  /** 記録のID（ファイルの問題では無い）。一覧には出さない（1件ごとの詳細を開くための参照）。 */
  recordId?: string;
  /** 保留理由の生値（planRecoveryApply の held.reason / Outbox の heldReason）。詳細の平易な説明の材料。画面に生値は出さない。 */
  heldReason?: string;
  /** 記録の日付（Memoryのday-fileの日等。分かる場合だけ）。1件ごとの特定表示に使う。 */
  date?: string;
  /** ファイル単位の問題のパス（分かる場合だけ）。 */
  path?: string;
  /** 走査で実際に見つかった、この記録を含むファイルの場所（複数ありうる）。詳細表示が端末記録の有無と独立に読むための参照。 */
  paths?: string[];
  /** retryable が上限回数連続したため「今は自動で直せない記録」へ移したもの（applyRetryableEscalation）。 */
  repeated?: boolean;
}

export type ConsistencyState =
  /** 確定した走査で、保存待ちも不整合も無い */
  | "clean"
  /** 確定した走査で、保存待ちだけがある（成功とは扱わない） */
  | "saving"
  /** 確定した走査で、保存待ち以外の不整合がある */
  | "attention"
  /** 走査が保存処理と重なり、結果を確定できなかった（異常として記録しない） */
  | "unsettled";

export interface ConsistencyGroup {
  category: ConsistencyCategory;
  reason: ConsistencyReason;
  recordType: ConsistencyRecordType;
  count: number;
}

export interface ConsistencyReport {
  state: ConsistencyState;
  settled: boolean;
  findings: ConsistencyFinding[];
  counts: Record<ConsistencyCategory, number>;
  /** 種類 × 理由 × 記録の種類ごとの件数（画面の表示用。IDも本文も含まない）。 */
  groups: ConsistencyGroup[];
  /** 既存の復旧（apply）で直せる（保存待ちではない）記録のID。 */
  repairableIds: string[];
  /** 今のバージョンで自動修復できる記録と、その方法（apply / resave）。「修復する」はこの集合だけを対象にする。 */
  repairTargets: RepairTarget[];
}

/** これ以上の失敗が続くOutbox entryは「保存待ち」ではなく「保存の再試行中」（再試行で解決しうるが、成功していない）。 */
export const STALLED_SAVE_ATTEMPTS = 3;

/** 記録の種類ごとの全レコード問題ではない（走査全体の問題を写しただけの）理由。ファイルの問題として別に数える。 */
const GLOBAL_REASONS = new Set(["vault-scan-incomplete", "strict-read-or-parse-failure"]);

const entryKey = (e: SaveProgressEntry) => JSON.stringify([e.id, e.status, e.recordUpdatedAt, e.attempts, e.updatedAt]);

/** 保存の進行状況の指紋。前後で一致しなければ、その間に保存処理が動いた。 */
export function saveProgressFingerprint(p: SaveProgress): string {
  const outbox = p.outbox.map(entryKey).sort();
  const ledger = Object.entries(p.ledger).map(([k, v]) => `${k}=${v}`).sort();
  return JSON.stringify([outbox, ledger, !!p.intentMarkersCorrupt]);
}

export const hasPendingSaves = (p: SaveProgress): boolean =>
  p.outbox.some((e) => e.status === "pending" && !(e.attempts >= STALLED_SAVE_ATTEMPTS && e.lastError));

type SaveState = "settled" | "saving" | "retrying" | "held";

/**
 * 保存処理が保留にした理由の分類（理由の文字列の形だけで決める。記録・件数・日付に依存しない）：
 *   `*-unreadable`  保存先のファイルを読めなかった → 通常の保存をやり直せば、そのときの実体で通常どおり判定される（resave）
 *   `*-conflict`    保存先に端末と異なる版がある → どちらを残すかの確認が必要（自動では上書きしない）
 *   その他（別の保存先・記録が無い等） → 自動では直さない
 */
export function heldReasonKind(reason: string | null | undefined): "retry" | "conflict" | "other" {
  if (typeof reason !== "string") return "other";
  if (/-unreadable$/.test(reason) || reason === "memory-dayfile-not-mergeable") return "retry";
  if (/-conflict$/.test(reason)) return "conflict";
  return "other";
}

function outboxIdsFor(recordType: string, recordId: string): string[] {
  return recordType === "memory" || recordType === "reflection" ? [`memory:${recordId}`, `reflection:${recordId}`] : [`${recordType}:${recordId}`];
}

function saveStateOf(
  record: ConsistencyPlanLike["plan"]["records"][number] | undefined,
  recordType: string, recordId: string,
  before: Map<string, SaveProgressEntry>, after: Map<string, SaveProgressEntry>,
  ledgerBefore: Record<string, string>, ledgerAfter: Record<string, string>,
): SaveState {
  const ids = outboxIdsFor(recordType, recordId);
  const b = ids.map((id) => before.get(id)).filter((e): e is SaveProgressEntry => !!e);
  const a = ids.map((id) => after.get(id)).filter((e): e is SaveProgressEntry => !!e);
  if (JSON.stringify(b.map(entryKey)) !== JSON.stringify(a.map(entryKey))) return "saving";
  const ledgerKey = `${recordType === "reflection" ? "memory" : recordType}:${recordId}`;
  if (ledgerBefore[ledgerKey] !== ledgerAfter[ledgerKey]) return "saving";
  const pending = a.filter((e) => e.status === "pending");
  if (pending.some((e) => !(e.attempts >= STALLED_SAVE_ATTEMPTS && e.lastError))) return "saving";
  if (pending.length) return "retrying";
  if (a.some((e) => e.status === "held" && !isNoteWriteBackHeldReason(e.heldReason))) return "held";
  // Outbox以前の保存経路（sync ledgerだけ）：一度保存できた記録の、まだ反映されていない新しい版
  if (!a.length && record && record.syncState.savedUpdatedAt !== null && record.syncState.matchesLocal === false) return "saving";
  return "settled";
}

/**
 * Outboxの保存経路はsync ledger（旧経路の台帳）を書かない（projectionの`ledger`は"not-needed"）。そのため既存のRecovery planは、
 * Outboxで保存済みの記録にも「台帳だけ不足（repair）」を出す。保存先のファイル・管理情報がすべて揃い（台帳以外のstepが不要）、
 * その版のOutbox entryが完了（done）していれば、保存は完了している（不整合ではない）。何も書かない判定だけ。
 */
function ledgerOnlyProvenByOutbox(op: ConsistencyPlanLike["ops"][number], outbox: Map<string, SaveProgressEntry>): boolean {
  if (op.kind !== "repair" || !op.steps) return false;
  const steps = Object.entries(op.steps);
  if (!steps.some(([name, state]) => name === "ledger" && state !== "not-needed")) return false;
  if (!steps.every(([name, state]) => name === "ledger" || state === "not-needed")) return false;
  return op.members.length > 0 && op.members.every((m) => {
    if (!m.updatedAt) return false;
    const ids = m.recordType ? outboxIdsFor(m.recordType, m.id) : [`memory:${m.id}`, `reflection:${m.id}`, `conversation:${m.id}`, `source:${m.id}`];
    return ids.some((id) => { const e = outbox.get(id); return !!e && e.status === "done" && e.recordUpdatedAt === m.updatedAt; });
  });
}

const asRecordType = (t: string): ConsistencyRecordType =>
  t === "conversation" || t === "memory" || t === "reflection" || t === "source" ? t : "memory";

/**
 * 保留理由（planRecoveryApply の held.reason）から表示分類への振り分け（設計 §4.1）。
 * 表示だけの対応で、保存・修復・削除の挙動は変えない。現行コードの全保留理由を
 * ここで振り分け切り、unknown/other は将来の未知の理由の受け皿としてだけ残す。
 */
const MANAGEMENT_DIFFERS = new Set([
  "ledger-differs",
  "index-differs",
  "history-row-differs", "history-extra-rows", "history-incomplete-day", "history-v1-day",
  "history-missing-for-multi-member-dayfile-out-of-scope-v1",
  "history-meta-month-mismatch", "history-meta-total-mismatch",
  "registry-entry-differs", "registry-entry-missing", "registry-path-differs",
  "registry-path-owned-by-other-key", "registry-recordtype-differs",
  "registry-member-hash-differs", "registry-memberhashes-missing",
  "registry-size-differs", "registry-mtime-differs", "registry-index-contradiction",
]);
const MANAGEMENT_UNREADABLE = new Set([
  "ledger-unreadable", "index-unreadable",
  "history-unreadable", "history-malformed", "history-meta-unreadable", "history-meta-malformed",
  "registry-unreadable", "registry-malformed",
]);
export function heldReasonDisplay(reason: string): { category: ConsistencyCategory; reason: ConsistencyReason } | null {
  if (MANAGEMENT_DIFFERS.has(reason)) return { category: "repairLater", reason: "registry-mismatch" };
  if (MANAGEMENT_UNREADABLE.has(reason)) return { category: "repairLater", reason: "management-unreadable" };
  switch (reason) {
    case "registry-stat-unavailable": return { category: "retryable", reason: "read-error" };
    case "dayfile-unparseable": return { category: "repairLater", reason: "file-shape" };
    case "day-has-unresolved-member": return { category: "saving", reason: "waiting-same-day" };
    case "path-collision": return { category: "needsChoice", reason: "multiple-copies" };
    case "path-unresolved": return { category: "repairLater", reason: "place-unknown" };
    // 記録単位の読み取り不可。ファイル単位の削除経路（unreadable-file）とは分け、無いボタンを案内しない
    case "markdown-unreadable": return { category: "unknown", reason: "record-file-unreadable" };
    case "markdown-missing": return { category: "unknown", reason: "record-file-missing" };
    case "markdown-changed": case "target-exists-with-other-content": return { category: "needsChoice", reason: "different-content" };
    default: return null;
  }
}

/** Recovery planと、その走査の前後の保存の進行状況から、整合性の結果を作る（純粋関数。何も書かない）。 */
export function classifyConsistency(plan: ConsistencyPlanLike, before: SaveProgress, after: SaveProgress): ConsistencyReport {
  const settled = saveProgressFingerprint(before) === saveProgressFingerprint(after);
  const byId = (p: SaveProgress) => new Map(p.outbox.map((e) => [e.id, e]));
  const ob = byId(before), oa = byId(after);
  const records = new Map(plan.plan.records.map((r) => [`${r.recordType === "reflection" ? "memory" : r.recordType}:${r.recordId}`, r]));
  const recordOf = (type: string, id: string) => records.get(`${type === "reflection" ? "memory" : type}:${id}`);
  const recordById = new Map(plan.plan.records.map((r) => [r.recordId, r]));
  const findings: ConsistencyFinding[] = [];
  const seen = new Set<string>();
  /** 1つの記録は1回だけ数える（ファイルの問題は1件ずつ）。 */
  const add = (f: ConsistencyFinding) => {
    if (f.recordId !== undefined) {
      const key = `${f.recordType === "reflection" ? "memory" : f.recordType}:${f.recordId}`;
      if (seen.has(key)) return;
      seen.add(key);
    }
    findings.push(f);
  };
  const stateOf = (type: string, id: string) => saveStateOf(recordOf(type, id), type, id, ob, oa, before.ledger, after.ledger);
  // 本人が「この記録の保存をやめて、警告を消す」を選んだ版（entry が閉じていて、版が一致する間だけ）。
  // その記録の警告は出さない。ただし壊れた記録・重複は、本人の選択の範囲を超えるため隠さない（held ループ）。
  // 見送り後に編集された新版は、Outbox entryが旧版のまま閉じていても抑制しない：抑制前に
  // 現在の版（plan record / op member の updatedAt）が見送り版と一致することを必須にする。
  // 現在の版が分からない場合は抑制しない（未反映を「問題なし」にしない）。
  const givenUpVersions = new Map<string, string>();
  for (const e of after.outbox) {
    if (e.status !== "done" || after.givenUpSaves?.[e.id] !== e.recordUpdatedAt) continue;
    const sep = e.id.indexOf(":");
    if (sep <= 0) continue;
    const t = e.id.slice(0, sep);
    givenUpVersions.set(`${t === "reflection" ? "memory" : t}:${e.id.slice(sep + 1)}`, e.recordUpdatedAt);
  }
  const isGivenUp = (type: string, id: string, currentVersion: string | undefined) =>
    currentVersion !== undefined
    && givenUpVersions.get(`${type === "reflection" ? "memory" : type}:${id}`) === currentVersion;
  // Note write-back holds are never repair targets while suspended /
  // unconfirmed / under a deleted overlay, so the plan loops below skip
  // them. A deleted-overlay note body still needs the user's choice; that
  // finding is added explicitly from the held outbox entry further down.
  const noteHeldIds = new Set(after.outbox.filter((e) => e.status === "held" && isNoteWriteBackHeldReason(e.heldReason))
    .map((e) => e.id.slice(e.id.indexOf(":") + 1)));
  /**
   * 他の記録の保存が進行中（止まっていない保存待ちのOutbox entryがある）間に、共有のファイルを通して見える差分。
   * 保存（projection）は本体のMarkdownを書いてから管理情報を更新し、Outboxの進行は最後にだけ記録する。そのため保存中の記録Bの
   * 書きかけの共有ファイルが、保存済みの記録Aの差分として見えることがある（走査の前後でOutboxも変わらない）。共有されるのは：
   *   - 同じ日のday-fileとその日のHistory行（同じ日のMemory）
   *   - History月ファイルの集計（history-meta.jsonの月の件数：同じ月の記録）と全体の件数（すべての記録）
   * （Registry・indexは記録ごとのentryで、他の記録の保存はAのentryを変えない。）この間は、A自身の保存が完了していても
   * 確定した不整合とは断定せず「保存待ち」とする（記録されず、後で確認し直す）。それ以外の差分（別の日の内容の違い等）は
   * 隠さない。
   */
  const savingDays = new Set<string>(), savingMonths = new Set<string>();
  let anySaving = false, savingMonthUnknown = false;
  for (const e of [...before.outbox, ...after.outbox]) {
    if (e.status !== "pending" || (e.attempts >= STALLED_SAVE_ATTEMPTS && e.lastError)) continue;
    anySaving = true;
    const sep = e.id.indexOf(":"), type = e.id.slice(0, sep);
    const date = recordOf(type, e.id.slice(sep + 1))?.date;
    if (!date) { savingMonthUnknown = true; continue; }
    savingMonths.add(date.slice(0, 7));
    if (type === "memory" || type === "reflection") savingDays.add(date.slice(0, 10));
  }
  const affectedBySharedSave = (type: ConsistencyRecordType, id: string, cause: { heldReason?: string; historyStepNeeded?: boolean }) => {
    if (!anySaving) return false;
    const date = recordOf(type, id)?.date;
    if (type === "memory" && date && savingDays.has(date.slice(0, 10))) return true;
    if (cause.heldReason === "history-meta-total-mismatch" || cause.historyStepNeeded) return true;
    if (cause.heldReason === "history-meta-month-mismatch") return savingMonthUnknown || (!!date && savingMonths.has(date.slice(0, 7)));
    return false;
  };
  /** 保存の状態が「保存中」等なら、その分類を優先する（保存待ちの記録を不整合と数えない）。 */
  /** 保留になっているOutbox entry（memory / reflectionのどちらか）と、その理由 */
  const heldEntryOf = (type: string, id: string) => outboxIdsFor(type, id).map((x) => oa.get(x)).find((e) => e?.status === "held");
  const heldFinding = (type: ConsistencyRecordType, id: string): ConsistencyFinding => {
    const e = heldEntryOf(type, id);
    const kind = heldReasonKind(e?.heldReason);
    const r = recordOf(type, id);
    const extra = {
      ...(e?.heldReason ? { heldReason: e.heldReason } : {}),
      ...(r?.date ? { date: r.date } : {}),
      ...(r?.vaultPaths?.length ? { paths: [...r.vaultPaths] } : {}),
    };
    // 保存のやり直しは通常のMemoryだけ（書き直しで何も失われないことを確かめられる）。会話・振り返り・資料は1ファイルを丸ごと書き直すため、手で足された内容を確かめられず、自動では直さない
    if (kind === "retry" && e && e.id.startsWith("memory:")) return { category: "repairable", reason: "save-held", recordType: "memory", recordId: id, action: "resave", ...extra };
    if (kind === "conflict") return { category: "needsChoice", reason: "different-content", recordType: type, recordId: id, ...extra };
    return { category: "repairLater", reason: "save-held", recordType: type, recordId: id, ...extra };
  };
  const bySave = (s: SaveState, type: ConsistencyRecordType, id: string, cause: { heldReason?: string; historyStepNeeded?: boolean } = {}): ConsistencyFinding | null =>
    s === "saving" ? { category: "saving", reason: "save-pending", recordType: type, recordId: id }
      // 保存の再試行中は、最後の失敗理由（書き込み失敗・確認の食い違い等）を詳細の説明材料として持つ
      : s === "retrying" ? { category: "retryable", reason: "save-retrying", recordType: type, recordId: id, ...(() => { const lastError = outboxIdsFor(type, id).map((x) => oa.get(x)).find((e) => e?.status === "pending" && e.lastError)?.lastError; return lastError ? { heldReason: lastError } : {}; })() }
        : s === "held" ? heldFinding(type, id)
          : affectedBySharedSave(type, id, cause) ? { category: "saving", reason: "shared-save-pending", recordType: type, recordId: id }
            : null;

  // 既存の復旧（applyRecovery）で直せる記録：保存先に無い記録の書き出し、管理情報の更新
  for (const op of plan.ops) {
    if (ledgerOnlyProvenByOutbox(op, oa)) continue;
    for (const m of op.members) {
      if (noteHeldIds.has(m.id)) continue;
      const r = recordById.get(m.id);
      const type = asRecordType(r?.recordType ?? "memory");
      if (isGivenUp(type, m.id, m.updatedAt ?? r?.updatedAt)) continue;
      const historyStepNeeded = op.kind === "repair" && !!op.steps && op.steps.history !== undefined && op.steps.history !== "not-needed";
      add(bySave(stateOf(type, m.id), type, m.id, { historyStepNeeded }) ?? { category: "repairable", reason: op.kind === "repair" ? "metadata" : "local-only", recordType: type, recordId: m.id, action: "apply" });
    }
  }

  for (const h of plan.held) {
    if (noteHeldIds.has(h.recordId)) continue;
    // 走査全体の問題（読めないファイル等）で保留になっただけの記録は、ファイルの問題として下で数える
    if (h.reason === "scan-incomplete" || h.reason === "not-confirmed") continue;
    const type = asRecordType(h.recordType);
    const r = recordOf(h.recordType, h.recordId);
    const own = (r?.reasons ?? []).filter((x) => !GLOBAL_REASONS.has(x));
    if (h.reason === "unreadable-or-indeterminate" && own.length === 0) continue;
    // 保存をやめた版の警告は出さない。ただし壊れた記録・重複は隠さない
    if (isGivenUp(type, h.recordId, r?.updatedAt)
      && !own.includes("invalid-local-record")
      && !own.includes("duplicate-or-cross-type-id")
      && !own.includes("multiple-memory-files-for-day")) continue;
    const save = bySave(stateOf(type, h.recordId), type, h.recordId, { heldReason: h.reason });
    if (save) { add(save); continue; }
    const base = { recordType: type, recordId: h.recordId, heldReason: h.reason, ...(r?.date ? { date: r.date } : {}), ...(r?.vaultPaths?.length ? { paths: [...r.vaultPaths] } : {}) };
    if (h.reason === "record-unavailable") add({ ...base, category: "retryable", reason: "record-changed" });
    else if (h.reason === "conflict") add({ ...base, category: "needsChoice", reason: "different-content" });
    // 同じ日のファイルはあるが、この記録が入っていない：通常の保存（既存の記録をすべて残して追加する）をやり直す。
    // 実行の直前に、そのファイルの書き直しで他の内容が失われないことを確かめ、だめなら確認が必要として残す
    else if (h.reason === "memory-dayfile-merge-required") add({ ...base, category: "repairable", reason: "day-file-merge", action: "resave" });
    else if (own.includes("duplicate-or-cross-type-id") || own.includes("multiple-memory-files-for-day")) add({ ...base, category: "needsChoice", reason: "multiple-copies" });
    else if (own.includes("orphan-registry-key") || own.includes("registry-identity-mismatch")) add({ ...base, category: "repairLater", reason: "registry-mismatch" });
    else if (own.includes("metadata-trace-without-confirmed-markdown")) add({ ...base, category: "unknown", reason: "trace-without-file" });
    else if (own.includes("invalid-local-record")) add({ ...base, category: "unknown", reason: "invalid-local" });
    else {
      const display = heldReasonDisplay(h.reason);
      add(display ? { ...base, ...display } : { ...base, category: "unknown", reason: "other" });
    }
  }

  // 走査では差分として見えなかったが、まだ保存待ち・再試行中の記録も隠さない（保存待ちが続く間は「成功」にしない）
  for (const e of after.outbox) {
    if (e.status !== "pending") continue;
    const sep = e.id.indexOf(":");
    const type = asRecordType(sep > 0 ? e.id.slice(0, sep) : "memory"), id = sep > 0 ? e.id.slice(sep + 1) : e.id;
    add(e.attempts >= STALLED_SAVE_ATTEMPTS && e.lastError
      ? { category: "retryable", reason: "save-retrying", recordType: type, recordId: id, heldReason: e.lastError }
      : { category: "saving", reason: "save-pending", recordType: type, recordId: id });
  }

  // 保存処理が保留（held）にしたままの記録も、走査で差分として見えなかったかどうかに関わらず隠さない（保留が残る間は「最新」にしない）
  for (const e of after.outbox) {
    if (e.status !== "held") continue;
    const sep = e.id.indexOf(":");
    if (sep <= 0) continue;
    // 削除overlay下のメモ本文は利用者の選択待ち（削除受入／別メモ保存／今は決めない）。
    // findingsから除外すると競合セクションへ到達できないため、needsChoiceとして出す。
    // 由来Memoryの利用停止・未確認保留は通常の待ちのまま除外する。
    if (isNoteDeletedOverlayHold(e)) {
      add({ category: "needsChoice", reason: "note-deleted", recordType: "source", recordId: e.id.slice(sep + 1) });
      continue;
    }
    if (isNoteWriteBackHeldReason(e.heldReason)) continue;
    add(heldFinding(asRecordType(e.id.slice(0, sep)), e.id.slice(sep + 1)));
  }

  // ファイル単位の問題（読取・解析）。保存中だった可能性があるうちは「原因未特定」と断定しない
  const savingSeen = !settled || findings.some((f) => f.category === "saving") || hasPendingSaves(before) || hasPendingSaves(after);
  for (const issue of plan.plan.issues) {
    findings.push(issue.status === "read-error"
      ? { category: "retryable", reason: "read-error", recordType: "file", path: issue.path }
      : savingSeen ? { category: "retryable", reason: "read-during-save", recordType: "file", path: issue.path } : { category: "unknown", reason: "unreadable-file", recordType: "file", path: issue.path });
  }
  if (!plan.plan.scanCompleted && plan.plan.issues.length === 0) findings.push({ category: "retryable", reason: "read-error", recordType: "file" });
  // 意思marker破損は「読めないこと自体」を警告に出す（警告を消す側にも出す側にも倒さない）
  if (after.intentMarkersCorrupt) findings.push({ category: "unknown", reason: "intent-marker-unreadable", recordType: "file" });

  return finalizeReport(findings, settled);
}

/** findings から件数・グループ・状態・修復対象を導く（分類と retryable 上限の移行で共有）。 */
function finalizeReport(findings: ConsistencyFinding[], settled: boolean): ConsistencyReport {
  const counts = Object.fromEntries(CONSISTENCY_CATEGORIES.map((c) => [c, 0])) as Record<ConsistencyCategory, number>;
  const groupMap = new Map<string, ConsistencyGroup>();
  for (const f of findings) {
    counts[f.category]++;
    const key = `${f.category}|${f.reason}|${f.recordType}`;
    const g = groupMap.get(key);
    if (g) g.count++; else groupMap.set(key, { category: f.category, reason: f.reason, recordType: f.recordType, count: 1 });
  }
  const groups = [...groupMap.values()].sort((x, y) =>
    CONSISTENCY_CATEGORIES.indexOf(x.category) - CONSISTENCY_CATEGORIES.indexOf(y.category) || x.reason.localeCompare(y.reason) || x.recordType.localeCompare(y.recordType));
  const nonSaving = findings.length - counts.saving;
  const state: ConsistencyState = !settled ? "unsettled" : nonSaving > 0 ? "attention" : counts.saving > 0 ? "saving" : "clean";
  const repairableIds = findings.filter((f) => f.category === "repairable" && f.action === "apply" && f.recordId !== undefined).map((f) => f.recordId as string);
  const repairTargets: RepairTarget[] = findings
    .filter((f): f is ConsistencyFinding & { action: RepairAction; recordId: string } => f.category === "repairable" && !!f.action && f.recordId !== undefined && f.recordType !== "file")
    .map((f) => ({ action: f.action, reason: f.reason, recordType: f.recordType as RepairTarget["recordType"], recordId: f.recordId }));
  return { state, settled, findings, counts, groups, repairableIds, repairTargets };
}

/** 同じ記録・同じ理由の retryable がこの回数連続したら、「今は自動で直せない記録」へ移す（設計 §3.8・§6 判断点2）。 */
export const RETRYABLE_ESCALATION_LIMIT = 3;

/** retryable の連続回数（記録単位・ファイル単位）。整合性チェックの marker に保存する形。 */
export type RetryableCounts = Record<string, { reason: string; count: number }>;

const retryableKeyOf = (f: ConsistencyFinding): string | null =>
  f.recordId !== undefined ? `${f.recordType}:${f.recordId}` : f.path ? `file:${f.path}` : null;

/**
 * retryable の繰り返し上限（設計 §3.8）。確定した確認（attention / clean）だけを数える：
 * - saving / unsettled（一時状態）は数えず、回数もリセットしない（処理中の一時的な食い違いで
 *   警告を確定させない。逆に、本当の警告が一時状態を挟んだだけで数え直しにもならない）。
 * - clean なら回数はすべて消える。attention で今回出なかった記録・理由が変わった記録は数え直す。
 * - 上限（3回連続）に達したものは、具体的な理由のまま repairLater へ移す（特定＋消す選択肢の対象）。
 *   ファイル単位の read-error は unreadable-file 相当として #152 の経路へ送る。
 *   read-during-save は保存が終わっていない可能性があるため、削除経路へは送らず repairLater に留める。
 * - 場所の分からないファイル問題（走査未完了）は対象を特定できないため数えない。
 * 純粋関数。回数の保存は呼び出し元（recoveryBackgroundCheck の marker）。
 */
export function applyRetryableEscalation(
  report: ConsistencyReport,
  previous: RetryableCounts,
): { report: ConsistencyReport; counts: RetryableCounts } {
  if (report.state === "clean") return { report, counts: {} };
  if (report.state !== "attention") return { report, counts: previous };
  const counts: RetryableCounts = {};
  let escalated = false;
  const findings = report.findings.map((f) => {
    if (f.category !== "retryable") return f;
    const key = retryableKeyOf(f);
    if (!key) return f;
    const prev = previous[key];
    const count = prev && prev.reason === f.reason ? Math.min(prev.count + 1, RETRYABLE_ESCALATION_LIMIT) : 1;
    counts[key] = { reason: f.reason, count };
    if (count < RETRYABLE_ESCALATION_LIMIT) return f;
    escalated = true;
    return f.recordType === "file" && f.reason === "read-error"
      ? { ...f, category: "unknown" as const, reason: "unreadable-file" as const, repeated: true }
      : { ...f, category: "repairLater" as const, repeated: true };
  });
  return { report: escalated ? finalizeReport(findings, report.settled) : report, counts };
}

export interface ConsistencyCheckDeps<P extends ConsistencyPlanLike> {
  readProgress(): Promise<SaveProgress>;
  /** 既存のRecovery plan（READ ONLY・全走査）。呼び出し元がworld lock（共有）の中で作る。 */
  plan(): Promise<P>;
  sleep(ms: number): Promise<void>;
  isCancelled(): boolean;
}
export interface ConsistencyCheckOptions {
  /** 走査の前に、保存待ちが空くのを待つ上限（無期限には待たない）。 */
  drainWaitMs?: number;
  pollMs?: number;
  /** 保存処理と重なった走査をやり直す回数（有限）。 */
  attempts?: number;
  retryDelayMs?: number;
}
export class ConsistencyCheckCancelledError extends Error {
  constructor() { super("consistency-check-cancelled"); this.name = "ConsistencyCheckCancelledError"; }
}

/**
 * 整合性確認の本体。待つ・やり直すはすべて有限回で、必ず終わる。何も書かない。
 *  1. 保存待ち（Outboxのpending）が空くのを、上限時間まで待つ（空かなくても進む。保存待ちとして表示される）
 *  2. 前後の保存の進行状況を読んで走査する。保存処理と重なっていれば、少し待って有限回やり直す
 */
export async function runConsistencyCheck<P extends ConsistencyPlanLike>(deps: ConsistencyCheckDeps<P>, options: ConsistencyCheckOptions = {}): Promise<{ report: ConsistencyReport; plan: P }> {
  const drainWaitMs = options.drainWaitMs ?? 20_000, pollMs = options.pollMs ?? 1_000;
  const attempts = Math.max(1, options.attempts ?? 3), retryDelayMs = options.retryDelayMs ?? 3_000;
  // 保存待ちの解消を待つのは、保存の進行が実際に動いている間だけ。進行状況（指紋）が
  // 十分な回数連続で同じなら、保存処理は止まっている（例：Outboxがpendingのまま、
  // 保存を駆動する処理が既に終わっている）——その場合は上限まで待ち続けずに走査へ
  // 進む。走査自体は保存待ちを異常と断定しない（savingとして表示する）ため、早く
  // 進んでも安全側の扱いは変わらない。進行が動いている間は従来どおり上限まで待つ。
  // 静止とみなすまでの猶予は、保存1件の処理が進行状況へ現れるまでの間隔より長く取る。
  const drainStallPolls = Math.max(2, Math.ceil(10_000 / pollMs));
  let lastDrainFingerprint: string | null = null;
  let drainUnchangedPolls = 0;
  for (let waited = 0; waited < drainWaitMs; waited += pollMs) {
    if (deps.isCancelled()) throw new ConsistencyCheckCancelledError();
    const progress = await deps.readProgress();
    if (!hasPendingSaves(progress)) break;
    const fingerprint = saveProgressFingerprint(progress);
    drainUnchangedPolls = fingerprint === lastDrainFingerprint ? drainUnchangedPolls + 1 : 0;
    lastDrainFingerprint = fingerprint;
    if (drainUnchangedPolls >= drainStallPolls) break;
    await deps.sleep(pollMs);
  }
  let last: { report: ConsistencyReport; plan: P } | null = null;
  for (let i = 0; i < attempts; i++) {
    if (deps.isCancelled()) throw new ConsistencyCheckCancelledError();
    const before = await deps.readProgress();
    const plan = await deps.plan();
    const after = await deps.readProgress();
    last = { report: classifyConsistency(plan, before, after), plan };
    if (last.report.settled) return last;
    if (i + 1 < attempts) await deps.sleep(retryDelayMs);
  }
  return last!;
}
