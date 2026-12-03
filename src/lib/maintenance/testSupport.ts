import type { GateDeps } from "./maintenanceGate";

/** Test-only support: an in-memory Vault with failure / interference hooks and a Web Locks fake (shared + exclusive, FIFO, abortable). */
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-this-alias */
export class FakeVault {
  files = new Map<string, { content: string; mtime: number }>(); clock = 1; writeCount = 0;
  writeShouldFail = new Set<string>();
  /** fail the k-th write (1-based, counted from now) to a path */
  failNth = new Map<string, number>(); private nth = new Map<string, number>();
  failNextWrites(path: string, k: number) { this.failNth.set(path, (this.nth.get(path) ?? 0) + k); }
  /** park the next close() of a path until the given promise settles (the write stays mid-flight; content lands only after release) */
  private closeGates = new Map<string, Promise<unknown>[]>();
  gateNextClose(path: string, gate: Promise<unknown>) { const q = this.closeGates.get(path) ?? []; q.push(gate); this.closeGates.set(path, q); }
  /** called after every real write, e.g. to simulate an external process touching other files */
  afterWrite: ((path: string) => void) | null = null;
  perm = { read: "granted", readwrite: "granted" };
  root(): any { return Object.assign(this.dir(""), { queryPermission: async (o: { mode: "read" | "readwrite" }) => this.perm[o.mode], requestPermission: async (o: { mode: "read" | "readwrite" }) => this.perm[o.mode] }); }
  private dir(prefix: string): any {
    const self = this;
    return { kind: "directory", name: prefix.split("/").pop() ?? "",
      async getDirectoryHandle(name: string, o?: { create?: boolean }) { const p = prefix ? `${prefix}/${name}` : name; const has = [...self.files.keys()].some((k) => k.startsWith(p + "/")); if (!has && !o?.create) throw new DOMException("no such directory", "NotFoundError"); return self.dir(p); },
      async getFileHandle(name: string, o?: { create?: boolean }) { const p = prefix ? `${prefix}/${name}` : name; if (!self.files.has(p) && !o?.create) throw new DOMException("no such file", "NotFoundError"); return self.file(p); },
      async *entries() { const ch = new Map<string, string>(); for (const p of self.files.keys()) { if (prefix && !p.startsWith(prefix + "/")) continue; const rel = prefix ? p.slice(prefix.length + 1) : p; ch.set(rel.split("/")[0], rel.includes("/") ? "directory" : "file"); } for (const [n, k] of ch) { const cp = prefix ? `${prefix}/${n}` : n; yield [n, k === "directory" ? self.dir(cp) : self.file(cp)]; } },
      async removeEntry(name: string) { self.files.delete(prefix ? `${prefix}/${name}` : name); } };
  }
  private file(p: string): any {
    const self = this;
    return { kind: "file", name: p.split("/").pop(),
      async getFile() { const f = self.files.get(p); if (!f) throw new DOMException("no such file", "NotFoundError"); return new File([f.content], p.split("/").pop() as string, { lastModified: f.mtime }); },
      async createWritable() { let pending = ""; return { async write(c: any) { pending = typeof c === "string" ? c : String(c); }, async truncate() { pending = ""; }, async seek() { /* full rewrite */ }, async abort() { /* no-op */ },
        async close() {
          const n = (self.nth.get(p) ?? 0) + 1; self.nth.set(p, n);
          if (self.writeShouldFail.has(p) || self.failNth.get(p) === n) throw new Error("simulated write failure");
          const gate = self.closeGates.get(p)?.shift();
          if (gate) await gate;
          self.writeCount++; self.clock++; self.files.set(p, { content: pending, mtime: self.clock }); self.afterWrite?.(p);
        } }; } };
  }
  put(p: string, c: string) { this.clock++; this.files.set(p, { content: c, mtime: this.clock }); }
  snapshot(): Record<string, string> { return Object.fromEntries([...this.files].map(([p, f]) => [p, f.content])); }
  copy(): FakeVault { const v = new FakeVault(); for (const [p, f] of this.files) v.put(p, f.content); return v; }
}

interface LockWaiter { mode: "shared" | "exclusive"; grant: () => void }
class LockState { readers = 0; writer = false; queue: LockWaiter[] = []; }
export class FakeLockManager {
  private states = new Map<string, LockState>();
  private state(name: string) { let s = this.states.get(name); if (!s) { s = new LockState(); this.states.set(name, s); } return s; }
  private pump(s: LockState) {
    while (s.queue.length) {
      const w = s.queue[0];
      const ok = w.mode === "exclusive" ? s.readers === 0 && !s.writer : !s.writer;
      if (!ok) return;
      s.queue.shift(); if (w.mode === "exclusive") s.writer = true; else s.readers++; w.grant();
    }
  }
  async request(name: string, a: any, b?: any): Promise<any> {
    const opts = typeof a === "function" ? {} : a; const cb = typeof a === "function" ? a : b;
    const mode: "shared" | "exclusive" = opts.mode === "shared" ? "shared" : "exclusive"; const signal: AbortSignal | undefined = opts.signal;
    const s = this.state(name);
    if (signal?.aborted) throw new DOMException("aborted", "AbortError");
    await new Promise<void>((resolve, reject) => {
      const w: LockWaiter = { mode, grant: () => { signal?.removeEventListener("abort", onAbort); resolve(); } };
      const onAbort = () => { const i = s.queue.indexOf(w); if (i >= 0) { s.queue.splice(i, 1); reject(new DOMException("aborted", "AbortError")); } };
      signal?.addEventListener("abort", onAbort);
      s.queue.push(w); this.pump(s);
    });
    try { return await cb({ name, mode }); }
    finally { if (mode === "exclusive") s.writer = false; else s.readers--; this.pump(s); }
  }
}
export function installFakeLocks(): FakeLockManager {
  const locks = new FakeLockManager();
  Object.defineProperty(globalThis.navigator, "locks", { value: locks, configurable: true, writable: true });
  return locks;
}


/**
 * TEST ONLY. Closes a stale maintenance gate WITHOUT any recovery or verification (the production code no longer has such a function: the only
 * release of a stale gate is `runCrashRecovery`, which closes it after a verified restore). Used to reset the gate between unit tests. Never imported by
 * production code (asserted by maintenanceBoundary.test.ts).
 */
export type TestReleaseResult = { released: true } | { released: false; reason: string };
export async function releaseStaleMaintenanceGateForTests(opts: GateDeps & { timeoutMs?: number; queryLocks?: () => Promise<{ held?: { name?: string }[]; pending?: { name?: string }[] } | null> } = {}): Promise<TestReleaseResult> {
  // loaded lazily: this file is imported by tests that install their own IndexedDB / locks fakes first
  /* eslint-disable-next-line @typescript-eslint/no-require-imports */
  const { runVaultWorldExclusive } = require("../vaultWorldLock") as typeof import("../vaultWorldLock");
  /* eslint-disable-next-line @typescript-eslint/no-require-imports */
  const { closeMaintenanceGate } = require("./maintenanceGate") as typeof import("./maintenanceGate");
  /* eslint-disable-next-line @typescript-eslint/no-require-imports */
  const { VAULT_WORLD_LOCK_NAME, isMaintenanceWindowOpen } = require("./maintenanceWindow") as typeof import("./maintenanceWindow");
  if (isMaintenanceWindowOpen()) return { released: false, reason: "window-open-in-this-tab" };
  try {
    const snap = await (opts.queryLocks ?? (async () => (typeof navigator !== "undefined" && (navigator as any).locks?.query ? (navigator as any).locks.query() : null)))();
    if ([...(snap?.held ?? []), ...(snap?.pending ?? [])].some((l) => l.name === VAULT_WORLD_LOCK_NAME)) return { released: false, reason: "lock-contention" };
  } catch { /* extra check only */ }
  try {
    const r = await runVaultWorldExclusive(() => closeMaintenanceGate(null, opts), opts.timeoutMs);
    const result = r.result;
    if (r.timedOut || !result) return { released: false, reason: "lock-unavailable" };
    return result.closed ? { released: true } : { released: false, reason: result.reason === "no-journal" || result.reason === "not-in-progress" ? "no-maintenance-gate" : result.reason };
  } catch (error) {
    return { released: false, reason: `lock-error:${(error as Error)?.name ?? "error"}` };
  }
}
