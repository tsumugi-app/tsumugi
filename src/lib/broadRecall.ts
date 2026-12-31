/**
 * 広域想起（Broad Recall）：「今まで話してきた内容から探して考えて」のように、特定の話題ではなく
 * 蓄積したMemory**全体**を俯瞰して探し、考え、アウトプットすることを求める場面。
 *
 * 通常のRetrieval（retrieval.ts）は「今の発言に一致する記録を最大3件」返す設計で、話題の広がり
 * 自体を渡す材料が無い。キーワードランキング（memoryAnalytics.ts）は発火条件が狭く代表要約も無い。
 * ここでは既存の集計（computeKeywordRanking）を土台に、話題名・会話数・期間・代表Memoryの要約1件を
 * 最大10話題、発火ターンだけ渡す。保存形式の変更・新規AI呼び出しは無い（純粋関数のみ）。
 *
 * 第2弾（2026-12-20、オーナー指示）：索引がキーワード頻度だけだと人物・関係の話題（人物軸に
 * 蓄積されている）が系統的に漏れるため、computePersonViews から人物話題を下限枠で混ぜる。
 * 「なんかアイデア出して」型の創作要求単独でも発火する（クリエイトが核）。ただし創作要求では
 * Web検索を抑止しない（外部情報が要る創作相談を邪魔しない）。検索抑止は、明示的に記憶内探索を
 * 求めた場面（kind="memory"）だけ。
 *
 * 意思制御：呼び出し側が意思適用済みプール（memoryPoolDeliveryView）から組み立て、最終検査
 * （willDelivery.finalCheckBroadRecall）で遮断話題・遮断人物を落とす。集計・代表選定の前に遮断対象が
 * 外れているため、件数・期間からの漏れも作らない。
 */
import { computeKeywordRanking, normalizeAnalyticsKeyword } from "./memoryAnalytics";
import { correctionIndexOf } from "./correction";
import { jstDateOf } from "./dateModel";
import { computePersonViews } from "./person";
import {
  aggregateKeywordComponents, computeStanceEvidence, emptyStanceEvidence, explicitInterestEvidence,
  type AggregationBasis, type StanceEvidence,
} from "./overviewAggregation";
import { isGeneralProposalRequest } from "./proposalScene";
import type { MemoryObject } from "./types";

export { isGeneralProposalRequest } from "./proposalScene";
export const BROAD_RECALL_INTENT = "broad-recall";
export const BROAD_RECALL_MAX_TOPICS = 20;
export const BROAD_OVERVIEW_DEFAULT_TOPICS = 18;
/** 集計の候補プール（一般語除外は切り捨て前に行うため、実質の候補が痩せない）。 */
const CANDIDATE_LIMIT = 500;
const SUMMARY_MAX = 80;
const KEYWORD_MAX = 60;
/** 人物話題の下限枠（最大）。キーワード候補が多いときは2枠に抑え、継続話題を落とさない。 */
const PERSON_SLOTS_MAX = 3;

/** WHEN/HOWを表す語（memorySynthesis.ts の GENERIC_THEMES と同じ集合）。話題の索引には載せない。 */
const GENERIC_TOPICS = new Set(["週末", "今日", "昨日", "最近", "夜", "朝", "平日", "予定", "迷い", "悩み", "気持ち", "感情", "内省", "将来", "日常", "生活", "振り返り"]);

export type BroadOverviewMode = "interest" | "topics" | "ranking" | "exploration" | "proposal" | "continuation";
/**
 * 俯瞰の連鎖の中での次の発言の目的。話題名ではなく発言の形で分ける。
 * - expand：もっと／全部／他にもと、提示範囲の拡大を求める（続きの候補を渡す）
 * - rephrase：基準を言い換えて出し直しを求める（最初から渡し直す。目的変更の独立要求も含む）
 * - condition：除外・絞り込み条件を足す（条件を累積し、続きの候補を渡す）
 * - insufficiency：前回の提示が少ない・漏れているという不足の指摘（続きの候補を渡す）
 * - new-topic：新しい話題への移行（連鎖を切る）
 * - external：現在情報・外部検索の要求（連鎖を切り、検索を抑止しない）
 */
export type BroadOverviewContinuationPurpose = "expand" | "rephrase" | "condition" | "insufficiency" | "new-topic" | "external";
export type BroadStanceSignal = "interest" | "curiosity" | "goal" | "concern" | "work" | "mention";
export interface BroadRecallTopic {
  /** 会話内の一時的な作業集合で使う候補ID（恒久保存しない）。 */
  candidateId: string;
  /** キーワード話題はキーワード、人物話題は表示名（displayName）。概念ラベル（恋愛等）は付けない。 */
  keyword: string;
  /** 記録文面から決定的に読めた姿勢の手がかり。頻度・好き嫌いの確定事実ではない。 */
  stanceSignals: BroadStanceSignal[];
  /** 単位2：分散キーワードを集約した候補の構成語（代表ラベル含む）。単一キーワード候補では未設定。概念名は作らない。 */
  memberKeywords?: string[];
  /** 単位2：姿勢ごとの明示的な手がかりがあった会話数。頻度とは別軸（頻度＝興味ではない）。 */
  stanceEvidence?: StanceEvidence;
  /** 単位2：集約の根拠（既存構造のみ）。単一候補では前提由来の場合だけ premise が付く。 */
  aggregationBasis?: AggregationBasis[];
  /** "person" のとき人物話題。relationは表示しない（断定・contested時の表示を避ける）。 */
  kind?: "keyword" | "person";
  conversationCount: number;
  memoryCount: number;
  firstDate: string | null;
  lastDate: string | null;
  /** 代表Memory（その話題で最新の通常Memory）の要約。80字まで。 */
  representativeSummary: string;
  representativeDate: string | null;
}

export interface BroadRecallContext {
  intent: typeof BROAD_RECALL_INTENT;
  topics: BroadRecallTopic[];
  scope: { memoryCount: number; conversationCount: number };
  /**
   * Web検索を抑止するか。明示的な記憶内探索（kind="memory"）だけtrue。
   * 創作要求単独（kind="creative"）はfalseで、外部情報が要る相談を邪魔しない。
   * 旧payload（フィールド無し）は従来どおり抑止する。
   */
  suppressWebSearch?: boolean;
  /** 全体俯瞰場面だけ。母集団は保存済みMemoryの範囲であり、本人の全発言ではない。 */
  overview?: {
    mode: BroadOverviewMode;
    /** 連鎖の中での目的（初回の独立要求では無い）。new-topic/externalでは材料自体を付けない。 */
    purpose?: Exclude<BroadOverviewContinuationPurpose, "new-topic" | "external">;
    candidateCount: number;
    presentedFrom: number;
    presentedTo: number;
    hasMore: boolean;
    period: { firstDate: string | null; lastDate: string | null };
  };
}

// ---------------------------------------------------------------------------
// 1. 場面検出（決定的・ローカル）
// ---------------------------------------------------------------------------

/** 過去全体への言及 */
const PAST_SCOPE = /今まで|これまで|過去|以前|昔|蓄積|これまでの|今までの/;
/** 話してきた内容・記録そのものへの言及 */
const PAST_MATERIAL = /話してきた|話した|会話|内容|記録|記憶|日記|メモ/;
/** 探して・考えて・アウトプットしてほしいという依頼 */
const SEARCH_OR_CREATE = /探し|探して|振り返|思い出|見て|考え|選ん|選んで|教え|出して|作って|書いて|ネタ|テーマ|話題|アイデア/;
/** ネタ・テーマ等の創作入口 */
const CREATIVE_ENTRY = /ネタ|テーマ|話題|アイデア|題材/;
/**
 * 創作要求の形（「なんかアイデア出して」「noteのネタになりそうなテーマありそう？」）。
 * オーナー判断（2026-12-20）で単独でも発火する。単なる言及（「アイデアが浮かんだ」）は拾わない。
 */
const CREATIVE_REQUEST = /(?:アイデア|ネタ|テーマ|話題|題材)[^。！!]*(?:出して|ください|ほしい|欲しい|ちょうだい|考えて|提案|ありそう|ある[？?かな]|ない[？?かな]|無かった|なかった|なりそう|探して|選んで)/;
/**
 * 明示的な創作の生産要求（「もっと面白いアイデア出して」等）。広げ要求の早期除外より
 * 優先し、創作入口として扱う。「他に夕飯のアイデアある？」のような有無の問いとは分ける。
 */
const EXPLICIT_CREATIVE_REQUEST = /(?:アイデア|ネタ|テーマ|話題|題材)[^。！!]*(?:出して|考えて|提案して|提案ください)/;
/** 「X以外／他には」型の広げ要求（直近に創作・想起の文脈があるときだけ再発火） */
const EXPAND_REQUEST = /(?:以外|他に|ほか|別の|もっと)[^。！!]*(?:ない|無|ある|ほしい|欲しい|出して|考えて|？|\?|かな|っけ)/;
/** 否定・中止（「過去の話はやめて」等は広域想起にしない） */
const NEGATED = /やめて|しないで|探さない|思い出したくない|振り返らない|見ないで/;
/**
 * 追加の否定は想起行為に付いた形だけに限定する。「Web検索は必要ないので、今までの会話から
 * アイデアを出して」のように、否定が検索側に付き記憶探索を明示する発言を落とさないため。
 */
const NEGATED_SCOPED = /(?:探して|振り返って|思い出して|出して|考えて)(?:ほしくない|欲しくない)|(?:振り返ら|探さ|思い出さ)なくていい|(?:探す|振り返る|思い出す)必要(?:は)?ない/;
/**
 * 現在情報を求める語（needsWebSearch.ts の STRONG_TRIGGERS と同じ方向）。
 * 「以前話した車の最新価格を教えて」のような対象限定の現在情報要求は、過去全体の俯瞰ではなく
 * Web検索で答えるべき場面。広域想起にすると索引が付き、検索を抑止してしまうため除外する。
 * ただし「記憶の中から最新のネタを探して」のように全体探索が明示されていれば広域想起のまま。
 */
const CURRENT_INFO = /最新|価格|値段|在庫|営業|天気|発売|予約|いくら|相場|新型|新作|新製品|新モデル|リニューアル|発表され|公開され|リリースされ|開催され|もう出た|現行|販売中|開催日時|調べて|検索して|ぐぐって|ググって|確認してみて|見てみて/;
/**
 * 明示的な外部検索要求（「Webで調べて」等）。全体探索の言い回しが混ざっていても、
 * 外部で確認してほしいという明示要求を優先し、広域想起で検索を抑止しない。
 */
const EXPLICIT_EXTERNAL_LOOKUP = /(?:web|ウェブ|ネット|インターネット|オンライン)で[^。？?！!]*(?:調べ|検索|確認|見て)/i;

export type BroadRecallKind = "memory" | "creative";

const normalizeText = (s: string) => (s ?? "").normalize("NFKC").replace(/\s+/g, " ").trim();

/**
 * 明示的な記憶内探索の強い形か（検索抑止の対象）。
 * 「今までの会話から」「記憶から」「過去に話した内容から」のように、蓄積全体を材料に
 * することが明示されている形だけ。対象限定（「以前話した車の最新価格」）は含めない。
 */
function isExplicitMemoryExploration(t: string): boolean {
  // 全体を材料にすることが明示された形だけ（「〜の中を／中から／から」「記録を振り返って」等）。
  // 「過去に話した車の最新価格を探して」のような対象限定の現在情報要求を、過去言及＋探す動詞
  // だけで記憶内探索にしない。単なる言及（「記録を付けた」「記憶が曖昧」）も拾わない。
  if (/(?:記憶|記録|蓄積)(?:の中を|の中から|から)[^。？?！!]*(?:探|考え|選|出|振り返|思い出|調べ)/.test(t)) return true;
  if (/(?:記憶|蓄積)を[^。？?！!]*(?:探|振り返|思い出)/.test(t)) return true;
  if (/記録を[^。？?！!]*(?:振り返|思い出)/.test(t)) return true;
  // 「記録を探して」は外部の記録（世界記録等）と紛れるため、現在情報の語が無い場合だけ。
  // 世界記録・日本記録等の外部記録の名指しは対象外。
  if (!CURRENT_INFO.test(t) && !/(?:世界|日本|自己|大会|最高|新)記録を/.test(t) && /記録を[^。？?！!]*探/.test(t)) return true;
  if (/(?:今まで|これまで|過去|蓄積)[^。？?！!]*(?:内容|会話|こと|記録|記憶)から[^。？?！!]*(?:探|考え|選|出|振り返|思い出|調べ)/.test(t)) return true;
  return false;
}

/**
 * 発言が広域想起の場面らしいかを判定し、種別を返す。
 * - "memory"：明示的な記憶内探索（過去全体＋記録＋探す/考える依頼、「記憶の中から探して」型）。
 *   Web検索は抑止する。
 * - "creative"：創作要求単独（「なんかアイデア出して」等）、または直近の創作・想起文脈での
 *   「X以外／他には」型の広げ要求。索引は渡すがWeb検索は抑止しない。
 * 明示外部検索要求・対象限定の現在情報要求・否定では発火しない。
 */
const OVERVIEW_TARGET = /興味|関心|好きなもの|好きなこと|話題|テーマ|キーワード|考えてきたこと|大切にしてきたこと/;
const OVERVIEW_OPERATION = /一覧|ランキング|多い順|順位|並べ|振り返|整理|どんな|何がある|他に|ほか|以外|もっと|できる[？?]|見たい|教えて|出して/;
const OVERVIEW_SCOPE = /今まで|これまで|過去|自分|私|俺|全体|蓄積/;
/**
 * 主語が省略されても一人称が含意される興味表現（「興味を持ったこと一覧にして」等）。
 * 「Pythonのキーワード一覧」のような対象限定の一般一覧とは分ける。
 */
const IMPLIED_PERSONAL_INTEREST = /(?:興味|関心)を?持っ|(?:興味|関心)があること/;
/**
 * 対象を限定する修飾（「Pythonのキーワード」「英会話で使える話題」「車に関する話題」）。
 * 個人の記憶全体ではなく、特定対象についての一般的な一覧・説明を求める形。
 * 記憶範囲が明示された混合形（「今までの車の話題を一覧に」等）は俯瞰のままにする。
 */
const SUBJECT_LIMITED_TARGET = /[^。？?！!、,]+(?:の|に関する|についての|で使える|で使われている|で使う)(?:キーワード|話題|テーマ)/;
function isSubjectLimitedListRequest(t: string): boolean {
  if (!SUBJECT_LIMITED_TARGET.test(t)) return false;
  // 記憶全体を材料にすることが明示されていれば、対象名が混ざっても俯瞰として扱う。
  if (/(?:今まで|これまで|過去|蓄積|記憶|記録|会話|話してきた|話した)/.test(t)) return false;
  return true;
}
const EXPLICIT_PERSONAL_SCOPE = /(?:今まで|これまで|過去|蓄積|保存済み|記憶の中|記録の中|自分の記憶|私の記憶)/;
/**
 * 期間限定の俯瞰要求（「去年のキーワードランキング」等）。単位1は全期間集計だけを
 * 扱うため、未対応の期間限定要求を新しい俯瞰経路へ入れない。全期間の結果を指定期間の
 * 結果として返さず、従来の時間軸・検索・想起経路に委ねる。
 */
const PERIOD_LIMITED_OVERVIEW = /(?:去年|昨年|一昨年|今年|先月|今月|先週|今週|昨日|今日|最近|直近|上半期|下半期|(?:過去|この|ここ)\s*(?:\d+|[一二三四五六七八九十]+)\s*(?:年|か月|ヶ月|カ月|週間|日)|(?:\d{4})\s*年|(?:\d{1,2})\s*月)/;
function isPeriodLimitedOverviewRequest(t: string): boolean {
  return PERIOD_LIMITED_OVERVIEW.test(t) && OVERVIEW_TARGET.test(t) && OVERVIEW_OPERATION.test(t);
}
/** 現在の外部情報が必要らしいか。記憶俯瞰の継続とは独立に判定する。 */
function needsCurrentExternalInfo(t: string): boolean {
  return CURRENT_INFO.test(t) || /流行|トレンド|話題の|ニュース|速報/.test(t);
}
/**
 * 訂正・言い直しの談話標識（「いや、」「違う、」等）。これ自体は目的を決めない。
 * 後ろの発言の形（拡大・言い換え・条件・不足・新しい話題）で目的を分けるため、
 * 判定前に取り除く。「違う、夕飯どうしよう」は標識があっても新しい話題のまま。
 */
const CORRECTION_PREFIX = /^(?:いや|違う|ちがう|そうじゃなくて|そうじゃなく|そうではなくて|そうではなく|じゃなくて|ではなくて|ううん|いえ)[、,・\s]*/;
function stripCorrectionPrefix(t: string): string {
  let s = t;
  while (CORRECTION_PREFIX.test(s)) s = s.replace(CORRECTION_PREFIX, "");
  return s;
}

/**
 * 主語を持たない「広げ」要求か（「他にもあるでしょ」「他に話題に出したものは？」
 * 「車以外で他にもあるでしょ」「もっと全部出して」）。「他に夕飯のアイデアある？」のように
 * 新しい主語を含む発言は、直前が俯瞰でもその続きではなく新しい話題として扱う。
 * 除外形（X以外…）では、除外対象の名指し自体は新しい主語とはみなさない。
 * 拡大の量だけを言う形（もっと／全部／残り／続き＋出して等）も主語なしの広げに含める。
 * 「もっと面白いアイデア出して」のような修飾付きの新しい対象は含めない。
 */
const BARE_EXPAND_TAIL = /^(?:で|は|にも)?(?:他に(?:も)?|ほか(?:に(?:も)?)?|もっと|別(?:の|に)?)?(?:は|も|で)?(?:なんか|何か)?(?:アイデア|ネタ|テーマ|話題|候補|もの|こと)?(?:は|も|を)?(?:ある|ない|無い|無かった|なかった|ほしい|欲しい|出して|教えて|見たい|考えて|ちょうだい|ください)?(?:でしょ|かな|っけ|か)?[？?。！!]*$/;
const EXPAND_ALL_FORM = /^(?:(?:もっと|全部|全て|すべて|残り|続き)(?:も|を|は)?(?:全部|全て|すべて)?(?:も|を|は)?(?:出して|教えて|見せて|一覧にして|並べて|見たい|ほしい|欲しい|ください|ちょうだい)?|(?:他にも?|ほかにも?)(?:全部|全て|すべて)(?:を|は|も)?(?:出して|教えて|見せて|一覧にして|並べて))(?:よ|ね)?[？?。！!]*$/;
function isBareExpandRequest(t: string): boolean {
  const s = stripCorrectionPrefix(t);
  if (EXPAND_ALL_FORM.test(s)) return true;
  if (!EXPAND_REQUEST.test(s)) return false;
  const exclusionIdx = s.indexOf("以外");
  if (exclusionIdx > 0) return BARE_EXPAND_TAIL.test(s.slice(exclusionIdx + 2));
  return /^(?:他に(?:も)?|ほか(?:に(?:も)?)?|もっと|別(?:の|に)?)(?:は|も|で)?(?:(?:今まで|これまで|過去に?)?(?:話した|出た|出した|出てきた)?(?:話題|テーマ|興味|関心|キーワード|もの|こと|候補|ネタ|アイデア)?(?:は|も|で|を|に)?(?:出した|出た|話した|出てきた)?(?:もの|こと)?(?:は|も)?)?(?:なんか|何か)?(?:ある|ない|無い|無かった|なかった|ほしい|欲しい|出して|教えて|見たい|考えて|ちょうだい|ください)?(?:でしょ|かな|っけ|か)?[？?。！!]*$/.test(s);
}

/**
 * 前回の提示への不足の指摘か（「少ない」「それだけじゃないでしょ」「まだあるでしょ」）。
 * 提示そのものへの評価を主語なし（または候補・一覧等の提示物を主語に）で言う形だけ。
 * 「夕飯の候補が少ない」のように新しい対象の不足を言う発言は含めない。
 * 明示的な拡大要求（「もっと全部出して」）は expand 側で扱い、ここには入れない。
 */
const INSUFFICIENCY_FORM = /^(?:候補|一覧|リスト|話題|数|量)?(?:が|は)?(?:全然|まだ|ちょっと|少し)?(?:少ない|少なすぎる|足りない|物足りない|それだけ(?:じゃ|では)ない|それだけ|全部(?:じゃ|では)ない|全部出てない|出てない|まだ(?:ある|残って(?:る|いる)|出てない)|もっとある(?:はず|と思う)?|他にもあるはず|漏れて(?:る|いる)|抜けて(?:る|いる)|欠けて(?:る|いる)|一部だけ|一部しか(?:出て)?ない|狭すぎる|偏って(?:る|いる))(?:でしょ|はず|と思う|よ|ね|じゃん)?(?:[、,](?:もっと|全部|他にも?|残りも?)?(?:出して|教えて|見せて))?[？?。！!]*$/;

/**
 * 除外・絞り込み条件を足す形か（「車以外で他にも」「仕事関係は除いて」「仕事関係だけ出して」）。
 * 条件の対象名そのものは話題トリガーにせず、条件の形だけを見る。
 * 条件＋一覧操作（「車以外で一覧にして」）は出し直しなので rephrase 側で扱う。
 */
function isConditionForm(s: string): boolean {
  if (/^[^。？?！!]{1,30}?(?:以外|は除いて|を除いて|は抜いて|を抜いて|はなしで|なしで|はいらない|は要らない|だけじゃなくて?|だけではなくて?)(?:で|に|は)?(?:なんか|何か)?(?:他にも?|ほかにも?|もっと|全部|残りも?)?(?:ある|ない|無い|無かった|なかった|出して|教えて|見せて|見たい|ほしい|欲しい)?(?:でしょ|かな|っけ|か)?[？?。！!]*$/.test(s)) return true;
  // 絞り込み（だけ／絞って／限定して）は、絞り込み対象として読める形だけを条件にする。
  // 「旅行に必要なものだけ出して」「夕飯の候補だけ出して」のような具体的な新しい対象の
  // 一覧要求を俯瞰の条件にすると、無関係な保存済み話題を絞り込んだ結果として渡してしまう。
  if (/^[^。？?！!]{1,30}?(?:に絞って|だけに絞って|に限定して|関係だけ|のものだけ|のことだけ|だけ)(?:で|に)?(?:他にも?|もっと|全部)?(?:ある|ない|出して|教えて|見せて|見たい)?(?:でしょ|かな|っけ|か)?[？?。！!]*$/.test(s)) return narrowingSegment(s) !== "";
  return false;
}

/**
 * 絞り込み条件の対象部分（「仕事関係だけ出して」→「仕事」、「車だけ一覧にして」→「車」）。
 * 除外形（だけじゃなく／だけではなく）や、不足の指摘（それだけ／一部だけ）は含めない。
 * 具体的な新しい対象の一覧要求（必要なもの／やること／候補等）も、絞り込みとして
 * 読めないため空を返す。候補との照合は parseConditionTarget / matchesConditionTarget が行う。
 */
function narrowingSegment(text: string): string {
  const s = stripCorrectionPrefix(normalizeText(text));
  const m = s.match(/^(.{1,30}?)(?:関係だけ|のものだけ|のことだけ|だけに絞って|に絞って|だけに限定して|に限定して|だけ)(?!じゃ|では|しか)/);
  if (!m) return "";
  const segment = m[1].trim();
  if (!segment || /^(?:それ|これ|あれ|一部|全部|全て|すべて|残り|続き|他|ほか)$/.test(segment)) return "";
  if (/(?:候補|持ち物)$/.test(segment)) return "";
  // 〜こと／〜もの形の対象は、過去の自分の状態を表す抽象的な基準のときだけ絞り込みにする。
  if (/(?:こと|もの|やつ)$/.test(segment) && !isAbstractCriterion(segment, s)) return "";
  return segment;
}

/**
 * 言い換えの基準として読める名詞句か。特定の話題名ではなく、過去の自分の状態を
 * 表す抽象的な名詞句（〜こと／〜もの／話題／テーマ／キーワード等）の形で判定する。
 * 対象限定の一般一覧（「Pythonのキーワード」「夕飯の候補」）は基準にしない。
 * 個人・記憶範囲は俯瞰の連鎖が供給するため、連鎖の外ではこの形だけでは発火しない。
 */
/** 過去・現在の自分の状態を表す語（姿勢の手がかりと同じ方向。話題名のトリガーではない）。 */
const PERSONAL_STATE = /気にな|引っかか|心に残|興味|関心|好き|大切|大事|悩|迷|困|不安|心配|目指|考え|思っ|感じ|思い出|残っ|楽し|嬉し|面白|てきた|て来た/;
function isAbstractCriterion(raw: string, wholeText: string): boolean {
  const x = raw.replace(/(?:を|は|も|って)$/, "").trim();
  if (!x || x.length > 40) return false;
  if (isSubjectLimitedListRequest(wholeText)) return false;
  if (/(?:話題|テーマ|キーワード)$/.test(x)) {
    // 「旅行に必要な話題」のような具体対象の修飾は基準にしない。
    if (/(?:必要な|やる|買う|使う|持ち)(?:話題|テーマ|キーワード)$/.test(x)) return false;
    return true;
  }
  if (/(?:関心事|興味|関心)$/.test(x)) {
    // 「車への興味」「旅行の興味」のような具体対象への興味は、全体の基準の言い換えではない。
    if (!/^(?:自分|私|俺|今まで|これまで|過去|保存済み)/.test(x) && /(?:への|に対する|に関する|についての|の)(?:興味|関心|関心事)$/.test(x)) return false;
    return true;
  }
  if (/(?:こと|もの|やつ)$/.test(x)) {
    // 〜こと／〜ものという語尾だけでは基準にしない。「旅行に必要なもの」
    // 「引っ越しでやること」「買い物で買うもの」のような具体的な新しい対象の
    // 一覧要求を、記憶俯瞰の言い換えとして拾って検索を抑止しないため、
    // 過去・現在の自分の状態を表す形（気になったこと／好きなもの／考えてきたこと等）
    // だけを基準にする。
    if (/^(?:思い出|記憶|記録)の(?:こと|もの|やつ)$/.test(x)) return true;
    if (/(?:た|だ)(?:こと|もの|やつ)$/.test(x)) return PERSONAL_STATE.test(x);
    if (/(?:好きな|大好きな|大切な|大事な|気になる|引っかかる|心に残る)(?:こと|もの|やつ)$/.test(x)) return true;
    if (/(?:興味|関心)(?:が|の)?ある(?:こと|もの|やつ)$/.test(x)) return true;
    if (/(?:ている|てる)(?:こと|もの|やつ)$/.test(x)) return PERSONAL_STATE.test(x) || /(?:続け|大切にし|大事にし)/.test(x);
    return false;
  }
  // 「引っかかったの」のような過去状態の名詞化（「旅行で買ったの」は含めない）
  if (/(?:た|だ)の$/.test(x)) return PERSONAL_STATE.test(x);
  return false;
}

/**
 * 基準を言い換えて出し直しを求める形か（「違う、気になったことを一覧にして」）。
 * 一覧・整理・ランキング等の操作を抽象的な基準名詞句に適用する形、条件＋一覧操作、
 * 基準だけの訂正（「違う、気になったことだよ」）を含む。
 */
function isRephraseForm(t: string): boolean {
  const s = stripCorrectionPrefix(t);
  const corrected = s !== t;
  // 条件＋一覧操作は、条件を適用して最初から出し直す要求として扱う。
  // 絞り込み形（だけ／絞って／限定して）は、絞り込み対象として読める場合だけ。
  // 「旅行に必要なものだけ一覧にして」のような具体対象の一覧要求は言い換えにしない。
  if (/(?:以外|は除いて|を除いて|は抜いて|を抜いて|なしで|だけ|に絞って|に限定して)[^。？?！!]*?(?:一覧|リスト|並べて|整理して|まとめて|ランキング)/.test(s) && !isSubjectLimitedListRequest(t)) {
    const narrowingForm = /(?:だけ|に絞って|に限定して)/.test(s) && !/(?:だけじゃなく|だけではなく)/.test(s);
    if (!narrowingForm || narrowingSegment(s) !== "") return true;
  }
  const criterionOf = (re: RegExp): string | null => {
    const m = s.match(re);
    return m && isAbstractCriterion(m[1], t) ? m[1] : null;
  };
  if (criterionOf(/^(.+?)(?:を|は|も)?(?:一覧|リスト)(?:に|で)?(?:して|出して|見せて|ほしい|欲しい|ください|ちょうだい)?[？?。！!]*$/)) return true;
  if (criterionOf(/^(.+?)を(?:ランキング(?:に)?して|多い順に(?:並べて|して)|並べて|整理して|まとめて|振り返って)[？?。！!]*$/)) return true;
  if (criterionOf(/^(.+?)(?:を|は|も)?全部(?:出して|教えて|見せて)[？?。！!]*$/)) return true;
  if (criterionOf(/^(.+?)(?:って|は)(?:どんな(?:もの|こと|の)?|何)(?:が|も)?(?:ある|あった)[？?。！!]*$/)) return true;
  // 基準だけの訂正（操作は直前の俯瞰要求から引き継ぐ）
  const tail = s.split(/(?:じゃなくて|ではなくて)/).pop() ?? s;
  if ((corrected || tail !== s) && isAbstractCriterion(tail.replace(/(?:だよ|です|なんだよ|だって)[？?。！!]*$/, ""), t)) return true;
  return false;
}

/**
 * 言い換え発言の中で明示された操作の mode。連鎖が個人・記憶範囲を供給するため、
 * 「キーワードをランキングにして」のように範囲明示が無くても、明示された
 * ランキング操作は連鎖の mode（興味順等）より優先する。対象限定の一般一覧は
 * 言い換え形にならないため、ここには来ない。
 */
function explicitRephraseMode(t: string): Exclude<BroadOverviewMode, "continuation"> | null {
  if (isGeneralProposalRequest(t)) return "proposal";
  if (/ランキング|多い順|順位/.test(t)) return "ranking";
  if (/興味|好きなもの|好きなこと/.test(t)) return "interest";
  return null;
}


/** 連鎖に依存しない独立した俯瞰要求の mode（継続形は含めない）。 */
function standaloneOverviewMode(t: string): Exclude<BroadOverviewMode, "continuation"> | null {
  if (!t || NEGATED.test(t) || NEGATED_SCOPED.test(t) || EXPLICIT_EXTERNAL_LOOKUP.test(t)) return null;
  if (isGeneralProposalRequest(t)) return "proposal";
  if (isPeriodLimitedOverviewRequest(t)) return null;
  // 現在情報の必要性は俯瞰状態の継続より先に判定する。「他に最新のニュースはある？」を
  // 俯瞰の続きとして扱って検索を抑止しない。記憶範囲が明示された混合要求だけ俯瞰も残す
  // （その場合の検索抑止解除は buildBroadRecallContext 側で行う）。
  if (needsCurrentExternalInfo(t) && !EXPLICIT_PERSONAL_SCOPE.test(t)) return null;
  if (!OVERVIEW_TARGET.test(t) || !OVERVIEW_OPERATION.test(t)) return null;
  // 一覧・ランキングという操作形だけでは俯瞰にしない。個人・記憶範囲の明示か、
  // 一人称が含意される興味表現が必要。対象限定の一般一覧（Pythonのキーワード等）は
  // 通常会話・Web検索側に委ね、無関係な保存済みMemoryで答えさせない。
  if (isSubjectLimitedListRequest(t)) return null;
  if (!OVERVIEW_SCOPE.test(t) && !IMPLIED_PERSONAL_INTEREST.test(t)) return null;
  if (/ランキング|多い順|順位/.test(t)) return "ranking";
  if (/興味|好きなもの|好きなこと/.test(t)) return "interest";
  if (/探し|考え|テーマ|アイデア|ネタ/.test(t) && !/一覧/.test(t)) return "exploration";
  return "topics";
}

/**
 * 俯瞰の連鎖が続いている前提で、発言の目的を形から分ける。
 * 判定順序：外部／期間範囲の変更 → 独立した俯瞰要求の言い直し → 不足 → 言い換え → 条件 → 拡大。
 * どれにも当たらなければ新しい話題として連鎖を切る。
 */
function classifyContinuationForm(t: string): BroadOverviewContinuationPurpose {
  if (!t || NEGATED.test(t) || NEGATED_SCOPED.test(t)) return "new-topic";
  if (EXPLICIT_EXTERNAL_LOOKUP.test(t)) return "external";
  if (needsCurrentExternalInfo(t) && !EXPLICIT_PERSONAL_SCOPE.test(t)) return "external";
  // 期間限定への範囲変更は全期間集計では答えられないため、俯瞰の続きにしない。
  // 言い換え・条件・拡大の形に期間が付いた場合も、全期間の結果で代用しない。
  const s0 = stripCorrectionPrefix(t);
  if (PERIOD_LIMITED_OVERVIEW.test(t) && !/(?:全期間|今まで全部)/.test(t) &&
    (/(?:一覧|ランキング|整理|並べ|だけ|以外|除いて|絞って|気になった|興味|関心|話題|テーマ|キーワード)/.test(t) ||
      isRephraseForm(t) || isConditionForm(s0) || isBareExpandRequest(t) || INSUFFICIENCY_FORM.test(s0))) return "new-topic";
  // 独立した俯瞰要求の言い直し（目的変更を含む）は、最初から出し直す言い換えとして扱う。
  // 記憶俯瞰と現在情報の混合要求もここに入る（検索抑止の解除は build 側）。
  if (standaloneOverviewMode(t)) return "rephrase";
  const s = stripCorrectionPrefix(t);
  if (INSUFFICIENCY_FORM.test(s)) return "insufficiency";
  if (isRephraseForm(t)) return "rephrase";
  if (isConditionForm(s)) return "condition";
  if (isBareExpandRequest(t)) return "expand";
  return "new-topic";
}

interface OverviewChainState {
  active: boolean;
  /** 連鎖の起点（言い換えで更新される）の mode。継続形では変わらない。 */
  mode: Exclude<BroadOverviewMode, "continuation"> | null;
}

/**
 * 直前のユーザー発言列から俯瞰の連鎖状態を再構成する。
 * 連鎖は「独立した俯瞰要求 → 拡大／不足／条件／言い換え*」の形だけ。
 * 間に新しい話題・外部要求が入れば連鎖は切れ、過去の俯瞰要求を拾って続きにしない。
 * 言い換えは新しい起点になり、以降の続きは言い換え後の提示を基準に数える。
 */
function overviewChainState(recentUserTexts: readonly string[]): OverviewChainState {
  let state: OverviewChainState = { active: false, mode: null };
  for (const text of recentUserTexts) {
    const t = normalizeText(text);
    if (!t) continue;
    if (state.active) {
      const purpose = classifyContinuationForm(t);
      if (purpose === "expand" || purpose === "condition" || purpose === "insufficiency") continue;
      if (purpose === "rephrase") {
        state = { active: true, mode: standaloneOverviewMode(t) ?? explicitRephraseMode(t) ?? state.mode ?? "topics" };
        continue;
      }
      state = { active: false, mode: null };
      continue;
    }
    const mode = standaloneOverviewMode(t);
    if (mode) state = { active: true, mode };
  }
  return state;
}

/**
 * 俯瞰の連鎖の中での発言の目的を返す。連鎖が無い（初回・話題変更後）場合は null。
 * new-topic / external は連鎖を切る目的であり、俯瞰材料は付けない。
 */
export function classifyBroadOverviewContinuation(text: string, recentUserTexts: readonly string[] = []): BroadOverviewContinuationPurpose | null {
  const t = normalizeText(text);
  if (!t) return null;
  if (!overviewChainState(recentUserTexts).active) return null;
  return classifyContinuationForm(t);
}

export function detectBroadOverviewMode(text: string, recentUserTexts: readonly string[] = []): BroadOverviewMode | null {
  const t = normalizeText(text);
  if (!t) return null;
  const chain = overviewChainState(recentUserTexts);
  if (chain.active) {
    const purpose = classifyContinuationForm(t);
    if (purpose === "expand" || purpose === "condition" || purpose === "insufficiency") return "continuation";
    // 言い換えは基準を替えて最初から出し直す。明示された mode があればそれを、
    // 無ければ連鎖の目的（例：興味）を引き継ぐ（「気になったこと」は興味の言い換え）。
    if (purpose === "rephrase") return standaloneOverviewMode(t) ?? explicitRephraseMode(t) ?? chain.mode ?? "topics";
    return null;
  }
  return standaloneOverviewMode(t);
}

export function detectBroadRecallKind(text: string, recentUserTexts: readonly string[] = []): BroadRecallKind | null {
  const t = normalizeText(text);
  if (!t || NEGATED.test(t) || NEGATED_SCOPED.test(t)) return null;
  if (EXPLICIT_EXTERNAL_LOOKUP.test(t)) return null;
  // 期間限定俯瞰は全期間索引を付けず、従来経路に委ねる（検索抑止もしない）。
  if (isPeriodLimitedOverviewRequest(t)) return null;
  // 明示的な記憶内探索は現在情報の語が混ざっても記憶内探索として扱い、検索を抑止する。
  if (detectBroadOverviewMode(t, recentUserTexts)) return "memory";
  if (isExplicitMemoryExploration(t)) return "memory";
  // 新しい主語を含む広げ要求（「他に夕飯のアイデアある？」）は、今の話題の代替案を
  // 求める発言であり、記憶全体の俯瞰・創作入口ではない。索引を付けない。
  if (EXPAND_REQUEST.test(t) && !isBareExpandRequest(t) && !EXPLICIT_CREATIVE_REQUEST.test(t)) return null;
  if (CURRENT_INFO.test(t) || /流行|トレンド|話題の/.test(t)) {
    // 「流行りのネタ出して」等は索引を渡しつつWeb検索も併用する（抑止しない）。
    // 創作要求の形でない現在情報要求（対象限定）は広域想起にしない。
    return CREATIVE_REQUEST.test(t) ? "creative" : null;
  }
  if (PAST_SCOPE.test(t) && PAST_MATERIAL.test(t) && SEARCH_OR_CREATE.test(t)) return "memory";
  const recent = recentUserTexts.slice(-2).map(normalizeText).join(" ");
  // 創作入口＋直近の過去全体言及は記憶内探索として扱う（従来の発火形）。
  if (CREATIVE_ENTRY.test(t) && SEARCH_OR_CREATE.test(t) && PAST_SCOPE.test(recent) && PAST_MATERIAL.test(recent)) return "memory";
  if (CREATIVE_REQUEST.test(t)) return "creative";
  // 広げ要求の再発火も、主語なしの形で直前のユーザー発言が創作・想起文脈のときだけ。
  // 話題変更を挟んだ過去の文脈や、新しい主語を含む発言（「他に夕飯のアイデアある？」）で
  // 索引を付け直して検索を抑止しない。
  const previous = recentUserTexts.length ? normalizeText(recentUserTexts[recentUserTexts.length - 1]) : "";
  if (isBareExpandRequest(t) && previous) {
    if (isExplicitMemoryExploration(previous)) return "memory";
    if (CREATIVE_ENTRY.test(previous) || CREATIVE_REQUEST.test(previous)) return "creative";
  }
  return null;
}

export function detectBroadRecallRequest(text: string, recentUserTexts: readonly string[] = []): boolean {
  return detectBroadRecallKind(text, recentUserTexts) !== null;
}

/**
 * 「車とガンダム以外」「仕事関係は除いて」のように、発言中で除外対象として
 * 名指しされた語の集合。索引側では該当話題を下位に回す／俯瞰では候補から外す。
 * 対象は索引候補との照合で決まるため、ここでは除外の形の前部分の文字列だけを返す。
 * 「興味じゃなくて気になったこと」のような基準の言い換えは除外にしない
 * （「だけじゃなく」形だけを除外として読む）。
 */
const EXCLUSION_MARKERS = ["以外", "は除いて", "を除いて", "は抜いて", "を抜いて", "はなしで", "なしで", "はいらない", "は要らない", "だけじゃなく", "だけではなく"];
function exclusionSegment(text: string): string {
  const t = stripCorrectionPrefix(normalizeText(text));
  let best = -1;
  for (const marker of EXCLUSION_MARKERS) {
    const idx = t.indexOf(marker);
    if (idx > 0 && (best < 0 || idx < best)) best = idx;
  }
  return best > 0 ? t.slice(0, best) : "";
}

// ---------------------------------------------------------------------------
// 2. 俯瞰材料の組み立て
// ---------------------------------------------------------------------------

function isReflection(memory: MemoryObject): boolean {
  return memory.metadata?.source === "system-generated";
}

const clip = (s: string, max: number) => {
  const chars = Array.from((s ?? "").replace(/\s+/g, " ").trim());
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : chars.join("");
};

/** 人物名とキーワードの重複照合用キー（敬称を除いた正規化。推測統合はしない）。 */
function personNameKey(name: string): string {
  return normalizeAnalyticsKeyword(name).replace(/(さん|くん|ちゃん|様|氏)$/, "");
}

/**
 * 広域想起の場面なら、話題の索引（最大10話題）を組み立てる。そうでなければnull
 * （通常ターンは材料が無く、プロンプトは従来とバイト同一）。
 *
 * 枠配分：人物話題に下限枠（最大3、キーワード候補が多いときは2）を保証し、残りを
 * キーワード話題で埋める。キーワード側は件数順を基本に、最後の1枠だけ期間の古い話題を
 * 混ぜる（件数順の継続話題を落とさず、直近話題だけにも寄らない）。
 */
const STANCE_PATTERNS: [BroadStanceSignal, RegExp][] = [
  ["interest", /好き|大好き|楽し|嬉し|欲しい|乗りたい|食べたい|行きたい|気に入/],
  ["curiosity", /気になる|知りたい|調べ|興味|面白|やってみたい|試してみたい/],
  ["goal", /目標|目指|将来|いつか|なりたい|できるよう|続けたい|再開したい/],
  ["concern", /悩|不安|心配|迷|困|しんど|つら|距離を考え|気持ちを整理/],
  ["work", /仕事|職場|会社|同僚|プレゼン|業務|調整/],
];
/**
 * 姿勢語の否定形（「興味がない」「好きではない」「乗りたくない」等）。
 * 部分一致のまま信号にしないため、照合前に否定された句だけを取り除く。
 * 同じ記録に肯定と否定が混ざる場合は、肯定側の信号は残る。
 */
const NEGATED_STANCE: RegExp[] = [
  /(?:興味|関心)(?:が|は|も)?(?:ない|ありません|無い|持てない|持てません|湧かない|湧きません)/g,
  /(?:好き|大好き)(?:では|じゃ|で)?(?:ない|ありません|無い)/g,
  /(?:好き|大好き)になれ(?:ない|ません)/g,
  /(?:楽し|嬉し|面白|しんど|つら)(?:く|め)?(?:ない|ありません|無い)/g,
  /(?:気になら|気に入ら)(?:ない|ありません)/g,
  /(?:気に入っ|悩ん|迷っ|困っ|目指し)て(?:い)?(?:ない|ません)/g,
  /(?:不安|心配)(?:では|じゃ)?(?:ない|ありません|無い)/g,
  // 「〜たい」の否定は語尾だけを落とす（肯定の「〜たい」が同じ文にあっても消さない）。
  /たく(?:ない|ありません)/g,
  /欲しく(?:ない|ありません)/g,
];
function stanceSignalsOf(memories: readonly MemoryObject[]): BroadStanceSignal[] {
  let text = memories.map((m) => `${m.summary ?? ""} ${m.content ?? ""}`).join(" ");
  for (const re of NEGATED_STANCE) text = text.replace(re, " ");
  const signals = STANCE_PATTERNS.filter(([, re]) => re.test(text)).map(([k]) => k);
  return signals.length ? signals : ["mention"];
}
function candidateId(kind: "keyword" | "person", keyword: string): string {
  // 候補IDは表記そのもので分ける。敬称の有無（リュウ／リュウさん）だけで異なる候補を
  // 同一IDにすると、作業集合で片方が配送済み扱いになり欠落する。人物とキーワードの
  // 重複寄せは personNameKey 側の別判定で行い、IDでは推測統合しない。
  return `${kind}:${normalizeAnalyticsKeyword(keyword)}`;
}

/**
 * 条件対象の共通判定。包含（「〜だけ」）と除外（「〜は除いて」「〜以外」）は極性だけが
 * 違い、「対象が候補に当たるか」の判定は共通にする。包含だけ姿勢カテゴリで広く拾い、
 * 除外だけ文字列一致で狭く外す、という非対称を作らない。
 *
 * 対象は発言の形で分ける（話題名の個別例外は作らない）：
 * - category（広いカテゴリ）：対象そのものがカテゴリ語・抽象基準で構成される形
 *   （「仕事関係」「会社関係」「好きなもの」「気になったこと」「仕事の悩み」）。
 *   姿勢信号・話題名・代表要約のカテゴリ語で広く当てる。
 * - specific（固有名・具体名）：「株式会社A」「車」「咲さん」のような名前全体。
 *   名前全体の一致（話題名＝名前／名前で始まる話題名／代表要約中の名前全体／
 *   名前の中の区切られた構成要素＝話題名）だけで当て、姿勢信号では当てない。
 *   名前の中の一般語（「株式会社A」の「会社」）からカテゴリを推測して、
 *   無関係な候補（株式会社B・商談等）を含めない。
 * - candidate-kind（種別）：「人物」「キーワード」。修飾（「仕事の人物」
 *   「好きな人」「車の人物」）があれば、修飾対象も同じ共通判定で当てる。
 * - all（全体）：「今までの話題」「全部」等。
 * 複数対象（「車とガンダム以外」「仕事関係と車は除いて」）はいずれかに当たれば当たる。
 *
 * 条件の変更と同条件の継続は、ここではなく目的分類と配送済み管理が分ける：
 * 同条件の拡大・不足（expand / insufficiency）は条件を保持したまま続きを渡し、
 * 条件追加（condition）は連鎖の中で累積し、条件＋一覧操作（rephrase）は基準を
 * 替えて先頭から出し直す。絞り込み条件は一致候補を先頭から渡す。
 */
type ConditionTarget =
  | { kind: "all" }
  | { kind: "candidate-kind"; candidateKind: "person" | "keyword"; qualifier: ConditionTarget | null }
  | { kind: "category"; signals: BroadStanceSignal[]; terms: string[] }
  | { kind: "specific"; name: string }
  | { kind: "any"; targets: ConditionTarget[] };

/** カテゴリ語の語幹と姿勢信号。長い語幹を先に置き、部分一致の二重数えを避ける。 */
const CATEGORY_STEMS: [string, BroadStanceSignal[]][] = [
  ["プレゼン", ["work"]],
  ["大好き", ["interest"]],
  ["引っかか", ["interest", "curiosity"]],
  ["心に残", ["interest", "curiosity"]],
  ["気にな", ["interest", "curiosity"]],
  ["仕事", ["work"]],
  ["職場", ["work"]],
  ["会社", ["work"]],
  ["同僚", ["work"]],
  ["業務", ["work"]],
  ["好き", ["interest"]],
  ["興味", ["interest", "curiosity"]],
  ["関心", ["interest", "curiosity"]],
  ["大切", ["interest", "curiosity"]],
  ["大事", ["interest", "curiosity"]],
  ["悩み", ["concern"]],
  ["不安", ["concern"]],
  ["心配", ["concern"]],
  ["迷い", ["concern"]],
  ["目標", ["goal"]],
  ["目指", ["goal"]],
  ["将来", ["goal"]],
  ["悩", ["concern"]],
  ["迷", ["concern"]],
  ["困", ["concern"]],
];
/**
 * カテゴリ語と組み合わさって抽象基準を作る語（助詞・活用・「〜こと／〜もの」等）。
 * カテゴリ語とこれらだけで構成される対象はカテゴリであり、具体名が残れば specific。
 * 例：「株式会社A」は「会社」を除いても「株式A」が残るため specific。
 * 「仕事部屋」は「部屋」が残るため specific。「好きなもの」は何も残らないため category。
 */
const CATEGORY_FILLERS = [
  "してきました", "して来ました", "してきた", "して来た", "てきました", "て来ました",
  "される", "された", "りごと", "する", "した", "して",
  "てきた", "て来た", "している", "してる", "んでいます", "んでいて", "んでいた",
  "んでいる", "んでる", "でいる", "ている", "てる", "関係", "関連", "話題", "テーマ",
  "こと", "もの", "やつ", "ごと", "ある", "あった", "ない", "った", "んだ", "話", "事", "件",
  "の", "な", "に", "で", "は", "が", "を", "と", "や", "も", "へ", "る", "い",
  "く", "し", "ん", "っ", "た", "だ",
];
function categoryTargetOf(core: string): ConditionTarget | null {
  let residue = core;
  const signals = new Set<BroadStanceSignal>();
  const terms: string[] = [];
  for (const [stem, stemSignals] of CATEGORY_STEMS) {
    if (!residue.includes(stem)) continue;
    terms.push(stem);
    for (const signal of stemSignals) signals.add(signal);
    residue = residue.split(stem).join("");
  }
  if (terms.length === 0) return null;
  for (const filler of CATEGORY_FILLERS) residue = residue.split(filler).join("");
  return residue === "" ? { kind: "category", signals: [...signals], terms } : null;
}

/** 対象の先頭の範囲表現（「今までの仕事」→「仕事」）。範囲そのものは対象を絞らない。 */
const CONDITION_SCOPE_PREFIX = /^(?:今までの|これまでの|過去の|自分の|私の|俺の|保存済みの|全部の|すべての|全ての)/;
/** 対象の末尾の関係・話題表現（「仕事関係の話題」→「仕事」、「株式会社Aの話」→「株式会社A」）。 */
const CONDITION_SUFFIX = /(?:関係|関連|の話題|のテーマ|の話|のこと|のもの|のやつ|の事|の件)$/;

function parseConditionComponent(raw: string): ConditionTarget | null {
  let core = raw.trim().replace(/[？?。！!]+$/, "");
  while (CONDITION_SCOPE_PREFIX.test(core)) core = core.replace(CONDITION_SCOPE_PREFIX, "");
  if (!core) return null;
  if (/^(?:話題|テーマ|全部|すべて|全て|今まで|これまで)$/.test(core)) return { kind: "all" };
  while (CONDITION_SUFFIX.test(core) && core.replace(CONDITION_SUFFIX, "").length > 0) {
    core = core.replace(CONDITION_SUFFIX, "");
  }
  if (/^(?:話題|テーマ|全部|すべて|全て)$/.test(core)) return { kind: "all" };
  // 種別そのもの（修飾付きを含む）。「隣人」「芸能人」のような具体名の末尾の「人」は
  // 種別にしないため、「人」は助詞・活用に続く形（仕事の人／好きな人／気になる人）だけ。
  if (core === "人") return { kind: "candidate-kind", candidateKind: "person", qualifier: null };
  const kindMatch = core.match(/^(.*?)(人物|キーワード)$/) ?? core.match(/^(.+?(?:の|な|る))(人)$/);
  if (kindMatch) {
    const qualifierText = kindMatch[1].replace(/(?:の|な)$/, "").trim();
    const qualifier = qualifierText ? parseConditionComponent(qualifierText) : null;
    return {
      kind: "candidate-kind",
      candidateKind: kindMatch[2] === "キーワード" ? "keyword" : "person",
      qualifier: qualifier && qualifier.kind !== "all" ? qualifier : null,
    };
  }
  return categoryTargetOf(core) ?? { kind: "specific", name: core };
}

/** 敬称（「あやかさん」の「さん」等）。名前の実質長には数えない。 */
const HONORIFIC_SUFFIX = /(?:さん|くん|ちゃん|様|氏)$/;

/**
 * 複数対象の並びを分ける。「車とガンダム」「仕事関係と車」「好きなものや気になること」。
 * 「こと」の内部の「と」（好きなこと）や、名前内部の短い「と／や」（さとみ／あやか）は
 * 区切りにしない。句読点（、・）は常に対象の区切りとして読む。
 */
function splitConditionComponents(segment: string): string[] {
  const parts: string[] = [];
  let start = 0;
  for (let i = 1; i < segment.length; i += 1) {
    const sep = segment[i];
    if (sep !== "、" && sep !== "," && sep !== "・" && sep !== "と" && sep !== "や") continue;
    const left = segment.slice(start, i);
    const right = segment.slice(i + 1);
    if (!left || !right) continue;
    if (sep === "と" || sep === "や") {
      if (left.endsWith("こ")) continue;
      // 次の構成要素（次の区切りまで）の実質長で測る。敬称は名前の長さに数えないため、
      // 「あやかさん」は「あ」＋「かさん」（敬称を除くと1字）として名前内部と読む。
      // 後続に別対象があっても（「あやかさんと車」）長さが膨らまない。
      // 次要素が敬称だけ（ゆうとさん→「ゆう」＋「さん」）になる分割は名前内部。
      if (/^(?:さん|くん|ちゃん|様|氏)(?=$|[、,・とや])/.test(right)) continue;
      const next = right.split(/[、,・とや]/)[0] ?? "";
      const nextBareLength = next.replace(HONORIFIC_SUFFIX, "").length;
      // 保護するのは敬称を除いた次要素が1字のときだけ（あやかさん／さとみさん）。
      // 「車と仕事」のような短い話題名＋カテゴリの正当な並びは分割する。
      if (left.length < 2 && nextBareLength === 1) continue;
    }
    parts.push(left);
    start = i + 1;
  }
  parts.push(segment.slice(start));
  return parts.filter((part) => part.trim().length > 0);
}

/** 除外・絞り込みの対象部分の文字列を、共通判定の対象へ読む。空なら null（条件なし）。 */
function parseConditionTarget(segment: string): ConditionTarget | null {
  const seg = segment.trim();
  if (!seg) return null;
  const targets = splitConditionComponents(seg)
    .map(parseConditionComponent)
    .filter((target): target is ConditionTarget => target !== null);
  if (targets.length === 0) return null;
  return targets.length === 1 ? targets[0] : { kind: "any", targets };
}

const CONDITION_BOUNDARY = /[のでにをはがとやも、,・\s]/;
/** needle が haystack の中で区切られた構成要素として現れるか（一般語の埋め込みを当てない）。 */
function includesDelimited(haystack: string, needle: string): boolean {
  if (!needle) return false;
  let idx = haystack.indexOf(needle);
  while (idx >= 0) {
    const before = idx === 0 ? "" : haystack[idx - 1];
    const after = haystack[idx + needle.length] ?? "";
    if ((before === "" || CONDITION_BOUNDARY.test(before)) && (after === "" || CONDITION_BOUNDARY.test(after))) return true;
    idx = haystack.indexOf(needle, idx + 1);
  }
  return false;
}

function matchesConditionTarget(topic: BroadRecallTopic, target: ConditionTarget): boolean {
  switch (target.kind) {
    case "all":
      return true;
    case "any":
      return target.targets.some((t) => matchesConditionTarget(topic, t));
    case "candidate-kind":
      if ((topic.kind === "person") !== (target.candidateKind === "person")) return false;
      return target.qualifier === null || matchesConditionTarget(topic, target.qualifier);
    case "category":
      // 広いカテゴリは姿勢信号でも当てる。包含で拾う候補は除外でも同じだけ外れる。
      return (
        topic.stanceSignals.some((x) => target.signals.includes(x)) ||
        target.terms.some((term) => topic.keyword.includes(term) || topic.representativeSummary.includes(term))
      );
    case "specific": {
      // 具体名は名前全体だけで当てる。姿勢信号・名前の中の一般語では当てない。
      const name = target.name;
      const bareName = name.replace(HONORIFIC_SUFFIX, "");
      // 集約候補は代表ラベルだけでなく構成語（memberKeywords）の名前全体でも当てる。
      // 構成語名で除外・絞り込みされた集約候補を取りこぼさない（「釉薬は除いて」等）。
      const topicNames = [topic.keyword, ...(topic.memberKeywords ?? [])];
      for (const topicName of topicNames) {
        const bareKeyword = topicName.replace(HONORIFIC_SUFFIX, "");
        if (bareKeyword && (bareKeyword === bareName || topicName.startsWith(name))) return true;
        // 「仕事の調整」の構成要素（仕事／調整）のような、区切られた話題名は当てる。
        // 「株式会社A」の中の「会社」「株式会社」「A」は区切られていないため当てない。
        if (bareKeyword && includesDelimited(name, bareKeyword)) return true;
      }
      const summary = topic.representativeSummary;
      // 代表要約中の名前全体。1文字の名前は埋め込み（株式会社Aの中のA）を当てない。
      if (name.length >= 2 && summary.includes(name)) return true;
      if (bareName.length >= 2 && summary.includes(bareName)) return true;
      return includesDelimited(summary, bareName);
    }
  }
}

/**
 * 絞り込み対象に当たった集約候補の構成語。代表ラベルでない構成語（「釉薬だけ」）で
 * 絞り込まれた候補は、その構成語を見出しに昇格させないと、ラベル・代表要約だけでは
 * 絞り込んだ話題がモデルの材料から消えて見える。
 */
function matchedMemberKeyword(topic: BroadRecallTopic, target: ConditionTarget): string | null {
  if (!topic.memberKeywords || topic.memberKeywords.length < 2) return null;
  if (target.kind === "any") {
    for (const t of target.targets) { const m = matchedMemberKeyword(topic, t); if (m) return m; }
    return null;
  }
  if (target.kind !== "specific") return null;
  const bareName = target.name.replace(HONORIFIC_SUFFIX, "");
  return topic.memberKeywords.find((name) => {
    const bare = name.replace(HONORIFIC_SUFFIX, "");
    return bare !== "" && (bare === bareName || name.startsWith(target.name));
  }) ?? null;
}

/** 集約候補のIDは構成語集合で決める（代表ラベルの選び方に依存させない）。 */
function aggregatedCandidateId(memberKeywords: readonly string[]): string {
  return `agg:${memberKeywords.map((k) => normalizeAnalyticsKeyword(k)).sort().join("|")}`;
}

export function buildBroadRecallContext(
  memories: readonly MemoryObject[],
  text: string,
  recentUserTexts: readonly string[] = [],
  options: { excludeConversationId?: string; limit?: number; excludeRepresentative?: (memory: MemoryObject) => boolean } = {}
): BroadRecallContext | null {
  const kind = detectBroadRecallKind(text, recentUserTexts);
  if (kind === null) return null;
  const overviewMode = detectBroadOverviewMode(text, recentUserTexts);
  const continuationPurpose = overviewMode ? classifyBroadOverviewContinuation(text, recentUserTexts) : null;
  const overviewPurpose = continuationPurpose && continuationPurpose !== "new-topic" && continuationPurpose !== "external" ? continuationPurpose : undefined;
  const priorOverviewMode = overviewChainState(recentUserTexts).mode;
  const effectiveOverviewMode = overviewMode === "continuation" ? priorOverviewMode : overviewMode;
  // 続き（continuation）でも元の俯瞰モードのページサイズを保つ。proposal の8件が
  // 続きで18件に変わると、配送済みの再構成で残り候補まで配送済み扱いになる。
  const limit = Math.min(BROAD_RECALL_MAX_TOPICS, Math.max(1, Math.floor(options.limit ?? (effectiveOverviewMode === "proposal" ? 8 : overviewMode ? BROAD_OVERVIEW_DEFAULT_TOPICS : 10))));
  const { results, scope } = computeKeywordRanking(memories, {
    internalCandidateLimit: CANDIDATE_LIMIT,
    excludeConversationId: options.excludeConversationId,
    // 一般語除外は切り捨て前に行う（候補枠を一般語に消費させない）
    excludeKeywords: GENERIC_TOPICS,
  });
  // 代表Memory：その話題で最新の通常Memory（Reflection・現在の会話を除く。集計と同じ母集団）。
  // 訂正で打ち消された記録は代表にしない（訂正前の理由を根拠として渡さない）。
  // 遮断判定（excludeRepresentative）は要約を80字に切る**前**の全文で行う：
  // 切った後では、80字を超える遮断言明が最終検査の完全一致をすり抜けるため。
  const supersededIds = new Set(correctionIndexOf(memories).keys());
  const eligible = (memory: MemoryObject) =>
    !isReflection(memory) &&
    !supersededIds.has(memory.id) &&
    !(options.excludeRepresentative?.(memory) ?? false) &&
    !(options.excludeConversationId !== undefined && memory.conversationId === options.excludeConversationId);
  const representative = new Map<string, MemoryObject>();
  const memoriesByKeyword = new Map<string, MemoryObject[]>();
  for (const memory of memories) {
    if (!eligible(memory)) continue;
    for (const raw of memory.keywords ?? []) {
      if (typeof raw !== "string") continue;
      const key = normalizeAnalyticsKeyword(raw);
      if (!key) continue;
      const list = memoriesByKeyword.get(key) ?? [];
      list.push(memory); memoriesByKeyword.set(key, list);
      const prev = representative.get(key);
      const stanceRank = (m: MemoryObject) => stanceSignalsOf([m]).some((x) => x === "interest" || x === "curiosity" || x === "goal") ? 1 : 0;
      if (!prev || ((effectiveOverviewMode === "interest" || effectiveOverviewMode === "proposal")
        ? stanceRank(memory) > stanceRank(prev) || (stanceRank(memory) === stanceRank(prev) && String(memory.date ?? "") > String(prev.date ?? ""))
        : String(memory.date ?? "") > String(prev.date ?? ""))) representative.set(key, memory);
    }
  }
  // 単位2：姿勢証拠（文単位の帰属）と表示表記。頻度候補の切り捨てで明示的な好み・興味が
  // 落ちないよう、証拠のあるキーワードは頻度順位によらず候補へ加える。
  const eligibleMemories = memories.filter(eligible);
  const stanceEvidenceByKey = computeStanceEvidence(eligibleMemories, GENERIC_TOPICS);
  const surfaceByKey = new Map<string, string>();
  {
    const counts = new Map<string, Map<string, number>>();
    for (const memory of eligibleMemories) {
      for (const raw of memory.keywords ?? []) {
        if (typeof raw !== "string") continue;
        const key = normalizeAnalyticsKeyword(raw);
        if (!key || GENERIC_TOPICS.has(key)) continue;
        const perSurface = counts.get(key) ?? new Map<string, number>();
        perSurface.set(raw.trim(), (perSurface.get(raw.trim()) ?? 0) + 1);
        counts.set(key, perSurface);
      }
    }
    for (const [key, perSurface] of counts) {
      surfaceByKey.set(key, [...perSurface.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0]);
    }
  }
  const evidenceFields = (key: string) => {
    const entry = stanceEvidenceByKey.get(key);
    return {
      stanceEvidence: entry ? entry.evidence : emptyStanceEvidence(),
      ...(entry?.premise ? { aggregationBasis: ["premise"] as AggregationBasis[] } : {}),
    };
  };
  const keywordCandidates = results
    .map((row): BroadRecallTopic => {
      const rep = representative.get(normalizeAnalyticsKeyword(row.keyword));
      return {
        candidateId: candidateId("keyword", row.keyword),
        keyword: clip(row.keyword, KEYWORD_MAX),
        kind: "keyword",
        stanceSignals: stanceSignalsOf(memoriesByKeyword.get(normalizeAnalyticsKeyword(row.keyword)) ?? []),
        conversationCount: row.conversationCount,
        memoryCount: row.memoryCount,
        firstDate: row.firstDate,
        lastDate: row.lastDate,
        representativeSummary: rep ? clip(rep.summary ?? "", SUMMARY_MAX) : "",
        representativeDate: rep && typeof rep.date === "string" ? jstDateOf(rep.date) : null,
        ...evidenceFields(normalizeAnalyticsKeyword(row.keyword)),
      };
    })
    .filter((topic) => topic.keyword.length > 0);
  // 頻度上位に入らなくても、明示的な姿勢証拠（好み・好奇心・目標）がある語は候補に残す。
  // 低頻度でも本人が明示した関心を、頻度だけの言及より先に落とさないため。
  {
    const present = new Set(keywordCandidates.map((t) => normalizeAnalyticsKeyword(t.keyword)));
    for (const [key, entry] of stanceEvidenceByKey) {
      if (present.has(key) || explicitInterestEvidence(entry.evidence) === 0) continue;
      const own = memoriesByKeyword.get(key) ?? [];
      if (own.length === 0) continue;
      const conversations = new Set(own.map((m) => (m.conversationId ? `c:${m.conversationId}` : `m:${m.id}`)));
      const days = own.map((m) => (typeof m.date === "string" ? jstDateOf(m.date) : null)).filter((d): d is string => d !== null).sort();
      const rep = representative.get(key);
      const surface = surfaceByKey.get(key) ?? key;
      keywordCandidates.push({
        candidateId: candidateId("keyword", surface),
        keyword: clip(surface, KEYWORD_MAX),
        kind: "keyword",
        stanceSignals: stanceSignalsOf(own),
        conversationCount: conversations.size,
        memoryCount: own.length,
        firstDate: days[0] ?? null,
        lastDate: days[days.length - 1] ?? null,
        representativeSummary: rep ? clip(rep.summary ?? "", SUMMARY_MAX) : "",
        representativeDate: rep && typeof rep.date === "string" ? jstDateOf(rep.date) : null,
        ...evidenceFields(key),
      });
    }
  }

  // 人物話題：人物軸（personMentions）から。表示名・会話数・期間・代表要約だけを渡し、
  // relationや概念ラベル（恋愛等）は付けない。表記ゆれ（咲さん／さきさん）は統合しない。
  const personPool = memories.filter(
    (memory) => !isReflection(memory) && !(options.excludeConversationId !== undefined && memory.conversationId === options.excludeConversationId)
  );
  const byId = new Map(personPool.map((memory) => [memory.id, memory]));
  const personCandidates: BroadRecallTopic[] = computePersonViews([...personPool])
    .map((view): BroadRecallTopic | null => {
      const own = view.memoryIds.map((id) => byId.get(id)).filter((m): m is MemoryObject => m !== undefined);
      if (own.length === 0) return null;
      const conversations = new Set(own.map((m) => (m.conversationId ? `c:${m.conversationId}` : `m:${m.id}`)));
      const days = own.map((m) => (typeof m.date === "string" ? jstDateOf(m.date) : null)).filter((d): d is string => d !== null).sort();
      const rep = own.filter(eligible).sort((a, b) => String(b.date ?? "").localeCompare(String(a.date ?? "")))[0];
      return {
        candidateId: candidateId("person", view.displayName),
        keyword: clip(view.displayName, KEYWORD_MAX),
        kind: "person",
        stanceSignals: stanceSignalsOf(own.filter(eligible)),
        conversationCount: conversations.size,
        memoryCount: own.length,
        firstDate: days[0] ?? null,
        lastDate: days[days.length - 1] ?? null,
        representativeSummary: rep ? clip(rep.summary ?? "", SUMMARY_MAX) : "",
        representativeDate: rep && typeof rep.date === "string" ? jstDateOf(rep.date) : null,
      };
    })
    .filter((topic): topic is BroadRecallTopic => topic !== null && topic.keyword.length > 0)
    .sort((a, b) => b.conversationCount - a.conversationCount || b.memoryCount - a.memoryCount || String(b.lastDate ?? "").localeCompare(String(a.lastDate ?? "")));

  // キーワード側に人物と同名（敬称を除いて一致）がある場合は人物側に寄せて重複を消す。
  const personKeys = new Set(personCandidates.map((t) => personNameKey(t.keyword)));
  const singletonKeywords = keywordCandidates.filter((t) => !personKeys.has(personNameKey(t.keyword)));

  // 単位2：分散キーワードの集約。既存構造（topicId/link/共起/synthesis/premise）で結ばれた
  // 成分を1候補にし、構成語は memberKeywords としてそのまま渡す（概念名は作らない）。
  // 件数は記録・会話の和集合で数え、二重カウントしない。人物名の構成語は人物側へ寄せて外す。
  const dedupedKeywords: BroadRecallTopic[] = (() => {
    const components = aggregateKeywordComponents(eligibleMemories, GENERIC_TOPICS);
    if (components.length === 0) return singletonKeywords;
    const consumed = new Set<string>();
    const aggregated: BroadRecallTopic[] = [];
    for (const component of components) {
      const memberKeys = component.memberKeys.filter((key) => !personKeys.has(personNameKey(surfaceByKey.get(key) ?? key)));
      if (memberKeys.length < 2) continue;
      const ownById = new Map<string, MemoryObject>();
      for (const key of memberKeys) for (const m of memoriesByKeyword.get(key) ?? []) ownById.set(m.id, m);
      const own = [...ownById.values()];
      const conversations = new Set(own.map((m) => (m.conversationId ? `c:${m.conversationId}` : `m:${m.id}`)));
      if (conversations.size < 2) continue;
      // 代表ラベルは構成語の中で最も会話数の多い既存キーワード（同数は記録数→正規化key順で決定的）。
      const memberStats = memberKeys.map((key) => {
        const list = memoriesByKeyword.get(key) ?? [];
        return {
          key, surface: surfaceByKey.get(key) ?? key,
          conversations: new Set(list.map((m) => (m.conversationId ? `c:${m.conversationId}` : `m:${m.id}`))).size,
          memories: list.length,
        };
      }).sort((a, b) => b.conversations - a.conversations || b.memories - a.memories || a.key.localeCompare(b.key));
      const memberKeywords = memberStats.map((m) => clip(m.surface, KEYWORD_MAX));
      // 姿勢証拠は会話集合の和集合で数える（同じ会話が複数構成語に証拠を与えても1）。
      const evidenceSets: Record<Exclude<keyof StanceEvidence, "positiveConversations">, Set<string>> = {
        interest: new Set(), curiosity: new Set(), goal: new Set(), concern: new Set(), work: new Set(), negative: new Set(),
      };
      const positiveMemoryIds = new Set<string>();
      let premise = component.basis.includes("premise");
      for (const key of memberKeys) {
        const entry = stanceEvidenceByKey.get(key);
        if (!entry) continue;
        if (entry.premise) premise = true;
        for (const stance of Object.keys(evidenceSets) as (keyof typeof evidenceSets)[]) {
          for (const conv of entry.conversations[stance]) evidenceSets[stance].add(conv);
        }
        for (const id of entry.positiveMemoryIds) positiveMemoryIds.add(id);
      }
      const basis = [...component.basis];
      if (premise && !basis.includes("premise")) basis.push("premise");
      const days = own.map((m) => (typeof m.date === "string" ? jstDateOf(m.date) : null)).filter((d): d is string => d !== null).sort();
      // 代表は、証拠のある構成語を含むだけの記録ではなく、証拠を実際に供給した記録から選ぶ。
      // 後からの中立な要約が、明示された好み・興味の言明を代表から押し出さないため。
      // 現在の絞り込みが構成語名なら、代表要約もその構成語の記録から選ぶ
      // （ラベル・要約が別の構成語だけになり、絞り込んだ話題が材料から消えないため）。
      const narrowingTarget = parseConditionTarget(narrowingSegment(text));
      const matchedMember = narrowingTarget
        ? matchedMemberKeyword({ memberKeywords } as BroadRecallTopic, narrowingTarget)
        : null;
      const matchedPool = matchedMember
        ? own.filter((m) => (m.keywords ?? []).some((k) => normalizeAnalyticsKeyword(k) === normalizeAnalyticsKeyword(matchedMember)))
        : [];
      const repPool = matchedPool.length > 0
        ? matchedPool
        : (effectiveOverviewMode === "interest" || effectiveOverviewMode === "proposal") && positiveMemoryIds.size > 0
          ? own.filter((m) => positiveMemoryIds.has(m.id))
          : own;
      const rep = [...(repPool.length ? repPool : own)].sort((a, b) => String(b.date ?? "").localeCompare(String(a.date ?? "")))[0];
      for (const key of memberKeys) consumed.add(key);
      aggregated.push({
        candidateId: aggregatedCandidateId(memberKeywords),
        // 絞り込み構成語を見出しに昇格する（候補IDは構成語集合のまま不変）。
        keyword: matchedMember ?? memberKeywords[0],
        kind: "keyword",
        stanceSignals: stanceSignalsOf(own),
        memberKeywords,
        stanceEvidence: {
          interest: evidenceSets.interest.size, curiosity: evidenceSets.curiosity.size, goal: evidenceSets.goal.size,
          concern: evidenceSets.concern.size, work: evidenceSets.work.size, negative: evidenceSets.negative.size,
          // カテゴリ・構成語をまたいでも、同じ会話は1と数える。
          positiveConversations: new Set([...evidenceSets.interest, ...evidenceSets.curiosity, ...evidenceSets.goal]).size,
        },
        aggregationBasis: basis,
        conversationCount: conversations.size,
        memoryCount: own.length,
        firstDate: days[0] ?? null,
        lastDate: days[days.length - 1] ?? null,
        representativeSummary: rep ? clip(rep.summary ?? "", SUMMARY_MAX) : "",
        representativeDate: rep && typeof rep.date === "string" ? jstDateOf(rep.date) : null,
      });
    }
    if (aggregated.length === 0) return singletonKeywords;
    const rest = singletonKeywords.filter((t) => !consumed.has(normalizeAnalyticsKeyword(t.keyword)));
    return [...aggregated, ...rest].sort((a, b) =>
      b.conversationCount - a.conversationCount || b.memoryCount - a.memoryCount ||
      String(b.lastDate ?? "").localeCompare(String(a.lastDate ?? "")) || a.candidateId.localeCompare(b.candidateId));
  })();

  // 「X以外」で名指しされた話題は下位に回す（除外対象を索引の上位に出さない）。
  // 対象の当たり方は俯瞰の除外・絞り込みと共通（カテゴリは広く、具体名は名前全体だけ）。
  const exclusionTarget = parseConditionTarget(exclusionSegment(text));
  const demoted = (t: BroadRecallTopic) => exclusionTarget !== null && matchesConditionTarget(t, exclusionTarget);
  const byRank = (a: BroadRecallTopic, b: BroadRecallTopic) =>
    b.conversationCount - a.conversationCount || b.memoryCount - a.memoryCount || String(b.lastDate ?? "").localeCompare(String(a.lastDate ?? ""));
  // 最終並びでも除外対象の下位化を保つ（件数順の再ソートで「X以外」が上位に戻らない）。
  const byRankDemoted = (a: BroadRecallTopic, b: BroadRecallTopic) =>
    Number(demoted(a)) - Number(demoted(b)) || byRank(a, b);
  const keywordPool = [...dedupedKeywords.filter((t) => !demoted(t)), ...dedupedKeywords.filter(demoted)];
  const personPoolRanked = [...personCandidates.filter((t) => !demoted(t)), ...personCandidates.filter(demoted)];

  // 人物枠の予約は非除外の人物だけに行う。除外対象の人物を予約すると、
  // 非除外のキーワード話題を押し出してしまう（「咲さん以外なんか無い？」）。
  // 除外人物は、枠が埋まらないときの埋め合わせ（fillers）でのみ使う。
  const reservablePersons = personPoolRanked.filter((t) => !demoted(t));
  // 除外キーワードも先に選ばない。非除外の人物が予約枠を超える場合に、
  // 除外キーワードが残りの非除外人物を押し出してしまう（「車以外なんか無い？」）。
  // 除外キーワードは、枠が埋まらないときの埋め合わせ（fillers）でのみ使う。
  const selectableKeywords = keywordPool.filter((t) => !demoted(t));
  const personSlots = Math.min(
    reservablePersons.length,
    selectableKeywords.length >= 8 ? PERSON_SLOTS_MAX - 1 : PERSON_SLOTS_MAX,
    Math.max(0, limit - 1)
  );
  const persons = reservablePersons.slice(0, personSlots);
  const keywordSlots = Math.max(0, limit - persons.length);
  let keywords: BroadRecallTopic[];
  if (selectableKeywords.length <= keywordSlots) {
    keywords = selectableKeywords;
  } else if (keywordSlots === 0) {
    keywords = [];
  } else {
    // 件数順で上位（枠-1）件を確保し、最後の1枠は残りから期間の古い話題を混ぜる。
    const head = selectableKeywords.slice(0, keywordSlots - 1);
    const rest = selectableKeywords
      .slice(keywordSlots - 1)
      // 多様性枠でも除外対象を優先しない（古い除外話題が代替話題を押し出さない）。
      .sort((a, b) => Number(demoted(a)) - Number(demoted(b)) || String(a.lastDate ?? "9999").localeCompare(String(b.lastDate ?? "9999")) || byRank(a, b));
    keywords = [...head, rest[0]];
  }
  // 人物・キーワードのどちらかが枠に満たない場合は、もう一方の残りで埋める。
  let topics = [...keywords, ...persons];
  if (topics.length < limit) {
    const chosen = new Set(topics);
    const fillers = [...keywordPool, ...personPoolRanked].filter((t) => !chosen.has(t)).sort(byRankDemoted);
    topics = [...topics, ...fillers.slice(0, limit - topics.length)];
  }
  topics = topics.sort(byRankDemoted).slice(0, limit);
  let overview: BroadRecallContext["overview"];
  if (overviewMode) {
    // 候補集合と並び順は除外条件から独立に固定する。除外・配送済みは候補IDの集合で扱い、
    // offsetで数えない。除外条件が途中で増えても、並び替えによる欠落・重複を作らない。
    // 興味・探索では頻度より明示証拠を先に見る：低頻度でも明示された好み・好奇心・目標が、
    // 高頻度の言及・仕事・悩みより上。否定証拠だけの話題は言及のみより下。頻度は同順位の
    // tie-breakに留める（ランキング要求のときだけ頻度が主指標）。
    const explicitOf = (t: BroadRecallTopic) => t.stanceEvidence
      ? explicitInterestEvidence(t.stanceEvidence)
      : t.stanceSignals.some((x) => x === "interest" || x === "curiosity" || x === "goal") ? 1 : 0;
    const negativeOf = (t: BroadRecallTopic) => t.stanceEvidence?.negative ?? 0;
    const evidenceTier = (t: BroadRecallTopic) => {
      const explicit = explicitOf(t); const negative = negativeOf(t);
      return explicit > 0 && explicit >= negative ? 2 : explicit > 0 ? 1 : negative > 0 ? -1 : 0;
    };
    const byEvidence = (a: BroadRecallTopic, b: BroadRecallTopic) =>
      evidenceTier(b) - evidenceTier(a) || explicitOf(b) - explicitOf(a) || negativeOf(a) - negativeOf(b) || byRank(a, b);
    const ranked = [...dedupedKeywords, ...personCandidates].sort((a, b) =>
      effectiveOverviewMode === "interest" || effectiveOverviewMode === "exploration" || effectiveOverviewMode === "proposal" ? byEvidence(a, b) : byRank(a, b)
    );
    // 初回の人物枠保証も含めた候補順を固定する。
    const firstPage = ranked.slice(0, limit);
    const topPersons = personCandidates.slice(0, PERSON_SLOTS_MAX);
    let replaceAt = firstPage.length - 1;
    for (const person of topPersons) {
      if (firstPage.some((t) => t.candidateId === person.candidateId)) continue;
      if (firstPage.length < limit) { firstPage.push(person); continue; }
      while (replaceAt >= 0 && topPersons.some((t) => t.candidateId === firstPage[replaceAt].candidateId)) replaceAt -= 1;
      if (replaceAt < 0) break;
      firstPage[replaceAt] = person;
      replaceAt -= 1;
    }
    const firstIds = new Set(firstPage.map((t) => t.candidateId));
    const universe = [...firstPage, ...ranked.filter((t) => !firstIds.has(t.candidateId))];
    const universeIds = new Set(universe.map((t) => t.candidateId));

    // 続きの作業集合は、直近の独立した俯瞰要求から始まる連鎖だけから再構成する。
    // 新しい俯瞰要求（目的・期間の変更を含む）は連鎖をリセットする。
    // ここで数えるのは「会話AIへ配送した候補」であり、回答に実際に提示された候補ではない。
    // 実際の提示はこの層では把握できないため、配送済みとして扱う限界を明示する。
    const chainTexts: string[] = [];
    if (overviewMode === "continuation") {
      for (let i = recentUserTexts.length - 1; i >= 0; i -= 1) {
        const mode = detectBroadOverviewMode(recentUserTexts[i], recentUserTexts.slice(0, i));
        // 間に通常の発言（話題変更）が入れば連鎖は切れる。過去の俯瞰要求まで遡らない。
        if (!mode) break;
        chainTexts.unshift(recentUserTexts[i]);
        if (mode !== "continuation") break;
      }
      // 起点の独立要求が見つからない連鎖は、配送済みを推測しない。
      if (!chainTexts.length || detectBroadOverviewMode(chainTexts[0], []) === "continuation") chainTexts.length = 0;
    }
    // 除外も絞り込みも、対象が候補に当たるかは共通判定（matchesConditionTarget）で決める。
    // 極性だけが違い、カテゴリ除外は姿勢信号の候補まで外れ、具体名の絞り込みは
    // 名前の中の一般語で無関係な候補を含めない。
    const deliveredIds = new Set<string>();
    const chainExclusions: ConditionTarget[] = [];
    const chainNarrowings: ConditionTarget[] = [];
    for (const chainText of chainTexts) {
      const exclusion = parseConditionTarget(exclusionSegment(chainText));
      if (exclusion) chainExclusions.push(exclusion);
      const narrowing = parseConditionTarget(narrowingSegment(chainText));
      if (narrowing) {
        // 絞り込みは続きのページではなく、条件に合う候補を最初から出し直す。
        // 配送済みの一致候補を欠落させず、以降の続きでも条件を保持する。
        chainNarrowings.push(narrowing);
        deliveredIds.clear();
      }
      const page = universe
        .filter((t) => !deliveredIds.has(t.candidateId) && !chainExclusions.some((target) => matchesConditionTarget(t, target)) && chainNarrowings.every((target) => matchesConditionTarget(t, target)))
        .slice(0, limit);
      for (const t of page) deliveredIds.add(t.candidateId);
    }
    // 除外条件は連鎖の中で累積する（「車以外」→「他にも」で車が戻らない）。
    // 条件＋一覧操作（rephrase）は連鎖の起点が替わるため、旧条件は引き継がない。
    const currentExclusion = parseConditionTarget(exclusionSegment(text));
    const exclusions = currentExclusion ? [...chainExclusions, currentExclusion] : chainExclusions;
    const currentNarrowing = parseConditionTarget(narrowingSegment(text));
    const narrowings = currentNarrowing ? [...chainNarrowings, currentNarrowing] : chainNarrowings;
    // 現在の発言が絞り込み条件なら、未配送の続きではなく条件に合う候補の先頭から渡す。
    if (currentNarrowing && overviewMode === "continuation") deliveredIds.clear();
    const deliveredInUniverse = [...deliveredIds].filter((id) => universeIds.has(id)).length;
    const remaining = universe.filter((t) => !deliveredIds.has(t.candidateId) && !exclusions.some((target) => matchesConditionTarget(t, target)) && narrowings.every((target) => matchesConditionTarget(t, target)));
    topics = remaining.slice(0, limit);
    overview = {
      mode: overviewMode,
      ...(overviewPurpose ? { purpose: overviewPurpose } : {}),
      // 候補総数は「配送済み＋まだ渡せる候補」。除外された未配送候補は数えない。
      candidateCount: deliveredInUniverse + remaining.length,
      presentedFrom: topics.length ? deliveredInUniverse + 1 : 0,
      presentedTo: deliveredInUniverse + topics.length,
      hasMore: remaining.length > topics.length,
      period: { firstDate: scope.firstDate, lastDate: scope.lastDate },
    };
  }
  return {
    intent: BROAD_RECALL_INTENT,
    topics,
    scope: { memoryCount: scope.memoryCount, conversationCount: scope.conversationCount },
    // 記憶俯瞰と現在情報が混ざる要求では、俯瞰材料を渡しつつ検索は抑止しない。
    // 検索の要否と個人情報の外部送信可否は、既存の検索実行制御側の判断に残す。
    // 提案相談は過去材料を渡しつつ、外部情報が要る場合の検索判断を塞がない。
    suppressWebSearch: kind === "memory" && overviewMode !== "proposal" && !(overviewMode && needsCurrentExternalInfo(normalizeText(text))),
    ...(overview ? { overview } : {}),
  };
}

// ---------------------------------------------------------------------------
// 3. サーバー側の再検証（fail-soft。client payloadを無条件でpromptへ入れない）
// ---------------------------------------------------------------------------

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const asCount = (value: unknown): number | null =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 1_000_000_000 ? value : null;
const asDate = (value: unknown): string | null => {
  if (typeof value !== "string" || !DATE_PATTERN.test(value)) return null;
  const [y, m, d] = value.split("-").map(Number);
  const check = new Date(Date.UTC(y, m - 1, d));
  return check.getUTCFullYear() === y && check.getUTCMonth() === m - 1 && check.getUTCDate() === d ? value : null;
};

export function sanitizeBroadRecallContext(raw: unknown): BroadRecallContext | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.intent !== BROAD_RECALL_INTENT) return null;
  if (typeof r.scope !== "object" || r.scope === null || Array.isArray(r.scope)) return null;
  const s = r.scope as Record<string, unknown>;
  const memoryCount = asCount(s.memoryCount);
  const conversationCount = asCount(s.conversationCount);
  if (memoryCount === null || conversationCount === null) return null;
  const topics: BroadRecallTopic[] = [];
  for (const item of Array.isArray(r.topics) ? r.topics : []) {
    if (typeof item !== "object" || item === null) continue;
    const row = item as Record<string, unknown>;
    if (typeof row.keyword !== "string") continue;
    const keyword = clip(row.keyword, KEYWORD_MAX);
    if (!keyword) continue;
    const rowConversations = asCount(row.conversationCount);
    const rowMemories = asCount(row.memoryCount);
    if (rowConversations === null || rowMemories === null || rowConversations > rowMemories) continue;
    const kind = row.kind === "person" ? "person" : "keyword";
    const allowedStance = new Set(["interest", "curiosity", "goal", "concern", "work", "mention"]);
    const stanceSignals = Array.isArray(row.stanceSignals) ? row.stanceSignals.filter((x): x is BroadStanceSignal => typeof x === "string" && allowedStance.has(x)) : [];
    const memberKeywords = kind === "keyword" && Array.isArray(row.memberKeywords)
      ? [...new Set(row.memberKeywords.filter((x): x is string => typeof x === "string").map((x) => clip(x, KEYWORD_MAX)).filter(Boolean))].slice(0, 8)
      : [];
    const rawEvidence = typeof row.stanceEvidence === "object" && row.stanceEvidence !== null && !Array.isArray(row.stanceEvidence)
      ? row.stanceEvidence as Record<string, unknown> : null;
    const stanceEvidence: StanceEvidence | undefined = rawEvidence ? (() => {
      const interest = asCount(rawEvidence.interest) ?? 0;
      const curiosity = asCount(rawEvidence.curiosity) ?? 0;
      const goal = asCount(rawEvidence.goal) ?? 0;
      // 和集合はカテゴリ別件数の最大値以上・合計以下。欠落・不整合な値は過大に数えない側へ寄せる。
      const union = asCount(rawEvidence.positiveConversations);
      const positiveConversations = union === null
        ? Math.max(interest, curiosity, goal)
        : Math.min(Math.max(union, Math.max(interest, curiosity, goal)), interest + curiosity + goal);
      return {
        interest, curiosity, goal,
        concern: asCount(rawEvidence.concern) ?? 0,
        work: asCount(rawEvidence.work) ?? 0, negative: asCount(rawEvidence.negative) ?? 0,
        positiveConversations,
      };
    })() : undefined;
    const allowedBasis = new Set(["topicId", "link", "cooccurrence", "synthesis", "premise"]);
    const aggregationBasis = Array.isArray(row.aggregationBasis)
      ? [...new Set(row.aggregationBasis.filter((x): x is AggregationBasis => typeof x === "string" && allowedBasis.has(x)))]
      : [];
    topics.push({
      candidateId: memberKeywords.length >= 2 ? aggregatedCandidateId(memberKeywords) : candidateId(kind, keyword),
      keyword,
      kind,
      stanceSignals: stanceSignals.length ? [...new Set(stanceSignals)] : ["mention"],
      conversationCount: rowConversations,
      memoryCount: rowMemories,
      firstDate: asDate(row.firstDate),
      lastDate: asDate(row.lastDate),
      representativeSummary: typeof row.representativeSummary === "string" ? clip(row.representativeSummary, SUMMARY_MAX) : "",
      representativeDate: asDate(row.representativeDate),
      ...(memberKeywords.length >= 2 ? { memberKeywords } : {}),
      ...(stanceEvidence ? { stanceEvidence } : {}),
      ...(aggregationBasis.length ? { aggregationBasis } : {}),
    });
    if (topics.length >= BROAD_RECALL_MAX_TOPICS) break;
  }
  const rawOverview = typeof r.overview === "object" && r.overview !== null && !Array.isArray(r.overview) ? r.overview as Record<string, unknown> : null;
  const modes = new Set(["interest", "topics", "ranking", "exploration", "proposal", "continuation"]);
  const purposes = new Set(["expand", "rephrase", "condition", "insufficiency"]);
  const overview = rawOverview && typeof rawOverview.mode === "string" && modes.has(rawOverview.mode)
    ? {
        mode: rawOverview.mode as BroadOverviewMode,
        ...(typeof rawOverview.purpose === "string" && purposes.has(rawOverview.purpose)
          ? { purpose: rawOverview.purpose as Exclude<BroadOverviewContinuationPurpose, "new-topic" | "external"> }
          : {}),
        candidateCount: asCount(rawOverview.candidateCount) ?? topics.length,
        presentedFrom: asCount(rawOverview.presentedFrom) ?? (topics.length ? 1 : 0),
        presentedTo: asCount(rawOverview.presentedTo) ?? topics.length,
        hasMore: rawOverview.hasMore === true,
        period: {
          firstDate: typeof rawOverview.period === "object" && rawOverview.period !== null ? asDate((rawOverview.period as Record<string, unknown>).firstDate) : null,
          lastDate: typeof rawOverview.period === "object" && rawOverview.period !== null ? asDate((rawOverview.period as Record<string, unknown>).lastDate) : null,
        },
      }
    : undefined;
  return {
    intent: BROAD_RECALL_INTENT,
    topics,
    scope: { memoryCount, conversationCount },
    ...(overview ? { overview } : {}),
    // 明示的にfalseのときだけ検索を許可する（旧payload・不正値は従来どおり抑止側）。
    suppressWebSearch: r.suppressWebSearch !== false,
  };
}
