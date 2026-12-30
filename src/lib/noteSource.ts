/**
 * 「書き留める」メモ（入り口再編・単位2）の記録形式。
 *
 * メモは新しい記録型を作らず、既存の Source 基盤（IndexedDB `sources` /
 * vaultOutbox / Vault `Sources/` Markdown / 復元・レジストリ）をそのまま使う。
 * メモであることの識別は `sourceType: "note"` かつ
 * `sourceDetail.format: "note/1"` の両方が揃った場合だけに厳密に絞る
 * （既存インポート済み Source が意図せずメモ／Memory 化対象にならないため）。
 *
 * 本文の保存は原文保持が原則で、行う正規化は CRLF→LF のみ。先頭・末尾の
 * 空白、空行、タブ、全角空白はそのまま保存・復元する（markdown.ts の
 * `parseSourceMarkdown` が trim せずに読み戻す）。title・一覧見出し・
 * 書き出し（excerpt）は表示用の派生値であり、保存原文とは分離する。
 *
 * Capture 状態は `sourceDetail` 内に文字列値だけで持つ：
 *   - `format`: "note/1"（識別）
 *   - `capturedHash`: 最後に Capture が完了した本文のハッシュ（未捕捉なら無し）
 *   - `currentMemoryIds`: 現在有効な（現行世代の）Memory id 集合の JSON 文字列
 * `sourceDetail` は旧版 parser が bag 全体を保持して書き戻すため、旧版への
 * 切り戻し・旧版の書き戻しでも状態が残る（top-level の未知キーは旧版が
 * 読み捨てる）。キー順序は format → capturedHash → currentMemoryIds →
 * その他のキー（名前順）で固定し、`sourcesSemanticEqual` の JSON 文字列比較で
 * 順序だけの偽不一致（held ノイズ）を作らない。
 *
 * このモジュールは保存・Capture・UI を行わない純粋な形式定義であり、
 * db.ts / vault.ts へ依存しない（vault 側が successor 判定をここから借りる）。
 */
import { ulid } from "ulid";
import { sha256HexSync } from "./evidenceSelection";
import type { Source } from "./types";

export const NOTE_SOURCE_TYPE = "note" as const;
export const NOTE_FORMAT = "note/1" as const;

/** `sourceDetail` 内の Capture 状態キー。 */
export const NOTE_FORMAT_KEY = "format" as const;
export const NOTE_CAPTURED_HASH_KEY = "capturedHash" as const;
export const NOTE_CURRENT_MEMORY_IDS_KEY = "currentMemoryIds" as const;
/** 削除マーカー（単位4-1）の削除時刻キー。マーカーの sourceDetail にだけ現れる。 */
export const NOTE_DELETED_AT_KEY = "deletedAt" as const;
/**
 * 「記憶する」スイッチのキー（2026-12-16 実機確認で決定）。デフォルトはオン
 * （記憶する）であり、キーが無い状態がオンを表す。オフのときだけ "0" を書く。
 * 旧版 parser は sourceDetail の bag 全体を保持して書き戻すため、旧版への
 * 切り戻しでも設定は残る。マーカー化では他のキーと一緒に落とす。
 */
export const NOTE_MEMORIZE_KEY = "memorize" as const;
/** 本文を最後に編集した時刻。Capture 着地で進む updatedAt と違い、日付表現の基準に使う。 */
export const NOTE_CONTENT_EDITED_AT_KEY = "contentEditedAt" as const;
/** 削除マーカーの固定 title（本文由来の見出しを残さない。オーナー判断 2026-12-15）。 */
export const NOTE_DELETION_MARKER_TITLE = "削除済み" as const;

/** title（一覧見出し）の上限（コードポイント数）。表示用派生値にだけ掛かる。 */
export const NOTE_TITLE_MAX_LENGTH = 80;
/** 本文から見出しが取れないときの title。 */
export const NOTE_UNTITLED = "無題";

/**
 * Capture 状態。`capturedHash` が無い＝現在の本文は未捕捉（pending は
 * 「本文ハッシュ ≠ capturedHash」で導出する。status 自体は持たない）。
 * `currentMemoryIds` は現行世代として有効な Memory の正の集合であり、
 * ここに無いメモ由来 Memory は利用停止側に倒す（単位3/4 の判定材料）。
 */
export interface NoteCaptureState {
  capturedHash?: string;
  currentMemoryIds: string[];
}

/** メモ Source か。`sourceType` と format の両一致でのみ true。 */
export function isNoteSource(source: Pick<Source, "sourceType" | "sourceDetail"> | null | undefined): boolean {
  return !!source && source.sourceType === NOTE_SOURCE_TYPE && source.sourceDetail?.[NOTE_FORMAT_KEY] === NOTE_FORMAT;
}

/** 本文の保存時正規化。CRLF→LF のみで、それ以外は1文字も変えない。 */
export function normalizeNoteContent(content: string): string {
  return content.replace(/\r\n/g, "\n");
}

const truncateCodePoints = (text: string, max: number): string => {
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max).join("");
};

/**
 * title / 一覧見出し。最初の非空行（空白だけの行は飛ばす）を単一行化し、
 * 前後の空白を落として上限で切る。取れなければ「無題」。
 * 保存原文は変更しない（見出し生成と本文保存の分離）。
 */
export function noteTitle(content: string): string {
  for (const line of normalizeNoteContent(content).split("\n")) {
    const trimmed = line.trim();
    if (trimmed) return truncateCodePoints(trimmed, NOTE_TITLE_MAX_LENGTH);
  }
  return NOTE_UNTITLED;
}

/**
 * 一覧・カレンダー用の書き出し。空白・改行を表示用に畳んで上限で切り、
 * 切った場合は末尾に「…」を付ける。空本文は空文字列（表示側が決める）。
 * 保存原文は変更しない。
 */
export function noteExcerpt(content: string, max: number = 80): string {
  const collapsed = normalizeNoteContent(content).replace(/\s+/g, " ").trim();
  if (!collapsed) return "";
  const chars = Array.from(collapsed);
  if (chars.length <= max) return collapsed;
  return `${chars.slice(0, Math.max(0, max)).join("")}…`;
}

/**
 * 本文ハッシュ。形式は `sha256:` + SHA-256 hex フル長（64桁）。
 * 既存の同期 SHA-256 実装（`sha256HexSync`）をそのまま使う——計算自体は
 * もともとフル長で行われており、切り詰めをやめる追加費用は無い。
 * 本文ハッシュは今後 Memory の有効性（現行世代か否か）の判断材料になるため、
 * 一般公開前の形式確定として切り詰めない形に固定する（オーナー指示
 * 2026-12-15）。脅威モデルは攻撃ではなく、編集・復元・同期による
 * 偶発的なずれの検出。入力は CRLF→LF 正規化後の原文であり、空白を落とす
 * 正規化は入れない（先頭・末尾空白の変更も本文変更として検出する）。
 */
export function noteContentHash(content: string): string {
  return `sha256:${sha256HexSync(normalizeNoteContent(content))}`;
}

const CAPTURED_HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;

/**
 * Capture 状態を読む。戻り値の意味：
 * - メモでない／状態の形式が不正（壊れた JSON、型違い、capturedHash の形式違い、
 *   capturedHash だけあって現行集合が無い等）→ `null`（状態不明。呼び出し側は
 *   安全側＝利用停止・再 Capture 対象として扱うこと）
 * - メモ識別はあるが状態キーが両方とも無い → `{ currentMemoryIds: [] }`
 *   （未捕捉・現行集合は空。旧版書き戻しや外部編集で状態が欠落しても、
 *   旧 Memory が有効化されることはない安全側の解釈）
 * - `currentMemoryIds` だけある → 未捕捉（前世代の集合が残っている形。
 *   capturedHash が無い以上、現行集合として有効にはならない）
 */
export function readNoteCaptureState(source: Pick<Source, "sourceType" | "sourceDetail"> | null | undefined): NoteCaptureState | null {
  if (!isNoteSource(source)) return null;
  const detail = source!.sourceDetail!;
  const rawHash = detail[NOTE_CAPTURED_HASH_KEY];
  const rawIds = detail[NOTE_CURRENT_MEMORY_IDS_KEY];
  if (rawHash === undefined && rawIds === undefined) return { currentMemoryIds: [] };
  if (rawHash !== undefined && (typeof rawHash !== "string" || !CAPTURED_HASH_PATTERN.test(rawHash))) return null;
  // capturedHash があるのに現行集合が無い形は自前の書き込みでは生じない。
  // 「捕捉済みだが有効な Memory は0件」と誤読すると再 Capture も止まるため、
  // 状態不明（null）として安全側に倒す。
  if (rawHash !== undefined && rawIds === undefined) return null;
  let currentMemoryIds: string[] = [];
  if (rawIds !== undefined) {
    if (typeof rawIds !== "string") return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawIds);
    } catch {
      return null;
    }
    if (!Array.isArray(parsed) || parsed.some((id) => typeof id !== "string" || id.length === 0)) return null;
    currentMemoryIds = [...new Set(parsed as string[])];
  }
  return { ...(rawHash !== undefined ? { capturedHash: rawHash } : {}), currentMemoryIds };
}

/**
 * Capture 状態を `sourceDetail` へ書き込んだ新しい Source を返す（元は変更しない）。
 * キー順序は format → capturedHash（あれば）→ currentMemoryIds → 無関係な
 * 既存キー（名前順）で固定する。`updatedAt` は進めない——状態更新を新しい版
 * として保存するかどうか（版を進めるか）は呼び出し側の責務。
 */
export function withNoteCaptureState(source: Source, state: NoteCaptureState): Source {
  const detail: Record<string, string> = {};
  detail[NOTE_FORMAT_KEY] = NOTE_FORMAT;
  if (state.capturedHash !== undefined) detail[NOTE_CAPTURED_HASH_KEY] = state.capturedHash;
  detail[NOTE_CURRENT_MEMORY_IDS_KEY] = JSON.stringify([...new Set(state.currentMemoryIds)]);
  const others = Object.keys(source.sourceDetail ?? {})
    .filter((key) => key !== NOTE_FORMAT_KEY && key !== NOTE_CAPTURED_HASH_KEY && key !== NOTE_CURRENT_MEMORY_IDS_KEY)
    .sort();
  for (const key of others) detail[key] = source.sourceDetail![key];
  return { ...source, sourceDetail: detail };
}

const toIso = (now: string | Date | undefined): string =>
  now === undefined ? new Date().toISOString() : now instanceof Date ? now.toISOString() : now;

/** `base` より厳密に後の時刻。同一ミリ秒の連続編集でも版が進むようにする。 */
function strictlyLaterIso(base: string, candidate: string): string {
  const baseMs = Date.parse(base);
  const candidateMs = Date.parse(candidate);
  if (!Number.isFinite(baseMs)) return candidate;
  if (Number.isFinite(candidateMs) && candidateMs > baseMs) return candidate;
  return new Date(baseMs + 1).toISOString();
}

/**
 * 新しいメモ Source。本文は CRLF→LF のみ正規化し、title は本文から生成、
 * Capture 状態は未捕捉・現行集合なしの初期形式で持つ。
 */
export function createNoteSource(content: string, now?: string | Date, id?: string): Source {
  const timestamp = toIso(now);
  const normalized = normalizeNoteContent(content);
  const base: Source = {
    id: id ?? ulid(),
    sourceType: NOTE_SOURCE_TYPE,
    title: noteTitle(normalized),
    content: normalized,
    sourceDetail: { [NOTE_FORMAT_KEY]: NOTE_FORMAT, [NOTE_CONTENT_EDITED_AT_KEY]: timestamp },
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  return withNoteCaptureState(base, { currentMemoryIds: [] });
}

/**
 * メモ本文の編集。id / createdAt / Capture 状態（sourceDetail）は維持し、
 * title を再生成して `updatedAt` を厳密に進める（同一ミリ秒でも +1ms。
 * successor 判定が「canonical の updatedAt が新しい」を要求するため）。
 * 正規化後の本文が現在と同一なら、同一オブジェクトをそのまま返して
 * 無駄な書き込み・版進行を避ける。
 */
export function updateNoteSource(source: Source, content: string, now?: string | Date): Source {
  const normalized = normalizeNoteContent(content);
  if (normalized === normalizeNoteContent(source.content)) return source;
  const editedAt = strictlyLaterIso(source.updatedAt, toIso(now));
  return {
    ...source,
    title: noteTitle(normalized),
    content: normalized,
    sourceDetail: { ...source.sourceDetail, [NOTE_CONTENT_EDITED_AT_KEY]: editedAt },
    updatedAt: editedAt,
  };
}


/** 厳密な ISO-8601 instant か（実在する日付・時刻のみ。Date.parse の正規化に頼らない）。 */
const ISO_INSTANT_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
export function isValidNoteDeletedAt(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const m = ISO_INSTANT_PATTERN.exec(value);
  if (!m) return false;
  const [y, mo, d, h, mi, sec] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])];
  const day = new Date(Date.UTC(y, mo - 1, d));
  if (mo < 1 || mo > 12 || day.getUTCFullYear() !== y || day.getUTCMonth() !== mo - 1 || day.getUTCDate() !== d || h > 23 || mi > 59 || sec > 59) return false;
  return Number.isFinite(Date.parse(value));
}

/**
 * 削除マーカーか（入り口再編・単位4-1、設計 §2.2）。厳密判定：
 * メモ識別（sourceType=note かつ format=note/1）＋妥当な deletedAt＋本文空＋
 * 現行集合が明示的に空（currentMemoryIds="[]"）で、capturedHash・無関係キー・
 * attachmentId を持たない形だけをマーカーとする。「deletedAt 付き本文あり」は
 * マーカー扱いせず、競合として止める（呼び出し側の通常判定に委ねる）。
 */
export function isNoteDeletionMarker(source: Pick<Source, "sourceType" | "sourceDetail" | "content" | "attachmentId"> | null | undefined): boolean {
  if (!source || !isNoteSource(source)) return false;
  if (source.content !== "" || source.attachmentId !== undefined) return false;
  const detail = source.sourceDetail!;
  const keys = Object.keys(detail).sort();
  if (keys.length !== 3 || keys[0] !== NOTE_CURRENT_MEMORY_IDS_KEY || keys[1] !== NOTE_DELETED_AT_KEY || keys[2] !== NOTE_FORMAT_KEY) return false;
  if (!isValidNoteDeletedAt(detail[NOTE_DELETED_AT_KEY])) return false;
  return detail[NOTE_CURRENT_MEMORY_IDS_KEY] === "[]";
}

/**
 * メモの削除マーカーを作る（単位4-1 基盤。削除本体は 4-2）。
 * id / createdAt / sourceType を保持し、updatedAt を厳密に進め、本文・元 title・
 * 添付参照・Capture 状態・無関係キーを一切残さない。sourceDetail は
 * { format:"note/1", deletedAt, currentMemoryIds:"[]" } のみで capturedHash を
 * 持たないため、readNoteCaptureState は「未捕捉・現行集合空」と読み、由来
 * Memory は正の集合判定で全て利用停止になる。
 */
export function makeNoteDeletionMarker(source: Source, deletedAt?: string | Date): Source {
  const at = toIso(deletedAt);
  if (!isValidNoteDeletedAt(at)) throw new TypeError("invalid deletedAt for note deletion marker");
  return {
    id: source.id,
    sourceType: NOTE_SOURCE_TYPE,
    title: NOTE_DELETION_MARKER_TITLE,
    content: "",
    sourceDetail: {
      [NOTE_FORMAT_KEY]: NOTE_FORMAT,
      [NOTE_DELETED_AT_KEY]: at,
      [NOTE_CURRENT_MEMORY_IDS_KEY]: "[]",
    },
    createdAt: source.createdAt,
    updatedAt: strictlyLaterIso(source.updatedAt, at),
  };
}

/**
 * 「記憶する」スイッチがオンか。キーが無い＝オン（デフォルト）、"0"＝オフ。
 * 明示的な値が存在してそのどちらでもない場合は意思不明として扱い、オンとは
 * 読まない（第1段階・残存判断点）：オフの意思表示が壊れたときにCaptureや
 * メモ由来Memoryの利用が再開すると、本人の意思を破損で無効化するためである。
 * 止まるのはCapture・利用側だけであり、メモ本文の保存・編集は妨げない
 * （本文保存はこの判定を通らない）。画面のスイッチはオフ表示になり、本人が
 * オンへ切り替え直せばキーが落ちて通常のオンへ戻る（回復経路）。
 * メモでない Source は対象外として true を返す（呼び出し側はメモ判定を先に行う）。
 */
export function isNoteMemorizeEnabled(source: Pick<Source, "sourceType" | "sourceDetail"> | null | undefined): boolean {
  if (!isNoteSource(source)) return true;
  return source!.sourceDetail![NOTE_MEMORIZE_KEY] === undefined;
}

/**
 * 「記憶する」スイッチを設定した新しい Source を返す（元は変更しない）。
 * オンではキーを落とし、オフでは "0" を書く。キー順序は
 * withNoteCaptureState と同じ固定順（format → capturedHash →
 * currentMemoryIds → その他名前順）で、順序だけの偽不一致を作らない。
 * `updatedAt` は進めない——版を進めるかは呼び出し側の責務。
 * Capture 状態（capturedHash / currentMemoryIds）の付け替えは行わない
 * （オフ時の現行集合の空化と掃除記録は db.ts の setNoteMemorize が担う）。
 */
export function withNoteMemorize(source: Source, enabled: boolean): Source {
  const state = readNoteCaptureState(source);
  const base = state ? withNoteCaptureState(source, state) : { ...source, sourceDetail: { ...source.sourceDetail } };
  const detail: Record<string, string> = {};
  for (const key of Object.keys(base.sourceDetail ?? {}).sort((a, b) => {
    const rank = (k: string) => (k === NOTE_FORMAT_KEY ? 0 : k === NOTE_CAPTURED_HASH_KEY ? 1 : k === NOTE_CURRENT_MEMORY_IDS_KEY ? 2 : 3);
    return rank(a) - rank(b) || a.localeCompare(b);
  })) {
    if (key === NOTE_MEMORIZE_KEY) continue;
    detail[key] = base.sourceDetail![key];
  }
  if (!enabled) {
    // memorize は「その他」として名前順の位置へ入れる
    const entries = Object.entries(detail);
    const at = entries.findIndex(([key]) => key !== NOTE_FORMAT_KEY && key !== NOTE_CAPTURED_HASH_KEY && key !== NOTE_CURRENT_MEMORY_IDS_KEY && key > NOTE_MEMORIZE_KEY);
    entries.splice(at === -1 ? entries.length : at, 0, [NOTE_MEMORIZE_KEY, "0"]);
    return { ...base, sourceDetail: Object.fromEntries(entries) };
  }
  return { ...base, sourceDetail: detail };
}

/** 現在の本文が Capture 完了済みか。状態不明（null）は未捕捉として扱う。 */
export function isNoteCaptured(source: Source): boolean {
  const state = readNoteCaptureState(source);
  return !!state?.capturedHash && state.capturedHash === noteContentHash(source.content);
}

/**
 * Source の legitimate successor 判定（projection / legacy writer 共通）。
 * Vault 上の旧版 `onDisk` に対して、canonical が「同じ記録の新しい版」と
 * 言える条件だけを見る：同一 id / createdAt / sourceType / attachmentId で、
 * canonical の `updatedAt` が厳密に新しいこと。
 *
 * これだけでは上書き可否は決まらない。外部編集の上書き防止は呼び出し側が
 * 既存の `singleFileRewriteIsSafe`（Registry の contentHash と実ファイルの
 * 一致＝Tsumugi が最後に書いた版そのものであることの証明）に委ねる。
 * Registry 証明が無ければ、successor であっても held / conflict のままになる。
 * 同一 `updatedAt` で内容が違う版は同版の食い違いとして successor にしない。
 */
export function isSourceLegitimateSuccessor(onDisk: Source, canonical: Source): boolean {
  if (onDisk.id !== canonical.id) return false;
  if (onDisk.createdAt !== canonical.createdAt) return false;
  if (onDisk.sourceType !== canonical.sourceType) return false;
  // A deletion marker is never overwritten by a body version, however new.
  if (isNoteDeletionMarker(onDisk) && !isNoteDeletionMarker(canonical)) return false;
  // The marker strips attachmentId by design, so that one difference is allowed for it.
  if (!isNoteDeletionMarker(canonical) && (onDisk.attachmentId ?? null) !== (canonical.attachmentId ?? null)) return false;
  const onDiskMs = Date.parse(onDisk.updatedAt);
  const canonicalMs = Date.parse(canonical.updatedAt);
  return Number.isFinite(onDiskMs) && Number.isFinite(canonicalMs) && canonicalMs > onDiskMs;
}

/** The version the user confirmed deleting, as recorded on the note cascade tombstone. */
export interface NoteDeletionGuard {
  deletedSourceUpdatedAt?: string;
  deletedSourceHash?: string;
}

/**
 * Whether replacing the Vault copy `onDisk` with the deletion marker would destroy a
 * revision the user never confirmed deleting (unit 4-2, Codex P1 on PR #130).
 *
 * The marker's `updatedAt` is the deletion time, so a revision saved by another
 * device after the local copy but before the deletion still looks like a legitimate
 * successor to the background marker writers (legacy flush / outbox projection) and
 * would be overwritten silently, even though the deletion plan itself refuses it
 * (`source-changed` in vaultDeletion.ts) and leaves it to the incomplete-deletion
 * review. Both background writers therefore apply this guard before overwriting a
 * non-marker Vault copy; only the explicit "continue deleting" re-confirmation
 * (which runs the deletion plan, not these writers) may include a changed copy.
 *
 * A copy older than the confirmed version is a stale, not-yet-projected revision and
 * may be replaced (same rule as the deletion plan). A missing guard means no version
 * was ever confirmed for this marker, so any body copy is unconfirmed: fail closed.
 * A marker copy itself is never protected by this guard (marker over marker is the
 * deletion propagating, decided by the successor check).
 */
export function noteDeletionMarkerOverwriteIsUnconfirmed(
  onDisk: Source,
  guard: NoteDeletionGuard | null | undefined,
): boolean {
  if (isNoteDeletionMarker(onDisk)) return false;
  if (!guard?.deletedSourceUpdatedAt) return true;
  const onDiskMs = Date.parse(onDisk.updatedAt);
  const confirmedMs = Date.parse(guard.deletedSourceUpdatedAt);
  if (!Number.isFinite(onDiskMs) || !Number.isFinite(confirmedMs)) return true;
  if (onDiskMs > confirmedMs) return true;
  if (onDiskMs === confirmedMs && guard.deletedSourceHash !== noteContentHash(onDisk.content)) return true;
  return false;
}

/** 本文編集時刻。旧メモ（キー無し）は createdAt を基準とし、Capture 着地で進んだ updatedAt は使わない。 */
export function noteContentEditedAt(source: Source): string {
  const raw = source.sourceDetail?.[NOTE_CONTENT_EDITED_AT_KEY];
  return typeof raw === "string" && Number.isFinite(Date.parse(raw)) ? raw : source.createdAt;
}
