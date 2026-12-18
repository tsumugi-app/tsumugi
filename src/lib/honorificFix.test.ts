/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * 敬称・検索の修正（R-2026-12-05）のテスト。架空データのみ。
 *   T3: 「なんだっけ」系の聞き返しが専用経路（Explicit Memory Search / recall判定）に乗ること。独り言型は乗らないこと。
 *   T2: bigramスコアの希釈の構造修正（絶対量の下限救済＋キーワード裏付けのある2文字救済）。下限そのものは下げていないこと。
 *   T1: 「お／御」接頭辞の正規化は照合キー候補だけに限ること。保存名・同一性は変わらず、近接ペア（父／義父・母／義母・同名別人）が誤統合されないこと。
 */
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import Module from "node:module";

const ROOT = path.join(__dirname, "..");
type MemoryObject = import("./types").MemoryObject;

let pool: MemoryObject[] = [];
const stubs: Record<string, unknown> = {
  "./db": { getAllSources: async () => [], getAllMemoryObjects: async () => pool, getMemoryObject: async (id: string) => pool.find((m) => m.id === id) , readNoteInvalidationSnapshot: async () => ({ overlay: { vaultId: null, epoch: 0, entries: {} }, confirmed: { vaultId: null, epoch: 0, sourceIds: [] }, vaultId: null, epoch: 0 }) },
  "./vaultWorldLock": { withVaultWorldRead: async <T,>(fn: () => Promise<T>) => fn() },
};
const mod = Module as unknown as { _load: (request: string, parent?: { filename?: string }, isMain?: boolean) => unknown; _resolveFilename: (request: string, ...rest: unknown[]) => string };
const origLoad = mod._load;
mod._load = function (request, parent, isMain) {
  if ((parent?.filename?.startsWith(ROOT) ?? false) && request in stubs) return stubs[request];
  return origLoad.call(this, request, parent, isMain);
};
const origResolve = mod._resolveFilename;
mod._resolveFilename = function (request, ...rest) {
  return origResolve.call(this, request.startsWith("@/") ? path.join(ROOT, request.slice(2)) : request, ...rest);
};

const rq = require(path.join(ROOT, "lib/recallQuestion.js")) as typeof import("./recallQuestion");
const ms = require(path.join(ROOT, "lib/memorySearch.js")) as typeof import("./memorySearch");
const retrieval = require(path.join(ROOT, "lib/retrieval.js")) as typeof import("./retrieval");
const personKey = require(path.join(ROOT, "lib/personKey.js")) as typeof import("./personKey");

let seq = 0;
function mem(o: { summary: string; content: string; keywords: string[]; evidenceQuotes?: string[]; people?: { displayName: string; groupingKey?: string; quote: string }[]; date?: string }): MemoryObject {
  seq += 1;
  const id = `M${seq}`;
  const at = o.date ?? "2026-09-10T00:00:00.000Z";
  return {
    id, date: at, statedAt: at, types: ["diary"], conversationId: `C${seq}`, content: o.content, summary: o.summary, keywords: o.keywords,
    themeIds: [], personIds: [], emotionIds: [], goalIds: [], ideaIds: [], eventIds: [], links: [],
    ...(o.evidenceQuotes ? { evidenceQuotes: o.evidenceQuotes } : {}),
    ...(o.people ? { personMentions: o.people.map((p, i) => ({ id: `P${seq}-${i}`, groupingKey: p.groupingKey ?? p.displayName, displayName: p.displayName, assertion: "mention", stated: "explicit", quote: p.quote, statedAt: at, sourceConversationId: "x", recordedAt: at, origin: "ai-extracted", schemaVersion: 1 })) } : {}),
    createdAt: at, updatedAt: at, metadata: { id, schemaVersion: "0.1", source: "user", createdAt: at, updatedAt: at },
  } as unknown as MemoryObject;
}

// ---------------------------------------------------------------------------
// T3: recall判定（「だっけ」の事実の聞き返し）
// ---------------------------------------------------------------------------

test("T3 recall: 事象の発言（千葉のお義父さんの病名ってなんだっけ？）がrecall質問になる", () => {
  assert.equal(rq.isRecallQuestion("千葉のお義父さんの病名ってなんだっけ？"), true);
  const topic = rq.recallTopicOf("千葉のお義父さんの病名ってなんだっけ？");
  assert.ok(topic !== null);
  assert.ok(topic.terms.includes("病名"), `terms=${JSON.stringify(topic.terms)}`);
  assert.ok(topic.terms.includes("義父"), `terms=${JSON.stringify(topic.terms)}`);
});

test("T3 recall: 「病名って何だっけ？」もrecall質問になる", () => {
  assert.equal(rq.isRecallQuestion("病名って何だっけ？"), true);
});

test("T3 recall: 独り言型はrecall質問にならない（従来の意図的な除外を維持）", () => {
  assert.equal(rq.isRecallQuestion("なんだっけ？"), false);
  assert.equal(rq.isRecallQuestion("あれなんだっけ？"), false);
  // 単位だけの聞き返し（カタカナのみの話題語）は、記録対象の名詞とはみなさない
  assert.equal(rq.isRecallQuestion("何メートルだっけ？"), false);
  // 話題語のない「だっけ」だけの文も対象外
  assert.equal(rq.isRecallQuestion("そうだっけ？"), false);
});

test("T3 recall: 第三者の事実を尋ねる文はrecall質問にならない", () => {
  assert.equal(rq.isRecallQuestion("ニュートンは何を発見したっけ？"), false);
});

test("T3 recall: 従来の聞き返し判定は変わらない", () => {
  assert.equal(rq.isRecallQuestion("過去にどんな車がいいって言ったっけ？"), true);
  assert.equal(rq.isRecallQuestion("前に何て言ったっけ？"), true);
  assert.equal(rq.isRecallQuestion("今日はいい天気だね"), false);
  assert.equal(rq.isRecallQuestion("明日の天気だっけ？"), false);
});

// ---------------------------------------------------------------------------
// T3: Explicit Memory Search の intent（事実の聞き返し）
// ---------------------------------------------------------------------------

test("T3 explicit: 事象の発言がintentになり、対象語（人物・病名）が取り出せる", () => {
  const intent = ms.detectExplicitMemorySearch("千葉のお義父さんの病名ってなんだっけ？");
  assert.ok(intent !== null);
  const texts = intent.terms.map((t) => t.text);
  assert.ok(texts.includes("お義父さん"), `terms=${JSON.stringify(texts)}`);
  assert.ok(texts.includes("病名"), `terms=${JSON.stringify(texts)}`);
});

test("T3 explicit: 「病名って何だっけ？」「名前ってなんだっけ？」がintentになる", () => {
  const a = ms.detectExplicitMemorySearch("病名って何だっけ？");
  assert.ok(a !== null && a.terms.some((t) => t.text === "病名"));
  const b = ms.detectExplicitMemorySearch("あの店の名前ってなんだっけ？");
  assert.ok(b !== null && b.terms.some((t) => t.text.includes("名前")));
});

test("T3 explicit: 独り言型・対象語のない文はintentにならない", () => {
  assert.equal(ms.detectExplicitMemorySearch("明日の天気だっけ？"), null);
  assert.equal(ms.detectExplicitMemorySearch("あれなんだっけ？"), null);
  assert.equal(ms.detectExplicitMemorySearch("なんだっけ？"), null);
  assert.equal(ms.detectExplicitMemorySearch("会議なんだっけ？"), null); // 「って」も「何／なに」も無い形は専用経路に乗せない（recall側で受ける）
});

test("T3 explicit: 一般知識の質問は専用検索に乗らない（Codex指摘の回帰）", () => {
  // 「は」＋「何だっけ」の形は、話題を主語にした一般知識の質問でありうるので、専用経路（「見つからなかった」を伝える強い介入）には乗せない
  assert.equal(ms.detectExplicitMemorySearch("日本の首都は何だっけ？"), null);
  assert.equal(ms.detectExplicitMemorySearch("病名は何だっけ？"), null);
  // recall側でも、主語にした質問は従来どおり対象外。一般知識の質問が個人の記録探しにならない
  assert.equal(rq.isRecallQuestion("日本の首都は何だっけ？"), false);
  // 話題のそばの「何だっけ」（助詞なし）はrecall側で受ける
  assert.equal(rq.isRecallQuestion("あの病名何だっけ？"), true);
});

test("T3 explicit: 事象の記録が保存済みMemoryから見つかる／無い場合は専用経路が「見つからない」を返す", () => {
  const illness = mem({
    summary: "義父の病気について病院で説明を受けた",
    content: "義父が急性腎不全と診断された。義父の病気について病院で説明を受けた",
    keywords: ["義父", "病院", "急性腎不全"],
    evidenceQuotes: ["義父の病名は急性腎不全だと言われた"],
    people: [{ displayName: "義父", quote: "義父が急性腎不全と診断された" }],
  });
  const other = mem({ summary: "千葉へ旅行した", content: "週末に千葉へ旅行して海を見た", keywords: ["千葉", "旅行"] });
  const found = ms.buildExplicitSearchContext([illness, other], "千葉のお義父さんの病名ってなんだっけ？");
  assert.ok(found !== null);
  assert.ok(found.results.some((r) => r.id === illness.id), `results=${JSON.stringify(found.results.map((r) => r.id))}`);
  const unrelated = mem({ summary: "黄金湯へ行った", content: "昨日は黄金湯に行った", keywords: ["黄金湯", "銭湯"] });
  const missing = ms.buildExplicitSearchContext([unrelated], "千葉のお義父さんの病名ってなんだっけ？");
  assert.ok(missing !== null); // intentは立つので、nullではなく「0件」が返る（Chatへ「見つからなかった」が伝わる）
  assert.equal(missing.total, 0);
});

// ---------------------------------------------------------------------------
// T2: bigram希釈の構造修正（絶対量の下限救済）
// ---------------------------------------------------------------------------

test("T2 relief: 長い発言でも、内容bigramの共有が十分ならテキスト成分だけで最低点に届く（上限は最低点まで）", () => {
  const m = mem({
    summary: "義父の病気について病院で説明を受けた",
    content: "義父が急性腎不全と診断された。義父の病気について病院で説明を受けた",
    keywords: ["入院"], // 発言にキーワードは含まれない（テキスト成分だけで測る）
  });
  const long = "今日は朝から会議が三つもあって、そのあと資料を作って、夕方は買い物に行って、夜は映画を見ようと思っているんだけど、そういえば義父の病気について病院で説明を受けたときのことを思い出した";
  const score = retrieval.scoreMemory(m, long);
  // 重なり率だけでは最低点に届かない希釈状態。救済でちょうど最低点（=3）に届き、それを超えない
  assert.ok(score >= 3 && score <= 3.0001, `score=${score}`);
});

test("T2 relief: 共有する内容bigramが少ないと、長い発言では最低点に届かないまま（救済は絶対量で効く）", () => {
  const m = mem({
    summary: "義父の病気について病院で説明を受けた",
    content: "義父が急性腎不全と診断された。義父の病気について病院で説明を受けた",
    keywords: ["入院"],
  });
  const shortShare = "今日は朝から会議が三つもあって、そのあと資料を作って、夕方は買い物に行って、夜は映画を見ようと思っているんだけど、義父の病気のことが少し気になった";
  assert.ok(retrieval.scoreMemory(m, shortShare) < 3);
});

test("T2 relief: ひらがなだけの機能語bigramの重なりでは救済は効かない", () => {
  const m = mem({
    summary: "あしたはゆっくりやすみたい",
    content: "きのうはよくねたけれど、からだのつかれがとれない。あしたはゆっくりやすみたいとおもう。あさはおそくおきて、ひるはごろごろして、よるははやくねたい",
    keywords: ["休息"],
  });
  const q = "あしたはやすみたいけど、やることがたくさんあって、なかなかやすめない。きのうもねたのはおそかったし、からだがつかれているかんじがする。ゆっくりしたいのに、そうもいかないんだよね";
  assert.ok(retrieval.scoreMemory(m, q) < 3, `score=${retrieval.scoreMemory(m, q)}`);
});

// ---------------------------------------------------------------------------
// T2: キーワード裏付けのある2文字救済（一般語の減点で最低点を割り込んだ記録）
// ---------------------------------------------------------------------------

test("T2 rescue: 一般語キーワードの減点で最低点を割っても、珍しい2文字の内容語を共有すれば候補に残る", () => {
  const target = mem({ summary: "父の病名を聞いた", content: "病院で父の病名について説明を受けた", keywords: ["病名", "入院"] });
  const others: MemoryObject[] = [];
  for (let i = 0; i < 6; i++) others.push(mem({ summary: `家族の病気の記録${i}`, content: `家族の病気について話した記録${i}。病院へ行った`, keywords: ["病名", "病院"] }));
  const poolC = [target, ...others]; // キーワード「病名」が7件に付く＝一般語として強く減点される
  const sel = retrieval.selectConversationDirectMatches(poolC, "病名って何だっけ？", ["病名って何だっけ？"], retrieval.computeKeywordFrequency(poolC), 3);
  assert.ok(sel.kept.some((e) => e.memory.id === target.id), `kept=${JSON.stringify(sel.kept.map((e) => e.memory.id))}`);
  assert.ok(!sel.droppedByFloor.some((e) => e.memory.id === target.id));
  // 本文に「病名」の文字列が無い記録は、キーワード一致だけでは救済されず floor 未満のまま
  assert.ok(sel.droppedByFloor.some((e) => e.memory.id === others[0].id));
  const poolTexts = poolC.map((m) => `${m.summary} ${m.content}`.replace(/\s+/g, ""));
  assert.equal(retrieval.hasKeywordBackedShortRun("病名って何だっけ？", target, poolTexts), true);
  assert.equal(retrieval.hasKeywordBackedShortRun("病名って何だっけ？", others[0], poolTexts), false);
});

test("T2 rescue: キーワード一致が無い記録・珍しくない2文字は救済しない", () => {
  const noKeyword = mem({ summary: "父の病名を聞いた", content: "病院で父の病名について説明を受けた", keywords: ["入院"] });
  const poolTexts1 = [`${noKeyword.summary} ${noKeyword.content}`.replace(/\s+/g, "")];
  assert.equal(retrieval.hasKeywordBackedShortRun("病名って何だっけ？", noKeyword, poolTexts1), false);
  // 「病名」を含む記録が集合の多くを占める（珍しくない）場合は救済しない
  const target = mem({ summary: "父の病名を聞いた", content: "病院で父の病名について説明を受けた", keywords: ["病名"] });
  const many = [target];
  for (let i = 0; i < 6; i++) many.push(mem({ summary: `病名の記録${i}`, content: `病名について話した${i}`, keywords: ["病名"] }));
  const poolTexts2 = many.map((m) => `${m.summary} ${m.content}`.replace(/\s+/g, ""));
  assert.equal(retrieval.hasKeywordBackedShortRun("病名って何だっけ？", target, poolTexts2), false);
});

// ---------------------------------------------------------------------------
// T1: 「お／御」接頭辞の照合候補（同一性は変えない・衝突時は完全一致に倒す）
// ---------------------------------------------------------------------------

test("T1 key: personNameKey・stripPolitePrefix の基本形（意味を変える接頭要素は外さない）", () => {
  assert.equal(personKey.personNameKey("お義父さん"), "お義父");
  assert.equal(personKey.personNameKey("義父"), "義父");
  assert.equal(personKey.personNameKey("父さん"), "父さん"); // 残り1文字になる敬称は外さない（従来どおり）
  assert.equal(personKey.stripPolitePrefix("お義父"), "義父");
  assert.equal(personKey.stripPolitePrefix("御主人"), "主人");
  assert.equal(personKey.stripPolitePrefix("義父"), null); // 「義」は丁寧接頭辞ではない
  assert.equal(personKey.stripPolitePrefix("お父"), null); // 残り1文字は候補にしない
  assert.equal(personKey.stripPolitePrefix("さき"), null);
});

test("T1 candidates: 候補は既知のキーにだけ作られ、衝突したら捨てられる", () => {
  assert.deepEqual(personKey.personMatchKeys(["お義父"]).get("お義父"), ["お義父", "義父"]);
  // 外した形が別の既知のキーと一致 → 候補なし（完全一致のみ）
  const collided = personKey.personMatchKeys(["お義父", "義父"]);
  assert.deepEqual(collided.get("お義父"), ["お義父"]);
  assert.deepEqual(collided.get("義父"), ["義父"]);
  // 2つのキーから同じ形が作られる → 両方とも候補なし
  const doubled = personKey.personMatchKeys(["お義父", "御義父"]);
  assert.deepEqual(doubled.get("お義父"), ["お義父"]);
  assert.deepEqual(doubled.get("御義父"), ["御義父"]);
  // 近接ペア（父／義父・母／義母）: どちらからも相手への候補は作られない
  assert.deepEqual(personKey.personMatchKeys(["お父", "義父"]).get("お父"), ["お父"]);
  assert.deepEqual(personKey.personMatchKeys(["お母", "義母"]).get("お母"), ["お母"]);
});

test("T1 retrieval: 発言の「義父」が保存名「お義父さん」の人物に一致し、元のキーが返る", () => {
  assert.deepEqual(retrieval.personKeysInText("義父の病気について聞いた", ["お義父"]), ["お義父"]);
  assert.deepEqual(retrieval.personKeysInText("お義父さんの病気について聞いた", ["お義父"]), ["お義父"]);
  // 人物として解決しても、返るのは保存名のキー（表示・帰属は保存名のまま）
  const illness = mem({
    summary: "病院で診断の説明を受けた", content: "病院で診断の説明を受けた。経過は安定している", keywords: ["病院"],
    people: [{ displayName: "お義父さん", quote: "診断の説明を受けた" }],
  });
  pool = [illness];
  const sel = retrieval.selectConversationWithPersons(pool, "義父の病気はどうだった？", ["義父の病気はどうだった？"], retrieval.computeKeywordFrequency(pool), retrieval.DEFAULT_LIMIT, Date.parse("2026-09-12T00:00:00.000Z"));
  assert.equal(sel.person?.key, "お義父");
});

test("T1 retrieval: 2人の人物（お義父さん／義父）がいる場合は候補が無効になり、混ざらない", () => {
  // 発言「義父」は義父の人物だけに一致する（お義父の候補は衝突で無効）
  assert.deepEqual(retrieval.personKeysInText("義父の病気について聞いた", ["お義父", "義父"]), ["義父"]);
  // 発言「お義父さん」はお義父の人物だけに一致する
  assert.deepEqual(retrieval.personKeysInText("お義父さんの病気について聞いた", ["お義父", "義父"]), ["お義父"]);
  // 母／義母の近接ペアも同様（「お母」からは1文字の候補を作らない）
  assert.deepEqual(retrieval.personKeysInText("義母の家に行った", ["お母", "義母"]), ["義母"]);
  assert.deepEqual(retrieval.personKeysInText("母の家に行った", ["お母"]), []);
});

test("T1 search: 保存名「義父」×検索語「お義父さん」が敬称違い（personHonorific）で一致する", () => {
  const stored = mem({
    summary: "病院で診断の説明を受けた", content: "病院で診断の説明を受けた。経過は安定している", keywords: ["病院"],
    people: [{ displayName: "義父", quote: "診断の説明を受けた" }],
  });
  const intent = { terms: [{ text: "お義父さん", weak: false }] } as unknown as Parameters<typeof ms.searchMemories>[1];
  const { hits } = ms.searchMemories([stored], intent);
  assert.equal(hits.length, 1);
  // personHonorific=9（緩い一致 personLoose=8 ではない）。idf=1・語彙タイブレーク0の構成
  assert.ok(hits[0].score >= 8.5, `score=${hits[0].score}`);
});

test("T1 search: 2人の人物がいると接頭辞の照合は無効になり、緩い一致に倒れる（取り違えない）", () => {
  const gifu = mem({
    summary: "病院で診断の説明を受けた", content: "病院で診断の説明を受けた。経過は安定している", keywords: ["病院"],
    people: [{ displayName: "義父", quote: "診断の説明を受けた" }],
  });
  const ogifu = mem({
    summary: "病院で診断の説明を受けた", content: "病院で診断の説明を受けた。経過は安定している", keywords: ["病院"],
    people: [{ displayName: "お義父さん", quote: "診断の説明を受けた" }],
  });
  const intent = { terms: [{ text: "お義父さん", weak: false }] } as unknown as Parameters<typeof ms.searchMemories>[1];
  const { hits } = ms.searchMemories([gifu, ogifu], intent);
  const gifuHit = hits.find((h) => h.memory.id === gifu.id);
  const ogifuHit = hits.find((h) => h.memory.id === ogifu.id);
  assert.ok(ogifuHit !== undefined && ogifuHit.score >= 9.5, `ogifu score=${ogifuHit?.score}`); // 本人（完全一致 personExact=10）
  assert.ok(gifuHit !== undefined && gifuHit.score < 8.5, `gifu score=${gifuHit?.score}`); // 別人は敬称違いにせず、緩い一致（8）止まり
});
