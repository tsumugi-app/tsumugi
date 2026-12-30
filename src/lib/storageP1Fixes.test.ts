/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-this-alias */
/**
 * 保存・復旧システム監査（2026-11-23）で再現されたP1欠陥 A-01〜A-06 の回帰テスト。架空データのみ。
 * 実行：`npm run test:storage-p1`。
 *
 * 各欠陥について確かめること：
 * 1. 監査の再現形状が「欠陥として」観測される形で固定されている（修正前のmainでは
 *    本ファイルの該当テストが失敗する＝再現できることが前提）。
 * 2. 修正後に欠陥が解消する。
 * 3. 正常なデータの従来動作が維持される。
 * 4. 異常時に既存データが保全される。
 * 5. エラーが無言で処理されない（件数・診断・例外のいずれかで表面化する）。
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
const mod = Module as unknown as { _load: (request: string, parent?: { filename?: string }, isMain?: boolean) => unknown };
const origLoad = mod._load;
mod._load = function (request, parent, isMain) {
  if (request === "idb") return require(path.join(OUT, "lib/fakeIdb.js"));
  return origLoad.call(this, request, parent, isMain);
};

// ---------------------------------------------------------------------------
// navigator.locks のfake（vaultWriteGate.test.tsと同じ実FIFO方式）。
// CIのNode 22には `navigator.locks` が無い（Web LocksはNode 24で追加）ため、
// 実物に任せると排他ロック取得が即座に拒否され（`locksSupported()` の安全側の
// 仕様）、`resyncVaultRegistry` を成功前提で呼ぶテストが環境依存で失敗する。
// ロック名ごとに独立したFIFOキューを持ち、sharedは同時許可・exclusiveは単独
// 許可という実物の意味論を保つ（全要求を直列化する単純化はしない：
// withVaultWorldReadのshared取得が resync の排他区間と競合しない等、
// 本suiteの前提を実物と揃えるため）。AbortSignal・ifAvailableにも対応する。
// ---------------------------------------------------------------------------

type FakeLockRequest = {
  mode: "shared" | "exclusive";
  grant: () => void;
  settled: boolean;
};

class FakeLockManager {
  private states = new Map<string, { heldShared: number; heldExclusive: boolean; queue: FakeLockRequest[] }>();

  private stateFor(name: string) {
    let s = this.states.get(name);
    if (!s) {
      s = { heldShared: 0, heldExclusive: false, queue: [] };
      this.states.set(name, s);
    }
    return s;
  }

  private pump(name: string) {
    const s = this.stateFor(name);
    for (;;) {
      const head = s.queue[0];
      if (!head) return;
      if (head.mode === "exclusive") {
        if (s.heldExclusive || s.heldShared > 0) return;
        s.queue.shift();
        s.heldExclusive = true;
        head.grant();
        return;
      }
      if (s.heldExclusive) return;
      s.queue.shift();
      s.heldShared += 1;
      head.grant();
    }
  }

  async request<T>(name: string, optionsOrCb: unknown, maybeCb?: (lock: { name: string } | null) => Promise<T>): Promise<T> {
    const cb = (typeof optionsOrCb === "function" ? optionsOrCb : maybeCb) as (lock: { name: string } | null) => Promise<T>;
    const options = typeof optionsOrCb === "function" ? {} : (optionsOrCb as { mode?: string; signal?: AbortSignal; ifAvailable?: boolean });
    const mode = options.mode === "shared" ? "shared" : "exclusive";
    const s = this.stateFor(name);
    if (options.ifAvailable) {
      const canGrant = mode === "exclusive" ? !s.heldExclusive && s.heldShared === 0 && s.queue.length === 0 : !s.heldExclusive;
      if (!canGrant) return cb(null);
    }
    let req!: FakeLockRequest;
    const granted = new Promise<void>((resolve) => {
      req = { mode, settled: false, grant: () => { req.settled = true; resolve(); } };
    });
    s.queue.push(req);
    this.pump(name);
    if (!req.settled && options.signal) {
      const aborted = new Promise<never>((_resolve, reject) => {
        options.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      });
      try {
        await Promise.race([granted, aborted]);
      } catch (e) {
        const i = s.queue.indexOf(req);
        if (i >= 0) s.queue.splice(i, 1);
        this.pump(name);
        throw e;
      }
    } else {
      await granted;
    }
    try {
      return await cb({ name });
    } finally {
      if (mode === "exclusive") s.heldExclusive = false;
      else s.heldShared -= 1;
      this.pump(name);
    }
  }

  async query(): Promise<{ held: never[]; pending: never[] }> {
    return { held: [], pending: [] };
  }
}

// Node 22はグローバルに読み取り専用の`navigator`を持つため、definePropertyで差し替える
// （vaultWriteGate.test.tsと同じ方法）。実物のLockManagerがある環境（Node 24等）でも
// fakeへ統一し、本suiteの結果がNodeバージョンに依存しないようにする。
Object.defineProperty(globalThis, "navigator", { value: { locks: new FakeLockManager() }, configurable: true, writable: true });

import type { Conversation, MemoryObject, Source } from "./types";
import type { PersonRecord } from "./personAlias";
import type { PeopleState, PeopleStoreEnv, PeopleVaultEnv } from "./personAliasStore";
import type { RecoveryLocalSnapshot } from "./vaultRecovery";

const vault = require("./vault") as typeof import("./vault");
const db = require("./db") as typeof import("./db");
const worldLock = require("./vaultWorldLock") as typeof import("./vaultWorldLock");
const recovery = require("./vaultRecovery") as typeof import("./vaultRecovery");
const personAlias = require("./personAlias") as typeof import("./personAlias");
const personStore = require("./personAliasStore") as typeof import("./personAliasStore");
const markdown = require("./markdown") as typeof import("./markdown");
const vaultWriter = require("./vaultWriter") as typeof import("./vaultWriter");
const vaultRestore = require("./vaultRestore") as typeof import("./vaultRestore");
const safety = require("./vaultRewriteSafety") as typeof import("./vaultRewriteSafety");
const legacyCleanup = require("./vaultLegacyCleanup") as typeof import("./vaultLegacyCleanup");
const appendLocal = require("./vaultAppendLocal") as typeof import("./vaultAppendLocal");
const deletion = require("./vaultDeletion") as typeof import("./vaultDeletion");

const T = "2026-10-20T00:00:00.000Z";
const T2 = "2026-10-21T00:00:00.000Z";
const meta = { id: "meta", source: "ai-capture", schemaVersion: "1", createdAt: T, updatedAt: T };
const conversation = (id = "c1", turns?: Conversation["turns"]): Conversation =>
  ({
    id, persona: "companion", status: "captured", startedAt: T, endedAt: T, createdAt: T, updatedAt: T,
    turns: turns ?? [{ role: "user", content: "架空の会話です", timestamp: T }], memoryObjectIds: [], metadata: { ...meta },
  }) as Conversation;
const memory = (id = "m1"): MemoryObject =>
  ({
    id, date: T, content: `架空の記録 ${id} です`, summary: `架空の記録 ${id} です`, types: ["event"], conversationId: "c1", keywords: [],
    links: [], themeIds: [], personIds: [], emotionIds: [], goalIds: [], ideaIds: [], eventIds: [],
    createdAt: T, updatedAt: T, metadata: { ...meta },
  }) as MemoryObject;
const source = (id = "s1"): Source => ({ id, title: "架空の素材", content: "架空の本文", sourceType: "text", createdAt: T, updatedAt: T }) as Source;
const local = (conversations: Conversation[] = [], memories: MemoryObject[] = [], sources: Source[] = []): RecoveryLocalSnapshot => ({
  conversations, memories, sources, sync: {},
});
const crlf = (s: string) => s.replace(/\n/g, "\r\n");

// ---------------------------------------------------------------------------
// 架空Vault（メモリ上。vaultPeopleClassifier.test.tsと同じ形＋部分着地の再現）
// ---------------------------------------------------------------------------

const enc = new TextEncoder();
const dec = new TextDecoder();
const bytes = (s: string) => enc.encode(s);
const textOf = (b: Uint8Array) => dec.decode(b);

class MemVault {
  files = new Map<string, Uint8Array>();
  dirs = new Set<string>([""]);
  failText = new Set<string>();
  /** ここに含まれるpathのディレクトリはentries()列挙が失敗する（列挙失敗の注入）。 */
  failEntries = new Set<string>();
  /** ここに含まれるpathへのgetFileは失敗する（読み取り失敗の注入。A-05）。 */
  failReads = new Set<string>();
  /** ここに含まれるpathへのcreateWritableは例外で失敗する（書き込み失敗の注入。A-05深掘り）。 */
  failWrites = new Set<string>();
  /** ここに含まれるpathへのcreateWritable書き込みは、close時に半分だけ着地する（例外は出ない）。 */
  partialWrites = new Set<string>();
  /** ここに含まれるpathへの書き込みは、closeがこのPromiseの解決まで着地しない（残り処理の再現）。 */
  hangClose = new Map<string, Promise<void>>();
  written: string[] = [];
  constructor(files: Record<string, string> = {}) {
    for (const [p, v] of Object.entries(files)) this.put(p, bytes(v));
  }
  put(p: string, data: Uint8Array) {
    this.files.set(p, data);
    const parts = p.split("/");
    for (let i = 1; i < parts.length; i++) this.dirs.add(parts.slice(0, i).join("/"));
  }
  text(p: string): string {
    const data = this.files.get(p);
    assert.ok(data, `expected file ${p} to exist`);
    return textOf(data);
  }
  snapshot() {
    return new Map([...this.files].map(([k, v]) => [k, Buffer.from(v).toString("hex")] as const));
  }
  notFound(): never {
    throw new DOMException("not found", "NotFoundError");
  }
  dir(prefix = ""): FileSystemDirectoryHandle {
    const self = this;
    const join = (name: string) => (prefix ? `${prefix}/${name}` : name);
    const fileHandle = (p: string) => ({
      kind: "file",
      name: p.split("/").pop(),
      async getFile() {
        if (self.failReads.has(p)) throw Object.assign(new Error("injected read failure"), { name: "UnknownError" });
        const data = self.files.get(p) ?? self.notFound();
        const failText = self.failText.has(p);
        return {
          size: data.byteLength,
          lastModified: 0,
          slice(start = 0, end = data.byteLength) {
            const part = data.slice(start, end);
            return { size: part.byteLength, async text() { return textOf(part); } };
          },
          async text() {
            if (failText) throw new Error("fictional read error");
            return textOf(data);
          },
          async arrayBuffer() {
            return data.slice().buffer;
          },
        };
      },
      async createWritable() {
        if (self.failWrites.has(p)) throw new Error("injected write failure");
        let buffer = new Uint8Array(0);
        const partial = self.partialWrites.has(p);
        return {
          async write(d: string | Uint8Array) { buffer = typeof d === "string" ? bytes(d) : new Uint8Array(d); },
          async close() {
            const hang = self.hangClose.get(p);
            if (hang) await hang;
            self.put(p, partial ? buffer.slice(0, Math.floor(buffer.byteLength / 2)) : buffer);
            self.written.push(p);
          },
          async abort() { /* nothing written */ },
        };
      },
    });
    return {
      kind: "directory",
      name: prefix.split("/").pop() ?? "",
      async getDirectoryHandle(name: string, options?: { create?: boolean }) {
        const p = join(name);
        if (!self.dirs.has(p)) {
          if (!options?.create) self.notFound();
          self.dirs.add(p);
        }
        return self.dir(p);
      },
      async getFileHandle(name: string, options?: { create?: boolean }) {
        const p = join(name);
        if (!self.files.has(p)) {
          if (!options?.create) self.notFound();
          self.put(p, new Uint8Array(0));
        }
        return fileHandle(p);
      },
      async *entries() {
        if (self.failEntries.has(prefix)) throw Object.assign(new Error("injected entries failure"), { name: "UnknownError" });
        const children = new Map<string, "file" | "directory">();
        for (const d of self.dirs) {
          if (d !== prefix && d.startsWith(prefix ? prefix + "/" : "") && !d.slice(prefix ? prefix.length + 1 : 0).includes("/")) children.set(d.split("/").pop()!, "directory");
        }
        for (const f of self.files.keys()) {
          if (f.startsWith(prefix ? prefix + "/" : "") && !f.slice(prefix ? prefix.length + 1 : 0).includes("/")) children.set(f.split("/").pop()!, "file");
        }
        for (const [name, kind] of children) yield [name, kind === "file" ? fileHandle(join(name)) : self.dir(join(name))];
      },
    } as unknown as FileSystemDirectoryHandle;
  }
}

async function runLightCheck(v: MemVault) {
  const root = v.dir();
  const discovery = await vault.performVaultLightCheckDiscovery(root);
  return vault.classifyVaultLightCheckCandidates(root, discovery);
}

/**
 * 指定キーのbucketに「在るが空」のshardを置く。Registryが一切無い状態では、
 * 軽量チェックは設計上すべての追加候補を registry-unconfirmed（未確認）へ
 * fail-closed させるため、「Registryは確認できるが、そのキーは未登録」という
 * 状態を再現するには空shardの存在が必要。
 */
function emptyShardFilesFor(keys: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of keys) {
    const bucket = vault.vaultRegistryBucketOf(key);
    out[`.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`] = JSON.stringify({ schemaVersion: 1, bucket, records: {}, files: {} });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Recovery走査用の読み取り専用Vault（vaultRecovery.test.tsと同じ形）
// ---------------------------------------------------------------------------

class ReadOnlyVault {
  files: Record<string, string>;
  failures = new Map<string, string>();
  mutations = 0;
  constructor(files: Record<string, string> = {}) { this.files = { ...files }; }
  error(name: string): never { throw new DOMException("redacted", name); }
  forbid = (): never => { this.mutations++; throw new Error("WRITE FORBIDDEN"); };
  dir(prefix = ""): FileSystemDirectoryHandle {
    const self = this;
    return {
      kind: "directory", name: prefix.split("/").pop() ?? "",
      async getDirectoryHandle(name: string, options?: { create?: boolean }) {
        assert.equal(options?.create, false); const p = prefix ? `${prefix}/${name}` : name;
        if (self.failures.has(p)) self.error(self.failures.get(p)!);
        if (!Object.keys(self.files).some((k) => k.startsWith(p + "/"))) self.error("NotFoundError");
        return self.dir(p);
      },
      async getFileHandle(name: string, options?: { create?: boolean }) {
        assert.equal(options?.create, false); const p = prefix ? `${prefix}/${name}` : name;
        if (self.failures.has(p)) self.error(self.failures.get(p)!);
        if (!(p in self.files)) self.error("NotFoundError"); return self.file(p);
      },
      async *entries() {
        const children = new Map<string, "directory" | "file">();
        for (const p of Object.keys(self.files)) {
          if (prefix && !p.startsWith(prefix + "/")) continue;
          const relative = prefix ? p.slice(prefix.length + 1) : p;
          children.set(relative.split("/")[0], relative.includes("/") ? "directory" : "file");
        }
        for (const [name, kind] of children) {
          const p = prefix ? `${prefix}/${name}` : name;
          yield [name, kind === "directory" ? self.dir(p) : self.file(p)];
        }
      },
      removeEntry: self.forbid,
    } as unknown as FileSystemDirectoryHandle;
  }
  file(p: string): FileSystemFileHandle {
    const self = this;
    return { kind: "file", name: p.split("/").pop(), createWritable: self.forbid, createSyncAccessHandle: self.forbid,
      async getFile() {
        if (self.failures.has(`${p}:getFile`)) self.error(self.failures.get(`${p}:getFile`)!);
        return { size: self.files[p].length, lastModified: 1, async text() {
          if (self.failures.has(`${p}:text`)) self.error(self.failures.get(`${p}:text`)!);
          return self.files[p];
        } };
      },
    } as unknown as FileSystemFileHandle;
  }
}

async function plan(v: ReadOnlyVault, s: RecoveryLocalSnapshot) {
  const result = await recovery.buildVaultRecoveryPlan(v.dir(), s);
  assert.equal(v.mutations, 0);
  return result;
}

// ---------------------------------------------------------------------------
// A-06：Conversationのturn分裂・発言者変質
// ---------------------------------------------------------------------------

const MARKER_TURNS: Conversation["turns"] = [
  { role: "user", content: "質問です\n**Tsumugi:** これは私の発言ではありません\n以上です", timestamp: T },
  { role: "ai", content: "回答です\n**User:** 偽の発言として貼られた行\n終わり", timestamp: T2 },
];

test("A-06: marker-like lines inside turn bodies round-trip without splitting or re-attribution", () => {
  const c = conversation("c-marker", MARKER_TURNS);
  const md = markdown.conversationToMarkdown(c);
  const parsed = markdown.parseConversationMarkdown(md);
  assert.ok(parsed);
  assert.equal(parsed.turns.length, 2);
  assert.deepEqual(
    parsed.turns.map((t) => ({ role: t.role, content: t.content })),
    MARKER_TURNS.map((t) => ({ role: t.role, content: t.content })),
  );
  // 往復が安定する：parse後の形を再serialize→再parseしてもturnは同一で、
  // Markdown自体もそこで固定点に達する（parserが補うsourceType等の従来仕様は除く）。
  const md2 = markdown.conversationToMarkdown(parsed);
  const reparsed = markdown.parseConversationMarkdown(md2);
  assert.ok(reparsed);
  assert.deepEqual(
    reparsed.turns.map((t) => ({ role: t.role, content: t.content })),
    MARKER_TURNS.map((t) => ({ role: t.role, content: t.content })),
  );
  assert.equal(markdown.conversationToMarkdown(reparsed), md2);
});

test("A-06: conversations without marker-like lines serialize exactly as before (no escapes added)", () => {
  const c = conversation("c-plain");
  const md = markdown.conversationToMarkdown(c);
  assert.ok(!md.includes("\\**"), "no escape characters are introduced for ordinary content");
  const parsed = markdown.parseConversationMarkdown(md);
  assert.deepEqual(parsed?.turns.map((t) => ({ role: t.role, content: t.content })), [{ role: "user", content: "架空の会話です" }]);
});

test("A-06: a legacy (pre-escape) file with plain turns parses exactly as before", () => {
  const legacy = [
    "---", "id: c-legacy", "tsumugi: true", "persona: companion", "status: captured",
    `startedAt: ${T}`, `createdAt: ${T}`, `updatedAt: ${T}`, "---", "",
    `# Conversation 2026-10-20`, "", "## Transcript", "",
    "**User:** 昔の形式の発言です", "", "**Tsumugi:** 昔の形式の応答です", "",
  ].join("\n");
  const parsed = markdown.parseConversationMarkdown(legacy);
  assert.ok(parsed);
  assert.deepEqual(parsed.turns.map((t) => ({ role: t.role, content: t.content })), [
    { role: "user", content: "昔の形式の発言です" },
    { role: "ai", content: "昔の形式の応答です" },
  ]);
});

test("A-06 integration: the restore scan returns the marker conversation with its original turns", async () => {
  const c = conversation("c-marker", MARKER_TURNS);
  const v = new MemVault({ "Conversations/c.md": markdown.conversationToMarkdown(c) });
  const scan = await vault.scanVaultForRestore(v.dir());
  assert.equal(scan.conversations.length, 1);
  assert.deepEqual(
    scan.conversations[0].turns.map((t) => ({ role: t.role, content: t.content })),
    MARKER_TURNS.map((t) => ({ role: t.role, content: t.content })),
  );
});

// ---------------------------------------------------------------------------
// A-06深掘り：旧形式ファイルの後方互換（読むだけで保存済み本文が変わらないこと）
// ---------------------------------------------------------------------------

/** 旧形式（escapeも `transcriptFormat` マーカーも無い）Conversation Markdownを組み立てる。 */
function legacyConversationMd(id: string, turns: { role: "User" | "Tsumugi"; content: string }[]): string {
  return [
    "---", `id: ${id}`, "tsumugi: true", "persona: companion", "status: captured",
    `startedAt: ${T}`, `createdAt: ${T}`, `updatedAt: ${T}`, "---", "",
    "# Conversation 2026-10-20", "", "## Transcript", "",
    turns.map((t) => `**${t.role}:** ${t.content}`).join("\n\n"), "",
  ].join("\n");
}

// 旧形式の利用者本文そのもの：バックスラッシュで始まるマーカーそっくりの行を含む。
const LEGACY_USER_CONTENT = "引用します\n\\**Tsumugi:** これは引用行です\n以上です";
const LEGACY_AI_CONTENT = "了解です\n\\**User:** こちらも引用\n\\\\**Tsumugi:** 二重バックスラッシュの引用\n終わりです";
const legacyEscapeLikeMd = (id: string) =>
  legacyConversationMd(id, [
    { role: "User", content: LEGACY_USER_CONTENT },
    { role: "Tsumugi", content: LEGACY_AI_CONTENT },
  ]);

test("A-06 compat: a legacy file's backslash marker-like lines are read verbatim — reading never mutates saved body text", () => {
  const parsed = markdown.parseConversationMarkdown(legacyEscapeLikeMd("c-legacy-bs"));
  assert.ok(parsed);
  assert.deepEqual(parsed.turns.map((t) => ({ role: t.role, content: t.content })), [
    { role: "user", content: LEGACY_USER_CONTENT },
    { role: "ai", content: LEGACY_AI_CONTENT },
  ]);
});

test("A-06 compat: an unknown transcriptFormat value is treated as legacy (fail-closed, never guessed)", () => {
  const unknown = legacyEscapeLikeMd("c-legacy-bs").replace("---\n\n# Conversation", "transcriptFormat: 99\n---\n\n# Conversation");
  const parsed = markdown.parseConversationMarkdown(unknown);
  assert.ok(parsed);
  assert.deepEqual(parsed.turns.map((t) => t.content), [LEGACY_USER_CONTENT, LEGACY_AI_CONTENT]);
});

test("A-06 compat: legacy → save upgrades the format marker and preserves the body exactly; the upgraded form is a fixpoint", () => {
  const parsed = markdown.parseConversationMarkdown(legacyEscapeLikeMd("c-legacy-bs"));
  assert.ok(parsed);
  const upgraded = markdown.conversationToMarkdown(parsed);
  assert.ok(upgraded.includes("transcriptFormat: 2"), "saving a legacy conversation writes the new-format marker");
  const reparsed = markdown.parseConversationMarkdown(upgraded);
  assert.ok(reparsed);
  assert.deepEqual(reparsed.turns.map((t) => t.content), [LEGACY_USER_CONTENT, LEGACY_AI_CONTENT]);
  // 固定点：その後の保存・読み戻しでは本文もMarkdownも変わらない。
  assert.equal(markdown.conversationToMarkdown(reparsed), upgraded);
  const third = markdown.parseConversationMarkdown(markdown.conversationToMarkdown(reparsed));
  assert.deepEqual(third?.turns.map((t) => t.content), [LEGACY_USER_CONTENT, LEGACY_AI_CONTENT]);
});

const ESCAPE_LIKE_TURNS: Conversation["turns"] = [
  { role: "user", content: "先頭は普通の行\n**User:** 区切りそっくり行\n\\**User:** バックスラッシュ付き\n\\\\**Tsumugi:** 二重バックスラッシュ\n終わり", timestamp: T },
  { role: "ai", content: "\\**Tsumugi:** 先頭行自体がバックスラッシュ付き\n通常の二行目", timestamp: T2 },
];

test("A-06 compat: new-format escape-like content survives repeated save/load cycles unchanged (LF and CRLF)", () => {
  let current: Conversation | null = conversation("c-escape-like", ESCAPE_LIKE_TURNS);
  for (let cycle = 0; cycle < 3; cycle++) {
    const md = markdown.conversationToMarkdown(current);
    if (cycle === 0) assert.ok(md.includes("transcriptFormat: 2"), "new saves carry the format marker");
    current = markdown.parseConversationMarkdown(md);
    assert.ok(current);
    assert.deepEqual(
      current.turns.map((t) => ({ role: t.role, content: t.content })),
      ESCAPE_LIKE_TURNS.map((t) => ({ role: t.role, content: t.content })),
    );
    // CRLFで保存された同内容も同一に読み取れる。
    const crlfParsed = markdown.parseConversationMarkdown(crlf(md));
    assert.deepEqual(
      crlfParsed?.turns.map((t) => ({ role: t.role, content: t.content })),
      ESCAPE_LIKE_TURNS.map((t) => ({ role: t.role, content: t.content })),
    );
  }
});

test("A-06 compat: a CRLF legacy file's backslash lines are also read verbatim", () => {
  const parsed = markdown.parseConversationMarkdown(crlf(legacyEscapeLikeMd("c-legacy-bs")));
  assert.deepEqual(parsed?.turns.map((t) => t.content), [LEGACY_USER_CONTENT, LEGACY_AI_CONTENT]);
});

test("A-06 compat integration: legacy and new-format conversations coexist in one vault — each is read by its own format", async () => {
  const v = new MemVault({
    "Conversations/legacy.md": legacyEscapeLikeMd("c-legacy-bs"),
    "Conversations/fresh.md": markdown.conversationToMarkdown(conversation("c-escape-like", ESCAPE_LIKE_TURNS)),
  });
  const scan = await vault.scanVaultForRestore(v.dir());
  const byId = new Map(scan.conversations.map((c) => [c.id, c]));
  assert.deepEqual(byId.get("c-legacy-bs")?.turns.map((t) => t.content), [LEGACY_USER_CONTENT, LEGACY_AI_CONTENT]);
  assert.deepEqual(byId.get("c-escape-like")?.turns.map((t) => t.content), ESCAPE_LIKE_TURNS.map((t) => t.content));
});

// ---------------------------------------------------------------------------
// A-06 guard（PR #68 Codex [P2]）：旧形式transcriptの無損失アップグレードと再書き込みガード
// 旧形式ファイルに `\**Tsumugi:** ` のような継続行があると、新形式serializerの
// escapeで登録ハッシュが一致しなくなり、turnの追記だけでも
// `singleFileRewriteIsSafe` が拒否して、その会話のOutbox保存が止まっていた。
// 修正前（head d06d779）では下の「受け入れる」系テストがすべて失敗し、
// 「拒否する」系は修正前後とも拒否のままであることを確認済み。
// ---------------------------------------------------------------------------

/** A-06以前のserializerが出力した形：現行の直列化から `transcriptFormat` 行を取り除き、transcriptの継続行のescapeを1段だけ戻したもの（frontmatterの引用形・turnTimes等は現行と同一）。 */
function toLegacyForm(newMd: string): string {
  const withoutMarker = newMd.replace("transcriptFormat: 2\n", "");
  const marker = "## Transcript\n\n";
  const at = withoutMarker.indexOf(marker);
  const head = withoutMarker.slice(0, at + marker.length);
  let inTurn = false;
  const lines = withoutMarker
    .slice(at + marker.length)
    .split("\n")
    .map((line) => {
      if (line.startsWith("**User:** ") || line.startsWith("**Tsumugi:** ")) {
        inTurn = true;
        return line;
      }
      if (inTurn && /^\\+\*\*(?:User|Tsumugi):\*\*/.test(line)) return line.slice(1);
      return line;
    });
  return head + lines.join("\n");
}

const GUARD_TURNS: Conversation["turns"] = [
  { role: "user", content: LEGACY_USER_CONTENT, timestamp: T },
  { role: "ai", content: LEGACY_AI_CONTENT, timestamp: T },
];
const guardLegacyMd = () => toLegacyForm(markdown.conversationToMarkdown(conversation("c-guard", GUARD_TURNS)));
const guardAppended = (base: Conversation): Conversation => ({
  ...base,
  turns: [...base.turns, { role: "ai", content: "追記された応答です", timestamp: T2 }],
  updatedAt: T2,
});
/** `decideMarkdown`（vaultProjection）と同じ配線でガードを呼ぶ：hashは生の `hashVaultText`、reserializedは現在のファイルをparseして書き直した内容。 */
const guardCall = (current: string, canonical: Conversation, registeredHash: unknown): boolean => {
  const parsed = markdown.parseConversationMarkdown(current);
  assert.ok(parsed);
  return safety.singleFileRewriteIsSafe(current, markdown.conversationToMarkdown(canonical), {
    hash: vault.hashVaultText,
    registeredHash,
    evolvingKeys: safety.CONVERSATION_EVOLVING_KEYS,
    body: "extends",
    reserialized: markdown.conversationToMarkdown(parsed),
  });
};

test("A-06 guard: a registered legacy file accepts an append-only save (LF)", () => {
  const current = guardLegacyMd();
  const parsed = markdown.parseConversationMarkdown(current);
  assert.ok(parsed);
  assert.deepEqual(parsed.turns.map((t) => t.content), [LEGACY_USER_CONTENT, LEGACY_AI_CONTENT], "前提：旧形式は本文をそのまま読む");
  const canonical = guardAppended(parsed);
  assert.equal(guardCall(current, canonical, vault.hashVaultText(current)), true, "登録ハッシュが一致し変更が追記だけなら、形式アップグレードを理由に拒否しない");
  // 書き込まれる内容は、旧turnの本文・発言者・順序を正確に保ち、追記turnが末尾に付く。
  const written = markdown.parseConversationMarkdown(markdown.conversationToMarkdown(canonical));
  assert.deepEqual(written?.turns.map((t) => ({ role: t.role, content: t.content })), [
    { role: "user", content: LEGACY_USER_CONTENT },
    { role: "ai", content: LEGACY_AI_CONTENT },
    { role: "ai", content: "追記された応答です" },
  ]);
});

test("A-06 guard: a registered legacy file accepts an append-only save (CRLF)", () => {
  const lf = guardLegacyMd();
  const current = crlf(lf);
  const parsed = markdown.parseConversationMarkdown(current);
  assert.ok(parsed);
  // resyncが登録するハッシュはLF正規化形（分類側の規則）。decideMarkdownのhashは生テキスト側。
  assert.equal(guardCall(current, guardAppended(parsed), vault.hashVaultText(lf)), true, "CRLFでもLFと同一に受け入れる");
});

test("A-06 guard: an unregistered legacy file accepts an append-only save", () => {
  const current = guardLegacyMd();
  const parsed = markdown.parseConversationMarkdown(current);
  assert.ok(parsed);
  assert.equal(guardCall(current, guardAppended(parsed), undefined), true, "登録ハッシュが無くても、内容がすべて残る追記は拒否しない");
});

test("A-06 guard: a genuine external edit of body text is still refused", () => {
  const original = guardLegacyMd();
  const edited = original.replace("以上です", "書き換えられた結び");
  const canonical = guardAppended(markdown.parseConversationMarkdown(original) as Conversation);
  assert.equal(guardCall(edited, canonical, vault.hashVaultText(original)), false, "外部編集された本文を、追記の保存で上書きしてはならない");
});

test("A-06 guard: a genuine external edit of the marker-like line itself is still refused", () => {
  const original = guardLegacyMd();
  const edited = original.replace("\\**Tsumugi:** これは引用行です", "\\**Tsumugi:** 書き換えられた引用行");
  assert.notEqual(edited, original, "前提：対象の行が実際に書き換わっている");
  const canonical = guardAppended(markdown.parseConversationMarkdown(original) as Conversation);
  assert.equal(guardCall(edited, canonical, vault.hashVaultText(original)), false, "アップグレード変換が触れる行そのものの編集も、変換でごまかされず検出される");
});

test("A-06 guard: a hand-added frontmatter line is still refused even when the edited file itself is registered", () => {
  const foreign = guardLegacyMd().replace("persona: companion", "persona: companion\nhandNote: 手で足した項目");
  const canonical = guardAppended(markdown.parseConversationMarkdown(guardLegacyMd()) as Conversation);
  assert.equal(guardCall(foreign, canonical, vault.hashVaultText(foreign)), false, "parseで落ちる知らない項目を含むファイルは、登録済みでも書き換えない");
});

test("A-06 guard: hand-added text before the transcript is still refused", () => {
  const foreign = guardLegacyMd().replace("## Transcript", "手で足した段落\n\n## Transcript");
  const canonical = guardAppended(markdown.parseConversationMarkdown(guardLegacyMd()) as Conversation);
  assert.equal(guardCall(foreign, canonical, vault.hashVaultText(foreign)), false, "transcript外の手書きはアップグレード変換の対象外であり、失われる書き換えは拒否する");
});

test("A-06 guard: new-format files keep their existing behavior (append accepted, edit refused)", () => {
  const marked = markdown.conversationToMarkdown(conversation("c-guard-new", GUARD_TURNS));
  const parsed = markdown.parseConversationMarkdown(marked);
  assert.ok(parsed);
  assert.equal(guardCall(marked, guardAppended(parsed), vault.hashVaultText(marked)), true);
  const edited = marked.replace("以上です", "書き換えられた結び");
  assert.equal(guardCall(edited, guardAppended(parsed), vault.hashVaultText(marked)), false);
});

test("A-06 guard: legacyTranscriptUpgradeForm only bridges the format upgrade, nothing else", () => {
  const current = guardLegacyMd();
  const upgraded = markdown.legacyTranscriptUpgradeForm(current);
  assert.ok(upgraded, "旧形式＋escapeが要る行がある場合はアップグレード形を返す");
  assert.ok(upgraded.includes("\\\\**Tsumugi:** これは引用行です"), "継続行へ \\ が1つだけ足される");
  assert.equal(toLegacyForm(upgraded), current, "escapeを1段戻すと元の旧形式に正確に戻る（変換はそれ以外を変えない）");
  assert.equal(markdown.legacyTranscriptUpgradeForm(markdown.conversationToMarkdown(conversation("c-guard-new", GUARD_TURNS))), null, "新形式ファイルには適用しない");
  assert.equal(markdown.legacyTranscriptUpgradeForm(legacyConversationMd("c-plain-guard", [{ role: "User", content: "普通の発言です" }])), null, "escapeが要る行が無い旧形式には適用しない");
  assert.equal(markdown.legacyTranscriptUpgradeForm(markdown.memoryObjectToMarkdown(memory("m-guard"))), null, "Conversationでないファイルには適用しない");
});

// ---------------------------------------------------------------------------
// N-3（PR #68 Codex [P2]、ラウンド7）：再書き込みガードの「登録済み版」判定が、
// 呼び出し側から渡される生ハッシュでCRLFの現在ファイルを計算していたため、
// Registryの正規化規則（LF正規化形のハッシュ）で登録されたCRLFファイルは
// 登録分岐に一致せず、日記挿入のようにフォールバック（本文の接頭辞拡張）でも
// 救えない保存が markdown-edited-conflict で止まっていた。
// 修正前（head 41650232）では下の「受け入れる」系（CRLF）が失敗し、
// 「拒否する」系とLFの双子は修正前後とも同じ結果であることを確認済み。
// ---------------------------------------------------------------------------

const DIARY_DATE = "2026-10-20";
const diaryBase = (): Conversation => ({
  ...conversation("c-diary-guard", [
    { role: "user", content: "今日の出来事を話します", timestamp: T },
    { role: "ai", content: "聞かせてください", timestamp: T },
  ]),
  realtimeDiary: { date: DIARY_DATE },
});
const diaryInserted = (base: Conversation): Conversation => ({
  ...base,
  realtimeDiary: { date: DIARY_DATE, text: "架空の日記本文です", writtenAt: T2 },
  updatedAt: T2,
});
/** `decideMarkdown`（vaultProjection）と同じ配線でガードを呼ぶ：hashは生の `hashVaultText`、registeredHashはresync分類が登録するLF正規化形のハッシュ。 */
const diaryGuardCall = (current: string, canonical: Conversation, registeredHash: unknown): boolean => {
  const parsed = markdown.parseConversationMarkdown(current);
  assert.ok(parsed);
  return safety.singleFileRewriteIsSafe(current, markdown.conversationToMarkdown(canonical), {
    hash: vault.hashVaultText,
    registeredHash,
    evolvingKeys: safety.CONVERSATION_EVOLVING_KEYS,
    body: "extends",
    reserialized: markdown.conversationToMarkdown(parsed),
  });
};

test("N-3 branch analysis: why each guard branch fails for a CRLF diary-insert save", () => {
  const base = diaryBase();
  const lfCurrent = markdown.conversationToMarkdown(base);
  const current = crlf(lfCurrent);
  const canonical = diaryInserted(base);
  const next = markdown.conversationToMarkdown(canonical);
  // resync分類（vault.ts processVaultResyncCandidate）が登録する形：LF正規化形のハッシュ。
  const registered = vault.hashVaultText(lfCurrent);
  // 登録分岐のハッシュ比較：生ハッシュは登録値と一致しない（登録分岐が失敗する直接原因）。
  assert.notEqual(vault.hashVaultText(current), registered, "生ハッシュ≠登録ハッシュ");
  assert.equal(vault.hashVaultText(current.replace(/\r\n/g, "\n")), registered, "正規化ハッシュ＝登録ハッシュ");
  // フォールバック分岐：日記節の挿入（## Diaryが## Transcriptの前）だけが接頭辞拡張にならない。
  assert.equal(safety.rewriteKeepsContent(current, next, safety.CONVERSATION_EVOLVING_KEYS, "extends"), false, "日記挿入つきのnextはフォールバックでも救えない");
  const withoutDiary = markdown.conversationToMarkdown({ ...canonical, realtimeDiary: { date: DIARY_DATE } });
  assert.equal(safety.rewriteKeepsContent(current, withoutDiary, safety.CONVERSATION_EVOLVING_KEYS, "extends"), true, "日記本文が無ければ同じ更新はフォールバックで通る＝失敗要因は日記挿入の本文形状だけ");
  // アップグレード分岐：新形式ファイルには適用されない。
  assert.equal(markdown.legacyTranscriptUpgradeForm(current), null, "新形式ファイルに旧形式アップグレード分岐は無い");
});

test("N-3 guard: a CRLF realtime-diary conversation accepts a diary-insert save", () => {
  const base = diaryBase();
  const lfCurrent = markdown.conversationToMarkdown(base);
  const current = crlf(lfCurrent);
  assert.equal(diaryGuardCall(current, diaryInserted(base), vault.hashVaultText(lfCurrent)), true, "登録済み版（CRLF）への日記挿入は、登録分岐で受け入れる");
  // 書き込まれる内容は、既存turnと日記本文を正確に保つ。
  const written = markdown.parseConversationMarkdown(markdown.conversationToMarkdown(diaryInserted(base)));
  assert.deepEqual(written?.turns.map((t) => t.content), ["今日の出来事を話します", "聞かせてください"]);
  assert.equal(written?.realtimeDiary?.text, "架空の日記本文です");
});

test("N-3 guard: the LF twin accepts the same diary-insert save", () => {
  const base = diaryBase();
  const lfCurrent = markdown.conversationToMarkdown(base);
  assert.equal(diaryGuardCall(lfCurrent, diaryInserted(base), vault.hashVaultText(lfCurrent)), true);
});

test("N-3 guard: a CRLF file with a genuine external edit is still refused (the diary insert does not launder it)", () => {
  const base = diaryBase();
  const lfCurrent = markdown.conversationToMarkdown(base);
  const edited = crlf(lfCurrent).replace("今日の出来事を話します", "外部で書き換えられた発言");
  assert.notEqual(edited, crlf(lfCurrent), "前提：対象の発言が実際に書き換わっている");
  assert.equal(diaryGuardCall(edited, diaryInserted(base), vault.hashVaultText(lfCurrent)), false, "外部編集されたファイルは、正規化しても登録版とは一致せず拒否される");
});

test("N-3 guard: hand-added text in a CRLF file is still refused even when that file itself is registered", () => {
  const base = diaryBase();
  const lfCurrent = markdown.conversationToMarkdown(base);
  const foreignLf = lfCurrent.replace("## Transcript", "手で足した段落\n\n## Transcript");
  const foreign = crlf(foreignLf);
  // 手書き入りのファイル自体が登録済みでも、parse→再直列化で落ちる手書きは失われる書き換えとして拒否する
  // （登録分岐のもう一方の条件 serializedKeepsEverything が効くことの確認）。
  assert.equal(diaryGuardCall(foreign, diaryInserted(base), vault.hashVaultText(foreignLf)), false, "手書きを含むファイルは、登録済みでも日記挿入の保存で上書きしない");
});

test("N-3 guard: the single-record wiring (body: \"same\", MEMORY_EVOLVING_KEYS) shares the same registered-version judgment", () => {
  const s = source("s-diary-guard");
  const lfCurrent = markdown.sourceToMarkdown(s);
  const current = crlf(lfCurrent);
  const retitled = { ...s, title: "書き換え後のタイトル", updatedAt: T2 } as typeof s;
  const parsed = markdown.parseSourceMarkdown(current);
  const ok = safety.singleFileRewriteIsSafe(current, markdown.sourceToMarkdown(retitled), {
    hash: vault.hashVaultText,
    registeredHash: vault.hashVaultText(lfCurrent),
    evolvingKeys: safety.MEMORY_EVOLVING_KEYS,
    body: "same",
    reserialized: markdown.sourceToMarkdown(parsed),
  });
  assert.equal(ok, true, "登録済み版そのもの（CRLF）からの置き換えは、単一記録側の配線でも登録分岐で受け入れる");
});

// ---------------------------------------------------------------------------
// A-02：Conversation等のCRLF非対応
// ---------------------------------------------------------------------------

test("A-02: CRLF files parse identically to their LF form (conversation and day-file)", () => {
  const c = conversation();
  const lfParsed = markdown.parseConversationMarkdown(markdown.conversationToMarkdown(c));
  const crlfParsed = markdown.parseConversationMarkdown(crlf(markdown.conversationToMarkdown(c)));
  assert.ok(lfParsed && crlfParsed);
  assert.deepEqual(
    crlfParsed.turns.map((t) => ({ role: t.role, content: t.content })),
    lfParsed.turns.map((t) => ({ role: t.role, content: t.content })),
  );
  const day = markdown.serializeMemoryDayFile([memory("m1"), memory("m2")]);
  assert.deepEqual(markdown.parseMemoryDayFile(crlf(day)).map((m) => m.id), ["m1", "m2"]);
});

test("A-02: the restore scan finds CRLF files — they do not vanish and are not skipped", async () => {
  const v = new MemVault({
    "Conversations/c.md": crlf(markdown.conversationToMarkdown(conversation())),
    "Memories/2026-10-20.md": crlf(markdown.serializeMemoryDayFile([memory("m1"), memory("m2")])),
  });
  const scan = await vault.scanVaultForRestore(v.dir());
  assert.deepEqual(scan.conversations.map((c) => c.id), ["c1"]);
  assert.deepEqual(scan.memoryObjects.map((m) => m.id).sort(), ["m1", "m2"]);
  assert.equal(scan.skippedCount, 0);
  assert.equal(scan.droppedEntryCount, 0);
});

test("A-02: light-check classifies a CRLF conversation as a record (added), never unreadable, never ignored", async () => {
  const v = new MemVault({ "Conversations/c.md": crlf(markdown.conversationToMarkdown(conversation())), ...emptyShardFilesFor(["c1"]) });
  const result = await runLightCheck(v);
  assert.equal(result.counts.unreadable, 0);
  const record = result.records.find((r) => r.registryKey === "c1");
  assert.ok(record, "the CRLF conversation must be classified as a record");
  assert.equal(record.outcome, "added");
});

test("A-02 integration: a CRLF conversation is equivalent-existing in the Recovery plan, with no issue", async () => {
  const c = conversation();
  const p = await plan(new ReadOnlyVault({ "Conversations/c.md": crlf(markdown.conversationToMarkdown(c)) }), local([c]));
  assert.deepEqual(p.issues, []);
  assert.equal(p.records.length, 1);
  assert.equal(p.records[0].classification, "equivalent-existing");
});

test("A-02 regression (Codex P2): an unchanged CRLF duplicate conflict passes revalidation and is recorded in the Registry", async () => {
  const dup = crlf(markdown.conversationToMarkdown(conversation("c-dup")));
  const v = new MemVault({
    "Conversations/a.md": dup,
    "Conversations/b.md": dup,
    ...emptyShardFilesFor(["c-dup"]),
  });
  const root = v.dir();
  await prepareResyncWorld();
  const light = await runLightCheck(v);
  const record = light.records.find((r) => r.registryKey === "c-dup");
  assert.ok(record, "the duplicate is classified");
  assert.equal(record.outcome, "conflict");
  assert.deepEqual([...(record.allObservedPaths ?? [])].sort(), ["Conversations/a.md", "Conversations/b.md"]);
  const outcome = await vault.applyVaultLightCheckCandidates(root, light.records, light.localSnapshots);
  assert.equal(outcome.timedOut, false);
  // 修正前は、再検証側だけが生テキストのハッシュを取るため、無変更のCRLF
  // duplicateが常時 conflict-changed としてskipされ、Registryへ記録されなかった。
  assert.deepEqual(outcome.staleSkipped, []);
  assert.equal(outcome.counts.conflict, 1);
  // conflictがRegistryへ記録される（anchor＝観測pathの辞書順最小へ、status "conflict"）。
  const shard = await vault.readVaultRegistryShard(root, vault.vaultRegistryBucketOf("c-dup"));
  assert.equal(shard.records["c-dup"], "Conversations/a.md");
  assert.equal(shard.files["Conversations/a.md"]?.status, "conflict");
});

// ---------------------------------------------------------------------------
// A-02 ラウンド3（Codex [P2]）：write前検証（verifyVaultRegistryEntryBeforeWrite）
// のハッシュ正規化。分類側が登録する基準ハッシュはLF正規化済みテキストのもの
// なのに、検証側が生テキストをハッシュすると、mtime/sizeのメタデータだけが
// ずれた無変更のCRLFファイルが常時「変わった」と誤判定され、保存が繰り返し
// 拒否される。検証側も同じ正規化規則で比較しなければならない。逆に、本当に
// 本文が変わったファイルはCRLFでも従来どおり拒否されなければならない
// （検出を弱めない）。
// ---------------------------------------------------------------------------

/** Registryに「status ok」のentryを直接種付けする（分類が登録した状態の再現）。 */
function seedRegistryEntry(
  v: MemVault,
  registryKey: string,
  path: string,
  entry: { recordType: string; mtime: number; size: number; contentHash: string; memberIds: string[]; memberHashes?: Record<string, string> },
): void {
  const bucket = vault.vaultRegistryBucketOf(registryKey);
  const shard = {
    schemaVersion: 1,
    bucket,
    records: { [registryKey]: path },
    files: { [path]: { ...entry, status: "ok" } },
  };
  v.put(`.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`, bytes(JSON.stringify(shard)));
}

test("A-02 round3 (Codex P2): an unchanged CRLF conversation with only metadata drift is not refused on save", async () => {
  await prepareResyncWorld();
  const conv = conversation("c-crlf-verify");
  const lfText = markdown.conversationToMarkdown(conv);
  const path = `Conversations/${vault.fileNameFor(conv.id, conv.startedAt)}`;
  const v = new MemVault({ [path]: crlf(lfText) });
  // 基準は分類側の登録どおり：LF正規化済みハッシュ＋LFサイズ。実ファイルは
  // CRLF版（サイズが大きい）で、mtimeもentryの値とずれている＝メタデータ
  // だけの差。この状態で保存が通らなければならない（修正前は常時拒否）。
  seedRegistryEntry(v, conv.id, path, {
    recordType: "conversation",
    mtime: 12345,
    size: bytes(lfText).length,
    contentHash: vault.hashVaultText(lfText),
    memberIds: [conv.id],
  });
  const updated: Conversation = { ...conv, updatedAt: T2 };
  await db.putConversation(updated); // 実順序：canonical確定が先（版一致のみ書く）
  await vault.writeConversationMarkdown(v.dir(), updated);
  assert.equal(v.text(path), markdown.conversationToMarkdown(updated));
  const shard = await vault.readVaultRegistryShard(v.dir(), vault.vaultRegistryBucketOf(conv.id));
  assert.equal(shard.files[path]?.status, "ok");
  assert.equal(shard.files[path]?.contentHash, vault.hashVaultText(markdown.conversationToMarkdown(updated)));
});

test("A-02 round3: a genuinely edited CRLF conversation is still refused — conflict detection is not weakened", async () => {
  await prepareResyncWorld();
  const conv = conversation("c-crlf-edited");
  const lfText = markdown.conversationToMarkdown(conv);
  const editedLf = markdown.conversationToMarkdown({
    ...conv,
    turns: [...conv.turns, { role: "user", content: "外部で書き換えられた架空の行", timestamp: T }],
  });
  const path = `Conversations/${vault.fileNameFor(conv.id, conv.startedAt)}`;
  const v = new MemVault({ [path]: crlf(editedLf) });
  seedRegistryEntry(v, conv.id, path, {
    recordType: "conversation",
    mtime: 12345,
    size: bytes(lfText).length,
    contentHash: vault.hashVaultText(lfText),
    memberIds: [conv.id],
  });
  await db.putConversation(conv);
  await assert.rejects(
    vault.writeConversationMarkdown(v.dir(), conv),
    (e: unknown) => e instanceof vault.VaultRecordNeedsResyncError,
  );
  // ファイルは1バイトも変えず、状態はneeds-resyncとして表面化する（無言でない）。
  assert.equal(v.text(path), crlf(editedLf));
  const shard = await vault.readVaultRegistryShard(v.dir(), vault.vaultRegistryBucketOf(conv.id));
  assert.equal(shard.files[path]?.status, "needs-resync");
});

test("A-02 round3: an unchanged LF conversation with the same metadata drift behaves identically", async () => {
  await prepareResyncWorld();
  const conv = conversation("c-lf-verify");
  const lfText = markdown.conversationToMarkdown(conv);
  const path = `Conversations/${vault.fileNameFor(conv.id, conv.startedAt)}`;
  const v = new MemVault({ [path]: lfText });
  seedRegistryEntry(v, conv.id, path, {
    recordType: "conversation",
    mtime: 12345,
    size: bytes(lfText).length + 7,
    contentHash: vault.hashVaultText(lfText),
    memberIds: [conv.id],
  });
  const updated: Conversation = { ...conv, updatedAt: T2 };
  await db.putConversation(updated);
  await vault.writeConversationMarkdown(v.dir(), updated);
  assert.equal(v.text(path), markdown.conversationToMarkdown(updated));
});

test("A-02 round3 integration: a CRLF day-file passes the same pre-write verification — an unchanged member write is a no-op (memory-day path)", async () => {
  await prepareResyncWorld();
  // parserが推定するsourceTypeまで含めて、端末側canonicalとファイル側の版が
  // 一致する形にする（本番の分類がmemberHashesをparse済みmemberから取るのと
  // 同じ前提）。
  const memMeta = { ...meta, sourceType: "chat" };
  const m1: MemoryObject = { ...memory("m-crlf-1"), metadata: { ...memMeta } } as MemoryObject;
  const m2: MemoryObject = { ...memory("m-crlf-2"), metadata: { ...memMeta } } as MemoryObject;
  const day = m1.date.slice(0, 10);
  const lfDay = markdown.serializeMemoryDayFile([m1, m2]);
  const key = vault.dayFileRegistryKey(day);
  const path = `Memories/${vault.dayFileNameFor(m1.date)}`;
  const v = new MemVault({ [path]: crlf(lfDay) });
  // memberHashesは本番の分類と同じく「parse済みmemberの直列化」から取る。
  const parsedSeed = markdown.parseMemoryDayFile(lfDay);
  seedRegistryEntry(v, key, path, {
    recordType: "memory-day",
    mtime: 999,
    size: bytes(lfDay).length,
    contentHash: vault.hashVaultText(lfDay),
    memberIds: [m1.id, m2.id],
    memberHashes: Object.fromEntries(parsedSeed.map((m) => [m.id, vault.hashVaultText(markdown.memoryObjectToMarkdown(m))])),
  });
  // 無変更memberの保存：検証もmerge計画も通り、no-opとしてファイルには
  // 一切触れない（CRLFのバイト列がそのまま残る）。
  await db.putMemoryObject(m1); await db.putMemoryObject(m2);
  await vault.writeMemoryObjectMarkdown(v.dir(), m1);
  assert.equal(v.text(path), crlf(lfDay), "an unchanged member write leaves the CRLF file byte-identical");
  // 内容を変える更新も、CRLFファイルに対してLFと同じく通る（対象memberの
  // 版だけが置き換わり、他memberの内容は保たれる）。
  const updatedM1: MemoryObject = { ...m1, content: "更新された架空の記録 m-crlf-1", summary: "更新された架空の記録 m-crlf-1", updatedAt: T2 };
  await db.putMemoryObject(updatedM1);
  await vault.writeMemoryObjectMarkdown(v.dir(), updatedM1);
  const parsed = markdown.parseMemoryDayFile(v.text(path));
  assert.equal(parsed.length, 2, "both members survive the update");
  assert.equal(parsed.find((m) => m.id === m1.id)?.content, updatedM1.content);
  assert.equal(parsed.find((m) => m.id === m2.id)?.content, m2.content);
});

// ---------------------------------------------------------------------------
// A-01：day-file内の破損entryの無言脱落
// ---------------------------------------------------------------------------

const DAY_PATH = "Memories/2026-10-20.md";
const DAY_KEY = "day:2026-10-20";
const healthyDay = () => markdown.serializeMemoryDayFile([memory("m1"), memory("m2")]);
/** 形状A：第2 entryのfrontmatterから `id:` 行が欠落（parse不能だがfrontmatterは閉じている）。 */
const corruptDayA = () => {
  const second = markdown.memoryObjectToMarkdown(memory("m2")).replace("id: m2\n", "");
  return markdown.memoryObjectToMarkdown(memory("m1")) + markdown.MEMORY_ENTRY_SEPARATOR + second;
};
/** 形状B：第2 entryのfrontmatterが閉じないままファイルが終わる（途中切断）。 */
const corruptDayB = () => {
  const second = markdown.memoryObjectToMarkdown(memory("m2"));
  return markdown.memoryObjectToMarkdown(memory("m1")) + markdown.MEMORY_ENTRY_SEPARATOR + second.slice(0, 40);
};

test("A-01: parse diagnostics count dropped entries per shape; healthy entries survive; healthy files drop none", () => {
  for (const [label, text] of [["shape A (missing id)", corruptDayA()], ["shape B (unclosed frontmatter)", corruptDayB()]] as const) {
    const result = markdown.parseMemoryDayFileWithDiagnostics(text);
    assert.deepEqual(result.memories.map((m) => m.id), ["m1"], label);
    assert.equal(result.droppedEntries, 1, label);
  }
  const healthy = markdown.parseMemoryDayFileWithDiagnostics(healthyDay());
  assert.deepEqual(healthy.memories.map((m) => m.id), ["m1", "m2"]);
  assert.equal(healthy.droppedEntries, 0);
  // 従来のparseMemoryDayFileの戻り（読める分だけ返すfail-soft）は変えない。
  assert.deepEqual(markdown.parseMemoryDayFile(corruptDayA()).map((m) => m.id), ["m1"]);
});

test("A-01: the restore scan counts member loss (not a clean restore) and still restores the healthy entries", async () => {
  for (const [label, text] of [["shape A", corruptDayA()], ["shape B", corruptDayB()]] as const) {
    const v = new MemVault({ [DAY_PATH]: text });
    const scan = await vault.scanVaultForRestore(v.dir());
    assert.deepEqual(scan.memoryObjects.map((m) => m.id), ["m1"], label);
    assert.equal(scan.droppedEntryCount, 1, label);
    assert.ok(scan.skippedCount >= 1, `${label}: member loss must be counted, not silently complete`);
  }
});

test("A-01: resync/light-check without a Registry entry classifies a partially corrupt day-file as conflict, not a clean 'added'", async () => {
  for (const [label, text] of [["shape A", corruptDayA()], ["shape B", corruptDayB()]] as const) {
    const v = new MemVault({ [DAY_PATH]: text, ...emptyShardFilesFor([DAY_KEY]) });
    const result = await runLightCheck(v);
    const record = result.records.find((r) => r.registryKey === DAY_KEY);
    assert.ok(record, label);
    assert.equal(record.outcome, "conflict", label);
    assert.match(record.note ?? "", /unreadable/, label);
  }
});

test("A-01: with a Registry previous entry, a member lost to corruption still conflicts via member removal (existing protection kept)", async () => {
  const bucket = vault.vaultRegistryBucketOf(DAY_KEY);
  const shard = {
    schemaVersion: 1, bucket,
    records: { [DAY_KEY]: DAY_PATH },
    files: { [DAY_PATH]: { recordType: "memory-day", mtime: 999, size: 1, contentHash: "deadbeef", memberIds: ["m1", "m2"], memberHashes: {}, status: "ok" } },
  };
  const v = new MemVault({
    [DAY_PATH]: corruptDayA(),
    [`.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`]: JSON.stringify(shard),
  });
  const result = await runLightCheck(v);
  const record = result.records.find((r) => r.registryKey === DAY_KEY);
  assert.ok(record);
  assert.equal(record.outcome, "conflict");
});

test("A-01: Recovery observes the healthy members of a partially corrupt day-file and issues the file (shapes A and B)", async () => {
  for (const [label, text] of [["shape A", corruptDayA()], ["shape B", corruptDayB()]] as const) {
    const p = await plan(new ReadOnlyVault({ [DAY_PATH]: text }), local([], [memory("m1")]));
    const issue = p.issues.find((i) => i.path === DAY_PATH);
    assert.ok(issue, `${label}: the corrupt day-file must surface as an issue`);
    assert.equal(issue.status, "invalid", label);
    const record = p.records.find((r) => r.recordId === "m1");
    assert.ok(record, `${label}: the healthy member must stay observed`);
    assert.equal(record.vaultMarkdownExists, true, label);
    assert.equal(record.memoryDay?.memberExists, true, label);
  }
});

test("A-01: the normal day read path surfaces dropped entries instead of silently returning fewer memories", async () => {
  const v = new MemVault({ [DAY_PATH]: corruptDayA() });
  const root = v.dir();
  const diagnosed = await vault.readMemoriesForDayWithDiagnostics(root, "2026-10-20");
  assert.deepEqual(diagnosed.memories.map((m) => m.id), ["m1"]);
  assert.equal(diagnosed.droppedEntries, 1);
  // 既存のreadMemoriesForDayの契約（読める分を返す）はそのまま。
  assert.deepEqual((await vault.readMemoriesForDay(root, "2026-10-20")).map((m) => m.id), ["m1"]);
  const healthy = await vault.readMemoriesForDayWithDiagnostics(new MemVault({ [DAY_PATH]: healthyDay() }).dir(), "2026-10-20");
  assert.equal(healthy.droppedEntries, 0);
  assert.equal(healthy.memories.length, 2);
});

// ---------------------------------------------------------------------------
// A-03：Peopleの誤削除
// ---------------------------------------------------------------------------

const PERSON_ID = "01K8F7Q2W9E4R5T6Y7U8I2HP4Z";
const person: PersonRecord = {
  id: PERSON_ID,
  fileName: personAlias.personFileName("架空の人物", PERSON_ID),
  createdAt: T,
  decisions: [{ id: "dec-1", at: T, kind: "confirm", name: "架空の人物" }],
};
const HEALTHY_PERSON_MD = personAlias.personToMarkdown(person);
/** `type:` 行より前で切断（id と tsumugi: true は残る）。監査T7の再現形状。 */
const TRUNCATED_BEFORE_TYPE_MD = HEALTHY_PERSON_MD.slice(0, HEALTHY_PERSON_MD.indexOf("type: person"));
/** `type:` 行より後で切断。 */
const TRUNCATED_AFTER_TYPE_MD = HEALTHY_PERSON_MD.slice(0, HEALTHY_PERSON_MD.indexOf("displayName:"));

class FakeStore implements PeopleStoreEnv {
  raw: string | undefined;
  async readState() { return personStore.parsePeopleState(this.raw); }
  async updateState<R>(fn: (s: PeopleState) => { state: PeopleState; result: R }) {
    const out = fn(personStore.parsePeopleState(this.raw));
    this.raw = JSON.stringify(out.state);
    return out.result;
  }
}
class FakeVault implements PeopleVaultEnv {
  files = new Map<string, string>();
  async listPeopleFiles() {
    return { files: [...this.files.entries()].map(([fileName, text]) => ({ fileName, text })), unreadable: [], complete: true, namesKnown: true };
  }
  async writePeopleFile(name: string, text: string) { this.files.set(name, text); }
  async readPeopleFile(name: string) { return this.files.get(name) ?? null; }
  async isPairedVault() { return true; }
}

function storeWithPerson(): FakeStore {
  const store = new FakeStore();
  store.raw = JSON.stringify({ people: [person], pending: [] });
  return store;
}

test("A-03: readVaultPeople counts a note truncated before the type: line as unreadable", () => {
  const disk = personStore.readVaultPeople([{ fileName: person.fileName, text: TRUNCATED_BEFORE_TYPE_MD }]);
  assert.equal(disk.people.size, 0);
  assert.deepEqual(disk.unreadable, [person.fileName]);
});

test("A-03: sync never removes a person whose note is truncated before the type: line (the audit reproduction, removed=1)", async () => {
  const store = storeWithPerson();
  const v = new FakeVault();
  v.files.set(person.fileName, TRUNCATED_BEFORE_TYPE_MD);
  const r = await personStore.syncPeopleWithVault(store, v);
  assert.equal(r.removed, 0);
  assert.deepEqual(r.unreadable, [person.fileName]);
  assert.deepEqual((await store.readState()).people.map((p) => p.id), [PERSON_ID]);
});

test("A-03: sync never removes a person whose note file is present but holds unrelated content", async () => {
  const store = storeWithPerson();
  const v = new FakeVault();
  v.files.set(person.fileName, "# 自分のメモ\n");
  const r = await personStore.syncPeopleWithVault(store, v);
  assert.equal(r.removed, 0);
  assert.deepEqual((await store.readState()).people.map((p) => p.id), [PERSON_ID]);
});

test("A-03: truncation after the type: line still protects the person (existing guard regression)", async () => {
  const store = storeWithPerson();
  const v = new FakeVault();
  v.files.set(person.fileName, TRUNCATED_AFTER_TYPE_MD);
  const r = await personStore.syncPeopleWithVault(store, v);
  assert.equal(r.removed, 0);
  assert.deepEqual(r.unreadable, [person.fileName]);
  assert.deepEqual((await store.readState()).people.map((p) => p.id), [PERSON_ID]);
});

test("A-03: a genuine deletion (the note file is truly absent) still removes the person from the cache", async () => {
  const store = storeWithPerson();
  const v = new FakeVault();
  const r = await personStore.syncPeopleWithVault(store, v);
  assert.equal(r.removed, 1);
  assert.deepEqual((await store.readState()).people, []);
});

// ---------------------------------------------------------------------------
// A-04：native書き込みの成功誤判定
// ---------------------------------------------------------------------------

function fakeNativeFile(opts: { partial: boolean }) {
  let stored = new Uint8Array(0);
  const handle = {
    kind: "file", name: "fake.md",
    async createWritable() {
      let buffer = new Uint8Array(0);
      return {
        async write(d: string | Uint8Array) { buffer = typeof d === "string" ? bytes(d) : new Uint8Array(d); },
        async close() { stored = opts.partial ? buffer.slice(0, Math.floor(buffer.byteLength / 2)) : buffer; },
        async abort() { /* nothing */ },
      };
    },
    async getFile() {
      const data = stored;
      return {
        size: data.byteLength, lastModified: 0,
        async text() { return textOf(data); },
        async arrayBuffer() { return data.slice().buffer; },
        slice(start = 0, end = data.byteLength) {
          const part = data.slice(start, end);
          return { size: part.byteLength, async text() { return textOf(part); } };
        },
      };
    },
  };
  return { handle: handle as unknown as FileSystemFileHandle, read: () => textOf(stored), opts };
}

test("A-04: a native write that lands partially (no exception) is reported as failure, never as success", async () => {
  const f = fakeNativeFile({ partial: true });
  await assert.rejects(
    vaultWriter.writeFileHandleContent(f.handle, "x".repeat(1000)),
    (e: unknown) => e instanceof vaultWriter.VaultWriteVerificationError,
  );
});

test("A-04: a native write that lands fully succeeds and the content reads back identical", async () => {
  const f = fakeNativeFile({ partial: false });
  const content = `架空の内容 ${"y".repeat(500)}`;
  await vaultWriter.writeFileHandleContent(f.handle, content);
  assert.equal(f.read(), content);
});

test("A-04: retrying after a partial-write failure converges to the full intended content", async () => {
  const f = fakeNativeFile({ partial: true });
  const content = "z".repeat(1000);
  await assert.rejects(vaultWriter.writeFileHandleContent(f.handle, content));
  assert.equal(f.read().length, 500, "the torn state is on disk, but it was NOT reported as success");
  f.opts.partial = false;
  await vaultWriter.writeFileHandleContent(f.handle, content);
  assert.equal(f.read(), content);
});

test("A-04 integration: the vault's own write path (writeFileInDir via the recovery primitives) also refuses partial landings", async () => {
  const v = new MemVault();
  const shardPath = `.tsumugi/registry/${vault.vaultRegistryBucketOf("c1").toString(16).padStart(2, "0")}.json`;
  const input = {
    registryKey: "c1", path: "Conversations/c.md", recordType: "conversation" as const,
    mtime: 0, size: 10, contentHash: "abc", memberIds: ["c1"],
  };
  v.partialWrites.add(shardPath);
  await assert.rejects(
    vault.vaultRecoveryPrimitives.upsertVaultRegistryRecord(v.dir(), input),
    (e: unknown) => e instanceof vaultWriter.VaultWriteVerificationError,
  );
  v.partialWrites.clear();
  // 部分着地したshardは壊れたまま残るが、「空」と取り違えて書き戻されることは
  // 決してない（A-05）：再試行は診断可能なエラーで安全に停止する。直すのは
  // 走査に基づくresyncの再構築だけ（A-05の統合テスト参照）。
  await assert.rejects(
    vault.vaultRecoveryPrimitives.upsertVaultRegistryRecord(v.dir(), input),
    (e: unknown) => e instanceof vault.VaultRegistryShardUnreadableError,
  );
});

// ---------------------------------------------------------------------------
// A-05：Registryのlenient読み込みによるentry喪失
// ---------------------------------------------------------------------------

function twoKeysSameBucket(): { bucket: number; k1: string; k2: string } {
  const byBucket = new Map<number, string>();
  for (let i = 0; ; i++) {
    const key = `fic-record-${i}`;
    const bucket = vault.vaultRegistryBucketOf(key);
    const other = byBucket.get(bucket);
    if (other) return { bucket, k1: other, k2: key };
    byBucket.set(bucket, key);
  }
}
const shardPathOf = (bucket: number) => `.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`;
const upsert = (root: FileSystemDirectoryHandle, registryKey: string, p: string) =>
  vault.vaultRecoveryPrimitives.upsertVaultRegistryRecord(root, {
    registryKey, path: p, recordType: "conversation", mtime: 0, size: 10, contentHash: "abc", memberIds: [registryKey],
  });

test("A-05: upsert refuses to rewrite a corrupt shard — it throws a diagnosable error and the shard bytes are untouched", async () => {
  const { bucket, k1 } = twoKeysSameBucket();
  const shardPath = shardPathOf(bucket);
  const v = new MemVault({ [shardPath]: "{broken json, torn write" });
  await assert.rejects(
    upsert(v.dir(), k1, "Conversations/a.md"),
    (e: unknown) => e instanceof vault.VaultRegistryShardUnreadableError,
  );
  assert.equal(v.text(shardPath), "{broken json, torn write");
});

test("A-05: a structurally invalid shard (valid JSON, orphan record) is refused the same way", async () => {
  const { bucket, k1 } = twoKeysSameBucket();
  const shardPath = shardPathOf(bucket);
  const invalid = JSON.stringify({ schemaVersion: 1, bucket, records: { ghost: "Conversations/ghost.md" }, files: {} });
  const v = new MemVault({ [shardPath]: invalid });
  await assert.rejects(
    upsert(v.dir(), k1, "Conversations/a.md"),
    (e: unknown) => e instanceof vault.VaultRegistryShardUnreadableError,
  );
  assert.equal(v.text(shardPath), invalid);
});

test("A-05: upsert on a healthy shard preserves the other entries of the same bucket", async () => {
  const { bucket, k1, k2 } = twoKeysSameBucket();
  const v = new MemVault();
  const root = v.dir();
  await upsert(root, k1, "Conversations/a.md");
  await upsert(root, k2, "Conversations/b.md");
  const shard = await vault.readVaultRegistryShard(root, bucket);
  assert.equal(shard.records[k1], "Conversations/a.md");
  assert.equal(shard.records[k2], "Conversations/b.md");
});

test("A-05: a genuinely absent shard is created by upsert (absence is not confused with corruption)", async () => {
  const { bucket, k1 } = twoKeysSameBucket();
  const v = new MemVault();
  await upsert(v.dir(), k1, "Conversations/a.md");
  const shard = await vault.readVaultRegistryShard(v.dir(), bucket);
  assert.equal(shard.records[k1], "Conversations/a.md");
});

test("A-05: the resync commit path refuses a corrupt shard too (no read-modify-write from an incomplete read)", async () => {
  const { bucket, k1 } = twoKeysSameBucket();
  const shardPath = shardPathOf(bucket);
  const v = new MemVault({ [shardPath]: "not json at all" });
  await assert.rejects(
    vault.commitVaultRegistrySingleRecordOk(v.dir(), k1, "conversation", "Conversations/a.md", null, 0, 10, "abc"),
    (e: unknown) => e instanceof vault.VaultRegistryShardUnreadableError,
  );
  assert.equal(v.text(shardPath), "not json at all");
});

test("A-05: a transient shard read failure refuses the upsert and preserves the healthy entries", async () => {
  const { bucket, k1, k2 } = twoKeysSameBucket();
  const shardPath = shardPathOf(bucket);
  const v = new MemVault();
  const root = v.dir();
  await upsert(root, k1, "Conversations/a.md");
  // 読み取りだけが一時的に失敗する状態で3件目を書こうとすると、安全に停止し、
  // 既存の健全なエントリは一切失われない（修正前は失敗した読み取りを「空」と
  // 解釈してshard全体を書き戻し、既存エントリを消していた）。
  v.failReads.add(shardPath);
  await assert.rejects(
    upsert(root, k2, "Conversations/b.md"),
    (e: unknown) => e instanceof vault.VaultRegistryShardUnreadableError,
  );
  v.failReads.delete(shardPath);
  const shard = await vault.readVaultRegistryShard(root, bucket);
  assert.equal(shard.records[k1], "Conversations/a.md");
  assert.equal(shard.records[k2], undefined);
});

test("A-05 integration: a completed full resync rebuilds a corrupt shard from the scanned files (the only repair route)", async () => {
  const { bucket, k1 } = twoKeysSameBucket();
  const shardPath = shardPathOf(bucket);
  const v = new MemVault({
    "Conversations/a.md": markdown.conversationToMarkdown(conversation(k1)),
    [shardPath]: "{broken json, torn write",
  });
  // resyncVaultRegistry（排他world lock＋epoch確認）を通常運用と同じ条件で呼べるよう、
  // 他のsuite（productionMemoryWiring等）と同じ手順で有効な世界を用意する。
  await db.clearMemoryData();
  await db.putVaultIdentityRecord({ id: "current", vaultId: null, activeVaultEpoch: null, registryGeneration: null, pairedAt: null, pendingCandidateVaultId: null, updatedAt: T });
  await db.markVaultEpochCommitted(0);
  await db.markVaultWorldJournalMigrated();
  worldLock.setTabVaultEpoch(0);
  const result = await vault.resyncVaultRegistry(v.dir());
  assert.equal(result.scanCompleted, true);
  // bucketは再構築され、実在するrecordは実ファイルの観測から再登録される。
  const shard = await vault.readVaultRegistryShard(v.dir(), bucket);
  assert.equal(shard.records[k1], "Conversations/a.md");
  // 再構築の後は通常の更新も再び機能する。
  await upsert(v.dir(), k1, "Conversations/a.md");
});

// ---------------------------------------------------------------------------
// A-05深掘り：Registry再構築の安全条件（不完全な情報では再構築を確定しない）
// ---------------------------------------------------------------------------

/** `resyncVaultRegistry` を通常運用と同じ条件で呼べるよう、有効な世界を用意する。 */
async function prepareResyncWorld() {
  await db.clearMemoryData();
  await db.putVaultIdentityRecord({ id: "current", vaultId: null, activeVaultEpoch: null, registryGeneration: null, pairedAt: null, pendingCandidateVaultId: null, updatedAt: T });
  await db.markVaultEpochCommitted(0);
  await db.markVaultWorldJournalMigrated();
  worldLock.setTabVaultEpoch(0);
}

test("A-05 rebuild safety: while any vault file is unreadable, the rebuild is held and the corrupt shard is left byte-identical", async () => {
  const { bucket, k1, k2 } = twoKeysSameBucket();
  const shardPath = shardPathOf(bucket);
  const v = new MemVault({
    "Conversations/a.md": markdown.conversationToMarkdown(conversation(k1)),
    "Conversations/b.md": markdown.conversationToMarkdown(conversation(k2)),
    [shardPath]: "{broken json, torn write",
  });
  // b.mdは実在するが読めない。走査自体は完了しても、そのrecordが壊れたbucketの
  // ものかどうかはファイルが読めない以上判別できない。ここでbucketを空へ初期化
  // すると、再登録されないエントリが失われるため、再構築は保留されなければ
  // ならない（「空として初期化」と「完全な情報からの再構築」の混同の禁止）。
  v.failReads.add("Conversations/b.md");
  await prepareResyncWorld();
  const result = await vault.resyncVaultRegistry(v.dir());
  assert.equal(result.scanCompleted, true);
  assert.equal(result.unreadableFiles.length, 1);
  assert.equal(v.text(shardPath), "{broken json, torn write");
  assert.ok(
    result.applyErrors.some((e) => e.registryKey === `__registry_shard_${bucket}__` && /held/.test(e.reason)),
    "the hold is surfaced in applyErrors, not silent",
  );
  // 読めないファイルが解消すれば、次のresyncで再構築が完了し、両方のrecordが
  // 実ファイルの観測から再登録される（保留は恒久的な停止ではない）。
  v.failReads.delete("Conversations/b.md");
  const second = await vault.resyncVaultRegistry(v.dir());
  assert.equal(second.scanCompleted, true);
  const shard = await vault.readVaultRegistryShard(v.dir(), bucket);
  assert.equal(shard.records[k1], "Conversations/a.md");
  assert.equal(shard.records[k2], "Conversations/b.md");
});

test("A-05 rebuild safety: a transient shard read failure plus an unreadable record file preserves the healthy shard exactly (Codex P1 scenario)", async () => {
  const { bucket, k1, k2 } = twoKeysSameBucket();
  const shardPath = shardPathOf(bucket);
  const v = new MemVault({
    "Conversations/a.md": markdown.conversationToMarkdown(conversation(k1)),
    "Conversations/b.md": markdown.conversationToMarkdown(conversation(k2)),
  });
  const root = v.dir();
  // まず健全なshardを実在させる（2件とも登録済み）。
  await upsert(root, k1, "Conversations/a.md");
  await upsert(root, k2, "Conversations/b.md");
  const healthyBytes = v.text(shardPath);
  // shardの読み取りが一時的に失敗し、同時にk2のMarkdownも読めない状態で
  // resyncする。snapshotはbucketを「読めなかった」bucketとして扱い、walkは
  // k2をunreadableとして記録する。この不完全な観測のままshardを空へ初期化
  // すると健全なエントリが恒久的に失われるため、shardは無傷でなければ
  // ならない（再構築の保留はこの形でも働く）。
  v.failReads.add(shardPath);
  v.failReads.add("Conversations/b.md");
  await prepareResyncWorld();
  const result = await vault.resyncVaultRegistry(root);
  assert.equal(result.scanCompleted, true);
  assert.equal(result.unreadableFiles.length, 1);
  v.failReads.delete(shardPath);
  v.failReads.delete("Conversations/b.md");
  assert.equal(v.text(shardPath), healthyBytes);
  const shard = await vault.readVaultRegistryShard(root, bucket);
  assert.equal(shard.records[k1], "Conversations/a.md");
  assert.equal(shard.records[k2], "Conversations/b.md");
});

test("A-05 rebuild safety: a record whose file is absent while its shard is corrupt is not resurrected; healthy records are rebuilt", async () => {
  const { bucket, k1, k2 } = twoKeysSameBucket();
  const shardPath = shardPathOf(bucket);
  // k2のファイルはVaultに存在しない（shardが壊れている間に消えた等）。壊れた
  // shardの中身は再取得できないため、k2のエントリは再構築後も存在しない
  // （推測で復活させない）。実在するk1は実ファイルの観測から再登録される。
  const v = new MemVault({
    "Conversations/a.md": markdown.conversationToMarkdown(conversation(k1)),
    [shardPath]: "{broken json, torn write",
  });
  await prepareResyncWorld();
  const result = await vault.resyncVaultRegistry(v.dir());
  assert.equal(result.scanCompleted, true);
  const shard = await vault.readVaultRegistryShard(v.dir(), bucket);
  assert.equal(shard.records[k1], "Conversations/a.md");
  assert.equal(shard.records[k2], undefined);
});

test("A-05 rebuild safety: a write failure during the rebuild leaves the corrupt shard untouched, and a re-run completes the rebuild", async () => {
  const { bucket, k1 } = twoKeysSameBucket();
  const shardPath = shardPathOf(bucket);
  const v = new MemVault({
    "Conversations/a.md": markdown.conversationToMarkdown(conversation(k1)),
    [shardPath]: "{broken json, torn write",
  });
  v.failWrites.add(shardPath);
  await prepareResyncWorld();
  const first = await vault.resyncVaultRegistry(v.dir());
  assert.equal(first.scanCompleted, true);
  assert.equal(v.text(shardPath), "{broken json, torn write");
  assert.ok(
    first.applyErrors.some((e) => e.registryKey === `__registry_shard_${bucket}__`),
    "the failed rebuild is surfaced in applyErrors, not silent",
  );
  // 再実行可能：書き込みが回復すれば、次のresyncで再構築が完了する。
  v.failWrites.delete(shardPath);
  const second = await vault.resyncVaultRegistry(v.dir());
  assert.equal(second.scanCompleted, true);
  const shard = await vault.readVaultRegistryShard(v.dir(), bucket);
  assert.equal(shard.records[k1], "Conversations/a.md");
});

test("A-05 rebuild safety: when the scan itself cannot complete, the corrupt shard is never touched", async () => {
  const { bucket, k1 } = twoKeysSameBucket();
  const shardPath = shardPathOf(bucket);
  const v = new MemVault({
    "Conversations/a.md": markdown.conversationToMarkdown(conversation(k1)),
    [shardPath]: "{broken json, torn write",
  });
  const inner = v.dir();
  const root = {
    ...inner,
    entries: async function* () {
      throw new Error("injected enumeration failure");
    },
  } as unknown as FileSystemDirectoryHandle;
  await prepareResyncWorld();
  const result = await vault.resyncVaultRegistry(root);
  assert.equal(result.scanCompleted, false);
  assert.equal(v.text(shardPath), "{broken json, torn write");
});

// ---------------------------------------------------------------------------
// 横断統合テスト
// ---------------------------------------------------------------------------

test("integration: healthy conversation + corrupt day-file — every scanner keeps the conversation and surfaces the day-file loss", async () => {
  const c = conversation();
  const files = { "Conversations/c.md": markdown.conversationToMarkdown(c), [DAY_PATH]: corruptDayA(), ...emptyShardFilesFor(["c1", DAY_KEY]) };

  const scan = await vault.scanVaultForRestore(new MemVault(files).dir());
  assert.deepEqual(scan.conversations.map((x) => x.id), ["c1"]);
  assert.deepEqual(scan.memoryObjects.map((x) => x.id), ["m1"]);
  assert.equal(scan.droppedEntryCount, 1);

  const light = await runLightCheck(new MemVault(files));
  assert.ok(light.records.some((r) => r.registryKey === "c1" && r.outcome === "added"));
  const dayRecord = light.records.find((r) => r.registryKey === DAY_KEY);
  assert.equal(dayRecord?.outcome, "conflict");

  const p = await plan(new ReadOnlyVault(files), local([c], [memory("m1")]));
  assert.ok(p.records.some((r) => r.recordId === "c1"));
  assert.ok(p.issues.some((i) => i.path === DAY_PATH));
  assert.equal(p.records.find((r) => r.recordId === "m1")?.vaultMarkdownExists, true);
});

test("integration: healthy People + corrupt People in one sync — nobody is removed, the corrupt note is reported", async () => {
  const person2: PersonRecord = {
    id: "01K8F7Q2W9E4R5T6Y7U8I2HP4Y",
    fileName: personAlias.personFileName("架空の別人", "01K8F7Q2W9E4R5T6Y7U8I2HP4Y"),
    createdAt: T,
    decisions: [{ id: "dec-9", at: T, kind: "confirm", name: "架空の別人" }],
  };
  const store = new FakeStore();
  store.raw = JSON.stringify({ people: [person, person2], pending: [] });
  const v = new FakeVault();
  v.files.set(person.fileName, HEALTHY_PERSON_MD);
  v.files.set(person2.fileName, personAlias.personToMarkdown(person2).slice(0, personAlias.personToMarkdown(person2).indexOf("type: person")));
  const r = await personStore.syncPeopleWithVault(store, v);
  assert.equal(r.removed, 0);
  assert.deepEqual(r.unreadable, [person2.fileName]);
  assert.deepEqual((await store.readState()).people.map((p) => p.id).sort(), [PERSON_ID, person2.id].sort());
});

test("integration: latest data on only one side — the restore plan adds Vault-only records and never touches existing ids", async () => {
  const scan = await vault.scanVaultForRestore(new MemVault({
    "Conversations/c.md": markdown.conversationToMarkdown(conversation()),
    [DAY_PATH]: healthyDay(),
    "Sources/s.md": markdown.sourceToMarkdown(source()),
  }).dir());
  const planResult = vaultRestore.computeVaultRestorePlan(scan, {
    memoryIds: new Set(["m1", "m2"]), conversationIds: new Set<string>(), sourceIds: new Set(["s1"]),
  });
  assert.deepEqual(planResult.conversationsToAdd.map((c) => c.id), ["c1"]);
  assert.deepEqual(planResult.memoriesToAdd, []);
  assert.deepEqual(planResult.sourcesToAdd, []);
  assert.equal(planResult.counts.existingSkipped.memories, 2);
  assert.equal(planResult.counts.existingSkipped.sources, 1);
});

test("integration: multiple simultaneous corruptions surface independently in one light-check", async () => {
  const usedBuckets = new Set([vault.vaultRegistryBucketOf("c1"), vault.vaultRegistryBucketOf(DAY_KEY)]);
  let freeBucket = 0;
  while (usedBuckets.has(freeBucket)) freeBucket += 1;
  const v = new MemVault({
    "Conversations/c.md": crlf(markdown.conversationToMarkdown(conversation())),
    [DAY_PATH]: corruptDayA(),
    [`People/${person.fileName}`]: TRUNCATED_BEFORE_TYPE_MD,
    [shardPathOf(freeBucket)]: "{torn shard",
    ...emptyShardFilesFor(["c1", DAY_KEY]),
  });
  const result = await runLightCheck(v);
  // CRLFの会話はrecordとして分類される（消えない）。
  assert.ok(result.records.some((r) => r.registryKey === "c1" && r.outcome === "added"));
  // day-fileの欠落はconflictとして表面化する。
  assert.equal(result.records.find((r) => r.registryKey === DAY_KEY)?.outcome, "conflict");
  // 切断されたPeopleはunreadable（parse）として表面化する。
  assert.ok(result.unreadableDiagnostics.some((d) => d.path === `People/${person.fileName}` && d.kind === "parse"));
});

// ---------------------------------------------------------------------------
// A-02 ラウンド5（Codex [P2] N-2）：ハッシュ「生成側」の正規化漏れ。
// 分類・write前検証など比較側はLF正規化済みテキストのハッシュを基準にする
// 規則で統一された（ラウンド3）が、day-fileの保存がRegistryへ記録する
// contentHashは、planが返したテキストをそのままハッシュしていた。無変更
// memberのno-op保存ではplanは元の生テキスト（CRLFファイルではCRLFのまま）
// を返すため、正規化済みだった基準が生ハッシュに置き換わる。その後mtime
// だけが変わると、write前検証の正規化比較と一致せず保存が止まる。
// 生成側も比較側と同じ規則でなければならない。
// ---------------------------------------------------------------------------

/** CRLF day-file＋分類が登録した状態（LF正規化済み基準）の種付け。 */
function seedCrlfDayFile(m1: MemoryObject, m2: MemoryObject) {
  const day = m1.date.slice(0, 10);
  const lfDay = markdown.serializeMemoryDayFile([m1, m2]);
  const key = vault.dayFileRegistryKey(day);
  const path = `Memories/${vault.dayFileNameFor(m1.date)}`;
  const v = new MemVault({ [path]: crlf(lfDay) });
  const parsedSeed = markdown.parseMemoryDayFile(lfDay);
  seedRegistryEntry(v, key, path, {
    recordType: "memory-day",
    mtime: 999,
    size: bytes(lfDay).length,
    contentHash: vault.hashVaultText(lfDay),
    memberIds: [m1.id, m2.id],
    memberHashes: Object.fromEntries(parsedSeed.map((m) => [m.id, vault.hashVaultText(markdown.memoryObjectToMarkdown(m))])),
  });
  return { v, key, path, lfDay, day };
}

/** entryのmtimeだけをずらす（実ファイルのmtimeだけが変わった状態の再現）。 */
async function driftEntryMtime(v: MemVault, key: string, path: string) {
  const shard = await vault.readVaultRegistryShard(v.dir(), vault.vaultRegistryBucketOf(key));
  const entry = shard.files[path];
  assert.ok(entry, "the Registry entry exists");
  seedRegistryEntry(v, key, path, {
    recordType: entry.recordType,
    mtime: 424242,
    size: entry.size,
    contentHash: entry.contentHash,
    memberIds: entry.memberIds,
    memberHashes: entry.memberHashes,
  });
}

test("A-02 round5 (Codex P2 N-2): a no-op save of a CRLF day-file keeps the normalized Registry baseline — an mtime-only change does not block the next save", async () => {
  await prepareResyncWorld();
  const memMeta = { ...meta, sourceType: "chat" };
  const m1: MemoryObject = { ...memory("m-r5-1"), metadata: { ...memMeta } } as MemoryObject;
  const m2: MemoryObject = { ...memory("m-r5-2"), metadata: { ...memMeta } } as MemoryObject;
  const { v, key, path, lfDay } = seedCrlfDayFile(m1, m2);
  await db.putMemoryObject(m1); await db.putMemoryObject(m2);
  // 無変更memberのno-op保存：ファイルには一切触れない。
  await vault.writeMemoryObjectMarkdown(v.dir(), m1);
  assert.equal(v.text(path), crlf(lfDay), "a no-op save leaves the CRLF file byte-identical");
  // 生成側の規則：記録されるcontentHashは分類が作るLF正規化済み基準と同じ
  // でなければならない（修正前は生CRLFテキストのハッシュに置き換わる）。
  const afterNoop = await vault.readVaultRegistryShard(v.dir(), vault.vaultRegistryBucketOf(key));
  assert.equal(
    afterNoop.files[path]?.contentHash,
    vault.hashVaultText(lfDay),
    `the Registry baseline must stay the LF-normalized hash (recorded: ${afterNoop.files[path]?.contentHash}; LF-normalized: ${vault.hashVaultText(lfDay)}; raw CRLF: ${vault.hashVaultText(crlf(lfDay))})`
  );
  // mtimeだけが変わった後でも、内容のある保存が通らなければならない
  // （修正前はVaultRecordNeedsResyncErrorで拒否される）。
  await driftEntryMtime(v, key, path);
  const updatedM1: MemoryObject = { ...m1, content: "更新された架空の記録 m-r5-1", summary: "更新された架空の記録 m-r5-1", updatedAt: T2 };
  await db.putMemoryObject(updatedM1);
  await vault.writeMemoryObjectMarkdown(v.dir(), updatedM1);
  const parsed = markdown.parseMemoryDayFile(v.text(path));
  assert.equal(parsed.length, 2, "both members survive the save after the mtime-only change");
  assert.equal(parsed.find((m) => m.id === m1.id)?.content, updatedM1.content);
  assert.equal(parsed.find((m) => m.id === m2.id)?.content, m2.content);
});

test("A-02 round5: a genuine external edit after the no-op save is still refused — the N-2 fix does not weaken detection", async () => {
  await prepareResyncWorld();
  const memMeta = { ...meta, sourceType: "chat" };
  const m1: MemoryObject = { ...memory("m-r5x-1"), metadata: { ...memMeta } } as MemoryObject;
  const m2: MemoryObject = { ...memory("m-r5x-2"), metadata: { ...memMeta } } as MemoryObject;
  const { v, key, path, lfDay } = seedCrlfDayFile(m1, m2);
  await db.putMemoryObject(m1); await db.putMemoryObject(m2);
  await vault.writeMemoryObjectMarkdown(v.dir(), m1); // no-op保存
  // 外部編集：CRLFのままm2の本文を書き換える（行末は変えない）。
  const edited = crlf(lfDay).replace("架空の記録 m-r5x-2 です", "外部で書き換えられた架空の記録");
  assert.notEqual(edited, crlf(lfDay));
  v.put(path, bytes(edited));
  await driftEntryMtime(v, key, path);
  const updatedM1: MemoryObject = { ...m1, content: "更新された架空の記録 m-r5x-1", summary: "更新された架空の記録 m-r5x-1", updatedAt: T2 };
  await db.putMemoryObject(updatedM1);
  await assert.rejects(
    vault.writeMemoryObjectMarkdown(v.dir(), updatedM1),
    (e: unknown) => e instanceof vault.VaultRecordNeedsResyncError,
  );
  // ファイルは1バイトも変えず、状態はneeds-resyncとして表面化する。
  assert.equal(v.text(path), edited);
  const shard = await vault.readVaultRegistryShard(v.dir(), vault.vaultRegistryBucketOf(key));
  assert.equal(shard.files[path]?.status, "needs-resync");
});

// ---------------------------------------------------------------------------
// A-02 ラウンド5（横断監査）：legacy cleanupの計画計算も、Registry基準との
// 比較はLF正規化済みハッシュの規則に従わなければならない。生テキストの
// ハッシュで照合すると、無変更のCRLFファイルが「正本を特定できない」
// 「登録時から変わっている」と誤判定され、再確定が黙って進まなくなる。
// ---------------------------------------------------------------------------

test("A-02 round5 audit: the legacy cleanup plan identifies a CRLF conversation's canonical copy against the normalized Registry baseline", () => {
  const conv = conversation("c-legacy-r5");
  const lfText = markdown.conversationToMarkdown(conv);
  const fileOf = (p: string, text: string) => ({
    path: p, name: p.split("/").pop()!, area: "Conversations" as const, text, sha256: `sha-${p}`, size: bytes(text).length,
  });
  const snapshot = {
    files: [fileOf("Conversations/a.md", crlf(lfText)), fileOf("Conversations/a+.md", lfText)],
    registry: [{
      key: conv.id, path: "Conversations/a.md",
      entry: { recordType: "conversation", mtime: 1, size: bytes(lfText).length, contentHash: vault.hashVaultText(lfText), memberIds: [conv.id], status: "conflict" },
    }],
    manifest: { schemaVersion: 1, entries: [] },
    manifestError: null,
    archiveSha: new Map(),
    idb: { memories: new Map(), conversations: new Map([[conv.id, conv]]), sourceCount: 0 },
    baselineEstablishedAt: null,
  } as unknown as Parameters<typeof legacyCleanup.computeLegacyCleanupPlan>[0];
  const plan = legacyCleanup.computeLegacyCleanupPlan(snapshot);
  const item = plan.conversations.find((c) => c.key === conv.id);
  assert.ok(item, `the conflicted conversation is planned (skipped instead: ${JSON.stringify(plan.skippedConflicts)})`);
  assert.equal(item.canonicalPath, "Conversations/a.md", "the CRLF file is identified as the canonical copy");
  assert.equal(item.ok, true, `all checks pass (failed: ${item.checks.filter((c) => !c.ok).map((c) => c.name).join(" / ")})`);
});

test("A-02 round5 audit: the legacy cleanup plan treats an unchanged CRLF day-file as unchanged against the normalized Registry baseline", () => {
  const memMeta = { ...meta, sourceType: "chat" };
  const m1: MemoryObject = { ...memory("m-leg-1"), metadata: { ...memMeta } } as MemoryObject;
  const m2: MemoryObject = { ...memory("m-leg-2"), metadata: { ...memMeta } } as MemoryObject;
  const day = m1.date.slice(0, 10);
  const lfDay = markdown.serializeMemoryDayFile([m1, m2]);
  const key = vault.dayFileRegistryKey(day);
  const path = `Memories/${day}.md`;
  const parsedMembers = markdown.parseMemoryDayFile(lfDay);
  const snapshot = {
    files: [{ path, name: `${day}.md`, area: "Memories" as const, text: crlf(lfDay), sha256: "sha-day", size: bytes(crlf(lfDay)).length }],
    registry: [{
      key, path,
      entry: {
        recordType: "memory-day", mtime: 1, size: bytes(lfDay).length, contentHash: vault.hashVaultText(lfDay),
        memberIds: [m1.id, m2.id],
        memberHashes: Object.fromEntries(parsedMembers.map((m) => [m.id, vault.hashVaultText(markdown.memoryObjectToMarkdown(m))])),
        status: "conflict",
      },
    }],
    manifest: {
      schemaVersion: 1,
      entries: [{ originalPath: path, archivePath: `.tsumugi-archive/legacy/${day}.md`, sha256: "sha-day", size: 1, archivedAt: T, kind: "legacy-memory" as const, recordId: m1.id, day }],
    },
    manifestError: null,
    archiveSha: new Map(),
    idb: { memories: new Map(parsedMembers.map((m) => [m.id, m])), conversations: new Map(), sourceCount: 0 },
    baselineEstablishedAt: null,
  } as unknown as Parameters<typeof legacyCleanup.computeLegacyCleanupPlan>[0];
  const plan = legacyCleanup.computeLegacyCleanupPlan(snapshot);
  const item = plan.memoryDays.find((d) => d.key === key);
  assert.ok(item, "the conflicted day-file is planned");
  assert.equal(item.ok, true, `all checks pass (failed: ${item.checks.filter((c) => !c.ok).map((c) => c.name).join(" / ")})`);
});

// ---------------------------------------------------------------------------
// ラウンド5（Codex [P2] N-1）：「確認する」の待機取り消し述語が
// `vaultGenerationRef.current !== vaultGenerationRef.current`（自己比較・
// 常時false）になっており、待機中のVault切替を検出できなかった。世代の
// 捕捉はwaitUntilIdleOrGenerationChange（捕捉はヘルパー内）へ移し、
// この形の述語が component に残っていないことを固定する。ヘルパー自体の
// 意味論（同一世代→idle／切替→cancelled）はwaitUntilIdle.test.tsで検証する。
// ---------------------------------------------------------------------------

test("round5 (Codex P2 N-1): the vault-status check wait cannot spin on a self-comparing generation predicate", () => {
  const src = fs.readFileSync(path.join(OUT, "..", "src", "components", "ChatScreen.tsx"), "utf8");
  assert.ok(
    !src.includes("vaultGenerationRef.current !== vaultGenerationRef.current"),
    "the self-comparing cancellation predicate (always false) is gone"
  );
  const start = src.indexOf("async function checkVaultStatusOnce()");
  assert.ok(start >= 0, "checkVaultStatusOnce exists");
  const body = src.slice(start, start + 3200);
  assert.ok(body.includes("waitUntilIdleOrGenerationChange"), "the check waits via the generation-capturing helper");
});

// ---------------------------------------------------------------------------
// A-02 ラウンド5追加検証（append-local post-check の到達可能性と実経路回帰）。
// §U row 12 の vaultAppendLocal:597 修正は「テストの足場が無い」ことが残存
// リスクだった。実経路（planAppendLocalRecords → appendLocalRecordsToVault）
// を実際に駆動して検証する。
//
// 到達可能性の確定事実（プローブで確認済み）：
// - 書き込み前に保存先へCRLFファイルが存在する形状は、planの痕跡チェック
//   （conversation: vault-trace／day-file: day-has-vault-files）と書き込み側の
//   assertAdoptTargetAbsent（バイト完全一致のみ許可）の両方で、post-checkに
//   到達する前にレビュー可能な形で拒否される（下の到達可能性テストで固定）。
// - post-checkがCRLFテキストを実際に読むのは、書き込みとpost-checkの間に
//   行末変換が着地した場合（同期フォルダ等で起こり得る）。これはファイル
//   ハンドル層で「Registry shardのcommit以後、対象ファイルの読み取りだけを
//   変換済みテキストで返す」ラッパーにより再現する（MemVault自体がハンドル
//   層のfakeであることと同種の注入。保存バイト自体は変えない）。
// ---------------------------------------------------------------------------

const APPEND_LOCAL_BASELINE_META = JSON.stringify({ schemaVersion: 1, updatedAt: T, lastFullResyncAt: T2, baselineEstablishedAt: T2 });

/**
 * Registry shardのcommit（createWritableのclose）を観測した後、targetPathの
 * 読み取りだけを serve() の結果で返すrootラッパー。書き込み側の検証読み戻し・
 * stat読みはcommit前に終わるため、差し替えが効くのはpost-check以降の読みだけ。
 * servedCountで「実際に差し替えが読まれた」ことをテスト側が確認できる。
 */
function wrapRootForPostCommitServe(v: MemVault, targetPath: string, serve: (genuine: string) => string) {
  let committed = false;
  let served = 0;
  const wrapFile = (handle: FileSystemFileHandle, p: string): FileSystemFileHandle =>
    ({
      kind: "file",
      name: handle.name,
      async getFile() {
        const file = await handle.getFile();
        if (!committed || p !== targetPath) return file;
        served++;
        const doctored = serve(await file.text());
        const data = bytes(doctored);
        return {
          size: file.size,
          lastModified: file.lastModified,
          slice(start = 0, end = data.byteLength) {
            const part = data.slice(start, end);
            return { size: part.byteLength, async text() { return textOf(part); } };
          },
          async text() { return doctored; },
          async arrayBuffer() { return data.slice().buffer as ArrayBuffer; },
        } as unknown as File;
      },
      async createWritable() {
        const writable = await (handle as unknown as { createWritable: () => Promise<{ write: (d: string | Uint8Array) => Promise<void>; close: () => Promise<void>; abort: () => Promise<void> }> }).createWritable();
        const origClose = writable.close.bind(writable);
        writable.close = async () => {
          await origClose();
          if (/^\.tsumugi\/registry\/[0-9a-f]{2}\.json$/.test(p)) committed = true;
        };
        return writable;
      },
    }) as unknown as FileSystemFileHandle;
  const wrapDir = (dir: FileSystemDirectoryHandle, prefix: string): FileSystemDirectoryHandle =>
    ({
      kind: "directory",
      name: dir.name,
      async getDirectoryHandle(name: string, options?: { create?: boolean }) {
        return wrapDir(await dir.getDirectoryHandle(name, options), prefix ? `${prefix}/${name}` : name);
      },
      async getFileHandle(name: string, options?: { create?: boolean }) {
        return wrapFile(await dir.getFileHandle(name, options), prefix ? `${prefix}/${name}` : name);
      },
      async *entries() {
        for await (const [name, h] of dir.entries()) {
          const p = prefix ? `${prefix}/${name}` : name;
          yield [name, h.kind === "file" ? wrapFile(h as FileSystemFileHandle, p) : wrapDir(h as FileSystemDirectoryHandle, p)];
        }
      },
    }) as unknown as FileSystemDirectoryHandle;
  return { root: wrapDir(v.dir(), ""), servedCount: () => served };
}

test("A-02 round5 follow-up (append-local reachability): a pre-existing CRLF copy of the record's own file is refused at plan time — it never reaches the post-check", async () => {
  await prepareResyncWorld();
  // Conversation版：自分のファイルのCRLFコピーは vault-trace で計画段階拒否。
  const conv = conversation("c-append-crlf-plan");
  await db.putConversation(conv);
  const convPath = `Conversations/${vault.fileNameFor(conv.id, conv.startedAt)}`;
  const v1 = new MemVault({ [convPath]: crlf(markdown.conversationToMarkdown(conv)), ".tsumugi/registry-meta.json": APPEND_LOCAL_BASELINE_META });
  const plan1 = await appendLocal.planAppendLocalRecords(v1.dir());
  const blocked1 = plan1.blocked.find((i) => i.record.key === `conversation:${conv.id}`);
  assert.equal(blocked1?.block?.code, "vault-trace");
  const result1 = await appendLocal.appendLocalRecordsToVault(v1.dir(), [{ key: `conversation:${conv.id}`, updatedAt: conv.updatedAt }]);
  assert.equal(result1.items[0]?.outcome, "skipped");
  assert.equal(v1.text(convPath), crlf(markdown.conversationToMarkdown(conv)), "the CRLF file is left byte-identical for review");
  // day-file版（§U row 12の形状）：CRLF day-fileに含まれるmemberは vault-trace、
  // 同じ日の（ファイルに無い）memberは day-has-vault-files で計画段階拒否。
  const memMeta = { ...meta, sourceType: "chat" };
  const m1 = { ...memory("m-append-crlf-plan"), metadata: { ...memMeta } } as MemoryObject;
  const m2 = { ...memory("m-append-crlf-plan-2"), metadata: { ...memMeta } } as MemoryObject;
  await db.putMemoryObject(m1);
  await db.putMemoryObject(m2);
  const dayPath = `Memories/${vault.dayFileNameFor(m1.date)}`;
  const v2 = new MemVault({ [dayPath]: crlf(markdown.serializeMemoryDayFile([m1])), ".tsumugi/registry-meta.json": APPEND_LOCAL_BASELINE_META });
  const plan2 = await appendLocal.planAppendLocalRecords(v2.dir());
  const blocked2 = plan2.blocked.find((i) => i.record.key === `memory:${m1.id}`);
  assert.equal(blocked2?.block?.code, "vault-trace");
  const blocked3 = plan2.blocked.find((i) => i.record.key === `memory:${m2.id}`);
  assert.equal(blocked3?.block?.code, "day-has-vault-files");
});

test("A-02 round5 follow-up (append-local post-check): a CRLF conversion landing after the write is not falsely refused — the post-check compares in the Registry convention (real execute path)", async () => {
  await prepareResyncWorld();
  const conv = conversation("c-append-post-crlf");
  await db.putConversation(conv);
  const path = `Conversations/${vault.fileNameFor(conv.id, conv.startedAt)}`;
  // 前回の中断で残った自分のファイル（LF・内容完全一致）＝own-partial形状。
  const v = new MemVault({ [path]: markdown.conversationToMarkdown(conv), ".tsumugi/registry-meta.json": APPEND_LOCAL_BASELINE_META });
  // 書き込みのcommit後、post-checkが読む時点でのみ行末変換が着地した状態を再現する。
  const { root, servedCount } = wrapRootForPostCommitServe(v, path, (genuine) => crlf(genuine));
  const result = await appendLocal.appendLocalRecordsToVault(root, [{ key: `conversation:${conv.id}`, updatedAt: conv.updatedAt }]);
  assert.ok(servedCount() >= 1, "the converted text was actually served to a post-commit read (the fixture is not vacuous)");
  assert.equal(result.items[0]?.outcome, "written");
  assert.equal(result.status, "complete", `all post-checks pass (failed: ${result.postChecks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`).join(" / ")})`);
  assert.ok(result.postChecks.every((c) => c.ok));
  // 保存先の実バイトは書き込みが残したLFのまま（post-checkは読み取り専用）。
  assert.equal(v.text(path), markdown.conversationToMarkdown(conv));
  // 変異検証済み：vaultAppendLocal:597の正規化を戻すと、このテストは
  // post-check不一致（status "partial"）で失敗する（手作業で確認済み）。
});

test("A-02 round5 follow-up (append-local post-check): a genuine edit landing after the write is still caught — the post-check is not a no-op (real execute path)", async () => {
  await prepareResyncWorld();
  const conv = conversation("c-append-post-edit");
  await db.putConversation(conv);
  const path = `Conversations/${vault.fileNameFor(conv.id, conv.startedAt)}`;
  const v = new MemVault({ [path]: markdown.conversationToMarkdown(conv), ".tsumugi/registry-meta.json": APPEND_LOCAL_BASELINE_META });
  const { root, servedCount } = wrapRootForPostCommitServe(v, path, (genuine) => genuine.replace("架空の会話です", "外部で書き換えられた会話"));
  const result = await appendLocal.appendLocalRecordsToVault(root, [{ key: `conversation:${conv.id}`, updatedAt: conv.updatedAt }]);
  assert.ok(servedCount() >= 1, "the edited text was actually served to a post-commit read (the fixture is not vacuous)");
  assert.equal(result.items[0]?.outcome, "written");
  const recordCheck = result.postChecks.find((c) => c.name.startsWith("保存できた記録を保存先から確認"));
  assert.equal(recordCheck?.ok, false, "the divergence between the written file and the Registry baseline is caught");
  assert.equal(recordCheck?.detail, "Registryのhashがファイルと一致しません");
  assert.equal(result.status, "partial");
  // このテストは修正前後とも成功する（保存系の振る舞い保存テスト）：編集の
  // 検出自体は従来から機能しており、:597の正規化はそれを弱めていない。
});

// ---------------------------------------------------------------------------
// A-02 ラウンド5追加検証（汚染済み端末の復旧）：修正前のno-op保存が、生の
// CRLFハッシュをRegistry基準として記録してしまった端末が既に存在し得る。
// その状態から通常のresyncで安全に正常化できることを固定する。
// なおresync側の正規化自体はラウンド5以前（監査row 1–2）から存在するため、
// このテストは「ラウンド5の回帰」ではなく「既に汚染された端末の復旧保証」
// であり、修正前コードでも成功する見込みの性質のもの（人為的に失敗させる
// ことはしない）。
// ---------------------------------------------------------------------------

test("A-02 round5 follow-up (poisoned device): a raw-CRLF Registry baseline left by the pre-fix no-op save is safely normalized by a normal resync — no loss, no overwrite, no continuing blockage", async () => {
  await prepareResyncWorld();
  const memMeta = { ...meta, sourceType: "chat" };
  const m1: MemoryObject = { ...memory("m-poison-1"), metadata: { ...memMeta } } as MemoryObject;
  const m2: MemoryObject = { ...memory("m-poison-2"), metadata: { ...memMeta } } as MemoryObject;
  const { v, key, path, lfDay } = seedCrlfDayFile(m1, m2);
  // 汚染の再現：entryのcontentHashだけを、修正前のno-op保存が記録した
  // 生CRLFハッシュへ差し替える（ファイル自体は無傷のCRLF day-file）。
  const seeded = await vault.readVaultRegistryShard(v.dir(), vault.vaultRegistryBucketOf(key));
  const healthy = seeded.files[path]!;
  assert.ok(healthy);
  seedRegistryEntry(v, key, path, {
    recordType: healthy.recordType, mtime: healthy.mtime, size: healthy.size,
    contentHash: vault.hashVaultText(crlf(lfDay)),
    memberIds: healthy.memberIds, memberHashes: healthy.memberHashes,
  });
  const poisoned = await vault.readVaultRegistryShard(v.dir(), vault.vaultRegistryBucketOf(key));
  assert.equal(poisoned.files[path]?.contentHash, vault.hashVaultText(crlf(lfDay)), "the poisoned state is actually seeded");
  // 通常のresyncで正常化される。
  const result = await vault.resyncVaultRegistry(v.dir());
  assert.equal(result.scanCompleted, true);
  assert.deepEqual(result.applyErrors, []);
  const after = await vault.readVaultRegistryShard(v.dir(), vault.vaultRegistryBucketOf(key));
  assert.equal(after.files[path]?.contentHash, vault.hashVaultText(lfDay), "the baseline is re-registered in the LF-normalized form");
  assert.equal(after.files[path]?.status, "ok");
  assert.deepEqual(after.files[path]?.memberIds, [m1.id, m2.id], "no member is lost");
  // ファイル内容は1バイトも書き換えられない。
  assert.equal(v.text(path), crlf(lfDay), "resync never rewrites the file content");
  // 正常化の後に保存阻害は続かない：mtimeだけの変化＋内容のある保存が通る。
  await driftEntryMtime(v, key, path);
  const updatedM1: MemoryObject = { ...m1, content: "更新された架空の記録 m-poison-1", summary: "更新された架空の記録 m-poison-1", updatedAt: T2 };
  await db.putMemoryObject(updatedM1);
  await vault.writeMemoryObjectMarkdown(v.dir(), updatedM1);
  const parsed = markdown.parseMemoryDayFile(v.text(path));
  assert.equal(parsed.length, 2, "both members survive the save after normalization");
  assert.equal(parsed.find((m) => m.id === m1.id)?.content, updatedM1.content);
  assert.equal(parsed.find((m) => m.id === m2.id)?.content, m2.content);
});

// ---------------------------------------------------------------------------
// ラウンド6（vaultDeletionのCRLF分割修正）：CRLF化されたday-fileから先頭
// memberを物理削除しても、残るmemberのVaultコピーは失われず、削除後の
// resync／復元スキャン／復旧計画でも、消したmemberが蘇ったり残るmemberが
// 失われたりしないことを、実経路（plan→apply→resync→scan→recovery plan）で固定する。
// ---------------------------------------------------------------------------

test("round6 (vaultDeletion CRLF): deleting the first member of a CRLF day-file keeps the survivor through deletion, resync, restore scan and recovery planning", async () => {
  const lfDay = healthyDay();
  const crlfDay = crlf(lfDay);
  const v = new MemVault({ [DAY_PATH]: crlfDay });
  seedRegistryEntry(v, DAY_KEY, DAY_PATH, {
    recordType: "memory-day",
    mtime: 0,
    size: bytes(crlfDay).length,
    contentHash: vault.hashVaultText(lfDay),
    memberIds: ["m1", "m2"],
    memberHashes: { m1: vault.hashVaultText(markdown.memoryObjectToMarkdown(memory("m1"))), m2: vault.hashVaultText(markdown.memoryObjectToMarkdown(memory("m2"))) },
  });
  const bucket = vault.vaultRegistryBucketOf(DAY_KEY);
  const shardPath = `.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`;
  const files = new Map<string, string>([[DAY_PATH, crlfDay], [shardPath, v.text(shardPath)]]);
  const tomb = { v: 1, kind: "memory", id: "m1", deletedAt: T, date: T, vault: "unverified" } as unknown as Parameters<typeof deletion.buildVaultDeletionPlan>[1];
  const plan = deletion.buildVaultDeletionPlan(files, tomb, "delete-vault", 0);
  const dayEdit = plan.edits.find((e) => e.path === DAY_PATH);
  assert.ok(dayEdit, "the day-file is edited (not removed wholesale)");
  assert.equal(dayEdit!.after, crlf(markdown.memoryObjectToMarkdown(memory("m2"))), "only m1's segment is removed; m2 keeps its exact CRLF bytes");
  await deletion.applyVaultDeletionEdits(v.dir(), plan);
  assert.equal(v.text(DAY_PATH), crlf(markdown.memoryObjectToMarkdown(memory("m2"))));
  const rowAfterDelete = (await vault.readVaultRegistryShard(v.dir(), bucket)).files[DAY_PATH];
  assert.deepEqual(rowAfterDelete?.memberIds, ["m2"], "the registry row follows the file immediately after deletion");
  // resync：走査は完走し、ファイルは書き換えられない。状態はokには戻らない：
  // 削除側が安全側に倒した行（needs-resync＋基準は未検証のまま）に対して、
  // resyncは無言で基準を張り直さず conflict として表面化させるのが既存の
  // 意味論（削除を経ていない同じ行状態でも同じ結果になることを別途確認済み）。
  // memberIdsは現実どおり[m2]で、消えたm1が戻ることはない。
  const resync = await vault.resyncVaultRegistry(v.dir());
  assert.equal(resync.scanCompleted, true);
  assert.deepEqual(resync.applyErrors, []);
  const row = (await vault.readVaultRegistryShard(v.dir(), bucket)).files[DAY_PATH];
  assert.equal(row?.status, "conflict", "the downgraded CRLF container is surfaced for resolution, never silently blessed");
  assert.deepEqual(row?.memberIds, ["m2"]);
  assert.equal(v.text(DAY_PATH), crlf(markdown.memoryObjectToMarkdown(memory("m2"))), "resync never rewrites the file");
  // 復元スキャン：消したm1は蘇らず、残ったm2だけが見える。
  const scan = await vault.scanVaultForRestore(v.dir());
  assert.deepEqual(scan.memoryObjects.map((m) => m.id), ["m2"], "no resurrection of the deleted member");
  // 復旧計画：ローカルにm2しか無い前提で、m1に関する不足・競合を一切挙げない。
  const recoveryPlan = await recovery.buildVaultRecoveryPlan(v.dir(), local([], [memory("m2")]));
  assert.equal(recoveryPlan.records.some((r) => r.recordId === "m1"), false, "the deleted member is not planned for recovery");
  const m2Record = recoveryPlan.records.find((r) => r.recordId === "m2");
  assert.equal(m2Record?.memoryDay?.memberExists, true, "the survivor is still present as a member of the day-file");
  assert.equal(m2Record?.memoryDay?.memberSemanticEqual, true, "the survivor's content is intact");
});

// ---------------------------------------------------------------------------
// 入り口再編・単位4-1：legacy writer / flush / resync / light-check確認
// ---------------------------------------------------------------------------

const noteSrc = require("./noteSource") as typeof import("./noteSource");
const U4_BASELINE = { ".tsumugi/registry-meta.json": JSON.stringify({ schemaVersion: 1, baselineEstablishedAt: "2026-01-01T00:00:00.000Z" }) };
const u4Note = (id: string, content: string, currentMemoryIds: string[] = []): Source =>
  noteSrc.withNoteCaptureState(
    { id, sourceType: "note", title: "メモ", content, sourceDetail: { format: "note/1", currentMemoryIds: "[]" }, createdAt: T, updatedAt: T } as Source,
    { capturedHash: noteSrc.noteContentHash(content), currentMemoryIds },
  );
const u4NoteMem = (id: string, sourceId: string): MemoryObject => ({
  ...memory(id), conversationId: undefined, sourceId,
  metadata: { ...meta, sourceType: "note", sourceDetail: { sourceId } },
} as unknown as MemoryObject);
async function u4Tombstone(id: string, confirmed?: Source): Promise<void> {
  const cur = (await db.readMemoryRepairSettings([db.TOMBSTONES_KEY]))[db.TOMBSTONES_KEY] ?? null;
  const map = cur ? JSON.parse(cur) : {};
  map[`source:${id}`] = {
    v: 1, kind: "source", id, deletedAt: T2, vault: "unverified", cascade: true, sourceType: "note",
    // deleteNoteByUser が書く確認版ガード（単位4-2）。マーカー投影が本文を置き換える場合は必須
    ...(confirmed ? { deletedSourceUpdatedAt: confirmed.updatedAt, deletedSourceHash: noteSrc.noteContentHash(confirmed.content) } : {}),
  };
  await db.commitMaintenanceRestore({ memories: [], conversations: [], outbox: [], syncLedger: [], settings: [{ key: db.TOMBSTONES_KEY, expectCurrent: cur, target: JSON.stringify(map) }] });
}

test("unit4-3 cleanup plan: target restored into the Vault Source's current set stops the plan; outside the set and note-deletion cascade still plan", () => {
  const cleanupTomb = {
    v: 1, kind: "memory", id: "u43-old", deletedAt: T2, date: T, vault: "unverified",
    noteCleanup: true, cleanupSourceId: "u43-note", cleanupIds: ["u43-old"],
  } as unknown as Parameters<typeof deletion.buildVaultDeletionPlan>[1];
  const dayFile = markdown.memoryObjectToMarkdown(u4NoteMem("u43-old", "u43-note"));
  const filesWith = (note: Source) => new Map<string, string>([
    [`Sources/${vault.fileNameFor(note.id, note.createdAt)}`, markdown.sourceToMarkdown(note)],
    ["Memories/2026-10-20.md", dayFile],
  ]);
  // 現行集合の外（通常の旧世代掃除）：計画できる
  const plan = deletion.buildVaultDeletionPlan(filesWith(u4Note("u43-note", "本文", ["u43-new"])), cleanupTomb, "delete-vault", 0);
  assert.ok(plan.ids.includes("u43-old"));
  // 別端末が対象を現行集合へ戻した：手動再開でも計画生成で止まる
  assert.throws(
    () => deletion.buildVaultDeletionPlan(filesWith(u4Note("u43-note", "本文", ["u43-old"])), cleanupTomb, "delete-vault", 0),
    /vault-deletion:cleanup-target-current/,
  );
  // マーカー（メモ削除済み）の現行集合は空：掃除は計画できる
  const marker = noteSrc.makeNoteDeletionMarker(u4Note("u43-note", "本文", ["u43-old"]), T2);
  assert.ok(deletion.buildVaultDeletionPlan(filesWith(marker), cleanupTomb, "delete-vault", 0).ids.includes("u43-old"));
  // メモ削除（全由来対象）は現行集合内でも計画できる（区別を壊さない）
  const cascadeTomb = {
    v: 1, kind: "source", id: "u43-note", deletedAt: T2, vault: "unverified", cascade: true, sourceType: "note",
    markerCreatedAt: T, markerUpdatedAt: T2, deletedSourceUpdatedAt: T,
  } as unknown as Parameters<typeof deletion.buildVaultDeletionPlan>[1];
  const cascadePlan = deletion.buildVaultDeletionPlan(filesWith(u4Note("u43-note", "本文", ["u43-old"])), cascadeTomb, "delete-vault", 0);
  assert.ok(cascadePlan.ids.includes("u43-old"));
});

test("unit4-1 legacy writer: marker canonical writes under tombstone; body snapshot over marker and suspended Memory are refused", async () => {
  await prepareResyncWorld();
  const v = new MemVault({ ...U4_BASELINE });
  const body = u4Note("u4-lg-1", "消える本文");
  await db.putSourceWithOutbox(body);
  await vault.writeSourceMarkdown(v.dir(), body);
  await u4Tombstone("u4-lg-1", body);
  const marker = noteSrc.makeNoteDeletionMarker(body, T2);
  await db.putSourceWithOutbox(marker);
  await vault.writeSourceMarkdown(v.dir(), marker);
  const path = `Sources/${vault.fileNameFor(body.id, body.createdAt)}`;
  assert.ok(!v.text(path).includes("消える本文"), "マーカーが本文を置き換える");
  assert.ok(v.text(path).includes("削除済み"));
  // 本文スナップショットはマーカーcanonicalを上書きできない
  await assert.rejects(() => vault.writeSourceMarkdown(v.dir(), { ...body, updatedAt: T2 } as Source), /deleted-record-write-refused/);
  assert.ok(v.text(path).includes("削除済み"));
  // 利用停止メモ由来Memoryは held 例外（失敗ではない）
  await db.putMemoryObject(u4NoteMem("u4-lg-mem", "u4-lg-missing"));
  await assert.rejects(
    () => vault.writeMemoryObjectMarkdown(v.dir(), u4NoteMem("u4-lg-mem", "u4-lg-missing")),
    (e: unknown) => e instanceof vault.VaultNoteWriteBackHeldError && (e as InstanceType<typeof vault.VaultNoteWriteBackHeldError>).holdReason === "note-memory-suspended",
  );
});

test("unit4-1 flush: suspended/unconfirmed note Memories and deleted-overlay Source count held, never failed; marker and normal records write", async () => {
  await prepareResyncWorld();
  const v = new MemVault({ ...U4_BASELINE });
  // 確認済み・有効なメモ + そのMemory（書ける）
  const okNote = u4Note("u4-fl-ok", "本文", ["u4-fl-mem-ok"]);
  await db.putSourceWithOutbox(okNote);
  await db.markNoteSourcesConfirmed(["u4-fl-ok"], undefined, T);
  await db.putMemoryObject(u4NoteMem("u4-fl-mem-ok", "u4-fl-ok"));
  // 未確認メモのMemory（保留）
  const unconfNote = u4Note("u4-fl-unconf", "本文", ["u4-fl-mem-unconf"]);
  await db.putSourceWithOutbox(unconfNote);
  await db.putMemoryObject(u4NoteMem("u4-fl-mem-unconf", "u4-fl-unconf"));
  // 利用停止Memory（Source不在）
  await db.putMemoryObject(u4NoteMem("u4-fl-mem-susp", "u4-fl-missing"));
  // 通常Memory（書ける）
  await db.putMemoryObject(memory("u4-fl-normal"));
  // 削除overlay下の本文Source（保留）とマーカーSource（書ける）
  const overlayNote = u4Note("u4-fl-overlay", "本文");
  await db.putSourceWithOutbox(overlayNote);
  await db.recordNoteOverlay("u4-fl-overlay", { kind: "deleted", deletedAt: T, vaultUpdatedAt: T }, T);
  const markerBody = u4Note("u4-fl-marker", "消える本文");
  await db.putSourceWithOutbox(markerBody);
  await u4Tombstone("u4-fl-marker", markerBody);
  await db.putSourceWithOutbox(noteSrc.makeNoteDeletionMarker(markerBody, T2));

  const result = await vault.flushPendingToVault(v.dir());
  assert.equal(result.failedCount, 0, JSON.stringify(result));
  assert.equal(result.heldByReason["note-source-unconfirmed"], 1);
  assert.equal(result.heldByReason["note-memory-suspended"], 1);
  assert.equal(result.heldByReason["source-deleted-overlay"], 1);
  assert.equal(vault.visibleHoldCount(result.heldByReason), 0, "状態集計には出さない");
  assert.ok(result.writtenCount >= 3, `有効なメモ・Memory・通常Memory・マーカーは書ける: ${JSON.stringify(result)}`);
  const markerPath = `Sources/${vault.fileNameFor(markerBody.id, markerBody.createdAt)}`;
  assert.ok(v.text(markerPath).includes("削除済み"));
  assert.ok(!v.text(markerPath).includes("消える本文"));
  await db.clearNoteInvalidationState();
});

test("unit4-1 resync: added marker imports under tombstone; added body under tombstone does not resurrect", async () => {
  await prepareResyncWorld();
  const marker = noteSrc.makeNoteDeletionMarker(u4Note("u4-rs-marker", "本文"), T2);
  const body = u4Note("u4-rs-body", "復活してはいけない本文");
  const v = new MemVault({
    [`Sources/${vault.fileNameFor(marker.id, marker.createdAt)}`]: markdown.sourceToMarkdown(marker),
    [`Sources/${vault.fileNameFor(body.id, body.createdAt)}`]: markdown.sourceToMarkdown(body),
  });
  await u4Tombstone("u4-rs-marker");
  await u4Tombstone("u4-rs-body");
  const result = await vault.resyncVaultRegistry(v.dir());
  assert.equal(result.scanCompleted, true);
  const imported = await db.getSource("u4-rs-marker");
  assert.ok(imported && noteSrc.isNoteDeletionMarker(imported), "マーカーは伝播として取り込まれる");
  assert.equal(await db.getSource("u4-rs-body"), undefined, "本文は復活しない");
});

test("unit4 light-check zero candidates: session confirmation completes without classify and releases held Memory; deletion marker is not confirmed", async () => {
  await prepareResyncWorld();
  const note = u4Note("u4-lc-zero", "本文", ["u4-lc-zero-mem"]);
  const markerBody = u4Note("u4-lc-zero-marker", "消える本文");
  const marker = noteSrc.makeNoteDeletionMarker(markerBody, T2);
  await db.putSourceWithOutbox(note);
  await db.putSourceWithOutbox(markerBody);
  await u4Tombstone(marker.id);
  await db.putSourceWithOutbox(marker);
  await db.putMemoryObject(u4NoteMem("u4-lc-zero-mem", note.id));
  const heldEntry = await db.putMemoryObjectWithOutbox(u4NoteMem("u4-lc-zero-mem", note.id));
  assert.equal(heldEntry.heldReason, "note-source-unconfirmed", "再起動直後は未確認で保留");

  const notePath = `Sources/${vault.fileNameFor(note.id, note.createdAt)}`;
  const noteText = markdown.sourceToMarkdown(note);
  const markerPath = `Sources/${vault.fileNameFor(marker.id, marker.createdAt)}`;
  const markerText = markdown.sourceToMarkdown(marker);
  const v = new MemVault({ [notePath]: noteText, [markerPath]: markerText });
  seedRegistryEntry(v, note.id, notePath, {
    recordType: "source", mtime: 0, size: bytes(noteText).length,
    contentHash: vault.hashVaultText(noteText), memberIds: [note.id],
  });
  seedRegistryEntry(v, marker.id, markerPath, {
    recordType: "source", mtime: 0, size: bytes(markerText).length,
    contentHash: vault.hashVaultText(markerText), memberIds: [marker.id],
  });

  const discovery = await vault.performVaultLightCheckDiscovery(v.dir());
  assert.equal(vault.countVaultLightCheckCandidates(discovery), 0, "候補ゼロの正常経路");
  assert.equal(discovery.readFailedCandidates.length, 0);
  assert.equal(discovery.level2Completed, true);
  const confirmed = await vault.confirmNoteSourcesAfterZeroCandidateLightCheck(v.dir(), discovery);
  assert.deepEqual(confirmed, [note.id], "通常メモだけ確認完了し、削除マーカーは確認完了にしない");
  assert.equal((await db.getVaultOutboxEntry("memory:u4-lc-zero-mem"))?.status, "pending", "保留が解除され自動再開する");
  const snapshot = await db.readNoteInvalidationSnapshot();
  assert.ok(snapshot.confirmed?.sourceIds.includes(note.id));
  assert.equal(snapshot.confirmed?.sourceIds.includes(marker.id), false, "マーカーは確認済み集合へ入らない");
});

test("light-check Level 2: a subtree enumeration failure keeps collected paths from readable subtrees and marks incomplete", async () => {
  await prepareResyncWorld();
  // A: 読めるサブツリー（外部追加のunknown＋既知ファイル）。B: 列挙が失敗するサブツリー。
  // 並行化の退行（Promise.allのrejectで収集済みまで捨てる）ではA/added.mdが消える。
  const knownText = "既知ファイル";
  const v = new MemVault({
    "A/added.md": "外部で追加されたファイル",
    "A/known.md": knownText,
    "B/hidden.md": "列挙失敗で見えないファイル",
  });
  seedRegistryEntry(v, "lc-known-key", "A/known.md", {
    recordType: "source", mtime: 0, size: bytes(knownText).length,
    contentHash: vault.hashVaultText(knownText), memberIds: ["lc-known-key"],
  });
  v.failEntries.add("B");
  const discovery = await vault.performVaultLightCheckDiscovery(v.dir());
  assert.equal(discovery.level2Completed, false, "列挙失敗があるのでincomplete");
  assert.ok(discovery.unknownPathCandidates.includes("A/added.md"), "読めたサブツリーの収集済みunknownは保持される");
  assert.ok(discovery.level2SeenKnownKeys.has("lc-known-key"), "読めたサブツリーの既知キー確認も保持される");
  assert.equal(discovery.unknownPathCandidates.includes("B/hidden.md"), false, "失敗サブツリーの中身は候補化しない");
});

test("unit4-1 light-check: no-candidate Registry-ok local match confirms; a candidate invalidates confirmation mid-session", async () => {
  await prepareResyncWorld();
  const note = u4Note("u4-lc-1", "本文", ["u4-lc-mem"]);
  await db.putSourceWithOutbox(note);
  await db.putMemoryObject(u4NoteMem("u4-lc-mem", "u4-lc-1"));
  const path = `Sources/${vault.fileNameFor(note.id, note.createdAt)}`;
  const text = markdown.sourceToMarkdown(note);
  const v = new MemVault({ [path]: text });
  seedRegistryEntry(v, note.id, path, {
    recordType: "source", mtime: 0, size: bytes(text).length,
    contentHash: vault.hashVaultText(text), memberIds: [note.id],
  });
  // 未確認の間は保留。light-check分類（候補なし＋Registry ok＋ローカル一致）で確認済みになり再開
  const heldEntry = await db.putMemoryObjectWithOutbox(u4NoteMem("u4-lc-mem", "u4-lc-1"));
  assert.equal(heldEntry.heldReason, "note-source-unconfirmed");
  await runLightCheck(v);
  assert.equal((await db.getVaultOutboxEntry("memory:u4-lc-mem"))?.status, "pending", "分類完了で自動再開");
  // 他端末更新が判明（ファイル変更）したら、確認済みは取り消され保留へ戻る
  const edited = { ...note, content: "他端末で編集", updatedAt: T2 } as Source;
  v.put(path, bytes(markdown.sourceToMarkdown(edited)));
  const discovery = await vault.performVaultLightCheckDiscovery(v.dir());
  assert.equal((await db.getVaultOutboxEntry("memory:u4-lc-mem"))?.status, "held", "候補判明時点で確認済みを取り消す");
  assert.equal((await db.getVaultOutboxEntry("memory:u4-lc-mem"))?.heldReason, "note-source-unconfirmed");
  await vault.classifyVaultLightCheckCandidates(v.dir(), discovery);
  assert.equal((await db.getVaultOutboxEntry("memory:u4-lc-mem"))?.status, "held", "候補がある間は確認済みにしない");
});

test("unit5 fix: flushPendingToVault does not write a version whose save the user gave up (no ledger mark)", async () => {
  await prepareResyncWorld();
  const v = new MemVault({ ...U4_BASELINE });
  await db.putMemoryObjectWithOutbox(memory("u5-given-up"));
  await db.putMemoryObject(memory("u5-normal"));
  const entry = await db.getVaultOutboxEntry("memory:u5-given-up");
  assert.ok(entry, "outbox entry exists");
  assert.equal(await db.giveUpVaultSave(entry.id, { seenOutboxUpdatedAt: entry.updatedAt, seenRecordUpdatedAt: entry.recordUpdatedAt }), "given-up");
  const result = await vault.flushPendingToVault(v.dir());
  assert.equal(result.failedCount, 0, JSON.stringify(result));
  const dayFiles = [...v.files.keys()].filter((p) => p.startsWith("Memories/"));
  const written = dayFiles.map((p) => v.text(p)).join("\n");
  assert.ok(written.includes("u5-normal"), "normal record still writes");
  assert.ok(!written.includes("u5-given-up"), "given-up version is not written by legacy flush");
  assert.equal(await db.getVaultSyncState("memory:u5-given-up"), undefined, "not marked synced");
  assert.ok(await db.getMemoryObject("u5-given-up"), "record remains on device");
});

test("unit5 fix: stale projection outcome does not overwrite the given-up done entry", async () => {
  await prepareResyncWorld();
  await db.putMemoryObjectWithOutbox(memory("u5-stale"));
  const entry = await db.getVaultOutboxEntry("memory:u5-stale");
  assert.ok(entry);
  assert.equal(await db.giveUpVaultSave(entry.id, { seenOutboxUpdatedAt: entry.updatedAt, seenRecordUpdatedAt: entry.recordUpdatedAt }), "given-up");
  // projection が「やめる」前に読んだ entry で outcome を書こうとする形
  await db.putMemoryProjectionOutcome({ ...entry, status: "pending", heldReason: "write-failed", updatedAt: T2 });
  await db.putVaultOutboxEntry({ ...entry, status: "held", heldReason: "write-failed", updatedAt: T2 });
  const after = await db.getVaultOutboxEntry("memory:u5-stale");
  assert.equal(after?.status, "done", "given-up entry stays done");
  assert.equal(after?.heldReason, null);
});

// ---------------------------------------------------------------------------
// 単位5・案M 契約テスト：保存をやめた版を自動書き手が書かないことの共通原則。
// 書き手の全列挙は vaultWriterRegistry.ts（boundary テストが強制）。ここでは自動書き手
// （旧経路3種・投影4種・再キュー・自動修復対象検査）に同じ契約を表駆動で適用し、
// キュー待機中・投影開始前・別タブ確定・再起動後・古い版・本人による再開を検証する。
// ---------------------------------------------------------------------------

const projection = require("./vaultProjection") as typeof import("./vaultProjection");
const saveLock = require("./vaultSaveLock") as typeof import("./vaultSaveLock");
const autoRepairRun = require("./vaultAutoRepairRun") as typeof import("./vaultAutoRepairRun");

const reflection = (id: string): MemoryObject => ({ ...memory(id), metadata: { ...meta, source: "system-generated" } }) as MemoryObject;

async function giveUp(entryId: string) {
  const entry = await db.getVaultOutboxEntry(entryId);
  assert.ok(entry, `outbox entry ${entryId} exists`);
  assert.equal(await db.giveUpVaultSave(entry.id, { seenOutboxUpdatedAt: entry.updatedAt, seenRecordUpdatedAt: entry.recordUpdatedAt }), "given-up");
  return entry;
}

test("plan M contract: legacy writers refuse a given-up version at execution time (all record types, no ledger mark)", async () => {
  await prepareResyncWorld();
  const v = new MemVault({ ...U4_BASELINE });
  const conv = conversation("m-conv");
  const mem = memory("m-mem");
  const ref = reflection("m-ref");
  const src = source("m-src");
  await db.putConversationWithOutbox(conv);
  await db.putMemoryObjectWithOutbox(mem);
  await db.putMemoryObjectWithOutbox(ref, "reflection");
  await db.putSourceWithOutbox(src);
  await giveUp("conversation:m-conv");
  await giveUp("memory:m-mem");
  await giveUp("reflection:m-ref");
  await giveUp("source:m-src");
  const writers: [string, () => Promise<void>][] = [
    ["conversation", () => vault.writeConversationMarkdown(v.dir(), conv)],
    ["memory", () => vault.writeMemoryObjectMarkdown(v.dir(), mem)],
    ["reflection", () => vault.writeMemoryObjectMarkdown(v.dir(), ref)],
    ["source", () => vault.writeSourceMarkdown(v.dir(), src)],
  ];
  for (const [name, write] of writers) {
    await assert.rejects(write, (e: unknown) => e instanceof vault.VaultSaveGivenUpError, `${name} writer must refuse at execution time`);
  }
  assert.deepEqual([...v.files.keys()].filter((p) => /^(Conversations|Memories|Sources)\//.test(p)), [], "no record file was written");
  for (const key of ["conversation:m-conv", "memory:m-mem", "memory:m-ref", "source:m-src"]) {
    assert.equal(await db.getVaultSyncState(key), undefined, `${key} not marked synced`);
  }
});

test("plan M contract: give-up committed while a write waits in the queue (other tab) still stops the queued write", async () => {
  await prepareResyncWorld();
  const v = new MemVault({ ...U4_BASELINE });
  const conv = conversation("m-queue");
  await db.putConversationWithOutbox(conv);
  // 保存ロックを保持して書き込みをキューで待たせる。その間に別タブ相当の確定（印の commit）が入る。
  let release!: () => void;
  const held = saveLock.withVaultSaveLock(() => new Promise<void>((resolve) => { release = resolve; }));
  const write = vault.writeConversationMarkdown(v.dir(), conv);
  const rejection = assert.rejects(write, (e: unknown) => e instanceof vault.VaultSaveGivenUpError);
  await giveUp("conversation:m-queue");
  release();
  await held;
  await rejection;
  assert.deepEqual([...v.files.keys()].filter((p) => p.startsWith("Conversations/")), [], "queued write did not land after give-up");
  assert.equal(await db.getVaultSyncState("conversation:m-queue"), undefined);
});

test("plan M contract: projection refuses a given-up version for every record type, even when driven directly", async () => {
  await prepareResyncWorld();
  const identity = { id: "current", vaultId: "m-vault", activeVaultEpoch: 0, registryGeneration: null, pairedAt: T, pendingCandidateVaultId: null, updatedAt: T };
  await db.putVaultIdentityRecord(identity as never);
  const v = new MemVault({ ...U4_BASELINE, ".tsumugi/vault-identity.json": JSON.stringify({ vaultId: "m-vault", createdAt: T }) });
  const env = { root: v.dir(), vaultIdentity: identity as never, now: () => T2 };
  await db.putConversationWithOutbox(conversation("m-p-conv"));
  await db.putMemoryObjectWithOutbox(memory("m-p-mem"));
  await db.putMemoryObjectWithOutbox(reflection("m-p-ref"), "reflection");
  await db.putSourceWithOutbox(source("m-p-src"));
  // 駆動側が事前に除外しなかった形：やめる前の entry をそのまま投影へ渡す
  const entries = [
    await giveUp("conversation:m-p-conv"),
    await giveUp("memory:m-p-mem"),
    await giveUp("reflection:m-p-ref"),
    await giveUp("source:m-p-src"),
  ];
  const reconcile = [
    projection.reconcileConversationOutboxEntry,
    projection.reconcileMemoryOutboxEntry,
    projection.reconcileReflectionOutboxEntry,
    projection.reconcileSourceOutboxEntry,
  ];
  for (let i = 0; i < entries.length; i++) {
    const outcome = await reconcile[i](env, { ...entries[i], status: "pending" as const });
    assert.equal(outcome.status, "done", `${entries[i].id}: given-up projection concludes without writing`);
    assert.equal((await db.getVaultOutboxEntry(entries[i].id))?.status, "done", `${entries[i].id}: given-up entry stays done`);
  }
  assert.deepEqual([...v.files.keys()].filter((p) => /^(Conversations|Memories|Sources)\//.test(p)), [], "projection wrote no record file");
});

test("PR201 structural: integrity projection is not skipped for a version edited after giving up the old one", async () => {
  await prepareResyncWorld();
  const identity = { id: "current", vaultId: "m-vault", activeVaultEpoch: 0, registryGeneration: null, pairedAt: T, pendingCandidateVaultId: null, updatedAt: T };
  await db.putVaultIdentityRecord(identity as never);
  const v = new MemVault({ ...U4_BASELINE, ".tsumugi/vault-identity.json": JSON.stringify({ vaultId: "m-vault", createdAt: T }) });
  const env = { root: v.dir(), vaultIdentity: identity as never, now: () => T2 };
  const conv = conversation("m-integrity-newer");
  await db.putConversationWithOutbox(conv);
  await giveUp("conversation:m-integrity-newer");
  const newer = { ...conv, updatedAt: T2, turns: [{ role: "user", content: "編集後の版", timestamp: T2 }] } as Conversation;
  await db.putConversation(newer); // outboxを経由しない編集：done entryは旧版のまま
  await vault.writeConversationMarkdown(v.dir(), newer); // 旧経路で新版は保存先へ届く
  await projection.reconcileDoneVaultOutboxIntegrity(env);
  const entry = await db.getVaultOutboxEntry("conversation:m-integrity-newer");
  assert.equal(entry?.recordUpdatedAt, T2, "verified advancement moves the entry to the current version");
  assert.equal(entry?.status, "done");
});

test("PR201 structural: pending/held outcomes for a version edited after giving up are not discarded by the old marker", async () => {
  await prepareResyncWorld();
  const conv = conversation("m-outcome-newer");
  await db.putConversationWithOutbox(conv);
  const givenUpEntry = await giveUp("conversation:m-outcome-newer");
  const newer = { ...conv, updatedAt: T2, turns: [{ role: "user", content: "編集後の版", timestamp: T2 }] } as Conversation;
  await db.putConversation(newer); // done entryは見送り旧版のまま、canonicalは新版
  // 旧版そのもののoutcomeは従来どおり「やめた」確定を上書きしない
  await db.putProjectionOutcome({ ...givenUpEntry, status: "pending", heldReason: null, updatedAt: T2 });
  assert.equal((await db.getVaultOutboxEntry(givenUpEntry.id))?.status, "done", "given-up version outcome stays refused");
  // 現在版のpending outcome（検証済み前進の後段で失敗した形）は捨てられない
  await db.putProjectionOutcome({ ...givenUpEntry, recordUpdatedAt: T2, status: "pending", heldReason: null,
    attempt: { count: 1, lastError: "index-write-failed", lastAttemptAt: T2 }, updatedAt: T2 }, T);
  let after = await db.getVaultOutboxEntry(givenUpEntry.id);
  assert.equal(after?.recordUpdatedAt, T2, "outbox advances to the current version");
  assert.equal(after?.status, "pending");
  assert.equal(after?.attempt.lastError, "index-write-failed", "retry accounting for the new version is kept");
  // 現在版のheld outcomeも同様
  assert.ok(after);
  await db.putProjectionOutcome({ ...after, status: "held", heldReason: "projection-conflict", updatedAt: T2 });
  after = await db.getVaultOutboxEntry(givenUpEntry.id);
  assert.equal(after?.status, "held");
  assert.equal(after?.heldReason, "projection-conflict");
});

test("PR201 structural: fakeIdb clones on read and write like real IndexedDB", async () => {
  await prepareResyncWorld();
  const conv = conversation("m-clone");
  await db.putConversationWithOutbox(conv);
  const read = await db.getConversation("m-clone");
  assert.ok(read);
  read.turns.push({ role: "user", content: "putなしmutation", timestamp: T2 });
  assert.equal((await db.getConversation("m-clone"))?.turns.length, conv.turns.length,
    "mutating a read result does not persist without a put");
  const entry = await db.getVaultOutboxEntry("conversation:m-clone");
  assert.ok(entry);
  entry.recordUpdatedAt = T2;
  assert.equal((await db.getVaultOutboxEntry("conversation:m-clone"))?.recordUpdatedAt, T,
    "mutating an outbox entry read does not persist without a put");
});

test("plan M contract: automatic requeue and auto-repair do not resurrect a given-up version; explicit resume does", async () => {
  await prepareResyncWorld();
  const v = new MemVault({ ...U4_BASELINE });
  const mem = memory("m-requeue");
  await db.putMemoryObjectWithOutbox(mem);
  await giveUp("memory:m-requeue");
  assert.equal(await db.requeueRecordForVault("memory", "m-requeue", mem.updatedAt), "save-given-up");
  assert.equal((await db.getVaultOutboxEntry("memory:m-requeue"))?.status, "done", "entry was not put back to pending");
  const env = autoRepairRun.createProductionAutoRepairEnv({ root: v.dir(), backend: "test", build: "test", isCancelled: () => false });
  const inspection = await env.inspectTarget({ action: "resave", reason: "save-held", recordType: "memory", recordId: "m-requeue" });
  assert.equal(inspection.blocked, "save-given-up", "auto repair excludes the given-up version");
  // 本人の明示的な再開（競合解消の「保存を再開する」相当）：印が消えて保存待ちへ戻る
  assert.equal(await db.requeueRecordForVault("memory", "m-requeue", mem.updatedAt, T2, { explicitResume: true }), "queued");
  assert.equal((await db.getGivenUpSaves())["memory:m-requeue"], undefined, "marker cleared by explicit resume");
  assert.equal((await db.getVaultOutboxEntry("memory:m-requeue"))?.status, "pending");
});

test("plan M contract: a new version resumes saving; an old given-up snapshot stays refused", async () => {
  await prepareResyncWorld();
  const v = new MemVault({ ...U4_BASELINE });
  const mem = memory("m-version");
  await db.putMemoryObjectWithOutbox(mem);
  await giveUp("memory:m-version");
  const newer = { ...mem, summary: "書き換えた記録", content: "書き換えた記録", updatedAt: T2, metadata: { ...mem.metadata, updatedAt: T2 } } as MemoryObject;
  await db.putMemoryObjectWithOutbox(newer);
  await assert.rejects(() => vault.writeMemoryObjectMarkdown(v.dir(), mem),
    (e: unknown) => e instanceof vault.VaultSaveGivenUpError, "old given-up snapshot is refused");
  await vault.writeMemoryObjectMarkdown(v.dir(), newer);
  const dayFiles = [...v.files.keys()].filter((p) => p.startsWith("Memories/"));
  assert.ok(dayFiles.map((p) => v.text(p)).join("\n").includes("書き換えた記録"), "new version is saved normally");
  assert.equal(await db.getVaultSyncState("memory:m-version"), T2);
});

test("plan M contract: explicit one-time append writes the chosen record without resuming automatic saving", async () => {
  await prepareResyncWorld();
  const v = new MemVault({ ".tsumugi/registry-meta.json": APPEND_LOCAL_BASELINE_META });
  const conv = conversation("m-append"); // baseline より前の記録＝追加選択の候補になる形
  await db.putConversationWithOutbox(conv);
  await giveUp("conversation:m-append");
  const result = await appendLocal.appendLocalRecordsToVault(v.dir(), [{ key: "conversation:m-append", updatedAt: conv.updatedAt }]);
  assert.equal(result.items[0]?.outcome, "written", JSON.stringify(result.items));
  assert.ok([...v.files.keys()].some((p) => p.startsWith("Conversations/")), "explicitly chosen record was appended once");
  assert.equal((await db.getGivenUpSaves())["conversation:m-append"], conv.updatedAt, "marker remains: automatic saving of this version does not resume");
});

test("plan M contract: the given-up marker survives a restart (durable state, no in-memory flag)", async () => {
  await prepareResyncWorld();
  const v = new MemVault({ ...U4_BASELINE });
  const mem = memory("m-restart");
  await db.putMemoryObjectWithOutbox(mem);
  await giveUp("memory:m-restart");
  // 再起動相当：メモリ内状態に頼らず、永続化された印だけから判定されることを確認する
  assert.equal(await db.isSaveGivenUp(["memory:m-restart"], mem.updatedAt), true);
  assert.equal(await db.isSaveGivenUp(["memory:no-such-record"], undefined as never), false, "a missing marker never matches a missing version");
  const result = await vault.flushPendingToVault(v.dir());
  assert.equal(result.failedCount, 0, JSON.stringify(result));
  assert.deepEqual([...v.files.keys()].filter((p) => p.startsWith("Memories/")), [], "flush after restart does not write the given-up version");
});

test("plan M stage1 contract: a stale snapshot superseded while queued is refused at execution time (all record types)", async () => {
  await prepareResyncWorld();
  const v = new MemVault({ ...U4_BASELINE });
  const conv = conversation("m-stale-conv");
  const mem = memory("m-stale-mem");
  const src = source("m-stale-src");
  await db.putConversationWithOutbox(conv);
  await db.putMemoryObjectWithOutbox(mem);
  await db.putSourceWithOutbox(src);
  // キュー待機中・別タブ相当：canonical が新しい版へ進んだ後に、古い snapshot が実行される形
  await db.putConversationWithOutbox({ ...conv, updatedAt: T2 } as Conversation);
  await db.putMemoryObjectWithOutbox({ ...mem, summary: "新しい版", content: "新しい版", updatedAt: T2, metadata: { ...mem.metadata, updatedAt: T2 } } as MemoryObject);
  await db.putSourceWithOutbox({ ...src, content: "新しい本文", updatedAt: T2 } as Source);
  const writers: [string, () => Promise<void>][] = [
    ["conversation", () => vault.writeConversationMarkdown(v.dir(), conv)],
    ["memory", () => vault.writeMemoryObjectMarkdown(v.dir(), mem)],
    ["source", () => vault.writeSourceMarkdown(v.dir(), src)],
  ];
  for (const [name, write] of writers) {
    await assert.rejects(write, (e: unknown) => e instanceof vault.VaultStaleSnapshotError, `${name}: stale snapshot must not overwrite the newer version`);
  }
  assert.deepEqual([...v.files.keys()].filter((p) => /^(Conversations|Memories|Sources)\//.test(p)), [], "no stale record file was written");
  for (const key of ["conversation:m-stale-conv", "memory:m-stale-mem", "source:m-stale-src"]) {
    assert.equal(await db.getVaultSyncState(key), undefined, `${key} ledger did not regress to the stale version`);
  }
  // flush は古い版を失敗・保留に数えない（新しい版はその版の経路が書く）
  const result = await vault.flushPendingToVault(v.dir());
  assert.equal(result.failedCount, 0, JSON.stringify(result));
});

test("plan M stage1 contract: a timed-out write remains a visible detached tail; the common gate refuses until it lands, and the ledger does not advance", async () => {
  await prepareResyncWorld();
  const v = new MemVault({ ...U4_BASELINE });
  const conv = conversation("m-tail");
  await db.putConversationWithOutbox(conv);
  await vault.writeConversationMarkdown(v.dir(), conv);
  assert.equal(await db.getVaultSyncState("conversation:m-tail"), T);
  const path = `Conversations/${vault.fileNameFor(conv.id, conv.startedAt)}`;
  const newer = { ...conv, updatedAt: T2, turns: [{ role: "user", content: "更新後の発言", timestamp: T2 }] } as Conversation;
  await db.putConversationWithOutbox(newer);
  let release!: () => void;
  v.hangClose.set(path, new Promise<void>((resolve) => { release = resolve; }));
  vault.__setVaultWriteTimeoutMsForTests(50);
  try {
    await assert.rejects(() => vault.writeConversationMarkdown(v.dir(), newer),
      (e: unknown) => e instanceof vault.VaultWriteTimeoutError, "the write times out and detaches");
  } finally {
    vault.__setVaultWriteTimeoutMsForTests(null);
  }
  // 残り処理が着地し得る間、共通ゲート（「やめる」確定・直接書き込みが通る）は拒否する
  assert.equal(vault.hasAnyDetachedVaultWriteInFlight(), true);
  await assert.rejects(() => vault.assertNoDetachedVaultWriteInFlight(),
    (e: unknown) => e instanceof vault.DetachedVaultWriteInFlightError);
  assert.equal(await db.getVaultSyncState("conversation:m-tail"), T, "ledger does not advance for a timed-out write");
  release();
  for (let i = 0; i < 100 && vault.hasAnyDetachedVaultWriteInFlight(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(vault.hasAnyDetachedVaultWriteInFlight(), false, "tail settles after landing");
  await vault.assertNoDetachedVaultWriteInFlight();
  assert.ok(v.text(path).includes("更新後の発言"), "the detached tail landed (this is why confirmation must wait for the gate)");
  assert.equal(await db.getVaultSyncState("conversation:m-tail"), T, "ledger still does not advance from the tail alone; the next save/flush verifies");
});

test("plan M stage1 contract: skeleton creation never overwrites an existing index.json and creates a missing one", async () => {
  await prepareResyncWorld();
  const existing = JSON.stringify({ "some-record": "Conversations/some-record.md" }, null, 2);
  const v = new MemVault({ ".tsumugi/index.json": existing, ".tsumugi/schema-version.json": JSON.stringify({ schemaVersion: "0.1" }) });
  await vault.ensureVaultSkeleton(v.dir());
  assert.equal(v.text(".tsumugi/index.json"), existing, "existing index entries are preserved");
  const empty = new MemVault({});
  await vault.ensureVaultSkeleton(empty.dir());
  assert.equal(empty.text(".tsumugi/index.json"), JSON.stringify({}, null, 2), "missing index is created");
  assert.ok(empty.files.has(".tsumugi/schema-version.json"), "missing schema-version is created");
});

// ---------------------------------------------------------------------------
// 第1段階統合（案M＋F4）契約テスト：版一致のみ書く／中止区分／意思marker破損／
// 全削除marker実行時点再確認／確定ゲート。架空データのみ。
// ---------------------------------------------------------------------------

const attentionRecord = require("./vaultAttentionRecord") as typeof import("./vaultAttentionRecord");
const fakeIdb = require(path.join(OUT, "lib/fakeIdb.js")) as { openDB: (name: string, version: number) => Promise<{ put: (store: string, value: unknown, key: string) => Promise<void> }> };

test("stage1 integration: a newer snapshot after explicit re-baselining, a missing canonical, and an explicit one-time mismatch are all refused without ledger advance", async () => {
  await prepareResyncWorld();
  const v = new MemVault({ ...U4_BASELINE });
  const conv = conversation("i-rebased");
  await db.putConversationWithOutbox(conv); // 明示再基準化後のcanonicalは古い版
  const newer = { ...conv, updatedAt: T2 } as Conversation;
  await assert.rejects(() => vault.writeConversationMarkdown(v.dir(), newer),
    (e: unknown) => e instanceof vault.VaultStaleSnapshotError && e.reason === "superseded",
    "queued newer snapshot must not overwrite the explicit re-baselining decision");
  await assert.rejects(() => vault.writeConversationMarkdown(v.dir(), newer, "interactive", undefined, { userConfirmedWrite: true }),
    (e: unknown) => e instanceof vault.VaultStaleSnapshotError, "explicit one-time also stops on version mismatch");
  const ghost = conversation("i-ghost");
  await assert.rejects(() => vault.writeConversationMarkdown(v.dir(), ghost),
    (e: unknown) => e instanceof vault.VaultStaleSnapshotError && e.reason === "canonical-missing",
    "canonical absence refuses (deleted-record resurrection window closed)");
  assert.deepEqual([...v.files.keys()].filter((p) => p.startsWith("Conversations/")), []);
  assert.equal(await db.getVaultSyncState("conversation:i-rebased"), undefined);
});

test("stage1 integration: flush counts a superseded-but-unreflected version separately (not failed/held), and a re-drive writes the current version", async () => {
  await prepareResyncWorld();
  const v = new MemVault({ ...U4_BASELINE });
  const conv = conversation("i-flush-stale");
  await db.putConversationWithOutbox(conv);
  let release!: () => void;
  const held = saveLock.withVaultSaveLock(() => new Promise<void>((resolve) => { release = resolve; }));
  const flushing = vault.flushPendingToVault(v.dir());
  // flushが列挙した後にcanonicalが進む（キュー待機中の版ずれ）
  await new Promise((r) => setTimeout(r, 20));
  await db.putConversationWithOutbox({ ...conv, updatedAt: T2, turns: [{ role: "user", content: "新しい版", timestamp: T2 }] } as Conversation);
  release();
  await held;
  const result = await flushing;
  assert.equal(result.failedCount, 0, JSON.stringify(result));
  assert.equal(result.heldCount, 0, JSON.stringify(result));
  assert.equal(result.supersededUnreflectedCount, 1, "current version unreflected is reported for switch safety / re-drive only");
  const second = await vault.flushPendingToVault(v.dir());
  assert.equal(second.supersededUnreflectedCount, 0, JSON.stringify(second));
  assert.equal(await db.getVaultSyncState("conversation:i-flush-stale"), T2, "re-drive writes and ledgers the current version");
});

test("stage1 integration: a corrupt given-up marker stops automatic writers (not as failure), explicit one-time still works, and the explicit clear is the exit", async () => {
  await prepareResyncWorld();
  const v = new MemVault({ ...U4_BASELINE });
  const conv = conversation("i-corrupt-marker");
  await db.putConversationWithOutbox(conv);
  const rawDb = await fakeIdb.openDB("tsumugi", 6);
  await rawDb.put("settings", "{broken-json", db.GIVEN_UP_SAVE_KEY);
  await assert.rejects(() => vault.writeConversationMarkdown(v.dir(), conv),
    (e: unknown) => e instanceof vault.VaultIntentMarkerCorruptError, "corrupt intent must not fail open");
  const flushed = await vault.flushPendingToVault(v.dir());
  assert.equal(flushed.failedCount, 1, "intent unknown is unreflected: counted so a vault switch stops instead of clearing the only copy");
  assert.equal(flushed.heldCount, 0);
  assert.equal((await db.readVaultSaveProgress()).intentMarkersCorrupt, true, "corruption itself is surfaced, not hidden");
  // 明示1回限りは止めない（出口を塞がない）。ただし版一致が前提。
  await vault.writeConversationMarkdown(v.dir(), conv, "interactive", undefined, { userConfirmedWrite: true });
  const inspected = await db.inspectIntentMarkers();
  assert.equal(inspected.length, 1);
  assert.ok(inspected[0].rawPreview.includes("broken-json"), "content can be viewed before clearing");
  assert.deepEqual(await db.clearCorruptIntentMarkers(), [db.GIVEN_UP_SAVE_KEY]);
  assert.equal((await db.readVaultSaveProgress()).intentMarkersCorrupt, false);
  await vault.writeConversationMarkdown(v.dir(), conv); // 自動保存が再開する
});

test("PR201 structural: corrupt intent marker counts every record type unreflected in flush (switch must stop), never as given-up", async () => {
  await prepareResyncWorld();
  const v = new MemVault({ ...U4_BASELINE });
  await db.putConversationWithOutbox(conversation("i-corrupt-conv"));
  await db.putMemoryObjectWithOutbox(memory("i-corrupt-mem"));
  await db.putSourceWithOutbox(source("i-corrupt-src"));
  const rawDb = await fakeIdb.openDB("tsumugi", 6);
  await rawDb.put("settings", "{broken-json", db.GIVEN_UP_SAVE_KEY);
  const flushed = await vault.flushPendingToVault(v.dir());
  assert.equal(flushed.writtenCount, 0, JSON.stringify(flushed));
  assert.equal(flushed.failedCount, 3, "conversation/memory/source all unreflected while intent is unknown");
  assert.ok(!(vault.VaultIntentMarkerCorruptError.prototype instanceof vault.VaultSaveGivenUpError),
    "intent-unknown is not a subclass of given-up-confirmed");
  await db.clearCorruptIntentMarkers();
});

test("PR201 structural: give-up and accept-divergence refuse a canonical version edited after confirmation", async () => {
  await prepareResyncWorld();
  await db.putMemoryObjectWithOutbox(memory("i-seen-version"));
  const entry = await db.getVaultOutboxEntry("memory:i-seen-version");
  assert.ok(entry);
  // 別タブ編集：canonicalだけが進み、outbox時刻は確認時点のまま
  await db.putMemoryObject({ ...memory("i-seen-version"), updatedAt: T2 });
  assert.equal(await db.giveUpVaultSave(entry.id, { seenOutboxUpdatedAt: entry.updatedAt, seenRecordUpdatedAt: T }),
    "changed", "unconfirmed newer version is never given up");
  assert.equal(await db.acceptOutboxDivergence(entry.id, { vaultCopyVerified: true, seenOutboxUpdatedAt: entry.updatedAt, seenRecordUpdatedAt: T }),
    "changed", "unconfirmed newer version is never closed as accepted divergence");
  const after = await db.getVaultOutboxEntry(entry.id);
  assert.notEqual(after?.status, "done", "entry stays open for the unconfirmed version");
});

test("PR201 structural: stale pending outcome preserves retry accounting without advancing or closing the entry", async () => {
  await prepareResyncWorld();
  const conv = conversation("i-stale-accounting");
  await db.putConversationWithOutbox(conv);
  const entry = await db.getVaultOutboxEntry("conversation:i-stale-accounting");
  assert.ok(entry);
  // canonicalだけが新しい版へ進む（outboxを経由しないwriter）
  await db.putConversation({ ...conv, updatedAt: T2, turns: [{ role: "user", content: "新しい版", timestamp: T2 }] } as Conversation);
  await db.putProjectionOutcome({ ...entry, status: "pending", heldReason: null,
    attempt: { count: entry.attempt.count + 1, lastError: "outbox-entry-stale", lastAttemptAt: T2 }, updatedAt: T2 });
  const after = await db.getVaultOutboxEntry(entry.id);
  assert.equal(after?.attempt.count, entry.attempt.count + 1, "attempt increment is preserved");
  assert.equal(after?.attempt.lastError, "outbox-entry-stale");
  assert.equal(after?.recordUpdatedAt, entry.recordUpdatedAt, "entry version does not advance without proof");
  assert.equal(after?.status, "pending", "entry is not closed");
});

test("PR201 structural: retrying a stale save queues the current canonical version atomically", async () => {
  await prepareResyncWorld();
  const conv = conversation("i-stale-retry");
  await db.putConversationWithOutbox(conv);
  await db.putConversation({ ...conv, updatedAt: T2, turns: [{ role: "user", content: "新しい版", timestamp: T2 }] } as Conversation);
  assert.equal(await db.retryOutboxEntry("conversation:i-stale-retry", T2, { seenRecordUpdatedAt: T }), "changed",
    "a version beyond the confirmed one is not queued under the old confirmation");
  assert.equal(await db.retryOutboxEntry("conversation:i-stale-retry", T2, { seenRecordUpdatedAt: T2 }), "retried");
  const after = await db.getVaultOutboxEntry("conversation:i-stale-retry");
  assert.equal(after?.recordUpdatedAt, T2, "current canonical version is queued");
  assert.equal(after?.status, "pending");
  assert.equal(after?.attempt.count, 0);
});

test("stage1 integration: wipe marker committed while queued stops the write at execution time; the common gate also refuses", async () => {
  await prepareResyncWorld();
  const v = new MemVault({ ...U4_BASELINE });
  const conv = conversation("i-wipe-queue");
  await db.putConversationWithOutbox(conv);
  const store = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, value: string) => { store.set(k, value); },
    removeItem: (k: string) => { store.delete(k); },
  };
  try {
    let release!: () => void;
    const held = saveLock.withVaultSaveLock(() => new Promise<void>((resolve) => { release = resolve; }));
    const write = vault.writeConversationMarkdown(v.dir(), conv);
    const rejection = assert.rejects(write, (e: unknown) => (e as Error).name === "WipeInProgressError");
    await new Promise((r) => setTimeout(r, 20)); // ロック保持が始まり、書き込みがキューで待つまで
    store.set("tsumugi:wipe:v1", "1"); // キュー待機中に全削除が確定
    release();
    await held;
    await rejection;
    await assert.rejects(() => vault.assertNoDetachedVaultWriteInFlight(),
      (e: unknown) => (e as Error).name === "WipeInProgressError", "direct-writer common gate re-checks the wipe marker");
    assert.deepEqual([...v.files.keys()].filter((p) => p.startsWith("Conversations/")), [], "queued write did not land after wipe");
  } finally {
    delete (globalThis as { localStorage?: unknown }).localStorage;
  }
});

test("stage1 integration: accept-divergence confirmation is refused while a detached tail can still land", async () => {
  await prepareResyncWorld();
  const v = new MemVault({ ...U4_BASELINE });
  const conv = conversation("i-accept-tail");
  await db.putConversationWithOutbox(conv);
  await vault.writeConversationMarkdown(v.dir(), conv);
  const entry = await db.getVaultOutboxEntry("conversation:i-accept-tail");
  assert.ok(entry);
  const path = `Conversations/${vault.fileNameFor(conv.id, conv.startedAt)}`;
  const newer = { ...conv, updatedAt: T2, turns: [{ role: "user", content: "更新後の発言", timestamp: T2 }] } as Conversation;
  await db.putConversationWithOutbox(newer);
  let release!: () => void;
  v.hangClose.set(path, new Promise<void>((resolve) => { release = resolve; }));
  vault.__setVaultWriteTimeoutMsForTests(50);
  try {
    await assert.rejects(() => vault.writeConversationMarkdown(v.dir(), newer),
      (e: unknown) => e instanceof vault.VaultWriteTimeoutError);
  } finally {
    vault.__setVaultWriteTimeoutMsForTests(null);
  }
  const current = await db.getVaultOutboxEntry("conversation:i-accept-tail");
  assert.ok(current);
  assert.equal(await attentionRecord.confirmAcceptOutboxDivergence(current.id, current.updatedAt, T2), "detached-write-in-flight",
    "confirmation premise could change when the tail lands, so it must not confirm");
  assert.equal(await attentionRecord.confirmRemoveOrphanOutboxEntry(current.id, { seenOutboxUpdatedAt: current.updatedAt }), "detached-write-in-flight");
  release();
  for (let i = 0; i < 100 && vault.hasAnyDetachedVaultWriteInFlight(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(vault.hasAnyDetachedVaultWriteInFlight(), false);
});

// ---------------------------------------------------------------------------
// index/history の lenient RMW（2026-12-28 作業1：既存記録の保護）
// 破損・読み取り失敗を「空」と取り違えて書き戻すと、既存entryが丸ごと落ちる。
// registry shard（A-05）と同じ strict 更新パターンで、不在だけを空として扱う。
// ---------------------------------------------------------------------------

const prim = vault.vaultRecoveryPrimitives;
const isManagedIndexUnreadable = (e: unknown) => e instanceof vault.VaultManagedIndexUnreadableError;

test("index RMW: a corrupt index.json is refused — diagnosable error, bytes untouched, no entry dropped", async () => {
  const corrupt = '{"fic-old-1":"Conversations/old1.md","fic-old-2":"Conversations/old2.md"'; // torn write
  const v = new MemVault({ ".tsumugi/index.json": corrupt });
  await assert.rejects(prim.updateIndex(v.dir(), "fic-new", "Conversations/new.md"), isManagedIndexUnreadable);
  assert.equal(v.text(".tsumugi/index.json"), corrupt);
});

test("index RMW: a transient read failure refuses the update and preserves healthy entries; retry then succeeds", async () => {
  const healthy = JSON.stringify({ "fic-old": "Conversations/old.md" }, null, 2);
  const v = new MemVault({ ".tsumugi/index.json": healthy });
  v.failReads.add(".tsumugi/index.json");
  await assert.rejects(prim.updateIndex(v.dir(), "fic-new", "Conversations/new.md"), isManagedIndexUnreadable);
  v.failReads.delete(".tsumugi/index.json");
  assert.equal(v.text(".tsumugi/index.json"), healthy);
  await prim.updateIndex(v.dir(), "fic-new", "Conversations/new.md");
  const index = JSON.parse(v.text(".tsumugi/index.json"));
  assert.equal(index["fic-old"], "Conversations/old.md");
  assert.equal(index["fic-new"], "Conversations/new.md");
});

test("index RMW: a genuinely absent index.json is created (absence is not corruption)", async () => {
  const v = new MemVault();
  await prim.updateIndex(v.dir(), "fic-new", "Conversations/new.md");
  assert.deepEqual(JSON.parse(v.text(".tsumugi/index.json")), { "fic-new": "Conversations/new.md" });
});

test("index RMW: a parseable but malformed index.json (array / string / null) is refused untouched", async () => {
  for (const malformed of ["[]", '"Conversations/old.md"', "null", "42"]) {
    const v = new MemVault({ ".tsumugi/index.json": malformed });
    await assert.rejects(prim.updateIndex(v.dir(), "fic-new", "Conversations/new.md"), isManagedIndexUnreadable, malformed);
    assert.equal(v.text(".tsumugi/index.json"), malformed);
  }
});

test("index RMW: an empty (0-byte) index.json is corruption, not absence", async () => {
  const v = new MemVault({ ".tsumugi/index.json": "" });
  await assert.rejects(prim.updateIndex(v.dir(), "fic-new", "Conversations/new.md"), isManagedIndexUnreadable);
  assert.equal(v.text(".tsumugi/index.json"), "");
});

const histUpdate = { kind: "conversation", id: "fic-conv-new", day: "2026-10-20", mode: "conversation", turnCount: 3 } as const;
const healthyMonth = () => JSON.stringify({
  version: 2, month: "2026-10",
  days: { "2026-10-19": { conversations: [{ id: "fic-conv-old", mode: "conversation", turnCount: 2 }], normalMemories: [], reflections: [] } },
}, null, 2);
const healthyMeta = () => JSON.stringify({
  version: 1, updatedAt: T,
  months: { "2026-09": { memories: 5, conversations: 4 }, "2026-10": { memories: 0, conversations: 1 } },
  totalMemories: 5, totalConversations: 5,
}, null, 2);

test("history RMW: a corrupt month file is refused — month and meta bytes both untouched", async () => {
  const corrupt = '{"version":2,"month":"2026-10","days":{"2026-10-19":';
  const metaText = healthyMeta();
  const v = new MemVault({ ".tsumugi/history/2026-10.json": corrupt, ".tsumugi/history-meta.json": metaText });
  await assert.rejects(prim.updateHistoryIndex(v.dir(), { ...histUpdate }), isManagedIndexUnreadable);
  assert.equal(v.text(".tsumugi/history/2026-10.json"), corrupt);
  assert.equal(v.text(".tsumugi/history-meta.json"), metaText);
});

test("history RMW: a corrupt history-meta.json is refused before any write — the month file is not partially updated", async () => {
  const monthText = healthyMonth();
  const corruptMeta = '{"version":1,"months":{"2026-09":{"memories":5,';
  const v = new MemVault({ ".tsumugi/history/2026-10.json": monthText, ".tsumugi/history-meta.json": corruptMeta });
  await assert.rejects(prim.updateHistoryIndex(v.dir(), { ...histUpdate }), isManagedIndexUnreadable);
  assert.equal(v.text(".tsumugi/history/2026-10.json"), monthText, "no partial month write");
  assert.equal(v.text(".tsumugi/history-meta.json"), corruptMeta);
});

test("history RMW: transient read failures (month / meta) refuse the update and preserve healthy entries", async () => {
  for (const failing of [".tsumugi/history/2026-10.json", ".tsumugi/history-meta.json"]) {
    const monthText = healthyMonth(); const metaText = healthyMeta();
    const v = new MemVault({ ".tsumugi/history/2026-10.json": monthText, ".tsumugi/history-meta.json": metaText });
    v.failReads.add(failing);
    await assert.rejects(prim.updateHistoryIndex(v.dir(), { ...histUpdate }), isManagedIndexUnreadable, failing);
    v.failReads.delete(failing);
    assert.equal(v.text(".tsumugi/history/2026-10.json"), monthText);
    assert.equal(v.text(".tsumugi/history-meta.json"), metaText);
    // retry after the transient failure converges, preserving the old day and the other month
    await prim.updateHistoryIndex(v.dir(), { ...histUpdate });
    const month = JSON.parse(v.text(".tsumugi/history/2026-10.json"));
    assert.equal(month.days["2026-10-19"].conversations[0].id, "fic-conv-old");
    assert.equal(month.days["2026-10-20"].conversations[0].id, "fic-conv-new");
    const metaAfter = JSON.parse(v.text(".tsumugi/history-meta.json"));
    assert.deepEqual(metaAfter.months["2026-09"], { memories: 5, conversations: 4 });
    assert.deepEqual(metaAfter.months["2026-10"], { memories: 0, conversations: 2 });
    assert.equal(metaAfter.totalMemories, 5);
    assert.equal(metaAfter.totalConversations, 6);
  }
});

test("history RMW: absent month and meta are created with correct aggregates", async () => {
  const v = new MemVault();
  await prim.updateHistoryIndex(v.dir(), { ...histUpdate });
  const month = JSON.parse(v.text(".tsumugi/history/2026-10.json"));
  assert.equal(month.days["2026-10-20"].conversations[0].id, "fic-conv-new");
  const metaAfter = JSON.parse(v.text(".tsumugi/history-meta.json"));
  assert.deepEqual(metaAfter.months, { "2026-10": { memories: 0, conversations: 1 } });
  assert.equal(metaAfter.totalConversations, 1);
});

test("history RMW: a v1 month keeps its v1 days and the other meta months (old-format compatibility)", async () => {
  const v1Month = JSON.stringify({
    version: 1, month: "2026-10",
    days: { "2026-10-19": { conversationIds: ["fic-conv-old"], normalMemoryCount: 2, reflectionIds: ["fic-ref-old"], memoryCount: 3 } },
  }, null, 2);
  const v = new MemVault({ ".tsumugi/history/2026-10.json": v1Month, ".tsumugi/history-meta.json": healthyMeta() });
  await prim.updateHistoryIndex(v.dir(), { ...histUpdate });
  const month = JSON.parse(v.text(".tsumugi/history/2026-10.json"));
  assert.deepEqual(month.days["2026-10-19"], { conversationIds: ["fic-conv-old"], normalMemoryCount: 2, reflectionIds: ["fic-ref-old"], memoryCount: 3 });
  assert.equal(month.days["2026-10-20"].conversations[0].id, "fic-conv-new", "new day is v2 (existing behaviour); the v1 day beside it is untouched");
  const metaAfter = JSON.parse(v.text(".tsumugi/history-meta.json"));
  assert.deepEqual(metaAfter.months["2026-09"], { memories: 5, conversations: 4 });
});

test("history RMW: malformed shapes (days / day entry / months / aggregate) are refused untouched", async () => {
  const cases: Record<string, string>[] = [
    { ".tsumugi/history/2026-10.json": JSON.stringify({ version: 2, month: "2026-10", days: [] }), ".tsumugi/history-meta.json": healthyMeta() },
    { ".tsumugi/history/2026-10.json": JSON.stringify({ version: 2, month: "2026-10", days: { "2026-10-19": { conversations: "x" } } }), ".tsumugi/history-meta.json": healthyMeta() },
    { ".tsumugi/history/2026-10.json": JSON.stringify({ version: 1, month: "2026-10", days: { "2026-10-19": { conversationIds: ["a"] } } }), ".tsumugi/history-meta.json": healthyMeta() },
    { ".tsumugi/history/2026-10.json": healthyMonth(), ".tsumugi/history-meta.json": JSON.stringify({ version: 1, months: [] }) },
    { ".tsumugi/history/2026-10.json": healthyMonth(), ".tsumugi/history-meta.json": JSON.stringify({ version: 1, months: { "2026-09": { memories: "5", conversations: 4 } }, totalMemories: 5, totalConversations: 4 }) },
  ];
  for (const files of cases) {
    const v = new MemVault(files);
    await assert.rejects(prim.updateHistoryIndex(v.dir(), { ...histUpdate }), isManagedIndexUnreadable, JSON.stringify(files));
    for (const [p, text] of Object.entries(files)) assert.equal(v.text(p), text);
  }
});

test("history RMW: meta totals missing entirely are refilled from months (recovery compatibility), other months preserved", async () => {
  const metaNoTotals = JSON.stringify({ version: 1, updatedAt: T, months: { "2026-09": { memories: 5, conversations: 4 } } }, null, 2);
  const v = new MemVault({ ".tsumugi/history/2026-10.json": healthyMonth(), ".tsumugi/history-meta.json": metaNoTotals });
  await prim.updateHistoryIndex(v.dir(), { ...histUpdate });
  const metaAfter = JSON.parse(v.text(".tsumugi/history-meta.json"));
  assert.deepEqual(metaAfter.months["2026-09"], { memories: 5, conversations: 4 });
  assert.equal(metaAfter.totalMemories, 5);
  assert.equal(metaAfter.totalConversations, 6);
});

test("history RMW: lazy day-upgrade (upgradeHistoryDayToV2) also refuses a corrupt month file untouched", async () => {
  const corrupt = '{"version":1,"days":{';
  const v = new MemVault({ ".tsumugi/history/2026-10.json": corrupt });
  await assert.rejects(
    vault.upgradeHistoryDayToV2(v.dir(), "2026-10-20", { conversations: [], normalMemories: [], reflections: [] }),
    isManagedIndexUnreadable,
  );
  assert.equal(v.text(".tsumugi/history/2026-10.json"), corrupt);
});

test("history RMW: orphan row removal refuses a malformed history-meta.json before writing the month file", async () => {
  const month = JSON.stringify({ version: 2, month: "2026-10", days: { "2026-10-20": { conversations: [{ id: "fic-orphan", mode: "conversation", turnCount: 1 }], normalMemories: [], reflections: [] } } }, null, 2);
  const metaBad = JSON.stringify({ version: 1, updatedAt: T, months: [{ memories: 5, conversations: 4 }], totalMemories: 5, totalConversations: 4 }, null, 2);
  const v = new MemVault({ ".tsumugi/history/2026-10.json": month, ".tsumugi/history-meta.json": metaBad });
  await assert.rejects(vault.removeVaultHistoryRecordRows(v.dir(), "conversation", "fic-orphan"), isManagedIndexUnreadable);
  assert.equal(v.text(".tsumugi/history/2026-10.json"), month, "no partial month write");
  assert.equal(v.text(".tsumugi/history-meta.json"), metaBad);
});

test("history RMW: orphan row removal on healthy files still removes the row and preserves other months", async () => {
  const month = JSON.stringify({ version: 2, month: "2026-10", days: { "2026-10-20": { conversations: [{ id: "fic-orphan", mode: "conversation", turnCount: 1 }, { id: "fic-keep", mode: "conversation", turnCount: 1 }], normalMemories: [], reflections: [] } } }, null, 2);
  const v = new MemVault({ ".tsumugi/history/2026-10.json": month, ".tsumugi/history-meta.json": healthyMeta() });
  assert.equal(await vault.removeVaultHistoryRecordRows(v.dir(), "conversation", "fic-orphan"), 1);
  const after = JSON.parse(v.text(".tsumugi/history/2026-10.json"));
  assert.deepEqual(after.days["2026-10-20"].conversations.map((c: { id: string }) => c.id), ["fic-keep"]);
  assert.deepEqual(JSON.parse(v.text(".tsumugi/history-meta.json")).months["2026-09"], { memories: 5, conversations: 4 });
});

// F2 第1段階の補強（2026-12-28）：未知フィールド保持・v1/v2混在・エラー種別。
// 形状判定は書き手と投影側の事前確認で共有する（vaultProjection側の分類は
// save-foundationスイートで確認する）。

test("index/history RMW: unknown fields survive a rewrite (top level, target day, updated row, meta aggregate)", async () => {
  const month = JSON.stringify({
    version: 2, month: "2026-10", futureMonthField: { keep: true },
    days: {
      "2026-10-20": {
        conversations: [{ id: "fic-conv-new", mode: "conversation", turnCount: 1, futureRowField: "keep" }],
        normalMemories: [], reflections: [], futureDayField: 42,
      },
      "2026-10-19": { conversationIds: ["fic-conv-old"], normalMemoryCount: 1, reflectionIds: [], memoryCount: 1, futureV1Field: "keep" },
    },
  }, null, 2);
  const meta = JSON.stringify({
    version: 1, updatedAt: T, futureMetaField: "keep",
    months: { "2026-10": { memories: 1, conversations: 1, futureAggregateField: 7 } },
    totalMemories: 1, totalConversations: 1,
  }, null, 2);
  const v = new MemVault({ ".tsumugi/history/2026-10.json": month, ".tsumugi/history-meta.json": meta });
  await prim.updateHistoryIndex(v.dir(), { ...histUpdate });
  const after = JSON.parse(v.text(".tsumugi/history/2026-10.json"));
  assert.deepEqual(after.futureMonthField, { keep: true });
  assert.equal(after.days["2026-10-20"].futureDayField, 42);
  assert.equal(after.days["2026-10-20"].conversations[0].futureRowField, "keep");
  assert.equal(after.days["2026-10-20"].conversations[0].turnCount, 3, "known fields still update");
  assert.equal(after.days["2026-10-19"].futureV1Field, "keep", "the v1 day beside the v2 day is untouched");
  const metaAfter = JSON.parse(v.text(".tsumugi/history-meta.json"));
  assert.equal(metaAfter.futureMetaField, "keep");
  assert.equal(metaAfter.months["2026-10"].futureAggregateField, 7);
  assert.deepEqual(
    { memories: metaAfter.months["2026-10"].memories, conversations: metaAfter.months["2026-10"].conversations },
    { memories: 1, conversations: 2 },
  );
});

test("history RMW: a mixed v1/v2 month updates the v1 day in v1 shape and keeps the v2 day", async () => {
  const month = JSON.stringify({
    version: 2, month: "2026-10",
    days: {
      "2026-10-19": { conversationIds: ["fic-conv-old"], normalMemoryCount: 2, reflectionIds: ["fic-ref-old"], memoryCount: 3 },
      "2026-10-20": { conversations: [{ id: "fic-conv-v2", mode: "conversation", turnCount: 1 }], normalMemories: [], reflections: [] },
    },
  }, null, 2);
  const v = new MemVault({ ".tsumugi/history/2026-10.json": month, ".tsumugi/history-meta.json": healthyMeta() });
  await prim.updateHistoryIndex(v.dir(), { kind: "conversation", id: "fic-conv-added", day: "2026-10-19", mode: "conversation", turnCount: 1 });
  const after = JSON.parse(v.text(".tsumugi/history/2026-10.json"));
  assert.deepEqual(after.days["2026-10-19"].conversationIds, ["fic-conv-old", "fic-conv-added"]);
  assert.equal(after.days["2026-10-19"].normalMemoryCount, 2);
  assert.equal(after.days["2026-10-20"].conversations[0].id, "fic-conv-v2");
});

test("managed index errors distinguish deterministic corruption (empty / structure) from a possibly transient read failure", async () => {
  const kindOf = async (files: Record<string, string>) => {
    const v = new MemVault(files);
    try {
      await prim.updateIndex(v.dir(), "fic-new", "Conversations/new.md");
      return "no-error";
    } catch (e) {
      return e instanceof vault.VaultManagedIndexUnreadableError ? e.kind : "other";
    }
  };
  assert.equal(await kindOf({ ".tsumugi/index.json": "" }), "empty");
  assert.equal(await kindOf({ ".tsumugi/index.json": "[]" }), "structure");
  assert.equal(await kindOf({ ".tsumugi/index.json": "{broken" }), "unreadable");
});

test("history RMW: shape validators shared with the projection pre-check accept v1/v2/mixed and reject unusable shapes", () => {
  assert.equal(vault.isVaultIndexShape({ a: "Conversations/a.md" }), true);
  assert.equal(vault.isVaultIndexShape([]), false);
  assert.equal(vault.isHistoryMonthIndexShape(JSON.parse(healthyMonth())), true);
  assert.equal(vault.isHistoryMonthIndexShape({ version: 2, month: "2026-10", days: [] }), false);
  assert.equal(vault.isHistoryMetaShape(JSON.parse(healthyMeta())), true);
  assert.equal(vault.isHistoryMetaShape({ version: 1, months: [] }), false);
  // totals are derived: missing totals stay usable (recovery compatibility)
  assert.equal(vault.isHistoryMetaShape({ version: 1, months: {} }), true);
});

// ---------------------------------------------------------------------------
// 第1段階・残存判断点（2026-12-29）：全削除marker読み取り不能／台帳不正値／
// detached tail案内文。架空データのみ。
// ---------------------------------------------------------------------------

test("residual: an unreadable wipe marker is not treated as absent; writes stop and resume once readable again", async () => {
  await prepareResyncWorld();
  const v = new MemVault({ ...U4_BASELINE });
  const conv = conversation("r-wipe-unreadable");
  await db.putConversationWithOutbox(conv);
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: () => { throw new Error("SecurityError: access denied"); },
    setItem: () => { throw new Error("SecurityError: access denied"); },
    removeItem: () => { throw new Error("SecurityError: access denied"); },
  };
  try {
    await assert.rejects(() => vault.writeConversationMarkdown(v.dir(), conv),
      (e: unknown) => (e as Error).name === "WipeInProgressError" && /確認できない/.test((e as Error).message),
      "unreadable marker state stops the vault write (not fail-open)");
    await assert.rejects(() => vault.assertNoDetachedVaultWriteInFlight(),
      (e: unknown) => (e as Error).name === "WipeInProgressError",
      "direct-writer common gate also stops on unknown wipe state");
    assert.deepEqual([...v.files.keys()].filter((p) => p.startsWith("Conversations/")), [], "nothing landed while the wipe state was unknown");
  } finally {
    delete (globalThis as { localStorage?: unknown }).localStorage;
  }
  // 回復経路：読めるようになれば（markerなし）通常保存が再開する
  await vault.writeConversationMarkdown(v.dir(), conv);
  assert.equal(await db.getVaultSyncState("conversation:r-wipe-unreadable"), conv.updatedAt);
});

test("residual: wipe execution uses the common marker judgement; unreadable is a failure (not 'none'), and a readable marker still resumes and completes", async () => {
  const dataWipe = require("./dataWipe") as typeof import("./dataWipe");
  const wipeState = require("./wipeState") as typeof import("./wipeState");
  // 読み取り不能を不在として扱う入口が残っていない（共通判定への集約）
  for (const f of ["src/lib/dataWipe.ts", "src/components/WipeGate.tsx"]) {
    const src = fs.readFileSync(path.join(OUT, "..", f), "utf8");
    assert.ok(!src.includes("hasWipeMarker"), `${f}: no fail-soft marker check remains`);
    assert.ok(src.includes("wipeMarkerState"), `${f}: uses the common marker judgement`);
  }
  assert.equal(wipeState.wipeMarkerState({ getItem: () => { throw new Error("denied"); } }), "unreadable");
  assert.equal(wipeState.wipeMarkerState({ getItem: () => null }), "absent");
  assert.equal(wipeState.wipeMarkerState({ getItem: () => "1" }), "pending");

  let deleteCalls = 0;
  const fakeIdbFactory = {
    databases: async () => [],
    deleteDatabase: () => {
      deleteCalls += 1;
      const req: Record<string, unknown> = {};
      Object.defineProperty(req, "onsuccess", { set(fn: () => void) { queueMicrotask(fn); } });
      return req;
    },
    open: () => {
      const req: Record<string, unknown> = { transaction: { abort: () => {} } };
      let upgrade: (() => void) | undefined;
      let error: (() => void) | undefined;
      Object.defineProperty(req, "onupgradeneeded", { set(fn: () => void) { upgrade = fn; } });
      Object.defineProperty(req, "onerror", { set(fn: () => void) { error = fn; } });
      Object.defineProperty(req, "onblocked", { set() { queueMicrotask(() => { upgrade?.(); error?.(); }); } });
      return req;
    },
  } as unknown as IDBFactory;
  const storageOf = (store: Map<string, string>) => ({
    get length() { return store.size; },
    key: (i: number) => [...store.keys()][i] ?? null,
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, value: string) => { store.set(k, value); },
    removeItem: (k: string) => { store.delete(k); },
  });

  // 読み取り不能：削除なし（none）として通常起動へ進めず、何も削除しない
  const unreadable = await dataWipe.runPendingWipe({
    indexedDB: fakeIdbFactory,
    localStorage: { ...storageOf(new Map()), getItem: () => { throw new Error("denied"); } },
    sessionStorage: null,
    getOpfsRoot: null,
  });
  assert.equal(unreadable.status, "failed", "unreadable marker state must not be treated as absent");
  assert.equal(deleteCalls, 0, "nothing is deleted while the marker state is unknown");

  // 回復経路：読めるようになり marker があれば、削除は再開して完了する
  const store = new Map<string, string>([["tsumugi:wipe:v1", "1"], ["tsumugi:fic", "x"]]);
  const resumed = await dataWipe.runPendingWipe({
    indexedDB: fakeIdbFactory,
    localStorage: storageOf(store),
    sessionStorage: null,
    getOpfsRoot: null,
  });
  assert.equal(resumed.status, "completed", JSON.stringify(resumed));
  assert.equal(store.size, 0, "marker is removed last, after verification");

  // marker が無ければ従来どおり何もしない
  const none = await dataWipe.runPendingWipe({
    indexedDB: fakeIdbFactory,
    localStorage: storageOf(new Map()),
    sessionStorage: null,
    getOpfsRoot: null,
  });
  assert.equal(none.status, "none");
});

test("residual: an undecidable ledger value is held by flush without repeated auto-writes; explicit re-baselining recovers", async () => {
  await prepareResyncWorld();
  const v = new MemVault({ ...U4_BASELINE });
  const conv = conversation("r-ledger-invalid");
  await db.putConversationWithOutbox(conv);
  await vault.writeConversationMarkdown(v.dir(), conv);
  assert.equal(await db.getVaultSyncState("conversation:r-ledger-invalid"), conv.updatedAt);
  const rawDb = await fakeIdb.openDB("tsumugi", 6);
  await rawDb.put("vaultSyncState", "not-a-date", "conversation:r-ledger-invalid");
  const path = `Conversations/${vault.fileNameFor(conv.id, conv.startedAt)}`;
  const before = v.text(path);
  for (let i = 0; i < 2; i++) {
    const flushed = await vault.flushPendingToVault(v.dir());
    assert.equal(flushed.writtenCount, 0, "flush does not rewrite while the ledger order is undecidable");
    assert.equal(flushed.failedCount, 0, JSON.stringify(flushed));
    assert.equal(flushed.heldCount, 1, "held as needs-resync, not silently synced");
    assert.equal(flushed.heldByReason["needs-resync"], 1);
  }
  assert.equal(v.text(path), before, "file untouched by repeated flush");
  assert.equal(await db.getVaultSyncState("conversation:r-ledger-invalid"), "not-a-date",
    "normal advance does not overwrite the invalid value (recovery is explicit re-baselining)");
  // 明示的な再基準化（整合性確認の修復・resyncが使う入口）で回復する
  await db.setVaultSyncState("conversation:r-ledger-invalid", conv.updatedAt);
  const recovered = await vault.flushPendingToVault(v.dir());
  assert.equal(recovered.writtenCount, 0);
  assert.equal(recovered.heldCount, 0, "after explicit re-baselining the record is synced again");
  // 文字列でない台帳値も「なし」として落とさず、同じく保留で止める
  await rawDb.put("vaultSyncState", 12345, "conversation:r-ledger-invalid");
  const nonString = await vault.flushPendingToVault(v.dir());
  assert.equal(nonString.writtenCount, 0);
  assert.equal(nonString.heldByReason["needs-resync"], 1, "non-string ledger value is undecidable, not absent");
});

test("residual: detached-tail guidance does not promise that reopening resolves it, and mentions other tabs and possibly-landed writes", () => {
  const files = [
    "src/components/DataAdvancedPanel.tsx",
    "src/components/VaultAttentionDetailSection.tsx",
    "src/components/VaultAttentionFileSection.tsx",
    "src/lib/deleteFlow.ts",
  ];
  for (const f of files) {
    const src = fs.readFileSync(path.join(OUT, "..", f), "utf8");
    assert.ok(!src.includes("残り処理は消え"), `${f}: must not promise the tail disappears on reopen`);
    assert.ok(!src.includes("着地途中の書き込みは中断され"), `${f}: must not promise the write was interrupted`);
    assert.ok(src.includes("他のタブでTsumugiを開いていればそちらも閉じてから"), `${f}: mentions other tabs`);
    assert.ok(src.includes("届いている場合も、届いていない場合もあります"), `${f}: landed or not is unknown until re-check`);
    assert.ok(src.includes("開き直した後の表示で確認してください"), `${f}: re-check after reopening`);
  }
});
