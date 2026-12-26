/**
 * Personal Profile v1（Personal Modelの最初の層）。
 *
 * 【構造】
 * - ソース層（保存）：Captureが、ユーザー自身の明示的な発言から見つけた候補を`ProfileClaim`として
 *   `MemoryObject.profileClaims`に付ける（追加のみ）。専用のIndexedDB store・Vault record・folderは作らない。
 * - ビュー層（計算のみ）：全Memoryのclaimから、`ProfileFact`（現在有効か・過去か・予定か・置き換えられたか）を
 *   決定的に計算する。保存しない。
 * - Context Assembly：今回の会話に渡す少量のProfile（core / relevant）を選ぶ。
 *
 * 【原則】
 * - LLMが出すのは候補だけ。id・slot・statedAt・sourceConversationId・recordedAt・validFrom等は、Tsumugi側が決定的に付与する。
 * - 明示的なユーザー発言だけを根拠にする（quoteはユーザーturnに逐語で含まれること）。AIの推測（性格・価値観・感情）は保存しない。
 * - 機微情報・詳細住所は保存しない。安全に判定できないclaimも保存しない（fail-closed）。denyリストに一致しなかったことを、
 *   安全の根拠にはしない（category自体を狭く保ち、各categoryで肯定的な手がかりを要求する）。
 * - 現在値（current）は事実ごとに決める。別の事実の言明は、その事実の現在値を奪わない
 *   （住まい・職業も複数並んでよい）。住まい・職業で「変化の完了」（change: began）や本人の
 *   明示的な訂正を述べた言明だけが、同カテゴリの他の現在値を置換済みにする。
 * - Profileは自然な前提として使う。今回のユーザー発言と矛盾したら、今回の発言を優先する。
 *
 * このモジュールはサーバー（/api/capture・/api/chat）とクライアントの両方から使う純粋関数だけを持つ。
 */
import {
  isValidEventTimePrecision,
  isValidEventTimeSource,
  isValidEventTimeValue,
  resolveEventTimeSource,
} from "./eventTimeResolver";
import { jstDateOf } from "./dateModel";
import {
  PROFILE_CATEGORIES_V1,
  type ConversationTurn,
  type EventTimePrecision,
  type HouseholdRelation,
  type MemoryObject,
  type ProfileCategory,
  type ProfileChange,
  type ProfileClaim,
  type ProfileTense,
} from "./types";

// ---------------------------------------------------------------------------
// 上限
// ---------------------------------------------------------------------------

export const PROFILE_LIMITS = {
  quoteMin: 4,
  quoteMax: 80,
  statementMin: 2,
  statementMax: 60,
  valueMax: 30,
  keyMax: 30,
  /** 1つのMemory候補（Capture出力の1項目）あたり */
  perMemoryItem: 5,
  /** 1回のCapture全体 */
  perCapture: 8,
  /** 1つのMemoryに保存する上限（超えたら新しい重複から捨てる。既存claimは削除しない） */
  perMemoryStored: 12,
  /** 同じclaimKeyの保存上限（別Conversationの根拠として残す） */
  perClaimKeyStored: 3,
} as const;

export const PROFILE_CONTEXT_LIMITS = {
  coreMaxItems: 3,
  coreMaxChars: 120,
  relevantMaxItems: 4,
  relevantMaxChars: 200,
  totalMaxItems: 6,
  totalMaxChars: 320,
  /** 日付の無い予定を、注入から外すまでの日数 */
  plannedStaleDays: 90,
} as const;

const TENSES: readonly ProfileTense[] = ["current", "former", "planned"];
const CHANGES: readonly ProfileChange[] = ["none", "began", "ended"];
const HOUSEHOLD_RELATIONS: readonly HouseholdRelation[] = ["partner", "child", "parent", "sibling", "pet", "other"];

// ---------------------------------------------------------------------------
// 正規化
// ---------------------------------------------------------------------------

/** 引用の照合用（NFKC・空白の正規化のみ）。 */
export function normalizeText(text: string): string {
  return text.normalize("NFKC").replace(/\s+/g, " ").trim();
}

const PUNCT = /[\s、。，．・「」『』（）()［］\[\]{}<>,.!?！？:：;；'"“”‘’~〜\-_/\\|@#$%^&*+=`]/g;

/** slot・重複判定用のキー（NFKC・小文字化・空白と記号の除去。長音「ー」は残す）。 */
export function normalizeKey(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(PUNCT, "");
}

function bigrams(text: string): Set<string> {
  const set = new Set<string>();
  for (let i = 0; i < text.length - 1; i++) set.add(text.slice(i, i + 2));
  return set;
}

/** 小さい方のbigram集合のうち、もう一方にも含まれる割合（包含に強い類似度）。 */
export function keySimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length >= 2 && b.length >= 2 && (a.includes(b) || b.includes(a))) return 1;
  const sa = bigrams(a);
  const sb = bigrams(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let common = 0;
  for (const g of sa) if (sb.has(g)) common++;
  return common / Math.min(sa.size, sb.size);
}

const SAME_SLOT_SIMILARITY = 0.6;

/** 変化の完了で同カテゴリの他の現在値を置換するカテゴリ（住まい・職業）。 */
const TRANSITION_CATEGORIES: readonly string[] = ["residence", "occupation"];

/** slot のキー部分（カテゴリ接頭辞を除いた残り）。 */
function slotKeyPart(slot: string): string {
  return slot.split(":").slice(1).join(":");
}

/**
 * 2つの slot が「同じ前提」として統合されるか。カテゴリが同じで、住まい・職業
 * （residence / occupation）を除くカテゴリでは、キー部分の類似度が
 * SAME_SLOT_SIMILARITY 以上なら統合する。住まい・職業は事実ごとに slot を分けるが
 * （residence:東京 と residence:大阪 は別の前提）、類似度では広げない
 * （京都⊂東京都のような部分文字列の誤統合で別の事実まで意思が届くのを避ける。
 * 表記ゆれは slot 導出時の正規化で寄せる。singleFactSlot 参照）。
 * household は事実ごとに slot を分ける
 * （household:child:長男 と household:child:次男 は別の前提）ため、同じ relation の
 * 中で正規化済み役割キーが完全一致する場合のみ統合する。役割キーは slot 導出時に
 * 正規化済み（妻／奥さん→配偶者 等）であり、類似度で広げると祖父⊂祖父母のような
 * 部分包含で別の事実まで統合され、個別スイッチが波及する。旧形式の固定 slot（household:child 等、キー無し）は
 * 同一 slot 同士でのみ統合し、新形式の個別事実とは統合しない（旧 claim の実効 slot は
 * computeProfileFacts が言明から導出する。effectiveProfileSlot 参照）。
 * computeProfileFacts の統合と、本人の意思の照合（profileWill）が同じ定義を共有するための部品。
 * 統合される範囲と意思の届く範囲は、ここの定義を変えれば両方同時に変わる（片方だけがずれない）。
 */
export function slotsMergeTogether(slotA: string, slotB: string): boolean {
  if (slotA === slotB) return true;
  const categoryA = slotA.split(":")[0];
  const categoryB = slotB.split(":")[0];
  if (categoryA !== categoryB) return false;
  if (TRANSITION_CATEGORIES.includes(categoryA)) return false;
  if (categoryA === "household") {
    const [, relationA, ...keyA] = slotA.split(":");
    const [, relationB, ...keyB] = slotB.split(":");
    if (relationA !== relationB || keyA.length === 0 || keyB.length === 0) return false;
    return normalizeKey(keyA.join(":")) === normalizeKey(keyB.join(":"));
  }
  return keySimilarity(normalizeKey(slotKeyPart(slotA)), normalizeKey(slotKeyPart(slotB))) >= SAME_SLOT_SIMILARITY;
}

/**
 * 統合のグループ化の共有部品：slot の並び（computeProfileFacts と同じ順序＝statedAt 昇順で渡すこと）から、
 * 各 slot の代表 slot を決める。多値カテゴリでは、既出の代表のうち最初に統合されるものへ寄せ、
 * どれとも統合されなければ、その slot 自身が新しい代表になる。住まい・職業は
 * グループ化の対象外で、常に自分自身が代表。
 * computeProfileFacts の統合と、本人の意思のグループ単位の適用（profileWill）が同じグループ化を
 * 共有するための部品（片方だけがずれないように、グループ化の定義はここにだけ置く）。
 */
export function assignCanonicalSlots(items: readonly { slot: string; category: string }[]): Map<string, string> {
  const canonical = new Map<string, string[]>();
  const assigned = new Map<string, string>();
  for (const item of items) {
    if (assigned.has(item.slot)) continue;
    let slot = item.slot;
    if (!TRANSITION_CATEGORIES.includes(item.category)) {
      const list = canonical.get(item.category) ?? [];
      const found = list.find((s) => slotsMergeTogether(s, item.slot));
      if (found) slot = found;
      else {
        list.push(item.slot);
        canonical.set(item.category, list);
      }
    }
    assigned.set(item.slot, slot);
  }
  return assigned;
}

// ---------------------------------------------------------------------------
// 検証（LLMの候補 → 決定的に検証済みのdraft）
// ---------------------------------------------------------------------------

export type ProfileDropReason =
  | "schema"
  | "category"
  | "length"
  | "quote"
  | "not-user"
  | "evidence-scope"
  | "sensitive"
  | "address"
  | "third-party"
  | "hedge"
  | "semantic"
  | "relative-time"
  | "unsafe"
  | "shape"
  | "duplicate"
  | "cap";

/** 機微情報の語彙（v1は保存しない）。これに一致しなかったことは、安全の根拠にしない（他の段階で狭く保つ）。 */
const SENSITIVE_PATTERN = new RegExp(
  [
    "病気|持病|病名|闘病|病状|疾患|診断|うつ|鬱|障害|障がい|癌|がん|服薬|投薬|処方|手術|治療|リハビリ|妊娠|不妊|流産|依存|アルコール|中毒|自殺|死にたい|自傷|虐待|ＤＶ|DV",
    "宗教|信仰|信者|教団|創価|統一教会|クリスチャン|仏教徒|イスラム|ムスリム",
    "性的|セクシュアル|ゲイ|レズビアン|バイセクシュアル|トランスジェンダー|LGBT|ＬＧＢＴ|同性愛|性自認",
    "年収|給料|給与|収入|貯金|貯蓄|借金|ローン|負債|破産|資産|預金|投資額|生活保護|滞納|税金",
    "逮捕|前科|犯罪|裁判|訴訟|刑務所|保釈",
    "政治|支持政党|投票|選挙|自民|民主党|共産党|公明|維新|人種|民族|国籍|在日|被差別|部落",
    "離婚|別居|不倫|浮気|死別|亡くな|他界|パスワード|暗証|マイナンバー|口座|クレジット",
  ].join("|")
);

/** 詳細住所（番地・部屋・郵便番号・建物名）。居住はエリア（市区町村まで）だけを扱う。 */
const ADDRESS_PATTERN = /丁目|番地|[0-9０-９]+番|号室|〒|[0-9０-９]{3}[-ー−–][0-9０-９]{4}|[0-9０-９]{1,4}[-ー−–][0-9０-９]{1,4}[-ー−–][0-9０-９]{1,4}|マンション|アパート|ハイツ|コーポ|レジデンス|荘|団地|寮|社宅/;

/** 第三者の話（quoteの主語がユーザー以外）。 */
const THIRD_PARTY_PATTERN = /(友達|友人|同僚|上司|部下|先輩|後輩|知り合い|取引先|お客|客|彼|彼女|あの人|その人|[ぁ-んァ-ン一-龥ー]{1,5}さん|[ぁ-んァ-ン一-龥ー]{1,5}君|[ぁ-んァ-ン一-龥ー]{1,5}ちゃん)(は|が|の|も)/;

/** 仮定・伝聞・冗談・創作・迷い。 */
const HEDGE_PATTERN = /もし|仮に|たとえば|例えば|だとしたら|としたら|かもしれ|かも|かな[。？?！!]?$|だろう|でしょう|らしい|みたいな|みたいだ|ような|想像|妄想|冗談|ジョーク|ネタ|小説|映画|ドラマ|アニメ|ゲームの|ロールプレイ|設定/;

/** statementに含めない、相対的な時間語（statementは時間に依存しない言明にする）。 */
const RELATIVE_TIME_PATTERN = /今日|昨日|一昨日|明日|明後日|今月|先月|来月|再来月|今週|先週|来週|今年|去年|昨年|来年|最近|さっき|今度|そのうち|近々|今は|今も|もうすぐ/;

/** 文脈依存の機微語（保存される内容に現れ、本人の属性として述べられる場合だけ問題にする。根拠文に現れるだけでは落とさない）。 */
const SENSITIVE_CONTEXT_PATTERN = /通院|入院|認知症/;

/** 本人が介護の担い手である形（生活構造の事実として扱い、機微として落とさない）。 */
const CARE_AGENTIVE = /介護(があって|のため|をしてい|をして|で通|で実家)/;

/** 目標の期限句（statementに残す。期限は理解と助言に必要な情報であり、正規化で消さない）。 */
const GOAL_DEADLINE_PATTERN = /までに|までには|年内|今年中|今月中|以内/;

/**
 * statement冒頭・期限句の相対時間表現を取り除く（原文はquoteに残る）。
 * 取り除けない・取り除くと意味が崩れる場合は元の文を返し、呼び出し側が落選させる（fail-closed）。
 */
function normalizeRelativeTimeStatement(s: string): string {
  let out = s;
  for (let i = 0; i < 3; i++) {
    const before = out;
    out = out.replace(/(去年|昨年|今年|来年|先月|来月|再来月|今月|今週|先週|来週)(の(春|夏|秋|冬|初め|終わり|末))?(までに|まで)/g, "");
    out = out.replace(/^(去年|昨年|今年|来年|先月|来月|再来月|今月|先週|来週|最近|近々|そのうち|今は|今も|もうすぐ)(から|まで|中に|中|に|は|、)?/, "");
    out = out.trim();
    if (out === before) break;
  }
  return out;
}

// 意味的整合性の決定的チェック（逐語検証だけでは防げない取り違えの底上げ。完全な意味判定ではない）。
/** 本人属性カテゴリの根拠で、主語が第三者になっている形。 */
const ATTR_THIRD_PARTY_SUBJECT = /(妻|夫|母|父|兄|姉|弟|妹|彼女|彼|同僚|友達|友人|先輩|後輩|上司|子ども|息子|娘)(は|が)/;
/** household/partner の根拠で、主語が配偶者以外の人物になっている形。 */
const PARTNER_SUBJECT_MISMATCH = /(兄|姉|弟|妹|母|父|彼女|彼)(が|は)/;
/** 願望の標識（current の言明の根拠にはしない）。「つもり」は継続意思でも使うため含めない。 */
const WISH_MARKER = /たい|いつか|将来は/;
/** 過去形のみの述語（current の言明の根拠にはしない）。 */
const PAST_ONLY_PREDICATE = /ていた|だった|ことがある/;
const CURRENT_PREDICATE = /ている|してる|である|がいる|にいる|住んでいる|勤めている/;
/** 抱き合わせ検出用の人物の手がかり（statementに2つ以上あれば複数事実とみなす）。 */
const BUNDLE_PERSON_CUES = ["妻", "夫", "父", "母", "娘", "息子", "子ども", "兄", "姉", "弟", "妹"];

/** 本人の明示的な訂正の標識（根拠turnにあれば、その claim は置き換えとして扱う）。 */
const CORRECTION_MARKER = /訂正|じゃなくて|さっきの話|先ほどの話|先の話は|間違え|取り消し|撤回/;

/** 人格・価値観・感情・関係状態（Profile v1に入れない）。 */
const STATE_WORDS = /うまくいっ|不仲|仲が|喧嘩|けんか|ケンカ|大切|大事|守りたい|壊したく|つら|辛|しんどい|悩|不安|心配|嫌|苦手|愛して|尊敬|感謝|ストレス|関係|価値観|信念|生き方|人生観|性格|恐れ|承認|自己肯定|理想|願い|幸せ|後悔|寂し/;

const RELATION_CUES: Record<HouseholdRelation, RegExp> = {
  partner: /妻|夫|配偶者|パートナー|奥さん|旦那|結婚/,
  child: /子|息子|娘|長男|長女|次男|次女|赤ちゃん/,
  parent: /父|母|親|両親|お父さん|お母さん/,
  sibling: /兄|弟|姉|妹|兄弟|姉妹|兄妹|姉弟|きょうだい/,
  pet: /犬|猫|ペット|飼|うさぎ|インコ/,
  other: /祖父母|祖父|祖母|おじいちゃん|おばあちゃん|同居|叔父|叔母|甥|姪|家族/,
};
const NEGATIVE_EXISTENCE = /いない|いません|ない[。！!]?$|ません[。！!]?$|なかった/;
const RESIDENCE_CUE = /住|在住|暮ら|引っ越|移住|転居/;
const OCCUPATION_CUE = /働|勤|仕事|職|会社|勤務|務め|転職|退職|辞め|フリーランス|経営|起業|自営|業務|従事|所属|入社|独立/;
// 「落ち着く／安心する／ほっとする」は場所等の好みの明示（ホーム前提質問「好きな場所や、落ち着く場所はある？」への回答が言い換えなしで通るようにする）
// 「本命／候補／検討している」は検討中の候補の明示（候補形成 2026-12-24）。決定した事実とは扱わない（statement側の形で区別する）
const PREFERENCE_CUE = /好き|好む|好み|苦手|嫌い|派|愛用|よく|いつも|必ず|使っている|使ってる|飲む|食べる|飲まない|食べない|聴く|読む|落ち着く|安心する|ほっとする|趣味|持っている|持ってる|所有|乗っている|乗ってる|集めている|続けている|本命|候補|検討している|検討中/;
const PERSONALITY_WORDS = /大切にして|大事にして|価値観|信念|生き方|人生観|性格|恐れ|承認欲求|自己肯定/;

const BEGAN_CUE = /た(?:[。！!？?\s、,よね]|$)|ました|になった|になって|に変わった|決まった|決めて|始めた|始めて|入った|入って|んだ/;
const ENDED_CUE = /(辞め|退職|やめ|終わ|卒業|引退|閉じ|廃業|解散|手放|売っ|終え)(?:た|ました|てしまった)/;
const FORMER_CUE = /以前|昔|かつて|前は|元|これまで|以前は|前に/;
const PLANNED_HESITATION = /たい|かな|かも|しようか|たら|なら|ば[、,]/;
const PLANNED_FIRM = /予定|決まっ|決めた|つもり|来月|来週|来年|再来月|再来週|今度|する[。！!]?$|になる|になります|引っ越す|辞める|入社する|独立する/;

export interface ProfileClaimCandidate {
  category?: unknown;
  key?: unknown;
  relation?: unknown;
  value?: unknown;
  statement?: unknown;
  tense?: unknown;
  change?: unknown;
  stated?: unknown;
  quote?: unknown;
  validFromSource?: unknown;
  validFrom?: unknown;
  validFromPrecision?: unknown;
  confidence?: unknown;
}

/** 検証済みの候補。id・sourceConversationId・recordedAt・origin・schemaVersionは、保存時にTsumugiが付ける。 */
export interface ProfileClaimDraft {
  category: ProfileCategory;
  slot: string;
  /** slot生成の元（再検証用）。保存はしない。 */
  key?: string;
  relation?: HouseholdRelation;
  value?: string;
  statement: string;
  tense: ProfileTense;
  change: ProfileChange;
  stated: "explicit";
  quote: string;
  statedAt: string;
  validFrom?: string;
  validFromPrecision?: EventTimePrecision;
  confidence?: number;
  /** 根拠turnに本人の明示的な訂正の標識があった（検証器が決定的に付与）。 */
  correctionSignal?: boolean;
}

export interface ProfileValidationContext {
  turns: ConversationTurn[];
  /** この呼び出しで受理する最大件数（既定：perMemoryItem） */
  maxItems?: number;
  /** quoteを含むturnにtimestampが無い場合の代替 */
  fallbackStatedAt?: string;
  /** そのMemoryのevidence発言＋前後のuser発言。指定時（空配列＝範囲取得不能を含む）はquoteの根拠をこの範囲に限定する（person.ts参照）。 */
  evidenceUserTurns?: ConversationTurn[];
}

export interface ProfileValidationResult {
  drafts: ProfileClaimDraft[];
  proposed: number;
  dropped: Partial<Record<ProfileDropReason, number>>;
}

function asTrimmedString(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() : undefined;
}

function isValidIso(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

// Temporal Phase 2A-2：validFromSourceの基準は、claimのquoteを発言したuser turnのMessage Time（JST暦日）だけ。
// markdown.tsのvalidStatedAtと同じ厳格な条件（UTC ISO・Z付き・実在する日時）。markdown.tsはprofile.tsをimportするため、循環を避けて局所的に持つ。
const STRICT_UTC_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
function strictUserTurnJstDay(timestamp: unknown): string | null {
  if (typeof timestamp !== "string" || !STRICT_UTC_ISO.test(timestamp)) return null;
  const ms = Date.parse(timestamp);
  if (!Number.isFinite(ms)) return null;
  const normalized = timestamp.replace(/(?:\.(\d{1,3}))?Z$/, (_, f: string | undefined) => `.${(f ?? "").padEnd(3, "0")}Z`);
  return new Date(ms).toISOString() === normalized ? jstDateOf(ms) : null;
}
/** quoteに一致したuser turn全ての基準JST暦日。1件でも無効、または異なる日に割れるならnull（latest/earliestを選ばず、Capture日にもfallbackしない）。 */
function profileQuoteBasisJstDate(matchedTurns: readonly { timestamp?: unknown }[]): string | null {
  const days = new Set<string>();
  for (const turn of matchedTurns) {
    const day = strictUserTurnJstDay(turn.timestamp);
    if (day === null) return null;
    days.add(day);
  }
  return days.size === 1 ? [...days][0] : null;
}

/**
 * household の事実キー：関係の固定枠ではなく、事実（誰についての言明か）ごとに分ける。
 * 言明中の役割語から決定的に導出し、同義の呼び方は同じキーに寄せる
 * （妻／奥さん／配偶者→配偶者、お父さん→父、子供→子ども 等）。
 * 長男と次男は別のキーになり、並んで前提に持てる。役割語が言明に無い場合は
 * LLM の key、それも無ければ relation の一般語をキーにする。
 */
const HOUSEHOLD_FACT_WORDS: Record<HouseholdRelation, readonly (readonly [RegExp, string])[]> = {
  partner: [[/夫婦|妻|奥さん|旦那|配偶者|パートナー|夫/, "配偶者"]],
  child: [
    // 一般・複合表現を個別役割より先に照合する（子供たちを息子等の事実へ寄せない）。
    [/子どもたち|子供たち|子ども|子供/, "子ども"],
    [/長男/, "長男"], [/次男/, "次男"], [/三男/, "三男"], [/四男/, "四男"],
    [/長女/, "長女"], [/次女/, "次女"], [/三女/, "三女"], [/四女/, "四女"],
    [/長子/, "長子"], [/末っ子/, "末っ子"], [/双子/, "双子"],
    [/息子/, "息子"], [/娘/, "娘"], [/赤ちゃん/, "赤ちゃん"],
  ],
  parent: [
    // 父母・両親は父だけ・母だけの事実とは分ける。
    [/父母|両親/, "両親"], [/お父さん|父/, "父"], [/お母さん|母/, "母"], [/親/, "親"],
  ],
  sibling: [
    // 兄弟・姉妹等の一般表現を構成文字（兄・姉等）より先に照合する。
    [/兄弟姉妹|きょうだい/, "兄弟姉妹"], [/兄弟/, "兄弟"], [/姉妹/, "姉妹"],
    [/兄妹/, "兄妹"], [/姉弟/, "姉弟"],
    [/兄/, "兄"], [/弟/, "弟"], [/姉/, "姉"], [/妹/, "妹"],
  ],
  pet: [[/犬/, "犬"], [/猫/, "猫"], [/うさぎ/, "うさぎ"], [/インコ/, "インコ"], [/ペット/, "ペット"]],
  other: [
    // 祖父母は祖父だけ・祖母だけの事実とは分ける。
    [/祖父母/, "祖父母"], [/祖父|おじいちゃん/, "祖父"], [/祖母|おばあちゃん/, "祖母"],
    [/叔父/, "叔父"], [/叔母/, "叔母"], [/甥/, "甥"], [/姪/, "姪"], [/同居/, "同居"], [/家族/, "家族"],
  ],
};
const HOUSEHOLD_GENERIC_KEY: Record<HouseholdRelation, string> = {
  partner: "配偶者", child: "子ども", parent: "親", sibling: "兄弟姉妹", pet: "ペット", other: "家族",
};

/**
 * 言明・呼び方に役割語が現れる場合だけ、その事実キーを返す（無ければ undefined）。
 * 最初に現れる役割語を採り、同じ位置では長い複合語を優先する
 * （「兄弟」は兄ではなく兄弟、「祖父母」は祖父ではなく祖父母）。
 * 先に明示された個別役割は、後ろの一般表現に吸収されない。
 */
export function householdFactKeyForRoleWord(relation: HouseholdRelation, text: string): string | undefined {
  const s = text.normalize("NFKC");
  let best: { index: number; length: number; canonical: string } | undefined;
  for (const [pattern, canonical] of HOUSEHOLD_FACT_WORDS[relation]) {
    const m = pattern.exec(s);
    if (!m) continue;
    if (!best || m.index < best.index || (m.index === best.index && m[0].length > best.length)) {
      best = { index: m.index, length: m[0].length, canonical };
    }
  }
  return best?.canonical;
}

export function householdFactKey(relation: HouseholdRelation, statement: string, key?: string): string {
  const roleKey = householdFactKeyForRoleWord(relation, statement);
  if (roleKey) return roleKey;
  const k = key ? normalizeKey(key) : "";
  return k || HOUSEHOLD_GENERIC_KEY[relation];
}

/**
 * 住まい・職業の事実 slot：単一の固定枠（residence:primary）に押し込まず、事実（値）ごとに分ける。
 * 現在の居住地「東京」と転居予定「大阪」、現在の職業と予定の職業が並んで前提に持て、
 * 反映スイッチ・既存の撤回・利用拒否は選んだ事実だけに届く。値が無い言明（職業の終了等）は言明から導出する。
 */
function singleFactSlot(category: string, value: string | undefined, statement: string): string {
  let k = normalizeKey(value ?? statement);
  // 居住地の行政接尾辞の表記ゆれ（東京／東京都、大阪／大阪府、名古屋／名古屋市）は同じ事実に寄せる。
  // 残りが1文字になる場合（京都→京）は寄せない（別の事実と混ざるため）。
  if (category === "residence" && value !== undefined) {
    const stripped = k.replace(/(都|府|県|市)$/, "");
    if (stripped.length >= 2) k = stripped;
  }
  return k ? `${category}:${k}` : `${category}:primary`;
}

/** 旧形式の固定 slot（事実を特定しない）。意思記録ではカテゴリ全体への意思として扱う。 */
export function isLegacyPrimarySlot(slot: string): boolean {
  return slot === "residence:primary" || slot === "occupation:primary";
}

function buildSlot(category: string, key: string | undefined, relation: HouseholdRelation | undefined, statement?: string, value?: string): string | null {
  if (category === "residence" || category === "occupation") return singleFactSlot(category, value, statement ?? "");
  if (category === "household") {
    if (!relation) return null;
    if (relation === "other") {
      const k = key ? normalizeKey(key) : "";
      return k ? `household:other:${k}` : null;
    }
    // 事実ごとに分ける（household:child:長男）。固定枠で件数を制限しない。
    return `household:${relation}:${normalizeKey(householdFactKey(relation, statement ?? "", key))}`;
  }
  const k = key ? normalizeKey(key) : "";
  return k ? `${category}:${k}` : null;
}

/**
 * 保存済み claim の実効 slot。旧形式の固定 slot（household:child、residence:primary 等）は、
 * 言明中の役割語・値から事実ごとの slot を導出する（データ書き換えなしの互換）。
 * 新形式はそのまま返す。
 */
export function effectiveProfileSlot(claim: Pick<ProfileClaim, "category" | "slot" | "statement" | "value">): string {
  if ((claim.category === "residence" || claim.category === "occupation") && isLegacyPrimarySlot(claim.slot)) {
    return singleFactSlot(claim.category, claim.value, claim.statement);
  }
  if (claim.category !== "household") return claim.slot;
  const m = claim.slot.match(/^household:(partner|child|parent|sibling|pet)$/);
  if (!m) return claim.slot;
  const relation = m[1] as HouseholdRelation;
  return `household:${relation}:${normalizeKey(householdFactKey(relation, claim.statement))}`;
}

function claimKeyOfDraft(d: Pick<ProfileClaimDraft, "category" | "slot" | "tense" | "change" | "value" | "statement">): string {
  return [d.category, d.slot, d.tense, d.change, normalizeKey(d.value ?? d.statement)].join("|");
}

/**
 * LLMが出した候補を、決定的に検証する。外れた候補だけを個別に破棄する（Memory自体には影響しない）。
 * サーバー（/api/capture）で検証し、クライアント（capture.ts）でも同じ関数で再検証する（冪等）。
 * 「安全に判定できない」候補は保存しない（fail-closed）。
 */
export function validateProfileCandidates(raw: unknown, ctx: ProfileValidationContext): ProfileValidationResult {
  const dropped: Partial<Record<ProfileDropReason, number>> = {};
  const drop = (reason: ProfileDropReason) => {
    dropped[reason] = (dropped[reason] ?? 0) + 1;
  };
  const list = Array.isArray(raw) ? raw : [];
  const result: ProfileClaimDraft[] = [];
  const seen = new Set<string>();
  const maxItems = ctx.maxItems ?? PROFILE_LIMITS.perMemoryItem;
  const scopeUnavailable = ctx.evidenceUserTurns !== undefined && !ctx.evidenceUserTurns.some((turn) => turn.role === "user");
  const userTurns = ctx.evidenceUserTurns !== undefined
    ? ctx.evidenceUserTurns.filter((turn) => turn.role === "user")
    : ctx.turns.filter((turn) => turn.role === "user");
  const aiTurns = ctx.turns.filter((turn) => turn.role !== "user");

  for (const item of list) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      drop("schema");
      continue;
    }
    const c = item as ProfileClaimCandidate;

    // 1. 列挙・型
    const category = asTrimmedString(c.category);
    if (!category || !(PROFILE_CATEGORIES_V1 as readonly string[]).includes(category)) {
      drop("category");
      continue;
    }
    const tense = c.tense;
    const change = c.change;
    if (!TENSES.includes(tense as ProfileTense) || !CHANGES.includes(change as ProfileChange) || c.stated !== "explicit") {
      drop("schema");
      continue;
    }
    let statement = asTrimmedString(c.statement);
    const quote = asTrimmedString(c.quote);
    if (statement === undefined || quote === undefined) {
      drop("schema");
      continue;
    }
    const rawStatement: string = statement;

    // 2. 長さ
    const value = asTrimmedString(c.value) || undefined;
    let key = asTrimmedString(c.key) || undefined;
    if (
      statement.length < PROFILE_LIMITS.statementMin ||
      statement.length > PROFILE_LIMITS.statementMax ||
      quote.length < PROFILE_LIMITS.quoteMin ||
      quote.length > PROFILE_LIMITS.quoteMax ||
      (value !== undefined && value.length > PROFILE_LIMITS.valueMax) ||
      (key !== undefined && key.length > PROFILE_LIMITS.keyMax)
    ) {
      drop("length");
      continue;
    }

    // 3. quoteが、ユーザーturnに逐語で含まれること（AI発言にしか無い引用は根拠にしない）
    const nq = normalizeText(quote);
    const matchedUserTurns = userTurns.filter((turn) => normalizeText(turn.content).includes(nq));
    const sourceTurn = matchedUserTurns[0];
    if (!sourceTurn) {
      drop(scopeUnavailable ? "evidence-scope" : aiTurns.some((turn) => normalizeText(turn.content).includes(nq)) ? "not-user" : "quote");
      continue;
    }

    // 4〜8. 機微情報・詳細住所・第三者・仮定/伝聞・相対的な時間語
    // 判定対象の分離：硬い機微情報は根拠を含む全体で見るが、文脈依存の語・住所・人格語・状態語は
    // 「保存される内容」（statement・value・key）だけを見る。根拠文に現れるだけの語では落とさない。
    const all = `${quote}\n${statement}\n${value ?? ""}\n${key ?? ""}`;
    const nAll = all.normalize("NFKC");
    const storedText = () => `${statement}\n${value ?? ""}\n${key ?? ""}`.normalize("NFKC");
    if (SENSITIVE_PATTERN.test(nAll)) {
      drop("sensitive");
      continue;
    }
    if (SENSITIVE_CONTEXT_PATTERN.test(storedText()) || (/介護/.test(storedText()) && !CARE_AGENTIVE.test(statement))) {
      drop("sensitive");
      continue;
    }
    if (ADDRESS_PATTERN.test(storedText())) {
      drop("address");
      continue;
    }
    if (THIRD_PARTY_PATTERN.test(nq)) {
      drop("third-party");
      continue;
    }
    if (HEDGE_PATTERN.test(nq)) {
      drop("hedge");
      continue;
    }
    // 意味的整合性（決定的チェック）：quoteが存在することと、statementが支持されることは別。
    // 主語の取り違え・関係性の誤認・願望のcurrent化・時制の不一致・複数事実の抱き合わせを落とす。
    const rawRelation = asTrimmedString(c.relation);
    if (
      ((category === "occupation" || category === "preference") && ATTR_THIRD_PARTY_SUBJECT.test(nq)) ||
      (category === "household" && rawRelation === "partner" && PARTNER_SUBJECT_MISMATCH.test(nq)) ||
      (tense === "current" && change === "none" && (category === "occupation" || category === "project" || category === "goal") && WISH_MARKER.test(nq)) ||
      (tense === "current" && PAST_ONLY_PREDICATE.test(nq) && !CURRENT_PREDICATE.test(nq)) ||
      // 複合の関係語（兄弟・姉妹・父母・祖父母等）は1つの関係を指す語なので、構成文字を別々の人物として数えない。
      new Set(BUNDLE_PERSON_CUES.filter((w) => rawStatement.normalize("NFKC").replace(/兄弟姉妹|兄弟|姉妹|兄妹|姉弟|父母|両親|祖父母/g, "").includes(w))).size >= 2
    ) {
      drop("semantic");
      continue;
    }
    // 相対的な時間語：言明の先頭・期限句の時間表現は取り除いて保存する（原文はquoteに残る）。
    // ただし目標の期限句は意味を持つため、goal では取り除かず言明に残す。
    if (RELATIVE_TIME_PATTERN.test(statement.normalize("NFKC"))) {
      if (category === "goal" && GOAL_DEADLINE_PATTERN.test(statement.normalize("NFKC"))) {
        // 期限を保持する（選択段の鮮度判定が期限から判断する）
      } else {
        const normalized = normalizeRelativeTimeStatement(statement);
        if (normalized === statement || normalized.length < 2 || RELATIVE_TIME_PATTERN.test(normalized.normalize("NFKC"))) {
          drop("relative-time");
          continue;
        }
        statement = normalized;
      }
    }
    if ((value && RELATIVE_TIME_PATTERN.test(value)) || (key && RELATIVE_TIME_PATTERN.test(key))) {
      drop("relative-time");
      continue;
    }
    if (PERSONALITY_WORDS.test(storedText())) {
      drop("unsafe");
      continue;
    }

    // 9. categoryごとの形（肯定的な手がかりを要求する。手がかりが無ければ保存しない）
    let relation: HouseholdRelation | undefined;
    const nStatement = statement.normalize("NFKC");
    if (category === "residence") {
      if (!value || !RESIDENCE_CUE.test(nStatement) || change === "ended") {
        drop("shape");
        continue;
      }
    } else if (category === "occupation") {
      if (!OCCUPATION_CUE.test(nStatement) || (!value && change !== "ended")) {
        drop("shape");
        continue;
      }
    } else if (category === "household") {
      const rel = asTrimmedString(c.relation);
      if (!rel || !HOUSEHOLD_RELATIONS.includes(rel as HouseholdRelation) || change === "ended") {
        drop("shape");
        continue;
      }
      relation = rel as HouseholdRelation;
      // 家族構成上の明示的な事実だけ（関係の状態・感情・価値観・否定の存在は含めない）
      if (!RELATION_CUES[relation].test(nStatement) || STATE_WORDS.test(storedText()) || NEGATIVE_EXISTENCE.test(nStatement)) {
        drop("shape");
        continue;
      }
    } else if (category === "preference") {
      if (!key || !PREFERENCE_CUE.test(nStatement) || STATE_WORDS.test(storedText().replace(/苦手|嫌い?/g, ""))) {
        drop("shape");
        continue;
      }
    } else {
      // project / goal
      if (!key || STATE_WORDS.test(storedText())) {
        drop("shape");
        continue;
      }
    }

    // tense・changeの整合（quoteの表現に手がかりがあること）
    if (change === "began" && !BEGAN_CUE.test(nq)) {
      drop("shape");
      continue;
    }
    if (change === "ended" && !ENDED_CUE.test(nq)) {
      drop("shape");
      continue;
    }
    if (tense === "former" && change === "none" && !FORMER_CUE.test(nq)) {
      drop("shape");
      continue;
    }
    if (tense === "planned" && (PLANNED_HESITATION.test(nq) || !PLANNED_FIRM.test(nq) || change !== "none")) {
      drop("shape");
      continue;
    }
    if (change === "began" && tense !== "current") {
      drop("shape");
      continue;
    }
    if (change === "ended" && tense !== "former") {
      drop("shape");
      continue;
    }

    // household は事実キーを言明から決定的に導出する（長男／次男等を分ける）。
    // household:other は key が無いと slot を作れないため、同じ導出で補う。
    if (category === "household" && relation) {
      key = householdFactKey(relation, statement, key);
    }

    // 10. slot（決定的に付与）
    const slot = buildSlot(category, key, relation, statement, value);
    if (!slot) {
      drop("shape");
      continue;
    }

    // 11. validFrom（固定語彙の解決、または会話に明示された絶対時間のみ）
    let validFrom: string | undefined;
    let validFromPrecision: EventTimePrecision | undefined;
    if (isValidEventTimeSource(c.validFromSource) && c.validFromSource !== "none") {
      // 固定語：sourceTurn（quoteを発言したuser turn）のMessage Timeから決定的に解決する。Capture実行日にはfallbackしない。
      // 解決できない（timestamp無効・欠落、同じquoteが異なる日に存在）場合は、validFromだけを持たない（claim自体は残す）。LLMの日付も使わない。
      const basisJstDate = profileQuoteBasisJstDate(matchedUserTurns);
      if (basisJstDate !== null) {
        const resolvedValidFrom = resolveEventTimeSource(basisJstDate, c.validFromSource);
        validFrom = resolvedValidFrom.value;
        validFromPrecision = resolvedValidFrom.precision;
      }
    } else if (
      typeof c.validFrom === "string" &&
      isValidEventTimePrecision(c.validFromPrecision) &&
      isValidEventTimeValue(c.validFrom, c.validFromPrecision)
    ) {
      validFrom = c.validFrom;
      validFromPrecision = c.validFromPrecision;
    }

    // 12. statedAt（quoteを含むユーザーturnのtimestamp。決定的）
    const statedAt = isValidIso(sourceTurn.timestamp) ? sourceTurn.timestamp : ctx.fallbackStatedAt;
    if (!statedAt || !isValidIso(statedAt)) {
      drop("shape");
      continue;
    }

    const correctionSignal = CORRECTION_MARKER.test(normalizeText(sourceTurn.content));
    const draft: ProfileClaimDraft = {
      category,
      slot,
      ...(key !== undefined ? { key } : {}),
      ...(relation !== undefined ? { relation } : {}),
      ...(value !== undefined ? { value } : {}),
      statement,
      tense: tense as ProfileTense,
      change: change as ProfileChange,
      stated: "explicit",
      quote,
      statedAt,
      ...(validFrom !== undefined ? { validFrom, validFromPrecision } : {}),
      ...(typeof c.confidence === "number" && c.confidence >= 0 && c.confidence <= 1 ? { confidence: c.confidence } : {}),
      ...(correctionSignal ? { correctionSignal: true } : {}),
    };

    // 13. 重複・件数
    const dk = claimKeyOfDraft(draft);
    if (seen.has(dk)) {
      drop("duplicate");
      continue;
    }
    if (result.length >= maxItems) {
      drop("cap");
      continue;
    }
    seen.add(dk);
    result.push(draft);
  }

  return { drafts: result, proposed: list.length, dropped };
}

/** サーバーがクライアントへ返す、検証済みの候補の形（クライアントが同じ関数で再検証できる）。 */
export function draftsToCandidates(drafts: ProfileClaimDraft[]): ProfileClaimCandidate[] {
  return drafts.map((d) => ({
    category: d.category,
    ...(d.key !== undefined ? { key: d.key } : {}),
    ...(d.relation !== undefined ? { relation: d.relation } : {}),
    ...(d.value !== undefined ? { value: d.value } : {}),
    statement: d.statement,
    tense: d.tense,
    change: d.change,
    stated: d.stated,
    quote: d.quote,
    ...(d.validFrom !== undefined ? { validFrom: d.validFrom, validFromPrecision: d.validFromPrecision } : {}),
    ...(d.confidence !== undefined ? { confidence: d.confidence } : {}),
  }));
}

/** 検証済みdraftから、保存するclaimを作る（id・sourceConversationId・recordedAt・origin・schemaVersionはTsumugiが付与する）。 */
export function draftsToClaims(
  drafts: ProfileClaimDraft[],
  meta: { conversationId: string; recordedAt: string; newId: () => string }
): ProfileClaim[] {
  return drafts.map((d) => ({
    id: meta.newId(),
    category: d.category,
    slot: d.slot,
    ...(d.value !== undefined ? { value: d.value } : {}),
    statement: d.statement,
    tense: d.tense,
    change: d.change,
    stated: "explicit" as const,
    quote: d.quote,
    statedAt: d.statedAt,
    sourceConversationId: meta.conversationId,
    ...(d.validFrom !== undefined ? { validFrom: d.validFrom, validFromPrecision: d.validFromPrecision } : {}),
    recordedAt: meta.recordedAt,
    ...(d.confidence !== undefined ? { confidence: d.confidence } : {}),
    ...(d.correctionSignal ? { correctionSignal: true } : {}),
    origin: "ai-extracted" as const,
    schemaVersion: 1 as const,
  }));
}

export function claimKey(c: ProfileClaim): string {
  return claimKeyOfDraft({ category: c.category, slot: c.slot, tense: c.tense, change: c.change, value: c.value, statement: c.statement });
}

// ---------------------------------------------------------------------------
// 保存済みclaimの読み込み（fail-soft）と、UPDATE時のmerge
// ---------------------------------------------------------------------------

const MAX_STORED_ON_READ = 24;

/** 保存済み（Markdown・IndexedDB）のclaimを検証して読み込む。壊れたclaimは、そのclaimだけ捨てる（例外を投げない）。 */
export function sanitizeStoredProfileClaims(raw: unknown): ProfileClaim[] {
  if (!Array.isArray(raw)) return [];
  const out: ProfileClaim[] = [];
  for (const item of raw) {
    if (out.length >= MAX_STORED_ON_READ) break;
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const c = item as Record<string, unknown>;
    if (
      typeof c.id !== "string" ||
      !c.id ||
      typeof c.category !== "string" ||
      typeof c.slot !== "string" ||
      !c.slot ||
      typeof c.statement !== "string" ||
      !c.statement ||
      !TENSES.includes(c.tense as ProfileTense) ||
      !CHANGES.includes(c.change as ProfileChange) ||
      c.stated !== "explicit" ||
      typeof c.quote !== "string" ||
      !isValidIso(c.statedAt) ||
      typeof c.sourceConversationId !== "string" ||
      !c.sourceConversationId ||
      !isValidIso(c.recordedAt)
    ) {
      continue;
    }
    const validFromOk =
      typeof c.validFrom === "string" && isValidEventTimePrecision(c.validFromPrecision) && isValidEventTimeValue(c.validFrom, c.validFromPrecision);
    out.push({
      id: c.id,
      category: c.category,
      slot: c.slot,
      ...(typeof c.value === "string" && c.value ? { value: c.value } : {}),
      statement: c.statement,
      tense: c.tense as ProfileTense,
      change: c.change as ProfileChange,
      stated: "explicit",
      quote: c.quote,
      statedAt: c.statedAt as string,
      sourceConversationId: c.sourceConversationId,
      ...(validFromOk ? { validFrom: c.validFrom as string, validFromPrecision: c.validFromPrecision as EventTimePrecision } : {}),
      recordedAt: c.recordedAt as string,
      ...(typeof c.confidence === "number" ? { confidence: c.confidence } : {}),
      ...(c.correctionSignal === true ? { correctionSignal: true } : {}),
      origin: "ai-extracted",
      schemaVersion: 1,
    });
  }
  return out;
}

/**
 * Capture UPDATE時のmerge。追加のみ：既存のclaimは編集も削除もしない。
 * 同じclaimKeyかつ同じ会話のclaimは追加しない。同じclaimKeyでも別会話のものは別の根拠として残す
 * （同一claimKeyは3件まで、1 Memoryは12件まで）。
 */
export function mergeProfileClaims(existing: ProfileClaim[] | undefined, incoming: ProfileClaim[]): ProfileClaim[] {
  const merged: ProfileClaim[] = [...(existing ?? [])];
  for (const claim of incoming) {
    if (merged.length >= PROFILE_LIMITS.perMemoryStored) break;
    const key = claimKey(claim);
    const same = merged.filter((m) => claimKey(m) === key);
    if (same.some((m) => m.sourceConversationId === claim.sourceConversationId)) continue;
    if (same.length >= PROFILE_LIMITS.perClaimKeyStored) continue;
    merged.push(claim);
  }
  return merged;
}

// ---------------------------------------------------------------------------
// ビュー（派生。保存しない）
// ---------------------------------------------------------------------------

export type ProfileStatus = "current" | "planned" | "former" | "superseded";

export interface ProfileEvidence {
  claimId: string;
  memoryId: string;
  conversationId: string;
  statedAt: string;
  quote: string;
}

export interface ProfileFact {
  slot: string;
  category: ProfileCategory;
  value?: string;
  statement: string;
  status: ProfileStatus;
  /** 互換のための項目。事実ごとに現在値を決める形では係争中は作らない（常に false）。 */
  contested: boolean;
  /** 互換のための項目。未昇格の束ねは作らない（常に 0）。 */
  pendingCount: number;
  /**
   * 住まい・職業の現在値の事実にだけ付く：この時点で同カテゴリで置換済みになっている
   * 事実の slot 一覧（無ければ空配列）。現在値を反映しないことにする際、意思記録へ
   * この一覧を残すことで、置換済みの旧値だけを復活させず、並んで現在値だった別の事実は
   * そのまま残せる（カテゴリ全体を終わらせる形にしない）。
   */
  supersededSlots?: string[];
  evidence: ProfileEvidence[];
  distinctConversations: number;
  firstStatedAt: string;
  lastStatedAt: string;
  hasExplicitChange: boolean;
  validFrom?: string;
  validFromPrecision?: EventTimePrecision;
  supersededByClaimId?: string;
}

interface Entry {
  claim: ProfileClaim;
  memoryId: string;
}

interface Holder {
  entries: Entry[];
  rep: Entry;
  status: ProfileStatus;
  supersededByClaimId?: string;
}

function newHolder(entry: Entry, status: ProfileStatus): Holder {
  return { entries: [entry], rep: entry, status };
}

function addEvidence(holder: Holder, entry: Entry) {
  holder.entries.push(entry);
  holder.rep = entry;
}

/** 終了（ended）の言明を根拠に加える。表示用の代表（statement・value）は、終了した事実そのものの言明のまま変えない。 */
function addEndingEvidence(holder: Holder, entry: Entry) {
  holder.entries.push(entry);
}

function toJstDate(iso: string): string {
  const ms = Date.parse(iso);
  const jst = new Date(ms + 9 * 60 * 60 * 1000);
  return jst.toISOString().slice(0, 10);
}

/** 新しいclaimの実効日（validFromがあればそれ、無ければstatedAt）が、基準時刻以降か（精度を考慮）。 */
function isEffectiveNotBefore(claim: ProfileClaim, referenceIso: string): boolean {
  if (claim.validFrom && claim.validFromPrecision) {
    const ref = toJstDate(referenceIso);
    const len = claim.validFromPrecision === "year" ? 4 : claim.validFromPrecision === "month" ? 7 : 10;
    return claim.validFrom >= ref.slice(0, len);
  }
  return Date.parse(claim.statedAt) >= Date.parse(referenceIso);
}

function lastStatedAtOf(holder: Holder): string {
  return holder.entries.reduce((max, e) => (Date.parse(e.claim.statedAt) > Date.parse(max) ? e.claim.statedAt : max), holder.entries[0].claim.statedAt);
}

function factOf(slot: string, category: ProfileCategory, holder: Holder, supersededSlots?: string[]): ProfileFact {
  const claims = holder.entries.map((e) => e.claim);
  const rep = holder.rep.claim;
  const times = claims.map((c) => Date.parse(c.statedAt));
  return {
    slot,
    category,
    ...(rep.value !== undefined ? { value: rep.value } : {}),
    statement: rep.statement,
    status: holder.status,
    contested: false,
    pendingCount: 0,
    ...(supersededSlots !== undefined ? { supersededSlots } : {}),
    evidence: holder.entries.map((e) => ({
      claimId: e.claim.id,
      memoryId: e.memoryId,
      conversationId: e.claim.sourceConversationId,
      statedAt: e.claim.statedAt,
      quote: e.claim.quote,
    })),
    distinctConversations: new Set(claims.map((c) => c.sourceConversationId)).size,
    firstStatedAt: new Date(Math.min(...times)).toISOString(),
    lastStatedAt: new Date(Math.max(...times)).toISOString(),
    hasExplicitChange: claims.some((c) => c.change === "began"),
    ...(rep.validFrom !== undefined ? { validFrom: rep.validFrom, validFromPrecision: rep.validFromPrecision } : {}),
    ...(holder.supersededByClaimId !== undefined ? { supersededByClaimId: holder.supersededByClaimId } : {}),
  };
}

/**
 * 現在値だった住まい・職業の事実が、本人の操作（反映しない。既存記録では撤回）で終わった履歴。
 * 意思記録から導出して渡す（profileWill の categoryCurrentEndings）。
 * - slot：終わらせた事実そのもの
 * - supersededSlots：操作時点で置換済みだった事実の一覧。claim の除去・遮断で
 *   置換の根拠が消えても、この一覧の事実は現在値へ戻らない。並んで現在値だった
 *   別の事実は一覧に入らないため、そのまま現在値で残る。
 * - supersededSlots が無い旧形式の履歴は、カテゴリ全体の現在値を終わらせる
 *   従来の意味で読む（意味を狭めて旧値を復活させない）。
 * 終了時点より後に改めて述べられた言明は、新しい現在値として扱う。
 */
export interface CategoryCurrentEnding {
  category: string;
  slot?: string;
  endedAt: string;
  supersededSlots?: readonly string[];
}

export interface ComputeProfileFactsOptions {
  categoryCurrentEndings?: readonly CategoryCurrentEnding[];
}

/** 事実1つ分の状態。現在値・予定・履歴はこの事実の中でだけ決まる。 */
interface FactState {
  slot: string;
  category: ProfileCategory;
  current: Holder | null;
  planned: Holder | null;
  history: Holder[];
}

/**
 * 全Memoryのclaimから、ProfileFactを計算する（保存しない派生ビュー）。
 *
 * 現在値の決め方（2026-12-23 作り直し）：事実（slot）ごとに状態を持ち、言明を
 * statedAt 順にその事実へ適用するだけにする。別の事実の言明は、その事実の
 * 現在値を奪わない（住まい・職業も複数並んで現在値でよい）。例外は住まい・
 * 職業の「変化の完了」（change: began）と本人の明示的な訂正で、その言明は
 * 同カテゴリの他の現在値を置換済みにする（転居・転職の言明）。係争中・
 * 未昇格（pending）のような、言明の組み合わせで現在値を保留する形は持たない。
 * 履歴（former / superseded）は根拠として残るが、現在値の計算には使わない。
 * v1のcategory以外は無視する。
 */
export function computeProfileFacts(memories: MemoryObject[], options?: ComputeProfileFactsOptions): ProfileFact[] {
  const rawEntries: Entry[] = [];
  for (const memory of memories) {
    if (!memory.profileClaims || memory.profileClaims.length === 0) continue;
    for (const claim of sanitizeStoredProfileClaims(memory.profileClaims)) {
      if (!(PROFILE_CATEGORIES_V1 as readonly string[]).includes(claim.category)) continue;
      // 旧形式の固定 slot は言明から事実ごとの実効 slot に読み替える（保存データは書き換えない）
      const slot = effectiveProfileSlot(claim);
      rawEntries.push({ claim: slot === claim.slot ? claim : { ...claim, slot }, memoryId: memory.id });
    }
  }
  rawEntries.sort((a, b) => Date.parse(a.claim.statedAt) - Date.parse(b.claim.statedAt) || (a.claim.id < b.claim.id ? -1 : a.claim.id > b.claim.id ? 1 : 0));

  // 多値categoryの表記ゆれは、slotのキー部分の類似度で同じ事実にまとめる（グループ化は共有部品を使う）。
  // 住まい・職業・家族構成は事実ごとの slot が識別子で、類似度では広げない。
  const canonicalBySlot = assignCanonicalSlots(rawEntries.map((e) => ({ slot: e.claim.slot, category: e.claim.category })));
  const entries = rawEntries.map((e) => {
    const slot = canonicalBySlot.get(e.claim.slot) ?? e.claim.slot;
    return slot === e.claim.slot ? e : { claim: { ...e.claim, slot }, memoryId: e.memoryId };
  });

  const states = new Map<string, FactState>();
  const stateOf = (slot: string, category: ProfileCategory): FactState => {
    let state = states.get(slot);
    if (!state) {
      state = { slot, category, current: null, planned: null, history: [] };
      states.set(slot, state);
    }
    return state;
  };
  const moveCurrentToHistory = (state: FactState, status: ProfileStatus, supersededByClaimId?: string): Holder | null => {
    if (!state.current) return null;
    const holder = state.current;
    holder.status = status;
    if (supersededByClaimId !== undefined) holder.supersededByClaimId = supersededByClaimId;
    state.history.push(holder);
    state.current = null;
    return holder;
  };

  const applyEnding = (ending: CategoryCurrentEnding) => {
    const endedMs = Date.parse(ending.endedAt);
    if (!Number.isFinite(endedMs)) return;
    const targets =
      ending.supersededSlots !== undefined
        ? [...(ending.slot ? [ending.slot] : []), ...ending.supersededSlots]
            .map((slot) => states.get(slot))
            .filter((s): s is FactState => s !== undefined)
        : [...states.values()].filter((s) => s.category === ending.category);
    for (const state of targets) {
      if (state.current && Date.parse(lastStatedAtOf(state.current)) <= endedMs) {
        moveCurrentToHistory(state, "superseded");
      }
    }
  };
  const endings = [...(options?.categoryCurrentEndings ?? [])]
    .filter((e) => TRANSITION_CATEGORIES.includes(e.category) && Number.isFinite(Date.parse(e.endedAt)))
    .sort((a, b) => Date.parse(a.endedAt) - Date.parse(b.endedAt));
  let endingIndex = 0;

  for (const entry of entries) {
    const c = entry.claim;
    while (endingIndex < endings.length && Date.parse(endings[endingIndex].endedAt) < Date.parse(c.statedAt)) {
      applyEnding(endings[endingIndex++]);
    }
    const state = stateOf(c.slot, c.category);

    if (c.tense === "planned") {
      if (state.planned) addEvidence(state.planned, entry);
      else state.planned = newHolder(entry, "planned");
      continue;
    }

    if (c.tense === "current") {
      if (state.current) addEvidence(state.current, entry);
      else state.current = newHolder(entry, "current");
      state.planned = null; // 予定が実現した（同じ事実の予定は現在値に置き換わる）
      // 転居・転職（変化の完了）や本人の明示的な訂正は、同カテゴリの他の現在値を置換する。
      // 実効日が他の現在値の最新の根拠より前の言明は、その現在値を置換しない
      // （置換の後に改めて述べられた現在値を、古い変化の言明で消さない）。
      if (TRANSITION_CATEGORIES.includes(c.category) && (c.change === "began" || c.correctionSignal === true)) {
        for (const other of states.values()) {
          if (other === state || other.category !== c.category || !other.current) continue;
          if (isEffectiveNotBefore(c, lastStatedAtOf(other.current))) {
            moveCurrentToHistory(other, "superseded", c.id);
          }
        }
      }
      continue;
    }

    // former（過去の言明・終了の言明）：その事実だけを過去にする
    if (c.change === "ended" && c.value === undefined && c.category === "occupation") {
      // 値の無い職業の終了（「仕事を辞めた」）は、事実を特定できないため
      // 現在値の職業すべてを終わらせる（事実を特定できない終了はカテゴリ全体に届く）。
      let endedAny = false;
      for (const other of states.values()) {
        if (other.category !== "occupation" || !other.current) continue;
        const holder = moveCurrentToHistory(other, "former");
        if (holder) addEndingEvidence(holder, entry);
        endedAny = true;
      }
      if (!endedAny && !state.current && !state.planned) {
        const last = state.history[state.history.length - 1];
        if (last?.status === "former") addEndingEvidence(last, entry);
        else state.history.push(newHolder(entry, "former"));
      }
      continue;
    }
    if (state.current) {
      const holder = moveCurrentToHistory(state, "former")!;
      if (c.change === "ended") addEndingEvidence(holder, entry);
      else addEvidence(holder, entry);
    } else if (state.planned && c.change === "ended") {
      const holder = state.planned;
      holder.status = "former";
      addEndingEvidence(holder, entry);
      state.history.push(holder);
      state.planned = null;
    } else {
      const last = state.history[state.history.length - 1];
      if (last?.status === "former") {
        if (c.change === "ended") addEndingEvidence(last, entry);
        else addEvidence(last, entry);
      } else {
        state.history.push(newHolder(entry, "former"));
      }
    }
  }
  while (endingIndex < endings.length) applyEnding(endings[endingIndex++]);

  // 現在値の住まい・職業には、操作時点で置換済みの事実の一覧を持たせる
  // （反映しない意思記録へ残し、置換済みの旧値だけを復活させないため）。
  // 過去に置換された履歴があっても、再び述べられて現在値に戻っている事実は
  // 一覧に含めない（含めると、別の現在値を反映しなくしただけで巻き込まれる）。
  const supersededByCategory = new Map<string, string[]>();
  for (const state of states.values()) {
    if (!TRANSITION_CATEGORIES.includes(state.category)) continue;
    if (state.current) continue;
    if (!state.history.some((h) => h.status === "superseded")) continue;
    const list = supersededByCategory.get(state.category) ?? [];
    list.push(state.slot);
    supersededByCategory.set(state.category, list);
  }

  const facts: ProfileFact[] = [];
  for (const state of states.values()) {
    if (state.current) {
      const supersededSlots = TRANSITION_CATEGORIES.includes(state.category)
        ? (supersededByCategory.get(state.category) ?? []).filter((slot) => slot !== state.slot)
        : undefined;
      facts.push(factOf(state.slot, state.category, state.current, supersededSlots));
    }
    if (state.planned) facts.push(factOf(state.slot, state.category, state.planned));
    for (const holder of state.history) facts.push(factOf(state.slot, state.category, holder));
  }
  return facts;
}

// ---------------------------------------------------------------------------
// Context Assembly（core / relevant）
// ---------------------------------------------------------------------------

export interface ProfileContextItem {
  text: string;
  category: string;
  kind: "current" | "planned";
}

export interface ProfileContext {
  core: ProfileContextItem[];
  relevant: ProfileContextItem[];
}

const TRIGGERS: { pattern: RegExp; categories: string[] }[] = [
  { pattern: /妻|夫|配偶者|パートナー|恋人|彼氏|彼女|結婚|子ども|子供|息子|娘|長男|次男|三男|長女|次女|三女|長子|末っ子|赤ちゃん|乳児|幼児|保育園|幼稚園|育児|子育て|家族|両親|父|母|兄|弟|姉|妹|ペット|犬|猫|実家|恋愛|デート|夫婦|家庭/, categories: ["household"] },
  { pattern: /仕事|職場|会社|上司|部下|同僚|転職|キャリア|残業|出勤|会議|業務|就職|退職|昇進|クライアント|取引先|独立|副業|プロジェクト|事業/, categories: ["occupation", "project", "goal"] },
  { pattern: /旅行|旅|出張|天気|引っ越|近所|通勤|通学|地元|観光|ホテル|電車|駅|地域|家賃|ドライブ|生活/, categories: ["residence", "household"] },
  { pattern: /食事|ご飯|ランチ|ディナー|買い物|買う|おすすめ|プレゼント|趣味|飲み物|コーヒー|お茶|レストラン|カフェ|服|好み|映画|音楽/, categories: ["preference"] },
  // 車選び・大きな買い物の相談では、好み・候補（preference）と検討中の目標（goal/project）を届ける。
  // 「家族で使う車」だけでは household しか発火せず、本命候補や好き嫌いが前提として届かなかった
  // （2026-12-23 実機サンプル：エルグランドは出たが本命アウトランダーが出なかった）。
  { pattern: /車|クルマ|自動車|買い替え|乗り換え|試乗|ディーラー|中古車|新車|PHEV|プラグイン|充電|電源ポート|本命|候補|検討中/, categories: ["preference", "goal", "project"] },
  { pattern: /目標|将来|やりたい|夢|計画|始めたい|いつか|勉強|資格|作りたい/, categories: ["goal", "project"] },
];


/**
 * 話題語の言い換え。発言の語と前提の言明の語が違っても同じ話題として扱う
 * （例：発言「プラグイン」→言明「PHEVのアウトランダーが本命候補」）。
 * 車選びで、候補記録が語彙の違いだけで落ちた実機サンプル（2026-12-24）への対処。
 */
const TOPIC_SYNONYMS: Record<string, string[]> = {
  "プラグイン": ["PHEV", "プラグインハイブリッド"],
  "PHEV": ["プラグイン", "プラグインハイブリッド"],
  "充電": ["PHEV", "EV", "電気自動車", "プラグイン"],
  "電源ポート": ["PHEV", "EV", "充電", "プラグイン"],
  "候補": ["本命", "検討"],
  "本命": ["候補"],
  "検討中": ["候補", "検討"],
};

/** 話題を明確に切り替える言い回し。最新発言にあれば、それ以前の発言の話題は引き継がない。 */
const TOPIC_SWITCH = /ところで|話は変わる|話変わる|それはそうと|全然関係ない|関係ないけど|別の話|違う話/;

/**
 * relevant のスコア計算（selectProfileContext と explainProfileSelection で共有し、二重実装のずれを防ぐ）。
 * - trigger：カテゴリ単位の発火（従来どおり +2）。ただし同じカテゴリの全事実が同点になるため、
 *   話題語そのもの（言い換え含む）が言明・slot・value に含まれる事実へ topicHit +2 を足し、
 *   無関係な好み（最近・複数会話で加点）が本命候補を枠から押し出さないようにする。
 * - 話題は直近6発言まで引き継ぐ（「車を検討中」→数ターン後の「プラグイン」でも候補が届く）。
 *   最新発言が話題転換なら引き継がない。
 */
function scoreRelevantFacts(
  eligible: ProfileFact[],
  texts: string[],
  nowMs: number
): { f: ProfileFact; trigger: boolean; lex: number; score: number }[] {
  // 話題転換より古い発言は捨てた話題。転換の次のターンで復活させない（Codex P2, PR #167）。
  // texts は新しい順。直近の転換発言までは残し（転換先の話題）、それより古い発言は切る。
  const switchAt = texts.findIndex((t) => TOPIC_SWITCH.test(t));
  const window = (switchAt >= 0 ? texts.slice(0, switchAt + 1) : texts).slice(0, 6);
  const triggered = new Set<string>();
  const matchedWordsByCategory = new Map<string, Set<string>>();
  for (const t of window) {
    for (const trig of TRIGGERS) {
      if (!trig.pattern.test(t)) continue;
      trig.categories.forEach((c) => triggered.add(c));
      for (const word of trig.pattern.source.split("|")) {
        if (!t.includes(word)) continue;
        for (const c of trig.categories) {
          const set = matchedWordsByCategory.get(c) ?? new Set<string>();
          set.add(word);
          (TOPIC_SYNONYMS[word] ?? []).forEach((syn) => set.add(syn));
          matchedWordsByCategory.set(c, set);
        }
      }
    }
  }
  return eligible.map((f) => {
    const factText = normalizeKey(`${f.statement}${f.value ?? ""}${slotKeyPart(f.slot)}`);
    let lex = 0;
    window.forEach((t, i) => {
      const weight = i === 0 ? 1 : i <= 2 ? 0.5 : 0.25;
      lex = Math.max(lex, fractionInText(factText, normalizeKey(t)) * weight);
    });
    const trigger = triggered.has(f.category);
    const matched = matchedWordsByCategory.get(f.category);
    const topicHit = matched ? [...matched].some((word) => factText.includes(normalizeKey(word))) : false;
    const recency = nowMs - Date.parse(f.lastStatedAt) < 60 * 86400000 ? 0.5 : 0;
    const score = (trigger ? 2 : 0) + (topicHit ? 2 : 0) + lex * 3 + Math.min(f.distinctConversations, 2) * 0.5 + recency - (f.status === "planned" ? 0.5 : 0);
    return { f, trigger, lex, score };
  });
}

/** 今回の発言が、その項目自体の「変化の完了」を述べている場合（単に話題にしているだけ・予定の話は含めない）。 */
const CHANGE_MARKERS: Record<string, RegExp> = {
  residence: /(?:引っ越し|移住し|転居し)(?:た|ました|てき)|引っ越して(?:きた|いる)|越した/,
  occupation: /(?:転職|退職|入社|独立|起業|異動)し(?:た|ました)|辞めた|辞めました/,
};

const RELATION_ORDER: Record<string, number> = { partner: 0, child: 1, parent: 2, sibling: 3, pet: 4 };
function relationOrderOf(slot: string): number {
  return RELATION_ORDER[slot.split(":")[1] ?? ""] ?? 9;
}

function fractionInText(fact: string, text: string): number {
  const fb = bigrams(fact);
  if (fb.size === 0) return 0;
  const tb = bigrams(text);
  let hit = 0;
  for (const g of fb) if (tb.has(g)) hit++;
  return hit / fb.size;
}

const RELATIVE_WORD_FOR_PLANNED = /今日|明日|明後日|今月|来月|再来月|今週|来週|今年|来年|今度|そのうち|近々/;

/**
 * 目標の期限句から、鮮度の判断基準日（JSTのYYYY-MM-DD）を決定的に見積もる。見積もれなければ null。
 * 期限のある目標を一律の日数で切らないためのもので、固定語彙だけで判断する（eventTimeResolverと同じ考え方）。
 */
function planDeadlineHorizon(fact: ProfileFact): string | null {
  const s = fact.statement.normalize("NFKC");
  const anchorMs = Date.parse(fact.lastStatedAt);
  if (!Number.isFinite(anchorMs)) return null;
  const jst = new Date(anchorMs + 9 * 3600000);
  const y = jst.getUTCFullYear();
  const m = jst.getUTCMonth(); // 0-based
  const pad = (n: number) => String(n).padStart(2, "0");
  const endOfMonth = (yy: number, mm: number) => `${yy}-${pad(mm + 1)}-${pad(new Date(Date.UTC(yy, mm + 1, 0)).getUTCDate())}`;
  // 明示された月（来年3月までに 等）は、季節や年の汎用規則より先に解決する。汎用の「来年」に
  // 落とすと12月扱いになり、誤った注記が付くだけでなく、実際の期限を過ぎても配送され続ける。
  const explicitMonth = (re: RegExp, yearOffset: number): string | null => {
    const mm = s.match(re);
    if (!mm) return null;
    const month = Number(mm[1]);
    if (!Number.isInteger(month) || month < 1 || month > 12) return null;
    return endOfMonth(y + yearOffset, month - 1);
  };
  // 「再来年」を含む表現は、「来年」の部分一致より先に解決する（再来年3月・再来年の春など）。
  const explicit = explicitMonth(/再来年(?:の)?(\d{1,2})月/, 2) ?? explicitMonth(/(?<!再)来年(?:の)?(\d{1,2})月/, 1) ?? explicitMonth(/今年(?:の)?(\d{1,2})月/, 0);
  if (explicit) return explicit;
  if (/今年中|年内/.test(s)) return `${y}-12-31`;
  if (/再来年の春/.test(s)) return `${y + 2}-05-31`;
  if (/再来年の夏/.test(s)) return `${y + 2}-08-31`;
  if (/再来年の秋/.test(s)) return `${y + 2}-11-30`;
  if (/再来年の冬/.test(s)) return endOfMonth(y + 3, 1);
  if (/再来年/.test(s)) return `${y + 2}-12-31`;
  if (/(?<!再)来年の春/.test(s)) return `${y + 1}-05-31`;
  if (/(?<!再)来年の夏/.test(s)) return `${y + 1}-08-31`;
  if (/(?<!再)来年の秋/.test(s)) return `${y + 1}-11-30`;
  if (/(?<!再)来年の冬/.test(s)) return endOfMonth(y + 2, 1);
  if (/(?<!再)来年/.test(s)) return `${y + 1}-12-31`;
  if (/再来月/.test(s)) return endOfMonth(y + Math.floor((m + 2) / 12), (m + 2) % 12);
  if (/来月/.test(s)) return endOfMonth(y + Math.floor((m + 1) / 12), (m + 1) % 12);
  if (/今月中|今月/.test(s)) return endOfMonth(y, m);
  if (/半年以内/.test(s)) return endOfMonth(y + Math.floor((m + 6) / 12), (m + 6) % 12);
  if (/(一年|1年)以内/.test(s)) return `${y + 1}-${pad(m + 1)}-${pad(jst.getUTCDate())}`;
  return null;
}

function isStalePlan(fact: ProfileFact, nowMs: number): boolean {
  if (fact.validFrom && fact.validFromPrecision) {
    const today = toJstDate(new Date(nowMs).toISOString());
    const len = fact.validFromPrecision === "year" ? 4 : fact.validFromPrecision === "month" ? 7 : 10;
    return fact.validFrom < today.slice(0, len);
  }
  // 期限のある目標は、期限から鮮度を判断する（一律90日で期限前に消さない）
  if (fact.category === "goal") {
    const horizon = planDeadlineHorizon(fact);
    if (horizon !== null) return toJstDate(new Date(nowMs).toISOString()) > horizon;
  }
  return nowMs - Date.parse(fact.lastStatedAt) > PROFILE_CONTEXT_LIMITS.plannedStaleDays * 86400000;
}

function itemOf(fact: ProfileFact): ProfileContextItem {
  if (fact.status !== "planned") return { text: fact.statement, category: fact.category, kind: "current" };
  // 期限句は言明に残るが、相対表現のまま渡すと、言明した時点とずれた時期に配送されたときに
  // 生成側が現在の日付から誤って読み直す（例：2026年11月の「来年の春」が2027年3月には2028年の春に読める）。
  // 鮮度判定と同じ見積もりで絶対的な年月を添えて、基準時点を固定する。
  const horizon = planDeadlineHorizon(fact);
  const anchor = horizon ? `（期限の目安：${horizon.slice(0, 4)}年${Number(horizon.slice(5, 7))}月）` : "";
  return { text: `予定：${fact.statement}${anchor}`, category: fact.category, kind: "planned" };
}

/** core昇格の対象になる、名前のある関係のhousehold事実（存在の明示だけでも常時前提にする）。事実ごとに slot が分かれるため relation 部分で判定する。 */
function isNamedHouseholdSlot(slot: string): boolean {
  const m = slot.match(/^household:(partner|child|parent|sibling|pet)(?::|$)/);
  return m !== null;
}

/**
 * 今回の会話へ渡すProfileを選ぶ。coreは、名前のある関係の家族構成（存在の明示で足りる）と、
 * 十分な根拠がある家族構成・職業だけ（最大3件・120字。条件を満たさなければ0件）。
 * relevantは、今回の話題に関連するものだけ（最大4件・200字）。合計は最大6件・320字。
 * `userTexts[0]`は今回のユーザー発言、以降は直近のユーザー発言（重みを下げて使う）。
 */
export function selectProfileContext(facts: ProfileFact[], input: { userTexts: string[]; nowMs?: number }): ProfileContext {
  const L = PROFILE_CONTEXT_LIMITS;
  const nowMs = input.nowMs ?? Date.now();
  const texts = input.userTexts.map((t) => t.normalize("NFKC")).filter((t) => t.length > 0);
  const current = texts[0] ?? "";

  // 今回の発言が、その項目自体の変更を述べている場合は、そのcategoryのProfileは今回だけ注入しない（矛盾を避ける）
  const suppressed = new Set(Object.entries(CHANGE_MARKERS).filter(([, re]) => re.test(current)).map(([category]) => category));

  const eligible = facts.filter((f) => {
    if (suppressed.has(f.category)) return false;
    if (f.status === "current") return !f.contested;
    if (f.status === "planned") {
      // 期限句を持つ言明は、相対語があること自体では落とさない（期限は保持される前提）
      return !isStalePlan(f, nowMs) && (GOAL_DEADLINE_PATTERN.test(f.statement.normalize("NFKC")) || !RELATIVE_WORD_FOR_PLANNED.test(f.statement.normalize("NFKC")));
    }
    return false; // former / superseded は注入しない
  });

  // core：名前のある関係の家族構成は、逐語で検証された存在の明示だけでも昇格させる（1回しか言われていない配偶者を落とさない）。
  // それ以外は、十分な根拠（2会話以上、または明示的な変化）を満たす家族構成・職業だけ。条件を満たさなければ0件。
  const coreCandidates = eligible
    .filter((f) => f.status === "current" && (f.category === "household" || f.category === "occupation") && (f.distinctConversations >= 2 || f.hasExplicitChange || (f.category === "household" && isNamedHouseholdSlot(f.slot))))
    .sort((a, b) => {
      const rank = (f: ProfileFact) => (f.category === "household" ? 0 : 1) * 10 + relationOrderOf(f.slot);
      return rank(a) - rank(b) || Date.parse(b.lastStatedAt) - Date.parse(a.lastStatedAt);
    });
  const core: ProfileContextItem[] = [];
  const coreSlots = new Set<string>();
  let coreChars = 0;
  for (const f of coreCandidates) {
    if (core.length >= L.coreMaxItems) break;
    const item = itemOf(f);
    if (coreChars + item.text.length > L.coreMaxChars) continue;
    core.push(item);
    coreSlots.add(f.slot);
    coreChars += item.text.length;
  }

  // relevant：今回の話題に関連するものだけ
  const scored = scoreRelevantFacts(eligible, texts, nowMs)
    .filter((s) => !coreSlots.has(s.f.slot))
    .filter((s) => s.trigger || s.lex >= 0.34)
    .sort((a, b) => b.score - a.score || Date.parse(b.f.lastStatedAt) - Date.parse(a.f.lastStatedAt));

  const relevant: ProfileContextItem[] = [];
  const maxRelevantItems = Math.min(L.relevantMaxItems, L.totalMaxItems - core.length);
  const maxRelevantChars = Math.min(L.relevantMaxChars, L.totalMaxChars - coreChars);
  let relevantChars = 0;
  const usedSlots = new Set<string>();
  for (const s of scored) {
    if (relevant.length >= maxRelevantItems) break;
    if (usedSlots.has(`${s.f.slot}:${s.f.status}`)) continue;
    const item = itemOf(s.f);
    if (relevantChars + item.text.length > maxRelevantChars) continue;
    relevant.push(item);
    usedSlots.add(`${s.f.slot}:${s.f.status}`);
    relevantChars += item.text.length;
  }
  return { core, relevant };
}

/** 選択で落ちた理由（デバッグ専用の説明にだけ使う。選択そのものの判定には使わない）。 */
export type ProfileSelectionDropReason =
  | "change-suppressed"
  | "contested"
  | "status-ineligible"
  | "stale-plan"
  | "planned-relative"
  | "no-match"
  | "cap-overflow";

/**
 * 事実ごとの選択の説明（デバッグ専用）。本文（statement・quote）は含めない：
 * slot・カテゴリ・状態・判定・理由・実測値だけを返す（個人情報の複製を増やさないため）。
 */
export interface ProfileFactExplanation {
  slot: string;
  category: ProfileCategory;
  status: ProfileStatus;
  /** 実際に配送された経路（selectProfileContext の結果と一致する）。落ちた場合は null */
  delivered: "core" | "relevant" | null;
  /** 落ちた理由（delivered が null のときだけ付く） */
  dropReason?: ProfileSelectionDropReason;
  /** core 候補の条件（カテゴリと根拠）を満たしていたか */
  coreCandidate: boolean;
  /** relevant のトリガー語が、この事実のカテゴリに一致したか */
  trigger: boolean;
  /** relevant の語彙一致率の実測値（0〜1。selectProfileContext と同じ計算） */
  lex: number;
}

/**
 * selectProfileContext と同じ入力から、事実ごとに「届いたか／なぜ落ちたか」を返す純粋関数（デバッグ専用）。
 * 選択関数そのものは変更せず、同じ部品（TRIGGERS・fractionInText・isStalePlan・itemOf・上限）を使って
 * 同じ手順をなぞる。選択結果とは一切連動しない（通常時の計算・配送・保存には影響しない）。
 * 呼び出しは診断（?debugLog=1）のときだけに限ること。
 */
export function explainProfileSelection(facts: ProfileFact[], input: { userTexts: string[]; nowMs?: number }): ProfileFactExplanation[] {
  const L = PROFILE_CONTEXT_LIMITS;
  const nowMs = input.nowMs ?? Date.now();
  const texts = input.userTexts.map((t) => t.normalize("NFKC")).filter((t) => t.length > 0);
  const current = texts[0] ?? "";

  // selectProfileContext と同じ：今回の発言が項目自体の変更を述べている category は注入しない
  const suppressed = new Set(Object.entries(CHANGE_MARKERS).filter(([, re]) => re.test(current)).map(([category]) => category));

  // 適格性の判定（selectProfileContext の eligible フィルタと同じ条件を、理由つきでなぞる）
  const ineligible = new Map<ProfileFact, ProfileSelectionDropReason>();
  for (const f of facts) {
    if (suppressed.has(f.category)) {
      ineligible.set(f, "change-suppressed");
    } else if (f.status === "current") {
      if (f.contested) ineligible.set(f, "contested");
    } else if (f.status === "planned") {
      if (isStalePlan(f, nowMs)) ineligible.set(f, "stale-plan");
      else if (!GOAL_DEADLINE_PATTERN.test(f.statement.normalize("NFKC")) && RELATIVE_WORD_FOR_PLANNED.test(f.statement.normalize("NFKC"))) ineligible.set(f, "planned-relative");
    } else {
      ineligible.set(f, "status-ineligible");
    }
  }
  const eligible = facts.filter((f) => !ineligible.has(f));

  const isCoreCandidate = (f: ProfileFact) =>
    f.status === "current" && (f.category === "household" || f.category === "occupation") && (f.distinctConversations >= 2 || f.hasExplicitChange || (f.category === "household" && isNamedHouseholdSlot(f.slot)));

  // core（selectProfileContext と同じ並び・上限）
  const coreCandidates = eligible
    .filter(isCoreCandidate)
    .sort((a, b) => {
      const rank = (f: ProfileFact) => (f.category === "household" ? 0 : 1) * 10 + relationOrderOf(f.slot);
      return rank(a) - rank(b) || Date.parse(b.lastStatedAt) - Date.parse(a.lastStatedAt);
    });
  const deliveredCore = new Set<ProfileFact>();
  // core 候補だったが core の上限（件数・文字数）で落ちた事実。relevant でも届かなかった場合、
  // 配送を妨げたのは上限であり「話題に合わなかった」ではないため、理由の帰属に使う。
  const coreCapRejected = new Set<ProfileFact>();
  const coreSlots = new Set<string>();
  let coreCount = 0;
  let coreChars = 0;
  for (let i = 0; i < coreCandidates.length; i++) {
    const f = coreCandidates[i];
    if (coreCount >= L.coreMaxItems) {
      for (let j = i; j < coreCandidates.length; j++) coreCapRejected.add(coreCandidates[j]);
      break;
    }
    const item = itemOf(f);
    if (coreChars + item.text.length > L.coreMaxChars) {
      coreCapRejected.add(f);
      continue;
    }
    deliveredCore.add(f);
    coreSlots.add(f.slot);
    coreCount += 1;
    coreChars += item.text.length;
  }

  // relevant（selectProfileContext と同じスコア・閾値・上限。計算は共有関数）
  const scoredAll = scoreRelevantFacts(eligible, texts, nowMs);
  const triggered = new Set(scoredAll.filter((s) => s.trigger).map((s) => s.f.category));
  const lexOf = new Map(scoredAll.map((s) => [s.f, s.lex]));
  const triggerOf = new Map(scoredAll.map((s) => [s.f, s.trigger]));
  const scored = scoredAll
    .filter((s) => !coreSlots.has(s.f.slot))
    .filter((s) => s.trigger || s.lex >= 0.34)
    .sort((a, b) => b.score - a.score || Date.parse(b.f.lastStatedAt) - Date.parse(a.f.lastStatedAt));
  const passedFilter = new Set(scored.map((s) => s.f));
  const deliveredRelevant = new Set<ProfileFact>();
  const maxRelevantItems = Math.min(L.relevantMaxItems, L.totalMaxItems - coreCount);
  const maxRelevantChars = Math.min(L.relevantMaxChars, L.totalMaxChars - coreChars);
  let relevantCount = 0;
  let relevantChars = 0;
  const usedSlots = new Set<string>();
  for (const s of scored) {
    if (relevantCount >= maxRelevantItems) break;
    if (usedSlots.has(`${s.f.slot}:${s.f.status}`)) continue;
    const item = itemOf(s.f);
    if (relevantChars + item.text.length > maxRelevantChars) continue;
    deliveredRelevant.add(s.f);
    usedSlots.add(`${s.f.slot}:${s.f.status}`);
    relevantCount += 1;
    relevantChars += item.text.length;
  }

  return facts.map((f) => {
    const base: ProfileFactExplanation = {
      slot: f.slot,
      category: f.category,
      status: f.status,
      delivered: null,
      coreCandidate: isCoreCandidate(f),
      trigger: triggerOf.get(f) ?? triggered.has(f.category),
      lex: lexOf.get(f) ?? 0,
    };
    const reason = ineligible.get(f);
    if (reason) return { ...base, dropReason: reason };
    if (deliveredCore.has(f)) return { ...base, delivered: "core" };
    if (deliveredRelevant.has(f)) return { ...base, delivered: "relevant" };
    // core で同じ slot が届いた事実（slot 単位で relevant から外れる）と、core 候補が core の上限で
    // 落ちた事実は、どちらも上限で落ちたものとして扱う（話題に一致しないことは理由にならない）
    if (passedFilter.has(f) || coreSlots.has(f.slot) || coreCapRejected.has(f)) return { ...base, dropReason: "cap-overflow" };
    return { ...base, dropReason: "no-match" };
  });
}

/** /api/chatが受け取るProfileを、上限内に収まる形へ整える（クライアントが上限を超えて送っても、サーバー側で守る）。 */
export function sanitizeProfileContext(raw: unknown): ProfileContext {
  const L = PROFILE_CONTEXT_LIMITS;
  const empty: ProfileContext = { core: [], relevant: [] };
  if (typeof raw !== "object" || raw === null) return empty;
  const r = raw as { core?: unknown; relevant?: unknown };
  const clean = (list: unknown, maxItems: number, maxChars: number): ProfileContextItem[] => {
    if (!Array.isArray(list)) return [];
    const out: ProfileContextItem[] = [];
    let chars = 0;
    for (const item of list) {
      if (out.length >= maxItems) break;
      if (typeof item !== "object" || item === null) continue;
      const i = item as Record<string, unknown>;
      if (typeof i.text !== "string" || typeof i.category !== "string" || (i.kind !== "current" && i.kind !== "planned")) continue;
      const text = i.text.replace(/[\r\n]+/g, " ").trim();
      // itemOf が付ける期限の注記（期限の目安：YYYY年M月）は生成側の付属情報で、言明そのものではない。
      // 注記込みの長さで上限を判定すると、有効な言明（例：48文字の目標）が注記の分だけで黙って落ちるため、
      // 1件の上限は注記を除いた長さで測る（全体の文字数上限は注記込みで数え、プロンプト量の保護は維持する）。
      const measuredLength = text.replace(/（期限の目安：\d{4}年\d{1,2}月）$/, "").length;
      if (text.length === 0 || measuredLength > PROFILE_LIMITS.statementMax + 4 || chars + text.length > maxChars) continue;
      out.push({ text, category: i.category, kind: i.kind });
      chars += text.length;
    }
    return out;
  };
  const core = clean(r.core, L.coreMaxItems, L.coreMaxChars);
  const coreChars = core.reduce((n, i) => n + i.text.length, 0);
  const relevant = clean(r.relevant, Math.min(L.relevantMaxItems, L.totalMaxItems - core.length), Math.min(L.relevantMaxChars, L.totalMaxChars - coreChars));
  return { core, relevant };
}
