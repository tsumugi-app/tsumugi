/**
 * Vault Projection Engine（Phase 3-3、Conversation／Phase 3-6、normal Memory day-file）の
 * 回帰テスト。
 *
 * 実IndexedDBは使わない（`fakeIdb.ts`をModule._loadで`require("idb")`へ差し替える。
 * Phase 3-1/3-2の`db.foundation.test.ts`と同じ方式）。実Vaultも使わず、in-memoryの
 * 疑似FileSystemDirectoryHandle（`FakeVault`）を使う（`vaultRecoveryApply.test.ts`の
 * `FakeVault`と同じ考え方の、この engine専用の実装）。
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
const projectionMod = require(path.join(OUT, "lib/vaultProjection.js")) as typeof import("./vaultProjection");
const migrationMod = require(path.join(OUT, "lib/vaultProductionMigration.js")) as typeof import("./vaultProductionMigration");
const fakeIdbMod = require(path.join(OUT, "lib/fakeIdb.js")) as {
  __failNextPutOn: (dbName: string, storeName: string) => void;
  __failNextPlainPutOn: (dbName: string, storeName: string) => void;
};

type Conversation = import("./types").Conversation;
type MemoryObject = import("./types").MemoryObject;
type VaultOutboxEntry = import("./vaultOutbox").VaultOutboxEntry;
type VaultIdentityRecord = import("./vaultIdentity").VaultIdentityRecord;

/**
 * テスト専用：実FIFO排他ロックのfake navigator.locks（Phase 3-6 Memory G専用）。
 * ロック名ごとに独立したFIFOチェーンを持つ（本番のWeb Locksと同じ：保存ロック・
 * day-fileロック・Historyロック・Registryロックは互いに独立で、片方の保持が
 * 他方を塞がない。Issue #69の遅延着地テストでは、この独立性が無いと
 * 「タイムアウトした書き込みの残り処理がHistoryロックを待つ」といった
 * 本番では起きないデッドロックを模してしまうため、名前別に分ける）。
 */
class FakeLockManager {
  private tails = new Map<string, Promise<void>>();
  // `navigator.locks.query()`相当（Issue #69修正ラウンド1のCrossTab検証用）：
  // 保持中・順番待ちのロック名を数える。本番のquery()と同じく、コールバック
  // 実行中はheld、順番待ちはpendingとして数える。pendingの加算はrequest()の
  // 呼び出しと同期的に行う（本番でも要求は呼び出し時点でキューへ入るため、
  // 「保存ロック解放前にfenceの要求が並んでいる」順序をfakeでも再現できる）。
  private heldCounts = new Map<string, number>();
  private pendingCounts = new Map<string, number>();
  private bump(map: Map<string, number>, name: string, delta: number) {
    const next = (map.get(name) ?? 0) + delta;
    if (next <= 0) map.delete(name);
    else map.set(name, next);
  }
  async request<T>(name: string, optionsOrCb: unknown, maybeCb?: (lock: { name: string } | null) => Promise<T>): Promise<T> {
    const cb = (typeof optionsOrCb === "function" ? optionsOrCb : maybeCb) as (lock: { name: string } | null) => Promise<T>;
    this.bump(this.pendingCounts, name, +1);
    const myTurn = this.tails.get(name) ?? Promise.resolve();
    let release!: () => void;
    this.tails.set(name, new Promise((resolve) => { release = resolve; }));
    await myTurn;
    this.bump(this.pendingCounts, name, -1);
    this.bump(this.heldCounts, name, +1);
    try {
      return await cb({ name });
    } finally {
      this.bump(this.heldCounts, name, -1);
      release();
    }
  }
  async query(): Promise<{ held: { name: string; mode: string }[]; pending: { name: string; mode: string }[] }> {
    const list = (map: Map<string, number>) => [...map.keys()].map((name) => ({ name, mode: "exclusive" }));
    return { held: list(this.heldCounts), pending: list(this.pendingCounts) };
  }
}

// ---------------------------------------------------------------------------
// in-memory疑似ファイルシステム（`vaultRecoveryApply.test.ts`のFakeVaultと同じ考え方）
// ---------------------------------------------------------------------------

class FakeFile {
  constructor(public content: string, public mtime: number) {}
}

class FakeVault {
  files = new Map<string, FakeFile>();
  private clock = 1;
  writeShouldFail = new Set<string>();
  writeCount = 0;
  readCount = 0;
  /**
   * テスト専用（Phase 3-6 Memory Projection G：lost update検証）：指定pathの
   * lookup（`getDirectoryHandle`/`getFileHandle`）が呼ばれた際に、意図的に1 macrotask
   * だけ遅延させる。これにより、`Promise.all`で本当に「同時に」2つのreconcile呼び出しを
   * 走らせた場合の実際の非同期interleavingを、決定的に発生させられる
   * （lockが無ければ両方のreadがwriteより先に完了し、lost updateが起きる）。
   */
  delayPaths = new Set<string>();
  /** テスト専用（Issue #69）：指定pathのwritable closeが永遠にsettleしない（書き込みキューのタイムアウト検証用）。 */
  hangPaths = new Set<string>();
  /**
   * テスト専用（Issue #69 遅延着地検証）：指定pathの「次の1回だけ」のwritable closeを、
   * テストが渡したPromiseが解決するまで止める。止まっている間は内容は着地しない
   * （本番のcreateWritableのswap fileがclose時に確定する挙動と同じ）。解放されると
   * その書き込みが「遅れて着地」する——タイムアウトした旧版の書き込みが、新しい版の
   * 書き込み完了後に着地する状況を決定的に再現するための仕掛け。
   */
  private closeGates = new Map<string, Promise<void>[]>();
  gateNextClose(pathStr: string, gate: Promise<void>) {
    const queue = this.closeGates.get(pathStr) ?? [];
    queue.push(gate);
    this.closeGates.set(pathStr, queue);
  }
  /**
   * テスト専用（Issue #69 遅延着地検証）：指定pathの「次の1回だけ」の`File.text()`を、
   * 内容を読み取った直後・呼び出し元へ返す前に、テストが渡したPromiseが解決するまで
   * 止める。返す内容は止まる前に読み取ったもの（＝読み取り時点の版）になるため、
   * 「検証のために読んだ後、書き込み本体の前に止まった書き込み」を再現できる。
   */
  private textGates = new Map<string, Promise<void>[]>();
  gateNextText(pathStr: string, gate: Promise<void>) {
    const queue = this.textGates.get(pathStr) ?? [];
    queue.push(gate);
    this.textGates.set(pathStr, queue);
  }
  private async maybeDelay(p: string) {
    if (this.delayPaths.has(p)) await new Promise((resolve) => setTimeout(resolve, 0));
  }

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
        await self.maybeDelay(p);
        const hasChildren = [...self.files.keys()].some((k) => k.startsWith(`${p}/`));
        if (!hasChildren && !options?.create) throw new DOMException("no such directory", "NotFoundError");
        return self.dir(p);
      },
      async getFileHandle(name: string, options?: { create?: boolean }) {
        const p = prefix ? `${prefix}/${name}` : name;
        await self.maybeDelay(p);
        if (!self.files.has(p) && !options?.create) throw new DOMException("no such file", "NotFoundError");
        return self.file(p);
      },
      // `collectAllMarkdownFiles`（vault.ts、Phase 3-6 migration拡張のVault-only検出が使う）が
      // ディレクトリを再帰的に`entries()`で列挙するため、`vaultProductionMigration.test.ts`の
      // FakeVaultと同じ形で実装する。
      async *entries() {
        const children = new Map<string, "directory" | "file">();
        for (const p of self.files.keys()) {
          if (prefix && !p.startsWith(`${prefix}/`)) continue;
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
        return {
          size: f.content.length, lastModified: f.mtime,
          // 復元スキャンのprobe（isLikelyTsumugiFile）が先頭だけ読むために使う
          slice(start?: number, end?: number) {
            const part = f.content.slice(start, end);
            return { size: part.length, async text() { return part; } };
          },
          async text() {
            self.readCount += 1;
            const captured = f.content;
            const gates = self.textGates.get(p);
            if (gates?.length) await gates.shift()!;
            return captured;
          },
        } as unknown as File;
      },
      async createWritable() {
        let pending = "";
        return {
          async write(c: string) { pending = c; },
          async close() {
            self.writeCount += 1;
            const closeGate = self.closeGates.get(p)?.shift();
            if (closeGate) await closeGate;
            if (self.hangPaths.has(p)) await new Promise<void>(() => {});
            if (self.writeShouldFail.has(p)) throw new Error("simulated write failure");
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
  delete(pathStr: string) {
    this.files.delete(pathStr);
  }
}

// ---------------------------------------------------------------------------
// fixture
// ---------------------------------------------------------------------------

const T = "2026-03-01T09:00:00.000Z";
const meta = { id: "meta", source: "ai-capture" as const, schemaVersion: "0.1", createdAt: T, updatedAt: T };
function conversation(id: string, overrides: Partial<Conversation> = {}): Conversation {
  return {
    id, persona: "companion", status: "active", startedAt: T, endedAt: T, createdAt: T, updatedAt: T,
    turns: [{ role: "user", content: "ユーザー発言", timestamp: T }], memoryObjectIds: [],
    metadata: { ...meta }, ...overrides,
  } as Conversation;
}

const VAULT_ID = "vault-abc-123";
function identity(): VaultIdentityRecord {
  return { id: "current", vaultId: VAULT_ID, activeVaultEpoch: 0, registryGeneration: "gen-1", pairedAt: T, pendingCandidateVaultId: null, updatedAt: T };
}
function seedVaultIdentityFile(vault: FakeVault, vaultId: string = VAULT_ID) {
  vault.put(".tsumugi/vault-identity.json", JSON.stringify({ vaultId, createdAt: T }));
}

function makeEnv(vault: FakeVault, overrides: Partial<import("./vaultProjection").ProjectionEnv> = {}): import("./vaultProjection").ProjectionEnv {
  return { root: vault.root(), vaultIdentity: identity(), now: () => T, ...overrides };
}

/** canonicalをIndexedDBへ保存し、対応するoutbox entryを返す（Phase 3-1のAPIをそのまま使う）。 */
async function seedCanonical(c: Conversation): Promise<VaultOutboxEntry> {
  return dbMod.putConversationWithOutbox(c);
}

const monthPath = (day: string) => `.tsumugi/history/${day.slice(0, 7)}.json`;
const bucketOf = (id: string) => vaultMod.vaultRegistryBucketOf(id);
const shardPath = (id: string) => `.tsumugi/registry/${bucketOf(id).toString(16).padStart(2, "0")}.json`;

// ===========================================================================
// A〜F：基本の収束（今回のiPhone事故の直接の回帰対象を含む）
// ===========================================================================

test("Projection A: Vault実体が何も無い状態から、Markdown/Registry/index/Historyすべてを生成してdoneになる", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const c = conversation("proj-a-1");
  const entry = await seedCanonical(c);
  const result = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entry);
  assert.equal(result.status, "done");
  const path = `Conversations/${vaultMod.fileNameFor(c.id, c.startedAt)}`;
  assert.equal(vault.get(path), markdownMod.conversationToMarkdown(c));
  const shard = JSON.parse(vault.get(shardPath(c.id))!);
  assert.equal(shard.records[c.id], path);
  const index = JSON.parse(vault.get(".tsumugi/index.json")!);
  assert.equal(index[c.id], path);
  const month = JSON.parse(vault.get(monthPath(c.startedAt.slice(0, 10)))!);
  assert.ok(month.days[c.startedAt.slice(0, 10)].conversations.some((r: { id: string }) => r.id === c.id));
  const stored = await dbMod.getVaultOutboxEntry(entry.id);
  assert.equal(stored!.status, "done");
});

test("Projection B: Markdown write直後にkillしても、restartでMarkdownがsame判定され、残りのprojectionが完了してdoneになる", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const c = conversation("proj-b-1");
  const entry = await seedCanonical(c);
  const path = `Conversations/${vaultMod.fileNameFor(c.id, c.startedAt)}`;
  vault.writeShouldFail.add(shardPath(c.id)); // Markdownの直後、Registry writeで「kill」相当を模す
  const first = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entry);
  assert.equal(first.status, "pending");
  assert.equal(vault.get(path), markdownMod.conversationToMarkdown(c), "Markdownは既に正しく書けている");
  vault.writeShouldFail.delete(shardPath(c.id));
  const writesBefore = vault.writeCount;
  const second = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entry);
  assert.equal(second.status, "done");
  // Markdownは既に正しいため、restart後の実行で再書き込みされていないこと（no-op）を確認する。
  const path2 = `Conversations/${vaultMod.fileNameFor(c.id, c.startedAt)}`;
  assert.equal(vault.get(path2), markdownMod.conversationToMarkdown(c));
  assert.ok(vault.writeCount > writesBefore, "Registry/index/Historyは書かれている");
});

test("Projection C: Registry write直後にkillしても、restartでrepair/no-opしてdoneになる", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const c = conversation("proj-c-1");
  const entry = await seedCanonical(c);
  vault.writeShouldFail.add(".tsumugi/index.json"); // Registryの直後、index writeでkill相当
  const first = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entry);
  assert.equal(first.status, "pending");
  const shard = JSON.parse(vault.get(shardPath(c.id))!);
  assert.equal(shard.records[c.id], `Conversations/${vaultMod.fileNameFor(c.id, c.startedAt)}`, "Registryは既に正しい");
  vault.writeShouldFail.delete(".tsumugi/index.json");
  const second = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entry);
  assert.equal(second.status, "done");
});

test("Projection D: index write直後にkillしても、restartでdoneになる", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const c = conversation("proj-d-1");
  const entry = await seedCanonical(c);
  vault.writeShouldFail.add(monthPath(c.startedAt.slice(0, 10))); // indexの直後、History writeでkill相当
  const first = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entry);
  assert.equal(first.status, "pending");
  const index = JSON.parse(vault.get(".tsumugi/index.json")!);
  assert.equal(index[c.id], `Conversations/${vaultMod.fileNameFor(c.id, c.startedAt)}`, "indexは既に正しい");
  vault.writeShouldFail.delete(monthPath(c.startedAt.slice(0, 10)));
  const second = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entry);
  assert.equal(second.status, "done");
});

test("Projection E: History write直後（outboxをdoneに記録する前）にkillしても、restartでdoneになる", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const c = conversation("proj-e-1");
  const entry = await seedCanonical(c);
  const path = `Conversations/${vaultMod.fileNameFor(c.id, c.startedAt)}`;
  // Vault側の4 step（Markdown/Registry/index/History）はすべて成功し、final verifyも
  // 通った直後、outboxをdoneとして記録する一歩（`putVaultOutboxEntry`＝単発put、
  // transactionを介さない）だけが失敗する、という状況を模する。
  fakeIdbMod.__failNextPutOn("tsumugi", "vaultOutbox");
  const first = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entry);
  assert.equal(first.status, "pending", "Vault実体は完成しているが、outbox記録自体の失敗はpendingとして扱う");
  assert.equal(vault.get(path), markdownMod.conversationToMarkdown(c), "Vault側は既に完成している");
  const writesBefore = vault.writeCount;
  const pendingEntry = (await dbMod.getVaultOutboxEntry(entry.id))!;
  const second = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), pendingEntry);
  assert.equal(second.status, "done");
  assert.equal(vault.writeCount, writesBefore, "Vault側は既に正しいため、restart後は何も書き込まれない");
});

test("Projection F: Vault実体が全て既に完成しoutboxだけpendingな状態からrestartすると、全部no-opでdoneになる（重複write無し）", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const c = conversation("proj-f-1");
  const entry = await seedCanonical(c);
  const first = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entry);
  assert.equal(first.status, "done");
  // outboxだけpendingへ戻す（Vault実体はそのまま）。
  await dbMod.putVaultOutboxEntry({ ...(await dbMod.getVaultOutboxEntry(entry.id))!, status: "pending" });
  const pendingEntry = (await dbMod.getVaultOutboxEntry(entry.id))!;
  const writesBefore = vault.writeCount;
  const second = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), pendingEntry);
  assert.equal(second.status, "done");
  assert.equal(vault.writeCount, writesBefore, "実体は既に正しいため、一切書き込まれない（完全no-op）");
});

// ===========================================================================
// G/H：今回のiPhone事故の永久回帰テスト
// ===========================================================================

test("Projection G: Markdown missing・Registry staleな状態から、canonicalを基準に安全に収束する", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const c = conversation("proj-g-1");
  const entry = await seedCanonical(c);
  const path = `Conversations/${vaultMod.fileNameFor(c.id, c.startedAt)}`;
  // staleなRegistry entry（別内容を指しているかのような古いcontentHash）を先に置いておく。
  const bucket = bucketOf(c.id);
  vault.put(shardPath(c.id), JSON.stringify({
    schemaVersion: 1, bucket, records: { [c.id]: path },
    files: { [path]: { recordType: "conversation", mtime: 1, size: 1, contentHash: "stale-hash", memberIds: [c.id], status: "ok" } },
  }));
  const result = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entry);
  assert.equal(result.status, "done");
  assert.equal(vault.get(path), markdownMod.conversationToMarkdown(c));
  const shard = JSON.parse(vault.get(shardPath(c.id))!);
  assert.equal(shard.files[path].contentHash, vaultMod.hashVaultText(markdownMod.conversationToMarkdown(c)));
});

test("Projection H（今回のiPhone事故の永久回帰テスト）: reconciles conversation when markdown/history exist, registry is missing, and legacy baseline is absent", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const c = conversation("proj-h-1");
  const entry = await seedCanonical(c);
  const path = `Conversations/${vaultMod.fileNameFor(c.id, c.startedAt)}`;
  const day = c.startedAt.slice(0, 10);
  const content = markdownMod.conversationToMarkdown(c);
  // 実機で確認された状態を再現する：Markdown・Historyは既にVaultに存在するが、
  // Registryは無い。legacy baseline（registry-meta.jsonのbaselineEstablishedAt）は
  // 一切seedしない＝null相当（旧経路ならここで`VaultRecordNeedsResyncError`になっていた）。
  vault.put(path, content);
  vault.put(monthPath(day), JSON.stringify({ version: 2, month: day.slice(0, 7), days: { [day]: { conversations: [{ id: c.id, mode: "diary", turnCount: c.turns.length }], normalMemories: [], reflections: [] } } }));
  vault.put(".tsumugi/index.json", JSON.stringify({ [c.id]: path }));
  // registry-meta.json自体を置かない（baselineEstablishedAt=null相当）。

  const result = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entry);

  assert.equal(result.status, "done", "held（Recovery誘導）にならない——今回の事故の直接の回帰確認");
  assert.equal(vault.get(path), content, "既存Markdownは保持される（書き直されない）");
  const shard = JSON.parse(vault.get(shardPath(c.id))!);
  assert.equal(shard.records[c.id], path, "Registryが生成される");
  const month = JSON.parse(vault.get(monthPath(day))!);
  assert.ok(month.days[day].conversations.some((r: { id: string }) => r.id === c.id), "Historyは保持・整合されている");
  const index = JSON.parse(vault.get(".tsumugi/index.json")!);
  assert.equal(index[c.id], path, "indexは整合している");
  const stored = await dbMod.getVaultOutboxEntry(entry.id);
  assert.equal(stored!.status, "done", "outbox doneになる（Recovery不要）");
});

// ===========================================================================
// I/J/K/L：version更新・conflict・unreadable・identity mismatch
// ===========================================================================

test("Projection I: 同一ID・正当な新version（Assistant turn追加）は、Markdown/metadataが更新されてdoneになる", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const c1 = conversation("proj-i-1");
  const entry1 = await seedCanonical(c1);
  const first = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entry1);
  assert.equal(first.status, "done");

  const c2: Conversation = { ...c1, turns: [...c1.turns, { role: "ai", content: "返信", timestamp: "2026-03-01T09:00:05.000Z" }], updatedAt: "2026-03-01T09:00:05.000Z" };
  const entry2 = await seedCanonical(c2);
  const second = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entry2);
  assert.equal(second.status, "done");
  const path = `Conversations/${vaultMod.fileNameFor(c1.id, c1.startedAt)}`;
  assert.equal(vault.get(path), markdownMod.conversationToMarkdown(c2));
  const shard = JSON.parse(vault.get(shardPath(c1.id))!);
  assert.equal(shard.files[path].contentHash, vaultMod.hashVaultText(markdownMod.conversationToMarkdown(c2)));
});

test("Projection J: 同一ID・外部変更/conflict（turn内容が食い違う）はheldになり、外部データを上書きしない", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const c = conversation("proj-j-1");
  const entry = await seedCanonical(c);
  const path = `Conversations/${vaultMod.fileNameFor(c.id, c.startedAt)}`;
  const externallyEdited = markdownMod.conversationToMarkdown({ ...c, turns: [{ role: "user", content: "外部で書き換えられた内容", timestamp: T }] });
  vault.put(path, externallyEdited);
  const result = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entry);
  assert.equal(result.status, "held");
  assert.equal(vault.get(path), externallyEdited, "外部データは一切書き換えられない");
});

test("Projection R5 (hash audit): a CRLF-only difference does not turn a legitimate newer version into a markdown-conflict (takesBack shape)", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  // 他端末でMemory化されたidを持つ版が正本として登録されている状態
  // （takesBackFinishedConversationがtrueになる組み合わせ）。
  const c1 = conversation("proj-r5-1", { memoryObjectIds: ["m-other-device"] });
  const entry1 = await seedCanonical(c1);
  const first = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entry1);
  assert.equal(first.status, "done");
  const path = `Conversations/${vaultMod.fileNameFor(c1.id, c1.startedAt)}`;
  // 外部ツールがファイル全体をCRLF化した（内容は同一、行末だけが違う）。
  vault.put(path, vault.get(path)!.replace(/\n/g, "\r\n"));
  // この端末のcanonicalはturnを追加し、memoryObjectIdsは巻き戻し形状。
  const c2: Conversation = {
    ...c1, memoryObjectIds: [],
    turns: [...c1.turns, { role: "ai", content: "返信", timestamp: "2026-03-01T09:00:05.000Z" }],
    updatedAt: "2026-03-01T09:00:05.000Z",
  };
  const entry2 = await seedCanonical(c2);
  const second = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entry2);
  // 修正前は、登録hashとの比較が生テキストで行われるため、この正当な更新が
  // markdown-conflictでheldになる（LFの双子ではdoneになる）。
  assert.equal(second.status, "done", "a CRLF-only difference must not refuse a legitimate update");
  assert.equal(vault.get(path), markdownMod.conversationToMarkdown(c2));
});

test("Projection R5b: a genuine external edit in a CRLF file is still held (detection is not weakened)", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const c1 = conversation("proj-r5-2", { memoryObjectIds: ["m-other-device"] });
  const entry1 = await seedCanonical(c1);
  const first = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entry1);
  assert.equal(first.status, "done");
  const path = `Conversations/${vaultMod.fileNameFor(c1.id, c1.startedAt)}`;
  // CRLF化した上で、turn本文を外部で書き換える。
  const edited = vault.get(path)!.replace(/\n/g, "\r\n").replace("ユーザー発言", "外部で書き換えられた内容");
  vault.put(path, edited);
  const c2: Conversation = {
    ...c1, memoryObjectIds: [],
    turns: [...c1.turns, { role: "ai", content: "返信", timestamp: "2026-03-01T09:00:05.000Z" }],
    updatedAt: "2026-03-01T09:00:05.000Z",
  };
  const entry2 = await seedCanonical(c2);
  const second = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entry2);
  assert.equal(second.status, "held");
  assert.equal(vault.get(path), edited, "外部データは一切書き換えられない");
});

test("Projection R7 (N-3): a CRLF realtime-diary conversation accepts a diary-insert save through the real projection path", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  // リアルタイム日記（本文はまだ無い）が対象の会話を、まず通常の保存で登録する。
  const c1 = conversation("proj-r7-1", { realtimeDiary: { date: "2026-03-01" } });
  const entry1 = await seedCanonical(c1);
  const first = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entry1);
  assert.equal(first.status, "done");
  const path = `Conversations/${vaultMod.fileNameFor(c1.id, c1.startedAt)}`;
  const lfContent = vault.get(path)!;
  // 登録の規則の確認：RegistryのcontentHashはLF形のハッシュであり、CRLF化した
  // ファイルについては「正規化形のハッシュ」と一致し「生ハッシュ」とは一致しない。
  const shard = JSON.parse(vault.get(shardPath(c1.id))!);
  const registered = shard.files[path].contentHash as string;
  assert.equal(registered, vaultMod.hashVaultText(lfContent), "登録ハッシュはLF形のハッシュ");
  const crlfContent = lfContent.replace(/\n/g, "\r\n");
  assert.notEqual(vaultMod.hashVaultText(crlfContent), registered, "生ハッシュ≠登録ハッシュ（登録分岐が失敗する直接原因）");
  assert.equal(vaultMod.hashVaultText(crlfContent.replace(/\r\n/g, "\n")), registered, "正規化ハッシュ＝登録ハッシュ");
  // 外部ツールがファイル全体をCRLF化した（内容は同一、行末だけが違う）。
  vault.put(path, crlfContent);
  // 日記本文が生成され、会話へ挿入される（## Diaryが## Transcriptの前に置かれる形）。
  const c2: Conversation = {
    ...c1,
    realtimeDiary: { date: "2026-03-01", text: "架空の日記本文です", writtenAt: "2026-03-01T21:00:00.000Z" },
    updatedAt: "2026-03-01T21:00:00.000Z",
  };
  const entry2 = await seedCanonical(c2);
  const second = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entry2);
  // 修正前は、ガードの登録分岐が生ハッシュで比較するため一致せず、フォールバック
  // （本文の接頭辞拡張）でも日記挿入は救えず、markdown-edited-conflictでheldになる。
  assert.equal(second.status, "done", "a CRLF registered file must accept the diary-insert save");
  assert.equal(vault.get(path), markdownMod.conversationToMarkdown(c2));
  const written = markdownMod.parseConversationMarkdown(vault.get(path)!);
  assert.equal(written?.realtimeDiary?.text, "架空の日記本文です", "日記本文が書かれている");
  assert.deepEqual(written?.turns.map((t) => t.content), ["ユーザー発言"], "既存のturnが保持される");
});

test("Projection R7b (N-3): the LF twin accepts the same diary-insert save", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const c1 = conversation("proj-r7-2", { realtimeDiary: { date: "2026-03-01" } });
  const entry1 = await seedCanonical(c1);
  const first = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entry1);
  assert.equal(first.status, "done");
  const path = `Conversations/${vaultMod.fileNameFor(c1.id, c1.startedAt)}`;
  const c2: Conversation = {
    ...c1,
    realtimeDiary: { date: "2026-03-01", text: "架空の日記本文です", writtenAt: "2026-03-01T21:00:00.000Z" },
    updatedAt: "2026-03-01T21:00:00.000Z",
  };
  const entry2 = await seedCanonical(c2);
  const second = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entry2);
  assert.equal(second.status, "done");
  assert.equal(vault.get(path), markdownMod.conversationToMarkdown(c2));
});

test("Projection R7c (N-3 control): a CRLF file with a genuine external edit is still held on the diary-insert save", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const c1 = conversation("proj-r7-3", { realtimeDiary: { date: "2026-03-01" } });
  const entry1 = await seedCanonical(c1);
  const first = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entry1);
  assert.equal(first.status, "done");
  const path = `Conversations/${vaultMod.fileNameFor(c1.id, c1.startedAt)}`;
  // CRLF化した上で、turn本文を外部で書き換える。
  const edited = vault.get(path)!.replace(/\n/g, "\r\n").replace("ユーザー発言", "外部で書き換えられた内容");
  vault.put(path, edited);
  const c2: Conversation = {
    ...c1,
    realtimeDiary: { date: "2026-03-01", text: "架空の日記本文です", writtenAt: "2026-03-01T21:00:00.000Z" },
    updatedAt: "2026-03-01T21:00:00.000Z",
  };
  const entry2 = await seedCanonical(c2);
  const second = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entry2);
  assert.equal(second.status, "held", "外部編集は日記挿入の保存でも拒否される");
  assert.equal(vault.get(path), edited, "外部データは一切書き換えられない");
});

test("Projection K: Markdown unreadable（parse不能）はheldになり、上書きしない", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const c = conversation("proj-k-1");
  const entry = await seedCanonical(c);
  const path = `Conversations/${vaultMod.fileNameFor(c.id, c.startedAt)}`;
  vault.put(path, "not a tsumugi markdown at all, no frontmatter");
  const result = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entry);
  assert.equal(result.status, "held");
  assert.equal(vault.get(path), "not a tsumugi markdown at all, no frontmatter");
});

test("Projection L: Vault identity mismatchはheldになり、1byteもwriteしない", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault, "a-totally-different-vault-id");
  const c = conversation("proj-l-1");
  const entry = await seedCanonical(c);
  const writesBefore = vault.writeCount;
  const result = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entry);
  assert.equal(result.status, "held");
  assert.equal(result.status === "held" ? result.reason : "", "vault-identity-mismatch");
  assert.equal(vault.writeCount, writesBefore, "1byteも書き込まれていない");
  assert.equal(vault.files.size, 1, "vault-identity.json以外は何も作られていない");
});

test("Projection L2: env.vaultIdentityが未pair（null）の場合もheldになり、writeしない", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const c = conversation("proj-l2-1");
  const entry = await seedCanonical(c);
  const writesBefore = vault.writeCount;
  const result = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault, { vaultIdentity: null }), entry);
  assert.equal(result.status, "held");
  assert.equal(vault.writeCount, writesBefore);
});

// ===========================================================================
// M/N/O：retry・冪等性・outbox doneの信用しすぎ防止
// ===========================================================================

test("Projection M: 各writeで一時I/O errorが起きてもpendingになり、retryでdoneに収束する", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const c = conversation("proj-m-1");
  const entry = await seedCanonical(c);
  const path = `Conversations/${vaultMod.fileNameFor(c.id, c.startedAt)}`;
  vault.writeShouldFail.add(path);
  const first = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entry);
  assert.equal(first.status, "pending");
  const failedEntry = (await dbMod.getVaultOutboxEntry(entry.id))!;
  assert.equal(failedEntry.attempt.count, 1);
  vault.writeShouldFail.delete(path);
  const second = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), failedEntry);
  assert.equal(second.status, "done");
});

test("Projection N: projection完了後にもう一度reconcileしても完全no-opで、duplicateが生じない", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const c = conversation("proj-n-1");
  const entry = await seedCanonical(c);
  const first = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entry);
  assert.equal(first.status, "done");
  const doneEntry = (await dbMod.getVaultOutboxEntry(entry.id))!;
  const writesBefore = vault.writeCount;
  const second = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), doneEntry);
  assert.equal(second.status, "done");
  assert.equal(vault.writeCount, writesBefore, "duplicateを作らない（何も書かない）");
  const index = JSON.parse(vault.get(".tsumugi/index.json")!);
  assert.equal(Object.keys(index).length, 1);
  const shard = JSON.parse(vault.get(shardPath(c.id))!);
  assert.equal(Object.keys(shard.records).length, 1);
});

test("Projection O: outbox stepがdoneだがVault実体（Registry）が欠落している場合、final verify/reconcileで検出して修復しdoneになる", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const c = conversation("proj-o-1");
  const entry = await seedCanonical(c);
  const first = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entry);
  assert.equal(first.status, "done");
  // outboxはdoneのまま、Vault実体（Registry）だけを消す（例：将来の破損シナリオを模す）。
  vault.delete(shardPath(c.id));
  const doneEntry = (await dbMod.getVaultOutboxEntry(entry.id))!;
  assert.equal(doneEntry.status, "done", "outboxは（実体の変化を知らないまま）doneのまま");
  const result = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), doneEntry);
  assert.equal(result.status, "done", "outboxのdoneを信用せず、実体を検証して再修復する");
  const shard = JSON.parse(vault.get(shardPath(c.id))!);
  assert.equal(shard.records[c.id], `Conversations/${vaultMod.fileNameFor(c.id, c.startedAt)}`);
});

// ===========================================================================
// reconcilePendingConversations（startup reconcile、library単体。まだ本番未接続）
// ===========================================================================

test("reconcilePendingConversations: pendingなconversation entryだけをまとめて処理する", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const c1 = conversation("proj-batch-1");
  const c2 = conversation("proj-batch-2");
  await seedCanonical(c1);
  await seedCanonical(c2);
  const result = await projectionMod.reconcilePendingConversations(makeEnv(vault));
  assert.equal(result.done, 2);
  assert.equal(result.pending, 0);
  assert.equal(result.held, 0);
});

// ===========================================================================
// Memory day-file Projection（Phase 3-6）
// ===========================================================================

// `sourceType`を明示する（"chat" = `inferSourceType("ai-capture")`と同じ値）。
// 明示しないと、Markdown化→parse往復で`sourceType`が補完され、canonicalとonDiskの
// 再シリアライズテキストが完全一致しなくなる（`vaultProductionMigration.test.ts`の
// 同名fixtureと同じ理由）。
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

/** canonicalをIndexedDBへ保存し、対応するoutbox entryを返す（Phase 3-1のAPIをそのまま使う）。 */
async function seedMemoryCanonical(m: MemoryObject): Promise<VaultOutboxEntry> {
  return dbMod.putMemoryObjectWithOutbox(m);
}

const memoryDayPath = (day: string) => `Memories/${vaultMod.dayFileNameFor(day)}`;
const memoryShardPathFor = (day: string) => shardPath(vaultMod.dayFileRegistryKey(day));

// ===========================================================================
// A〜F：基本の収束（member単位のcreate/append/no-op/update・未知member保護）
// ===========================================================================

test("Projection Memory A: day-fileが無い状態から、1件のmemberをcreateしてMarkdown/Registry/index/Historyすべてを生成しdoneになる", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-04-01";
  const a = memory("mem-a-1", day);
  const entry = await seedMemoryCanonical(a);
  const result = await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), entry);
  assert.equal(result.status, "done");
  const path = memoryDayPath(day);
  assert.equal(vault.get(path), markdownMod.serializeMemoryDayFile([a]));
  const shard = JSON.parse(vault.get(memoryShardPathFor(day))!);
  const registryKey = vaultMod.dayFileRegistryKey(day);
  assert.equal(shard.records[registryKey], path);
  assert.deepEqual(shard.files[path].memberIds, [a.id]);
  const index = JSON.parse(vault.get(".tsumugi/index.json")!);
  assert.equal(index[a.id], path);
  const month = JSON.parse(vault.get(monthPath(day))!);
  assert.ok(month.days[day].normalMemories.some((r: { id: string }) => r.id === a.id));
});

test("Projection Memory B: day-fileに既にA（同一内容）がある場合はno-opでdoneになる（重複write無し）", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-04-02";
  const a = memory("mem-b-1", day);
  const entry = await seedMemoryCanonical(a);
  const first = await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), entry);
  assert.equal(first.status, "done");
  const doneEntry = (await dbMod.getVaultOutboxEntry(entry.id))!;
  const writesBefore = vault.writeCount;
  const second = await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), doneEntry);
  assert.equal(second.status, "done");
  assert.equal(vault.writeCount, writesBefore, "既に正しいため何も書き込まれない");
});

test("Projection Memory R7 (N-4): a no-op reconcile over a CRLF day-file keeps the normalized Registry baseline (no raw-hash re-registration)", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-04-03";
  const a = memory("mem-r7-1", day);
  const entry = await seedMemoryCanonical(a);
  const first = await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), entry);
  assert.equal(first.status, "done");
  const path = memoryDayPath(day);
  const lfContent = vault.get(path)!;
  const registeredHash = () => (JSON.parse(vault.get(memoryShardPathFor(day))!).files[path] as { contentHash: string }).contentHash;
  assert.equal(registeredHash(), vaultMod.hashVaultText(lfContent), "登録直後の基準はLF形のハッシュ");
  // 外部ツールがday-file全体をCRLF化した（内容は同一、行末だけが違う）。
  const crlfContent = lfContent.replace(/\n/g, "\r\n");
  vault.put(path, crlfContent);
  // 同じmemberの再reconcile：planはno-op（memberは同一）で、day-fileは書き換えられない。
  const doneEntry = (await dbMod.getVaultOutboxEntry(entry.id))!;
  const second = await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), doneEntry);
  assert.equal(second.status, "done");
  assert.equal(vault.get(path), crlfContent, "day-file自体は書き換えられない（no-op）");
  // 修正前は、decideAndProjectMemoryRegistryがno-opのfinalContent（実ファイルの生の
  // CRLFテキスト）をそのままハッシュして登録し直すため、基準がLF正規化形から
  // 生ハッシュへ置き換わる（N-2と同型の汚染：以降の保存がneeds-resyncで拒否される）。
  assert.equal(registeredHash(), vaultMod.hashVaultText(lfContent), "Registryの基準はLF正規化形のまま保たれる");
  assert.notEqual(registeredHash(), vaultMod.hashVaultText(crlfContent), "生ハッシュが基準になってはならない");
});

test("Projection Memory C: day-fileに未知member Xがある状態でAを追加しても、Xが保持される", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-04-03";
  const x = memory("mem-c-x", day, { createdAt: `${day}T08:00:00.000Z` }); // IndexedDBには存在しない未知member
  vault.put(memoryDayPath(day), markdownMod.serializeMemoryDayFile([x]));
  const a = memory("mem-c-a", day, { createdAt: `${day}T09:00:00.000Z` });
  const entry = await seedMemoryCanonical(a);
  const result = await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), entry);
  assert.equal(result.status, "done");
  const members = markdownMod.parseMemoryDayFile(vault.get(memoryDayPath(day))!);
  assert.equal(members.length, 2);
  assert.ok(members.some((m) => m.id === x.id), "未知member Xは削除されない");
  assert.ok(members.some((m) => m.id === a.id));
});

test("Projection Memory D: 既存A・未知Xがある状態でAが正当に更新（メタデータのみ変化）されても、Xは保持されAだけ更新される", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-04-04";
  const aOld = memory("mem-d-a", day, { createdAt: `${day}T09:00:00.000Z`, updatedAt: `${day}T09:00:00.000Z` });
  const x = memory("mem-d-x", day, { createdAt: `${day}T08:00:00.000Z` });
  vault.put(memoryDayPath(day), markdownMod.serializeMemoryDayFile([x]));
  assert.equal((await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), await seedMemoryCanonical(aOld))).status, "done"); // Tsumugiが書いた版としてRegistryに記録される
  const aNew: MemoryObject = { ...aOld, summary: "更新後の要約", updatedAt: `${day}T09:05:00.000Z` };
  const entry = await seedMemoryCanonical(aNew);
  const result = await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), entry);
  assert.equal(result.status, "done");
  const members = markdownMod.parseMemoryDayFile(vault.get(memoryDayPath(day))!);
  assert.equal(members.length, 2);
  assert.ok(members.some((m) => m.id === x.id), "未知member Xは保持される");
  const updated = members.find((m) => m.id === aNew.id)!;
  assert.equal(updated.summary, "更新後の要約");
});

test("Projection Memory E: A/B/X共存の状態でAだけprojectionしても、B/Xは完全に保持される", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-04-05";
  const a = memory("mem-e-a", day, { createdAt: `${day}T09:00:00.000Z` });
  const b = memory("mem-e-b", day, { createdAt: `${day}T09:01:00.000Z` });
  const x = memory("mem-e-x", day, { createdAt: `${day}T08:00:00.000Z` }); // 未知member
  vault.put(memoryDayPath(day), markdownMod.serializeMemoryDayFile([x, a, b]));
  const entry = await seedMemoryCanonical(a); // IndexedDB canonicalはaと同一内容
  const result = await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), entry);
  assert.equal(result.status, "done");
  const members = markdownMod.parseMemoryDayFile(vault.get(memoryDayPath(day))!);
  assert.equal(members.length, 3);
  assert.ok(members.some((m) => m.id === b.id), "Bは完全に保持される");
  assert.ok(members.some((m) => m.id === x.id), "未知member Xも完全に保持される");
});

test("Projection Memory F: 同じdayのA/Bを順番にprojectionすると、両方がday-fileに残る（先のmemberが消えない）", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-04-06";
  const a = memory("mem-f-a", day, { createdAt: `${day}T09:00:00.000Z` });
  const b = memory("mem-f-b", day, { createdAt: `${day}T09:01:00.000Z` });
  const entryA = await seedMemoryCanonical(a);
  const entryB = await seedMemoryCanonical(b);
  const resultA = await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), entryA);
  assert.equal(resultA.status, "done");
  const resultB = await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), entryB);
  assert.equal(resultB.status, "done");
  const members = markdownMod.parseMemoryDayFile(vault.get(memoryDayPath(day))!);
  assert.equal(members.length, 2);
  assert.ok(members.some((m) => m.id === a.id));
  assert.ok(members.some((m) => m.id === b.id));
});

// ===========================================================================
// G：同一day-fileへの並行(相当)projectionでlost updateが起きない（lock必須）
// ===========================================================================

test("Projection Memory G: 同一day-fileへの並行(相当)projectionでlost updateが起きない", async () => {
  const vault = new FakeVault();
  vault.delayPaths.add("Memories");
  const day = "2026-04-07";
  vault.delayPaths.add(memoryDayPath(day));
  seedVaultIdentityFile(vault);
  const a = memory("mem-g-a", day, { createdAt: `${day}T09:00:00.000Z` });
  const b = memory("mem-g-b", day, { createdAt: `${day}T09:01:00.000Z` });
  const entryA = await seedMemoryCanonical(a);
  const entryB = await seedMemoryCanonical(b);

  const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { value: { locks: new FakeLockManager() }, configurable: true, writable: true });
  try {
    const [resultA, resultB] = await Promise.all([
      projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), entryA),
      projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), entryB),
    ]);
    assert.equal(resultA.status, "done");
    assert.equal(resultB.status, "done");
  } finally {
    if (originalNavigatorDescriptor) Object.defineProperty(globalThis, "navigator", originalNavigatorDescriptor);
  }

  const members = markdownMod.parseMemoryDayFile(vault.get(memoryDayPath(day))!);
  assert.equal(members.length, 2, "lockにより、並行実行でも両方のmemberが失われず残っている");
  assert.ok(members.some((m) => m.id === a.id));
  assert.ok(members.some((m) => m.id === b.id));
});

// ===========================================================================
// H/I/J：restart・kill耐性（Conversationと同じ考え方をmember単位に適用）
// ===========================================================================

test("Projection Memory H: day-file write直後にkillしても、restartでsame判定され、残りのprojectionが完了してdoneになる", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-04-08";
  const a = memory("mem-h-a", day);
  const entry = await seedMemoryCanonical(a);
  vault.writeShouldFail.add(memoryShardPathFor(day)); // day-fileの直後、Registry writeでkill相当
  const first = await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), entry);
  assert.equal(first.status, "pending");
  assert.equal(vault.get(memoryDayPath(day)), markdownMod.serializeMemoryDayFile([a]), "day-fileは既に正しく書けている");
  vault.writeShouldFail.delete(memoryShardPathFor(day));
  const writesBefore = vault.writeCount;
  const second = await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), (await dbMod.getVaultOutboxEntry(entry.id))!);
  assert.equal(second.status, "done");
  assert.equal(vault.get(memoryDayPath(day)), markdownMod.serializeMemoryDayFile([a]), "day-fileは再書き込みされていない（no-op）");
  assert.ok(vault.writeCount > writesBefore, "Registry/index/Historyは書かれている");
});

test("Projection Memory I: Registry write直後にkillしても、restartでrepair/no-opしてdoneになる", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-04-09";
  const a = memory("mem-i-a", day);
  const entry = await seedMemoryCanonical(a);
  vault.writeShouldFail.add(".tsumugi/index.json"); // Registryの直後、index writeでkill相当
  const first = await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), entry);
  assert.equal(first.status, "pending");
  const shard = JSON.parse(vault.get(memoryShardPathFor(day))!);
  assert.equal(shard.records[vaultMod.dayFileRegistryKey(day)], memoryDayPath(day), "Registryは既に正しい");
  vault.writeShouldFail.delete(".tsumugi/index.json");
  const second = await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), (await dbMod.getVaultOutboxEntry(entry.id))!);
  assert.equal(second.status, "done");
});

test("Projection Memory J: History/index write直後にkillしても、restartでdoneになる", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-04-10";
  const a = memory("mem-j-a", day);
  const entry = await seedMemoryCanonical(a);
  vault.writeShouldFail.add(monthPath(day)); // indexの直後、History writeでkill相当
  const first = await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), entry);
  assert.equal(first.status, "pending");
  const index = JSON.parse(vault.get(".tsumugi/index.json")!);
  assert.equal(index[a.id], memoryDayPath(day), "indexは既に正しい");
  vault.writeShouldFail.delete(monthPath(day));
  const second = await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), (await dbMod.getVaultOutboxEntry(entry.id))!);
  assert.equal(second.status, "done");
});

// ===========================================================================
// K/L：Registry memberIds/memberHashesの修復（未知member分も含む）
// ===========================================================================

test("Projection Memory K: RegistryのmemberIds/memberHashesが欠落・不整合でも、day-file実体から再構築される", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-04-11";
  const a = memory("mem-k-a", day);
  const path = memoryDayPath(day);
  vault.put(path, markdownMod.serializeMemoryDayFile([a]));
  const registryKey = vaultMod.dayFileRegistryKey(day);
  const bucket = vaultMod.vaultRegistryBucketOf(registryKey);
  vault.put(memoryShardPathFor(day), JSON.stringify({
    schemaVersion: 1, bucket, records: { [registryKey]: path },
    files: { [path]: { recordType: "memory-day", mtime: 1, size: 1, contentHash: "stale-hash", status: "ok" } }, // memberIds/memberHashes欠落
  }));
  const entry = await seedMemoryCanonical(a);
  const result = await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), entry);
  assert.equal(result.status, "done");
  const shard = JSON.parse(vault.get(memoryShardPathFor(day))!);
  assert.deepEqual(shard.files[path].memberIds, [a.id]);
  assert.equal(shard.files[path].memberHashes[a.id], vaultMod.hashVaultText(markdownMod.memoryObjectToMarkdown(a)));
});

test("Projection Memory L: 未知memberのRegistry情報も、day-fileの最終実体から再構築される", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-04-12";
  const a = memory("mem-l-a", day, { createdAt: `${day}T09:00:00.000Z` });
  const x = memory("mem-l-x", day, { createdAt: `${day}T08:00:00.000Z` }); // 未知member
  const path = memoryDayPath(day);
  vault.put(path, markdownMod.serializeMemoryDayFile([x, a]));
  // Registry自体が丸ごと無い状態から始める。
  const entry = await seedMemoryCanonical(a);
  const result = await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), entry);
  assert.equal(result.status, "done");
  const shard = JSON.parse(vault.get(memoryShardPathFor(day))!);
  const registryKey = vaultMod.dayFileRegistryKey(day);
  assert.deepEqual(new Set(shard.files[path].memberIds), new Set([a.id, x.id]), "未知member Xのidもmemberリストに含まれる");
  assert.equal(shard.files[path].memberHashes[x.id], vaultMod.hashVaultText(markdownMod.memoryObjectToMarkdown(x)), "未知member Xのhashも再構築される");
  assert.equal(shard.records[registryKey], path);
});

// ===========================================================================
// M/N：conflict・unreadable
// ===========================================================================

test("Projection Memory M: 対象memberが真の外部conflictの場合はheldになり、同じday-fileの他memberは変更されない", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-04-13";
  const aCanonical = memory("mem-m-a", day, { createdAt: `${day}T09:00:00.000Z`, content: "元の内容" });
  const aExternallyEdited: MemoryObject = { ...aCanonical, content: "外部で書き換えられた内容" }; // content不一致＝正当な後継と認められない
  const y = memory("mem-m-y", day, { createdAt: `${day}T08:00:00.000Z` });
  const path = memoryDayPath(day);
  vault.put(path, markdownMod.serializeMemoryDayFile([y, aExternallyEdited]));
  const entry = await seedMemoryCanonical(aCanonical);
  const result = await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), entry);
  assert.equal(result.status, "held");
  const members = markdownMod.parseMemoryDayFile(vault.get(path)!);
  assert.equal(members.length, 2, "書き込みは一切行われない（他memberも変化しない）");
  const stillA = members.find((m) => m.id === aCanonical.id)!;
  assert.equal(stillA.content, "外部で書き換えられた内容", "外部データは上書きされない");
  const stillY = members.find((m) => m.id === y.id)!;
  assert.equal(stillY.content, y.content, "Yは一切変更されない");
});

test("Projection Memory N: day-fileがunreadable（parse不能）な場合はheldになり、上書きしない", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-04-14";
  const a = memory("mem-n-a", day);
  vault.put(memoryDayPath(day), "not a tsumugi memory day-file at all, no frontmatter");
  const entry = await seedMemoryCanonical(a);
  const result = await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), entry);
  assert.equal(result.status, "held");
  assert.equal(vault.get(memoryDayPath(day)), "not a tsumugi memory day-file at all, no frontmatter");
});

// ===========================================================================
// O：同一day-fileに安全なmemberとconflictなmemberが混在する場合のisolation policy
// ===========================================================================

test("Projection Memory O: 同一day-file内でAが安全・Bがconflictでも、Aは独立してrepairされ、Bのconflictに引きずられない（member単位のpartial repair）", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-04-15";
  const bOnDisk = memory("mem-o-b", day, { createdAt: `${day}T08:00:00.000Z`, content: "Bの元の内容" });
  const bCanonical: MemoryObject = { ...bOnDisk, content: "Bの外部と食い違う内容変更" };
  const path = memoryDayPath(day);
  vault.put(path, markdownMod.serializeMemoryDayFile([bOnDisk])); // day-fileにはまだBだけ（外部版）
  const aCanonical = memory("mem-o-a", day, { createdAt: `${day}T09:00:00.000Z` }); // day-fileには未登場＝安全にappendできる

  const entryA = await seedMemoryCanonical(aCanonical);
  const entryB = await seedMemoryCanonical(bCanonical);

  // 採用したisolation policy：day-file単位で一律holdにはしない。安全なAは
  // 独立してrepairされ、conflictなBだけがheldのまま残る（read-modify-write +
  // final verifyをmember単位で行うため、Aの処理はBの内容を一切判定しない）。
  const resultA = await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), entryA);
  assert.equal(resultA.status, "done", "Aは他memberのconflictに妨げられず収束する");

  const resultB = await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), entryB);
  assert.equal(resultB.status, "held", "Bは真のconflictとしてheldのまま");

  const members = markdownMod.parseMemoryDayFile(vault.get(path)!);
  assert.equal(members.length, 2);
  assert.ok(members.some((m) => m.id === aCanonical.id), "Aは追加されている");
  const stillB = members.find((m) => m.id === bOnDisk.id)!;
  assert.equal(stillB.content, "Bの元の内容", "Bの外部データは一切上書きされない");
});

// ===========================================================================
// P/Q/R：outbox doneの信用しすぎ防止・baseline null・冪等性
// ===========================================================================

test("Projection Memory P: outboxがdoneだが対象memberがday-fileから消えている場合、検出して再度追加しdoneになる", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-04-16";
  const a = memory("mem-p-a", day);
  const entry = await seedMemoryCanonical(a);
  const first = await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), entry);
  assert.equal(first.status, "done");
  // outboxはdoneのまま、day-file実体だけを（Aを含まない）空の状態に書き換える（例：将来の破損シナリオを模す）。
  vault.put(memoryDayPath(day), "");
  const doneEntry = (await dbMod.getVaultOutboxEntry(entry.id))!;
  assert.equal(doneEntry.status, "done", "outboxは（実体の変化を知らないまま）doneのまま");
  const result = await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), doneEntry);
  assert.equal(result.status, "done", "outboxのdoneを信用せず、実体を検証して再修復する");
  const members = markdownMod.parseMemoryDayFile(vault.get(memoryDayPath(day))!);
  assert.ok(members.some((m) => m.id === a.id));
});

test("Projection Memory Q: baseline（registry-meta.json）が一切無くても正常にprojectionされる", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  assert.equal(vault.get(".tsumugi/registry-meta.json"), undefined);
  const day = "2026-04-17";
  const a = memory("mem-q-a", day);
  const entry = await seedMemoryCanonical(a);
  const result = await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), entry);
  assert.equal(result.status, "done", "baseline未確立を一切参照しない");
});

test("Projection Memory R: projection完了後にもう一度reconcileしても完全no-opで、duplicateが生じない", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-04-18";
  const a = memory("mem-r-a", day);
  const entry = await seedMemoryCanonical(a);
  const first = await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), entry);
  assert.equal(first.status, "done");
  const doneEntry = (await dbMod.getVaultOutboxEntry(entry.id))!;
  const writesBefore = vault.writeCount;
  const second = await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), doneEntry);
  assert.equal(second.status, "done");
  assert.equal(vault.writeCount, writesBefore, "duplicateを作らない（何も書かない）");
  const members = markdownMod.parseMemoryDayFile(vault.get(memoryDayPath(day))!);
  assert.equal(members.length, 1);
});

// ===========================================================================
// reconcilePendingMemories（startup reconcile、library単体。まだ本番未接続）
// ===========================================================================

test("reconcilePendingMemories: pendingなmemory entryだけをまとめて処理する", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-04-19";
  const a = memory("mem-batch-a", day, { createdAt: `${day}T09:00:00.000Z` });
  const b = memory("mem-batch-b", day, { createdAt: `${day}T09:01:00.000Z` });
  await seedMemoryCanonical(a);
  await seedMemoryCanonical(b);
  const result = await projectionMod.reconcilePendingMemories(makeEnv(vault));
  assert.equal(result.done, 2);
  assert.equal(result.pending, 0);
  assert.equal(result.held, 0);
});

// ===========================================================================
// 永久iPhone Memory fixture（Phase 3-6 req 15）
// ===========================================================================

test("Projection Memory iPhone fixture（永久回帰テスト）: migration → Memory Projection reconcileで、A保持/B追加/X保全が収束し、Registryに証拠の無いCは上書きせず保留する", async () => {
  const vault = new FakeVault();
  await dbMod.clearMemoryData();
  const day = "2026-04-20";

  // A：IndexedDBとVaultが完全一致。
  const a = memory("iphone-mem-a", day, { createdAt: `${day}T09:00:00.000Z` });
  // B：IDB-only（day-fileには無い）。
  const b = memory("iphone-mem-b", day, { createdAt: `${day}T09:01:00.000Z` });
  // C：Vaultは旧version、IDBは後継（要約が異なる）。Registryに記録が無く、Vaultの要約が手で直されたものか区別できない。
  const cOld = memory("iphone-mem-c", day, { createdAt: `${day}T09:02:00.000Z`, updatedAt: `${day}T09:02:00.000Z` });
  const cNew: MemoryObject = { ...cOld, summary: "更新後の要約（安全な更新）", updatedAt: `${day}T09:10:00.000Z` };
  // X：Vault-only（IndexedDBに存在しない未知member）。
  const x = memory("iphone-mem-x", day, { createdAt: `${day}T08:00:00.000Z` });

  const path = memoryDayPath(day);
  vault.put(path, markdownMod.serializeMemoryDayFile([x, a, cOld]));

  // RegistryはmemberIds/memberHashesが部分的に欠落した状態（実機で確認された状態を再現）。
  const registryKey = vaultMod.dayFileRegistryKey(day);
  const bucket = vaultMod.vaultRegistryBucketOf(registryKey);
  vault.put(`.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`, JSON.stringify({
    schemaVersion: 1, bucket, records: { [registryKey]: path },
    files: { [path]: { recordType: "memory-day", mtime: 1, size: 1, contentHash: "stale-hash", status: "ok" } }, // memberIds/memberHashes欠落
  }));

  // Historyはstale（Aしか記録されていない）。
  vault.put(monthPath(day), JSON.stringify({
    version: 2, month: day.slice(0, 7),
    days: { [day]: { conversations: [], normalMemories: [{ id: a.id, types: a.types, preview: a.summary, createdAt: a.createdAt, date: a.date }], reflections: [] } },
  }));

  // baselineは一切seedしない（registry-meta.jsonを置かない＝null相当）。

  await dbMod.putMemoryObject(a);
  await dbMod.putMemoryObject(b);
  await dbMod.putMemoryObject(cNew);

  // Vault identityは既にpair済み。
  const identity: VaultIdentityRecord = { id: "current", vaultId: "iphone-mem-vault-id", activeVaultEpoch: 0, registryGeneration: "g1", pairedAt: T, pendingCandidateVaultId: null, updatedAt: T };
  vault.put(".tsumugi/vault-identity.json", JSON.stringify({ vaultId: "iphone-mem-vault-id", createdAt: T }));

  // Production migrationでoutbox化する（Registry不在・baseline null状態でも、safeなmemberはoutbox化される）。
  const migrationResult = await migrationMod.runProductionBootstrapMigration({ root: vault.root(), now: () => T });
  assert.equal(migrationResult.phase, "done");
  assert.equal(migrationResult.memorySummary.bothSame, 1, "A：both-same");
  assert.equal(migrationResult.memorySummary.idbOnly, 1, "B：idb-only");
  assert.equal(migrationResult.memorySummary.legitimateSuccessor, 1, "C：legitimate-successor");
  assert.equal(migrationResult.memorySummary.vaultOnly, 1, "X：Vault-only");
  assert.equal(migrationResult.memorySummary.conflict, 0, "Recovery対象になるconflictは無い");
  assert.deepEqual(migrationResult.memoryVaultOnlyMembers.map((v) => v.id), [x.id]);

  const projEnv: import("./vaultProjection").ProjectionEnv = { root: vault.root(), vaultIdentity: identity, now: () => T };
  for (const m of [a, b]) {
    const entry = await dbMod.getVaultOutboxEntry(`memory:${m.id}`);
    assert.ok(entry, `${m.id}のoutbox entryが無い`);
    const reconcileResult = await projectionMod.reconcileMemoryOutboxEntry(projEnv, entry!);
    assert.equal(reconcileResult.status, "done", `${m.id}がdoneにならなかった: ${JSON.stringify(reconcileResult)}`);
  }
  const cEntry = await dbMod.getVaultOutboxEntry(`memory:${cNew.id}`);
  assert.deepEqual(await projectionMod.reconcileMemoryOutboxEntry(projEnv, cEntry!), { status: "held", reason: "memory-member-edited-conflict" }, "C：証明できないので上書きしない");

  // 最終状態の確認：A保持・B追加・C（Vaultの版のまま）・X保全のすべてが揃っている。
  const finalMembers = markdownMod.parseMemoryDayFile(vault.get(path)!);
  assert.equal(finalMembers.length, 4, "X/A/B/Cの4件が最終的に揃う");
  assert.ok(finalMembers.some((m) => m.id === x.id), "X：Vault-onlyは最後まで保全される");
  assert.ok(finalMembers.some((m) => m.id === a.id), "A：保持される");
  assert.ok(finalMembers.some((m) => m.id === b.id), "B：新規追加される");
  const finalC = finalMembers.find((m) => m.id === cNew.id)!;
  assert.equal(finalC.summary, cOld.summary, "C：Vaultの版が残る");
  assert.equal((await dbMod.getMemoryObject(cNew.id))!.summary, "更新後の要約（安全な更新）", "C：端末の版も残る");

  const finalShard = JSON.parse(vault.get(`.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`)!);
  assert.deepEqual(new Set(finalShard.files[path].memberIds), new Set([x.id, a.id, b.id, cNew.id]), "Registryはfinal実体から修復される");

  const finalMonth = JSON.parse(vault.get(monthPath(day))!);
  const historyIds = finalMonth.days[day].normalMemories.map((r: { id: string }) => r.id);
  assert.deepEqual(new Set(historyIds), new Set([x.id, a.id, b.id, cNew.id]), "Historyも最終実体から修復される");

  for (const m of [a, b]) {
    const entry = await dbMod.getVaultOutboxEntry(`memory:${m.id}`);
    assert.equal(entry!.status, "done", "他の記録はCに止められない");
  }
});

// ===========================================================================
// Reflection / Source Projection（Phase 3-7）
// ===========================================================================

type Source = import("./types").Source;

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
async function seedReflectionCanonical(r: MemoryObject): Promise<VaultOutboxEntry> {
  return dbMod.putMemoryObjectWithOutbox(r, "reflection");
}
const reflectionPath = (r: MemoryObject) => `Memories/${vaultMod.fileNameFor(r.id, r.date)}`;

function source(id: string, overrides: Partial<Source> = {}): Source {
  return { id, sourceType: "note" as Source["sourceType"], title: `タイトル-${id}`, content: `内容-${id}`, createdAt: T, updatedAt: T, ...overrides } as Source;
}
async function seedSourceCanonical(s: Source): Promise<VaultOutboxEntry> {
  return dbMod.putSourceWithOutbox(s);
}
const sourcePath = (s: Source) => `Sources/${vaultMod.fileNameFor(s.id, s.createdAt)}`;

// ---------------------------------------------------------------------------
// Reflection A〜L
// ---------------------------------------------------------------------------

test("Projection Reflection A: Vault実体が何も無い状態から、Markdown/Registry/index/Historyすべてを生成してdoneになる", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-05-01";
  const r = reflection("refl-a-1", day);
  const entry = await seedReflectionCanonical(r);
  const result = await projectionMod.reconcileReflectionOutboxEntry(makeEnv(vault), entry);
  assert.equal(result.status, "done");
  const path = reflectionPath(r);
  assert.equal(vault.get(path), markdownMod.memoryObjectToMarkdown(r));
  const shard = JSON.parse(vault.get(shardPath(r.id))!);
  assert.equal(shard.records[r.id], path);
  assert.deepEqual(shard.files[path].memberIds, [r.id]);
  const index = JSON.parse(vault.get(".tsumugi/index.json")!);
  assert.equal(index[r.id], path);
  const month = JSON.parse(vault.get(monthPath(day))!);
  assert.ok(month.days[day].reflections.some((row: { id: string }) => row.id === r.id));
});

test("Projection Reflection B: 既に同一内容が書かれている場合はno-opでdoneになる（重複write無し）", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-05-02";
  const r = reflection("refl-b-1", day);
  const entry = await seedReflectionCanonical(r);
  const first = await projectionMod.reconcileReflectionOutboxEntry(makeEnv(vault), entry);
  assert.equal(first.status, "done");
  const doneEntry = (await dbMod.getVaultOutboxEntry(entry.id))!;
  const writesBefore = vault.writeCount;
  const second = await projectionMod.reconcileReflectionOutboxEntry(makeEnv(vault), doneEntry);
  assert.equal(second.status, "done");
  assert.equal(vault.writeCount, writesBefore, "既に正しいため何も書き込まれない");
});

test("Projection Reflection B2: 「関連：」セクションの無い旧形式ファイルはno-opのままdoneになり、Registry hashは実ファイルを指す", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-05-02";
  const r = reflection("refl-b2-1", day, { keywords: ["銭湯"] });
  const path = reflectionPath(r);
  const legacy = markdownMod.memoryObjectToMarkdownWithoutRelatedLinks(r);
  vault.put(path, legacy);
  const entry = await seedReflectionCanonical(r);
  const result = await projectionMod.reconcileReflectionOutboxEntry(makeEnv(vault), entry);
  assert.equal(result.status, "done", "形式の版の違いだけでpending/heldにならない");
  assert.equal(vault.get(path), legacy, "旧形式ファイルは書き換えない");
  const shard = JSON.parse(vault.get(shardPath(r.id))!);
  assert.equal(shard.files[path].contentHash, vaultMod.hashVaultText(legacy), "Registry hashは実ファイルのhash");
  // 再実行してもdoneのまま（保留が解けない状態にならない）
  const second = await projectionMod.reconcileReflectionOutboxEntry(makeEnv(vault), (await dbMod.getVaultOutboxEntry(entry.id))!);
  assert.equal(second.status, "done");
  assert.equal(vault.get(path), legacy);
});

test("Projection Reflection B3: 本文にCRLFを含む記録でもRegistry hashの正規化が記録・検証で一致しdoneになる", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-05-02";
  const r = reflection("refl-b3-1", day, { content: "一行目\r\n二行目" });
  const entry = await seedReflectionCanonical(r);
  const result = await projectionMod.reconcileReflectionOutboxEntry(makeEnv(vault), entry);
  assert.equal(result.status, "done");
  const path = reflectionPath(r);
  const shard = JSON.parse(vault.get(shardPath(r.id))!);
  assert.equal(shard.files[path].contentHash, vaultMod.hashVaultText(vault.get(path)!.replace(/\r\n/g, "\n")));
});

test("Projection Reflection C: 正当な後継（summaryのみ変化、MemoryObjectとしてのlegitimate successor判定を再利用）はMarkdownが更新されてdoneになる", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-05-03";
  const r1 = reflection("refl-c-1", day);
  const entry1 = await seedReflectionCanonical(r1);
  const first = await projectionMod.reconcileReflectionOutboxEntry(makeEnv(vault), entry1);
  assert.equal(first.status, "done");
  const r2: MemoryObject = { ...r1, summary: "更新後の要約", updatedAt: `${day}T09:05:00.000Z` };
  const entry2 = await seedReflectionCanonical(r2);
  const second = await projectionMod.reconcileReflectionOutboxEntry(makeEnv(vault), entry2);
  assert.equal(second.status, "done");
  const path = reflectionPath(r1);
  assert.equal(vault.get(path), markdownMod.memoryObjectToMarkdown(r2));
});

test("Projection Reflection D: 外部内容と食い違う場合はheldになり、外部データを上書きしない", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-05-04";
  const r = reflection("refl-d-1", day);
  const path = reflectionPath(r);
  const externallyEdited = markdownMod.memoryObjectToMarkdown({ ...r, content: "外部で書き換えられた内容" });
  vault.put(path, externallyEdited);
  const entry = await seedReflectionCanonical(r);
  const result = await projectionMod.reconcileReflectionOutboxEntry(makeEnv(vault), entry);
  assert.equal(result.status, "held");
  assert.equal(vault.get(path), externallyEdited);
});

test("Projection Reflection E: Markdown unreadable（parse不能）はheldになり、上書きしない", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-05-05";
  const r = reflection("refl-e-1", day);
  const path = reflectionPath(r);
  vault.put(path, "not a tsumugi markdown at all");
  const entry = await seedReflectionCanonical(r);
  const result = await projectionMod.reconcileReflectionOutboxEntry(makeEnv(vault), entry);
  assert.equal(result.status, "held");
  assert.equal(vault.get(path), "not a tsumugi markdown at all");
});

test("Projection Reflection F: Vault identity mismatchはheldになり、1byteもwriteしない", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault, "a-totally-different-vault-id");
  const r = reflection("refl-f-1", "2026-05-06");
  const entry = await seedReflectionCanonical(r);
  const writesBefore = vault.writeCount;
  const result = await projectionMod.reconcileReflectionOutboxEntry(makeEnv(vault), entry);
  assert.equal(result.status, "held");
  assert.equal(vault.writeCount, writesBefore);
});

test("Projection Reflection G: Markdown write直後にkillしても、restartでsame判定され残りが完了しdoneになる", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-05-07";
  const r = reflection("refl-g-1", day);
  const path = reflectionPath(r);
  const entry = await seedReflectionCanonical(r);
  vault.writeShouldFail.add(shardPath(r.id));
  const first = await projectionMod.reconcileReflectionOutboxEntry(makeEnv(vault), entry);
  assert.equal(first.status, "pending");
  assert.equal(vault.get(path), markdownMod.memoryObjectToMarkdown(r));
  vault.writeShouldFail.delete(shardPath(r.id));
  const second = await projectionMod.reconcileReflectionOutboxEntry(makeEnv(vault), (await dbMod.getVaultOutboxEntry(entry.id))!);
  assert.equal(second.status, "done");
});

test("Projection Reflection H: Registry write直後にkillしても、restartでdoneになる", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-05-08";
  const r = reflection("refl-h-1", day);
  const entry = await seedReflectionCanonical(r);
  vault.writeShouldFail.add(".tsumugi/index.json");
  const first = await projectionMod.reconcileReflectionOutboxEntry(makeEnv(vault), entry);
  assert.equal(first.status, "pending");
  vault.writeShouldFail.delete(".tsumugi/index.json");
  const second = await projectionMod.reconcileReflectionOutboxEntry(makeEnv(vault), (await dbMod.getVaultOutboxEntry(entry.id))!);
  assert.equal(second.status, "done");
});

test("Projection Reflection I: index write直後（History前）にkillしても、restartでdoneになる", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-05-09";
  const r = reflection("refl-i-1", day);
  const entry = await seedReflectionCanonical(r);
  vault.writeShouldFail.add(monthPath(day));
  const first = await projectionMod.reconcileReflectionOutboxEntry(makeEnv(vault), entry);
  assert.equal(first.status, "pending");
  vault.writeShouldFail.delete(monthPath(day));
  const second = await projectionMod.reconcileReflectionOutboxEntry(makeEnv(vault), (await dbMod.getVaultOutboxEntry(entry.id))!);
  assert.equal(second.status, "done");
});

test("Projection Reflection J: outboxがdoneだがRegistryが欠落している場合、検出して修復しdoneになる", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-05-10";
  const r = reflection("refl-j-1", day);
  const entry = await seedReflectionCanonical(r);
  const first = await projectionMod.reconcileReflectionOutboxEntry(makeEnv(vault), entry);
  assert.equal(first.status, "done");
  vault.delete(shardPath(r.id));
  const doneEntry = (await dbMod.getVaultOutboxEntry(entry.id))!;
  const result = await projectionMod.reconcileReflectionOutboxEntry(makeEnv(vault), doneEntry);
  assert.equal(result.status, "done");
  const shard = JSON.parse(vault.get(shardPath(r.id))!);
  assert.equal(shard.records[r.id], reflectionPath(r));
});

test("Projection Reflection K: projection完了後にもう一度reconcileしても完全no-opで、duplicateが生じない", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-05-11";
  const r = reflection("refl-k-1", day);
  const entry = await seedReflectionCanonical(r);
  const first = await projectionMod.reconcileReflectionOutboxEntry(makeEnv(vault), entry);
  assert.equal(first.status, "done");
  const doneEntry = (await dbMod.getVaultOutboxEntry(entry.id))!;
  const writesBefore = vault.writeCount;
  const second = await projectionMod.reconcileReflectionOutboxEntry(makeEnv(vault), doneEntry);
  assert.equal(second.status, "done");
  assert.equal(vault.writeCount, writesBefore);
});

test("reconcilePendingReflections: pendingなreflection entryだけをまとめて処理する", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const r1 = reflection("refl-batch-1", "2026-05-12");
  const r2 = reflection("refl-batch-2", "2026-05-12");
  await seedReflectionCanonical(r1);
  await seedReflectionCanonical(r2);
  const result = await projectionMod.reconcilePendingReflections(makeEnv(vault));
  assert.equal(result.done, 2);
  assert.equal(result.pending, 0);
  assert.equal(result.held, 0);
});

// ---------------------------------------------------------------------------
// Source A〜J
// ---------------------------------------------------------------------------

test("Projection Source A: Vault実体が何も無い状態から、Markdown/Registry/indexを生成してdoneになる（Historyは対象外）", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const s = source("src-a-1");
  const entry = await seedSourceCanonical(s);
  const result = await projectionMod.reconcileSourceOutboxEntry(makeEnv(vault), entry);
  assert.equal(result.status, "done");
  const path = sourcePath(s);
  assert.equal(vault.get(path), markdownMod.sourceToMarkdown(s));
  const shard = JSON.parse(vault.get(shardPath(s.id))!);
  assert.equal(shard.records[s.id], path);
  const index = JSON.parse(vault.get(".tsumugi/index.json")!);
  assert.equal(index[s.id], path);
  assert.equal(vault.get(monthPath(s.createdAt.slice(0, 10))), undefined, "SourceはHistory対象外——月ファイルは一切作られない");
});

test("Projection Source B: 既に同一内容が書かれている場合はno-opでdoneになる（重複write無し）", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const s = source("src-b-1");
  const entry = await seedSourceCanonical(s);
  const first = await projectionMod.reconcileSourceOutboxEntry(makeEnv(vault), entry);
  assert.equal(first.status, "done");
  const doneEntry = (await dbMod.getVaultOutboxEntry(entry.id))!;
  const writesBefore = vault.writeCount;
  const second = await projectionMod.reconcileSourceOutboxEntry(makeEnv(vault), doneEntry);
  assert.equal(second.status, "done");
  assert.equal(vault.writeCount, writesBefore);
});

test("Projection Source C: 同版で内容が食い違う場合（successorでない）はheldになり、外部データを上書きしない", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const s = source("src-c-1");
  const path = sourcePath(s);
  const externallyEdited = markdownMod.sourceToMarkdown({ ...s, content: "外部で書き換えられた内容" });
  vault.put(path, externallyEdited);
  const entry = await seedSourceCanonical(s);
  const result = await projectionMod.reconcileSourceOutboxEntry(makeEnv(vault), entry);
  assert.equal(result.status, "held");
  assert.equal(vault.get(path), externallyEdited);
});

test("Projection Source D: Markdown unreadable（parse不能、parseSourceMarkdownの例外がnullへ変換される）はheldになり、上書きしない", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const s = source("src-d-1");
  const path = sourcePath(s);
  vault.put(path, "not a tsumugi markdown at all");
  const entry = await seedSourceCanonical(s);
  const result = await projectionMod.reconcileSourceOutboxEntry(makeEnv(vault), entry);
  assert.equal(result.status, "held");
  assert.equal(vault.get(path), "not a tsumugi markdown at all");
});

test("Projection Source E: Vault identity mismatchはheldになり、1byteもwriteしない", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault, "a-totally-different-vault-id");
  const s = source("src-e-1");
  const entry = await seedSourceCanonical(s);
  const writesBefore = vault.writeCount;
  const result = await projectionMod.reconcileSourceOutboxEntry(makeEnv(vault), entry);
  assert.equal(result.status, "held");
  assert.equal(vault.writeCount, writesBefore);
});

test("Projection Source F: Markdown write直後にkillしても、restartでsame判定され残りが完了しdoneになる", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const s = source("src-f-1");
  const path = sourcePath(s);
  const entry = await seedSourceCanonical(s);
  vault.writeShouldFail.add(shardPath(s.id));
  const first = await projectionMod.reconcileSourceOutboxEntry(makeEnv(vault), entry);
  assert.equal(first.status, "pending");
  assert.equal(vault.get(path), markdownMod.sourceToMarkdown(s));
  vault.writeShouldFail.delete(shardPath(s.id));
  const second = await projectionMod.reconcileSourceOutboxEntry(makeEnv(vault), (await dbMod.getVaultOutboxEntry(entry.id))!);
  assert.equal(second.status, "done");
});

test("Projection Source G: Registry write直後にkillしても、restartでdoneになる", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const s = source("src-g-1");
  const entry = await seedSourceCanonical(s);
  vault.writeShouldFail.add(".tsumugi/index.json");
  const first = await projectionMod.reconcileSourceOutboxEntry(makeEnv(vault), entry);
  assert.equal(first.status, "pending");
  vault.writeShouldFail.delete(".tsumugi/index.json");
  const second = await projectionMod.reconcileSourceOutboxEntry(makeEnv(vault), (await dbMod.getVaultOutboxEntry(entry.id))!);
  assert.equal(second.status, "done");
});

test("Projection Source H: outboxがdoneだがRegistryが欠落している場合、検出して修復しdoneになる", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const s = source("src-h-1");
  const entry = await seedSourceCanonical(s);
  const first = await projectionMod.reconcileSourceOutboxEntry(makeEnv(vault), entry);
  assert.equal(first.status, "done");
  vault.delete(shardPath(s.id));
  const doneEntry = (await dbMod.getVaultOutboxEntry(entry.id))!;
  const result = await projectionMod.reconcileSourceOutboxEntry(makeEnv(vault), doneEntry);
  assert.equal(result.status, "done");
});

test("Projection Source I: projection完了後にもう一度reconcileしても完全no-opで、duplicateが生じない", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const s = source("src-i-1");
  const entry = await seedSourceCanonical(s);
  const first = await projectionMod.reconcileSourceOutboxEntry(makeEnv(vault), entry);
  assert.equal(first.status, "done");
  const doneEntry = (await dbMod.getVaultOutboxEntry(entry.id))!;
  const writesBefore = vault.writeCount;
  const second = await projectionMod.reconcileSourceOutboxEntry(makeEnv(vault), doneEntry);
  assert.equal(second.status, "done");
  assert.equal(vault.writeCount, writesBefore);
});


// ---------------------------------------------------------------------------
// 入り口再編・単位2：Source successor / tombstone着地 / Memory sourceId意味比較
// ---------------------------------------------------------------------------

const noteDetail = { format: "note/1", currentMemoryIds: "[]" };

test("Projection Source J: メモ編集（successor＋Registry hash証明あり）は更新されてdoneになる", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const v1 = source("src-j-1", { title: "一行目", content: "  一行目\n旧本文  ", sourceDetail: { ...noteDetail } });
  assert.equal((await projectionMod.reconcileSourceOutboxEntry(makeEnv(vault), await seedSourceCanonical(v1))).status, "done");
  const path = sourcePath(v1);
  assert.equal(vault.get(path), markdownMod.sourceToMarkdown(v1));
  const v2: Source = { ...v1, title: "新しい一行目", content: "新しい一行目\n新本文\n", updatedAt: "2026-03-01T10:00:00.000Z" };
  const entry2 = await seedSourceCanonical(v2);
  const result = await projectionMod.reconcileSourceOutboxEntry(makeEnv(vault), entry2);
  assert.equal(result.status, "done");
  assert.equal(vault.get(path), markdownMod.sourceToMarkdown(v2), "編集後の本文（末尾改行含む）がそのまま着地する");
  const shard = JSON.parse(vault.get(shardPath(v1.id))!);
  assert.equal(shard.files[path].contentHash, vaultMod.hashVaultText(markdownMod.sourceToMarkdown(v2)));
});

test("Projection Source K: 外部編集されたファイルはsuccessorでも上書きせずheld（外部データを失わない）", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const v1 = source("src-k-1", { sourceDetail: { ...noteDetail } });
  assert.equal((await projectionMod.reconcileSourceOutboxEntry(makeEnv(vault), await seedSourceCanonical(v1))).status, "done");
  const path = sourcePath(v1);
  const externallyEdited = markdownMod.sourceToMarkdown({ ...v1, content: "外部で書き換えられた内容" });
  vault.put(path, externallyEdited);
  const v2: Source = { ...v1, content: "端末側の新しい編集", updatedAt: "2026-03-01T10:00:00.000Z" };
  const result = await projectionMod.reconcileSourceOutboxEntry(makeEnv(vault), await seedSourceCanonical(v2));
  assert.equal(result.status, "held");
  assert.equal(vault.get(path), externallyEdited, "外部編集は上書きされない");
});

test("Projection Source L: Registry証明の無い既存ファイルとの差異はsuccessorでもheld（未登録差異を上書きしない）", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const v1 = source("src-l-1", { sourceDetail: { ...noteDetail } });
  const path = sourcePath(v1);
  vault.put(path, markdownMod.sourceToMarkdown(v1)); // ファイルだけあってRegistryが無い
  const v2: Source = { ...v1, content: "端末側の新しい編集", updatedAt: "2026-03-01T10:00:00.000Z" };
  const result = await projectionMod.reconcileSourceOutboxEntry(makeEnv(vault), await seedSourceCanonical(v2));
  assert.equal(result.status, "held");
  assert.equal(vault.get(path), markdownMod.sourceToMarkdown(v1));
});

test("Projection Source M: 既存インポートSourceの外部編集conflictでもデータを失わない", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const v1 = source("src-m-1", { sourceType: "markdown" as Source["sourceType"], sourceDetail: { fileName: "note.md" } });
  assert.equal((await projectionMod.reconcileSourceOutboxEntry(makeEnv(vault), await seedSourceCanonical(v1))).status, "done");
  const path = sourcePath(v1);
  const externallyEdited = markdownMod.sourceToMarkdown({ ...v1, content: "外部エディタで直した本文" });
  vault.put(path, externallyEdited);
  const v2: Source = { ...v1, content: "端末側の版", updatedAt: "2026-03-01T10:00:00.000Z" };
  const result = await projectionMod.reconcileSourceOutboxEntry(makeEnv(vault), await seedSourceCanonical(v2));
  assert.equal(result.status, "held");
  assert.equal(vault.get(path), externallyEdited);
});

test("Projection Source O: 既存インポートSourceの正当な後継（Registry証明あり）は着地する（全Source共通successorで通常更新が壊れない）", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const v1 = source("src-o-1", { sourceType: "markdown" as Source["sourceType"], sourceDetail: { fileName: "note.md" } });
  assert.equal((await projectionMod.reconcileSourceOutboxEntry(makeEnv(vault), await seedSourceCanonical(v1))).status, "done");
  const path = sourcePath(v1);
  const v2: Source = { ...v1, content: "取り込み直した本文", updatedAt: "2026-03-01T10:00:00.000Z" };
  const result = await projectionMod.reconcileSourceOutboxEntry(makeEnv(vault), await seedSourceCanonical(v2));
  assert.equal(result.status, "done");
  assert.equal(vault.get(path), markdownMod.sourceToMarkdown(v2));
});

test("Projection Source N: tombstoneのあるSourceはVaultへ書き戻さない（held・1byteも書かない）", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const s = source("src-n-1", { sourceDetail: { ...noteDetail } });
  const entry = await seedSourceCanonical(s);
  const cur = (await dbMod.readMemoryRepairSettings([dbMod.TOMBSTONES_KEY]))[dbMod.TOMBSTONES_KEY] ?? null;
  const map = cur ? JSON.parse(cur) : {};
  map["source:src-n-1"] = { v: 1, kind: "source", id: "src-n-1", deletedAt: T, vault: "unverified" };
  await dbMod.commitMaintenanceRestore({ memories: [], conversations: [], outbox: [], syncLedger: [], settings: [{ key: dbMod.TOMBSTONES_KEY, expectCurrent: cur, target: JSON.stringify(map) }] });
  try {
    const writesBefore = vault.writeCount;
    const result = await projectionMod.reconcileSourceOutboxEntry(makeEnv(vault), entry);
    assert.deepEqual(result, { status: "held", reason: "source-tombstoned" });
    assert.equal(vault.writeCount, writesBefore);
    assert.equal(vault.get(sourcePath(s)), undefined, "削除済みメモがVaultへ復活しない");
    // legacy writerも同じく拒否する
    await assert.rejects(vaultMod.writeSourceMarkdown(vault.root(), s), /deleted-record-write-refused/);
    assert.equal(vault.get(sourcePath(s)), undefined);
  } finally {
    await dbMod.clearTombstone("source", "src-n-1");
  }
  // tombstoneを外せば通常どおり着地する（pending entryを残さない）
  const after = await projectionMod.reconcileSourceOutboxEntry(makeEnv(vault), (await dbMod.getVaultOutboxEntry(entry.id))!);
  assert.equal(after.status, "done");
  assert.equal(vault.get(sourcePath(s)), markdownMod.sourceToMarkdown(s));
});

test("Legacy Source writer: Registry一致の旧版だけsuccessorで上書きでき、外部編集・未登録差異はconflictで保持する", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  vault.put(".tsumugi/registry-meta.json", JSON.stringify({ schemaVersion: 1, updatedAt: T, lastFullResyncAt: null, baselineEstablishedAt: "2020-01-01T00:00:00.000Z" }));
  const v1 = source("src-legacy-1", { sourceDetail: { ...noteDetail } });
  await dbMod.saveSource(v1); // canonical確定が先（版一致のみ書く）
  await vaultMod.writeSourceMarkdown(vault.root(), v1);
  const path = sourcePath(v1);
  assert.equal(vault.get(path), markdownMod.sourceToMarkdown(v1));
  const v2: Source = { ...v1, content: "編集後の本文", updatedAt: "2026-03-01T10:00:00.000Z" };
  await dbMod.saveSource(v2);
  await vaultMod.writeSourceMarkdown(vault.root(), v2);
  assert.equal(vault.get(path), markdownMod.sourceToMarkdown(v2), "Registry証明のあるsuccessorは着地する");
  // 外部編集後は上書きしない
  const externallyEdited = markdownMod.sourceToMarkdown({ ...v2, content: "外部で書き換えられた内容" });
  vault.put(path, externallyEdited);
  const v3: Source = { ...v2, content: "さらに新しい端末側の編集", updatedAt: "2026-03-01T11:00:00.000Z" };
  await dbMod.saveSource(v3);
  await assert.rejects(vaultMod.writeSourceMarkdown(vault.root(), v3));
  assert.equal(vault.get(path), externallyEdited, "外部編集は保持される");
  // 未登録の既存ファイルとの差異も上書きしない
  const other = source("src-legacy-2", { sourceDetail: { ...noteDetail } });
  const otherPath = sourcePath(other);
  const preExisting = markdownMod.sourceToMarkdown({ ...other, content: "先にあった別内容" });
  vault.put(otherPath, preExisting);
  const otherNew = { ...other, updatedAt: "2026-03-01T10:00:00.000Z" };
  await dbMod.saveSource(otherNew);
  await assert.rejects(vaultMod.writeSourceMarkdown(vault.root(), otherNew));
  assert.equal(vault.get(otherPath), preExisting);
});

test("memoryObjectsSemanticEqual: sourceIdを比較し、複写差だけでは偽不一致にしない", () => {
  const day = "2026-05-20";
  const base = memory("sem-src-1", day);
  const withTop: MemoryObject = { ...base, conversationId: undefined, sourceId: "note-1" };
  const parsed = markdownMod.parseMemoryObjectMarkdown(markdownMod.memoryObjectToMarkdown(withTop))!;
  assert.equal(vaultMod.memoryObjectsSemanticEqual(withTop, parsed), true, "canonical(top-levelのみ)と往復後(複写付き)は同じ");
  const copyOnly: MemoryObject = { ...base, conversationId: undefined, metadata: { ...base.metadata, sourceDetail: { sourceId: "note-1" } } };
  assert.equal(vaultMod.memoryObjectsSemanticEqual(copyOnly, parsed), true, "旧版書き戻し後の複写のみでも同じ帰属");
  const other: MemoryObject = { ...withTop, sourceId: "note-2" };
  assert.equal(vaultMod.memoryObjectsSemanticEqual(withTop, other), false, "帰属が違えば不一致");
  const none: MemoryObject = { ...base, conversationId: undefined };
  assert.equal(vaultMod.memoryObjectsSemanticEqual(withTop, none), false, "帰属の有無は不一致");
  assert.equal(vaultMod.memoryObjectsSemanticEqual(none, markdownMod.parseMemoryObjectMarkdown(markdownMod.memoryObjectToMarkdown(none))!), true, "sourceId無し既存Memoryは従来どおり");
});


test("復元スキャン: note Source（原文・Capture状態）とsourceId付きMemoryが保持される", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const noteSource = source("src-restore-1", {
    title: "見出し", content: "  見出し\n原文のまま  \n\n",
    sourceDetail: { format: "note/1", capturedHash: "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef", currentMemoryIds: '["mem-restore-1"]' },
  });
  vault.put(sourcePath(noteSource), markdownMod.sourceToMarkdown(noteSource));
  const day = "2026-05-21";
  const mem: MemoryObject = { ...memory("mem-restore-1", day), conversationId: undefined, sourceId: "src-restore-1" };
  vault.put(`Memories/${day}.md`, markdownMod.memoryObjectToMarkdown(mem));
  const scan = await vaultMod.scanVaultForRestore(vault.root());
  const scannedSource = scan.sources.find((x) => x.id === "src-restore-1")!;
  assert.ok(scannedSource);
  assert.equal(scannedSource.content, noteSource.content, "先頭・末尾空白と末尾空行が原文のまま復元される");
  assert.deepEqual(scannedSource.sourceDetail, noteSource.sourceDetail);
  const scannedMemory = scan.memoryObjects.find((x) => x.id === "mem-restore-1")!;
  assert.ok(scannedMemory);
  assert.equal(scannedMemory.sourceId, "src-restore-1");
  assert.equal(scannedMemory.metadata.sourceDetail?.sourceId, "src-restore-1");
});

test("reconcilePendingSources: pendingなsource entryだけをまとめて処理する", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const s1 = source("src-batch-1");
  const s2 = source("src-batch-2");
  await seedSourceCanonical(s1);
  await seedSourceCanonical(s2);
  const result = await projectionMod.reconcilePendingSources(makeEnv(vault));
  assert.equal(result.done, 2);
  assert.equal(result.pending, 0);
  assert.equal(result.held, 0);
});

// ---------------------------------------------------------------------------
// Unified Reconcile（reconcilePendingVaultOutbox）
// ---------------------------------------------------------------------------

test("reconcilePendingVaultOutbox: Conversation/Memory/Reflection/Sourceが混在しても、record typeごとに正しくdispatchされ、1件のheldが他を止めない", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);

  const c = conversation("unified-conv-1");
  await seedCanonical(c);

  const day = "2026-05-13";
  const m = memory("unified-mem-1", day);
  await seedMemoryCanonical(m);

  const r = reflection("unified-refl-1", day);
  await seedReflectionCanonical(r);

  // Source側だけ、事前に外部conflictを仕込んでheldになるようにする。
  const sHeld = source("unified-src-held");
  vault.put(sourcePath(sHeld), markdownMod.sourceToMarkdown({ ...sHeld, content: "外部で食い違う内容" }));
  await seedSourceCanonical(sHeld);

  const sOk = source("unified-src-ok");
  await seedSourceCanonical(sOk);

  const result = await projectionMod.reconcilePendingVaultOutbox(makeEnv(vault));

  assert.equal(result.processed, 5);
  assert.equal(result.done, 4, "conversation/memory/reflection/source(ok)の4件がdone");
  assert.equal(result.held, 1, "conflictなsourceだけがheld");
  assert.equal(result.failed, 0);
  assert.equal(result.byRecordType.conversation.done, 1);
  assert.equal(result.byRecordType.memory.done, 1);
  assert.equal(result.byRecordType.reflection.done, 1);
  assert.equal(result.byRecordType.source.done, 1);
  assert.equal(result.byRecordType.source.held, 1);

  // heldになったsourceの外部データは一切変更されていない。
  assert.ok(vault.get(sourcePath(sHeld))?.includes("外部で食い違う内容"));
});

test("no-op Registry uses untouched raw day-file hash, preserving all member metadata", async () => {
  const vault = new FakeVault(); seedVaultIdentityFile(vault);
  const day = "2026-04-29", a = memory("raw-noop-a", day), b = memory("raw-noop-b", day);
  const entry = await seedMemoryCanonical(a);
  const path = memoryDayPath(day);
  const serialized = markdownMod.serializeMemoryDayFile([a, b]);
  const raw = serialized + "\n\n";
  vault.put(path, raw);
  const members = markdownMod.parseMemoryDayFile(raw);
  assert.notEqual(raw, markdownMod.serializeMemoryDayFile(members));
  const hashes = Object.fromEntries(members.map(m => [m.id, vaultMod.hashVaultText(markdownMod.memoryObjectToMarkdown(m))]));
  const key = vaultMod.dayFileRegistryKey(day);
  vault.put(memoryShardPathFor(day), JSON.stringify({ schemaVersion: 1, records: { [key]: path }, files: {
    // mtime/sizeは実shardでは常にある必須field（A-05の厳密な構造検証が前提とする形に合わせる）。
    [path]: { recordType: "memory-day", mtime: 1, size: raw.length, contentHash: vaultMod.hashVaultText(serialized), memberIds: members.map(m => m.id), memberHashes: hashes, status: "ok" },
  } }));
  // Any Markdown write would fail: a passing reconcile proves the no-op branch.
  vault.writeShouldFail.add(path);
  const result = await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), entry);
  assert.equal(result.status, "done");
  assert.equal(vault.get(path), raw);
  const after = JSON.parse(vault.get(memoryShardPathFor(day))!).files[path];
  assert.equal(after.contentHash, vaultMod.hashVaultText(raw));
  assert.notEqual(after.contentHash, vaultMod.hashVaultText(serialized));
  assert.deepEqual(after.memberIds, members.map(m => m.id));
  assert.deepEqual(after.memberHashes, hashes);
});

test("Restored Vault Link version survives done outbox startup reconciliation without Markdown write", async () => {
  const vault = new FakeVault(); seedVaultIdentityFile(vault);
  const day = "2026-04-30", before = memory("restored-link-memory", day), other = memory("restored-link-other", day);
  const link: import("./types").Link = { id:"restore-edge", sourceId:before.id, targetId:other.id, axis:"theme", reason:"reason", strength:0.8, contrast:false, createdBy:"ai-inference", createdAt:"2026-05-01T00:00:00.000Z" };
  other.links = [link];
  const after = { ...before, links:[link], updatedAt:link.createdAt };
  const entry = await seedMemoryCanonical(after);
  assert.equal((await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault),entry)).status,"done");
  await dbMod.putMemoryObject(before); await dbMod.putMemoryObject(other);
  const expected = [dbMod.memoryRepairExpectation(before,after,await dbMod.readMemoryRepairStorage(before.id),T)];
  await dbMod.commitMemoryLinkRestoration([{before,after}],[other],T,false,expected);
  await dbMod.commitMemoryLinkRestoration([{before,after}],[other],T,true,expected);
  const path = memoryDayPath(day), raw = vault.get(path); vault.writeShouldFail.add(path);
  const done = (await dbMod.getVaultOutboxEntry(entry.id))!;
  assert.equal((await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault),done)).status,"done");
  assert.equal(vault.get(path),raw); assert.deepEqual((await dbMod.getMemoryObject(before.id))!.links,[link]);
});


// ===========================================================================
// 起動時の再検証（reconcileDoneVaultOutboxIntegrity）：変更の無い記録に対する不要なI/Oを減らす
// ===========================================================================

async function seedDoneVault(vault: FakeVault, conversations: number, memories: number) {
  seedVaultIdentityFile(vault);
  const convs: Conversation[] = [];
  for (let i = 0; i < conversations; i++) convs.push(conversation(`pass-c-${i}`, { startedAt: `2026-05-${String(1 + (i % 3)).padStart(2, "0")}T09:00:00.000Z` }));
  for (const c of convs) await seedCanonical(c);
  const mems: MemoryObject[] = [];
  for (let i = 0; i < memories; i++) mems.push(memory(`pass-m-${i}`, `2026-06-${String(1 + (i % 3)).padStart(2, "0")}`));
  for (const m of mems) await seedMemoryCanonical(m);
  // the fake IndexedDB is shared by every test in this file: records other tests left behind are settled into this Vault too, so the totals below are measured, not assumed
  await projectionMod.reconcilePendingVaultOutbox(makeEnv(vault));
  await projectionMod.reconcileDoneVaultOutboxIntegrity(makeEnv(vault));
  const total = (await dbMod.getDoneVaultOutboxEntries()).length;
  assert.ok(total >= conversations + memories);
  return { convs, mems, total };
}

test("Pass reuse A: 変更の無い完了済み記録の再検証は、Vaultへ書かず、IndexedDBへも書かず、共有ファイルを重複して読まない", async () => {
  const vault = new FakeVault();
  const N = 12;
  const { total } = await seedDoneVault(vault, N, N);
  const files = new Map([...vault.files].map(([k, f]) => [k, f.content]));
  const outboxBefore = JSON.stringify((await dbMod.getDoneVaultOutboxEntries()).sort((a, b) => a.id.localeCompare(b.id)));
  vault.writeCount = 0; vault.readCount = 0;
  projectionMod.resetProjectionReadStats();
  const result = await projectionMod.reconcileDoneVaultOutboxIntegrity(makeEnv(vault));
  assert.equal(result.done, total);
  assert.equal(result.failed + result.held + result.pending, 0);
  assert.equal(vault.writeCount, 0, "Vaultへ1byteも書かない");
  assert.deepEqual([...vault.files].map(([k, f]) => [k, f.content]), [...files], "Vaultの内容は変わらない");
  assert.equal(JSON.stringify((await dbMod.getDoneVaultOutboxEntries()).sort((a, b) => a.id.localeCompare(b.id))), outboxBefore, "outbox entryは書き換えられない");
  assert.ok(projectionMod.projectionReadStats.idbWritesSkipped >= total, "完了済み・変更なしの結果はIndexedDBへ書かない");
  assert.ok(projectionMod.projectionReadStats.cacheHits > 0);
  // 各ファイルはほぼ1回しか読まれない（記録数ではなくファイル数に比例する）。
  assert.ok(vault.readCount <= vault.files.size + 10, `reads=${vault.readCount} files=${vault.files.size} records=${total}`);
});

test("Pass reuse B: 外部で書き換えられた記録は、記憶された読み取りではなく最新の読み取りで判定され、heldになり上書きされない", async () => {
  const vault = new FakeVault();
  const { convs, total } = await seedDoneVault(vault, 10, 10);
  const target = convs[4];
  const path = `Conversations/${vaultMod.fileNameFor(target.id, target.startedAt)}`;
  const edited = markdownMod.conversationToMarkdown({ ...target, turns: [{ role: "user", content: "外部で書き換えられた", timestamp: T }] });
  vault.put(path, edited);
  const result = await projectionMod.reconcileDoneVaultOutboxIntegrity(makeEnv(vault));
  assert.equal(result.held, 1);
  assert.equal(result.done, total - 1);
  assert.equal(vault.get(path), edited, "外部の内容は上書きしない");
});

test("Pass reuse C: Vaultから消えた記録は、再検証で再生成される（他の記録は書き換えない）", async () => {
  const vault = new FakeVault();
  const { convs, total } = await seedDoneVault(vault, 10, 10);
  const target = convs[7];
  const path = `Conversations/${vaultMod.fileNameFor(target.id, target.startedAt)}`;
  const original = vault.get(path)!;
  vault.delete(path);
  vault.writeCount = 0;
  const result = await projectionMod.reconcileDoneVaultOutboxIntegrity(makeEnv(vault));
  assert.equal(result.done, total);
  assert.equal(vault.get(path), original);
  assert.ok(vault.writeCount >= 1 && vault.writeCount <= 3, `writes=${vault.writeCount}`);
});

test("Pass reuse D: Registryが壊れた／欠けた記録は、記憶された読み取りで「正常」と誤判定されず修復される", async () => {
  const vault = new FakeVault();
  const { convs, total } = await seedDoneVault(vault, 10, 10);
  const target = convs[2];
  vault.delete(shardPath(target.id));
  const result = await projectionMod.reconcileDoneVaultOutboxIntegrity(makeEnv(vault));
  assert.equal(result.done, total);
  const shard = JSON.parse(vault.get(shardPath(target.id))!);
  assert.ok(shard.records[target.id], "Registryが復元されている");
});

test("Pass reuse E: 途中の記録の書き込みが失敗しても、他の記録の判定は続き、失敗した記録はpendingのまま残る（doneにしない）", async () => {
  const vault = new FakeVault();
  const { convs, total } = await seedDoneVault(vault, 10, 10);
  const target = convs[3];
  const path = `Conversations/${vaultMod.fileNameFor(target.id, target.startedAt)}`;
  vault.delete(path);
  vault.writeShouldFail.add(path);
  const result = await projectionMod.reconcileDoneVaultOutboxIntegrity(makeEnv(vault));
  assert.equal(result.done, total - 1);
  assert.equal(result.done + result.pending + result.held + result.failed, total);
  assert.equal(vault.get(path), undefined);
  vault.writeShouldFail.clear();
  const retry = await projectionMod.reconcilePendingVaultOutbox(makeEnv(vault));
  assert.equal(retry.done, 1);
  assert.ok(vault.get(path));
});

test("Pass reuse F: 記録が1件追加されても、追加分だけが新規処理され、既存分は書き換えられない", async () => {
  const vault = new FakeVault();
  const { total } = await seedDoneVault(vault, 10, 10);
  await seedCanonical(conversation("pass-c-new", { startedAt: "2026-05-02T09:00:00.000Z" }));
  vault.writeCount = 0;
  const pending = await projectionMod.reconcilePendingVaultOutbox(makeEnv(vault));
  assert.equal(pending.done, 1);
  const again = await projectionMod.reconcileDoneVaultOutboxIntegrity(makeEnv(vault));
  assert.equal(again.done, total + 1);
  const writes = vault.writeCount;
  await projectionMod.reconcileDoneVaultOutboxIntegrity(makeEnv(vault));
  assert.equal(vault.writeCount, writes, "2回目の再検証では何も書かない");
});

test("Migration no-op: 変更の無い記録を起動時に再登録しても、record・outbox entryを書き換えない。変更された記録は通常どおり更新される", async () => {
  const c = conversation("mig-noop-1");
  const first = await dbMod.putConversationWithOutbox(c, "2026-03-01T10:00:00.000Z");
  const same = await dbMod.putConversationWithOutbox(c, "2026-03-02T10:00:00.000Z", true);
  assert.equal(same.updatedAt, first.updatedAt, "同一版・同一内容なら書き込まない");
  const touched = await dbMod.putConversationWithOutbox(c, "2026-03-03T10:00:00.000Z");
  assert.equal(touched.updatedAt, "2026-03-03T10:00:00.000Z", "従来の呼び出し（skipなし）は従来どおり");
  const next = { ...c, updatedAt: "2026-03-04T09:00:00.000Z" };
  const changed = await dbMod.putConversationWithOutbox(next, "2026-03-05T10:00:00.000Z", true);
  assert.equal(changed.recordUpdatedAt, next.updatedAt, "新しい版は通常どおり登録される");
  assert.equal(changed.status, "pending");
});

test("Migration reads: 変更の無い2回目の分類は、各Markdownを1回だけ読み、IndexedDBの読み書きトランザクションを開かない", async () => {
  const vault = new FakeVault();
  await seedDoneVault(vault, 10, 10);
  const env = { root: vault.root(), now: () => T };
  await migrationMod.runProductionBootstrapMigration(env);   // settles the registration of everything in this shared test database
  const mdFiles = [...vault.files.keys()].filter((k) => k.endsWith(".md")).length;
  vault.readCount = 0; vault.writeCount = 0;
  const outboxBefore = JSON.stringify((await dbMod.getDoneVaultOutboxEntries()).sort((a, b) => a.id.localeCompare(b.id)));
  const result = await migrationMod.runProductionBootstrapMigration(env);
  assert.equal(result.phase, "done");
  assert.ok(vault.readCount <= mdFiles, `reads=${vault.readCount} md files=${mdFiles}`);
  assert.equal(vault.writeCount, 0);
  assert.equal(JSON.stringify((await dbMod.getDoneVaultOutboxEntries()).sort((a, b) => a.id.localeCompare(b.id))), outboxBefore, "outbox entries are not rewritten");
});

test("findUnchangedRegistrations: 同一版・同一内容だけを返し、変更・未登録・保存内容の食い違いは通常経路に任せる", async () => {
  const same = conversation("reg-same-1");
  const changed = conversation("reg-changed-1");
  const edited = conversation("reg-edited-1");
  const unregistered = conversation("reg-new-1");
  await dbMod.putConversationWithOutbox(same);
  await dbMod.putConversationWithOutbox(changed);
  await dbMod.putConversationWithOutbox(edited);
  await dbMod.putConversation(unregistered);
  const newer = { ...changed, updatedAt: "2026-03-02T09:00:00.000Z" };
  const storedDiffers = { ...edited, turns: [{ role: "user" as const, content: "別の内容", timestamp: T }] };
  await dbMod.putConversation(storedDiffers);
  const found = await dbMod.findUnchangedRegistrations("conversation", [same, newer, edited, unregistered]);
  assert.deepEqual([...found].sort(), ["reg-same-1"]);
});

// ===========================================================================
// 既存のMarkdownを書き換える全経路の共通の安全条件（vaultRewriteSafety.ts）
// ===========================================================================

const HAND_NOTE = "手で書き足した架空のメモ";
const reconcileMemory = async (vault: FakeVault, m: MemoryObject) => projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), await seedMemoryCanonical(m));
const heldReasonOf = async (id: string) => (await dbMod.getVaultOutboxEntry(id))?.heldReason ?? null;

test("Safety 1: 日別ファイルに手書きの部分があっても、他の部分を1バイトも変えずに新しい記録を追加する。再試行しても増えない", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-05-01";
  const a = memory("safe-1-a", day, { createdAt: `${day}T01:00:00.000Z` });
  assert.equal((await reconcileMemory(vault, a)).status, "done");
  const foreign = `${vault.get(memoryDayPath(day))!.replace("tsumugi: true", "tsumugi: true\nmyNote: 架空の項目")}${markdownMod.MEMORY_ENTRY_SEPARATOR}# ${HAND_NOTE}\n\n自由な文章\n`;
  vault.put(memoryDayPath(day), foreign);

  const b = memory("safe-1-b", day, { createdAt: `${day}T02:00:00.000Z` });
  const entry = await seedMemoryCanonical(b);
  assert.equal((await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), entry)).status, "done");
  const after = vault.get(memoryDayPath(day))!;
  assert.ok(after.includes("myNote: 架空の項目"), "知らない項目が残る");
  assert.ok(after.includes(HAND_NOTE), "手書きの部分が残る");
  assert.deepEqual(markdownMod.parseMemoryDayFile(after).map((m) => m.id).sort(), [a.id, b.id]);

  const writes = vault.writeCount;
  assert.equal((await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), (await dbMod.getVaultOutboxEntry(entry.id))!)).status, "done");
  assert.equal(vault.get(memoryDayPath(day)), after, "再試行で重複しない");
  assert.equal(vault.writeCount, writes, "再試行で何も書かない");
});

test("Safety 2: 手が入っていない日別ファイルは、これまでの保存と同じ内容になる（順序も同じ）", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-05-02";
  const late = memory("safe-2-late", day, { createdAt: `${day}T03:00:00.000Z` });
  const early = memory("safe-2-early", day, { createdAt: `${day}T01:00:00.000Z` });
  assert.equal((await reconcileMemory(vault, late)).status, "done");
  assert.equal((await reconcileMemory(vault, early)).status, "done");
  assert.equal(vault.get(memoryDayPath(day)), markdownMod.serializeMemoryDayFile([early, late]));
});

test("Safety 3: 記録の更新でも、同じ日の手書きの部分は変わらない", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-05-03";
  const a = memory("safe-3-a", day, { createdAt: `${day}T01:00:00.000Z` });
  const b = memory("safe-3-b", day, { createdAt: `${day}T02:00:00.000Z` });
  assert.equal((await reconcileMemory(vault, a)).status, "done");
  assert.equal((await reconcileMemory(vault, b)).status, "done");
  const entries = vault.get(memoryDayPath(day))!.split(markdownMod.MEMORY_ENTRY_SEPARATOR);
  const edited = entries[1].replace("tsumugi: true", "tsumugi: true\nmyNote: 架空の項目");
  vault.put(memoryDayPath(day), [entries[0], edited].join(markdownMod.MEMORY_ENTRY_SEPARATOR));
  const aNew: MemoryObject = { ...a, summary: "更新後の要約", updatedAt: `${day}T23:00:00.000Z` };
  assert.equal((await reconcileMemory(vault, aNew)).status, "done");
  const after = vault.get(memoryDayPath(day))!.split(markdownMod.MEMORY_ENTRY_SEPARATOR);
  assert.equal(after[1], edited, "他の記録の部分は1バイトも変わらない");
  assert.equal(markdownMod.parseMemoryObjectMarkdown(after[0].trim())!.summary, "更新後の要約");
});

test("Safety 4: 対象の記録そのものが手で編集されていたら、新しい版でも上書きせず保留する（ファイルも端末の記録も変えない）", async () => {
  for (const [name, edit] of [
    ["要約の編集", (t: string) => t.replace("要約-safe-4", "手で直した要約-safe-4")],
    ["知らない項目の追加", (t: string) => t.replace("tsumugi: true", "tsumugi: true\nmyNote: 架空の項目")],
  ] as [string, (t: string) => string][]) {
    const vault = new FakeVault();
    seedVaultIdentityFile(vault);
    const day = "2026-05-04";
    const a = memory(`safe-4-${name}`, day, { summary: "要約-safe-4" });
    assert.equal((await reconcileMemory(vault, a)).status, "done", name);
    const edited = edit(vault.get(memoryDayPath(day))!);
    vault.put(memoryDayPath(day), edited);
    const aNew: MemoryObject = { ...a, keywords: ["架空"], updatedAt: `${day}T23:00:00.000Z` };
    const result = await reconcileMemory(vault, aNew);
    assert.deepEqual(result, { status: "held", reason: "memory-member-edited-conflict" }, name);
    assert.equal(vault.get(memoryDayPath(day)), edited, name);
    assert.equal((await dbMod.getMemoryObject(a.id))!.updatedAt, aNew.updatedAt, "端末の記録はそのまま");
  }
});

test("Safety 5: 他の記録の保存が通っても、手で編集された記録が「Tsumugiが書いた版」にならない（整合性確認の後の更新でも上書きしない）", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-05-05";
  const a = memory("safe-5-a", day, { createdAt: `${day}T01:00:00.000Z`, summary: "要約-safe-5-a" });
  const b = memory("safe-5-b", day, { createdAt: `${day}T02:00:00.000Z` });
  assert.equal((await reconcileMemory(vault, a)).status, "done");
  assert.equal((await reconcileMemory(vault, b)).status, "done");
  const hashBefore = JSON.parse(vault.get(memoryShardPathFor(day))!).files[memoryDayPath(day)].memberHashes[a.id];
  vault.put(memoryDayPath(day), vault.get(memoryDayPath(day))!.replace("要約-safe-5-a", "手で直した要約"));
  // Bの完了後の確認（no-op）と、新しいBの保存
  assert.equal((await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), (await dbMod.getVaultOutboxEntry(`memory:${b.id}`))!)).status, "done");
  assert.equal((await reconcileMemory(vault, { ...b, summary: "Bの更新", updatedAt: `${day}T23:00:00.000Z` })).status, "done");
  assert.equal(JSON.parse(vault.get(memoryShardPathFor(day))!).files[memoryDayPath(day)].memberHashes[a.id], hashBefore, "他の記録のハッシュは引き継ぐ");
  const edited = vault.get(memoryDayPath(day))!;
  const result = await reconcileMemory(vault, { ...a, keywords: ["架空"], updatedAt: `${day}T23:30:00.000Z` });
  assert.deepEqual(result, { status: "held", reason: "memory-member-edited-conflict" });
  assert.equal(vault.get(memoryDayPath(day)), edited);
});

test("Safety 6: Registryに記録が無く、内容が同じとも言えない記録は保留する。更新日時だけの違いなら失われるものが無いので更新する", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-05-06";
  const a = memory("safe-6", day);
  vault.put(memoryDayPath(day), markdownMod.serializeMemoryDayFile([a]));
  const held = await reconcileMemory(vault, { ...a, summary: "新しい要約", updatedAt: `${day}T23:00:00.000Z` });
  assert.deepEqual(held, { status: "held", reason: "memory-member-edited-conflict" });
  assert.equal(vault.get(memoryDayPath(day)), markdownMod.serializeMemoryDayFile([a]));
  const onlyTime: MemoryObject = { ...a, updatedAt: `${day}T23:30:00.000Z` };
  assert.equal((await reconcileMemory(vault, onlyTime)).status, "done");
  assert.equal(vault.get(memoryDayPath(day)), markdownMod.serializeMemoryDayFile([onlyTime]));
});

test("Safety 7: 日別ファイルとして読めない・この記録が手で壊されたファイルには追加しない（二重にしない）", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-05-07";
  const note = `# ${HAND_NOTE}\n本文\n`;
  vault.put(memoryDayPath(day), note);
  const a = memory("safe-7-a", day);
  assert.deepEqual(await reconcileMemory(vault, a), { status: "held", reason: "memory-dayfile-unreadable" });
  assert.equal(vault.get(memoryDayPath(day)), note);

  const other = memory("safe-7-b", day, { createdAt: `${day}T01:00:00.000Z` });
  const broken = `${markdownMod.memoryObjectToMarkdown(other)}${markdownMod.MEMORY_ENTRY_SEPARATOR}${HAND_NOTE}\n${markdownMod.memoryObjectToMarkdown(a)}`;
  vault.put(memoryDayPath(day), broken);
  assert.deepEqual(await reconcileMemory(vault, a), { status: "held", reason: "memory-member-edited-conflict" });
  assert.equal(vault.get(memoryDayPath(day)), broken);
});

test("Safety 8: 本文に区切りの文字列を含む記録は、読み直すと崩れるので書かない", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-05-08";
  const a = memory("safe-8-a", day, { createdAt: `${day}T01:00:00.000Z` });
  assert.equal((await reconcileMemory(vault, a)).status, "done");
  const before = vault.get(memoryDayPath(day))!;
  const b = memory("safe-8-b", day, { createdAt: `${day}T02:00:00.000Z`, content: `前半${markdownMod.MEMORY_ENTRY_SEPARATOR}後半` });
  assert.deepEqual(await reconcileMemory(vault, b), { status: "held", reason: "memory-dayfile-not-mergeable" });
  assert.equal(vault.get(memoryDayPath(day)), before);
});

test("Safety 9: 会話：手書きの項目・文章があれば、完了後の確認でも次の発言の保存でも上書きしない。手が入っていなければ通常どおり進む", async () => {
  for (const [name, edit] of [
    ["知らない項目", (t: string) => t.replace("tsumugi: true", "tsumugi: true\nmyNote: 架空の項目")],
    ["題名の編集", (t: string) => t.replace("tsumugi: true", "tsumugi: true\ntitle: 手で付けた題名")],
    ["見出しの前の手書き", (t: string) => t.replace("## Transcript", `${HAND_NOTE}\n\n## Transcript`)],
  ] as [string, (t: string) => string][]) {
    const vault = new FakeVault();
    seedVaultIdentityFile(vault);
    const c = conversation(`safe-9-${name}`);
    const path = `Conversations/${vaultMod.fileNameFor(c.id, c.startedAt)}`;
    const c2: Conversation = { ...c, turns: [...c.turns, { role: "ai", content: "返信", timestamp: "2026-03-01T09:00:05.000Z" }], updatedAt: "2026-03-01T09:00:05.000Z" };
    const entry = await seedCanonical(c);
    assert.equal((await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entry)).status, "done", name);
    const edited = edit(vault.get(path)!);
    vault.put(path, edited);
    // 完了後の確認（同じ版）
    const check = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), (await dbMod.getVaultOutboxEntry(entry.id))!);
    assert.deepEqual(check, { status: "held", reason: "markdown-edited-conflict" }, name);
    assert.equal(vault.get(path), edited, name);
    // 次の発言の保存
    const next = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), await seedCanonical(c2));
    assert.deepEqual(next, { status: "held", reason: "markdown-edited-conflict" }, name);
    assert.equal(vault.get(path), edited, name);
    assert.equal((await dbMod.getConversation(c.id))!.turns.length, 2, "端末の記録はそのまま");
  }
});

test("Safety 10: 会話：Registryの更新前に中断しても、次の発言は失われるものが無いことを確かめて保存する", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const c1 = conversation("safe-10");
  const path = `Conversations/${vaultMod.fileNameFor(c1.id, c1.startedAt)}`;
  assert.equal((await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), await seedCanonical(c1))).status, "done");
  const at = (n: number) => `2026-03-01T09:00:0${n}.000Z`;
  const c2: Conversation = { ...c1, turns: [...c1.turns, { role: "ai", content: "返信", timestamp: at(5) }], updatedAt: at(5), endedAt: at(5) };
  vault.put(path, markdownMod.conversationToMarkdown(c2)); // 本文だけ書けて、Registryは古いまま
  const c3: Conversation = { ...c2, turns: [...c2.turns, { role: "user", content: "次の発言", timestamp: at(6) }], updatedAt: at(6), endedAt: at(6) };
  assert.equal((await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), await seedCanonical(c3))).status, "done");
  assert.equal(vault.get(path), markdownMod.conversationToMarkdown(c3));
});

test("Safety 11: 従来の書き込み（Captureの直後の保存）も同じ条件：手書きを残して追加し、編集された記録は上書きせず、Outboxに任せる", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  vault.put(".tsumugi/registry-meta.json", JSON.stringify({ schemaVersion: 1, updatedAt: T, lastFullResyncAt: null, baselineEstablishedAt: "2020-01-01T00:00:00.000Z" }));
  const day = "2026-05-11";
  const a = memory("safe-11-a", day, { createdAt: `${day}T01:00:00.000Z`, summary: "要約-safe-11-a" });
  const b = memory("safe-11-b", day, { createdAt: `${day}T02:00:00.000Z` });
  assert.equal((await reconcileMemory(vault, a)).status, "done");
  const noted = vault.get(memoryDayPath(day))!.replace("tsumugi: true", "tsumugi: true\nmyNote: 架空の項目");
  vault.put(memoryDayPath(day), noted);
  // 外部の変更に気づいて止まる（従来どおり）。その後Outboxが他の部分を変えずに追加する
  await dbMod.putMemoryObject(b); // canonical確定が先（版一致のみ書く）
  await assert.rejects(vaultMod.writeMemoryObjectMarkdown(vault.root(), b), /vault write held/);
  assert.equal(vault.get(memoryDayPath(day)), noted);
  assert.equal((await reconcileMemory(vault, b)).status, "done");
  assert.ok(vault.get(memoryDayPath(day))!.includes("myNote: 架空の項目"));
  // Registryが今のファイルに追いついた後の従来の書き込みも、丸ごと書き直さない
  const c = memory("safe-11-c", day, { createdAt: `${day}T03:00:00.000Z` });
  await dbMod.putMemoryObjectWithOutbox(c);
  await vaultMod.writeMemoryObjectMarkdown(vault.root(), c);
  assert.ok(vault.get(memoryDayPath(day))!.includes("myNote: 架空の項目"), "手書きの部分が残る");
  assert.deepEqual(markdownMod.parseMemoryDayFile(vault.get(memoryDayPath(day))!).map((m) => m.id), [a.id, b.id, c.id]);
  // 手で編集された記録の新しい版：上書きしない
  const edited = vault.get(memoryDayPath(day))!.replace("tsumugi: true\nmyNote: 架空の項目", "tsumugi: true");
  vault.put(memoryDayPath(day), edited.replace("要約-safe-11-a", "手で直した要約"));
  const current = vault.get(memoryDayPath(day))!;
  const aEdited = { ...a, keywords: ["架空"], updatedAt: `${day}T23:00:00.000Z` };
  await dbMod.putMemoryObject(aEdited);
  await assert.rejects(vaultMod.writeMemoryObjectMarkdown(vault.root(), aEdited), /vault write held/);
  assert.equal(vault.get(memoryDayPath(day)), current);
});

test("Safety 12: 同じ日への同時の保存（別タブ相当）で、手書きも他の記録も失われない", async () => {
  const realLocks = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: new FakeLockManager() } });
  try {
    const vault = new FakeVault();
    seedVaultIdentityFile(vault);
    const day = "2026-05-12";
    const a = memory("safe-12-a", day, { createdAt: `${day}T01:00:00.000Z` });
    assert.equal((await reconcileMemory(vault, a)).status, "done");
    vault.put(memoryDayPath(day), `${vault.get(memoryDayPath(day))!}${markdownMod.MEMORY_ENTRY_SEPARATOR}${HAND_NOTE}\n`);
    vault.delayPaths.add("Memories");
    const ids = ["b", "c", "d"].map((x, i) => memory(`safe-12-${x}`, day, { createdAt: `${day}T0${i + 2}:00:00.000Z` }));
    const entries = await Promise.all(ids.map(seedMemoryCanonical));
    const results = await Promise.all(entries.map((e) => projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), e)));
    assert.deepEqual(results.map((r) => r.status), ["done", "done", "done"]);
    const after = vault.get(memoryDayPath(day))!;
    assert.ok(after.includes(HAND_NOTE));
    assert.equal(markdownMod.parseMemoryDayFile(after).length, 4);
  } finally {
    if (realLocks) Object.defineProperty(globalThis, "navigator", realLocks); else delete (globalThis as { navigator?: unknown }).navigator;
  }
});

test("Safety 13: 保留は起動ごとに1回だけ判定し直す：変わらなければ何も書かず、ファイルが直っていれば保存が再開する", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-05-13";
  const a = memory("safe-13", day, { summary: "要約-safe-13" });
  assert.equal((await reconcileMemory(vault, a)).status, "done");
  const original = vault.get(memoryDayPath(day))!;
  vault.put(memoryDayPath(day), original.replace("要約-safe-13", "手で直した要約"));
  const aNew: MemoryObject = { ...a, keywords: ["架空"], updatedAt: `${day}T23:00:00.000Z` };
  assert.equal((await reconcileMemory(vault, aNew)).status, "held");
  const held = (await dbMod.getVaultOutboxEntry(`memory:${a.id}`))!;
  const editedFile = vault.get(memoryDayPath(day));

  for (let i = 0; i < 3; i++) await projectionMod.reevaluateRewriteHeldOutbox(makeEnv(vault));
  const still = (await dbMod.getVaultOutboxEntry(held.id))!;
  assert.equal(still.status, "held");
  assert.deepEqual(still.attempt, held.attempt, "同じ判定なら試行回数も増やさない");
  assert.equal(vault.get(memoryDayPath(day)), editedFile, "ファイルは変わらない");

  vault.put(memoryDayPath(day), original); // ユーザーが元に戻した
  await projectionMod.reevaluateRewriteHeldOutbox(makeEnv(vault));
  assert.equal((await dbMod.getVaultOutboxEntry(held.id))!.status, "done");
  assert.equal(vault.get(memoryDayPath(day)), markdownMod.serializeMemoryDayFile([aNew]));
  assert.equal(await heldReasonOf(held.id), null);
});

test("Safety 14: Registryに記録の無い記録が手で編集されていたら、他の記録の保存で「Tsumugiが書いた版」にならない。端末と同じ記録は記録される", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-05-14";
  const a = memory("safe-14-a", day, { createdAt: `${day}T01:00:00.000Z`, summary: "要約-safe-14-a" });
  const same = memory("safe-14-same", day, { createdAt: `${day}T01:30:00.000Z` });
  await dbMod.putMemoryObjectWithOutbox(a);
  await dbMod.putMemoryObjectWithOutbox(same);
  vault.put(memoryDayPath(day), markdownMod.serializeMemoryDayFile([{ ...a, summary: "手で直した要約" }, same]));
  const b = memory("safe-14-b", day, { createdAt: `${day}T02:00:00.000Z` });
  assert.equal((await reconcileMemory(vault, b)).status, "done");
  const hashes = JSON.parse(vault.get(memoryShardPathFor(day))!).files[memoryDayPath(day)].memberHashes;
  assert.equal(hashes[a.id], undefined, "手で編集された内容のハッシュを作らない");
  assert.equal(typeof hashes[same.id], "string", "端末と同じ記録は記録する");
  const current = vault.get(memoryDayPath(day));
  assert.deepEqual(await reconcileMemory(vault, { ...a, keywords: ["架空"], updatedAt: `${day}T23:00:00.000Z` }), { status: "held", reason: "memory-member-edited-conflict" });
  assert.equal(vault.get(memoryDayPath(day)), current);
});

// ===========================================================================
// Issue #69：stale entryの前進（台帳＋実ファイル完全一致のときだけ）／書き込みキューのタイムアウト
// ===========================================================================

const T2 = "2026-03-02T09:00:00.000Z";

test("Issue69 Conversation: stale entryは、台帳が現在版を同期済みと記録し実ファイルが完全一致すればdoneへ進む", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const v1 = conversation("i69-conv-1");
  const entry = await seedCanonical(v1);
  // Outboxを経由しないwriter（通常のputConversation）でcanonicalだけを進める。
  const v2 = conversation("i69-conv-1", { updatedAt: T2, turns: [{ role: "user", content: "更新後の発言", timestamp: T2 }] });
  await dbMod.putConversation(v2);
  // legacy writerが実際に書いた状態を再現する：ファイルは現在版、台帳も現在版を記録。
  vault.put(`Conversations/${vaultMod.fileNameFor(v2.id, v2.startedAt)}`, markdownMod.conversationToMarkdown(v2));
  await dbMod.setVaultSyncState(vaultMod.vaultSyncKeyFor("conversation", v2.id), T2);
  const result = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entry);
  assert.equal(result.status, "done");
  const saved = (await dbMod.getVaultOutboxEntry(entry.id))!;
  assert.equal(saved.status, "done");
  assert.equal(saved.recordUpdatedAt, T2);
});

test("Issue69 Conversation: 台帳が現在版を記録していなければ、実ファイルが一致してもstaleのままpending", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const v1 = conversation("i69-conv-2");
  const entry = await seedCanonical(v1);
  const v2 = conversation("i69-conv-2", { updatedAt: T2, turns: [{ role: "user", content: "更新後の発言", timestamp: T2 }] });
  await dbMod.putConversation(v2);
  vault.put(`Conversations/${vaultMod.fileNameFor(v2.id, v2.startedAt)}`, markdownMod.conversationToMarkdown(v2));
  // 台帳は旧版のまま（legacy writerの書き込みが台帳へ届いていない状態）。
  await dbMod.setVaultSyncState(vaultMod.vaultSyncKeyFor("conversation", v2.id), v1.updatedAt);
  const result = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entry);
  assert.equal(result.status, "pending");
  assert.equal(result.reason, "outbox-entry-stale");
  assert.equal((await dbMod.getVaultOutboxEntry(entry.id))!.status, "pending");
});

test("Issue69 Conversation: 実ファイルが現在版と一致しなければ、台帳が記録していてもstaleのままpending", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const v1 = conversation("i69-conv-3");
  const entry = await seedCanonical(v1);
  const v2 = conversation("i69-conv-3", { updatedAt: T2, turns: [{ role: "user", content: "更新後の発言", timestamp: T2 }] });
  await dbMod.putConversation(v2);
  // ファイルは旧版のまま（書き込みが届いていない状態）。台帳だけが現在版を記録している。
  vault.put(`Conversations/${vaultMod.fileNameFor(v1.id, v1.startedAt)}`, markdownMod.conversationToMarkdown(v1));
  await dbMod.setVaultSyncState(vaultMod.vaultSyncKeyFor("conversation", v2.id), T2);
  const result = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entry);
  assert.equal(result.status, "pending");
  assert.equal(result.reason, "outbox-entry-stale");
});

test("Issue69 Memory: stale entryは、台帳が現在版を同期済みと記録しday-file memberが完全一致すればdoneへ進む", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-04-10";
  const v1 = memory("i69-mem-1", day);
  const entry = await seedMemoryCanonical(v1);
  const iso2 = `${day}T10:00:00.000Z`;
  const v2 = memory("i69-mem-1", day, { updatedAt: iso2, content: "更新後の内容-i69-mem-1" });
  await dbMod.putMemoryObject(v2);
  vault.put(memoryDayPath(day), markdownMod.serializeMemoryDayFile([v2]));
  await dbMod.setVaultSyncState(vaultMod.vaultSyncKeyFor("memory", v2.id), iso2);
  const result = await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), entry);
  assert.equal(result.status, "done");
  const saved = (await dbMod.getVaultOutboxEntry(entry.id))!;
  assert.equal(saved.status, "done");
  assert.equal(saved.recordUpdatedAt, iso2);
});

test("Issue69 Memory: 台帳が現在版を記録していなければstaleのままpending", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-04-11";
  const v1 = memory("i69-mem-2", day);
  const entry = await seedMemoryCanonical(v1);
  const iso2 = `${day}T10:00:00.000Z`;
  const v2 = memory("i69-mem-2", day, { updatedAt: iso2, content: "更新後の内容-i69-mem-2" });
  await dbMod.putMemoryObject(v2);
  vault.put(memoryDayPath(day), markdownMod.serializeMemoryDayFile([v2]));
  const result = await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), entry);
  assert.equal(result.status, "pending");
  assert.equal(result.reason, "outbox-entry-stale");
});

test("Issue69 Source: stale entryは、台帳が現在版を同期済みと記録し実ファイルが完全一致すればdoneへ進む", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const v2 = source("i69-src-1", { updatedAt: T2, content: "更新後の内容-i69-src-1" });
  const seeded = await seedSourceCanonical(v2);
  // SourceにはOutboxを経由しない単独putが無いため、stale状態はentry側の
  // recordUpdatedAtを旧版へ戻して再現する（reconcileの入力契約としての再現）。
  const staleEntry: VaultOutboxEntry = { ...seeded, recordUpdatedAt: T };
  vault.put(sourcePath(v2), markdownMod.sourceToMarkdown(v2));
  await dbMod.setVaultSyncState(vaultMod.vaultSyncKeyFor("source", v2.id), T2);
  const result = await projectionMod.reconcileSourceOutboxEntry(makeEnv(vault), staleEntry);
  assert.equal(result.status, "done");
  const saved = (await dbMod.getVaultOutboxEntry(seeded.id))!;
  assert.equal(saved.status, "done");
  assert.equal(saved.recordUpdatedAt, T2);
});

test("Issue69 Queue: settleしない書き込みはタイムアウトで失敗になり、同じ記録への再試行は残り処理を追い越さず、無関係な記録は進む", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  // まずreconcileで実体とRegistryを確立する（まっさらなVaultへの直接書き込みは
  // needs-resyncゲートで保留されるのが既存の仕様のため）。
  const v1 = conversation("i69-queue-1");
  const entry = await seedCanonical(v1);
  assert.equal((await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entry)).status, "done");
  const path = `Conversations/${vaultMod.fileNameFor(v1.id, v1.startedAt)}`;
  const v2 = conversation("i69-queue-1", { updatedAt: T2, turns: [{ role: "user", content: "更新後の発言", timestamp: T2 }] });
  await dbMod.putConversation(v2); // canonical確定が先
  vault.hangPaths.add(path);
  vaultMod.__setVaultWriteTimeoutMsForTests(50);
  try {
    await assert.rejects(
      vaultMod.writeConversationMarkdown(vault.root(), v2),
      (error: unknown) => error instanceof vaultMod.VaultWriteTimeoutError
    );
    // タイムアウトした件は台帳を進めていない（未同期のまま再試行可能）。
    assert.equal(await vaultMod.isAlreadySyncedToVault("conversation", v2.id, T2), false);
    // 同じ記録への再試行は、終わらない残り処理を追い越さない（遅延着地の順序保証）。
    // 残り処理が永遠に終わらないこの再現では、再試行もタイムアウトとして失敗する
    // ——ファイルの状態が確定しないうちに同じファイルへ書く方が危険なため。
    // （残り処理が終わる場合に再試行が成功することは、LateLandの各テストで固定する。）
    await assert.rejects(
      vaultMod.writeConversationMarkdown(vault.root(), v2),
      (error: unknown) => error instanceof vaultMod.VaultWriteTimeoutError
    );
    assert.equal(await vaultMod.isAlreadySyncedToVault("conversation", v2.id, T2), false);
    // キュー自体は詰まっていない：無関係な記録の書き込みは通常どおり成功する。
    const other = conversation("i69-queue-2");
    const otherEntry = await seedCanonical(other);
    assert.equal((await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), otherEntry)).status, "done");
    await vaultMod.writeConversationMarkdown(vault.root(), other);
    assert.equal(await vaultMod.isAlreadySyncedToVault("conversation", other.id, T), true);
  } finally {
    vaultMod.__setVaultWriteTimeoutMsForTests(null);
  }
});

// ===========================================================================
// Issue #69 遅延着地：タイムアウトした旧版の書き込みが、新しい版の書き込み完了後に
// 遅れて着地して新しい版を上書きしないか（所有者からの確認事項への回帰テスト）。
// 旧版の書き込みをwritable closeの直前で止め（gate）、キュー側はタイムアウトで
// 前へ進んだ状態を作り、その間に新しい版の書き込み／reconcileを完了させてから
// gateを解放し、旧版が「遅れて着地」する状況を決定的に再現する。
// ===========================================================================

const T3 = "2026-03-03T09:00:00.000Z";

function deferred(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

/** Promiseが観察時間内にsettleしない（＝まだ実行中／待ち）ことの確認。 */
async function isStillPending(p: Promise<unknown>, observeMs = 90): Promise<boolean> {
  return (await Promise.race([
    p.then(() => "settled", () => "settled"),
    new Promise((r) => setTimeout(() => r("pending"), observeMs)),
  ])) === "pending";
}

test("Issue69 LateLand Conversation: タイムアウトした旧版の書き込みが遅れて着地しても、新しい版を上書きしない", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const v1 = conversation("i69-late-conv");
  const entry = await seedCanonical(v1);
  assert.equal((await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entry)).status, "done");
  const path = `Conversations/${vaultMod.fileNameFor(v1.id, v1.startedAt)}`;
  assert.equal(vault.get(path), markdownMod.conversationToMarkdown(v1));

  const v2 = conversation("i69-late-conv", { updatedAt: T2, turns: [{ role: "user", content: "2版目の発言", timestamp: T2 }] });
  await dbMod.putConversation(v2);
  const v3 = conversation("i69-late-conv", {
    updatedAt: T3,
    turns: [
      { role: "user", content: "2版目の発言", timestamp: T2 },
      { role: "user", content: "3版目の発言", timestamp: T3 },
    ],
  });

  const gate = deferred();
  vault.gateNextClose(path, gate.promise);
  vaultMod.__setVaultWriteTimeoutMsForTests(50);
  try {
    // 旧版（v2）の書き込みがcloseの直前で止まり、タイムアウトする（裏では処理が続いている）。
    // 新しい版v3のcanonical確定はその後（開始済みの残り処理の再現。案Mの実行時点
    // 版照合は開始時点で既に古いsnapshotを止めるもので、開始済みtailは順序保証が守る）。
    await assert.rejects(
      vaultMod.writeConversationMarkdown(vault.root(), v2),
      (error: unknown) => error instanceof vaultMod.VaultWriteTimeoutError
    );
    await dbMod.putConversation(v3);
    // 新しい版（v3）の書き込みは、タイムアウトしたv2の残り処理が終わるまで始まらない。
    vaultMod.__setVaultWriteTimeoutMsForTests(10_000);
    const p3 = vaultMod.writeConversationMarkdown(vault.root(), v3);
    assert.equal(await isStillPending(p3), true, "v3の書き込みはv2の残り処理の完了を待つ");
    assert.equal(vault.get(path), markdownMod.conversationToMarkdown(v1), "v2はまだ着地していない");
    // 旧版を解放する：v2が着地し、その後でのみv3が書かれる（順序が保証される）。
    gate.release();
    await p3;
    assert.equal(vault.get(path), markdownMod.conversationToMarkdown(v3), "最終内容は最新版v3（v2の遅延着地で上書きされない）");
    const shard = JSON.parse(vault.get(shardPath(v3.id))!);
    assert.equal(shard.files[path].contentHash, vaultMod.hashVaultText(markdownMod.conversationToMarkdown(v3)), "Registryも最新版を指す");
    assert.equal(await vaultMod.isAlreadySyncedToVault("conversation", v3.id, T3), true);
  } finally {
    vaultMod.__setVaultWriteTimeoutMsForTests(null);
  }
});

test("Issue69 LateLand Memory: タイムアウトした旧版のmember書き込みが遅れて着地しても、新しい版を上書きしない", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-04-20";
  const x1 = memory("i69-late-mem-x", day);
  assert.equal((await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), await seedMemoryCanonical(x1))).status, "done");
  const path = memoryDayPath(day);
  assert.equal(vault.get(path), markdownMod.serializeMemoryDayFile([x1]));

  const iso2 = `${day}T10:00:00.000Z`;
  const iso3 = `${day}T11:00:00.000Z`;
  const x2 = memory("i69-late-mem-x", day, { updatedAt: iso2, content: "更新後の内容-x-2版" });
  await dbMod.putMemoryObject(x2);
  const x3 = memory("i69-late-mem-x", day, { updatedAt: iso3, content: "更新後の内容-x-3版" });

  const gate = deferred();
  vault.gateNextClose(path, gate.promise);
  vaultMod.__setVaultWriteTimeoutMsForTests(50);
  try {
    await assert.rejects(
      vaultMod.writeMemoryObjectMarkdown(vault.root(), x2),
      (error: unknown) => error instanceof vaultMod.VaultWriteTimeoutError
    );
    await dbMod.putMemoryObject(x3); // x3のcanonical確定はx2書き込み開始の後
    vaultMod.__setVaultWriteTimeoutMsForTests(10_000);
    const p3 = vaultMod.writeMemoryObjectMarkdown(vault.root(), x3);
    assert.equal(await isStillPending(p3), true, "x3の書き込みはx2の残り処理の完了を待つ");
    assert.equal(vault.get(path), markdownMod.serializeMemoryDayFile([x1]), "x2はまだ着地していない");
    gate.release();
    await p3;
    assert.equal(vault.get(path), markdownMod.serializeMemoryDayFile([x3]), "最終内容は最新版x3");
    const shard = JSON.parse(vault.get(memoryShardPathFor(day))!);
    assert.equal(shard.files[path].memberHashes[x3.id], vaultMod.hashVaultText(markdownMod.memoryObjectToMarkdown(x3)), "RegistryのmemberHashも最新版を指す");
    assert.equal(await vaultMod.isAlreadySyncedToVault("memory", x3.id, iso3), true);
  } finally {
    vaultMod.__setVaultWriteTimeoutMsForTests(null);
  }
});

test("Issue69 LateLand Memory CrossMember: 同じday-fileの別memberの書き込みも、タイムアウトした書き込みの残り処理を追い越さない", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-04-21";
  const x1 = memory("i69-late-mem2-x", day);
  const y1 = memory("i69-late-mem2-y", day);
  assert.equal((await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), await seedMemoryCanonical(x1))).status, "done");
  assert.equal((await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), await seedMemoryCanonical(y1))).status, "done");
  const path = memoryDayPath(day);
  assert.equal(vault.get(path), markdownMod.serializeMemoryDayFile([x1, y1]));

  const iso2 = `${day}T10:00:00.000Z`;
  const x2 = memory("i69-late-mem2-x", day, { updatedAt: iso2, content: "更新後の内容-x2" });
  await dbMod.putMemoryObject(x2);
  const y2 = memory("i69-late-mem2-y", day, { updatedAt: iso2, content: "更新後の内容-y2" });
  await dbMod.putMemoryObject(y2);

  const gate = deferred();
  vault.gateNextClose(path, gate.promise);
  vaultMod.__setVaultWriteTimeoutMsForTests(50);
  try {
    await assert.rejects(
      vaultMod.writeMemoryObjectMarkdown(vault.root(), x2),
      (error: unknown) => error instanceof vaultMod.VaultWriteTimeoutError
    );
    // y側の書き込み前検証を低速パス（本文を読む側）へ倒す：mtimeだけ進めると、
    // yは「検証で読んだ本文」をmergeの基にするため、x2着地前の古い本文を掴む
    // 経路に入る（高速パスではロック内で読み直すため事故にならない）。
    vault.put(path, vault.get(path)!);
    // x2の残り処理がday-fileを掴んだままなので、別member（y）の書き込みも同じ
    // day-fileについては追い越さない（y側の検証が古いday-file本文を掴む事故を防ぐ）。
    vaultMod.__setVaultWriteTimeoutMsForTests(10_000);
    const pY = vaultMod.writeMemoryObjectMarkdown(vault.root(), y2);
    assert.equal(await isStillPending(pY), true, "y2の書き込みはx2の残り処理の完了を待つ");
    gate.release();
    await pY;
    const members = markdownMod.parseMemoryDayFile(vault.get(path)!);
    assert.equal(members.find((m) => m.id === x2.id)?.content, "更新後の内容-x2", "x2が保持される");
    assert.equal(members.find((m) => m.id === y2.id)?.content, "更新後の内容-y2", "y2が反映される");
  } finally {
    vaultMod.__setVaultWriteTimeoutMsForTests(null);
  }
});

test("Issue69 LateLand Reflection: タイムアウトした旧版の書き込みが遅れて着地しても、新しい版を上書きしない", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-04-22";
  const r1 = reflection("i69-late-refl", day);
  assert.equal((await projectionMod.reconcileReflectionOutboxEntry(makeEnv(vault), await seedReflectionCanonical(r1))).status, "done");
  const path = reflectionPath(r1);
  assert.equal(vault.get(path), markdownMod.memoryObjectToMarkdown(r1));

  const iso2 = `${day}T10:00:00.000Z`;
  const iso3 = `${day}T11:00:00.000Z`;
  const r2 = reflection("i69-late-refl", day, { updatedAt: iso2 });
  await dbMod.putMemoryObject(r2);
  const r3 = reflection("i69-late-refl", day, { updatedAt: iso3 });

  const gate = deferred();
  vault.gateNextClose(path, gate.promise);
  vaultMod.__setVaultWriteTimeoutMsForTests(50);
  try {
    await assert.rejects(
      vaultMod.writeMemoryObjectMarkdown(vault.root(), r2),
      (error: unknown) => error instanceof vaultMod.VaultWriteTimeoutError
    );
    await dbMod.putMemoryObject(r3); // r3のcanonical確定はr2書き込み開始の後
    vaultMod.__setVaultWriteTimeoutMsForTests(10_000);
    const p3 = vaultMod.writeMemoryObjectMarkdown(vault.root(), r3);
    assert.equal(await isStillPending(p3), true, "r3の書き込みはr2の残り処理の完了を待つ");
    gate.release();
    await p3;
    assert.equal(vault.get(path), markdownMod.memoryObjectToMarkdown(r3), "最終内容は最新版r3");
    assert.equal(await vaultMod.isAlreadySyncedToVault("memory", r3.id, iso3), true);
  } finally {
    vaultMod.__setVaultWriteTimeoutMsForTests(null);
  }
});

test("Issue69 LateLand Reconcile Conversation: 書き込みの残り処理が終わるまでreconcileはその記録を書かず、旧版の遅延着地後に最新版へ収束する", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const v1 = conversation("i69-late-rec-conv");
  assert.equal((await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), await seedCanonical(v1))).status, "done");
  const path = `Conversations/${vaultMod.fileNameFor(v1.id, v1.startedAt)}`;

  const v2 = conversation("i69-late-rec-conv", {
    updatedAt: T2,
    turns: [
      { role: "user", content: "ユーザー発言", timestamp: T },
      { role: "user", content: "2版目の発言", timestamp: T2 },
    ],
  });
  await dbMod.putConversation(v2);
  const v3 = conversation("i69-late-rec-conv", {
    updatedAt: T3,
    turns: [
      { role: "user", content: "ユーザー発言", timestamp: T },
      { role: "user", content: "2版目の発言", timestamp: T2 },
      { role: "user", content: "3版目の発言", timestamp: T3 },
    ],
  });
  const gate = deferred();
  vault.gateNextClose(path, gate.promise);
  vaultMod.__setVaultWriteTimeoutMsForTests(50);
  try {
    await assert.rejects(
      vaultMod.writeConversationMarkdown(vault.root(), v2),
      (error: unknown) => error instanceof vaultMod.VaultWriteTimeoutError
    );
    const entry3 = await seedCanonical(v3); // v3のcanonical確定はv2書き込み開始の後
    // v2の残り処理がまだ終わっていない間、reconcileはv3を書かない（書くと、
    // 後からv2が着地してv3を上書きし、entryだけdoneになる事故になる）。
    const during = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), (await dbMod.getVaultOutboxEntry(entry3.id))!);
    assert.equal(during.status, "pending", "書き込みの残り処理がある間はreconcileしない");
    assert.equal(vault.get(path), markdownMod.conversationToMarkdown(v1), "reconcileはまだ書いていない");
    // 旧版が着地した後なら、reconcileは最新版へ収束させられる。
    gate.release();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(vault.get(path), markdownMod.conversationToMarkdown(v2), "解放後はv2が着地している");
    const after = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), (await dbMod.getVaultOutboxEntry(entry3.id))!);
    assert.equal(after.status, "done");
    assert.equal(vault.get(path), markdownMod.conversationToMarkdown(v3), "最終内容は最新版v3");
  } finally {
    vaultMod.__setVaultWriteTimeoutMsForTests(null);
  }
});

test("Issue69 LateLand Reconcile Memory: 同じday-fileに書き込みの残り処理がある間、別memberのreconcileもそのdayを書かない", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-04-23";
  const x1 = memory("i69-late-rec-x", day);
  const y1 = memory("i69-late-rec-y", day);
  assert.equal((await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), await seedMemoryCanonical(x1))).status, "done");
  assert.equal((await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), await seedMemoryCanonical(y1))).status, "done");
  const path = memoryDayPath(day);
  const dayBefore = vault.get(path);

  const iso2 = `${day}T10:00:00.000Z`;
  const x2 = memory("i69-late-rec-x", day, { updatedAt: iso2, content: "更新後の内容-x2" });
  await dbMod.putMemoryObject(x2);
  const y2 = memory("i69-late-rec-y", day, { updatedAt: iso2, content: "更新後の内容-y2" });
  const entryY = await seedMemoryCanonical(y2);

  const gate = deferred();
  vault.gateNextClose(path, gate.promise);
  vaultMod.__setVaultWriteTimeoutMsForTests(50);
  try {
    await assert.rejects(
      vaultMod.writeMemoryObjectMarkdown(vault.root(), x2),
      (error: unknown) => error instanceof vaultMod.VaultWriteTimeoutError
    );
    // x2の残り処理がday-fileのロックを保持したまま止まっている間、y2のreconcileは
    // そのdayを書かない（pendingのまま待つ。書いてもロックで止まるだけだが、
    // 判定として「書かない」を固定する）。
    const duringPromise = projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), (await dbMod.getVaultOutboxEntry(entryY.id))!);
    const during = await Promise.race([
      duringPromise.then((r) => r.status),
      new Promise((r) => setTimeout(() => r("blocked"), 90)),
    ]);
    assert.equal(during, "pending", "残り処理がある間はreconcileしない");
    assert.equal(vault.get(path), dayBefore, "day-fileはまだ変わっていない");
    gate.release();
    assert.equal((await duringPromise).status, "pending");
    await new Promise((r) => setTimeout(r, 100));
    // 残り処理（x2）が着地し、yはまだ旧版のまま（reconcileは書いていない）。
    let members = markdownMod.parseMemoryDayFile(vault.get(path)!);
    assert.equal(members.find((m) => m.id === x2.id)?.content, "更新後の内容-x2", "x2が着地している");
    assert.equal(members.find((m) => m.id === y2.id)?.content, "内容-i69-late-rec-y", "yはまだ旧版");
    // y2の内容変更は通常の保存経路（legacy writer）で反映され、reconcileは
    // 実体がcanonicalと一致することを確認してdoneになる。
    await vaultMod.writeMemoryObjectMarkdown(vault.root(), y2);
    const after = await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), (await dbMod.getVaultOutboxEntry(entryY.id))!);
    assert.equal(after.status, "done");
    members = markdownMod.parseMemoryDayFile(vault.get(path)!);
    assert.equal(members.find((m) => m.id === x2.id)?.content, "更新後の内容-x2", "x2が保持される");
    assert.equal(members.find((m) => m.id === y2.id)?.content, "更新後の内容-y2", "y2が反映される");
  } finally {
    vaultMod.__setVaultWriteTimeoutMsForTests(null);
  }
});

test("Issue69 LateLand DayFile Moved: 書き込みの検証後にday-fileが動いていたら、古い検証結果を基に書かず保留にする", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const day = "2026-04-24";
  const x1 = memory("i69-late-move-x", day);
  const y1 = memory("i69-late-move-y", day);
  assert.equal((await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), await seedMemoryCanonical(x1))).status, "done");
  assert.equal((await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), await seedMemoryCanonical(y1))).status, "done");
  const path = memoryDayPath(day);
  const dayBefore = vault.get(path)!;
  // 次のlegacy書き込みの検証を低速パス（本文を読む側）へ倒すため、同じ内容のまま
  // mtimeだけ進める（PR #68のCRLF/stat driftと同じ形）。
  vault.put(path, dayBefore);

  const iso2 = `${day}T10:00:00.000Z`;
  const x2 = memory("i69-late-move-x", day, { updatedAt: iso2, content: "更新後の内容-x2" });
  await seedMemoryCanonical(x2);
  const y2 = memory("i69-late-move-y", day, { updatedAt: iso2, content: "更新後の内容-y2" });

  const gate = deferred();
  vault.gateNextText(path, gate.promise);
  vaultMod.__setVaultWriteTimeoutMsForTests(50);
  try {
    // x2の書き込みは、検証のためにday-file本文を読んだ直後で止まり、タイムアウトする。
    await assert.rejects(
      vaultMod.writeMemoryObjectMarkdown(vault.root(), x2),
      (error: unknown) => error instanceof vaultMod.VaultWriteTimeoutError
    );
    // その間にday-fileが動く（別タブの保存・外部の書き換えに相当）。
    const moved = markdownMod.serializeMemoryDayFile([x1, y2]);
    vault.put(path, moved);
    // 検証時点の古い本文を基に書き戻すと、動いた側（y2）が消えてしまう。保留に倒す。
    gate.release();
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(vault.get(path), moved, "動いたday-fileを古い検証結果で上書きしない");
    // ファイルだけが動いた状態（Registryは旧版のまま）では、再試行も既存の
    // 書き込み前検証が「Registryと実ファイルの不一致」として拒否する——黙って
    // 上書きせず、明示的な再同期（resync）の判断へ委ねるのが既存の設計。
    await assert.rejects(
      vaultMod.writeMemoryObjectMarkdown(vault.root(), x2),
      (error: unknown) => error instanceof vaultMod.VaultRecordNeedsResyncError
    );
    assert.equal(vault.get(path), moved, "再試行でも上書きしない");
  } finally {
    vaultMod.__setVaultWriteTimeoutMsForTests(null);
  }
});

// ===========================================================================
// Issue #69 修正ラウンド1：別タブの残り処理との順序（Codex [P1]）／共有index.jsonの
// 直列化（Codex [P2]）／セッション中reconcileの中止応答（E2Eトリアージ対応）
// ===========================================================================

/**
 * 「別タブ」を模すための2つ目のvault.jsインスタンス。IndexedDB（db.js）・
 * navigator.locks・FakeVaultはorigin全体で共有されるため同一のものをそのまま
 * 使い、タブごとに異なる状態（書き込みキュー・`detachedVaultWriteTails`・
 * タイムアウト設定）だけを持つvault.jsのモジュール状態を分ける。
 * 読み込み後はrequireキャッシュを元のインスタンスへ戻し、他のテストへ影響させない。
 */
function loadSecondVaultInstance(): typeof vaultMod {
  const vaultPath = path.join(OUT, "lib/vault.js");
  const key = require.resolve(vaultPath);
  const original = require.cache[key];
  delete require.cache[key];
  try {
    return require(vaultPath) as typeof vaultMod;
  } finally {
    if (original) require.cache[key] = original;
    else delete require.cache[key];
  }
}

function installFakeNavigator(): () => void {
  const realNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: new FakeLockManager() } });
  return () => {
    if (realNavigator) Object.defineProperty(globalThis, "navigator", realNavigator);
    else delete (globalThis as { navigator?: unknown }).navigator;
  };
}

test("Issue69 CrossTab Conversation: 別タブの新しい版の書き込みは、タイムアウトした残り処理が終わるまで開始せず、最終状態は新しい版になる", async () => {
  const restoreNavigator = installFakeNavigator();
  const tabA = loadSecondVaultInstance();
  try {
    const vault = new FakeVault();
    seedVaultIdentityFile(vault);
    const v1 = conversation("i69-xtab-conv");
    assert.equal((await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), await seedCanonical(v1))).status, "done");
    const path = `Conversations/${vaultMod.fileNameFor(v1.id, v1.startedAt)}`;
    assert.equal(vault.get(path), markdownMod.conversationToMarkdown(v1));

    const v2 = conversation("i69-xtab-conv", { updatedAt: T2, turns: [{ role: "user", content: "2版目の発言", timestamp: T2 }] });
    await dbMod.putConversation(v2);
    const v3 = conversation("i69-xtab-conv", {
      updatedAt: T3,
      turns: [
        { role: "user", content: "2版目の発言", timestamp: T2 },
        { role: "user", content: "3版目の発言", timestamp: T3 },
      ],
    });

    const gate = deferred();
    vault.gateNextClose(path, gate.promise);
    tabA.__setVaultWriteTimeoutMsForTests(50);
    try {
      // タブA：v2の書き込みがcloseの直前で止まり、タイムアウトする（残り処理は裏で続いている）。
      await assert.rejects(
        tabA.writeConversationMarkdown(vault.root(), v2),
        (error: unknown) => error instanceof tabA.VaultWriteTimeoutError
      );
      await dbMod.putConversation(v3); // v3のcanonical確定はタブAの書き込み開始の後
      // タブB（このインスタンス）：タブAの残り処理はタブBのMapには無いが、origin全体の
      // fenceで見えるため、v3の書き込みは残り処理が終わるまで開始しない。
      vaultMod.__setVaultWriteTimeoutMsForTests(10_000);
      const p3 = vaultMod.writeConversationMarkdown(vault.root(), v3);
      assert.equal(await isStillPending(p3), true, "v3の書き込みはタブAの残り処理の完了を待つ");
      assert.equal(vault.get(path), markdownMod.conversationToMarkdown(v1), "v2はまだ着地していない");
      gate.release();
      await p3;
      assert.equal(vault.get(path), markdownMod.conversationToMarkdown(v3), "最終内容は最新版v3（タブAの遅延着地で上書きされない）");
      const shard = JSON.parse(vault.get(shardPath(v3.id))!);
      assert.equal(shard.files[path].contentHash, vaultMod.hashVaultText(markdownMod.conversationToMarkdown(v3)), "Registryも最新版を指す");
      assert.equal(await vaultMod.isAlreadySyncedToVault("conversation", v3.id, T3), true);
    } finally {
      tabA.__setVaultWriteTimeoutMsForTests(null);
      vaultMod.__setVaultWriteTimeoutMsForTests(null);
    }
  } finally {
    restoreNavigator();
  }
});

test("Issue69 CrossTab Reconcile: 別タブの残り処理が終わるまでreconcileはその記録を書かずpendingを返し、終われば最新版へ収束する", async () => {
  const restoreNavigator = installFakeNavigator();
  const tabA = loadSecondVaultInstance();
  try {
    const vault = new FakeVault();
    seedVaultIdentityFile(vault);
    const v1 = conversation("i69-xtab-rec");
    assert.equal((await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), await seedCanonical(v1))).status, "done");
    const path = `Conversations/${vaultMod.fileNameFor(v1.id, v1.startedAt)}`;

    const v2 = conversation("i69-xtab-rec", { updatedAt: T2, turns: [{ role: "user", content: "2版目の発言", timestamp: T2 }] });
    const entry2 = await seedCanonical(v2);

    const gate = deferred();
    vault.gateNextClose(path, gate.promise);
    tabA.__setVaultWriteTimeoutMsForTests(50);
    try {
      await assert.rejects(
        tabA.writeConversationMarkdown(vault.root(), v2),
        (error: unknown) => error instanceof tabA.VaultWriteTimeoutError
      );
      // タブB側のreconcile：タブAの残り処理がfence経由で見えるため、この記録は書かずpending。
      const during = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), (await dbMod.getVaultOutboxEntry(entry2.id))!);
      assert.equal(during.status, "pending", "別タブの残り処理がある間はreconcileしない");
      assert.equal(during.reason, "vault-write-in-flight");
      assert.equal(vault.get(path), markdownMod.conversationToMarkdown(v1), "reconcileはまだ書いていない");
      gate.release();
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(vault.get(path), markdownMod.conversationToMarkdown(v2), "解放後はタブAのv2が着地している");
      const after = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), (await dbMod.getVaultOutboxEntry(entry2.id))!);
      assert.equal(after.status, "done");
      assert.equal(vault.get(path), markdownMod.conversationToMarkdown(v2));
    } finally {
      tabA.__setVaultWriteTimeoutMsForTests(null);
    }
  } finally {
    restoreNavigator();
  }
});

test("Issue69 IndexRace Conversation: タイムアウトした書き込みのindex更新が遅れて着地しても、別記録のindexエントリを落とさない", async () => {
  const restoreNavigator = installFakeNavigator();
  try {
    const vault = new FakeVault();
    seedVaultIdentityFile(vault);
    // まず2件ともreconcileで実体・Registry・indexを確立する（直接書き込みは
    // baseline未確立のVaultでは保留になる仕様のため、LateLand系と同じ手順）。
    const a1 = conversation("i69-idx-a");
    const b1 = conversation("i69-idx-b");
    assert.equal((await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), await seedCanonical(a1))).status, "done");
    assert.equal((await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), await seedCanonical(b1))).status, "done");
    const pathA = `Conversations/${vaultMod.fileNameFor(a1.id, a1.startedAt)}`;
    const pathB = `Conversations/${vaultMod.fileNameFor(b1.id, b1.startedAt)}`;
    const a = conversation("i69-idx-a", { updatedAt: T2, turns: [{ role: "user", content: "Aの2版目の発言", timestamp: T2 }] });
    await dbMod.putConversation(a);
    const b = conversation("i69-idx-b", { updatedAt: T2, turns: [{ role: "user", content: "Bの2版目の発言", timestamp: T2 }] });
    await dbMod.putConversation(b);

    // Aの書き込みは、index.jsonを読んだ直後（＝古いスナップショットを掴んだ直後）で止まり、タイムアウトする。
    const gate = deferred();
    vault.gateNextText(".tsumugi/index.json", gate.promise);
    vaultMod.__setVaultWriteTimeoutMsForTests(50);
    try {
      await assert.rejects(
        vaultMod.writeConversationMarkdown(vault.root(), a),
        (error: unknown) => error instanceof vaultMod.VaultWriteTimeoutError
      );
      // Aの残り処理がindexの読み取り地点まで進み、そこで止まっていることを確実にする。
      await new Promise((r) => setTimeout(r, 100));
      // その間にBの書き込みが来ても、Bのindex更新はAの残り処理のindex更新が
      // 終わるまで始まらない（index.jsonの読み→変更→書きが葉ロックで直列化される）。
      vaultMod.__setVaultWriteTimeoutMsForTests(10_000);
      const pB = vaultMod.writeConversationMarkdown(vault.root(), b);
      assert.equal(await isStillPending(pB), true, "Bの書き込みはAの残り処理のindex更新の完了を待つ");
      gate.release();
      await pB;
      const index = JSON.parse(vault.get(".tsumugi/index.json")!);
      assert.equal(index[a.id], pathA, "Aのエントリがある");
      assert.equal(index[b.id], pathB, "BのエントリがAの遅延着地で落ちていない");
      assert.equal(vault.get(pathA), markdownMod.conversationToMarkdown(a));
      assert.equal(vault.get(pathB), markdownMod.conversationToMarkdown(b));
      assert.equal(await vaultMod.isAlreadySyncedToVault("conversation", b.id, b.updatedAt), true, "Bの台帳も進んでいる（それでもindexは直る）");
    } finally {
      vaultMod.__setVaultWriteTimeoutMsForTests(null);
    }
  } finally {
    restoreNavigator();
  }
});

// ===========================================================================
// Issue #69 修正ラウンド2：同じ対象の書き込みが連続でタイムアウトしたときの
// 自己デッドロック（Codex再レビュー[P1]、head d0cfff08）への回帰テスト。
// 再試行が「前の残り処理を待つ間」に自件もタイムアウトすると、自件のfence保持
// 要求が並ぶ。修正前の順序（タブ内Map待ち→probe）では、解放後に再試行のprobeが
// 自分のfence保持の後ろに並び、保持は自件の完了待ち・完了はprobe待ちという
// 自己デッドロックになり、その対象の保存がセッション中ずっと進まなくなる。
// なお、probeを待ちより前に移しても、前任者の「捕捉」をawaitの後に置くと、
// 捕捉前に自件がタイムアウトしてMapが自件の残り処理に差し替わり、自分自身を
// 待つ形で同じく固まる。捕捉は同期的・probeは待ちより前、の両方が必要。
// 収束の確認はすべて上限時間つき（デッドロック再現側でもテストが固まらない）。
// ===========================================================================

const T4 = "2026-03-04T09:00:00.000Z";
const T5 = "2026-03-05T09:00:00.000Z";

/** 条件が真になるまで上限時間つきで待つ（固まった場合はfalseを返し、assertで落とす）。 */
async function waitForCondition(cond: () => boolean, timeoutMs: number, stepMs = 25): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return cond();
}

test("Issue69 Fence SelfDeadlock: 同じ対象の書き込みが2回連続でタイムアウトしても、残り処理が自分のfenceを待って固まらず最新版へ収束する", async () => {
  const restoreNavigator = installFakeNavigator();
  try {
    const vault = new FakeVault();
    seedVaultIdentityFile(vault);
    const v1 = conversation("i69-fence-dbl");
    assert.equal((await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), await seedCanonical(v1))).status, "done");
    const path = `Conversations/${vaultMod.fileNameFor(v1.id, v1.startedAt)}`;

    const v2 = conversation("i69-fence-dbl", { updatedAt: T2, turns: [{ role: "user", content: "2版目の発言", timestamp: T2 }] });
    await dbMod.putConversation(v2);
    const v3 = conversation("i69-fence-dbl", {
      updatedAt: T3,
      turns: [
        { role: "user", content: "2版目の発言", timestamp: T2 },
        { role: "user", content: "3版目の発言", timestamp: T3 },
      ],
    });
    const v4 = conversation("i69-fence-dbl", {
      updatedAt: T4,
      turns: [
        { role: "user", content: "2版目の発言", timestamp: T2 },
        { role: "user", content: "3版目の発言", timestamp: T3 },
        { role: "user", content: "4版目の発言", timestamp: T4 },
      ],
    });

    const gate = deferred();
    vault.gateNextClose(path, gate.promise);
    vaultMod.__setVaultWriteTimeoutMsForTests(50);
    try {
      // 1回目：v2の書き込みがcloseの直前で止まり、タイムアウトする（残り処理＋fence保持が残る）。
      await assert.rejects(
        vaultMod.writeConversationMarkdown(vault.root(), v2),
        (error: unknown) => error instanceof vaultMod.VaultWriteTimeoutError
      );
      await dbMod.putConversation(v3); // v3のcanonical確定はv2書き込み開始の後
      // 2回目：v3の書き込み（再試行）はv2の残り処理を待つが、その待ちの間に自件も
      // タイムアウトし、残り処理として連鎖する（自件のfence保持要求も並ぶ）。
      await assert.rejects(
        vaultMod.writeConversationMarkdown(vault.root(), v3),
        (error: unknown) => error instanceof vaultMod.VaultWriteTimeoutError
      );
      // v2を解放する。修正前はここでv3の残り処理が自己デッドロックし、v3が永遠に着地しない。
      gate.release();
      const landed = await waitForCondition(() => vault.get(path) === markdownMod.conversationToMarkdown(v3), 3000);
      assert.equal(landed, true, "2回連続タイムアウトでも残り処理の連鎖がほどけてv3が着地する");
      const shard = JSON.parse(vault.get(shardPath(v3.id))!);
      assert.equal(shard.files[path].contentHash, vaultMod.hashVaultText(markdownMod.conversationToMarkdown(v3)), "Registryもv3を指す");
      // 対象は固まっていない：続くv4の書き込みが通常どおり完了し、台帳も進み、reconcileも収束する。
      const entry4 = await seedCanonical(v4);
      vaultMod.__setVaultWriteTimeoutMsForTests(10_000);
      await vaultMod.writeConversationMarkdown(vault.root(), v4);
      assert.equal(vault.get(path), markdownMod.conversationToMarkdown(v4));
      assert.equal(await vaultMod.isAlreadySyncedToVault("conversation", v4.id, T4), true);
      assert.equal(await vaultMod.hasDetachedVaultWriteInFlightAnyTab(`conversation:${v4.id}`), false, "残り処理もfenceも残っていない");
      assert.equal((await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entry4)).status, "done", "reconcileも収束する");
    } finally {
      vaultMod.__setVaultWriteTimeoutMsForTests(null);
    }
  } finally {
    restoreNavigator();
  }
});

test("Issue69 Fence TripleTimeout: 同じ対象の書き込みが3回連続でタイムアウトしても、連鎖がほどけて最新版へ収束する", async () => {
  const restoreNavigator = installFakeNavigator();
  try {
    const vault = new FakeVault();
    seedVaultIdentityFile(vault);
    const v1 = conversation("i69-fence-tri");
    assert.equal((await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), await seedCanonical(v1))).status, "done");
    const path = `Conversations/${vaultMod.fileNameFor(v1.id, v1.startedAt)}`;

    const turns = (upto: number) => [T, T2, T3, T4].slice(0, upto).map((ts, i) => ({ role: "user" as const, content: `${i + 1}版目の発言`, timestamp: ts }));
    const v2 = conversation("i69-fence-tri", { updatedAt: T2, turns: turns(2) });
    await dbMod.putConversation(v2);
    const v3 = conversation("i69-fence-tri", { updatedAt: T3, turns: turns(3) });
    const v4 = conversation("i69-fence-tri", { updatedAt: T4, turns: turns(4) });
    const v5 = conversation("i69-fence-tri", { updatedAt: T5, turns: [...turns(4), { role: "user", content: "5版目の発言", timestamp: T5 }] });

    const gate = deferred();
    vault.gateNextClose(path, gate.promise);
    vaultMod.__setVaultWriteTimeoutMsForTests(50);
    try {
      // v2（closeで停止）→v3（v2待ちで）→v4（v3待ちで）と、3回連続でタイムアウトさせる。
      // 各版のcanonical確定は前版の書き込み開始の後（開始時点で既に古いsnapshotは
      // 案Mの実行時点版照合が止めるため、残り処理の再現は実順序で行う）。
      await assert.rejects(
        vaultMod.writeConversationMarkdown(vault.root(), v2),
        (error: unknown) => error instanceof vaultMod.VaultWriteTimeoutError
      );
      await dbMod.putConversation(v3);
      await assert.rejects(
        vaultMod.writeConversationMarkdown(vault.root(), v3),
        (error: unknown) => error instanceof vaultMod.VaultWriteTimeoutError
      );
      await dbMod.putConversation(v4);
      await assert.rejects(
        vaultMod.writeConversationMarkdown(vault.root(), v4),
        (error: unknown) => error instanceof vaultMod.VaultWriteTimeoutError
      );
      // 先頭を解放すると、連鎖した残り処理が順にほどけて最新版（v4）まで着地する。
      gate.release();
      const landed = await waitForCondition(() => vault.get(path) === markdownMod.conversationToMarkdown(v4), 4000);
      assert.equal(landed, true, "3回連続タイムアウトでも連鎖がほどけてv4が着地する");
      const shard = JSON.parse(vault.get(shardPath(v4.id))!);
      assert.equal(shard.files[path].contentHash, vaultMod.hashVaultText(markdownMod.conversationToMarkdown(v4)), "Registryもv4を指す");
      // 対象は固まっていない：続くv5の書き込みが通常どおり完了し、台帳も進む。
      await dbMod.putConversation(v5);
      vaultMod.__setVaultWriteTimeoutMsForTests(10_000);
      await vaultMod.writeConversationMarkdown(vault.root(), v5);
      assert.equal(vault.get(path), markdownMod.conversationToMarkdown(v5));
      assert.equal(await vaultMod.isAlreadySyncedToVault("conversation", v5.id, T5), true);
      assert.equal(await vaultMod.hasDetachedVaultWriteInFlightAnyTab(`conversation:${v5.id}`), false, "残り処理もfenceも残っていない");
    } finally {
      vaultMod.__setVaultWriteTimeoutMsForTests(null);
    }
  } finally {
    restoreNavigator();
  }
});

// ===========================================================================
// Issue #69 修正ラウンド3：Recovery書き込みの残り処理の追跡（Codex再レビュー
// [P1]、head 653309bd）への回帰テスト。
// 修正前：runRecoveryVaultWriteは順序キー無しで積まれるため、タイムアウトした
// Recovery書き込みの残り処理はtail／fenceの追跡から漏れる。journalが完了扱いに
// なって通常保存が再開した後で旧い内容が遅れて着地し、新しい版を巻き戻す。
// 修正後：Recovery全体で共有する順序キーで残り処理を登録し、通常書き込みと
// reconcileはそのキーも確認する。タイムアウト自体はRecoveryにも適用される
// （呼び出し側の待ちは上限つきのまま）。
// ===========================================================================

test("Issue69 RecoveryWrite Ordering: タイムアウトしたRecovery書き込みの残り処理が終わるまで通常保存もreconcileも書かず、最終状態は新しい版で一致する", async () => {
  const restoreNavigator = installFakeNavigator();
  try {
    const vault = new FakeVault();
    seedVaultIdentityFile(vault);
    const v1 = conversation("i69-rec-write");
    const entry1 = await seedCanonical(v1);
    assert.equal((await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entry1)).status, "done");
    const path = `Conversations/${vaultMod.fileNameFor(v1.id, v1.startedAt)}`;
    assert.equal(vault.get(path), markdownMod.conversationToMarkdown(v1));

    // canonicalは新しい版（v2）へ進んでいるが、まだVaultには書かれていない。
    const v2 = conversation("i69-rec-write", { updatedAt: T2, turns: [{ role: "user", content: "2版目の発言", timestamp: T2 }] });
    await dbMod.putConversation(v2);

    const gate = deferred();
    vault.gateNextClose(path, gate.promise);
    vaultMod.__setVaultWriteTimeoutMsForTests(50);
    try {
      // Recoveryが旧い内容（v1のMarkdown）を同じファイルへ書く途中で止まり、
      // タイムアウトする。タイムアウト自体はRecoveryにも適用される（呼び出しは
      // 上限つきで失敗する）が、残り処理は裏で続いている。
      const recoveryWrite = vaultMod.runRecoveryVaultWrite(async () => {
        const dir = await vault.root().getDirectoryHandle("Conversations", { create: true });
        await vaultMod.vaultRecoveryPrimitives.writeFileInDir(dir, vaultMod.fileNameFor(v1.id, v1.startedAt), markdownMod.conversationToMarkdown(v1), "recovery markdown");
      });
      await assert.rejects(
        recoveryWrite,
        (error: unknown) => error instanceof vaultMod.VaultWriteTimeoutError,
        "Recovery書き込みにもタイムアウトが適用される"
      );
      // 残り処理が裏で続いている間、reconcileはこの記録を書かずpendingを返す
      // （修正前は順序キー無しで追跡から漏れるため、outbox-entry-staleとして
      // 素通りし、通常保存も即座に完了してしまう）。
      const during = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), (await dbMod.getVaultOutboxEntry(entry1.id))!);
      assert.equal(during.status, "pending", "Recoveryの残り処理がある間はreconcileしない");
      assert.equal(during.reason, "vault-write-in-flight");
      assert.equal(vault.get(path), markdownMod.conversationToMarkdown(v1), "reconcileはまだ書いていない");
      // 同じ会話の通常保存（v2）も、残り処理が終わるまで開始しない。
      vaultMod.__setVaultWriteTimeoutMsForTests(10_000);
      const pSave = vaultMod.writeConversationMarkdown(vault.root(), v2);
      assert.equal(await isStillPending(pSave), true, "通常保存はRecoveryの残り処理の完了を待つ");
      assert.equal(vault.get(path), markdownMod.conversationToMarkdown(v1), "Recoveryの書き込みはまだ着地していない");
      // 解放すると、まずRecoveryの残り処理（v1の内容）が着地し、その後に通常
      // 保存（v2）が書くため、最終状態は新しい版で一致する（巻き戻らない）。
      gate.release();
      await pSave;
      assert.equal(vault.get(path), markdownMod.conversationToMarkdown(v2), "最終内容は新しい版v2");
      const shard = JSON.parse(vault.get(shardPath(v2.id))!);
      assert.equal(shard.files[path].contentHash, vaultMod.hashVaultText(markdownMod.conversationToMarkdown(v2)), "Registryも新しい版を指す");
      assert.equal(await vaultMod.isAlreadySyncedToVault("conversation", v2.id, T2), true, "台帳も新しい版で進んでいる");
      // 残り処理が終わればreconcileも収束し、追跡も残らない。
      const after = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), (await dbMod.getVaultOutboxEntry(entry1.id))!);
      assert.equal(after.status, "done");
      let recoveryCleared = false;
      for (let i = 0; i < 50 && !recoveryCleared; i++) {
        // vault.tsのRECOVERY_WRITE_SEQUENCE_KEY（"recovery"）と同じ共有キー。
        recoveryCleared = !(await vaultMod.hasDetachedVaultWriteInFlightAnyTab("recovery"));
        if (!recoveryCleared) await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(recoveryCleared, true, "Recoveryの残り処理もfenceも残っていない");
    } finally {
      vaultMod.__setVaultWriteTimeoutMsForTests(null);
    }
  } finally {
    restoreNavigator();
  }
});

// ===========================================================================
// Issue #69 修正ラウンド5（Codex再レビュー [P1]、head 50150ab5）：
// 通常保存Aがタイムアウトし、残り処理が葉ロック（index）を保持したまま裏で
// 続いている間に、別記録Bのセッション中reconcile駆動が保存ロックを握ったまま
// その葉ロックを無制限に待ち続け、セッション中の全保存が止まる。
// 修正は2層：(1) 駆動の入口で残り処理の有無を確認し、あれば駆動を見送る
// （`reconcilePendingOutboxInSession`）。(2) 葉ロックの取得待ち自体に上限を
// 設ける（`requestBoundedVaultLock`）ため、入口確認を経ない駆動でも待ちは
// 有限で終わる。以下の2テストはそれぞれの層を個別に検証する。
// ===========================================================================

const bootstrapMod = require(path.join(OUT, "lib/saveFoundationBootstrap.js")) as typeof import("./saveFoundationBootstrap");
const saveLockMod = require(path.join(OUT, "lib/vaultSaveLock.js")) as typeof import("./vaultSaveLock");
const journalMod = require(path.join(OUT, "lib/vaultRecoveryJournal.js")) as typeof import("./vaultRecoveryJournal");

/** 記録Aを「index.jsonのcloseで止まり、葉ロックを保持したままタイムアウトした残り処理」にする共通準備。 */
async function parkConversationWriteInIndexLock(vault: FakeVault, id: string): Promise<{ gate: { promise: Promise<void>; release: () => void }; path: string }> {
  const v1 = conversation(id);
  const entry = await seedCanonical(v1);
  assert.equal((await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entry)).status, "done");
  const path = `Conversations/${vaultMod.fileNameFor(v1.id, v1.startedAt)}`;
  const v2 = conversation(id, { updatedAt: T2, turns: [{ role: "user", content: "2版目の発言", timestamp: T2 }] });
  await dbMod.putConversation(v2);
  const gate = deferred();
  vault.gateNextClose(".tsumugi/index.json", gate.promise);
  vaultMod.__setVaultWriteTimeoutMsForTests(50);
  await assert.rejects(
    vaultMod.writeConversationMarkdown(vault.root(), v2),
    (error: unknown) => error instanceof vaultMod.VaultWriteTimeoutError,
    "Aの書き込みはタイムアウトする"
  );
  assert.equal(
    await waitForCondition(() => vaultMod.hasDetachedVaultWriteInFlight(`conversation:${id}`), 2000),
    true,
    "Aの残り処理が登録されている"
  );
  return { gate, path };
}

test("Issue69 Round5 ReconcileGate: 残り処理が葉ロックを保持している間、セッション中reconcile駆動は見送られ、後続の通常保存も止まらない", async () => {
  const restoreNavigator = installFakeNavigator();
  try {
    const vault = new FakeVault();
    seedVaultIdentityFile(vault);
    await dbMod.clearMemoryData();
    await dbMod.putVaultIdentityRecord(identity());
    assert.equal(await journalMod.isRecoveryBlockingNormalWrites(), false, "前提：Recovery journalはブロックしていない");
    const { gate } = await parkConversationWriteInIndexLock(vault, "i69-r5-gate-a");
    try {
      const entryB = await seedCanonical(conversation("i69-r5-gate-b"));
      // 修正前：駆動は保存ロックを握ったままindexロックを無制限に待ち、ここが
      // 制限時間内に返らない。修正後：残り処理を見て即座にnullで見送る。
      const drive = bootstrapMod.reconcilePendingOutboxInSession(vault.root());
      const outcome = await Promise.race([
        drive.then((v) => ({ settled: true as const, v })),
        new Promise<{ settled: false }>((r) => setTimeout(() => r({ settled: false }), 4000)),
      ]);
      assert.equal(outcome.settled, true, "駆動は制限時間内に返る（保存ロックを握ったまま葉ロックを待たない）");
      assert.equal(outcome.settled && outcome.v, null, "残り処理がある間は駆動を見送る");
      assert.equal((await dbMod.getVaultOutboxEntry(entryB.id))!.status, "pending", "Bはpendingのまま残る");
      // 残り処理が終われば、Bは収束し、通常保存も通常どおり完了する。
      // 注：このテストファイルでは「Issue69 Queue」テストが、決して終わらない
      // 書き込みの残り処理をモジュール内に意図的に残したままにする（あの再現の
      // 本質）。そのため全体の有無（hasAny〜）はこのプロセスでは常時trueになり、
      // 駆動の再実行そのものはここでは検証できない（駆動が通常どおり実行される
      // ことは、saveFoundationBootstrap.test.tsのInSessionテスト群が担保する）。
      // ここでは対象キー単位で残り処理の解消を確認し、Bの収束は記録単位の
      // reconcileで、保存系の健全性は通常保存の完了で確認する。
      gate.release();
      assert.equal(
        await waitForCondition(() => !vaultMod.hasDetachedVaultWriteInFlight("conversation:i69-r5-gate-a"), 4000),
        true,
        "Aの残り処理が終わる"
      );
      assert.equal(await vaultMod.hasDetachedVaultWriteInFlightAnyTab("conversation:i69-r5-gate-a"), false, "Aのfenceも解放されている");
      vaultMod.__setVaultWriteTimeoutMsForTests(null);
      const entryBAfter = (await dbMod.getVaultOutboxEntry(entryB.id))!;
      assert.equal((await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entryBAfter)).status, "done", "Bがdoneになる");
      const a3 = conversation("i69-r5-gate-a", { updatedAt: T3, turns: [{ role: "user", content: "3版目の発言", timestamp: T3 }] });
      await dbMod.putConversation(a3);
      await vaultMod.writeConversationMarkdown(vault.root(), a3);
      assert.equal(await vaultMod.isAlreadySyncedToVault("conversation", a3.id, T3), true, "通常保存が完了し台帳も進む");
    } finally {
      vaultMod.__setVaultWriteTimeoutMsForTests(null);
      gate.release();
    }
  } finally {
    restoreNavigator();
  }
});

test("Issue69 Round5 LeafLockBound: 入口確認を経ないreconcileでも、葉ロックの取得待ちは上限で諦められ、駆動全体が有限時間で返る", async () => {
  const restoreNavigator = installFakeNavigator();
  try {
    const vault = new FakeVault();
    seedVaultIdentityFile(vault);
    await dbMod.clearMemoryData();
    await dbMod.putVaultIdentityRecord(identity());
    const { gate } = await parkConversationWriteInIndexLock(vault, "i69-r5-leaf-a");
    try {
      const entryB = await seedCanonical(conversation("i69-r5-leaf-b"));
      saveLockMod.__setVaultLockWaitTimeoutMsForTests(50);
      // `reconcilePendingVaultOutbox`を直接駆動する（セッション中駆動の入口確認を
      // 経ない経路）。修正前：Bのindex更新が葉ロックを無制限に待ち、駆動全体が
      // 返らない。修正後：取得待ちが上限で諦められ、Bはpendingのまま駆動が返る。
      const pass = projectionMod.reconcilePendingVaultOutbox(makeEnv(vault));
      const outcome = await Promise.race([
        pass.then(() => ({ settled: true as const })),
        new Promise<{ settled: false }>((r) => setTimeout(() => r({ settled: false }), 5000)),
      ]);
      assert.equal(outcome.settled, true, "駆動は制限時間内に返る（葉ロックの取得待ちに上限がある）");
      assert.equal((await dbMod.getVaultOutboxEntry(entryB.id))!.status, "pending", "Bはpendingのまま残る（書かれていないため再試行可能）");
      gate.release();
      assert.equal(
        await waitForCondition(() => !vaultMod.hasDetachedVaultWriteInFlight("conversation:i69-r5-leaf-a"), 4000),
        true,
        "Aの残り処理が終わる"
      );
      saveLockMod.__setVaultLockWaitTimeoutMsForTests(null);
      vaultMod.__setVaultWriteTimeoutMsForTests(null);
      await projectionMod.reconcilePendingVaultOutbox(makeEnv(vault));
      assert.equal((await dbMod.getVaultOutboxEntry(entryB.id))!.status, "done", "残り処理が終わればBは収束する");
    } finally {
      saveLockMod.__setVaultLockWaitTimeoutMsForTests(null);
      vaultMod.__setVaultWriteTimeoutMsForTests(null);
      gate.release();
    }
  } finally {
    restoreNavigator();
  }
});

// ===========================================================================
// Issue #69 修正ラウンド6（Codex再レビュー [P1]、head 348badcc）：
// reconcile自身の書き込みの実I/Oが止まると、保存ロックを保持したまま駆動が
// 無期限に止まる（reconcileはキューを通らず投影primitiveを直接呼ぶため、
// キューのタイムアウトも葉ロックの取得上限も効かない。ラウンド5で残留と
// 明記していた件）。修正後は、reconcileの全書き込みがキューの件と同じ
// 上限＋残り処理の追跡を通る：止まった書き込みは対象キーの残り処理として
// 登録されてから失敗になり、entryはpendingに倒れて駆動は有限時間で返る。
// ===========================================================================

test("Issue69 Round6 ReconcileWriteBound: reconcileの書き込みが止まっても駆動は有限時間で返り、残り処理として追跡され、後続保存と収束が守られる", async () => {
  const restoreNavigator = installFakeNavigator();
  try {
    const vault = new FakeVault();
    seedVaultIdentityFile(vault);
    await dbMod.clearMemoryData();
    await dbMod.putVaultIdentityRecord(identity());
    assert.equal(await journalMod.isRecoveryBlockingNormalWrites(), false, "前提：Recovery journalはブロックしていない");
    // CとDを通常どおり確立する。
    const turnA = { role: "user", content: "ユーザー発言", timestamp: T } as const;
    const c1 = conversation("i69-r6-rec-c");
    const entryC1 = await seedCanonical(c1);
    assert.equal((await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entryC1)).status, "done");
    const d1 = conversation("i69-r6-rec-d");
    const entryD1 = await seedCanonical(d1);
    assert.equal((await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entryD1)).status, "done");
    const pathC = `Conversations/${vaultMod.fileNameFor(c1.id, c1.startedAt)}`;
    // Cのcanonicalをv2（v1への追記＝正当な後継）へ進め、新しいpending entryを用意する。
    const turnB = { role: "user", content: "2版目の発言", timestamp: T2 } as const;
    const c2 = conversation("i69-r6-rec-c", { updatedAt: T2, turns: [turnA, turnB] });
    const entryC2 = await seedCanonical(c2);
    // CのMarkdown書き込みのcloseを止める。駆動はセッション中駆動と同じく
    // 保存ロックの中で行う（Codexの再現形）。
    const gate = deferred();
    vault.gateNextClose(pathC, gate.promise);
    vaultMod.__setVaultWriteTimeoutMsForTests(50);
    try {
      const drive = saveLockMod.withVaultSaveLock(() => projectionMod.reconcilePendingVaultOutbox(makeEnv(vault)));
      const outcome = await Promise.race([
        drive.then(() => ({ settled: true as const })),
        new Promise<{ settled: false }>((r) => setTimeout(() => r({ settled: false }), 4000)),
      ]);
      assert.equal(outcome.settled, true, "駆動は制限時間内に返る（reconcile自身のI/Oに上限がある）");
      assert.equal((await dbMod.getVaultOutboxEntry(entryC2.id))!.status, "pending", "Cはpendingのまま残る（再試行可能）");
      // 止まった書き込みは「見えない残り処理」にならず、対象キーで追跡される。
      assert.equal(vaultMod.hasDetachedVaultWriteInFlight("conversation:i69-r6-rec-c"), true, "Cの残り処理が登録されている");
      assert.equal(vault.get(pathC), markdownMod.conversationToMarkdown(c1), "Cのファイルはまだ旧版のまま（着地していない）");
      // 後続の通常保存（別記録D）は、保存ロックが解放されているため完了する。
      vaultMod.__setVaultWriteTimeoutMsForTests(10_000);
      const d2 = conversation("i69-r6-rec-d", { updatedAt: T2, turns: [{ role: "user", content: "Dの2版目", timestamp: T2 }] });
      await dbMod.putConversation(d2);
      await vaultMod.writeConversationMarkdown(vault.root(), d2);
      assert.equal(await vaultMod.isAlreadySyncedToVault("conversation", d2.id, T2), true, "別記録の通常保存が完了する");
      // 同じ記録Cへの通常保存（v3）は、残り処理を追い越さない。
      const turnC = { role: "user", content: "3版目の発言", timestamp: T3 } as const;
      const c3 = conversation("i69-r6-rec-c", { updatedAt: T3, turns: [turnA, turnB, turnC] });
      await seedCanonical(c3);
      const pSave = vaultMod.writeConversationMarkdown(vault.root(), c3);
      // 巻き戻し防止の確認はrejectionまで含めて行うため、先に受け皿を用意する。
      const pSaveOutcome = pSave.then(() => "saved" as const, (error: unknown) => error);
      assert.equal(await isStillPending(pSave), true, "Cの通常保存は残り処理の完了を待つ");
      gate.release();
      // 残り処理（v2のMarkdown）が着地した後、通常保存は実ファイル（v2）と
      // Registry（v1）の食い違いを検出して保留される（既存の安全機構。
      // 旧版への巻き戻しは起きず、ファイルは着地したv2のまま）。
      const saveError = await pSaveOutcome;
      assert.ok(saveError instanceof vaultMod.VaultRecordNeedsResyncError, "通常保存はneeds-resyncで保留される（巻き戻しはしない）");
      assert.equal(vault.get(pathC), markdownMod.conversationToMarkdown(c2), "ファイルは着地したv2のまま（v3でもv1でもない）");
      assert.equal(
        await waitForCondition(() => !vaultMod.hasDetachedVaultWriteInFlight("conversation:i69-r6-rec-c"), 4000),
        true,
        "Cの残り処理が終わる"
      );
      // 次の駆動でCは収束する：Markdownはv3へ更新され、Registryも追随し、entryはdoneになる。
      await projectionMod.reconcilePendingVaultOutbox(makeEnv(vault));
      assert.equal(vault.get(pathC), markdownMod.conversationToMarkdown(c3), "最終内容は最新版v3");
      const shard = JSON.parse(vault.get(shardPath(c3.id))!);
      assert.equal(shard.files[pathC].contentHash, vaultMod.hashVaultText(markdownMod.conversationToMarkdown(c3)), "Registryも最新版を指す");
      assert.equal((await dbMod.getVaultOutboxEntry(entryC2.id))!.status, "done", "Cのentryが収束する");
    } finally {
      vaultMod.__setVaultWriteTimeoutMsForTests(null);
      gate.release();
    }
  } finally {
    restoreNavigator();
  }
});

// ===========================================================================
// 入り口再編・単位4-1：書き戻し遮断・保留ゲート・マーカー投影
// ===========================================================================

const noteSrcMod = require(path.join(OUT, "lib/noteSource.js")) as typeof import("./noteSource");
const U4_DAY = "2026-12-15";
const u4NoteSource = (id: string, content: string, currentMemoryIds: string[] = [], updatedAt: string = T): Source =>
  noteSrcMod.withNoteCaptureState(
    { id, sourceType: "note", title: "メモ", content, sourceDetail: { format: "note/1", currentMemoryIds: "[]" }, createdAt: T, updatedAt } as Source,
    { capturedHash: noteSrcMod.noteContentHash(content), currentMemoryIds },
  );
const u4NoteMemory = (id: string, sourceId: string): MemoryObject => ({
  ...memory(id, U4_DAY), conversationId: undefined, sourceId,
  metadata: { ...memMeta, sourceType: "note", sourceDetail: { sourceId } },
} as unknown as MemoryObject);

test("unit4-1 projection: suspended note Memory is held at dispatch, Vault untouched, repeat does not increment attempt", async () => {
  await dbMod.clearMemoryData();
  await dbMod.putVaultIdentityRecord(identity());
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const src = u4NoteSource("u4-p-note-1", "本文", ["u4-p-mem-1"]);
  await dbMod.putSourceWithOutbox(src);
  await dbMod.markNoteSourcesConfirmed(["u4-p-note-1"], undefined, T);
  const entry = await dbMod.putMemoryObjectWithOutbox(u4NoteMemory("u4-p-mem-1", "u4-p-note-1"));
  assert.equal(entry.status, "pending");
  // 編集で利用停止（entryはpendingのまま残る状況をdispatchで止める）
  await dbMod.putSourceWithOutbox({ ...src, content: "編集後", updatedAt: "2026-12-15T01:00:00.000Z" } as Source);
  const writesBefore = vault.writeCount;
  const result = await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), (await dbMod.getVaultOutboxEntry("memory:u4-p-mem-1"))!);
  assert.deepEqual(result, { status: "held", reason: "note-memory-suspended" });
  assert.equal(vault.writeCount, writesBefore, "Vaultへ書かない");
  const held = (await dbMod.getVaultOutboxEntry("memory:u4-p-mem-1"))!;
  assert.equal(held.status, "held");
  const again = await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), held);
  assert.deepEqual(again, { status: "held", reason: "note-memory-suspended" });
  assert.equal((await dbMod.getVaultOutboxEntry("memory:u4-p-mem-1"))!.attempt.count, held.attempt.count, "繰り返しでattemptを増やさない");
  assert.equal(vault.writeCount, writesBefore);
});

test("unit4-1 projection: unconfirmed note Memory held; Source projection confirms and requeues, then Memory projects", async () => {
  await dbMod.clearMemoryData();
  await dbMod.putVaultIdentityRecord(identity());
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const src = u4NoteSource("u4-p-note-2", "本文", ["u4-p-mem-2"]);
  const srcEntry = await dbMod.putSourceWithOutbox(src);
  const memEntry = await dbMod.putMemoryObjectWithOutbox(u4NoteMemory("u4-p-mem-2", "u4-p-note-2"));
  assert.equal(memEntry.status, "held");
  assert.equal(memEntry.heldReason, "note-source-unconfirmed");
  const srcResult = await projectionMod.reconcileSourceOutboxEntry(makeEnv(vault), srcEntry);
  assert.equal(srcResult.status, "done");
  assert.equal((await dbMod.getVaultOutboxEntry("memory:u4-p-mem-2"))!.status, "pending", "Source投影成功で自動再開");
  const memResult = await projectionMod.reconcileMemoryOutboxEntry(makeEnv(vault), (await dbMod.getVaultOutboxEntry("memory:u4-p-mem-2"))!);
  assert.equal(memResult.status, "done");
  assert.ok(vault.get(memoryDayPath(U4_DAY))?.includes("u4-p-mem-2"));
});

test("unit4-1 projection: marker canonical under tombstone projects as successor; external edit still conflicts; deleted-overlay body held", async () => {
  await dbMod.clearMemoryData();
  await dbMod.putVaultIdentityRecord(identity());
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const body = u4NoteSource("u4-p-note-3", "消える本文");
  const bodyEntry = await dbMod.putSourceWithOutbox(body);
  assert.equal((await projectionMod.reconcileSourceOutboxEntry(makeEnv(vault), bodyEntry)).status, "done");
  const path3 = sourcePath(body);
  assert.ok(vault.get(path3)?.includes("消える本文"));
  // tombstone + マーカーcanonical：heldにせず通常successorとして投影
  const cur = (await dbMod.readMemoryRepairSettings([dbMod.TOMBSTONES_KEY]))[dbMod.TOMBSTONES_KEY] ?? null;
  const map = cur ? JSON.parse(cur) : {};
  map["source:u4-p-note-3"] = { v: 1, kind: "source", id: "u4-p-note-3", deletedAt: "2026-12-15T02:00:00.000Z", vault: "unverified", cascade: true, sourceType: "note", deletedSourceUpdatedAt: body.updatedAt, deletedSourceHash: noteSrcMod.noteContentHash(body.content) };
  await dbMod.commitMaintenanceRestore({ memories: [], conversations: [], outbox: [], syncLedger: [], settings: [{ key: dbMod.TOMBSTONES_KEY, expectCurrent: cur, target: JSON.stringify(map) }] });
  const marker = noteSrcMod.makeNoteDeletionMarker(body, "2026-12-15T02:00:00.000Z");
  const markerEntry = await dbMod.putSourceWithOutbox(marker);
  assert.equal(markerEntry.status, "pending");
  assert.equal((await projectionMod.reconcileSourceOutboxEntry(makeEnv(vault), markerEntry)).status, "done");
  assert.ok(!vault.get(path3)?.includes("消える本文"), "本文はVaultから消える");
  assert.ok(vault.get(path3)?.includes("削除済み"));
  // 外部編集がある場合はマーカーでも上書きしない
  const external = vault.get(path3)!.replace("削除済み", "外部編集");
  vault.put(path3, external);
  const marker2 = noteSrcMod.makeNoteDeletionMarker(body, "2026-12-15T03:00:00.000Z");
  const marker2Entry = await dbMod.putSourceWithOutbox(marker2);
  const conflictResult = await projectionMod.reconcileSourceOutboxEntry(makeEnv(vault), marker2Entry);
  assert.equal(conflictResult.status, "held");
  assert.equal(vault.get(path3), external, "外部編集を上書きしない");
  // 削除overlay下の本文canonicalは held（source-deleted-overlay）
  await dbMod.clearNoteInvalidationState();
  const overlayBody = u4NoteSource("u4-p-note-4", "本文");
  const overlayEntry = await dbMod.putSourceWithOutbox(overlayBody);
  await dbMod.recordNoteOverlay("u4-p-note-4", { kind: "deleted", deletedAt: T, vaultUpdatedAt: T }, T);
  const writesBefore = vault.writeCount;
  const overlayResult = await projectionMod.reconcileSourceOutboxEntry(makeEnv(vault), overlayEntry);
  assert.deepEqual(overlayResult, { status: "held", reason: "source-deleted-overlay" });
  assert.equal(vault.writeCount, writesBefore);
  await dbMod.clearNoteInvalidationState();
});

test("unit4-2 projection marker guard: registered Vault revision newer than the confirmed version is held, never overwritten; converges after the plan writes the marker", async () => {
  await dbMod.clearMemoryData();
  await dbMod.putVaultIdentityRecord(identity());
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  // Confirmed version (this device) projected normally first.
  const body = u4NoteSource("u4-p-note-6", "確認した本文");
  const bodyEntry = await dbMod.putSourceWithOutbox(body);
  assert.equal((await projectionMod.reconcileSourceOutboxEntry(makeEnv(vault), bodyEntry)).status, "done");
  const path6 = sourcePath(body);
  // Another device saved a newer revision and registered it (Registry hash proof
  // matches), still older than the deletion marker below: successor + Registry
  // proof alone would overwrite it.
  const newer = { ...body, content: "別端末で編集した本文", title: "別端末", updatedAt: "2026-12-15T01:00:00.000Z" } as Source;
  const newerText = markdownMod.sourceToMarkdown(newer);
  vault.put(path6, newerText);
  const shard = JSON.parse(vault.get(shardPath(body.id))!);
  shard.files[path6].contentHash = vaultMod.hashVaultText(newerText);
  shard.files[path6].size = newerText.length;
  vault.put(shardPath(body.id), JSON.stringify(shard));
  // Local deletion confirmed against `body` only (guard on the tombstone).
  const cur = (await dbMod.readMemoryRepairSettings([dbMod.TOMBSTONES_KEY]))[dbMod.TOMBSTONES_KEY] ?? null;
  const map = cur ? JSON.parse(cur) : {};
  map["source:u4-p-note-6"] = {
    v: 1, kind: "source", id: "u4-p-note-6", deletedAt: "2026-12-15T02:00:00.000Z", vault: "unverified",
    cascade: true, sourceType: "note",
    deletedSourceUpdatedAt: body.updatedAt, deletedSourceHash: noteSrcMod.noteContentHash(body.content),
  };
  await dbMod.commitMaintenanceRestore({ memories: [], conversations: [], outbox: [], syncLedger: [], settings: [{ key: dbMod.TOMBSTONES_KEY, expectCurrent: cur, target: JSON.stringify(map) }] });
  const marker = noteSrcMod.makeNoteDeletionMarker(body, "2026-12-15T02:00:00.000Z");
  const markerEntry = await dbMod.putSourceWithOutbox(marker);
  const held = await projectionMod.reconcileSourceOutboxEntry(makeEnv(vault), markerEntry);
  assert.deepEqual(held, { status: "held", reason: "source-markdown-conflict" });
  assert.equal(vault.get(path6), newerText, "unconfirmed Vault revision is not overwritten");
  assert.equal((await dbMod.getVaultOutboxEntry(markerEntry.id))!.status, "held");
  // Explicit re-confirmation runs the deletion plan, which writes the marker and
  // its Registry hash; the held projection then converges as a no-op.
  const markerText = markdownMod.sourceToMarkdown(marker);
  vault.put(path6, markerText);
  const shard2 = JSON.parse(vault.get(shardPath(body.id))!);
  shard2.files[path6].contentHash = vaultMod.hashVaultText(markerText);
  shard2.files[path6].size = markerText.length;
  vault.put(shardPath(body.id), JSON.stringify(shard2));
  const done = await projectionMod.reconcileSourceOutboxEntry(makeEnv(vault), (await dbMod.getVaultOutboxEntry(markerEntry.id))!);
  assert.equal(done.status, "done");
  assert.equal(vault.get(path6), markerText);
});

test("unit4-1 bootstrap integrity: accepted-divergence entry with absent Vault copy is dispatch-held when suspended (no write-back)", async () => {
  await dbMod.clearMemoryData();
  await dbMod.putVaultIdentityRecord(identity());
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  // Source不在＝利用停止のメモ由来Memory。done entry + accepted marker、Vaultコピー不在。
  const mem = u4NoteMemory("u4-p-mem-5", "u4-p-missing");
  await dbMod.putMemoryObject(mem);
  const doneEntry = {
    id: "memory:u4-p-mem-5", recordType: "memory", recordId: "u4-p-mem-5", recordUpdatedAt: mem.updatedAt,
    steps: { markdown: "done", registry: "done", history: "done", index: "done", ledger: "done" },
    attempt: { count: 0, lastError: null, lastAttemptAt: null }, status: "done", heldReason: null,
    createdAt: T, updatedAt: T,
  } as never;
  await dbMod.putVaultOutboxEntry(doneEntry);
  const cur = (await dbMod.readMemoryRepairSettings([dbMod.ACCEPTED_DIVERGENCE_KEY]))[dbMod.ACCEPTED_DIVERGENCE_KEY] ?? null;
  await dbMod.commitMaintenanceRestore({
    memories: [], conversations: [], outbox: [], syncLedger: [],
    settings: [{ key: dbMod.ACCEPTED_DIVERGENCE_KEY, expectCurrent: cur, target: JSON.stringify({ "memory:u4-p-mem-5": mem.updatedAt }) }],
  });
  const writesBefore = vault.writeCount;
  await projectionMod.reconcileDoneVaultOutboxIntegrity(makeEnv(vault));
  const after = (await dbMod.getVaultOutboxEntry("memory:u4-p-mem-5"))!;
  assert.equal(after.status, "held", "accepted divergence経路でもdispatch遮断でheld");
  assert.equal(after.heldReason, "note-memory-suspended");
  assert.equal(vault.writeCount, writesBefore, "Vaultへ書き戻さない");
  assert.equal(vault.get(memoryDayPath(U4_DAY)), undefined);
});

// F2 第1段階（2026-12-28）：管理indexの決定的破損はpending再試行ではなくheldに分類する。
// 形状不正は事前確認（書き手と共有の形状判定）で、0バイトは書き手のstrict読みで検出する。
// heldになることで、要確認の特定・削除・修復の出口（pendingがある間は削除不可）に到達できる。

test("F2: a shape-invalid history month file (parseable, days is an array) is held as history-unreadable, bytes untouched", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const c = conversation("f2-hist-shape-1");
  const entry = await seedCanonical(c);
  const malformed = JSON.stringify({ version: 2, month: "2026-03", days: [] });
  vault.put(monthPath(c.startedAt.slice(0, 10)), malformed);
  const result = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entry);
  assert.equal(result.status, "held");
  assert.equal(result.status === "held" ? result.reason : "", "history-unreadable");
  assert.equal(vault.get(monthPath(c.startedAt.slice(0, 10))), malformed);
  assert.equal((await dbMod.getVaultOutboxEntry(entry.id))!.status, "held");
});

test("F2: a shape-invalid history-meta.json (months is an array) is held as history-meta-unreadable, month untouched", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const c = conversation("f2-meta-shape-1");
  const entry = await seedCanonical(c);
  const malformedMeta = JSON.stringify({ version: 1, months: [] });
  vault.put(".tsumugi/history-meta.json", malformedMeta);
  const result = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entry);
  assert.equal(result.status, "held");
  assert.equal(result.status === "held" ? result.reason : "", "history-meta-unreadable");
  assert.equal(vault.get(".tsumugi/history-meta.json"), malformedMeta);
  assert.equal(vault.get(monthPath(c.startedAt.slice(0, 10))), undefined, "no partial month write");
});

test("F2: a 0-byte index.json is held as index-unreadable (not retried as pending forever), bytes untouched", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const c = conversation("f2-index-empty-1");
  const entry = await seedCanonical(c);
  vault.put(".tsumugi/index.json", "");
  const result = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entry);
  assert.equal(result.status, "held");
  assert.equal(result.status === "held" ? result.reason : "", "index-unreadable");
  assert.equal(vault.get(".tsumugi/index.json"), "");
});

test("F2: a shape-invalid index.json (array) is held as index-unreadable, bytes untouched", async () => {
  const vault = new FakeVault();
  seedVaultIdentityFile(vault);
  const c = conversation("f2-index-shape-1");
  const entry = await seedCanonical(c);
  vault.put(".tsumugi/index.json", "[]");
  const result = await projectionMod.reconcileConversationOutboxEntry(makeEnv(vault), entry);
  assert.equal(result.status, "held");
  assert.equal(result.status === "held" ? result.reason : "", "index-unreadable");
  assert.equal(vault.get(".tsumugi/index.json"), "[]");
});
