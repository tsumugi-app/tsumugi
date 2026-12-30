/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-this-alias */
/** 「要確認」クリア経路（vaultAttentionFile）の単体テスト。架空データのみ。 */
import test from "node:test";
import assert from "node:assert/strict";
import type { MemoryObject } from "./types";
import type { RecoveryLocalSnapshot } from "./vaultRecovery";

const { buildAttentionFileDeletionPlan, ownedRecordIds, attentionFileReasonText, attentionFileIssueIncluded } =
  require("./vaultAttentionFile") as typeof import("./vaultAttentionFile");
const { buildVaultRecoveryPlan } = require("./vaultRecovery") as typeof import("./vaultRecovery");
const { classifyConsistency } = require("./vaultConsistency") as typeof import("./vaultConsistency");
const { memoryObjectToMarkdown } = require("./markdown") as typeof import("./markdown");
const { dayFileRegistryKey, vaultRegistryBucketOf, hashVaultText } = require("./vault") as typeof import("./vault");

const T = "2026-09-24T12:00:00.000Z";
const meta = { id: "meta", source: "ai-capture", schemaVersion: "1", createdAt: T, updatedAt: T };
const memory = (id = "m1"): MemoryObject => ({
  id, date: T, content: "架空の本文", summary: "架空の要約", types: ["event"], conversationId: "c1",
  keywords: [], links: [], themeIds: [], personIds: [], emotionIds: [], goalIds: [], ideaIds: [], eventIds: [],
  createdAt: T, updatedAt: T, metadata: { ...meta },
} as MemoryObject);
const local = (memories: MemoryObject[] = []): RecoveryLocalSnapshot => ({ conversations: [], memories, sources: [], sync: {} });
const idle = { outbox: [], ledger: {} };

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
        return self.file(path);
      },
      async *entries() {
        const children = new Map<string, string>();
        for (const path of Object.keys(self.files)) {
          if (prefix && !path.startsWith(prefix + "/")) continue;
          const rel = prefix ? path.slice(prefix.length + 1) : path;
          children.set(rel.split("/")[0], rel.includes("/") ? "directory" : "file");
        }
        for (const [name, kind] of children) {
          const path = prefix ? `${prefix}/${name}` : name;
          yield [name, kind === "directory" ? self.dir(path) : self.file(path)];
        }
      },
      async removeEntry(name: string) { delete self.files[prefix ? `${prefix}/${name}` : name]; },
    } as unknown as FileSystemDirectoryHandle;
  }
  file(path: string): FileSystemFileHandle {
    const self = this;
    return {
      kind: "file", name: path.split("/").pop(),
      async getFile() { return new File([self.files[path]], path.split("/").pop()!, { lastModified: Date.parse(T) }); },
    } as unknown as FileSystemFileHandle;
  }
}

async function report(files: Record<string, string>, snapshot: RecoveryLocalSnapshot) {
  const plan = await buildVaultRecoveryPlan(new MemVault(files).dir(), snapshot);
  return { plan, report: classifyConsistency({ plan, ops: [], held: [] }, idle, idle) };
}
const applyEdits = (files: Record<string, string>, edits: { path: string; after: string | null }[]) => {
  const next = { ...files };
  for (const e of edits) { if (e.after === null) delete next[e.path]; else next[e.path] = e.after; }
  return next;
};
const baseMeta = {
  ".tsumugi/registry-meta.json": JSON.stringify({ schemaVersion: 1, updatedAt: T, lastFullResyncAt: null, baselineEstablishedAt: "2026-01-01T00:00:00.000Z", registryGeneration: "g1" }),
  ".tsumugi/registry-index.json": JSON.stringify({ schemaVersion: 1, builtAtGeneration: "g1", records: {} }),
  ".tsumugi/index.json": "{}",
  ".tsumugi/history-meta.json": JSON.stringify({ version: 1, updatedAt: T, months: {}, totalMemories: 0, totalConversations: 0 }),
};

test("読めない孤立ファイル：内容確認の材料が取れ、削除→再確認で clean になる", async () => {
  const broken = memoryObjectToMarkdown(memory("orphan-1")).replace("## Summary\n", "## 壊れた見出し\n");
  const files = { ...baseMeta, "Memories/2026-09-24.md": broken };
  const before = await report(files, local());
  assert.equal(before.report.counts.unknown, 1);
  assert.deepEqual(before.plan.issues.map((i) => i.path), ["Memories/2026-09-24.md"]);
  assert.deepEqual(ownedRecordIds(broken), ["orphan-1"]);
  assert.match(attentionFileReasonText("markdown-parse-or-shape-failure"), /形式が壊れて/);

  const plan = buildAttentionFileDeletionPlan(new Map(Object.entries(files)), "Memories/2026-09-24.md");
  assert.deepEqual(plan.exclusiveIds, ["orphan-1"]);
  assert.equal(plan.edits[plan.edits.length - 1].path, "Memories/2026-09-24.md", "対象は最後に消す");
  const after = await report(applyEdits(files, plan.edits), local());
  assert.equal(after.report.state, "clean", JSON.stringify(after.report.groups));
});

test("registry等が参照する読めないファイル：後始末つき削除で別の警告に化けない（負の対照つき）", async () => {
  const day = "2026-09-24";
  const path = `Memories/${day}.md`;
  const broken = memoryObjectToMarkdown(memory("m1")).replace("## Summary\n", "## 壊れた見出し\n");
  const key = dayFileRegistryKey(day);
  const bucket = vaultRegistryBucketOf(key).toString(16).padStart(2, "0");
  const files: Record<string, string> = {
    ...baseMeta,
    ".tsumugi/registry-index.json": JSON.stringify({ schemaVersion: 1, builtAtGeneration: "g1", records: { [key]: { path, mtime: 0, size: broken.length, recordType: "memory-day" } } }),
    ".tsumugi/index.json": JSON.stringify({ m1: path }),
    [`.tsumugi/registry/${bucket}.json`]: JSON.stringify({
      schemaVersion: 1, bucket: vaultRegistryBucketOf(key), records: { [key]: path },
      files: { [path]: { recordType: "memory-day", memberIds: ["m1"], memberHashes: { m1: "x" }, status: "ok", contentHash: hashVaultText(broken), size: broken.length, mtime: 0 } },
    }),
    ".tsumugi/history/2026-09.json": JSON.stringify({
      version: 2, month: "2026-09",
      days: { [day]: { conversations: [], normalMemories: [{ id: "m1", types: ["event"], preview: "架空", createdAt: T }], reflections: [] } },
    }),
    ".tsumugi/history-meta.json": JSON.stringify({ version: 1, updatedAt: T, months: { "2026-09": { memories: 1, conversations: 0 } }, totalMemories: 1, totalConversations: 0 }),
    [path]: broken,
  };
  const before = await report(files, local([memory("m1")]));
  assert.equal(before.report.counts.unknown, 1, JSON.stringify(before.report.groups));

  const plan = buildAttentionFileDeletionPlan(new Map(Object.entries(files)), path);
  const after = await report(applyEdits(files, plan.edits), local([memory("m1")]));
  assert.equal(after.report.counts.unknown, 0, `別の unknown に化けてはいけない: ${JSON.stringify(after.report.groups)}`);
  assert.equal(after.plan.records.find((r) => r.recordId === "m1")?.classification, "local-only-safe",
    "端末の記録は「直す」（local-only）で書き戻せる状態になる");

  // 負の対照：後始末なしでファイルだけ消すと trace-without-file（unknown）に化ける
  const naive = { ...files }; delete naive[path];
  const naiveAfter = await report(naive, local([memory("m1")]));
  const naiveRecord = naiveAfter.plan.records.find((r) => r.recordId === "m1");
  assert.equal(naiveRecord?.classification, "unreadable / indeterminate",
    "後始末を無効化すると、参照だけが残って読めない扱い（trace-without-file）になるはず");
  assert.ok(naiveRecord?.reasons.includes("metadata-trace-without-confirmed-markdown"));
});

test("壊れた管理ファイル（registry断片）：削除で unknown が消え、作り直せる状態になる", async () => {
  const files = { ...baseMeta, ".tsumugi/registry/0a.json": "{壊れたJSON" };
  const before = await report(files, local());
  assert.equal(before.report.counts.unknown, 1, JSON.stringify(before.report.groups));
  const plan = buildAttentionFileDeletionPlan(new Map(Object.entries(files)), ".tsumugi/registry/0a.json");
  const after = await report(applyEdits(files, plan.edits), local());
  assert.equal(after.report.counts.unknown, 0, JSON.stringify(after.report.groups));
});

test("対象以外の記録・ファイルには触れない。vault-identity は消せない", () => {
  const healthy = memoryObjectToMarkdown(memory("keep-1"));
  const broken = memoryObjectToMarkdown(memory("gone-1")).replace("## Summary\n", "## 壊れた見出し\n");
  const files = new Map(Object.entries({ ...baseMeta, "Memories/2026-09-24.md": broken, "Memories/2026-09-25.md": healthy }));
  const plan = buildAttentionFileDeletionPlan(files, "Memories/2026-09-24.md");
  assert.ok(!plan.edits.some((e) => e.path === "Memories/2026-09-25.md"), "健全なファイルは編集しない");
  assert.throws(() => buildAttentionFileDeletionPlan(files, ".tsumugi/vault-identity.json"), /protected-file|target-missing/);
  const withIdentity = new Map(files); withIdentity.set(".tsumugi/vault-identity.json", "{}");
  assert.throws(() => buildAttentionFileDeletionPlan(withIdentity, ".tsumugi/vault-identity.json"), /protected-file/);
});

test("frontmatterが読めないファイルでも、id行と管理情報から後始末の対象を回収する（Codex P2）", async () => {
  const day = "2026-09-24";
  const path = `Memories/${day}.md`;
  // frontmatterが閉じておらず parseFrontmatter が失敗する形。id行だけは残っている
  const broken = "---\nid: m-broken\ntsumugi: true\ndate: 2026-09-24\nsummary: 架空\n本文が壊れている";
  assert.deepEqual(ownedRecordIds(broken), []);
  const key = dayFileRegistryKey(day);
  const bucket = vaultRegistryBucketOf(key).toString(16).padStart(2, "0");
  const files: Record<string, string> = {
    ...baseMeta,
    ".tsumugi/index.json": JSON.stringify({ "m-broken": path }),
    [`.tsumugi/registry/${bucket}.json`]: JSON.stringify({
      schemaVersion: 1, bucket: vaultRegistryBucketOf(key), records: { [key]: path },
      files: { [path]: { recordType: "memory-day", memberIds: ["m-broken"], status: "ok", contentHash: hashVaultText(broken), size: broken.length, mtime: 0 } },
    }),
    ".tsumugi/history/2026-09.json": JSON.stringify({
      version: 2, month: "2026-09",
      days: { [day]: { conversations: [], normalMemories: [{ id: "m-broken", types: ["event"], preview: "架空", createdAt: T }], reflections: [] } },
    }),
    ".tsumugi/history-meta.json": JSON.stringify({ version: 1, updatedAt: T, months: { "2026-09": { memories: 1, conversations: 0 } }, totalMemories: 1, totalConversations: 0 }),
    [path]: broken,
  };
  const plan = buildAttentionFileDeletionPlan(new Map(Object.entries(files)), path);
  assert.deepEqual(plan.exclusiveIds, ["m-broken"]);
  const after = await report(applyEdits(files, plan.edits), local([memory("m-broken")]));
  assert.equal(after.report.counts.unknown, 0, JSON.stringify(after.report.groups));
  assert.equal(after.plan.records.find((r) => r.recordId === "m-broken")?.classification, "local-only-safe");
});

test("他の記録の参照は書き換えない（端末側と食い違って競合に化けない。Codex P2）", () => {
  const broken = memoryObjectToMarkdown(memory("gone-1")).replace("## Summary\n", "## 壊れた見出し\n");
  const conversation = "---\nid: c1\ntsumugi: true\nmemoryObjectIds: [gone-1]\n---\n\n# Conversation\n\n## Transcript\n\n**User:** 架空\n";
  const files = new Map(Object.entries({ ...baseMeta, "Memories/2026-09-24.md": broken, "Conversations/c1.md": conversation }));
  const plan = buildAttentionFileDeletionPlan(files, "Memories/2026-09-24.md");
  assert.ok(!plan.edits.some((e) => e.path === "Conversations/c1.md"), "会話ファイルは編集しない");
});

test("隠しアーカイブのコピーは生きた記録として数えない（Codex P2）", async () => {
  const broken = memoryObjectToMarkdown(memory("m1")).replace("## Summary\n", "## 壊れた見出し\n");
  const archived = memoryObjectToMarkdown(memory("m1"));
  const files: Record<string, string> = {
    ...baseMeta,
    ".tsumugi/history/2026-09.json": JSON.stringify({
      version: 2, month: "2026-09",
      days: { "2026-09-24": { conversations: [], normalMemories: [{ id: "m1", types: ["event"], preview: "架空", createdAt: T }], reflections: [] } },
    }),
    "Memories/2026-09-24.md": broken,
    ".tsumugi-archive/Memories/2026-09-24.md": archived,
  };
  const plan = buildAttentionFileDeletionPlan(new Map(Object.entries(files)), "Memories/2026-09-24.md");
  assert.deepEqual(plan.exclusiveIds, ["m1"], "アーカイブのコピーがあっても後始末の対象になる");
  assert.ok(!plan.edits.some((e) => e.path.startsWith(".tsumugi-archive/")), "アーカイブは書き換えない");
  const after = await report(applyEdits(files, plan.edits), local([memory("m1")]));
  assert.equal(after.report.counts.unknown, 0, JSON.stringify(after.report.groups));
});

test("v1 historyの件数を作り直し、痕跡として残らない（Codex P2）", async () => {
  const broken = memoryObjectToMarkdown(memory("m1")).replace("## Summary\n", "## 壊れた見出し\n");
  const files: Record<string, string> = {
    ...baseMeta,
    ".tsumugi/history/2026-09.json": JSON.stringify({
      version: 1, month: "2026-09",
      days: { "2026-09-24": { conversationIds: [], reflectionIds: [], normalMemoryCount: 1, memoryCount: 1 } },
    }),
    ".tsumugi/history-meta.json": JSON.stringify({ version: 1, updatedAt: T, months: { "2026-09": { memories: 1, conversations: 0 } }, totalMemories: 1, totalConversations: 0 }),
    "Memories/2026-09-24.md": broken,
  };
  const plan = buildAttentionFileDeletionPlan(new Map(Object.entries(files)), "Memories/2026-09-24.md");
  const afterFiles = applyEdits(files, plan.edits);
  const history = JSON.parse(afterFiles[".tsumugi/history/2026-09.json"]);
  assert.equal(history.days["2026-09-24"].normalMemoryCount, 0);
  assert.equal(history.days["2026-09-24"].memoryCount, 0);
  const after = await report(afterFiles, local([memory("m1")]));
  assert.equal(after.report.counts.unknown, 0, JSON.stringify(after.report.groups));
  assert.equal(after.plan.records.find((r) => r.recordId === "m1")?.classification, "local-only-safe");
});

test("v1 history件数：sourceTypeを持つ通常Memoryは数え、振り返りは数えない（Codex P2 3巡目）", () => {
  const broken = memoryObjectToMarkdown(memory("m1")).replace("## Summary\n", "## 壊れた見出し\n");
  // メモ由来の通常Memory（metadata.sourceType = "note"）が別ファイルに残る
  const noteMemory = { ...memory("m-note"), metadata: { ...meta, sourceType: "note" } } as MemoryObject;
  const noteMemory2 = { ...memory("m-note2"), metadata: { ...meta, sourceType: "note" } } as MemoryObject;
  // 振り返り（source: system-generated、sourceTypeなし）も別ファイルに残る
  const reflection = { ...memory("r1"), metadata: { ...meta, source: "system-generated" } } as MemoryObject;
  const files: Record<string, string> = {
    ...baseMeta,
    ".tsumugi/history/2026-09.json": JSON.stringify({
      version: 1, month: "2026-09",
      days: { "2026-09-24": { conversationIds: [], reflectionIds: ["r1"], normalMemoryCount: 3, memoryCount: 4 } },
    }),
    ".tsumugi/history-meta.json": JSON.stringify({ version: 1, updatedAt: T, months: { "2026-09": { memories: 4, conversations: 0 } }, totalMemories: 4, totalConversations: 0 }),
    "Memories/2026-09-24.md": broken,
    "Memories/note-m-note.md": memoryObjectToMarkdown(noteMemory),
    "Memories/note-m-note2.md": memoryObjectToMarkdown(noteMemory2),
    "Memories/reflection-r1.md": memoryObjectToMarkdown(reflection),
  };
  const plan = buildAttentionFileDeletionPlan(new Map(Object.entries(files)), "Memories/2026-09-24.md");
  const afterFiles = applyEdits(files, plan.edits);
  const history = JSON.parse(afterFiles[".tsumugi/history/2026-09.json"]);
  assert.equal(history.days["2026-09-24"].normalMemoryCount, 2,
    "残る通常Memoryはメモ由来の2件（sourceTypeで除外しない・振り返りは数えない）");
  assert.equal(history.days["2026-09-24"].memoryCount, 3, "通常2件＋振り返り1件");
  assert.deepEqual(history.days["2026-09-24"].reflectionIds, ["r1"], "振り返りの参照は残す");
});

test("CRLFのMarkdownでも記録ごとに分けられる（Codex P2 4巡目）", () => {
  const crlf = (text: string) => text.replace(/\n/g, "\r\n");
  const separator = "\n<!-- tsumugi:entry -->\n\n";
  // 残る側：2件入りのCRLFファイル。区切りが効かないと2件目が数えられない
  const remaining = crlf(memoryObjectToMarkdown(memory("m2")) + separator + memoryObjectToMarkdown(memory("m3")));
  assert.deepEqual(ownedRecordIds(remaining), ["m2", "m3"]);
  const broken = memoryObjectToMarkdown(memory("m1")).replace("## Summary\n", "## 壊れた見出し\n");
  const files: Record<string, string> = {
    ...baseMeta,
    ".tsumugi/history/2026-09.json": JSON.stringify({
      version: 1, month: "2026-09",
      days: { "2026-09-24": { conversationIds: [], reflectionIds: [], normalMemoryCount: 3, memoryCount: 3 } },
    }),
    ".tsumugi/history-meta.json": JSON.stringify({ version: 1, updatedAt: T, months: { "2026-09": { memories: 3, conversations: 0 } }, totalMemories: 3, totalConversations: 0 }),
    "Memories/2026-09-24.md": broken,
    "Memories/remaining.md": remaining,
  };
  const plan = buildAttentionFileDeletionPlan(new Map(Object.entries(files)), "Memories/2026-09-24.md");
  const history = JSON.parse(applyEdits(files, plan.edits)[".tsumugi/history/2026-09.json"]);
  assert.equal(history.days["2026-09-24"].normalMemoryCount, 2, "CRLFで残る2件とも数える");
  assert.equal(history.days["2026-09-24"].memoryCount, 2);

  // 対象側：2件入りのCRLFファイルでも、後始末の対象idを両方回収する
  const brokenPair = crlf(
    memoryObjectToMarkdown(memory("m4")).replace("## Summary\n", "## 壊れた見出し\n")
    + separator
    + memoryObjectToMarkdown(memory("m5")).replace("## Summary\n", "## 壊れた見出し\n"),
  );
  const plan2 = buildAttentionFileDeletionPlan(
    new Map(Object.entries({ ...baseMeta, "Memories/2026-09-24.md": brokenPair })),
    "Memories/2026-09-24.md",
  );
  assert.deepEqual(plan2.exclusiveIds, ["m4", "m5"]);
});

test("単位5：read-error ファイルは上限回数連続したときだけ #152 候補に入る", () => {
  const issue = { path: "Memories/x.md", status: "read-error" };
  assert.equal(attentionFileIssueIncluded(issue, {}), false, "単発は入れない");
  assert.equal(attentionFileIssueIncluded(issue, { "file:Memories/x.md": { reason: "read-error", count: 2 } }), false);
  assert.equal(attentionFileIssueIncluded(issue, { "file:Memories/x.md": { reason: "read-error", count: 3 } }), true, "3回連続で入る");
  assert.equal(attentionFileIssueIncluded(issue, { "file:Memories/x.md": { reason: "read-during-save", count: 3 } }), false, "理由が違うものは入れない");
  assert.equal(attentionFileIssueIncluded(issue, { "file:Memories/y.md": { reason: "read-error", count: 3 } }), false, "別のパスは入れない");
  assert.equal(attentionFileIssueIncluded({ path: "Memories/x.md", status: "invalid" }, {}), true, "従来の読めないファイルはそのまま");
  assert.match(attentionFileReasonText(undefined, "read-error"), /何度確認しても、このファイルを読めませんでした/);
});
