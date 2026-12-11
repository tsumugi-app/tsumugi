import { codePointLength, isProtectiveSentence, pickExcerpt, sentenceSpansOf, VERBATIM_COPY_MAX_CHARS } from "./evidenceExcerpt";
import { verifyEvidenceReference, type EvidenceReferenceSource } from "./evidenceReference";
import { sanitizeStoredEvidencePositions, sanitizeStoredEvidenceSelection, sha256FingerprintSync } from "./evidenceSelection";
import { stanceOf } from "./personStance";
import type { EvidenceQuotePosition, EvidenceSelectionRecord } from "./types";

/**
 * 根拠保存ステップ B（採用枠の再素材化、オーナー条件付き承認 2026-12-11）。
 * 設計の正：`tsumugi-evidence-storage-bd-design-clarification.md` §1（保持層 P／採用層 A）
 * と readiness §2–§3。作用点は Capture UPDATE の保存時のみで、本モジュールは保存前の
 * `evidenceQuotes`／`evidencePositions` の中身を決める純粋関数だけを持つ。
 * 新しい書き込み経路・保存形式の変更・API 呼び出しは一切ない。
 *
 * 保持層と採用層の分離（オーナー条件 3.3 への回答。PR 説明にも同じ内容を書く）：
 * - 退去した quote 文字列は、`evidenceQuotes` 配列（IndexedDB の MemoryObject と、
 *   Vault では frontmatter の `evidence` JSON）からは**外れる**。退去後にその文字列が
 *   残るのは、由来会話の原文（ユーザーの発言そのもの）と、選択レコード
 *   （index・出典文字数・フィンガープリント・timestamp）だけである。位置情報も
 *   quote と対の配列であるため、退去した分は一緒に外れる。つまり退去は
 *   「文字列の複製を、原文＋選択レコードからの再導出可能性と引き換えに枠から外す」
 *   ことであり、D-0 の解決可能性は「将来も同じ文字列が完全に再現できること」と
 *   同義ではない。
 * - 退去後に原文が編集・削除・意思で利用不可になった場合、その選択は再素材化
 *   できない（D-0 が解決不能／削除／意思を返し、B は何もしない）。その場合に
 *   失われるのは逐語の複製のみで、選択レコードと Memory 本文は残る。これは
 *   12 件枠という設計自体が受け入れている性質であり、B が新たに作る喪失ではないが、
 *   「形式変更が不要であること」と「保存データへの変更が可逆であること」は別である。
 * - 補充で文字列が以前の複製と変わる場合、位置情報は補充した区間そのもの
 *   （index・start・end・新しい文字列のフィンガープリント）で付け直す。以前の
 *   文字列と同一であるかのようには扱わない（フィンガープリントが変わることで
 *   区別できる）。再配置（解決先 index が記録 index と異なる）した選択については、
 *   帰属の曖昧さを避けるため B は作用しない（退去も補充もしない）。
 * - コードを revert しても、既に退去・補充された保存状態は自動では戻らない。
 *   B が書いたデータは旧コードでもそのまま読める（quote ≤ 12 件、位置情報は
 *   全件対応か無し、の不変条件を維持する）が、退去した複製は選択レコードから
 *   B の再導入時または将来の D 解決で再素材化するまで戻らない。
 *
 * 退去の条件（A4 ＋ オーナー条件 3.2）：生存する選択レコードへの対応付けが一意で、
 * D-0 が区間照合まで含めて解決し（区間テキスト＝現在の quote 文字列）、かつ
 * ヒント無しの決定的フォールバックで補充し直した場合に意味の核が維持できることを
 * 決定的に確認できた場合に限る。確認できない場合は退去を見送る（ピン留め）。
 * 補充も同じ意味維持ゲートを通った選択だけを素材化する。
 *
 * 意思との接点（オーナー条件 3.1）：意思が読み取れない回、または対象 Memory／
 * 由来会話に遮断材料が含まれる回は、呼び出し側が `willSkip` を立て、B は丸ごと
 * 見送る（null を返す）。見送りは通常保存の失敗ではなく、呼び出し側は従来の
 * マージで保存を続ける。B は機会的なキャッシュ管理であり、正しさは B に依存しない。
 *
 * 作用条件：位置情報が既存 quote 全件と完全に対応している Memory のみ。
 * 位置情報が無い・対応が壊れている（外部編集を含む）・旧形式の Memory では
 * null を返し、quote に一切作用しない。旧形式 quote の集合が B で縮小することはない。
 */

export const EVIDENCE_FRAME_MAX = 12;

export interface EvidenceFrameNewQuote {
  text: string;
  /** 出典発言 index（検証済み index が割り当てられた場合のみ）。 */
  index?: number;
  /** エクサープト区間（ある場合）。無ければ先頭窓（start=0）。 */
  span?: { start: number; end: number };
}

export interface EvidenceFrameInput {
  existingQuotes: readonly string[] | undefined;
  existingPositions: readonly EvidenceQuotePosition[] | undefined;
  /** 和集合マージ済みの選択レコード（保存済み ∪ 今回検証済み。これ以外の入力は使わない＝復活経路を作らない）。 */
  selection: readonly EvidenceSelectionRecord[];
  newQuotes: readonly EvidenceFrameNewQuote[];
  /** 由来会話のユーザー発言列（Capture の検証と同じ index 空間）。 */
  userTurns: readonly { content: string; timestamp?: string }[];
  /** 意思読み取り不能、または対象に遮断材料が含まれる回は true（B を丸ごと見送る）。 */
  willSkip: boolean;
  /**
   * 発言・quote 文字列のフィンガープリント事前計算（呼び出し側で一度だけ計算して共有する。
   * 性能条件：選択レコードごとに発言列を走査して再計算しない）。無い文字列は同期計算に倒す。
   */
  fingerprints?: ReadonlyMap<string, string>;
}

export interface EvidenceFrameResult {
  quotes: string[];
  positions: EvidenceQuotePosition[];
  /** 枠から退去した既存 quote の件数（観測・テスト用。文字列自体は返さない）。 */
  evictedCount: number;
  /** 過去選択から補充した件数。 */
  replenishedCount: number;
}

// ---- 意味の核の決定的判定 ----
// 形式の判定であり、意味の解釈はしない。保護形（否定・訂正・理由）に加え、条件・対比・
// 感情の両極・判断／願い／迷い（stanceOf が situation 以外と判定する文）を意味の核とする。

const CONDITION_FORM = /もし|場合|条件|たら[、,]|れば[、,]|なら[、,]|ときは|時には|限り/;
const CONTRAST_FORM = /けど|けれど|しかし|一方で|それでも|なのに|でも[、,]/;
const POSITIVE_FEELING = /嬉し|うれし|楽し|安心|ほっと|好き|良かった|よかった/;
const NEGATIVE_FEELING = /つらい|辛い|苦し|しんどい|寂し|さみし|悲し|不安|怖い|こわい|モヤモヤ|もやもや|イライラ|落ち込|悔し|切ない|せつない|虚し|むなし|嫌|きらい/;

const VIEW_FORM = /思う|思っ|感じ|気持ち|気がする|考え|信じ|希望|期待|納得|後悔|諦め|決め|つもり/;

export function isMeaningSentence(sentence: string): boolean {
  // stanceOf の role を "thought" に固定すると全ての文が view になり、状況説明まで
  // 意味の核になってしまう。判断・願い・気持ち・迷いの分類だけを採用し、考えの文は
  // 形式マーカーで拾う。状況説明（「今日は会議の日です。」等）は核に含めない。
  const stance = stanceOf(sentence, "other").stance;
  return (
    isProtectiveSentence(sentence) ||
    CONDITION_FORM.test(sentence) ||
    CONTRAST_FORM.test(sentence) ||
    POSITIVE_FEELING.test(sentence) ||
    NEGATIVE_FEELING.test(sentence) ||
    VIEW_FORM.test(sentence) ||
    stance === "decision" ||
    stance === "wish" ||
    stance === "feeling" ||
    stance === "uncertain"
  );
}

/**
 * 補充候補（原文の連続部分文字列）が意味の核を維持するか、決定的に確認する。
 * 確認できない場合は false（＝退去／補充を見送る）。保証の限界を正直に残す：
 * これは「意味の核を含む文が丸ごと残ること」の形式確認であり、意味そのものの
 * 同一性の証明ではない。だからこそ、少しでも確認できない形はすべて false に倒す。
 *
 * - 候補は原文の slice と完全一致し、複製上限以内であること。
 * - 意味の核を含む文が、候補の境界で部分的に切れていないこと（対象だけが落ちて
 *   否定・条件・理由の向きが変わる形を防ぐ）。
 * - 以前の quote がある場合（退去の可否）：以前の quote に含まれていた文はすべて
 *   候補にも含まれること（以前より誤解を招く切り出しにしない）。感情の両極が
 *   以前にあった場合は候補にも両極があること。
 * - 以前の quote が無い場合（過去選択の補充）：原文の意味の核を含む文がすべて
 *   候補に含まれること。両極がある場合は候補にも両極があること。
 */
export function replenishmentPreservesMeaning(
  original: string,
  previousQuote: string | null,
  candidate: { start: number; end: number; text: string },
): boolean {
  if (!candidate.text || candidate.start < 0 || candidate.end <= candidate.start) return false;
  if (original.slice(candidate.start, candidate.end) !== candidate.text) return false;
  if (codePointLength(candidate.text) > VERBATIM_COPY_MAX_CHARS) return false;

  for (const span of sentenceSpansOf(original)) {
    const sentence = original.slice(span.start, span.end);
    if (!isMeaningSentence(sentence)) continue;
    const overlaps = span.start < candidate.end && candidate.start < span.end;
    const inside = candidate.start <= span.start && span.end <= candidate.end;
    if (overlaps && !inside) return false; // 意味の核の文が境界で切れている
    if (previousQuote === null && !inside) return false; // 補充：原文の核をすべて含むこと
  }

  const reference = previousQuote ?? original;
  if (previousQuote !== null) {
    // 以前の quote の文（切り捨てられた断片を含む）はすべて候補に残ること。
    for (const span of sentenceSpansOf(previousQuote)) {
      const sentence = previousQuote.slice(span.start, span.end);
      if (sentence && !candidate.text.includes(sentence)) return false;
    }
    // 文として分割できない断片（区切りだけ等）は文字列そのもので確認する。
    if (sentenceSpansOf(previousQuote).length === 0 && !candidate.text.includes(previousQuote)) return false;
  }
  if (POSITIVE_FEELING.test(reference) && NEGATIVE_FEELING.test(reference)) {
    if (!POSITIVE_FEELING.test(candidate.text) || !NEGATIVE_FEELING.test(candidate.text)) return false;
  }
  return true;
}

// ---- 優先順位（A3） ----

/** 非保護形の並びを「最初と最後を含めて時間順に均等」な順序にする（再帰二分。決定的）。 */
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

interface Candidate {
  kind: "existing" | "new" | "replenish";
  /** 選択レコード（対応付けできた場合）。ピン留め新規 quote は持たない。 */
  record?: EvidenceSelectionRecord;
  text: string;
  position: EvidenceQuotePosition;
  /** 優先順位の材料：出典 index（時間順）と保護形の有無。 */
  sortIndex: number;
  protective: boolean;
  /** 既存 quote の元の並び（出力順の安定化用）。 */
  existingOrder?: number;
}

/**
 * 採用枠（最大 12 件）を決める。作用条件を満たさない場合は null を返し、
 * 呼び出し側は従来のマージで保存する（B の見送りは保存の失敗ではない）。
 */
export function selectEvidenceFrame(input: EvidenceFrameInput): EvidenceFrameResult | null {
  if (input.willSkip) return null;
  const existingQuotes = input.existingQuotes ?? [];
  if (existingQuotes.length === 0 || existingQuotes.length > EVIDENCE_FRAME_MAX) return null;
  if (new Set(existingQuotes).size !== existingQuotes.length) return null; // 重複文字列は対応付けが曖昧。触らない
  const existingPositions = sanitizeStoredEvidencePositions(input.existingPositions ?? []);
  if (existingPositions.length !== existingQuotes.length) return null; // 位置情報が完全対応でない Memory には作用しない

  const fingerprintOf = (text: string): string => input.fingerprints?.get(text) ?? sha256FingerprintSync(text);
  // 位置情報と quote の完全対応（外部編集で対応が壊れていれば作用範囲から外れる）。
  for (let i = 0; i < existingQuotes.length; i++) {
    const p = existingPositions[i];
    if (p.end - p.start !== existingQuotes[i].length) return null;
    if (p.fingerprint !== fingerprintOf(existingQuotes[i])) return null;
  }

  const selection = sanitizeStoredEvidenceSelection(input.selection);
  if (selection.length === 0) return null;
  const recordsByIndex = new Map<number, EvidenceSelectionRecord[]>();
  for (const record of selection) {
    const list = recordsByIndex.get(record.index) ?? [];
    list.push(record);
    recordsByIndex.set(record.index, list);
  }

  // 発言フィンガープリントは事前計算を共有する（レコードごとの再計算をしない）。
  const turnFingerprints = input.userTurns.map((turn) => fingerprintOf(turn.content));
  const source: EvidenceReferenceSource = {
    status: "available",
    userTurns: input.userTurns.map((turn) => ({
      status: "available" as const,
      content: turn.content,
      ...(turn.timestamp !== undefined ? { timestamp: turn.timestamp } : {}),
    })),
  };
  const verify = (record: EvidenceSelectionRecord, position?: EvidenceQuotePosition) =>
    verifyEvidenceReference(source, record, position, { turnFingerprints });

  const hasProtective = (text: string): boolean =>
    sentenceSpansOf(text).some((span) => isProtectiveSentence(text.slice(span.start, span.end)));

  const pins: Candidate[] = [];
  const pool: Candidate[] = [];
  const materialisedRecords = new Set<EvidenceSelectionRecord>();

  // 既存 quote：対応付けが一意で D-0 の区間照合まで通り、意味維持ゲートも通るものだけが退去可能。
  // それ以外（対応付け不能・解決不能・再配置・意味維持を確認できない）はすべてピン留め。
  existingQuotes.forEach((text, order) => {
    const position = existingPositions[order];
    const records = recordsByIndex.get(position.index) ?? [];
    const correspondences = records.filter((record) => {
      const result = verify(record, position);
      return (
        result.status === "resolved" &&
        !result.relocated &&
        result.span !== null &&
        result.span.text === text
      );
    });
    if (correspondences.length !== 1) {
      // この index の選択は、ピン留め quote が枠を占めている間は補充対象にしない
      // （同一発言の quote が二重に枠へ入る形を作らない）。
      for (const record of records) materialisedRecords.add(record);
      pins.push({ kind: "existing", text, position, sortIndex: position.index, protective: hasProtective(text), existingOrder: order });
      return;
    }
    const record = correspondences[0];
    materialisedRecords.add(record);
    const resolved = verify(record, position);
    const original = resolved.status === "resolved" ? resolved.text : "";
    const fallback = pickExcerpt(original);
    // 退去の可否は、将来の補充そのものが通るゲート（previousQuote 無し）も含めて判定する。
    // 以前の quote 基準だけでは、原文の別の場所にある意味の核が窓から落ちる複製を退去させ、
    // 空きスロットができても二度と補充できない形を作ってしまうため。
    const evictable =
      fallback !== undefined &&
      replenishmentPreservesMeaning(original, text, fallback) &&
      replenishmentPreservesMeaning(original, null, fallback);
    const candidate: Candidate = {
      kind: "existing",
      record,
      text,
      position,
      sortIndex: record.index,
      protective: hasProtective(original),
      existingOrder: order,
    };
    if (evictable) pool.push(candidate);
    else pins.push(candidate);
  });

  if (pins.length > EVIDENCE_FRAME_MAX) return null;

  // 新規 quote：出典 index が割り当てられていないものが混ざる回は、位置情報の
  // 全件対応を B が壊さないよう丸ごと見送る（従来マージに委ねる）。
  const existingTexts = new Set(existingQuotes);
  const newTexts = new Set<string>();
  for (const quote of input.newQuotes) {
    if (existingTexts.has(quote.text) || newTexts.has(quote.text)) continue; // 従来どおり文字列で重複排除
    if (quote.index === undefined) return null;
    newTexts.add(quote.text);
    const position: EvidenceQuotePosition = {
      index: quote.index,
      start: quote.span?.start ?? 0,
      end: quote.span?.end ?? quote.text.length,
      fingerprint: fingerprintOf(quote.text),
    };
    if (position.end - position.start !== quote.text.length) return null;
    // 対応する選択レコード（同じ index で、現在の発言と指紋が一致するもの）。
    const record = (recordsByIndex.get(quote.index) ?? []).find(
      (r) => turnFingerprints[quote.index as number] === r.fingerprint,
    );
    if (record) materialisedRecords.add(record);
    const original = input.userTurns[quote.index]?.content ?? quote.text;
    pool.push({
      kind: "new",
      ...(record ? { record } : {}),
      text: quote.text,
      position,
      sortIndex: quote.index,
      protective: hasProtective(original),
    });
  }

  // 過去選択の補充候補：まだ素材化されておらず、D-0 で再配置なく解決でき、
  // ヒント無しフォールバックが意味維持ゲートを通るものだけ。
  // 入力は和集合マージ済み選択レコードのみ（複製から選択を再構成しない＝復活させない）。
  for (const record of selection) {
    if (materialisedRecords.has(record)) continue;
    const result = verify(record);
    if (result.status !== "resolved" || result.relocated) continue;
    const fallback = pickExcerpt(result.text);
    if (!fallback) continue;
    if (!replenishmentPreservesMeaning(result.text, null, fallback)) continue;
    if (existingTexts.has(fallback.text) || newTexts.has(fallback.text)) continue;
    if (pool.some((c) => c.text === fallback.text)) continue; // 文字列の重複排除（従来マージと同じ）
    pool.push({
      kind: "replenish",
      record,
      text: fallback.text,
      position: {
        index: record.index,
        start: fallback.start,
        end: fallback.end,
        fingerprint: fingerprintOf(fallback.text),
      },
      sortIndex: record.index,
      protective: hasProtective(result.text),
    });
  }

  // 優先順位：保護形を含む発言を先に確保し、残りは最初と最後を含めて時間順に均等（A3）。
  // 同順位では既存の素材化を新規より、新規を補充より優先して枠の churn を抑える。
  const kindRank = { existing: 0, new: 1, replenish: 2 } as const;
  const byIndexThenKind = (a: Candidate, b: Candidate): number =>
    a.sortIndex - b.sortIndex || kindRank[a.kind] - kindRank[b.kind];
  const protectivePool = pool.filter((c) => c.protective).sort(byIndexThenKind);
  const restPool = evenSpreadOrder(pool.filter((c) => !c.protective).sort(byIndexThenKind));
  const priorityOrder = [...protectivePool, ...restPool];

  const slots = EVIDENCE_FRAME_MAX - pins.length;
  const chosen = priorityOrder.slice(0, slots);
  const chosenSet = new Set(chosen);
  const evictedCount = pool.filter((c) => c.kind === "existing" && !chosenSet.has(c)).length;
  const replenishedCount = chosen.filter((c) => c.kind === "replenish").length;

  // 出力順：既存 quote は元の並びを保ち、新規・補充は出典 index 順に後ろへ足す（安定性）。
  const retainedExisting = [...pins, ...chosen.filter((c) => c.kind === "existing")].sort(
    (a, b) => (a.existingOrder ?? 0) - (b.existingOrder ?? 0),
  );
  const additions = chosen
    .filter((c) => c.kind !== "existing")
    .sort((a, b) => a.sortIndex - b.sortIndex || kindRank[a.kind] - kindRank[b.kind]);
  const frame = [...retainedExisting, ...additions];

  return {
    quotes: frame.map((c) => c.text),
    positions: frame.map((c) => c.position),
    evictedCount,
    replenishedCount,
  };
}
