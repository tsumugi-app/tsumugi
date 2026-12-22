/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * 設定画面「最新の状態です」までの待ち時間対応の回帰テスト。
 * - collectAllMarkdownFiles：並行読みでも順序は列挙順、失敗は列挙順で最初のエラー。
 * - hasConfirmedCleanMarker：skip条件と同一（同じビルド・正常・保留なし）でのみtrue。
 * - 表示の正直さ：確定済み正常（clean）でも、後の確認で要確認が出れば警告表示になる。
 */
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

const { collectAllMarkdownFiles } = require("./vault") as typeof import("./vault");
const { hasConfirmedCleanMarker } = require("./recoveryBackgroundCheck") as typeof import("./recoveryBackgroundCheck");
const { deriveRecoveryUserView, recoveryAllowsLatest } = require("./vaultRecoveryUserView") as typeof import("./vaultRecoveryUserView");

class FakeVault {
  files: Record<string, string>;
  failRead = new Set<string>();
  inFlight = 0;
  maxInFlight = 0;
  constructor(files: Record<string, string>) { this.files = files; }
  dir(prefix = ""): FileSystemDirectoryHandle {
    const self = this;
    return {
      kind: "directory", name: prefix.split("/").pop() ?? "",
      async getDirectoryHandle(name: string) {
        const p = prefix ? `${prefix}/${name}` : name;
        if (!Object.keys(self.files).some((k) => k.startsWith(p + "/"))) throw new DOMException("nf", "NotFoundError");
        return self.dir(p);
      },
      async getFileHandle(name: string) {
        const p = prefix ? `${prefix}/${name}` : name;
        if (!(p in self.files)) throw new DOMException("nf", "NotFoundError");
        return self.file(p);
      },
      async *entries() {
        const children = new Map<string, "directory" | "file">();
        for (const p of Object.keys(self.files)) {
          if (prefix && !p.startsWith(prefix + "/")) continue;
          const rel = prefix ? p.slice(prefix.length + 1) : p;
          children.set(rel.split("/")[0], rel.includes("/") ? "directory" : "file");
        }
        for (const [name, kind] of children) {
          const p = prefix ? `${prefix}/${name}` : name;
          yield [name, kind === "directory" ? self.dir(p) : self.file(p)];
        }
      },
    } as unknown as FileSystemDirectoryHandle;
  }
  file(p: string): FileSystemFileHandle {
    const self = this;
    return {
      kind: "file", name: p.split("/").pop(),
      async getFile() {
        self.inFlight += 1;
        self.maxInFlight = Math.max(self.maxInFlight, self.inFlight);
        await new Promise((r) => setTimeout(r, 2));
        self.inFlight -= 1;
        if (self.failRead.has(p)) throw new Error(`read failed: ${p}`);
        return { size: self.files[p].length, lastModified: 1, async text() { return self.files[p]; } };
      },
    } as unknown as FileSystemFileHandle;
  }
}

test("collectAllMarkdownFiles: parallel reads keep enumeration order and skip hidden/non-md", async () => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 40; i++) files[`Conversations/c${String(i).padStart(2, "0")}.md`] = `body-${i}`;
  files["Memories/2026-09-24.md"] = "memory";
  files[".tsumugi/index.json"] = "{}";
  files["Conversations/note.txt"] = "not md";
  const v = new FakeVault(files);
  const entries = await collectAllMarkdownFiles(v.dir());
  assert.equal(entries.length, 41);
  assert.deepEqual(entries.slice(0, 40).map((e) => e.content), Array.from({ length: 40 }, (_, i) => `body-${i}`));
  assert.equal(entries[40].path, "Memories/2026-09-24.md");
  assert.ok(v.maxInFlight > 1, `reads must overlap (maxInFlight=${v.maxInFlight})`);
});

test("collectAllMarkdownFiles: read failure throws the first error in enumeration order", async () => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 20; i++) files[`Conversations/c${String(i).padStart(2, "0")}.md`] = `body-${i}`;
  const v = new FakeVault(files);
  v.failRead.add("Conversations/c05.md");
  v.failRead.add("Conversations/c03.md");
  await assert.rejects(collectAllMarkdownFiles(v.dir()), /read failed: Conversations\/c03\.md/);
});

const deps = (marker: { build: string; clean: boolean } | undefined, held = false) => ({
  build: "build-1",
  worldKey: async () => "world",
  readMarker: async () => marker,
  writeMarker: async () => undefined,
  hasHeldSaves: async () => held,
  check: async () => { throw new Error("must not scan"); },
});

test("hasConfirmedCleanMarker: only same-build clean marker without held saves", async () => {
  assert.equal(await hasConfirmedCleanMarker(deps({ build: "build-1", clean: true })), true);
  assert.equal(await hasConfirmedCleanMarker(deps({ build: "build-0", clean: true })), false);
  assert.equal(await hasConfirmedCleanMarker(deps({ build: "build-1", clean: false })), false);
  assert.equal(await hasConfirmedCleanMarker(deps({ build: "build-1", clean: true }, true)), false);
  assert.equal(await hasConfirmedCleanMarker(deps(undefined)), false);
});

test("display honesty: early clean allows latest, later attention report overrides it", () => {
  const early = deriveRecoveryUserView({ kind: "clean" }, null, {});
  assert.equal(early.kind, "none");
  assert.equal(recoveryAllowsLatest(early), true);
  const attentionReport = {
    state: "attention",
    counts: { saving: 0, repairable: 0, repairLater: 0, needsChoice: 0, retryable: 0, unknown: 1 },
    groups: [{ category: "unknown", reason: "unreadable-file", recordType: "file", count: 1 }],
    repairTargets: [],
    findings: [],
  } as unknown as Parameters<typeof deriveRecoveryUserView>[1];
  const later = deriveRecoveryUserView({ kind: "plan" }, attentionReport, {});
  assert.equal(later.kind, "attention");
  assert.equal(recoveryAllowsLatest(later), false);
  const pending = deriveRecoveryUserView({ kind: "idle" }, null, {});
  assert.equal(recoveryAllowsLatest(pending), false);
});
