/**
 * 全体俯瞰 単位2：話題・関心の集約（純粋関数のみ。保存形式の変更・新規AI呼び出し・固定スロットは無い）。
 *
 * 単位1の候補は「単一キーワードの頻度順＋人物」だったため、
 *  - 同じ関心が複数の語に分散している（各語は低頻度）と候補に浮かばない、
 *  - 1回だけ明示された好み・興味が、頻度候補の切り捨てで落ちる、
 *  - 頻度が高いだけの言及・仕事・悩みが「興味」と混ざる、
 * という欠落が残っていた。ここでは既存の記録構造だけから決定的に集約する。
 *
 * 集約の根拠（basis。推測で概念名は作らない。代表ラベルは既存キーワードのまま）：
 *  - topicId：Captureが「同じ話の続き」と判定済みの継続テーマ軸を共有する記録のキーワード
 *  - link：既存Link（contrast=対比を除く）で結ばれた記録同士のキーワード
 *  - cooccurrence：2つ以上の異なる会話で繰り返し同じ記録に現れるキーワード対
 *  - synthesis：既存Synthesisクラスタのテーマと、その根拠記録で繰り返し共起する語
 *  - premise：本人が明示した前提（profileClaims）の言明に一緒に現れる語
 * 巨大な連結成分は話題を飲み込むため集約せず、単一キーワード候補に戻す。
 *
 * 姿勢証拠（stance evidence）：記録全体への部分一致ではなく、「キーワードが現れる文」に
 * 姿勢表現がある場合だけ数える（除外前のキーワードが単一の記録だけ、帰属が一意なので全体でよい）。
 * 一般語除外後に1語だけ残っても、除外前に複数話題あった記録では全体帰属しない。
 * 好み・興味・目標の否定形（「興味がない」「好きではない」等）は肯定に数えず、negativeとして分ける。
 * 悩みの否定（「不安ではない」等）は肯定の悩みから外すだけで、negativeにはしない。
 * 前提の preference/goal 言明は本人の明示として証拠に数えるが、言明自体の極性を見る
 * （「ノアは好きじゃない」は negative。姿勢に関わるカテゴリの former/ended も negative）。
 * 居住歴・職歴など姿勢と無関係なカテゴリの終了は、嫌い・興味の喪失ではないので
 * negativeにせず中立（言及水準）のままにする。カテゴリ判定を終了変換より先に行う。
 * 終了した好み・目標のclaimがある記録では、要約・本文がその言明を繰り返しても
 * 文単位パスで肯定証拠にしない（claimの時制がその記録の構造化された真実）。
 * 同じ文に現在・再開の明示（「今も」「また再開したい」等）がある場合だけ肯定を残す。
 * 頻度は証拠に含めない：何回出たかと、どういう姿勢で出たかは別の軸のまま渡す。
 */
import { normalizeAnalyticsKeyword } from "./memoryAnalytics";
import { buildSynthesisClusters } from "./memorySynthesis";
import type { MemoryObject } from "./types";

export type AggregationBasis = "topicId" | "link" | "cooccurrence" | "synthesis" | "premise";

/** 姿勢ごとの「明示的な手がかりがあった会話数」。頻度（会話数・記録数）とは別軸。 */
export interface StanceEvidence {
  interest: number;
  curiosity: number;
  goal: number;
  concern: number;
  work: number;
  /** 否定された好み・興味・終了した前提があった会話数。 */
  negative: number;
  /**
   * interest/curiosity/goal のいずれかの手がかりがあった会話数の和集合。
   * 1会話が複数カテゴリに当たっても1と数える（カテゴリ別件数の合計ではない）。
   */
  positiveConversations: number;
}

export const emptyStanceEvidence = (): StanceEvidence => ({ interest: 0, curiosity: 0, goal: 0, concern: 0, work: 0, negative: 0, positiveConversations: 0 });

/**
 * 興味として数える明示証拠の会話数（悩み・仕事は含めない）。
 * カテゴリ別件数を合計すると、複数カテゴリに当たる1会話を複数会話と数えてしまうため、
 * 和集合の positiveConversations を使う。旧payload等で欠けている場合は過大に数えないよう
 * カテゴリ別件数の最大値を下限の近似として使う。
 */
export const explicitInterestEvidence = (e: StanceEvidence): number =>
  typeof e.positiveConversations === "number" ? e.positiveConversations : Math.max(e.interest, e.curiosity, e.goal);

const STANCE_PATTERNS: [Exclude<keyof StanceEvidence, "negative" | "positiveConversations">, RegExp][] = [
  ["interest", /好き|大好き|楽し|嬉し|欲しい|乗りたい|食べたい|行きたい|気に入/],
  ["curiosity", /気になる|知りたい|調べ|興味|面白|やってみたい|試してみたい/],
  ["goal", /目標|目指|将来|いつか|なりたい|できるよう|続けたい|再開したい/],
  ["concern", /悩|不安|心配|迷|困|しんど|つら|距離を考え|気持ちを整理/],
  ["work", /仕事|職場|会社|同僚|プレゼン|業務|調整/],
];
/**
 * 否定された姿勢句。肯定照合の前に取り除く。
 * negativeEvidence=true は「好み・興味・目標の否定」だけに付ける。
 * 悩みの否定（「不安ではない」「悩んでいない」等）は肯定の悩み証拠から外すだけで、
 * 嫌い・興味の無さの証拠にはしない（negativeEvidence=false）。
 */
const NEGATED_STANCE: { pattern: RegExp; negativeEvidence: boolean }[] = [
  // 二重否定は先に取り除き、後段の「嫌い」「苦手」に拾わせない。
  { pattern: /(?:嫌い|苦手)(?:では|じゃ)?(?:ない|なかった|ありません|無い)/g, negativeEvidence: false },
  // 終了した好み・興味・目標の過去形は現在の肯定証拠にせず、negativeとして分ける。
  { pattern: /(?:好き|大好き)(?:だった|でした|でいた|でいました)/g, negativeEvidence: true },
  { pattern: /(?:興味|関心)(?:が|は|も)?(?:あった|ありました|を持っていた|を持っていました)/g, negativeEvidence: true },
  { pattern: /目標(?:にしていた|にしていました|だった|でした)/g, negativeEvidence: true },
  { pattern: /目指(?:していた|していました)/g, negativeEvidence: true },
  { pattern: /気に入(?:っていた|っていました)/g, negativeEvidence: true },
  { pattern: /(?:興味|関心)(?:が|は|も)?(?:ない|ありません|無い|持てない|持てません|湧かない|湧きません)/g, negativeEvidence: true },
  { pattern: /(?:好き|大好き)(?:では|じゃ|で)?(?:ない|ありません|無い)/g, negativeEvidence: true },
  { pattern: /(?:好き|大好き)になれ(?:ない|ません)/g, negativeEvidence: true },
  { pattern: /(?:楽し|嬉し|面白)(?:く|め)?(?:ない|ありません|無い)/g, negativeEvidence: true },
  { pattern: /(?:しんど|つら)(?:く|め)?(?:ない|ありません|無い)/g, negativeEvidence: false },
  { pattern: /(?:気になら|気に入ら)(?:ない|ありません)/g, negativeEvidence: true },
  { pattern: /(?:気に入っ|目指し)て(?:い)?(?:ない|ません)/g, negativeEvidence: true },
  { pattern: /(?:悩ん|迷っ|困っ)[てで](?:い)?(?:ない|ません)/g, negativeEvidence: false },
  { pattern: /(?:不安|心配)(?:では|じゃ)?(?:ない|ありません|無い)/g, negativeEvidence: false },
  { pattern: /目標(?:では|じゃ)?(?:ない|ありません|無い)/g, negativeEvidence: true },
  { pattern: /(?:苦手|嫌い)/g, negativeEvidence: true },
  { pattern: /たく(?:ない|ありません)/g, negativeEvidence: true },
  { pattern: /欲しく(?:ない|ありません)/g, negativeEvidence: true },
];

/** 否定句を取り除いた残りと、好み・興味・目標の否定があったかどうかを返す。 */
function stripNegatedStance(sentence: string): { rest: string; negativeEvidence: boolean } {
  let rest = sentence;
  let negativeEvidence = false;
  for (const { pattern, negativeEvidence: isNegative } of NEGATED_STANCE) {
    pattern.lastIndex = 0;
    if (pattern.test(rest) && isNegative) negativeEvidence = true;
    pattern.lastIndex = 0;
    rest = rest.replace(pattern, " ");
  }
  return { rest, negativeEvidence };
}

const conversationKeyOf = (m: MemoryObject) => (m.conversationId ? `c:${m.conversationId}` : `m:${m.id}`);

/** 記録のキーワード（正規化key → 表示表記）。一般語除外は呼び出し側の集合で行う。 */
export function keywordsOf(memory: MemoryObject, exclude?: ReadonlySet<string>): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of memory.keywords ?? []) {
    if (typeof raw !== "string") continue;
    const key = normalizeAnalyticsKeyword(raw);
    if (!key || exclude?.has(key) || out.has(key)) continue;
    out.set(key, raw.trim());
  }
  return out;
}

const sentencesOf = (text: string): string[] =>
  text.split(/(?<=[。！!？?\n])/).map((s) => s.trim()).filter(Boolean);

/**
 * キーワードごとの姿勢証拠（会話単位で数える。同じ会話の複数記録は1）。
 * 帰属：キーワード表記が現れる文に姿勢表現がある場合だけ。除外前のキーワードが
 * 1つだけなら、文に表記が無くても帰属は一意なので記録全体で判定する。
 * 一般語除外の結果1語だけ残った場合は、除外された語の話題への姿勢を残った語へ
 * 帰属させないため、文単位判定のままにする。
 * evidenceQuotes（本人の逐語）があれば要約より優先する材料として併せて見る。
 */
export interface StanceEvidenceEntry {
  evidence: StanceEvidence;
  premise: boolean;
  /** 集約時に会話の二重カウントを避けるための内部集合（配送payloadには含めない）。 */
  conversations: Record<Exclude<keyof StanceEvidence, "positiveConversations">, Set<string>>;
  /**
   * interest/curiosity/goal の証拠を実際に供給した記録ID（内部用）。
   * 集約候補の代表選定で、証拠語を含むだけの中立な記録ではなく
   * 証拠そのものを持つ記録を選ぶために使う。
   */
  positiveMemoryIds: Set<string>;
}

/**
 * 前提claimにおけるキーワードの極性。preference claim は「好きじゃない」「苦手」のような
 * 否定の好みも正規の言明として保存されるため、categoryだけで肯定証拠にしない。
 * キーワードが現れる文（無ければ言明全体）で、否定された好み・興味・目標と、
 * 否定句を取り除いた後に残る肯定の姿勢表現を分けて見る。
 * どちらも無い言明（「趣味は釣りである」「本命候補は…」等）は、category自体が
 * 本人の明示として肯定側に倒す（呼び出し側で判定する）。
 */
function claimPolarity(claim: { statement: string; quote?: string }, surface: string): { negative: boolean; positive: boolean } {
  const normSurface = normalizeAnalyticsKeyword(surface);
  const sentences = [claim.statement, claim.quote ?? ""].filter(Boolean).flatMap(sentencesOf);
  const relevant = sentences.filter((s) => normalizeAnalyticsKeyword(s).includes(normSurface));
  let negative = false;
  let positive = false;
  for (const sentence of relevant.length ? relevant : sentences) {
    const { rest, negativeEvidence } = stripNegatedStance(sentence);
    if (negativeEvidence) negative = true;
    if (STANCE_PATTERNS.some(([stance, re]) =>
      (stance === "interest" || stance === "curiosity" || stance === "goal") && re.test(rest))) positive = true;
  }
  return { negative, positive };
}

export function computeStanceEvidence(
  memories: readonly MemoryObject[],
  excludeKeywords?: ReadonlySet<string>
): Map<string, StanceEvidenceEntry> {
  type Sets = Record<Exclude<keyof StanceEvidence, "positiveConversations">, Set<string>>;
  const byKey = new Map<string, { sets: Sets; premise: boolean; positiveMemoryIds: Set<string> }>();
  const entry = (key: string) => {
    let e = byKey.get(key);
    if (!e) {
      e = {
        sets: { interest: new Set(), curiosity: new Set(), goal: new Set(), concern: new Set(), work: new Set(), negative: new Set() },
        premise: false, positiveMemoryIds: new Set(),
      };
      byKey.set(key, e);
    }
    return e;
  };
  for (const memory of memories) {
    const keywords = keywordsOf(memory, excludeKeywords);
    // singleton判定は一般語除外の前で行う。除外後に1語だけ残っても、
    // 元々複数話題の記録なら記録全体の姿勢をその語へ帰属させない。
    const originalKeywordCount = keywordsOf(memory).size;
    if (keywords.size === 0 && !(memory.profileClaims?.length)) continue;
    const conv = conversationKeyOf(memory);
    const texts = [memory.summary ?? "", memory.content ?? "", ...(memory.evidenceQuotes ?? [])].filter(Boolean);
    const sentences = texts.flatMap(sentencesOf);
    // この記録で終了済みの姿勢claim（好み・目標・取り組み）が指すキーワード。
    // 要約・本文が終了言明を繰り返しても、文単位パスで肯定証拠に戻さない。
    const endedStanceKeys = new Set<string>();
    for (const claim of memory.profileClaims ?? []) {
      if (!claim || typeof claim.statement !== "string") continue;
      if (claim.category !== "preference" && claim.category !== "goal" && claim.category !== "project") continue;
      if (claim.tense !== "former" && claim.change !== "ended") continue;
      const claimText = normalizeAnalyticsKeyword(`${claim.statement} ${claim.quote ?? ""} ${claim.value ?? ""}`);
      for (const [key, surface] of keywords) {
        if (claimText.includes(normalizeAnalyticsKeyword(surface))) endedStanceKeys.add(key);
      }
    }
    // 現在・再開の明示がある文は、終了言明の繰り返しではなく現在の姿勢として扱う。
    const CURRENT_STANCE_MARKER = /今は|今も|現在|最近は|また|再び|再開|戻りた|始め直し/;
    for (const [key, surface] of keywords) {
      const normSurface = normalizeAnalyticsKeyword(surface);
      const relevant = originalKeywordCount === 1
        ? sentences
        : sentences.filter((s) => normalizeAnalyticsKeyword(s).includes(normSurface));
      if (relevant.length === 0) continue;
      const e = entry(key);
      for (const sentence of relevant) {
        const { rest, negativeEvidence } = stripNegatedStance(sentence);
        if (negativeEvidence) e.sets.negative.add(conv);
        const endedRepeat = endedStanceKeys.has(key) && !CURRENT_STANCE_MARKER.test(sentence);
        if (endedRepeat) e.sets.negative.add(conv);
        for (const [stance, re] of STANCE_PATTERNS) {
          if (!re.test(rest)) continue;
          // 終了claimの繰り返しは肯定（interest/curiosity/goal）に数えない。
          if (endedRepeat && (stance === "interest" || stance === "curiosity" || stance === "goal")) continue;
          e.sets[stance].add(conv);
          if (stance === "interest" || stance === "curiosity" || stance === "goal") e.positiveMemoryIds.add(memory.id);
        }
      }
    }
    // 前提（本人の明示言明）：言明・逐語に現れるキーワードへ、categoryに応じた証拠を付ける。
    for (const claim of memory.profileClaims ?? []) {
      if (!claim || typeof claim.statement !== "string") continue;
      const claimText = normalizeAnalyticsKeyword(`${claim.statement} ${claim.quote ?? ""} ${claim.value ?? ""}`);
      const ended = claim.tense === "former" || claim.change === "ended";
      for (const [key, surface] of keywords) {
        if (!claimText.includes(normalizeAnalyticsKeyword(surface))) continue;
        const e = entry(key);
        e.premise = true;
        // カテゴリ判定が先：姿勢に関わるカテゴリ（好み・目標・取り組み）だけが
        // 終了・否定で負の興味証拠になる。居住歴・職歴・世帯など無関係なカテゴリの
        // 終了（「以前は大阪に住んでいた」）は中立のまま（negativeにも肯定にもしない）。
        if (claim.category !== "preference" && claim.category !== "goal" && claim.category !== "project") continue;
        if (ended) { e.sets.negative.add(conv); continue; }
        const { negative, positive } = claimPolarity(claim, surface);
        if (negative) e.sets.negative.add(conv);
        // 否定だけの言明（「ノアは好きじゃない」）を肯定証拠にしない。
        // 肯定表現が残る場合と、姿勢語の無い言明（category自体が明示）は肯定証拠。
        if (positive || !negative) {
          e.sets[claim.category === "preference" ? "interest" : "goal"].add(conv);
          e.positiveMemoryIds.add(memory.id);
        }
      }
    }
  }
  const out = new Map<string, StanceEvidenceEntry>();
  for (const [key, e] of byKey) {
    out.set(key, {
      evidence: {
        interest: e.sets.interest.size, curiosity: e.sets.curiosity.size, goal: e.sets.goal.size,
        concern: e.sets.concern.size, work: e.sets.work.size, negative: e.sets.negative.size,
        positiveConversations: new Set([...e.sets.interest, ...e.sets.curiosity, ...e.sets.goal]).size,
      },
      premise: e.premise,
      conversations: e.sets,
      positiveMemoryIds: e.positiveMemoryIds,
    });
  }
  return out;
}

export interface KeywordComponent {
  /** 正規化keyの集合（2件以上）。 */
  memberKeys: string[];
  basis: AggregationBasis[];
}

/** 集約を認める連結成分の上限。これを超える成分は話題を飲み込むため単一候補に戻す。 */
export const AGGREGATION_MAX_MEMBERS = 8;

/**
 * 分散キーワードの連結成分を、既存構造（topicId / link / 共起 / synthesis / premise）だけで作る。
 * 同じ入力集合なら入力順によらず同じ成分になる（辺の追加は集合演算のみ）。
 */
export function aggregateKeywordComponents(
  memories: readonly MemoryObject[],
  excludeKeywords?: ReadonlySet<string>
): KeywordComponent[] {
  const parent = new Map<string, string>();
  const basisOf = new Map<string, Set<AggregationBasis>>();
  const find = (x: string): string => {
    let root = x;
    while (parent.get(root) !== root) root = parent.get(root) as string;
    let cur = x;
    while (parent.get(cur) !== root) { const next = parent.get(cur) as string; parent.set(cur, root); cur = next; }
    return root;
  };
  const ensure = (key: string) => { if (!parent.has(key)) parent.set(key, key); };
  const union = (a: string, b: string, basis: AggregationBasis) => {
    if (a === b) return;
    ensure(a); ensure(b);
    const ra = find(a); const rb = find(b);
    const merged = new Set<AggregationBasis>([...(basisOf.get(ra) ?? []), ...(basisOf.get(rb) ?? []), basis]);
    if (ra !== rb) {
      // 決定的な根の選択（入力順に依存しない）。
      const [keep, drop] = ra < rb ? [ra, rb] : [rb, ra];
      parent.set(drop, keep);
      basisOf.set(keep, merged);
      basisOf.delete(drop);
    } else {
      basisOf.set(ra, merged);
    }
  };
  const unionAll = (keys: string[], basis: AggregationBasis) => {
    const sorted = [...new Set(keys)].sort();
    for (let i = 1; i < sorted.length; i += 1) union(sorted[0], sorted[i], basis);
  };

  const keywordsByMemory = new Map<string, string[]>();
  for (const memory of memories) {
    const keys = [...keywordsOf(memory, excludeKeywords).keys()];
    keywordsByMemory.set(memory.id, keys);
    for (const key of keys) ensure(key);
  }

  // topicId：同じ継続テーマ軸の記録群のキーワードを結ぶ。
  const byTopic = new Map<string, string[]>();
  for (const memory of memories) {
    if (!memory.topicId) continue;
    const list = byTopic.get(memory.topicId) ?? [];
    list.push(...(keywordsByMemory.get(memory.id) ?? []));
    byTopic.set(memory.topicId, list);
  }
  for (const keys of byTopic.values()) unionAll(keys, "topicId");

  // link：対比（contrast）でない既存Linkの両端の記録のキーワードを結ぶ。
  const memoryIds = new Set(memories.map((m) => m.id));
  for (const memory of memories) {
    for (const link of memory.links ?? []) {
      if (!link || link.contrast) continue;
      const otherId = link.sourceId === memory.id ? link.targetId : link.targetId === memory.id ? link.sourceId : null;
      if (!otherId || !memoryIds.has(otherId)) continue;
      unionAll([...(keywordsByMemory.get(memory.id) ?? []), ...(keywordsByMemory.get(otherId) ?? [])], "link");
    }
  }

  // cooccurrence：2つ以上の異なる会話で同じ記録に現れる対だけを結ぶ（1回の同居は偶然を排除できない）。
  const pairConversations = new Map<string, Set<string>>();
  for (const memory of memories) {
    const keys = [...(keywordsByMemory.get(memory.id) ?? [])].sort();
    for (let i = 0; i < keys.length; i += 1) {
      for (let j = i + 1; j < keys.length; j += 1) {
        const pair = `${keys[i]}\u0000${keys[j]}`;
        const set = pairConversations.get(pair) ?? new Set<string>();
        set.add(conversationKeyOf(memory));
        pairConversations.set(pair, set);
      }
    }
  }
  for (const [pair, conversations] of pairConversations) {
    if (conversations.size < 2) continue;
    const [a, b] = pair.split("\u0000");
    union(a, b, "cooccurrence");
  }

  // premise：本人の前提言明に一緒に現れるキーワードを結ぶ。
  for (const memory of memories) {
    const keys = keywordsByMemory.get(memory.id) ?? [];
    if (keys.length < 2) continue;
    for (const claim of memory.profileClaims ?? []) {
      if (!claim || typeof claim.statement !== "string") continue;
      const claimText = normalizeAnalyticsKeyword(`${claim.statement} ${claim.quote ?? ""} ${claim.value ?? ""}`);
      const mentioned = keys.filter((key) => claimText.includes(key));
      if (mentioned.length >= 2) unionAll(mentioned, "premise");
    }
  }

  // synthesis：既存クラスタのテーマと、根拠記録で繰り返し（2会話以上）共起する語を結ぶ。
  try {
    const byId = new Map(memories.map((m) => [m.id, m]));
    for (const cluster of buildSynthesisClusters([...memories], { maxClusters: 16 })) {
      const themeKey = normalizeAnalyticsKeyword(cluster.theme);
      if (!themeKey || excludeKeywords?.has(themeKey)) continue;
      const coConversations = new Map<string, Set<string>>();
      for (const evidence of cluster.evidence) {
        const memory = byId.get(evidence.id);
        if (!memory) continue;
        for (const key of keywordsByMemory.get(memory.id) ?? []) {
          if (key === themeKey) continue;
          const set = coConversations.get(key) ?? new Set<string>();
          set.add(conversationKeyOf(memory));
          coConversations.set(key, set);
        }
      }
      for (const [key, conversations] of coConversations) {
        if (conversations.size >= 2) union(themeKey, key, "synthesis");
      }
    }
  } catch {
    // Synthesis材料が作れない入力でも、他の根拠の集約は続ける（fail-soft）。
  }

  const components = new Map<string, string[]>();
  for (const key of parent.keys()) {
    const root = find(key);
    const list = components.get(root) ?? [];
    list.push(key);
    components.set(root, list);
  }
  const basisOrder: AggregationBasis[] = ["topicId", "link", "cooccurrence", "synthesis", "premise"];
  return [...components.entries()]
    .filter(([, members]) => members.length >= 2 && members.length <= AGGREGATION_MAX_MEMBERS)
    .map(([root, members]) => ({
      memberKeys: [...members].sort(),
      basis: basisOrder.filter((b) => basisOf.get(root)?.has(b)),
    }))
    .sort((a, b) => a.memberKeys.join("\u0000").localeCompare(b.memberKeys.join("\u0000")));
}
