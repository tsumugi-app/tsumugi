/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-this-alias */
/** 保存先警告 単位4（vaultAttentionRecord）の単体テスト。架空データのみ。 */
import test from "node:test";
import assert from "node:assert/strict";
import type { MemoryObject } from "./types";
import type { RecoveryLocalSnapshot } from "./vaultRecovery";

const {
  decideAttentionRecordAction, decideAttentionRecordExits, buildAttentionRecordFileCandidates, buildTraceDeletionPlan,
  attentionChildMemoriesText, attentionDeleteErrorClearsInspection,
  attentionDeviceRecordHash, attentionDeleteReviewUnchanged,
} = require("./vaultAttentionRecord") as typeof import("./vaultAttentionRecord");
const { AttentionFileError } = require("./vaultAttentionFile") as typeof import("./vaultAttentionFile");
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

test("対象判定：消せる4形", () => {
  // 段階C：repairLater registry-mismatch / file-shape、ファイル1件
  for (const reason of ["registry-mismatch", "file-shape"] as const) {
    const d = decideAttentionRecordAction(
      { category: "repairLater", reason, recordType: "memory", paths: ["Memories/2026-09-24.md"] }, "attention");
    assert.equal(d.action, "delete-vault-file", reason);
    assert.deepEqual(d.paths, ["Memories/2026-09-24.md"]);
  }
  // multiple-copies：ファイル2件以上（重複パスは数えない）
  const multi = decideAttentionRecordAction(
    { category: "needsChoice", reason: "multiple-copies", recordType: "memory", paths: ["Memories/a.md", "Memories/b.md", "Memories/a.md"] }, "attention");
  assert.equal(multi.action, "delete-vault-file");
  assert.deepEqual(multi.paths, ["Memories/a.md", "Memories/b.md"]);
  // trace-without-file
  assert.equal(decideAttentionRecordAction(
    { category: "unknown", reason: "trace-without-file", recordType: "memory", paths: [] }, "attention").action, "delete-traces");
  // invalid-local：会話・記録・振り返り、メモの資料
  for (const recordType of ["conversation", "memory", "reflection"] as const) {
    assert.equal(decideAttentionRecordAction(
      { category: "unknown", reason: "invalid-local", recordType, paths: ["Memories/2026-09-24.md"] }, "attention").action,
      "delete-device-record", recordType);
  }
  assert.equal(decideAttentionRecordAction(
    { category: "unknown", reason: "invalid-local", recordType: "source" }, "attention", { sourceIsNote: true }).action,
    "delete-device-record");
});

test("対象判定：消せない形は理由つきで action=null", () => {
  const cases: [Parameters<typeof decideAttentionRecordAction>[0], string][] = [
    [{ category: "needsChoice", reason: "multiple-copies", recordType: "memory", paths: ["Memories/2026-09-24.md"] }, "multiple paths1件"],
    [{ category: "needsChoice", reason: "multiple-copies", recordType: "memory", paths: [] }, "multiple paths空"],
    [{ category: "needsChoice", reason: "different-content", recordType: "memory", paths: ["a.md"] }, "different-content"],
    [{ category: "retryable", reason: "read-error", recordType: "memory" }, "retryable"],
    [{ category: "retryable", reason: "save-retrying", recordType: "memory" }, "save-retrying"],
    [{ category: "unknown", reason: "invalid-local", recordType: "source" }, "invalid-local メモでない資料"],
    [{ category: "repairable", reason: "local-only", recordType: "memory" }, "repairable"],
    [{ category: "saving", reason: "save-pending", recordType: "memory" }, "saving"],
  ];
  for (const [finding, label] of cases) {
    const d = decideAttentionRecordAction(finding, "attention");
    assert.equal(d.action, null, label);
    assert.ok(d.notDeletableReason && d.notDeletableReason.length > 0, `${label}：理由がある`);
    assert.deepEqual(d.paths, [], label);
  }
  // 単位5：消す出口は無いが「保存をやめて警告を消す」出口がある形
  for (const finding of [
    { category: "repairLater", reason: "management-unreadable", recordType: "memory" },
    { category: "repairLater", reason: "place-unknown", recordType: "memory" },
    { category: "unknown", reason: "record-file-unreadable", recordType: "memory", paths: ["a.md"] },
    { category: "unknown", reason: "record-file-missing", recordType: "memory" },
    { category: "unknown", reason: "other", recordType: "memory" },
  ] as const) {
    const exits = decideAttentionRecordExits(finding, "attention", { deviceRecordExists: true, entry: { status: "done" } });
    assert.equal(exits.action, null, finding.reason);
    assert.equal(exits.canGiveUpSave, true, finding.reason);
    assert.equal(exits.canRetrySave, false, finding.reason);
  }
  // 警告が消えている・保存途中かもしれない状態
  assert.equal(decideAttentionRecordAction(null, "attention").action, null);
  assert.match(decideAttentionRecordAction(null, "attention").notDeletableReason!, /見つかりませんでした/);
  const trace = { category: "unknown", reason: "trace-without-file", recordType: "memory" } as const;
  for (const state of ["saving", "unsettled"] as const) {
    const d = decideAttentionRecordAction(trace, state);
    assert.equal(d.action, null, state);
    assert.match(d.notDeletableReason!, /保存の途中/);
  }
});

test("候補組み立て：同一内容・同居記録数・端末残存数・冒頭", () => {
  const separator = "\n<!-- tsumugi:entry -->\n\n";
  const pair = memoryObjectToMarkdown(memory("m1")) + separator + memoryObjectToMarkdown(memory("m2"));
  const single = memoryObjectToMarkdown(memory("m1"));
  const candidates = buildAttentionRecordFileCandidates([
    { path: "Memories/a.md", text: pair, size: pair.length, modifiedAt: T },
    { path: "Memories/b.md", text: pair, size: pair.length, modifiedAt: null },
    { path: "Memories/c.md", text: single, size: single.length, modifiedAt: T },
  ], new Set(["m1"]));
  assert.equal(candidates[0].readableRecords, 2);
  assert.equal(candidates[0].recordsOnDevice, 1);
  assert.equal(candidates[0].sameContentAsOther, true, "a と b は全体が同一");
  assert.equal(candidates[1].sameContentAsOther, true);
  assert.equal(candidates[2].sameContentAsOther, false, "c は m1 を含むが全体は違う");
  assert.equal(candidates[2].readableRecords, 1);
  assert.equal(candidates[0].contentHash, hashVaultText(pair));
  assert.ok(candidates[0].excerpt && candidates[0].excerpt.includes("架空"), "冒頭が取れる");
  assert.equal(candidates[1].modifiedAt, null);
});

test("痕跡後始末計画：痕跡が消え、他記録の参照・同居メンバーが残る", () => {
  const day = "2026-09-24";
  const missingPath = `Memories/${day}.md`;
  const existingPath = "Memories/2026-09-25.md";
  const key = dayFileRegistryKey(day);
  const bucket = vaultRegistryBucketOf(key).toString(16).padStart(2, "0");
  const existingText = memoryObjectToMarkdown({ ...memory("m2"), date: "2026-09-25T12:00:00.000Z" });
  const files: Record<string, string> = {
    ...baseMeta,
    ".tsumugi/index.json": JSON.stringify({ m1: missingPath, m2: existingPath }),
    ".tsumugi/registry-index.json": JSON.stringify({
      schemaVersion: 1, builtAtGeneration: "g1",
      records: {
        m1: { path: missingPath, recordType: "memory" },
        [key]: { path: missingPath, recordType: "memory-day" },
        "day:2026-09-25": { path: existingPath, recordType: "memory-day" },
      },
    }),
    [`.tsumugi/registry/${bucket}.json`]: JSON.stringify({
      schemaVersion: 1, bucket: vaultRegistryBucketOf(key),
      records: { m1: missingPath, [key]: missingPath, m2: existingPath },
      files: {
        [missingPath]: { recordType: "memory-day", memberIds: ["m1"], memberHashes: { m1: "x" }, status: "ok" },
        [existingPath]: { recordType: "memory-day", memberIds: ["m1", "m2"], memberHashes: { m1: "x", m2: "y" }, status: "ok" },
        "Memories/gone-other.md": { recordType: "memory-day", memberIds: ["m9"], memberHashes: { m9: "z" }, status: "ok" },
      },
    }),
    ".tsumugi/history/2026-09.json": JSON.stringify({
      version: 2, month: "2026-09",
      days: {
        [day]: { conversations: [], normalMemories: [{ id: "m1", types: ["event"], preview: "架空", createdAt: T }], reflections: [] },
        "2026-09-25": { conversations: [], normalMemories: [{ id: "m2", types: ["event"], preview: "架空", createdAt: T }], reflections: [] },
      },
    }),
    ".tsumugi/history-meta.json": JSON.stringify({ version: 1, updatedAt: T, months: { "2026-09": { memories: 2, conversations: 0 } }, totalMemories: 2, totalConversations: 0 }),
    [existingPath]: existingText,
  };
  const plan = buildTraceDeletionPlan(new Map(Object.entries(files)), "m1", day);
  assert.equal(plan.edits[0].path, ".tsumugi/registry-meta.json", "世代無効化が最初");
  const after = applyEdits(files, plan.edits);

  const registryMeta = JSON.parse(after[".tsumugi/registry-meta.json"]);
  assert.equal(registryMeta.registryGeneration, undefined);
  assert.equal(registryMeta.dirtyOwnerInstanceId, null);

  assert.deepEqual(JSON.parse(after[".tsumugi/index.json"]), { m2: existingPath });
  const registryIndex = JSON.parse(after[".tsumugi/registry-index.json"]);
  assert.deepEqual(Object.keys(registryIndex.records), ["day:2026-09-25"],
    "id行と、指すファイルが無い day 行は消え、ファイルがある day 行は残る");

  const shard = JSON.parse(after[`.tsumugi/registry/${bucket}.json`]);
  assert.deepEqual(shard.records, { m2: existingPath });
  assert.equal(shard.files[missingPath], undefined, "指すファイルが無い行は行ごと消える");
  assert.deepEqual(shard.files[existingPath].memberIds, ["m2"], "同居メンバーは残る");
  assert.deepEqual(shard.files[existingPath].memberHashes, { m2: "y" });
  assert.equal(shard.files[existingPath].status, "ok");
  assert.deepEqual(shard.files["Memories/gone-other.md"].memberIds, ["m9"],
    "この記録に触れない行は、指すファイルが無くても触らない");

  const history = JSON.parse(after[".tsumugi/history/2026-09.json"]);
  assert.deepEqual(history.days[day].normalMemories, []);
  assert.equal(history.days["2026-09-25"].normalMemories[0].id, "m2");
  const historyMeta = JSON.parse(after[".tsumugi/history-meta.json"]);
  assert.deepEqual(historyMeta.months["2026-09"], { memories: 1, conversations: 0 });
  assert.equal(historyMeta.totalMemories, 1);
  assert.equal(after[existingPath], existingText, "本体ファイルは触らない");
});

test("痕跡後始末計画：空になった ok 行は needs-resync、壊れた管理JSONは触らない", () => {
  const existingPath = "Memories/2026-09-25.md";
  const bucket = "0a";
  const files: Record<string, string> = {
    ...baseMeta,
    ".tsumugi/index.json": "{壊れたJSON",
    [`.tsumugi/registry/${bucket}.json`]: JSON.stringify({
      schemaVersion: 1, bucket: 10, records: {},
      files: { [existingPath]: { recordType: "memory-day", memberIds: ["m1"], memberHashes: { m1: "x" }, status: "ok" } },
    }),
    [existingPath]: memoryObjectToMarkdown(memory("m2")),
  };
  const plan = buildTraceDeletionPlan(new Map(Object.entries(files)), "m1", "2026-09-24");
  assert.ok(!plan.edits.some((e) => e.path === ".tsumugi/index.json"), "壊れた管理ファイルは編集しない");
  const shard = JSON.parse(applyEdits(files, plan.edits)[`.tsumugi/registry/${bucket}.json`]);
  assert.deepEqual(shard.files[existingPath].memberIds, []);
  assert.equal(shard.files[existingPath].status, "needs-resync");
});

test("痕跡後始末計画：件数だけの古い history は残存する通常の記録数で作り直す", () => {
  const day = "2026-09-24";
  const files: Record<string, string> = {
    ...baseMeta,
    ".tsumugi/history/2026-09.json": JSON.stringify({
      version: 1, month: "2026-09",
      days: { [day]: { conversationIds: [], reflectionIds: ["r1"], normalMemoryCount: 3, memoryCount: 4 } },
    }),
    ".tsumugi/history-meta.json": JSON.stringify({ version: 1, updatedAt: T, months: { "2026-09": { memories: 4, conversations: 0 } }, totalMemories: 4, totalConversations: 0 }),
    // 同じ日に残る通常の記録1件と、振り返り1件（数えない）
    "Memories/remaining.md": memoryObjectToMarkdown(memory("m2")),
    "Memories/reflection-r1.md": memoryObjectToMarkdown(
      { ...memory("r1"), metadata: { ...meta, source: "system-generated" } } as MemoryObject),
  };
  const plan = buildTraceDeletionPlan(new Map(Object.entries(files)), "m1", day);
  const history = JSON.parse(applyEdits(files, plan.edits)[".tsumugi/history/2026-09.json"]);
  assert.equal(history.days[day].normalMemoryCount, 1);
  assert.equal(history.days[day].memoryCount, 2, "通常1件＋振り返り1件");
  assert.deepEqual(history.days[day].reflectionIds, ["r1"], "振り返りの参照は残す");
});

test("痕跡後始末の適用後：trace が消え local-only（repairable）になる", async () => {
  const day = "2026-09-24";
  const path = `Memories/${day}.md`;
  const key = dayFileRegistryKey(day);
  const bucket = vaultRegistryBucketOf(key).toString(16).padStart(2, "0");
  const files: Record<string, string> = {
    ...baseMeta,
    ".tsumugi/registry-index.json": JSON.stringify({ schemaVersion: 1, builtAtGeneration: "g1", records: { [key]: { path, mtime: 0, size: 1, recordType: "memory-day" } } }),
    ".tsumugi/index.json": JSON.stringify({ m1: path }),
    [`.tsumugi/registry/${bucket}.json`]: JSON.stringify({
      schemaVersion: 1, bucket: vaultRegistryBucketOf(key), records: { [key]: path },
      files: { [path]: { recordType: "memory-day", memberIds: ["m1"], memberHashes: { m1: "x" }, status: "ok", contentHash: "x", size: 1, mtime: 0 } },
    }),
    ".tsumugi/history/2026-09.json": JSON.stringify({
      version: 2, month: "2026-09",
      days: { [day]: { conversations: [], normalMemories: [{ id: "m1", types: ["event"], preview: "架空", createdAt: T }], reflections: [] } },
    }),
    ".tsumugi/history-meta.json": JSON.stringify({ version: 1, updatedAt: T, months: { "2026-09": { memories: 1, conversations: 0 } }, totalMemories: 1, totalConversations: 0 }),
  };
  const snapshot = local([memory("m1")]);
  const beforePlan = await buildVaultRecoveryPlan(new MemVault(files).dir(), snapshot);
  const before = classifyConsistency(
    { plan: beforePlan, ops: [], held: [{ recordType: "memory", recordId: "m1", reason: "unreadable-or-indeterminate" }] }, idle, idle);
  assert.ok(before.findings.some((f) => f.category === "unknown" && f.reason === "trace-without-file"),
    `前提：trace になっているはず ${JSON.stringify(before.groups)}`);

  const plan = buildTraceDeletionPlan(new Map(Object.entries(files)), "m1", day);
  const afterFiles = applyEdits(files, plan.edits);
  const afterPlan = await buildVaultRecoveryPlan(new MemVault(afterFiles).dir(), snapshot);
  assert.equal(afterPlan.records.find((r) => r.recordId === "m1")?.classification, "local-only-safe",
    "端末の記録は「直す」で書き戻せる状態になる");
  const after = classifyConsistency(
    { plan: afterPlan, ops: [{ kind: "create", members: [{ id: "m1", recordType: "memory", updatedAt: T }] }], held: [] }, idle, idle);
  assert.ok(!after.findings.some((f) => f.reason === "trace-without-file"), "trace が消える");
  assert.ok(after.findings.some((f) => f.category === "repairable" && f.reason === "local-only"),
    JSON.stringify(after.groups));
});

test("由来の記録の確認文：実際の削除範囲どおりに言う", () => {
  // invalid-local の会話は withMemories: false で消すため、由来の記録は残る（「一緒に消える」と言わない）
  assert.equal(
    attentionChildMemoriesText({ target: { kind: "conversation", id: "c1", withMemories: false }, childMemories: 3 }),
    "この会話から作られた記録3件は消えずに、端末と保存先に残ります。");
  assert.equal(
    attentionChildMemoriesText({ target: { kind: "conversation", id: "c1", withMemories: false }, childMemories: 0 }),
    null);
  // メモは由来の記録も一緒に消える。件数は保存先だけにある分を含む合計、分からなければ件数を出さない
  assert.equal(
    attentionChildMemoriesText({ target: { kind: "note", id: "n1" }, childMemories: 2, memoryCount: 5 }),
    "由来の記録5件も一緒に消えます。");
  assert.equal(
    attentionChildMemoriesText({ target: { kind: "note", id: "n1" }, childMemories: 2, memoryCount: null }),
    "由来の記録も一緒に消えます。");
  assert.equal(
    attentionChildMemoriesText({ target: { kind: "note", id: "n1" }, childMemories: 0, memoryCount: 0 }),
    null);
  // 記録単体では由来の記録の文は出さない
  assert.equal(
    attentionChildMemoriesText({ target: { kind: "memory", id: "m1" }, childMemories: 0 }),
    null);
});

test("削除拒否後の再確認：確認材料が古くなったら捨て、一時的な拒否では残す", () => {
  // 内容が変わった・警告が変わった等の拒否では古い確認結果を捨て、再確認ボタンを戻す
  for (const code of ["content-changed:Memories/a.md", "record-changed", "changed", "issue-gone",
    "not-inspected", "file-not-selected", "target-missing", "not-deletable", "blocked"]) {
    assert.equal(attentionDeleteErrorClearsInspection(new AttentionFileError(code)), true, code);
  }
  // 保存途中・許可待ちは一時的なので確認結果を残し、そのまま再試行できる
  for (const code of ["save-in-progress", "busy", "locked", "permission-required",
    "detached-write-in-flight", "recovery-pending"]) {
    assert.equal(attentionDeleteErrorClearsInspection(new AttentionFileError(code)), false, code);
  }
  // 分類できない失敗は安全側で捨て、再確認からやり直す
  assert.equal(attentionDeleteErrorClearsInspection(new Error("unknown")), true);
});

test("invalid-local 削除前の再検証：確認した版・確認材料が変わったら一致しない", () => {
  // 端末記録の指紋：同じ記録は同じ、別タブで直ったり更新されたりしたら変わる
  const confirmed = memory("m1");
  assert.equal(attentionDeviceRecordHash(confirmed), attentionDeviceRecordHash({ ...confirmed }));
  assert.notEqual(
    attentionDeviceRecordHash(confirmed),
    attentionDeviceRecordHash({ ...confirmed, content: "直った本文", updatedAt: "2026-09-24T13:00:00.000Z" }),
    "更新された記録は確認した版と一致しない");
  assert.notEqual(attentionDeviceRecordHash(confirmed), attentionDeviceRecordHash(undefined));

  // 確認材料：対象・件数・止める理由・保存先の計画が変わったら古い確認では消さない
  const plan = {
    version: 1, vaultId: "v1", epoch: 1, ids: ["m1"],
    tombstone: { v: 1, kind: "memory", id: "m1", deletedAt: T, vault: "unverified" },
    edits: [{ path: "Memories/2026-09-24.md", before: "前", after: null }],
  } as never;
  const review = {
    target: { kind: "memory", id: "m1" }, linkedMemories: 0, childMemories: 0,
    plan, files: ["Memories/2026-09-24.md"], metadataFiles: 0, blocker: null,
  } as never;
  assert.equal(attentionDeleteReviewUnchanged(review, review), true);
  // 削除時刻だけが違う計画は、実際に変えるものが同じなら変わっていない（samePlan と同じ判定）
  const laterPlan = {
    ...(plan as object),
    tombstone: { v: 1, kind: "memory", id: "m1", deletedAt: "2026-09-24T13:00:00.000Z", vault: "unverified" },
  } as never;
  assert.equal(attentionDeleteReviewUnchanged(review, { ...(review as object), plan: laterPlan } as never), true);
  assert.equal(
    attentionDeleteReviewUnchanged(review, { ...(review as object), childMemories: 1 } as never), false,
    "由来の記録の件数が変わったら再確認");
  assert.equal(
    attentionDeleteReviewUnchanged(review, { ...(review as object), blocker: "止める理由" } as never), false);
  const changedPlan = {
    ...(plan as object),
    edits: [{ path: "Memories/2026-09-24.md", before: "変わった前", after: null }],
  } as never;
  assert.equal(
    attentionDeleteReviewUnchanged(review, { ...(review as object), plan: changedPlan } as never), false,
    "保存先の計画が変わったら再確認");
  assert.equal(
    attentionDeleteReviewUnchanged(review, { ...(review as object), plan: null } as never), false);
  // 再検証で止まったときは、画面側が確認結果を捨てて再確認に戻る（出口が残る）
  assert.equal(attentionDeleteErrorClearsInspection(new AttentionFileError("record-changed")), true);
  assert.equal(attentionDeleteErrorClearsInspection(new AttentionFileError("issue-gone")), true);
});

test("単位5：save-held は理由別出口に着地する（やり直す／選び直し／痕跡整理／詳細な管理）", () => {
  const held = (heldReason: string) => ({ category: "repairLater", reason: "save-held", recordType: "conversation", heldReason } as const);
  const opts = { deviceRecordExists: true, entry: { status: "held" } };
  // 書き込み失敗・読み取れない・確認の食い違い：保存をやり直す＋保存をやめる
  for (const heldReason of ["markdown-write-failed", "registry-unreadable", "markdown-unreadable", "memory-dayfile-not-mergeable"]) {
    const exits = decideAttentionRecordExits(held(heldReason), "attention", opts);
    assert.equal(exits.canRetrySave, true, heldReason);
    assert.equal(exits.canGiveUpSave, true, heldReason);
    assert.equal(exits.reselectVault, false, heldReason);
  }
  // identity mismatch：選び直し案内のみ（やり直し・やめるは出さない）
  const identity = decideAttentionRecordExits(held("vault-identity-mismatch"), "attention", opts);
  assert.equal(identity.reselectVault, true);
  assert.equal(identity.canRetrySave, false);
  assert.equal(identity.canGiveUpSave, false);
  assert.match(identity.notDeletableReason!, /選び直してください/);
  // 端末に記録が無い：痕跡＋保存の記録の整理
  const missing = decideAttentionRecordExits(held("canonical-record-missing"), "attention", { deviceRecordExists: false, entry: { status: "held" } });
  assert.equal(missing.action, "delete-traces");
  assert.equal(missing.orphanEntryCleanup, true);
  assert.equal(missing.canGiveUpSave, false);
  // 削除済み・未知の種類：詳細な管理の案内つきで出口なしを正直に言う
  for (const heldReason of ["source-tombstoned", "unknown-record-type:person"]) {
    const exits = decideAttentionRecordExits(held(heldReason), "attention", opts);
    assert.equal(exits.action, null, heldReason);
    assert.equal(exits.canRetrySave, false, heldReason);
    assert.equal(exits.canGiveUpSave, false, heldReason);
    assert.match(exits.notDeletableReason!, /詳細な管理/, heldReason);
  }
  // 保存の記録が無い・端末に記録が無い場合は、やり直し・やめるを出さない
  const noEntry = decideAttentionRecordExits(held("markdown-write-failed"), "attention", { deviceRecordExists: true, entry: null });
  assert.equal(noEntry.canRetrySave, false);
  assert.equal(noEntry.canGiveUpSave, false);
  assert.ok(noEntry.notDeletableReason);
  const noDevice = decideAttentionRecordExits(held("markdown-write-failed"), "attention", { deviceRecordExists: false, entry: { status: "held" } });
  assert.equal(noDevice.canGiveUpSave, false);
});

test("単位5：retryable 上限移行後は理由のまま消す／やり直す／やめる出口に着地する", () => {
  const opts = { repeated: true, deviceRecordExists: true, entry: { status: "pending" } };
  // save-retrying（生 finding は retryable のまま）：やり直す＋やめる
  const retrying = decideAttentionRecordExits(
    { category: "retryable", reason: "save-retrying", recordType: "memory", heldReason: "memory-dayfile-write-failed" }, "attention", opts);
  assert.equal(retrying.canRetrySave, true);
  assert.equal(retrying.canGiveUpSave, true);
  // read-error でファイル1件：そのファイルを消す（＋やめる）
  const readError = decideAttentionRecordExits(
    { category: "repairLater", reason: "read-error", recordType: "memory", paths: ["Memories/2026-09-24.md"], repeated: true },
    "attention", { deviceRecordExists: true, entry: { status: "done" } });
  assert.equal(readError.action, "delete-vault-file");
  assert.deepEqual(readError.paths, ["Memories/2026-09-24.md"]);
  assert.equal(readError.canGiveUpSave, true);
  // read-error でファイル特定できず：やめる出口
  const readErrorNoPath = decideAttentionRecordExits(
    { category: "repairLater", reason: "read-error", recordType: "memory", paths: [], repeated: true },
    "attention", { deviceRecordExists: true, entry: { status: "done" } });
  assert.equal(readErrorNoPath.action, null);
  assert.equal(readErrorNoPath.canGiveUpSave, true);
  // record-changed：やめる出口
  const changed = decideAttentionRecordExits(
    { category: "repairLater", reason: "record-changed", recordType: "memory", repeated: true },
    "attention", { deviceRecordExists: true, entry: { status: "done" } });
  assert.equal(changed.canGiveUpSave, true);
  // read-during-save：保存中かもしれないため消す出口は出さず、理由を言う
  const duringSave = decideAttentionRecordExits(
    { category: "repairLater", reason: "read-during-save", recordType: "file", repeated: true }, "attention", opts);
  assert.equal(duringSave.action, null);
  assert.equal(duringSave.canGiveUpSave, false);
  assert.match(duringSave.notDeletableReason!, /保存が終わっていない可能性/);
  // 単発 retryable（移行前）は再確認のまま
  const single = decideAttentionRecordExits(
    { category: "retryable", reason: "save-retrying", recordType: "memory" }, "attention",
    { deviceRecordExists: true, entry: { status: "pending" } });
  assert.equal(single.canRetrySave, false);
  assert.match(single.notDeletableReason!, /もう一度確認する/);
});

test("単位5：registry-mismatch でファイル特定できない形にも、やめる出口がある", () => {
  const exits = decideAttentionRecordExits(
    { category: "repairLater", reason: "registry-mismatch", recordType: "memory", paths: [] },
    "attention", { deviceRecordExists: true, entry: { status: "done" } });
  assert.equal(exits.action, null);
  assert.equal(exits.canGiveUpSave, true);
  assert.equal(exits.notDeletableReason, undefined);
});
