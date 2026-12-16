/**
 * Production Bootstrap / Legacy Migration（Phase 3-5）の回帰テスト。
 *
 * 実IndexedDBは使わない（`fakeIdb.ts`をModule._loadで`require("idb")`へ差し替える）。
 * 実Vaultも使わず、in-memoryの疑似FileSystemDirectoryHandle（`FakeVault`）を使う。
 * `collectAllMarkdownFiles`（vault.ts）がディレクトリを再帰的に`entries()`で列挙するため、
 * このFakeVaultは`entries()`を実装する（`vaultRecoveryApply.test.ts`のFakeVaultと同じ形）。
 *
 * 実行方法：`npm run test:save-foundation`。
 */
/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-this-alias */
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import Module from "node:module";

const OUT = path.join(__dirname, "..");
const origResolve = (Module as unknown as { _resolveFilename: (request: string, ...rest: unknown[]) => string })._resolveFilename;
(Module as unknown as { _resolveFilename: (request: string, ...rest: unknown[]) => string })._resolveFilename = function (request: string, ...rest: unknown[]) {
  return origResolve.call(this, request.startsWith("@/") ? path.join(OUT, request.slice(2)) : request, ...rest);
};

const mod = Module as unknown as { _load: (request: string, parent?: { filename?: string }, isMain?: boolean) => unknown };
const origLoad = mod._load;
mod._load = function (request, parent, isMain) {
  if (request === "idb") return require(path.join(OUT, "lib/fakeIdb.js"));
  return origLoad.call(this, request, parent, isMain);
};

const dbMod = require(path.join(OUT, "lib/db.js")) as typeof import("./db");
const vaultMod = require(path.join(OUT, "lib/vault.js")) as typeof import("./vault");
const markdownMod = require(path.join(OUT, "lib/markdown.js")) as typeof import("./markdown");
const migrationMod = require(path.join(OUT, "lib/vaultProductionMigration.js")) as typeof import("./vaultProductionMigration");
const projectionMod = require(path.join(OUT, "lib/vaultProjection.js")) as typeof import("./vaultProjection");
const fakeIdbMod = require(path.join(OUT, "lib/fakeIdb.js")) as {
  __failNextPutOn: (dbName: string, storeName: string) => void;
  __failOnNthPlainPut: (dbName: string, storeName: string, n: number) => void;
};

type Conversation = import("./types").Conversation;
type MemoryObject = import("./types").MemoryObject;
type Source = import("./types").Source;
type VaultIdentityRecord = import("./vaultIdentity").VaultIdentityRecord;

// ---------------------------------------------------------------------------
// in-memory疑似ファイルシステム（`entries()`対応版）
// ---------------------------------------------------------------------------

class FakeFile {
  constructor(public content: string, public mtime: number) {}
}

class FakeVault {
  files = new Map<string, FakeFile>();
  private clock = 1;
  writeCount = 0;
  /** テスト専用：`Conversations/`ディレクトリの`entries()`が最初に呼ばれた瞬間だけ発火する副作用（req H：migration中の新規record追加を模す）。 */
  onConversationsListedOnce: (() => Promise<void>) | null = null;

  root(): FileSystemDirectoryHandle {
    return this.dir("");
  }

  private dir(prefix: string): FileSystemDirectoryHandle {
    const self = this;
    return {
      kind: "directory",
      name: prefix.split("/").pop() ?? "",
      async getDirectoryHandle(name: string, options?: { create?: boolean }) {
        const p = prefix ? `${prefix}/${name}` : name;
        const hasChildren = [...self.files.keys()].some((k) => k.startsWith(`${p}/`));
        if (!hasChildren && !options?.create) throw new DOMException("no such directory", "NotFoundError");
        return self.dir(p);
      },
      async getFileHandle(name: string, options?: { create?: boolean }) {
        const p = prefix ? `${prefix}/${name}` : name;
        if (!self.files.has(p) && !options?.create) throw new DOMException("no such file", "NotFoundError");
        return self.file(p);
      },
      async *entries() {
        if (prefix === "Conversations" && self.onConversationsListedOnce) {
          const fn = self.onConversationsListedOnce;
          self.onConversationsListedOnce = null;
          await fn();
        }
        const children = new Map<string, "directory" | "file">();
        for (const p of self.files.keys()) {
          if (prefix && !p.startsWith(`${prefix}/`)) continue;
          if (!prefix && p.includes("/")) continue;
          const rel = prefix ? p.slice(prefix.length + 1) : p;
          const first = rel.split("/")[0];
          children.set(first, rel.includes("/") ? "directory" : "file");
        }
        for (const [name, kind] of children) {
          const childPath = prefix ? `${prefix}/${name}` : name;
          yield [name, kind === "directory" ? self.dir(childPath) : self.file(childPath)] as [string, FileSystemHandle];
        }
      },
    } as unknown as FileSystemDirectoryHandle;
  }

  private file(p: string): FileSystemFileHandle {
    const self = this;
    return {
      kind: "file",
      name: p.split("/").pop(),
      async getFile() {
        const f = self.files.get(p);
        if (!f) throw new DOMException("no such file", "NotFoundError");
        return { size: f.content.length, lastModified: f.mtime, async text() { return f.content; } } as unknown as File;
      },
      async createWritable() {
        let pending = "";
        return {
          async write(c: string) { pending = c; },
          async close() {
            self.writeCount += 1;
            self.clock += 1;
            self.files.set(p, new FakeFile(pending, self.clock));
          },
        };
      },
    } as unknown as FileSystemFileHandle;
  }

  put(pathStr: string, content: string) {
    this.clock += 1;
    this.files.set(pathStr, new FakeFile(content, this.clock));
  }
  get(pathStr: string): string | undefined {
    return this.files.get(pathStr)?.content;
  }
}

// ---------------------------------------------------------------------------
// fixture
// ---------------------------------------------------------------------------

const T = "2026-05-01T09:00:00.000Z";
const meta = { id: "meta", source: "ai-capture" as const, schemaVersion: "0.1", createdAt: T, updatedAt: T };
function conversation(id: string, overrides: Partial<Conversation> = {}): Conversation {
  return {
    id, persona: "companion", status: "active", startedAt: T, endedAt: T, createdAt: T, updatedAt: T,
    turns: [{ role: "user", content: "ユーザー発言", timestamp: T }], memoryObjectIds: [],
    metadata: { ...meta }, ...overrides,
  } as Conversation;
}

function makeEnv(vault: FakeVault): import("./vaultProductionMigration").ProductionMigrationEnv {
  return { root: vault.root(), now: () => T };
}

async function seedIdbConversation(c: Conversation) {
  await dbMod.putConversation(c);
}

// Phase 3-6：Memory拡張のfixture。
// `sourceType`を明示しておく（"chat"＝`inferSourceType("ai-capture")`と同じ値）。
// 明示しないと、Markdown化→parse往復で`parseMemoryObjectMarkdown`が
// `inferSourceType`によって`sourceType`を補完してしまい、canonical（元のオブジェクト、
// sourceType未設定）とonDisk（parse後、sourceType="chat"が補完済み）の再シリアライズ
// テキストが完全一致しなくなる（回帰：意図しない`unreadable`/`conflict`誤判定）。
const memMeta = { id: "meta", source: "ai-capture" as const, sourceType: "chat" as const, schemaVersion: "0.1", createdAt: T, updatedAt: T };
function memory(id: string, day: string, overrides: Partial<MemoryObject> = {}): MemoryObject {
  const iso = `${day}T09:00:00.000Z`;
  return {
    id, date: iso, content: `内容-${id}`, summary: `要約-${id}`, types: ["event"] as MemoryObject["types"], conversationId: "c1",
    keywords: [], links: [], themeIds: [], personIds: [], emotionIds: [], goalIds: [], ideaIds: [], eventIds: [],
    createdAt: iso, updatedAt: iso, metadata: { ...memMeta },
    ...overrides,
  } as MemoryObject;
}
async function seedIdbMemory(m: MemoryObject) {
  await dbMod.putMemoryObject(m);
}
const memoryDayPath = (day: string) => `Memories/${vaultMod.dayFileNameFor(day)}`;

// Phase 3-7：Reflection／Sourceのfixture。
const reflectionMeta = { id: "meta", source: "system-generated" as const, sourceType: "system" as const, schemaVersion: "0.1", createdAt: T, updatedAt: T };
function reflection(id: string, day: string, overrides: Partial<MemoryObject> = {}): MemoryObject {
  const iso = `${day}T09:00:00.000Z`;
  return {
    id, date: iso, content: `内容-${id}`, summary: `要約-${id}`, types: ["insight"] as MemoryObject["types"],
    keywords: [], links: [], themeIds: [], personIds: [], emotionIds: [], goalIds: [], ideaIds: [], eventIds: [],
    createdAt: iso, updatedAt: iso, metadata: { ...reflectionMeta },
    ...overrides,
  } as MemoryObject;
}
async function seedIdbReflection(r: MemoryObject) {
  await dbMod.putMemoryObject(r);
}
const reflectionPath = (r: MemoryObject) => `Memories/${vaultMod.fileNameFor(r.id, r.date)}`;

function source(id: string, overrides: Partial<Source> = {}): Source {
  return { id, sourceType: "note" as Source["sourceType"], title: `タイトル-${id}`, content: `内容-${id}`, createdAt: T, updatedAt: T, ...overrides } as Source;
}
async function seedIdbSource(s: Source) {
  await dbMod.saveSource(s);
}
const sourcePath = (s: Source) => `Sources/${vaultMod.fileNameFor(s.id, s.createdAt)}`;

async function clearAllIndexedDbState() {
  // 各テストがまっさらな状態から始められるよう、conversations/vaultOutbox/settings
  // （migration state）を明示的にクリアする（db.ts接続はテストファイル全体で共有される）。
  for (const c of await dbMod.getAllConversations()) {
    // 直接deleteするAPIが無いため、テストでは新しいidを使うことで衝突を避ける方針にする
    // （下のtestは全て固有prefixのidを使う）。
    void c;
  }
}
void clearAllIndexedDbState;

// ===========================================================================
// A〜E：migration自体の中断・再開（migrationJournalのphaseごとに1回だけ失敗させる）
// ===========================================================================

test("Migration A: inventory直後（classify phaseの記録前）にkillしても、restartで完全にresumeしてdoneになる", async () => {
  const vault = new FakeVault();
  await dbMod.clearMemoryData();
  const c = conversation("mig-a-1");
  await seedIdbConversation(c);
  fakeIdbMod.__failOnNthPlainPut("tsumugi", "settings", 2); // 1回目=inventory persist成功、2回目=classify persistで失敗
  await assert.rejects(migrationMod.runProductionBootstrapMigration(makeEnv(vault)));
  const stateAfterFailure = await migrationMod.readProductionMigrationState();
  assert.equal(stateAfterFailure!.phase, "inventory");
  const result = await migrationMod.runProductionBootstrapMigration(makeEnv(vault));
  assert.equal(result.phase, "done");
  assert.equal(result.summary.idbOnly, 1);
  const outbox = await dbMod.getVaultOutboxEntry(`conversation:${c.id}`);
  assert.ok(outbox);
});

test("Migration B: classify完了直後（enqueue phaseの記録前）にkillしても、restartでdoneになる", async () => {
  const vault = new FakeVault();
  await dbMod.clearMemoryData();
  const c = conversation("mig-b-1");
  await seedIdbConversation(c);
  fakeIdbMod.__failOnNthPlainPut("tsumugi", "settings", 3); // 3回目=enqueue-safe-records persistで失敗
  await assert.rejects(migrationMod.runProductionBootstrapMigration(makeEnv(vault)));
  const result = await migrationMod.runProductionBootstrapMigration(makeEnv(vault));
  assert.equal(result.phase, "done");
  assert.ok(await dbMod.getVaultOutboxEntry(`conversation:${c.id}`));
});

test("Migration C: enqueue途中（一部recordのoutbox登録）でkillしても、restartで残りが完了しdoneになる", async () => {
  const vault = new FakeVault();
  await dbMod.clearMemoryData();
  const c1 = conversation("mig-c-1");
  const c2 = conversation("mig-c-2");
  await seedIdbConversation(c1);
  await seedIdbConversation(c2);
  fakeIdbMod.__failNextPutOn("tsumugi", "vaultOutbox"); // どちらか1件のoutbox transactionを失敗させる
  await assert.rejects(migrationMod.runProductionBootstrapMigration(makeEnv(vault)));
  const result = await migrationMod.runProductionBootstrapMigration(makeEnv(vault));
  assert.equal(result.phase, "done");
  assert.ok(await dbMod.getVaultOutboxEntry(`conversation:${c1.id}`));
  assert.ok(await dbMod.getVaultOutboxEntry(`conversation:${c2.id}`));
});

test("Migration D: enqueue完了・verify phase記録前にkillしても、restartでdoneになる", async () => {
  const vault = new FakeVault();
  await dbMod.clearMemoryData();
  const c = conversation("mig-d-1");
  await seedIdbConversation(c);
  fakeIdbMod.__failOnNthPlainPut("tsumugi", "settings", 4); // 4回目=verify persistで失敗
  await assert.rejects(migrationMod.runProductionBootstrapMigration(makeEnv(vault)));
  const outboxBeforeRetry = await dbMod.getVaultOutboxEntry(`conversation:${c.id}`);
  assert.ok(outboxBeforeRetry, "enqueue自体は既に完了している");
  const result = await migrationMod.runProductionBootstrapMigration(makeEnv(vault));
  assert.equal(result.phase, "done");
});

test("Migration E: migrationJournalをdoneとして記録する直前にkillしても、restartでdoneになる", async () => {
  const vault = new FakeVault();
  await dbMod.clearMemoryData();
  const c = conversation("mig-e-1");
  await seedIdbConversation(c);
  fakeIdbMod.__failOnNthPlainPut("tsumugi", "settings", 5); // 5回目=done persistで失敗
  await assert.rejects(migrationMod.runProductionBootstrapMigration(makeEnv(vault)));
  const stateAfterFailure = await migrationMod.readProductionMigrationState();
  assert.equal(stateAfterFailure!.phase, "verify", "verifyまでは記録済み、doneだけが未確定");
  const result = await migrationMod.runProductionBootstrapMigration(makeEnv(vault));
  assert.equal(result.phase, "done");
});

// ===========================================================================
// G：2回実行してもduplicateを作らない
// ===========================================================================

test("Migration G: migrationを2回実行しても、outboxがduplicateしない", async () => {
  const vault = new FakeVault();
  await dbMod.clearMemoryData();
  const c = conversation("mig-g-1");
  await seedIdbConversation(c);
  const first = await migrationMod.runProductionBootstrapMigration(makeEnv(vault));
  const firstOutbox = await dbMod.getVaultOutboxEntry(`conversation:${c.id}`);
  const second = await migrationMod.runProductionBootstrapMigration(makeEnv(vault));
  const secondOutbox = await dbMod.getVaultOutboxEntry(`conversation:${c.id}`);
  assert.equal(first.summary.idbOnly, 1);
  assert.equal(second.summary.idbOnly, 1);
  assert.deepEqual(secondOutbox, { ...firstOutbox, updatedAt: secondOutbox!.updatedAt }, "同一recordのoutbox entryは1件のまま、進捗も巻き戻らない（updatedAtのみ更新される）");
});

// ===========================================================================
// H：migration中に新しいcanonical recordが追加される（req 11のrescanを直接検証）
// ===========================================================================

test("Migration H: migration実行中に新しいConversationが追加されても、同じ呼び出し内のrescanで拾われる", async () => {
  const vault = new FakeVault();
  await dbMod.clearMemoryData();
  const existing = conversation("mig-h-existing");
  await seedIdbConversation(existing);
  const path = `Conversations/${vaultMod.fileNameFor(existing.id, existing.startedAt)}`;
  vault.put(path, markdownMod.conversationToMarkdown(existing));

  const addedDuringMigration = conversation("mig-h-new");
  vault.onConversationsListedOnce = async () => {
    await seedIdbConversation(addedDuringMigration);
  };

  const result = await migrationMod.runProductionBootstrapMigration(makeEnv(vault));
  assert.equal(result.phase, "done");
  assert.ok(await dbMod.getVaultOutboxEntry(`conversation:${addedDuringMigration.id}`), "migration中に増えたrecordも、rescanで取りこぼされずoutbox化される");
});

// ===========================================================================
// I/J：既存outboxとの統合（req 12）
// ===========================================================================

test("Migration I: 既にpendingなoutbox entryがある場合、migrationはそれを壊さない", async () => {
  const vault = new FakeVault();
  await dbMod.clearMemoryData();
  const c = conversation("mig-i-1");
  await seedIdbConversation(c);
  const existingEntry = await dbMod.putConversationWithOutbox(c);
  await dbMod.putVaultOutboxEntry({ ...existingEntry, steps: { ...existingEntry.steps, markdown: "done" } });
  const result = await migrationMod.runProductionBootstrapMigration(makeEnv(vault));
  assert.equal(result.phase, "done");
  const after = await dbMod.getVaultOutboxEntry(`conversation:${c.id}`);
  assert.equal(after!.steps.markdown, "done", "既存の進捗は維持される（無条件初期化しない）");
});

test("Migration J: 既にheldなoutbox entryがある場合、migrationは勝手にpendingへ戻さない", async () => {
  const vault = new FakeVault();
  await dbMod.clearMemoryData();
  const c = conversation("mig-j-1");
  await seedIdbConversation(c);
  const existingEntry = await dbMod.putConversationWithOutbox(c);
  await dbMod.putVaultOutboxEntry({ ...existingEntry, status: "held", heldReason: "previously-detected-conflict" });
  const result = await migrationMod.runProductionBootstrapMigration(makeEnv(vault));
  assert.equal(result.phase, "done");
  const after = await dbMod.getVaultOutboxEntry(`conversation:${c.id}`);
  assert.equal(after!.status, "held", "held状態を勝手にpendingへ戻さない");
  assert.equal(after!.heldReason, "previously-detected-conflict");
});

// ===========================================================================
// K/L：conflict・Vault-onlyとsafe recordの混在
// ===========================================================================

test("Migration K: conflictなrecordと安全なrecordが混在しても、安全な方はoutbox化され、conflictはそのまま保留される", async () => {
  const vault = new FakeVault();
  await dbMod.clearMemoryData();
  const safe = conversation("mig-k-safe");
  const conflicted = conversation("mig-k-conflict");
  await seedIdbConversation(safe);
  await seedIdbConversation(conflicted);
  const conflictPath = `Conversations/${vaultMod.fileNameFor(conflicted.id, conflicted.startedAt)}`;
  vault.put(conflictPath, markdownMod.conversationToMarkdown({ ...conflicted, turns: [{ role: "user", content: "食い違う内容", timestamp: T }] }));

  const result = await migrationMod.runProductionBootstrapMigration(makeEnv(vault));
  assert.equal(result.phase, "done");
  assert.deepEqual(result.conflictRecordIds, [conflicted.id]);
  assert.ok(await dbMod.getVaultOutboxEntry(`conversation:${safe.id}`), "safe recordのmigrationは、conflict recordの存在に妨げられない");
  assert.equal(await dbMod.getVaultOutboxEntry(`conversation:${conflicted.id}`), undefined, "conflict recordのoutboxは作らない");
  assert.equal(vault.get(conflictPath)?.includes("食い違う内容"), true, "Vault側のconflictしたMarkdownは変更されない");
});

test("Migration L: Vault-onlyな記録と安全なrecordが混在しても、safe recordのmigrationは通り、Vault-onlyは保全・報告される", async () => {
  const vault = new FakeVault();
  await dbMod.clearMemoryData();
  const safe = conversation("mig-l-safe");
  await seedIdbConversation(safe);
  const vaultOnlyPath = "Conversations/vault-only-record.md";
  const vaultOnlyContent = markdownMod.conversationToMarkdown(conversation("mig-l-vault-only-id"));
  vault.put(vaultOnlyPath, vaultOnlyContent);

  const result = await migrationMod.runProductionBootstrapMigration(makeEnv(vault));
  assert.equal(result.phase, "done");
  assert.deepEqual(result.vaultOnlyPaths, [vaultOnlyPath]);
  assert.ok(await dbMod.getVaultOutboxEntry(`conversation:${safe.id}`));
  assert.equal(vault.get(vaultOnlyPath), vaultOnlyContent, "Vault-onlyの内容はそのまま");
});

// ===========================================================================
// M/N：baseline・derived metadata欠落
// ===========================================================================

test("Migration M: registry-meta.json（baseline）が一切無くてもmigrationは正常に完了する", async () => {
  const vault = new FakeVault();
  await dbMod.clearMemoryData();
  const c = conversation("mig-m-1");
  await seedIdbConversation(c);
  assert.equal(vault.get(".tsumugi/registry-meta.json"), undefined);
  const result = await migrationMod.runProductionBootstrapMigration(makeEnv(vault));
  assert.equal(result.phase, "done");
  assert.ok(await dbMod.getVaultOutboxEntry(`conversation:${c.id}`));
});

test("Migration N: MarkdownはcanonicalとOKだがRegistry/History/indexが無い場合も、classifyはboth-sameとしてoutbox化される（repairはProjection Engineへ）", async () => {
  const vault = new FakeVault();
  await dbMod.clearMemoryData();
  const c = conversation("mig-n-1");
  await seedIdbConversation(c);
  const p = `Conversations/${vaultMod.fileNameFor(c.id, c.startedAt)}`;
  vault.put(p, markdownMod.conversationToMarkdown(c));
  const result = await migrationMod.runProductionBootstrapMigration(makeEnv(vault));
  assert.equal(result.phase, "done");
  assert.equal(result.summary.bothSame, 1);
  assert.ok(await dbMod.getVaultOutboxEntry(`conversation:${c.id}`), "Registry/History欠落だけでoutbox化を諦めない");
});

// ===========================================================================
// O：今回のiPhone事故のend-to-end fixture（永久regression test）
// ===========================================================================

test("Migration O（今回のiPhone事故のend-to-endの永久回帰テスト）: migration → Projection reconcileで、A/B/Cすべてが安全に収束する", async () => {
  const vault = new FakeVault();
  await dbMod.clearMemoryData();

  // A：Vaultと完全一致。
  const a = conversation("mig-o-a");
  const aPath = `Conversations/${vaultMod.fileNameFor(a.id, a.startedAt)}`;
  vault.put(aPath, markdownMod.conversationToMarkdown(a));
  const aDay = a.startedAt.slice(0, 10);
  vault.put(`.tsumugi/registry/${vaultMod.vaultRegistryBucketOf(a.id).toString(16).padStart(2, "0")}.json`, JSON.stringify({
    schemaVersion: 1, bucket: vaultMod.vaultRegistryBucketOf(a.id), records: { [a.id]: aPath },
    files: { [aPath]: { recordType: "conversation", mtime: vault.get(aPath) ? 1 : 1, size: markdownMod.conversationToMarkdown(a).length, contentHash: vaultMod.hashVaultText(markdownMod.conversationToMarkdown(a)), memberIds: [a.id], status: "ok" } },
  }));
  vault.put(".tsumugi/index.json", JSON.stringify({ [a.id]: aPath }));

  // B：IDB-only（VaultにMarkdownが無い）。
  const b = conversation("mig-o-b");

  // C：Vaultは旧version（User A + Assistant A）、IDBは正当な後継（+ User B）。
  const cOld = conversation("mig-o-c", { turns: [{ role: "user", content: "最初の発言", timestamp: T }, { role: "ai", content: "最初の返信", timestamp: "2026-05-01T09:00:01.000Z" }] });
  const cNew: Conversation = { ...cOld, turns: [...cOld.turns, { role: "user", content: "追加の発言", timestamp: "2026-05-01T09:00:02.000Z" }], updatedAt: "2026-05-01T09:00:02.000Z" };
  const cPath = `Conversations/${vaultMod.fileNameFor(cOld.id, cOld.startedAt)}`;
  vault.put(cPath, markdownMod.conversationToMarkdown(cOld));
  const cDay = cOld.startedAt.slice(0, 10);

  // A・Cは同じ日（同じ月ファイル）のため、実際のVaultと同じく1つの月ファイルへ
  // 両方の行をまとめて置く（Aの行を消さない）。
  assert.equal(aDay, cDay, "このfixtureはA/Cが同じ日である前提");
  vault.put(`.tsumugi/history/${aDay.slice(0, 7)}.json`, JSON.stringify({
    version: 2,
    month: aDay.slice(0, 7),
    days: {
      [aDay]: {
        conversations: [
          { id: a.id, mode: "diary", turnCount: a.turns.length },
          { id: cOld.id, mode: "diary", turnCount: cOld.turns.length },
        ],
        normalMemories: [],
        reflections: [],
      },
    },
  }));

  await seedIdbConversation(a);
  await seedIdbConversation(b);
  await seedIdbConversation(cNew);

  // Registryは一切seedしない。baselineも一切seedしない（今回の事故の中心条件）。
  const migrationResult = await migrationMod.runProductionBootstrapMigration(makeEnv(vault));

  assert.equal(migrationResult.phase, "done");
  assert.equal(migrationResult.summary.bothSame, 1, "A：both-same");
  assert.equal(migrationResult.summary.idbOnly, 1, "B：idb-only");
  assert.equal(migrationResult.summary.legitimateSuccessor, 1, "C：legitimate-successor");
  assert.equal(migrationResult.conflictRecordIds.length, 0, "Recovery対象になるconflictは無い");
  assert.equal(migrationResult.unreadableRecordIds.length, 0);

  // それぞれのoutbox entryをProjection Engineで実際にreconcileする。
  const identity: VaultIdentityRecord = { id: "current", vaultId: "fixture-vault-id", activeVaultEpoch: 0, registryGeneration: "g1", pairedAt: T, pendingCandidateVaultId: null, updatedAt: T };
  vault.put(".tsumugi/vault-identity.json", JSON.stringify({ vaultId: "fixture-vault-id", createdAt: T }));
  const projEnv: import("./vaultProjection").ProjectionEnv = { root: vault.root(), vaultIdentity: identity, now: () => T };

  for (const id of [a.id, b.id, cNew.id]) {
    const entry = await dbMod.getVaultOutboxEntry(`conversation:${id}`);
    assert.ok(entry, `${id}のoutbox entryが無い`);
    const reconcileResult = await projectionMod.reconcileConversationOutboxEntry(projEnv, entry!);
    assert.equal(reconcileResult.status, "done", `${id}がdoneにならなかった: ${JSON.stringify(reconcileResult)}`);
  }

  // 最終状態の確認。
  assert.equal(vault.get(aPath), markdownMod.conversationToMarkdown(a));
  const bPath = `Conversations/${vaultMod.fileNameFor(b.id, b.startedAt)}`;
  assert.equal(vault.get(bPath), markdownMod.conversationToMarkdown(b), "B：新規projectionされている");
  assert.equal(vault.get(cPath), markdownMod.conversationToMarkdown(cNew), "C：正当な後継versionへ更新されている");
  const bShard = JSON.parse(vault.get(`.tsumugi/registry/${vaultMod.vaultRegistryBucketOf(b.id).toString(16).padStart(2, "0")}.json`)!);
  assert.equal(bShard.records[b.id], bPath, "B：Registryが生成されている");
  const cShard = JSON.parse(vault.get(`.tsumugi/registry/${vaultMod.vaultRegistryBucketOf(cNew.id).toString(16).padStart(2, "0")}.json`)!);
  assert.equal(cShard.files[cPath].contentHash, vaultMod.hashVaultText(markdownMod.conversationToMarkdown(cNew)), "C：Registryが最新内容で整合している");

  for (const id of [a.id, b.id, cNew.id]) {
    const entry = await dbMod.getVaultOutboxEntry(`conversation:${id}`);
    assert.equal(entry!.status, "done");
  }
});

// ===========================================================================
// Phase 3-6：Memory拡張（member単位のclassification・migration）
// ===========================================================================

test("Migration S: normal MemoryのIDB-only／both-same／Vault-only memberが混在していても、safeなmemberだけがoutbox化され、Vault-onlyは保全される", async () => {
  const vault = new FakeVault();
  await dbMod.clearMemoryData();
  const day = "2026-05-10";

  // both-same：day-fileに既に同一内容で存在。
  const bothSame = memory("mig-s-both-same", day);
  // idb-only：day-fileには無い。
  const idbOnly = memory("mig-s-idb-only", day, { createdAt: `${day}T09:01:00.000Z` });
  // Vault-only：day-fileにあるがIndexedDBには無いmember（保全対象、絶対に削除しない）。
  const vaultOnly = memory("mig-s-vault-only", day, { createdAt: `${day}T08:00:00.000Z` });

  vault.put(memoryDayPath(day), markdownMod.serializeMemoryDayFile([vaultOnly, bothSame]));
  await seedIdbMemory(bothSame);
  await seedIdbMemory(idbOnly);

  const result = await migrationMod.runProductionBootstrapMigration(makeEnv(vault));
  assert.equal(result.phase, "done");
  assert.equal(result.memorySummary.bothSame, 1, "both-same member");
  assert.equal(result.memorySummary.idbOnly, 1, "idb-only member");
  assert.equal(result.memorySummary.vaultOnly, 1, "Vault-only member");
  assert.equal(result.memorySummary.conflict, 0);
  assert.deepEqual(result.memoryVaultOnlyMembers.map((v) => v.id), [vaultOnly.id]);

  assert.ok(await dbMod.getVaultOutboxEntry(`memory:${bothSame.id}`), "both-same memberはoutbox化される");
  assert.ok(await dbMod.getVaultOutboxEntry(`memory:${idbOnly.id}`), "idb-only memberもoutbox化される");
  assert.equal(await dbMod.getVaultOutboxEntry(`memory:${vaultOnly.id}`), undefined, "Vault-only member自体はIndexedDBに無いためoutboxを作らない");

  // Vault側のday-fileは、migration自体では一切書き換えられない（outboxへの登録のみ）。
  const stillOnDisk = markdownMod.parseMemoryDayFile(vault.get(memoryDayPath(day))!);
  assert.ok(stillOnDisk.some((m) => m.id === vaultOnly.id), "Vault-onlyのmemberはmigration中も一切削除されない");

  // 実際にProjection Engineでreconcileすると、Vault-onlyは保持されたまま安全なmemberだけ収束する。
  const identity: VaultIdentityRecord = { id: "current", vaultId: "mig-s-vault-id", activeVaultEpoch: 0, registryGeneration: "g1", pairedAt: T, pendingCandidateVaultId: null, updatedAt: T };
  vault.put(".tsumugi/vault-identity.json", JSON.stringify({ vaultId: "mig-s-vault-id", createdAt: T }));
  const projEnv: import("./vaultProjection").ProjectionEnv = { root: vault.root(), vaultIdentity: identity, now: () => T };
  for (const m of [bothSame, idbOnly]) {
    const entry = await dbMod.getVaultOutboxEntry(`memory:${m.id}`);
    const reconcileResult = await projectionMod.reconcileMemoryOutboxEntry(projEnv, entry!);
    assert.equal(reconcileResult.status, "done", `${m.id}: ${JSON.stringify(reconcileResult)}`);
  }
  const finalMembers = markdownMod.parseMemoryDayFile(vault.get(memoryDayPath(day))!);
  assert.equal(finalMembers.length, 3, "vaultOnly + bothSame + idbOnlyの3件が最終的に揃う");
  assert.ok(finalMembers.some((m) => m.id === vaultOnly.id), "Vault-onlyは最後まで保持される");
});

test("Migration T: Memory memberのenqueue途中でkillしても、restartで残りが完了しdoneになる（Vault-onlyは影響を受けない）", async () => {
  const vault = new FakeVault();
  await dbMod.clearMemoryData();
  const day = "2026-05-11";
  const m1 = memory("mig-t-1", day);
  const m2 = memory("mig-t-2", day, { createdAt: `${day}T09:01:00.000Z` });
  const vaultOnly = memory("mig-t-vault-only", day, { createdAt: `${day}T08:00:00.000Z` });
  vault.put(memoryDayPath(day), markdownMod.serializeMemoryDayFile([vaultOnly]));
  await seedIdbMemory(m1);
  await seedIdbMemory(m2);

  fakeIdbMod.__failNextPutOn("tsumugi", "vaultOutbox"); // m1・m2どちらか1件のoutbox transactionを失敗させる
  await assert.rejects(migrationMod.runProductionBootstrapMigration(makeEnv(vault)));
  const result = await migrationMod.runProductionBootstrapMigration(makeEnv(vault));
  assert.equal(result.phase, "done");
  assert.ok(await dbMod.getVaultOutboxEntry(`memory:${m1.id}`));
  assert.ok(await dbMod.getVaultOutboxEntry(`memory:${m2.id}`));
  // Vault-onlyはmigrationの中断・再開を跨いでも一切変更されない。
  const onDisk = markdownMod.parseMemoryDayFile(vault.get(memoryDayPath(day))!);
  assert.deepEqual(onDisk.map((m) => m.id), [vaultOnly.id]);
});

// ===========================================================================
// Phase 3-7：Reflection／Source拡張
// ===========================================================================

test("Migration U（永久回帰テスト）: ReflectionがIndexedDB上でnormal Memoryと同じstoreを共有していても、day-file処理へ紛れ込まない", async () => {
  // Phase 3-7で実際に発見・再現したbug：修正前は`getAllMemoryObjects()`の結果を
  // フィルタせずday-file classifyへ渡していたため、Reflectionが「day-fileに
  // 存在しないidb-only member」と誤判定され、`memory:<reflectionId>`という
  // 誤ったoutbox entryが生成されていた（Projection Engineが実行されれば、
  // 1record1fileのReflectionをday-fileへmergeしようとして壊れうる）。
  const vault = new FakeVault();
  await dbMod.clearMemoryData();
  const day = "2026-06-01";
  const r = reflection("mig-u-refl-1", day);
  const path = reflectionPath(r);
  vault.put(path, markdownMod.memoryObjectToMarkdown(r)); // Vault側は既に正しい（both-same）
  await seedIdbReflection(r);

  const result = await migrationMod.runProductionBootstrapMigration(makeEnv(vault));
  assert.equal(result.phase, "done");
  assert.equal(result.memorySummary.idbOnly, 0, "normal Memoryとしては1件も検出されない");
  assert.equal(result.memorySummary.bothSame, 0);
  assert.equal(result.reflectionSummary.bothSame, 1, "Reflectionとして正しくboth-same分類される");
  assert.equal(await dbMod.getVaultOutboxEntry(`memory:${r.id}`), undefined, "誤ったmemory outbox entryは作られない");
  const reflOutbox = await dbMod.getVaultOutboxEntry(`reflection:${r.id}`);
  assert.ok(reflOutbox, "正しくreflection outbox entryが作られる");
});

test("Migration V: Reflectionのidb-only／both-same／conflict／Vault-onlyが混在していても、safeなものだけがoutbox化される", async () => {
  const vault = new FakeVault();
  await dbMod.clearMemoryData();
  const day = "2026-06-02";

  const idbOnly = reflection("mig-v-idb-only", day);
  const bothSame = reflection("mig-v-both-same", day);
  vault.put(reflectionPath(bothSame), markdownMod.memoryObjectToMarkdown(bothSame));
  const conflictOnDisk = reflection("mig-v-conflict", day);
  const conflictCanonical: MemoryObject = { ...conflictOnDisk, content: "canonical側だけ書き換わった内容" };
  vault.put(reflectionPath(conflictOnDisk), markdownMod.memoryObjectToMarkdown(conflictOnDisk));
  // Vault-only：IndexedDBに対応するcanonicalが無いReflectionファイル。
  const vaultOnlyRefl = reflection("mig-v-vault-only", day);
  vault.put(reflectionPath(vaultOnlyRefl), markdownMod.memoryObjectToMarkdown(vaultOnlyRefl));

  await seedIdbReflection(idbOnly);
  await seedIdbReflection(bothSame);
  await seedIdbReflection(conflictCanonical);

  const result = await migrationMod.runProductionBootstrapMigration(makeEnv(vault));
  assert.equal(result.phase, "done");
  assert.equal(result.reflectionSummary.idbOnly, 1);
  assert.equal(result.reflectionSummary.bothSame, 1);
  assert.equal(result.reflectionSummary.conflict, 1);
  assert.equal(result.reflectionSummary.vaultOnly, 1);
  assert.deepEqual(result.reflectionConflictRecordIds, [conflictCanonical.id]);
  assert.deepEqual(result.reflectionVaultOnlyPaths, [reflectionPath(vaultOnlyRefl)]);

  assert.ok(await dbMod.getVaultOutboxEntry(`reflection:${idbOnly.id}`));
  assert.ok(await dbMod.getVaultOutboxEntry(`reflection:${bothSame.id}`));
  assert.equal(await dbMod.getVaultOutboxEntry(`reflection:${conflictCanonical.id}`), undefined, "conflictはoutbox化されない");

  // Vault-onlyのReflectionファイルは一切変更されない。
  assert.equal(vault.get(reflectionPath(vaultOnlyRefl)), markdownMod.memoryObjectToMarkdown(vaultOnlyRefl));
  assert.equal(vault.get(reflectionPath(conflictOnDisk)), markdownMod.memoryObjectToMarkdown(conflictOnDisk), "conflictなVault側の内容も変更されない");
});

test("Migration W: Sourceのidb-only／both-same／conflict／Vault-onlyが混在していても、safeなものだけがoutbox化される", async () => {
  const vault = new FakeVault();
  await dbMod.clearMemoryData();

  const idbOnly = source("mig-w-idb-only");
  const bothSame = source("mig-w-both-same");
  vault.put(sourcePath(bothSame), markdownMod.sourceToMarkdown(bothSame));
  const conflictOnDisk = source("mig-w-conflict");
  const conflictCanonical: Source = { ...conflictOnDisk, content: "canonical側だけ書き換わった内容" };
  vault.put(sourcePath(conflictOnDisk), markdownMod.sourceToMarkdown(conflictOnDisk));
  const vaultOnlySrc = source("mig-w-vault-only");
  vault.put(sourcePath(vaultOnlySrc), markdownMod.sourceToMarkdown(vaultOnlySrc));

  await seedIdbSource(idbOnly);
  await seedIdbSource(bothSame);
  await seedIdbSource(conflictCanonical);

  const result = await migrationMod.runProductionBootstrapMigration(makeEnv(vault));
  assert.equal(result.phase, "done");
  assert.equal(result.sourceSummary.idbOnly, 1);
  assert.equal(result.sourceSummary.bothSame, 1);
  assert.equal(result.sourceSummary.conflict, 1);
  assert.equal(result.sourceSummary.vaultOnly, 1);
  assert.deepEqual(result.sourceConflictRecordIds, [conflictCanonical.id]);
  assert.deepEqual(result.sourceVaultOnlyPaths, [sourcePath(vaultOnlySrc)]);

  assert.ok(await dbMod.getVaultOutboxEntry(`source:${idbOnly.id}`));
  assert.ok(await dbMod.getVaultOutboxEntry(`source:${bothSame.id}`));
  assert.equal(await dbMod.getVaultOutboxEntry(`source:${conflictCanonical.id}`), undefined);
  assert.equal(vault.get(sourcePath(vaultOnlySrc)), markdownMod.sourceToMarkdown(vaultOnlySrc));
});

test("Migration W2: Sourceの正当な後継（canonicalのupdatedAtが新しい）はlegitimate-successorとしてoutbox化され、同版の外部編集はconflictのまま", async () => {
  // 入り口再編・単位2で projection / legacy writer と successor 判定を統一した。
  // 分類が決めるのは enqueue 可否だけであり、Vault ファイルの上書き可否は
  // projection 側の Registry hash 証明が引き続き決める（外部編集は held になる。
  // vaultProjection.test.ts の Projection Source K/L/M で確認済み）。
  const vault = new FakeVault();
  await dbMod.clearMemoryData();

  // メモ編集：Vault側は旧版、canonicalは新しい版 → legitimate-successor
  const noteOnDisk = source("mig-w2-note-a", { sourceDetail: { format: "note/1", currentMemoryIds: "[]" } });
  const noteCanonical: Source = { ...noteOnDisk, content: "編集後の本文", updatedAt: "2026-05-01T10:00:00.000Z" };
  vault.put(sourcePath(noteOnDisk), markdownMod.sourceToMarkdown(noteOnDisk));
  // 既存インポートSourceの正当な更新も同じく successor（全Source共通判定で壊れない）
  const importedOnDisk = source("mig-w2-imp-b", { sourceType: "markdown" as Source["sourceType"], sourceDetail: { fileName: "note.md" } });
  const importedCanonical: Source = { ...importedOnDisk, content: "取り込み直した本文", updatedAt: "2026-05-01T10:00:00.000Z" };
  vault.put(sourcePath(importedOnDisk), markdownMod.sourceToMarkdown(importedOnDisk));
  // 外部編集（同版の食い違い）は successor ではなく conflict のまま
  const externalOnDisk = source("mig-w2-ext-c", { content: "外部エディタで書き換えた本文" });
  const externalCanonical = source("mig-w2-ext-c");
  vault.put(sourcePath(externalOnDisk), markdownMod.sourceToMarkdown(externalOnDisk));
  // canonicalより新しいupdatedAtを持つ外部編集も successor ではない
  const newerExternalOnDisk = source("mig-w2-new-d", { content: "外部で進んだ版", updatedAt: "2026-05-01T11:00:00.000Z" });
  const newerExternalCanonical: Source = { ...newerExternalOnDisk, content: "端末側の版", updatedAt: "2026-05-01T10:00:00.000Z" };
  vault.put(sourcePath(newerExternalOnDisk), markdownMod.sourceToMarkdown(newerExternalOnDisk));

  await seedIdbSource(noteCanonical);
  await seedIdbSource(importedCanonical);
  await seedIdbSource(externalCanonical);
  await seedIdbSource(newerExternalCanonical);

  const result = await migrationMod.runProductionBootstrapMigration(makeEnv(vault));
  assert.equal(result.phase, "done");
  assert.equal(result.sourceSummary.legitimateSuccessor, 2, "メモ編集とインポートSourceの正当な更新はsuccessor分類");
  assert.equal(result.sourceSummary.conflict, 2, "同版・外部先行の食い違いはconflictのまま");
  assert.ok(await dbMod.getVaultOutboxEntry(`source:${noteCanonical.id}`), "successorはoutbox化される（上書き可否はprojectionのRegistry証明が決める）");
  assert.ok(await dbMod.getVaultOutboxEntry(`source:${importedCanonical.id}`));
  assert.equal(await dbMod.getVaultOutboxEntry(`source:${externalCanonical.id}`), undefined, "conflictはoutbox化されない");
  assert.equal(await dbMod.getVaultOutboxEntry(`source:${newerExternalCanonical.id}`), undefined);
  // migration自体はVaultファイルを書き換えない
  assert.equal(vault.get(sourcePath(noteOnDisk)), markdownMod.sourceToMarkdown(noteOnDisk));
  assert.equal(vault.get(sourcePath(externalOnDisk)), markdownMod.sourceToMarkdown(externalOnDisk));
});

test("Migration X: Reflection/Source両方のenqueue途中でkillしても、restartで残りが完了しdoneになる", async () => {
  const vault = new FakeVault();
  await dbMod.clearMemoryData();
  const day = "2026-06-03";
  const r1 = reflection("mig-x-refl-1", day);
  const r2 = reflection("mig-x-refl-2", day);
  const s1 = source("mig-x-src-1");
  await seedIdbReflection(r1);
  await seedIdbReflection(r2);
  await seedIdbSource(s1);

  fakeIdbMod.__failNextPutOn("tsumugi", "vaultOutbox");
  await assert.rejects(migrationMod.runProductionBootstrapMigration(makeEnv(vault)));
  const result = await migrationMod.runProductionBootstrapMigration(makeEnv(vault));
  assert.equal(result.phase, "done");
  assert.ok(await dbMod.getVaultOutboxEntry(`reflection:${r1.id}`));
  assert.ok(await dbMod.getVaultOutboxEntry(`reflection:${r2.id}`));
  assert.ok(await dbMod.getVaultOutboxEntry(`source:${s1.id}`));
});

test("Migration Y: normal Memory day-fileとReflectionファイルが同じMemories/フォルダに共存しても、互いのVault-only検出へ混線しない", async () => {
  const vault = new FakeVault();
  await dbMod.clearMemoryData();
  const day = "2026-06-04";

  // day-file側：Vault-onlyのnormal Memory member（IndexedDBに対応canonicalが無い）。
  const memVaultOnly = memory("mig-y-mem-vault-only", day);
  vault.put(memoryDayPath(day), markdownMod.serializeMemoryDayFile([memVaultOnly]));

  // 同じフォルダのReflection側：Vault-onlyのReflectionファイル。
  const reflVaultOnly = reflection("mig-y-refl-vault-only", day);
  vault.put(reflectionPath(reflVaultOnly), markdownMod.memoryObjectToMarkdown(reflVaultOnly));

  // IndexedDB側にはどちらも対応するcanonicalが無い（両方Vault-onlyのまま）。
  const result = await migrationMod.runProductionBootstrapMigration(makeEnv(vault));
  assert.equal(result.phase, "done");
  assert.deepEqual(result.memoryVaultOnlyMembers.map((v) => v.id), [memVaultOnly.id], "day-fileのVault-only検出にReflectionファイルが紛れ込まない");
  assert.deepEqual(result.reflectionVaultOnlyPaths, [reflectionPath(reflVaultOnly)], "ReflectionのVault-only検出にday-fileが紛れ込まない");
});
