/**
 * ARCHITECTURE.md Markdown Structure / STORAGE.md §4 Markdown Format に対応する
 * frontmatter + 本文のシリアライズ、および復元用のパース。
 *
 * gray-matter 等の汎用ライブラリは内部で `fs` を要求しブラウザバンドルと相性が悪いため、
 * 本アプリのfrontmatterは値の種類（文字列・数値・真偽値・文字列配列）が限定されていることを
 * 利用し、最小限のYAMLシリアライザ／パーサーを自前で持つ（汎用YAMLではなく、
 * このファイル自身が書き出す形式の逆変換ができれば十分という前提）。
 */
import { ulid } from "ulid";
import { SCHEMA_VERSION } from "./types";
import type {
  Conversation,
  ConversationTurn,
  EventTimePrecision,
  Link,
  MemoryObject,
  MemorySource,
  MemoryType,
  Persona,
  Source,
  SourceType,
} from "./types";
import { isValidEventTimePrecision, isValidEventTimeValue } from "./eventTimeResolver";
import { sanitizeStoredProfileClaims } from "./profile";
import { sanitizeStoredPersonMentions } from "./person";
import { sanitizeStoredPersonFactClaims } from "./personBasicFacts";
import { sanitizeStoredTopicEvents } from "./topicEvent";
import { sanitizeStoredCorrections } from "./correction";
import { evidencePositionsCorrespondToQuotes, sanitizeStoredEvidencePositions, sanitizeStoredEvidenceSelection } from "./evidenceSelection";
import { escapeDiaryText, isDiaryDate, unescapeDiaryText } from "./realtimeDiary";
import { recordDraftsRawString } from "./recordDraftsCompat";

function yamlScalar(value: string): string {
  const looksSpecial =
    value === "" ||
    /^[\s]|[\s]$/.test(value) ||
    /[:#\[\]{},&*!|>'"%@`\n]/.test(value) ||
    /^(true|false|null|yes|no)$/i.test(value) ||
    /^-?\d+(\.\d+)?$/.test(value);
  return looksSpecial ? JSON.stringify(value) : value;
}

function yamlValue(value: unknown): string {
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  if (typeof value === "string") return yamlScalar(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    return `[${value.map((v) => (typeof v === "string" ? yamlScalar(v) : String(v))).join(", ")}]`;
  }
  return JSON.stringify(value);
}

function toFrontmatter(fields: Record<string, unknown>): string {
  const lines = Object.entries(fields)
    .filter(([, v]) => v !== undefined)
    .map(([key, value]) => `${key}: ${yamlValue(value)}`);
  return `---\n${lines.join("\n")}\n---\n`;
}

/** `links`と同じパターン：構造を持つ値はここでJSON文字列化してから渡し、frontmatter上は単なる文字列として扱う。 */
function stringifySourceDetail(detail: Record<string, string> | undefined): string | undefined {
  return detail && Object.keys(detail).length > 0 ? JSON.stringify(detail) : undefined;
}

/**
 * Temporal Phase 1A：`statedAt`用。UTC ISO timestamp（`...Z`）で、実在する日時のみ有効。
 * serialize/parseの両方で同じ判定を使い、不正値は書かない・読まない（fail-closed）。
 */
const STATED_AT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
export function validStatedAt(value: unknown): string | undefined {
  if (typeof value !== "string" || !STATED_AT_PATTERN.test(value)) return undefined;
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return undefined;
  // Compare at millisecond precision without accepting Date's calendar rollover.
  const normalizedInput = value.replace(/(?:\.(\d{1,3}))?Z$/, (_, fraction: string | undefined) =>
    `.${(fraction ?? "").padEnd(3, "0")}Z`);
  return new Date(timestamp).toISOString() === normalizedInput ? value : undefined;
}

/**
 * Memory の帰属（`sourceId`）の複写先。top-level `sourceId` は旧版 parser が
 * 読み捨てるため、`metadata.sourceDetail.sourceId` にも複写しておく
 * （旧版が書き戻しても帰属が残り、新 parser は複写から復元できる）。
 * 複写キーは末尾に固定し、既存の無関係なキーは順序ごと保持する。
 * `sourceId` が無い Memory では detail を一切変えない（既存出力は不変）。
 */
function memorySourceDetailForMarkdown(memoryObject: MemoryObject): Record<string, string> | undefined {
  const detail = memoryObject.metadata.sourceDetail;
  if (!memoryObject.sourceId) return detail;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(detail ?? {})) {
    if (key !== "sourceId") out[key] = value;
  }
  out.sourceId = memoryObject.sourceId;
  return out;
}

export function memoryObjectToMarkdown(memoryObject: MemoryObject): string {
  return serializeMemoryObject(memoryObject, true);
}

/**
 * 「関連：」セクションを付けない旧形式の直列化。**ファイルへ書くためには使わない。**
 * この機能より前に書かれたファイル・Registryのmember hashを「Tsumugiが書いた版」として
 * 認識するためだけの比較用（`memberHashMatches`等の二形受け入れ。sourceType正規化の
 * 二形受け入れと同じ考え方）。
 */
export function memoryObjectToMarkdownWithoutRelatedLinks(memoryObject: MemoryObject): string {
  return serializeMemoryObject(memoryObject, false);
}

/**
 * Memory本文末尾の「関連：」wikiリンク一覧（表示専用）。
 * 中身は人物名（personMentionsのdisplayName、記録順）→キーワード（記録順）で、
 * 重複は除く。`[[`・`]]`・`|`・改行を含む名前や空の名前は、壊れたリンクや
 * Obsidianの別名リンクに化けるため表示から外す（frontmatterの値自体は変えない）。
 * 表示できる名前が無ければ空文字列（セクションを付けない）。
 */
export function memoryRelatedLinksSection(keywords: readonly string[], personNames: readonly string[]): string {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const raw of [...personNames, ...keywords]) {
    if (typeof raw !== "string") continue;
    const name = raw.trim();
    if (!name || /[\[\]|]|[\r\n]/.test(name) || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  if (names.length === 0) return "";
  return `関連：\n${names.map((name) => `- [[${name}]]`).join("\n")}`;
}

function relatedLinksSectionFor(memoryObject: MemoryObject): string {
  return memoryRelatedLinksSection(memoryObject.keywords, (memoryObject.personMentions ?? []).map((mention) => mention.displayName));
}

/**
 * parse時、本文末尾の「関連：」セクションを取り除く。取り除くのは、その記録自身の
 * frontmatter（キーワード・人物名）から生成されるセクションと**完全一致**する
 * 末尾だけ——似た形でも中身・順序・行が違えば手書きの本文としてそのまま残す。
 * 比較はtrim前の本文末尾に対して行い、末尾の改行だけを許容する（最終行の末尾
 * スペースのような手書きの痕跡があるものは、生成物と一致しないため残る）。
 * 限界：利用者が生成結果と寸分違わないセクションを手書きしていた場合、それは
 * 生成物として扱われ本文から外れる（保存し直すと同一セクションが再生成されるため
 * ファイルの見た目は変わらない）。
 * 入力は`## Summary`以降の未trimテキスト。戻り値は従来どおりtrim済みの本文。
 */
function stripGeneratedRelatedLinks(summaryTail: string, section: string): string {
  const core = summaryTail.replace(/\n+$/, "");
  if (section && core === section) return "";
  const suffix = `\n\n${section}`;
  if (section && core.endsWith(suffix)) return core.slice(0, -suffix.length).trim();
  return summaryTail.trim();
}

/**
 * 「関連：」セクションの無い旧形式Memoryテキストへ、セクションだけを先回りして
 * 付けた形を返す。**比較専用**（`legacyTranscriptUpgradeForm`と同じ位置づけ）：
 * 旧形式ファイルと新形式の直列化結果を比べる書き込みガードが、形式の版の違い
 * だけで「内容が違う」と誤判定しないために使う。セクションはその記録自身の
 * frontmatterから生成するため、手書きの文・知らない項目はアップグレード後の形にも
 * そのまま残り、従来どおり検出できる。
 *
 * 対象は「Memoryとして読める・表示できる名前がある・まだセクションが付いていない」
 * テキストだけ。それ以外（会話・資料・新形式・名前が無い）では null を返す。
 */
export function memoryRelatedLinksUpgradeForm(raw: string): string | null {
  const normalized = raw.replace(/\r\n/g, "\n");
  const parsed = parseMemoryObjectMarkdown(normalized);
  if (!parsed) return null;
  const section = relatedLinksSectionFor(parsed);
  if (!section) return null;
  // parse後のcontentは生成セクション除去済み。生テキスト側に既にセクションが
  // 付いているかは、本文（## Summary以降）の末尾が生成セクションと完全一致するかで見る。
  const summaryAt = normalized.indexOf("## Summary\n");
  if (summaryAt === -1) return null;
  const bodyCore = normalized.slice(summaryAt + "## Summary\n".length).replace(/\n+$/, "");
  if (bodyCore === section || bodyCore.endsWith(`\n\n${section}`)) return null;
  // serializerの形（本文＋"\n\n"＋セクション＋"\n"）に合わせる。旧形式は本文の後に
  // フレーミング改行1つで終わるため、末尾へ"\n"＋セクション＋"\n"を足すと一致する。
  // 本文末尾の行末スペース（生成セクションと末尾スペースだけ違う手書きブロック等）は
  // parse後のcontentでtrimされて直列化に残らないため、アップグレード形でも落とす
  // （落とさないと、手書きブロックが本文に残る正しい直列化と比較が落ちる）。
  const base = normalized.replace(/[ \t]+(\n*)$/, "$1");
  return base.endsWith("\n") ? `${base}\n${section}\n` : `${base}\n\n${section}\n`;
}

function serializeMemoryObject(memoryObject: MemoryObject, relatedLinks: boolean): string {
  const datePart = memoryObject.date.slice(0, 10);
  const frontmatter = toFrontmatter({
    id: memoryObject.id,
    tsumugi: true,
    date: datePart,
    types: memoryObject.types,
    keywords: memoryObject.keywords.length > 0 ? memoryObject.keywords : undefined,
    conversationId: memoryObject.conversationId,
    // 由来 Source（メモ等）。無い Memory にはキー自体を書かない（既存出力不変）。
    sourceId: memoryObject.sourceId || undefined,
    topicId: memoryObject.topicId,
    eventTime: memoryObject.eventTime,
    eventTimePrecision: memoryObject.eventTimePrecision,
    statedAt: validStatedAt(memoryObject.statedAt),
    summary: memoryObject.summary,
    links: memoryObject.links.length > 0 ? JSON.stringify(memoryObject.links) : undefined,
    // Personal Profile v1：`links`と同じパターン（JSON文字列）。claimが無いMemoryには、キー自体を書かない。
    profile: memoryObject.profileClaims && memoryObject.profileClaims.length > 0 ? JSON.stringify(memoryObject.profileClaims) : undefined,
    // Person Memory v1：`profile`と同じパターン（JSON文字列）。mentionが無いMemoryには、キー自体を書かない。
    person: memoryObject.personMentions && memoryObject.personMentions.length > 0 ? JSON.stringify(memoryObject.personMentions) : undefined,
    // 人物基本事実シート v1：`person`と同じパターン（JSON文字列）。claimが無いMemoryには、キー自体を書かない。
    personFacts: memoryObject.personFactClaims && memoryObject.personFactClaims.length > 0 ? JSON.stringify(memoryObject.personFactClaims) : undefined,
    // Topic / Current State v1：`person`と同じパターン（JSON文字列）。eventが無いMemoryには、キー自体を書かない。
    topicEvents: memoryObject.topicEvents && memoryObject.topicEvents.length > 0 ? JSON.stringify(memoryObject.topicEvents) : undefined,
    // 根拠quote（ユーザー発言の逐語）：`topicEvents`と同じパターン（JSON文字列）。無いMemoryには、キー自体を書かない。
    evidence: memoryObject.evidenceQuotes && memoryObject.evidenceQuotes.length > 0 ? JSON.stringify(memoryObject.evidenceQuotes) : undefined,
    // N6 訂正リンク（案B）：`evidence`と同じパターン（JSON文字列）。無いMemoryには、キー自体を書かない。
    corrections: memoryObject.corrections && memoryObject.corrections.length > 0 ? JSON.stringify(memoryObject.corrections) : undefined,
    // 根拠保存 第1段階（選択レコード・位置情報）：`corrections`と同じパターン（JSON文字列）。無いMemoryには、キー自体を書かない。
    evidenceSelection: memoryObject.evidenceSelection && memoryObject.evidenceSelection.length > 0 ? JSON.stringify(memoryObject.evidenceSelection) : undefined,
    evidencePositions: memoryObject.evidencePositions && memoryObject.evidencePositions.length > 0 ? JSON.stringify(memoryObject.evidencePositions) : undefined,
    source: memoryObject.metadata.source,
    sourceType: memoryObject.metadata.sourceType,
    sourceDetail: stringifySourceDetail(memorySourceDetailForMarkdown(memoryObject)),
    aiProvider: memoryObject.metadata.aiProvider,
    confidence: memoryObject.metadata.confidence,
    schemaVersion: memoryObject.metadata.schemaVersion,
    createdAt: memoryObject.createdAt,
    updatedAt: memoryObject.updatedAt,
  });

  const section = relatedLinks ? relatedLinksSectionFor(memoryObject) : "";
  const body = section
    ? `# ${datePart}\n\n## Summary\n${memoryObject.content}\n\n${section}\n`
    : `# ${datePart}\n\n## Summary\n${memoryObject.content}\n`;

  return `${frontmatter}\n${body}`;
}

/**
 * A-06（保存・復旧システム監査P1）：turn本文の2行目以降に、turn区切りと見分けがつかない
 * 行（`**User:** ` / `**Tsumugi:** ` で始まる行、および既に `\` で始まる同形の行）が
 * ある場合、先頭へ `\` を1つ付けてescapeする。付けないと、保存→読み戻しの往復で
 * 本文中の行が新しいturnの開始と誤認され、turnが分裂し発言者まで変わってしまう。
 * 1行目はturnマーカーと同じ行に続くため対象外。マーカーに似ていない行は一切変えない。
 *
 * 後方互換（A-06深掘り）：escapeの解除は、frontmatterに `transcriptFormat: 2` が
 * あるファイル（＝このescapeを書き込むserializerが書いたファイル）に対してだけ行う。
 * マーカーの無い旧形式ファイルでは、`\**User:** ` のような行は利用者が実際に書いた
 * 本文そのものなので、旧parserと完全に同じく1文字も変えずに読み取る（読むだけで
 * 保存済み本文が変わることは決してない）。旧形式の会話が次に保存される時点で
 * マーカー付きの新形式へ移行し、その際もescapeは双方向の対応（マーカー形の行へ
 * `\` を1つ足し、parseで1つだけ戻す）なので、本文は保存・読み戻しを何度繰り返しても
 * 変わらない。旧形式の本文中で行頭の `**User:** ` がturn区切りに読まれる曖昧さは
 * 旧parserでも同じであり、推測で解釈を変えることはしない。
 */
const TURN_MARKER_LIKE_LINE = /^\\*\*\*(?:User|Tsumugi):\*\*/;
const ESCAPED_TURN_MARKER_LINE = /^\\+\*\*(?:User|Tsumugi):\*\*/;

function escapeTurnBodyLines(content: string): string {
  return content
    .split("\n")
    .map((line, index) => (index > 0 && TURN_MARKER_LIKE_LINE.test(line) ? `\\${line}` : line))
    .join("\n");
}

export function conversationToMarkdown(conversation: Conversation): string {
  const frontmatter = toFrontmatter({
    id: conversation.id,
    tsumugi: true,
    persona: conversation.persona,
    entryType: conversation.entryType,
    status: conversation.status,
    title: conversation.title,
    startedAt: conversation.startedAt,
    endedAt: conversation.endedAt,
    memoryObjectIds: conversation.memoryObjectIds.length > 0 ? conversation.memoryObjectIds : undefined,
    // JST日付モデル Phase 2（Message Time）：`links`/`profile`と同じパターン（JSON文字列）。
    // 各turnの実発言時刻（`ConversationTurn.timestamp`）を、turns配列と同じ順序・同じ件数の
    // 配列として保存する。本文（`**User:**`/`**Tsumugi:**`によるtranscript形式）は一切変更
    // しない——このfrontmatterフィールドだけが、restore時にturn単位のMessage Timeを
    // 取り戻すための追加情報（`parseTranscript`参照）。turnが無いConversationにはキー自体を
    // 書かない（`links`/`profile`と同じ、既存の空値省略ルール）。
    turnTimes: conversation.turns.length > 0 ? JSON.stringify(conversation.turns.map((turn) => turn.timestamp)) : undefined,
    // 途中で止まった応答の時刻（`turnTimes`と同じ形）。本文の形式は変えない。該当が無い会話にはキー自体を書かない。
    interruptedTurns: conversation.turns.some((turn) => turn.interrupted) ? JSON.stringify(conversation.turns.filter((turn) => turn.interrupted).map((turn) => turn.timestamp)) : undefined,
    // A-06：本文のescape（`escapeTurnBodyLines`）を書き込んだことを示す形式マーカー。
    // parse側はこのマーカーがあるファイルでのみescapeを解除し、マーカーの無い
    // 旧形式ファイルの本文は旧parserと完全に同じに読み取る（後方互換）。turnが無い
    // Conversationにはキー自体を書かない（`turnTimes`と同じ既存の空値省略ルール）。
    transcriptFormat: conversation.turns.length > 0 ? 2 : undefined,
    // リアルタイム日記の対象日（発言時刻とは別）。通常の会話・日記にはキー自体を書かない。
    diaryDate: conversation.realtimeDiary && isDiaryDate(conversation.realtimeDiary.date) ? conversation.realtimeDiary.date : undefined,
    diaryWrittenAt: conversation.realtimeDiary?.text ? conversation.realtimeDiary.writtenAt : undefined,
    // 出所メタデータ方式Bの先行導入（recordDraftsCompat.ts）：ファイルから読んだ
    // `recordDrafts` を素通しで書き戻す互換性保護。新しいペイロードの書き出しは
    // まだ行わないため、保持していない会話にはキー自体を書かない（現行挙動不変）。
    recordDrafts: conversation.preservedRecordDrafts ? conversation.preservedRecordDrafts : undefined,
    // 入り口再編・単位1：振り返りの要否判定・生成が未完了のときだけ書く（types.ts参照）。
    reflectionPending: conversation.reflectionPending ? true : undefined,
    source: conversation.metadata.source,
    sourceType: conversation.metadata.sourceType,
    sourceDetail: stringifySourceDetail(conversation.metadata.sourceDetail),
    schemaVersion: conversation.metadata.schemaVersion,
    createdAt: conversation.createdAt,
    updatedAt: conversation.updatedAt,
  });

  const transcript = conversation.turns
    .map((turn) => `**${turn.role === "user" ? "User" : "Tsumugi"}:** ${escapeTurnBodyLines(turn.content)}`)
    .join("\n\n");

  // リアルタイム日記の本文は会話記録の前に置く（会話記録の読み取りは`## Transcript`以降だけを読むので、日記の無い読み手にも会話は同じに見える）
  const diary = conversation.realtimeDiary?.text ? `## Diary\n\n${escapeDiaryText(conversation.realtimeDiary.text)}\n\n` : "";
  const body = `# Conversation ${conversation.startedAt.slice(0, 10)}\n\n${diary}## Transcript\n\n${transcript}\n`;

  return `${frontmatter}\n${body}`;
}

/**
 * Source基盤（最小構成）のMarkdownシリアライズ。1 Source = 1 Markdown（STORAGE.md §3）。
 * MemoryObject/Conversationと異なりSourceは`metadata: Metadata`を持たないため、
 * `schemaVersion`/`aiProvider`/`confidence`等はfrontmatterへ出力しない。
 */
export function sourceToMarkdown(source: Source): string {
  const frontmatter = toFrontmatter({
    id: source.id,
    tsumugi: true,
    sourceType: source.sourceType,
    title: source.title,
    sourceDetail: stringifySourceDetail(source.sourceDetail),
    attachmentId: source.attachmentId,
    createdAt: source.createdAt,
    updatedAt: source.updatedAt,
  });

  const body = `# ${source.title}\n\n## Content\n${source.content}\n`;

  return `${frontmatter}\n${body}`;
}

// ---------------------------------------------------------------------------
// 復元用パース（STORAGE.md §2.4 Rebuildability Guarantee）
// このファイルが書き出す形式のみを対象とした最小限のパーサー。汎用YAMLパーサーではない。
// ---------------------------------------------------------------------------

function parseYamlScalar(raw: string): string | number | boolean {
  const trimmed = raw.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed) as string;
    } catch {
      return trimmed;
    }
  }
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
  return trimmed;
}

/** `[a, "b, c", d]` のようなbracket内をカンマで分割する。引用符内のカンマは分割しない。 */
function splitArrayItems(inner: string): string[] {
  const items: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === '"' && inner[i - 1] !== "\\") {
      inQuotes = !inQuotes;
      current += ch;
    } else if (ch === "," && !inQuotes) {
      items.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) items.push(current.trim());
  return items;
}

function parseYamlValue(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1);
    if (!inner.trim()) return [];
    return splitArrayItems(inner).map((item) => parseYamlScalar(item));
  }
  return parseYamlScalar(trimmed);
}

/** Importer（src/lib/importers/）が外部Markdownのfrontmatterを読む際にも再利用する。 */
export interface ParsedNote {
  frontmatter: Record<string, unknown>;
  body: string;
}

/**
 * `writeFileInDir`が書き出す `---\n...\n---\n\n本文` の形式のみを対象とする。
 * Importer側（外部の任意のMarkdown）にもそのまま使えるよう`export`しているが、
 * パース仕様自体はこのファイルが書き出す形式を前提としたままで変更しない
 * （新しいMarkdown仕様を発明しない。Tsumugi独自の`---`区切りfrontmatterの読み取りだけを共通化する）。
 */
export function parseFrontmatter(raw: string): ParsedNote | null {
  // A-02（保存・復旧システム監査P1）：CRLFで保存されたMarkdownもLFと同一に読む。
  // 行末の違いだけで会話が読めなくなったり、本文・発言者が変わったりしてはならないため、
  // parse入口でCRLFをLFへ正規化する（LFファイルでは恒等変換）。
  const normalized = raw.replace(/\r\n/g, "\n");
  const match = normalized.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) return null;
  const [, frontmatterText, body] = match;

  const frontmatter: Record<string, unknown> = {};
  for (const line of frontmatterText.split("\n")) {
    if (!line.trim()) continue;
    const separatorIndex = line.indexOf(": ");
    if (separatorIndex === -1) continue;
    const key = line.slice(0, separatorIndex).trim();
    const rawValue = line.slice(separatorIndex + 2);
    frontmatter[key] = parseYamlValue(rawValue);
  }

  return { frontmatter, body };
}

export function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

/** `## Diary`節（本文の先頭、`## Transcript`の前）の日記本文。無ければundefined */
function readDiarySection(body: string): string | undefined {
  const start = body.indexOf("## Diary\n\n");
  const end = body.indexOf("\n\n## Transcript\n");
  if (start === -1 || end === -1 || end < start) return undefined;
  const text = unescapeDiaryText(body.slice(start + "## Diary\n\n".length, end)).trim();
  return text || undefined;
}

/**
 * Source 本文の抽出（原文保持）。serializer（`sourceToMarkdown`）は無変更で
 * `# {title}\n\n## Content\n{content}\n` と書くため、parser 側だけを変える：
 * - 区切りは行頭固定の `## Content` 行だけを対象にする（title が
 *   `## Content` そのものでも見出し行 `# ## Content` とは誤認しない。
 *   title に改行＋`## Content` が注入された形でも、serializer が書いた
 *   見出し全体との前方一致を先に試すため本文を誤読しない）
 * - trim しない。先頭・末尾の空白、空行、タブ、全角空白、空白だけの本文を
 *   そのまま返し、serializer がフレーミングとして付けた末尾改行を
 *   正確に1つだけ剥がす（ファイル末尾に改行が無い外部編集形はそのまま取る）
 * CRLF→LF は `parseFrontmatter` 入口の正規化で済んでいる（許容済みの唯一の変化）。
 * Memory 本文（`## Summary`）の trim は対象外で従来どおり。
 */
function extractSourceContent(body: string, title: string): string {
  const marker = "## Content\n";
  let start = -1;
  // serializer が書いた形そのもの（見出し行＋空行＋区切り）との前方一致を優先する。
  for (const prefix of [`\n# ${title}\n\n${marker}`, `# ${title}\n\n${marker}`]) {
    if (body.startsWith(prefix)) {
      start = prefix.length;
      break;
    }
  }
  if (start === -1) {
    if (body.startsWith(marker)) {
      start = marker.length;
    } else {
      const index = body.indexOf(`\n${marker}`);
      if (index === -1) return "";
      start = index + 1 + marker.length;
    }
  }
  const rest = body.slice(start);
  return rest.endsWith("\n") ? rest.slice(0, -1) : rest;
}

/**
 * `Memories/*.md` を復元する。`tsumugi: true` が無い、または `id` が読めないファイルは
 * Tsumugi管理外・壊れたファイルとして `null` を返す（呼び出し側で件数カウントしてスキップする）。
 *
 * 既知の制約：
 * - `summary` を書き出すようになる前の古いファイルには `summary` が無いため、`content` を代用する
 * - `date` はfrontmatterに日付部分のみが保存されているため、時刻情報（T以降）は失われている
 * - `themeIds`等のEntity参照はPhase 2（Memory-to-Memory Linkのみ）でも常に空配列にする
 *   （Entity自体を実装しないため）
 * - `links`はPhase 2で追加したフィールド。古い（Phase 1で書かれた）ファイルには無いため、
 *   その場合は空配列にフォールバックする
 * - `topicId`はTopic Continuity Phase 1で追加したoptionalフィールド。古いファイルには
 *   無いため、その場合は`undefined`（Topic未分類）にフォールバックする
 * - `metadata.id`（Metadataレコード自身のID）はMarkdownに保存されていないため新規に振り直す
 */
function parseLinks(raw: unknown): Link[] {
  if (typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as Link[]) : [];
  } catch {
    return [];
  }
}

/**
 * Personal Profile v1：`profile`は`links`と同じパターン（JSON文字列）。fail-soft：JSONが壊れている・形が違うclaimは、
 * そのclaimだけ捨てる。Memory本体の読み込みは、この値の状態に関わらず必ず成功させる（例外を投げない）。
 * 古いMemory Markdownにはこのキー自体が無いため、その場合は空配列（＝従来どおり）になる。
 */
function parseProfileClaims(raw: unknown) {
  if (typeof raw !== "string") return [];
  try {
    return sanitizeStoredProfileClaims(JSON.parse(raw));
  } catch {
    return [];
  }
}

/**
 * Person Memory v1：`person`は`profile`と同じパターン（JSON文字列）。fail-soft：JSONが壊れている・
 * 形が違うmention（Correction情報を含む）は、そのmentionだけ捨てる。Memory本体の読み込みは、
 * この値の状態に関わらず必ず成功させる（例外を投げない）。古いMemory Markdownにはこのキー
 * 自体が無いため、その場合は空配列（＝従来どおり）になる。
 */
function parsePersonMentions(raw: unknown) {
  if (typeof raw !== "string") return [];
  try {
    return sanitizeStoredPersonMentions(JSON.parse(raw));
  } catch {
    return [];
  }
}

/**
 * 人物基本事実シート v1：`personFacts`は`person`と同じパターン（JSON文字列）。fail-soft：
 * JSONが壊れている・形が違うclaimは、そのclaimだけ捨てる。Memory本体の読み込みは必ず成功させる。
 * 古いMemory Markdownにはこのキー自体が無いため、その場合は空配列（＝従来どおり）になる。
 */
function parsePersonFactClaims(raw: unknown) {
  if (typeof raw !== "string") return [];
  try {
    return sanitizeStoredPersonFactClaims(JSON.parse(raw));
  } catch {
    return [];
  }
}

/**
 * Topic / Current State v1：`topicEvents`は`person`と同じパターン（JSON文字列）。fail-soft：
 * JSONが壊れている・形が違うeventは、そのeventだけ捨てる。Memory本体の読み込みは、この値の
 * 状態に関わらず必ず成功させる（例外を投げない）。古いMemory Markdownにはこのキー自体が
 * 無いため、その場合は空配列（＝従来どおり）になる。
 */
function parseTopicEvents(raw: unknown) {
  if (typeof raw !== "string") return [];
  try {
    return sanitizeStoredTopicEvents(JSON.parse(raw));
  } catch {
    return [];
  }
}

/** N6 訂正リンク：`evidence`と同じfail-soft（壊れていれば空配列。Memory本体の読み込みは必ず成功させる）。 */
function parseCorrections(raw: unknown) {
  if (typeof raw !== "string") return [];
  try {
    return sanitizeStoredCorrections(JSON.parse(raw));
  } catch {
    return [];
  }
}

/** 根拠quote：`topicEvents`と同じfail-soft（壊れていれば空配列。Memory本体の読み込みは必ず成功させる）。 */
function parseEvidenceQuotes(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((q): q is string => typeof q === "string" && q.length > 0) : [];
  } catch {
    return [];
  }
}

/** 根拠保存 第1段階（選択レコード）：`corrections`と同じfail-soft（壊れた項目だけ捨てる。Memory本体の読み込みは必ず成功させる）。 */
function parseEvidenceSelection(raw: unknown) {
  if (typeof raw !== "string") return [];
  try {
    return sanitizeStoredEvidenceSelection(JSON.parse(raw));
  } catch {
    return [];
  }
}

/** 根拠保存 第1段階（位置情報）：`corrections`と同じfail-soft（壊れた項目だけ捨てる。Memory本体の読み込みは必ず成功させる）。 */
function parseEvidencePositions(raw: unknown) {
  if (typeof raw !== "string") return [];
  try {
    return sanitizeStoredEvidencePositions(JSON.parse(raw));
  } catch {
    return [];
  }
}

/** `parseLinks`と同じパターン：`stringifySourceDetail`で文字列化された値をJSON.parseし直す。 */
function parseSourceDetail(raw: unknown): Record<string, string> | undefined {
  if (typeof raw !== "string") return undefined;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, string>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 後方互換性：`sourceType`を持たない既存Markdown（今回の変更前に書かれた全ファイル）を
 * 読み込んだ際、`source`の値から妥当な初期値を推測する。書き込み側は一切変更しないため、
 * 既存パイプライン（Capture/Reflection）が生成するファイルには実際には書き込まれず、
 * 読み込み時にその場で補完されるだけである。
 *
 * vault.ts（semantic equality判定）からも再利用する：Markdown round-trip後は
 * 必ずこの推測値が補完されるため、IndexedDB側の`sourceType`が`undefined`のまま
 * （この推測ロジック導入前に作られたrecord等）でも、同じ推測を両側に適用してから
 * 比較しないと、内容が同一のrecordを誤って不一致と判定してしまうため。
 */
export function inferSourceType(source: MemorySource): SourceType {
  switch (source) {
    case "ai-capture":
      return "chat";
    case "system-generated":
      return "system";
    case "user-authored":
      return "manual";
    case "import":
      return "obsidian-import";
    default:
      return "chat";
  }
}

/**
 * 「1日1Markdown」（Memories/YYYY-MM-DD.md）用。1ファイルに複数MemoryObjectの
 * frontmatter+bodyブロックを、このセパレータで連結して持たせる。
 * AIが生成する本文に偶然含まれる可能性が極めて低い明示的なマーカーを使うことで、
 * body内の「---」行と、エントリの境界とを確実に区別する（本文側の解析ロジックには一切依存しない）。
 * 旧形式（1ファイル1エントリ、このマーカーを含まない）をsplitしても要素数1の配列になるだけなので、
 * 下記のparse関数は新旧どちらの形式にもそのまま使える。
 */
export const MEMORY_ENTRY_SEPARATOR = "\n<!-- tsumugi:entry -->\n\n";

export function serializeMemoryDayFile(memoryObjects: MemoryObject[]): string {
  return memoryObjects.map((memory) => memoryObjectToMarkdown(memory)).join(MEMORY_ENTRY_SEPARATOR);
}

/**
 * 日別ファイル（新形式・複数エントリ）・旧形式（1ファイル1エントリ）のどちらも読める。
 * tsumugi:trueが無い・idが読めないエントリは呼び出し側でスキップできるよう、単純に除外して返す
 * （件数を数えたい場合は呼び出し側でsplit数と結果件数の差を見る）。
 */
/**
 * A-01（保存・復旧システム監査P1）：day-fileのparseを、読めたエントリと
 * 「読めなかったエントリの件数」に分けて返す。従来の`parseMemoryDayFile`は
 * 読めないエントリを無言で除外していたため、呼び出し側（resync／復元scan／
 * Recovery）が「1件欠けた正常なファイル」と区別できなかった。件数を返すことで、
 * 呼び出し側は欠落をconflict・件数として表面化できる（読めたエントリ自体は
 * 従来どおり返す）。空でないブロックがparseできない場合だけを欠落として数える。
 * CRLFのday-fileもLFと同一に読む（A-02：区切り文字列で分割する前に正規化する）。
 */
export function parseMemoryDayFileWithDiagnostics(raw: string): { memories: MemoryObject[]; droppedEntries: number } {
  const normalized = raw.replace(/\r\n/g, "\n");
  // 先頭の空白だけを取り除き、末尾は保持する：本文末尾の手書きテキスト
  // （「関連：」生成セクションと末尾スペースだけ違うもの等）を、parse側の
  // 完全一致判定より前にtrimで消してしまわないため。
  const blocks = normalized
    .split(MEMORY_ENTRY_SEPARATOR)
    .map((entry) => entry.replace(/^\s+/, ""))
    .filter((entry) => entry.trim().length > 0);
  const memories: MemoryObject[] = [];
  let droppedEntries = 0;
  for (const block of blocks) {
    const parsed = parseMemoryObjectMarkdown(block);
    if (parsed) memories.push(parsed);
    else droppedEntries += 1;
  }
  return { memories, droppedEntries };
}

export function parseMemoryDayFile(raw: string): MemoryObject[] {
  return parseMemoryDayFileWithDiagnostics(raw).memories;
}

export function parseMemoryObjectMarkdown(raw: string): MemoryObject | null {
  const parsed = parseFrontmatter(raw);
  if (!parsed) return null;
  const { frontmatter, body } = parsed;

  if (frontmatter.tsumugi !== true) return null;
  const id = asString(frontmatter.id);
  if (!id) return null;

  const datePart = asString(frontmatter.date) ?? "";
  const date = datePart.includes("T") ? datePart : `${datePart}T00:00:00.000Z`;
  const createdAt = asString(frontmatter.createdAt) ?? date;
  const updatedAt = asString(frontmatter.updatedAt) ?? createdAt;

  // `## Summary`以降の未trimテキスト（「関連：」生成セクションの完全一致判定に使う）
  const summaryAt = body.indexOf("## Summary\n");
  const rawContent = summaryAt === -1 ? "" : body.slice(summaryAt + "## Summary\n".length);

  const types = asStringArray(frontmatter.types) as MemoryType[];
  const source = (asString(frontmatter.source) ?? "import") as MemorySource;
  const sourceType = asString(frontmatter.sourceType) ?? inferSourceType(source);

  // Time Axis Phase 2（Event Time, v1）：precisionが"day"|"month"|"year"のいずれかで、
  // かつeventTimeの形式がそのprecisionと矛盾しない場合のみ採用する（無条件castしない）。
  // 古いMemory Markdownにはこのキー自体が無いため、その場合は両方ともundefinedになる
  // （topicIdと同じ後方互換の扱い）。
  const rawEventTimePrecision = asString(frontmatter.eventTimePrecision);
  const rawEventTime = asString(frontmatter.eventTime);
  const eventTimePrecision: EventTimePrecision | undefined =
    isValidEventTimePrecision(rawEventTimePrecision) &&
    rawEventTime !== undefined &&
    isValidEventTimeValue(rawEventTime, rawEventTimePrecision)
      ? rawEventTimePrecision
      : undefined;
  const eventTime = eventTimePrecision ? rawEventTime : undefined;
  const profileClaims = parseProfileClaims(frontmatter.profile);
  const personMentions = parsePersonMentions(frontmatter.person);
  const keywords = asStringArray(frontmatter.keywords);
  // 本文末尾の「関連：」表示セクションは、生成物と完全一致する場合だけ取り除く
  // （`stripGeneratedRelatedLinks`参照。本文テキストには混ざらない）。
  const content = stripGeneratedRelatedLinks(
    rawContent,
    memoryRelatedLinksSection(keywords, personMentions.map((mention) => mention.displayName))
  );
  const summary = asString(frontmatter.summary) || content;
  const personFactClaims = parsePersonFactClaims(frontmatter.personFacts);
  const topicEvents = parseTopicEvents(frontmatter.topicEvents);
  const evidenceQuotes = parseEvidenceQuotes(frontmatter.evidence);
  const evidenceSelection = parseEvidenceSelection(frontmatter.evidenceSelection);
  const evidencePositions = parseEvidencePositions(frontmatter.evidencePositions);
  const corrections = parseCorrections(frontmatter.corrections);
  const statedAt = validStatedAt(frontmatter.statedAt);
  const metadataSourceDetail = parseSourceDetail(frontmatter.sourceDetail);
  // 由来 Source：top-level `sourceId` を優先し、無ければ旧版書き戻しでも残る
  // `metadata.sourceDetail.sourceId` の複写から復元する。どちらも無ければ従来どおり未設定。
  const detailSourceId = metadataSourceDetail?.sourceId;
  const sourceId = asString(frontmatter.sourceId) || (typeof detailSourceId === "string" && detailSourceId ? detailSourceId : undefined);

  return {
    id,
    date,
    types,
    conversationId: asString(frontmatter.conversationId),
    ...(sourceId ? { sourceId } : {}),
    topicId: asString(frontmatter.topicId),
    eventTime,
    eventTimePrecision,
    ...(statedAt ? { statedAt } : {}),
    content,
    summary,
    keywords,
    themeIds: [],
    personIds: [],
    emotionIds: [],
    goalIds: [],
    ideaIds: [],
    eventIds: [],
    links: parseLinks(frontmatter.links),
    ...(profileClaims.length > 0 ? { profileClaims } : {}),
    ...(personMentions.length > 0 ? { personMentions } : {}),
    ...(personFactClaims.length > 0 ? { personFactClaims } : {}),
    ...(topicEvents.length > 0 ? { topicEvents } : {}),
    ...(evidenceQuotes.length > 0 ? { evidenceQuotes } : {}),
    ...(evidenceSelection.length > 0 ? { evidenceSelection } : {}),
    // 位置情報は quote と位置で対応する併記情報のため、quote と完全に対応する場合だけ付ける
    // （対応の無い・ずれた位置情報は意味を持たない。quote 自体はそのまま残す）。
    ...(evidencePositionsCorrespondToQuotes(evidenceQuotes, evidencePositions) ? { evidencePositions } : {}),
    ...(corrections.length > 0 ? { corrections } : {}),
    createdAt,
    updatedAt,
    metadata: {
      id: ulid(),
      schemaVersion: asString(frontmatter.schemaVersion) ?? SCHEMA_VERSION,
      aiProvider: asString(frontmatter.aiProvider),
      source,
      sourceType,
      sourceDetail: metadataSourceDetail,
      confidence: typeof frontmatter.confidence === "number" ? frontmatter.confidence : undefined,
      createdAt,
      updatedAt,
      obsidian: undefined,
    },
  };
}

/**
 * JST日付モデル Phase 2（Message Time）：`turnTimes`frontmatterの値をturn単位の
 * timestamp配列へ復元する。`links`/`profile`と同じfail-softパターンで、以下のいずれの
 * 異常でもConversation全体の読み込みを失敗させない（`null`を返さない）——異常な要素・
 * 配列そのものは単に「使えない」ものとして扱い、呼び出し元（`parseTranscript`）が
 * turnごとに個別フォールバックする：
 * - キー自体が無い（旧Conversation）→ 空配列（全turnがfallback）
 * - 値が文字列でない・JSONとして壊れている → 空配列（全turnがfallback）
 * - 配列でない → 空配列（全turnがfallback）
 * - 要素が文字列でない（個別の壊れた要素） → その位置だけ`undefined`にする
 *   （配列内の他要素とturnとのindex対応を保つため、フィルタで詰めない）
 *
 * 個数不一致（turns配列より長い／短い）はここでは判定しない。`parseTranscript`側が
 * index単位で存在確認するため、自然に「無い位置はfallback」になる。
 */
function parseTurnTimes(raw: unknown): (string | undefined)[] {
  if (typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((value) => (typeof value === "string" ? value : undefined));
  } catch {
    return [];
  }
}

/** `Date.parse`で解釈できる文字列かどうか（実在暦日までの厳密な検証はしない。turn timestampは
 *  表示・並び替え用途のみのため、Event Time同等の厳密なcalendar検証は過剰）。 */
function isValidIsoTimestamp(value: string): boolean {
  return !Number.isNaN(Date.parse(value));
}

/**
 * `Conversations/*.md` を復元する。トランスクリプトは `**User:** ` / `**Tsumugi:** `
 * という行頭マーカーで区切って各turnへ分解する（空行ではなくマーカー行で区切るため、
 * 複数段落にまたがる発言も1つのturnとして正しく復元できる）。
 *
 * JST日付モデル Phase 2：turn単位の`timestamp`は、`turnTimes`frontmatter（本ファイルが
 * 書き出したもの、`parseTurnTimes`参照）から、turnと同じ順序のindexで復元する。
 * `turnTimes`が無い・使えない古いConversation、またはindexに対応する要素が無い／不正な
 * turnについては、従来どおり会話全体の`startedAt`をそのturnへ暫定的に割り当てる
 * （fail-soft、turn単位。1件の異常が他のturn・Conversation全体の復元を妨げない）。
 */
export function parseConversationMarkdown(raw: string): Conversation | null {
  const parsed = parseFrontmatter(raw);
  if (!parsed) return null;
  const { frontmatter, body } = parsed;

  if (frontmatter.tsumugi !== true) return null;
  const id = asString(frontmatter.id);
  if (!id) return null;

  const startedAt = asString(frontmatter.startedAt) ?? asString(frontmatter.createdAt) ?? "";
  const createdAt = asString(frontmatter.createdAt) ?? startedAt;
  const updatedAt = asString(frontmatter.updatedAt) ?? createdAt;
  const persona = (asString(frontmatter.persona) ?? "companion") as Persona;
  // Entry Type / Persona分離（2026-10-01）：frontmatterの値が"diary"/"conversation"の
  // どちらでもない場合（legacy Markdown・不正値）はundefinedにする（fail-soft。
  // personaのようにデフォルト値へ丸めない——無い場合はConversationEntryKind.ts側の
  // legacy fallback（persona由来）が正しく働くようにするため）。
  const rawEntryType = asString(frontmatter.entryType);
  const entryType = rawEntryType === "diary" || rawEntryType === "conversation" ? rawEntryType : undefined;
  const status = (asString(frontmatter.status) ?? "captured") as Conversation["status"];
  const source = (asString(frontmatter.source) ?? "import") as MemorySource;
  const sourceType = asString(frontmatter.sourceType) ?? inferSourceType(source);
  const turnTimes = parseTurnTimes(frontmatter.turnTimes);
  const interruptedTurns = new Set(parseTurnTimes(frontmatter.interruptedTurns));
  // A-06：本文escapeの形式マーカー。`2`（数値）の場合だけescape済み形式として
  // 読み取る。マーカーが無い・想定外の値のファイルは旧形式として読み、本文の
  // `\` を一切取り除かない（fail-closed：不明な形式を新形式と推測しない）。
  const transcriptEscaped = frontmatter.transcriptFormat === 2;
  const diaryDate = frontmatter.diaryDate;
  const diaryText = isDiaryDate(diaryDate) ? readDiarySection(body) : undefined;
  const diaryWrittenAt = asString(frontmatter.diaryWrittenAt);

  return {
    id,
    persona,
    entryType,
    startedAt,
    endedAt: asString(frontmatter.endedAt),
    turns: parseTranscript(body, startedAt, turnTimes, transcriptEscaped).map((turn) => (turn.role === "ai" && interruptedTurns.has(turn.timestamp) ? { ...turn, interrupted: true } : turn)),
    status,
    memoryObjectIds: asStringArray(frontmatter.memoryObjectIds),
    title: asString(frontmatter.title),
    ...(isDiaryDate(diaryDate) ? { realtimeDiary: { date: diaryDate, ...(diaryText ? { text: diaryText, ...(diaryWrittenAt ? { writtenAt: diaryWrittenAt } : {}) } : {}) } } : {}),
    // 出所メタデータ方式Bの先行導入：`recordDrafts` は意味を解釈せず生文字列のまま
    // 保持する（破損値でも会話本体の読み込みは失敗させない fail-soft）。
    ...(recordDraftsRawString(frontmatter.recordDrafts) !== undefined
      ? { preservedRecordDrafts: recordDraftsRawString(frontmatter.recordDrafts) }
      : {}),
    // 入り口再編・単位1：true の場合だけ未完了として読み取る（それ以外は未設定）。
    ...(frontmatter.reflectionPending === true ? { reflectionPending: true } : {}),
    createdAt,
    updatedAt,
    metadata: {
      id: ulid(),
      schemaVersion: asString(frontmatter.schemaVersion) ?? SCHEMA_VERSION,
      source,
      sourceType,
      sourceDetail: parseSourceDetail(frontmatter.sourceDetail),
      createdAt,
      updatedAt,
    },
  };
}

/**
 * 旧形式（`transcriptFormat: 2` マーカーの無い）Conversationファイルについて、現在の
 * serializerが同じ会話を書き直すときに生じる「形式アップグレード」だけを先回りして
 * 適用したテキストを返す。**比較専用**であり、返したテキストをファイルへ書いたり
 * そのままparseして使うことは想定していない（書き込みガード
 * `singleFileRewriteIsSafe` が、旧形式ファイルと新形式の直列化結果を比べるために使う）。
 *
 * アップグレードで変わるのは、transcript内の継続行のうち turnマーカーそっくりの行
 * （`TURN_MARKER_LIKE_LINE` に一致する行）へ `\` を1つ足すことだけであり、これは
 * `escapeTurnBodyLines` が行う変換と正確に同じである。parseの観点では無損失：
 * 旧形式として読んだ会話と、アップグレード後の形を新形式として読んだ会話は
 * turn・発言者・本文が完全に一致する（A-06の固定点設計）。frontmatterや
 * transcript以外の部分には一切触れないため、外から書き加えられた内容は
 * アップグレード後の形にもそのまま残り、ガード側の厳密な比較で引き続き検出できる。
 *
 * 対象は「Conversationとして読める・マーカーの無い・実際にescapeが要る行を含む」
 * ファイルだけ。それ以外（新形式、Conversationでない、transcriptが無い、
 * 変換が要らない）では null を返し、呼び出し側は従来の判定だけを行う。
 */
export function legacyTranscriptUpgradeForm(raw: string): string | null {
  const normalized = raw.replace(/\r\n/g, "\n");
  const fmMatch = normalized.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!fmMatch) return null;
  const parsed = parseFrontmatter(normalized);
  if (!parsed || parsed.frontmatter.tsumugi !== true || typeof parsed.frontmatter.id !== "string" || !parsed.frontmatter.id) return null;
  if (parsed.frontmatter.transcriptFormat === 2) return null;
  const body = parsed.body;
  const markerMatch = /(^|\n)## Transcript\n\n/.exec(body);
  if (!markerMatch) return null;
  const transcriptStartInBody = markerMatch.index + markerMatch[1].length + "## Transcript\n\n".length;
  let inTurn = false;
  let changed = false;
  const lines = body
    .slice(transcriptStartInBody)
    .split("\n")
    .map((line) => {
      if (line.startsWith("**User:** ") || line.startsWith("**Tsumugi:** ")) {
        inTurn = true;
        return line;
      }
      if (inTurn && TURN_MARKER_LIKE_LINE.test(line)) {
        changed = true;
        return `\\${line}`;
      }
      return line;
    });
  if (!changed) return null;
  return normalized.slice(0, fmMatch[0].length + transcriptStartInBody) + lines.join("\n");
}

function parseTranscript(body: string, fallbackTimestamp: string, turnTimes: (string | undefined)[], transcriptEscaped: boolean): ConversationTurn[] {
  // 行頭の見出しだけ（リアルタイム日記の本文中の`\## Transcript`のように、エスケープした行の途中は会話記録の始まりではない）
  const marker = "## Transcript\n\n";
  const markerMatch = /(^|\n)## Transcript\n\n/.exec(body);
  const markerIndex = markerMatch ? markerMatch.index + markerMatch[1].length : -1;
  const transcriptText = markerIndex === -1 ? "" : body.slice(markerIndex + marker.length);
  if (!transcriptText.trim()) return [];

  const USER_PREFIX = "**User:** ";
  const AI_PREFIX = "**Tsumugi:** ";

  // turnTimesとのindex対応を、本文のparseロジック（役割・改行の扱い等）に一切触れずに
  // 取るため、まずrole/contentだけを順番に集め、turnTimesの適用は最後にまとめて行う。
  const readTurns = (lines: string[]) => {
    const turns: { role: ConversationTurn["role"]; content: string }[] = [];
    let currentRole: ConversationTurn["role"] | null = null;
    let currentLines: string[] = [];

    const flush = () => {
      if (currentRole && currentLines.length > 0) {
        const raw = currentLines.join("\n");
        // 空の発言も落とさない：落とすと端末の記録と発言数が合わなくなり、後ろの発言の`turnTimes`が1つずつずれる。
        // 空白だけの発言はその空白のまま残す（末尾の改行1つは発言の区切りで、発言の一部ではない）。
        turns.push({ role: currentRole, content: raw.trim() || raw.replace(/\n$/, "") });
      }
      currentLines = [];
    };

    for (const line of lines) {
      if (line.startsWith(USER_PREFIX)) {
        flush();
        currentRole = "user";
        currentLines = [line.slice(USER_PREFIX.length)];
      } else if (line.startsWith(AI_PREFIX)) {
        flush();
        currentRole = "ai";
        currentLines = [line.slice(AI_PREFIX.length)];
      } else {
        // A-06：serializerがescapeした継続行（`\**User:** ` 等）は、turnの開始では
        // なく本文の一部として、`\` を1つ取り除いて戻す。ただし解除は
        // `transcriptFormat: 2` のファイルだけ——旧形式ファイルの同形の行は
        // 利用者の本文そのものなので、旧parserと同じく一切変えない。
        currentLines.push(transcriptEscaped && ESCAPED_TURN_MARKER_LINE.test(line) ? line.slice(1) : line);
      }
    }
    flush();
    return turns;
  };

  const lines = transcriptText.split("\n");
  let rawTurns = readTurns(lines);
  // 読み込み側で全体がtrimされると、最後の発言が空のときは行末の空白が消える（`**Tsumugi:**`だけの行になる）。同じ行は本文の一部でもありうるので、
  // `turnTimes`の件数が1件足りないときだけ、発言の始まりとして読み直す
  let last = lines.length - 1;
  while (last > 0 && !lines[last].trim()) last -= 1;
  if (turnTimes.length === rawTurns.length + 1 && (lines[last] === USER_PREFIX.trimEnd() || lines[last] === AI_PREFIX.trimEnd())) {
    lines[last] += " ";
    rawTurns = readTurns(lines);
  }

  return rawTurns.map((turn, index) => {
    const candidate = turnTimes[index];
    const timestamp = candidate !== undefined && isValidIsoTimestamp(candidate) ? candidate : fallbackTimestamp;
    return { ...turn, timestamp };
  });
}

/**
 * 2つの会話の発言が同じか（役割と本文。`timestamp`等はここでは見ない）。発言数が同じなら1件ずつ厳密に比べる（空文字列と空白だけの発言も別のもの）。
 * 発言数が違うときだけ、空の発言を除いて比べる：以前のパーサーは空の発言を読み飛ばしていたため、そのパーサーで保存先から復元された端末の記録には
 * 空の発言が無い。本文のある発言の内容・順番・役割が1つでも違えば、一致とはしない。
 */
export function conversationTurnsEqual(a: ConversationTurn[], b: ConversationTurn[]): boolean {
  const same = (x: ConversationTurn[], y: ConversationTurn[]) => x.length === y.length && x.every((turn, i) => turn.role === y[i].role && turn.content === y[i].content);
  const withText = (turns: ConversationTurn[]) => turns.filter((turn) => turn.content.trim());
  return same(a, b) || (a.length !== b.length && same(withText(a), withText(b)));
}

/**
 * `sourceToMarkdown`が書き出した形式のみを対象とした復元用パーサー。
 * MemoryObject/Conversation用のパーサーと異なり`T | null`ではなく`Source`を直接返す
 * （Source Markdownは今回Vault走査の対象にしないため、未知の外部ノートを許容する必要が無い）。
 * frontmatterが読めない・`tsumugi: true`が無い・`id`が読めない場合はErrorを投げる。
 */
export function parseSourceMarkdown(markdown: string): Source {
  const parsed = parseFrontmatter(markdown);
  if (!parsed) {
    throw new Error("parseSourceMarkdown: invalid Markdown format (frontmatter not found)");
  }
  const { frontmatter, body } = parsed;

  if (frontmatter.tsumugi !== true) {
    throw new Error("parseSourceMarkdown: not a Tsumugi-managed note (missing tsumugi: true)");
  }
  const id = asString(frontmatter.id);
  if (!id) {
    throw new Error("parseSourceMarkdown: missing required 'id' field");
  }
  const sourceType = asString(frontmatter.sourceType);
  if (!sourceType) {
    throw new Error("parseSourceMarkdown: missing required 'sourceType' field");
  }

  const createdAt = asString(frontmatter.createdAt) ?? "";
  const updatedAt = asString(frontmatter.updatedAt) ?? createdAt;
  const title = asString(frontmatter.title) ?? "";

  return {
    id,
    sourceType,
    title,
    content: extractSourceContent(body, title),
    sourceDetail: parseSourceDetail(frontmatter.sourceDetail),
    attachmentId: asString(frontmatter.attachmentId),
    createdAt,
    updatedAt,
  };
}
