"use client";

/**
 * メモ（書き留める）の Memory 化の実行調整（入り口再編・単位3）。
 *
 * 実行契機は明示的なものだけに限る：新規作成・編集したメモを閉じたときと、
 * 失敗時の手動再試行。変更のない開閉では AI を呼ばず、失敗しても自動では
 * 再試行しない（意図しない継続的 API 消費を避ける）。捕捉済み本文・空メモ・
 * メモでない Source でも呼ばない。同一メモの並行実行は Web Lock で直列化し、
 * ロック取得後に保存済み状態を読み直すため、別タブが先に捕捉していれば
 * AI を呼ばずに終わる。二重着地は着地トランザクション内でも拒否される
 * （db.ts commitNoteCaptureResult）。
 *
 * 試行記録は端末だけに持ち（Vault へ書かない）、「記憶に反映できていません」
 * 表示と手動再試行の判定に使う。記録するのは本文ハッシュ・試行回数・時刻・
 * 結果種別だけで、本文は含めない。明示的操作に伴う Capture は自動再試行の
 * 24時間上限（autoCapturePolicy）とは区別し、そちらへは数えない。
 */
import { captureNote } from "./capture";
import { hasExplicitDateExpression } from "./captureEventTime";
import { commitNoteCaptureResult, getSource, loadNoteCaptureAttemptsRaw, readNoteInvalidationSnapshot, updateNoteCaptureAttemptsRaw } from "./db";
import { applicableOverlayEntry } from "./noteInvalidation";
import { withNoteCapture } from "./conversationLocks";
import { isNoteCaptured, isNoteDeletionMarker, isNoteMemorizeEnabled, isNoteSource, normalizeNoteContent, noteContentHash } from "./noteSource";
import { loadProfileWillRecordsStrict } from "./profileWillDevice";
import { waitForPromisesWithTimeout } from "./recentNotes";
import { withVaultWorldRead } from "./vaultWorldLock";
import type { AIProviderName } from "./ai/types";
import type { MemoryObject } from "./types";

export type NoteCaptureRunResult =
  | "captured" // Memory 化が着地した（正常0件を含む）
  | "already" // 既に捕捉済み（AI は呼んでいない、または別タブが先に着地した）
  | "skipped" // 対象外（メモでない・空・不在）
  | "changed" // Capture 中に本文が変わり、結果を着地させなかった（新しい本文は未捕捉）
  | "failed"; // API・保存の失敗、または候補全 drop。手動再試行の対象

export interface NoteCaptureAttempt {
  /** 試行した本文のハッシュ。現在の本文と違う試行は失敗表示の根拠にしない */
  hash: string;
  attempts: number;
  lastAttemptAt: string;
  lastResult: "failed" | "all-dropped" | "no-key";
}
export type NoteCaptureAttempts = Record<string, NoteCaptureAttempt>;

export function parseNoteCaptureAttempts(raw: string | undefined): NoteCaptureAttempts {
  try {
    const v = raw ? JSON.parse(raw) : null;
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    const out: NoteCaptureAttempts = {};
    for (const [id, a] of Object.entries(v as Record<string, unknown>)) {
      if (!a || typeof a !== "object") continue;
      const attempt = a as Partial<NoteCaptureAttempt>;
      if (typeof attempt.hash !== "string" || typeof attempt.attempts !== "number" || typeof attempt.lastAttemptAt !== "string") continue;
      if (attempt.lastResult !== "failed" && attempt.lastResult !== "all-dropped" && attempt.lastResult !== "no-key") continue;
      out[id] = { hash: attempt.hash, attempts: attempt.attempts, lastAttemptAt: attempt.lastAttemptAt, lastResult: attempt.lastResult };
    }
    return out;
  } catch {
    return {};
  }
}

export async function loadNoteCaptureAttempts(): Promise<NoteCaptureAttempts> {
  try {
    return parseNoteCaptureAttempts(await loadNoteCaptureAttemptsRaw());
  } catch {
    return {};
  }
}

// 試行記録の更新は単一トランザクション内の読み書きで行う（PR #128 Codex P2）。
// 別メモ同士のCaptureが同時完了しても、一方の失敗記録が後勝ちで消えない。
async function recordAttempt(id: string, hash: string, requested: boolean, lastResult: NoteCaptureAttempt["lastResult"]): Promise<void> {
  try {
    await updateNoteCaptureAttemptsRaw((raw) => {
      const attempts = parseNoteCaptureAttempts(raw);
      const prev = attempts[id];
      attempts[id] = {
        hash,
        attempts: (prev?.hash === hash ? prev.attempts : 0) + (requested ? 1 : 0),
        lastAttemptAt: new Date().toISOString(),
        lastResult,
      };
      return JSON.stringify(attempts);
    });
  } catch {
    // 試行記録は表示用の付随情報。書けなくても Capture の成否には影響させない。
  }
}

async function clearAttempt(id: string): Promise<void> {
  try {
    await updateNoteCaptureAttemptsRaw((raw) => {
      const attempts = parseNoteCaptureAttempts(raw);
      if (!(id in attempts)) return null;
      delete attempts[id];
      return JSON.stringify(attempts);
    });
  } catch {
    // 同上
  }
}

/**
 * 反映中（実行中）のメモ ID の共有状態。パネルを閉じても Capture は続くため、
 * コンポーネントではなくモジュールに持ち、開き直したパネルが購読する。
 */
const reflectingIds = new Set<string>();
const listeners = new Set<() => void>();
let activityVersion = 0;
function notifyActivity(): void {
  activityVersion += 1;
  for (const listener of listeners) listener();
}
export function subscribeNoteCaptureActivity(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
export function noteCaptureActivityVersion(): number {
  return activityVersion;
}
export function isNoteReflecting(id: string): boolean {
  return reflectingIds.has(id);
}

export interface NoteCaptureRequestOptions {
  /** 処理を始めた時点で利用者が選んでいる AI。途中で選択が変われば別の AI へは送らない */
  provider?: AIProviderName;
  /** 着地した Memory の後処理（Vault flush・Connect・Revisit 生成）。パネルが閉じていても呼ばれる */
  onCaptured?: (memories: MemoryObject[]) => void;
}

interface InFlightCapture {
  promise: Promise<NoteCaptureRunResult>;
  /** 実行が読み取った対象本文のハッシュ（読み取り前は null）。 */
  targetHash: string | null;
  /**
   * 実行中に来た明示的要求の繰り越し（最大1件に集約する）。実行開始後に
   * 保存された別本文への要求を落とさないためのもので、自動再試行ではない：
   * 先行処理の終了後に保存状態を再確認し、同じ本文で失敗しただけなら
   * 再実行しない（費用制御）。
   */
  followUp: { options: NoteCaptureRequestOptions; promise: Promise<NoteCaptureRunResult> } | null;
}

const inFlight = new Map<string, InFlightCapture>();

function startNoteCapture(sourceId: string, options: NoteCaptureRequestOptions): InFlightCapture {
  const entry: InFlightCapture = { promise: Promise.resolve("skipped"), targetHash: null, followUp: null };
  entry.promise = runNoteCapture(sourceId, options, entry).finally(() => {
    if (inFlight.get(sourceId) === entry) inFlight.delete(sourceId);
    reflectingIds.delete(sourceId);
    notifyActivity();
  });
  inFlight.set(sourceId, entry);
  reflectingIds.add(sourceId);
  notifyActivity();
  return entry;
}

/**
 * Capture を開始する（同じメモの実行中は二重に AI を呼ばない）。
 * 実行中に明示的要求が来た場合は1件だけ繰り越し、先行処理の終了後に
 * 保存状態を再確認する：本文が変わっていれば新しい本文で実行し、
 * 同じ本文で失敗しただけなら再実行しない。
 * 失敗は結果種別で返し、例外は投げない（Vault 切替等の境界エラーも失敗として扱い、
 * 本文と保存済み記録には触れない）。
 */
export function requestNoteCapture(sourceId: string, options: NoteCaptureRequestOptions = {}): Promise<NoteCaptureRunResult> {
  const existing = inFlight.get(sourceId);
  if (!existing) return startNoteCapture(sourceId, options).promise;
  if (existing.followUp) {
    // 繰り越しは1件に集約する。実行時に保存状態を読み直すため、最新の本文が
    // 対象になる。送り先 AI 等の条件は最新の明示的要求に合わせる。
    existing.followUp.options = options;
    return existing.followUp.promise;
  }
  const followUp: NonNullable<InFlightCapture["followUp"]> = {
    options,
    promise: Promise.resolve("skipped"),
  };
  followUp.promise = (async (): Promise<NoteCaptureRunResult> => {
    const previous = await existing.promise;
    const source = await getSource(sourceId).catch(() => undefined);
    if (source && !isNoteSource(source)) return "skipped";
    if (source && !isNoteMemorizeEnabled(source)) return "skipped";
    if (source && normalizeNoteContent(source.content).trim() === "") return "skipped";
    if (source && isNoteCaptured(source)) return "already";
    // 同じ本文への重複要求は、先行処理の失敗を自動で再試行しない。
    // （"changed" は本文が変わったため着地しなかった場合で、現在の本文への
    // 明示的要求はまだ実行されていないため、ここでは再実行する。）
    if (source && previous === "failed" && existing.targetHash !== null && noteContentHash(source.content) === existing.targetHash) {
      return previous;
    }
    return startNoteCapture(sourceId, followUp.options).promise;
  })();
  existing.followUp = followUp;
  return followUp.promise;
}

async function runNoteCapture(sourceId: string, options: NoteCaptureRequestOptions, entry: InFlightCapture): Promise<NoteCaptureRunResult> {
  try {
    return await withNoteCapture(sourceId, async () => {
      // 保存確定した本文だけを対象にする。ロック取得後に読み直すことで、
      // 別タブの捕捉完了・編集を反映した状態で判定する。
      const source = await withVaultWorldRead(() => getSource(sourceId));
      if (!source || !isNoteSource(source)) return "skipped";
      // Deletion marker / deleted overlay / corrupt overlay: never send to the AI.
      if (isNoteDeletionMarker(source)) return "skipped";
      // 「記憶する」オフの間はAIへ送らない（明示的な意思表示を優先する）。
      if (!isNoteMemorizeEnabled(source)) return "skipped";
      const gate = await readNoteInvalidationSnapshot();
      if (gate.overlay === null || applicableOverlayEntry(gate.overlay, gate.vaultId, sourceId)?.kind === "deleted") return "skipped";
      entry.targetHash = noteContentHash(source.content);
      if (normalizeNoteContent(source.content).trim() === "") return "skipped";
      if (isNoteCaptured(source)) {
        await clearAttempt(sourceId);
        return "already";
      }
      const hash = noteContentHash(source.content);
      const willRecords = await loadProfileWillRecordsStrict();
      let requested = false;
      let result: Awaited<ReturnType<typeof captureNote>>;
      try {
        result = await captureNote(source, {
          provider: options.provider,
          onRequestSent: () => { requested = true; },
          ...(willRecords === null ? { profileWillUnavailable: true as const } : { profileWill: willRecords }),
        });
      } catch (error) {
        const name = (error as Error | undefined)?.name;
        const status = (error as { status?: number } | undefined)?.status ?? 0;
        const noKey = name === "NoUserKeyError" || name === "AiSelectionChangedError" || (name === "CaptureRequestError" && (status === 400 || status === 401 || status === 403));
        await recordAttempt(sourceId, hash, requested, noKey ? "no-key" : "failed");
        return "failed";
      }
      if (result.outcome.kind === "empty" && hasExplicitDateExpression(source.content)) {
        // 日付表現を含むメモ（例：「12月28日は仕事納め」）が候補0件で着地すると、
        // 予定が静かに消え、再試行導線も出ない。正常0件とはせず、未捕捉のまま
        // 手動再試行の対象にする（自動再試行はしない。2026-12-26）。
        await recordAttempt(sourceId, hash, requested, "all-dropped");
        return "failed";
      }
      if (result.outcome.kind === "all-dropped") {
        // 候補は出たが全て検証で落ちた。本文は未捕捉のまま残し、手動再試行の対象にする
        // （正常0件とは区別する。会話Captureの all-dropped と同じ扱い）。
        await recordAttempt(sourceId, hash, requested, "all-dropped");
        return "failed";
      }
      const commit = await withVaultWorldRead(() => commitNoteCaptureResult(source, result.memoryObjects, undefined, { relatedNoteCandidateIds: result.relatedNoteCandidateIds }));
      if (commit.outcome === "already-captured") {
        await clearAttempt(sourceId);
        return "already";
      }
      if (commit.outcome === "source-changed") return "changed";
      if (commit.outcome === "related-invalidated") {
        // 関連候補メモが生成中に編集・削除された：結果全体を着地させず、
        // 手動再試行の対象にする（自動再抽出で費用を増やさない。単位4-5）。
        await recordAttempt(sourceId, hash, requested, "failed");
        return "failed";
      }
      if (commit.outcome !== "committed") return "skipped";
      await clearAttempt(sourceId);
      try {
        options.onCaptured?.(commit.memories);
      } catch {
        // 後処理の失敗で着地済みの Capture を失敗扱いにしない
      }
      return "captured";
    });
  } catch {
    // Vault 境界・保存の失敗。保存済み本文と既存 Memory はそのまま残る。
    const source = await getSource(sourceId).catch(() => undefined);
    if (source && isNoteSource(source) && !isNoteCaptured(source)) {
      await recordAttempt(sourceId, noteContentHash(source.content), false, "failed");
    }
    return "failed";
  }
}

/**
 * 実行中のメモ形成を上限付きで待つ（直近ノート配信、2026-12-20）。
 * 「さっき書き留めるで言ったけど」のような明示言及ターンでは、形成が着地すれば
 * 通常のMemory配送に乗るため、組み立て前に少しだけ待つ。ただし応答を止めない
 * ため上限は必須で、上限を超えたら形成中でも進む（本文抜粋の配信が受け皿になる）。
 * 実行中でなければ即座に返る。失敗・例外は握りつぶして進む。
 */
export async function waitForPendingNoteCaptures(timeoutMs: number): Promise<void> {
  const pending = [...inFlight.values()].flatMap((entry) =>
    entry.followUp ? [entry.promise, entry.followUp.promise] : [entry.promise]
  );
  await waitForPromisesWithTimeout(pending, timeoutMs);
}
