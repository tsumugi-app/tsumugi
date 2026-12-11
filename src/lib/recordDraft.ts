/**
 * 記録汚染対策 段階1：構造化記録の検証・描画・意思最終検査（決定的処理のみ）。
 *
 * 背景（tsumugi-record-contamination-design.md §9）：
 * - 「記録しておいて」への応答は会話モデルの自由文であり、AIの見立て・提案への
 *   反応の取り違え・会話過程の瑣末事がそのまま「記録」になっていた。
 * - 段階1では生成者は会話モデルのまま、記録依頼のターンだけ構造化封筒
 *   （項目＋出所＋状態＋根拠引用）で出させ、保存・表示前にシステムが検証する。
 *   記録本文と見立てはシステム側で分離して描画する（表示形式A：自然な文章）。
 * - 構造化は出所と参照の整合を保証するが、項目文が根拠発言に意味的に
 *   支持されていることまでは保証しない（誤分類・過大解釈は回帰対象として残る）。
 *
 * 適用範囲（検出器の精度不足への対処）：
 * - 現行検出器（looksLikeRecordRequest）は合成コーパスで recall 47.3% /
 *   precision 50.0%。検出器を保護の単独信号にはしない。
 * - 封筒形式の指示は検出器が反応したターンだけ条件付きで追加し、指示文自体が
 *   「明示的な記録依頼の場合のみ封筒で返す。それ以外は通常どおり応答する」と
 *   条件付けする。誤検出（記録機能への質問・否定等）ではモデルが通常応答を
 *   返し、封筒が無い応答は従来どおり素通りする（誤った記録生成は起きない）。
 * - 検出漏れ（暗黙の記録依頼）は従来の自由文記録に落ちる残余として明示する。
 *   記録モード節（常時提示）は維持し、保護を先に削除しない。
 * - isRecordTurn は検出器ではなく、封筒が実際に生成・検証された場合にだけ付ける。
 *   誤検出で通常応答が履歴保護（プレースホルダ置換）の対象になることはない。
 *
 * 根拠参照の形：設計 §9.2 の index 参照ではなく、本人の発言からの逐語引用
 * （evidenceQuote）を必須とし、実在する本人発言への部分文字列照合で検証する。
 * 会話モデルはターンIDや正確なindexを知らないため、引用照合の方が
 * 「根拠参照の実在と役割（本人の発言であること）」を決定的に保証できる。
 * AI発言の文言を本人の根拠として引用する形は照合で落ちる。
 */

import { sha256FingerprintSync } from "./evidenceSelection";

/** 記録封筒の開始マーカー。応答の先頭行がこれと一致する場合だけ封筒として扱う。 */
export const RECORD_ENVELOPE_MARKER = "[[TSUMUGI_RECORD_V1]]";

/**
 * 検証済み記録ペイロードをストリーム末尾へ付ける区切り（NUL文字を含み、
 * モデル出力に実質出現し得ない。debug envelope と同型）。
 * クライアントは表示・保存前に必ずここで分離する。
 */
export const RECORD_PAYLOAD_DELIMITER = "\u0000TSUMUGI_RECORD_PAYLOAD_V1\u0000";

export type RecordProvenance =
  | "person_fact"
  | "person_emotion_opinion_judgment"
  | "ai_proposal"
  | "person_reaction_to_proposal"
  | "ai_inference"
  | "undecided_plan_wish";

export type RecordState =
  | "stated"
  | "experienced"
  | "considered"
  | "conditional"
  | "undecided"
  | "negated"
  | "corrected"
  | "refused_or_retracted";

export type RecordDropReason =
  | "parse"
  | "schema"
  | "invalid_reference"
  | "insufficient_grounds"
  | "will_blocked"
  | "duplicate"
  | "group_excluded";

export interface RecordItem {
  id: string;
  /** 表示可能な一文。表示形式そのものではない（描画はシステムが行う）。 */
  text: string;
  provenance: RecordProvenance;
  state: RecordState;
  /** 本人の発言からの逐語引用（ai_proposal では提案対象の文脈引用）。 */
  evidenceQuote: string;
  /** evidenceQuote が解決したターン（turns 配列内の位置）。検証時に確定する。 */
  evidenceTurnIndex?: number;
  /** 解決したターンの timestamp（安定参照の補助。turnId が無いため）。 */
  evidenceTurnTimestamp?: string;
  /** person_reaction_to_proposal の場合に必須：AI提案からの逐語引用。 */
  proposalQuote?: string;
  /** 切り離すと意味が変わる項目群（否定・条件・訂正・両極など）の識別子。 */
  group?: string;
}

export interface RecordDraft {
  version: 1;
  status: "complete" | "partial" | "failed";
  /** ai_inference は含めない。ai_proposal は文脈項目として含みうるが本文描画には出さない。 */
  items: RecordItem[];
  /** 見立ても求められた場合のみ。記録として保存しない（派生物として明示する）。 */
  opinionItems: Array<{ text: string }>;
  validation: {
    droppedItemCount: number;
    reasons: RecordDropReason[];
  };
  /** 派生物であることの明示。Capture・理解形成で新しい本人発言として扱わないための印。 */
  derivative: true;
  /**
   * 方式A（出所メタデータ、2026-12-11）：描画済み記録本文（保存される content）の
   * SHA-256 フィンガープリント（hex 先頭16桁）。表示・Capture文脈利用・再統合の
   * 各時点で本文と照合し、不一致ならペイロードを失効させ出所不明として扱う
   * （本文自体は削除・書き換えしない）。照合専用で本文復元には使わない。
   * ハッシュの無い旧ペイロードは、描画結果と本文が一致する場合に限って
   * 対応確認済みとして移行し、それ以外は出所不明として扱う。
   */
  bodyHash?: string;
}

export interface RecordTurnLike {
  role: string;
  content: string;
  timestamp?: string;
}

const PROVENANCES: ReadonlySet<string> = new Set([
  "person_fact",
  "person_emotion_opinion_judgment",
  "ai_proposal",
  "person_reaction_to_proposal",
  "ai_inference",
  "undecided_plan_wish",
]);

const STATES: ReadonlySet<string> = new Set([
  "stated",
  "experienced",
  "considered",
  "conditional",
  "undecided",
  "negated",
  "corrected",
  "refused_or_retracted",
]);

const MAX_ITEMS = 40;
const MAX_ITEM_TEXT_CHARS = 400;
const MAX_OPINION_ITEMS = 10;
const MAX_OPINION_TEXT_CHARS = 1000;
const MIN_QUOTE_CODE_POINTS = 2;

function normalizeForMatch(s: string): string {
  return s.normalize("NFKC").replace(/\s+/g, "");
}

function codePointLength(s: string): number {
  return [...s].length;
}

/**
 * 記録依頼の可能性があるターンだけ追加する条件付き指示。
 * 常時提示の記録モード節は維持し、これは出力形式の指定だけを担う。
 * 指示自体が条件付けされているため、誤検出ターンでも通常応答が返る。
 */
export function buildRecordEnvelopeInstruction(): string {
  return `\n\n=== 記録の出力形式（このターンのみ） ===
現在のユーザー発言が、ここまでの会話の記録・整理を明示的に依頼している場合に限り、
応答は次の形式だけにすること。それ以外（記録機能への質問、記録しないでという否定、
通常の会話・相談）の場合はこの形式を使わず、通常どおり応答すること。

1行目に ${RECORD_ENVELOPE_MARKER} とだけ書き、続けて次のJSONオブジェクトを1つだけ出力する。
前後に説明文・見出し・挨拶を付けない。

{"items":[{"text":"表示可能な一文","provenance":"person_fact","state":"stated","evidenceQuote":"本人の発言からの逐語の短い抜粋"}],"opinionItems":[]}

- provenance は次の6区分のいずれか：
  person_fact（本人が明示した事実）／person_emotion_opinion_judgment（本人の感情・意見・判断）／
  ai_proposal（AIからの提案そのもの。本人の事実ではない）／
  person_reaction_to_proposal（AIの提案に対する本人の反応）／
  ai_inference（AIの見立て・推論）／undecided_plan_wish（未確定の予定や希望）。
- ai_inference の項目は items に入れない。見立ても求められた場合だけ opinionItems に
  {"text":"見立て"} の形で入れる。記録だけを求められた場合は opinionItems を空にする。
- state は stated／experienced／considered／conditional／undecided／negated／corrected／
  refused_or_retracted のいずれか。検討中・条件付き・未確定・否定・訂正を、
  確定した事実と同じ形にしない。
- evidenceQuote は、本人の発言からそのままコピーした逐語の抜粋にする（言い換えない）。
  本人の発言に無い内容は項目にしない。AI自身の発言は根拠にできない。
- person_reaction_to_proposal の項目には proposalQuote（対象となったAI提案からの逐語抜粋）も付ける。
  提案への「いいね」等の反応は反応としてだけ書き、採用・嗜好・経験・確定した予定に変換しない。
- text は項目ごとに一文。会話に出ていない新しい事実・因果・感情・見立てを追加しない。
  リンクが開けなかった等の会話の進行そのものは記録に入れない。
- 否定・条件・訂正・感情の両極など、切り離すと意味が変わる項目には同じ "group" 文字列を付ける。
===`;
}

/** 応答先頭が封筒マーカーか（先頭の空白・改行は許容する）。 */
export function startsWithRecordEnvelope(text: string): boolean {
  return text.replace(/^\s+/, "").startsWith(RECORD_ENVELOPE_MARKER);
}

/**
 * 先頭バッファがマーカー判定に十分か。マーカーと一致する可能性が残る間は
 * バッファし続け、一致し得なくなった時点で通常ストリームへ倒す。
 */
export function recordEnvelopeHeadDecision(buffered: string): "envelope" | "normal" | "wait" {
  const head = buffered.replace(/^\s+/, "");
  if (head.startsWith(RECORD_ENVELOPE_MARKER)) return "envelope";
  if (head.length === 0) return "wait";
  if (RECORD_ENVELOPE_MARKER.startsWith(head)) return "wait";
  return "normal";
}

interface RawRecordItem {
  text?: unknown;
  provenance?: unknown;
  state?: unknown;
  evidenceQuote?: unknown;
  proposalQuote?: unknown;
  group?: unknown;
}

/** 封筒本文（マーカー以降）からJSONオブジェクトを取り出す。失敗は null。 */
export function parseRecordEnvelopeBody(body: string): { items: RawRecordItem[]; opinionItems: Array<{ text: string }> } | null {
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.slice(start, end + 1));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const obj = parsed as { items?: unknown; opinionItems?: unknown };
  if (!Array.isArray(obj.items)) return null;
  const opinionItems: Array<{ text: string }> = [];
  if (Array.isArray(obj.opinionItems)) {
    for (const raw of obj.opinionItems.slice(0, MAX_OPINION_ITEMS)) {
      const text = (raw as { text?: unknown } | null)?.text;
      if (typeof text === "string" && text.trim() && text.length <= MAX_OPINION_TEXT_CHARS) {
        opinionItems.push({ text: text.trim() });
      }
    }
  }
  return { items: obj.items.slice(0, MAX_ITEMS) as RawRecordItem[], opinionItems };
}

/** 引用が解決するターン位置（同文が複数あれば最後のもの。直近の発言を指すのが自然なため）。 */
function resolveQuoteTurn(quote: string, turns: readonly RecordTurnLike[], role: string): number | null {
  const needle = normalizeForMatch(quote);
  if (codePointLength(needle) < MIN_QUOTE_CODE_POINTS) return null;
  let found: number | null = null;
  for (let i = 0; i < turns.length; i++) {
    if (turns[i].role !== role) continue;
    if (normalizeForMatch(turns[i].content).includes(needle)) found = i;
  }
  return found;
}

/**
 * 封筒の項目を検証する。検証を通った項目だけが記録になる。
 * - 出所・状態の欠落、不正な値：schema で落とす
 * - ai_inference が items にある：落とす（見立ては記録本文に入れない）
 * - 根拠引用が本人の発言に実在しない：invalid_reference で落とす
 * - 反応項目に提案引用が無い／AI発言に実在しない：insufficient_grounds で落とす
 * - 重複（同一本文＋同一根拠引用）：1件に寄せる（証拠数として数えない）
 * - group の一部が落ちたら群全体を落とす（否定・条件・訂正・両極を切り離さない）
 * - 否定・訂正・条件の項目が落ちたら、同じ根拠引用を共有する項目も落とす
 *   （切り離した結果、残った記録が誤りになる形を防ぐ）
 */
const SEVERING_STATES: ReadonlySet<string> = new Set(["negated", "corrected", "conditional"]);

/**
 * group 除外と切り離し（否定・訂正・条件の項目が落ちたら同じ根拠引用を共有する
 * 項目も落とす）を閉包まで反復適用する。単一パスでは、group 経由で落ちた条件
 * 項目と同じ引用を共有する group 外項目が、条件から切り離されたまま生き残る
 * （独立差分確認 2026-12-11 で再現）。同じ引用を共有する否定・訂正・条件の
 * 項目自体が生き残っている場合は切り離しにならない。
 */
function propagateDropsToClosure(
  entries: Array<{ item: RecordItem; dropped: boolean }>,
  initialSeveredQuotes: ReadonlySet<string>,
  onPropagatedDrop: () => void
): void {
  const severedQuotes = new Set(initialSeveredQuotes);
  let changed = true;
  while (changed) {
    changed = false;
    const droppedGroups = new Set(
      entries.filter((e) => e.dropped && e.item.group).map((e) => e.item.group as string)
    );
    for (const entry of entries) {
      if (entry.dropped) continue;
      const quote = normalizeForMatch(entry.item.evidenceQuote);
      const severingSurvives = entries.some(
        (other) =>
          !other.dropped &&
          SEVERING_STATES.has(other.item.state) &&
          normalizeForMatch(other.item.evidenceQuote) === quote
      );
      const dropByGroup = entry.item.group !== undefined && droppedGroups.has(entry.item.group);
      const dropBySevering = severedQuotes.has(quote) && !severingSurvives;
      if (dropByGroup || dropBySevering) {
        entry.dropped = true;
        changed = true;
        onPropagatedDrop();
        if (SEVERING_STATES.has(entry.item.state)) severedQuotes.add(quote);
      }
    }
  }
}

export function validateRecordItems(
  rawItems: readonly RawRecordItem[],
  turns: readonly RecordTurnLike[]
): { items: RecordItem[]; droppedItemCount: number; reasons: RecordDropReason[] } {
  const reasons: RecordDropReason[] = [];
  const addReason = (r: RecordDropReason) => {
    if (!reasons.includes(r)) reasons.push(r);
  };
  interface Candidate {
    item: RecordItem;
    dropped: boolean;
  }
  const candidates: Candidate[] = [];
  const seen = new Set<string>();

  rawItems.forEach((raw, index) => {
    const drop = (reason: RecordDropReason) => {
      addReason(reason);
      candidates.push({
        item: {
          id: `record-item-${index}`,
          text: typeof raw?.text === "string" ? raw.text : "",
          provenance: "person_fact",
          state: "stated",
          evidenceQuote: typeof raw?.evidenceQuote === "string" ? raw.evidenceQuote : "",
          ...(typeof raw?.group === "string" && raw.group ? { group: raw.group } : {}),
        },
        dropped: true,
      });
    };
    if (!raw || typeof raw !== "object") return drop("schema");
    const text = typeof raw.text === "string" ? raw.text.trim() : "";
    const provenance = typeof raw.provenance === "string" ? raw.provenance : "";
    const state = typeof raw.state === "string" ? raw.state : "";
    const evidenceQuote = typeof raw.evidenceQuote === "string" ? raw.evidenceQuote.trim() : "";
    if (!text || text.length > MAX_ITEM_TEXT_CHARS || !PROVENANCES.has(provenance) || !STATES.has(state)) {
      return drop("schema");
    }
    if (text.includes(RECORD_ENVELOPE_MARKER) || text.includes(RECORD_PAYLOAD_DELIMITER)) return drop("schema");
    // 見立ては記録項目に入れない。opinionItems へ移しもしない
    // （求められていない見立てを、検証の名目で表面化させないため）。
    if (provenance === "ai_inference") return drop("schema");
    if (!evidenceQuote) return drop("insufficient_grounds");

    const isProposalContext = provenance === "ai_proposal";
    const evidenceTurnIndex = resolveQuoteTurn(evidenceQuote, turns, isProposalContext ? "ai" : "user");
    if (evidenceTurnIndex === null) return drop("invalid_reference");

    let proposalQuote: string | undefined;
    if (provenance === "person_reaction_to_proposal") {
      proposalQuote = typeof raw.proposalQuote === "string" ? raw.proposalQuote.trim() : undefined;
      if (!proposalQuote || resolveQuoteTurn(proposalQuote, turns, "ai") === null) {
        return drop("insufficient_grounds");
      }
    }

    const dedupeKey = `${normalizeForMatch(text)}|${normalizeForMatch(evidenceQuote)}`;
    if (seen.has(dedupeKey)) return drop("duplicate");
    seen.add(dedupeKey);

    candidates.push({
      item: {
        id: `record-item-${index}`,
        text,
        provenance: provenance as RecordProvenance,
        state: state as RecordState,
        evidenceQuote,
        evidenceTurnIndex,
        ...(turns[evidenceTurnIndex].timestamp ? { evidenceTurnTimestamp: turns[evidenceTurnIndex].timestamp } : {}),
        ...(proposalQuote ? { proposalQuote } : {}),
        ...(typeof raw.group === "string" && raw.group ? { group: raw.group } : {}),
      },
      dropped: false,
    });
  });

  // group の一部が落ちたら群全体を落とし、否定・訂正・条件の項目が落ちたら
  // 同じ根拠引用を共有する項目も落とす。伝播は閉包まで反復する
  // （group 経由で落ちた条件項目と同一引用の項目が切り離されて残らないように）。
  const severedQuotes = new Set(
    candidates
      .filter((c) => c.dropped && SEVERING_STATES.has(c.item.state) && c.item.evidenceQuote)
      .map((c) => normalizeForMatch(c.item.evidenceQuote))
  );
  // 落ちた項目の state は検証前でも読める範囲で保持する（上の drop は state を既定値にするため、
  // ここでは元の raw から拾い直す）。
  rawItems.forEach((raw) => {
    const state = typeof raw?.state === "string" ? raw.state : "";
    const quote = typeof raw?.evidenceQuote === "string" ? raw.evidenceQuote.trim() : "";
    if (SEVERING_STATES.has(state) && quote) {
      severedQuotes.add(normalizeForMatch(quote));
    }
  });
  propagateDropsToClosure(candidates, severedQuotes, () => addReason("group_excluded"));

  const items = candidates.filter((c) => !c.dropped).map((c) => c.item);
  return { items, droppedItemCount: candidates.length - items.length, reasons };
}

/** 封筒本文全体から検証済み RecordDraft を作る。パース失敗・有効項目ゼロは failed。 */
export function buildRecordDraft(envelopeBody: string, turns: readonly RecordTurnLike[]): RecordDraft {
  const parsed = parseRecordEnvelopeBody(envelopeBody);
  if (!parsed) {
    return {
      version: 1,
      status: "failed",
      items: [],
      opinionItems: [],
      validation: { droppedItemCount: 0, reasons: ["parse"] },
      derivative: true,
    };
  }
  const { items, droppedItemCount, reasons } = validateRecordItems(parsed.items, turns);
  const recordItems = items.filter((item) => item.provenance !== "ai_proposal");
  if (recordItems.length === 0) {
    return {
      version: 1,
      status: "failed",
      items: [],
      opinionItems: [],
      validation: { droppedItemCount: Math.max(droppedItemCount, parsed.items.length), reasons: reasons.length ? reasons : ["insufficient_grounds"] },
      derivative: true,
    };
  }
  return {
    version: 1,
    status: droppedItemCount > 0 ? "partial" : "complete",
    items,
    opinionItems: parsed.opinionItems,
    validation: { droppedItemCount, reasons },
    derivative: true,
  };
}

export const RECORD_FAILED_TEXT =
  "記録を作れませんでした。会話は保存されています。もう一度「記録して」と送ると再試行できます。";

/**
 * 表示形式A（自然な文章）の決定的描画。項目文の連結のみで、新しい事実・因果・
 * 感情・見立てを追加しない。表示のための新規AI呼び出しは行わない。
 * ai_proposal（文脈項目）は本文に出さない。見立ては記録本文と分離して出す。
 */
export function renderRecordDraft(draft: RecordDraft): string {
  if (draft.status === "failed") return RECORD_FAILED_TEXT;
  const body = draft.items
    .filter((item) => item.provenance !== "ai_proposal")
    .map((item) => item.text)
    .join("");
  const parts = [body];
  if (draft.status === "partial") {
    // 意思遮断による除外では、対象の内容や件数の手がかりを出さない。
    parts.push(
      draft.validation.reasons.includes("will_blocked")
        ? "※一部は記録に含めていません。"
        : `※一部（${draft.validation.droppedItemCount}件）は根拠を確認できなかったため記録に含めていません。`
    );
  }
  if (draft.opinionItems.length > 0) {
    parts.push(`―― 見立て：${draft.opinionItems.map((o) => o.text).join("")}`);
  }
  return parts.filter(Boolean).join("\n\n");
}

/**
 * 意思の決定的最終検査（クライアント側、保存前）。
 * blockedClaimStatements は意思計画（prepareDeliveryWillPlan）の遮断 claim 言明。
 * - 遮断言明を含む項目は落とす。ただし、その言明が根拠となった現在の会話の
 *   本人発言そのものに含まれている場合（本人が今明示的に述べた内容）は、
 *   現在の記録として保持する。過去の意思は解除されず、前提・理解の根拠への
 *   再登録は Capture 側の既存ガードが止める。過去の遮断材料を補足に使わない。
 * - 見立て（opinionItems）に遮断言明が含まれる場合は例外なく落とす。
 * - 言い換え派生は捕捉できない（配送側最終検査と同じ限界）。
 */
export function applyRecordWillFinalCheck(
  draft: RecordDraft,
  blockedClaimStatements: readonly string[],
  turns: readonly RecordTurnLike[]
): RecordDraft {
  if (draft.status === "failed" || blockedClaimStatements.length === 0) return draft;
  const blocked = blockedClaimStatements.map(normalizeForMatch).filter((s) => s.length >= 4);
  if (blocked.length === 0) return draft;
  const containsBlocked = (text: string) => {
    const normalized = normalizeForMatch(text);
    return blocked.some((s) => normalized.includes(s));
  };
  let dropped = 0;
  const entries = draft.items.map((item) => {
    if (!containsBlocked(item.text)) return { item, dropped: false };
    const evidenceTurn =
      item.evidenceTurnIndex !== undefined ? turns[item.evidenceTurnIndex] : undefined;
    // 項目に含まれる遮断言明のすべてが、根拠となった現在の本人発言に含まれている
    // 場合だけ現在の記録として保持する（1件でも根拠の無い遮断言明があれば落とす）。
    const blockedInItem = blocked.filter((s) => normalizeForMatch(item.text).includes(s));
    const statedNow =
      evidenceTurn?.role === "user" &&
      blockedInItem.every((s) => normalizeForMatch(evidenceTurn.content).includes(s));
    if (statedNow && item.provenance !== "ai_proposal") return { item, dropped: false };
    dropped++;
    return { item, dropped: true };
  });
  // 最終検査で落ちた項目への依存を閉包まで伝播させる（検証時の group 除外と
  // 同じ規則。条件・否定・訂正の項目だけが落ちて、残りが無条件の記録になる形、
  // および group 経由で落ちた条件項目と同一引用の項目が切り離されて残る形を防ぐ）。
  const severedQuotes = new Set(
    entries
      .filter((e) => e.dropped && SEVERING_STATES.has(e.item.state))
      .map((e) => normalizeForMatch(e.item.evidenceQuote))
  );
  propagateDropsToClosure(entries, severedQuotes, () => {
    dropped++;
  });
  const propagatedItems = entries.filter((e) => !e.dropped).map((e) => e.item);
  const keptOpinion = draft.opinionItems.filter((o) => {
    if (!containsBlocked(o.text)) return true;
    dropped++;
    return false;
  });
  if (dropped === 0) return draft;
  const recordItems = propagatedItems.filter((item) => item.provenance !== "ai_proposal");
  if (recordItems.length === 0) {
    return {
      version: 1,
      status: "failed",
      items: [],
      opinionItems: [],
      validation: {
        droppedItemCount: draft.validation.droppedItemCount + dropped,
        reasons: [...new Set([...draft.validation.reasons, "will_blocked" as RecordDropReason])],
      },
      derivative: true,
    };
  }
  return {
    ...draft,
    status: "partial",
    items: propagatedItems,
    opinionItems: keptOpinion,
    validation: {
      droppedItemCount: draft.validation.droppedItemCount + dropped,
      reasons: [...new Set([...draft.validation.reasons, "will_blocked" as RecordDropReason])],
    },
  };
}

/** 保存・受信したペイロードの形を検証する（信頼できない入力として扱う）。 */
export function sanitizeRecordDraft(input: unknown): RecordDraft | null {
  if (typeof input !== "object" || input === null) return null;
  const obj = input as Partial<RecordDraft>;
  if (obj.version !== 1 || obj.derivative !== true) return null;
  if (obj.status !== "complete" && obj.status !== "partial" && obj.status !== "failed") return null;
  if (!Array.isArray(obj.items) || !Array.isArray(obj.opinionItems)) return null;
  const items: RecordItem[] = [];
  for (const raw of obj.items.slice(0, MAX_ITEMS)) {
    if (!raw || typeof raw !== "object") return null;
    const item = raw as Partial<RecordItem>;
    if (
      typeof item.id !== "string" ||
      typeof item.text !== "string" ||
      !item.text.trim() ||
      item.text.length > MAX_ITEM_TEXT_CHARS ||
      typeof item.provenance !== "string" ||
      !PROVENANCES.has(item.provenance) ||
      item.provenance === "ai_inference" ||
      typeof item.state !== "string" ||
      !STATES.has(item.state) ||
      typeof item.evidenceQuote !== "string" ||
      !item.evidenceQuote.trim()
    ) {
      return null;
    }
    items.push({
      id: item.id,
      text: item.text,
      provenance: item.provenance as RecordProvenance,
      state: item.state as RecordState,
      evidenceQuote: item.evidenceQuote,
      ...(typeof item.evidenceTurnIndex === "number" && Number.isInteger(item.evidenceTurnIndex)
        ? { evidenceTurnIndex: item.evidenceTurnIndex }
        : {}),
      ...(typeof item.evidenceTurnTimestamp === "string"
        ? { evidenceTurnTimestamp: item.evidenceTurnTimestamp }
        : {}),
      ...(typeof item.proposalQuote === "string" ? { proposalQuote: item.proposalQuote } : {}),
      ...(typeof item.group === "string" && item.group ? { group: item.group } : {}),
    });
  }
  const opinionItems: Array<{ text: string }> = [];
  for (const raw of obj.opinionItems.slice(0, MAX_OPINION_ITEMS)) {
    const text = (raw as { text?: unknown } | null)?.text;
    if (typeof text !== "string" || !text.trim() || text.length > MAX_OPINION_TEXT_CHARS) return null;
    opinionItems.push({ text });
  }
  const validation = obj.validation;
  if (
    !validation ||
    typeof validation.droppedItemCount !== "number" ||
    !Array.isArray(validation.reasons)
  ) {
    return null;
  }
  if (obj.status !== "failed" && items.filter((i) => i.provenance !== "ai_proposal").length === 0) {
    return null;
  }
  // bodyHash は任意（旧ペイロードには無い）だが、ある場合は形式が正しくなければ
  // ペイロード全体を信用しない（壊れた出所情報を部分的に使わない）。
  if (obj.bodyHash !== undefined && (typeof obj.bodyHash !== "string" || !/^[0-9a-f]{16}$/.test(obj.bodyHash))) {
    return null;
  }
  return {
    version: 1,
    status: obj.status,
    items,
    opinionItems,
    validation: {
      droppedItemCount: validation.droppedItemCount,
      reasons: validation.reasons.filter((r): r is RecordDropReason => typeof r === "string"),
    },
    derivative: true,
    ...(obj.bodyHash !== undefined ? { bodyHash: obj.bodyHash } : {}),
  };
}

/** 描画済み記録本文の照合用ハッシュ（SHA-256 hex 先頭16桁）。 */
export function recordBodyHash(body: string): string {
  return sha256FingerprintSync(body);
}

/** 保存される本文に対してハッシュを付けたペイロードを返す（生成時・移行時）。 */
export function withRecordBodyHash(draft: RecordDraft, body: string): RecordDraft {
  return { ...draft, bodyHash: recordBodyHash(body) };
}

/**
 * ペイロードと現在の本文の対応が確認できるか。
 * - bodyHash がある：ハッシュ一致のみ。
 * - bodyHash が無い旧ペイロード：描画結果が本文と完全一致する場合のみ対応確認済み
 *   （正規化等で一致しないものは確認不能＝出所不明として扱い、本文は保持する）。
 */
export function recordDraftBodyMatches(draft: RecordDraft, body: string): boolean {
  if (draft.bodyHash !== undefined) return draft.bodyHash === recordBodyHash(body);
  return renderRecordDraft(draft) === body;
}

/**
 * 旧ペイロード（bodyHash 無し）の移行。現在の本文と根拠の対応が確認できる
 * （描画結果＝本文）場合に限ってハッシュを付けて返し、確認不能なら null
 * （呼び出し側は出所不明として扱い、記録本文は保持する。推測で補わない）。
 * 既にハッシュがある場合は照合が通る場合のみそのまま返す。
 */
export function migrateRecordDraftBodyHash(draft: RecordDraft, body: string): RecordDraft | null {
  if (!recordDraftBodyMatches(draft, body)) return null;
  return draft.bodyHash !== undefined ? draft : withRecordBodyHash(draft, body);
}

/**
 * Capture 入力での記録ターンの扱い：構造化記録は派生物であり、新しい本人発言
 * ではない。検証済み項目だけを派生物として明示して文脈に渡し、見立てと
 * 部分記録の注記は渡さない。ペイロードが無い・壊れている場合は null を返し、
 * 呼び出し側は従来どおり AI 応答の文脈として扱う（根拠にはならない）。
 * メタデータ欠落時に派生記録を本人の独立した証拠として扱わないための安全側既定。
 */
export function captureContextLineForRecordTurn(turn: { content: string; recordDraft?: unknown }): string | null {
  const draft = sanitizeRecordDraft(turn.recordDraft);
  if (!draft || draft.status === "failed") return null;
  // 本文ハッシュ照合（方式A）：本文が編集され対応が確認できないペイロードは
  // 出所不明として扱い、検証済み項目として文脈へ渡さない（本文自体は保持される）。
  if (!recordDraftBodyMatches(draft, turn.content)) return null;
  const lines = draft.items
    .filter((item) => item.provenance !== "ai_proposal")
    .map((item) => `- ${item.text}`);
  if (lines.length === 0) return null;
  return `[記録（派生物。本人の新しい発言ではなく、根拠として数えない）]\n${lines.join("\n")}`;
}

/** ストリーム末尾の記録ペイロードを分離する（クライアント側）。 */
export function splitRecordPayload(fullText: string): { visibleText: string; draft: RecordDraft | null } {
  const idx = fullText.indexOf(RECORD_PAYLOAD_DELIMITER);
  if (idx === -1) return { visibleText: fullText, draft: null };
  const visibleText = fullText.slice(0, idx);
  const payloadText = fullText.slice(idx + RECORD_PAYLOAD_DELIMITER.length);
  try {
    const draft = sanitizeRecordDraft(JSON.parse(payloadText));
    return { visibleText, draft };
  } catch {
    // debug envelope が後続する場合は、その区切り（NUL）で切って再試行する。
    const nul = payloadText.indexOf("\u0000");
    if (nul !== -1) {
      try {
        const draft = sanitizeRecordDraft(JSON.parse(payloadText.slice(0, nul)));
        return { visibleText, draft };
      } catch {
        return { visibleText, draft: null };
      }
    }
    return { visibleText, draft: null };
  }
}

export const RECORD_PROVENANCE_LABEL: Record<RecordProvenance, string> = {
  person_fact: "本人が明示した事実",
  person_emotion_opinion_judgment: "本人の感情・意見・判断",
  ai_proposal: "AIからの提案",
  person_reaction_to_proposal: "AIの提案に対する本人の反応",
  ai_inference: "AIの見立て",
  undecided_plan_wish: "未確定の予定・希望",
};
