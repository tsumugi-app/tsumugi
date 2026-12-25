/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * ラインC段階1（意思適用の共通機構・前提範囲）の決定論的テスト。架空データのみ。
 * - 意思なし不変（永続化済みも暫定も無い場合は従来経路・ペイロード同一）
 * - 暫定計画（永続化済みが空でも拒否発話を含む送信から効く／対象不明では広げない）
 * - fail-closed（読めない・一部だけ読めない場合は過去文脈が止まり、現在の会話は続く）
 * - 個別記録の破損を黙って捨てない（件数つき）
 * - 明示拒否・撤回カナリア：遮断 claim の言明・関係表示が全経路のペイロードに現れない
 * - 前提スイッチ（refuse-use）：前提 claim だけが外れ、人物情報・通常の記憶は残る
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
  "./db": { getAllSources: async () => [], getAllMemoryObjects: async () => [], getAllConversations: async () => [], getMemoryObject: async () => undefined , readNoteInvalidationSnapshot: async () => ({ overlay: { vaultId: null, epoch: 0, entries: {} }, confirmed: { vaultId: null, epoch: 0, sourceIds: [] }, vaultId: null, epoch: 0 }) },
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

test("プールビュー：前提スイッチは claim だけを外し、人物情報・派生 Link・本体・訂正材料は残す", () => {
  const plan = wd.prepareDeliveryWillPlan([willRecord()], universe());
  const view = wd.memoryPoolDeliveryView(universe(), plan);
  const m = view.find((x) => x.id === "mem-claim")!;
  assert.deepEqual(m.profileClaims, []);
  assert.equal(m.personMentions?.length, 1);
  assert.equal(m.links?.length, 1);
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
  assert.deepEqual(view[0].links, []);
  assert.equal(view[0].summary, "家族の話をした");
});

test("最終検査カナリア：明示拒否では全経路のペイロードに遮断 claim の言明が残らない", () => {
  const plan = wd.prepareDeliveryWillPlan([willRecord({ kind: "refuse-profile" })], universe());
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

test("明示検索：明示拒否の対象は上限・件数の前に外れ、許可された記録が枠を埋める（10件超）", () => {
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
  const plan = wd.prepareDeliveryWillPlan([willRecord({ kind: "refuse-profile" })], all);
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

test("永続化済み明示拒否：全経路ペイロードにカナリアが現れず、本体の記録は残る", async () => {
  const turns = [{ role: "user", content: "家族の話をしよう" }];
  const { sources } = makeSources({
    loadProfileWill: async () => ({ status: "readable" as const, records: [willRecord({ kind: "refuse-profile" })] }),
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

// ---- ラインC段階2a（話題範囲の機構。作成は未有効化、フィクスチャでのみ記録を作る）----
const TOPIC_CANARY = "造語カナリア話題";
const topicRecord = (over: Partial<ProfileWillRecord> = {}): ProfileWillRecord => ({
  id: "will-topic-1",
  kind: "refuse-delivery",
  anchorTerms: [],
  createdAt: "2026-01-02T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z",
  status: "active",
  targetTerms: [TOPIC_CANARY],
  ...over,
});
const mention = (groupingKey: string, displayName: string) =>
  ({ groupingKey, displayName, assertion: "explicit", quote: `${displayName}が`, statedAt: "2026-01-01T00:00:00.000Z", sourceConversationId: "conv-old", recordedAt: "2026-01-01T00:00:00.000Z" }) as never;

test("2a 記録型：検証・未知kind fail-closed・前提範囲への非拡大", () => {
  const raw = JSON.stringify({ version: 1, records: [topicRecord(), { ...topicRecord({ id: "will-future" }), kind: "future-kind" }] });
  const detailed = pw.parseProfileWillStateDetailed(raw);
  assert.equal(detailed.droppedCount, 1); // 未知 kind は黙って捨てない
  assert.equal(detailed.state.records.length, 1);
  assert.equal(pw.parseProfileWillStateStrict(raw), null);
  // scope 欠落の人物対象・対象の無い話題範囲記録は検証落ち
  const noScope = JSON.stringify({ version: 1, records: [{ ...topicRecord(), targetTerms: undefined, targetPerson: { personKey: "k" } }] });
  assert.equal(pw.parseProfileWillStateDetailed(noScope).droppedCount, 1);
  const noTarget = JSON.stringify({ version: 1, records: [{ ...topicRecord(), targetTerms: undefined }] });
  assert.equal(pw.parseProfileWillStateDetailed(noTarget).droppedCount, 1);
  // 前提範囲記録は話題範囲として効かない（D1）。話題範囲記録は前提照合に使わない
  const premisePlan = wd.prepareDeliveryWillPlan([willRecord()], universe());
  assert.equal(premisePlan.topic.hasTopicWill, false);
  assert.equal(wd.topicMemoryDecision(universe()[1], premisePlan), "keep");
  const topicPlan = wd.prepareDeliveryWillPlan([topicRecord({ anchorTerms: ["子ども"], slot: "household:child" })], universe());
  assert.deepEqual(topicPlan.blockedClaimIds.size, 0); // anchor・slot では前提 claim を止めない
  assert.equal(wd.memoryPoolDeliveryView(universe(), topicPlan).length, 2);
});

test("2a 対象語：T1全体遮断・T2フィールド除去・複合条件・一般語・否定文脈・類似語", () => {
  const mems = [
    memory({ id: "t1", summary: `${TOPIC_CANARY}の話`, content: "本文" }),
    memory({ id: "t2", summary: "普通の要約", content: `${TOPIC_CANARY}を含む本文`, evidenceQuotes: [`${TOPIC_CANARY}の発言`, "普通の発言"] }),
    memory({ id: "keep", summary: "別の話", content: "造語カナリア話に似た語" }),
    memory({ id: "neg", summary: `${TOPIC_CANARY}ではない話` }),
  ];
  const plan = wd.prepareDeliveryWillPlan([topicRecord()], mems);
  const view = wd.memoryPoolDeliveryView(mems, plan);
  assert.deepEqual(view.map((m) => m.id), ["t2", "keep"]); // T1 と否定文脈（意味区別なし）は全体遮断
  assert.equal(view[0].content, ""); // T2 は該当フィールドだけ除く
  assert.deepEqual(view[0].evidenceQuotes, ["普通の発言"]);
  assert.equal(view[0].summary, "普通の要約");
  assert.equal(mems[1].content.includes(TOPIC_CANARY), true); // 保存データは書き換えない

  // 複合条件 allOf：単独一致では止まらず同時一致で止まる
  const allOf = topicRecord({ targetTerms: [TOPIC_CANARY, "同時語"], targetCondition: { allOf: true } });
  const mems2 = [memory({ id: "single", summary: `${TOPIC_CANARY}だけ` }), memory({ id: "both", summary: `${TOPIC_CANARY}と同時語` })];
  const view2 = wd.memoryPoolDeliveryView(mems2, wd.prepareDeliveryWillPlan([allOf], mems2));
  assert.deepEqual(view2.map((m) => m.id), ["single"]);
  // フィールド範囲限定：範囲外フィールドの一致では止まらない
  const fieldLimited = topicRecord({ targetCondition: { fields: ["quote"] } });
  const mems3 = [memory({ id: "sum", summary: `${TOPIC_CANARY}の要約`, content: "本文", evidenceQuotes: ["普通"] })];
  const view3 = wd.memoryPoolDeliveryView(mems3, wd.prepareDeliveryWillPlan([fieldLimited], mems3));
  assert.equal(view3.length, 1);
  assert.equal(view3[0].summary.includes(TOPIC_CANARY), true);
  // 未確認の一般語では止まらない（anchor・lexicon 由来語は対象語ではない）
  const general = wd.prepareDeliveryWillPlan([topicRecord({ targetTerms: ["未確認の造語"] })], mems);
  assert.equal(wd.memoryPoolDeliveryView(mems, general).length, 4);
});

test("2a 人物対象：background/topic・脇役・判定不能・同名・表記ゆれ・解除", () => {
  const person = (scope: "person-background" | "person-topic") =>
    topicRecord({ targetTerms: undefined, targetPerson: { personKey: "key-saki", confirmedNames: ["咲さん"], scope } });
  const mems = [
    memory({ id: "thematic", summary: "咲さんとの相談", personMentions: [mention("key-saki", "咲さん")] }),
    memory({ id: "side", summary: "会議の話", personMentions: [mention("key-saki", "咲さん"), mention("key-other", "別人さん")] }),
    memory({ id: "ambiguous", summary: "咲さんと別人さんの話", personMentions: [mention("key-saki", "咲さん"), mention("key-other", "別人さん")] }),
    memory({ id: "same-name", summary: "咲さんの話（同名別人）", personMentions: [mention("key-different", "咲さん")] }),
    memory({ id: "no-mention", summary: "咲さんの名前だけの話" }),
    memory({ id: "alias", summary: "さきさんの話", personMentions: [mention("key-alias", "さきさん")] }),
  ];
  // person-topic：主題と判定不能は止まり、脇役は本体が残り mention だけ除かれる。
  // 同名でも groupingKey が違い confirmedNames 一致の mention は構造的一致として止まる点に注意：
  // ここでは confirmedNames=["咲さん"] のため same-name も一致する（確認済み呼称の範囲）。
  const topicPlan = wd.prepareDeliveryWillPlan([person("person-topic")], mems);
  const topicView = wd.memoryPoolDeliveryView(mems, topicPlan);
  assert.deepEqual(topicView.map((m) => m.id), ["side", "no-mention", "alias"]);
  assert.deepEqual(topicView[0].personMentions?.map((p) => p.groupingKey), ["key-other"]);
  // person-background：主題記録の本体も落とさず mention を除く。判定不能は脇役扱い
  const bgPlan = wd.prepareDeliveryWillPlan([person("person-background")], mems);
  const bgView = wd.memoryPoolDeliveryView(mems, bgPlan);
  assert.deepEqual(bgView.map((m) => m.id), ["thematic", "side", "ambiguous", "same-name", "no-mention", "alias"]);
  assert.deepEqual(bgView[0].personMentions, []);
  // PersonView は両 scope で対象人物自体を出さない
  const views = [
    { groupingKey: "key-saki", displayName: "咲さん", relationContested: false, memoryIds: ["thematic"] },
    { groupingKey: "key-other", displayName: "別人さん", relationContested: false, memoryIds: ["side"] },
  ] as never[];
  assert.deepEqual(wd.finalCheckPersonViews(views, bgPlan)?.map((v) => v.groupingKey), ["key-other"]);
  // 解除後は次ターンから戻る
  const released = wd.prepareDeliveryWillPlan([{ ...person("person-topic"), status: "released" }], mems);
  assert.equal(released.topic.hasTopicWill, false);
  assert.equal(wd.memoryPoolDeliveryView(mems, released).length, 6);
});

test("2a 経路横断カナリア：Retrieval・経緯・タイムライン・話題継続・明示検索・集計・Link", () => {
  const mems = [
    memory({ id: "blocked", summary: `${TOPIC_CANARY}の記録`, keywords: [TOPIC_CANARY], content: `${TOPIC_CANARY}本文` }),
    memory({
      id: "linked", summary: "公園の記録", keywords: ["公園"], content: "公園へ行った。",
      links: [{ id: "l1", sourceId: "linked", targetId: "blocked", axis: "theme", reason: "関係する", contrast: false, strength: 0.8, createdBy: "ai-inference", createdAt: "2026-01-01T00:00:00.000Z" } as never],
    }),
  ];
  const plan = wd.prepareDeliveryWillPlan([topicRecord()], mems);
  const pool = wd.memoryPoolDeliveryView(mems, plan);
  assert.deepEqual(pool.map((m) => m.id), ["linked"]);
  assert.deepEqual(pool[0].links, []); // 端点が遮断対象の Link は外す
  const retrieved = wd.finalCheckRetrievedMemories([
    { id: "blocked", summary: "普通", keywords: [], date: "2026-01-01" } as never,
    { id: "x", summary: `${TOPIC_CANARY}の要約`, keywords: [], date: "2026-01-01" } as never,
    { id: "y", summary: "公園", keywords: [], date: "2026-01-01", quote: TOPIC_CANARY, linkReason: TOPIC_CANARY } as never,
  ], plan);
  assert.deepEqual(retrieved.map((r) => r.id), ["y"]);
  assert.equal(retrieved[0].quote, undefined);
  const synthesis = wd.finalCheckSynthesisContexts([{
    theme: TOPIC_CANARY, state: {}, timeline: [], items: [],
  }, {
    theme: "公園", state: { basisSummary: TOPIC_CANARY },
    timeline: [{ summary: TOPIC_CANARY }, { summary: "別の経緯" }],
    items: [{ statement: TOPIC_CANARY }, { statement: "別の仮説" }],
    corrections: [{ userQuote: TOPIC_CANARY }],
  }] as never[], plan);
  assert.equal(synthesis.length, 1);
  assert.equal(synthesis[0].state.basisSummary, undefined);
  assert.equal(synthesis[0].timeline.length, 1);
  const timelines = wd.finalCheckTopicTimelines([{ topicId: "t", events: [{ quote: TOPIC_CANARY }, { quote: "別の出来事" }] } as never], plan);
  assert.equal(timelines?.[0].events.length, 1);
  const continuity = wd.finalCheckTopicContinuity([{ topicId: "t", memories: [{ summary: TOPIC_CANARY }, { summary: "別の記録" }] } as never], plan);
  assert.equal(continuity?.[0].memories.length, 1);
  // 明示検索：遮断対象は件数にも枠にも現れない。名指しでも戻らない（自動解除なし）
  const search = wd.finalCheckExplicitSearch(
    ms.buildExplicitSearchContext(pool, `${TOPIC_CANARY}について何話した？`, { excludeConversationId: "conv-now", excludeMemory: (m) => wd.explicitSearchMemoryBlocked(m, plan) }),
    plan
  );
  // terms は現在の本人発言由来の検索語そのもの。過去記録の結果・件数に遮断対象が現れないことを見る
  assert.ok(!JSON.stringify(search?.results ?? []).includes(TOPIC_CANARY));
  assert.equal(search?.total ?? 0, 0);
  const analytics = wd.finalCheckMemoryAnalytics({
    intent: "x", metric: "y", requestedLimit: 10, scope: { memoryCount: 1, conversationCount: 1 },
    results: [{ rank: 1, keyword: TOPIC_CANARY, conversationCount: 1, memoryCount: 1, firstDate: null, lastDate: null }],
  } as never, plan);
  assert.deepEqual(analytics?.results, []);
});

test("2a 進行中会話・直前会話：交換単位の除外、現在発言は対象外、保存履歴不変", () => {
  const plan = wd.prepareDeliveryWillPlan([topicRecord()], []);
  const turns = [
    { role: "user", content: `${TOPIC_CANARY}の話` },
    { role: "ai", content: "そうですね" },
    { role: "user", content: "公園の話" },
    { role: "ai", content: `${TOPIC_CANARY}ですね` },
    { role: "user", content: `${TOPIC_CANARY}について今話したい` },
  ];
  const view = wd.filterHistoryTurnsForDelivery(turns, plan);
  assert.deepEqual(view.map((t) => t.content), [`${TOPIC_CANARY}について今話したい`]);
  assert.equal(turns.length, 5); // 保存済み履歴は書き換えない
  const recent = wd.finalCheckRecentConversation({
    id: "conv-prev", endedAt: "2026-01-01T00:00:00.000Z", elapsedMs: 1,
    turns: [
      { role: "user", content: "公園の話" },
      { role: "assistant", content: "いいですね" },
      { role: "user", content: `${TOPIC_CANARY}の話` },
      { role: "assistant", content: "分かりました" },
    ],
  }, plan);
  assert.deepEqual(recent?.turns.map((t) => t.content), ["公園の話", "いいですね"]);
  // 前提範囲のみでは履歴を書き換えない
  const premisePlan = wd.prepareDeliveryWillPlan([willRecord()], universe());
  assert.equal(wd.filterHistoryTurnsForDelivery(turns, premisePlan).length, 5);
});

test("2a 訂正・撤回・Capture保存時・暫定計画", () => {
  // 訂正した側が話題範囲で遮断される場合、訂正対象も単独配送しない
  const mems = [
    memory({ id: "target", summary: "古い解釈の記録" }),
    memory({
      id: "fixer", summary: `${TOPIC_CANARY}の訂正`,
      corrections: [{ id: "c1", targetMemoryId: "target", quote: "さっきの話は違う", statedAt: "2026-01-03T00:00:00.000Z", sourceConversationId: "conv-old" } as never],
    }),
    memory({ id: "other", summary: "別の記録" }),
  ];
  const plan = wd.prepareDeliveryWillPlan([topicRecord()], mems);
  assert.deepEqual(wd.memoryPoolDeliveryView(mems, plan).map((m) => m.id), ["other"]);
  // Capture 保存時：対象話題の claim は保存しない。targetSlot 単独では止めない
  const draft = { slot: "household:child", category: "household", statement: `${TOPIC_CANARY}に関する前提` };
  assert.equal(pw.draftBlockedByWill([topicRecord()], draft), true);
  assert.equal(pw.draftBlockedByWill([topicRecord({ targetTerms: undefined, targetSlot: "household:child", targetRecordIds: ["x"] })], draft), false);
  // 暫定計画：会話中の拒否から話題範囲は自動生成されない
  const provisional = wd.provisionalWillRecordsFromTurns([{ role: "user", content: "子どものことは覚えないで" }]);
  assert.ok(provisional.every((r) => r.kind !== "refuse-delivery"));
});

test("2a 組み立て：話題範囲で配送ビューと過去文脈が濾過され、現在発言は残る", async () => {
  const mems = [
    memory({ id: "blocked", summary: `${TOPIC_CANARY}の記録`, content: `${TOPIC_CANARY}本文`, keywords: [TOPIC_CANARY] }),
    memory({ id: "park", summary: "公園の記録", content: "公園へ行った。", keywords: ["公園"] }),
  ];
  const turns = [
    { role: "user", content: `${TOPIC_CANARY}の話をした` },
    { role: "ai", content: "そうですね" },
    { role: "user", content: "公園の話をしよう" },
  ];
  const { sources, calls } = makeSources({
    loadMemories: async () => mems,
    loadProfileWill: async () => ({ status: "readable" as const, records: [topicRecord()] }),
    retrieve: async (_text, options) => {
      calls.retrieveOptions.push(options);
      return [{ id: "park", summary: "公園の記録", keywords: [], date: "2026-01-01" } as never];
    },
  });
  const out = await asm.assembleChatContext(input(turns), sources, flags);
  const pool = (calls.retrieveOptions[0] as { preloadedMemoryPool?: MemoryObject[] }).preloadedMemoryPool;
  assert.deepEqual(pool?.map((m) => m.id), ["park"]);
  assert.deepEqual(out.deliveryTurns?.map((t) => t.content), ["公園の話をしよう"]);
  assert.deepEqual(out.recentUserTurnsTexts, ["公園の話をしよう"]);
  assert.ok(!JSON.stringify({ ...out, deliveryTurns: undefined }).includes(TOPIC_CANARY));
  // fail-closed では現在の発言のみ配送し、現在の会話は続く
  const fc = makeSources({ loadProfileWill: async () => ({ status: "partially-unreadable" as const, records: [topicRecord()], droppedCount: 1 }) });
  const fcOut = await asm.assembleChatContext(input(turns), fc.sources, flags);
  assert.deepEqual(fcOut.deliveryTurns?.map((t) => t.content), ["公園の話をしよう"]);
  assert.ok(fcOut.willStatus);
  assert.ok(!JSON.stringify(fcOut.willStatus).includes(TOPIC_CANARY)); // 状態表示に内容示唆なし
});

test("2a 再送（retry）経路：拒否対象の過去文脈が再配送されない", async () => {
  const aro = require(path.join(ROOT, "lib/aiReplyOutcome.js")) as typeof import("./aiReplyOutcome");
  const fs = require("node:fs") as typeof import("node:fs");
  // 途中で止まった応答で終わる会話。再送用turnsは最後の本人発言まで。
  const stored = [
    { role: "user", content: `${TOPIC_CANARY}の話をした` },
    { role: "ai", content: "そうですね" },
    { role: "user", content: "公園の話をしよう" },
    { role: "ai", content: "途中まで", interrupted: true },
  ] as never[];
  const retryTurns = aro.retryableTurns(stored as never);
  assert.ok(retryTurns);
  assert.equal(retryTurns.length, 3);
  // ChatScreen は再送用turnsを組み立て入力にし、配送ビューを優先して送る
  // （retryTurns が deliveryTurns を迂回する形が再発しないことを固定する）。
  const chatScreen = fs.readFileSync(path.join(ROOT, "..", "src", "components", "ChatScreen.tsx"), "utf8");
  assert.ok(chatScreen.includes("const assemblyTurns = retryTurns ?? updated.turns;"));
  assert.ok(chatScreen.includes("turns: turnsForAi(assembled.deliveryTurns ?? assemblyTurns),"));
  assert.ok(!chatScreen.includes("retryTurns ?? assembled.deliveryTurns"));
  // 再送用turnsで組み立てても、話題範囲の配送ビューから拒否対象は除外される
  const { sources } = makeSources({
    loadMemories: async () => [],
    loadProfileWill: async () => ({ status: "readable" as const, records: [topicRecord()] }),
  });
  const out = await asm.assembleChatContext(input(retryTurns as never), sources, flags);
  assert.deepEqual(out.deliveryTurns?.map((t) => t.content), ["公園の話をしよう"]);
  assert.ok(!JSON.stringify(out.deliveryTurns).includes(TOPIC_CANARY));
});

test("明示拒否・撤回：新形式 household slot（household:partner:配偶者等）でも関係表示・基本事実が遮断される", () => {
  const spouseMemory = memory({
    id: "mem-spouse",
    summary: "家族の話をした",
    profileClaims: [claim({ id: "claim-spouse", slot: "household:partner:配偶者", value: undefined, statement: "妻がいる" })],
    personMentions: [{ groupingKey: "person-spouse", displayName: "妻", relation: "spouse", assertion: "explicit", quote: "妻が", statedAt: "2026-01-01T00:00:00.000Z", sourceConversationId: "conv-old", recordedAt: "2026-01-01T00:00:00.000Z" } as never],
    personFactClaims: [{ id: "fact-spouse", groupingKey: "person-spouse", displayName: "妻", relation: "spouse", kind: "age", value: "40歳", quote: "妻は40歳", statedAt: "2026-01-01T00:00:00.000Z", sourceConversationId: "conv-old", recordedAt: "2026-01-01T00:00:00.000Z" } as never],
  });
  for (const kind of ["refuse-profile", "retract"] as const) {
    const rec = willRecord({ kind, slot: "household:partner:配偶者", anchorTerms: ["妻"] });
    const plan = wd.prepareDeliveryWillPlan([rec], [spouseMemory]);
    assert.ok(!plan.blockedRelations.has("spouse"), `${kind}: 新形式slotは関係全体の遮断にしない`);
    const view = wd.memoryPoolDeliveryView([spouseMemory], plan);
    assert.equal(view[0].personMentions?.length ?? 0, 0, `${kind}: 配偶者の mention が配送されない`);
    assert.equal(view[0].personFactClaims?.length ?? 0, 0, `${kind}: 配偶者の基本事実が配送されない`);
    assert.equal(view[0].profileClaims?.length ?? 0, 0, `${kind}: 配偶者の前提 claim が配送されない`);
  }
  // 前提スイッチ（refuse-use）は前提 claim だけを外し、人物情報は通常どおり残る
  const switchPlan = wd.prepareDeliveryWillPlan(
    [willRecord({ kind: "refuse-use", slot: "household:partner:配偶者", anchorTerms: ["妻"] })],
    [spouseMemory]
  );
  const switchView = wd.memoryPoolDeliveryView([spouseMemory], switchPlan);
  assert.equal(switchView[0].profileClaims?.length ?? 0, 0);
  assert.equal(switchView[0].personMentions?.length ?? 0, 1);
  assert.equal(switchView[0].personFactClaims?.length ?? 0, 1);
  assert.ok(!switchPlan.blockedRelations.has("spouse"));
  assert.deepEqual(switchPlan.blockedHouseholdFacts, []);
  // 個別事実の新形式（長男）は関係全体を遮断せず、旧形式（household:child）の明示拒否は従来どおり関係全体に届く
  const elderPlan = wd.prepareDeliveryWillPlan(
    [willRecord({ kind: "refuse-profile", slot: "household:child:長男", anchorTerms: ["長男"] })],
    []
  );
  assert.ok(!elderPlan.blockedRelations.has("child"));
  const legacyPlan = wd.prepareDeliveryWillPlan([willRecord({ kind: "refuse-profile" })], []);
  assert.ok(legacyPlan.blockedRelations.has("child"));
  const legacySwitchPlan = wd.prepareDeliveryWillPlan([willRecord()], []);
  assert.ok(!legacySwitchPlan.blockedRelations.has("child"), "旧形式 slot の前提スイッチも人物には連動しない");
  // 遮断 claim 側の slot が新形式でも、明示拒否では対象人物だけが遮断される（記録に slot が無い経路）
  const blockedClaimPlan = wd.prepareDeliveryWillPlan(
    [willRecord({ kind: "refuse-profile", slot: undefined, anchorTerms: ["妻がいる"] })],
    [spouseMemory]
  );
  assert.ok(!blockedClaimPlan.blockedRelations.has("spouse"));
  assert.equal(wd.memoryPoolDeliveryView([spouseMemory], blockedClaimPlan)[0].personMentions?.length ?? 0, 0);
});

test("明示拒否：household個別事実は対象人物だけに届き、同じ関係の別人物は残る", () => {
  const personMemory = (id: string, name: string, relation: string, slot: string, statement: string) => memory({
    id,
    summary: "家族の話をした",
    profileClaims: [claim({ id: `claim-${id}`, slot, value: undefined, statement })],
    personMentions: [{ groupingKey: name, displayName: name, relation, assertion: "explicit", quote: `${name}が`, statedAt: "2026-01-01T00:00:00.000Z", sourceConversationId: "conv-old", recordedAt: "2026-01-01T00:00:00.000Z" } as never],
    personFactClaims: [{ id: `fact-${id}`, groupingKey: name, displayName: name, relation, kind: "age", value: "5歳", quote: `${name}は5歳`, statedAt: "2026-01-01T00:00:00.000Z", sourceConversationId: "conv-old", recordedAt: "2026-01-01T00:00:00.000Z" } as never],
  });
  const elder = personMemory("elder", "長男", "child", "household:child:長男", "長男がいる");
  const younger = personMemory("younger", "次男", "child", "household:child:次男", "次男がいる");
  const father = personMemory("father", "父", "parent", "household:parent:父", "父がいる");
  const mother = personMemory("mother", "母", "parent", "household:parent:母", "母がいる");
  const brother = personMemory("brother", "兄", "sibling", "household:sibling:兄", "兄がいる");
  const youngerBrother = personMemory("younger-brother", "弟", "sibling", "household:sibling:弟", "弟がいる");
  const all = [elder, younger, father, mother, brother, youngerBrother];

  for (const [slot, anchor, blockedId, keptId] of [
    ["household:child:長男", "長男", "elder", "younger"],
    ["household:parent:父", "父", "father", "mother"],
    ["household:sibling:兄", "兄", "brother", "younger-brother"],
  ] as const) {
    const plan = wd.prepareDeliveryWillPlan([willRecord({ kind: "refuse-profile", slot, anchorTerms: [anchor] })], all);
    const view = wd.memoryPoolDeliveryView(all, plan);
    const blocked = view.find((m) => m.id === blockedId)!;
    const kept = view.find((m) => m.id === keptId)!;
    assert.equal(blocked.personMentions?.length ?? 0, 0, `${slot}: 対象人物のmentionは外れる`);
    assert.equal(blocked.personFactClaims?.length ?? 0, 0, `${slot}: 対象人物の基本事実は外れる`);
    assert.equal(blocked.profileClaims?.length ?? 0, 0, `${slot}: 対象人物の前提claimは外れる`);
    assert.equal(kept.personMentions?.length ?? 0, 1, `${slot}: 同じ関係の別人物のmentionは残る`);
    assert.equal(kept.personFactClaims?.length ?? 0, 1, `${slot}: 同じ関係の別人物の基本事実は残る`);
    assert.equal(kept.profileClaims?.length ?? 0, 1, `${slot}: 同じ関係の別人物の前提claimは残る`);
  }

  // 人物ビュー・人物文脈の関係表示と基本事実も対象人物だけ外れる
  const elderPlan = wd.prepareDeliveryWillPlan(
    [willRecord({ kind: "refuse-profile", slot: "household:child:長男", anchorTerms: ["長男"] })],
    all
  );
  const views = wd.finalCheckPersonViews([
    { groupingKey: "長男", displayName: "長男", relation: "child", relationContested: false, memoryIds: ["elder"], basicFacts: ["長男は5歳"] },
    { groupingKey: "次男", displayName: "次男", relation: "child", relationContested: false, memoryIds: ["younger"], basicFacts: ["次男は5歳"] },
  ] as never, elderPlan)!;
  assert.equal(views[0].relation, undefined);
  assert.equal(views[0].basicFacts, undefined);
  assert.equal(views[1].relation, "child");
  assert.deepEqual(views[1].basicFacts, ["次男は5歳"]);
  const contexts = wd.finalCheckPersonContexts([
    { key: "長男", names: ["長男"], relation: { label: "子ども" }, conclusions: [], plans: [], events: [], candidates: [], memoryIds: ["elder"] },
    { key: "次男", names: ["次男"], relation: { label: "子ども" }, conclusions: [], plans: [], events: [], candidates: [], memoryIds: ["younger"] },
  ] as never, elderPlan);
  assert.equal(contexts[0].relation, undefined);
  assert.equal(contexts[1].relation?.label, "子ども");

  // 旧形式の関係全体への明示拒否は従来どおり長男・次男の両方に届く
  const legacyPlan = wd.prepareDeliveryWillPlan([willRecord({ kind: "refuse-profile" })], all);
  const legacyView = wd.memoryPoolDeliveryView([elder, younger], legacyPlan);
  assert.ok(legacyView.every((m) => (m.personMentions?.length ?? 0) === 0));
  assert.ok(legacyView.every((m) => (m.personFactClaims?.length ?? 0) === 0));
});

test("前提スイッチ：長男をオフにしても人物情報・通常の記憶は配送され、前提だけが外れる", () => {
  const elder = memory({
    id: "elder-switch",
    summary: "長男がいる話をした",
    content: "長男がいることと、週末の話をした。",
    profileClaims: [claim({ id: "claim-elder-switch", slot: "household:child:長男", value: undefined, statement: "長男がいる" })],
    personMentions: [{ groupingKey: "長男", displayName: "長男", relation: "child", assertion: "explicit", quote: "長男が", statedAt: "2026-01-01T00:00:00.000Z", sourceConversationId: "conv-old", recordedAt: "2026-01-01T00:00:00.000Z" } as never],
    personFactClaims: [{ id: "fact-elder-switch", groupingKey: "長男", displayName: "長男", relation: "child", kind: "age", value: "5歳", quote: "長男は5歳", statedAt: "2026-01-01T00:00:00.000Z", sourceConversationId: "conv-old", recordedAt: "2026-01-01T00:00:00.000Z" } as never],
  });
  const switchPlan = wd.prepareDeliveryWillPlan(
    [willRecord({ kind: "refuse-use", slot: "household:child:長男", anchorTerms: ["長男"] })],
    [elder]
  );
  const view = wd.memoryPoolDeliveryView([elder], switchPlan);
  assert.deepEqual(view[0].profileClaims, [], "前提としては出ない");
  assert.equal(view[0].personMentions?.length, 1, "人物言及は通常どおり配送される");
  assert.equal(view[0].personFactClaims?.length, 1, "人物基本事実は通常どおり配送される");
  assert.equal(wd.householdPersonBlocked(switchPlan, { displayName: "長男", groupingKey: "長男", relation: "child" }), false);
  assert.equal(wd.householdPersonBlocked(switchPlan, { displayName: "妹尾さん" }), false);
  assert.deepEqual(switchPlan.blockedClaimStatements, [], "言明を含む通常の記憶を止めない");
  assert.equal(wd.explicitSearchMemoryBlocked(elder, switchPlan), false);
  const personViews = wd.finalCheckPersonViews([
    { groupingKey: "長男", displayName: "長男", relation: "child", relationContested: false, memoryIds: ["elder-switch"], basicFacts: ["長男は5歳"] },
  ] as never, switchPlan)!;
  assert.equal(personViews[0].relation, "child");
  assert.deepEqual(personViews[0].basicFacts, ["長男は5歳"]);
  const contexts = wd.finalCheckPersonContexts([
    { key: "長男", names: ["長男"], relation: { label: "子ども" }, conclusions: [], plans: [], events: [], candidates: [], memoryIds: ["elder-switch"] },
  ] as never, switchPlan);
  assert.equal(contexts[0].relation?.label, "子ども");

  // 同じ対象への明示拒否が重なれば、従来どおり人物情報・言明も遮断される
  const explicitPlan = wd.prepareDeliveryWillPlan(
    [
      willRecord({ id: "will-switch", kind: "refuse-use", slot: "household:child:長男", anchorTerms: ["長男"] }),
      willRecord({ id: "will-explicit", kind: "refuse-profile", slot: "household:child:長男", anchorTerms: ["長男"] }),
    ],
    [elder]
  );
  const explicitView = wd.memoryPoolDeliveryView([elder], explicitPlan);
  assert.deepEqual(explicitView[0].profileClaims, []);
  assert.deepEqual(explicitView[0].personMentions, []);
  assert.deepEqual(explicitView[0].personFactClaims, []);
  assert.equal(wd.explicitSearchMemoryBlocked(elder, explicitPlan), true);
});
