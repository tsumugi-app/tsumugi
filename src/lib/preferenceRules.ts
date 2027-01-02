/**
 * 希望ルール v1（本人の明示希望だけを「こういうとき、こうする」として保持する）。
 *
 * - 形成は会話ターンの決定的検出（継続表現＋依頼形が必須）。AI推測・LLM抽出では作らない。
 *   根拠発言（quote）と指示文（instruction）は本人の文をそのまま保持する（言い換えを保存しない）。
 * - 場面型（scene）は発言がトリガー語に一致したターンだけ、頻度型（daily）はホームの
 *   ボタンを本人が押したときだけ発動する。通知・常時プロンプト注入はしない。
 * - 保存は意思記録（profileWill）と同じ置き方（端末 settings＋Vault .tsumugi/preference-rules.json）。
 *   このモジュールは純粋関数だけを持つ（端末側は preferenceRulesDevice.ts）。
 * - 意思制御（will）が優先：遮断対象語を含むルールは発火・形成しない。意思が読めない間の
 *   停止は呼び出し側（chatContextAssembly）が担う。
 */
import { normalizeKey, normalizeText } from "./profile";
import type { ProfileWillRecord } from "./profileWill";

export type PreferenceRuleKind = "scene" | "daily";
export type PreferenceRuleStatus = "active" | "superseded" | "removed";

/** ルール経緯メモ（裏側のみ・ユーザーには見せない）。元の記録から作り直せる派生情報で、
 * 事実Memoryではない。物語系では創作のあらすじ、報告系では推移・傾向を持つ。 */
export interface RuleHistoryMemo {
  text: string;
  updatedAt: string;
  /** 最後に取り込んだ会話（同じ会話で何度も更新しないための目印） */
  lastConversationId?: string;
  /**
   * 材料にしたMemoryのID（由来）。材料が利用停止（ノート編集・削除・記憶するOFF等）
   * になったメモは配信・再利用しない。未記録（旧形式）のメモも由来不明として使わない。
   */
  sourceMemoryIds?: string[];
  /** 材料にした会話のID（由来）。会話が削除されたメモは配信・再利用しない。 */
  sourceConversationIds?: string[];
}

export interface PreferenceRule {
  id: string;
  kind: PreferenceRuleKind;
  /** 決定的に作る短い名前。似たルール判定など内部の同一性に使う */
  title: string;
  /** 本人が付けた表示名（ホームのボタン・一覧の見出し）。内容・頻度・判定は変えない */
  displayTitle?: string;
  /** 以前の表示名（改名前に始めた会話の発動文で継続判定が切れないため） */
  previousDisplayTitles?: string[];
  /** 本人の指示文（トリガー表現を除いた本人の文そのまま） */
  instruction: string;
  /** 場面型の発火条件（発言に含まれれば発火）。空ならボタン発動のみ */
  triggerTerms: string[];
  /** 根拠になった本人の発言（逐語） */
  quote: string;
  sourceConversationId?: string;
  createdAt: string;
  updatedAt: string;
  enabled: boolean;
  status: PreferenceRuleStatus;
  /** 頻度型の最終実施日（YYYY-MM-DD、午前4時区切り）。同日は再表示しない */
  lastDoneDate?: string;
  /** 頻度型の直近実施時のAI応答（同日再実行時に同じ内容を再表示するため） */
  lastDoneReply?: string;
  /** 加算フィールド。旧版は未知フィールドとして無視する（Markdown形式は変えない） */
  historyMemo?: RuleHistoryMemo;
  schemaVersion: 1;
}

export interface PreferenceRulesState {
  version: 1;
  rules: PreferenceRule[];
  /** Vault未選択等で保存できない状態（読み取り専用の目印。保存形式には含めない）。 */
  persistenceAvailable?: boolean;
}

export const PREFERENCE_RULE_LIMITS = {
  /** 有効ルール（active）の上限。制御の積み重ねに戻らないための歯止め */
  activeMax: 12,
  quoteMax: 200,
  instructionMax: 160,
  titleMax: 24,
  triggerTermsMax: 6,
  /** 配信する1行の上限（サーバー側でも再検証する） */
  deliveryLineMax: 320,
  historyMemoMax: 600,
  lastDoneReplyMax: 4000,
  previousDisplayTitlesMax: 8,
} as const;

export function emptyPreferenceRulesState(): PreferenceRulesState {
  return { version: 1, rules: [] };
}

// ---------------------------------------------------------------------------
// 形成判定（決定的・fail-closed）
// ---------------------------------------------------------------------------

/** 継続を表す表現。これが無い単発依頼はルール化しない。
 * 「伝えていくので〜もらいたい」型の、自分の継続行動を前提にした希望も継続表現として扱う。 */
const CONTINUATION =
  /ルール化|次から|今後|これから|いつも|毎回|毎日|1日1回|一日一回|毎朝|毎晩|毎週|伝えていく|報告していく|送っていく|続けていく|記録していく|話していく|書いていく/;
/** 依頼形。継続表現だけ（「いつもありがとう」等）は拾わない。 */
const REQUEST_FORM =
  /してほしい|して欲しい|してください|して下さい|お願い|してね|してよ|して$|して。|返して|作って|創って|聞かせて|教えて|言って|出して|混ぜて|もらいたい|いただきたい|頂きたい|ほしい|欲しい/;
/** 迷い・仮定・他者発言の引用・否定・撤回は形成しない。 */
const EXCLUDE =
  /かも|もし|仮に|って言ってた|と言ってた|と言われた|って言われた|と言っていた|って言っていた|と言ってる|って言ってる|ほしくない|欲しくない|してほしくない|もらいたくない|いただきたくない|しないで|やめて|止めて|なくていい|いらない|冗談|想像|例えば|たとえば/;
/** 「これをルール化したい」型：内容は直前の本人の希望発言を指す指示表現。 */
const REFERENTIAL_RULEIZE =
  /^(?:これ|それ|この形|このやり方|この内容)?を?(?:ルール化|ルールに)(?:したい|してほしい|して欲しい|してください|して下さい|してね|してよ|して|お願いします?)?[。！!]?$/;
const DAILY_PATTERN = /1日1回|一日一回|毎日|毎朝|毎晩/;
/**
 * 既存ルールの訂正・置き換えの明示。これが無い新しい希望は、似ていても併用する。
 * 「この文章の誤字を訂正して」のような通常の訂正依頼を拾わないよう、訂正の対象が
 * ルール（または前のやり方・形）であること、あるいは「月初めじゃなくて週初めに
 * 訂正して」のように直前の指定そのものを直す言い方であることを要求する。
 */
const EXPLICIT_CORRECTION =
  /ルール[^。]{0,12}?(?:訂正|修正|変更|変えて|直して|置き換えて|やめて)|(?:訂正|修正|変更)して[^。]{0,16}?ルール|(?:前の|今の|今までの|さっきの)(?:ルール|やり方|形|希望|設定)?を(?:変えて|直して|置き換えて|やめて|訂正して|修正して)|(?:じゃなくて|ではなく)[^を。]{0,20}?に(?:訂正|修正)して/;

/** 場面型トリガー語の既知語彙（発言への出現で発火させる話題語）。 */
const TOPIC_LEXICON = [
  "体重", "トレーニング", "筋トレ", "ランニング", "歩数", "血圧", "食事", "睡眠", "仕事",
  "勉強", "読書", "相談", "愚痴", "日記", "振り返り", "目標", "家計", "買い物", "料理",
  "子供", "家族", "体調", "疲れ", "ストレス", "アイデア", "文章", "コード", "英語",
];

export interface PreferenceRuleCandidate {
  kind: PreferenceRuleKind;
  title: string;
  instruction: string;
  triggerTerms: string[];
  quote: string;
  /**
   * 本人が既存ルールの訂正・置き換えを明示したか（「訂正して」「前のルールを
   * 変えて」等）。true のときだけ似た既存ルールを置き換える。明示が無ければ
   * 似たルールでも併用する（月目標と週目標のように周期違いを潰さないため。
   * 2027-01-01 オーナー決定）。
   */
  replacesExisting?: boolean;
}

function extractTriggerTerms(text: string): string[] {
  const terms: string[] = [];
  const push = (term: string) => {
    const t = term.trim();
    if (t.length >= 2 && t.length <= 12 && !terms.includes(t)) terms.push(t);
  };
  for (const word of TOPIC_LEXICON) if (text.includes(word)) push(word);
  // 「体重の報告」「〜と言ったら」「〜のとき」型の場面表現
  for (const m of text.matchAll(/([一-龯ぁ-んァ-ヶー]{2,10}?)(?:の報告|を報告|と言ったら|って言ったら|のとき|の時|たら|れば)/g)) {
    const head = m[1].replace(/^(?:次から|今後|これから|いつも|毎回|毎日|私が|僕が|俺が|自分が)/, "");
    if (head && !/^(?:し|言|話|書|送|出|返|作|聞|教)/.test(head)) push(head);
  }
  for (const m of text.matchAll(/「([^」]{2,12})」/g)) push(m[1]);
  return terms.slice(0, PREFERENCE_RULE_LIMITS.triggerTermsMax);
}

function deriveTitle(kind: PreferenceRuleKind, instruction: string, triggerTerms: string[]): string {
  if (/物語|お話|ストーリー/.test(instruction)) return kind === "daily" ? "今日の物語" : "物語";
  if (triggerTerms.length > 0) return triggerTerms.slice(0, 2).join("・").slice(0, PREFERENCE_RULE_LIMITS.titleMax);
  const head = instruction.replace(/[、。].*$/, "").trim();
  return (head || "マイルール").slice(0, PREFERENCE_RULE_LIMITS.titleMax);
}

function buildCandidate(text: string, quote: string, replacesExisting = EXPLICIT_CORRECTION.test(text)): PreferenceRuleCandidate | null {
  const kind: PreferenceRuleKind = DAILY_PATTERN.test(text) ? "daily" : "scene";
  const instruction = text
    .replace(/(?:前の|今の|今までの|さっきの)?ルールを?(?:訂正|修正|変更)(?:して|したい)?[、,]?/g, "")
    .replace(/ルール化して(ほしい|ください|ね|よ)?[。]?/g, "")
    .replace(/^(?:次から|今後|これからは?|いつも|毎回|毎日|毎朝|毎晩|毎週|1日1回|一日一回)[、,]?/, "")
    .replace(/[、,]\s*(?:次から|今後|これからは?|いつも|毎回|毎日|1日1回|一日一回)/g, "、")
    .replace(/。$/, "")
    .trim()
    .slice(0, PREFERENCE_RULE_LIMITS.instructionMax);
  if (instruction.length < 4) return null;
  const triggerTerms = kind === "scene" ? extractTriggerTerms(text) : [];
  return {
    kind,
    title: deriveTitle(kind, instruction, triggerTerms),
    instruction,
    triggerTerms,
    quote: quote.slice(0, PREFERENCE_RULE_LIMITS.quoteMax),
    ...(replacesExisting ? { replacesExisting: true } : {}),
  };
}

/** 「これをルール化したい」のように、内容を直前の合意に委ねる指示表現かどうか。 */
export function isReferentialRuleizeRequest(rawText: string): boolean {
  const text = normalizeText(rawText);
  return !!text && !/[？?]$/.test(text) && !EXCLUDE.test(text) && REFERENTIAL_RULEIZE.test(text);
}

/**
 * 本人の発言が「継続的な希望の明示」かどうかを決定的に判定する。
 * 継続表現＋依頼形が揃い、除外表現が無い場合だけ候補を返す（それ以外は null）。
 * 「これをルール化したい」型は、同じ会話の直前の本人発言（previousUserTexts、新しい順に
 * 遡って最大4件）から希望の内容を探し、その発言を指示文・根拠として候補を作る。
 * 内容が特定できなければ null（fail-closed。AIの提案文は指示文にしない）。
 */
export function detectPreferenceRuleCandidate(
  rawText: string,
  context?: { previousUserTexts?: readonly string[] }
): PreferenceRuleCandidate | null {
  const text = normalizeText(rawText);
  if (!text || text.length > 400) return null;
  if (/[？?]$/.test(text)) return null;
  if (EXCLUDE.test(text)) return null;
  if (REFERENTIAL_RULEIZE.test(text)) {
    const previous = (context?.previousUserTexts ?? []).slice(-4).reverse();
    for (const rawPrevious of previous) {
      const source = normalizeText(rawPrevious);
      if (!source || source.length > 400 || /[？?]$/.test(source) || EXCLUDE.test(source)) continue;
      // 指示表現そのもの（「この内容をルール化してほしい」等）は内容ではないので飛ばし、さらに遡る
      if (REFERENTIAL_RULEIZE.test(source)) continue;
      // 希望らしい依頼形を含む本人の発言だけを内容として採る（単なる報告・雑談は採らない）
      if (!REQUEST_FORM.test(source)) continue;
      const candidate = buildCandidate(source, `${source}／${text}`, EXPLICIT_CORRECTION.test(text) || EXPLICIT_CORRECTION.test(source));
      if (candidate) return candidate;
    }
    return null;
  }
  if (!REQUEST_FORM.test(text)) return null;
  if (!CONTINUATION.test(text) && !EXPLICIT_CORRECTION.test(text)) return null;
  return buildCandidate(text, text);
}

// ---------------------------------------------------------------------------
// 状態の操作（追加・置き換え・オンオフ・削除・実施記録）
// ---------------------------------------------------------------------------

export function activeRules(state: PreferenceRulesState): PreferenceRule[] {
  return state.rules.filter((r) => r.status === "active");
}

function sameScene(a: PreferenceRule, candidate: PreferenceRuleCandidate): boolean {
  if (a.kind !== candidate.kind) return false;
  if (a.kind === "daily") return normalizeKey(a.title) === normalizeKey(candidate.title);
  return a.triggerTerms.some((t) => candidate.triggerTerms.includes(t));
}

/**
 * 置き換え対象：本人が訂正を明示したときだけ、似た場面の既存ルールを返す。
 * 明示が無ければ空（似たルールは併用する）。
 */
/** 似た場面の既存ルール（訂正の明示の有無によらない）。二択確認の対象判定に使う。 */
export function preferenceRuleSimilarRules(
  state: PreferenceRulesState,
  candidate: PreferenceRuleCandidate
): PreferenceRule[] {
  return activeRules(state).filter((r) => sameScene(r, candidate));
}

export function preferenceRuleReplacementTargets(
  state: PreferenceRulesState,
  candidate: PreferenceRuleCandidate
): PreferenceRule[] {
  if (!candidate.replacesExisting) return [];
  return activeRules(state).filter((r) => sameScene(r, candidate));
}

/** 上限判定：明示訂正の置き換えで有効件数が増えない場合は上限でも追加できる。 */
export function preferenceRuleWouldExceedCap(
  state: PreferenceRulesState,
  candidate: PreferenceRuleCandidate
): boolean {
  const active = activeRules(state);
  const superseded = preferenceRuleReplacementTargets(state, candidate);
  return active.length - superseded.length >= PREFERENCE_RULE_LIMITS.activeMax;
}

export type AddRuleResult =
  | { ok: true; state: PreferenceRulesState; rule: PreferenceRule; supersededIds: string[] }
  | { ok: false; reason: "duplicate" | "cap" };

export function addPreferenceRule(
  state: PreferenceRulesState,
  candidate: PreferenceRuleCandidate,
  meta: { newId: () => string; now: string; sourceConversationId?: string }
): AddRuleResult {
  const active = activeRules(state);
  if (active.some((r) => normalizeKey(r.instruction) === normalizeKey(candidate.instruction))) {
    return { ok: false, reason: "duplicate" };
  }
  const superseded = preferenceRuleReplacementTargets(state, candidate);
  if (active.length - superseded.length >= PREFERENCE_RULE_LIMITS.activeMax) {
    return { ok: false, reason: "cap" };
  }
  const rule: PreferenceRule = {
    id: meta.newId(),
    kind: candidate.kind,
    title: candidate.title,
    instruction: candidate.instruction,
    triggerTerms: candidate.triggerTerms,
    quote: candidate.quote,
    ...(meta.sourceConversationId ? { sourceConversationId: meta.sourceConversationId } : {}),
    createdAt: meta.now,
    updatedAt: meta.now,
    enabled: true,
    status: "active",
    schemaVersion: 1,
  };
  const supersededIds = superseded.map((r) => r.id);
  return {
    ok: true,
    rule,
    supersededIds,
    state: {
      version: 1,
      rules: [
        ...state.rules.map((r) =>
          supersededIds.includes(r.id) ? { ...r, status: "superseded" as const, enabled: false, updatedAt: meta.now } : r
        ),
        rule,
      ],
    },
  };
}

export function setPreferenceRuleEnabled(state: PreferenceRulesState, id: string, enabled: boolean, now: string): PreferenceRulesState {
  return {
    version: 1,
    rules: state.rules.map((r) => (r.id === id && r.status === "active" ? { ...r, enabled, updatedAt: now } : r)),
  };
}

/** 表示名（本人が変えた名前があればそれ、無ければ自動の名前）。 */
export function preferenceRuleDisplayTitle(rule: Pick<PreferenceRule, "title" | "displayTitle">): string {
  return rule.displayTitle?.trim() || rule.title;
}

/**
 * 表示名だけを変える（2027-01-02 オーナー希望）。
 * 内容・頻度・場面・実施記録・内部の名前（title）は変えないので、似たルール
 * 判定や継続判定の土台は動かない。空にすると自動の名前へ戻る。
 * 有効なルールだけが対象（置き換え済み・削除済みは変えない）。
 */
export function renamePreferenceRule(state: PreferenceRulesState, id: string, displayTitle: string, now: string): PreferenceRulesState {
  const name = displayTitle.replace(/\s+/g, " ").trim().slice(0, PREFERENCE_RULE_LIMITS.titleMax).trim();
  // 他の有効ルールの名前（自動・表示・以前の表示）と重なる改名は、発動文が衝突して
  // 継続判定がどちらのルールか決められなくなるため受け付けない（現状維持）。
  if (name && state.rules.some((r) => r.id !== id && r.status === "active" && [r.title, r.displayTitle ?? "", ...(r.previousDisplayTitles ?? [])].includes(name))) {
    return state;
  }
  return {
    version: 1,
    rules: state.rules.map((r) => {
      if (r.id !== id || r.status !== "active") return r;
      const previous = [...new Set([...(r.previousDisplayTitles ?? []), ...(r.displayTitle && r.displayTitle !== name ? [r.displayTitle] : [])])]
        .filter((t) => t !== name && t !== r.title)
        .slice(-PREFERENCE_RULE_LIMITS.previousDisplayTitlesMax);
      const aliases = previous.length ? { previousDisplayTitles: previous } : {};
      if (!name || name === r.title) {
        const rest = { ...r };
        delete rest.displayTitle;
        delete rest.previousDisplayTitles;
        return { ...rest, ...aliases, updatedAt: now };
      }
      return { ...r, displayTitle: name, ...aliases, updatedAt: now };
    }),
  };
}

/** 削除は tombstone として残す（同期・復元で復活させない。意思記録と同じ）。 */
export function removePreferenceRule(state: PreferenceRulesState, id: string, now: string): PreferenceRulesState {
  return {
    version: 1,
    rules: state.rules.map((r) => (r.id === id && r.status !== "removed" ? { ...r, status: "removed" as const, enabled: false, updatedAt: now } : r)),
  };
}

export function setRuleHistoryMemo(state: PreferenceRulesState, id: string, memo: RuleHistoryMemo): PreferenceRulesState {
  return {
    version: 1,
    rules: state.rules.map((r) =>
      r.id === id && r.status === "active"
        ? { ...r, historyMemo: { ...memo, text: memo.text.slice(0, PREFERENCE_RULE_LIMITS.historyMemoMax) }, updatedAt: memo.updatedAt }
        : r
    ),
  };
}

export function markPreferenceRuleDone(state: PreferenceRulesState, id: string, date: string, now: string, reply?: string): PreferenceRulesState {
  return {
    version: 1,
    rules: state.rules.map((r) => (r.id === id && r.kind === "daily" ? { ...r, lastDoneDate: date, ...(reply?.trim() ? { lastDoneReply: reply.slice(0, PREFERENCE_RULE_LIMITS.lastDoneReplyMax) } : {}), updatedAt: now } : r)),
  };
}

/** 同日に実施済みの頻度型を再度押したときの再表示文。新規生成は本人の明示選択後だけ。 */
export function preferenceRuleRepeatText(rule: Pick<PreferenceRule, "kind" | "lastDoneDate" | "lastDoneReply">, today: string): string | null {
  if (rule.kind !== "daily" || rule.lastDoneDate !== today) return null;
  const previous = rule.lastDoneReply?.trim();
  return previous
    ? `今日はもうやったよ。前回のはこれだね。\n\n${previous}\n\nそれでも新しくやる？`
    : "今日はもうやったよ。それでも新しくやる？";
}
export const PREFERENCE_RULE_REPEAT_LABELS = { again: "新しくやる", cancel: "やめる" } as const;

/** ホームのルールボタン1件。頻度型で今日分を実施済みなら doneToday（薄く表示）。 */
export interface HomeRuleButton {
  rule: PreferenceRule;
  doneToday: boolean;
}

/**
 * ホームのボタンに出すルール（有効・オン）。
 * 頻度型も実施後に消さない（オーナー決定 2026-12-28）：消えると使う人に理由が
 * 分からず、天気のように同日に何度も確認したいルールも再起動できない。
 * 実施済みは doneToday として薄く示し、押せば再起動できる。翌日（午前4時
 * 境界を過ぎた日）には通常表示に戻る。
 */
export function homeRuleButtons(state: PreferenceRulesState, today: string): HomeRuleButton[] {
  return activeRules(state)
    .filter((r) => r.enabled)
    .map((rule) => ({ rule, doneToday: rule.kind === "daily" && rule.lastDoneDate === today }));
}

/**
 * ルールボタンで発動した送信が失敗・中断したとき、再試行でも同じルールを
 * 渡せるよう、発動中のルールを会話に紐付けて保持する（タブ内のみ・保存しない）。
 * 応答が正常に保存されたら呼び出し側が消す。別の会話の再試行には渡さない。
 */
export interface PendingPreferenceRuleActivation {
  conversationId: string;
  ruleId: string;
}

export function retryActivatedPreferenceRuleId(
  pending: PendingPreferenceRuleActivation | null,
  conversationId: string
): string | undefined {
  return pending && pending.conversationId === conversationId ? pending.ruleId : undefined;
}

/**
 * ホームのルールボタンは日付（午前4時区切り）に依存するため、最後に読み込んだ
 * 日付と今日が違えば読み直す。開きっぱなしで日付境界を跨いでも、実施済みの
 * 頻度型ボタンが翌日分として通常表示に戻るようにするため。
 */
export function homeRulesDateChanged(lastRefreshedDate: string | null, today: string): boolean {
  return lastRefreshedDate !== null && lastRefreshedDate !== today;
}

/** 根拠発言にだけあっても情報にならない、形成表現・頻度表現の内容語。 */
const QUOTE_NON_INFO_TERMS = new Set([
  "ルール化", "ルール", "化", "毎朝", "毎日", "毎晩", "毎週", "毎回", "次", "今後", "一日一回",
]);

/**
 * ルールカードで根拠発言（quote）を出す価値があるか。
 * 指示文は根拠発言から「ルール化して」「毎朝」等の形成・頻度表現を除いて
 * 作るため、そのまま並べるとほぼ同じ文が2回出る（オーナー指摘 2026-12-28）。
 * 根拠にだけある内容語（漢字・カタカナ・英数字の連なり）が形成・頻度表現
 * 以外に残るときだけ、固有の情報として出す。保存・発動には影響しない表示判定。
 */
export function preferenceRuleQuoteAddsInfo(
  rule: Pick<PreferenceRule, "instruction" | "quote">
): boolean {
  const quote = rule.quote.trim();
  if (!quote) return false;
  const instructionKey = normalizeKey(rule.instruction);
  const terms = quote.match(/[一-龯々]+|[ァ-ヶー]+|[A-Za-z0-9]+/g) ?? [];
  return terms.some(
    (term) => !QUOTE_NON_INFO_TERMS.has(term) && !instructionKey.includes(normalizeKey(term))
  );
}

// ---------------------------------------------------------------------------
// 意思制御との関係・配信選定
// ---------------------------------------------------------------------------

/** 遮断対象語（話題範囲の targetTerms／明示拒否・撤回の anchorTerms）を含むルールは発火・形成しない。
 * 前提パネルの反映スイッチ（refuse-use）は前提のみに効くため、ルールには連動しない。 */
export function ruleBlockedByWill(
  rule: Pick<PreferenceRule, "title" | "instruction" | "quote" | "triggerTerms"> & { displayTitle?: string; previousDisplayTitles?: string[] },
  willRecords: readonly ProfileWillRecord[]
): boolean {
  const haystack = normalizeKey([rule.title, rule.displayTitle ?? "", ...(rule.previousDisplayTitles ?? []), rule.instruction, rule.quote, ...rule.triggerTerms].join(" "));
  if (!haystack) return false;
  for (const record of willRecords) {
    if (record.status !== "active" || record.kind === "refuse-use") continue;
    const terms = [...(record.targetTerms ?? []), ...record.anchorTerms];
    for (const term of terms) {
      const key = normalizeKey(term);
      if (key.length >= 2 && haystack.includes(key)) return true;
    }
  }
  return false;
}

/**
 * トリガー語に対する「数値報告」の含意パターン。報告文は話題語を含まないことが多い
 * （「74.2キロ」だけ）。既知の単位つき数値だけを決定的に拾う（推測で広げない）。
 */
const NUMERIC_REPORT_PATTERNS: ReadonlyArray<{ term: string; pattern: RegExp }> = [
  { term: "体重", pattern: /\d{2,3}(?:\.\d+)?\s*(?:キロ|kg|ｋｇ)(?![先メートル])/i },
  { term: "血圧", pattern: /\d{2,3}\s*[/／]\s*\d{2,3}/ },
  { term: "歩数", pattern: /\d[\d,]*\s*歩/ },
];

/** 発言がルールの場面に当たるか（トリガー語一致、または数値報告パターン一致）。 */
export function ruleSceneMatchesText(
  rule: Pick<PreferenceRule, "triggerTerms">,
  text: string
): boolean {
  if (rule.triggerTerms.some((t) => t && text.includes(t))) return true;
  return NUMERIC_REPORT_PATTERNS.some(
    ({ term, pattern }) => rule.triggerTerms.includes(term) && pattern.test(text)
  );
}

/**
 * 発言に一致する場面型ルールを最大1件選ぶ（一致語が多いもの、同点なら新しいもの）。
 * オフ・置き換え済み・削除済み・意思遮断・トリガー語なしは発火しない。
 */
export function selectSceneRule(
  text: string,
  rules: readonly PreferenceRule[],
  willRecords: readonly ProfileWillRecord[]
): PreferenceRule | null {
  const normalized = normalizeText(text);
  let best: { rule: PreferenceRule; hits: number } | null = null;
  for (const rule of rules) {
    if (rule.kind !== "scene" || rule.status !== "active" || !rule.enabled) continue;
    if (rule.triggerTerms.length === 0) continue;
    if (ruleBlockedByWill(rule, willRecords)) continue;
    const hits =
      rule.triggerTerms.filter((t) => normalized.includes(t)).length +
      (ruleSceneMatchesText(rule, normalized) &&
      !rule.triggerTerms.some((t) => normalized.includes(t))
        ? 1
        : 0);
    if (hits === 0) continue;
    if (!best || hits > best.hits || (hits === best.hits && rule.createdAt > best.rule.createdAt)) {
      best = { rule, hits };
    }
  }
  return best?.rule ?? null;
}

/**
 * 同じ会話の中で継続しているルール（ルールボタンから入った会話の後続ターン）。
 *
 * 背景（2026-12-23 実機サンプル）：体重ルールの会話で経緯由来に正しく触れたのに、
 * トリガー語の無い次ターン（「戻らない。咳が出る。」）ではルールも経緯も配信されず、
 * モデルが自分の前言を「今見えているやり取りでは確認できなかった」と取り消した。
 * ルールボタンから入ったら、その会話の中では一つの会話として成立させるため、
 * 発動文（preferenceRuleActivationText、または表示名変更前の旧発動文
 * 「『…』のルールでお願いします」と完全一致する本人発言）がこの会話にある
 * 間は、後続ターンでも同じルールを発火させる。会話を終えれば終わる。
 * 旧発動文も受けるのは、更新前に始めた会話を再開しても継続が切れないため。
 * - 場面一致だけで始まった会話には広げない（通常会話がルール会話化しないため）。
 * - 発動文が複数のルールに一致する（物語の定型文など）場合は特定できないので継続しない。
 * - オフ・置き換え済み・削除済み・意思遮断のルールは継続しない。
 */
export function continuingRuleFromTurns(
  previousUserTexts: readonly string[],
  rules: readonly PreferenceRule[],
  willRecords: readonly ProfileWillRecord[]
): PreferenceRule | null {
  const texts = new Set(previousUserTexts.map((t) => t.trim()).filter(Boolean));
  if (texts.size === 0) return null;
  const matches = rules.filter(
    (rule) =>
      rule.status === "active" &&
      rule.enabled &&
      !ruleBlockedByWill(rule, willRecords) &&
      preferenceRuleActivationTexts(rule).some((text) => texts.has(text))
  );
  return matches.length === 1 ? matches[0] : null;
}

// ---------------------------------------------------------------------------
// 配信文（1行だけ渡す。常時注入しない）
// ---------------------------------------------------------------------------

const STORY_GUARD =
  "今日分として、渡された過去の文脈にある本人の出来事を少し混ぜた短い物語を創作する。創作であることを冒頭で明示し、実在の出来事として断定しない。渡されていない個人の事実を作らない。物語自体は事実の記録ではない。";

/**
 * 配信行はサーバー側で320文字に切り詰められる。必須の指示を先頭に置き、
 * 根拠発言などの詳細は残りの文字数に収めることで、長い希望や似たルールの
 * 多さで確認・二択の指示そのものが消えないようにする。
 */
function boundedPreferenceRuleLine(essential: string, detail: string): string {
  const max = PREFERENCE_RULE_LIMITS.deliveryLineMax;
  if (!detail) return essential.slice(0, max);
  const prefix = `${essential} 本人の希望：「`;
  const suffix = "」。";
  const budget = max - prefix.length - suffix.length;
  if (budget <= 0) return essential.slice(0, max);
  const boundedDetail =
    detail.length <= budget ? detail : `${detail.slice(0, Math.max(0, budget - 1))}…`;
  return `${prefix}${boundedDetail}${suffix}`;
}

function ruleTitlesLabel(titles: readonly string[]): string {
  const first = (titles[0] ?? "既存").slice(0, PREFERENCE_RULE_LIMITS.titleMax);
  return titles.length > 1 ? `「${first}」など${titles.length}件` : `「${first}」`;
}

export function preferenceRuleDeliveryLine(
  rule: Pick<PreferenceRule, "kind" | "instruction">,
  mode: "scene" | "activated"
): string {
  const instruction = rule.instruction.slice(0, PREFERENCE_RULE_LIMITS.instructionMax);
  const base = `マイルール（本人が以前に明示した関わり方）：「${instruction}」`;
  if (rule.kind === "daily" && /物語|お話|ストーリー/.test(instruction)) return `${base}。${STORY_GUARD}`;
  return mode === "activated"
    ? `${base}。本人がホームのボタンでこのルールを選んだので、この希望に沿って応答する。`
    : `${base}。今回の発言がその場面に当たるので、この希望に沿って応答する。`;
}

export function preferenceRuleCreatedLine(
  candidate: PreferenceRuleCandidate,
  replacedTitles: readonly string[] = []
): string {
  const title = candidate.title.slice(0, PREFERENCE_RULE_LIMITS.titleMax);
  const replaced =
    replacedTitles.length > 0
      ? `既存の${ruleTitlesLabel(replacedTitles)}のルールは置き換え済みになることも伝える。`
      : "";
  const essential =
    `マイルールとして保存される見込み。応答の中で1行だけ「${title}のマイルールで覚えますね。` +
    `一覧からいつでも止められます」のように言い直して確認する。${replaced}長く説明しない。`;
  return boundedPreferenceRuleLine(essential, candidate.quote);
}

export function preferenceRuleAlreadyLine(candidate: PreferenceRuleCandidate): string {
  const title = candidate.title.slice(0, PREFERENCE_RULE_LIMITS.titleMax);
  return `本人は継続的な希望を明示したが、同じ内容のマイルール（「${title}」）は既に保存されている。新たに保存されるわけではないので、応答の中で1行だけ「そのマイルールはもう覚えています。一覧からいつでも止められます」のように伝える。長く説明しない。`;
}

export function preferenceRuleUnresolvedLine(): string {
  return `本人は「これをルール化したい」と言ったが、マイルールの内容を直前の本人の発言から特定できなかったため、今回は保存されない。保存したとは言わず、どんなときに何をしてほしいかを1行で聞き返す。`;
}

export function preferenceRuleCapLine(): string {
  return `本人は継続的な希望を明示したが、マイルールが上限（${PREFERENCE_RULE_LIMITS.activeMax}件）に達しているため今回は保存されない。ホーム右上の丸いボタンから開く「マイルール」で整理すれば追加できることを1行で伝える。保存したとは言わない。`;
}

/**
 * ルール化の確定は、会話の中で誘導する選択肢だけで行う（2027-01-01 オーナー決定）。
 * 入口は会話のまま（「次からこうして」）で、候補が検出されたらまず
 * 「こういうマイルールとして保存しますか？」と確認し、本人が選択肢を選んだ
 * ときだけ保存する。自由文の答え（「置き換えて」「置き換えてほしくない」
 * 「置き換えるとどうなる？」等）を確定として読む判定は、否定・質問・説明要求の
 * 穴が次々に出たため廃止した。選択肢ボタンはラベルそのものを本人の発言として
 * 送るので、ここではラベルの完全一致だけを受ける。ただしラベルだけでは
 * 確定にしない：確認が正常に提示された状態（候補＋選択肢）を画面が保持し、
 * その状態があるときだけ選択を受け付ける。候補ターンの失敗・空返信・中断で
 * 確認が出なかった場合や再読み込み後にラベルを送っても保存されない。
 */
export type PreferenceRuleConfirmationChoice = "create" | "coexist" | "replace" | "cancel";

export const PREFERENCE_RULE_CHOICE_LABELS: Record<PreferenceRuleConfirmationChoice, string> = {
  create: "保存する",
  coexist: "新しく追加する",
  replace: "既存を置き換える",
  cancel: "やめる",
};

/** 似た既存ルールがあるときは追加／置き換え／やめる、無いときは保存／やめる。 */
export function preferenceRuleConfirmationChoices(
  similarCount: number
): PreferenceRuleConfirmationChoice[] {
  return similarCount > 0 ? ["coexist", "replace", "cancel"] : ["create", "cancel"];
}

/** 選択肢ラベルの完全一致だけを確定として読む（末尾の句点だけ許す）。 */
export function detectPreferenceRuleChoice(
  rawText: string
): PreferenceRuleConfirmationChoice | null {
  const text = normalizeText(rawText).replace(/。$/, "");
  for (const [choice, label] of Object.entries(PREFERENCE_RULE_CHOICE_LABELS)) {
    if (text === label) return choice as PreferenceRuleConfirmationChoice;
  }
  return null;
}

/** 正常に提示された確認の状態（端末内のみ。画面が保持し、選択ターンで渡す）。 */
export interface PreferenceRulePresentedConfirmation {
  candidate: PreferenceRuleCandidate;
  choices: PreferenceRuleConfirmationChoice[];
}

/**
 * 選択肢への答えを、正常に提示された確認に結び付けて解決する。
 * 提示状態が無い（確認が出なかった・再読み込み後・別の発言で消えた）場合は
 * ラベルが完全一致しても確定にしない。提示した選択肢に無い答えも確定にしない。
 * 重複・上限・意思遮断は保存直前に組み立て側で再確認する。
 */
export function resolvePreferenceRuleChoice(
  presented: PreferenceRulePresentedConfirmation | null | undefined,
  rawText: string
): { choice: PreferenceRuleConfirmationChoice; candidate: PreferenceRuleCandidate } | null {
  if (!presented) return null;
  const choice = detectPreferenceRuleChoice(rawText);
  if (!choice || !presented.choices.includes(choice)) return null;
  return { choice, candidate: presented.candidate };
}

export function preferenceRuleConfirmationLine(
  candidate: PreferenceRuleCandidate,
  similarTitles: readonly string[]
): string {
  const title = candidate.title.slice(0, PREFERENCE_RULE_LIMITS.titleMax);
  const similar =
    similarTitles.length > 0
      ? `似た既存ルール${ruleTitlesLabel(similarTitles)}があることも伝える。`
      : "";
  const essential =
    `マイルールの候補が検出されたが、まだ保存されない。応答の中で1行だけ` +
    `「${title}のマイルールとして保存しますか？」と聞き、画面の選択肢から` +
    `選んでもらう。${similar}保存したとは言わない。長く説明しない。`;
  return boundedPreferenceRuleLine(essential, candidate.quote);
}

export function preferenceRuleCancelledLine(): string {
  return `本人はマイルールの保存を選ばなかったため、今回は保存されない。保存したとは言わず、1行だけ短く受け止める。長く説明しない。`;
}

/** ルールボタンで送る本人の一言（既存の会話開始経路に乗せる）。 */
export function preferenceRuleActivationText(rule: Pick<PreferenceRule, "kind" | "title" | "instruction"> & { displayTitle?: string }): string {
  if (/物語|お話|ストーリー/.test(rule.instruction)) return "今日の物語を聞かせて";
  return `「${preferenceRuleDisplayTitle(rule)}」のマイルールでお願いします`;
}

/**
 * 継続判定で発動文として認める文（新旧両方）。
 * 表示名を「マイルール」に変える前の会話には旧発動文
 * 「『…』のルールでお願いします」が保存されているため、再開時に
 * ルール指示と履歴が切れないよう旧文も完全一致で受ける。
 * 物語系の定型文は新旧で同じなので1件だけ返す。
 */
export function preferenceRuleActivationTexts(
  rule: Pick<PreferenceRule, "kind" | "title" | "instruction"> & { displayTitle?: string; previousDisplayTitles?: string[] }
): string[] {
  const current = preferenceRuleActivationText(rule);
  if (/物語|お話|ストーリー/.test(rule.instruction)) return [current];
  // 名前を変える前・表示名変更前の発動文でも継続が切れないよう、自動の名前の文も受ける
  const names = [preferenceRuleDisplayTitle(rule), rule.title, ...(rule.previousDisplayTitles ?? [])];
  return [...new Set([current, ...names.flatMap((n) => [`「${n}」のマイルールでお願いします`, `「${n}」のルールでお願いします`])])];
}

/** サーバー側の再検証：形・件数・長さだけ守る。不正なら空（従来プロンプトと同一）。 */
export function sanitizePreferenceRuleLines(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const lines: string[] = [];
  for (const item of input.slice(0, 2)) {
    if (typeof item !== "string") continue;
    const line = item.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, PREFERENCE_RULE_LIMITS.deliveryLineMax);
    if (line) lines.push(line);
  }
  return lines;
}

export function buildPreferenceRuleSection(lines: readonly string[]): string {
  if (lines.length === 0) return "";
  return `\n\n## 本人のマイルール\n\n${lines.map((l) => `- ${l}`).join("\n")}`;
}

// ---------------------------------------------------------------------------
// 保存形式（parse / serialize / merge）。読めないものは黙って捨てず数える。
// ---------------------------------------------------------------------------

function isValidIso(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

function parseRule(raw: unknown): PreferenceRule | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || !r.id) return null;
  if (r.kind !== "scene" && r.kind !== "daily") return null;
  if (typeof r.title !== "string" || !r.title) return null;
  if (r.displayTitle !== undefined && typeof r.displayTitle !== "string") return null;
  if (r.previousDisplayTitles !== undefined && (!Array.isArray(r.previousDisplayTitles) || !r.previousDisplayTitles.every((t) => typeof t === "string"))) return null;
  if (typeof r.instruction !== "string" || !r.instruction) return null;
  if (typeof r.quote !== "string" || !r.quote) return null;
  if (!Array.isArray(r.triggerTerms) || !r.triggerTerms.every((t) => typeof t === "string")) return null;
  if (!isValidIso(r.createdAt) || !isValidIso(r.updatedAt)) return null;
  if (typeof r.enabled !== "boolean") return null;
  if (r.status !== "active" && r.status !== "superseded" && r.status !== "removed") return null;
  if (r.lastDoneDate !== undefined && (typeof r.lastDoneDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(r.lastDoneDate))) return null;
  if (r.lastDoneReply !== undefined && typeof r.lastDoneReply !== "string") return null;
  if (r.sourceConversationId !== undefined && typeof r.sourceConversationId !== "string") return null;
  let historyMemo: RuleHistoryMemo | undefined;
  if (r.historyMemo !== undefined) {
    const m = r.historyMemo as Record<string, unknown> | null;
    if (typeof m !== "object" || m === null || typeof m.text !== "string" || !m.text.trim() || !isValidIso(m.updatedAt)) return null;
    if (m.lastConversationId !== undefined && typeof m.lastConversationId !== "string") return null;
    if (m.sourceMemoryIds !== undefined && (!Array.isArray(m.sourceMemoryIds) || !m.sourceMemoryIds.every((x) => typeof x === "string"))) return null;
    if (m.sourceConversationIds !== undefined && (!Array.isArray(m.sourceConversationIds) || !m.sourceConversationIds.every((x) => typeof x === "string"))) return null;
    // 由来IDが上限を超えたメモは、切り捨てて由来を落とすのではなくメモごと無効化する
    // （落とした材料が無効化されてもメモが残ってしまうため）
    const sourceIds = Array.isArray(m.sourceMemoryIds) ? [...new Set(m.sourceMemoryIds as string[])] : undefined;
    const sourceConvIds = Array.isArray(m.sourceConversationIds) ? [...new Set(m.sourceConversationIds as string[])] : undefined;
    if ((!sourceIds || sourceIds.length <= 64) && (!sourceConvIds || sourceConvIds.length <= 64)) {
      historyMemo = {
        text: m.text.slice(0, PREFERENCE_RULE_LIMITS.historyMemoMax),
        updatedAt: m.updatedAt,
        ...(typeof m.lastConversationId === "string" ? { lastConversationId: m.lastConversationId } : {}),
        ...(sourceIds ? { sourceMemoryIds: sourceIds } : {}),
        ...(sourceConvIds ? { sourceConversationIds: sourceConvIds } : {}),
      };
    }
  }
  return {
    id: r.id,
    kind: r.kind,
    title: r.title.slice(0, PREFERENCE_RULE_LIMITS.titleMax),
    ...(typeof r.displayTitle === "string" && r.displayTitle.trim()
      ? { displayTitle: r.displayTitle.replace(/\s+/g, " ").trim().slice(0, PREFERENCE_RULE_LIMITS.titleMax).trim() }
      : {}),
    ...(Array.isArray(r.previousDisplayTitles) && r.previousDisplayTitles.length
      ? { previousDisplayTitles: [...new Set((r.previousDisplayTitles as string[]).map((t) => t.replace(/\s+/g, " ").trim().slice(0, PREFERENCE_RULE_LIMITS.titleMax).trim()).filter(Boolean))].slice(-PREFERENCE_RULE_LIMITS.previousDisplayTitlesMax) }
      : {}),
    instruction: r.instruction.slice(0, PREFERENCE_RULE_LIMITS.instructionMax),
    triggerTerms: (r.triggerTerms as string[]).slice(0, PREFERENCE_RULE_LIMITS.triggerTermsMax),
    quote: r.quote.slice(0, PREFERENCE_RULE_LIMITS.quoteMax),
    ...(typeof r.sourceConversationId === "string" ? { sourceConversationId: r.sourceConversationId } : {}),
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    enabled: r.enabled,
    status: r.status,
    ...(typeof r.lastDoneDate === "string" ? { lastDoneDate: r.lastDoneDate } : {}),
    ...(typeof r.lastDoneReply === "string" && r.lastDoneReply ? { lastDoneReply: r.lastDoneReply.slice(0, PREFERENCE_RULE_LIMITS.lastDoneReplyMax) } : {}),
    ...(historyMemo ? { historyMemo } : {}),
    schemaVersion: 1,
  };
}

export function parsePreferenceRulesStateDetailed(raw: unknown): { state: PreferenceRulesState; droppedCount: number } {
  if (raw === null || raw === undefined || raw === "") return { state: emptyPreferenceRulesState(), droppedCount: 0 };
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { state: emptyPreferenceRulesState(), droppedCount: 1 };
    }
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { state: emptyPreferenceRulesState(), droppedCount: 1 };
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== 1 || !Array.isArray(obj.rules)) {
    return { state: emptyPreferenceRulesState(), droppedCount: 1 };
  }
  const rules: PreferenceRule[] = [];
  let droppedCount = 0;
  for (const item of obj.rules) {
    const rule = parseRule(item);
    if (rule) rules.push(rule);
    else droppedCount++;
  }
  return { state: { version: 1, rules }, droppedCount };
}

/** 厳密読み取り：1件でも読めなければ null（「記録なし」と取り違えて上書きしない）。 */
export function parsePreferenceRulesStateStrict(raw: unknown): PreferenceRulesState | null {
  const { state, droppedCount } = parsePreferenceRulesStateDetailed(raw);
  return droppedCount === 0 ? state : null;
}

export function serializePreferenceRulesState(state: PreferenceRulesState): string {
  return JSON.stringify(state, null, 2);
}

/** 同期・復元時の統合：id ごとの和集合で、新しい updatedAt の版を採る（削除・オフが巻き戻らない）。 */
export function mergePreferenceRulesStates(a: PreferenceRulesState, b: PreferenceRulesState): PreferenceRulesState {
  const byId = new Map<string, PreferenceRule>();
  for (const rule of [...a.rules, ...b.rules]) {
    const cur = byId.get(rule.id);
    if (!cur || rule.updatedAt > cur.updatedAt) {
      // 経緯メモだけは新しい方を残す（本体の更新でメモが巻き戻らない）
      const memo = [cur?.historyMemo, rule.historyMemo]
        .filter((m): m is RuleHistoryMemo => !!m)
        .sort((x, y) => (x.updatedAt < y.updatedAt ? 1 : -1))[0];
      byId.set(rule.id, memo ? { ...rule, historyMemo: memo } : rule);
    } else if (rule.historyMemo && (!cur.historyMemo || rule.historyMemo.updatedAt > cur.historyMemo.updatedAt)) {
      byId.set(rule.id, { ...cur, historyMemo: rule.historyMemo });
    }
  }
  return { version: 1, rules: [...byId.values()].sort((x, y) => (x.createdAt < y.createdAt ? -1 : 1)) };
}

export function isPreferenceRulesMissingFileError(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { name?: unknown }).name === "NotFoundError";
}
