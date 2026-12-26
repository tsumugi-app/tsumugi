/**
 * クライアント側のCaptureオーケストレーション（MEMORY_ENGINE.md 2.2）。
 * 会話が一往復進むたびに呼ばれ、そのConversationから意味のある単位でMemoryObjectを
 * 複数抽出しうる（1 Conversation = 1 Memoryとは限らない）。
 * まだ他の記憶とは接続しない（Connectは行わない。ROADMAP.md Phase 2のスコープ）。
 */
"use client";

import { beginCaptureDebug, bindCaptureDebug, captureDebugId, observeCapture, observeCaptureSave, type CaptureDebugServer } from "./captureDebug";
import { ulid } from "ulid";
import { commitCaptureResult, putConversation, putCapturedMemoryWithOutbox, type CaptureCommitResult } from "./db";
import { isNoteDerivedMemory } from "./noteMemory";
import { loadUsableMemoryPool } from "./noteMemoryPool";
import { NOTE_SOURCE_TYPE } from "./noteSource";
import type { Source } from "./types";
import { logTimingEvent } from "./debugTimingLog";
import { flushPendingToVault, isReflectionSummary, writeConversationMarkdown, writeMemoryObjectMarkdown, type VaultWritePriority } from "./vault";
import type { ConversationEntryKind } from "./conversationEntryKind";
import { isSameConversation, scoreMemory, KEYWORD_WEIGHT, DEFAULT_LIMIT } from "./retrieval";
import { withVaultWorldRead } from "./vaultWorldLock";
import { SCHEMA_VERSION } from "./types";
import type { Conversation, ConversationTurn, EventTimePrecision, EvidenceQuotePosition, EvidenceSelectionRecord, MemoryObject, MemoryType, Persona, ProfileClaim } from "./types";
import { isValidEventTimePrecision, isValidEventTimeValue } from "./eventTimeResolver";
import { PROFILE_LIMITS, draftsToClaims, mergeProfileClaims, normalizeText, sanitizeStoredProfileClaims, validateProfileCandidates, type ProfileDropReason } from "./profile";
import { REFUSAL_MARKER, draftBlockedByWill, resolveCaptureRefusals, type ProfileWillKind, type ProfileWillRecord } from "./profileWill";
import { householdPersonBlocked, memoryPoolDeliveryView, prepareDeliveryWillPlan, textContainsBlockedClaim } from "./willDelivery";
import {
  PERSON_MEMORY_LIMITS,
  draftsToPersonMentions,
  mergePersonMentions,
  sanitizeStoredPersonMentions,
  validatePersonMentionCandidates,
} from "./person";
import {
  PERSON_FACT_LIMITS,
  draftsToPersonFactClaims,
  mergePersonFactClaims,
  sanitizeStoredPersonFactClaims,
  validatePersonFactCandidates,
} from "./personBasicFacts";
import {
  TOPIC_EVENT_LIMITS,
  draftsToTopicEvents,
  mergeTopicEvents,
  sanitizeStoredTopicEvents,
  validateTopicEventQuotes,
} from "./topicEvent";
import { selectedAiHeaders, type AiRequestOptions } from "./selectedAi";
import { detectMemoryCorrections } from "./correction";
import { turnsForAi } from "./aiReplyOutcome";
import { trustedStatedAt } from "./captureEvidence";
import { buildEvidenceSelectionRecords, fingerprintMapFor, mergeEvidenceSelection, sanitizeStoredEvidencePositions, validateServerEvidenceIndexes } from "./evidenceSelection";
import { headWindowText, validateServerEvidenceExcerpts, VERBATIM_COPY_MAX_CHARS, type EvidenceExcerpt } from "./evidenceExcerpt";

const AI_PROVIDER = "gemini";

function nowISO(): string {
  return new Date().toISOString();
}

/**
 * Entry Type / Persona / Memory Type分離（2026-10-01）：`entryType`は呼び出し元
 * （入口buttonのhandler）が確定時点で知っている値をそのまま渡すoptional引数。
 * personaから逆算しない（禁止パターン：`setPersona(x)`した直後のstateを読んで
 * entryTypeを推測すること）。省略した場合（entry未確定のplaceholder Conversation等）は
 * `entryType: undefined`のまま作られ、History側は`conversationEntryTypeOf`の
 * legacy fallback（persona由来）で扱う。
 */
export function createConversation(persona: Persona, entryType?: ConversationEntryKind): Conversation {
  const timestamp = nowISO();
  return {
    id: ulid(),
    persona,
    entryType,
    startedAt: timestamp,
    turns: [],
    chatProviders: [],
    status: "active",
    memoryObjectIds: [],
    createdAt: timestamp,
    updatedAt: timestamp,
    metadata: {
      id: ulid(),
      schemaVersion: SCHEMA_VERSION,
      source: "ai-capture",
      aiProvider: AI_PROVIDER,
      createdAt: timestamp,
      updatedAt: timestamp,
    },
  };
}

export function appendTurn(conversation: Conversation, turn: ConversationTurn): Conversation {
  return {
    ...conversation,
    turns: [...conversation.turns, turn],
    updatedAt: nowISO(),
  };
}

/** Topic Continuity Phase 1。existingMemoryId（同一Memoryの更新かどうか）とは別の軸。 */
type TopicDecision = "sameTopic" | "newTopic" | "uncertain";

interface ExtractedMemory {
  existingMemoryId?: string;
  topicDecision: TopicDecision;
  sameTopicMemoryId?: string;
  summary: string;
  content: string;
  keywords: string[];
  types: MemoryType[];
  confidence: number;
  /** Time Axis Phase 2（Event Time, v1）。/api/capture参照。 */
  eventTime?: string;
  eventTimePrecision?: EventTimePrecision;
  /**
   * Personal Profile v1（optional）。/api/captureが検証済みの候補を返す。ここでも同じ関数で再検証してから使う
   * （idやslot等はTsumugi側が決定的に付与する）。無い会話では未設定。
   */
  profileClaims?: unknown;
  /**
   * Person Memory v1（optional）。/api/captureが検証済みの候補を返す。ここでも同じ関数で
   * 再検証してから使う（idやgroupingKey等はTsumugi側が決定的に付与する）。無い会話では未設定。
   */
  personMentions?: unknown;
  /**
   * 人物基本事実シート v1（optional）。/api/captureが検証済みの候補を返す。ここでも同じ関数で
   * 再検証してから使う（idやgroupingKey等はTsumugi側が決定的に付与する）。無い会話では未設定。
   */
  personFactClaims?: unknown;
  /**
   * Topic / Current State v1（optional）。/api/captureが検証済みのquote文字列配列を返す。
   * ここでも同じ関数で再検証してから使う（id・topicId等はTsumugi側が決定的に付与する）。
   * topicIdは`resolveTopicId()`の結果（`resolvedTopicId`）が存在する場合のみ付与できる
   * ——topicIdが確定しない候補は、evidence自体は有効でも保存しない（buildTopicEventsFor参照）。
   */
  topicEvents?: unknown;
  /**
   * この記憶の根拠になった、ユーザー発言からの逐語quote（/api/captureが検証済みのものだけ返す）。
   * ここではUser原文との完全一致を再確認し、保存上限を適用してMemoryObject.evidenceQuotesへ保存する
   * （追跡用の付随情報。summary/contentの生成・検証には関与しない）。
   */
  evidenceQuotes?: unknown;
  /**
   * 根拠保存 第1段階（選択レコード）。/api/captureが検証済みevidence indexをadditiveに返す。
   * ここでは再検証し、サーバが返したquote（全文）との整合が取れたindexだけを選択レコードの
   * 材料にする。無い応答（古いサーバ・モック）では選択レコードを付けない（従来どおり）。
   */
  evidenceIndexes?: unknown;
  /**
   * 根拠保存 第2段階ステップA（意味の核の引用）。/api/captureが検証済みindexごとに、
   * 意味の核を含む区間（出典発言内のstart/endとその文字列）をadditiveに返す。
   * ここでは手元の原文とのslice一致を再検証し、一致したものだけを保存quoteとして使う。
   * 無い応答（古いサーバ・モック）では先頭窓の従来どおり。
   */
  evidenceExcerpts?: unknown;
  /**
   * Temporal Phase 1B。/api/captureが、検証済みevidenceのuser turnのtimestampから決めた「ユーザーがその情報を述べた時刻」。
   * ここでは再計算せず、validなUTC ISOで実際のuser turnのtimestampと一致する場合だけ採用する（`trustedStatedAt`）。
   */
  statedAt?: unknown;
}

/** /api/captureが返す、Evidence Boundaryの件数（内容は含まない）。 */
interface CaptureDiagnostics {
  proposed: number;
  accepted: number;
  dropped: number;
}

/**
 * 1回のCaptureの結果の区別。「Captureが正常に完了した」ことと「保存対象があった」ことを混同しない
 * （Capture API・parse等の失敗は、この値ではなく例外として呼び出し元へ伝わる）。
 * - saved：候補が1件以上採用された（一部だけdropされた場合も含む。dropped>0はpartialDropで別途分かる）
 * - empty：AIが候補を1件も提案しなかった（正常に完了し、保存対象が0件）
 * - all-dropped：AIは候補を提案したが、Evidence Boundary等のvalidationで全件dropされた。
 *   「正常に処理済み」とはみなさない（Conversation.statusをcapturedにしない＝再Capture可能なまま残す）
 */
export type CaptureOutcomeKind = "saved" | "empty" | "all-dropped";
export interface CaptureOutcome {
  kind: CaptureOutcomeKind;
  proposed: number;
  dropped: number;
  /** 一部の候補だけがvalidationでdropされたか（kind==="saved"のときだけ意味を持つ）。 */
  partialDrop: boolean;
}

/**
 * 根拠quote 1件の文字数上限（切り出し単位の上限であり、保持契約とは別概念）。
 * 文字数の数え方はコードポイント単位で、訂正側（correction.ts）と共有定数
 * （VERBATIM_COPY_MAX_CHARS）に統一する（根拠保存ステップC。従来はCapture側だけ
 * UTF-16のsliceで数えていた）。
 *
 * 根拠保存 再設計（2026-12-11、保持契約の再確定）：保存件数の上限は撤廃した。
 * 保存済み quote 文字列は採用枠の都合で削除・書き換えせず、12件は用途に応じた
 * 採用上限の暫定値として採用層（evidenceAdoption.ts）が担う。旧設計（保存12件・
 * 再導出可能な複製の退去）との差は、保持対象を再導出可能性で限定しないこと。
 */
const EVIDENCE_QUOTE_STORE_MAX_CHARS = VERBATIM_COPY_MAX_CHARS;

/**
 * 別Conversationからの類似Memory候補の件数上限。retrieval.tsのDEFAULT_LIMIT
 * （通常会話でのRetrieved Memory直接一致の既定件数）とあえて同じ値を使う。
 * Captureのpromptを不必要に肥大化させない一方、既存の「候補は絞って渡す」という
 * このシステム全体の基準と揃えるため。
 */
const CROSS_CONVERSATION_CANDIDATE_LIMIT = DEFAULT_LIMIT;
/**
 * 候補として採用する最低スコア。retrieval.tsのKEYWORD_WEIGHT（キーワード1件一致分の
 * 重み）と同じ値にする＝「summary/contentの文字重なりだけ」ではなく、少なくとも
 * キーワード1件分に相当する関連度が無ければ候補にしない、という保守的な下限。
 * retrieveRelevantMemories()の通常会話向けフィルタ（score > 0）より厳しくしている
 * のは、こちらは「AIに重複統合を検討させる候補」であり、単に関連しているだけの
 * Memoryまで混ぜると、無関係なMemoryとの誤統合や、Captureプロンプトの肥大化を
 * 招きやすいため。
 */
const CROSS_CONVERSATION_MIN_SCORE = KEYWORD_WEIGHT;

/**
 * 現在のConversation以外から、話題が近そうなMemoryを少数だけ探す。
 * retrieval.tsの既存のスコアリング（scoreMemory）をそのまま流用し、新しい
 * アルゴリズム・Embedding・追加のAI呼び出しは一切導入しない。
 * ここで見つけた候補は「AIへの参考情報」に過ぎず、統合するかどうかの判断は
 * 引き続き/api/capture側のAIに委ねる（ここでは一切統合しない）。
 * existingMemoryObjects（このConversationから既に生成済みのMemory）と同じMemoryが
 * 二重に候補へ入らないよう、conversationIdによる除外に加えてid自体でも除外する。
 */
/**
 * Capture Reflection保護（2026-09-23）：Reflection（`isReflectionSummary`、
 * `metadata.source === "system-generated"`）は、別Conversationからの類似候補
 * （relatedMemories）として通常CaptureのexistingMemoryId対象に含めない。
 *
 * 実データで確認された不具合：Reflectionは会話の要約・洞察をAIが独自に統合して
 * 作る記録であり、topicの類似度だけなら通常Memory以上に幅広い会話とマッチしやすい。
 * 除外しないと、無関係な新しいUser発言から生成されたMemory候補が、LLMの
 * existingMemoryId判断によって既存のReflectionへ「UPDATE」として統合され、
 * Reflection本来の内容（content/summary/types）を上書きしてしまう
 * （実例：2026-08-23生成のReflection`01M0Q9P2JNZYFX42RXFHF3JE2X`が、無関係な
 * 2026-09-22のCaptureによって上書きされた）。
 *
 * Reflection自体のRetrieval参照・Reflection生成処理（reflection.ts、
 * /api/reflect）はこの関数の対象外であり、一切変更しない——ここで除外するのは
 * 「通常CaptureのUPDATE候補として提示するかどうか」という一点だけ。
 */
async function findRelatedMemories(
  queryTextRaw: string,
  isOwnMemory: (memory: MemoryObject) => boolean,
  existingMemoryObjects: MemoryObject[]
): Promise<MemoryObject[]> {
  const queryText = queryTextRaw.trim();
  if (!queryText) return [];

  // 利用停止中のメモ由来Memoryは関連候補にも入れない（意思と独立した基礎プール濾過。noteMemory.ts）
  const all = await loadUsableMemoryPool();
  const existingIds = new Set(existingMemoryObjects.map((memory) => memory.id));

  return all
    .filter((memory) => !isReflectionSummary(memory))
    .filter((memory) => !isOwnMemory(memory))
    .filter((memory) => !existingIds.has(memory.id))
    .map((memory) => ({ memory, score: scoreMemory(memory, queryText) }))
    .filter((entry) => entry.score >= CROSS_CONVERSATION_MIN_SCORE)
    .sort((a, b) => b.score - a.score)
    .slice(0, CROSS_CONVERSATION_CANDIDATE_LIMIT)
    .map((entry) => entry.memory);
}

async function findRelatedMemoriesFromOtherConversations(
  conversation: Conversation,
  existingMemoryObjects: MemoryObject[]
): Promise<MemoryObject[]> {
  const queryText = conversation.turns
    .filter((turn) => turn.role === "user")
    .map((turn) => turn.content)
    .join(" ");
  return findRelatedMemories(queryText, (memory) => isSameConversation(memory.conversationId, conversation.id), existingMemoryObjects);
}

/**
 * existingMemoryObjectsは「このConversationから既に生成済みのMemory」を渡す
 * （Vault/IndexedDB全体を毎回渡すことはしない）。relatedMemoryObjectsは、
 * findRelatedMemoriesFromOtherConversations()が見つけた、別Conversation由来の
 * 少数の類似候補。どちらもsummary/keywordsだけの軽量な形に絞って送る（contentは
 * 送らない。トークン節約と、AIに既存Memoryをまるごと書き直させないため）。
 * /api/capture側で、この2つは別のセクションとしてAIへ提示され、区別される。
 * relatedMemoryObjectsは参考情報（話題判定・topicId継承）専用で、UPDATE対象ではない（M1）。
 */
/**
 * Capture Evidence Boundary観測性（2026-09-23、挙動は一切変更しない）：/api/captureが
 * 返す`X-Tsumugi-Evidence`ヘッダ（proposed/accepted/dropped件数、任意でdrop理由ごとの
 * 内訳）を、既存のCapture診断ログ経路（`logTimingEvent`、Capture topicDecision/
 * profileClaimsと同じ仕組み）へそのまま記録するだけの副作用。会話内容・User/Assistant
 * 発言・evidenceQuotes・Memory本文・個人情報は一切渡さない（渡すのは件数と、
 * ハイフン区切りの理由ラベルだけ）。
 *
 * ヘッダが無い・想定外の形式の場合は、既存の実装が無かった場合と同じく単に記録を
 * skipする（例外を投げない）。ヘッダの有無・内容は、Captureの成否・戻り値
 * （`extractMemories`が返すMemory候補の内容）に一切影響しない——この関数の戻り値は
 * 常に`void`で、呼び出し元はこの関数の結果を一切利用しない。
 */
function logEvidenceBoundaryHeader(res: Response): void {
  const header = res.headers.get("X-Tsumugi-Evidence");
  if (!header) return;
  try {
    const params: Record<string, number | string> = {};
    for (const part of header.split(";")) {
      const [key, value] = part.split("=");
      if (!key || value === undefined) continue;
      if (key === "proposed" || key === "accepted" || key === "dropped") {
        const n = Number(value);
        if (Number.isFinite(n)) params[key] = n;
      } else if (key === "dropReasons" && value) {
        // "not-found:1,missing:2" のような形式。理由ラベルごとの件数だけを個別キーへ展開する。
        for (const pair of value.split(",")) {
          const [reason, countStr] = pair.split(":");
          if (!reason || countStr === undefined) continue;
          const count = Number(countStr);
          if (Number.isFinite(count)) params[`drop_${reason}`] = count;
        }
      }
    }
    if (Object.keys(params).length > 0) logTimingEvent("Capture evidenceBoundary", params);
  } catch {
    // 診断目的のヘッダparseであり、失敗してもCapture本体には一切影響させない。
  }
}

/**
 * Person Memory v1観測性（2026-09-23、挙動・判定ロジックは一切変更しない）：/api/captureが
 * 常に返す`X-Tsumugi-Person-Mentions`ヘッダ（kill switchの実際の状態`enabled`、有効時は
 * proposed/accepted/dropped、`PersonMentionDropReason`ごとの内訳、およびrelationの
 * groundingに失敗しPersonMention自体は採用しつつrelationだけ取り除いた件数
 * `relationStripped`）を、
 * `logEvidenceBoundaryHeader`と同じ仕組みでそのまま記録するだけの副作用。会話内容・
 * User/Assistant発言・quote・displayName・Memory本文・個人情報は一切渡さない
 * （渡すのは件数と、既存のdrop理由ラベルだけ）。disabled時（enabled=0）もヘッダは
 * 常に返るため、kill switchが意図せず無効化されていないかを、常にログから確認できる。
 *
 * ヘッダが無い・想定外の形式の場合は記録をskipする（例外を投げない）。ヘッダの有無・内容は、
 * Captureの成否・戻り値に一切影響しない——この関数の戻り値は常に`void`で、
 * 呼び出し元はこの関数の結果を一切利用しない。
 */
function logPersonMentionsHeader(res: Response): void {
  const header = res.headers.get("X-Tsumugi-Person-Mentions");
  if (!header) return;
  try {
    const params: Record<string, number | string> = {};
    for (const part of header.split(";")) {
      const [key, value] = part.split("=");
      if (!key || value === undefined) continue;
      if (key === "enabled" || key === "proposed" || key === "accepted" || key === "dropped" || key === "relationStripped") {
        const n = Number(value);
        if (Number.isFinite(n)) params[key] = n;
      } else if (key === "dropReasons" && value) {
        // "quote:1,displayName:1" のような形式。理由ラベル（PersonMentionDropReasonの値）
        // ごとの件数だけを個別キーへ展開する。
        for (const pair of value.split(",")) {
          const [reason, countStr] = pair.split(":");
          if (!reason || countStr === undefined) continue;
          const count = Number(countStr);
          if (Number.isFinite(count)) params[`drop_${reason}`] = count;
        }
      }
    }
    if (Object.keys(params).length > 0) logTimingEvent("Capture personMentions", params);
  } catch {
    // 診断目的のヘッダparseであり、失敗してもCapture本体には一切影響させない。
  }
}

/**
 * Topic / Current State v1観測性（挙動・判定ロジックは一切変更しない）：/api/captureが
 * 常に返す`X-Tsumugi-Topic-Events`ヘッダ（kill switchの実際の状態`enabled`、有効時は
 * proposed/accepted/dropped、`TopicEventDropReason`ごとの内訳）を、`logPersonMentionsHeader`
 * と同じ仕組みでそのまま記録するだけの副作用。会話内容・quote本文は一切渡さない
 * （渡すのは件数と、既存のdrop理由ラベルだけ）。disabled時（enabled=0）もヘッダは
 * 常に返るため、kill switchが意図せず無効化されていないかを、常にログから確認できる。
 *
 * ヘッダが無い・想定外の形式の場合は記録をskipする（例外を投げない）。ヘッダの有無・内容は、
 * Captureの成否・戻り値に一切影響しない——この関数の戻り値は常に`void`で、
 * 呼び出し元はこの関数の結果を一切利用しない。
 */
function logTopicEventsHeader(res: Response): void {
  const header = res.headers.get("X-Tsumugi-Topic-Events");
  if (!header) return;
  try {
    const params: Record<string, number | string> = {};
    for (const part of header.split(";")) {
      const [key, value] = part.split("=");
      if (!key || value === undefined) continue;
      if (key === "enabled" || key === "proposed" || key === "accepted" || key === "dropped") {
        const n = Number(value);
        if (Number.isFinite(n)) params[key] = n;
      } else if (key === "dropReasons" && value) {
        // "quote:1,not-user:1" のような形式。理由ラベル（TopicEventDropReasonの値）
        // ごとの件数だけを個別キーへ展開する。
        for (const pair of value.split(",")) {
          const [reason, countStr] = pair.split(":");
          if (!reason || countStr === undefined) continue;
          const count = Number(countStr);
          if (Number.isFinite(count)) params[`drop_${reason}`] = count;
        }
      }
    }
    if (Object.keys(params).length > 0) logTimingEvent("Capture topicEvents", params);
  } catch {
    // 診断目的のヘッダparseであり、失敗してもCapture本体には一切影響させない。
  }
}

/** /api/capture answered with an error: the status decides what happens next */
export class CaptureRequestError extends Error {
  constructor(public readonly status: number) { super(`capture request failed with status ${status}`); this.name = "CaptureRequestError"; }
}

type ExtractionResult = { memories: ExtractedMemory[]; diagnostics?: CaptureDiagnostics; /** the AI that made them */ aiProvider?: string; /** サーバー側の門の集計（診断オプトイン時のみサーバーが返す。件数と理由だけ） */ serverProfile?: { proposed: number; dropped: Partial<Record<ProfileDropReason, number>> } };

async function extractMemories(
  persona: Persona,
  turns: ConversationTurn[],
  existingMemoryObjects: MemoryObject[],
  relatedMemoryObjects: MemoryObject[],
  debugId?: string,
  signal?: AbortSignal,
  onRequestSent?: () => void,
  ai?: AiRequestOptions,
  // 由来の明示（入り口再編・単位3）。"note" のときサーバはメモ本文として扱い、
  // 人物・話題イベントの形成指示を付けない（前提形成は有効。2026-12-22）。
  origin?: "note",
  // ホーム前提質問への回答として始まった会話だけ：質問ID。サーバは前提候補を
  // 積極検討する指示を添える（検証は従来どおり）。
  homeQuestionId?: string
): Promise<ExtractionResult> {
  // an automatic run: no usable key at this moment, no request. The mark makes the server refuse too, so its own key is never used.
  // the AI the user chose, with its own key only; nothing is sent if the choice changed since the run began (`ai.provider`)
  const { provider: aiProvider, headers: keyHeaders } = await selectedAiHeaders(ai);
  const toRef = (memory: MemoryObject) => ({
    id: memory.id,
    summary: memory.summary,
    keywords: memory.keywords,
  });
  // TEMP-TEST：20〜40秒の異常遅延の原因切り分け用。原因調査が終わり次第削除すること。
  console.log(`[Capture] request:start`);
  logTimingEvent("Capture request:start");
  observeCapture(debugId, e => { e.phase = "request-sent"; });
  onRequestSent?.();
  const res = await fetch("/api/capture", {
    method: "POST",
    signal,
    headers: {
      "Content-Type": "application/json",
      ...keyHeaders,
    },
    body: JSON.stringify({
      persona,
      ...(origin ? { origin } : {}),
      ...(homeQuestionId ? { homeQuestion: homeQuestionId } : {}),
      turns,
      ...(debugId ? { captureDebug: true } : {}),
      existingMemories: existingMemoryObjects.map(toRef),
      // 関連Memory候補はid + summaryだけを渡す（keywordsは渡さない。Memory Boundary：他の会話のkeywordsを語彙の出典にさせない）。
      relatedMemories: relatedMemoryObjects.map((memory) => ({ id: memory.id, summary: memory.summary })),
    }),
  });
  if (!res.ok) {
    observeCapture(debugId, e => { e.phase = `api-failed HTTP ${res.status}`; });
    if (debugId) {
      try {
        const failure = await res.clone().json() as { captureDebug?: CaptureDebugServer };
        observeCapture(debugId, e => { e.server = failure.captureDebug; });
      } catch { /* Non-JSON errors do not change the existing exception. */ }
    }
    throw new CaptureRequestError(res.status);
  }
  logEvidenceBoundaryHeader(res);
  logPersonMentionsHeader(res);
  logTopicEventsHeader(res);
  const data = (await res.json()) as { memories: ExtractedMemory[]; diagnostics?: Partial<CaptureDiagnostics>; captureDebug?: CaptureDebugServer };
  observeCapture(debugId, e => { e.server = data.captureDebug; e.phase = "api-response"; });
  const d = data.diagnostics;
  const diagnostics =
    d && typeof d.proposed === "number" && typeof d.accepted === "number"
      ? { proposed: d.proposed, accepted: d.accepted, dropped: typeof d.dropped === "number" ? d.dropped : 0 }
      : undefined;
  // サーバー側の門の集計は、診断（captureDebug）に含まれるときだけ拾う。形が想定外なら観測なし（従来どおり）。
  const serverProfileRaw = data.captureDebug?.profile;
  const serverProfile =
    serverProfileRaw && typeof serverProfileRaw.proposed === "number" && serverProfileRaw.dropped && typeof serverProfileRaw.dropped === "object"
      ? { proposed: serverProfileRaw.proposed, dropped: Object.fromEntries(Object.entries(serverProfileRaw.dropped).filter(([, v]) => typeof v === "number")) as Partial<Record<ProfileDropReason, number>> }
      : undefined;
  return { memories: data.memories ?? [], diagnostics, aiProvider, ...(serverProfile ? { serverProfile } : {}) };
}

/** Capture が検出した、本人の保存拒否（「覚えないで」等）から作る意思記録の入力。永続化は呼び出し元の責務。 */
export interface ProfileWillRefusalInput {
  kind: ProfileWillKind;
  slot?: string;
  category?: string;
  anchorTerms: string[];
  sourceConversationId?: string;
}

export interface CaptureResult {
  /**
   * 着地前確認（単位4-5）：AIへ送った材料のうちメモ由来MemoryのID
   * （関連候補＋既存Memory）。着地txで照合し、生成中に無効化されていたら
   * 結果全体を着地させない（commitCaptureResult の relatedNoteCandidateIds）。
   */
  relatedNoteCandidateIds: string[];
  conversation: Conversation;
  /** 今回のCaptureで新規作成 or 更新されたMemoryのみ（既存Memoryのうち触れられなかったものは含まない）。 */
  memoryObjects: MemoryObject[];
  /** 正常0件／候補が全dropされた、を区別するための結果（呼び出し元UIの表示・statusの判断用）。 */
  outcome: CaptureOutcome;
  /** 今回の会話で検出した保存拒否（該当 claim は保存されていない）。呼び出し元が意思記録として永続化する。 */
  profileWillRefusals?: ProfileWillRefusalInput[];
}

/**
 * existingMemoryObjectsは、呼び出し元がこのConversationについて把握している
 * MemoryObjectの一覧（conversation.memoryObjectIdsに対応する実体）を渡す。
 * ここではVault/IndexedDB全件を検索・再取得することはしない。
 *
 * 戻り値のConversation.memoryObjectIdsは「そのConversationから新規生成された
 * MemoryのID一覧」を意味する（MemoryObject.conversationIdという単一の血統情報と
 * 意味を一致させる）。既存Memoryの更新では、更新対象のMemoryのidをmemoryObjectIdsへ追加しない。
 * なお、更新（UPDATE）の対象になるのは、existingMemoryObjects（このConversation自身のMemory）
 * だけ。別Conversation由来のMemoryは、内容を書き換えられることは決してない（M1）。
 */
/**
 * Capture中核の由来一般化（入り口再編・単位3）。会話由来とメモ由来で抽出・
 * Evidence Boundary・意思適用・着地前の組み立てを共有し、由来によって
 * 変えるのは次の点だけに限定する：
 * - Memoryの血統（conversationId か、sourceId＋metadata.sourceType="note"＋
 *   sourceDetail複写か）。メモ由来は conversationId を持たない
 * - 既存MemoryのUPDATE可否。メモは世代交代（新規作成＋正の集合の入れ替え）
 *   であり、旧世代を上書きしないため UPDATE 対象は常に空
 * - 前提・人物・話題イベントの形成。メモ由来は前提形成のみ有効で、人物・話題は後続開発
 * - 本文中の保存拒否表現からの意思形成。メモ本文は引用等を含みうるため
 *   v1 では行わない（既存の意思記録の適用は行う）
 * - 訂正リンク検出。メモ由来Memoryは訂正の対象にも起点にもしない
 */
export type CaptureOrigin = { kind: "conversation" } | { kind: "note"; sourceId: string };
interface CaptureCoreOptions {
  origin: CaptureOrigin;
  /** Memory.date（記録日時）。会話は startedAt、メモは作成日時。出来事の日時とは分ける */
  memoryDate: string;
  /** 前提形成（メモ由来でも有効）。 */
  formProfile: boolean;
  /** 人物・人物基本事実・話題イベント形成（メモ由来では無効）。 */
  formPersonTopic: boolean;
  detectRefusals: boolean;
  detectCorrections: boolean;
}

export interface NoteCaptureResult {
  memoryObjects: MemoryObject[];
  outcome: CaptureOutcome;
  /** 着地前確認（単位4-5）：AIへ送った他メモ由来の関連候補ID。着地txで照合する */
  relatedNoteCandidateIds: string[];
}

/**
 * メモ（書き留める）本文のCapture。保存確定した本文（呼び出し元がIDB保存完了を
 * 確認した Source）を対象とし、編集中の未確定本文は受け取らない。着地
 * （commitNoteCaptureResult）は呼び出し元の責務で、ここでは保存しない。
 * 関連候補・意思適用は会話Captureと同じ作法（利用停止中のメモ由来Memoryは
 * 候補に入らず、意思が読めない間は過去の記録を材料にしない）。
 */
export async function captureNote(
  source: Source,
  options?: { signal?: AbortSignal; onRequestSent?: () => void; profileWill?: ProfileWillRecord[]; profileWillUnavailable?: boolean } & AiRequestOptions
): Promise<NoteCaptureResult> {
  // 中核へ渡す対象は「本人の発言1件」として表す。id・status・memoryObjectIds は
  // 中核の会話用経路（前提形成・拒否検出・終了状態）でのみ使われ、メモ由来では
  // いずれも無効化されるため、血統に混ざることはない（CaptureCoreOptions参照）。
  // 発言時刻は最終編集時刻（本文が確定した時刻）。記録日時は作成日時を使う。
  const subject: Conversation = {
    ...createConversation("analyst"),
    id: source.id,
    startedAt: source.createdAt,
    turns: [{ role: "user", content: source.content, timestamp: source.updatedAt }],
  };
  const relatedMemoryObjects = await withVaultWorldRead(() =>
    findRelatedMemories(source.content, (memory) => memory.sourceId === source.id, [])
  );
  let relatedForExtraction = relatedMemoryObjects;
  if (options?.profileWillUnavailable) {
    relatedForExtraction = [];
  } else if ((options?.profileWill ?? []).some((r) => r.status === "active")) {
    const willPlan = prepareDeliveryWillPlan(options?.profileWill ?? [], relatedMemoryObjects);
    relatedForExtraction = memoryPoolDeliveryView(relatedMemoryObjects, willPlan).filter((memory) => !textContainsBlockedClaim(memory.summary, willPlan));
  }
  const extraction = await extractMemories("analyst", subject.turns, [], relatedForExtraction, undefined, options?.signal, options?.onRequestSent, { provider: options?.provider, requireUserKey: options?.requireUserKey }, "note");
  const result = await withVaultWorldRead(() =>
    captureConversationImpl(subject, [], relatedForExtraction, extraction, undefined, options?.profileWillUnavailable ? null : (options?.profileWill ?? []), [], {
      origin: { kind: "note", sourceId: source.id },
      memoryDate: source.createdAt,
      formProfile: true,
      formPersonTopic: false,
      detectRefusals: false,
      detectCorrections: false,
    })
  );
  return { memoryObjects: result.memoryObjects, outcome: result.outcome, relatedNoteCandidateIds: result.relatedNoteCandidateIds };
}

/**
 * Vault境界の安全性（H4対応）：Memory World（他Conversation由来の類似Memory探索を含む）を
 * 読むため、共有ロック＋epoch確認で包んだ公開版。実処理は`captureConversationImpl`
 * （ロックを取得しない内部専用版）に committed。このImpl版は、既にロックを保持している
 * 呼び出し元（今のところ無い）から直接呼べるよう分離してある（デッドロック回避の原則、
 * vaultWorldLock.ts参照）。
 */
export async function captureConversation(
  conversation: Conversation,
  existingMemoryObjects: MemoryObject[],
  options?: { signal?: AbortSignal; onRequestSent?: () => void; profileWill?: ProfileWillRecord[]; profileWillUnavailable?: boolean } & AiRequestOptions
): Promise<CaptureResult> {
  const debugId = beginCaptureDebug(conversation);
  try {
    // The Vault world lock is held for the reads and for building the result, never during the AI call, so a slow answer does not hold up a Vault switch.
    // A switch in the meantime is seen by the second lock's epoch check (another tab) or waits for this tracked task (this tab).
    const ownMemoryObjects = existingMemoryObjects.filter((memory) => isSameConversation(memory.conversationId, conversation.id));
    const relatedMemoryObjects = await withVaultWorldRead(() => findRelatedMemoriesFromOtherConversations(conversation, ownMemoryObjects));
    // 意思適用（ラインC段階1）：意思が読めない間は過去の記録を形成の材料にしない。
    // 読める場合は前提範囲のビュー（遮断 claim・関係表示を除いた形）だけを渡し、
    // 遮断 claim の言明を含む要約の記録は関連情報から外す。同じ話題の記録本体の
    // 形成利用の停止は話題範囲（段階4）であり、ここでは止めない。
    let relatedForExtraction = relatedMemoryObjects;
    if (options?.profileWillUnavailable) {
      relatedForExtraction = [];
    } else if ((options?.profileWill ?? []).some((r) => r.status === "active")) {
      const willPlan = prepareDeliveryWillPlan(options?.profileWill ?? [], [...ownMemoryObjects, ...relatedMemoryObjects]);
      relatedForExtraction = memoryPoolDeliveryView(relatedMemoryObjects, willPlan).filter((memory) => !textContainsBlockedClaim(memory.summary, willPlan));
    }
    const extraction = await extractMemories(conversation.persona, turnsForAi(conversation.turns), ownMemoryObjects, relatedForExtraction, debugId, options?.signal, options?.onRequestSent, { provider: options?.provider, requireUserKey: options?.requireUserKey }, undefined, conversation.homeQuestion?.id);
    // 保存時の拒否チェック（グループ単位）は未濾過の claim 文脈で行う。AI へ渡す関連情報は
    // 上の濾過ビューだが、濾過で claim が消えると、共有グループ経由で届くはずの拒否が
    // 保存時に届かず、拒否された前提が再保存される（再形成経路）。この文脈はローカルの
    // 照合にだけ使い、AI リクエストには含めない。
    const profileWillGroupContext = [...ownMemoryObjects, ...relatedMemoryObjects].flatMap((memory) => memory.profileClaims ?? []);
    return await withVaultWorldRead(() => captureConversationImpl(conversation, ownMemoryObjects, relatedForExtraction, extraction, debugId, options?.profileWillUnavailable ? null : (options?.profileWill ?? []), profileWillGroupContext));
  } catch (error) {
    observeCapture(debugId, e => { e.phase += "; capture-failed"; });
    throw error;
  }
}

async function captureConversationImpl(
  conversation: Conversation,
  existingMemoryObjectsArg: MemoryObject[],
  relatedMemoryObjects: MemoryObject[],
  extraction: ExtractionResult,
  debugId?: string,
  // null は「意思記録が読み取れなかった」：Profile claim を保存しない側に倒す（fail-closed）
  profileWillRecords: ProfileWillRecord[] | null = [],
  // 保存時チェック用の未濾過 claim 文脈。relatedMemoryObjects は AI 提示用の濾過ビューであり、
  // ここから文脈を作ると遮断 claim が消えてグループ単位の拒否が保存時に届かない。
  profileWillGroupContextArg?: ProfileClaim[],
  core: CaptureCoreOptions = {
    origin: { kind: "conversation" },
    memoryDate: conversation.startedAt,
    formProfile: true,
    formPersonTopic: true,
    detectRefusals: true,
    detectCorrections: true,
  }
): Promise<CaptureResult> {
  // 契約の強制（M1の三重目の防御）：existingMemoryObjectsは「このConversation自身から既に生成済みのMemory」だけ。
  // 現在の唯一の呼び出し元は空配列を渡す（会話境界のCaptureは1回だけ）ため通常は何も除外されないが、将来の呼び出し元が
  // 別Conversation由来のMemoryを誤って渡しても、UPDATE対象にもLLMへの「更新可能」提示にもならないよう、ここで必ず絞る。
  // メモ由来は世代交代であり旧世代をUPDATEしない（単位3）。UPDATE対象は常に空にする。
  const existingMemoryObjects = core.origin.kind === "note"
    ? []
    : existingMemoryObjectsArg.filter((memory) => isSameConversation(memory.conversationId, conversation.id));
  const { memories: extracted, diagnostics } = extraction;
  const timestamp = nowISO();
  // Memory UPDATE破壊の停止（M1、2026-09-25）：UPDATE（content/summary/keywords/typesの置換）の
  // 対象にできるのは、このConversation自身から既に生成済みのMemory（existingMemoryObjects）だけ。
  // 別Conversation由来の類似候補（relatedMemoryObjects）は「参考情報」であり、UPDATE対象にしない。
  // 以前は両方を1つのMapへマージしており、LLMが関連候補のidをexistingMemoryIdに指定すると、
  // 過去のConversationのMemoryが、summary/keywordsしか見ていないLLMの出力で全置換され、
  // 過去の詳細が永久に失われていた（実データに近い入力で、ほぼ毎回この経路になることを確認）。
  // 別Conversationで新しく得た情報は、同じ人物・同じ話題であっても、常に新しいMemoryとして保存する。
  const updatableById = new Map(existingMemoryObjects.map((memory) => [memory.id, memory]));
  // topicIdの継承（sameTopicMemoryId）には、関連候補も引き続き使う（参照するだけで、書き込まない）。
  const topicRefById = new Map([...existingMemoryObjects, ...relatedMemoryObjects].map((memory) => [memory.id, memory]));

  // newlyCreatedIdsには、このConversationから今回実際に新規作成されたMemoryのidだけを
  // 集める（既存Memoryの更新は一切含めない）。conversation.memoryObjectIdsの意味を「そのConversationから
  // 新規生成されたMemoryのID一覧」に統一するため（MemoryObject.conversationIdという
  // 単一の血統情報と、意味を一致させる）。
  const newlyCreatedIds: string[] = [];

  // Topic Continuity Phase 1：existingMemoryId（同一Memoryの更新かどうか）とは独立に
  // topicIdを解決する。「弱い関連を無理にsameTopicにしない」「空白を勝手に埋めない」
  // という方針から：
  // - sameTopic：対象候補が既にtopicIdを持っていればそれを継承する。対象候補が
  //   まだtopicIdを持たない場合、既存Memory（対象候補）側へは一切書き戻さず
  //   （Phase 1では過去Memoryへのbackfillをしない。10/11の制約通り）、新しいtopicIdを
  //   この新規/更新Memory側にだけ発行する。
  // - newTopic：新しいtopicIdを発行する（今後sameTopicの対象として機能しうる）。
  // - uncertain：新規にtopicIdを発行しない（安全側。理由は実装報告参照）。ただし
  //   更新対象（existing）が既にtopicIdを持っていた場合、今回の判定がuncertainだった
  //   というだけの理由でそれを消さない（維持する）。
  function resolveTopicId(item: ExtractedMemory, existing: MemoryObject | undefined): string | undefined {
    if (item.topicDecision === "sameTopic") {
      // sameTopicMemoryIdが無く、代わりにexistingMemoryIdが別Conversation由来の候補を指していた場合
      // （関連候補を「更新してよい」と誤解した出力）も、同じ話題の続きという意図として、そのidから
      // topicIdを継承する。この場合もUPDATEはしない（新規Memoryとして保存される）。
      const refId = item.sameTopicMemoryId ?? item.existingMemoryId;
      const target = refId ? topicRefById.get(refId) : undefined;
      if (target?.topicId) return target.topicId;
      return ulid();
    }
    if (item.topicDecision === "newTopic") {
      return ulid();
    }
    return existing?.topicId;
  }

  // Time Axis Phase 2（Event Time, v1）：existingMemoryId・topicDecisionとは独立に
  // eventTime/eventTimePrecisionを解決する。「過剰なUPDATE判定Engineは作らない、
  // v1ではfail-safeを優先する」という方針から、既存Memory（更新対象）が既にeventTimeを
  // 持っている場合、今回の抽出結果が別の出来事（次回の予定等）を指している可能性がある
  // ため、常に既存の値を維持し一切上書きしない（「同じ出来事をより正確に表しているか」を
  // ここで判定するロジックは追加しない）。既存に無く今回分かった場合にのみ新しく設定する。
  // どちらの値も、precisionと矛盾しない形式かを検証してから採用する（無条件castしない）。
  function resolveEventTime(
    item: ExtractedMemory,
    existing: MemoryObject | undefined
  ): { eventTime?: string; eventTimePrecision?: EventTimePrecision } {
    if (existing?.eventTime && existing?.eventTimePrecision) {
      return { eventTime: existing.eventTime, eventTimePrecision: existing.eventTimePrecision };
    }
    if (
      item.eventTime &&
      isValidEventTimePrecision(item.eventTimePrecision) &&
      isValidEventTimeValue(item.eventTime, item.eventTimePrecision)
    ) {
      return { eventTime: item.eventTime, eventTimePrecision: item.eventTimePrecision };
    }
    return {};
  }

  // TEMP-TEST：Topic Continuity Phase 1の判定結果を観測するためだけのログ。
  // 本文・summary・keywords・topicId自体は出さない（列挙値と件数のみ）。
  const candidateCount = existingMemoryObjects.length + relatedMemoryObjects.length;

  // Personal Profile v1：候補を、この会話のユーザー発言に対して再検証し（サーバーの検証と同じ関数）、Tsumugi側で
  // id・slot・statedAt・sourceConversationId・recordedAt等を確定する。1回のCapture全体で最大perCapture件。
  const fallbackStatedAt = conversation.turns.find((turn) => turn.role === "user" && !Number.isNaN(Date.parse(turn.timestamp)))?.timestamp ?? conversation.startedAt;
  // 意思のグループ単位の照合（Issue #77）の文脈：この Capture から見える保存済み claim（自分の会話の既存 Memory と関連 Memory）。
  // 保存時の遮断も、配送時の適用と同じ前提グループ単位で届くようにするためのもの（見える範囲外のグループは配送時に塞ぐ）。
  const profileWillGroupContext = profileWillGroupContextArg ?? [...existingMemoryObjects, ...relatedMemoryObjects].flatMap((memory) => memory.profileClaims ?? []);
  let profileBudget = PROFILE_LIMITS.perCapture;
  let profileProposed = 0;
  let profileAccepted = 0;
  // 観測用（デバッグ記録にだけ使う集計。claim の本文・quote は集めない）
  const profileGateDropped: Partial<Record<ProfileDropReason, number>> = {};
  let profileWillBlocked = 0;
  // 観測用：この Capture で新たに受理した claim の id と、そのうち同じ会話の保存拒否で外れた件数。
  // 拒否の解決はデバッグ記録より後に走るため、受理件数の確定はそちらに合わせる（下の記録箇所を参照）。
  const profileAcceptedClaimIds = new Set<string>();
  let profileRefusalRemoved = 0;
  function buildProfileClaimsFor(item: ExtractedMemory) {
    if (!core.formProfile) return [];
    if (profileWillRecords === null) return [];
    if (item.profileClaims === undefined) return [];
    const validated = validateProfileCandidates(item.profileClaims, {
      evidenceUserTurns: evidenceScopeTurnsFor(item),
      turns: conversation.turns,
      maxItems: Math.min(PROFILE_LIMITS.perMemoryItem, Math.max(0, profileBudget)),
      fallbackStatedAt,
    });
    profileProposed += validated.proposed;
    profileAccepted += validated.drafts.length;
    profileBudget -= validated.drafts.length;
    for (const reason of Object.keys(validated.dropped) as ProfileDropReason[]) {
      profileGateDropped[reason] = (profileGateDropped[reason] ?? 0) + (validated.dropped[reason] ?? 0);
    }
    const claims = draftsToClaims(validated.drafts, { conversationId: conversation.id, recordedAt: timestamp, newId: ulid });
    // 本人の意思（保存拒否・撤回）：一致する claim は保存しない（読み取り時適用と合わせて二重に守る）
    if (profileWillRecords.length === 0) {
      for (const c of claims) profileAcceptedClaimIds.add(c.id);
      return claims;
    }
    const kept = claims.filter((c) => !draftBlockedByWill(profileWillRecords, c, profileWillGroupContext));
    profileWillBlocked += claims.length - kept.length;
    profileAccepted -= claims.length - kept.length;
    for (const c of kept) profileAcceptedClaimIds.add(c.id);
    return kept;
  }

  // Person Memory v1：Profileと同じ二重検証パターン（サーバーの検証結果を、クライアントで
  // 同じ関数を使って再検証してからid・groupingKey等をTsumugi側で確定する）。
  let personBudget = PERSON_MEMORY_LIMITS.perCapture;
  let personProposed = 0;
  let personAccepted = 0;
  function buildPersonMentionsFor(item: ExtractedMemory) {
    if (!core.formPersonTopic) return []; // メモ由来では人物形成はしない（後続開発）
    if (item.personMentions === undefined) return [];
    const validated = validatePersonMentionCandidates(item.personMentions, {
      evidenceUserTurns: evidenceScopeTurnsFor(item),
      turns: conversation.turns,
      maxItems: Math.min(PERSON_MEMORY_LIMITS.perMemoryItem, Math.max(0, personBudget)),
      fallbackStatedAt,
    });
    personProposed += validated.proposed;
    personAccepted += validated.drafts.length;
    personBudget -= validated.drafts.length;
    return draftsToPersonMentions(validated.drafts, { conversationId: conversation.id, recordedAt: timestamp, newId: ulid });
  }

  // 人物基本事実シート v1：Person Memoryと同じ二重検証パターン。本人の意思については、
  // 明示拒否・撤回で遮断された人物（旧形式は関係全体、新形式は対象人物だけ）と話題範囲の人物対象（person-background／
  // person-topic）に当たる基本事実は保存しない。前提パネルの反映スイッチ（refuse-use）は
  // 前提のみに効くため、基本事実の保存・配送には連動しない。意思が読めない間は保存しない側に倒す
  // （Profile claimと同じfail-closed。配送時の遮断と合わせて二重に守る）。
  let personFactBudget = PERSON_FACT_LIMITS.perCapture;
  let personFactProposed = 0;
  let personFactAccepted = 0;
  function buildPersonFactClaimsFor(item: ExtractedMemory) {
    if (!core.formPersonTopic) return []; // メモ由来では人物形成はしない（後続開発）
    if (profileWillRecords === null) return [];
    if (item.personFactClaims === undefined) return [];
    const validated = validatePersonFactCandidates(item.personFactClaims, {
      evidenceUserTurns: evidenceScopeTurnsFor(item),
      turns: conversation.turns,
      maxItems: Math.min(PERSON_FACT_LIMITS.perMemoryItem, Math.max(0, personFactBudget)),
      fallbackStatedAt,
    });
    personFactProposed += validated.proposed;
    personFactBudget -= validated.drafts.length;
    const claims = draftsToPersonFactClaims(validated.drafts, { conversationId: conversation.id, recordedAt: timestamp, newId: ulid });
    if (profileWillRecords.length === 0) {
      personFactAccepted += claims.length;
      return claims;
    }
    const willPlan = prepareDeliveryWillPlan(profileWillRecords, []);
    const kept = claims.filter(
      (c) =>
        !householdPersonBlocked(willPlan, c) &&
        !willPlan.topic.persons.some(
          (person) =>
            c.groupingKey === person.personKey ||
            person.confirmedNames.some((n) => n.normalize("NFKC").replace(/\s+/g, "") === c.displayName.normalize("NFKC").replace(/\s+/g, ""))
        )
    );
    personFactAccepted += kept.length;
    return kept;
  }

  // Topic / Current State v1：Profile/Person Memoryと同じ二重検証パターンに加え、
  // 「resolvedTopicIdが存在する場合のみ保存する」という決定的なゲートを持つ
  // （topicEvent.ts参照）。topicIdが確定しない（Topic Continuityがuncertainと判定した）
  // 候補は、quote自体は有効でも一切保存しない——無差別なTopicEvent化を防ぐ主機構。
  let topicBudget = TOPIC_EVENT_LIMITS.perCapture;
  let topicProposed = 0;
  let topicAccepted = 0;
  function buildTopicEventsFor(item: ExtractedMemory, resolvedTopicId: string | undefined) {
    if (!core.formPersonTopic) return []; // メモ由来では話題イベント形成はしない（後続開発）
    if (item.topicEvents === undefined) return [];
    if (resolvedTopicId === undefined) return [];
    const validated = validateTopicEventQuotes(item.topicEvents, {
      evidenceUserTurns: evidenceScopeTurnsFor(item),
      turns: conversation.turns,
      maxItems: Math.min(TOPIC_EVENT_LIMITS.perMemoryItem, Math.max(0, topicBudget)),
      fallbackStatedAt,
    });
    topicProposed += validated.proposed;
    topicAccepted += validated.drafts.length;
    topicBudget -= validated.drafts.length;
    return draftsToTopicEvents(validated.drafts, { topicId: resolvedTopicId, conversationId: conversation.id, recordedAt: timestamp, newId: ulid });
  }

  // Server resolves whole original User messages. Exact equality preserves whitespace.
  // 根拠保存 再設計（2026-12-11）：保存件数の上限は無い（全 quote 文字列を保持する）。
  // 1件200字の切り出し上限だけが残り、用途別の採用上限は採用層が担う。
  const userTurnsEvidence = conversation.turns.filter(turn => turn.role === "user");
  const originalUserMessages = new Set(userTurnsEvidence.map(turn => turn.content));

  // 根拠保存 第1段階（選択レコード）：検証済み index の再検証。サーバ応答に無い・壊れている
  // 場合は undefined（選択レコードを付けない＝従来どおり）。quote の保存には影響しない。
  function validatedIndexesFor(item: ExtractedMemory): number[] | undefined {
    return validateServerEvidenceIndexes(item.evidenceIndexes, userTurnsEvidence.length);
  }

  // 構造化候補のquote根拠範囲：そのMemoryのevidence発言＋前後1件のuser発言
  // （質問回答・訂正前後の文脈を失わないため。前後1件は暫定：0件だと隣の発言に
  // あるquoteが落ち、広げると別話題の発言まで根拠になる）。evidence indexが
  // 得られない場合は空配列を返し、検証器は根拠を確認できない構造化候補を
  // 確定事実として採用しない（drop理由 "evidence-scope"）。Memory本文と
  // evidence発言そのものはこの経路では失われない。
  function evidenceScopeTurnsFor(item: ExtractedMemory): ConversationTurn[] {
    const indexes = validatedIndexesFor(item);
    if (!indexes || indexes.length === 0) return [];
    const scope = new Set<number>();
    for (const index of indexes) {
      scope.add(index - 1);
      scope.add(index);
      scope.add(index + 1);
    }
    const turns = [...scope].sort((a, b) => a - b)
      .map((index) => userTurnsEvidence[index])
      .filter((turn): turn is ConversationTurn => turn !== undefined);
    return turns;
  }

  function buildEvidenceQuotesFor(item: ExtractedMemory, validatedIndexes: number[] | undefined, excerpts: Map<number, EvidenceExcerpt>): { quotes: string[]; quoteIndexes: (number | undefined)[]; quoteSpans: ({ start: number; end: number } | undefined)[] } {
    if (!Array.isArray(item.evidenceQuotes)) return { quotes: [], quoteIndexes: [], quoteSpans: [] };
    const out: string[] = [];
    const quoteIndexes: (number | undefined)[] = [];
    const quoteSpans: ({ start: number; end: number } | undefined)[] = [];
    const usedIndexes = new Set<number>();
    for (const raw of item.evidenceQuotes) {
      if (typeof raw !== "string") continue;
      if (!originalUserMessages.has(raw)) continue;
      // 位置情報用：この quote の出典発言を、検証済み index の中から未使用のものを順に割り当てる。
      // 割り当てられない quote が1件でもあれば、位置情報は全体として付けない（部分対応は保存しない）。
      let paired: number | undefined;
      if (validatedIndexes) {
        for (const ix of validatedIndexes) {
          if (usedIndexes.has(ix)) continue;
          if (userTurnsEvidence[ix]?.content === raw) { paired = ix; break; }
        }
      }
      // 根拠保存ステップA：出典発言に再検証済みエクサープトがあれば、その区間を保存 quote に
      // する（意味の核を含む逐語）。無ければ先頭窓（コードポイント単位。ステップC）。
      const excerpt = paired !== undefined ? excerpts.get(paired) : undefined;
      const stored = excerpt ? excerpt.text : headWindowText(raw, EVIDENCE_QUOTE_STORE_MAX_CHARS);
      // 同一文字列でも出典発言が異なる出現は独立した根拠として保持する（反復の
      // 独立性を dedupe で消さない）。出典を割り当てられない場合だけ文字列で畳む。
      const duplicate = out.some((q, i) => q === stored && (paired === undefined || quoteIndexes[i] === undefined || quoteIndexes[i] === paired));
      if (duplicate) continue;
      if (paired !== undefined) usedIndexes.add(paired);
      out.push(stored);
      quoteIndexes.push(paired);
      quoteSpans.push(excerpt ? { start: excerpt.start, end: excerpt.end } : undefined);
      // 保存件数の上限は設けない（保持契約の再確定）。
    }
    return { quotes: out, quoteIndexes, quoteSpans };
  }

  // 選択レコード：検証済み index のうち、サーバが返した quote（全文）と整合するものだけを材料にする。
  // 棄却された候補・整合しない index は記録しない。フィンガープリントが得られない発言も記録しない。
  function buildEvidenceSelectionFor(item: ExtractedMemory, validatedIndexes: number[] | undefined): EvidenceSelectionRecord[] {
    if (!validatedIndexes) return [];
    const rawQuotes = Array.isArray(item.evidenceQuotes) ? item.evidenceQuotes : [];
    const consistent = validatedIndexes.filter((ix) => rawQuotes.includes(userTurnsEvidence[ix]?.content));
    return buildEvidenceSelectionRecords(userTurnsEvidence, consistent, evidenceFingerprints);
  }

  // 位置情報：全 quote に出典 index と quote 自身のフィンガープリントが揃う場合だけ作る。
  // エクサープトの quote は出典発言内の実際の区間（start/end）を指し、先頭窓の quote は
  // 従来どおり start=0、end は保存文字列の長さ（UTF-16）。
  function buildPositionsFor(quotes: string[], quoteIndexes: (number | undefined)[], quoteSpans: ({ start: number; end: number } | undefined)[]): EvidenceQuotePosition[] | undefined {
    if (quotes.length === 0 || quoteIndexes.length !== quotes.length) return undefined;
    const out: EvidenceQuotePosition[] = [];
    for (let i = 0; i < quotes.length; i++) {
      const ix = quoteIndexes[i];
      const fingerprint = evidenceFingerprints.get(quotes[i]);
      if (ix === undefined || fingerprint === undefined) return undefined;
      const span = quoteSpans[i];
      out.push({ index: ix, start: span?.start ?? 0, end: span?.end ?? quotes[i].length, fingerprint });
    }
    return out;
  }

  // 根拠保存ステップA：サーバが返したエクサープトを、手元の原文との slice 照合で再検証する
  // （項目単位の fail-soft。照合できない項目の発言は先頭窓になる。Capture 自体は落とさない）。
  const userMessageTexts = userTurnsEvidence.map((turn) => turn.content);
  const validatedExcerptsByItem = extracted.map((item) => validateServerEvidenceExcerpts(item.evidenceExcerpts, userMessageTexts));

  // 根拠保存 第1段階：出典発言（全文と、先頭窓の保存文字列）と保存 quote のフィンガープリントを
  // 先に計算する。`crypto.subtle` が使えない環境では空になり、選択レコード・位置情報は付かない
  // （不完全なレコードは作らない。quote の保存・Capture の成否には影響しない）。
  // ステップA以降は、エクサープトの文字列と、UPDATE で統合される既存 quote の文字列も対象に
  // 加える（位置情報の対応付けは quote 自身のフィンガープリント一致が条件のため）。
  const evidenceFingerprintTexts: string[] = [];
  for (const turn of userTurnsEvidence) {
    evidenceFingerprintTexts.push(turn.content, headWindowText(turn.content, EVIDENCE_QUOTE_STORE_MAX_CHARS));
  }
  for (const excerpts of validatedExcerptsByItem) {
    for (const excerpt of excerpts.values()) evidenceFingerprintTexts.push(excerpt.text);
  }
  for (const memory of updatableById.values()) {
    for (const q of memory.evidenceQuotes ?? []) if (typeof q === "string") evidenceFingerprintTexts.push(q);
  }
  const evidenceFingerprints = await fingerprintMapFor(evidenceFingerprintTexts);

  const memoryObjects: MemoryObject[] = extracted.map((item, itemIndex) => {
    // UPDATE対象は、このConversation自身のMemoryだけ（上のupdatableById参照）。別Conversation由来の
    // 候補のidが返ってきても一致しない＝undefined＝新規Memoryとして保存される（コード側の保証。
    // LLMの指示違反があっても、過去のConversationのMemoryは書き換えられない）。
    const matched = item.existingMemoryId ? updatableById.get(item.existingMemoryId) : undefined;
    // Capture Reflection保護・二重防御（2026-09-23）：`findRelatedMemoriesFromOtherConversations`
    // が既にReflectionを候補から除外しているため通常はここに来ないはずだが、
    // existingMemoryObjects（このConversation自身から既に生成済みのMemory）側に
    // 万一Reflectionが含まれていた場合や、将来の変更で候補構築ロジックが変わった
    // 場合に備え、UPDATE適用の直前でもう一度fail-safeとして確認する。Reflectionが
    // 一致した場合はUPDATE対象として扱わず（`existing`をundefinedにフォールバック
    // し）、常にNEW Memoryとして作成する——ReflectionのUPDATEは通常Captureの
    // どの経路からも一切発生させない。
    const existing = matched && isReflectionSummary(matched) ? undefined : matched;
    const resolvedTopicId = resolveTopicId(item, existing);
    const resolvedEventTime = resolveEventTime(item, existing);
    logTimingEvent("Capture topicDecision", {
      topicDecision: item.topicDecision,
      candidateCount,
      topicIdPresent: resolvedTopicId ? 1 : 0,
    });

    const newProfileClaims = buildProfileClaimsFor(item);
    const newPersonMentions = buildPersonMentionsFor(item);
    const newPersonFactClaims = buildPersonFactClaimsFor(item);
    const newTopicEvents = buildTopicEventsFor(item, resolvedTopicId);
    const validatedIndexes = validatedIndexesFor(item);
    const { quotes: newEvidenceQuotes, quoteIndexes: newQuoteIndexes, quoteSpans: newQuoteSpans } = buildEvidenceQuotesFor(item, validatedIndexes, validatedExcerptsByItem[itemIndex]);
    const newEvidenceSelection = buildEvidenceSelectionFor(item, validatedIndexes);
    const newEvidencePositions = buildPositionsFor(newEvidenceQuotes, newQuoteIndexes, newQuoteSpans);

    if (existing) {
      // 根拠quote：追加のみ。既存のquoteは残したまま、新しいquoteを足す。
      // 保存上限で切り捨てない（保持契約の再確定。採用上限は消費側の採用層が担う）。
      // 再素材化で異なる切り出しが得られた場合は、既存の上書きではなく別根拠として並存する。
      // 同一文字列でも出典発言が異なる出現は独立した根拠として並存させる（反復の
      // 独立性を dedupe で消さない）。どちらかの出典が確認できない場合だけ文字列で畳む。
      // 位置情報：統合後の quote 全件に出典が割り当てられる場合だけ付け直す。割り当てられない
      // 場合は、古い対応付けを残さず落とす（対応のずれた併記情報を有効に見せない）。
      const existingPositions = sanitizeStoredEvidencePositions(existing.evidencePositions);
      const existingPaired = existing.evidenceQuotes && existingPositions.length === existing.evidenceQuotes.length
        ? existingPositions
        : undefined;
      type QuoteEntry = { quote: string; position?: EvidenceQuotePosition };
      const quoteEntries: QuoteEntry[] = (existing.evidenceQuotes ?? []).map((quote, i) => {
        const position = existingPaired?.[i];
        // 位置情報は、その quote 自身のフィンガープリントと一致する場合だけ対応付ける。
        // Vault編集等で quote が差し替わっていれば、長さが同じでも古い対応付けは残さない。
        return { quote, ...(position && position.fingerprint === evidenceFingerprints.get(quote) ? { position } : {}) };
      });
      newEvidenceQuotes.forEach((quote, i) => {
        const position = newEvidencePositions?.[i];
        const duplicate = quoteEntries.some((entry) =>
          entry.quote === quote &&
          (entry.position === undefined || position === undefined || entry.position.index === position.index));
        if (!duplicate) quoteEntries.push({ quote, ...(position ? { position } : {}) });
      });
      const mergedEvidenceQuotes = quoteEntries.map((entry) => entry.quote);
      const mergedEvidencePositions = quoteEntries.length > 0 && quoteEntries.every((entry) => entry.position !== undefined)
        ? quoteEntries.map((entry) => entry.position as EvidenceQuotePosition)
        : undefined;
      // 根拠保存 第1段階：選択レコードは和集合でマージする。入力は「現在の保存済みレコード」と
      // 「今回新たに検証された選択」だけであり、取り除かれたレコードは新たな検証済み選択が
      // 無い限り戻らない（mergeEvidenceSelection のコメント参照）。
      const mergedEvidenceSelection = mergeEvidenceSelection(existing.evidenceSelection, newEvidenceSelection);
      // Personal Profile v1：追加のみ。既存のclaimは削除せず、新しいclaimだけを重複排除して足す。
      const mergedProfileClaims = mergeProfileClaims(existing.profileClaims ? sanitizeStoredProfileClaims(existing.profileClaims) : undefined, newProfileClaims);
      // Person Memory v1：同じく追加のみ。既存のmention（Correction含む）は削除・編集しない。
      const mergedPersonMentions = mergePersonMentions(existing.personMentions ? sanitizeStoredPersonMentions(existing.personMentions) : undefined, newPersonMentions);
      // 人物基本事実シート v1：同じく追加のみ。既存のclaimは削除・編集しない。
      const mergedPersonFactClaims = mergePersonFactClaims(existing.personFactClaims ? sanitizeStoredPersonFactClaims(existing.personFactClaims) : undefined, newPersonFactClaims);
      // Topic / Current State v1：同じく追加のみ。既存のeventは削除・編集しない。
      const mergedTopicEvents = mergeTopicEvents(existing.topicEvents ? sanitizeStoredTopicEvents(existing.topicEvents) : undefined, newTopicEvents);
      return {
        ...existing,
        content: item.content,
        summary: item.summary,
        keywords: item.keywords,
        types: item.types,
        topicId: resolvedTopicId,
        eventTime: resolvedEventTime.eventTime,
        eventTimePrecision: resolvedEventTime.eventTimePrecision,
        ...(mergedProfileClaims.length > 0 ? { profileClaims: mergedProfileClaims } : {}),
        ...(mergedPersonMentions.length > 0 ? { personMentions: mergedPersonMentions } : {}),
        ...(mergedPersonFactClaims.length > 0 ? { personFactClaims: mergedPersonFactClaims } : {}),
        ...(mergedTopicEvents.length > 0 ? { topicEvents: mergedTopicEvents } : {}),
        ...(mergedEvidenceQuotes.length > 0 ? { evidenceQuotes: mergedEvidenceQuotes } : {}),
        ...(mergedEvidenceSelection.length > 0 ? { evidenceSelection: mergedEvidenceSelection } : {}),
        ...(mergedEvidencePositions ? { evidencePositions: mergedEvidencePositions } : existing.evidencePositions ? { evidencePositions: undefined } : {}),
        updatedAt: timestamp,
        metadata: {
          ...existing.metadata,
          confidence: item.confidence,
          updatedAt: timestamp,
        },
      };
    }

    const id = ulid();
    newlyCreatedIds.push(id);
    // Temporal Phase 1B：新規の通常Memoryにだけ付ける（UPDATEは対象外）。他の時刻（Capture時刻・startedAt・Memory.date等）で補わない。
    const statedAt = trustedStatedAt(item.statedAt, conversation.turns);
    return {
      id,
      date: core.memoryDate,
      types: item.types,
      // 血統は由来で排他的に決める。メモ由来は sourceId のみで conversationId を持たない。
      ...(core.origin.kind === "note" ? { sourceId: core.origin.sourceId } : { conversationId: conversation.id }),
      content: item.content,
      summary: item.summary,
      keywords: item.keywords,
      themeIds: [],
      personIds: [],
      emotionIds: [],
      goalIds: [],
      ideaIds: [],
      eventIds: [],
      links: [],
      topicId: resolvedTopicId,
      eventTime: resolvedEventTime.eventTime,
      eventTimePrecision: resolvedEventTime.eventTimePrecision,
      ...(statedAt !== undefined ? { statedAt } : {}),
      ...(newProfileClaims.length > 0 ? { profileClaims: newProfileClaims } : {}),
      ...(newPersonMentions.length > 0 ? { personMentions: newPersonMentions } : {}),
      ...(newPersonFactClaims.length > 0 ? { personFactClaims: newPersonFactClaims } : {}),
      ...(newTopicEvents.length > 0 ? { topicEvents: newTopicEvents } : {}),
      ...(newEvidenceQuotes.length > 0 ? { evidenceQuotes: newEvidenceQuotes } : {}),
      ...(newEvidenceSelection.length > 0 ? { evidenceSelection: newEvidenceSelection } : {}),
      ...(newEvidencePositions ? { evidencePositions: newEvidencePositions } : {}),
      createdAt: timestamp,
      updatedAt: timestamp,
      metadata: {
        id: ulid(),
        schemaVersion: SCHEMA_VERSION,
        source: "ai-capture",
        // メモ由来の明示的識別（noteMemory.ts の判定材料）。sourceId の複写は
        // 旧版書き戻しでも帰属が残るようにするため（markdown.ts も同じ複写を書く）。
        ...(core.origin.kind === "note"
          ? { sourceType: NOTE_SOURCE_TYPE, sourceDetail: { sourceId: core.origin.sourceId } }
          : {}),
        aiProvider: extraction.aiProvider ?? AI_PROVIDER,
        confidence: item.confidence,
        createdAt: timestamp,
        updatedAt: timestamp,
      },
    };
  });

  // N6 訂正優先（案B）: 新規Memoryの本人の発言が、過去の記録の理由・解釈を言い直していれば、訂正リンクを
  // 付けて保存する（対象の本文は書き換えない。検出はコードのみ＝lib/correction.ts、AIは呼ばない）。
  // 既存Memoryの読み込みに失敗したら、リンク無し（従来どおり）で Capture 本体を止めない。
  if (core.detectCorrections && newlyCreatedIds.length > 0) {
    try {
      // 利用停止中のメモ由来Memoryは訂正の対象にしない。現行のメモ由来Memoryも
      // 訂正対象にはしない（メモ由来は訂正の対象・起点のどちらにもならない）。
      const correctionPool = (await loadUsableMemoryPool()).filter((memory) => !isNoteDerivedMemory(memory));
      for (let i = 0; i < memoryObjects.length; i += 1) {
        const created = memoryObjects[i];
        if (!newlyCreatedIds.includes(created.id)) continue;
        const corrections = detectMemoryCorrections(created, correctionPool, { newId: ulid, recordedAt: timestamp });
        if (corrections.length > 0) memoryObjects[i] = { ...created, corrections };
      }
    } catch {
      // 訂正リンクは付随情報。失敗しても Capture 本体は止めない
    }
  }

  // 品質の観測用（件数のみ。会話・claimの内容は含めない）
  if (profileProposed > 0) logTimingEvent("Capture profileClaims", { proposed: profileProposed, accepted: profileAccepted });
  // 品質の観測用（件数のみ。会話・mention内容は含めない）
  if (personProposed > 0) logTimingEvent("Capture personMentions", { proposed: personProposed, accepted: personAccepted });
  // 品質の観測用（件数のみ。会話・claim内容は含めない）
  if (personFactProposed > 0) logTimingEvent("Capture personFactClaims", { proposed: personFactProposed, accepted: personFactAccepted });
  // 品質の観測用（件数のみ。会話・quote内容は含めない）
  if (topicProposed > 0) logTimingEvent("Capture topicEvents", { proposed: topicProposed, accepted: topicAccepted });

  // 正常0件と「候補は出たがvalidationで全drop」の区別。後者は「正常に処理済み」とみなさず、
  // Conversation.statusをcapturedにしない（activeのまま＝次回起動時のキャッチアップ／次の境界で
  // 再Captureできる。会話本文は原記録として保存済み）。/api/captureのdiagnosticsが無い応答
  // （古い応答・モック）では、従来どおり件数だけで判断する（全dropは検出できないためcaptured）。
  const proposed = diagnostics?.proposed ?? extracted.length;
  const dropped = diagnostics?.dropped ?? 0;
  const allDropped = extracted.length === 0 && proposed > 0;
  const outcome: CaptureOutcome = {
    kind: allDropped ? "all-dropped" : extracted.length > 0 ? "saved" : "empty",
    proposed,
    dropped,
    partialDrop: extracted.length > 0 && dropped > 0,
  };
  logTimingEvent("Capture outcome", { kind: outcome.kind, proposed, dropped });

  const updatedConversation: Conversation = {
    ...conversation,
    status: allDropped ? conversation.status : "captured",
    memoryObjectIds:
      newlyCreatedIds.length === 0
        ? conversation.memoryObjectIds
        : [...conversation.memoryObjectIds, ...newlyCreatedIds],
    updatedAt: timestamp,
  };

  // 本人の保存拒否（この会話で「覚えないで」等と言われた事実）：該当 claim は保存せず、意思記録の入力として返す。
  // 検出と解決はコードのみ（resolveCaptureRefusals）。発話の順序には依存しない：先に事実を話して
  // 後から拒否した場合も、この Capture の保存に反映される。抽出AIの判断には依存しない。
  const profileWillRefusals: ProfileWillRefusalInput[] = [];
  const refusalTurnIndexes = conversation.turns
    .map((t, i) => ({ t, i }))
    .filter(({ t }) => t.role === "user" && REFUSAL_MARKER.test(t.content));
  if (core.detectRefusals && refusalTurnIndexes.length > 0) { // メモ本文からの意思形成は v1 では行わない
    const refusalTurns = refusalTurnIndexes.map(({ t, i }) => {
      let precedingUserText: string | undefined;
      for (let j = i - 1; j >= 0; j -= 1) {
        if (conversation.turns[j].role === "user") {
          precedingUserText = conversation.turns[j].content;
          break;
        }
      }
      return { text: t.content, ...(precedingUserText ? { precedingUserText } : {}) };
    });
    const allClaims = memoryObjects.flatMap((mo) => mo.profileClaims ?? []);
    const { kept, inputs } = resolveCaptureRefusals(allClaims, refusalTurns);
    const keptIds = new Set(kept.map((c) => c.id));
    for (let i = 0; i < memoryObjects.length; i += 1) {
      const mo = memoryObjects[i];
      if (!mo.profileClaims || mo.profileClaims.length === 0) continue;
      const filtered = mo.profileClaims.filter((c) => keptIds.has(c.id));
      if (filtered.length !== mo.profileClaims.length) {
        // 観測用：この拒否で外れた分のうち、この Capture で新たに受理した claim だけを数える（既存 claim の取り下げは受理件数に含めない）
        profileRefusalRemoved += mo.profileClaims.filter((c) => !keptIds.has(c.id) && profileAcceptedClaimIds.has(c.id)).length;
        memoryObjects[i] = { ...mo, profileClaims: filtered };
      }
    }
    for (const input of inputs) profileWillRefusals.push({ ...input, sourceConversationId: conversation.id });
  }

  // 診断（?debugLog=1）のときだけ：門の落ち理由の内訳と、意思で止めた件数を Capture デバッグ記録の Profile 節へ残す。
  // 記録するのは件数と理由だけ（claim の本文・quote は残さない）。デバッグ無効時は observeCapture が何もしない。
  // 同じ会話の保存拒否（上の解決）まで確定してから書く：拒否で外れた新規 claim は受理に数えず、意思で止めた件数に数える。
  // サーバー側の門で全て落ちた場合はクライアントに候補が届かないため、サーバーの集計だけでも節を残す。
  const serverProfile = extraction.serverProfile;
  if (profileProposed > 0 || (serverProfile !== undefined && serverProfile.proposed > 0)) {
    observeCapture(debugId, (e) => {
      e.profile = { proposed: profileProposed, accepted: profileAccepted - profileRefusalRemoved, gateDropped: { ...profileGateDropped }, willBlocked: profileWillBlocked + profileRefusalRemoved, ...(serverProfile ? { serverProposed: serverProfile.proposed, serverGateDropped: { ...serverProfile.dropped } } : {}) };
    });
  }

  bindCaptureDebug(debugId, updatedConversation, memoryObjects);
  // 着地前確認（単位4-5）：AIへ実際に送ったメモ由来材料（既存Memory＋関連候補の
  // 濾過ビュー）。訂正検出プールはメモ由来を除外済みで、意思グループ文脈は
  // ローカル照合専用（AIへ送らない）ため、ここに含めない。
  const relatedNoteCandidateIds = [...existingMemoryObjects, ...relatedMemoryObjects]
    .filter(isNoteDerivedMemory)
    .map((memory) => memory.id);
  return { conversation: updatedConversation, memoryObjects, outcome, relatedNoteCandidateIds, ...(profileWillRefusals.length > 0 ? { profileWillRefusals } : {}) };
}

export interface PersistCaptureResult {
  /** conversation自体のIndexedDB書き込みが失敗したか（Markdown書き込み失敗は含まない）。 */
  conversationFailed: boolean;
  /**
   * IndexedDBへの書き込みそのものが失敗し、この呼び出しでは保存できなかったMemoryObjectのid。
   * Markdown書き込みだけが失敗したMemoryはここに含めない（IndexedDBには残るため、
   * 次のflushPendingToVaultで自然に書き戻される＝失われてはいない）。
   */
  failedMemoryIds: string[];
  /**
   * H4 Codexレビュー指摘High-2対応：`awaitVaultSync=false`のときのみ非null。
   * 呼び出し元は必ず何らかの手段（ChatScreen.tsxのtrackMemoryTask等）で追跡し、
   * Vault切替の収束待ち（drainPendingMemoryTasks）がこれの完了も待てるようにすること。
   * 詳細は下のpersistConversation/persistCaptureのコメント参照。
   */
  backgroundSyncPromise: Promise<void> | null;
}

export interface PersistConversationResult {
  /** conversation自体のIndexedDB書き込みが失敗したか（Markdown書き込み失敗は含まない）。 */
  conversationFailed: boolean;
  /** PersistCaptureResult.backgroundSyncPromiseと同じ意味・同じ注意点。 */
  backgroundSyncPromise: Promise<void> | null;
}

/**
 * H4 Codexレビュー指摘High-2対応：`awaitVaultSync=false`のfire-and-forget Vault write
 * （Markdown書き込み＋sync ledger更新）が、それを開始したwithVaultWorldReadの共有ロック
 * 保持区間の外へ「無保護のまま」逃げてしまう問題への対処。
 *
 * 対策の骨子：
 * - Impl側（persistConversationImpl/persistCaptureImpl）は、awaitVaultSync=falseのときも
 *   その場でVault writeを`void`発火しない。代わりに「まだ実行していない、実行すると
 *   別の共有ロックを取得してからwriteとledger更新を行う」関数（サンク）だけを組み立てて
 *   返す（ロック解放後まで実行を遅延させる）。
 * - 公開版（persistConversation/persistCapture）が、自分自身のwithVaultWorldRead呼び出しが
 *   完全に解決した（＝そのロックを解放し終えた）後で、初めてこのサンクを呼び出す。
 *   ここで新しく取得するロックは、既に解放済みの別のロック要求の"後"に行う独立した
 *   要求であり、同じロックのネスト要求（デッドロックの原因）にはならない
 *   （vaultWorldLock.ts冒頭のデッドロック回避原則を参照）。
 * - これにより、呼び出し元（UI側）への応答は従来通り速いまま（IndexedDB保存が終わり次第
 *   すぐ返る）でありながら、実際のMarkdown書き込み・sync ledger更新自体は、開始から
 *   終了まで必ずどこかの共有ロックで保護された状態になる。他タブの排他ロック
 *   （Vault切替）取得は、Web Locks APIの標準動作により、この保護区間が終わるまで
 *   自動的に待たされる（追加の調整コードは不要）。
 * - 呼び出し元（ChatScreen.tsx）は、返されたbackgroundSyncPromiseを必ず
 *   pendingMemoryTasksRef（trackMemoryTask）で追跡すること。これにより、同一タブ内での
 *   「exclusive lock取得前に、まだ開始していないこの背景処理のロック要求を取りこぼす」
 *   自己デッドロック（drainPendingMemoryTasksが待つべき対象を認識できないまま
 *   排他ロックが先に要求されてしまう問題）も防げる。
 */
function scheduleBackgroundVaultSync(doSync: () => Promise<void>): () => Promise<void> {
  return () => withVaultWorldRead(doSync);
}

/**
 * Issue #69対応：直接書き込みが失敗したとき、「次のflushで再試行される」という
 * ログだけでは、flushの発火点が来ない限りセッション中ずっとファイルが古いまま
 * だった。失敗を検知した側が、その場で既存のflush機構を1回駆動して再試行する。
 * flushは台帳（vaultSyncState）を基準に未同期分だけを書き直すため、成功済みの
 * 記録には触れない。flush自体が失敗しても例外にしない（記録は未同期のまま残り、
 * 次のflush地点で再試行される）。呼び出しは必ずVault World共有ロックの内側か、
 * `scheduleBackgroundVaultSync`のサンク内から行うこと（flush自体はロックを取らない）。
 */
async function retryViaVaultFlush(vaultHandle: FileSystemDirectoryHandle, priority: VaultWritePriority): Promise<void> {
  try {
    await flushPendingToVault(vaultHandle, priority);
  } catch (error) {
    console.error("[Tsumugi] vault flush retry after a failed direct write also failed (will retry on next flush):", error);
  }
}

/**
 * Conversation本文だけを保存する（Memory生成・Captureの成否とは完全に独立）。
 *
 * 設計方針（Conversation本文保存とMemory生成の責務分離）：
 * このConversation Boundary再設計の目的そのものが「会話本文の保存」と「Memory生成
 * （Capture）」を明確に分けることにあるため、Conversation本文の保存はこの専用関数に
 * 一本化する。呼び出し元は2種類：
 *   - ChatScreen.tsx側：AI返信を受け取った直後、毎ターン呼ぶ（Captureの成否を待たない）
 *   - persistCapture（このファイル内）：Boundary Capture時、Memory保存とあわせて呼ぶ
 * どちらの経路でも実装は完全に同一（重複させない）。
 *
 * IndexedDBへの保存成功を「ユーザー操作上の保存完了」とする（Beta修正）。
 * 以前は「Markdown/.tsumugiが先、IndexedDBが後」の順で、かつ両方をawaitしていたため、
 * Android実機でVault write（Markdown書き込み）が遅い場合、ユーザー操作（「この会話を
 * 終える」等）がその完了まで待たされていた。今回、書き込み順序をIndexedDB→Vaultへ
 * 入れ替えた上で、`awaitVaultSync`が`false`のときはVault書き込みをawaitせず
 * fire-and-forgetで開始するだけにする（デフォルトは`true`＝従来通り両方awaitする。
 * 起動時キャッチアップ等、既存の呼び出し元の挙動を変えないため）。
 *
 * Vault書き込みが失敗しても例外を外へ投げない（内部でtry/catch済みのため、
 * fire-and-forgetにしても未処理Promise rejectionは発生しない）。失敗時はsync ledgerが
 * 更新されないため（vault.ts側の既存の仕組み）、次回のflushPendingToVaultで自然に
 * 再試行される。IndexedDBへの書き込み自体が失敗した場合のみ、本当に失敗として扱い
 * conversationFailedをtrueで返す。
 */
/**
 * Vault境界の安全性（H4対応）：共有ロック＋epoch確認で包んだ公開版。実処理は
 * `persistConversationImpl`（ロックを取得しない内部専用版）。`persistCapture`は
 * 自身の公開版がロックを保持したまま、この公開版を呼ぶとネストしてしまうため
 * （デッドロックの危険。vaultWorldLock.ts参照）、`persistCaptureImpl`からは
 * 必ず`persistConversationImpl`を直接呼ぶこと（公開版`persistConversation`を
 * 呼ばない）。
 */
export async function persistConversation(
  vaultHandle: FileSystemDirectoryHandle | null,
  conversation: Conversation,
  priority: VaultWritePriority = "interactive",
  awaitVaultSync: boolean = true
): Promise<PersistConversationResult> {
  const { conversationFailed, startBackgroundSync } = await withVaultWorldRead(() =>
    persistConversationImpl(vaultHandle, conversation, priority, awaitVaultSync)
  );
  // ロックは既に解放済み。ここで初めて（ネストしない、独立した新規ロック要求として）
  // 背景Vault writeを開始する（H4 Codexレビュー指摘High-2対応）。
  return { conversationFailed, backgroundSyncPromise: startBackgroundSync ? startBackgroundSync() : null };
}

interface PersistConversationImplResult {
  conversationFailed: boolean;
  /** ロック解放後にのみ呼び出すこと（呼び出し元＝persistConversation/persistCaptureImplの責務）。 */
  startBackgroundSync: (() => Promise<void>) | null;
}

async function persistConversationImpl(
  vaultHandle: FileSystemDirectoryHandle | null,
  conversation: Conversation,
  priority: VaultWritePriority = "interactive",
  awaitVaultSync: boolean = true
): Promise<PersistConversationImplResult> {
  // TEMP-TEST：20〜40秒の異常遅延の原因切り分け用。件数・経過時間のみ（会話内容は出さない）。
  // 原因調査が終わり次第削除すること。
  const persistStart = Date.now();
  console.log(`[Conversation] persist:start`);
  logTimingEvent("Conversation persist:start");

  let conversationFailed = false;
  try {
    await putConversation(conversation);
  } catch (error) {
    // ユーザーが削除した会話（tombstone）は作り直さず、Vaultにも書かない（実行中のCaptureが削除を黙って取り消さない）
    if ((error as Error)?.name === "TombstonedRecordError") return { conversationFailed: true, startBackgroundSync: null };
    // 別のタブ・端末が終えたリアルタイム日記を、遅れた画面の写しで開き直さない（Vaultにも書かない）
    if ((error as Error)?.name === "RealtimeDiaryEndedError") return { conversationFailed: true, startBackgroundSync: null };
    console.error("[Tsumugi] conversation IndexedDB write failed:", error);
    conversationFailed = true;
  }

  let startBackgroundSync: (() => Promise<void>) | null = null;
  if (vaultHandle) {
    const syncToVault = async () => {
      try {
        await writeConversationMarkdown(vaultHandle, conversation, priority);
      } catch (error) {
        console.error("[Tsumugi] conversation markdown write failed (will retry on next vault flush):", error);
        // Issue #69：次のflushを待たず、このセッションのうちに再試行を駆動する。
        await retryViaVaultFlush(vaultHandle, priority);
      }
    };
    if (awaitVaultSync) {
      await syncToVault();
    } else {
      // H4 Codexレビュー指摘High-2対応：ここでは発火しない（まだ現在のロックの内側のため）。
      // 呼び出し元がロック解放後に呼び出すサンクとしてのみ渡す。
      startBackgroundSync = scheduleBackgroundVaultSync(syncToVault);
    }
  }

  const persistDurationMs = Date.now() - persistStart;
  console.log(`[Conversation] persist:end durationMs=${persistDurationMs}`);
  logTimingEvent("Conversation persist:end", { durationMs: persistDurationMs });
  return { conversationFailed, startBackgroundSync };
}

/**
 * Conversation本文の保存自体はpersistConversationへ委譲。ここではそれにMemoryObjectの
 * 保存を組み合わせる。
 *
 * 各書き込みを個別のtry/catchで分離する（Beta修正）。以前はMemoryObjectのMarkdown書き込みが
 * 1件でも失敗すると関数全体が例外を投げ、それ以前に成功していたMemoryも含めて一切
 * IndexedDBへ保存されなかった（=静かに消失していた）。今回の修正では：
 * - Markdown書き込みの失敗は、そのMemoryのIndexedDB保存をブロックしない（Markdownには
 *   残らないが、IndexedDBには残るので、次にVaultへ接続・再接続した際のflushPendingToVaultが
 *   自動的に書き戻す。つまりMarkdown書き込み失敗は「失われる」のではなく「vaultへの反映が
 *   次回に持ち越される」だけにする）。
 * - IndexedDBへの書き込み自体が失敗した場合のみ、そのMemoryを本当に失敗として扱い、
 *   呼び出し元（runConversationBoundary）が画面に表示できるようfailedMemoryIdsで返す。
 * - 1件の失敗が他の件の処理を止めない（ループを継続する）。
 *
 * IndexedDBへの保存成功を「ユーザー操作上の保存完了」とする（Beta修正）。各Memoryも
 * ConversationならびにIndexedDBへのputを先に行い、Vaultへの書き込みはその後にする。
 * `awaitVaultSync`が`false`のときは、そのVault書き込みをawaitせずfire-and-forgetで
 * 開始するだけにする（デフォルトは`true`＝従来通り。起動時キャッチアップ等、既存の
 * 呼び出し元の挙動を変えないため）。Vault書き込みの失敗は内部でtry/catch済みのため、
 * fire-and-forgetにしても未処理Promise rejectionは発生しない。
 */
/**
 * Vault境界の安全性（H4対応）：共有ロック＋epoch確認で包んだ公開版。実処理は
 * `persistCaptureImpl`（ロックを取得しない内部専用版）。
 */
export async function persistCapture(
  vaultHandle: FileSystemDirectoryHandle | null,
  conversation: Conversation,
  memoryObjects: MemoryObject[],
  priority: VaultWritePriority = "interactive",
  awaitVaultSync: boolean = true
): Promise<PersistCaptureResult> {
  const { conversationFailed, failedMemoryIds, startBackgroundSync } = await withVaultWorldRead(() =>
    persistCaptureImpl(vaultHandle, conversation, memoryObjects, priority, awaitVaultSync)
  );
  // ロックは既に解放済み。ここで初めて（ネストしない、独立した新規ロック要求として）
  // 背景Vault write群をまとめて開始する（H4 Codexレビュー指摘High-2対応）。
  return { conversationFailed, failedMemoryIds, backgroundSyncPromise: startBackgroundSync ? startBackgroundSync() : null };
}

/**
 * The save of a Capture's result at a conversation boundary: everything on the device in one transaction (db.ts `commitCaptureResult`), then the Vault files. A failed file write
 * stays pending in the Outbox and the next flush repairs it. Throws when the transaction fails, and then nothing has changed.
 */
export async function persistCaptureAtomically(
  vaultHandle: FileSystemDirectoryHandle | null,
  conversation: Conversation,
  memoryObjects: MemoryObject[],
  snapshotUpdatedAt: string,
  priority: VaultWritePriority = "interactive",
  awaitVaultSync: boolean = true,
  onlyIfNoMemory: boolean = false,
  relatedNoteCandidateIds: readonly string[] = []
): Promise<{ commit: CaptureCommitResult; backgroundSyncPromise: Promise<void> | null }> {
  const debugId = captureDebugId(conversation);
  const { commit, start } = await withVaultWorldRead(async () => {
    const commit = await commitCaptureResult(conversation, memoryObjects.map((memory) => ({ memory, recordType: isReflectionSummary(memory) ? "reflection" as const : "memory" as const })), snapshotUpdatedAt, undefined, { onlyIfNoMemory, relatedNoteCandidateIds });
    if (commit.outcome !== "committed") return { commit, start: null };
    observeCapture(debugId, e => { e.phase = "committed"; });
    if (!vaultHandle) return { commit, start: null };
    const sync = async () => {
      let writeFailed = false;
      try {
        await writeConversationMarkdown(vaultHandle, commit.conversation, priority);
      } catch (error) {
        writeFailed = true;
        console.error("[Tsumugi] conversation markdown write failed (will retry on next vault flush):", error);
      }
      for (const memory of commit.memories) {
        try {
          await writeMemoryObjectMarkdown(vaultHandle, memory, priority);
          observeCaptureSave(debugId, memory.id, "vault", "success");
        } catch (error) {
          writeFailed = true;
          observeCaptureSave(debugId, memory.id, "vault", error instanceof Error && error.name === "VaultRecordNeedsResyncError" ? "held" : "failed");
          console.error(`[Tsumugi Capture] memory markdown write failed for ${memory.id} (will retry on next vault flush):`, error);
        }
      }
      // Issue #69：失敗が1件でもあれば、次のflushを待たずこのセッションで再試行する。
      if (writeFailed) await retryViaVaultFlush(vaultHandle, priority);
    };
    if (awaitVaultSync) { await sync(); return { commit, start: null }; }
    return { commit, start: scheduleBackgroundVaultSync(sync) };
  });
  return { commit, backgroundSyncPromise: start ? start() : null };
}

interface PersistCaptureImplResult {
  conversationFailed: boolean;
  failedMemoryIds: string[];
  /** ロック解放後にのみ呼び出すこと（呼び出し元＝persistCaptureの責務）。 */
  startBackgroundSync: (() => Promise<void>) | null;
}

async function persistCaptureImpl(
  vaultHandle: FileSystemDirectoryHandle | null,
  conversation: Conversation,
  memoryObjects: MemoryObject[],
  priority: VaultWritePriority = "interactive",
  awaitVaultSync: boolean = true
): Promise<PersistCaptureImplResult> {
  const debugId = captureDebugId(conversation);
  // ネスト回避のため、公開版persistConversation（ロック付き）ではなく
  // persistConversationImpl（ロック無し）を直接呼ぶ（vaultWorldLock.ts参照）。
  const { conversationFailed, startBackgroundSync: conversationStartBackgroundSync } = await persistConversationImpl(
    vaultHandle,
    conversation,
    priority,
    awaitVaultSync
  );

  observeCapture(debugId, e => { e.phase = conversationFailed ? "conversation-persist-failed; saving memories" : "saving memories"; });
  const failedMemoryIds: string[] = [];
  // H4 Codexレビュー指摘High-2対応：conversation分と合わせて、まだ実行していない
  // 背景sync（サンク）をここへ集める。ここで`void`発火・awaitはしない
  // （現在のロックの内側のため。呼び出し元＝persistCaptureがロック解放後にまとめて呼ぶ）。
  const memoryStartBackgroundSyncs: (() => Promise<void>)[] = [];
  // Issue #69：Memory直接書き込みの失敗を覚えておき、後でflush再試行を1回駆動する。
  let memoryWriteFailed = false;
  for (const memoryObject of memoryObjects) {
    try {
      // 新保存基盤 Phase 3-9：canonical writeと同一IndexedDB transactionでvaultOutboxを
      // upsertする（`putCapturedMemoryWithOutbox`、Invariant 1/2。Conversation Phase 3-2と
      // 同じ原則）。これにより、この後のVault write（下の`writeMemoryObjectMarkdown`、
      // 既存のlegacy経路。まだ削除しない）が失敗しても、次回startup bootstrap
      // （`runSaveFoundationBootstrap`→`reconcilePendingVaultOutbox`）がこのMemoryを
      // 自己修復できる。`recordType`は"reflection"（`isReflectionSummary`）と"memory"を
      // 区別する——Phase 3-7で確立した、Reflectionをnormal Memory day-file logicへ
      // 混入させない規約をここでも維持する。
      await putCapturedMemoryWithOutbox(memoryObject, conversation.id, isReflectionSummary(memoryObject) ? "reflection" : "memory");
      observeCaptureSave(debugId, memoryObject.id, "indexedDB", "success");
    } catch (error) {
      console.error(`[Tsumugi Capture] memory IndexedDB write failed for ${memoryObject.id}:`, error);
      failedMemoryIds.push(memoryObject.id);
      observeCaptureSave(debugId, memoryObject.id, "indexedDB", "failed");
      // canonical + outbox未確定のrecordは、背景処理にもVaultへも渡さない。
      observeCaptureSave(debugId, memoryObject.id, "vault", "not-attempted: canonical commit failed");
      continue;
    }

    observeCaptureSave(debugId, memoryObject.id, "vault", vaultHandle ? "pending" : "deferred: no connected vault");
    if (vaultHandle) {
      const syncToVault = async () => {
        try {
          await writeMemoryObjectMarkdown(vaultHandle, memoryObject, priority);
          observeCaptureSave(debugId, memoryObject.id, "vault", "success");
        } catch (error) {
          memoryWriteFailed = true;
          observeCaptureSave(debugId, memoryObject.id, "vault", error instanceof Error && error.name === "VaultRecordNeedsResyncError" ? "held" : "failed (write or sync bookkeeping)");
          console.error(
            `[Tsumugi Capture] memory markdown write failed for ${memoryObject.id} (will retry on next vault flush):`,
            error
          );
        }
      };
      if (awaitVaultSync) {
        await syncToVault();
      } else {
        const start = scheduleBackgroundVaultSync(syncToVault);
        memoryStartBackgroundSyncs.push(() => start().catch(error => {
          observeCaptureSave(debugId, memoryObject.id, "vault", "not-completed: background sync rejected");
          throw error;
        }));
      }
    }
  }

  // Issue #69：await経路では、この場（まだ共有ロックの内側）で再試行を駆動する。
  if (awaitVaultSync && memoryWriteFailed && vaultHandle) {
    await retryViaVaultFlush(vaultHandle, priority);
  }

  const allStarts = [
    ...(conversationStartBackgroundSync ? [conversationStartBackgroundSync] : []),
    ...memoryStartBackgroundSyncs,
  ];
  // conversation・memoryObjects複数件ぶんの背景syncを、呼び出し元からは1つのPromiseとして
  // 扱えるようまとめる（個々は内部でtry/catch済みのため、ここでも例外を投げない）。
  const startBackgroundSync =
    allStarts.length > 0
      ? () =>
          Promise.all(allStarts.map((start) => start())).then(async () => {
            // Issue #69：背景経路では、全syncの完了後に再試行を駆動する（このサンクは
            // ロック解放後に呼ばれるため、共有ロックを取り直す）。
            if (memoryWriteFailed && vaultHandle) {
              await withVaultWorldRead(() => retryViaVaultFlush(vaultHandle, priority));
            }
          })
      : null;

  observeCapture(debugId, e => { e.phase = `persistence returned; conversation IndexedDB=${conversationFailed ? "failed" : "success"}; background=${startBackgroundSync ? "scheduled" : "none"}`; });
  return { conversationFailed, failedMemoryIds, startBackgroundSync };
}
