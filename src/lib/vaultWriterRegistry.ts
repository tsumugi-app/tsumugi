/**
 * 保存先（Vault）への書き手の全列挙レジストリ（保存先警告 単位5・案M、2026-12-28）。
 *
 * 目的：新しい状態・意思（例：「この記録の保存をやめる」）を足すとき、それを尊重すべき
 * 経路の列挙漏れがレビューラウンドとして繰り返し発生した構造（調査報告書 RC1）を断つ。
 * ここに全書き手を宣言し、maintenance boundary テストが
 *   (1) 低レベル書き込み primitive を使うファイルの集合がこの表と一致すること
 *   (2) 自動書き手が実行時点ガードを通ること
 *   (3) 全テストファイルがいずれかのスイートに属すること（orphan 検査）
 * を強制する。新しい書き手を足すときは、まずこの表へ分類してから実装すること。
 *
 * 共通原則（保存断念）：本人が「この記録の保存をやめて、警告を消す」を選んだ版は、
 * 自動の書き手（kind: "automatic-record"）が実行時点で書かない。判定は db.ts の
 * isSaveGivenUp（marker は outbox id -> 版）。呼び出し側の事前確認は件数・効率のためであり、
 * 安全性の根拠にしない。明示操作（explicit-*）は一律に止めない：操作の意味が異なるためで、
 * 各行の givenUp 欄に扱いを明記する。印は明示操作では消えない（自動保存の再開ではない）。
 * 再開は、記録の新しい版／「保存をやり直す」／競合解消の「保存を再開する」だけである。
 * 版判定（第1段階統合）：旧経路は実行時点で snapshot版＝canonical版の場合のみ書く
 * （古い・新しい・不在はいずれも正常な処理中止。shadow dry-runのみ対象外、明示1回限りも
 * 版不一致では止める）。投影結果は entry版＝canonical版のみ確定（不在はheld記録のみ）。
 * 台帳は通常前進が単調（advanceVaultSyncState）、明示再基準化は別入口（setVaultSyncState）。
 * 台帳の順序判定できない不正値は通常前進で上書きせず、flush は書き直しを繰り返さず
 * needs-resync 保留として止める（回復は明示再基準化）。
 * 全削除markerはキュー実行時点・投影書き込み時点・直接書き手共通ゲートで再確認する。
 * markerが読み取り不能な環境は「なし」と扱わず、状態不明として共通ガードで止める。
 * 意思marker破損は不在と区別し、自動書き手は止まる（出口は内容確認のうえでの明示削除）。
 */

export type VaultWriterKind =
  /** 自動の通常保存・投影・再キュー等。本人の意思表示（削除・保存断念・メモ保留）を実行時点で尊重する */
  | "automatic-record"
  /** 本人がその記録を選んだ1回限りの明示書き込み。保存断念の印では止めないが、印も消さない */
  | "explicit-one-time"
  /** 本人の明示的な再開操作。印を消してから自動保存へ戻す */
  | "explicit-resume"
  /** 本人が内容を見て確認した計画の適用（復旧・競合解消・整理）。計画の版照合が意思確認 */
  | "explicit-plan"
  /** 削除・痕跡整理。保存断念の対象ではなく、出口として常に到達可能でなければならない */
  | "deletion"
  /** 管理情報・骨組み・identity 等、記録本文を書かない */
  | "management-only"
  /** 新規ファイルの作成のみ（既存を上書きしない） */
  | "create-new-only"
  /** 空の状態への全体置き換え（控えから戻す）。印も含めて控えの状態がそのまま戻る */
  | "wholesale-replace"
  /** 保存先から端末への取り込み（resync / light-check）。保存先の記録本文は書かない */
  | "import-from-vault"
  /** 保守系の明示操作（計画・allowlist 付き）。自動保存の意思表示は尊重する */
  | "maintenance"
  /** 診断専用（probe 等）。記録本文には触れない */
  | "diagnostic";

export interface VaultWriterEntry {
  /** 安定した識別子 */
  id: string;
  /** 主な実装ファイル（src からの相対パス） */
  file: string;
  /** 入口となる関数・経路 */
  entries: string[];
  kind: VaultWriterKind;
  /** 低レベル primitive（writeFileInDir / writeFileHandleContent / createWritable / removeEntry）を直接使うか */
  lowLevel: boolean;
  /** 本人意思の確認地点 */
  intent: string;
  /** 対象版の確認 */
  version: string;
  /** ロック／キュー */
  lock: string;
  /** 「保存をやめた版」への扱い */
  givenUp: string;
  /** 競合・外部編集の検出（無言で上書きしない根拠） */
  conflict: string;
  /** 書き込み後の読み戻し検証 */
  readback: string;
  /** 成功・失敗・保留の確定方法（未反映を反映済みと扱わない根拠） */
  outcome: string;
  /** 中断後の回復可能性（再起動・再実行でどう収束するか） */
  recovery: string;
  /** 実行中・キュー待機中・タイムアウト後の残り処理（detached tail）と別タブへの扱い */
  tail: string;
}

export const VAULT_WRITER_REGISTRY: readonly VaultWriterEntry[] = [
  // ---- 自動の記録書き手（実行時点ガード必須） ----
  {
    id: "legacy-record-writers", file: "lib/vault.ts",
    entries: ["writeConversationMarkdown", "writeMemoryObjectMarkdown", "writeSourceMarkdown", "flushPendingToVault"],
    kind: "automatic-record", lowLevel: true,
    intent: "キュー実行時点（保存ロック内）で tombstone・メモ保留・保存断念を確認（assertSaveNotGivenUp）",
    version: "実行時点で snapshot版＝canonical版の場合のみ書く（assertSnapshotIsCanonical）。古い・新しい（再基準化後）・canonical不在はいずれも正常な処理中止で書かない。shadow dry-runのみ対象外",
    lock: "enqueueVaultWrite（タブ内直列）→ 保存ロック → 葉ロック",
    givenUp: "実行時点で VaultSaveGivenUpError を投げて書かない。flush は失敗・保留に数えず台帳も進めない",
    conflict: "Registry 検証で外部編集・移動を保留（needs-resync）。古い版 snapshot は実行時点の canonical 版照合（assertSnapshotIsCanonical）で拒否。管理ファイル（index／History月／history-meta）の RMW は strict 読み（F2）：破損・形状不正・0バイトを空として書き戻さず拒否する",
    readback: "primitive（writeFileInDir/writeFileHandleContent）が読み戻して全バイト照合し、不一致は例外",
    outcome: "成功時のみ台帳を単調前進させる（advanceVaultSyncState）。失敗・保留・保存断念・版不一致中止は台帳を進めず、flush は失敗／保留／中止を区別し、中止後の未反映は supersededUnreflectedCount に別計上する（切替安全判定・再駆動専用）。管理ファイルの決定的破損（strict 拒否）は flush では失敗として数え台帳を進めない：flush 内で繰り返し再試行はせず、次回 flush の起動時に1回だけ再試行される。出口は要確認表示からの特定・削除・修復であり、投影経路では同じ破損が held（*-unreadable）として表面化する",
    recovery: "台帳が進んでいない版は次回 flush・投影が再試行する。部分着地は読み戻し失敗として表面化する",
    tail: "同一対象（通常 Memory は day-file）の残り処理と Recovery 残り処理を fence 含め待ってから実行（別タブ含む）。キュー実行時点で全削除markerも再確認する。自件がタイムアウトしたら残り処理として登録され、台帳は進まない",
  },
  {
    id: "projection", file: "lib/vaultProjection.ts",
    entries: ["reconcileConversationOutboxEntry", "reconcileMemoryOutboxEntry", "reconcileReflectionOutboxEntry", "reconcileSourceOutboxEntry", "reconcilePendingVaultOutbox", "reconcileHeldVaultOutbox", "reconcileDoneVaultOutboxIntegrity"],
    kind: "automatic-record", lowLevel: true,
    intent: "entry 実行時点で保存断念・メモ保留・tombstone（Source）を確認（saveGivenUpOutcome）",
    version: "結果確定は entry版＝canonical版のみ（putProjectionOutcome、保存断念ガード合流）。canonical不在は held（canonical-record-missing）記録のみ。entry前進は台帳＋実ファイル完全一致の証明がある場合のみ",
    lock: "駆動側が保存ロック保持（bootstrap / session / 接続時 / 自動修復 settle）",
    givenUp: "done として返し、ファイル・台帳・outcome を書かない",
    conflict: "canonical と実ファイルの比較で conflict は保留。版不一致は台帳＋実ファイル完全一致の証明がある場合のみ前進。管理ファイルの決定的破損（parse不能・形状不正・0バイト）は事前確認と書き手で同じ形状判定を共有し held（index/history/history-meta-unreadable）に分類する（retryable へ再分類しない）。一時的な読み取り失敗の可能性があるものだけ pending 再試行",
    readback: "各 step の書き込みは primitive の読み戻し＋最終検証（finalVerify）を通る",
    outcome: "entry の done／pending／held で確定。古い結果は捨てられ新しいpendingが残る（attemptは増やさない）。done は検証を通った場合だけ",
    recovery: "entry が pending／held に残り、次回駆動で canonical から再収束する",
    tail: "残り処理がある entry は書かず pending に残す（別タブ分も fence で判定）。書き込み時点で全削除markerも再確認する。自件の書き込みもタイムアウト＋残り処理登録つき",
  },
  {
    id: "bootstrap-session-drive", file: "lib/saveFoundationBootstrap.ts",
    entries: ["runSaveFoundationBootstrap", "reconcilePendingOutboxInSession"],
    kind: "automatic-record", lowLevel: false,
    intent: "投影任せ（投影の実行時点ガードが最終判定）",
    version: "投影任せ",
    lock: "保存ロック全体",
    givenUp: "投影ガードで止まる。done 整合性は事前にも除外する（効率のため）",
    conflict: "投影任せ",
    readback: "投影任せ",
    outcome: "投影の entry 確定任せ。駆動の完了を全件反映済みと扱わない",
    recovery: "次回起動・セッション駆動で再収束",
    tail: "残り処理がある間は駆動自体を見送る場合がある（投影側の判定が最終）",
  },
  {
    id: "connect-projection", file: "lib/connect.ts",
    entries: ["connectMemory"],
    kind: "automatic-record", lowLevel: false,
    intent: "リンク付けは本人の操作だが、書き出しは投影任せ",
    version: "リンク付けで新しい版になるため通常は印と一致しない",
    lock: "保存ロック内で reconcile",
    givenUp: "投影ガードで止まる",
    conflict: "投影任せ",
    readback: "投影任せ",
    outcome: "投影の entry 確定任せ",
    recovery: "次回駆動で再収束",
    tail: "保存ロック内の reconcile は投影の残り処理判定に従う",
  },
  {
    id: "requeue", file: "lib/db.ts",
    entries: ["requeueRecordForVault"],
    kind: "automatic-record", lowLevel: false,
    intent: "同一 tx 内で tombstone・メモ保留・保存断念を確認",
    version: "確認した版（expectedUpdatedAt）と一致する場合のみ",
    lock: "IndexedDB transaction（保存ロック外だが tx 内判定で原子的に止まる）",
    givenUp: "\"save-given-up\" を返し、保存待ちへ戻さない。explicitResume のときだけ印を消して再開する",
    conflict: "同一 tx 内で版・tombstone・保留・保存断念を照合し、変わっていれば戻さない",
    readback: "対象外（ファイルは書かない）",
    outcome: "戻り値（queued／save-given-up 等）で確定。保存待ちへ戻すだけで反映済みとは扱わない",
    recovery: "pending entry を投影が再駆動する",
    tail: "保存ロック外だが tx 内判定で原子的に止まる。実書き込み側の残り処理判定は投影が持つ",
  },
  {
    id: "auto-repair", file: "lib/vaultAutoRepairRun.ts",
    entries: ["runProductionVaultAutoRepair", "settleRequeuedSaves"],
    kind: "automatic-record", lowLevel: false,
    intent: "対象検査と applyRecovery 直前で保存断念を確認。再キュー・settle は各ガード任せ",
    version: "バックアップに入っている版と一致する場合のみ",
    lock: "world 排他（apply / requeue）＋保存ロック（settle）",
    givenUp: "\"save-given-up\" として対象から外す。自動修復では復活させない",
    conflict: "バックアップの版と一致する場合のみ対象。保存断念は対象検査と apply 直前で除外",
    readback: "復旧適用（applyRecovery）の読み戻しに従う",
    outcome: "対象検査の blocked 理由で確定し、直せないものを直ったと扱わない",
    recovery: "次回実行で再検査。settle は投影・再キュー経由",
    tail: "settle は保存ロック下。復旧適用は残り処理ゲートで開始を拒否する",
  },
  {
    id: "people-will-rules-sync", file: "lib/personAliasDevice.ts",
    entries: ["syncPeopleOnStartup"],
    kind: "automatic-record", lowLevel: true,
    intent: "本人が確認済みの人物情報の同期。記録本文ではない",
    version: "端末/Vault 両側のマージ判定は store 層",
    lock: "保存ロック",
    givenUp: "対象外（outbox の記録ではない）。同じ形が profileWillDevice / preferenceRulesDevice にもある",
    conflict: "store 層のマージ判定。記録本文の競合とは別系統",
    readback: "primitive（writeFileInDir/writeFileHandleContent）が読み戻して全バイト照合し、不一致は例外",
    outcome: "同期結果として確定。失敗は次回起動同期へ残る",
    recovery: "次回起動時の同期で再収束",
    tail: "保存ロックで別タブと直列。キュー対象ではなく他に書き手が無いため残り処理に巻き戻されない",
  },
  {
    id: "profile-will-sync", file: "lib/profileWillDevice.ts",
    entries: ["syncProfileWillOnStartup"],
    kind: "automatic-record", lowLevel: true,
    intent: "本人の意思記録そのものの同期",
    version: "store 層のマージ判定",
    lock: "保存ロック",
    givenUp: "対象外（意思記録自体であり、保存断念の印の対象ではない）",
    conflict: "store 層のマージ判定",
    readback: "primitive（writeFileInDir/writeFileHandleContent）が読み戻して全バイト照合し、不一致は例外",
    outcome: "同期結果として確定",
    recovery: "次回起動時の同期で再収束",
    tail: "保存ロックで直列。他に書き手が無い",
  },
  {
    id: "preference-rules-sync", file: "lib/preferenceRulesDevice.ts",
    entries: ["syncPreferenceRulesOnStartup"],
    kind: "automatic-record", lowLevel: true,
    intent: "本人が設定した希望ルールの同期",
    version: "store 層のマージ判定",
    lock: "保存ロック",
    givenUp: "対象外（outbox の記録ではない）",
    conflict: "store 層のマージ判定",
    readback: "primitive（writeFileInDir/writeFileHandleContent）が読み戻して全バイト照合し、不一致は例外",
    outcome: "同期結果として確定",
    recovery: "次回起動時の同期で再収束",
    tail: "保存ロックで直列。他に書き手が無い",
  },

  // ---- 本人の明示操作（意味が異なるため一律に止めない） ----
  {
    id: "append-local", file: "lib/vaultAppendLocal.ts",
    entries: ["appendLocalRecordsToVault"],
    kind: "explicit-one-time", lowLevel: false,
    intent: "本人が記録を選んで追加を確認した操作（userConfirmedWrite）",
    version: "選択時に見た版と実行時の版が一致する場合のみ",
    lock: "world 排他（呼び出し元）＋書き込みキュー",
    givenUp: "選んだ版は1回書く。印は残るため、その版の自動保存は再開しない",
    conflict: "選択時に見た版と実行時の版が一致する場合のみ。既存ファイルは上書きせず拒否。古い版は旧経路の canonical 照合でも止まる",
    readback: "primitive（writeFileInDir/writeFileHandleContent）が読み戻して全バイト照合し、不一致は例外",
    outcome: "記録ごとの outcome（written 等）で確定。台帳は通常書き込みと同じ順序でのみ進む",
    recovery: "同じ内容の残骸は再実行で完了できる（adopt 対象の同一内容許容）",
    tail: "world 排他＋書き込みキュー経由で同一対象の残り処理を待つ",
  },
  {
    id: "conflict-resolution", file: "lib/vaultConflictResolution.ts",
    entries: ["resolveConflict", "resolveNoteDeletedConflict"],
    kind: "explicit-plan", lowLevel: true,
    intent: "本人が両版を見て選んだ選択肢の適用。「保存を再開する」は explicit-resume",
    version: "見た snapshot と実行時の再検査が一致する場合のみ。compare-before-write＋読み戻し",
    lock: "world 排他＋保存ロック＋残り処理ゲート",
    givenUp: "選んだ版の適用は止めない（印は残る）。「保存を再開する」だけが印を消す",
    conflict: "見た snapshot と実行時の再検査が一致する場合のみ。compare-before-write",
    readback: "適用後に読み戻して照合",
    outcome: "計画の適用結果として確定。失敗は成功と扱わず、再確認・再実行へ戻る",
    recovery: "journal／計画の再検証で再開または再確認。中断を成功と扱わない",
    tail: "共通ゲート（assertNoDetachedVaultWriteInFlight）で残り処理がある間は開始を拒否（待たない）。別タブの残り処理も fence で見え、全削除markerも同じゲートで再確認する",
  },
  {
    id: "recovery-apply", file: "lib/vaultRecoveryApply.ts",
    entries: ["applyRecovery"],
    kind: "explicit-plan", lowLevel: true,
    intent: "本人が確認した復旧計画（confirmedIds）または自動修復経由（自動修復側で断念を除外）",
    version: "journal＋world 照合＋compare-and-set",
    lock: "world 排他＋回復キュー（sequence key \"recovery\"）",
    givenUp: "明示確認した計画は止めない。自動修復経由は vaultAutoRepairRun が事前に除外する",
    conflict: "journal＋world 照合＋compare-and-set",
    readback: "適用手順ごとの読み戻し検証",
    outcome: "journal の完了で確定。未完了 journal は通常保存を止める側に倒れる",
    recovery: "journal から再開／破棄の判断へ戻る",
    tail: "計画開始前に共通ゲートで拒否。自件の書き込みは Recovery 共有キーで残り処理登録される",
  },
  {
    id: "narrow-memory-repair", file: "lib/memoryNarrowRepair.ts",
    entries: ["executeNarrowMemoryRepair", "runExplicitMemoryRepair", "resumeNarrowRepairForUser"],
    kind: "explicit-plan", lowLevel: true,
    intent: "本人が確認した修復計画",
    version: "計画の before/after 照合",
    lock: "回復キュー＋残り処理ゲート",
    givenUp: "明示計画は止めない（印は残る）",
    conflict: "計画の before/after 照合",
    readback: "適用後の照合（計画ごと）",
    outcome: "計画の適用結果として確定。失敗は成功と扱わず、再確認・再実行へ戻る",
    recovery: "journal／計画の再検証で再開または再確認。中断を成功と扱わない",
    tail: "実行入口で共通ゲートにより拒否",
  },
  {
    id: "legacy-cleanup", file: "lib/vaultLegacyCleanup.ts",
    entries: ["executeLegacyCleanup"],
    kind: "explicit-plan", lowLevel: true,
    intent: "本人が確認した整理計画",
    version: "計画 snapshot との照合",
    lock: "world 排他＋保存ロック＋残り処理ゲート",
    givenUp: "対象外（旧形式の整理であり、断念した版の保存ではない）",
    conflict: "計画 snapshot との照合",
    readback: "適用後の照合",
    outcome: "計画の適用結果として確定。失敗は成功と扱わず、再確認・再実行へ戻る",
    recovery: "journal／計画の再検証で再開または再確認。中断を成功と扱わない",
    tail: "共通ゲート（assertNoDetachedVaultWriteInFlight）で残り処理がある間は開始を拒否（待たない）。別タブの残り処理も fence で見え、全削除markerも同じゲートで再確認する",
  },
  {
    id: "orphan-cleanup", file: "lib/vaultOrphanCleanup.ts",
    entries: ["executeOrphanCleanup"],
    kind: "explicit-plan", lowLevel: true,
    intent: "本人が確認した整理計画",
    version: "計画 snapshot との照合",
    lock: "world 排他＋保存ロック＋残り処理ゲート",
    givenUp: "対象外（痕跡整理）",
    conflict: "計画 snapshot との照合",
    readback: "適用後の照合",
    outcome: "計画の適用結果として確定。失敗は成功と扱わず、再確認・再実行へ戻る",
    recovery: "journal／計画の再検証で再開または再確認。中断を成功と扱わない",
    tail: "共通ゲート（assertNoDetachedVaultWriteInFlight）で残り処理がある間は開始を拒否（待たない）。別タブの残り処理も fence で見え、全削除markerも同じゲートで再確認する",
  },
  {
    id: "maintenance-scoped-sync", file: "lib/maintenance/scopedVaultSync.ts",
    entries: ["executeSync", "executeSyncLocked", "dryRun"],
    kind: "maintenance", lowLevel: false,
    intent: "保守計画（manifest＋dry-run fingerprint）で対象を明示。ただし本人の保存断念は尊重する",
    version: "dry-run と同じ fingerprint の場合のみ実行",
    lock: "world 排他＋保存ロック（投影）／書き込みキュー（旧経路）",
    givenUp: "旧経路・投影の実行時点ガードで止まる（dry-run の shadow 書き込みだけは対象外）。再開してから再実行する",
    conflict: "dry-run と同じ fingerprint の場合のみ実行",
    readback: "旧経路・投影の読み戻しに従う",
    outcome: "実行結果として確定。dry-run は反映済みと扱わない",
    recovery: "計画を作り直して再実行",
    tail: "sync 本体の冒頭で共通ゲートにより拒否",
  },
  {
    id: "maintenance-restore", file: "lib/maintenance/restoreEngine.ts",
    entries: ["executeRestore"],
    kind: "maintenance", lowLevel: false,
    intent: "保守の復元計画（allowlist＋読み戻し receipt）",
    version: "計画と実体の照合",
    lock: "保守ゲート＋残り処理ゲート",
    givenUp: "明示計画は止めない（印は残る）",
    conflict: "計画と実体の照合＋allowlist",
    readback: "読み戻し receipt",
    outcome: "receipt で確定",
    recovery: "計画の再検証から再実行",
    tail: "実行入口で共通ゲートにより拒否",
  },
  {
    id: "maintenance-guards", file: "lib/maintenance/vaultGuard.ts",
    entries: ["GuardedVault"],
    kind: "maintenance", lowLevel: true,
    intent: "dry-run が計画した path だけを許可する facade",
    version: "計画 path の allowlist",
    lock: "呼び出し元の保守区間",
    givenUp: "facade 自体は判定しない。実際の書き手（旧経路・投影）のガードが効く",
    conflict: "計画 path の allowlist 外は書けない",
    readback: "呼び出し元の保守区間任せ",
    outcome: "facade 自体は確定しない",
    recovery: "呼び出し元任せ",
    tail: "呼び出し元の保守区間がゲートを通る前提",
  },
  {
    id: "maintenance-restore-guard", file: "lib/maintenance/restoreGuard.ts",
    entries: ["RestoreGuard", "writeText", "removeFile"],
    kind: "maintenance", lowLevel: true,
    intent: "保守復元の path allowlist facade",
    version: "計画 path の allowlist",
    lock: "呼び出し元の保守区間",
    givenUp: "facade 自体は判定しない",
    conflict: "計画 path の allowlist 外は書けない",
    readback: "呼び出し元任せ",
    outcome: "facade 自体は確定しない",
    recovery: "呼び出し元任せ",
    tail: "呼び出し元の保守区間がゲートを通る前提",
  },

  // ---- 削除（出口。止めない） ----
  {
    id: "physical-deletion", file: "lib/vaultDeletion.ts",
    entries: ["confirmVaultDeletion", "retryVaultDeletion", "applyVaultDeletionEdits"],
    kind: "deletion", lowLevel: true,
    intent: "本人の削除意思（tombstone）が前提",
    version: "見た計画と実行時の再検証が一致する場合のみ",
    lock: "world 排他＋保存ロック＋残り処理ゲート",
    givenUp: "対象外。保存をやめた記録も削除できる（出口を塞がない）",
    conflict: "見た計画と実行時の再検証が一致する場合のみ。変わっていれば止まる",
    readback: "削除・編集の適用後に照合",
    outcome: "削除結果として確定。未完了は再試行可能な状態に残る",
    recovery: "tombstone と計画の再検証で再開",
    tail: "共通ゲート（assertNoDetachedVaultWriteInFlight）で残り処理がある間は開始を拒否（待たない）。別タブの残り処理も fence で見え、全削除markerも同じゲートで再確認する。削除を塞がないため全削除（full-wipe）だけは例外",
  },
  {
    id: "attention-file-deletion", file: "lib/vaultAttentionFile.ts",
    entries: ["deleteAttentionFile", "resettleHeldAfterAttentionDeletion"],
    kind: "deletion", lowLevel: true,
    intent: "本人が内容を見て選んだ1ファイルの削除",
    version: "見た内容と実行時の内容が一致する場合のみ",
    lock: "削除の排他区間（world 排他＋保存ロック）",
    givenUp: "削除は止めない。削除後の再キューは requeue のガードに従う",
    conflict: "見た内容と実行時の内容が一致する場合のみ。compare-before-write で対象ファイルは最後",
    readback: "適用後の照合",
    outcome: "削除結果として確定。失敗は警告として残る",
    recovery: "再確認からやり直す",
    tail: "削除の排他区間（world 排他＋保存ロック＋共通ゲート）",
  },
  {
    id: "full-wipe", file: "lib/dataWipe.ts",
    entries: ["runPendingWipe"],
    kind: "deletion", lowLevel: true,
    intent: "本人の全削除意思。止まった書き込みで塞がない",
    version: "対象外（全削除）",
    lock: "wipe marker で新規 enqueue を止める",
    givenUp: "対象外",
    conflict: "対象外（全削除）",
    readback: "対象外",
    outcome: "wipe marker で確定。止まった書き込みで塞がない",
    recovery: "marker が残れば次回起動で継続",
    tail: "例外：残り処理があっても出口として実行する。新規 enqueue・キュー実行時点・投影書き込み・直接書き手共通ゲートは marker で止まる",
  },

  // ---- 取り込み・全体置き換え・新規作成のみ・管理情報 ----
  {
    id: "resync-light-check", file: "lib/vault.ts",
    entries: ["resyncVaultRegistry", "applyVaultLightCheckCandidates", "classifyVaultLightCheckCandidates"],
    kind: "import-from-vault", lowLevel: true,
    intent: "保存先の変更を取り込む明示操作（「更新する」等）",
    version: "走査 snapshot との照合。tombstone 下の本文は復活させない",
    lock: "world 排他／共有＋保存ロック＋残り処理ゲート",
    givenUp: "保存先の記録本文は書かないため対象外。取り込みで版が進めば通常保存が再開する",
    conflict: "走査 snapshot との照合。tombstone 下の本文は復活させない。外部編集は取り込み候補として提示し無言で上書きしない",
    readback: "取り込みは端末側の確定として検証",
    outcome: "候補の分類・適用結果で確定",
    recovery: "再走査で再収束",
    tail: "関数内で共通ゲートを通る（world 排他／共有＋保存ロック）",
  },
  {
    id: "restore-into-empty", file: "lib/vaultRestoreIntoEmpty.ts",
    entries: ["applyRestoreIntoEmpty"],
    kind: "wholesale-replace", lowLevel: true,
    intent: "本人が控えを選んで、空の端末・保存先へ戻す明示操作",
    version: "ZIP 検証＋空であることの実行時再確認",
    lock: "world 排他＋保存ロック＋残り処理ゲート",
    givenUp: "印も含め控えの状態がそのまま戻る（併合しない）",
    conflict: "ZIP 検証＋空であることの実行時再確認。併合しない",
    readback: "復元後の照合（計画ごと）",
    outcome: "復元結果として確定。中断を成功と扱わない",
    recovery: "空確認で止まる場合は再確認へ戻る（部分状態を成功としない）",
    tail: "入口で共通ゲートにより拒否",
  },
  {
    id: "backup-create", file: "lib/vaultBackup.ts",
    entries: ["createVaultBackup"],
    kind: "create-new-only", lowLevel: true,
    intent: "本人のバックアップ作成。既存ファイルは開かない・上書きしない",
    version: "作成後に読み戻して照合",
    lock: "world 共有（読み取り中心）",
    givenUp: "対象外（保存先の記録は変更しない。断念した記録も端末データとして控えに入る）",
    conflict: "既存ファイルを開かない・上書きしない（新規作成のみ）",
    readback: "作成後に読み戻して照合",
    outcome: "控えの作成完了として確定。保存先の反映とは別",
    recovery: "作り直せる（既存の控えは壊さない）",
    tail: "world 共有の読み取り中心。記録ファイルは書かない",
  },
  {
    id: "backup-export-file", file: "components/VaultBackupSection.tsx",
    entries: ["VaultBackupSection"],
    kind: "create-new-only", lowLevel: true,
    intent: "本人が選んだ保存先の外のファイルへ ZIP を書く",
    version: "対象外",
    lock: "対象外（保存先の外）",
    givenUp: "対象外",
    conflict: "対象外（保存先の外の本人が選んだファイル）",
    readback: "対象外",
    outcome: "ZIP 書き出しの完了として確定",
    recovery: "書き出し直せる",
    tail: "対象外",
  },
  {
    id: "recovery-archive", file: "lib/vaultRecoveryArchive.ts",
    entries: ["writeRecoveryArchiveEntry"],
    kind: "create-new-only", lowLevel: true,
    intent: "復旧前の退避（新規作成のみ）",
    version: "対象外",
    lock: "呼び出し元の復旧区間",
    givenUp: "対象外（退避であり保存ではない）",
    conflict: "新規作成のみ（既存を上書きしない）",
    readback: "primitive の読み戻し",
    outcome: "退避の完了として確定",
    recovery: "復旧区間の再実行で再退避",
    tail: "呼び出し元の復旧区間がゲートを通る前提",
  },
  {
    id: "vault-skeleton", file: "lib/vault.ts",
    entries: ["ensureVaultSkeleton", "ensureVaultBaseline"],
    kind: "management-only", lowLevel: true,
    intent: "接続時の骨組み作成。記録本文は書かない",
    version: "欠落している管理ファイルだけを作る。index.json は葉ロック内で再検査し、他が書いていれば上書きしない",
    lock: "全体は無ロック。index.json の作成だけ index 葉ロック内で再検査する",
    givenUp: "対象外",
    conflict: "欠落している管理ファイルだけを作る。壊れた管理ファイルは上書きせず fail-closed。index.json は index 葉ロック内で再検査してから書く（検査と書き込みの間に他が書いたら上書きしない）",
    readback: "primitive（writeFileInDir/writeFileHandleContent）が読み戻して全バイト照合し、不一致は例外",
    outcome: "骨組みの有無として確定。baseline 確立は established の真偽で返し、未確立を確立済みと扱わない",
    recovery: "次回起動・接続で再試行",
    tail: "全体は無ロック（残存）。ただし共有ファイル index.json の上書き窓は葉ロックで閉じた。schema-version.json は同内容の作成のみ",
  },
  {
    id: "vault-identity", file: "lib/vaultIdentityAdoption.ts",
    entries: ["ensureVaultIdentityForCurrentWorld", "decideVaultIdentityAdoption"],
    kind: "management-only", lowLevel: true,
    intent: "保存先 identity の確定（bootstrap）",
    version: "候補 identity の照合",
    lock: "bootstrap 区間",
    givenUp: "対象外",
    conflict: "候補 identity の照合。食い違いは自動で上書きしない",
    readback: "primitive（writeFileInDir/writeFileHandleContent）が読み戻して全バイト照合し、不一致は例外",
    outcome: "identity 確定として記録",
    recovery: "bootstrap の再実行で再判定",
    tail: "bootstrap 区間（キューが走る前）",
  },
  {
    id: "history-registry-maintenance", file: "lib/vault.ts",
    entries: ["removeVaultHistoryRecordRows", "removeVaultIndexJsonKey", "removeVaultRegistrySingleRecordEntry", "upgradeHistoryDayToV2"],
    kind: "management-only", lowLevel: true,
    intent: "管理情報の行削除・形式 upgrade。記録本文は書かない",
    version: "対象行の照合",
    lock: "書き込みキュー（共有 sequence key）＋葉ロック",
    givenUp: "対象外",
    conflict: "対象行の照合。共有ファイルの RMW は葉ロック内で現在の内容を strict に読み直す（F2 strict RMW）：不在だけを初期状態とし、破損・読み取り不能・形状不正・0バイトでは VaultManagedIndexUnreadableError で止まり、空として書き戻さない。未知フィールドと旧形式（v1/v2混在）は保持する",
    readback: "primitive（writeFileInDir/writeFileHandleContent）が読み戻して全バイト照合し、不一致は例外",
    outcome: "管理情報の更新として確定。記録本文の反映とは別",
    recovery: "再同期・再実行で再収束",
    tail: "書き込みキュー（共有 sequence key）経由で残り処理として追跡される",
  },
  {
    id: "writer-primitives", file: "lib/vaultWriter.ts",
    entries: ["writeFileHandleContent", "writeNewFileIndependently"],
    kind: "management-only", lowLevel: true,
    intent: "primitive 自体は判定しない。呼び出し元の責務",
    version: "書き込み後の読み戻し検証",
    lock: "呼び出し元",
    givenUp: "primitive では判定しない（判定は書き手の実行時点に置く）",
    conflict: "判定しない（呼び出し元の責務）",
    readback: "書き込み後に読み戻してサイズ＋全バイト照合。不一致は例外（Worker 経路は旧内容への rollback を試みる）",
    outcome: "成功／例外の二値。部分着地を成功としない",
    recovery: "呼び出し元が再試行可能な状態を残す前提",
    tail: "primitive 自体は追跡しない。追跡はキュー・投影のタイムアウト機構が持つ",
  },
  {
    id: "opfs-probe", file: "lib/opfsWriteProbe.ts",
    entries: ["runOpfsWriteProbe"],
    kind: "diagnostic", lowLevel: true,
    intent: "診断専用の一時ファイル",
    version: "対象外",
    lock: "対象外",
    givenUp: "対象外（記録には触れない）",
    conflict: "対象外（診断専用の一時ファイル）",
    readback: "probe 自体の検証",
    outcome: "診断結果として確定",
    recovery: "再実行できる",
    tail: "対象外（記録には触れない）",
  },
] as const;

/** 自動書き手が実行時点ガードを通ることの静的確認に使う、ファイルごとの必須トークン。 */
export const AUTOMATIC_WRITER_GUARD_TOKENS: Readonly<Record<string, readonly string[]>> = {
  "lib/vault.ts": ["assertSaveNotGivenUp([`conversation:", "assertSaveNotGivenUp([`source:", "assertSaveNotGivenUp([`memory:", "assertSnapshotIsCanonical(\"conversation\"", "assertSnapshotIsCanonical(\"source\"", "assertSnapshotIsCanonical(\"memory\"", "advanceVaultSyncState(vaultSyncKeyFor(kind, id), updatedAt)", "if (isWipePending()) throw new WipeInProgressError();"],
  "lib/vaultProjection.ts": ["saveGivenUpOutcome(entry, now)", "saveGivenUpOutcome(entry, now, canonical.updatedAt)", "await putProjectionOutcome({ ...entry,", "if (isWipePending()) throw new WipeInProgressError();"],
  "lib/db.ts": ["givenUpVersionInTx(tx, recordType, recordId, rec.updatedAt)", "export async function putProjectionOutcome", "export async function advanceVaultSyncState", "IntentMarkerCorruptError"],
  "lib/vaultAutoRepairRun.ts": ["isSaveGivenUp(givenUpIds, record.updatedAt)", "isSaveGivenUp(ids, record.updatedAt)"],
};
