/**
 * 競合の解決の、読むだけの判定と表示の回帰テスト＋解決の実行（保管版の削除を含む）を架空の保存先フォルダと
 * fakeIdbで確かめるテスト。架空データのみ。実ブラウザでの確認はE2E（e2e/vault-conflict-resolution.spec.ts）。
 * 実行：`npm run test:vault-conflict`。
 */
/* eslint-disable @typescript-eslint/no-require-imports */
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import Module from "node:module";

const OUT = path.join(__dirname, "..");
const mod = Module as unknown as { _load: (request: string, parent?: { filename?: string }, isMain?: boolean) => unknown };
const origLoad = mod._load;
mod._load = function (request, parent, isMain) {
  if (request === "idb") return require(path.join(OUT, "lib/fakeIdb.js"));
  return origLoad.call(this, request, parent, isMain);
};

import type { ConsistencyReport } from "./vaultConsistency";
const conflict = require("./vaultConflictResolution") as typeof import("./vaultConflictResolution");
const view = require("./vaultRecoveryUserView") as typeof import("./vaultRecoveryUserView");

test("差分：同じ行は対応付け、どちらか一方だけの行を区別する", () => {
  const diff = conflict.lineDiff("a\nb\nc\nd", "a\nx\nc\nd\ne");
  assert.deepEqual(diff, [
    { kind: "same", text: "a" }, { kind: "device", text: "b" }, { kind: "vault", text: "x" }, { kind: "same", text: "c" }, { kind: "same", text: "d" }, { kind: "vault", text: "e" },
  ]);
  assert.deepEqual(conflict.lineDiff("a", "a"), [{ kind: "same", text: "a" }]);
});

test("差分：とても長い記録でも行を落とさない（対応付けを省くだけ）", () => {
  const a = Array.from({ length: 5000 }, (_, i) => `端末${i}`).join("\n"), b = Array.from({ length: 5000 }, (_, i) => `保存先${i}`).join("\n");
  const diff = conflict.lineDiff(a, b);
  assert.equal(diff.filter((l) => l.kind === "device").length, 5000);
  assert.equal(diff.filter((l) => l.kind === "vault").length, 5000);
});

test("説明：何が変わり、何が通常の記録から無くなるかを行数つきで示す。選ばなかった記録は残さず削除すること、削除できなかったときだけ残ること、バックアップは作るが取り戻す操作は無いことを示す", () => {
  const diff = conflict.lineDiff("共通\n端末だけ", "共通\n保存先だけ1\n保存先だけ2");
  assert.match(conflict.choiceExplanation("adopt-device", { diff }).changes, /保存先のファイルにあるこの記録を、端末の記録で置き換えます/);
  assert.match(conflict.choiceExplanation("adopt-device", { diff }).mayLose, /保存先だけにある2行.*Obsidianで見るファイルからは無くなります/);
  assert.match(conflict.choiceExplanation("adopt-device", { diff }).mayLose, /選ばなかった保存先の記録は残さず、解決が完了した時点で削除します/);
  assert.match(conflict.choiceExplanation("adopt-device", { diff }).mayLose, /削除できなかったときは、そのまま残ります/);
  assert.match(conflict.choiceExplanation("adopt-device", { diff }).mayLose, /バックアップ（ZIP）は作りますが、選ばなかった記録だけを設定画面から取り戻す操作はありません/);
  assert.match(conflict.choiceExplanation("adopt-vault", { diff }).mayLose, /端末だけにある1行.*通常の記録から無くなります/);
  assert.match(conflict.choiceExplanation("adopt-vault", { diff }).mayLose, /選ばなかった端末の記録は残さず、解決が完了した時点で削除します/);
  assert.match(conflict.choiceExplanation("adopt-vault", { diff }).changes, /AIが会話で使う内容/);
  for (const choice of ["adopt-device", "adopt-vault", "resume"] as const) {
    const e = conflict.choiceExplanation(choice, { diff });
    assert.doesNotMatch(`${e.changes} ${e.mayLose}`, /版/, `説明に「版」を含まない (${choice})`);
  }
});

test("選べる記録：内容が異なる記録だけ。ファイルの問題・複数の複製・他の分類は含めない。同じ記録は1回", () => {
  const f = (over: object) => ({ category: "needsChoice", reason: "different-content", recordType: "memory", recordId: "m1", ...over });
  const report = { findings: [f({}), f({}), f({ recordId: "c1", recordType: "conversation" }), f({ reason: "multiple-copies", recordId: "m2" }), f({ category: "repairLater", recordId: "m3" }), f({ recordType: "file", recordId: undefined })] } as unknown as ConsistencyReport;
  assert.deepEqual(view.conflictRefsOf(report), [{ recordType: "memory", recordId: "m1" }, { recordType: "conversation", recordId: "c1" }]);
  assert.deepEqual(view.conflictRefsOf(null), []);
});

test("解決と言うのは、確定した確認でこの記録の問題が無いときだけ", () => {
  const report = (settled: boolean, ids: (string | undefined)[]) => ({ settled, findings: ids.map((recordId) => ({ recordId })) }) as unknown as ConsistencyReport;
  assert.equal(conflict.confirmedResolved(report(true, []), "m1"), true);
  assert.equal(conflict.confirmedResolved(report(true, ["m2"]), "m1"), true);
  assert.equal(conflict.confirmedResolved(report(true, ["m1"]), "m1"), false);
  assert.equal(conflict.confirmedResolved(report(false, []), "m1"), false, "an unsettled check proves nothing");
  assert.equal(conflict.confirmedResolved(report(true, [undefined]), "m1"), false, "a scan that could not read a file did not check this record");
});

test("結果の表示：「両方の記録は残しています」は、実際に残ったときだけ（「保存を再開する」は残さない）", () => {
  const done = (choice: "resume" | "adopt-device", kept: string | null, resolved: boolean, settled = true) => ({ kind: "done", choice, kept, resolved, adopted: null, after: { settled } }) as unknown as Parameters<typeof conflict.conflictOutcomeText>[0];
  assert.doesNotMatch(conflict.conflictOutcomeText(done("resume", null, false)), /残しています/);
  assert.match(conflict.conflictOutcomeText(done("resume", null, false)), /まだ確認が必要/);
  assert.doesNotMatch(conflict.conflictOutcomeText(done("resume", null, true)), /残しています/);
  assert.doesNotMatch(conflict.conflictOutcomeText(done("resume", null, false, false)), /残しています/);
  assert.match(conflict.conflictOutcomeText(done("adopt-device", "kept-id", false)), /両方の記録は残しています/);
  assert.doesNotMatch(conflict.conflictOutcomeText(done("adopt-device", null, false)), /残しています/, "完了時に削除した記録を「残しています」とは言わない");
  assert.doesNotMatch(conflict.conflictOutcomeText(done("adopt-device", "kept-id", false)), /版|保管/);
});

test("内容が異なる記録が残る間は「最新の状態です」と言わない", () => {
  const report = { state: "attention", findings: [], groups: [{ category: "needsChoice", reason: "different-content", recordType: "memory", count: 1 }], repairTargets: [] } as unknown as ConsistencyReport;
  assert.equal(view.recoveryAllowsLatest(view.deriveRecoveryUserView({ kind: "idle" }, report)), false);
});

test("すべての理由に説明の文がある（選択肢を出さないときも、理由を示す）", () => {
  for (const reason of ["device-missing", "tombstoned", "file-unreadable", "registry-unreadable", "stored-elsewhere", "not-separable", "duplicate-in-file", "unparseable", "repair-in-progress"] as const) assert.ok(conflict.BLOCK_REASON_TEXT[reason].length > 0);
  for (const reason of ["would-lose-content", "identity-differs", "active-conversation"] as const) assert.ok(conflict.ADOPT_VAULT_BLOCK_TEXT[reason].length > 0);
});

test("表示：選択肢の名前は平易にし、「今は解決しない」は何も変えないと示す", () => {
  assert.ok(!Object.values(conflict.CHOICE_LABEL).includes("両方保持"));
  assert.equal(conflict.CHOICE_LABEL["adopt-device"], "端末の記録を残す");
  assert.equal(conflict.CHOICE_LABEL["adopt-vault"], "保存先の記録を残す");
  assert.equal(conflict.CHOICE_LABEL["resume"], "保存を再開する");
  assert.equal(conflict.HOLD_LABEL, "今は解決しない");
  assert.match(conflict.HOLD_DONE_TEXT, /今は解決しないことにしました.*何も変更していません/);
  assert.match(conflict.HOLD_NOTE, /何も変更しません.*「最新の状態です」は表示されません/);
});

test("表示の文言：選択の流れに出る文に「版」を含まない", () => {
  const texts: string[] = [
    ...Object.values(conflict.CHOICE_LABEL),
    conflict.HOLD_LABEL, conflict.HOLD_NOTE, conflict.HOLD_DONE_TEXT, conflict.STOPPED_TEXT,
    ...Object.values(conflict.BLOCK_REASON_TEXT),
    ...Object.values(conflict.ADOPT_VAULT_BLOCK_TEXT),
    ...Object.values(conflict.NOT_STARTED_REASON_TEXT),
  ];
  for (const text of texts) assert.doesNotMatch(text, /版/, `「版」を含まない: ${text}`);
});

test("書き出し：保管した両方の版が入る", () => {
  const v = { recordType: "memory", recordId: "m1", createdAt: "2026-11-02T00:00:00.000Z", id: "abc/def", path: "Memories/2026-10-20.md", vaultText: "保存先の架空の文", deviceMarkdown: "端末の架空の文" } as unknown as Parameters<typeof conflict.keptVersionExportText>[0];
  const text = conflict.keptVersionExportText(v);
  assert.match(text, /保存先の架空の文/); assert.match(text, /端末の架空の文/);
  assert.equal(conflict.keptVersionExportName(v), "tsumugi-kept-memory-2026-11-02-abc_def.md");
});

test("再同期：呼び出しは起動時の確立の2か所だけ（手編集を取り込める画面の操作は無い）", () => {
  const fs = require("node:fs") as typeof import("node:fs");
  const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
  const calls = walk(path.join(process.cwd(), "src")).filter((f) => /\.tsx?$/.test(f) && !f.endsWith(".test.ts"))
    .flatMap((f) => fs.readFileSync(f, "utf8").split("\n").filter((l) => /await resyncVaultRegistry\(/.test(l) && !/^\s*(\*|\/\/)/.test(l)).map((l) => `${path.basename(f)}: ${l.trim()}`));
  assert.deepEqual(calls.sort(), [
    "vault.ts: const result = await resyncVaultRegistry(root);",
    "vault.ts: const result = await resyncVaultRegistry(root, { requireEmptyVault: true });",
  ]);
});

const markdown = require("./markdown") as typeof import("./markdown");
import type { MemoryObject } from "./types";

const CT = "2026-10-20T00:00:00.000Z";
const crlfOf = (s: string) => s.replace(/\n/g, "\r\n");
const conflictMemory = (id: string): MemoryObject => ({
  id, date: CT, content: `本文 ${id}`, summary: `要約 ${id}`, types: ["event"], conversationId: "c1", keywords: [],
  links: [], themeIds: [], personIds: [], emotionIds: [], goalIds: [], ideaIds: [], eventIds: [],
  createdAt: CT, updatedAt: CT, metadata: { id: "meta", source: "ai-capture", schemaVersion: "1", createdAt: CT, updatedAt: CT },
}) as unknown as MemoryObject;

test("版の特定：CRLFのday-fileでも対象memberだけを特定し、他のmemberを巻き込まない", () => {
  const m1 = conflictMemory("cm1"), m2 = conflictMemory("cm2");
  const lf = markdown.serializeMemoryDayFile([m1, m2]);
  const crlfText = crlfOf(lf);
  // 先頭member：版はファイル全体ではなく、そのmemberのセグメントだけ（全体を版にすると、
  // 解決の書き込みで他のmemberが消える）。
  const first = conflict.locateVersion("memory", crlfText, "cm1");
  assert.ok(typeof first === "object" && first.kind === "segment", "the first member is located as its own segment");
  if (typeof first === "object" && first.kind === "segment") {
    assert.equal(first.version, markdown.memoryObjectToMarkdown(m1));
    assert.notEqual(first.version, crlfText);
    const replaced = conflict.fileWithVersion(first, "cm1", markdown.memoryObjectToMarkdown({ ...m1, content: "差し替え後の本文", summary: "差し替え後の本文" }));
    assert.ok(replaced, "the replacement content passes the module's own re-read checks");
    const parsed = markdown.parseMemoryDayFile(replaced!);
    assert.deepEqual(parsed.map((m) => m.id), ["cm1", "cm2"], "the other member survives the replacement");
    assert.equal(parsed.find((m) => m.id === "cm2")?.content, m2.content);
  }
  // 末尾member：「不在」と誤認しない。
  const second = conflict.locateVersion("memory", crlfText, "cm2");
  assert.ok(typeof second === "object" && second.kind === "segment" && second.index === 1, "the second member is found, not absent");
  // LFは従来どおり。
  const lfSecond = conflict.locateVersion("memory", lf, "cm2");
  assert.ok(typeof lfSecond === "object" && lfSecond.kind === "segment" && lfSecond.index === 1);
});

// ---------------------------------------------------------------------------
// 解決の実行と保管版の削除（架空の保存先フォルダ＋fakeIdb）
// 固定する約束（オーナー決定 2026-12-05）：
//   - 解決が完了したら、その解決で作った保管版だけが残らない（ファイルにも一覧にも無い）。
//   - 途中で止まった解決の保管版は残る（やり直しに使える）。
//   - 保管版を消せなくても、解決は成功し、結果は「実際に残った」ことと一致する。
//   - 他の（この解決で作っていない）保管版は消えない。
// ---------------------------------------------------------------------------

const db = require("./db") as typeof import("./db");
const backupLib = require("./vaultBackup") as typeof import("./vaultBackup");
const zipLib = require("./zip") as typeof import("./zip");
type ResolveEnv = Parameters<typeof conflict.resolveConflict>[0];

class FakeFileHandle {
  kind = "file" as const;
  constructor(private files: Map<string, Uint8Array>, private path: string) { }
  get name() { return this.path.split("/").at(-1)!; }
  async getFile() {
    const data = this.files.get(this.path);
    if (!data) throw new DOMException(`no such file: ${this.path}`, "NotFoundError");
    const copy = data.slice();
    return { arrayBuffer: async () => copy.buffer as ArrayBuffer };
  }
  async createWritable() {
    let chunks: Uint8Array[] = [];
    const files = this.files, path = this.path;
    return {
      async write(data: unknown) {
        if (typeof data === "string") chunks.push(new TextEncoder().encode(data));
        else if (data instanceof Uint8Array) chunks.push(data.slice());
        else if (data instanceof ArrayBuffer) chunks.push(new Uint8Array(data));
        else throw new Error("unsupported write chunk in the fake file handle");
      },
      async close() {
        const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
        let at = 0; for (const c of chunks) { out.set(c, at); at += c.byteLength; }
        files.set(path, out); chunks = [];
      },
      async abort() { chunks = []; },
    };
  }
}

class FakeDirHandle {
  kind = "directory" as const;
  constructor(private files: Map<string, Uint8Array>, private prefix: string, private failRemove?: (path: string) => boolean) { }
  private child(name: string) { return this.prefix ? `${this.prefix}/${name}` : name; }
  async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<FakeDirHandle> {
    const p = this.child(name);
    if (![...this.files.keys()].some((k) => k.startsWith(p + "/")) && !options?.create) throw new DOMException(`no such directory: ${p}`, "NotFoundError");
    return new FakeDirHandle(this.files, p, this.failRemove);
  }
  async getFileHandle(name: string, options?: { create?: boolean }): Promise<FakeFileHandle> {
    const p = this.child(name);
    if (!this.files.has(p) && !options?.create) throw new DOMException(`no such file: ${p}`, "NotFoundError");
    return new FakeFileHandle(this.files, p);
  }
  async removeEntry(name: string): Promise<void> {
    const p = this.child(name);
    if (this.failRemove?.(p)) throw new Error("simulated remove failure");
    if (!this.files.has(p)) throw new DOMException(`no such file: ${p}`, "NotFoundError");
    this.files.delete(p);
  }
  async *entries(): AsyncIterable<[string, FakeDirHandle | FakeFileHandle]> {
    const seen = new Map<string, boolean>();
    for (const k of this.files.keys()) {
      if (this.prefix && !k.startsWith(this.prefix + "/")) continue;
      const rel = this.prefix ? k.slice(this.prefix.length + 1) : k;
      const head = rel.split("/")[0];
      if (!seen.has(head)) seen.set(head, rel.includes("/"));
    }
    for (const [name, isDir] of seen) yield [name, isDir ? new FakeDirHandle(this.files, this.child(name), this.failRemove) : new FakeFileHandle(this.files, this.child(name))];
  }
}

interface ConflictWorld { files: Map<string, Uint8Array>; root: FakeDirHandle; vaultVersions: MemoryObject[] }
const makeWorld = (failRemove?: (path: string) => boolean): ConflictWorld => {
  const files = new Map<string, Uint8Array>();
  return { files, root: new FakeDirHandle(files, "", failRemove), vaultVersions: [] };
};
const asRoot = (w: ConflictWorld) => w.root as unknown as FileSystemDirectoryHandle;

async function writeBytesTo(root: FakeDirHandle, path: string, bytes: Uint8Array): Promise<void> {
  const parts = path.split("/");
  let dir = root;
  for (const part of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(part, { create: true });
  const w = await (await dir.getFileHandle(parts.at(-1)!, { create: true })).createWritable();
  await w.write(bytes); await w.close();
}
const writeTextTo = (root: FakeDirHandle, path: string, text: string) => writeBytesTo(root, path, new TextEncoder().encode(text));
async function readBytesFrom(root: FakeDirHandle, path: string): Promise<Uint8Array | null> {
  const parts = path.split("/");
  let dir = root;
  try {
    for (const part of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(part);
    return new Uint8Array(await (await (await dir.getFileHandle(parts.at(-1)!)).getFile()).arrayBuffer());
  } catch { return null; }
}

const KD_DAY = "2026-10-20";
const KD_DAY_FILE = `Memories/${KD_DAY}.md`;
const kdRecord = (id: string, content: string, updatedAt: string): MemoryObject => ({
  id, date: `${KD_DAY}T09:15:00.000Z`, types: ["event"], conversationId: "kd-conv", content, summary: `要約 ${id}`, keywords: [],
  links: [], themeIds: [], personIds: [], emotionIds: [], goalIds: [], ideaIds: [], eventIds: [],
  createdAt: `${KD_DAY}T01:00:00.000Z`, updatedAt,
  metadata: { id: `meta-${id}`, source: "ai-capture", schemaVersion: "0.1", createdAt: `${KD_DAY}T01:00:00.000Z`, updatedAt },
} as unknown as MemoryObject);

/** 端末には端末の版、保存先の日ファイルには手で直した版がある競合を用意し、ユーザーが見た状態（snapshot）を返す */
async function seedConflict(world: ConflictWorld, id: string) {
  await db.putMemoryObjectWithOutbox(kdRecord(id, `架空の本文（端末） ${id}`, "2026-10-21T00:00:00.000Z"), "memory", "2026-10-21T00:00:00.000Z");
  world.vaultVersions.push(kdRecord(id, `架空の本文（保存先で手直し） ${id}`, `${KD_DAY}T01:00:00.000Z`));
  await writeTextTo(world.root, KD_DAY_FILE, markdown.serializeMemoryDayFile(world.vaultVersions));
  const view = await conflict.inspectConflict(asRoot(world), { recordType: "memory", recordId: id });
  assert.equal(view.state, "differs", JSON.stringify(view));
  assert.ok(view.snapshot);
  return view;
}

function conflictEnv(world: ConflictWorld, opts: { checkpoint?: ResolveEnv["checkpoint"] } = {}): ResolveEnv {
  let backupCount = 0;
  return {
    root: asRoot(world),
    now: () => "2026-10-22T00:00:00.000Z",
    activeConversationId: null,
    async check() { return { settled: true, findings: [] } as unknown as ConsistencyReport; },
    async createBackup() {
      const device = await db.readBackupDeviceSnapshot();
      const files = [...world.files].map(([path, data]) => ({ path, data }));
      const runId = `conflict-test-${++backupCount}`;
      const { entries, manifest } = await backupLib.buildBackupEntries(device, files, { runId, createdAt: "2026-10-22T00:00:00.000Z", build: "test", backend: "opfs" });
      const bytes = zipLib.createZipBytes(entries);
      const sha256 = await backupLib.sha256Hex(bytes);
      await writeBytesTo(world.root, `${backupLib.BACKUP_DIR}/${runId}.zip`, bytes);
      await writeTextTo(world.root, `${backupLib.BACKUP_DIR}/${runId}.verified.json`, JSON.stringify({ format: manifest.format, runId, zip: `${runId}.zip`, size: bytes.byteLength, sha256, verifiedAt: "2026-10-22T00:00:00.000Z", summary: manifest.summary }));
      return { ok: true as const, runId, path: `${backupLib.BACKUP_DIR}/${runId}.zip`, size: bytes.byteLength, sha256, summary: manifest.summary, zip: bytes };
    },
    async withExclusive(fn) { return { ok: true as const, value: await fn() }; },
    async readVaultFile(p) { return readBytesFrom(world.root, p); },
    async settleSaves() { /* 確認結果は固定で返すため、落ち着かせる対象は無い */ },
    isCancelled: () => false,
    checkpoint: opts.checkpoint,
  };
}

/** after-kept の直後に保存先ファイルを書き換えて、ファイル段階で止まる解決にする */
const breakFileAfterKept = (world: ConflictWorld): ResolveEnv["checkpoint"] => async (stage) => {
  if (stage === "after-kept") await writeTextTo(world.root, KD_DAY_FILE, "架空の割り込み書き換え");
};

test("解決の完了（端末の版を採用）：今回の保管版は残らない。保存先ファイルは端末の版になる", async () => {
  const world = makeWorld();
  const view = await seedConflict(world, "kd-adopt-device");
  const outcome = await conflict.resolveConflict(conflictEnv(world), view.snapshot!, "adopt-device");
  assert.equal(outcome.kind, "done", JSON.stringify(outcome));
  if (outcome.kind !== "done") return;
  assert.equal(outcome.kept, null, "deleted on completion: the outcome does not claim a kept version");
  assert.equal(outcome.resolved, true);
  const list = await conflict.listKeptVersions(asRoot(world));
  assert.equal(list.versions.length, 0); assert.equal(list.unreadable, 0);
  const text = new TextDecoder().decode((await readBytesFrom(world.root, KD_DAY_FILE))!);
  assert.match(text, /架空の本文（端末） kd-adopt-device/);
  assert.doesNotMatch(text, /保存先で手直し/);
});

test("解決の完了（保存先の版を採用）：今回の保管版は残らない。端末の記録は保存先の版になる", async () => {
  const world = makeWorld();
  const view = await seedConflict(world, "kd-adopt-vault");
  const outcome = await conflict.resolveConflict(conflictEnv(world), view.snapshot!, "adopt-vault");
  assert.equal(outcome.kind, "done", JSON.stringify(outcome));
  if (outcome.kind !== "done") return;
  assert.equal(outcome.kept, null);
  assert.equal(outcome.resolved, true);
  const list = await conflict.listKeptVersions(asRoot(world));
  assert.equal(list.versions.length, 0); assert.equal(list.unreadable, 0);
  assert.match((await db.getMemoryObject("kd-adopt-vault"))!.content, /保存先で手直し/);
});

test("中断：適用の途中で止まった解決の保管版は残る（やり直しに使える）", async () => {
  const world = makeWorld();
  const view = await seedConflict(world, "kd-stopped");
  const outcome = await conflict.resolveConflict(conflictEnv(world, { checkpoint: breakFileAfterKept(world) }), view.snapshot!, "adopt-device");
  assert.equal(outcome.kind, "stopped", JSON.stringify(outcome));
  if (outcome.kind !== "stopped") return;
  assert.equal(outcome.stage, "file");
  assert.ok(outcome.kept);
  const list = await conflict.listKeptVersions(asRoot(world));
  assert.equal(list.versions.length, 1);
  assert.equal(list.versions[0].id, outcome.kept);
  assert.match(list.versions[0].vaultText, /保存先で手直し/);
});

test("削除の失敗：保管版を消せなくても解決は成功し、結果は実際に残った保管版を示す", async () => {
  const world = makeWorld((p) => p.startsWith(conflict.KEPT_VERSIONS_DIR));
  const view = await seedConflict(world, "kd-delete-fails");
  const outcome = await conflict.resolveConflict(conflictEnv(world), view.snapshot!, "adopt-device");
  assert.equal(outcome.kind, "done", JSON.stringify(outcome));
  if (outcome.kind !== "done") return;
  assert.ok(outcome.kept, "the kept id is reported because the file actually remains");
  const list = await conflict.listKeptVersions(asRoot(world));
  assert.equal(list.versions.length, 1);
  assert.equal(list.versions[0].id, outcome.kept);
});

test("既存の保管版：別の記録の中断で残った保管版は、今回の解決では消えない", async () => {
  const world = makeWorld();
  const viewB = await seedConflict(world, "kd-other");
  const stopped = await conflict.resolveConflict(conflictEnv(world, { checkpoint: breakFileAfterKept(world) }), viewB.snapshot!, "adopt-device");
  assert.equal(stopped.kind, "stopped", JSON.stringify(stopped));
  if (stopped.kind !== "stopped") return;
  // 日ファイルは元の両版に戻し（割り込みの書き換えはテストの都合）、別の記録の競合を用意して解決しきる
  await writeTextTo(world.root, KD_DAY_FILE, markdown.serializeMemoryDayFile(world.vaultVersions));
  const viewA = await seedConflict(world, "kd-main");
  const outcome = await conflict.resolveConflict(conflictEnv(world), viewA.snapshot!, "adopt-device");
  assert.equal(outcome.kind, "done", JSON.stringify(outcome));
  const list = await conflict.listKeptVersions(asRoot(world));
  assert.equal(list.versions.length, 1, "only the other record's kept version remains");
  assert.equal(list.versions[0].id, stopped.kept);
  assert.equal(list.versions[0].recordId, "kd-other");
});

test("判定：食い違う記録では、両方について「いつ書いたか」の手がかりになる更新日時を返す", async () => {
  const world = makeWorld();
  const view = await seedConflict(world, "kd-dates");
  // 端末側は端末の記録の updatedAt、保存先側はファイルに記録されている updatedAt
  assert.equal(view.deviceUpdatedAt, "2026-10-21T00:00:00.000Z");
  assert.equal(view.vaultUpdatedAt, "2026-10-20T01:00:00.000Z");
});

test("保存を再開する：保管版は作られない（従来どおり）", async () => {
  const world = makeWorld();
  const same = kdRecord("kd-resume", "架空の本文（同じ） kd-resume", "2026-10-21T00:00:00.000Z");
  await db.putMemoryObjectWithOutbox(same, "memory", "2026-10-21T00:00:00.000Z");
  await writeTextTo(world.root, KD_DAY_FILE, markdown.serializeMemoryDayFile([same]));
  const view = await conflict.inspectConflict(asRoot(world), { recordType: "memory", recordId: "kd-resume" });
  assert.equal(view.state, "same", JSON.stringify(view));
  const outcome = await conflict.resolveConflict(conflictEnv(world), view.snapshot!, "resume");
  assert.equal(outcome.kind, "done", JSON.stringify(outcome));
  const list = await conflict.listKeptVersions(asRoot(world));
  assert.equal(list.versions.length, 0); assert.equal(list.unreadable, 0);
});

// ---------------------------------------------------------------------------
// Codexレビュー修正（PR #92）：保存先の版を採用するとき、根拠メタデータ
// （選択レコード・位置情報）も保存先の版のものになる。保存先で消されていれば、
// 端末の古い選択が黙って戻るのではなく、消えた状態が採用される（採用自体が
// 「内容を失う」として拒否されることもない）。
// ---------------------------------------------------------------------------

const EV_SEL_DEVICE = [{ index: 0, sourceChars: 5, fingerprint: "0123456789abcdef", timestamp: "2026-10-20T01:00:00.000Z" }];
// 位置情報のフィンガープリントは quote 自身の SHA-256 先頭16桁（実値）。parse の保持条件が
// フィンガープリントまで照合するため、保存先の版が parse を通るには実値が必要。
const EV_POS_DEVICE = [{ index: 0, start: 0, end: 5, fingerprint: "fdb481ea956fdb65" }]; // "あいうえお"
const EV_SEL_VAULT = [{ index: 1, sourceChars: 7, fingerprint: "fedcba9876543210", timestamp: "2026-10-20T01:00:00.000Z" }];
const EV_POS_VAULT = [{ index: 1, start: 0, end: 7, fingerprint: "473632cc64159f5f" }]; // "かきくけこさし"

async function seedEvidenceConflict(world: ConflictWorld, id: string, vaultFields: Partial<MemoryObject>) {
  const device = {
    ...kdRecord(id, `架空の本文（端末） ${id}`, "2026-10-21T00:00:00.000Z"),
    evidenceQuotes: ["あいうえお"], evidenceSelection: EV_SEL_DEVICE, evidencePositions: EV_POS_DEVICE,
  } as unknown as MemoryObject;
  await db.putMemoryObjectWithOutbox(device, "memory", "2026-10-21T00:00:00.000Z");
  const vault = { ...kdRecord(id, `架空の本文（保存先で手直し） ${id}`, `${KD_DAY}T01:00:00.000Z`), ...vaultFields } as unknown as MemoryObject;
  world.vaultVersions.push(vault);
  await writeTextTo(world.root, KD_DAY_FILE, markdown.serializeMemoryDayFile(world.vaultVersions));
  const view = await conflict.inspectConflict(asRoot(world), { recordType: "memory", recordId: id });
  assert.equal(view.state, "differs", JSON.stringify(view));
  assert.ok(view.snapshot);
  return view;
}

test("保存先の版を採用：根拠メタデータ（選択レコード・位置情報）も保存先の版のものになる", async () => {
  const world = makeWorld();
  const view = await seedEvidenceConflict(world, "kd-evidence-vault", {
    evidenceQuotes: ["かきくけこさし"], evidenceSelection: EV_SEL_VAULT, evidencePositions: EV_POS_VAULT,
  });
  assert.equal(view.adoptVaultBlock, undefined, "根拠メタデータの違いだけで採用が拒否されない");
  assert.ok(view.choices.includes("adopt-vault"));
  const outcome = await conflict.resolveConflict(conflictEnv(world), view.snapshot!, "adopt-vault");
  assert.equal(outcome.kind, "done", JSON.stringify(outcome));
  const record = await db.getMemoryObject("kd-evidence-vault");
  assert.deepEqual(record?.evidenceSelection, EV_SEL_VAULT);
  assert.deepEqual(record?.evidencePositions, EV_POS_VAULT);
});

test("保存先の版を採用：保存先で根拠メタデータが消されていれば、端末の古い選択は戻らず消えた状態が採用される", async () => {
  const world = makeWorld();
  const view = await seedEvidenceConflict(world, "kd-evidence-deleted", {});
  assert.equal(view.adoptVaultBlock, undefined, "保存先での削除は「内容を失う」ではなく採用できる");
  assert.ok(view.choices.includes("adopt-vault"));
  const outcome = await conflict.resolveConflict(conflictEnv(world), view.snapshot!, "adopt-vault");
  assert.equal(outcome.kind, "done", JSON.stringify(outcome));
  const record = await db.getMemoryObject("kd-evidence-deleted");
  assert.equal(record?.evidenceSelection, undefined, "端末の古い選択レコードは復活しない");
  assert.equal(record?.evidencePositions, undefined);
  assert.equal(record?.evidenceQuotes, undefined);
});

test("unit4-1 inspect: tombstoned Source, marker canonical, deleted-overlay body and suspended note Memory offer no choices", async () => {
  const noteSrc = require("./noteSource") as typeof import("./noteSource");
  const world = makeWorld();
  const T0 = "2026-12-15T00:00:00.000Z";
  const note = (id: string, content: string) => ({
    id, sourceType: "note", title: "メモ", content,
    sourceDetail: { format: "note/1", currentMemoryIds: "[]" },
    createdAt: T0, updatedAt: T0,
  }) as never;
  // マーカーcanonical（tombstone無しでも選択肢なし）
  await db.putSourceWithOutbox(noteSrc.makeNoteDeletionMarker(note("u4-cf-marker", "本文"), "2026-12-15T01:00:00.000Z"));
  let view = await conflict.inspectConflict(asRoot(world), { recordType: "source", recordId: "u4-cf-marker" });
  assert.equal(view.state, "blocked");
  assert.deepEqual(view.choices, []);
  // tombstone済みSource（実判定。以前は固定falseだった）
  await db.putSourceWithOutbox(note("u4-cf-tomb", "本文"));
  const cur = (await db.readMemoryRepairSettings([db.TOMBSTONES_KEY]))[db.TOMBSTONES_KEY] ?? null;
  const map = cur ? JSON.parse(cur) : {};
  map["source:u4-cf-tomb"] = { v: 1, kind: "source", id: "u4-cf-tomb", deletedAt: T0, vault: "unverified", cascade: true, sourceType: "note" };
  await db.commitMaintenanceRestore({ memories: [], conversations: [], outbox: [], syncLedger: [], settings: [{ key: db.TOMBSTONES_KEY, expectCurrent: cur, target: JSON.stringify(map) }] });
  view = await conflict.inspectConflict(asRoot(world), { recordType: "source", recordId: "u4-cf-tomb" });
  assert.equal(view.state, "blocked");
  assert.equal(view.blockReason, "tombstoned");
  assert.deepEqual(view.choices, []);
  delete map["source:u4-cf-tomb"];
  const cur2 = (await db.readMemoryRepairSettings([db.TOMBSTONES_KEY]))[db.TOMBSTONES_KEY] ?? null;
  await db.commitMaintenanceRestore({ memories: [], conversations: [], outbox: [], syncLedger: [], settings: [{ key: db.TOMBSTONES_KEY, expectCurrent: cur2, target: JSON.stringify(map) }] });
  // 削除overlay下の本文canonical
  await db.clearNoteInvalidationState();
  await db.putSourceWithOutbox(note("u4-cf-overlay", "本文"));
  await db.recordNoteOverlay("u4-cf-overlay", { kind: "deleted", deletedAt: T0, vaultUpdatedAt: T0 }, T0);
  view = await conflict.inspectConflict(asRoot(world), { recordType: "source", recordId: "u4-cf-overlay" });
  assert.equal(view.state, "blocked");
  assert.equal(view.blockReason, "note-superseded");
  assert.deepEqual(view.choices, []);
  await db.clearNoteInvalidationState();
  // 利用停止メモ由来Memory（Source不在）
  await db.putMemoryObject({
    ...kdRecord("u4-cf-mem", "本文", T0), conversationId: undefined, sourceId: "u4-cf-missing",
    metadata: { id: "meta-u4", source: "ai-capture", schemaVersion: "0.1", createdAt: T0, updatedAt: T0, sourceType: "note", sourceDetail: { sourceId: "u4-cf-missing" } },
  } as never);
  view = await conflict.inspectConflict(asRoot(world), { recordType: "memory", recordId: "u4-cf-mem" });
  assert.equal(view.state, "blocked");
  assert.equal(view.blockReason, "note-superseded");
  assert.deepEqual(view.choices, []);
  assert.ok(conflict.BLOCK_REASON_TEXT["note-superseded"].length > 0);
});

// ---------------------------------------------------------------------------
// Unit 4-4: deletion-marker dedicated conflict route + generation conflicts
// ---------------------------------------------------------------------------
const noteSrc44 = require("./noteSource") as typeof import("./noteSource");
const vault44 = require("./vault") as typeof import("./vault");
const T44 = "2026-12-15T00:00:00.000Z";
const note44 = (id: string, content: string, ids: string[], updatedAt = T44) => ({
  id, sourceType: "note", title: content, content,
  sourceDetail: { format: "note/1", capturedHash: noteSrc44.noteContentHash(content), currentMemoryIds: JSON.stringify(ids) },
  createdAt: T44, updatedAt,
}) as never;
const derived44 = (id: string, sourceId: string) => ({
  ...kdRecord(id, `由来の本文 ${id}`, T44), conversationId: undefined, sourceId,
  metadata: { id: `meta-${id}`, source: "ai-capture", schemaVersion: "0.1", createdAt: T44, updatedAt: T44, sourceType: "note", sourceDetail: { sourceId } },
}) as never;
const sourcePath44 = (id: string) => `Sources/${vault44.fileNameFor(id, T44)}`;
async function seedNoteDeleted(world: ConflictWorld, id: string) {
  await db.clearNoteInvalidationState();
  const body = note44(id, `未同期の本文 ${id}`, [`${id}-mem`]);
  await db.putSourceWithOutbox(body);
  await db.putMemoryObject(derived44(`${id}-mem`, id));
  const marker = noteSrc44.makeNoteDeletionMarker(body as never, "2026-12-15T01:00:00.000Z");
  await writeTextTo(world.root, sourcePath44(id), markdown.sourceToMarkdown(marker));
  const view = await conflict.inspectConflict(asRoot(world), { recordType: "source", recordId: id });
  return { body, marker, view };
}

test("unit4-4 inspect: Vault marker / device body is the dedicated route (3 choices, no diff, no adopt-device)", async () => {
  const world = makeWorld();
  const { view } = await seedNoteDeleted(world, "u44-cf-inspect");
  assert.equal(view.state, "note-deleted", JSON.stringify(view));
  assert.deepEqual(view.choices, [], "normal choices are not offered");
  assert.deepEqual(view.noteDeletedChoices, ["accept-delete", "save-as-new-then-accept", "hold"]);
  assert.equal(conflict.NOTE_DELETED_CHOICE_LABEL["accept-delete"], "削除を受け入れる");
  assert.equal(conflict.NOTE_DELETED_CHOICE_LABEL["save-as-new-then-accept"], "別のメモとして保存してから削除を受け入れる");
  assert.equal(conflict.NOTE_DELETED_CHOICE_LABEL.hold, "今は決めない");
  assert.equal(view.diff, undefined, "no body diff");
  assert.equal(view.deviceText, undefined);
  assert.equal(view.vaultText, undefined);
  assert.ok(view.snapshot);
});

test("unit4-4 accept-delete: marker applied, derived deleted, no kept version and no backup ZIP", async () => {
  const world = makeWorld();
  const { view } = await seedNoteDeleted(world, "u44-cf-accept");
  const outcome = await conflict.resolveNoteDeletedConflict(conflictEnv(world), view.snapshot!, "accept-delete");
  assert.equal(outcome.kind, "note-deleted-done", JSON.stringify(outcome));
  if (outcome.kind !== "note-deleted-done") return;
  assert.equal(outcome.resolved, true);
  assert.equal(outcome.newNoteId, null);
  assert.equal(noteSrc44.isNoteDeletionMarker(await db.getSource("u44-cf-accept")), true);
  assert.equal(await db.getMemoryObject("u44-cf-accept-mem"), undefined, "derived Memory deleted");
  assert.equal((await db.getTombstone("source", "u44-cf-accept"))?.cascade, true);
  const list = await conflict.listKeptVersions(asRoot(world));
  assert.equal(list.versions.length, 0, "no kept version of the deleted body");
  assert.equal([...world.files.keys()].some((p) => p.endsWith(".zip")), false, "no backup ZIP on the dedicated route");
});

test("unit4-4 save-as-new: new Source id, body preserved as a normal note, old Source/Memory not revived", async () => {
  const world = makeWorld();
  const { view } = await seedNoteDeleted(world, "u44-cf-save");
  const outcome = await conflict.resolveNoteDeletedConflict(conflictEnv(world), view.snapshot!, "save-as-new-then-accept");
  assert.equal(outcome.kind, "note-deleted-done", JSON.stringify(outcome));
  if (outcome.kind !== "note-deleted-done") return;
  assert.ok(outcome.newNoteId && outcome.newNoteId !== "u44-cf-save", "new Source id");
  const fresh = await db.getSource(outcome.newNoteId!);
  assert.equal(fresh?.content, "未同期の本文 u44-cf-save");
  assert.equal(noteSrc44.isNoteDeletionMarker(fresh), false);
  assert.equal((await db.getVaultOutboxEntry(`source:${outcome.newNoteId}`))?.status, "pending", "new note is a normal save/Capture target");
  assert.equal(noteSrc44.isNoteDeletionMarker(await db.getSource("u44-cf-save")), true, "original deletion completed after the new save");
  assert.equal(await db.getMemoryObject("u44-cf-save-mem"), undefined, "old derived Memory not revived");
  assert.equal([...world.files.keys()].some((p) => p.endsWith(".zip")), false);
});

test("unit4-4 hold: nothing changes", async () => {
  const world = makeWorld();
  const { view } = await seedNoteDeleted(world, "u44-cf-hold");
  const outcome = await conflict.resolveNoteDeletedConflict(conflictEnv(world), view.snapshot!, "hold");
  assert.equal(outcome.kind, "note-deleted-done");
  assert.equal((await db.getSource("u44-cf-hold"))?.content, "未同期の本文 u44-cf-hold");
  assert.ok(await db.getMemoryObject("u44-cf-hold-mem"));
  assert.equal(await db.getTombstone("source", "u44-cf-hold"), undefined);
});

test("unit4-4 device marker / Vault body (external resurrection): blocked, no choices, guided to 「削除を続ける」", async () => {
  const world = makeWorld();
  await db.clearNoteInvalidationState();
  const body = note44("u44-cf-resurrect", "復活した本文", []);
  await db.putSourceWithOutbox(noteSrc44.makeNoteDeletionMarker(body as never, "2026-12-15T01:00:00.000Z"));
  await writeTextTo(world.root, sourcePath44("u44-cf-resurrect"), markdown.sourceToMarkdown(body as never));
  const view = await conflict.inspectConflict(asRoot(world), { recordType: "source", recordId: "u44-cf-resurrect" });
  assert.equal(view.state, "blocked");
  assert.equal(view.blockReason, "note-marker");
  assert.deepEqual(view.choices, []);
  assert.match(conflict.BLOCK_REASON_TEXT["note-marker"], /削除を続ける/);
  const list = await conflict.listKeptVersions(asRoot(world));
  assert.equal(list.versions.length, 0, "body is not left as a kept version");
});

test("unit4-4 both-body generation conflict adopt-vault: overlay released and old local generation swept", async () => {
  const world = makeWorld();
  await db.clearNoteInvalidationState();
  const id = "u44-cf-gen-vault";
  await db.putSourceWithOutbox(note44(id, "端末の世代", [`${id}-old`]));
  await db.putMemoryObject(derived44(`${id}-old`, id));
  const vaultGen = note44(id, "保存先の世代", [`${id}-new`], "2026-12-15T02:00:00.000Z");
  await writeTextTo(world.root, sourcePath44(id), markdown.sourceToMarkdown(vaultGen as never));
  await db.propagateNoteVaultSource(vaultGen as never);
  assert.equal((await db.readNoteInvalidationSnapshot()).overlay?.entries[id]?.kind, "superseded");
  const view = await conflict.inspectConflict(asRoot(world), { recordType: "source", recordId: id });
  assert.equal(view.state, "differs", JSON.stringify(view));
  const outcome = await conflict.resolveConflict(conflictEnv(world), view.snapshot!, "adopt-vault");
  assert.equal(outcome.kind, "done", JSON.stringify(outcome));
  assert.equal((await db.getSource(id))?.content, "保存先の世代");
  assert.equal((await db.readNoteInvalidationSnapshot()).overlay?.entries[id], undefined, "overlay released");
  assert.equal(await db.getMemoryObject(`${id}-old`), undefined, "old local generation swept after adoption");
});

test("unit4-4 both-body generation conflict adopt-device: overlay released, device generation usable again", async () => {
  const world = makeWorld();
  await db.clearNoteInvalidationState();
  const id = "u44-cf-gen-device";
  await db.putSourceWithOutbox(note44(id, "端末の世代", [`${id}-old`], "2026-12-15T03:00:00.000Z"));
  await db.putMemoryObject(derived44(`${id}-old`, id));
  const vaultGen = note44(id, "保存先の世代", [`${id}-new`], "2026-12-15T02:00:00.000Z");
  await writeTextTo(world.root, sourcePath44(id), markdown.sourceToMarkdown(vaultGen as never));
  await db.recordNoteOverlay(id, {
    kind: "superseded", vaultUpdatedAt: "2026-12-15T02:00:00.000Z",
    currentMemoryIds: [`${id}-new`], capturedHash: noteSrc44.noteContentHash("保存先の世代"),
  });
  const view = await conflict.inspectConflict(asRoot(world), { recordType: "source", recordId: id });
  assert.equal(view.state, "differs", JSON.stringify(view));
  const outcome = await conflict.resolveConflict(conflictEnv(world), view.snapshot!, "adopt-device");
  assert.equal(outcome.kind, "done", JSON.stringify(outcome));
  assert.equal((await db.readNoteInvalidationSnapshot()).overlay?.entries[id], undefined, "overlay released on adopt-device + projection proof");
  assert.ok(await db.getMemoryObject(`${id}-old`), "device generation retained");
  const text = new TextDecoder().decode((await readBytesFrom(world.root, sourcePath44(id)))!);
  assert.match(text, /端末の世代/, "Vault file takes the device version");
});

test("保存先の版を採用：「関連：」セクションの無い旧形式ファイルでも採用できる", async () => {
  // キーワードがあるのに生成セクションが無い旧形式ファイルで本文が手直し
  // されている場合、新形式の直列化でセクションが付く分だけ採用ガードの
  // 比較が落ち、手書き内容が全部残っていても「保存先を採用」が出せなく
  // なっていた（Codex [P2]、PR #151）。
  const world = makeWorld();
  const id = "kd-legacy-adopt-vault";
  const device = { ...kdRecord(id, `架空の本文（端末） ${id}`, "2026-10-21T00:00:00.000Z"), keywords: ["銭湯"] } as MemoryObject;
  await db.putMemoryObjectWithOutbox(device, "memory", "2026-10-21T00:00:00.000Z");
  const vault = { ...kdRecord(id, `架空の本文（保存先で手直し） ${id}`, `${KD_DAY}T01:00:00.000Z`), keywords: ["銭湯"] } as MemoryObject;
  const legacyText = markdown.memoryObjectToMarkdownWithoutRelatedLinks(vault);
  assert.ok(!legacyText.includes("関連："), "前提：旧形式にはセクションが無い");
  await writeTextTo(world.root, KD_DAY_FILE, legacyText);
  const view = await conflict.inspectConflict(asRoot(world), { recordType: "memory", recordId: id });
  assert.equal(view.state, "differs", JSON.stringify(view));
  assert.equal(view.adoptVaultBlock, undefined, "旧形式というだけで採用が拒否されない");
  assert.ok(view.choices.includes("adopt-vault"));
});

test("保存先の版を採用：生成セクションと末尾スペースだけ違う手書きブロックが本文に残る", async () => {
  // キーワード foo に対し、生成セクションと末尾スペースだけ違う手書き
  // ブロック。通常のday-file読みでは本文に残る。競合解決のparseがtrim
  // すると生成物扱いで本文から落ち、「保存先を採用」で手書きブロックが
  // 端末の記録から消えていた（Codex [P2]、PR #164）。
  const world = makeWorld();
  const id = "kd-handwritten-adopt-vault";
  const device = { ...kdRecord(id, `架空の本文（端末） ${id}`, "2026-10-21T00:00:00.000Z"), keywords: ["foo"] } as MemoryObject;
  await db.putMemoryObjectWithOutbox(device, "memory", "2026-10-21T00:00:00.000Z");
  const vault = { ...kdRecord(id, `架空の本文（保存先で手直し） ${id}`, `${KD_DAY}T01:00:00.000Z`), keywords: ["foo"] } as MemoryObject;
  const handwritten = `${markdown.memoryObjectToMarkdownWithoutRelatedLinks(vault)}\n関連：\n- [[foo]]  \n`;
  await writeTextTo(world.root, KD_DAY_FILE, handwritten);
  const view = await conflict.inspectConflict(asRoot(world), { recordType: "memory", recordId: id });
  assert.equal(view.state, "differs", JSON.stringify(view));
  assert.ok(view.choices.includes("adopt-vault"), JSON.stringify(view));
  const outcome = await conflict.resolveConflict(conflictEnv(world), view.snapshot!, "adopt-vault");
  assert.equal(outcome.kind, "done", JSON.stringify(outcome));
  const adopted = await db.getMemoryObject(id);
  assert.match(adopted?.content ?? "", /関連：\n- \[\[foo\]\]$/, "手書きブロックが採用後の本文に残る");
});
