import { isProtectiveSentence, sentenceSpansOf } from "./evidenceExcerpt";
import { evidencePositionsCorrespondToQuotes, sanitizeStoredEvidencePositions } from "./evidenceSelection";
import type { EvidenceQuotePosition } from "./types";

/**
 * 根拠保存 再設計（全 quote 文字列保持＋用途別採用制限、オーナー確定 2026-12-11）。
 * 設計の正：`tsumugi-evidence-adoption-redesign.md`（保持契約 §0、消費者棚卸し §2、
 * 代替設計 §3）。PR #98（保存12件・退去あり）は比較資料であり、本モジュールはその
 * 優先順位付け（保護形先行＋均等）の考え方を採用選定に再利用する。退去は行わない。
 *
 * 保持契約（再確定）：
 * - 保存済み quote 文字列は、採用枠の都合で削除・書き換えしない。原文から再導出
 *   できることは削除理由にならない。再素材化で異なる切り出しが得られた場合は、
 *   既存 quote の上書きではなく別の根拠として追加する。
 * - 保存量、形成入力、会話配送量は独立した概念。12件は保存上限ではなく、用途に
 *   応じた採用上限の暫定値。
 * - 保持されていることは、現在も有効であることや配送可能であることを意味しない。
 *   本人による削除、訂正、意思適用、無効化は容量管理とは別の規則に従う。
 *
 * 層の分離：
 * - 保存層：`evidenceQuotes` は選択に対応する全 quote 文字列を保持する。削除・
 *   書き換えの担い手は本人削除・訂正・意思・無効化の既存経路のみ。
 * - 採用層（本モジュール）：用途ごとに「どの quote を渡すか」を決める純粋関数群。
 *   入力は保存全件＋位置情報、出力は用途別の部分集合（順序つき）。採用されな
 *   かった quote は保存層に残り続ける。
 *
 * 出所の区別：位置情報が quote 全件と完全に対応し、フィンガープリントが一致する
 * quote は出典確認済み（verified）。位置情報が無い・対応が壊れている（外部編集を
 * 含む）場合は出所不明（unknown）として保持し続け、採用選定では確認済みを優先する。
 * 出所不明であることは削除理由にならない。
 */

/** 用途別採用上限の暫定値（保存上限ではない）。 */
export const EVIDENCE_ADOPTION_MAX = 12;

export interface EvidenceAdoptionSource {
  evidenceQuotes?: readonly string[];
  evidencePositions?: readonly EvidenceQuotePosition[];
}

export type EvidenceQuoteProvenance = "verified" | "unknown";

export interface AdoptedEvidenceQuote {
  text: string;
  /** 保存配列内の位置（出力順の安定化と同席判定に使う）。 */
  order: number;
  /** 出典発言 index（位置情報が完全対応する場合のみ）。 */
  index?: number;
  provenance: EvidenceQuoteProvenance;
  /** 保護形（否定・訂正・理由）を含むか。 */
  protective: boolean;
}

interface QuoteCandidate extends AdoptedEvidenceQuote {
  /** 発言単位のグループキー。位置情報が無い quote は1件ごとに別グループ。 */
  groupKey: string;
}

const hasProtective = (text: string): boolean =>
  sentenceSpansOf(text).some((span) => isProtectiveSentence(text.slice(span.start, span.end)));

/**
 * 保存 quote 全件を、出典確認済み／出所不明の区別つきで候補化する。
 * 文字列でない要素・空文字列は候補にしない（保存層の文字列自体には触れない）。
 * 重複文字列は保存側で除去される前提だが、ここでも候補化の段階で畳む。ただし
 * 同一文字列でも出典発言（位置情報の index）が異なるものは、異なる時点の独立した
 * 出現として畳まない（反復は理解形成の独立証拠であり、dedupe で消してはならない）。
 * 出所不明の重複は同一出現かどうか確認できないため文字列で畳む（保存層の配列は
 * 変更しない）。
 */
function candidatesOf(source: EvidenceAdoptionSource): QuoteCandidate[] {
  const quotes = (source.evidenceQuotes ?? []).filter(
    (q): q is string => typeof q === "string" && q.trim().length > 0,
  );
  const positions = sanitizeStoredEvidencePositions(source.evidencePositions ?? []);
  // 位置情報は quote 全件と完全に対応する場合だけ出典として使う。対応が壊れている
  // （外部編集・並べ替え・件数不一致）場合は全件を出所不明として扱う。quote は落とさない。
  const correspond = evidencePositionsCorrespondToQuotes(quotes, positions);
  const seen = new Set<string>();
  const out: QuoteCandidate[] = [];
  quotes.forEach((text, order) => {
    const position = correspond ? positions[order] : undefined;
    const dedupeKey = position ? `index:${position.index}\n${text}` : `unknown\n${text}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    out.push({
      text,
      order,
      ...(position ? { index: position.index } : {}),
      provenance: position ? "verified" : "unknown",
      protective: hasProtective(text),
      groupKey: position ? `index:${position.index}` : `order:${order}`,
    });
  });
  return out;
}

/** 非保護形の並びを「最初と最後を含めて時間順に均等」な順序にする（再帰二分。決定的）。PR #98 から再利用。 */
function evenSpreadOrder<T>(items: readonly T[]): T[] {
  if (items.length <= 2) return [...items];
  const out: T[] = [items[0], items[items.length - 1]];
  const queue: [number, number][] = [[0, items.length - 1]];
  const taken = new Set<number>([0, items.length - 1]);
  while (queue.length > 0) {
    const [lo, hi] = queue.shift() as [number, number];
    if (hi - lo < 2) continue;
    const mid = Math.floor((lo + hi) / 2);
    if (!taken.has(mid)) {
      taken.add(mid);
      out.push(items[mid]);
    }
    queue.push([lo, mid], [mid, hi]);
  }
  return out;
}

/**
 * 発言単位の代表化：同一発言（位置情報の index）由来の複数 quote は、スコア・
 * 候補占有の面で1発言分として扱う。代表は保護形を含む quote を優先し、同順位では
 * 保存順の早いものを選ぶ。出所不明 quote は1件ごとに別発言として扱う（同一発言
 * 由来かどうか確認できないため、束ねて情報を落とさない）。
 */
export function representativeEvidenceQuotes(source: EvidenceAdoptionSource): AdoptedEvidenceQuote[] {
  const byGroup = new Map<string, QuoteCandidate>();
  for (const candidate of candidatesOf(source)) {
    const current = byGroup.get(candidate.groupKey);
    if (!current || (candidate.protective && !current.protective)) byGroup.set(candidate.groupKey, candidate);
  }
  return [...byGroup.values()].sort((a, b) => a.order - b.order).map(stripGroupKey);
}

function stripGroupKey(candidate: QuoteCandidate): AdoptedEvidenceQuote {
  const { groupKey: _groupKey, ...rest } = candidate;
  return rest;
}

/**
 * 用途別採用選定：保存全件から、用途に渡す部分集合を決定的に選ぶ。
 *
 * 優先順位（PR #98 の優先順位付けを再利用）：
 * 1. 保護形（否定・訂正・理由）を含む quote を先に確保する。同一発言由来の
 *    保護形 quote が複数ある場合は対で採用する（否定・理由・条件・感情の両極が
 *    別 quote に分かれている場合に片側だけ選んで誤解を招かないため。ただし
 *    上限を超える分は優先順位で切る）。
 * 2. 残りは発言単位で代表化し、最初と最後を含めて時間順に均等に選ぶ。
 * 同順位では出典確認済みを出所不明より優先する（外部編集 quote は保持するが、
 * 枠が競合する場合は確認済みを先に渡す）。
 *
 * 出力は保存順（時間順）に並べ直す。採用されなかった quote は保存層に残る。
 */
export function adoptEvidenceQuotes(
  source: EvidenceAdoptionSource,
  options: { max?: number } = {},
): AdoptedEvidenceQuote[] {
  const max = options.max ?? EVIDENCE_ADOPTION_MAX;
  const candidates = candidatesOf(source);
  if (max <= 0) return [];
  if (candidates.length <= max) return candidates.map(stripGroupKey);

  const provenanceRank = (c: QuoteCandidate) => (c.provenance === "verified" ? 0 : 1);
  const byPriority = (a: QuoteCandidate, b: QuoteCandidate) =>
    provenanceRank(a) - provenanceRank(b) || a.order - b.order;

  const chosen = new Set<QuoteCandidate>();
  // 1. 保護形を先に確保する（同一発言の保護形は対で入るよう、グループ単位で取る）。
  const protectiveGroups = new Map<string, QuoteCandidate[]>();
  for (const candidate of candidates) {
    if (!candidate.protective) continue;
    const list = protectiveGroups.get(candidate.groupKey) ?? [];
    list.push(candidate);
    protectiveGroups.set(candidate.groupKey, list);
  }
  const protectiveGroupList = [...protectiveGroups.values()].sort((a, b) => byPriority(a[0], b[0]));
  const skippedProtectiveGroups = new Set<string>();
  for (const group of protectiveGroupList) {
    if (chosen.size >= max) break;
    // 同一発言の保護形の組（否定・理由・両極・訂正）は分断しない。組ごと枠に
    // 入らない場合は片側だけを渡さず、組全体を今回の採用から見送る（保存層には
    // 残る）。片側だけの配送は反証・理由を欠いた誤解を招くため、見送りの方が安全。
    // 例外は、まだ何も選ばれておらず組自体が上限を超える場合のみ（その場合は
    // 保護形を全て落とすより上限まで入れる）。
    if (chosen.size + group.length > max && chosen.size > 0) {
      skippedProtectiveGroups.add(group[0].groupKey);
      continue;
    }
    for (const candidate of [...group].sort(byPriority)) {
      if (chosen.size >= max) break;
      chosen.add(candidate);
    }
  }
  // 見送った保護形の組は、後段の代表選定・補充でも片側だけ拾わない（枠が余っても
  // 分断しない。組全体の見送りを後段で崩さない）。
  const notSkipped = (c: QuoteCandidate) => !skippedProtectiveGroups.has(c.groupKey);
  // 2. 残りは発言単位の代表を均等に選ぶ。既に選ばれた発言の代表は重ねない。
  if (chosen.size < max) {
    const chosenGroups = new Set([...chosen].map((c) => c.groupKey));
    const representatives = representativeEvidenceQuotes(source)
      .map((r) => candidates.find((c) => c.order === r.order) as QuoteCandidate)
      .filter((c) => !chosen.has(c) && !chosenGroups.has(c.groupKey) && notSkipped(c))
      .sort(byPriority);
    for (const candidate of evenSpreadOrder(representatives)) {
      if (chosen.size >= max) break;
      chosen.add(candidate);
    }
  }
  // 3. それでも枠が余る場合（発言数が少なく quote が多い場合）は、残りを優先順位で足す。
  if (chosen.size < max) {
    for (const candidate of candidates.filter((c) => !chosen.has(c) && notSkipped(c)).sort(byPriority)) {
      if (chosen.size >= max) break;
      chosen.add(candidate);
    }
  }
  return [...chosen].sort((a, b) => a.order - b.order).map(stripGroupKey);
}

/** 採用選定した quote 文字列だけを返す（配送・形成入力の連結用）。 */
export function adoptedEvidenceQuoteTexts(
  source: EvidenceAdoptionSource,
  options: { max?: number } = {},
): string[] {
  return adoptEvidenceQuotes(source, options).map((q) => q.text);
}

/**
 * スコア用テキスト：発言単位の代表化＋正規化。
 * 同一発言の複数 quote が件数比例で有利にならないよう、1発言につき代表1件だけを
 * 連結し、発言数にも上限を置く。代表は保護形優先（否定・訂正・理由を落とさない）。
 * 判定系（訂正検出・意思検査）はこの関数を使わず保存全件を走査する。
 */
export function evidenceScoreText(
  source: EvidenceAdoptionSource,
  options: { maxUtterances?: number } = {},
): string {
  const maxUtterances = options.maxUtterances ?? EVIDENCE_ADOPTION_MAX;
  const representatives = representativeEvidenceQuotes(source);
  const adopted =
    representatives.length <= maxUtterances
      ? representatives
      : adoptEvidenceQuotes(source, { max: maxUtterances });
  return adopted.map((q) => q.text).join("。");
}
