/**
 * 統一材料選定器（全体再設計 第2段階：第1単位 候補の共通形＋影運転、
 * 第2単位 前提・Retrieval への実配送接続）。
 *
 * 影運転は恒久的な仕組みではなく、採用判断のための一時的な検証手段。
 * 第2単位では、呼び出し側が明示的に有効化したときだけ選定結果を実配送へ接続する
 * （既定は無効＝従来配送のまま。本番切り替えは別途承認）。
 * 診断には本文・逐語・個人情報を含めない（ID・種別・理由コード・文字数のみ）。
 * 追加のAI呼び出しは無い。採用後は影運転処理を停止し、二重運用を残さない。
 *
 * 候補生成は既存経路の上限に依存せず、意思遮断済みプール全体から行う
 * （選定器に到達する前に候補が失われていないことを診断可能にするため）。
 * 意思遮断そのものは呼び出し側（選定前資格フィルタ＋配送直前最終検査）が担い、
 * ここでは遮断済みプールだけを受け取る。fail-closed 時は呼び出し側が実行しない。
 */
import type { MemoryObject } from "./types";
import { computeProfileFacts, profileContextItemOf, profileFactIneligibility, type CategoryCurrentEnding, type ProfileStatus } from "./profile";

export type MaterialKind =
  | "stable-premise"        // 安定した前提
  | "ongoing-consideration" // 進行中の検討（候補・本命・理由・迷い）
  | "person"                // 人物
  | "event"                 // 出来事・経緯
  | "memory"                // 元の記録・Memory要約
  | "rule"                  // 希望ルール（将来の入力。現単位では生成しない）
  | "note"                  // 直近ノート（将来の入力）
  | "overview";             // 俯瞰索引（将来の入力）

export type MaterialForm = "verbatim" | "summary" | "derived" | "hypothesis";
export type MaterialStatus =
  | "candidate" | "preferred" | "decided" | "withdrawn" | "corrected" | "current" | "mention"
  | "planned" | "former" | "superseded";
export type ConversationPurpose =
  | "past-candidates"  // 過去の候補を尋ねている
  | "current-state"    // 現在の検討状況を尋ねている
  | "consultation"     // 候補名を含まない相談
  | "referential"      // 指し示し（前に話したの／あれ）
  | "general";

export interface MaterialCandidate {
  id: string;
  sourceRecordIds: string[];
  kind: MaterialKind;
  form: MaterialForm;
  status: MaterialStatus;
  /** 同じ元記録でも異なる意味（人物事実・出来事・感情・判断理由）は区別して保持する */
  meanings: string[];
  referents: string[]; // topicId・キーワード・人物キー
  text: string;        // 端末内のみ。診断には含めない
  /** 配送時の表示文（前提は既存経路と共有し、予定の絶対期限注記を失わない） */
  deliveryText?: string;
  cost: number;
  statedAt?: string;
  /** 前提claim由来の時制・状態（予定／現在／過去／置換済み）。配送で失わない */
  temporalStatus?: ProfileStatus;
  /** 予定・事実が成立する時期（既存claimが持つ場合のみ） */
  validFrom?: string;
  /** 訂正対など、分割すると意味・安全性を失う材料の組 */
  pairId?: string;
  mustInclude?: boolean;
  routes: string[];    // どの既存経路でも届いていたか（重複削減量の実測用）
}

export interface MaterialSelectionDiagnostic {
  purpose: ConversationPurpose;
  budgetChars: number;
  candidateCount: number;
  selected: { id: string; sourceRecordIds: string[]; kind: MaterialKind; status: MaterialStatus; temporalStatus?: ProfileStatus; cost: number; score: number; reasons: string[] }[];
  excluded: { id: string; sourceRecordIds: string[]; kind: MaterialKind; cost: number; reason: string }[];
  selectedChars: number;
  /** ラベル・日時・根拠表示の付随量を含む最終配送量の見積もり */
  selectedDeliveryChars: number;
  floorChars: number;
  floorDeliveryChars: number;
  floorOverflowChars: number;
  deliveredChars: number;
  duplicateCharsEstimate: number;
  workingSetIds: string[];
  elapsedMs: number;
  /** 予算候補ごとの選定量（全体予算決定のための実測。削減自体は目的ではない） */
  budgetSweep: { budgetChars: number; selectedChars: number; selectedDeliveryChars: number; selectedCount: number }[];
  /** 実配送接続時：他経路を含む過去材料の最終総配送量（JSONペイロード文字数）と、接続前の前提+Retrieval量 */
  totalPastContextChars?: number;
  legacyPremiseRetrievalChars?: number;
}

const CANDIDATE_CUES = ["本命", "候補", "検討中", "検討して", "迷って", "迷い"];
const REASON_CUES = ["理由", "条件", "だから", "ので", "ため"];
const WITHDRAW_CUES = ["やめた", "やめる", "撤回", "候補から外", "外した", "なしにした"];
const DECIDE_CUES = ["決めた", "決定", "にした", "契約した", "買った"];
const CORRECT_CUES = ["言い直", "本当は", "訂正", "違った", "じゃなかった"];
const TOPIC_SWITCH_CUES = ["話は変わる", "話変わる", "ところで", "別の話"];

/** キーワード一致。1文字語（車・妻）は漢字に挟まれた形（電車・駐車場）を除く */
function keywordMatches(text: string, keyword: string): boolean {
  if (!keyword) return false;
  if (keyword.length >= 2) return text.includes(keyword);
  const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\u4e00-\\u9fff])${escaped}([^\\u4e00-\\u9fff]|$)`).test(text);
}

function statusOf(text: string): MaterialStatus {
  if (CORRECT_CUES.some((c) => text.includes(c))) return "corrected";
  if (WITHDRAW_CUES.some((c) => text.includes(c))) return "withdrawn";
  if (text.includes("本命")) return "preferred";
  if (CANDIDATE_CUES.some((c) => text.includes(c))) return "candidate";
  if (DECIDE_CUES.some((c) => text.includes(c))) return "decided";
  return "mention";
}

/**
 * 最終配送量の見積もり。本文だけでなく、配送時に付く日時ラベル・出典・
 * キーワード・セクション見出しの按分を含む。予算はこの量で管理する
 * （本文だけを数えると、ラベル分だけ予算を超えて配送される）。
 */
export function deliveryCostOf(candidate: MaterialCandidate): number {
  const overhead = candidate.kind === "stable-premise" || candidate.kind === "ongoing-consideration" && candidate.form === "derived" ? 10 : 48;
  return candidate.cost + overhead;
}

export function detectPurpose(text: string): ConversationPurpose {
  if (/(前に話|前話|過去の候補|候補なんだっけ|候補なんだった|なんだった|なんだっけ)/.test(text)) {
    return /今|現在|結局/.test(text) ? "current-state" : "past-candidates";
  }
  if (/(今|現在|結局).*(どう|候補|検討|状況)/.test(text)) return "current-state";
  if (/(あれ|その件|その話|さっきの)/.test(text)) return "referential";
  if (/(検討中|どうしよう|迷って|相談)/.test(text)) return "consultation";
  return "general";
}

/** 話題転換で切った直近の本人発言（作業集合・指示対象の窓） */
export function recentWindow(userTexts: readonly string[]): string[] {
  const current = userTexts[userTexts.length - 1] ?? "";
  if (TOPIC_SWITCH_CUES.some((c) => current.includes(c))) return [current];
  const window: string[] = [];
  for (const text of [...userTexts].reverse()) {
    if (window.length > 0 && TOPIC_SWITCH_CUES.some((c) => text.includes(c))) break;
    window.push(text);
    if (window.length >= 6) break;
  }
  return window.reverse();
}

/**
 * 意思遮断済みプール全体から候補を生成する。既存経路の上限（Retrieval 3件等）で
 * 候補が選定器に届く前に失われないよう、ここでは上限を置かない。
 * 同じ元記録・同じ意味・同じ本文の重複だけを統合し、異なる意味は残す。
 */
export function generateMaterialCandidates(
  pool: readonly MemoryObject[],
  options?: {
    categoryCurrentEndings?: readonly CategoryCurrentEnding[];
    /** 前提適格性（鮮度・相対表現・変更発言の抑制）の判定に使う今回の発言と現在時刻 */
    currentText?: string;
    nowMs?: number;
  }
): MaterialCandidate[] {
  const byKey = new Map<string, MaterialCandidate>();
  const add = (c: Omit<MaterialCandidate, "cost" | "routes">) => {
    const key = `${c.sourceRecordIds.join(",")}|${c.kind}|${c.meanings.join(",")}|${c.text}`;
    const existing = byKey.get(key);
    if (existing) {
      for (const m of c.meanings) if (!existing.meanings.includes(m)) existing.meanings.push(m);
      return;
    }
    byKey.set(key, { ...c, cost: Math.max(c.text.length, c.deliveryText?.length ?? 0), routes: [] });
  };
  // 前提候補は未解決claimではなく、既存の事実解決（現在／予定／過去／置換済み）を
  // 通した ProfileFact から作る。予定を現在として、過去・置換済みを現在として
  // 配送しないため（形成側は変更しない。意思遮断済みプールだけが入力）。
  const poolById = new Map(pool.map((m) => [m.id, m]));
  const referentsOf = (memory: MemoryObject): string[] => [
    ...(memory.topicId ? [`topic:${memory.topicId}`] : []),
    ...memory.keywords.map((k) => `kw:${k}`),
    ...((memory as { personMentions?: { groupingKey: string }[] }).personMentions ?? []).map((p) => `person:${p.groupingKey}`),
  ];
  for (const fact of computeProfileFacts([...pool], {
    // 現在値が本人の操作で終わった履歴を渡す。新しい現在値の claim が
    // 意思遮断で除かれても、置換済みの旧値が現在値へ復活しない。
    categoryCurrentEndings: options?.categoryCurrentEndings,
  })) {
    // 前提適格性：既存配送が意図的に伏せる事実（古い予定・相対表現の予定・
    // 今回の変更発言と矛盾する現在値）を、関連性だけで復活させない。
    // 過去・置換済みは状態保持のため候補に残すが、前提としては配送しない。
    if (
      (fact.status === "current" || fact.status === "planned") &&
      profileFactIneligibility(fact, options?.currentText ?? "", options?.nowMs ?? Date.now()) !== null
    ) {
      continue;
    }
    const sourceRecordIds = [...new Set(fact.evidence.map((e) => e.memoryId))];
    const referents = [...new Set(sourceRecordIds.flatMap((id) => {
      const m = poolById.get(id);
      return m ? referentsOf(m) : [];
    }))];
    const ongoing = CANDIDATE_CUES.some((cue) => fact.statement.includes(cue));
    const textStatus = statusOf(fact.statement);
    add({
      id: `premise:${fact.slot}:${fact.status}`,
      sourceRecordIds, referents, statedAt: fact.lastStatedAt,
      kind: ongoing ? "ongoing-consideration" : "stable-premise",
      form: "derived",
      // 時制・状態を状態として保持する。現在の候補・本命だけ候補状態を残す。
      status: fact.status === "planned" ? "planned"
        : fact.status === "former" ? "former"
        : fact.status === "superseded" ? "superseded"
        : textStatus === "mention" ? "current" : textStatus,
      temporalStatus: fact.status,
      ...(fact.validFrom ? { validFrom: fact.validFrom } : {}),
      meanings: [`premise:${fact.category}:${fact.slot}`], text: fact.statement,
      deliveryText: profileContextItemOf(fact).text,
    });
  }
  for (const memory of pool) {
    const referents = referentsOf(memory);
    const base = { sourceRecordIds: [memory.id], referents, statedAt: memory.statedAt ?? memory.date };
    for (const event of memory.topicEvents ?? []) {
      add({
        ...base, id: `topic-event:${event.id}`, kind: "ongoing-consideration",
        form: "verbatim", status: statusOf(event.quote),
        meanings: ["consideration"], text: event.quote,
        ...(statusOf(event.quote) === "corrected" ? { pairId: `pair:${memory.id}`, mustInclude: true } : {}),
      });
    }
    for (const quote of memory.evidenceQuotes ?? []) {
      // 話題イベントと同一本文の逐語は統合する（意味は両方保持）。異なる意味の材料は残す。
      const dup = [...byKey.values()].find((c) => c.sourceRecordIds.includes(memory.id) && c.text === quote && c.form === "verbatim");
      if (dup) {
        if (!dup.meanings.includes("evidence")) dup.meanings.push("evidence");
        continue;
      }
      add({
        ...base, id: `quote:${memory.id}:${quote.length}`, kind: "event",
        form: "verbatim", status: statusOf(quote), meanings: ["evidence"], text: quote,
      });
    }
    if (memory.summary) {
      const meanings = ["summary"];
      if (memory.emotionIds?.length) meanings.push("emotion");
      if (memory.personIds?.length) meanings.push("person-fact");
      if (REASON_CUES.some((cue) => memory.summary.includes(cue))) meanings.push("reason");
      add({
        ...base, id: `memory:${memory.id}`,
        kind: CANDIDATE_CUES.some((cue) => memory.summary.includes(cue)) ? "ongoing-consideration" : "memory",
        form: "summary", status: statusOf(memory.summary), meanings, text: memory.summary,
        ...(statusOf(memory.summary) === "corrected" ? { pairId: `pair:${memory.id}`, mustInclude: true } : {}),
      });
    }
  }
  return [...byKey.values()];
}

interface Scored { candidate: MaterialCandidate; score: number; reasons: string[]; floor: boolean; lowRelevance: boolean }

function scoreCandidates(
  candidates: MaterialCandidate[],
  userTexts: readonly string[],
  purpose: ConversationPurpose,
  previousWorkingSetIds: readonly string[]
): Scored[] {
  const window = recentWindow(userTexts);
  const windowText = window.join("\n");
  const currentText = userTexts[userTexts.length - 1] ?? "";
  const topicSwitched = TOPIC_SWITCH_CUES.some((c) => currentText.includes(c));
  // 束ねは根拠の強いものだけ：同じ topicId（Capture時の同一話題判定）を持つ候補同士。
  // キーワード共通性だけでは束ねない（別人物・別事柄・別時期の誤統合を避ける）。
  // 他人の事柄のガード：本文が「妻の〜」等で始まる材料は、発言にその人物が
  // 出ていない限り本人の事柄に混ぜない（誤統合防止）。
  const otherPerson = (c: MaterialCandidate): boolean =>
    /^(妻|夫|母|父|兄|弟|姉|妹|息子|娘|友人|同僚)の/.test(c.text) &&
    !windowText.includes(c.text.slice(0, c.text.indexOf("の")));
  // 記録自身の語彙（キーワード＋本文）で照合する。手書きトリガー語は増やさない。
  const keywordVocabulary = new Set(
    candidates.flatMap((c) => c.referents.filter((r) => r.startsWith("kw:")).map((r) => r.slice(3)))
  );
  const windowTerms = [...new Set(windowText.match(/[\u4e00-\u9fff\u30a0-\u30ffA-Za-z0-9]{1,}/g) ?? [])]
    // 1文字語は記録側キーワードにあるものだけ（話・今などの一般語で混入させない）
    .filter((t) => t.length >= 2 || keywordVocabulary.has(t));
  const textMatch = (c: MaterialCandidate): boolean =>
    !otherPerson(c) && windowTerms.some((t) => keywordMatches(c.text, t) && t.length >= 2 || (!otherPerson(c) && t.length === 1 && keywordMatches(c.text, t)));
  const matchedTopics = new Set<string>();
  for (const c of candidates) {
    const kws = c.referents.filter((r) => r.startsWith("kw:")).map((r) => r.slice(3));
    if (!otherPerson(c) && (kws.some((k) => keywordMatches(windowText, k)) || textMatch(c))) {
      for (const r of c.referents) if (r.startsWith("topic:")) matchedTopics.add(r);
    }
  }
  const newest = Math.max(0, ...candidates.map((c) => Date.parse(c.statedAt ?? "") || 0));
  return candidates.map((candidate) => {
    const reasons: string[] = [];
    let score = 0;
    const kws = candidate.referents.filter((r) => r.startsWith("kw:")).map((r) => r.slice(3));
    const direct = kws.filter((k) => keywordMatches(currentText, k)).length;
    const inWindow = kws.filter((k) => keywordMatches(windowText, k)).length;
    if (direct > 0) { score += 40 + direct * 5; reasons.push("referent-direct"); }
    else if (inWindow > 0) { score += 25; reasons.push("referent-window"); }
    else if (textMatch(candidate)) { score += 35; reasons.push("referent-text"); }
    const bundled = candidate.referents.some((r) => matchedTopics.has(r));
    if (bundled && inWindow === 0) { score += 30; reasons.push("same-topic-bundle"); }
    else if (bundled) { score += 10; reasons.push("same-topic-bundle"); }
    // 会話目的を優先する固定順位にしない：過去候補の問いでは候補を、現在状況では最新状態を上げる
    if (purpose === "past-candidates" && (candidate.status === "candidate" || candidate.status === "preferred")) {
      score += 20; reasons.push("purpose-past-candidate");
    }
    if (purpose === "current-state" && (candidate.status === "decided" || candidate.status === "corrected")) {
      score += 20; reasons.push("purpose-current-state");
    }
    if (purpose === "consultation" && candidate.kind === "ongoing-consideration") {
      score += 15; reasons.push("purpose-consultation");
    }
    if (candidate.meanings.includes("reason") && (bundled || inWindow > 0)) { score += 8; reasons.push("reason"); }
    // 撤回された候補自体は下げるが、撤回の記録は状態変化として届ける
    if (candidate.status === "withdrawn" && purpose !== "past-candidates") { score -= 10; reasons.push("withdrawn-state"); }
    // 過去・置換済みの前提は現在の状態として優先しない。過去を尋ねられたときだけ材料になる。
    if ((candidate.temporalStatus === "former" || candidate.temporalStatus === "superseded") && purpose !== "past-candidates") {
      score -= 25; reasons.push("former-state");
    }
    if (purpose === "current-state" && candidate.temporalStatus === "planned") { score += 10; reasons.push("purpose-planned-state"); }
    if (!topicSwitched && previousWorkingSetIds.includes(candidate.id)) { score += 18; reasons.push("working-set-retained"); }
    const ageDays = newest && candidate.statedAt ? (newest - Date.parse(candidate.statedAt)) / 86_400_000 : 365;
    score += Math.max(0, 10 - ageDays / 30);
    const floor =
      candidate.mustInclude === true ||
      ((candidate.kind === "ongoing-consideration" || candidate.kind === "stable-premise") &&
        candidate.temporalStatus !== "former" && candidate.temporalStatus !== "superseded" &&
        (direct > 0 || inWindow > 0 || bundled || textMatch(candidate)));
    // 関連性と予算を分ける：予算に余裕があっても、配送する意味が無い記録は配送しない。
    // 話題語（1文字の話題名など）だけに一致する単なる言及・出来事は、候補・理由・
    // 前提としての意味を持たないため低関連とする（例：車選びの相談に「車で実家に
    // 帰った」）。用途・長距離・実家など、その記録固有の語が発言に出れば通常の
    // 関連材料になる（記録の重要度を固定せず、会話目的との関係で決める）。
    const specificKeyword = kws.some((k) => k.length >= 2 && keywordMatches(windowText, k));
    const specificText = windowTerms.some((t) => t.length >= 3 && keywordMatches(candidate.text, t));
    const strongMeaning =
      candidate.kind === "ongoing-consideration" ||
      candidate.kind === "stable-premise" ||
      candidate.meanings.includes("reason") ||
      candidate.status !== "mention";
    const lowRelevance =
      !candidate.mustInclude &&
      !reasons.includes("working-set-retained") &&
      !strongMeaning &&
      !specificKeyword &&
      !specificText &&
      (direct > 0 || inWindow > 0 || textMatch(candidate));
    if (lowRelevance) reasons.push("topic-word-only");
    return { candidate, score, reasons, floor, lowRelevance };
  });
}

const RELEVANT_REASONS = ["referent-direct", "referent-window", "referent-text", "same-topic-bundle", "working-set-retained"];
function selectWithinBudget(scored: Scored[], budgetChars: number): { selected: Scored[]; excluded: { s: Scored; reason: string }[]; floorChars: number } {
  // 目的・新しさだけでは関連材料にしない（別人物・別事柄の混入を防ぐ）
  // 訂正対の保証は関連性が成立した材料にだけ適用する。無関係な話題へ
  // 訂正記録が常時付いて回ったり、予算を強制超過したりしない。
  // 対の片方（同じ記録・同じ組）が関連すれば、組全体を関連として扱う。
  const directlyRelevant = scored.filter(
    (s) => !s.lowRelevance && s.reasons.some((r) => RELEVANT_REASONS.includes(r))
  );
  const relevantRecordIds = new Set(directlyRelevant.flatMap((s) => s.candidate.sourceRecordIds));
  const relevantPairIds = new Set(
    directlyRelevant.map((s) => s.candidate.pairId).filter((id): id is string => Boolean(id))
  );
  const relevant = scored.filter(
    (s) =>
      !s.lowRelevance &&
      (directlyRelevant.includes(s) ||
        (s.candidate.mustInclude === true &&
          (s.candidate.sourceRecordIds.some((id) => relevantRecordIds.has(id)) ||
            (s.candidate.pairId !== undefined && relevantPairIds.has(s.candidate.pairId)))))
  );
  const floors = relevant.filter((s) => s.floor).sort((a, b) => b.score - a.score);
  const rest = relevant.filter((s) => !s.floor).sort((a, b) => b.score - a.score);
  const floorChars = floors.reduce((sum, s) => sum + deliveryCostOf(s.candidate), 0);
  const selected: Scored[] = [];
  const excluded: { s: Scored; reason: string }[] = [];
  let used = 0;
  // 保証枠は固定的配分にしない。保証材料が予算を超えたら、目的・指示対象への
  // 一致順に選び、超過分は診断に残す（訂正対は組で扱い、片方だけ落とさない）。
  const tryAdd = (s: Scored, reason: string): boolean => {
    const pair = s.candidate.pairId
      ? relevant.filter((x) => x.candidate.pairId === s.candidate.pairId && !selected.includes(x))
      : [s];
    const pairCost = pair.reduce((sum, x) => sum + deliveryCostOf(x.candidate), 0);
    // 訂正対・根拠付き材料は組で扱い、予算超過でも片方だけの不正確な部分配送をしない。
    // mustInclude の組は予算を超えても一体で配送し、超過は診断に残す。
    const force = pair.some((x) => x.candidate.mustInclude);
    if (!force && used + pairCost > budgetChars && selected.length > 0) { excluded.push({ s, reason }); return false; }
    for (const x of pair) { selected.push(x); used += deliveryCostOf(x.candidate); }
    return true;
  };
  for (const s of floors) if (!selected.includes(s)) tryAdd(s, "floor-over-budget");
  for (const s of rest) if (!selected.includes(s)) tryAdd(s, "over-budget");
  for (const s of scored) {
    if (!relevant.includes(s) && !selected.includes(s)) {
      excluded.push({ s, reason: s.lowRelevance ? "low-relevance" : "not-relevant" });
    }
  }
  return { selected, excluded, floorChars };
}

export interface ShadowSelectionInput {
  pool: readonly MemoryObject[];
  /** 現在値終了の履歴（意思記録由来）。前提候補の事実解決に必須 */
  categoryCurrentEndings?: readonly CategoryCurrentEnding[];
  /** 前提適格性の鮮度判定に使う現在時刻 */
  nowMs?: number;
  userTexts: readonly string[];
  budgetChars?: number;
  previousWorkingSetIds?: readonly string[];
  /** 現行配送の実測（文字数と経路別ペイロード）。重複削減量の推定に使う */
  deliveredRoutePayloads?: Record<string, unknown>;
}

interface SelectionComputation {
  diagnostic: MaterialSelectionDiagnostic;
  selectedCandidates: MaterialCandidate[];
  /** 既存経路が配送した記録のうち、選定器が低関連と判定した記録ID（実配送で外す対象） */
  lowRelevanceRecordIds: string[];
  /** 選定された候補のスコア（予算超過時の落とし順に使う） */
  scoreByCandidateId: Map<string, number>;
}

function computeSelection(input: ShadowSelectionInput): SelectionComputation {
  const started = performance.now();
  const budgetChars = input.budgetChars ?? 1200;
  const purpose = detectPurpose(input.userTexts[input.userTexts.length - 1] ?? "");
  const candidates = generateMaterialCandidates(input.pool, {
    categoryCurrentEndings: input.categoryCurrentEndings,
    currentText: input.userTexts[input.userTexts.length - 1] ?? "",
    nowMs: input.nowMs,
  });
  const scored = scoreCandidates(candidates, input.userTexts, purpose, input.previousWorkingSetIds ?? []);
  const { selected, excluded, floorChars } = selectWithinBudget(scored, budgetChars);
  const budgetSweep = [600, 900, 1200, 1800, 2400].map((b) => {
    const r = selectWithinBudget(scored, b);
    return {
      budgetChars: b,
      selectedChars: r.selected.reduce((s, x) => s + x.candidate.cost, 0),
      selectedDeliveryChars: r.selected.reduce((s, x) => s + deliveryCostOf(x.candidate), 0),
      selectedCount: r.selected.length,
    };
  });
  let deliveredChars = 0;
  let duplicateCharsEstimate = 0;
  if (input.deliveredRoutePayloads) {
    const routeTexts = Object.values(input.deliveredRoutePayloads)
      .filter((v) => v !== null && v !== undefined)
      .map((v) => JSON.stringify(v) ?? "");
    deliveredChars = routeTexts.reduce((s, t) => s + t.length, 0);
    for (const candidate of candidates) {
      const routes = routeTexts.filter((t) => candidate.sourceRecordIds.some((id) => t.includes(id))).length;
      if (routes > 1) duplicateCharsEstimate += candidate.cost * (routes - 1);
    }
  }
  const diagnostic: MaterialSelectionDiagnostic = {
    purpose,
    budgetChars,
    candidateCount: candidates.length,
    selected: selected.map((s) => ({
      id: s.candidate.id, sourceRecordIds: s.candidate.sourceRecordIds,
      kind: s.candidate.kind, status: s.candidate.status, temporalStatus: s.candidate.temporalStatus,
      cost: s.candidate.cost, score: Math.round(s.score), reasons: s.reasons,
    })),
    excluded: excluded.map(({ s, reason }) => ({
      id: s.candidate.id, sourceRecordIds: s.candidate.sourceRecordIds,
      kind: s.candidate.kind, cost: s.candidate.cost, reason,
    })),
    selectedChars: selected.reduce((s, x) => s + x.candidate.cost, 0),
    selectedDeliveryChars: selected.reduce((s, x) => s + deliveryCostOf(x.candidate), 0),
    floorChars: selected.filter((x) => x.floor).reduce((s, x) => s + x.candidate.cost, 0),
    floorDeliveryChars: floorChars,
    floorOverflowChars: Math.max(0, floorChars - budgetChars),
    deliveredChars,
    duplicateCharsEstimate,
    workingSetIds: selected.map((s) => s.candidate.id),
    elapsedMs: Math.round((performance.now() - started) * 100) / 100,
    budgetSweep,
  };
  // 記録単位の低関連判定：その記録の候補が全て低関連で、選定された候補が無い場合だけ。
  // 一部でも具体的な意味（候補・理由・逐語の固有語）で選ばれていれば外さない。
  const selectedRecordIds = new Set(selected.flatMap((x) => x.candidate.sourceRecordIds));
  const lowRelevanceRecordIds = [
    ...new Set(
      scored
        .filter((x) => x.lowRelevance)
        .flatMap((x) => x.candidate.sourceRecordIds)
        .filter((id) => !selectedRecordIds.has(id))
    ),
  ];
  return {
    diagnostic,
    selectedCandidates: selected.map((x) => x.candidate),
    lowRelevanceRecordIds,
    scoreByCandidateId: new Map(scored.map((x) => [x.candidate.id, x.score])),
  };
}

export function runMaterialSelectionShadow(input: ShadowSelectionInput): MaterialSelectionDiagnostic {
  return computeSelection(input).diagnostic;
}

export interface MaterialDeliverySelection {
  candidates: MaterialCandidate[];
  diagnostic: MaterialSelectionDiagnostic;
  lowRelevanceRecordIds: string[];
  scoreByCandidateId: Map<string, number>;
}

/**
 * 第2単位：実配送への接続に使う選定。影運転と同一の選定器・同一の予算
 * （暫定1,200字、ラベル・日時込みの配送量）で選び、選定された候補そのものを返す。
 * 意思遮断済みプールだけを受け取る前提は影運転と同じ（fail-closed時は呼ばない）。
 */
export function selectMaterialForDelivery(input: ShadowSelectionInput): MaterialDeliverySelection {
  const computed = computeSelection(input);
  return {
    candidates: computed.selectedCandidates,
    diagnostic: computed.diagnostic,
    lowRelevanceRecordIds: computed.lowRelevanceRecordIds,
    scoreByCandidateId: computed.scoreByCandidateId,
  };
}
