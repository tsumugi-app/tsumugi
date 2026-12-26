/**
* 人物基本事実シート v1（Personal Modelの第三者層の属性欄）。
*
* Personal Profile（profile.ts）／Person Memory（person.ts）と同じ二層：
* - ソース層（保存）：Captureが、ユーザー自身の明示的な発言から見つけた第三者の基本事実
* （年齢・生年月・学年・所属）を `PersonFactClaim` として `MemoryObject.personFactClaims`
* に付ける（追加のみ）。専用のIndexedDB store・Vault folderは作らない。既存データの
* bulk書き換え・再抽出はしない（この層が無い過去のMemoryは従来どおり）。
* - ビュー層（計算のみ）：全Memoryのclaimから、人物ごとの「現在渡してよい基本事実」を
* 決定的に畳んで計算する（`computePersonBasicFacts`）。保存しない。シート本文
* （読めるMarkdown＋機械可読JSON、関連人物への [[...]] リンクつき）は
* `renderPersonBasicFactsSheet` が同じ材料から作る派生表示であり、配信の入力には
* 使わない（配信は意思遮断を通る構造化経路だけ。Markdown解析で配信すると
* person-background遮断とfail-closedを迂回するため）。
*
*
* - LLMが出すのは候補だけ。id・groupingKey・statedAt・sourceConversationId・recordedAt・
* correctionSignalは、Tsumugi側が決定的に付与する。
* - 明示的なユーザー発言だけを根拠にする（quoteはユーザーturnに逐語で含まれ、対象人物の
* displayNameもquote内にあり、値そのもの（「0歳」「2026年5月」「小学3年」所属名）が
* quote本文で確認できること）。AIの推測（性格・感情・人物像）は保存しない。健康・宗教・
* 詳細住所などの機微情報も保存しない（kind自体を狭く保ち、各kindで肯定的な手がかりを
* 要求する。denyリストに一致しなかったことを安全の根拠にはしない）。
* - 年齢・学年は「言われた時点の値」。現在値へ換算せず、時点つき（「0歳（2026年12月時点）」）
* で渡す。生年月が分かれば年齢より優先する（古い年齢を現在値と誤認させない）。
* - 訂正・更新・競合：claimは追加のみで履歴を壊さない。新しい明示発言が優先するが、
* 時間経過で説明できない食い違い（年齢が減る、生年月が複数ある等）は自動では確定せず、
* そのkindは渡さない（contested、fail-closed）。本人の明示的な訂正（correctionSignal）
* だけが競合を解消する。
*
* このモジュールはサーバー（/api/capture）とクライアントの両方から使う純粋関数だけを持つ。
*/
import { normalizeKey, normalizeText} from "./profile";
import { jstDateOf} from "./dateModel";
import {
PERSON_FACT_KINDS,
PERSON_RELATIONS,
type ConversationTurn,
type MemoryObject,
type PersonFactClaim,
type PersonFactKind,
type PersonRelation,
} from "./types";

export const PERSON_FACT_LIMITS = {
displayNameMax: 20,
quoteMin: 2,
quoteMax: 80,
affiliationMax: 20,
/** 1つのMemory候補（Capture出力の1項目）あたり */
perMemoryItem: 3,
/** 1回のCapture全体 */
perCapture: 5,
/** 1つのMemoryに保存する上限（超えたら新しい重複から捨てる。既存claimは削除しない） */
perMemoryStored: 8,
/** 同じgroupingKeyの保存上限（別Conversationの根拠として残す） */
perGroupingKeyStored: 6,
/** 配信する基本事実の合計文字数の上限（人物特定時のみ。1〜2行に収める） */
deliveryMaxChars: 100,
} as const;

const KIND_SET: readonly string[] = PERSON_FACT_KINDS;
const RELATION_SET: readonly string[] = PERSON_RELATIONS;

/**
* relationカテゴリの代表語彙。person.tsのPERSON_RELATION_WORDSと同じ定義を共有する
* （person.tsがここからimportする。片方だけがずれないように定義はここにだけ置く）。
*/
export const PERSON_RELATION_WORDS: Record<PersonRelation, RegExp> = {
spouse: /妻|夫|配偶者|パートナー|奥さん|旦那/,
child: /子|息子|娘|長男|長女|次男|次女|三男|三女/,
parent: /父|母|親|お父さん|お母さん/,
sibling: /兄|弟|姉|妹|兄弟|姉妹/,
pet: /犬|猫|ペット|飼|うさぎ|インコ/,
colleague: /同僚|仕事仲間/,
boss: /上司|部長|課長|社長|マネージャー/,
friend: /友人|友達|親友/,
acquaintance: /知り合い|知人/,
other: /祖父|祖母|叔父|叔母|甥|姪|先輩|後輩/,
};

// ---------------------------------------------------------------------------
// relationの帰属判定（2026-12-25 形成検証強化）
//
// quote内に名前と関係語が両方あるだけでは帰属させない。「ユイさんは同僚で
// タクさんは先輩」という1つのquoteから、別人物の節の関係語（先輩）を
// ユイさんに帰属させない。対象人物名と関係語が同じ節にあり、関係語に最も近い
// 主語が対象人物である場合だけ帰属させる。否定された関係語（「同僚じゃない」）
// は通常のrelationとして採用せず、引用（「」『』）の中の関係語も採用しない。
// 決められない場合はrelationだけ外し、PersonMentionとquoteは残す（fail-soft）。
// 語彙・節判定の限界：敬称の無い他者名の主語、主語省略の連鎖、比喩・仮定は
// 決定的に見分けられないため、帰属させない側（relationなし）に倒れることがある。
// ---------------------------------------------------------------------------

const RELATION_WORD_NEGATION = /^(?:は|が)?(?:じゃ|では)(?:ない|なく|なかった|ありません)/;
/** 敬称つきの他者主語（「タクさんは」「田中氏が」）。敬称の無い名前は他者主語として数えない。 */
const HONORIFIC_SUBJECT = /([一-龥々ァ-ヶー]{1,10}(?:さん|くん|ちゃん|様|氏))(は|が)/g;

function isInsideQuotation(text: string, pos: number): boolean {
  let depth = 0;
  for (let i = 0; i < pos && i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "「" || ch === "『") depth += 1;
    else if ((ch === "」" || ch === "』") && depth > 0) depth -= 1;
  }
  return depth > 0;
}

interface RelationOccurrence {
  index: number;
  end: number;
  negated: boolean;
}

function relationOccurrences(nq: string, relation: PersonRelation): RelationOccurrence[] {
  const pattern = new RegExp(PERSON_RELATION_WORDS[relation].source, "g");
  const out: RelationOccurrence[] = [];
  for (const match of nq.matchAll(pattern)) {
    let end = match.index + match[0].length;
    // 関係語全体を消費する：「子」は「子ども」「子供」の先頭だけに一致し、
    // 「娘さん」「兄さん」の敬称も関係語の一部として読み飛ばす。これをしないと
    // 「子どものユイ」の接続判定も「子どもじゃない」の否定判定も外れる。
    const suffix = /^(?:ども|供|さん|くん|ちゃん)/.exec(nq.slice(end))?.[0];
    if (suffix && (match[0] === "子" || suffix === "さん" || suffix === "くん" || suffix === "ちゃん")) {
      end += suffix.length;
    }
    out.push({ index: match.index, end, negated: RELATION_WORD_NEGATION.test(nq.slice(end)) });
  }
  return out;
}

/** 関係語の1つの出現が、対象人物に帰属するか。 */
function occurrenceAttributable(nq: string, name: string, occ: RelationOccurrence): boolean {
  if (isInsideQuotation(nq, occ.index)) return false;
  // 「元同僚」「元妻」は現在の関係ではない（「元々同僚」は除く：直前が「々」）。
  if (occ.index > 0 && nq[occ.index - 1] === "元") return false;
  // 呼び方自体が関係を表す場合（「妻」「次男」等）：関係語の出現が名前そのもの。
  if (nq.startsWith(name, occ.index) && name.includes(nq.slice(occ.index, occ.end))) return true;
  const after = nq.slice(occ.end);
  // 「同僚のユイさん」「同僚はユイさん」のように関係語の直後に対象人物が来る形。
  const afterParticle = /^(?:の|は|が)/.exec(after)?.[0] ?? "";
  if (after.slice(afterParticle.length).startsWith(name)) return true;
  // 「同僚のタクさん」のように直後に別人物が来る形は、その出現は対象人物のものではない。
  if (afterParticle && /^[一-龥々ァ-ヶー]{1,10}(?:さん|くん|ちゃん|様|氏)/.test(after.slice(afterParticle.length))) return false;
  // 「ユイさんの妹」「タクさんの同僚」のように、関係語が人物の所有格に続く形は、
  // その関係語が指すのは続く（無名の）人物であり、所有格の人物ではない。
  // 「私の同僚」は除く（主語判定に委ねる）。
  if (occ.index > 0 && nq[occ.index - 1] === "の") {
    const possessor = nq.slice(0, occ.index - 1);
    if (possessor.endsWith(name) || /[一-龥々ァ-ヶー]{1,10}(?:さん|くん|ちゃん|様|氏)$/.test(possessor)) return false;
  }

  // 同じ文の中で、関係語より前にある主語のうち最も近いものを見る。
  const sentenceStart = Math.max(
    nq.lastIndexOf("。", occ.index - 1),
    nq.lastIndexOf("！", occ.index - 1),
    nq.lastIndexOf("？", occ.index - 1),
    nq.lastIndexOf("\n", occ.index - 1)
  ) + 1;
  const before = nq.slice(sentenceStart, occ.index);
  interface Subject { start: number; end: number; isTarget: boolean }
  const subjects: Subject[] = [];
  for (let from = 0; ; ) {
    const at = before.indexOf(name, from);
    if (at < 0) break;
    const rest = before.slice(at + name.length);
    if (/^(?:は|が)/.test(rest)) subjects.push({ start: at, end: at + name.length, isTarget: true });
    from = at + 1;
  }
  for (const match of before.matchAll(HONORIFIC_SUBJECT)) {
    // 「昨日ユイさん」のように直前の語を取り込んだ一致や「田中ユイさん」のような
    // 対象人物で終わる一致は、別人物の主語として重複登録しない。
    if (match[1] === name || name.startsWith(match[1]) || match[1].startsWith(name) || match[1].endsWith(name)) continue;
    subjects.push({ start: match.index, end: match.index + match[1].length, isTarget: false });
  }
  subjects.sort((a, b) => a.end - b.end);
  const nearest = subjects[subjects.length - 1];
  if (nearest) {
    if (nearest.isTarget) return true;
    // 「ユイさんとタクさんとケンさんは同僚」のように、対象人物が「と／や／、」で
    // 連なる並列主語全体に含まれる形（3人以上でも連鎖全体をたどる）。
    const beforeNearest = before.slice(0, nearest.start);
    const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const chain = new RegExp(`${escapedName}(?:と|や|、)(?:[一-龥々ァ-ヶー]{1,10}(?:さん|くん|ちゃん|様|氏)(?:と|や|、))*$`);
    if (chain.test(beforeNearest)) return true;
    return false;
  }
  // 主語が明示されず、対象人物だけが同じ文の関係語より前に出ている形
  // （「ユイさん、同僚で…」）。対象人物が関係語より後だけにある形は決められない。
  return before.includes(name);
}

/**
 * relationが対象人物に帰属する出現を持つか。
 * `negated: false`は通常のrelation（否定されていない出現）、
 * `negated: true`はCorrectionの否定対象（否定されている出現）を探す。
 */
export function relationAttributableToPerson(nq: string, displayName: string, relation: PersonRelation, negated: boolean): boolean {
  const name = normalizeText(displayName);
  return relationOccurrences(nq, relation).some(
    (occ) => occ.negated === negated && occurrenceAttributable(nq, name, occ)
  );
}


/**
* 呼び方自体が関係を表す場合（「次男」「妻」「父」等）の関係。候補のrelationが
* 省略されていても、関係遮断（household:child等）をすり抜けさせないために使う。
* 名前らしい呼び方（「さきさん」等）からは推測しない。
*/
const DISPLAY_NAME_RELATION: [PersonRelation, RegExp][] = [
["spouse", /^(?:妻|夫|配偶者|パートナー|奥さん|旦那さん?)$/],
["child", /^(?:子|息子|娘|長男|次男|三男|長女|次女|三女|長子|末っ子)$/],
["parent", /^(?:父|母|親|お父さん|お母さん)$/],
["sibling", /^(?:兄|弟|姉|妹|兄弟|姉妹)$/],
["pet", /^(?:犬|猫|ペット|うさぎ|インコ)$/],
["colleague", /^(?:同僚|仕事仲間)$/],
["boss", /^(?:上司|部長|課長|社長|マネージャー)$/],
["friend", /^(?:友人|友達|親友)$/],
["acquaintance", /^(?:知り合い|知人)$/],
["other", /^(?:祖父|祖母|叔父|叔母|甥|姪|先輩|後輩)$/],
];
export function relationFromDisplayName(displayName: string): PersonRelation | undefined {
const name = normalizeText(displayName).replace(/(?:さん|くん|ちゃん)$/, "");
return DISPLAY_NAME_RELATION.find(([, re]) => re.test(name))?.[0];
}

/** 迷い・仮定・比喩の標識。基本事実として確定できない発言は保存しない（fail-closed）。 */
const HEDGE_PATTERN = /かも|だろう|らしい|みたい|もし|仮に|冗談|想像|かな[。？?！!]?$/;
/** 本人の明示的な訂正の標識（profile.tsのCORRECTION_MARKERと同じ考え方）。 */
const CORRECTION_MARKER = /訂正|じゃなくて|ではなく|じゃない|間違え|間違い|取り消し|撤回/;
/** 所属として保存しないもの（医療・宗教・詳細住所に触れる名前）。 */
const AFFILIATION_DENY = /病院|医院|クリニック|丁目|番地|号室|マンション|アパート|教会|神社|お寺/;
/**
* 所属の肯定的な手がかり。denyリストに一致しないことを安全の根拠にしない
* （「父は糖尿病です」から affiliation=糖尿病 を通さない）。組織名らしい
* 語尾・法人格か、値の出現に隣接する所属文脈（勤務・通園・在籍等）の
* どちらかがある場合だけ所属として通す。文脈は出現の直前・直後に限る
* （別の人物・別の節の勤務文脈で機微情報を通さないため）。
*/
const AFFILIATION_ORG_SUFFIX = /(?:保育園|幼稚園|こども園|小学校|中学校|高等学校|高校|大学院|大学|専門学校|学校|学園|学院|会社|商事|商会|産業|工業|製作所|研究所|銀行|信用金庫|市役所|区役所|役所|役場|消防署|警察署|郵便局|図書館|出版社|新聞社|放送局|事務所|予備校|塾|教室|クラブ|サークル|チーム)$/;
const AFFILIATION_ORG_PREFIX = /^(?:株式会社|有限会社|合同会社)/;
const AFFILIATION_CUE_AFTER = /^(?:に通っ|に通う|へ通っ|へ通う|に勤め|で働|に勤務|で勤務|に在籍|に所属|所属|に入園|に入学|に入社|に就職|へ入園|へ入学|へ入社|の社員|の職員|の生徒|の園児|の学生|を経営|に転職|に転校|に転園|へ転職|へ転校|へ転園|に務め|で務め)/;
const AFFILIATION_CUE_BEFORE = /(?:勤務先は|勤務先が|所属は|所属先は|通園先は|通学先は|学校は|保育園は|幼稚園は|会社は)$/;
function hasAffiliationCue(affiliation: string, nq: string, occ: ValueOccurrence): boolean {
const normalized = normalizeText(affiliation);
if (AFFILIATION_ORG_SUFFIX.test(normalized) || AFFILIATION_ORG_PREFIX.test(normalized)) return true;
if (normalized.length >= 3 && normalized.endsWith("部")) return true;
if (AFFILIATION_CUE_AFTER.test(nq.slice(occ.end))) return true;
return AFFILIATION_CUE_BEFORE.test(nq.slice(Math.max(0, occ.index - 8), occ.index));
}

const GRADE_PATTERN = /^(小学|中学|高校|大学)([1-6])年$|^(年少|年中|年長)$/;
const BIRTH_PATTERN = /^(\d{4})(?:-(\d{2}))?$/;

function isValidIso(value: unknown): value is string {
return typeof value === "string" &&!Number.isNaN(Date.parse(value));
}

function isValidRelation(value: unknown): value is PersonRelation {
return typeof value === "string" && RELATION_SET.includes(value);
}

/** 0〜99の漢数字表記（「一歳」「十五歳」等、quote内の年齢の手がかり照合用）。 */
function kanjiNumber(n: number): string {
const digits = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九"];
if (n < 10) return digits[n];
const tens = Math.floor(n / 10);
const ones = n % 10;
return `${tens > 1? digits[tens]: ""}十${ones > 0? digits[ones]: ""}`;
}

const FUTURE_PREFIX = /(?:もうすぐ|来月|来週|来年|明日|今度|あと\d+日).{0,8}$/;

function escapeRegExp(s: string): string {
return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
* 値の出現位置（完全な数値トークンとして一致したものだけ）。
* 部分文字列一致だと「10歳」から0歳、「2020年11月」から2020年1月を
* 本人が言っていない値として通してしまうため、数値の前後を区切る。
*/
interface ValueOccurrence { index: number; end: number; baseEnd?: number}
function findOccurrences(nq: string, pattern: RegExp): ValueOccurrence[] {
const out: ValueOccurrence[] = [];
const re = new RegExp(pattern.source, "g");
let m: RegExpExecArray | null;
while ((m = re.exec(nq))!== null) {
out.push({ index: m.index, end: m.index + m[0].length});
if (m[0].length === 0) re.lastIndex += 1;
}
return out;
}

/**
* その出現が明示的に否定されているか（「1歳じゃなくて0歳」の1歳側）。
* 否定された旧値を候補として通すと、訂正の権威（correctionSignal）まで
* 付いて正しい事実を上書きしうるため、否定された出現は根拠にしない。
* 判定は出現の直後から次の句読点までの範囲に限る（fail-closed）。
*/
const NEGATION_AFTER_VALUE = /じゃなくて|じゃなく|ではなくて|ではなく|じゃない|ではない|じゃありません|ではありません|というのは間違い|は間違い|というのは誤り|は誤り/;
function isNegatedOccurrence(nq: string, occ: ValueOccurrence): boolean {
const rest = nq.slice(occ.end, occ.end + 24);
const clause = rest.split(/[、。]/)[0];
return NEGATION_AFTER_VALUE.test(clause);
}

/** 否定・過去・未来でない出現が1つでもあるか。あれば最初の肯定出現を返す。 */
function affirmedOccurrence(
nq: string,
occurrences: ValueOccurrence[],
pastSuffix?: RegExp
): ValueOccurrence | undefined {
return occurrences.find((occ) => {
if (isNegatedOccurrence(nq, occ)) return false;
if (pastSuffix && pastSuffix.test(nq.slice(occ.end))) return false;
if (FUTURE_PREFIX.test(nq.slice(0, occ.index))) return false;
return true;
});
}

/**
* kindごとの決定的な検証（値がquote本文で確認できるか、過去・未来の値でないか）。
* 通らなければnull（候補ごと捨てる）。年齢の月齢部分だけが確認できない場合は、
* 月齢だけを外して年齢を採用する（relationのfail-softと同じ扱い）。
*/
function validateFactValue(
kind: PersonFactKind,
c: PersonFactCandidate,
nq: string,
statedAt: string
): { fields: Partial<PersonFactClaim>; monthsStripped: boolean; valueIndex: number} | null {
if (kind === "age") {
const ageYears = c.ageYears;
if (typeof ageYears!== "number" ||!Number.isInteger(ageYears) || ageYears < 0 || ageYears > 120) return null;
// 完全な数値トークンで照合する（「10歳」から0歳を通さない。漢数字も同様に
// 「十一歳」から一歳を通さない）。否定された出現（「1歳じゃなくて0歳」の1歳）・
// 過去の年齢（「1歳のとき」）・未来の年齢（「来月1歳」「1歳になる」）は根拠にしない。
const ageOccurrences = [
...findOccurrences(nq, new RegExp(`(?<!\\d)${ageYears}(?:歳|才)`)),
...(ageYears <= 99
? findOccurrences(nq, new RegExp(`(?<![零一二三四五六七八九十])${escapeRegExp(kanjiNumber(ageYears))}(?:歳|才)`))
: []),
].sort((a, b) => a.index - b.index);
// 複合年齢（「2歳3か月」「2歳半」）は月齢部分まで含めて1つの年齢表現とし、
// 否定・過去・未来の判定は表現全体の後ろで行う（「2歳3か月のとき」を
// 現在の年齢として通さない）。
for (const occ of ageOccurrences) {
const tail = /^\s*(?:と\s*)?\d{1,2}\s*(?:か月|ヶ月|カ月|ヵ月|ケ月)|^半/.exec(nq.slice(occ.end));
if (tail) {
occ.baseEnd = occ.end;
occ.end += tail[0].length;
}
}
const affirmedAge = affirmedOccurrence(nq, ageOccurrences, /^(?:のとき|の時|の頃|だった|になる)/);
const ageIndex = affirmedAge?.index;
let ageMonths: number | undefined;
let monthsStripped = false;
if (c.ageMonths!== undefined) {
if (typeof c.ageMonths!== "number" ||!Number.isInteger(c.ageMonths) || c.ageMonths < 0 || c.ageMonths > 11) return null;
// 月齢部分は、肯定された年齢表現に隣接する場合だけ認める（「2歳3か月」
// 「2歳と3か月」「2歳半」）。quote内の無関係な期間（「保育園に通い始めて
// 3か月」）を年齢の月齢として流用しない。確認できなければ月齢だけ外す。
const afterAge = affirmedAge ? nq.slice(affirmedAge.baseEnd ?? affirmedAge.end) : "";
const monthAdjacent =
new RegExp(`^\\s*(?:と\\s*)?${c.ageMonths}\\s*(?:か月|ヶ月|カ月|ヵ月|ケ月)`).test(afterAge) ||
(c.ageMonths === 6 && /^半/.test(afterAge));
if (monthAdjacent) {
ageMonths = c.ageMonths;
} else {
monthsStripped = true;
}
}
if (ageIndex === undefined) {
// 「生後6か月」の形だけは、0歳の根拠として認める。通常の年齢と同じく
// 否定・過去（「生後6か月のとき」）・未来（「来月生後6か月になる」）の
// 出現は現在の年齢の根拠にしない。
if (ageYears!== 0) return null;
const babyOccurrences = findOccurrences(nq, /生後\d{1,2}\s*(?:か月|ヶ月|カ月|ヵ月|ケ月)/);
const affirmedBaby = affirmedOccurrence(nq, babyOccurrences, /^(?:のとき|の時|の頃|だった|になる)/);
if (!affirmedBaby) return null;
const months = Number(/生後(\d{1,2})/.exec(nq.slice(affirmedBaby.index, affirmedBaby.end))![1]);
if (months > 11) return null;
if (c.ageMonths!== undefined && c.ageMonths!== months) return null;
return { fields: { ageYears: 0, ageMonths: months}, monthsStripped: false, valueIndex: affirmedBaby.index};
}
if (FUTURE_PREFIX.test(nq.slice(0, ageIndex))) return null;
return { fields: { ageYears,...(ageMonths!== undefined? { ageMonths}: {})}, monthsStripped, valueIndex: ageIndex};
}
if (kind === "birth") {
const birthYearMonth = typeof c.birthYearMonth === "string"? c.birthYearMonth.trim(): "";
const m = BIRTH_PATTERN.exec(birthYearMonth);
if (!m) return null;
const year = Number(m[1]);
const month = m[2]!== undefined? Number(m[2]): undefined;
if (month!== undefined && (month < 1 || month > 12)) return null;
const statedDate = jstDateOf(statedAt)?? statedAt.slice(0, 10);
const statedYear = Number(statedDate.slice(0, 4));
if (year < statedYear - 120 || year > statedYear) return null;
// 未来の生年月（出産予定）は確定した生年月として保存しない
if (month!== undefined && `${year}-${String(month).padStart(2, "0")}` > statedDate.slice(0, 7)) return null;
// 「2026年5月生まれ」「2026年に生まれた」等、完了した生まれの手がかりと年月が
// quoteで確認できること。「2026年5月に生まれる予定」のような予定・未来形は
// 確定した生年月として保存しない（年齢配信まで抑止してしまうため）。
// 年・月は完全な数値トークンで照合し、月がある場合は「2026年5月」の形で
// 同じ生年月表現の中にあることを要求する（「2020年11月生まれで、1月から保育園」
// から2020年1月生まれを通さない）。否定された出現は根拠にしない。
if (!/生まれ|誕生/.test(nq)) return null;
if (/(?:生まれる予定|出産予定|誕生予定|生まれる|出産する予定)/.test(nq)) return null;
if (month!== undefined) {
const ymOccurrences = findOccurrences(nq, new RegExp(`(?<!\\d)${year}年\\s*${month}月(?!\\d)`));
const affirmedYm = affirmedOccurrence(nq, ymOccurrences);
if (!affirmedYm) return null;
return { fields: { birthYearMonth}, monthsStripped: false, valueIndex: affirmedYm.index};
}
const yearOccurrences = findOccurrences(nq, new RegExp(`(?<!\\d)${year}年`));
const affirmedYear = affirmedOccurrence(nq, yearOccurrences);
if (!affirmedYear) return null;
return { fields: { birthYearMonth}, monthsStripped: false, valueIndex: affirmedYear.index};
}
if (kind === "grade") {
const grade = typeof c.grade === "string"? c.grade.trim(): "";
if (!GRADE_PATTERN.test(grade)) return null;
const abbrev = grade.replace("小学", "小").replace("中学", "中").replace("高校", "高").replace("大学", "大");
const forms = [grade, abbrev];
// 学年の数字は完全なトークンで照合し、否定・過去・未来の出現は根拠にしない
const occurrences = forms
.flatMap((f) =>
findOccurrences(
nq,
/\d年$/.test(f)? new RegExp(`${escapeRegExp(f.slice(0, -1))}(?!\\d)年`): new RegExp(escapeRegExp(f))
)
)
.sort((a, b) => a.index - b.index);
const affirmedGrade = affirmedOccurrence(nq, occurrences, /^(?:だった|のとき|の時|の頃|になる)/);
if (!affirmedGrade) return null;
return { fields: { grade}, monthsStripped: false, valueIndex: affirmedGrade.index};
}
// affiliation
const affiliation = typeof c.affiliation === "string"? c.affiliation.trim(): "";
if (affiliation.length < 2 || affiliation.length > PERSON_FACT_LIMITS.affiliationMax) return null;
if (AFFILIATION_DENY.test(affiliation)) return null;
const escaped = escapeRegExp(normalizeText(affiliation));
const occurrences = findOccurrences(nq, new RegExp(escaped));
if (occurrences.length === 0) return null;
// 否定された所属（「AじゃなくてB」）・過去の所属（辞めた・卒業した・通っていた）・
// 未来の所属（来月から〜）は現在の基本事実にしない。あわせて、組織所属である
// 肯定的な手がかり（組織名らしい語尾、または出現に隣接する勤務・通園・在籍等の
// 文脈）を要求する（「父は糖尿病です」のような機微情報を所属として保存しない）。
const affirmedAffiliation = occurrences.find(
(occ) =>
hasAffiliationCue(affiliation, nq, occ) &&
affirmedOccurrence(nq, [occ], /^(?:を辞め|を卒業|に通っていた|に勤めていた|で働いていた|に在籍していた|に所属していた|で勤務していた|に勤務していた|に務めていた|で務めていた|にいた|だった|でした|に(?:入社|入学|入園|就職|転職|転校|転園)する|(?:に通う|で働く|に勤める|に勤務する|で勤務する)予定|予定)/) !== undefined
);
if (!affirmedAffiliation) return null;
return { fields: { affiliation}, monthsStripped: false, valueIndex: affirmedAffiliation.index};
}

/** LLMが返す生の候補（Capture structured output）。 */
export interface PersonFactCandidate {
displayName?: unknown;
relation?: unknown;
kind?: unknown;
ageYears?: unknown;
ageMonths?: unknown;
birthYearMonth?: unknown;
grade?: unknown;
affiliation?: unknown;
quote?: unknown;
}

/** 検証済みの候補。id・sourceConversationId・recordedAtは、保存時にTsumugiが付ける。 */
export interface PersonFactDraft {
groupingKey: string;
displayName: string;
kind: PersonFactKind;
ageYears?: number;
ageMonths?: number;
birthYearMonth?: string;
grade?: string;
affiliation?: string;
relation?: PersonRelation;
quote: string;
statedAt: string;
correctionSignal?: boolean;
}

export type PersonFactDropReason =
| "schema"
| "displayName"
| "quote"
| "not-user"
| "evidence-scope"
| "kind"
| "value"
| "hedge"
| "cap";

export interface PersonFactValidationContext {
turns: ConversationTurn[];
/** この呼び出しで受理する最大件数（既定：perMemoryItem） */
maxItems?: number;
/** quoteを含むturnにtimestampが無い場合の代替 */
fallbackStatedAt?: string;
/** そのMemoryのevidence発言＋前後のuser発言。指定時（空配列＝範囲取得不能を含む）はquoteの根拠をこの範囲に限定する（person.ts参照）。 */
evidenceUserTurns?: ConversationTurn[];
}

export interface PersonFactValidationResult {
drafts: PersonFactDraft[];
proposed: number;
dropped: Partial<Record<PersonFactDropReason, number>>;
/** relation／月齢のgroundingに失敗し、claim自体は採用しつつその部分だけ取り除いた件数。 */
stripped: number;
}

/**
* 値が対象人物の主張に属するか。quote内に複数の人物がいる場合、名前と値を
* 独立に照合すると別人の属性を対象人物の事実として保存してしまう
* （「次男は0歳で、長男は5歳」から次男=5歳）。値のある節に対象人物以外の
* 人物主語があり、対象人物自体がその節にいなければ、曖昧として落とす。
*/
const OTHER_PERSON_SUBJECT = /(長男|次男|三男|長女|次女|三女|長子|末っ子|息子|娘|妻|夫|奥さん|旦那|父|母|お父さん|お母さん|兄|弟|姉|妹|祖父|祖母|叔父|叔母|甥|姪|先輩|後輩|同僚|上司|友人|友達|知り合い|知人|[^\s、。]{1,6}?(?:さん|くん|ちゃん))(?:は|が|も|と|の)/g;
function valueBelongsToPerson(nq: string, displayName: string, valueIndex: number): boolean {
const clauseStart = Math.max(nq.lastIndexOf("、", valueIndex), nq.lastIndexOf("。", valueIndex)) + 1;
const clauseEndCandidates = [nq.indexOf("、", valueIndex), nq.indexOf("。", valueIndex)].filter((i) => i >= 0);
const clauseEnd = clauseEndCandidates.length > 0? Math.min(...clauseEndCandidates): nq.length;
const clause = nq.slice(clauseStart, clauseEnd);
if (clause.includes(normalizeText(displayName))) return true;
for (const m of clause.matchAll(OTHER_PERSON_SUBJECT)) {
const subject = m[1];
if (subject!== normalizeText(displayName) &&!normalizeText(displayName).startsWith(subject)) return false;
}
return true;
}

/**
* quoteが元の発言から切り取られた断片の場合、quoteの外側に否定・未来・過去・
* 迷いの限定が残っていないかを見る（「次男は2歳になる」から quote「次男は2歳」
* だけを切り取って現在の年齢として通さない）。限定はquoteに隣接する範囲だけを
* 対象にする（同じ文の別節の限定で落とさない）。
*/
function sourceQualifierBlocks(source: string, quoteStart: number, quoteEnd: number): boolean {
const suffix = source.slice(quoteEnd, quoteEnd + 32);
if (
/^(?:\s*(?:と\s*)?\d{1,2}\s*(?:か月|ヶ月|カ月|ヵ月|ケ月)|\s*半)?\s*(?:じゃない|ではない|じゃありません|ではありません|じゃなくて|ではなくて|とは言えない|になる|のとき|の時|の頃|だった|かも|だろう|らしい|みたい|くらい|ぐらい|なら|を辞め|を卒業|に通っていた|に勤めていた|で働いていた|に在籍していた|に所属していた|で勤務していた|に勤務していた|に務めていた|で務めていた|に(?:入社|入学|入園|就職|転職|転校|転園)する|予定)/.test(suffix)
) {
return true;
}
const clauseStart = Math.max(
source.lastIndexOf("、", quoteStart - 1),
source.lastIndexOf("。", quoteStart - 1),
source.lastIndexOf("！", quoteStart - 1),
source.lastIndexOf("？", quoteStart - 1),
source.lastIndexOf("\n", quoteStart - 1)
) + 1;
const prefix = source.slice(clauseStart, quoteStart);
return /(?:もうすぐ|来月|来週|来年|明日|今度|もし|仮に|あと\d+日)/.test(prefix);
}

/**
* 訂正の権威（correctionSignal）は、対象人物・対象事実の主張に結び付いた
* 訂正標識にだけ与える。別人の属性の訂正（「次男は2021年4月生まれで、
* 長男は5歳じゃなくて6歳」）で次男の生年月の競合を解消させない。
* 標識のある節が値の節かその隣で、別人の主語を含まない場合だけ認める
* （「次男は1歳じゃなくて、まだ0歳」のように節をまたぐ訂正は認める）。
*/
function hasScopedCorrection(nq: string, displayName: string, valueIndex: number): boolean {
const clauses: { start: number; end: number; text: string }[] = [];
let start = 0;
for (let i = 0; i <= nq.length; i++) {
if (i === nq.length || "、。！？\n".includes(nq[i])) {
clauses.push({ start, end: i, text: nq.slice(start, i) });
start = i + 1;
}
}
const valueClause = clauses.findIndex((c) => valueIndex >= c.start && valueIndex < c.end);
const name = normalizeText(displayName);
return clauses.some((clause, i) => {
if (!CORRECTION_MARKER.test(clause.text)) return false;
if (valueClause >= 0 && Math.abs(i - valueClause) > 1) return false;
if (clause.text.includes(name)) return true;
for (const m of clause.text.matchAll(OTHER_PERSON_SUBJECT)) {
if (m[1] !== name && !name.startsWith(m[1])) return false;
}
return true;
});
}

/**
* LLMが出した候補を、決定的に検証する。外れた候補だけを個別に破棄する（Memory自体には影響しない）。
* サーバー（/api/capture）で検証し、クライアント（capture.ts）でも同じ関数で再検証する（冪等）。
* 「安全に判定できない」候補は保存しない（fail-closed）。
*/
export function validatePersonFactCandidates(
raw: unknown,
ctx: PersonFactValidationContext
): PersonFactValidationResult {
const dropped: Partial<Record<PersonFactDropReason, number>> = {};
const drop = (reason: PersonFactDropReason) => {
dropped[reason] = (dropped[reason]?? 0) + 1;
};
const list = Array.isArray(raw)? raw: [];
const result: PersonFactDraft[] = [];
let stripped = 0;
const maxItems = ctx.maxItems?? PERSON_FACT_LIMITS.perMemoryItem;
const scopeUnavailable = ctx.evidenceUserTurns !== undefined && !ctx.evidenceUserTurns.some((turn) => turn.role === "user");
const userTurns = ctx.evidenceUserTurns !== undefined
? ctx.evidenceUserTurns.filter((turn) => turn.role === "user")
: ctx.turns.filter((turn) => turn.role === "user");
const aiTurns = ctx.turns.filter((turn) => turn.role!== "user");

for (const item of list) {
if (result.length >= maxItems) {
drop("cap");
continue;
}
if (typeof item!== "object" || item === null || Array.isArray(item)) {
drop("schema");
continue;
}
const c = item as PersonFactCandidate;
const displayName = typeof c.displayName === "string"? c.displayName.trim(): "";
const quote = typeof c.quote === "string"? c.quote.trim(): "";
if (!displayName || displayName.length > PERSON_FACT_LIMITS.displayNameMax) {
drop("displayName");
continue;
}
if (!quote || quote.length < PERSON_FACT_LIMITS.quoteMin || quote.length > PERSON_FACT_LIMITS.quoteMax) {
drop("quote");
continue;
}
if (typeof c.kind!== "string" ||!KIND_SET.includes(c.kind)) {
drop("kind");
continue;
}
const kind = c.kind as PersonFactKind;

// 1. quoteが、ユーザーturnに逐語で含まれること（AI発言にしか無い引用は根拠にしない）。
// あわせて、quoteの外側に否定・未来・過去・迷いの限定が残る切り取りは根拠にしない
// （限定のない出現が別のturnにあればそちらを根拠にする）。
const nq = normalizeText(quote);
let sourceTurn: ConversationTurn | undefined;
let quoteFound = false;
for (const turn of userTurns) {
const source = normalizeText(turn.content);
let from = 0;
for (;;) {
const at = source.indexOf(nq, from);
if (at < 0) break;
quoteFound = true;
if (!sourceQualifierBlocks(source, at, at + nq.length)) {
sourceTurn = turn;
break;
}
from = at + 1;
}
if (sourceTurn) break;
}
if (!sourceTurn) {
drop(scopeUnavailable? "evidence-scope": quoteFound? "value": aiTurns.some((turn) => normalizeText(turn.content).includes(nq))? "not-user": "quote");
continue;
}
// 2. 対象人物（displayName）自体がquote内に確認できること
if (!nq.includes(normalizeText(displayName))) {
drop("displayName");
continue;
}
// 3. 迷い・仮定・比喩の発言は基本事実として確定しない
if (HEDGE_PATTERN.test(nq)) {
drop("hedge");
continue;
}
const statedAt = isValidIso(sourceTurn.timestamp)? sourceTurn.timestamp: ctx.fallbackStatedAt;
if (!statedAt ||!isValidIso(statedAt)) {
drop("schema");
continue;
}
// 4. 値そのものがquote本文で確認できること（kindごとの肯定的な手がかり）
const validated = validateFactValue(kind, c, nq, statedAt);
if (!validated) {
drop("value");
continue;
}
// 5. 値が対象人物の主張に属すること（複数人物のquoteで別人の属性を付けない）
if (!valueBelongsToPerson(nq, displayName, validated.valueIndex)) {
drop("value");
continue;
}
if (validated.monthsStripped) stripped += 1;

// relationはquote本文で対象人物に帰属する場合だけ採用する（PersonMentionと共通の節判定、fail-soft）。
// 候補がrelationを省略しても、呼び方自体が関係を表す場合（「次男」等）は
// その関係を付ける（関係遮断を省略ですり抜けさせない）。
let relation: PersonRelation | undefined;
if (c.relation!== undefined) {
if (isValidRelation(c.relation) && relationAttributableToPerson(nq, displayName, c.relation, false)) {
relation = c.relation;
} else {
stripped += 1;
}
}
if (relation === undefined) relation = relationFromDisplayName(displayName);

result.push({
groupingKey: normalizeKey(displayName),
displayName,
kind,
...validated.fields,
...(relation!== undefined? { relation}: {}),
quote,
statedAt,
...(hasScopedCorrection(nq, displayName, validated.valueIndex)? { correctionSignal: true}: {}),
});
}

return { drafts: result, proposed: list.length, dropped, stripped};
}

/**
* サーバー（/api/capture）が検証済みdraftをクライアントへ返す際の中間形。
* クライアント（capture.ts）が同じ`validatePersonFactCandidates`で再検証してから
* `draftsToPersonFactClaims`で最終的なPersonFactClaimを組み立てる（二重検証パターン）。
*/
export function draftsToPersonFactCandidates(drafts: PersonFactDraft[]): PersonFactCandidate[] {
return drafts.map((d) => ({
displayName: d.displayName,
...(d.relation!== undefined? { relation: d.relation}: {}),
kind: d.kind,
...(d.ageYears!== undefined? { ageYears: d.ageYears}: {}),
...(d.ageMonths!== undefined? { ageMonths: d.ageMonths}: {}),
...(d.birthYearMonth!== undefined? { birthYearMonth: d.birthYearMonth}: {}),
...(d.grade!== undefined? { grade: d.grade}: {}),
...(d.affiliation!== undefined? { affiliation: d.affiliation}: {}),
quote: d.quote,
}));
}

/** 検証済みdraftから、保存するclaimを作る（id・sourceConversationId・recordedAt・origin・schemaVersionはTsumugiが付与する）。 */
export function draftsToPersonFactClaims(
drafts: PersonFactDraft[],
meta: { conversationId: string; recordedAt: string; newId: () => string}
): PersonFactClaim[] {
return drafts.map((d) => ({
id: meta.newId(),
groupingKey: d.groupingKey,
displayName: d.displayName,
kind: d.kind,
...(d.ageYears!== undefined? { ageYears: d.ageYears}: {}),
...(d.ageMonths!== undefined? { ageMonths: d.ageMonths}: {}),
...(d.birthYearMonth!== undefined? { birthYearMonth: d.birthYearMonth}: {}),
...(d.grade!== undefined? { grade: d.grade}: {}),
...(d.affiliation!== undefined? { affiliation: d.affiliation}: {}),
...(d.relation!== undefined? { relation: d.relation}: {}),
stated: "explicit" as const,
quote: d.quote,
statedAt: d.statedAt,
sourceConversationId: meta.conversationId,
recordedAt: meta.recordedAt,
...(d.correctionSignal? { correctionSignal: true}: {}),
origin: "ai-extracted" as const,
schemaVersion: 1 as const,
}));
}

// ---------------------------------------------------------------------------
// 保存済みclaimの読み込み（fail-soft）と、UPDATE時のmerge
// ---------------------------------------------------------------------------

const MAX_STORED_ON_READ = 24;

function storedValueFields(m: Record<string, unknown>): Partial<PersonFactClaim> | null {
if (m.kind === "age") {
if (typeof m.ageYears!== "number" ||!Number.isInteger(m.ageYears) || m.ageYears < 0 || m.ageYears > 120) return null;
const ageMonths =
typeof m.ageMonths === "number" && Number.isInteger(m.ageMonths) && m.ageMonths >= 0 && m.ageMonths <= 11
? m.ageMonths
: undefined;
return { ageYears: m.ageYears,...(ageMonths!== undefined? { ageMonths}: {})};
}
if (m.kind === "birth") {
if (typeof m.birthYearMonth!== "string" ||!BIRTH_PATTERN.test(m.birthYearMonth)) return null;
const month = m.birthYearMonth.slice(5, 7);
if (month && (Number(month) < 1 || Number(month) > 12)) return null;
return { birthYearMonth: m.birthYearMonth};
}
if (m.kind === "grade") {
if (typeof m.grade!== "string" ||!GRADE_PATTERN.test(m.grade)) return null;
return { grade: m.grade};
}
if (m.kind === "affiliation") {
if (typeof m.affiliation!== "string" || m.affiliation.length < 2 || m.affiliation.length > PERSON_FACT_LIMITS.affiliationMax) return null;
return { affiliation: m.affiliation};
}
return null;
}

/** 保存済み（Markdown・IndexedDB）のclaimを検証して読み込む。壊れたclaimは、そのclaimだけ捨てる（例外を投げない）。 */
export function sanitizeStoredPersonFactClaims(raw: unknown): PersonFactClaim[] {
if (!Array.isArray(raw)) return [];
const out: PersonFactClaim[] = [];
for (const item of raw) {
if (out.length >= MAX_STORED_ON_READ) break;
if (typeof item!== "object" || item === null || Array.isArray(item)) continue;
const m = item as Record<string, unknown>;
if (
typeof m.id!== "string" ||!m.id ||
typeof m.groupingKey!== "string" ||!m.groupingKey ||
typeof m.displayName!== "string" ||!m.displayName ||
typeof m.kind!== "string" ||!KIND_SET.includes(m.kind) ||
m.stated!== "explicit" ||
typeof m.quote!== "string" ||!m.quote ||
!isValidIso(m.statedAt) ||
typeof m.sourceConversationId!== "string" ||!m.sourceConversationId ||
!isValidIso(m.recordedAt)
) {
continue;
}
if (m.relation!== undefined &&!isValidRelation(m.relation)) continue;
const fields = storedValueFields(m);
if (!fields) continue;
out.push({
id: m.id,
groupingKey: m.groupingKey,
displayName: m.displayName,
kind: m.kind as PersonFactKind,
...fields,
...(m.relation!== undefined? { relation: m.relation as PersonRelation}: {}),
stated: "explicit",
quote: m.quote,
statedAt: m.statedAt as string,
sourceConversationId: m.sourceConversationId,
recordedAt: m.recordedAt as string,
...(m.correctionSignal === true? { correctionSignal: true}: {}),
origin: "ai-extracted",
schemaVersion: 1,
});
}
return out;
}

/** claimの値の同一性キー（重複排除・競合判定用）。 */
export function personFactValueKey(claim: Pick<PersonFactClaim, "kind" | "ageYears" | "ageMonths" | "birthYearMonth" | "grade" | "affiliation">): string {
switch (claim.kind) {
case "age": return `age:${claim.ageYears}:${claim.ageMonths?? ""}`;
case "birth": return `birth:${claim.birthYearMonth?? ""}`;
case "grade": return `grade:${claim.grade?? ""}`;
case "affiliation": return `affiliation:${normalizeKey(claim.affiliation?? "")}`;
}
}

/**
* Capture UPDATE時のmerge。追加のみ：既存のclaimは編集も削除もしない
* （現在有効な値はビュー計算時に決める）。同じ人物・kind・値・会話・quoteのclaimは
* 追加しない（retryでの重複防止）。
*/
export function mergePersonFactClaims(existing: PersonFactClaim[] | undefined, incoming: PersonFactClaim[]): PersonFactClaim[] {
const merged: PersonFactClaim[] = [...(existing?? [])];
for (const claim of incoming) {
if (merged.length >= PERSON_FACT_LIMITS.perMemoryStored) break;
const sameGroup = merged.filter((m) => m.groupingKey === claim.groupingKey);
if (sameGroup.some((m) => m.kind === claim.kind && personFactValueKey(m) === personFactValueKey(claim) && m.sourceConversationId === claim.sourceConversationId && m.quote === claim.quote)) continue;
if (sameGroup.length >= PERSON_FACT_LIMITS.perGroupingKeyStored) continue;
merged.push(claim);
}
return merged;
}

// ---------------------------------------------------------------------------
// ビュー層（派生。保存しない）：人物ごとの、現在渡してよい基本事実
// ---------------------------------------------------------------------------

/** 学年の順序（競合判定用。年少→年中→年長→小学1年→…→大学6年）。 */
function gradeRank(grade: string): number {
if (grade === "年少") return 0;
if (grade === "年中") return 1;
if (grade === "年長") return 2;
const m = /^(小学|中学|高校|大学)([1-6])年$/.exec(grade);
if (!m) return -1;
const base = { 小学: 2, 中学: 8, 高校: 11, 大学: 14}[m[1] as "小学" | "中学" | "高校" | "大学"];
return base + Number(m[2]);
}

const MONTH_MS = 30.4375 * 86_400_000;

/**
* 同じkindのclaim列（statedAt昇順）を畳む。新しい明示発言が優先するが、時間経過で
* 説明できない食い違いはcontestedとして渡さない。本人の明示的な訂正だけが競合を解消し、
* 同じ値の再言明も競合を解消する（PersonViewのrelationと同じ考え方）。
*/
function foldKindClaims(kind: PersonFactKind, claims: PersonFactClaim[]): { claim: PersonFactClaim | null; contested: boolean} {
let current: PersonFactClaim | null = null;
let contested = false;
// 年齢の制約区間（月単位、両端含む）。粗い言い換え（生後6か月→0歳）で
// currentを置き換えても、精密な月齢の制約を失わないために保持する
// （生後6か月→0歳→1歳を、最初の制約と矛盾するのに通さない）。
let ageConstraint: { lo: number; hi: number; at: number } | null = null;
const ageRange = (c: PersonFactClaim): { lo: number; hi: number } => {
const lo = c.ageYears! * 12 + (c.ageMonths ?? 0);
return { lo, hi: lo + (c.ageMonths !== undefined ? 1 : 12) };
};
const resetAgeConstraint = (c: PersonFactClaim) => {
ageConstraint = kind === "age" ? { ...ageRange(c), at: Date.parse(c.statedAt) } : null;
};
for (const claim of claims) {
if (claim.correctionSignal) {
current = claim;
contested = false;
resetAgeConstraint(claim);
continue;
}
if (!current) {
current = claim;
resetAgeConstraint(claim);
continue;
}
if (personFactValueKey(current) === personFactValueKey(claim)) {
current = claim; // 再言明：時点が新しくなる。競合は解消したとみなす
contested = false;
resetAgeConstraint(claim);
continue;
}
if (kind === "affiliation") {
current = claim; // 所属の変化（転園・転職等）は通常の更新
contested = false;
continue;
}
if (kind === "birth") {
// 年だけ→年月への精度追加（2020年生まれ→2020年4月生まれ）は矛盾ではなく
// 詳細化。より精密な方を残す。逆（年月→年だけ）も既存の精密な値を維持する。
const currentBirth = current.birthYearMonth?? "";
const claimBirth = claim.birthYearMonth?? "";
if (!contested && currentBirth.slice(0, 4) === claimBirth.slice(0, 4) && (currentBirth.length === 4 || claimBirth.length === 4)) {
if (claimBirth.length > currentBirth.length) current = claim;
continue;
}
contested = true; // 生年月は変わらない。異なる値の併存は訂正なしには確定しない
continue;
}
const elapsedMonths = Math.max(0, (Date.parse(claim.statedAt) - Date.parse(current.statedAt)) / MONTH_MS);
if (kind === "age") {
// 月齢省略は「0か月」ではなく範囲として扱う（「生後6か月」→「0歳」は
// 整合する言い換えであり、6か月減少の競合にしない）。月齢つきは1か月の
// 範囲、月齢なしは12か月の範囲。比較相手は直前のclaimではなく、経過時間で
// ずらした制約区間（過去の精密な月齢の制約を粗い言い換えで失わない）。
const next = ageRange(claim);
const anchor = ageConstraint ?? { ...ageRange(current), at: Date.parse(current.statedAt) };
const shift = Math.max(0, (Date.parse(claim.statedAt) - anchor.at) / MONTH_MS);
const shifted = { lo: anchor.lo + shift, hi: anchor.hi + shift };
// 報告のずれ1か月まで許容して、制約区間と重ならない年齢だけを競合にする
// （「0歳」→「1歳」は誕生日直後なら即日ありうるため区間の端の接触を許す）。
if (next.lo > shifted.hi + 1 || next.hi < shifted.lo - 1) {
contested = true;
continue;
}
const lo = Math.max(next.lo, shifted.lo);
const hi = Math.min(next.hi, shifted.hi);
ageConstraint = lo <= hi
? { lo, hi, at: Date.parse(claim.statedAt) }
: { lo: (lo + hi) / 2, hi: (lo + hi) / 2, at: Date.parse(claim.statedAt) };
current = claim;
contested = false;
continue;
}
// grade
const diffSteps = gradeRank(claim.grade!) - gradeRank(current.grade!);
if (diffSteps < 0 || diffSteps > elapsedMonths / 12 + 1) {
contested = true;
continue;
}
current = claim;
contested = false;
}
return { claim: contested? null: current, contested};
}

/** statedAt（ISO）をJSTの「◯年◯月」ラベルにする。 */
function jstYearMonthLabel(iso: string): string {
const date = jstDateOf(iso)?? iso.slice(0, 10);
return `${date.slice(0, 4)}年${Number(date.slice(5, 7))}月`;
}

/** 解決済みの基本事実1件の表示文。年齢・学年・所属は時点つき、生年月は時点に依存しない。 */
export function personFactText(claim: PersonFactClaim): string {
switch (claim.kind) {
case "birth": {
const [year, month] = (claim.birthYearMonth?? "").split("-");
return month? `${year}年${Number(month)}月生まれ`: `${year}年生まれ`;
}
case "age":
return `${claim.ageYears}歳${claim.ageMonths!== undefined && claim.ageYears! < 10? `${claim.ageMonths}か月`: ""}（${jstYearMonthLabel(claim.statedAt)}時点）`;
case "grade":
return `${claim.grade}（${jstYearMonthLabel(claim.statedAt)}時点）`;
case "affiliation":
return `所属：${claim.affiliation}（${jstYearMonthLabel(claim.statedAt)}時点）`;
}
}

export interface ResolvedPersonFact {
kind: PersonFactKind;
text: string;
claim: PersonFactClaim;
}

export interface PersonBasicFacts {
groupingKey: string;
/** このgroupingKeyの最新claimのdisplayName。 */
displayName: string;
/** 現在渡してよい基本事実（競合中のkindは含まない。生年月があるとき年齢は含まない）。 */
facts: ResolvedPersonFact[];
/** 競合中で渡していないkind（シート表示・診断用。配信文には出さない）。 */
contestedKinds: PersonFactKind[];
/** 配信文（factsを「、」でつないだ1行。上限内。factsが無ければ空文字）。 */
line: string;
}

const KIND_ORDER: PersonFactKind[] = ["birth", "age", "grade", "affiliation"];

/**
* 全MemoryObjectの`personFactClaims`から、groupingKeyごとに基本事実ビューを計算する。
* 保存しない派生ビュー（ProfileFact／PersonViewと同じ設計）。
*/
export function computePersonBasicFacts(memories: MemoryObject[]): PersonBasicFacts[] {
const byGroup = new Map<string, PersonFactClaim[]>();
for (const memory of memories) {
for (const claim of memory.personFactClaims?? []) {
const list = byGroup.get(claim.groupingKey)?? [];
list.push(claim);
byGroup.set(claim.groupingKey, list);
}
}
const out: PersonBasicFacts[] = [];
for (const [groupingKey, claims] of byGroup) {
const sorted = [...claims].sort(
(a, b) => Date.parse(a.statedAt) - Date.parse(b.statedAt) || Date.parse(a.recordedAt) - Date.parse(b.recordedAt) || (a.id < b.id? -1: 1)
);
const facts: ResolvedPersonFact[] = [];
const contestedKinds: PersonFactKind[] = [];
for (const kind of KIND_ORDER) {
const kindClaims = sorted.filter((c) => c.kind === kind);
if (kindClaims.length === 0) continue;
const { claim, contested} = foldKindClaims(kind, kindClaims);
if (contested) contestedKinds.push(kind);
if (claim) facts.push({ kind, text: personFactText(claim), claim});
}
// 生年月が分かれば年齢は渡さない（古い年齢を現在値と誤認させない。履歴はシートに残る）
const delivered = facts.some((f) => f.kind === "birth")? facts.filter((f) => f.kind!== "age"): facts;
let line = "";
for (const fact of delivered) {
const next = line? `${line}、${fact.text}`: fact.text;
if (next.length > PERSON_FACT_LIMITS.deliveryMaxChars) break;
line = next;
}
out.push({
groupingKey,
displayName: sorted[sorted.length - 1].displayName,
facts: delivered,
contestedKinds,
line,
});
}
return out;
}

/** 特定のgroupingKeyについてだけ基本事実ビューを取り出す。 */
export function computePersonBasicFactsFor(memories: MemoryObject[], groupingKey: string): PersonBasicFacts | undefined {
return computePersonBasicFacts(memories).find((f) => f.groupingKey === groupingKey);
}

// ---------------------------------------------------------------------------
// シート本文（読めるMarkdown＋機械可読JSON。People/二層方式の拡張）
// ---------------------------------------------------------------------------

/** 同じMemoryに一緒に現れた他の人物の呼び方（シートの関連リンク材料。推測では結ばない）。 */
export function relatedPersonNames(memories: MemoryObject[], groupingKey: string): string[] {
const names = new Set<string>();
for (const memory of memories) {
const claims = memory.personFactClaims?? [];
if (!claims.some((c) => c.groupingKey === groupingKey)) continue;
for (const mention of memory.personMentions?? []) {
if (mention.groupingKey!== groupingKey && mention.displayName) names.add(mention.displayName);
}
for (const claim of claims) {
if (claim.groupingKey!== groupingKey) names.add(claim.displayName);
}
}
return [...names].sort();
}

const SHEET_FACTS_OPEN = "<!-- tsumugi-person-basic-facts";
const SHEET_FACTS_CLOSE = "-->";
const linkName = (name: string) => name.replace(/[[\]|#^]/g, "").trim();

export interface PersonBasicFactsSheetInput {
displayName: string;
/** 本人が確定した同じ人物の呼び方（あれば）。 */
aliases?: string[];
facts: ResolvedPersonFact[];
contestedKinds?: PersonFactKind[];
/** 根拠の履歴（全claim。statedAt昇順で渡す）。 */
history: PersonFactClaim[];
/** 関連人物の呼び方（[[...]]リンクにする）。 */
relatedNames?: string[];
}

/**
* 人物基本事実シートの本文。読めるMarkdown（基本事実・根拠の履歴・関連人物への
* [[...]]リンク）と、機械可読JSON（HTMLコメント内のclaim一覧）の二層。
* People/*.md（personAlias.ts）と同じ方式で、所有・可視化・移植性のための表示である。
* アプリの配信はこの本文を解析しない（配信は意思遮断を通る構造化経路だけ。
* リンクを解析して配信に使うと遮断とfail-closedを迂回するため、v1では必須にしない）。
*/
export function renderPersonBasicFactsSheet(input: PersonBasicFactsSheetInput): string {
const aliases = (input.aliases?? []).filter((a) => a && a!== input.displayName);
const related = (input.relatedNames?? []).map(linkName).filter(Boolean);
const lines = [
`# ${input.displayName}`,
"",
...(aliases.length > 0? [`同じ人物として確定した呼び方：${[input.displayName,...aliases].join("、")}`, ""]: []),
"## 基本事実",
...(input.facts.length > 0
? input.facts.map((f) => `- ${f.text}`)
: ["- （まだ確定した基本事実はありません）"]),
...((input.contestedKinds?? []).length > 0
? [`- （食い違いがあり、確定していない項目：${(input.contestedKinds?? []).join("、")}）`]
: []),
"",
"## 根拠の履歴",
...(input.history.length > 0
? input.history.map((c) => `- ${jstYearMonthLabel(c.statedAt)} 「${c.quote}」`)
: ["- （根拠の記録はありません）"]),
"",
...(related.length > 0? ["## 関連",...related.map((n) => `- [[${n}]]`), ""]: []),
"この欄は読むためのものです。Tsumugiは下の記録（変更しないでください）から読み直します。",
"",
SHEET_FACTS_OPEN,
JSON.stringify(
input.history.map((c) => ({
id: c.id,
kind: c.kind,
...(c.ageYears!== undefined? { ageYears: c.ageYears}: {}),
...(c.ageMonths!== undefined? { ageMonths: c.ageMonths}: {}),
...(c.birthYearMonth!== undefined? { birthYearMonth: c.birthYearMonth}: {}),
...(c.grade!== undefined? { grade: c.grade}: {}),
...(c.affiliation!== undefined? { affiliation: c.affiliation}: {}),
quote: c.quote,
statedAt: c.statedAt,
sourceConversationId: c.sourceConversationId,
}))
),
SHEET_FACTS_CLOSE,
"",
];
return lines.join("\n");
}
