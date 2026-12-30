/* eslint-disable @typescript-eslint/no-explicit-any */
// Resolving a record whose device and Vault versions differ, in a real browser: real IndexedDB, Web Locks across tabs and an OPFS directory standing in for the Vault folder (the Android
// backend; the PC folder backend is the same FileSystemDirectoryHandle API). The PRODUCTION wiring runs (backup, re-verification, exclusive section, normal save, re-check). Fictional data only.
// Both versions must survive every choice and every interruption, nothing may appear twice, repeating an action must change nothing, and only a fresh check may call the result clean.
import { test, expect, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import path from "node:path";

const BASE = "http://localhost:3100";
const bundle = path.join(__dirname, ".build/harness.js");
const ANDROID_UA = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
const DAY = "2026-10-20";
const DAY_FILE = `Memories/${DAY}.md`;
const SEPARATOR = "\n<!-- tsumugi:entry -->\n\n";
const LATER = "2026-10-21T00:00:00.000Z";

/** a fictional world in OPFS "conflict-vault": a conversation, two Memories of one day, a Reflection and a Source, all saved through the normal Outbox */
async function setup(page: Page, fresh = true) {
  await page.goto(`${BASE}/data`); await page.addScriptTag({ path: bundle });
  await page.evaluate(async ({ fresh, DAY }) => {
    const { dbm, proj, lockMod } = (window as any).D; const T = `${DAY}T00:00:00.000Z`;
    const opfs = await navigator.storage.getDirectory();
    if (fresh) { try { await opfs.removeEntry("conflict-vault", { recursive: true }); } catch { /* not there */ } }
    const root = await opfs.getDirectoryHandle("conflict-vault", { create: true });
    const write = async (p: string, text: string) => {
      const parts = p.split("/"); let dir = root; for (const part of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(part, { create: true });
      const w = await (await dir.getFileHandle(parts.at(-1)!, { create: true })).createWritable(); await w.write(text); await w.close();
    };
    const ident = { id: "current", vaultId: "fictional-conflict", activeVaultEpoch: 0, registryGeneration: "g", pairedAt: T, pendingCandidateVaultId: null, updatedAt: T };
    const meta = (id: string) => ({ id: `meta-${id}`, source: "ai-capture", sourceType: "chat", schemaVersion: "0.1", createdAt: T, updatedAt: T });
    const mem = (id: string, content: string, createdAt: string, updatedAt = createdAt) => ({ id, date: `${DAY}T09:15:00.000Z`, types: ["conversation"], conversationId: "c-conv", content, summary: `要約 ${id}`, keywords: [], themeIds: ["theme-kept"], personIds: [], emotionIds: [], goalIds: [], ideaIds: [], eventIds: [], links: [], createdAt, updatedAt, metadata: { ...meta(id), createdAt, updatedAt } });
    const refl = (content: string, updatedAt = T) => ({ ...mem("c-refl", content, T, updatedAt), types: ["summary"], summary: "架空の振り返り", conversationId: undefined, metadata: { ...meta("c-refl"), source: "system-generated", updatedAt } });
    const conv = (turns: string[], updatedAt = T) => ({ id: "c-conv", persona: "companion", status: "captured", startedAt: T, endedAt: T, createdAt: T, updatedAt, memoryObjectIds: [], turns: turns.map((content, i) => ({ role: i % 2 ? "ai" : "user", content, timestamp: T })), metadata: { ...meta("c-conv"), updatedAt } });
    const source = (content: string, updatedAt = T) => ({ id: "c-src", sourceType: "manual", title: "架空の資料", content, createdAt: T, updatedAt });
    const settle = async (entry: any) => {
      const fn = entry.recordType === "conversation" ? proj.reconcileConversationOutboxEntry : entry.recordType === "memory" ? proj.reconcileMemoryOutboxEntry : entry.recordType === "reflection" ? proj.reconcileReflectionOutboxEntry : proj.reconcileSourceOutboxEntry;
      return fn({ root, vaultIdentity: ident, now: () => new Date().toISOString() }, entry);
    };
    Object.assign(window as any, { __root: root, __write: write, __mem: mem, __refl: refl, __conv: conv, __source: source, __settle: settle });
    await dbm.putVaultIdentityRecord(ident); await dbm.markVaultEpochCommitted(0); await dbm.markVaultWorldJournalMigrated(); lockMod.setTabVaultEpoch(0);
    if (!fresh) return;
    await write(".tsumugi/vault-identity.json", JSON.stringify({ vaultId: "fictional-conflict", createdAt: T }));
    await write(".tsumugi/registry-meta.json", JSON.stringify({ schemaVersion: 1, updatedAt: T, lastFullResyncAt: null, baselineEstablishedAt: "2026-01-01T00:00:00.000Z" }));
    await dbm.setProjectionHeldReevaluationMarker(proj.PROJECTION_HELD_RULE_VERSION, T);
    for (const e of [
      await dbm.putConversationWithOutbox(conv(["架空の問い", "架空の答え"])),
      await dbm.putMemoryObjectWithOutbox(mem("c-mem-1", "架空の本文ひとつ", `${DAY}T01:00:00.000Z`), "memory"),
      await dbm.putMemoryObjectWithOutbox(mem("c-mem-2", "架空の本文ふたつ", `${DAY}T02:00:00.000Z`), "memory"),
      await dbm.putMemoryObjectWithOutbox(refl("架空の振り返りの本文"), "reflection"),
      await dbm.putSourceWithOutbox(source("架空の資料の本文")),
    ]) { const r = await settle(e); if (r.status !== "done") throw new Error("seed-not-done:" + JSON.stringify(r)); }
  }, { fresh, DAY });
}

const read = (page: Page, p: string) => page.evaluate(async (p) => {
  const parts = p.split("/"); let dir = (window as any).__root; for (const part of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(part);
  return (await (await dir.getFileHandle(parts.at(-1)!)).getFile()).text();
}, p);
const write = (page: Page, p: string, text: string) => page.evaluate(({ p, text }) => (window as any).__write(p, text), { p, text });
const outbox = (page: Page, id: string) => page.evaluate(async (id) => { const e = await (window as any).D.dbm.getVaultOutboxEntry(id); return { status: e?.status ?? null, reason: e?.heldReason ?? null }; }, id);
const startUp = (page: Page) => page.evaluate(async () => { await (window as any).D.bootstrap.runSaveFoundationBootstrap({ root: (window as any).__root }); });
const inspect = (page: Page, recordType: string, recordId: string) => page.evaluate(({ recordType, recordId }) => (window as any).D.conflict.inspectConflict((window as any).__root, { recordType, recordId }), { recordType, recordId });
const resolve = (page: Page, snapshot: any, choice: string, o: { failAt?: string } = {}) => page.evaluate(async ({ snapshot, choice, failAt }) => {
  const { conflictRun, conflict } = (window as any).D;
  const env = conflictRun.createProductionConflictEnv({ root: (window as any).__root, backend: "opfs", build: "e2e", isCancelled: () => false, checkOptions: { drainWaitMs: 1500, pollMs: 100, attempts: 3, retryDelayMs: 200 } });
  if (failAt) env.checkpoint = (stage: string) => { if (stage === failAt) throw new Error("fictional: the tab was closed here"); };
  try {
    const o = await conflict.resolveConflict(env, snapshot, choice);
    return { kind: o.kind, reason: o.reason ?? null, stage: o.stage ?? null, kept: o.kept ?? null, resolved: o.resolved ?? null, state: o.after?.state ?? null, findings: (o.after?.findings ?? []).map((f: any) => `${f.recordId ?? "-"}:${f.category}:${f.reason}`) };
  } catch (error) { return { kind: "interrupted", message: (error as Error).message }; }
}, { snapshot, choice, failAt: o.failAt });
const kept = (page: Page) => page.evaluate(async () => (window as any).D.conflict.listKeptVersions((window as any).__root));
const device = (page: Page, store: "memory" | "conversation" | "source", id: string) => page.evaluate(({ store, id }) => { const { dbm } = (window as any).D; return store === "memory" ? dbm.getMemoryObject(id) : store === "conversation" ? dbm.getConversation(id) : dbm.getSource(id); }, { store, id });
const check = (page: Page) => page.evaluate(async () => {
  const r = (await (window as any).D.consistencyCheck.checkVaultConsistency((window as any).__root, () => false, { drainWaitMs: 1500, pollMs: 100, attempts: 3, retryDelayMs: 200 })).report;
  return { state: r.state, findings: r.findings.map((f: any) => `${f.recordId ?? "-"}:${f.category}:${f.reason}`) };
});
/** the device moved on and the Vault file was edited by hand: the save holds */
const editMemoryOnBothSides = async (page: Page, vaultEdit: (entry: string) => string = (e) => e.replace("架空の本文ひとつ", "架空の本文ひとつ（手で書き直した）")) => {
  const text = await read(page, DAY_FILE);
  const edited = text.split(SEPARATOR).map((s) => (s.includes("id: c-mem-1") ? vaultEdit(s) : s)).join(SEPARATOR);
  await write(page, DAY_FILE, edited);
  const r = await page.evaluate(async ({ DAY, LATER }) => {
    const { dbm } = (window as any).D;
    return (window as any).__settle(await dbm.putMemoryObjectWithOutbox((window as any).__mem("c-mem-1", "架空の本文ひとつ（端末で更新した）", `${DAY}T01:00:00.000Z`, LATER), "memory"));
  }, { DAY, LATER });
  expect(r.status).toBe("held");
  return edited;
};
/** the device changes a field of the entry and keeps the body, the update a registered hash would allow */
const updateSummary = (page: Page) => page.evaluate(async ({ DAY, LATER }) => {
  const m = (window as any).__mem("c-mem-1", "架空の本文ひとつ", `${DAY}T01:00:00.000Z`, LATER);
  return (window as any).__settle(await (window as any).D.dbm.putMemoryObjectWithOutbox({ ...m, summary: "端末の新しい要約" }, "memory"));
}, { DAY, LATER });
const readRow = (page: Page, file: string) => page.evaluate(async (file) => {
  const dir = await (await (window as any).__root.getDirectoryHandle(".tsumugi")).getDirectoryHandle("registry");
  for await (const [, h] of dir.entries()) { const v = JSON.parse(await (await h.getFile()).text()); if (v.files[file]) return v.files[file]; }
  return null;
}, file) as Promise<any>;
/** change the Registry row of a file, as a conflict anchor taken from the file would have written it */
const editRow = async (page: Page, file: string, edit: (row: any, hashOfMember: Record<string, string>, hashOfFile: string) => void, text: string) => {
  const { hashes, fileHash, shard } = await page.evaluate(async ({ file, text }) => {
    const { vault, markdown } = (window as any).D; const hashes: Record<string, string> = {};
    for (const m of markdown.parseMemoryDayFile(text)) hashes[m.id] = vault.hashVaultText(markdown.memoryObjectToMarkdown(m));
    const dir = await (await (window as any).__root.getDirectoryHandle(".tsumugi")).getDirectoryHandle("registry");
    let shard = ""; for await (const [n, h] of dir.entries()) if (JSON.parse(await (await h.getFile()).text()).files[file]) shard = `.tsumugi/registry/${n}`;
    return { hashes, fileHash: vault.hashVaultText(text), shard };
  }, { file, text });
  const v = JSON.parse(await read(page, shard));
  edit(v.files[file], hashes, fileHash);
  await write(page, shard, JSON.stringify(v));
};
const entriesWith = (text: string, id: string) => text.split(SEPARATOR).filter((s) => s.includes(`id: ${id}`));

for (const kind of ["desktop", "android"] as const) {
  test.describe(kind, () => {
    if (kind === "android") test.use({ userAgent: ANDROID_UA, viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true });

    test("Memory, 端末の版を採用: the file takes the device version, no kept version is left, nothing appears twice, and saving works again", async ({ page }) => {
      test.setTimeout(180_000);
      await setup(page);
      const edited = await editMemoryOnBothSides(page);
      expect((await check(page)).findings).toContain("c-mem-1:needsChoice:different-content");
      const view: any = await inspect(page, "memory", "c-mem-1");
      expect(view.state).toBe("differs");
      expect(view.choices).toEqual(["adopt-device", "adopt-vault"]);
      expect(view.vaultText).toContain("手で書き直した"); expect(view.deviceText).toContain("端末で更新した");
      expect(view.diff.some((l: any) => l.kind === "vault" && l.text.includes("手で書き直した"))).toBe(true);
      expect(await read(page, DAY_FILE)).toBe(edited);    // reading changes nothing

      const r: any = await resolve(page, view.snapshot, "adopt-device");
      expect(r.kind, JSON.stringify(r)).toBe("done"); expect(r.resolved).toBe(true); expect(r.state, JSON.stringify(r)).toBe("clean");
      const file = await read(page, DAY_FILE);
      expect(entriesWith(file, "c-mem-1").length).toBe(1);
      expect(file).toContain("端末で更新した"); expect(file).not.toContain("手で書き直した");
      expect(entriesWith(file, "c-mem-2")[0]).toBe(entriesWith(edited, "c-mem-2")[0]);    // the other record keeps every byte
      expect(await outbox(page, "memory:c-mem-1")).toEqual({ status: "done", reason: null });
      const list: any = await kept(page);
      expect(list.versions.length).toBe(0); expect(list.unreadable).toBe(0); expect(r.kept).toBeNull();
      expect((await device(page, "memory", "c-mem-1") as any).themeIds).toEqual(["theme-kept"]);

      // the repeat is refused and changes nothing; no kept version appears
      const again: any = await resolve(page, view.snapshot, "adopt-device");
      expect(again.kind).toBe("not-started"); expect(again.reason).toBe("changed");
      expect(await read(page, DAY_FILE)).toBe(file); expect(((await kept(page)) as any).versions.length).toBe(0);
      // start-ups change nothing, and the next normal save goes through
      await startUp(page); await startUp(page);
      expect(await read(page, DAY_FILE)).toBe(file);
      const next: any = await page.evaluate(async ({ DAY }) => (window as any).__settle(await (window as any).D.dbm.putMemoryObjectWithOutbox((window as any).__mem("c-mem-1", "架空の本文ひとつ（端末で更新した）", `${DAY}T01:00:00.000Z`, "2026-10-22T00:00:00.000Z"), "memory")), { DAY });
      expect(next.status, `${JSON.stringify(next)} ${JSON.stringify(await outbox(page, "memory:c-mem-1"))} ${await read(page, DAY_FILE)}`).toBe("done");
      expect(await read(page, DAY_FILE)).toContain("2026-10-22T00:00:00.000Z");
      // the kept copy is not a record anywhere
      expect(await page.evaluate(async () => (await (window as any).D.dbm.getAllMemoryObjects()).filter((m: any) => m.id === "c-mem-1").length)).toBe(1);
      expect((await check(page)).state).toBe("clean");
    });

    test("Memory, 保存先の版を採用: the device takes the hand-edited text, fields Markdown does not hold stay, and no kept version is left", async ({ page }) => {
      test.setTimeout(180_000);
      await setup(page);
      await editMemoryOnBothSides(page);
      const view: any = await inspect(page, "memory", "c-mem-1");
      const r: any = await resolve(page, view.snapshot, "adopt-vault");
      expect(r.kind, JSON.stringify(r)).toBe("done"); expect(r.resolved).toBe(true); expect(r.state).toBe("clean");
      const rec: any = await device(page, "memory", "c-mem-1");
      expect(rec.content).toContain("手で書き直した"); expect(rec.themeIds).toEqual(["theme-kept"]); expect(rec.updatedAt > LATER).toBe(true);
      const file = await read(page, DAY_FILE);
      expect(file).toContain("手で書き直した"); expect(file).not.toContain("端末で更新した"); expect(entriesWith(file, "c-mem-1").length).toBe(1);
      expect(((await kept(page)) as any).versions.length).toBe(0); expect(r.kept).toBeNull();
    });

    test("Memory, 端末側を採用, with an old Registry (no hashes at all)", async ({ page }) => {
      test.setTimeout(180_000);
      await setup(page);
      // an old Registry: the row has no member hashes, so nothing proves who wrote the entry
      const shards: string[] = await page.evaluate(async () => { const out: string[] = []; const dir = await (await (window as any).__root.getDirectoryHandle(".tsumugi")).getDirectoryHandle("registry"); for await (const [n] of dir.entries()) out.push(`.tsumugi/registry/${n}`); return out; });
      for (const shard of shards) {
        const v = JSON.parse(await read(page, shard));
        for (const row of Object.values<any>(v.files)) delete row.memberHashes;
        await write(page, shard, JSON.stringify(v));
      }
      await editMemoryOnBothSides(page);
      expect((await outbox(page, "memory:c-mem-1")).reason).toMatch(/conflict$/);
      const view: any = await inspect(page, "memory", "c-mem-1");
      const r: any = await resolve(page, view.snapshot, "adopt-device");
      expect(r.kind, JSON.stringify(r)).toBe("done"); expect(r.state, JSON.stringify(r)).toBe("clean");
      expect(await read(page, DAY_FILE)).toContain("端末で更新した");
      expect(((await kept(page)) as any).versions.length).toBe(0);
    });

    test("Conversation: a rewritten turn offers all choices; a hand-written note that the record can not hold is never adopted, and no kept version is left", async ({ page }) => {
      test.setTimeout(180_000);
      await setup(page);
      const pathOf = async () => (await page.evaluate(async () => { const out: string[] = []; const dir = await (window as any).__root.getDirectoryHandle("Conversations"); for await (const [n] of dir.entries()) out.push(`Conversations/${n}`); return out; }))[0];
      const p = await pathOf();
      const original = await read(page, p);
      await write(page, p, original.replace("架空の問い", "架空の問い（手で直した）"));
      const held: any = await page.evaluate(async ({ LATER }) => (window as any).__settle(await (window as any).D.dbm.putConversationWithOutbox((window as any).__conv(["架空の問い", "架空の答え", "架空の続き"], LATER))), { LATER });
      expect(held.status).toBe("held"); expect(held.reason ?? (await outbox(page, "conversation:c-conv")).reason).toBe("markdown-conflict");
      let view: any = await inspect(page, "conversation", "c-conv");
      expect(view.choices).toEqual(["adopt-device", "adopt-vault"]);

      // the hand note is outside any turn: the record can not hold it, so adopting would lose it
      await write(page, p, (await read(page, p)).replace("## Transcript", "架空の手書きのメモ\n\n## Transcript"));
      view = await inspect(page, "conversation", "c-conv");
      expect(view.choices).toEqual(["adopt-device"]); expect(view.adoptVaultBlock).toBe("would-lose-content");
      const refused: any = await resolve(page, view.snapshot, "adopt-vault");
      expect(refused.kind).toBe("not-started"); expect(refused.reason).toBe("choice-unavailable");
      const r: any = await resolve(page, view.snapshot, "adopt-device");
      expect(r.kind, JSON.stringify(r)).toBe("done"); expect(r.state, JSON.stringify(r)).toBe("clean");
      expect(await read(page, p)).toContain("架空の続き");
      expect(((await kept(page)) as any).versions.length).toBe(0);
      expect((await device(page, "conversation", "c-conv") as any).turns.length).toBe(3);
    });

    test("Conversation, 保存先の版を採用: a hand-added turn becomes part of the record", async ({ page }) => {
      test.setTimeout(180_000);
      await setup(page);
      const dir = await page.evaluate(async () => { const out: string[] = []; const d = await (window as any).__root.getDirectoryHandle("Conversations"); for await (const [n] of d.entries()) out.push(`Conversations/${n}`); return out; });
      const p = dir[0];
      await write(page, p, (await read(page, p)).replace("架空の答え", "架空の答え（直した）\n\n**User:** 架空の手書きの続き"));
      await page.evaluate(async ({ LATER }) => (window as any).__settle(await (window as any).D.dbm.putConversationWithOutbox((window as any).__conv(["架空の問い", "架空の答え", "端末の続き"], LATER))), { LATER });
      const view: any = await inspect(page, "conversation", "c-conv");
      expect(view.choices).toContain("adopt-vault");
      const r: any = await resolve(page, view.snapshot, "adopt-vault");
      expect(r.kind, JSON.stringify(r)).toBe("done"); expect(r.state, JSON.stringify(r)).toBe("clean");
      const rec: any = await device(page, "conversation", "c-conv");
      expect(rec.turns.map((t: any) => t.content)).toEqual(["架空の問い", "架空の答え（直した）", "架空の手書きの続き"]);
      expect(await read(page, p)).toContain("架空の手書きの続き");
    });

    test("Reflection and Source: both can be resolved, each with its own file", async ({ page }) => {
      test.setTimeout(180_000);
      await setup(page);
      const list = async (d: string) => page.evaluate(async (d) => { const out: string[] = []; const h = await (window as any).__root.getDirectoryHandle(d); for await (const [n] of h.entries()) out.push(`${d}/${n}`); return out; }, d);
      const reflPath = (await list("Memories")).find((p) => p !== DAY_FILE)!;
      const srcPath = (await list("Sources"))[0];
      await write(page, reflPath, (await read(page, reflPath)).replace("架空の振り返りの本文", "架空の振り返り（手で直した）"));
      await write(page, srcPath, (await read(page, srcPath)).replace("架空の資料の本文", "架空の資料（手で直した）"));
      await page.evaluate(async ({ LATER }) => {
        const { dbm } = (window as any).D;
        await (window as any).__settle(await dbm.putMemoryObjectWithOutbox((window as any).__refl("架空の振り返り（端末で更新）", LATER), "reflection"));
        await (window as any).__settle(await dbm.putSourceWithOutbox((window as any).__source("架空の資料（端末で更新）", LATER)));
      }, { LATER });
      expect((await outbox(page, "reflection:c-refl")).status).toBe("held"); expect((await outbox(page, "source:c-src")).status).toBe("held");
      const reflView: any = await inspect(page, "memory", "c-refl");
      expect(reflView.snapshot.recordType).toBe("reflection");
      const a: any = await resolve(page, reflView.snapshot, "adopt-device");
      expect(a.kind, JSON.stringify(a)).toBe("done"); expect(a.resolved).toBe(true);
      const srcView: any = await inspect(page, "source", "c-src");
      const b: any = await resolve(page, srcView.snapshot, "adopt-vault");
      expect(b.kind, JSON.stringify(b)).toBe("done"); expect(b.state, JSON.stringify(b)).toBe("clean");
      expect((await device(page, "source", "c-src") as any).content).toContain("手で直した");
      expect(await read(page, srcPath)).toContain("手で直した");
      expect(await read(page, reflPath)).toContain("端末で更新");
      expect(((await kept(page)) as any).versions.length).toBe(0);
    });

    test("a Vault version that would change a record between Reflection and normal Memory is never adopted", async ({ page }) => {
      test.setTimeout(180_000);
      await setup(page);
      const reflPath = await page.evaluate(async (DAY_FILE) => { const h = await (window as any).__root.getDirectoryHandle("Memories"); for await (const [n] of h.entries()) if (`Memories/${n}` !== DAY_FILE) return `Memories/${n}`; }, DAY_FILE) as string;
      const original = await read(page, reflPath);
      await write(page, reflPath, original.replace("source: system-generated", "source: import").replace("架空の振り返りの本文", "架空の振り返り（手で直した）"));
      await page.evaluate(async ({ LATER }) => (window as any).__settle(await (window as any).D.dbm.putMemoryObjectWithOutbox((window as any).__refl("架空の振り返り（端末で更新）", LATER), "reflection")), { LATER });
      const view: any = await inspect(page, "memory", "c-refl");
      expect(view.choices).toEqual(["adopt-device"]); expect(view.adoptVaultBlock).toBe("identity-differs");
      expect((await resolve(page, view.snapshot, "adopt-vault") as any).reason).toBe("choice-unavailable");
      expect((await device(page, "memory", "c-refl") as any).metadata.source).toBe("system-generated");
    });

    test("a hash taken from a hand-edited file is not proof: a moved day file keeps the hand-edited entry safe from the next device update", async ({ page }) => {
      test.setTimeout(180_000);
      await setup(page);
      const handEdited = (await read(page, DAY_FILE)).replace("要約 c-mem-1", "要約手直し");
      await write(page, DAY_FILE, handEdited);
      // another entry of the day is saved: the file's hash is registered again, the hand-edited entry stays unproven
      const saved = await page.evaluate(async ({ DAY, LATER }) => (window as any).__settle(await (window as any).D.dbm.putMemoryObjectWithOutbox((window as any).__mem("c-mem-2", "架空の本文ふたつ", `${DAY}T02:00:00.000Z`, LATER), "memory")), { DAY, LATER });
      expect(saved.status, JSON.stringify(saved)).toBe("done");
      const movedPath = `Memories/moved/${DAY}.md`;
      const moveAndApply = (from: string, to: string) => page.evaluate(async ({ from, to, text }) => {
        const { vault } = (window as any).D; const root = (window as any).__root;
        await (window as any).__write(to, text);
        const parts = from.split("/"); let dir = root; for (const part of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(part); await dir.removeEntry(parts.at(-1));
        const discovery = await vault.performVaultLightCheckDiscovery(root);
        const classified = await vault.classifyVaultLightCheckCandidates(root, discovery);
        const outcome = await vault.applyVaultLightCheckCandidates(root, classified.records, classified.localSnapshots);
        return { counts: outcome.counts, errors: outcome.applyErrors, stale: outcome.staleSkipped };
      }, { from, to, text: handSaved });
      const handSaved = await read(page, DAY_FILE);
      // the file is moved in Obsidian and moved back: both moves are applied with 変更を反映
      const out = await moveAndApply(DAY_FILE, movedPath);
      expect(out.counts.moved, JSON.stringify(out)).toBe(1);
      const back = await moveAndApply(movedPath, DAY_FILE);
      expect(back.counts.moved, JSON.stringify(back)).toBe(1);
      const row = await readRow(page, DAY_FILE);
      expect(row.memberHashes["c-mem-1"]).toBeUndefined(); expect(typeof row.memberHashes["c-mem-2"]).toBe("string");
      const r = await updateSummary(page);
      expect(r.status, JSON.stringify(r)).toBe("held");
      const after = await read(page, DAY_FILE);
      expect(after).toContain("要約手直し"); expect(after).not.toContain("端末の新しい要約");
    });

    test("a day file moved by hand is left as it is: the next update writes the usual place, the hand-edited text stays, and the check does not call it clean", async ({ page }) => {
      test.setTimeout(180_000);
      await setup(page);
      const handEdited = (await read(page, DAY_FILE)).replace("要約 c-mem-1", "要約手直し");
      await write(page, DAY_FILE, handEdited);
      const movedPath = `Memories/moved/${DAY}.md`;
      await write(page, movedPath, handEdited);
      await page.evaluate(async (name) => { const dir = await (window as any).__root.getDirectoryHandle("Memories"); await dir.removeEntry(name); }, DAY_FILE.split("/").at(-1));
      await updateSummary(page);
      expect(await read(page, movedPath)).toBe(handEdited);
      const c = await check(page);
      expect(c.state, JSON.stringify(c)).not.toBe("clean");
    });

    test("a hash on a conflict row is not proof: the hand-edited entry stays", async ({ page }) => {
      test.setTimeout(180_000);
      await setup(page);
      const handEdited = (await read(page, DAY_FILE)).replace("要約 c-mem-1", "要約手直し");
      await write(page, DAY_FILE, handEdited);
      await editRow(page, DAY_FILE, (row, hashOfMember, hashOfFile) => { row.status = "conflict"; row.contentHash = hashOfFile; row.memberHashes = hashOfMember; }, handEdited);
      const r = await updateSummary(page);
      expect(r.status, JSON.stringify(r)).toBe("held");
      expect(await read(page, DAY_FILE)).toBe(handEdited);
    });

    test("legacy cleanup: an entry that differs from the device gets no hash, and a changed body stops the cleanup", async ({ page }) => {
      test.setTimeout(180_000);
      await setup(page);
      const original = await read(page, DAY_FILE);
      const entry = entriesWith(original, "c-mem-1")[0].trim();
      const legacyPath = `Memories/${DAY}-abc123.md`;
      // a field the content comparison does not look at was edited by hand
      const handEdited = original.replace("id: c-mem-1\n", "id: c-mem-1\ntopicId: topic-by-hand\n");
      expect(handEdited).not.toBe(original);
      await write(page, DAY_FILE, handEdited); await write(page, legacyPath, entry);
      await editRow(page, DAY_FILE, (row, _m, hashOfFile) => { row.status = "conflict"; row.contentHash = hashOfFile; }, handEdited);
      const run = () => page.evaluate(async () => { const { lockMod, legacy } = (window as any).D; const locked = await lockMod.runVaultWorldExclusive(() => legacy.executeLegacyCleanup((window as any).__root)); const r = locked.result; return { status: r.status, committed: r.memoryDaysCommitted, errors: r.errors }; });
      const done = await run();
      expect(done.committed, JSON.stringify(done)).toBe(1);
      const row = await readRow(page, DAY_FILE);
      expect(row.status).toBe("ok"); expect(row.memberHashes["c-mem-1"]).toBeUndefined(); expect(typeof row.memberHashes["c-mem-2"]).toBe("string");
      const r = await updateSummary(page);
      expect(r.status, JSON.stringify(r)).toBe("held");
      expect(await read(page, DAY_FILE)).toContain("topic-by-hand");

      await setup(page);
      const bodyEdited = original.replace("架空の本文ひとつ", "架空の本文ひとつ（手で書き直した）");
      await write(page, DAY_FILE, bodyEdited); await write(page, legacyPath, entry);
      await editRow(page, DAY_FILE, (row, hashOfMember, hashOfFile) => { row.status = "conflict"; row.contentHash = hashOfFile; row.memberHashes = hashOfMember; }, bodyEdited);
      const refused = await run();
      expect(refused.status, JSON.stringify(refused)).toBe("refused");
      expect((await readRow(page, DAY_FILE)).status).toBe("conflict");
      expect(await read(page, legacyPath)).toBe(entry);
    });

    test("anything that moved after the user looked stops the action and changes nothing: file, device record, Registry", async ({ page }) => {
      test.setTimeout(180_000);
      await setup(page);
      await editMemoryOnBothSides(page);
      const view: any = await inspect(page, "memory", "c-mem-1");
      const snapshotOfFiles = async () => [await read(page, DAY_FILE), JSON.stringify(await kept(page))];

      // the file: another hand edit
      const file = await read(page, DAY_FILE);
      await write(page, DAY_FILE, file + "\n架空の追記\n");
      const before = await snapshotOfFiles();
      expect((await resolve(page, view.snapshot, "adopt-device") as any).reason).toBe("changed");
      expect(await snapshotOfFiles()).toEqual(before);
      await write(page, DAY_FILE, file);

      // the Registry row
      const shards: string[] = await page.evaluate(async () => { const out: string[] = []; const dir = await (await (window as any).__root.getDirectoryHandle(".tsumugi")).getDirectoryHandle("registry"); for await (const [n] of dir.entries()) out.push(`.tsumugi/registry/${n}`); return out; });
      const shard = (await Promise.all(shards.map(async (s) => [s, await read(page, s)]))).find(([, t]) => t.includes(DAY_FILE))!;
      const row = JSON.parse(shard[1]); row.files[DAY_FILE].size = 1;
      await write(page, shard[0], JSON.stringify(row));
      expect((await resolve(page, view.snapshot, "adopt-device") as any).reason).toBe("changed");
      expect(await snapshotOfFiles()).toEqual(before.map((v, i) => (i === 0 ? file : v)));
      await write(page, shard[0], shard[1]);

      // the device record: another tab saved a newer version
      await page.evaluate(async ({ DAY }) => { await (window as any).D.dbm.putMemoryObjectWithOutbox((window as any).__mem("c-mem-1", "架空の本文（さらに新しい）", `${DAY}T01:00:00.000Z`, "2026-10-23T00:00:00.000Z"), "memory"); }, { DAY });
      expect((await resolve(page, view.snapshot, "adopt-vault") as any).reason).toBe("changed");
      expect((await device(page, "memory", "c-mem-1") as any).content).toContain("さらに新しい");
      expect(await read(page, DAY_FILE)).toBe(file);
    });

    for (const failAt of ["after-kept", "after-file", "after-requeue"]) {
      test(`interrupted ${failAt} (端末の版を採用): both versions survive, the next start-up or the same action finishes it, and nothing doubles`, async ({ page }) => {
        test.setTimeout(180_000);
        await setup(page);
        await editMemoryOnBothSides(page);
        const view: any = await inspect(page, "memory", "c-mem-1");
        const r: any = await resolve(page, view.snapshot, "adopt-device", { failAt });
        expect(r.kind).toBe("interrupted");
        expect(((await kept(page)) as any).versions[0].vaultText).toContain("手で書き直した");
        expect((await device(page, "memory", "c-mem-1") as any).content).toContain("端末で更新した");
        await page.reload(); await setup(page, false);
        await startUp(page);
        if ((await outbox(page, "memory:c-mem-1")).status !== "done") {
          const next: any = await inspect(page, "memory", "c-mem-1");
          const done: any = await resolve(page, next.snapshot, next.state === "differs" ? "adopt-device" : "resume");
          expect(done.kind, JSON.stringify(done)).toBe("done");
        }
        expect((await check(page)).state).toBe("clean");
        const file = await read(page, DAY_FILE);
        expect(entriesWith(file, "c-mem-1").length).toBe(1); expect(file).toContain("端末で更新した");
        // after-kept stops before anything was applied, so the finish runs the same choice again: that completed
        // resolution deletes the kept version. after-file / after-requeue leave both sides already matching, so the
        // finish is a resume or the normal save — no completed resolution runs, and the interrupted kept version stays.
        expect(((await kept(page)) as any).versions.length).toBe(failAt === "after-kept" ? 0 : 1);
      });
    }

    for (const damage of ["empty", "cut inside a character"] as const) {
      test(`the kept file was left incomplete (${damage}) by a closed tab: the same choice rebuilds it, completes, and leaves no copy behind`, async ({ page }) => {
        test.setTimeout(180_000);
        await setup(page);
        await editMemoryOnBothSides(page);
        const view: any = await inspect(page, "memory", "c-mem-1");
        expect((await resolve(page, view.snapshot, "adopt-device", { failAt: "after-kept" }) as any).kind).toBe("interrupted");
        await page.evaluate(async ({ damage }) => {
          const dir = await (await (window as any).__root.getDirectoryHandle(".tsumugi")).getDirectoryHandle("conflict-versions");
          for await (const [, h] of (dir as any).entries()) {
            const bytes = new Uint8Array(await (await h.getFile()).arrayBuffer());
            const at = bytes.findIndex((b, i) => i > 20 && b >= 0xe0);   // the first byte of a multi-byte character: cutting after it leaves invalid UTF-8
            const w = await h.createWritable(); await w.write(damage === "empty" ? new Uint8Array() : bytes.slice(0, at + 1)); await w.close();
          }
        }, { damage });
        expect(((await kept(page)) as any).unreadable).toBe(1);
        const r: any = await resolve(page, view.snapshot, "adopt-device");
        expect(r.kind, JSON.stringify(r)).toBe("done"); expect(r.state, JSON.stringify(r)).toBe("clean");
        const list: any = await kept(page);
        expect(list.unreadable).toBe(0); expect(list.versions.length).toBe(0); expect(r.kept).toBeNull();
      });
    }

    for (const [label, failAt] of [["Memory", "after-device"], ["Memory", "after-file"], ["Source", "after-device"]] as const) {
      test(`interrupted ${failAt} (保存先の版を採用, ${label}): the device version stays in the kept copy and the same text ends up on both sides`, async ({ page }) => {
        test.setTimeout(180_000);
        await setup(page);
        if (label === "Memory") await editMemoryOnBothSides(page);
        else {
          const srcPath = await page.evaluate(async () => { const h = await (window as any).__root.getDirectoryHandle("Sources"); for await (const [n] of h.entries()) return `Sources/${n}`; });
          await write(page, srcPath as string, (await read(page, srcPath as string)).replace("架空の資料の本文", "架空の資料（手で直した）"));
          await page.evaluate(async ({ LATER }) => (window as any).__settle(await (window as any).D.dbm.putSourceWithOutbox((window as any).__source("架空の資料（端末で更新）", LATER))), { LATER });
        }
        const [type, id] = label === "Memory" ? ["memory", "c-mem-1"] : ["source", "c-src"];
        const view: any = await inspect(page, type, id);
        expect((await resolve(page, view.snapshot, "adopt-vault", { failAt }) as any).kind).toBe("interrupted");
        expect(((await kept(page)) as any).versions[0].deviceRaw).toContain("端末で更新");
        await page.reload(); await setup(page, false);
        await startUp(page);
        const after: any = await inspect(page, type, id);
        if (after.state !== "same" || (await check(page)).state !== "clean") {
          const again: any = await resolve(page, after.snapshot, after.state === "differs" ? "adopt-device" : "resume");
          expect(again.kind, JSON.stringify(again)).toBe("done");
        }
        expect((await check(page)).state).toBe("clean");
        const rec: any = await device(page, label === "Memory" ? "memory" : "source", id);
        expect(rec.content).toContain("手");   // the hand-edited text is what the device holds now
        expect(((await kept(page)) as any).versions.length).toBeGreaterThan(0);
      });
    }

    test("two tabs choose at the same time: exactly one action runs, the other stops, and nothing doubles", async ({ page, context }) => {
      test.setTimeout(180_000);
      await setup(page);
      await editMemoryOnBothSides(page);
      const view: any = await inspect(page, "memory", "c-mem-1");
      const other = await context.newPage();
      await setup(other, false);
      const [a, b]: any[] = await Promise.all([resolve(page, view.snapshot, "adopt-device"), resolve(other, view.snapshot, "adopt-vault")]);
      const kinds = [a.kind, b.kind].sort();
      expect(kinds, JSON.stringify([a, b])).toEqual(["done", "not-started"]);
      const file = await read(page, DAY_FILE);
      expect(entriesWith(file, "c-mem-1").length).toBe(1);
      expect(((await kept(page)) as any).versions.length).toBe(0);
      expect((await check(page)).state).toBe("clean");
    });

    test("no choice is offered when the record can not be separated, appears twice, or was deleted; every byte stays", async ({ page }) => {
      test.setTimeout(180_000);
      await setup(page);
      await editMemoryOnBothSides(page);
      const file = await read(page, DAY_FILE);
      // appears twice
      const entry = entriesWith(file, "c-mem-1")[0];
      await write(page, DAY_FILE, file + SEPARATOR + entry);
      let view: any = await inspect(page, "memory", "c-mem-1");
      expect(view.state).toBe("blocked"); expect(view.blockReason).toBe("duplicate-in-file"); expect(view.choices).toEqual([]);
      // the entry's frontmatter was broken by hand: only a mention of its id remains
      await write(page, DAY_FILE, file.replace(entry, `手で壊した c-mem-1 のメモ\n`));
      view = await inspect(page, "memory", "c-mem-1");
      expect(view.state).toBe("blocked"); expect(view.blockReason).toBe("not-separable");
      expect(await read(page, DAY_FILE)).toContain("手で壊した");
    });

    test("the file was fixed by hand to match the device: only 保存を再開する is offered, and the start-up also resumes by itself", async ({ page }) => {
      test.setTimeout(180_000);
      await setup(page);
      await editMemoryOnBothSides(page);
      const view: any = await inspect(page, "memory", "c-mem-1");
      const file = await read(page, DAY_FILE);
      await write(page, DAY_FILE, file.split(SEPARATOR).map((s) => (s.includes("id: c-mem-1") ? view.deviceText : s)).join(SEPARATOR));
      const same: any = await inspect(page, "memory", "c-mem-1");
      expect(same.state).toBe("same"); expect(same.choices).toEqual(["resume"]);
      const r: any = await resolve(page, same.snapshot, "resume");
      expect(r.kind, JSON.stringify(r)).toBe("done"); expect(r.resolved).toBe(true); expect(r.state).toBe("clean");
      expect(((await kept(page)) as any).versions.length).toBe(0);
    });

    test("an empty AI turn is not a conflict: the check and the conflict screen agree, saving goes on, 保存を再開する changes no file; a really different turn is still a conflict", async ({ page }) => {
      test.setTimeout(180_000);
      await setup(page);
      const save = (turns: string[], at: string) => page.evaluate(async ({ turns, at }) => (window as any).__settle(await (window as any).D.dbm.putConversationWithOutbox((window as any).__conv(turns, at))), { turns, at });
      const path = await page.evaluate(async () => { for await (const [name] of (await (window as any).__root.getDirectoryHandle("Conversations")).entries()) return `Conversations/${name}`; }) as string;
      const turns = ["架空の問い", "架空の答え", "架空の問い2", "", "架空の問い3", "架空の答え3"];
      expect((await save(turns, LATER) as any).status).toBe("done");
      expect(await check(page)).toEqual({ state: "clean", findings: [] });
      const seen: any = await inspect(page, "conversation", "c-conv");
      expect(seen.state).toBe("same"); expect(seen.choices).toEqual(["resume"]);
      const before = await read(page, path);
      expect(before).toContain("**Tsumugi:** \n");

      const resumed: any = await resolve(page, seen.snapshot, "resume");
      expect(resumed.kind, JSON.stringify(resumed)).toBe("done"); expect(resumed.resolved).toBe(true); expect(resumed.state).toBe("clean");
      expect(await read(page, path)).toBe(before);
      expect(((await kept(page)) as any).versions.length).toBe(0);

      // the conversation goes on after the empty turn: the save is not held, and the earlier turns stay as they were
      const more = [...turns, "架空の問い4", "架空の答え4"];
      expect((await save(more, "2026-10-22T00:00:00.000Z") as any).status).toBe("done");
      expect(await read(page, path)).toContain("**Tsumugi:** 架空の答え4");
      expect(await check(page)).toEqual({ state: "clean", findings: [] });

      // a really different turn, in the same conversation: the save holds and both screens say so
      const saved = await read(page, path);
      await write(page, path, saved.replace("**User:** 架空の問い3", "**User:** 架空の問い3（手で書き直した）"));
      expect((await save([...more, "架空の問い5"], "2026-10-23T00:00:00.000Z") as any).status).toBe("held");
      const found = await check(page);
      expect(found.findings).toContain("c-conv:needsChoice:different-content");
      const differs: any = await inspect(page, "conversation", "c-conv");
      expect(differs.state).toBe("differs");
      expect(await outbox(page, "conversation:c-conv")).toEqual({ status: "held", reason: "markdown-conflict" });
      expect((await device(page, "conversation", "c-conv") as any).turns.map((t: any) => t.content)).toEqual([...more, "架空の問い5"]);
    });

    test("Recovery Apply does not turn a hand edit into Tsumugi's version: the next device update holds and the hand-written text stays", async ({ page }) => {
      test.setTimeout(180_000);
      await setup(page);
      const conversationPath = await page.evaluate(async () => { const h = await (window as any).__root.getDirectoryHandle("Conversations"); for await (const [n] of h.entries()) return `Conversations/${n}`; }) as string;
      // a note the parser does not read (so the file still reads as equal to the device), and a Registry that lost its rows (old / damaged)
      await write(page, conversationPath, (await read(page, conversationPath)).replace("## Transcript", "架空の手書きのメモ\n\n## Transcript"));
      const shards: string[] = await page.evaluate(async () => { const out: string[] = []; const dir = await (await (window as any).__root.getDirectoryHandle(".tsumugi")).getDirectoryHandle("registry"); for await (const [n] of dir.entries()) out.push(`.tsumugi/registry/${n}`); return out; });
      for (const shard of shards) {
        const v = JSON.parse(await read(page, shard));
        for (const [p, row] of Object.entries<any>(v.files)) if (p === conversationPath) { delete v.files[p]; for (const [k, value] of Object.entries(v.records)) if (value === p) delete v.records[k]; void row; }
        await write(page, shard, JSON.stringify(v));
      }
      await page.evaluate(async () => {
        const { autoRepairRun } = (window as any).D;
        await autoRepairRun.runProductionVaultAutoRepair({ root: (window as any).__root, backend: "opfs", build: "e2e", isCancelled: () => false, checkOptions: { drainWaitMs: 1500, pollMs: 100, attempts: 3, retryDelayMs: 200 } });
      });
      await page.evaluate(async ({ LATER }) => (window as any).__settle(await (window as any).D.dbm.putConversationWithOutbox((window as any).__conv(["架空の問い", "架空の答え", "架空の続き"], LATER))), { LATER });
      expect(await read(page, conversationPath)).toContain("架空の手書きのメモ");
      expect((await outbox(page, "conversation:c-conv")).status).toBe("held");
    });
  });
}

test.describe("the app (Settings)", () => {
  for (const name of ["PC", "Android"] as const) {
    test.describe(name, () => {
      if (name === "Android") test.use({ userAgent: ANDROID_UA, viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true });
      test("a conflict hides 「✓ 最新の状態です」, shows both versions and what each choice changes, and after adopting the device version the fresh check says 「✓ 最新の状態です」", async ({ page }) => {
        test.setTimeout(240_000);
        await page.goto(`${BASE}/data`); await page.addScriptTag({ path: bundle });
        await page.evaluate(async () => {
          const { dbm, bootstrap } = (window as any).D; const root = await navigator.storage.getDirectory();
          const T = new Date(Date.now() - 86_400_000).toISOString(); const LATER = new Date(Date.now() - 3_600_000).toISOString();
          const meta = (id: string) => ({ id: `meta-${id}`, source: "ai-capture", sourceType: "chat", schemaVersion: "0.1", createdAt: T, updatedAt: T });
          const mem = (content: string, updatedAt: string) => ({ id: "app-c-mem", date: T, types: ["conversation"], conversationId: "app-c-conv", content, summary: "架空の要約", keywords: [], themeIds: [], personIds: [], emotionIds: [], goalIds: [], ideaIds: [], eventIds: [], links: [], createdAt: T, updatedAt, metadata: meta("app-c-mem") });
          await dbm.saveVaultHandle(root); await dbm.markVaultEpochCommitted(0); await dbm.markVaultWorldJournalMigrated();
          await dbm.putConversationWithOutbox({ id: "app-c-conv", persona: "companion", status: "captured", startedAt: T, endedAt: T, createdAt: T, updatedAt: T, memoryObjectIds: ["app-c-mem"], turns: [{ role: "user", content: "架空の話", timestamp: T }], metadata: meta("app-c-conv") });
          await dbm.putMemoryObjectWithOutbox(mem("架空の本文", T));
          await bootstrap.runSaveFoundationBootstrap({ root });
          const memories = await root.getDirectoryHandle("Memories");
          for await (const [n, h] of (memories as any).entries()) {
            const text = await (await h.getFile()).text();
            const w = await h.createWritable(); await w.write(text.replace("架空の本文", "架空の本文（手で直した）")); await w.close();
            void n;
          }
          await dbm.putMemoryObjectWithOutbox(mem("架空の本文（端末で更新）", LATER));
          await bootstrap.runSaveFoundationBootstrap({ root });
        });
        await page.goto(BASE);
        await page.getByRole("button", { name: /タップして始める|tsumugiを開く/ }).click();
        await page.getByRole("navigation", { name: "メインナビゲーション" }).getByRole("button", { name: "設定" }).click();
        await expect(page.getByTestId("vault-conflicts")).toBeVisible({ timeout: 90_000 });
        await expect(page.getByText("✓ 最新の状態です")).toHaveCount(0);
        await page.getByTestId("vault-conflict-open").click();
        await expect(page.getByTestId("vault-conflict-diff")).toContainText("手で直した");
        await expect(page.getByTestId("vault-conflict-diff")).toContainText("端末で更新");
        await expect(page.getByTestId("vault-conflict-choice-adopt-vault")).toBeVisible();
        // 候補は中身と「いつ書いたか」で見せ、場所は小さな補足に落とす。選ぶボタンは「こちらを残す」
        await expect(page.getByTestId("vault-conflict-candidate-device")).toContainText(/\d+月\d+日 \d{2}:\d{2}に書いたもの/);
        await expect(page.getByTestId("vault-conflict-candidate-device")).toContainText("この端末で書いたもの");
        await expect(page.getByTestId("vault-conflict-candidate-vault")).toContainText(/\d+月\d+日 \d{2}:\d{2}に書いたもの/);
        await expect(page.getByTestId("vault-conflict-candidate-vault")).toContainText("保存先のファイルにあったもの");
        await expect(page.getByTestId("vault-conflict-choice-adopt-device")).toContainText("こちらを残す");
        await expect(page.getByTestId("vault-conflict-choice-adopt-vault")).toContainText("こちらを残す");
        // 今は解決しない: nothing changes, it stays listed, and 最新 stays hidden
        await expect(page.getByTestId("vault-conflict-hold-note")).toContainText("何も変更しません");
        await page.getByTestId("vault-conflict-hold").click();
        await expect(page.getByTestId("vault-conflict-message")).toContainText("今は解決しないことにしました");
        await expect(page.getByTestId("vault-conflicts")).toBeVisible();
        await expect(page.getByText("✓ 最新の状態です")).toHaveCount(0);
        await page.getByTestId("vault-conflict-open").click();
        await page.getByTestId("vault-conflict-choice-adopt-device").click();
        await expect(page.getByTestId("vault-conflict-confirmation")).toContainText(/に書いたものを残すと/);
        await expect(page.getByTestId("vault-conflict-confirmation")).toContainText("端末の記録で置き換えます");
        await expect(page.getByTestId("vault-conflict-confirmation")).toContainText("Obsidianで見るファイルからは無くなります");
        await page.getByTestId("vault-conflict-confirm").click();
        try { await expect(page.getByText("✓ 最新の状態です")).toBeVisible({ timeout: 90_000 }); }
        catch { throw new Error(`no 最新. The screen said: ${await page.evaluate(() => document.body.innerText.replace(/\s+/g, " ").slice(0, 1800))}`); }
        await expect(page.getByTestId("vault-conflicts")).toHaveCount(0);
        await expect(page.getByTestId("vault-conflict-outcome")).toContainText("問題が無くなった");
        // Issue #70: the kept version no longer lives in the normal Settings screen — it is in 「詳細な管理」.
        // Delete-on-resolution: the completed resolution left no kept version behind, in the panel or on disk.
        await expect(page.getByTestId("vault-kept-versions")).toHaveCount(0);
        await page.getByTestId("vault-management-open").click();
        await expect(page.getByTestId("vault-management-conflict-outcome")).toContainText("問題が無くなった");
        await expect(page.getByTestId("vault-kept-version")).toHaveCount(0);
        await expect(page.getByTestId("vault-kept-versions")).toContainText("残している記録はありません。");
        // closing the panel returns to the Settings screen
        await page.getByTestId("vault-management-close").click();
        await expect(page.getByTestId("vault-kept-versions")).toHaveCount(0);
        const keptFiles = await page.evaluate(async () => {
          const root = await navigator.storage.getDirectory();
          try {
            const dir = await (await root.getDirectoryHandle(".tsumugi")).getDirectoryHandle("conflict-versions");
            const out: string[] = []; for await (const [, h] of (dir as any).entries()) out.push(await (await h.getFile()).text()); return out;
          } catch { return [] as string[]; }
        });
        expect(keptFiles.length).toBe(0);
      });

      test("a kept version left by an interrupted resolution can be read, copied and exported in 「詳細な管理」", async ({ page }) => {
        test.setTimeout(240_000);
        await page.goto(`${BASE}/data`); await page.addScriptTag({ path: bundle });
        await page.evaluate(async () => {
          const { dbm, bootstrap, conflict, conflictRun, lockMod } = (window as any).D; const root = await navigator.storage.getDirectory();
          const T = new Date(Date.now() - 86_400_000).toISOString(); const LATER = new Date(Date.now() - 3_600_000).toISOString();
          const meta = (id: string) => ({ id: `meta-${id}`, source: "ai-capture", sourceType: "chat", schemaVersion: "0.1", createdAt: T, updatedAt: T });
          const mem = (content: string, updatedAt: string) => ({ id: "app-i-mem", date: T, types: ["conversation"], conversationId: "app-i-conv", content, summary: "架空の要約", keywords: [], themeIds: [], personIds: [], emotionIds: [], goalIds: [], ideaIds: [], eventIds: [], links: [], createdAt: T, updatedAt, metadata: meta("app-i-mem") });
          await dbm.saveVaultHandle(root); await dbm.markVaultEpochCommitted(0); await dbm.markVaultWorldJournalMigrated(); lockMod.setTabVaultEpoch(0);
          await dbm.putConversationWithOutbox({ id: "app-i-conv", persona: "companion", status: "captured", startedAt: T, endedAt: T, createdAt: T, updatedAt: T, memoryObjectIds: ["app-i-mem"], turns: [{ role: "user", content: "架空の話", timestamp: T }], metadata: meta("app-i-conv") });
          await dbm.putMemoryObjectWithOutbox(mem("架空の本文", T));
          await bootstrap.runSaveFoundationBootstrap({ root });
          const memories = await root.getDirectoryHandle("Memories");
          for await (const [n, h] of (memories as any).entries()) {
            const text = await (await h.getFile()).text();
            const w = await h.createWritable(); await w.write(text.replace("架空の本文", "架空の本文（手で直した）")); await w.close();
            void n;
          }
          await dbm.putMemoryObjectWithOutbox(mem("架空の本文（端末で更新）", LATER));
          await bootstrap.runSaveFoundationBootstrap({ root });
          // interrupt the resolution right after the kept version is written: that kept version stays
          const view = await conflict.inspectConflict(root, { recordType: "memory", recordId: "app-i-mem" });
          if (view.state !== "differs") throw new Error("conflict not ready: " + view.state);
          const env = conflictRun.createProductionConflictEnv({ root, backend: "opfs", build: "e2e", isCancelled: () => false, checkOptions: { drainWaitMs: 1500, pollMs: 100, attempts: 3, retryDelayMs: 200 } });
          env.checkpoint = (stage: string) => { if (stage === "after-kept") throw new Error("fictional: the tab was closed here"); };
          try { await conflict.resolveConflict(env, view.snapshot, "adopt-device"); } catch { /* interrupted on purpose */ }
          const list = await conflict.listKeptVersions(root);
          if (list.versions.length !== 1) throw new Error("the interrupted resolution left no kept version");
        });
        await page.goto(BASE);
        await page.getByRole("button", { name: /タップして始める|tsumugiを開く/ }).click();
        await page.getByRole("navigation", { name: "メインナビゲーション" }).getByRole("button", { name: "設定" }).click();
        await page.getByTestId("vault-management-open").click();
        await expect(page.getByTestId("vault-kept-version")).toHaveCount(1);
        // the kept version can be read, copied and exported
        await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t: string) => { (window as any).__copied = t; } } }));
        await page.getByTestId("vault-kept-version").locator("summary").click();
        await expect(page.getByTestId("vault-kept-vault")).toContainText("手で直した");
        await expect(page.getByTestId("vault-kept-device")).toContainText("端末で更新");
        await page.getByTestId("vault-kept-copy-vault").click();
        await expect(page.getByTestId("vault-kept-message")).toContainText("コピーしました");
        expect(await page.evaluate(() => (window as any).__copied)).toContain("手で直した");
        const [download] = await Promise.all([page.waitForEvent("download"), page.getByTestId("vault-kept-export").click()]);
        const exported = readFileSync(await download.path(), "utf8");
        expect(exported).toContain("手で直した"); expect(exported).toContain("端末で更新"); expect(download.suggestedFilename()).toMatch(/^tsumugi-kept-memory-.*\.md$/);
        // closing the panel returns to the Settings screen
        await page.getByTestId("vault-management-close").click();
        await expect(page.getByTestId("vault-kept-versions")).toHaveCount(0);
      });
    });
  }
});
