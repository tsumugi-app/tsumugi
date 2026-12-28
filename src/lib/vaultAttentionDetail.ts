/**
 * 保存先警告の1件ごとの特定表示（READ ONLY）。「内容を見る」を開いたときに実体を読み直し、
 * どの記録か（日付と冒頭）を見せる。何も書かない。直す・消すの操作はここには無い（単位3・4）。
 *
 * 冒頭は短い抜粋まで（#152 の600文字上限を踏襲）。削除マーカーの本文は出さない。
 * 端末に記録が無い・保存先にファイルが無い場合は、そのことをそのまま返す（推測で埋めない）。
 */
import { getConversation, getMemoryObject, getSource } from "./db";
import { isNoteDeletionMarker } from "./noteSource";
import type { Conversation, MemoryObject, Source } from "./types";
import { dayFileNameFor, dayFileRegistryKey, fileNameFor, isReflectionSummary, readVaultRegistryShard, vaultRegistryBucketOf } from "./vault";
import type { AttentionDetailRef } from "./vaultRecoveryUserView";
import { decodeVaultText } from "./vaultRewriteSafety";

export const ATTENTION_DETAIL_EXCERPT_LIMIT = 600;

export interface AttentionDetail {
  /** 記録の日付（分かる場合だけ。YYYY-MM-DD） */
  date: string | null;
  /** 端末の記録の冒頭。端末に記録が無い・本文が無い場合は null */
  deviceExcerpt: string | null;
  deviceMissing: boolean;
  /** 保存先のファイルの冒頭。ファイルが無い・読めない場合は null */
  vaultExcerpt: string | null;
  vaultPath: string | null;
  vaultMissing: boolean;
  vaultUnreadable: boolean;
}

const excerpt = (text: string): string | null => {
  const trimmed = text.replace(/\s+/g, " ").trim();
  if (!trimmed) return null;
  return trimmed.length > ATTENTION_DETAIL_EXCERPT_LIMIT ? `${trimmed.slice(0, ATTENTION_DETAIL_EXCERPT_LIMIT)}…` : trimmed;
};

/** 端末の記録から冒頭の抜粋を作る（純粋関数）。削除マーカーは本文を出さない。 */
export function deviceExcerptOf(recordType: string, record: Conversation | MemoryObject | Source): string | null {
  if (recordType === "conversation") {
    const c = record as Conversation;
    const firstUser = c.turns.find((t) => t.role === "user" && t.content.trim());
    return excerpt([c.title ?? "", firstUser?.content ?? ""].filter(Boolean).join(" "));
  }
  if (recordType === "source") {
    const s = record as Source;
    if (isNoteDeletionMarker(s)) return null;
    return excerpt([s.title, s.content].filter(Boolean).join(" "));
  }
  const m = record as MemoryObject;
  return excerpt(m.summary || m.content);
}

/** Markdownファイルの本文の冒頭（frontmatterと見出し行を除く。純粋関数）。
 *  複数の記録を含むday-fileでは、記録の区切りごとにfrontmatterを除く（2件目以降の
 *  管理情報が抜粋に混ざらないように）。 */
export function vaultExcerptOf(markdown: string): string | null {
  const blocks = markdown.replace(/\r\n/g, "\n").split(/\n<!-- tsumugi:entry -->\n/);
  const body = blocks.flatMap((block) => {
    const lines = block.split("\n");
    let i = 0;
    while (i < lines.length && !lines[i].trim()) i++;
    if (lines[i]?.trim() === "---") {
      const end = lines.findIndex((l, idx) => idx > i && l.trim() === "---");
      if (end > i) i = end + 1;
    }
    return lines.slice(i).filter((l) => !/^#{1,6}\s/.test(l.trim()) && l.trim() !== "---");
  });
  return excerpt(body.join(" "));
}

type DeviceRecord = { recordType: string; record: Conversation | MemoryObject | Source } | null;
export type AttentionDetailDeviceReader = (ref: AttentionDetailRef) => Promise<DeviceRecord>;

const readDeviceDefault: AttentionDetailDeviceReader = async (ref) => {
  if (ref.recordId === undefined) return null;
  if (ref.recordType === "conversation") {
    const record = await getConversation(ref.recordId);
    return record ? { recordType: "conversation", record } : null;
  }
  if (ref.recordType === "source") {
    const record = await getSource(ref.recordId);
    return record ? { recordType: "source", record } : null;
  }
  const record = await getMemoryObject(ref.recordId);
  if (!record) return null;
  return { recordType: isReflectionSummary(record) ? "reflection" : "memory", record };
};

const dateOf = (recordType: string, record: Conversation | MemoryObject | Source): string =>
  (recordType === "conversation" ? (record as Conversation).startedAt
    : recordType === "source" ? record.createdAt
    : (record as MemoryObject).date).slice(0, 10);

function defaultPathOf(recordType: string, record: Conversation | MemoryObject | Source): string {
  if (recordType === "conversation") return `Conversations/${fileNameFor(record.id, (record as Conversation).startedAt)}`;
  if (recordType === "source") return `Sources/${fileNameFor(record.id, record.createdAt)}`;
  if (recordType === "reflection") return `Memories/${fileNameFor(record.id, (record as MemoryObject).date)}`;
  return `Memories/${dayFileNameFor((record as MemoryObject).date)}`;
}

async function readVaultFile(root: FileSystemDirectoryHandle, path: string): Promise<string | null | "unreadable"> {
  const parts = path.split("/");
  let dir = root;
  try {
    for (const part of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(part);
    const handle = await dir.getFileHandle(parts[parts.length - 1]);
    return decodeVaultText(new Uint8Array(await (await handle.getFile()).arrayBuffer()));
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    return name === "NotFoundError" || name === "TypeMismatchError" ? null : "unreadable";
  }
}

/**
 * 1件の詳細を読み直す（READ ONLY）。
 * 保存先のファイルの場所は、状態の記録（registry）にあればそれを、無ければ通常の保存が使う既定の場所を見る。
 * ファイル単位の問題（path あり）はそのファイルだけを見る。
 */
export async function inspectAttentionDetail(
  root: FileSystemDirectoryHandle,
  ref: AttentionDetailRef,
  readDevice: AttentionDetailDeviceReader = readDeviceDefault,
): Promise<AttentionDetail> {
  const found = ref.recordType === "file" ? null : await readDevice(ref);
  const date = found ? dateOf(found.recordType, found.record) : ref.date?.slice(0, 10) ?? null;
  const deviceExcerpt = found ? deviceExcerptOf(found.recordType, found.record) : null;

  // 走査で実際に見つかった場所（paths / path）は、端末に記録が無くてもそのまま読む。
  // 無い場合だけ、状態の記録→既定の場所の順に端末記録から場所を決める。
  let candidates: string[] = ref.paths?.length ? [...ref.paths] : ref.path ? [ref.path] : [];
  if (candidates.length === 0 && found) {
    const key = found.recordType === "memory" ? dayFileRegistryKey((found.record as MemoryObject).date.slice(0, 10)) : found.record.id;
    let registryPath: string | null = null;
    try {
      const shard = await readVaultRegistryShard(root, vaultRegistryBucketOf(key));
      registryPath = shard.records[key] ?? null;
    } catch { registryPath = null; }
    candidates = [registryPath ?? defaultPathOf(found.recordType, found.record)];
  }
  let vaultPath: string | null = candidates[0] ?? null;
  let vaultExcerpt: string | null = null;
  let vaultUnreadable = false;
  // ファイルが存在して読めたが表示できる本文が無い（削除マーカー・見出しだけ等）場合と、
  // ファイルが見つからない場合を区別する。抜粋がnullでも、見つかっていればmissingではない。
  let vaultFound = false;
  for (const candidate of candidates) {
    const text = await readVaultFile(root, candidate);
    if (text === null) continue;
    vaultPath = candidate;
    vaultFound = true;
    if (text === "unreadable") vaultUnreadable = true;
    else { vaultExcerpt = vaultExcerptOf(text); vaultUnreadable = false; break; }
  }
  const vaultMissing = !vaultFound;
  return {
    date,
    deviceExcerpt,
    deviceMissing: ref.recordType !== "file" && !found,
    vaultExcerpt,
    vaultPath,
    vaultMissing,
    vaultUnreadable,
  };
}
