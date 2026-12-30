/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-this-alias */
/**
 * Vault Recovery Apply（Phase 2 初期版）の回帰テスト。
 * 実行方法：`npm run test:recovery-apply`（tsconfig.recovery.jsonでコンパイルし、node --testで実行する）。
 * 実Vault・実IndexedDBは使わない。インメモリの疑似ファイルシステムと、疑似の同期台帳／journal storeを使う。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import Module from "node:module";

const OUT = path.join(__dirname, "..");
const origResolve = (Module as unknown as { _resolveFilename: (request: string, ...rest: unknown[]) => string })._resolveFilename;
(Module as unknown as { _resolveFilename: (request: string, ...rest: unknown[]) => string })._resolveFilename = function (request: string, ...rest: unknown[]) {
  return origResolve.call(this, request.startsWith("@/") ? path.join(OUT, request.slice(2)) : request, ...rest);
};

// Exercise real db.ts transactions in the narrow repair integration fixtures.
const loader = Module as unknown as { _load: (request: string, parent?: unknown, main?: boolean) => unknown };
const previousLoad = loader._load;
loader._load = function(request, parent, main) {
  if (request === "idb") return require("./fakeIdb");
  return previousLoad.call(this, request, parent, main);
};

type Conversation = import("./types").Conversation;
type MemoryObject = import("./types").MemoryObject;
type Source = import("./types").Source;
const vaultMod = require("./vault") as typeof import("./vault");
const markdownMod = require("./markdown") as typeof import("./markdown");
const journalMod = require("./vaultRecoveryJournal") as typeof import("./vaultRecoveryJournal");
const applyMod = require("./vaultRecoveryApply") as typeof import("./vaultRecoveryApply");

// ---------------------------------------------------------------------------
// インメモリ疑似ファイルシステム（書き込み対応）
// ---------------------------------------------------------------------------

class FakeFile {
  constructor(public content: string, public mtime: number) {}
}

class FakeVault {
  files = new Map<string, FakeFile>();
  private clock = 1;
  writeShouldFail = new Set<string>();
  /** path→次回そのpathへcloseされるときに書く、parse不能なgarbage文字列（failure injection、一発だけ）。 */
  corruptOnCommit = new Map<string, string>();
  /**
   * テスト専用（Issue #69 修正ラウンド6）：指定pathの「次の1回だけ」のwritable closeを、
   * テストが渡したPromiseが解決するまで止める。止まっている間は内容は着地しない
   * （`vaultProjection.test.ts`のFakeVaultと同じ仕掛け）。タイムアウトした通常保存の
   * 残り処理が裏で続いている状態を決定的に再現するために使う。
   */
  private closeGates = new Map<string, Promise<void>[]>();
  gateNextClose(pathStr: string, gate: Promise<void>) {
    const queue = this.closeGates.get(pathStr) ?? [];
    queue.push(gate);
    this.closeGates.set(pathStr, queue);
  }
  /**
   * B1-A/B/D対応：OPFSの「直接write→truncate」経路で、truncate自体は実際にファイルへ反映された
   * うえで、その後の段階（flush/close）でエラーが返る、という状況の再現（`corruptOnCommit`と違い、
   * 内容の書き換え＝garbageの反映と、closeの失敗＝action()自体のthrowが同時に起きる。一発だけ）。
   */
  corruptThenThrow = new Map<string, string>();
  writeCount = 0;

  root(): FileSystemDirectoryHandle {
    return this.dir("");
  }

  private dir(prefix: string): FileSystemDirectoryHandle {
    const self = this;
    return {
      kind: "directory",
      name: prefix.split("/").pop() ?? "",
      async getDirectoryHandle(name: string, options?: { create?: boolean }) {
        const path = prefix ? `${prefix}/${name}` : name;
        const hasChildren = [...self.files.keys()].some((k) => k.startsWith(`${path}/`));
        if (!hasChildren) {
          if (!options?.create) throw new DOMException("no such directory", "NotFoundError");
        }
        return self.dir(path);
      },
      async getFileHandle(name: string, options?: { create?: boolean }) {
        const filePath = prefix ? `${prefix}/${name}` : name;
        if (!self.files.has(filePath)) {
          if (!options?.create) throw new DOMException("no such file", "NotFoundError");
        }
        return self.file(filePath);
      },
      async *entries() {
        const children = new Map<string, "directory" | "file">();
        for (const p of self.files.keys()) {
          if (prefix && !p.startsWith(`${prefix}/`)) continue;
          if (!prefix && p.includes("/") === false && !self.files.has(p)) continue;
          const rel = prefix ? p.slice(prefix.length + 1) : p;
          const first = rel.split("/")[0];
          children.set(first, rel.includes("/") ? "directory" : "file");
        }
        for (const [name, kind] of children) {
          const childPath = prefix ? `${prefix}/${name}` : name;
          yield [name, kind === "directory" ? self.dir(childPath) : self.file(childPath)] as [string, FileSystemHandle];
        }
      },
      async removeEntry(name: string) {
        const filePath = prefix ? `${prefix}/${name}` : name;
        if (!self.files.has(filePath)) throw new DOMException("no such file", "NotFoundError");
        if (self.writeShouldFail.has(filePath)) throw new Error("simulated write failure");
        self.files.delete(filePath);
      },
    } as unknown as FileSystemDirectoryHandle;
  }

  private file(filePath: string): FileSystemFileHandle {
    const self = this;
    return {
      kind: "file",
      name: filePath.split("/").pop(),
      async getFile() {
        const f = self.files.get(filePath);
        if (!f) throw new DOMException("no such file", "NotFoundError");
        return { size: f.content.length, lastModified: f.mtime, async text() { return f.content; } } as unknown as File;
      },
      async createWritable() {
        return {
          async write(content: string) {
            (this as unknown as { _pending: string })._pending = content;
          },
          async close() {
            self.writeCount += 1;
            const closeGate = self.closeGates.get(filePath)?.shift();
            if (closeGate) await closeGate;
            // OPFS write経路（直接write→truncate→flush）が途中で止まった場合の再現：本来書くべき内容の
            // 代わりに、parse不能なgarbageを一度だけ書き込む（failure injection。corruptOnCommitを
            // writeShouldFailより先に見ることで、「1回目のwrite（本来の書き込み）はgarbageを残して
            // “成功”するが、2回目のwrite（backupからの復元試行）はwriteShouldFail側で失敗する」という
            // 順序を、同じpathへ両方セットするだけで組み立てられるようにする）。
            const garbage = self.corruptOnCommit.get(filePath);
            if (garbage !== undefined) {
              self.corruptOnCommit.delete(filePath);
              self.clock += 1;
              self.files.set(filePath, new FakeFile(garbage, self.clock));
              return;
            }
            const garbageThenThrow = self.corruptThenThrow.get(filePath);
            if (garbageThenThrow !== undefined) {
              self.corruptThenThrow.delete(filePath);
              self.clock += 1;
              self.files.set(filePath, new FakeFile(garbageThenThrow, self.clock)); // truncate自体は実際に反映される
              throw new Error("simulated write failure after partial truncate"); // action()自体がthrowする
            }
            if (self.writeShouldFail.has(filePath)) throw new Error("simulated write failure");
            self.clock += 1;
            self.files.set(filePath, new FakeFile((this as unknown as { _pending: string })._pending, self.clock));
          },
        };
      },
    } as unknown as FileSystemFileHandle;
  }

  put(pathStr: string, content: string) {
    this.clock += 1;
    this.files.set(pathStr, new FakeFile(content, this.clock));
  }
  /** `put()`済みpathの実際のmtime（Registry entryのfixtureに正しい値を埋めるため）。 */
  mtimeOf(pathStr: string): number {
    const f = this.files.get(pathStr);
    if (!f) throw new Error(`mtimeOf: no such file in fixture: ${pathStr}`);
    return f.mtime;
  }
  get(pathStr: string): string | undefined {
    return this.files.get(pathStr)?.content;
  }
}

// ---------------------------------------------------------------------------
// 疑似DB（IndexedDB相当）／journal store／同期台帳
// ---------------------------------------------------------------------------

class FakeDb {
  conversations = new Map<string, Conversation>();
  memories = new Map<string, MemoryObject>();
  sources = new Map<string, Source>();
  ledger = new Map<string, string>();
  journal: string | undefined;
  journalWriteShouldFail = false;
  activeVaultEpoch = 0;

  snapshot(): import("./vaultRecovery").RecoveryLocalSnapshot {
    return {
      conversations: [...this.conversations.values()].map(clone),
      memories: [...this.memories.values()].map(clone),
      sources: [...this.sources.values()].map(clone),
      sync: Object.fromEntries(this.ledger),
    };
  }

  journalStore(): import("./vaultRecoveryJournal").RecoveryJournalStore {
    const self = this;
    return {
      async read() { return self.journal; },
      async write(text: string) {
        if (self.journalWriteShouldFail) throw new Error("simulated journal write failure");
        self.journal = text;
      },
    };
  }
}

function clone<T>(v: T): T { return JSON.parse(JSON.stringify(v)); }

function makeEnv(db: FakeDb, vault: FakeVault, overrides: Partial<import("./vaultRecoveryApply").RecoveryApplyEnv> = {}): import("./vaultRecoveryApply").RecoveryApplyEnv {
  let seq = 0;
  return {
    root: vault.root(),
    readLocalSnapshot: async () => db.snapshot(),
    readRecord: async (type, id) => {
      const pool = type === "conversation" ? db.conversations : type === "source" ? db.sources : db.memories;
      const v = pool.get(id);
      return v ? clone(v) : undefined;
    },
    store: db.journalStore(),
    readLedger: async (key: string) => db.ledger.get(key),
    writeLedger: async (key: string, value: string) => { db.ledger.set(key, value); },
    readWorld: async () => ({ activeVaultEpoch: db.activeVaultEpoch, committedVaultEpoch: db.activeVaultEpoch, registryGenerationEpoch: 0, journalVersion: "current", backend: "opfs" }),
    runWrite: async (task) => task(),
    now: () => "2026-09-27T00:00:00.000Z",
    newId: () => `id-${++seq}`,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// fixture
// ---------------------------------------------------------------------------

const T = "2026-09-20T09:00:00.000Z";
const meta = { id: "meta", source: "ai-capture" as const, schemaVersion: "0.1", createdAt: T, updatedAt: T };
function conversation(id: string, overrides: Partial<Conversation> = {}): Conversation {
  return {
    id, persona: "companion", status: "captured", startedAt: T, endedAt: T, createdAt: T, updatedAt: T,
    turns: [{ role: "user", content: "テスト発言", timestamp: T }], memoryObjectIds: [],
    metadata: { ...meta }, ...overrides,
  } as Conversation;
}
function memory(id: string, overrides: Partial<MemoryObject> = {}): MemoryObject {
  return {
    id, date: T, content: "内容", summary: "要約", types: ["event"], conversationId: "c1", keywords: [],
    links: [], themeIds: [], personIds: [], emotionIds: [], goalIds: [], ideaIds: [], eventIds: [],
    createdAt: T, updatedAt: T, metadata: { ...meta }, ...overrides,
  } as MemoryObject;
}
function reflection(id: string, overrides: Partial<MemoryObject> = {}): MemoryObject {
  return memory(id, { metadata: { ...meta, source: "system-generated" as const }, ...overrides });
}
function source(id: string, overrides: Partial<Source> = {}): Source {
  return {
    id, title: "素材", content: "素材本文", createdAt: T, updatedAt: T, sourceType: "note",
    ...overrides,
  } as Source;
}

async function applyOnce(
  db: FakeDb,
  vault: FakeVault,
  envOverrides: Partial<import("./vaultRecoveryApply").RecoveryApplyEnv> = {},
  confirmed?: import("./vaultRecoveryApply").RecoveryConfirmedSet,
  resumeOnly = false
) {
  return applyMod.applyRecovery(makeEnv(db, vault, envOverrides), confirmed, resumeOnly);
}

// ===========================================================================
// A/B/C: local-only-safe（Conversation／Reflection／Source）
// ===========================================================================

test("A: local-only-safe Conversationが復旧され、Markdown・index・History・Registry・台帳が揃う", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("c1"); db.conversations.set("c1", c);
  const result = await applyOnce(db, vault);
  assert.equal(result.status, "completed");
  assert.equal(result.recovered, 1);
  const path = `Conversations/${vaultMod.fileNameFor("c1", c.startedAt)}`;
  assert.equal(vault.get(path), markdownMod.conversationToMarkdown(c));
  assert.ok(JSON.parse(vault.get(".tsumugi/index.json")!)["c1"] === path);
  const bucket = vaultMod.vaultRegistryBucketOf("c1");
  const shard = JSON.parse(vault.get(`.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`)!);
  assert.equal(shard.records["c1"], path);
  assert.equal(shard.files[path].status, "ok");
  assert.equal(db.ledger.get("conversation:c1"), c.updatedAt);
  const monthIndex = JSON.parse(vault.get(`.tsumugi/history/${T.slice(0, 7)}.json`)!);
  assert.ok(monthIndex.days[T.slice(0, 10)].conversations.some((x: { id: string }) => x.id === "c1"));
});

test("B: local-only-safe Reflectionが1record1fileで復旧される", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const r = reflection("r1"); db.memories.set("r1", r);
  const result = await applyOnce(db, vault);
  assert.equal(result.status, "completed");
  assert.equal(result.recovered, 1);
  const path = `Memories/${vaultMod.fileNameFor("r1", r.date)}`;
  assert.equal(vault.get(path), markdownMod.memoryObjectToMarkdown(r));
  const monthIndex = JSON.parse(vault.get(`.tsumugi/history/${T.slice(0, 7)}.json`)!);
  assert.ok(monthIndex.days[T.slice(0, 10)].reflections.some((x: { id: string }) => x.id === "r1"));
});

test("C: local-only-safe Sourceが復旧される", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const s = source("s1"); db.sources.set("s1", s);
  const result = await applyOnce(db, vault);
  assert.equal(result.status, "completed");
  assert.equal(result.recovered, 1);
  const path = `Sources/${vaultMod.fileNameFor("s1", s.createdAt)}`;
  assert.equal(vault.get(path), markdownMod.sourceToMarkdown(s));
  assert.equal(db.ledger.get("source:s1"), s.updatedAt);
});

// ===========================================================================
// D: day-file不存在のMemory復旧
// ===========================================================================

test("D: day-fileが保存先に無い日は、同じ日のMemory全員をまとめて新規day-fileにする", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const m1 = memory("m1"), m2 = memory("m2", { summary: "別の要約" });
  db.memories.set("m1", m1); db.memories.set("m2", m2);
  const result = await applyOnce(db, vault);
  assert.equal(result.status, "completed");
  assert.equal(result.recovered, 2);
  const path = `Memories/${vaultMod.dayFileNameFor(T)}`;
  const text = vault.get(path)!;
  const parsed = markdownMod.parseMemoryDayFile(text);
  assert.deepEqual(parsed.map((m) => m.id).sort(), ["m1", "m2"]);
  const bucket = vaultMod.vaultRegistryBucketOf(vaultMod.dayFileRegistryKey(T.slice(0, 10)));
  const shard = JSON.parse(vault.get(`.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`)!);
  assert.deepEqual(shard.files[path].memberIds.sort(), ["m1", "m2"]);
});

test("D2: 同じ日にIndexedDB上でconflict等の他memberがいる場合は、day全体を保留する（部分作成しない）", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const m1 = memory("m1"), changed = memory("m2");
  db.memories.set("m1", m1); db.memories.set("m2", changed);
  vault.put(`Memories/${vaultMod.dayFileNameFor(T)}`, markdownMod.serializeMemoryDayFile([memory("m2", { summary: "違う内容" })]));
  const result = await applyOnce(db, vault);
  assert.equal(result.status, "nothing-to-do");
  assert.equal(result.recovered, 0);
  assert.ok(result.held >= 1);
});

// ===========================================================================
// E/F: equivalent-existing
// ===========================================================================

test("E: equivalent-existingで、不足しているindex/History/Registry/台帳だけを補う", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("c1");
  const path = "Conversations/moved.md";
  vault.put(path, markdownMod.conversationToMarkdown(c));
  db.conversations.set("c1", c);
  const result = await applyOnce(db, vault);
  assert.equal(result.status, "completed");
  assert.equal(result.recovered, 1);
  assert.equal(JSON.parse(vault.get(".tsumugi/index.json")!)["c1"], path);
  const bucket = vaultMod.vaultRegistryBucketOf("c1");
  const shard = JSON.parse(vault.get(`.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`)!);
  assert.equal(shard.records["c1"], path);
  assert.equal(db.ledger.get("conversation:c1"), c.updatedAt);
});

test("F: equivalent-existingでMarkdown本文が一切再保存されない（書き込み回数0）", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("c1");
  const path = "Conversations/moved.md";
  vault.put(path, markdownMod.conversationToMarkdown(c));
  db.conversations.set("c1", c);
  const before = vault.get(path);
  const writesBefore = vault.writeCount;
  const result = await applyOnce(db, vault);
  assert.equal(result.status, "completed");
  assert.equal(vault.get(path), before);
  // Markdown自体への書き込みは無い（index/history/registryのみ書く）。
  const afterMarkdown = vault.get(path);
  assert.equal(afterMarkdown, before);
  assert.ok(vault.writeCount > writesBefore); // 管理情報は書かれている
});

test("F2: equivalent-existingで場所の記録（index）だけが古ければ、実ファイルに合わせて直す（本文は変えない）", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("c1");
  const path = "Conversations/moved.md";
  vault.put(path, markdownMod.conversationToMarkdown(c));
  vault.put(".tsumugi/index.json", JSON.stringify({ c1: "Conversations/other-path.md" }));
  db.conversations.set("c1", c);
  const result = await applyOnce(db, vault);
  assert.equal(result.status, "completed");
  assert.equal(result.recovered, 1);
  assert.equal(JSON.parse(vault.get(".tsumugi/index.json")!)["c1"], path);
  assert.equal(vault.get(path), markdownMod.conversationToMarkdown(c), "Markdown本文には触れない");
});

// ===========================================================================
// G/H/I: 保留対象は無変更
// ===========================================================================

test("G: conflict（同idで内容が違う）は変更しない", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("c1");
  const changed = clone(c); changed.turns[0].content = "違う内容";
  vault.put("c.md", markdownMod.conversationToMarkdown(changed));
  db.conversations.set("c1", c);
  const before = vault.get("c.md");
  const result = await applyOnce(db, vault);
  assert.equal(result.status, "nothing-to-do");
  assert.equal(result.recovered, 0);
  assert.equal(vault.get("c.md"), before);
});

test("H: memory-dayfile-merge-required（day-fileはあるがmemberが無い）は変更しない", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const path = `Memories/${vaultMod.dayFileNameFor(T)}`;
  vault.put(path, markdownMod.serializeMemoryDayFile([memory("other")]));
  db.memories.set("m1", memory("m1"));
  const before = vault.get(path);
  const result = await applyOnce(db, vault);
  assert.equal(result.status, "nothing-to-do");
  assert.equal(vault.get(path), before);
});

test("I: unreadable/indeterminate（読み込み不能ファイルがある）は変更しない", async () => {
  // 2026-10-02 scan boundary修正：frontmatterが無い/tsumugi!==trueの非Tsumugi
  // Markdownはもはや「読み込み不能」扱いにならない（黙ってskipされ、他recordには
  // 影響しない）。この回帰が検証したい「Tsumugi所有のrecordが本当に読み込み不能な
  // 場合は、従来通り保守的に全体を変更しない」という性質は、tsumugi: trueを
  // 宣言した上で壊れているfixtureでのみ再現できる。
  const db = new FakeDb(); const vault = new FakeVault();
  db.conversations.set("c1", conversation("c1"));
  vault.put("broken.md", "---\ntsumugi: true\n---\nno id, no recognizable section");
  const result = await applyOnce(db, vault);
  assert.equal(result.status, "nothing-to-do");
  assert.equal(result.recovered, 0);
  assert.ok(result.held >= 1);
});

test("I2: scan boundary修正の回帰——非Tsumugi Markdown（frontmatter無し）が1件Vault内にあっても、他recordのApplyは正常に完了する", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  db.conversations.set("c1", conversation("c1"));
  vault.put("test.md", "# hello, this is my own note, not Tsumugi's");
  const result = await applyOnce(db, vault);
  assert.equal(result.status, "completed");
  assert.equal(result.recovered, 1);
  assert.equal(result.held, 0);
});

// ===========================================================================
// J: Apply直前の状態変化
// ===========================================================================

test("J: 記録の全体走査（Plan）と、各opの実行直前の再読込との間で記録が変化していれば、その記録は対象外になる", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const original = conversation("c1");
  db.conversations.set("c1", original);
  // Plan作成に使うsnapshot（全体走査）は変化前のまま、各opの実行直前に読み直す1件だけが変化している、という状況を模する
  // （「Apply直前にPlanを再生成し、最新状態でも対象であることを確認する」の、より内側の防御——1opごとの再読込・hash一致確認）。
  const changed = conversation("c1", { updatedAt: "2026-09-21T00:00:00.000Z" });
  const result = await applyOnce(db, vault, { readRecord: async () => clone(changed) });
  assert.equal(result.recovered, 0);
  assert.equal(result.failed, 1);
  assert.equal(vault.files.size, 0, "実行を止めたため何も書き込んでいない");
});

// ===========================================================================
// K/L: 中断・再実行・冪等性
// ===========================================================================

test("K: Markdown書き込み直後のjournal更新（progress記録）が失敗して中断しても、書いたMarkdownは残り、再実行で完了できる", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("c1"); db.conversations.set("c1", c);
  let calls = 0;
  const backing = db.journalStore();
  const flakyStore: import("./vaultRecoveryJournal").RecoveryJournalStore = {
    read: backing.read,
    write: async (text: string) => {
      calls += 1;
      // 呼び出し1回目＝journal確定（実行前）。2回目＝Markdown書き込み直後のprogress更新——ここで
      // 「Safari終了」相当のクラッシュが起きたことにする（Markdownは既に書けている）。
      if (calls === 2) throw new Error("simulated crash right after markdown write");
      await backing.write(text);
    },
  };
  const first = await applyMod.applyRecovery(makeEnv(db, vault, { store: flakyStore }));
  assert.equal(first.status, "interrupted");
  assert.equal(first.reason, "journal-unavailable");
  const path = `Conversations/${vaultMod.fileNameFor("c1", c.startedAt)}`;
  assert.equal(vault.get(path), markdownMod.conversationToMarkdown(c), "Markdownは既に書けているため失われない");
  // journal自体は最後まで保存できなかった（read-back含め失敗）ため、次回は最初のjournalから評価し直す。
  const second = await applyOnce(db, vault);
  assert.equal(second.status, "completed");
  assert.equal(second.recovered, 1);
});

test("L: 同じRecoveryを2回実行しても壊れない（2回目は何もしないか、同じ結果に収束する）", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("c1"); db.conversations.set("c1", c);
  const first = await applyOnce(db, vault);
  assert.equal(first.status, "completed");
  assert.equal(first.recovered, 1);
  const path = `Conversations/${vaultMod.fileNameFor("c1", c.startedAt)}`;
  const contentAfterFirst = vault.get(path);
  const writesAfterFirst = vault.writeCount;
  const second = await applyOnce(db, vault);
  assert.equal(second.status, "nothing-to-do");
  assert.equal(vault.get(path), contentAfterFirst);
  assert.equal(vault.writeCount, writesAfterFirst);
});

test("N: metadata更新（History）途中でMarkdown write失敗があっても、記録は失われず、再実行で完了できる", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("c1"); db.conversations.set("c1", c);
  const path = `Conversations/${vaultMod.fileNameFor("c1", c.startedAt)}`;
  vault.writeShouldFail.add(`.tsumugi/history/${T.slice(0, 7)}.json`);
  const first = await applyOnce(db, vault);
  assert.equal(first.status, "completed");
  assert.equal(first.failed, 1);
  assert.equal(first.recovered, 0);
  assert.equal(vault.get(path), markdownMod.conversationToMarkdown(c)); // Markdown自体は保存済みで失われない
  vault.writeShouldFail.delete(`.tsumugi/history/${T.slice(0, 7)}.json`);
  const second = await applyOnce(db, vault);
  assert.equal(second.status, "completed");
  assert.equal(second.recovered, 1);
});

// ===========================================================================
// M: journal保存失敗 → write開始しない
// ===========================================================================

test("M: journalを保存・読み戻せない場合、Markdownを含め一切書き込まない", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  db.conversations.set("c1", conversation("c1"));
  db.journalWriteShouldFail = true;
  const result = await applyOnce(db, vault);
  assert.equal(result.status, "journal-unavailable");
  assert.equal(vault.files.size, 0);
  assert.equal(vault.writeCount, 0);
});

// ===========================================================================
// O: verification失敗 → recovered扱いしない
// ===========================================================================

test("O: 書き込み後に外部から内容が書き換えられていた場合、recoveredとして扱わない", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("c1"); db.conversations.set("c1", c);
  const path = `Conversations/${vaultMod.fileNameFor("c1", c.startedAt)}`;
  const originalRunWrite = async <T,>(task: () => Promise<T>): Promise<T> => {
    const result = await task();
    // write関数自体は成功したが、直後に外部から書き換えられた、という状況を模する。
    if (vault.get(path) !== undefined) vault.put(path, "external overwrite after write");
    return result;
  };
  const result = await applyOnce(db, vault, { runWrite: originalRunWrite });
  assert.equal(result.status, "completed");
  assert.equal(result.recovered, 0);
  assert.ok(result.failed >= 1);
});

test("B1-A: index.jsonがaction()内で部分write（truncate）された直後にaction()自体がthrowしても、backupから復元される", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("c1"); db.conversations.set("c1", c);
  vault.corruptThenThrow.set(INDEX_PATH(), "not json at all {{{");
  const result = await applyOnce(db, vault);
  assert.equal(result.status, "completed");
  assert.equal(result.recovered, 0);
  assert.ok(result.failed >= 1);
  assert.equal(vault.get(INDEX_PATH()) ?? "", "", "action()のthrowでもbackupのbefore（不存在）へ復元されている");
  const second = await applyOnce(db, vault);
  assert.equal(second.status, "completed");
  assert.equal(second.recovered, 1);
});

test("B1-B: Registry shardがaction()内で部分write（truncate）された直後にaction()自体がthrowしても、backupから復元される", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("c1"); db.conversations.set("c1", c);
  const bucket = vaultMod.vaultRegistryBucketOf("c1");
  const shardPath = `.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`;
  vault.corruptThenThrow.set(shardPath, "not json at all {{{");
  const result = await applyOnce(db, vault);
  assert.equal(result.status, "completed");
  assert.equal(result.recovered, 0);
  assert.equal(vault.get(shardPath) ?? "", "");
  const second = await applyOnce(db, vault);
  assert.equal(second.status, "completed");
  assert.equal(second.recovered, 1);
});

test("B1-C: History月ファイルがaction()内で部分write（truncate）された直後、同じaction()内のmeta書き込みでaction()自体がthrowしても、backupから復元される", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("c1"); db.conversations.set("c1", c);
  const monthPath = `.tsumugi/history/${T.slice(0, 7)}.json`;
  vault.corruptThenThrow.set(monthPath, "not json at all {{{");
  const result = await applyOnce(db, vault);
  assert.equal(result.status, "completed");
  assert.equal(result.recovered, 0);
  assert.equal(vault.get(monthPath) ?? "", "", "action()のthrowでも月ファイルはbeforeへ復元されている（completedのまま放置されない）");
  const second = await applyOnce(db, vault);
  assert.equal(second.status, "completed");
  assert.equal(second.recovered, 1);
});

test("B1-D: action()のthrow後、backupからの復元自体も失敗する場合、journalをcompletedにせず、通常write gateを効かせ続ける", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("c1"); db.conversations.set("c1", c);
  vault.corruptThenThrow.set(INDEX_PATH(), "not json at all {{{");
  vault.writeShouldFail.add(INDEX_PATH()); // corruptThenThrowが消費された後の、復元write自体も失敗させる
  const first = await applyOnce(db, vault);
  assert.equal(first.status, "interrupted");
  assert.equal(first.reason, "metadata-corrupt-unresolved");
  assert.equal(first.recovered, 0);
  const blocked = await journalMod.isRecoveryBlockingNormalWrites(db.journalStore(), async () => db.activeVaultEpoch);
  assert.equal(blocked, true, "action()のthrow経路でも、復元不能ならjournalをcompletedにせずgateを維持する");
  vault.writeShouldFail.delete(INDEX_PATH());
  const second = await applyOnce(db, vault);
  assert.equal(second.status, "completed");
  assert.equal(second.recovered, 1);
});

test("B1-E: action()がthrowしても、対象pathの実体が構造として読める（破損していない）場合はbackupに触れず、通常のop失敗として安全に扱う", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("c1"); db.conversations.set("c1", c);
  const monthPath = `.tsumugi/history/${T.slice(0, 7)}.json`;
  // 月ファイルは正常な内容で書き終わっている。その直後、同じaction()内のmeta書き込みだけが
  // （破損ではなく）単純に失敗してaction()全体がthrowする——月ファイルは復元（削除）される必要が無い。
  vault.writeShouldFail.add(".tsumugi/history-meta.json");
  const result = await applyOnce(db, vault);
  assert.equal(result.recovered, 0);
  assert.ok(result.failed >= 1);
  const monthContent = vault.get(monthPath);
  assert.ok(monthContent && monthContent.length > 0, "破損していない月ファイルの内容はbackup復元で消されない");
  assert.ok(JSON.parse(monthContent as string), "壊されておらず、正常にparseできる");
});

test("B1-F: index.jsonがJSONとしては壊れていないが、Recovery対象外のkeyがaction()内で書き換えられてからthrowした場合も、backupから復元される", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  vault.put(INDEX_PATH(), JSON.stringify({ other: "Other/existing.md" }));
  const c = conversation("c1"); db.conversations.set("c1", c);
  // action()自体は「JSONとしては正常にparseできる」内容を書くが、Recoveryが変更してよい範囲の外
  // （"other"キー）を巻き込んで書き換えてしまった直後にthrowする、という状況を模する
  // （Codexレビュー再指摘：「parse可能」は「安全」の証明にならない）。
  vault.corruptThenThrow.set(INDEX_PATH(), JSON.stringify({ other: "Other/CORRUPTED.md" }));
  const result = await applyOnce(db, vault);
  assert.equal(result.status, "completed");
  assert.equal(result.recovered, 0);
  assert.ok(result.failed >= 1);
  assert.equal(JSON.parse(vault.get(INDEX_PATH())!).other, "Other/existing.md", "対象外の「other」キーはbeforeへ復元されている");
  const second = await applyOnce(db, vault);
  assert.equal(second.status, "completed");
  assert.equal(second.recovered, 1);
});

test("B1-G: Registry shardがJSONとしては壊れていないが、対象外recordがaction()内で書き換えられてからthrowした場合も、backupから復元される", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("c1"); db.conversations.set("c1", c);
  const bucket = vaultMod.vaultRegistryBucketOf("c1");
  const shardPath = `.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`;
  // "other-69"は"c1"と同じbucketへhashされるid（validShardの要件：records内の各keyは自分のbucketへ
  // hashされていなければならないため、テスト用に同じbucketのidを選ぶ）。
  const before = { schemaVersion: 1, bucket, records: { "other-69": "Other/existing.md" }, files: { "Other/existing.md": { recordType: "conversation", mtime: 1, size: 1, contentHash: "h", memberIds: ["other-69"], status: "ok" } } };
  vault.put(shardPath, JSON.stringify(before));
  vault.corruptThenThrow.set(shardPath, JSON.stringify({ schemaVersion: 1, bucket, records: { "other-69": "Other/CORRUPTED.md" }, files: before.files }));
  const result = await applyOnce(db, vault);
  assert.equal(result.status, "completed");
  assert.equal(result.recovered, 0);
  assert.equal(JSON.parse(vault.get(shardPath)!).records["other-69"], "Other/existing.md", "対象外recordはbeforeへ復元されている");
  const second = await applyOnce(db, vault);
  assert.equal(second.status, "completed");
  assert.equal(second.recovered, 1);
});

test("B1-H: History月ファイルがJSONとしては壊れていないが、対象外の日がaction()内で書き換えられてからthrowした場合も、backupから復元される", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("c1"); db.conversations.set("c1", c);
  const month = T.slice(0, 7);
  const otherDay = `${month}-01`; // 対象日（Tの日）とは別の、同じ月内の日
  const monthPath = `.tsumugi/history/${month}.json`;
  const before = { version: 2, month, days: { [otherDay]: { conversations: [{ id: "other", mode: "diary", turnCount: 1 }], normalMemories: [], reflections: [] } } };
  vault.put(monthPath, JSON.stringify(before));
  vault.corruptThenThrow.set(monthPath, JSON.stringify({ version: 2, month, days: { [otherDay]: { conversations: [{ id: "CORRUPTED", mode: "diary", turnCount: 1 }], normalMemories: [], reflections: [] } } }));
  const result = await applyOnce(db, vault);
  assert.equal(result.status, "completed");
  assert.equal(result.recovered, 0);
  assert.deepEqual(JSON.parse(vault.get(monthPath)!).days[otherDay], before.days[otherDay], "対象外の日はbeforeへ復元されている");
  const second = await applyOnce(db, vault);
  assert.equal(second.status, "completed");
  assert.equal(second.recovered, 1);
});

test("B1-I: page-kill後の再開時、JSONとしては壊れていないが対象外keyがbeforeから変化している場合、reconcile時にbackupから復元してから続行する", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  vault.put(INDEX_PATH(), JSON.stringify({ other: "Other/existing.md" }));
  const c = conversation("c1"); db.conversations.set("c1", c);
  const backing = db.journalStore();
  let calls = 0;
  const flakyStore: import("./vaultRecoveryJournal").RecoveryJournalStore = {
    read: backing.read,
    write: async (text: string) => {
      calls += 1;
      // 3回目＝index.jsonへのbackup永続化（write開始前）。ここまでは成功させる——実際のwrite自体は
      // 正しく完了するが、その直後の「完了記録」（4回目）でプロセスが死んだ、という状況を模する。
      if (calls === 4) throw new Error("simulated crash right after index write completed");
      await backing.write(text);
    },
  };
  const first = await applyMod.applyRecovery(makeEnv(db, vault, { store: flakyStore }));
  assert.equal(first.status, "interrupted");
  assert.equal(JSON.parse(vault.get(INDEX_PATH())!).other, "Other/existing.md", "この時点ではまだ壊れていない（write自体は正しく完了している）");
  // クラッシュに巻き込まれる形で、index.json自体はJSONとしては壊れていないが、Recovery対象外の
  // 「other」キーがbeforeから書き換わってしまっていた、という状況を追加で模する
  // （c1の正しいマッピングはそのまま保つ——「action()自体の失敗」ではなく「resume時に初めて
  // 気づく静かな破損」を模すため）。
  const afterCrash = JSON.parse(vault.get(INDEX_PATH())!) as Record<string, string>;
  vault.put(INDEX_PATH(), JSON.stringify({ ...afterCrash, other: "Other/CORRUPTED.md" }));
  const second = await applyOnce(db, vault, {}, undefined, true);
  assert.equal(second.resumed, true);
  assert.equal(second.status, "completed");
  assert.equal(second.recovered, 1);
  const finalIndex = JSON.parse(vault.get(INDEX_PATH())!) as Record<string, string>;
  assert.equal(finalIndex.other, "Other/existing.md", "対象外の「other」キーはbeforeへ復元されている");
  assert.equal(finalIndex.c1, `Conversations/${vaultMod.fileNameFor("c1", c.startedAt)}`);
});

test("B1-J: 対象外keyの復元自体も失敗する場合、journalをcompletedにせず、通常write gateを効かせ続ける", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  vault.put(INDEX_PATH(), JSON.stringify({ other: "Other/existing.md" }));
  const c = conversation("c1"); db.conversations.set("c1", c);
  vault.corruptThenThrow.set(INDEX_PATH(), JSON.stringify({ other: "Other/CORRUPTED.md" }));
  vault.writeShouldFail.add(INDEX_PATH()); // corruptThenThrowが消費された後の、復元write自体も失敗させる
  const first = await applyOnce(db, vault);
  assert.equal(first.status, "interrupted");
  assert.equal(first.reason, "metadata-corrupt-unresolved");
  const blocked = await journalMod.isRecoveryBlockingNormalWrites(db.journalStore(), async () => db.activeVaultEpoch);
  assert.equal(blocked, true, "対象外データの復元不能を検出した場合も、gateを維持する");
  vault.writeShouldFail.delete(INDEX_PATH());
  const second = await applyOnce(db, vault);
  assert.equal(second.status, "completed");
  assert.equal(second.recovered, 1);
});

test("B1-K: action()が失敗しても、対象外データ・対象データのいずれも一切変化していない場合は、不要な復元をせず通常のop失敗として安全に続行する", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  vault.put(INDEX_PATH(), JSON.stringify({ other: "Other/existing.md" }));
  const c = conversation("c1"); db.conversations.set("c1", c);
  vault.writeShouldFail.add(INDEX_PATH()); // write自体が失敗する（何も書き込まれない＝破損なし）
  const result = await applyOnce(db, vault);
  assert.equal(result.status, "completed", "破損が無いのに誤って復元不能扱いにしていない");
  assert.equal(result.recovered, 0);
  assert.ok(result.failed >= 1);
  assert.equal(JSON.parse(vault.get(INDEX_PATH())!).other, "Other/existing.md", "そもそも変化していない（不要な復元をしていない）");
  vault.writeShouldFail.delete(INDEX_PATH());
  const second = await applyOnce(db, vault);
  assert.equal(second.status, "completed");
  assert.equal(second.recovered, 1);
});

// ===========================================================================
// B1（残存）：同日の対象外History行の内容保護
// ===========================================================================

test("B1-L: 同日の対象外Conversation行のturnCountがaction()内で書き換えられてからthrowした場合も、backupから復元される", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const a = conversation("a1"); db.conversations.set("a1", a);
  const month = T.slice(0, 7), day = T.slice(0, 10);
  const monthPath = `.tsumugi/history/${month}.json`;
  const before = { version: 2, month, days: { [day]: { conversations: [{ id: "b1", mode: "diary", turnCount: 3 }], normalMemories: [], reflections: [] } } };
  vault.put(monthPath, JSON.stringify(before));
  // action()自体は「JSONとしては正常にparseできる」内容を書くが、同日の対象外Conversation（b1）の
  // turnCountを巻き込んで書き換えてしまった直後にthrowする、という状況を模する（Codex再指摘）。
  vault.corruptThenThrow.set(monthPath, JSON.stringify({ version: 2, month, days: { [day]: { conversations: [{ id: "b1", mode: "diary", turnCount: 999 }], normalMemories: [], reflections: [] } } }));
  const result = await applyOnce(db, vault);
  assert.equal(result.status, "completed");
  assert.equal(result.recovered, 0);
  assert.deepEqual(JSON.parse(vault.get(monthPath)!).days[day].conversations[0], { id: "b1", mode: "diary", turnCount: 3 }, "対象外b1行はbeforeへ復元されている");
  const second = await applyOnce(db, vault);
  assert.equal(second.status, "completed");
  assert.equal(second.recovered, 1);
});

test("B1-M: 同日の対象外Conversation行のmode（turnCount以外の既存field）が書き換えられてからthrowした場合も、backupから復元される", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const a = conversation("a1"); db.conversations.set("a1", a);
  const month = T.slice(0, 7), day = T.slice(0, 10);
  const monthPath = `.tsumugi/history/${month}.json`;
  const before = { version: 2, month, days: { [day]: { conversations: [{ id: "b1", mode: "diary", turnCount: 3 }], normalMemories: [], reflections: [] } } };
  vault.put(monthPath, JSON.stringify(before));
  vault.corruptThenThrow.set(monthPath, JSON.stringify({ version: 2, month, days: { [day]: { conversations: [{ id: "b1", mode: "conversation", turnCount: 3 }], normalMemories: [], reflections: [] } } }));
  const result = await applyOnce(db, vault);
  assert.equal(result.status, "completed");
  assert.equal(result.recovered, 0);
  assert.deepEqual(JSON.parse(vault.get(monthPath)!).days[day].conversations[0], { id: "b1", mode: "diary", turnCount: 3 }, "turnCount以外のfieldも保護される（turnCountだけの特別扱いにしない）");
  const second = await applyOnce(db, vault);
  assert.equal(second.status, "completed");
  assert.equal(second.recovered, 1);
});

test("B1-N: 同日の対象外Memory行（normalMemories、対象keyそのものが別）のfieldがaction()内で書き換えられてからthrowした場合も、backupから復元される", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  // Recovery対象はConversation（a1）。このopが変更してよいのは"conversations"キーだけであり、
  // 同じ日の"normalMemories"（他recordType）は、行のidに関わらずキー全体が対象外になる。
  const a = conversation("a1"); db.conversations.set("a1", a);
  const month = T.slice(0, 7), day = T.slice(0, 10);
  const monthPath = `.tsumugi/history/${month}.json`;
  const otherRow = { id: "m-other", types: ["event"], preview: "元のプレビュー", createdAt: T, date: T };
  vault.put(monthPath, JSON.stringify({ version: 2, month, days: { [day]: { conversations: [], normalMemories: [otherRow], reflections: [] } } }));
  vault.corruptThenThrow.set(monthPath, JSON.stringify({ version: 2, month, days: { [day]: { conversations: [], normalMemories: [{ ...otherRow, preview: "CORRUPTED" }], reflections: [] } } }));
  const result = await applyOnce(db, vault);
  assert.equal(result.status, "completed");
  assert.equal(result.recovered, 0);
  assert.deepEqual(JSON.parse(vault.get(monthPath)!).days[day].normalMemories.find((r: { id: string }) => r.id === "m-other"), otherRow, "対象外キーのMemory行はtypes以外のfieldも含めbeforeへ復元されている");
  const second = await applyOnce(db, vault);
  assert.equal(second.status, "completed");
  assert.equal(second.recovered, 1);
});

test("B1-O: 同日の対象外Reflection行がaction()内で書き換えられてからthrowした場合も、backupから復元される", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const r1 = reflection("r1"); db.memories.set("r1", r1);
  const month = T.slice(0, 7), day = T.slice(0, 10);
  const monthPath = `.tsumugi/history/${month}.json`;
  const otherRow = { id: "r-other", types: ["reflection"], preview: "元のプレビュー", createdAt: T };
  vault.put(monthPath, JSON.stringify({ version: 2, month, days: { [day]: { conversations: [], normalMemories: [], reflections: [otherRow] } } }));
  vault.corruptThenThrow.set(monthPath, JSON.stringify({ version: 2, month, days: { [day]: { conversations: [], normalMemories: [], reflections: [{ ...otherRow, preview: "CORRUPTED" }] } } }));
  const result = await applyOnce(db, vault);
  assert.equal(result.status, "completed");
  assert.equal(result.recovered, 0);
  assert.deepEqual(JSON.parse(vault.get(monthPath)!).days[day].reflections.find((r: { id: string }) => r.id === "r-other"), otherRow, "対象外Reflection行はbeforeへ復元されている");
  const second = await applyOnce(db, vault);
  assert.equal(second.status, "completed");
  assert.equal(second.recovered, 1);
});

test("B1-P: Recovery対象row自身の追加は、同日の対象外row保護の影響を受けず正常に完了する", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const a = conversation("a1"); db.conversations.set("a1", a);
  const month = T.slice(0, 7), day = T.slice(0, 10);
  const monthPath = `.tsumugi/history/${month}.json`;
  // 同じ日に、既存の対象外Conversation（b1）が既に記録されている状態から始める。
  vault.put(monthPath, JSON.stringify({ version: 2, month, days: { [day]: { conversations: [{ id: "b1", mode: "diary", turnCount: 3 }], normalMemories: [], reflections: [] } } }));
  vault.put(".tsumugi/history-meta.json", JSON.stringify({ version: 1, updatedAt: T, months: { [month]: { memories: 0, conversations: 1 } }, totalMemories: 0, totalConversations: 1 }));
  const result = await applyOnce(db, vault);
  assert.equal(result.status, "completed");
  assert.equal(result.recovered, 1, "対象自身の行追加は、他行保護の影響を受けず正常に完了する");
  const rows = JSON.parse(vault.get(monthPath)!).days[day].conversations as { id: string; turnCount: number }[];
  assert.ok(rows.some((r) => r.id === "a1"));
  assert.ok(rows.some((r) => r.id === "b1" && r.turnCount === 3), "既存の対象外行はそのまま残る");
});

test("B1-Q: 同日の対象外行の復元自体も失敗する場合、journalをcompletedにせず、通常write gateを効かせ続ける", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const a = conversation("a1"); db.conversations.set("a1", a);
  const month = T.slice(0, 7), day = T.slice(0, 10);
  const monthPath = `.tsumugi/history/${month}.json`;
  vault.put(monthPath, JSON.stringify({ version: 2, month, days: { [day]: { conversations: [{ id: "b1", mode: "diary", turnCount: 3 }], normalMemories: [], reflections: [] } } }));
  vault.corruptThenThrow.set(monthPath, JSON.stringify({ version: 2, month, days: { [day]: { conversations: [{ id: "b1", mode: "diary", turnCount: 999 }], normalMemories: [], reflections: [] } } }));
  vault.writeShouldFail.add(monthPath); // corruptThenThrowが消費された後の、復元write自体も失敗させる
  const first = await applyOnce(db, vault);
  assert.equal(first.status, "interrupted");
  assert.equal(first.reason, "metadata-corrupt-unresolved");
  const blocked = await journalMod.isRecoveryBlockingNormalWrites(db.journalStore(), async () => db.activeVaultEpoch);
  assert.equal(blocked, true, "対象外行の復元不能を検出した場合も、gateを維持する");
  vault.writeShouldFail.delete(monthPath);
  const second = await applyOnce(db, vault);
  assert.equal(second.status, "completed");
  assert.equal(second.recovered, 1);
});

test("B1-R: page-kill後の再開時、同日の対象外行がbeforeから変化している場合、reconcile時にbackupから復元してから続行する", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const a = conversation("a1"); db.conversations.set("a1", a);
  const month = T.slice(0, 7), day = T.slice(0, 10);
  const monthPath = `.tsumugi/history/${month}.json`;
  vault.put(monthPath, JSON.stringify({ version: 2, month, days: { [day]: { conversations: [{ id: "b1", mode: "diary", turnCount: 3 }], normalMemories: [], reflections: [] } } }));
  const backing = db.journalStore();
  let calls = 0;
  const flakyStore: import("./vaultRecoveryJournal").RecoveryJournalStore = {
    read: backing.read,
    write: async (text: string) => {
      calls += 1;
      // 7回目＝History実write完了直後のprogress記録（afterHash確定）。ここでプロセスが死んだことにする。
      if (calls === 7) throw new Error("simulated crash right after history write completed");
      await backing.write(text);
    },
  };
  const first = await applyMod.applyRecovery(makeEnv(db, vault, { store: flakyStore }));
  assert.equal(first.status, "interrupted");
  const afterCrash = JSON.parse(vault.get(monthPath)!) as { days: Record<string, { conversations: { id: string; mode: string; turnCount: number }[] }> };
  assert.equal(afterCrash.days[day].conversations.find((r) => r.id === "b1")?.turnCount, 3, "この時点ではまだ壊れていない（write自体は正しく完了している）");
  // クラッシュに巻き込まれる形で、対象外b1行のturnCountがbeforeから書き換わってしまっていた、という状況を模する。
  afterCrash.days[day].conversations = afterCrash.days[day].conversations.map((r) => (r.id === "b1" ? { ...r, turnCount: 999 } : r));
  vault.put(monthPath, JSON.stringify(afterCrash));
  const second = await applyOnce(db, vault, {}, undefined, true);
  assert.equal(second.resumed, true);
  assert.equal(second.status, "completed");
  assert.equal(second.recovered, 1);
  const final = JSON.parse(vault.get(monthPath)!).days[day].conversations as { id: string; turnCount: number }[];
  assert.equal(final.find((r) => r.id === "b1")?.turnCount, 3, "対象外b1行のturnCountはbeforeへ復元されている");
  assert.ok(final.some((r) => r.id === "a1"), "対象自身の行は正常に追加されている");
});

test("H2-1: 月別aggregateは正しいがtotalConversations（総計）が食い違う場合、集計を直してrecoveredになる", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("c1");
  const path = "Conversations/moved.md";
  vault.put(path, markdownMod.conversationToMarkdown(c));
  const bucket = vaultMod.vaultRegistryBucketOf("c1");
  vault.put(`.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`, JSON.stringify({
    schemaVersion: 1, bucket, records: { c1: path },
    files: { [path]: { recordType: "conversation", mtime: vault.mtimeOf(path), size: markdownMod.conversationToMarkdown(c).length, contentHash: vaultMod.hashVaultText(markdownMod.conversationToMarkdown(c)), memberIds: ["c1"], status: "ok" } },
  }));
  vault.put(".tsumugi/index.json", JSON.stringify({ c1: path }));
  const month = T.slice(0, 7), day = T.slice(0, 10);
  vault.put(`.tsumugi/history/${month}.json`, JSON.stringify({ version: 2, month, days: { [day]: { conversations: [{ id: "c1", mode: "diary", turnCount: 1 }], normalMemories: [], reflections: [] } } }));
  db.conversations.set("c1", c);
  vault.put(".tsumugi/history-meta.json", JSON.stringify({ version: 1, updatedAt: T, months: { [month]: { memories: 0, conversations: 1 } }, totalMemories: 0, totalConversations: 999 }));
  const result = await applyOnce(db, vault);
  assert.equal(result.recovered, 1, "総計だけの食い違いは、月の集計から再計算して直す");
  assert.equal(JSON.parse(vault.get(".tsumugi/history-meta.json")!).totalConversations, 1);
});

test("H2-1: 月別aggregateは正しいがtotalMemories（総計）が食い違う場合、集計を直してrecoveredになる", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("c1");
  const path = "Conversations/moved.md";
  vault.put(path, markdownMod.conversationToMarkdown(c));
  const bucket = vaultMod.vaultRegistryBucketOf("c1");
  vault.put(`.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`, JSON.stringify({
    schemaVersion: 1, bucket, records: { c1: path },
    files: { [path]: { recordType: "conversation", mtime: vault.mtimeOf(path), size: markdownMod.conversationToMarkdown(c).length, contentHash: vaultMod.hashVaultText(markdownMod.conversationToMarkdown(c)), memberIds: ["c1"], status: "ok" } },
  }));
  vault.put(".tsumugi/index.json", JSON.stringify({ c1: path }));
  const month = T.slice(0, 7), day = T.slice(0, 10);
  vault.put(`.tsumugi/history/${month}.json`, JSON.stringify({ version: 2, month, days: { [day]: { conversations: [{ id: "c1", mode: "diary", turnCount: 1 }], normalMemories: [], reflections: [] } } }));
  db.conversations.set("c1", c);
  vault.put(".tsumugi/history-meta.json", JSON.stringify({ version: 1, updatedAt: T, months: { [month]: { memories: 0, conversations: 1 } }, totalMemories: 42, totalConversations: 1 }));
  const result = await applyOnce(db, vault);
  assert.equal(result.recovered, 1, "totalMemoriesだけの食い違いも再計算して直す");
  assert.equal(JSON.parse(vault.get(".tsumugi/history-meta.json")!).totalMemories, 0);
});

test("H2-1: 月別aggregateだけが不足（総計フィールド自体が無い）場合は、安全に補ってrecoveredになる", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("c1");
  const path = "Conversations/moved.md";
  vault.put(path, markdownMod.conversationToMarkdown(c));
  const bucket = vaultMod.vaultRegistryBucketOf("c1");
  vault.put(`.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`, JSON.stringify({
    schemaVersion: 1, bucket, records: { c1: path },
    files: { [path]: { recordType: "conversation", mtime: vault.mtimeOf(path), size: markdownMod.conversationToMarkdown(c).length, contentHash: vaultMod.hashVaultText(markdownMod.conversationToMarkdown(c)), memberIds: ["c1"], status: "ok" } },
  }));
  vault.put(".tsumugi/index.json", JSON.stringify({ c1: path }));
  const month = T.slice(0, 7), day = T.slice(0, 10);
  vault.put(`.tsumugi/history/${month}.json`, JSON.stringify({ version: 2, month, days: { [day]: { conversations: [{ id: "c1", mode: "diary", turnCount: 1 }], normalMemories: [], reflections: [] } } }));
  db.conversations.set("c1", c);
  // history-meta.json自体が存在しない＝月別・総計とも丸ごと不足（安全に新規作成できる）。
  const result = await applyOnce(db, vault);
  assert.equal(result.status, "completed");
  assert.equal(result.recovered, 1);
  const meta = JSON.parse(vault.get(".tsumugi/history-meta.json")!);
  assert.equal(meta.totalConversations, 1);
});

test("H2-1: 月別aggregate・総計のいずれも正しい場合は、通常どおりequivalentとしてrecoveredになる", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("c1");
  const path = "Conversations/moved.md";
  vault.put(path, markdownMod.conversationToMarkdown(c));
  const bucket = vaultMod.vaultRegistryBucketOf("c1");
  vault.put(`.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`, JSON.stringify({
    schemaVersion: 1, bucket, records: { c1: path },
    files: { [path]: { recordType: "conversation", mtime: vault.mtimeOf(path), size: markdownMod.conversationToMarkdown(c).length, contentHash: vaultMod.hashVaultText(markdownMod.conversationToMarkdown(c)), memberIds: ["c1"], status: "ok" } },
  }));
  vault.put(".tsumugi/index.json", JSON.stringify({ c1: path }));
  const month = T.slice(0, 7), day = T.slice(0, 10);
  vault.put(`.tsumugi/history/${month}.json`, JSON.stringify({ version: 2, month, days: { [day]: { conversations: [{ id: "c1", mode: "diary", turnCount: 1 }], normalMemories: [], reflections: [] } } }));
  db.conversations.set("c1", c);
  vault.put(".tsumugi/history-meta.json", JSON.stringify({ version: 1, updatedAt: T, months: { [month]: { memories: 0, conversations: 1 } }, totalMemories: 0, totalConversations: 1 }));
  db.ledger.set("conversation:c1", c.updatedAt); // 同期台帳も既に整っている状態にする
  const result = await applyOnce(db, vault);
  assert.equal(result.status, "nothing-to-do", "全て既に正しいため、補うべきものが無い");
});

test("H2-1: History月本体は書けたがhistory-metaだけ失敗した場合、recoveredとして扱わない。次回は月本体を壊さずmetaだけ安全に補って成功する", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("c1"); db.conversations.set("c1", c);
  const monthPath = `.tsumugi/history/${T.slice(0, 7)}.json`;
  vault.writeShouldFail.add(".tsumugi/history-meta.json");
  const first = await applyOnce(db, vault);
  assert.equal(first.recovered, 0, "History本体だけ書けてもrecoveredにしない");
  assert.ok(first.failed >= 1);
  const monthAfterFirst = vault.get(monthPath);
  assert.ok(monthAfterFirst, "月本体は書けている");
  assert.equal(vault.get(".tsumugi/history-meta.json"), undefined, "history-metaは欠けたまま");
  vault.writeShouldFail.delete(".tsumugi/history-meta.json");
  const second = await applyOnce(db, vault);
  assert.equal(second.status, "completed");
  assert.equal(second.recovered, 1);
  assert.equal(vault.get(monthPath), monthAfterFirst, "月本体の内容は変わらず、metaだけ安全に補われる");
  assert.notEqual(vault.get(".tsumugi/history-meta.json"), undefined, "history-metaが実際に補われている（行だけを見て満足済みと誤判定していない）");
});

test("H2-1b: history-meta.jsonが壊れた形状（矛盾）の場合、上書きせず保留する", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("c1"); db.conversations.set("c1", c);
  vault.put(".tsumugi/history-meta.json", JSON.stringify({ version: 1, updatedAt: T, months: "not-an-object", totalMemories: 0, totalConversations: 0 }));
  const before = vault.get(".tsumugi/history-meta.json");
  const result = await applyOnce(db, vault);
  assert.equal(result.recovered, 0);
  assert.equal(vault.get(".tsumugi/history-meta.json"), before, "壊れたhistory-metaを上書きしない");
});

test("O2: 実行中にregistry-index.jsonが外部から書き換えられていた場合、recoveredとして扱わない（Recovery自身は一切書かない管理ファイル）", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  db.conversations.set("c1", conversation("c1"));
  vault.put(".tsumugi/registry-index.json", JSON.stringify({ schemaVersion: 1, builtAtGeneration: "g0", records: {} }));
  const originalRunWrite = async <T,>(task: () => Promise<T>): Promise<T> => {
    const result = await task();
    // full resync等、Recoveryとは別の経路がregistry-index.jsonを書き換えた、という状況を模する。
    vault.put(".tsumugi/registry-index.json", JSON.stringify({ schemaVersion: 1, builtAtGeneration: "g1", records: {} }));
    return result;
  };
  const result = await applyOnce(db, vault, { runWrite: originalRunWrite });
  assert.equal(result.recovered, 0);
  assert.ok(result.failed >= 1);
});

// ===========================================================================
// P/Q: 変更してはいけないものが不変
// ===========================================================================

test("P: IndexedDB本文は一切変更されない（同期台帳以外のstoreへ書かない）", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("c1"); db.conversations.set("c1", c);
  const before = clone(db.conversations.get("c1"));
  await applyOnce(db, vault);
  assert.deepEqual(db.conversations.get("c1"), before);
});

test("Q: Recovery対象外の記録・ファイルは変更されない", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  db.conversations.set("c1", conversation("c1"));
  const untouchedContent = markdownMod.conversationToMarkdown(conversation("other"));
  vault.put("Conversations/other.md", untouchedContent);
  db.conversations.set("other", conversation("other")); // equivalent-existingになる（対象だが復旧のみ）
  const unrelated = "Attachments/keep-me.md";
  vault.put(unrelated, "some external note, never touched");
  await applyOnce(db, vault);
  assert.equal(vault.get(unrelated), "some external note, never touched");
});

// ===========================================================================
// R/S: 通常writeとの競合防止・通常挙動の維持
// ===========================================================================

test("R: 未完了journalがある間、通常のflushPendingToVault相当のwriteはVaultRecoveryPendingErrorで拒否される", async () => {
  const db = new FakeDb();
  db.conversations.set("c1", conversation("c1"));
  const journal: import("./vaultRecoveryJournal").RecoveryJournal = {
    version: 1, operationId: "op-1", status: "in-progress", createdAt: T, updatedAt: T,
    world: { activeVaultEpoch: 0, committedVaultEpoch: 0, registryGenerationEpoch: 0, journalVersion: "current", backend: "opfs" },
    baselineAtStart: { status: "not-found", value: null }, managedBefore: {}, ops: [], held: [], result: null, unresolvedMetadata: false,
  };
  await db.journalStore().write(JSON.stringify(journal));
  const blocked = await journalMod.isRecoveryBlockingNormalWrites(db.journalStore(), async () => db.activeVaultEpoch);
  assert.equal(blocked, true);
  await assert.rejects(journalMod.assertNoPendingRecovery(db.journalStore(), async () => db.activeVaultEpoch), journalMod.VaultRecoveryPendingError);
});

test("R2: Recovery自身の書き込み（runRecoveryVaultWrite経由）は、未完了journach中でも通常どおり進む", async () => {
  // runWithRecoveryWriteAccess自体の単体確認（vault.tsの内部enqueueVaultWriteに依存しない）。
  let insideAccess = false;
  journalMod.runWithRecoveryWriteAccess(() => { insideAccess = journalMod.isRecoveryWriteAccessActive(); });
  assert.equal(insideAccess, true);
  assert.equal(journalMod.isRecoveryWriteAccessActive(), false);
});

test("S: journalが存在しない通常状態では、通常の書き込みゲートは何も変えない", async () => {
  const db = new FakeDb();
  const blocked = await journalMod.isRecoveryBlockingNormalWrites(db.journalStore(), async () => db.activeVaultEpoch);
  assert.equal(blocked, false);
  await journalMod.assertNoPendingRecovery(db.journalStore(), async () => db.activeVaultEpoch); // 例外を投げない
});

// ===========================================================================
// baseline
// ===========================================================================

test("baseline: baseline未確立でも、local-only-safeは完全走査による不在証明だけで成立する", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  db.conversations.set("c1", conversation("c1"));
  const result = await applyOnce(db, vault);
  assert.equal(result.status, "completed");
  assert.equal(vault.get(".tsumugi/registry-meta.json"), undefined); // baselineは変更していない
});

test("baseline: Recovery自身はbaselineを一切書き込まない（equivalent-existingでも）", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("c1");
  vault.put("moved.md", markdownMod.conversationToMarkdown(c));
  db.conversations.set("c1", c);
  await applyOnce(db, vault);
  assert.equal(vault.get(".tsumugi/registry-meta.json"), undefined);
});

// ===========================================================================
// UI向け状態
// ===========================================================================

test("readRecoveryState: journal無し→completed→interruptedを正しく報告する", async () => {
  const db = new FakeDb();
  assert.deepEqual(await applyMod.readRecoveryState({ store: db.journalStore(), readWorld: async () => ({ activeVaultEpoch: 0, committedVaultEpoch: 0, registryGenerationEpoch: 0, journalVersion: "current", backend: "opfs" }) }), { kind: "none" });
});

// ===========================================================================
// B1: 共有metadataの途中書き込み（failure injection）と、journal backupからの復元
// ===========================================================================

const T1_MONTH = T.slice(0, 7);

test("T1: index.json書き込み直後にgarbage（parse不能）になった場合、backupから復元し、今回は失敗のまま安全に終える。次回は正常に復旧する", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("c1"); db.conversations.set("c1", c);
  vault.corruptOnCommit.set(INDEX_PATH(), "not json at all {{{");
  const first = await applyOnce(db, vault);
  assert.equal(first.status, "completed");
  assert.equal(first.recovered, 0);
  assert.ok(first.failed >= 1);
  assert.equal(vault.get(INDEX_PATH()) ?? "", "", "backupから復元＝書き込み前の状態（不存在）に戻っている");
  const second = await applyOnce(db, vault);
  assert.equal(second.status, "completed");
  assert.equal(second.recovered, 1);
});

test("T2: Registry shard書き込み直後にgarbageになった場合も同様に復元し、次回は正常に復旧する", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("c1"); db.conversations.set("c1", c);
  const bucket = vaultMod.vaultRegistryBucketOf("c1");
  const shardPath = `.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`;
  vault.corruptOnCommit.set(shardPath, "not json at all {{{");
  const first = await applyOnce(db, vault);
  assert.equal(first.status, "completed");
  assert.equal(first.recovered, 0);
  assert.equal(vault.get(shardPath) ?? "", "");
  const second = await applyOnce(db, vault);
  assert.equal(second.status, "completed");
  assert.equal(second.recovered, 1);
});

test("T3: History月ファイル書き込み直後にgarbageになった場合も同様に復元し、次回は正常に復旧する", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("c1"); db.conversations.set("c1", c);
  const monthPath = `.tsumugi/history/${T1_MONTH}.json`;
  vault.corruptOnCommit.set(monthPath, "not json at all {{{");
  const first = await applyOnce(db, vault);
  assert.equal(first.status, "completed");
  assert.equal(first.recovered, 0);
  assert.equal(vault.get(monthPath) ?? "", "");
  const second = await applyOnce(db, vault);
  assert.equal(second.status, "completed");
  assert.equal(second.recovered, 1);
});

test("T4: history-meta.json書き込み直後にgarbageになった場合も同様に復元し、次回は正常に復旧する", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("c1"); db.conversations.set("c1", c);
  vault.corruptOnCommit.set(".tsumugi/history-meta.json", "not json at all {{{");
  const first = await applyOnce(db, vault);
  assert.equal(first.status, "completed");
  assert.equal(first.recovered, 0);
  assert.equal(vault.get(".tsumugi/history-meta.json") ?? "", "");
  const second = await applyOnce(db, vault);
  assert.equal(second.status, "completed");
  assert.equal(second.recovered, 1);
});

test("T8: backupからの復元自体も失敗する（真に破損したまま）場合、journalをcompletedにせず、通常writeのgateを効かせ続ける", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("c1"); db.conversations.set("c1", c);
  vault.corruptOnCommit.set(INDEX_PATH(), "not json at all {{{");
  vault.writeShouldFail.add(INDEX_PATH()); // 復元write自体も失敗させる
  const first = await applyOnce(db, vault);
  assert.equal(first.status, "interrupted");
  assert.equal(first.reason, "metadata-corrupt-unresolved");
  assert.equal(first.recovered, 0);
  const blocked = await journalMod.isRecoveryBlockingNormalWrites(db.journalStore(), async () => db.activeVaultEpoch);
  assert.equal(blocked, true, "解決できない破損が残っている間は、通常writeのgateが効いたままになる");
  // 同じ状況のまま再実行しても、安全側のまま（journalが誤ってcompletedになったりしない）。
  const second = await applyOnce(db, vault);
  assert.equal(second.status, "interrupted");
  assert.equal(second.reason, "metadata-corrupt-unresolved");
});

test("T9: T8の状況が解消された（復元writeが再び成功するようになった）後、再実行すると安全に完了し、通常writeのgateも解除される", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("c1"); db.conversations.set("c1", c);
  vault.corruptOnCommit.set(INDEX_PATH(), "not json at all {{{");
  vault.writeShouldFail.add(INDEX_PATH());
  const first = await applyOnce(db, vault);
  assert.equal(first.status, "interrupted");
  vault.writeShouldFail.delete(INDEX_PATH()); // 環境が回復した（例：ディスク容量が戻った）と仮定する
  const second = await applyOnce(db, vault);
  assert.equal(second.status, "completed");
  assert.equal(second.recovered, 1);
  const blocked = await journalMod.isRecoveryBlockingNormalWrites(db.journalStore(), async () => db.activeVaultEpoch);
  assert.equal(blocked, false);
});

function INDEX_PATH(): string {
  return ".tsumugi/index.json";
}

// ===========================================================================
// H2-2: registry-index.jsonの矛盾
// ===========================================================================

// H2-2対応：実production形式の確認結果（vault.ts追跡済み）：registry-index.jsonの
// `builtAtGeneration`は、registry-meta.jsonの`registryGeneration`（`crypto.randomUUID()`で生成される
// token文字列。IndexedDBの数値epoch`registryGenerationEpoch`とは無関係）と同じ値になる
// （`resyncVaultRegistry`が両方へ同じ`newGeneration`を書く）。fixtureも実形式に合わせ、
// 数値文字列ではなくUUID形式のtokenを使う。
const CURRENT_GENERATION_TOKEN = "aaaaaaaa-1111-4aaa-8aaa-aaaaaaaaaaaa";
const STALE_GENERATION_TOKEN = "bbbbbbbb-2222-4bbb-8bbb-bbbbbbbbbbbb";
function registryMetaWithGeneration(token: string): string {
  return JSON.stringify({ schemaVersion: 1, updatedAt: T, lastFullResyncAt: null, baselineEstablishedAt: null, registryGeneration: token, dirtyOwnerInstanceId: null });
}

test("T14: 現在のgeneration（registry-meta.jsonのregistryGeneration、UUID形式）と一致するregistry-index.jsonに矛盾するpathが記載されている場合、recoveredとして扱わない", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("c1");
  const path = "Conversations/moved.md";
  vault.put(path, markdownMod.conversationToMarkdown(c));
  vault.put(".tsumugi/registry-meta.json", registryMetaWithGeneration(CURRENT_GENERATION_TOKEN));
  vault.put(".tsumugi/registry-index.json", JSON.stringify({ schemaVersion: 1, builtAtGeneration: CURRENT_GENERATION_TOKEN, records: { c1: { path: "Conversations/some-other-path.md", mtime: 1, size: 1, recordType: "conversation" } } }));
  db.conversations.set("c1", c);
  // 単位3修正ラウンド1以降は、提示前に矛盾を検出して保留する（書き込んでから
  // 再確認で弾く出口なしの失敗にしない）。recoveredにならない点は同じ。
  const plan = await applyMod.planRecoveryApply(makeEnv(db, vault));
  assert.deepEqual(plan.held.map((h) => [h.recordId, h.reason]), [["c1", "registry-index-contradiction"]]);
  const result = await applyOnce(db, vault);
  assert.equal(result.recovered, 0);
  assert.equal(result.failed, 0);
  assert.equal(result.held, 1);
});

test("T14b: registry-index.jsonのbuiltAtGenerationが、registry-meta.jsonの現在のregistryGenerationと一致しない（古い＝権威的でない）場合は、記載されたpathが違っていても矛盾扱いしない", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("c1");
  const path = "Conversations/moved.md";
  vault.put(path, markdownMod.conversationToMarkdown(c));
  vault.put(".tsumugi/registry-meta.json", registryMetaWithGeneration(CURRENT_GENERATION_TOKEN));
  vault.put(".tsumugi/registry-index.json", JSON.stringify({ schemaVersion: 1, builtAtGeneration: STALE_GENERATION_TOKEN, records: { c1: { path: "Conversations/some-other-path.md", mtime: 1, size: 1, recordType: "conversation" } } }));
  db.conversations.set("c1", c);
  const result = await applyOnce(db, vault);
  assert.equal(result.status, "completed");
  assert.equal(result.recovered, 1);
});

test("T14c: registry-meta.json自体にregistryGenerationがまだ確立されていない場合は、registry-index.jsonが何であれ権威的とみなさない", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("c1");
  const path = "Conversations/moved.md";
  vault.put(path, markdownMod.conversationToMarkdown(c));
  vault.put(".tsumugi/registry-meta.json", JSON.stringify({ schemaVersion: 1, updatedAt: T, lastFullResyncAt: null, baselineEstablishedAt: null, dirtyOwnerInstanceId: null }));
  vault.put(".tsumugi/registry-index.json", JSON.stringify({ schemaVersion: 1, builtAtGeneration: CURRENT_GENERATION_TOKEN, records: { c1: { path: "Conversations/some-other-path.md", mtime: 1, size: 1, recordType: "conversation" } } }));
  db.conversations.set("c1", c);
  const result = await applyOnce(db, vault);
  assert.equal(result.status, "completed");
  assert.equal(result.recovered, 1);
});

test("T15: RegistryのrecordType/hash/member情報が不整合な場合、recoveredとして扱わない", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("c1");
  const path = "Conversations/moved.md";
  vault.put(path, markdownMod.conversationToMarkdown(c));
  const bucket = vaultMod.vaultRegistryBucketOf("c1");
  vault.put(`.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`, JSON.stringify({
    schemaVersion: 1, bucket, records: { c1: path },
    files: { [path]: { recordType: "source", mtime: 1, size: 1, contentHash: "wrong", memberIds: ["someone-else"], status: "ok" } },
  }));
  db.conversations.set("c1", c);
  // このRegistry不整合（memberIdsがc1を含まない）自体は、既存のPlan生成（vaultRecovery.ts）が
  // "registry-identity-mismatch"として検知し、planningの時点で"unreadable / indeterminate"として
  // 保留する（opにすらならない）。recoveredにならないことと、本文・Registryを変更しないことを確認する。
  const before = JSON.stringify(vault.files);
  const result = await applyOnce(db, vault);
  assert.equal(result.recovered, 0);
  assert.equal(result.held, 1);
  assert.equal(JSON.stringify(vault.files), before, "不整合なRegistryを勝手に上書き・修復しない");
});

test("T15b: Registry entryのmemberIdsは正しいが、contentHash/recordTypeが実際のMarkdownと食い違う場合も、recoveredとして扱わない（勝手に上書きしない）", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("c1");
  const path = "Conversations/moved.md";
  vault.put(path, markdownMod.conversationToMarkdown(c));
  const bucket = vaultMod.vaultRegistryBucketOf("c1");
  const shardPath = `.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`;
  vault.put(shardPath, JSON.stringify({
    schemaVersion: 1, bucket, records: { c1: path },
    files: { [path]: { recordType: "conversation", mtime: 1, size: 999, contentHash: "deliberately-wrong-hash", memberIds: ["c1"], status: "ok" } },
  }));
  db.conversations.set("c1", c);
  const before = vault.get(shardPath);
  const result = await applyOnce(db, vault);
  assert.equal(result.recovered, 0);
  assert.equal(vault.get(shardPath), before, "食い違うRegistry entryを無条件に書き換えない");
});

// ===========================================================================
// M1: Userが確認した対象だけApply（confirmed set）
// ===========================================================================

function memoryDayFixture(db: FakeDb, vault: FakeVault) {
  const m1 = memory("m1");
  const dayPath = `Memories/${vaultMod.dayFileNameFor(T)}`;
  const content = markdownMod.serializeMemoryDayFile([m1]);
  vault.put(dayPath, content);
  vault.put(".tsumugi/index.json", JSON.stringify({ m1: dayPath }));
  const month = T.slice(0, 7), day = T.slice(0, 10);
  vault.put(`.tsumugi/history/${month}.json`, JSON.stringify({ version: 2, month, days: { [day]: { conversations: [], normalMemories: [{ id: "m1", types: m1.types, preview: m1.summary, createdAt: m1.createdAt, date: m1.date }], reflections: [] } } }));
  vault.put(".tsumugi/history-meta.json", JSON.stringify({ version: 1, updatedAt: T, months: { [month]: { memories: 1, conversations: 0 } }, totalMemories: 1, totalConversations: 0 }));
  db.memories.set("m1", m1);
  return { m1, dayPath, content, registryKey: `day:${day}` };
}

test("H2-2-recordType: contentHashが一致しrecordTypeだけが古い場合、実ファイルに合わせて直す", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("c1");
  const path = "Conversations/moved.md";
  vault.put(path, markdownMod.conversationToMarkdown(c));
  const bucket = vaultMod.vaultRegistryBucketOf("c1");
  vault.put(`.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`, JSON.stringify({
    schemaVersion: 1, bucket, records: { c1: path },
    files: { [path]: { recordType: "source", mtime: vault.mtimeOf(path), size: markdownMod.conversationToMarkdown(c).length, contentHash: vaultMod.hashVaultText(markdownMod.conversationToMarkdown(c)), memberIds: ["c1"], status: "ok" } },
  }));
  db.conversations.set("c1", c);
  const result = await applyOnce(db, vault);
  assert.equal(result.recovered, 1, "中身の証明（contentHash一致）があるrecordTypeの古さは直す");
  assert.equal(JSON.parse(vault.get(`.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`)!).files[path].recordType, "conversation");
});

test("H2-2-mtime: contentHashが一致しmtimeだけが古い場合、実ファイルに合わせて直す", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("c1");
  const path = "Conversations/moved.md";
  vault.put(path, markdownMod.conversationToMarkdown(c));
  const bucket = vaultMod.vaultRegistryBucketOf("c1");
  vault.put(`.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`, JSON.stringify({
    schemaVersion: 1, bucket, records: { c1: path },
    files: { [path]: { recordType: "conversation", mtime: vault.mtimeOf(path) + 12345, size: markdownMod.conversationToMarkdown(c).length, contentHash: vaultMod.hashVaultText(markdownMod.conversationToMarkdown(c)), memberIds: ["c1"], status: "ok" } },
  }));
  db.conversations.set("c1", c);
  const result = await applyOnce(db, vault);
  assert.equal(result.recovered, 1, "中身の証明（contentHash一致）があるmtimeの古さは直す");
  assert.equal(JSON.parse(vault.get(`.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`)!).files[path].mtime, vault.mtimeOf(path));
});

test("H2-2-A: equivalent-existing＋台帳未同期で、statが取得できmtimeが一致する場合は、通常どおりrecoveredになる（positive control）", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("c1");
  const path = "Conversations/moved.md";
  vault.put(path, markdownMod.conversationToMarkdown(c));
  const bucket = vaultMod.vaultRegistryBucketOf("c1");
  vault.put(`.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`, JSON.stringify({
    schemaVersion: 1, bucket, records: { c1: path },
    files: { [path]: { recordType: "conversation", mtime: vault.mtimeOf(path), size: markdownMod.conversationToMarkdown(c).length, contentHash: vaultMod.hashVaultText(markdownMod.conversationToMarkdown(c)), memberIds: ["c1"], status: "ok" } },
  }));
  db.conversations.set("c1", c);
  const result = await applyOnce(db, vault);
  assert.equal(result.status, "completed");
  assert.equal(result.recovered, 1, "statが取得できmtimeが一致するため、台帳だけを補って正常にrecoveredになる");
  assert.equal(db.ledger.get("conversation:c1"), c.updatedAt);
});

test("H2-2-B: 同じ状況でもstat自体が取得できない場合は、recoveredを禁止する（確認不能を成功扱いしない）", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("c1");
  const path = "Conversations/moved.md";
  vault.put(path, markdownMod.conversationToMarkdown(c));
  const bucket = vaultMod.vaultRegistryBucketOf("c1");
  vault.put(`.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`, JSON.stringify({
    schemaVersion: 1, bucket, records: { c1: path },
    files: { [path]: { recordType: "conversation", mtime: vault.mtimeOf(path), size: markdownMod.conversationToMarkdown(c).length, contentHash: vaultMod.hashVaultText(markdownMod.conversationToMarkdown(c)), memberIds: ["c1"], status: "ok" } },
  }));
  db.conversations.set("c1", c);
  const originalStat = vaultMod.vaultRecoveryPrimitives.readVaultFileStat;
  vaultMod.vaultRecoveryPrimitives.readVaultFileStat = async () => { throw new Error("simulated stat failure"); };
  try {
    const result = await applyOnce(db, vault);
    assert.equal(result.recovered, 0, "statを取得できない以上、mtimeが正しいとは証明できないためrecovered禁止");
    assert.ok(result.held >= 1);
    assert.equal(db.ledger.get("conversation:c1"), undefined, "確認できていないため台帳も進めない");
  } finally {
    vaultMod.vaultRecoveryPrimitives.readVaultFileStat = originalStat;
  }
});

test("H2-2-D: 1回目はstat取得に失敗して保留しても、2回目（stat復旧後）に再検証して安全にrecoveredになる", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("c1");
  const path = "Conversations/moved.md";
  vault.put(path, markdownMod.conversationToMarkdown(c));
  const bucket = vaultMod.vaultRegistryBucketOf("c1");
  vault.put(`.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`, JSON.stringify({
    schemaVersion: 1, bucket, records: { c1: path },
    files: { [path]: { recordType: "conversation", mtime: vault.mtimeOf(path), size: markdownMod.conversationToMarkdown(c).length, contentHash: vaultMod.hashVaultText(markdownMod.conversationToMarkdown(c)), memberIds: ["c1"], status: "ok" } },
  }));
  db.conversations.set("c1", c);
  const originalStat = vaultMod.vaultRecoveryPrimitives.readVaultFileStat;
  vaultMod.vaultRecoveryPrimitives.readVaultFileStat = async () => { throw new Error("simulated stat failure"); };
  try {
    const first = await applyOnce(db, vault);
    assert.equal(first.recovered, 0);
  } finally {
    vaultMod.vaultRecoveryPrimitives.readVaultFileStat = originalStat;
  }
  const second = await applyOnce(db, vault);
  assert.equal(second.status, "completed");
  assert.equal(second.recovered, 1, "statが復旧すれば、改めて安全に検証してrecoveredになる");
});

test("H2-2-E: Memory day-fileでも、statが取得できない場合はrecoveredを禁止する", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  // day-file Markdownは1record分の情報しか持たない往復のため、書き込んだ内容を再度parseした結果
  // （＝inspect時に実際に使われる`ctx.fileMembers`と同じもの）から、期待するHistory行・
  // Registry memberHashesを計算する（手で計算した「元のMemoryObject」の値をそのまま使うと、
  // 往復で落ちるフィールドのせいで無関係な理由で保留されてしまう）。
  const m1 = memory("m1");
  const dayPath = `Memories/${vaultMod.dayFileNameFor(T)}`;
  const content = markdownMod.serializeMemoryDayFile([m1]);
  const parsedMember = markdownMod.parseMemoryDayFile(content)[0];
  vault.put(dayPath, content);
  vault.put(".tsumugi/index.json", JSON.stringify({ m1: dayPath }));
  const month = T.slice(0, 7), day = T.slice(0, 10);
  vault.put(`.tsumugi/history/${month}.json`, JSON.stringify({ version: 2, month, days: { [day]: { conversations: [], normalMemories: [{ id: "m1", types: parsedMember.types, preview: parsedMember.summary, createdAt: parsedMember.createdAt, date: parsedMember.date }], reflections: [] } } }));
  vault.put(".tsumugi/history-meta.json", JSON.stringify({ version: 1, updatedAt: T, months: { [month]: { memories: 1, conversations: 0 } }, totalMemories: 1, totalConversations: 0 }));
  db.memories.set("m1", m1);
  const registryKey = `day:${day}`;
  const bucket = vaultMod.vaultRegistryBucketOf(registryKey);
  vault.put(`.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`, JSON.stringify({
    schemaVersion: 1, bucket, records: { [registryKey]: dayPath },
    files: { [dayPath]: { recordType: "memory-day", mtime: vault.mtimeOf(dayPath), size: content.length, contentHash: vaultMod.hashVaultText(content), memberIds: ["m1"], memberHashes: { m1: vaultMod.hashVaultText(markdownMod.memoryObjectToMarkdown(parsedMember)) }, status: "ok" } },
  }));
  // 台帳（sync ledger）だけが未同期のまま＝これが唯一の不足（stat検証さえ通れば通常はrecoveredになる状況）。
  const originalStat = vaultMod.vaultRecoveryPrimitives.readVaultFileStat;
  vaultMod.vaultRecoveryPrimitives.readVaultFileStat = async () => { throw new Error("simulated stat failure"); };
  try {
    const result = await applyOnce(db, vault);
    assert.equal(result.recovered, 0, "memory-dayでもstat取得不能をrecovered扱いしない");
  } finally {
    vaultMod.vaultRecoveryPrimitives.readVaultFileStat = originalStat;
  }
});

test("H2-2-memberHashes-missing: memory-day recordでmemberHashesフィールド自体が欠けている場合、recoveredとして扱わない", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const { content, registryKey } = memoryDayFixture(db, vault);
  const dayPath = `Memories/${vaultMod.dayFileNameFor(T)}`;
  const bucket = vaultMod.vaultRegistryBucketOf(registryKey);
  vault.put(`.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`, JSON.stringify({
    schemaVersion: 1, bucket, records: { [registryKey]: dayPath },
    files: { [dayPath]: { recordType: "memory-day", mtime: vault.mtimeOf(dayPath), size: content.length, contentHash: vaultMod.hashVaultText(content), memberIds: ["m1"], status: "ok" } },
  }));
  const result = await applyOnce(db, vault);
  assert.equal(result.recovered, 0, "memberHashes自体が無い＝値の比較を素通りさせない");
});

test("H2-2-memberHashes-mismatch: memory-day recordでmemberHashesの値が不整合な場合、recoveredとして扱わない", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const { content, registryKey } = memoryDayFixture(db, vault);
  const dayPath = `Memories/${vaultMod.dayFileNameFor(T)}`;
  const bucket = vaultMod.vaultRegistryBucketOf(registryKey);
  vault.put(`.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`, JSON.stringify({
    schemaVersion: 1, bucket, records: { [registryKey]: dayPath },
    files: { [dayPath]: { recordType: "memory-day", mtime: vault.mtimeOf(dayPath), size: content.length, contentHash: vaultMod.hashVaultText(content), memberIds: ["m1"], memberHashes: { m1: "deliberately-wrong" }, status: "ok" } },
  }));
  const result = await applyOnce(db, vault);
  assert.equal(result.recovered, 0);
});

test("H2-2-all-correct: recordType/path/contentHash/mtime/memberIds/memberHashesすべて正しい場合は、equivalentとして正常に扱われる", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const { m1, content, registryKey } = memoryDayFixture(db, vault);
  const dayPath = `Memories/${vaultMod.dayFileNameFor(T)}`;
  const bucket = vaultMod.vaultRegistryBucketOf(registryKey);
  vault.put(`.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`, JSON.stringify({
    schemaVersion: 1, bucket, records: { [registryKey]: dayPath },
    files: { [dayPath]: { recordType: "memory-day", mtime: vault.mtimeOf(dayPath), size: content.length, contentHash: vaultMod.hashVaultText(content), memberIds: ["m1"], memberHashes: { m1: vaultMod.hashVaultText(markdownMod.memoryObjectToMarkdown(m1)) }, status: "ok" } },
  }));
  db.ledger.set("memory:m1", m1.updatedAt);
  const result = await applyOnce(db, vault);
  assert.equal(result.status, "nothing-to-do", "全て正しいため、補うべきものが無い");
});

test("「関連：」導入前のmember hash（セクション無しの形）でもRecoveryが保留にならない", async () => {
  // キーワードがある既存Memoryで、Registryが「関連：」表示セクション導入前
  // に書かれた場合、member hashはセクション無しの形のhashになる。Recovery
  // のRegistry検証が新形式hashとの完全一致だけを求めると、正しい旧hashを
  // registry-member-hash-differsとして保留し、不足metadataを補えなかった
  // （Codex [P2]、PR #164）。
  const db = new FakeDb(); const vault = new FakeVault();
  const m1 = memory("m1", { keywords: ["foo"] });
  const dayPath = `Memories/${vaultMod.dayFileNameFor(T)}`;
  const content = markdownMod.memoryObjectToMarkdownWithoutRelatedLinks(m1);
  assert.ok(!content.includes("関連："), "前提：旧形式にはセクションが無い");
  const parsedMember = markdownMod.parseMemoryDayFile(content)[0];
  vault.put(dayPath, content);
  vault.put(".tsumugi/index.json", JSON.stringify({ m1: dayPath }));
  const month = T.slice(0, 7), day = T.slice(0, 10);
  vault.put(`.tsumugi/history/${month}.json`, JSON.stringify({ version: 2, month, days: { [day]: { conversations: [], normalMemories: [{ id: "m1", types: parsedMember.types, preview: parsedMember.summary, createdAt: parsedMember.createdAt, date: parsedMember.date }], reflections: [] } } }));
  vault.put(".tsumugi/history-meta.json", JSON.stringify({ version: 1, updatedAt: T, months: { [month]: { memories: 1, conversations: 0 } }, totalMemories: 1, totalConversations: 0 }));
  db.memories.set("m1", m1);
  const registryKey = `day:${day}`;
  const bucket = vaultMod.vaultRegistryBucketOf(registryKey);
  vault.put(`.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`, JSON.stringify({
    schemaVersion: 1, bucket, records: { [registryKey]: dayPath },
    files: { [dayPath]: { recordType: "memory-day", mtime: vault.mtimeOf(dayPath), size: content.length, contentHash: vaultMod.hashVaultText(content), memberIds: ["m1"], memberHashes: { m1: vaultMod.hashVaultText(markdownMod.memoryObjectToMarkdownWithoutRelatedLinks(parsedMember)) }, status: "ok" } },
  }));
  // 台帳だけ未同期＝これが唯一の不足。旧hashが受け入れられればrecoveredになる。
  const result = await applyOnce(db, vault);
  assert.equal(result.recovered, 1, JSON.stringify(result));
});

// ---------------------------------------------------------------------------
// Registry stat drift（CRLF化・外部コピー/復元）: contentHash一致（day-fileはさらに
// memberHashes全件一致）で内容の同一性が証明できる場合に限り、size/mtimeのずれは
// 矛盾ではなくRegistry更新で直す。証明が欠ける場合は従来どおり矛盾として保留する。
// ---------------------------------------------------------------------------
function driftDayFixture(db: FakeDb, vault: FakeVault, ids: string[]) {
  const members = ids.map((id) => memory(id));
  const dayPath = `Memories/${vaultMod.dayFileNameFor(T)}`;
  const lfContent = markdownMod.serializeMemoryDayFile(members);
  // day-fileの往復で落ちるフィールドがあるため、期待値（History行・memberHashes）は
  // parse結果から計算する（H2-2-Eと同じ方針）。
  const parsed = markdownMod.parseMemoryDayFile(lfContent);
  vault.put(".tsumugi/index.json", JSON.stringify(Object.fromEntries(ids.map((id) => [id, dayPath]))));
  const month = T.slice(0, 7), day = T.slice(0, 10);
  vault.put(`.tsumugi/history/${month}.json`, JSON.stringify({ version: 2, month, days: { [day]: { conversations: [], normalMemories: parsed.map((m) => ({ id: m.id, types: m.types, preview: m.summary, createdAt: m.createdAt, date: m.date })), reflections: [] } } }));
  vault.put(".tsumugi/history-meta.json", JSON.stringify({ version: 1, updatedAt: T, months: { [month]: { memories: ids.length, conversations: 0 } }, totalMemories: ids.length, totalConversations: 0 }));
  for (const m of members) { db.memories.set(m.id, m); db.ledger.set(`memory:${m.id}`, m.updatedAt); }
  const memberHashes = Object.fromEntries(parsed.map((m) => [m.id, vaultMod.hashVaultText(markdownMod.memoryObjectToMarkdown(m))]));
  return { members, dayPath, lfContent, registryKey: `day:${day}`, memberHashes };
}
function putDayRegistry(vault: FakeVault, registryKey: string, dayPath: string, entry: Record<string, unknown>) {
  const bucket = vaultMod.vaultRegistryBucketOf(registryKey);
  vault.put(`.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`, JSON.stringify({ schemaVersion: 1, bucket, records: { [registryKey]: dayPath }, files: { [dayPath]: entry } }));
}
function readDayEntry(vault: FakeVault, registryKey: string, dayPath: string) {
  const bucket = vaultMod.vaultRegistryBucketOf(registryKey);
  return JSON.parse(vault.get(`.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`)!).files[dayPath];
}

test("stat drift: CRLF化されたday-file（内容は同一・RegistryはLF時代のsize）は、保留ではなくRegistry更新で直る", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const f = driftDayFixture(db, vault, ["m1", "m2"]);
  const crlfContent = f.lfContent.replace(/\n/g, "\r\n");
  vault.put(f.dayPath, crlfContent);
  putDayRegistry(vault, f.registryKey, f.dayPath, { recordType: "memory-day", mtime: vault.mtimeOf(f.dayPath), size: f.lfContent.length, contentHash: vaultMod.hashVaultText(f.lfContent), memberIds: ["m1", "m2"], memberHashes: f.memberHashes, status: "ok" });
  const plan = await applyMod.planRecoveryApply(makeEnv(db, vault));
  assert.equal(plan.heldCount, 0, "内容が証明できるstat driftは保留しない（全memberが対象）");
  const ops = plan.ops.filter((op) => op.path === f.dayPath);
  assert.deepEqual(ops.map((op) => op.members[0].id).sort(), ["m1", "m2"]);
  for (const op of ops) assert.equal(op.steps.registry, "pending", "Registry stepが不足として立つ");
  const result = await applyOnce(db, vault, {}, plan.confirmed);
  assert.equal(result.status, "completed");
  assert.equal(result.recovered, 2);
  const entry = readDayEntry(vault, f.registryKey, f.dayPath);
  assert.equal(entry.size, crlfContent.length, "entryのsizeが実ファイル（CRLF）の値に更新される");
  assert.equal(entry.mtime, vault.mtimeOf(f.dayPath));
  assert.equal(vault.get(f.dayPath), crlfContent, "Markdown本文には一切触れない");
});

test("stat drift: LFのままmtimeだけがずれたday-file（外部コピー・復元）も、保留ではなくRegistry更新で直る", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const f = driftDayFixture(db, vault, ["m1"]);
  vault.put(f.dayPath, f.lfContent);
  putDayRegistry(vault, f.registryKey, f.dayPath, { recordType: "memory-day", mtime: vault.mtimeOf(f.dayPath) + 9999, size: f.lfContent.length, contentHash: vaultMod.hashVaultText(f.lfContent), memberIds: ["m1"], memberHashes: f.memberHashes, status: "ok" });
  const plan = await applyMod.planRecoveryApply(makeEnv(db, vault));
  assert.equal(plan.heldCount, 0, "mtimeだけのずれも保留しない");
  assert.equal(plan.ops.length, 1);
  assert.equal(plan.ops[0].steps.registry, "pending");
  const result = await applyOnce(db, vault, {}, plan.confirmed);
  assert.equal(result.status, "completed");
  assert.equal(result.recovered, 1);
  assert.equal(readDayEntry(vault, f.registryKey, f.dayPath).mtime, vault.mtimeOf(f.dayPath), "entryのmtimeが実ファイルの値に更新される");
});

test("stat drift: contentHashが現在のファイルと一致しない場合は、sizeがずれていても従来どおり保留する", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const f = driftDayFixture(db, vault, ["m1"]);
  vault.put(f.dayPath, f.lfContent);
  putDayRegistry(vault, f.registryKey, f.dayPath, { recordType: "memory-day", mtime: vault.mtimeOf(f.dayPath), size: f.lfContent.length + 10, contentHash: "deliberately-wrong", memberIds: ["m1"], memberHashes: f.memberHashes, status: "ok" });
  const plan = await applyMod.planRecoveryApply(makeEnv(db, vault));
  assert.deepEqual(plan.held.map((h) => [h.recordId, h.reason]), [["m1", "registry-entry-differs"]]);
  assert.equal(plan.ops.length, 0);
});

test("stat drift: memberHashesが一致しない場合は、contentHashが正しくてもsizeのずれを矛盾として保留する", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const f = driftDayFixture(db, vault, ["m1"]);
  vault.put(f.dayPath, f.lfContent);
  putDayRegistry(vault, f.registryKey, f.dayPath, { recordType: "memory-day", mtime: vault.mtimeOf(f.dayPath), size: f.lfContent.length + 10, contentHash: vaultMod.hashVaultText(f.lfContent), memberIds: ["m1"], memberHashes: { m1: "deliberately-wrong" }, status: "ok" });
  const plan = await applyMod.planRecoveryApply(makeEnv(db, vault));
  assert.deepEqual(plan.held.map((h) => [h.recordId, h.reason]), [["m1", "registry-size-differs"]], "証明が欠ければ従来の矛盾のまま");
  assert.equal(plan.ops.length, 0);
});

test("stat drift: day-fileの内容自体が端末と違う場合は、従来どおりconflictとして保留する", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const f = driftDayFixture(db, vault, ["m1"]);
  const changed = memory("m1", { summary: "書き換えられた要約", content: "書き換えられた内容" });
  vault.put(f.dayPath, markdownMod.serializeMemoryDayFile([changed]));
  const plan = await applyMod.planRecoveryApply(makeEnv(db, vault));
  assert.deepEqual(plan.held.map((h) => [h.recordId, h.reason]), [["m1", "conflict"]]);
  assert.equal(plan.ops.length, 0);
});

test("stat drift: 単一record（Conversation）のCRLF化も、contentHash一致を証明としてRegistry更新で直る", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("c1");
  const path = "Conversations/moved.md";
  const lf = markdownMod.conversationToMarkdown(c);
  vault.put(path, lf.replace(/\n/g, "\r\n"));
  const bucket = vaultMod.vaultRegistryBucketOf("c1");
  vault.put(`.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`, JSON.stringify({
    schemaVersion: 1, bucket, records: { c1: path },
    files: { [path]: { recordType: "conversation", mtime: vault.mtimeOf(path), size: lf.length, contentHash: vaultMod.hashVaultText(lf), memberIds: ["c1"], status: "ok" } },
  }));
  db.conversations.set("c1", c);
  const plan = await applyMod.planRecoveryApply(makeEnv(db, vault));
  assert.equal(plan.heldCount, 0, "contentHash（LF正規化）が一致する単一recordのsizeのずれは保留しない");
  assert.equal(plan.ops[0]?.steps.registry, "pending");
  const result = await applyOnce(db, vault, {}, plan.confirmed);
  assert.equal(result.recovered, 1);
  assert.equal(JSON.parse(vault.get(`.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`)!).files[path].size, lf.replace(/\n/g, "\r\n").length);
  assert.equal(vault.get(path), lf.replace(/\n/g, "\r\n"), "Markdown本文には触れない");
});

// ===========================================================================
// 保存先警告 単位3：管理情報の食い違いを「直す」対象にする（段階A）
// 中身の一致が証明できる食い違いだけを repair op の「必要」とし、証明が
// 欠けるものは従来どおり保留する。直した後は再確認で clean になること、
// Markdown本文に触れないことを理由ごとに確認する。
// ===========================================================================

/** 全管理情報が揃ったConversation（食い違いを1つだけ入れる土台）。 */
function consistentConversation(db: FakeDb, vault: FakeVault) {
  const c = conversation("c1");
  const path = "Conversations/moved.md";
  const content = markdownMod.conversationToMarkdown(c);
  vault.put(path, content);
  vault.put(".tsumugi/index.json", JSON.stringify({ c1: path, "other-id": "Conversations/other.md" }));
  const month = T.slice(0, 7), day = T.slice(0, 10);
  vault.put(`.tsumugi/history/${month}.json`, JSON.stringify({ version: 2, month, days: { [day]: { conversations: [{ id: "c1", mode: "diary", turnCount: 1 }], normalMemories: [], reflections: [] } } }));
  vault.put(".tsumugi/history-meta.json", JSON.stringify({ version: 1, updatedAt: T, months: { [month]: { memories: 0, conversations: 1 } }, totalMemories: 0, totalConversations: 1 }));
  const bucket = vaultMod.vaultRegistryBucketOf("c1");
  const shardPath = `.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`;
  vault.put(shardPath, JSON.stringify({
    schemaVersion: 1, bucket, records: { c1: path },
    files: { [path]: { recordType: "conversation", mtime: vault.mtimeOf(path), size: content.length, contentHash: vaultMod.hashVaultText(content), memberIds: ["c1"], status: "ok" } },
  }));
  db.conversations.set("c1", c);
  db.ledger.set("conversation:c1", c.updatedAt);
  return { c, path, content, bucket, shardPath, month, day };
}

/** 全管理情報が揃ったMemory day-file（memberHashes込み）。 */
function consistentDay(db: FakeDb, vault: FakeVault, ids: string[] = ["m1"]) {
  const f = driftDayFixture(db, vault, ids);
  vault.put(f.dayPath, f.lfContent);
  putDayRegistry(vault, f.registryKey, f.dayPath, {
    recordType: "memory-day", mtime: vault.mtimeOf(f.dayPath), size: f.lfContent.length,
    contentHash: vaultMod.hashVaultText(f.lfContent), memberIds: ids, memberHashes: f.memberHashes, status: "ok",
  });
  return f;
}

async function assertCleanAfter(db: FakeDb, vault: FakeVault) {
  const plan = await applyMod.planRecoveryApply(makeEnv(db, vault));
  assert.deepEqual([plan.heldCount, plan.ops.length], [0, 0], "直した後の再確認で警告が消える（clean）");
}

test("単位3 ledger-differs: 保存した時刻の記録だけが古ければ直り、再確認でcleanになる", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const f = consistentConversation(db, vault);
  db.ledger.set("conversation:c1", "2026-09-19T09:00:00.000Z");
  const plan = await applyMod.planRecoveryApply(makeEnv(db, vault));
  assert.equal(plan.ops[0]?.steps.ledger, "pending");
  const result = await applyOnce(db, vault, {}, plan.confirmed);
  assert.equal(result.recovered, 1);
  assert.equal(db.ledger.get("conversation:c1"), f.c.updatedAt);
  assert.equal(vault.get(f.path), f.content);
  await assertCleanAfter(db, vault);
});

test("単位3 index-differs: 他のidの場所の記録は変えず、自分のidだけ実ファイルへ合わせる", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const f = consistentConversation(db, vault);
  vault.put(".tsumugi/index.json", JSON.stringify({ c1: "Conversations/other-path.md", "other-id": "Conversations/other.md" }));
  const result = await applyOnce(db, vault);
  assert.equal(result.recovered, 1);
  const index = JSON.parse(vault.get(".tsumugi/index.json")!);
  assert.equal(index["c1"], f.path);
  assert.equal(index["other-id"], "Conversations/other.md", "対象外のidは変えない");
  await assertCleanAfter(db, vault);
});

test("単位3 history-row-differs（会話）: 行の古さを直し、diaryDateを落とさない", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const f = consistentConversation(db, vault);
  const c = conversation("c1", { realtimeDiary: { date: "2026-09-20" } });
  db.conversations.set("c1", c);
  vault.put(f.path, markdownMod.conversationToMarkdown(c));
  const monthPath = `.tsumugi/history/${f.month}.json`;
  const hist = JSON.parse(vault.get(monthPath)!);
  hist.days[f.day].conversations[0] = { id: "c1", mode: "diary", turnCount: 99, diaryDate: "2026-09-20" };
  vault.put(monthPath, JSON.stringify(hist));
  // RegistryのcontentHash/size/mtimeも新しい本文に合わせる（証明のある状態にする）
  const shard = JSON.parse(vault.get(f.shardPath)!);
  shard.files[f.path].contentHash = vaultMod.hashVaultText(vault.get(f.path)!);
  shard.files[f.path].size = vault.get(f.path)!.length;
  shard.files[f.path].mtime = vault.mtimeOf(f.path);
  vault.put(f.shardPath, JSON.stringify(shard));
  const result = await applyOnce(db, vault);
  assert.equal(result.recovered, 1);
  const row = JSON.parse(vault.get(monthPath)!).days[f.day].conversations[0];
  assert.equal(row.turnCount, 1);
  assert.equal(row.diaryDate, "2026-09-20", "行を書き直してもdiaryDateが残る");
  await assertCleanAfter(db, vault);
});

test("単位3 history-row-differs（記録）: 種類・冒頭の古さを実ファイルに合わせて直す", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const f = consistentDay(db, vault);
  const hist = JSON.parse(vault.get(`.tsumugi/history/${T.slice(0, 7)}.json`)!);
  hist.days[T.slice(0, 10)].normalMemories[0].types = ["idea"];
  hist.days[T.slice(0, 10)].normalMemories[0].preview = "古い冒頭";
  vault.put(`.tsumugi/history/${T.slice(0, 7)}.json`, JSON.stringify(hist));
  const result = await applyOnce(db, vault);
  assert.equal(result.recovered, 1);
  const row = JSON.parse(vault.get(`.tsumugi/history/${T.slice(0, 7)}.json`)!).days[T.slice(0, 10)].normalMemories[0];
  assert.deepEqual(row.types, ["event"]);
  assert.equal(row.preview, "要約");
  assert.equal(vault.get(f.dayPath), f.lfContent, "Markdown本文には触れない");
  await assertCleanAfter(db, vault);
});

test("単位3 history-extra-rows: 実メンバーに無い行だけを消し、他種別の行は残す", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const f = consistentDay(db, vault);
  const monthPath = `.tsumugi/history/${T.slice(0, 7)}.json`;
  const hist = JSON.parse(vault.get(monthPath)!);
  const dayEntry = hist.days[T.slice(0, 10)];
  dayEntry.conversations = [{ id: "other-conv", mode: "diary", turnCount: 3 }];
  dayEntry.normalMemories.push({ id: "ghost", types: ["event"], preview: "無い記録", createdAt: T, date: T });
  vault.put(monthPath, JSON.stringify(hist));
  const meta = JSON.parse(vault.get(".tsumugi/history-meta.json")!);
  meta.months[T.slice(0, 7)] = { memories: 2, conversations: 1 };
  meta.totalMemories = 2; meta.totalConversations = 1;
  vault.put(".tsumugi/history-meta.json", JSON.stringify(meta));
  const result = await applyOnce(db, vault);
  assert.equal(result.recovered, 1, JSON.stringify(result));
  const after = JSON.parse(vault.get(monthPath)!).days[T.slice(0, 10)];
  assert.deepEqual(after.normalMemories.map((r: { id: string }) => r.id), ["m1"], "余分な行だけが消える");
  assert.deepEqual(after.conversations, [{ id: "other-conv", mode: "diary", turnCount: 3 }], "同日の他種別の行は変えない（B1）");
  assert.equal(vault.get(f.dayPath), f.lfContent);
  await assertCleanAfter(db, vault);
});

test("単位3 history-v1-day（会話）: 旧形式の日にidが無ければ足して直す", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const f = consistentConversation(db, vault);
  vault.put(`.tsumugi/history/${f.month}.json`, JSON.stringify({ version: 1, month: f.month, days: { [f.day]: { conversationIds: [], normalMemoryCount: 0, reflectionIds: [], memoryCount: 0 } } }));
  vault.put(".tsumugi/history-meta.json", JSON.stringify({ version: 1, updatedAt: T, months: { [f.month]: { memories: 0, conversations: 0 } }, totalMemories: 0, totalConversations: 0 }));
  const result = await applyOnce(db, vault);
  assert.equal(result.recovered, 1);
  assert.deepEqual(JSON.parse(vault.get(`.tsumugi/history/${f.month}.json`)!).days[f.day].conversationIds, ["c1"]);
  await assertCleanAfter(db, vault);
});

test("単位3 history-v1-day（記録）: 旧形式の件数が実メンバーと違えば直す", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  consistentDay(db, vault);
  const month = T.slice(0, 7), day = T.slice(0, 10);
  vault.put(`.tsumugi/history/${month}.json`, JSON.stringify({ version: 1, month, days: { [day]: { conversationIds: [], normalMemoryCount: 5, reflectionIds: [], memoryCount: 5 } } }));
  vault.put(".tsumugi/history-meta.json", JSON.stringify({ version: 1, updatedAt: T, months: { [month]: { memories: 5, conversations: 0 } }, totalMemories: 5, totalConversations: 0 }));
  const result = await applyOnce(db, vault);
  assert.equal(result.recovered, 1, JSON.stringify(result));
  const entry = JSON.parse(vault.get(`.tsumugi/history/${month}.json`)!).days[day];
  assert.equal(entry.normalMemoryCount, 1);
  assert.equal(entry.memoryCount, 1);
  await assertCleanAfter(db, vault);
});

test("単位3 history-meta-month-mismatch: 月の集計を月ファイルから再計算して直す", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const f = consistentConversation(db, vault);
  vault.put(".tsumugi/history-meta.json", JSON.stringify({ version: 1, updatedAt: T, months: { [f.month]: { memories: 9, conversations: 9 } }, totalMemories: 9, totalConversations: 9 }));
  const result = await applyOnce(db, vault);
  assert.equal(result.recovered, 1);
  const meta = JSON.parse(vault.get(".tsumugi/history-meta.json")!);
  assert.deepEqual([meta.months[f.month], meta.totalMemories, meta.totalConversations], [{ memories: 0, conversations: 1 }, 0, 1]);
  await assertCleanAfter(db, vault);
});

test("単位3 registry-entry-differs: contentHash一致でstatus・memberIdsだけ古ければ直す", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const f = consistentConversation(db, vault);
  const shard = JSON.parse(vault.get(f.shardPath)!);
  shard.files[f.path].status = "needs-resync";
  shard.files[f.path].memberIds = ["c1", "extra-id"];
  vault.put(f.shardPath, JSON.stringify(shard));
  const result = await applyOnce(db, vault);
  assert.equal(result.recovered, 1);
  const entry = JSON.parse(vault.get(f.shardPath)!).files[f.path];
  assert.equal(entry.status, "ok");
  assert.deepEqual(entry.memberIds, ["c1"]);
  await assertCleanAfter(db, vault);
});

test("単位3 registry-path-differs: 旧entryが中身を証明していれば場所を直し、旧entryを片付ける", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const f = consistentConversation(db, vault);
  const oldPath = "Conversations/old-place.md";
  const shard = JSON.parse(vault.get(f.shardPath)!);
  shard.records = { c1: oldPath };
  shard.files = { [oldPath]: shard.files[f.path] };
  vault.put(f.shardPath, JSON.stringify(shard));
  const result = await applyOnce(db, vault);
  assert.equal(result.recovered, 1, JSON.stringify(result));
  const after = JSON.parse(vault.get(f.shardPath)!);
  assert.equal(after.records["c1"], f.path);
  assert.equal(after.files[oldPath], undefined, "旧パスのentryが孤児として残らない");
  assert.equal(after.files[f.path].status, "ok");
  assert.equal(vault.get(f.path), f.content, "Markdown本文には触れない");
  await assertCleanAfter(db, vault);
});

test("単位3 registry-path-differs: 旧パスを別keyも指している場合は旧entryを残す", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const f = consistentConversation(db, vault);
  const oldPath = "Conversations/old-place.md";
  const shard = JSON.parse(vault.get(f.shardPath)!);
  // 同じshardに属する別key（shardの形の検証を通るもの）を探す
  let otherKey = "other-key";
  for (let i = 0; vaultMod.vaultRegistryBucketOf(otherKey) !== f.bucket; i++) otherKey = `other-key-${i}`;
  shard.records = { c1: oldPath, [otherKey]: oldPath };
  shard.files = { [oldPath]: shard.files[f.path] };
  vault.put(f.shardPath, JSON.stringify(shard));
  const result = await applyOnce(db, vault);
  assert.equal(result.recovered, 1, JSON.stringify(result));
  const after = JSON.parse(vault.get(f.shardPath)!);
  assert.equal(after.records["c1"], f.path);
  assert.notEqual(after.files[oldPath], undefined, "別keyのentryは消さない");
});

test("単位3 負の対照: 旧entryが中身を証明できないpath-differsは保留し、何も変えない", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const f = consistentConversation(db, vault);
  const oldPath = "Conversations/old-place.md";
  const shard = JSON.parse(vault.get(f.shardPath)!);
  shard.records = { c1: oldPath };
  shard.files = { [oldPath]: { ...shard.files[f.path], contentHash: "deliberately-wrong" } };
  vault.put(f.shardPath, JSON.stringify(shard));
  const before = vault.get(f.shardPath);
  const plan = await applyMod.planRecoveryApply(makeEnv(db, vault));
  assert.deepEqual(plan.held.map((h) => [h.recordId, h.reason]), [["c1", "registry-path-differs"]]);
  const result = await applyOnce(db, vault);
  assert.equal(result.recovered, 0);
  assert.equal(vault.get(f.shardPath), before);
});

test("単位3 修正ラウンド1: 現行世代のregistry-indexも旧パスを指す場合は「直す」を提示せず、何も書かない", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const f = consistentConversation(db, vault);
  const oldPath = "Conversations/old-place.md";
  const shard = JSON.parse(vault.get(f.shardPath)!);
  shard.records = { c1: oldPath };
  shard.files = { [oldPath]: shard.files[f.path] };
  vault.put(f.shardPath, JSON.stringify(shard));
  vault.put(".tsumugi/registry-meta.json", registryMetaWithGeneration(CURRENT_GENERATION_TOKEN));
  vault.put(".tsumugi/registry-index.json", JSON.stringify({ schemaVersion: 1, builtAtGeneration: CURRENT_GENERATION_TOKEN, records: { c1: { path: oldPath, mtime: 1, size: 1, recordType: "conversation" } } }));
  const before = vault.get(f.shardPath);
  const plan = await applyMod.planRecoveryApply(makeEnv(db, vault));
  assert.deepEqual(plan.ops, [], "再確認で必ず弾かれる修復を提示しない");
  assert.deepEqual(plan.held.map((h) => [h.recordId, h.reason]), [["c1", "registry-index-contradiction"]]);
  const result = await applyOnce(db, vault);
  assert.equal(result.recovered, 0);
  assert.equal(result.failed, 0, "出口なしの検証失敗を作らない");
  assert.equal(vault.get(f.shardPath), before, "shardだけ先に書き換えない");
  assert.equal(vault.get(f.path), f.content, "Markdown本文には触れない");
});

test("単位3 修正ラウンド1: index書き込みで無関係なentryが落ちたら違反として元に戻し、再実行で直る", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const f = consistentConversation(db, vault);
  const beforeIndex = JSON.stringify({ c1: "Conversations/old-place.md", "other-id": "Conversations/other.md" });
  vault.put(".tsumugi/index.json", beforeIndex);
  // 修復のindex書き込みが、対象c1だけを残して無関係なother-idを落とした形を注入する
  vault.corruptOnCommit.set(".tsumugi/index.json", JSON.stringify({ c1: f.path }));
  const first = await applyOnce(db, vault);
  assert.equal(first.recovered, 0, JSON.stringify(first));
  assert.equal(vault.get(".tsumugi/index.json"), beforeIndex, "無関係なentryの消失を見逃さず、書き込み前の内容へ戻す");
  const second = await applyOnce(db, vault);
  assert.equal(second.recovered, 1, JSON.stringify(second));
  assert.deepEqual(JSON.parse(vault.get(".tsumugi/index.json")!), { c1: f.path, "other-id": "Conversations/other.md" });
  await assertCleanAfter(db, vault);
});

test("単位3 負の対照: member hashが一致しない場合は、直せる食い違いと同時でも保留し先に書かない", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const f = consistentDay(db, vault);
  vault.put(".tsumugi/index.json", JSON.stringify({ m1: "Memories/other-place.md" }));
  const bucket = vaultMod.vaultRegistryBucketOf(f.registryKey);
  const shardPath = `.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`;
  const shard = JSON.parse(vault.get(shardPath)!);
  shard.files[f.dayPath].memberHashes = { m1: "deliberately-wrong" };
  vault.put(shardPath, JSON.stringify(shard));
  const plan = await applyMod.planRecoveryApply(makeEnv(db, vault));
  assert.deepEqual(plan.held.map((h) => [h.recordId, h.reason]), [["m1", "registry-member-hash-differs"]]);
  const result = await applyOnce(db, vault);
  assert.equal(result.recovered, 0);
  assert.equal(JSON.parse(vault.get(".tsumugi/index.json")!)["m1"], "Memories/other-place.md", "直せる方（index）だけ先に書かない");
});

test("単位3 負の対照: パスが別keyのものとして記録されている場合は所有を移さず保留する", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const f = consistentConversation(db, vault);
  const shard = JSON.parse(vault.get(f.shardPath)!);
  shard.records = {};
  vault.put(f.shardPath, JSON.stringify(shard));
  const before = vault.get(f.shardPath);
  const plan = await applyMod.planRecoveryApply(makeEnv(db, vault));
  assert.deepEqual(plan.held.map((h) => [h.recordId, h.reason]), [["c1", "registry-path-owned-by-other-key"]]);
  assert.equal((await applyOnce(db, vault)).recovered, 0);
  assert.equal(vault.get(f.shardPath), before);
});

test("単位3 負の対照: entry自体が無い（orphan-registry-key）は段階Cのまま保留する", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const f = consistentConversation(db, vault);
  const shard = JSON.parse(vault.get(f.shardPath)!);
  shard.files = {};
  vault.put(f.shardPath, JSON.stringify(shard));
  const before = vault.get(f.shardPath);
  const result = await applyOnce(db, vault);
  assert.equal(result.recovered, 0);
  assert.equal(result.held, 1);
  assert.equal(vault.get(f.shardPath), before, "証明の無いentryを勝手に作らない");
});

test("単位3 負の対照: 複数memberで不足行と余分行が同時の場合は対象外のまま保留する", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  consistentDay(db, vault, ["m1", "m2"]);
  const monthPath = `.tsumugi/history/${T.slice(0, 7)}.json`;
  const hist = JSON.parse(vault.get(monthPath)!);
  const rows = hist.days[T.slice(0, 10)].normalMemories;
  hist.days[T.slice(0, 10)].normalMemories = [rows[0], { id: "ghost", types: ["event"], preview: "無い記録", createdAt: T, date: T }];
  vault.put(monthPath, JSON.stringify(hist));
  const before = vault.get(monthPath);
  const plan = await applyMod.planRecoveryApply(makeEnv(db, vault));
  assert.ok(plan.held.length > 0 && plan.held.every((h) => h.reason === "history-missing-for-multi-member-dayfile-out-of-scope-v1"), JSON.stringify(plan.held));
  assert.equal((await applyOnce(db, vault)).recovered, 0);
  assert.equal(vault.get(monthPath), before);
});

test("単位3 dayfile: 手書きの追記blockがあるday-fileでも管理情報を直せて、追記は残る", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const f = consistentDay(db, vault);
  const withNote = `${f.lfContent}\n<!-- tsumugi:entry -->\n\n手で足したメモです。\n`;
  vault.put(f.dayPath, withNote);
  const bucket = vaultMod.vaultRegistryBucketOf(f.registryKey);
  const shardPath = `.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`;
  const shard = JSON.parse(vault.get(shardPath)!);
  shard.files[f.dayPath].contentHash = vaultMod.hashVaultText(withNote);
  shard.files[f.dayPath].size = withNote.length;
  shard.files[f.dayPath].mtime = vault.mtimeOf(f.dayPath);
  vault.put(shardPath, JSON.stringify(shard));
  db.ledger.delete("memory:m1"); // 台帳だけ不足＝直す対象がある状態
  const result = await applyOnce(db, vault);
  assert.equal(result.recovered, 1, JSON.stringify(result));
  assert.equal(vault.get(f.dayPath), withNote, "手書きの追記を含む本文には触れない");
  await assertCleanAfter(db, vault);
});

test("単位3 dayfile負の対照: tsumugi所有と分かる壊れたblockは従来どおり保留する", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const f = consistentDay(db, vault);
  const broken = `${f.lfContent}\n<!-- tsumugi:entry -->\n\n---\ntsumugi: true\nid: broken\n`;
  vault.put(f.dayPath, broken);
  db.ledger.delete("memory:m1");
  const result = await applyOnce(db, vault);
  assert.equal(result.recovered, 0);
  assert.equal(vault.get(f.dayPath), broken);
});

test("単位3 dayfile負の対照: 人物メモのblockが混ざるday-fileはmemberと誤認せず保留する", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const f = consistentDay(db, vault);
  const person = "---\nid: person-1\ntsumugi: true\ntype: person\n---\n人物メモ\n";
  vault.put(f.dayPath, `${f.lfContent}\n<!-- tsumugi:entry -->\n\n${person}`);
  db.ledger.delete("memory:m1");
  const result = await applyOnce(db, vault);
  assert.equal(result.recovered, 0);
});

test("単位3 分類: 直せる食い違いはrepairable（metadata）として「直す」対象になる", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  consistentConversation(db, vault);
  vault.put(".tsumugi/index.json", JSON.stringify({ c1: "Conversations/other-path.md", "other-id": "Conversations/other.md" }));
  const plan = await applyMod.planRecoveryApply(makeEnv(db, vault));
  const consistencyMod = require("./vaultConsistency") as typeof import("./vaultConsistency");
  const empty = { outbox: [], ledger: {} };
  const report = consistencyMod.classifyConsistency(plan, empty, empty);
  assert.deepEqual(report.groups, [{ category: "repairable", reason: "metadata", recordType: "conversation", count: 1 }]);
  assert.deepEqual(report.repairTargets, [{ action: "apply", reason: "metadata", recordType: "conversation", recordId: "c1" }]);
});

test("単位3 失敗時: 途中で書き込みに失敗しても壊れず、もう一度「直す」で完了する", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const f = consistentConversation(db, vault);
  vault.put(".tsumugi/index.json", JSON.stringify({ c1: "Conversations/other-path.md", "other-id": "Conversations/other.md" }));
  const monthPath = `.tsumugi/history/${f.month}.json`;
  const hist = JSON.parse(vault.get(monthPath)!);
  hist.days[f.day].conversations[0].turnCount = 99;
  vault.put(monthPath, JSON.stringify(hist));
  const historyBefore = vault.get(monthPath);
  // History月ファイルの書き込み直後にgarbageになる失敗を注入する
  vault.corruptOnCommit.set(monthPath, "not json at all {{{");
  const first = await applyOnce(db, vault);
  assert.equal(first.recovered, 0, "確認できないものは直したことにしない");
  assert.equal(vault.get(monthPath), historyBefore, "backupから元のHistoryへ復元されている");
  assert.equal(vault.get(f.path), f.content, "Markdown本文は壊れていない");
  const second = await applyOnce(db, vault);
  assert.equal(second.recovered, 1, "もう一度「直す」で続きから完了する");
  await assertCleanAfter(db, vault);
});

test("T16: Dry Run後に別の安全な記録が新しく増えても、確認済み集合に無い新規recordはApplyされない", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  db.conversations.set("c1", conversation("c1"));
  const dryRun = await applyMod.planRecoveryApply(makeEnv(db, vault));
  assert.equal(dryRun.recoverableCount, 1);
  // Dry Run後に、別の安全なConversationが新しく増えた（ユーザーはこれを見ていない）。
  db.conversations.set("c2", conversation("c2"));
  const result = await applyOnce(db, vault, {}, dryRun.confirmed);
  assert.equal(result.recovered, 1, "確認済みのc1だけが復旧される");
  const path2 = `Conversations/${vaultMod.fileNameFor("c2", T)}`;
  assert.equal(vault.get(path2), undefined, "確認していないc2は書き込まれない");
});

test("T16b: 確認済みの日に新しいMemoryが増えた場合、その日全体をApply対象から外す（部分的に古いmemberだけ書かない）", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  db.memories.set("m1", memory("m1"));
  const dryRun = await applyMod.planRecoveryApply(makeEnv(db, vault));
  assert.equal(dryRun.recoverableCount, 1);
  db.memories.set("m2", memory("m2", { summary: "後から増えた" })); // 同じ日の新しいMemory
  const result = await applyOnce(db, vault, {}, dryRun.confirmed);
  assert.equal(result.recovered, 0, "同じ日に未確認のmemberが増えたため、day全体を対象から外す");
  assert.equal(vault.get(`Memories/${vaultMod.dayFileNameFor(T)}`), undefined);
});

test("T17: Dry Run後にworldが変わっていた場合、Applyを拒否し再確認を要求する（何も書き込まない）", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  db.conversations.set("c1", conversation("c1"));
  const dryRun = await applyMod.planRecoveryApply(makeEnv(db, vault));
  db.activeVaultEpoch = 1; // Dry Run後にworldが変わった（例：別タブでのVault再同期）
  const result = await applyOnce(db, vault, {}, dryRun.confirmed);
  assert.equal(result.status, "confirmation-expired");
  assert.equal(vault.files.size, 0, "何も書き込んでいない");
});

// ===========================================================================
// T19: unavailable/errorを成功表示にしない（型・値レベルの確認）
// ===========================================================================

function staleJournalFixture(world: { activeVaultEpoch: number; committedVaultEpoch: number; registryGenerationEpoch: number; journalVersion: string; backend: string }) {
  return {
    version: 1 as const, operationId: "op-1", status: "in-progress" as const, createdAt: T, updatedAt: T,
    world, baselineAtStart: { status: "not-found", value: null }, managedBefore: {}, ops: [], held: [], result: null, unresolvedMetadata: false,
  };
}
const OTHER_WORLD = { activeVaultEpoch: 999, committedVaultEpoch: 999, registryGenerationEpoch: 0, journalVersion: "current", backend: "opfs" };

test("M1-resume: 中断journalが今のworldと一致する場合、resumeOnly指定でも（confirmedなしで）再開する", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("c1"); db.conversations.set("c1", c);
  let calls = 0;
  const backing = db.journalStore();
  const flakyStore: import("./vaultRecoveryJournal").RecoveryJournalStore = {
    read: backing.read,
    write: async (text: string) => {
      calls += 1;
      if (calls === 2) throw new Error("simulated crash right after markdown write");
      await backing.write(text);
    },
  };
  const first = await applyMod.applyRecovery(makeEnv(db, vault, { store: flakyStore }));
  assert.equal(first.status, "interrupted");
  // 中断後の「再確認して続ける」＝resumeOnly:true・confirmedなしでの呼び出し。同じworldの続きなので再開できる。
  const second = await applyOnce(db, vault, {}, undefined, true);
  assert.equal(second.resumed, true);
  assert.equal(second.status, "completed");
  assert.equal(second.recovered, 1);
});

test("M1-resume: 中断journalが別worldのものである場合、resumeOnly指定での「再開」は拒否され、新worldのrecordを勝手にApplyしない", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  db.conversations.set("c1", conversation("c1"));
  await db.journalStore().write(JSON.stringify(staleJournalFixture(OTHER_WORLD)));
  const result = await applyOnce(db, vault, {}, undefined, true);
  assert.equal(result.status, "confirmation-expired");
  assert.equal(result.recovered, 0);
  assert.equal(vault.files.size, 0, "確認していない新worldの安全な記録を勝手にApplyしていない");
});

test("M1-resume: 中断journalが消失している（journal自体が無い）場合、resumeOnly指定での「再開」は拒否される（新規Applyへフォールバックしない）", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  db.conversations.set("c1", conversation("c1"));
  // journalStoreへ何も書いていない＝journal自体が存在しない状態。resumeOnly:trueで「再開」だけを試みる。
  const result = await applyOnce(db, vault, {}, undefined, true);
  assert.equal(result.status, "confirmation-expired");
  assert.equal(result.reason, "no-pending-journal");
  assert.equal(vault.files.size, 0);
});

test("M1-resume: resumeOnlyを指定しない通常呼び出し（confirmedなし）は、journalが無ければ従来どおり新規Applyとして進む（下位互換）", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  db.conversations.set("c1", conversation("c1"));
  const result = await applyOnce(db, vault);
  assert.equal(result.status, "completed");
  assert.equal(result.recovered, 1);
});

test("M1-resume: 別worldの古いjournalがあっても、新しく確認したconfirmed（今のworldのもの）があれば、明示的に上書きして新規Applyできる", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  db.conversations.set("c1", conversation("c1"));
  await db.journalStore().write(JSON.stringify(staleJournalFixture(OTHER_WORLD)));
  const dryRun = await applyMod.planRecoveryApply(makeEnv(db, vault));
  const result = await applyOnce(db, vault, {}, dryRun.confirmed);
  assert.equal(result.status, "completed");
  assert.equal(result.recovered, 1);
  const stored = JSON.parse(db.journal!);
  assert.equal(stored.world.activeVaultEpoch, db.activeVaultEpoch, "新しいjournalが今のworldで確立されている");
});

test("M1-resume: 新規Apply（confirmedあり）でもworldが変わっていれば拒否し、再確認を要求する", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  db.conversations.set("c1", conversation("c1"));
  const dryRun = await applyMod.planRecoveryApply(makeEnv(db, vault));
  db.activeVaultEpoch = 1;
  const result = await applyOnce(db, vault, {}, dryRun.confirmed);
  assert.equal(result.status, "confirmation-expired");
  assert.equal(vault.files.size, 0);
});

test("M1: confirmed setに含まれる記録は、Apply直前の最新Planでも安全なままなら、そのままrecoveredになる", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  db.conversations.set("c1", conversation("c1"));
  const dryRun = await applyMod.planRecoveryApply(makeEnv(db, vault));
  assert.equal(dryRun.recoverableCount, 1);
  const result = await applyOnce(db, vault, {}, dryRun.confirmed);
  assert.equal(result.status, "completed");
  assert.equal(result.recovered, 1);
});

test("T19: confirmation-expired／unavailableはrecovered>0にならない（成功文言に潰れない）", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  db.conversations.set("c1", conversation("c1"));
  const dryRun = await applyMod.planRecoveryApply(makeEnv(db, vault));
  db.activeVaultEpoch = 1;
  const expired = await applyOnce(db, vault, {}, dryRun.confirmed);
  assert.equal(expired.status, "confirmation-expired");
  assert.equal(expired.recovered, 0);
  const unavailable = await applyMod.applyRecovery(makeEnv(db, vault, { readWorld: async () => { throw new Error("boom"); } }));
  assert.equal(unavailable.status, "unavailable");
  assert.equal(unavailable.recovered, 0);
});

// ===========================================================================
// M3: 複数memberの既存day-fileで、History metadataだけが欠けているケースは、初期版では自動修復対象外
// （unsafe/conflictとは異なる、識別可能な理由で保留する。本文もrecovered扱いも変えない）
// ===========================================================================

test("M3: 複数memberの既存day-fileでHistory行が丸ごと欠けている場合、recoveredにも本文変更にもせず、保留として識別できる", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const m1 = memory("m1"), m2 = memory("m2", { summary: "別のmember" });
  const dayPath = `Memories/${vaultMod.dayFileNameFor(T)}`;
  vault.put(dayPath, markdownMod.serializeMemoryDayFile([m1, m2]));
  // Historyには何も記載されていない（day自体が丸ごと欠けている）。
  db.memories.set("m1", m1); db.memories.set("m2", m2);
  const beforeContent = vault.get(dayPath);
  const applyPlan = await applyMod.planRecoveryApply(makeEnv(db, vault));
  const m1Held = applyPlan.held.find((h) => h.recordId === "m1");
  assert.ok(m1Held, "m1はrecovered対象にならず、保留として識別できる");
  assert.notEqual(m1Held?.reason, "conflict");
  const result = await applyOnce(db, vault);
  assert.equal(result.recovered, 0);
  assert.equal(vault.get(dayPath), beforeContent, "本文は変更されない");
});

test("M3b: 複数memberの既存day-fileで、History月ファイルは存在するが対象日のエントリ自体が不存在の場合も、同じout-of-scopeとして保留する", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const m1 = memory("m1"), m2 = memory("m2", { summary: "別のmember" });
  const dayPath = `Memories/${vaultMod.dayFileNameFor(T)}`;
  vault.put(dayPath, markdownMod.serializeMemoryDayFile([m1, m2]));
  // 月ファイル自体は存在するが、対象日のエントリが無い（＝別の日のデータだけが載っている）。
  const month = T.slice(0, 7);
  const otherDay = "2026-09-01"; // 同じ月・別の日（day.slice(0,7)===monthを満たす必要があるため）
  vault.put(`.tsumugi/history/${month}.json`, JSON.stringify({ version: 2, month, days: { [otherDay]: { conversations: [], normalMemories: [], reflections: [] } } }));
  db.memories.set("m1", m1); db.memories.set("m2", m2);
  const beforeContent = vault.get(dayPath);
  const beforeHistory = vault.get(`.tsumugi/history/${month}.json`);
  const applyPlan = await applyMod.planRecoveryApply(makeEnv(db, vault));
  const m1Held = applyPlan.held.find((h) => h.recordId === "m1");
  assert.ok(m1Held, "m1はrecovered対象にならず、保留として識別できる");
  assert.notEqual(m1Held?.reason, "conflict");
  const result = await applyOnce(db, vault);
  assert.equal(result.recovered, 0);
  assert.equal(vault.get(dayPath), beforeContent, "day-file本文は変更されない");
  assert.equal(vault.get(`.tsumugi/history/${month}.json`), beforeHistory, "既存の月ファイルも変更されない");
});

test("M3c: 複数memberの既存day-fileで、月ファイル・対象日エントリは存在するが、対象memberの行だけが不存在の場合も、同じout-of-scopeとして保留する", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  // dateはday精度でMarkdown round-tripするため（frontmatterはYYYY-MM-DDのみ保持）、
  // 最初からday境界の値にしておき、round-trip前後の比較を素直にする。
  const m1 = memory("m1", { date: "2026-09-20T00:00:00.000Z", createdAt: "2026-09-20T00:00:00.000Z" });
  const m2 = memory("m2", { summary: "別のmember", date: "2026-09-20T00:00:00.000Z", createdAt: "2026-09-20T00:00:00.000Z" });
  db.memories.set("m1", m1); db.memories.set("m2", m2);
  // まずm1・m2両方を正常に新規作成させ、システム自身が書いた「正しい」History行を用意する
  // （手書きfixtureのround-trip差異を避けるため）。
  const bootstrap = await applyOnce(db, vault);
  assert.equal(bootstrap.recovered, 2);
  const month = T.slice(0, 7), day = T.slice(0, 10);
  const historyPath = `.tsumugi/history/${month}.json`;
  const history = JSON.parse(vault.get(historyPath)!);
  // m1の行だけを取り除く（m2の行はシステムが書いたままの、正しい内容を保つ）。
  history.days[day].normalMemories = history.days[day].normalMemories.filter((r: { id: string }) => r.id !== "m1");
  vault.put(historyPath, JSON.stringify(history));
  const dayPath = `Memories/${vaultMod.dayFileNameFor(T)}`;
  const beforeContent = vault.get(dayPath);
  const applyPlan = await applyMod.planRecoveryApply(makeEnv(db, vault));
  const m1Held = applyPlan.held.find((h) => h.recordId === "m1");
  assert.ok(m1Held, "m2の行は既にあり、m1の行だけが不足していても、複数member day-fileなので保留する");
  assert.notEqual(m1Held?.reason, "conflict");
  assert.notEqual(m1Held?.reason, "history-row-differs", "m2の既存行自体は正しい（システムが書いたまま）前提のテストである");
  const result = await applyOnce(db, vault);
  assert.equal(result.recovered, 0);
  assert.equal(vault.get(dayPath), beforeContent);
});

test("M3c CRLF variant: the same multi-member day-file converted to CRLF is still held out-of-scope (the strict parse must count every member)", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const m1 = memory("m1", { date: "2026-09-20T00:00:00.000Z", createdAt: "2026-09-20T00:00:00.000Z" });
  const m2 = memory("m2", { summary: "別のmember", date: "2026-09-20T00:00:00.000Z", createdAt: "2026-09-20T00:00:00.000Z" });
  db.memories.set("m1", m1); db.memories.set("m2", m2);
  const bootstrap = await applyOnce(db, vault);
  assert.equal(bootstrap.recovered, 2);
  const month = T.slice(0, 7), day = T.slice(0, 10);
  const historyPath = `.tsumugi/history/${month}.json`;
  const history = JSON.parse(vault.get(historyPath)!);
  history.days[day].normalMemories = history.days[day].normalMemories.filter((r: { id: string }) => r.id !== "m1");
  vault.put(historyPath, JSON.stringify(history));
  const dayPath = `Memories/${vaultMod.dayFileNameFor(T)}`;
  // 外部ツール等でファイル全体がCRLF化された状態（Registryの基準はLF正規化済みのまま一致する）。
  const crlfContent = vault.get(dayPath)!.replace(/\n/g, "\r\n");
  vault.put(dayPath, crlfContent);
  const applyPlan = await applyMod.planRecoveryApply(makeEnv(db, vault));
  const m1Held = applyPlan.held.find((h) => h.recordId === "m1");
  assert.ok(m1Held, "a CRLF multi-member day-file must not bypass the out-of-scope guard via an undercounted parse");
  assert.equal(m1Held?.reason, "history-missing-for-multi-member-dayfile-out-of-scope-v1");
  const result = await applyOnce(db, vault);
  assert.equal(result.recovered, 0, "no repair runs on the CRLF multi-member file");
  assert.equal(vault.get(dayPath), crlfContent, "the day-file is untouched");
  const historyAfter = JSON.parse(vault.get(historyPath)!);
  assert.deepEqual(historyAfter.days[day].normalMemories.map((r: { id: string }) => r.id), ["m2"], "history is untouched");
});

test("M3d: single-member（Reflection）の従来のsafe repairは、multi-member用のout-of-scope guardの影響を受けない", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const r = reflection("r1");
  const path = `Memories/${vaultMod.fileNameFor("r1", r.date)}`;
  vault.put(path, markdownMod.memoryObjectToMarkdown(r));
  const bucket = vaultMod.vaultRegistryBucketOf("r1");
  vault.put(`.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`, JSON.stringify({
    schemaVersion: 1, bucket, records: { r1: path },
    files: { [path]: { recordType: "reflection", mtime: vault.mtimeOf(path), size: markdownMod.memoryObjectToMarkdown(r).length, contentHash: vaultMod.hashVaultText(markdownMod.memoryObjectToMarkdown(r)), memberIds: ["r1"], status: "ok" } },
  }));
  vault.put(".tsumugi/index.json", JSON.stringify({ r1: path }));
  db.memories.set("r1", r);
  db.ledger.set("memory:r1", r.updatedAt);
  // Historyのreflection行が丸ごと不足している（single-memberなので、out-of-scopeの対象外＝従来どおり安全に補える）。
  const result = await applyOnce(db, vault);
  assert.equal(result.status, "completed");
  assert.equal(result.recovered, 1);
});

test("R5 (hash audit): a repair that re-registers a CRLF file records the LF-normalized contentHash baseline, not the raw CRLF hash", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const r = reflection("r5-crlf");
  const path = `Memories/${vaultMod.fileNameFor("r5-crlf", r.date)}`;
  const lfText = markdownMod.memoryObjectToMarkdown(r);
  const crlfText = lfText.replace(/\n/g, "\r\n");
  vault.put(path, crlfText);
  // Registry entryが丸ごと不足している（repairが登録し直す）。indexは既にある。
  vault.put(".tsumugi/index.json", JSON.stringify({ "r5-crlf": path }));
  db.memories.set("r5-crlf", r);
  db.ledger.set("memory:r5-crlf", r.updatedAt);
  const result = await applyOnce(db, vault);
  assert.equal(result.status, "completed");
  assert.equal(result.recovered, 1);
  // repairはMarkdownを書かない：CRLFファイルはそのまま残る。
  assert.equal(vault.get(path), crlfText);
  // 登録されるcontentHashは、分類・write前検証と同じLF正規化済みの規則で
  // なければならない（修正前は生CRLFテキストのハッシュが登録され、その後の
  // 保存がwrite前検証で一致せずneeds-resyncになる）。
  const bucket = vaultMod.vaultRegistryBucketOf("r5-crlf");
  const shard = JSON.parse(vault.get(`.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`)!);
  assert.equal(shard.files[path].contentHash, vaultMod.hashVaultText(lfText), "the recorded baseline follows the LF-normalized convention");
  assert.notEqual(shard.files[path].contentHash, vaultMod.hashVaultText(crlfText));
});

// Explicit narrow repair uses the actual production Plan/parser/verifiers above.
const repairDb = require("./db") as typeof import("./db");
const narrow = require("./memoryNarrowRepair") as typeof import("./memoryNarrowRepair");
async function narrowFixture(registryDays = 3) {
  const db = new FakeDb(), vault = new FakeVault();
  const next = "2026-09-21T09:00:00.000Z";
  for (let i = 0; i < 5; i++) {
    const link: import("./types").Link = { id: `link-${i}`, sourceId: `c-${i}`, targetId: `p-${i}`, axis: "theme", reason: "reason", strength: 0.8, contrast: false, createdBy: "ai-inference", createdAt: next };
    db.memories.set(`r-${i}`, memory(`r-${i}`, { date: `2026-09-${22 + i % registryDays}T09:00:00.000Z` }));
    db.memories.set(`c-${i}`, memory(`c-${i}`, { links: [link], updatedAt: next }));
    db.memories.set(`p-${i}`, memory(`p-${i}`, { date: "2026-09-25T09:00:00.000Z", links: [link], updatedAt: next }));
  }
  for (const m of db.memories.values()) m.date = m.date.slice(0, 10);
  const initial = await applyOnce(db, vault); assert.equal(initial.status, "completed");
  db.journal = undefined;
  // Seed a fully current History fixture from the actual persisted parser output.
  const hp = ".tsumugi/history/2026-09.json", history = JSON.parse(vault.get(hp)!);
  for (const [path, file] of vault.files) if (path.startsWith("Memories/")) {
    const members = markdownMod.parseMemoryDayFile(file.content);
    const day = members[0].date.slice(0,10);
    for (const m of members) db.memories.set(m.id, clone(m));
    const rk = vaultMod.dayFileRegistryKey(day), sp = `.tsumugi/registry/${vaultMod.vaultRegistryBucketOf(rk).toString(16).padStart(2,"0")}.json`;
    const shard = JSON.parse(vault.get(sp)!);
    shard.files[path].memberHashes = Object.fromEntries(members.map(m => [m.id, vaultMod.hashVaultText(markdownMod.memoryObjectToMarkdown(m))]));
    vault.put(sp,vaultMod.serializeVaultRegistryShard(shard));
    history.days[day].normalMemories = members.map(m => ({ id:m.id, types:m.types, preview:vaultMod.truncateHistoryPreview(m.summary), createdAt:m.createdAt, date:m.date }));
  }
  vault.put(hp,JSON.stringify(history));
  for (let i = 0; i < 5; i++) db.memories.set(`c-${i}`, { ...db.memories.get(`c-${i}`)!, links: [], updatedAt: T });
  for (let day = 22; day < 22 + registryDays; day++) {
    const date = `2026-09-${day}`, file = `Memories/${vaultMod.dayFileNameFor(date)}`;
    vault.put(file, vault.get(file)! + "\n\n");
    const key = vaultMod.dayFileRegistryKey(date), bucket = vaultMod.vaultRegistryBucketOf(key);
    const sp = `.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`;
    const shard = JSON.parse(vault.get(sp)!); shard.files[file].mtime = vault.mtimeOf(file); shard.files[file].size = vault.get(file)!.length; shard.files[file].contentHash = vaultMod.hashVaultText(markdownMod.serializeMemoryDayFile(markdownMod.parseMemoryDayFile(vault.get(file)!).sort((a,b)=>a.createdAt.localeCompare(b.createdAt))));
    vault.put(sp, vaultMod.serializeVaultRegistryShard(shard));
  }
  const apply = makeEnv(db, vault);
  const plan = await applyMod.planRecoveryApply(apply);
  assert.equal(plan.heldCount, 10, JSON.stringify(plan.held)); assert.equal(plan.plan.issues.length, 0);
  const outboxes = new Map<string, import("./vaultOutbox").VaultOutboxEntry>();
  const env: import("./memoryNarrowRepair").NarrowRepairEnv = { apply,
    excludeArchived: async p => p,
    readStorage: async id => ({ outbox: outboxes.get(id) ?? null, ledger: db.ledger.get(`memory:${id}`) ?? null }),
    identity: async () => "fixture-identity",
    read: async p => { const f = vault.files.get(p); if (!f) throw new DOMException("absent", "NotFoundError"); return { raw: f.content, size: f.content.length, mtime: f.mtime }; },
    write: async (p, text) => { vault.put(p, text); },
    commit: async (changes, counterparts, _now, finalize, expectations) => {
      for (const c of counterparts) assert.deepEqual(db.memories.get(c.id), c);
      for (const c of changes) {
        const current = db.memories.get(c.before.id);
        assert.ok(JSON.stringify(current) === JSON.stringify(c.before) || JSON.stringify(current) === JSON.stringify(c.after));
        db.memories.set(c.before.id, clone(c.after));
        const expected = expectations.find(e => e.id === c.before.id)!;
        outboxes.set(c.before.id, clone((finalize ? expected.after : expected.intermediate).outbox!));
        if (finalize) db.ledger.set(`memory:${c.after.id}`, c.after.updatedAt);
      }
    },
  };
  return { db, vault, env, plan, outboxes };
}
test("Narrow: explicit 3 day / 5 Link repair, only permitted fields, held=0", async () => {
  const f = await narrowFixture();
  const before = new Map([...f.vault.files].map(([p,v]) => [p,v.content])); const local = clone(f.db.snapshot().memories);
  const result = await narrow.executeNarrowMemoryRepair(f.env, f.plan);
  assert.deepEqual(result, { status: "complete", held: 0, issues: 0 });
  for (const [p, raw] of before) {
    if (!p.startsWith(".tsumugi/registry/")) assert.equal(f.vault.get(p), raw);
    else { const a = JSON.parse(raw), b = JSON.parse(f.vault.get(p)!); for (const path of Object.keys(a.files)) a.files[path].contentHash = b.files[path].contentHash; assert.deepEqual(a,b); }
  }
  for (const m of local) {
    const after = f.db.memories.get(m.id)!;
    if (!m.id.startsWith("c-")) assert.deepEqual(after, m, "Registry対象・counterpart canonicalは完全不変");
    else assert.deepEqual({ ...after, links: m.links, updatedAt: m.updatedAt }, m);
  }
  assert.equal((await journalMod.readRecoveryJournal(f.env.apply.store)).kind, "journal");
});
for (const failure of ["identity", "world", "memberIds", "memberHashes", "raw", "mtime", "size", "counterpart", "counterpart-content", "content", "registry-content", "timestamp", "timestamp-invalid", "both-unique", "same-id", "issues"] as const) test(`Narrow preflight refuses ${failure}`, async () => {
  const f = await narrowFixture();
  if (failure === "identity") f.env.identity = async () => { throw new Error("identity"); };
  else if (failure === "world") f.db.activeVaultEpoch++;
  else if (["memberIds", "memberHashes", "mtime", "size"].includes(failure)) {
    const p = f.plan.plan.records.find(r => r.recordId === "r-0")!;
    const sp = `.tsumugi/registry/${vaultMod.vaultRegistryBucketOf(p.registryKey).toString(16).padStart(2,"0")}.json`;
    const shard = JSON.parse(f.vault.get(sp)!); const e = shard.files[p.vaultPaths[0]];
    if (failure === "memberIds") e.memberIds = []; else if (failure === "memberHashes") e.memberHashes = {}; else e[failure]++;
    f.vault.put(sp, vaultMod.serializeVaultRegistryShard(shard));
  } else if (failure === "raw") { const p = f.plan.plan.records.find(r => r.recordId === "r-0")!.vaultPaths[0]; f.vault.put(p, f.vault.get(p)! + "changed"); }
  else if (failure === "counterpart") f.db.memories.delete("p-0");
  else if (failure === "counterpart-content") f.db.memories.get("p-0")!.links[0].reason = "changed";
  else if (failure === "content") f.db.memories.get("c-0")!.content = "changed";
  else if (failure === "registry-content") f.db.memories.get("r-0")!.content = "changed";
  else if (failure === "timestamp") f.db.memories.get("c-0")!.updatedAt = "2026-10-01T00:00:00.000Z";
  else if (failure === "timestamp-invalid") f.db.memories.get("c-0")!.updatedAt = "invalid";
  else if (failure === "both-unique") f.db.memories.get("c-0")!.links = [{ ...f.db.memories.get("p-0")!.links[0], id: "other" }];
  else if (failure === "same-id") f.db.memories.get("c-0")!.links = [{ ...f.db.memories.get("p-0")!.links[0], reason: "changed" }];
  else f.vault.put("Memories/broken.md", "---\ntsumugi: true\nid: broken\n---\ninvalid");
  const before = JSON.stringify([...f.vault.files]), local = JSON.stringify(f.db.snapshot());
  assert.equal((await narrow.executeNarrowMemoryRepair(f.env, f.plan)).status, "held");
  assert.equal(JSON.stringify([...f.vault.files]), before); assert.equal(JSON.stringify(f.db.snapshot()), local);
});
for (const stage of ["before", "after", "partial", "canonical", "finalize"] as const) test(`Narrow interruption ${stage}, explicit resume only`, async () => {
  const f = await narrowFixture(), write = f.env.write, commit = f.env.commit; let once = true;
  f.env.write = async (p, text) => {
    if (once && ["before", "after", "partial"].includes(stage)) {
      once = false;
      if (stage === "after") await write(p,text);
      if (stage === "partial") await write(p,"{");
      throw new Error("kill");
    }
    await write(p,text);
  };
  f.env.commit = async (...args) => { await commit(...args); if (once && (stage === "canonical" && !args[3] || stage === "finalize" && args[3])) { once = false; throw new Error("kill"); } };
  assert.equal((await narrow.executeNarrowMemoryRepair(f.env, f.plan)).status, "held");
  assert.equal(await journalMod.isRecoveryBlockingNormalWrites(f.env.apply.store, async () => 0), true);
  const generic = await applyMod.applyRecovery(f.env.apply);
  assert.equal(generic.status, "unavailable");
  assert.equal((await narrow.executeNarrowMemoryRepair(f.env, null)).status, "complete");
});

test("Narrow failed restore keeps gate; neither snapshot refuses explicit resume", async () => {
  const f = await narrowFixture(); let writes=0;
  f.env.write = async (p) => { writes++; f.vault.put(p,"{"); throw new Error("write/restore unavailable"); };
  assert.equal((await narrow.executeNarrowMemoryRepair(f.env,f.plan)).status,"held");
  assert.equal(await journalMod.isRecoveryBlockingNormalWrites(f.env.apply.store,async()=>0),true);
  const attempted = writes;
  assert.equal((await narrow.executeNarrowMemoryRepair(f.env,null)).status,"held"); assert.equal(writes,attempted);
});
test("Narrow double invocation cannot reapply a completed repair", async () => {
  const f = await narrowFixture(); assert.equal((await narrow.executeNarrowMemoryRepair(f.env,f.plan)).status,"complete");
  const before = JSON.stringify([...f.vault.files]), local = JSON.stringify(f.db.snapshot());
  assert.equal((await narrow.executeNarrowMemoryRepair(f.env,f.plan)).status,"held");
  assert.equal(JSON.stringify([...f.vault.files]),before); assert.equal(JSON.stringify(f.db.snapshot()),local);
});
test("Narrow journal persistence failure precedes every mutation", async () => {
  const f = await narrowFixture(); f.db.journalWriteShouldFail=true;
  const before = JSON.stringify([...f.vault.files]), local = JSON.stringify(f.db.snapshot());
  assert.equal((await narrow.executeNarrowMemoryRepair(f.env,f.plan)).status,"held");
  assert.equal(JSON.stringify([...f.vault.files]),before); assert.equal(JSON.stringify(f.db.snapshot()),local);
});

test("Narrow journal read-back failure stops before storage mutations", async () => {
  const f = await narrowFixture();
  f.env.apply.store = { read: async () => undefined, write: async text => { f.db.journal = text; } };
  const files = JSON.stringify([...f.vault.files]), local = JSON.stringify(f.db.snapshot());
  assert.equal((await narrow.executeNarrowMemoryRepair(f.env, f.plan)).status, "held");
  assert.equal(JSON.stringify([...f.vault.files]), files);
  assert.equal(JSON.stringify(f.db.snapshot()), local);
});
test("Narrow changed target set after confirmation refuses all writes", async () => {
  const f = await narrowFixture();
  f.plan.held[0].recordId = "different-confirmed-id";
  const files = JSON.stringify([...f.vault.files]), local = JSON.stringify(f.db.snapshot());
  assert.equal((await narrow.executeNarrowMemoryRepair(f.env, f.plan)).status, "held");
  assert.equal(JSON.stringify([...f.vault.files]), files);
  assert.equal(JSON.stringify(f.db.snapshot()), local);
  assert.equal(f.db.journal, undefined);
});
test("Narrow interrupted journal cannot resume in a different world", async () => {
  const f = await narrowFixture(), commit = f.env.commit;
  f.env.commit = async () => { throw new Error("interrupt"); };
  assert.equal((await narrow.executeNarrowMemoryRepair(f.env, f.plan)).status, "held");
  f.env.commit = commit; f.db.activeVaultEpoch++;
  const files = JSON.stringify([...f.vault.files]), local = JSON.stringify(f.db.snapshot());
  assert.equal((await narrow.executeNarrowMemoryRepair(f.env, null)).status, "held");
  assert.equal(JSON.stringify([...f.vault.files]), files);
  assert.equal(JSON.stringify(f.db.snapshot()), local);
  assert.equal(JSON.parse(f.db.journal!).status, "in-progress");
});

for (const scenario of ["duplicate-counterpart", "missing-matching-link"] as const) test(`Narrow Link validation rejects ${scenario}`, async () => {
  const f = await narrowFixture();
  const before = f.db.memories.get("c-0")!;
  const after = { ...before, links: f.db.memories.get("p-0")!.links, updatedAt: "2026-09-21T09:00:00.000Z" };
  const pool = f.db.snapshot().memories;
  if (scenario === "duplicate-counterpart") pool.push(clone(f.db.memories.get("p-0")!));
  else pool.find(m => m.id === "p-0")!.links = [];
  assert.throws(() => narrow.validateLinkRestoration(before,after,pool));
});
test("Narrow rechecks raw files after journal read-back before any repair write", async () => {
  const f = await narrowFixture(), store = f.env.apply.store;
  const path = f.plan.plan.records.find(r => r.recordId === "r-0")!.vaultPaths[0];
  f.env.apply.store = { read: store.read, write: async text => { await store.write(text); f.vault.put(path, f.vault.get(path)! + "\n"); } };
  let writes = 0; f.env.write = async () => { writes++; };
  const local = JSON.stringify(f.db.snapshot());
  assert.equal((await narrow.executeNarrowMemoryRepair(f.env,f.plan)).status,"held");
  assert.equal(writes,0); assert.equal(JSON.stringify(f.db.snapshot()),local);
});


async function productionNarrowFixture(registryDays = 3) {
  const f = await narrowFixture(registryDays);
  await repairDb.clearMemoryData();
  for (const entry of [...await repairDb.getPendingVaultOutboxEntries(), ...await repairDb.getDoneVaultOutboxEntries()]) await repairDb.deleteVaultOutboxEntry(entry.id);
  for (const m of f.db.memories.values()) await repairDb.putMemoryObject(m);
  for (const [key,value] of f.db.ledger) await repairDb.setVaultSyncState(key,value);
  for (let i=0;i<5;i++) {
    const m=f.db.memories.get(`c-${i}`)!;
    await repairDb.setVaultSyncState(`memory:${m.id}`,m.updatedAt);
    await repairDb.putMemoryObjectWithOutbox(m,"memory",T);
  }
  f.env.apply.readLocalSnapshot = async () => {
    const memories = await repairDb.getAllMemoryObjects();
    const sync: Record<string,string> = {};
    for (const m of memories) { const value=await repairDb.getVaultSyncState(`memory:${m.id}`); if(value!==undefined) sync[`memory:${m.id}`]=value; }
    return { conversations:[],sources:[],memories,sync };
  };
  f.env.apply.readRecord = async (_type,id) => repairDb.getMemoryObject(id);
  f.env.apply.readLedger = repairDb.getVaultSyncState;
  f.env.readStorage = repairDb.readMemoryRepairStorage;
  f.env.commit = repairDb.commitMemoryLinkRestoration;
  f.plan = await applyMod.planRecoveryApply(f.env.apply);
  const identity: import("./vaultIdentity").VaultIdentityRecord = {id:"current",vaultId:"fixture-identity",activeVaultEpoch:0,registryGeneration:"gen",pairedAt:T,pendingCandidateVaultId:null,updatedAt:T};
  f.vault.put(".tsumugi/vault-identity.json",JSON.stringify({vaultId:identity.vaultId,createdAt:T}));
  const legacy = require("./vaultRecoveryLegacyCleanup") as typeof import("./vaultRecoveryLegacyCleanup");
  f.env.excludeArchived = p => legacy.excludeArchivedFromApplyPlan({ root: f.vault.root(), vaultIdentity: identity, now: () => T }, p);
  return {...f, identity, legacy, projectionEnv:{root:f.vault.root(),vaultIdentity:identity,now:()=>T}};
}
const projection = require("./vaultProjection") as typeof import("./vaultProjection");
test("H1/H2 integration: real canonical/outbox/ledger transactions, 10 held -> repair -> done startup -> 0 held; no Markdown writes",async()=>{
  const f=await productionNarrowFixture();
  assert.equal(f.plan.heldCount,10);
  const markdown=new Map([...f.vault.files].filter(([p])=>p.startsWith("Memories/")).map(([p,v])=>[p,v.content]));
  for(const p of markdown.keys()) f.vault.writeShouldFail.add(p);
  assert.deepEqual(await narrow.executeNarrowMemoryRepair(f.env,f.plan),{status:"complete",held:0,issues:0});
  for(let i=0;i<5;i++) {
    const m=(await repairDb.getMemoryObject(`c-${i}`))!, state=await repairDb.readMemoryRepairStorage(m.id);
    assert.equal(state.ledger,m.updatedAt); assert.equal(state.outbox!.recordUpdatedAt,m.updatedAt); assert.equal(state.outbox!.status,"done");
  }
  const result=await projection.reconcileDoneVaultOutboxIntegrity(f.projectionEnv);
  assert.equal(result.processed,5);
  for(const e of await repairDb.getDoneVaultOutboxEntries()) assert.equal(e.status,"done");
  const final=await applyMod.planRecoveryApply(f.env.apply);
  assert.equal(final.heldCount,0,JSON.stringify(final.held)); assert.equal(final.plan.issues.length,0); assert.equal(final.ops.length,0);
  assert.deepEqual(new Map([...f.vault.files].filter(([p])=>p.startsWith("Memories/")).map(([p,v])=>[p,v.content])),markdown);
});
test("H1 real transaction intermediate resumes; finalize ledger failure rolls back Outbox done",async()=>{
  const f=await productionNarrowFixture(), commit=f.env.commit;
  let once=true;
  f.env.commit=async(...args)=>{await commit(...args);if(once&&!args[3]) {once=false;throw new Error("page kill after canonical");}};
  assert.equal((await narrow.executeNarrowMemoryRepair(f.env,f.plan)).status,"held");
  const mid=await repairDb.readMemoryRepairStorage("c-0");
  assert.equal(mid.ledger,T); assert.equal(mid.outbox!.status,"pending");
  const fake=require("./fakeIdb") as typeof import("./fakeIdb");
  // Fail the ledger write of the FINALIZE transaction only (the preceding canonical/outbox step must still run).
  f.env.commit=async(...args)=>{ if(args[3]) fake.__failNextPutOn("tsumugi","vaultSyncState"); return commit(...args); };
  assert.equal((await narrow.executeNarrowMemoryRepair(f.env,null)).status,"held");
  assert.deepEqual(await repairDb.readMemoryRepairStorage("c-0"),mid);
  assert.equal(JSON.parse(f.db.journal!).status,"in-progress");
  f.env.commit=commit;
  assert.equal((await narrow.executeNarrowMemoryRepair(f.env,null)).status,"complete");
});
for(const invalid of ["ledger","outbox"] as const) test(`H1 rejects unrelated ${invalid} BEFORE journal/Registry/canonical writes`,async()=>{
  const f=await productionNarrowFixture();
  if(invalid==="ledger") await repairDb.setVaultSyncState("memory:c-0","2030-01-01");
  else {const e=(await repairDb.getVaultOutboxEntry("memory:c-0"))!;await repairDb.putVaultOutboxEntry({...e,recordUpdatedAt:"2030-01-01"});}
  const files=JSON.stringify([...f.vault.files]),snapshot=await f.env.apply.readLocalSnapshot(),state=await repairDb.readMemoryRepairStorage("c-0");
  assert.equal((await narrow.executeNarrowMemoryRepair(f.env,f.plan)).status,"held");
  assert.equal(f.db.journal,undefined);assert.equal(JSON.stringify([...f.vault.files]),files);
  assert.deepEqual(await f.env.apply.readLocalSnapshot(),snapshot);assert.deepEqual(await repairDb.readMemoryRepairStorage("c-0"),state);
});
test("H1 rejects neither storage state on resume without changing data",async()=>{
  const f=await productionNarrowFixture(),commit=f.env.commit;
  f.env.commit=async(...a)=>{await commit(...a);throw new Error("stop");};
  assert.equal((await narrow.executeNarrowMemoryRepair(f.env,f.plan)).status,"held");
  await repairDb.setVaultSyncState("memory:c-0","2030-01-01");
  f.env.commit=commit;const before=await f.env.apply.readLocalSnapshot();
  assert.equal((await narrow.executeNarrowMemoryRepair(f.env,null)).status,"held");
  assert.deepEqual(await f.env.apply.readLocalSnapshot(),before);
  assert.equal(JSON.parse(f.db.journal!).status,"in-progress");
});
test("H2 relocated day-file stops before write; creates no repair done Outbox for startup",async()=>{
  const f=await productionNarrowFixture();
  // This legacy state has no Outbox yet. Repair must not introduce a done task
  // that would direct startup to a second path.
  for(let i=0;i<5;i++)await repairDb.deleteVaultOutboxEntry(`memory:c-${i}`);
  const m=(await repairDb.getMemoryObject("c-0"))!,old=projection.memoryDayFilePath(m),moved="Memories/relocated.md";
  f.vault.files.set(moved,f.vault.files.get(old)!);f.vault.files.delete(old);
  for(const [p,file] of [...f.vault.files]) if(p.startsWith(".tsumugi/")&&file.content.includes(old)) f.vault.put(p,file.content.split(old).join(moved));
  f.plan=await applyMod.planRecoveryApply(f.env.apply);assert.equal(f.plan.heldCount,10);assert.equal(f.plan.plan.issues.length,0);
  const files=JSON.stringify([...f.vault.files]),local=await f.env.apply.readLocalSnapshot();
  assert.equal((await narrow.executeNarrowMemoryRepair(f.env,f.plan)).status,"held");
  assert.equal(f.db.journal,undefined);assert.equal(JSON.stringify([...f.vault.files]),files);assert.deepEqual(await f.env.apply.readLocalSnapshot(),local);
  assert.equal((await projection.reconcileDoneVaultOutboxIntegrity(f.projectionEnv)).processed,0);
  assert.equal(f.vault.get(old),undefined);assert.equal(JSON.stringify([...f.vault.files]),files);
});

test("H2: Recoveryが使うexpected pathと通常projectionのpathは同じhelper（memoryDayFilePath）から得る",()=>{
  const fs=require("node:fs") as typeof import("node:fs");
  const strip=(t:string)=>t.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm,"");
  const repair=strip(fs.readFileSync("src/lib/memoryNarrowRepair.ts","utf8")), proj=strip(fs.readFileSync("src/lib/vaultProjection.ts","utf8"));
  assert.ok(/import \{ memoryDayFilePath \} from "\.\/vaultProjection"/.test(repair));
  assert.ok(!repair.includes("dayFileNameFor(")&&!repair.includes("`Memories/"),"Recovery側にpathルールをコピーしていない");
  assert.ok(proj.includes("const path = memoryDayFilePath(canonical);"),"通常projectionの書き込みpathも同じhelper");
  const m=memory("h2-helper");
  assert.equal(projection.memoryDayFilePath(m),`Memories/${vaultMod.dayFileNameFor(m.date)}`);
});

// ---------------------------------------------------------------------------
// MEDIUM-1: Registry path of Link targets is verified (never rewritten) before any write.
// MEDIUM-3: Registry shards keep the single serialization contract of the normal writer.
// ---------------------------------------------------------------------------
const shardFiles = (v: { files: Map<string, { content: string }> }) => [...v.files].filter(([p]) => p.startsWith(".tsumugi/registry/")).map(([p, f]) => [p, f.content] as const);
const readShard = (c: string) => JSON.parse(c) as { records: Record<string, string>; files: Record<string, Record<string, unknown>> };
async function expectNoWrite(f: Awaited<ReturnType<typeof productionNarrowFixture>>) {
  assert.equal(f.plan.heldCount, 10, "the plan itself is unchanged: only the new preflight can stop the repair"); assert.equal(f.plan.plan.issues.length, 0);
  const files = JSON.stringify([...f.vault.files]), local = await f.env.apply.readLocalSnapshot();
  const storage = await Promise.all([0,1,2,3,4].map(i => repairDb.readMemoryRepairStorage(`c-${i}`)));
  assert.equal((await narrow.executeNarrowMemoryRepair(f.env, f.plan)).status, "held");
  assert.equal(f.db.journal, undefined, "stopped before the journal was created");
  assert.equal(JSON.stringify([...f.vault.files]), files, "Registry and Markdown are byte-identical");
  assert.deepEqual(await f.env.apply.readLocalSnapshot(), local);
  assert.deepEqual(await Promise.all([0,1,2,3,4].map(i => repairDb.readMemoryRepairStorage(`c-${i}`))), storage, "Outbox and ledger unchanged");
  return files;
}
test("M1-registry: Link target whose Registry path equals the actual path is repaired", async () => {
  const f = await productionNarrowFixture();
  for (let i = 0; i < 5; i++) {
    const m = (await repairDb.getMemoryObject(`c-${i}`))!, key = vaultMod.dayFileRegistryKey(m.date.slice(0, 10));
    const sp = `.tsumugi/registry/${vaultMod.vaultRegistryBucketOf(key).toString(16).padStart(2, "0")}.json`;
    assert.equal(readShard(f.vault.get(sp)!).records[key], projection.memoryDayFilePath(m));
  }
  assert.equal((await narrow.executeNarrowMemoryRepair(f.env, f.plan)).status, "complete");
});
test("M1-registry: Link target Registry path mismatch (seen only by the repair's own read) stops before journal; nothing changes; startup creates no duplicate Markdown", async () => {
  // The Plan scan sees a consistent Vault; only the repair preflight's Registry read is altered, so this
  // isolates the new Link-target check (the Plan-level reason counts cannot be what stops the repair).
  const f = await productionNarrowFixture();
  const m = (await repairDb.getMemoryObject("c-0"))!, key = vaultMod.dayFileRegistryKey(m.date.slice(0, 10));
  const sp = `.tsumugi/registry/${vaultMod.vaultRegistryBucketOf(key).toString(16).padStart(2, "0")}.json`;
  const read = f.env.read;
  f.env.read = async p => { const r = await read(p); if (p !== sp) return r; const shard = readShard(r.raw); shard.records[key] = "Memories/elsewhere.md"; return { ...r, raw: vaultMod.serializeVaultRegistryShard(shard) }; };
  const files = await expectNoWrite(f);
  assert.equal(readShard(f.vault.get(sp)!).records[key], projection.memoryDayFilePath(m), "Registry path is never rewritten");
  const memoriesBefore = [...f.vault.files.keys()].filter(p => p.startsWith("Memories/")).sort();
  await projection.reconcileDoneVaultOutboxIntegrity(f.projectionEnv);
  assert.deepEqual([...f.vault.files.keys()].filter(p => p.startsWith("Memories/")).sort(), memoriesBefore, "no duplicate Markdown");
  assert.equal(JSON.stringify([...f.vault.files]), files);
});
test("M3: shards written by the normal writer use the shared serializer, and repair keeps exactly that format", async () => {
  const f = await productionNarrowFixture();
  const writer = new FakeVault(); // the normal Registry writer
  await vaultMod.vaultRecoveryPrimitives.upsertVaultRegistryRecord(writer.root(), { registryKey: "k1", path: "Memories/a.md", recordType: "memory-day", mtime: 1, size: 2, contentHash: "h", memberIds: ["x"], memberHashes: { x: "y" } });
  for (const [, content] of shardFiles(writer)) assert.equal(content, vaultMod.serializeVaultRegistryShard(JSON.parse(content)));
  const before = new Map(shardFiles(f.vault));
  assert.equal((await narrow.executeNarrowMemoryRepair(f.env, f.plan)).status, "complete");
  let changedEntries = 0;
  for (const [p, content] of shardFiles(f.vault)) {
    const prev = before.get(p)!;
    assert.equal(content, vaultMod.serializeVaultRegistryShard(JSON.parse(content)), "same bytes the normal writer would produce");
    assert.ok(content.includes("\n  "), "not compacted");
    if (content === prev) continue;
    const a = readShard(prev), b = readShard(content);
    assert.deepEqual(b.records, a.records); assert.deepEqual(Object.keys(b.files), Object.keys(a.files));
    for (const file of Object.keys(a.files)) {
      if (JSON.stringify(a.files[file]) === JSON.stringify(b.files[file])) continue; // untouched entries are identical
      changedEntries++;
      assert.deepEqual({ ...b.files[file], contentHash: 0 }, { ...a.files[file], contentHash: 0 }, "only contentHash differs");
      assert.equal(b.files[file].contentHash, vaultMod.hashVaultText(f.vault.get(file)!));
    }
    assert.deepEqual(Object.keys(b), Object.keys(a));
  }
  assert.equal(changedEntries, 3);
});
test("M3: a shard that is not in the writer's canonical format is never reformatted (stops before any write)", async () => {
  const f = await productionNarrowFixture();
  const [sp, content] = shardFiles(f.vault)[0];
  f.vault.put(sp, JSON.stringify(JSON.parse(content)));
  f.plan = await applyMod.planRecoveryApply(f.env.apply);
  await expectNoWrite(f);
});
test("M1-registry: an actually inconsistent Registry path for a Link target is also never repaired", async () => {
  const f = await productionNarrowFixture();
  const m = (await repairDb.getMemoryObject("c-0"))!, key = vaultMod.dayFileRegistryKey(m.date.slice(0, 10));
  const sp = `.tsumugi/registry/${vaultMod.vaultRegistryBucketOf(key).toString(16).padStart(2, "0")}.json`;
  const shard = readShard(f.vault.get(sp)!); shard.records[key] = "Memories/elsewhere.md";
  f.vault.put(sp, vaultMod.serializeVaultRegistryShard(shard));
  const files = JSON.stringify([...f.vault.files]), local = await f.env.apply.readLocalSnapshot();
  assert.equal((await narrow.executeNarrowMemoryRepair(f.env, await applyMod.planRecoveryApply(f.env.apply))).status, "held");
  assert.equal(f.db.journal, undefined); assert.equal(JSON.stringify([...f.vault.files]), files); assert.deepEqual(await f.env.apply.readLocalSnapshot(), local);
});

// ---------------------------------------------------------------------------
// Diagnostics: a stop before the journal reports exactly which guard stopped it (return value only).
// ---------------------------------------------------------------------------
async function expectStopsWith(f: Awaited<ReturnType<typeof productionNarrowFixture>>, code: string, memoryId?: string, plan = f.plan) {
  const files = JSON.stringify([...f.vault.files]), local = await f.env.apply.readLocalSnapshot();
  const storage = await Promise.all([0,1,2,3,4].map(i => repairDb.readMemoryRepairStorage(`c-${i}`)));
  const result = await narrow.executeNarrowMemoryRepair(f.env, plan);
  assert.equal(result.status, "held"); assert.equal(result.failure?.code, code, JSON.stringify(result.failure));
  assert.equal(result.failure?.phase, "prepare"); if (memoryId) assert.equal(result.failure?.memoryId, memoryId);
  assert.ok(result.failure?.expected !== undefined && result.failure?.actual !== undefined, "expected/actual are reported");
  assert.equal(f.db.journal, undefined, "no journal"); assert.equal(JSON.stringify([...f.vault.files]), files, "Vault (Registry/Markdown) unchanged");
  assert.deepEqual(await f.env.apply.readLocalSnapshot(), local, "canonical unchanged");
  assert.deepEqual(await Promise.all([0,1,2,3,4].map(i => repairDb.readMemoryRepairStorage(`c-${i}`))), storage, "Outbox and ledger unchanged");
  return result;
}
test("Diagnostics: storage (ledger) mismatch", async () => {
  const f = await productionNarrowFixture(); await repairDb.setVaultSyncState("memory:c-0", "2030-01-01");
  const r = await expectStopsWith(f, "repair-ledger-changed", "c-0"); assert.match(r.failure!.actual!, /ledger other-value/);
});
test("Diagnostics: storage (outbox) mismatch", async () => {
  const f = await productionNarrowFixture(); const e = (await repairDb.getVaultOutboxEntry("memory:c-0"))!; await repairDb.putVaultOutboxEntry({ ...e, recordUpdatedAt: "2030-01-01" });
  const r = await expectStopsWith(f, "repair-outbox-changed", "c-0"); assert.match(r.failure!.actual!, /recordUpdatedAt:other-value/);
});
test("Diagnostics: Registry path mismatch", async () => {
  const f = await productionNarrowFixture(); const m = (await repairDb.getMemoryObject("c-0"))!, key = vaultMod.dayFileRegistryKey(m.date.slice(0, 10));
  const sp = `.tsumugi/registry/${vaultMod.vaultRegistryBucketOf(key).toString(16).padStart(2, "0")}.json`, read = f.env.read;
  f.env.read = async p => { const r = await read(p); if (p !== sp) return r; const shard = readShard(r.raw); shard.records[key] = "Memories/elsewhere.md"; return { ...r, raw: vaultMod.serializeVaultRegistryShard(shard) }; };
  const r = await expectStopsWith(f, "registry-path-mismatch", "c-0"); assert.equal(r.failure!.actual, "Memories/elsewhere.md");
});
test("Diagnostics: actual path differs from the normal projection path", async () => {
  const f = await productionNarrowFixture(); for (let i = 0; i < 5; i++) await repairDb.deleteVaultOutboxEntry(`memory:c-${i}`);
  const m = (await repairDb.getMemoryObject("c-0"))!, old = projection.memoryDayFilePath(m), moved = "Memories/relocated.md";
  f.vault.files.set(moved, f.vault.files.get(old)!); f.vault.files.delete(old);
  for (const [p, file] of [...f.vault.files]) if (p.startsWith(".tsumugi/") && file.content.includes(old)) f.vault.put(p, file.content.split(old).join(moved));
  f.plan = await applyMod.planRecoveryApply(f.env.apply);
  const r = await expectStopsWith(f, "actual-path-differs-from-normal-projection-path-canonical"); assert.equal(r.failure!.expected, old); assert.equal(r.failure!.actual, moved);
});
test("Diagnostics: timestamp validation failure", async () => {
  const f = await productionNarrowFixture(); const m = (await repairDb.getMemoryObject("c-0"))!;
  await repairDb.putMemoryObject({ ...m, updatedAt: "2030-01-01T00:00:00.000Z" });
  f.plan = await applyMod.planRecoveryApply(f.env.apply);
  await expectStopsWith(f, "link-vault-updatedat-not-newer", "c-0");
});
test("Diagnostics: registry day-file count mismatch", async () => {
  const f = await productionNarrowFixture(2); assert.equal(f.plan.heldCount, 10);
  const r = await expectStopsWith(f, "registry-day-file-count-mismatch"); assert.equal(r.failure!.expected, "3 day-files"); assert.equal(r.failure!.actual, "2 day-files");
});
test("Diagnostics: plan changed since the confirmed plan reports both held summaries", async () => {
  const f = await productionNarrowFixture(); const stale = clone(f.plan); stale.held = stale.held.filter(h => h.reason === "conflict"); stale.heldCount = 5;
  const r = await expectStopsWith(f, "held-targets-differ-from-confirmed-plan", undefined, stale);
  assert.match(r.failure!.expected!, /held=5/); assert.match(r.failure!.actual!, /held=10/); assert.match(r.failure!.actual!, /registry-entry-differs:5/);
});
test("Diagnostics: no confirmed plan, and failure details never include record content", async () => {
  const f = await productionNarrowFixture(); const r = await narrow.executeNarrowMemoryRepair(f.env, null);
  assert.equal(r.failure?.code, "no-confirmed-plan"); assert.equal(f.db.journal, undefined);
  assert.ok(!JSON.stringify(r).includes("内容"));
});
test("Diagnostics: success path is unchanged and reports no failure", async () => {
  const f = await productionNarrowFixture(); const r = await narrow.executeNarrowMemoryRepair(f.env, f.plan);
  assert.deepEqual(r, { status: "complete", held: 0, issues: 0 });
});

// ---------------------------------------------------------------------------
// Archive-excluded confirmed plan (what the screen shows) vs raw actual plan (what repair verifies/uses).
// ---------------------------------------------------------------------------
const archiveEntries = (v: { files: Map<string, { content: string }> }) => [...v.files].filter(([p]) => p.startsWith(".tsumugi/recovery-archive/")).map(([p, f]) => [p, f.content] as const);
async function archivedFixture(registryDays = 3) {
  const f = await productionNarrowFixture(registryDays);
  // the fake IndexedDB is shared by the whole file: a leftover in-progress journal would block the real cleanup
  await repairDb.writeRecoveryJournalRaw(JSON.stringify({ version: 1, operationId: "test-reset", status: "abandoned", createdAt: T, updatedAt: T,
    world: { activeVaultEpoch: 0, committedVaultEpoch: 0, registryGenerationEpoch: 0, journalVersion: "current", backend: null },
    baselineAtStart: { status: "unset", value: null }, managedBefore: {}, ops: [], held: [], result: null, unresolvedMetadata: false }));
  // The real cleanup takes the world lock (FIFO fake, one queue per lock name) and needs the H4 epoch records.
  class FifoLocks {
    private tails = new Map<string, Promise<void>>();
    async request<R>(name: string, a: unknown, b?: (l: { name: string } | null) => Promise<R>): Promise<R> {
      const cb = (typeof a === "function" ? a : b) as (l: { name: string } | null) => Promise<R>;
      const turn = this.tails.get(name) ?? Promise.resolve(); let release!: () => void;
      this.tails.set(name, new Promise<void>(r => { release = r; })); await turn;
      try { return await cb({ name }); } finally { release(); }
    }
  }
  const nav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { value: { locks: new FifoLocks() }, configurable: true, writable: true });
  const worldLock = require("./vaultWorldLock") as typeof import("./vaultWorldLock");
  const currentEpoch = await repairDb.getActiveVaultEpoch(); await repairDb.markVaultEpochCommitted(currentEpoch); await repairDb.markVaultWorldJournalMigrated(); worldLock.setTabVaultEpoch(currentEpoch);
  let cleanup: Awaited<ReturnType<typeof f.legacy.runLegacyHeldCleanup>>;
  try { cleanup = await f.legacy.runLegacyHeldCleanup({ root: f.vault.root(), vaultIdentity: f.identity, now: () => T }); }
  finally { if (nav) Object.defineProperty(globalThis, "navigator", nav); else delete (globalThis as { navigator?: unknown }).navigator; }
  assert.ok(!("notRun" in cleanup)); if ("notRun" in cleanup) throw new Error("cleanup did not run");
  assert.equal(cleanup.archived, 5, "only the 5 Link conflicts are archived (registry-entry-differs is not archive-eligible)");
  const raw = await applyMod.planRecoveryApply(f.env.apply);
  const excluded = await f.legacy.excludeArchivedFromApplyPlan({ root: f.vault.root(), vaultIdentity: f.identity, now: () => T }, raw);
  return { ...f, raw, excluded };
}
test("Archive: raw plan 10, archive-excluded plan 5 (registry-entry-differs only); archive is only a pre-repair copy", async () => {
  const f = await archivedFixture();
  assert.equal(f.raw.heldCount, 10); assert.equal(f.excluded.heldCount, 5);
  assert.deepEqual([...new Set(f.excluded.held.map(h => h.reason))], ["registry-entry-differs"]);
  assert.equal(f.raw.held.filter(h => h.reason === "conflict").length, 5);
});
test("Archive: confirmed=excluded(5) is checked against the SAME view of the current state; repair runs on raw 10 and completes", async () => {
  const f = await archivedFixture();
  const archiveBefore = archiveEntries(f.vault), memories = new Map([...f.vault.files].filter(([p]) => p.startsWith("Memories/")).map(([p, v]) => [p, v.content]));
  for (const p of memories.keys()) f.vault.writeShouldFail.add(p);
  assert.deepEqual(await narrow.executeNarrowMemoryRepair(f.env, f.excluded), { status: "complete", held: 0, issues: 0 });
  const rawAfter = await applyMod.planRecoveryApply(f.env.apply);
  assert.equal(rawAfter.heldCount, 0); assert.equal(rawAfter.plan.issues.length, 0);
  assert.equal((await projection.reconcileDoneVaultOutboxIntegrity(f.projectionEnv)).processed, 5);
  const rawFinal = await applyMod.planRecoveryApply(f.env.apply);
  assert.equal(rawFinal.heldCount, 0); assert.equal(rawFinal.plan.issues.length, 0); assert.equal(rawFinal.ops.length, 0);
  assert.deepEqual(new Map([...f.vault.files].filter(([p]) => p.startsWith("Memories/")).map(([p, v]) => [p, v.content])), memories, "Memory Markdown byte-identical, no duplicate");
  assert.deepEqual(archiveEntries(f.vault), archiveBefore, "archive entries are never changed");
});
test("Archive negative A: an unrelated held record appeared after confirmation -> stops before journal", async () => {
  const f = await archivedFixture();
  const p = (await repairDb.getMemoryObject("p-0"))!; await repairDb.putMemoryObject({ ...p, summary: "unrelated change" });
  const files = JSON.stringify([...f.vault.files]);
  const r = await narrow.executeNarrowMemoryRepair(f.env, f.excluded);
  assert.equal(r.failure?.code, "held-targets-differ-from-confirmed-plan"); assert.equal(f.db.journal, undefined); assert.equal(JSON.stringify([...f.vault.files]), files);
});
test("Archive negative B: archive no longer matches the current state -> confirmed != current excluded -> stops before journal", async () => {
  const f = await archivedFixture();
  const c = (await repairDb.getMemoryObject("c-0"))!; await repairDb.putMemoryObject({ ...c, summary: "changed after archive" });
  const files = JSON.stringify([...f.vault.files]);
  const r = await narrow.executeNarrowMemoryRepair(f.env, f.excluded);
  assert.equal(r.failure?.code, "held-targets-differ-from-confirmed-plan"); assert.equal(f.db.journal, undefined); assert.equal(JSON.stringify([...f.vault.files]), files);
});
test("Archive negative C: raw plan is no longer 5+5 (even with a matching confirmed view) -> repair forbidden", async () => {
  const f = await archivedFixture();
  const key = vaultMod.dayFileRegistryKey("2026-09-24"), sp = `.tsumugi/registry/${vaultMod.vaultRegistryBucketOf(key).toString(16).padStart(2, "0")}.json`;
  const file = `Memories/${vaultMod.dayFileNameFor("2026-09-24")}`, shard = readShard(f.vault.get(sp)!);
  shard.files[file].contentHash = vaultMod.hashVaultText(f.vault.get(file)!); f.vault.put(sp, vaultMod.serializeVaultRegistryShard(shard));
  const raw = await applyMod.planRecoveryApply(f.env.apply), excluded = await f.legacy.excludeArchivedFromApplyPlan({ root: f.vault.root(), vaultIdentity: f.identity, now: () => T }, raw);
  assert.notEqual(raw.heldCount, 10);
  const files = JSON.stringify([...f.vault.files]), r = await narrow.executeNarrowMemoryRepair(f.env, excluded);
  assert.equal(r.status, "held"); assert.equal(r.failure?.code, "held-diagnostic-not-complete"); assert.equal(f.db.journal, undefined); assert.equal(JSON.stringify([...f.vault.files]), files);
});
test("Archive negative D: read issues (issues > 0) -> repair forbidden", async () => {
  const f = await archivedFixture();
  f.vault.put("broken.md", "---\ntsumugi: true\n---\nno id, no recognizable section");
  const raw = await applyMod.planRecoveryApply(f.env.apply), excluded = await f.legacy.excludeArchivedFromApplyPlan({ root: f.vault.root(), vaultIdentity: f.identity, now: () => T }, raw);
  assert.ok(raw.plan.issues.length > 0 || raw.heldCount !== 10);
  const files = JSON.stringify([...f.vault.files]), r = await narrow.executeNarrowMemoryRepair(f.env, excluded);
  assert.equal(r.status, "held"); assert.equal(f.db.journal, undefined); assert.equal(JSON.stringify([...f.vault.files]), files);
});
test("Archive negative E: an unreadable archive entry fails safe (not excluded -> confirmed differs) before journal", async () => {
  const f = await archivedFixture();
  const [entryPath] = archiveEntries(f.vault).find(([p]) => p.endsWith(".json") && !p.split("/").pop()!.startsWith(".tmp-")) ?? [undefined]; assert.ok(entryPath);
  f.vault.put(entryPath!, "{ not json");
  const files = JSON.stringify([...f.vault.files]), r = await narrow.executeNarrowMemoryRepair(f.env, f.excluded);
  assert.equal(r.status, "held"); assert.equal(f.db.journal, undefined); assert.equal(JSON.stringify([...f.vault.files]), files);
});
test("Archive diagnostics: screen plan = 5, read-only diagnostic uses the raw plan = 10 (registry 5 / conflict 5), zero mutation", async () => {
  const f = await archivedFixture(); assert.equal(f.excluded.heldCount, 5);
  const files = JSON.stringify([...f.vault.files]), local = JSON.stringify(await f.env.apply.readLocalSnapshot());
  const inspect = require("./recoveryMemoryDiagnostic") as typeof import("./recoveryMemoryDiagnostic");
  const { diagnostic, rawHeld } = await narrow.runRawHeldMemoryDiagnostic(f.vault.root(), () => true, {
    plan: () => applyMod.planRecoveryApply(f.env.apply),
    diagnose: (plan, root, still) => inspect.inspectHeldMemories(plan, root, f.env.apply.readLocalSnapshot, still),
  });
  assert.equal(rawHeld, 10); assert.equal(diagnostic.status, "complete");
  if (diagnostic.status === "complete") { assert.equal(diagnostic.registry.heldMemoryCount, 5); assert.equal(diagnostic.conflicts.count, 5); assert.equal(diagnostic.registry.dayFileCount, 3); }
  assert.equal(JSON.stringify([...f.vault.files]), files); assert.equal(JSON.stringify(await f.env.apply.readLocalSnapshot()), local); assert.equal(f.db.journal, undefined);
});

// ---------------------------------------------------------------------------
// Production-wired integration: the production env (createProductionNarrowRepairEnv/runExplicitMemoryRepair),
// real db.ts over the fake IndexedDB (real readWorld/identity/Outbox/ledger/journal store), real archive exclusion.
// The ONLY replaced dependency is apply.readLocalSnapshot/readRecord (the fake IndexedDB has no IDBFactory.databases()).
// ---------------------------------------------------------------------------
class WiredLocks {
  private tails = new Map<string, Promise<void>>();
  async request<R>(name: string, a: unknown, b?: (l: { name: string } | null) => Promise<R>): Promise<R> {
    const cb = (typeof a === "function" ? a : b) as (l: { name: string } | null) => Promise<R>;
    const turn = this.tails.get(name) ?? Promise.resolve(); let release!: () => void;
    this.tails.set(name, new Promise<void>(r => { release = r; })); await turn;
    try { return await cb({ name }); } finally { release(); }
  }
}
async function withProductionGlobals<R>(fn: () => Promise<R>): Promise<R> {
  const g = globalThis as unknown as Record<string, unknown>;
  const saved = { navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator"), window: Object.getOwnPropertyDescriptor(globalThis, "window") };
  Object.defineProperty(globalThis, "navigator", { value: { locks: new WiredLocks() }, configurable: true, writable: true });
  Object.defineProperty(globalThis, "window", { value: { location: { search: "?debugLog=1" } }, configurable: true, writable: true });
  try { return await fn(); }
  finally { for (const k of ["navigator", "window"] as const) { if (saved[k]) Object.defineProperty(globalThis, k, saved[k]!); else delete g[k]; } }
}
async function wiredFixture() {
  const f = await archivedFixture();
  const worldLock = require("./vaultWorldLock") as typeof import("./vaultWorldLock");
  let epoch = await repairDb.getActiveVaultEpoch(); while (epoch < 2) epoch = await repairDb.bumpActiveVaultEpoch(epoch);
  await repairDb.markVaultEpochCommitted(epoch); worldLock.setTabVaultEpoch(epoch); // the fake IndexedDB is shared by the whole file: commit whatever the active epoch is now
  // Production shape: the identity record's activeVaultEpoch has never been populated.
  await repairDb.putVaultIdentityRecord({ id: "current", vaultId: "fixture-identity", activeVaultEpoch: null, registryGeneration: null, pairedAt: T, pendingCandidateVaultId: null, updatedAt: T });
  // The fake IndexedDB is shared by the whole file: start every scenario with an abandoned (inert) journal.
  await repairDb.writeRecoveryJournalRaw(JSON.stringify({ version: 1, operationId: "test-reset", status: "abandoned", createdAt: T, updatedAt: T,
    world: { activeVaultEpoch: 0, committedVaultEpoch: 0, registryGenerationEpoch: 0, journalVersion: "current", backend: null },
    baselineAtStart: { status: "unset", value: null }, managedBefore: {}, ops: [], held: [], result: null, unresolvedMetadata: false }));
  const root = f.vault.root();
  const apply = { ...applyMod.createRecoveryApplyEnv(root), readLocalSnapshot: f.env.apply.readLocalSnapshot, readRecord: f.env.apply.readRecord };
  const confirmedNow = async () => {
    const raw = await applyMod.planRecoveryApply(apply);
    return f.legacy.excludeArchivedFromApplyPlan({ root, vaultIdentity: (await repairDb.getVaultIdentityRecord()) ?? null, now: () => T }, raw);
  };
  const snapshot = async () => JSON.stringify({ files: [...f.vault.files], memories: await repairDb.getAllMemoryObjects(),
    storage: await Promise.all([0,1,2,3,4].map(i => repairDb.readMemoryRepairStorage(`c-${i}`))), journal: await repairDb.readRecoveryJournalRaw() });
  return { ...f, root, apply, confirmed: await confirmedNow(), confirmedNow, snapshot };
}
type Wired = Awaited<ReturnType<typeof wiredFixture>>;
const wiredEnv = (w: Wired) => narrow.createProductionNarrowRepairEnv(w.root, w.apply);

test("Wired: production-shaped state (raw 10, excluded 5, identity epoch null, world epoch number)", async () => {
  const w = await wiredFixture();
  assert.equal((await repairDb.getVaultIdentityRecord())!.activeVaultEpoch, null);
  assert.ok((await repairDb.getActiveVaultEpoch()) >= 2);
  const world = await w.apply.readWorld(); assert.equal(world.committedVaultEpoch, world.activeVaultEpoch);
  assert.equal((await applyMod.planRecoveryApply(w.apply)).heldCount, 10); assert.equal(w.confirmed.heldCount, 5);
});
test("Wired: EVERY prepare guard passes with production dependencies (guard table)", async () => {
  const w = await wiredFixture(); const trace: { code: string; pass: boolean; detail: Record<string, string | undefined> }[] = [];
  narrow.__setNarrowRepairCheckTrace(e => trace.push(e));
  const before = await w.snapshot();
  try {
    const result = await withProductionGlobals(() => narrow.runExplicitMemoryRepair(w.root, w.confirmed, { apply: w.apply }));
    assert.deepEqual(result, { status: "complete", held: 0, issues: 0 });
  } finally { narrow.__setNarrowRepairCheckTrace(null); }
  assert.notEqual(await w.snapshot(), before);
  const failed = trace.filter(t => !t.pass); assert.deepEqual(failed, [], JSON.stringify(failed));
  const codes = new Set(trace.map(t => t.code));
  for (const code of ["world-changed-since-confirmed-plan", "held-targets-differ-from-confirmed-plan", "plan-has-recoverable-ops", "held-diagnostic-not-complete", "registry-day-file-count-mismatch",
    "recovery-vault-path-not-unique", "memory-missing-in-vault-or-canonical", "actual-path-differs-from-normal-projection-path-canonical", "actual-path-differs-from-normal-projection-path-vault", "registry-path-mismatch",
    "link-differing-fields-not-only-links-updatedat", "link-not-vault-strict-superset", "link-updatedat-invalid", "link-vault-updatedat-not-newer", "link-createdat-invalid-or-after-updatedat", "link-counterpart-not-unique", "link-counterpart-link-differs",
    "link-restored-memory-not-byte-equal-to-vault", "registry-target-not-semantically-equivalent", "registry-shard-not-in-canonical-format", "registry-entry-missing", "registry-entry-status-or-type", "registry-entry-mtime-or-size-differs",
    "registry-memberids-differ", "registry-memberhashes-keys-differ", "registry-memberhash-differs", "registry-contenthash-pattern-unexpected", "link-target-count-mismatch", "dayfile-member-not-equivalent-to-canonical",
    "vault-identity-unpaired", "vault-identity-mismatch", "vault-world-epoch-invalid", "vault-world-epoch-not-committed"]) assert.ok(codes.has(code), `guard never evaluated: ${code}`);
  if (process.env.SHOW_GUARDS) { const seen = new Set<string>(); for (const t of trace) { if (seen.has(t.code)) continue; seen.add(t.code); console.log(`GUARD ${t.pass ? "PASS" : "FAIL"} ${t.code} | expected: ${t.detail.expected ?? "-"} | actual: ${t.detail.actual ?? "-"}`); } }
});
test("Wired: full Production-simulated run 10 -> 0, then startup/done-Outbox reconciliation keeps 0", async () => {
  const w = await wiredFixture();
  const markdown = new Map([...w.vault.files].filter(([p]) => p.startsWith("Memories/")).map(([p, v]) => [p, v.content]));
  const archiveBefore = archiveEntries(w.vault), shardsBefore = new Map(shardFiles(w.vault)), others = new Map([...w.vault.files].filter(([p]) => !p.startsWith(".tsumugi/registry/")).map(([p, v]) => [p, v.content]));
  const canonicalBefore = new Map((await repairDb.getAllMemoryObjects()).map(m => [m.id, m]));
  for (const p of markdown.keys()) w.vault.writeShouldFail.add(p);
  const result = await withProductionGlobals(() => narrow.runExplicitMemoryRepair(w.root, w.confirmed, { apply: w.apply }));
  assert.deepEqual(result, { status: "complete", held: 0, issues: 0 });
  assert.equal((await applyMod.planRecoveryApply(w.apply)).heldCount, 0);
  assert.equal((await projection.reconcileDoneVaultOutboxIntegrity(w.projectionEnv)).processed, 5);
  const rawFinal = await applyMod.planRecoveryApply(w.apply);
  assert.equal(rawFinal.heldCount, 0); assert.equal(rawFinal.plan.issues.length, 0); assert.equal(rawFinal.ops.length, 0);
  assert.deepEqual(new Map([...w.vault.files].filter(([p]) => p.startsWith("Memories/")).map(([p, v]) => [p, v.content])), markdown, "Memory Markdown byte-identical, no duplicates");
  assert.deepEqual(archiveEntries(w.vault), archiveBefore, "archive byte-identical");
  assert.deepEqual(new Map([...w.vault.files].filter(([p]) => !p.startsWith(".tsumugi/registry/")).map(([p, v]) => [p, v.content])), others, "only Registry shards changed in the Vault");
  const changedShards = shardFiles(w.vault).filter(([p, c]) => shardsBefore.get(p) !== c); assert.equal(changedShards.length, 3, "exactly the 3 intended Registry shards");
  for (const m of await repairDb.getAllMemoryObjects()) {
    const before = canonicalBefore.get(m.id)!;
    if (/^c-\d$/.test(m.id)) {
      assert.deepEqual({ ...m, links: before.links, updatedAt: before.updatedAt }, before, "only links/updatedAt change"); assert.equal(m.links.length, 1);
      const st = await repairDb.readMemoryRepairStorage(m.id); assert.equal(st.ledger, m.updatedAt); assert.equal(st.outbox!.status, "done"); assert.equal(st.outbox!.recordUpdatedAt, m.updatedAt);
      const other = (await repairDb.getMemoryObject(m.links[0].sourceId === m.id ? m.links[0].targetId : m.links[0].sourceId))!; assert.ok(other.links.some(l => l.id === m.links[0].id), "counterpart link consistent");
    } else assert.deepEqual(m, before, "other Memories are untouched");
  }
  assert.equal(JSON.parse((await repairDb.readRecoveryJournalRaw())!).status, "completed");
});
for (const [name, code] of [["A: vaultId mismatch", "vault-identity-mismatch"], ["B: committed != active epoch", "vault-world-epoch-not-committed"]] as const) {
  test(`Wired negative ${name} -> stops before journal`, async () => {
    const w = await wiredFixture();
    if (code === "vault-identity-mismatch") await repairDb.putVaultIdentityRecord({ ...(await repairDb.getVaultIdentityRecord())!, vaultId: "someone-else" });
    else await repairDb.bumpActiveVaultEpoch(await repairDb.getActiveVaultEpoch());
    const confirmed = await w.confirmedNow(), before = await w.snapshot();
    const r = await narrow.executeNarrowMemoryRepair(wiredEnv(w), confirmed);
    assert.equal(r.status, "held"); assert.equal(r.failure?.code, code, JSON.stringify(r.failure)); assert.equal(r.failure?.phase, "prepare");
    assert.equal(await w.snapshot(), before, "no journal, no write");
  });
}
test("Wired negative C: the world changes after the journal (before any repair write) -> held at the existing safe point", async () => {
  const w = await wiredFixture(), env = wiredEnv(w), identity = env.identity; let calls = 0;
  env.identity = async () => { if (++calls === 2) await repairDb.bumpActiveVaultEpoch(await repairDb.getActiveVaultEpoch()); return identity(); };
  const files = JSON.stringify([...w.vault.files]), canonical = JSON.stringify(await repairDb.getAllMemoryObjects()), journalBefore = await repairDb.readRecoveryJournalRaw();
  const r = await narrow.executeNarrowMemoryRepair(env, w.confirmed);
  assert.equal(r.failure?.code, "vault-world-epoch-not-committed"); assert.equal(r.failure?.phase, "post-journal");
  assert.equal(r.status, "held"); assert.equal(JSON.stringify([...w.vault.files]), files, "Vault unchanged"); assert.equal(JSON.stringify(await repairDb.getAllMemoryObjects()), canonical, "canonical unchanged");
  assert.notEqual(await repairDb.readRecoveryJournalRaw(), journalBefore); assert.equal(JSON.parse((await repairDb.readRecoveryJournalRaw())!).status, "in-progress");
});
test("Wired negative D: the archive-excluded view changed after confirmation -> stops before journal", async () => {
  const w = await wiredFixture(); const c = (await repairDb.getMemoryObject("c-0"))!; await repairDb.putMemoryObject({ ...c, summary: "changed after archive" });
  const before = await w.snapshot(), r = await narrow.executeNarrowMemoryRepair(wiredEnv(w), w.confirmed);
  assert.equal(r.failure?.code, "held-targets-differ-from-confirmed-plan"); assert.equal(await w.snapshot(), before);
});
test("Wired negative E: raw 5+5 broken (even with a matching confirmed view) -> stops before journal", async () => {
  const w = await wiredFixture();
  const key = vaultMod.dayFileRegistryKey("2026-09-24"), sp = `.tsumugi/registry/${vaultMod.vaultRegistryBucketOf(key).toString(16).padStart(2, "0")}.json`, file = `Memories/${vaultMod.dayFileNameFor("2026-09-24")}`;
  const shard = readShard(w.vault.get(sp)!); shard.files[file].contentHash = vaultMod.hashVaultText(w.vault.get(file)!); w.vault.put(sp, vaultMod.serializeVaultRegistryShard(shard));
  const confirmed = await w.confirmedNow(), before = await w.snapshot(), r = await narrow.executeNarrowMemoryRepair(wiredEnv(w), confirmed);
  assert.equal(r.failure?.code, "held-diagnostic-not-complete"); assert.equal(await w.snapshot(), before);
});
test("Wired negative F: read issues -> stops before journal", async () => {
  const w = await wiredFixture(); w.vault.put("broken.md", "---\ntsumugi: true\n---\nno id, no recognizable section");
  const confirmed = await w.confirmedNow(), before = await w.snapshot(), r = await narrow.executeNarrowMemoryRepair(wiredEnv(w), confirmed);
  assert.equal(r.status, "held"); assert.equal(await w.snapshot(), before);
});

// ---------------------------------------------------------------------------
// READ ONLY pre-repair check (dry-run)
// ---------------------------------------------------------------------------
const fullState = async (w: Wired) => JSON.stringify({ base: await w.snapshot(), identity: await repairDb.getVaultIdentityRecord(), epoch: await repairDb.getActiveVaultEpoch(),
  committed: await repairDb.getCommittedVaultEpoch(), archive: archiveEntries(w.vault), ledger: await Promise.all([0,1,2,3,4].map(i => repairDb.getVaultSyncState(`memory:c-${i}`))) });
const dry = (w: Wired, confirmed: import("./vaultRecoveryApply").RecoveryApplyPlan | null = w.confirmed) => narrow.runNarrowRepairPreflight(wiredEnv(w), confirmed);
const failsOf = (r: import("./memoryNarrowRepair").PreflightReport) => r.entries.filter(e => e.status === "FAIL");
test("Preflight: Production-simulated 10 records -> every guard PASS, no SKIP, zero mutation, and the repair still completes afterwards", async () => {
  const w = await wiredFixture(); const before = await fullState(w);
  const report = await dry(w);
  assert.deepEqual(failsOf(report), []); assert.equal(report.fail, 0); assert.equal(report.skip, 0); assert.equal(report.allPass, true);
  assert.equal(report.total, report.pass);
  const passed = new Set(report.entries.filter(e => e.status === "PASS").map(e => e.code));
  for (const code of narrow.PREFLIGHT_GUARD_CODES) assert.ok(passed.has(code), `guard not evaluated as PASS: ${code}`);
  assert.equal(await fullState(w), before, "persistent mutation = 0");
  if (process.env.SHOW_GUARDS) console.log(`PREFLIGHT total=${report.total} pass=${report.pass} fail=${report.fail} skip=${report.skip}`);
  // the production entry (debugLog + world lock) gives the same answer and also mutates nothing
  const viaEntry = await withProductionGlobals(() => narrow.runExplicitRepairPreflight(w.root, w.confirmed, { apply: w.apply }));
  assert.ok("entries" in viaEntry && viaEntry.allPass); assert.equal(await fullState(w), before);
  assert.deepEqual(await withProductionGlobals(() => narrow.runExplicitMemoryRepair(w.root, w.confirmed, { apply: w.apply })), { status: "complete", held: 0, issues: 0 });
});
test("Preflight: debugLog off -> unavailable, nothing evaluated", async () => {
  const w = await wiredFixture(); const r = await narrow.runExplicitRepairPreflight(w.root, w.confirmed, { apply: w.apply });
  assert.deepEqual(r, { unavailable: "debug-log-not-enabled" });
});
test("Preflight: identity/world mismatch -> the matching guard FAILs, the other guards are still evaluated, zero mutation", async () => {
  const w = await wiredFixture(); await repairDb.bumpActiveVaultEpoch(await repairDb.getActiveVaultEpoch());
  const confirmed = await w.confirmedNow(), before = await fullState(w), report = await dry(w, confirmed);
  assert.deepEqual(failsOf(report).map(e => e.code), ["vault-world-epoch-not-committed"]);
  assert.ok(report.entries.some(e => e.code === "registry-memberhash-differs" && e.status === "PASS"), "later guards were still evaluated");
  assert.equal(await fullState(w), before);
});
test("Preflight: Registry condition mismatch -> Registry guard FAILs, zero mutation", async () => {
  const w = await wiredFixture(); const key = vaultMod.dayFileRegistryKey("2026-09-22"), sp = `.tsumugi/registry/${vaultMod.vaultRegistryBucketOf(key).toString(16).padStart(2, "0")}.json`, file = `Memories/${vaultMod.dayFileNameFor("2026-09-22")}`;
  const shard = readShard(w.vault.get(sp)!); (shard.files[file].memberHashes as Record<string, string>)["r-0"] = "deadbeef"; w.vault.put(sp, vaultMod.serializeVaultRegistryShard(shard));
  const confirmed = await w.confirmedNow(), before = await fullState(w), report = await dry(w, confirmed);
  assert.ok(failsOf(report).some(e => e.code === "registry-memberhash-differs" && e.memoryId === "r-0"), JSON.stringify(failsOf(report)));
  assert.equal(await fullState(w), before);
});
test("Preflight: Link condition mismatch -> Link guard FAILs, zero mutation", async () => {
  const w = await wiredFixture(); const c = (await repairDb.getMemoryObject("c-0"))!; await repairDb.putMemoryObject({ ...c, updatedAt: "2030-01-01T00:00:00.000Z" });
  const confirmed = await w.confirmedNow(), before = await fullState(w), report = await dry(w, confirmed);
  assert.ok(failsOf(report).some(e => e.code === "link-vault-updatedat-not-newer" && e.memoryId === "c-0"), JSON.stringify(failsOf(report)));
  assert.equal(await fullState(w), before);
});
test("Preflight: several abnormalities at once -> all of them are reported in one run", async () => {
  const w = await wiredFixture();
  await repairDb.bumpActiveVaultEpoch(await repairDb.getActiveVaultEpoch());
  const key = vaultMod.dayFileRegistryKey("2026-09-22"), sp = `.tsumugi/registry/${vaultMod.vaultRegistryBucketOf(key).toString(16).padStart(2, "0")}.json`, file = `Memories/${vaultMod.dayFileNameFor("2026-09-22")}`;
  const shard = readShard(w.vault.get(sp)!); (shard.files[file].memberHashes as Record<string, string>)["r-0"] = "deadbeef"; w.vault.put(sp, vaultMod.serializeVaultRegistryShard(shard));
  const c = (await repairDb.getMemoryObject("c-0"))!; await repairDb.putMemoryObject({ ...c, updatedAt: "2030-01-01T00:00:00.000Z" });
  const confirmed = await w.confirmedNow(), before = await fullState(w), report = await dry(w, confirmed);
  const codes = new Set(failsOf(report).map(e => e.code));
  for (const code of ["vault-world-epoch-not-committed", "registry-memberhash-differs", "link-vault-updatedat-not-newer"]) assert.ok(codes.has(code), `${code} missing from ${[...codes].join(",")}`);
  assert.equal(await fullState(w), before);
});
test("Preflight: a guard that cannot be evaluated safely is SKIP (never PASS), with the prerequisite reason", async () => {
  const w = await wiredFixture(); { const all = await repairDb.getAllMemoryObjects(); await repairDb.clearMemoryData(); for (const m of all) if (m.id !== "p-0") await repairDb.putMemoryObject(m); }
  const confirmed = await w.confirmedNow(), before = await fullState(w), report = await dry(w, confirmed);
  assert.ok(failsOf(report).some(e => e.code === "link-counterpart-not-unique"), JSON.stringify(failsOf(report)));
  const skips = report.entries.filter(e => e.status === "SKIP");
  assert.ok(skips.some(e => e.code === "record-evaluation-incomplete" && e.reason === "prerequisite failed (remaining guards of this record could not be evaluated safely)"));
  for (const code of ["post-journal-payload-validation", "post-journal-verify-inputs", "post-journal-registry-shards-match-planned-before"]) assert.ok(skips.some(e => e.code === code && e.reason === "prerequisite failed"), code);
  assert.equal(report.allPass, false); assert.equal(report.total, report.pass + report.fail + report.skip);
  assert.equal(await fullState(w), before);
});
test("Preflight: no confirmed plan, and an in-progress journal (a resume would run instead), are FAILs", async () => {
  const w = await wiredFixture(); assert.ok(failsOf(await dry(w, null)).some(e => e.code === "no-confirmed-plan"));
  await repairDb.writeRecoveryJournalRaw(JSON.stringify({ version: 1, operationId: "x", status: "in-progress", createdAt: T, updatedAt: T, world: await w.apply.readWorld(), baselineAtStart: { status: "unset", value: null }, managedBefore: {}, ops: [], held: [], result: null, unresolvedMetadata: false }));
  const before = await fullState(w); assert.ok(failsOf(await dry(w)).some(e => e.code === "recovery-journal-allows-new-run")); assert.equal(await fullState(w), before);
});
test("Preflight: UI shows the pre-repair check and the all-pass message; it is wired to the READ ONLY entry only", () => {
  const ui = fs.readFileSync("src/components/RecoveryMemoryDiagnosticPanel.tsx", "utf8");
  for (const text of ["修復前チェック（READ ONLY）", "修復前チェック：全条件PASS", "総check数"]) assert.ok(ui.includes(text), text);
  assert.equal(ui.match(/await runExplicitRepairPreflight\(/g)?.length, 1);
});

// ---------------------------------------------------------------------------
// READ ONLY Markdown mismatch diagnostic (guard link-restored-memory-not-byte-equal-to-vault)
// ---------------------------------------------------------------------------
const mismatchDiag = require("./memoryMarkdownMismatchDiagnostic") as typeof import("./memoryMarkdownMismatchDiagnostic");
function editMemberBlock(w: Wired, id: string, edit: (block: string) => string) {
  const file = [...w.vault.files.keys()].find(p => p.startsWith("Memories/") && w.vault.get(p)!.includes(`id: ${id}\n`))!, text = w.vault.get(file)!;
  const start = text.indexOf(`id: ${id}\n`), sep = text.indexOf("\n<!-- tsumugi:entry -->", start), end = sep < 0 ? text.length : sep;
  w.vault.put(file, text.slice(0, start) + edit(text.slice(start, end)) + text.slice(end));
}
async function runMismatchDiag(w: Wired) {
  const r = await mismatchDiag.runMarkdownMismatchDiagnostic(w.apply, async p => { const f = w.vault.files.get(p)!; return { raw: f.content }; });
  assert.ok("memories" in r); return r as Extract<typeof r, { memories: unknown[] }>;
}
test("Mismatch diagnostic: eventTime/eventTimePrecision stored as null in canonical is another serializer-only difference", async () => {
  const w = await wiredFixture();
  const c1 = (await repairDb.getMemoryObject("c-1"))!; await repairDb.putMemoryObject({ ...c1, eventTime: null as unknown as undefined, eventTimePrecision: null as unknown as undefined });
  const confirmed = await w.confirmedNow(), before = await fullState(w), diag = await runMismatchDiag(w);
  const bad = diag.memories.find(m => m.memoryId === "c-1")!;
  assert.equal(bad.dEqualsE, false); assert.deepEqual(bad.semanticDifferenceFields, []); assert.ok(bad.keyDifferences.some(k => k.key === "eventTime"), JSON.stringify(bad.keyDifferences));
  assert.equal(bad.verdict, "semantically identical, serialization differs"); assert.equal(await fullState(w), before);
  // eventTime/eventTimePrecision are deliberately NOT generalised: the guard still stops this Memory.
  assert.deepEqual(failsOf(await dry(w, confirmed)).map(e => `${e.code}:${e.memoryId}`), ["link-restored-memory-not-byte-equal-to-vault:c-1"]);
});
test("Mismatch diagnostic: reports lengths/offsets/char codes, never user text, for non-enum keys", () => {
  const T0 = "2026-09-01T09:00:00.000Z";
  const base = { id: "Z", date: "2026-09-01T00:00:00.000Z", content: "SECRET-BODY", summary: "SECRET-SUMMARY", types: ["event"], keywords: ["SECRET-KW"], links: [], themeIds: [], personIds: [], emotionIds: [], goalIds: [], ideaIds: [], eventIds: [], createdAt: T0, updatedAt: T0, metadata: { id: "m", source: "ai-capture", schemaVersion: "0.1", createdAt: T0, updatedAt: T0 } } as MemoryObject;
  const vault = { ...base, summary: "SECRET-SUMMAry" } as MemoryObject, raw = markdownMod.memoryObjectToMarkdown(vault);
  const d = mismatchDiag.diagnoseMemoryMarkdown(base, vault, raw, { path: "p", memberIndex: 0, memberCount: 1 });
  const text = JSON.stringify(d); assert.ok(!text.includes("SECRET")); assert.equal(d.verdict, "semantic difference");
  assert.ok(d.keyDifferences.some(k => k.key === "summary" && k.kind === "value-differs" && k.diff && k.diff.firstDiffAt !== null));
});
test("Mismatch diagnostic: UI entry is READ ONLY wiring only (debugLog gate, no write APIs)", () => {
  const src = fs.readFileSync("src/lib/memoryMarkdownMismatchDiagnostic.ts", "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
  for (const token of ["saveRecoveryJournal", "commitMemoryLinkRestoration", "putMemoryObject", "setVaultSyncState", "writeFileInDir", "runRecoveryVaultWrite", "env.write(", "removeEntry", "createWritable"]) assert.ok(!src.includes(token), token);
  assert.ok(src.includes('get("debugLog") !== "1"'));
});

// ---------------------------------------------------------------------------
// Conditional metadata.sourceType normalization (the normal Vault -> canonical rule, shared via inferSourceType)
// ---------------------------------------------------------------------------
/** The Vault member carries `sourceType: <value>` (as the failing Production Memory does) and its Registry entry is kept consistent. */
function setVaultSourceType(w: Wired, id: string, value: string) {
  editMemberBlock(w, id, b => b.replace("source: ai-capture\n", `source: ai-capture\nsourceType: ${value}\n`));
  const file = [...w.vault.files.keys()].find(p => p.startsWith("Memories/") && w.vault.get(p)!.includes(`id: ${id}\n`))!;
  for (const [sp, f] of shardFiles(w.vault)) {
    const shard = readShard(f); let touched = false;
    for (const [path, entry] of Object.entries(shard.files)) if (path === file) { entry.mtime = w.vault.mtimeOf(file); entry.size = w.vault.get(file)!.length; entry.contentHash = vaultMod.hashVaultText(w.vault.get(file)!); touched = true; }
    if (touched) w.vault.put(sp, vaultMod.serializeVaultRegistryShard(shard));
  }
}
async function dropSourceType(id: string, set?: string) {
  const m = (await repairDb.getMemoryObject(id))!, { sourceType: _omit, ...metadata } = m.metadata; void _omit;
  await repairDb.putMemoryObject({ ...m, metadata: set ? { ...metadata, sourceType: set as never } : metadata });
}
const productionRepair = (w: Wired, confirmed: import("./vaultRecoveryApply").RecoveryApplyPlan) => withProductionGlobals(() => narrow.runExplicitMemoryRepair(w.root, confirmed, { apply: w.apply }));
test("sourceType 1: Production shape (canonical none, Vault chat, ai-capture) -> preflight all PASS, repair completes, canonical gets chat, Vault bytes unchanged, D==E, 0 after startup", async () => {
  const w = await wiredFixture(); await dropSourceType("c-0"); setVaultSourceType(w, "c-0", "chat");
  const canonicalBefore = new Map((await repairDb.getAllMemoryObjects()).map(m => [m.id, m]));
  const confirmed = await w.confirmedNow(), before = await fullState(w);
  const diag = await runMismatchDiag(w); const d0 = diag.memories.find(m => m.memoryId === "c-0")!;
  assert.equal(d0.verdict, "D==E (guard passes)"); assert.equal(d0.rawEqualsE, true); assert.equal(d0.rawEqualsD, true); assert.deepEqual(d0.shape["metadata.sourceType"], { canonical: "undefined", vault: "string" });
  const report = await dry(w, confirmed); assert.deepEqual(failsOf(report), []); assert.equal(report.skip, 0); assert.equal(report.allPass, true);
  assert.ok(report.entries.some(e => e.code === "link-sourcetype-restoration-allowed" && e.memoryId === "c-0" && e.status === "PASS"));
  assert.equal(await fullState(w), before, "preflight mutates nothing");
  const markdown = new Map([...w.vault.files].filter(([p]) => p.startsWith("Memories/")).map(([p, v]) => [p, v.content]));
  for (const p of markdown.keys()) w.vault.writeShouldFail.add(p);
  assert.deepEqual(await productionRepair(w, confirmed), { status: "complete", held: 0, issues: 0 });
  const c0 = (await repairDb.getMemoryObject("c-0"))!, b0 = canonicalBefore.get("c-0")!;
  assert.equal(c0.metadata.sourceType, "chat");
  assert.deepEqual({ ...c0, links: b0.links, updatedAt: b0.updatedAt, metadata: b0.metadata }, b0, "only links/updatedAt/metadata.sourceType changed");
  assert.deepEqual({ ...c0.metadata, sourceType: undefined }, { ...b0.metadata, sourceType: undefined });
  for (const m of await repairDb.getAllMemoryObjects()) if (m.id !== "c-0" && /^c-\d$/.test(m.id)) assert.deepEqual(m.metadata, canonicalBefore.get(m.id)!.metadata, "canonical sourceType already chat: unchanged");
  assert.deepEqual(new Map([...w.vault.files].filter(([p]) => p.startsWith("Memories/")).map(([p, v]) => [p, v.content])), markdown, "Vault Markdown byte-identical");
  assert.equal(markdownMod.memoryObjectToMarkdown(c0), markdownMod.memoryObjectToMarkdown(markdownMod.parseMemoryDayFile(w.vault.get([...markdown.keys()].find(p => w.vault.get(p)!.includes("id: c-0\n"))!)!).find(m => m.id === "c-0")!), "D == E");
  assert.equal((await projection.reconcileDoneVaultOutboxIntegrity(w.projectionEnv)).processed, 5);
  const raw = await applyMod.planRecoveryApply(w.apply); assert.equal(raw.heldCount, 0); assert.equal(raw.plan.issues.length, 0); assert.equal(raw.ops.length, 0);
  assert.deepEqual(new Map([...w.vault.files].filter(([p]) => p.startsWith("Memories/")).map(([p, v]) => [p, v.content])), markdown, "still byte-identical after startup reconciliation (projection no-op)");
});
test("sourceType 3: canonical none but the Vault value is not inferSourceType(source) -> FAIL before any write", async () => {
  const w = await wiredFixture(); await dropSourceType("c-0"); setVaultSourceType(w, "c-0", "manual");
  const confirmed = await w.confirmedNow(), before = await fullState(w), report = await dry(w, confirmed);
  assert.ok(failsOf(report).some(e => e.code === "link-sourcetype-restoration-allowed" && e.memoryId === "c-0"), JSON.stringify(failsOf(report)));
  const r = await narrow.executeNarrowMemoryRepair(wiredEnv(w), confirmed);
  assert.equal(r.status, "held"); assert.equal(r.failure?.phase, "prepare"); assert.equal(await fullState(w), before, "nothing written, no journal");
});
test("sourceType 4: canonical has another explicit value -> never overwritten, repair stops before any write", async () => {
  const w = await wiredFixture(); await dropSourceType("c-0", "manual");
  const confirmed = await w.confirmedNow(), before = await fullState(w), r = await narrow.executeNarrowMemoryRepair(wiredEnv(w), confirmed);
  assert.equal(r.failure?.code, "link-differing-fields-not-only-links-updatedat"); assert.equal(await fullState(w), before);
  assert.equal((await repairDb.getMemoryObject("c-0"))!.metadata.sourceType, "manual");
});
test("sourceType 5: any other semantic difference alongside the missing sourceType still stops", async () => {
  const w = await wiredFixture(); await dropSourceType("c-0"); const c0 = (await repairDb.getMemoryObject("c-0"))!; await repairDb.putMemoryObject({ ...c0, summary: "also different" });
  const confirmed = await w.confirmedNow(), before = await fullState(w), r = await narrow.executeNarrowMemoryRepair(wiredEnv(w), confirmed);
  assert.equal(r.failure?.code, "link-differing-fields-not-only-links-updatedat"); assert.equal(await fullState(w), before);
});
test("sourceType 6a: interruption after the canonical step keeps the normalized state and resumes to completion", async () => {
  const w = await wiredFixture(); await dropSourceType("c-0"); const confirmed = await w.confirmedNow(), env = wiredEnv(w), commit = env.commit; let once = true;
  env.commit = async (...args) => { await commit(...args); if (once && !args[3]) { once = false; throw new Error("page kill after canonical"); } };
  assert.equal((await narrow.executeNarrowMemoryRepair(env, confirmed)).status, "held");
  assert.equal((await repairDb.getMemoryObject("c-0"))!.metadata.sourceType, "chat"); assert.equal((await repairDb.readMemoryRepairStorage("c-0")).outbox!.status, "pending");
  env.commit = commit;
  assert.deepEqual(await narrow.executeNarrowMemoryRepair(env, null), { status: "complete", held: 0, issues: 0 });
  const st = await repairDb.readMemoryRepairStorage("c-0"), m = (await repairDb.getMemoryObject("c-0"))!; assert.equal(st.ledger, m.updatedAt); assert.equal(st.outbox!.status, "done");
});
test("sourceType 6b: canonical changing before the compare-and-set stops without overwriting it", async () => {
  const w = await wiredFixture(); await dropSourceType("c-0"); const confirmed = await w.confirmedNow(), env = wiredEnv(w), commit = env.commit;
  env.commit = async (...args) => { if (!args[3]) await dropSourceType("c-0", "manual"); return commit(...args); };
  const r = await narrow.executeNarrowMemoryRepair(env, confirmed);
  assert.equal(r.status, "held"); assert.equal((await repairDb.getMemoryObject("c-0"))!.metadata.sourceType, "manual", "the concurrent value is kept");
  assert.equal((await repairDb.readMemoryRepairStorage("c-0")).outbox!.status === "done", false);
});

// ---------------------------------------------------------------------------
// User-facing "修復する": the 2026-10-03 narrow repair is never STARTED from the normal UI; it only resumes an interrupted journal
// ---------------------------------------------------------------------------
const uv = require("./vaultRecoveryUserView") as typeof import("./vaultRecoveryUserView");
const consistency = require("./vaultConsistency") as typeof import("./vaultConsistency");
const bg = require("./recoveryBackgroundCheck") as typeof import("./recoveryBackgroundCheck");
const userResume = (w: Wired) => withProductionGlobals(() => narrow.resumeNarrowRepairForUser(w.root, { apply: w.apply }));
/** The production consistency check on the wired fixture: real save progress (fake IndexedDB) + the RAW plan. No real waiting. */
const checkOf = (w: Wired, plan: () => ReturnType<typeof applyMod.planRecoveryApply> = () => applyMod.planRecoveryApply(w.apply)) =>
  consistency.runConsistencyCheck({ readProgress: repairDb.readVaultSaveProgress, plan, sleep: async () => {}, isCancelled: () => false }, { drainWaitMs: 3, pollMs: 1, attempts: 2, retryDelayMs: 0 });
/** The developer-only explicit repair (debugLog=1), used here only to reach a clean world. */
const developerRepair = async (w: Wired) => assert.equal((await narrow.executeNarrowMemoryRepair(wiredEnv(w), await w.confirmedNow())).status, "complete");
const pendingIds = async () => new Set((await repairDb.readVaultSaveProgress()).outbox.filter(e => e.status === "pending").map(e => e.id));
test("User repair: without an interrupted narrow-repair journal, 修復する never runs the narrow repair and writes nothing", async () => {
  const w = await wiredFixture(), before = await fullState(w);
  assert.deepEqual(await userResume(w), { status: "not-repairable" });
  assert.equal(await fullState(w), before, "no journal, nothing written");
  assert.ok((await applyMod.planRecoveryApply(w.apply)).heldCount > 0, "the held records are kept as they were");
});
test("User repair: an interrupted narrow repair is resumed to completion (state kept, then clean)", async () => {
  const w = await wiredFixture(), env = wiredEnv(w), commit = env.commit; let once = true;
  env.commit = async (...args) => { await commit(...args); if (once && !args[3]) { once = false; throw new Error("page kill after canonical"); } };
  assert.equal((await narrow.executeNarrowMemoryRepair(env, w.confirmed)).status, "held");
  assert.equal(uv.deriveRecoveryUserView({ kind: "interrupted" }, null).kind, "interrupted");
  assert.deepEqual(await userResume(w), { status: "repaired" });
  assert.equal((await checkOf(w)).report.state, "clean");
});

// ---------------------------------------------------------------------------
// Consistency check on the production-shaped world (READ ONLY): saving is never corruption, genuine issues are found
// ---------------------------------------------------------------------------
test("Consistency (wired): the genuine 10/03 records are 'attention'; records with a pending Outbox entry are 'saving', never a conflict", async () => {
  const w = await wiredFixture(), before = await fullState(w), pending = await pendingIds();
  const { report } = await checkOf(w);
  assert.equal(report.state, "attention"); assert.equal(report.settled, true);
  for (const f of report.findings) if (f.recordId && pending.has(`${f.recordType === "reflection" ? "memory" : f.recordType}:${f.recordId}`)) assert.ok(f.category === "saving" || f.category === "retryable", `${f.recordId}: ${f.category}`);
  assert.ok(report.findings.some(f => f.category !== "saving"), "the registry mismatch is still reported");
  assert.equal(await fullState(w), before, "the check is read-only");
  const view = uv.deriveRecoveryUserView({ kind: "plan" }, report); assert.equal(view.kind, "attention"); assert.equal(uv.recoveryAllowsLatest(view), false);
});
test("Consistency (wired): once the pending saves are done, the re-check classifies the same records by their content", async () => {
  const w = await wiredFixture();
  for (const e of await repairDb.getPendingVaultOutboxEntries()) await repairDb.putVaultOutboxEntry({ ...e, status: "done" });
  const { report } = await checkOf(w);
  assert.equal(report.state, "attention"); assert.equal(report.counts.saving, 0);
  assert.ok(report.counts.needsChoice + report.counts.repairLater + report.counts.unknown > 0);
});
test("Consistency (wired): a healthy world is 'clean'; a new save in progress is 'saving' (not latest, not an anomaly)", async () => {
  const w = await wiredFixture(); await developerRepair(w);
  assert.equal((await checkOf(w)).report.state, "clean");
  const m = (await repairDb.getMemoryObject("c-0"))!; await repairDb.putMemoryObjectWithOutbox({ ...m, summary: "edited (fictional)", updatedAt: "2026-11-01T00:00:00.000Z" }, "memory", "2026-11-01T00:00:00.000Z");
  const { report } = await checkOf(w);
  assert.equal(report.state, "saving"); assert.ok(report.counts.saving >= 1);
  const view = uv.deriveRecoveryUserView({ kind: "plan" }, report); assert.equal(view.kind, "saving"); assert.equal(uv.recoveryAllowsLatest(view), false);
});
test("Consistency (wired): another tab saving during the scan makes the result unsettled/saving, never a recorded anomaly", async () => {
  const w = await wiredFixture(); await developerRepair(w);
  let n = 0;
  const { report } = await checkOf(w, async () => {
    const plan = await applyMod.planRecoveryApply(w.apply);
    const m = (await repairDb.getMemoryObject("c-1"))!, at = `2026-11-01T00:00:0${n++}.000Z`; // the other tab commits canonical + Outbox while this tab scans
    await repairDb.putMemoryObjectWithOutbox({ ...m, summary: `other tab ${n}`, updatedAt: at }, "memory", at);
    return plan;
  });
  assert.ok(report.state === "unsettled" || report.state === "saving", report.state);
  assert.equal(bg.reportIsRecordable(report), false, "a scan that overlapped saving is never recorded");
});

// ---------------------------------------------------------------------------
// Background check: a clean verdict is remembered per (build x Vault); an anomaly is re-checked on the next start
// ---------------------------------------------------------------------------
async function bgCheck(w: Wired, build: string, counter: { scans: number }, fail = false) {
  return bg.runBackgroundRecoveryCheck(bg.productionRecoveryBackgroundDeps(async () => { counter.scans++; if (fail) throw new Error("scan failed"); return checkOf(w); }, build)); // the raw plan, never the archive-excluded one
}
const uiOf = (result: Awaited<ReturnType<typeof bgCheck>>) =>
  result.kind === "checked" ? uv.deriveRecoveryUserView({ kind: "plan" }, result.report) : result.kind === "skipped" ? uv.deriveRecoveryUserView({ kind: "clean" }, null) : uv.deriveRecoveryUserView({ kind: "idle" }, null, { detectionFailed: true });
test("Background A/B: a clean world is checked once per build and Vault; a restart does not scan again (persisted)", async () => {
  const w = await wiredFixture(); await developerRepair(w); const n = { scans: 0 }, build = `b-${Math.random()}`;
  const first = await bgCheck(w, build, n); assert.equal(first.kind === "checked" && first.report.state, "clean"); assert.equal(n.scans, 1);
  for (let i = 0; i < 3; i++) assert.equal((await bgCheck(w, build, n)).kind, "skipped"); // "restarts": nothing but IndexedDB persists
  assert.equal(n.scans, 1, "no repeated full scan");
});
test("Background: an old anomaly verdict is re-checked on every start (never shown for the whole build without re-checking)", async () => {
  const w = await wiredFixture(), n = { scans: 0 }, build = `r-${Math.random()}`;
  const first = await bgCheck(w, build, n); assert.equal(first.kind === "checked" && first.report.state, "attention");
  assert.deepEqual(await repairDb.getRecoveryCheckMarker("fixture-identity"), { build, clean: false });
  await developerRepair(w); // fixed elsewhere (e.g. another device or a later version)
  const again = await bgCheck(w, build, n); assert.equal(n.scans, 2); assert.equal(again.kind === "checked" && again.report.state, "clean");
  assert.deepEqual(await repairDb.getRecoveryCheckMarker("fixture-identity"), { build, clean: true });
  assert.equal((await bgCheck(w, build, n)).kind, "skipped"); assert.equal(n.scans, 2);
});
test("Background: a saving-only result is not recorded (checked again next time)", async () => {
  const w = await wiredFixture(); await developerRepair(w); const n = { scans: 0 }, build = `s-${Math.random()}`;
  const markerBefore = await repairDb.getRecoveryCheckMarker("fixture-identity"); // the fake IndexedDB is shared by the whole file
  const m = (await repairDb.getMemoryObject("c-2"))!; await repairDb.putMemoryObjectWithOutbox({ ...m, summary: "pending (fictional)", updatedAt: "2026-11-01T01:00:00.000Z" }, "memory", "2026-11-01T01:00:00.000Z");
  const first = await bgCheck(w, build, n); assert.equal(first.kind === "checked" && first.report.state, "saving");
  assert.equal(uiOf(first).kind, "saving");
  assert.deepEqual(await repairDb.getRecoveryCheckMarker("fixture-identity"), markerBefore, "nothing recorded");
  for (const e of await repairDb.getPendingVaultOutboxEntries()) await repairDb.putVaultOutboxEntry({ ...e, status: "done" });
  await repairDb.setVaultSyncState("memory:c-2", "2026-11-01T01:00:00.000Z");
  const second = await bgCheck(w, build, n); assert.equal(n.scans, 2); assert.equal(second.kind, "checked");
});
test("Background C: a new app build scans once more", async () => {
  const w = await wiredFixture(); await developerRepair(w); const n = { scans: 0 }, v1 = `v1-${Math.random()}`, v2 = `v2-${Math.random()}`;
  await bgCheck(w, v1, n); await bgCheck(w, v1, n); assert.equal(n.scans, 1);
  await bgCheck(w, v2, n); await bgCheck(w, v2, n); assert.equal(n.scans, 2);
});
test("Background D: another Vault is scanned once for that Vault", async () => {
  const w = await wiredFixture(); await developerRepair(w); const n = { scans: 0 }, build = `d-${Math.random()}`; await bgCheck(w, build, n);
  const id = (await repairDb.getVaultIdentityRecord())!;
  await repairDb.putVaultIdentityRecord({ ...id, vaultId: `other-${Math.random()}` });
  await bgCheck(w, build, n); await bgCheck(w, build, n); assert.equal(n.scans, 2, "once per Vault");
  await repairDb.putVaultIdentityRecord(id); await bgCheck(w, build, n); assert.equal(n.scans, 2, "the first Vault stays checked");
});
test("Background H: a failed or impossible check stores nothing, claims neither latest nor an anomaly, and retries next time", async () => {
  const w = await wiredFixture(), n = { scans: 0 }, build = `h-${Math.random()}`, vaultId = `h-vault-${Math.random()}`;
  await repairDb.putVaultIdentityRecord({ ...(await repairDb.getVaultIdentityRecord())!, vaultId });
  const failed = await bgCheck(w, build, n, true); assert.equal(failed.kind, "failed");
  const view = uiOf(failed); assert.deepEqual(view, { kind: "unknown" }); assert.equal(uv.recoveryAllowsLatest(view), false);
  assert.equal(await repairDb.getRecoveryCheckMarker(vaultId), undefined, "nothing recorded");
  assert.equal((await bgCheck(w, build, n)).kind, "checked", "retried and succeeded");
});
test("Phase 0: the check key does not depend on identity (world key); an unidentified world is still checked and recorded", async () => {
  const w = await wiredFixture(), n = { scans: 0 }, build = `w-${Math.random()}`;
  const id = (await repairDb.getVaultIdentityRecord())!;
  try {
    await repairDb.putVaultIdentityRecord({ ...id, vaultId: "" as string });
    const key = await repairDb.getRecoveryCheckWorldKey();
    assert.match(key, /^world:\d+$/, "no identity -> origin-bound world key");
    const first = await bgCheck(w, build, n); assert.equal(first.kind === "checked" && first.report.state, "attention");
    assert.deepEqual(await repairDb.getRecoveryCheckMarker(key), { build, clean: false });
    assert.equal((await bgCheck(w, build, n)).kind, "checked", "an anomaly is re-checked"); assert.equal(n.scans, 2);
  } finally { await repairDb.putVaultIdentityRecord(id); }
  assert.equal(await repairDb.getRecoveryCheckWorldKey(), "fixture-identity", "identity present -> vaultId");
});
test("Phase 0: clean only from the RAW plan (archived records are never 'clean'; incomplete scan / ops / issues are not clean)", async () => {
  const w = await wiredFixture(); const raw = await applyMod.planRecoveryApply(w.apply);
  assert.equal(bg.isRecoveryClean(raw), false);
  const done = await w.confirmedNow(); // archive-excluded view (5): must not be what decides clean
  assert.ok(raw.heldCount > done.heldCount);
  const base = { heldCount: 0, recoverableCount: 0, ops: [] as unknown[], plan: { scanCompleted: true, issues: [] as unknown[] } };
  assert.equal(bg.isRecoveryClean(base), true);
  assert.equal(bg.isRecoveryClean({ ...base, plan: { scanCompleted: false, issues: [] } }), false);
  assert.equal(bg.isRecoveryClean({ ...base, plan: { scanCompleted: true, issues: [{}] } }), false);
  assert.equal(bg.isRecoveryClean({ ...base, ops: [{}] }), false);
  assert.equal(bg.isRecoveryClean({ ...base, heldCount: 1 }), false);
});
test("Phase 0: states — checking keeps a known issue visible; failed is never blank; texts", async () => {
  const w = await wiredFixture(); const { report } = await checkOf(w);
  assert.equal(uv.deriveRecoveryUserView({ kind: "idle" }, null, { checking: true }).kind, "checking");
  const checking = uv.deriveRecoveryUserView({ kind: "plan" }, report, { checking: true }); assert.ok(checking.kind === "attention" && checking.checking);
  assert.equal(uv.deriveRecoveryUserView({ kind: "idle" }, null, { detectionFailed: true }).kind, "unknown");
  assert.ok(uv.RECOVERY_FAILED_TEXT.length > 0);
  assert.equal(uv.RECOVERY_REPAIRING_TEXT, "保存先を直しています…");
  assert.equal(uv.RECOVERY_DATA_KEPT_TEXT, "どの記録も削除・上書きしていません。");
});
test("Production flow: anomaly -> attention (no narrow repair from 修復する) -> fixed -> re-check clean/latest -> restart does not rescan", async () => {
  const w = await wiredFixture(), n = { scans: 0 }, build = `p-${Math.random()}`;
  const found = await bgCheck(w, build, n); assert.equal(found.kind, "checked");
  const view1 = uiOf(found); assert.equal(view1.kind, "attention"); assert.equal(uv.recoveryAllowsLatest(view1), false);
  assert.ok(view1.kind === "attention" && view1.sections.length > 0 && view1.sections.every(s => s.count > 0 && s.lines.length > 0), "counts, kinds and reasons are shown");
  const before = await fullState(w); assert.deepEqual(await userResume(w), { status: "not-repairable" }); assert.equal(await fullState(w), before);
  await developerRepair(w);
  const raw = await applyMod.planRecoveryApply(w.apply); assert.equal(raw.heldCount, 0); assert.equal(raw.plan.issues.length, 0);
  const rechecked = await bgCheck(w, build, n); assert.equal(rechecked.kind === "checked" && rechecked.report.state, "clean");
  const again = await bgCheck(w, build, n); assert.deepEqual(again, { kind: "skipped" }); assert.equal(n.scans, 2);
  const view2 = uiOf(again); assert.deepEqual(view2, { kind: "none" }); assert.equal(uv.recoveryAllowsLatest(view2), true);
});
test("Background G: records the current version cannot fix stay an anomaly (never recorded clean) and nothing is deleted", async () => {
  const w = await wiredFixture(), build = `g-${Math.random()}`;
  const key = vaultMod.dayFileRegistryKey("2026-09-22"), sp = `.tsumugi/registry/${vaultMod.vaultRegistryBucketOf(key).toString(16).padStart(2, "0")}.json`, file = `Memories/${vaultMod.dayFileNameFor("2026-09-22")}`;
  const shard = readShard(w.vault.get(sp)!); (shard.files[file].memberHashes as Record<string, string>)["r-0"] = "deadbeef"; w.vault.put(sp, vaultMod.serializeVaultRegistryShard(shard));
  const before = await fullState(w), n = { scans: 0 };
  const found = await bgCheck(w, build, n); assert.equal(found.kind === "checked" && found.report.state, "attention");
  assert.deepEqual(await userResume(w), { status: "not-repairable" });
  assert.equal(await fullState(w), before, "nothing changed or deleted");
  assert.deepEqual(await repairDb.getRecoveryCheckMarker("fixture-identity"), { build, clean: false });
  const view = uiOf(found); assert.equal(view.kind, "attention"); assert.equal(uv.recoveryAllowsLatest(view), false);
});
test("Background: build id and persistence details", () => {
  assert.equal(typeof bg.APP_BUILD_ID, "string");
  const next = fs.readFileSync("next.config.ts", "utf8"); assert.ok(next.includes("NEXT_PUBLIC_APP_BUILD") && next.includes("VERCEL_GIT_COMMIT_SHA"));
});

// ===========================================================================
// Phase 2: Recovery Classifier（READ ONLY）
// ===========================================================================
const clsMod = require("./recoveryClassifier") as typeof import("./recoveryClassifier");
async function classifyFixture(db: FakeDb, vault: FakeVault, mutate?: (plan: import("./vaultRecoveryApply").RecoveryApplyPlan) => void) {
  const plan = await applyMod.planRecoveryApply(makeEnv(db, vault));
  mutate?.(plan);
  const before = JSON.stringify([...vault.files]) + JSON.stringify(db.snapshot()) + String(db.journal);
  const report = await clsMod.classifyRawHeld(plan, clsMod.readVaultTextFrom(vault.root()));
  assert.equal(JSON.stringify([...vault.files]) + JSON.stringify(db.snapshot()) + String(db.journal), before, "classifierは何も書かない");
  assert.ok(!JSON.stringify(report).includes("テスト発言") && !JSON.stringify(report).includes("素材本文"), "本文を含まない");
  return { plan, report };
}
const convPath = (c: Conversation) => `Conversations/${vaultMod.fileNameFor(c.id, c.startedAt)}`;

test("Classifier F1: identical → held 0", async () => {
  const db = new FakeDb(), vault = new FakeVault(); const c = conversation("c1"); db.conversations.set("c1", c);
  vault.put(convPath(c), markdownMod.conversationToMarkdown(c));
  const { report } = await classifyFixture(db, vault);
  assert.equal(report.summary.rawHeldTotal, 0);
});

test("Classifier F2: derived-only difference (record equivalent) → L0 / AUTO", async () => {
  const db = new FakeDb(), vault = new FakeVault(); const c = conversation("c1"); db.conversations.set("c1", c);
  vault.put(convPath(c), markdownMod.conversationToMarkdown(c));
  const { report } = await classifyFixture(db, vault, (p) => { p.held.push({ recordType: "conversation", recordId: "c1", reason: "history-row-differs" }); p.heldCount = 1; });
  assert.equal(report.summary.levels.L0, 1);
  assert.equal(report.summary.repair.AUTO, 1);
});

test("Classifier F3: representation-only (updatedAt only / Link order only) → L1 / AUTO", async () => {
  const db = new FakeDb(), vault = new FakeVault();
  const c = conversation("c1"); db.conversations.set("c1", c);
  vault.put(convPath(c), markdownMod.conversationToMarkdown({ ...c, updatedAt: "2026-09-21T00:00:00.000Z" }));
  const link = (id: string) => ({ id, sourceId: "m1", targetId: "m2", axis: "theme", reason: "r", contrast: false, strength: 0.5, createdBy: "auto-exact", createdAt: T }) as import("./types").Link;
  const m = memory("m1", { links: [link("l1"), link("l2")] }); db.memories.set("m1", m);
  vault.put(`Memories/${vaultMod.dayFileNameFor(m.date)}`, markdownMod.serializeMemoryDayFile([{ ...m, links: [link("l2"), link("l1")] }]));
  const { report } = await classifyFixture(db, vault);
  assert.equal(report.summary.rawHeldTotal, 2);
  assert.equal(report.summary.levels.L1, 2, JSON.stringify(report.records));
  assert.equal(report.summary.repair.HOLD, 0);
});

test("Classifier F4/F5: Vault-only and canonical-only records are not held", async () => {
  const db = new FakeDb(), vault = new FakeVault();
  const vo = conversation("v-only"); vault.put(convPath(vo), markdownMod.conversationToMarkdown(vo));
  db.conversations.set("c-only", conversation("c-only"));
  const { report } = await classifyFixture(db, vault);
  assert.equal(report.summary.rawHeldTotal, 0);
});

test("Classifier L2: one side extends the other (conversation prefix) → L2 / AUTO", async () => {
  const db = new FakeDb(), vault = new FakeVault(); const c = conversation("c1"); db.conversations.set("c1", c);
  const longer = { ...c, turns: [...c.turns, { role: "ai" as const, content: "続き", timestamp: T }] };
  vault.put(convPath(c), markdownMod.conversationToMarkdown(longer));
  const { report } = await classifyFixture(db, vault);
  assert.equal(report.records[0].level, "L2"); assert.equal(report.records[0].repairSafety, "AUTO");
});

test("Classifier L3: Memory links both-unique (lossless union) → L3 / AUTO; same link id with different content → L4", async () => {
  const link = (id: string, reason = "r") => ({ id, sourceId: "m1", targetId: "m2", axis: "theme", reason, contrast: false, strength: 0.5, createdBy: "auto-exact", createdAt: T }) as import("./types").Link;
  for (const [vaultLinks, expected] of [[[link("l2")], "L3"], [[link("l1", "別の理由")], "L4"]] as const) {
    const db = new FakeDb(), vault = new FakeVault();
    const m = memory("m1", { links: [link("l1")] }); db.memories.set("m1", m);
    vault.put(`Memories/${vaultMod.dayFileNameFor(m.date)}`, markdownMod.serializeMemoryDayFile([{ ...m, links: [...vaultLinks] }]));
    const { report } = await classifyFixture(db, vault);
    assert.equal(report.records[0].level, expected, JSON.stringify(report.records));
  }
});

test("Classifier F6a-d: true conflicts by type → L4 / HOLD (Conversation / Source flagged as future conflict-copy candidates)", async () => {
  const db = new FakeDb(), vault = new FakeVault();
  const c = conversation("c1"); db.conversations.set("c1", c);
  vault.put(convPath(c), markdownMod.conversationToMarkdown({ ...c, turns: [{ role: "user", content: "全く別", timestamp: T }] }));
  const s = source("s1"); db.sources.set("s1", s);
  vault.put(`Sources/${vaultMod.fileNameFor("s1", s.createdAt)}`, markdownMod.sourceToMarkdown({ ...s, content: "別の本文" }));
  const m = memory("m1"); db.memories.set("m1", m);
  vault.put(`Memories/${vaultMod.dayFileNameFor(m.date)}`, markdownMod.serializeMemoryDayFile([{ ...m, content: "別の内容" }]));
  const r = reflection("r1"); db.memories.set("r1", r);
  vault.put(`Memories/${vaultMod.fileNameFor("r1", r.date)}`, markdownMod.memoryObjectToMarkdown({ ...r, summary: "別の要約" }));
  const { report } = await classifyFixture(db, vault);
  const L4 = report.summary.levels.L4;
  assert.deepEqual([L4.conversation, L4.source, L4.memory, L4.reflection], [1, 1, 1, 1], JSON.stringify(report.records));
  assert.equal(report.summary.repair.HOLD, 4);
  assert.equal(report.summary.futureConflictCopyCandidates, 2);
});

test("Classifier F7/F8: malformed Tsumugi file → L5 HOLD; unmanaged / hidden archive files are outside the scan", async () => {
  const db = new FakeDb(), vault = new FakeVault(); const c = conversation("c1"); db.conversations.set("c1", c);
  vault.put("Conversations/broken.md", "---\ntsumugi: true\n---\nno id, no recognizable section");
  vault.put("notes/user-note.md", "# my note\n");
  vault.put(".tsumugi-archive/old.md", "---\ntsumugi: true\nid: c1\n---\n# archived copy\n");
  const { report } = await classifyFixture(db, vault);
  assert.ok(report.summary.rawHeldTotal >= 1);
  assert.ok(report.records.every((r) => r.level === "L5" && r.repairSafety === "HOLD"), JSON.stringify(report.records));
  assert.equal(report.summary.levels.L5.total, report.summary.rawHeldTotal);
  const plain = new FakeVault(); plain.put("notes/user-note.md", "# my note\n"); plain.put(".tsumugi-archive/old.md", "---\ntsumugi: true\nid: z\n---\n# a\n");
  assert.equal((await classifyFixture(new FakeDb(), plain)).report.summary.rawHeldTotal, 0);
});

test("Classifier D/E/F: totals reconcile with raw plan; Vault-only is counted outside the plan; canonical-only recoverable is a separate axis", async () => {
  const db = new FakeDb(), vault = new FakeVault();
  const c = conversation("c-conf"); db.conversations.set(c.id, c);
  vault.put(convPath(c), markdownMod.conversationToMarkdown({ ...c, turns: [{ role: "user", content: "別", timestamp: T }] }));
  const vo = conversation("v-only", { startedAt: "2026-09-21T09:00:00.000Z" }); vault.put(convPath(vo), markdownMod.conversationToMarkdown(vo));
  const vs = source("s-vault-only"); vault.put(`Sources/${vaultMod.fileNameFor(vs.id, vs.createdAt)}`, markdownMod.sourceToMarkdown(vs));
  const co = conversation("c-only", { startedAt: "2026-09-22T09:00:00.000Z" }); db.conversations.set(co.id, co);
  const { plan, report } = await classifyFixture(db, vault);
  assert.equal(report.plan.held, plan.heldCount); assert.equal(report.summary.classificationTotal, plan.heldCount);
  assert.equal(report.summary.classificationMismatch, false);
  assert.equal(report.plan.vaultOnly, 2); assert.equal(plan.held.some((h) => h.recordId === "v-only"), false, "Vault-only is outside the raw plan");
  assert.equal(report.oneSided.vaultOnly.total, 2); assert.equal(report.oneSided.vaultOnly.conversation, 1); assert.equal(report.oneSided.vaultOnly.source, 1);
  assert.equal(report.plan.recoverableOps, plan.ops.length);
  assert.equal(report.oneSided.canonicalOnlyRecoverable.total, 1); assert.equal(report.oneSided.canonicalOnlyRecoverable.conversation, 1);
  assert.equal(report.oneSided.otherRecoverable, plan.recoverableCount - 1);
  const forged = clsMod.summarize(report.records, plan.heldCount + 1, plan.held.length);
  assert.equal(forged.classificationMismatch, true, "a missing record is reported, not hidden");
});
test("Classifier G: plan-level reasons are never forced into semantic L0-L4", async () => {
  const db = new FakeDb(), vault = new FakeVault(); const c = conversation("c1"); db.conversations.set("c1", c);
  vault.put(convPath(c), markdownMod.conversationToMarkdown(c));
  const { report } = await classifyFixture(db, vault, (p) => {
    for (const reason of ["not-confirmed", "day-has-unresolved-member", "path-collision", "scan-incomplete", "some-future-reason"]) p.held.push({ recordType: "conversation", recordId: "c1", reason });
    p.heldCount = p.held.length;
  });
  const L5 = report.summary.levels.L5;
  assert.equal(L5.scanIncomplete, 1); assert.equal(L5.other, 4);
  assert.equal(report.summary.levels.L0 + report.summary.levels.L1 + report.summary.levels.L2 + report.summary.levels.L3 + report.summary.levels.L4.total, 0);
  assert.equal(report.summary.classificationMismatch, false);
});
test("Classifier: production wiring (locks, raw plan) writes nothing — canonical, identity, Outbox/ledger, Markdown/Registry/History/index, archive, journal", async () => {
  const w = await wiredFixture(); const diag = require("./recoveryClassifierDiagnostic") as typeof import("./recoveryClassifierDiagnostic");
  const ledger = async () => JSON.stringify([await repairDb.getVaultSyncState("conversation:x"), await repairDb.getAllConversations(), await repairDb.getAllSources()]);
  const before = [await w.snapshot(), JSON.stringify(await repairDb.getVaultIdentityRecord()), await ledger()];
  const result = await withProductionGlobals(() => diag.runClassifierDiagnostic(w.root));
  assert.deepEqual([await w.snapshot(), JSON.stringify(await repairDb.getVaultIdentityRecord()), await ledger()], before);
  // The node harness has no raw IndexedDB factory, so the production snapshot read reports "unavailable" here; the lock chain still ran and wrote nothing.
  if (result.status === "complete") {
    assert.equal(result.report.summary.classificationMismatch, false); assert.equal(result.safety.diagnosticWrites, 0);
    const text = diag.formatClassifierDiagnostic(result); assert.ok(text.includes("diagnosticWrites: 0") && text.includes("phase1PreviewResult"));
  } else assert.ok(result.reason.length > 0);
  const src = fs.readFileSync("src/lib/recoveryClassifierDiagnostic.ts", "utf8") + fs.readFileSync("src/lib/recoveryClassifier.ts", "utf8");
  assert.ok(!/\.put\(|\.add\(|\.delete\(|create: true|createWritable|removeEntry|ensureVaultIdentity|establishNewIdentity|writeLedger|setVaultSyncState|markVault/.test(src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "")));
});

// ===========================================================================
// Projection dry-run（READ ONLY・shadow Vault）
// ===========================================================================
const dryMod = require("./projectionDryRun") as typeof import("./projectionDryRun");
const projMod = require("./vaultProjection") as typeof import("./vaultProjection");
const DRY_NOW = "2026-09-27T00:00:00.000Z";
const uid = () => Math.random().toString(36).slice(2, 10);
async function seedCanonical(db: FakeDb) {
  for (const c of db.conversations.values()) await repairDb.putConversation(c);
  for (const m of db.memories.values()) await repairDb.putMemoryObject(m);
  for (const s of db.sources.values()) await repairDb.saveSource(s);
}
const dryDeps = (db: FakeDb, vault: FakeVault) => ({
  readSnapshot: async () => { const s = db.snapshot(); return { conversations: s.conversations, memories: s.memories, sources: s.sources }; },
  planEnv: (root: FileSystemDirectoryHandle) => ({ ...makeEnv(db, vault), root }), now: () => DRY_NOW,
});
async function dryRun(db: FakeDb, vault: FakeVault, mutate?: (plan: import("./vaultRecoveryApply").RecoveryApplyPlan) => void) {
  await seedCanonical(db);
  const raw = await applyMod.planRecoveryApply(makeEnv(db, vault));
  mutate?.(raw);
  const before = JSON.stringify([...vault.files]) + vault.writeCount + JSON.stringify(db.snapshot()) + String(db.journal);
  const outboxKeys = [...db.conversations.keys()].map((i) => `conversation:${i}`).concat([...db.memories.keys()].flatMap((i) => [`memory:${i}`, `reflection:${i}`]), [...db.sources.keys()].map((i) => `source:${i}`));
  const outboxBefore = JSON.stringify(await Promise.all(outboxKeys.map((k) => repairDb.getVaultOutboxEntry(k))));
  const idbBefore = JSON.stringify([await repairDb.getAllConversations(), await repairDb.getAllMemoryObjects(), await repairDb.getAllSources()]);
  const out = await dryMod.runProjectionDryRunWithShadow(vault.root(), raw, dryDeps(db, vault));
  assert.equal(JSON.stringify([...vault.files]) + vault.writeCount + JSON.stringify(db.snapshot()) + String(db.journal), before, "dry-run leaves the Vault / FakeDb / journal untouched");
  assert.equal(JSON.stringify([await repairDb.getAllConversations(), await repairDb.getAllMemoryObjects(), await repairDb.getAllSources()]), idbBefore, "canonical untouched");
  assert.equal(JSON.stringify(await Promise.all(outboxKeys.map((k) => repairDb.getVaultOutboxEntry(k)))), outboxBefore, "no outbox written by the dry-run");
  assert.equal(out.report.safety.canonicalUnchanged, true);
  return { raw, ...out };
}
/** The production reconcile, really executed (what the bootstrap would do) — for equivalence checks. */
async function realReconcile(db: FakeDb, vault: FakeVault) {
  vault.put(".tsumugi/vault-identity.json", JSON.stringify({ vaultId: "dry-run-identity" }));
  const env = { root: vault.root(), now: () => DRY_NOW, vaultIdentity: { id: "current", vaultId: "dry-run-identity", activeVaultEpoch: null, registryGeneration: null, pairedAt: DRY_NOW, pendingCandidateVaultId: null, updatedAt: DRY_NOW } } as unknown as import("./vaultProjection").ProjectionEnv;
  const status: Record<string, string> = {};
  for (const c of db.conversations.values()) status[c.id] = (await projMod.reconcileConversationOutboxEntry(env, await repairDb.putConversationWithOutbox(c, DRY_NOW))).status;
  for (const m of db.memories.values()) { const refl = m.metadata.source === "system-generated"; status[m.id] = (await (refl ? projMod.reconcileReflectionOutboxEntry : projMod.reconcileMemoryOutboxEntry)(env, await repairDb.putMemoryObjectWithOutbox(m, refl ? "reflection" : "memory", DRY_NOW))).status; }
  for (const s of db.sources.values()) status[s.id] = (await projMod.reconcileSourceOutboxEntry(env, await repairDb.putSourceWithOutbox(s, DRY_NOW))).status;
  return status;
}
function expectShadowEqualsReal(shadow: import("./shadowVault").ShadowVault, vault: FakeVault, before: Map<string, string>) {
  const changed = new Set<string>();
  for (const [p, f] of vault.files) if (p !== ".tsumugi/vault-identity.json" && before.get(p) !== f.content) changed.add(p);
  for (const w of shadow.writes) changed.add(w.path);
  // The fake Vault counts characters / uses its own clock for size / mtime; real files use bytes. Everything else must be identical.
  const norm = (p: string, c: string | undefined) => (p.startsWith(".tsumugi/registry/") ? c?.replace(/\s*"(mtime|size)": \d+,?/g, "") : p === ".tsumugi/history-meta.json" ? c?.replace(/"updatedAt": "[^"]*"/, "") : c);
  for (const p of changed) assert.equal(norm(p, shadow.overlay.get(p)?.content ?? before.get(p)), norm(p, vault.get(p)), `dry-run content equals the real projection for ${p}`);
}
const filesOf = (v: FakeVault) => new Map([...v.files].map(([p, f]) => [p, f.content] as const));
const mdWithoutTurnTimes = (c: Conversation) => markdownMod.conversationToMarkdown(c).replace(/^turnTimes:.*\n/m, "");

test("DryRun A: old Markdown without turnTimes -> identity divergent (timestampOnly), Recovery semantic equal, dry-run == real projection (conflict, History not reached)", async () => {
  const db = new FakeDb(), vault = new FakeVault(); const id = `a-${uid()}`;
  const c = conversation(id, { turns: [{ role: "user", content: "一", timestamp: T }, { role: "ai", content: "二", timestamp: "2026-09-20T09:05:00.000Z" }] });
  db.conversations.set(id, c); vault.put(convPath(c), mdWithoutTurnTimes(c));
  const parsed = markdownMod.parseConversationMarkdown(vault.get(convPath(c))!)!;
  assert.equal(recoveryMod.recoveryRecordsSemanticEqual("conversation", c, parsed), true, "Recovery: semantically equal");
  const { report, results, shadow } = await dryRun(db, vault);
  assert.equal(report.divergent.byType.conversation, 1); assert.equal(report.divergent.conversation.timestampOnly, 1);
  assert.equal(results[0].verdict, "conflict"); assert.equal(results[0].markdown, "conflict"); assert.equal(results[0].history, "notReached");
  assert.equal(shadow.writes.length, 0); assert.equal(report.divergentPreservation.preservedBothSides, 1); assert.equal(report.divergentPreservation.wouldOverwriteVault.total, 0);
  const before = filesOf(vault), real = await realReconcile(db, vault);
  assert.equal(real[id], "held"); expectShadowEqualsReal(shadow, vault, before);
});
const recoveryMod = require("./vaultRecovery") as typeof import("./vaultRecovery");

test("DryRun B/D: true role/content conflict -> conflict, never overwritten, History not reached", async () => {
  const db = new FakeDb(), vault = new FakeVault(); const id = `b-${uid()}`;
  const c = conversation(id); db.conversations.set(id, c);
  vault.put(convPath(c), markdownMod.conversationToMarkdown({ ...c, turns: [{ role: "user", content: "全く別", timestamp: T }] }));
  const { report, results, shadow } = await dryRun(db, vault);
  assert.deepEqual([results[0].verdict, results[0].markdown, results[0].registry, results[0].index, results[0].history], ["conflict", "conflict", "notReached", "notReached", "notReached"]);
  assert.equal(report.divergent.conversation.roleContent, 1); assert.equal(shadow.writes.length, 0);
  const before = filesOf(vault), real = await realReconcile(db, vault); assert.equal(real[id], "held"); expectShadowEqualsReal(shadow, vault, before);
});

test("DryRun C: only the History row differs -> History wouldUpdate, expected raw held 0, equals the real projection", async () => {
  const db = new FakeDb(), vault = new FakeVault(); const id = `c-${uid()}`;
  const c = conversation(id); db.conversations.set(id, c); await repairDb.putConversation(c);
  // a consistent Vault first (what a healthy bootstrap leaves behind), then tamper the History row
  vault.put(".tsumugi/vault-identity.json", JSON.stringify({ vaultId: "dry-run-identity" }));
  const env = { root: vault.root(), now: () => DRY_NOW, vaultIdentity: { vaultId: "dry-run-identity" } } as unknown as import("./vaultProjection").ProjectionEnv;
  assert.equal((await projMod.reconcileConversationOutboxEntry(env, await repairDb.putConversationWithOutbox(c, DRY_NOW))).status, "done");
  vault.files.delete(".tsumugi/vault-identity.json");
  const hp = `.tsumugi/history/${c.startedAt.slice(0, 7)}.json`; const hist = JSON.parse(vault.get(hp)!);
  hist.days[c.startedAt.slice(0, 10)].conversations[0].turnCount = 99; vault.put(hp, JSON.stringify(hist));
  const { raw, report, results, shadow } = await dryRun(db, vault);
  assert.ok(raw.ops.some((op) => op.members.some((m) => m.id === id) && op.steps.history === "pending"), "starts as a repairable history-row difference (unit 3)");
  assert.deepEqual([results[0].markdown, results[0].history, results[0].verdict], ["noOp", "wouldUpdate", "update"]);
  assert.equal(report.historyHeld.total, 0); assert.equal(report.historyPrediction.wouldBecomeCorrect, 0); assert.equal(report.historyPrediction.expectedRawHeldAfterBootstrap, 0);
  assert.equal(report.historyPrediction.shadowFidelity, "ok");
  const before = filesOf(vault); vault.put(".tsumugi/vault-identity.json", JSON.stringify({ vaultId: "dry-run-identity" })); before.set(".tsumugi/vault-identity.json", vault.get(".tsumugi/vault-identity.json")!);
  assert.equal((await projMod.reconcileConversationOutboxEntry(env, await repairDb.putConversationWithOutbox(c, DRY_NOW))).status, "done");
  expectShadowEqualsReal(shadow, vault, before);
});

test("DryRun E: Vault-only frontmatter (title) that a canonical rewrite would drop is not rewritten: dry run and production both hold it", async () => {
  const db = new FakeDb(), vault = new FakeVault(); const id = `e-${uid()}`;
  const c = conversation(id); db.conversations.set(id, c);
  vault.put(convPath(c), markdownMod.conversationToMarkdown({ ...c, title: "Vaultだけにある題" }));
  const { report, results, shadow } = await dryRun(db, vault);
  assert.equal(results[0].markdown, "conflict");
  assert.ok(!JSON.stringify(report).includes("Vaultだけにある題"), "values are never reported");
  const before = filesOf(vault), real = await realReconcile(db, vault); assert.equal(real[id], "held"); expectShadowEqualsReal(shadow, vault, before);
  assert.ok(vault.get(convPath(c))!.includes("Vaultだけにある題"), "the Vault-only title is still there");
});

test("DryRun F: Memory / Reflection / Source projections equal the production reconcile (create, no-op, conflict)", async () => {
  const db = new FakeDb(), vault = new FakeVault(); const k = uid();
  const m = memory(`m-${k}`, { date: "2026-09-20T00:00:00.000Z" }); db.memories.set(m.id, m);                         // canonical only -> create
  const r = reflection(`r-${k}`); db.memories.set(r.id, r);                      // Reflection, Vault identical -> no-op markdown
  vault.put(`Memories/${vaultMod.fileNameFor(r.id, r.date)}`, markdownMod.memoryObjectToMarkdown(r));
  const s = source(`s-${k}`); db.sources.set(s.id, s);                           // Source with different content -> conflict
  vault.put(`Sources/${vaultMod.fileNameFor(s.id, s.createdAt)}`, markdownMod.sourceToMarkdown({ ...s, content: "別の本文" }));
  const { results, shadow, report } = await dryRun(db, vault);
  const by = Object.fromEntries(results.map((x) => [x.id, x]));
  assert.equal(by[m.id].markdown, "wouldCreate"); assert.equal(by[r.id].markdown, "noOp"); assert.equal(by[s.id].markdown, "conflict");
  assert.equal(report.projection.outbox.wouldCreate, 2); assert.equal(report.projection.outbox.other, 1, "the conflicting Source gets no outbox (migration holds it)");
  const before = filesOf(vault), real = await realReconcile(db, vault);
  const asStatus = (v: string) => (v === "noOp" || v === "update" ? "done" : v === "conflict" ? "held" : "pending");
  for (const x of results) assert.equal(asStatus(x.verdict), real[x.id], `dry-run verdict equals the production reconcile status for ${x.type}`);
  assert.equal(real[s.id], "held"); assert.equal(real[r.id], "done"); expectShadowEqualsReal(shadow, vault, before);
});

test("DryRun H: Phase 1 is never assumed where it would not apply (user-selectable / held preview)", () => {
  const diag = require("./recoveryClassifierDiagnostic") as typeof import("./recoveryClassifierDiagnostic");
  const preview = (phase1Preview: string) => ({ storageCapability: "x", phase1Preview }) as unknown as import("./vaultIdentityAdoption").VaultIdentityPreview;
  assert.equal(diag.phase1DryRunApplicable(preview("would-establish:origin-bound-shared-ids")), true);
  assert.equal(diag.phase1DryRunApplicable(preview("held:conversation-content-conflict:x")), false, "FSA: the strict rule still holds");
  assert.equal(diag.phase1DryRunApplicable(preview("unrelated:no-common-record-matched")), false);
  assert.equal(diag.phase1DryRunApplicable(null), false);
});

test("DryRun G: the shadow layer and the dry-run never reach a real write API (static) and the hook only intercepts the diagnostic's own entries", () => {
  const strip = (t: string) => t.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
  const src = strip(fs.readFileSync("src/lib/shadowVault.ts", "utf8")) + strip(fs.readFileSync("src/lib/projectionDryRun.ts", "utf8"));
  assert.ok(!/create: true|removeEntry\(|\.put\(|db\.add\(|db\.delete\(|putVaultOutboxEntry|putMemoryProjectionOutcome|setVaultSyncState|ensureVaultIdentity|establishNewIdentity/.test(src.replace(/async removeEntry\(\)/, "")));
  const proj = fs.readFileSync("src/lib/vaultProjection.ts", "utf8");
  assert.ok(proj.includes("dryRunSinks.get(entry)") && proj.includes("new WeakMap"), "only the entry objects registered by the diagnostic are intercepted");
});

const heldHistory = (...ids: string[]) => (plan: import("./vaultRecoveryApply").RecoveryApplyPlan) => { for (const id of ids) plan.held.push({ recordType: "memory", recordId: id, reason: "history-row-differs" }); plan.heldCount = plan.held.length; };
const dayPath = (m: MemoryObject) => `Memories/${vaultMod.dayFileNameFor(m.date)}`;
const withSourceType = (m: MemoryObject, over: Partial<MemoryObject> = {}) => memory(m.id, { ...over, metadata: { ...m.metadata, sourceType: "ai-capture" as never } });

test("DryRun Memory-A: missing metadata.sourceType -> same after the fix (Recovery equal, Projection same, field diff still visible, normalization match)", async () => {
  const db = new FakeDb(), vault = new FakeVault(); const m = memory(`ma-${uid()}`, { date: "2026-09-20T00:00:00.000Z" }); db.memories.set(m.id, m);
  vault.put(dayPath(m), markdownMod.serializeMemoryDayFile([m]));
  const { report } = await dryRun(db, vault, heldHistory(m.id)); const h = report.memoryHeld;
  assert.equal(h.semantic.recoverySemanticEqual, 1); assert.equal(h.projectionComparison.isMemorySame, 1); assert.equal(h.projectionComparison.neither, 0);
  assert.equal(h.sourceType.canonicalMissingVaultInferred, 1, "the raw representation difference is still reported");
  assert.equal(h.sourceTypeNormalization.wouldMatchAfterSourceTypeNormalization, 1);
  assert.equal(h.path.projectionConflict, 0); assert.equal(h.classificationMismatch, false);
});
test("DryRun Memory-B: a real content difference still differs after sourceType normalization", async () => {
  const db = new FakeDb(), vault = new FakeVault(); const m = memory(`mb-${uid()}`, { date: "2026-09-20T00:00:00.000Z" }); db.memories.set(m.id, m);
  vault.put(dayPath(m), markdownMod.serializeMemoryDayFile([{ ...m, content: "別の内容" }]));
  const h = (await dryRun(db, vault, heldHistory(m.id))).report.memoryHeld;
  assert.equal(h.semantic.recoverySemanticDifferent, 1); assert.equal(h.sourceTypeNormalization.wouldStillDiffer, 1); assert.equal(h.fieldDifferences.content, 1);
  assert.ok(!JSON.stringify(h).includes("別の内容"), "no values in the report");
});
test("DryRun Memory-C: an updatedAt-only successor is a legitimateSuccessor (and Projection would update it)", async () => {
  const db = new FakeDb(), vault = new FakeVault(); const base = memory(`mc-${uid()}`, { date: "2026-09-20T00:00:00.000Z" });
  const m = withSourceType(base, { updatedAt: "2026-09-21T00:00:00.000Z" }); db.memories.set(m.id, m);
  vault.put(dayPath(m), markdownMod.serializeMemoryDayFile([{ ...m, updatedAt: "2026-09-20T09:00:00.000Z" }]));
  const { report, results } = await dryRun(db, vault, heldHistory(m.id));
  assert.equal(report.memoryHeld.projectionComparison.legitimateSuccessor, 1); assert.equal(results[0].verdict, "update"); assert.equal(report.memoryHeld.path.projectionUpdate, 1);
});
test("DryRun Memory-D1: an existing held outbox is re-evaluated by the dry-run (once per rule version); the dry-run does not write the marker", async () => {
  const db = new FakeDb(), vault = new FakeVault(); const m = memory(`md-${uid()}`, { date: "2026-09-20T00:00:00.000Z" }); db.memories.set(m.id, m);
  vault.put(dayPath(m), markdownMod.serializeMemoryDayFile([m]));
  const entry = await repairDb.putMemoryObjectWithOutbox(m, "memory", DRY_NOW); await repairDb.putMemoryProjectionOutcome({ ...entry, status: "held", heldReason: "memory-member-conflict" });
  const { report, results } = await dryRun(db, vault, heldHistory(m.id));
  assert.equal(report.heldReevaluation.alreadyDone, false); assert.equal(report.projection.outbox.existingHeld, 1);
  assert.notEqual(results[0].verdict, "notReached"); assert.equal(report.notReachedBreakdown.total, 0);
  assert.equal(await repairDb.getProjectionHeldReevaluationMarker(projMod.PROJECTION_HELD_RULE_VERSION), undefined, "the diagnostic never writes the marker");
  assert.equal((await repairDb.getVaultOutboxEntry(entry.id))!.status, "held", "the real outbox entry is untouched");
});
test("DryRun Memory-E/G: day files are counted separately from records; totals reconcile", async () => {
  const db = new FakeDb(), vault = new FakeVault(); const k = uid();
  const d1 = ["a", "b", "c"].map((x) => memory(`me1${x}-${k}`, { date: "2026-09-20T00:00:00.000Z", createdAt: `2026-09-20T0${x === "a" ? 1 : x === "b" ? 2 : 3}:00:00.000Z` }));
  const d2 = memory(`me2-${k}`, { date: "2026-09-21T00:00:00.000Z" });
  for (const m of [...d1, d2]) db.memories.set(m.id, m);
  vault.put(dayPath(d1[0]), markdownMod.serializeMemoryDayFile(d1));
  vault.put(dayPath(d2), markdownMod.serializeMemoryDayFile([d2]) + "\n<!-- tsumugi:entry -->\n\n---\ntsumugi: true\n---\nno id here\n");
  const { report } = await dryRun(db, vault, heldHistory(d1[0].id, d1[1].id, d2.id)); const f = report.memoryHeld.dayFiles;
  assert.deepEqual([f.heldMemoryRecords, f.affectedDayFiles, f.allMembersParseable, f.partiallyParseable, f.unreadable], [3, 2, 1, 1, 0]);
  const c = report.conflictBreakdown, n = report.notReachedBreakdown;
  assert.equal(c.total, Object.values(c.byReason).reduce((x, y) => x + y, 0)); assert.equal(c.total, Object.values(c.byType).reduce((x, y) => x + y, 0));
  assert.equal(n.total, Object.values(n.byReason).reduce((x, y) => x + y, 0)); assert.equal(report.memoryHeld.classificationMismatch, false);
  assert.ok(report.projection.recordsEvaluated === report.projection.noOp + report.projection.update + report.projection.conflict + report.projection.notReached + report.projection.other, "per-record totals reconcile");
});

// ---------------------------------------------------------------------------
// Memory sameness (sourceType normalization only) and held re-evaluation
// ---------------------------------------------------------------------------
const migrationMod = require("./vaultProductionMigration") as typeof import("./vaultProductionMigration");
const reparsed = (m: MemoryObject): MemoryObject => markdownMod.parseMemoryDayFile(markdownMod.serializeMemoryDayFile([m]))[0];
const link = (id: string, reason = "r") => ({ id, sourceId: "m1", targetId: "m2", axis: "theme", reason, contrast: false, strength: 0.5, createdBy: "auto-exact", createdAt: T }) as import("./types").Link;
// metadata.sourceType unset (legacy canonical). A unique day per fixture keeps the file-wide shared fake IndexedDB's other (held) entries from touching this Vault.
const mem0 = () => { const day = `2025-${String(1 + Math.floor(Math.random() * 12)).padStart(2, "0")}-${String(1 + Math.floor(Math.random() * 28)).padStart(2, "0")}`; return memory(`ms-${uid()}`, { date: `${day}T00:00:00.000Z`, createdAt: `${day}T09:00:00.000Z`, updatedAt: `${day}T09:00:00.000Z` }); };

test("Memory same A: unset sourceType vs the parser's inference is the same (isMemorySame, migration classification); written bytes are unchanged", async () => {
  const m = mem0(); assert.equal(m.metadata.sourceType, undefined);
  assert.equal(projMod.isMemorySame(reparsed(m), m), true);
  const vault = new FakeVault(); const raw = markdownMod.serializeMemoryDayFile([m]); vault.put(dayPath(m), raw);
  assert.equal((await migrationMod.classifyMemoryDay(vault.root(), m.date.slice(0, 10), [m]))[0].kind, "both-same", "migration uses the same sameness as reconcile");
  assert.ok(!raw.includes("sourceType:"), "the production Markdown format still omits an unset sourceType");
});
test("Memory same B/B2: a real sourceType difference stays a conflict", () => {
  const explicit = { ...mem0() }; explicit.metadata = { ...explicit.metadata, sourceType: "email" as never };
  const onDiskChat = reparsed({ ...explicit, metadata: { ...explicit.metadata, sourceType: "chat" as never } });
  assert.equal(projMod.isMemorySame(onDiskChat, explicit), false, "B: both explicit and different");
  const unset = mem0(); const onDiskEmail = reparsed({ ...unset, metadata: { ...unset.metadata, sourceType: "email" as never } });
  assert.equal(projMod.isMemorySame(onDiskEmail, unset), false, "B2: canonical unset, Vault explicit and different from the inference");
  const onDiskInferred = reparsed({ ...unset, metadata: { ...unset.metadata, sourceType: "chat" as never } });
  assert.equal(projMod.isMemorySame(onDiskInferred, unset), true, "canonical unset vs an explicit value equal to the inference is the same meaning");
});
test("Memory same C/D: every other field difference still conflicts (none of them becomes 'same'); updatedAt-only successor is unchanged", () => {
  const base = { ...mem0(), links: [link("l1")], keywords: ["k"], conversationId: "c1", topicId: "t1", eventTime: "2026-09-20", eventTimePrecision: "day" as const };
  base.metadata = { ...base.metadata, sourceDetail: { a: "b" }, aiProvider: "gemini" as never, confidence: 0.5 };
  assert.equal(projMod.isMemorySame(reparsed(base), base), true, "control");
  const mutations: [string, (x: MemoryObject) => void][] = [
    ["summary", (x) => { x.summary = "別"; }], ["content", (x) => { x.content = "別"; }], ["links", (x) => { x.links = [link("l1", "別の理由")]; }], ["links-extra", (x) => { x.links = [...x.links, link("l2")]; }],
    ["keywords", (x) => { x.keywords = ["別"]; }], ["conversationId", (x) => { x.conversationId = "c2"; }], ["source", (x) => { x.metadata = { ...x.metadata, source: "import" as never }; }],
    ["sourceDetail", (x) => { x.metadata = { ...x.metadata, sourceDetail: { a: "別" } }; }], ["aiProvider", (x) => { x.metadata = { ...x.metadata, aiProvider: "claude" as never }; }],
    ["confidence", (x) => { x.metadata = { ...x.metadata, confidence: 0.9 }; }], ["schemaVersion", (x) => { x.metadata = { ...x.metadata, schemaVersion: "9.9" }; }],
    ["topicId", (x) => { x.topicId = "t2"; }], ["profile", (x) => { x.profileClaims = [{ k: "v" } as never]; }], ["person", (x) => { x.personMentions = [{ k: "v" } as never]; }],
    ["topicEvents", (x) => { x.topicEvents = [{ k: "v" } as never]; }], ["evidence", (x) => { x.evidenceQuotes = ["引用"]; }], ["createdAt", (x) => { x.createdAt = "2026-09-19T00:00:00.000Z"; }],
    ["types", (x) => { x.types = ["idea"]; }], ["updatedAt", (x) => { x.updatedAt = "2026-09-25T00:00:00.000Z"; }],
  ];
  for (const [name, mutate] of mutations) { const onDisk = reparsed(base); mutate(onDisk); assert.equal(projMod.isMemorySame(onDisk, base), false, `${name} difference is still a difference`); }
  const older = reparsed({ ...base, updatedAt: "2024-01-01T00:00:00.000Z" });
  assert.equal(projMod.isMemorySame(older, base), false); assert.equal(projMod.isMemoryLegitimateSuccessor(older, base), true, "E: updatedAt-only successor behaviour is unchanged");
  const newer = reparsed({ ...base, updatedAt: "2030-01-01T00:00:00.000Z" }); assert.equal(projMod.isMemoryLegitimateSuccessor(newer, base), false);
});

const heldFixture = async (variant: (m: MemoryObject) => MemoryObject | null) => {
  const vault = new FakeVault(); const m = mem0(); await repairDb.putMemoryObject(m);
  if (variant(m)) vault.put(dayPath(m), markdownMod.serializeMemoryDayFile([variant(m)!]));
  const entry = await repairDb.putMemoryObjectWithOutbox(m, "memory", DRY_NOW); await repairDb.putMemoryProjectionOutcome({ ...entry, status: "held", heldReason: "memory-member-conflict", attempt: { count: 1, lastError: "memory-member-conflict", lastAttemptAt: DRY_NOW } });
  vault.put(".tsumugi/vault-identity.json", JSON.stringify({ vaultId: "dry-run-identity" }));
  const env = { root: vault.root(), now: () => DRY_NOW, vaultIdentity: { vaultId: "dry-run-identity" } } as unknown as import("./vaultProjection").ProjectionEnv;
  return { vault, m, entry, env };
};
test("Held F: stale held + now same -> re-evaluated once to done; the next start does not retry (marker)", async () => {
  const { vault, m, entry, env } = await heldFixture((x) => x); const version = `f-${uid()}`;
  const day = vault.get(dayPath(m));
  const first = await projMod.reevaluateHeldOutboxOnce(env, version);
  assert.ok(first && first.processed >= 1); // the fake IndexedDB is shared by the whole file: other held entries may be processed too
  assert.equal((await repairDb.getVaultOutboxEntry(entry.id))!.status, "done"); assert.equal(vault.get(dayPath(m)), day, "the Memory Markdown bytes are unchanged (no-op)");
  assert.equal(await projMod.reevaluateHeldOutboxOnce(env, version), null, "same rule version: not run again");
  assert.equal((await repairDb.getHeldVaultOutboxEntries()).some((e) => e.id === entry.id), false);
});
test("Held F2: held + still a true conflict -> stays held, Vault and canonical untouched, and is not retried at the next start", async () => {
  const { vault, m, entry, env } = await heldFixture((x) => ({ ...x, content: "別の内容" })); const version = `f2-${uid()}`;
  const before = vault.get(dayPath(m)), canonical = JSON.stringify(await repairDb.getMemoryObject(m.id));
  const first = await projMod.reevaluateHeldOutboxOnce(env, version);
  assert.ok(first && first.processed >= 1);
  const after = (await repairDb.getVaultOutboxEntry(entry.id))!; assert.equal(after.status, "held"); assert.equal(after.attempt.count, 2, "one re-evaluation recorded");
  assert.equal(vault.get(dayPath(m)), before, "Vault not overwritten"); assert.equal(JSON.stringify(await repairDb.getMemoryObject(m.id)), canonical, "canonical not overwritten");
  assert.equal(await projMod.reevaluateHeldOutboxOnce(env, version), null);
  assert.equal((await repairDb.getVaultOutboxEntry(entry.id))!.attempt.count, 2, "no unbounded retry across starts");
});
test("Held B: stale held + now a legitimate successor goes through the existing update path", async () => {
  const { vault, m, entry, env } = await heldFixture((x) => ({ ...x, updatedAt: "2024-01-01T00:00:00.000Z" })); const version = `b-${uid()}`;
  const first = await projMod.reevaluateHeldOutboxOnce(env, version);
  assert.ok(first && first.processed >= 1); assert.equal((await repairDb.getVaultOutboxEntry(entry.id))!.status, "done");
  assert.equal(markdownMod.parseMemoryDayFile(vault.get(dayPath(m))!)[0].updatedAt, m.updatedAt, "the Vault member is now the canonical version");
});
test("Held: bootstrap runs the one-time held pass right after the pending reconcile, and records the rule version", () => {
  const src = fs.readFileSync("src/lib/saveFoundationBootstrap.ts", "utf8");
  assert.ok(/reconcilePendingVaultOutbox\(projectionEnv\);[\s\S]*reevaluateHeldOutboxOnce\(projectionEnv\)[\s\S]*reconcileDoneVaultOutboxIntegrity/.test(src));
  assert.ok(fs.readFileSync("src/lib/vaultIdentityAdoption.ts", "utf8").includes("PHASE1_ORIGIN_BOUND_ADOPTION_ENABLED = true"), "Phase 1 is enabled (origin-bound only)");
});

test("End-to-end: sourceType-less Memory + wrong History row -> Projection passes (same, Registry, index, History, final verify) -> raw Recovery clean; dry-run predicts exactly that", async () => {
  const db = new FakeDb(), vault = new FakeVault(); const m = mem0(); db.memories.set(m.id, m); await repairDb.putMemoryObject(m);
  vault.put(".tsumugi/vault-identity.json", JSON.stringify({ vaultId: "dry-run-identity" }));
  const env = { root: vault.root(), now: () => DRY_NOW, vaultIdentity: { vaultId: "dry-run-identity" } } as unknown as import("./vaultProjection").ProjectionEnv;
  assert.equal((await projMod.reconcileMemoryOutboxEntry(env, await repairDb.putMemoryObjectWithOutbox(m, "memory", DRY_NOW))).status, "done", "G2: the final verify reaches done for a sourceType-less Memory");
  assert.equal(vault.get(dayPath(m)), markdownMod.serializeMemoryDayFile([m]), "J: production Markdown output is byte-identical to the unchanged serializer");
  vault.files.delete(".tsumugi/vault-identity.json"); db.ledger.set(`memory:${m.id}`, m.updatedAt);
  const hp = `.tsumugi/history/${m.date.slice(0, 7)}.json`; const hist = JSON.parse(vault.get(hp)!); hist.days[m.date.slice(0, 10)].normalMemories[0].types = ["idea"]; vault.put(hp, JSON.stringify(hist));
  const { raw, report, shadow } = await dryRun(db, vault);
  assert.ok(raw.ops.some((op) => op.members.some((x) => x.id === m.id) && op.steps.history === "pending"), "starts as a repairable history-row difference (unit 3)");
  const post = report.postBootstrap; assert.ok(!("unavailable" in post));
  if (!("unavailable" in post)) assert.deepEqual([post.scanCompleted, post.issues, post.recoverableOps, post.held, post.vaultOnly, post.wouldBeClean], [true, 0, 0, 0, 0, true], "K: the post-bootstrap raw plan is fully clean");
  assert.equal(report.historyPrediction.wouldBecomeCorrect, 0); assert.equal(report.historyPrediction.expectedRawHeldAfterBootstrap, 0); assert.equal(report.projection.history.wouldUpdate, 1);
  const before = filesOf(vault); vault.put(".tsumugi/vault-identity.json", JSON.stringify({ vaultId: "dry-run-identity" })); before.set(".tsumugi/vault-identity.json", vault.get(".tsumugi/vault-identity.json")!);
  assert.equal((await projMod.reconcileMemoryOutboxEntry(env, await repairDb.putMemoryObjectWithOutbox(m, "memory", DRY_NOW))).status, "done");
  expectShadowEqualsReal(shadow, vault, before);
  const real = await applyMod.planRecoveryApply(makeEnv(db, vault)); assert.deepEqual([real.heldCount, real.ops.length], [0, 0], "the real raw Recovery plan is clean after the real projection");
});
test("DryRun K2: a leftover ledger gap shows up in the post-bootstrap plan as a recoverable op by pending step", async () => {
  const db = new FakeDb(), vault = new FakeVault(); const m = mem0(); db.memories.set(m.id, m); await repairDb.putMemoryObject(m);
  vault.put(".tsumugi/vault-identity.json", JSON.stringify({ vaultId: "dry-run-identity" }));
  const env = { root: vault.root(), now: () => DRY_NOW, vaultIdentity: { vaultId: "dry-run-identity" } } as unknown as import("./vaultProjection").ProjectionEnv;
  await projMod.reconcileMemoryOutboxEntry(env, await repairDb.putMemoryObjectWithOutbox(m, "memory", DRY_NOW)); vault.files.delete(".tsumugi/vault-identity.json");
  const hp = `.tsumugi/history/${m.date.slice(0, 7)}.json`; const hist = JSON.parse(vault.get(hp)!); hist.days[m.date.slice(0, 10)].normalMemories[0].types = ["idea"]; vault.put(hp, JSON.stringify(hist)); // no ledger entry
  const post = (await dryRun(db, vault)).report.postBootstrap;
  assert.ok(!("unavailable" in post)); if (!("unavailable" in post)) { assert.equal(post.wouldBeClean, false); assert.equal(post.recoverableOps, 1); assert.equal(post.recoverableOpsByPendingStep.ledger, 1); assert.equal(post.held, 0); }
});
test("Phase 1 enabled end-to-end (Android-like): identity established -> migration / reconcile / held pass: timestampOnly Conversation untouched, sourceType-less Memory converges, raw Recovery has no Memory anomaly", async () => {
  const adoption = require("./vaultIdentityAdoption") as typeof import("./vaultIdentityAdoption");
  assert.equal(adoption.PHASE1_ORIGIN_BOUND_ADOPTION_ENABLED, true);
  const db = new FakeDb(), vault = new FakeVault();
  const c = conversation(`p1c-${uid()}`, { startedAt: "2025-03-05T09:00:00.000Z", turns: [{ role: "user", content: "一", timestamp: "2025-03-05T09:00:00.000Z" }, { role: "ai", content: "二", timestamp: "2025-03-05T09:05:00.000Z" }] });
  db.conversations.set(c.id, c); await repairDb.putConversation(c); vault.put(convPath(c), mdWithoutTurnTimes(c));
  const m = mem0(); db.memories.set(m.id, m); await repairDb.putMemoryObject(m);
  // legacy-like Memory state (sourceType unset), wrong History row, a stale held outbox from the old comparison rule, ledger present
  vault.put(".tsumugi/vault-identity.json", JSON.stringify({ vaultId: "temp" }));
  const tempEnv = { root: vault.root(), now: () => DRY_NOW, vaultIdentity: { vaultId: "temp" } } as unknown as import("./vaultProjection").ProjectionEnv;
  assert.equal((await projMod.reconcileMemoryOutboxEntry(tempEnv, await repairDb.putMemoryObjectWithOutbox(m, "memory", DRY_NOW))).status, "done");
  vault.files.delete(".tsumugi/vault-identity.json"); db.ledger.set(`memory:${m.id}`, m.updatedAt);
  const hp = `.tsumugi/history/${m.date.slice(0, 7)}.json`; const hist = JSON.parse(vault.get(hp)!); hist.days[m.date.slice(0, 10)].normalMemories[0].types = ["idea"]; vault.put(hp, JSON.stringify(hist));
  const e0 = (await repairDb.getVaultOutboxEntry(`memory:${m.id}`))!; await repairDb.putMemoryProjectionOutcome({ ...e0, status: "held", heldReason: "memory-member-conflict" });
  const convBefore = vault.get(convPath(c)), convCanonical = JSON.stringify(await repairDb.getConversation(c.id));

  // startup: identity first (origin-bound, production default = Phase 1 enabled), then the existing bootstrap steps unchanged
  const ensured = await adoption.ensureVaultIdentityForCurrentWorld({ root: vault.root(), now: () => DRY_NOW, storageCapability: "origin-bound" });
  assert.equal(ensured.kind, "newly-paired");
  const identity = await repairDb.getVaultIdentityRecord();
  const env = { root: vault.root(), now: () => DRY_NOW, vaultIdentity: identity ?? null } as unknown as import("./vaultProjection").ProjectionEnv;
  await migrationMod.runProductionBootstrapMigration({ root: vault.root(), now: () => DRY_NOW });
  await projMod.reconcilePendingVaultOutbox(env); const held = await projMod.reevaluateHeldOutboxOnce(env, `p1-${uid()}`); await projMod.reconcileDoneVaultOutboxIntegrity(env); await projMod.reconcilePendingVaultOutbox(env);

  assert.equal(vault.get(convPath(c)), convBefore, "D: the timestampOnly Conversation Markdown is not overwritten");
  assert.equal(JSON.stringify(await repairDb.getConversation(c.id)), convCanonical, "D: canonical Conversation untouched");
  assert.equal(await repairDb.getVaultOutboxEntry(`conversation:${c.id}`), undefined, "D: migration holds it (no outbox, no Projection)");
  assert.ok(held && held.processed >= 1); assert.equal((await repairDb.getVaultOutboxEntry(`memory:${m.id}`))!.status, "done", "F: the stale held outbox was re-evaluated to done");
  const plan = await applyMod.planRecoveryApply(makeEnv(db, vault));
  assert.ok(!plan.held.some((h) => h.recordId === m.id) && !plan.ops.some((op) => op.members.some((x) => x.id === m.id)), "G/E: the Memory has no remaining Recovery anomaly (History corrected, no held, no op)");
});
test("DryRun D2 (keep last): once the rule version is recorded, a held outbox is no longer re-run and is reported as existing-held-outbox", async () => {
  const db = new FakeDb(), vault = new FakeVault(); const m = mem0(); db.memories.set(m.id, m); vault.put(dayPath(m), markdownMod.serializeMemoryDayFile([m]));
  const entry = await repairDb.putMemoryObjectWithOutbox(m, "memory", DRY_NOW); await repairDb.putMemoryProjectionOutcome({ ...entry, status: "held", heldReason: "x" });
  await repairDb.setProjectionHeldReevaluationMarker(projMod.PROJECTION_HELD_RULE_VERSION, DRY_NOW);
  const { report } = await dryRun(db, vault, heldHistory(m.id));
  assert.equal(report.heldReevaluation.alreadyDone, true); assert.equal(report.notReachedBreakdown.byReason["outbox:existing-held-outbox"], 1); assert.equal(report.notReachedBreakdown.byType.memory, 1);
});

test("a Memory saved normally (Outbox) with a time-of-day date is clean whether its History row holds the day-normalized (projection) or the time-of-day (bootstrap) date; another day still differs", async () => {
  const db = new FakeDb(), vault = new FakeVault();
  const m = memory(`mt-${uid()}`, { date: "2025-06-14T15:42:10.000Z", createdAt: "2025-06-14T15:42:10.000Z", updatedAt: "2025-06-14T15:42:10.000Z" });
  db.memories.set(m.id, m); await repairDb.putMemoryObject(m);
  vault.put(".tsumugi/vault-identity.json", JSON.stringify({ vaultId: "dry-run-identity" }));
  const env = { root: vault.root(), now: () => DRY_NOW, vaultIdentity: { vaultId: "dry-run-identity" } } as unknown as import("./vaultProjection").ProjectionEnv;
  assert.equal((await projMod.reconcileMemoryOutboxEntry(env, await repairDb.putMemoryObjectWithOutbox(m, "memory", DRY_NOW))).status, "done");
  vault.files.delete(".tsumugi/vault-identity.json");
  const hp = `.tsumugi/history/${m.date.slice(0, 7)}.json`;
  assert.equal(JSON.parse(vault.get(hp)!).days["2025-06-14"].normalMemories[0].date, "2025-06-14T00:00:00.000Z", "the projection writes the day-normalized date");
  const plan = await applyMod.planRecoveryApply(makeEnv(db, vault));
  assert.equal(plan.held.filter((h) => h.recordId === m.id).length, 0, "not held as history-row-differs");
  const all = await repairDb.readVaultSaveProgress();
  const progress = { outbox: all.outbox.filter((e) => e.id === `memory:${m.id}`), ledger: {} };   // the shared fake IndexedDB also holds other tests' entries
  assert.equal(progress.outbox[0]?.status, "done");
  assert.equal(consistency.classifyConsistency(plan, progress, progress).state, "clean");
  // the startup bootstrap / legacy writer stores the canonical, time-of-day date in the same row: also the same row
  const raw = JSON.parse(vault.get(hp)!); raw.days["2025-06-14"].normalMemories[0].date = m.date; vault.put(hp, JSON.stringify(raw));
  const rawPlan = await applyMod.planRecoveryApply(makeEnv(db, vault));
  assert.equal(rawPlan.held.filter((h) => h.recordId === m.id).length, 0, "a time-of-day date in the row is not a difference either");
  assert.equal(consistency.classifyConsistency(rawPlan, progress, progress).state, "clean");
  // another time on the same day is a real difference (History shows a row by its timestamp's JST date: 18:42Z is the next day)
  const moved = JSON.parse(vault.get(hp)!); moved.days["2025-06-14"].normalMemories[0].date = "2025-06-14T18:42:10.000Z"; vault.put(hp, JSON.stringify(moved));
  const movedPlan = await applyMod.planRecoveryApply(makeEnv(db, vault));
  assert.ok(movedPlan.ops.some((op) => op.members.some((x) => x.id === m.id) && op.steps.history === "pending"), "only the canonical timestamp or its day-normalized form is accepted as-is; another time is a repairable row difference");
  // a row with a different day is still a genuine difference
  const hist = JSON.parse(vault.get(hp)!); hist.days["2025-06-14"].normalMemories[0].date = "2025-06-13T00:00:00.000Z"; vault.put(hp, JSON.stringify(hist));
  const tampered = await applyMod.planRecoveryApply(makeEnv(db, vault));
  assert.ok(tampered.ops.some((op) => op.members.some((x) => x.id === m.id) && op.steps.history === "pending"), "a row with a different day is a repairable difference, not clean");
  assert.equal(consistency.classifyConsistency(tampered, progress, progress).state, "attention");
});

// ===========================================================================
// Issue #69 修正ラウンド6（Codex再レビュー [P1]、head 348badcc）：
// 通常保存がタイムアウトして残り処理（記録別fence保持）が残っている間に
// Recoveryを開始すると、Recoveryは通常保存のfenceを待たないため追い越し、
// 後に残り処理が着地するとMarkdown・Registryが旧版へ巻き戻る（台帳だけ新版）。
// 修正：Recoveryは計画（読み取り）を含む開始自体を、ラウンド4の共通ゲートで
// 拒否する。同型の穴として、Registry shard全体を書き換える狭域修復
// （executeNarrowMemoryRepair）も同じゲートで開始を拒否する。
// ===========================================================================

const journalModR6 = require("./vaultRecoveryJournal") as typeof import("./vaultRecoveryJournal");

function r6Deferred(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

async function r6WaitFor(cond: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return cond();
}

function r6ProjEnv(vault: FakeVault): import("./vaultProjection").ProjectionEnv {
  return {
    root: vault.root(),
    vaultIdentity: {
      id: "current",
      vaultId: "r6-vault",
      activeVaultEpoch: 0,
      registryGeneration: "g1",
      pairedAt: T,
      pendingCandidateVaultId: null,
      updatedAt: T,
    } as import("./vaultIdentity").VaultIdentityRecord,
  };
}

test("Issue69 Round6 RecoveryGate: 通常保存の残り処理がある間はRecoveryを開始せず、完了後は巻き戻しなく新版へ収束する", async () => {
  const db = new FakeDb();
  const vault = new FakeVault();
  await repairDb.clearMemoryData();
  assert.equal(await journalModR6.isRecoveryBlockingNormalWrites(), false, "前提：Recovery journalはブロックしていない");
  const v1 = conversation("r6-rec-gate");
  // Registry baselineだけを確立しておく（この記録自体はまだ保存先に無い）。
  // baselineが無いと、台帳・Registryの無い初回保存は「真に新規」と判定できず
  // 保留されるため。会話のcreatedAt（T）より前の時刻をbaselineにする。
  vault.put(".tsumugi/registry-meta.json", JSON.stringify({
    schemaVersion: 1,
    updatedAt: "2026-09-01T00:00:00.000Z",
    lastFullResyncAt: "2026-09-01T00:00:00.000Z",
    baselineEstablishedAt: "2026-09-01T00:00:00.000Z",
  }));
  vault.put(".tsumugi/vault-identity.json", JSON.stringify({ vaultId: "r6-vault", createdAt: T }));
  await repairDb.putConversationWithOutbox(v1);
  const path = `Conversations/${vaultMod.fileNameFor(v1.id, v1.startedAt)}`;
  db.conversations.set(v1.id, v1);
  // 初回保存をMarkdownのcloseで止め、タイムアウトさせる＝残り処理
  // （Codexの再現形：この時点ではファイルもRegistryもまだ着地していない）。
  const gate = r6Deferred();
  vault.gateNextClose(path, gate.promise);
  vaultMod.__setVaultWriteTimeoutMsForTests(50);
  const T2R = "2026-09-21T09:00:00.000Z";
  const v2 = conversation(v1.id, {
    updatedAt: T2R,
    turns: [
      { role: "user", content: "テスト発言", timestamp: T },
      { role: "user", content: "新しい発言", timestamp: T2R },
    ],
  });
  try {
    await assert.rejects(
      vaultMod.writeConversationMarkdown(vault.root(), v1),
      (error: unknown) => error instanceof vaultMod.VaultWriteTimeoutError,
      "通常保存はタイムアウトする"
    );
    assert.equal(vaultMod.hasDetachedVaultWriteInFlight(`conversation:${v1.id}`), true, "残り処理が登録されている");
    // canonicalを新版（v1への追記＝正当な後継）へ進める。
    await repairDb.putConversation(v2);
    db.conversations.set(v1.id, v2);
    // 残り処理がある間、Recoveryは計画自体を始めずに拒否する（journal不変・何も書かない）。
    // 修正が無ければ、この記録は痕跡なしの「local-only-safe」として新版（v2）で
    // 作成されてしまい（recovered=1）、後に残り処理（v1の初回保存）が着地すると
    // Markdown・Registryが旧版へ巻き戻る（Codexの再現）。
    const refused = await applyOnce(db, vault);
    assert.equal(refused.status, "unavailable");
    assert.equal(refused.reason, "detached-write-in-flight");
    assert.equal(refused.recovered, 0);
    assert.equal(db.journal, undefined, "journalは作られていない");
    assert.equal(vault.get(path), undefined, "計画・書き込みとも始まっていない");
    // 残り処理が終われば、Recoveryは通常どおり進められる。
    gate.release();
    assert.equal(
      await r6WaitFor(() => !vaultMod.hasDetachedVaultWriteInFlight(`conversation:${v1.id}`), 4000),
      true,
      "残り処理が終わる"
    );
  } finally {
    vaultMod.__setVaultWriteTimeoutMsForTests(null);
    gate.release();
  }
  // 残り処理は旧版（v1）を完全に着地させている。Recoveryはゲートを通過し、
  // 実ファイル（v1）とcanonical（v2）の競合を「保留」として扱う（競合を
  // 無言で上書きしないのがRecoveryの設計）。巻き戻しも上書きも起きない。
  assert.equal(vault.get(path), markdownMod.conversationToMarkdown(v1), "残り処理が旧版を着地させたまま");
  const proceeded = await applyOnce(db, vault);
  assert.equal(proceeded.status, "nothing-to-do", "ゲートは通過し、競合は保留として扱われる");
  assert.equal(proceeded.recovered, 0);
  assert.equal(vault.get(path), markdownMod.conversationToMarkdown(v1), "Recoveryは競合を無言で上書きしない");
  // 通常の収束経路（reconcile：正当な前任として更新）で最終状態は新版になる。
  await repairDb.putConversationWithOutbox(v2);
  await projMod.reconcilePendingVaultOutbox(r6ProjEnv(vault));
  assert.equal(vault.get(path), markdownMod.conversationToMarkdown(v2), "最終内容は新しい版（旧版へ巻き戻らない）");
  assert.equal((await repairDb.getVaultOutboxEntry(`conversation:${v1.id}`))!.status, "done", "Outbox entryも収束する（台帳はreconcileでは触らない設計）");
});

test("Issue69 Round6 NarrowGate: 通常保存の残り処理がある間は、狭域修復（Registry shardのスナップショット書き換え）も開始しない", async () => {
  const vault = new FakeVault();
  await repairDb.clearMemoryData();
  assert.equal(await journalModR6.isRecoveryBlockingNormalWrites(), false, "前提：Recovery journalはブロックしていない");
  const v1 = conversation("r6-narrow-gate");
  vault.put(".tsumugi/vault-identity.json", JSON.stringify({ vaultId: "r6-vault", createdAt: T }));
  const entry = await repairDb.putConversationWithOutbox(v1);
  assert.equal((await projMod.reconcileConversationOutboxEntry(r6ProjEnv(vault), entry)).status, "done");
  const path = `Conversations/${vaultMod.fileNameFor(v1.id, v1.startedAt)}`;
  const gate = r6Deferred();
  vault.gateNextClose(path, gate.promise);
  vaultMod.__setVaultWriteTimeoutMsForTests(50);
  try {
    await assert.rejects(
      vaultMod.writeConversationMarkdown(vault.root(), v1),
      (error: unknown) => error instanceof vaultMod.VaultWriteTimeoutError,
      "通常保存はタイムアウトする"
    );
    assert.equal(vaultMod.hasDetachedVaultWriteInFlight(`conversation:${v1.id}`), true, "残り処理が登録されている");
    // ゲートはenvの他の部分に触れる前に拒否するため、最小のenvでよい。
    const env = { apply: makeEnv(new FakeDb(), vault) } as unknown as import("./memoryNarrowRepair").NarrowRepairEnv;
    const held = await narrow.executeNarrowMemoryRepair(env, null);
    assert.equal(held.status, "held");
    assert.equal(held.failure?.code, "detached-write-in-flight");
    gate.release();
    assert.equal(
      await r6WaitFor(() => !vaultMod.hasDetachedVaultWriteInFlight(`conversation:${v1.id}`), 4000),
      true,
      "残り処理が終わる"
    );
    // 残り処理が終わればゲートは素通りする（次の段階の理由で止まる）。
    const after = await narrow.executeNarrowMemoryRepair(env, null);
    assert.equal(after.status, "held");
    assert.notEqual(after.failure?.code, "detached-write-in-flight");
  } finally {
    vaultMod.__setVaultWriteTimeoutMsForTests(null);
    gate.release();
  }
});

// F2 第1段階（2026-12-28）：history管理ファイルを削除した後の再構築範囲の実測。
// 「削除すれば直すで作り直せる」という案内が実態と合うかを合成データで固定する。

// day-fileの往復で落ちるフィールドがあるため、端末側の記録はparse結果に揃える
// （実運用でmemberHashの証明が成立する状態を再現する）。
function roundTrippedMemory(m: MemoryObject): MemoryObject {
  return markdownMod.parseMemoryDayFile(markdownMod.serializeMemoryDayFile([m]))[0];
}

test("F2: history月ファイルを削除した後、「直す」は端末にある記録の日だけを作り直す（複数memberの日・保存先だけの記録は戻らない）", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const day = (d: string) => `2026-09-${d}T09:00:00.000Z`;
  const cA = conversation("f2-c-a", { startedAt: day("20"), endedAt: day("20"), createdAt: day("20"), updatedAt: day("20") });
  const cB = conversation("f2-c-b", { startedAt: day("21"), endedAt: day("21"), createdAt: day("21"), updatedAt: day("21") });
  const rA = reflection("f2-r-a", { date: day("21"), createdAt: day("21"), updatedAt: day("21") });
  const mSingle = roundTrippedMemory(memory("f2-m-single", { date: day("22"), createdAt: day("22"), updatedAt: day("22") }));
  const mX = roundTrippedMemory(memory("f2-m-x", { date: day("23"), createdAt: day("23"), updatedAt: day("23") }));
  const mY = roundTrippedMemory(memory("f2-m-y", { date: day("23"), createdAt: day("23"), updatedAt: day("23"), summary: "別の要約" }));
  db.conversations.set(cA.id, cA); db.conversations.set(cB.id, cB);
  db.memories.set(rA.id, rA); db.memories.set(mSingle.id, mSingle);
  db.memories.set(mX.id, mX); db.memories.set(mY.id, mY);
  const first = await applyOnce(db, vault);
  assert.equal(first.status, "completed", JSON.stringify(first));
  const monthBefore = JSON.parse(vault.get(".tsumugi/history/2026-09.json")!);
  assert.deepEqual(Object.keys(monthBefore.days).sort(), ["2026-09-20", "2026-09-21", "2026-09-22", "2026-09-23"]);

  // 保存先にだけある記録（端末に無い）のMarkdownを置く
  const vaultOnly = conversation("f2-c-vault-only", { startedAt: day("24"), endedAt: day("24"), createdAt: day("24"), updatedAt: day("24") });
  vault.put(`Conversations/${vaultMod.fileNameFor(vaultOnly.id, vaultOnly.startedAt)}`, markdownMod.conversationToMarkdown(vaultOnly));

  // 要確認の削除出口と同じ後始末：月ファイルを消し、metaからその月の集計を外す
  vault.files.delete(".tsumugi/history/2026-09.json");
  const meta = JSON.parse(vault.get(".tsumugi/history-meta.json")!);
  delete meta.months["2026-09"];
  meta.totalMemories = 0; meta.totalConversations = 0;
  vault.put(".tsumugi/history-meta.json", JSON.stringify(meta, null, 2));

  const planBeforeSecond = await applyMod.planRecoveryApply(makeEnv(db, vault));
  const second = await applyOnce(db, vault);
  const monthAfter = JSON.parse(vault.get(".tsumugi/history/2026-09.json")!);
  assert.ok(monthAfter.days["2026-09-20"].conversations.some((x: { id: string }) => x.id === "f2-c-a"), "会話の日は作り直される");
  assert.ok(monthAfter.days["2026-09-21"].conversations.some((x: { id: string }) => x.id === "f2-c-b"));
  assert.ok(monthAfter.days["2026-09-21"].reflections.some((x: { id: string }) => x.id === "f2-r-a"), "振り返りの行も作り直される");
  assert.ok(monthAfter.days["2026-09-22"].normalMemories.some((x: { id: string }) => x.id === "f2-m-single"), "単一memberの記録の日は作り直される");
  assert.equal(monthAfter.days["2026-09-23"], undefined, "複数member day-fileの日は自動では作り直されない（保留）");
  assert.equal(monthAfter.days["2026-09-24"], undefined, "保存先にだけある記録の日は作り直されない");
  assert.ok(second.held >= 1, "作り直せない分は保留として表面化する");
  assert.deepEqual(
    planBeforeSecond.held.filter((h) => h.recordId.startsWith("f2-m-")).map((h) => [h.recordId, h.reason]).sort(),
    [["f2-m-x", "history-missing-for-multi-member-dayfile-out-of-scope-v1"], ["f2-m-y", "history-missing-for-multi-member-dayfile-out-of-scope-v1"]],
    "複数memberの日だけが対象外として保留される",
  );
  // 記録本体（Markdown）は削除・再構築のどちらでも失われていない
  assert.ok(vault.get(`Memories/${vaultMod.dayFileNameFor(day("23"))}`)!.includes("f2-m-x"));
});

test("F2: history-meta.jsonだけを削除した後は、月ファイルから集計を作り直せる", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("f2-meta-c");
  const mX = roundTrippedMemory(memory("f2-meta-x"));
  const mY = roundTrippedMemory(memory("f2-meta-y", { summary: "別の要約" }));
  db.conversations.set(c.id, c); db.memories.set(mX.id, mX); db.memories.set(mY.id, mY);
  const first = await applyOnce(db, vault);
  assert.equal(first.status, "completed", JSON.stringify(first));
  const metaBefore = JSON.parse(vault.get(".tsumugi/history-meta.json")!);
  vault.files.delete(".tsumugi/history-meta.json");
  const second = await applyOnce(db, vault);
  assert.equal(second.status, "completed", JSON.stringify(second));
  const metaAfter = JSON.parse(vault.get(".tsumugi/history-meta.json")!);
  assert.deepEqual(metaAfter.months, metaBefore.months, "月ファイルが残っていれば集計は完全に作り直される");
  assert.equal(metaAfter.totalMemories, metaBefore.totalMemories);
  assert.equal(metaAfter.totalConversations, metaBefore.totalConversations);
});

test("F2: index.jsonを削除した後は、端末にある記録の分だけ作り直される（保存先だけの記録の分は戻らない）", async () => {
  const db = new FakeDb(); const vault = new FakeVault();
  const c = conversation("f2-index-c");
  const mX = roundTrippedMemory(memory("f2-index-x"));
  const mY = roundTrippedMemory(memory("f2-index-y", { summary: "別の要約" }));
  db.conversations.set(c.id, c); db.memories.set(mX.id, mX); db.memories.set(mY.id, mY);
  const first = await applyOnce(db, vault);
  assert.equal(first.status, "completed", JSON.stringify(first));
  const indexBefore = JSON.parse(vault.get(".tsumugi/index.json")!);
  vault.put(".tsumugi/index.json", JSON.stringify({ ...indexBefore, "f2-index-vault-only": "Conversations/vault-only.md" }, null, 2));
  vault.files.delete(".tsumugi/index.json");
  const second = await applyOnce(db, vault);
  assert.equal(second.status, "completed", JSON.stringify(second));
  const indexAfter = JSON.parse(vault.get(".tsumugi/index.json")!);
  assert.deepEqual(indexAfter, indexBefore, "端末にある記録（複数memberの日を含む）の分は完全に作り直される");
  assert.equal(indexAfter["f2-index-vault-only"], undefined, "保存先だけの記録の分は戻らない");
});
