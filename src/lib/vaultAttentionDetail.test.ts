/** 保存先警告の1件ごとの特定表示（vaultAttentionDetail）の単体テスト。架空データのみ。 */
import test from "node:test";
import assert from "node:assert/strict";
import type { Conversation, MemoryObject, Source } from "./types";
import { deviceExcerptOf, inspectAttentionDetail, vaultExcerptOf, ATTENTION_DETAIL_EXCERPT_LIMIT } from "./vaultAttentionDetail";
import type { AttentionDetailRef } from "./vaultRecoveryUserView";

const T = "2026-12-20T09:00:00.000Z";
const meta = { id: "meta", source: "ai-capture", schemaVersion: "1", createdAt: T, updatedAt: T };
const memory = (id = "m1"): MemoryObject => ({
  id, date: T, content: "架空の本文です。", summary: "架空の要約です。", types: ["event"], conversationId: "c1",
  keywords: [], links: [], themeIds: [], personIds: [], emotionIds: [], goalIds: [], ideaIds: [], eventIds: [],
  createdAt: T, updatedAt: T, metadata: { ...meta },
} as MemoryObject);

class MemVault {
  constructor(public files: Record<string, string>) {}
  dir(prefix = ""): FileSystemDirectoryHandle {
    const self = this;
    return {
      kind: "directory", name: prefix.split("/").pop() ?? "",
      async getDirectoryHandle(name: string) {
        const path = prefix ? `${prefix}/${name}` : name;
        if (!Object.keys(self.files).some((k) => k.startsWith(path + "/"))) throw new DOMException("nf", "NotFoundError");
        return self.dir(path);
      },
      async getFileHandle(name: string) {
        const path = prefix ? `${prefix}/${name}` : name;
        if (!(path in self.files)) throw new DOMException("nf", "NotFoundError");
        return {
          kind: "file", name,
          async getFile() { return new File([self.files[path]], name, { lastModified: Date.parse(T) }); },
        } as unknown as FileSystemFileHandle;
      },
    } as unknown as FileSystemDirectoryHandle;
  }
}

const ref: AttentionDetailRef = {
  category: "repairLater", reason: "registry-mismatch", recordType: "memory",
  recordId: "m1", heldReason: "ledger-differs", date: T,
};

test("単位2：管理情報の食い違い1件が、日付・端末の冒頭・保存先の冒頭つきで表示できる", async () => {
  const vault = new MemVault({
    "Memories/2026-12-20.md": "---\nid: m1\n---\n\n## Summary\n\n架空の要約です。\n",
  });
  const detail = await inspectAttentionDetail(vault.dir(), ref, async () => ({ recordType: "memory", record: memory() }));
  assert.equal(detail.date, "2026-12-20");
  assert.equal(detail.deviceExcerpt, "架空の要約です。");
  assert.equal(detail.deviceMissing, false);
  assert.equal(detail.vaultExcerpt, "架空の要約です。");
  assert.equal(detail.vaultPath, "Memories/2026-12-20.md");
  assert.equal(detail.vaultMissing, false);
});

test("単位2：端末に記録が無く保存先にもファイルが無い場合は、そのまま返す（推測で埋めない）", async () => {
  const detail = await inspectAttentionDetail(new MemVault({}).dir(), ref, async () => null);
  assert.equal(detail.date, "2026-12-20", "参照の日付は残る");
  assert.equal(detail.deviceMissing, true);
  assert.equal(detail.deviceExcerpt, null);
  assert.equal(detail.vaultMissing, true);
  assert.equal(detail.vaultExcerpt, null);
});

test("単位2：冒頭は上限で切り、frontmatterと見出しは出さない", () => {
  const long = "あ".repeat(ATTENTION_DETAIL_EXCERPT_LIMIT + 100);
  const excerpt = vaultExcerptOf(`---\nid: m1\nsecret: x\n---\n\n# 見出し\n\n${long}\n`);
  assert.ok(excerpt);
  assert.equal(excerpt.length, ATTENTION_DETAIL_EXCERPT_LIMIT + 1);
  assert.doesNotMatch(excerpt, /secret|見出し/);
});

test("単位2：削除マーカーの本文は冒頭に出さない", () => {
  const marker = {
    id: "s1", sourceType: "note", title: "削除済み", content: "",
    sourceDetail: { format: "note/1", deletedAt: T, currentMemoryIds: "[]" }, createdAt: T, updatedAt: T, metadata: { ...meta },
  } as unknown as Source;
  assert.equal(deviceExcerptOf("source", marker), null);
});

test("単位2修正：端末に記録が無くても、走査で見つかった保存先ファイルを読む（multiple-copies）", async () => {
  const vault = new MemVault({
    "Memories/2026-12-20-copy.md": "---\nid: m1\n---\n\n## Summary\n\n保存先にだけある記録です。\n",
  });
  const copiesRef: AttentionDetailRef = {
    category: "needsChoice", reason: "multiple-copies", recordType: "memory",
    recordId: "m1", date: T,
    paths: ["Memories/2026-12-20.md", "Memories/2026-12-20-copy.md"],
  };
  const detail = await inspectAttentionDetail(vault.dir(), copiesRef, async () => null);
  assert.equal(detail.deviceMissing, true);
  assert.equal(detail.vaultMissing, false, "見つかっているコピーを「見つかりません」と言わない");
  assert.equal(detail.vaultExcerpt, "保存先にだけある記録です。");
  assert.equal(detail.vaultPath, "Memories/2026-12-20-copy.md");
});

test("単位2修正2：ファイルはあるが表示できる本文が無い場合、「見つかりません」にしない", async () => {
  const vault = new MemVault({
    // 削除マーカー・見出しだけの記録：frontmatterと見出しのみで本文が無い
    "Sources/2026-12-20-s1.md": "---\nid: s1\ntitle: 削除済み\n---\n\n## Content\n",
  });
  const markerRef: AttentionDetailRef = {
    category: "unknown", reason: "trace-without-file", recordType: "source",
    recordId: "s1", date: T, path: "Sources/2026-12-20-s1.md",
  };
  const detail = await inspectAttentionDetail(vault.dir(), markerRef, async () => null);
  assert.equal(detail.vaultExcerpt, null, "表示できる本文は無い");
  assert.equal(detail.vaultMissing, false, "ファイルは見つかっている");
  assert.equal(detail.vaultUnreadable, false);
  assert.equal(detail.vaultPath, "Sources/2026-12-20-s1.md");
});

test("単位2修正2：候補のファイルがどれも無い場合は「見つかりません」になる", async () => {
  const copiesRef: AttentionDetailRef = {
    category: "needsChoice", reason: "multiple-copies", recordType: "memory",
    recordId: "m1", date: T,
    paths: ["Memories/2026-12-20.md", "Memories/2026-12-20-copy.md"],
  };
  const detail = await inspectAttentionDetail(new MemVault({}).dir(), copiesRef, async () => null);
  assert.equal(detail.vaultMissing, true);
  assert.equal(detail.vaultExcerpt, null);
  assert.equal(detail.vaultUnreadable, false);
});

test("単位2修正：複数記録のday-fileでは2件目以降のfrontmatterも冒頭に出さない", () => {
  const dayFile = [
    "---", "id: m1", "---", "", "## Summary", "", "1件目の本文です。", "",
    "<!-- tsumugi:entry -->", "",
    "---", "id: m2", "secret: x", "---", "", "## Summary", "", "2件目の本文です。", "",
  ].join("\n");
  const excerpt = vaultExcerptOf(dayFile);
  assert.ok(excerpt);
  assert.match(excerpt, /1件目の本文です。/);
  assert.match(excerpt, /2件目の本文です。/);
  assert.doesNotMatch(excerpt, /secret|id: m2/);
});

test("単位4修正3：turnsが欠けた・nullの壊れた会話でも詳細が開ける（削除へ到達できる）", async () => {
  const broken = (turns: unknown) => ({
    id: "c1", title: "壊れた会話", turns, startedAt: T, updatedAt: T,
  }) as unknown as Conversation;
  assert.equal(deviceExcerptOf("conversation", broken(undefined)), "壊れた会話");
  assert.equal(deviceExcerptOf("conversation", broken(null)), "壊れた会話");
  assert.equal(deviceExcerptOf("conversation", broken([null, { role: "user", content: null }, { role: "user", content: "本文です。" }])), "壊れた会話 本文です。");
  const convRef: AttentionDetailRef = {
    category: "unknown", reason: "invalid-local", recordType: "conversation",
    recordId: "c1", date: T,
  };
  const detail = await inspectAttentionDetail(new MemVault({}).dir(), convRef,
    async () => ({ recordType: "conversation", record: broken(null) }));
  assert.equal(detail.date, "2026-12-20");
  assert.equal(detail.deviceExcerpt, "壊れた会話");
  assert.equal(detail.deviceMissing, false);
});

test("単位4修正3：日付・本文が壊れた記録でも例外にならず、推測で埋めない", async () => {
  const brokenMemory = { id: "m1", date: null, summary: null, content: 42 } as unknown as MemoryObject;
  assert.equal(deviceExcerptOf("memory", brokenMemory), null);
  const detail = await inspectAttentionDetail(new MemVault({}).dir(), ref,
    async () => ({ recordType: "memory", record: brokenMemory }));
  assert.equal(detail.date, "2026-12-20", "参照の日付へ落とす");
  assert.equal(detail.deviceExcerpt, null);
  assert.equal(detail.vaultMissing, true, "場所を決められない場合は見つかりませんとして出す");
  assert.equal(detail.vaultPath, null);
});
