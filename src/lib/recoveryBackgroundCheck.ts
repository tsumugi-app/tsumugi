/**
 * 保存先の整合性の背景確認（READ ONLY）：アプリのビルド × 保存先の世界（Vault identity、無ければorigin固有のworld key）ごとに確認する。
 * Settingsを開くことや毎回の起動とは結びつけない。保存するのは確定した走査の結果（`{build, clean}`）だけ：
 *   - 同じビルド・同じVaultで「正常」と確定していれば、再起動しても全走査を繰り返さない。
 *   - 「異常」が記録されていても、次の起動で必ず確認し直す（以前の異常判定を、そのビルドの間ずっと出し続けない）。
 *   - 保存処理と重なった走査（unsettled）・保存待ちだけの走査（saving）は記録しない（途中の状態を確定した異常にしない）。
 * 確認できなかった場合（plan作成失敗）は何も保存せず、「最新」とも「異常」とも断定しない。
 * 判定は`vaultConsistency.ts`（rawなRecovery plan＋保存の進行状況）。修復ロジックは一切呼ばない。
 */
import { getHeldVaultOutboxEntries, getRecoveryCheckMarker, getRecoveryCheckWorldKey, setRecoveryCheckMarker, type RecoveryCheckMarker } from "./db";
import { applyRetryableEscalation, type ConsistencyReport } from "./vaultConsistency";
import { isNoteWriteBackHeldReason } from "./noteInvalidation";

/** アプリのビルド識別子（Vercelのcommit SHAを`next.config.ts`で埋め込む。無ければ"dev"）。 */
export const APP_BUILD_ID: string = process.env.NEXT_PUBLIC_APP_BUILD ?? "dev";

/** 配信中のビルドと違うコードが動いているか（開きっぱなしのタブ等）。確かめられないとき（null）と開発用ビルド（"dev"）は、古いとは言わない。 */
export const isAppOutdated = (deployed: string | null, running: string = APP_BUILD_ID): boolean => !!deployed && deployed !== "dev" && deployed !== running;

/**
 * 判定に使うplanの形。必ずrawなplan（`planRecoveryApply`。archiveで除外したplanは使わない）を渡す。
 * archiveは修復前の安全な退避であり、「解決済み」ではない。
 */
export interface RecoveryPlanLike {
  heldCount: number;
  recoverableCount: number;
  ops: readonly unknown[];
  plan: { scanCompleted: boolean; issues: readonly unknown[] };
}
export interface RecoveryBackgroundDeps<P> {
  build: string;
  /** identityに依存しない確認の鍵（identityがあればvaultId、無ければorigin固有のworld key）。 */
  worldKey(): Promise<string>;
  readMarker(worldKey: string): Promise<RecoveryCheckMarker | undefined>;
  writeMarker(worldKey: string, marker: RecoveryCheckMarker): Promise<void>;
  hasHeldSaves?(): Promise<boolean>;
  /** 整合性確認（READ ONLY・全走査。`runConsistencyCheck`）。 */
  check(): Promise<{ report: ConsistencyReport; plan: P }>;
}
export type RecoveryBackgroundResult<P> =
  /** このビルド・このVaultでは正常と確定済み（走査しない） */
  | { kind: "skipped" }
  | { kind: "checked"; report: ConsistencyReport; plan: P }
  | { kind: "failed" };

/**
 * 「正常」と言ってよいのは、走査が完了し、読取問題が無く、保留も復旧対象も無いときだけ。
 * 一つでも欠ければ正常ではない（隠さず、異常として扱う）。
 */
export const isRecoveryClean = (plan: RecoveryPlanLike): boolean =>
  plan.plan.scanCompleted && plan.plan.issues.length === 0 && plan.heldCount === 0 && plan.ops.length === 0;
export const hasRecoveryAnomaly = (plan: RecoveryPlanLike): boolean => !isRecoveryClean(plan);

/** 確定した結果だけを記録する：正常（clean）か、保存待ち以外の不整合（attention）。 */
export const reportIsRecordable = (report: ConsistencyReport): boolean => report.state === "clean" || report.state === "attention";

/**
 * 走査せずに「正常と確定済み」と言えるか（`runBackgroundRecoveryCheck`のskip条件と同一）。
 * 起動時bootstrap（全ファイル読み）が終わる前でも、同じビルド・同じVaultで正常と
 * 確定済みで保留保存も無ければ、設定画面の「最新の状態です」をbootstrap完了まで
 * 待たせないための早期判定。bootstrap後の通常確認は従来どおり必ず走り、保留が
 * 生じていれば走査して表示を覆す。判定できなければfalse（安全側）。
 */
export async function hasConfirmedCleanMarker<P>(deps: RecoveryBackgroundDeps<P>): Promise<boolean> {
  try {
    const worldKey = await deps.worldKey();
    const marker = await deps.readMarker(worldKey);
    return !!marker && marker.build === deps.build && marker.clean && !(await deps.hasHeldSaves?.());
  } catch {
    return false;
  }
}

export async function runBackgroundRecoveryCheck<P>(deps: RecoveryBackgroundDeps<P>, force = false): Promise<RecoveryBackgroundResult<P>> {
  try {
    const worldKey = await deps.worldKey();
    const marker = await deps.readMarker(worldKey);
    // 手動の確認と、正常の記録の後に保留になった保存があるときは、記録を信じず確かめる
    if (!force && marker && marker.build === deps.build && marker.clean && !(await deps.hasHeldSaves?.())) return { kind: "skipped" };
    const { report, plan } = await deps.check();
    // retryable の繰り返し上限（設計 §3.8）：確定した確認だけを marker の回数で数え、
    // 上限まで繰り返したものは「今は自動で直せない記録」へ移して表示・記録する。
    // 保存待ち・未確定（一時状態）は数えず、回数も消さない。
    const { report: escalated, counts } = applyRetryableEscalation(report, marker?.retryable ?? {});
    if (reportIsRecordable(report)) {
      await deps.writeMarker(worldKey, {
        build: deps.build, clean: escalated.state === "clean",
        ...(Object.keys(counts).length ? { retryable: counts } : {}),
      });
    }
    return { kind: "checked", report: escalated, plan };
  } catch {
    return { kind: "failed" };
  }
}

/**
 * 記録済みの「正常」を信じずに確認し直すべき保留か。利用停止・未確認の
 * メモ由来Memoryは通常の待ちなので含めない。削除overlay下のメモ本文は
 * 利用者の選択待ちなので含める（含めないと、overlay記録前に「正常」が
 * 記録されていた場合に競合セクションへ永遠に到達できない）。
 */
export const heldSaveNeedsRecheck = (e: { heldReason: string | null; recordType: string }): boolean =>
  !isNoteWriteBackHeldReason(e.heldReason)
  || (e.heldReason === "source-deleted-overlay" && e.recordType === "source");

/** 本番の依存（IndexedDBの設定領域・Vault identity）。 */
export const productionRecoveryBackgroundDeps = <P>(check: () => Promise<{ report: ConsistencyReport; plan: P }>, build: string = APP_BUILD_ID): RecoveryBackgroundDeps<P> => ({
  build,
  worldKey: getRecoveryCheckWorldKey,
  readMarker: getRecoveryCheckMarker,
  writeMarker: setRecoveryCheckMarker,
  hasHeldSaves: async () => (await getHeldVaultOutboxEntries()).some(heldSaveNeedsRecheck),
  check,
});

/** 修復後などに、確定した確認の結果を記録する（保存待ち・未確定の結果は記録しない）。retryable の回数はここでは数えず、既存の回数を消さない。 */
export async function recordRecoveryCheck(report: ConsistencyReport, build: string = APP_BUILD_ID): Promise<void> {
  if (!reportIsRecordable(report)) return;
  const worldKey = await getRecoveryCheckWorldKey();
  const previous = await getRecoveryCheckMarker(worldKey);
  await setRecoveryCheckMarker(worldKey, {
    build, clean: report.state === "clean",
    ...(report.state !== "clean" && previous?.retryable ? { retryable: previous.retryable } : {}),
  });
}
