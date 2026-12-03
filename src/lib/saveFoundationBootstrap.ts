/**
 * Save Foundation Bootstrap（新保存基盤 Phase 3-7 req 7、Phase 3-7.1でdone
 * integrity検証を追加）。
 *
 * Production接続直前の統合API。1回の呼び出しで、
 *   identity確認／必要ならlegacy adoption・resume
 *   → Production Bootstrap Migration（resume可能、Phase 3-5/3-6/3-7拡張）
 *   → pending outboxのunified reconcile（Conversation/Memory/Reflection/Source）
 *   → done outboxのintegrity検証（Phase 3-7.1：doneのまま実体が欠落・破損した
 *     recordを自動修復する。詳細は`vaultProjection.ts`の
 *     `reconcileDoneVaultOutboxIntegrity`のdoc comment参照）
 *   → 追加reconcile（migration/reconcile/integrityの間に生じた取りこぼしの
 *     最終確認、有限回）
 * を順に行い、「あるべき状態」へ収束させる。
 *
 * 重要（req 8）：`baselineEstablishedAt`を正常処理のgateとして一切使わない
 * （legacy baselineは既存旧コードの互換情報として残るのみ）。内部で呼ぶ
 * `runProductionBootstrapMigration`／`reconcilePendingVaultOutbox`のいずれも
 * baselineを参照しない（Phase 3-3〜3-6で既に確認済みの性質を、そのまま
 * 引き継ぐだけで成立する）。
 *
 * 重要（req 10）：identity・migration・各recordのreconcileはそれぞれ独立した
 * 呼び出しであり、1件のConversation/Memory/Reflection/Sourceのretryable
 * failure・genuine conflictが、他recordの成功済み状態を巻き戻すことは無い
 * （このファイル自身は何もrollbackしない——各層が既にrecord単位で
 * 独立に完結する設計になっているため、単に順番に呼ぶだけでこの性質を
 * 引き継げる）。
 *
 * 重要（req 16）：この関数を複数回呼んでも同じ状態へ収束する。identity・
 * migration・reconcileはいずれも個別にidempotentであることが既にPhase
 * 3-4/3-5/3-6/3-7のtestで確認済みであり、それらを単純に順次呼ぶだけの
 * このBootstrap自身も、2回目以降は（新しいcanonical更新が無い限り）
 * 実質no-opになる。
 *
 * まだ本番からは呼ばれない（app startup・ChatScreen等には一切接続しない。
 * Phase 3-7はlibrary＋testまで）。
 */
import { getVaultIdentityRecord } from "./db";
import { ensureVaultIdentityForCurrentWorld, type VaultIdentityEnv, type VaultIdentityEnsureResult } from "./vaultIdentityAdoption";
import { runProductionBootstrapMigration, type ProductionMigrationResult } from "./vaultProductionMigration";
import { getDoneIntegrityMarker, setDoneIntegrityMarker } from "./db";
import { doneIntegrityIsDue } from "./vaultStartupState";
import { recordsMissingAtTheirPlace, sharedManagementFilesAreReadable } from "./vaultDoneIntegrityGate";
import { reconcilePendingVaultOutbox, reconcileDoneVaultOutboxIntegrity, reevaluateHeldOutboxOnce, type ReconcileAllRecordTypesResult, type ProjectionEnv } from "./vaultProjection";

// legacy writerと同じ排他区間を使用し、day-fileのread/modify/write競合を防ぐ。
import { withVaultSaveLock } from "./vaultSaveLock";
// Issue #69 修正ラウンド5：タイムアウトした書き込みの残り処理の有無（共通ゲート）。
import { hasAnyDetachedVaultWriteInFlightAnyTab } from "./vault";
// legacy writer（`vault.ts`の`enqueueVaultWrite`）と同じゲート。Recovery Apply自身は
// `runVaultWorldExclusive`（Bootstrapとは別のlock）の下で動くため、`withVaultSaveLock`
// だけではBootstrapとRecovery Applyの同時実行を防げない——journalが`in-progress`の間は
// ここで明示的に拒否し、Registry/History/index/MarkdownをRecoveryと同時に書かない。
import { assertNoPendingRecovery, isRecoveryBlockingNormalWrites } from "./vaultRecoveryJournal";

export interface SaveFoundationBootstrapEnv {
  root: FileSystemDirectoryHandle;
  now?: () => string;
  /** テスト・DI用。既定は`crypto.randomUUID()`（`ensureVaultIdentityForCurrentWorld`に委譲）。 */
  generateVaultId?: () => string;
  /**
   * 指定すると、保存済みの全記録の照合を「ビルドごと・maxAgeMsごとに1回」にする（通常の起動を重くしないため）。保存待ち・保留の処理は毎回行う。
   * 記録の欠け・変更や、共有する管理ファイルの欠けが見つかった起動では期限内でも照合する（vaultDoneIntegrityGate.ts）。指定なしは毎回照合する。
   */
  doneIntegrity?: { build: string; maxAgeMs: number };
}

export interface SaveFoundationBootstrapResult {
  identity: VaultIdentityEnsureResult;
  /**
   * identityが`identified`／`newly-paired`以外（`held`／`unrelated`／`unreadable`）の
   * 場合はnull——req 11：identity conflict／unrelated Vault／読めない状態は
   * Recoveryの領分であり、この状態のままmigration/reconcileを進めて誤った
   * Vaultへ書き込む経路を作らない。
   */
  migration: ProductionMigrationResult | null;
  reconcile: ReconcileAllRecordTypesResult | null;
  /** 比較ルールが変わった後に1回だけ行う、過去のheld outboxの再評価。同じルールversionでは再実行されないためnull。 */
  heldReevaluation: ReconcileAllRecordTypesResult | null;
  /** Phase 3-7.1：done outboxのintegrity検証結果（`reconcileDoneVaultOutboxIntegrity`）。 */
  integrity: ReconcileAllRecordTypesResult | null;
  /** req 9：最終rescan後の追加reconcile（1回だけ。無限loopにしない）。 */
  finalReconcile: ReconcileAllRecordTypesResult | null;
}

export async function runSaveFoundationBootstrap(env: SaveFoundationBootstrapEnv): Promise<SaveFoundationBootstrapResult> {
  return withVaultSaveLock(async () => {
    // 1. Recovery journalが`in-progress`の間は何もしない（1byteも読み書きの判断をしない前に
    //    ここで止める）。呼び出し元（`productionBootstrap.ts`）は他の例外と同様にcatchし、
    //    次回startupでのretryへ委ねる（req 6の「bootstrap失敗でアプリを止めない」を継承）。
    await assertNoPendingRecovery();

    // 2. Vault identity確認。
    // 3. 必要ならlegacy adoption/resume（`ensureVaultIdentityForCurrentWorld`自身が
    //    empty/legacy/identified/indeterminateの分類・safe-to-adopt判定・
    //    候補vaultIdの durable な確定までを行う。Phase 3-4で実装・test済み）。
    const identityEnv: VaultIdentityEnv = { root: env.root, now: env.now, generateVaultId: env.generateVaultId };
    const identity = await ensureVaultIdentityForCurrentWorld(identityEnv);

    if (identity.kind !== "identified" && identity.kind !== "newly-paired") {
      // req 11：Recoveryへ残すもの（identity conflict／unrelated Vault／読めない
      // 状態）。ここでmigration/reconcileを一切実行しない——1byteも書かない。
      return { identity, migration: null, reconcile: null, heldReevaluation: null, integrity: null, finalReconcile: null };
    }

    const vaultIdentityRecord = await getVaultIdentityRecord();
    const projectionEnv: ProjectionEnv = { root: env.root, vaultIdentity: vaultIdentityRecord ?? null, now: env.now };

    // 4. Production migration/resume（req 8：baseline null／derived metadata欠落を
    //    一切blocking conditionにしない。req 9：migration自身の内部rescanで
    //    実行中に増えたcanonical recordを取りこぼさない。Phase 3-5/3-6/3-7で
    //    実装・test済み）。
    const migration = await runProductionBootstrapMigration({ root: env.root, now: env.now });

    // Issue #69 修正ラウンド5（Codex再レビュー[P1]）：タイムアウトした書き込みの
    // 残り処理が残っている間は、reconcile系（5／5b／integrity／7）をすべて見送る。
    // 残り処理は葉ロック（index／History／Registry）を保持したまま裏で続いている
    // ことがあり、保存ロックを握ったまま reconcile がそのロックを待つと、起動処理
    // 自身が止まるだけでなく後続の保存も止まりうる。葉ロックの取得待ち自体にも
    // 上限はあるが（`requestBoundedVaultLock`）、残り処理があると分かっている間は
    // 駆動しないのが最も穏当である。migrationは葉ロックを取らないため通常どおり
    // 実行済み。見送った分はentryがpendingのまま残り、次回起動で収束する。
    const detachedWriteInFlight = await hasAnyDetachedVaultWriteInFlightAnyTab();

    // 5. pending outboxのreconcile（Conversation/Memory/Reflection/Source全種別。
    //    1件のheld/conflictが他recordの処理を止めない。req 10）。
    const reconcile = detachedWriteInFlight ? null : await reconcilePendingVaultOutbox(projectionEnv);

    // 5b. 比較ルールが変わった場合だけ、過去のルールでheldになったentryを1回再評価する（同じルールversionでは二度と行わない）。
    const heldReevaluation = detachedWriteInFlight ? null : await reevaluateHeldOutboxOnce(projectionEnv);

    // Phase 3-7.1：done outboxのintegrity検証。「doneだから見ない」は禁止
    // （Phase 3-7.1 req 4）——`status`に関わらず、done entry全件についても
    // 実際にVault実体（Markdown・Registry・History・index）が今なお整合している
    // ことを、既存のreconcile*OutboxEntry関数を再利用してそのつど確認する。
    // 実体が既に正しいrecordは、各stepの既存no-op検出により1byteも書き込まれない
    // （Phase 3-7.1 req 3-F）。
    const now = (env.now ?? (() => new Date().toISOString()))();
    const verifyDone = !detachedWriteInFlight && (!env.doneIntegrity || doneIntegrityIsDue(await getDoneIntegrityMarker(), env.doneIntegrity.build, now, env.doneIntegrity.maxAgeMs, recordsMissingAtTheirPlace(migration)) || !(await sharedManagementFilesAreReadable(env.root)));
    const integrity = verifyDone ? await reconcileDoneVaultOutboxIntegrity(projectionEnv) : null;
    if (env.doneIntegrity && integrity && integrity.failed === 0 && integrity.pending === 0) {
      // 覚えるのは照合の後にまだ足りない数（戻した記録は数えない）。次の起動で同じ数が別の記録で足りなくなっても見逃さない。足りない記録があったときだけ走査し直す
      const missing = recordsMissingAtTheirPlace(migration);
      const remaining = missing === 0 ? 0 : recordsMissingAtTheirPlace(await runProductionBootstrapMigration({ root: env.root, now: env.now }));
      await setDoneIntegrityMarker({ build: env.doneIntegrity.build, at: now, missing: remaining });
    }

    // 6. final rescanはmigration自身の内部rescanで既に完結している。
    // 7. 必要なら追加outbox reconcile：migrationの最終rescan・reconcile・
    //    done integrity検証の間に生じうる取りこぼし（例：一時I/Oエラーからの
    //    retry対象、integrity検証がRegistry等の欠落を検出しつつも一時的な書込
    //    エラーでpendingへ落ちたrecord）を、もう一度だけ確認する。無限loopに
    //    しない（req 9）——ここでの追加はたかだか1回。それでも収束しない分は
    //    pendingのまま次回のBootstrap呼び出し（＝次回startup）へ委ねる。
    const finalReconcile = detachedWriteInFlight ? null : await reconcilePendingVaultOutbox(projectionEnv);

    // 8. summary返却。
    return { identity, migration, reconcile, heldReevaluation, integrity, finalReconcile };
  });
}

/**
 * Issue #69対応：起動時Bootstrapだけでなく、セッション中のflush地点でも
 * pending outboxのreconcileを駆動する。従来、`reconcilePendingVaultOutbox`の
 * 呼び出しは起動時（`runSaveFoundationBootstrap`）の1回だけで、台帳だけが
 * legacy writerで同期済みになったentryが次回起動までpendingのまま残った
 * （Settingsの「保存待ち」が会話のたびに残る症状）。
 *
 * 安全条件（いずれか欠ければ何もせずnullを返す——書き込みは一切しない）：
 * - Recovery journalが通常書き込みをブロックしていない
 * - IndexedDBにvault identityのペアリング記録がある
 * - Vault上の`.tsumugi/vault-identity.json`が読め、そのvaultIdが記録と一致する
 *   （identity不一致のままreconcileすると、全pending entryが
 *   `vault-identity-mismatch`でheldへ倒れてしまうため、事前確認が必須）
 * - タイムアウトした書き込みの残り処理が残っていない（修正ラウンド5）：
 *   残り処理は葉ロックを保持したまま裏で続いていることがあり、保存ロックを
 *   握ったままreconcileがそのロックを待つと、セッション中の後続保存が
 *   すべて止まりうるため、残り処理がある間は駆動を見送る（Codex再レビュー
 *   [P1]。entryはpendingのまま残り、次の駆動で収束する）
 * 実行はBootstrapと同じく`withVaultSaveLock`の中で行い、内部でも
 * `assertNoPendingRecovery`で二重に確認する。reconcile自体は実体を
 * read/compareしてから結論するため、台帳だけ進んだentryはdoneに、
 * 実体が伴わないentryはpending/heldのままになる（Invariant 3）。
 * 想定外の例外は呼び出し元（`productionBootstrap.ts`のwrapper）が受ける。
 */
export async function reconcilePendingOutboxInSession(root: FileSystemDirectoryHandle, shouldStop?: () => boolean): Promise<ReconcileAllRecordTypesResult | null> {
  if (await isRecoveryBlockingNormalWrites()) return null;
  const vaultIdentityRecord = await getVaultIdentityRecord();
  if (!vaultIdentityRecord) return null;
  const onDiskVaultId = await readOnDiskVaultId(root);
  if (onDiskVaultId === null || onDiskVaultId !== vaultIdentityRecord.vaultId) return null;
  return withVaultSaveLock(async () => {
    await assertNoPendingRecovery();
    // 保存ロックを取った後に確認する：残り処理は保存ロック保持下でしか生まれない
    // ため、この時点で見えた残り処理が駆動中に増えることはない（自タブ）。
    if (await hasAnyDetachedVaultWriteInFlightAnyTab()) return null;
    return reconcilePendingVaultOutbox({ root, vaultIdentity: vaultIdentityRecord, shouldStop });
  });
}

/** Vault上の`.tsumugi/vault-identity.json`からvaultIdを読む（読めない・壊れている場合はnull）。 */
async function readOnDiskVaultId(root: FileSystemDirectoryHandle): Promise<string | null> {
  try {
    const tsumugiDir = await root.getDirectoryHandle(".tsumugi");
    const fileHandle = await tsumugiDir.getFileHandle("vault-identity.json");
    const text = await (await fileHandle.getFile()).text();
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null) return null;
    const vaultId = (parsed as { vaultId?: unknown }).vaultId;
    return typeof vaultId === "string" && vaultId.length > 0 ? vaultId : null;
  } catch {
    return null;
  }
}
