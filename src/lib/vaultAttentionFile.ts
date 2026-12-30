/**
 * 「要確認」表示のクリア経路（オーナー判断 2026-12-21）：保存先のファイルの形式を読み取れない
 * （unknown / unreadable-file）とき、内容を見て、本人が明示的に選んだ場合だけ、そのファイル
 * 1件を削除して表示を消す。自動では絶対に削除しない。退避（脇へ移す）はしない。
 *
 * 削除で別の要確認に化けないための後始末を同じ操作に含める：
 * - そのファイルにだけあった記録への管理情報の参照（index / registry / history）を消す。他の記録の本文・参照は触らない（端末側と食い違って競合に化けるため）。
 *   消さないと、端末に記録が残っている場合に trace-without-file（unknown）に化ける。
 * - registry の世代を無効化してから編集する（vaultDeletion と同じ作法）。
 * - 対象ファイル自体は最後に消す。途中で止まっても、対象が残っていれば同じ操作をやり直せる。
 * - 端末に記録が残っている場合は、削除後に local-only（repairable）になる。呼び出し側が
 *   既存の「直す」（自動修復）を続けて走らせ、再確認で clean になるまでを1つの流れにする。
 * - 管理ファイル（registry の断片など）が対象の場合は、それを消すと metadata（repairable）に
 *   なり、既存の「直す」が作り直して clean になる。ただし history 月ファイルは例外で、
 *   作り直せるのはこの端末にある記録の日だけ（複数member day-fileの日と、保存先にだけ
 *   ある記録の日は自動では戻らない。F2合成検証で実測）。案内文はこの実態に合わせる。
 *
 * 安全の土台は vaultDeletion の排他区間（world-exclusive＋保存ロック、権限、復旧ジャーナル、
 * detached-write gate、epoch/world/identity/handle 照合）をそのまま使う。確認画面で示した
 * 内容（ハッシュ）と実際のファイルが変わっていたら、削除せずに止まる。
 */
import {
  getAllConversations, getAllMemoryObjects, getAllSources, getConversation, getHeldVaultOutboxEntries,
  getMemoryObject, getRecoveryCheckMarker, getRecoveryCheckWorldKey, getSource, readVaultSaveProgress, requeueRecordForVault,
} from "./db";
import { settleRequeuedSaves } from "./vaultAutoRepairRun";
import { MEMORY_ENTRY_SEPARATOR, parseFrontmatter } from "./markdown";
import { computeMonthAggregate, hashVaultText, type HistoryMonthIndex } from "./vault";
import { checkVaultConsistency } from "./vaultConsistencyCheck";
import { RETRYABLE_ESCALATION_LIMIT, type ConsistencyReport, type RetryableCounts } from "./vaultConsistency";
import { withVaultFileDeletionLock } from "./vaultDeletion";
import { buildVaultRecoveryPlan, readRecoveryLocalSnapshot } from "./vaultRecovery";
import { writeFileHandleContent } from "./vaultWriter";

export interface AttentionFileCandidate {
  path: string;
  status: string;
  error?: string;
  /** 平易な言葉での、読めない理由 */
  reason: string;
  size: number | null;
  modifiedAt: string | null;
  /** 中身の冒頭（最大600文字）。読めない場合は null */
  preview: string | null;
  /** このファイルの中で読み取れた記録の件数（同じファイルの他の記録も一緒に消える） */
  readableRecords: number;
  /** 読み取れた記録のうち、この端末にも残っている件数（削除後に「直す」で書き戻せる） */
  recordsOnDevice: number;
  /** 内容確認画面で示した内容のハッシュ。削除時に照合し、変わっていたら止まる */
  contentHash: string | null;
  deletable: boolean;
  /** deletable でない理由（平易な言葉） */
  notDeletableReason?: string;
}

export interface AttentionFileInspection {
  report: ConsistencyReport;
  candidates: AttentionFileCandidate[];
}

export class AttentionFileError extends Error {
  constructor(public code: string) { super(code); this.name = "AttentionFileError"; }
}
const fail: (code: string) => never = (code) => { throw new AttentionFileError(code); };

/** 読めない理由を、保存の設計を知らない人にも分かる言葉で。 */
export function attentionFileReasonText(error: string | undefined, status?: string): string {
  if (status === "read-error") return "何度確認しても、このファイルを読めませんでした。";
  switch (error) {
    case "markdown-parse-or-shape-failure":
      return "記録のファイルですが、中身の形式が壊れていて、記録として読み取れません。";
    case "unexpected-registry-entry":
    case "unexpected-history-entry":
      return "保存先の管理用の場所に、想定と違う名前のファイルがあります。";
    case "duplicate-path":
      return "同じ名前のファイルが複数あるように見えます。";
    case "depth-limit":
      return "フォルダが深く入り組みすぎていて、奥まで確認できません。";
    default:
      return "保存先の管理用のファイルですが、中身の形式が壊れていて読み取れません。";
  }
}

const object = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const encode = (v: unknown) => JSON.stringify(v, null, 2);
function parseJsonObject(text: string | undefined): Record<string, unknown> | null {
  if (text === undefined) return null;
  try { const v: unknown = JSON.parse(text); return object(v) ? v : null; } catch { return null; }
}
const safePath = (p: string) => !!p && !p.startsWith("/") && !p.includes("\\") && p.split("/").every((s) => s && s !== "." && s !== "..");

/**
 * Markdown を記録ごとに分ける。PC のフォルダ側で CRLF に変換されたファイルでも
 * 区切り（LF 前提）が効くよう、読み取り用にだけ改行を正規化する。
 * ファイル自体は書き換えない（後始末の編集は管理 JSON だけ、対象は削除）。
 */
const splitEntries = (text: string): string[] =>
  text.replace(/\r\n/g, "\n").split(MEMORY_ENTRY_SEPARATOR);

/** Markdown テキスト内の、Tsumugi の記録として読み取れた frontmatter の id 一覧。 */
export function ownedRecordIds(text: string): string[] {
  const ids: string[] = [];
  for (const entry of splitEntries(text)) {
    const fm = parseFrontmatter(entry)?.frontmatter;
    if (fm?.tsumugi === true && typeof fm.id === "string" && fm.id) ids.push(fm.id);
  }
  return ids;
}

export interface AttentionFileEdit { path: string; before: string | null; after: string | null }
export interface AttentionFileDeletionPlan {
  targetPath: string;
  /** そのファイルにだけあった記録の id（参照の後始末の対象） */
  exclusiveIds: string[];
  /** そのファイルの中で読み取れた記録の id すべて */
  targetIds: string[];
  edits: AttentionFileEdit[];
}

/**
 * 削除と後始末の計画（純関数）。files は保存先の関連ファイル一式（Markdown と管理ファイル）。
 * 壊れた管理ファイル（対象以外）は触らない：それ自体が別の要確認として残り、同じ経路で消せる。
 */
export function buildAttentionFileDeletionPlan(
  files: ReadonlyMap<string, string>,
  targetPath: string,
): AttentionFileDeletionPlan {
  if (!safePath(targetPath)) fail("unsafe-path");
  const target = files.get(targetPath);
  if (target === undefined) fail("target-missing");
  if (targetPath === ".tsumugi/vault-identity.json") fail("protected-file");

  const targetIds = new Set(targetPath.endsWith(".md") ? ownedRecordIds(target) : []);
  // frontmatter 自体が壊れて読めない場合でも、id の行と管理情報の参照から記録の id を回収する。
  // 回収できないと history 等の後始末が漏れ、痕跡だけが残って別の要確認に化ける。
  if (targetPath.endsWith(".md")) {
    for (const entry of splitEntries(target)) {
      if (!/^tsumugi:\s*true\s*$/m.test(entry.slice(0, 1024))) continue;
      const idLine = /^id:\s*"?([A-Za-z0-9][A-Za-z0-9._-]*)"?\s*$/m.exec(entry.slice(0, 1024));
      if (idLine) targetIds.add(idLine[1]);
    }
    const legacyIndex = parseJsonObject(files.get(".tsumugi/index.json"));
    if (legacyIndex) for (const [id, path] of Object.entries(legacyIndex)) if (path === targetPath) targetIds.add(id);
    for (const [path, text] of files) {
      if (!/^\.tsumugi\/registry\/[0-9a-f]{2}\.json$/.test(path)) continue;
      const shard = parseJsonObject(text);
      const row = shard && object(shard.files) ? shard.files[targetPath] : undefined;
      if (object(row) && Array.isArray(row.memberIds)) {
        for (const id of row.memberIds) if (typeof id === "string" && id) targetIds.add(id);
      }
    }
  }
  const elsewhere = new Set<string>();
  // 残る通常Memoryの日ごとの件数（v1 history の件数を作り直すため）
  const remainingMemoriesByDay = new Map<string, Set<string>>();
  for (const [path, text] of files) {
    // 隠しディレクトリ（.tsumugi-archive 等の保管物）は生きた記録ではない（Recovery走査と同じ境界）
    if (path === targetPath || !path.endsWith(".md") || path.split("/").some((seg) => seg.startsWith("."))) continue;
    for (const id of ownedRecordIds(text)) elsewhere.add(id);
    for (const entry of splitEntries(text)) {
      const fm = parseFrontmatter(entry)?.frontmatter;
      if (fm?.tsumugi !== true || typeof fm.id !== "string" || typeof fm.date !== "string") continue;
      // 通常Memoryの判定は vaultDeletion の残存件数と同じ：振り返り（system-generated）と
      // 人物シートだけを除く。sourceType はメモ由来等の通常Memoryにも付くため除外条件にしない。
      if (fm.type === "person" || fm.source === "system-generated") continue;
      const day = fm.date.slice(0, 10);
      const set = remainingMemoriesByDay.get(day) ?? new Set<string>();
      set.add(fm.id);
      remainingMemoriesByDay.set(day, set);
    }
  }
  const exclusiveIds = new Set([...targetIds].filter((id) => !elsewhere.has(id)));

  const edits: AttentionFileEdit[] = [];
  const updateJson = (path: string, transform: (v: Record<string, unknown>) => void) => {
    if (path === targetPath) return;
    const before = files.get(path);
    const v = parseJsonObject(before);
    if (before === undefined || !v) return; // 壊れた管理ファイルは触らない（それ自体のクリア経路に委ねる）
    const prior = encode(v);
    transform(v);
    if (encode(v) !== prior) edits.push({ path, before, after: encode(v) });
  };

  // registry の世代を先に無効化する（vaultDeletion と同じ作法。途中で止まっても古い世代を信じない）
  updateJson(".tsumugi/registry-meta.json", (v) => { delete v.registryGeneration; v.dirtyOwnerInstanceId = null; });

  if (exclusiveIds.size || targetPath.endsWith(".md")) {
    updateJson(".tsumugi/index.json", (v) => {
      for (const [id, path] of Object.entries(v)) if (path === targetPath || exclusiveIds.has(id)) delete v[id];
    });
    updateJson(".tsumugi/registry-index.json", (v) => {
      if (!object(v.records)) return;
      for (const [id, entry] of Object.entries(v.records)) {
        const refPath = typeof entry === "string" ? entry : object(entry) && typeof entry.path === "string" ? entry.path : null;
        if (refPath === targetPath || exclusiveIds.has(id)) delete v.records[id];
      }
    });
    for (const path of files.keys()) {
      if (!/^\.tsumugi\/registry\/[0-9a-f]{2}\.json$/.test(path)) continue;
      updateJson(path, (v) => {
        if (object(v.records)) for (const [id, p] of Object.entries(v.records)) {
          const refPath = typeof p === "string" ? p : object(p) && typeof p.path === "string" ? p.path : null;
          if (refPath === targetPath || exclusiveIds.has(id)) delete v.records[id];
        }
        if (!object(v.files)) return;
        for (const [p, row] of Object.entries(v.files)) {
          if (p === targetPath) { delete v.files[p]; continue; }
          if (!object(row) || !Array.isArray(row.memberIds)) continue;
          const members = row.memberIds.filter((id) => typeof id !== "string" || !exclusiveIds.has(id));
          if (members.length !== row.memberIds.length) {
            row.memberIds = members;
            // 守る対象が空になった行は、ファイルが残っている限り guard として残す（安全側）
            if (!members.length && files.has(p) && row.status === "ok") row.status = "needs-resync";
          }
          if (object(row.memberHashes)) for (const id of exclusiveIds) delete row.memberHashes[id];
        }
      });
    }
  }

  // history：そのファイルにだけあった記録の行を消し、月の集計を作り直す。
  // 対象自体が history の月ファイルなら、その月の集計を meta から外す（「直す」が端末の記録から作り直す。戻らない日もある）。
  const aggregates = new Map<string, { memories: number; conversations: number }>();
  // 対象ファイルにあった記録の日（v1 history の件数を作り直す日）
  const targetDays = new Set<string>();
  const pathDay = /(\d{4}-\d{2}-\d{2})\.md$/.exec(targetPath)?.[1];
  if (pathDay) targetDays.add(pathDay);
  for (const entry of splitEntries(target)) {
    const fm = parseFrontmatter(entry)?.frontmatter;
    if (typeof fm?.date === "string") targetDays.add(fm.date.slice(0, 10));
    const dateLine = /^date:\s*"?(\d{4}-\d{2}-\d{2})/m.exec(entry.slice(0, 1024));
    if (dateLine) targetDays.add(dateLine[1]);
  }
  const targetHistoryMonth = /^\.tsumugi\/history\/(\d{4}-\d{2})\.json$/.exec(targetPath)?.[1];
  if (exclusiveIds.size) {
    for (const path of files.keys()) {
      const month = /^\.tsumugi\/history\/(\d{4}-\d{2})\.json$/.exec(path)?.[1];
      if (!month || path === targetPath) continue;
      updateJson(path, (v) => {
        if (!object(v.days)) return;
        for (const [day, row] of Object.entries(v.days)) {
          if (!object(row)) continue;
          for (const key of ["conversations", "normalMemories", "reflections"]) {
            if (Array.isArray(row[key])) row[key] = row[key].filter((r) => !(object(r) && typeof r.id === "string" && exclusiveIds.has(r.id)));
          }
          if (Array.isArray(row.conversationIds)) row.conversationIds = row.conversationIds.filter((id) => typeof id !== "string" || !exclusiveIds.has(id));
          if (Array.isArray(row.reflectionIds)) row.reflectionIds = row.reflectionIds.filter((id) => typeof id !== "string" || !exclusiveIds.has(id));
          // v1形式は件数だけを持つ。消えた記録の日は、残っている通常Memoryの件数で作り直す
          // （古い件数が残ると痕跡として扱われ、別の要確認に化ける）
          if (!Array.isArray(row.conversations) && typeof row.normalMemoryCount === "number" && targetDays.has(day)) {
            const remaining = remainingMemoriesByDay.get(day)?.size ?? 0;
            row.normalMemoryCount = remaining;
            row.memoryCount = remaining + (Array.isArray(row.reflectionIds) ? row.reflectionIds.length : 0);
          }
        }
        try { aggregates.set(month, computeMonthAggregate(v as unknown as HistoryMonthIndex)); } catch { /* 集計できない形は触らない */ }
      });
    }
  }
  if (aggregates.size || targetHistoryMonth) {
    updateJson(".tsumugi/history-meta.json", (v) => {
      if (!object(v.months)) return;
      for (const [month, aggregate] of aggregates) v.months[month] = aggregate;
      if (targetHistoryMonth) delete v.months[targetHistoryMonth];
      const values = Object.values(v.months).filter(object);
      v.totalMemories = values.reduce((n, a) => n + (typeof a.memories === "number" ? a.memories : 0), 0);
      v.totalConversations = values.reduce((n, a) => n + (typeof a.conversations === "number" ? a.conversations : 0), 0);
    });
  }

  // 対象ファイル自体は最後に消す
  edits.push({ path: targetPath, before: target, after: null });
  return { targetPath, exclusiveIds: [...exclusiveIds].sort(), targetIds: [...targetIds].sort(), edits };
}

/** 関連ファイル一式を読む（Markdown と管理ファイル。修復用バックアップ等の保管物は対象外）。
 *  単位4（vaultAttentionRecord）も同じ一式・同じ適用手順を使うため export する。 */
export async function inventory(root: FileSystemDirectoryHandle): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const relevant = (p: string) =>
    (p.endsWith(".md") && !p.split("/").some((seg) => seg.startsWith("."))) ||
    /^\.tsumugi\/[^/]+\.json$/.test(p) ||
    /^\.tsumugi\/(registry|history)\/[^/]+$/.test(p);
  // 列挙順は保ち、読み取りだけを小さなバッチで並行化する（OPFS の
  // 1ファイルごとの待ち時間が支配的なため。vaultRecovery の走査と同じ理由）。
  const targets: { path: string; handle: FileSystemFileHandle }[] = [];
  const walk = async (dir: FileSystemDirectoryHandle, prefix: string, depth: number): Promise<void> => {
    if (depth > 32) return;
    for await (const [name, handle] of dir.entries()) {
      const path = prefix ? `${prefix}/${name}` : name;
      if (handle.kind === "directory") {
        if (path === ".tsumugi/repair-backup" || path === ".tsumugi/conflict-versions") continue;
        await walk(handle as FileSystemDirectoryHandle, path, depth + 1);
      } else if (relevant(path)) {
        targets.push({ path, handle: handle as FileSystemFileHandle });
      }
    }
  };
  await walk(root, "", 0);
  const READ_BATCH = 16;
  for (let start = 0; start < targets.length; start += READ_BATCH) {
    const batch = targets.slice(start, start + READ_BATCH);
    const texts = await Promise.all(batch.map(async (t) => {
      try { return await (await t.handle.getFile()).text(); } catch { return null; /* 読めないものは計画に含めない */ }
    }));
    batch.forEach((t, i) => { if (texts[i] !== null) files.set(t.path, texts[i]!); });
  }
  return files;
}

async function readFileAt(root: FileSystemDirectoryHandle, path: string): Promise<{ text: string; size: number; modifiedAt: string | null } | null> {
  try {
    const parts = path.split("/");
    let dir = root;
    for (const part of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(part);
    const file = await (await dir.getFileHandle(parts[parts.length - 1])).getFile();
    return { text: await file.text(), size: file.size, modifiedAt: file.lastModified ? new Date(file.lastModified).toISOString() : null };
  } catch { return null; }
}

/**
 * ファイル単位の問題を #152 の候補に入れるか（純関数）。
 * read-error は一時的な読み取り失敗のため通常は入れない。同じパスで上限回数連続したものだけ、
 * unreadable-file 相当として入れる（設計 §3.8。回数は整合性チェックの marker）。
 */
export function attentionFileIssueIncluded(
  issue: { path: string; status: string },
  retryableCounts: RetryableCounts,
): boolean {
  if (issue.status !== "read-error") return true;
  const entry = retryableCounts[`file:${issue.path}`];
  return !!entry && entry.reason === "read-error" && entry.count >= RETRYABLE_ESCALATION_LIMIT;
}

/**
 * 内容を見る：いまの要確認のうち「ファイルの形式を読み取れません」に当たるファイルを、
 * パス・大きさ・日時・冒頭・理由つきで返す。読み取りのみ。
 * 上限まで繰り返した read-error も unreadable-file 相当として含める。
 */
export async function inspectAttentionFiles(root: FileSystemDirectoryHandle, backend?: string | null): Promise<AttentionFileInspection> {
  const { report, plan } = await checkVaultConsistency(root, () => false);
  let retryableCounts: RetryableCounts = {};
  try {
    retryableCounts = (await getRecoveryCheckMarker(await getRecoveryCheckWorldKey()))?.retryable ?? {};
  } catch { retryableCounts = {}; }
  const issues = plan.plan.issues.filter((i) => attentionFileIssueIncluded(i, retryableCounts));
  const localIds = new Set<string>([
    ...(await getAllConversations()).map((c) => c.id),
    ...(await getAllMemoryObjects()).map((m) => m.id),
    ...(await getAllSources()).map((s) => s.id),
  ]);
  const settled = report.state === "attention" || report.state === "clean";
  const candidates: AttentionFileCandidate[] = [];
  for (const issue of issues) {
    const file = await readFileAt(root, issue.path);
    const ids = file && issue.path.endsWith(".md") ? ownedRecordIds(file.text) : [];
    let deletable = true;
    let notDeletableReason: string | undefined;
    if (!settled) { deletable = false; notDeletableReason = "保存の途中かもしれないため、いまは削除できません。少し待って、もう一度確認してください。"; }
    else if (issue.error === "depth-limit") { deletable = false; notDeletableReason = backend === "opfs" ? "フォルダの中身をまとめて消すことはしません。この端末では保存先のフォルダを直接開けません。先に「バックアップを作成」で書き出しておくと安心です。" : "フォルダの中身をまとめて消すことはしません。保存先のフォルダを直接開いて、中身を確認してください。"; }
    else if (issue.error === "duplicate-path") { deletable = false; notDeletableReason = backend === "opfs" ? "どちらのファイルか特定できないため、ここからは削除できません。この端末では保存先のフォルダを直接開けません。先に「バックアップを作成」で書き出しておくと安心です。" : "どちらのファイルか特定できないため、ここからは削除できません。保存先のフォルダを直接開いて確認してください。"; }
    else if (!file) { deletable = false; notDeletableReason = "ファイルを読めなかったため、内容を確認できません。もう一度確認してください。"; }
    candidates.push({
      path: issue.path,
      status: issue.status,
      error: issue.error,
      reason: attentionFileReasonText(issue.error, issue.status),
      size: file?.size ?? null,
      modifiedAt: file?.modifiedAt ?? null,
      preview: file ? file.text.slice(0, 600) : null,
      readableRecords: ids.length,
      recordsOnDevice: ids.filter((id) => localIds.has(id)).length,
      contentHash: file ? hashVaultText(file.text) : null,
      deletable,
      notDeletableReason,
    });
  }
  return { report, candidates };
}

/** 計画の編集を、現在内容の照合つきで順に適用する（単位4も同じ手順を使うため export）。 */
export async function applyEdits(root: FileSystemDirectoryHandle, edits: AttentionFileEdit[]): Promise<void> {
  // まず全件の現在内容が計画どおりか確かめる（1件でもずれていたら何も書かない）
  for (const e of edits) {
    const current = (await readFileAt(root, e.path))?.text ?? null;
    if (current !== e.before) fail("content-changed:" + e.path);
  }
  for (const e of edits) {
    const parts = e.path.split("/");
    let dir = root;
    for (const part of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(part, { create: e.after !== null });
    if (e.after === null) {
      await dir.removeEntry(parts[parts.length - 1]);
    } else {
      const handle = await dir.getFileHandle(parts[parts.length - 1], { create: true });
      await writeFileHandleContent(handle, e.after);
    }
    const back = (await readFileAt(root, e.path))?.text ?? null;
    if (back !== e.after) fail("verification-failed:" + e.path);
  }
}

/**
 * 内容確認画面で示したそのファイルだけを削除する。本人の明示確認のあとにだけ呼ぶこと。
 * 排他区間の中で、対象がまだ同じ要確認であること・内容が確認画面と同一であることを
 * 再検証してから、後始末と削除を行う。
 */
export async function deleteAttentionFile(
  root: FileSystemDirectoryHandle,
  candidate: Pick<AttentionFileCandidate, "path" | "status" | "error" | "contentHash">,
): Promise<{ exclusiveIds: string[]; targetIds: string[] }> {
  if (!candidate.contentHash) fail("not-inspected");
  // 深すぎるフォルダ・同名ファイルの重なりは、どのファイルか特定できないため
  // ここでも拒否する（表示側の判定だけに頼らない）。
  if (candidate.error === "depth-limit" || candidate.error === "duplicate-path") fail(candidate.error);
  return withVaultFileDeletionLock(root, async () => {
    const progress = await readVaultSaveProgress();
    if (progress.outbox.some((e) => e.status === "pending")) fail("save-in-progress");
    const snapshot = await readRecoveryLocalSnapshot();
    const plan = await buildVaultRecoveryPlan(root, snapshot);
    const issue = plan.issues.find((i) => i.path === candidate.path && i.status === candidate.status && i.error === candidate.error);
    if (!issue) fail("issue-gone");
    const files = await inventory(root);
    if (!files.has(candidate.path)) {
      const file = await readFileAt(root, candidate.path);
      if (!file) fail("target-missing");
      files.set(candidate.path, file.text);
    }
    if (hashVaultText(files.get(candidate.path)!) !== candidate.contentHash) fail("content-changed:" + candidate.path);
    const deletion = buildAttentionFileDeletionPlan(files, candidate.path);
    await applyEdits(root, deletion.edits);
    return { exclusiveIds: deletion.exclusiveIds, targetIds: deletion.targetIds };
  });
}

/**
 * 削除したファイルの中にあった記録について、保存先のコピーとの食い違い（*-conflict）や
 * 読めなさ（*-unreadable）で保留になっていた保存を、保存待ちへ戻して今の内容でかけ直す。
 * 消えたのは本人が内容を見て削除した保存先のコピーだけなので、端末の記録を書き戻すのが
 * その選択の続きになる。かけ直した保存が再び食い違えば、通常どおり保留に戻る。
 */
export async function resettleHeldAfterAttentionDeletion(root: FileSystemDirectoryHandle, targetIds: string[]): Promise<void> {
  const ids = new Set(targetIds);
  if (!ids.size) return;
  const targets: { recordType: "conversation" | "memory" | "reflection" | "source"; recordId: string }[] = [];
  for (const e of await getHeldVaultOutboxEntries()) {
    if (!ids.has(e.recordId) || !(/-conflict$/.test(e.heldReason ?? "") || /-unreadable$/.test(e.heldReason ?? ""))) continue;
    const recordType = e.recordType as (typeof targets)[number]["recordType"];
    const current = recordType === "conversation" ? await getConversation(e.recordId)
      : recordType === "source" ? await getSource(e.recordId) : await getMemoryObject(e.recordId);
    if (!current) continue;
    await requeueRecordForVault(recordType, e.recordId, current.updatedAt);
    targets.push({ recordType, recordId: e.recordId });
  }
  if (targets.length) await settleRequeuedSaves(root, targets);
}
