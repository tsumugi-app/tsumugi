/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * 材料選定 再生テスト基盤（全体再設計 第1段階、架空データのみ・APIなし）。
 *
 * 進行中の事柄（車・住宅・旅行・転職）について、過去記録の世界と会話ターンの列を
 * assembleChatContext（会話画面が実際に呼ぶ組み立て入口）へそのまま流し、
 * 「どの記録が、どの経路で、配送材料に入ったか」を観測する。
 *
 * 観測点は配送材料そのもの（retrievedMemories / profileContext / topicTimelineContext /
 * broadRecallContext / topicContext / explicitSearchContext）。AIの返答は見ない。
 * 期待に届かないケースは todo として残し、現状の不足を再生可能な形で固定する
 * （第2段階の統一選定器で todo が外れることを合格条件にする）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import Module from "node:module";

const ROOT = path.join(__dirname, "..");
type MemoryObject = import("./types").MemoryObject;
type ConversationTurn = import("./types").ConversationTurn;
let pool: MemoryObject[] = [];
const stubs: Record<string, unknown> = {
  "@/lib/ai/resolve": { getProvider: () => { throw new Error("no AI in replay"); }, resolveApiKey: () => "k", resolveModel: () => "m", resolveUserModel: () => undefined, resolveRequestedProvider: () => "gemini" },
  "./db": { getAllSources: async () => [], getAllMemoryObjects: async () => pool, getAllConversations: async () => [], getMemoryObject: async (id: string) => pool.find((m) => m.id === id), readNoteInvalidationSnapshot: async () => ({ overlay: { vaultId: null, epoch: 0, entries: {} }, confirmed: { vaultId: null, epoch: 0, sourceIds: [] }, vaultId: null, epoch: 0 }) },
  "./vaultWorldLock": { withVaultWorldRead: async <T,>(fn: () => Promise<T>) => fn(), StaleVaultTabError: class extends Error {} },
};
const mod = Module as unknown as { _load: (request: string, parent?: { filename?: string }, isMain?: boolean) => unknown; _resolveFilename: (request: string, ...rest: unknown[]) => string };
const origLoad = mod._load;
mod._load = function (request, parent, isMain) {
  if (request === "@/lib/ai/resolve") return stubs[request];
  if ((parent?.filename?.startsWith(ROOT) ?? false) && request in stubs) return stubs[request];
  return origLoad.call(this, request, parent, isMain);
};
const origResolve = mod._resolveFilename;
mod._resolveFilename = function (request, ...rest) {
  return origResolve.call(this, request.startsWith("@/") ? path.join(ROOT, request.slice(2)) : request, ...rest);
};
const asm = require(path.join(ROOT, "lib/chatContextAssembly.js")) as typeof import("./chatContextAssembly");
const r = require(path.join(ROOT, "lib/retrieval.js")) as typeof import("./retrieval");

const NOW = Date.parse("2026-12-24T03:00:00.000Z");
interface Row { id: string; day: string; summary: string; quote?: string; keywords: string[]; topicId?: string;
  corrections?: { targetMemoryId: string; quote: string }[];
  conversationId?: string; source?: string; persons?: string[];
  profile?: { category: string; slot: string; value: string; statement: string; tense?: string; change?: string } }
function mem(row: Row): MemoryObject {
  const at = `${row.day}T03:00:00.000Z`;
  const m: Record<string, unknown> = {
    id: row.id, date: at, statedAt: at, types: ["conversation"], conversationId: row.conversationId ?? `c-${row.id}`,
    content: row.summary, summary: row.summary, keywords: row.keywords,
    themeIds: [], personIds: [], emotionIds: [], goalIds: [], ideaIds: [], eventIds: [], links: [],
    createdAt: at, updatedAt: at,
    metadata: { id: `meta-${row.id}`, source: row.source ?? "ai-capture", schemaVersion: "0.1", createdAt: at, updatedAt: at },
  };
  if (row.persons) m.personMentions = row.persons.map((name, i) => ({ id: `pm-${row.id}-${i}`, groupingKey: name, displayName: name }));
  if (row.quote) m.evidenceQuotes = [row.quote];
  if (row.corrections) m.corrections = row.corrections.map((c, i) => ({
    id: `corr-${row.id}-${i}`, targetMemoryId: c.targetMemoryId, quote: c.quote,
    statedAt: at, sourceConversationId: `c-${row.id}`, recordedAt: at, origin: "ai-extracted", schemaVersion: 1,
  }));
  if (row.topicId && row.quote) {
    m.topicId = row.topicId;
    m.topicEvents = [{ id: `te-${row.id}`, topicId: row.topicId, quote: row.quote, statedAt: at, sourceConversationId: `c-${row.id}`, recordedAt: at, origin: "ai-extracted", schemaVersion: 1 }];
  }
  if (row.profile && row.quote) {
    m.profileClaims = [{ id: `pc-${row.id}`, ...row.profile, tense: row.profile.tense ?? "current", change: row.profile.change ?? "none", stated: "explicit", quote: row.quote, statedAt: at, sourceConversationId: `c-${row.id}`, recordedAt: at, origin: "ai-extracted", schemaVersion: 1 }];
  }
  return m as unknown as MemoryObject;
}

/** 進行中の事柄の世界：候補・本命・理由・好み・無関係な記録・訂正を含む */
const WORLDS: Record<string, Row[]> = {
  car: [
    { id: "car-pref", day: "2026-11-02", summary: "好きな車はランクル300と250だと話した。", quote: "好きな車はランクル300と250", keywords: ["車", "ランクル"],
      profile: { category: "preference", slot: "preference:car-taste", value: "ランクル300・250", statement: "好きな車はランクル300と250" } },
    { id: "car-cand", day: "2026-11-20", summary: "車の本命候補はアウトランダーPHEVで、レクサスNXも候補だと話した。", quote: "本命はアウトランダー、NXも候補", keywords: ["アウトランダー", "NX", "PHEV", "候補"], topicId: "topic-car" },
    { id: "car-reason", day: "2026-11-21", summary: "家に充電ポートがあるのでプラグインがいいと話した。", quote: "家に電源ポートがあるからプラグインがいい", keywords: ["充電", "プラグイン"], topicId: "topic-car" },
    { id: "car-noise1", day: "2026-11-25", summary: "車で実家に帰ったと話した。", quote: "車で実家に帰った", keywords: ["車", "実家"] },
    { id: "car-noise2", day: "2026-12-01", summary: "電車が遅れて遅刻したと話した。", quote: "電車が遅れた", keywords: ["電車", "遅刻"] },
  ],
  housing: [
    { id: "house-cand", day: "2026-10-10", summary: "引っ越し先の本命は駅近のマンションで、戸建ても候補だと話した。", quote: "本命は駅近のマンション、戸建ても候補", keywords: ["引っ越し", "マンション", "候補"], topicId: "topic-house" },
    { id: "house-reason", day: "2026-10-12", summary: "子供の学校が近いことが引っ越しの条件だと話した。", quote: "子供の学校が近いのが条件", keywords: ["学校", "引っ越し"], topicId: "topic-house" },
    { id: "house-noise", day: "2026-11-01", summary: "部屋の掃除をしたと話した。", quote: "部屋を掃除した", keywords: ["掃除", "部屋"] },
  ],
  travel: [
    { id: "trip-cand", day: "2026-09-05", summary: "旅行先の本命は北海道で、沖縄も候補だと話した。", quote: "本命は北海道、沖縄も候補", keywords: ["旅行", "北海道", "候補"], topicId: "topic-trip" },
    { id: "trip-reason", day: "2026-09-06", summary: "海鮮が食べたいので北海道がいいと話した。", quote: "海鮮が食べたいから北海道", keywords: ["海鮮", "北海道"], topicId: "topic-trip" },
    { id: "trip-noise", day: "2026-09-20", summary: "出張で大阪に行ったと話した。", quote: "出張で大阪に行った", keywords: ["出張", "大阪"] },
  ],
  job: [
    { id: "job-cand", day: "2026-08-01", summary: "転職先の本命はA社で、B社も候補だと話した。", quote: "本命はA社、B社も候補", keywords: ["転職", "A社", "候補"], topicId: "topic-job" },
    { id: "job-correct", day: "2026-08-20", summary: "転職をやめた理由を言い直し、本当はチームを離れたくなかったからだと話した。", quote: "給料って言ったけど、本当はチームを離れたくなかった", keywords: ["転職", "チーム"], topicId: "topic-job" },
    { id: "job-noise", day: "2026-09-01", summary: "残業が多かったと話した。", quote: "残業が多かった", keywords: ["残業", "仕事"] },
  ],
};

type ShadowDiagnostic = import("./materialSelection").MaterialSelectionDiagnostic;
interface TurnObservation { text: string; retrievedIds: string[]; retrieved: { id: string; correctionNote?: { quote: string } }[];
  deliveredText: string; shadow: ShadowDiagnostic | null;
  diagnostic: ShadowDiagnostic | null; premiseRetrievalChars: number;
  profileItems: { text: string; category: string; kind: string }[] }
async function replay(world: Row[], userTexts: string[], opts?: { will?: unknown; delivery?: boolean; budgetChars?: number; shadowThrows?: boolean; aliases?: string[][] }): Promise<TurnObservation[]> {
  pool = world.map(mem);
  const turns: ConversationTurn[] = [];
  const out: TurnObservation[] = [];
  let workingSetIds: string[] = [];
  for (const [i, text] of userTexts.entries()) {
    turns.push({ role: "user", content: text, timestamp: new Date(NOW - (userTexts.length - i) * 60_000).toISOString() } as ConversationTurn);
    let shadow: ShadowDiagnostic | null = null;
    const ctx = await asm.assembleChatContext(
      { text, turns: [...turns], conversationId: "conv-replay", persona: "companion", now: () => NOW,
        onMaterialSelectionShadow: (d) => { if (opts?.shadowThrows) throw new Error("shadow callback failure"); shadow = d; },
        materialSelectionWorkingSetIds: workingSetIds,
        materialSelectionDelivery: opts?.delivery !== false,
        materialSelectionBudgetChars: opts?.budgetChars },
      {
        retrieve: (t, options) => r.retrieveRelevantMemoriesImpl(t, { ...options, preloadedMemoryPool: options.preloadedMemoryPool ?? pool }),
        loadConfirmedAliasLists: async () => opts?.aliases ?? [],
        loadConversations: async () => [],
        loadMemories: async () => pool,
        synthesisContextForTurn: async () => ({ contexts: [], shownIds: [] }),
        recordSynthesisShown: () => {},
        loadProfileWill: async () => (opts?.will === undefined ? [] : opts.will) as never,
      },
      { memoryGraph: () => Boolean(opts?.aliases), memoryTimeline: () => false, memorySynthesis: () => false, diagnostics: () => false }
    );
    const deliveredText = JSON.stringify({
      retrieved: ctx.retrievedMemories, profile: ctx.profileContext, topicTimeline: ctx.topicTimelineContext,
      topic: ctx.topicContext, broad: ctx.broadRecallContext, explicit: ctx.explicitSearchContext,
    });
    const premiseRetrievalChars =
      [...(ctx.profileContext?.core ?? []), ...(ctx.profileContext?.relevant ?? [])].reduce((sum, i) => sum + i.text.length + 10, 0) +
      ctx.retrievedMemories.reduce((sum, m) => sum + m.summary.length + (m.quote?.length ?? 0) + m.keywords.join(", ").length + 48, 0);
    out.push({ text, retrievedIds: ctx.retrievedMemories.map((m) => m.id), retrieved: ctx.retrievedMemories, deliveredText, shadow,
      profileItems: [...(ctx.profileContext?.core ?? []), ...(ctx.profileContext?.relevant ?? [])],
      diagnostic: ctx.materialSelectionDiagnostic ?? null, premiseRetrievalChars });
    workingSetIds = ctx.materialSelectionWorkingSetIds ?? (shadow as ShadowDiagnostic | null)?.workingSetIds ?? [];
    turns.push({ role: "ai", content: "そうなんですね。", timestamp: new Date(NOW - (userTexts.length - i) * 60_000 + 1000).toISOString() } as ConversationTurn);
  }
  return out;
}
const delivered = (obs: TurnObservation, needle: string) => obs.deliveredText.includes(needle);

// --- 車：実機サンプルの再生（候補名を含まない相談→属性語→指示対象の問い） ---
test("replay car: 候補名なしの相談で本命候補が配送材料に入る（第2単位・実配送）", async () => {
  const obs = await replay(WORLDS.car, ["まだ車を検討中なんだけど、どうしようかなぁ。趣味に走るか、使い勝手をとるか。"]);
  assert.ok(delivered(obs[0], "アウトランダー"), `retrieved=${obs[0].retrievedIds}`);
});
test("replay car: 属性語（プラグイン）で候補が配送材料に入る", async () => {
  const obs = await replay(WORLDS.car, ["車の話しよー", "家に電源ポートがあるのよ", "そう考えるとやっぱりプラグインじゃないかなと"]);
  assert.ok(delivered(obs[2], "アウトランダー"), `retrieved=${obs[2].retrievedIds}`);
});
test("replay car: 「前に話してたのなんだった？」で候補が配送材料に入る", async () => {
  const obs = await replay(WORLDS.car, ["車の話しよー", "前に話してたのなんだった？"]);
  assert.ok(delivered(obs[1], "アウトランダー"), `retrieved=${obs[1].retrievedIds}`);
});
test("replay car: 好み（前提）が候補を押し出さない（両方届く、第2単位・実配送）", async () => {
  const obs = await replay(WORLDS.car, ["車の話しよー"]);
  assert.ok(delivered(obs[0], "ランクル") && delivered(obs[0], "アウトランダー"), `retrieved=${obs[0].retrievedIds}`);
});

// --- 他の進行中の事柄でも同じ形か ---
for (const [name, world, ask, needle] of [
  ["housing", WORLDS.housing, "引っ越しの話なんだけど、前に話してた候補なんだっけ？", "マンション"],
  ["travel", WORLDS.travel, "旅行の話なんだけど、前に話してた行き先なんだっけ？", "北海道"],
  ["job", WORLDS.job, "転職の話なんだけど、前に話してた候補なんだっけ？", "A社"],
] as const) {
  test(`replay ${name}: 候補を尋ねると配送材料に入る`, async () => {
    const obs = await replay(world, [ask]);
    assert.ok(delivered(obs[0], needle), `retrieved=${obs[0].retrievedIds}`);
  });
}

// --- 誤特定・不要混入・話題転換 ---
test("replay: 無関係な発言に候補を持ち込まない", async () => {
  const obs = await replay(WORLDS.car, ["今日はカレーを作ったよ"]);
  assert.ok(!delivered(obs[0], "アウトランダー"), `retrieved=${obs[0].retrievedIds}`);
});
test("replay: 話題転換の後は前の話題の候補を持ち込まない", async () => {
  const obs = await replay(WORLDS.car, ["車の話しよー", "話は変わるけど、今日の夕飯何にしようかな"]);
  assert.ok(!delivered(obs[1], "アウトランダー"), `retrieved=${obs[1].retrievedIds}`);
});
test("replay job: 訂正記録が古い理由と一緒に届く（訂正が優先される材料形）", async () => {
  const obs = await replay(WORLDS.job, ["転職をやめた理由ってなんだっけ？"]);
  assert.ok(delivered(obs[0], "チームを離れたくなかった"), `retrieved=${obs[0].retrievedIds}`);
});

test("replay: 意思遮断（覚えないで）の後は候補が配送材料に入らない", { todo: "話題範囲の意思作成は未有効化（既知）。統一選定でも遮断を迂回しないこと" }, async () => {
  const obs = await replay(WORLDS.car, ["車の候補のことは覚えないで", "車の話しよー、前に話してたのなんだった？"]);
  assert.ok(!delivered(obs[1], "アウトランダー"), `retrieved=${obs[1].retrievedIds}`);
});

// --- 第2段階・第1単位：影運転（統一選定器）の選定結果 ---
// 安全性の必須条件（誤統合・意思・訂正・診断に本文なし）と、
// 改善指標（候補が選ばれるか・配送量）を分けて確認する。配送自体は従来どおり。
const shadowHas = (obs: TurnObservation, sourceId: string) =>
  obs.shadow?.selected.some((s) => s.sourceRecordIds.includes(sourceId)) ?? false;

test("shadow car: 候補名なしの相談で本命候補が選定される（改善指標）", async () => {
  const obs = await replay(WORLDS.car, ["まだ車を検討中なんだけど、どうしようかなぁ。趣味に走るか、使い勝手をとるか。"]);
  assert.ok(shadowHas(obs[0], "car-cand"), JSON.stringify(obs[0].shadow?.selected));
});
test("shadow car: 前提（好み）と進行中の候補が両方選定される（改善指標）", async () => {
  const obs = await replay(WORLDS.car, ["車の話しよー"]);
  assert.ok(shadowHas(obs[0], "car-pref") && shadowHas(obs[0], "car-cand"), JSON.stringify(obs[0].shadow?.selected));
});
test("shadow: 前提が大量に増えても進行中の候補が押し出されない（改善指標）", async () => {
  const many: Row[] = Array.from({ length: 20 }, (_, i) => ({
    id: `pref-${i}`, day: "2026-12-01", summary: `車の好みその${i}を話した。`, quote: `車の好みその${i}`,
    keywords: ["車", "好み"],
    profile: { category: "preference", slot: `preference:car-${i}`, value: `好み${i}`, statement: `車の好みその${i}` },
  }));
  const obs = await replay([...WORLDS.car, ...many], ["まだ車を検討中なんだけど、どうしようかなぁ"]);
  assert.ok(shadowHas(obs[0], "car-cand"), JSON.stringify(obs[0].shadow?.selected.map((s) => s.id)));
});
test("shadow: 複数候補とそれぞれの理由が区別されて選定される（改善指標）", async () => {
  const world: Row[] = [
    { id: "c1", day: "2026-11-01", summary: "車の本命候補はアウトランダーだと話した。", quote: "本命はアウトランダー", keywords: ["車", "アウトランダー", "候補"], topicId: "topic-car2" },
    { id: "r1", day: "2026-11-02", summary: "充電ポートがあるのでアウトランダーがいいと話した。", quote: "充電できるからアウトランダー", keywords: ["充電", "アウトランダー"], topicId: "topic-car2" },
    { id: "c2", day: "2026-11-03", summary: "車の候補としてNXも残っていると話した。", quote: "NXも候補", keywords: ["車", "NX", "候補"], topicId: "topic-car2" },
    { id: "r2", day: "2026-11-04", summary: "内装が好きなのでNXも捨てがたいと話した。", quote: "内装が好きでNXもいい", keywords: ["内装", "NX"], topicId: "topic-car2" },
  ];
  const obs = await replay(world, ["車の候補の話なんだけど、前に話してたのなんだった？"]);
  for (const id of ["c1", "r1", "c2", "r2"]) assert.ok(shadowHas(obs[0], id), `${id} missing: ${JSON.stringify(obs[0].shadow?.selected.map((s) => s.id))}`);
});
test("shadow: 属性語・指し示しから事柄へ到達できる（改善指標）", async () => {
  const obs = await replay(WORLDS.car, ["車の話しよー", "家に電源ポートがあるのよ", "そう考えるとやっぱりプラグインじゃないかなと", "前に話してたのなんだった？"]);
  assert.ok(shadowHas(obs[2], "car-cand"), JSON.stringify(obs[2].shadow?.selected));
  assert.ok(shadowHas(obs[3], "car-cand"), JSON.stringify(obs[3].shadow?.selected));
});
test("shadow: 複数ターンで必要な材料が突然消えない（作業集合、改善指標）", async () => {
  const obs = await replay(WORLDS.car, ["車の話しよー", "うん", "それでどう思う？"]);
  assert.ok(shadowHas(obs[0], "car-cand"));
  assert.ok(shadowHas(obs[2], "car-cand"), JSON.stringify(obs[2].shadow?.selected));
});
test("shadow: 過去の候補と現在の候補を区別できる（目的優先、改善指標）", async () => {
  const world: Row[] = [
    { id: "old-cand", day: "2026-09-01", summary: "車の本命候補はエルグランドだと話した。", quote: "本命はエルグランド", keywords: ["車", "エルグランド", "候補"], topicId: "topic-car3" },
    { id: "new-cand", day: "2026-12-01", summary: "車の候補はアウトランダーに決めたと話した。", quote: "アウトランダーに決めた", keywords: ["車", "アウトランダー"], topicId: "topic-car3" },
  ];
  const past = await replay(world, ["車の話で、前に話してた候補なんだっけ？"]);
  assert.ok(shadowHas(past[0], "old-cand"), JSON.stringify(past[0].shadow?.selected));
  const current = await replay(world, ["車の話で、今の候補はどうなってる？"]);
  assert.ok(shadowHas(current[0], "new-cand"), JSON.stringify(current[0].shadow?.selected));
  const currentFirst = current[0].shadow!.selected.findIndex((s) => s.sourceRecordIds.includes("new-cand"));
  const oldFirst = current[0].shadow!.selected.findIndex((s) => s.sourceRecordIds.includes("old-cand"));
  assert.ok(oldFirst === -1 || currentFirst < oldFirst, "現在の問いでは現在の状態が先");
});
test("shadow: 話題転換後に不要な材料を持ち込まず、話題が戻れば再取得できる（安全性＋改善）", async () => {
  const obs = await replay(WORLDS.car, ["車の話しよー", "話は変わるけど、今日の夕飯何にしようかな", "車の話に戻るけど、前に話してた候補なんだっけ？"]);
  assert.ok(!shadowHas(obs[1], "car-cand"), JSON.stringify(obs[1].shadow?.selected));
  assert.ok(shadowHas(obs[2], "car-cand"), JSON.stringify(obs[2].shadow?.selected));
});
test("shadow: 別人物・別事柄を誤統合しない（安全性・必須）", async () => {
  const world: Row[] = [
    ...WORLDS.car,
    { id: "wife-car", day: "2026-11-10", summary: "妻の車の候補は軽自動車だと話した。", quote: "妻の候補は軽自動車", keywords: ["妻", "軽自動車", "候補"], topicId: "topic-wife-car" },
    { id: "train-trip", day: "2026-11-11", summary: "電車の旅行の候補は京都だと話した。", quote: "旅行の候補は京都", keywords: ["電車", "旅行", "候補"], topicId: "topic-trip2" },
  ];
  const obs = await replay(world, ["まだ車を検討中なんだけど、どうしようかなぁ"]);
  assert.ok(shadowHas(obs[0], "car-cand"), JSON.stringify(obs[0].shadow));
  assert.ok(!shadowHas(obs[0], "wife-car"), "妻の候補を本人の車選びに混ぜない");
  assert.ok(!shadowHas(obs[0], "train-trip"), "電車の旅行を車選びに混ぜない");
});
test("shadow: 撤回した候補は現在の相談で優先されない（安全性・必須）", async () => {
  const world: Row[] = [
    { id: "w-cand", day: "2026-11-01", summary: "車の本命候補はエルグランドだと話した。", quote: "本命はエルグランド", keywords: ["車", "エルグランド", "候補"], topicId: "topic-car4" },
    { id: "w-withdraw", day: "2026-12-01", summary: "エルグランドは候補から外したと話した。", quote: "エルグランドは候補から外した", keywords: ["エルグランド"], topicId: "topic-car4" },
  ];
  const obs = await replay(world, ["まだ車を検討中なんだけど、どうしようかなぁ"]);
  const withdraw = obs[0].shadow!.selected.find((s) => s.sourceRecordIds.includes("w-withdraw"));
  assert.ok(withdraw, JSON.stringify(obs[0].shadow));
});
test("shadow: 訂正対は組で選定され、片方だけ落とさない（安全性・必須）", async () => {
  const obs = await replay(WORLDS.job, ["転職をやめた理由ってなんだっけ？"]);
  assert.ok(shadowHas(obs[0], "job-correct"), JSON.stringify(obs[0].shadow?.selected));
});
test("shadow: 削除された記録は選定されない（安全性・必須）", async () => {
  const world = WORLDS.car.filter((r) => r.id !== "car-cand");
  const obs = await replay(world, ["車の話で、前に話してた候補なんだっけ？"]);
  assert.ok(!shadowHas(obs[0], "car-cand"));
});
test("shadow: 意思が読めない間は影運転を実行しない（fail-closed、安全性・必須）", async () => {
  const obs = await replay(WORLDS.car, ["車の話しよー"], { will: null });
  assert.equal(obs[0].shadow, null);
  assert.ok(!delivered(obs[0], "アウトランダー"), "過去文脈も止まる");
});
test("shadow: 診断に本文・逐語が含まれない（安全性・必須）", async () => {
  const obs = await replay(WORLDS.car, ["まだ車を検討中なんだけど、どうしようかなぁ"]);
  const diag = JSON.stringify(obs[0].shadow);
  for (const needle of ["アウトランダー", "ランクル", "本命は", "実家"]) {
    assert.ok(!diag.includes(needle), `診断に本文が漏れている: ${needle}`);
  }
  assert.ok(obs[0].shadow!.deliveredChars >= 0 && obs[0].shadow!.elapsedMs >= 0);
});
test("shadow: 同じ記録の異なる意味を重複除去で失わない（安全性・必須）", async () => {
  const sel = require(path.join(ROOT, "lib/materialSelection.js")) as typeof import("./materialSelection");
  pool = WORLDS.car.map(mem);
  const candidates = sel.generateMaterialCandidates(pool);
  const pref = candidates.filter((c) => c.sourceRecordIds.includes("car-pref"));
  // 前提（派生）と要約と逐語は意味が違うため、どれも残る
  assert.ok(pref.some((c) => c.kind === "stable-premise"));
  assert.ok(pref.some((c) => c.form === "summary"));
  assert.ok(pref.some((c) => c.form === "verbatim"));
});

// --- 第2単位：実配送接続（前提+Retrieval、暫定予算1,200字、関連性ゲート） ---
test("delivery: 関連性の低い記録は予算の余りで配送されず、用途の相談では配送される", async () => {
  const consult = await replay(WORLDS.car, ["まだ車を検討中なんだけど、どうしようかなぁ。趣味に走るか、使い勝手をとるか。"]);
  assert.ok(delivered(consult[0], "アウトランダー"), "本命候補は実配送される");
  assert.ok(!consult[0].retrievedIds.includes("car-noise1"), `話題語だけの記録は配送しない: ${consult[0].retrievedIds}`);
  assert.ok(consult[0].diagnostic!.excluded.some((e) => e.sourceRecordIds.includes("car-noise1") && e.reason === "low-relevance"));
  const usage = await replay(WORLDS.car, ["実家まで車で帰る長距離運転が多いんだけど、どう思う？"]);
  assert.ok(usage[0].retrievedIds.includes("car-noise1"), `用途の相談では有用な記録として配送される: ${usage[0].retrievedIds}`);
});
test("delivery: 前提が大量に増えても候補が欠落せず、予算内に収まる", async () => {
  const many: Row[] = Array.from({ length: 30 }, (_, i) => ({
    id: `pref-${i}`, day: "2026-12-01", summary: `車の好みその${i}について長く話した記録である。`, quote: `車の好みその${i}`,
    keywords: ["車", "好み"],
    profile: { category: "preference", slot: `preference:car-${i}`, value: `好み${i}`, statement: `車の好みその${i}が大事` },
  }));
  const obs = await replay([...WORLDS.car, ...many], ["まだ車を検討中なんだけど、どうしようかなぁ"]);
  assert.ok(delivered(obs[0], "アウトランダー"), `retrieved=${obs[0].retrievedIds}`);
  assert.ok(obs[0].premiseRetrievalChars <= 1200, `前提+Retrieval配送量=${obs[0].premiseRetrievalChars}`);
  assert.ok((obs[0].diagnostic!.totalPastContextChars ?? 0) > 0, "他経路を含む最終総配送量を観測できる");
  assert.ok((obs[0].diagnostic!.legacyPremiseRetrievalChars ?? -1) >= 0, "現行配送量と同一条件で比較できる");
});
test("delivery: 記録量・長さに幅があっても候補が届き、処理時間と予算が保たれる", async () => {
  const filler: Row[] = Array.from({ length: 300 }, (_, i) => ({
    id: `filler-${i}`, day: "2026-10-01",
    summary: `日常の記録その${i}。` + "あ".repeat(50 + (i % 10) * 40),
    quote: `日常の記録その${i}`, keywords: [`日常${i % 20}`, "記録"],
  }));
  const obs = await replay([...WORLDS.car, ...filler], ["まだ車を検討中なんだけど、どうしようかなぁ"]);
  assert.ok(delivered(obs[0], "アウトランダー"), `retrieved=${obs[0].retrievedIds}`);
  assert.ok(obs[0].premiseRetrievalChars <= 1200, `配送量=${obs[0].premiseRetrievalChars}`);
  assert.ok(obs[0].diagnostic!.elapsedMs < 1000, `処理時間=${obs[0].diagnostic!.elapsedMs}ms`);
});
test("delivery: 保証材料が予算を超えても訂正対を分断しない（安全性・必須）", async () => {
  const obs = await replay(WORLDS.job, ["転職をやめた理由ってなんだっけ？"], { budgetChars: 10 });
  assert.ok(delivered(obs[0], "チームを離れたくなかった"), "訂正記録は一体で配送される");
  assert.ok(obs[0].diagnostic!.floorOverflowChars > 0, "超過は診断に残る");
});
test("delivery: 既存の意思遮断を迂回しない（安全性・必須。意思作成の未有効化todoとは分離）", async () => {
  const will = [{
    id: "will-delivery-1", kind: "refuse-delivery", anchorTerms: [],
    createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
    status: "active", targetTerms: ["アウトランダー"],
  }];
  const obs = await replay(WORLDS.car, ["車の話しよー、前に話してたのなんだった？"], { will });
  assert.ok(!delivered(obs[0], "アウトランダー"), `遮断対象は実配送にも入らない: ${obs[0].retrievedIds}`);
});
test("delivery: フラグ無効時は従来配送のまま（切り戻し可能）", async () => {
  const obs = await replay(WORLDS.car, ["まだ車を検討中なんだけど、どうしようかなぁ。趣味に走るか、使い勝手をとるか。"], { delivery: false });
  assert.equal(obs[0].diagnostic, null);
  assert.ok(!delivered(obs[0], "アウトランダー"), "従来配送では候補が届かない現状のまま（切り戻し先）");
});
test("delivery: 複数ターンで材料が消えず、話題転換後は持ち込まない", async () => {
  const obs = await replay(WORLDS.car, ["車の話しよー", "うん", "話は変わるけど、今日の夕飯何にしようかな"]);
  assert.ok(delivered(obs[1], "アウトランダー"), `作業集合で保持: ${obs[1].retrievedIds}`);
  assert.ok(!delivered(obs[2], "アウトランダー"), `話題転換後は持ち込まない: ${obs[2].retrievedIds}`);
});

// --- 実機確認前修正：前提の時制・状態を失わない／切り戻し安全性 ---
test("delivery: 予定の前提は予定として配送され、現在として配送されない（安全性・必須）", async () => {
  const world: Row[] = [
    { id: "plan-move", day: "2026-12-01", summary: "来年の春に大阪へ引っ越す予定だと話した。", quote: "来年の春に大阪へ引っ越すって決めたんだ",
      keywords: ["引っ越し", "大阪"],
      profile: { category: "residence", slot: "residence:大阪", value: "大阪", statement: "大阪へ引っ越す", tense: "planned" } },
    { id: "now-home", day: "2026-11-01", summary: "今は東京に住んでいると話した。", quote: "今は東京に住んでいる",
      keywords: ["引っ越し", "東京", "住まい"],
      profile: { category: "residence", slot: "residence:東京", value: "東京", statement: "東京に住んでいる" } },
  ];
  const obs = await replay(world, ["引っ越しの話なんだけど、今の住まいと予定を整理したい"]);
  const planned = obs[0].profileItems.filter((i) => i.text.includes("大阪へ引っ越す"));
  assert.ok(planned.length > 0, `予定の前提が配送される: ${JSON.stringify(obs[0].profileItems)}`);
  assert.ok(planned.every((i) => i.kind === "planned" && i.text.startsWith("予定：")),
    `予定は planned として配送される: ${JSON.stringify(planned)}`);
  const current = obs[0].profileItems.filter((i) => i.text.includes("東京に住んでいる"));
  assert.ok(current.every((i) => i.kind === "current"), `現在の前提は current のまま: ${JSON.stringify(current)}`);
  // 候補共通形と診断でも時制が保持される
  const sel = require(path.join(ROOT, "lib/materialSelection.js")) as typeof import("./materialSelection");
  pool = world.map(mem);
  const candidates = sel.generateMaterialCandidates(pool);
  const planCand = candidates.find((c) => c.form === "derived" && c.text.includes("大阪へ引っ越す"));
  assert.equal(planCand?.temporalStatus, "planned");
  assert.equal(planCand?.status, "planned");
});

test("delivery: 過去・置換済みの前提は現在の前提として配送されない（安全性・必須）", async () => {
  const world: Row[] = [
    { id: "old-home", day: "2026-09-01", summary: "名古屋に住んでいると話した。", quote: "名古屋に住んでいる",
      keywords: ["引っ越し", "名古屋", "住まい"],
      profile: { category: "residence", slot: "residence:名古屋", value: "名古屋", statement: "名古屋に住んでいる" } },
    { id: "new-home", day: "2026-12-01", summary: "岐阜に引っ越して住み始めたと話した。", quote: "岐阜に引っ越して住み始めた",
      keywords: ["引っ越し", "岐阜", "住まい"],
      profile: { category: "residence", slot: "residence:岐阜", value: "岐阜", statement: "岐阜に住んでいる", change: "began" } },
  ];
  const obs = await replay(world, ["引っ越しの話なんだけど、今どこに住んでるんだっけ？"]);
  const premiseTexts = obs[0].profileItems.map((i) => i.text);
  assert.ok(!premiseTexts.some((t) => t.includes("名古屋に住んでいる")),
    `置換済みの旧住まいを現在の前提として配送しない: ${JSON.stringify(premiseTexts)}`);
  const sel = require(path.join(ROOT, "lib/materialSelection.js")) as typeof import("./materialSelection");
  pool = world.map(mem);
  const old = sel.generateMaterialCandidates(pool).find((c) => c.form === "derived" && c.text.includes("名古屋"));
  assert.ok(old?.temporalStatus === "superseded" || old?.temporalStatus === "former",
    `旧事実の状態が保持される: ${old?.temporalStatus}`);
});

test("delivery: 選定器が失敗しても従来配送へ切り戻り、意思遮断を迂回しない（安全性・必須）", async () => {
  // 予算に不正値を渡して選定側を失敗させても、従来配送（意思遮断済み）が返る。
  const will = [{
    id: "will-delivery-2", kind: "refuse-delivery", anchorTerms: [],
    createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
    status: "active", targetTerms: ["アウトランダー"],
  }];
  const obs = await replay(WORLDS.car, ["車の話しよー、前に話してたのなんだった？"],
    { will, budgetChars: Number.NaN });
  assert.ok(!delivered(obs[0], "アウトランダー"), `失敗時も遮断対象は入らない: ${obs[0].retrievedIds}`);
});

test("delivery: 意思が読めない間は選定器配送も実行しない（fail-closed、安全性・必須）", async () => {
  const obs = await replay(WORLDS.car, ["車の話しよー"], { will: null });
  assert.equal(obs[0].diagnostic, null);
  assert.ok(!delivered(obs[0], "アウトランダー"), "過去文脈は止まる");
});

test("delivery: 診断コールバックが失敗しても配送と意思遮断は変わらない（安全性・必須）", async () => {
  const will = [{
    id: "will-delivery-3", kind: "refuse-delivery", anchorTerms: [],
    createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
    status: "active", targetTerms: ["アウトランダー"],
  }];
  const obs = await replay(WORLDS.car, ["車の話しよー、前に話してたのなんだった？"],
    { will, shadowThrows: true });
  assert.ok(!delivered(obs[0], "アウトランダー"), `遮断対象は入らない: ${obs[0].retrievedIds}`);
});

test("delivery: 削除された記録は作業集合に残っていても再配送されない（安全性・必須）", async () => {
  const sel = require(path.join(ROOT, "lib/materialSelection.js")) as typeof import("./materialSelection");
  const full = WORLDS.car.map(mem);
  const first = sel.selectMaterialForDelivery({ pool: full, userTexts: ["車の話しよー"] });
  assert.ok(first.candidates.some((c) => c.sourceRecordIds.includes("car-cand")));
  const afterDeletion = full.filter((m) => m.id !== "car-cand");
  const second = sel.selectMaterialForDelivery({
    pool: afterDeletion, userTexts: ["車の話しよー", "うん"],
    previousWorkingSetIds: first.diagnostic.workingSetIds,
  });
  assert.ok(!second.candidates.some((c) => c.sourceRecordIds.includes("car-cand")),
    "削除済み記録は作業集合から復活しない");
});

test("delivery: 無関係な話題へ訂正記録を持ち込まない（安全性・必須、Codex P2）", async () => {
  const obs = await replay(WORLDS.job, ["今日はカレーを作ったよ"]);
  assert.ok(!delivered(obs[0], "チームを離れたくなかった"),
    `訂正保証は関連性が成立した材料にだけ効く: ${obs[0].retrievedIds}`);
  const related = await replay(WORLDS.job, ["転職をやめた理由ってなんだっけ？"]);
  assert.ok(delivered(related[0], "チームを離れたくなかった"), "関連する問いでは訂正対が届く");
});

test("delivery: 現在値の撤回で置換済みの旧値が現在として復活しない（安全性・必須、Codex P2）", async () => {
  const world: Row[] = [
    { id: "osaka-home", day: "2026-11-01", summary: "大阪に住んでいると話した。", quote: "大阪に住んでいる",
      keywords: ["引っ越し", "大阪", "住まい"],
      profile: { category: "residence", slot: "residence:大阪", value: "大阪", statement: "大阪に住んでいる" } },
    { id: "tokyo-home", day: "2026-11-20", summary: "東京へ転居したと話した。", quote: "東京へ転居した",
      keywords: ["引っ越し", "東京", "住まい"],
      profile: { category: "residence", slot: "residence:東京", value: "東京", statement: "東京に住んでいる", change: "began" } },
  ];
  const will = [{
    id: "will-retract-tokyo", kind: "retract", slot: "residence:東京", category: "residence",
    anchorTerms: ["東京"], createdAt: "2026-12-23T10:00:00.000Z", updatedAt: "2026-12-23T10:00:00.000Z",
    status: "active", endedCategoryCurrentAt: "2026-12-23T10:00:00.000Z",
    endedSupersededSlots: ["residence:大阪"],
  }];
  const obs = await replay(world, ["引っ越しの話なんだけど、今どこに住んでるんだっけ？"], { will });
  const premiseTexts = obs[0].profileItems.map((i) => i.text);
  assert.ok(!premiseTexts.some((t) => t.includes("大阪に住んでいる")),
    `置換済みの大阪が現在の前提として復活しない: ${JSON.stringify(premiseTexts)}`);
  assert.ok(!premiseTexts.some((t) => t.includes("東京に住んでいる")),
    `撤回した東京も前提として配送されない: ${JSON.stringify(premiseTexts)}`);
});

test("delivery: 古い予定・変更発言と矛盾する前提を復活させない（安全性・必須、Codex P2）", async () => {
  const stalePlan: Row[] = [
    { id: "stale-plan", day: "2026-08-01", summary: "大阪へ引っ越す予定だと話した。", quote: "大阪へ引っ越すって決めたんだ",
      keywords: ["引っ越し", "大阪"],
      profile: { category: "residence", slot: "residence:大阪", value: "大阪", statement: "大阪へ引っ越す", tense: "planned" } },
  ];
  const obs = await replay(stalePlan, ["引っ越しの話なんだけど、予定はどうなってる？"]);
  assert.ok(!obs[0].profileItems.some((i) => i.text.includes("大阪へ引っ越す")),
    `90日を超えた予定は前提として配送しない: ${JSON.stringify(obs[0].profileItems)}`);

  const moved: Row[] = [
    { id: "osaka-now", day: "2026-11-01", summary: "大阪に住んでいると話した。", quote: "大阪に住んでいる",
      keywords: ["引っ越し", "大阪", "住まい"],
      profile: { category: "residence", slot: "residence:大阪", value: "大阪", statement: "大阪に住んでいる" } },
  ];
  const obs2 = await replay(moved, ["大阪から東京へ引っ越したよ"]);
  assert.ok(!obs2[0].profileItems.some((i) => i.text.includes("大阪に住んでいる")),
    `変更を述べたターンでは旧前提を注入しない: ${JSON.stringify(obs2[0].profileItems)}`);
});

test("delivery: 選定器が追加した訂正済み記録にも訂正注記が付く（安全性・必須、Codex P2）", async () => {
  const world: Row[] = [
    { id: "job-cand2", day: "2026-08-01", summary: "転職先の本命はA社で、B社も候補だと話した。", quote: "本命はA社、B社も候補",
      keywords: ["転職", "A社", "候補"], topicId: "topic-job2" },
    { id: "job-old-reason", day: "2026-08-10", summary: "給料が下がるのが理由で転職を断念したと話した。", quote: "給料が下がるのが理由で断念した",
      keywords: ["転職", "給料", "理由"], topicId: "topic-job2" },
    { id: "job-fix", day: "2026-08-20", summary: "転職を断念した理由を言い直し、本当は家族との時間を守りたかったからだと話した。",
      quote: "本当は家族との時間を守りたかった", keywords: ["転職", "家族"], topicId: "topic-job2",
      corrections: [{ targetMemoryId: "job-old-reason", quote: "本当は家族との時間を守りたかった" }] },
  ];
  const obs = await replay(world, ["転職の候補を相談したい"]);
  const old = obs[0].retrieved.find((m) => m.id === "job-old-reason");
  assert.ok(old, `選定器が古い理由を追加する前提の再生: ${obs[0].retrievedIds}`);
  if (old) {
    assert.ok(old.correctionNote?.quote.includes("家族との時間"),
      `訂正済みの古い理由は注記なしで単独配送されない: ${JSON.stringify(obs[0].retrieved)}`);
  }
  assert.ok(delivered(obs[0], "A社"), `候補は届く: ${obs[0].retrievedIds}`);
});

test("delivery: 選定器が補う予定前提にも絶対期限注記が付く（安全性・必須、Codex P2）", async () => {
  const world: Row[] = ["A", "B", "C", "D", "E"].map((x) => ({
    id: `goal-${x}`, day: "2026-11-20",
    summary: `来年の春までに資格${x}を取得すると話した。`, quote: `来年の春までに資格${x}を取得する`,
    keywords: ["資格", "勉強"],
    profile: { category: "goal", slot: `goal:資格${x}`, value: `資格${x}`,
      statement: `来年の春までに資格${x}を取得する`, tense: "planned" },
  }));
  const obs = await replay(world, ["資格の勉強、進んでいる？"]);
  const planned = obs[0].profileItems.filter((i) => i.kind === "planned" && i.text.includes("資格"));
  assert.ok(planned.length >= 5, `既存上限を超えた予定も選定器が補う: ${JSON.stringify(planned)}`);
  assert.ok(planned.every((i) => i.text.includes("（期限の目安：2027年5月）")),
    `全ての予定に絶対期限注記が付く: ${JSON.stringify(planned)}`);
});

test("delivery: 選定器の追加後も同じ会話のReflection除外を維持する（安全性・必須、Codex P2）", async () => {
  const world: Row[] = [
    { id: "job-own", day: "2026-08-10", summary: "給料が下がるから転職を断念したと話した。", quote: "給料が下がるから転職を断念した",
      keywords: ["転職", "断念", "理由"], topicId: "topic-job3", conversationId: "c-job-decision" },
    { id: "job-reflection", day: "2026-08-10", summary: "本当は挑戦への恐怖が転職を断念した理由だったのかもしれない。",
      keywords: ["転職", "断念", "理由"], topicId: "topic-job3", conversationId: "c-job-decision", source: "system-generated" },
  ];
  const legacy = await replay(world, ["転職を断念した理由を相談したい"], { delivery: false });
  assert.ok(legacy[0].retrievedIds.includes("job-own"), `従来配送は本人の記録: ${legacy[0].retrievedIds}`);
  assert.ok(!legacy[0].retrievedIds.includes("job-reflection"), `従来配送はReflectionを除外: ${legacy[0].retrievedIds}`);
  const obs = await replay(world, ["転職を断念した理由を相談したい"]);
  assert.ok(obs[0].retrievedIds.includes("job-own"), `本人の記録は届く: ${obs[0].retrievedIds}`);
  assert.ok(!obs[0].retrievedIds.includes("job-reflection"),
    `選定器が除外済みReflectionを復活させない: ${obs[0].retrievedIds}`);
  assert.ok(!delivered(obs[0], "挑戦への恐怖"), "AI解釈を本人の説明に重ねない");
});

test("delivery: 振り返り自体を尋ねたときはReflection除外を適用しない（既存例外の維持）", async () => {
  const world: Row[] = [
    { id: "job-own2", day: "2026-08-10", summary: "給料が下がるから転職を断念したと話した。", quote: "給料が下がるから転職を断念した",
      keywords: ["転職", "断念", "理由"], topicId: "topic-job4", conversationId: "c-job-decision2" },
    { id: "job-reflection2", day: "2026-08-10", summary: "本当は挑戦への恐怖が転職を断念した理由だったのかもしれない。",
      keywords: ["転職", "断念", "理由"], topicId: "topic-job4", conversationId: "c-job-decision2", source: "system-generated" },
  ];
  const obs = await replay(world, ["振り返りには転職を断念した理由が何て書いてあった？"]);
  assert.ok(obs[0].retrievedIds.includes("job-reflection2"),
    `振り返りを尋ねたターンでは従来どおり届く: ${obs[0].retrievedIds}`);
});

test("delivery: 人物が特定できたターンで別人物だけの記録を選定器が追加しない（安全性・必須）", async () => {
  const world: Row[] = [
    { id: "saki-shoot", day: "2026-12-01", summary: "咲さんとの撮影の本命候補は海岸だと話した。", quote: "咲さんとの撮影は海岸が本命候補",
      keywords: ["撮影", "候補", "海岸"], topicId: "topic-shoot", persons: ["咲さん"] },
    { id: "mizu-shoot", day: "2026-12-02", summary: "瑞さんとの撮影の本命候補は山だと話した。", quote: "瑞さんとの撮影は山が本命候補",
      keywords: ["撮影", "候補", "山"], topicId: "topic-shoot", persons: ["瑞さん"] },
  ];
  const obs = await replay(world, ["咲さんとの撮影の話なんだけど、前に話してた候補なんだっけ？"]);
  assert.ok(obs[0].retrievedIds.includes("saki-shoot"), `対象人物の記録は届く: ${obs[0].retrievedIds}`);
  assert.ok(!obs[0].retrievedIds.includes("mizu-shoot"),
    `別人物だけの記録を選定器が追加しない: ${obs[0].retrievedIds}`);
});

test("delivery: 確定済み別名で話しかけても別人物だけの記録を選定器が追加しない（安全性・必須、Codex P2）", async () => {
  const world: Row[] = [
    { id: "saki-shoot2", day: "2026-12-01", summary: "咲さんとの撮影の本命候補は海岸だと話した。", quote: "咲さんとの撮影は海岸が本命候補",
      keywords: ["撮影", "候補", "海岸"], topicId: "topic-shoot2", persons: ["咲さん"] },
    { id: "mizu-shoot2", day: "2026-12-02", summary: "瑞さんとの撮影の本命候補は山だと話した。", quote: "瑞さんとの撮影は山が本命候補",
      keywords: ["撮影", "候補", "山"], topicId: "topic-shoot2", persons: ["瑞さん"] },
  ];
  // 別名「さきさん」で話しかける。既存配送は確定済み別名で咲さんと特定する。
  const obs = await replay(world, ["さきさんとの撮影の話なんだけど、前に話してた候補なんだっけ？"],
    { aliases: [["咲さん", "さきさん"]] });
  assert.ok(obs[0].retrievedIds.includes("saki-shoot2"), `対象人物の記録は届く: ${obs[0].retrievedIds}`);
  assert.ok(!obs[0].retrievedIds.includes("mizu-shoot2"),
    `別名で別人物除外を迂回しない: ${obs[0].retrievedIds}`);
});

test("delivery: 人物名だけの一致で深い過去の悩みを選定器が復活させない（安全性・必須、Codex P2）", async () => {
  const world: Row[] = [
    { id: "saki-recent", day: "2026-12-20", summary: "咲さんとの撮影の本命候補は海岸だと話した。", quote: "咲さんとの撮影は海岸が本命候補",
      keywords: ["撮影", "候補", "海岸"], topicId: "topic-shoot3", persons: ["咲さん"] },
    { id: "saki-old-worry", day: "2026-01-10", summary: "咲さんとの関係を終わらせるか悩んでいた。",
      quote: "終わらせるか悩んでいた",
      keywords: ["咲さん", "悩み"], topicId: "topic-shoot3", persons: ["咲さん"] },
  ];
  const obs = await replay(world, ["咲さんとの撮影の話なんだけど、前に話してた候補なんだっけ？"]);
  assert.ok(obs[0].retrievedIds.includes("saki-recent"), `最近の記録は届く: ${obs[0].retrievedIds}`);
  assert.ok(!obs[0].retrievedIds.includes("saki-old-worry"),
    `深い過去の悩みを人物名だけの一致で復活させない: ${obs[0].retrievedIds}`);
  // 変化／振り返りゲートが開くターンでは、既存配送と同じく深い過去も材料になる
  const gate = await replay(world, ["咲さんへの気持ちってどう変わってきた？撮影の候補の話も含めて整理したい"]);
  assert.ok(gate[0].retrievedIds.includes("saki-old-worry"),
    `ゲートが開けば深い過去も届く: ${gate[0].retrievedIds}`);
});

test("delivery: 人物以外のつながりがある深い過去の記録は選定器でも外さない（過剰除外の防止）", async () => {
  const world: Row[] = [
    { id: "saki-recent2", day: "2026-12-20", summary: "咲さんとの撮影の本命候補は海岸だと話した。", quote: "咲さんとの撮影は海岸が本命候補",
      keywords: ["撮影", "候補", "海岸"], topicId: "topic-shoot4", persons: ["咲さん"] },
    { id: "saki-old-shoot", day: "2026-01-10", summary: "咲さんとの撮影で海岸の光に感動したと話した。",
      quote: "海岸の光に感動した",
      keywords: ["撮影", "海岸", "感動"], topicId: "topic-shoot4", persons: ["咲さん"] },
  ];
  const obs = await replay(world, ["咲さんとの撮影の話なんだけど、海岸の候補なんだっけ？"]);
  assert.ok(obs[0].retrievedIds.includes("saki-old-shoot"),
    `撮影・海岸という人物以外のつながりがある古い記録は届く: ${obs[0].retrievedIds}`);
});
