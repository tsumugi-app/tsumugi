"use client";

import { contextDedupeEnabled } from "@/lib/contextDedupeFlag";
import { assembleChatContext, chatContextRequestFields } from "@/lib/chatContextAssembly";
import type { ProfileFactExplanation } from "@/lib/profile";
import { deviceChatContextFlags, deviceChatContextSources } from "@/lib/chatContextSources";
import { runSynthesisAfterSession } from "@/lib/synthesisChat";
import { materialSelectionEnabled } from "@/lib/materialSelectionFlag";
import { joinInFlight, waitUntilIdle, waitUntilIdleOrGenerationChange } from "@/lib/waitUntilIdle";
import { logRecoveryArchiveDiagnostic } from "@/lib/vaultRecoveryArchiveDebug";
import { requestFullWipe } from "@/lib/dataWipe";
import { normalizeAiResponseText, stripLeadingTimeLabelsForDisplay } from "@/lib/timeLabel";
import { appendGenerationDebugEntry, createGenerationId, debugLogEnabled as generationDebugLogEnabled } from "@/lib/generationDebugLog";
import { DEBUG_ENVELOPE_DELIMITER, type GenerationDebugContext, type GenerationDebugEnvelope } from "@/lib/generationDebugProtocol";
import { SEARCH_CITATIONS_LABEL, shouldShowSearchCitationList, splitStreamEnvelopes, streamEnvelopeStart } from "@/lib/webSearchActivity";
import { recordDraftBodyMatches, renderRecordDraft, splitRecordPayload, withRecordBodyHash, RECORD_PAYLOAD_DELIMITER } from "@/lib/recordDraft";
import { RecordDraftDetails, RecordProvenanceMissingDetails } from "@/components/RecordDraftDetails";
import { missingProvenanceNoteForTurn } from "@/lib/recordAltProtection";
import { observeRecordDetectorShadow } from "@/lib/recordDetectorShadow";
import { buildContextProvenance, type ContextProvenance } from "@/lib/chatContextProvenance";
import { rememberContextProvenance } from "@/lib/contextProvenanceStore";
import { buildContextBuilderReport, type ContextBuilderReport } from "@/lib/contextBuilder";
import { rememberContextBuilderReport } from "@/lib/contextBuilderStore";
import { isVaultStartupInProgress } from "@/lib/vaultStartupState";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Conversation, ConversationTurn, MemoryObject, MemoryType, Persona } from "@/lib/types";
import { conversationEntryTypeOf, type ConversationEntryKind } from "@/lib/conversationEntryKind";
import { buildReflectionSource, existingReflectionOf, normalMemoriesOf, shouldGenerateReflection } from "@/lib/endReflection";
import { endsWithInterruptedReply, isBlankAiReply, isSupersededTurn, newestInterruptedConversation, retryableTurns, turnsForAi } from "@/lib/aiReplyOutcome";
import { diaryDateOf, diaryTimeLabelAt, isOpenRealtimeDiary, isRealtimeDiaryComplete, keepsEveryTurn, needsDiaryDayChange, previousDiaryDate, realtimeDiariesToFinish, resumableRealtimeDiary } from "@/lib/realtimeDiary";
import { InterruptedTurn } from "@/components/InterruptedTurn";
import { CircledBackButton } from "@/components/PanelCloseButton";
import { ReplyText } from "@/components/ReplyText";
import { conversationFileState } from "@/lib/conversationFileCheck";
import { classifyAutoCaptureFailure, maySendConversationTo, parseAutoCaptureSettings, parseAutoCaptureState, withChatProvider, type AutoCaptureResult } from "@/lib/autoCapturePolicy";
import { parseRealtimeDiaryAutoSettings, parseRealtimeDiaryAutoState, runRealtimeDiaryAutoFinish, type RealtimeDiaryAutoOutcome } from "@/lib/realtimeDiaryAuto";
import type { AiRequestOptions } from "@/lib/selectedAi";
import type { AIProviderName } from "@/lib/ai/types";
import type { AIErrorType } from "@/lib/ai/errors";
import { chatSendErrorStatus, parseChatErrorKind, CHAT_SEND_ERROR_TEXT, type ChatSendErrorStatus } from "@/lib/ai/errorResponse";
import { runAutoCapture, type AutoCaptureDeps } from "@/lib/autoCaptureRun";
import { NoUserKeyError, isUsableUserKey } from "@/lib/apiKeyHeader";
import { autoResumeNoteDeletions } from "@/lib/deleteFlow";
import { autoResumeNoteCleanupDeletions, runNoteCleanup } from "@/lib/noteCleanup";
import { writeRealtimeDiaryText } from "@/lib/realtimeDiaryText";
import { AUTO_CAPTURE_RUN_LOCK, REALTIME_DIARY_AUTO_RUN_LOCK, conversationLocksSupported, holdConversationOpen, ifConversationFree, ifLockFree, ifRealtimeDiaryFree, realtimeDiaryFinishLock, withConversationCapture, withConversationReflection } from "@/lib/conversationLocks";
import { appendTurn, captureConversation, createConversation, persistCapture, persistCaptureAtomically, persistConversation } from "@/lib/capture";
import { addProfileWillRecords, loadProfileWillRecordsStrict } from "@/lib/profileWillDevice";
import {
  applyVaultLightCheckCandidates,
  checkVaultIdentity,
  classifyVaultLightCheckCandidates,
  confirmNoteSourcesAfterZeroCandidateLightCheck,
  countVaultLightCheckCandidates,
  ensureVaultBaseline,
  ensureVaultSkeleton,
  flushPendingToVault,
  visibleHoldCount,
  getVaultBackend,
  isReflectionSummary,
  isVaultSupported,
  performVaultLightCheckDiscovery,
  pickVaultDirectory,
  readHistoryMeta,
  requestVaultPermission,
  restoreVaultHandle,
  waitForVaultWrites,
  type VaultHoldReason,
  type VaultLightCheckClassifyResult,
  type VaultLightCheckDiscoveryResult,
  type VaultRestoreResult,
  type VaultScanResult,
  type VaultWritePriority,
  writeConversationMarkdown,
} from "@/lib/vault";
import {
  clearApiKey,
  clearMemoryData,
  clearVaultSyncState,
  getAllConversations,
  getAllMemoryObjects,
  getConversation,
  getVaultIdentityRecord,
  loadApiKey,
  loadChatModel,
  loadAutoCaptureRaw,
  saveAutoCaptureStateRaw,
  loadRealtimeDiaryAutoRaw,
  saveRealtimeDiaryAutoStateRaw,
  loadChatProvider,
  loadVaultHandle,
  restoreConversationIfNotNewer,
  putConversationWithOutbox,
  restoreMemoryObjectIfNotNewer,
  updateMemoryRevisitPrompt,
  saveChatProvider,
  restoreSourceIfNotNewer,
  saveVaultHandle,
  addRealtimeDiaryTextWithOutbox,
  endRealtimeDiaryWithOutbox,
  RealtimeDiaryTextNotAddedError,
} from "@/lib/db";
import { resumePendingNoteCaptures } from "@/lib/noteCapture";
import { getGreeting } from "@/lib/greeting";
import { createInsightMemoryObject, generateSessionReflection } from "@/lib/reflection";
import { connectMemory } from "@/lib/connect";
import { filterUnconnected } from "@/lib/connectState";
import {
  IncompleteVaultWorldError,
  StaleVaultTabError,
  bumpActiveVaultEpoch,
  getActiveVaultEpoch,
  getCommittedVaultEpoch,
  getTabVaultEpoch,
  getVaultWorldJournalVersion,
  markVaultEpochCommitted,
  markVaultWorldJournalMigrated,
  notifyVaultSwitched,
  runVaultSwitchExclusive,
  runVaultWorldExclusive,
  setTabVaultEpoch,
  subscribeVaultSwitchNotifications,
  withStartupSharedLock,
  withVaultWorldRead,
} from "@/lib/vaultWorldLock";
import { AI_MODEL_HEADER, AI_PROVIDER_HEADER, ANON_DEVICE_HEADER, API_KEY_HEADER_BY_PROVIDER, INVITE_CODE_HEADER, anonDeviceId, isSafeApiKeyHeaderValue, storedInviteCode } from "@/lib/apiKeyHeader";
import { generateRevisitPrompt } from "@/lib/topPrompt";
import { PREFERENCE_RULE_CHOICE_LABELS, homeRuleButtons, homeRulesDateChanged, preferenceRuleActivationText, preferenceRuleDisplayTitle, preferenceRuleRepeatText, PREFERENCE_RULE_REPEAT_LABELS, ruleBlockedByWill, retryActivatedPreferenceRuleId, type HomeRuleButton, type PendingPreferenceRuleActivation, type PreferenceRule, type PreferenceRulePresentedConfirmation } from "@/lib/preferenceRules";
import {
  addPreferenceRuleFromCandidate,
  loadHomeQuestionState,
  loadPreferenceRulesState,
  markPreferenceRuleDoneOnDevice,
  saveHomeQuestionState,
} from "@/lib/preferenceRulesDevice";
import { updateRuleMemoAfterTurn } from "@/lib/ruleMemoDevice";
import { retryHomeQuestionId, revalidateHomePersonalQuestion, selectHomePersonalQuestion, type HomePersonalQuestion } from "@/lib/homePersonalQuestion";
import { computeProfileFacts } from "@/lib/profile";
import { categoryCurrentEndings } from "@/lib/profileWill";
import { planVaultRestore, restoreMissingRecordsFromVault, type VaultRestoreCounts } from "@/lib/vaultRestore";
import { executeOrphanCleanup, planOrphanCleanup, type OrphanCleanupResult, type OrphanPlan } from "@/lib/vaultOrphanCleanup";
import {
  applyRecovery,
  createRecoveryApplyEnv,
  readRecoveryState,
  type RecoveryApplyResult,
  type RecoveryApplyPlan,
  type RecoveryConfirmedSet,
} from "@/lib/vaultRecoveryApply";
import { dbRecoveryJournalStore } from "@/lib/vaultRecoveryJournal";
import {
  runLegacyHeldCleanup,
  planRecoveryApplyExcludingArchived,
  type LegacyHeldCleanupResult,
} from "@/lib/vaultRecoveryLegacyCleanup";
import { runProductionBootstrapOnce, driveOutboxReconcileInSession } from "@/lib/productionBootstrap";
import { recoveryDoneLooksLikeSuccess } from "@/lib/vaultRecoveryUiText";
import { conflictRefsOf, deriveRecoveryUserView } from "@/lib/vaultRecoveryUserView";
import { conflictOutcomeText, resolveConflict, resolveNoteDeletedConflict, type ConflictChoice, type ConflictOutcome, type ConflictSnapshot, type NoteDeletedChoice } from "@/lib/vaultConflictResolution";
import { createProductionConflictEnv } from "@/lib/vaultConflictResolutionRun";
import { resumeNarrowRepairForUser } from "@/lib/memoryNarrowRepair";
import { APP_BUILD_ID, hasConfirmedCleanMarker, isAppOutdated, productionRecoveryBackgroundDeps, runBackgroundRecoveryCheck } from "@/lib/recoveryBackgroundCheck";
import { checkVaultConsistency } from "@/lib/vaultConsistencyCheck";
import { RecoveryRecheckQueue } from "@/lib/recoveryRecheckQueue";
import { runProductionVaultAutoRepair } from "@/lib/vaultAutoRepairRun";
import type { AutoRepairOutcome } from "@/lib/vaultAutoRepair";
import type { ConsistencyReport } from "@/lib/vaultConsistency";
import {
  VAULT_STATUS_AUTO_CLASSIFY_LIMIT,
  applyVaultStatusCleanup,
  applyVaultStatusUpdate,
  collectVaultStatusFindings,
  computeRegistryIdbDiff,
  deriveVaultStatusView,
  lightCheckMeasureFrom,
  unresolvedLightCheckCount,
  type LightCheckMeasure,
  type RegistryIdbDiff,
  type VaultStatusFindings,
  type VaultStatusStep,
  type VaultStatusView,
} from "@/lib/vaultStatus";
import {
  appendLocalRecordsToVault,
  planAppendLocalRecords,
  type AppendLocalResult,
  type LocalOnlyPlan,
} from "@/lib/vaultAppendLocal";
import {
  executeLegacyCleanup,
  planLegacyCleanup,
  type LegacyCleanupCheck,
  type LegacyCleanupPlan,
  type LegacyCleanupRegistryCounts,
  type LegacyCleanupStatus,
} from "@/lib/vaultLegacyCleanup";
import { useWaitingMessage } from "@/lib/useWaitingMessage";
// TEMP-TEST：起動処理とpage:hidden/page:loadの因果関係切り分け用の最小計測。
import { logStartupCatchupEnd, logStartupCatchupStart, logTimingEvent, markBootPhaseDone, markBootStart } from "@/lib/debugTimingLog";
// TEMP-TEST：PC/スマホ間で応答傾向が異なって見える件の原因切り分け用（`?debugLog=1`のときだけ出力）。
import { appendExplicitSearchAcceptanceNote, appendMemoryAnalyticsAcceptanceNote, logConversationDebug } from "@/lib/conversationDebugLog";
import ApiKeySetup from "./ApiKeySetup";
import SettingsPanel from "./SettingsPanel";
import { VaultManagementPanel } from "./VaultManagementPanel";
import ImportPanel from "./ImportPanel";
import { HomeMenuPanel } from "./HomeMenuPanel";
// TEMP-TEST：20〜40秒の異常遅延の原因切り分け用診断パネル。`?debugLog=1`以外では何も描画しない。
import DebugTimingPanel from "./DebugTimingPanel";
// TEMP-TEST：PC/スマホ間で応答傾向が異なって見える件の原因切り分け用診断パネル。
// `?debugLog=1`以外では何も描画しない（DebugTimingPanelと同じ設計）。
import ConversationDebugPanel from "./ConversationDebugPanel";
// Conversation Debugger v1（開発専用）。`?debugLog=1`以外ではDOMへ一切出さない。
// 役割はConversationDebugPanel（画面固定の一覧）とは別（AI返答1件ごとの生成contextを
// そのメッセージの近くで確認する）——削除・統合しない。
import GenerationDebugBadge from "./GenerationDebugBadge";
import CopyButton from "./CopyButton";
import { formatConversationForCopy } from "@/lib/conversationCopy";
import HistoryPanel from "./HistoryPanel";
import NotePanel from "./NotePanel";
import AboutPanel from "./AboutPanel";
import { invalidatedNoteMaterialNow, isUsableMemoryNow, loadUsableMemoryPool, loadUsableNoteMemoryIds, recentNoteProvenanceValidNow } from "@/lib/noteMemoryPool";
import { isNoteDerivedMemory, noteIdSetChanged } from "@/lib/noteMemory";
import {
  computeLeafColorProgress,
  computeLeafProgress,
  computeTreeStage,
  LEAF_ANCHORS_BY_STAGE,
  LEAF_SPRITE_PATH,
  TREE_STAGE_IMAGE_PATH,
  type TreeSignals,
} from "@/lib/tree";

/** ApiKeySetupと同じく、chatで選べるproviderは今回この2つに限定する（Claudeは型のみ）。 */
export type SupportedChatProvider = "gemini" | "openai";

/**
 * "incomplete-switch"：Codexレビュー指摘（journal lifecycle）対応。journal
 * version===currentであることは確認できているが、activeVaultEpochと
 * committedVaultEpochが一致しない（＝直前のVault切替が完了しないまま終了した形跡が
 * ある）状態。通常の"not-connected"（一度もVaultへ接続したことが無い、または
 * ユーザーが未接続を選んでいる）とは意味が異なるため区別する——保存済みhandle自体は
 * 信用できない可能性があるが、それを「単に未接続」として見せると、なぜ以前接続していた
 * はずのVaultが消えたのか伝わらない。専用の再接続recoveryフロー
 * （handleConnectVaultのincomplete分岐）でのみ復旧できる。
 *
 * "unsupported-journal-version"：Codexレビュー指摘（unexpected version recovery方針）
 * 対応。vaultWorldJournalVersionが想定する値（current）と一致しない
 * （missing状態でcommittedとactiveが不一致/invalidの場合を含む）状態。
 * "incomplete-switch"とは意図的に区別する——通常のincomplete-switch recoveryは
 * 「今のjournal方式のまま、committed/handleだけを再確定する」処理であり、version
 * 自体を黙ってcurrentへ上書きする権限は持たせない（将来のversion番号の可能性がある
 * ため。今のコードが理解できないデータを誤って現行version扱いにしないようにする）。
 * 通常の保存先再選択・専用recoveryのいずれからも復旧できない、真に読み取り専用の
 * fail-closed状態（再読み込みを促すメッセージのみ表示する）。
 *
 * "startup-failed"：Codexレビュー指摘（PR #72 P2）対応。起動時のVault復元
 * （restoreVaultHandle）が想定外の例外（queryPermissionの例外等）で失敗した状態。
 * tabVaultEpochは意図的に設定しない（fail-closed）ため、epochがnullのままでは
 * 通常の保存先再接続（handleConnectVaultのcommit guardがtabEpochAtStart===nullを
 * staleとして拒否）も通常のMemory操作（withVaultWorldRead）も全て拒否され、
 * "not-connected"へ倒しても「選べるが復旧できない」状態になる。唯一の復旧は
 * ページの再読み込み（ロック付き起動処理全体を最初からやり直すこと）であり、
 * "unsupported-journal-version"と同様、再読み込みだけが復旧手段の読み取り専用
 * fail-closed状態として区別する（バナー／設定画面で再読み込みを促す）。
 */
export type VaultStatus =
  | "checking"
  | "connected"
  | "not-connected"
  | "unsupported"
  | "needs-permission"
  | "incomplete-switch"
  | "unsupported-journal-version"
  | "startup-failed"
  /** 保存先の管理ファイル（.tsumugi/schema-version.json・index.json）が壊れている。自動では上書きせず、接続しない（fail-closed）。 */
  | "metadata-corrupt";
/** Beta C3対応：フォルダ選択のキャンセル／接続失敗を、vaultStatusを汚さずに一時的なメッセージとして出す。 */
export type VaultConnectFeedback = { kind: "cancelled" | "error"; message: string };
type CaptureStatus = "idle" | "saving" | "saved" | "partial" | "error";
/** Capture表示は対象の会話に紐付ける。別の会話のCapture結果を今の画面へ出さない。 */
type CaptureStatusState = { kind: CaptureStatus; conversationId: string | null };
/**
 * "capturing"：「本日はここまで」を押した直後〜runConversationBoundary()の解決待ちの間。
 * このConversationがまだCaptureされていなければ、ここで初めて/api/captureが呼ばれる
 * （会話中は毎ターンCaptureしていないため）。ボタン押下からここまで画面上に一切表示が
 * 無かったため追加した（UI改善のみ）。
 */
type ReflectionStatus = "idle" | "capturing" | "generating" | "done" | "error" | "unavailable" | "pending" | "other-ai";
export type RestoreStatus = "idle" | "restoring" | "done";
/**
 * 「この端末のデータを削除」（SettingsPanelのデータ欄）の進行状況・結果表示用。
 * busy中はボタンをdisabledにし、他の結果（success/empty/error）は
 * 既存のvaultConnectFeedback等と同じく数秒後に自動で消す。
 */
export type DataActionFeedback = { kind: "busy" | "success" | "empty" | "error"; message: string };

/**
 * 軽量「外部の変更」検知フロー（Level 1〜4）のUI状態。起動時のbackground
 * チェック（Level 1/2）で候補が1件以上見つかった場合のみ"candidates-found"に
 * なり、Settingsに「外部の変更がある可能性があります」を表示する（Codex監査
 * 対応：Level 1/2のcandidateにはTsumugi管理外Markdownが含まれうるため断定しない）。
 * 「確認する」でLevel 3（candidateのみの本文read＋分類）を実行し"classified"へ、
 * 「変更を反映」でLevel 4（apply直前の再検証＋candidateのみapply）を実行し
 * "applied"へ進む。既存の`resyncVaultRegistry`（full resync）は一切呼ばない
 * ため、baselineEstablishedAt/lastFullResyncAtはこのフローからは更新されない。
 * 調査対応：candidate件数（"candidates-found"のcount）は実際の変更件数ではなく、
 * Level 1/2段階で読める範囲の粗いraw candidate数であることを確認済み
 * （move 1件がmissing+unknownの2 candidateに分かれる、Tsumugi管理外の
 * Markdownもunknown candidateに含まれる等）——そのためこの件数はユーザーへ
 * 一切表示しない（SettingsPanel.tsx側も数値を出さない）。行の表示可否
 * （0件かどうか）の判定にのみ使う。正確な内訳は"classified"（Level 3の
 * 分類結果）でのみ表示する。
 *
 * 安全性レビュー対応（M1/M3）："checking"はLevel 1/2（起動時の自動実行、または
 * 「もう一度確認する」による手動再実行）が進行中の状態。"partial"はapplyが
 * 一部だけ成功した（stale skip・apply失敗が1件でもあった）状態、"error"は
 * 確認/反映自体が失敗した状態——いずれも「もう一度確認する」導線を持ち、
 * 古いclassificationは再利用せずLevel 1/2 discoveryからやり直す
 * （`handleRetryVaultLightCheck`）。"applied"は完全成功のみ（stale skip・
 * applyErrorsが1件もない場合）。
 */
export type VaultLightCheckStatus =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "candidates-found"; count: number }
  | { kind: "classifying" }
  | { kind: "classified"; result: VaultLightCheckClassifyResult; generation: number }
  | { kind: "applying" }
  | { kind: "applied" }
  | { kind: "partial"; message: string }
  | { kind: "error"; message: string };

type SendStatus = "idle" | ChatSendErrorStatus | "emptyReply" | "interrupted" | "noteInvalidated" | "saveFailed" | "endSaveFailed";

/**
 * 「保存先の記録を端末へ追加」（Vault→IndexedDBの追加専用復元）のUI状態。"dry-run"は
 * 事前確認（何も書き込まない）の結果を表示している状態で、ユーザーが明示的に
 * 「端末へ追加する」を押した場合だけ"restoring"へ進む。
 */
export type VaultRestoreUiStatus =
  | { kind: "idle" }
  | { kind: "scanning" }
  | { kind: "dry-run"; counts: VaultRestoreCounts; generation: number }
  | { kind: "restoring" }
  | {
      kind: "done";
      inserted: { memories: number; conversations: number; sources: number };
      skippedExisting: number;
      interrupted: boolean;
    }
  | { kind: "error"; message: string };

/**
 * 「旧形式ファイルの整理」（退避＋Registry再確定）のUI状態。"dry-run"は事前確認（何も書き込まない）の
 * 結果を表示している状態で、ユーザーが明示的に「整理を実行する」を押した場合だけ"executing"へ進む。
 */
export type LegacyCleanupUiStatus =
  | { kind: "idle" }
  | { kind: "scanning" }
  | { kind: "dry-run"; plan: LegacyCleanupPlan; generation: number }
  | { kind: "executing" }
  | {
      kind: "done";
      status: LegacyCleanupStatus;
      archivedNow: number;
      memoryDaysCommitted: number;
      conversationsCommitted: number;
      errors: string[];
      postChecks: LegacyCleanupCheck[];
      counts: LegacyCleanupRegistryCounts | null;
      idb: { memories: number; conversations: number; sources: number } | null;
    }
  | { kind: "error"; message: string };

/**
 * 「保存先にない記録の追加」（IndexedDB → Vault。`vaultAppendLocal.ts`）のUI状態。既存の
 * 「保存先の記録を端末へ追加」（Vault → IndexedDB）とは逆方向。"plan"は事前確認（何も書き込まない）の
 * 結果を表示している状態で、ユーザーが明示的に「保存先に追加する」を押した場合だけ"executing"へ進む。
 * `excluded`は、「内容を確認」で追加対象から外された記録のkey。
 */
export type LocalOnlyUiStatus =
  | { kind: "idle" }
  | { kind: "scanning" }
  | { kind: "plan"; plan: LocalOnlyPlan; generation: number; excluded: string[] }
  | { kind: "executing" }
  | { kind: "done"; result: AppendLocalResult }
  | { kind: "error"; message: string };

/**
 * 「保存先に本体が見つからない記録の整理」（`vaultOrphanCleanup.ts`）のUI状態。"plan"は事前確認
 * （何も書き込まない）の結果を表示している状態で、ユーザーが内容を確認して明示的に「整理する」を押した
 * 場合だけ"executing"へ進む。
 */
/**
 * Vault Recovery Apply（Phase 2初期版）のUI状態。"plan"は事前確認（何も書き込まない）の結果。
 * "interrupted"は、前回セッションで中断した未完了journalが今のVaultに残っている状態
 * （ページ再読み込み・アプリ再起動をまたいでも検出できる。「再確認して続ける」で再開する）。
 */
export type RecoveryUiStatus =
  | { kind: "idle" }
  | { kind: "scanning" }
  /** 自動検出済みで、確認が必要な記録も復旧できる記録も無い（通常ユーザー向け表示では何も出さない）。 */
  | { kind: "clean" }
  | { kind: "plan"; applyPlan: RecoveryApplyPlan; generation: number }
  | { kind: "interrupted" }
  | { kind: "executing" }
  | { kind: "done"; result: RecoveryApplyResult }
  | { kind: "error"; message: string };

/**
 * Recovery最終整理フェーズ（`vaultRecoveryLegacyCleanup.ts`の`runLegacyHeldCleanup`）のUI状態。
 * 「修復」ではなく「原本を保持したまま隔離する」設計——held recordのcurrent Vault/canonical/
 * day-fileは一切書き換えず、実内容をRecovery Archiveへ安全に退避してからwarningの対象外にする。
 * "done"は、cleanup自体の成功に加えて、その後のRecovery診断の再実行（archive除外込みの
 * `planRecoveryApplyExcludingArchived`）まで成功した場合だけに進む。`finalHeldCount`は、この
 * 再診断の結果そのもの——cleanup内部の集計ではなく、これがUIの真実（実機で表示される
 * 「◯件は内容の確認が必要です」と同じ計算）。再診断自体が失敗した場合は"verify-failed"へ進み、
 * 成功したかのような表示は一切しない。
 */
export type LegacyHeldCleanupUiStatus =
  | { kind: "idle" }
  | { kind: "executing" }
  | { kind: "done"; result: LegacyHeldCleanupResult; finalHeldCount: number }
  | { kind: "verify-failed" }
  | { kind: "error"; message: string };

export type OrphanUiStatus =
  | { kind: "idle" }
  | { kind: "scanning" }
  | { kind: "plan"; plan: OrphanPlan; generation: number }
  | { kind: "executing" }
  | { kind: "done"; result: OrphanCleanupResult }
  | { kind: "error"; message: string };

/**
 * Settings「保存先」の統合表示のうち、「確認する」「更新する」「整理する」の操作の状態
 * （`vaultStatus.ts`）。「最新の状態です」等の表示そのものは、この状態と測定結果から導出する
 * （`deriveVaultStatusView`）。`ready`は、「確認する」の結果（何が必要か）を持つ状態。
 */
export type VaultStatusCheckUi =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "ready"; findings: VaultStatusFindings; generation: number; note: VaultStatusStep[] | null }
  | { kind: "working"; label: string }
  | { kind: "error"; message: string };

export interface RestoreCandidate {
  scan: VaultScanResult;
  newCount: number;
}

/**
 * Android Vault起動高速化（missing-only auto import）：restore candidate scanが
 * どの経路から開始されたかを表す。"startup"（通常起動時のbackground scan）だけは
 * 無言のauto importを許可しない（無操作のまま端末が勝手にIndexedDBへ書き込むことを
 * 避けるため）。それ以外（"connect"＝handleConnectVaultの同一Vault再接続・別Vault
 * 明示選択、"reauthorize"＝handleReauthorizeVault、"recovery"＝
 * recoverFromIncompleteSwitch）は、いずれもユーザーの明示的な操作
 * （フォルダ選択・再許可クリック）を起点とするscanのため、missing recordsのみの
 * auto importを許可する対象にする。
 */
type RestoreScanTrigger = "startup" | "connect" | "reauthorize" | "recovery";

/** 1回のアプリ起動あたり、未Connect Memoryをまとめて処理する上限（AI呼び出し回数のクォータ保護）。 */
const STARTUP_CONNECT_LIMIT = 3;

/** 会話終了時のCapture結果の区別（表示専用）。"empty"のみが「正常に完了し、保存対象が0件」。 */
type BoundaryCaptureOutcome = "saved" | "empty" | "all-dropped" | "failed" | "persist-failed" | "vault-edited" | "other-ai";

/** 起動時のMemory作成は、画面が使えるようになってから始める。 */
const AUTO_CAPTURE_START_DELAY_MS = 5000;

/** 保存待ち・未確定の整合性確認を、自動で確認し直す回数と間隔（有限。尽きたら「もう一度確認する」で確認し直せる）。 */
const RECOVERY_RECHECK_LIMIT = 3;
const RECOVERY_RECHECK_DELAY_MS = 30_000;

/**
 * Vault境界の安全性（Codexレビュー指摘：永久待機フェイルセーフ）。別Vaultへの切替時、
 * 「実行中のMemory World task・Vault write queueが収束するまで待つ」フェーズ全体に
 * 与える上限時間。これを超えても収束しない場合は、安全側（切替を中止・旧Vaultを
 * 維持・ロック解除・エラー表示）へ倒す。「収束しないまま安全確認なしでclearへ進む」
 * ことは絶対にしない。
 */
const VAULT_SWITCH_SETTLE_TIMEOUT_MS = 20000;

/** 手動「確認する」が、起動時・日次の背景確認の完了へ合流して待つ上限。尽きたら無言で戻らず、確認できなかったことを表示する。 */
const VAULT_STATUS_CHECK_JOIN_TIMEOUT_MS = 240_000;

/**
 * /api/chatの失敗をUI側で分岐するための最小限のエラー型。
 * エラー表示改善：応答本文の errorKind（AIエラーの種類）を保持し、表示は
 * ステータス番号ではなく種類で分ける。種類が取れなかった場合は
 * parseChatErrorKind でステータスから従来どおり復元する。
 */
class ChatRequestError extends Error {
  constructor(readonly status: number, readonly kind?: AIErrorType) {
    super(`chat request failed: ${status}`);
  }
}

const PERSONAS: {
  value: Persona;
  label: string;
  hint: string;
  placeholder: string;
  openingMessage: string;
}[] = [
  {
    value: "companion",
    label: "日記",
    hint: "寄り添う",
    placeholder: "今日はどんな一日でしたか？",
    openingMessage: "今日はどんな一日でしたか？",
  },
  {
    value: "coach",
    label: "探究",
    hint: "問いかける",
    placeholder: "最近、気になることは？",
    openingMessage: "最近、何について知りたいですか？",
  },
  {
    // 入り口再編・単位1（2026-12-15）：「話す」入口。相談・探究だけでなく日常の
    // 出来事や何気ない話も自然に始められる文言にする（オーナー指定）。
    value: "analyst",
    label: "話す",
    hint: "整理する",
    placeholder: "自由に話してください",
    openingMessage: "今日は、どんなことを話そうか？",
  },
];

/** 通常時のコンパクト表示（`Gemini ・ test ・ ⚙`）で使うラベル。既存UIの表記（895/907行付近）に合わせる。 */
const PROVIDER_LABEL: Record<SupportedChatProvider, string> = {
  gemini: "Gemini",
  openai: "OpenAI",
};

/**
 * MemoryType（英語の列挙値）をUI表示用の日本語ラベルへ変換する。既存のtypes.tsの語彙のみを使う
 * （HistoryPanel.tsxのMEMORY_TYPE_LABELと同じ値。循環import・新規ファイルを避けるためここでも
 * 個別に持つ）。終了画面の補助ラベル表示専用（Fact/Interpretation等の新しい分類は追加しない）。
 */
const MEMORY_TYPE_LABEL: Record<MemoryType, string> = {
  conversation: "会話",
  diary: "日記",
  idea: "アイデア",
  emotion: "感情",
  goal: "目標",
  person: "人物",
  event: "出来事",
  insight: "気づき",
};

/**
 * Codexレビュー指摘（journal lifecycle：legacy/partial migrationの厳密な区別）対応。
 * 起動時、保存済みのVault worldをどう扱うべきかを、副作用を一切持たない純粋な
 * 判定として分離する（読みやすさのため。実際の副作用＝restoreVaultHandle呼び出しや
 * React state更新は、起動effect側でこの判定結果に基づいて行う）。
 *
 * 区別する状態（vaultWorldJournalVersion, committedVaultEpoch, activeVaultEpochの
 * 組み合わせ）：
 * - "legacy-migrate"：version missing AND committed missing。
 *   9c07299以前から使っている既存Betaユーザーの初回起動を含む、journal方式自体が
 *   まだ一度も有効化されていない状態。現在のactiveVaultEpochをbaselineとして
 *   両方のjournalキーを新規に書く。
 * - "complete-version-marker"：version missing AND committed valid AND
 *   committed===active。committedVaultEpoch保存は成功したがversion marker保存が
 *   失敗した、という途中状態である可能性が高い（migration自体は途中で中断した後
 *   一度もversion markerを書けていない）。committedは既に正しい値のため上書きせず、
 *   version markerだけを補完する。
 * - "fail-closed"：version===current AND committedがinvalid/missing/active不一致。
 *   直前のswitchが完了しないまま終了した形跡があるため、保存済みhandleを一切
 *   信用しない（専用recovery＝handleConnectVaultのincomplete分岐で復旧できる）。
 * - "unsupported-version"：version missingでcommittedがactiveと不一致/invalid
 *   （legacy扱い禁止・committed上書き禁止）、またはversionが存在するのに
 *   current以外（invalid/unexpected値＝壊れた値、または今のコードが対応していない
 *   将来のversion番号）。Codexレビュー指摘（unexpected version recovery方針）対応：
 *   "fail-closed"（incomplete-switch）とは意図的に区別する——通常のincomplete-switch
 *   recoveryは「今のjournal方式のまま、committed/handleだけを再確定する」処理であり、
 *   version自体が想定外の場合にversionを黙ってcurrentへ上書きしてよい保証は無い
 *   （将来のversion番号のデータを、今のコードの理解のまま上書きすると危険なため）。
 *   このkindはrecoverFromIncompleteSwitchへは絶対に渡さない。
 * - "normal"：version===current AND committed valid AND committed===active。
 *   通常の起動（既存のrestoreVaultHandle経路をそのまま使う）。
 */
type VaultWorldStartupDecision =
  | { kind: "legacy-migrate"; epoch: number }
  | { kind: "complete-version-marker"; epoch: number }
  | { kind: "fail-closed"; epoch: number; reason: string }
  | { kind: "unsupported-version"; epoch: number; reason: string }
  | { kind: "normal"; epoch: number };

async function resolveVaultWorldStartupDecision(): Promise<VaultWorldStartupDecision> {
  // getActiveVaultEpoch()は、保存値が存在するのに壊れている場合は例外を投げる
  // （db.ts参照）。呼び出し元（起動effect）が必ずcatchし、fail-closedへ倒すこと。
  const epoch = await getActiveVaultEpoch();
  const versionStatus = await getVaultWorldJournalVersion();
  const committedStatus = await getCommittedVaultEpoch();

  const committedDescription =
    committedStatus.status === "valid" ? String(committedStatus.epoch) : committedStatus.status;

  if (versionStatus.status === "missing") {
    if (committedStatus.status === "missing") {
      return { kind: "legacy-migrate", epoch };
    }
    if (committedStatus.status === "valid" && committedStatus.epoch === epoch) {
      return { kind: "complete-version-marker", epoch };
    }
    return {
      kind: "unsupported-version",
      epoch,
      reason: `partial journal migration cannot be trusted (journal version missing, committedVaultEpoch=${committedDescription}, activeVaultEpoch=${epoch})`,
    };
  }

  if (versionStatus.status === "unexpected") {
    return {
      kind: "unsupported-version",
      epoch,
      reason: `unsupported vault world journal version (raw=${versionStatus.raw})`,
    };
  }

  // versionStatus.status === "current" がここで確定。
  if (committedStatus.status !== "valid" || committedStatus.epoch !== epoch) {
    return {
      kind: "fail-closed",
      epoch,
      reason: `incomplete vault switch (activeVaultEpoch=${epoch}, committedVaultEpoch=${committedDescription}, journalVersion=current)`,
    };
  }

  return { kind: "normal", epoch };
}

/** 利用者が選んだAIについて、利用者自身のキーがあるか。空白だけのキーや、ヘッダーで送れないキーは、ないものとして扱う。 */
const userKeySaved = async (provider: AIProviderName) => isUsableUserKey(await loadApiKey(provider));

export default function ChatScreen() {
  /**
   * 起動時（ページの新規読み込み・リロード直後）にだけ「つむぎの木」を表示するための
   * 画面遷移state。useState(true)の初期値により、ページが新しく読み込まれるたびに
   * 必ずtrueから始まる（Reactのstateはページ再読み込みで自然にリセットされるため、
   * 「起動時かどうか」を判定する専用の永続化・別ロジックを新たに作る必要が無い）。
   * ロゴタップ（handleGoToTop）等、既存の「どう話す？」への遷移では、この値を
   * 一切変更しない＝そちらの経路では木は再表示されない。
   */
  const [showLaunchTree, setShowLaunchTree] = useState(true);
  /**
   * 起動時の木の判定材料（MemoryObjectから計算したTreeSignals）。読み込みが終わる
   * まではnull（つむぎの木の画像はまだ出さない）。段階（TreeStage）自体・段階内の
   * 葉の枚数（leafProgress）は、いずれもLaunchTreeScreen側でこの値から都度計算する
   * （signalsという1つの値だけを保持し、派生値を二重に持たない）。
   */
  const [launchTreeSignals, setLaunchTreeSignals] = useState<TreeSignals | null>(null);
  const [persona, setPersona] = useState<Persona>("companion");
  /**
   * Entry Type / Persona / Memory Type分離（2026-10-01）：ユーザーが実際に押した入口
   * （「日記」／「会話」）をそのまま保持するstate。`persona`とは別に管理し、互いから
   * 逆算しない。入口button・`handleSwitchPersona`・「過去からの問いかけ」が、確定時点の
   * 値を明示的にここへ渡す。まだ何も確定していない（entry未確認のplaceholder
   * Conversationを表示中の）間はundefined。
   */
  const [entryType, setEntryType] = useState<ConversationEntryKind | undefined>(undefined);
  const [entryConfirmed, setEntryConfirmed] = useState(false);
  const [conversation, setConversation] = useState<Conversation>(() => createConversation("companion"));
  /**
   * そのConversationから既に生成済みの、新規/更新されたMemoryObjectの一覧
   * （1 Conversation = 1 Memoryとは限らない）。値自体を直接読む箇所は無いが、
   * runConversationBoundary・enqueueRevisitPromptGenerationが更新し続ける
   * （将来の機能・デバッグ用に、常に最新の状態を保つ）。
   */
  const [, setMemoryObjects] = useState<MemoryObject[]>([]);
  /**
   * 「この会話を終える」（handleEndConversation）を押した直後だけ表示する、
   * 「ここまでを記憶しました。」カード用のstate。
   * null＝まだ会話中（カードは出さない。会話中に常時Memoryの保存状況を表示する
   * UXは今回廃止した）。配列（0件を含む）＝会話がちょうど終わり、その時点での
   * memoryObjects（このConversationで生成・更新された全Memory、累積）をそのまま
   * 保持している状態。0件の場合は「今回は新しく記憶したことはありませんでした。」
   * のような、嘘にならない表示に出し分ける（呼び出し側で判定）。
   * 会話境界（ペルソナ切替・トップへ戻る・終了済み会話からの新規開始）では
   * memoryObjectsと同じタイミングでnullへリセットする。
   */
  const [endedConversationMemories, setEndedConversationMemories] = useState<MemoryObject[] | null>(null);
  // 「この会話を終える」結果カードで、「正常に0件」と「失敗／全drop」を区別するための結果
  // （endedConversationMemoriesが空のときだけ表示に使う。runConversationBoundaryが直前に記録する）。
  const [endedCaptureOutcome, setEndedCaptureOutcome] = useState<BoundaryCaptureOutcome>("empty");
  const boundaryOutcomeRef = useRef(new Map<string, BoundaryCaptureOutcome>());
  const endedConversationIdRef = useRef<string | null>(null);
  /** handleEndConversation実行中、ボタンの連打を防ぐためだけの表示用フラグ。 */
  const [endingConversation, setEndingConversation] = useState(false);
  /**
   * 「本日はここまで」（handleEndSession）が成功した際、「今日の振り返り」カードの下に
   * 「今日、こんなことを覚えました」として表示するための、今回Captureで生成・更新された
   * Memoryの一覧（endedConversationMemoriesの日記版、UI表示専用）。新しいAPI呼び出し・
   * DB読み込みは追加せず、handleEndSession内で既に取得済みのlatestMemoryObjectsを
   * そのまま保持するだけ。reflectionStatus==="done"のときだけ描画に使う。
   */
  const [sessionCapturedMemories, setSessionCapturedMemories] = useState<MemoryObject[]>([]);
  /**
   * 入力中のテキスト自体は`ChatInput`（下部で定義する子コンポーネント）が自分の
   * ローカルstateとして持つ（1文字ごとのsetStateがChatScreen全体の再レンダリングを
   * 引き起こさないようにするため。詳細はChatInputのコメント参照）。
   * ChatScreen側にはもう`input`のuseStateは無い。ペルソナ切替・トップへ戻る際に
   * 「入力中の下書きをクリアする」という既存仕様だけは、ChatInputの外側から
   * リセットする必要があるため、`key`をインクリメントしてChatInputごと
   * 再マウントさせることで実現する（Reactの標準的な「keyでstateをリセットする」
   * パターン。ChatInput自身のuseStateを直接いじる手段は持たせない）。
   */
  const [inputResetKey, setInputResetKey] = useState(0);
  const [streamingText, setStreamingText] = useState("");
  const [busy, setBusy] = useState(false);
  const { message: waitingMessage, start: startWaiting, stop: stopWaiting } = useWaitingMessage();
  const [vaultHandle, setVaultHandle] = useState<FileSystemDirectoryHandle | null>(null);
  const [vaultStatus, setVaultStatus] = useState<VaultStatus>("checking");
  // TEMP-TEST：Android実機でのVault復元停止事象の原因切り分け用。vaultStatusが実際に
  // どの値へ落ち着くか（あるいは"checking"のまま変化しないか）を観測するだけの副作用。
  // 状態そのものの制御・UI描画には一切影響しない。
  useEffect(() => {
    logTimingEvent("Startup vaultStatus:change", { status: vaultStatus });
  }, [vaultStatus]);
  const [vaultConnectFeedback, setVaultConnectFeedback] = useState<VaultConnectFeedback | null>(null);
  /** 「この端末のデータを削除」（SettingsPanelのデータ欄）の状態。 */
  const [deleteDataFeedback, setDeleteDataFeedback] = useState<DataActionFeedback | null>(null);
  /** 軽量「外部の変更」検知フロー（Level 1〜4）のUI状態。詳細は`VaultLightCheckStatus`参照。 */
  const [vaultLightCheckStatus, setVaultLightCheckStatus] = useState<VaultLightCheckStatus>({ kind: "idle" });
  /** 「保存先の記録を端末へ追加」（追加専用復元）のUI状態。詳細は`VaultRestoreUiStatus`参照。 */
  const [vaultRestoreStatus, setVaultRestoreStatus] = useState<VaultRestoreUiStatus>({ kind: "idle" });
  /** 「旧形式ファイルの整理」のUI状態。詳細は`LegacyCleanupUiStatus`参照。 */
  const [legacyCleanupStatus, setLegacyCleanupStatus] = useState<LegacyCleanupUiStatus>({ kind: "idle" });
  /** 「保存先にない記録の追加」（IndexedDB → Vault）のUI状態。詳細は`LocalOnlyUiStatus`参照。 */
  const [localOnlyStatus, setLocalOnlyStatus] = useState<LocalOnlyUiStatus>({ kind: "idle" });
  /** 「保存先に本体が見つからない記録の整理」のUI状態。詳細は`OrphanUiStatus`参照。 */
  const [orphanStatus, setOrphanStatus] = useState<OrphanUiStatus>({ kind: "idle" });
  /**
   * Vault Recovery Apply（安全性を証明できた旧記録の復旧）のUI状態。詳細は`RecoveryUiStatus`参照。
   * "確認が必要な記録があります"→"確認する"→"安全に復旧できる記録があります"→"復旧する"、という
   * 既存の他機能と同じ導線を使う。内部のclassification・journalの中身はUIには一切出さない。
   */
  const [recoveryStatus, setRecoveryStatus] = useState<RecoveryUiStatus>({ kind: "idle" });
  /** Recovery最終整理フェーズ（「古い記録を整理する」）のUI状態。詳細は`LegacyHeldCleanupUiStatus`参照。 */
  const [legacyHeldCleanupStatus, setLegacyHeldCleanupStatus] = useState<LegacyHeldCleanupUiStatus>({ kind: "idle" });
  /**
   * 統合表示の測定結果。`null`は「未測定」（測定済みで0件、とは別）。light-check・RegistryとIDBの差は
   * 起動時・保存先の接続／変更時・保存先関連の操作の実行後に測る。flushの測定は`vaultHoldMeasure`。
   */
  const [vaultMeasure, setVaultMeasure] = useState<{ generation: number; lightCheck: LightCheckMeasure | null; diff: RegistryIdbDiff | null } | null>(null);
  const [vaultHoldMeasure, setVaultHoldMeasure] = useState<{ measured: boolean; count: number }>({ measured: false, count: 0 });
  /** background flushが進行中か（測定中の表示に使う）。 */
  const [vaultFlushing, setVaultFlushing] = useState(false);
  const [vaultStatusCheck, setVaultStatusCheck] = useState<VaultStatusCheckUi>({ kind: "idle" });
  /** 背景確認が、手動「確認する」の結果を消してよいか判定するための現在値（非同期処理から読む）。 */
  const vaultStatusCheckRef = useRef<VaultStatusCheckUi>({ kind: "idle" });
  useEffect(() => { vaultStatusCheckRef.current = vaultStatusCheck; }, [vaultStatusCheck]);
  /**
   * 最後に完了した保存先の再チェック（「確認する」・「更新する」等の完了）の時刻（Issue #70）。
   * 実行結果（修復・競合解決）の通常画面表示は、この時刻より前に生じた結果だけに限る
   * （再チェック完了後は通常画面に出さず、詳細な管理パネルでセッション中見られる）。
   */
  const [vaultStatusCheckedAt, setVaultStatusCheckedAt] = useState<number | null>(null);
  /**
   * UX調査対応（HOLD原因の区別）：background/startup flushが
   * `VaultRecordNeedsResyncError`（Tsumugi自身のVault書き込みを安全上保留して
   * いる状態——外部で見つかった変更ではない）を1件でも検出した場合、原因別の
   * 件数をここへ保持する（`vault.ts`の`VaultHoldReason`＝
   * "baseline-not-established"｜"needs-resync"｜"missing"｜"conflict"）。
   * 検出が無ければnull。
   *
   * 重要：これは軽量「外部の変更」検知フロー（`vaultLightCheckStatus`）とは
   * 完全に別の仕組みであり、混ぜない——HOLDは「Tsumugi側の保存が保留中」、
   * light-checkは「Vault側で外部変更が見つかった」であり、原因も解消方法も
   * 異なる。特に"baseline-not-established"は、light-check（Level 1〜4）では
   * 解消できない（baselineEstablishedAtを設定できるのはfull resyncだけ）。
   * この画面には現時点でHOLDを解消する操作ボタンを置かない（原因と安全な
   * 解消方法が確定するまで、誤った導線を作らないため）。IndexedDB側の記録は
   * HOLD中も変更されず、会話の継続・記憶へのアクセスには影響しない
   * （`markVaultSynced`が呼ばれず「未同期」のまま残るだけで、次回flushで
   * 自然に再試行される）。
   */
  const [vaultHoldReasons, setVaultHoldReasons] = useState<Record<VaultHoldReason, number> | null>(null);
  /**
   * トップ画面の「アクセスを再許可」カードの「あとで」で非表示にしたかどうか。
   * ページセッション中のみ有効（stateなのでリロードで自動的にfalseへ戻り、
   * needs-permissionが続いていれば再度カードが表示される）。
   */
  const [vaultReauthDismissed, setVaultReauthDismissed] = useState(false);
  const [captureStatus, setCaptureStatusState] = useState<CaptureStatusState>({ kind: "idle", conversationId: null });
  const captureStatusRef = useRef<CaptureStatusState>({ kind: "idle", conversationId: null });
  function setCaptureStatus(kind: CaptureStatus, conversationId: string | null = null) {
    const next = { kind, conversationId };
    captureStatusRef.current = next;
    setCaptureStatusState(next);
  }
  function clearCaptureStatusFor(conversationId: string) {
    if (captureStatusRef.current.conversationId === conversationId) setCaptureStatus("idle");
  }
  const [sendStatus, setSendStatus] = useState<SendStatus>("idle");
  // 再読み込みの前に途中で止まった応答で終わった会話。ホーム画面から続きを開ける。
  const [interruptedConversation, setInterruptedConversation] = useState<Conversation | null>(null);
  /** ホームの入口の表示：今日（午前4時区切り）の書きかけのリアルタイム日記があるか（「今日の続きを書く」） */
  const [todayDiaryOpen, setTodayDiaryOpen] = useState(false);
  /**
   * ホーム：仕上げ待ちのリアルタイム日記。終えたがMemoryか日記本文がまだのもの（AIの失敗・途中で閉じた等）と、午前4時を過ぎた書きかけのもの（PR-C）。
   * 「日記を仕上げる」で残りだけ進める。`others`：ほかに仕上げ待ちの日記の数
   */
  const [unfinishedDiary, setUnfinishedDiary] = useState<Conversation | null>(null);
  const [otherUnfinishedDiaries, setOtherUnfinishedDiaries] = useState(0);
  /** 自動の仕上げが終わったら、ホームの案内を読み直す */
  const [diaryListToken, setDiaryListToken] = useState(0);
  /** 書きかけの日記の対象日が過ぎてから送ろうとした（PR-C）。入力中の文章は入力欄に残したまま、切り替えを案内する */
  const [diaryDayChange, setDiaryDayChange] = useState<{ id: string; from: string; to: string } | null>(null);
  /** 「終了して日記を生成する」の進み具合（画面の表示だけ。何ができたかは保存された記録で判断する） */
  const [diaryFinish, setDiaryFinish] = useState<
    | { kind: "idle" | "working" | "done" | "elsewhere" }
    | { kind: "partial"; capture: boolean; text: boolean; otherAi: boolean; noKey: boolean; vaultEdited: boolean }
  >({ kind: "idle" });
  const finishingDiaryRef = useRef(false);
  const onEntryScreen = conversation.turns.length === 0 && !entryConfirmed;
  useEffect(() => {
    if (!onEntryScreen || vaultStatus === "checking") return;
    let live = true;
    void withVaultWorldRead(() => getAllConversations())
      .then((all) => {
        if (!live) return;
        const today = diaryDateOf(new Date());
        setTodayDiaryOpen(resumableRealtimeDiary(all, today) !== undefined);
        const waiting = realtimeDiariesToFinish(all, today);
        setUnfinishedDiary(waiting[0] ?? null);
        setOtherUnfinishedDiaries(Math.max(0, waiting.length - 1));
      })
      .catch((error) => { if (!handleStaleVaultTabError(error)) console.error("Failed to look for today's realtime diary", error); });
    return () => { live = false; };
  }, [onEntryScreen, vaultStatus, diaryListToken]);
  const sendInFlightRef = useRef(false);
  const [reflectionStatus, setReflectionStatus] = useState<ReflectionStatus>("idle");
  const [reflectionText, setReflectionText] = useState("");
  const [restoreCandidate, setRestoreCandidate] = useState<RestoreCandidate | null>(null);
  const [restoreStatus, setRestoreStatus] = useState<RestoreStatus>("idle");
  /**
   * Android Vault起動高速化：手動restore（handleRestoreFromVault）・自動restore
   * （checkForRestoreCandidateImpl内）のいずれかが完了した後、既に開いている
   * HistoryPanelへ再取得を促すためだけの単純なカウンタ。HistoryPanel側の
   * useEffect依存配列にこの値を加えるだけで、新しいイベントバスや購読の仕組みを
   * 追加せずに済む。
   */
  const [historyRefreshToken, setHistoryRefreshToken] = useState(0);
  /** 履歴の上に重ねた書き留めるを閉じたとき、履歴のメモ行・メモ詳細だけを読み直させるカウンタ。 */
  const [historyNoteReloadToken, setHistoryNoteReloadToken] = useState(0);
  const bumpHistoryRefreshToken = () => setHistoryRefreshToken((token) => token + 1);
  /**
   * カレンダー（History）から会話が削除された（途中まで進んだ場合も含む）。削除した会話に由来する表示用のstate（今日のCapture結果・
   * 直前に終えた会話の記憶）をここで整理し、いま開いている会話そのものだった場合は新しい会話に切り替える（削除済みの会話へ書き込み続けない）。
   * 一覧はrefreshTokenで読み直す。保存データには触れない（削除そのものは削除エンジンが行う）。
   */
  function handleHistoryConversationDeleted(deletedConversationId: string | undefined) {
    if (deletedConversationId) {
      setSessionCapturedMemories((prev) => prev.filter((m) => m.conversationId !== deletedConversationId));
      setMemoryObjects((prev) => prev.filter((m) => m.conversationId !== deletedConversationId));
      setEndedConversationMemories((prev) => (prev ? prev.filter((m) => m.conversationId !== deletedConversationId) : prev));
      setInterruptedConversation((prev) => (prev?.id === deletedConversationId ? null : prev));
      if (latestConversationRef.current.id === deletedConversationId) {
        const fresh = createConversation(persona, entryType);
        setConversation(fresh);
        latestConversationRef.current = fresh;
        setStreamingText("");
        setBusy(false);
        setSendStatus("idle");
      }
    }
    bumpHistoryRefreshToken();
  }
  const [greeting] = useState(() => getGreeting());
  /** ホームのパーソナル質問（前提に未充足の項目を時々聞く）。出さない日はnullで、ホームは従来通り。 */
  const [homeQuestion, setHomeQuestion] = useState<HomePersonalQuestion | null>(null);
  const [homeQuestionInput, setHomeQuestionInput] = useState("");
  /** ホームの入口の下に並べる希望ルールのボタン（有効・オン。頻度型の今日分実施済みは薄く残す）。 */
  const [homeRules, setHomeRules] = useState<HomeRuleButton[]>([]);
  /**
   * ルール化候補の確認（候補提示ターンの応答が正常に届いたときだけ保持する。
   * 別の発言を送ったら消える）。選択の確定はこの提示済み状態に結び付ける：
   * 確認が出なかった場合や再読み込み後にラベルを送っても保存されない。
   */
  const [pendingRuleConfirmation, setPendingRuleConfirmation] = useState<{ conversationId: string; presented: PreferenceRulePresentedConfirmation } | null>(null);
  const [pendingRuleRepeat, setPendingRuleRepeat] = useState<{ conversationId: string; rule: PreferenceRule } | null>(null);
  /**
   * 「APIキーを登録するprovider」とは別の概念：chatの送信（companion/coach/analyst）に
   * 実際に使うprovider。読み込み前の仮の既定は、提供キーが効くOpenAI
   * （保存済みの選択・自分のGeminiキーの有無は読み込み後に反映される）。
   */
  const [chatProvider, setChatProvider] = useState<SupportedChatProvider>("openai");
  const [keyStatusByProvider, setKeyStatusByProvider] = useState<Record<SupportedChatProvider, boolean>>({
    gemini: false,
    openai: false,
  });
  /** nullなら閉じている。値があれば、そのproviderのタブを開いた状態でApiKeySetupをオーバーレイ表示する。 */
  const [apiKeySetupProvider, setApiKeySetupProvider] = useState<SupportedChatProvider | null>(null);
  /** 通常時は`Gemini ・ test ・ ⚙`の1行のみ表示し、⚙で開閉するSettingsPanelの開閉状態。 */
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** 「詳細な管理」パネル（Issue #70）の開閉状態。設定の上に重なって開き、閉じると設定に戻る。 */
  const [vaultManagementOpen, setVaultManagementOpen] = useState(false);
  /** 入力欄の＋ボタンで開閉するImportPanelの開閉状態。 */
  const [importOpen, setImportOpen] = useState(false);
  /** ホーム右上の丸い透かしボタンから開く管理・確認の場所（前提・希望ルール・これからの予定）の開閉状態。設定にはAPIキー・データ等の裏側だけを残す（2026-12-24 オーナー決定）。 */
  const [homeMenuOpen, setHomeMenuOpen] = useState(false);
  /** 入力欄の↺ボタンで開閉するHistoryPanel（過去の記憶を見返す）の開閉状態。 */
  const [historyOpen, setHistoryOpen] = useState(false);
  /** ホーム入口「書き留める」で開閉するNotePanel（メモ一覧＋エディタ、入り口再編・単位2）の開閉状態。 */
  const [noteOpen, setNoteOpen] = useState(false);
  /**
   * waの下部バー統一（2026-12-29）：書き留めるからカレンダーを開いたときは、
   * 入力途中の本文を残すため書き留めるを閉じず、カレンダーをその上に重ねる。
   * 逆にカレンダーのメモ詳細から書き留めるを開いたときは書き留めるが上。
   * どちらが上かをこの真偽で決める（表示の重なり順だけ。保存・記憶は不変）。
   */
  const [historyOverNote, setHistoryOverNote] = useState(false);
  /** 「Tsumugiについて」リンク（起動画面の木とロゴの下のみ。ホーム入口の下は希望ルール用）で開閉するAboutPanelの開閉状態。 */
  const [aboutOpen, setAboutOpen] = useState(false);
  // Design unification (owner decision 2026-12-30): the wa design is the
  // standard. globals.css keys on html:not([data-theme="old"]), so the new
  // design applies from the first paint with no flag (and ?theme=wa is the
  // same design); only ?theme=old switches back to the previous design,
  // which stays available behind that flag. Appearance only: no function,
  // storage, conversation or memory logic reads this.
  const [waTheme, setWaTheme] = useState(true);
  useLayoutEffect(() => {
    try {
      if (new URLSearchParams(window.location.search).get("theme") === "old") {
        document.documentElement.dataset.theme = "old";
        setWaTheme(false);
      } else {
        document.documentElement.dataset.theme = "wa";
      }
    } catch { /* a malformed URL keeps the standard design */ }
  }, []);
  /** カレンダー・履歴のメモ詳細「編集する」から開いた場合だけ、そのメモのエディタを開く（単位5）。 */
  const [noteInitialId, setNoteInitialId] = useState<string | undefined>(undefined);
  /**
   * 「記憶しました」カードの「詳細を見る」から開いた場合だけ、そのMemoryの詳細へ
   * 直接ジャンプするために使う（HistoryPanelのinitialMemoryId propへ渡す）。
   * 通常の↺ボタンから開く場合はundefinedのまま（従来どおりの挙動）。
   * HistoryPanelを閉じるたびに必ずundefinedへ戻す（次に↺ボタンから開いたときに
   * 古いジャンプ先が残らないようにするため）。
   */
  const [historyInitialMemoryId, setHistoryInitialMemoryId] = useState<string | undefined>(undefined);
  /**
   * スマホでソフトウェアキーボードが表示中かどうか。footer・下部アイコン行の
   * 余白圧縮だけに使う表示専用state（Vault/Memory等の既存ロジックには一切関係しない）。
   * PC幅ではCSS側（各所の`sm:`）が常にこのstateの値を上書きするため、たとえこのstateが
   * 誤ってtrueになってもPCの見た目には影響しない。
   */
  const [keyboardVisible, setKeyboardVisible] = useState(false);
  const scrollAnchorRef = useRef<HTMLDivElement>(null);
  /**
   * 会話スクロールのアンカー方式（UI修正 2026-12-02）で使う参照群。
   * - latestUserTurnElRef: 最新のuserターンのラッパー要素（送信時の上端寄せ先）。
   * - anchorPendingRef: handleSendが新しいuserターンを追加した直後だけtrueにし、
   *   次の描画でそのターンをmain上端へ寄せる合図（履歴からの開き直し等と区別する）。
   * - positionedConversationRef: 初期位置（末尾）への配置が済んだConversationのid。
   *   AIターンの追加など、同じ会話内でのturns増加で再配置しないために使う。
   * - anchorSpacerActive: 送信後、その会話の間だけmain末尾にスペーサーを出し、
   *   userターンを上端まで寄せるのに必要なスクロール量を確保する。
   * - anchorSpacerRef: スペーサー要素そのもの（高さの実測に使う）。
   * - anchorSpacerHeight: スペーサーの実測高さ（px）。未計測（null）の間だけ
   *   初回描画用フォールバック（calc(100dvh - 18rem)）で描く（FB-1対応、ラウンド2）。
   * - anchorSpacerNeededRef: 直近の実測で求めた必要量。配置effectが「現在のDOMの
   *   スペーサー高さで上端まで寄せきれるか」の判定に使う。
   */
  const latestUserTurnElRef = useRef<HTMLDivElement | null>(null);
  const anchorPendingRef = useRef(false);
  const positionedConversationRef = useRef<string | null>(null);
  const [anchorSpacerActive, setAnchorSpacerActive] = useState(false);
  const anchorSpacerRef = useRef<HTMLDivElement | null>(null);
  const [anchorSpacerHeight, setAnchorSpacerHeight] = useState<number | null>(null);
  const anchorSpacerNeededRef = useRef(0);
  /** 会話領域の先頭のロゴ。見えていない間だけヘッダーのホームボタンを出す（PC専用。スマホのホームは下部ナビに移した＝UI修正 2026-12-02。スマホの会話中はロゴを出さない）。 */
  const logoRef = useRef<HTMLDivElement>(null);
  const [logoVisible, setLogoVisible] = useState(true);
  useEffect(() => {
    const el = logoRef.current;
    if (showLaunchTree || !el || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => setLogoVisible(entry.isIntersecting));
    observer.observe(el);
    return () => observer.disconnect();
  }, [showLaunchTree]);
  const homeQuestionTextareaRef = useRef<HTMLTextAreaElement>(null);
  const startupConnectRanRef = useRef(false);
  const startupCaptureRanRef = useRef(false);
  const autoCaptureScheduledRef = useRef(false);
  const startupRecoveryCheckRanRef = useRef(false);
  /** 保存先の整合性の背景確認（読み取りだけ）。ビルド × Vaultごとに、正常と確定するまで。Settingsを開くこととは無関係。 */
  const recoveryDetectionRanRef = useRef(false);
  /** 実行中の確認があるVault世代（無ければnull）。手動の再確認と自動の再確認を重ねない。世代が変われば古い確認は止まる。 */
  const recoveryCheckInFlightRef = useRef<number | null>(null);
  /** 実行中の背景整合性確認そのもの。「確認する」は競合させず、この完了へ合流してから測る。 */
  const recoveryCheckPromiseRef = useRef<Promise<void> | null>(null);
  /** 確認実行中に押された「もう一度確認する」の待ち。走査は重ねず、終わり次第1回だけ再確認する。 */
  const recoveryRecheckQueueRef = useRef(new RecoveryRecheckQueue());
  const [recoveryRecheckQueued, setRecoveryRecheckQueued] = useState(false);
  /** 起動時の保存先復元・flushと、その後のbootstrap。「確認する」はこれらが落ち着く前に測らない。 */
  const startupVaultWorkRef = useRef<Promise<unknown> | null>(null);
  const startupBootstrapRef = useRef<Promise<unknown> | null>(null);
  /** 実行中の手動「確認する」そのもの。確認中の押し直しは新しい確認を始めず、ここへ合流する。 */
  const vaultStatusCheckInFlightRef = useRef<Promise<void> | null>(null);
  /**
   * 保存先表示の測定・結果の新しさの順序。手動確認の開始と結果確定で進める。
   * それより前に始まった背景確認が後から終わっても、手動確認の結果・測定を
   * 上書きして「確認する」へ戻さない（利用者の操作を無言で失わせない）。
   */
  const vaultStatusMeasureSeqRef = useRef(0);
  const [recoveryDetectionFailed, setRecoveryDetectionFailed] = useState(false);
  const [recoveryChecking, setRecoveryChecking] = useState(false);
  /** 直近の確定した（または保存中で未確定の）整合性確認の結果。種類・件数・理由の表示と、「修復する」の対象に使う。 */
  const [consistencyReport, setConsistencyReport] = useState<ConsistencyReport | null>(null);
  const [autoRepairOutcome, setAutoRepairOutcome] = useState<AutoRepairOutcome | null>(null);
  /** `autoRepairOutcome`が生じた時刻（結果と常に対で設定・消去する。Issue #70の表示条件用）。 */
  const [autoRepairOutcomeAt, setAutoRepairOutcomeAt] = useState<number | null>(null);
  /**
   * 直前の競合解決の結果テキストと、その結果が生じた時刻（Issue #70でSettingsPanelから引き上げ）。
   * ChatScreenで保持することで、設定を閉じても詳細な管理パネルでセッション中見られる。
   */
  const [conflictResult, setConflictResult] = useState<{ text: string; at: number } | null>(null);
  /** 保存待ち・未確定のときに自動で確認し直した回数（有限回）。 */
  const recoveryRecheckCountRef = useRef(0);
  /** 新保存基盤 Phase 3-8：Save Foundation Bootstrapを起動のたびに1回だけ呼ぶためのガード。 */
  const [appOutdated, setAppOutdated] = useState(false);
  const startupSaveFoundationBootstrapRanRef = useRef(false);
  const homePreferenceRanRef = useRef(false);
  /** ホームのルールボタンを最後に読み込んだ日付（午前4時区切り）。日付が変わったら読み直す。 */
  const homePreferenceDateRef = useRef<string | null>(null);
  /** ルールボタンで発動し、応答がまだ正常保存されていない送信。再試行でも同じルールを渡す。 */
  const pendingRuleActivationRef = useRef<PendingPreferenceRuleActivation | null>(null);
  /** 前提質問への回答で、応答がまだ正常保存されていない送信。再試行でも場面行を渡す（初回ターンのみ）。 */
  const pendingHomeQuestionRef = useRef<{ conversationId: string; questionId: string } | null>(null);
  /** setConversationを呼ぶ箇所では必ず同時に更新する、常に最新のconversationを指すref。 */
  const latestConversationRef = useRef(conversation);
  /** 会話を書き込む途中の処理（送信・会話の区切りの保存）。保存先の変更を取り込む前に終わりを待つ。 */
  const conversationWritesRef = useRef(new Set<Promise<unknown>>());
  /** 保存先の変更を取り込んでいる間だけtrue。古い画面状態から会話を書き戻す操作をこの間は始めない。 */
  const openConversationUpdatingRef = useRef(false);

  /**
   * Vault境界の安全性（Codexレビュー指摘H1〜H3対応）。
   *
   * 別Vaultへの切替中（handleConnectVaultの"different"経路）だけtrueになる。
   * useState版（isVaultSwitching、UIのdisabled表示・再レンダー用）とuseRef版
   * （isVaultSwitchingRef、非同期関数の中で「今まさに切替中か」を同期的に読むため。
   * setState後の再レンダーを待たずに、各handlerの冒頭ガードとして即座に参照できる）
   * の両方を常にセットで更新する。
   */
  const [isVaultSwitching, setIsVaultSwitching] = useState(false);
  const isVaultSwitchingRef = useRef(false);
  /**
   * Vault操作の排他（Codexレビュー指摘：Vault操作同士の競合防止）。
   *
   * isVaultSwitchingRefとは別の、より軽いロック。handleConnectVault/
   * handleReauthorizeVault/handleRestoreFromVaultの冒頭（folder picker・
   * requestPermission・DB書き込みの前）で即座に取得し、この3つが互いに同時実行
   * されないことだけを保証する。isVaultSwitchingRefのように会話送信やCapture等の
   * 通常操作までは止めない（folder pickerが開いている間、通常会話まで不必要に
   * 長時間止める設計は避ける、という判断）。
   * handleConnectVaultが実際に別Vaultへの切替（"different"）と判定した場合のみ、
   * この上にさらにisVaultSwitchingRefの重いロックを重ねて取得する。
   */
  const vaultOperationLockRef = useRef(false);
  /**
   * Android Vault問題（「保存先を変更」がVault切替の排他ロック取得を長時間
   * ブロックする）対応：現在実行中のbackground flush（`flushPendingToVaultInBackground`
   * が開始したもの）に紐づく`AbortController`。新しいbackground flushを開始する
   * たびに新しいControllerへ差し替える（同時に複数のbackground flushを走らせない
   * ため。詳細は`flushPendingToVaultInBackground`のコメント参照）。Vault切替の
   * 排他ロック（`runVaultSwitchExclusive`）を取得する直前に、`abortBackgroundFlushAndWait`
   * 経由でこのControllerへ`abort()`する。
   */
  const backgroundFlushAbortControllerRef = useRef<AbortController | null>(null);
  /**
   * 現在実行中のbackground flushそのもの（`flushPendingToVaultInBackground`が
   * 返すPromise）を保持する。`abortBackgroundFlushAndWait`は、abort signalを
   * 送るだけでなく、このPromiseがsettleする（＝flush側が現在処理中の1itemを
   * 最後まで終えてから早期returnし終える）まで待つことで、「abortしただけで
   * 旧flushがまだwithVaultWorldReadの共有ロックを保持している状態のまま、
   * 排他ロック（runVaultSwitchExclusive）を取りに行ってしまう」事故を防ぐ。
   */
  const backgroundFlushInFlightPromiseRef = useRef<Promise<void> | null>(null);
  /**
   * 軽量「外部の変更」検知フロー：起動時のLevel 1/2（`performVaultLightCheckDiscovery`）
   * の結果を保持する。UIには件数（`vaultLightCheckStatus`の"candidates-found".count）
   * しか出さないが、「確認する」（Level 3）を実行する際に、どのcandidate
   * （既知path・未知path）を読むべきかをこのrefから取り出す。Reactの再描画対象
   * ではない内部bookkeepingのためstateではなくrefにする。
   *
   * 安全性レビュー対応（H2）：`generation`はdiscovery開始時点の
   * `vaultGenerationRef.current`（Vault切替のたびに進む、同一タブ内のMemory
   * World世代）を保持する。「確認する」実行時、現在のgenerationと一致しない
   * 場合は古いVaultの候補を破棄する——排他ロックのepoch確認だけでは、同一タブ
   * 内でVault A→Bへ切り替えた後にtabVaultEpoch自体もBの値へ更新されてしまう
   * ため、「Aの時に見つけた候補をBへ適用してしまう」ことを検出できない
   * （epoch検査はcross-tab staleness用であり、この目的には使えない）。
   */
  const vaultLightCheckDiscoveryRef = useRef<{ discovery: VaultLightCheckDiscoveryResult; generation: number } | null>(
    null
  );
  /**
   * レビュー修正：`runVaultLightCheckInBackground`の多重起動防止。
   * `applyRestoredHandle`は通常パスとlegacy migrationパスの2箇所から呼ばれる
   * 分岐上、実行時には常にどちらか一方のみが呼ばれる設計だが、それに依存せず
   * この関数自体でも二重起動を防ぐ（React StrictModeでのeffect二重実行等の
   * 不測の再入も含め、安全側で保証する）。
   */
  const vaultLightCheckInFlightRef = useRef<Promise<void> | null>(null);
  /**
   * Android Vault問題（in-flight scanの協調的キャンセル）：現在実行中のrestore
   * candidate scanに紐づく`AbortController`。`startVaultRestoreScan`が新しいscanを
   * 開始するたびに新しいControllerへ差し替える。ユーザーが明示的にVault切替操作
   * （`handleConnectVault`／`recoverFromIncompleteSwitch`）を開始した瞬間、この
   * Controllerへ`abort()`することで、古いVaultのscanに「もう用済みなので早く
   * 終わってほしい」と伝える——H4の共有ロック・epoch・generationチェックは一切
   * 変更せず、あくまで「in-flight scanが共有ロック／pendingMemoryTasksRefを
   * 保持し続ける時間を、できるだけ短くする」ためだけの、タブローカルな最適化。
   * abortされたscanの部分結果は一切使用しない（scanVaultForRestore側が例外を
   * 投げ、呼び出し元はwrite phaseへ一切進まない）。
   */
  const vaultScanAbortControllerRef = useRef<AbortController | null>(null);
  /**
   * Android Vault問題（scan lifecycle順序の修正）：現在実行中のrestore candidate
   * scan（`startVaultRestoreScan`が返すPromise）そのものを保持する。
   * `checkForRestoreCandidate`は内部で例外を握りつぶすため常にresolveし、
   * このPromiseがresolveした時点で「scanVaultForRestore内の全collector
   * （Conversations/Memories/Sources、7431a80のPromise.allSettled構造）が
   * 完全に終了した」ことを意味する。Vault切替へ実際に進むことが確定した際、
   * `abortInFlightVaultScan`でabort signalを送るだけでなく、このPromiseを
   * 呼び出し元が`await`することで、「abortしただけで旧collectorがまだ動いている
   * 状態のまま新しいFSA I/O（ensureVaultSkeleton）を開始してしまう」事故を防ぐ
   * （詳細は`abortInFlightVaultScanAndWait`参照）。
   */
  const vaultScanInFlightPromiseRef = useRef<Promise<void> | null>(null);
  /**
   * Android Vault問題（scan要求の取りこぼし対策／world・generationとの紐付け）：
   * `startVaultRestoreScan`が呼ばれた時点で既に別のscanが実行中
   * （`vaultScanInFlightRef.current === true`、典型的にはabort直後の後片付け中）
   * だった場合に、最新の1件だけを保持しておく単一スロット（新しい大きなキュー
   * 機構は作らない）。同じ内容で複数回上書きされてよく、常に「最後に要求された
   * 1件」だけが意味を持つ。
   *
   * `generation`はこの要求がキューされた時点の`vaultGenerationRef.current`を
   * 記録する。実行中のscanが終了した直後（`finally`）にこれを再開する前に、
   * 「キューされた時点と今とでVault世代が変わっていないか」を必ず再確認し、
   * 変わっていれば（＝キューされた後にVault切替が実際に成立していた場合）
   * 古いworld向けの要求として破棄する（再開しない）。加えて、Vault切替へ
   * 実際に進むことが確定した時点（`abortInFlightVaultScan`呼び出し時）にも、
   * この時点までにキューされていた要求は無条件で破棄する（詳細は
   * `abortInFlightVaultScan`のコメント参照）。
   */
  const pendingVaultScanRequestRef = useRef<{
    handle: FileSystemDirectoryHandle;
    trigger: RestoreScanTrigger;
    generation: number;
  } | null>(null);
  /**
   * Android Vault問題（unmount後のscan再実行防止）：コンポーネントが
   * mountされているかどうかだけを表す最小限のref。`startVaultRestoreScan`の
   * `finally`でpending requestを再開する直前にこれを確認し、既にunmount済みなら
   * 新しいscanを開始しない（unmount後にReact state setter・IndexedDB書き込みを
   * 新規に走らせないため）。実行中のscan自体をunmount時に打ち切るかどうかは
   * 別問題（安全性への影響が無いため、今回は打ち切らない。詳細はこのrefの
   * cleanup箇所のコメント参照）。
   */
  const isMountedRef = useRef(true);
  /**
   * Android Vault問題（unmount後のscan再実行防止）：`isMountedRef`を管理する
   * 最小限のeffect。実行中のin-flight scan自体はここでは打ち切らない——scanは
   * （generation/signalチェック済みの）純粋な読み取り＋db.tsのtransaction内で
   * 完結するIndexedDB書き込みであり、Reactステートセッター（setRestoreCandidate
   * 等）呼び出し自体はReact 18以降unmount後は無害な無視で済むため、安全性への
   * 影響が無いと判断した。少なくともpending requestは確実に破棄する（unmount後に
   * 新しいscanを開始しないため）。
   *
   * Codexレビュー指摘対応：setup時に必ず`isMountedRef.current = true`へ戻す。
   * Strict Mode等でこのeffectがcleanup→再setupされた場合（開発時の意図的な
   * 二重実行、または将来的な再mount）に、cleanupで一度falseにされたまま
   * trueへ戻らず、以後`startVaultRestoreScan`が常に「unmount済み」と誤認して
   * 何もしなくなる事故を防ぐ。
   */
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      pendingVaultScanRequestRef.current = null;
    };
  }, []);
  /**
   * Vault境界の安全性（H4：複数タブ間でのVault privacy boundary）。
   *
   * 別タブでのVault切替をBroadcastChannel経由で検知した場合にtrueになる、UX表示専用の
   * state（安全性の根拠には使わない。実際の保護はwithVaultWorldRead/runVaultSwitchExclusive
   * が、操作の直前に共有IndexedDBのactiveVaultEpochを読み直して判定する。通知が届かない
   * 場合＝タブがsleep中等でも、次に何か操作しようとした瞬間にStaleVaultTabErrorとして
   * 検出される）。trueになったら、Memory World系の新規操作（送信・Capture・Reflection・
   * Connect・Import・Restore・Vault操作）をUI上でも止め、「別のタブで保存先が変更され
   * ました。再読み込みしてください」という趣旨のバナーを表示する。自動リロードはしない
   * （入力中の下書きを保護するため。ユーザー操作でのリロードのみ）。
   */
  const [crossTabStale, setCrossTabStale] = useState(false);
  /**
   * 起動時のVault初期化が終わる前（tabVaultEpoch未確定かつvaultStatus==="checking"）に、Memory World操作が
   * 拒否された場合の一時的な案内。crossTabStale（実際の別タブ切替・epoch不一致）とは別物。表示は
   * `vaultStatus === "checking"`の間だけ（下のバナー参照）なので、初期化が終われば自動的に消える。
   */
  const [vaultPreparingNotice, setVaultPreparingNotice] = useState(false);
  const [willContextStopped, setWillContextStopped] = useState(false);
  // 非同期に遅れて呼ばれるhandleStaleVaultTabErrorが、古いrenderのvaultStatusを見ないよう、最新値をrefへ持つ。
  const vaultStatusRef = useRef<VaultStatus>("checking");
  useEffect(() => {
    vaultStatusRef.current = vaultStatus;
  }, [vaultStatus]);

  useEffect(() => {
    const unsubscribe = subscribeVaultSwitchNotifications((epoch) => {
      const myEpoch = getTabVaultEpoch();
      if (myEpoch !== null && epoch !== myEpoch) {
        setCrossTabStale(true);
      }
    });
    return unsubscribe;
  }, []);

  /**
   * Memory World（Conversation/MemoryObject/Source等）へ影響しうる非同期処理
   * （Capture/Reflection/Connect/Source保存/問いかけ生成等）を、実行中の間だけ
   * このSetへ入れておく。Vault切替時、新規開始を止めた後にこのSetが空になるまで
   * `Promise.allSettled`で待つことで、「flush開始後に新しい未同期データが発生する」
   * （H3）・「切替後に旧処理が完了して共有IndexedDBへ書き戻す」（H2）を防ぐ。
   * trackMemoryTask/beginMemoryTaskの2つのヘルパーがこのSetへの出し入れを行う
   * （呼び出し側は個別にSetを操作しない）。
   */
  const pendingMemoryTasksRef = useRef(new Set<Promise<unknown>>());
  /**
   * Vault切替の「世代」。切替を確定させる直前（旧Memory World由来のReact stateを
   * resetする直前）にインクリメントする。pending task待ち（上記）が主対策であり、
   * これはその保険：待ちきれなかった・追跡漏れの非同期処理が、古い世代のまま
   * React state（conversation等）へ書き戻そうとした場合に、書き込み直前で
   * 世代が一致するかを確認して破棄させる（保存が必要な未同期データそのものを
   * 捨てるわけではなく、あくまで「今の画面に古いVaultの内容を表示させない」ための
   * 最終防御。IndexedDB/Vaultへの保存自体はpending task待ちで守る）。
   */
  const vaultGenerationRef = useRef(0);
  // 統一材料選定器の作業集合（会話内限定。第2段階・第2単位）。
  // 実配送接続は標準ON（2026-12-30全部オン標準化）。?materialSelection=0 でこのブラウザだけ従来配送に戻せる。
  const materialSelectionWorkingSetRef = useRef(new Map<string, string[]>());

  /**
   * 既に開始されている非同期処理（Promise）を、完了/失敗のどちらでも自動的に
   * pendingMemoryTasksRef から取り除かれる形で追跡する。呼び出し元は返り値を
   * そのまま使ってよい（await・戻り値の型ともに元のpromiseと同じ）。
   */
  function trackMemoryTask<T>(promise: Promise<T>): Promise<T> {
    pendingMemoryTasksRef.current.add(promise);
    const cleanup = () => {
      pendingMemoryTasksRef.current.delete(promise);
    };
    promise.then(cleanup, cleanup);
    return promise;
  }

  /**
   * trackMemoryTaskの「関数内から自分自身を登録する」版。呼び出し元は処理の冒頭で
   * `const endTask = beginMemoryTask();`しておき、既存のtry/finally（無ければ追加する）の
   * finallyで必ず`endTask();`を呼ぶこと（handleSend/handleEndConversation/
   * handleEndSession等、複数のreturn経路を持つ関数はfinallyでの解放が安全）。
   */
  function beginMemoryTask(): () => void {
    let resolveFn: () => void = () => {};
    const marker = new Promise<void>((resolve) => {
      resolveFn = resolve;
    });
    pendingMemoryTasksRef.current.add(marker);
    return () => {
      pendingMemoryTasksRef.current.delete(marker);
      resolveFn();
    };
  }

  /**
   * Vault境界の安全性（Codexレビュー指摘High-1対応）：pendingMemoryTasksRefが
   * 「本当に空になるまで」drainする。
   *
   * 1回だけ`Promise.allSettled([...pendingMemoryTasksRef.current])`を呼ぶ設計だと、
   * 「Capture実行中 → 待機開始 → Captureがその終了直前にConnect/revisitPrompt生成を
   * 新しくpending登録 → 最初のallSettledはCapture自身の完了だけで解決 → 子task
   * （Connect/revisitPrompt）が待たれないまま残る」という取りこぼしが起こる
   * （connectConversationBoundary/enqueueRevisitPromptGenerationは、親であるCaptureの
   * 処理内で同期的にpendingMemoryTasksRefへ追加されるため、親のPromiseが解決する
   * 直前には既にSetへ入っている＝が、`Promise.allSettled([親])`は親のPromiseだけを
   * 見ており、Setに新しく入った子までは自動的に待たない）。
   *
   * ここではwhileループで「集合のスナップショットを取って待つ→また残っていれば
   * 次のスナップショットを取って待つ」を、Setが空になるまで繰り返す。busy loopには
   * ならない：ループの各周は必ず本物の非同期待機（Promise.allSettled）を経由し、
   * 待つ対象が無くなった瞬間にだけ即座にfalseで返る。
   *
   * レース（「pendingが0になった直後に新規taskが登録される」）について：この関数を
   * 呼ぶのは必ずisVaultSwitchingRef（重いロック）取得後であり、trackMemoryTask/
   * beginMemoryTaskの全呼び出し元（handleSend・handleEndConversation・
   * handleEndSession・handleSwitchPersona・handleGoToTop・handleRestoreFromVault・
   * handleReauthorizeVault・起動時Connect/Captureキャッチアップ・Import保存等）は
   * いずれも冒頭でisVaultSwitchingRef.currentを確認し、trueなら何も登録せずに
   * 早期returnする。ロック成立後にpendingMemoryTasksRefへ新規追加されうるのは、
   * 「既にロック成立前から実行中だった処理が、その内部で（connectConversationBoundary・
   * enqueueRevisitPromptGeneration・checkForRestoreCandidateのように）子task を
   * 追加する」場合だけであり、これは常に「既に待機対象になっている親task」の
   * 子として登録されるため、whileループの次周で必ず拾われる（この関数の呼び出し元が
   * 新たに増える＝ロックの外から新規top-levelなtaskが増えることはない）。
   *
   * `deadline`（Date.now()基準のミリ秒）を過ぎても収束しない場合はtrueを返す
   * （フェイルセーフ）。呼び出し元は「タイムアウトしたから安全確認なしでclearへ進む」
   * のではなく、必ず「切替を中止・旧Vaultを維持・ロック解除・エラー表示」の側へ倒すこと。
   *
   * 実装上の注意（検証で見つけた不具合の修正）：単に「ループの先頭でdeadlineを見る」
   * だけだと、1周の`Promise.allSettled(tasks)`自体がdeadlineをまたぐほど長時間かかる
   * task（例：締切100msに対して300msかかるtask）に対して機能しない（allSettled自体は
   * 締切を知らないため、そのtaskが実際に終わるまでその1周を抜けられず、結果として
   * 締切を大きく超過してから初めて次周のdeadlineチェックに到達してしまう）。
   * これを防ぐため、各周の`Promise.allSettled(tasks)`を「残り時間で発火するタイマー」と
   * `Promise.race`させ、締切に達した時点でtrueを返せるようにしている
   * （タイマーに負けた場合でも、allSettled自体の完了は裏で続くだけで実害は無い）。
   */
  async function drainPendingMemoryTasks(deadline: number): Promise<boolean> {
    while (pendingMemoryTasksRef.current.size > 0) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return true;
      const tasks = [...pendingMemoryTasksRef.current];
      const timedOutThisRound = await Promise.race([
        Promise.allSettled(tasks).then(() => false),
        new Promise<boolean>((resolve) => {
          window.setTimeout(() => resolve(true), remaining);
        }),
      ]);
      if (timedOutThisRound) return true;
    }
    return false;
  }

  /**
   * Vault境界の安全性（H4対応）：withVaultWorldRead等がスローする
   * StaleVaultTabError／IncompleteVaultWorldErrorを捕捉した場合の共通処理。
   * 呼び出し元のほぼ全て（既存の多数のcatch節）がこの1関数を経由するため、
   * ここで両方のエラー型を区別して適切なUI状態へ倒す（個々の呼び出し元を
   * 書き換える必要が無い）。
   * - StaleVaultTabError：別タブが切り替えた"だけ"（このworld自体は正常）。
   *   crossTabStaleバナーを表示する（再読み込みで直る）。
   * - IncompleteVaultWorldError：journal不整合（このworld自体が不確定）。
   *   vaultStatusを"incomplete-switch"へ設定する（再読み込みでは直らない。
   *   専用recoveryが必要）。
   * どちらかを処理した場合はtrueを返す（呼び出し元は、既存のエラー表示処理を
   * 上書きせずそのままreturnすること）。どちらでもない場合はfalseを返す
   * （既存のcatch処理へそのまま委ねる）。
   */
  function handleStaleVaultTabError(error: unknown): boolean {
    if (error instanceof StaleVaultTabError) {
      // 起動時のVault初期化が終わる前の拒否は、別タブの切替ではない。crossTabStaleにせず、一時的な準備中案内にする
      // （操作自体は、withVaultWorldReadが既に拒否している＝fail-closedのまま）。
      if (isVaultStartupInProgress(getTabVaultEpoch(), vaultStatusRef.current)) {
        console.warn("[Tsumugi] Memory World operation refused: the vault is still being prepared.", error);
        setVaultPreparingNotice(true);
        return true;
      }
      console.error("[Tsumugi] Memory World operation refused: this tab is stale relative to the active vault.", error);
      setCrossTabStale(true);
      return true;
    }
    if (error instanceof IncompleteVaultWorldError) {
      console.error("[Tsumugi] Memory World operation refused: the vault switch journal is incomplete.", error);
      setVaultStatus("incomplete-switch");
      return true;
    }
    return false;
  }

  /**
   * Android Vault問題（「保存先を変更」ボタン無反応）対応：接続・再許可が成立した
   * 直後（`setVaultStatus("connected")`の直後）、未同期データのVault flushを
   * `handleConnectVault`/`handleReauthorizeVault`本体からawaitせず、background
   * （fire-and-forget）で行う。
   *
   * 背景：`vaultOperationLockRef`（handleConnectVault/handleReauthorizeVault/
   * handleRestoreFromVaultの3つが共有する排他ロック）は、以前はflush完了までずっと
   * 保持されていた。一方UIは`setVaultStatus("connected")`の時点で即座に
   * 「変更する」ボタンをdisabledではない状態で再表示するため、その後flushが
   * 完了するまでの間（Android実機でVault write 1回が8〜11秒かかることもあり、
   * 未flush件数次第では長時間）、ボタンを押してもvaultOperationLockRef.currentが
   * まだtrueのままhandleConnectVault冒頭で無音でreturnされてしまい、「見た目は
   * 押せるが実際には反応しない」状態になっていた。この関数はflushをawaitしない
   * ことで、呼び出し元（handleConnectVault/handleReauthorizeVault）がすぐ
   * リターンしvaultOperationLockRefを速やかに解放できるようにする。
   *
   * 安全性（既存の仕組みに新しいロック機構を追加しない）：
   * - H4（cross-tab）：flush本体は引き続き`withVaultWorldRead`で包む。共有ロックを
   *   保持している間、別タブ・別操作からの`runVaultSwitchExclusive`（排他ロック）は
   *   Web Locks APIの仕様上、このflushが共有ロックを解放するまで実際にfnを実行
   *   できない。そのため、backgroundにしても「flush完了前に別Vaultへの切替が
   *   commitされてしまう」ことは起こり得ない（この保証はReact state/refの
   *   タイミングに依存しない、ブラウザ側のロック機構そのものが提供する）。
   * - 同一タブ（same-tab）：`beginMemoryTask()`でこのflushをpendingMemoryTasksRefへ
   *   同期的に登録する。これにより、直後に別Vaultへの切替（"different"分岐）が
   *   開始された場合、その`drainPendingMemoryTasks`が既存の設計通りこのflushの
   *   完了を待ってからIndexedDB clear／commitへ進む（新しい待機機構は追加せず、
   *   既存のpendingMemoryTasksRef/drainPendingMemoryTasksの仕組みにそのまま乗る）。
   *   登録は`await`を挟まず同期的に行うため、呼び出し元がreturnし
   *   vaultOperationLockRefを解放した時点で、既にこのタスクはSetへ入っている
   *   （取りこぼしは無い）。
   * - 上記2つの結果として、「backgroundでflush中に別Vaultへ切り替えた場合に
   *   古いhandleへ誤って書き込み続ける」ことは無い：切替のexclusiveロックのfn
   *   （epoch更新・IndexedDB clear・新handle保存）は、このflushが完全に終わる
   *   （＝共有ロックを解放する）までブラウザのロック機構によって実行されない。
   * - sync ledger／retry：flush自体（`flushPendingToVault`）・台帳
   *   （markVaultSynced/isAlreadySyncedToVault）・History Index更新は無変更。
   *   このflushが丸ごと失敗しても、該当itemは未同期のまま残り、次回のflush
   *   （次回接続時等）で自然に再試行される（既存のretry方針のまま）。
   * - エラー処理：`StaleVaultTabError`/`IncompleteVaultWorldError`は
   *   `handleStaleVaultTabError`で既存のUI状態（crossTabStale等）へ反映する。
   *   それ以外の失敗はconsole.errorに残すのみ（呼び出し元は既に「接続成功」の
   *   UIを表示済みのため、background同期の失敗を接続失敗として見せない）。
   *
   * Vault切替優先化（追加対応）：background flushが`withVaultWorldRead`の共有
   * ロックを長時間保持し続けると、直後にユーザーが別Vaultへ切り替えようとした際、
   * `runVaultSwitchExclusive`（排他ロック）の取得がそのflush完了までブロックされ
   * うる（Web Locks APIの仕様上、共有ロック保持中は排他ロックのfnが呼ばれない
   * ため）。これ自体はH4の安全性としては正しい（切替中に古いflushが割り込まない）
   * が、UI応答性の観点では「Vault切替操作をbackground flushより優先する」ことが
   * 目標のため、`abortBackgroundFlushAndWait`（下記）を新設し、切替の排他ロックを
   * 取得する直前に呼ぶことで、flushに現在処理中の1itemだけ完了させて早期終了させ、
   * 共有ロックを速やかに解放させる。
   */
  function flushPendingToVaultInBackground(handle: FileSystemDirectoryHandle): void {
    // 同時に複数のbackground flushを走らせない：直前のbackground flush
    // （前回のconnect/reauthorize由来で、まだ終わっていないかもしれない）への
    // 参照をここで退避してから、新しいcontroller/promiseで同期的に即座に
    // 上書きする（awaitを挟まないため、この関数の呼び出しが短時間に重なっても
    // 取りこぼしなく直列化できる）。
    const previousController = backgroundFlushAbortControllerRef.current;
    const previousInFlight = backgroundFlushInFlightPromiseRef.current;
    const controller = new AbortController();
    backgroundFlushAbortControllerRef.current = controller;
    const endTask = beginMemoryTask();
    setVaultFlushing(true);
    const runPromise = (async () => {
      // 直前のbackground flushがまだ残っていれば、まずそれを中断し、現在処理中の
      // 1itemが終わってPromiseがsettleするまで待ってから、このflushの本体を
      // 開始する（whole-item boundaryはflushPendingToVault側のsignal判定が
      // 保証するため、ここでは中断→待つだけでよい）。
      previousController?.abort();
      if (previousInFlight) {
        await previousInFlight.catch(() => {});
      }
      try {
        const flushResult = await withVaultWorldRead(() => flushPendingToVault(handle, "background", controller.signal));
        setVaultHoldReasons(flushResult.heldCount > 0 ? flushResult.heldByReason : null);
        // 中断されたflushの集計は途中経過のため「測定済み」にしない（未測定と、保留0件の測定は別）。
        setVaultHoldMeasure(controller.signal.aborted ? { measured: false, count: 0 } : { measured: true, count: visibleHoldCount(flushResult.heldByReason) });
        // Issue #69：flushで台帳が同期済みになったentryを、このセッションのうちに
        // outbox reconcileでも結論する（従来は次回起動のBootstrapまでpendingのまま
        // 残った）。中断されたflushでは駆動しない。Vault切替の最終flushは対象外
        // （切替の安全条件には触れず、新Vault側の接続後flushで駆動される）。
        // 駆動中にこのflushが中断された場合（次のflush・状態確認・競合解消が
        // settleを待っている場合）は、reconcileをentryの境目で止めてrunPromiseを
        // 早く終わらせる。中断に応えないと、settle待ち側の20秒予算を使い切り、
        // 何も問題が無いのに「確認できませんでした」になる（PR #75レビュー対応）。
        // 止めた分のentryはpendingのまま残り、次の駆動／起動で収束する。
        if (!controller.signal.aborted) {
          await withVaultWorldRead(() => driveOutboxReconcileInSession(handle, () => controller.signal.aborted));
        }
        // 入り口再編・単位4-3：flush完了が旧世代掃除の主トリガ（Capture着地後の
        // 投影確定後にゲート判定して旧世代を物理削除する。worklistが空なら何もしない）。
        if (!controller.signal.aborted) {
          void runNoteCleanup({ kind: "ready", root: handle }).catch(() => {});
        }
      } catch (error) {
        if (!handleStaleVaultTabError(error)) {
          console.error("[Tsumugi] background vault flush failed (will retry on next flush):", error);
        }
      } finally {
        endTask();
        // `controller`（このflush呼び出し内でのみ生成された、自己参照の無い変数）の
        // 一致だけで両refのクリアを判定する。backgroundFlushAbortControllerRef／
        // backgroundFlushInFlightPromiseRefは常にこの関数内で同期的に対で更新される
        // ため、controllerが一致すればpromise refも必ずこのrunPromise自身を指して
        // いる（`runPromise`自身をこの中で参照すると、TypeScriptの
        // 「使用前に代入」エラーになるため、あえて`controller`だけで判定する）。
        if (backgroundFlushAbortControllerRef.current === controller) {
          backgroundFlushAbortControllerRef.current = null;
          backgroundFlushInFlightPromiseRef.current = null;
          setVaultFlushing(false);
        }
      }
    })();
    backgroundFlushInFlightPromiseRef.current = runPromise;
  }

  /**
   * 軽量「外部の変更」検知フロー：Level 1（既知path metadata確認）＋Level 2
   * （path-onlyのdirectory walk）を起動時にfire-and-forgetで実行する。
   * `resyncVaultRegistry`（full resync）は絶対に呼ばない。既存の
   * `flushPendingToVaultInBackground`と同じ安全パターン——`beginMemoryTask`で
   * Vault切替の収束待ち（`drainPendingMemoryTasks`）に登録しつつ、
   * `withVaultWorldRead`の共有ロックで包む——を踏襲する。Level 1/2はbody I/Oを
   * 行わない軽量な処理のため、flushのようなAbortController経由の協調的
   * キャンセル（早期preemption）は設けていない——Vault切替時は
   * `drainPendingMemoryTasks`がこの処理の完了を待つだけで足りると判断した
   * （切替を著しく遅らせるほど重い処理ではないため）。
   *
   * 候補が1件も無ければReact stateには一切触れない（`vaultLightCheckStatus`は
   * "idle"のまま、Settingsには何も表示されない）。
   */
  /**
   * 実機不具合対応（外部変更UX修正）：起動直後のHOLD通知（`vaultHoldReasons`）等、
   * Settings外の通知がlight-checkの完了より先に表示されるケースがあっても、
   * Settingsを開けば必ず「今まさに確認している」ことが分かるよう、
   * `announce`の値に関わらず開始直後に`"checking"`を表示する（以前は
   * announce===trueの手動再実行時にしか表示していなかった。これが
   * 「設定画面を開いても外部の変更○件が出ていなかった」実機報告の一因）。
   * 候補が0件だった場合も、以前は起動時（announce===false）は状態を一切
   * 変えず暗黙に"idle"のままにしていたが、"checking"を必ず表示するように
   * なった以上、完了時も必ず"idle"へ戻す（"checking"のまま残さない）。
   *
   * `announce`は、通信/読み取り失敗時にエラーバナーを出すかどうかにのみ残す
   * ——起動時の一時的な失敗（次回起動時に再試行される）まで毎回エラー表示
   * すると煩わしいため、起動時はconsole.errorのみに留め、手動再実行時
   * （「もう一度確認する」）だけエラーを表示する。
   */
  /**
   * 進行中のbackground flushの完了を、中断せずに待つ（Level 3の自動分類の前に、内部の書き込みを落ち着かせる）。
   * 待ち切れなかった場合はfalse（分類へ進まず、未測定のままにする）。
   */
  async function waitForBackgroundFlushToSettle(timeoutMs: number): Promise<boolean> {
    const inFlight = backgroundFlushInFlightPromiseRef.current;
    if (inFlight) {
      const settled = await Promise.race([
        inFlight.catch(() => {}).then(() => true),
        new Promise<boolean>((resolve) => {
          window.setTimeout(() => resolve(false), timeoutMs);
        }),
      ]);
      if (!settled) return false;
    }
    return !(await waitForVaultWrites(timeoutMs)).timedOut;
  }

  function runVaultLightCheckInBackground(handle: FileSystemDirectoryHandle, announce = false, preserveManualResult = false): void {
    if (vaultLightCheckInFlightRef.current) return; // 多重起動防止（レビュー修正）
    const endTask = beginMemoryTask();
    // 安全性レビュー対応（H2）：discovery開始時点のVault世代を記録する。
    const generation = vaultGenerationRef.current;
    // 起動時・接続時の背景確認は、手動「確認する」の結果より新しい情報では
    // ない。手動確認が先に終わっていたら、その結果と測定を消さず、こちらの
    // 表示反映だけを捨てる（処理自体と副作用は従来どおり行う）。保存先を
    // 変えた操作の後の再計測では、古い結果を消す従来の扱いを維持する。
    const manualResult = vaultStatusCheckRef.current;
    const preserve = preserveManualResult && manualResult.kind === "ready" && manualResult.generation === generation;
    if (!preserve) {
      setVaultLightCheckStatus({ kind: "checking" });
      setVaultMeasure(null); // 測定し直している間は未測定
      setVaultStatusCheck((current) => (current.kind === "ready" ? { kind: "idle" } : current));
    }
    // この背景確認より後に手動「確認する」が始まる／結果が確定したら、こちらの
    // 表示反映は古いものとして捨てる（手動確認の結果を「確認する」へ戻さない）。
    const measureSeq = vaultStatusMeasureSeqRef.current;
    const supersededByManualCheck = () => preserve || measureSeq !== vaultStatusMeasureSeqRef.current;
    let run!: Promise<void>;
    run = (async () => {
      try {
        const discovery = await withVaultWorldRead(() => performVaultLightCheckDiscovery(handle));
        if (generation !== vaultGenerationRef.current) return; // Vault切替済み：この結果は使わない
        const count = countVaultLightCheckCandidates(discovery);
        let measure: LightCheckMeasure = lightCheckMeasureFrom(discovery, null);
        let autoClassified = false;
        // 候補が少数なら、Level 3まで読み取り専用で自動分類する（Tsumugi管理外のMarkdownだけで
        // 「外部の変更がある可能性があります」が出続けないように）。候補が多い場合は自動分類せず、
        // 「確認する」にする。
        if (count === 0 && discovery.readFailedCandidates.length === 0) {
          // 候補ゼロでは分類末尾のSource確認へ到達しないため、正常経路の
          // 確認だけを明示的に行う。再起動で無効化された確認済み集合を
          // ここで再構築し、保留中のメモ由来Memoryを自動再開する。
          if (await waitForBackgroundFlushToSettle(VAULT_SWITCH_SETTLE_TIMEOUT_MS)) {
            if (generation !== vaultGenerationRef.current) return;
            const confirmed = await withVaultWorldRead(
              () => confirmNoteSourcesAfterZeroCandidateLightCheck(handle, discovery)
            );
            if (generation !== vaultGenerationRef.current) return;
            if (confirmed.length > 0) {
              flushPendingToVaultInBackground(handle);
              // 確認完了で保留が解けたメモ由来Memoryを履歴へ反映する
              bumpHistoryRefreshToken();
            }
          }
        } else if ((count > 0 || discovery.readFailedCandidates.length > 0) && count <= VAULT_STATUS_AUTO_CLASSIFY_LIMIT) {
          if (await waitForBackgroundFlushToSettle(VAULT_SWITCH_SETTLE_TIMEOUT_MS)) {
            if (generation !== vaultGenerationRef.current) return;
            const result = await withVaultWorldRead(() => classifyVaultLightCheckCandidates(handle, discovery));
            if (generation !== vaultGenerationRef.current) return;
            // 分類で自動適用した削除マーカーのVault側残りは計画再開で消す（単位4-4）。
            void autoResumeNoteDeletions({ kind: "ready", root: handle })
              .then((r) => { if (r.resumed > 0) bumpHistoryRefreshToken(); })
              .catch(() => {});
            // 削除マーカー・削除overlayの自動適用を履歴へ通知する。履歴を開いた
            // まま背景で伝播が確定しても、古いカード・本文を残さない
            // （PR #128 Codex P2）。
            bumpHistoryRefreshToken();
            measure = lightCheckMeasureFrom(discovery, result.counts);
            autoClassified = true;
            if (!supersededByManualCheck()) {
              if (unresolvedLightCheckCount(result.counts) > 0) {
                vaultLightCheckDiscoveryRef.current = { discovery, generation };
                setVaultLightCheckStatus({ kind: "classified", result, generation });
              } else {
                vaultLightCheckDiscoveryRef.current = null;
                setVaultLightCheckStatus({ kind: "idle" });
              }
            }
          }
        }
        if (!autoClassified && !supersededByManualCheck()) {
          if (count > 0) {
            vaultLightCheckDiscoveryRef.current = { discovery, generation };
            setVaultLightCheckStatus({ kind: "candidates-found", count });
          } else {
            setVaultLightCheckStatus({ kind: "idle" });
          }
        }
        // RegistryとIndexedDBの必要な差（既に読める情報の突き合わせ。保存先の全走査はしない）。
        let diff: RegistryIdbDiff | null = null;
        try {
          diff = await withVaultWorldRead(() => computeRegistryIdbDiff(handle));
        } catch (diffError) {
          if (handleStaleVaultTabError(diffError)) return;
          console.error("[Tsumugi] failed to measure registry/local difference:", diffError);
        }
        if (generation !== vaultGenerationRef.current) return;
        if (!supersededByManualCheck()) setVaultMeasure({ generation, lightCheck: measure, diff });
      } catch (error) {
        if (handleStaleVaultTabError(error)) return;
        console.error("[Tsumugi] background vault light check failed (will retry on next launch):", error);
        if (supersededByManualCheck()) return;
        if (announce) {
          setVaultLightCheckStatus({ kind: "error", message: "外部の変更を確認できませんでした。" });
        } else {
          setVaultLightCheckStatus({ kind: "idle" });
        }
      } finally {
        endTask();
        // 手動確認に譲った場合も「確認しています…」だけを残さない
        // （手動確認が設定した分類結果などはそのまま残す）。
        if (supersededByManualCheck()) {
          setVaultLightCheckStatus((current) => (current.kind === "checking" ? { kind: "idle" } : current));
        }
        if (vaultLightCheckInFlightRef.current === run) vaultLightCheckInFlightRef.current = null;
      }
    })();
    vaultLightCheckInFlightRef.current = run;
  }

  /**
   * Vault切替（`runVaultSwitchExclusive`＝排他ロック取得）の直前に必ず呼ぶこと。
   * 現在in-flightのbackground flushがあれば中断シグナルを送り、そのflushが
   * （現在処理中の1itemを最後まで終えてから）実際にPromiseをsettleさせるまで
   * 待つ。in-flightなbackground flushが無ければ即座に解決する。
   *
   * これにより、`withVaultWorldRead`の共有ロックが速やかに解放され、直後の
   * `runVaultSwitchExclusive`（排他ロック）取得が、残りの未flush件数ぶんではなく
   * 「現在処理中だった最大1item分」の待ちだけで済むようになる（H4のロック名・
   * epochロジック・sync ledger・History Index更新ロジックはいずれも無変更）。
   *
   * 実機不具合対応（Android light-check確認停止）：`timeoutMs`は省略可能。
   * 省略時（Vault切替系の既存呼び出し元）は**無期限**に待つ——これは
   * 意図的な安全側の挙動である。File System Access APIの単発I/O
   * （`getFileHandle`/`getFile`/`writeFileInDir`等）はcancelできないため
   * （MDN仕様確認済み、本ファイル内の既存コメント多数を参照）、abort()した
   * ところで現在処理中のI/Oそのものは止まらない。Vault切替系がここで
   * 待ち切らずに先へ進むと、まだ完了していないflush writeと並行して
   * IndexedDBの早期clear等が走り、データが失われる実害のある経路になる
   * （実機で確認済みの重大な問題、既存コメント参照）ため、Vault切替系の
   * 呼び出し元は無期限待機のままにする（今回変更しない）。
   *
   * 一方、light-check確認（`handleConfirmVaultLightCheck`、L3直前の安定境界）
   * だけは`timeoutMs`を渡せるようにした。classifyは読み取り専用で何も
   * 書き換えないため、「待っても安全側にclassifyへ進まず中止する」ことが
   * 許容できる——Vault切替のような取り消せない副作用が無いため。timeoutしても
   * 裏のflush自体（`backgroundFlushInFlightPromiseRef`が指す既存Promise）は
   * 中断されず、そのまま自然に完了する（このI/O自体をcancelする手段が無いのは
   * 変わらないため）。呼び出し元が単にこの待機を諦めて`classify`を呼ばずに
   * 中止するだけであり、「危険なwriteを裏で継続させたままclassifyだけ進める」
   * という禁止されたPromise.race方式ではない。
   */
  function abortBackgroundFlushAndWait(timeoutMs?: number): Promise<{ timedOut: boolean }> {
    const inFlight = backgroundFlushInFlightPromiseRef.current;
    backgroundFlushAbortControllerRef.current?.abort();
    if (!inFlight) return Promise.resolve({ timedOut: false });
    const settled: Promise<{ timedOut: boolean }> = inFlight.catch(() => {}).then(() => ({ timedOut: false }));
    if (timeoutMs === undefined) return settled;
    return Promise.race([
      settled,
      new Promise<{ timedOut: boolean }>((resolve) => {
        window.setTimeout(() => resolve({ timedOut: true }), timeoutMs);
      }),
    ]);
  }

  /**
   * Vault境界の安全性：別Vaultへ切り替える直前に、旧Memory World由来のReact state/refを
   * まとめて初期化する（H1対応：Aのconversation stateがBへ保存されるのを防ぐ）。
   * API key・chatProvider・テーマ・キーボード表示状態等、Memory Worldに属さない
   * 端末設定・UI設定は対象に含めない（意図的に触れない）。
   */
  function resetMemoryWorldState() {
    // Entry Type / Persona分離（2026-10-01）：Vault切替時も、ユーザーが既に確定している
    // entryType（state）をそのまま引き継ぐ（personaと同じ扱い。entryConfirmed自体は
    // ここでは変更しないため、entry画面へは戻らない）。
    const freshConversation = createConversation(persona, entryType);
    setConversation(freshConversation);
    latestConversationRef.current = freshConversation;
    setMemoryObjects([]);
    setEndedConversationMemories(null);
    setEndingConversation(false);
    setSessionCapturedMemories([]);
    setStreamingText("");
    setBusy(false);
    setCaptureStatus("idle");
    setSendStatus("idle");
    setInterruptedConversation(null);
    setReflectionStatus("idle");
    setReflectionText("");
    setRestoreCandidate(null);
    setRestoreStatus("idle");
    setVaultRestoreStatus({ kind: "idle" });
    setLegacyCleanupStatus({ kind: "idle" });
    setLocalOnlyStatus({ kind: "idle" });
    setOrphanStatus({ kind: "idle" });
    // M1/M2対応：Vault世代（world）が変わった以上、古いconfirmed set・resume用の中断表示は
    // もう有効ではない（`applyRecovery`自体もworld不一致でconfirmation-expired/resumeOnly拒否に
    // なるが、UI側の古い表示自体も先に破棄し、新worldで古い「再確認して続ける」が残らないようにする）。
    setRecoveryStatus({ kind: "idle" });
    recoveryDetectionRanRef.current = false;
    setRecoveryDetectionFailed(false);
    setRecoveryChecking(false);
    setConsistencyReport(null);
    setAutoRepairOutcome(null);
    setAutoRepairOutcomeAt(null);
    setConflictResult(null);
    recoveryRecheckCountRef.current = 0;
    setLegacyHeldCleanupStatus({ kind: "idle" });
    setVaultMeasure(null);
    setVaultHoldMeasure({ measured: false, count: 0 });
    setVaultStatusCheck({ kind: "idle" });
    setVaultStatusCheckedAt(null);
    setHomeQuestion(null);
    setHomeQuestionInput("");
    setHomeRules([]);
    homePreferenceRanRef.current = false;
    setHistoryInitialMemoryId(undefined);
    setHistoryOpen(false);
    setImportOpen(false);
    setLaunchTreeSignals(null);
    setEntryConfirmed(false);
    setInputResetKey((key) => key + 1);
    // 安全性レビュー対応（H2）：Vault世代が変わる際、旧Vaultに対する軽量「外部の変更」
    // 検知の状態（discovery/classification結果を含む）を必ず初期化する。
    // vaultGenerationRef自体はこの関数の呼び出し元（切替コミット直前）で更新されるため、
    // ここでは残存しているUI状態・discovery参照だけを破棄すればよい。
    vaultLightCheckDiscoveryRef.current = null;
    setVaultLightCheckStatus({ kind: "idle" });
    // Codex監査対応（M4）：`vaultHoldReasons`は「最後に観測したflush結果」を表す
    // UI専用stateであり、書き込み可否等の安全判定には一切使われない（安全判定は
    // 既存のRegistry write gate側が毎回独立に行う）。しかしVault/Memory World切替
    // 時に明示的にリセットしないと、旧Vaultで観測したHOLDがSettings上に新Vaultの
    // ものとして残り続けてしまう。ここでnullへ戻す——「HOLDが存在しないことを
    // 確認済み」という意味ではなく、「新しいworldではまだ観測していない」という
    // 初期状態を表す（次回のflushで実測され次第、正しい値へ更新される）。
    setVaultHoldReasons(null);
  }

  /**
   * Beta「過去からの問いかけ」用のrevisitPrompt生成を、runConversationBoundary()の
   * 解決を待たせないバックグラウンド処理として切り出したもの。
   *
   * 背景：以前はCapture処理内でrevisitPrompt生成（/api/prompt、Memoryごとに1回）の
   * 完了まで、終了処理が待たされていたため、「本日はここまで」「この会話を終える」の
   * 表示が遅くなっていた。revisitPromptはトップ画面の「過去からの問いかけ」でのみ使われ、
   * 「ここまでを記憶しました」・終了時に表示するMemory・日記の振り返り・
   * conversationの終了状態のいずれにも必要ないため、終了処理の待機対象から外す。
   *
   * revisitPromptをまだ持たないMemory（＝今回新しく生成された、または初めてCaptureされた
   * Memory）だけを対象に、そのMemory単体を材料として再訪用の問いかけを1回だけ生成し、
   * 保存し直す（既にrevisitPromptを持つMemoryは再生成しない、失敗しても既存のCapture
   * 結果自体は失わない——という既存の挙動・粒度は変更していない）。
   * 生成が完了したMemoryはmemoryObjects stateへも反映する（画面に既に表示されている
   * Memoryへ、revisitPromptだけが後から追記される形になる）。
   */
  function enqueueRevisitPromptGeneration(memories: MemoryObject[], ai: AiRequestOptions = {}) {
    const targets = memories.filter((memory) => !memory.revisitPrompt);
    if (targets.length === 0) return;
    // Vault境界の安全性：Memory Worldへ影響する非同期処理として追跡する
    // （Vault切替時、この完了を待ってからIndexedDBをclearする。H2/H3対応）。
    const generation = vaultGenerationRef.current;
    void trackMemoryTask(
      Promise.all(
        targets.map(async (memory) => {
          try {
            const revisitPrompt = await generateRevisitPrompt(memory, ai);
            if (!revisitPrompt) return;
            // Vault境界の安全性（H4対応）：最新recordへのfield更新をロック＋epoch確認で包む。
            const memoryWithPrompt = await withVaultWorldRead(() => updateMemoryRevisitPrompt(memory.id, revisitPrompt));
            if (!memoryWithPrompt) return;
            // 保険（generation check）：待ちきれずVault切替が確定した後に完了した場合、
            // 既にIndexedDBへは保存済み（旧Vaultへの安全策はpending task待ちが担う）だが、
            // 新しいMemory Worldの画面へ古いMemoryObjectを書き戻さない。
            if (generation !== vaultGenerationRef.current) return;
            setMemoryObjects((prev) => prev.map((m) => (m.id === memoryWithPrompt.id ? memoryWithPrompt : m)));
          } catch (error) {
            if (handleStaleVaultTabError(error)) return;
            console.error("Failed to generate revisit prompt", error);
          }
        })
      )
    );
  }

  /**
   * 渡されたMemory一覧をConnect対象にする、共通のfire-and-forgetヘルパー。
   * runConversationBoundary()の最後で必ず呼ばれるほか、handleEndSession()が
   * insightMemory（Reflection自体）だけを追加でConnectする際にもそのまま再利用する。
   * 新しいConnect機構・新しいタイマーは作らない。
   *
   * 同じMemoryが複数の経路（Boundary Capture・起動時キャッチアップ等）から対象になっても、
   * connectMemory()内のtryClaimMemoryForConnect()による既存のクレーム機構がそのまま
   * 重複実行を防ぐ。
   */
  function connectConversationBoundary(
    pendingMemoryObjects: Promise<MemoryObject[]>,
    priority: VaultWritePriority = "interactive",
    ai: AiRequestOptions = {}
  ) {
    // Vault境界の安全性：Connect自体もMemory Worldへ影響する非同期処理として追跡する
    // （Vault切替時、この完了を待ってからIndexedDBをclearする。H2/H3対応）。
    // vaultHandleはこの関数が定義された時点のReactクロージャの値を使い続けるため
    // （React stateの後続の更新を追いかけない）、実行中に別Vaultへ切り替わっても
    // 書き込み先が新Vaultへすり替わることはない。
    void trackMemoryTask(
      (async () => {
        try {
          const memories = await pendingMemoryObjects;
          for (const memory of memories) {
            await connectMemory(vaultHandle, memory, priority, ai);
          }
        } catch (error) {
          console.error("Failed to connect conversation-boundary memories", error);
        }
      })()
    );
  }

  /**
   * Conversation Boundary（会話の区切り）でのCapture→Memory保存→revisitPrompt発火→Connect。
   * 「本日はここまで」「この会話を終える」・persona切替・トップへ戻る・終了済み
   * Conversationからの新規開始・起動時の未Capture救済、全ての離脱経路からこの1つの
   * 関数を呼ぶ（docs/MEMORY_ENGINE.md「会話が終わると、Memory Engineは会話をMemory
   * Objectへ変換する」という原案に沿った再設計。以前は毎ターン自動発火していたが、
   * Captureは今回からConversationごとに1回、この関数が呼ばれた時だけ実行する）。
   *
   * targetが既にstatus==="captured"、またはturnsが空なら何もせず空配列を返す
   * （二重Captureを防ぐ。Conversation.status自体を「Captureしたか」のマーカーとして使い、
   * connectStateのような別のクレーム機構は導入しない）。
   *
   * 戻り値は、このConversationから新規生成・更新されたMemoryObjectの一覧
   * （Captureが実行されなかった場合は空配列）。呼び出し元は、結果を使う場合はawaitし
   * （handleEndSession/handleEndConversation）、画面遷移をブロックしたくない場合は
   * voidで発火するだけでよい（handleSwitchPersona/handleGoToTop/handleSend内の
   * 新規Conversation分岐・起動時の未Capture救済）。
   *
   * Conversation本文自体は、ここが呼ばれるより前（AI返信を受け取った直後、
   * persistConversationで毎ターン）に既に保存済みという前提のため、ここでは
   * Conversation本文の保存は行わない（persistCaptureの中でconversationも改めて
   * 書き込まれるが、内容は既に保存済みのものと同じか、Capture結果でstatus等が
   * 更新されたものになる）。
   *
   * `awaitVaultSync`（デフォルト`true`＝従来通り）：falseを渡すと、persistCaptureが
   * 行うVault書き込みをawaitせずfire-and-forgetにする（IndexedDB保存の成功だけを
   * 「保存完了」として返す）。起動時キャッチアップ（startupCaptureRanRef）は
   * 今回もこの引数を渡さず、既存のawaitする挙動を維持する（Gemini呼び出し回数の
   * クォータ保護を目的とした逐次処理のペースを変えないため）。
   */
  function runConversationBoundary(
    target: Conversation,
    priority: VaultWritePriority = "interactive",
    awaitVaultSync: boolean = true
  ): Promise<MemoryObject[]> {
    return trackConversationWrite(captureAtConversationBoundary(target, priority, awaitVaultSync));
  }

  function captureAtConversationBoundary(
    target: Conversation,
    priority: VaultWritePriority,
    awaitVaultSync: boolean
  ): Promise<MemoryObject[]> {
    return withConversationCapture(target.id, () => captureConversationBoundaryBody(target, priority, awaitVaultSync));
  }

  /** `auto`：起動時の自動処理（呼び出し元が会話のロックを持つ）。画面の状態を変えず、結果はauto.resultへ入れ、失敗はthrowする。 */
  async function captureConversationBoundaryBody(
    target: Conversation,
    priority: VaultWritePriority,
    awaitVaultSync: boolean,
    auto?: { signal: AbortSignal; onRequestSent: () => void; result: AutoCaptureResult; provider: AIProviderName; keyKind?: "own" | "provided" }
  ): Promise<MemoryObject[]> {
    if (target.status === "captured" || target.turns.length === 0) {
      boundaryOutcomeRef.current.set(target.id, "empty");
      if (target.status === "captured") clearCaptureStatusFor(target.id);
      connectConversationBoundary(Promise.resolve([]), priority);
      return [];
    }
    // 書きかけのリアルタイム日記：ホームへ戻る等の区切りは「一時保存」。AIへは送らず、Memoryは本人が日記を終えたときに作る
    if (isOpenRealtimeDiary(target)) {
      boundaryOutcomeRef.current.set(target.id, "empty");
      connectConversationBoundary(Promise.resolve([]), priority);
      return [];
    }
    // Vault境界の安全性（保険）：呼び出し開始時点のVault世代を覚えておく。
    // awaitCapture中にVault切替が確定した場合、その後のReact state書き戻しを
    // スキップする（IndexedDB保存自体はこの後の`await persistCapture`が既に
    // 完了させている。主対策はVault切替側がこの関数の呼び出し元を
    // pending taskとして待つこと。ここはその保険）。
    const generation = vaultGenerationRef.current;
    try {
      // 保存先のファイルが外部で編集されていたら、編集前の本文からMemoryを作らない。会話は処理済みにせず、編集を取り込んだ後にもう一度処理できる。
      const stoppedByVaultEdit = async () => {
        if (!vaultHandle) return false;
        const fileState = await conversationFileState(vaultHandle, target);
        // the end of a conversation also stops when another device finished it: its Memories exist there
        if (auto ? fileState === "same" : fileState === "same" || fileState === "unknown") return false;
        if (auto) auto.result = "changed";
        else {
          boundaryOutcomeRef.current.set(target.id, "vault-edited");
          setCaptureStatus("error", target.id);
        }
        connectConversationBoundary(Promise.resolve([]), priority);
        return true;
      };
      if (!auto) {
        setCaptureStatus("saving", target.id);
        // 別タブや前回の起動で処理済みの会話には、AIを呼ばない。
        const processed = await withVaultWorldRead(async () => {
          const stored = await getConversation(target.id);
          if (stored?.status === "captured") return stored;
          return (await getAllMemoryObjects()).some((memory) => memory.conversationId === target.id) ? target : null;
        });
        if (processed) {
          if (processed.status === "captured" && latestConversationRef.current.id === target.id && generation === vaultGenerationRef.current) {
            latestConversationRef.current = { ...latestConversationRef.current, status: "captured", memoryObjectIds: processed.memoryObjectIds };
            setConversation(latestConversationRef.current);
          }
          boundaryOutcomeRef.current.set(target.id, "empty");
          clearCaptureStatusFor(target.id);
          connectConversationBoundary(Promise.resolve([]), priority);
          return [];
        }
        if (await stoppedByVaultEdit()) return [];
      }
      // 送り先は利用者が選んだAIだけ。会話の終了でも、選んでいるAI以外でも話した会話は、起動時の自動処理と同じ許可がなければ送らない。
      const ai: AiRequestOptions = auto ? { provider: auto.provider, requireUserKey: auto.keyKind !== "provided" } : { provider: await loadChatProvider() };
      if (!auto && !maySendConversationTo(target, ai.provider!, parseAutoCaptureSettings((await loadAutoCaptureRaw()).settings))) {
        boundaryOutcomeRef.current.set(target.id, "other-ai");
        setCaptureStatus("error", target.id);
        connectConversationBoundary(Promise.resolve([]), priority);
        return [];
      }
      // 境界Captureは会話ごとに1回だけなので、このConversation自身からの
      // 既存Memory（existingMemoryObjects）は常に空でよい（前のターンでのCaptureが
      // 無いため、このConversation発の既存Memoryはまだ存在しない）。
      // 意思記録が読み取れない場合は、Profile claim を保存しない側に倒す（fail-closed）
      const willRecords = await loadProfileWillRecordsStrict();
      const willOption = willRecords === null ? { profileWillUnavailable: true as const } : { profileWill: willRecords };
      const { conversation: capturedDelta, memoryObjects: touchedMemoryObjects, outcome: captureOutcome, profileWillRefusals, relatedNoteCandidateIds } = await captureConversation(
        target,
        [],
        auto
          ? { signal: auto.signal, onRequestSent: auto.onRequestSent, ...ai, ...willOption }
          : { ...ai, ...willOption }
      );
      // 会話の中で検出した保存拒否は、意思記録として端末に残す（次回以降の Capture・前提計算で効く）
      if (profileWillRefusals && profileWillRefusals.length > 0) {
        await addProfileWillRecords(profileWillRefusals).catch(() => undefined);
      }
      if (await stoppedByVaultEdit()) return [];
      // 会話の状態とMemoryは1つのtransactionで保存する。失敗すれば何も変わらず、会話は次の機会にもう一度処理できる。
      let saved: Awaited<ReturnType<typeof persistCaptureAtomically>>;
      try {
        saved = await persistCaptureAtomically(vaultHandle, capturedDelta, touchedMemoryObjects, target.updatedAt, priority, awaitVaultSync, !!auto, relatedNoteCandidateIds);
      } catch (error) {
        if (auto || handleStaleVaultTabError(error)) throw error;
        console.error("Capture result could not be saved", error);
        boundaryOutcomeRef.current.set(target.id, "persist-failed");
        setCaptureStatus("partial", target.id);
        connectConversationBoundary(Promise.resolve([]), priority);
        return [];
      }
      const { commit, backgroundSyncPromise } = saved;
      // H4 Codexレビュー指摘High-2対応：awaitVaultSync=falseのとき、まだ完了していない
      // 背景Vault write（別の共有ロックで自ら保護される）をpendingMemoryTasksRefへ追跡する。
      // 既にトラック中の親task（このrunConversationBoundary自体）の内部から、実行中の
      // 間に登録する子taskであるため、drainPendingMemoryTasksのwhileループが確実に拾う。
      if (backgroundSyncPromise) trackMemoryTask(backgroundSyncPromise);
      if (commit.outcome !== "committed") {
        if (auto) auto.result = commit.outcome === "already-captured" ? "already" : "changed";
        else {
          boundaryOutcomeRef.current.set(target.id, commit.outcome === "already-captured" ? "empty" : "failed");
          if (commit.outcome === "already-captured") clearCaptureStatusFor(target.id);
          else setCaptureStatus("error", target.id);
        }
        connectConversationBoundary(Promise.resolve([]), priority);
        return [];
      }
      const persistedMemoryObjects = commit.memories;

      // このCaptureが対象にしていたConversationが、実行中に既に別のConversationへ
      // 切り替わっていた場合（fire-and-forget呼び出し元で、切り替え自体は同期的に
      // 先に進むケース）は、古い結果を今のstateへ書き戻さない（別会話の汚染防止）。
      // 加えて、Vault世代が変わっていた場合（別Vaultへの切替が確定した後）も同様に
      // 書き戻さない（保険。IndexedDB保存自体は既に上のpersistCaptureで完了済み）。
      const staleGeneration = generation !== vaultGenerationRef.current;
      if (!staleGeneration && latestConversationRef.current.id === capturedDelta.id) {
        const merged: Conversation = {
          ...latestConversationRef.current,
          status: commit.conversation.status,
          memoryObjectIds: commit.conversation.memoryObjectIds,
          updatedAt: commit.conversation.updatedAt,
        };
        latestConversationRef.current = merged;
        setConversation(merged);
      }
      if (auto) {
        auto.result = captureOutcome.kind;
      } else {
        if (!staleGeneration) {
          setMemoryObjects((prev) => {
            const touchedIds = new Set(persistedMemoryObjects.map((memory) => memory.id));
            return [...prev.filter((memory) => !touchedIds.has(memory.id)), ...persistedMemoryObjects];
          });
        }

        // 結果の区別（表示専用）：全drop＞正常0件／保存済み。全dropは「記憶なし」と区別する。
        boundaryOutcomeRef.current.set(
          target.id,
          captureOutcome.kind === "all-dropped"
            ? "all-dropped"
            : captureOutcome.kind === "empty"
              ? "empty"
              : "saved"
        );
        setCaptureStatus("saved", target.id);
        window.setTimeout(() => {
          if (captureStatusRef.current.kind === "saved" && captureStatusRef.current.conversationId === target.id) {
            setCaptureStatus("idle");
          }
        }, 2500);
      }

      enqueueRevisitPromptGeneration(persistedMemoryObjects, ai);
      connectConversationBoundary(Promise.resolve(persistedMemoryObjects), priority, ai);
      return persistedMemoryObjects;
    } catch (error) {
      if (auto) throw error;
      if (handleStaleVaultTabError(error)) return [];
      console.error("Failed to capture memory at conversation boundary", error);
      boundaryOutcomeRef.current.set(target.id, "failed");
      setCaptureStatus("error", target.id);
      connectConversationBoundary(Promise.resolve([]), priority);
      return [];
    }
  }

  /** 起動時の自動処理と手動の再試行が使う、保存先と画面の現在の状態。 */
  function autoCaptureDeps(): AutoCaptureDeps {
    return {
      loadSettings: async () => parseAutoCaptureSettings((await loadAutoCaptureRaw()).settings),
      selectedProvider: loadChatProvider,
      hasUserKey: (provider) => userKeySaved(provider as AIProviderName),
      keyKind: async (provider) => (await userKeySaved(provider as AIProviderName)) ? "own" : provider === "claude" ? "none" : "provided",
      online: () => navigator.onLine !== false,
      blocked: () => vaultStatus !== "connected" || !vaultHandle || isVaultSwitchingRef.current || crossTabStale || appOutdated || !(recoveryStatus.kind === "idle" || recoveryStatus.kind === "clean" || recoveryStatus.kind === "done") || !conversationLocksSupported(),
      blockedReason: (manual) => {
        if (isVaultSwitchingRef.current) return "switching";
        if (crossTabStale) return "stale-tab";
        if (appOutdated) return "outdated";
        if (!(recoveryStatus.kind === "idle" || recoveryStatus.kind === "clean" || recoveryStatus.kind === "done")) return "recovery";
        if (!conversationLocksSupported()) return "locks";
        // 手動は保存先未接続・確認中でも実行できる（端末に先に確定し、保存先への書き出しは後追い）。
        if (!manual && (vaultStatus !== "connected" || !vaultHandle)) return "not-connected";
        return null;
      },
      withRunLock: async (fn) => {
        const run = await ifLockFree(AUTO_CAPTURE_RUN_LOCK, fn);
        return run.ran ? run.value : null;
      },
      readConversations: () => withVaultWorldRead(() => getAllConversations()),
      readConversation: (id) => withVaultWorldRead(() => getConversation(id)),
      conversationsWithMemory: async () => new Set((await withVaultWorldRead(() => getAllMemoryObjects())).flatMap((memory) => (memory.conversationId ? [memory.conversationId] : []))),
      readState: async () => parseAutoCaptureState((await loadAutoCaptureRaw()).state),
      writeState: (state) => saveAutoCaptureStateRaw(JSON.stringify(state)),
      ifConversationFree,
      vaultFileUnchanged: async (target) => !vaultHandle || (await conversationFileState(vaultHandle, target)) === "same",
      capture: async (target, signal, onRequestSent, provider, keyKind) => {
        const auto: { signal: AbortSignal; onRequestSent: () => void; result: AutoCaptureResult; provider: AIProviderName; keyKind?: "own" | "provided" } = { signal, onRequestSent, result: "changed", provider: provider as AIProviderName, keyKind: keyKind === "provided" ? "provided" : "own" };
        await trackConversationWrite(captureConversationBoundaryBody(target, "background", true, auto));
        if (auto.result === "saved" || auto.result === "empty" || auto.result === "already") {
          // 再試行で保存できた会話の古い失敗表示は残さない（フッターも終了カードも）。
          clearCaptureStatusFor(target.id);
          boundaryOutcomeRef.current.set(target.id, auto.result === "saved" ? "saved" : "empty");
          if (endedConversationIdRef.current === target.id) {
            setEndedCaptureOutcome(auto.result === "saved" ? "saved" : "empty");
            const all = await withVaultWorldRead(() => getAllMemoryObjects()).catch(() => [] as MemoryObject[]);
            const memories = all.filter((memory) => memory.conversationId === target.id);
            if (memories.length > 0) setEndedConversationMemories(memories);
          }
        }
        return auto.result;
      },
      now: () => Date.now(),
    };
  }

  async function runAutoCaptureNow(manual: boolean): Promise<string> {
    try {
      return await runAutoCapture(autoCaptureDeps(), { manual, shouldCancel: () => isVaultSwitchingRef.current });
    } catch (error) {
      if (!handleStaleVaultTabError(error)) console.error("Automatic Memory creation failed", error);
      return "blocked";
    }
  }
  const autoCaptureRunnerRef = useRef(runAutoCaptureNow);
  autoCaptureRunnerRef.current = runAutoCaptureNow;

  /**
   * リアルタイム日記の自動の仕上げ（PR-C、lib/realtimeDiaryAuto.ts）。設定で許可した端末だけ。起動時の自動Captureと同じ条件（保存先・復旧・古いタブ）でだけ動き、
   * 送り先は選んでいるAI、キーは利用者自身のそのAIのキーだけ。手順は手動の「日記を仕上げる」と同じ（advanceRealtimeDiary）。
   */
  async function runRealtimeDiaryAutoFinishNow(onlyId?: string): Promise<RealtimeDiaryAutoOutcome> {
    const base = autoCaptureDeps();
    try {
      return await runRealtimeDiaryAutoFinish({
        loadSettings: async () => parseRealtimeDiaryAutoSettings((await loadRealtimeDiaryAutoRaw()).settings),
        loadSendSettings: base.loadSettings,
        selectedProvider: base.selectedProvider,
        hasUserKey: base.hasUserKey,
        online: base.online,
        blocked: base.blocked,
        withRunLock: async (fn) => {
          const run = await ifLockFree(REALTIME_DIARY_AUTO_RUN_LOCK, fn);
          return run.ran ? run.value : null;
        },
        readConversations: base.readConversations,
        readConversation: base.readConversation,
        readState: async () => parseRealtimeDiaryAutoState((await loadRealtimeDiaryAutoRaw()).state),
        writeState: (state) => saveRealtimeDiaryAutoStateRaw(JSON.stringify(state)),
        ifDiaryFree: ifRealtimeDiaryFree,
        vaultFileUnchanged: base.vaultFileUnchanged,
        finish: async (target, provider, signal) => {
          const progress = await advanceRealtimeDiary(target, () => undefined, { provider: provider as AIProviderName, signal });
          return !!progress && progress.captureDone && progress.textDone;
        },
        today: () => diaryDateOf(new Date()),
        now: () => Date.now(),
      }, { onlyId, shouldCancel: () => isVaultSwitchingRef.current });
    } catch (error) {
      if (!handleStaleVaultTabError(error)) console.error("Automatic realtime diary finishing failed", error);
      return "blocked";
    } finally {
      setDiaryListToken((token) => token + 1);
    }
  }
  const realtimeDiaryAutoRunnerRef = useRef(runRealtimeDiaryAutoFinishNow);
  realtimeDiaryAutoRunnerRef.current = runRealtimeDiaryAutoFinishNow;

  const refreshKeyStatus = () => {
    Promise.all([loadApiKey("gemini"), loadApiKey("openai")]).then(([gemini, openai]) => {
      setKeyStatusByProvider({ gemini: !!gemini, openai: !!openai });
    });
  };

  /**
   * 起動時の「つむぎの木」表示用。showLaunchTreeがtrueの間（＝起動直後）だけ、
   * History Index（`.tsumugi/history-meta.json`、`src/lib/vault.ts`のStep 1で追加）の
   * `totalMemories`を1回読み、TreeSignalsを組み立てる。段階判定・段階内の葉の枚数の
   * 計算ロジック自体は全て@/lib/treeへ委譲する（このコンポーネントはしきい値を
   * 一切持たない）。
   *
   * Vault読込方式の再設計（Step 2）：以前はIndexedDBの`getAllMemoryObjects()`を
   * 全件取得して`computeTreeSignals()`へ渡していたが、Historyの表示方式自体が
   * 「IndexedDB全件」に依存しない方針へ変わったため、Tree用のmemoryCountも
   * History Indexの`totalMemories`（Vault内`.tsumugi/history-meta.json`の絶対値）を
   * そのまま使う。IndexedDBへは一切アクセスしないため、H4のepoch確認
   * （`withVaultWorldRead`）も不要になった——`vaultHandle`は既存のVault切替ロジック
   * （変更なし）が管理するReact stateをそのまま参照するだけで、依存配列に含めれば
   * Vault切替のたびに自動的に新しいVaultの`totalMemories`へ切り替わる。
   * `linkCount`/`insightCount`はStage判定（`computeTreeStage`）が現状使っていないため
   * 0固定とする（`computeTreeStage`自体は無変更）。
   *
   * `vaultHandle`が無い（未接続）場合はVaultへのI/O自体を行わず、
   * `memoryCount: 0`として扱う（Stage 0＝「まだ何も話していないようです」表示）。
   * `readHistoryMeta`はStep 1の実装により、history-meta.jsonが存在しない場合・
   * 読み込みに失敗した場合のいずれも安全に既定値（`totalMemories: 0`等）を返す設計
   * のため、ここでの`.catch()`は現実的にはほぼ発火しない防御的なものにとどまる
   * （vault.ts側のこのフォールバック挙動自体は今回変更していない）。
   *
   * Critical回帰修正（startup race）：`vaultStatus === "checking"`の間は実行しない。
   * 起動effect（下のuseEffect）がVault復元を終える前にこのeffectが先に動いて
   * しまうと、`vaultHandle`がまだ確定していない（null）状態でTreeが「未接続」
   * 扱いになってしまうため、既存のガード条件をそのまま維持する。
   */
  useEffect(() => {
    if (!showLaunchTree || vaultStatus === "checking" || vaultStatus === "incomplete-switch" || vaultStatus === "unsupported-journal-version") return;
    let cancelled = false;
    if (!vaultHandle) {
      setLaunchTreeSignals({ memoryCount: 0, linkCount: 0, insightCount: 0 });
      return;
    }
    readHistoryMeta(vaultHandle)
      .then((meta) => {
        if (cancelled) return;
        setLaunchTreeSignals({ memoryCount: meta.totalMemories, linkCount: 0, insightCount: 0 });
      })
      .catch((error) => {
        if (cancelled) return;
        console.error("Failed to load history meta for launch tree", error);
      });
    return () => {
      cancelled = true;
    };
  }, [showLaunchTree, vaultStatus, vaultHandle]);

  useEffect(() => {
    let cancelled = false;
    Promise.all([loadChatProvider(), loadApiKey("gemini"), loadApiKey("openai")]).then(
      ([savedChatProvider, gemini, openai]) => {
        if (cancelled) return;
        // loadChatProviderが保存済みの選択（なければ既定）を解決済み。
        // UIが扱えるのはgemini/openaiだけなので、それ以外は既定のOpenAIへ倒す。
        setChatProvider(savedChatProvider === "gemini" ? "gemini" : "openai");
        setKeyStatusByProvider({ gemini: !!gemini, openai: !!openai });
      }
    );
    return () => {
      cancelled = true;
    };
  }, []);

  // 「保存って打ったら反映されないと」（2026-12-26）：保存直後にアプリが
  // 殺されても、未捕捉メモ・日付ありeventTime無しのメモを起動時と復帰時に
  // 拾い直す。対象は直近・最大3件・失敗クールダウン付き（noteCapture.ts）。
  // 前面で待つ必要はなく、着地すれば予定・履歴へ購読経由で反映される。
  useEffect(() => {
    if (vaultStatus === "checking" || crossTabStale || isVaultSwitchingRef.current) return;
    const resume = () => {
      if (isVaultSwitchingRef.current) return;
      void resumePendingNoteCaptures({
        onTrackMemoryTask: trackMemoryTask,
        onCaptured: (memories) => {
          if (vaultHandle && vaultStatus === "connected" && !isVaultSwitchingRef.current && !crossTabStale) {
            flushPendingToVaultInBackground(vaultHandle);
          } else if ((vaultStatus === "not-connected" || vaultStatus === "unsupported") && !isVaultSwitchingRef.current && !crossTabStale) {
            void runNoteCleanup({ kind: "none" }).catch(() => {});
          }
          enqueueRevisitPromptGeneration(memories, {});
          connectConversationBoundary(Promise.resolve(memories), "interactive", {});
        },
      });
    };
    resume();
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") resume();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
    // trackMemoryTask等の関数は再生成されるが、拾い直しの契機は
    // Vault状態の確定と復帰だけに限る（重複はモジュール側でも集約される）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vaultStatus, vaultHandle, crossTabStale]);

  function handleSelectChatProvider(next: SupportedChatProvider) {
    // どちらのAIも自分のキーが無くても選べる。運営提供キーはOpenAI側で効く（サーバー側のenvで決まる）。
    setChatProvider(next);
    void saveChatProvider(next);
  }

  /**
   * ホーム表示（希望ルールのボタン＋パーソナル質問）。マウント後に1回だけ
   * バックグラウンドで読み込む。ホーム自体は先に表示済みのため非ブロッキングで良い。
   * 意思記録が読めない間は、ボタンも質問も出さない（fail-closed）。
   *
   * Critical回帰修正（startup race）：Launch Tree effectと同じ理由で
   * `vaultStatus === "checking"`の間は実行しない。
   */
  const refreshHomePreference = useCallback(async (withQuestion: boolean) => {
    const generation = vaultGenerationRef.current;
    // 別タブでVaultが切り替わっていたら、このタブのホームへ新Vaultのルール名を
    // 出さない（Vault-world保護で stale を拒否し、失敗時は表示を消す）。
    const snapshot = await withVaultWorldRead(async () =>
      Promise.all([loadPreferenceRulesState(), loadProfileWillRecordsStrict()])
    ).catch(() => null);
    if (!snapshot) {
      if (generation === vaultGenerationRef.current) {
        setHomeRules([]);
        setHomeQuestion(null);
      }
      return;
    }
    const [rulesState, willRecords] = snapshot;
    if (generation !== vaultGenerationRef.current) return;
    homePreferenceDateRef.current = diaryDateOf(new Date());
    if (!rulesState || willRecords === null) {
      setHomeRules([]);
      setHomeQuestion(null);
      return;
    }
    setHomeRules(homeRuleButtons(rulesState, diaryDateOf(new Date())));
    if (!withQuestion) {
      // 起動時同期で意思記録が後から入った場合、表示中の質問が遮断カテゴリなら消す
      // （新しい表示として頻度制御には数えない）。
      const blocked = willRecords.filter((r) => r.status === "active" && r.category).map((r) => r.category as string);
      setHomeQuestion((current) => revalidateHomePersonalQuestion(current, blocked));
      return;
    }
    const [questionState, memories] = await Promise.all([
      loadHomeQuestionState(),
      withVaultWorldRead(() => getAllMemoryObjects()).catch(() => [] as MemoryObject[]),
    ]);
    if (generation !== vaultGenerationRef.current) return;
    const today = diaryDateOf(new Date());
    const question = selectHomePersonalQuestion({
      today,
      state: questionState,
      facts: computeProfileFacts(memories, { categoryCurrentEndings: categoryCurrentEndings(willRecords) }),
      blockedCategories: willRecords.filter((r) => r.status === "active" && r.category).map((r) => r.category as string),
    });
    setHomeQuestion(question);
    if (question) {
      // 表示した日を記録し、同日・翌日は出さない（時々だけ・無視可能）
      void saveHomeQuestionState({ ...questionState, lastShownDate: today });
    }
  }, []);

  useEffect(() => {
    if (vaultStatus === "checking" || vaultStatus === "incomplete-switch" || vaultStatus === "unsupported-journal-version" || homePreferenceRanRef.current) return;
    homePreferenceRanRef.current = true;
    void trackMemoryTask(
      refreshHomePreference(true).catch((error) => {
        if (!handleStaleVaultTabError(error)) {
          console.error("Failed to load home preference rules/question", error);
        }
      })
    );
  }, [vaultStatus, refreshHomePreference]);

  /**
   * 開きっぱなしで午前4時の日付境界を跨いだら、ホームのルールボタンを読み直す
   * （実施済みの頻度型が翌日分として通常表示に戻る）。日付が変わったときだけ読み込むため、
   * 1分ごとの確認と画面へ戻ったときの確認で足りる。初回読み込み前は何もしない。
   */
  useEffect(() => {
    const check = () => {
      if (!homePreferenceRanRef.current) return;
      if (!homeRulesDateChanged(homePreferenceDateRef.current, diaryDateOf(new Date()))) return;
      void refreshHomePreference(false).catch(() => undefined);
    };
    const timer = window.setInterval(check, 60_000);
    const onVisible = () => {
      if (document.visibilityState === "visible") check();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refreshHomePreference]);

  /**
   * Android Vault問題（in-flight scanの協調的キャンセル）：新しいVault切替操作
   * （`handleConnectVault`／`recoverFromIncompleteSwitch`）の開始時に呼ぶ。現在
   * scanが実行中でなければ何もしない（`vaultScanAbortControllerRef.current`は
   * `null`のため、optional chainingで安全に無視される）。H4のロック・epoch・
   * generationチェックには一切触れない、タブローカルな協調的キャンセルのみ。
   *
   * Android Vault問題（pending scanのworld/generation invalidation）：この時点
   * までにキューされていたpending scan要求（`pendingVaultScanRequestRef`）も、
   * ここで無条件に破棄する。実際にVault切替へ進むことが確定した以上、それより
   * 前にキューされた要求は必ず旧world向けであり、そのまま再開してはいけない
   * （切替そのものが、成立後に新しいworld向けの`startVaultRestoreScan`呼び出しを
   * 自前で行うため、破棄しても要求自体が失われるわけではない）。
   */
  function abortInFlightVaultScan(): void {
    vaultScanAbortControllerRef.current?.abort();
    pendingVaultScanRequestRef.current = null;
  }

  /**
   * Android Vault問題（scan lifecycle順序の修正）：`abortInFlightVaultScan`で
   * abort signalを送るだけでなく、in-flight scanが実際に（7431a80の
   * `Promise.allSettled`により全collectorが終了した上で）完了するまで待つ。
   * `handleConnectVault`が「実際に同一Vault再接続／別Vault切替へ進むことが
   * 確定した」直後、`ensureVaultSkeleton`を呼ぶ前にこれを使うことで、
   * 「abortしただけで旧collectorがまだ動いている状態のまま、新しいFSA I/Oを
   * 大量に開始してしまう」事故を防ぐ（固定時間のtimeoutは使わず、scan自身の
   * 完了を待つだけ＝lifecycleで解決する）。
   *
   * `checkForRestoreCandidate`は内部で例外を握りつぶし常にresolveするため、
   * ここでの`.catch()`は理論上到達しない防御的なものに過ぎない。
   */
  async function abortInFlightVaultScanAndWait(): Promise<void> {
    const inFlight = vaultScanInFlightPromiseRef.current;
    abortInFlightVaultScan();
    if (inFlight) {
      await inFlight.catch(() => {});
    }
  }

  /**
   * 手動restore（restoreScanToIndexedDB経由、`handleRestoreFromVault`専用）だけが
   * 使う書き込みループ。Conversation/MemoryObject/Sourceの配列を、1件ずつ
   * generationを再確認しながら無条件putする（既存IDでも上書きする、既存の
   * manual restore仕様）。呼び出し元が既に適切なMemory World lock
   * （withVaultWorldRead）を保持している前提で呼ぶこと（この関数自体は新しい
   * lockを取得しない。ネスト回避のため）。generationは呼び出し元がscan開始時点の
   * 値を渡すこと（このtask全体を通して一貫した値で比較するため）。
   *
   * 自動取り込み（autoImportMissingRecords）はこの関数を経由しない——既存IDを
   * 一切上書きしないという別の要件を満たすため、db.tsの
   * `importMissingRecordsIfAbsent`（IndexedDB transaction内での再確認付き）を
   * 使う（詳細はautoImportMissingRecordsのコメント参照）。
   */
  async function writeRecordsToIndexedDB(
    records: Pick<VaultScanResult, "conversations" | "memoryObjects" | "sources">,
    generation: number
  ): Promise<{ status: "restored" | "stale" }> {
    for (const conversation of records.conversations) {
      if (generation !== vaultGenerationRef.current) return { status: "stale" };
      await restoreConversationIfNotNewer(conversation);
    }
    for (const memoryObject of records.memoryObjects) {
      if (generation !== vaultGenerationRef.current) return { status: "stale" };
      await restoreMemoryObjectIfNotNewer(memoryObject);
    }
    for (const source of records.sources) {
      if (generation !== vaultGenerationRef.current) return { status: "stale" };
      await restoreSourceIfNotNewer(source);
    }
    if (generation !== vaultGenerationRef.current) return { status: "stale" };
    return { status: "restored" };
  }

  /**
   * 手動restore（handleRestoreFromVault、ユーザーが「復元する」を押した場合）専用。
   * 既存の挙動を一切変更しない：scan結果全体（既存IDと一致するものを含む）を
   * そのままIndexedDBへ書き込む＝既存IDのレコードもVault側の内容で上書きされる、
   * これまでのmanual restoreの仕様のまま（UIの確認文言「以前の記憶が見つかりました」＝
   * 押した場合にVault側の内容を信頼して反映する、という既存の設計を変えないため）。
   */
  async function restoreScanToIndexedDB(
    scan: VaultScanResult,
    generation: number
  ): Promise<{ status: "restored" | "stale" }> {
    return writeRecordsToIndexedDB(scan, generation);
  }

  /**
   * baseline確立直後に呼ぶ。
   *
   * createdAtレース対応：mount時に同期的に作られた初期Conversation
   * （createConversation()、useState初期化子。アプリ起動とほぼ同時刻の
   * createdAtを持つ）は、今まさに確立したbaselineより必ず古い。C1の既存
   * ガード（baseline確立後のcreatedAtでなければ書き込めない）は変更しないため、
   * このConversationのまま使い続けると、以後createdAtが不変である以上、
   * 永久にHOLDされ続ける。
   *
   * 対象を厳密に絞る：turnsが1件も無い（まだ一度も使われていない）・
   * promptedMemoryIdが無い（「過去からの問いかけ」起点ではない）・endedAtが
   * 無い（終了済みではない）の3条件をすべて満たし、かつcreatedAtが実際に
   * baseline以前の場合だけを対象にする。turnsが存在する・復元された・
   * ユーザーが既に使い始めたConversationは絶対に作り直さない。
   */
  function refreshUnusedConversationAfterBaseline(baselineEstablishedAt: string) {
    const current = latestConversationRef.current;
    const isUnusedPreBaselineConversation =
      current.turns.length === 0 &&
      !current.promptedMemoryId &&
      !current.endedAt &&
      Date.parse(current.createdAt) <= Date.parse(baselineEstablishedAt);
    if (isUnusedPreBaselineConversation) {
      // Entry Type / Persona分離（2026-10-01）：作り直す対象は未使用（0 turns）の
      // placeholderのため、current.entryType（undefinedの可能性もある）をそのまま
      // 引き継ぐ（stateから逆算しない。current自体が既に確定済みの値を持っていれば
      // それを保つ）。
      const refreshed = createConversation(current.persona, current.entryType);
      setConversation(refreshed);
      latestConversationRef.current = refreshed;
    }
  }

  /**
   * 保存先の接続・切替が確定した直後（recordの書き込み・flushの前）に呼ぶ。検証済みの新規空Vaultなら
   * Registry baselineを確立する（`ensureVaultBaseline`、vault.ts参照。既存のVault・条件を満たさない
   * Vaultでは何もしない）。確立できた場合だけ、未使用の初期Conversationを作り直す。
   * 例外は投げない（失敗しても接続・切替自体は続行し、次回の起動・接続時に再試行される）。
   */
  async function ensureBaselineForConnectedVault(handle: FileSystemDirectoryHandle) {
    try {
      const baseline = await ensureVaultBaseline(handle);
      if (baseline.established && baseline.baselineEstablishedAt) {
        refreshUnusedConversationAfterBaseline(baseline.baselineEstablishedAt);
      }
    } catch (error) {
      console.error("[Tsumugi] ensureVaultBaseline after vault connect failed (will retry on next launch/connect):", error);
    }
  }

  useEffect(() => {
    let cancelled = false;
    // Android保存方式の見直し：ensureAndroidOpfsVaultBaseline（resyncVaultRegistryを
    // 呼ぶ）は、下のwithStartupSharedLock()が保持する共有"tsumugi-vault-world"ロックの
    // 内側から呼んではいけない（resyncVaultRegistry自身が同名ロックをexclusiveで
    // 要求するため、shared→exclusiveの自己デッドロックになる。実機で確認済み）。
    // applyRestoredHandle内ではこの変数へhandleを記録するだけにとどめ、実際の呼び出しは
    // 共有ロックが完全に解放された後（下の.then(...)）まで遅延させる。
    let androidOpfsBaselineHandle: FileSystemDirectoryHandle | null = null;
    // TEMP-TEST：起動処理全体（Vault復元+flush／起動時Connect／起動時Capture、
    // 3フェーズ）の開始点。page:hidden/page:loadとの因果関係切り分け用の計測のみで、
    // 以下の処理内容・順序には一切影響しない。
    markBootStart();

    // Vault境界の安全性（H4：複数タブ間でのVault privacy boundary）。
    //
    // 「activeVaultEpochの取得」と「Vault handle復元（restoreVaultHandle）」を、
    // 同一の共有ロック（"tsumugi-vault-world"）保持区間の中で連続して行う。
    // これにより、両者が異なるVault世代から取得されてしまう（＝tabEpochは新しいBの
    // ものなのにvaultHandleは古いAのまま、というような不整合）ことを構造的に防ぐ
    // （不変条件：tabVaultHandleGeneration === tabEpoch）。
    // 別タブの排他ロック（Vault切替コミット）は、このタブが共有ロックを保持している間
    // 一切成立し得ないため、epoch取得とhandle復元の間に他タブの切替が割り込むことは無い。
    //
    // flushも同じロック保持区間の中で続けて行う（このタブの起動処理を1つのまとまった
    // Memory World操作として扱う）。ただし修正案Bにより、restore candidate scanは
    // このロック保持区間から意図的に外し、ロック解放後にbackgroundで実行する
    // （下の`.then(...)`参照。既存の公開版`checkForRestoreCandidate`を使うことで、
    // epoch再確認・beginMemoryTask/endTask・generation checkをそのまま利用する）。
    //
    // restoreVaultHandle()自体はrequestPermission()（ユーザー操作必須）を呼ばず、
    // queryPermission()のみの非対話的な確認に留まることをコードで確認済みのため
    // （vault.ts参照）、この一連の処理を共有ロック内で行っても長時間の保持にはならない。
    const endStartupTask = beginMemoryTask();

    // Codexレビュー指摘（journal lifecycle／既存Beta migration）対応：
    // restoreVaultHandleの結果を「connected/needs-permission/その他」で
    // React stateへ反映し、connectedの場合のみflushまで行う処理。
    // legacy migrationパスと通常パスの両方から呼ぶ（重複を避けるための共通化。
    // 分岐ロジック自体は元の実装から一切変更していない）。
    async function applyRestoredHandle(result: VaultRestoreResult) {
      if (result.status === "connected") {
        setVaultHandle(result.handle);
        setVaultStatus("connected");

        // Android保存方式の見直し：ここはまだ共有ロック保持区間の中のため、
        // ensureAndroidOpfsVaultBaselineをここで直接呼ばない（ファイル冒頭の
        // androidOpfsBaselineHandle宣言のコメント参照）。ここでは「共有ロック解放後に
        // baseline初期化が必要かもしれないhandle」を記録するだけにとどめる。
        // ensureAndroidOpfsVaultBaseline自身がAndroid+OPFS以外では即座に何もしない
        // ため、PC/iOSも含め常に記録するだけで安全（余計な分岐を増やさない）。
        androidOpfsBaselineHandle = result.handle;

        // Test 34：STORAGE.md §2.4 Rebuildability Guarantee。起動時にすでにVaultへの
        // 接続許可（restoreVaultHandle）が確認できている場合、handleConnectVault()と
        // 同じ手順でflushを行う。restoreVaultHandle()はqueryPermissionのみで
        // requestPermissionを呼ばない設計のため、ここに来た時点でユーザー操作なしに
        // 安全にflushを実行できる。flushPendingToVault()を省略すると、IndexedDB側に
        // まだVaultへ書き戻されていない変更がある場合に、古いMarkdownの内容で
        // IndexedDBを上書きしてしまう恐れがあるため必ず先に実行する。
        try {
          const flushResult = await flushPendingToVault(result.handle);
          setVaultHoldReasons(flushResult.heldCount > 0 ? flushResult.heldByReason : null);
          setVaultHoldMeasure({ measured: true, count: visibleHoldCount(flushResult.heldByReason) });
        } catch (error) {
          console.error("Failed to flush pending vault writes on startup", error);
        }
        // Issue #69：接続時flushでも、台帳同期済みのentryをその場で結論する
        // （起動Bootstrapのreconcileと重なっても、実体照合ベースのため冪等）。
        await driveOutboxReconcileInSession(result.handle);
        // 入り口再編・単位4-2：確認済みメモ削除の自動再開（権限granted時のみ。前提が
        // 崩れていれば止まり、未完了削除の案内に委ねる。起動UIはブロックしない）。
        void autoResumeNoteDeletions({ kind: "ready", root: result.handle }).catch(() => {});
        // 入り口再編・単位4-3：確認済み旧世代掃除の自動再開（静穏条件付き）。
        void autoResumeNoteCleanupDeletions({ kind: "ready", root: result.handle }).catch(() => {});
        // 軽量「外部の変更」検知フロー（Level 1/2）：flushとは独立にfire-and-forgetで
        // 開始する（awaitしない——起動UI・Tree表示・会話開始を一切ブロックしない）。
        // full resync（`resyncVaultRegistry`）は呼ばない。
        runVaultLightCheckInBackground(result.handle, false, true);
      } else if (result.status === "metadata-corrupt") {
        // 保存先の管理ファイルが壊れている（自動では上書きしない）。connectedにせず、vaultHandleも持たない
        // （Vaultへの書き込みは行われない）。会話・Memoryは従来どおりこの端末内（IndexedDB）に保存される。
        setVaultStatus("metadata-corrupt");
      } else if (result.status === "needs-permission") {
        // Android等：以前選択したフォルダのFileSystemDirectoryHandle自体はIndexedDBに
        // 有効なまま残っているが、ブラウザ管理の書き込み許可がリロードで失効している状態。
        // ここではrequestPermission()を呼ばない（ユーザー操作を伴わないmount effectの
        // ため呼べない）。handleは保持しつつ、UI側で「アクセスを再許可」ボタンを出し、
        // ユーザーのクリック（handleReauthorizeVault）を起点に再許可を試みる。
        setVaultHandle(result.handle);
        setVaultStatus("needs-permission");
      } else {
        setVaultStatus(isVaultSupported() ? "not-connected" : "unsupported");
      }
    }

    const startupWork = withStartupSharedLock(async () => {
      // TEMP-TEST：Android実機でのVault復元停止事象の原因切り分け用。この関数全体を
      // 観測目的のtry/catch/finallyで包むだけで、内部の分岐・早期return・エラー処理は
      // 一切変更しない（catchは必ずログ出力後に同じ例外を再throwする。finallyは
      // 成否に関わらず1回だけ「end」を記録するためのもので、既存のmarkBootPhaseDone()
      // 呼び出し箇所やendStartupTask()には影響しない）。
      logTimingEvent("Startup vault-restore:start");
      try {
      // Codexレビュー指摘（journal lifecycle：legacy/partial migrationの厳密な区別）
      // 対応：判定自体はresolveVaultWorldStartupDecision（副作用無し）に分離してある。
      // ここではその結果に基づいて副作用（restoreVaultHandle呼び出し・journal書き込み・
      // React state更新）を行う。
      let decision: VaultWorldStartupDecision;
      try {
        decision = await resolveVaultWorldStartupDecision();
      } catch (error) {
        // activeVaultEpoch自体が壊れている等、判定そのものができなかった場合。
        // tabVaultEpochは一切設定しない（null のままにする＝withVaultWorldReadの
        // 最初のチェックで、以後の通常Memory操作は全て拒否される。安全側）。
        console.error("[Tsumugi] failed to resolve vault world startup state; refusing to trust any saved vault state.", error);
        setVaultStatus("incomplete-switch");
        markBootPhaseDone();
        return;
      }
      if (cancelled) return;

      if (decision.kind === "fail-closed") {
        console.error(`[Tsumugi] ${decision.reason}; refusing to trust the saved handle. Please reconnect the vault.`);
        // epoch自体（カウンタ値）は信頼できる——壊れている可能性があるのは
        // あくまで「このepochに対応するhandle／その副作用」の方なので、
        // tabVaultEpochはここで確定させてよい（不変条件の"epoch"半分）。
        // これにより、ユーザーが再接続recoveryを行う際、通常のepoch一致チェックが
        // 正しく機能する（tabVaultEpoch===activeVaultEpochとして扱われるため）。
        setTabVaultEpoch(decision.epoch);
        setVaultStatus("incomplete-switch");
        markBootPhaseDone();
        return;
      }

      if (decision.kind === "unsupported-version") {
        // Codexレビュー指摘（unexpected version recovery方針）対応：
        // "incomplete-switch"とは別状態として扱う。専用recovery
        // （recoverFromIncompleteSwitch）はversion自体を書き換えないため、
        // ここへ誘導しても復旧できない——真に読み取り専用のfail-closedとして
        // 「再読み込みしてください」だけを案内する（UI側、SettingsPanel.tsx参照）。
        console.error(`[Tsumugi] ${decision.reason}; refusing to trust any saved vault state.`);
        setTabVaultEpoch(decision.epoch);
        setVaultStatus("unsupported-journal-version");
        markBootPhaseDone();
        return;
      }

      if (decision.kind === "legacy-migrate" || decision.kind === "complete-version-marker") {
        // Codexレビュー指摘（既存Beta migration／partial migration）対応：
        // 現在保存されているVault handle／backend状態を既存9c07299互換の方法
        // （restoreVaultHandle）でそのまま確認し、それが正常に確認できた（例外を
        // 投げずに完了した）ことをもって、現在のactiveVaultEpochをjournalの
        // baselineとして採用する。Vault未接続（handleが無い/needs-permission）の
        // 既存ユーザーも、その状態自体を正常なbaselineとして問題なく移行できる
        // （journalが見ているのは「epochとhandleの対応が取れているか」であり、
        // 「今Vaultに接続できているか」ではないため）。
        //
        // 重要（Codexレビュー指摘：migration中は通常Memory操作を許可しない）対応：
        // journal書き込み（committed baseline確立＋version marker確立）の両方が
        // 揃って初めてtabVaultEpochを設定する。途中で失敗した場合は
        // tabVaultEpochを一切設定しない（＝この起動セッション中は、committedだけ
        // 先に成功していたとしても、withVaultWorldReadの最初のチェック
        // （tabVaultEpoch===null）で通常Memory操作を必ず拒否できる）。
        const legacyResult = await restoreVaultHandle();
        if (cancelled) return;
        try {
          if (decision.kind === "legacy-migrate") {
            // committedVaultEpochキー自体が無い場合のみ新規に書く（partial migrationの
            // "committed valid AND committed===active"ケースでは、committedは既に
            // 正しい値のため上書きしない＝要求通り）。
            await markVaultEpochCommitted(decision.epoch);
          }
          await markVaultWorldJournalMigrated();
        } catch (error) {
          console.error("[Tsumugi] failed to establish vault world journal baseline", error);
          setVaultStatus(isVaultSupported() ? "not-connected" : "unsupported");
          markBootPhaseDone();
          return;
        }
        setTabVaultEpoch(decision.epoch);
        await applyRestoredHandle(legacyResult);
        markBootPhaseDone();
        return;
      }

      // decision.kind === "normal"：通常の起動。
      const result = await restoreVaultHandle();
      if (cancelled) return;
      // タブローカルな不変条件をここで確定させる（ロックを抜ける前）。
      setTabVaultEpoch(decision.epoch);
      await applyRestoredHandle(result);
      // TEMP-TEST：起動処理フェーズ①（Vault復元+flush。修正案Bによりscanはここに
      // 含まない）完了。分岐・成否に関わらずここに到達する（catchが例外を握りつぶし
      // 再送出しないため）。
      markBootPhaseDone();
      } catch (error) {
        logTimingEvent("Startup vault-restore:error");
        throw error;
      } finally {
        logTimingEvent("Startup vault-restore:end");
      }
    }).then(async () => {
      // Android保存方式の見直し：ここは共有"tsumugi-vault-world"ロックが完全に
      // 解放された後（withStartupSharedLockが返すPromiseが解決した後）にのみ
      // 実行される。ここでresyncVaultRegistry（exclusiveロックを要求する）を
      // 呼んでも、上の共有ロックとは競合しない。fn（上のasyncコールバック）が
      // 例外を投げていた場合はこの成功時コールバックごとskipされ、下の
      // rejectionハンドラがvaultStatusを復旧可能な状態へ確定させる（baseline
      // 確立は行わない）。baseline確立が完了するまでの間に
      // 他のVault write（flush等）が新規recordを対象にしても、C1の既存
      // fail-closedガードにより無害にHOLDされ、次回flush時に自然に再試行される
      // だけである（IndexedDBは一切変更されない）。
      if (cancelled || !androidOpfsBaselineHandle) return;
      const baseline = await ensureVaultBaseline(androidOpfsBaselineHandle);
      if (cancelled || !baseline.established || !baseline.baselineEstablishedAt) return;

      // createdAtレース対応：詳細は`refreshUnusedConversationAfterBaseline`のコメント参照。
      refreshUnusedConversationAfterBaseline(baseline.baselineEstablishedAt);
    }, (error) => {
      // Issue #71対応：起動時Vault復元の想定外の失敗（restoreVaultHandleが
      // queryPermissionの例外等を伝播してきた場合）でも、vaultStatusが
      // "checking"のまま固着しないようにする。以前はこのrejectionを受ける
      // ハンドラが無く、「保存先を準備しています…」から二度と進めなかった。
      // Codexレビュー指摘（PR #72 P2）対応：倒し先は"not-connected"にしない。
      // tabVaultEpochを設定しない（fail-closed）以上、epochがnullのままでは
      // 通常の保存先再接続はcommit guard（tabEpochAtStart===null→stale）に、
      // 通常のMemory操作はwithVaultWorldReadに全て拒否され、再接続フローへ
      // 誘導しても復旧できない。復旧は再読み込み（ロック付き起動処理全体を
      // 最初からやり直し、正常ならepochを通常どおり確定させる）に一本化し、
      // 専用状態"startup-failed"のバナーから促す。
      if (cancelled) return;
      console.error("[Tsumugi] vault startup failed unexpectedly; a page reload is required to retry startup.", error);
      setVaultStatus(isVaultSupported() ? "startup-failed" : "unsupported");
      markBootPhaseDone();
    }).finally(() => {
      endStartupTask();
      if (startupVaultWorkRef.current === startupWork) startupVaultWorkRef.current = null;
    });
    startupVaultWorkRef.current = startupWork;
    return () => {
      cancelled = true;
    };
  }, []);

  /**
   * 新保存基盤 Phase 3-8：Save Foundation Bootstrap（Phase 3-7で完成させたlibrary）を
   * 実際のstartupへ接続する。
   *
   * 挿入位置：`vaultStatus === "connected" && vaultHandle`（＝Vault handle/backendが
   * 実際に使用可能になった後）を条件にする、上の主起動effectとは別のeffect。
   * Connect catch-up・Recovery interrupted-journal確認（どちらも後続のeffect）より
   * 前に定義することで、self-healingで解決できる状態（IDB-only・metadata欠落・
   * done-but-degraded等）が、legacy Recoveryの誘導対象として先に扱われてしまう前に
   * 新Engineが収束を試みる（Phase 3-8報告「7. startup ordering」参照）。
   *
   * - `vaultStatus`が"needs-permission"（PC等でVault handleはあるが許可がまだ無い）
   *   の間はこのeffect自体の条件が満たされないため、bootstrapを一切実行しない。
   *   IndexedDB canonicalは引き続き使用可能なまま（req 8）。ユーザーが再許可した後
   *   （`handleReauthorizeVault`が`vaultStatus`を"connected"へ進める）、このeffectの
   *   依存配列（`vaultStatus`）が変化して再評価され、`.current`ガードはまだfalseの
   *   ままなので、このタイミングで初めてbootstrapが実行される（req 8「permission
   *   取得後にbootstrapを再実行できること」）。
   * - iPhone/OPFS（req 9）はrequestPermission UIが無く`restoreVaultHandle`が直接
   *   "connected"を返すため、他のバックエンドと同じこの1本のeffectで自然に対応する
   *   （backendによる分岐は追加しない）。
   * - `runProductionBootstrapOnce`（productionBootstrap.ts）がsingle-flightを保証する
   *   ため、React StrictModeの二重実行やこのeffect自体の再評価があっても、実際の
   *   bootstrap実行が重複することは無い。
   * - `withVaultWorldRead`で包み、H4（複数タブ間のVault境界）の通常Read/Write操作と
   *   同じ枠組みへ参加させる（Capture/Connect等の既存操作と同じ扱い。単独の
   *   独自ロックだけに頼らない）。StaleVaultTabError／IncompleteVaultWorldErrorは
   *   ここでは他の非致命的操作と同じくログのみに留め、UI初期表示・会話送信を
   *   ブロックしない（req 6）。
   * - `runProductionBootstrapOnce`自体が内部で例外を握り潰す設計のため、この
   *   effect側で追加のtry/catchを重ねる必要はないが、`withVaultWorldRead`が
   *   投げうる上記エラーに備えて念のため包む。
   */
  // 開きっぱなしのタブが古いビルドのまま動いていないか（起動時と、画面に戻ったとき）。確かめられなければ何も言わない。
  useEffect(() => {
    let alive = true;
    const check = () => {
      if (document.visibilityState !== "visible") return;
      void fetch("/api/build", { cache: "no-store" })
        .then((response) => (response.ok ? response.json() : null))
        .then((body: { build?: unknown } | null) => { if (alive && typeof body?.build === "string") setAppOutdated(isAppOutdated(body.build)); })
        .catch(() => {});
    };
    check();
    document.addEventListener("visibilitychange", check);
    return () => { alive = false; document.removeEventListener("visibilitychange", check); };
  }, []);

  useEffect(() => {
    if (vaultStatus !== "connected" || !vaultHandle || startupSaveFoundationBootstrapRanRef.current) return;
    startupSaveFoundationBootstrapRanRef.current = true;
    // 読み込み時間対応：同じビルド・同じVaultで「正常」と確定済みなら、bootstrap
    // （全ファイル読み）の完了を待たずにその確定を先に表示へ反映する。bootstrap後の
    // 通常確認は下のchainで従来どおり必ず走り、保留が生じていれば走査して覆す。
    const earlyGeneration = vaultGenerationRef.current;
    void hasConfirmedCleanMarker(productionRecoveryBackgroundDeps(() => checkVaultConsistency(vaultHandle, () => earlyGeneration !== vaultGenerationRef.current)))
      .then((confirmed) => {
        if (!confirmed || earlyGeneration !== vaultGenerationRef.current) return;
        setRecoveryStatus((current) => (current.kind === "idle" ? { kind: "clean" } : current));
      })
      .catch(() => undefined);
    const bootstrapWork = trackMemoryTask(
      withVaultWorldRead(() => runProductionBootstrapOnce(vaultHandle))
        .catch((error) => {
          if (!handleStaleVaultTabError(error)) {
            console.error("[Tsumugi] Save Foundation Bootstrap failed to start (app continues; next startup will retry)", error);
          }
        })
        // 起動時同期でVaultから取り込んだ希望ルールをホーム表示へ反映する。
        .then(() => refreshHomePreference(false).catch(() => undefined))
        // 通常のstartup（Outbox reconciliation等）が落ち着いた後に、Recoveryの背景検査を（未検査の場合だけ）1回行う。
        .then(() => startRecoveryBackgroundCheck(vaultHandle))
    );
    startupBootstrapRef.current = bootstrapWork;
    void bootstrapWork.then(
      () => { if (startupBootstrapRef.current === bootstrapWork) startupBootstrapRef.current = null; },
      () => { if (startupBootstrapRef.current === bootstrapWork) startupBootstrapRef.current = null; }
    );
  }, [vaultStatus, vaultHandle, refreshHomePreference]);

  /**
   * ROADMAP.md Phase 2「Connect」。セッション終了ボタンを押さずにブラウザを閉じた場合の
   * 救済（未Connect Memoryのキャッチアップ）。アプリ起動のたびに一度だけ、
   * まだConnectを試みていないMemoryを古い順に最大STARTUP_CONNECT_LIMIT件だけ
   * バックグラウンドで処理する。チャット操作はブロックしない。
   */
  useEffect(() => {
    if (vaultStatus === "checking" || vaultStatus === "incomplete-switch" || vaultStatus === "unsupported-journal-version" || startupConnectRanRef.current) return;
    startupConnectRanRef.current = true;
    let cancelled = false;
    // Vault境界の安全性：起動時キャッチアップもMemory Worldへ影響する非同期処理として
    // 追跡する（Vault切替時、この完了を待ってからIndexedDBをclearする。H2/H3対応）。
    void trackMemoryTask(
      (async () => {
        // TEMP-TEST：起動時Connectキャッチアップの計測のみ。処理内容・順序は無変更。
        const catchupStart = Date.now();
        try {
          // Vault境界の安全性（H4対応）：getAllMemoryObjects()自体はMemory World読み取り
          // のため、ここだけ独立してwithVaultWorldReadで包む（この直後のconnectMemory()は
          // それ自体が内部で共有ロックを取得するため、ここでロックを保持したまま呼ぶと
          // 同名ロックのネストになりデッドロックしうる。vaultWorldLock.ts参照）。
          // 利用者のAPIキーがない端末では、自動の処理で運営側のキーを使わない。
          const provider = await loadChatProvider();
          if (!(await userKeySaved(provider))) return;
          // 利用停止中のメモ由来MemoryはConnect対象にしない（入り口再編・単位3）
          const allMemories = await withVaultWorldRead(() => loadUsableMemoryPool());
          const unconnected = await filterUnconnected(allMemories);
          const pending = [...unconnected]
            .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
            .slice(0, STARTUP_CONNECT_LIMIT);
          logStartupCatchupStart("connectCatchup", pending.length);
          for (const memory of pending) {
            // Vault切替中に新規のキャッチアップ継続をしない（新規Memory系処理の停止）。
            if (cancelled || isVaultSwitchingRef.current || crossTabStale || !(await userKeySaved(provider))) return;
            // 起動時キャッチアップ由来のVault writeはbackground優先度にし、
            // ユーザー操作由来のwriteを待たせないようにする（処理内容・順序は無変更）。
            try {
              await connectMemory(vaultHandle, memory, "background", { provider, requireUserKey: true });
            } catch (error) {
              // 実機不具合対応（1件のHOLD/conflictがcatch-up全体を止める問題）：
              // connectMemoryImpl自身は失敗時にclaimを解放したうえで必ず再throwする
              // 設計（次回retryのため、connect.ts参照）。以前はここでcatchしておらず、
              // 1件のVaultRecordNeedsResyncError等がループ全体を停止させ、それより
              // 後（＝より新しい）他のMemoryのConnectまで巻き込んで保留にしていた。
              // Vault切替関連のstale判定（handleStaleVaultTabError）だけは、
              // flushPendingToVaultの他ループと同様、従来通りここで検出して
              // キャッチアップ全体を止める。それ以外の失敗はこのitemだけ諦めて
              // 次のitemへ進む（markMemoryConnectedが呼ばれていないため、次回の
              // filterUnconnectedで自然に再度対象になる。新しいretry機構は追加しない）。
              if (handleStaleVaultTabError(error)) return;
              console.error("[Tsumugi] startup connect catch-up: failed to connect one memory (will retry later)", error);
            }
          }
        } catch (error) {
          if (handleStaleVaultTabError(error)) return;
          console.error("Failed to run startup connect catch-up", error);
        } finally {
          // finallyのため、途中でのcancelled return・エラーどちらの経路でも必ず記録される
          // （既存のtry/catch自体の分岐・処理順序は変更していない）。
          logStartupCatchupEnd("connectCatchup", Date.now() - catchupStart);
          markBootPhaseDone();
        }
      })()
    );
    return () => {
      cancelled = true;
    };
  }, [vaultStatus, vaultHandle]);

  /**
   * 未Capture Conversationのキャッチアップ。上のstartup connect catch-upと全く同じ
   * パターン（アプリ起動のたびに一度だけ、対象を古い順に少数だけバックグラウンドで
   * 処理する。チャット操作はブロックしない）を、Connectの代わりにCaptureに適用したもの。
   *
   * 「明示的な終了操作（本日はここまで／この会話を終える）をせずブラウザ・タブ・PWAを
   * 閉じた場合、そのConversationは今回の再設計で毎ターンCaptureをやめたことにより、
   * Memory生成（Capture）が一度も行われないまま残る」という状況への救済。Conversation
   * 本文自体はAI返信のたびにpersistConversationで既に保存済みのため失われないが、
   * Memory（要約・キーワード）はまだ無い状態になる。
   *
   * 「Captureを試みたかどうか」は、connectStateのような別の状態管理を新設せず、
   * Conversation自身が持つ既存のstatusフィールド（"active"＝未Capture、"captured"＝
   * 済み）だけで判定する（新しいクレーム機構は作らない）。
   */
  useEffect(() => {
    if (vaultStatus === "checking" || vaultStatus === "incomplete-switch" || vaultStatus === "unsupported-journal-version" || startupCaptureRanRef.current) return;
    startupCaptureRanRef.current = true;
    // Vault境界の安全性：起動時キャッチアップもMemory Worldへ影響する非同期処理として
    // 追跡する（Vault切替時、この完了を待ってからIndexedDBをclearする。H2/H3対応）。
    void trackMemoryTask(
      (async () => {
        // TEMP-TEST：起動時Captureキャッチアップの計測のみ。処理内容・順序は無変更。
        const catchupStart = Date.now();
        try {
          // Vault境界の安全性（H4対応）：getAllConversations()自体を独立してロックで包む
          // （後続のrunConversationBoundary()自体が内部でロックを取得する関数を呼ぶため、
          // ここでロックを保持したまま呼ぶとネストになる。vaultWorldLock.ts参照）。
          const allConversations = await withVaultWorldRead(() => getAllConversations());
          setInterruptedConversation(newestInterruptedConversation(allConversations));
        } catch (error) {
          if (handleStaleVaultTabError(error)) return;
          console.error("Failed to run startup capture catch-up", error);
        } finally {
          // finallyのため、途中でのcancelled return・エラーどちらの経路でも必ず記録される
          // （既存のtry/catch自体の分岐・処理順序は変更していない）。
          logStartupCatchupEnd("captureCatchup", Date.now() - catchupStart);
          markBootPhaseDone();
        }
      })()
    );
  }, [vaultStatus, vaultHandle]);

  /**
   * Memory作成そのものは、設定でオンにした端末だけ、保存先が使えるようになってから、起動ごとに1回だけ始める（lib/autoCaptureRun.ts）。起動時にフォルダの許可が切れていれば、
   * 再許可で接続されたときに始める。起動後にオンにした場合は、画面の案内どおり次回の起動から動く。
   */
  useEffect(() => {
    if (autoCaptureScheduledRef.current || vaultStatus !== "connected" || !vaultHandle) return;
    autoCaptureScheduledRef.current = true;
    void trackMemoryTask(
      (async () => {
        try {
          if (parseAutoCaptureSettings((await loadAutoCaptureRaw()).settings).enabled) {
            window.setTimeout(() => void trackMemoryTask(autoCaptureRunnerRef.current(false)), AUTO_CAPTURE_START_DELAY_MS);
          }
          // 午前4時を過ぎた日記の自動の仕上げ（PR-C）：許可した端末だけ。閉じている間に日付が変わった日記も、ここ（次の起動）で仕上げる
          if (parseRealtimeDiaryAutoSettings((await loadRealtimeDiaryAutoRaw()).settings).enabled) {
            window.setTimeout(() => void trackMemoryTask(realtimeDiaryAutoRunnerRef.current()), AUTO_CAPTURE_START_DELAY_MS);
          }
        } catch (error) {
          console.error("Failed to schedule startup Memory creation", error);
        }
      })()
    );
  }, [vaultStatus, vaultHandle]);

  /** このタブで開いている会話を、別タブの自動処理の対象にしない（タブが閉じればブラウザが解放する）。 */
  useEffect(() => holdConversationOpen(conversation.id), [conversation.id]);

  /**
   * Vault Recovery Apply：前回セッションで中断した未完了journalが今のVaultに残っていないかを、
   * 起動のたびに一度だけ確認する（何も書き込まない。Safari終了・アプリ強制終了後の再起動でも、
   * ユーザーがSettingsを開くのを待たず「復旧処理が途中です」を出せるようにするため）。
   * 別Vault（journalのworldと今のworldが違う）なら関係ないものとして無視する（readRecoveryState自身が判定する）。
   */
  useEffect(() => {
    if (vaultStatus !== "connected" || !vaultHandle || startupRecoveryCheckRanRef.current) return;
    startupRecoveryCheckRanRef.current = true;
    void trackMemoryTask(
      (async () => {
        try {
          const state = await readRecoveryState({ store: dbRecoveryJournalStore, readWorld: () => createRecoveryApplyEnv(vaultHandle).readWorld() });
          // 早期反映した確定済み正常（clean）よりも中断journalの検出を優先する。
          if (state.kind === "interrupted") setRecoveryStatus((current) => (current.kind === "idle" || current.kind === "clean" ? { kind: "interrupted" } : current));
        } catch (error) {
          if (handleStaleVaultTabError(error)) return;
          console.error("[Tsumugi] recovery state check failed", error);
        }
      })()
    );
  }, [vaultStatus, vaultHandle]);

  /*
    会話の初期位置と送信時のアンカー（UI修正 2026-12-02、利用者提案の方式）。
    以前は turns.length と streamingText の変化のたびに末尾アンカーへ smooth スクロール
    していたため、長文の返答では生成と一緒に末尾まで流れてしまい、返答の先頭に戻す
    手間があった。生成中に自分で上へスクロールしても、次の一文字で引き戻された。
    現在の方式：
    - 新しい発言を送信したら、その user ターンを main の上端に寄せる（block:"start"）。
      AIの生成文はその下に伸びていき、生成中・生成終了時に自動スクロールはしない。
      読み手は自分のペースで下へスクロールして読む。
    - 会話を開いた直後（履歴からの開き直し・起動時の復元など、その会話が初めて
      表示される時）だけは、従来どおり末尾（最新）が見える初期位置にする。
    - 挙動は "auto"（即時）。ターンごとにページがめくれる感覚にし、長い距離の
      smooth スクロールで酔わないようにするため。
    スペーサー（anchorSpacerActive）は、user ターンを上端まで寄せるのに必要な
    スクロール量を確保するためのもの。高さは見積もりではなく実測の必要量にする
    （FB-1対応、ラウンド2）。当初は 100dvh - 18rem の固定見積もりだったが、
    返答が終わったあとも終了リンク（「この会話を終える」等）の下に約1画面分の
    空白がスクロールできてしまう、という実機フィードバックがあった。必要量は
    「最新のuserターンを上端に置けるだけ」の最小限とし、返答が伸びるにつれて
    自動で縮み、返答が十分長ければ0になる。最大までスクロールしたときは終了
    リンクがmainの下端に来て、その下に空白は残らない。計測は下のuseLayoutEffect
    が getBoundingClientRect と scrollTop から行う（offsetParentに依存しない）。
    未計測の初回描画だけ、従来の calc(100dvh - 18rem) をフォールバックとして使う。
    スペーサーは送信した会話の間だけ有効にし、別の会話を開いたら消す（履歴を
    開いたときに末尾の下へ大きな空白が残らないように）。
    配置は2段階に分けている（Codex P2-1 対応、ラウンド1）。setAnchorSpacerActive(true)
    は非同期で、同じ同期実行内の scrollIntoView の時点ではスペーサーがまだDOMに
    無く、最初の送信で上端へ寄せるスクロール量が足りない。スペーサーを有効にする
    effectと、スペーサー込みのDOMが描画された後に配置するeffectを分けることで、
    最初の送信でも位置が合う。
    会話の切り替え（Codex P2-3 対応、ラウンド1）：スペーサーの解除は会話IDの
    切り替えそのものに紐づけ、ターン数に依存させない。ターン数0の新しい会話へ
    戻ったときも、前の会話のスペーサーが入口画面や未送信の会話に残らない。
    初期位置（末尾）への移動だけをターン数で制御する。
    サイズ変更（Codex P2対応、ラウンド3）：下書き入力による入力欄の拡張・端末
    回転・ウィンドウリサイズでは計測effectの依存値が変わらず、古い高さのまま
    残って終了リンクの下の空白が再発しうるため、ResizeObserverでも再計測する
    （計測まわりのコメント参照）。
  */
  useEffect(() => {
    if (anchorPendingRef.current) {
      // 送信時の配置は下のeffectに任せる（スペーサー描画後に配置する）。
      // ここでは配置済み会話として記録し、スペーサーを有効にするだけ。
      positionedConversationRef.current = conversation.id;
      setAnchorSpacerActive(true);
      return;
    }
    if (positionedConversationRef.current !== conversation.id) {
      positionedConversationRef.current = conversation.id;
      setAnchorSpacerActive(false);
      setAnchorSpacerHeight(null);
      if (conversation.turns.length > 0) {
        scrollAnchorRef.current?.scrollIntoView({ behavior: "auto" });
      }
    }
  }, [conversation.id, conversation.turns.length]);

  // スペーサー高さの実測（FB-1対応、ラウンド2）。必要量は「最新のuserターンの
  // コンテンツ内上端位置 + mainのclientHeight − スペーサーを除いたコンテンツ高さ」
  // で、これだけあれば最大スクロール位置がちょうどuserターンの上端になる。
  // 必要量はスペーサー自身の高さに依存しない量だけから決まる（userターンは
  // スペーサーより前にあり、コンテンツ高さからはスペーサー分を差し引く）ため、
  // 同じレイアウトで何度測っても同じ値になり、計測→高さ反映→再計測のループに
  // なることはない。値が1px超変わったときだけstateを更新するガードもそのため。
  // 「スペーサーを除いたコンテンツ高さ」は scrollHeight から引いて求めると、
  // コンテンツが main より短いときに scrollHeight が clientHeight へクランプ
  // されて過大になり、必要量が過小になる（ラウンド3で判明：小さい画面から
  // 大きい画面へ戻した直後はコンテンツが画面より短く、再計測がアンカー位置まで
  // 届かない高さで止まった）。スペーサーの直前にある scrollAnchorRef の下端は
  // 矩形実測でクランプの影響を受けないため、そこへ「直後のgap + mainの下
  // padding」を足したものをコンテンツ高さとする（scrollHeight の内訳と一致
  // することを実測で確認済み）。取得できない場合だけ scrollHeight 方式へ戻す。
  const measureAnchorSpacer = useCallback(() => {
    const spacerEl = anchorSpacerRef.current;
    const userEl = latestUserTurnElRef.current;
    if (!spacerEl || !userEl) return;
    const mainEl = spacerEl.closest("main");
    if (!mainEl) return;
    const mainRect = mainEl.getBoundingClientRect();
    const userTopInContent = userEl.getBoundingClientRect().top - mainRect.top + mainEl.scrollTop;
    const anchorEl = scrollAnchorRef.current;
    let contentWithoutSpacer: number | null = null;
    if (anchorEl) {
      const mainStyle = getComputedStyle(mainEl);
      const rowGap = parseFloat(mainStyle.rowGap);
      const paddingBottom = parseFloat(mainStyle.paddingBottom);
      if (Number.isFinite(rowGap) && Number.isFinite(paddingBottom)) {
        const anchorBottom = anchorEl.getBoundingClientRect().bottom - mainRect.top + mainEl.scrollTop;
        contentWithoutSpacer = anchorBottom + rowGap + paddingBottom;
      }
    }
    if (contentWithoutSpacer === null) {
      contentWithoutSpacer = mainEl.scrollHeight - spacerEl.offsetHeight;
    }
    const needed = Math.max(0, Math.round(userTopInContent + mainEl.clientHeight - contentWithoutSpacer));
    anchorSpacerNeededRef.current = needed;
    setAnchorSpacerHeight((prev) => (prev !== null && Math.abs(prev - needed) <= 1 ? prev : needed));
  }, []);

  // 返答（streamingText・後続ターン）が伸びるたびに再計測され、必要量は縮んでいく。
  // busyも依存に入れる：生成完了でbusyが落ちると「会話をコピー」行（!busy条件）が
  // ターンの下に現れてコンテンツ高さが変わるため、完了直後にも再計測が要る。
  useLayoutEffect(() => {
    if (!anchorSpacerActive) return;
    measureAnchorSpacer();
  }, [anchorSpacerActive, conversation.id, conversation.turns.length, streamingText, busy, measureAnchorSpacer]);

  // サイズ変更時の再計測（Codex P2対応、ラウンド3）。上のeffectの依存値は、短い
  // 返答のあとで複数行の下書きを入力する（ChatInputは別コンポーネントで、textarea
  // の拡張では親は再描画されない）・端末回転・ウィンドウリサイズでは変わらない。
  // その場合 main の clientHeight や本文の折り返しだけが変わり、スペーサーは古い
  // 固定px値のまま残って、入力欄が拡張して main が縮んだ分だけ終了リンクの下を
  // 再び余分にスクロールできた（FB-1の再発）。スペーサーが有効な間は main と
  // その子要素（スペーサー自身を除く）を ResizeObserver で監視し、サイズ変化で
  // 再計測する。スペーサー自身は監視しない：スペーサーの高さは main の
  // border-box を変えず、子要素の高さもスペーサーに依存しないため、高さ反映が
  // Observer を再発火させるループにはならない（必要量自体もスペーサー高さに
  // 依存しない。上の計測コメント参照）。再計測でスペーサーが縮んだときの
  // スクロール位置はブラウザの自然なクランプに任せ、配置effectは再実行しない
  // （送信直後の配置フローに影響させない）。スマホのキーボード表示/非表示も
  // main のサイズ変化としてここで拾われる想定（実機確認事項）。
  useEffect(() => {
    if (!anchorSpacerActive) return;
    if (typeof ResizeObserver === "undefined") return;
    const spacerEl = anchorSpacerRef.current;
    const mainEl = spacerEl?.closest("main");
    if (!spacerEl || !mainEl) return;
    const observer = new ResizeObserver(() => {
      measureAnchorSpacer();
    });
    observer.observe(mainEl);
    for (const child of Array.from(mainEl.children)) {
      if (child !== spacerEl) observer.observe(child);
    }
    return () => observer.disconnect();
  }, [anchorSpacerActive, conversation.id, conversation.turns.length, measureAnchorSpacer]);

  // 送信時のアンカー配置（スペーサー込みのDOMが描画された後に実行する）。
  // anchorSpacerActive が true になってからでないと、scrollIntoView の時点で
  // スペーサー分のスクロール量が無く、最初の送信で上端へ寄せきれない。
  // スペーサーが既に有効な会話での2回目以降の送信では、turns.length の変化で
  // このeffectが走り、スペーサーは既にDOMにあるためそのまま配置できる。
  // 配置済みの合図（anchorPendingRef）は、現在のDOMのスペーサー高さが必要量に
  // 足りているときだけ下ろす。初回送信ではフォールバック高さの描画→実測高さの
  // 反映が別コミットになるため、実測が反映された再実行で寄せきる（ラウンド2）。
  useEffect(() => {
    if (!anchorPendingRef.current || !anchorSpacerActive) return;
    latestUserTurnElRef.current?.scrollIntoView({ behavior: "auto", block: "start" });
    const spacerHeight = anchorSpacerRef.current?.offsetHeight ?? 0;
    if (spacerHeight >= anchorSpacerNeededRef.current - 1) {
      anchorPendingRef.current = false;
    }
  }, [anchorSpacerActive, anchorSpacerHeight, conversation.id, conversation.turns.length]);

  /*
    メインチャット入力欄の自動リサイズ処理（旧: `[input]`依存のuseEffect、
    iPad Chrome向けの強制リフロー削減最適化を含む）は、`input` state自体とともに
    下部で定義する`ChatInput`コンポーネント側へ移動した。理由・詳細はChatInputの
    コメントを参照。処理内容そのものは変更していない。
  */

  useEffect(() => {
    const el = homeQuestionTextareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [homeQuestionInput]);

  /**
   * スマホでのソフトウェアキーボード表示検知。window.innerHeight（レイアウトビューポート）
   * とvisualViewport.height（実際に見えている領域）の差が一定以上ならキーボード表示中と
   * みなす。CSSの`sm:`ブレークポイント（幅ベース）では区別できないため、高さの実測に
   * 依存するJS側の検知が必要（詳細は調査報告のとおり）。
   *
   * KEYBOARD_HEIGHT_THRESHOLD_PXは、iOS Safariのツールバー表示/非表示や、ブラウザの
   * アドレスバー収縮といった「キーボードではない」高さ変化（数十px程度）を誤検知しない
   * ための余裕を持たせた値。実際のソフトウェアキーボードは通常200px以上あるため、
   * 150pxを閾値にする。
   *
   * ちらつき対策：判定結果（true/false）が実際に変わったときだけsetStateする
   * （resizeイベント自体はキーボードのアニメーション中に何度も発火しうるが、
   * 真偽値が変化しない限り再レンダリングは発生しない）。
   */
  useEffect(() => {
    if (typeof window === "undefined" || !window.visualViewport) return;
    const vv = window.visualViewport;
    const KEYBOARD_HEIGHT_THRESHOLD_PX = 150;

    function handleViewportResize() {
      const heightDiff = window.innerHeight - vv.height;
      const isKeyboardVisible = heightDiff > KEYBOARD_HEIGHT_THRESHOLD_PX;
      setKeyboardVisible((prev) => (prev === isKeyboardVisible ? prev : isKeyboardVisible));
    }

    handleViewportResize();
    vv.addEventListener("resize", handleViewportResize);
    return () => vv.removeEventListener("resize", handleViewportResize);
  }, []);

  async function handleDeleteApiKey(deleteTarget: SupportedChatProvider) {
    // 利用するAIはそのまま（別のAIへ勝手に切り替えない）。そのAIのキーがなければ、要求は送られずに止まる。
    await clearApiKey(deleteTarget);
    refreshKeyStatus();
  }

  /**
   * Vault境界の安全性（別々のMemory Worldを混在させない）。
   *
   * 新しいフォルダを選んだだけでは、それが「同じVaultの選び直し」なのか「別Vaultへの
   * 明示的な切替」なのかが分からない。まず`checkVaultIdentity()`で判定し、
   * "different"（＝別Vaultへの切替）と判定された場合だけ、ユーザー確認を挟んだ上で
   * 「現在のMemory World（IndexedDB）をclearしてから新Vaultへコミットする」という
   * 別経路を通る。"same"（同じVaultを選び直した）・"first-connection"（初めての接続）は
   * 現状維持（IndexedDBには一切触れない）。
   *
   * 別Vaultへの切替経路では、以下の順序を厳守する（詳細はvault.tsのcheckVaultIdentity/
   * flushPendingToVault/ensureVaultSkeletonのコメント参照）：
   *   旧Vaultが書き込み可能か確認(vaultStatus==="connected") →
   *   ユーザー確認 → 新Vaultの到達性確認(ensureVaultSkeleton) →
   *   旧Vault"自身"への未同期データのflush（新Vaultへは絶対にflushしない） →
   *   （flush全件成功後にのみ）IndexedDBをclear → 新Vaultへコミット(saveVaultHandle) → scan/restore。
   * どのステップかで失敗した場合も、それより後のステップ（特にIndexedDBのclear）は
   * 一切実行しない（＝現在のVault・IndexedDBは無傷のまま）。
   *
   * 「旧Vaultが書き込み可能か確認」を最初の関門にしているのは、旧Vaultが
   * needs-permission等で書き込めない状態のままBへ切り替えると、IndexedDBにしか
   * 存在しない未同期データ（旧Vaultへ一度も書き込まれていないConversation/Memory等）が
   * この後のclearMemoryData()で永久に失われてしまうため（実際に存在した経路）。
   * 「未同期データが実際にあるかどうか」を事前判定する複雑さを避け、旧Vaultが
   * 書き込み可能でない限り一律で切替そのものを中止し、ユーザーに旧Vaultの再許可
   * （既存のhandleReauthorizeVault、変更なし）を促す方針に統一する。
   */
  async function handleConnectVault() {
    // Vault境界の安全性（Codexレビュー指摘H1〜H3対応）：既に切替処理が進行中なら
    // 新規に開始しない（再入防止。「Vault再選択」も新規開始を止める対象の一つ）。
    // vaultOperationLockRefは、handleReauthorizeVault/handleRestoreFromVaultとの
    // 同時実行も防ぐ（Vault操作同士の排他）。folder pickerが開いている間も含めて
    // この関数の実行中はずっと保持するが、isVaultSwitchingRef（重いロック）とは違い
    // 通常の会話送信等までは止めない。
    if (isVaultSwitchingRef.current || vaultOperationLockRef.current) return;
    vaultOperationLockRef.current = true;
    setVaultConnectFeedback(null);
    try {
      // Codexレビュー指摘（journal lifecycle／incomplete専用recovery）対応：
      // activeVaultEpochとcommittedVaultEpochが一致しない状態からは、通常の
      // same/different識別（checkVaultIdentity）を使わない——previousHandle
      // （IndexedDB "handles"ストアの現在値）自体が、直前の中断したswitchの
      // どの段階まで進んだか不明な状態で書かれたものかもしれず、信用できない
      // ため。専用のrecoveryフローへ委譲する（詳細は関数コメント参照）。
      //
      // Codexレビュー指摘（OPFS incomplete recovery）対応：pickVaultDirectory()は
      // File System Access専用（OPFS非対応環境では常に例外を投げる）。backendに
      // 応じて分岐し、OPFS環境ではpickerを一切呼ばない——既存のrestoreVaultHandle()の
      // OPFS経路（root取得＋ensureVaultSkeleton、常にstatus:"connected"を返す）を
      // そのまま再利用する（新しい保存方式は作らない）。
      if (vaultStatus === "incomplete-switch") {
        const backend = getVaultBackend();
        if (backend === "opfs") {
          const opfsResult = await restoreVaultHandle();
          if (opfsResult.status !== "connected") {
            // OPFSは常にconnectedを返す設計のため、通常ここには来ない想定
            // （念のためのfail-safe）。
            setVaultConnectFeedback({ kind: "error", message: "再接続に失敗しました。もう一度お試しください。" });
            window.setTimeout(() => setVaultConnectFeedback(null), 6000);
            return;
          }
          await recoverFromIncompleteSwitch(opfsResult.handle);
          return;
        }
        // FSA（またはbackend===null＝非対応。その場合はpickVaultDirectory自体が
        // 例外を投げ、既存の外側catchで「Vaultに接続できませんでした」表示になる）：
        // ユーザーにVaultを選び直してもらう。
        const newHandle = await pickVaultDirectory();
        await recoverFromIncompleteSwitch(newHandle);
        return;
      }

      const newHandle = await pickVaultDirectory();
      const previousHandle = await loadVaultHandle();
      const identity = await checkVaultIdentity(previousHandle, newHandle);

      if (identity !== "different") {
        // CASE1（初めての接続）・同じVaultを選び直した場合：Memory World切替としては
        // 扱わない（IndexedDBのclearやpending taskの待機は発生しない）。
        //
        // H4 Codexレビュー指摘High-1対応：ただしsaveVaultHandle/clearVaultSyncStateは
        // 「active handle / sync ledgerを変更する」操作であるため、この分岐でも
        // 排他ロック（"handle commit"として、別Vaultへの切替と同じ扱いに統一）＋
        // epoch再確認の下でのみ行う。これが無いと、別タブが既にA→B切替を完了した後に
        // このタブ（旧epochのまま）がAを選び直して`saveVaultHandle(A)`を書き戻し、
        // 「activeVaultEpoch=B世代・saved handle=A」という不整合を作れてしまう
        // （savedVaultHandleGeneration===activeVaultEpochの不変条件が壊れる）。
        // ensureVaultSkeleton自体はnewHandle（今回選んだフォルダ）だけに作用し、
        // 共有state（IndexedDB "handles"・epoch）には触れないため、ロック取得前でも安全。
        //
        // Android Vault問題（scan lifecycle順序の修正）：pickerキャンセル・
        // identity判定はここまでに既に終わっており、実際にこの同一Vault再接続へ
        // 進むことが確定した。ここで旧scanへ打ち切りを要求し、旧scanの全collector
        // （Conversations/Memories/Sources）が完全に終了するのを待ってから
        // （固定時間のtimeoutではなく、scan自身の完了をawaitするだけ）、
        // ensureVaultSkeletonのFSA I/Oを開始する。これにより、旧scanとFSA I/Oを
        // 奪い合わない（H4のロック・epoch判定は不変）。
        await abortInFlightVaultScanAndWait();

        // Vault切替優先化：この後の排他ロック取得（runVaultSwitchExclusive）が、
        // 直前のconnect/reauthorizeが始めたbackground flushの共有ロック保持で
        // 長時間ブロックされないよう、ここでbackground flushを中断し、現在
        // 処理中の1itemが終わるまでだけ待つ（flushPendingToVaultInBackground/
        // abortBackgroundFlushAndWaitのコメント参照）。
        await abortBackgroundFlushAndWait();

        await ensureVaultSkeleton(newHandle);

        const tabEpochAtStart = getTabVaultEpoch();
        type HandleCommitOutcome = { status: "success"; epoch: number } | { status: "stale" };
        const commitResult = await runVaultSwitchExclusive<HandleCommitOutcome>(async (ctx) => {
          const currentSharedEpoch = await getActiveVaultEpoch();
          if (tabEpochAtStart === null || currentSharedEpoch !== tabEpochAtStart) {
            return { status: "stale" };
          }
          // Codexレビュー指摘High（timeout/commit TOCTOU）対応：ctx.beginCommit()は
          // 「preparing→committing」の遷移を同期的に確定させる（間にawaitを挟まない
          // 1手順）。trueが返った以降は、このrunVaultSwitchExclusive呼び出しがUIへ
          // timeoutを返すことは無い（vaultWorldLock.ts参照）。falseなら、既に呼び出し元
          // （UI）へtimeout失敗を返してしまった後なので、以降の取り消せない副作用
          // （handle保存・epoch更新）は一切行わず中止する。
          if (!ctx.beginCommit()) {
            return { status: "stale" };
          }
          // Codexレビュー指摘（handle/epoch/sync state failure consistency）対応：
          // saveVaultHandle/clearVaultSyncStateより先にepochを進める（「別Vaultへの
          // 明示的な切替」フロー＝下のexclusiveResultと同じ順序に揃える）。理由は同じ：
          // この後saveVaultHandle・clearVaultSyncStateのいずれかが失敗しても、
          // activeVaultEpochは既に進んでいるため、このタブ（tabVaultEpochをまだ
          // 更新していない＝setTabVaultEpochは全て成功した後にしか呼ばない）を含む
          // 全タブが即座に「stale」と判定され、不整合な状態（handleだけ新しいのに
          // epochが古いまま）での書き込み継続を防げる。「1つのepochに複数handleが
          // 対応しない」（複数タブが同時に初回接続を別フォルダへ行った場合の競合防止）
          // という目的自体は順序を変えても変わらない。
          const newEpoch = await bumpActiveVaultEpoch(currentSharedEpoch);
          await saveVaultHandle(newHandle);
          // 新しいVaultフォルダを選択した場合のみクリアする（同じVaultへの再認可＝
          // handleReauthorizeVaultでは呼ばない）。Vault同期済み台帳はどのフォルダに対する
          // 同期状況かを区別しないため、フォルダが変わったのにクリアしないと、
          // 新フォルダには実際は書き込まれていないデータを「同期済み」と誤判定し、
          // flushPendingToVaultがそのitemの書き込みをスキップしてしまう（データ消失事故）。
          await clearVaultSyncState();
          // ここまで（epoch更新・handle保存・sync state clear）が全て成功した最後にだけ、
          // このepochへのswitchが完全にcommitされたことをjournalへ記録する。途中で
          // 例外が起きた場合（この行より前でthrow）はここに到達せず、journalは
          // 古いままになる——起動時（下の起動effect）に「activeVaultEpochと
          // committedVaultEpochが一致しない」として検出され、fail-closedに扱われる。
          await markVaultEpochCommitted(newEpoch);
          setTabVaultEpoch(newEpoch);
          notifyVaultSwitched(newEpoch);
          return { status: "success", epoch: newEpoch };
        });

        if (commitResult.timedOut) {
          setVaultConnectFeedback({
            kind: "error",
            message: "処理に時間がかかっているため、接続を中止しました。もう一度お試しください。",
          });
          window.setTimeout(() => setVaultConnectFeedback(null), 6000);
          return;
        }
        if (!commitResult.result || commitResult.result.status === "stale") {
          setVaultConnectFeedback({
            kind: "error",
            message: "別のタブで既に保存先が変更されたため、この操作を中止しました。もう一度お試しください。",
          });
          window.setTimeout(() => setVaultConnectFeedback(null), 6000);
          return;
        }

        // 検証済みの新規空Vaultならbaselineを確立してから書き込みを始める（flushが先に走ると、
        // 新規recordがbaseline未確立でHOLDされる）。既存Vault・条件を満たさないVaultでは何もしない。
        await ensureBaselineForConnectedVault(newHandle);
        setVaultHandle(newHandle);
        setVaultStatus("connected");
        // Android Vault問題（「保存先を変更」ボタン無反応）対応：flush完了を
        // ここでawaitしない（flushPendingToVaultInBackgroundのコメント参照）。
        flushPendingToVaultInBackground(newHandle);
        // 実機不具合対応（light-check開始漏れ）：この分岐は同じVaultの再選択
        // （Memory World切替ではない＝vaultGenerationRefは進めていない）だが、
        // connectedへ確定した以上、startup connected経路と同じくlight-checkを
        // 開始する（安全条件は`runVaultLightCheckInBackground`内部のものと同一）。
        runVaultLightCheckInBackground(newHandle, false, true);
        return;
      }

      // ここから別Vaultへの明示的な切替。この時点まで、IndexedDB・現在のVault・
      // sync stateのいずれにも一切触れていない（newHandle自体はshowDirectoryPickerで
      // 取得済みだが、まだフォルダへの書き込みは一切行っていない）。

      // 安全原則：「別Vaultへ切り替える前に、現在のMemory World（旧Vault）のローカル
      // データが旧Vaultへ安全に保存されたことを確認する」。previousHandleが存在する
      // （＝これは初回接続ではなく既存のMemory Worldからの切替である）以上、旧Vaultが
      // 今書き込み可能（vaultStatus === "connected"）でなければ、そもそも未同期データを
      // 安全に保存できたか確認しようが無い。例えば「Vault Aがneeds-permissionのまま
      // IndexedDBだけで会話を継続し、その未同期データがVault Aへ一度も書き込まれていない」
      // 状態でBへ切り替えると、この後のclearMemoryData()でそのデータが永久に失われる
      // （実際に存在した経路）。「実際に未同期データがあるかどうか」を事前判定する
      // 複雑さを避け、旧Vaultが書き込み可能でない限り一律で切替そのものを中止する
      // （安全側に統一する）。ここで中断すればensureVaultSkeleton(newHandle)すら
      // 呼ばないため、Bへ余計なフォルダも作らない。ロックもまだ取得しない
      // （確認ダイアログの前後・この時点でのabortはロック無しで安全に完結する）。
      if (vaultStatus !== "connected" || !vaultHandle) {
        setVaultConnectFeedback({
          kind: "error",
          message: "現在の記憶を保存してから保存先を切り替える必要があります。現在の保存先へのアクセスを許可してください。",
        });
        window.setTimeout(() => setVaultConnectFeedback(null), 6000);
        return;
      }

      const confirmed = window.confirm(
        "保存先を切り替えますか？\n\n選んだフォルダの記憶に切り替わります。これまでの記憶は、現在の保存先に残ります。"
      );
      if (!confirmed) {
        // 「やめる」：IndexedDB・現在のVault・sync state・ロックのいずれにも
        // 一切変更を加えない（Test 6：切替キャンセル）。
        setVaultConnectFeedback({ kind: "cancelled", message: "保存先の切り替えをキャンセルしました。" });
        window.setTimeout(() => setVaultConnectFeedback(null), 4000);
        return;
      }

      // ここから先だけロックを取得する（切替ロック開始 → 新規Memory系処理の開始を停止）。
      // 各handler（handleSend/会話終了/日記終了/Reflection/Capture/Connect/Source保存/
      // 問いかけ生成/Restore開始/Vault再選択）は冒頭でisVaultSwitchingRef.currentを
      // チェックしており、この時点から新規開始を拒否するようになる。
      const savedVaultHandleForFlush = vaultHandle;
      setIsVaultSwitching(true);
      isVaultSwitchingRef.current = true;
      try {
        // Android Vault問題（scan lifecycle順序の修正）：pickerキャンセル・確認
        // ダイアログでの「やめる」はここまでに既に抜けており、実際に別Vaultへの
        // 切替へ進むことが確定した。ここで旧scanへ打ち切りを要求し、旧scanの
        // 全collector（Conversations/Memories/Sources）が完全に終了するのを
        // 待ってから（固定時間のtimeoutではなく、scan自身の完了をawaitするだけ）、
        // ensureVaultSkeletonのFSA I/Oを開始する。これにより、新Vaultの確認処理が
        // 旧scanとFSA I/Oを奪い合わない。
        // Vault切替優先化：この後の排他ロック取得（runVaultSwitchExclusive）が、
        // 直前のconnect/reauthorizeが始めたbackground flushの共有ロック保持で
        // 長時間ブロックされないよう、ここでbackground flushを中断し、現在
        // 処理中の1itemが終わるまでだけ待つ（flushPendingToVaultInBackground/
        // abortBackgroundFlushAndWaitのコメント参照）。
        await abortBackgroundFlushAndWait();

        // 新Vaultが実際に使えるかを、IndexedDBをclearする前に確認する。
        await ensureVaultSkeleton(newHandle);

        // Codexレビュー指摘対応：ここから「収束待ち」フェーズ全体に共有の締切を設ける
        // （個々のstepごとに別々のtimeoutを与えると合計で際限なく伸びうるため）。
        const settleDeadline = Date.now() + VAULT_SWITCH_SETTLE_TIMEOUT_MS;
        const abortAsTimeout = () => {
          console.error("Vault switch: settle phase timed out, aborting switch and keeping current vault");
          setVaultConnectFeedback({
            kind: "error",
            message: "処理に時間がかかっているため、切り替えを中止しました。もう一度お試しください。",
          });
          window.setTimeout(() => setVaultConnectFeedback(null), 6000);
        };

        // 3. 実行中のCapture / Reflection / Connect / Source保存 / 問いかけ生成等
        // （pendingMemoryTasksRef）を、途中で強制破棄することなく完全にdrainする
        // （High-1対応：1回のスナップショット待ちでは、待機中に登録された子task
        // ＝親のCapture完了直前にConnect/revisitPromptが新規登録されるケースを
        // 取りこぼすため、Setが本当に空になるまでwhileループで待つ）。
        if (await drainPendingMemoryTasks(settleDeadline)) {
          abortAsTimeout();
          return;
        }

        // 4. 上のpending taskがVault write queueへ積んだ書き込み（awaitVaultSync=falseの
        // fire-and-forget書き込みを含む）が、実際に完了するまで待つ。
        if ((await waitForVaultWrites(Math.max(0, settleDeadline - Date.now()))).timedOut) {
          abortAsTimeout();
          return;
        }

        // ここまで（1〜4）はタブローカルな収束待ちであり、まだ"tsumugi-vault-world"の
        // 排他ロックは取得していない（既に実行中だった自タブの処理が、共有ロックを
        // 普通に取得・解放しながら完了できるようにするため。排他ロックを先に取得すると、
        // これらの処理が共有ロックを要求するたびに待たされ、drainPendingMemoryTasks
        // 自身が永久に終わらない自己デッドロックになる）。

        // H4：ここから"tsumugi-vault-world"の排他ロックを取得し、final flush・
        // activeVaultEpoch更新・clear・新handle保存までを1つの不可分な区間として行う。
        // 排他ロックが成立している間、他タブは共有ロック（通常のMemory World読み書き）も
        // 排他ロック（別の切替）も一切取得できないため、「切替の最中に他タブが読み書きする」
        // 「読み書きの最中に切替が割り込む」の両方が構造的に起こらない。
        type SwitchCommitOutcome =
          | { status: "success" }
          | { status: "stale" }
          | { status: "flush-failed" }
          | { status: "held"; heldByReason: Record<VaultHoldReason, number> }
          | { status: "clear-failed" }
          | { status: "save-handle-failed" };

        const exclusiveResult = await runVaultSwitchExclusive<SwitchCommitOutcome>(async (ctx) => {
          // 排他ロック取得直後、真っ先にepochを再確認する。「同時にA→B / A→C」が
          // 起きた場合、後着タブがこの排他ロックを取得した時点では、共有epochは
          // 既に別タブの切替で進んでいる可能性がある（先着タブの切替がこのタブより
          // 先に完了しているケース）。その場合、このタブが覚えている「旧世界」は
          // もう存在しないため、ここで何もflush/clear/writeせず中止する。
          const currentSharedEpoch = await getActiveVaultEpoch();
          if (getTabVaultEpoch() === null || currentSharedEpoch !== getTabVaultEpoch()) {
            return { status: "stale" };
          }

          // 5. 現在のVault（旧）に未同期のデータがあれば、新Vaultではなく旧Vault自身へ
          // 保存する（絶対にnewHandleへflushしない）。
          //
          // Codexレビュー指摘High-1対応：ここは単純にawaitする（内側でPromise.raceして
          // 早期returnしない）。呼び出し元（UI）へのtimeout報告と、実際の排他ロック保持・
          // flush I/Oの実行は、runVaultSwitchExclusive自体が分離して扱う——timeoutしても
          // このfnはflushが実際に終わるまで排他ロックを保持したまま自然に完了し、
          // 「timeoutを報告した直後にロックだけ解放し、flush I/Oが無保護のまま裏で
          // 継続する」事故を起こさない（vaultWorldLock.ts参照）。
          let flushResult = await flushPendingToVault(savedVaultHandleForFlush, "interactive");
          // 古いsnapshot中止後に現在版が未反映なら、現在版を書くため1回だけ再駆動する
          if (flushResult.supersededUnreflectedCount > 0 && flushResult.failedCount === 0 && flushResult.heldCount === 0) {
            flushResult = await flushPendingToVault(savedVaultHandleForFlush, "interactive");
          }
          // 安全確認（実機不具合の再調査）対応：heldCount（VaultRecordNeedsResyncError
          // による想定されたHOLD）は「失敗ではない」からと切替を許可してよい理由には
          // ならない。HOLD中のrecordは「今は安全に保存完了と確認できない」状態であり、
          // 特にRegistry baseline未確立＋Registry absentの新規recordは、この時点で
          // Vault（旧）側のどこにもMarkdownとして存在しない可能性がある。この直後の
          // clearMemoryData()はIndexedDBを無条件に全クリアするため、HOLD中のまま
          // 切替を進めると、そのrecordが永久に失われる（実機で確認済みの重大なデータ
          // 喪失経路）。failedCount・heldCountのいずれか一方でも0より大きい限り、
          // 切替（＝この先のclearMemoryData()）へは絶対に進まない。
          //
          // 優先順位：真の書き込み失敗（failedCount）がある場合は、従来通り
          // 「保存に失敗した」という文言（"flush-failed"）を優先する。failedCountが
          // 0でheldCountだけがある場合は、専用の"held"を返す。
          //
          // Codex監査対応（M2）：以前はheldByReasonをここで捨てていたため、
          // 「保存先切替のfinal flushで初めてHOLDを検出した」経路では
          // `vaultHoldReasons`（Settings常設表示のtruth source）が更新されず、
          // 一時feedback（「保存先の切り替えを中止しました。」）だけが出て、
          // Settingsを開いても常設のHOLD説明が出ない不整合があった。実測した
          // heldByReasonをそのまま呼び出し元へ返し、`vaultHoldReasons`へ反映する
          // （HOLD時の切替拒否条件・flushロジック自体は一切変更しない）。
          if (flushResult.failedCount > 0) {
            return { status: "flush-failed" };
          }
          if (flushResult.heldCount > 0) {
            return { status: "held", heldByReason: flushResult.heldByReason };
          }
          // 未反映が残る間は切替へ進まない（警告表示には使わない安全判定）
          if (flushResult.supersededUnreflectedCount > 0) {
            return { status: "flush-failed" };
          }

          // 6. flushPendingToVault自身が積んだ書き込みが完了するまで待つ。
          if ((await waitForVaultWrites(Math.max(0, settleDeadline - Date.now()))).timedOut) {
            return { status: "flush-failed" };
          }

          // 7. final flush後に新しいMemory World taskが発生していないことの最終確認。
          // 通常はステップ3で既にpendingMemoryTasksRefは空であり（新規開始は上の
          // isVaultSwitchingRefで止めている、flushPendingToVault自体はこのSetへ
          // 何も登録しない）、ここは即座に0で返るはず。万一何かが残っていれば
          // 同じdrain処理でもう一度待つ（「final flush開始後に、A由来のデータを
          // 新規にIndexedDBへ保存できる経路が無い」ことを、待ち切ることで保証する）。
          if (await drainPendingMemoryTasks(settleDeadline)) {
            return { status: "flush-failed" };
          }
          if (pendingMemoryTasksRef.current.size > 0) {
            console.error("Vault switch: pendingMemoryTasksRef unexpectedly non-empty after drain, aborting");
            return { status: "flush-failed" };
          }

          // Codexレビュー指摘High（timeout/commit TOCTOU）対応：ctx.beginCommit()は
          // 「preparing→committing」の遷移を同期的に確定させる（間にawaitを挟まない
          // 1手順）。trueが返った以降は、このrunVaultSwitchExclusive呼び出しがUIへ
          // timeoutを返すことは無い（vaultWorldLock.ts参照）。falseなら、既に呼び出し元
          // （UI）へtimeout失敗を返してしまった後なので、以降の取り消せない副作用
          // （epoch更新・clear・handle保存）は一切行わず中止する。
          if (!ctx.beginCommit()) {
            return { status: "flush-failed" };
          }

          // ここまでで、旧Vaultへの保存が確認でき、かつ新しいMemory World taskが
          // 一切残っていないことも確認できた。まずactiveVaultEpoch（共有・永続）を
          // 進める——clear/saveVaultHandleがこの後に失敗しても、他タブ（および
          // 自タブ自身の以降の操作）が即座に「stale」と判定して安全側に止まるように
          // するため（clear失敗時に無防備な書き込みを続けないためのfail-safe）。
          const newEpoch = await bumpActiveVaultEpoch(currentSharedEpoch);
          // タブローカルなVault世代も進める（遅れて完了する旧処理からの書き戻しを
          // 無効化する保険。単一タブの主対策は上のdrainPendingMemoryTasks）。
          vaultGenerationRef.current += 1;

          // 8. 現在のMemory World（IndexedDB）をclearする。
          // reset失敗時の扱い：resetMemoryWorldState()（下書き等、DBから完全復元できない
          // UI stateを含む）は、clear・saveVaultHandleの両方が成功するまで呼ばない
          // （このtry/catchの外、排他ロック解放後に行う）。
          try {
            await clearMemoryData();
          } catch (clearError) {
            console.error("Failed to clear local data before vault switch", clearError);
            return { status: "clear-failed" };
          }

          try {
            await saveVaultHandle(newHandle);
            // ここまで（epoch更新・clear・handle保存）が全て成功した最後にだけ、
            // このepochへのswitchが完全にcommitされたことをjournalへ記録する。
            // 途中で例外が起きた場合（この行より前でthrow）はここに到達せず、
            // journalは古いままになる——起動時（下の起動effect）に
            // 「activeVaultEpochとcommittedVaultEpochが一致しない」として検出され、
            // fail-closedに扱われる（Codexレビュー指摘：handle/epoch/sync state
            // failure consistency対応）。
            await markVaultEpochCommitted(newEpoch);
          } catch (saveHandleError) {
            console.error("Failed to save new vault handle after clearing local data", saveHandleError);
            return { status: "save-handle-failed" };
          }

          // タブローカルなepoch参照も、共有ストレージへ書いた新epochと揃える
          // （自分自身の切替直後に自分自身をstaleと誤判定しないため）。
          setTabVaultEpoch(newEpoch);
          // BroadcastChannelはUX通知専用（安全性の根拠にはしない）。他タブが
          // すぐにバナー表示できるよう、成功が確定した直後に送る。
          notifyVaultSwitched(newEpoch);
          return { status: "success" };
        }, Math.max(0, settleDeadline - Date.now()));

        if (exclusiveResult.timedOut) {
          abortAsTimeout();
          return;
        }
        const outcome = exclusiveResult.result;
        if (!outcome || outcome.status === "stale") {
          setVaultConnectFeedback({
            kind: "error",
            message: "別のタブで既に保存先が変更されました。もう一度お試しください。",
          });
          window.setTimeout(() => setVaultConnectFeedback(null), 6000);
          return;
        }
        if (outcome.status === "flush-failed") {
          setVaultConnectFeedback({
            kind: "error",
            message: "今のデータの保存に失敗したため、切り替えを中止しました。もう一度お試しください。",
          });
          window.setTimeout(() => setVaultConnectFeedback(null), 4000);
          return;
        }
        if (outcome.status === "held") {
          // 実機不具合対応（HOLD表示整理）：真の書き込み失敗ではなく、想定された
          // 安全HOLD（VaultRecordNeedsResyncError）が原因で切替を中止した場合。技術用語
          // は出さない。この`vaultConnectFeedback`はあくまで「今回の切替操作の結果」を
          // 伝える一時的なfeedback（数秒で自動的に消える）であり、HOLDの原因説明は
          // Settings側の常設ブロック（`vaultHoldReasons`）が既に担うため、ここでは
          // 重複させない——「操作がどうなったか」だけを短く伝える。
          // Codex監査対応（M2）：このfinal flushが今回のセッションで初めてHOLDを
          // 検出したケースでは、`vaultHoldReasons`がまだnullのまま（起動時flush等が
          // まだ一度も検出していない）ことがある。実測した`heldByReason`をここでも
          // 反映し、Settings常設表示が正しく出るようにする。
          setVaultHoldReasons(outcome.heldByReason);
          setVaultConnectFeedback({
            kind: "error",
            message: "保存先の切り替えを中止しました。",
          });
          window.setTimeout(() => setVaultConnectFeedback(null), 6000);
          return;
        }
        if (outcome.status === "clear-failed" || outcome.status === "save-handle-failed") {
          setVaultConnectFeedback({
            kind: "error",
            message: "切り替えに失敗しました。ページを再読み込みしてからもう一度お試しください。",
          });
          window.setTimeout(() => setVaultConnectFeedback(null), 4000);
          return;
        }

        // clear・新Vaulthandleの永続化の両方が成功して初めて、旧Memory World由来の
        // React state/refを初期化し（H1対応）、新Vaultへコミットする。
        resetMemoryWorldState();
        setVaultHandle(newHandle);
        setVaultStatus("connected");
        // 実機不具合対応（light-check開始漏れ）：world reset・新handle commit・
        // generation確定（`vaultGenerationRef.current += 1`は上の排他ロック内、
        // clearMemoryData()の直前で既に行われている）が完了した、この時点で
        // だけ新Vaultに対するlight-checkを開始する。旧Vaultのlight-check結果が
        // 新Vaultへ混入しないことは、`runVaultLightCheckInBackground`内部の
        // generation capture（呼び出し時点の`vaultGenerationRef.current`を記録し、
        // discovery完了後に不一致なら結果を破棄する）で保証される——ここでは
        // 単に「新Vaultが確定した後に呼ぶ」ことだけを守ればよい。
        await ensureBaselineForConnectedVault(newHandle);
        runVaultLightCheckInBackground(newHandle, false, true);
      } finally {
        // 11. 切替ロック解除（成功・中止・例外いずれの経路でも必ず解除する）。
        setIsVaultSwitching(false);
        isVaultSwitchingRef.current = false;
      }
    } catch (error) {
      const feedback: VaultConnectFeedback =
        error instanceof DOMException && error.name === "AbortError"
          ? { kind: "cancelled", message: "Vault接続をキャンセルしました。" }
          : { kind: "error", message: "Vaultに接続できませんでした。" };
      if (feedback.kind === "error") {
        console.error("Failed to connect vault", error);
      }
      setVaultConnectFeedback(feedback);
      window.setTimeout(() => setVaultConnectFeedback(null), 4000);
    } finally {
      vaultOperationLockRef.current = false;
    }
  }

  /**
   * Codexレビュー指摘（journal lifecycle／incomplete専用recovery）対応：
   * `vaultStatus === "incomplete-switch"`（activeVaultEpochとcommittedVaultEpochの
   * 不一致を検出した状態）からの、専用の再接続経路。呼び出し元はhandleConnectVault
   * （既にvaultOperationLockRef/pickVaultDirectoryを済ませた状態）のみ。
   *
   * 通常のhandleConnectVault（same/different識別に基づく2分岐）とは意図的に
   * 別関数にしている。理由：
   * - 「保存済みhandle（previousHandle）を基準に同じか違うかを判定する」という
   *   既存の識別ロジック自体が、incomplete状態では前提から成立しない
   *   （previousHandleがどの段階まで反映されたものか不明なため、"same"だからと
   *   言って安全に再利用できるとは限らない）。
   * - 「現在のIndexedDB内容をそのまま新Vaultへflushする」通常の初回接続/同一Vault
   *   再選択フローの挙動を、ここでは意図的に行わない（IndexedDBはswitch途中で
   *   clear済み/一部変更済みの可能性があり、何が正しいデータか分からないため）。
   *   代わりに、IndexedDBを必ず先にclearしてから新handleを確定し、Vault側の
   *   Markdown（既存のRebuildability Guarantee＝正）をscanして復元候補として
   *   提示する（ユーザー確認必須、自動書き込みなし）という、既存のVault restore
   *   semanticsに委ねる。
   */
  async function recoverFromIncompleteSwitch(newHandle: FileSystemDirectoryHandle) {
    // ensureVaultSkeletonが失敗する場合（フォルダへアクセスできない等）は、
    // ここでthrowしてhandleConnectVault側の既存catchへ委ねる——その場合、
    // recoveryへは一切進んでいないため、まだ何も打ち切らない。
    await ensureVaultSkeleton(newHandle);

    // Android Vault問題（in-flight scanの協調的キャンセル、abort開始位置の修正）：
    // 到達性確認（ensureVaultSkeleton）が成功し、実際にrecoveryへ進むことが
    // 確定したこの時点で初めて、古いscanへ打ち切りを要求する（H4のロック・epoch
    // 判定は不変）。
    abortInFlightVaultScan();

    // Vault切替優先化：この後の排他ロック取得（runVaultSwitchExclusive）が、
    // 直前のconnect/reauthorizeが始めたbackground flushの共有ロック保持で
    // 長時間ブロックされないよう、ここでbackground flushを中断し、現在
    // 処理中の1itemが終わるまでだけ待つ（flushPendingToVaultInBackground/
    // abortBackgroundFlushAndWaitのコメント参照）。
    await abortBackgroundFlushAndWait();

    const tabEpochAtStart = getTabVaultEpoch();
    type RecoveryOutcome =
      | { status: "success"; epoch: number; handle: FileSystemDirectoryHandle }
      | { status: "stale" }
      | { status: "clear-failed" }
      | { status: "save-handle-failed" };

    const commitResult = await runVaultSwitchExclusive<RecoveryOutcome>(async (ctx) => {
      // 他タブが並行してrecoveryを試みた場合の競合防止（通常のswitchと同じ原則）。
      const currentSharedEpoch = await getActiveVaultEpoch();
      if (tabEpochAtStart === null || currentSharedEpoch !== tabEpochAtStart) {
        return { status: "stale" };
      }

      // Codexレビュー指摘（recovery開始時にincompleteを再確認）対応：destructiveな
      // 副作用（clearMemoryData等）を開始する前に、"今も本当に" journal versionが
      // currentであり、かつ本当にincomplete（committed !== active）であることを
      // 排他ロック内で再確認する。他タブが既にこのepochを正常commit済み
      // （active===committed かつ version===current）だった場合、このタブは
      // 正常worldをclearしてはいけない——何もせずstale扱いで終了する。
      const versionStatus = await getVaultWorldJournalVersion();
      const committedStatus = await getCommittedVaultEpoch();
      const stillIncomplete =
        versionStatus.status === "current" &&
        !(committedStatus.status === "valid" && committedStatus.epoch === currentSharedEpoch);
      if (!stillIncomplete) {
        return { status: "stale" };
      }

      if (!ctx.beginCommit()) {
        return { status: "stale" };
      }

      // 重要：現在のIndexedDB内容は信用しない（incomplete状態＝直前のswitchが
      // どこまで実際に反映されたか不明なため）。「incompleteだからIndexedDBの
      // 現在内容をそのまま新Vaultへflushする」ことはしない——必ず先にclearし、
      // 新Vault handle確定後のscan（この関数の呼び出し元が行う
      // checkForRestoreCandidate）だけを、実際のデータ復元経路とする。
      try {
        await clearMemoryData();
      } catch (clearError) {
        console.error("Failed to clear local data during incomplete-switch recovery", clearError);
        return { status: "clear-failed" };
      }
      vaultGenerationRef.current += 1;

      let newEpoch: number;
      try {
        newEpoch = await bumpActiveVaultEpoch(currentSharedEpoch);
        await saveVaultHandle(newHandle);
        await clearVaultSyncState();
        // handle/epoch/sync state failure consistency対応：epoch更新・clear・
        // handle保存・sync state clearが全て成功した最後にだけjournalへ記録する。
        await markVaultEpochCommitted(newEpoch);
      } catch (saveError) {
        console.error("Failed to save vault handle during incomplete-switch recovery", saveError);
        return { status: "save-handle-failed" };
      }

      setTabVaultEpoch(newEpoch);
      notifyVaultSwitched(newEpoch);
      return { status: "success", epoch: newEpoch, handle: newHandle };
    });

    if (commitResult.timedOut) {
      // timeout時は背後でfnがまだ実行中の可能性がある（state machineが排他ロックを
      // 保持し続ける）。tabVaultEpochには一切触れない——次の試行自体が排他ロックの
      // 直列化により、そのfnの完了を正しく待つ。
      setVaultConnectFeedback({
        kind: "error",
        message: "処理に時間がかかっているため、再接続を中止しました。もう一度お試しください。",
      });
      window.setTimeout(() => setVaultConnectFeedback(null), 6000);
      return;
    }

    const outcome = commitResult.result;
    if (outcome && outcome.status === "success") {
      // Codexレビュー指摘（epoch単独再同期を禁止）対応：activeVaultEpochをlock解放後に
      // 再読みして採用するのではなく、この排他ロック自身が確定させた結果
      // （newEpoch・newHandle）だけをそのまま使う。tab epoch・React handle・
      // saved handle・active/committed epochが、常に「同じrecoveryが確定させた
      // 1つのworld」として揃う（別タブが確定した最新epochだけを後から取り込んで、
      // 古いhandle/React stateと組み合わせる事故を防ぐ）。
      setTabVaultEpoch(outcome.epoch);
      resetMemoryWorldState();
      setVaultHandle(outcome.handle);
      setVaultStatus("connected");
      await ensureBaselineForConnectedVault(outcome.handle);
      // 実機不具合対応（light-check開始漏れ）：incomplete-switch復旧の成功も
      // 「別Vaultへの正常切替」と同じ形（world reset・新handle commit・generation
      // 確定＝この直前の排他ロック内で`vaultGenerationRef.current += 1`済み）
      // のため、通常のVault切替成功時と同じ箇所でlight-checkを開始する。
      runVaultLightCheckInBackground(outcome.handle, false, true);
      return;
    }

    // Codexレビュー指摘（stale loser／recovery途中failure後の再試行）対応：
    // stale（他タブが先にcommitした、または既に正常world化されていた）・
    // clear-failed・save-handle-failedのいずれも、tabVaultEpochを単独で再同期
    // することはしない（Phase 1：安全優先）。crossTabStale相当の状態へ移行し、
    // 既存の「別のタブで保存先が変更されました。再読み込みしてください。」バナーへ
    // 統一する（Vault操作ボタンも連動して無効化される）。reload後は同じstartup
    // flowでhandle・active/committed epoch・versionを取り直す。
    setCrossTabStale(true);
  }

  /**
   * Android等、`restoreVaultHandle()`が"needs-permission"を返した状態
   * （＝以前選択したフォルダのFileSystemDirectoryHandleはIndexedDBに残っているが、
   * ブラウザ管理の書き込み許可がリロードで失効している）から、ユーザーの明示的な
   * クリック（このボタン自体がユーザー操作＝ジェスチャーとなる）を起点に、
   * 同じhandleへrequestPermission()で再許可を求める。
   *
   * 新しいshowDirectoryPicker()は一切呼ばない（＝別フォルダの選び直しにはならない）。
   * 許可が下りなかった場合も、handle・IndexedDBのデータには一切触れず、
   * vaultStatusを"needs-permission"のまま維持し、いつでも再試行できるようにする。
   */
  async function handleReauthorizeVault() {
    // Vault境界の安全性：別Vaultへの切替処理中は、旧Vaultの再許可を同時に走らせない
    // （新規Memory系処理の開始停止の一つ。切替完了後に改めて再許可できる）。
    // vaultOperationLockRefで、handleConnectVault/handleRestoreFromVaultとの
    // 同時実行も防ぐ（Vault操作同士の排他）。
    if (!vaultHandle || isVaultSwitchingRef.current || vaultOperationLockRef.current || crossTabStale) return;
    vaultOperationLockRef.current = true;
    setVaultConnectFeedback(null);
    try {
      const granted = await requestVaultPermission(vaultHandle);
      if (!granted) {
        setVaultConnectFeedback({ kind: "cancelled", message: "アクセスを許可できませんでした。" });
        window.setTimeout(() => setVaultConnectFeedback(null), 4000);
        return;
      }
      setVaultStatus("connected");
      // Android Vault問題（「保存先を変更」ボタン無反応）対応：flush完了を
      // ここでawaitしない（flushPendingToVaultInBackgroundのコメント参照）。
      flushPendingToVaultInBackground(vaultHandle);
      // 実機不具合対応（light-check開始漏れ）：起動時（applyRestoredHandle）は
      // flush直後にrunVaultLightCheckInBackground()を呼んでいたが、
      // needs-permissionからの再許可成功時には呼ばれていなかった。Androidで
      // 「再許可→flushが旧pathでHOLD→light-check未開始→移動先を探索しない」
      // という経路が成立していたため、connected確定後にここでも開始する。
      // 安全条件は起動時の呼び出しと同一（`runVaultLightCheckInBackground`内部の
      // 多重起動防止・generation capture・世代不一致チェック・共有ロックをそのまま
      // 再利用、新しい安全機構は追加しない）。
      runVaultLightCheckInBackground(vaultHandle, false, true);
      // 再許可で権限が戻った場合も、確認済みメモ削除の自動再開を試みる（単位4-2）。
      void autoResumeNoteDeletions({ kind: "ready", root: vaultHandle }).catch(() => {});
    } catch (error) {
      if (handleStaleVaultTabError(error)) return;
      console.error("Failed to reauthorize vault", error);
      setVaultConnectFeedback({ kind: "error", message: "アクセスを再許可できませんでした。" });
      window.setTimeout(() => setVaultConnectFeedback(null), 4000);
    } finally {
      vaultOperationLockRef.current = false;
    }
  }

  /**
   * 「保存先の記録を端末へ追加」の事前確認（dry-run）。保存先を走査して、IndexedDBに無い
   * Conversation／Memory／Sourceの件数を数えるだけで、何も書き込まない。
   */
  async function handleRunVaultRestoreDryRun() {
    if (!vaultHandle || isVaultSwitchingRef.current || vaultOperationLockRef.current || crossTabStale) return;
    const generation = vaultGenerationRef.current;
    vaultOperationLockRef.current = true;
    const endTask = beginMemoryTask();
    setVaultRestoreStatus({ kind: "scanning" });
    try {
      const plan = await withVaultWorldRead(() => planVaultRestore(vaultHandle));
      if (generation !== vaultGenerationRef.current) {
        setVaultRestoreStatus({ kind: "idle" });
        return;
      }
      setVaultRestoreStatus({ kind: "dry-run", counts: plan.counts, generation });
    } catch (error) {
      if (handleStaleVaultTabError(error)) {
        setVaultRestoreStatus({ kind: "idle" });
        return;
      }
      console.error("[Tsumugi] vault restore dry-run failed", error);
      setVaultRestoreStatus({ kind: "error", message: "保存先の記録を確認できませんでした。" });
    } finally {
      endTask();
      vaultOperationLockRef.current = false;
    }
  }

  /**
   * 「端末へ追加する」。dry-run表示後にユーザーが明示的に押した場合だけ実行する。
   * IndexedDBに存在しないrecordだけを追加し（既存recordは上書きしない）、保存先には
   * 一切書き込まない（`restoreMissingRecordsFromVault`参照）。
   */
  async function handleExecuteVaultRestore() {
    const status = vaultRestoreStatus;
    if (status.kind !== "dry-run") return;
    if (!vaultHandle || isVaultSwitchingRef.current || vaultOperationLockRef.current || crossTabStale) return;
    if (status.generation !== vaultGenerationRef.current) {
      setVaultRestoreStatus({ kind: "idle" });
      return;
    }
    const generation = vaultGenerationRef.current;
    vaultOperationLockRef.current = true;
    const endTask = beginMemoryTask();
    setVaultRestoreStatus({ kind: "restoring" });
    try {
      const { result } = await withVaultWorldRead(() =>
        restoreMissingRecordsFromVault(vaultHandle, () => generation !== vaultGenerationRef.current)
      );
      bumpHistoryRefreshToken();
      if (generation !== vaultGenerationRef.current) {
        setVaultRestoreStatus({ kind: "idle" });
        return;
      }
      setVaultRestoreStatus({
        kind: "done",
        inserted: {
          memories: result.insertedMemories,
          conversations: result.insertedConversations,
          sources: result.insertedSources,
        },
        skippedExisting: result.skippedExisting,
        interrupted: result.interrupted,
      });
    } catch (error) {
      if (handleStaleVaultTabError(error)) {
        setVaultRestoreStatus({ kind: "idle" });
        return;
      }
      console.error("[Tsumugi] vault restore failed", error);
      setVaultRestoreStatus({ kind: "error", message: "端末への追加を完了できませんでした。" });
    } finally {
      endTask();
      vaultOperationLockRef.current = false;
    }
  }

  /**
   * 「旧形式ファイルの整理」の事前確認（dry-run）。Vault・Registry・IndexedDBを読み取って全対象・
   * 全前提条件を検証するだけで、何も書き込まない。
   */
  async function handleRunLegacyCleanupDryRun() {
    if (!vaultHandle || isVaultSwitchingRef.current || vaultOperationLockRef.current || crossTabStale) return;
    const generation = vaultGenerationRef.current;
    vaultOperationLockRef.current = true;
    const endTask = beginMemoryTask();
    setLegacyCleanupStatus({ kind: "scanning" });
    try {
      const plan = await withVaultWorldRead(() => planLegacyCleanup(vaultHandle));
      if (generation !== vaultGenerationRef.current) {
        setLegacyCleanupStatus({ kind: "idle" });
        return;
      }
      setLegacyCleanupStatus({ kind: "dry-run", plan, generation });
    } catch (error) {
      if (handleStaleVaultTabError(error)) {
        setLegacyCleanupStatus({ kind: "idle" });
        return;
      }
      console.error("[Tsumugi] legacy cleanup dry-run failed", error);
      setLegacyCleanupStatus({ kind: "error", message: "保存先の状態を確認できませんでした。" });
    } finally {
      endTask();
      vaultOperationLockRef.current = false;
    }
  }

  /**
   * 「整理を実行する」。dry-run表示後にユーザーが明示的に押した場合だけ実行する。旧形式ファイルを
   * 隠しarchiveへ退避し（削除はしない）、検証に通ったmemory-day／conversationだけをRegistry okへ
   * 再確定する。実行時に全前提条件を検証し直す（`executeLegacyCleanup`参照）。途中で失敗・中断しても、
   * もう一度「確認する」→「整理を実行する」で続きから安全に完了できる。
   */
  async function handleExecuteLegacyCleanup() {
    const status = legacyCleanupStatus;
    if (status.kind !== "dry-run" || !status.plan.executable) return;
    if (!vaultHandle || isVaultSwitchingRef.current || vaultOperationLockRef.current || crossTabStale) return;
    if (status.generation !== vaultGenerationRef.current) {
      setLegacyCleanupStatus({ kind: "idle" });
      return;
    }
    const generation = vaultGenerationRef.current;
    vaultOperationLockRef.current = true;
    const endTask = beginMemoryTask();
    setLegacyCleanupStatus({ kind: "executing" });
    try {
      // Registryを更新するため排他ロック（full resync・light-check applyと同じ）。runVaultWorldExclusiveは
      // 内部で整合性確認まで行うため、withVaultWorldReadで包まない（同名ロックの二重要求を避ける）。
      const locked = await runVaultWorldExclusive(() =>
        executeLegacyCleanup(vaultHandle, () => generation !== vaultGenerationRef.current)
      );
      if (locked.timedOut || !locked.result) {
        setLegacyCleanupStatus({ kind: "error", message: "他の操作が実行中のため開始できませんでした。しばらくしてからもう一度お試しください。" });
        return;
      }
      const result = locked.result;
      if (generation !== vaultGenerationRef.current) {
        setLegacyCleanupStatus({ kind: "idle" });
        return;
      }
      setLegacyCleanupStatus({
        kind: "done",
        status: result.status,
        archivedNow: result.archivedNow,
        memoryDaysCommitted: result.memoryDaysCommitted,
        conversationsCommitted: result.conversationsCommitted,
        errors: result.errors,
        postChecks: result.postCheck?.checks ?? [],
        counts: result.postCheck?.counts ?? null,
        idb: result.postCheck?.idb ?? null,
      });
      // cleanupでVaultのファイル構成が変わった場合、退避前のlight-check結果（discovery/classify）は古い。
      // 破棄して、排他ロック解放後に再discoveryする（何も変更していない場合は再実行しない）。
      if (result.archivedNow > 0 || result.memoryDaysCommitted > 0 || result.conversationsCommitted > 0) {
        vaultLightCheckDiscoveryRef.current = null;
        setVaultLightCheckStatus({ kind: "idle" });
        runVaultLightCheckInBackground(vaultHandle);
      }
    } catch (error) {
      if (handleStaleVaultTabError(error)) {
        setLegacyCleanupStatus({ kind: "idle" });
        return;
      }
      console.error("[Tsumugi] legacy cleanup failed", error);
      setLegacyCleanupStatus({
        kind: "error",
        message: "整理を完了できませんでした。もう一度「確認する」から実行すると、続きから安全に完了できます。",
      });
    } finally {
      endTask();
      vaultOperationLockRef.current = false;
    }
  }

  /**
   * 「保存先にない記録の追加」の事前確認（dry-run）。IndexedDB・Registry・Vaultを読み取り、保存先へ
   * 追加できる記録（adoptable）と、確認が必要な記録（blocked＋理由）に分ける。何も書き込まない。
   */
  async function handleRunLocalOnlyDryRun() {
    if (!vaultHandle || isVaultSwitchingRef.current || vaultOperationLockRef.current || crossTabStale) return;
    const generation = vaultGenerationRef.current;
    vaultOperationLockRef.current = true;
    const endTask = beginMemoryTask();
    setLocalOnlyStatus({ kind: "scanning" });
    try {
      const plan = await withVaultWorldRead(() => planAppendLocalRecords(vaultHandle));
      if (generation !== vaultGenerationRef.current) {
        setLocalOnlyStatus({ kind: "idle" });
        return;
      }
      setLocalOnlyStatus({ kind: "plan", plan, generation, excluded: [] });
    } catch (error) {
      if (handleStaleVaultTabError(error)) {
        setLocalOnlyStatus({ kind: "idle" });
        return;
      }
      console.error("[Tsumugi] append-local dry-run failed", error);
      setLocalOnlyStatus({ kind: "error", message: "保存先の状態を確認できませんでした。" });
    } finally {
      endTask();
      vaultOperationLockRef.current = false;
    }
  }

  /** 「内容を確認」で、記録を追加対象から外す／戻す。 */
  function handleToggleLocalOnlyExcluded(key: string) {
    setLocalOnlyStatus((current) => {
      if (current.kind !== "plan") return current;
      const excluded = current.excluded.includes(key) ? current.excluded.filter((k) => k !== key) : [...current.excluded, key];
      return { ...current, excluded };
    });
  }

  /**
   * 「保存先に追加する」。dry-run表示後にユーザーが明示的に押した場合だけ実行する。実行時にworld lock
   * （排他）の中で全条件を検証し直し、通った記録だけを保存先へ書く（`appendLocalRecordsToVault`）。
   * 実行後は、保存先の状態が変わったため、HOLD表示（flushの再計測）と外部変更確認（light-check）を
   * 古い結果のまま残さず、再計測する。
   */
  async function handleExecuteAppendLocal() {
    const status = localOnlyStatus;
    if (status.kind !== "plan") return;
    if (!vaultHandle || isVaultSwitchingRef.current || vaultOperationLockRef.current || crossTabStale) return;
    if (status.generation !== vaultGenerationRef.current) {
      setLocalOnlyStatus({ kind: "idle" });
      return;
    }
    const selections = status.plan.adoptable
      .filter((item) => !status.excluded.includes(item.record.key))
      .map((item) => ({ key: item.record.key, updatedAt: item.record.updatedAt }));
    if (selections.length === 0) return;
    const generation = vaultGenerationRef.current;
    vaultOperationLockRef.current = true;
    const endTask = beginMemoryTask();
    setLocalOnlyStatus({ kind: "executing" });
    try {
      // Registryを更新するため排他ロック（`runVaultWorldExclusive`は内部で整合性確認まで行うため、
      // withVaultWorldReadで包まない）。
      const locked = await runVaultWorldExclusive(() =>
        appendLocalRecordsToVault(vaultHandle, selections, () => generation !== vaultGenerationRef.current)
      );
      if (locked.timedOut || !locked.result) {
        setLocalOnlyStatus({ kind: "error", message: "他の操作が実行中のため開始できませんでした。しばらくしてからもう一度お試しください。" });
        return;
      }
      const result = locked.result;
      if (generation !== vaultGenerationRef.current) {
        setLocalOnlyStatus({ kind: "idle" });
        return;
      }
      setLocalOnlyStatus({ kind: "done", result });
      if (result.writtenCount > 0) {
        // 保存先の状態が変わった：古いHOLD表示・light-checkの保存済み結果を残さず、再計測する
        // （排他ロック解放後に実行する）。
        vaultLightCheckDiscoveryRef.current = null;
        setVaultLightCheckStatus({ kind: "idle" });
        flushPendingToVaultInBackground(vaultHandle);
        runVaultLightCheckInBackground(vaultHandle);
      }
    } catch (error) {
      if (handleStaleVaultTabError(error)) {
        setLocalOnlyStatus({ kind: "idle" });
        return;
      }
      console.error("[Tsumugi] append-local execute failed", error);
      setLocalOnlyStatus({
        kind: "error",
        message: "追加を完了できませんでした。もう一度「確認する」から実行すると、続きから安全に完了できます。",
      });
    } finally {
      endTask();
      vaultOperationLockRef.current = false;
    }
  }

  /**
   * 「保存先に本体が見つからない記録の整理」の事前確認（dry-run）。Registry・保存先・退避先・端末を
   * 読み取り、整理できる記録（本体も復元元も無い）と、整理しない記録（復元できる可能性、別の場所に
   * ある、判断不能）に分ける。何も書き込まない。
   */
  async function handleRunOrphanDryRun() {
    if (!vaultHandle || isVaultSwitchingRef.current || vaultOperationLockRef.current || crossTabStale) return;
    const generation = vaultGenerationRef.current;
    vaultOperationLockRef.current = true;
    const endTask = beginMemoryTask();
    setOrphanStatus({ kind: "scanning" });
    try {
      const plan = await withVaultWorldRead(() => planOrphanCleanup(vaultHandle));
      if (generation !== vaultGenerationRef.current) {
        setOrphanStatus({ kind: "idle" });
        return;
      }
      setOrphanStatus({ kind: "plan", plan, generation });
    } catch (error) {
      if (handleStaleVaultTabError(error)) {
        setOrphanStatus({ kind: "idle" });
        return;
      }
      console.error("[Tsumugi] orphan cleanup dry-run failed", error);
      setOrphanStatus({ kind: "error", message: "保存先の状態を確認できませんでした。" });
    } finally {
      endTask();
      vaultOperationLockRef.current = false;
    }
  }

  /**
   * 「整理する」。dry-run表示後にユーザーが内容を確認して明示的に押した場合だけ実行する。実行時に
   * world lock（排他）の中で全条件を検証し直し、整理前の管理情報を退避してから整理する
   * （`executeOrphanCleanup`）。実行後は、保存先の状態が変わったため、light-checkの保存済み結果を
   * 古いまま残さず、再計測する。「最新の状態」は、この再計測の結果が空のときだけ表示する。
   */
  async function handleExecuteOrphanCleanup() {
    const status = orphanStatus;
    if (status.kind !== "plan" || status.plan.orphans.length === 0) return;
    if (!vaultHandle || isVaultSwitchingRef.current || vaultOperationLockRef.current || crossTabStale) return;
    if (status.generation !== vaultGenerationRef.current) {
      setOrphanStatus({ kind: "idle" });
      return;
    }
    const keys = status.plan.orphans.map((item) => item.key);
    const generation = vaultGenerationRef.current;
    vaultOperationLockRef.current = true;
    const endTask = beginMemoryTask();
    setOrphanStatus({ kind: "executing" });
    try {
      // Registryを更新するため排他ロック（`runVaultWorldExclusive`は内部で整合性確認まで行うため、
      // withVaultWorldReadで包まない）。
      const locked = await runVaultWorldExclusive(() =>
        executeOrphanCleanup(vaultHandle, keys, () => generation !== vaultGenerationRef.current)
      );
      if (locked.timedOut || !locked.result) {
        setOrphanStatus({ kind: "error", message: "他の操作が実行中のため開始できませんでした。しばらくしてからもう一度お試しください。" });
        return;
      }
      const result = locked.result;
      if (generation !== vaultGenerationRef.current) {
        setOrphanStatus({ kind: "idle" });
        return;
      }
      setOrphanStatus({ kind: "done", result });
      if (result.items.some((item) => item.steps.some((step) => step.ok))) {
        // 管理情報が変わった：light-checkの保存済み結果（discovery/classify）を破棄して再計測する
        // （排他ロック解放後に実行する）。
        vaultLightCheckDiscoveryRef.current = null;
        setVaultLightCheckStatus({ kind: "idle" });
        runVaultLightCheckInBackground(vaultHandle);
      }
    } catch (error) {
      if (handleStaleVaultTabError(error)) {
        setOrphanStatus({ kind: "idle" });
        return;
      }
      console.error("[Tsumugi] orphan cleanup failed", error);
      setOrphanStatus({
        kind: "error",
        message: "整理を完了できませんでした。もう一度「確認する」から実行すると、続きから安全に完了できます。",
      });
    } finally {
      endTask();
      vaultOperationLockRef.current = false;
    }
  }

  /**
   * Vault Recovery Apply の事前確認（dry-run）。実行直前にもう一度Planを作り直すため、ここで見せる件数は
   * あくまで目安（実行時に対象が減ることがある。UIはその場合の文言を別途出す）。何も書き込まない。
   */
  async function handleRunRecoveryDryRun() {
    if (!vaultHandle || isVaultSwitchingRef.current || vaultOperationLockRef.current || crossTabStale) return;
    const generation = vaultGenerationRef.current;
    vaultOperationLockRef.current = true;
    const endTask = beginMemoryTask();
    setRecoveryStatus({ kind: "scanning" });
    try {
      // Recovery最終整理フェーズ：Recovery Archiveへ退避済み（内容不変）のrecordを、通常の
      // 「確認が必要」から除外した上でheldCountを数える（`planRecoveryApplyExcludingArchived`）。
      const applyPlan = await withVaultWorldRead(() => planRecoveryApplyExcludingArchived(createRecoveryApplyEnv(vaultHandle)));
      if (generation !== vaultGenerationRef.current) {
        setRecoveryStatus({ kind: "idle" });
        return;
      }
      setRecoveryStatus({ kind: "plan", applyPlan, generation });
    } catch (error) {
      if (handleStaleVaultTabError(error)) {
        setRecoveryStatus({ kind: "idle" });
        return;
      }
      console.error("[Tsumugi] recovery apply dry-run failed", error);
      setRecoveryStatus({ kind: "error", message: "保存先の状態を確認できませんでした。" });
    } finally {
      endTask();
      vaultOperationLockRef.current = false;
    }
  }

  /**
   * Recovery最終整理フェーズ：「古い記録を整理する」。`runLegacyHeldCleanup`自身が
   * `runVaultWorldExclusive`（Recovery apply等と同じ排他区間）を取得するため、ここでは
   * 追加のlockラップをしない（`applyRecovery`等の既存パターンとは異なる点——詳細は
   * `vaultRecoveryLegacyCleanup.ts`のlock order解説を参照）。
   *
   * 「done」は、cleanup自体の成功「かつ」その後のRecovery診断の再実行（archive除外込みの
   * `planRecoveryApplyExcludingArchived`）まで成功した場合だけに進む。この再診断の
   * `heldCount`こそがUIの真実——cleanup内部の集計（`result.archived`等）は内訳の表示にしか
   * 使わない。再診断自体が失敗した場合は成功したかのような表示を一切せず、"verify-failed"へ
   * 進む（fail-safe）。
   */
  async function handleRunLegacyHeldCleanup() {
    if (!vaultHandle || isVaultSwitchingRef.current || vaultOperationLockRef.current || crossTabStale) return;
    const generation = vaultGenerationRef.current;
    vaultOperationLockRef.current = true;
    const endTask = beginMemoryTask();
    setLegacyHeldCleanupStatus({ kind: "executing" });
    let verifying = false;
    try {
      logRecoveryArchiveDiagnostic({ stage: "ui-identity-read" });
      const vaultIdentity = await getVaultIdentityRecord();
      const result = await runLegacyHeldCleanup({ root: vaultHandle, vaultIdentity: vaultIdentity ?? null });
      if (generation !== vaultGenerationRef.current) return;
      if ("notRun" in result) {
        setLegacyHeldCleanupStatus({ kind: "error", message: result.notRun === "recovery-in-progress"
          ? "復旧処理が進行中のため、整理できませんでした。"
          : "他の操作が実行中のため、整理できませんでした。しばらくしてからもう一度お試しください。" });
        return;
      }
      verifying = true;
      logRecoveryArchiveDiagnostic({ stage: "fresh-apply-plan" });
      // Keep the operation guard until remeasurement finishes; no second click or Vault switch.
      const applyPlan = await withVaultWorldRead(() => planRecoveryApplyExcludingArchived(createRecoveryApplyEnv(vaultHandle)));
      if (generation !== vaultGenerationRef.current) return;
      setRecoveryStatus({ kind: "plan", applyPlan, generation });
      setLegacyHeldCleanupStatus({ kind: "done", result, finalHeldCount: applyPlan.heldCount });
    } catch (error) {
      logRecoveryArchiveDiagnostic({ stage: verifying ? "ui-verification-error" : "ui-cleanup-error" }, error);
      if (generation !== vaultGenerationRef.current) return;
      if (handleStaleVaultTabError(error)) {
        setLegacyHeldCleanupStatus({ kind: "idle" });
        return;
      }
      setLegacyHeldCleanupStatus(verifying
        ? { kind: "verify-failed" }
        : { kind: "error", message: "整理できませんでした。元のデータは保持されています。" });
    } finally {
      endTask();
      vaultOperationLockRef.current = false;
    }
  }

  /**
   * 保存先の整合性の背景確認（READ ONLY）。保存先が使え、startupが落ち着いた後に、ビルド × Vault identityごとに、正常と確定するまで
   * 確認する（`checkVaultConsistency`：rawなRecovery planに保存の進行状況を重ねる。保存ロックは取らず、保存処理と重なった走査は
   * 確定させない）。正常と確定したビルド・Vaultでは再起動しても再走査しない。以前の「異常」は次の起動で確認し直す。
   * 保存待ち・未確定のときは、少し後に有限回だけ自動で確認し直す。何も修復しない。
   */
  async function startRecoveryBackgroundCheck(handle: FileSystemDirectoryHandle, force = false) {
    const generation = vaultGenerationRef.current;
    if (recoveryDetectionRanRef.current || recoveryCheckInFlightRef.current === generation) return;
    recoveryDetectionRanRef.current = true;
    recoveryCheckInFlightRef.current = generation;
    const run = runRecoveryBackgroundCheckOnce(handle, generation, force);
    recoveryCheckPromiseRef.current = run;
    try {
      await run;
    } finally {
      if (recoveryCheckInFlightRef.current === generation) recoveryCheckInFlightRef.current = null;
      if (recoveryCheckPromiseRef.current === run) recoveryCheckPromiseRef.current = null;
      // 確認中に押された「もう一度確認する」は、ここで有効な再確認として1回だけ走らせる。
      if (recoveryRecheckQueueRef.current.take(generation, vaultGenerationRef.current)) {
        setRecoveryRecheckQueued(false);
        recoveryDetectionRanRef.current = false;
        recoveryRecheckCountRef.current = 0;
        setRecoveryStatus((current) => (current.kind === "error" || current.kind === "done" ? { kind: "idle" } : current));
        void startRecoveryBackgroundCheck(handle, true);
      } else if (!recoveryRecheckQueueRef.current.queued) {
        setRecoveryRecheckQueued(false);
      }
    }
  }

  async function runRecoveryBackgroundCheckOnce(handle: FileSystemDirectoryHandle, generation: number, force: boolean) {
    const cancelled = () => generation !== vaultGenerationRef.current;
    // 確認は必ず終わる：待機・やり直しは有限回で、尽きたら「確認できませんでした」を表示する（空白のままにしない）。
    const waited = await waitUntilIdle(() => !vaultOperationLockRef.current && !isVaultSwitchingRef.current, cancelled);
    if (waited === "cancelled") return;
    if (waited !== "idle") { recoveryDetectionRanRef.current = false; setRecoveryDetectionFailed(true); return; }
    // 既知の結果がある間は消さない（隠さない）。確認中であることだけを足す。
    setRecoveryChecking(true);
    try {
      const result = await runBackgroundRecoveryCheck(productionRecoveryBackgroundDeps(() => checkVaultConsistency(handle, cancelled)), force);
      if (cancelled()) return;
      if (result.kind === "failed") { recoveryDetectionRanRef.current = false; setRecoveryDetectionFailed(true); return; }
      setRecoveryDetectionFailed(false);
      if (result.kind === "skipped") {
        setConsistencyReport(null);
        setRecoveryStatus((current) => (current.kind === "idle" ? { kind: "clean" } : current));
        return;
      }
      const { report, plan } = result;
      setConsistencyReport(report);
      // 中断journalの検出（起動時）・実行中・開発者向けの確認中の状態は上書きしない。
      setRecoveryStatus((current) =>
        current.kind === "executing" || current.kind === "interrupted" || current.kind === "scanning" ? current
          : report.state === "clean" ? { kind: "clean" } : { kind: "plan", applyPlan: plan, generation });
      if ((report.state === "saving" || report.state === "unsettled") && recoveryRecheckCountRef.current < RECOVERY_RECHECK_LIMIT) {
        recoveryRecheckCountRef.current += 1;
        recoveryDetectionRanRef.current = false;
        window.setTimeout(() => { if (!cancelled()) void startRecoveryBackgroundCheck(handle, force); }, RECOVERY_RECHECK_DELAY_MS);
      }
    } catch (error) {
      recoveryDetectionRanRef.current = false;
      if (handleStaleVaultTabError(error)) return;
      console.error("[Tsumugi] recovery background check failed", error);
      setRecoveryDetectionFailed(true);
    } finally {
      if (generation === vaultGenerationRef.current) setRecoveryChecking(false);
    }
  }

  /** 「もう一度確認する」（READ ONLY）。確認中は待ちに入れ、終わり次第もう一度確認する。自動の再確認の回数も数え直す。 */
  function handleRecheckRecovery() {
    if (!vaultHandle) return;
    if (recoveryRecheckQueueRef.current.request(recoveryCheckInFlightRef.current, vaultGenerationRef.current) === "queued") {
      setRecoveryRecheckQueued(true);
      return;
    }
    // 前回の確認が終わっていれば（要確認・保存待ち・未確定のどれでも）、もう一度確認できる。
    recoveryDetectionRanRef.current = false;
    recoveryRecheckCountRef.current = 0;
    setRecoveryStatus((current) => (current.kind === "error" || current.kind === "done" ? { kind: "idle" } : current));
    void startRecoveryBackgroundCheck(vaultHandle, true);
  }

  // 読めないファイルを本人が削除した後：整合性を再確認し、起動時に測った「外部で変更」の表示も測り直す
  // （アプリ自身の削除を、外部の変更として言い続けないため。競合解決の後と同じ作法）。
  function handleAttentionFileDeleted() {
    if (!vaultHandle) return;
    vaultLightCheckDiscoveryRef.current = null;
    setVaultLightCheckStatus({ kind: "idle" });
    void handleCheckVaultStatus();
    handleRecheckRecovery();
  }

  /**
   * 競合解決の実行と、その結果テキストの保持（Issue #70でSettingsPanelから引き上げ）。
   * 結果はここで保持し、通常の設定画面（再チェック完了までの一時表示）と
   * 詳細な管理パネル（セッション中）の両方へ渡す。
   */
  const resolveConflictAndShow = async (snapshot: ConflictSnapshot, choice: ConflictChoice | NoteDeletedChoice): Promise<ConflictOutcome> => {
    const outcome = await handleResolveConflict(snapshot, choice);
    setConflictResult({ text: conflictOutcomeText(outcome), at: Date.now() });
    return outcome;
  };

  /**
   * 端末と保存先で内容が異なる記録の、ユーザーの選択の実行（vaultConflictResolution.ts）。表示はもう一度確認した結果だけに基づく。
   */
  async function handleResolveConflict(snapshot: ConflictSnapshot, choice: ConflictChoice | NoteDeletedChoice): Promise<ConflictOutcome> {
    if (!vaultHandle || isVaultSwitchingRef.current || crossTabStale) return { kind: "not-started", reason: "busy" };
    const handle = vaultHandle;
    const generation = vaultGenerationRef.current;
    // 直前の確認や修復が終わるのを待ってから始める（すぐに「他の操作が実行中」で断らない。待ち時間は有限）
    const waited = await waitUntilIdle(() => !vaultOperationLockRef.current && !isVaultSwitchingRef.current, () => generation !== vaultGenerationRef.current);
    if (waited !== "idle") return { kind: "not-started", reason: "busy" };
    vaultOperationLockRef.current = true;
    const endTask = beginMemoryTask();
    setAutoRepairOutcome(null);
    setAutoRepairOutcomeAt(null);
    // 前の解決の後に始めた保存（別の経路で管理情報を更新する）を、この解決の確認に重ねない
    await abortBackgroundFlushAndWait(VAULT_SWITCH_SETTLE_TIMEOUT_MS);
    try {
      const conflictEnv = createProductionConflictEnv({
        root: handle,
        backend: getVaultBackend() ?? "unknown",
        build: APP_BUILD_ID,
        isCancelled: () => generation !== vaultGenerationRef.current,
        activeConversationId: conversation.id,
      });
      const outcome = choice === "accept-delete" || choice === "save-as-new-then-accept" || choice === "hold"
        ? await resolveNoteDeletedConflict(conflictEnv, snapshot, choice)
        : await resolveConflict(conflictEnv, snapshot, choice);
      // 削除を受け入れた場合、Vault側に残る由来Memoryは削除計画再開で消す（単位4-4）。
      if (outcome.kind === "note-deleted-done" && outcome.choice !== "hold") {
        void autoResumeNoteDeletions({ kind: "ready", root: handle }).catch(() => {});
      }
      if (generation !== vaultGenerationRef.current || outcome.kind === "not-started") return outcome;
      if (outcome.after) {
        setConsistencyReport(outcome.after);
        setRecoveryStatus(outcome.after.state === "clean" ? { kind: "clean" } : { kind: "idle" });
      }
      if (outcome.kind === "done" || outcome.kind === "note-deleted-done") {
        const adopted = outcome.kind === "done" ? outcome.adopted : null;
        if (adopted) setMemoryObjects((prev) => prev.map((m) => (m.id === adopted.id ? (adopted as MemoryObject) : m)));
        flushPendingToVaultInBackground(handle); // 起動時に測った「未反映」の件数を測り直す（解決した記録を未反映と言い続けない）
        vaultLightCheckDiscoveryRef.current = null;
        setVaultLightCheckStatus({ kind: "idle" });
        runVaultLightCheckInBackground(handle);
        bumpHistoryRefreshToken();
        // 解決の直後の確認は、続く保存と重なることがある。問題が残っていれば、保存が終わってからもう一度確かめる（古い警告を残さない）
        if (outcome.after && outcome.after.state !== "clean") {
          void waitForBackgroundFlushToSettle(VAULT_SWITCH_SETTLE_TIMEOUT_MS).then(() => {
            if (generation !== vaultGenerationRef.current) return;
            recoveryDetectionRanRef.current = false;
            recoveryRecheckCountRef.current = 0;
            void startRecoveryBackgroundCheck(handle, true);
          });
        }
      }
      return outcome;
    } catch (error) {
      if (handleStaleVaultTabError(error)) return { kind: "not-started", reason: "busy" };
      throw error;
    } finally {
      endTask();
      vaultOperationLockRef.current = false;
    }
  }

  /**
   * 通常ユーザー向けの「修復する」。確認の結果の`repairTargets`（今のバージョンで規則により安全に直せる記録）だけを、自動修復
   * （vaultAutoRepair.ts：バックアップ→直前の再照合→排他区間での修復→通常の保存→もう一度確認）で直す。直せる記録が無ければ何も実行しない。
   * 2026-10-03の事例専用の限定修復は、ここからは新しく実行しない：途中で止まった限定修復の続きを完了することだけを行う。
   * 表示はもう一度確認した結果だけに基づき、問題が残っていれば「最新」とは言わない。
   */
  async function handleUserRepair() {
    if (!vaultHandle || isVaultSwitchingRef.current || vaultOperationLockRef.current || crossTabStale) return;
    if (recoveryStatus.kind === "interrupted") {
      const generation = vaultGenerationRef.current;
      vaultOperationLockRef.current = true;
      const endTask = beginMemoryTask();
      setRecoveryStatus({ kind: "executing" });
      let resumed: Awaited<ReturnType<typeof resumeNarrowRepairForUser>>["status"] = "unavailable";
      try {
        resumed = (await resumeNarrowRepairForUser(vaultHandle)).status;
      } catch (error) {
        if (handleStaleVaultTabError(error)) { setRecoveryStatus({ kind: "idle" }); return; }
        console.error("[Tsumugi] resuming the interrupted repair failed", error);
        setRecoveryStatus({ kind: "interrupted" });
        return;
      } finally {
        endTask();
        vaultOperationLockRef.current = false;
      }
      if (generation !== vaultGenerationRef.current) return;
      // 中断していたのが通常の復旧（限定修復ではない）なら、従来どおり通常の再開に任せる。
      if (resumed === "not-repairable") { await handleExecuteRecoveryApply({ resumeOnly: true }); return; }
      if (resumed === "unavailable") { setRecoveryStatus({ kind: "interrupted" }); return; }
      setRecoveryStatus(resumed === "repaired" ? { kind: "idle" } : { kind: "interrupted" });
      setConsistencyReport(null);
      recoveryRecheckCountRef.current = 0;
      recoveryDetectionRanRef.current = false;
      void startRecoveryBackgroundCheck(vaultHandle);
      return;
    }
    const report = consistencyReport;
    if (!report || report.repairTargets.length === 0) return;
    const handle = vaultHandle;
    const generation = vaultGenerationRef.current;
    vaultOperationLockRef.current = true;
    const endTask = beginMemoryTask();
    setAutoRepairOutcome(null);
    setAutoRepairOutcomeAt(null);
    setRecoveryStatus({ kind: "executing" });
    try {
      const outcome = await runProductionVaultAutoRepair({
        root: handle,
        backend: getVaultBackend() ?? "unknown",
        build: APP_BUILD_ID,
        isCancelled: () => generation !== vaultGenerationRef.current,
      });
      if (generation !== vaultGenerationRef.current) return;
      setAutoRepairOutcome(outcome);
      setAutoRepairOutcomeAt(Date.now());
      if (outcome.after) setConsistencyReport(outcome.after);
      setRecoveryStatus(outcome.after?.state === "clean" ? { kind: "clean" } : { kind: "idle" });
      if (outcome.kind === "ran") {
        vaultLightCheckDiscoveryRef.current = null;
        setVaultLightCheckStatus({ kind: "idle" });
        runVaultLightCheckInBackground(handle);
        bumpHistoryRefreshToken();
      }
    } catch (error) {
      if (handleStaleVaultTabError(error)) { setRecoveryStatus({ kind: "idle" }); return; }
      console.error("[Tsumugi] auto repair failed", error);
      setRecoveryStatus({ kind: "error", message: "直すことを完了できませんでした。データはそのまま残しています。もう一度「直す」を押すと、同じ規則で確認し直します。" });
    } finally {
      endTask();
      vaultOperationLockRef.current = false;
    }
  }

  /**
   * 「復旧する」／「再確認して続ける」。前回の実行結果に関わらず同じ関数で良い——`applyRecovery`自体が、
   * 未完了journalがあれば実体を再確認して続きから完了させ（idempotent）、無ければ実行直前にPlanを
   * 作り直してから新規に始める。ユーザーが明示的に押した場合だけ呼ぶ。
   */
  async function handleExecuteRecoveryApply(override?: { confirmed?: RecoveryConfirmedSet; resumeOnly?: boolean }) {
    if (!vaultHandle || isVaultSwitchingRef.current || vaultOperationLockRef.current || crossTabStale) return;
    // M1対応：直前に見せていたPlan（"確認する"の結果）があれば、そのconfirmed set（世界＋対象record ID集合）を
    // そのままApplyへ渡す。"再確認して続ける"（中断からの再開）にはconfirmed setを渡さず、代わりに
    // `resumeOnly: true`を渡す——これにより、今のworldと一致する未完了journalが無い場合（別worldの古い
    // journalしか無い、またはjournalが既に消えている場合を含む）、確認なしで新worldの安全な記録を
    // 自動的にApplyしてしまう（Codexレビュー再指摘）ことを防ぐ。
    // 通常ユーザー向けの「修復する」は、今のバージョンで直せる記録だけのconfirmed setを渡す（handleUserRepair）。
    const resumeOnly = override?.resumeOnly ?? recoveryStatus.kind === "interrupted";
    const confirmed = override?.confirmed ?? (!resumeOnly && recoveryStatus.kind === "plan" ? recoveryStatus.applyPlan.confirmed : undefined);
    const generation = vaultGenerationRef.current;
    vaultOperationLockRef.current = true;
    const endTask = beginMemoryTask();
    setRecoveryStatus({ kind: "executing" });
    try {
      const locked = await runVaultWorldExclusive(() =>
        applyRecovery(createRecoveryApplyEnv(vaultHandle, { isStale: () => generation !== vaultGenerationRef.current }), confirmed, resumeOnly)
      );
      if (locked.timedOut || !locked.result) {
        setRecoveryStatus({ kind: "error", message: "他の操作が実行中のため開始できませんでした。しばらくしてからもう一度お試しください。" });
        return;
      }
      const result = locked.result;
      if (generation !== vaultGenerationRef.current) {
        setRecoveryStatus({ kind: "idle" });
        return;
      }
      if (result.status === "interrupted") {
        setRecoveryStatus({ kind: "interrupted" });
        return;
      }
      // M1対応：確認した内容がその後変わった（world変更等）ため、Applyを拒否した状態。確認済みPlanは
      // 破棄し、もう一度「確認する」からやり直してもらう（idleへ戻し、その旨のメッセージだけを残す）。
      if (result.status === "confirmation-expired") {
        setRecoveryStatus({ kind: "error", message: "確認した内容がその後変わったため、復旧しませんでした。もう一度「確認する」からやり直してください。" });
        return;
      }
      if (result.status === "unavailable" || result.status === "journal-unavailable") {
        setRecoveryStatus({ kind: "error", message: "復旧を開始できませんでした。もう一度「確認する」から実行すると、続きから安全に完了できます。" });
        return;
      }
      setRecoveryStatus({ kind: "done", result });
      // 結果は「最新」と断定しない：整合性を確認し直し、その結果だけを表示・記録する（排他ロックの解放後に始まる）。
      setConsistencyReport(null);
      recoveryRecheckCountRef.current = 0;
      recoveryDetectionRanRef.current = false;
      void startRecoveryBackgroundCheck(vaultHandle);
      if (recoveryDoneLooksLikeSuccess(result)) {
        // 管理情報が変わった：light-checkの保存済み結果を破棄して再計測する（排他ロック解放後に実行する）。
        vaultLightCheckDiscoveryRef.current = null;
        setVaultLightCheckStatus({ kind: "idle" });
        flushPendingToVaultInBackground(vaultHandle);
        runVaultLightCheckInBackground(vaultHandle);
        // M2対応：Recovery成功後、Vault確認結果・Settings表示・History/Calendarが古いstate/cacheの
        // ままにならないよう、既存のHistory refresh tokenを進めて明示的に再取得させる
        // （表示側の「成功扱いにするか」の判定＝`recoveryDoneLooksLikeSuccess`と条件を一致させる）。
        bumpHistoryRefreshToken();
        // Codexレビュー再指摘M2対応：単にidleへ戻すだけでは、古い警告件数・状態がSettingsに
        // 残ったまま見えることがある。「確認する」（`handleCheckVaultStatus`）と同じproduction経路
        // （`recheckVaultStatus`）を実際に再実行し、その結果をSettingsへ反映する
        // （排他ロック解放後に実行する。`runVaultLightCheckInBackground`と同じ非同期の扱い）。
        setVaultStatusCheck({ kind: "checking" });
        recheckVaultStatus(vaultHandle, generation)
          .then((findings) => {
            if (generation !== vaultGenerationRef.current) return;
            setVaultStatusCheck(findings ? { kind: "ready", findings, generation, note: null } : { kind: "idle" });
          })
          .catch((error) => {
            if (handleStaleVaultTabError(error)) return;
            console.error("[Tsumugi] recovery post-check vault status failed", error);
            if (generation === vaultGenerationRef.current) setVaultStatusCheck({ kind: "idle" });
          });
      }
    } catch (error) {
      if (handleStaleVaultTabError(error)) {
        setRecoveryStatus({ kind: "idle" });
        return;
      }
      console.error("[Tsumugi] recovery apply failed", error);
      setRecoveryStatus({ kind: "error", message: "復旧を完了できませんでした。もう一度「確認する」から実行すると、続きから安全に完了できます。" });
    } finally {
      endTask();
      vaultOperationLockRef.current = false;
    }
  }

  /**
   * 統合表示の再測定（「確認する」と、「更新する」「整理する」の実行後に共通）。既存のdry-runを順に実行し
   * （`collectVaultStatusFindings`。全て読み取りのみ）、結果を測定状態へ反映する。呼び出し元が
   * `vaultOperationLockRef`を保持している前提。保存先が切り替わった場合はnullを返す。
   */
  async function recheckVaultStatus(handle: FileSystemDirectoryHandle, generation: number): Promise<VaultStatusFindings | null> {
    // 内部のwriteを安全に落ち着かせてから読む（light-checkの「確認する」と同じ安定境界）。
    const settleDeadline = Date.now() + VAULT_SWITCH_SETTLE_TIMEOUT_MS;
    const aborted = await abortBackgroundFlushAndWait(VAULT_SWITCH_SETTLE_TIMEOUT_MS);
    if (aborted.timedOut) throw new Error("settle-timeout");
    if ((await waitForVaultWrites(Math.max(0, settleDeadline - Date.now()))).timedOut) throw new Error("settle-timeout");
    if (generation !== vaultGenerationRef.current) return null;
    const findings = await withVaultWorldRead(() => collectVaultStatusFindings(handle));
    if (generation !== vaultGenerationRef.current) return null;
    setVaultMeasure({ generation, lightCheck: findings.measure.lightCheck, diff: findings.measure.diff });
    setVaultHoldMeasure({ measured: true, count: findings.measure.holdCount });
    // 既存の「外部の変更」の表示（詳細）も、この再測定の結果に揃える。
    if (findings.lightCheck.result.counts && unresolvedLightCheckCount(findings.lightCheck.result.counts) > 0) {
      vaultLightCheckDiscoveryRef.current = { discovery: findings.lightCheck.discovery, generation };
      setVaultLightCheckStatus({ kind: "classified", result: findings.lightCheck.result, generation });
    } else {
      vaultLightCheckDiscoveryRef.current = null;
      setVaultLightCheckStatus({ kind: "idle" });
    }
    return findings;
  }

  function trackConversationWrite<T>(work: Promise<T>): Promise<T> {
    const writes = conversationWritesRef.current;
    const entry = work.catch(() => {});
    writes.add(entry);
    void entry.then(() => writes.delete(entry));
    return work;
  }

  /**
   * 保存先の変更を端末へ取り込む処理を、開いている会話と食い違わないように実行する。画面の会話は端末の記録の
   * コピーなので、取り込みの後も古いままだと、次の送信で外部の編集を消してしまう。先に書き込み中の処理を待ち、
   * 取り込みの間は新しい書き込みを始めさせず、端末の記録が変わったときだけ画面の会話を読み直す。待ちきれないときは
   * 何も取り込まない（呼び出し元が「完了できませんでした」を表示する）。
   */
  async function keepOpenConversationCurrent<T>(apply: () => Promise<T>): Promise<T> {
    const deadline = Date.now() + VAULT_SWITCH_SETTLE_TIMEOUT_MS;
    while (conversationWritesRef.current.size > 0) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("settle-timeout");
      await Promise.race([
        Promise.allSettled([...conversationWritesRef.current]),
        new Promise((resolve) => window.setTimeout(resolve, remaining)),
      ]);
    }
    openConversationUpdatingRef.current = true;
    setBusy(true);
    const id = latestConversationRef.current.id;
    let before: string | null = null;
    try {
      before = JSON.stringify((await getConversation(id)) ?? null);
      return await apply();
    } finally {
      try {
        const after = await getConversation(id);
        if (after && before !== null && before !== "null" && JSON.stringify(after) !== before && latestConversationRef.current.id === id) {
          latestConversationRef.current = after;
          setConversation(after);
        }
      } catch (error) {
        console.error("[Tsumugi] could not re-read the open conversation", error);
      }
      openConversationUpdatingRef.current = false;
      setBusy(false);
    }
  }

  /** 「確認する」。既存のdry-runを順に実行して、必要な対応を導く（何も書き込まない）。 */
  /** 手動の確認・反映の後は、整合性の表示も今の状態で確かめ直す（前回の判定を残さない）。保存が終わってから読む。 */
  function recheckConsistencyAfterSaves(handle: FileSystemDirectoryHandle, generation: number) {
    void waitForBackgroundFlushToSettle(VAULT_SWITCH_SETTLE_TIMEOUT_MS).then(() => {
      if (generation !== vaultGenerationRef.current) return;
      recoveryDetectionRanRef.current = false;
      recoveryRecheckCountRef.current = 0;
      void startRecoveryBackgroundCheck(handle, true);
    });
  }

  /**
   * 「確認する」の入口。確認中の押し直しは新しい確認を競合させず、実行中の
   * 確認へ合流する（操作が無言で消えたり二重に走ったりしない）。
   */
  function handleCheckVaultStatus(): Promise<void> {
    return joinInFlight(vaultStatusCheckInFlightRef, () => checkVaultStatusOnce());
  }

  async function checkVaultStatusOnce(): Promise<void> {
    if (!vaultHandle || isVaultSwitchingRef.current || crossTabStale) return;
    const generation = vaultGenerationRef.current;
    vaultStatusMeasureSeqRef.current += 1;
    // 押した直後から「確認しています…」を出す。背景確認・他操作の完了を
    // 待っている間も、押した操作が進んでいることが分かるようにする。
    setVaultStatusCheck({ kind: "checking" });
    // 起動時・日次の背景確認や別のVault操作と競合しても、無言で諦めない：
    // 既存の処理の完了へ合流してから測る。待ち切れない場合と、待機中に
    // 保存先が切り替わった場合は、理由を表示して「もう一度確認する」へつなぐ
    // （古い保存先の結果を新しい保存先の表示には出さない）。
    for (;;) {
      if (generation !== vaultGenerationRef.current) {
        setVaultStatusCheck({ kind: "error", message: "保存先が切り替わったため、確認できませんでした。" });
        return;
      }
      if (startupVaultWorkRef.current || startupBootstrapRef.current || vaultLightCheckInFlightRef.current || recoveryCheckPromiseRef.current) {
        const waited = await waitUntilIdle(
          () => !startupVaultWorkRef.current && !startupBootstrapRef.current && !vaultLightCheckInFlightRef.current && !recoveryCheckPromiseRef.current,
          () => generation !== vaultGenerationRef.current,
          { maxWaitMs: VAULT_STATUS_CHECK_JOIN_TIMEOUT_MS }
        );
        if (waited === "timeout") {
          setVaultStatusCheck({ kind: "error", message: "ほかの確認が終わらなかったため、確認できませんでした。" });
          return;
        }
        continue;
      }
      if (vaultOperationLockRef.current || isVaultSwitchingRef.current) {
        const waited = await waitUntilIdleOrGenerationChange(
          () => !vaultOperationLockRef.current && !isVaultSwitchingRef.current,
          () => vaultGenerationRef.current
        );
        if (waited === "timeout") {
          setVaultStatusCheck({ kind: "error", message: "ほかの処理が終わらなかったため、確認できませんでした。" });
          return;
        }
        continue;
      }
      break;
    }
    if (!vaultHandle || crossTabStale) {
      setVaultStatusCheck({ kind: "idle" });
      return;
    }
    // ここからロック取得までawaitを挟まない（確認と取得の間に他操作を入れない）。
    vaultOperationLockRef.current = true;
    const endTask = beginMemoryTask();
    try {
      const findings = await recheckVaultStatus(vaultHandle, generation);
      if (!findings) {
        setVaultStatusCheck({ kind: "error", message: "保存先が切り替わったため、確認できませんでした。" });
        return;
      }
      vaultStatusMeasureSeqRef.current += 1;
      vaultStatusCheckRef.current = { kind: "ready", findings, generation, note: null };
      setVaultStatusCheck(vaultStatusCheckRef.current);
      setVaultStatusCheckedAt(Date.now());
      // 確認のために中断したflushの残り（通常の保存の未反映分）を再開する。
      flushPendingToVaultInBackground(vaultHandle);
      // 反映できる変更があるときは、ここで「違い」と言わない（「更新する」の後に確かめる）
      if (!findings.updatableRecords.length) recheckConsistencyAfterSaves(vaultHandle, generation);
    } catch (error) {
      if (handleStaleVaultTabError(error)) {
        setVaultStatusCheck({ kind: "idle" });
        return;
      }
      console.error("[Tsumugi] vault status check failed", error);
      setVaultStatusCheck({ kind: "error", message: "保存先の状態を確認できませんでした。" });
      flushPendingToVaultInBackground(vaultHandle);
    } finally {
      endTask();
      vaultOperationLockRef.current = false;
    }
  }

  /**
   * 「更新する」／「整理する」の共通の流れ：実行（既存の実行処理を順に呼ぶ）→ 保存先の状態が変わった可能性が
   * あれば、既存のUI状態（履歴）と保存の測定を更新 → 全体を再測定。「最新の状態です」は、この再測定の
   * 結果が全て0のときだけ表示する（実行の成功だけでは表示しない）。
   */
  async function runVaultStatusAction(label: string, action: (handle: FileSystemDirectoryHandle, findings: VaultStatusFindings, generation: number) => Promise<{ steps: VaultStatusStep[]; changed: boolean }>) {
    const status = vaultStatusCheck;
    if (status.kind !== "ready") return;
    if (!vaultHandle || isVaultSwitchingRef.current || vaultOperationLockRef.current || crossTabStale) return;
    if (status.generation !== vaultGenerationRef.current) {
      setVaultStatusCheck({ kind: "idle" });
      return;
    }
    const generation = vaultGenerationRef.current;
    vaultOperationLockRef.current = true;
    const endTask = beginMemoryTask();
    setVaultStatusCheck({ kind: "working", label });
    try {
      const outcome = await keepOpenConversationCurrent(() => action(vaultHandle, status.findings, generation));
      if (generation !== vaultGenerationRef.current) {
        setVaultStatusCheck({ kind: "idle" });
        return;
      }
      if (outcome.changed) bumpHistoryRefreshToken();
      const findings = await recheckVaultStatus(vaultHandle, generation);
      if (!findings) {
        setVaultStatusCheck({ kind: "idle" });
        return;
      }
      vaultStatusMeasureSeqRef.current += 1;
      vaultStatusCheckRef.current = { kind: "ready", findings, generation, note: outcome.steps.filter((step) => !step.ok) };
      setVaultStatusCheck(vaultStatusCheckRef.current);
      setVaultStatusCheckedAt(Date.now());
      flushPendingToVaultInBackground(vaultHandle);
      recheckConsistencyAfterSaves(vaultHandle, generation);
    } catch (error) {
      if (handleStaleVaultTabError(error)) {
        setVaultStatusCheck({ kind: "idle" });
        return;
      }
      console.error("[Tsumugi] vault status action failed", error);
      setVaultStatusCheck({
        kind: "error",
        message: "完了できませんでした。もう一度「確認する」から実行すると、続きから安全に完了できます。",
      });
      flushPendingToVaultInBackground(vaultHandle);
    } finally {
      endTask();
      vaultOperationLockRef.current = false;
    }
  }

  function handleUpdateVaultStatus() {
    return runVaultStatusAction("更新しています…", (handle, findings, generation) =>
      applyVaultStatusUpdate(handle, findings, () => generation !== vaultGenerationRef.current)
    );
  }

  function handleCleanupVaultStatus() {
    return runVaultStatusAction("整理しています…", (handle, findings, generation) =>
      applyVaultStatusCleanup(handle, findings, () => generation !== vaultGenerationRef.current)
    );
  }

  async function handleRestoreFromVault() {
    // Vault境界の安全性：Vault操作同士の排他＋切替処理中・stale判定中は新規のRestore
    // 開始をさせない。
    if (!restoreCandidate || isVaultSwitchingRef.current || vaultOperationLockRef.current || crossTabStale) return;
    const candidate = restoreCandidate;
    vaultOperationLockRef.current = true;
    // Codexレビュー指摘High-3：Restore全体（全put完了・state反映まで）をMemory World
    // taskとして追跡する。開始時点のVault世代を覚えておき、各DB書き込みの直前で
    // 世代が変わっていないかを確認する（「旧generationならDBへ書く前に停止できる
    // ようにする」という指摘への対応：UI stateだけでなくIndexedDBへのput自体を、
    // 世代が変わった時点で止める）。H4対応：関数全体をwithVaultWorldReadで包み、
    // 共有ロック＋activeVaultEpoch確認も行う（タブローカルなgeneration checkと
    // 二重の保護になる）。
    const generation = vaultGenerationRef.current;
    const endTask = beginMemoryTask();
    setRestoreStatus("restoring");
    try {
      // Android Vault起動高速化：実際のDB書き込みはrestoreScanToIndexedDB
      // （自動restoreと共通の唯一の実装）に委譲する。
      const outcome = await withVaultWorldRead(() => restoreScanToIndexedDB(candidate.scan, generation));
      if (outcome.status === "restored") {
        setRestoreStatus("done");
        setRestoreCandidate(null);
        bumpHistoryRefreshToken();
      }
    } catch (error) {
      if (handleStaleVaultTabError(error)) {
        setRestoreStatus("idle");
        return;
      }
      console.error("Failed to restore from vault", error);
      if (generation === vaultGenerationRef.current) setRestoreStatus("idle");
    } finally {
      endTask();
      vaultOperationLockRef.current = false;
    }
  }

  /**
   * 「この端末のTsumugiデータを完全に削除」（PC / Android / iPhone / iPad共通）。
   * ここでは削除しない。確認画面（SettingsPanel）を通った後、durable wipe markerを書いてページを
   * リロードするだけ。実際の削除は、リロード後にアプリ本体が起動する前に`WipeGate`が行う
   * （実行中のCapture・Connect・Reflection・会話保存・Vault書き込み等が古いデータを書き戻さないようにするため。
   * 詳細は`dataWipe.ts`）。markerを書けなかった場合は何も変更せず、エラーを表示する。
   */
  function handleWipeAllData() {
    setDeleteDataFeedback({ kind: "busy", message: "削除を開始しています…" });
    try {
      requestFullWipe();
    } catch (error) {
      console.error("Failed to start full wipe", error);
      setDeleteDataFeedback({ kind: "error", message: "削除を開始できませんでした。何も削除していません。" });
      window.setTimeout(() => setDeleteDataFeedback(null), 6000);
      return;
    }
    window.location.reload();
  }

  /**
   * 実機不具合対応（孤立UIコードの整理）：以前ここには「Vaultを再同期」ボタンの
   * 進行状況監視effect（vaultResyncTakingLong）と、そのボタンから呼ばれていた
   * handleResyncVault（resyncVaultRegistryのUIラッパー）があった。Android実機
   * 確認の結果、full resyncを通常ユーザー向け復旧操作として使わない方針に変更し、
   * SettingsPanel.tsxからそのボタン（およびpropsのvaultResyncFeedback／
   * vaultResyncTakingLong／onResolveVaultHold）を削除した時点で、これらは
   * どこからも呼ばれないReact側コードになったため削除した。
   *
   * resyncVaultRegistry本体（vault.ts）およびfull resyncエンジン自体は
   * 削除・変更していない——将来advanced/debug用途で再度UIハンドラを作る際は、
   * resyncVaultRegistry(vaultHandle)を直接呼び出すところから再構築できる。
   */

  /**
   * 軽量「外部の変更」検知フロー：「確認する」＝Level 3。起動時（Level 1/2）で
   * 見つかったcandidate（`vaultLightCheckDiscoveryRef`）だけを対象に、既存の
   * classification engineをそのまま使って本文read・分類を行う
   * （`classifyVaultLightCheckCandidates`、vault.ts参照）。Vault全体は読まない。
   * 「Registry」「resync」等の内部用語はここでもUIへ出さない。
   *
   * Codex指摘対応（L3安定境界）：`writeConversationMarkdownImpl`等の内部write
   * （Markdown本体→Registry upsertの順に、`enqueueVaultWrite`の1itemとして
   * 直列実行される）が進行中にL3がRegistry snapshotを読むと、「新Markdown＋
   * 旧Registry」という中間状態を「外部編集」と誤認しうる。これを避けるため、
   * classify本体を呼ぶ直前に、既存primitiveだけで安定境界を作る：
   *   1. `abortBackgroundFlushAndWait()`（既存、Vault切替直前にも使っている）で
   *      background flushのループ自体を止め、現在処理中の最大1item分だけ待つ。
   *   2. `waitForVaultWrites()`（既存、vault.tsのwrite queueを外側から
   *      ポーリングするだけの軽量関数、Vault切替のfinal flush待機で使用中）で、
   *      その時点までにenqueueされた全item（実行中の1件を含む）が完了する
   *      （＝Markdown本体とRegistry upsertの両方が完了する。両者は同一queue
   *      itemの中で直列に行われるため、queueがdrainした時点で必ず両方済み）
   *      まで待つ。
   * この2つはいずれも`withVaultWorldRead`/`runVaultWorldExclusive`等のVault
   * world lock（"tsumugi-vault-world"）を一切取得・保持しない、ロックの外側での
   * 待機のため、その後の`withVaultWorldRead`呼び出しとの間でロックの再要求
   * （自己デッドロックの原因）は発生しない。
   *
   * 実機不具合対応（Android確認停止）：手順1の`abortBackgroundFlushAndWait()`は
   * 元々timeoutが無く、tracked background flushが単発のFile System Access API
   * 呼び出し（cancel不可）の途中で止まっていると、この待機自体が無期限に
   * 止まり、手順2の`waitForVaultWrites`側のtimeoutへ到達できなかった
   * （実機で確認された「確認しています…」が終わらない不具合の原因）。
   * これを踏まえ、手順1にも`VAULT_SWITCH_SETTLE_TIMEOUT_MS`を予算として渡す
   * ようにした。timeoutしても、tracked flush自体（`backgroundFlushInFlightPromiseRef`
   * が指す既存Promise）はcancelされず裏で自然完了に任せる——classifyは
   * 読み取り専用なので、ここで進むのを諦めて安全側にエラー表示して終える
   * （「危険な書き込みを裏で続けさせたままUIだけ先へ進む」Promise.race方式は
   * 使わない）。
   *
   * 完全性の限界（正直な開示）：この2手順は「新しいbackground flush」と
   * 「待機開始時点までにenqueue済みのwrite」を確実に安定させるが、待機完了の
   * 直後・classify呼び出し直前の一瞬に、ユーザーの別操作（会話送信等）に由来する
   * 新しいinteractive writeが割り込む可能性そのものはゼロにはできない
   * （`isVaultSwitchingRef`のような全操作停止フラグは、今回のスコープでは
   * 「軽い確認操作」に対して過大な副作用となるため使わない）。この残余リスクは
   * 既存のH1 apply直前再検証（`reverifyVaultLightCheckCandidateBeforeApply`）が
   * 安全側（stale判定→apply拒否）で吸収する設計のため、致命的ではないと判断した。
   */
  async function handleConfirmVaultLightCheck() {
    const stored = vaultLightCheckDiscoveryRef.current;
    // 安全性レビュー対応（H2）：discovery開始時点のVault世代と現在の世代が
    // 一致しない場合、別Vaultで見つかった候補を今のVaultへ適用してしまう
    // ことになるため、古い候補を破棄してidleへ戻す。
    if (stored && stored.generation !== vaultGenerationRef.current) {
      vaultLightCheckDiscoveryRef.current = null;
      setVaultLightCheckStatus({ kind: "idle" });
      return;
    }
    if (!stored || !vaultHandle || isVaultSwitchingRef.current || vaultOperationLockRef.current || crossTabStale) return;
    const generation = stored.generation;
    vaultOperationLockRef.current = true;
    setVaultLightCheckStatus({ kind: "classifying" });
    try {
      // L3安定境界（Codex指摘対応）：classifyへ進む前に、内部writeを安全に
      // settleさせる。ロックは一切取得しない（ロック外の待機）。
      // 実機不具合対応：手順1にもtimeoutを持たせ（上記コメント参照）、
      // 2手順合計でVAULT_SWITCH_SETTLE_TIMEOUT_MSの予算を共有する
      // （Vault切替フローの`settleDeadline`パターンと同じ考え方）。
      const settleDeadline = Date.now() + VAULT_SWITCH_SETTLE_TIMEOUT_MS;
      const abortWaitResult = await abortBackgroundFlushAndWait(VAULT_SWITCH_SETTLE_TIMEOUT_MS);
      if (abortWaitResult.timedOut) {
        // 進行中のbackground flushが規定時間内に収まらなかった：flush自体は
        // 裏で継続させたまま、classifyへは進まず安全側にエラー表示して終える
        // （「もう一度確認する」でLevel 1/2からやり直せる）。
        setVaultLightCheckStatus({ kind: "error", message: "外部の変更を確認できませんでした。" });
        return;
      }
      if (generation !== vaultGenerationRef.current) {
        // 待機中にVaultが切り替わっていた：この候補は今のVaultのものではない。
        vaultLightCheckDiscoveryRef.current = null;
        setVaultLightCheckStatus({ kind: "idle" });
        return;
      }
      const settle = await waitForVaultWrites(Math.max(0, settleDeadline - Date.now()));
      if (settle.timedOut) {
        // 書き込みが収まらない：不安定な状態でclassifyへ進まず、エラー表示
        // して終える（「もう一度確認する」でLevel 1/2からやり直せる）。
        setVaultLightCheckStatus({ kind: "error", message: "外部の変更を確認できませんでした。" });
        return;
      }
      if (generation !== vaultGenerationRef.current) {
        // 待機中にVaultが切り替わっていた：この候補は今のVaultのものではない。
        vaultLightCheckDiscoveryRef.current = null;
        setVaultLightCheckStatus({ kind: "idle" });
        return;
      }
      const result = await withVaultWorldRead(() => classifyVaultLightCheckCandidates(vaultHandle, stored.discovery));
      void autoResumeNoteDeletions({ kind: "ready", root: vaultHandle })
        .then((r) => { if (r.resumed > 0) bumpHistoryRefreshToken(); })
        .catch(() => {});
      // 背景経路と同じく、削除伝播の確定を履歴へ通知する（PR #128 Codex P2）
      bumpHistoryRefreshToken();
      if (generation !== vaultGenerationRef.current) {
        // classify実行中にVaultが切り替わった：この結果は今のVaultのものではない。
        vaultLightCheckDiscoveryRef.current = null;
        setVaultLightCheckStatus({ kind: "idle" });
        return;
      }
      // レビュー修正（Case 6対応）：Level 2はTsumugi管理外の`.md`もcandidate化
      // しうる（本文を読まないため区別できない）。Level 3で実際に読んだ結果、
      // 反映すべき変更が1件も無かった場合（例：候補が全てTsumugi管理外の
      // Markdownだった、または全てunchangedだった場合）は、"classified"
      // （「変更を反映」ボタン付き）を表示せず、"idle"へ自然に戻す——反映対象が
      // 無いのに操作可能なボタンを出さないため。
      const actionableCount =
        result.counts.added +
        result.counts.edited +
        result.counts.moved +
        result.counts.conflict +
        result.counts.missing +
        result.counts.unreadable;
      if (actionableCount === 0) {
        vaultLightCheckDiscoveryRef.current = null;
        setVaultLightCheckStatus({ kind: "idle" });
      } else {
        setVaultLightCheckStatus({ kind: "classified", result, generation });
      }
    } catch (error) {
      if (handleStaleVaultTabError(error)) {
        setVaultLightCheckStatus({ kind: "idle" });
        return;
      }
      console.error("[Tsumugi] light check classify failed", error);
      setVaultLightCheckStatus({ kind: "error", message: "外部の変更を確認できませんでした。" });
    } finally {
      vaultOperationLockRef.current = false;
    }
  }

  /**
   * 安全性レビュー対応（M1/M3）：「もう一度確認する」。stale発生時／確認や
   * 反映に失敗した時のいずれからも、古いclassification/discoveryを一切
   * 再利用せず、Level 1/2 discoveryからやり直す。
   */
  function handleRetryVaultLightCheck() {
    vaultLightCheckDiscoveryRef.current = null;
    if (!vaultHandle) {
      setVaultLightCheckStatus({ kind: "idle" });
      return;
    }
    runVaultLightCheckInBackground(vaultHandle, true);
  }

  /**
   * 軽量「外部の変更」検知フロー：「変更を反映」＝Level 4。Level 3の分類結果
   * （React stateに保持済み）だけを対象に、apply直前の再検証（追加条件2）を
   * 挟んだ上で、既存の`applyVaultResyncScanResult`（無変更）へ渡す
   * （`applyVaultLightCheckCandidates`、vault.ts参照）。Vault全体の再scanは
   * 行わない。`resyncVaultRegistry`を呼ばないため、baselineEstablishedAt／
   * lastFullResyncAtはこのフローからは更新されない。
   */
  async function handleApplyVaultLightCheck() {
    const status = vaultLightCheckStatus;
    if (status.kind !== "classified") return;
    if (!vaultHandle || isVaultSwitchingRef.current || vaultOperationLockRef.current || crossTabStale) return;
    // 安全性レビュー対応（H2）：classification開始時点のVault世代と現在の世代を比較。
    if (status.generation !== vaultGenerationRef.current) {
      vaultLightCheckDiscoveryRef.current = null;
      setVaultLightCheckStatus({ kind: "idle" });
      return;
    }
    const records = status.result.records;
    const localSnapshots = status.result.localSnapshots;
    vaultOperationLockRef.current = true;
    setVaultLightCheckStatus({ kind: "applying" });
    try {
      // 安全性レビュー対応（Lock設計）：applyVaultLightCheckCandidatesは内部で
      // 既存の`runVaultWorldExclusive`（full resyncと同じ排他ロックhelper）を
      // 使うため、ここではwithVaultWorldRead（共有ロック）で包まない——同名
      // ロックの共有→排他という二重要求による自己デッドロックを避けるため。
      const outcome = await keepOpenConversationCurrent(() => applyVaultLightCheckCandidates(vaultHandle, records, localSnapshots));
      void autoResumeNoteDeletions({ kind: "ready", root: vaultHandle }).catch(() => {});
      void runNoteCleanup({ kind: "ready", root: vaultHandle }).catch(() => {});

      if (outcome.timedOut) {
        setVaultLightCheckStatus({ kind: "error", message: "外部の変更を確認できませんでした。" });
        return;
      }
      if (status.generation !== vaultGenerationRef.current) {
        // apply実行中にVaultが切り替わった：反映結果は元のVaultに対するもの。
        vaultLightCheckDiscoveryRef.current = null;
        setVaultLightCheckStatus({ kind: "idle" });
        return;
      }

      bumpHistoryRefreshToken();

      // 安全性レビュー対応（M1/M3）：stale skip・apply失敗・Level 3時点で読めな
      // かったcandidate（`status.result.counts.unreadable`——これらは
      // `applyVaultLightCheckCandidates`へ渡すrecordsに含まれないため、
      // applyErrors/staleSkippedのどちらにも現れず反映もされない）のいずれかが
      // 1件でもあれば単純な成功状態にしない。古いclassification/discoveryは
      // 再利用せず、「もう一度確認する」でLevel 1/2からやり直す。
      // 実機不具合対応（誤った成功表示）：`applySingleRecordOutcome`/
      // `applyMemoryDayOutcome`の"conflict"は例外を投げない「正常な処理結果」
      // （vault.ts参照）のため、以前はここに含まれておらず、conflictが残った
      // ままでも「外部の変更を反映しました。」という成功表示になっていた。
      // `outcome.counts.conflict`（apply後の実際のfinalOutcomeを集計した値）を
      // 確認対象に加える。
      const hasUnresolvedConflict = outcome.counts.conflict > 0;
      const hasIssue =
        outcome.staleSkipped.length > 0 ||
        outcome.applyErrors.length > 0 ||
        status.result.counts.unreadable > 0 ||
        hasUnresolvedConflict;
      vaultLightCheckDiscoveryRef.current = null;
      if (hasIssue) {
        const message = hasUnresolvedConflict ? "確認が必要な記録があります。" : "一部の変更を確認できませんでした。";
        setVaultLightCheckStatus({ kind: "partial", message });
      } else {
        setVaultLightCheckStatus({ kind: "applied" });
      }
      // UX調査対応（HOLD原因の区別）：light-checkとvaultHoldReasons（Tsumugi自身の
      // 保存保留）は別の仕組みのため、ここでは`vaultHoldReasons`を操作しない
      // （以前は「反映によりHOLD状態の一部が解消された可能性がある」として楽観的に
      // falseへ戻していたが、light-check applyがRegistryを更新するのはこのapplyが
      // 対象にしたcandidateだけであり、HOLDの原因（baseline未確立等）を一般に
      // 解消するとは限らないため、誤って安心させない）。HOLDの実際の解消有無は
      // 次回のflushでheldByReasonが正しく再計測される。
    } catch (error) {
      if (handleStaleVaultTabError(error)) {
        setVaultLightCheckStatus({ kind: "idle" });
        return;
      }
      console.error("[Tsumugi] light check apply failed", error);
      setVaultLightCheckStatus({ kind: "error", message: "外部の変更を反映できませんでした。" });
    } finally {
      vaultOperationLockRef.current = false;
    }
  }

  /**
   * 入り口再編・単位1（2026-12-15）：終了操作の統一。終了ボタンは「会話を終える」
   * 1つで、振り返り（Reflection）の生成有無をユーザーに選択させない。
   *
   * 順序：endedAt と reflectionPending を先に保存 → Capture → 条件
   * （lib/endReflection.ts。旧日記入口、または Capture 結果に "diary" type を
   * 含む場合）を満たせば振り返りを自動生成 → 結果カード。
   * 振り返り生成の失敗は終了・本文保存・Capture済みMemoryに影響しない。
   * 未完了の間は reflectionPending が立ったまま残り、結果カード／履歴詳細から
   * 再試行できる（handleRetryReflection）。現行 handleEndSession の欠陥
   * （振り返り失敗後に再試行できず、未終了のまま追記できて追記分が二度と
   * Capture されない）は、endedAt を振り返り成功に紐付けないことで解消する。
   */
  async function handleEndConversation() {
    // Vault境界の安全性：切替処理中は新規の会話終了（Capture）開始をさせない。
    if (openConversationUpdatingRef.current || isVaultSwitchingRef.current || crossTabStale) return;
    const endTask = beginMemoryTask();
    setEndingConversation(true);
    if (sendStatus === "endSaveFailed") setSendStatus("idle");
    const endingId = latestConversationRef.current.id;
    let endedSaved = false;
    try {
      const now = new Date().toISOString();
      const endedConversation: Conversation = {
        ...latestConversationRef.current,
        endedAt: latestConversationRef.current.endedAt ?? now,
        reflectionPending: true,
        updatedAt: now,
      };
      // Conversation本文（endedAt付き）をCaptureより先に保存する。直後のCaptureや
      // 振り返り生成が失敗したりブラウザが閉じられたりしても、会話は「終了した」
      // 状態のまま本文が確実に保存されている（awaitVaultSync=false：IndexedDBへの
      // 保存成功で確定させ、Vaultへの反映は待たない）。
      const { conversationFailed, backgroundSyncPromise } = await trackConversationWrite(persistConversation(
        vaultHandle,
        endedConversation,
        "interactive",
        false
      ));
      if (backgroundSyncPromise) trackMemoryTask(backgroundSyncPromise);
      if (conversationFailed) {
        // 端末へ保存できていないのに「終えた」ことにしない。会話は画面に
        // そのまま残し、追加の発言なしで保存だけを試み直せるようにする
        // （新しい退避先は作らず、同じ終了操作の再試行で保存し直す）。
        console.error("[Tsumugi] could not save the ended conversation to this device");
        if (latestConversationRef.current.id === endedConversation.id) setSendStatus("endSaveFailed");
        return;
      }
      endedSaved = true;
      // refだけ先に更新する（runConversationBoundaryがCapture対象・成功時の
      // マージ元として読むため。endedAtが書き戻しで消えないようにする）。
      // ただし保存待ちの間にホームへ戻る・次の会話を始める等で画面の会話が
      // 切り替わっていたら、終了対象で上書きしない（Codex P1：振り返りの
      // 対象は終了した会話のIDに固定する）。
      if (latestConversationRef.current.id === endedConversation.id) {
        latestConversationRef.current = endedConversation;
      }

      const capturedMemories = await runConversationBoundary(endedConversation, "interactive", false);
      const outcome = boundaryOutcomeRef.current.get(endedConversation.id) ?? "empty";
      const memories = await endMemoriesOf(endedConversation.id, capturedMemories);

      // 振り返りの対象は、画面上の会話（latestConversationRef）ではなく、
      // 終了対象のIDで保存済みのConversationに固定する。Capture待機中に
      // ホームへ戻ったり次の発言で新しい会話を始めたりしても、旧会話の
      // Memoryを材料に別会話へ振り返りを関連付けない。画面への反映も
      // 対象IDが一致する場合だけにする。
      const target =
        (await withVaultWorldRead(() => getConversation(endedConversation.id)).catch(() => undefined)) ??
        endedConversation;
      const onScreen = latestConversationRef.current.id === endedConversation.id;
      if (onScreen) {
        // ボタンが消えるタイミング（conversation state反映）はCapture完了後まで
        // 据え置く（処理中に空白区間を作らない既存のUI改善を維持）。
        setConversation(latestConversationRef.current);
        setEndedCaptureOutcome(outcome);
        setEndedConversationMemories(memories);
        // HistoryPanel「今日」即時マージ用（Vault反映を待たずに表示できるように）。
        setSessionCapturedMemories(memories);
      }
      await settleReflectionAfterEnd(target, memories, outcome, onScreen);
      // Memory Synthesis S1（試験・既定OFF）：必要なテーマだけ裏で生成（待たない）
      runSynthesisAfterSession();
    } catch (error) {
      if (handleStaleVaultTabError(error)) return;
      console.error("Failed to end conversation", error);
      // 終了の保存に到達する前の失敗も無言にしない（画面の会話は残っている）。
      if (!endedSaved && latestConversationRef.current.id === endingId) setSendStatus("endSaveFailed");
    } finally {
      setEndingConversation(false);
      endTask();
    }
  }

  /** 終了カード・振り返り材料に使う、この会話由来の通常Memory（Capture済み会話では保存済み分を読み直す）。 */
  async function endMemoriesOf(conversationId: string, capturedMemories: MemoryObject[]): Promise<MemoryObject[]> {
    if (capturedMemories.length > 0) return normalMemoriesOf(capturedMemories);
    const all = await withVaultWorldRead(() => getAllMemoryObjects()).catch(() => [] as MemoryObject[]);
    return normalMemoriesOf(all.filter((memory) => memory.conversationId === conversationId));
  }

  /**
   * reflectionPending を下ろして保存する（画面上の会話なら表示状態にも反映する）。
   * 端末へ保存できなかったらfalseを返し、表示も下ろさない——未完了の印が
   * 端末に残るため、既存の再試行導線から保存し直せる。
   */
  async function clearReflectionPending(target: Conversation): Promise<boolean> {
    if (!target.reflectionPending) return true;
    const cleared: Conversation = { ...target, reflectionPending: undefined, updatedAt: new Date().toISOString() };
    const { conversationFailed, backgroundSyncPromise } = await trackConversationWrite(persistConversation(vaultHandle, cleared, "interactive", false));
    if (backgroundSyncPromise) trackMemoryTask(backgroundSyncPromise);
    if (conversationFailed) return false;
    if (latestConversationRef.current.id === cleared.id) {
      latestConversationRef.current = {
        ...latestConversationRef.current,
        reflectionPending: undefined,
        title: cleared.title ?? latestConversationRef.current.title,
        memoryObjectIds: cleared.memoryObjectIds,
      };
      setConversation(latestConversationRef.current);
    }
    return true;
  }

  /**
   * 終了後の振り返りの要否判定と生成。生成成功・生成不要・既存振り返り確認で
   * reflectionPending を下ろし、Capture未完了・生成失敗では立てたまま残す
   * （再試行可能）。戻り値は "done"（振り返りあり）/ "not-needed" / "pending"。
   *
   * 同じ会話に対する生成は会話ID単位で排他する（Codex P2）：生成中は
   * reflectionPending が立ったまま履歴詳細に再試行導線が見えるため、排他が
   * 無いと終了時の生成と再試行が二重生成・二重保存になり、古い
   * memoryObjectIds の書き戻しで一方の振り返りIDが関連付けから落ちる。
   * 後から来た側はロック取得後に保存済みConversationを読み直して判定する
   * （先行処理が保存済みなら既存振り返りとして "done" になり、再生成しない。
   * 古い target のまま clearReflectionPending 等で書き戻すこともない）。
   */
  async function settleReflectionAfterEnd(
    target: Conversation,
    normalMemories: MemoryObject[],
    outcome: BoundaryCaptureOutcome,
    showOnScreen: boolean
  ): Promise<"done" | "not-needed" | "pending"> {
    return withConversationReflection(target.id, async () => {
      const fresh = await withVaultWorldRead(() => getConversation(target.id)).catch(() => undefined);
      return settleReflectionAfterEndLocked(fresh ?? target, normalMemories, outcome, showOnScreen);
    });
  }

  async function settleReflectionAfterEndLocked(
    target: Conversation,
    normalMemories: MemoryObject[],
    outcome: BoundaryCaptureOutcome,
    showOnScreen: boolean
  ): Promise<"done" | "not-needed" | "pending"> {
    // 画面への反映は、対象会話が今も画面上にある場合だけ（生成待ちの間に
    // ホームへ戻る・次の会話を始めた場合に、別会話の画面へ振り返りを出さない）。
    const onScreen = () => showOnScreen && latestConversationRef.current.id === target.id;
    const all = await withVaultWorldRead(() => getAllMemoryObjects()).catch(() => [] as MemoryObject[]);
    const own = all.filter((memory) => memory.conversationId === target.id);
    const existing = existingReflectionOf(own);
    if (existing) {
      if (!(await clearReflectionPending(target))) {
        if (onScreen()) setReflectionStatus("pending");
        return "pending";
      }
      if (onScreen()) {
        setReflectionText(existing.content);
        setReflectionStatus("done");
      }
      return "done";
    }
    // ロック待ちの間に先行処理（終了時の生成／別タブの再試行）が要否判定を
    // 終えて reflectionPending を下ろしていたら、ここで改めて生成しない
    // （過去会話への遡及生成をしない方針と同じく、未完了の印がある会話だけが対象）。
    if (!target.reflectionPending) {
      if (onScreen()) setReflectionStatus("idle");
      return "not-needed";
    }
    // Captureが完了していない間は要否を判定できない。未完了として残し、
    // 再試行時にCaptureからやり直す（自動処理でCaptureだけ進んだ場合も、
    // 履歴詳細の再試行で判定・生成に到達できる）。
    if (outcome === "failed" || outcome === "all-dropped" || outcome === "persist-failed" || outcome === "vault-edited" || outcome === "other-ai") {
      if (onScreen()) setReflectionStatus("pending");
      return "pending";
    }
    const material = normalMemories.length > 0 ? normalMemories : normalMemoriesOf(own);
    if (!shouldGenerateReflection(conversationEntryTypeOf(target), material)) {
      if (!(await clearReflectionPending(target))) {
        if (onScreen()) setReflectionStatus("pending");
        return "pending";
      }
      if (onScreen()) setReflectionStatus("idle");
      return "not-needed";
    }
    // 振り返りもMemory本文をAIへ送るため、Captureと同じ送信許可を呼び出し直前に
    // 確認する（Codex P1：Capture成功後に振り返りだけ失敗した会話は、再試行時に
    // runConversationBoundaryのmaySendConversationToを通らないため、AIを切り替えた
    // 後だと別AIへ無許可で送信してしまう）。許可が無ければ生成せず、
    // reflectionPendingを立てたまま残す（既存の終了操作の制約と同じ扱い。
    // 許可するか、話したAIに戻せば再試行できる）。
    const provider = await loadChatProvider();
    if (!maySendConversationTo(target, provider, parseAutoCaptureSettings((await loadAutoCaptureRaw()).settings))) {
      if (onScreen()) setReflectionStatus("other-ai");
      return "pending";
    }
    if (onScreen()) setReflectionStatus("generating");
    try {
      const source = buildReflectionSource(material);
      // 文体は従来の日記相当（温かさ）を維持する。persona引数は /api/reflect の
      // 文体1行だけに効き、事実・感情を補完しない制約はプロンプト側で維持される。
      const { title, reflection: text, aiProvider } = await generateSessionReflection("companion", source);
      const insightMemory = createInsightMemoryObject(target, source, text, aiProvider);
      const withInsight: Conversation = {
        ...target,
        title,
        updatedAt: new Date().toISOString(),
        memoryObjectIds: [...new Set([...target.memoryObjectIds, insightMemory.id])],
      };
      // reflectionPending は立てたまま保存し、insight の保存成功後に下ろす
      // （保存失敗時に再試行の導線を失わないため）。
      const { failedMemoryIds, backgroundSyncPromise } = await trackConversationWrite(
        persistCapture(vaultHandle, withInsight, [insightMemory], "interactive", false)
      );
      if (backgroundSyncPromise) trackMemoryTask(backgroundSyncPromise);
      if (failedMemoryIds.length > 0) throw new Error("reflection insight memory failed to persist");
      const cleared = await clearReflectionPending(withInsight);
      // insight自体だけを追加でConnectする（表示をブロックしない）。
      connectConversationBoundary(Promise.resolve([insightMemory]));
      if (!cleared) {
        if (onScreen()) setReflectionStatus("pending");
        return "pending";
      }
      if (onScreen()) {
        setReflectionText(text);
        setReflectionStatus("done");
      }
      return "done";
    } catch (error) {
      if (!handleStaleVaultTabError(error)) console.error("Failed to generate session reflection", error);
      if (onScreen()) setReflectionStatus("error");
      return "pending";
    }
  }

  /**
   * 振り返りの再試行（結果カード／履歴詳細から）。Captureが未完了ならそこから
   * やり直し、要否判定・生成まで進める。過去会話への遡及生成はしない：
   * reflectionPending が立っている会話（終了時に判定・生成が未完了だったもの）
   * だけが対象で、呼び出し側はその場合にだけ導線を出す。
   */
  async function handleRetryReflection(targetId?: string): Promise<boolean> {
    if (openConversationUpdatingRef.current || isVaultSwitchingRef.current || crossTabStale) return false;
    const endTask = beginMemoryTask();
    // 対象は開始時点で固定する（結果カード経由でも、待ち時間中に画面の会話が
    // 切り替わったら別会話を対象にしない・画面へ反映しない）。
    const pinnedId = targetId ?? latestConversationRef.current.id;
    const showOnScreen = pinnedId === latestConversationRef.current.id;
    const onScreen = () => showOnScreen && latestConversationRef.current.id === pinnedId;
    if (showOnScreen) setEndingConversation(true);
    try {
      const stored = await withVaultWorldRead(() => getConversation(pinnedId));
      if (!stored || !stored.reflectionPending) return false;
      let capturedMemories: MemoryObject[] = [];
      let outcome: BoundaryCaptureOutcome = "empty";
      if (stored.status !== "captured") {
        capturedMemories = await runConversationBoundary(stored, "interactive", false);
        outcome = boundaryOutcomeRef.current.get(stored.id) ?? "empty";
      }
      const memories = await endMemoriesOf(stored.id, capturedMemories);
      if (onScreen()) {
        setEndedCaptureOutcome(outcome);
        setEndedConversationMemories(memories);
        setSessionCapturedMemories(memories);
      }
      const latest = (await withVaultWorldRead(() => getConversation(stored.id))) ?? stored;
      const result = await settleReflectionAfterEnd(latest, memories, outcome, showOnScreen);
      return result !== "pending";
    } catch (error) {
      if (!handleStaleVaultTabError(error)) console.error("Failed to retry reflection", error);
      if (onScreen()) setReflectionStatus("error");
      return false;
    } finally {
      if (showOnScreen) setEndingConversation(false);
      endTask();
    }
  }

  /**
   * 会話中の「日記／探究／相談・創造」。Personaを途中で切り替えるのではなく、
   * 新しいConversationを始めるボタンとして扱う（トップ画面の入口と同じPersonaを使う）。
   * 画面上は完全に新しい会話として始まり、古いConversationの内容は表示しない。
   * ただし古いConversationはこれまでのCaptureで既に随時保存済みであり、ここでは
   * IndexedDB/Vaultへの削除も上書きも行わない（React state上の参照を新しい
   * Conversationへ切り替えるだけ）。handleSend()の「終了済みConversationへは
   * 追記せず新規作成する」分岐と全く同じリセット処理を再利用する。
   */
  function handleSwitchPersona(nextPersona: Persona, nextEntryType: ConversationEntryKind) {
    // Vault境界の安全性：切替処理中は新規のConversation Boundary（Capture）開始をさせない。
    if (openConversationUpdatingRef.current || isVaultSwitchingRef.current || crossTabStale) return;
    void trackMemoryTask(runConversationBoundary(latestConversationRef.current));

    // Entry Type / Persona分離（2026-10-01）：呼び出し元（下記の「日記」「会話」button）
    // が確定時点で知っている値をそのまま渡す（personaから逆算しない）。
    const newConversation = createConversation(nextPersona, nextEntryType);
    setConversation(newConversation);
    latestConversationRef.current = newConversation;
    setPersona(nextPersona);
    setEntryType(nextEntryType);
    setMemoryObjects([]);
    setEndedConversationMemories(null);
    setReflectionStatus("idle");
    setReflectionText("");
    setSessionCapturedMemories([]);
    setInputResetKey((k) => k + 1);
    setStreamingText("");
    setSendStatus("idle");
  }

  /**
   * ロゴクリックでトップ画面（ペルソナ選択前）へ戻る。handleSwitchPersona()と同じく、
   * 新しい空のConversationへReact state上の参照を切り替えるだけで、既存のConversation/
   * MemoryObjectはIndexedDB/Vaultとも一切削除・上書きしない。ページリロードも行わない。
   * personaはまだ選び直されていないため、既存stateの値をそのままcreateConversation()に
   * 渡す（トップ画面自体はこの値を表示に使わない）。
   */
  function handleGoToTop() {
    // Vault境界の安全性：切替処理中は新規のConversation Boundary（Capture）開始をさせない。
    if (openConversationUpdatingRef.current || isVaultSwitchingRef.current || crossTabStale) return;
    void trackMemoryTask(runConversationBoundary(latestConversationRef.current));

    // Entry Type / Persona分離（2026-10-01）：トップ画面（entry未確定）へ戻るため、
    // この時点のConversationはmount時のplaceholderと同じ扱い——entryTypeは
    // undefinedのまま（ユーザーが次に日記／会話のどちらを押すかはまだ分からない）。
    const newConversation = createConversation(persona);
    setConversation(newConversation);
    latestConversationRef.current = newConversation;
    setEntryType(undefined);
    setMemoryObjects([]);
    setEndedConversationMemories(null);
    setReflectionStatus("idle");
    setReflectionText("");
    setSessionCapturedMemories([]);
    setInputResetKey((k) => k + 1);
    setStreamingText("");
    setSendStatus("idle");
    setEntryConfirmed(false);
    setDiaryFinish({ kind: "idle" });
    // ホームへ戻るたびに日付依存のルールボタンを読み直す（日付境界を跨いだ場合の翌日分表示）
    void refreshHomePreference(false).catch(() => undefined);
  }

  /**
   * パネル下部バーのホームボタン（ナビゲーション統一 2026-12-17）：開いている
   * パネルをすべて閉じてホームへ直接戻る。会話中ならhandleGoToTopと同じく
   * 会話を区切って保存する（「会話を終える」とは別操作）。入口画面で開いた
   * パネルからは閉じるだけ（既にホームのため、区切り処理は走らせない）。
   */
  function goHomeFromPanels() {
    setSettingsOpen(false);
    setVaultManagementOpen(false);
    setImportOpen(false);
    setHistoryOpen(false);
    setHistoryInitialMemoryId(undefined);
    setNoteOpen(false);
    setNoteInitialId(undefined);
    setHistoryOverNote(false);
    setApiKeySetupProvider(null);
    setHomeMenuOpen(false);
    void refreshHomePreference(false).catch(() => undefined);
    setAboutOpen(false);
    if (!showEntryScreen) handleGoToTop();
  }

  /**
   * overrideTextが渡された場合はinput stateではなくそちらを送信する（過去からの問いかけ用）。
   * overridePersonaも同様。personaは closure変数のため、呼び出し元がsetPersona()した直後に
   * 再レンダーを挟まず本関数を呼ぶケース（過去からの問いかけ）では、closure変数のpersonaは
   * まだ更新前の値のままになる（baseConversationをlatestConversationRefから読む理由と同じ）。
   * メインの入力欄（ChatInput）は常にoverrideTextを渡して呼ぶため、ここで`input`状態を
   * 読む必要はない（`input`自体がもうChatScreenには存在しない。ChatInputが送信成功後に
   * 自分のローカルstateをクリアする）。
   */
  async function handleSend(overrideText?: string, overridePersona?: Persona, overrideEntryType?: ConversationEntryKind, retryTurns?: ConversationTurn[], activatedPreferenceRuleId?: string, homeQuestionId?: string) {
    const text = (overrideText ?? "").trim();
    // Vault境界の安全性：切替処理中・stale判定中は新規の送信を開始させない。
    if (!text || busy || sendInFlightRef.current || isVaultSwitchingRef.current || crossTabStale) return;
    // 三値記録検出器の影観測（件数のみ・挙動不変。結果は使わない）
    observeRecordDetectorShadow(text, { prior: latestConversationRef.current.turns.length > 0, prevRecord: latestConversationRef.current.turns[latestConversationRef.current.turns.length - 1]?.isRecordTurn === true });
    sendInFlightRef.current = true;
    const activePersona = overridePersona ?? persona;
    // Entry Type / Persona分離（2026-10-01）：overridePersonaと同じ理由
    // （「過去からの問いかけ」はsetEntryType()直後、再レンダーを挟まずこの関数を呼ぶため、
    // closure変数のentryTypeはまだ更新前の値のままになりうる）でoverrideEntryTypeを使う。
    const activeEntryType = overrideEntryType ?? entryType;
    const endTask = beginMemoryTask();
    let sendDone = () => {};
    void trackConversationWrite(new Promise<void>((resolve) => { sendDone = resolve; }));

    setBusy(true);
    setStreamingText("");
    setSendStatus("idle");
    // ルール化の確認は、次に何か送った時点で役目を終える（選んだ場合も含む）。
    // 提示済み状態はこの送信の間だけ組み立てへ渡し、選択の確定に結び付ける。
    // 選択ターンが失敗・中断して確認を戻した後の再試行（retryTurns）でも、
    // 再送する発言がその確認の選択ラベルそのものなら提示済み状態を引き継ぐ
    // （再試行が成功しても保存されない、という穴を閉じる）。確認が出ていない
    // 場合や、別の発言の再試行では引き継がない。
    const presentedRuleConfirmation =
      pendingRuleConfirmation?.conversationId === latestConversationRef.current.id &&
      (!retryTurns || pendingRuleConfirmation.presented.choices.some((choice) => PREFERENCE_RULE_CHOICE_LABELS[choice] === text))
        ? pendingRuleConfirmation
        : null;
    if (!retryTurns || presentedRuleConfirmation) setPendingRuleConfirmation(null);
    // 選択ターンが保存に至らなかった場合（失敗・中断・空返信・材料無効化破棄）は
    // 確認を戻し、もう一度選べるようにする。保存済みの場合や、選択ラベル以外の
    // 発言では戻さない。早期returnする経路も含め、ここに一本化する。
    const restoreRuleConfirmationIfChoice = (conversationId: string) => {
      if (presentedRuleConfirmation?.conversationId === conversationId && presentedRuleConfirmation.presented.choices.some((choice) => PREFERENCE_RULE_CHOICE_LABELS[choice] === text)) {
        setPendingRuleConfirmation(presentedRuleConfirmation);
      }
    };
    startWaiting();

    // 終了済み（endedAt）のConversationへは追記しない。Capture済み
    // （status="captured"）の未終了Conversationも同様：追記しても再Captureされず
    // 記憶化されないため、新しいConversationとして続ける（入り口再編・単位1。
    // 旧「本日はここまで」後の追記がCaptureされない欠陥の解消。リアルタイム
    // 日記と返答リトライは対象外）。
    // ページ再読み込みを挟まず、ここで新しいConversationを開始する
    // （Conversationは会話の文脈の単位であり、話題ごとのMemory分割とは別の話）。
    // conversation（closure変数）ではなくlatestConversationRefを読む。
    // ホームの質問回答・ルールボタンでは、setConversationした直後、
    // 再レンダーを挟まずこの関数を呼ぶため、closure変数のconversationはまだ古い値のまま
    // （問いかけ自体のturnが乗っていない）参照してしまう。
    let baseConversation = latestConversationRef.current;
    // 別のタブ・端末がこのリアルタイム日記を終えていたら、終えた記録を基にする（下で新しい日記として続ける。終えた日記は上書きしない）
    if (baseConversation.realtimeDiary && !baseConversation.endedAt && !retryTurns) {
      const openId = baseConversation.id;
      const stored = await withVaultWorldRead(() => getConversation(openId)).catch(() => undefined);
      if (stored?.endedAt) baseConversation = stored;
      // 同じ日記を別のタブで書き足していたら、その発言を含む保存済みの記録に続ける（この画面の古い写しで上書きして消さない）
      else if (stored && !keepsEveryTurn(stored.turns, baseConversation.turns) && keepsEveryTurn(baseConversation.turns, stored.turns)) baseConversation = stored;
    }
    // まだ発言の無いリアルタイム日記は何も保存されていないので、最初の発言の時点の対象日にする（午前4時の前に開いて、後に書き始めた）
    if (baseConversation.realtimeDiary && !baseConversation.endedAt && baseConversation.turns.length === 0 && !retryTurns) {
      const date = diaryDateOf(new Date());
      if (baseConversation.realtimeDiary.date !== date) baseConversation = { ...baseConversation, realtimeDiary: { date } };
    }
    if (
      baseConversation.endedAt ||
      (baseConversation.status === "captured" && !baseConversation.realtimeDiary && !retryTurns)
    ) {
      void trackMemoryTask(runConversationBoundary(baseConversation));

      // 終えたリアルタイム日記の画面で話し続けたら、新しいリアルタイム日記（その時点の対象日）として始める
      baseConversation = baseConversation.realtimeDiary
        ? { ...createConversation(activePersona, activeEntryType), realtimeDiary: { date: diaryDateOf(new Date()) } }
        : createConversation(activePersona, activeEntryType);
      setDiaryFinish({ kind: "idle" });
      setConversation(baseConversation);
      latestConversationRef.current = baseConversation;
      setMemoryObjects([]);
      setEndedConversationMemories(null);
      setReflectionStatus("idle");
      setReflectionText("");
      setSessionCapturedMemories([]);
    }

    // 希望ルール：ボタン発動の送信は、応答が正常保存されるまで発動ルールを保持し、
    // 失敗・中断後の再試行でも同じルールを渡す。同じ会話で別の発言を送ったら保持を解く
    // （その発言の再試行にルールが付いて回らないようにする）。
    if (activatedPreferenceRuleId) {
      pendingRuleActivationRef.current = { conversationId: baseConversation.id, ruleId: activatedPreferenceRuleId };
    } else if (!retryTurns && pendingRuleActivationRef.current?.conversationId === baseConversation.id) {
      pendingRuleActivationRef.current = null;
    }
    // ホーム前提質問：回答の初回ターンだけ場面行を配信する。失敗・中断後の再試行でも
    // 同じ質問を渡し、同じ会話で別の発言を送ったら保持を解く（2ターン目以降は通常会話）。
    if (homeQuestionId) {
      pendingHomeQuestionRef.current = { conversationId: baseConversation.id, questionId: homeQuestionId };
    } else if (!retryTurns && pendingHomeQuestionRef.current?.conversationId === baseConversation.id) {
      pendingHomeQuestionRef.current = null;
    }

    const userTurn: ConversationTurn = {
      role: "user",
      content: text,
      timestamp: new Date().toISOString(),
    };
    // もう一度試すときは、記録済みの発言をそのまま使う（発言を追加しない）。
    const providerRecorded = withChatProvider(baseConversation, chatProvider);
    let updated = retryTurns ? providerRecorded : appendTurn(providerRecorded, userTurn);
    // アンカー方式（上記の配置effect参照）：新しい発言を追加した送信だけを対象にし、
    // 次の描画でこのuserターンをmain上端へ寄せる。「もう一度試す」は発言を追加しない
    // ため対象外（画面は動かさない）。
    if (!retryTurns) anchorPendingRef.current = true;
    setConversation(updated);
    latestConversationRef.current = updated;
    const saveConversationFile = (target: Conversation) =>
      void trackMemoryTask(trackConversationWrite(persistConversation(vaultHandle, target))).then(({ conversationFailed }) => {
        // canonical確定に失敗した版は保存先へも書かない（版一致ガード）。入力自体は
        // 画面の会話に残り、次の発言の保存でまとめて試み直すため、失敗を明示する
        // （無言で「保存済み」と誤認させない。第1段階・残存判断点）。
        if (conversationFailed && latestConversationRef.current.id === target.id) setSendStatus("saveFailed");
      }).catch((error) => {
        if (!handleStaleVaultTabError(error)) {
          console.error("Failed to persist conversation turn", error);
        }
      });

    try {
      // 新保存基盤 Phase 3-2（Invariant 6）：Userが送信したturnは、Gemini requestより
      // 前に必ずdurable canonical保存する（canonical write＋同一IndexedDB transactionでの
      // outbox upsert。db.tsの`putConversationWithOutbox`、Invariant 1/2）。ここが失敗した
      // 場合はGemini requestを一切開始せず、下のcatchで送信失敗として扱う——Gemini応答中に
      // Safari/PWAが終了しても、User発言だけは必ずIndexedDBに残っていることを保証するため。
      // `recordType: "conversation"`のまま既存のoutbox unpivotedを使う（`conversation-
      // turn-durable`のような特殊recordTypeは作らない。「canonical更新＝projection対象」
      // というInvariantをUser-onlyの時点から維持する）。
      // 既存のVault保存経路（下の`persistConversation`）はPhase 3-2ではまだ置き換えない
      // （Phase 3-3のProjection Engine移行まで、outboxはまだ誰にも消費されない）。
      await putConversationWithOutbox(updated);

      // 過去の文脈（記憶の検索・直前の会話・話題・人物・経緯など）の組み立て。自動評価基盤 E1 で chatContextAssembly.ts へ切り出した（処理は同じ）
      // Profile 選択の説明（診断 ?debugLog=1 のときだけ組み立て側から受け取る。このターンの [D] 表示にだけ使う）
      let profileSelectionExplanation: ProfileFactExplanation[] | null = null;
      // 再送（retry）でも組み立て入力は再送用turnsに揃える。配送ビュー（話題範囲・
      // fail-closed の履歴除外）が再送経路で迂回され、拒否対象の過去文脈が
      // 再配送されることがないようにする（段階2a）。
      const assemblyTurns = retryTurns ?? updated.turns;
      // 着地前確認（単位4-5）：材料は全て有効プールから組み立てられる（前提・
      // 人物・話題・検索・分析・Synthesis仮説の証拠も含む）ため、組み立て前後の
      // 有効なメモ由来Memory ID集合を保持する。fetch直前（組み立て直後）に集合が
      // 変わっていたら1回だけ再組み立てし、保存前・保存tx内では保持集合の
      // 無効化を検査して、無効化材料に依存する応答を保存せず破棄する。
      const sendVaultGeneration = vaultGenerationRef.current;
      let noteMaterialIds = await loadUsableNoteMemoryIds();
      const materialSelectionDelivery = materialSelectionEnabled();
      const assembleOnce = () => assembleChatContext(
        { text, turns: assemblyTurns, conversationId: baseConversation.id, promptedMemoryId: baseConversation.promptedMemoryId, persona: activePersona, onProfileSelectionExplanation: (explanation) => { profileSelectionExplanation = explanation; }, now: Date.now, activatedPreferenceRuleId, homeQuestionId, presentedPreferenceRuleConfirmation: presentedRuleConfirmation?.conversationId === baseConversation.id ? presentedRuleConfirmation.presented : undefined, materialSelectionDelivery, materialSelectionWorkingSetIds: materialSelectionWorkingSetRef.current.get(baseConversation.id) },
        deviceChatContextSources,
        deviceChatContextFlags
      );
      let assembled = await assembleOnce();
      {
        let currentNoteIds = await loadUsableNoteMemoryIds();
        if (noteIdSetChanged(noteMaterialIds, currentNoteIds)) {
          noteMaterialIds = currentNoteIds;
          assembled = await assembleOnce();
          currentNoteIds = await loadUsableNoteMemoryIds();
        }
        // 組み立て中に有効化されて材料に入り得た分も保存前検査の対象に含める
        noteMaterialIds = new Set([...noteMaterialIds, ...currentNoteIds]);
        // 直近ノート抜粋の由来が組み立て中に無効化されていたら1回だけ再組み立てする
        if (!(await recentNoteProvenanceValidNow(assembled.recentNotesContext?.provenance))) {
          assembled = await assembleOnce();
        }
      }
      if (assembled.materialSelectionWorkingSetIds) {
        materialSelectionWorkingSetRef.current.set(baseConversation.id, assembled.materialSelectionWorkingSetIds);
      }
      const {
        recentUserTurnsTexts,
        retrievedMemories,
        recentConversation,
        topicContext,
        profileContext,
        personViewContext,
        topicTimelineContext,
        explicitSearchContext,
        memoryAnalyticsContext,
        memoryTimelineContext,
        personGraphContext,
        reflectionTrace,
        memoriesForProvenance,
      } = assembled;
      setWillContextStopped(assembled.willStatus !== undefined);

      // TEMP-TEST：PC/スマホ間で応答傾向が異なって見える件の原因切り分け用。`?debugLog=1`が
      // 無い場合は即returnするため（conversationDebugLog.ts参照）、通常のユーザーには
      // 一切影響しない。会話送信そのものを待たせない・失敗させないためvoidで発火するだけにする。
      void logConversationDebug({
        persona: activePersona,
        turns: updated.turns,
        retrievedMemories,
        latestUserMessage: text,
        vaultBackend: getVaultBackend(),
        vaultStatus,
        excludeConversationId: baseConversation.id,
        recentConversation: recentConversation
          ? {
              id: recentConversation.id,
              endedAt: recentConversation.endedAt,
              elapsedMs: recentConversation.elapsedMs,
              turnCount: recentConversation.turns.length,
              approxChars: recentConversation.turns.reduce((sum, turn) => sum + turn.content.length, 0),
            }
          : null,
      });

      // 会話も、他の機能（Capture/Connect/Reflection/問いかけ生成）と同じく、利用者が選んだAIとそのAIのキーだけを使う。
      const storedApiKey = await loadApiKey(chatProvider);
      // 利用者が選んだモデル（選んでいなければ付けず、サーバー側の解決に委ねる）。
      const storedModel = await loadChatModel(chatProvider);
      // Conversation Debugger v1（開発専用）：`?debugLog=1`のときだけgenerationIdを発行する。
      // これはrequest→response→debug entry→対応するAI返答を紐付けるためだけの、
      // このモジュール専用の一時識別子——ConversationTurnの永続スキーマへは一切追加しない。
      const generationId = generationDebugLogEnabled() ? createGenerationId() : undefined;
      // [Client Sent]として保存する値は、実際にfetch bodyへ入れる値をそのまま参照する
      // （Debuggerのためだけに再計算・再構築しない）。
      const clientSentContext: GenerationDebugContext = {
        recentConversation: recentConversation ?? null,
        profile: profileContext ?? null,
        personView: personViewContext ?? null,
        topicTimeline: topicTimelineContext ?? null,
        topicContinuity: topicContext ? topicContext.map((t) => ({ topicId: t.topicId, memories: t.memories })) : null,
        retrievedMemory: retrievedMemories,
      };
      // P1-F：送信する値の経路ごとの由来（?debugLog=1のときだけ。保存しない。失敗しても送信は止めない）
      let sentProvenance: ContextProvenance | null = null;
      if (generationId) {
        try {
          sentProvenance = buildContextProvenance(
            { retrievedMemories, topicContinuity: topicContext, topicTimeline: topicTimelineContext, memoryTimeline: memoryTimelineContext, personContext: personGraphContext, explicitSearch: explicitSearchContext },
            {
              topicContinuityId: (ref) => memoriesForProvenance.find((m) => m.summary === ref.summary && m.date === ref.date)?.id,
              topicTimelineId: (event) => memoriesForProvenance.find((m) => (m.topicEvents ?? []).some((e) => e.quote === event.quote && e.statedAt === event.time && e.sourceConversationId === event.sourceConversationId))?.id,
            }
          );
        } catch (error) {
          console.warn("[GenerationDebug] context provenance skipped", error);
        }
      }
      // P1-H 段階1：Context Builderの診断（?debugLog=1のときだけ。送る内容・順序・件数は変えない。保存しない。失敗しても送信は止めない）
      // P1-H 段階2-A：完全な重複の削減（既定OFF）。ONのときだけリクエストに印を付け、サーバーがプロンプトから外す
      const contextDedupeOn = contextDedupeEnabled();
      let contextBuilderReport: ContextBuilderReport | null = null;
      if (generationId) {
        try {
          // S-2：routeの検索可能状態決定（decideSearchState）を診断でも鏡映するため、直前AIターンを渡す
          const sentTurns = turnsForAi(assembled.deliveryTurns ?? assemblyTurns);
          const priorAiTurn = [...sentTurns.slice(0, Math.max(sentTurns.map((t) => t.role).lastIndexOf("user"), 0))].reverse().find((t) => t.role === "ai");
          contextBuilderReport = buildContextBuilderReport(
            { question: text, earlierUserTurns: recentUserTurnsTexts.slice(0, -1), turnCount: sentTurns.length, retrievedMemories, recentConversation, topicContext, profile: profileContext, personView: personViewContext, topicTimeline: topicTimelineContext, explicitSearch: explicitSearchContext, memoryAnalytics: memoryAnalyticsContext, memoryTimeline: memoryTimelineContext, personContext: personGraphContext, persona: activePersona, contextDedupe: contextDedupeOn, priorAiTurn: priorAiTurn ? { content: priorAiTurn.content, webSearchRequested: priorAiTurn.webSearchRequested } : null },
            memoriesForProvenance
          );
        } catch (error) {
          console.warn("[GenerationDebug] context builder skipped", error);
        }
      }
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          [AI_PROVIDER_HEADER]: chatProvider,
          ...(storedApiKey ? { [API_KEY_HEADER_BY_PROVIDER[chatProvider]]: storedApiKey } : {}),
          ...(storedModel && isSafeApiKeyHeaderValue(storedModel) ? { [AI_MODEL_HEADER]: storedModel } : {}),
          // 提供キー無料体験の上限管理用（端末匿名ID。個人特定情報は含まない）
          ...(anonDeviceId() ? { [ANON_DEVICE_HEADER]: anonDeviceId() as string } : {}),
          ...(storedInviteCode() ? { [INVITE_CODE_HEADER]: storedInviteCode() as string } : {}),
        },
        body: JSON.stringify({
          persona: activePersona,
          // リアルタイム日記の会話だけ、専用の返し方（conversationVoice.ts）。通常の日記・会話は送らない（これまでと同じ指示）
          ...(updated.realtimeDiary ? { conversationVoiceMode: "realtime-diary" } : {}),
          // 話題範囲（段階2a）・fail-closed では、保存済み履歴ではなく配送ビューを送る
          turns: turnsForAi(assembled.deliveryTurns ?? assemblyTurns),
          // 過去の文脈の部分（キーの順序・空のときに送らない規則は切り出す前と同じ。chatContextAssembly.ts）
          ...chatContextRequestFields(assembled, { generationId, contextDedupe: contextDedupeOn }),
        }),
      }).catch(() => {
        // fetch自体の失敗（オフライン等）: 応答自体が無く種類は分からないので、付けずに従来の汎用表示へ倒す。
        // 通信エラーの表示は、サーバー側でAIへ接続できなかった場合にrouteが返す種類（network）で出す。
        throw new ChatRequestError(0);
      });

      if (!res.ok || !res.body) {
        // エラー応答の本文から種類（errorKind）を復元する。本文が読めない・
        // 種類が無い場合はステータスからの従来判定に倒す（parseChatErrorKind）。
        const errorBody: unknown = await res.json().catch(() => null);
        throw new ChatRequestError(res.status, parseChatErrorKind(errorBody, res.status));
      }

      // このAIターンの生成でWeb検索が有効化されていたか（needsWebSearch()の判定結果）。
      // 実際に検索結果が取得できた・groundingが発生したことの証明ではない。
      // ヘッダーが無い場合（旧サーバー等）は、既存Conversationとの互換性を優先してundefinedのままにする。
      const webSearchRequestedHeader = res.headers.get("X-Tsumugi-Web-Search-Requested");
      const webSearchRequested =
        webSearchRequestedHeader === null ? undefined : webSearchRequestedHeader === "true";

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let full = "";
      let shownText = "";
      let interrupted = false;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          full += decoder.decode(value, { stream: true });
          // 応答末尾のenvelope（検索実使用の観測／debug）と記録ペイロードは表示に
          // 混ぜない。検索activity envelopeは検索経路の応答にだけ付き、debug
          // envelopeはgenerationIdを送った場合だけ付く。区切りの部分一致（チャンク
          // 境界で割れた断片）も表示から保留する（streamEnvelopeStart）。
          // 記録汚染対策 段階1：構造化記録ペイロードの区切り以降も表示には使わない。
          // どれも無い通常応答では区切りが見つかることが無く、表示は従来通りfullを
          // そのまま使う。
          const envelopeIdx = streamEnvelopeStart(full, generationId ? DEBUG_ENVELOPE_DELIMITER : "", [RECORD_PAYLOAD_DELIMITER]);
          const recordDelimiterIdx = full.indexOf(RECORD_PAYLOAD_DELIMITER);
          const displayEnd = [envelopeIdx, recordDelimiterIdx].filter((i) => i !== -1).sort((a, b) => a - b)[0] ?? -1;
          const displayText = displayEnd === -1 ? full : full.slice(0, displayEnd);
          // サーバーが先頭の日時ラベル（入力専用）を取り除くが、念のためクライアントでも表示前に防御する。
          shownText = stripLeadingTimeLabelsForDisplay(displayText);
          setStreamingText(shownText);
          stopWaiting();
        }
      } catch (streamError) {
        // 本文が届く前に切れたら送信失敗のまま。本文が届いた後に切れたら、届いた分を消さず発言として残す。
        if (isBlankAiReply(shownText)) throw streamError;
        console.error("[Tsumugi] AI reply stopped on its way", streamError);
        interrupted = true;
        full = shownText;
      }

      // 最終的なfullから、可視本文と末尾envelope（検索実使用の観測／debug）を分離する。
      // 検索activity envelopeは検索経路の応答にだけ付き、debug envelopeは
      // generationIdを送った場合だけ付く。どちらも無い通常応答ではvisibleTextは
      // 従来のfullと完全に同じになる。中断時（interrupted）はenvelopeを受け取って
      // いないため観測結果は付かない＝unknownとして扱う（検索未実行とは扱わない）。
      const split = interrupted
        ? { text: full, activity: undefined, debugTail: "" }
        : splitStreamEnvelopes(full, generationId ? DEBUG_ENVELOPE_DELIMITER : "");
      const visibleText = split.text;
      const webSearchActivity = split.activity;
      let debugEnvelope: GenerationDebugEnvelope | null = null;
      if (generationId && split.debugTail) {
        try {
          debugEnvelope = JSON.parse(split.debugTail.slice(DEBUG_ENVELOPE_DELIMITER.length)) as GenerationDebugEnvelope;
        } catch (error) {
          console.warn("[GenerationDebug] failed to parse debug envelope", error);
        }
      }

      // 記録汚染対策 段階1：構造化記録ペイロードがあれば分離し、保存前に意思の
      // 決定的最終検査を通してから描画し直す（遮断言明を含む項目は保存しない。
      // 本人が現在の会話で明示的に述べた内容は現在の記録として保持する）。
      // isRecordTurn は検出器ではなく、封筒が実際に生成された場合にだけ付ける。
      const recordSplit = interrupted ? { visibleText, draft: null } : splitRecordPayload(visibleText);
      const recordDraft = recordSplit.draft
        ? (assembled.recordWillCheck?.apply(recordSplit.draft, turnsForAi(assembled.deliveryTurns ?? assemblyTurns)) ?? recordSplit.draft)
        : null;
      // 保存（IndexedDB・Vault Markdown・以降のCapture）へ日時ラベルが混入しないよう、保存直前にも正規化する。
      const replyText = normalizeAiResponseText(recordDraft ? renderRecordDraft(recordDraft) : recordSplit.visibleText);
      // 出所メタデータ 方式A：保存される本文に対してハッシュを付け、後の表示・
      // Capture・再統合で本文との対応を照合できるようにする。
      const storedRecordDraft = recordDraft ? withRecordBodyHash(recordDraft, replyText) : null;
      const aiTurn: ConversationTurn = {
        role: "ai",
        content: replyText,
        timestamp: new Date().toISOString(),
        ...(webSearchRequested !== undefined ? { webSearchRequested } : {}),
        ...(webSearchActivity !== undefined ? { webSearchActivity } : {}),
        ...(interrupted ? { interrupted: true } : {}),
        ...(storedRecordDraft ? { isRecordTurn: true, recordDraft: storedRecordDraft } : {}),
      };
      // 新保存基盤 Phase 3-2：User turn送信からGemini応答までの間にcanonicalが
      // （このタブの別処理等で）先へ進んでいる可能性を考慮し、React state（`updated`、
      // fetch開始時点のclosure snapshot）をそのままAssistant turn追加のbaseにしない。
      // IndexedDB上の最新値を読み直し、より新しいupdatedAtがあればそちらを基準にする
      // （古いsnapshotで途中の変更を消さない）。読み直しに失敗した場合はfetch開始時点の
      // snapshotをそのまま使う（この再確認自体の失敗でAssistant応答の保存を止めない）。
      let assistantBase = updated;
      try {
        const latestBeforeAssistant = await getConversation(updated.id);
        if (latestBeforeAssistant && latestBeforeAssistant.updatedAt > updated.updatedAt) assistantBase = latestBeforeAssistant;
      } catch (error) {
        console.error("[Tsumugi] failed to re-read latest conversation before appending assistant turn", error);
      }
      // 本文の無い応答は発言にしない。発言はそのまま保存し、画面で知らせて、同じ発言でもう一度試せるようにする。
      if (isBlankAiReply(replyText)) {
        console.warn("[Tsumugi] AI reply ended with no text");
        updated = assistantBase;
        setConversation(updated);
        latestConversationRef.current = updated;
        setStreamingText("");
        setSendStatus("emptyReply");
        restoreRuleConfirmationIfChoice(updated.id);
        saveConversationFile(updated);
        return;
      }
      // 着地前確認（単位4-5、オーナー判断⑤）：材料送出後にメモが編集・削除され
      // 材料が無効化されていたら、ストリーミング表示済みでも応答を正式記録に
      // 残さず破棄する。ユーザーターンは保持し、無言で消さず再試行を促す
      // （自動再送はしない）。保存tx内でも同じ検査を行い競合窓を残さない。
      const discardForInvalidatedNoteMaterial = () => {
        updated = assistantBase;
        setConversation(updated);
        latestConversationRef.current = updated;
        setStreamingText("");
        setSendStatus("noteInvalidated");
        restoreRuleConfirmationIfChoice(updated.id);
        saveConversationFile(updated);
      };
      if (
        (await invalidatedNoteMaterialNow(noteMaterialIds)).length > 0 ||
        !(await recentNoteProvenanceValidNow(assembled.recentNotesContext?.provenance))
      ) {
        discardForInvalidatedNoteMaterial();
        return;
      }
      updated = appendTurn(assistantBase, aiTurn);
      // 新保存基盤 Phase 3-2：Assistant turn追加後もcanonical + outboxを更新する（同じ
      // Conversation IDのentryを新しいrecordUpdatedAtでupsertし、projection stepsを
      // pendingへ戻す——`buildOutboxEntryForUpdate`が自動で行う。User-only versionと
      // User+Assistant versionで別Conversationを作らない。失敗しても、既に確定済みの
      // User turn（上のGemini requestより前のdurable保存）は失われないため、ここは
      // 致命的エラー扱いにしない（実際のVault反映は既存の`persistConversation`が
      // 別途担う。ログのみ）。材料無効化だけは破棄として扱い、画面にも残さない。
      try {
        await putConversationWithOutbox(updated, undefined, false, { noteMaterialIds: [...noteMaterialIds] });
      } catch (error) {
        if ((error as Error)?.name === "NoteMaterialInvalidatedError") {
          discardForInvalidatedNoteMaterial();
          return;
        }
        console.error("[Tsumugi] failed to durably persist assistant turn (existing user turn is not lost)", error);
      }
      setConversation(updated);
      latestConversationRef.current = updated;
      setStreamingText("");

      // Conversation Debugger v1：localStorageのみへ保存（Vault/IndexedDB/Conversation/
      // Memoryには一切書き込まない）。generationIdはdebug entryの識別だけに使い、
      // turnTimestampは表示側（GenerationDebugBadge）がこのAIターンと突き合わせるためだけに
      // 使う（ConversationTurn自体は変更しない）。
      if (generationId && debugEnvelope) {
        appendGenerationDebugEntry({
          generationId,
          turnTimestamp: aiTurn.timestamp,
          clientSent: clientSentContext,
          serverAccepted: debugEnvelope.serverAccepted,
          generation: debugEnvelope.generation,
        });
        // P1-F：経路ごとの由来は、このタブのメモリにだけ置く（localStorage・IndexedDB・Vaultへは保存しない）
        if (sentProvenance) rememberContextProvenance(aiTurn.timestamp, { sent: sentProvenance, accepted: debugEnvelope.provenance ?? null, reflection: reflectionTrace, profileSelection: profileSelectionExplanation });
        // P1-H 段階1：Context Builderの診断も、このタブのメモリにだけ置く（localStorage・IndexedDB・Vaultへは保存しない）
        if (contextBuilderReport) rememberContextBuilderReport(aiTurn.timestamp, contextBuilderReport, debugEnvelope.contextDedupe ?? null, debugEnvelope.explicitReason ?? null);
        // Explicit Memory Search P0.5：サーバーが受け取ったExplicit Searchの状態を、Conversation Debuggerの「全てコピー」
        // （conversationDebugLog）にも1行残す。観測専用（?debugLog=1のときだけ。promptにも検索にも影響しない）。
        const explicitSearchAccepted = debugEnvelope.serverAccepted.explicitSearchServerAccepted;
        if (explicitSearchAccepted) void appendExplicitSearchAcceptanceNote(generationId, explicitSearchAccepted);
        // Memory Analytics Phase 1：同じく「全てコピー」へ1行残す（観測専用）。
        const memoryAnalyticsAccepted = debugEnvelope.serverAccepted.memoryAnalyticsServerAccepted;
        if (memoryAnalyticsAccepted) void appendMemoryAnalyticsAcceptanceNote(generationId, memoryAnalyticsAccepted);
      }

      // Conversation本文の保存とMemory生成（Capture）は分離する（今回の再設計）。
      // ここではConversation本文だけを保存し、Captureの成否とは無関係に会話が
      // 必ず残るようにする。Memory生成はConversation Boundary（終了操作・persona切替・
      // トップへ戻る等）でのみrunConversationBoundaryが行う（毎ターンは呼ばない）。
      // 保存の完了を待たず、ここで次の入力を可能にする。
      // Vault境界の安全性：fire-and-forgetのままだと、この保存が完了する前にVault切替の
      // pending task待ちを素通りしてしまう（H1/H3対応）。trackMemoryTaskで追跡する。
      // persistConversation自体が内部でH4のロック＋epoch確認を行うため、fire-and-forgetの
      // ままだとStaleVaultTabErrorが未処理のPromise rejectionになってしまう。.catch()で拾う。
      setBusy(false);
      saveConversationFile(updated);
      if (interrupted) {
        setSendStatus("interrupted");
        // 選択ターンが中断したら確認を戻す（保存はされていないので、もう一度選べる）
        restoreRuleConfirmationIfChoice(updated.id);
      }
      // 希望ルール：応答が正常に保存されたら発動の保持を解く（中断時は再試行のため残す）
      if (!interrupted && pendingRuleActivationRef.current?.conversationId === updated.id) {
        pendingRuleActivationRef.current = null;
      }
      if (!interrupted && pendingHomeQuestionRef.current?.conversationId === updated.id) {
        pendingHomeQuestionRef.current = null;
      }
      // ルール化候補の確認：応答が正常に届いたときだけ選択肢を出す（中断時は出さない）
      if (!interrupted && assembled.preferenceRuleConfirmation) {
        setPendingRuleConfirmation({ conversationId: updated.id, presented: assembled.preferenceRuleConfirmation });
      }
      // 希望ルール：応答が正常に保存された後にだけ、形成候補の保存と頻度型の実施日記録を行う
      // （送信失敗・中断では作らない／実施済みにしない）。ホームのボタン表示も更新する。
      if (!interrupted && (assembled.preferenceRuleCandidate || assembled.preferenceRuleActivatedDailyId || assembled.preferenceRuleFiredId)) {
        // 送信時点のVaultに束縛する。応答待ちの間に別タブでVaultが切り替わったら
        // 旧会話の希望を新Vaultへ書かない（世代確認＋Vault-world保護＋切替待ち追跡）。
        void trackMemoryTask(
          withVaultWorldRead(async () => {
            if (sendVaultGeneration !== vaultGenerationRef.current) return;
            if (assembled.preferenceRuleCandidate) {
              await addPreferenceRuleFromCandidate(assembled.preferenceRuleCandidate, updated.id).catch(() => undefined);
            }
            if (assembled.preferenceRuleActivatedDailyId) {
              await markPreferenceRuleDoneOnDevice(assembled.preferenceRuleActivatedDailyId, diaryDateOf(new Date()), assembled.preferenceRuleExecutedDailyId === assembled.preferenceRuleActivatedDailyId ? replyText : undefined).catch(() => undefined);
            }
            // 経緯メモ更新（背景・失敗しても会話は止まらない。同じ会話では1回だけ）
            if (assembled.preferenceRuleFiredId) {
              await updateRuleMemoAfterTurn(assembled.preferenceRuleFiredId, updated.id).catch(() => undefined);
            }
          })
            .then(() => refreshHomePreference(false))
            .catch(() => undefined)
        );
      }
    } catch (error) {
      if (handleStaleVaultTabError(error)) return;
      // 選択ターンが失敗したら確認を戻す（保存はされていないので、もう一度選べる）
      restoreRuleConfirmationIfChoice(latestConversationRef.current.id);
      console.error("Failed to send message", error);
      setSendStatus(
        chatSendErrorStatus(
          error instanceof ChatRequestError ? error.kind ?? parseChatErrorKind(null, error.status) : "other"
        )
      );
    } finally {
      setBusy(false);
      sendInFlightRef.current = false;
      stopWaiting();
      endTask();
      sendDone();
    }
  }

  /** 応答を得られなかった発言について、発言を増やさずもう一度応答を求める。 */
  function handleRetryReply() {
    const current = latestConversationRef.current;
    const turns = current.endedAt ? null : retryableTurns(current.turns);
    if (!turns) return;
    void handleSend(turns[turns.length - 1].content, current.persona, undefined, turns, retryActivatedPreferenceRuleId(pendingRuleActivationRef.current, current.id), retryHomeQuestionId(pendingHomeQuestionRef.current, current));
  }

  /** ホーム画面から、途中で止まった応答で終わった会話を開き直す。最新の記録を読み直してから開く。 */
  async function handleOpenInterruptedConversation() {
    const target = interruptedConversation;
    if (!target || busy || isVaultSwitchingRef.current || crossTabStale) return;
    setInterruptedConversation(null);
    const latest = await withVaultWorldRead(() => getConversation(target.id));
    if (!latest || !endsWithInterruptedReply(latest)) return;
    setConversation(latest);
    latestConversationRef.current = latest;
    setPersona(latest.persona);
    setEntryType(latest.entryType);
    setEntryConfirmed(true);
    setMemoryObjects([]);
    setEndedConversationMemories(null);
    setReflectionStatus("idle");
    setReflectionText("");
    setSessionCapturedMemories([]);
    setInputResetKey((k) => k + 1);
    setStreamingText("");
    setSendStatus("interrupted");
  }

  /**
   * リアルタイム日記の入口。今日（端末のローカル時刻、午前4時区切り）の書きかけがあれば、過去の発言とAIの返答ごとその続きを開く。
   * 無ければ新しく始める（対象日はここで確定。保存は最初の発言から、既存の送信処理のまま）。記録を読めなかったときは、二つ目の日記を作らないよう何もしない。
   */
  async function handleOpenRealtimeDiary() {
    if (busy || isVaultSwitchingRef.current || crossTabStale) return;
    const date = diaryDateOf(new Date());
    let resume: Conversation | undefined;
    try {
      resume = resumableRealtimeDiary(await withVaultWorldRead(() => getAllConversations()), date);
    } catch (error) {
      if (!handleStaleVaultTabError(error)) console.error("Failed to open the realtime diary", error);
      return;
    }
    const target: Conversation = resume ?? { ...createConversation("companion", "diary"), realtimeDiary: { date } };
    setDiaryFinish({ kind: "idle" });
    setConversation(target);
    latestConversationRef.current = target;
    setPersona("companion");
    setEntryType("diary");
    setEntryConfirmed(true);
    setMemoryObjects([]);
    setEndedConversationMemories(null);
    setReflectionStatus("idle");
    setReflectionText("");
    setSessionCapturedMemories([]);
    setStreamingText("");
    setSendStatus(resume && endsWithInterruptedReply(resume) ? "interrupted" : "idle");
  }

  /**
   * 日付の切り替え（PR-C）：対象日の過ぎた書きかけの日記を、保存されている記録に終了日時を付けて締め切り（別のタブ・端末が先に終えていればその記録のまま）、
   * 今日の日記（書きかけがあればその続き、無ければ新しく）を開く。入力中の文章は入力欄に残る（送るのは本人）。締め切った日記は仕上げ待ちになり、
   * 自動の仕上げを許可していればこのあと裏で仕上げ、許可していなければホームの「昨日の日記を仕上げる」から仕上げる。
   */
  async function handleSwitchDiaryDay() {
    const change = diaryDayChange;
    if (!change || busy || finishingDiaryRef.current || isVaultSwitchingRef.current || crossTabStale) return;
    const open = latestConversationRef.current;
    setDiaryDayChange(null);
    if (open.id !== change.id || !isOpenRealtimeDiary(open)) return;
    try {
      syncDiaryToVault(await trackConversationWrite(withVaultWorldRead(() => endRealtimeDiaryWithOutbox(open))));
    } catch (error) {
      if (!handleStaleVaultTabError(error)) console.error("Failed to close the realtime diary at the day change", error);
      return;
    }
    await handleOpenRealtimeDiary();
    // このタブが開いていた印（holdConversationOpen）が外れてから
    window.setTimeout(() => void trackMemoryTask(realtimeDiaryAutoRunnerRef.current(open.id)), 1500);
  }

  /**
   * 「終了して日記を生成する」（ホームの「日記を仕上げる」も同じ）。残っている段階だけを、保存された記録を見て進める。何度押しても、途中で閉じても、
   * 会話本文は消えず、Memoryも日記本文も二重にはできない：
   *   1. 終了日時を付けて保存する（以後この日記には書き足さない。ここまでの会話は保存済み）
   *   2. Memory：既存のCapture（会話の区切りと同じ処理。済みなら何もしない。同じ会話の同時処理は既存の仕組みで1つだけ）
   *   3. 日記本文：選んでいるAIが会話全体から書き、保存されている記録に本文だけを足す（既にあれば上書きしない）
   * 2と3は片方が失敗してももう片方を進め、失敗した方だけを後でやり直せる。同じ日記を別のタブが仕上げている間は始めない。
   */
  async function handleFinishRealtimeDiary(fromHome?: Conversation) {
    if (finishingDiaryRef.current || busy || openConversationUpdatingRef.current || isVaultSwitchingRef.current || crossTabStale) return;
    const id = (fromHome ?? latestConversationRef.current).id;
    if (!(fromHome ?? latestConversationRef.current).realtimeDiary) return;
    finishingDiaryRef.current = true;
    setDiaryFinish({ kind: "working" });
    const endTask = beginMemoryTask();
    // 途中でホームへ戻った・別の会話を開いたら、画面はそのまま（処理は裏で最後まで進み、結果は保存された記録に残る）
    const onScreen = () => latestConversationRef.current.id === id;
    const show = (next: Conversation) => { if (!onScreen()) return; latestConversationRef.current = next; setConversation(next); };
    const report = (next: Parameters<typeof setDiaryFinish>[0]) => { if (onScreen()) setDiaryFinish(next); };
    const run = async () => {
      const current: Conversation | undefined = fromHome ? await withVaultWorldRead(() => getConversation(id)) : latestConversationRef.current;
      if (!current?.realtimeDiary) { report({ kind: "idle" }); return; }
      if (fromHome) {
        setUnfinishedDiary(null);
        setConversation(current);
        latestConversationRef.current = current;
        setPersona("companion");
        setEntryType("diary");
        setEntryConfirmed(true);
        setMemoryObjects([]);
        setEndedConversationMemories(null);
        setReflectionStatus("idle");
        setReflectionText("");
        setSessionCapturedMemories([]);
        setStreamingText("");
        setSendStatus("idle");
      }
      const progress = await advanceRealtimeDiary(current, show);
      if (!progress) return;
      show(progress.current);
      const { captureDone, textDone, otherAi, noKey, vaultEdited } = progress;
      report(captureDone && textDone ? { kind: "done" } : { kind: "partial", capture: !captureDone, text: !textDone, otherAi, noKey, vaultEdited });
    };
    try {
      const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
      if (!locks) await run();
      else if (!(await locks.request(realtimeDiaryFinishLock(id), { ifAvailable: true }, async (lock) => (lock ? (await run(), true) : false)))) {
        report({ kind: "elsewhere" });
      }
    } catch (error) {
      if (!handleStaleVaultTabError(error)) console.error("Failed to finish the realtime diary", error);
      report({ kind: "partial", capture: true, text: true, otherAi: false, noKey: false, vaultEdited: false });
    } finally {
      finishingDiaryRef.current = false;
      endTask();
    }
  }

  /** 端末の記録（Outbox付き）は保存済み。Vaultへの反映は待たない（失敗しても次の反映で書き直される） */
  function syncDiaryToVault(saved: Conversation) {
    if (!vaultHandle) return;
    const handle = vaultHandle;
    trackMemoryTask(withVaultWorldRead(() => writeConversationMarkdown(handle, saved, "interactive")).catch((error) => {
      if (!handleStaleVaultTabError(error)) console.error("[Tsumugi] diary markdown write failed (will retry on next vault flush):", error);
      // Issue #69：次回flushを待たず、このセッションのうちに再試行を駆動する。
      flushPendingToVaultInBackground(handle);
    }));
  }

  /**
   * 日記の仕上げの手順（手動の「終了して日記を生成する」「日記を仕上げる」と、許可した自動の仕上げ：PR-Cで共通）。残っている段階だけを、保存された記録を見て進める：
   *   1. 終了日時を付けて保存する（保存されている記録に付ける。別のタブ・端末が先に終えていれば、その記録をそのまま使う）
   *   2. Memory：既存のCapture（済みなら何もしない）
   *   3. 日記本文：選んでいるAIが会話全体から書き、保存されている記録に本文だけを足す（既にあれば上書きしない）
   * `auto`：自動の仕上げ。送り先は`auto.provider`だけ、キーは利用者自身のものだけ（無ければ送らない）。画面の状態は変えない。呼び出し側がこの日記のロックを持つ。
   * 古いタブなど、続けられないときはnull。
   */
  async function advanceRealtimeDiary(start: Conversation, show: (next: Conversation) => void, auto?: { provider: AIProviderName; signal: AbortSignal }) {
    const id = start.id;
    let current = start;
    // 1. 終了：保存されている記録に終了日時だけを付ける（画面の古い写しで上書きしない）
    if (!current.endedAt) {
      const snapshot = current;
      const ended = await trackConversationWrite(withVaultWorldRead(() => endRealtimeDiaryWithOutbox(snapshot)));
      syncDiaryToVault(ended);
      current = ended;
      show(ended);
    }
    // 2. Memory（既存のCapture）
    let otherAi = false;
    let vaultEdited = false;
    if (current.status !== "captured") {
      if (!auto) {
        await runConversationBoundary(current, "interactive", false);
        otherAi = boundaryOutcomeRef.current.get(id) === "other-ai";
        vaultEdited = boundaryOutcomeRef.current.get(id) === "vault-edited";
      } else {
        // 起動時の自動Captureと同じ経路（利用者自身のキーだけ、ファイルが同じときだけ）。既にこの日記のMemoryがあれば作らない（Vaultから戻るのを待つ）
        const target = current;
        const known = target.memoryObjectIds.length > 0 || (await withVaultWorldRead(() => getAllMemoryObjects())).some((memory) => memory.conversationId === id);
        if (!known) {
          const capture: { signal: AbortSignal; onRequestSent: () => void; result: AutoCaptureResult; provider: AIProviderName } = { signal: auto.signal, onRequestSent: () => undefined, result: "changed", provider: auto.provider };
          try {
            await trackConversationWrite(captureConversationBoundaryBody(target, "background", true, capture));
          } catch (error) {
            const name = (error as Error | undefined)?.name;
            if (name === "StaleVaultTabError" || name === "IncompleteVaultWorldError") throw error;
            capture.result = classifyAutoCaptureFailure(error, auto.signal.aborted);
          }
          if (capture.result === "changed") vaultEdited = true;
        }
      }
      current = (await withVaultWorldRead(() => getConversation(id))) ?? current;
    }
    const captureDone = current.status === "captured";
    // 3. 日記本文
    let noKey = false;
    // 保存先のファイルが外部で編集されていたら（Captureと同じ確認。AIへ送る前と保存する前）、編集前の言葉から本文を作らない。編集を取り込んだ後にやり直せる
    const fileChanged = async (c: Conversation) => {
      if (!vaultHandle) return false;
      const state = await conversationFileState(vaultHandle, c);
      return auto ? state !== "same" : state !== "same" && state !== "unknown";
    };
    if (!current.realtimeDiary?.text && !otherAi && !vaultEdited) {
      const provider = auto?.provider ?? (await loadChatProvider());
      const source = current;
      if (!maySendConversationTo(source, provider, parseAutoCaptureSettings((await loadAutoCaptureRaw()).settings))) {
        otherAi = true;
      } else if (await fileChanged(source)) {
        vaultEdited = true;
      } else {
        try {
          const written = await writeRealtimeDiaryText(source, auto ? { provider, requireUserKey: true } : { provider }, auto?.signal);
          if (await fileChanged(source)) vaultEdited = true;
          else syncDiaryToVault(await withVaultWorldRead(() => addRealtimeDiaryTextWithOutbox(id, written, source.turns)));
        } catch (error) {
          if (handleStaleVaultTabError(error)) return null;
          if (error instanceof NoUserKeyError) noKey = true;
          // 別のタブ・端末が先に本文を書いた（そのまま使う）。それ以外の失敗は、会話を残したまま後でやり直せる
          else if (error instanceof RealtimeDiaryTextNotAddedError && error.reason === "words-changed") vaultEdited = true;
          else if (!(error instanceof RealtimeDiaryTextNotAddedError)) console.error("Failed to write the realtime diary text", error);
        }
      }
      current = (await withVaultWorldRead(() => getConversation(id))) ?? current;
    }
    return { current, captureDone, textDone: !!current.realtimeDiary?.text, otherAi, noKey, vaultEdited };
  }

  /** 再試行しないと決めた会話を、通常の会話の区切りと同じ扱いで閉じる（Captureは1回だけ。本文はそのまま残る）。 */
  async function handleLeaveInterruptedConversation() {
    const target = interruptedConversation;
    if (!target || isVaultSwitchingRef.current || crossTabStale) return;
    setInterruptedConversation(null);
    const latest = await withVaultWorldRead(() => getConversation(target.id));
    if (latest && endsWithInterruptedReply(latest)) void trackMemoryTask(runConversationBoundary(latest));
  }

  /**
   * ホームのパーソナル質問への回答。既存のhandleSend()をそのまま再利用する
   * （新しい送信ロジックは作らない）。質問文をAI発言として先に置き、「話す」会話として
   * 送る。質問IDは初回ターンの場面行（短く受けて締める）と、会話の印
   * （homeQuestion。Captureで前提候補を積極検討させる）の両方に渡す。
   * 回答済みの質問は再出題しない。
   */
  async function handleHomeQuestionSend() {
    const text = homeQuestionInput.trim();
    if (!text || busy || !homeQuestion || isVaultSwitchingRef.current || crossTabStale) return;
    const question = homeQuestion;
    const questionTurn: ConversationTurn = {
      role: "ai",
      content: question.question,
      timestamp: new Date().toISOString(),
    };
    const fresh: Conversation = { ...createConversation("analyst", "conversation"), homeQuestion: { id: question.id, category: question.category } };
    const updated: Conversation = appendTurn(fresh, questionTurn);
    setConversation(updated);
    latestConversationRef.current = updated;
    setEntryConfirmed(true);
    setPersona("analyst");
    setEntryType("conversation");
    setHomeQuestion(null);
    setHomeQuestionInput("");
    void loadHomeQuestionState().then((state) =>
      saveHomeQuestionState({
        ...state,
        answeredIds: state.answeredIds.includes(question.id) ? state.answeredIds : [...state.answeredIds, question.id],
      })
    );
    void handleSend(text, "analyst", "conversation", undefined, undefined, question.id);
  }

  /**
   * ホームの希望ルールボタン。新しい「話す」会話を開始し、発動用の一言を本人の発言として
   * 送る（既存の会話開始・送信経路のまま）。ルール文脈は組み立て側が配信する。
   */
  async function handlePreferenceRuleButton(rule: PreferenceRule) {
    if (busy || isVaultSwitchingRef.current || crossTabStale) return;
    // 再表示も現在の意思制限を通す（読めない・遮断対象なら再表示しない）
    const willRecords = await loadProfileWillRecordsStrict().catch(() => null);
    const repeatText = willRecords !== null && !ruleBlockedByWill(rule, willRecords)
      ? preferenceRuleRepeatText(rule, diaryDateOf(new Date()))
      : null;
    if (repeatText) {
      const now = new Date().toISOString();
      let fresh = createConversation("analyst", "conversation");
      fresh = appendTurn(fresh, { role: "user", content: preferenceRuleActivationText(rule), timestamp: now });
      fresh = appendTurn(fresh, { role: "ai", content: repeatText, timestamp: now });
      setConversation(fresh);
      latestConversationRef.current = fresh;
      setEntryConfirmed(true);
      setPersona("analyst");
      setEntryType("conversation");
      setPendingRuleRepeat({ conversationId: fresh.id, rule });
      return;
    }
    const fresh = createConversation("analyst", "conversation");
    setConversation(fresh);
    latestConversationRef.current = fresh;
    setEntryConfirmed(true);
    setPersona("analyst");
    setEntryType("conversation");
    void handleSend(preferenceRuleActivationText(rule), "analyst", "conversation", undefined, rule.id);
  }

  const showPersonaSelector = conversation.turns.length === 0;
  const showEntryScreen = showPersonaSelector && !entryConfirmed;

  /**
   * PCはFile System Access APIの実フォルダ、スマホ等はOPFS（navigator.storage.getDirectory()）に
   * 自動フォールバックする（vault.ts参照）。OPFSのルートhandleは`name`が空文字のため、
   * `vaultHandle.name`をそのまま表示するとラベルが空になる。バックエンドを判定し、
   * OPFSの場合は固定文言に差し替える。
   */
  const vaultBackend = getVaultBackend();
  const vaultStatusLabel =
    vaultStatus === "connected" && vaultHandle
      ? vaultBackend === "opfs"
        ? "この端末の安全な領域"
        : vaultHandle.name
      : vaultStatus === "needs-permission" && vaultHandle
        ? // Android等：以前の保存先フォルダは存在するが、書き込み許可がリロードで失効した状態。
          // 「この端末のみ」と表示すると接続が失われたかのように見えてしまうため、
          // 前回選択したフォルダ名を明示した上で要許可であることを示す。
          `${vaultHandle.name}（要許可）`
        : vaultStatus === "unsupported"
          ? "非対応"
          : vaultStatus === "checking"
            ? "確認中"
            : vaultStatus === "incomplete-switch"
              ? "要再接続"
              : vaultStatus === "unsupported-journal-version"
                ? "確認できません"
                : vaultStatus === "metadata-corrupt"
                  ? "要確認"
                  : "この端末のみ";

  // Settings「保存先」の統合表示。「最新の状態です」は、接続済み・light-check測定完了・flush測定済み・
  // RegistryとIDBの差の測定済みで、未解決が全て0のときだけ（未測定と測定済み0件は区別する）。
  const vaultStatusView: VaultStatusView = deriveVaultStatusView({
    connected: vaultStatus === "connected" && vaultHandle !== null && !crossTabStale && !isVaultSwitching,
    busy:
      vaultStatusCheck.kind === "checking" ||
      vaultStatusCheck.kind === "working" ||
      vaultFlushing ||
      vaultLightCheckStatus.kind === "checking" ||
      vaultLightCheckStatus.kind === "classifying" ||
      vaultLightCheckStatus.kind === "applying" ||
      vaultRestoreStatus.kind === "scanning" ||
      vaultRestoreStatus.kind === "restoring" ||
      legacyCleanupStatus.kind === "scanning" ||
      legacyCleanupStatus.kind === "executing" ||
      localOnlyStatus.kind === "scanning" ||
      localOnlyStatus.kind === "executing" ||
      orphanStatus.kind === "scanning" ||
      orphanStatus.kind === "executing",
    lightCheck: vaultMeasure?.lightCheck ?? null,
    diff: vaultMeasure?.diff ?? null,
    hold: vaultHoldMeasure,
    findings: vaultStatusCheck.kind === "ready" ? vaultStatusCheck.findings : null,
  });

  /*
    起動時（showLaunchTreeがtrueの間）は、通常の画面（どう話す？／会話画面）を
    一切描画せず、木＋ロゴだけのLaunchTreeScreenに差し替える。
    ここまでの全てのuseState/useEffectは既に呼び出し済みのため（Hooksのルール上、
    条件分岐して良いのはこの「何を返すか」だけ）、Vault復元・startup Capture/Connect
    キャッチアップ等の既存の起動処理はshowLaunchTreeの値に関わらず変わらず動く。
    ロゴタップ（handleGoToTop）等の既存の「どう話す？」への遷移はshowLaunchTreeに
    一切触れないため、起動時以外にこの画面が再び現れることはない。
  */
  if (showLaunchTree) {
    return (
      <>
        <LaunchTreeScreen
          signals={launchTreeSignals}
          onProceed={() => setShowLaunchTree(false)}
          onAbout={() => setAboutOpen(true)}
        />
      {aboutOpen && (
          <div className="fixed inset-0 z-50">
            <AboutPanel
              onClose={() => setAboutOpen(false)}
              onHome={() => {
                setAboutOpen(false);
                setShowLaunchTree(false);
              }}
            />
          </div>
        )}
      </>
    );
  }

  // アンカー方式：最新のuserターンの位置（描画時にrefを付けるためだけに使う）。
  const lastUserTurnIndex = conversation.turns.reduce((acc, turn, i) => (turn.role === "user" ? i : acc), -1);

  return (
    <div data-wa-screen={showEntryScreen ? "home" : conversation.realtimeDiary ? "diary" : "talk"} className="wa-root relative flex h-dvh flex-col bg-[var(--background)] text-[var(--foreground)]">
      {/* ホーム右上の静かな入口（2026-12-24 オーナー決定）：丸い透かしの中に三本線。
          開くと前提・希望ルール・これからの予定の管理と確認の場所。目立たせない。 */}
      {showEntryScreen && (
        <button
          type="button"
          onClick={() => setHomeMenuOpen(true)}
          aria-label="あなたについて・マイルール・これからの予定を見る"
          data-testid="home-menu-button"
          className="wa-home-menu absolute top-[max(0.75rem,env(safe-area-inset-top))] right-4 z-30 flex h-11 w-11 items-center justify-center rounded-full text-stone-500/70 transition hover:text-stone-600 dark:text-stone-400/70 dark:hover:text-stone-300"
        >
          <span aria-hidden="true" className="wa-home-menu-circle flex h-9 w-9 items-center justify-center rounded-full border border-stone-400/35 bg-stone-100/20 dark:border-stone-500/35 dark:bg-stone-800/20">
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
              <path d="M4 7h16" />
              <path d="M4 12h16" />
              <path d="M4 17h16" />
            </svg>
          </span>
        </button>
      )}
      {/*
        Vault境界の安全性（H4対応）：別タブでのVault切替をBroadcastChannel経由で検知した
        場合のバナー。UX通知専用（安全性の根拠にはしない。実際の保護は各Memory World操作
        自身のロック＋epoch確認）。自動リロードはしない（入力中の下書きを保護するため）。
      */}
      {vaultPreparingNotice && vaultStatus === "checking" && (
        <div role="status" className="shrink-0 bg-amber-100 px-4 py-2 text-xs text-amber-900 dark:bg-amber-950/60 dark:text-amber-200">
          保存先を準備中です。少し待ってからもう一度お試しください。
        </div>
      )}
      {willContextStopped && (
        <div role="status" className="shrink-0 bg-amber-100 px-4 py-2 text-xs text-amber-900 dark:bg-amber-950/60 dark:text-amber-200">
          意思の記録が読み取れないため、過去の記録はこの会話に使われていません。ホーム右上の丸いボタンから開く「あなたについて」で状態を確認できます。
        </div>
      )}
      {crossTabStale && (
        <div className="flex shrink-0 items-center justify-between gap-3 bg-amber-100 px-4 py-2 text-xs text-amber-900 dark:bg-amber-950/60 dark:text-amber-200">
          <span>別のタブで保存先が変更されました。再読み込みしてください。</span>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="shrink-0 rounded-full border border-amber-400/60 px-3 py-1 text-xs transition hover:bg-amber-200/60 dark:border-amber-600/60 dark:hover:bg-amber-900/60"
          >
            再読み込み
          </button>
        </div>
      )}
      {/*
        Codexレビュー指摘（journal lifecycle）対応：activeVaultEpochとcommittedVaultEpochが
        一致しない（＝直前のVault切替が完了しないまま終了した形跡がある）場合のバナー。
        crossTabStaleとは異なり「再読み込み」では直らない（journal自体が不整合のため）。
        保存先を選び直す専用recovery（handleConnectVaultのincomplete分岐）でのみ
        復旧できるため、設定画面（保存先を選ぶボタン）を開く導線にする。
      */}
      {vaultStatus === "incomplete-switch" && (
        <div className="flex shrink-0 items-center justify-between gap-3 bg-amber-100 px-4 py-2 text-xs text-amber-900 dark:bg-amber-950/60 dark:text-amber-200">
          <span>保存先の切替が完了していません。保存先を選び直してください。</span>
          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            className="shrink-0 rounded-full border border-amber-400/60 px-3 py-1 text-xs transition hover:bg-amber-200/60 dark:border-amber-600/60 dark:hover:bg-amber-900/60"
          >
            設定を開く
          </button>
        </div>
      )}
      {/*
        Codexレビュー指摘（unexpected version recovery方針）対応：journal
        versionが想定と異なる状態専用のバナー。"incomplete-switch"とは別の文言
        （再接続を促さない——専用recoveryはversionを書き換えないため、案内しても
        復旧できない）。再読み込みを促すだけに留める（設定画面を開く導線も出さない）。
      */}
      {vaultStatus === "unsupported-journal-version" && (
        <div className="flex shrink-0 items-center justify-between gap-3 bg-amber-100 px-4 py-2 text-xs text-amber-900 dark:bg-amber-950/60 dark:text-amber-200">
          <span>保存データの形式を確認できません。再読み込みしてください。</span>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="shrink-0 rounded-full border border-amber-400/60 px-3 py-1 text-xs transition hover:bg-amber-200/60 dark:border-amber-600/60 dark:hover:bg-amber-900/60"
          >
            再読み込み
          </button>
        </div>
      )}
      {/*
        Codexレビュー指摘（PR #72 P2）対応：起動時のVault復元が想定外の例外で
        失敗した状態専用のバナー。tabVaultEpochが未設定（fail-closed）のため、
        通常の保存先再接続では復旧できない（commit guardがtabEpochAtStart===nullを
        staleとして拒否する）。"unsupported-journal-version"と同じく、復旧は
        再読み込み（ロック付き起動処理全体のやり直し）に一本化する。
      */}
      {vaultStatus === "startup-failed" && (
        <div className="flex shrink-0 items-center justify-between gap-3 bg-amber-100 px-4 py-2 text-xs text-amber-900 dark:bg-amber-950/60 dark:text-amber-200">
          <span>保存先の確認中に問題が発生しました。再読み込みしてください。</span>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="shrink-0 rounded-full border border-amber-400/60 px-3 py-1 text-xs transition hover:bg-amber-200/60 dark:border-amber-600/60 dark:hover:bg-amber-900/60"
          >
            再読み込み
          </button>
        </div>
      )}
      {/*
        実機不具合対応（HOLD表示整理）：background/startup flushが
        `VaultRecordNeedsResyncError`（Tsumugi自身のVault書き込みを安全上保留して
        いる状態）を検出した場合、以前はここ（ホーム最上部）にも常時バナーを
        出していたが、実機確認の結果：
        - ユーザーがその場で直接解消できる操作が無い（full resyncは重く、通常
          ユーザー向け復旧として使わない方針に変更済み）
        - Settings側（SettingsPanel.tsx、`vaultHoldReasons`）に同じ内容の説明が
          既にあり、二重表示になっていた
        - 常時表示だと会話の妨げになる
        という3点から、ホーム最上部には表示しないことにした。`vaultHoldReasons`
        自体（state）は変更せず、Settingsを開いた時だけ説明を表示する
        （SettingsPanel.tsx参照）。
      */}
      {/*
        Phase A（Android実機キーボード入力の完全復旧）：rootのoverflowは
        f818292時点の状態（overflow制限なし）へ戻した。
        経緯：footerアイコンの`-my-3`による4pxの静的overflow対策として、一時
        `overflow-hidden`を常時（aac828f）→keyboardVisible時のみ解除（0a5ed37）
        という形で追加していたが、実機検証の結果、ソフトウェアキーボード表示時に
        Android Chromeの「フォーカスした入力欄が隠れる場合に自動でその要素が
        見えるようスクロールする」というネイティブ挙動を阻害する回帰が発生した
        （keyboardVisible判定はvisualViewportのresizeイベント後に非同期で確定するため、
        フォーカス直後にブラウザが一度だけ試みるスクロールの瞬間には、まだ
        overflow-hiddenが効いており、ネイティブスクロールが失敗する。ブラウザは
        失敗したスクロールを後から再試行しないため、入力欄がキーボードの下に
        隠れたままになっていた）。
        4px overflow問題そのものはPhase Aとは切り離し、キーボード入力の完全復旧を
        最優先として、rootのoverflow制御は撤去した。footerボタンの`-my-3`・
        keyboardVisibleの検知ロジック本体・visualViewport処理・mainの
        overflow-y-auto・padding/gap・mobile fade・ChatInputの構造は
        一切変更していない。
      */}
      {/*
        スマホでは、スクロール末尾（＝会話の最後の文章）とfooter（入力欄）の境界が
        近すぎて、文章が入力欄に隠れて見える／「Webフォーム感」が出るという指摘があった。
        入力欄自体を動かすのではなく、会話領域（main）の下端に呼吸できる余白を
        追加することで解決する：pb-8(32px)→pb-12(48px)。PCは元のpy-8のまま
        （sm:pb-8で32pxに戻す）で変更しない。キーボード表示・非表示のどちらでも
        一定の余白が効くよう、keyboardVisibleでは分岐させない（今回の追加は
        ごく小さい固定値のため、キーボード表示時の高さへの影響は軽微）。
      */}
      {/*
        会話中のコンパクトなヘッダー（ホームボタン）。スクロール領域（main）の外のshrink-0の行なので、会話本文や入力欄に重ならない。
        動作はロゴタップと同じhandleGoToTop（今の会話を区切って保存し、トップへ画面遷移。リロードしない・下書きは捨てる）。
        - スマホ：このヘッダーのボタンは出さない（UI修正 2026-12-02）。ホームは下部ナビの
          先頭に移した（親指の届く下部に置く、という利用者の要望）。ヘッダー行自体は
          残す：行を消すと main の上余白とセーフエリア分の pt が変わり、入口画面や
          ロゴ位置に影響するため、ボタンだけを hidden（sm:flex）で隠し、行の高さと
          余白は従来どおりに保つ。
        - PC：従来どおり。ロゴを出し、ロゴが見えている間はロゴ自体がホームへの導線。ロゴが画面外にある間だけこのボタンを出す（両方は同時に出ない）。
          行の高さ（h-8）は会話中のmainの上余白（従来のpt-8）の代わりなので、ロゴの位置は変わらず、ボタンの表示・非表示でレイアウトも動かない。
      */}
      {!showEntryScreen && (
        <header className="wa-hide mx-auto flex w-full max-w-2xl shrink-0 items-center px-3 pt-[max(0.25rem,env(safe-area-inset-top))] sm:h-8 sm:px-4 sm:pt-0">
          <button
            type="button"
            onClick={handleGoToTop}
            aria-label="ホームへ戻る"
            tabIndex={logoVisible ? -1 : 0}
            aria-hidden={logoVisible}
            className={`hidden h-11 items-center gap-1.5 rounded-full px-3 text-sm text-stone-500 transition hover:bg-stone-900/5 hover:text-stone-700 dark:text-stone-400 dark:hover:bg-white/5 dark:hover:text-stone-200 sm:flex sm:h-8 sm:text-xs ${
              logoVisible ? "pointer-events-none opacity-0" : "opacity-100"
            }`}
          >
            <HomeIcon />
            <span>ホーム</span>
          </button>
        </header>
      )}
      <main className={`wa-main mx-auto flex min-h-0 w-full max-w-2xl flex-1 flex-col gap-6 overflow-y-auto px-5 pb-12 sm:pb-8 ${showEntryScreen ? `wa-main-home ${homeQuestion ? "pt-4" : "pt-8"}` : "wa-main-chat pt-2 sm:pt-0"}`}>
        {/*
          ロゴ（header）とneeds-permissionカードは、以前はroot直下・main（スクロール
          コンテナ）の外にあり、会話をスクロールしても画面上部に残り続けていた。
          「ロゴ→必要ならpermissionカード→会話」を1つの自然なスクロール領域にするため、
          両方をmainの最初の子要素としてここへ移動した。
          headerのclassNameからpx-4/pt-8を外しているのは、main自身が既にpx-5/pt-8を
          持っており、二重に効いてしまうため（main内部に入った以上、水平・上方向の
          余白はmain側のpx-5/pt-8に一本化する）。pb-3も外している：main自身のgap-6が
          flex-colの子同士（header→次の要素）の間隔を自動的に担うため、pb-3を残すと
          gap-6(24px)+pb-3(12px)の二重の余白になってしまう。結果、ロゴ下の余白は
          以前の12px（header自身のpb-3のみ）からgap-6の24pxへ変わるが、これはgap-6
          自体を変更せずmain内部へ移動したことによる自然な帰結であり、意図的な調整。
          ロゴ画像自体（img・button）のクラスは一切変更していない。
        */}
        {/* スマホの会話中はロゴを出さない（表示領域を広げる。ホームへは下部ナビのボタンで戻る）。トップ画面とPCは従来どおり */}
        {showEntryScreen && (
          <div className="wa-only wa-home-title" data-testid="wa-home-title">
            <p className="wa-home-kana">つ む ぎ</p>
            <p className="wa-home-name wa-logo" aria-label="tsumugi"><span aria-hidden="true">tsumug<span className="wa-logo-i">ı<svg className="wa-logo-dot" viewBox="0 0 100 100" aria-hidden="true"><path d="M20 80 C20 40 45 15 85 15 C85 55 60 80 20 80 Z" fill="#2e7d32" /></svg></span></span></p>
            <p className="wa-home-date" suppressHydrationWarning>{waHomeDateLabel()}</p>
          </div>
        )}
        {/* 新デザインでは会話画面にロゴを出さない（画面名「話す／いまいま日記」が上部にあり、スマホでは元々非表示。PC幅だけ旧ロゴが残っていた。旧デザインは従来どおり） */}
        <div ref={logoRef} className={`items-center justify-center ${showEntryScreen ? "wa-hide flex" : "wa-hide hidden sm:flex"}`}>
          <button
            type="button"
            onClick={handleGoToTop}
            aria-label="トップ画面へ戻る"
            className="w-[min(220px,100%)] rounded-lg"
          >
            <img
              src="/logo.svg"
              alt="Tsumugi"
              className="h-auto w-full dark:invert"
            />
          </button>
        </div>

        {/*
          Android等：File System Access Vaultのhandle自体はIndexedDBに残っているが、
          readwrite許可がリロードで失効している状態（vaultStatus === "needs-permission"）。
          設定画面（⚙）まで移動しないと再許可できないと、ユーザーが「保存先を失った」と
          誤認しやすいため、トップ画面にも同じ再許可導線を出す。呼び出す処理は
          SettingsPanelと同じhandleReauthorizeVault()そのもの（新しい許可取得処理は作らない）。
          OPFS（iPadOS等）はvaultStatusが"connected"のままなのでこの条件には入らない。
          以前はmx-auto w-full max-w-2xl px-5のラッパーで自前にセンタリング・横paddingを
          持っていたが、main内部へ移動した今はmain自身が既にそれを提供しているため、
          そのラッパーを外し、カード本体のdivをそのまま返す（見た目・内容・表示条件・
          再許可ロジックは一切変更していない）。
        */}
        {vaultStatus === "needs-permission" && vaultHandle && !vaultReauthDismissed && (
          <div className="flex flex-col gap-3 rounded-xl bg-amber-50/60 px-4 py-3 text-sm text-stone-700 dark:bg-amber-950/20 dark:text-stone-300">
            <div className="flex flex-col gap-1">
              <p>保存先へのアクセスが必要です</p>
              <p className="text-xs text-stone-500 dark:text-stone-400">
                前回選択したVaultへのアクセスをもう一度許可してください。会話やMemoryを正しく保存するために必要です。
              </p>
              {vaultConnectFeedback && (
                <p className="text-xs text-stone-500 dark:text-stone-400">{vaultConnectFeedback.message}</p>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handleReauthorizeVault()}
                className="shrink-0 rounded-full border border-stone-400/60 px-3 py-1 text-xs text-stone-700 transition hover:bg-stone-900/5 dark:border-stone-500/60 dark:text-stone-200 dark:hover:bg-white/5"
              >
                アクセスを再許可
              </button>
              <button
                type="button"
                onClick={() => setVaultReauthDismissed(true)}
                className="shrink-0 rounded-full px-3 py-1 text-xs text-stone-500 transition hover:bg-stone-900/5 dark:text-stone-400 dark:hover:bg-white/5"
              >
                あとで
              </button>
            </div>
          </div>
        )}

        {showEntryScreen ? (
          <div className={`wa-home flex flex-1 flex-col items-center justify-center text-center ${homeQuestion ? "gap-5" : "gap-8"}`}>
            {interruptedConversation && (
              <div className="flex flex-col items-center gap-3 rounded-xl bg-amber-50/60 px-4 py-3 text-sm text-stone-700 dark:bg-amber-950/20 dark:text-stone-300">
                <p>前回の応答が途中で止まっています。届いた部分は残っています。</p>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleOpenInterruptedConversation()}
                    disabled={isVaultSwitching || crossTabStale}
                    className="shrink-0 rounded-full border border-stone-400/60 px-3 py-1 text-xs text-stone-700 transition hover:bg-stone-900/5 disabled:opacity-50 dark:border-stone-500/60 dark:text-stone-300 dark:hover:bg-white/5"
                  >
                    続きを開く
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleLeaveInterruptedConversation()}
                    disabled={isVaultSwitching || crossTabStale}
                    className="shrink-0 rounded-full px-3 py-1 text-xs text-stone-500 transition hover:bg-stone-900/5 disabled:opacity-50 dark:text-stone-400 dark:hover:bg-white/5"
                  >
                    このままにする
                  </button>
                </div>
              </div>
            )}
            {unfinishedDiary?.realtimeDiary && (() => {
              const date = unfinishedDiary.realtimeDiary.date;
              const today = diaryDateOf(new Date());
              const day = `${Number(date.slice(5, 7))}月${Number(date.slice(8, 10))}日`;
              const label = date === previousDiaryDate(today) ? "昨日の日記を仕上げる" : date < today ? `${day}の日記を仕上げる` : "日記を仕上げる";
              return (
                <div data-testid="unfinished-diary" className="flex flex-col items-center gap-3 rounded-xl bg-amber-50/60 px-4 py-3 text-sm text-stone-700 dark:bg-amber-950/20 dark:text-stone-300">
                  <p>
                    {unfinishedDiary.endedAt ? `${day}の日記の仕上げが終わっていません。` : `${day}の日記は日付が変わったため、仕上げを待っています。`}会話は保存されています。
                    {otherUnfinishedDiaries > 0 && <>（ほかに{otherUnfinishedDiaries}件）</>}
                  </p>
                  <button
                    type="button"
                    onClick={() => void handleFinishRealtimeDiary(unfinishedDiary)}
                    disabled={isVaultSwitching || crossTabStale}
                    className="shrink-0 rounded-full border border-stone-400/60 px-3 py-1 text-xs text-stone-700 transition hover:bg-stone-900/5 disabled:opacity-50 dark:border-stone-500/60 dark:text-stone-300 dark:hover:bg-white/5"
                  >
                    {label}
                  </button>
                </div>
              );
            })()}
            {homeQuestion && (
              <div className="wa-home-question-block flex w-full shrink-0 flex-col items-center gap-3 border-b border-black/5 pb-4 dark:border-white/10">
                <p className="whitespace-pre-wrap text-base text-stone-600 dark:text-stone-300">
                  {homeQuestion.question}
                </p>
                <div className="flex w-full max-w-md items-end gap-2 rounded-2xl border border-stone-300/70 bg-white/70 p-2 shadow-sm dark:border-stone-700/70 dark:bg-stone-900/60">
                  {/*
                    Enterは常に改行（送信しない）。「送る」ボタンのみが送信手段。
                    以前このボックスがinputだった際、IME変換確定のEnterで意図せず送信される
                    問題があったため、Enterへの特別な処理自体を持たせない設計にする
                    （通常のChat入力欄＝textareaRefも同じ方針に統一済み。Enterで送信する
                    処理はどちらの入力欄にも無い）。
                  */}
                  <textarea
                    ref={homeQuestionTextareaRef}
                    rows={1}
                    value={homeQuestionInput}
                    onChange={(event) => setHomeQuestionInput(event.target.value)}
                    placeholder="ここに入力してください"
                    className="max-h-64 min-h-12 min-w-0 flex-1 resize-none overflow-y-auto bg-transparent px-2 py-2 text-sm outline-none placeholder:text-stone-400"
                  />
                  <button
                    onClick={() => void handleHomeQuestionSend()}
                    disabled={!homeQuestionInput.trim() || isVaultSwitching || crossTabStale}
                    className="shrink-0 rounded-xl bg-stone-800 px-4 py-2 text-sm text-stone-50 transition disabled:opacity-40 dark:bg-stone-200 dark:text-stone-900"
                  >
                    送る
                  </button>
                </div>
              </div>
            )}
            <p className="wa-home-question text-xl text-stone-500 dark:text-stone-400">今日は、どうする？</p>
            {/*
              入り口再編・単位1（2026-12-15）：「日記」＋「会話」を「話す」1つに統合。
              「話す」はpersona="analyst"、entryType="conversation"（従来の「会話」）。
              リアルタイム日記は現状維持。「書き留める」は単位2以降で追加する。
              過去データのpersona・entryType・履歴ラベルは変更しない。
              Entry Type / Persona分離（2026-10-01）のとおり、ここで新しい
              Conversationを作り直し、persona・entryTypeを確定時点の値で直接渡す
              （placeholder Conversationを使い続ける旧バグの再発防止）。
            */}
            {/* 入口の並び（オーナー決定 2026-12-28）：スマホ幅は上段「話す」「書き留める」・
                下段「リアルタイム日記」の2+1固定（flex-wrapだとiPhoneとAndroidで見え方が違った）。
                PC幅（sm以上）は3つ横並び。 */}
            <div className="wa-entries flex shrink-0 flex-col items-center gap-3 sm:flex-row sm:justify-center" data-testid="home-entries">
              <div className="wa-entries-row flex justify-center gap-3">
                <button
                  onClick={() => {
                    const fresh = createConversation("analyst", "conversation");
                    setConversation(fresh);
                    latestConversationRef.current = fresh;
                    setPersona("analyst");
                    setEntryType("conversation");
                    setEntryConfirmed(true);
                  }}
                  className="wa-entry wa-entry-talk rounded-2xl border border-stone-300/70 px-7 py-5 text-center text-base text-stone-800 transition hover:border-stone-500 hover:bg-stone-100 dark:border-stone-700/70 dark:text-stone-100 dark:hover:border-stone-400 dark:hover:bg-stone-900"
                >
                  <span className="wa-entry-title">話す</span>
                  <span className="wa-only wa-entry-sub">思っていることを、<br />そのまま言葉に</span>
                </button>
                <button
                  onClick={() => setNoteOpen(true)}
                  className="wa-entry wa-entry-note rounded-2xl border border-stone-300/70 px-7 py-5 text-center text-base text-stone-800 transition hover:border-stone-500 hover:bg-stone-100 dark:border-stone-700/70 dark:text-stone-100 dark:hover:border-stone-400 dark:hover:bg-stone-900"
                >
                  <span className="wa-entry-title">書き留める</span>
                  <span className="wa-only wa-entry-sub">返事はいらない、<br />ただ残しておく</span>
                </button>
              </div>
              <button
                onClick={() => void handleOpenRealtimeDiary()}
                disabled={isVaultSwitching || crossTabStale}
                className="wa-entry-diary rounded-2xl border border-stone-300/70 px-7 py-5 text-center text-base text-stone-800 transition hover:border-stone-500 hover:bg-stone-100 dark:border-stone-700/70 dark:text-stone-100 dark:hover:border-stone-400 dark:hover:bg-stone-900 disabled:opacity-50"
              >
                {todayDiaryOpen ? "今日の続きを書く" : "いまいま日記を始める"}
              </button>
            </div>
            {homeRules.length > 0 && (
              <div className="wa-only wa-rules-head">
                <span className="wa-rules-heading">マイルール</span>
                <button type="button" onClick={() => setHistoryOpen(true)} className="wa-rules-calendar-link">カレンダーを見る</button>
              </div>
            )}
            {homeRules.length > 0 && (
              <div className="wa-rule-buttons flex shrink-0 flex-wrap justify-center gap-2" data-testid="preference-rule-buttons">
                {homeRules.map(({ rule, doneToday }) => (
                  <button
                    key={rule.id}
                    onClick={() => handlePreferenceRuleButton(rule)}
                    disabled={busy || isVaultSwitching || crossTabStale}
                    data-done-today={doneToday || undefined}
                    aria-label={doneToday ? `${preferenceRuleDisplayTitle(rule)}（今日済み）` : undefined}
                    className={
                      doneToday
                        ? "wa-rule-button rounded-full border border-stone-200/70 px-4 py-2 text-sm text-stone-400 transition hover:border-stone-400 hover:bg-stone-100 hover:text-stone-600 disabled:opacity-50 dark:border-stone-800/70 dark:text-stone-500 dark:hover:border-stone-500 dark:hover:bg-stone-900 dark:hover:text-stone-300"
                        : "wa-rule-button rounded-full border border-stone-300/70 px-4 py-2 text-sm text-stone-700 transition hover:border-stone-500 hover:bg-stone-100 disabled:opacity-50 dark:border-stone-700/70 dark:text-stone-200 dark:hover:border-stone-400 dark:hover:bg-stone-900"
                    }
                  >
                    <span aria-hidden="true" className="wa-only wa-rule-dot" />
                    <span className="wa-rule-text">
                      <span className="wa-rule-title">{preferenceRuleDisplayTitle(rule)}</span>
                      {rule.instruction && rule.instruction !== preferenceRuleDisplayTitle(rule) && (
                        <span className="wa-only wa-rule-sub">{rule.instruction}</span>
                      )}
                    </span>
                    <span aria-hidden="true" className="wa-only wa-rule-chevron">›</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        ) : (
          <>
            <p className="wa-only wa-chat-title">{conversation.realtimeDiary ? "いまいま日記" : "話す"}</p>
            <div className="wa-hide flex flex-col gap-1 text-stone-500 dark:text-stone-400">
              <p className="text-lg">{greeting}</p>
              <p className="text-lg">
                {PERSONAS.find((p) => p.value === persona)?.openingMessage ?? "今日はどんな一日でしたか？"}
              </p>
            </div>

            {conversation.turns.map((turn, index) => (
              <div
                key={index}
                ref={index === lastUserTurnIndex ? (el) => { latestUserTurnElRef.current = el; } : undefined}
                className={index === lastUserTurnIndex ? "scroll-mt-2" : undefined}
              >
                {conversation.realtimeDiary && (() => {
                  const label = diaryTimeLabelAt(conversation.turns, index, conversation.realtimeDiary.date);
                  return label && <p data-testid="diary-time" className="wa-diary-time pb-2 text-center text-xs text-stone-400 dark:text-stone-500">{label}</p>;
                })()}
                <TurnBubble turn={turn} superseded={isSupersededTurn(conversation.turns, index)} />
                {turn.role === "ai" && <GenerationDebugBadge turnTimestamp={turn.timestamp} question={conversation.turns.slice(0, index).reverse().find((t) => t.role === "user")?.content ?? ""} answer={turn.content} />}
              </div>
            ))}

            {busy && streamingText && (
              <TurnBubble turn={{ role: "ai", content: streamingText, timestamp: "" }} />
            )}

            {busy && !streamingText && waitingMessage && (
              <p className="text-sm text-stone-400 dark:text-stone-500">{waitingMessage}</p>
            )}

            {pendingRuleConfirmation && pendingRuleConfirmation.conversationId === conversation.id && !busy && (
              <div className="flex flex-wrap gap-2" data-testid="preference-rule-confirmation">
                {pendingRuleConfirmation.presented.choices.map((choice) => (
                  <button
                    key={choice}
                    type="button"
                    disabled={isVaultSwitching || crossTabStale}
                    onClick={() => void handleSend(PREFERENCE_RULE_CHOICE_LABELS[choice])}
                    className="rounded-full border border-stone-300/70 px-4 py-2 text-sm text-stone-700 transition hover:border-stone-500 hover:bg-stone-100 disabled:opacity-50 dark:border-stone-700/70 dark:text-stone-200 dark:hover:border-stone-400 dark:hover:bg-stone-900"
                  >
                    {PREFERENCE_RULE_CHOICE_LABELS[choice]}
                  </button>
                ))}
              </div>
            )}

            {pendingRuleRepeat && pendingRuleRepeat.conversationId === conversation.id && !busy && (
              <div className="flex flex-wrap gap-2" data-testid="preference-rule-repeat">
                <button type="button" disabled={isVaultSwitching || crossTabStale} onClick={() => { const rule = pendingRuleRepeat.rule; setPendingRuleRepeat(null); void handleSend(preferenceRuleActivationText(rule), "analyst", "conversation", undefined, rule.id); }} className="rounded-full border border-stone-300/70 px-4 py-2 text-sm text-stone-700 transition hover:border-stone-500 hover:bg-stone-100 disabled:opacity-50 dark:border-stone-700/70 dark:text-stone-200 dark:hover:border-stone-400 dark:hover:bg-stone-900">{PREFERENCE_RULE_REPEAT_LABELS.again}</button>
                <button type="button" onClick={() => setPendingRuleRepeat(null)} className="rounded-full border border-stone-300/70 px-4 py-2 text-sm text-stone-700 transition hover:border-stone-500 hover:bg-stone-100 dark:border-stone-700/70 dark:text-stone-200 dark:hover:border-stone-400 dark:hover:bg-stone-900">{PREFERENCE_RULE_REPEAT_LABELS.cancel}</button>
              </div>
            )}

            {conversation.turns.length > 0 && !busy && (
              <div className="flex justify-end">
                <CopyButton label="会話をコピー" testId="conversation-copy" build={() => formatConversationForCopy(conversation.turns, { diaryDate: conversation.realtimeDiary?.date })} className="rounded-full border border-stone-300/70 px-4 py-2 text-xs text-stone-500 transition hover:border-stone-500 hover:text-stone-700 dark:border-stone-700/70 dark:text-stone-400 dark:hover:border-stone-400 dark:hover:text-stone-200" />
              </div>
            )}
          </>
        )}

        {/*
          入り口再編・単位1（2026-12-15）：終了アクションは「会話を終える」1つに統一。
          振り返りの生成有無は終了時に選択させず、Capture結果による条件で自動判定する
          （handleEndConversation / lib/endReflection.ts）。リアルタイム日記の終了は
          従来どおり別扱い（下記）。
        */}
        {/* リアルタイム日記：ホームへ戻ると一時保存になる（会話は発言ごとに保存済み）。応答を待つ間は押せない（届いた返答も同じ会話に残すため） */}
        {conversation.realtimeDiary && !conversation.endedAt && conversation.turns.length > 0 && diaryFinish.kind !== "working" && (
          <div className="flex flex-wrap items-center justify-center gap-4 pt-4 text-center">
            <button
              onClick={() => handleGoToTop()}
              disabled={busy || isVaultSwitching || crossTabStale}
              className="text-xs text-stone-400 underline decoration-stone-300 underline-offset-4 transition hover:text-stone-600 disabled:opacity-50 dark:text-stone-500 dark:decoration-stone-700 dark:hover:text-stone-300"
            >
              一時保存して閉じる
            </button>
            <button
              onClick={() => void handleFinishRealtimeDiary()}
              disabled={busy || isVaultSwitching || crossTabStale || !conversation.turns.some((turn) => turn.role === "user")}
              className="text-xs text-stone-400 underline decoration-stone-300 underline-offset-4 transition hover:text-stone-600 disabled:opacity-50 dark:text-stone-500 dark:decoration-stone-700 dark:hover:text-stone-300"
            >
              終了して日記を生成する
            </button>
          </div>
        )}

        {/* リアルタイム日記を終えた後：進み具合、できた日記本文、残った段階のやり直し（会話は保存済みのまま） */}
        {conversation.realtimeDiary && (conversation.endedAt || diaryFinish.kind === "working") && (
          <div data-testid="realtime-diary-result" className="flex flex-col items-center gap-2 pt-4 text-center">
            {diaryFinish.kind === "working" && <p className="text-xs text-stone-400 dark:text-stone-500">日記を書いています…</p>}
            {diaryFinish.kind === "elsewhere" && <p className="text-xs text-stone-400 dark:text-stone-500">別の画面でこの日記を仕上げています。</p>}
            {conversation.realtimeDiary.text && (
              <div className="w-full rounded-2xl border border-stone-300/60 bg-stone-100/60 px-5 py-4 text-left dark:border-stone-700/60 dark:bg-stone-900/40">
                <p className="mb-2 text-xs text-stone-400 dark:text-stone-500">{Number(conversation.realtimeDiary.date.slice(5, 7))}月{Number(conversation.realtimeDiary.date.slice(8, 10))}日の日記</p>
                <p data-testid="realtime-diary-text" className="whitespace-pre-wrap text-sm leading-relaxed text-stone-700 dark:text-stone-300">{conversation.realtimeDiary.text}</p>
              </div>
            )}
            {conversation.endedAt && diaryFinish.kind !== "working" && !isRealtimeDiaryComplete(conversation) && (
              <>
                {diaryFinish.kind === "partial" && diaryFinish.otherAi ? (
                  <p className="text-xs text-stone-500 dark:text-stone-400">この日記には、いま選んでいるAI以外で話した部分があるため、AIへは送っていません。設定の「閉じた会話の記憶」で許可できます。</p>
                ) : diaryFinish.kind === "partial" && diaryFinish.vaultEdited ? (
                  <p className="text-xs text-stone-500 dark:text-stone-400">保存先のファイルが外部で変更されていたため、日記を仕上げませんでした。会話とファイルはそのままです。設定で変更を確認してから、もう一度仕上げてください。</p>
                ) : diaryFinish.kind === "partial" && diaryFinish.noKey ? (
                  <p className="text-xs text-stone-500 dark:text-stone-400">利用するAIのAPIキーが使えないため、日記の本文を作れませんでした。</p>
                ) : (
                  <p className="text-xs text-stone-500 dark:text-stone-400">
                    {conversation.status !== "captured" && !conversation.realtimeDiary.text
                      ? "記憶と日記の本文をまだ作れていません。"
                      : conversation.status !== "captured"
                        ? "記憶をまだ作れていません。"
                        : "日記の本文をまだ作れていません。"}
                    会話はすべて保存されています。
                  </p>
                )}
                <button
                  onClick={() => void handleFinishRealtimeDiary()}
                  disabled={busy || isVaultSwitching || crossTabStale}
                  className="text-xs text-stone-400 underline decoration-stone-300 underline-offset-4 transition hover:text-stone-600 disabled:opacity-50 dark:text-stone-500 dark:decoration-stone-700 dark:hover:text-stone-300"
                >
                  もう一度仕上げる
                </button>
              </>
            )}
          </div>
        )}

        {!conversation.realtimeDiary &&
          conversation.turns[conversation.turns.length - 1]?.role === "ai" &&
          !conversation.endedAt && (
          <div className="wa-end-row flex flex-col items-center gap-2 pt-4 text-center">
            <button
              onClick={() => void handleEndConversation()}
              disabled={endingConversation || isVaultSwitching || crossTabStale}
              className="wa-end-button text-xs text-stone-400 underline decoration-stone-300 underline-offset-4 transition hover:text-stone-600 disabled:opacity-50 dark:text-stone-500 dark:decoration-stone-700 dark:hover:text-stone-300"
            >
              会話を終える
            </button>
            {endingConversation && (
              <p className="text-xs text-stone-400 dark:text-stone-500">終えています…</p>
            )}
          </div>
        )}

        {/*
          終了直後の結果カード。振り返りが生成された場合は振り返り＋覚えた内容を
          併記し、ない場合は従来の会話終了カードを基本とする。生成失敗・Capture
          未完了（reflectionPending）の場合は再試行の導線を出す。0件の場合に
          「記憶しました」と偽らないよう、有無で文言ごと出し分ける。
        */}
        {endedConversationMemories !== null && (
          <div className="wa-reflection-card flex flex-col gap-2 rounded-2xl border border-stone-300/60 bg-stone-100/60 px-4 py-3 text-sm dark:border-stone-700/60 dark:bg-stone-900/40">
            {reflectionStatus === "done" && (
              <div className="wa-reflection-main flex flex-col gap-2">
                <p className="wa-reflection-heading text-xs text-stone-400 dark:text-stone-500">振り返り</p>
                <p className="wa-reflection-body whitespace-pre-wrap leading-relaxed text-stone-700 dark:text-stone-300">{reflectionText}</p>
              </div>
            )}
            {reflectionStatus === "generating" && (
              <p className="wa-reflection-heading text-xs text-stone-400 dark:text-stone-500">振り返っています…</p>
            )}
            {endedConversationMemories.length > 0 ? (
              <>
                <p className="wa-reflection-learned-heading text-stone-500 dark:text-stone-400">
                  {reflectionStatus === "done" ? "覚えた内容" : "ここまでを記憶しました。"}
                </p>
                <ul className="wa-reflection-list flex flex-col gap-1.5 text-stone-700 dark:text-stone-300">
                  {endedConversationMemories.slice(0, 3).map((memory) => (
                    <li key={memory.id} className="wa-reflection-item flex flex-wrap items-center gap-2">
                      <span>・{memory.summary}</span>
                      {memory.types.map((type) => (
                        <span
                          key={type}
                          className="wa-reflection-tag rounded-full border border-stone-300/60 px-2 py-0.5 text-[11px] text-stone-400 dark:border-stone-600/60 dark:text-stone-500"
                        >
                          {MEMORY_TYPE_LABEL[type] ?? type}
                        </span>
                      ))}
                    </li>
                  ))}
                </ul>
                <button
                  type="button"
                  onClick={() => {
                    setHistoryInitialMemoryId(endedConversationMemories[0]?.id);
                    setHistoryOpen(true);
                  }}
                  className="wa-reflection-detail self-start text-xs text-stone-400 underline decoration-stone-300 underline-offset-4 transition hover:text-stone-600 dark:text-stone-500 dark:decoration-stone-700 dark:hover:text-stone-300"
                >
                  詳細を見る
                </button>
              </>
            ) : (
              <p className="text-stone-500 dark:text-stone-400">
                {endedCaptureOutcome === "all-dropped"
                  ? "記憶の候補は見つかりましたが、発言との照合を通らず保存できませんでした。会話は保存されています。次回起動時に再確認する対象として残しています。"
                  : endedCaptureOutcome === "failed"
                    ? "記憶の保存に失敗しました。会話は保存されています。次回起動時にもう一度試します。"
                    : endedCaptureOutcome === "vault-edited"
                      ? "保存先のファイルが外部で変更されていたため、記憶は作りませんでした。会話とファイルはそのままです。設定で変更を確認してください。"
                      : endedCaptureOutcome === "other-ai"
                      ? "この会話には、いま選んでいるAI以外で話した部分があるため、記憶を作るためにAIへは送っていません。会話は保存されています。設定の「閉じた会話の記憶」で許可できます。"
                      : endedCaptureOutcome === "persist-failed"
                      ? "記憶を端末へ保存できませんでした。会話は保存されています。"
                      : "今回は新しく記憶したことはありませんでした。"}
              </p>
            )}
            {(reflectionStatus === "error" || reflectionStatus === "pending" || reflectionStatus === "other-ai") && (
              <div className="flex flex-col items-start gap-1.5 border-t border-stone-300/60 pt-2 dark:border-stone-700/60">
                <p className="text-xs text-stone-500 dark:text-stone-400">
                  {reflectionStatus === "error"
                    ? "振り返りの生成に失敗しました。会話と記憶は保存されています。"
                    : reflectionStatus === "other-ai"
                      ? "この会話には、いま選んでいるAI以外で話した部分があるため、振り返りのためにAIへは送っていません。会話と記憶は保存されています。設定の「閉じた会話の記憶」で許可できます。"
                      : "記憶の反映が終わっていないため、振り返りもまだ確認できていません。"}
                </p>
                <button
                  type="button"
                  onClick={() => void handleRetryReflection()}
                  disabled={endingConversation || isVaultSwitching || crossTabStale}
                  className="text-xs text-stone-400 underline decoration-stone-300 underline-offset-4 transition hover:text-stone-600 disabled:opacity-50 dark:text-stone-500 dark:decoration-stone-700 dark:hover:text-stone-300"
                >
                  もう一度試す
                </button>
              </div>
            )}
          </div>
        )}

        {/*
          過去からの問いかけ（revisitPrompt）をきっかけに始まったConversationからだけ
          出す継続選択。入り口再編・単位1で「話す」1つに統合した（従来は日記／会話の
          2ボタン）。判定は promptedMemoryId で行い、遷移は handleSwitchPersona
          （現在のConversationをboundary Captureしたうえで新しいConversationを開始する）
          をそのまま使う。
        */}
        {!showEntryScreen && !busy && conversation.turns.length > 0 && !!conversation.promptedMemoryId && (
          <div className="flex flex-col items-center gap-3 pt-6 text-center">
            <p className="text-sm text-stone-500 dark:text-stone-400">今日は、どうする？</p>
            <div className="flex flex-wrap justify-center gap-3">
              <button
                onClick={() => handleSwitchPersona("analyst", "conversation")}
                className="rounded-2xl border border-stone-300/70 px-7 py-5 text-center text-base text-stone-800 transition hover:border-stone-500 hover:bg-stone-100 dark:border-stone-700/70 dark:text-stone-100 dark:hover:border-stone-400 dark:hover:bg-stone-900"
              >
                話す
              </button>
            </div>
          </div>
        )}

        <div ref={scrollAnchorRef} />

        {/*
          アンカー方式のスペーサー（配置effectのコメント参照）。オーバーレイより前
          （scrollAnchorRef の直後）に置く。オーバーレイを main の最後にすることで、
          スペーサー込みでもオーバーレイの自然位置が内容の末端になり、sticky bottom-0
          が末尾までスクロールしても入力欄との境界に留まる（後ろに置いたままだと、
          スペーサー分だけさらにスクロールでき、オーバーレイが内容と一緒に上へ移動
          して main の途中に背景色の帯が出る。Codex P2-2 対応、ラウンド1）。
          高さは実測の必要量（anchorSpacerHeight、計測effect参照）。未計測の初回
          描画だけ従来の calc(100dvh - 18rem) をフォールバックに使う（FB-1対応、
          ラウンド2）。実測後は必要最小限になり、長い返答では0になるため、終了
          リンクの下に余分な空白はスクロールできない。
          scrollAnchorRef とスペーサーの間の gap-6（24px）は残り、スクロール量が
          わずかに増えるだけ（アンカー配置の余白としては無害）。
          スペーサーは有効時のみ描画され、初期表示では無効なため、履歴を開いた
          直後の見え方にも影響しない（配置effectが会話の切り替え時に無効化する）。
        */}
        {anchorSpacerActive && (
          <div ref={anchorSpacerRef} aria-hidden="true" className="shrink-0" style={{ height: anchorSpacerHeight !== null ? `${anchorSpacerHeight}px` : "max(0px, calc(100dvh - 18rem))" }} />
        )}

        {/*
          スマホでは、会話本文が下部の入力UIに近づいたときに、境界で唐突に切れるのではなく
          下方向へ徐々に背景へ溶け、その先は完全に不透明な背景色で覆われるようにするための
          装飾オーバーレイ。「グラデーションで薄くする層」と「完全不透明で覆う層」を分離した
          2層構造にしている（詳細は各層のコメント参照）。
          （検証の結果、position: absoluteだけではmain内のスクロールと一緒に動いてしまい
          「常にmainの可視下端に留まる」効果にならないことが判明したため、sticky＋
          absoluteの組み合わせにしている。）
          外側：sticky bottom-0のゼロ高さ（h-0）要素。stickyなのでスクロールしても常に
          mainのcontent box下端（＝padding-bottomの内側、main pb-12の始まる位置）に
          留まる基準点になる。h-0のため、それ自体はscrollHeightに高さを追加しない。
          ただしflex-colの子である以上、直前の要素（通常はscrollAnchorRef、アンカーの
          スペーサー有効時はスペーサー）との間にgap-6（24px）が自動的に入ってしまうため、
          -mt-6でちょうど打ち消し、scrollHeight・maxScrollTopへの影響を実質ゼロにする。
          この要素が main の最後の子であることが前提（スペーサーを後ろに置くと、末尾まで
          スクロールしたときに基準点が内容と一緒に上へ移動してしまう。ラウンド1で
          スペーサーをこの要素より前に移した）。
          （外側のbottomをbottom-0以外の値にする、つまりcontent box下端より外側で
          stickyさせようとすると、最大スクロール時にscrollAnchorRefの自然なフロー位置
          そのものがcontent box下端に来てしまい、その位置がstickyの固定先より内側に
          あるためstickyが機能せず自然位置へ戻ってしまう＝スクロール位置によって位置が
          変わってしまう不具合を実機確認で踏んだため、外側は常にcontent box下端に
          固定する素直なbottom-0のままにしている。この基準点＝main pb-12の始点から、
          pb-12の値そのもの（48px）だけ下へ行けば、必ずmainのborder-box下端＝bottomUI
          との実際の境界に一致する。この48pxという関係はスクロール量にも会話内容にも
          左右されない固定値なので、以下の2層はこれを使って正確に位置決めしている。）
          内側1（完全不透明の背景色レイヤー、bottomUIとの境界に一番近い側）：
          absolute inset-x-0 -bottom-12 h-6。基準点から48px下＝border-box下端
          （bottomUIとの境界）にぴったり届くように配置し、そこから24px分（h-6）を
          グラデーションなしの完全不透明なbg-[var(--background)]で塗りつぶす。
          「フェードの先が透明のまま残らないように」という要件に対し、以前は
          グラデーションのfrom側が実質的に不透明になる性質に頼っていたが、今回は
          明示的に不透明な単色レイヤーとして分離し、会話テキストが入力UI付近で
          透けて見える余地を構造的になくす。
          内側2（グラデーションレイヤー、本文を徐々に薄くする側）：
          absolute inset-x-0 -bottom-6 h-[72px]。内側1のすぐ上（内側1の上端＝
          基準点から24px下の位置）に、下端をぴったり接続させる形で配置し、
          そこから72px分を`from-[var(--background)] to-transparent`のグラデーション
          にする。最下部までスクロールした状態で、最後の吹き出しの下部約24pxが
          このグラデーションと重なり、「文章→薄くなる→内側1の完全な背景色」へ
          自然につながるように高さ・位置を実測のうえ決定している（数値の最小化が
          目的ではなく、「本文が背景へ溶けて、その先は完全に覆われる」という見た目を
          優先した結果の値）。
          両レイヤーとも、documentフローの外にあるabsolute配置のため、sticky特有の
          「自然位置の上限」制約を受けず、常に安定した基準点を保てる（実測でスクロール
          位置に関わらず一定であることを確認済み）。
          両レイヤーとも境界がmainのborder-box下端（＝bottomUIとの実際の境界）を
          超えないよう正確に計算しているため、bottomUI自体の領域には一切重ならず、
          pointer-events-noneも付与しているため、万一のsubpixelなズレがあっても
          入力欄・送信ボタン・↺・＋・⚙のクリック/タップ/フォーカスを妨げない。
          色は`var(--background)`を使うため、ライト/ダーク双方の背景色へ自動的に溶け込む
          （他パネル：SettingsPanel等と同じ変数を使用）。
          PCでは見た目を変えないため`sm:hidden`でスマホのみに限定する。
          会話本文・scrollAnchorRef・streamingText・main pb-12/gap-6・bottomUI・
          textarea・40×40pxボタン・keyboardVisibleロジックには一切変更なし。
        */}
        <div className="wa-fade-overlay sticky bottom-0 -mt-6 h-0 sm:hidden">
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 -bottom-12 h-6 bg-[var(--background)]"
          />
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 -bottom-6 h-[72px] bg-gradient-to-t from-[var(--background)] to-transparent"
          />
        </div>

      </main>

      {/*
        「入力欄（footer）」と「AI/保存先・↺＋⚙（bottom navigation）」を、視覚的にも
        構造的にも1つの下部UI（bottomUI）としてまとめる。
        以前はfooter自身のpb・bottom navigation自身のpt/pbという3つの独立した余白が
        「status→アイコン」「アイコン→画面下端」の間隔を分担していたため、片方だけ
        調整するともう片方との継ぎ目がズレて見える問題があった（詳細は前回の構造分析）。
        今回はそれらを、このラッパー1つが持つ`gap-*`（footer塊とbottom navigation塊の
        間隔）と`pb-*`（bottom navigationの下＝画面/キーボードとの間隔）の2つだけに
        集約し、値の出どころを一本化する。footer・bottom navigation自身はもう独自の
        pt/pbを持たない（下記それぞれの開始タグを参照）。
        keyboardVisible時はラッパーのpbだけを圧縮する（アイコン下の余白を詰める）。
        gap（status→アイコンの間隔）はkeyboardVisibleに関わらず常に一定にし、
        「上を詰めすぎない」という実機フィードバックを反映する。
        PCはsm:gap-7・sm:pb-4で、これまでの実測値（footer pb-6=24px + bottomNav pt-1=4px
        → 計28px＝gap-7と一致／bottomNav pb-4=16px→そのままpb-4）と完全に一致させており、
        PC側の見た目は一切変化しない。
        アイコンのタップ領域自体（各40×40px）・-my-3・入力欄の1〜4行仕様・
        visualViewportによるkeyboard detectionロジックは変更しない。
      */}
      <div
        className={`wa-bottom-ui flex flex-col gap-2 sm:gap-7 ${keyboardVisible ? "pb-0" : "pb-2"} sm:pb-4`}
      >
      {!showEntryScreen && (
      <footer className="wa-footer mx-auto w-full max-w-2xl px-5">
        {diaryDayChange && diaryDayChange.id === conversation.id && (() => {
          const md = (d: string) => `${Number(d.slice(5, 7))}月${Number(d.slice(8, 10))}日`;
          return (
            <div data-testid="diary-day-change" role="status" className="mb-2 flex flex-col gap-2 rounded-xl bg-amber-50/60 px-4 py-3 text-sm text-stone-700 dark:bg-amber-950/20 dark:text-stone-300">
              <p>日付が変わりました（午前4時）。{md(diaryDayChange.from)}の日記はここで締め切り、{md(diaryDayChange.to)}の日記として続けます。入力中の文章はそのまま残ります。</p>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleSwitchDiaryDay()}
                  disabled={busy || isVaultSwitching || crossTabStale}
                  className="shrink-0 rounded-full border border-stone-400/60 px-3 py-1 text-xs text-stone-700 transition hover:bg-stone-900/5 disabled:opacity-50 dark:border-stone-500/60 dark:text-stone-300 dark:hover:bg-white/5"
                >
                  {md(diaryDayChange.to)}の日記へ切り替える
                </button>
                <button
                  type="button"
                  onClick={() => setDiaryDayChange(null)}
                  className="shrink-0 rounded-full px-3 py-1 text-xs text-stone-500 transition hover:bg-stone-900/5 dark:text-stone-400 dark:hover:bg-white/5"
                >
                  閉じる
                </button>
              </div>
            </div>
          );
        })()}
        <div className="wa-input-box flex items-end gap-2 rounded-2xl border border-stone-300/70 bg-white/70 p-2 shadow-sm dark:border-stone-700/70 dark:bg-stone-900/60">
          {/*
            入力欄（textarea・自動リサイズ・↺/＋/送るボタン）はChatInputへ切り出して
            いる。理由・詳細はChatInpu本体のコメントを参照（iPad ChromeでBackspace
            長押しが連続削除にならない問題の調査を踏まえ、1文字ごとのsetStateで
            ChatScreen全体が再レンダリングされないようにするため）。
            key={inputResetKey}：ペルソナ切替・トップへ戻る際に「入力中の下書きを
            クリアする」という既存仕様を、ChatInputのローカルstateへ外部から
            触れずに実現するため、keyを変えてChatInputごと再マウントさせている。
            履歴・読み込むボタンは画面下部のナビゲーション（スマホ・PC共通）へ移した。
          */}
          <ChatInput
            key={inputResetKey}
            disabled={busy || isVaultSwitching || crossTabStale}
            placeholder={
              waTheme && !conversation.realtimeDiary
                ? "思っていることを、そのまま"
                : PERSONAS.find((p) => p.value === persona)?.placeholder ?? "話しかけてみてください"
            }
            diary={!!conversation.realtimeDiary}
            onSend={(text) => {
              // 書きかけの日記の対象日が過ぎていたら（午前4時を越えた）、送らずに切り替えを案内する。発言を勝手に別の日記へ移さない
              const open = latestConversationRef.current;
              const change = needsDiaryDayChange(open, new Date());
              if (change) { setDiaryDayChange({ id: open.id, ...change }); return false; }
              setDiaryDayChange(null);
              void handleSend(text);
            }}
          />
        </div>

        {/*
          入力欄→ステータス文言の間隔（mt-1）は、キーボード表示時も含めて常に一定にする。
          以前はkeyboardVisible時にmt-0まで詰めていたが、実機確認の結果「入力欄と
          ステータスが近すぎる」という不自然さが出たため、ここは圧縮対象から外す
          （余白を削るのは下記bottom navigationの下端側に限定する）。
        */}
        {/*
          「記憶に残しています…」「記憶に残しました。」は、以前dd7c62eで一度廃止し
          （『ここまでを記憶しました。』を「この会話を終える」時だけの別カードに一本化した
          ため）、その後常時無表示になっていた。今回、会話が裏で自動保存され続けている
          ことがユーザーから一切見えず、「本当に保存されているのか」が終了操作まで
          分からないという指摘を受け、Memory保存の進行状態を伝える控えめな文言として復活
          させる。表示先はcaptureStatusのみで、新しいstate・新しい判定は追加していない
          （captureStatus自体・Capture/保存処理・保存タイミングは一切変更していない。
          表示するかどうかを戻しただけ）。
          役割の違い：この行は「今、裏で保存処理が動いているか」を示す一時的なステータス
          （会話中、ターンのたびに一瞬だけ出ては消える）。一方「ここまでを記憶しました。」
          カードは「この会話を終える」を押した時だけ出る、今回のConversation全体の
          Memoryの一覧（summary込み）。前者は経過、後者は結果のまとめであり、役割は
          重複しない。
        */}
        {(() => {
          // Capture表示は対象の会話のものだけ出す。別の会話（裏で終わった会話等）の
          // 結果が今の画面に残り続けたり、成功した会話に失敗と出たりしないようにする。
          const visibleCaptureStatus =
            captureStatus.conversationId === conversation.id ? captureStatus.kind : "idle";
          return (
            <p
              className={`mt-1 h-4 text-xs transition-opacity sm:mt-2 ${
                visibleCaptureStatus === "error" || visibleCaptureStatus === "partial"
                  ? "text-red-600 dark:text-red-400"
                  : "text-stone-400 dark:text-stone-500"
              }`}
            >
              {visibleCaptureStatus === "saving" && "記憶しています…"}
              {visibleCaptureStatus === "saved" && "記憶しました。"}
              {visibleCaptureStatus === "partial" && "一部の記憶を保存できませんでした。会話は続けられます。"}
              {visibleCaptureStatus === "error" && "記憶の保存に失敗しました。"}
              {(visibleCaptureStatus === "error" || visibleCaptureStatus === "partial") &&
                conversation.status !== "captured" && (
                  <button
                    type="button"
                    onClick={() => void trackMemoryTask(runConversationBoundary(latestConversationRef.current, "interactive", false))}
                    disabled={isVaultSwitching || crossTabStale}
                    className="ml-2 underline decoration-red-300 underline-offset-4 transition hover:text-red-800 disabled:opacity-50 dark:decoration-red-800 dark:hover:text-red-200"
                  >
                    もう一度試す
                  </button>
                )}
            </p>
          );
        })()}
        {sendStatus !== "idle" && sendStatus !== "emptyReply" && sendStatus !== "interrupted" && sendStatus !== "noteInvalidated" && sendStatus !== "saveFailed" && sendStatus !== "endSaveFailed" && (
          <p className="mt-1 text-xs text-red-600 dark:text-red-400">
            {CHAT_SEND_ERROR_TEXT[sendStatus]}
          </p>
        )}
        {sendStatus === "emptyReply" && (
          <p className="mt-1 text-xs text-red-600 dark:text-red-400">
            AIから応答を受け取れませんでした。発言は残っています。
          </p>
        )}
        {sendStatus === "interrupted" && (
          <p className="mt-1 text-xs text-red-600 dark:text-red-400">
            応答が途中で止まりました。届いた部分は残しています。
          </p>
        )}
        {sendStatus === "noteInvalidated" && (
          <p className="mt-1 text-xs text-red-600 dark:text-red-400">
            応答の材料にしたメモが途中で変わったため、この応答は保存しませんでした。発言は残っています。もう一度試してください。
          </p>
        )}
        {sendStatus === "saveFailed" && (
          <p className="mt-1 text-xs text-red-600 dark:text-red-400">
            会話を端末に保存できませんでした。画面の内容は残っていますが、このままアプリを閉じると残らない場合があります。次の発言を送ると、まとめて保存を試み直します。
          </p>
        )}
        {sendStatus === "endSaveFailed" && (
          <p className="mt-1 text-xs text-red-600 dark:text-red-400">
            会話を終えるための保存ができませんでした。画面の内容は残っていますが、このままアプリを閉じると残らない場合があります。
            <button
              type="button"
              onClick={() => void handleEndConversation()}
              disabled={endingConversation || isVaultSwitching || crossTabStale}
              className="ml-2 underline decoration-red-300 underline-offset-4 transition hover:text-red-800 disabled:opacity-50 dark:decoration-red-800 dark:hover:text-red-200"
            >
              保存をもう一度試す
            </button>
          </p>
        )}
        {sendStatus !== "idle" && sendStatus !== "endSaveFailed" && !busy && !conversation.endedAt && retryableTurns(conversation.turns) && (
          <button
            type="button"
            onClick={handleRetryReply}
            disabled={isVaultSwitching || crossTabStale}
            className="mt-1 text-xs text-stone-500 underline decoration-stone-300 underline-offset-4 transition hover:text-stone-700 disabled:opacity-50 dark:text-stone-400 dark:decoration-stone-700 dark:hover:text-stone-200"
          >
            もう一度試す
          </button>
        )}
      </footer>
      )}

      {/*
        PC（sm以上）は現状どおり1行（現在使用するAI・保存先・設定を開く⚙）。
        スマホ（sm未満）はAI名・保存先の常時表示テキストを外し、アイコンのみの行にする
        （情報自体は⚙から開くSettingsPanelで確認できるため、会話画面下部の占有を減らす）。
        履歴・Importは入力欄から出した分をここへ移し、スマホでもタップ1つでアクセス
        できるようにする（handlerは footer 側と同じもの＝setHistoryOpen/setImportOpenを
        再利用するだけで、新しい処理・stateは追加しない）。
        pt/pbはもう持たない（footerとの間隔・画面下端との間隔は、この行を包む
        bottomUIラッパー側のgap/pbに一本化した。上のコメント参照）。
      */}
      {/*
        画面下部のナビゲーション（スマホ・PC共通で「履歴・＋（読み込む）・設定」の順）。
        スマホはアイコンのみ（タップ領域44px。上は従来どおり-mt-3で行を詰め、下は-mb-2で画面下端からはみ出さない）、PCはアイコン＋文字ラベル。以前PCでは履歴・＋が
        入力欄の中にあったが、スマホと同じ位置・順序に揃えた（機能は従来どおり：履歴＝これまでの記憶、
        ＋＝読み込む、設定）。flex-colの通常フロー内に置いているため、会話本文や入力欄には重ならない。
        PCのAI・保存先の表示は、ボタン行の下の1行にまとめた。
        UI修正（2026-12-02）：スマホでは先頭に「ホーム」を追加した（会話中のみ表示、
        入口画面では出さない）。従来スマホのホームは上部ヘッダーにあったが、親指の
        届く下部に置くという利用者の要望による。PCは従来どおりロゴ／ヘッダーの
        ホーム導線を使うため、sm以上では出さない。handlerはヘッダーと同じ
        handleGoToTop（新しい処理・stateは追加しない）。
        実機フィードバック（FB-2、ラウンド2）：スマホでは4つを均等に並べず、
        ホームだけを行の左端（absolute left-0）に離し、中央の3つ（履歴・＋・設定）
        は従来どおり中央寄せのグループとしてまとめる。行を relative w-full にし、
        ホームをフローから外すことで、中央グループの位置はホームの有無で動かない。
        PC（sm以上）はホームが sm:hidden のため見た目・配置は従来どおり。
      */}
      <nav aria-label="メインナビゲーション" className={`wa-nav ${showEntryScreen ? "wa-nav-home" : "wa-nav-sub"} mx-auto flex w-full max-w-2xl flex-col items-center px-5 text-xs text-stone-400 dark:text-stone-500`}>
        <div className="wa-nav-row relative -mt-3 -mb-2 flex w-full items-center justify-center gap-1.5 sm:my-0 sm:gap-3">
          {!showEntryScreen && (
            <button
              type="button"
              onClick={handleGoToTop}
              aria-label="ホームへ戻る"
              className="wa-hide absolute top-1/2 left-0 flex h-11 min-w-11 shrink-0 -translate-y-1/2 items-center justify-center gap-1.5 rounded-full text-stone-400 transition hover:bg-stone-900/5 hover:text-stone-600 dark:text-stone-500 dark:hover:bg-white/5 dark:hover:text-stone-300 sm:hidden"
            >
              <HomeIcon />
            </button>
          )}
          <button
            type="button"
            onClick={handleGoToTop}
            aria-label="ホームへ戻る"
            data-wa-active={showEntryScreen || undefined}
            className="wa-only wa-nav-item wa-nav-home-item"
          >
            <HomeIcon />
            <span className="wa-nav-label">ホーム</span>
          </button>
          <button
            type="button"
            onClick={() => setHistoryOpen(true)}
            aria-label="これまでの記憶を見る"
            className="wa-nav-item wa-nav-calendar-item flex h-11 min-w-11 shrink-0 items-center justify-center gap-1.5 rounded-full text-stone-400 transition hover:bg-stone-900/5 hover:text-stone-600 dark:text-stone-500 dark:hover:bg-white/5 dark:hover:text-stone-300 sm:h-10 sm:px-3"
          >
            <span className="wa-hide inline-flex"><HistoryIcon /></span>
            <svg aria-hidden="true" className="wa-only" viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><rect x="3.5" y="5" width="17" height="16" rx="2.5" /><path d="M3.5 10h17" /><path d="M8 3v4" /><path d="M16 3v4" /></svg>
            <span className="wa-hide hidden text-xs sm:inline">履歴</span><span className="wa-only wa-nav-label">カレンダー</span>
          </button>
          <button
            type="button"
            onClick={() => {
              // Vault境界の安全性：切替処理中はSource保存（Import）を新規に開始させない。
              if (isVaultSwitchingRef.current || crossTabStale) return;
              setImportOpen(true);
            }}
            aria-label="読み込む"
            className="wa-nav-item wa-import-button flex h-11 min-w-11 shrink-0 items-center justify-center gap-1.5 rounded-full text-stone-400 transition hover:bg-stone-900/5 hover:text-stone-600 dark:text-stone-500 dark:hover:bg-white/5 dark:hover:text-stone-300 sm:h-10 sm:px-3"
          >
            <span aria-hidden="true" className="wa-hide text-lg leading-none">＋</span><span aria-hidden="true" className="wa-only wa-import-plus">＋</span>
            <span className="wa-hide hidden text-xs sm:inline">読み込む</span><span className="wa-only wa-nav-label">取り込む</span>
          </button>
          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            aria-label="設定"
            className="wa-nav-item flex h-11 min-w-11 shrink-0 items-center justify-center gap-1.5 rounded-full text-stone-400 transition hover:bg-stone-900/5 hover:text-stone-600 dark:text-stone-500 dark:hover:bg-white/5 dark:hover:text-stone-300 sm:h-10 sm:px-3"
          >
            <span aria-hidden="true" className="wa-hide text-lg leading-none">⚙</span>
            {/* 設定は歯車の線画（オーナー2026-12-29：太陽のような形ではなく一般的な歯車。他アイコンと同じ21px・線1.5） */}
            <svg aria-hidden="true" className="wa-only wa-settings-gear" viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" /></svg>
            <span className="wa-nav-label hidden text-xs sm:inline">設定</span>
          </button>
          {!showEntryScreen && (
            <span aria-hidden="true" className="wa-only wa-subnav-title">{conversation.realtimeDiary ? "いまいま日記" : "話す"}</span>
          )}
          {!showEntryScreen && (
            <CircledBackButton
              onClick={handleGoToTop}
              testId="conversation-close"
              className="wa-sub-close absolute top-1/2 right-0 -translate-y-1/2"
            />
          )}
        </div>
        <p className="wa-nav-meta mt-1 hidden items-center gap-1.5 sm:flex">
          <span>{PROVIDER_LABEL[chatProvider]}</span>
          <span aria-hidden="true">・</span>
          <span>{vaultStatusLabel}</span>
        </p>
      </nav>
      </div>

      {settingsOpen && (
        <div className="fixed inset-0 z-40">
          <SettingsPanel
            chatProvider={chatProvider}
            keyStatusByProvider={keyStatusByProvider}
            vaultStatus={vaultStatus}
            vaultHandle={vaultHandle}
            vaultBackend={vaultBackend}
            vaultConnectFeedback={vaultConnectFeedback}
            restoreCandidate={restoreCandidate}
            restoreStatus={restoreStatus}
            onClose={() => {
              setSettingsOpen(false);
            }}
            onHome={goHomeFromPanels}
            onCalendar={() => setHistoryOpen(true)}
            onDeleteApiKey={(deleteTarget) => void handleDeleteApiKey(deleteTarget)}
            onOpenApiKeySetup={(provider) => setApiKeySetupProvider(provider)}
            onSelectChatProvider={handleSelectChatProvider}
            onConnectVault={() => void handleConnectVault()}
            onReauthorizeVault={() => void handleReauthorizeVault()}
            onRestoreFromVault={() => void handleRestoreFromVault()}
            vaultActionsDisabled={
              isVaultSwitching ||
              crossTabStale ||
              appOutdated ||
              vaultLightCheckStatus.kind === "classifying" ||
              vaultLightCheckStatus.kind === "applying"
            }
            appOutdated={appOutdated}
            deleteDataFeedback={deleteDataFeedback}
            onWipeAllData={handleWipeAllData}
            onAutoCaptureRetry={() => trackMemoryTask(autoCaptureRunnerRef.current(true))}
            vaultLightCheckStatus={vaultLightCheckStatus}
            onConfirmVaultLightCheck={() => void handleConfirmVaultLightCheck()}
            onApplyVaultLightCheck={() => void handleApplyVaultLightCheck()}
            onRetryVaultLightCheck={() => handleRetryVaultLightCheck()}
            legacyCleanupStatus={legacyCleanupStatus}
            onRunLegacyCleanupDryRun={() => void handleRunLegacyCleanupDryRun()}
            onExecuteLegacyCleanup={() => void handleExecuteLegacyCleanup()}
            vaultStatusView={vaultStatusView}
            vaultStatusCheck={vaultStatusCheck}
            onCheckVaultStatus={() => void handleCheckVaultStatus()}
            onUpdateVaultStatus={() => void handleUpdateVaultStatus()}
            onCleanupVaultStatus={() => void handleCleanupVaultStatus()}
            orphanStatus={orphanStatus}
            onRunOrphanDryRun={() => void handleRunOrphanDryRun()}
            onExecuteOrphanCleanup={() => void handleExecuteOrphanCleanup()}
            recoveryStatus={recoveryStatus}
            onRunRecoveryDryRun={() => {
              // ユーザーが明示的に「確認する」を押した場合は、前回の「整理しました」表示を消す
              // （`handleRunLegacyHeldCleanup`内部からの自動再診断ではこれを呼ばないため、
              // 完了直後のメッセージはそのまま見える）。
              setLegacyHeldCleanupStatus({ kind: "idle" });
              void handleRunRecoveryDryRun();
            }}
            onExecuteRecoveryApply={() => void handleExecuteRecoveryApply()}
            recoveryUserView={deriveRecoveryUserView(recoveryStatus, consistencyReport, { detectionFailed: recoveryDetectionFailed, checking: recoveryChecking })}
            onUserRepair={() => void handleUserRepair()}
            conflictRefs={conflictRefsOf(consistencyReport)}
            activeConversationId={conversation.id}
            onResolveConflict={resolveConflictAndShow}
            onOpenVaultManagement={() => setVaultManagementOpen(true)}
            conflictResult={conflictResult}
            autoRepairOutcome={autoRepairOutcome}
            autoRepairOutcomeAt={autoRepairOutcomeAt}
            vaultStatusCheckedAt={vaultStatusCheckedAt}
            onRecheckRecovery={handleRecheckRecovery}
            recoveryRecheckQueued={recoveryRecheckQueued}
            onAttentionFileDeleted={handleAttentionFileDeleted}
            legacyHeldCleanupStatus={legacyHeldCleanupStatus}
            onRunLegacyHeldCleanup={() => void handleRunLegacyHeldCleanup()}
            vaultHoldReasons={vaultHoldReasons}
          />
        </div>
      )}

      {vaultManagementOpen && vaultHandle && (
        <div className="fixed inset-0 z-50">
          <VaultManagementPanel
            onClose={() => setVaultManagementOpen(false)}
            onHome={goHomeFromPanels}
            onCalendar={() => setHistoryOpen(true)}
            vaultStatus={vaultStatus}
            vaultHandle={vaultHandle}
            vaultBackend={vaultBackend}
            vaultActionsDisabled={
              isVaultSwitching ||
              crossTabStale ||
              appOutdated ||
              vaultLightCheckStatus.kind === "classifying" ||
              vaultLightCheckStatus.kind === "applying"
            }
            vaultRestoreStatus={vaultRestoreStatus}
            onRunVaultRestoreDryRun={() => void handleRunVaultRestoreDryRun()}
            onExecuteVaultRestore={() => void handleExecuteVaultRestore()}
            localOnlyStatus={localOnlyStatus}
            onRunLocalOnlyDryRun={() => void handleRunLocalOnlyDryRun()}
            onToggleLocalOnlyExcluded={(key) => handleToggleLocalOnlyExcluded(key)}
            onExecuteAppendLocal={() => void handleExecuteAppendLocal()}
            autoRepairOutcome={autoRepairOutcome}
            conflictResult={conflictResult}
          />
        </div>
      )}

      {importOpen && (
        <div className="fixed inset-0 z-40">
          <ImportPanel
            vaultHandle={vaultHandle}
            onClose={() => setImportOpen(false)}
            onHome={goHomeFromPanels}
            disabled={isVaultSwitching || crossTabStale}
            trackTask={trackMemoryTask}
          />
        </div>
      )}

      {historyOpen && (
        <div className={`fixed inset-0 ${noteOpen && !historyOverNote ? "z-40" : "z-[60]"}`}>
          <HistoryPanel
            vaultHandle={vaultHandle}
            initialMemoryId={historyInitialMemoryId}
            refreshToken={historyRefreshToken}
            noteReloadToken={historyNoteReloadToken}
            sessionCapturedMemories={sessionCapturedMemories}
            onRetryReflection={(conversationId) => handleRetryReflection(conversationId)}
            onConversationDeleted={handleHistoryConversationDeleted}
            onOpenNote={(noteId) => {
              // 履歴を閉じずに書き留めるを上に重ねる（オーナー観測2026-12-20：
              // 編集のたびに履歴が初期状態へ戻ると、その次、その次と見ていけない）。
              // 閉じれば月・選択日・検索・スクロール位置・開いていたメモ詳細が残る。
              setNoteInitialId(noteId);
              setHistoryOverNote(false);
              setNoteOpen(true);
            }}
            provider={chatProvider}
            onTrackMemoryTask={trackMemoryTask}
            onNoteMemoriesCaptured={(memories) => {
              if (vaultHandle && vaultStatus === "connected" && !isVaultSwitchingRef.current && !crossTabStale) {
                flushPendingToVaultInBackground(vaultHandle);
              } else if ((vaultStatus === "not-connected" || vaultStatus === "unsupported") && !isVaultSwitchingRef.current && !crossTabStale) {
                void runNoteCleanup({ kind: "none" }).catch(() => {});
              }
              enqueueRevisitPromptGeneration(memories, { provider: chatProvider });
              connectConversationBoundary(Promise.resolve(memories), "interactive", { provider: chatProvider });
            }}
            onRequestVaultFlush={() => {
              if (vaultHandle && vaultStatus === "connected" && !isVaultSwitchingRef.current && !crossTabStale) {
                flushPendingToVaultInBackground(vaultHandle);
              }
            }}
            onClose={() => {
              setHistoryOpen(false);
              setHistoryOverNote(false);
              setHistoryInitialMemoryId(undefined);
            }}
            onHome={goHomeFromPanels}
          />
        </div>
      )}

      {noteOpen && (
        <div className={`fixed inset-0 ${historyOpen && !historyOverNote ? "z-[70]" : "z-40"}`}>
          <NotePanel
            initialNoteId={noteInitialId}
            onClose={() => {
              setNoteOpen(false);
              setNoteInitialId(undefined);
              // 履歴の上から戻る場合は、編集結果でメモ詳細・一覧を読み直す
              if (historyOpen) setHistoryNoteReloadToken((token) => token + 1);
            }}
            onHome={goHomeFromPanels}
            onCalendar={() => {
              setHistoryOverNote(true);
              setHistoryOpen(true);
            }}
            calendarUnderneath={historyOpen && !historyOverNote}
            saveBlocked={isVaultSwitching ? "switching" : crossTabStale ? "stale" : null}
            aiLabel={PROVIDER_LABEL[chatProvider]}
            provider={chatProvider}
            onNoteMemoriesCaptured={(memories) => {
              if (vaultHandle && vaultStatus === "connected" && !isVaultSwitchingRef.current && !crossTabStale) {
                flushPendingToVaultInBackground(vaultHandle);
              } else if ((vaultStatus === "not-connected" || vaultStatus === "unsupported") && !isVaultSwitchingRef.current && !crossTabStale) {
                // 保存先が無い場合はローカル掃除のみ（tombstone保持、後日接続で収束）
                void runNoteCleanup({ kind: "none" }).catch(() => {});
              }
              enqueueRevisitPromptGeneration(memories, { provider: chatProvider });
              connectConversationBoundary(Promise.resolve(memories), "interactive", { provider: chatProvider });
            }}
            onTrackMemoryTask={trackMemoryTask}
            onRequestVaultFlush={() => {
              if (vaultHandle && vaultStatus === "connected" && !isVaultSwitchingRef.current && !crossTabStale) {
                flushPendingToVaultInBackground(vaultHandle);
              }
            }}
          />
        </div>
      )}

      {apiKeySetupProvider && (
        <div className="fixed inset-0 z-50">
          <ApiKeySetup
            provider={apiKeySetupProvider}
            onClose={() => setApiKeySetupProvider(null)}
            onHome={goHomeFromPanels}
            onCalendar={() => setHistoryOpen(true)}
            onSaved={(savedProvider) => {
              setApiKeySetupProvider(null);
              refreshKeyStatus();
              handleSelectChatProvider(savedProvider);
            }}
          />
        </div>
      )}

      {homeMenuOpen && (
        <div className="fixed inset-0 z-50">
          <HomeMenuPanel
            onClose={() => {
              setHomeMenuOpen(false);
              void refreshHomePreference(false).catch(() => undefined);
            }}
            onHome={goHomeFromPanels}
            onOpenCalendar={() => setHistoryOpen(true)}
          />
        </div>
      )}

      {aboutOpen && (
        <div className="fixed inset-0 z-50">
          <AboutPanel onClose={() => setAboutOpen(false)} onHome={goHomeFromPanels} onCalendar={() => setHistoryOpen(true)} />
        </div>
      )}
      <DebugTimingPanel />
      <ConversationDebugPanel />
    </div>
  );
}

/** wa試行テーマのホーム左上の日付（表示のみ）。 */
function waHomeDateLabel(): string {
  const now = new Date();
  const weekday = ["日", "月", "火", "水", "木", "金", "土"][now.getDay()];
  return `${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日（${weekday}）`;
}

/**
 * 起動時（アプリを新しく開いた／リロードした直後）にだけ表示する「つむぎの木」画面。
 * ChatScreen.tsxのshowLaunchTreeがtrueの間だけ、通常の画面（どう話す？／会話画面）の
 * 代わりにこれが描画される（ChatScreen側の早期returnで差し替える。ChatScreen.tsx
 * のコメント参照）。
 *
 * 添付デザインの成長段階画像＋tsumugiロゴだけで構成する。「どう話す？」ボタン・
 * Memory件数や成長段階等の数値情報は一切表示しない（ダッシュボード化しない、という
 * つむぎの木の設計方針をここでも踏襲する）。
 *
 * アイコンから開く既存のTreePanel（src/components/TreePanel.tsx）とは別の、
 * 起動導線専用の最小コンポーネント。TreePanel自体は変更していない
 * （見出し・閉じるボタン・静かな一文を持つ、独立した画面として維持）。
 *
 * 進める操作は当初ロゴタップのみだったが、初回に押す場所が分からないため
 * 画面全体のタップで進める形へ変更した（オーナー決定 2026-12-20）。
 * 「Tsumugiについて」リンクだけは伝播を止め、リンクとして機能し続ける。
 *
 * 画像アセット（public/tree/配下、public/tree/leaves/配下）はこの実装時点ではまだ
 * リポジトリに存在しないため、読み込みに失敗した場合（onError）はそれぞれ静かに
 * 諦める（ベース画像が失敗すればロゴだけの表示、葉1枚が失敗すればその葉だけを
 * 表示しない。壊れた画像アイコンは見せない。TreePanel.tsxと同じ方針）。
 *
 * 段階内リーフ成長（Beta、stage 01〜03のみ）：ベース画像はそのまま使い、その上へ
 * @/lib/treeのLEAF_ANCHORS_BY_STAGE（段階ごとに独立した固定%座標）に従って、
 * Memoryの蓄積に応じた枚数だけ葉を重ねる。位置・見た目（回転/拡縮/反転）は全て
 * 事前に決めた固定値で、実行時のランダム要素は無い。表示対象の葉は、この画面が
 * マウントされた直後に一度だけ、opacity＋ごくわずかなscaleで静かにfade-inする
 * （新しく増えた葉だけを区別してアニメーションさせる、という機構は今回のスコープ外。
 * この画面自体が起動のたびに一度だけ現れる「今日の木を見る」場であるため、
 * 表示対象全体が揃って静かに現れる形にとどめている）。
 */
function LaunchTreeScreen({
  signals,
  onProceed,
  onAbout,
}: {
  signals: TreeSignals | null;
  onProceed: () => void;
  onAbout: () => void;
}) {
  const [imageFailed, setImageFailed] = useState(false);
  const [failedLeafSprites, setFailedLeafSprites] = useState<Set<string>>(new Set());
  const [leavesVisible, setLeavesVisible] = useState(false);

  const stage = signals ? computeTreeStage(signals) : null;
  // Android Vault問題（History Index未バックフィル）：既存Vaultにはhistory-meta.jsonを
  // バックフィルしない方針（過去データのfull scanは行わない）のため、History Index未生成の
  // 既存Vaultでは`readHistoryMeta`がtotalMemories: 0を返し、stageが常に0になる。
  // Stage 0は元々「画像を出さない」設計だったが、つむぎの木はトップ画面の主要UIのため、
  // 実際にはMemoryがあるはずの既存ユーザーでも木そのものが消えて見えるのは避けたい。
  // Stage 0でもStage 01の画像を表示の下限として使う（stage自体・しきい値・
  // computeTreeStageは変更しない。葉の枚数はmemoryCount:0のままcomputeLeafProgressへ
  // 渡るため、Stage 01の画像に葉0枚＝「芽生えたばかり」の見た目になるだけで、実際の
  // 進捗計算には影響しない）。
  const imagePath = stage !== null ? TREE_STAGE_IMAGE_PATH[stage === 0 ? 1 : stage] : null;
  const leafStage = stage === 1 || stage === 2 || stage === 3 ? stage : null;
  const leafCount = signals && leafStage !== null ? computeLeafProgress(signals, leafStage) : 0;
  const leafAnchors = leafStage !== null ? LEAF_ANCHORS_BY_STAGE[leafStage].slice(0, leafCount) : [];
  // Stage 01・02の追加葉は常にモノトーン、Stage 03だけがStage内の進捗に応じて
  // ゆっくり色づく（0＝モノトーン〜1＝葉素材本来のフルカラー）。新しい画像は作らず、
  // 既存のleaf-a〜dへCSS filterのgrayscaleをかけるだけで表現する（下記style参照）。
  const leafColorProgress = signals && leafStage !== null ? computeLeafColorProgress(signals, leafStage) : 0;
  const leafGrayscalePercent = Math.round((1 - leafColorProgress) * 100);

  // 表示対象の葉が確定した直後、次の描画フレームでopacityを1へ切り替えることで
  // CSS transitionを発火させる（マウント直後にいきなり不透明で出現しないようにする）。
  useEffect(() => {
    if (leafCount === 0) return;
    const id = requestAnimationFrame(() => setLeavesVisible(true));
    return () => cancelAnimationFrame(id);
  }, [leafCount]);

  return (
    // 初回体験の最小改善（オーナー決定 2026-12-20）：ロゴを押すことが分からないため、
    // 画面全体のタップで進める。「Tsumugiについて」リンクは伝播を止めてリンクとして
    // 機能し続ける。キーボード操作は従来どおりロゴボタン（フォーカスしてEnter）で進める。
    <div
      onClick={onProceed}
      className="wa-launch flex h-dvh w-full cursor-pointer flex-col items-center justify-center gap-10 bg-[var(--background)] px-6 text-[var(--foreground)]"
    >
      <p aria-hidden="true" className="wa-only wa-launch-kana">つ む ぎ</p>
      <p className="wa-only wa-launch-name wa-logo" aria-label="tsumugi"><span aria-hidden="true">tsumug<span className="wa-logo-i">ı<svg className="wa-logo-dot" viewBox="0 0 100 100" aria-hidden="true"><path d="M20 80 C20 40 45 15 85 15 C85 55 60 80 20 80 Z" fill="#2e7d32" /></svg></span></span></p>
      {imagePath && !imageFailed && (
        /*
          6段階の画像は「同じ一本の木」に見える必要があるため、実際の画像ファイルの
          縦横比に関わらず、常に同じ大きさ・同じ位置の箱の中に収める（aspect-[1205/1054]＋
          object-contain）。画像側の余白・トリミングだけで木の見た目の大きさが
          段階ごとにばらつくと、「育っている」という連続性が壊れるため。
          aspect-[1205/1054]は、納品された6段階PNG（stage-01〜06、全て1205×1054px）の
          実際の縦横比そのもの。正方形（aspect-square）ではなく画像の実比率に箱を
          合わせることで、object-containが余白（レターボックス）を作らず画像を
          箱いっぱいに描画する。これにより、下記の葉のxPercent/yPercentが
          「箱を基準にした%」と「画像そのものを基準にした%」の両方を同時に満たし、
          ズレが生じない（正方形の箱だと、画像側に上下の余白ができ、葉の位置が
          実際の枝からズレて見える）。
          relativeは、葉の%座標がこの箱を基準に配置されるようにするため（下記）。
          max-h-[50dvh]は、横幅の狭い低い画面（横向きスマホ等）でロゴが画面外に
          押し出されないための保険（通常の縦持ちスマホ/PCでは効かない）。
        */
        <div className="wa-launch-tree relative aspect-[1205/1054] w-full max-w-xs max-h-[50dvh]">
          <img
            src={imagePath}
            alt=""
            className="h-full w-full object-contain"
            onError={() => setImageFailed(true)}
          />
          {leafAnchors.map((anchor, index) => {
            const spritePath = LEAF_SPRITE_PATH[anchor.spriteId];
            if (!spritePath || failedLeafSprites.has(anchor.spriteId)) return null;
            const restingScale = anchor.scale ?? 1;
            const transformParts = [
              "translate(-50%, -50%)",
              anchor.flip ? "scaleX(-1)" : "",
              anchor.rotateDeg ? `rotate(${anchor.rotateDeg}deg)` : "",
              `scale(${leavesVisible ? restingScale : restingScale * 0.85})`,
            ].filter(Boolean);
            return (
              <img
                key={`${anchor.spriteId}-${index}`}
                src={spritePath}
                alt=""
                onError={() =>
                  setFailedLeafSprites((prev) => {
                    const next = new Set(prev);
                    next.add(anchor.spriteId);
                    return next;
                  })
                }
                className="absolute w-[14%] max-w-[42px]"
                style={{
                  left: `${anchor.xPercent}%`,
                  top: `${anchor.yPercent}%`,
                  transform: transformParts.join(" "),
                  opacity: leavesVisible ? 1 : 0,
                  filter: `grayscale(${leafGrayscalePercent}%)`,
                  transition: "opacity 0.75s ease-out, transform 0.75s ease-out, filter 0.75s ease-out",
                }}
              />
            );
          })}
        </div>
      )}
      <div className="wa-launch-foot flex flex-col items-center gap-3">
        <p aria-hidden="true" className="wa-only wa-launch-tagline">もう一人の自分と、話せる。</p>
        <button type="button" onClick={onProceed} aria-label="tsumugiを開く" className="wa-launch-logo w-[min(220px,60%)] rounded-lg">
          <img src="/logo.svg" alt="Tsumugi" className="h-auto w-full dark:invert" />
        </button>
        {/* できること要約への入口（オーナー提案 2026-12-18）：木とロゴの下に静かなリンク。
            ハンバーガーは項目が説明1つだけでは過剰なため採らない。
            スマホではロゴ直下だと近すぎるため、少し下へ離す（オーナー指摘 2026-12-19）。
            下部ナビとは競合しない範囲の余白にとどめる。 */}
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            onAbout();
          }}
          data-testid="about-open-launch"
          className="wa-launch-about mt-14 text-xs text-stone-400 underline decoration-stone-300 underline-offset-4 transition hover:text-stone-600 dark:text-stone-500 dark:decoration-stone-700 dark:hover:text-stone-300 sm:mt-2"
        >
          Tsumugiについて
        </button>
        <button type="button" onClick={onProceed} className="wa-only wa-launch-tap">タップして始める</button>
      </div>
    </div>
  );
}

/**
 * メインチャットの入力欄（textarea + 履歴/Import/送るボタン）を、ChatScreen本体から
 * 切り出した子コンポーネント。
 *
 * 経緯：iPad Chrome（実質WebKit）実機で「Backspaceを押しっぱなしにしても連続削除に
 * ならない」という不具合が報告された。調査の結果、以前は`input`（入力中のテキスト）が
 * ChatScreen本体のuseStateだったため、1文字ごとの`setInput()`のたびにChatScreen
 * コンポーネント全体（会話ターン一覧のmapを含む巨大なJSXツリー全体の差分計算・
 * 他の多数のuseEffect等）が再レンダリングされる構造になっていた。PC Chrome・
 * Android Chromeでは体感できるほどの遅延にならないが、iPad上のWebKit
 * （JavaScriptCore）はこの種の頻繁な再レンダリングに弱く、OSのキーリピート間隔に
 * 再レンダリングが追いつかないと、ネイティブ側のBackspace長押し連続削除そのものが
 * 途中で止まってしまう（＝2文字目以降のinputイベントに対する反映が間に合わず、
 * ブラウザ側が「反応がない」と判断してリピートを継続しない）と考えられる。
 *
 * 対策として、入力中のテキスト自体をこのChatInputコンポーネントの中だけで完結する
 * ローカルstateにした。1文字ごとのsetStateはChatInput自身だけを再レンダリングし、
 * ChatScreen本体（会話ターン一覧等）は一切再レンダリングされなくなる。
 *
 * ChatScreen側が知る必要があるのは「送信された最終的なテキスト」だけなので、
 * 送信は`onSend(text: string)`というコールバックで親へ通知する（親のhandleSend()は
 * 既存のoverrideText引数をそのまま使えるため、ロジック自体は変更していない）。
 * 送信後はこのコンポーネント自身がローカルstateを空文字へ戻す。
 *
 * 「ペルソナ切替・トップへ戻る際に入力中の下書きをクリアする」という既存仕様は、
 * 親（ChatScreen）がこのコンポーネントに渡す`key`を変えることで実現する
 * （keyが変わるとReactはこのコンポーネントを丸ごと再マウントし、ローカルstateは
 * 初期値の空文字に戻る。ChatScreen側からローカルstateへ直接触る手段は持たせない）。
 * 履歴は会話の上に重ねて表示するだけでこのコンポーネントを外さないため、履歴を見て戻っても下書きは残る。
 *
 * 履歴・Import（＋）ボタンは、スマホ・PCで位置と順序を揃えるため画面下部のナビゲーションへ移した。
 *
 * textareaのauto-resize処理（iPad向け強制リフロー削減の最適化を含む）は、
 * 元のChatScreen側のuseEffectから処理内容を変更せずそのまま移設している。
 * min-h-10/max-h-24/sm:min-h-24/sm:max-h-64/text-base sm:text-sm等の見た目の仕様、
 * rows={1}、Enterで送信しない（IME変換確定のEnterで誤送信しない）という既存仕様も
 * 一切変更していない。
 */
function ChatInput({
  disabled,
  placeholder,
  onSend,
  diary = false,
}: {
  disabled: boolean;
  placeholder: string;
  diary?: boolean;
  /** falseを返したら送らなかった：入力中の文章を消さない（リアルタイム日記の日付の切り替えの案内など） */
  onSend: (text: string) => boolean | void;
}) {
  const [value, setValue] = useState("");
  // wa試行テーマ以外では日記でも送信ボタンの名前は表示どおり「送る」のままにする
  diary = diary && typeof document !== "undefined" && document.documentElement.dataset.theme === "wa";
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const currentHeightPx = el.style.height ? parseFloat(el.style.height) : el.clientHeight;
    if (el.scrollHeight > currentHeightPx) {
      const next = `${el.scrollHeight}px`;
      if (el.style.height !== next) el.style.height = next;
      return;
    }
    el.style.height = "auto";
    const next = `${el.scrollHeight}px`;
    if (el.style.height !== next) el.style.height = next;
  }, [value]);

  function handleSendClick() {
    const text = value.trim();
    if (!text || disabled) return;
    if (onSend(text) === false) return;
    setValue("");
  }

  return (
    <>
      {/*
        Enterは常に改行（送信しない）。「送る」ボタンのみが送信手段（過去からの
        問いかけ用textareaと統一）。日本語IME変換確定のEnterで誤送信される問題を
        避けるため、Enterへの特別な処理自体を持たせない。
      */}
      <textarea
        ref={textareaRef}
        rows={1}
        value={value}
        onChange={(event) => setValue(event.target.value)}
        placeholder={placeholder}
        disabled={disabled}
        className="wa-chat-textarea min-h-10 max-h-24 flex-1 resize-none overflow-y-auto bg-transparent px-2 py-2 text-base outline-none placeholder:text-stone-400 disabled:opacity-60 sm:min-h-24 sm:max-h-64 sm:text-sm"
      />
      <button
        onClick={handleSendClick}
        disabled={disabled || !value.trim()}
        aria-label={diary ? "残す" : "送る"}
        className={`wa-send-button shrink-0 rounded-xl bg-stone-800 px-4 py-2 text-sm text-stone-50 transition disabled:opacity-40 dark:bg-stone-200 dark:text-stone-900 ${diary ? "wa-send-diary" : ""}`}
      >
        <span className="wa-hide">送る</span>
        <span aria-hidden="true" className="wa-only">{diary ? "残す" : "↑"}</span>
      </button>
    </>
  );
}

/** 履歴アイコン：時計＋反時計回りの矢印（リロードの「↻」と見分けやすい形） */
function HistoryIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3.5 12a8.5 8.5 0 1 0 2.6-6.1L3.5 8.5" />
      <path d="M3.5 3.5v5h5" />
      <path d="M12 7.5V12l3 2" />
    </svg>
  );
}

function HomeIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3.5 11 12 4l8.5 7" />
      <path d="M5.5 9.5V20h4.5v-5.5h4V20h4.5V9.5" />
    </svg>
  );
}

function TurnBubble({ turn, superseded }: { turn: ConversationTurn; superseded?: boolean }) {
  if (turn.interrupted) return <InterruptedTurn content={turn.content} superseded={!!superseded} />;
  if (turn.role === "user") {
    return (
      <div className="flex justify-end">
        <div className="wa-bubble wa-bubble-user max-w-[80%] whitespace-pre-wrap break-words rounded-2xl bg-stone-800 px-4 py-2 text-sm text-stone-50 dark:bg-stone-200 dark:text-stone-900">
          {turn.content}
        </div>
      </div>
    );
  }
  // Inline citation links in the reply body already carry the sources, so
  // the end-of-turn source list is shown only when the body has no citation
  // link but search citations exist (owner decision 2026-12-15).
  const citations = shouldShowSearchCitationList(turn.content, turn.webSearchActivity);
  return (
    <div className="wa-bubble wa-bubble-ai max-w-[85%] whitespace-pre-wrap text-sm leading-relaxed text-stone-700 dark:text-stone-300">
      <ReplyText content={turn.content} />
      {citations && (
        <div className="mt-2 text-xs leading-relaxed text-stone-500 dark:text-stone-400">
          <div>{SEARCH_CITATIONS_LABEL}</div>
          <ul className="list-none">
            {citations.map((citation, index) => (
              <li key={index}>
                <a
                  href={citation.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-blue-700 underline decoration-blue-300 underline-offset-2 [overflow-wrap:anywhere] hover:decoration-current dark:text-blue-400 dark:decoration-blue-600"
                >
                  {citation.title ?? citation.url}
                </a>
              </li>
            ))}
          </ul>
        </div>
      )}
      {turn.recordDraft && recordDraftBodyMatches(turn.recordDraft, turn.content) ? (
        <RecordDraftDetails draft={turn.recordDraft} />
      ) : turn.recordDraft || turn.recordProvenanceMissing ? (
        <RecordProvenanceMissingDetails />
      ) : !turn.recordDraft && missingProvenanceNoteForTurn(turn) ? (
        <div className="mt-1 text-xs text-stone-400 dark:text-stone-500">{missingProvenanceNoteForTurn(turn)}</div>
      ) : null}
    </div>
  );
}
