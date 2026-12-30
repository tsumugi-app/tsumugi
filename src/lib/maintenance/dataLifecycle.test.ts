/**
 * Data lifecycle (Vault presence check, purge rules) with an in-memory Vault and a fake IndexedDB. Dummy data only. Run: `npm run test:maintenance`.
 */
/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-explicit-any */
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import Module from "node:module";

const OUT = path.join(__dirname, "..", "..");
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
const dbm = require(path.join(OUT, "lib/db.js")) as typeof import("../db");
const life = require(path.join(OUT, "lib/dataLifecycle.js")) as typeof import("../dataLifecycle");
const md = require(path.join(OUT, "lib/markdown.js")) as typeof import("../markdown");
const testSupport = require(path.join(OUT, "lib/maintenance/testSupport.js")) as typeof import("./testSupport");
const deletion = require(path.join(OUT, "lib/vaultDeletion.js")) as typeof import("../vaultDeletion");
const flow = require(path.join(OUT, "lib/deleteFlow.js")) as typeof import("../deleteFlow");
const adoption = require(path.join(OUT, "lib/vaultIdentityAdoption.js")) as typeof import("../vaultIdentityAdoption");

const T = "2026-08-20T00:00:00.000Z";
const meta = { id: "meta", source: "ai-capture" as const, sourceType: "chat" as const, schemaVersion: "0.1", createdAt: T, updatedAt: T };
const memory = (id: string, links: any[] = []): any => ({ id, date: T, types: ["conversation"], conversationId: "c1", content: "本文", summary: "要約", keywords: [], themeIds: [], personIds: [], emotionIds: [], goalIds: [], ideaIds: [], eventIds: [], links, createdAt: T, updatedAt: T, metadata: meta });
const tomb = (kind: "memory" | "conversation", id: string, over: Partial<import("../db").Tombstone> = {}): import("../db").Tombstone =>
  ({ v: 1, kind, id, deletedAt: "2026-01-01T00:00:00.000Z", date: T, startedAt: T, vault: "unverified", ...over });

function deletionWorld(id = "erase-me") {
  const v = new testSupport.FakeVault();
  const kept = md.memoryObjectToMarkdown(memory("keep-me")) + "\n<!-- external annotation: KEEP EXACTLY -->\n";
  v.put("moved/deep/renamed.MD", md.memoryObjectToMarkdown(memory(id)) + "\n<!-- tsumugi:entry -->\n\n" + kept);
  v.put("another/copy.md", md.memoryObjectToMarkdown(memory(id)));
  v.put(".tsumugi/recovery/backup.md", md.memoryObjectToMarkdown(memory(id)));
  v.put("private.md", "A handwritten note mentioning " + id);
  v.put(".tsumugi/vault-identity.json", JSON.stringify({ vaultId: "delete-vault" }));
  v.put(".tsumugi/index.json", JSON.stringify({ [id]: "moved/deep/renamed.MD", "keep-me": "moved/deep/renamed.MD" }));
  v.put(".tsumugi/registry-meta.json", JSON.stringify({ schemaVersion: 1, registryGeneration: "old-generation", dirtyOwnerInstanceId: null }));
  v.put(".tsumugi/registry/00.json", JSON.stringify({ schemaVersion: 1, bucket: 0, records: { day: "moved/deep/renamed.MD" }, files: { "moved/deep/renamed.MD": { recordType: "memory-day", contentHash: require(path.join(OUT, "lib/vault.js")).hashVaultText(v.snapshot()["moved/deep/renamed.MD"]), memberIds: [id, "keep-me"], memberHashes: { [id]: "h", "keep-me": "keep-h" }, status: "ok" } } }));
  v.put(".tsumugi/history/2026-08.json", JSON.stringify({ version: 2, month: "2026-08", days: { "2026-08-20": { conversations: [{ id: "unrelated-conv" }], normalMemories: [{ id }, { id: "keep-me" }], reflections: [] } } }));
  v.put(".tsumugi/history-meta.json", JSON.stringify({ version: 1, months: { "2026-08": { conversations: 1, memories: 2 } }, totalConversations: 1, totalMemories: 2 }));
  return { v, kept, t: tomb("memory", id, { vaultId: "delete-vault" }) };
}
const planFor = (w: ReturnType<typeof deletionWorld>) => deletion.buildVaultDeletionPlan(new Map(Object.entries(w.v.snapshot())), w.t, "delete-vault", 0);

test("physical deletion: moved/renamed duplicate copies, shared day, History, index and registry converge; unknown bytes and archives survive", async () => {
  const w = deletionWorld(); const before = w.v.snapshot(); const plan = planFor(w);
  assert.deepEqual(w.v.snapshot(), before, "preview is read only");
  await deletion.applyVaultDeletionEdits(w.v.root(), plan);
  const final = w.v.snapshot();
  assert.equal(final["moved/deep/renamed.MD"], w.kept);
  assert.equal(final["another/copy.md"], undefined);
  assert.equal(final["private.md"], before["private.md"]);
  assert.equal(final[".tsumugi/recovery/backup.md"], before[".tsumugi/recovery/backup.md"]);
  assert.deepEqual(JSON.parse(final[".tsumugi/index.json"]), { "keep-me": "moved/deep/renamed.MD" });
  const row = JSON.parse(final[".tsumugi/registry/00.json"]).files["moved/deep/renamed.MD"];
  assert.deepEqual(row.memberIds, ["keep-me"]); assert.ok(row.memberHashes["keep-me"]); assert.equal(row.memberHashes["erase-me"], undefined); assert.equal(row.status, "ok");
  assert.deepEqual(JSON.parse(final[".tsumugi/history/2026-08.json"]).days["2026-08-20"].normalMemories, [{ id: "keep-me" }]);
  assert.equal(JSON.parse(final[".tsumugi/history-meta.json"]).totalMemories, 1);
  assert.equal(JSON.parse(final[".tsumugi/registry-meta.json"]).registryGeneration, undefined);
  await deletion.applyVaultDeletionEdits(w.v.root(), plan); assert.deepEqual(w.v.snapshot(), final, "retry is idempotent");
});

test("physical deletion: every interrupted prefix resumes safely, including Markdown gone before metadata writes", async () => {
  const original = deletionWorld(); const plan = planFor(original);
  for (let n = 0; n <= plan.edits.length; n++) {
    const v = original.v.copy();
    await deletion.applyVaultDeletionEdits(v.root(), { ...plan, edits: plan.edits.slice(0, n) });
    await deletion.applyVaultDeletionEdits(v.root(), plan);
    assert.equal(v.snapshot()["moved/deep/renamed.MD"], original.kept);
    assert.equal(JSON.parse(v.snapshot()[".tsumugi/history-meta.json"]).totalMemories, 1);
  }
});

test("physical deletion: external edits invalidate confirmation; failure during write preserves other records and retries", async () => {
  const w = deletionWorld(); const plan = planFor(w);
  w.v.put("another/copy.md", w.v.snapshot()["another/copy.md"] + "external edit");
  const before = w.v.snapshot();
  await assert.rejects(deletion.applyVaultDeletionEdits(w.v.root(), plan), /content-changed/);
  assert.deepEqual(w.v.snapshot(), before, "preflight catches changes before the first deletion");
  const w2 = deletionWorld(); const p2 = planFor(w2);
  w2.v.writeShouldFail.add(".tsumugi/index.json");
  await assert.rejects(deletion.applyVaultDeletionEdits(w2.v.root(), p2), /simulated write failure/);
  assert.equal(w2.v.snapshot()["moved/deep/renamed.MD"], w2.kept);
  w2.v.writeShouldFail.clear(); await deletion.applyVaultDeletionEdits(w2.v.root(), p2);
  assert.equal(JSON.parse(w2.v.snapshot()[".tsumugi/index.json"])["erase-me"], undefined);
});

test("physical deletion: a failed file removal stops, preserves the pending suffix, and can be retried", async () => {
  const w = deletionWorld(); const plan = planFor(w); const root = w.v.root();
  const getDir = root.getDirectoryHandle.bind(root);
  root.getDirectoryHandle = async (name: string, options: unknown) => {
    const dir = await getDir(name, options);
    if (name === "another") dir.removeEntry = async () => { throw new DOMException("permission lost", "NotAllowedError"); };
    return dir;
  };
  await assert.rejects(deletion.applyVaultDeletionEdits(root, plan), (e: Error) => e.name === "NotAllowedError");
  assert.ok(w.v.snapshot()["another/copy.md"]);
  assert.equal(w.v.snapshot()["moved/deep/renamed.MD"], w.kept);
  await deletion.applyVaultDeletionEdits(w.v.root(), plan);
  assert.equal(w.v.snapshot()["another/copy.md"], undefined);
});

test("physical deletion: malformed metadata and ambiguous ownership stop before any mutation", () => {
  const w = deletionWorld(); w.v.put(".tsumugi/history/2026-08.json", "broken");
  assert.throws(() => planFor(w));
  const x = deletionWorld(); x.v.put("foreign.md", "---\nid: erase-me\ndate: 2026-08-20\n---\nuser text");
  assert.throws(() => planFor(x), /not-owned/);
});

test("physical deletion uses the restore parser's exact day boundary and never splits a conversation transcript", async () => {
  const w = deletionWorld();
  const body = md.memoryObjectToMarkdown(memory("body-owner")) + "\n<!-- tsumugi:entry -->\n" + md.memoryObjectToMarkdown(memory(w.t.id));
  assert.deepEqual(md.parseMemoryDayFile(body).map((m) => m.id), ["body-owner"]);
  w.v.put("examples.md", body);
  await deletion.applyVaultDeletionEdits(w.v.root(), planFor(w));
  assert.equal(w.v.snapshot()["examples.md"], body, "an example inside another Memory is not deletion authority");
  const v = new testSupport.FakeVault();
  v.put("talk.md", `---\ntsumugi: true\nid: whole-conv\nstartedAt: ${T}\n---\nTranscript\n` + md.MEMORY_ENTRY_SEPARATOR + "retained transcript suffix");
  const p = deletion.buildVaultDeletionPlan(new Map(Object.entries(v.snapshot())), tomb("conversation", "whole-conv"), "v", 0);
  await deletion.applyVaultDeletionEdits(v.root(), p); assert.equal(v.snapshot()["talk.md"], undefined);
});

// ---------------------------------------------------------------------------
// CRLF day-fileのエントリ分割（ラウンド6）：LF固定の区切りで割ると全体が
// 1エントリになり、先頭memberの削除でファイル全体が消え、末尾memberの
// 削除が無言で起きない。復元parserと同じ境界（改行形式に寛容）で割り、
// 残るエントリの生バイトは一切書き換えない。
// ---------------------------------------------------------------------------

const crlfOf = (s: string) => s.replace(/\n/g, "\r\n");
function crlfDayWorld() {
  const v = new testSupport.FakeVault();
  const hash = require(path.join(OUT, "lib/vault.js")).hashVaultText as (t: string) => string;
  const DAY = "Memories/2026-08-20.md";
  const ser = (id: string) => md.memoryObjectToMarkdown(memory(id));
  const midRaw = ser("del-mid") + "\n<!-- external annotation: KEEP EXACTLY -->\n";
  const lfFile = [ser("del-first"), midRaw, ser("del-last")].join(md.MEMORY_ENTRY_SEPARATOR);
  v.put(DAY, crlfOf(lfFile));
  v.put(".tsumugi/index.json", JSON.stringify({ "del-first": DAY, "del-mid": DAY, "del-last": DAY }));
  v.put(".tsumugi/registry-meta.json", JSON.stringify({ schemaVersion: 1, registryGeneration: "old-generation", dirtyOwnerInstanceId: null }));
  // Registryの基準はresyncが残す形（LF正規化済みcontentHash）。
  v.put(".tsumugi/registry/00.json", JSON.stringify({ schemaVersion: 1, bucket: 0, records: { day: DAY }, files: { [DAY]: { recordType: "memory-day", contentHash: hash(lfFile), memberIds: ["del-first", "del-mid", "del-last"], memberHashes: { "del-first": hash(ser("del-first")), "del-mid": hash(ser("del-mid")), "del-last": hash(ser("del-last")) }, status: "ok" } } }));
  v.put(".tsumugi/history/2026-08.json", JSON.stringify({ version: 2, month: "2026-08", days: { "2026-08-20": { conversations: [], normalMemories: [{ id: "del-first" }, { id: "del-mid" }, { id: "del-last" }], reflections: [] } } }));
  v.put(".tsumugi/history-meta.json", JSON.stringify({ version: 1, months: { "2026-08": { conversations: 0, memories: 3 } }, totalConversations: 0, totalMemories: 3 }));
  return { v, DAY, ser, midRaw, lfFile };
}
const crlfPlan = (w: ReturnType<typeof crlfDayWorld>, id: string) => deletion.buildVaultDeletionPlan(new Map(Object.entries(w.v.snapshot())), tomb("memory", id), "delete-vault", 0);

test("physical deletion: a CRLF day-file deletes only the target member (first / middle / last); survivors stay byte-identical", async () => {
  const cases: { target: string; survivorsLf: string[]; survivorIds: string[] }[] = [
    { target: "del-first", survivorsLf: ["mid", "last"], survivorIds: ["del-mid", "del-last"] },
    { target: "del-mid", survivorsLf: ["first", "last"], survivorIds: ["del-first", "del-last"] },
    { target: "del-last", survivorsLf: ["first", "mid"], survivorIds: ["del-first", "del-mid"] },
  ];
  for (const c of cases) {
    const w = crlfDayWorld();
    const rawOf = (name: string) => (name === "mid" ? w.midRaw : w.ser(`del-${name}`));
    const expected = crlfOf(c.survivorsLf.map(rawOf).join(md.MEMORY_ENTRY_SEPARATOR));
    const plan = crlfPlan(w, c.target);
    const edit = plan.edits.find((e) => e.path === w.DAY);
    assert.ok(edit, `${c.target}: the day-file must be edited`);
    assert.equal(edit!.after, expected, `${c.target}: only the target segment is removed, survivors keep their exact CRLF bytes`);
    await deletion.applyVaultDeletionEdits(w.v.root(), plan);
    const final = w.v.snapshot();
    assert.equal(final[w.DAY], expected, c.target);
    const row = JSON.parse(final[".tsumugi/registry/00.json"]).files[w.DAY];
    assert.deepEqual(row.memberIds, c.survivorIds, `${c.target}: registry members follow the file`);
    assert.notEqual(row.status, "ok", `${c.target}: a CRLF survivor container is not left as a dangling ok`);
    assert.equal(row.memberHashes[c.target], undefined, c.target);
    assert.deepEqual(JSON.parse(final[".tsumugi/history/2026-08.json"]).days["2026-08-20"].normalMemories.map((r: { id: string }) => r.id), c.survivorIds, c.target);
  }
});

test("physical deletion: an LF day-file deletes only the target member (control — unchanged behavior)", async () => {
  const w = crlfDayWorld();
  w.v.put(w.DAY, w.lfFile);
  const plan = crlfPlan(w, "del-mid");
  const edit = plan.edits.find((e) => e.path === w.DAY);
  assert.equal(edit!.after, [w.ser("del-first"), w.ser("del-last")].join(md.MEMORY_ENTRY_SEPARATOR));
  await deletion.applyVaultDeletionEdits(w.v.root(), plan);
  assert.equal(w.v.snapshot()[w.DAY], edit!.after);
});

test("physical deletion: deleting the only member of a CRLF day-file removes the file and its registry row", async () => {
  const v = new testSupport.FakeVault();
  const hash = require(path.join(OUT, "lib/vault.js")).hashVaultText as (t: string) => string;
  const DAY = "Memories/2026-08-20.md";
  const lfFile = md.memoryObjectToMarkdown(memory("del-only"));
  v.put(DAY, crlfOf(lfFile));
  v.put(".tsumugi/index.json", JSON.stringify({ "del-only": DAY }));
  v.put(".tsumugi/registry/00.json", JSON.stringify({ schemaVersion: 1, bucket: 0, records: { day: DAY }, files: { [DAY]: { recordType: "memory-day", contentHash: hash(lfFile), memberIds: ["del-only"], memberHashes: { "del-only": hash(lfFile) }, status: "ok" } } }));
  v.put(".tsumugi/history/2026-08.json", JSON.stringify({ version: 2, month: "2026-08", days: { "2026-08-20": { conversations: [], normalMemories: [{ id: "del-only" }], reflections: [] } } }));
  v.put(".tsumugi/history-meta.json", JSON.stringify({ version: 1, months: { "2026-08": { conversations: 0, memories: 1 } }, totalConversations: 0, totalMemories: 1 }));
  const plan = deletion.buildVaultDeletionPlan(new Map(Object.entries(v.snapshot())), tomb("memory", "del-only"), "delete-vault", 0);
  assert.equal(plan.edits.find((e) => e.path === DAY)!.after, null, "the emptied file is removed, not left blank");
  await deletion.applyVaultDeletionEdits(v.root(), plan);
  const final = v.snapshot();
  assert.equal(final[DAY], undefined);
  const shard = JSON.parse(final[".tsumugi/registry/00.json"]);
  assert.equal(shard.files[DAY], undefined, "no registry row is left pointing at the deleted file");
  assert.deepEqual(Object.values(shard.records), [], "no registry key is left pointing at the deleted file");
  assert.equal(JSON.parse(final[".tsumugi/history-meta.json"]).totalMemories, 0);
});

test("physical deletion: a CRLF target that cannot be identified safely changes no file (absent id / prose mention / not-owned)", async () => {
  const w = crlfDayWorld();
  const absent = crlfPlan(w, "del-absent");
  assert.equal(absent.edits.find((e) => e.path === w.DAY), undefined, "an id that is not in the file produces no day-file edit");
  await deletion.applyVaultDeletionEdits(w.v.root(), absent);
  assert.equal(w.v.snapshot()[w.DAY], crlfOf(w.lfFile), "the file is byte-identical");

  // frontmatterの無い散文セグメントは、本文にidが書かれていても削除の根拠にならず、生バイトのまま残る。
  const v = new testSupport.FakeVault();
  const prose = "ただの手書きメモ\nid: del-first と書いてあるが、これは記録ではない\n";
  const file = crlfOf([w.ser("del-first"), prose, w.ser("del-last")].join(md.MEMORY_ENTRY_SEPARATOR));
  v.put(w.DAY, file);
  const plan = deletion.buildVaultDeletionPlan(new Map(Object.entries(v.snapshot())), tomb("memory", "del-first"), "delete-vault", 0);
  assert.equal(plan.edits.find((e) => e.path === w.DAY)!.after, crlfOf([prose, w.ser("del-last")].join(md.MEMORY_ENTRY_SEPARATOR)), "the prose segment survives byte-identical");

  // idは一致するがTsumugiの記録でないものは、明示的なエラーで止まる（LFと同じ）。
  const foreign = new testSupport.FakeVault();
  foreign.put("foreign.md", crlfOf("---\nid: del-first\ndate: 2026-08-20\n---\nuser text"));
  assert.throws(() => deletion.buildVaultDeletionPlan(new Map(Object.entries(foreign.snapshot())), tomb("memory", "del-first"), "delete-vault", 0), /not-owned/);
});

test("physical deletion: a CRLF day-file edited after confirmation aborts the apply; nothing is written", async () => {
  const w = crlfDayWorld(); const plan = crlfPlan(w, "del-first");
  w.v.put(w.DAY, crlfOf(w.lfFile) + "external edit");
  const before = w.v.snapshot();
  await assert.rejects(deletion.applyVaultDeletionEdits(w.v.root(), plan), /content-changed/);
  assert.deepEqual(w.v.snapshot(), before, "preflight catches the drift before any deletion");
});

test("physical deletion: a hand-edited CRLF survivor keeps its exact bytes and is not blessed as a safe baseline", async () => {
  const w = crlfDayWorld();
  const editedMid = w.ser("del-mid").replace("本文", "手で直した架空の本文");
  const lfFile = [w.ser("del-first"), editedMid, w.ser("del-last")].join(md.MEMORY_ENTRY_SEPARATOR);
  w.v.put(w.DAY, crlfOf(lfFile));
  await deletion.applyVaultDeletionEdits(w.v.root(), crlfPlan(w, "del-first"));
  const final = w.v.snapshot();
  assert.equal(final[w.DAY], crlfOf([editedMid, w.ser("del-last")].join(md.MEMORY_ENTRY_SEPARATOR)), "the hand edit survives byte-identical");
  const row = JSON.parse(final[".tsumugi/registry/00.json"]).files[w.DAY];
  assert.deepEqual(row.memberIds, ["del-mid", "del-last"]);
  assert.notEqual(row.status, "ok", "the externally edited container is downgraded, never blessed");
});

test("physical deletion: a surviving member's hash advances only if Tsumugi wrote the previous version; a hand-edited member never gains a hash", () => {
  const hash = require(path.join(OUT, "lib/vault.js")).hashVaultText as (t: string) => string;
  const sep = md.MEMORY_ENTRY_SEPARATOR, DAY = "Memories/2026-08-20.md";
  const link = { sourceId: "linked", targetId: "gone", type: "related", createdAt: T };
  const linked = md.memoryObjectToMarkdown(memory("linked", [link])), edited = md.memoryObjectToMarkdown({ ...memory("edited"), content: "手で直した架空の本文" }), noHash = md.memoryObjectToMarkdown(memory("no-hash"));
  const file = [md.memoryObjectToMarkdown(memory("gone")), linked, edited, noHash].join(sep);
  const shard = { schemaVersion: 1, bucket: 0, records: { day: DAY }, files: { [DAY]: { recordType: "memory-day", status: "ok", contentHash: hash(file), memberIds: ["gone", "linked", "edited", "no-hash"], memberHashes: { gone: hash(md.memoryObjectToMarkdown(memory("gone"))), linked: hash(linked), edited: hash(md.memoryObjectToMarkdown(memory("edited"))) } } } };
  const plan = deletion.buildVaultDeletionPlan(new Map([[DAY, file], [".tsumugi/registry/00.json", JSON.stringify(shard)]]), tomb("memory", "gone"), "v", 0);
  const row = JSON.parse(plan.edits.find((e) => e.path === ".tsumugi/registry/00.json")!.after as string).files[DAY];
  assert.equal(row.memberHashes.linked, hash(md.memoryObjectToMarkdown(memory("linked"))), "the link was removed by this deletion: the hash follows");
  assert.equal(row.memberHashes.edited, shard.files[DAY].memberHashes.edited, "the recorded value stays: the hand edit does not become Tsumugi's version");
  assert.equal(row.memberHashes["no-hash"], undefined);
  assert.equal(row.memberHashes.gone, undefined);
});

test("physical deletion keeps a guarded registry container for externally added or moved survivors", async () => {
  const w = deletionWorld();
  const shard = JSON.parse(w.v.snapshot()[".tsumugi/registry/00.json"]);
  shard.files["moved/deep/renamed.MD"].memberIds = [w.t.id];
  shard.files["moved/deep/renamed.MD"].status = "conflict";
  w.v.put(".tsumugi/registry/00.json", JSON.stringify(shard));
  await deletion.applyVaultDeletionEdits(w.v.root(), planFor(w));
  const result = JSON.parse(w.v.snapshot()[".tsumugi/registry/00.json"]);
  assert.equal(result.records.day, "moved/deep/renamed.MD");
  assert.deepEqual(result.files["moved/deep/renamed.MD"].memberIds, ["keep-me"]);
  assert.equal(result.files["moved/deep/renamed.MD"].status, "conflict");
  const vault = require(path.join(OUT, "lib/vault.js")) as typeof import("../vault");
  const key = vault.dayFileRegistryKey(T); const bucket = vault.vaultRegistryBucketOf(key);
  const guarded = JSON.parse(w.v.snapshot()[`.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`]);
  assert.equal(guarded.records[key], "moved/deep/renamed.MD");
  assert.notEqual(guarded.files[guarded.records[key]].status, undefined);
});

test("physical deletion removes retained Vault links and conversation references without rewriting their body or unknown fields", async () => {
  const w = deletionWorld();
  const linked = memory("keep-linked", [{ id: "l", sourceId: "keep-linked", targetId: w.t.id }]);
  const body = "\nEXTERNAL TEXT: preserve line breaks\n\n";
  w.v.put("links.md", md.memoryObjectToMarkdown(linked) + body);
  w.v.put("talk.md", `---\ntsumugi: true\nid: keep-talk\nstartedAt: ${T}\nmemoryObjectIds: ["${w.t.id}", "keep-linked"]\nunknown: preserve-this\n---\nUser prose\n`);
  await deletion.applyVaultDeletionEdits(w.v.root(), planFor(w));
  const result = w.v.snapshot();
  assert.deepEqual(md.parseMemoryObjectMarkdown(result["links.md"])!.links, []);
  assert.ok(result["links.md"].endsWith(body));
  assert.deepEqual(md.parseFrontmatter(result["talk.md"])!.frontmatter.memoryObjectIds, ["keep-linked"]);
  assert.ok(result["talk.md"].includes("unknown: preserve-this\n---\nUser prose\n"));
});

test("physical deletion does not bless pre-existing external edits as a safe registry baseline", async () => {
  const w = deletionWorld();
  w.v.put("moved/deep/renamed.MD", w.v.snapshot()["moved/deep/renamed.MD"] + "external edit after registry was written\n");
  await deletion.applyVaultDeletionEdits(w.v.root(), planFor(w));
  assert.equal(JSON.parse(w.v.snapshot()[".tsumugi/registry/00.json"]).files["moved/deep/renamed.MD"].status, "needs-resync");
  assert.ok(w.v.snapshot()["moved/deep/renamed.MD"].endsWith("external edit after registry was written\n"));
});

test("physical deletion: cascade includes Vault-only memories; keeping the conversation's memories is the default", async () => {
  const v = new testSupport.FakeVault();
  v.put("moved/talk.md", "---\ntsumugi: true\nid: gone-conversation\nstartedAt: 2026-08-20\n---\nconversation");
  v.put("moved/mem.md", md.memoryObjectToMarkdown({ ...memory("vault-only"), conversationId: "gone-conversation" }));
  const files = new Map(Object.entries(v.snapshot()));
  const plain = deletion.buildVaultDeletionPlan(files, tomb("conversation", "gone-conversation"), "v", 0);
  assert.deepEqual(plain.ids, ["gone-conversation"]);
  const cascade = deletion.buildVaultDeletionPlan(files, tomb("conversation", "gone-conversation", { cascade: true }), "v", 0);
  assert.deepEqual(cascade.ids, ["gone-conversation", "vault-only"]);
  await deletion.applyVaultDeletionEdits(v.root(), cascade); assert.deepEqual(v.snapshot(), {});
});

test("physical deletion: durable pending intent cannot be lifted; restart retries the stored plan; complete intent survives purge and restore", async () => {
  testSupport.installFakeLocks();
  const w = deletionWorld("durable-delete"); const root = w.v.root(); root.isSameEntry = async () => true;
  await dbm.markVaultEpochCommitted(0); await dbm.markVaultWorldJournalMigrated();
  await dbm.putVaultIdentityRecord({ id: "current", vaultId: "delete-vault", activeVaultEpoch: 0, registryGeneration: null, pairedAt: T } as never);
  await dbm.saveVaultHandle(root);
  await dbm.putMemoryObject(memory(w.t.id)); await dbm.deleteMemoryByUser(w.t.id, w.t.deletedAt);
  const seen = (await dbm.getTombstone("memory", w.t.id))!;
  const plan = await deletion.previewVaultDeletion(root, seen);
  require(path.join(OUT, "lib/fakeIdb.js")).__failNextPutOn("tsumugi", "settings");
  const untouched = w.v.snapshot();
  await assert.rejects(deletion.confirmVaultDeletion(root, plan));
  assert.deepEqual(w.v.snapshot(), untouched, "a failed intent/journal transaction authorizes no Vault write");
  assert.equal((await dbm.getTombstone("memory", w.t.id))!.physicalDeletion, undefined);
  assert.equal(await dbm.readPhysicalDeletionJournal("memory", w.t.id), undefined);
  w.v.writeShouldFail.add(".tsumugi/index.json");
  await assert.rejects(deletion.confirmVaultDeletion(root, plan), /simulated write failure/);
  const pending = (await dbm.getTombstone("memory", w.t.id))!;
  assert.equal(pending.physicalDeletion, "pending"); assert.equal(await life.allowBack(pending), false);
  assert.ok(await dbm.readPhysicalDeletionJournal("memory", w.t.id));
  w.v.perm.readwrite = "denied";
  await assert.rejects(deletion.retryVaultDeletion(root, pending), /permission-required/);
  w.v.perm.readwrite = "granted"; w.v.writeShouldFail.clear();
  w.v.put("moved/deep/renamed.MD", "torn Worker write after process termination");
  await assert.rejects(deletion.retryVaultDeletion(root, pending), /content-changed/);
  const evidence = await dbm.readPhysicalDeletionJournal("memory", w.t.id);
  await assert.rejects(deletion.previewVaultDeletion(root, pending), /content-review-required/);
  assert.equal(await dbm.readPhysicalDeletionJournal("memory", w.t.id), evidence, "ordinary preview cannot erase the recoverable retained bytes");
  const repair = await deletion.previewVaultDeletionRepair(root, pending);
  assert.equal(repair.edits.find((e) => e.path === "moved/deep/renamed.MD")!.before, "torn Worker write after process termination");
  assert.equal(repair.edits.find((e) => e.path === "moved/deep/renamed.MD")!.after, w.kept);
  w.v.put("moved/deep/renamed.MD", "a new external edit after repair preview");
  await assert.rejects(deletion.confirmVaultDeletion(root, repair), /preview-changed/);
  await deletion.confirmVaultDeletion(root, await deletion.previewVaultDeletionRepair(root, pending));
  const done = (await dbm.getTombstone("memory", w.t.id))!;
  assert.equal(done.physicalDeletion, "complete"); assert.equal(await dbm.readPhysicalDeletionJournal("memory", w.t.id), undefined);
  assert.equal(life.purgeDecision(done, "2030-01-01").purgeable, false);
  assert.equal(await dbm.restoreMemoryObjectIfNotNewer(memory(w.t.id)), "tombstoned");
  assert.equal(await dbm.addMemoryObjectIfAbsentAndMarkSynced(memory(w.t.id), "memory:" + w.t.id), false);
  assert.equal((await dbm.importMissingRecordsIfAbsent({ conversations: [], memoryObjects: [memory(w.t.id)], sources: [] })).insertedMemoryObjects, 0);
  const vault = require(path.join(OUT, "lib/vault.js")) as typeof import("../vault");
  const final = w.v.snapshot();
  await assert.rejects(vault.writeMemoryObjectMarkdown(root, memory(w.t.id)), /deleted-record-write-refused/);
  await assert.rejects(vault.writeMemoryObjectMarkdown(root, memory("live-old-snapshot", [{ sourceId: "live-old-snapshot", targetId: w.t.id }])), /deleted-reference-write-refused/);
  await assert.rejects(vault.writeConversationMarkdown(root, { id: "live-conversation", memoryObjectIds: [w.t.id] } as never), /deleted-reference-write-refused/);
  await dbm.setVaultSyncState("memory:" + w.t.id, "late-success");
  assert.equal(await dbm.getVaultSyncState("memory:" + w.t.id), undefined);
  assert.deepEqual(w.v.snapshot(), final, "a delayed Capture snapshot cannot recreate the erased Vault record");
  await dbm.putVaultIdentityRecord({ id: "current", vaultId: null, activeVaultEpoch: null, registryGeneration: null, pairedAt: null } as never);
});

test("physical cascade discovery tombstones Vault-only children and cleans canonical references before any Vault write", async () => {
  testSupport.installFakeLocks();
  const v = new testSupport.FakeVault(); const root = v.root(); root.isSameEntry = async () => true;
  await dbm.markVaultEpochCommitted(0); await dbm.markVaultWorldJournalMigrated();
  await dbm.putVaultIdentityRecord({ id: "current", vaultId: "cascade-vault", activeVaultEpoch: 0, registryGeneration: null, pairedAt: T } as never);
  await dbm.saveVaultHandle(root);
  const parent = "vault-only-parent", child = "vault-only-child", keeper = "child-link-holder";
  await dbm.putConversation({ id: parent, startedAt: T, updatedAt: T, createdAt: T, persona: "companion", status: "captured", turns: [], memoryObjectIds: [], metadata: meta });
  const b = { ...memory(keeper, [{ sourceId: keeper, targetId: child }]), conversationId: "different-conversation" };
  await dbm.putMemoryObject(b);
  await dbm.deleteConversationWithMemoriesByUser(parent);
  v.put(".tsumugi/vault-identity.json", JSON.stringify({ vaultId: "cascade-vault" }));
  v.put(".tsumugi/index.json", JSON.stringify({ [child]: "child.md", [keeper]: "keeper.md" }));
  v.put("child.md", md.memoryObjectToMarkdown({ ...memory(child), conversationId: parent }));
  v.put("keeper.md", md.memoryObjectToMarkdown(b));
  const seen = (await dbm.getTombstone("conversation", parent))!;
  const plan = await deletion.previewVaultDeletion(root, seen);
  const canonicalBefore = JSON.stringify(await dbm.getMemoryObject(keeper)); const vaultBefore = v.snapshot();
  await assert.rejects(dbm.beginPhysicalDeletion(seen, JSON.stringify(plan), [keeper]), /cascade-child-owner-changed/);
  assert.equal(JSON.stringify(await dbm.getMemoryObject(keeper)), canonicalBefore);
  assert.deepEqual(v.snapshot(), vaultBefore);
  v.writeShouldFail.add(".tsumugi/index.json");
  await assert.rejects(deletion.confirmVaultDeletion(root, plan));
  const childGuard = (await dbm.getTombstone("memory", child))!;
  assert.equal(childGuard.physicalDeletionParent, parent); assert.equal(await life.allowBack(childGuard), false);
  await assert.rejects(deletion.previewVaultDeletion(root, childGuard), /parent-deletion-required/);
  assert.deepEqual((await dbm.getMemoryObject(keeper))!.links, []);
  const vault = require(path.join(OUT, "lib/vault.js")) as typeof import("../vault");
  await assert.rejects(vault.writeMemoryObjectMarkdown(root, b), /deleted-reference-write-refused/);
  v.writeShouldFail.clear();
  await deletion.retryVaultDeletion(root, (await dbm.getTombstone("conversation", parent))!);
  assert.equal((await dbm.getTombstone("memory", child))!.physicalDeletion, "complete");
  assert.equal((await dbm.getTombstone("memory", child))!.physicalDeletionParent, undefined);
  await dbm.putVaultIdentityRecord({ id: "current", vaultId: null, activeVaultEpoch: null, registryGeneration: null, pairedAt: null } as never);
});

test("Vault presence: found by id wherever the file was moved to; a mention of the id in another record, or an index.json key alone, is NOT presence", async () => {
  const v = new testSupport.FakeVault();
  // a day file in the canonical place that holds OTHER Memories and merely mentions the id in a link
  v.put("Memories/2026-08-20.md", md.serializeMemoryDayFile([memory("other-1", [{ id: "l", sourceId: "other-1", targetId: "gone-mem", axis: "theme", reason: "r", contrast: false, strength: 0.5, createdBy: "ai-inference", createdAt: T }])]));
  v.put(".tsumugi/index.json", JSON.stringify({ "gone-conv": "Conversations/2026-08-20-xxxxxx.md" }));   // key left behind; the file itself is gone
  assert.equal(await life.checkTombstoneInVault(v.root(), tomb("memory", "gone-mem")), "absent");
  assert.equal(await life.checkTombstoneInVault(v.root(), tomb("conversation", "gone-conv")), "absent");
  // the Memory file was moved into a sub folder by the user
  v.put("Memories/archive/old/renamed.md", md.serializeMemoryDayFile([memory("gone-mem")]));
  assert.equal(await life.checkTombstoneInVault(v.root(), tomb("memory", "gone-mem")), "present");
  // a conversation file moved elsewhere under Conversations/
  v.put("Conversations/sub/folder/talk.md", "---\ntsumugi: true\nid: gone-conv\n---\nbody\n");
  assert.equal(await life.checkTombstoneInVault(v.root(), tomb("conversation", "gone-conv")), "present");
  // the canonical day file path is checked first and a member there counts
  const v2 = new testSupport.FakeVault();
  v2.put("Memories/2026-08-20.md", md.serializeMemoryDayFile([memory("gone-mem")]));
  assert.equal(await life.checkTombstoneInVault(v2.root(), tomb("memory", "gone-mem")), "present");
  // no Vault folders at all: nothing to find
  assert.equal(await life.checkTombstoneInVault(new testSupport.FakeVault().root(), tomb("memory", "gone-mem")), "absent");
});

test("purge rules: only a tombstone whose Vault copy was verified absent, that is old enough and not 'kept', is purgeable", () => {
  const old = "2026-01-01T00:00:00.000Z", now = "2026-10-23T00:00:00.000Z";
  assert.deepEqual(life.purgeDecision(tomb("memory", "a", { vault: "unverified", deletedAt: old }), now), { purgeable: false, reason: "vault-copy-may-exist" });
  assert.deepEqual(life.purgeDecision(tomb("memory", "a", { vault: "kept", deletedAt: old }), now), { purgeable: false, reason: "kept-by-user" });
  assert.deepEqual(life.purgeDecision(tomb("memory", "a", { vault: "absent", deletedAt: "2026-10-10T00:00:00.000Z" }), now), { purgeable: false, reason: "too-recent" });
  assert.deepEqual(life.purgeDecision(tomb("memory", "a", { vault: "absent", deletedAt: "garbage" }), now), { purgeable: false, reason: "too-recent" }, "an unreadable date never purges");
  assert.deepEqual(life.purgeDecision(tomb("memory", "a", { vault: "absent", deletedAt: old }), now), { purgeable: true, reason: "ok" });
});

test("purge is conditional: a tombstone another tab changed after the decision (the Vault copy reappeared) is NOT cleared; eligible ones are; the Vault verdict is remembered", async () => {
  await dbm.putMemoryObject(memory("pg-a")); await dbm.putMemoryObject(memory("pg-b"));
  await dbm.deleteMemoryByUser("pg-a", "2026-01-01T00:00:00.000Z");
  await dbm.deleteMemoryByUser("pg-b", "2026-01-01T00:00:00.000Z");
  const v = new testSupport.FakeVault();        // empty Vault: both copies are absent
  assert.equal(await life.verifyTombstone(v.root(), "memory", "pg-a", "2026-02-01T00:00:00.000Z"), "absent");
  assert.equal(await life.verifyTombstone(v.root(), "memory", "pg-b", "2026-02-01T00:00:00.000Z"), "absent");
  const staleView = (await dbm.getTombstone("memory", "pg-a"))!;                   // the decision is made on this view ...
  await dbm.setTombstoneVaultState("memory", "pg-a", "unverified", "2026-10-22T00:00:00.000Z");   // ... then another tab finds the Vault copy again
  assert.equal(await dbm.clearTombstoneIfUnchanged(staleView), false);
  assert.ok(await dbm.getTombstone("memory", "pg-a"), "the changed tombstone survived");
  const purged = await life.purgeEligibleTombstones(v.root(), "2026-10-23T00:00:00.000Z");
  assert.deepEqual(purged, [{ kind: "memory", id: "pg-b" }]);
  assert.equal(await dbm.getTombstone("memory", "pg-b"), undefined);
  assert.ok(await dbm.getTombstone("memory", "pg-a"));
  // a copy that reappears after "absent" puts the guard back to unverified
  const v2 = new testSupport.FakeVault();
  v2.put("Memories/2026-08-20.md", md.serializeMemoryDayFile([memory("pg-a")]));
  await dbm.setTombstoneVaultState("memory", "pg-a", "absent", "2026-10-22T00:00:00.000Z");
  assert.equal(await life.verifyTombstone(v2.root(), "memory", "pg-a"), "present");
  assert.equal((await dbm.getTombstone("memory", "pg-a"))!.vault, "unverified");
});

test("purge re-reads the Vault right before clearing: a copy that came back after the stored 'absent' verdict keeps the tombstone; without a readable Vault nothing is purged; a concurrent 'keep' is not overwritten by a stale verification", async () => {
  await dbm.putMemoryObject(memory("pr-a")); await dbm.putMemoryObject(memory("pr-b"));
  await dbm.deleteMemoryByUser("pr-a", "2026-01-01T00:00:00.000Z");
  await dbm.deleteMemoryByUser("pr-b", "2026-01-01T00:00:00.000Z");
  const empty = new testSupport.FakeVault();
  await life.verifyTombstone(empty.root(), "memory", "pr-a", "2026-01-02T00:00:00.000Z");
  await life.verifyTombstone(empty.root(), "memory", "pr-b", "2026-01-02T00:00:00.000Z");
  assert.deepEqual(await life.purgeEligibleTombstones(null, "2026-10-23T00:00:00.000Z"), [], "no Vault, no purge");
  // day 20: another device restored the file of pr-a into the Vault; the stored verdict is still 'absent'
  const back = new testSupport.FakeVault();
  back.put("Memories/2026-08-20.md", md.serializeMemoryDayFile([memory("pr-a")]));
  const purged = await life.purgeEligibleTombstones(back.root(), "2026-10-23T00:00:00.000Z");
  assert.deepEqual(purged, [{ kind: "memory", id: "pr-b" }]);
  assert.equal((await dbm.getTombstone("memory", "pr-a"))!.vault, "unverified", "the guard stays and is marked unverified again");
  // concurrent decisions: a stale verification never overwrites the user's newer choice
  await dbm.setTombstoneVaultState("memory", "pr-a", "absent", "2026-10-01T00:00:00.000Z");
  const scanned = (await dbm.getTombstone("memory", "pr-a"))!;
  assert.equal(await life.keepVaultCopy((await dbm.getTombstone("memory", "pr-a"))!, "2026-10-22T00:00:00.000Z"), true);   // another tab: "keep the Vault copy"
  assert.equal(await dbm.setTombstoneVaultStateIfUnchanged(scanned, "unverified", "2026-10-22T01:00:00.000Z"), false);
  assert.equal((await dbm.getTombstone("memory", "pr-a"))!.vault, "kept");
});

test("an in-flight Capture can not undo a deletion: the deleted conversation is not recreated and no Memory of it is saved", async () => {
  await dbm.putConversation({ id: "cap-conv", persona: "companion", status: "captured", startedAt: T, createdAt: T, updatedAt: T, turns: [], memoryObjectIds: [], metadata: meta } as any);
  await dbm.deleteConversationByUser("cap-conv", "2026-10-22T00:00:00.000Z");          // the user deletes it from another tab ...
  const conv = { id: "cap-conv", persona: "companion", status: "captured", startedAt: T, createdAt: T, updatedAt: T, turns: [], memoryObjectIds: [], metadata: meta } as any;
  await assert.rejects(() => dbm.putConversation(conv), (e: Error) => e.name === "TombstonedRecordError");   // ... then the finishing Capture tries to write
  const m = { ...memory("cap-mem"), conversationId: "cap-conv" };
  await assert.rejects(() => dbm.putCapturedMemoryWithOutbox(m, "cap-conv"), (e: Error) => e.name === "TombstonedRecordError");
  assert.equal(await dbm.getConversation("cap-conv"), undefined);
  assert.equal(await dbm.getMemoryObject("cap-mem"), undefined);
  assert.equal(await dbm.getVaultOutboxEntry("memory:cap-mem"), undefined, "no Outbox task either");
  // a tombstoned Memory id is refused too
  await dbm.putMemoryObject({ ...memory("cap-old"), conversationId: "cap-live" });
  await dbm.deleteMemoryByUser("cap-old", "2026-10-22T00:00:00.000Z");
  await assert.rejects(() => dbm.putCapturedMemoryWithOutbox({ ...memory("cap-old"), conversationId: "cap-live" }, "cap-live"), (e: Error) => e.name === "TombstonedRecordError");
});

test("Vault presence uses the record's FRONTMATTER only: an 'id:' line pasted into a body or another record's text is not presence", async () => {
  const v = new testSupport.FakeVault();
  v.put("Conversations/note.md", "---\ntsumugi: true\nid: other-conv\n---\nmy notes\nid: gone-conv\nmore text\n");
  v.put("Memories/2026-08-20.md", md.serializeMemoryDayFile([{ ...memory("other-mem"), content: "pasted yaml:\nid: gone-mem\n" }]));
  assert.equal(await life.checkTombstoneInVault(v.root(), tomb("conversation", "gone-conv")), "absent");
  assert.equal(await life.checkTombstoneInVault(v.root(), tomb("memory", "gone-mem")), "absent");
  v.put("Conversations/real.md", "---\ntsumugi: true\nid: gone-conv\n---\nbody\n");
  assert.equal(await life.checkTombstoneInVault(v.root(), tomb("conversation", "gone-conv")), "present");
});

test("'allow back' and 'keep the Vault copy' act only on the tombstone the user saw: a newer deletion of the same id is never erased by a stale click", async () => {
  await dbm.putMemoryObject(memory("ab-1"));
  await dbm.deleteMemoryByUser("ab-1", "2026-10-01T00:00:00.000Z");
  const seenByTabA = (await dbm.getTombstone("memory", "ab-1"))!;
  // tab B: allow back, the record is restored, and the user deletes it again
  assert.equal(await life.allowBack(seenByTabA), true);
  await dbm.putMemoryObject(memory("ab-1"));
  await dbm.deleteMemoryByUser("ab-1", "2026-10-22T00:00:00.000Z");
  // tab A: the stale click
  assert.equal(await life.allowBack(seenByTabA), false);
  assert.equal(await life.keepVaultCopy(seenByTabA), false);
  assert.equal((await dbm.getTombstone("memory", "ab-1"))!.deletedAt, "2026-10-22T00:00:00.000Z", "the newer deletion intent survived");
});

test("the in-transaction gate decision equals the app-wide gate (isRecoveryBlockingNormalWrites) for journals of every kind", async () => {
  const journalMod = require(path.join(OUT, "lib/vaultRecoveryJournal.js")) as typeof import("../vaultRecoveryJournal");
  assert.equal(dbm.GATE_JOURNAL_VERSION, journalMod.RECOVERY_JOURNAL_VERSION, "the copied constant must follow the real one");
  const j = (over: Record<string, unknown>, epoch = 0) => JSON.stringify({ version: journalMod.RECOVERY_JOURNAL_VERSION, operationId: "op", status: "in-progress", createdAt: T, updatedAt: T, world: { activeVaultEpoch: epoch, committedVaultEpoch: null, registryGenerationEpoch: 0, journalVersion: "current", backend: null }, baselineAtStart: { status: "x", value: null }, managedBefore: {}, ops: [], held: [], result: null, unresolvedMetadata: false, ...over });
  const cases: [string, string][] = [
    ["in-progress, current world", j({})], ["in-progress, other world", j({}, 9)], ["completed", j({ status: "completed" })], ["abandoned", j({ status: "abandoned" })],
    ["not json", "{ nope"], ["wrong version", j({ version: 99 })], ["missing world", JSON.stringify({ version: 1, operationId: "op", status: "in-progress" })],
  ];
  for (const [label, text] of cases) {
    await dbm.writeRecoveryJournalRaw(text);
    const canonical = await journalMod.isRecoveryBlockingNormalWrites();
    let blockedHere = false;
    try { await dbm.retryOutboxEntry("memory:probe-none"); } catch (e) { blockedHere = (e as Error).name === "RecoveryPendingError"; }
    assert.equal(blockedHere, canonical, label);
  }
  await dbm.writeRecoveryJournalRaw(j({ status: "completed" }));
});

test("a cascade conversation tombstone keeps guarding while a Memory made from that conversation is still in the Vault; a plain one does not care", async () => {
  const v = new testSupport.FakeVault();
  v.put("Memories/2026-08-20.md", md.serializeMemoryDayFile([{ ...memory("child-mem"), conversationId: "gone-conv" }]));
  assert.equal(await life.checkTombstoneInVault(v.root(), tomb("conversation", "gone-conv", { cascade: true })), "present", "the child Memory's file is still there");
  assert.equal(await life.checkTombstoneInVault(v.root(), tomb("conversation", "gone-conv")), "absent", "without the cascade intent only the conversation file counts");
  const v2 = new testSupport.FakeVault();
  v2.put("Memories/2026-08-20.md", md.serializeMemoryDayFile([{ ...memory("child-mem"), conversationId: "another-conv" }]));
  assert.equal(await life.checkTombstoneInVault(v2.root(), tomb("conversation", "gone-conv", { cascade: true })), "absent", "a Memory of another conversation is not a reason");
  // "keep both" needs a Vault copy of the record itself
  assert.equal(await life.findRecordInVault(v.root(), "child-mem"), "present");
  assert.equal(await life.findRecordInVault(v.root(), "nobody"), "absent");
});

test("the Vault copy check for 'keep both' also looks in Sources/", async () => {
  const v = new testSupport.FakeVault();
  v.put("Sources/2026-08-20-note.md", "---\ntsumugi: true\nid: src-1\n---\nbody\n");
  assert.equal(await life.findRecordInVault(v.root(), "src-1"), "present");
  assert.equal(await life.findRecordInVault(v.root(), "src-2"), "absent");
});

test("the presence scan covers the whole visible Vault (record folders nested anywhere, like the restore scan), but not hidden folders", async () => {
  const v = new testSupport.FakeVault();
  v.put("archive/Memories/2026-01-01.md", md.serializeMemoryDayFile([memory("nested-mem")]));
  assert.equal(await life.checkTombstoneInVault(v.root(), tomb("memory", "nested-mem")), "present");
  assert.equal(await life.checkTombstoneInVault(v.root(), tomb("memory", "other")), "absent");
  const hidden = new testSupport.FakeVault();
  hidden.put(".tsumugi/recovery/x.md", md.serializeMemoryDayFile([memory("hidden-mem")]));
  assert.equal(await life.checkTombstoneInVault(hidden.root(), tomb("memory", "hidden-mem")), "absent");
});

test("verifying an empty Vault never replaces the user's 'keep the Vault copy' decision", async () => {
  await dbm.putMemoryObject(memory("kept-mem"));
  await dbm.deleteMemoryByUser("kept-mem", "2026-01-01T00:00:00.000Z");
  const seen = (await dbm.getTombstone("memory", "kept-mem"))!;
  assert.equal(await life.keepVaultCopy(seen, "2026-01-02T00:00:00.000Z"), true);
  assert.equal(await life.verifyTombstone(new testSupport.FakeVault().root(), "memory", "kept-mem", "2026-06-01T00:00:00.000Z"), "absent");
  assert.equal((await dbm.getTombstone("memory", "kept-mem"))!.vault, "kept");
  assert.deepEqual(await life.purgeEligibleTombstones(new testSupport.FakeVault().root(), "2027-01-01T00:00:00.000Z"), [], "kept is never purged");
});

test("a tombstone is bound to the Vault the record was deleted from: another Vault's emptiness neither verifies nor purges it", async () => {
  await dbm.putVaultIdentityRecord({ id: "current", vaultId: "vault-A", activeVaultEpoch: 0, registryGeneration: null, pairedAt: T } as never);
  await dbm.putMemoryObject(memory("bound-mem"));
  await dbm.deleteMemoryByUser("bound-mem", "2026-01-01T00:00:00.000Z");
  const t = (await dbm.getTombstone("memory", "bound-mem"))!;
  assert.equal(t.vaultId, "vault-A");
  const withId = (id: string) => { const v = new testSupport.FakeVault(); v.put(".tsumugi/vault-identity.json", JSON.stringify({ vaultId: id })); return v; };
  const other = withId("vault-B");
  assert.equal(await life.verifyTombstone(other.root(), "memory", "bound-mem", "2026-06-01T00:00:00.000Z"), "unknown");
  assert.equal((await dbm.getTombstone("memory", "bound-mem"))!.vault, "unverified", "not marked absent");
  assert.deepEqual(await life.purgeEligibleTombstones(other.root(), "2027-01-01T00:00:00.000Z"), [], "an empty OTHER Vault does not allow forgetting");
  assert.equal(await life.verifyTombstone(new testSupport.FakeVault().root(), "memory", "bound-mem", "2026-06-01T00:00:00.000Z"), "unknown", "a Vault without identity can not be matched either");
  const same = withId("vault-A");                      // the original Vault, copy gone
  assert.equal(await life.verifyTombstone(same.root(), "memory", "bound-mem", "2026-06-01T00:00:00.000Z"), "absent");
  assert.deepEqual((await life.purgeEligibleTombstones(same.root(), "2027-01-01T00:00:00.000Z")).map((x) => x.id), ["bound-mem"]);
});

test("the presence scan reads frontmatter as generously as the restore parser: spaced / indented keys still count", async () => {
  const v = new testSupport.FakeVault();
  v.put("moved/a.md", "---\ntsumugi: true\n  id : spaced-1\n---\nbody\n");
  assert.equal(await life.checkTombstoneInVault(v.root(), tomb("conversation", "spaced-1")), "present");
  const v2 = new testSupport.FakeVault();
  v2.put("moved/b.md", "---\ntsumugi: true\nid: 'quoted-1'\n---\nbody\n");
  assert.equal(await life.checkTombstoneInVault(v2.root(), tomb("conversation", "quoted-1")), "present");
});

test("a child Memory can not be allowed back while the cascade tombstone of its Conversation is in place: refused, nothing changes, the Conversation guard lifts first", async () => {
  await dbm.putConversation({ id: "cg-conv", persona: "companion", status: "captured", startedAt: T, createdAt: T, updatedAt: T, turns: [], memoryObjectIds: ["cg-child"], metadata: meta } as never);
  await dbm.putMemoryObject({ ...memory("cg-child"), conversationId: "cg-conv" });
  await dbm.deleteConversationWithMemoriesByUser("cg-conv", "2026-01-01T00:00:00.000Z");
  const child = (await dbm.getTombstone("memory", "cg-child"))!;
  const before = JSON.stringify(await dbm.listTombstones());
  assert.equal(await life.allowBack(child), "parent-guard");
  assert.equal(JSON.stringify(await dbm.listTombstones()), before, "no tombstone was removed");
  assert.equal(await dbm.restoreMemoryObjectIfNotNewer({ ...memory("cg-child"), conversationId: "cg-conv" }), "tombstoned", "and the Memory is still not restorable");
  // lifting the Conversation's guard first makes the child's own allow-back possible
  assert.equal(await life.allowBack((await dbm.getTombstone("conversation", "cg-conv"))!), true);
  assert.equal(await life.allowBack((await dbm.getTombstone("memory", "cg-child"))!), true);
  // a Memory deleted on its own (no cascade) is unaffected
  await dbm.putMemoryObject({ ...memory("solo-mem"), conversationId: "solo-conv" });
  await dbm.deleteMemoryByUser("solo-mem", "2026-01-01T00:00:00.000Z");
  assert.equal(await life.allowBack((await dbm.getTombstone("memory", "solo-mem"))!), true);
});

// ---- Resuming a physical deletion after the same Vault was reconnected (the world epoch moved on) -------------------------------------------------------
async function pairedWorld(id: string) {
  testSupport.installFakeLocks();
  const w = deletionWorld(id); const root = w.v.root(); root.isSameEntry = async () => true;
  const epoch = await dbm.getActiveVaultEpoch();
  await dbm.markVaultEpochCommitted(epoch); await dbm.markVaultWorldJournalMigrated();
  await dbm.putVaultIdentityRecord({ id: "current", vaultId: "delete-vault", activeVaultEpoch: epoch, registryGeneration: null, pairedAt: T } as never);
  await dbm.saveVaultHandle(root);
  await dbm.putMemoryObject(memory(w.t.id)); await dbm.deleteMemoryByUser(w.t.id, w.t.deletedAt);
  return { w, root };
}
/** the app connects (the same or another) Vault: the world epoch advances and the identity record follows */
async function connect(vaultId: string, root: FileSystemDirectoryHandle) {
  const e = await dbm.getActiveVaultEpoch();
  await dbm.bumpActiveVaultEpoch(e); await dbm.markVaultEpochCommitted(e + 1);
  await dbm.putVaultIdentityRecord({ id: "current", vaultId, activeVaultEpoch: e + 1, registryGeneration: null, pairedAt: T } as never);
  await dbm.saveVaultHandle(root);
}
async function failHalfway(id: string) {
  const { w, root } = await pairedWorld(id);
  const plan = await deletion.previewVaultDeletion(root, (await dbm.getTombstone("memory", w.t.id))!);
  w.v.writeShouldFail.add(".tsumugi/index.json");
  await assert.rejects(deletion.confirmVaultDeletion(root, plan), /simulated write failure/);
  w.v.writeShouldFail.clear();
  return { w, root, pending: (await dbm.getTombstone("memory", w.t.id))! };
}

test("a deletion that failed halfway resumes after the SAME Vault was reconnected, but only after the changes are shown again and confirmed (nothing runs by itself)", async () => {
  const { w, root, pending } = await failHalfway("rebind-same");
  assert.equal(pending.physicalDeletion, "pending");
  await connect("delete-vault", root);                                        // reconnecting the same folder advances the epoch
  const stuck = w.v.snapshot(); const evidence = await dbm.readPhysicalDeletionJournal("memory", w.t.id);
  await assert.rejects(deletion.retryVaultDeletion(root, pending), /journal-world-mismatch/);        // the one-click retry does NOT resume by itself
  assert.deepEqual(w.v.snapshot(), stuck, "no file changed"); assert.equal(await dbm.readPhysicalDeletionJournal("memory", w.t.id), evidence);
  assert.equal((await dbm.getTombstone("memory", w.t.id))!.physicalDeletion, "pending", "the guard is kept");
  const plan = await deletion.previewVaultDeletion(root, pending);              // the review step is allowed
  assert.equal(plan.epoch, await dbm.getActiveVaultEpoch(), "rebuilt under the current epoch");
  assert.deepEqual(w.v.snapshot(), stuck, "the preview is read only");
  await deletion.confirmVaultDeletion(root, plan);                              // explicit confirmation completes it
  const done = (await dbm.getTombstone("memory", w.t.id))!;
  assert.equal(done.physicalDeletion, "complete"); assert.equal(await dbm.readPhysicalDeletionJournal("memory", w.t.id), undefined);
  assert.equal(w.v.snapshot()["moved/deep/renamed.MD"], w.kept, "the other record in the shared file survives");
  assert.equal(w.v.snapshot()["another/copy.md"], undefined);
  assert.equal(await dbm.restoreMemoryObjectIfNotNewer(memory(w.t.id)), "tombstoned");
});

test("switching to ANOTHER Vault refuses everything and changes nothing; coming back to the original Vault resumes it", async () => {
  const { w, root, pending } = await failHalfway("rebind-other");
  const other = new testSupport.FakeVault(); other.put(".tsumugi/vault-identity.json", JSON.stringify({ vaultId: "another-vault" }));
  other.put("another-note.md", "---\ntsumugi: true\nid: unrelated\n---\n"); const otherRoot = other.root(); otherRoot.isSameEntry = async () => true;
  await connect("another-vault", otherRoot);
  const before = w.v.snapshot(), otherBefore = other.snapshot(); const evidence = await dbm.readPhysicalDeletionJournal("memory", w.t.id);
  await assert.rejects(deletion.previewVaultDeletion(otherRoot, pending)); await assert.rejects(deletion.retryVaultDeletion(otherRoot, pending));
  await assert.rejects(deletion.previewVaultDeletionRepair(otherRoot, pending));
  await assert.rejects(deletion.previewVaultDeletion(root, pending), "the original folder is not the connected Vault now");
  assert.deepEqual(w.v.snapshot(), before); assert.deepEqual(other.snapshot(), otherBefore);
  const t = (await dbm.getTombstone("memory", w.t.id))!;
  assert.equal(t.physicalDeletion, "pending"); assert.equal(await dbm.readPhysicalDeletionJournal("memory", w.t.id), evidence);
  assert.equal(await life.allowBack(t), false, "the guard can not be lifted while the deletion is pending");
  assert.equal(await dbm.restoreMemoryObjectIfNotNewer(memory(w.t.id)), "tombstoned");
  await connect("delete-vault", root);                                          // back to the original Vault (a newer epoch again)
  await deletion.confirmVaultDeletion(root, await deletion.previewVaultDeletion(root, (await dbm.getTombstone("memory", w.t.id))!));
  assert.equal((await dbm.getTombstone("memory", w.t.id))!.physicalDeletion, "complete");
});

test("after a reconnect, an externally changed file is refused (the content must still be exactly the saved before / after state) and nothing is written", async () => {
  const { w, root, pending } = await failHalfway("rebind-edited");
  await connect("delete-vault", root);
  w.v.put("moved/deep/renamed.MD", "someone edited this file by hand after the interruption");
  const before = w.v.snapshot(); const evidence = await dbm.readPhysicalDeletionJournal("memory", w.t.id);
  await assert.rejects(deletion.previewVaultDeletion(root, pending), /content-review-required/);
  await assert.rejects(deletion.retryVaultDeletion(root, pending));
  assert.deepEqual(w.v.snapshot(), before); assert.equal(await dbm.readPhysicalDeletionJournal("memory", w.t.id), evidence, "the retained evidence is kept");
  assert.equal((await dbm.getTombstone("memory", w.t.id))!.physicalDeletion, "pending");
});

test("a torn write still needs the explicit content review (repair) after a reconnect; the ordinary resume never accepts it", async () => {
  const { w, root, pending } = await failHalfway("rebind-torn");
  w.v.put("moved/deep/renamed.MD", "torn Worker write after process termination");
  await connect("delete-vault", root);
  const torn = w.v.snapshot();
  await assert.rejects(deletion.previewVaultDeletion(root, pending), /content-review-required/);
  await assert.rejects(deletion.retryVaultDeletion(root, pending));
  assert.deepEqual(w.v.snapshot(), torn);
  const repair = await deletion.previewVaultDeletionRepair(root, pending);     // the existing review-and-repair flow works under the new epoch
  assert.equal(repair.epoch, await dbm.getActiveVaultEpoch());
  assert.equal(repair.edits.find((e) => e.path === "moved/deep/renamed.MD")!.before, "torn Worker write after process termination");
  assert.deepEqual(w.v.snapshot(), torn, "the repair preview is read only");
  await deletion.confirmVaultDeletion(root, repair);
  assert.equal((await dbm.getTombstone("memory", w.t.id))!.physicalDeletion, "complete");
  assert.equal(w.v.snapshot()["moved/deep/renamed.MD"], w.kept);
});

// ---- The single user-facing deletion flow (deleteFlow.ts): prepare -> confirm once -> device + Vault; failure keeps the guard; continue re-verifies -----------
const conv = (id: string, memoryObjectIds: string[]): any => ({ id, persona: "companion", status: "captured", startedAt: T, createdAt: T, updatedAt: T, turns: [{ role: "user", content: "こんにちは", timestamp: T }], memoryObjectIds, metadata: meta });
async function flowWorld(tag: string, vaultId = "flow-vault") {
  testSupport.installFakeLocks();
  const v = new testSupport.FakeVault(); const root = v.root(); root.isSameEntry = async () => true;
  const epoch = await dbm.getActiveVaultEpoch();
  await dbm.markVaultEpochCommitted(epoch); await dbm.markVaultWorldJournalMigrated();
  await dbm.putVaultIdentityRecord({ id: "current", vaultId, activeVaultEpoch: epoch, registryGeneration: null, pairedAt: T } as never);
  await dbm.saveVaultHandle(root);
  const c = `${tag}-conv`, m1 = `${tag}-m1`, m2 = `${tag}-m2`, other = `${tag}-other-conv`;
  const mem1 = { ...memory(m1), conversationId: c }, mem2 = { ...memory(m2), conversationId: other };
  await dbm.putConversation(conv(c, [m1])); await dbm.putConversation(conv(other, [m2]));
  await dbm.putMemoryObject(mem1); await dbm.putMemoryObject(mem2);
  v.put(".tsumugi/vault-identity.json", JSON.stringify({ vaultId }));
  v.put(".tsumugi/index.json", JSON.stringify({ [c]: "Conversations/c.md", [other]: "Conversations/o.md", [m1]: "Memories/day.md", [m2]: "Memories/day.md" }));
  v.put(".tsumugi/registry-meta.json", JSON.stringify({ schemaVersion: 1, registryGeneration: "g", dirtyOwnerInstanceId: null }));
  v.put("Conversations/c.md", md.conversationToMarkdown(conv(c, [m1]))); v.put("Conversations/o.md", md.conversationToMarkdown(conv(other, [m2])));
  v.put("Memories/day.md", md.serializeMemoryDayFile([mem1, mem2]));
  v.put("private-note.md", "my own note, mentions " + m1);
  const access = { kind: "ready" as const, root };
  return { v, root, access, c, m1, m2, other };
}
const hasId = (text: string | undefined, id: string) => !!text && new RegExp(`^id: ${id}$`, "m").test(text);

test("delete flow: deleting a memory removes it from this device AND the Vault; the neighbour memory, other conversation and private note are untouched", async () => {
  const w = await flowWorld("fl1");
  const review = await flow.prepareDelete({ kind: "memory", id: w.m1 }, w.access);
  assert.equal(review.blocker, null); assert.ok(review.plan); assert.ok(review.files.includes("Memories/day.md"));
  const before = w.v.snapshot();
  assert.deepEqual(w.v.snapshot(), before, "preparing writes nothing");
  assert.ok(await dbm.getMemoryObject(w.m1), "and deletes nothing yet");
  const out = await flow.executeDelete(review, w.access);
  assert.deepEqual(out, { status: "done", vault: "deleted" });
  assert.equal(await dbm.getMemoryObject(w.m1), undefined);
  const day = w.v.snapshot()["Memories/day.md"]; assert.ok(!hasId(day, w.m1)); assert.ok(hasId(day, w.m2), "the neighbour in the same Markdown file survives");
  assert.ok(await dbm.getMemoryObject(w.m2)); assert.equal(w.v.snapshot()["private-note.md"], before["private-note.md"]); assert.ok(w.v.snapshot()["Conversations/o.md"]);
  assert.equal((await dbm.getTombstone("memory", w.m1))!.physicalDeletion, "complete");
  assert.equal(await dbm.restoreMemoryObjectIfNotNewer({ ...memory(w.m1), conversationId: w.c }), "tombstoned", "it can not come back");
  assert.deepEqual((await flow.listIncompleteDeletions()).filter((t) => t.id === w.m1), [], "a finished deletion is not listed");
});

test("delete flow: deleting only a conversation keeps its memories (device and Vault); with the option the memories go too", async () => {
  const a = await flowWorld("fl2");
  const r1 = await flow.prepareDelete({ kind: "conversation", id: a.c, withMemories: false }, a.access);
  assert.equal(r1.childMemories, 1); assert.deepEqual(await flow.executeDelete(r1, a.access), { status: "done", vault: "deleted" });
  assert.equal(await dbm.getConversation(a.c), undefined); assert.ok(await dbm.getMemoryObject(a.m1), "the memory stays on the device");
  assert.equal(a.v.snapshot()["Conversations/c.md"], undefined); assert.ok(hasId(a.v.snapshot()["Memories/day.md"], a.m1), "and in the Vault");
  const b = await flowWorld("fl3");
  const r2 = await flow.prepareDelete({ kind: "conversation", id: b.c, withMemories: true }, b.access);
  assert.deepEqual(await flow.executeDelete(r2, b.access), { status: "done", vault: "deleted" });
  assert.equal(await dbm.getConversation(b.c), undefined); assert.equal(await dbm.getMemoryObject(b.m1), undefined);
  const day = b.v.snapshot()["Memories/day.md"]; assert.ok(!hasId(day, b.m1)); assert.ok(hasId(day, b.m2));
  assert.ok(await dbm.getConversation(b.other) && await dbm.getMemoryObject(b.m2), "unrelated records are untouched");
});

test("delete flow: a failure halfway keeps the guard (nothing comes back), is listed as 'continue deleting', and continues only after the user sees the plan again", async () => {
  const w = await flowWorld("fl4");
  const review = await flow.prepareDelete({ kind: "memory", id: w.m1 }, w.access);
  w.v.writeShouldFail.add(".tsumugi/index.json");
  const out = await flow.executeDelete(review, w.access);
  assert.equal(out.status, "incomplete"); assert.ok(!/vault-deletion:|simulated/.test((out as { message: string }).message), "no raw code on the screen");
  w.v.writeShouldFail.clear();
  const t = (await dbm.getTombstone("memory", w.m1))!;
  assert.equal(t.physicalDeletion, "pending");
  assert.equal(await dbm.restoreMemoryObjectIfNotNewer({ ...memory(w.m1), conversationId: w.c }), "tombstoned");
  assert.equal(await dbm.addMemoryObjectIfAbsentAndMarkSynced({ ...memory(w.m1), conversationId: w.c }, "memory:" + w.m1), false);
  assert.deepEqual((await flow.listIncompleteDeletions()).map((x) => x.id).filter((id) => id.startsWith("fl4-")), [w.m1]);
  const stuck = w.v.snapshot();
  const cont = await flow.continueDelete(t, w.access);                      // re-verifies and shows what would change
  assert.deepEqual(w.v.snapshot(), stuck, "continuing starts with a read-only review");
  assert.deepEqual(await flow.finishContinuedDelete(w.access, cont), { status: "done", vault: "deleted" });
  assert.equal((await dbm.getTombstone("memory", w.m1))!.physicalDeletion, "complete");
  assert.ok(!hasId(w.v.snapshot()["Memories/day.md"], w.m1)); assert.ok(hasId(w.v.snapshot()["Memories/day.md"], w.m2));
});

test("delete flow: after reconnecting the same Vault, 'continue' works only through the review (the epoch changed)", async () => {
  const w = await flowWorld("fl5");
  const review = await flow.prepareDelete({ kind: "memory", id: w.m1 }, w.access);
  w.v.writeShouldFail.add(".tsumugi/index.json"); await flow.executeDelete(review, w.access); w.v.writeShouldFail.clear();
  await connect("flow-vault", w.root);
  const t = (await dbm.getTombstone("memory", w.m1))!;
  await assert.rejects(deletion.retryVaultDeletion(w.root, t), /journal-world-mismatch/);
  assert.match(flow.explainDeletionError(new Error("vault-deletion:journal-world-mismatch")), /削除を続ける/);
  const cont = await flow.continueDelete(t, w.access);
  assert.deepEqual(await flow.finishContinuedDelete(w.access, cont), { status: "done", vault: "deleted" });
});

test("delete flow: another Vault is never touched; the screen explains why and nothing is deleted", async () => {
  const w = await flowWorld("fl6");
  w.v.put(".tsumugi/vault-identity.json", JSON.stringify({ vaultId: "somebody-elses-vault" }));
  const review = await flow.prepareDelete({ kind: "memory", id: w.m1 }, w.access);
  assert.ok(review.blocker); assert.ok(!/vault-deletion:/.test(review.blocker!)); assert.equal(review.plan, null);
  const before = w.v.snapshot();
  assert.equal((await flow.executeDelete(review, w.access)).status, "refused");
  assert.deepEqual(w.v.snapshot(), before); assert.ok(await dbm.getMemoryObject(w.m1), "nothing was deleted on the device either");
  assert.equal(await dbm.getTombstone("memory", w.m1), undefined);
  // an unpaired Vault (no identity record) is refused as well
  const u = await flowWorld("fl7");
  await dbm.putVaultIdentityRecord({ id: "current", vaultId: null, activeVaultEpoch: null, registryGeneration: null, pairedAt: null } as never);
  const r = await flow.prepareDelete({ kind: "memory", id: u.m1 }, u.access);
  assert.ok(r.blocker && /紐づけ/.test(r.blocker)); assert.ok(await dbm.getMemoryObject(u.m1));
});

test("delete flow: a file edited after the confirmation is not deleted from the Vault; the guard stays and 'continue' shows the new plan", async () => {
  const w = await flowWorld("fl8");
  const review = await flow.prepareDelete({ kind: "memory", id: w.m1 }, w.access);
  w.v.put("Memories/day.md", w.v.snapshot()["Memories/day.md"] + "\n<!-- an outside edit made after the confirmation -->\n");
  const edited = w.v.snapshot();
  const out = await flow.executeDelete(review, w.access);
  assert.equal(out.status, "incomplete"); assert.deepEqual(w.v.snapshot(), edited, "the Vault was not written");
  assert.equal(await dbm.getMemoryObject(w.m1), undefined, "the record is already off this device");
  assert.equal(await dbm.restoreMemoryObjectIfNotNewer({ ...memory(w.m1), conversationId: w.c }), "tombstoned");
  assert.deepEqual((await flow.listIncompleteDeletions()).map((x) => x.id).filter((id) => id.startsWith("fl8-")), [w.m1]);
  const cont = await flow.continueDelete((await dbm.getTombstone("memory", w.m1))!, w.access);
  assert.deepEqual(await flow.finishContinuedDelete(w.access, cont), { status: "done", vault: "deleted" });
  assert.ok(w.v.snapshot()["Memories/day.md"].includes("an outside edit made after the confirmation"), "the outside edit survives");
});

test("delete flow: without a connected Vault only this device is changed and the screen says so", async () => {
  const w = await flowWorld("fl9");
  const review = await flow.prepareDelete({ kind: "memory", id: w.m1 }, { kind: "none" });
  assert.equal(review.plan, null); assert.equal(review.blocker, null);
  assert.deepEqual(await flow.executeDelete(review, { kind: "none" }), { status: "done", vault: "not-connected" });
  assert.equal(await dbm.getMemoryObject(w.m1), undefined);
});

test("delete flow: every engine error code is explained in Japanese without the raw code", () => {
  const codes = ["locks-unavailable", "permission-required", "recovery-pending", "incomplete-world", "unpaired-vault", "vault-handle-changed", "vault-identity-mismatch", "parent-deletion-required",
    "journal-world-mismatch", "journal-missing", "content-review-required:x.md", "content-changed:x.md", "preview-changed", "vault-world-changed", "verification-failed:x", "final-verification-failed:x",
    "copy-reappeared", "matching-record-not-owned", "scan-too-large", "scan-too-deep", "unsafe-path", "malformed-registry", "ambiguous-reference-field", "registry-path-collision", "missing-id"];
  for (const code of codes) {
    const text = flow.explainDeletionError(new Error("vault-deletion:" + code));
    assert.ok(/[ぁ-ん]/.test(text) && !/vault-deletion|[a-z]+-[a-z]+-/.test(text), `${code}: ${text}`);
  }
  assert.ok(/[ぁ-ん]/.test(flow.explainDeletionError(new Error("something unexpected"))));
});

test("delete flow: a Vault paired by the REAL startup adoption (not a hand-written identity record) can be deleted from; this was the 'unpaired-vault' failure", async () => {
  testSupport.installFakeLocks();
  await dbm.putVaultIdentityRecord({ id: "current", vaultId: null, activeVaultEpoch: null, registryGeneration: null, pairedAt: null, pendingCandidateVaultId: null, updatedAt: T } as never);
  const epoch = await dbm.getActiveVaultEpoch(); await dbm.markVaultEpochCommitted(epoch); await dbm.markVaultWorldJournalMigrated();
  const v = new testSupport.FakeVault(); const root = v.root(); root.isSameEntry = async () => true; await dbm.saveVaultHandle(root);
  const id = "adopt-mem"; const mem = { ...memory(id), conversationId: "adopt-conv" };
  await dbm.putConversation(conv("adopt-conv", [id])); await dbm.putMemoryObject(mem);
  v.put(".tsumugi/schema-version.json", JSON.stringify({ schemaVersion: "0.1" }));             // what connecting a Vault creates
  v.put(".tsumugi/index.json", "{}");
  const paired = await adoption.ensureVaultIdentityForCurrentWorld({ root, now: () => T, storageCapability: "origin-bound" });
  assert.equal(paired.kind, "newly-paired");
  v.put("Memories/2026-08-20.md", md.serializeMemoryDayFile([mem]));                            // the projection writes the record into the now-identified Vault
  const review = await flow.prepareDelete({ kind: "memory", id }, { kind: "ready", root });
  assert.equal(review.blocker, null, review.blocker ?? "");
  assert.deepEqual(await flow.executeDelete(review, { kind: "ready", root }), { status: "done", vault: "deleted" });
  assert.ok(!hasId(v.snapshot()["Memories/2026-08-20.md"] ?? "", id));
});

test("continuing an interrupted CASCADE deletion still corrects the History day counts of the already-erased children (the affected days are kept in the saved plan)", async () => {
  testSupport.installFakeLocks();
  const v = new testSupport.FakeVault(); const root = v.root(); root.isSameEntry = async () => true;
  const epoch = await dbm.getActiveVaultEpoch(); await dbm.markVaultEpochCommitted(epoch); await dbm.markVaultWorldJournalMigrated();
  await dbm.putVaultIdentityRecord({ id: "current", vaultId: "hist-vault", activeVaultEpoch: epoch, registryGeneration: null, pairedAt: T } as never);
  await dbm.saveVaultHandle(root);
  const c = "hist-conv", child = "hist-child", keeper = "hist-keeper";
  const childMem = { ...memory(child), conversationId: c }, keepMem = { ...memory(keeper), conversationId: "hist-other" };
  await dbm.putConversation(conv(c, [child])); await dbm.putMemoryObject(childMem); await dbm.putMemoryObject(keepMem);
  v.put(".tsumugi/vault-identity.json", JSON.stringify({ vaultId: "hist-vault" }));
  v.put(".tsumugi/index.json", JSON.stringify({ [c]: "Conversations/c.md", [child]: "Memories/day.md", [keeper]: "Memories/day.md" }));
  v.put("Conversations/c.md", md.conversationToMarkdown(conv(c, [child])));
  v.put("Memories/day.md", md.serializeMemoryDayFile([childMem, keepMem]));
  v.put(".tsumugi/history/2026-08.json", JSON.stringify({ version: 1, month: "2026-08", days: { "2026-08-20": { conversationIds: [c], reflectionIds: [], normalMemoryCount: 2, memoryCount: 2 } } }));
  v.put(".tsumugi/history-meta.json", JSON.stringify({ version: 1, months: { "2026-08": { conversations: 1, memories: 2 } }, totalConversations: 1, totalMemories: 2 }));
  await dbm.deleteConversationWithMemoriesByUser(c);
  const t = (await dbm.getTombstone("conversation", c))!;
  const plan = await deletion.previewVaultDeletion(root, t);
  const countOf = (p: typeof plan) => JSON.parse(p.edits.find((e) => e.path === ".tsumugi/history/2026-08.json")!.after!).days["2026-08-20"].normalMemoryCount;
  assert.equal(countOf(plan), 1, "the original plan corrects the day count");
  v.writeShouldFail.add(".tsumugi/history/2026-08.json");                                       // stop after the Markdown is gone, before the History is corrected
  await assert.rejects(deletion.confirmVaultDeletion(root, plan));
  v.writeShouldFail.clear();
  assert.ok(!hasId(v.snapshot()["Memories/day.md"], child), "the child's Markdown is already erased");
  const pending = (await dbm.getTombstone("conversation", c))!;
  const again = await deletion.previewVaultDeletion(root, pending);                              // what "continue deleting" shows
  assert.equal(countOf(again), 1, "the continuation still corrects the History count");
  await deletion.confirmVaultDeletion(root, again);
  assert.equal(JSON.parse(v.snapshot()[".tsumugi/history/2026-08.json"]).days["2026-08-20"].normalMemoryCount, 1);
  assert.equal(JSON.parse(v.snapshot()[".tsumugi/history-meta.json"]).totalMemories, 1);
  assert.equal((await dbm.getTombstone("conversation", c))!.physicalDeletion, "complete");
});

// ---- Conversation-centred deletion (calendar): ownership decides, never the text ------------------------------------------------------------------------------
const lk = (id: string, a: string, b: string): any => ({ id, sourceId: a, targetId: b, axis: "theme", reason: "r", contrast: false, strength: 0.5, createdBy: "ai-inference", createdAt: T });
async function topicWorld(tag: string) {
  const w = await flowWorld(tag);
  const c = w.c, other = w.other;
  const m3 = `${tag}-m3`, refl = `${tag}-refl`, otherRefl = `${tag}-orefl`;
  // conversation A owns m1, m3 and a Reflection; conversation B (another day) talks about the SAME topic and owns m2 (which links to m1) and its own Reflection
  const mem1 = { ...memory(w.m1), conversationId: c, summary: "ガンダムの話", keywords: ["ガンダム"] }, mem3 = { ...memory(m3), conversationId: c, summary: "ガンダムの続き", keywords: ["ガンダム"] };
  const mem2 = { ...memory(w.m2), conversationId: other, summary: "ガンダムの別の日の話", keywords: ["ガンダム"], links: [lk(`${tag}-lk`, w.m2, w.m1)] };
  const reflA = { ...memory(refl), conversationId: c, metadata: { ...meta, source: "system-generated" as const } }, reflB = { ...memory(otherRefl), conversationId: other, metadata: { ...meta, source: "system-generated" as const } };
  await dbm.putConversation(conv(c, [w.m1, m3])); await dbm.putConversation(conv(other, [w.m2]));
  for (const m of [mem1, mem3, mem2, reflA, reflB]) await dbm.putMemoryObject(m);
  w.v.put("Memories/day.md", md.serializeMemoryDayFile([mem1, mem3, mem2]));
  w.v.put("Memories/reflection-a.md", md.memoryObjectToMarkdown(reflA)); w.v.put("Memories/reflection-b.md", md.memoryObjectToMarkdown(reflB));
  w.v.put(".tsumugi/index.json", JSON.stringify({ [c]: "Conversations/c.md", [other]: "Conversations/o.md", [w.m1]: "Memories/day.md", [m3]: "Memories/day.md", [w.m2]: "Memories/day.md", [refl]: "Memories/reflection-a.md", [otherRefl]: "Memories/reflection-b.md" }));
  return { ...w, m3, refl, otherRefl };
}

test("calendar deletion: from ONE Memory the whole conversation goes (all its Memories and its Reflection, device and Vault); a different conversation on the same topic stays and only loses its link", async () => {
  const w = await topicWorld("cv1");
  const resolved = await flow.resolveConversationOfMemory(w.m3);                            // the user pressed delete on Memory m3
  assert.deepEqual(resolved, { ok: true, conversationId: w.c });
  const review = await flow.prepareConversationDelete(w.c, w.access);
  assert.equal(review.blocker, null); assert.equal(review.memoryCount, 2); assert.equal(review.reflectionCount, 1); assert.equal(review.preview.title, "こんにちは");
  const before = w.v.snapshot();
  assert.deepEqual(w.v.snapshot(), before, "preparing writes nothing");
  assert.ok(await dbm.getConversation(w.c));
  assert.deepEqual(await flow.executeDelete(review, w.access), { status: "done", vault: "deleted" });
  // gone from the device
  for (const id of [w.m1, w.m3, w.refl]) assert.equal(await dbm.getMemoryObject(id), undefined, id);
  assert.equal(await dbm.getConversation(w.c), undefined);
  // gone from the Vault (Markdown, day file members, reflection file)
  const snap = w.v.snapshot();
  assert.equal(snap["Conversations/c.md"], undefined); assert.equal(snap["Memories/reflection-a.md"], undefined);
  for (const id of [w.m1, w.m3, w.refl]) assert.ok(!hasId(snap["Memories/day.md"], id) && !Object.values(snap).some((t) => hasId(t, id)), `${id} is nowhere in the Vault`);
  // the other conversation (same topic) is untouched, except that its link to the deleted Memory is gone
  assert.ok(await dbm.getConversation(w.other)); assert.ok(await dbm.getMemoryObject(w.otherRefl));
  const m2 = (await dbm.getMemoryObject(w.m2))!; assert.equal(m2.summary, "ガンダムの別の日の話"); assert.deepEqual(m2.links, []);
  assert.ok(snap["Conversations/o.md"]); assert.ok(hasId(snap["Memories/day.md"], w.m2)); assert.ok(snap["Memories/reflection-b.md"]);
  assert.ok(!JSON.parse(snap[".tsumugi/index.json"])[w.m1] && JSON.parse(snap[".tsumugi/index.json"])[w.m2], "the index forgets the deleted records only");
  // nothing of it comes back
  for (const id of [w.m1, w.m3, w.refl]) assert.equal(await dbm.restoreMemoryObjectIfNotNewer({ ...memory(id), conversationId: w.c }), "tombstoned");
  assert.equal(await dbm.restoreConversationIfNotNewer(conv(w.c, [])), "tombstoned");
});

test("calendar deletion: a Memory whose origin can not be established is never deleted by guess", async () => {
  const w = await flowWorld("cv2");
  await dbm.putMemoryObject({ ...memory("cv2-orphan"), conversationId: undefined });
  await dbm.putMemoryObject({ ...memory("cv2-source"), conversationId: undefined, sourceId: "some-source" });
  await dbm.putMemoryObject({ ...memory("cv2-lost"), conversationId: "cv2-conversation-not-on-this-device" });
  for (const id of ["cv2-orphan", "cv2-source", "cv2-lost", "cv2-not-there"]) {
    const r = await flow.resolveConversationOfMemory(id);
    assert.equal(r.ok, false, id); assert.ok(/何も削除していません/.test((r as { message: string }).message), id);
    assert.ok(await dbm.getMemoryObject(id) || id === "cv2-not-there", "and nothing was deleted");
  }
  // a conversation listing a Memory that belongs to another conversation: that Memory is kept (and reported), not deleted
  await dbm.putConversation(conv(w.c, [w.m1, w.m2]));                                       // m2's lineage is the OTHER conversation
  const review = await flow.prepareConversationDelete(w.c, w.access);
  assert.equal(review.keptUnverified, 1);
  assert.deepEqual(await flow.executeDelete(review, w.access), { status: "done", vault: "deleted" });
  assert.ok(await dbm.getMemoryObject(w.m2), "the other conversation's Memory survives"); assert.equal(await dbm.getMemoryObject(w.m1), undefined);
  assert.ok(hasId(w.v.snapshot()["Memories/day.md"], w.m2));
});

test("calendar deletion: an interrupted deletion keeps the guard and finishes through 'continue'; the conversation is already gone from the lists", async () => {
  const w = await topicWorld("cv3");
  const review = await flow.prepareConversationDelete(w.c, w.access);
  w.v.writeShouldFail.add(".tsumugi/index.json");
  const out = await flow.executeDelete(review, w.access);
  assert.equal(out.status, "incomplete"); assert.ok(/削除を続ける/.test((out as { message: string }).message) || !/vault-deletion/.test((out as { message: string }).message));
  w.v.writeShouldFail.clear();
  assert.equal(await dbm.getConversation(w.c), undefined, "off the device already");
  assert.equal(await dbm.restoreMemoryObjectIfNotNewer({ ...memory(w.m1), conversationId: w.c }), "tombstoned");
  const pending = (await flow.listIncompleteDeletions()).find((t) => t.id === w.c)!;
  assert.ok(pending, "listed so the settings screen can tell the user that a deletion has to be completed");
  const cont = await flow.continueDelete(pending, w.access);
  assert.deepEqual(await flow.finishContinuedDelete(w.access, cont), { status: "done", vault: "deleted" });
  assert.ok(!Object.values(w.v.snapshot()).some((t) => hasId(t, w.m1) || hasId(t, w.refl)));
  assert.ok(await dbm.getMemoryObject(w.m2));
});

// ---------------------------------------------------------------------------
// Issue #69 fix round 4 (owner approval 2026-12-03): the common detached-write gate.
// Codex [P1] on PR #75 head e6a3f284: the physical deletion path never consulted the
// detached-write tails/fences, so a timed-out day-file write landing after a sibling
// member's deletion rewrote the day file from its pre-deletion snapshot and the
// deleted member resurrected. The gate refuses (never waits) while any tail is in
// flight; after the tail settles, the same operation proceeds and converges.
// ---------------------------------------------------------------------------

const r4Deferred = () => { let release!: () => void; const promise = new Promise<void>((res) => { release = res; }); return { promise, release }; };
const r4WaitFor = async (cond: () => boolean, label: string) => { const start = Date.now(); while (!cond()) { if (Date.now() - start > 5000) throw new Error("waitFor timeout: " + label); await new Promise((r) => setTimeout(r, 5)); } };
const r4Memory = (id: string, day: string, over: any = {}): any => ({ ...memory(id), date: `${day}T00:00:00.000Z`, createdAt: `${day}T00:00:00.000Z`, updatedAt: `${day}T00:00:00.000Z`, ...over });

async function r4World(vaultMod: typeof import("../vault"), day: string, ids: string[]) {
  const worldLock = require(path.join(OUT, "lib/vaultWorldLock.js")) as typeof import("../vaultWorldLock");
  testSupport.installFakeLocks();
  const v = new testSupport.FakeVault(); const root = v.root(); root.isSameEntry = async () => true;
  // The fake IndexedDB is shared by the whole file: adopt whatever the active epoch is
  // now (the pattern of vaultRecoveryApply.test.ts), and make tab/active/committed agree.
  const epoch = await dbm.getActiveVaultEpoch();
  await dbm.markVaultEpochCommitted(epoch); await dbm.markVaultWorldJournalMigrated();
  worldLock.setTabVaultEpoch(epoch);
  await dbm.putVaultIdentityRecord({ id: "current", vaultId: "delete-vault", activeVaultEpoch: epoch, registryGeneration: null, pairedAt: T } as never);
  await dbm.saveVaultHandle(root);
  v.put(".tsumugi/vault-identity.json", JSON.stringify({ vaultId: "delete-vault" }));
  v.put(".tsumugi/registry-meta.json", JSON.stringify({ schemaVersion: 1, updatedAt: "2026-01-01T00:00:00.000Z", lastFullResyncAt: "2026-01-01T00:00:00.000Z", baselineEstablishedAt: "2026-01-01T00:00:00.000Z", registryGeneration: "g-r4", dirtyOwnerInstanceId: null }));
  const members = ids.map((id) => r4Memory(id, day));
  for (const m of members) await dbm.putMemoryObject(m);
  for (const m of members) await vaultMod.writeMemoryObjectMarkdown(root, m);
  return { v, root, members };
}

test("Issue69 Round4 DeletionGate: a sibling deletion is refused while a timed-out day-file write is still landing, and the deleted member never resurrects", async () => {
  const vaultMod = require(path.join(OUT, "lib/vault.js")) as typeof import("../vault");
  const day = "2026-09-15", dayPath = `Memories/${day}.md`;
  const { v, root, members } = await r4World(vaultMod, day, ["r4-del-a", "r4-keep-b"]);
  const [a, b] = members;
  const b2 = r4Memory("r4-keep-b", day, { content: "更新された本文 keep-b", summary: "更新された本文 keep-b", updatedAt: "2026-09-15T10:00:00.000Z" });
  await dbm.putMemoryObject(b2); // canonical確定が先（F4版CAS）
  const gate = r4Deferred();
  v.gateNextClose(dayPath, gate.promise);
  vaultMod.__setVaultWriteTimeoutMsForTests(50);
  try {
    await assert.rejects(
      vaultMod.writeMemoryObjectMarkdown(root, b2),
      (error: unknown) => error instanceof vaultMod.VaultWriteTimeoutError
    );
    await r4WaitFor(() => vaultMod.hasDetachedVaultWriteInFlight(`memory-day:${day}`), "tail registered");
    assert.equal(vaultMod.hasAnyDetachedVaultWriteInFlight(), true);

    // The user deletes the sibling member A of the same day file.
    await dbm.deleteMemoryByUser(a.id, "2026-09-15T12:00:00.000Z");
    const seen = (await dbm.getTombstone("memory", a.id))!;
    // Post-fix: the deletion refuses while B's tail is in flight (pre-fix it proceeded
    // and B's late landing resurrected A — the Codex scenario).
    await assert.rejects(deletion.previewVaultDeletion(root, seen), /detached-write-in-flight/);
    assert.ok(v.snapshot()[dayPath].includes(a.id), "nothing was deleted while the tail is in flight");

    gate.release();
    await r4WaitFor(() => !vaultMod.hasDetachedVaultWriteInFlight(`memory-day:${day}`), "tail settled");
    const landed = md.parseMemoryDayFile(v.snapshot()[dayPath]);
    assert.deepEqual(landed.map((m: any) => m.id), [a.id, b.id], "the tail landed with both members");
    assert.equal(landed.find((m: any) => m.id === b.id)!.content, b2.content);

    // After the tail settles, the same deletion proceeds and converges.
    const plan = await deletion.previewVaultDeletion(root, seen);
    await deletion.confirmVaultDeletion(root, plan);
    const finalDay = md.parseMemoryDayFile(v.snapshot()[dayPath]);
    assert.deepEqual(finalDay.map((m: any) => m.id), [b.id], "A is gone and does not resurrect");
    assert.equal(finalDay[0].content, b2.content, "B keeps the version the tail landed");
    const key = vaultMod.dayFileRegistryKey(day);
    const shardPath = `.tsumugi/registry/${vaultMod.vaultRegistryBucketOf(key).toString(16).padStart(2, "0")}.json`;
    const row = JSON.parse(v.snapshot()[shardPath]).files[dayPath];
    assert.deepEqual(row.memberIds, [b.id]); assert.equal(row.memberHashes[a.id], undefined);
    assert.equal((await dbm.getTombstone("memory", a.id))!.physicalDeletion, "complete");

    // The ledger converges on the next ordinary write of the surviving member.
    await vaultMod.writeMemoryObjectMarkdown(root, b2);
    assert.equal(await vaultMod.isAlreadySyncedToVault("memory", b.id, b2.updatedAt), true);
  } finally {
    vaultMod.__setVaultWriteTimeoutMsForTests(null);
    gate.release();
    try { await r4WaitFor(() => !vaultMod.hasDetachedVaultWriteInFlight(`memory-day:${day}`), "cleanup settle"); } catch { /* best effort */ }
    await dbm.putVaultIdentityRecord({ id: "current", vaultId: null, activeVaultEpoch: null, registryGeneration: null, pairedAt: null } as never);
  }
});

test("Issue69 Round4 ResyncGate: a full resync aborts without touching the registry while a timed-out write is still landing, and proceeds after it settles (closes round-3 residual R2)", async () => {
  const vaultMod = require(path.join(OUT, "lib/vault.js")) as typeof import("../vault");
  const day = "2026-09-16", dayPath = `Memories/${day}.md`;
  const { v, root, members } = await r4World(vaultMod, day, ["r4-resync-x"]);
  const x2 = r4Memory("r4-resync-x", day, { content: "更新された本文 resync-x", summary: "更新された本文 resync-x", updatedAt: "2026-09-16T10:00:00.000Z" });
  await dbm.putMemoryObject(x2); // canonical確定が先（F4版CAS）
  const key = vaultMod.dayFileRegistryKey(day);
  const shardPath = `.tsumugi/registry/${vaultMod.vaultRegistryBucketOf(key).toString(16).padStart(2, "0")}.json`;
  const gate = r4Deferred();
  v.gateNextClose(dayPath, gate.promise);
  vaultMod.__setVaultWriteTimeoutMsForTests(50);
  try {
    await assert.rejects(
      vaultMod.writeMemoryObjectMarkdown(root, x2),
      (error: unknown) => error instanceof vaultMod.VaultWriteTimeoutError
    );
    await r4WaitFor(() => vaultMod.hasDetachedVaultWriteInFlight(`memory-day:${day}`), "tail registered");
    const shardBefore = v.snapshot()[shardPath]; const metaBefore = v.snapshot()[".tsumugi/registry-meta.json"];
    const aborted = await vaultMod.resyncVaultRegistry(root);
    assert.equal(aborted.scanCompleted, false, "resync aborts while a tail is in flight");
    assert.ok(aborted.applyErrors.length > 0);
    assert.equal(v.snapshot()[shardPath], shardBefore, "the registry shard is untouched");
    assert.equal(v.snapshot()[".tsumugi/registry-meta.json"], metaBefore, "registry meta is untouched (not even Step 0 invalidation)");

    gate.release();
    await r4WaitFor(() => !vaultMod.hasDetachedVaultWriteInFlight(`memory-day:${day}`), "tail settled");
    const done = await vaultMod.resyncVaultRegistry(root);
    assert.equal(done.scanCompleted, true, "resync proceeds after the tail settles");
  } finally {
    vaultMod.__setVaultWriteTimeoutMsForTests(null);
    gate.release();
    try { await r4WaitFor(() => !vaultMod.hasDetachedVaultWriteInFlight(`memory-day:${day}`), "cleanup settle"); } catch { /* best effort */ }
    await dbm.putVaultIdentityRecord({ id: "current", vaultId: null, activeVaultEpoch: null, registryGeneration: null, pairedAt: null } as never);
  }
});

test("Issue69 Round5 RemovalTailGate: a timed-out index-key removal registers a tail, the physical deletion refuses while it is landing, and the deleted row never resurrects", async () => {
  const vaultMod = require(path.join(OUT, "lib/vault.js")) as typeof import("../vault");
  const day = "2026-09-17", dayPath = `Memories/${day}.md`;
  const { v, root, members } = await r4World(vaultMod, day, ["r5-del-a", "r5-keep-b"]);
  const [a, b] = members;
  const indexBefore = JSON.parse(v.snapshot()[".tsumugi/index.json"]);
  assert.ok(indexBefore[a.id] && indexBefore[b.id], "前提：index.jsonに両方の行がある");
  const gate = r4Deferred();
  v.gateNextClose(".tsumugi/index.json", gate.promise);
  vaultMod.__setVaultWriteTimeoutMsForTests(50);
  try {
    // The orphan cleanup's index-key removal for B parks at close and times out.
    // Pre-fix it registered no tail (null sequence key), so nothing below could
    // see it; post-fix it is tracked under the shared index key.
    await assert.rejects(
      vaultMod.removeVaultIndexJsonKey(root, b.id),
      (error: unknown) => error instanceof vaultMod.VaultWriteTimeoutError
    );
    assert.equal(vaultMod.hasDetachedVaultWriteInFlight(vaultMod.SHARED_INDEX_SEQUENCE_KEY), true, "the removal's tail is registered under the shared index key");
    assert.equal(vaultMod.hasAnyDetachedVaultWriteInFlight(), true);

    // While the removal is still landing, the physical deletion of A must refuse
    // (pre-fix it completed, and the removal's late landing then resurrected A's
    // index row from its stale snapshot — the Codex scenario).
    await dbm.deleteMemoryByUser(a.id, "2026-09-17T12:00:00.000Z");
    const seen = (await dbm.getTombstone("memory", a.id))!;
    await assert.rejects(deletion.previewVaultDeletion(root, seen), /detached-write-in-flight/);
    assert.ok(v.snapshot()[dayPath].includes(a.id), "nothing was deleted while the removal is in flight");

    gate.release();
    await r4WaitFor(() => !vaultMod.hasDetachedVaultWriteInFlight(vaultMod.SHARED_INDEX_SEQUENCE_KEY), "removal tail settled");
    const indexAfterTail = JSON.parse(v.snapshot()[".tsumugi/index.json"]);
    assert.equal(indexAfterTail[b.id], undefined, "the removal landed: B's row is gone");
    assert.ok(indexAfterTail[a.id], "A's row is still there (the deletion has not run yet)");

    // After the tail settles, the same deletion proceeds and the final index
    // contains neither row: A's row is removed by the deletion and never
    // resurrects, B's row stays removed.
    const plan = await deletion.previewVaultDeletion(root, seen);
    await deletion.confirmVaultDeletion(root, plan);
    const finalDay = md.parseMemoryDayFile(v.snapshot()[dayPath]);
    assert.deepEqual(finalDay.map((m: any) => m.id), [b.id], "A is gone and does not resurrect");
    const finalIndex = JSON.parse(v.snapshot()[".tsumugi/index.json"]);
    assert.equal(finalIndex[a.id], undefined, "A's index row stays deleted");
    assert.equal(finalIndex[b.id], undefined, "B's index row stays deleted");
    assert.equal((await dbm.getTombstone("memory", a.id))!.physicalDeletion, "complete");
  } finally {
    vaultMod.__setVaultWriteTimeoutMsForTests(null);
    gate.release();
    try { await r4WaitFor(() => !vaultMod.hasDetachedVaultWriteInFlight(vaultMod.SHARED_INDEX_SEQUENCE_KEY), "cleanup settle"); } catch { /* best effort */ }
    await dbm.putVaultIdentityRecord({ id: "current", vaultId: null, activeVaultEpoch: null, registryGeneration: null, pairedAt: null } as never);
  }
});

test("unit4-1 labels: 会話/記憶/ふりかえり/メモ/素材 are shared by record and tombstone display", () => {
  assert.equal(life.recordKindLabel("conversation"), "会話");
  assert.equal(life.recordKindLabel("memory"), "記憶");
  assert.equal(life.recordKindLabel("reflection"), "ふりかえり");
  assert.equal(life.recordKindLabel("source", "note"), "メモ");
  assert.equal(life.recordKindLabel("source", "document"), "素材");
  assert.equal(life.recordKindLabel("source"), "素材");
  assert.equal(life.tombstoneKindLabel(tomb("conversation", "a")), "会話");
  assert.equal(life.tombstoneKindLabel({ ...tomb("memory", "a"), sourceType: "note" }), "記憶");
  assert.equal(life.tombstoneKindLabel({ v: 1, kind: "source", id: "n", deletedAt: T, vault: "absent", sourceType: "note" } as never), "メモ");
  assert.equal(life.tombstoneKindLabel({ v: 1, kind: "source", id: "d", deletedAt: T, vault: "absent" } as never), "素材");
});

test("unit4-1 purge/keep exclusion: Source cascade and its child Memory tombstones are never purgeable or keepable", async () => {
  const parent = { v: 1, kind: "source", id: "u4-note", deletedAt: "2020-01-01T00:00:00.000Z", vault: "absent", cascade: true, sourceType: "note" } as never;
  const child = { ...tomb("memory", "u4-child", { vault: "absent", deletedAt: "2020-01-01T00:00:00.000Z" }), sourceId: "u4-note", sourceType: "note" };
  const all = [parent, child] as never[];
  assert.equal(life.isSourceCascadeTombstone(parent, all), true);
  assert.equal(life.isSourceCascadeTombstone(child, all), true);
  assert.equal(life.isSourceCascadeTombstone(child, []), false, "親が無ければ通常のMemory tombstone");
  assert.deepEqual(life.purgeDecision(parent, "2030-01-01T00:00:00.000Z", 90, all), { purgeable: false, reason: "source-cascade" });
  assert.deepEqual(life.purgeDecision(child, "2030-01-01T00:00:00.000Z", 90, all), { purgeable: false, reason: "source-cascade" });
  assert.equal(await life.keepVaultCopy(parent, "2030-01-01T00:00:00.000Z", all), false);
  assert.equal(await life.keepVaultCopy(child, "2030-01-01T00:00:00.000Z", all), false);
});

// ---- Note deletion (entry redesign unit 4-2): marker replacement + cascade plan + auto resume ----
const noteSrc = require(path.join(OUT, "lib/noteSource.js")) as typeof import("../noteSource");
const vaultMod = require(path.join(OUT, "lib/vault.js")) as typeof import("../vault");
const noteMem = (id: string, sourceId: string | undefined, over: any = {}): any => ({
  ...memory(id), conversationId: undefined, sourceId,
  metadata: { ...meta, sourceType: "note", sourceDetail: { sourceId } }, ...over,
});
async function noteWorld(tag: string) {
  testSupport.installFakeLocks();
  const vaultId = `${tag}-vault`;
  const v = new testSupport.FakeVault(); const root = v.root(); root.isSameEntry = async () => true;
  const epoch = await dbm.getActiveVaultEpoch();
  await dbm.markVaultEpochCommitted(epoch); await dbm.markVaultWorldJournalMigrated();
  await dbm.putVaultIdentityRecord({ id: "current", vaultId, activeVaultEpoch: epoch, registryGeneration: null, pairedAt: T } as never);
  await dbm.saveVaultHandle(root);
  const noteId = `${tag}-note`;
  const note: any = {
    id: noteId, sourceType: "note", title: "秘密の見出し", content: "秘密の本文です",
    sourceDetail: { format: "note/1", capturedHash: noteSrc.noteContentHash("秘密の本文です"), currentMemoryIds: JSON.stringify([`${tag}-cur`]) },
    createdAt: T, updatedAt: T,
  };
  await dbm.putSourceWithOutbox(note);
  const cur = noteMem(`${tag}-cur`, noteId);
  const vaultOnly = noteMem(`${tag}-vault-only`, noteId);
  const copyOnly = noteMem(`${tag}-copy-only`, undefined, {
    sourceId: undefined, metadata: { ...meta, sourceType: "note", sourceDetail: { sourceId: noteId } },
  });
  const other = { ...memory(`${tag}-other`), conversationId: `${tag}-conv` };
  await dbm.putMemoryObject(cur); await dbm.putMemoryObject(other);
  const sourcePath = `Sources/${vaultMod.fileNameFor(noteId, T)}`;
  const dayPath = "Memories/2026-08-20.md";
  const sourceText = md.sourceToMarkdown(note);
  const dayText = md.serializeMemoryDayFile([cur, vaultOnly, copyOnly, other]);
  v.put(".tsumugi/vault-identity.json", JSON.stringify({ vaultId }));
  v.put(".tsumugi/index.json", JSON.stringify({ [noteId]: sourcePath, [`${tag}-cur`]: dayPath, [`${tag}-vault-only`]: dayPath, [`${tag}-other`]: dayPath }));
  v.put(".tsumugi/registry-meta.json", JSON.stringify({ schemaVersion: 1, registryGeneration: "g", dirtyOwnerInstanceId: null }));
  v.put(sourcePath, sourceText);
  v.put(dayPath, dayText);
  const shards = new Map<string, any>();
  const shardFor = (key: string) => {
    const bucket = vaultMod.vaultRegistryBucketOf(key);
    const path = `.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`;
    if (!shards.has(path)) shards.set(path, { schemaVersion: 1, bucket, records: {}, files: {} });
    return shards.get(path);
  };
  const srcShard = shardFor(noteId);
  srcShard.records[noteId] = sourcePath;
  srcShard.files[sourcePath] = { recordType: "source", contentHash: vaultMod.hashVaultText(sourceText), size: sourceText.length, mtime: 1, memberIds: [noteId], status: "ok" };
  const dayKey = vaultMod.dayFileRegistryKey("2026-08-20");
  const dayShard = shardFor(dayKey);
  dayShard.records[dayKey] = dayPath;
  dayShard.files[dayPath] = {
    recordType: "memory-day", contentHash: vaultMod.hashVaultText(dayText), size: dayText.length, mtime: 1,
    memberIds: [`${tag}-cur`, `${tag}-vault-only`, `${tag}-copy-only`, `${tag}-other`], status: "ok",
  };
  for (const [path, shard] of shards) v.put(path, JSON.stringify(shard));
  v.put(".tsumugi/history/2026-08.json", JSON.stringify({
    version: 2, month: "2026-08",
    days: { "2026-08-20": { conversations: [], normalMemories: [{ id: `${tag}-cur` }, { id: `${tag}-other` }], reflections: [] } },
  }));
  v.put(".tsumugi/history-meta.json", JSON.stringify({ version: 1, months: { "2026-08": { conversations: 0, memories: 2 } }, totalConversations: 0, totalMemories: 2 }));
  return { v, root, access: { kind: "ready" as const, root }, vaultId, note, noteId, sourcePath, dayPath, tag };
}
const noteTombstoneOf = async (noteId: string) => (await dbm.getTombstone("source", noteId))!;

test("unit4-2 plan: Source file becomes the marker, derived Memories (Vault-only / copy-only) are removed, Source index/Registry rows are retained with the marker hash", async () => {
  const w = await noteWorld("np1");
  const review = await flow.prepareNoteDelete(w.noteId, w.access, "2026-12-16T03:00:00.000Z");
  assert.equal(review.blocker, null);
  assert.equal(review.memoryCount, 3, "local + Vault-only + copy-only");
  assert.ok(review.plan);
  const before = w.v.snapshot();
  assert.deepEqual(w.v.snapshot(), before, "prepare is read-only");
  const out = await flow.executeNoteDelete(review, w.access);
  assert.deepEqual(out, { status: "done", vault: "deleted" });
  const final = w.v.snapshot();
  const markerText = final[w.sourcePath];
  assert.ok(markerText, "Source file is not removed");
  assert.ok(!markerText.includes("秘密の本文") && !markerText.includes("秘密の見出し"), "no body or original title in the marker file");
  const marker = md.parseSourceMarkdown(markerText);
  assert.equal(noteSrc.isNoteDeletionMarker(marker), true);
  const day = final[w.dayPath];
  for (const id of ["np1-cur", "np1-vault-only", "np1-copy-only"]) assert.ok(!hasId(day, id), `${id} removed from the day file`);
  assert.ok(hasId(day, "np1-other"), "other record's Memory kept");
  const index = JSON.parse(final[".tsumugi/index.json"]);
  assert.equal(index[w.noteId], w.sourcePath, "Source index row retained");
  assert.equal(index["np1-cur"], undefined, "Memory index rows removed");
  const bucket = vaultMod.vaultRegistryBucketOf(w.noteId);
  const shard = JSON.parse(final[`.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`]);
  assert.equal(shard.records[w.noteId], w.sourcePath, "Source Registry row retained");
  assert.equal(shard.files[w.sourcePath].contentHash, vaultMod.hashVaultText(markerText), "Registry hash is the marker hash");
  assert.deepEqual(shard.files[w.sourcePath].memberIds, [w.noteId]);
  const history = JSON.parse(final[".tsumugi/history/2026-08.json"]);
  assert.deepEqual(history.days["2026-08-20"].normalMemories.map((r: any) => r.id), ["np1-other"], "history Memory rows removed only");
  assert.equal((await noteTombstoneOf(w.noteId)).physicalDeletion, "complete");
  assert.equal((await dbm.getTombstone("memory", "np1-vault-only"))?.physicalDeletion, "complete", "Vault-only child tombstone completed");
  assert.equal((await dbm.getTombstone("memory", "np1-copy-only"))?.sourceId, w.noteId);
  assert.ok(await dbm.getMemoryObject("np1-other"));
});

test("unit4-2 plan: a Vault copy newer than the confirmed version stops the plan (source-changed); explicit continue may include it", async () => {
  const w = await noteWorld("np2");
  const newer = { ...w.note, content: "別端末で編集した本文", title: "別端末", updatedAt: "2026-12-16T04:00:00.000Z" };
  w.v.put(w.sourcePath, md.sourceToMarkdown(newer));
  const review = await flow.prepareNoteDelete(w.noteId, w.access, "2026-12-16T03:00:00.000Z");
  assert.equal(review.plan, null, "dry run does not confirm a changed Vault copy");
  assert.equal(review.memoryCount, null, "no inaccurate count");
  assert.ok(review.vaultBlocker && /新しい内容/.test(review.vaultBlocker));
  const out = await flow.executeNoteDelete(review, w.access);
  assert.equal(out.status, "incomplete", "local deletion proceeds, Vault untouched");
  assert.ok(w.v.snapshot()[w.sourcePath].includes("別端末で編集した本文"), "Vault copy not overwritten");
  // automatic resume stops as well
  const auto = await flow.autoResumeNoteDeletions(w.access);
  assert.ok(auto.stopped >= 1);
  assert.ok(w.v.snapshot()[w.sourcePath].includes("別端末で編集した本文"));
  assert.ok((await flow.listIncompleteDeletions()).some((t) => t.id === w.noteId), "left to the incomplete-deletion UI");
  // explicit continue re-confirms with the current state and completes
  const cont = await flow.continueDelete(await noteTombstoneOf(w.noteId), w.access);
  assert.deepEqual(await flow.finishContinuedDelete(w.access, cont), { status: "done", vault: "deleted" });
  assert.equal(noteSrc.isNoteDeletionMarker(md.parseSourceMarkdown(w.v.snapshot()[w.sourcePath])), true);
});

test("unit4-2 marker guard: a registered Vault revision newer than the confirmed version but older than the deletion is not overwritten by background flush; explicit continue still completes", async () => {
  const w = await noteWorld("np7");
  // Another device saved (and registered) a newer revision before the deletion:
  // local confirmed version is T, Vault copy is 02:00, deletion is 03:00, so the
  // local marker (03:00) looks like a legitimate successor of the Vault copy.
  const newer = { ...w.note, content: "別端末で編集した本文", title: "別端末", updatedAt: "2026-12-16T02:00:00.000Z" };
  const newerText = md.sourceToMarkdown(newer);
  w.v.put(w.sourcePath, newerText);
  const bucket = vaultMod.vaultRegistryBucketOf(w.noteId);
  const shardPath = `.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`;
  const shard = JSON.parse(w.v.snapshot()[shardPath]);
  shard.files[w.sourcePath].contentHash = vaultMod.hashVaultText(newerText);
  shard.files[w.sourcePath].size = newerText.length;
  w.v.put(shardPath, JSON.stringify(shard));
  const review = await flow.prepareNoteDelete(w.noteId, w.access, "2026-12-16T03:00:00.000Z");
  assert.equal(review.plan, null, "dry run refuses the changed Vault copy (source-changed)");
  const out = await flow.executeNoteDelete(review, w.access);
  assert.equal(out.status, "incomplete", "local marker created, Vault part left to review");
  assert.equal(w.v.snapshot()[w.sourcePath], newerText, "Vault copy untouched by execute");
  // Closing the dialog requests a background flush: the marker must not overwrite
  // the unseen revision as a legitimate successor.
  const flush = await vaultMod.flushPendingToVault(w.root);
  assert.equal(w.v.snapshot()[w.sourcePath], newerText, "background flush does not overwrite the unconfirmed revision");
  assert.ok(flush.heldByReason.conflict >= 1, `marker write held as conflict: ${JSON.stringify(flush.heldByReason)}`);
  // The direct legacy writer refuses the same way.
  const marker = (await dbm.getSource(w.noteId))!;
  assert.equal(noteSrc.isNoteDeletionMarker(marker), true);
  await assert.rejects(
    () => vaultMod.writeSourceMarkdown(w.root, marker),
    (e: unknown) => e instanceof vaultMod.VaultRecordNeedsResyncError,
  );
  assert.equal(w.v.snapshot()[w.sourcePath], newerText);
  assert.ok((await flow.listIncompleteDeletions()).some((t) => t.id === w.noteId), "left to the incomplete-deletion UI");
  // Explicit re-confirmation includes the changed copy and completes.
  const cont = await flow.continueDelete(await noteTombstoneOf(w.noteId), w.access);
  assert.deepEqual(await flow.finishContinuedDelete(w.access, cont), { status: "done", vault: "deleted" });
  assert.equal(noteSrc.isNoteDeletionMarker(md.parseSourceMarkdown(w.v.snapshot()[w.sourcePath])), true);
  // After re-confirmation the background flush converges (marker over marker).
  await vaultMod.flushPendingToVault(w.root);
  assert.equal(noteSrc.isNoteDeletionMarker(md.parseSourceMarkdown(w.v.snapshot()[w.sourcePath])), true);
});

test("unit4-2 marker guard: the confirmed Vault version itself is replaced by the marker on background flush (normal deletion still converges)", async () => {
  const w = await noteWorld("np8");
  const review = await flow.prepareNoteDelete(w.noteId, { kind: "none" }, "2026-12-16T03:00:00.000Z");
  assert.deepEqual(await flow.executeNoteDelete(review, { kind: "none" }), { status: "done", vault: "not-connected" });
  assert.ok(w.v.snapshot()[w.sourcePath].includes("秘密の本文"), "Vault copy is the confirmed version");
  await vaultMod.flushPendingToVault(w.root);
  assert.equal(noteSrc.isNoteDeletionMarker(md.parseSourceMarkdown(w.v.snapshot()[w.sourcePath])), true, "marker replaces the confirmed version");
});

test("unit4-2: local-only deletion converges by automatic resume after connecting (marker + derived Memories)", async () => {
  const w = await noteWorld("np3");
  const review = await flow.prepareNoteDelete(w.noteId, { kind: "none" }, "2026-12-16T03:00:00.000Z");
  assert.equal(review.memoryCount, null, "count unknown without a Vault plan");
  assert.deepEqual(await flow.executeNoteDelete(review, { kind: "none" }), { status: "done", vault: "not-connected" });
  assert.ok(w.v.snapshot()[w.sourcePath].includes("秘密の本文"), "Vault not touched yet");
  const auto = await flow.autoResumeNoteDeletions(w.access);
  assert.ok(auto.resumed >= 1);
  const final = w.v.snapshot();
  assert.equal(noteSrc.isNoteDeletionMarker(md.parseSourceMarkdown(final[w.sourcePath])), true);
  assert.ok(!hasId(final[w.dayPath], "np3-vault-only"), "unknown-generation Vault copy discovered and removed");
  assert.equal((await noteTombstoneOf(w.noteId)).physicalDeletion, "complete");
});

test("unit4-2: a note deleted while unpaired binds to the Vault connected later and converges", async () => {
  const w = await noteWorld("np4");
  const epoch = await dbm.getActiveVaultEpoch();
  await dbm.putVaultIdentityRecord({ id: "current", vaultId: null, activeVaultEpoch: null, registryGeneration: null, pairedAt: null } as never);
  const review = await flow.prepareNoteDelete(w.noteId, { kind: "none" }, "2026-12-16T03:00:00.000Z");
  assert.deepEqual(await flow.executeNoteDelete(review, { kind: "none" }), { status: "done", vault: "not-connected" });
  assert.equal((await noteTombstoneOf(w.noteId)).vaultId, null, "created while unpaired");
  await dbm.putVaultIdentityRecord({ id: "current", vaultId: w.vaultId, activeVaultEpoch: epoch, registryGeneration: null, pairedAt: T } as never);
  const auto = await flow.autoResumeNoteDeletions(w.access);
  assert.ok(auto.resumed >= 1);
  assert.equal((await noteTombstoneOf(w.noteId)).vaultId, w.vaultId, "bound to the connected Vault");
  assert.equal(noteSrc.isNoteDeletionMarker(md.parseSourceMarkdown(w.v.snapshot()[w.sourcePath])), true);
  assert.equal((await noteTombstoneOf(w.noteId)).physicalDeletion, "complete");
});

test("unit4-2: partial landing resumes from the journal; an unknown reappearance after the journal stops automatic resume", async () => {
  const w = await noteWorld("np5");
  const review = await flow.prepareNoteDelete(w.noteId, w.access, "2026-12-16T03:00:00.000Z");
  w.v.writeShouldFail.add(".tsumugi/index.json");
  const out = await flow.executeNoteDelete(review, w.access);
  assert.equal(out.status, "incomplete");
  w.v.writeShouldFail.clear();
  assert.equal((await noteTombstoneOf(w.noteId)).physicalDeletion, "pending", "journaled plan remains");
  // an unknown derived Memory appears in the Vault after the plan was confirmed
  const dayNow = w.v.snapshot()[w.dayPath];
  w.v.put(w.dayPath, dayNow + "\n<!-- tsumugi:entry -->\n\n" + md.memoryObjectToMarkdown(noteMem("np5-late", w.noteId)));
  const auto = await flow.autoResumeNoteDeletions(w.access);
  assert.ok(auto.stopped >= 1, "automatic resume does not exceed the confirmed plan");
  assert.ok(hasId(w.v.snapshot()[w.dayPath], "np5-late"), "the unknown copy is not silently deleted by auto resume");
  assert.ok((await flow.listIncompleteDeletions()).some((t) => t.id === w.noteId));
  // explicit continue rebuilds with the current state and completes
  const cont = await flow.continueDelete(await noteTombstoneOf(w.noteId), w.access);
  assert.deepEqual(await flow.finishContinuedDelete(w.access, cont), { status: "done", vault: "deleted" });
  assert.ok(!hasId(w.v.snapshot()[w.dayPath], "np5-late"));
  assert.equal(noteSrc.isNoteDeletionMarker(md.parseSourceMarkdown(w.v.snapshot()[w.sourcePath])), true);
});

test("unit4-2: version change after confirmation refuses and deletes nothing", async () => {
  const w = await noteWorld("np6");
  const review = await flow.prepareNoteDelete(w.noteId, w.access, "2026-12-16T03:00:00.000Z");
  await dbm.putSourceWithOutbox({ ...w.note, content: "別タブで追記", updatedAt: "2026-12-16T05:00:00.000Z" });
  const out = await flow.executeNoteDelete(review, w.access);
  assert.equal(out.status, "refused");
  assert.equal((await dbm.getSource(w.noteId))?.content, "別タブで追記", "the newer edit is kept");
  assert.ok(await dbm.getMemoryObject("np6-cur"));
  assert.equal(await dbm.getTombstone("source", w.noteId), undefined);
});

// ---- Note old-generation cleanup (entry redesign unit 4-3): worklist gate + generation plan + auto resume ----
const cleanup = require(path.join(OUT, "lib/noteCleanup.js")) as typeof import("../noteCleanup");

async function cleanupWorld(tag: string, generations: string[][] = [[`${tag}-old1`, `${tag}-old2`]]) {
  testSupport.installFakeLocks();
  const vaultId = `${tag}-vault`;
  const v = new testSupport.FakeVault(); const root = v.root(); root.isSameEntry = async () => true;
  const epoch = await dbm.getActiveVaultEpoch();
  await dbm.markVaultEpochCommitted(epoch); await dbm.markVaultWorldJournalMigrated();
  await dbm.putVaultIdentityRecord({ id: "current", vaultId, activeVaultEpoch: epoch, registryGeneration: null, pairedAt: T } as never);
  await dbm.saveVaultHandle(root);
  await dbm.clearNoteInvalidationState();
  const noteId = `${tag}-note`;
  const content = "現在の本文";
  const note: any = {
    id: noteId, sourceType: "note", title: "現在の本文", content,
    sourceDetail: { format: "note/1", capturedHash: noteSrc.noteContentHash(content), currentMemoryIds: JSON.stringify([`${tag}-cur`]) },
    createdAt: T, updatedAt: T,
  };
  await dbm.putSourceWithOutbox(note);
  const cur = noteMem(`${tag}-cur`, noteId);
  const olds = generations.flat().map((id) => noteMem(id, noteId));
  const unknown = noteMem(`${tag}-unknown`, noteId);
  const other = { ...memory(`${tag}-other`), conversationId: `${tag}-conv` };
  await dbm.putMemoryObjectWithOutbox(cur);
  for (const m of [...olds, unknown, other]) await dbm.putMemoryObject(m);
  const markDone = async (id: string) => {
    const e = await dbm.getVaultOutboxEntry(id);
    if (e) await dbm.putVaultOutboxEntry({ ...e, status: "done", heldReason: null } as never);
  };
  await markDone(`source:${noteId}`);
  await markDone(`memory:${tag}-cur`);
  await dbm.markNoteSourcesConfirmed([noteId]);
  const sourcePath = `Sources/${vaultMod.fileNameFor(noteId, T)}`;
  const dayPath = "Memories/2026-08-20.md";
  const sourceText = md.sourceToMarkdown(note);
  const dayMembers = [cur, ...olds, unknown, other];
  const dayText = md.serializeMemoryDayFile(dayMembers);
  v.put(".tsumugi/vault-identity.json", JSON.stringify({ vaultId }));
  v.put(".tsumugi/index.json", JSON.stringify(Object.fromEntries([
    [noteId, sourcePath], ...dayMembers.map((m: any) => [m.id, dayPath]),
  ])));
  v.put(".tsumugi/registry-meta.json", JSON.stringify({ schemaVersion: 1, registryGeneration: "g", dirtyOwnerInstanceId: null }));
  v.put(sourcePath, sourceText);
  v.put(dayPath, dayText);
  const shards = new Map<string, any>();
  const shardFor = (key: string) => {
    const bucket = vaultMod.vaultRegistryBucketOf(key);
    const path = `.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`;
    if (!shards.has(path)) shards.set(path, { schemaVersion: 1, bucket, records: {}, files: {} });
    return shards.get(path);
  };
  const srcShard = shardFor(noteId);
  srcShard.records[noteId] = sourcePath;
  srcShard.files[sourcePath] = { recordType: "source", contentHash: vaultMod.hashVaultText(sourceText), size: sourceText.length, mtime: 1, memberIds: [noteId], status: "ok" };
  const dayKey = vaultMod.dayFileRegistryKey("2026-08-20");
  const dayShard = shardFor(dayKey);
  dayShard.records[dayKey] = dayPath;
  dayShard.files[dayPath] = {
    recordType: "memory-day", contentHash: vaultMod.hashVaultText(dayText), size: dayText.length, mtime: 1,
    memberIds: dayMembers.map((m: any) => m.id), status: "ok",
  };
  for (const [path, shard] of shards) v.put(path, JSON.stringify(shard));
  v.put(".tsumugi/history/2026-08.json", JSON.stringify({
    version: 2, month: "2026-08",
    days: { "2026-08-20": { conversations: [], normalMemories: dayMembers.map((m: any) => ({ id: m.id })), reflections: [] } },
  }));
  v.put(".tsumugi/history-meta.json", JSON.stringify({ version: 1, months: { "2026-08": { conversations: 0, memories: dayMembers.length } }, totalConversations: 0, totalMemories: dayMembers.length }));
  const entries = generations.map((ids) => ({
    sourceId: noteId, capturedHash: noteSrc.noteContentHash(content), supersededIds: ids, landedAt: T,
  }));
  const setWorklist = async (value: string) => {
    const curRaw = (await dbm.readMemoryRepairSettings([dbm.NOTE_CLEANUP_WORKLIST_KEY]))[dbm.NOTE_CLEANUP_WORKLIST_KEY] ?? null;
    await dbm.commitMaintenanceRestore({ memories: [], conversations: [], outbox: [], syncLedger: [], settings: [{ key: dbm.NOTE_CLEANUP_WORKLIST_KEY, expectCurrent: curRaw, target: value }] });
  };
  await setWorklist(JSON.stringify(entries));
  cleanup.resetNoteCleanupSessionForTests();
  return { v, root, access: { kind: "ready" as const, root }, vaultId, note, noteId, sourcePath, dayPath, tag, entries, setWorklist, markDone };
}

test("unit4-3 cleanup: one generation is one plan; old ids vanish from day-file, Registry, index and history; unknown generation stays", async () => {
  const w = await cleanupWorld("nc1");
  const result = await cleanup.runNoteCleanup(w.access);
  assert.deepEqual(result, { cleaned: 1, localOnly: 0, held: 0, stopped: 0, deferred: 0, dropped: 0 });
  const final = w.v.snapshot();
  for (const id of ["nc1-old1", "nc1-old2"]) {
    assert.ok(!hasId(final[w.dayPath], id), `${id} removed from the day file`);
    assert.equal(JSON.parse(final[".tsumugi/index.json"])[id], undefined, `${id} removed from index`);
    assert.equal(await dbm.getMemoryObject(id), undefined, `${id} removed locally`);
    const tomb = await dbm.getTombstone("memory", id);
    assert.equal(tomb?.noteCleanup, true);
    assert.equal(tomb?.physicalDeletion, "complete");
  }
  for (const id of ["nc1-cur", "nc1-unknown", "nc1-other"]) {
    assert.ok(hasId(final[w.dayPath], id), `${id} kept in the Vault (unknown generation is not a cleanup target)`);
    assert.ok(await dbm.getMemoryObject(id), `${id} kept locally`);
  }
  const dayKey = vaultMod.dayFileRegistryKey("2026-08-20");
  const dayShardPath = `.tsumugi/registry/${vaultMod.vaultRegistryBucketOf(dayKey).toString(16).padStart(2, "0")}.json`;
  const dayRow = JSON.parse(final[dayShardPath]).files[w.dayPath];
  assert.deepEqual(dayRow.memberIds.sort(), ["nc1-cur", "nc1-other", "nc1-unknown"]);
  const history = JSON.parse(final[".tsumugi/history/2026-08.json"]);
  assert.deepEqual(history.days["2026-08-20"].normalMemories.map((r: any) => r.id).sort(), ["nc1-cur", "nc1-other", "nc1-unknown"]);
  assert.equal(final[w.sourcePath], md.sourceToMarkdown(w.note), "the note Source file itself is untouched");
  assert.deepEqual(await dbm.loadNoteCleanupWorklist(), [], "worklist entry removed after completion");
});

test("unit4-3 gate: registry proof, new-generation projection, projection-held and uncaptured source each hold the old generation", async () => {
  // (b) Registry row not ok
  const w1 = await cleanupWorld("nc2");
  const bucket = vaultMod.vaultRegistryBucketOf(w1.noteId);
  const shardPath = `.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`;
  const shard = JSON.parse(w1.v.snapshot()[shardPath]);
  shard.files[w1.sourcePath].status = "needs-resync";
  w1.v.put(shardPath, JSON.stringify(shard));
  assert.equal((await cleanup.checkNoteCleanupGate(w1.entries[0] as never, w1.access)).ok, false);
  let result = await cleanup.runNoteCleanup(w1.access);
  assert.equal(result.held, 1); assert.equal(result.cleaned, 0);
  assert.ok(await dbm.getMemoryObject("nc2-old1"), "held: old generation retained");
  assert.ok(hasId(w1.v.snapshot()[w1.dayPath], "nc2-old1"));

  // (c) new generation not yet projected (outbox pending)
  const w2 = await cleanupWorld("nc3");
  const curEntry = await dbm.getVaultOutboxEntry("memory:nc3-cur");
  await dbm.putVaultOutboxEntry({ ...curEntry!, status: "pending", heldReason: null } as never);
  result = await cleanup.runNoteCleanup(w2.access);
  assert.equal(result.held, 1); assert.equal(result.cleaned, 0);
  assert.ok(await dbm.getMemoryObject("nc3-old1"));

  // projection held (conflict): Source outbox held
  const w3 = await cleanupWorld("nc4");
  const srcEntry = await dbm.getVaultOutboxEntry(`source:${w3.noteId}`);
  await dbm.putVaultOutboxEntry({ ...srcEntry!, status: "held", heldReason: "conflict" } as never);
  result = await cleanup.runNoteCleanup(w3.access);
  assert.equal(result.held, 1); assert.equal(result.cleaned, 0);
  assert.ok(await dbm.getMemoryObject("nc4-old1"), "held during projection conflict");

  // (a) current body not captured (edited after Capture)
  const w4 = await cleanupWorld("nc5");
  await dbm.putSourceWithOutbox({ ...w4.note, content: "編集直後の本文", updatedAt: "2026-12-16T01:00:00.000Z" });
  result = await cleanup.runNoteCleanup(w4.access);
  assert.equal(result.held, 1); assert.equal(result.cleaned, 0);
  assert.ok(await dbm.getMemoryObject("nc5-old1"));
});

test("unit4-3 gate: overlay current set protects its ids; deleted overlay holds everything", async () => {
  const w = await cleanupWorld("nc6");
  await dbm.recordNoteOverlay(w.noteId, {
    kind: "superseded", vaultUpdatedAt: "2026-12-16T01:00:00.000Z",
    currentMemoryIds: ["nc6-old1"], capturedHash: noteSrc.noteContentHash("現在の本文"),
  });
  const result = await cleanup.runNoteCleanup(w.access);
  assert.equal(result.cleaned, 1);
  assert.ok(await dbm.getMemoryObject("nc6-old1"), "id in the overlay current set is not deleted");
  assert.ok(hasId(w.v.snapshot()[w.dayPath], "nc6-old1"));
  assert.equal(await dbm.getMemoryObject("nc6-old2"), undefined, "the rest of the generation is cleaned");

  const w2 = await cleanupWorld("nc7");
  await dbm.recordNoteOverlay(w2.noteId, {
    kind: "deleted", deletedAt: "2026-12-16T01:00:00.000Z", vaultUpdatedAt: "2026-12-16T01:00:00.000Z",
  });
  const held = await cleanup.runNoteCleanup(w2.access);
  assert.equal(held.held, 1); assert.equal(held.cleaned, 0);
  assert.ok(await dbm.getMemoryObject("nc7-old1"));
});

test("unit4-3 reread: Vault Source changed after local deletion stops the plan; incomplete UI owns it", async () => {
  const w = await cleanupWorld("nc8");
  // Local deletion first (as a previous trigger would), then another device
  // advances the Vault Source to a newer captured generation.
  const local = await dbm.deleteSupersededNoteMemories(w.entries[0] as never, "2026-12-16T01:00:00.000Z");
  assert.equal(local.status, "deleted");
  const newer = {
    ...w.note, content: "別端末の新しい本文", title: "別端末の新しい本文", updatedAt: "2026-12-16T02:00:00.000Z",
    sourceDetail: { format: "note/1", capturedHash: noteSrc.noteContentHash("別端末の新しい本文"), currentMemoryIds: JSON.stringify(["nc8-cur2"]) },
  };
  const newerText = md.sourceToMarkdown(newer);
  w.v.put(w.sourcePath, newerText);
  const bucket = vaultMod.vaultRegistryBucketOf(w.noteId);
  const shardPath = `.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`;
  const shard = JSON.parse(w.v.snapshot()[shardPath]);
  shard.files[w.sourcePath].contentHash = vaultMod.hashVaultText(newerText);
  w.v.put(shardPath, JSON.stringify(shard));
  const result = await cleanup.runNoteCleanup(w.access);
  assert.equal(result.cleaned, 0, "plan not executed against a changed Vault Source");
  assert.ok(result.held + result.stopped >= 1);
  assert.ok(hasId(w.v.snapshot()[w.dayPath], "nc8-old1"), "Vault copy remains for re-judgement");
  assert.ok((await flow.listIncompleteDeletions()).some((t) => t.id === "nc8-old1"), "left to the incomplete-deletion UI");
});

test("unit4-3 session limit: at most a few generations per session, the rest wait for the next trigger", async () => {
  const w = await cleanupWorld("nc9", [["nc9-g1"], ["nc9-g2"], ["nc9-g3"], ["nc9-g4"]]);
  const first = await cleanup.runNoteCleanup(w.access);
  assert.equal(first.cleaned, cleanup.NOTE_CLEANUP_SESSION_LIMIT);
  assert.equal(first.deferred, 1);
  assert.equal((await dbm.loadNoteCleanupWorklist())?.length, 1);
  cleanup.resetNoteCleanupSessionForTests();
  const second = await cleanup.runNoteCleanup(w.access);
  assert.equal(second.cleaned, 1);
  assert.deepEqual(await dbm.loadNoteCleanupWorklist(), []);
  for (const id of ["nc9-g1", "nc9-g2", "nc9-g3", "nc9-g4"]) {
    assert.ok(!hasId(w.v.snapshot()[w.dayPath], id), id);
  }
});

test("unit4-3 auto resume: a journaled plan stops when the Vault changed beyond the confirmed range", async () => {
  const w = await cleanupWorld("nc10");
  w.v.writeShouldFail.add(".tsumugi/index.json");
  const first = await cleanup.runNoteCleanup(w.access);
  assert.equal(first.stopped, 1);
  w.v.writeShouldFail.clear();
  assert.equal((await dbm.getTombstone("memory", "nc10-old1"))?.physicalDeletion, "pending", "journaled plan remains");
  // An unknown copy appears after the plan was confirmed: auto resume must stop.
  const dayNow = w.v.snapshot()[w.dayPath];
  w.v.put(w.dayPath, dayNow + "\n<!-- tsumugi:entry -->\n\n" + md.memoryObjectToMarkdown(noteMem("nc10-late", w.noteId)));
  for (const e of await dbm.getPendingVaultOutboxEntries()) {
    await dbm.putVaultOutboxEntry({ ...e, status: "done", heldReason: null } as never);
  }
  cleanup.resetNoteCleanupSessionForTests();
  const resumed = await cleanup.autoResumeNoteCleanupDeletions(w.access);
  assert.equal(resumed.cleaned, 0);
  assert.ok(resumed.stopped + resumed.held >= 1, "automatic resume does not exceed the confirmed plan");
  assert.ok(hasId(w.v.snapshot()[w.dayPath], "nc10-late"), "unknown copy not silently deleted");
  assert.ok((await flow.listIncompleteDeletions()).some((t) => t.id === "nc10-old1"));
  // Explicit continue re-reviews and completes.
  const cont = await flow.continueDelete((await dbm.getTombstone("memory", "nc10-old1"))!, w.access);
  assert.deepEqual(await flow.finishContinuedDelete(w.access, cont), { status: "done", vault: "deleted" });
  assert.equal((await dbm.getTombstone("memory", "nc10-old1"))?.physicalDeletion, "complete");
});

test("unit4-3 no Vault: local deletion only with tombstone kept, converges after connecting", async () => {
  const w = await cleanupWorld("nc11");
  const epoch = await dbm.getActiveVaultEpoch();
  await dbm.putVaultIdentityRecord({ id: "current", vaultId: null, activeVaultEpoch: null, registryGeneration: null, pairedAt: null } as never);
  const local = await cleanup.runNoteCleanup({ kind: "none" });
  assert.ok(local.localOnly >= 1, "this note's generation is cleaned locally (earlier worlds may add jobs)");
  assert.equal(await dbm.getMemoryObject("nc11-old1"), undefined, "deleted locally");
  assert.ok(hasId(w.v.snapshot()[w.dayPath], "nc11-old1"), "Vault untouched while disconnected");
  assert.deepEqual(await dbm.loadNoteCleanupWorklist(), [], "worklist entry consumed; tombstone owns convergence");
  const owner = await dbm.getTombstone("memory", "nc11-old1");
  assert.equal(owner?.noteCleanup, true);
  assert.equal(owner?.vaultId, null, "created while unpaired");
  assert.ok((await flow.listIncompleteDeletions()).some((t) => t.id === "nc11-old1") === false, "not incomplete before pairing");
  // Connect later: automatic resume binds and removes the Vault copies.
  await dbm.putVaultIdentityRecord({ id: "current", vaultId: w.vaultId, activeVaultEpoch: epoch, registryGeneration: null, pairedAt: T } as never);
  for (const e of await dbm.getPendingVaultOutboxEntries()) {
    await dbm.putVaultOutboxEntry({ ...e, status: "done", heldReason: null } as never);
  }
  await dbm.markNoteSourcesConfirmed([w.noteId]);
  cleanup.resetNoteCleanupSessionForTests();
  const resumed = await cleanup.autoResumeNoteCleanupDeletions(w.access);
  assert.ok(resumed.cleaned >= 1);
  assert.ok(!hasId(w.v.snapshot()[w.dayPath], "nc11-old1"), "Vault copy removed after connecting");
  assert.ok(hasId(w.v.snapshot()[w.dayPath], "nc11-unknown"), "unknown generation still kept");
  assert.equal((await dbm.getTombstone("memory", "nc11-old1"))?.physicalDeletion, "complete");
});

// ---- Cross-device propagation (entry redesign unit 4-4) ----
const fakeIdb = require(path.join(OUT, "lib/fakeIdb.js")) as typeof import("../fakeIdb");
const noteMemoryMod = require(path.join(OUT, "lib/noteMemory.js")) as typeof import("../noteMemory");
const vaultRestoreMod = require(path.join(OUT, "lib/vaultRestore.js")) as typeof import("../vaultRestore");
const usableNoteIds = async () => {
  const snap = await dbm.readNoteInvalidationSnapshot();
  return noteMemoryMod.usableNoteMemoryIds(await dbm.getAllSources(), snap.overlay);
};
const overlayEntryOf = async (id: string) => (await dbm.readNoteInvalidationSnapshot()).overlay?.entries[id];
const confirmedIds = async () => (await dbm.readNoteInvalidationSnapshot()).confirmed?.sourceIds ?? [];
const classify = async (root: any) =>
  vaultMod.classifyVaultLightCheckCandidates(root, await vaultMod.performVaultLightCheckDiscovery(root));
const putVaultSource = (w: any, source: any) => {
  const text = md.sourceToMarkdown(source);
  w.v.put(w.sourcePath, text);
  const bucket = vaultMod.vaultRegistryBucketOf(w.noteId);
  const shardPath = `.tsumugi/registry/${bucket.toString(16).padStart(2, "0")}.json`;
  const shard = JSON.parse(w.v.snapshot()[shardPath]);
  shard.files[w.sourcePath].contentHash = vaultMod.hashVaultText(text);
  shard.files[w.sourcePath].size = text.length;
  w.v.put(shardPath, JSON.stringify(shard));
  return text;
};
const markerOf = (w: any, deletedAt = "2026-12-16T03:00:00.000Z") => noteSrc.makeNoteDeletionMarker(w.note, deletedAt);

test("unit4-4 two devices: deletion on A propagates to synced B by classify (marker auto-apply, derived removed, other kept); A state intact", async () => {
  const w = await noteWorld("u44a");
  await dbm.clearNoteInvalidationState();
  await dbm.setVaultSyncState(`source:${w.noteId}`, w.note.updatedAt);
  const deviceB = fakeIdb.__captureFakeIdbDeviceState("tsumugi");
  // Device A: same starting state, deletes the note through the delete flow.
  const review = await flow.prepareNoteDelete(w.noteId, w.access, "2026-12-16T03:00:00.000Z");
  assert.deepEqual(await flow.executeNoteDelete(review, w.access), { status: "done", vault: "deleted" });
  assert.equal(noteSrc.isNoteDeletionMarker(md.parseSourceMarkdown(w.v.snapshot()[w.sourcePath])), true);
  const deviceA = fakeIdb.__captureFakeIdbDeviceState("tsumugi");
  // Device B: still holds the synced body; classify auto-applies the marker.
  fakeIdb.__applyFakeIdbDeviceState("tsumugi", deviceB);
  assert.equal((await dbm.getSource(w.noteId))?.content, "秘密の本文です");
  await classify(w.root);
  const local = await dbm.getSource(w.noteId);
  assert.equal(noteSrc.isNoteDeletionMarker(local), true, "marker auto-applied without confirmation");
  assert.equal(local?.title, "削除済み");
  assert.equal(await dbm.getMemoryObject("u44a-cur"), undefined, "derived Memory deleted locally");
  assert.ok(await dbm.getMemoryObject("u44a-other"), "other record's Memory kept");
  assert.equal((await noteTombstoneOf(w.noteId)).cascade, true);
  assert.ok((await dbm.getTombstone("memory", "u44a-cur"))?.sourceId === w.noteId);
  assert.ok((await confirmedIds()).includes(w.noteId), "marker application confirms the Source state");
  assert.equal(await overlayEntryOf(w.noteId), undefined, "no overlay left after full application");
  // Device A state is untouched by B's propagation (two IDB systems).
  fakeIdb.__applyFakeIdbDeviceState("tsumugi", deviceA);
  assert.equal(noteSrc.isNoteDeletionMarker(await dbm.getSource(w.noteId)), true);
  assert.equal((await noteTombstoneOf(w.noteId)).physicalDeletion, "complete");
});

test("unit4-4 marker auto-apply: Vault-side derived leftovers are removed by deletion-plan resume on the applying device", async () => {
  const w = await noteWorld("u44b");
  await dbm.clearNoteInvalidationState();
  await dbm.setVaultSyncState(`source:${w.noteId}`, w.note.updatedAt);
  // Applying device left the Vault day file with derived Memories behind.
  putVaultSource(w, markerOf(w));
  await classify(w.root);
  assert.equal(noteSrc.isNoteDeletionMarker(await dbm.getSource(w.noteId)), true);
  assert.equal(await dbm.getMemoryObject("u44b-cur"), undefined);
  const auto = await flow.autoResumeNoteDeletions(w.access);
  assert.ok(auto.resumed >= 1, "incomplete deletion resumed");
  const day = w.v.snapshot()[w.dayPath];
  for (const id of ["u44b-cur", "u44b-vault-only", "u44b-copy-only"]) assert.ok(!hasId(day, id), `${id} removed from Vault`);
  assert.ok(hasId(day, "u44b-other"));
  assert.equal(noteSrc.isNoteDeletionMarker(md.parseSourceMarkdown(w.v.snapshot()[w.sourcePath])), true);
  assert.equal((await noteTombstoneOf(w.noteId)).physicalDeletion, "complete");
});

test("unit4-4 marker with unsynced edit: deleted overlay only, body kept, use/write-back/Capture stopped, local edit still possible", async () => {
  const w = await noteWorld("u44c");
  await dbm.clearNoteInvalidationState();
  await dbm.setVaultSyncState(`source:${w.noteId}`, "2026-08-19T00:00:00.000Z"); // ledger older than local version
  putVaultSource(w, markerOf(w));
  await classify(w.root);
  assert.equal((await dbm.getSource(w.noteId))?.content, "秘密の本文です", "body not auto-deleted");
  assert.ok(await dbm.getMemoryObject("u44c-cur"), "derived Memory retained");
  assert.equal((await overlayEntryOf(w.noteId))?.kind, "deleted");
  assert.equal((await usableNoteIds()).has("u44c-cur"), false, "use suspended");
  const srcEntry = await dbm.getVaultOutboxEntry(`source:${w.noteId}`);
  assert.equal(srcEntry?.status, "held");
  assert.equal(srcEntry?.heldReason, "source-deleted-overlay", "write-back blocked as a normal wait");
  assert.ok((await confirmedIds()).includes(w.noteId), "overlay recording confirms the Source state");
  // Local editing remains possible and does not release the overlay.
  const stored = (await dbm.getSource(w.noteId))!;
  const edited = { ...stored, content: "未同期の追記", title: "未同期の追記", updatedAt: "2026-12-16T04:00:00.000Z" };
  await dbm.putSourceWithOutboxIfCurrent(edited as never, stored as never);
  assert.equal((await dbm.getSource(w.noteId))?.content, "未同期の追記");
  assert.equal((await overlayEntryOf(w.noteId))?.kind, "deleted", "re-edit never releases the deleted overlay");
  assert.equal((await dbm.getVaultOutboxEntry(`source:${w.noteId}`))?.status, "held");
});

test("unit4-4 marker with unknown unsynced determination: safe side, no auto-apply", async () => {
  const w = await noteWorld("u44d");
  await dbm.clearNoteInvalidationState();
  // noteWorld leaves no sync ledger: determination is unknown.
  putVaultSource(w, markerOf(w));
  const result = await dbm.propagateNoteVaultSource(markerOf(w) as never);
  assert.equal(result.status, "deleted-overlay");
  assert.equal((await dbm.getSource(w.noteId))?.content, "秘密の本文です");
  assert.ok(await dbm.getMemoryObject("u44d-cur"));
});

test("unit4-4 generation overlay: old generation stops before body reflection, new does not leak; apply reflects, releases and sweeps", async () => {
  const w = await noteWorld("u44e");
  await dbm.clearNoteInvalidationState();
  await dbm.setVaultSyncState(`source:${w.noteId}`, w.note.updatedAt);
  const srcEntry0 = await dbm.getVaultOutboxEntry(`source:${w.noteId}`);
  if (srcEntry0) await dbm.putVaultOutboxEntry({ ...srcEntry0, status: "done", heldReason: null } as never);
  const gen2Content = "別端末で書き換えた本文";
  const gen2 = {
    ...w.note, content: gen2Content, title: gen2Content, updatedAt: "2026-12-16T03:00:00.000Z",
    sourceDetail: { format: "note/1", capturedHash: noteSrc.noteContentHash(gen2Content), currentMemoryIds: JSON.stringify(["u44e-gen2"]) },
  };
  putVaultSource(w, gen2);
  const light = await classify(w.root);
  assert.equal((await dbm.getSource(w.noteId))?.content, "秘密の本文です", "body not yet reflected");
  assert.equal((await overlayEntryOf(w.noteId))?.kind, "superseded");
  const usable = await usableNoteIds();
  assert.equal(usable.has("u44e-cur"), false, "old generation suspended by subtraction only");
  assert.equal(usable.has("u44e-gen2"), false, "new generation not enabled before body reflection");
  assert.ok(await dbm.getMemoryObject("u44e-cur"), "suspension is reversible: nothing deleted yet");
  const outcome = await vaultMod.applyVaultLightCheckCandidates(w.root, light.records, light.localSnapshots);
  assert.equal(outcome.timedOut, false);
  assert.equal((await dbm.getSource(w.noteId))?.content, gen2Content, "body reflected by apply");
  assert.equal(await overlayEntryOf(w.noteId), undefined, "overlay released on Source-state determination");
  assert.equal(await dbm.getMemoryObject("u44e-cur"), undefined, "out-of-current-set local Memory swept");
  const swept = await dbm.getTombstone("memory", "u44e-cur");
  assert.equal(swept?.noteCleanup, true);
  assert.equal(swept?.vault, "kept", "unknown/losing Vault copy is not deleted in v1");
  assert.ok(hasId(w.v.snapshot()[w.dayPath], "u44e-cur"), "Vault copy remains, suspended");
  assert.ok(await dbm.getMemoryObject("u44e-other"));
});

test("unit4-4 parallel Capture losing generation: suspended, never deleted, Vault copy kept", async () => {
  const w = await noteWorld("u44f");
  await dbm.clearNoteInvalidationState();
  // Local generation B (unsynced), Vault generation A captured later wins.
  const localB = {
    ...w.note, content: "端末Bの本文", title: "端末Bの本文", updatedAt: "2026-12-16T02:00:00.000Z",
    sourceDetail: { format: "note/1", capturedHash: noteSrc.noteContentHash("端末Bの本文"), currentMemoryIds: JSON.stringify(["u44f-cur"]) },
  };
  await dbm.putSourceWithOutbox(localB as never);
  const vaultA = {
    ...w.note, content: "端末Aの本文", title: "端末Aの本文", updatedAt: "2026-12-16T03:00:00.000Z",
    sourceDetail: { format: "note/1", capturedHash: noteSrc.noteContentHash("端末Aの本文"), currentMemoryIds: JSON.stringify(["u44f-a"]) },
  };
  const result = await dbm.propagateNoteVaultSource(vaultA as never);
  assert.equal(result.status, "superseded-overlay");
  assert.equal((await dbm.getSource(w.noteId))?.content, "端末Bの本文", "losing body retained");
  assert.ok(await dbm.getMemoryObject("u44f-cur"), "losing generation retained, not deleted");
  assert.equal((await usableNoteIds()).has("u44f-cur"), false, "but suspended");
  assert.equal(await dbm.getTombstone("memory", "u44f-cur"), undefined);
});

test("unit4-4 overlay derivation guards: uncaptured/unknown Vault state makes no overlay; stale classification does not overwrite", async () => {
  const w = await noteWorld("u44g");
  await dbm.clearNoteInvalidationState();
  const uncaptured = { ...w.note, content: "未捕捉の本文", updatedAt: "2026-12-16T03:00:00.000Z", sourceDetail: { format: "note/1" } };
  assert.equal((await dbm.propagateNoteVaultSource(uncaptured as never)).status, "no-overlay");
  const unknown = { ...w.note, content: "状態不明の本文", updatedAt: "2026-12-16T03:00:00.000Z", sourceDetail: { format: "note/1", capturedHash: 42, currentMemoryIds: "not-json" } };
  assert.equal((await dbm.propagateNoteVaultSource(unknown as never)).status, "no-overlay");
  assert.equal(await overlayEntryOf(w.noteId), undefined);
  const newer = {
    ...w.note, content: "新しい世代", title: "新しい世代", updatedAt: "2026-12-16T05:00:00.000Z",
    sourceDetail: { format: "note/1", capturedHash: noteSrc.noteContentHash("新しい世代"), currentMemoryIds: JSON.stringify(["u44g-new"]) },
  };
  assert.equal((await dbm.propagateNoteVaultSource(newer as never)).status, "superseded-overlay");
  const stale = {
    ...w.note, content: "古い世代", title: "古い世代", updatedAt: "2026-12-16T04:00:00.000Z",
    sourceDetail: { format: "note/1", capturedHash: noteSrc.noteContentHash("古い世代"), currentMemoryIds: JSON.stringify(["u44g-old"]) },
  };
  await dbm.propagateNoteVaultSource(stale as never);
  const entry = await overlayEntryOf(w.noteId);
  assert.equal(entry?.kind, "superseded");
  assert.deepEqual(entry?.kind === "superseded" ? entry.currentMemoryIds : null, ["u44g-new"], "stale classification kept the newer overlay");
});

test("unit4-4 restore sweep: marker and new generation restore as Sources; marker-derived / out-of-set Memories swept with tombstones", async () => {
  const w = await noteWorld("u44h");
  await dbm.clearNoteInvalidationState();
  const emptyDevice = (() => {
    const state = fakeIdb.__captureFakeIdbDeviceState("tsumugi");
    for (const store of ["sources", "memoryObjects", "vaultOutbox", "vaultSyncState"]) state.get(store)?.clear();
    return state;
  })();
  // Vault holds the marker plus derived/other Memories.
  putVaultSource(w, markerOf(w));
  fakeIdb.__applyFakeIdbDeviceState("tsumugi", emptyDevice);
  const { result } = await vaultRestoreMod.restoreMissingRecordsFromVault(w.root);
  assert.equal(noteSrc.isNoteDeletionMarker(await dbm.getSource(w.noteId)), true, "marker restored as a normal Source");
  assert.equal(await dbm.getMemoryObject("u44h-cur"), undefined, "marker-derived Memory swept");
  assert.equal(await dbm.getMemoryObject("u44h-vault-only"), undefined);
  assert.ok(await dbm.getMemoryObject("u44h-other"), "other Memory restored and kept");
  assert.ok(result.sweptNoteMemories >= 2);
  assert.ok(await dbm.getTombstone("memory", "u44h-cur"), "sweep leaves tombstones");
  assert.equal((await noteTombstoneOf(w.noteId)).cascade, true);

  const w2 = await noteWorld("u44i");
  await dbm.clearNoteInvalidationState();
  const gen2Content = "移行先で見る新しい本文";
  const gen2 = {
    ...w2.note, content: gen2Content, title: gen2Content, updatedAt: "2026-12-16T03:00:00.000Z",
    sourceDetail: { format: "note/1", capturedHash: noteSrc.noteContentHash(gen2Content), currentMemoryIds: JSON.stringify(["u44i-gen2"]) },
  };
  putVaultSource(w2, gen2);
  const dayNow = w2.v.snapshot()[w2.dayPath];
  w2.v.put(w2.dayPath, dayNow + "\n<!-- tsumugi:entry -->\n\n" + md.memoryObjectToMarkdown(noteMem("u44i-gen2", w2.noteId)));
  const empty2 = (() => {
    const state = fakeIdb.__captureFakeIdbDeviceState("tsumugi");
    for (const store of ["sources", "memoryObjects", "vaultOutbox", "vaultSyncState"]) state.get(store)?.clear();
    return state;
  })();
  fakeIdb.__applyFakeIdbDeviceState("tsumugi", empty2);
  const restored = await vaultRestoreMod.restoreMissingRecordsFromVault(w2.root);
  assert.equal((await dbm.getSource(w2.noteId))?.content, gen2Content, "new generation restored as a normal Source");
  assert.ok(await dbm.getMemoryObject("u44i-gen2"), "current-set Memory kept");
  assert.equal(await dbm.getMemoryObject("u44i-cur"), undefined, "out-of-current-set Memory swept");
  assert.ok(restored.result.sweptNoteMemories >= 1);
  assert.equal((await usableNoteIds()).has("u44i-gen2"), true);
});

test("unit4-4 re-projection prevention: a device that imported the marker cannot re-project the old body or derived Memories", async () => {
  const w = await noteWorld("u44j");
  await dbm.clearNoteInvalidationState();
  await dbm.setVaultSyncState(`source:${w.noteId}`, w.note.updatedAt);
  putVaultSource(w, markerOf(w));
  await classify(w.root);
  assert.equal(noteSrc.isNoteDeletionMarker(await dbm.getSource(w.noteId)), true);
  await assert.rejects(() => dbm.putSourceWithOutbox({ ...w.note, updatedAt: "2026-12-16T06:00:00.000Z" } as never), "old body write refused");
  await assert.rejects(() => dbm.putMemoryObjectWithOutbox(noteMem("u44j-cur", w.noteId)), "derived Memory write refused");
  const auto = await flow.autoResumeNoteDeletions(w.access);
  assert.ok(auto.resumed >= 0);
  const final = w.v.snapshot();
  assert.equal(noteSrc.isNoteDeletionMarker(md.parseSourceMarkdown(final[w.sourcePath])), true, "Vault Source stays the marker");
  assert.ok(!final[w.sourcePath].includes("秘密の本文"));
});

test("unit4-4 same-Vault reconnect keeps overlay; another Vault never receives it", async () => {
  const w = await noteWorld("u44k");
  await dbm.clearNoteInvalidationState();
  await dbm.recordNoteOverlay(w.noteId, { kind: "deleted", deletedAt: "2026-12-16T03:00:00.000Z", vaultUpdatedAt: "2026-12-16T03:00:00.000Z" });
  assert.equal((await usableNoteIds()).has("u44k-cur"), false);
  const epoch = await dbm.getActiveVaultEpoch();
  // Switch identity to another Vault: overlay must not apply there.
  await dbm.putVaultIdentityRecord({ id: "current", vaultId: "someone-else-vault", activeVaultEpoch: epoch, registryGeneration: null, pairedAt: T } as never);
  const snapOther = await dbm.readNoteInvalidationSnapshot();
  const { applicableOverlayEntry } = require(path.join(OUT, "lib/noteInvalidation.js")) as typeof import("../noteInvalidation");
  assert.equal(applicableOverlayEntry(snapOther.overlay, snapOther.vaultId, w.noteId), undefined, "no misapplication to another Vault");
  // Reconnect the same Vault (epoch may have advanced): overlay retained.
  await dbm.putVaultIdentityRecord({ id: "current", vaultId: w.vaultId, activeVaultEpoch: epoch + 1, registryGeneration: null, pairedAt: T } as never);
  const snapBack = await dbm.readNoteInvalidationSnapshot();
  assert.equal(applicableOverlayEntry(snapBack.overlay, snapBack.vaultId, w.noteId)?.kind, "deleted", "same-Vault reconnect retains overlay");
  assert.equal((await usableNoteIds()).has("u44k-cur"), false);
});

test("unit4-4 marker presence check: marker / body / absent are distinguished for 「保存先を確認」", async () => {
  const w = await noteWorld("u44l");
  assert.equal(await life.checkNoteDeletionMarkerInVault(w.root, w.noteId), "body");
  putVaultSource(w, markerOf(w));
  assert.equal(await life.checkNoteDeletionMarkerInVault(w.root, w.noteId), "marker");
  assert.equal(await life.checkNoteDeletionMarkerInVault(w.root, "u44l-absent-note"), "absent");
});
