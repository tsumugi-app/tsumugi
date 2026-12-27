/**
 * Personal Profile 本人の意思の管理（純粋な規則。保存先には触らない）。
 *
 * 意思の種類を区別する：
 * - refuse-profile：Profileへ保存しない（会話記録そのものは残る）
 * - refuse-use：保存はされているが、今後の会話の前提として使わない
 * - retract：過去の事実の撤回（再抽出でも復活させない。再許可で解除できる）
 * - refuse-delivery：話題範囲（ラインC段階2a、機構のみ。作成経路は未有効化）。
 *   明示対象（確認済み人物参照・確認済み対象語・対象記録id）に当たる過去記録を配送しない。
 *   前提範囲の3種の意味は変えず、既存記録を話題範囲へ遡及拡大しない。
 *
 * 切り戻し注意：refuse-delivery を知らない旧コードは未知 kind を検証落ちとして数え、
 * 厳密読み取りでは fail-closed（過去文脈停止）に倒れ、書き込み・同期も拒否されるため、
 * 話題範囲記録が黙って失われることはない。切り戻し期間中は過去文脈が止まった状態になる。
 * 復旧は新コードへ戻すこと（意思ファイルのバックアップ取得を推奨。手順は PR 説明に明記）。
 *
 * 記録は Memory の外に置き、読み取り時（Capture の保存前・facts 計算時）に適用する。
 * そのため、古いデータを復元しても、現在の意思で再び濾過され、拒否が巻き戻らない。
 * 記録に残すのは slot と照合用の anchor 断片だけで、拒否された内容の文面（statement・quote）は保持しない。
 *
 * 正直な範囲：refuse-profile / refuse-use は前提レイヤー（Profile）の意思であり、
 * 会話記録の本文を読む通常の Retrieval 等の経路までは止めない。完全に消せるのは
 * 記録そのものを残さない場合と、保存済み情報の削除だけである。
 */

// slot の統合判定とグループ化だけは profile.ts と共有する（統合される範囲と意思の届く範囲を一致させるため）
// 旧形式 claim の実効 slot 導出（effectiveProfileSlot）も共有する：パネル表示・意思記録は実効 slot
// （例：household:partner:配偶者）で行われるため、照合対象の旧形式 claim（household:partner、
// 言明「妻がいる」）も同じ正規化を通さないと、記録が届かず「反映しない」が効かなくなる。
import { assignCanonicalSlots, computeProfileFacts, effectiveProfileSlot, isLegacyPrimarySlot, slotsMergeTogether, type CategoryCurrentEnding, type ProfileFact } from "./profile";
import type { MemoryObject } from "./types";

export type ProfileWillKind = "refuse-profile" | "refuse-use" | "retract" | "refuse-delivery";

/** 話題範囲（refuse-delivery）の人物対象の適用範囲。本人が指定し、既定値は置かない。 */
export type WillPersonScope = "person-background" | "person-topic";
export type WillTargetField = "summary" | "keywords" | "personName" | "content" | "quote";

export interface ProfileWillRecord {
  id: string;
  kind: ProfileWillKind;
  /** 照合の主軸（例："household:child"）。 */
  slot?: string;
  category?: string;
  /** 照合用の正規化キー断片のみ（文面は保持しない）。話題範囲記録では照合根拠にしない。 */
  anchorTerms: string[];
  /**
   * 住まい・職業の現在値だった事実を、本人が反映しないことにした時刻
   * （既存の撤回記録では、撤回した時刻）。その事実によって置換済みになっていた旧値が、
   * claim の遮断で現在値へ戻らないよう、旧値が失効した履歴だけを残す（事実の内容は保持しない）。
   */
  endedCategoryCurrentAt?: string;
  /**
   * 上の操作時点で置換済みだった事実の slot 一覧（slot だけ。文面は保持しない）。
   * この一覧の事実だけが現在値へ戻らず、並んで現在値だった別の事実は残る。
   * 一覧が無い旧形式の記録は、カテゴリ全体の現在値を終わらせる従来の意味で読む。
   */
  endedSupersededSlots?: string[];
  createdAt: string;
  updatedAt: string;
  sourceConversationId?: string;
  status: "active" | "released" | "removed";
  releasedAt?: string;
  /** 人物対象（話題範囲のみ）。personKey は呼称正規化キーであり、確認済み同一性の証明ではない。
   * 本人が作成時に記録群を確認したことを前提とし、照合は構造的一致のみで行う。 */
  targetPerson?: {
    personKey: string;
    /** 本人が確認した同一人物の呼び方のみ。未確認の呼称・別名は含めない。 */
    confirmedNames?: string[];
    scope: WillPersonScope;
  };
  /** 本人が確認した対象語（話題範囲のみ）。推測抽出の anchor とは別物。 */
  targetTerms?: string[];
  /** 対象語の複合条件。一般語単独で広く遮断する既定を避けるための限定。 */
  targetCondition?: {
    allOf?: boolean;
    fields?: WillTargetField[];
  };
  /** 特定記録の明示対象（型のみ。作成経路は後段）。 */
  targetRecordIds?: string[];
  /** 補助 slot。単独では遮断根拠にしない。 */
  targetSlot?: string;
}

export interface ProfileWillState {
  version: 1;
  records: ProfileWillRecord[];
}

export function emptyProfileWillState(): ProfileWillState {
  return { version: 1, records: [] };
}

const KINDS: readonly string[] = ["refuse-profile", "refuse-use", "retract", "refuse-delivery"];
const TARGET_FIELDS: readonly string[] = ["summary", "keywords", "personName", "content", "quote"];

function stringList(value: unknown, max: number): string[] | null {
  if (!Array.isArray(value)) return null;
  if (!value.every((t) => typeof t === "string" && t.length > 0)) return null;
  return value.slice(0, max);
}

/** 話題範囲フィールドの検証。検証できない記録は黙って捨てず、件数として数える（fail-closed）。 */
function parseTopicFields(r: Record<string, unknown>): Partial<ProfileWillRecord> | null {
  const out: Partial<ProfileWillRecord> = {};
  if (r.targetPerson !== undefined) {
    const p = r.targetPerson as Record<string, unknown> | null;
    if (typeof p !== "object" || p === null || Array.isArray(p)) return null;
    if (typeof p.personKey !== "string" || !p.personKey) return null;
    // scope 欠落・不明は検証落ち（範囲不明のまま広くも狭くも効かせない）
    if (p.scope !== "person-background" && p.scope !== "person-topic") return null;
    const names = p.confirmedNames === undefined ? undefined : stringList(p.confirmedNames, 16);
    if (names === null) return null;
    out.targetPerson = { personKey: p.personKey, ...(names ? { confirmedNames: names } : {}), scope: p.scope };
  }
  if (r.targetTerms !== undefined) {
    const terms = stringList(r.targetTerms, 32);
    if (terms === null) return null;
    out.targetTerms = terms;
  }
  if (r.targetCondition !== undefined) {
    const c = r.targetCondition as Record<string, unknown> | null;
    if (typeof c !== "object" || c === null || Array.isArray(c)) return null;
    if (c.allOf !== undefined && typeof c.allOf !== "boolean") return null;
    let fields: WillTargetField[] | undefined;
    if (c.fields !== undefined) {
      if (!Array.isArray(c.fields) || !c.fields.every((f) => typeof f === "string" && TARGET_FIELDS.includes(f))) return null;
      fields = c.fields as WillTargetField[];
    }
    out.targetCondition = { ...(c.allOf !== undefined ? { allOf: c.allOf } : {}), ...(fields ? { fields } : {}) };
  }
  if (r.targetRecordIds !== undefined) {
    const ids = stringList(r.targetRecordIds, 256);
    if (ids === null) return null;
    out.targetRecordIds = ids;
  }
  if (r.targetSlot !== undefined) {
    if (typeof r.targetSlot !== "string" || !r.targetSlot) return null;
    out.targetSlot = r.targetSlot;
  }
  // 話題範囲記録は明示対象を少なくとも1つ持つこと。対象の無い記録は検証落ち（広域遮断に変換しない）。
  if (r.kind === "refuse-delivery" && !out.targetPerson && !(out.targetTerms && out.targetTerms.length > 0) && !(out.targetRecordIds && out.targetRecordIds.length > 0)) return null;
  return out;
}

/** 保存された状態を読む（fail-soft：壊れた記録は捨て、全体は落とさない）。 */
export function parseProfileWillState(raw: unknown): ProfileWillState {
  return parseProfileWillStateDetailed(raw).state;
}

/**
 * 壊れた個別記録の件数も返す読み取り。意思の適用側は、捨てられた記録が有効な拒否だった
 * 可能性を「記録なし」と取り違えてはならないため、件数を状態判定に使う（ラインC段階1）。
 */
export function parseProfileWillStateDetailed(raw: unknown): { state: ProfileWillState; droppedCount: number } {
  let value: unknown = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return { state: emptyProfileWillState(), droppedCount: 0 };
    }
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { state: emptyProfileWillState(), droppedCount: 0 };
  const list = (value as { records?: unknown }).records;
  if (!Array.isArray(list)) return { state: emptyProfileWillState(), droppedCount: 0 };
  const records: ProfileWillRecord[] = [];
  let droppedCount = 0;
  for (const item of list) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) { droppedCount++; continue; }
    const r = item as Record<string, unknown>;
    if (typeof r.id !== "string" || !r.id) { droppedCount++; continue; }
    if (typeof r.kind !== "string" || !KINDS.includes(r.kind)) { droppedCount++; continue; }
    if (typeof r.createdAt !== "string" || typeof r.updatedAt !== "string") { droppedCount++; continue; }
    if (r.status !== "active" && r.status !== "released" && r.status !== "removed") { droppedCount++; continue; }
    const topicFields = parseTopicFields(r);
    if (topicFields === null) { droppedCount++; continue; }
    // 現在値終了の履歴は、読めない形なら記録ごと検証落ちにする（履歴を黙って落として
    // 置換済みの旧値を現在値へ戻さない。fail-closed 側の読み取りで止まる）。
    if (r.endedCategoryCurrentAt !== undefined && (typeof r.endedCategoryCurrentAt !== "string" || !Number.isFinite(Date.parse(r.endedCategoryCurrentAt)))) {
      droppedCount++;
      continue;
    }
    if (
      r.endedSupersededSlots !== undefined &&
      (!Array.isArray(r.endedSupersededSlots) || !r.endedSupersededSlots.every((t) => typeof t === "string" && t.length > 0))
    ) {
      droppedCount++;
      continue;
    }
    records.push({
      id: r.id,
      kind: r.kind as ProfileWillKind,
      ...(typeof r.slot === "string" && r.slot ? { slot: r.slot } : {}),
      ...(typeof r.category === "string" && r.category ? { category: r.category } : {}),
      anchorTerms: Array.isArray(r.anchorTerms) ? r.anchorTerms.filter((t): t is string => typeof t === "string" && t.length > 0).slice(0, 8) : [],
      ...(typeof r.endedCategoryCurrentAt === "string" ? { endedCategoryCurrentAt: r.endedCategoryCurrentAt } : {}),
      ...(Array.isArray(r.endedSupersededSlots) ? { endedSupersededSlots: r.endedSupersededSlots.slice(0, 64) } : {}),
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      ...(typeof r.sourceConversationId === "string" && r.sourceConversationId ? { sourceConversationId: r.sourceConversationId } : {}),
      status: r.status,
      ...(typeof r.releasedAt === "string" && r.releasedAt ? { releasedAt: r.releasedAt } : {}),
      ...topicFields,
    });
  }
  return { state: { version: 1, records }, droppedCount };
}

/**
 * 厳密な読み取り（fail-closed）：保存された値が「存在するのに読めない」場合は null を返す。
 * 意思の適用側（前提の配送・Capture の保存判定）は、読めないことを「記録なし」と取り違えて
 * 拒否されていた前提を復活させてはならないため、こちらを使う。値が無い（未保存）場合は空の状態。
 * 個別記録が1件でも検証で落ちれば null（捨てられた記録が有効な拒否だった可能性を、
 * 「記録なし」と取り違えない。ラインC段階1）。
 */
/**
 * Vault 側の意思ファイル読み取りで、「ファイルが無い」エラーかどうかを判定する。
 * 無い場合は「記録なし」として扱ってよいが、読み取り自体の失敗（権限・I/O 等）は
 * 「記録なし」と取り違えてはならない（同期が空として上書きし、拒否を消してしまう）。
 */
export function isProfileWillMissingFileError(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { name?: unknown }).name === "NotFoundError";
}

export function parseProfileWillStateStrict(raw: unknown): ProfileWillState | null {
  if (raw === null || raw === undefined || raw === "") return emptyProfileWillState();
  let value: unknown = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  if (!Array.isArray((value as { records?: unknown }).records)) return null;
  const detailed = parseProfileWillStateDetailed(value);
  return detailed.droppedCount > 0 ? null : detailed.state;
}

export function serializeProfileWillState(state: ProfileWillState): string {
  return JSON.stringify({ version: 1, records: state.records });
}

/**
 * 現在値だった住まい・職業の事実を反映しないことにする場合に、意思記録へ
 * 付ける終了履歴。操作時点で置換済みだった事実の一覧（fact.supersededSlots）を
 * 一緒に残し、その事実だけが現在値へ戻らないようにする。現在値でない事実
 * （予定など）や他のカテゴリでは付けない（予定の大阪を反映しなくても現在の東京は終わらない）。
 */
export function endedCategoryCurrentMarker(
  fact: { status: string; category: string; supersededSlots?: string[] },
  now: string
): { endedCategoryCurrentAt: string; endedSupersededSlots: string[] } | undefined {
  if (fact.status !== "current" || (fact.category !== "residence" && fact.category !== "occupation")) return undefined;
  return { endedCategoryCurrentAt: now, endedSupersededSlots: [...(fact.supersededSlots ?? [])] };
}

/**
 * 意思記録から、現在値終了の履歴の一覧を導出する（computeProfileFacts へ渡す）。
 * 有効な記録の履歴は効く。既存の撤回記録は、解除されても失効の履歴として残す
 * （解除は再形成の許可であって、置換済みの旧値を現在値に戻す操作ではない）。
 * 利用拒否の解除では、保存されていた現在値がそのまま戻るため履歴は効かせない。
 * 記録自体を消した（removed）場合は履歴も消える。
 */
export function categoryCurrentEndings(records: readonly ProfileWillRecord[]): CategoryCurrentEnding[] {
  const out: CategoryCurrentEnding[] = [];
  for (const r of records) {
    if (!r.endedCategoryCurrentAt || !r.category) continue;
    if (r.category !== "residence" && r.category !== "occupation") continue;
    if (r.status !== "active" && !(r.kind === "retract" && r.status === "released")) continue;
    out.push({
      category: r.category,
      ...(r.slot ? { slot: r.slot } : {}),
      endedAt: r.endedCategoryCurrentAt,
      ...(r.endedSupersededSlots !== undefined ? { supersededSlots: r.endedSupersededSlots } : {}),
    });
  }
  return out;
}

// 照合（anchor の類似度は、このモジュール内で完結させる）
function normalizeForMatch(s: string): string {
  return s.normalize("NFKC").replace(/\s+/g, "");
}
function bigrams(s: string): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i + 2 <= s.length; i++) out.add(s.slice(i, i + 2));
  return out;
}
function textSimilarity(a: string, b: string): number {
  const sa = bigrams(a);
  const sb = bigrams(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let common = 0;
  for (const g of sa) if (sb.has(g)) common++;
  return common / Math.min(sa.size, sb.size);
}

export interface WillMatchTarget {
  slot: string;
  category: string;
  statement: string;
  value?: string;
  key?: string;
}

/** 住まい・職業の個別事実の値の正規化（slot 導出の表記ゆれ寄せと揃える）。 */
function normalizeFactValue(category: string, value: string): string {
  const v = normalizeForMatch(value);
  if (category === "residence") {
    const stripped = v.replace(/(都|府|県|市)$/, "");
    if (stripped.length >= 2) return stripped;
  }
  return v;
}

/**
 * claim が意思記録に一致するか。slot 一致を主軸に、anchor 断片との一致（カテゴリを跨ぐ再抽出にも効く）も見る。
 * 多値カテゴリでは、computeProfileFacts が表記ゆれで統合する slot 同士も一致とみなす
 * （slotsMergeTogether を共有）。統合される前提には意思が届き、統合されない別の前提には届かない。
 * 拒否の照合は、誤って広く当たる側に倒す（外したい場合は再許可の経路がある）。
 * ただし住まい・職業の個別事実（residence:京都 等）の意思は、正規化済み slot で照合する：
 * 同じカテゴリの別の値へ anchor の部分一致・類似度で広げない（京都を反映しなくしたら東京都まで
 * 対象になる、という別事実への波及を防ぐ）。同カテゴリでは値の完全一致（表記ゆれ寄せ込み）
 * だけを anchor の受け皿とし、カテゴリを跨ぐ再抽出への anchor は従来どおり効く。
 */
export function willMatchesTarget(record: ProfileWillRecord, target: WillMatchTarget): boolean {
  if (record.status !== "active") return false;
  // 話題範囲記録は前提範囲の照合には使わない（既存記録の意味を遡及拡大しない。anchor も無視する）
  if (record.kind === "refuse-delivery") return false;
  // 対象 claim にも実効 slot の正規化を適用する（旧形式 household:partner「妻がいる」→
  // household:partner:配偶者）。パネルは実効 slot で表示し意思もその slot で記録するため、
  // 生の slot のままでは言明に「配偶者」の文字列が無い旧 claim に記録が届かない。
  const targetSlot = effectiveProfileSlot(target);
  if (record.slot && record.slot === targetSlot) return true;
  if (record.slot && slotsMergeTogether(record.slot, targetSlot)) return true;
  // 旧形式の固定 slot の記録（household:child 等）は、その relation の個別事実すべてに届く
  // （当時の拒否は子ども全体への拒否だったため、意味を狭めない）。
  if (record.slot && targetSlot.startsWith(`${record.slot}:`)) return true;
  // 旧形式の住まい・職業の記録（residence:primary 等）も、そのカテゴリの事実すべてに届く
  // （当時の拒否・撤回は住まい／職業全体へのものだったため、意味を狭めない。
  // 話題語からの単独拒否「住所のことは覚えないで」もこの形で記録される）。
  if (record.slot && isLegacyPrimarySlot(record.slot) && targetSlot.startsWith(`${record.slot.split(":")[0]}:`)) return true;
  // 個別事実の記録（household:child:長男）は、旧形式 claim（household:child）には
  // 言明・key にその事実キーが現れる場合だけ届く（次男の旧 claim まで消さない）。
  // 実効 slot で一致する分は上で拾えるため、ここは言明に役割語が無く key だけに
  // 事実キーが残っている旧 claim 向けの受け皿。
  if (record.slot && record.slot.startsWith(`${target.slot}:`)) {
    const factKey = record.slot.slice(target.slot.length + 1);
    const text = normalizeForMatch([target.statement, target.value ?? "", target.key ?? ""].join("\n"));
    if (factKey && text.includes(normalizeForMatch(factKey))) return true;
  }
  const targetText = normalizeForMatch([target.statement, target.value ?? "", target.key ?? ""].join("\n"));
  // 住まい・職業の個別事実の記録（旧形式のカテゴリ全体への記録は除く）では、
  // 同じカテゴリの対象に anchor の部分一致・類似度を使わない。
  const recordCategory = record.slot?.split(":")[0];
  const individualFactCategory =
    record.slot && !isLegacyPrimarySlot(record.slot) && (recordCategory === "residence" || recordCategory === "occupation")
      ? recordCategory
      : null;
  const targetCategory = target.category || targetSlot.split(":")[0];
  for (const term of record.anchorTerms) {
    const t = normalizeForMatch(term);
    if (individualFactCategory && targetCategory === individualFactCategory) {
      // 同カテゴリでは値の完全一致だけ（slot が表記ゆれでずれた同じ事実の受け皿）。
      if (target.value && normalizeFactValue(individualFactCategory, target.value) === normalizeFactValue(individualFactCategory, term)) return true;
      continue;
    }
    if (t.length >= 2 && (targetText.includes(t) || textSimilarity(t, targetText) >= 0.6)) return true;
  }
  return false;
}

function matchesAny(records: readonly ProfileWillRecord[], kinds: readonly ProfileWillKind[], target: WillMatchTarget): boolean {
  return records.some((r) => kinds.includes(r.kind) && willMatchesTarget(r, target));
}

// ---------------------------------------------------------------------------
// グループ単位の照合（Issue #77）
// ---------------------------------------------------------------------------

/** グループ化の順序付けに使う、claim の任意項目（computeProfileFacts と同じ順序で並べるため）。 */
type GroupOrderable = { statedAt?: unknown; id?: unknown };

function compareForGrouping(a: GroupOrderable, b: GroupOrderable): number {
  const ta = typeof a.statedAt === "string" ? Date.parse(a.statedAt) : NaN;
  const tb = typeof b.statedAt === "string" ? Date.parse(b.statedAt) : NaN;
  if (Number.isFinite(ta) && Number.isFinite(tb)) {
    if (ta !== tb) return ta - tb;
    const ia = typeof a.id === "string" ? a.id : "";
    const ib = typeof b.id === "string" ? b.id : "";
    if (ia !== ib) return ia < ib ? -1 : 1;
  }
  return 0;
}

/**
 * claim 群の代表 slot の割り当て（統合のグループ化を profile.ts と共有）。
 * 照合対象の claim だけでなく、グループ化の文脈（保存済み claim 全体など）も一緒に渡せる。
 * 代表はこの割り当てで毎回決まるため、代表 slot やグループ構成が変化しても、意思は新しい代表に追随する。
 */
function canonicalMapFor(claims: readonly WillMatchTarget[], groupContext?: readonly WillMatchTarget[]): Map<string, string> {
  const universe = [...(groupContext ?? []), ...claims];
  const ordered = universe
    .map((c, i) => ({ c, i }))
    .sort((x, y) => compareForGrouping(x.c as unknown as GroupOrderable, y.c as unknown as GroupOrderable) || x.i - y.i)
    .map((x) => x.c);
  // グループ化も実効 slot で行う（computeProfileFacts と同じ読み替え）。旧形式 claim と
  // 新形式 claim が同じ前提グループに入り、実効 slot で記録された意思が両方に届く。
  // 返る Map のキーは実効 slot。引く側も effectiveProfileSlot を通すこと。
  return assignCanonicalSlots(ordered.map((c) => ({ slot: effectiveProfileSlot(c), category: c.category })));
}

/**
 * 記録が対象とする代表 slot の集合。記録の slot が、ある前提グループの成員のいずれかと
 * 統合される（または一致する）場合、そのグループ全体（代表 slot）が対象になる。
 * 統合の定義（slotsMergeTogether・類似度のしきい値・対象カテゴリ）は変えていないため、
 * 届く範囲は「統合される前提グループ」までに限られ、統合されない別の前提には届かない。
 */
function groupTargetsOf(record: ProfileWillRecord, canonicalBySlot: Map<string, string>): ReadonlySet<string> {
  const targets = new Set<string>();
  if (!record.slot || record.status !== "active") return targets;
  for (const [slot, canonical] of canonicalBySlot) {
    // 旧形式の固定 slot の記録は、その relation の個別事実グループすべてを対象にする。
    // canonicalBySlot のキーは実効 slot のため、個別事実の記録（household:partner:配偶者）は
    // 旧形式 claim（household:partner「妻がいる」）のグループにも一致で届く。別の事実の
    // グループ（household:child:次男 等）には届かない。
    if (
      record.slot === slot ||
      slotsMergeTogether(record.slot, slot) ||
      slot.startsWith(`${record.slot}:`) ||
      // 旧形式の住まい・職業の記録はカテゴリ全体を対象にする（意味を狭めない）
      (isLegacyPrimarySlot(record.slot) && slot.startsWith(`${record.slot.split(":")[0]}:`))
    ) targets.add(canonical);
  }
  return targets;
}

/** Capture の保存前：保存拒否・撤回に一致する draft は保存しない。
 * groupContext（保存済み claim など）を渡すと、前提グループ単位でも照合する（Issue #77）：
 * 記録の slot と draft の slot が1対1では届かなくても、同じ前提グループなら遮断する。 */
/**
 * 話題範囲の対象語がテキスト群に一致するか（正規化部分文字列一致のみ。
 * 類似度・読みの同一視・連想は持ち込まない。正規化部分一致は意味的同一性を保証しない）。
 * allOf の場合は全ての対象語がテキスト群のいずれかに現れた場合のみ一致。
 */
export function topicTermsMatchTexts(record: ProfileWillRecord, texts: readonly (string | undefined)[]): boolean {
  if (record.kind !== "refuse-delivery" || record.status !== "active") return false;
  const terms = (record.targetTerms ?? []).map(normalizeForMatch).filter((t) => t.length > 0);
  if (terms.length === 0) return false;
  const haystacks = texts.filter((t): t is string => typeof t === "string" && t.length > 0).map(normalizeForMatch);
  const hit = (term: string) => haystacks.some((h) => h.includes(term));
  return record.targetCondition?.allOf ? terms.every(hit) : terms.some(hit);
}

export function draftBlockedByWill(
  records: readonly ProfileWillRecord[],
  draft: WillMatchTarget,
  groupContext?: readonly WillMatchTarget[]
): boolean {
  // 話題範囲：対象話題の claim は保存しない（Memory 本体の保存は止めない）。
  // targetSlot 単独では遮断しない。人物対象は claim 単体では構造的一致を判定できないため対象語のみ見る。
  if (records.some((r) => topicTermsMatchTexts(r, [draft.statement, draft.value, draft.key]))) return true;
  if (matchesAny(records, ["refuse-profile", "retract"], draft)) return true;
  if (!groupContext || groupContext.length === 0) return false;
  const canonicalBySlot = canonicalMapFor([draft], groupContext);
  const draftCanonical = canonicalBySlot.get(effectiveProfileSlot(draft));
  if (draftCanonical === undefined) return false;
  return records.some(
    (r) => (r.kind === "refuse-profile" || r.kind === "retract") && groupTargetsOf(r, canonicalBySlot).has(draftCanonical)
  );
}

/**
 * 意思の適用計画：保存済み claim 全体に対する代表割り当てと、記録ごとのグループ対象を
 * 一度だけ計算した結果。配送（会話ターン）と設定画面は Memory ごとに絞り込みを行うため、
 * Memory ごとに全体計算をやり直すのではなく、計画を1つ作って使い回す（Codex [P2]、Issue #77）。
 * 使い回しても結果は変わらない：代表割り当ては「異なる slot の初出順」だけで決まるため、
 * 全体集合の末尾に部分集合の claim を足しても割り当ては変わらない（assignCanonicalSlots の定義）。
 * 呼び出し側は、グループ化の文脈にすべき claim 全体を universeClaims として渡すこと。
 */
export interface WillApplicationPlan {
  records: readonly ProfileWillRecord[];
  canonicalBySlot: ReadonlyMap<string, string>;
  /** records と同じ順序で、各記録が対象とする代表 slot の集合。 */
  groupTargets: readonly ReadonlySet<string>[];
}

/** 全 claim に対する代表割り当てと拒否対象を一度だけ計算する。 */
export function prepareWillApplication(
  records: readonly ProfileWillRecord[],
  universeClaims: readonly WillMatchTarget[]
): WillApplicationPlan {
  const canonicalBySlot = canonicalMapFor(universeClaims);
  return { records, canonicalBySlot, groupTargets: records.map((r) => groupTargetsOf(r, canonicalBySlot)) };
}

/** 計画を使って claim 群を絞り込む（applyWillToClaims と同じ判定）。 */
export function filterClaimsWithWillPlan<T extends WillMatchTarget>(claims: readonly T[], plan: WillApplicationPlan): T[] {
  if (plan.records.length === 0) return [...claims];
  return claims.filter((c) => {
    const canonical = plan.canonicalBySlot.get(effectiveProfileSlot(c));
    for (let i = 0; i < plan.records.length; i++) {
      const r = plan.records[i];
      if (r.kind !== "refuse-use" && r.kind !== "refuse-profile" && r.kind !== "retract") continue;
      if (canonical !== undefined && plan.groupTargets[i].has(canonical)) return false;
      if (willMatchesTarget(r, c)) return false;
    }
    return true;
  });
}

/** facts 計算時：利用拒否・保存拒否・撤回に一致する claim は前提にしない（記録自体は消さない）。
 * 保存拒否は「これから保存しない」だけでなく、拒否より前に保存されていた claim が前提として
 * 使い続けられることも防ぐ（本人が「覚えないで」と言った事実を前提に出し続けるのは拒否の趣旨に反する）。
 * 照合は1対1（willMatchesTarget）に加えて前提グループ単位でも行う（Issue #77）。グループ化の文脈は
 * 既定では claims 自身だが、Memory をまたいだグループを正しく扱うため、呼び出し側は保存済み claim
 * 全体を groupContext として渡すこと。Memory ごとに繰り返し呼ぶ場合は prepareWillApplication で
 * 計画を一度だけ作り、filterClaimsWithWillPlan を使い回すこと（全体計算の繰り返しを避ける）。 */
export function applyWillToClaims<T extends WillMatchTarget>(
  claims: readonly T[],
  records: readonly ProfileWillRecord[],
  groupContext?: readonly WillMatchTarget[]
): T[] {
  if (records.length === 0) return [...claims];
  const universe = groupContext && groupContext.length > 0 ? [...groupContext, ...claims] : claims;
  return filterClaimsWithWillPlan(claims, prepareWillApplication(records, universe));
}


/** 前提パネル表示用：反映している前提と、反映していない（refuse-use）前提。 */
export interface ProfilePanelFacts {
  reflected: ProfileFact[];
  notReflected: { fact: ProfileFact; recordIds: string[] }[];
}

/**
 * パネル表示の前提を計算する（2026-12-23 オーナー決定：前提の「消す」は無く、
 * 反映する／しないのスイッチのみ）。
 * - reflected：全ての意思を適用した現在値・予定（会話配送と同じ見え方）。
 * - notReflected：refuse-use だけを外して計算すると現在値・予定になるのに、
 *   reflected には出ていない前提。パネル下部に静かに並べ、そこから反映に戻せる。
 *   既存の撤回（retract）・保存拒否（refuse-profile）で外れている前提は、ここには
 *   出さない（従来どおり効き、戻す入口は意思記録の一覧の解除）。
 * 終了履歴も同じ切り分けで適用する：refuse-use の終了履歴を外して計算することで、
 * 反映していない住まい・職業そのものが一覧に出る（置換済みの旧値は reflected 側で
 * 復活しないまま）。
 */
export function profilePanelFacts(
  memories: readonly MemoryObject[],
  records: readonly ProfileWillRecord[]
): ProfilePanelFacts {
  const allClaims = memories.flatMap((m) => m.profileClaims ?? []);
  const factsWith = (recs: readonly ProfileWillRecord[]): ProfileFact[] => {
    const plan = recs.length > 0 ? prepareWillApplication(recs, allClaims) : null;
    const filtered = plan
      ? memories.map((m) => ({ ...m, profileClaims: filterClaimsWithWillPlan(m.profileClaims ?? [], plan) }))
      : [...memories];
    return computeProfileFacts(filtered, { categoryCurrentEndings: categoryCurrentEndings(recs) }).filter(
      (f) => f.status === "current" || f.status === "planned"
    );
  };
  const reflected = factsWith(records);
  const reflectedKeys = new Set(reflected.map((f) => `${f.slot}:${f.status}`));
  const withoutRefuseUse = records.filter((r) => r.kind !== "refuse-use");
  const refuseUseRecords = records.filter((r) => r.kind === "refuse-use" && r.status === "active");
  const notReflected: ProfilePanelFacts["notReflected"] = [];
  for (const fact of factsWith(withoutRefuseUse)) {
    if (reflectedKeys.has(`${fact.slot}:${fact.status}`)) continue;
    const recordIds = refuseUseRecords
      .filter((r) => willMatchesTarget(r, { slot: fact.slot, category: fact.category, statement: fact.statement, value: fact.value }))
      .map((r) => r.id);
    if (recordIds.length > 0) notReflected.push({ fact, recordIds });
  }
  return { reflected, notReflected };
}

/**
 * 拒否の意思の認識は、事実の抽出と分離する（2026-11-30 の実機確認で判明した穴への対応）。
 * 「覚えないで」と言われた会話で、抽出がその事実の claim を作らなかった場合でも、拒否そのものは保持する。
 * そのために、拒否の発話から「話題の語」だけを取り出して記録の入力を作る。ここで保存するのは
 * 一般的な話題語（子ども・妻・住所など）だけで、本人が覚えてほしくない事実の内容（文・引用）は保存しない。
 * 話題語から slot が一意に決まる場合だけ slot を付け、曖昧な場合は anchor だけで照合する。
 * 話題語が何も取れない拒否（「それは覚えないで」等、対象が特定できないもの）は記録を作らない
 * （対象不明のまま広く効く記録は作らない。その会話で抽出された claim の変換は従来どおり効く）。
 */
const REFUSAL_TOPIC_LEXICON: { words: readonly string[]; slot?: string; category?: string }[] = [
  { words: ["子ども", "子供", "息子", "娘", "双子"], slot: "household:child", category: "household" },
  { words: ["妻", "配偶者", "旦那", "夫婦", "奥さん"], slot: "household:partner", category: "household" },
  { words: ["父", "母", "両親"], slot: "household:parent", category: "household" },
  { words: ["兄弟", "姉妹"], slot: "household:sibling", category: "household" },
  { words: ["ペット", "犬", "猫"], slot: "household:pet", category: "household" },
  { words: ["住所", "引っ越し", "引越し", "転居"], slot: "residence:primary", category: "residence" },
  { words: ["仕事", "会社", "職業", "勤務先"], slot: "occupation:primary", category: "occupation" },
  { words: ["病気", "通院", "入院", "持病", "介護"] },
  { words: ["家族"] },
  { words: ["資格", "目標"] },
];

export interface StandaloneRefusalInput {
  kind: "refuse-profile";
  slot?: string;
  category?: string;
  anchorTerms: string[];
}

interface StandaloneRefusalEntry {
  entryIndex: number;
  input: StandaloneRefusalInput;
}

/**
 * 発話群に現れる話題グループをすべて、lexicon の順に返す（上限なし）。
 * Capture の選択（deriveStandaloneRefusalEntries）と応答時点の判定（detectRefusalNotice）が
 * この照合を共有する：応答側が「対象」として数える話題と、Capture が選択の母数にする話題が
 * ずれないようにするため（上限の適用は deriveStandaloneRefusalEntries の1か所だけ）。
 */
function matchStandaloneRefusalEntries(turnTexts: readonly string[]): StandaloneRefusalEntry[] {
  const joined = turnTexts.join("\n");
  const out: StandaloneRefusalEntry[] = [];
  REFUSAL_TOPIC_LEXICON.forEach((entry, entryIndex) => {
    const matched = entry.words.filter((w) => joined.includes(w));
    if (matched.length === 0) return;
    out.push({
      entryIndex,
      input: {
        kind: "refuse-profile",
        ...(entry.slot ? { slot: entry.slot } : {}),
        ...(entry.category ? { category: entry.category } : {}),
        anchorTerms: matched.slice(0, 4),
      },
    });
  });
  return out;
}

/**
 * deriveStandaloneRefusals の内部形：どの話題グループ（lexicon の項目）が選ばれたかも返す。
 * 選択そのものは従来どおり（lexicon の順に、一致した話題グループを最大3件）。
 */
function deriveStandaloneRefusalEntries(turnTexts: readonly string[]): StandaloneRefusalEntry[] {
  return matchStandaloneRefusalEntries(turnTexts).slice(0, 3);
}

/** 拒否の発話群から、claim に依存しない意思記録の入力を作る（最大3件）。 */
export function deriveStandaloneRefusals(turnTexts: readonly string[]): StandaloneRefusalInput[] {
  return deriveStandaloneRefusalEntries(turnTexts).map((e) => e.input);
}

/**
 * 保存拒否の発話マーカー。Capture（会話終了時の検出）と、応答時点の検出（detectRefusalNotice）で
 * 同じ定義を共有する：応答が案内する範囲と、実際に処理される範囲がずれないようにするため
 * （slotsMergeTogether を profile.ts と共有するのと同じ理由）。
 */
export const REFUSAL_MARKER = /覚えないで|覚えるな|記録しないで|保存しないで|忘れてほしい|忘れてください/;

export type RefusalNoticeStatus = "recordable" | "target-unclear" | "will-unavailable";

export interface RefusalNotice {
  status: RefusalNoticeStatus;
}

/**
 * 応答時点（会話の途中）で分かる、拒否の扱いの見込み。生成層へ渡し、応答が製品の実際の
 * 保証範囲を超えて約束しないために使う。Capture の検出と同じマーカー・同じ単独解決
 * （deriveStandaloneRefusals）で判定する純粋関数。実際に記録が作られたかどうかは、
 * 会話終了時の Capture と永続化が終わるまで確定しないため、ここでは見込みだけを返す：
 * - recordable：直近の拒否の発話について、対象が話題語から特定でき、意思記録も読み取れている。
 *   会話終了時の Capture で意思記録の入力が作られる見込み。
 * - target-unclear：直近の拒否は検出したが、対象がその発話の言葉だけでは特定できない。Capture の
 *   claim 照合で解決される可能性はあるが、この時点では記録を約束できない。
 * - will-unavailable：意思記録が読み取れなかった。この応答では前提を使わない側に倒れるが、
 *   会話終了時の保存はその時点の読み取り結果で決まるため、この会話の前提が保存されないこと
 *   までは言えない。拒否そのものが記録として残ることも約束できない。
 * 状態は「応答が答える直近の拒否」について判定する：前に特定できた拒否があっても、直近の
 * 拒否の対象が特定できなければ、その見込みで recordable にはしない（逆も同じ）。
 * さらに、Capture の単独解決には会話全体での上限（話題グループ最大3件、lexicon の順）があり、
 * 直近の拒否の話題グループがその選択から外れる場合は、単独の記録は作られない。直近の発話が
 * 挙げる話題グループは切り捨てずにすべて数える：1つの発話で上限を超える話題を挙げた場合、
 * 上限から外れる話題については単独の記録は作られないため、その発話全体としては recordable に
 * しない。claim 照合で解決される可能性は残るが、記録の見込みとしては言えないため
 * target-unclear とする。
 * 通知は、拒否が直近の本人発言であるターンだけに出す（応答がその拒否に答えるターン）。
 * 会話のどこかに拒否があっただけで全後続ターンに付け続けると、無関係な回答にまで免責の
 * 圧力が掛かるためである。これは通知文の限定であり、意思制御そのもの（配送時の遮断、
 * Capture での保存停止、意思記録の形成）は従来どおり会話全体・記録全体に効く。
 * 直近の本人発言が拒否でなければ null。
 */
export function detectRefusalNotice(
  turns: readonly { role: string; content: string }[],
  willReadable: boolean
): RefusalNotice | null {
  const userTexts = turns.filter((t) => t.role === "user").map((t) => t.content);
  const latestUserText = userTexts[userTexts.length - 1];
  if (latestUserText === undefined || !REFUSAL_MARKER.test(latestUserText)) return null;
  const refusalTexts = userTexts.filter((text) => REFUSAL_MARKER.test(text));
  if (!willReadable) return { status: "will-unavailable" };
  // 状態は直近の拒否について判定する。会話全体で解決すると、前に特定できた拒否の対象が、
  // 直近の曖昧な拒否にも「特定できた」見込みを与えてしまう。
  const latest = refusalTexts[refusalTexts.length - 1];
  // 直近の発話が挙げる話題グループは、切り捨てずにすべて数える。上限を適用した形で数えると、
  // 1つの発話で上限を超える話題を挙げた場合に、上限から外れる話題が見えなくなり、その話題に
  // まで「記録される見込み」を与えてしまう。
  const latestTopics = matchStandaloneRefusalEntries([latest]);
  if (latestTopics.length === 0) return { status: "target-unclear" };
  // Capture は会話全体の発話群から単独解決する（話題グループ最大3件）。直近の発話の話題
  // グループのすべてが、その会話全体の選択に含まれている場合だけ、単独の記録が作られる見込み。
  const covered = new Set(deriveStandaloneRefusalEntries(refusalTexts).map((e) => e.entryIndex));
  return { status: latestTopics.every((e) => covered.has(e.entryIndex)) ? "recordable" : "target-unclear" };
}

export interface CaptureRefusalTurn {
  text: string;
  /** この拒否の直前に本人が話した発話（「それは覚えないで」の対象を直前の文脈から特定するため）。 */
  precedingUserText?: string;
}

export interface CaptureRefusalInput {
  kind: "refuse-profile";
  slot?: string;
  category?: string;
  anchorTerms: string[];
}

/**
 * 1回の Capture 内での拒否の解決（純粋関数）。拒否は発話の順序に依存しない：
 * - 拒否の発話に根拠（quote）が含まれる claim は、従来どおり記録に変換して除く。
 * - 話題語から作る単独の記録（deriveStandaloneRefusals）も、この Capture の claim 全体に適用する。
 *   先に事実を話し、後から「〜のことは覚えないで」と言われた場合でも、その事実は保存されない。
 * - 「それは覚えないで」のように対象の語が無く、根拠も含まれない拒否は、直前の本人の発話に
 *   根拠を持つ claim だけを対象とする（直前の文脈から対象が特定できる場合）。それも無ければ
 *   本当に曖昧なものとして、記録を作らず claim も除かない。
 * 除外は slot・anchor の照合（willMatchesTarget）で行うため、拒否と無関係な正当な前提は失われない。
 */
export function resolveCaptureRefusals<T extends WillMatchTarget & { quote: string }>(
  claims: readonly T[],
  refusalTurns: readonly CaptureRefusalTurn[]
): { kept: T[]; inputs: CaptureRefusalInput[] } {
  const inputs: CaptureRefusalInput[] = [];
  const refused = new Set<T>();
  const pushInput = (input: CaptureRefusalInput) => {
    if (!inputs.some((i) => i.slot === input.slot && i.anchorTerms.join("\n") === input.anchorTerms.join("\n"))) inputs.push(input);
  };
  const claimInput = (c: T): CaptureRefusalInput => ({
    kind: "refuse-profile",
    slot: c.slot,
    category: c.category,
    // 照合の断片は値（東京・看護師など）まで。拒否された事実の文そのものは残さない
    // （本人が覚えてほしくない情報を、意思の記録の側に複写して保存しない）。
    anchorTerms: [c.value].filter((x): x is string => typeof x === "string" && x.length > 0),
  });
  const quoteIn = (c: T, text: string) => {
    const q = normalizeForMatch(c.quote);
    return q.length > 0 && normalizeForMatch(text).includes(q);
  };

  // 1) 拒否の発話に根拠が含まれる claim
  for (const c of claims) {
    if (refusalTurns.some((t) => quoteIn(c, t.text))) {
      refused.add(c);
      pushInput(claimInput(c));
    }
  }
  // 2) 話題語による単独の記録（claim の有無に依存しない）
  for (const input of deriveStandaloneRefusals(refusalTurns.map((t) => t.text))) {
    if (input.slot && inputs.some((i) => i.slot === input.slot)) continue;
    pushInput(input);
  }
  // 3) 対象の語も根拠も無い拒否は、直前の本人の発話に根拠を持つ claim だけを対象とする
  for (const t of refusalTurns) {
    const resolvesByItself = claims.some((c) => quoteIn(c, t.text)) || deriveStandaloneRefusals([t.text]).length > 0;
    if (resolvesByItself || !t.precedingUserText) continue;
    for (const c of claims) {
      if (quoteIn(c, t.precedingUserText)) {
        refused.add(c);
        pushInput(claimInput(c));
      }
    }
  }
  // 4) 記録の照合を、この Capture の claim 全体に適用する（先に話した事実への遅い拒否も効く）
  const probes: ProfileWillRecord[] = inputs.map((i, idx) => ({
    id: `capture-refusal-${idx}`,
    kind: i.kind,
    ...(i.slot ? { slot: i.slot } : {}),
    ...(i.category ? { category: i.category } : {}),
    anchorTerms: i.anchorTerms,
    createdAt: "",
    updatedAt: "",
    status: "active" as const,
  }));
  // 照合は前提グループ単位でも行う（Issue #77）：拒否された表記と claim の表記が末尾で分岐していても、
  // 同じ前提グループの claim は保存しない（配送時の適用と同じ届き方にする）。
  const canonicalBySlot = canonicalMapFor(claims);
  const probeTargets = probes.map((p) => groupTargetsOf(p, canonicalBySlot));
  const kept = claims.filter(
    (c) =>
      !refused.has(c) &&
      !probes.some((p, i) => {
        const canonical = canonicalBySlot.get(effectiveProfileSlot(c));
        return (canonical !== undefined && probeTargets[i].has(canonical)) || willMatchesTarget(p, c);
      })
  );
  return { kept, inputs };
}

/** 記録の追加（純粋関数）。同じ slot・anchor の有効な記録が既にあれば、そのまま返す。 */
export function addWillRecord(
  state: ProfileWillState,
  input: { kind: ProfileWillKind; slot?: string; category?: string; anchorTerms: string[]; sourceConversationId?: string; endedCategoryCurrentAt?: string; endedSupersededSlots?: string[] },
  deps: { newId: () => string; now: string }
): { state: ProfileWillState; record: ProfileWillRecord } {
  const probe: WillMatchTarget = { slot: input.slot ?? "", category: input.category ?? "", statement: input.anchorTerms[0] ?? "" };
  const existing = state.records.find((r) => r.kind === input.kind && r.status === "active" && willMatchesTarget(r, probe));
  if (existing) {
    // 既存記録に現在値終了の履歴が無ければ後付けする（履歴を失って旧値を復活させない）
    if (!input.endedCategoryCurrentAt || existing.endedCategoryCurrentAt) return { state, record: existing };
    const updated: ProfileWillRecord = {
      ...existing,
      endedCategoryCurrentAt: input.endedCategoryCurrentAt,
      ...(input.endedSupersededSlots !== undefined ? { endedSupersededSlots: [...input.endedSupersededSlots] } : {}),
      updatedAt: deps.now,
    };
    return { state: { version: 1, records: state.records.map((r) => (r.id === existing.id ? updated : r)) }, record: updated };
  }
  const record: ProfileWillRecord = {
    id: deps.newId(),
    kind: input.kind,
    ...(input.slot ? { slot: input.slot } : {}),
    ...(input.category ? { category: input.category } : {}),
    anchorTerms: input.anchorTerms.filter((t) => t.length > 0).slice(0, 8),
    ...(input.endedCategoryCurrentAt ? { endedCategoryCurrentAt: input.endedCategoryCurrentAt } : {}),
    ...(input.endedSupersededSlots !== undefined ? { endedSupersededSlots: [...input.endedSupersededSlots] } : {}),
    createdAt: deps.now,
    updatedAt: deps.now,
    ...(input.sourceConversationId ? { sourceConversationId: input.sourceConversationId } : {}),
    status: "active",
  };
  return { state: { version: 1, records: [...state.records, record] }, record };
}

/** 明示的な再許可：記録を解除する（記録自体は監査のため残し、状態だけ変える）。 */
export function releaseWillRecord(state: ProfileWillState, id: string, now: string): ProfileWillState {
  return {
    version: 1,
    records: state.records.map((r) => (r.id === id && r.status === "active" ? { ...r, status: "released" as const, releasedAt: now, updatedAt: now } : r)),
  };
}

/** 記録そのものの削除（本人が意思記録自体を消す場合）。
 * 物理的に消すと、Vault 側に残った写しとの統合（id ごとの和集合）で復活してしまうため、
 * 削除も状態として残す（tombstone）。統合では新しい updatedAt の版が勝つので、削除が
 * 保存先変更・復元・同期を越えて伝わる。照合は active だけを見るため、removed は効力を持たない。 */
export function removeWillRecord(state: ProfileWillState, id: string, now: string): ProfileWillState {
  return {
    version: 1,
    records: state.records.map((r) => (r.id === id && r.status !== "removed" ? { ...r, status: "removed" as const, updatedAt: now } : r)),
  };
}

/** 同期・復元時の統合：id ごとの和集合で、新しい updatedAt の版を採る。解除が古い有効状態に巻き戻ることはない。 */
export function mergeProfileWillStates(a: ProfileWillState, b: ProfileWillState): ProfileWillState {
  const byId = new Map<string, ProfileWillRecord>();
  for (const r of [...a.records, ...b.records]) {
    const cur = byId.get(r.id);
    if (!cur || r.updatedAt > cur.updatedAt) byId.set(r.id, r);
  }
  return { version: 1, records: [...byId.values()].sort((x, y) => (x.createdAt < y.createdAt ? -1 : 1)) };
}
