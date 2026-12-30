/** Bootstrapとlegacy writerのread/compare/write全区間を直列化する。
 * world lockの内側、Registry/History lockの外側で取得し、再入しない。
 * Web Locksは別タブも保護する。非対応環境では同一JS実行環境だけを保護する。
 */
import { isWipePending, WipeInProgressError } from "./wipeState";

const LOCK_NAME = "tsumugi-save-foundation-bootstrap";
let tail: Promise<unknown> = Promise.resolve();
export async function withVaultSaveLock<T>(operation: () => Promise<T>): Promise<T> {
  // 全削除markerの実行時点再確認を保存ロックの共通入口に寄せる（第1段階統合）：
  // キュー待ち・投影駆動・人物/will/ルール同期・確定系など、保存ロックを通る
  // 書き手は、marker確定後に順番が来ても着地しない。全削除自体はこのロックを通らない。
  const guarded = async (): Promise<T> => {
    if (isWipePending()) throw new WipeInProgressError();
    return operation();
  };
  if (typeof navigator !== "undefined" && navigator.locks) {
    return navigator.locks.request(LOCK_NAME, guarded);
  }
  const result = tail.then(guarded);
  tail = result.catch(() => undefined);
  return result;
}

// ---------------------------------------------------------------------------
// 葉ロック（index／History／Registry／day-file等、区間内で他のロックを取らない
// 最下層のロック）の取得待ち上限（Issue #69 修正ラウンド5）
// ---------------------------------------------------------------------------

/**
 * 葉ロックの取得「待ち」にだけ掛ける上限（ミリ秒）。保持時間には掛けない。
 *
 * 値の根拠：書き込みキューのタイムアウト（`VAULT_WRITE_TIMEOUT_MS`、vault.ts）と
 * 同じ120秒。「保存系のどの待ちも、書き込みタイムアウトを超えて続くことはない」
 * という1つの規則にそろえ、新しい時間定数は増やさない。
 *
 * なぜ必要か（Codex再レビュー[P1]、PR #75 head 50150ab5）：タイムアウトした
 * 書き込みの残り処理は、葉ロックを保持したまま裏で続きうる。その間に保存ロックを
 * 握ったreconcileが同じ葉ロックを取りに行くと、取得待ちは無制限であり、
 * `shouldStop`でも割り込めないため、そのセッションの後続保存がすべて止まる。
 * 取得待ちに上限を設ければ、待つ側は失敗として諦めて戻る（何も書いていないため
 * 再試行可能）——「一部の停止が保存系全体を止めない」原則の、ロック層での担保。
 * 上限の対象はreconcileに限らず、葉ロックを待つすべての経路である（将来の
 * 消費者も含めて構造的に閉じる）。
 */
export const VAULT_LOCK_WAIT_TIMEOUT_MS = 120_000;

let vaultLockWaitTimeoutMs = VAULT_LOCK_WAIT_TIMEOUT_MS;

/** テスト専用：葉ロック取得待ちの上限を差し替える（nullで既定値に戻す）。 */
export function __setVaultLockWaitTimeoutMsForTests(ms: number | null): void {
  vaultLockWaitTimeoutMs = ms ?? VAULT_LOCK_WAIT_TIMEOUT_MS;
}

/** 葉ロックの取得待ちが上限を超えたことを表す。呼び出し元は通常の失敗として扱う（何も書かれていないため再試行可能）。 */
export class VaultLockWaitTimeoutError extends Error {
  constructor(lockName: string, timeoutMs: number) {
    super(`vault lock wait timed out after ${timeoutMs}ms (lock=${lockName})`);
    this.name = "VaultLockWaitTimeoutError";
  }
}

/**
 * 葉ロックを、取得待ち上限つきで要求する。Web Locksが使えない環境では
 * そのまま実行する（従来の各葉ロックのフォールバックと同じ）。
 *
 * 放棄の扱い：待ちが上限を超えた場合、呼び出し元へは
 * `VaultLockWaitTimeoutError`を返して即座に戻る。ただしWeb Lockの取得要求
 * 自体は取り消せないため、要求はキューに残り続ける。後から順番が来た場合は
 * 中身を実行せず即座に解放する（放棄済みの処理が遅れて走ることはない）。
 * 保持側の処理は妨げない：上限はあくまで「待つ側」のものであり、保持中の
 * 処理を中断・巻き戻しするものではない。
 */
export async function requestBoundedVaultLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
  if (typeof navigator === "undefined" || !navigator.locks || typeof navigator.locks.request !== "function") return fn();
  let abandoned = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waitTimeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      abandoned = true;
      reject(new VaultLockWaitTimeoutError(name, vaultLockWaitTimeoutMs));
    }, vaultLockWaitTimeoutMs);
  });
  const acquisition = navigator.locks.request(name, async () => {
    // 取得できた時点で「待ち」は終わっているため、上限のタイマーは止める
    // （保持時間には上限を掛けない）。
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    // 待ちが上限を超えて放棄済みの場合は、中身を実行せず即座に解放する。
    if (abandoned) return undefined as unknown as T;
    return fn();
  });
  // 放棄後に遅れて失敗しても未処理rejectionにしない。
  void acquisition.catch(() => undefined);
  try {
    return await Promise.race([acquisition, waitTimeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
