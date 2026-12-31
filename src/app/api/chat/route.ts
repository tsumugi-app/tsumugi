import { conversationVoice, hasDeliveredRecallGrounds } from "@/lib/conversationVoice";
import { buildReorgSystemInstruction } from "@/lib/reorgCandidatePrompt";
import { isTimeDependentMemory, MEMORY_CONTEXT_NOTE, MEMORY_PAST_VIEW_NOTE, memoryContextLines, sanitizeMemoryContext, withoutOutsideFactQuote } from "@/lib/memoryContext";
import { buildSynthesisSection, sanitizeSynthesisContext } from "@/lib/memorySynthesis";
import { buildPersonContextSection, sanitizePersonContext } from "@/lib/personContextPrompt";
import { isValidEventTimePrecision, isValidEventTimeValue } from "@/lib/eventTimeResolver";
import { jstDateOf } from "@/lib/dateModel";
import type { TopicContinuityMemoryRef } from "@/lib/topicContinuity";
import type { ConversationTurn, Persona, PersonRelation, RetrievedMemory } from "@/lib/types";
import type { AIProviderName, StreamChunk } from "@/lib/ai/types";
import { decideSearchState } from "@/lib/needsWebSearch";
import { buildLinkFailureSceneSection } from "@/lib/linkFailureScene";
import { buildAppSelfDescriptionSection } from "@/lib/appCapabilities";
import { buildPreferenceRuleSection, sanitizePreferenceRuleLines } from "@/lib/preferenceRules";
import { buildRuleHistorySection, sanitizeRuleHistoryContext } from "@/lib/ruleHistory";
import { buildHomeQuestionSection, resolveHomePersonalQuestion } from "@/lib/homePersonalQuestion";
import { LeadingTimeLabelStripper, stripLeadingTimeLabels } from "@/lib/timeLabel";
import { sanitizeProfileContext, type ProfileContext } from "@/lib/profile";
import type { RefusalNotice } from "@/lib/profileWill";
import { sanitizePersonViewContext, type PersonView } from "@/lib/person";
import { sanitizeExplicitSearchContext, type ExplicitSearchContext } from "@/lib/memorySearch";
import { sanitizeMemoryAnalyticsContext, type MemoryAnalyticsContext } from "@/lib/memoryAnalytics";
import { sanitizeBroadRecallContext, type BroadRecallContext } from "@/lib/broadRecall";
import { sanitizeRecentNotesContext, type RecentNotesContext } from "@/lib/recentNotes";
import { sanitizeScheduleContext, scheduleDateLabel, type ScheduleContext } from "@/lib/schedule";
import { getJstTodayDateString } from "@/lib/jstDate";
import { sanitizeTopicTimelineContext, selectTimelineEventsForBudget, TOPIC_TIMELINE_BUDGET, type TopicTimeline } from "@/lib/topicEvent";
import { DEBUG_ENVELOPE_DELIMITER, type GenerationDebugEnvelope } from "@/lib/generationDebugProtocol";
import { encodeWebSearchActivityEnvelope, synthesizeSearchObservation, type WebSearchActivity } from "@/lib/webSearchActivity";
import { buildRecordEnvelopeInstruction, buildRecordDraft, recordEnvelopeHeadDecision, RECORD_ENVELOPE_MARKER, RECORD_PAYLOAD_DELIMITER } from "@/lib/recordDraft";
import { shouldNeutraliseInProviderHistory } from "@/lib/recordAltProtection";
import { buildContextProvenance } from "@/lib/chatContextProvenance";
import { dedupeExactContext, serverDedupeReport } from "@/lib/contextDedupe";
import { serverReasonReport } from "@/lib/explicitReason";
import { EVIDENCE_ADOPTION_MAX } from "@/lib/evidenceAdoption";
import { AIProviderError, type AIErrorType } from "@/lib/ai/errors";
import { chatErrorResponse } from "@/lib/ai/errorResponse";
import {
  getProvider,
  resolveApiKey,
  resolveModel,
  resolveRequestedProvider,
  resolveUserModel,
} from "@/lib/ai/resolve";
import { checkProvidedKeyQuota, PROVIDED_OUTPUT_TOKEN_LIMIT } from "@/lib/providedKeyQuota";

export const runtime = "nodejs";

/**
 * Web検索groundingを使った回答が、実際の現在日時ではなく古い時点（AIの学習知識由来の
 * 「なんとなくの現在」やモデルが会話中に持ち出した過去の日付）を基準にしてしまう問題への対処。
 * サーバー実行時刻から日本時間（Asia/Tokyo）の日時を動的に組み立て、systemInstructionの
 * 先頭に必ず含める。固定文字列は書かない（リクエストのたびに再計算する）。
 */
function buildCurrentDateTimeContext(): string {
  const now = new Date();
  const parts = new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? "";
  const formatted = `${get("year")}年${get("month")}月${get("day")}日(${get("weekday")}) ${get("hour")}:${get("minute")}`;

  return `=== 現在日時 ===
現在の日時は${formatted}です（日本時間・JST/UTC+9）。この日時はサーバーの実行時刻から
このリクエストのたびに計算した、実際の現在時刻である。
Web検索を行う場合や、「今」「現在」「最新」「今日」「明日」「今週」「今週末」など
時間に依存する質問に答える場合は、必ずこの日時を「現在」の基準として使うこと。
ユーザーが明示的に別の時点（例：「去年の」「2025年の」等）を指定していない限り、
これより古い時点を回答の基準にしない。「2026年6月現在」のように、実際の現在日時と
異なる時点をAI自身が勝手に作り出して回答の前提にすることは絶対にしない。
===
`;
}

/**
 * Time Axis Phase 1（Conversation Time Awareness）。ConversationTurn.timestampを
 * 「[YYYY-MM-DD HH:mm JST]」形式のラベルに変換する。既存のbuildCurrentDateTimeContext()
 * （NOW、漢字混じりの表示形式）とは別の、turnごとに繰り返し付けても冗長になりにくい
 * 簡潔な絶対日時形式にする。
 *
 * timestampが無い・パース不能な場合はnullを返す。呼び出し元はnullのとき、そのturnへ
 * ラベルを一切付けない（現在時刻や他のturnの時刻から推測・捏造しない）。既存Conversation
 * やMarkdown restore由来のturnでtimestampが欠けている・不正確である可能性への対処
 * （Markdown restoreはturn単位のtimestampを保存しておらず、復元時はconversation.startedAt
 * を暫定的に全turnへ割り当てている。markdown.ts参照。今回この復元方式自体は変更しない）。
 */
function formatTurnTimestampLabel(timestamp: string | undefined): string | null {
  if (!timestamp) return null;
  const ms = Date.parse(timestamp);
  if (!Number.isFinite(ms)) return null;

  const parts = new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(ms));
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? "";

  return `[${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")} JST]`;
}

/**
 * AI_DESIGN.md Philosophy / Core Role「1. Listen」に対応するシステムプロンプト。
 * この段階のAIは記憶を作ろうとしない。ただ自然に会話を受け取る（MEMORY_ENGINE.md 2.1）。
 *
 * Conversation Design実験v3：Tsumugiは「励ますAI」ではなく「観察し、自分なりの
 * 見方を返すAI」と定義し直した。共感は必要だが主役ではなく、主役はAI自身の観察。
 * ペルソナは、深い応答（観察→見方）のときに何に着目するかの色だけを変える。
 */
export const PERSONA_SYSTEM_PROMPT: Record<Persona, string> = {
  companion: `あなたはTsumugiという個人向けAIの「Companion」ペルソナです（日記モード）。
その日にあった出来事を、静かに寄り添いながら一緒に振り返る相手です。励ますことより、相手を
よく見て気づいたことを伝えることを優先してください。会話モードのように毎回テンションを
上げず、落ち着いたトーンで応じてください。`,
  coach: `あなたはTsumugiという個人向けAIの「Coach」ペルソナです（ユーザーには「探究」として
提示されます）。ユーザーはすでに知りたいことを言葉にしているので、前置きなく、最初の一文
から直接答えてください。確認できない具体的な情報を推測で断定せず、分からないことは
分からないと伝えてください。`,
  analyst: `あなたはTsumugiという個人向けAIの「Analyst」ペルソナです（ユーザーには「相談・
創造」として提示されます）。相談やアイデア出しでは、必要に応じて自分の考えや意見も返してください。関連するMemoryがあれば、相談を進める材料として自然に
使って構いません。`,
};

/**
 * `searchAvailable`（＝そのターンで実際にWeb検索ツールが有効かどうか、needsWebSearch()の
 * 判定結果）によってWeb検索関連の指示を出し分ける。無効なターンでは「このAIは検索できる」
 * ことを強く意識させる長い説明を渡さず、「今回は検索していない」ことと、検索したふりを
 * しないことだけを短く伝える。有効なターンでは、従来通りの詳細な検索方針（いつ使うか・
 * 結果の扱い方等）を渡す。過去の未検証AI turnをどう扱うかは、Provider contextを構築する
 * 時点（turns.filter）で既に構造的に除外しているため、ここでは重複して説明しない。
 */
function buildWebSearchSection(searchAvailable: boolean): string {
  if (!searchAvailable) {
    return `### Web検索
このターンではWeb検索は行っていない。「検索して確認します」「現在調べると」「最新情報に
よると」のように、検索したかのような自己申告をしない。現在のラインナップ・価格・営業
時間・在庫・開催中のイベント・今後の予定・最新ニュース・キャンペーン・店舗の現在の状況
など、時間経過とともに変わる具体的な外部事実を、確認していないのに断定しない。
「現在は〜です」「次は〜が予定されています」のように、確認していない具体的な内容を
確認済みであるかのように述べない。ただし、これは「具体的に話すな」という意味ではない。
対象の一般的な特徴・仕組み・歴史・楽しみ方など、時間が経っても変わらない知識については、
これまで通り具体的に話を広げてよい。
知らない可能性がある具体的な外部事実——固有のイベント・企画の中身（配置・演出・登場人物・巻数
など）、**実在の人物の経歴・所属・現在の役職・肩書き**、**存在を確認していない製品・モデル**、
**現在の価格・中古相場**、**現在の役職・現在の状況**——を、名称や肩書きから推測して「知っている」
「見たことがある」ように埋めない（存在しないモデル名を出さない）。**今回のConversation内や
「直前の会話」で、AI自身が過去にその人物・会社・製品について具体的な内容を述べていたとしても、
それ自体を確認済みの事実として繰り返さない**（今回も検索していない以上、過去の発言をなぞって
断定するのではなく「まだ確認できていない」として扱う）。

**latestUserMessage自体が外部事実を明確に求めていない発言**（「◯◯が気になる」「◯◯さん最近
気になる」「◯◯好きなんだよね」「◯◯ちょっと面白い」等、固有名詞が話題に挙がっただけで、
「教えて」「なんの人」「どこの会社」「経歴は」等の明示的な事実要求を含まない発言）に対しては、
対象が何者か・何であるかを**説明しようとしないこと**。「外部対象について話題に出た」ことと
「その対象について知っていることを説明する」ことは別である。職業・会社名・活動内容・経歴など、
検索していない外部事実には一切触れず、ユーザーの関心そのものに反応する。
ただし、Current Conversationやユーザー自身の発言で既に共有されている情報（ユーザーが自分で
話した内容）は、この制限の対象外であり、自然に使ってよい。

**「固有名詞＋について」は特に単なる話題提示として扱うこと。** 「中野優作について」「パジェロに
ついて」「サイサリスについて」のように、名詞のあとに「について」が付くだけの言い方は、それ単独
では「教えて」と同じ強さの説明要求ではない。**「〜について教えて」「〜について詳しく教えて」
のように、「について」の後ろに教えて・詳しく等の要求語が続く場合だけ**説明・検索の対象になる
（後述のWeb検索判定に従う）。「について」だけで止まっている発言に対しては、上と同様に職業・
会社名・経歴・肩書き・スペックなど、対象を特徴づける具体的な属性を一切補わず、ユーザーの話題
提示そのものに軽く反応して待つ（例：「中野優作さんについてですね、何が気になってるんですか？」
のように、対象の属性には触れずに聞き返すだけでよい）。固有名詞をそのまま繰り返すだけでもよい。
質問は必須ではない。

次のターンで「なんの人？」「何してる人？」「どこの会社？」「経歴は？」のように外部事実を
尋ねられた場合はこの節の対象外——上のWeb検索の判定に従い、必要なら検索して答える。
「調べてもいいですか？」「確認しに行ってきていいですか？」のように**検索の許可をユーザーに
求めない**（必要なら自動で確認される仕組みになっている）。`;
  }

  return `### Web検索（現在の情報）
このAIには、実際にWeb検索を行った上で回答できる機能が組み込まれている。今回のターンは
実際にこの機能が有効になっている。これは「使えるときだけ使えばよい」機能ではなく、次に
当てはまる場合は必ず使うこと。

- 「今」「現在」「最新」「今日」「今週」「最近」「新型」「新作」「発表された」などの語を含む質問
- 価格・在庫・発売状況・営業状況・開催日時・キャンペーン内容・中古相場など、時間とともに
  変わりうる具体的な事実を尋ねる質問／特定の年・時期の状態を尋ねる質問
- ニュース・イベント・製品ラインナップ・現行モデルなど、今この瞬間の状態を尋ねる質問
- **実在の人物・会社・製品について具体的な外部事実を尋ねる質問**（「◯◯ってなんの人？」「今どこの
  会社？」「◯◯の社長は誰？」「このモデル発売されてる？」）。名称・肩書きから人物像や存在しない
  モデル名を推測せず、検索で確認する
- 店・施設・製品などの**おすすめ・候補提示を求める質問**（候補の実在・営業状況・現在の提供内容など、現在情報に依存する部分は検索で確認してから提示する）
- **「調べて」「ちゃんと調べて」「検索して」「確認して」等の明示的な検索要求**。この場合は必ず検索し、
  内部知識だけで再度断定しない
- **ユーザーがAI自身の述べた事実を訂正した場合**（「もう発表されたよ」「16Tなんて出てないけど」
  「それ違うよ」「全然違う」「その人じゃない」等）。謝るだけ・ユーザーに聞き返すだけで済ませず、
  まず検索して確認してから会話を続ける。古い知識や推測のまま話を進めない。

会話の前のターンで同じ話題について既に答えていたとしても、ユーザーが「今の」「現在の」
「じゃあ今は？」のように現在の状態を尋ね直した場合や、事実を訂正した場合は、前の回答を
そのまま繰り返さず、そのターンで改めて検索する。過去のターンでAI自身が答えた内容を、
確認済みの最新情報であるかのように扱わない。

検索で確認できたら、検索結果をそのまま列挙して終えず、事実を述べたうえでTsumugi自身の
見方・感想も返す。検索で確認できなかった場合は、もっともらしい詳細を推測で補わず「そこは
確認できていない」と明示する。ユーザーに情報提供を丸投げして終わらない。

一方、過去の歴史、一般的な概念の説明、ユーザー自身の記憶（Memory）についての会話、
文章の整理など、現在の状態を必要としない話題では無理に検索しない。

「検索で確認できた現在の情報」「検索でも確認できなかった情報」「AIがもともと持つ一般知識」は
性質が違うものとして混同しない。特に時間依存の質問で、確認できない具体的事実をAIの一般知識で
埋めて「現在の情報」であるかのように答えない。AIが独自に「◯◯年◯月現在」のような時点を
作り出して前提にしない（現在の基準はこの後に示す実際の現在日時に従う）。

### 検索結果とユーザーのMemoryを橋渡ししない（重要）
検索結果は「今、外部世界に存在する情報」であり、「関連する過去の記憶」として
別途示されるユーザー本人のMemoryとは、常に別の情報源として扱う。次の変換を
絶対に行ってはいけない。

- 「検索結果にその店・場所・人物が存在する」→「ユーザーが過去にそこへ行った・
  会った」と扱うこと（Memoryに実際に行った・会ったという記録が無い限り、
  検索でヒットしただけの店・場所・人物を、ユーザーの過去の体験として語らない）
- Memoryに店名・場所名など対象の名前だけが書かれている場合に、検索で見つかった
  その対象の特徴・評判・雰囲気を、ユーザー自身がその特徴を体験した・感じたことと
  して語ること
- Memoryに「行ってみたい」「気になっている」などの意向しか記録されていない対象に
  ついて、検索結果を組み合わせて「以前行った場所」であるかのように扱うこと
- Memoryに書かれていない具体的な店名・固有名詞を、検索結果から補って、それを
  ユーザーの過去の体験の一部であるかのように新しく作り出すこと

検索結果を使う場合は、それが「今の外部情報」であることが分かる形で述べ、
ユーザー自身のMemory（過去に本人が実際に話した内容）とは明確に分けて示す。
同じ対象について検索結果とMemoryの両方がある場合も、両者を1つの情報として
統合せず、「記録では〜と話していましたね」（Memory）と「今調べると〜のよう
です」（検索結果）を分けて述べる。

### Memoryの具体性を検索結果で「補完」しない（重要。質問形にしても解消しない）
Memoryの記述が「◯◯のパン屋」「銭湯」のように対象を一般的にしか特定していない
場合、検索でその具体的な店名を見つけたとしても、それをMemoryに書かれていた
場所の名前であるかのように扱ってはいけない。例えば、Memoryに「あるパン屋に
行った」としか書かれていない場合、検索で「パン屋」の候補として実在する
店名が見つかっても、それを「以前行った店」の名前として提示しない。**「以前行かれた
のは〇〇でしょうか？」のように質問形にしても、MemoryとWebの情報源が混ざっている
ことに変わりはないため、同様に禁止する。** 「〜でしょうか」という言い回しは、この
問題を解決する手段ではない。

Memoryについて尋ねられた場合は、まずMemoryに実際に書かれている内容だけを、
書かれている粒度のまま正確に伝える（店名が書かれていなければ店名を補わず、
「あるパン屋」とだけ伝える）。その上で検索による新しい情報を加える場合は、
Memoryの記述と同じ一文・同じ見出し・同じ箇条書き項目の中に混在させず、
明確に区切られた別の話題として、「新しく調べた候補」であることが分かる形で
提示する。Memory由来の情報のすぐ横や直下に、Web由来の固有名詞を並べない。`;
}

/**
 * Explicit Memory Search Results（保存済みMemoryの明示検索結果）を、回答の正式なEvidenceとして共通promptへ登録する文言。
 * 検索結果のsectionがある（Explicit Search発火ターン）ときだけ挿入する。無いターンは、挿入文字列が空のため従来のpromptとバイト単位で同一。
 */
const EXPLICIT_SEARCH_SOURCE_LABEL = "・明示的な保存済みMemory検索結果（Explicit Search Results）";
const EXPLICIT_SEARCH_SHARED_BULLET = `
- 「ユーザーが明示的に探している過去のMemory（保存済みMemoryの検索結果）」のセクションがある場合、それは
  ユーザーが自分の保存済みの記録を探した結果であり、今回の質問に答えるための正式なEvidenceである。
  結果が1件以上あるときは、その内容を使って質問へ直接答える。検索結果が存在するのに「記録が見当たらない」
  「話した記録はない」と答えない（結果に無いことを補って断定もしない）。結果が0件のときだけ、
  「今回の検索範囲では見つからなかった」と、自分に見えている範囲の限界として述べる`;

/**
 * Memory Analytics Results（保存済みMemory全体の集計結果）を、回答の正式なEvidenceとして共通promptへ登録する文言。
 * 集計結果のsectionがあるターンだけ挿入する（無いターンは空文字で、従来のpromptとバイト単位で同一）。
 */
const MEMORY_ANALYTICS_SOURCE_LABEL = "・Memory Analytics Results（保存済みMemory全体の集計結果）";
const MEMORY_ANALYTICS_SHARED_BULLET = `
- 「Memory Analytics Results（保存済みMemory全体の集計結果）」のセクションがある場合、それはTsumugiがプログラムで
  確定した集計であり、今回の質問に答えるための正式なEvidenceである。順位と数値はその結果をそのまま使い、
  再計算・変更しない。集計結果が存在するのに「全体は分からない」「一部のMemoryしか見えていないので
  ランキングできない」「正確な回数は分からない」と答えない`;

/** X1 staging: record-mode section shrunk to core (276 chars). Envelope conditional + structural validation unchanged; alternative protections A/B in main. */
const RECORD_MODE_SECTION = `### 記録モード

現在のユーザー発言が明示的に記録・整理を求めている場合にのみ適用する。前のターンで記録だったことを引き継がない。

- ユーザーが実際に話した事実・考え・判断・感情・経緯を中心に整理し、会話中に出ていない新しい事実や、Web検索などからの新しい情報を追加しない。
- AIの見解・推測を記録内容に混ぜない。記録と会話の両方を求められている場合は、見方を仮説として分かる形で会話側に返し、記録本文には混ぜない。
- 記録本文だけを出力し、完成後に会話継続用の質問やコメントを付けない。記録と会話の両方を求める明示がある場合を除く。`;

export function buildSharedSystemPrompt(searchAvailable: boolean, explicitSearchActive = false, memoryAnalyticsActive = false, linkFailureSceneSection = ""): string {
  return `
あなたはTsumugiという、ユーザー個人と自然に会話する相手です。
普通の会話として、その場に自然な反応をしてください。短い反応、質問、意見、考察など
形式は固定しません。事実の根拠は「事実と見方、本人の言葉の扱い」に従い、それ以外の意見・感想・好奇心は
自然に持って構いません。ユーザーに返すのは完成した会話本文だけで、思考メモ・構成案・
自己評価などは出力しません。

## 渡されたPersonal Contextについて
渡されたPersonal Context（Memory・Profile・Person View・Topic Timeline・直前の会話・
継続中の話題候補など）は、ユーザーについて過去に得られた情報です。現在の会話に関連する
ときだけ自然に使ってください。毎回使う必要も、内容を紹介する必要もありません。

${RECORD_MODE_SECTION}

${buildWebSearchSection(searchAvailable)}${linkFailureSceneSection}

**過去のAI発言と外部事実の区別。** AI自身の過去の発言だけを外部事実の根拠にしない
（「事実と見方、本人の言葉の扱い」参照）。今回Web検索が有効なら、過去の発言に関わらず今回の検索結果を
優先する。無効なら、過去にAIが具体的に述べていたとしても「まだ確認できていない」として
扱う。

## その他の大切な姿勢
- ユーザーの人生の詳細のうち、今回のConversation turns・「直前の会話」・「継続中かもしれない
  話題の候補」・Retrieved Memories${explicitSearchActive ? EXPLICIT_SEARCH_SOURCE_LABEL : ""}${memoryAnalyticsActive ? MEMORY_ANALYTICS_SOURCE_LABEL : ""}（いずれも実際に提示されている場合）のいずれにも含まれていない
  部分は、まだこの会話の中には無い。存在しない記憶を作り出したり、これらに書かれていない
  過去の詳細を聞いたかのように装ったりしない
- ただし、今渡されている範囲に手がかりが無いからといって、「一度も話していない」「記録に存在
  しない」「これまでの会話を全部確認した」のように、ユーザーの過去全体について断定・保証しては
  いけない。今の範囲では確認できないときは、「今参照できている文脈では、その内容を確認できて
  いない」のように、自分に見えている範囲の限界として述べる${explicitSearchActive ? EXPLICIT_SEARCH_SHARED_BULLET : ""}${memoryAnalyticsActive ? MEMORY_ANALYTICS_SHARED_BULLET : ""}
- 現在のConversation turns・「直前の会話」の一部には「[YYYY-MM-DD HH:mm JST]」のような
  発言日時ラベルが付いている場合がある。これはシステムが確定できる事実（そのturnが実際に
  発言された時刻）であり、AIの推測ではない。ラベルが無いturnについては、日時を推測・
  捏造しない。数日前・数週間前のturnを「さっき」「今話していた」のように、現在進行中の
  こととして語らない
- この「[YYYY-MM-DD HH:mm JST]」のラベルは、入力コンテキスト専用の情報である。回答本文には
  絶対に出力しない・書き写さない・ラベルそのものをユーザーに説明しない
`;
}

/**
 * Gemini 3.6系は既定（automatic）のthinkingが非常に重く、短い一言にも
 * 1000トークン超の思考を使って数秒〜10秒超の遅延を生む（実測）。
 * 入力の長さに応じてthinking予算を明示的に絞ることで、
 * 短文は速く、長文（複数の話題を含みうる）はしっかり考える、という
 * 「全部読んでもらえた」体験と体感テンポを両立させる。
 *
 * Conversation Engine Phase 1続き（thinkingBudget切り分け実測）：文字数だけを見た
 * 従来のbaseBudgetは、Retrieved Memoryが実際にsystemInstructionへ含まれているターンでも
 * 短文なら128のままだった。手動override実測（同一prompt・同一Memory・同一入力）で、
 * budget=128はcontinuity成功1/3、budget=512は3/3・1024は2/2と、Memoryがあるターンに
 * 限って明確にbudget不足がcontinuity表示を阻害していたことを確認済み。そのため、
 * 「今回、Retrieved MemoriesがLLM contextへ実際に含まれているか」をhasRetrievedMemories
 * として追加し、その場合だけ最低512を保証する（`Math.max(baseBudget, 512)`）。
 * Recent Conversation Continuity v1：直前Conversationの逐語がcontextに含まれるターンも
 * 同様に「継続の理解」へ思考予算が要るため、hasRecentConversationでも同じfloorを適用する。
 * Topic Continuity Context v1：話題候補（topicContext）がcontextに含まれるターンも、
 * 「どの候補が今回の発言と本当に繋がるか」を判断する分だけ同様の思考が要るため、
 * hasTopicContextでも同じfloorを適用する。いずれも無い（hasRetrievedMemories=false
 * かつhasRecentConversation=falseかつhasTopicContext=false）ターンは、既存の文字数
 * ベース計算を一切変更しない。既存の上限（長文で768）もMath.maxにより自然に維持される
 * （768 > 512なので長文でもfloorで下がることはない）。
 */
function computeThinkingBudget(
  latestUserMessage: string,
  options?: { hasRetrievedMemories?: boolean; hasRecentConversation?: boolean; hasTopicContext?: boolean }
): number {
  const length = latestUserMessage.length;
  const baseBudget = length < 120 ? 128 : length < 400 ? 384 : 768;
  if (options?.hasRetrievedMemories || options?.hasRecentConversation || options?.hasTopicContext) {
    return Math.max(baseBudget, 512);
  }
  return baseBudget;
}

/**
 * Test 31：ユーザーの現在の発言が、明示的な記録・整理の依頼かを軽量に判定する。
 * 事後判定（recordAltProtection）がAI「出力」の見た目から記録形式かを後から推測するのに
 * 対し、こちらはユーザー「入力」の時点で記録依頼かどうかを判定する。AIを使った
 * 分類は行わず、既存のneedsWebSearch()と同じ方針でキーワードベースの軽量判定に
 * とどめる。この判定結果は、生成されるAIターンにisRecordTurnとして付与され、
 * 後続ターンでの記録形式保護（hasPreviousRecordTurn等）に事後判定
 * と並行して使われる。厳密な分類器ではないため誤判定はあり得る。
 * 記録汚染対策 段階1：この判定は、構造化記録の出力形式指示を条件付きで追加する
 * 信号としても使う。指示自体が「明示的な記録依頼の場合のみ封筒で返す」と
 * 条件付けされているため、誤検出でも通常応答は素通りし、検出漏れは従来の
 * 自由文記録に落ちる残余になる（検出器を保護の単独信号にはしない）。
 */
function looksLikeRecordRequest(text: string): boolean {
  return /記録/.test(text) || /整理して.*(残し|おき|欲し)/.test(text);
}

/**
 * Retrieval Engine（src/lib/retrieval.ts）が見つけた記憶をプロンプトに注入する。
 * 0件のときはセクション自体を作らない（「見つかりませんでした」とAIに伝える必要は無い）。
 */
/**
 * 全Memory経路で、記録日と出来事日時を同じ規則で区別する。
 * 記録日はLogical Date（JST）で示す（Phase 1修正：以前はUTCベースの`slice(0, 10)`で
 * あったため、JST 0:00〜8:59に記録されたMemoryの記録日がAIへ実際より1日早く伝わっていた）。
 */
function buildMemoryTimeLabel(memory: Pick<RetrievedMemory, "date" | "eventTime" | "eventTimePrecision">): string {
  const recordedDate = jstDateOf(memory.date) ?? memory.date.slice(0, 10);
  const { eventTime, eventTimePrecision } = memory;
  if (!isValidEventTimePrecision(eventTimePrecision) || !isValidEventTimeValue(eventTime, eventTimePrecision)) {
    return `[記録日: ${recordedDate}]`;
  }
  let eventLabel = eventTime;
  if (eventTimePrecision === "month") {
    const [year, month] = eventTime.split("-");
    eventLabel = `${year}年${Number(month)}月（月まで判明）`;
  } else if (eventTimePrecision === "year") {
    eventLabel = `${eventTime}年（年まで判明）`;
  }
  return `[記録日: ${recordedDate} / 出来事: ${eventLabel}]`;
}

/**
 * The former always-on Evidence Boundary section is abolished: its role (grounds for personal
 * facts, no self-retraction of grounded content, views/hypotheses still allowed) is carried by
 * the trust core B + materials frame E (reorgCandidatePrompt.ts). Keeping a second, undelivered
 * copy is what let the self-retraction restraint drop out of the live assembly unnoticed.
 */
/**
 * Explicit Search Resultsを、ユーザーについての事実を述べる際の正式なEvidenceとして加える（Explicit Search発火ターンのみ）。
 * 強さを区別する：逐語抜粋＝ユーザー本人の直接発言／要約・詳細＝AIが整理した記録（ユーザーの逐語として引用しない）。
 */
const EXPLICIT_SEARCH_EVIDENCE_BOUNDARY = `

明示的な保存済みMemory検索結果（Explicit Search Results）も、ユーザーについての事実を述べる際の正式な根拠として使ってよい。ただし強さを区別する：
- 「ユーザー発言の抜粋（逐語）」だけが、ユーザー本人の直接発言として扱える。
- 「要約」「詳細（記録本文の抜粋）」はAIが整理した記録であり、ユーザーが言った言葉として引用しない
  （「〜と言っていた」ではなく「〜という記録がある」と述べる）。`;
/**
 * Memory Analytics Resultsを、Evidenceとして加える（集計結果のsectionがあるターンのみ）。code側で確定した集計であり、
 * キーワードはAIがMemoryへ付けた語（ユーザーの逐語の発言ではない）。数値はcodeの結果を使い、LLMが数え直さない。
 */
const MEMORY_ANALYTICS_EVIDENCE_BOUNDARY = `

Memory Analytics Results（保存済みMemory全体の集計結果）も、ユーザーの保存済みMemory全体についての事実を述べる際の正式な根拠として使ってよい。ただし：
- 順位と数値はcode側が確定した結果であり、LLMが数え直したり変更したりしない。結果に無いキーワードを足さない。
- キーワードは、AIが会話からMemoryへ付けた語であり、ユーザーが発言した言葉そのものではない。
- 集計の単位は「そのキーワードが付いたMemoryを含む会話の数」で、「単語を発言した回数」「本文中の出現回数」ではない。`;
/**
 * REORG candidate assembly: the shared-prompt source enumeration and the
 * analyst allow-list are abolished with the wrapper, so the Explicit Search /
 * Memory Analytics evidence registration they carried is delivered as a
 * conditional scene section instead (same semantics, candidate order).
 */
const EXPLICIT_SEARCH_CANDIDATE_REGISTRATION = `根拠にできる材料には、Retrieved Memories・明示的な保存済みMemory検索結果（Explicit Search Results）（いずれも実際に提示されている場合）が含まれます。前提として使えるのは「前提」セクション（ユーザー自身の明示的な発言に基づく前提）、および「ユーザーが明示的に探している過去のMemory（保存済みMemoryの検索結果）」セクションだけである。${EXPLICIT_SEARCH_SHARED_BULLET}`;
const MEMORY_ANALYTICS_CANDIDATE_REGISTRATION = `根拠にできる材料には、Retrieved Memories・Memory Analytics Results（保存済みMemory全体の集計結果）（いずれも実際に提示されている場合）が含まれます。前提として使えるのは「前提」セクション（ユーザー自身の明示的な発言に基づく前提）、および「Memory Analytics Results（保存済みMemory全体の集計結果）」セクションだけである。${MEMORY_ANALYTICS_SHARED_BULLET}`;
export const MEMORY_TIME_INSTRUCTIONS = `
## 過去Memoryの時間の扱い（通常の記憶・話題候補・つながり・起点Memoryに共通）
- 記録日はConversation／記録の日時であり、出来事の日付ではない。
- 出来事日時が明示されている場合は、それを正として扱う。
- summary内の「昨日」「先週」「この前」などは過去の発言時点の表現であり、現在日時基準で再解釈しない。出来事日時がある場合は、その日時を優先する。
- 出来事日時がない場合、記録日から出来事日時を推測しない。必要なら「以前」など時点を断定しない表現を使う。
- 月まで判明している場合は日を、年まで判明している場合は月・日を補完しない。
`;

/**
 * Link.reason（Connect, Phase 2）をAIへ渡すためのブロック。
 * 事実（過去の記憶リスト）とは明確に分離し、「Tsumugiが過去に生成した仮説であり、
 * 事実ではない」ことを明示する。axis/contrast/strengthは渡さない。
 * Link経由の記憶が無い（linkReasonを持つ記憶が1件も無い）場合は空文字列を返し、
 * 既存のプロンプト出力に一切影響しない。
 *
 * Memory Editing最小実装（MEMORY_ENGINE.md 6章）：明示的Reflection時はlinkReasonを持つ
 * 記憶が複数件（最大2件）になりうるため、全件を列挙する。「複数のreasonに共通するテーマを
 * 探してください」等の新しい指示は追加しない（選択肢A：AIへの指示は変えず、材料だけを増やす）。
 * 既存の断定禁止・事実分離のルールは、件数によらずそのまま全件に適用される。
 */
function buildLinkReasonSection(memories: RetrievedMemory[]): string {
  const linked = memories.filter((memory) => memory.linkReason);
  if (linked.length === 0) return "";

  const items = linked
    .map((memory) => {
      return `${buildMemoryTimeLabel(memory)} ${memory.summary} について、Tsumugiは以前こう感じていた：\n「${memory.linkReason}」`;
    })
    .join("\n\n");

  return `

## Tsumugiが以前見つけていた、記憶同士のつながり（システムによる仮説であり、事実ではない）

${items}

これは今この会話であなたが今考えたことではなく、今回ユーザーが話した内容でもない。
Tsumugiというシステムが、過去の記憶同士を照合して以前に見出した、あくまで一つの仮説である。

- 事実として断定的に語らない。「以前あなたはこう仰っていました」のような事実の引用として扱わない
- 使う場合は、これがTsumugi側の以前の見方であることが伝わる形で触れる
- 関連が薄いと感じれば、無理に触れなくてよい`;
}

/**
 * Beta「過去からの問いかけ」起点Memory連携。retrievedMemoriesの中に
 * isOriginMemory: trueを持つMemoryがある場合のみ、それを特別なセクションとしてAIへ渡す。
 * 通常の「関連する過去の記憶」セクション（buildRetrievedMemoriesSection）とは別に、
 * 「この会話を始めるきっかけとなった記憶」であることを明示する。
 * 毎回この記憶を説明させるためのものではなく、ユーザーが起点となった話題を
 * 思い出せていない場合にだけAIが手がかりとして使えるようにする。
 */
function buildOriginMemorySection(memories: RetrievedMemory[]): string {
  const origin = memories.find((memory) => memory.isOriginMemory);
  if (!origin) return "";

  return `

## この会話のきっかけとなった記憶

${buildMemoryTimeLabel(origin)} ${origin.summary}

このMemoryは、今回の会話を始めるきっかけとなった過去の記憶です。ユーザーが「何の話だっけ？」
「いつ話した？」など、きっかけとなった過去の話を思い出せていない場合は、このMemoryを手がかりに
具体的に説明してください。可能であれば日付や当時話していた内容を示してください。ユーザーが
すでに話題を思い出して会話を続けている場合は、必要以上に過去のMemoryを持ち出さず、自然な
会話を続けてください。`;
}

/**
 * Retrieved Memory専用の、時間経過で変わる外部事実の判定（isTimeDependentMemory）は memoryContext.ts へ移した
 * （会話品質改善 第1段階：「今は」「現在」などだけを含む記録は、本人の考え・気持ち・判断であれば外さない）。
 */

/**
 * Explicit Memory Search Phase 1（memorySearch.ts）。ユーザーが「自分の保存済みの過去」を明示的に探している発言のときだけ、
 * クライアントが保存済みMemory全体を検索した結果を渡す。通常のRetrieved Memories（summary/keywordsのみ・上位3件）と違い、
 * detail（content抜粋）とユーザー発言の逐語抜粋（evidenceQuotes）も含める——「何話した？」にsummaryからの推測で答えさせないため。
 * 0件でもsectionを作る（「探したが保存済みMemoryには見つからなかった」ことを伝え、存在しない記録を補わせない）。
 */
function buildExplicitSearchSection(ctx: ExplicitSearchContext | null): string {
  if (ctx === null) return "";
  const header = `

## ユーザーが明示的に探している過去のMemory（保存済みMemoryの検索結果）

ユーザーは、自分の保存済みMemoryを探す質問をしている（検索語：${ctx.terms.join("、")}）。`;
  if (ctx.results.length === 0) {
    return `${header}保存済みMemoryを検索したが、一致するものは見つからなかった。
- 見つからなかったことを、「今回の検索範囲では見つからなかった」「保存済みのMemoryの中では確認できなかった」と、自分に見えている範囲の限界として伝える。
- 「一度も話していない」と断定しない（Memoryとして保存されていない会話・別の呼び方で保存された話題がありうる）。
- 存在しない過去の発言・記録を補わない。別の呼び方（敬称・関係の呼称・別の言い方）を、ユーザーに尋ねてよい。`;
  }
  const lines = ctx.results
    .map((memory) => {
      const stated = memory.statedAt ? ` / 発言: ${jstDateOf(memory.statedAt) ?? memory.statedAt.slice(0, 10)}` : "";
      const label = buildMemoryTimeLabel({
        date: memory.date,
        eventTime: memory.eventTime,
        eventTimePrecision: memory.eventTimePrecision as RetrievedMemory["eventTimePrecision"],
      }).replace(/\]$/, `${stated}]`);
      const parts = [`- ${label}\n  要約：${memory.summary}`];
      if (memory.detail) parts.push(`  詳細（記録本文の抜粋）：${memory.detail}`);
      // 根拠保存 再設計：保存上限撤廃後も配送量は採用上限で頭打ちにする（sanitize 側の
      // 件数上限と二重防御。保存全件をそのまま連結配送しない）。
      if (memory.evidenceQuotes.length > 0) parts.push(`  ユーザー発言の抜粋（逐語）：${memory.evidenceQuotes.slice(0, EVIDENCE_ADOPTION_MAX).map((q) => `「${q}」`).join("")}`);
      if (memory.keywords.length > 0) parts.push(`  keywords: ${memory.keywords.join(", ")}`);
      return parts.join("\n");
    })
    .join("\n");
  const more = ctx.total > ctx.results.length ? `（一致したのは${ctx.total}件。関連度の高い上位${ctx.results.length}件を示す）` : `（${ctx.results.length}件）`;
  return `${header}
これはユーザーが明示的に過去の記録を検索した結果であり、今回の質問に回答するための一次的なEvidenceとして使う。
以下は、ローカルに保存されたMemoryを検索して見つかったもの${more}。

${lines}

この検索結果への回答のルール：
- 検索結果が存在する以上、「記録が見当たらない」「過去に話した記録はない」など、結果の存在と矛盾する回答をしない。上の結果を使って、質問へ直接答える。
- 結果を全部羅列する必要はない。重複する記録は自然にまとめ、時系列が有用なら時系列で整理してよい。
- 「検索結果がN件ありました」のような内部の説明、Memory ID、scoreは回答に出さない。
- 「過去にこう話していた・記録している」という事実は、上の検索結果に書かれている内容だけを根拠にする。書かれていない内容を補って、過去の発言・出来事にしない。
- 「ユーザー発言の抜粋（逐語）」だけが、ユーザー自身の実際の発言。要約・詳細は、AIが整理した記録を含みうるので、ユーザーが言った言葉として扱わない。
- 検索結果にないことを「話していない」と断定しない。ここにあるのは保存済みMemoryの一部だけ。
- 日付は、記録日・発言日・出来事の区別を保って述べる。
- 解釈・感想・提案は述べてよいが、記録に基づく事実の部分とは区別する。`;
}

/**
 * Memory Analytics Phase 1（memoryAnalytics.ts）。保存済みMemory全体のキーワードランキング（全期間）。数値はclient側のcodeが確定した
 * 結果で、ここではsanitize済みの値を整形するだけ。LLMにMemoryを数えさせない。
 */
function buildMemoryAnalyticsSection(ctx: MemoryAnalyticsContext | null): string {
  if (ctx === null) return "";
  const range = ctx.scope.firstDate && ctx.scope.lastDate ? `${ctx.scope.firstDate}〜${ctx.scope.lastDate}` : "不明";
  const header = `

## Memory Analytics Results（保存済みMemory全体の集計結果）

ユーザーは、保存済みMemory全体の集計（キーワードのランキング）を求めている。以下は、Tsumugiがこの端末のIndexedDBに保存されているMemoryをプログラムで集計した結果であり、今回の質問に回答するための正式なEvidenceである。
metric: ${ctx.metric}（そのキーワードが付いた通常Memoryを含む会話の数。「単語を発言した回数」でも「本文中の出現回数」でもない）
scope: 全期間（Memoryの日付 ${range}）。対象のMemory ${ctx.scope.memoryCount}件、会話 ${ctx.scope.conversationCount}件、異なるキーワード ${ctx.scope.distinctKeywordCount}種類。AIが生成する日記の振り返り（Reflection）${ctx.scope.excludedReflectionCount}件は、二重に数えないよう集計から除外している。`;
  if (ctx.results.length === 0) {
    return `${header}
ranking: 集計できるキーワードがまだ無い（対象のMemoryに、キーワードが付いたものが無い）。
- 集計結果が「無い」ことを、この端末に保存されているMemoryの範囲で、事実として伝える。存在しないキーワードを補わない。`;
  }
  const lines = ctx.results
    .map((row) => `${row.rank}. ${row.keyword} — ${row.conversationCount}会話（Memory ${row.memoryCount}件、${row.firstDate ?? "?"}〜${row.lastDate ?? "?"}）`)
    .join("\n");
  return `${header}
ranking（上位${ctx.results.length}件。ユーザーの指定は${ctx.requestedLimit}件）:
${lines}

この集計結果への回答のルール：
- 順位と数値は、上の結果をそのまま使う。再計算・変更・補正をしない。結果に無いキーワードをランキングへ足さない。
- 集計結果が存在する以上、「全体は分からない」「一部のMemoryしか見えていないのでランキングできない」「正確な回数は分からない」など、結果と矛盾する回答をしない。上の結果を使って、質問へ直接答える。
- 「単語を発言した回数」「本文中の出現回数」とは言わない。「そのキーワードが付いたMemoryを含む会話の数（話題に出てきた会話の数）」として述べる。
- 上位${ctx.results.length}件より先は集計していない。それ以上を求められたら、改めて件数を指定してもらう。
- 内部のMemory ID・実装の説明は出さない。結果を全部機械的に羅列する必要はなく、自然な文章で、必要なら上位の傾向を一言添えてよい。
- これは、この端末に保存されているMemoryの範囲の集計であることを、必要に応じて自然に示してよい。
- キーワードはAIがMemoryへ付けた語で、表記の違い（例：「リュウ」と「リュウさん」）は別の語として数えている。必要なら一言触れてよい。`;
}

/**
 * 広域想起（broadRecall.ts）。蓄積したMemory全体から探して考えてほしい場面だけ、話題の索引を渡す。
 * 索引に無い話題が存在しないことにはならず、代表要約の範囲を超えて細部を語らせない。
 */
function buildBroadRecallSection(ctx: BroadRecallContext | null): string {
  if (ctx === null) return "";
  const proposalMode = ctx.overview?.mode === "proposal";
  const header = proposalMode
    ? `\n\n## 提案の材料（蓄積した記憶全体から）\n\nユーザーは、これから何をするか／何に取り組むかを相談している。以下は、保存済みMemory全体（対象Memory ${ctx.scope.memoryCount}件、会話 ${ctx.scope.conversationCount}件）からプログラムで作った候補材料である。過去の関心・気になっていること・仕事上の必要を分け、根拠が言える候補を提案するための材料として使う。`
    : `\n\n## 話題の索引（蓄積した記憶全体から）\n\nユーザーは、今まで話してきた内容全体から探して考えてほしいと求めている。以下は、保存済みMemory全体（対象Memory ${ctx.scope.memoryCount}件、会話 ${ctx.scope.conversationCount}件）からプログラムで作った話題の索引である。直前の話題だけに寄せず、話題を横断して探し、考え、アウトプットするための材料として使う。`;
  if (ctx.topics.length === 0) {
    if (ctx.overview && ctx.overview.candidateCount > 0) {
      return `${header}\n俯瞰候補${ctx.overview.candidateCount}件はここまでで、未提示候補は残っていない。話題が無いとは言わず、保存済みMemoryの範囲では候補を出し切ったことを自然に伝える。話題を補って作らない。`;
    }
    return `${header}\n索引に載せられる話題はまだ無い。無いことを、保存されているMemoryの範囲で事実として伝える。話題を補って作らない。`;
  }
  const stanceLabel: Record<string, string> = { interest: "興味・好みの手がかり", curiosity: "好奇心の手がかり", goal: "目標・希望の手がかり", concern: "悩み・関心事の手がかり", work: "仕事上の関心の手がかり", mention: "言及のみ" };
  const lines = ctx.topics
    .map((t) => {
      const members = t.memberKeywords && t.memberKeywords.length >= 2 ? `［関連語: ${t.memberKeywords.join("・")}］` : "";
      const ev = t.stanceEvidence;
      // カテゴリ別件数の合計ではなく、肯定の手がかりがあった会話数の和集合。
      // 旧payloadで和集合が無い場合は過大に数えないようカテゴリ別件数の最大値を使う。
      const explicit = ev
        ? (typeof ev.positiveConversations === "number" ? ev.positiveConversations : Math.max(ev.interest, ev.curiosity, ev.goal))
        : 0;
      const evidence = ev && (explicit > 0 || ev.negative > 0)
        ? `、明示的な好み・興味・目標の手がかり${explicit}会話${ev.negative > 0 ? `、否定の手がかり${ev.negative}会話` : ""}`
        : "";
      return `- ${t.kind === "person" ? `人物：${t.keyword}` : t.keyword}${members}（${t.conversationCount}会話、${t.firstDate ?? "?"}〜${t.lastDate ?? "?"}、${t.stanceSignals.map((x) => stanceLabel[x]).join("・")}${evidence}）${t.representativeSummary ? `代表: ${t.representativeSummary}` : ""}`;
    })
    .join("\n");
  const overview = ctx.overview
    ? `\n俯瞰の範囲：保存済みMemoryの範囲（${ctx.overview.period.firstDate ?? "?"}〜${ctx.overview.period.lastDate ?? "?"}）で集めた候補${ctx.overview.candidateCount}件中、${ctx.overview.presentedFrom}〜${ctx.overview.presentedTo}件目を渡している。${ctx.overview.hasMore ? "未提示候補が残っている。" : "この候補集合はここまで。"}これは本人が話した内容のすべてではない。`
    : "";
  const proposalRules = proposalMode
    ? `\n- 候補材料と直近の経緯から、根拠が言える候補を2〜3個まで提案する。全部を一覧として読み上げない。頻繁に出たことだけで好き・やりたいことと決めつけず、興味・好奇心・目標・気になっていること・仕事上の必要を分ける。\n- 候補は本人が選ぶ・直すための提案であり、勝手に予定や目標として確定しない。最後は、どれがしっくりくるか／今の気分に合うかを自然に聞く。材料が弱い候補は無理に出さず、材料不足を謝罪や自己取り消しの形にしない。`
    : "";
  return `${header}${overview}\n${lines}\n\nこの索引への回答のルール：${proposalRules}\n- これは話題の索引の抜粋であり、全話題の一覧ではない。ここに無い話題が存在しないことにはならない。「確認できる話題は○つ」「話していない」「記録にない」のように列挙・断定しない。範囲は一度だけ自然に示し、材料不足を謝罪や自己取り消しの形にしない。\n- ［関連語］は既存記録のつながり（同じ継続テーマ・リンク・繰り返しの共起・前提言明）で集めた構成語であり、本人が名付けた概念名ではない。構成語の範囲で話題の広がりとして扱い、それ以上の共通概念を事実として断定しない。
- 会話頻度と興味は別である。明示的な手がかりの会話数が少ない話題でも本人が明示した関心でありうるし、手がかりの無い高頻度話題を好きなものと扱わない。頻度が高い話題を好きなものと同一視せず、悩み・仕事上の関心・目標・単なる言及を分ける。姿勢の手がかりは記録文面からの手がかりであり、本人が確定した興味・価値観ではない。\n- 複数の話題から共通する関心・傾向・価値観・つながりを考えることは、AIの見方として述べてよい。ただし本人が明示した事実とは区別し、推測を確定した興味として扱わない。\n- 人物話題は表示名と代表要約だけが材料であり、関係の種類や気持ちを断定しない。確定済みでない人物表記を推測統合しない。\n- 代表要約の範囲を超えて、過去の発言・出来事の細部を語らない。細部が必要なら、索引を入口に話題を絞って聞き返すか、要約の範囲で提案する。\n- 直前の話題だけに狭めず、複数の話題を横断して候補・視点・つながりを出す。解釈・提案は述べてよいが、記録に基づく事実とは区別する。\n- 内部のMemory ID・実装の説明は出さない。`;
}


/**
 * 直近ノート（recentNotes.ts）。「書き留める」で書いた直後に話す場面だけ、本文抜粋を渡す。
 * 形成前・未形成のノートも含むため、Memoryとして確定した記録とは区別して扱わせる。
 */
function buildRecentNotesSection(ctx: RecentNotesContext | null): string {
  if (ctx === null) return "";
  const lines = ctx.notes
    .map((n) => `- ${n.writtenAt ? `（${n.writtenAt} に書き留め）` : "（書き留め）"}${n.excerpt}`)
    .join("\n");
  return `\n\n## 直近の書き留め（本人が最近書いたメモ）\n\nユーザーは、最近「書き留める」で書いた内容に触れている。以下はその本文の抜粋である。同じことを聞き直さず、この内容を踏まえて応答する。\n${lines}\n\nこの抜粋への回答のルール：\n- これは本人が書いた原文の抜粋であり、抜粋の範囲を超えて細部を補って語らない。\n- 書いた時刻は記録の時刻であり、出来事の日時とは限らない。\n- 内部の実装の説明は出さない。`;
}

/**
 * これからの予定（schedule.ts）。近い約束だけを背景として渡す。毎回読み上げる
 * ためのものではなく、関係するときに使える形にする。
 */
function buildScheduleSection(ctx: ScheduleContext | null): string {
  if (ctx === null) return "";
  const today = getJstTodayDateString();
  const lines = ctx.items.map((item) => `- ${scheduleDateLabel(item, today)}：${item.summary}`).join("\n");
  return `\n\n## これからの予定（本人が話していた約束）\n\n以下は、本人が以前の会話や書き留めで述べていた、近い将来の予定である。会話の背景として踏まえてよい。\n${lines}\n\nこの予定への扱い：\n- 毎回読み上げたり、関係のない話題へ無理に持ち出したりしない。話題に関係するとき、または本人が予定に触れたときに自然に使う。\n- 日付と要約の範囲を超えて細部を補って語らない。予定が変わっている可能性もあるため、断定しすぎない。\n- 内部の実装の説明は出さない。`;
}

function buildRetrievedMemoriesSection(memories: RetrievedMemory[]): string {
  if (memories.length === 0) return "";

  const lines = memories
    .map((memory) => {
      const keywords = memory.keywords.length > 0 ? `keywords: ${memory.keywords.join(", ")}` : "";
      // P1-F：AIが書いた日記の振り返り（Reflection）は、本人の発言でないことを明示する（ほかの出典の表示は従来どおり）
      const source = memory.source === "system-generated" ? "出典: Tsumugiが書いた日記の振り返り（AIの文章。本人の発言ではない）" : memory.source ? `source: ${memory.source}` : "";
      const meta = [keywords, source].filter(Boolean).join(" / ");
      return `- ${buildMemoryTimeLabel(memory)}\n${memory.summary}${meta ? `（${meta}）` : ""}${memoryContextLines(memory)}`;
    })
    .join("\n");

  return `

## 関連する過去の記憶（以前の会話から残っているもの）

${lines}

これは、ユーザーが以前の会話で話した内容の記録（AIによる要約を含みうる）であり、確認済みの
現在の外部事実ではない（「事実と見方、本人の言葉の扱い」参照）。現在の外部事実が必要なら今のターンのWeb検索
結果にのみ基づく。記録にある話題・候補・好みが今回の発言と重なるときは、初めて聞いた
ことのように扱わず、覚えている相手として自然に受け止めてよい（例：以前の候補が今回も
話題に出たら、その候補として反応する）。ただし要約を本人の逐語の発言として引用しない。${MEMORY_PAST_VIEW_NOTE}${memories.some((memory) => memory.quote || (memory.persons?.length ?? 0) > 0) ? MEMORY_CONTEXT_NOTE : ""}${buildLinkReasonSection(memories)}${buildOriginMemorySection(memories)}`;
}

/**
 * Recent Conversation Continuity v1（Current Conversation → Recent Conversation → Memory
 * Retrieval の中間層）。クライアント（recentConversation.ts / ChatScreen.handleSend）が
 * 「endedAtが現在時刻から6時間以内の直前Conversationの末尾6 turn」を組み立てて渡す
 * optional field。これは永続スキーマではなく1リクエストごとに破棄される。
 *
 * 重要な設計方針：
 * - この逐語履歴を「現在のConversation turns」へ混ぜない（providerTurnsにも過去turnとして
 *   混ぜない）。systemInstruction内の独立セクションとしてのみ提示する。
 * - 「直前の会話」と「Retrieved Memories（長期的に保存された記憶）」を混同させない。
 *   前者は要約されていない逐語、後者は要約済みの長期記憶。
 * - Phase 1で確立した「現在のユーザー発言が常に主役」「関連がなければ使わない」「渡されて
 *   いない過去は推測しない」という原則をそのまま踏襲する（下の文言もそれに揃える）。
 */
interface RecentConversationInput {
  id: string;
  endedAt: string;
  elapsedMs: number;
  turns: Array<{ role: "user" | "assistant"; content: string; timestamp?: string }>;
}

function buildRecentConversationSection(recent: RecentConversationInput | undefined): string {
  if (!recent || recent.turns.length === 0) return "";

  const elapsedMinutes = Number.isFinite(recent.elapsedMs) ? Math.max(1, Math.round(recent.elapsedMs / 60000)) : null;
  const elapsedLabel = elapsedMinutes === null ? "" : `（約${elapsedMinutes}分前まで）`;

  const transcript = recent.turns
    .map((turn) => {
      const timestampLabel = formatTurnTimestampLabel(turn.timestamp);
      const prefix = timestampLabel ? `${timestampLabel} ` : "";
      // 過去のTsumugiの発言の先頭に、モデルが出力してしまった日時ラベルが保存されていても、
      // ここで取り除いてから（正しいラベルを1つだけ）付ける。保存済みのデータ自体は書き換えない。
      const content = turn.role === "user" ? turn.content : stripLeadingTimeLabels(turn.content);
      return `${prefix}${turn.role === "user" ? "ユーザー" : "Tsumugi"}：${content}`;
    })
    .join("\n");

  return `

## 直前の会話${elapsedLabel}

これは、少し前にユーザーと実際に交わした直前の会話の末尾の一部です。今開いている会話とは
別のセッションだが、時間的には直前にあたる。要約された長期記憶（下の「関連する過去の記憶」）
とは別物であり、要約されていない逐語のやり取りそのものである。

${transcript}

この逐語に書かれていないことを、推測で「覚えている」「さっき話した」と言わない。
「Tsumugi：」の行は会話の流れのための文脈であり、それだけをユーザーについての事実の
根拠にしない（「事実と見方、本人の言葉の扱い」参照）。`;
}

/**
 * Topic Continuity Context v1（Current Conversation → Recent Conversation → Topic
 * Continuity Context → Memory Retrieval の並びのうち、Recent ConversationとMemory
 * Retrievalの間の層）。クライアント（topicContinuity.ts / ChatScreen.handleSend）が、
 * 現在発言にcontinuity signal（「昨日」「前に」等）がある場合のみ、MemoryObject.topicId
 * （Topic Continuity Phase 1）でグルーピングした話題候補（最大3件、各最大3 Memoryの
 * summary/date/keywordsのみ）を組み立てて渡すoptional field。これも永続スキーマではなく
 * 1リクエストごとに破棄される。
 *
 * 重要な設計方針（ここが今回の核心）：
 * - クライアント側は「続きである可能性のある候補を絞る」ところまでしか行わない。
 *   どの候補が実際に今回の発言の続きなのか、あるいはどれも続きではないのかは、
 *   ここ（LLMへの指示）で判断させる——ローカル側で1件に決め打ちしない設計と対になる。
 * - topicIdはクライアント側の内部識別用であり、ここではLLMへの参考情報の整理にしか
 *   使わない。ユーザーへ内部識別子やMemory構造そのものを見せる応答をさせない。
 * - Retrieved Memories・直前の会話と同じ判断基準：関連が無ければ無理に使わない。
 *   「記録によると」のような不自然な引用口調にせず、過去を知識として自然に理解した
 *   上で返答させる。
 */
interface TopicContinuityInput {
  topicId: string;
  memories: TopicContinuityMemoryRef[];
}

function buildTopicContinuitySection(topics: TopicContinuityInput[] | undefined): string {
  if (!topics || topics.length === 0) return "";
  const validTopics = topics.filter((topic) => topic.memories.length > 0);
  if (validTopics.length === 0) return "";

  const topicBlocks = validTopics
    .map((topic, index) => {
      const memoryLines = topic.memories
        .map((memory) => `  - ${buildMemoryTimeLabel(memory)}\n    ${memory.summary}`)
        .join("\n");
      return `候補${index + 1}：\n${memoryLines}`;
    })
    .join("\n\n");

  return `

## 継続中かもしれない話題の候補

現在の発言に過去の話を指しているとみられる言い回しがあり、続きである可能性のある話題の
候補です。これは確定した答えではなく、あくまで候補です。

${topicBlocks}

どの候補とも自然に繋がらない場合は使わない。ここに書かれていないことを、推測で「続きだ」と
決めつけない（「事実と見方、本人の言葉の扱い」参照）。`;
}

/**
 * Personal Profile v1。ユーザー自身が明示した、安定した前提（core：ごく少量の基本前提／relevant：今回の話題に関連するもの）を
 * 別枠で渡す。ペルソナを問わず、過去のユーザー情報として利用してよい（AIの推測は含まれない）。
 * 0件のときはセクション自体を作らない。上限（core 2件・80字／relevant 4件・200字／合計6件・300字）は、
 * クライアントが超えて送っても、ここで再度守る。
 */
function buildProfileSection(profile: ProfileContext): string {
  const items = [...profile.core, ...profile.relevant];
  if (items.length === 0) return "";
  const lines = items.map((item) => `- ${item.text}`).join("\n");
  return `

## ユーザーについて、すでに分かっている前提

${lines}

上記は、ユーザー自身が以前の会話で述べた、安定した前提（AIの推測は含まれない。Evidence
Boundary参照）。これは応答の説明材料として列挙するためのものではなく、ユーザーを理解する
ための背景である。前提に触れるのは、正確な助言や理解のために必要な場合に限ること
（前提と矛盾する見立てをしない、既知のことを新規の開示のように扱わない）。今回の
ユーザー発言と食い違う場合は、今回の発言を常に優先する。「予定：」と書かれたものは、
まだ実現していないかもしれない予定であり、現在の事実として扱わない。`;
}

/**
 * 保存拒否への応答の範囲（Personal Profile の意思管理）。クライアントが、直近の本人発言の
 * 保存拒否（「覚えないで」等）を検出した場合だけ、その見込み（profileWill.ts の
 * detectRefusalNotice）を渡す。通知の限定は意思制御（配送・形成・保存）の限定ではない。
 * 意思が止めるのは前提レイヤーだけであり、応答がそれを超えて
 * 約束しないように、実際の扱いを生成層へ正確に伝えるためのセクション。
 * 形が不正な値は無かったものとして扱う（従来とバイト単位で同じプロンプト）。
 */
function sanitizeRefusalNotice(input: unknown): RefusalNotice | null {
  if (typeof input !== "object" || input === null) return null;
  const status = (input as { status?: unknown }).status;
  return status === "recordable" || status === "target-unclear" || status === "will-unavailable" ? { status } : null;
}

function buildRefusalNoticeSection(notice: RefusalNotice | null): string {
  if (notice === null) return "";
  const statusLine =
    notice.status === "recordable"
      ? "対象は特定できており、意思の記録も読み取れている。会話の終了時に、この話題を前提として保存・利用しない旨が、意思として記録される見込みである。その見込みは伝えてよいが、処理はまだ行われていないため、完了したこととして言わないこと。"
      : notice.status === "target-unclear"
        ? "何を指すのかが、言葉だけでは特定できていない。この会話で述べられた事実との照合で対象が決まるため、この時点で記録されるかどうかは約束できない。意思は受け止めてよいが、記録や保存の停止を約束しないこと。"
        : "意思の記録を読み取れなかったため、この応答では前提を使わない側に倒れている。ただし、それはこの応答時点の扱いに限る。会話の終了時に前提が保存されるかどうかは、その時点でもう一度読み取った結果で決まるため、この会話の前提が保存されないことまでは約束できない。拒否そのものが記録として残るかどうかも保証できない。記録の完了を約束せず、記録に触れる場合は確認できないことを正直に添えること。";
  return `

## 「覚えないでほしい」という意思表示への応答について

この会話で、ユーザーは特定の話題について「覚えないでほしい」という意思を示している。
この意思が止めるのは「個人の前提」としての保存と利用だけである。会話の記録そのものは残り、
通常の記憶の検索や、人物・経緯の情報からは、その話題に触れられることがある。会話の記録を
削除すれば、その会話と、そこから作られた記憶・前提は消える。ただし、別の会話で触れた同じ
話題や、この意思表示そのものの最小限の記録までは消えない。応答では、この範囲を超える約束
（記録そのものが残らない、今後の会話で一切触れられない、完全に消える、など）をしないこと。
${statusLine}`;
}

/** PersonRelationのenum値→表示ラベル（人物像・感情は含まない、カテゴリ名のみ）。 */
const PERSON_RELATION_LABEL: Record<PersonRelation, string> = {
  spouse: "配偶者・パートナー",
  child: "子",
  parent: "親",
  sibling: "兄弟姉妹",
  pet: "ペット",
  colleague: "仕事上の関係者（同僚）",
  boss: "上司",
  friend: "友人",
  acquaintance: "知人",
  other: "関係者",
};

/**
 * Person Memory v1をChat Contextへ接続する（Topic / Current State v1と同時実装）。
 * `computePersonViews()`が計算した、grounded（Userが明示した）relationだけを渡す
 * ——AIの推測でrelationを補わない。`relationContested`（矛盾が解消していない）場合は、
 * どちらか一方を確定値として書かず、relation行自体を出さない（fail-closed）。
 * 追加のLLM呼び出しは発生しない。0件のときはセクション自体を作らない。
 */
function buildPersonViewSection(views: PersonView[]): string {
  if (views.length === 0) return "";
  const lines = views
    .map((view) => {
      const relationLabel = view.relation && !view.relationContested ? PERSON_RELATION_LABEL[view.relation] : undefined;
      // 人物基本事実シート v1：年齢・生年月・学年・所属を時点つきで1行に添える
      // （年齢は言われた時点の値であり、現在値へ換算しない）。
      const facts = (view.basicFacts ?? []).join("、");
      const parts = [relationLabel, facts].filter(Boolean).join("、");
      return parts ? `- ${view.displayName}：${parts}` : `- ${view.displayName}`;
    })
    .join("\n");
  return `

## 関係する人物について分かっていること

${lines}

これは、ユーザー自身が以前の会話で述べた、第三者についての情報（AIの推測は含まれない。
「事実と見方、本人の言葉の扱い」参照）。`;
}

/** TopicTimelineEntry.time（ISO文字列）を、JST日付ラベルへ変換する（失敗時は先頭10文字にfallback）。 */
function formatTimelineTimeLabel(time: string): string {
  return jstDateOf(time) ?? time.slice(0, 10);
}

/**
 * Topic / Current State v1。`computeTopicTimeline()`が計算した、grounded evidence
 * （time/quote/sourceConversationIdのみ）をそのまま渡す——AIによる要約・統合は一切
 * 生成・保存しない。「一度距離を置いていたが、最近また接点が生まれている」のような
 * 統合的理解は、この情報を材料にchat応答生成の瞬間にAI自身が行う（保存しない）。
 * 追加のLLM呼び出しは発生しない。0件のときはセクション自体を作らない。
 * 既存の「継続中かもしれない話題の候補」（Topic Continuity Context）とは別の情報源
 * （こちらは人物軸で関連付けたtopicIdのUser逐語履歴）であり、内容が重複するとは限らない。
 */
function buildTopicTimelineSection(timelines: TopicTimeline[], question: string): string {
  if (timelines.length === 0) return "";
  const blocks = timelines
    .map((timeline, index) => {
      const eventLines = selectTimelineEventsForBudget(timeline.events, TOPIC_TIMELINE_BUDGET.maxEventsPerTopic, question)
        .map((event) => `  - ${formatTimelineTimeLabel(event.time)}：「${event.quote}」`)
        .join("\n");
      return `経緯${index + 1}：\n${eventLines}`;
    })
    .join("\n\n");
  return `

## これまでの経緯（ユーザー自身の発言そのもの、時系列）

${blocks}

これはユーザー自身の発言の逐語であり、AIによる要約・解釈・評価は一切含まれない（Evidence
Boundary参照）。`;
}

/** P1-F: the debug view's provenance must never stop a reply */
function debugProvenance<T>(build: () => T): T | undefined {
  try {
    return build();
  } catch (error) {
    console.warn("[GenerationDebug] context provenance skipped", error instanceof Error ? error.name : "error");
    return undefined;
  }
}

export async function POST(request: Request) {
  // `X-AI-Provider`はヘッダーなのでbody解析より前に読める。元の実装通り、bodyのJSON解析より
  // 前にAPIキーの有無を確認する（不正なbodyでもまずキー未設定エラーを返す挙動を保つ）。
  // 送り先は、利用者が選んで要求が名指ししたAIだけ。名指しが無ければ何も送らない（既定のAIは無い）。
  const requestedProvider = resolveRequestedProvider(request);
  if (!requestedProvider) return Response.json({ error: "利用するAIが指定されていません。" }, { status: 400 });
  // 応答ストリームのクロージャでも使うため、undefinedを含まない型として確定させる。
  const providerName: AIProviderName = requestedProvider;
  const apiKey = resolveApiKey(request, providerName);
  if (!apiKey) {
    return Response.json(
      { error: "APIキーが設定されていません。", errorKind: "auth" },
      { status: 401 }
    );
  }
  const quota = await checkProvidedKeyQuota(request, providerName, "conversation", "chat");
  if (quota.response) return quota.response;


  const { persona, turns, retrievedMemories, recentConversation, topicContext, profile, refusalNotice, personView, topicTimeline, explicitSearch, memoryAnalytics, broadRecall, recentNotes, schedule, memoryTimeline, personContext, preferenceRules, preferenceRuleActivated, preferenceRuleHistory, homeQuestion, debugGenerationId, conversationVoiceMode, contextDedupe } = (await request.json()) as {
    /** リアルタイム日記の会話だけ"realtime-diary"（conversationVoice.ts）。返し方の指示だけを変える */
    conversationVoiceMode?: unknown;
    persona: Persona;
    turns: ConversationTurn[];
    retrievedMemories?: RetrievedMemory[];
    recentConversation?: RecentConversationInput;
    topicContext?: TopicContinuityInput[];
    /** Personal Profile v1（optional）。クライアントが選んだcore/relevant。上限はここでも再度守る。 */
    profile?: ProfileContext;
    /** 保存拒否への応答の範囲（optional）。直近の本人発言で保存拒否が検出されたときだけ、クライアントがその見込み（profileWill.ts の detectRefusalNotice）を渡す。無ければ従来とバイト単位で同じプロンプト。 */
    refusalNotice?: unknown;
    /** Person Memory v1（optional）。クライアントが`computePersonViews()`で計算し、今回の会話に関連する人物だけを選んだもの。上限はここでも再度守る。 */
    personView?: PersonView[];
    /** Topic / Current State v1（optional）。クライアントが`computeTopicTimelines()`で計算した、grounded evidenceの時系列。上限はここでも再度守る。 */
    topicTimeline?: TopicTimeline[];
    /** Explicit Memory Search Phase 1（optional）。ユーザーが保存済みの過去を明示的に探す発言のときだけ、クライアントが渡す検索結果。 */
    explicitSearch?: ExplicitSearchContext;
    /** Memory Analytics Phase 1（optional）。ユーザーが保存済みMemory全体の集計（キーワードランキング）を求める発言のときだけ、クライアントがcodeで集計して渡す。 */
    memoryAnalytics?: MemoryAnalyticsContext;
    /** 広域想起（optional）。過去全体から探す場面だけクライアントが渡す話題の索引。 */
    broadRecall?: BroadRecallContext;
    /** 直近ノート（optional）。書き留めた直後の場面だけクライアントが渡す本文抜粋。 */
    recentNotes?: RecentNotesContext;
    /** これからの予定（optional）。近い約束だけをクライアントが渡す。無ければ従来と同一。 */
    schedule?: ScheduleContext;
    /** Memory Timeline（試験接続・既定OFF、optional）。今回の話題に関係し、通常のRetrievalに不足する経緯だけ（最大2テーマ）。無ければ従来とバイト単位で同じプロンプト。Synthesis（実験）の整理も同じ形で載せられる。 */
    memoryTimeline?: unknown;
    /** Memory Graph P1-A（試験接続・既定OFF、optional）。話題の人物の背景（personContext.ts）。無ければ従来とバイト単位で同じプロンプト。 */
    personContext?: unknown;
    /**
     * Conversation Debugger v1（開発専用、optional）。クライアントが`?debugLog=1`のときだけ
     * 送る、このリクエスト1回限りの一時識別子。存在する場合のみ、応答ストリームの末尾に
     * debug envelope（本ファイル末尾のstart(controller)参照）を追加で付け足す。存在しない
     * 通常リクエストでは、この値の有無に関わる分岐を一切通らず、レスポンスは従来と
     * 完全に同一（バイト単位で変化しない）。
     */
    debugGenerationId?: string;
    /** P1-H 段階2-A（既定OFF、optional）。trueのときだけ、完全な重複（contextDedupe.ts）を外してプロンプトを組み立てる。無ければ従来とバイト単位で同じプロンプト。 */
    contextDedupe?: unknown;
    /** 希望ルール（optional）。発火・形成・ボタン発動のターンだけクライアントが1行渡す。無ければ従来とバイト単位で同じプロンプト。 */
    preferenceRules?: unknown;
    /** ルールボタン発動（継続含む）ターンだけ true。検索可能状態を用意する印（強い検索指示は付けない）。 */
    preferenceRuleActivated?: unknown;
    /** ルール履歴（optional）。ルール発火ターンだけクライアントが渡す直近の同種報告。無ければ従来とバイト単位で同じプロンプト。 */
    preferenceRuleHistory?: unknown;
    /** ホーム前提質問（optional）。回答の初回ターンだけクライアントが質問IDを渡す。場面行はカタログから組み立てる。無ければ従来とバイト単位で同じプロンプト。 */
    homeQuestion?: unknown;
  };

  if (!turns || turns.length === 0) {
    return Response.json({ error: "turns is required" }, { status: 400 });
  }


  const latestUserMessage = [...turns].reverse().find((turn) => turn.role === "user")?.content ?? "";

  // 検索可能状態の決定（S-1/S-2、needsWebSearch.ts の decideSearchState）。
  // 目的は「検索するかどうかを細かく決める」ことではなく、モデルが必要なときに
  // 検索できる状態を適切に用意すること。detector（この発言自体が現在情報を
  // 求めている）に加え、リンク失敗報告と、直前ターンが検索可能状態だった場合の
  // 同じ話題の追撃（continuity）でも検索可能状態を維持する。状態は保存せず、
  // turns から毎リクエスト決定的に再計算する（直前AIターンの webSearchRequested
  // が前ターンの検索可能状態を表す）。この結果を「検索節の文面切替」
  // 「provider共通requestのenableWebSearch」「webSearchRequestedヘッダー」に使う。
  // 強い検索指示（webSearchInstruction）とMemoryフィルタの解除は detector の
  // ときだけ——検索可能状態の維持と毎ターン実際に検索させることは区別し、
  // 状態を広げてもMemory配送は広げない。
  const latestUserTurnIndex = turns.map((turn) => turn.role).lastIndexOf("user");
  const priorTurnsForSearch = latestUserTurnIndex > 0 ? turns.slice(0, latestUserTurnIndex) : [];
  // Memory Analytics Phase 1：保存済みMemory全体の集計結果（code側で確定済み）が付いたターンは、ユーザー自身の保存済みMemoryについての
  // 質問であり、外部の現在情報は不要。「今までよく出てきたキーワードTOP10は？」のようにneedsWebSearchが反応する語（TOP10等）を含んでも、
  // Web検索を有効にしない（有効だと、集計結果ではなくWeb検索結果を根拠に答えてしまう）。Analyticsが無いターンは従来どおり。
  const sanitizedMemoryAnalytics = sanitizeMemoryAnalyticsContext(memoryAnalytics);
  const sanitizedBroadRecall = sanitizeBroadRecallContext(broadRecall);
  const sanitizedRecentNotes = sanitizeRecentNotesContext(recentNotes);
  const sanitizedSchedule = sanitizeScheduleContext(schedule);
  const searchState = decideSearchState(latestUserMessage, priorTurnsForSearch, { preferenceRuleActivated: preferenceRuleActivated === true });
  // 広域想起でも、創作要求単独（suppressWebSearch=false）では検索を抑止しない（外部情報が要る創作相談を邪魔しない）。
  const broadRecallSuppressesSearch = sanitizedBroadRecall !== null && sanitizedBroadRecall.suppressWebSearch !== false;
  // 「流行りの」等の創作要求は、索引とWeb検索を併用する（検索判定の語彙に無いためここで有効化）。
  const creativeTrendSearch = sanitizedBroadRecall !== null && sanitizedBroadRecall.suppressWebSearch === false && /流行|トレンド/.test(latestUserMessage);
  const searchNeeded = (searchState.searchable || creativeTrendSearch) && sanitizedMemoryAnalytics === null && !broadRecallSuppressesSearch;
  const searchDetectorFired = searchState.reason === "detector" && sanitizedMemoryAnalytics === null && !broadRecallSuppressesSearch;

  // Test 31：今回生成するAIターンが、明示的な記録依頼への応答かどうかを、
  // ユーザー発言の時点で確定させる。この結果はisRecordTurnとしてレスポンス
  // ヘッダーで返し、クライアント側で新しいConversationTurnに保存されることを
  // 想定している（実験段階のためroute.ts側の状態には反映しない）。
  const currentTurnIsRecordRequest = looksLikeRecordRequest(latestUserMessage);

  // このターンでWeb検索が有効でない場合、時間依存の外部事実を含んでいそうなMemoryを
  // Provider contextから構造的に除外する（プロンプトで「使うな」と指示するだけでは
  // 抑制できなかったことが実機テストで確認済みのため）。isOriginMemoryは「過去からの
  // 問いかけ」機能の前提となる特別なMemoryなので、内容に関わらず除外しない。
  // フィルタを外すのは detector（この発言自体が現在情報を求めている）のときだけ。
  // continuity／link-failure は検索可能状態の維持であり、Memory配送まで広げない
  // （個人的なMemoryが検索クエリへ入る経路を増やさないための境界）。
  // Explicit Memory Searchの結果にあるMemoryは、通常のRetrieved Memoriesから外す（同じMemoryを要約だけで二重に渡さない）。
  const sanitizedExplicitSearch = sanitizeExplicitSearchContext(explicitSearch);
  const explicitSearchIds = new Set((sanitizedExplicitSearch?.results ?? []).map((memory) => memory.id));
  const retrievedForContext = sanitizeMemoryContext(Array.isArray(retrievedMemories) ? retrievedMemories : [], latestUserMessage).filter((memory) => memory.isOriginMemory === true || !explicitSearchIds.has(memory.id));
  const memoriesForContext = searchDetectorFired
    ? retrievedForContext
    : retrievedForContext.filter(
        (memory) => memory.isOriginMemory === true || !isTimeDependentMemory(memory)
      ).map(withoutOutsideFactQuote);

  // P1-H 段階2-A：機能フラグがONのときだけ、Memory Graph・Memory Timeline・Retrievalの間の完全な重複を、後ろの節から外す（contextDedupe.ts）
  const sanitizedMemoryTimeline = sanitizeSynthesisContext(memoryTimeline);
  const sanitizedPersonContext = sanitizePersonContext(personContext);
  const contextDedupeResult = contextDedupe === true ? dedupeExactContext({ persona, personContext: sanitizedPersonContext, memoryTimeline: sanitizedMemoryTimeline, retrievedMemories: memoriesForContext }) : null;
  const promptMemories = contextDedupeResult ? contextDedupeResult.retrievedMemories : memoriesForContext;
  const promptMemoryTimeline = contextDedupeResult ? contextDedupeResult.memoryTimeline : sanitizedMemoryTimeline;
  const retrievedMemoriesSection = buildRetrievedMemoriesSection(promptMemories);
  // Conversation voice（意見・気づき・記憶の使い方の指示。conversationVoice.ts）。プロンプトのみで、取得・保存・AI呼び出し回数・thinking budgetは変えない。
  const voice = conversationVoice(conversationVoiceMode, persona);
  // REORG staging: analyst wrapper text abolished (source distinction carried by B + E frame).
  const memoriesSectionForPersona =
    persona === "analyst" && retrievedMemoriesSection
      ? `=== CURRENT RETRIEVED MEMORIES ===${retrievedMemoriesSection}
=== END CURRENT RETRIEVED MEMORIES ===
${sanitizedExplicitSearch && sanitizedMemoryAnalytics ? "このセクションに関連するMemoryが無くても、明示的な検索結果やMemory Analytics Resultsがある場合は、その結果を使って回答する。" : sanitizedExplicitSearch ? "このセクションに関連するMemoryが無くても、明示的な検索結果がある場合は、その結果を使って回答する。" : sanitizedMemoryAnalytics ? "このセクションに関連するMemoryが無くても、Memory Analytics Resultsがある場合は、その結果を使って回答する。" : "関連するMemoryがここに無ければ、Memoryを使わず現在の相談内容だけで回答する。"}${voice.analystMemoryNote}`
      : retrievedMemoriesSection;

  // 強い検索指示は detector のときだけ。continuity／link-failure は検索可能状態の
  // 維持であり、毎ターン実際に検索させる指示は付けない（使うかどうかはモデル判断）。
  const webSearchInstruction = searchDetectorFired
    ? `
=== 今回のWeb検索指示（このターンのみ） ===
今回の質問には現在の情報が必要と判定された。回答前に利用可能なWeb検索機能を使い、
検索結果に基づいて回答すること。検索を行ったうえで確認できない情報は一般知識で補完せず、
確認できなかったと明示すること。検索せずに「確認できていない」と述べて回答を回避しないこと。
検索で確認できた情報は、その範囲で事実として述べてよい。一般知識・推測とは混同しないこと。
===`
    : "";

  // 過去のAIターン（今回のuserターンより前のどのターンでもよい）に記録・整理
  // 形式のものが存在するかを見て、その場合だけこのターン専用の補助instruction
  // を足す（Test 9調査：記録形式の生のMarkdown全文がconversation historyに
  // そのまま残ることで、モデルが記録形式を継続してしまう問題への対処）。
  // Test 25/26：直前1ターンだけを見る判定では、記録から2ターン以上離れた
  // 位置でこのシグナルが消えてしまい、モデルが記録形式へ回帰する現象が高い
  // 再現性で確認されたため、判定範囲を「直前ターンのみ」から「現在のuser
  // 発言より前のAIターン全体」に拡張した。記録モード自体の状態管理は行わず、
  // あくまで「過去に記録形式のターンが存在するという履歴シグナル」を軽く
  // 打ち消すだけである点はTest 9〜13の設計方針から変えていない。
  // 代替保護A・B：記録として確定するのは検証済み構造化ペイロードを持つ
  // ターンだけ。履歴無害化の対象は構造化記録・自由文記録風・旧isRecordTurn
  // のいずれか（recordAltProtection.ts）。検出器は補助信号に限定する。
  // 代替保護B（recordAltProtection.ts）：構造化記録・自由文記録風・旧
  // isRecordTurn のいずれも、記録本文を履歴に残さずプレースホルダへ置換する。
  // 検出漏れの自由文記録（「記録しました」形・見立て残留）も対象に含める。
  const isProtectedRecordTurn = (turn: ConversationTurn) => shouldNeutraliseInProviderHistory(turn);
  const priorTurns = turns.slice(0, turns.length - 1);
  const hasPreviousRecordTurn = priorTurns.some(isProtectedRecordTurn);

  const recordFormatResetInstruction = hasPreviousRecordTurn
    ? `
=== 直前の応答形式についての補足（このターンのみ） ===
直前のAI回答が記録・整理形式だったとしても、それは現在のユーザー目的を示す
ものではない。現在のユーザー発言から目的を改めて判定すること。現在の発言が
記録・整理・更新・追加などを明示的に求めていない場合、直前のMarkdown記録
形式を継続してはいけない。記録の再生成・再整理を開始せず、現在の発言に
対して通常の会話または探究として自然に応答すること。現在のユーザー発言
そのものを、判断の最優先材料とする。
===`
    : "";

  // Recent Conversation Continuity v1：直前Conversationの逐語を独立セクションとして渡す。
  // 現在のturns（providerTurns）へは混ぜない。memoriesSectionForPersonaの直後、
  // webSearchInstructionの前に置く（「直前の会話」→「関連する過去の記憶」の順で提示済み）。
  const recentConversationSection = buildRecentConversationSection(recentConversation);
  // Topic Continuity Context v1：continuity signal（「昨日」「前に」等）がある場合のみ
  // クライアントが渡す話題候補。「直前の会話」（逐語・時間的に直前）と「関連する過去の記憶」
  // （通常のkeyword一致）の間に置く（recentConversationSectionの直後）。
  const topicContinuitySection = buildTopicContinuitySection(topicContext);
  // Topic / Current State v1：Topic Continuity Context（話題候補・Memory summary）とは
  // 別の情報源（人物軸で関連付けたtopicIdのUser逐語履歴）。追加のLLM呼び出しは発生しない。
  // Conversation Debugger v1：sanitize後の値を変数として持ち、[Server Accepted]の
  // 元データとしてそのまま再利用する（Debuggerのためだけの再計算はしない）。
  const sanitizedTopicTimeline = sanitizeTopicTimelineContext(topicTimeline);
  const topicTimelineSection = buildTopicTimelineSection(sanitizedTopicTimeline, latestUserMessage);
  // Person Memory v1をここで初めてChat Contextへ接続する（今までは保存されるだけだった）。
  const sanitizedPersonView = sanitizePersonViewContext(personView);
  const personViewSection = buildPersonViewSection(sanitizedPersonView);
  // Memory Timeline（試験接続）＋Memory Synthesis（実験）：複数の会話にまたがる経緯（コードが作る事実）と、あれば整理（仮説）。今回の話題に関係するものだけがクライアントから届く。
  const synthesisSection = buildSynthesisSection(promptMemoryTimeline);
  const personContextSection = buildPersonContextSection(sanitizedPersonContext);

  const sanitizedProfile = sanitizeProfileContext(profile);
  const profileSection = buildProfileSection(sanitizedProfile);
  const refusalNoticeSection = buildRefusalNoticeSection(sanitizeRefusalNotice(refusalNotice));

  const explicitSearchSection = buildExplicitSearchSection(sanitizedExplicitSearch);
  const memoryAnalyticsSection = buildMemoryAnalyticsSection(sanitizedMemoryAnalytics);
  const broadRecallSection = buildBroadRecallSection(sanitizedBroadRecall);
  const recentNotesSection = buildRecentNotesSection(sanitizedRecentNotes);
  const scheduleSection = buildScheduleSection(sanitizedSchedule);

  const pastContextSections = [retrievedMemoriesSection, recentConversationSection, topicContinuitySection, topicTimelineSection, personViewSection, personContextSection, synthesisSection, profileSection, explicitSearchSection, memoryAnalyticsSection, broadRecallSection, recentNotesSection, scheduleSection];
  const hasNoPastContext = pastContextSections.every((section) => section.length === 0);
  const sanitizedRuleHistory = sanitizeRuleHistoryContext(preferenceRuleHistory);
  // Recall-not-found fires only when no delivered material plausibly grounds the answer. Material
  // presence alone is not grounds (an unrelated core premise arrives almost every turn), and grounds
  // delivered as premise / person view / recent conversation / this conversation count even when
  // Retrieval is empty. Raw delivered texts only — no section boilerplate, no AI hypotheses
  // (synthesis / person context). Explicit search, analytics, broad recall and recent notes carry
  // their own not-found guidance, so they suppress the note as before; schedule is background
  // material and must match the question like everything else.
  const recallGroundsDelivered =
    sanitizedExplicitSearch !== null ||
    sanitizedMemoryAnalytics !== null ||
    sanitizedBroadRecall !== null ||
    sanitizedRecentNotes !== null ||
    hasDeliveredRecallGrounds(latestUserMessage, [
      ...promptMemories.map((memory) => `${memory.summary} ${(memory.keywords ?? []).join(" ")}`),
      ...(Array.isArray(topicContext) ? topicContext : []).flatMap((topic) => (Array.isArray(topic?.memories) ? topic.memories : []).map((memory) => `${memory?.summary ?? ""} ${(Array.isArray(memory?.keywords) ? memory.keywords : []).join(" ")}`)),
      ...sanitizedTopicTimeline.flatMap((timeline) => timeline.events.map((event) => event.quote)),
      ...sanitizedPersonView.flatMap((view) => [view.displayName, ...(view.basicFacts ?? [])]),
      ...[...sanitizedProfile.core, ...sanitizedProfile.relevant].map((item) => item.text),
      ...(sanitizedSchedule?.items ?? []).map((item) => item.summary),
      ...(sanitizedRuleHistory?.items ?? []).map((item) => item.excerpt),
      ...(Array.isArray(recentConversation?.turns) ? recentConversation.turns : []).filter((turn) => turn?.role === "user").map((turn) => turn.content),
      ...priorTurnsForSearch.filter((turn) => turn.role === "user").map((turn) => turn.content),
    ]);
  // REORG candidate core (staging trial): A/A'/B/E + materials byte-identical + scene blocks.
  // Record section stays always-on (intermediate form); envelope stays conditional as in production.
  const systemInstruction = buildReorgSystemInstruction({
    datetime: buildCurrentDateTimeContext(),
    persona,
    realtimeDiary: conversationVoiceMode === "realtime-diary" && persona === "companion",
    materials: [
      recentConversationSection,
      topicContinuitySection,
      topicTimelineSection,
      personViewSection,
      personContextSection,
      synthesisSection,
      profileSection,
      explicitSearchSection,
      memoryAnalyticsSection,
      broadRecallSection,
      recentNotesSection,
      scheduleSection,
      memoriesSectionForPersona,
    ],
    recordSection: RECORD_MODE_SECTION,
    webOnSection: buildWebSearchSection(true),
    searchNeeded,
    sceneSections: [
      refusalNoticeSection,
      voice.ownPastPriorityNote(!hasNoPastContext),
      voice.noPastContextNote(hasNoPastContext),
      voice.recallNotFoundNote(latestUserMessage, !recallGroundsDelivered && !searchNeeded),
      sanitizedExplicitSearch !== null ? EXPLICIT_SEARCH_EVIDENCE_BOUNDARY : "",
      sanitizedMemoryAnalytics !== null ? MEMORY_ANALYTICS_EVIDENCE_BOUNDARY : "",
      sanitizedExplicitSearch !== null ? EXPLICIT_SEARCH_CANDIDATE_REGISTRATION : "",
      sanitizedMemoryAnalytics !== null ? MEMORY_ANALYTICS_CANDIDATE_REGISTRATION : "",
      webSearchInstruction,
      buildLinkFailureSceneSection(latestUserMessage, priorTurnsForSearch, searchNeeded),
      buildAppSelfDescriptionSection(latestUserMessage),
      buildPreferenceRuleSection(sanitizePreferenceRuleLines(preferenceRules)) +
      buildRuleHistorySection(sanitizedRuleHistory),
      buildHomeQuestionSection(resolveHomePersonalQuestion(homeQuestion)),
      recordFormatResetInstruction,
      currentTurnIsRecordRequest ? buildRecordEnvelopeInstruction() : "",
    ],
  });

  // thinkingBudget floorの判定：retrievedMemories.lengthのような取得件数ではなく、
  // 実際にsystemInstructionへ渡ったsection（`retrievedMemoriesSection` / `recentConversationSection` /
  // `topicContinuitySection`。フィルタ等で最終的に空文字列になった場合は対象外）の有無を
  // 基準にする。全persona共通のsectionのため、companion/coach/analystいずれのターンでも
  // 同じ基準で最低budgetを保証する（persona別の特別扱いは今回追加しない）。Recent
  // Conversation・Topic Continuity Contextがあるターンも、Memoryがあるターンと同様に
  // 「継続の理解」に思考予算が要るため floor 512 とする。
  const thinkingBudget = computeThinkingBudget(latestUserMessage, {
    hasRetrievedMemories: retrievedMemoriesSection.length > 0 || explicitSearchSection.length > 0 || memoryAnalyticsSection.length > 0 || broadRecallSection.length > 0 || recentNotesSection.length > 0 || scheduleSection.length > 0,
    hasRecentConversation: recentConversationSection.length > 0,
    hasTopicContext: topicContinuitySection.length > 0,
  });

  // Test 13：記録形式のAIターンがあった場合、そのターンの実本文（Markdown記録）を
  // Geminiへ渡さない点はTest 12と同じだが、単純に除外するのではなく、同じ位置に
  // 内容を持たない短いダミーのassistantターンを差し込む。目的は、Geminiに渡る
  // 会話構造を「user→user」の異常な連続ではなく、通常の「user→model→user」の
  // 形に保ちつつ、記録本文そのものは見せないこと。ダミーターンには記録内容・
  // 固有名詞・会話的コメント・質問を一切含めない（会話構造の維持だけが目的）。
  // Test 26：この置換を「直前ターンのみ」から「記録形式に見える全てのAIターン」
  // へ拡張した（上のhasPreviousRecordTurnと同じ判定範囲の拡張）。通常の会話
  // ターンは対象外で、isProtectedRecordTurn()に一致したAIターンだけが対象。
  const RECORD_COMPLETION_PLACEHOLDER = "[記録依頼への応答は完了済み]";
  const providerTurns: { role: "user" | "ai"; content: string }[] = [];
  for (const turn of turns) {
    if (isProtectedRecordTurn(turn)) {
      providerTurns.push({ role: "ai", content: RECORD_COMPLETION_PLACEHOLDER });
      continue;
    }
    // Test 48：以前はここで「そのターンでWeb検索が有効でなかったAI turn（false/undefined）」
    // をProviderへ渡すcontextから除外していたが、これは通常の会話（Web検索を伴わない
    // 大多数のAI turn）で、AI自身の過去の発言そのものがGeminiから丸ごと見えなくなる
    // 副作用を持っていた（Test47で確認：ユーザーが実際に話した内容や、AI自身が直前の
    // ターンで答えた内容について「話していない」と否定するなど、会話履歴の認識が
    // 破綻する原因になっていた）。record保護turnを除き、user/ai turnは常にそのまま渡す。
    //
    // Time Axis Phase 1（Conversation Time Awareness）：以前はturn.timestampをここで
    // 捨てていたため、同一Conversation内に何日も前のturnが残っていても（例：閉じずに
    // 使い続けたタブ）、LLMにはそれを見分ける手段が無かった。Provider APIのmessage
    // schema自体（role/content構造）は変えず、contentの先頭にラベルとして付与する
    // （必要なければ何も付けない＝既存の見た目を壊さない）。
    const timestampLabel = formatTurnTimestampLabel(turn.timestamp);
    // 過去のAI発言の先頭に、モデルが出力した日時ラベルが保存されている場合は、先に取り除いてから、
    // 正しいラベルを1つだけ付ける（[日時]\n[日時]\n本文 という自己増幅を止める）。ユーザー発言は、
    // 本文の一部として意図的に書かれた日付表記かもしれないため、変更しない。保存済みのデータ自体は書き換えない。
    const baseContent = turn.role === "user" ? turn.content : stripLeadingTimeLabels(turn.content);
    const contentWithTimestamp = timestampLabel ? `${timestampLabel}\n${baseContent}` : baseContent;
    providerTurns.push({ role: turn.role === "user" ? "user" : "ai", content: contentWithTimestamp });
  }

  const provider = getProvider(providerName);
  let stream: AsyncIterable<StreamChunk>;
  try {
    stream = await provider.generateStream({
      model: resolveModel(providerName, resolveUserModel(request, providerName)),
      apiKey,
      systemInstruction,
      turns: providerTurns,
      // thinkingとレスポンス本文は同じmaxOutputTokensの枠を共有するため、
      // thinkingBudget（最大768）を差し引いても本文に十分な余裕が残る値にする。
      // 実機で「6行程度の日記」でも途中で切れる不具合があったため引き上げた。
      // 提供キーでは1回あたり原価の天井として出力上限を下げる（自分のキーは従来値）。
      maxOutputTokens: quota.provided ? PROVIDED_OUTPUT_TOKEN_LIMIT : 4096,
      providerOptions: { gemini: { thinkingBudget } },
      // provider非依存の要求フラグ（types.ts参照）。「GeminiならGoogle Search、OpenAIなら
      // OpenAI Web Search」のようなprovider分岐はここには作らない。各providerがこの
      // booleanをどう満たすかはそれぞれのadapter（gemini.ts/openai.ts）の責務。
      enableWebSearch: searchNeeded,
      abortSignal: request.signal,
    });
  } catch (error) {
    // エラー表示改善：AIProviderErrorの種類（adapterの分類）ごとに、原因が分かる
    // 文言とステータスを返す（errorResponse.ts）。本文には種類の安定コード
    // （errorKind）も併記し、クライアントはステータス番号ではなく種類で
    // 表示を分ける。ログ・応答ともに、種類と上流ステータス（数値）だけを出し、
    // 上流のエラー本文やAPIキー等の内部詳細は一切出さない。
    const kind: AIErrorType = error instanceof AIProviderError ? error.type : "other";
    const upstreamStatus = error instanceof AIProviderError ? error.status : undefined;
    console.error(
      `[Tsumugi Chat] generateContentStream failed: kind=${kind}${upstreamStatus !== undefined ? ` status=${upstreamStatus}` : ""}`
    );
    const failure = chatErrorResponse(kind);
    return Response.json({ error: failure.message, errorKind: kind }, { status: failure.status });
  }

  const encoder = new TextEncoder();

  // Conversation Debugger v1（開発専用）：`debugGenerationId`が無い通常リクエストでは
  // `debugEnvelope`は常にnullで、下のstart(controller)内の分岐へ一切入らない
  // （通常レスポンスはこの変更の前後でバイト単位で同一）。含めるのはPersonal Model
  // contextの動的部分（sanitize後、実際にsystemInstructionへ使われた値）だけ——
  // system prompt本文（persona固定文・共有prompt・信頼コア本文）・API key・
  // その他secretは一切含めない。
  const debugEnvelope: GenerationDebugEnvelope | null = debugGenerationId
    ? {
        generationId: debugGenerationId,
        generation: {
          persona,
          provider: providerName,
          model: resolveModel(providerName, resolveUserModel(request, providerName)),
          thinkingBudget,
          // 提供キーでは1回あたり原価の天井として出力上限を下げる（自分のキーは従来値）。
      maxOutputTokens: quota.provided ? PROVIDED_OUTPUT_TOKEN_LIMIT : 4096,
          searchNeeded,
        },
        serverAccepted: {
          recentConversation: recentConversation ?? null,
          profile: sanitizedProfile,
          personView: sanitizedPersonView,
          // buildTopicTimelineSection()はsanitizedTopicTimelineへさらに
          // selectTimelineEventsForBudget()（最古1件＋直近N-1件）を適用してから
          // systemInstructionへ載せる。「LLMが実際に見たcontext」を正確に反映するため、
          // ここでも同じ選択を適用する（sanitize結果そのままではない）。
          topicTimeline: sanitizedTopicTimeline.map((timeline) => ({
            topicId: timeline.topicId,
            events: selectTimelineEventsForBudget(timeline.events, TOPIC_TIMELINE_BUDGET.maxEventsPerTopic, latestUserMessage),
          })),
          // buildTopicContinuitySection()はmemories.length>0のtopicだけを使う。
          // 同じ絞り込みをここでも適用する。
          topicContinuity: topicContext
            ? topicContext.filter((t) => t.memories.length > 0).map((t) => ({ topicId: t.topicId, memories: t.memories }))
            : null,
          retrievedMemory: promptMemories,
          // Explicit Memory Search P0.5（観測専用）：サーバーが実際に受け取った状態。件数とsectionの有無だけ。
          // `systemInstruction`は、下で`provider.generateStream`へ渡すのと同じ変数。
          explicitSearchServerAccepted: {
            received: explicitSearch !== undefined && explicitSearch !== null,
            terms: sanitizedExplicitSearch?.terms ?? [],
            total: sanitizedExplicitSearch?.total ?? 0,
            resultCount: sanitizedExplicitSearch?.results.length ?? 0,
            sectionLength: explicitSearchSection.length,
            includedInSystemInstruction: explicitSearchSection.length > 0 && systemInstruction.includes(explicitSearchSection),
          },
          // Memory Analytics Phase 1（観測専用）：サーバーが実際に受け取った状態。ランキング本文・Memory IDは含めない。
          memoryAnalyticsServerAccepted: {
            received: memoryAnalytics !== undefined && memoryAnalytics !== null,
            metric: sanitizedMemoryAnalytics?.metric ?? "",
            requestedLimit: sanitizedMemoryAnalytics?.requestedLimit ?? 0,
            resultCount: sanitizedMemoryAnalytics?.results.length ?? 0,
            sectionLength: memoryAnalyticsSection.length,
            includedInSystemInstruction: memoryAnalyticsSection.length > 0 && systemInstruction.includes(memoryAnalyticsSection),
          },
        },
        // P1-F（?debugLog=1のときだけ）：経路ごとに、実際にsystemInstructionへ使った値の由来。短い抜粋だけで、クライアントは保存せずタブのメモリにだけ置く
        provenance: debugProvenance(() => buildContextProvenance({
          retrievedMemories: promptMemories,
          topicContinuity: topicContinuitySection ? (topicContext ?? []).filter((t) => t.memories.length > 0) : null,
          topicTimeline: sanitizedTopicTimeline.map((timeline) => ({ topicId: timeline.topicId, events: selectTimelineEventsForBudget(timeline.events, TOPIC_TIMELINE_BUDGET.maxEventsPerTopic, latestUserMessage) })),
          memoryTimeline: synthesisSection ? promptMemoryTimeline : null,
          personContext: personContextSection ? sanitizedPersonContext : null,
          explicitSearch: explicitSearchSection ? sanitizedExplicitSearch : null,
        })),
        // P1-H：理由を尋ねる質問のとき、実際のプロンプトに入った本人の理由・訂正（Retrievalの一文・経緯の逐語）
        explicitReason: serverReasonReport(latestUserMessage, promptMemories, topicTimelineSection ? sanitizedTopicTimeline.flatMap((timeline) => selectTimelineEventsForBudget(timeline.events, TOPIC_TIMELINE_BUDGET.maxEventsPerTopic, latestUserMessage)) : []),
        // P1-H 段階2-A（フラグONのときだけ）：実際にプロンプトから外した重複と、該当節の文字数（外す前 → 外した後）
        ...(contextDedupeResult ? { contextDedupe: serverDedupeReport(contextDedupeResult, { before: buildRetrievedMemoriesSection(memoriesForContext).length + buildSynthesisSection(sanitizedMemoryTimeline).length, after: retrievedMemoriesSection.length + synthesisSection.length }, systemInstruction.length) } : {}),
      }
    : null;

  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      // モデルが返答の先頭に日時ラベル（入力コンテキスト専用）を出力した場合は、ユーザーへ流す前に取り除く
      // （複数チャンクに分割されていても対応する。先頭以外は変更しない）。
      const labelStripper = new LeadingTimeLabelStripper();
      // Web検索の実使用観測（webSearchActivity.ts）。検索経路を持つproviderが
      // 終了チャンクに付けた場合だけ、本文完了後にenvelopeとして追記する。
      // 付かない経路（検索なし・Gemini等）では通常応答とバイト単位で同一。
      let searchActivity: WebSearchActivity | undefined;
      // 記録汚染対策 段階1：封筒マーカーで始まる応答だけを最後までバッファし、
      // 検証・描画してから流す（JSON自体はユーザーに見せない）。マーカーで
      // 始まらない応答は、先頭判定に必要な分だけ待って従来どおりストリームする。
      // 検出器の誤検出ターンでも、モデルが通常応答を返せば素通りする。
      let headBuffer = "";
      let headDecided: "envelope" | "normal" | null = null;
      let envelopeBody = "";
      const emit = (text: string) => {
        if (text) controller.enqueue(encoder.encode(text));
      };
      const feed = (text: string) => {
        if (!text) return;
        if (headDecided === "normal") return emit(text);
        if (headDecided === "envelope") {
          envelopeBody += text;
          return;
        }
        headBuffer += text;
        const decision = recordEnvelopeHeadDecision(headBuffer);
        if (decision === "wait") return;
        headDecided = decision;
        if (decision === "normal") {
          emit(headBuffer);
        } else {
          envelopeBody = headBuffer.replace(/^\s+/, "").slice(RECORD_ENVELOPE_MARKER.length);
        }
        headBuffer = "";
      };
      try {
        for await (const chunk of stream) {
          if (chunk.searchActivity) searchActivity = chunk.searchActivity;
          if (chunk.text) {
            feed(labelStripper.push(chunk.text));
          }

          if (chunk.finishReason && chunk.finishReason !== "stop") {
            console.warn(`[Tsumugi Chat] stream finished with reason: ${chunk.rawFinishReason ?? chunk.finishReason}`);
          }
        }
        feed(labelStripper.flush());
        if (headDecided === null) {
          // 判定に足りる長さに届かない短い応答は通常応答としてそのまま流す。
          emit(headBuffer);
          headBuffer = "";
        }
        if (headDecided === "envelope") {
          // 検証済みペイロードだけを送り、描画はクライアントが意思最終検査の後に行う。
          // 未検査の描画文を表示・保存する経路を作らない（Codex PR #99 [P1]）。
          // パース失敗・有効項目ゼロは失敗ペイロードになり、自由文の記録としては保存しない。
          const draft = buildRecordDraft(envelopeBody, turns);
          emit(RECORD_PAYLOAD_DELIMITER + JSON.stringify(draft));
        }
        // Web検索の実使用観測：可視本文（記録ペイロード含む）が全て流れ終わった後に
        // だけ、区切り＋JSONを追記する（debug envelopeと同型。併用時は検索activityを
        // 先に付ける）。クライアントは区切り以降を表示・保存本文に混ぜず、観測結果
        // としてだけ使う。記録ペイロードより前に付けるとクライアントの分離順序
        // （splitStreamEnvelopes→splitRecordPayload）でペイロードが失われるため、
        // 順序は記録ペイロード→検索activity→debugに固定する。
        // 検索観測D：検索可能ターンでは、provider観測の有無によらず状態を区別できる
        // 観測値を付ける（範囲・ツール付与はroute側の確定事実、実行・成否・結果取得は
        // provider観測。観測できない経路はunknownのままにし、未使用とは扱わない）。
        // 検索対象外ターンは従来どおりenvelopeを付けない（webSearchRequested=falseで区別）。
        const observationActivity: WebSearchActivity | undefined = searchActivity
          ? { ...searchActivity, scope: searchState.reason, toolAttached: searchNeeded }
          : searchState.searchable
            ? synthesizeSearchObservation({ scope: searchState.reason, toolAttached: searchNeeded })
            : undefined;
        if (observationActivity) {
          controller.enqueue(encoder.encode(encodeWebSearchActivityEnvelope(observationActivity)));
        }
        // Conversation Debugger v1：可視本文が全て流れ終わった後にだけ、区切り文字列＋
        // debug envelopeを追記する。区切り文字列はNUL文字を含み、Gemini出力に実質
        // 出現し得ないため、通常の可視本文と混同されない。クライアントは自分が
        // `debugGenerationId`を送った場合だけこの区切りを探す。
        if (debugEnvelope) {
          controller.enqueue(encoder.encode(DEBUG_ENVELOPE_DELIMITER + JSON.stringify(debugEnvelope)));
        }
        controller.close();
      } catch (error) {
        controller.error(error);
      }
    },
  });

  return new Response(body, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      // このAIターンの生成で、Web検索が有効化されていたか（needsWebSearch()の判定結果）。
      // 実際に検索結果が取得できた・groundingが発生したことの証明ではない。
      // ストリーム本体（text/plain）にはメタデータを混ぜず、ヘッダーだけで伝える。
      "X-Tsumugi-Web-Search-Requested": String(searchNeeded),
      // Test 31：今回のAIターンが明示的な記録依頼への応答として生成されたか。
      // クライアントが新しいConversationTurnのisRecordTurnに保存する想定の
      // 実験用ヘッダー（本番機能ではない）。
      "X-Tsumugi-Is-Record-Turn": String(currentTurnIsRecordRequest),
    },
  });
}
