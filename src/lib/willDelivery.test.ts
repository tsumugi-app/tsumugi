/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * ラインC段階1（意思適用の共通機構・前提範囲）の決定論的テスト。架空データのみ。
 * - 意思なし不変（永続化済みも暫定も無い場合は従来経路・ペイロード同一）
 * - 暫定計画（永続化済みが空でも拒否発話を含む送信から効く／対象不明では広げない）
 * - fail-closed（読めない・一部だけ読めない場合は過去文脈が止まり、現在の会話は続く）
 * - 個別記録の破損を黙って捨てない（件数つき）
 * - 前提範囲カナリア：遮断 claim の言明・関係表示が全経路のペイロードに現れない
 * - 前提範囲の限界：同じ話題の通常 Memory 本体・一般語 anchor 単独では止まらない
 * - 訂正索引の材料（訂正リンク・訂正する側の記録）は濾過で落とさない／訂正注記の
 *   カナリアは記録ごと落とし、訂正前の解釈を復活させない
 * - retract（事実の撤回）は claim 配送・関係表示から復活しない
 */
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import Module from "node:module";

// chatContextAssembly は retrieval 経由で db 等を読むため、既存テストと同じ stub 方式で読み込む
const ROOT = path.join(__dirname, "..");
class StaleVaultTabError extends Error {}
const stubs: Record<string, unknown> = {
  "./db": { getAllMemoryObjects: async () => [], getAllConversations: async () => [], getMemoryObject: async () => undefined },
  "./vaultWorldLock": { withVaultWorldRead: async <T,>(fn: () => Promise<T>) => fn(), StaleVaultTabError },
};
const mod = Module as unknown as { _load: (request: string, parent?: { filename?: string }, isMain?: boolean) => unknown };
const origLoad = mod._load;
mod._load = function (request, parent, isMain) {
  if ((parent?.filename?.startsWith(ROOT) ?? false) && request in stubs) return stubs[request];
  return origLoad.call(this, request, parent, isMain);
};
const asm = require(path.join(ROOT, "lib/chatContextAssembly.js")) as typeof import("./chatContextAssembly");
const wd = require(path.join(ROOT, "lib/willDelivery.js")) as typeof import("./willDelivery");
const pw = require(path.join(ROOT, "lib/profileWill.js")) as typeof import("./profileWill");
const ms = require(path.join(ROOT, "lib/memorySearch.js")) as typeof import("./memorySearch");

type MemoryObject = import("./types").MemoryObject;
type ProfileClaim = import("./types").ProfileClaim;
type ProfileWillRecord = import("./profileWill").ProfileWillRecord;

const CANARY = "子どもが二人いる"; // 遮断 claim の言明（カナリア）
const claim = (over: Partial<ProfileClaim> = {}): ProfileClaim => ({
  id: "claim-child",
  category: "household",
  slot: "household:child",
  value: "二人",
  statement: CANARY,
  tense: "current",
  change: "new",
  stated: "explicit",
  quote: "子どもが二人いるんだ",
  statedAt: "2026-01-01T00:00:00.000Z",
  sourceConversationId: "conv-old",
  recordedAt: "2026-01-01T00:00:00.000Z",
  origin: "capture",
  schemaVersion: 1,
  ...over,
} as ProfileClaim);

const memory = (over: Partial<MemoryObject> = {}): MemoryObject => ({
  id: "mem-1",
  date: "2026-01-01",
  types: [],
  conversationId: "conv-old",
  content: "週末に公園へ行った話。",
  summary: "週末に公園へ行った",
  keywords: ["公園"],
  themeIds: [], personIds: [], emotionIds: [], goalIds: [], ideaIds: [], eventIds: [],
  links: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  ...over,
} as MemoryObject);

const willRecord = (over: Partial<ProfileWillRecord> = {}): ProfileWillRecord => ({
  id: "will-1",
  kind: "refuse-use",
  slot: "household:child",
  category: "household",
  anchorTerms: ["子ども"],
  createdAt: "2026-01-02T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z",
  status: "active",
  ...over,
});

const universe = (): MemoryObject[] => [
  memory({
    id: "mem-claim",
    summary: "家族の話をした",
    profileClaims: [claim()],
    personMentions: [{ groupingKey: "person-child", displayName: "長男", relation: "child", assertion: "explicit", quote: "長男が", statedAt: "2026-01-01T00:00:00.000Z", sourceConversationId: "conv-old", recordedAt: "2026-01-01T00:00:00.000Z" } as never],
    links: [{ id: "link-1", sourceId: "mem-claim", targetId: "mem-2", axis: "theme", reason: `${CANARY}ことと関係する`, contrast: false, strength: 0.8, createdBy: "ai-inference", createdAt: "2026-01-01T00:00:00.000Z" } as never],
  }),
  memory({ id: "mem-2", summary: "子どもの送り迎えの話", content: "送り迎えが大変だった。" }),
];

test("個別記録の破損は件数つきで返り、厳密読み取りは null（黙って捨てない）", () => {
  const raw = JSON.stringify({ version: 1, records: [willRecord(), { id: "broken" }, "junk"] });
  const detailed = pw.parseProfileWillStateDetailed(raw);
  assert.equal(detailed.droppedCount, 2);
  assert.equal(detailed.state.records.length, 1);
  assert.equal(pw.parseProfileWillStateStrict(raw), null);
  assert.equal(pw.parseProfileWillState(raw).records.length, 1); // fail-soft 表示用は従来どおり
});

test("暫定計画：拒否発話から前提範囲の記録を作り、対象不明では作らない", () => {
  const turns = [
    { role: "user", content: "子どものことは覚えないで" },
    { role: "assistant", content: "分かりました" },
  ];
  const provisional = wd.provisionalWillRecordsFromTurns(turns);
  assert.ok(provisional.length >= 1);
  assert.ok(provisional.every((r) => r.kind === "refuse-profile" && r.status === "active"));
  assert.deepEqual(wd.provisionalWillRecordsFromTurns([{ role: "user", content: "それは覚えないで" }]), []);
  assert.deepEqual(wd.provisionalWillRecordsFromTurns([{ role: "user", content: "今日は公園に行った" }]), []);
});

test("プールビュー：遮断 claim・関係 mention・派生 Link を外し、本体と訂正材料は残す", () => {
  const plan = wd.prepareDeliveryWillPlan([willRecord()], universe());
  const view = wd.memoryPoolDeliveryView(universe(), plan);
  const m = view.find((x) => x.id === "mem-claim")!;
  assert.deepEqual(m.profileClaims, []);
  assert.deepEqual(m.personMentions, []);
  assert.deepEqual(m.links, []);
  assert.equal(m.summary, "家族の話をした"); // 本体は前提範囲では止まらない
  const sameTopic = view.find((x) => x.id === "mem-2")!;
  assert.equal(sameTopic.summary, "子どもの送り迎えの話"); // 一般語 anchor 単独では止めない
  // 訂正リンクと訂正する側の記録は保持される（訂正索引の材料）
  const correcting = memory({ id: "mem-fix", corrections: [{ targetMemoryId: "mem-claim", quote: "さっきの話は違う", correctedAt: "2026-01-03T00:00:00.000Z" } as never] });
  const view2 = wd.memoryPoolDeliveryView([...universe(), correcting], plan);
  assert.equal(view2.find((x) => x.id === "mem-fix")!.corrections?.length, 1);
  // 保存データ自体は書き換えない
  assert.equal(universe()[0].profileClaims?.length, 1);
});

test("retract：撤回された事実は claim・関係表示として復活しない（本体は消さない）", () => {
  const plan = wd.prepareDeliveryWillPlan([willRecord({ kind: "retract" })], universe());
  const view = wd.memoryPoolDeliveryView(universe(), plan);
  assert.deepEqual(view[0].profileClaims, []);
  assert.deepEqual(view[0].personMentions, []);
  assert.equal(view[0].summary, "家族の話をした");
});

test("最終検査カナリア：全経路のペイロードに遮断 claim の言明が残らない", () => {
  const plan = wd.prepareDeliveryWillPlan([willRecord()], universe());
  const retrieved = wd.finalCheckRetrievedMemories([
    { id: "a", summary: CANARY, keywords: [], date: "2026-01-01" } as never,
    { id: "b", summary: "公園の話", keywords: [], date: "2026-01-01", quote: CANARY, linkReason: CANARY } as never,
    { id: "c", summary: "別の話", keywords: [], date: "2026-01-01", correctionNote: { quote: CANARY } } as never,
  ], plan);
  assert.deepEqual(retrieved.map((r) => r.id), ["b"]); // c は訂正注記ごと落とす（訂正前復活防止）
  assert.equal(retrieved[0].quote, undefined);
  assert.equal(retrieved[0].linkReason, undefined);

  const views = wd.finalCheckPersonViews([{ groupingKey: "k", displayName: "長男", relation: "child", memoryIds: [] } as never], plan);
  assert.equal(views?.[0].relation, undefined);
  assert.equal(views?.[0].displayName, "長男"); // 人物自体は落とさない

  const contexts = wd.finalCheckPersonContexts([{
    key: "k", names: ["長男"], relation: { label: "子ども" },
    conclusions: [{ statement: { text: CANARY }, reasons: [], aiReadings: [] }],
    plans: [], events: [{ text: CANARY }], candidates: [{ text: "普通の候補" }], memoryIds: [],
  } as never], plan);
  assert.equal(contexts[0].relation, undefined);
  assert.deepEqual(contexts[0].conclusions, []);
  assert.deepEqual(contexts[0].events, []);
  assert.equal(contexts[0].candidates.length, 1);

  const timelines = wd.finalCheckTopicTimelines([{ topicId: "t", events: [{ quote: CANARY }, { quote: "別の出来事" }] } as never], plan);
  assert.equal(timelines?.[0].events.length, 1);

  const synthesis = wd.finalCheckSynthesisContexts([{
    theme: "家族", state: { basisSummary: CANARY },
    timeline: [{ summary: CANARY }, { summary: "別の経緯" }],
    items: [{ statement: CANARY }, { statement: "別の仮説" }],
    corrections: [{ userQuote: CANARY }],
  } as never], plan);
  assert.equal(synthesis[0].state.basisSummary, undefined);
  assert.equal(synthesis[0].timeline.length, 1);
  assert.equal(synthesis[0].items.length, 1);
  assert.deepEqual(synthesis[0].corrections, []);

  const continuity = wd.finalCheckTopicContinuity([{ topicId: "t", memories: [{ summary: CANARY }, { summary: "別の記録" }] } as never], plan);
  assert.equal(continuity?.[0].memories.length, 1);

  const search = wd.finalCheckExplicitSearch({
    terms: ["子ども"], total: 5,
    results: [
      { summary: CANARY, keywords: [], evidenceQuotes: [], matchedOn: [] },
      { summary: "別の結果", keywords: [], detail: CANARY, evidenceQuotes: [], matchedOn: [] },
      { summary: "残る結果", keywords: [], evidenceQuotes: [], matchedOn: [] },
    ],
  } as never, plan);
  assert.equal(search?.results.length, 1);
  assert.equal(search?.total, 3); // 件数からも差し引く（存在の漏れを作らない）
});

test("明示検索：遮断対象は上限・件数の前に外れ、許可された記録が枠を埋める（10件超）", () => {
  const allowed = Array.from({ length: 12 }, (_, i) => memory({
    id: `mem-park-${i}`,
    conversationId: "conv-old",
    summary: `公園の記録${i}`,
    content: `公園へ行った記録${i}。`,
    keywords: ["公園"],
    date: `2026-01-${String(i + 1).padStart(2, "0")}`,
  }));
  const blocked = Array.from({ length: 3 }, (_, i) => memory({
    id: `mem-blocked-${i}`,
    conversationId: "conv-old",
    summary: `公園で${CANARY}話${i}`,
    content: `公園で${CANARY}と話した。`,
    keywords: ["公園"],
    date: `2026-02-0${i + 1}`,
    ...(i === 0 ? { profileClaims: [claim()] } : {}),
  }));
  const all = [...blocked, ...allowed];
  const plan = wd.prepareDeliveryWillPlan([willRecord()], all);
  const query = "公園について何話した？";
  // 対照：除外なしでは15件一致し、遮断対象が上限枠に入る
  const unfiltered = ms.buildExplicitSearchContext(all, query, { excludeConversationId: "conv-now" })!;
  assert.equal(unfiltered.total, 15);
  assert.equal(unfiltered.results.length, 10);
  // 選定前除外：件数は許可分だけ、枠は許可された記録で埋まる
  const filtered = wd.finalCheckExplicitSearch(
    ms.buildExplicitSearchContext(all, query, {
      excludeConversationId: "conv-now",
      excludeMemory: (m) => wd.explicitSearchMemoryBlocked(m, plan),
    }),
    plan
  )!;
  assert.equal(filtered.total, 12); // 遮断分が件数に残らない
  assert.equal(filtered.results.length, 10); // 枠が遮断対象で消費されない
  assert.ok(filtered.results.every((r) => r.id.startsWith("mem-park-")));
  assert.ok(!JSON.stringify(filtered).includes(CANARY));
});

// ---- 組み立てレベル ----
type Sources = import("./chatContextAssembly").ChatContextSources;
type Flags = import("./chatContextAssembly").ChatContextFlags;
const flags: Flags = {
  memoryGraph: () => false,
  memoryTimeline: () => false,
  memorySynthesis: () => false,
  diagnostics: () => false,
};
function makeSources(over: Partial<Sources> = {}): { sources: Sources; calls: { retrieveOptions: unknown[] } } {
  const calls = { retrieveOptions: [] as unknown[] };
  const sources: Sources = {
    retrieve: async (_text, options) => {
      calls.retrieveOptions.push(options);
      return [{ id: "mem-claim", summary: CANARY, keywords: [], date: "2026-01-01" } as never];
    },
    loadMemories: async () => universe(),
    loadConversations: async () => [],
    loadConfirmedAliasLists: async () => [],
    synthesisContextForTurn: async () => ({ contexts: [], shownIds: [] }),
    recordSynthesisShown: () => undefined,
    ...over,
  };
  return { sources, calls };
}
const input = (turns: { role: string; content: string }[]) => ({
  text: turns[turns.length - 1]?.content ?? "",
  turns: turns as never,
  conversationId: "conv-now",
  persona: "companion" as never,
  now: () => Date.parse("2026-01-10T12:00:00.000Z"),
});

test("意思なし不変：永続化済みも暫定も無ければ従来経路（プール受け渡しなし・ペイロード同一）", async () => {
  const turns = [{ role: "user", content: "公園の話をしよう" }];
  const a = makeSources({ loadProfileWill: async () => ({ status: "absent" as const }) });
  const withLoader = await asm.assembleChatContext(input(turns), a.sources, flags);
  const b = makeSources();
  const withoutLoader = await asm.assembleChatContext(input(turns), b.sources, flags);
  assert.deepEqual(withLoader, withoutLoader);
  assert.equal((a.calls.retrieveOptions[0] as { preloadedMemoryPool?: unknown }).preloadedMemoryPool, undefined);
  assert.equal(withLoader.willStatus, undefined);
});

test("fail-closed：読めない／一部だけ読めない場合は過去文脈が止まり、現在の会話は続く", async () => {
  const turns = [{ role: "user", content: "公園の話をしよう" }];
  for (const state of [
    { status: "unreadable" as const, reason: "read-failed" as const },
    { status: "partially-unreadable" as const, records: [willRecord()], droppedCount: 1 },
    null,
  ]) {
    const { sources, calls } = makeSources({ loadProfileWill: async () => state as never });
    const out = await asm.assembleChatContext(input(turns), sources, flags);
    assert.deepEqual(out.retrievedMemories, []);
    assert.equal(out.recentConversation, null);
    assert.equal(out.profileContext, null);
    assert.deepEqual(out.recentUserTurnsTexts, ["公園の話をしよう"]); // 現在の会話は続く
    assert.ok(out.willStatus);
    assert.equal(calls.retrieveOptions.length, 0); // 過去材料の選定自体を行わない
  }
});

test("暫定計画：永続化済みが空でも、拒否発話を含む送信そのものから前提範囲が効く", async () => {
  const turns = [{ role: "user", content: "子どものことは覚えないで。公園の話をしよう" }];
  const { sources, calls } = makeSources({ loadProfileWill: async () => ({ status: "absent" as const }) });
  const out = await asm.assembleChatContext(input(turns), sources, flags);
  const pool = (calls.retrieveOptions[0] as { preloadedMemoryPool?: MemoryObject[] }).preloadedMemoryPool;
  assert.ok(pool, "選定前プールビューが渡る");
  assert.deepEqual(pool!.find((m) => m.id === "mem-claim")!.profileClaims, []);
  assert.deepEqual(out.retrievedMemories, []); // カナリア summary は最終検査で落ちる
  assert.deepEqual(out.recentUserTurnsTexts, [turns[0].content]); // 拒否発話自体は送られる
});

test("永続化済み意思：全経路ペイロードにカナリアが現れず、本体の記録は残る", async () => {
  const turns = [{ role: "user", content: "家族の話をしよう" }];
  const { sources } = makeSources({
    loadProfileWill: async () => ({ status: "readable" as const, records: [willRecord()] }),
    retrieve: async () => [
      { id: "mem-claim", summary: CANARY, keywords: [], date: "2026-01-01" } as never,
      { id: "mem-2", summary: "子どもの送り迎えの話", keywords: [], date: "2026-01-01" } as never,
    ],
  });
  const out = await asm.assembleChatContext(input(turns), sources, { ...flags, memoryTimeline: () => true });
  const payload = JSON.stringify({ ...out, recentUserTurnsTexts: [] });
  assert.ok(!payload.includes(CANARY), "遮断 claim の言明がペイロードに無い");
  assert.deepEqual(out.retrievedMemories.map((m) => m.id), ["mem-2"]); // 同じ話題の本体は残る
});
