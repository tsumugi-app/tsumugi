/**
 * 新保存基盤 Phase 3-1（DB基盤）の回帰テスト。
 *
 * 対象：vaultOutbox / vaultIdentity / migrationJournal の各storeと、
 * `putConversationWithOutbox`等のatomic transaction API（Invariant 1/2）。
 * 実IndexedDBは使わない（`fakeIdb.ts`——同一transaction内のstaged writeが、
 * いずれかのstoreへの書き込み失敗でtransaction全体としてrollbackされることまで
 * 再現する最小限のフェイク）を、Module._loadで`require("idb")`へ差し替えて使う。
 *
 * 実行方法：`npm run test:save-foundation`
 * （`tsc -p tsconfig.save-foundation.json && node --test .test-out/lib/db.foundation.test.js`）。
 */
/* eslint-disable @typescript-eslint/no-require-imports */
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
const ev = async (id: string) => { const e = (await dbMod.getVaultOutboxEntry(id))!; const rec = e.recordType === "conversation" ? await dbMod.getConversation(e.recordId) : e.recordType === "source" ? await dbMod.getSource(e.recordId) : await dbMod.getMemoryObject(e.recordId); return { vaultCopyVerified: true as const, seenOutboxUpdatedAt: e.updatedAt, seenRecordUpdatedAt: rec?.updatedAt ?? e.recordUpdatedAt }; };
const fakeIdbMod = require(path.join(OUT, "lib/fakeIdb.js")) as { __failNextPutOn: (dbName: string, storeName: string) => void };

type Conversation = import("./types").Conversation;
type MemoryObject = import("./types").MemoryObject;
type Source = import("./types").Source;

const T = "2026-01-01T00:00:00.000Z";
const meta = { id: "meta", source: "ai-capture" as const, schemaVersion: "0.1", createdAt: T, updatedAt: T };

function conversation(id: string, updatedAt: string = T): Conversation {
  return {
    id, persona: "companion", status: "captured", startedAt: T, endedAt: T, createdAt: T, updatedAt,
    turns: [{ role: "user", content: "テスト発言", timestamp: T }], memoryObjectIds: [],
    metadata: { ...meta },
  } as Conversation;
}
function memory(id: string, updatedAt: string = T): MemoryObject {
  return {
    id, date: T, content: "内容", summary: "要約", types: ["event"], conversationId: "c1", keywords: [],
    links: [], themeIds: [], personIds: [], emotionIds: [], goalIds: [], ideaIds: [], eventIds: [],
    createdAt: T, updatedAt, metadata: { ...meta },
  } as MemoryObject;
}
function source(id: string, updatedAt: string = T): Source {
  return { id, title: "素材", content: "素材本文", createdAt: T, updatedAt, sourceType: "note" } as Source;
}

// ===========================================================================
// Invariant 1 / 2：canonical writeとoutbox upsertの同一transaction atomicity
// ===========================================================================

test("putConversationWithOutbox：canonical write成功時、outbox entryも同時に作られる（必ずVault projection対象になる）", async () => {
  const c = conversation("c-basic-1");
  const entry = await dbMod.putConversationWithOutbox(c);
  assert.equal(entry.recordType, "conversation");
  assert.equal(entry.recordId, "c-basic-1");
  assert.equal(entry.status, "pending");
  const stored = await dbMod.getConversation("c-basic-1");
  assert.ok(stored, "canonical recordがIndexedDBへ保存されている");
  const outboxEntry = await dbMod.getVaultOutboxEntry("conversation:c-basic-1");
  assert.ok(outboxEntry, "outbox entryが同時に作られている");
  assert.equal(outboxEntry!.recordUpdatedAt, c.updatedAt);
});

test("Invariant 1/2：vaultOutbox側のput失敗時、canonical record側も一切反映されない（同一transactionのatomicity）", async () => {
  const id = "c-atomic-fail-outbox";
  fakeIdbMod.__failNextPutOn("tsumugi", "vaultOutbox");
  await assert.rejects(dbMod.putConversationWithOutbox(conversation(id)));
  const stored = await dbMod.getConversation(id);
  assert.equal(stored, undefined, "outbox側が失敗した以上、canonical recordも書き込まれていてはいけない");
  const outboxEntry = await dbMod.getVaultOutboxEntry(`conversation:${id}`);
  assert.equal(outboxEntry, undefined);
});

test("Invariant 1/2：canonical record側のput失敗時、outbox側も一切反映されない（逆方向のatomicity）", async () => {
  const id = "c-atomic-fail-canonical";
  fakeIdbMod.__failNextPutOn("tsumugi", "conversations");
  await assert.rejects(dbMod.putConversationWithOutbox(conversation(id)));
  const stored = await dbMod.getConversation(id);
  assert.equal(stored, undefined);
  const outboxEntry = await dbMod.getVaultOutboxEntry(`conversation:${id}`);
  assert.equal(outboxEntry, undefined, "canonical側が失敗した以上、outbox entryが先行して残っていてはいけない");
});

test("putConversationWithOutbox：同一updatedAtでの再書き込みは、既存entryの進捗を維持する（buildOutboxEntryForUpdateの結線確認）", async () => {
  const id = "c-same-version";
  const first = await dbMod.putConversationWithOutbox(conversation(id));
  await dbMod.putVaultOutboxEntry({ ...first, steps: { ...first.steps, markdown: "done" }, status: "pending" });
  const second = await dbMod.putConversationWithOutbox(conversation(id)); // 同じupdatedAt
  assert.equal(second.steps.markdown, "done", "同一versionへの再書き込みでは進捗を巻き戻さない");
});

test("putConversationWithOutbox：updatedAtが進めば、既存entryがdoneでも必ずpendingへ戻す（Assistant応答追加後の再projection相当）", async () => {
  const id = "c-updated-version";
  const first = await dbMod.putConversationWithOutbox(conversation(id, "2026-01-01T00:00:00.000Z"));
  await dbMod.putVaultOutboxEntry({
    ...first,
    steps: { markdown: "done", registry: "done", history: "done", index: "done", ledger: "done" },
    status: "done",
  });
  const second = await dbMod.putConversationWithOutbox(conversation(id, "2026-01-01T01:00:00.000Z"));
  assert.equal(second.status, "pending");
  assert.equal(second.steps.markdown, "pending", "『conversation-turn-durable』のようなprojection不要状態は作らない");
});

test("putMemoryObjectWithOutbox：recordTypeにmemory/reflectionを指定でき、それぞれ別のoutbox entryになる", async () => {
  const m = memory("m-dual-1");
  const entryAsMemory = await dbMod.putMemoryObjectWithOutbox(m, "memory");
  assert.equal(entryAsMemory.recordType, "memory");
  const r = memory("r-dual-1");
  const entryAsReflection = await dbMod.putMemoryObjectWithOutbox(r, "reflection");
  assert.equal(entryAsReflection.recordType, "reflection");
});

test("putSourceWithOutbox：canonical writeとoutbox entryが同時に作られる", async () => {
  const s = source("s-basic-1");
  const entry = await dbMod.putSourceWithOutbox(s);
  assert.equal(entry.recordType, "source");
  const stored = await dbMod.getSource("s-basic-1");
  assert.ok(stored);
});

// ===========================================================================
// outbox：pending index
// ===========================================================================

test("getPendingVaultOutboxEntries：status:pendingのentryだけを返す（起動時reconcileが全件走査せずに済むための索引）", async () => {
  const pendingId = "c-pending-query-1";
  await dbMod.putConversationWithOutbox(conversation(pendingId));
  const doneId = "c-pending-query-2";
  const doneEntry = await dbMod.putConversationWithOutbox(conversation(doneId));
  await dbMod.putVaultOutboxEntry({ ...doneEntry, status: "done" });

  const pending = await dbMod.getPendingVaultOutboxEntries();
  const ids = pending.map((e) => e.id);
  assert.ok(ids.includes(`conversation:${pendingId}`));
  assert.ok(!ids.includes(`conversation:${doneId}`), "doneになったentryはpending一覧に出ない");
});

test("deleteVaultOutboxEntry：entryを削除できる", async () => {
  const id = "c-delete-1";
  await dbMod.putConversationWithOutbox(conversation(id));
  await dbMod.deleteVaultOutboxEntry(`conversation:${id}`);
  assert.equal(await dbMod.getVaultOutboxEntry(`conversation:${id}`), undefined);
});

// ===========================================================================
// vaultIdentity
// ===========================================================================

test("vaultIdentity：CRUDのround-trip（未ペア状態から開始する）", async () => {
  assert.equal(await dbMod.getVaultIdentityRecord(), undefined, "初期状態はまだ何も保存されていない");
  const record = { id: "current" as const, vaultId: "vault-abc", activeVaultEpoch: 3, registryGeneration: "gen-1", pairedAt: T, pendingCandidateVaultId: null, updatedAt: T };
  await dbMod.putVaultIdentityRecord(record);
  const stored = await dbMod.getVaultIdentityRecord();
  assert.deepEqual(stored, record);
});

// ===========================================================================
// migrationJournal
// ===========================================================================

test("migrationJournal：CRUDと、status:pendingでの絞り込み", async () => {
  const pendingEntry = { id: "conversation:c1:2", recordType: "conversation", recordId: "c1", fromVersion: "1", toVersion: "2", status: "pending" as const, createdAt: T, updatedAt: T };
  const doneEntry = { id: "conversation:c2:2", recordType: "conversation", recordId: "c2", fromVersion: "1", toVersion: "2", status: "done" as const, createdAt: T, updatedAt: T };
  await dbMod.putMigrationJournalEntry(pendingEntry);
  await dbMod.putMigrationJournalEntry(doneEntry);
  assert.deepEqual(await dbMod.getMigrationJournalEntry("conversation:c1:2"), pendingEntry);
  const pending = await dbMod.getPendingMigrationJournalEntries();
  const ids = pending.map((e) => e.id);
  assert.ok(ids.includes("conversation:c1:2"));
  assert.ok(!ids.includes("conversation:c2:2"));
});

// ===========================================================================
// 既存保存経路への影響が無いこと
// ===========================================================================

test("既存のputConversation（新基盤を経由しない従来の保存関数）は、outbox entryを一切作らない", async () => {
  const id = "c-legacy-path-untouched";
  await dbMod.putConversation(conversation(id));
  const stored = await dbMod.getConversation(id);
  assert.ok(stored, "従来の保存経路は変わらず機能する");
  const outboxEntry = await dbMod.getVaultOutboxEntry(`conversation:${id}`);
  assert.equal(outboxEntry, undefined, "新基盤（outbox）はまだどの既存経路にも結線されていない");
});

test("既存のputConversationAndMarkSynced（Vault resync applyの既存atomic API）も、新基盤とは無関係に動作する", async () => {
  const id = "c-legacy-sync-untouched";
  await dbMod.putConversationAndMarkSynced(conversation(id), `conversation:${id}`);
  const outboxEntry = await dbMod.getVaultOutboxEntry(`conversation:${id}`);
  assert.equal(outboxEntry, undefined);
});

// ===========================================================================
// Phase 3-2：User turn即時canonical保存（handleSend、ChatScreen.tsx）のfailure
// injection test。ここではdb.tsのAPI（`putConversationWithOutbox`）を直接検証する。
// handleSend自体（React componentのclosure・fetch・streaming）はNode環境の
// node:testから直接実行できないため、「Gemini requestより前に必ずawaitされる」
// という順序自体はChatScreen.tsxのコード自体（`await putConversationWithOutbox(updated)`
// が`fetch("/api/chat", ...)`より前の行にあること）で担保し、ここではその
// `putConversationWithOutbox`が実際に何を保証するか（A/B/C/D-E相当/G/H/I）を検証する。
// ===========================================================================

test("Phase3-2 A：canonical write成功＋outbox write成功 → Gemini requestを開始してよい状態になる", async () => {
  const id = "c-32-a";
  const entry = await dbMod.putConversationWithOutbox(conversation(id));
  assert.ok(await dbMod.getConversation(id), "User turnがcanonicalとして読み出せる");
  assert.ok(await dbMod.getVaultOutboxEntry(entry.id), "outbox entryも存在する＝Gemini requestを開始してよい");
});

test("Phase3-2 B：canonical write失敗 → outboxも作られない → Gemini requestを開始してはいけない状態のまま", async () => {
  const id = "c-32-b";
  fakeIdbMod.__failNextPutOn("tsumugi", "conversations");
  await assert.rejects(dbMod.putConversationWithOutbox(conversation(id)));
  assert.equal(await dbMod.getConversation(id), undefined);
  assert.equal(await dbMod.getVaultOutboxEntry(`conversation:${id}`), undefined, "outboxも無い＝呼び出し元はGeminiへ進んではいけないと判断できる");
});

test("Phase3-2 C：outbox write失敗 → transaction rollback → canonicalも残らない → Gemini requestを開始してはいけない状態のまま", async () => {
  const id = "c-32-c";
  fakeIdbMod.__failNextPutOn("tsumugi", "vaultOutbox");
  await assert.rejects(dbMod.putConversationWithOutbox(conversation(id)));
  assert.equal(await dbMod.getConversation(id), undefined, "outbox側の失敗でcanonicalだけ残る、という中間状態を作らない");
});

test("Phase3-2 D/E：canonical+outbox成功直後の状態は、そのままreload（＝読み直し）しても失われない（durabilityの直接確認）", async () => {
  const id = "c-32-d-e";
  const c = conversation(id, "2026-02-01T09:00:00.000Z"); // User turnだけのConversation（Assistant turnはまだ無い）
  await dbMod.putConversationWithOutbox(c);
  // 「Gemini request直前/中にSafari/PWAが終了した」を、プロセスを再現する代わりに、
  // 別の（新しい）呼び出しとして同じ値を読み直すことでシミュレートする——
  // put()がresolveした時点でIndexedDBには既にcommit済みであるという前提のもと、
  // 「読み直しても同じUser turnが得られる」ことが、durableに残っていることの直接証拠になる。
  const reloaded = await dbMod.getConversation(id);
  assert.ok(reloaded);
  assert.equal(reloaded!.turns.length, 1);
  assert.equal(reloaded!.turns[0].role, "user");
  const reloadedOutbox = await dbMod.getVaultOutboxEntry(`conversation:${id}`);
  assert.ok(reloadedOutbox, "outbox pendingも残っている");
  assert.equal(reloadedOutbox!.status, "pending");
});

test("Phase3-2 G：Assistant応答成功後、同一Conversation IDのままoutboxが最新recordUpdatedAtでpendingへ進む", async () => {
  const id = "c-32-g";
  const userOnly = conversation(id, "2026-02-01T09:00:00.000Z");
  const userEntry = await dbMod.putConversationWithOutbox(userOnly);
  await dbMod.putVaultOutboxEntry({ ...userEntry, steps: { markdown: "done", registry: "done", history: "done", index: "done", ledger: "done" }, status: "done" });

  const withAssistant: Conversation = { ...userOnly, turns: [...userOnly.turns, { role: "ai", content: "返信", timestamp: "2026-02-01T09:00:05.000Z" }], updatedAt: "2026-02-01T09:00:05.000Z" };
  const assistantEntry = await dbMod.putConversationWithOutbox(withAssistant);

  assert.equal(assistantEntry.id, userEntry.id, "別ConversationのIDを作らない（同一ID）");
  assert.equal(assistantEntry.recordUpdatedAt, "2026-02-01T09:00:05.000Z");
  assert.equal(assistantEntry.status, "pending", "doneだった進捗も、Assistant turn追加という新しいcanonical更新で必ずpendingへ戻る");
  const stored = await dbMod.getConversation(id);
  assert.equal(stored!.turns.length, 2, "User turnとAssistant turnの両方が同じConversationに残る（重複Conversationを作らない）");
});

test("Phase3-2 H：Assistant canonical update失敗でも、直前に確定していたUser turnは失われない", async () => {
  const id = "c-32-h";
  const userOnly = conversation(id, "2026-02-01T09:00:00.000Z");
  await dbMod.putConversationWithOutbox(userOnly);

  const withAssistant: Conversation = { ...userOnly, turns: [...userOnly.turns, { role: "ai", content: "返信", timestamp: "2026-02-01T09:00:05.000Z" }], updatedAt: "2026-02-01T09:00:05.000Z" };
  fakeIdbMod.__failNextPutOn("tsumugi", "vaultOutbox");
  await assert.rejects(dbMod.putConversationWithOutbox(withAssistant));

  const stored = await dbMod.getConversation(id);
  assert.ok(stored, "Conversation自体が消えていない");
  assert.equal(stored!.turns.length, 1, "失敗したAssistant更新は反映されないが、直前のUser turnはそのまま残る");
  assert.equal(stored!.turns[0].role, "user");
});

test("Phase3-2 I：同じUser turn（同一id・同一updatedAt）でputConversationWithOutboxを2回呼んでも、重複や進捗の巻き戻りが起きない（冪等）", async () => {
  const id = "c-32-i";
  const c = conversation(id, "2026-02-01T09:00:00.000Z");
  const first = await dbMod.putConversationWithOutbox(c);
  await dbMod.putVaultOutboxEntry({ ...first, steps: { ...first.steps, markdown: "done" } });
  const second = await dbMod.putConversationWithOutbox(c); // 全く同じConversationで再度呼ぶ（誤った再試行を模す）
  const stored = await dbMod.getConversation(id);
  assert.equal(stored!.turns.length, 1, "turnsが重複していない");
  assert.equal(second.steps.markdown, "done", "同一updatedAtへの再書き込みでは、既に進んだ進捗を巻き戻さない（不要な再projectionを増やさない）");
});

test("Phase3-2 J（データ層側）：Assistant turn追加前にIndexedDBを読み直すと、closure snapshotより新しい値が既にあればそちらが得られる", async () => {
  const id = "c-32-j";
  const original = conversation(id, "2026-02-01T09:00:00.000Z");
  await dbMod.putConversationWithOutbox(original);
  // fetch開始時点のclosure snapshot（`original`相当）を保持している間に、IndexedDB側は
  // 別途さらに先へ進んでいた、という状況を模する（例：同タブの別処理が更新した等）。
  const advanced: Conversation = { ...original, metadata: { ...original.metadata }, updatedAt: "2026-02-01T09:00:03.000Z" };
  await dbMod.putConversationWithOutbox(advanced);
  // handleSendのAssistant turn追加処理が行うのと同じ再読み込みを行う。
  const latest = await dbMod.getConversation(id);
  assert.ok(latest);
  assert.ok(latest!.updatedAt > original.updatedAt, "古いclosure snapshotより新しい値が読み直しで得られる＝古いsnapshotで上書きする経路を回避できる");
});

const testLink = (id: string, a: string, b: string): import("./types").Link => ({ id, sourceId: a, targetId: b, axis: "theme", reason: "reason", strength: 0.8, contrast: false, createdBy: "ai-inference", createdAt: "2026-01-02T00:00:00.000Z" });
for (const caller of ["revisitPrompt", "topPrompt"]) test(`${caller}: atomic auxiliary patch retains latest links/version`, async () => {
  const m = memory(`patch-${caller}`); m.links = [testLink("l",m.id,"other")]; m.updatedAt = "2026-01-02T00:00:00.000Z";
  await dbMod.putMemoryObject(m);
  const latest = await dbMod.updateMemoryRevisitPrompt(m.id,"question");
  assert.deepEqual(latest, { ...m, revisitPrompt: "question" });
  assert.deepEqual(await dbMod.getMemoryObject(m.id), latest);
});
test("auxiliary patch never recreates deleted Memory", async () => { assert.equal(await dbMod.updateMemoryRevisitPrompt("absent-patch","question"), undefined); });
test("Connect latest endpoints + outbox atomic success", async () => {
  const a = memory("connect-a"), b = memory("connect-b"); a.revisitPrompt = "keep";
  await dbMod.putMemoryObject(a); await dbMod.putMemoryObject(b);
  const link = testLink("atomic-link",a.id,b.id);
  const result = await dbMod.addMemoryLinkDurably(link);
  assert.equal(result.length,2);
  for (const m of result) { assert.deepEqual(m.links,[link]); assert.equal((await dbMod.getVaultOutboxEntry(`memory:${m.id}`))!.recordUpdatedAt,m.updatedAt); }
  assert.equal(result[0].revisitPrompt,"keep");
});
test("Connect outbox failure rolls back BOTH endpoint Memories", async () => {
  const a = memory("connect-fail-a"), b = memory("connect-fail-b"); await dbMod.putMemoryObject(a); await dbMod.putMemoryObject(b);
  fakeIdbMod.__failNextPutOn("tsumugi","vaultOutbox");
  await assert.rejects(dbMod.addMemoryLinkDurably(testLink("fail-link",a.id,b.id)));
  assert.deepEqual(await dbMod.getMemoryObject(a.id),a); assert.deepEqual(await dbMod.getMemoryObject(b.id),b);
});
test("Connect missing endpoint never recreates it or changes the survivor", async () => {
  const a = memory("connect-survivor"); await dbMod.putMemoryObject(a);
  assert.deepEqual(await dbMod.addMemoryLinkDurably(testLink("missing-link",a.id,"absent")),[]);
  assert.deepEqual(await dbMod.getMemoryObject(a.id),a); assert.equal(await dbMod.getMemoryObject("absent"),undefined);
});
test("Link repair canonical + pending outbox atomicity and field scope", async () => {
  const before = memory("repair-db"), other = memory("repair-other"), link = testLink("repair-link",before.id,other.id);
  other.links = [link]; const after = { ...before, links:[link], updatedAt:link.createdAt };
  await dbMod.putMemoryObject(before); await dbMod.putMemoryObject(other);
  const expected = [dbMod.memoryRepairExpectation(before,after,await dbMod.readMemoryRepairStorage(before.id),T)];
  fakeIdbMod.__failNextPutOn("tsumugi","vaultOutbox");
  await assert.rejects(dbMod.commitMemoryLinkRestoration([{before,after}],[other],T,false,expected));
  assert.deepEqual(await dbMod.getMemoryObject(before.id),before);
  await dbMod.commitMemoryLinkRestoration([{before,after}],[other],T,false,expected);
  assert.deepEqual(await dbMod.getMemoryObject(before.id),after);
  assert.equal((await dbMod.getVaultOutboxEntry(`memory:${before.id}`))!.status,"pending");
  await dbMod.commitMemoryLinkRestoration([{before,after}],[other],T,true,expected);
  assert.equal((await dbMod.getVaultOutboxEntry(`memory:${before.id}`))!.status,"done");
  assert.equal(await dbMod.getVaultSyncState(`memory:${before.id}`),after.updatedAt);
  await assert.rejects(dbMod.commitMemoryLinkRestoration([{before,after:{...after,content:"changed"}}],[other],T,false,expected));
});

test("memoryRepairScopeOk: links/updatedAt, plus metadata.sourceType only when absent and equal to inferSourceType(source)", () => {
  const base = memory("scope-1"); const { sourceType: _omit, ...metadata } = base.metadata as unknown as Record<string, unknown>; void _omit;
  const legacy = { ...base, metadata } as unknown as MemoryObject;
  const links = { ...legacy, links: [testLink("scope-l", "scope-1", "scope-2")], updatedAt: "2026-02-09T00:00:00.000Z" };
  assert.equal(dbMod.memoryRepairScopeOk(legacy, links), true);
  assert.equal(dbMod.memoryRepairScopeOk(legacy, { ...links, metadata: { ...legacy.metadata, sourceType: "chat" } } as MemoryObject), true, "source ai-capture -> chat");
  assert.equal(dbMod.memoryRepairScopeOk(legacy, { ...links, metadata: { ...legacy.metadata, sourceType: "manual" } } as MemoryObject), false, "not the inferred value");
  assert.equal(dbMod.memoryRepairScopeOk({ ...legacy, metadata: { ...legacy.metadata, sourceType: "manual" } } as MemoryObject, { ...links, metadata: { ...legacy.metadata, sourceType: "chat" } } as MemoryObject), false, "an explicit value is never overwritten");
  assert.equal(dbMod.memoryRepairScopeOk(legacy, { ...links, metadata: { ...legacy.metadata, sourceType: "chat", confidence: 0.1 } } as MemoryObject), false, "no other metadata");
  assert.equal(dbMod.memoryRepairScopeOk(legacy, { ...links, summary: "x" }), false);
});


// ===========================================================================
// Storage-layer invariants (root cause of the 2026 Memory contamination: an AI-chosen id overwrote another conversation's Memory).
// ===========================================================================
const fromConversation = (id: string, conversationId: string, updatedAt: string = T): MemoryObject => ({ ...memory(id, updatedAt), conversationId });

test("lineage invariant: NO writer can replace a stored Memory with one from another conversation (the original corruption), and nothing at all is written", async () => {
  await dbMod.putMemoryObject(fromConversation("lin-1", "conv-A"));
  const stolen = { ...fromConversation("lin-1", "conv-B", "2026-02-01T00:00:00.000Z"), content: "another conversation's content", summary: "another summary" };
  await assert.rejects(() => dbMod.putMemoryObject(stolen), (e: Error) => e.name === "MemoryLineageViolationError");
  await assert.rejects(() => dbMod.putMemoryObjectWithOutbox(stolen), (e: Error) => e.name === "MemoryLineageViolationError");
  await assert.rejects(() => dbMod.putMemoryObjectAndMarkSynced(stolen, "memory:lin-1"), (e: Error) => e.name === "MemoryLineageViolationError");
  await assert.rejects(() => dbMod.restoreMemoryObjectIfNotNewer(stolen), (e: Error) => e.name === "MemoryLineageViolationError");
  const kept = await dbMod.getMemoryObject("lin-1");
  assert.equal(kept?.conversationId, "conv-A"); assert.equal(kept?.content, "内容"); assert.equal(kept?.summary, "要約");
  assert.equal(await dbMod.getVaultOutboxEntry("memory:lin-1"), undefined, "the atomic Outbox entry was rolled back with the refused record");
  assert.equal(await dbMod.getVaultSyncState("memory:lin-1"), undefined, "no sync ledger was written for the refused record");
  // a Memory that drops its lineage can not replace one that has it either
  await assert.rejects(() => dbMod.putMemoryObject({ ...memory("lin-1", "2026-03-01T00:00:00.000Z"), conversationId: undefined } as unknown as MemoryObject), (e: Error) => e.name === "MemoryLineageViolationError");
  // the legitimate rewrite (same conversation) and a first write are untouched
  await dbMod.putMemoryObject({ ...fromConversation("lin-1", "conv-A", "2026-04-01T00:00:00.000Z"), content: "edited in its own conversation" });
  assert.equal((await dbMod.getMemoryObject("lin-1"))?.content, "edited in its own conversation");
  await dbMod.putMemoryObjectWithOutbox(fromConversation("lin-2", "conv-B"));
  assert.equal((await dbMod.getMemoryObject("lin-2"))?.conversationId, "conv-B");
});

test("restore from the Vault replaces a stored record only with a strictly newer version IN TIME; older, equal-but-different and unparseable versions keep the local record (conversation, Memory, Source)", async () => {
  const newer = "2026-09-01T00:00:00.000Z", older = "2026-01-01T00:00:00.000Z";
  await dbMod.putConversationWithOutbox({ ...conversation("rc-1", newer), turns: [{ role: "user", content: "local newer", timestamp: newer }] } as Conversation);
  assert.equal(await dbMod.restoreConversationIfNotNewer(conversation("rc-1", older)), "kept-local");
  assert.equal((await dbMod.getConversation("rc-1"))?.turns[0].content, "local newer");
  // same version, different content: a local-only change must survive (kept), never be overwritten
  assert.equal(await dbMod.restoreConversationIfNotNewer({ ...conversation("rc-1", newer), turns: [{ role: "user", content: "same version, other content", timestamp: newer }] } as Conversation), "kept-local");
  assert.equal((await dbMod.getConversation("rc-1"))?.turns[0].content, "local newer");
  assert.equal(await dbMod.restoreConversationIfNotNewer({ ...conversation("rc-1", "2027-01-01T00:00:00.000Z"), turns: [{ role: "user", content: "strictly newer", timestamp: newer }] } as Conversation), "written");
  assert.equal((await dbMod.getConversation("rc-1"))?.turns[0].content, "strictly newer");
  assert.equal(await dbMod.restoreConversationIfNotNewer(conversation("rc-new", older)), "written");   // nothing stored: written
  // timestamps with different UTC offsets are ordered as instants, not as strings
  await dbMod.putConversationWithOutbox(conversation("rc-tz", "2025-12-31T23:30:00-02:00"));          // = 2026-01-01T01:30Z
  assert.equal(await dbMod.restoreConversationIfNotNewer(conversation("rc-tz", "2026-01-01T00:00:00Z")), "kept-local", "00:00Z is OLDER than 01:30Z");
  assert.equal((await dbMod.getConversation("rc-tz"))?.updatedAt, "2025-12-31T23:30:00-02:00");
  // an unparseable timestamp fails closed
  assert.equal(await dbMod.restoreConversationIfNotNewer(conversation("rc-tz", "not-a-time")), "kept-local");
  assert.equal(dbMod.isStrictlyNewerVersion({ updatedAt: "2026-01-01T00:00:00Z" }, { updatedAt: "garbage" }), false);

  await dbMod.putMemoryObject({ ...fromConversation("rm-1", "c1", newer), content: "local newer memory" });
  assert.equal(await dbMod.restoreMemoryObjectIfNotNewer(fromConversation("rm-1", "c1", older)), "kept-local");
  assert.equal(await dbMod.restoreMemoryObjectIfNotNewer({ ...fromConversation("rm-1", "c1", newer), revisitPrompt: undefined, content: "stale vault copy" }), "kept-local", "equal version, different content");
  assert.equal((await dbMod.getMemoryObject("rm-1"))?.content, "local newer memory");
  assert.equal(await dbMod.restoreMemoryObjectIfNotNewer(fromConversation("rm-1", "c1", "2026-12-01T00:00:00.000Z")), "written");

  await dbMod.saveSource({ ...source("rs-1", newer), content: "local newer source" } as Source);
  assert.equal(await dbMod.restoreSourceIfNotNewer(source("rs-1", older)), "kept-local");
  assert.equal((await dbMod.getSource("rs-1"))?.content, "local newer source");
});

test("lost-update protection: an apply computed from an earlier read is refused (nothing written) when the stored record changed meanwhile - even when only a local-only field changed and updatedAt did not", async () => {
  const v1 = fromConversation("cas-1", "c1", "2026-05-01T00:00:00.000Z");
  await dbMod.putMemoryObject(v1);
  const merged = { ...fromConversation("cas-1", "c1", "2026-05-02T00:00:00.000Z"), content: "merged from the Vault" };
  // somebody (a link, a revisit prompt, Capture) changes the record after the merge was computed from v1
  await dbMod.putMemoryObject({ ...v1, updatedAt: "2026-05-03T00:00:00.000Z", content: "changed meanwhile" });
  await assert.rejects(() => dbMod.putMemoryObjectAndMarkSynced(merged, "memory:cas-1", v1), (e: Error) => e.name === "ConcurrentModificationError");
  assert.equal((await dbMod.getMemoryObject("cas-1"))?.content, "changed meanwhile");
  assert.equal(await dbMod.getVaultSyncState("memory:cas-1"), undefined);
  const v2 = (await dbMod.getMemoryObject("cas-1"))!;
  await dbMod.putMemoryObjectAndMarkSynced(merged, "memory:cas-1", v2);     // matches the stored snapshot exactly: written
  assert.equal((await dbMod.getMemoryObject("cas-1"))?.content, "merged from the Vault");
  assert.equal(await dbMod.getVaultSyncState("memory:cas-1"), merged.updatedAt);

  // the revisit-prompt case: the field is added WITHOUT advancing updatedAt, so a version-only check would not notice
  const base = fromConversation("cas-2", "c1", "2026-06-01T00:00:00.000Z");
  await dbMod.putMemoryObject(base);
  const snapshot = (await dbMod.getMemoryObject("cas-2"))!;
  await dbMod.updateMemoryRevisitPrompt("cas-2", "a prompt generated meanwhile");
  assert.equal((await dbMod.getMemoryObject("cas-2"))?.updatedAt, base.updatedAt, "the prompt does not advance updatedAt");
  await assert.rejects(() => dbMod.putMemoryObjectAndMarkSynced({ ...snapshot, content: "stale merge" }, "memory:cas-2", snapshot), (e: Error) => e.name === "ConcurrentModificationError");
  assert.equal((await dbMod.getMemoryObject("cas-2"))?.revisitPrompt, "a prompt generated meanwhile", "the prompt was not lost");

  await dbMod.putConversation(conversation("cas-c", "2026-05-01T00:00:00.000Z"));
  const c1 = (await dbMod.getConversation("cas-c"))!;
  await dbMod.putConversation({ ...conversation("cas-c", "2026-05-03T00:00:00.000Z") });
  await assert.rejects(() => dbMod.putConversationAndMarkSynced(conversation("cas-c", "2026-05-02T00:00:00.000Z"), "conversation:cas-c", c1), (e: Error) => e.name === "ConcurrentModificationError");
  assert.equal((await dbMod.getConversation("cas-c"))?.updatedAt, "2026-05-03T00:00:00.000Z");
});

test("restore ordering uses strict ISO timestamps: impossible calendar dates, bad clocks and loose formats are not orderable (fail closed)", () => {
  assert.equal(dbMod.strictInstantOf("2026-02-30T00:00:00.000Z"), null);
  assert.equal(dbMod.strictInstantOf("2026-13-01T00:00:00Z"), null);
  assert.equal(dbMod.strictInstantOf("2026-01-01T24:00:00Z"), null);
  assert.equal(dbMod.strictInstantOf("2026-01-01 00:00:00Z"), null);
  assert.equal(dbMod.strictInstantOf("2026-01-01"), null);
  assert.equal(dbMod.strictInstantOf("2026-01-01T00:00:00"), null, "no offset: ambiguous");
  assert.equal(dbMod.strictInstantOf("2026-01-01T00:00:00+25:00"), null);
  assert.equal(dbMod.strictInstantOf("2028-02-29T12:00:00.5+09:00"), Date.parse("2028-02-29T12:00:00.5+09:00"));       // real leap day
  assert.equal(dbMod.strictInstantOf("2027-02-29T12:00:00Z"), null, "2027 is not a leap year");
  assert.equal(dbMod.isStrictlyNewerVersion({ updatedAt: "2026-03-01T00:00:00Z" }, { updatedAt: "2026-02-30T00:00:00.000Z" }), false);
  assert.equal(dbMod.isStrictlyNewerVersion({ updatedAt: "2026-01-01T00:00:00Z" }, { updatedAt: "2026-01-01T00:00:01Z" }), true);
});

test("the historical Capture bug at the storage API: content produced by conversation B, built by spreading a stored Memory of conversation A (so the copied lineage still says A), is refused", async () => {
  await dbMod.putCapturedMemoryWithOutbox(fromConversation("hist-1", "conv-A"), "conv-A");                  // A's own Memory, saved by A's Capture
  const original = (await dbMod.getMemoryObject("hist-1"))!;
  // what the buggy code effectively did in conversation B: spread the stored Memory, replace the content with text derived from B
  const overwrite = { ...original, content: "text derived from conversation B", summary: "summary from B", keywords: ["B"], updatedAt: "2026-02-01T00:00:00.000Z" };
  await assert.rejects(() => dbMod.putCapturedMemoryWithOutbox(overwrite, "conv-B"), (e: Error) => e.name === "MemoryLineageViolationError");
  const kept = (await dbMod.getMemoryObject("hist-1"))!;
  assert.equal(kept.content, original.content); assert.equal(kept.summary, original.summary); assert.equal(kept.conversationId, "conv-A");
  assert.equal((await dbMod.getVaultOutboxEntry("memory:hist-1"))?.recordUpdatedAt, original.updatedAt, "the Outbox entry was not replaced either");
  // the legitimate paths: A updates its own Memory; B saves a NEW Memory under its own lineage
  await dbMod.putCapturedMemoryWithOutbox({ ...original, content: "A edited its own", updatedAt: "2026-03-01T00:00:00.000Z" }, "conv-A");
  assert.equal((await dbMod.getMemoryObject("hist-1"))?.content, "A edited its own");
  await dbMod.putCapturedMemoryWithOutbox(fromConversation("hist-2", "conv-B"), "conv-B");
  assert.equal((await dbMod.getMemoryObject("hist-2"))?.conversationId, "conv-B");
  // a record whose lineage does not match the producing conversation can not be saved at all
  await assert.rejects(() => dbMod.putCapturedMemoryWithOutbox(fromConversation("hist-3", "conv-A"), "conv-B"), (e: Error) => e.name === "MemoryLineageViolationError");
  assert.equal(await dbMod.getMemoryObject("hist-3"), undefined);
});

// ===========================================================================
// Data lifecycle: user deletion, tombstones, resurrection guards, stuck-entry resolution.
// ===========================================================================
const mkLink = (id: string, a: string, b: string) => ({ id, sourceId: a, targetId: b, axis: "theme", reason: "r", contrast: false, strength: 0.5, createdBy: "ai-inference", createdAt: T }) as unknown as MemoryObject["links"][number];
async function seedWorldForDelete(prefix: string) {
  const A = `${prefix}-A`, B = `${prefix}-B`, C = `${prefix}-C`, D = `${prefix}-D`, conv = `${prefix}-conv`;
  const l1 = mkLink(`${prefix}-l1`, A, B), l2 = mkLink(`${prefix}-l2`, C, A), l3 = mkLink(`${prefix}-l3`, B, D);
  await dbMod.putConversationWithOutbox({ ...conversation(conv), memoryObjectIds: [A, D] } as Conversation);
  await dbMod.putMemoryObjectWithOutbox({ ...fromConversation(A, conv), links: [l1, l2] });
  await dbMod.putMemoryObjectWithOutbox({ ...fromConversation(B, "other-conv"), links: [l1, l3] });
  await dbMod.putMemoryObjectWithOutbox({ ...fromConversation(C, "other-conv"), links: [l2] });
  await dbMod.putMemoryObjectWithOutbox({ ...fromConversation(D, conv), links: [l3] });
  await dbMod.setVaultSyncState(`memory:${A}`, T);
  return { A, B, C, D, conv };
}
const NOW1 = "2026-10-23T00:00:00.000Z";

test("user deletion of a Memory: the record, the link on the other end of each of its links, the owning conversation's reference, its Outbox entry and sync ledger are removed in one transaction; unrelated records are untouched; a tombstone records the intent", async () => {
  const w = await seedWorldForDelete("del1");
  const dBefore = JSON.stringify(await dbMod.getMemoryObject(w.D)), dOutbox = JSON.stringify(await dbMod.getVaultOutboxEntry(`memory:${w.D}`));
  const r = await dbMod.deleteMemoryByUser(w.A, NOW1);
  assert.deepEqual(r, { status: "deleted", countersUpdated: 2, conversationUpdated: true });
  assert.equal(await dbMod.getMemoryObject(w.A), undefined);
  assert.deepEqual((await dbMod.getMemoryObject(w.B))!.links.map((l) => l.id), ["del1-l3"], "the link to the deleted Memory is gone from B, B's other link stays");
  assert.deepEqual((await dbMod.getMemoryObject(w.C))!.links, []);
  assert.deepEqual((await dbMod.getConversation(w.conv))!.memoryObjectIds, [w.D]);
  for (const id of [w.B, w.C]) {
    const e = (await dbMod.getVaultOutboxEntry(`memory:${id}`))!;
    assert.equal(e.status, "pending"); assert.equal(e.recordUpdatedAt, NOW1, "the changed neighbour is queued for the Vault");
  }
  assert.equal((await dbMod.getVaultOutboxEntry(`conversation:${w.conv}`))!.recordUpdatedAt, NOW1);
  assert.equal(await dbMod.getVaultOutboxEntry(`memory:${w.A}`), undefined, "no Outbox task for the deleted Memory");
  assert.equal(await dbMod.getVaultSyncState(`memory:${w.A}`), undefined);
  const t = await dbMod.getTombstone("memory", w.A);
  assert.ok(t); assert.equal(t!.vault, "unverified"); assert.equal(t!.date, T); assert.equal(t!.deletedAt, NOW1);
  assert.equal(JSON.stringify(t).includes("内容"), false, "a tombstone holds no record text");
  assert.equal(JSON.stringify(await dbMod.getMemoryObject(w.D)), dBefore, "an unrelated Memory is byte-identical");
  assert.equal(JSON.stringify(await dbMod.getVaultOutboxEntry(`memory:${w.D}`)), dOutbox);
  assert.deepEqual(await dbMod.deleteMemoryByUser(w.A, NOW1), { status: "not-found", countersUpdated: 0, conversationUpdated: false }, "idempotent");
});

test("user deletion is atomic: a failure anywhere in the transaction changes nothing", async () => {
  const w = await seedWorldForDelete("del2");
  const snapshot = async () => JSON.stringify([await dbMod.getMemoryObject(w.A), await dbMod.getMemoryObject(w.B), await dbMod.getConversation(w.conv), await dbMod.getVaultOutboxEntry(`memory:${w.B}`), await dbMod.listTombstones()]);
  const before = await snapshot();
  fakeIdbMod.__failNextPutOn("tsumugi", "settings");              // the tombstone write fails
  await assert.rejects(() => dbMod.deleteMemoryByUser(w.A, NOW1));
  assert.equal(await snapshot(), before, "nothing was deleted, no link removed, no tombstone");
});

test("resurrection guards: a tombstoned record is NOT re-inserted by auto import, resync add or manual restore; lifting the tombstone re-enables restoring; a corrupt tombstone store fails closed", async () => {
  const w = await seedWorldForDelete("del3");
  const gone = fromConversation(w.A, w.conv);
  const goneConv = conversation(w.conv);
  await dbMod.deleteMemoryByUser(w.A, NOW1);
  await dbMod.deleteConversationByUser(w.conv, NOW1);
  const imp = await dbMod.importMissingRecordsIfAbsent({ conversations: [goneConv], memoryObjects: [gone], sources: [] });
  assert.equal(imp.insertedMemoryObjects, 0); assert.equal(imp.insertedConversations, 0); assert.equal(imp.skippedMemoryObjects, 1); assert.equal(imp.skippedConversations, 1);
  assert.equal(await dbMod.addMemoryObjectIfAbsentAndMarkSynced(gone, `memory:${w.A}`), false);
  assert.equal(await dbMod.addConversationIfAbsentAndMarkSynced(goneConv, `conversation:${w.conv}`), false);
  assert.equal(await dbMod.restoreMemoryObjectIfNotNewer(gone), "tombstoned");
  assert.equal(await dbMod.restoreConversationIfNotNewer(goneConv), "tombstoned");
  assert.equal(await dbMod.getMemoryObject(w.A), undefined); assert.equal(await dbMod.getConversation(w.conv), undefined);
  assert.equal(await dbMod.getVaultSyncState(`memory:${w.A}`), undefined, "no ledger without a record");
  // "allow it back": only now can the Vault copy be restored
  await dbMod.clearTombstone("memory", w.A);
  assert.equal(await dbMod.restoreMemoryObjectIfNotNewer(gone), "written");
  assert.ok(await dbMod.getMemoryObject(w.A));
  // a corrupt tombstone store blocks every re-insertion and every deletion (fail closed) instead of silently disabling the guard
  const setTombstoneStore = async (target: string) => {
    const cur = (await dbMod.readMemoryRepairSettings([dbMod.TOMBSTONES_KEY]))[dbMod.TOMBSTONES_KEY] ?? null;
    await dbMod.commitMaintenanceRestore({ memories: [], conversations: [], outbox: [], syncLedger: [], settings: [{ key: dbMod.TOMBSTONES_KEY, expectCurrent: cur, target }] });
  };
  await setTombstoneStore("{not json");
  assert.equal(await dbMod.isTombstoned("memory", "anything"), true);
  assert.equal(await dbMod.addMemoryObjectIfAbsentAndMarkSynced(fromConversation("fresh-x", "c"), "memory:fresh-x"), false);
  await assert.rejects(() => dbMod.deleteMemoryByUser(w.D, NOW1), (e: Error) => e.name === "TombstoneStoreCorruptError");
  assert.ok(await dbMod.getMemoryObject(w.D), "nothing was deleted");
  await setTombstoneStore("{}");                                   // reset for the other tests
});

test("deleting a conversation with its Memories (the user's choice) leaves no dangling reference; deleting only the conversation keeps its Memories", async () => {
  const w = await seedWorldForDelete("del4");
  const only = await dbMod.deleteConversationByUser(`${w.conv}`, NOW1);
  assert.equal(only.status, "deleted"); assert.deepEqual(only.memoryIds.sort(), [w.A, w.D].sort());
  assert.ok(await dbMod.getMemoryObject(w.A), "the Memories are untouched when only the conversation is deleted");
  const w2 = await seedWorldForDelete("del5");
  const both = await dbMod.deleteConversationWithMemoriesByUser(w2.conv, NOW1);
  assert.equal(both.memoriesDeleted, 2); assert.equal(both.conversation.status, "deleted");
  assert.equal(await dbMod.getMemoryObject(w2.A), undefined); assert.equal(await dbMod.getMemoryObject(w2.D), undefined);
  assert.deepEqual((await dbMod.getMemoryObject(w2.B))!.links, [], "the neighbours lost their links to the deleted Memories");
  assert.deepEqual((await dbMod.getMemoryObject(w2.C))!.links, []);
  assert.equal(await dbMod.getConversation(w2.conv), undefined);
});

test("stuck Outbox entries: listed, and each can be resolved by the user (retry, keep both, remove an orphan, delete) - no state without a way out", async () => {
  const hold = async (id: string, recordType: string, recordId: string, status: "held" | "pending", attempts: number, reason: string | null) =>
    dbMod.putVaultOutboxEntry({ id, recordType, recordId, recordUpdatedAt: T, steps: { markdown: "pending", registry: "pending", history: "pending", index: "pending", ledger: "pending" }, attempt: { count: attempts, lastError: reason, lastAttemptAt: T }, status, heldReason: status === "held" ? reason : null, createdAt: T, updatedAt: T } as never);
  await dbMod.putMemoryObject(fromConversation("st-1", "c1"));
  await dbMod.putMemoryObject(fromConversation("st-2", "c1"));
  await hold("memory:st-1", "memory", "st-1", "held", 1, "conflict");
  await hold("memory:st-2", "memory", "st-2", "pending", 40, "verify-history-mismatch");
  await hold("memory:st-ghost", "memory", "st-ghost", "held", 0, "canonical-record-missing");
  await hold("memory:st-fresh", "memory", "st-fresh", "pending", 2, null);          // an ordinary pending entry is NOT listed
  const list = await dbMod.listOutboxNeedingAttention();
  assert.deepEqual(list.map((e) => e.id).sort(), ["memory:st-1", "memory:st-2", "memory:st-ghost"]);
  assert.equal(list.find((e) => e.id === "memory:st-ghost")!.recordExists, false);
  assert.equal(list.find((e) => e.id === "memory:st-1")!.recordExists, true);
  // retry
  assert.equal(await dbMod.retryOutboxEntry("memory:st-1", NOW1), "retried");
  const retried = (await dbMod.getVaultOutboxEntry("memory:st-1"))!;
  assert.equal(retried.status, "pending"); assert.equal(retried.heldReason, null); assert.equal(retried.attempt.count, 0);
  assert.equal(await dbMod.retryOutboxEntry("memory:nope"), "not-found");
  // keep both as they are
  assert.equal(await dbMod.acceptOutboxDivergence("memory:st-2", await ev("memory:st-2"), NOW1), "accepted");
  const accepted = (await dbMod.getVaultOutboxEntry("memory:st-2"))!;
  assert.equal(accepted.status, "done"); assert.equal(await dbMod.getVaultSyncState("memory:st-2"), (await dbMod.getMemoryObject("st-2"))!.updatedAt);
  assert.equal(await dbMod.acceptOutboxDivergence("memory:st-ghost", await ev("memory:st-ghost")), "record-missing");
  // orphan: removable only when the record really is missing
  assert.equal(await dbMod.removeOrphanOutboxEntry("memory:st-1"), "record-exists");
  assert.equal(await dbMod.removeOrphanOutboxEntry("memory:st-ghost", { tombstone: true }, NOW1), "removed");
  assert.equal(await dbMod.getVaultOutboxEntry("memory:st-ghost"), undefined);
  assert.ok(await dbMod.getTombstone("memory", "st-ghost"), "the user's deletion intent is kept so the Vault copy can not come back");
  assert.deepEqual((await dbMod.listOutboxNeedingAttention()).map((e) => e.id), [], "nothing is left without an outcome");
});

test("deleting a conversation together with its Memories is ONE transaction: an interruption commits nothing; a Memory added meanwhile is covered because the Memories are read inside the transaction", async () => {
  const w = await seedWorldForDelete("del6");
  const snapshot = async () => JSON.stringify([await dbMod.getMemoryObject(w.A), await dbMod.getMemoryObject(w.B), await dbMod.getMemoryObject(w.D), await dbMod.getConversation(w.conv), await dbMod.getVaultOutboxEntry(`memory:${w.B}`), await dbMod.getVaultOutboxEntry(`conversation:${w.conv}`), await dbMod.listTombstones()]);
  const before = await snapshot();
  fakeIdbMod.__failNextPutOn("tsumugi", "settings");                 // the tombstone write at the END fails
  await assert.rejects(() => dbMod.deleteConversationWithMemoriesByUser(w.conv, NOW1));
  assert.equal(await snapshot(), before, "no Memory, link, reference or conversation changed");
  // a third Memory of the conversation that exists when the transaction runs is deleted too (nothing dangles)
  await dbMod.putMemoryObjectWithOutbox(fromConversation(`${w.conv}-late`, w.conv));
  const r = await dbMod.deleteConversationWithMemoriesByUser(w.conv, NOW1);
  assert.equal(r.memoriesDeleted, 3);
  assert.equal(await dbMod.getMemoryObject(`${w.conv}-late`), undefined);
  assert.equal(await dbMod.getConversation(w.conv), undefined);
});

test("a Memory copied in from the Vault never keeps a link to a deleted Memory: the link is dropped and the copy is queued for the Vault (import, resync add, restore)", async () => {
  await dbMod.putMemoryObject(fromConversation("lk-gone", "c1"));
  await dbMod.deleteMemoryByUser("lk-gone", NOW1);
  const withLink = (id: string) => ({ ...fromConversation(id, "c1"), links: [testLink(`l-${id}`, id, "lk-gone")] });
  const check = async (id: string, markedSynced: boolean) => {
    const m = (await dbMod.getMemoryObject(id))!;
    assert.deepEqual(m.links, [], "no link to the deleted Memory");
    assert.ok(m.updatedAt > T, "the copy is a new version");
    assert.equal((await dbMod.getVaultOutboxEntry(`memory:${id}`))?.status, "pending", "queued for the Vault in the same transaction");
    assert.equal(await dbMod.getVaultSyncState(`memory:${id}`) !== undefined, markedSynced);
  };
  await dbMod.importMissingRecordsIfAbsent({ conversations: [], memoryObjects: [withLink("lk-import")], sources: [] });
  await check("lk-import", false);
  assert.equal(await dbMod.addMemoryObjectIfAbsentAndMarkSynced(withLink("lk-add"), "memory:lk-add"), true);
  await check("lk-add", false);
  assert.equal(await dbMod.restoreMemoryObjectIfNotNewer(withLink("lk-restore")), "written");
  await check("lk-restore", false);
  await dbMod.putMemoryObject(fromConversation("lk-edit", "c1"));
  await dbMod.putMemoryObjectAndMarkSynced(withLink("lk-edit"), "memory:lk-edit");                 // an edit from the Vault that still has the old link
  await check("lk-edit", false);
  // a link to a Memory that was NOT deleted stays, and the copy is synced as before
  await dbMod.putMemoryObject(fromConversation("lk-live", "c1"));
  assert.equal(await dbMod.addMemoryObjectIfAbsentAndMarkSynced({ ...fromConversation("lk-ok", "c1"), links: [testLink("l-ok", "lk-ok", "lk-live")] }, "memory:lk-ok"), true);
  assert.equal((await dbMod.getMemoryObject("lk-ok"))!.links.length, 1);
  assert.equal(await dbMod.getVaultSyncState("memory:lk-ok"), T);
});

test("'keep both as they are' needs proof that the Vault holds a copy: without it nothing is closed", async () => {
  await dbMod.putMemoryObject(fromConversation("ev-1", "c1"));
  await dbMod.putVaultOutboxEntry({ id: "memory:ev-1", recordType: "memory", recordId: "ev-1", recordUpdatedAt: T, steps: { markdown: "pending", registry: "pending", history: "pending", index: "pending" }, status: "held", heldReason: "verify-history-mismatch", attempt: { count: 0, lastError: null, lastAttemptAt: null }, createdAt: T, updatedAt: T } as never);
  await assert.rejects(() => dbMod.acceptOutboxDivergence("memory:ev-1", {} as never, NOW1), /vault-copy-not-verified/);
  await assert.rejects(() => dbMod.acceptOutboxDivergence("memory:ev-1", undefined as never, NOW1), /vault-copy-not-verified/);
  assert.equal((await dbMod.getVaultOutboxEntry("memory:ev-1"))!.status, "held", "the entry is still held: the local record is not declared 'saved'");
  assert.equal("memory:ev-1" in (await dbMod.getAcceptedDivergences()), false);
});

test("a Conversation copied in from the Vault never keeps a reference to a deleted Memory (import, resync add, edit, restore)", async () => {
  await dbMod.putMemoryObject(fromConversation("cr-gone", "cr-c"));
  await dbMod.deleteMemoryByUser("cr-gone", NOW1);
  const conv = (id: string) => ({ ...conversation(id), memoryObjectIds: ["cr-gone"] });
  const check = async (id: string, synced: boolean) => {
    const c = (await dbMod.getConversation(id))!;
    assert.deepEqual(c.memoryObjectIds, []);
    assert.ok(c.updatedAt > T);
    assert.equal((await dbMod.getVaultOutboxEntry(`conversation:${id}`))?.status, "pending");
    assert.equal(await dbMod.getVaultSyncState(`conversation:${id}`) !== undefined, synced);
  };
  await dbMod.importMissingRecordsIfAbsent({ conversations: [conv("cr-import")], memoryObjects: [], sources: [] });
  await check("cr-import", false);
  assert.equal(await dbMod.addConversationIfAbsentAndMarkSynced(conv("cr-add"), "conversation:cr-add"), true);
  await check("cr-add", false);
  assert.equal(await dbMod.restoreConversationIfNotNewer(conv("cr-restore")), "written");
  await check("cr-restore", false);
  await dbMod.putConversation(conversation("cr-edit"));
  await dbMod.putConversationAndMarkSynced(conv("cr-edit"), "conversation:cr-edit");
  await check("cr-edit", false);
});

test("an ordinary conversation write (a stale chat tab) never brings back a reference to a deleted Memory", async () => {
  await dbMod.putMemoryObjectWithOutbox(fromConversation("sw-m", "sw-c"));
  const stale = { ...conversation("sw-c"), memoryObjectIds: ["sw-m", "sw-other"] };
  await dbMod.putConversationWithOutbox(stale);
  await dbMod.deleteMemoryByUser("sw-m", NOW1);
  await dbMod.putConversationWithOutbox({ ...stale, updatedAt: "2026-10-24T00:00:00.000Z" });         // the stale tab sends another message
  assert.deepEqual((await dbMod.getConversation("sw-c"))!.memoryObjectIds, ["sw-other"]);
  await dbMod.putConversation({ ...stale, updatedAt: "2026-10-25T00:00:00.000Z" });
  assert.deepEqual((await dbMod.getConversation("sw-c"))!.memoryObjectIds, ["sw-other"]);
});

test("a Capture that read Memory B before the AI call can not bring back a link to Memory A the user deleted while it ran; content and valid links are kept", async () => {
  await dbMod.putMemoryObject(fromConversation("cp-a", "cp-conv"));
  await dbMod.putMemoryObject(fromConversation("cp-c", "cp-conv"));
  const snapshotOfB = { ...fromConversation("cp-b", "cp-conv"), links: [testLink("cp-l1", "cp-b", "cp-a"), testLink("cp-l2", "cp-b", "cp-c")] };
  await dbMod.putMemoryObject(snapshotOfB);                                       // Capture's UPDATE branch snapshot (before the AI call)
  await dbMod.deleteMemoryByUser("cp-a", NOW1);                                    // the user deletes A while the AI request is running
  assert.deepEqual((await dbMod.getMemoryObject("cp-b"))!.links.map((l) => l.id), ["cp-l2"]);
  const updated = { ...snapshotOfB, summary: "Captureが更新した要約", content: "Captureが更新した本文", updatedAt: "2026-10-23T12:00:00.000Z" };
  await dbMod.putCapturedMemoryWithOutbox(updated, "cp-conv");                     // ...and Capture saves its update from the old snapshot
  const b = (await dbMod.getMemoryObject("cp-b"))!;
  assert.deepEqual(b.links.map((l) => l.id), ["cp-l2"], "no link to the deleted Memory; the valid one stays");
  assert.equal(b.summary, "Captureが更新した要約");
  assert.equal(b.content, "Captureが更新した本文");
  assert.ok(Date.parse(b.updatedAt) > Date.parse("2026-10-23T12:00:00.000Z"), "a new version, so the corrected record is what the Vault receives");
  const entry = (await dbMod.getVaultOutboxEntry("memory:cp-b"))!;
  assert.equal(entry.recordUpdatedAt, b.updatedAt, "the Outbox entry matches the stored record");
  assert.equal(entry.status, "pending");
  assert.equal(await dbMod.hasDeletedMemoryReferences(b.links.flatMap((l) => [l.sourceId, l.targetId]).filter((id) => id !== "cp-b")), false, "nothing references a deleted Memory any more");
});

test("a stale Memory snapshot written through the ordinary writer (bootstrap migration) never brings back a link to a deleted Memory", async () => {
  await dbMod.putMemoryObject(fromConversation("sm-a", "c1"));
  const snapshot = { ...fromConversation("sm-b", "c1"), links: [testLink("sm-l", "sm-b", "sm-a")] };
  await dbMod.putMemoryObject(snapshot);
  await dbMod.deleteMemoryByUser("sm-a", NOW1);                                  // the link is removed from B
  await dbMod.putMemoryObjectWithOutbox(snapshot);                              // the migration still holds the old snapshot of B
  const b = (await dbMod.getMemoryObject("sm-b"))!;
  assert.deepEqual(b.links, []);
  assert.ok(Date.parse(b.updatedAt) >= Date.parse(NOW1), "a version later than the stored corrected one");
  assert.equal((await dbMod.getVaultOutboxEntry("memory:sm-b"))?.recordUpdatedAt, b.updatedAt);
});

test("tidying an orphan Outbox entry as a deletion cleans the surviving references like an ordinary deletion, atomically, and deletes nothing else", async () => {
  await dbMod.putMemoryObject({ ...fromConversation("or-keep", "or-c"), links: [testLink("or-l", "or-keep", "or-ghost")] });
  await dbMod.putMemoryObject(fromConversation("or-other", "or-c"));
  await dbMod.putConversation({ ...conversation("or-c"), memoryObjectIds: ["or-keep", "or-ghost", "or-other"] });
  await dbMod.putVaultOutboxEntry({ id: "memory:or-ghost", recordType: "memory", recordId: "or-ghost", recordUpdatedAt: T, steps: { markdown: "pending", registry: "pending", history: "pending", index: "pending", ledger: "pending" }, status: "held", heldReason: "canonical-record-missing", attempt: { count: 0, lastError: null, lastAttemptAt: null }, createdAt: T, updatedAt: T } as never);
  const otherBefore = JSON.stringify(await dbMod.getMemoryObject("or-other"));
  // an interruption (the tombstone write at the end fails) commits nothing
  const snap = async () => JSON.stringify([await dbMod.getMemoryObject("or-keep"), await dbMod.getConversation("or-c"), await dbMod.getVaultOutboxEntry("memory:or-ghost"), await dbMod.getVaultOutboxEntry("memory:or-keep")]);
  const before = await snap();
  fakeIdbMod.__failNextPutOn("tsumugi", "settings");
  await assert.rejects(() => dbMod.removeOrphanOutboxEntry("memory:or-ghost", { tombstone: true }, NOW1));
  assert.equal(await snap(), before, "all or nothing");
  assert.equal(await dbMod.removeOrphanOutboxEntry("memory:or-ghost", { tombstone: true }, NOW1), "removed");
  assert.deepEqual((await dbMod.getMemoryObject("or-keep"))!.links, [], "the link to the missing Memory is gone");
  assert.deepEqual((await dbMod.getConversation("or-c"))!.memoryObjectIds, ["or-keep", "or-other"]);
  assert.equal((await dbMod.getVaultOutboxEntry("memory:or-keep"))?.status, "pending", "the corrected Memory is queued for the Vault");
  assert.equal((await dbMod.getVaultOutboxEntry("conversation:or-c"))?.status, "pending", "and so is the Conversation");
  assert.equal(JSON.stringify(await dbMod.getMemoryObject("or-other")), otherBefore, "an unrelated Memory is untouched");
  assert.ok(await dbMod.getMemoryObject("or-keep") && await dbMod.getConversation("or-c"), "nothing was deleted");
  assert.ok(await dbMod.getTombstone("memory", "or-ghost"));
  // a plain tidy-up (no deletion intent) changes no record
  await dbMod.putVaultOutboxEntry({ id: "memory:or-ghost2", recordType: "memory", recordId: "or-ghost2", recordUpdatedAt: T, steps: { markdown: "pending", registry: "pending", history: "pending", index: "pending", ledger: "pending" }, status: "held", heldReason: "canonical-record-missing", attempt: { count: 0, lastError: null, lastAttemptAt: null }, createdAt: T, updatedAt: T } as never);
  const kBefore = JSON.stringify(await dbMod.getMemoryObject("or-keep"));
  assert.equal(await dbMod.removeOrphanOutboxEntry("memory:or-ghost2", {}, NOW1), "removed");
  assert.equal(JSON.stringify(await dbMod.getMemoryObject("or-keep")), kBefore);
});

test("deleting a Memory removes EVERY link that points at it, also a one-sided link whose reciprocal copy is missing", async () => {
  await dbMod.putMemoryObject(fromConversation("os-a", "c1"));
  await dbMod.putMemoryObject({ ...fromConversation("os-b", "c1"), links: [testLink("os-l", "os-b", "os-a")] });   // B points at A; A holds no reciprocal link
  await dbMod.deleteMemoryByUser("os-a", NOW1);
  assert.deepEqual((await dbMod.getMemoryObject("os-b"))!.links, []);
  assert.equal((await dbMod.getVaultOutboxEntry("memory:os-b"))?.status, "pending", "queued for the Vault");
});

test("'keep both as they are' is bound to the entry the user saw: if the entry moved on meanwhile nothing is closed", async () => {
  await dbMod.putMemoryObject(fromConversation("sn-1", "c1"));
  await dbMod.putVaultOutboxEntry({ id: "memory:sn-1", recordType: "memory", recordId: "sn-1", recordUpdatedAt: T, steps: { markdown: "pending", registry: "pending", history: "pending", index: "pending", ledger: "pending" }, status: "held", heldReason: "verify-history-mismatch", attempt: { count: 0, lastError: null, lastAttemptAt: null }, createdAt: T, updatedAt: T } as never);
  const seen = await ev("memory:sn-1");
  await dbMod.putVaultOutboxEntry({ ...(await dbMod.getVaultOutboxEntry("memory:sn-1"))!, status: "pending", heldReason: null, updatedAt: NOW1 } as never);   // another tab queued a newer version
  assert.equal(await dbMod.acceptOutboxDivergence("memory:sn-1", seen, NOW1), "changed");
  assert.equal((await dbMod.getVaultOutboxEntry("memory:sn-1"))!.status, "pending");
  assert.equal("memory:sn-1" in (await dbMod.getAcceptedDivergences()), false);
});

test("deleting a Memory never moves a neighbour's / the conversation's version backwards (future or offset timestamps)", async () => {
  const FUTURE = "2999-01-01T00:00:00.000Z";
  const w = await seedWorldForDelete("fut1");
  const nb = (await dbMod.getMemoryObject(w.B))!;
  await dbMod.putMemoryObject({ ...nb, updatedAt: FUTURE, metadata: { ...nb.metadata, updatedAt: FUTURE } });
  await dbMod.deleteMemoryByUser(w.A, NOW1);
  assert.ok(Date.parse((await dbMod.getMemoryObject(w.B))!.updatedAt) > Date.parse(FUTURE), "strictly later than the previous version");
});

test("'keep both as they are' is durable: the divergence marker is stored for that record version only, is dropped by a retry and with the record", async () => {
  await dbMod.putMemoryObject(fromConversation("dv-1", "c1"));
  await dbMod.putVaultOutboxEntry({ id: "memory:dv-1", recordType: "memory", recordId: "dv-1", recordUpdatedAt: T, steps: { markdown: "pending", registry: "pending", history: "pending", index: "pending", ledger: "pending" }, attempt: { count: 3, lastError: "conflict", lastAttemptAt: T }, status: "held", heldReason: "conflict", createdAt: T, updatedAt: T } as never);
  assert.equal(await dbMod.acceptOutboxDivergence("memory:dv-1", await ev("memory:dv-1"), NOW1), "accepted");
  assert.equal((await dbMod.getAcceptedDivergences())["memory:dv-1"], T);
  assert.equal(await dbMod.retryOutboxEntry("memory:dv-1"), "not-found", "an accepted (done) entry is not retried; a new canonical version re-queues it normally");
  await dbMod.deleteMemoryByUser("dv-1", NOW1);
  assert.equal("memory:dv-1" in (await dbMod.getAcceptedDivergences()), false, "the marker is dropped with the record");
  // a Source orphan gets a cascade deletion tombstone (unit 4-1): the entry is
  // tidied and the Source can not come back from the Vault
  await dbMod.putVaultOutboxEntry({ id: "source:ghost", recordType: "source", recordId: "ghost", recordUpdatedAt: T, steps: { markdown: "pending", registry: "pending", history: "pending", index: "pending", ledger: "pending" }, attempt: { count: 0, lastError: null, lastAttemptAt: null }, status: "held", heldReason: "canonical-record-missing", createdAt: T, updatedAt: T } as never);
  assert.equal(await dbMod.removeOrphanOutboxEntry("source:ghost", { tombstone: true }, NOW1), "removed");
  assert.equal(await dbMod.getVaultOutboxEntry("source:ghost"), undefined);
  const ghost = await dbMod.getTombstone("source", "ghost");
  assert.equal(ghost?.cascade, true);
});

test("every lifecycle mutation re-checks the durable maintenance gate INSIDE its transaction: while a recovery / maintenance is in progress nothing is deleted, retried, accepted or tidied", async () => {
  const w = await seedWorldForDelete("gate1");
  await dbMod.putVaultOutboxEntry({ id: `memory:${w.B}`, recordType: "memory", recordId: w.B, recordUpdatedAt: T, steps: { markdown: "pending", registry: "pending", history: "pending", index: "pending", ledger: "pending" }, attempt: { count: 1, lastError: "x", lastAttemptAt: T }, status: "held", heldReason: "conflict", createdAt: T, updatedAt: T } as never);
  const before = async () => JSON.stringify([await dbMod.getMemoryObject(w.A), await dbMod.getMemoryObject(w.B), await dbMod.getConversation(w.conv), await dbMod.getVaultOutboxEntry(`memory:${w.B}`), await dbMod.getAcceptedDivergences(), await dbMod.listTombstones()]);
  const snap = await before();
  const journal = (status: string, epoch: number) => JSON.stringify({ version: dbMod.GATE_JOURNAL_VERSION, operationId: "op", status, createdAt: T, updatedAt: T, world: { activeVaultEpoch: epoch, committedVaultEpoch: null, registryGenerationEpoch: 0, journalVersion: "current", backend: null }, baselineAtStart: { status: "x", value: null }, managedBefore: {}, ops: [], held: [], result: null, unresolvedMetadata: false });
  await dbMod.writeRecoveryJournalRaw(journal("in-progress", 0));     // the CURRENT Vault world (active epoch 0)
  try {
    const blocked = (e: Error) => e.name === "RecoveryPendingError";
    await assert.rejects(() => dbMod.deleteMemoryByUser(w.A, NOW1), blocked);
    await assert.rejects(() => dbMod.deleteConversationByUser(w.conv, NOW1), blocked);
    await assert.rejects(() => dbMod.deleteConversationWithMemoriesByUser(w.conv, NOW1), blocked);
    await assert.rejects(() => dbMod.retryOutboxEntry(`memory:${w.B}`, NOW1), blocked);
    await assert.rejects(async () => dbMod.acceptOutboxDivergence(`memory:${w.B}`, await ev(`memory:${w.B}`), NOW1), blocked);
    await assert.rejects(() => dbMod.removeOrphanOutboxEntry(`memory:${w.B}`, {}, NOW1), blocked);
    assert.equal(await before(), snap, "nothing changed while the gate was in place");
    await dbMod.writeRecoveryJournalRaw("{ not json");                                  // an unreadable journal also refuses (fail closed)
    await assert.rejects(() => dbMod.deleteMemoryByUser(w.A, NOW1), blocked);
    assert.equal(await before(), snap);
    await dbMod.writeRecoveryJournalRaw(JSON.stringify({ version: 1, status: "in-progress" }));   // malformed (no world): refuses too
    await assert.rejects(() => dbMod.deleteMemoryByUser(w.A, NOW1), blocked);
    // an unfinished journal of an OLDER Vault world (the Vault was switched since) no longer concerns this Vault: allowed (same rule as the app-wide gate)
    await dbMod.writeRecoveryJournalRaw(journal("in-progress", 7));
    assert.equal(await dbMod.retryOutboxEntry("memory:nope"), "not-found", "not blocked");
  } finally {
    await dbMod.writeRecoveryJournalRaw(journal("completed", 0));   // a finished journal does not block
  }
  assert.equal((await dbMod.deleteMemoryByUser(w.A, NOW1)).status, "deleted");
});

test("every conversation / Memory writer refuses a tombstoned record: a stale chat tab or an in-flight request can not recreate a deleted conversation (and its pending projection)", async () => {
  await dbMod.putConversationWithOutbox(conversation("tb-conv"));
  await dbMod.deleteConversationByUser("tb-conv", NOW1);
  await assert.rejects(() => dbMod.putConversationWithOutbox(conversation("tb-conv", "2026-12-01T00:00:00.000Z")), (e: Error) => e.name === "TombstonedRecordError");
  assert.equal(await dbMod.getConversation("tb-conv"), undefined);
  assert.equal(await dbMod.getVaultOutboxEntry("conversation:tb-conv"), undefined, "no pending projection either");
  await dbMod.putMemoryObjectWithOutbox(fromConversation("tb-mem", "c9"));
  await dbMod.deleteMemoryByUser("tb-mem", NOW1);
  await assert.rejects(() => dbMod.putMemoryObjectWithOutbox(fromConversation("tb-mem", "c9", "2026-12-01T00:00:00.000Z")), (e: Error) => e.name === "TombstonedRecordError");
  assert.equal(await dbMod.getMemoryObject("tb-mem"), undefined);
});

test("cascade intent: after 'delete the conversation with its Memories', a Memory of that conversation that was not on this device is NOT imported either; deleting only the conversation does not block them", async () => {
  const w = await seedWorldForDelete("cas7");
  await dbMod.deleteConversationWithMemoriesByUser(w.conv, NOW1);
  const vaultOnly = fromConversation("cas7-vault-only", w.conv);                  // a Memory of the conversation that exists only in the Vault
  const imp = await dbMod.importMissingRecordsIfAbsent({ conversations: [], memoryObjects: [vaultOnly], sources: [] });
  assert.equal(imp.insertedMemoryObjects, 0); assert.equal(imp.skippedMemoryObjects, 1);
  assert.equal(await dbMod.addMemoryObjectIfAbsentAndMarkSynced(vaultOnly, "memory:cas7-vault-only"), false);
  assert.equal(await dbMod.restoreMemoryObjectIfNotNewer(vaultOnly), "tombstoned");
  assert.equal(await dbMod.isMemoryBlockedByTombstone(vaultOnly), true);
  assert.equal(await dbMod.isMemoryBlockedByTombstone(fromConversation("cas7-unrelated", "other-conv")), false);
  // conversation-only deletion: no cascade, the Memories of that conversation remain importable
  const w2 = await seedWorldForDelete("cas8");
  await dbMod.deleteConversationByUser(w2.conv, NOW1);
  const keep = fromConversation("cas8-vault-only", w2.conv);
  assert.equal(await dbMod.isMemoryBlockedByTombstone(keep), false);
  assert.equal((await dbMod.importMissingRecordsIfAbsent({ conversations: [], memoryObjects: [keep], sources: [] })).insertedMemoryObjects, 1);
});

test("retry that loses a race with 'keep both' does not erase the accepted-divergence marker", async () => {
  await dbMod.putMemoryObject(fromConversation("rr-1", "c1"));
  await dbMod.putVaultOutboxEntry({ id: "memory:rr-1", recordType: "memory", recordId: "rr-1", recordUpdatedAt: T, steps: { markdown: "pending", registry: "pending", history: "pending", index: "pending", ledger: "pending" }, attempt: { count: 2, lastError: "c", lastAttemptAt: T }, status: "held", heldReason: "conflict", createdAt: T, updatedAt: T } as never);
  assert.equal(await dbMod.acceptOutboxDivergence("memory:rr-1", await ev("memory:rr-1"), NOW1), "accepted");          // the other tab
  assert.equal(await dbMod.retryOutboxEntry("memory:rr-1", NOW1), "not-found");                // this tab's stale click
  assert.equal((await dbMod.getAcceptedDivergences())["memory:rr-1"], T, "the marker survived");
  assert.equal((await dbMod.getVaultOutboxEntry("memory:rr-1"))!.status, "done");
});

// ===========================================================================
// 入り口再編・単位2：Source tombstone（書き込み側の復活防止）と復元保持
// ===========================================================================

test("source tombstone: every Source writer refuses a deleted Source (no resurrection, no pending projection); lifting it re-enables writes; a corrupt store fails closed", async () => {
  const setTombstoneStore = async (target: string) => {
    const cur = (await dbMod.readMemoryRepairSettings([dbMod.TOMBSTONES_KEY]))[dbMod.TOMBSTONES_KEY] ?? null;
    await dbMod.commitMaintenanceRestore({ memories: [], conversations: [], outbox: [], syncLedger: [], settings: [{ key: dbMod.TOMBSTONES_KEY, expectCurrent: cur, target }] });
    return cur;
  };
  const noteSource = (id: string, updatedAt: string = T): Source => ({
    id, sourceType: "note", title: "メモ", content: "メモ本文",
    sourceDetail: { format: "note/1", currentMemoryIds: "[]" },
    createdAt: T, updatedAt,
  } as Source);

  await dbMod.putSourceWithOutbox(noteSource("tb-src-1"));
  // 削除本体（単位4）が書く形のtombstoneを直接置く
  const before = (await dbMod.readMemoryRepairSettings([dbMod.TOMBSTONES_KEY]))[dbMod.TOMBSTONES_KEY] ?? null;
  const map = before ? JSON.parse(before) : {};
  map["source:tb-src-1"] = { v: 1, kind: "source", id: "tb-src-1", deletedAt: NOW1, vault: "unverified" };
  map["source:tb-src-gone"] = { v: 1, kind: "source", id: "tb-src-gone", deletedAt: NOW1, vault: "unverified" };
  await setTombstoneStore(JSON.stringify(map));
  assert.equal(await dbMod.isTombstoned("source", "tb-src-1"), true);
  assert.equal((await dbMod.getTombstone("source", "tb-src-1"))?.kind, "source");

  const newer = "2026-12-01T00:00:00.000Z";
  await assert.rejects(() => dbMod.putSourceWithOutbox({ ...noteSource("tb-src-1", newer), content: "遅延自動保存" }), (e: Error) => e.name === "TombstonedRecordError");
  assert.equal((await dbMod.getSource("tb-src-1"))?.content, "メモ本文", "canonicalは書き換わらない");
  await assert.rejects(() => dbMod.saveSource(noteSource("tb-src-1", newer)), (e: Error) => e.name === "TombstonedRecordError");
  await assert.rejects(() => dbMod.saveSourceAndMarkSynced(noteSource("tb-src-1", newer), "source:tb-src-1"), (e: Error) => e.name === "TombstonedRecordError");
  assert.equal(await dbMod.restoreSourceIfNotNewer(noteSource("tb-src-1", newer)), "tombstoned");
  assert.equal(await dbMod.restoreSourceIfNotNewer(noteSource("tb-src-gone", newer)), "tombstoned");
  const imp = await dbMod.importMissingRecordsIfAbsent({ conversations: [], memoryObjects: [], sources: [noteSource("tb-src-gone")] });
  assert.equal(imp.insertedSources, 0); assert.equal(imp.skippedSources, 1);
  assert.equal(await dbMod.addSourceIfAbsentAndMarkSynced(noteSource("tb-src-gone"), "source:tb-src-gone"), false);
  assert.equal(await dbMod.getSource("tb-src-gone"), undefined, "Vaultから復活しない");
  assert.equal(await dbMod.getVaultSyncState("source:tb-src-gone"), undefined, "台帳も書かない");
  await dbMod.setVaultSyncState("source:tb-src-gone", newer);
  assert.equal(await dbMod.getVaultSyncState("source:tb-src-gone"), undefined);
  // outboxへの再投入・再キュー・競合解決の採用も止まる
  await dbMod.putVaultOutboxEntry({ id: "source:tb-src-gone", recordType: "source", recordId: "tb-src-gone", recordUpdatedAt: T, steps: { markdown: "pending", registry: "pending", history: "pending", index: "pending", ledger: "pending" }, attempt: { count: 0, lastError: null, lastAttemptAt: null }, status: "pending", heldReason: null, createdAt: T, updatedAt: T } as never);
  assert.equal(await dbMod.getVaultOutboxEntry("source:tb-src-gone"), undefined, "pending projectionを作らない");
  assert.equal(await dbMod.requeueRecordForVault("source", "tb-src-1", T, NOW1), "tombstoned");
  await assert.rejects(() => dbMod.adoptVaultVersionWithOutbox("source", noteSource("tb-src-1", newer), T, NOW1), (e: Error) => e.name === "TombstonedRecordError");
  assert.equal((await dbMod.findUnchangedRegistrations("source", [noteSource("tb-src-1")])).has("tb-src-1"), false);

  // tombstoneを外せば通常どおり書ける
  await dbMod.clearTombstone("source", "tb-src-1");
  await dbMod.clearTombstone("source", "tb-src-gone");
  await dbMod.putSourceWithOutbox({ ...noteSource("tb-src-1", newer), content: "再開後の編集" });
  assert.equal((await dbMod.getSource("tb-src-1"))?.content, "再開後の編集");

  // tombstone store破損時はfail-closed（Source保存も止まる）
  const savedStore = (await dbMod.readMemoryRepairSettings([dbMod.TOMBSTONES_KEY]))[dbMod.TOMBSTONES_KEY] ?? null;
  await setTombstoneStore("{not json");
  assert.equal(await dbMod.isTombstoned("source", "anything"), true);
  await assert.rejects(() => dbMod.putSourceWithOutbox(noteSource("tb-src-fresh")), (e: Error) => e.name === "TombstonedRecordError");
  await assert.rejects(() => dbMod.saveSource(noteSource("tb-src-fresh")), (e: Error) => e.name === "TombstonedRecordError");
  assert.equal(await dbMod.restoreSourceIfNotNewer(noteSource("tb-src-fresh")), "tombstoned");
  assert.equal(await dbMod.addSourceIfAbsentAndMarkSynced(noteSource("tb-src-fresh"), "source:tb-src-fresh"), false);
  assert.equal(await dbMod.getSource("tb-src-fresh"), undefined);
  await setTombstoneStore(savedStore ?? "{}");
});

test("restore/import keeps a note Source (Capture state included) and a sourceId Memory as-is", async () => {
  const noteSource: Source = {
    id: "restore-note-1", sourceType: "note", title: "見出し", content: "  原文のまま  \n\n",
    sourceDetail: { format: "note/1", capturedHash: "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef", currentMemoryIds: '["restore-mem-1"]' },
    createdAt: T, updatedAt: T,
  } as Source;
  const imp = await dbMod.importMissingRecordsIfAbsent({ conversations: [], memoryObjects: [], sources: [noteSource] });
  assert.equal(imp.insertedSources, 1);
  assert.deepEqual(await dbMod.getSource("restore-note-1"), noteSource);

  const mem = { ...memory("restore-mem-1"), conversationId: undefined, sourceId: "restore-note-1",
    metadata: { ...meta, sourceType: "note", sourceDetail: { sourceId: "restore-note-1" } } } as unknown as MemoryObject;
  assert.equal(await dbMod.restoreMemoryObjectIfNotNewer(mem), "written");
  const stored = await dbMod.getMemoryObject("restore-mem-1");
  assert.equal(stored?.sourceId, "restore-note-1");
  assert.equal(stored?.metadata.sourceDetail?.sourceId, "restore-note-1");

  // resync add経路（add*IfAbsentAndMarkSynced）でも同じく保持される
  const note2 = { ...noteSource, id: "restore-note-2" } as Source;
  assert.equal(await dbMod.addSourceIfAbsentAndMarkSynced(note2, "source:restore-note-2"), true);
  assert.deepEqual(await dbMod.getSource("restore-note-2"), note2);
  const mem2 = { ...mem, id: "restore-mem-2", sourceId: "restore-note-2" } as MemoryObject;
  assert.equal(await dbMod.addMemoryObjectIfAbsentAndMarkSynced(mem2, "memory:restore-mem-2"), true);
  assert.equal((await dbMod.getMemoryObject("restore-mem-2"))?.sourceId, "restore-note-2");
});

test("putSourceWithOutboxIfCurrent: a stale editor cannot overwrite a newer save (version checked in the write transaction)", async () => {
  const note = (content: string, updatedAt: string): Source => ({
    id: "cas-note-1", sourceType: "note", title: "メモ", content,
    sourceDetail: { format: "note/1", currentMemoryIds: "[]" }, createdAt: T, updatedAt,
  } as Source);
  const v1 = note("最初の本文", T);
  // 新規（expected=null＝未存在）は書ける
  await dbMod.putSourceWithOutboxIfCurrent(v1, null);
  assert.equal((await dbMod.getSource("cas-note-1"))?.content, "最初の本文");
  // 同じidの「新規」は既存を上書きしない
  await assert.rejects(() => dbMod.putSourceWithOutboxIfCurrent(note("横取り", NOW1), null), (e: Error) => e.name === "SourceVersionConflictError");
  // 編集開始時の版と一致していれば書ける
  const v2 = note("別タブで保存した本文", NOW1);
  await dbMod.putSourceWithOutboxIfCurrent(v2, v1);
  assert.equal((await dbMod.getSource("cas-note-1"))?.content, "別タブで保存した本文");
  const outboxBefore = await dbMod.getVaultOutboxEntry("source:cas-note-1");
  // 古い版（v1）から生成した保存は止まり、先行保存もoutboxも書き換わらない
  await assert.rejects(() => dbMod.putSourceWithOutboxIfCurrent(note("古い画面の本文", "2026-12-02T00:00:00.000Z"), v1), (e: Error) => e.name === "SourceVersionConflictError");
  assert.equal((await dbMod.getSource("cas-note-1"))?.content, "別タブで保存した本文", "先行保存が残る");
  assert.equal((await dbMod.getVaultOutboxEntry("source:cas-note-1"))?.recordUpdatedAt, outboxBefore?.recordUpdatedAt, "outboxも進まない");
  // updatedAtが同じでも本文（Capture状態等）が違えば競合として止まる
  const sameTimeDifferentDetail = { ...v2, sourceDetail: { format: "note/1", currentMemoryIds: '["m1"]' } } as Source;
  await assert.rejects(() => dbMod.putSourceWithOutboxIfCurrent(note("上書き", "2026-12-03T00:00:00.000Z"), sameTimeDifferentDetail), (e: Error) => e.name === "SourceVersionConflictError");
  // 削除済み（tombstone）は版一致でも復活しない
  const cur = (await dbMod.readMemoryRepairSettings([dbMod.TOMBSTONES_KEY]))[dbMod.TOMBSTONES_KEY] ?? null;
  const map = cur ? JSON.parse(cur) : {};
  map["source:cas-note-1"] = { v: 1, kind: "source", id: "cas-note-1", deletedAt: NOW1, vault: "unverified" };
  await dbMod.commitMaintenanceRestore({ memories: [], conversations: [], outbox: [], syncLedger: [], settings: [{ key: dbMod.TOMBSTONES_KEY, expectCurrent: cur, target: JSON.stringify(map) }] });
  await assert.rejects(() => dbMod.putSourceWithOutboxIfCurrent(note("復活", "2026-12-04T00:00:00.000Z"), v2), (e: Error) => e.name === "TombstonedRecordError");
  await dbMod.clearTombstone("source", "cas-note-1");
});

// ===========================================================================
// 入り口再編・単位3：メモCapture結果の着地（commitNoteCaptureResult）
// ===========================================================================

const noteSourceMod = require(path.join(OUT, "lib/noteSource.js")) as typeof import("./noteSource");

test("commitNoteCaptureResult: Memories + Capture state (positive set) + outbox land in one transaction; double landing and stale body are refused", async () => {
  const note = (id: string, content: string, updatedAt: string = T): Source => ({
    id, sourceType: "note", title: "メモ", content,
    sourceDetail: { format: "note/1", currentMemoryIds: "[]" },
    createdAt: T, updatedAt,
  } as Source);
  const noteMem = (id: string, sourceId: string): MemoryObject => ({
    ...memory(id), conversationId: undefined, sourceId,
    metadata: { ...meta, sourceType: "note", sourceDetail: { sourceId } },
  } as unknown as MemoryObject);

  const snapshot = note("cap-note-1", "今日は転職を考えた");
  await dbMod.putSourceWithOutbox(snapshot);
  const result = await dbMod.commitNoteCaptureResult(snapshot, [noteMem("cap-mem-1", "cap-note-1")], NOW1);
  assert.equal(result.outcome, "committed");
  if (result.outcome !== "committed") return;
  assert.deepEqual(result.memories.map((m) => m.id), ["cap-mem-1"]);
  const storedSource = await dbMod.getSource("cap-note-1");
  const state = noteSourceMod.readNoteCaptureState(storedSource!);
  assert.equal(state?.capturedHash, noteSourceMod.noteContentHash("今日は転職を考えた"));
  assert.deepEqual(state?.currentMemoryIds, ["cap-mem-1"]);
  assert.ok(storedSource!.updatedAt > snapshot.updatedAt, "Capture状態はSourceの新しい版");
  assert.equal((await dbMod.getMemoryObject("cap-mem-1"))?.sourceId, "cap-note-1");
  assert.ok(await dbMod.getVaultOutboxEntry("memory:cap-mem-1"), "Memoryもprojection対象");
  assert.equal((await dbMod.getVaultOutboxEntry("source:cap-note-1"))?.recordUpdatedAt, storedSource!.updatedAt);

  // 同一本文への二重着地（別タブ・再試行）は何も書かない
  const again = await dbMod.commitNoteCaptureResult(storedSource!, [noteMem("cap-mem-dup", "cap-note-1")], NOW1);
  assert.equal(again.outcome, "already-captured");
  assert.equal(await dbMod.getMemoryObject("cap-mem-dup"), undefined, "重複Memoryを作らない");
  assert.deepEqual(noteSourceMod.readNoteCaptureState((await dbMod.getSource("cap-note-1"))!)?.currentMemoryIds, ["cap-mem-1"]);

  // Capture中に本文が変わっていたら着地させない（旧世代は正の集合の外＝利用停止のまま）
  const edited = { ...storedSource!, content: "転職するつもりはない", updatedAt: "2026-12-02T00:00:00.000Z" } as Source;
  await dbMod.putSourceWithOutbox(edited);
  const stale = await dbMod.commitNoteCaptureResult(snapshot, [noteMem("cap-mem-stale", "cap-note-1")], NOW1);
  assert.equal(stale.outcome, "source-changed");
  assert.equal(await dbMod.getMemoryObject("cap-mem-stale"), undefined);
  assert.equal((await dbMod.getSource("cap-note-1"))?.content, "転職するつもりはない");

  // 編集後本文の再Captureは新世代を正の集合にし、旧世代は消さずに集合の外へ（物理削除は単位4）
  const recaptured = await dbMod.commitNoteCaptureResult(edited, [noteMem("cap-mem-2", "cap-note-1")], "2026-12-03T00:00:00.000Z");
  assert.equal(recaptured.outcome, "committed");
  assert.deepEqual(noteSourceMod.readNoteCaptureState((await dbMod.getSource("cap-note-1"))!)?.currentMemoryIds, ["cap-mem-2"]);
  assert.ok(await dbMod.getMemoryObject("cap-mem-1"), "旧世代は保持される（利用停止のみ）");

  // 正常0件のCaptureも着地し、現行集合は空になる
  const edited2 = { ...(await dbMod.getSource("cap-note-1"))!, content: "特に何もない日", updatedAt: "2026-12-04T00:00:00.000Z" } as Source;
  await dbMod.putSourceWithOutbox(edited2);
  const empty = await dbMod.commitNoteCaptureResult(edited2, [], "2026-12-05T00:00:00.000Z");
  assert.equal(empty.outcome, "committed");
  assert.deepEqual(noteSourceMod.readNoteCaptureState((await dbMod.getSource("cap-note-1"))!)?.currentMemoryIds, []);
});

test("commitNoteCaptureResult: missing / non-note Source is skipped; lineage violations and tombstones refuse the whole landing", async () => {
  const note = (id: string, content: string): Source => ({
    id, sourceType: "note", title: "メモ", content,
    sourceDetail: { format: "note/1", currentMemoryIds: "[]" },
    createdAt: T, updatedAt: T,
  } as Source);
  const noteMem = (id: string, sourceId: string): MemoryObject => ({
    ...memory(id), conversationId: undefined, sourceId,
    metadata: { ...meta, sourceType: "note", sourceDetail: { sourceId } },
  } as unknown as MemoryObject);

  // 存在しないSource
  assert.equal((await dbMod.commitNoteCaptureResult(note("cap-gone", "本文"), [noteMem("cap-mem-gone", "cap-gone")], NOW1)).outcome, "source-missing");
  assert.equal(await dbMod.getMemoryObject("cap-mem-gone"), undefined);

  // インポートSource（メモ識別の両一致なし）は対象外
  const imported = { id: "cap-imported", sourceType: "document", title: "資料", content: "資料本文", createdAt: T, updatedAt: T } as Source;
  await dbMod.putSourceWithOutbox(imported);
  assert.equal((await dbMod.commitNoteCaptureResult(imported, [noteMem("cap-mem-imp", "cap-imported")], NOW1)).outcome, "source-missing");
  assert.equal(await dbMod.getMemoryObject("cap-mem-imp"), undefined);
  const halfNote = { ...note("cap-half", "本文"), sourceDetail: { currentMemoryIds: "[]" } } as Source;
  await dbMod.putSourceWithOutbox(halfNote);
  assert.equal((await dbMod.commitNoteCaptureResult(halfNote, [noteMem("cap-mem-half", "cap-half")], NOW1)).outcome, "source-missing");

  // lineage違反（別Source由来・会話由来・明示識別なし）は全体を拒否し、状態も進めない
  const target = note("cap-note-2", "対象の本文");
  await dbMod.putSourceWithOutbox(target);
  await assert.rejects(() => dbMod.commitNoteCaptureResult(target, [noteMem("cap-mem-x", "other-note")], NOW1), (e: Error) => e.name === "MemoryLineageViolationError");
  await assert.rejects(() => dbMod.commitNoteCaptureResult(target, [{ ...noteMem("cap-mem-y", "cap-note-2"), conversationId: "c1" } as MemoryObject], NOW1), (e: Error) => e.name === "MemoryLineageViolationError");
  await assert.rejects(() => dbMod.commitNoteCaptureResult(target, [{ ...noteMem("cap-mem-z", "cap-note-2"), metadata: { ...meta } } as unknown as MemoryObject], NOW1), (e: Error) => e.name === "MemoryLineageViolationError");
  assert.equal(noteSourceMod.readNoteCaptureState((await dbMod.getSource("cap-note-2"))!)?.capturedHash, undefined, "拒否時はCapture状態が進まない");

  // 削除済み（tombstone）メモへの着地は復活させない
  const cur = (await dbMod.readMemoryRepairSettings([dbMod.TOMBSTONES_KEY]))[dbMod.TOMBSTONES_KEY] ?? null;
  const map = cur ? JSON.parse(cur) : {};
  map["source:cap-note-2"] = { v: 1, kind: "source", id: "cap-note-2", deletedAt: NOW1, vault: "unverified" };
  await dbMod.commitMaintenanceRestore({ memories: [], conversations: [], outbox: [], syncLedger: [], settings: [{ key: dbMod.TOMBSTONES_KEY, expectCurrent: cur, target: JSON.stringify(map) }] });
  await assert.rejects(() => dbMod.commitNoteCaptureResult(target, [noteMem("cap-mem-tb", "cap-note-2")], NOW1), (e: Error) => e.name === "TombstonedRecordError");
  assert.equal(await dbMod.getMemoryObject("cap-mem-tb"), undefined);
  await dbMod.clearTombstone("source", "cap-note-2");
});

// ===========================================================================
// 入り口再編・単位4-1：削除マーカー例外・書き戻し遮断・保留ゲート・overlay
// ===========================================================================

const u4Note = (id: string, content: string, updatedAt: string = T): Source => ({
  id, sourceType: "note", title: "メモ", content,
  sourceDetail: { format: "note/1", currentMemoryIds: "[]" },
  createdAt: T, updatedAt,
} as Source);
const u4Mem = (id: string, sourceId: string, updatedAt: string = T): MemoryObject => ({
  ...memory(id, updatedAt), conversationId: undefined, sourceId,
  metadata: { ...meta, sourceType: "note", sourceDetail: { sourceId } },
} as unknown as MemoryObject);
async function u4SetTombstones(mutate: (map: Record<string, unknown>) => void): Promise<void> {
  const cur = (await dbMod.readMemoryRepairSettings([dbMod.TOMBSTONES_KEY]))[dbMod.TOMBSTONES_KEY] ?? null;
  const map = cur ? JSON.parse(cur) : {};
  mutate(map);
  await dbMod.commitMaintenanceRestore({ memories: [], conversations: [], outbox: [], syncLedger: [], settings: [{ key: dbMod.TOMBSTONES_KEY, expectCurrent: cur, target: JSON.stringify(map) }] });
}
const U4_T2 = "2026-12-16T01:00:00.000Z";
const U4_T3 = "2026-12-16T02:00:00.000Z";

test("unit4-1 marker exception: body writes refuse under tombstone on every Source path; the strict marker writes; a body never overwrites a marker canonical", async () => {
  const body = u4Note("u4-note-1", "消える本文");
  await dbMod.putSourceWithOutbox(body);
  await u4SetTombstones((map) => {
    map["source:u4-note-1"] = { v: 1, kind: "source", id: "u4-note-1", deletedAt: U4_T2, vault: "unverified", cascade: true, sourceType: "note" };
    map["source:u4-note-gone"] = { v: 1, kind: "source", id: "u4-note-gone", deletedAt: U4_T2, vault: "unverified", cascade: true, sourceType: "note" };
  });
  const newerBody = { ...body, content: "遅延保存", updatedAt: U4_T2 } as Source;
  // 非マーカー版は全経路で拒否
  await assert.rejects(() => dbMod.putSourceWithOutbox(newerBody), (e: Error) => e.name === "TombstonedRecordError");
  await assert.rejects(() => dbMod.putSourceWithOutboxIfCurrent(newerBody, body), (e: Error) => e.name === "TombstonedRecordError");
  await assert.rejects(() => dbMod.saveSource(newerBody), (e: Error) => e.name === "TombstonedRecordError");
  await assert.rejects(() => dbMod.saveSourceAndMarkSynced(newerBody, "source:u4-note-1"), (e: Error) => e.name === "TombstonedRecordError");
  assert.equal(await dbMod.restoreSourceIfNotNewer(newerBody), "tombstoned");
  assert.equal((await dbMod.importMissingRecordsIfAbsent({ conversations: [], memoryObjects: [], sources: [u4Note("u4-note-gone", "復活")] })).insertedSources, 0);
  assert.equal(await dbMod.addSourceIfAbsentAndMarkSynced(u4Note("u4-note-gone", "復活"), "source:u4-note-gone"), false);
  await assert.rejects(() => dbMod.adoptVaultVersionWithOutbox("source", newerBody, T, U4_T2), (e: Error) => e.name === "TombstonedRecordError");
  assert.equal(await dbMod.requeueRecordForVault("source", "u4-note-1", T, U4_T2), "tombstoned");
  await dbMod.putVaultOutboxEntry({ id: "source:u4-note-gone", recordType: "source", recordId: "u4-note-gone", recordUpdatedAt: T, steps: { markdown: "pending", registry: "pending", history: "pending", index: "pending", ledger: "pending" }, attempt: { count: 0, lastError: null, lastAttemptAt: null }, status: "pending", heldReason: null, createdAt: T, updatedAt: T } as never);
  assert.equal(await dbMod.getVaultOutboxEntry("source:u4-note-gone"), undefined, "pending projectionを作らない");
  assert.equal((await dbMod.findUnchangedRegistrations("source", [body])).has("u4-note-1"), false);
  assert.equal((await dbMod.getSource("u4-note-1"))?.content, "消える本文", "canonicalは書き換わらない");

  // 厳密マーカーは tombstone の下でも書ける（投影・取り込み・台帳・再キュー）
  const marker = noteSourceMod.makeNoteDeletionMarker(body, U4_T2);
  const entry = await dbMod.putSourceWithOutbox(marker, U4_T2);
  assert.equal(entry.status, "pending", "マーカーはheldにせず投影対象");
  assert.equal(noteSourceMod.isNoteDeletionMarker((await dbMod.getSource("u4-note-1"))!), true);
  await dbMod.setVaultSyncState("source:u4-note-1", marker.updatedAt);
  assert.equal(await dbMod.getVaultSyncState("source:u4-note-1"), marker.updatedAt, "マーカーの台帳は書ける");
  assert.equal(await dbMod.requeueRecordForVault("source", "u4-note-1", marker.updatedAt, U4_T3), "already-pending");
  const goneMarker = noteSourceMod.makeNoteDeletionMarker(u4Note("u4-note-gone", "本文"), U4_T2);
  assert.equal((await dbMod.importMissingRecordsIfAbsent({ conversations: [], memoryObjects: [], sources: [goneMarker] })).insertedSources, 1, "マーカー取り込みは伝播");
  assert.equal(await dbMod.restoreSourceIfNotNewer(noteSourceMod.makeNoteDeletionMarker(u4Note("u4-note-gone", "本文"), U4_T3)), "written");

  // マーカーcanonicalを非マーカー版で上書きできない（編集・Capture着地含む）
  const resurrect = { ...body, content: "復活させたい", updatedAt: U4_T3 } as Source;
  await assert.rejects(() => dbMod.putSourceWithOutbox(resurrect), (e: Error) => e.name === "SourceMarkerOverwriteError");
  await assert.rejects(() => dbMod.putSourceWithOutboxIfCurrent(resurrect, marker), (e: Error) => e.name === "SourceMarkerOverwriteError");
  await assert.rejects(() => dbMod.saveSource(resurrect), (e: Error) => e.name === "SourceMarkerOverwriteError");
  await assert.rejects(() => dbMod.saveSourceAndMarkSynced(resurrect, "source:u4-note-1"), (e: Error) => e.name === "SourceMarkerOverwriteError");
  assert.equal(await dbMod.restoreSourceIfNotNewer(resurrect), "tombstoned");
  await assert.rejects(() => dbMod.adoptVaultVersionWithOutbox("source", resurrect, marker.updatedAt, U4_T3), (e: Error) => e.name === "SourceMarkerOverwriteError");
  await assert.rejects(() => dbMod.commitNoteCaptureResult(marker, [u4Mem("u4-mem-marker", "u4-note-1")], U4_T3), (e: Error) => e.name === "TombstonedRecordError");
  assert.equal(noteSourceMod.isNoteDeletionMarker((await dbMod.getSource("u4-note-1"))!), true, "マーカーのまま");

  // tombstone store破損時はマーカー例外も開かない（fail-closed）
  const cur = (await dbMod.readMemoryRepairSettings([dbMod.TOMBSTONES_KEY]))[dbMod.TOMBSTONES_KEY] ?? null;
  await dbMod.commitMaintenanceRestore({ memories: [], conversations: [], outbox: [], syncLedger: [], settings: [{ key: dbMod.TOMBSTONES_KEY, expectCurrent: cur, target: "{broken" }] });
  assert.equal(await dbMod.getSourceTombstoneState("u4-note-1"), "corrupt");
  await assert.rejects(() => dbMod.putSourceWithOutbox(noteSourceMod.makeNoteDeletionMarker(body, U4_T3)), (e: Error) => e.name === "TombstonedRecordError");
  await assert.rejects(() => dbMod.saveSource(marker), (e: Error) => e.name === "TombstonedRecordError");
  assert.equal(await dbMod.restoreSourceIfNotNewer(marker), "tombstoned");
  await dbMod.commitMaintenanceRestore({ memories: [], conversations: [], outbox: [], syncLedger: [], settings: [{ key: dbMod.TOMBSTONES_KEY, expectCurrent: "{broken", target: cur ?? "{}" }] });
  await u4SetTombstones((map) => { delete map["source:u4-note-1"]; delete map["source:u4-note-gone"]; });
});

test("unit4-1 write-back gate: unconfirmed held, confirm resumes, invalidate re-holds, suspended never resumes by confirmation", async () => {
  await dbMod.clearNoteInvalidationState();
  const captured = noteSourceMod.withNoteCaptureState(u4Note("u4-gate-1", "本文"), {
    capturedHash: noteSourceMod.noteContentHash("本文"), currentMemoryIds: ["u4-gm-1"],
  });
  await dbMod.putSourceWithOutbox(captured);
  const entry = await dbMod.putMemoryObjectWithOutbox(u4Mem("u4-gm-1", "u4-gate-1"), "memory", U4_T2);
  assert.equal(entry.status, "held");
  assert.equal(entry.heldReason, "note-source-unconfirmed", "確認前は保留（canonical保存は止めない）");
  assert.ok(await dbMod.getMemoryObject("u4-gm-1"));
  assert.equal((await dbMod.listOutboxNeedingAttention()).some((e) => e.recordId === "u4-gm-1"), false, "注意喚起に出さない");
  assert.equal(await dbMod.retryOutboxEntry("memory:u4-gm-1", U4_T2), "held");
  assert.equal(await dbMod.requeueRecordForVault("memory", "u4-gm-1", T, U4_T2), "held");
  assert.equal(await dbMod.acceptOutboxDivergence("memory:u4-gm-1", await ev("memory:u4-gm-1"), U4_T2), "changed", "accepted divergenceで閉じない");
  // 別epochの確認は無視される
  const gate = await dbMod.readNoteInvalidationSnapshot();
  await dbMod.markNoteSourcesConfirmed(["u4-gate-1"], { vaultId: gate.vaultId, epoch: gate.epoch + 99 }, U4_T2);
  assert.equal((await dbMod.getVaultOutboxEntry("memory:u4-gm-1"))?.status, "held");
  // 確認で自動再開
  await dbMod.markNoteSourcesConfirmed(["u4-gate-1"], { vaultId: gate.vaultId, epoch: gate.epoch }, U4_T2);
  assert.equal((await dbMod.getVaultOutboxEntry("memory:u4-gm-1"))?.status, "pending");
  // セッション途中の無効化で保留へ戻る
  await dbMod.invalidateNoteSourcesConfirmed(["u4-gate-1"], U4_T3);
  const reheld = await dbMod.getVaultOutboxEntry("memory:u4-gm-1");
  assert.equal(reheld?.status, "held");
  assert.equal(reheld?.heldReason, "note-source-unconfirmed");
  await dbMod.markNoteSourcesConfirmed(["u4-gate-1"], undefined, U4_T3);
  assert.equal((await dbMod.getVaultOutboxEntry("memory:u4-gm-1"))?.status, "pending");
  // 編集で利用停止になったら、確認済みでも書き戻せない
  await dbMod.putSourceWithOutbox({ ...captured, content: "編集後", updatedAt: U4_T3 } as Source, U4_T3);
  const suspended = await dbMod.putMemoryObjectWithOutbox(u4Mem("u4-gm-1", "u4-gate-1", U4_T3), "memory", U4_T3);
  assert.equal(suspended.status, "held");
  assert.equal(suspended.heldReason, "note-memory-suspended");
  await dbMod.markNoteSourcesConfirmed(["u4-gate-1"], undefined, U4_T3);
  assert.equal((await dbMod.getVaultOutboxEntry("memory:u4-gm-1"))?.status, "held", "利用停止は確認で解除しない");
  // 通常Memory（会話由来）は止めない
  const normal = await dbMod.putMemoryObjectWithOutbox(memory("u4-normal-1"), "memory", U4_T3);
  assert.equal(normal.status, "pending");
  await dbMod.putSourceWithOutbox({ ...captured, updatedAt: "2026-12-16T03:00:00.000Z" } as Source, U4_T3);
});

test("unit4 write-back gate: previous session's confirmation is invalid after restart until re-confirmed", async () => {
  await dbMod.clearNoteInvalidationState();
  const captured = noteSourceMod.withNoteCaptureState(u4Note("u4-gate-2", "本文"), {
    capturedHash: noteSourceMod.noteContentHash("本文"), currentMemoryIds: ["u4-gm-2"],
  });
  await dbMod.putSourceWithOutbox(captured);
  await dbMod.markNoteSourcesConfirmed(["u4-gate-2"], undefined, U4_T2);
  assert.equal((await dbMod.putMemoryObjectWithOutbox(u4Mem("u4-gm-2", "u4-gate-2"), "memory", U4_T2)).status, "pending", "同セッションの確認済みは書き戻せる");
  // 再起動（新セッション）：保存された確認済み集合はそのままでは効かない。
  // 起動時flushがlight-checkより先に走っても、由来Memoryは保留される。
  dbMod.beginNewNoteGateSession("u4-restart-session");
  const snap = await dbMod.readNoteInvalidationSnapshot();
  assert.deepEqual(snap.confirmed?.sourceIds, [], "前セッションの確認済みは無効化される");
  const held = await dbMod.putMemoryObjectWithOutbox(u4Mem("u4-gm-2", "u4-gate-2", U4_T3), "memory", U4_T3);
  assert.equal(held.status, "held");
  assert.equal(held.heldReason, "note-source-unconfirmed", "再確認が済むまで保留");
  assert.ok(await dbMod.getMemoryObject("u4-gm-2"), "canonical保存は止めない");
  // 通常Memoryは再起動後も止めない
  assert.equal((await dbMod.putMemoryObjectWithOutbox(memory("u4-normal-2"), "memory", U4_T3)).status, "pending");
  // 再確認で自動再開し、その確認は現セッションのものとして記録される
  await dbMod.markNoteSourcesConfirmed(["u4-gate-2"], undefined, U4_T3);
  assert.equal((await dbMod.getVaultOutboxEntry("memory:u4-gm-2"))?.status, "pending");
  assert.deepEqual((await dbMod.readNoteInvalidationSnapshot()).confirmed?.sourceIds, ["u4-gate-2"]);
});

test("unit4-1 overlay: record subtracts and holds, release conditions, persistence, bootstrap re-registration", async () => {
  await dbMod.clearNoteInvalidationState();
  const captured = noteSourceMod.withNoteCaptureState(u4Note("u4-ov-1", "本文"), {
    capturedHash: noteSourceMod.noteContentHash("本文"), currentMemoryIds: ["u4-om-1"],
  });
  await dbMod.putSourceWithOutbox(captured);
  await dbMod.markNoteSourcesConfirmed(["u4-ov-1"], undefined, U4_T2);
  assert.equal((await dbMod.putMemoryObjectWithOutbox(u4Mem("u4-om-1", "u4-ov-1"), "memory", U4_T2)).status, "pending");
  // 世代交代overlay（新世代は別集合）：旧世代は減算され保留
  assert.equal(await dbMod.recordNoteOverlay("u4-ov-1", {
    kind: "superseded", vaultUpdatedAt: U4_T2, currentMemoryIds: ["u4-om-new"],
    capturedHash: noteSourceMod.noteContentHash("新しい本文"),
  }, U4_T2), true);
  const e = await dbMod.getVaultOutboxEntry("memory:u4-om-1");
  assert.equal(e?.status, "held");
  assert.equal(e?.heldReason, "note-memory-suspended");
  // 再起動維持（settingsから読み直せる）＋同一Vault再接続では保持
  const snap = await dbMod.readNoteInvalidationSnapshot();
  assert.equal(snap.overlay?.entries["u4-ov-1"]?.kind, "superseded");
  // Capture着地だけ（集合不一致）では解除しない
  assert.equal(await dbMod.releaseNoteOverlay("u4-ov-1", { kind: "body-reflected", localCurrentMemoryIds: ["u4-om-1"] }, U4_T3), false);
  // 本文反映で集合一致なら解除し、保留が再開する
  assert.equal(await dbMod.releaseNoteOverlay("u4-ov-1", { kind: "body-reflected", localCurrentMemoryIds: ["u4-om-new"] }, U4_T3), true);
  assert.equal((await dbMod.getVaultOutboxEntry("memory:u4-om-1"))?.status, "pending", "解除後は現行集合で有効");
  // 削除overlay：再編集・Capture着地相当では解除せず、マーカー適用でのみ解除
  assert.equal(await dbMod.recordNoteOverlay("u4-ov-1", { kind: "deleted", deletedAt: U4_T3, vaultUpdatedAt: U4_T3 }, U4_T3), true);
  assert.equal((await dbMod.getVaultOutboxEntry("memory:u4-om-1"))?.heldReason, "note-memory-suspended");
  assert.equal(await dbMod.releaseNoteOverlay("u4-ov-1", { kind: "body-reflected", localCurrentMemoryIds: ["u4-om-1"] }, U4_T3), false);
  assert.equal(await dbMod.releaseNoteOverlay("u4-ov-1", { kind: "reedit-capture-projected", localCapturedHash: noteSourceMod.noteContentHash("再編集"), projectionProof: true }, U4_T3), false);
  assert.equal(await dbMod.releaseNoteOverlay("u4-ov-1", { kind: "marker-applied" }, U4_T3), true);
  assert.equal((await dbMod.getVaultOutboxEntry("memory:u4-om-1"))?.status, "pending");
  // bootstrap再登録：done同一版はheld化しない。held（note理由）で有効に戻ったものは再登録でpendingへ
  const doneEntry = { ...(await dbMod.getVaultOutboxEntry("memory:u4-om-1"))!, status: "done" as const, heldReason: null };
  await dbMod.putVaultOutboxEntry(doneEntry as never);
  assert.equal((await dbMod.putMemoryObjectWithOutbox(u4Mem("u4-om-1", "u4-ov-1"), "memory", U4_T3, true)).status, "done", "done同一版はそのまま");
  await dbMod.recordNoteOverlay("u4-ov-1", { kind: "deleted", deletedAt: U4_T3, vaultUpdatedAt: U4_T3 }, U4_T3);
  const heldEntry = { ...(await dbMod.getVaultOutboxEntry("memory:u4-om-1"))!, status: "held" as const, heldReason: "note-memory-suspended" };
  await dbMod.putVaultOutboxEntry(heldEntry as never);
  assert.equal((await dbMod.findUnchangedRegistrations("memory", [u4Mem("u4-om-1", "u4-ov-1")])).has("u4-om-1"), false, "note-heldは再登録対象");
  await dbMod.releaseNoteOverlay("u4-ov-1", { kind: "conflict-accept-delete" }, U4_T3);
  assert.equal((await dbMod.putMemoryObjectWithOutbox(u4Mem("u4-om-1", "u4-ov-1"), "memory", U4_T3, true)).status, "pending");
  await dbMod.clearNoteInvalidationState();
});

test("unit4-1 tombstone fields and parent guard: Memory tombstone carries sourceId/sourceType; Source cascade is never lifted", async () => {
  await dbMod.putMemoryObject(u4Mem("u4-tm-1", "u4-ov-1"));
  await dbMod.deleteMemoryByUser("u4-tm-1", U4_T2);
  const t = await dbMod.getTombstone("memory", "u4-tm-1");
  assert.equal(t?.sourceId, "u4-ov-1");
  assert.equal(t?.sourceType, "note");
  await u4SetTombstones((map) => {
    map["source:u4-ov-1"] = { v: 1, kind: "source", id: "u4-ov-1", deletedAt: U4_T2, vault: "absent", cascade: true, sourceType: "note" };
  });
  const child = (await dbMod.getTombstone("memory", "u4-tm-1"))!;
  const parent = (await dbMod.getTombstone("source", "u4-ov-1"))!;
  assert.equal(await dbMod.clearTombstoneForRestoreIfUnchanged(child), "parent-guard", "子は単独で戻せない");
  assert.equal(await dbMod.clearTombstoneForRestoreIfUnchanged(parent), "parent-guard", "Source cascade自体も戻せない");
  assert.equal(await dbMod.clearTombstoneIfUnchanged(parent), false, "purge経路でも消えない");
  assert.equal(await dbMod.clearTombstoneIfUnchanged(child), false);
  await dbMod.clearTombstone("source", "u4-ov-1");
  assert.ok(await dbMod.getTombstone("source", "u4-ov-1"), "plain clearでも消えない");
  // cascade判定は metadata 複写だけの形でも効く
  assert.equal(await dbMod.isMemoryBlockedByTombstone({
    id: "u4-tm-2", metadata: { sourceDetail: { sourceId: "u4-ov-1" } },
  } as never), true);
  await u4SetTombstones((map) => { delete map["source:u4-ov-1"]; delete map["memory:u4-tm-1"]; });
});

test("unit4-1 epoch binding and switch clearing: epoch advance invalidates confirmation but keeps overlay; clearMemoryData clears both", async () => {
  await dbMod.clearNoteInvalidationState();
  const captured = noteSourceMod.withNoteCaptureState(u4Note("u4-ep-1", "本文"), {
    capturedHash: noteSourceMod.noteContentHash("本文"), currentMemoryIds: ["u4-em-1"],
  });
  await dbMod.putSourceWithOutbox(captured);
  await dbMod.markNoteSourcesConfirmed(["u4-ep-1"], undefined, U4_T2);
  await dbMod.recordNoteOverlay("u4-ep-1", {
    kind: "superseded", vaultUpdatedAt: U4_T2, currentMemoryIds: ["u4-em-1"],
    capturedHash: noteSourceMod.noteContentHash("本文"),
  }, U4_T2);
  assert.equal((await dbMod.putMemoryObjectWithOutbox(u4Mem("u4-em-1", "u4-ep-1"), "memory", U4_T2)).status, "pending");
  const epoch = await dbMod.getActiveVaultEpoch();
  await dbMod.bumpActiveVaultEpoch(epoch);
  const snap = await dbMod.readNoteInvalidationSnapshot();
  assert.equal(snap.overlay?.entries["u4-ep-1"]?.kind, "superseded", "同一Vaultではoverlay保持");
  const held = await dbMod.putMemoryObjectWithOutbox(u4Mem("u4-em-1", "u4-ep-1", U4_T3), "memory", U4_T3);
  assert.equal(held.heldReason, "note-source-unconfirmed", "epoch進行で確認済みは無効");
  // 保存先切替commit（clearMemoryData）で overlay・確認済みとも消える
  await dbMod.clearMemoryData();
  const after = await dbMod.readNoteInvalidationSnapshot();
  assert.deepEqual(after.overlay?.entries, {});
  assert.deepEqual(after.confirmed?.sourceIds, []);
});

// ===========================================================================
// 入り口再編・単位4-2：メモ削除のローカル確定（deleteNoteByUser）
// ===========================================================================

test("unit4-2 deleteNoteByUser: all generations deleted, marker + tombstones in one tx, other records and will untouched", async () => {
  const note = noteSourceMod.withNoteCaptureState(u4Note("u42-note-1", "秘密の本文タイトル"), {
    capturedHash: noteSourceMod.noteContentHash("秘密の本文タイトル"), currentMemoryIds: ["u42-cur"],
  });
  await dbMod.putSourceWithOutbox(note);
  const other = u4Note("u42-note-2", "残るメモ");
  await dbMod.putSourceWithOutbox(other);
  // 現行世代・旧世代・未知世代・metadata複写のみの形
  await dbMod.putMemoryObjectWithOutbox(u4Mem("u42-cur", "u42-note-1"));
  await dbMod.putMemoryObjectWithOutbox(u4Mem("u42-old", "u42-note-1"));
  await dbMod.putMemoryObjectWithOutbox(u4Mem("u42-unknown", "u42-note-1"));
  const copyOnly = {
    ...memory("u42-copy"), conversationId: undefined, sourceId: undefined,
    metadata: { ...meta, sourceType: "note", sourceDetail: { sourceId: "u42-note-1" } },
  } as unknown as MemoryObject;
  await dbMod.putMemoryObjectWithOutbox(copyOnly);
  // 他記録由来（会話・他メモ）とLink他端
  const convMem = { ...memory("u42-conv"), links: [{ sourceId: "u42-conv", targetId: "u42-cur", type: "related", strength: 0.5, reason: "r", createdAt: T }] } as unknown as MemoryObject;
  await dbMod.putMemoryObjectWithOutbox(convMem);
  await dbMod.putMemoryObjectWithOutbox(u4Mem("u42-other-mem", "u42-note-2"));
  // Capture試行記録・worklist・意思記録（settings）
  await dbMod.saveNoteCaptureAttemptsRaw(JSON.stringify({ "u42-note-1": { hash: "h", at: T }, "u42-note-2": { hash: "h2", at: T } }));
  const willKey = "profileWill:v1:test";
  const setSetting = async (key: string, value: string) => {
    const cur = (await dbMod.readMemoryRepairSettings([key]))[key] ?? null;
    await dbMod.commitMaintenanceRestore({ memories: [], conversations: [], outbox: [], syncLedger: [], settings: [{ key, expectCurrent: cur, target: value }] });
  };
  await setSetting(dbMod.NOTE_CLEANUP_WORKLIST_KEY, JSON.stringify([
    { sourceId: "u42-note-1", capturedHash: "h", supersededIds: ["u42-old"], landedAt: T },
    { sourceId: "u42-note-2", capturedHash: "h2", supersededIds: [], landedAt: T },
  ]));
  await setSetting(willKey, JSON.stringify([{ id: "will-1", text: "意思" }]));

  const result = await dbMod.deleteNoteByUser(
    { id: "u42-note-1", updatedAt: note.updatedAt, contentHash: noteSourceMod.noteContentHash(note.content) }, U4_T2);
  assert.equal(result.status, "deleted");
  assert.equal(result.status === "deleted" && result.memoriesDeleted, 4);
  for (const id of ["u42-cur", "u42-old", "u42-unknown", "u42-copy"]) {
    assert.equal(await dbMod.getMemoryObject(id), undefined, `${id} deleted`);
    const tomb = await dbMod.getTombstone("memory", id);
    assert.equal(tomb?.sourceId, "u42-note-1", `${id} tombstone sourceId`);
    assert.equal(tomb?.sourceType, "note", `${id} tombstone sourceType`);
  }
  const marker = await dbMod.getSource("u42-note-1");
  assert.ok(marker && noteSourceMod.isNoteDeletionMarker(marker), "canonical is the marker");
  assert.equal(marker!.content, "");
  assert.equal(marker!.title, "削除済み");
  assert.equal((await dbMod.getVaultOutboxEntry("source:u42-note-1"))?.recordUpdatedAt, marker!.updatedAt, "marker queued for projection");
  assert.equal((await dbMod.getVaultOutboxEntry("source:u42-note-1"))?.status, "pending");
  const sourceTomb = await dbMod.getTombstone("source", "u42-note-1");
  assert.equal(sourceTomb?.cascade, true);
  assert.equal(sourceTomb?.sourceType, "note");
  assert.equal(sourceTomb?.markerCreatedAt, marker!.createdAt);
  assert.equal(sourceTomb?.markerUpdatedAt, marker!.updatedAt);
  assert.equal(sourceTomb?.deletedSourceUpdatedAt, note.updatedAt);
  // 他記録・他メモ・意思は無傷、Link他端は掃除される
  assert.equal((await dbMod.getSource("u42-note-2"))?.content, "残るメモ");
  assert.ok(await dbMod.getMemoryObject("u42-other-mem"));
  const convAfter = await dbMod.getMemoryObject("u42-conv");
  assert.ok(convAfter, "conversation memory kept");
  assert.deepEqual(convAfter!.links, [], "link to deleted memory removed");
  assert.equal((await dbMod.readMemoryRepairSettings([willKey]))[willKey], JSON.stringify([{ id: "will-1", text: "意思" }]), "will untouched");
  const attempts = JSON.parse((await dbMod.loadNoteCaptureAttemptsRaw())!);
  assert.deepEqual(Object.keys(attempts), ["u42-note-2"], "capture attempt of the deleted note removed only");
  const worklist = JSON.parse((await dbMod.readMemoryRepairSettings([dbMod.NOTE_CLEANUP_WORKLIST_KEY]))[dbMod.NOTE_CLEANUP_WORKLIST_KEY]!);
  assert.deepEqual(worklist.map((e: { sourceId: string }) => e.sourceId), ["u42-note-2"], "worklist entry of the deleted note removed only");
  // Capture実行中の着地はtombstoneで止まる（単位3の着地tx）
  await assert.rejects(
    () => dbMod.commitNoteCaptureResult(note, [u4Mem("u42-late", "u42-note-1")], U4_T3),
    (e: Error) => e.name === "TombstonedRecordError");
  assert.equal(await dbMod.getMemoryObject("u42-late"), undefined);
  // 再削除は not-found（マーカーは対象でない）
  assert.equal((await dbMod.deleteNoteByUser(
    { id: "u42-note-1", updatedAt: marker!.updatedAt, contentHash: noteSourceMod.noteContentHash("") }, U4_T3)).status, "not-found");
});

test("unit4-2 deleteNoteByUser: version mismatch writes nothing; tx failure rolls back everything", async () => {
  const note = u4Note("u42-note-3", "版の本文");
  await dbMod.putSourceWithOutbox(note);
  await dbMod.putMemoryObjectWithOutbox(u4Mem("u42-m3", "u42-note-3"));
  // 別タブ編集（updatedAt進行）・本文だけ変化の両方で中止
  assert.equal((await dbMod.deleteNoteByUser(
    { id: "u42-note-3", updatedAt: U4_T2, contentHash: noteSourceMod.noteContentHash("版の本文") }, U4_T3)).status, "version-changed");
  assert.equal((await dbMod.deleteNoteByUser(
    { id: "u42-note-3", updatedAt: note.updatedAt, contentHash: noteSourceMod.noteContentHash("別の本文") }, U4_T3)).status, "version-changed");
  assert.equal((await dbMod.getSource("u42-note-3"))?.content, "版の本文", "nothing written");
  assert.ok(await dbMod.getMemoryObject("u42-m3"));
  assert.equal(await dbMod.getTombstone("source", "u42-note-3"), undefined);
  // tx途中の書き込み失敗では全て巻き戻る（原子性）
  fakeIdbMod.__failNextPutOn("tsumugi", "sources");
  await assert.rejects(dbMod.deleteNoteByUser(
    { id: "u42-note-3", updatedAt: note.updatedAt, contentHash: noteSourceMod.noteContentHash("版の本文") }, U4_T3));
  assert.equal((await dbMod.getSource("u42-note-3"))?.content, "版の本文", "marker not left behind");
  assert.ok(await dbMod.getMemoryObject("u42-m3"), "memory not left deleted");
  assert.equal(await dbMod.getTombstone("source", "u42-note-3"), undefined, "tombstone not left behind");
  assert.equal(await dbMod.getTombstone("memory", "u42-m3"), undefined);
});

// ===========================================================================
// 入り口再編・単位4-3：旧世代掃除 worklist 記録とローカル確定
// ===========================================================================

async function u43SetWorklistRaw(value: string): Promise<void> {
  const cur = (await dbMod.readMemoryRepairSettings([dbMod.NOTE_CLEANUP_WORKLIST_KEY]))[dbMod.NOTE_CLEANUP_WORKLIST_KEY] ?? null;
  await dbMod.commitMaintenanceRestore({ memories: [], conversations: [], outbox: [], syncLedger: [], settings: [{ key: dbMod.NOTE_CLEANUP_WORKLIST_KEY, expectCurrent: cur, target: value }] });
}

test("unit4-3 worklist: Capture landing records the superseded generation (normal and zero-Memory); non-landing adds nothing", async () => {
  await u43SetWorklistRaw("[]");
  const v1 = u4Note("u43-note-1", "最初の本文");
  await dbMod.putSourceWithOutbox(v1);
  await dbMod.commitNoteCaptureResult(v1, [u4Mem("u43-m1", "u43-note-1"), u4Mem("u43-m2", "u43-note-1")], U4_T2);
  assert.deepEqual(await dbMod.loadNoteCleanupWorklist(), [], "first Capture supersedes nothing");

  // 編集→再Capture：旧世代が worklist へ（新世代 ID は含まない）
  const edited = { ...(await dbMod.getSource("u43-note-1"))!, content: "書き換えた本文", updatedAt: U4_T3 } as Source;
  await dbMod.putSourceWithOutbox(edited);
  // 着地しない Capture（本文変化・二重着地・lineage違反）では増えない
  assert.equal((await dbMod.commitNoteCaptureResult(v1, [u4Mem("u43-stale", "u43-note-1")], U4_T3)).outcome, "source-changed");
  await assert.rejects(() => dbMod.commitNoteCaptureResult(edited, [u4Mem("u43-x", "other-note")], U4_T3),
    (e: Error) => e.name === "MemoryLineageViolationError");
  assert.deepEqual(await dbMod.loadNoteCleanupWorklist(), [], "failed / non-landing Capture records nothing");

  await dbMod.commitNoteCaptureResult(edited, [u4Mem("u43-m3", "u43-note-1")], "2026-12-16T03:00:00.000Z");
  const worklist = await dbMod.loadNoteCleanupWorklist();
  assert.equal(worklist?.length, 1);
  assert.equal(worklist![0].sourceId, "u43-note-1");
  assert.equal(worklist![0].capturedHash, noteSourceMod.noteContentHash("書き換えた本文"));
  assert.deepEqual(worklist![0].supersededIds, ["u43-m1", "u43-m2"]);
  assert.ok(await dbMod.getMemoryObject("u43-m1"), "landing itself does not physically delete the old generation");

  // 正常0件 Capture でも旧世代は記録される
  const edited2 = { ...(await dbMod.getSource("u43-note-1"))!, content: "特に何もない", updatedAt: "2026-12-16T04:00:00.000Z" } as Source;
  await dbMod.putSourceWithOutbox(edited2);
  await dbMod.commitNoteCaptureResult(edited2, [], "2026-12-16T05:00:00.000Z");
  const after = await dbMod.loadNoteCleanupWorklist();
  assert.equal(after?.length, 2);
  assert.deepEqual(after![1].supersededIds, ["u43-m3"], "zero-Memory landing supersedes the previous generation");
  // 二重着地では増えない
  assert.equal((await dbMod.commitNoteCaptureResult(await dbMod.getSource("u43-note-1") as Source, [], "2026-12-16T06:00:00.000Z")).outcome, "already-captured");
  assert.equal((await dbMod.loadNoteCleanupWorklist())?.length, 2);
});

test("unit4-3 local cleanup tx: rechecks the current set, deletes only the superseded generation, stamps cleanup tombstones", async () => {
  await u43SetWorklistRaw("[]");
  const note = noteSourceMod.withNoteCaptureState(u4Note("u43-note-2", "現在の本文"), {
    capturedHash: noteSourceMod.noteContentHash("現在の本文"), currentMemoryIds: ["u43-cur"],
  });
  await dbMod.putSourceWithOutbox(note);
  await dbMod.putMemoryObjectWithOutbox(u4Mem("u43-cur", "u43-note-2"));
  await dbMod.putMemoryObjectWithOutbox(u4Mem("u43-old1", "u43-note-2"));
  await dbMod.putMemoryObjectWithOutbox(u4Mem("u43-old2", "u43-note-2"));
  await dbMod.putMemoryObjectWithOutbox(u4Mem("u43-unknown", "u43-note-2"));
  const entry = {
    sourceId: "u43-note-2", capturedHash: noteSourceMod.noteContentHash("現在の本文"),
    supersededIds: ["u43-old1", "u43-old2", "u43-cur"], landedAt: U4_T2,
  };
  await u43SetWorklistRaw(JSON.stringify([entry]));
  const result = await dbMod.deleteSupersededNoteMemories(entry, U4_T3);
  assert.equal(result.status, "deleted");
  if (result.status !== "deleted") return;
  assert.equal(result.ownerId, "u43-old1");
  assert.deepEqual(result.droppedIds, ["u43-cur"], "an id back in the current set is never deleted");
  assert.equal(await dbMod.getMemoryObject("u43-old1"), undefined);
  assert.equal(await dbMod.getMemoryObject("u43-old2"), undefined);
  assert.ok(await dbMod.getMemoryObject("u43-cur"), "current generation kept");
  assert.ok(await dbMod.getMemoryObject("u43-unknown"), "unknown generation is not a cleanup target");
  const owner = await dbMod.getTombstone("memory", "u43-old1");
  assert.equal(owner?.noteCleanup, true);
  assert.equal(owner?.cleanupSourceId, "u43-note-2");
  assert.deepEqual(owner?.cleanupIds, ["u43-old1", "u43-old2"], "one generation = one plan");
  const child = await dbMod.getTombstone("memory", "u43-old2");
  assert.equal(child?.noteCleanup, true);
  assert.equal(child?.physicalDeletionParent, "u43-old1");
  assert.equal(child?.cleanupIds, undefined);
  // worklist は Vault 計画完了まで残り、対象集合へ揃えられる
  assert.deepEqual((await dbMod.loadNoteCleanupWorklist())![0].supersededIds, ["u43-old1", "u43-old2"]);
  // 掃除 tombstone は戻せない
  assert.equal(await dbMod.clearTombstoneForRestoreIfUnchanged(owner!), "parent-guard");
  await dbMod.clearTombstone("memory", "u43-old1");
  assert.ok(await dbMod.getTombstone("memory", "u43-old1"), "cleanup tombstone is never lifted");
});

test("unit4-3 local cleanup tx: held while uncaptured / marker; conflict resolution back to the old body revalidates the old Memory", async () => {
  await u43SetWorklistRaw("[]");
  const captured = noteSourceMod.withNoteCaptureState(u4Note("u43-note-3", "旧本文"), {
    capturedHash: noteSourceMod.noteContentHash("旧本文"), currentMemoryIds: ["u43-restore-mem"],
  });
  await dbMod.putSourceWithOutbox(captured);
  await dbMod.putMemoryObjectWithOutbox(u4Mem("u43-restore-mem", "u43-note-3"));
  // 編集して再Capture（新世代）→ worklist に旧世代
  const edited = { ...(await dbMod.getSource("u43-note-3"))!, content: "新本文", updatedAt: U4_T2 } as Source;
  await dbMod.putSourceWithOutbox(edited);
  await dbMod.commitNoteCaptureResult(edited, [u4Mem("u43-new-mem", "u43-note-3")], U4_T3);
  const entry = (await dbMod.loadNoteCleanupWorklist())![0];
  assert.deepEqual(entry.supersededIds, ["u43-restore-mem"]);
  // 競合解決で旧本文へ戻る（投影 held 中の掃除はゲートで保持され、ここでは
  // ローカル tx の再確認が最後の砦）：旧 Memory は消えず、再び現行になる
  const restored = { ...captured, updatedAt: "2026-12-16T04:00:00.000Z" } as Source;
  await dbMod.putSourceWithOutbox(restored);
  const result = await dbMod.deleteSupersededNoteMemories(entry, "2026-12-16T05:00:00.000Z");
  assert.equal(result.status, "dropped", "id back in the current set drops out of the worklist");
  assert.ok(await dbMod.getMemoryObject("u43-restore-mem"), "old Memory survives conflict resolution back to the old body");
  assert.deepEqual(await dbMod.loadNoteCleanupWorklist(), []);
  // 未捕捉（編集直後）では保持
  const editedAgain = { ...(await dbMod.getSource("u43-note-3"))!, content: "さらに編集", updatedAt: "2026-12-16T06:00:00.000Z" } as Source;
  await dbMod.putSourceWithOutbox(editedAgain);
  const held = await dbMod.deleteSupersededNoteMemories(
    { sourceId: "u43-note-3", capturedHash: noteSourceMod.noteContentHash("旧本文"), supersededIds: ["u43-restore-mem"], landedAt: U4_T3 },
    "2026-12-16T07:00:00.000Z");
  assert.deepEqual(held, { status: "held", reason: "source-not-captured" });
  assert.ok(await dbMod.getMemoryObject("u43-restore-mem"));
});

test("unit4-3 body restored and recaptured: the intermediate generation is cleaned, the restored body gets a fresh generation", async () => {
  await u43SetWorklistRaw("[]");
  const v1 = u4Note("u43-note-4", "元の本文");
  await dbMod.putSourceWithOutbox(v1);
  await dbMod.commitNoteCaptureResult(v1, [u4Mem("u43-g1", "u43-note-4")], U4_T2);
  const edited = { ...(await dbMod.getSource("u43-note-4"))!, content: "別の本文", updatedAt: U4_T3 } as Source;
  await dbMod.putSourceWithOutbox(edited);
  await dbMod.commitNoteCaptureResult(edited, [u4Mem("u43-g2", "u43-note-4")], "2026-12-16T03:00:00.000Z");
  // 本文を元へ戻して再Capture：新ID世代ができ、直前世代が掃除対象になる
  const back = { ...(await dbMod.getSource("u43-note-4"))!, content: "元の本文", updatedAt: "2026-12-16T04:00:00.000Z" } as Source;
  await dbMod.putSourceWithOutbox(back);
  await dbMod.commitNoteCaptureResult(back, [u4Mem("u43-g3", "u43-note-4")], "2026-12-16T05:00:00.000Z");
  const worklist = await dbMod.loadNoteCleanupWorklist();
  assert.deepEqual(worklist?.map((e) => e.supersededIds), [["u43-g1"], ["u43-g2"]]);
  for (const e of worklist!) {
    const r = await dbMod.deleteSupersededNoteMemories(e, "2026-12-16T06:00:00.000Z");
    assert.equal(r.status, "deleted");
  }
  assert.equal(await dbMod.getMemoryObject("u43-g1"), undefined);
  assert.equal(await dbMod.getMemoryObject("u43-g2"), undefined);
  assert.ok(await dbMod.getMemoryObject("u43-g3"), "restored body's fresh generation is current and kept");
});

// ===========================================================================
// 入り口再編・単位4-5：着地前確認（処理開始後にメモを編集・削除した場合）
// ===========================================================================

test("unit4-5 conversation save: reply from invalidated note material is refused in the save transaction; user turn alone still saves", async () => {
  await dbMod.clearNoteInvalidationState();
  const captured = noteSourceMod.withNoteCaptureState(u4Note("u45-note-1", "転職したい"), {
    capturedHash: noteSourceMod.noteContentHash("転職したい"), currentMemoryIds: ["u45-m1"],
  });
  await dbMod.putSourceWithOutbox(captured);
  await dbMod.putMemoryObjectWithOutbox(u4Mem("u45-m1", "u45-note-1"));
  const userOnly = { ...conversation("u45-conv-1", U4_T2), status: "active" as const, endedAt: undefined };
  await dbMod.putConversationWithOutbox(userOnly);
  // 生成中にメモを編集（旧Memoryは利用停止になる）
  await dbMod.putSourceWithOutbox({ ...captured, content: "転職するつもりはない", updatedAt: U4_T3 } as Source);
  const withReply = {
    ...userOnly, updatedAt: "2026-12-16T03:00:00.000Z",
    turns: [...userOnly.turns, { role: "ai" as const, content: "転職の話ですね", timestamp: U4_T3 }],
  };
  await assert.rejects(
    () => dbMod.putConversationWithOutbox(withReply, undefined, false, { noteMaterialIds: ["u45-m1"] }),
    (e: Error) => e.name === "NoteMaterialInvalidatedError",
  );
  const stored = await dbMod.getConversation("u45-conv-1");
  assert.equal(stored?.turns.length, 1, "AI応答は正式記録に残らず、ユーザーターンは保持される");
  assert.equal((await dbMod.getVaultOutboxEntry("conversation:u45-conv-1"))?.recordUpdatedAt, U4_T2, "outboxも進まない");
  // 材料が有効なままなら従来どおり保存できる（再試行で新しい材料から生成した応答）
  await dbMod.putSourceWithOutbox({ ...captured, updatedAt: "2026-12-16T04:00:00.000Z" } as Source);
  await dbMod.putConversationWithOutbox(withReply, undefined, false, { noteMaterialIds: ["u45-m1"] });
  assert.equal((await dbMod.getConversation("u45-conv-1"))?.turns.length, 2);
  // 材料なしの保存は従来どおり（通常会話の回帰なし）
  await dbMod.putConversationWithOutbox(conversation("u45-conv-2", U4_T2));
  assert.ok(await dbMod.getConversation("u45-conv-2"));
});

test("unit4-5 conversation Capture: related note candidate invalidated during generation lands nothing (whole result is a retry target)", async () => {
  await dbMod.clearNoteInvalidationState();
  const captured = noteSourceMod.withNoteCaptureState(u4Note("u45-note-2", "関連候補の本文"), {
    capturedHash: noteSourceMod.noteContentHash("関連候補の本文"), currentMemoryIds: ["u45-rel-1"],
  });
  await dbMod.putSourceWithOutbox(captured);
  await dbMod.putMemoryObjectWithOutbox(u4Mem("u45-rel-1", "u45-note-2"));
  const conv = { ...conversation("u45-conv-3", U4_T2), status: "active" as const, endedAt: undefined, memoryObjectIds: ["u45-new-1"] };
  const newMem = { ...memory("u45-new-1", U4_T3), conversationId: "u45-conv-3" };
  // Capture生成中に関連候補メモを編集
  await dbMod.putSourceWithOutbox({ ...captured, content: "書き換えた本文", updatedAt: U4_T3 } as Source);
  const refused = await dbMod.commitCaptureResult(
    { ...conv, status: "captured", updatedAt: U4_T3 },
    [{ memory: newMem, recordType: "memory" }],
    U4_T2, U4_T3, { relatedNoteCandidateIds: ["u45-rel-1"] },
  );
  assert.equal(refused.outcome, "related-invalidated");
  assert.equal(await dbMod.getMemoryObject("u45-new-1"), undefined, "新規Memoryは着地しない（部分除去もしない）");
  assert.equal(await dbMod.getConversation("u45-conv-3"), undefined, "会話もcapturedにならず再試行対象のまま");
  // 候補が有効なままなら従来どおり着地する
  await dbMod.putSourceWithOutbox({ ...captured, updatedAt: "2026-12-16T04:00:00.000Z" } as Source);
  const committed = await dbMod.commitCaptureResult(
    { ...conv, status: "captured", updatedAt: U4_T3 },
    [{ memory: newMem, recordType: "memory" }],
    U4_T2, U4_T3, { relatedNoteCandidateIds: ["u45-rel-1"] },
  );
  assert.equal(committed.outcome, "committed");
  assert.ok(await dbMod.getMemoryObject("u45-new-1"));
});

test("unit4-5 note Capture: other-note related candidate invalidated during generation lands nothing; note stays uncaptured for manual retry", async () => {
  await dbMod.clearNoteInvalidationState();
  const related = noteSourceMod.withNoteCaptureState(u4Note("u45-note-3", "他メモの本文"), {
    capturedHash: noteSourceMod.noteContentHash("他メモの本文"), currentMemoryIds: ["u45-rel-2"],
  });
  await dbMod.putSourceWithOutbox(related);
  await dbMod.putMemoryObjectWithOutbox(u4Mem("u45-rel-2", "u45-note-3"));
  const target = u4Note("u45-note-4", "対象メモの本文");
  await dbMod.putSourceWithOutbox(target);
  // 生成中に関連候補メモを削除（マーカー化）
  await dbMod.putSourceWithOutbox(noteSourceMod.makeNoteDeletionMarker(related, U4_T3));
  const refused = await dbMod.commitNoteCaptureResult(target, [u4Mem("u45-new-2", "u45-note-4")], U4_T3, { relatedNoteCandidateIds: ["u45-rel-2"] });
  assert.equal(refused.outcome, "related-invalidated");
  assert.equal(await dbMod.getMemoryObject("u45-new-2"), undefined);
  assert.equal(noteSourceMod.readNoteCaptureState((await dbMod.getSource("u45-note-4"))!)?.capturedHash, undefined, "対象メモは未捕捉のまま（手動再試行対象）");
  // 関連候補なしの通常着地は従来どおり
  const committed = await dbMod.commitNoteCaptureResult(target, [u4Mem("u45-new-2", "u45-note-4")], "2026-12-16T04:00:00.000Z");
  assert.equal(committed.outcome, "committed");
});

test("unit4-5 Connect: link with a suspended note endpoint does not land in the Link transaction; usable endpoints link as before", async () => {
  await dbMod.clearNoteInvalidationState();
  const captured = noteSourceMod.withNoteCaptureState(u4Note("u45-note-5", "起点メモの本文"), {
    capturedHash: noteSourceMod.noteContentHash("起点メモの本文"), currentMemoryIds: ["u45-origin"],
  });
  await dbMod.putSourceWithOutbox(captured);
  await dbMod.putMemoryObjectWithOutbox(u4Mem("u45-origin", "u45-note-5"));
  await dbMod.putMemoryObjectWithOutbox({ ...memory("u45-target"), conversationId: "c-other" });
  const link = {
    id: "u45-link-1", sourceId: "u45-origin", targetId: "u45-target", axis: "theme" as const,
    reason: "つながり", contrast: false, strength: 0.9, createdBy: "ai-inference" as const, createdAt: U4_T2,
  };
  // 判定中に起点メモを編集
  await dbMod.putSourceWithOutbox({ ...captured, content: "編集後の本文", updatedAt: U4_T3 } as Source);
  assert.deepEqual(await dbMod.addMemoryLinkDurably(link as never), [], "起点無効化ではLinkを書かない");
  assert.equal((await dbMod.getMemoryObject("u45-origin"))?.links.length, 0);
  assert.equal((await dbMod.getMemoryObject("u45-target"))?.links.length, 0);
  // 候補側が無効化された場合も同じ
  await dbMod.putSourceWithOutbox({ ...captured, updatedAt: "2026-12-16T04:00:00.000Z" } as Source);
  const candidateNote = noteSourceMod.withNoteCaptureState(u4Note("u45-note-6", "候補メモの本文"), {
    capturedHash: noteSourceMod.noteContentHash("候補メモの本文"), currentMemoryIds: ["u45-candidate"],
  });
  await dbMod.putSourceWithOutbox(candidateNote);
  await dbMod.putMemoryObjectWithOutbox(u4Mem("u45-candidate", "u45-note-6"));
  await dbMod.putSourceWithOutbox({ ...candidateNote, content: "候補を編集", updatedAt: U4_T3 } as Source);
  const link2 = { ...link, id: "u45-link-2", targetId: "u45-candidate" };
  assert.deepEqual(await dbMod.addMemoryLinkDurably(link2 as never), [], "候補無効化でもLinkを書かない");
  // 両端点が有効なら従来どおり着地する
  const landed = await dbMod.addMemoryLinkDurably(link as never);
  assert.equal(landed.length, 2);
  assert.equal((await dbMod.getMemoryObject("u45-origin"))?.links.length, 1);
});

test("unit4-5 Revisit write-back: prompt for a note Memory invalidated during generation is not written (still ungenerated)", async () => {
  await dbMod.clearNoteInvalidationState();
  const captured = noteSourceMod.withNoteCaptureState(u4Note("u45-note-7", "問いかけの材料"), {
    capturedHash: noteSourceMod.noteContentHash("問いかけの材料"), currentMemoryIds: ["u45-revisit"],
  });
  await dbMod.putSourceWithOutbox(captured);
  await dbMod.putMemoryObjectWithOutbox(u4Mem("u45-revisit", "u45-note-7"));
  // 生成中にメモを編集
  await dbMod.putSourceWithOutbox({ ...captured, content: "材料を書き換えた", updatedAt: U4_T3 } as Source);
  assert.equal(await dbMod.updateMemoryRevisitPrompt("u45-revisit", "あの話はどうなりましたか？"), undefined);
  assert.equal((await dbMod.getMemoryObject("u45-revisit"))?.revisitPrompt, undefined, "利用停止Memoryへ問いかけを保存しない");
  // 有効なままなら従来どおり保存できる
  await dbMod.putSourceWithOutbox({ ...captured, updatedAt: "2026-12-16T04:00:00.000Z" } as Source);
  const saved = await dbMod.updateMemoryRevisitPrompt("u45-revisit", "あの話はどうなりましたか？");
  assert.equal(saved?.revisitPrompt, "あの話はどうなりましたか？");
  // 通常Memoryの書き戻しは従来どおり
  await dbMod.putMemoryObjectWithOutbox({ ...memory("u45-revisit-normal"), conversationId: "c-x" });
  assert.equal((await dbMod.updateMemoryRevisitPrompt("u45-revisit-normal", "問いかけ"))?.revisitPrompt, "問いかけ");
});

test("PR #128 Codex P1 setNoteMemorize: expectedContent mismatch refuses and writes nothing", async () => {
  const note = u4Note("p1-note-1", "別タブで保存された本文");
  await dbMod.putSourceWithOutbox(note);
  // 編集画面が古い本文を表示したまま切り替えた場合：切替自体を行わない
  const refused = await dbMod.setNoteMemorize("p1-note-1", false, U4_T2, "古い表示本文");
  assert.deepEqual(refused, { outcome: "refused", reason: "version-conflict" });
  const stored = await dbMod.getSource("p1-note-1");
  assert.equal(stored?.content, "別タブで保存された本文", "stored body untouched");
  assert.equal(stored?.updatedAt, note.updatedAt, "no new version written");
  assert.equal(noteSourceMod.isNoteMemorizeEnabled(stored!), true, "memorize setting untouched");
  // 本文が一致していれば従来どおり切り替わる
  const updated = await dbMod.setNoteMemorize("p1-note-1", false, U4_T2, "別タブで保存された本文");
  assert.equal(updated.outcome, "updated");
  assert.equal(noteSourceMod.isNoteMemorizeEnabled((await dbMod.getSource("p1-note-1"))!), false);
});

test("PR #128 Codex P2 updateNoteCaptureAttemptsRaw: concurrent updates for different notes both survive", async () => {
  await dbMod.saveNoteCaptureAttemptsRaw(JSON.stringify({}));
  const add = (id: string) => dbMod.updateNoteCaptureAttemptsRaw((raw) => {
    const attempts = raw ? JSON.parse(raw) : {};
    attempts[id] = { hash: `h-${id}`, attempts: 1, lastAttemptAt: U4_T2, lastResult: "failed" };
    return JSON.stringify(attempts);
  });
  await Promise.all([add("p2-note-1"), add("p2-note-2"), add("p2-note-3")]);
  const attempts = JSON.parse((await dbMod.loadNoteCaptureAttemptsRaw())!);
  assert.deepEqual(Object.keys(attempts).sort(), ["p2-note-1", "p2-note-2", "p2-note-3"],
    "no failure record lost to a concurrent completion");
  // null を返した更新は書き込まない
  await dbMod.updateNoteCaptureAttemptsRaw(() => null);
  assert.deepEqual(Object.keys(JSON.parse((await dbMod.loadNoteCaptureAttemptsRaw())!)).sort(),
    ["p2-note-1", "p2-note-2", "p2-note-3"]);
});

// ===========================================================================
// F4版CAS（2026-12-28）：投影結果の確定は現在版に対してのみ
// 会話・Source・Memory・振り返りで保証を揃える（MemoryだけCASだった非対称の解消）
// ===========================================================================

const CAS_T1 = "2026-02-01T00:00:00.000Z";
const CAS_T2 = "2026-02-02T00:00:00.000Z";
const casDoneSteps = { markdown: "done", registry: "done", history: "done", index: "done", ledger: "not-needed" } as const;

test("F4 CAS: 古い版の投影結果(done)は新しい版のpending entryを上書きしない（全記録種別）", async () => {
  const cases = [
    { type: "conversation" as const, id: "c-cas-1", put: (v: string) => dbMod.putConversationWithOutbox(conversation("c-cas-1", v)) },
    { type: "source" as const, id: "s-cas-1", put: (v: string) => dbMod.putSourceWithOutbox(source("s-cas-1", v)) },
    { type: "memory" as const, id: "m-cas-1", put: (v: string) => dbMod.putMemoryObjectWithOutbox(memory("m-cas-1", v), "memory") },
    { type: "reflection" as const, id: "r-cas-1", put: (v: string) => dbMod.putMemoryObjectWithOutbox(memory("r-cas-1", v), "reflection") },
  ];
  for (const c of cases) {
    const oldEntry = await c.put(CAS_T1);
    await c.put(CAS_T2); // 投影中に新しい版が確定し、pending entryが進んだ
    await dbMod.putProjectionOutcome({ ...oldEntry, steps: { ...casDoneSteps }, status: "done", heldReason: null, updatedAt: CAS_T2 });
    const stored = await dbMod.getVaultOutboxEntry(`${c.type}:${c.id}`);
    assert.equal(stored?.recordUpdatedAt, CAS_T2, `${c.type}: 新しい版のentryが残る`);
    assert.equal(stored?.status, "pending", `${c.type}: 古いdoneで反映済みに見せない`);
  }
});

test("F4 CAS: 現在版の投影結果は従来どおり確定する（会話・Source）", async () => {
  const convEntry = await dbMod.putConversationWithOutbox(conversation("c-cas-2", CAS_T1));
  await dbMod.putProjectionOutcome({ ...convEntry, steps: { ...casDoneSteps }, status: "done", heldReason: null, updatedAt: CAS_T2 });
  assert.equal((await dbMod.getVaultOutboxEntry("conversation:c-cas-2"))?.status, "done");
  const srcEntry = await dbMod.putSourceWithOutbox(source("s-cas-2", CAS_T1));
  await dbMod.putProjectionOutcome({ ...srcEntry, steps: { ...casDoneSteps }, status: "done", heldReason: null, updatedAt: CAS_T2 });
  assert.equal((await dbMod.getVaultOutboxEntry("source:s-cas-2"))?.status, "done");
});

test("F4 CAS: 検証済みstale-entry前進は前進元版を期待値として確定できる（全記録種別）。期待値なし・誤期待値は拒否", async () => {
  const cases = [
    { type: "conversation" as const, id: "c-cas-adv", put: (v: string) => dbMod.putConversationWithOutbox(conversation("c-cas-adv", v)) },
    { type: "source" as const, id: "s-cas-adv", put: (v: string) => dbMod.putSourceWithOutbox(source("s-cas-adv", v)) },
    { type: "memory" as const, id: "m-cas-adv", put: (v: string) => dbMod.putMemoryObjectWithOutbox(memory("m-cas-adv", v), "memory") },
    { type: "reflection" as const, id: "r-cas-adv", put: (v: string) => dbMod.putMemoryObjectWithOutbox(memory("r-cas-adv", v), "reflection") },
  ];
  for (const c of cases) {
    const oldEntry = await c.put(CAS_T1);
    await c.put(CAS_T2); // canonicalが現在版へ進んだ
    await dbMod.putVaultOutboxEntry(oldEntry); // 保存済みentryは前進元版のまま（stale entryの再現）
    const advanced = { ...oldEntry, recordUpdatedAt: CAS_T2, steps: { ...casDoneSteps }, status: "done" as const, heldReason: null, updatedAt: CAS_T2 };
    await dbMod.putProjectionOutcome(advanced); // 証明（期待値）なしの版飛ばしは拒否
    let stored = await dbMod.getVaultOutboxEntry(`${c.type}:${c.id}`);
    assert.equal(stored?.recordUpdatedAt, CAS_T1, `${c.type}: 期待値なしでは前進しない`);
    assert.equal(stored?.status, "pending", `${c.type}: 期待値なしではdoneにならない`);
    await dbMod.putProjectionOutcome(advanced, "2026-01-15T00:00:00.000Z"); // 誤った前進元も拒否
    stored = await dbMod.getVaultOutboxEntry(`${c.type}:${c.id}`);
    assert.equal(stored?.recordUpdatedAt, CAS_T1, `${c.type}: 誤期待値では前進しない`);
    await dbMod.putProjectionOutcome(advanced, CAS_T1); // 検証済み前進：前進元版がCAS期待値
    stored = await dbMod.getVaultOutboxEntry(`${c.type}:${c.id}`);
    assert.equal(stored?.recordUpdatedAt, CAS_T2, `${c.type}: 検証済み前進が永続化される`);
    assert.equal(stored?.status, "done", `${c.type}: pending/heldのまま残らない`);
  }
});

test("F4 CAS: canonical不在のheld結果は確定できる（canonical-record-missingの記録を失わない）", async () => {
  const ghost = {
    id: "conversation:c-cas-ghost", recordType: "conversation" as const, recordId: "c-cas-ghost", recordUpdatedAt: CAS_T1,
    steps: { markdown: "pending", registry: "pending", history: "pending", index: "pending", ledger: "not-needed" } as const,
    attempt: { count: 1, lastError: "canonical-record-missing", lastAttemptAt: CAS_T2 },
    status: "held" as const, heldReason: "canonical-record-missing", createdAt: CAS_T1, updatedAt: CAS_T2,
  };
  await dbMod.putProjectionOutcome(ghost as never);
  const stored = await dbMod.getVaultOutboxEntry("conversation:c-cas-ghost");
  assert.equal(stored?.status, "held");
  assert.equal(stored?.heldReason, "canonical-record-missing");
});

test("F4 CAS: 台帳の前進は単調（古い版で巻き戻らない）。明示的な再基準化(setVaultSyncState)は従来どおり", async () => {
  await dbMod.advanceVaultSyncState("conversation:c-cas-ledger", CAS_T2);
  await dbMod.advanceVaultSyncState("conversation:c-cas-ledger", CAS_T1);
  assert.equal(await dbMod.getVaultSyncState("conversation:c-cas-ledger"), CAS_T2, "古い版の成功記録で台帳を戻さない");
  await dbMod.advanceVaultSyncState("conversation:c-cas-ledger", "2026-02-03T00:00:00.000Z");
  assert.equal(await dbMod.getVaultSyncState("conversation:c-cas-ledger"), "2026-02-03T00:00:00.000Z");
  // resync等の「Vault版を採用して基準を置き直す」明示経路は単調化の対象外
  await dbMod.setVaultSyncState("conversation:c-cas-ledger", CAS_T1);
  assert.equal(await dbMod.getVaultSyncState("conversation:c-cas-ledger"), CAS_T1);
});
