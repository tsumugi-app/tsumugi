/**
 * 自動評価基盤 E1：会話の画面が /api/chat へ送る「過去の文脈」を組み立てる処理（ChatScreen.tsx から、そのまま切り出したもの）。
 *
 * - 会話の画面（ChatScreen）と、自動評価（テスト）の両方が、この同じ関数を呼ぶ。
 * - 処理の内容・順序・件数・失敗時の扱いは、切り出す前の ChatScreen と同じ（chatContextAssembly.test.ts が、切り出す前の処理の写しと比べる）。
 * - 端末の保存領域（IndexedDB・Vault・合成のキャッシュ）を読む部分と、試験設定の判定は、引数（sources・flags）で渡す。
 *   会話の画面は実際のものを渡す（chatContextSources.ts）。テストは固定した架空のデータを渡す。呼ぶ順序と回数は切り出す前と同じ。
 * - 現在時刻は now で渡す（直前の会話の判定に使う）。Retrieval の新しさの計算・合成の仮説の有効期限など、
 *   この関数の外のモジュールが自分で読む時刻は、ここでは固定しない（テストは Date を固定して揃える）。
 * - AI は呼ばない。保存もしない（合成の仮説を見せた記録だけは、切り出す前と同じ位置で sources.recordSynthesisShown を呼ぶ）。
 */
import { asksAboutReflection, excludeReflectionsCoveredByOwnRecords, finalizeCorrectionInvariants, isReflectiveQuery, REFLECTIVE_LIMIT, REFLECTIVE_MAX_LINKED_ADDITIONS, resolveTurnPerson, turnPersonEligibility, type RetrieveRelevantMemoriesOptions } from "./retrieval";
import { isRecordRequestTurn } from "./correction";
import { personNameKey } from "./personKey";
import { buildRecentConversationPayload, type RecentConversationPayload } from "./recentConversation";
import { buildTopicContinuityPayload, type TopicContinuityCandidate } from "./topicContinuity";
import { computeProfileFacts, explainProfileSelection, selectProfileContext, type ProfileContext, type ProfileFactExplanation } from "./profile";
import { categoryCurrentEndings, detectRefusalNotice, filterClaimsWithWillPlan, prepareWillApplication, type ProfileWillRecord, type RefusalNotice } from "./profileWill";
import {
  explicitSearchMemoryBlocked,
  filterHistoryTurnsForDelivery,
  finalCheckBroadRecall,
  finalCheckRecentNotes,
  recentNoteContentBlocked,
  finalCheckExplicitSearch,
  finalCheckMemoryAnalytics,
  finalCheckRecentConversation,
  finalCheckPersonContexts,
  finalCheckPersonViews,
  finalCheckRetrievedMemories,
  finalCheckSynthesisContexts,
  finalCheckTopicContinuity,
  finalCheckTopicTimelines,
  memoryPoolDeliveryView,
  prepareDeliveryWillPlan,
  provisionalWillRecordsFromTurns,
  textContainsBlockedClaim,
  topicTextBlocked,
  willReadStateIsFailClosed,
  type WillReadState,
} from "./willDelivery";
import { computePersonViews, PERSON_VIEW_CONTEXT_LIMIT, type PersonView } from "./person";
import { computeTopicTimelines, TOPIC_TIMELINE_BUDGET, type TopicTimeline } from "./topicEvent";
import { buildExplicitSearchContext, type ExplicitSearchContext } from "./memorySearch";
import { buildMemoryAnalyticsContext, type MemoryAnalyticsContext } from "./memoryAnalytics";
import { buildBroadRecallContext, type BroadRecallContext } from "./broadRecall";
import { buildRecentNotesContext, detectExplicitNoteMention, type RecentNotesContext } from "./recentNotes";
import { buildScheduleContext, type ScheduleContext, type ScheduleDismissal } from "./schedule";
import { getJstTodayDateString } from "./jstDate";
import { jstDateOf } from "./dateModel";
import { resolveHomePersonalQuestion } from "./homePersonalQuestion";
import type { NoteOverlayState } from "./noteInvalidation";
import { safeSelectTimelineForTurn, type SynthesisThemeContext } from "./memorySynthesis";
import { selectPersonContextsForTurn, withoutCoveredPersonViews, type PersonContext } from "./personContext";
import { StaleVaultTabError } from "./vaultWorldLock";
import { applyRecordWillFinalCheck, type RecordDraft } from "./recordDraft";
import type { ReflectionTrace } from "./chatContextProvenance";
import {
  activeRules,
  continuingRuleFromTurns,
  detectPreferenceRuleCandidate,
  isReferentialRuleizeRequest,
  preferenceRuleAlreadyLine,
  preferenceRuleCapLine,
  preferenceRuleCreatedLine,
  preferenceRuleUnresolvedLine,
  preferenceRuleDeliveryLine,
  ruleBlockedByWill,
  selectSceneRule,
  preferenceRuleWouldExceedCap,
  preferenceRuleReplacementTargets,
  preferenceRuleSimilarRules,
  preferenceRuleConfirmationLine,
  preferenceRuleConfirmationChoices,
  preferenceRuleCancelledLine,
  preferenceRuleDisplayTitle,
  resolvePreferenceRuleChoice,
  type PreferenceRulePresentedConfirmation,
  type PreferenceRuleCandidate,
  type PreferenceRulesState,
} from "./preferenceRules";
import { buildRuleHistoryContext, type RuleHistoryContext } from "./ruleHistory";
import { runMaterialSelectionShadow, selectMaterialForDelivery, type MaterialCandidate, type MaterialSelectionDiagnostic } from "./materialSelection";
import type { Conversation, ConversationTurn, MemoryObject, Persona, RetrievedMemory, Source } from "./types";

/** 端末の保存領域を読む部分（会話の画面は chatContextSources.ts の実物、テストは架空のデータ） */
export interface ChatContextSources {
  /** 記憶の検索（会話の画面は retrieveRelevantMemories：ロックを取ってから検索する） */
  retrieve(text: string, options: RetrieveRelevantMemoriesOptions): Promise<RetrievedMemory[]>;
  /** 本人が確定した同じ人物の名前の組（Memory Graph が ON のときだけ呼ぶ） */
  loadConfirmedAliasLists(): Promise<string[][]>;
  /** すべての会話（ロックを取って読む） */
  loadConversations(): Promise<Conversation[]>;
  /** すべての Memory（ロックを取って読む） */
  loadMemories(): Promise<MemoryObject[]>;
  /** Memory Synthesis が ON のときの経緯と仮説（synthesisChat.ts の synthesisContextForTurn） */
  synthesisContextForTurn(memories: MemoryObject[], turn: { userText: string; retrievedMemoryIds: string[] }): Promise<{ contexts: SynthesisThemeContext[]; shownIds: string[] }>;
  /** 仮説を見せた記録（synthesisChat.ts の recordSynthesisShown） */
  recordSynthesisShown(hypothesisIds: string[], conversationId: string): void;
  /** 本人の意思の記録（Personal Profile の利用拒否・撤回）。任意：無い場合は前提の濾過をしない */
  /** null は「読み取りに失敗して分からない」：過去文脈を出さない側に倒す（fail-closed）。
   * 状態形（WillReadState）も受け付ける：記録なし／読める／一部だけ読めない／読めない、を区別する。 */
  loadProfileWill?: () => Promise<ProfileWillRecord[] | WillReadState | null>;
  /** 希望ルールの状態。任意：無い場合はルール配信・形成をしない（評価フィクスチャは従来どおり）。
   * null は「読めない」：発火・形成を止める（fail-closed）。 */
  loadPreferenceRules?: () => Promise<PreferenceRulesState | null>;
  /** 直近ノート配信（recentNotes.ts）の材料。任意：無い場合は配信しない（評価フィクスチャは従来どおり）。
   * overlayがnullは破損＝fail-closedで配信しない。 */
  loadRecentNotes?: () => Promise<{ sources: Source[]; overlay: NoteOverlayState | null } | null>;
  /** 実行中のメモ形成を上限付きで待つ。明示言及ターンだけ組み立て前に呼ぶ。 */
  waitForPendingNoteCapture?: (timeoutMs: number) => Promise<void>;
  /** 「予定から外す」意思と対象Vault。任意：無い場合は非表示適用なし（評価フィクスチャ）。 */
  loadScheduleDismissals?: () => Promise<{ vaultId: string | null; dismissals: ScheduleDismissal[] } | null>;
}

/**
 * 試験設定と診断の判定。切り出す前と同じ位置・同じ回数で読む（どれもURLを端末に書き写すことがあるため、まとめて先に読まない）。
 * Memory Synthesis が ON のときは Memory Timeline を読まない（切り出す前と同じ）。
 */
export interface ChatContextFlags {
  memoryGraph(): boolean;
  memoryTimeline(): boolean;
  memorySynthesis(): boolean;
  /** `?debugLog=1`（診断の記録だけ。送る内容は変えない） */
  diagnostics(): boolean;
}

export interface ChatContextInput {
  /** 今回のユーザーの発言（送信した本文） */
  text: string;
  /** 今回の発言を加えた後の、現在の会話の発言 */
  turns: readonly ConversationTurn[];
  conversationId: string;
  promptedMemoryId?: string;
  persona: Persona;
  /** 現在時刻（ミリ秒）を返す。直前の会話の判定に使う（切り出す前と同じく、会話の一覧を読み終えた時点で1回だけ呼ぶ）。会話の画面は Date.now */
  now: () => number;
  /** 診断（?debugLog=1）のときだけ：Profile 選択の事実ごとの判定（届いたか／なぜ落ちたか）を受け取る。送る内容・選択結果は変えない */
  onProfileSelectionExplanation?: (explanation: ProfileFactExplanation[]) => void;
  /**
   * 統一材料選定器の影運転（第2段階・第1単位、一時的な検証手段）。
   * 渡されたときだけ計算し、診断（ID・理由コード・文字数のみ、本文なし）を返す。
   * 配送内容は変えない。意思が読めない間（fail-closed）は実行しない。
   * 採用後はこの経路を停止し、旧経路との二重運用を残さない。
   */
  onMaterialSelectionShadow?: (diagnostic: MaterialSelectionDiagnostic) => void;
  /** 影運転の作業集合（会話内限定。前ターンの診断 workingSetIds をそのまま渡す） */
  materialSelectionWorkingSetIds?: readonly string[];
  materialSelectionBudgetChars?: number;
  /**
   * 統一材料選定器の実配送接続（第2段階・第2単位）。true のときだけ、前提と
   * Retrieval の配送を統一選定器の選定（暫定予算1,200字・関連性ゲート）で
   * 補い・整える。既定は無効＝従来配送のまま（旧経路への切り戻しはこのフラグ）。
   * 本番切り替えは別途承認。意思が読めない間（fail-closed）は適用しない。
   */
  materialSelectionDelivery?: boolean;
  /** ホームのルールボタンで開始したターンだけ：発動する希望ルールの id */
  activatedPreferenceRuleId?: string;
  /** ホームの前提質問への回答の初回ターンだけ：質問ID（場面行の配信用。2ターン目以降は渡さない） */
  homeQuestionId?: string;
  /**
   * ルール化確認が正常に提示され、画面が保持している状態（端末内のみ）。
   * 選択肢ラベルはこの状態があるときだけ確定として受け付ける。確認が出なかった
   * 場合・再読み込み後・別の発言で消えた場合は渡されず、ラベルでも保存されない。
   */
  presentedPreferenceRuleConfirmation?: PreferenceRulePresentedConfirmation;
}

/** /api/chat へ送る過去の文脈（値は、切り出す前の ChatScreen の同じ名前の変数と同じ） */
export interface AssembledChatContext {
  recentUserTurnsTexts: string[];
  retrievedMemories: RetrievedMemory[];
  recentConversation: RecentConversationPayload | null;
  topicContext: TopicContinuityCandidate[] | null;
  profileContext: ProfileContext | null;
  personViewContext: PersonView[] | null;
  topicTimelineContext: TopicTimeline[] | null;
  explicitSearchContext: ExplicitSearchContext | null;
  memoryAnalyticsContext: MemoryAnalyticsContext | null;
  /** 広域想起（broadRecall.ts）：過去全体から探す場面だけ。無ければnullで従来と同一 */
  broadRecallContext: BroadRecallContext | null;
  /** 直近ノート（recentNotes.ts）：書き留めた直後の場面だけ。無ければnullで従来と同一 */
  recentNotesContext: RecentNotesContext | null;
  /** これからの予定（schedule.ts）：近い約束だけを背景として渡す。無ければnullで従来と同一 */
  scheduleContext: ScheduleContext | null;
  memoryTimelineContext: SynthesisThemeContext[];
  personGraphContext: PersonContext[];
  /** この会話で保存拒否が検出されたときだけ：応答が保証範囲を超えて約束しないための見込み（検出されなければキー自体が無い） */
  refusalNotice?: RefusalNotice;
  /** 診断のときだけ：Retrieval が Reflection をどう扱ったか */
  reflectionTrace: ReflectionTrace | null;
  /** 診断のときだけ：由来を探すための Memory 一覧（診断でなければ空） */
  memoriesForProvenance: MemoryObject[];
  /** 意思記録が読めず過去文脈を止めたときだけ：画面の最小限の状態表示用（話題・人物は含まない） */
  willStatus?: { status: "unreadable" | "partially-unreadable"; droppedCount?: number };
  /**
   * 記録汚染対策 段階1：構造化記録の保存前・意思最終検査（端末内でのみ使う。
   * /api/chat へは送らない）。遮断 claim 言明そのものは組み立て結果に置かず、
   * 検査クロージャとしてだけ渡す（配送ペイロードに遮断言明が現れない不変条件）。
   * 有効な意思があるときだけ存在する。fail-closed では遮断言明が不明なため
   * 検査は行わず、過去文脈停止のもと現在の会話だけから記録が作られる。
   */
  recordWillCheck?: { apply: (draft: RecordDraft, turns: readonly ConversationTurn[]) => RecordDraft };
  /**
   * 話題範囲（段階2a）：進行中会話の履歴の配送ビュー。保存済み履歴は変えず、
   * 対象の過去ターンを交換単位で外したもの。話題範囲が有効なときと fail-closed のときだけ存在する。
   * fail-closed では現在の発言のみ（過去文脈を止め、現在の会話は続ける）。
   */
  deliveryTurns?: ConversationTurn[];
  /** 希望ルールが発火・形成・ボタン発動したターンだけ：/api/chat へ渡す1行（無ければキー自体が無い） */
  preferenceRuleLines?: string[];
  /** ボタン発動（継続含む）ターンだけ：/api/chat が検索可能状態を用意するための印（無ければキー自体が無い） */
  preferenceRuleActivated?: boolean;
  /** ルール発火ターンだけ：直近の同種報告（ruleHistory.ts。無ければキー自体が無い） */
  preferenceRuleHistory?: RuleHistoryContext;
  /** 本人が選択肢で保存を確定したターンだけ（端末内のみ。応答保存後に画面が保存する） */
  preferenceRuleCandidate?: PreferenceRuleCandidate;
  /** ルール化候補の確認を提示したターンだけ（端末内のみ。画面が選択肢ボタンを出す） */
  preferenceRuleConfirmation?: PreferenceRulePresentedConfirmation;
  /** ボタン発動した頻度型ルール（端末内のみ。応答保存後に画面が実施日を記録する） */
  preferenceRuleActivatedDailyId?: string;
  /** ボタン押下による実際の実施ターンだけ（後続ターンでは立たない） */
  preferenceRuleExecutedDailyId?: string;
  /** 発火したルール（端末内のみ。応答保存後に経緯メモを更新する） */
  preferenceRuleFiredId?: string;
  /** 前提質問への回答の初回ターンだけ：/api/chat へ渡す質問ID（無ければキー自体が無い） */
  homeQuestionId?: string;
  /** 実配送接続時のみ（端末内のみ。/api/chat へは送らない）：選定診断と作業集合 */
  materialSelectionDiagnostic?: MaterialSelectionDiagnostic;
  materialSelectionWorkingSetIds?: string[];
}

/**
 * 人物基本事実シート v1：このターンの人物が特定でき（resolveTurnPerson）、その人物に
 * 基本事実がある場合は、検索で選ばれた記録にメンションが無くても基本事実を渡す
 * （「次男が熱を出して…」で年齢を踏まえられるように）。基本事実が無い人物については
 * 従来どおり（relation表示の配信範囲は変えない）。意思遮断は呼び出し側の
 * プール濾過と最終検査が担う（ここでは遮断を迂回しない）。
 */
function withResolvedPersonBasicFacts(
  views: PersonView[] | null,
  allViews: PersonView[],
  pool: MemoryObject[],
  text: string,
  recentUserTurnsTexts: string[],
  aliases: string[][]
): PersonView[] | null {
  const resolution = resolveTurnPerson(pool, text, recentUserTurnsTexts, aliases);
  if (!resolution) return views;
  const targets = allViews.filter(
    (view) => view.basicFacts && view.basicFacts.length > 0 && resolution.targetKeys.includes(personNameKey(view.displayName))
  );
  if (targets.length === 0) return views;
  const merged = [...targets, ...(views ?? []).filter((view) => !targets.some((t) => t.groupingKey === view.groupingKey))];
  return merged.slice(0, PERSON_VIEW_CONTEXT_LIMIT);
}


/** 予定配送の「今日」：今回の発言時刻のJST暦日（now の追加呼び出しを避け、発言時点に揃える）。 */
function scheduleTodayJst(input: ChatContextInput): string {
  for (let i = input.turns.length - 1; i >= 0; i--) {
    const day = jstDateOf(input.turns[i].timestamp);
    if (day) return day;
  }
  return getJstTodayDateString(new Date(input.now()));
}

function normalizeWillReadState(raw: ProfileWillRecord[] | WillReadState | null): WillReadState {
  if (raw === null) return { status: "unreadable", reason: "read-failed" };
  if (Array.isArray(raw)) return raw.length === 0 ? { status: "absent" } : { status: "readable", records: raw };
  return raw;
}

/**
 * 意思の単一読み取りと計画の入口（ラインC段階1）。
 * - 永続化済み意思も同一セッションの暫定意思も無い場合は、従来の組み立てをそのまま通す
 *   （ペイロード不変。読み取り手段が無い評価フィクスチャも同じ）。
 * - 有効な意思がある場合は、計画を一度計算し、選定前プール濾過ビューと配送直前検査を
 *   全経路へ適用する（前提範囲）。
 * - 意思が読めない場合は fail-closed：過去文脈を全て止め、現在の会話は続ける。
 */
export async function assembleChatContext(input: ChatContextInput, sources: ChatContextSources, flags: ChatContextFlags): Promise<AssembledChatContext> {
  const provisional = provisionalWillRecordsFromTurns(input.turns);
  let state: WillReadState | null = null;
  if (sources.loadProfileWill) {
    try {
      state = normalizeWillReadState(await sources.loadProfileWill());
    } catch {
      state = { status: "unreadable", reason: "read-failed" };
    }
  }
  const persisted =
    state?.status === "readable" || state?.status === "partially-unreadable" ? state.records : [];
  const records = [...persisted, ...provisional];
  const failClosed = state !== null && willReadStateIsFailClosed(state);
  // 直近ノート：明示言及ターン（「さっき書き留めるで言ったけど」）では、実行中の
  // メモ形成が着地すれば通常配送に乗るため上限付きで待つ（応答を止めない上限必須）。
  // 着地しなくても本文抜粋の配信が受け皿になる。意思が読めない間は過去文脈を止める。
  if (!failClosed && sources.waitForPendingNoteCapture && detectExplicitNoteMention(input.text)) {
    try {
      await sources.waitForPendingNoteCapture(10_000);
    } catch {
      // 待機の失敗で会話送信を止めない
    }
  }
  const hasActiveWill = records.some((r) => r.status === "active");
  // 統一選定器の実配送が有効なときだけ、確定済み別名をここで一度読み、既存配送と
  // 選定器の最終検査で同じリストを共有する（別名で話しかけたターンに、最終検査だけ
  // 人物を特定できず別人物除外を迂回しないため）。無効時は従来どおり各経路が読む。
  const materialPersonAliases =
    !failClosed && input.materialSelectionDelivery && flags.memoryGraph()
      ? await sources.loadConfirmedAliasLists()
      : undefined;
  let scheduleDismissals: { vaultId: string | null; dismissals: ScheduleDismissal[] } | null = null;
  let scheduleDismissalsUnavailable = false;
  if (!failClosed && sources.loadScheduleDismissals) {
    try {
      scheduleDismissals = await sources.loadScheduleDismissals();
      scheduleDismissalsUnavailable = scheduleDismissals === null;
    } catch {
      scheduleDismissalsUnavailable = true;
    }
  }
  let assembled =
    !failClosed && !hasActiveWill
      ? await assembleChatContextLegacy(
          input,
          sources,
          flags,
          state === null ? undefined : { records: state.status === "absent" ? [] : persisted },
          materialPersonAliases,
          scheduleDismissals
        )
      : await assembleChatContextWithWill(input, sources, flags, records, state, failClosed, materialPersonAliases, scheduleDismissals);
  if (scheduleDismissalsUnavailable) assembled = { ...assembled, scheduleContext: null };
  // 統一材料選定器の影運転：診断コールバックがあるときだけ、意思遮断済みプールで
  // 選定を計算して比較する。配送は従来どおり。失敗しても会話送信を止めない。
  if (!failClosed && (input.onMaterialSelectionShadow || input.materialSelectionDelivery)) {
    // 切り戻しの安全性：従来配送（assembled）は既に意思遮断・fail-closed を
    // 通した結果であり、選定器の失敗でそれを差し替えない。実配送接続は
    // 意思遮断済みプールだけを入力とし、失敗時は従来配送をそのまま返す
    // （遮断・削除済み材料が失敗経路で復活することはない）。
    const legacyAssembled = assembled;
    try {
      const allMemories = await sources.loadMemories();
      const plan = hasActiveWill ? prepareDeliveryWillPlan(records, allMemories) : null;
      const pool = (plan ? memoryPoolDeliveryView(allMemories, plan) : allMemories).filter(
        (memory) => memory.conversationId !== input.conversationId
      );
      if (input.materialSelectionDelivery) {
        assembled = applyMaterialSelectionDelivery(legacyAssembled, pool, input, plan, categoryCurrentEndings(records), materialPersonAliases ?? []);
      }
      try {
        input.onMaterialSelectionShadow?.(
        runMaterialSelectionShadow({
          pool,
          categoryCurrentEndings: categoryCurrentEndings(records),
          nowMs: input.now(),
          userTexts: input.turns.filter((turn) => turn.role === "user").map((turn) => turn.content),
          budgetChars: input.materialSelectionBudgetChars,
          previousWorkingSetIds: input.materialSelectionWorkingSetIds,
          deliveredRoutePayloads: {
            retrieved: assembled.retrievedMemories,
            profile: assembled.profileContext,
            topicTimeline: assembled.topicTimelineContext,
            topic: assembled.topicContext,
            broad: assembled.broadRecallContext,
            explicit: assembled.explicitSearchContext,
            person: assembled.personViewContext,
            recentConversation: assembled.recentConversation,
          },
          })
        );
      } catch (shadowError) {
        // 診断コールバックの失敗で、成立した配送（従来／選定器）を変えない。
        if (shadowError instanceof StaleVaultTabError) throw shadowError;
        console.error("Material selection shadow failed; delivery is unchanged", shadowError);
      }
    } catch (selectionError) {
      if (selectionError instanceof StaleVaultTabError) throw selectionError;
      assembled = legacyAssembled;
      console.error("Material selection failed; legacy delivery is unchanged", selectionError);
    }
  }
  // ホーム前提質問：回答の初回ターンだけ質問IDを載せる（場面行は /api/chat が
  // カタログから組み立てる）。意思が読めない間・カテゴリが意思で遮断されている場合は
  // 載せない（fail-closed。通常ターンはキー自体が無く従来とバイト同一）。
  const homeQuestion = !failClosed && input.homeQuestionId ? resolveHomePersonalQuestion(input.homeQuestionId) : null;
  const homeQuestionBlocked =
    homeQuestion !== null && records.some((r) => r.status === "active" && r.category === homeQuestion.category);
  const withHomeQuestion = (ctx: AssembledChatContext): AssembledChatContext =>
    homeQuestion && !homeQuestionBlocked ? { ...ctx, homeQuestionId: homeQuestion.id } : ctx;
  // 希望ルール：意思が読めない間は発火・形成しない（fail-closed）。読み込み手段が無い
  // 場合（評価フィクスチャ）は従来どおり何も足さない。通常ターンはキー自体が無く、
  // /api/chat へのペイロードもプロンプトも従来とバイト同一になる。
  if (failClosed || !sources.loadPreferenceRules) return withHomeQuestion(assembled);
  let rulesState: PreferenceRulesState | null = null;
  try {
    rulesState = await sources.loadPreferenceRules();
  } catch {
    rulesState = null;
  }
  if (!rulesState) return withHomeQuestion(assembled);
  const lines: string[] = [];
  let candidate: PreferenceRuleCandidate | undefined;
  let confirmation: PreferenceRulePresentedConfirmation | undefined;
  let activatedDailyId: string | undefined;
  let executedDailyId: string | undefined;
  let ruleActivated = false;
  const activated = input.activatedPreferenceRuleId
    ? rulesState.rules.find(
        (r) => r.id === input.activatedPreferenceRuleId && r.status === "active" && r.enabled && !ruleBlockedByWill(r, records)
      )
    : undefined;
  let firedRule: typeof activated;
  if (activated) {
    firedRule = activated;
    ruleActivated = true;
    lines.push(preferenceRuleDeliveryLine(activated, "activated"));
    if (activated.kind === "daily") { activatedDailyId = activated.id; executedDailyId = activated.id; }
  } else {
    const previousUserTexts = input.turns
      .filter((turn) => turn.role === "user")
      .map((turn) => turn.content.trim())
      .filter(Boolean);
    if (previousUserTexts[previousUserTexts.length - 1] === input.text.trim()) previousUserTexts.pop();
    // ルール化の確定は選択肢だけ：候補が検出されたターンは保存せず確認を提示し、
    // 次ターンで本人が選択肢ラベル（ボタン送信）を選んだときだけ保存する。
    // 自由文の答えは確定として読まない（否定・質問・説明要求の穴を構造で閉じる）。
    // ラベルだけでも確定にしない：確認が正常に提示された状態を画面が保持して
    // 渡したときだけ受け付ける（失敗・空返信・中断で確認が出なかった場合や
    // 再読み込み後にラベルを送っても、直前発言から候補を復元して保存しない）。
    const resolvedChoice =
      rulesState.persistenceAvailable === false
        ? null
        : resolvePreferenceRuleChoice(input.presentedPreferenceRuleConfirmation, input.text);
    const validChoice = resolvedChoice?.choice ?? null;
    const choiceCandidate =
      resolvedChoice && resolvedChoice.choice !== "cancel"
        ? { ...resolvedChoice.candidate, replacesExisting: resolvedChoice.choice === "replace" }
        : null;
    const detected =
      choiceCandidate ??
      (validChoice
        ? null
        : rulesState.persistenceAvailable === false
          ? null
          : detectPreferenceRuleCandidate(input.text, { previousUserTexts }));
    if (validChoice === "cancel") {
      lines.push(preferenceRuleCancelledLine());
    } else if (detected && !ruleBlockedByWill({ title: detected.title, instruction: detected.instruction, quote: detected.quote, triggerTerms: detected.triggerTerms }, records)) {
      const active = activeRules(rulesState);
      const duplicate = active.some((r) => r.instruction === detected.instruction);
      const similar = preferenceRuleSimilarRules(rulesState, detected);
      if (duplicate) {
        lines.push(preferenceRuleAlreadyLine(detected));
      } else if (!choiceCandidate && similar.length === 0 && preferenceRuleWouldExceedCap(rulesState, { ...detected, replacesExisting: false })) {
        lines.push(preferenceRuleCapLine());
      } else if (!choiceCandidate) {
        // 候補の提示ターン：まだ保存せず、選択肢で確定してもらう
        confirmation = { candidate: detected, choices: preferenceRuleConfirmationChoices(similar.length) };
        lines.push(preferenceRuleConfirmationLine(detected, similar.map((r) => preferenceRuleDisplayTitle(r))));
      } else if (preferenceRuleWouldExceedCap(rulesState, detected)) {
        lines.push(preferenceRuleCapLine());
      } else {
        candidate = detected;
        lines.push(preferenceRuleCreatedLine(detected, preferenceRuleReplacementTargets(rulesState, detected).map((r) => preferenceRuleDisplayTitle(r))));
      }
    } else if (!detected && !validChoice && rulesState.persistenceAvailable !== false && isReferentialRuleizeRequest(input.text)) {
      lines.push(preferenceRuleUnresolvedLine());
    }
    if (lines.length === 0) {
      const scene = selectSceneRule(input.text, rulesState.rules, records);
      if (scene) {
        firedRule = scene;
        lines.push(preferenceRuleDeliveryLine(scene, "scene"));
      } else {
        // ルールボタンから入った会話の後続ターン：トリガー語が無くても同じルールと
        // 経緯を配信し続ける（経緯が途切れると、モデルが経緯由来の正しい言及を
        // 「今の会話で確認できない」と取り消す。2026-12-23 実機サンプル）。
        const continuing = continuingRuleFromTurns(previousUserTexts, rulesState.rules, records);
        if (continuing) {
          firedRule = continuing;
          ruleActivated = true;
          lines.push(preferenceRuleDeliveryLine(continuing, "activated"));
          if (continuing.kind === "daily") activatedDailyId = continuing.id;
        }
      }
    }
  }
  if (lines.length === 0 && !candidate && !confirmation && !activatedDailyId) return withHomeQuestion(assembled);
  // ルール履歴：発火ターンだけ直近の同種報告を添える（昨日の報告と繋げるため）。
  // 読み込み失敗時は履歴なしで従来どおり（ルール本文の配信は止めない）。
  let preferenceRuleHistory: RuleHistoryContext | null = null;
  if (firedRule) {
    try {
      const [memories, conversations] = await Promise.all([
        sources.loadMemories(),
        sources.loadConversations(),
      ]);
      const plan = records.some((r) => r.status === "active")
        ? prepareDeliveryWillPlan(records, memories)
        : null;
      preferenceRuleHistory = buildRuleHistoryContext(firedRule, {
        // Memory単位の意思遮断（targetRecordIds等）も適用する。テキスト判定だけでは漏れる
        memories: plan ? memoryPoolDeliveryView(memories, plan) : memories,
        conversations,
        excludeConversationId: input.conversationId,
        deliveredMemoryIds: new Set(assembled.retrievedMemories.map((m) => m.id)),
        ...(plan
          ? {
              excludeText: (text: string) =>
                textContainsBlockedClaim(text, plan) || topicTextBlocked(text, plan),
            }
          : {}),
      });
    } catch (historyError) {
      if (historyError instanceof StaleVaultTabError) throw historyError;
      console.error("Failed to build rule history context", historyError);
    }
  }
  return withHomeQuestion({
    ...assembled,
    ...(lines.length > 0 ? { preferenceRuleLines: lines } : {}),
    ...(ruleActivated ? { preferenceRuleActivated: true } : {}),
    ...(preferenceRuleHistory ? { preferenceRuleHistory } : {}),
    ...(firedRule ? { preferenceRuleFiredId: firedRule.id } : {}),
    ...(candidate ? { preferenceRuleCandidate: candidate } : {}),
    ...(confirmation ? { preferenceRuleConfirmation: confirmation } : {}),
    ...(activatedDailyId ? { preferenceRuleActivatedDailyId: activatedDailyId } : {}),
    ...(executedDailyId ? { preferenceRuleExecutedDailyId: executedDailyId } : {}),
  });
}



/** 前提+Retrieval の最終配送量見積もり（本文＋日時・出典・キーワード等のラベル分） */
function premiseRetrievalDeliveryChars(profile: ProfileContext | null, retrieved: RetrievedMemory[]): number {
  const profileChars = profile
    ? [...profile.core, ...profile.relevant].reduce((sum, item) => sum + item.text.length + 10, 0)
    : 0;
  const retrievedChars = retrieved.reduce(
    (sum, m) => sum + m.summary.length + (m.quote?.length ?? 0) + m.keywords.join(", ").length + 48,
    0
  );
  return profileChars + retrievedChars;
}

/**
 * 第2単位：統一選定器を前提とRetrievalの実配送へ接続する。
 * - 安定前提core・起点Memory・訂正注記・明示要求など既存の保証は落とさない。
 * - 選定された進行中の検討・候補・理由を、既存経路が落としていれば配送へ足す
 *   （前提relevantとRetrieved Memoriesの既存の形で。新しい配送経路は作らない）。
 * - 話題語だけに一致する低関連記録は、既存Retrievalが配送していても外す
 *   （関連性と予算を分ける。予算の余りで配送しない）。
 * - 前提+Retrievalの合計が暫定予算（既定1,200字、ラベル込み）を超えたら、
 *   保証材料を除く低スコアから外す。訂正対は記録単位で一体に扱い、
 *   片方だけの不正確な部分配送をしない。保証材料自体が予算を超える場合は
 *   一体で配送し、超過は診断に残す。
 * - 人物・話題経緯・明示検索・ルール等の対象外経路は変更しない。
 *   明示検索で既に配送される記録はRetrievalへ重複追加しない。
 * 意思遮断は呼び出し側の選定前プール濾過（pool）と、ここでの最終検査が担う。
 */
function applyMaterialSelectionDelivery(
  assembled: AssembledChatContext,
  pool: MemoryObject[],
  input: ChatContextInput,
  plan: ReturnType<typeof prepareDeliveryWillPlan> | null,
  endings: ReturnType<typeof categoryCurrentEndings>,
  /** 既存配送と同じ確定済み別名リスト（人物適格性の再判定に使う） */
  personAliases: string[][]
): AssembledChatContext {
  const budgetChars = input.materialSelectionBudgetChars ?? 1200;
  const selection = selectMaterialForDelivery({
    pool,
    categoryCurrentEndings: endings,
    nowMs: input.now(),
    userTexts: input.turns.filter((turn) => turn.role === "user").map((turn) => turn.content),
    budgetChars,
    previousWorkingSetIds: input.materialSelectionWorkingSetIds,
  });
  const legacyPremiseRetrievalChars = premiseRetrievalDeliveryChars(assembled.profileContext, assembled.retrievedMemories);
  const poolById = new Map(pool.map((m) => [m.id, m]));
  const scoreOf = (candidate: MaterialCandidate) => selection.scoreByCandidateId.get(candidate.id) ?? 0;
  const guaranteedRecord = (m: RetrievedMemory) =>
    m.isOriginMemory === true || m.correctionNote !== undefined || m.linkReason !== undefined || m.id === input.promptedMemoryId;
  const lowRelevanceIds = new Set(selection.lowRelevanceRecordIds);
  let retrieved = assembled.retrievedMemories.filter((m) => guaranteedRecord(m) || !lowRelevanceIds.has(m.id));
  const profile: ProfileContext = {
    core: [...(assembled.profileContext?.core ?? [])],
    relevant: [...(assembled.profileContext?.relevant ?? [])],
  };
  const addedPremiseTexts = new Map<string, number>(); // text -> score
  const addedRecordScores = new Map<string, number>();
  const mustIncludeRecordIds = new Set(
    selection.candidates.filter((c) => c.mustInclude).flatMap((c) => c.sourceRecordIds)
  );
  const explicitIds = new Set(assembled.explicitSearchContext?.results.map((r) => r.id) ?? []);
  const profileTexts = new Set([...profile.core, ...profile.relevant].map((item) => item.text));
  // 前提候補（解決済み事実由来）：安定前提・進行中の検討を relevant へ。
  // coreは既存保証のまま。時制・状態を失わない：予定は kind:"planned"＋
  // 「予定：」表示で渡し、過去・置換済みは現在の前提として配送しない
  // （過去の経緯は記録候補側で扱う）。
  for (const candidate of selection.candidates) {
    if (candidate.form !== "derived") continue;
    if (candidate.temporalStatus === "former" || candidate.temporalStatus === "superseded") continue;
    const planned = candidate.temporalStatus === "planned";
    // 配送表示は既存Profile経路と共有する（予定の絶対期限注記を落とさない）。
    const text = candidate.deliveryText ??
      (planned && !candidate.text.startsWith("予定：") ? `予定：${candidate.text}` : candidate.text);
    // 既存経路が同じ事実を配送済み（予定は期限注記付きの形もありうる）なら重複させない。
    const alreadyDelivered = [...profileTexts].some(
      (t) => t === text || t === candidate.text || t.startsWith(`${text}（`)
    );
    if (alreadyDelivered) continue;
    if (plan && textContainsBlockedClaim(candidate.text, plan)) continue;
    const category = candidate.meanings.find((m) => m.startsWith("premise:"))?.split(":")[1] ?? "preference";
    profile.relevant.push({ text, category, kind: planned ? "planned" : "current" });
    profileTexts.add(text);
    addedPremiseTexts.set(text, scoreOf(candidate));
  }
  // 記録候補：記録単位に束ねて Retrieved Memories の既存の形で配送する。
  const byRecord = new Map<string, MaterialCandidate[]>();
  for (const candidate of selection.candidates) {
    if (candidate.form === "derived") continue;
    for (const id of candidate.sourceRecordIds) {
      const list = byRecord.get(id) ?? [];
      list.push(candidate);
      byRecord.set(id, list);
    }
  }
  for (const [recordId, candidates] of byRecord) {
    const memory = poolById.get(recordId);
    if (!memory || memory.conversationId === input.conversationId) continue;
    const quote = candidates.find((c) => c.form === "verbatim" && !memory.summary.includes(c.text))?.text;
    const existing = retrieved.find((m) => m.id === recordId);
    if (existing) {
      if (!existing.quote && quote) {
        // 従来配送のオブジェクトを直接書き換えない（失敗時の切り戻しを汚さない）。
        retrieved[retrieved.indexOf(existing)] = { ...existing, quote };
      }
      continue;
    }
    if (explicitIds.has(recordId)) continue; // 明示検索経路で配送済み。重複配送しない
    retrieved.push({
      id: memory.id,
      date: memory.date,
      ...(memory.eventTime ? { eventTime: memory.eventTime } : {}),
      summary: memory.summary,
      keywords: memory.keywords,
      ...(memory.metadata?.source ? { source: memory.metadata.source } : {}),
      ...(quote ? { quote } : {}),
    });
    addedRecordScores.set(recordId, Math.max(...candidates.map(scoreOf)));
  }
  if (plan) retrieved = finalCheckRetrievedMemories(retrieved, plan);
  // 予算執行：保証材料（core・起点・訂正・mustInclude）を除く低スコアから外す。
  const recordScore = (m: RetrievedMemory) =>
    addedRecordScores.get(m.id) ??
    Math.max(-1, ...selection.candidates.filter((c) => c.sourceRecordIds.includes(m.id)).map(scoreOf));
  while (premiseRetrievalDeliveryChars(profile, retrieved) > budgetChars) {
    const droppablePremise = profile.relevant
      .filter((item) => addedPremiseTexts.has(item.text))
      .sort((a, b) => (addedPremiseTexts.get(a.text) ?? 0) - (addedPremiseTexts.get(b.text) ?? 0))[0];
    const droppableRecord = retrieved
      .filter((m) => !guaranteedRecord(m) && !mustIncludeRecordIds.has(m.id))
      .sort((a, b) => recordScore(a) - recordScore(b))[0];
    if (!droppablePremise && !droppableRecord) break; // 保証材料のみで超過：一体で配送し診断に残す
    const premiseScore = droppablePremise ? addedPremiseTexts.get(droppablePremise.text) ?? 0 : Infinity;
    const recScore = droppableRecord ? recordScore(droppableRecord) : Infinity;
    if (droppablePremise && premiseScore <= recScore) {
      profile.relevant = profile.relevant.filter((item) => item !== droppablePremise);
      addedPremiseTexts.delete(droppablePremise.text);
    } else if (droppableRecord) {
      retrieved = retrieved.filter((m) => m !== droppableRecord);
      addedRecordScores.delete(droppableRecord.id);
    }
  }
  // 最終検査群は、追加・低関連除外・予算調整が終わった最終結果へまとめて適用する。
  // 順序は既存Retrievalの最終段と同じ（人物の適格性→Reflection除外→訂正確定→意思）。
  // 選定器の追加処理が、既存経路が意図的に外した材料を復活させないためで、
  // 個別の材料種別への場当たり対応ではなく、最終結果への一括適用として置く。
  {
    // 人物の適格性：既存Retrievalと同じ共有判定（turnPersonEligibility。確定済み別名・
    // 変化ゲート・深い過去のつながり判定を含む）で、選定器が足した記録だけを検査する。
    // 別人物だけの記録と、人物名だけの一致で復活する深い過去の記録を外す。
    // 既存経路の保証材料（起点・訂正・Link）と既存配送は変えない。
    const recentUserTurnsTexts = input.turns
      .filter((turn) => turn.role === "user")
      .map((turn) => turn.content.trim())
      .filter(Boolean);
    const eligibility = turnPersonEligibility(pool, input.text.trim(), recentUserTurnsTexts, personAliases, {
      now: input.now(),
    });
    if (eligibility.person) {
      retrieved = retrieved.filter((m) => {
        if (!addedRecordScores.has(m.id) || guaranteedRecord(m)) return true;
        const memory = poolById.get(m.id);
        return !memory || !(eligibility.otherOnly(memory) || eligibility.deepPastExcluded({ memory }));
      });
    }
    // Reflection除外：同じ会話の本人の記録が最終結果（明示検索で配送済みの分も含む）に
    // あるReflectionは、本人の説明にAI解釈を重ねないため外す。振り返り自体を
    // 尋ねたターンは既存の例外どおり適用しない。
    if (!asksAboutReflection(input.text.trim())) {
      const explicitMemories = [...explicitIds]
        .map((id) => poolById.get(id))
        .filter((m): m is MemoryObject => Boolean(m));
      retrieved = excludeReflectionsCoveredByOwnRecords(
        retrieved,
        (id) => poolById.get(id),
        explicitMemories
      );
    }
    // 訂正の注記・ペアリング（finalizeCorrectionInvariants）を選定器が足した記録にも
    // 効かせ、打ち消された古い理由が単独で配送されないようにする。訂正記録の追加で
    // 予算を超える場合は、安全性を優先して一体で配送する（超過は診断の総量に残る）。
    // 明示検索で既に配送される訂正記録は重複追加しない（対は明示検索側で届いている）。
    const preFinalIds = new Set(retrieved.map((m) => m.id));
    const recentUserTexts = input.turns.filter((turn) => turn.role === "user").map((turn) => turn.content);
    retrieved = finalizeCorrectionInvariants(retrieved, pool, {
      recordRequest: isRecordRequestTurn(input.text),
      context: [input.text, ...recentUserTexts.slice(-3)],
    }).filter((m) => preFinalIds.has(m.id) || !explicitIds.has(m.id));
    if (plan) retrieved = finalCheckRetrievedMemories(retrieved, plan);
    if (plan) {
      profile.relevant = profile.relevant.filter(
        (item) => !addedPremiseTexts.has(item.text) || !textContainsBlockedClaim(item.text, plan)
      );
    }
  }
  const next: AssembledChatContext = {
    ...assembled,
    retrievedMemories: retrieved,
    profileContext: profile.core.length + profile.relevant.length > 0 ? profile : null,
  };
  const diagnostic: MaterialSelectionDiagnostic = {
    ...selection.diagnostic,
    legacyPremiseRetrievalChars,
    // 他経路（人物・話題経緯・明示検索・直前会話等）を含む最終総配送量の観測。
    // 第2単位の予算は前提+Retrievalだけに適用されるため、全体予算の完成とは扱わない。
    totalPastContextChars: JSON.stringify(chatContextRequestFields(next, { contextDedupe: false })).length,
  };
  return { ...next, materialSelectionDiagnostic: diagnostic, materialSelectionWorkingSetIds: diagnostic.workingSetIds };
}

/**
 * 直近ノート配信の組み立て（recentNotes.ts）。読み込み手段が無い場合・失敗した場合は
 * nullで従来どおり。意思がある場合は本文全文で選定前除外し、最終検査も通す。
 */
async function recentNotesForTurn(
  input: ChatContextInput,
  sources: ChatContextSources,
  recentUserTurnsTexts: string[],
  deliveredMemoryIds: ReadonlySet<string>,
  plan?: Parameters<typeof finalCheckRecentNotes>[1]
): Promise<RecentNotesContext | null> {
  if (!sources.loadRecentNotes) return null;
  try {
    const loaded = await sources.loadRecentNotes();
    if (!loaded) return null;
    const built = buildRecentNotesContext(loaded.sources, loaded.overlay, input.text, {
      nowMs: input.now(),
      recentUserTexts: recentUserTurnsTexts.slice(0, -1),
      deliveredMemoryIds,
      ...(plan ? { excludeNote: (source: Source) => recentNoteContentBlocked(source.content, plan) } : {}),
    });
    return plan ? finalCheckRecentNotes(built, plan) : built;
  } catch (error) {
    if (error instanceof StaleVaultTabError) throw error;
    console.error("Failed to build recent notes context", error);
    return null;
  }
}

async function assembleChatContextWithWill(
  input: ChatContextInput,
  sources: ChatContextSources,
  flags: ChatContextFlags,
  records: ProfileWillRecord[],
  state: WillReadState | null,
  failClosed: boolean,
  /** 選定器配送時に組み立て入口で読んだ確定済み別名（既存配送と最終検査で共有） */
  preloadedPersonAliases?: string[][],
  scheduleDismissals?: { vaultId: string | null; dismissals: ScheduleDismissal[] } | null
): Promise<AssembledChatContext> {
  const { text } = input;
  const recentUserTurnsTexts = input.turns
    .filter((turn) => turn.role === "user")
    .map((turn) => turn.content.trim())
    .filter(Boolean);
  const refusalNotice = detectRefusalNotice(input.turns, state !== null && !failClosed);
  const willStatus =
    failClosed && state && (state.status === "unreadable" || state.status === "partially-unreadable")
      ? { status: state.status, ...(state.status === "partially-unreadable" ? { droppedCount: state.droppedCount } : {}) }
      : undefined;
  const empty: AssembledChatContext = {
    recentUserTurnsTexts,
    retrievedMemories: [],
    recentConversation: null,
    topicContext: null,
    profileContext: null,
    ...(refusalNotice ? { refusalNotice } : {}),
    personViewContext: null,
    topicTimelineContext: null,
    explicitSearchContext: null,
    memoryAnalyticsContext: null,
    broadRecallContext: null,
    recentNotesContext: null,
    scheduleContext: null,
    memoryTimelineContext: [],
    personGraphContext: [],
    reflectionTrace: null,
    memoriesForProvenance: [],
    ...(willStatus ? { willStatus } : {}),
    ...(failClosed ? { deliveryTurns: input.turns.slice(-1) } : {}),
  };
  if (failClosed) {
    console.error("Profile will records could not be read; past context is withheld for this turn");
    return empty;
  }

  let allMemories: MemoryObject[];
  try {
    allMemories = await sources.loadMemories();
  } catch (error) {
    if (error instanceof StaleVaultTabError) throw error;
    // 計画の材料（保存済み claim 全体）が読めないターンは、遮断を保証できないため過去文脈を止める
    console.error("Failed to load memories for will-applied assembly; past context is withheld for this turn", error);
    return empty;
  }
  const plan = prepareDeliveryWillPlan(records, allMemories);
  const pool = memoryPoolDeliveryView(allMemories, plan);
  const diagnosticsOn = flags.diagnostics();

  const reflective = isReflectiveQuery(text);
  const personAliases = preloadedPersonAliases ?? (flags.memoryGraph() ? await sources.loadConfirmedAliasLists() : []);
  let reflectionTrace: ReflectionTrace | null = null;
  const retrievedRaw = await sources.retrieve(text, {
    excludeConversationId: input.conversationId,
    limit: reflective ? REFLECTIVE_LIMIT : undefined,
    maxLinkedAdditions: reflective ? REFLECTIVE_MAX_LINKED_ADDITIONS : undefined,
    persona: input.persona,
    promptedMemoryId: input.promptedMemoryId,
    recentUserTurnsTexts,
    includeContext: true,
    personAliases,
    deferReflections: true,
    recallTopic: true,
    purposeRelevance: true,
    preloadedMemoryPool: pool,
    ...(diagnosticsOn ? { onReflectionTrace: (trace: ReflectionTrace) => { reflectionTrace = trace; } } : {}),
  });
  const retrievedMemories = finalCheckRetrievedMemories(retrievedRaw, plan);

  let recentConversation: RecentConversationPayload | null = null;
  try {
    const allConversations = await sources.loadConversations();
    recentConversation = finalCheckRecentConversation(
      buildRecentConversationPayload(allConversations, input.conversationId, input.now()),
      plan
    );
  } catch (recentError) {
    if (recentError instanceof StaleVaultTabError) throw recentError;
    console.error("Failed to load recent conversation context", recentError);
  }

  let memoryAnalyticsContext: MemoryAnalyticsContext | null = null;
  try {
    memoryAnalyticsContext = finalCheckMemoryAnalytics(
      buildMemoryAnalyticsContext(pool, text, { excludeConversationId: input.conversationId }),
      plan
    );
  } catch (analyticsError) {
    console.error("Failed to run memory analytics", analyticsError);
  }
  // 広域想起：意思適用済みプールから組み立て、最終検査で遮断話題を落とす（件数・期間の漏れ防止）
  let broadRecallContext: BroadRecallContext | null = null;
  try {
    broadRecallContext = finalCheckBroadRecall(
      buildBroadRecallContext(pool, text, recentUserTurnsTexts.slice(0, -1), {
        excludeConversationId: input.conversationId,
        // 代表要約は80字に切られるため、遮断判定は切る前の全文（summary・content・quote）で行う
        excludeRepresentative: (memory) => explicitSearchMemoryBlocked(memory, plan),
      }),
      plan
    );
  } catch (broadRecallError) {
    console.error("Failed to build broad recall context", broadRecallError);
  }
  const recentNotesContext = await recentNotesForTurn(
    input,
    sources,
    recentUserTurnsTexts,
    new Set(retrievedMemories.map((memory) => memory.id)),
    plan
  );
  let explicitSearchContext: ExplicitSearchContext | null = null;
  try {
    if (memoryAnalyticsContext === null) {
      explicitSearchContext = finalCheckExplicitSearch(
        buildExplicitSearchContext(pool, text, {
          excludeConversationId: input.conversationId,
          // 遮断対象は上限・件数の前に外す（枠の消費と件数の漏れを防ぐ）
          excludeMemory: (memory) => explicitSearchMemoryBlocked(memory, plan),
        }),
        plan
      );
    }
  } catch (searchError) {
    console.error("Failed to run explicit memory search", searchError);
  }
  const topicContext = finalCheckTopicContinuity(buildTopicContinuityPayload(pool, text), plan);

  let profileContext: ProfileContext | null = null;
  try {
    const recentUserTexts = input.turns.filter((turn) => turn.role === "user").slice(-6).map((turn) => turn.content).reverse();
    const facts = computeProfileFacts(pool, { categoryCurrentEndings: categoryCurrentEndings(records) });
    const userTexts = recentUserTexts.length > 0 ? recentUserTexts : [text];
    const selected = selectProfileContext(facts, { userTexts });
    if (selected.core.length + selected.relevant.length > 0) profileContext = selected;
    if (diagnosticsOn && input.onProfileSelectionExplanation) {
      try {
        input.onProfileSelectionExplanation(explainProfileSelection(facts, { userTexts }));
      } catch (explanationError) {
        console.error("Failed to explain profile selection", explanationError);
      }
    }
  } catch (profileError) {
    console.error("Failed to build profile context", profileError);
  }

  let personViewContext: PersonView[] | null = null;
  let topicTimelineContext: TopicTimeline[] | null = null;
  try {
    const retrievedIds = new Set(retrievedMemories.map((memory) => memory.id));
    const relevantMemories = pool.filter((memory) => retrievedIds.has(memory.id));
    const relevantGroupingKeys = new Set(
      relevantMemories.flatMap((memory) => (memory.personMentions ?? []).map((mention) => mention.groupingKey))
    );
    const allViews = computePersonViews(pool);
    const views = allViews.filter((view) => relevantGroupingKeys.has(view.groupingKey));
    const withFacts = withResolvedPersonBasicFacts(
      views.length > 0 ? views.slice(0, PERSON_VIEW_CONTEXT_LIMIT) : null,
      allViews,
      pool,
      text,
      recentUserTurnsTexts,
      personAliases
    );
    if (withFacts && withFacts.length > 0) personViewContext = finalCheckPersonViews(withFacts, plan);
    const relevantTopicIds = [
      ...new Set(relevantMemories.map((memory) => memory.topicId).filter((id): id is string => Boolean(id))),
    ].slice(0, TOPIC_TIMELINE_BUDGET.maxTopics);
    if (relevantTopicIds.length > 0) {
      const timelines = computeTopicTimelines(pool, relevantTopicIds);
      if (timelines.length > 0) topicTimelineContext = finalCheckTopicTimelines(timelines, plan);
    }
  } catch (personTopicError) {
    console.error("Failed to build person view / topic timeline context", personTopicError);
  }

  let personGraphContext: PersonContext[] = [];
  if (flags.memoryGraph()) {
    personGraphContext = finalCheckPersonContexts(
      selectPersonContextsForTurn(pool, { userText: text, earlierUserTurns: recentUserTurnsTexts.slice(0, -1), excludeConversationId: input.conversationId, alreadyGivenIds: retrievedMemories.map((memory) => memory.id), aliases: personAliases }),
      plan
    );
    personViewContext = withoutCoveredPersonViews(personViewContext, personGraphContext);
  }

  let memoryTimelineContext: SynthesisThemeContext[] = [];
  if (flags.memorySynthesis()) {
    const synthesisTurn = await sources.synthesisContextForTurn(
      pool.filter((memory) => memory.conversationId !== input.conversationId),
      { userText: text, retrievedMemoryIds: retrievedMemories.map((memory) => memory.id) }
    );
    memoryTimelineContext = finalCheckSynthesisContexts(synthesisTurn.contexts, plan);
    sources.recordSynthesisShown(synthesisTurn.shownIds, input.conversationId);
  } else if (flags.memoryTimeline()) {
    memoryTimelineContext = finalCheckSynthesisContexts(
      safeSelectTimelineForTurn(
        pool.filter((memory) => memory.conversationId !== input.conversationId),
        { userText: text, retrievedMemoryIds: retrievedMemories.map((memory) => memory.id) }
      ),
      plan
    );
  }

  // これからの予定：意思適用済みプールから、遮断対象を除いて近い約束だけを背景に渡す
  let scheduleContext: ScheduleContext | null = null;
  try {
    scheduleContext = buildScheduleContext(pool, scheduleTodayJst(input), {
      excludeMemory: (memory) => explicitSearchMemoryBlocked(memory, plan),
      dismissals: scheduleDismissals?.dismissals ?? [],
      vaultId: scheduleDismissals?.vaultId ?? null,
    });
  } catch (scheduleError) {
    console.error("Failed to build schedule context", scheduleError);
  }

  return {
    // 話題範囲有効時は、過去の本人発言テキスト（検索アンカー）からも対象ターンを外す。現在の発言は残す。
    recentUserTurnsTexts: plan.topic.hasTopicWill
      ? filterHistoryTurnsForDelivery(input.turns, plan)
          .filter((turn) => turn.role === "user")
          .map((turn) => turn.content.trim())
          .filter(Boolean)
      : recentUserTurnsTexts,
    retrievedMemories,
    recentConversation,
    topicContext,
    profileContext,
    ...(refusalNotice ? { refusalNotice } : {}),
    personViewContext,
    topicTimelineContext,
    explicitSearchContext,
    memoryAnalyticsContext,
    broadRecallContext,
    recentNotesContext,
    scheduleContext,
    memoryTimelineContext,
    personGraphContext,
    reflectionTrace,
    memoriesForProvenance: diagnosticsOn ? pool : [],
    ...(plan.topic.hasTopicWill ? { deliveryTurns: filterHistoryTurnsForDelivery(input.turns, plan) } : {}),
    // 記録の意思最終検査用（端末内のみ。遮断言明はクロージャ内に閉じ、リクエスト本文には含めない）
    recordWillCheck: {
      apply: (draft: RecordDraft, turns: readonly ConversationTurn[]) =>
        applyRecordWillFinalCheck(draft, plan.blockedClaimStatements, turns),
    },
  };
}

async function assembleChatContextLegacy(
  input: ChatContextInput,
  sources: ChatContextSources,
  flags: ChatContextFlags,
  preReadWill?: { records: ProfileWillRecord[] },
  /** 選定器配送時に組み立て入口で読んだ確定済み別名（既存配送と最終検査で共有） */
  preloadedPersonAliases?: string[][],
  scheduleDismissals?: { vaultId: string | null; dismissals: ScheduleDismissal[] } | null
): Promise<AssembledChatContext> {
  const { text } = input;
  // Retrieval Engine（ローカルのみ・AIを呼ばない）。毎ターン実行し、
  // 使うかどうかの判断は/api/chat側のAIに委ねる（0件ならそのまま0件で渡す）。
  // 明示的Reflection（ROADMAP.md Phase 2）：ローカル判定のみでlimitとLink経由上限を広げる。
  // 判定がfalseの場合は既定のまま、Phase 1からの挙動を完全に維持する。
  const reflective = isReflectiveQuery(text);
  // Conversation Retrieval（analyst専用、Conversation品質改善 第2修正）が使う、
  // 直近の同一Conversation内user turns本文。turns全文を検索クエリへ連結するのではなく、
  // retrieval.ts側でkeyword単位の存在判定だけに使う（deriveConversationTopicAnchors参照）。
  // companion/coachはこのフィールドを読まないため、常に渡しても挙動に影響しない。
  const recentUserTurnsTexts = input.turns
    .filter((turn) => turn.role === "user")
    .map((turn) => turn.content.trim())
    .filter(Boolean);
  // Memory Graph P1-B（試験フラグONのときだけ）：本人が確定した同じ人物の名前の組（端末内。読めなければ空＝従来どおり）
  const personAliases = preloadedPersonAliases ?? (flags.memoryGraph() ? await sources.loadConfirmedAliasLists() : []);
  // P1-F：診断（?debugLog=1）のときだけ、RetrievalがReflectionをどう扱ったかを受け取る（結果は変わらない）
  let reflectionTrace: ReflectionTrace | null = null;
  const retrievedMemories = await sources.retrieve(text, {
    excludeConversationId: input.conversationId,
    limit: reflective ? REFLECTIVE_LIMIT : undefined,
    maxLinkedAdditions: reflective ? REFLECTIVE_MAX_LINKED_ADDITIONS : undefined,
    persona: input.persona,
    promptedMemoryId: input.promptedMemoryId,
    recentUserTurnsTexts,
    // 会話品質改善 第1段階：選ばれたMemoryに、話題の人物と、要約に無い本人の発言の一文を添える（memoryContext.ts）
    includeContext: true,
    personAliases,
    // P1-F：AIが書いた日記の振り返り（Reflection）は、本人の記録の後に回す（会話の画面だけ。Connect等は従来どおり）
    deferReflections: true,
    // 過去を尋ねる質問では、話題の語（「車」など）を一般語として減点せず、「車種」「車選び」のような形の違いも話題として数える（会話の画面だけ）
    recallTopic: true,
    // 質問の目的（好み・望み・変化・人物の行動・質問そのもの）に合う、話題に一致する記録を先に。過去を尋ねただけの記録は後ろに回す（会話の画面だけ）
    purposeRelevance: true,
    ...(flags.diagnostics() ? { onReflectionTrace: (trace: ReflectionTrace) => { reflectionTrace = trace; } } : {}),
  });

  // Recent Conversation Context（Current Conversation → Recent Conversation → Memory Retrieval
  // の中間層。Recent Conversation Continuity v1）。数時間以内に終了した直前Conversationの
  // 末尾6 turnだけを、現在turnsとは別枠として/api/chatへ渡す（recentConversation.ts参照）。
  // Vault境界の安全性（H4対応）：getAllConversations()はロックを取らないprimitiveのため、
  // withVaultWorldReadで包む（sources.loadConversations）。取得失敗は
  // StaleVaultTabErrorのみ上位へ再送出し、それ以外は会話送信をブロックせずnullで続行する。
  let recentConversation: RecentConversationPayload | null = null;
  try {
    const allConversations = await sources.loadConversations();
    recentConversation = buildRecentConversationPayload(allConversations, input.conversationId, input.now());
  } catch (recentError) {
    if (recentError instanceof StaleVaultTabError) throw recentError;
    console.error("Failed to load recent conversation context", recentError);
  }

  // Topic Continuity Context v1（Recent ConversationとMemory Retrievalの間の層。
  // topicContinuity.ts参照）。「昨日の話なんだけど」のようなcontinuity signalが
  // 現在発言にある場合のみ、MemoryObject.topicId（Capture時に判定・付与済み、
  // Topic Continuity Phase 1）でグルーピングした話題候補（最大3件、各最大3 Memory、
  // summary/date/keywordsのみ）を/api/chatへ別枠で渡す。どのtopicの続きか・
  // どれも使うべきでないかの最終判断はローカルでは行わず、/api/chatの既存LLM呼び出しへ
  // 委ねる（新しいAPI/LLM callは追加しない）。取得失敗は既存recentConversationと同じ
  // 方針：StaleVaultTabErrorのみ上位へ再送出、それ以外は会話送信をブロックせずnullで続行。
  let topicContext: TopicContinuityCandidate[] | null = null;
  // Personal Profile v1：同じMemory一覧から、派生ビュー（ProfileFact）を計算し、今回の話題に関連する少量だけを選ぶ
  // （追加のAPI呼び出し・保存は無い。失敗しても会話送信をブロックしない）。
  let profileContext: ProfileContext | null = null;
  // この会話で本人が保存拒否を示した場合の、応答時点での見込み（検出はコードのみ・追加の読み込みは無い）。
  let refusalNotice: RefusalNotice | null = null;
  // Topic / Current State v1 + Person View Context Assembly：Person Memoryは今まで
  // 保存されるだけでChat Contextへ一切接続されていなかった。ここで初めて接続する。
  // どちらも追加のAPI呼び出し・保存は無い（computePersonViews()/computeTopicTimelines()は
  // ローカルの純粋関数。失敗しても会話送信をブロックしない）。
  let personViewContext: PersonView[] | null = null;
  let topicTimelineContext: TopicTimeline[] | null = null;
  // Explicit Memory Search Phase 1：ユーザーが保存済みの過去を明示的に探す発言のときだけ、保存済みMemory全体を検索する
  // （通常のAssociative Recall＝上のretrievedMemoriesは変更しない。追加のIDB読み込み・API呼び出しは無い）。
  let explicitSearchContext: ExplicitSearchContext | null = null;
  // Memory Analytics Phase 1：保存済みMemory全体の集計（キーワードランキング）を求める発言のときだけ、code側で集計する。
  // 優先順位は Memory Analytics → Explicit Search → 通常Retrieval。Analyticsが成立した発言は、Explicit Searchとして処理しない。
  let memoryAnalyticsContext: MemoryAnalyticsContext | null = null;
  // 広域想起（broadRecall.ts）：過去全体から探す場面だけ、話題の索引を渡す
  let broadRecallContext: BroadRecallContext | null = null;
  // 直近ノート（recentNotes.ts）：書き留めた直後の場面だけ、本文抜粋を渡す
  let recentNotesContext: RecentNotesContext | null = null;
  // これからの予定（schedule.ts）：近い約束だけを背景として渡す
  let scheduleContext: ScheduleContext | null = null;
  // Memory Timeline（試験接続・既定OFF）：関連があり、通常のRetrievalに不足する経緯だけ。同じMemory一覧を再利用（追加のIDB読み込み・API呼び出し・保存は無い）。
  let memoryTimelineContext: SynthesisThemeContext[] = [];
  // Memory Graph P1-A（試験・既定OFF）：話題の人物の背景（結論・理由・後からの説明・予定と結果）。同じMemory一覧から端末内で組み立てる（AI呼び出し・保存は無い）
  let personGraphContext: PersonContext[] = [];
  // P1-F：診断のときだけ、ID を持たない経路（話題の候補・経緯）の記録を探すために使う（同じ一覧。追加の読み込みは無い）
  let memoriesForProvenance: MemoryObject[] = [];
  try {
    const allMemoriesForTopicContinuity = await sources.loadMemories();
    const diagnosticsOn = flags.diagnostics();
    if (diagnosticsOn) memoriesForProvenance = allMemoriesForTopicContinuity;
    try {
      memoryAnalyticsContext = buildMemoryAnalyticsContext(allMemoriesForTopicContinuity, text, { excludeConversationId: input.conversationId });
    } catch (analyticsError) {
      console.error("Failed to run memory analytics", analyticsError);
    }
    try {
      broadRecallContext = buildBroadRecallContext(allMemoriesForTopicContinuity, text, recentUserTurnsTexts.slice(0, -1), { excludeConversationId: input.conversationId });
    } catch (broadRecallError) {
      console.error("Failed to build broad recall context", broadRecallError);
    }
    recentNotesContext = await recentNotesForTurn(
      input,
      sources,
      recentUserTurnsTexts,
      new Set(retrievedMemories.map((memory) => memory.id))
    );
    try {
      if (memoryAnalyticsContext === null) {
        explicitSearchContext = buildExplicitSearchContext(allMemoriesForTopicContinuity, text, { excludeConversationId: input.conversationId });
      }
    } catch (searchError) {
      console.error("Failed to run explicit memory search", searchError);
    }
    topicContext = buildTopicContinuityPayload(allMemoriesForTopicContinuity, text);
    try {
      scheduleContext = buildScheduleContext(allMemoriesForTopicContinuity, scheduleTodayJst(input), {
        dismissals: scheduleDismissals?.dismissals ?? [],
        vaultId: scheduleDismissals?.vaultId ?? null,
      });
    } catch (scheduleError) {
      console.error("Failed to build schedule context", scheduleError);
    }
    try {
      const recentUserTexts = input.turns.filter((turn) => turn.role === "user").slice(-6).map((turn) => turn.content).reverse();
      // 本人の意思（利用拒否・撤回）は読み取り時に適用する：保存された claim 自体は消さず、前提の計算からだけ外す。
      // そのため、古いデータを復元しても現在の意思で再び濾過され、拒否が巻き戻らない。
      // 意思記録が読み取れない場合は「記録なし」と取り違えず、このターンは前提自体を出さない
      // （拒否されていた前提が読み取り失敗で復活しないようにする fail-closed）。
      const willRecords = preReadWill ? preReadWill.records : sources.loadProfileWill ? await sources.loadProfileWill().catch(() => null) : [];
      const willRecordsList = Array.isArray(willRecords) ? willRecords : null;
      // 拒否への応答が、製品の実際の保証範囲を超えて約束しないように：検出と見込みを生成層へ渡す。
      // 意思の読み取り手段が無い、または読み取れなかった場合は「記録を約束できない」側に倒す。
      refusalNotice = detectRefusalNotice(input.turns, (preReadWill !== undefined || sources.loadProfileWill !== undefined) && willRecordsList !== null);
      if (willRecordsList === null) {
        console.error("Profile will records could not be read; profile premises are withheld for this turn");
      } else {
        // グループ化は Memory をまたいで行うため、照合の文脈には保存済み claim 全体を渡す（Issue #77）。
        // 代表割り当てと記録の対象範囲は全体で一度だけ計算し、Memory ごとの絞り込みに使い回す
        const allProfileClaims = allMemoriesForTopicContinuity.flatMap((m) => m.profileClaims ?? []);
        const willPlan = willRecordsList.length > 0 ? prepareWillApplication(willRecordsList, allProfileClaims) : null;
        const factsMemories = willPlan
          ? allMemoriesForTopicContinuity.map((m) => ({ ...m, profileClaims: filterClaimsWithWillPlan(m.profileClaims ?? [], willPlan) }))
          : allMemoriesForTopicContinuity;
        const facts = computeProfileFacts(factsMemories, { categoryCurrentEndings: categoryCurrentEndings(willRecordsList) });
        const userTexts = recentUserTexts.length > 0 ? recentUserTexts : [text];
        const selected = selectProfileContext(facts, { userTexts });
        if (selected.core.length + selected.relevant.length > 0) profileContext = selected;
        // 診断のときだけ：選択と同じ入力から、事実ごとに届いたか／なぜ落ちたかを説明する（選択自体・送る内容は変えない）
        if (diagnosticsOn && input.onProfileSelectionExplanation) {
          try {
            input.onProfileSelectionExplanation(explainProfileSelection(facts, { userTexts }));
          } catch (explanationError) {
            console.error("Failed to explain profile selection", explanationError);
          }
        }
      }
    } catch (profileError) {
      console.error("Failed to build profile context", profileError);
    }
    try {
      // 「今回の会話に関係する人物・topicIdだけ」を、既存Retrievalが選んだMemory
      // （retrievedMemories）を起点に特定する（新しいセマンティック検索は作らない。
      // 既にIDBから読み込み済みのallMemoriesForTopicContinuityを再利用するだけで、
      // 追加のIDB読み込みは発生させない）。
      const retrievedIds = new Set(retrievedMemories.map((memory) => memory.id));
      const relevantMemories = allMemoriesForTopicContinuity.filter((memory) => retrievedIds.has(memory.id));
      const relevantGroupingKeys = new Set(
        relevantMemories.flatMap((memory) => (memory.personMentions ?? []).map((mention) => mention.groupingKey))
      );
      const allViews = computePersonViews(allMemoriesForTopicContinuity);
      const views = allViews.filter((view) => relevantGroupingKeys.has(view.groupingKey));
      personViewContext = withResolvedPersonBasicFacts(
        views.length > 0 ? views.slice(0, PERSON_VIEW_CONTEXT_LIMIT) : null,
        allViews,
        allMemoriesForTopicContinuity,
        text,
        recentUserTurnsTexts,
        personAliases
      );
      const relevantTopicIds = [
        ...new Set(relevantMemories.map((memory) => memory.topicId).filter((id): id is string => Boolean(id))),
      ].slice(0, TOPIC_TIMELINE_BUDGET.maxTopics);
      if (relevantTopicIds.length > 0) {
        const timelines = computeTopicTimelines(allMemoriesForTopicContinuity, relevantTopicIds);
        if (timelines.length > 0) topicTimelineContext = timelines;
      }
    } catch (personTopicError) {
      console.error("Failed to build person view / topic timeline context", personTopicError);
    }
    if (flags.memoryGraph()) {
      // 失敗しても空配列（personContext.ts）。この人物のPersonViewは背景に含まれるので二重に送らない
      personGraphContext = selectPersonContextsForTurn(allMemoriesForTopicContinuity, { userText: text, earlierUserTurns: recentUserTurnsTexts.slice(0, -1), excludeConversationId: input.conversationId, alreadyGivenIds: retrievedMemories.map((memory) => memory.id), aliases: personAliases });
      personViewContext = withoutCoveredPersonViews(personViewContext, personGraphContext);
    }
    if (flags.memorySynthesis()) {
      // Memory Synthesis S1（試験・既定OFF）：経緯に、そのテーマのTsumugiの仮説（端末内キャッシュ）を添える。AI呼び出しは無い。失敗時は経緯だけ（synthesisChat.ts）。
      const synthesisTurn = await sources.synthesisContextForTurn(
        allMemoriesForTopicContinuity.filter((memory) => memory.conversationId !== input.conversationId),
        { userText: text, retrievedMemoryIds: retrievedMemories.map((memory) => memory.id) }
      );
      memoryTimelineContext = synthesisTurn.contexts;
      sources.recordSynthesisShown(synthesisTurn.shownIds, input.conversationId);
    } else if (flags.memoryTimeline()) {
      // 失敗しても空配列（会話は通常のRetrievalだけで続く）。今の会話自身のMemoryは、Retrievalと同じく使わない。
      memoryTimelineContext = safeSelectTimelineForTurn(
        allMemoriesForTopicContinuity.filter((memory) => memory.conversationId !== input.conversationId),
        { userText: text, retrievedMemoryIds: retrievedMemories.map((memory) => memory.id) }
      );
    }
  } catch (topicError) {
    if (topicError instanceof StaleVaultTabError) throw topicError;
    console.error("Failed to load topic continuity context", topicError);
  }

  return {
    recentUserTurnsTexts,
    retrievedMemories,
    recentConversation,
    topicContext,
    profileContext,
    ...(refusalNotice ? { refusalNotice } : {}),
    personViewContext,
    topicTimelineContext,
    explicitSearchContext,
    memoryAnalyticsContext,
    broadRecallContext,
    recentNotesContext,
    scheduleContext,
    memoryTimelineContext,
    personGraphContext,
    reflectionTrace,
    memoriesForProvenance,
  };
}

/**
 * /api/chat の本文のうち、過去の文脈の部分（retrievedMemories から contextDedupe まで）。
 * キーの順序と、空のときに送らない規則は、切り出す前の ChatScreen と同じ（JSON の文字列まで同じになる）。
 */
export function chatContextRequestFields(ctx: AssembledChatContext, opts: { generationId?: string; contextDedupe: boolean }): Record<string, unknown> {
  return {
    retrievedMemories: ctx.retrievedMemories,
    ...(ctx.recentConversation ? { recentConversation: ctx.recentConversation } : {}),
    ...(ctx.topicContext ? { topicContext: ctx.topicContext } : {}),
    ...(ctx.profileContext ? { profile: ctx.profileContext } : {}),
    ...(ctx.refusalNotice ? { refusalNotice: ctx.refusalNotice } : {}),
    ...(ctx.personViewContext ? { personView: ctx.personViewContext } : {}),
    ...(ctx.topicTimelineContext ? { topicTimeline: ctx.topicTimelineContext } : {}),
    ...(ctx.explicitSearchContext ? { explicitSearch: ctx.explicitSearchContext } : {}),
    ...(ctx.memoryAnalyticsContext ? { memoryAnalytics: ctx.memoryAnalyticsContext } : {}),
    ...(ctx.broadRecallContext ? { broadRecall: ctx.broadRecallContext } : {}),
    ...(ctx.recentNotesContext ? { recentNotes: { intent: ctx.recentNotesContext.intent, explicit: ctx.recentNotesContext.explicit, notes: ctx.recentNotesContext.notes } } : {}),
    ...(ctx.scheduleContext ? { schedule: ctx.scheduleContext } : {}),
    ...(ctx.memoryTimelineContext.length > 0 ? { memoryTimeline: ctx.memoryTimelineContext } : {}),
    ...(ctx.personGraphContext.length > 0 ? { personContext: ctx.personGraphContext } : {}),
    ...(ctx.preferenceRuleLines && ctx.preferenceRuleLines.length > 0 ? { preferenceRules: ctx.preferenceRuleLines } : {}),
    ...(ctx.preferenceRuleActivated ? { preferenceRuleActivated: true } : {}),
    ...(ctx.preferenceRuleHistory ? { preferenceRuleHistory: ctx.preferenceRuleHistory } : {}),
    ...(ctx.homeQuestionId ? { homeQuestion: ctx.homeQuestionId } : {}),
    ...(opts.generationId ? { debugGenerationId: opts.generationId } : {}),
    ...(opts.contextDedupe ? { contextDedupe: true } : {}),
  };
}
