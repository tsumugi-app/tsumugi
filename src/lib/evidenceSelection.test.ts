/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * 根拠保存 第1段階（選択レコード、オーナー承認 2026-12-09）の単体テスト。
 *
 * 守りたい不変条件：
 * - 選択レコードは検証済み index からのみ作られ、フィンガープリントは照合手段にすぎない。
 * - 保存データの読み込みは fail-soft（壊れた項目だけ捨て、Memory 本体の読み込みは必ず成功する）。
 * - UPDATE の和集合は「現在の保存済みレコード＋今回の検証済み選択」だけで作り、
 *   取り除かれたレコードを復活させない。
 * - 新キーを持たない旧形式 Markdown は従来どおり読め、新キーを足したりしない。
 */
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import Module from "node:module";

const ROOT = path.join(__dirname, "..");
const mod = Module as unknown as { _resolveFilename: (request: string, ...rest: unknown[]) => string };
const origResolve = mod._resolveFilename;
mod._resolveFilename = function (request, ...rest) {
  return origResolve.call(this, request.startsWith("@/") ? path.join(ROOT, request.slice(2)) : request, ...rest);
};
const es = require(path.join(ROOT, "lib/evidenceSelection.js")) as typeof import("./evidenceSelection");
const markdown = require(path.join(ROOT, "lib/markdown.js")) as typeof import("./markdown");
type MemoryObject = import("./types").MemoryObject;

const T0 = "2026-09-25T10:00:00.000Z";
const FP_A = "0123456789abcdef";
const FP_B = "fedcba9876543210";
// 位置情報のフィンガープリントは「quote 文字列自身」の SHA-256 先頭16桁（実値）。
// parse の保持条件がフィンガープリントまで照合するため、フィクスチャも実値を使う。
const FP_MEMO = "69bc7b32d28b4f39"; // "発言その1"
const FP_Q1 = "fdb481ea956fdb65"; // "あいうえお"
const FP_Q2 = "473632cc64159f5f"; // "かきくけこさし"
const FP_Q3 = "497ea220f0324dd2"; // "さしすせそ"

test("fingerprint: SHA-256の先頭16桁（既知ベクトル）", async () => {
  // SHA-256("abc") = ba7816bf8f01cfea414140de5dae2223...
  assert.equal(await es.sha256Fingerprint("abc"), "ba7816bf8f01cfea");
  const map = await es.fingerprintMapFor(["abc", "abc", ""]);
  assert.equal(map.size, 2);
  assert.equal(map.get(""), "e3b0c44298fc1c14");
});

test("fingerprint: 同期版は crypto.subtle 版と全入力で一致する（parse 時照合の前提）", async () => {
  const samples = [
    "", "abc", "あいうえお", "かきくけこさし", "発言その1",
    "絵文字😀とサロゲートペアを含む文章です",
    "長文" + "あ".repeat(300), // 複数ブロック（64バイト超・200字超）
    "x".repeat(55), "y".repeat(56), "z".repeat(64), "w".repeat(65), // パディング境界
    "改行\nと\tタブ、記号 !@#$%^&*() を含む文章",
  ];
  for (const s of samples) {
    assert.equal(es.sha256FingerprintSync(s), await es.sha256Fingerprint(s), `不一致: ${JSON.stringify(s.slice(0, 20))}`);
  }
});

test("validateServerEvidenceIndexes: 正常系は重複を畳み、異常が1つでもあれば全体を信用しない", () => {
  assert.deepEqual(es.validateServerEvidenceIndexes([0, 2, 2, 1], 3), [0, 2, 1]);
  assert.equal(es.validateServerEvidenceIndexes([0, 3], 3), undefined, "範囲外");
  assert.equal(es.validateServerEvidenceIndexes([0, 0.5], 3), undefined, "非整数");
  assert.equal(es.validateServerEvidenceIndexes([0, "1"], 3), undefined, "文字列");
  assert.equal(es.validateServerEvidenceIndexes([], 3), undefined, "空配列");
  assert.equal(es.validateServerEvidenceIndexes(undefined, 3), undefined, "欠落（旧応答）");
  assert.equal(es.validateServerEvidenceIndexes(null, 3), undefined);
});

test("buildEvidenceSelectionRecords: フィンガープリントが得られない発言は記録せず、文字数はコードポイントで数える", async () => {
  const turns = [
    { content: "あ😀い", timestamp: T0 },
    { content: "2番目の発言", timestamp: "not-a-date" },
    { content: "3番目の発言", timestamp: T0 },
  ];
  const fps = await es.fingerprintMapFor([turns[0].content, turns[1].content]);
  const records = es.buildEvidenceSelectionRecords(turns, [0, 1, 2], fps);
  assert.equal(records.length, 2, "フィンガープリントの無い index=2 は記録しない");
  assert.equal(records[0].sourceChars, 3, "サロゲートペアは1文字として数える");
  assert.equal(records[0].timestamp, T0);
  assert.equal(records[1].timestamp, undefined, "不正な timestamp は付けない");
});

test("sanitizeStoredEvidenceSelection: 壊れた項目だけを捨て、重複を畳む（例外を投げない）", () => {
  const raw = [
    { index: 0, sourceChars: 10, fingerprint: FP_A, timestamp: T0 },
    { index: 0, sourceChars: 10, fingerprint: FP_A, timestamp: T0 }, // 重複
    { index: -1, sourceChars: 10, fingerprint: FP_A },
    { index: 1, sourceChars: 0, fingerprint: FP_A },
    { index: 2, sourceChars: 5, fingerprint: "NOT-HEX" },
    { index: 3, sourceChars: 5, fingerprint: FP_B, timestamp: "garbage" }, // timestampだけ落として残す
    "junk",
    null,
  ];
  const out = es.sanitizeStoredEvidenceSelection(raw);
  assert.deepEqual(out.map((r) => r.index), [0, 3]);
  assert.equal(out[1].timestamp, undefined);
  assert.deepEqual(es.sanitizeStoredEvidenceSelection("not-an-array"), []);
  assert.deepEqual(es.sanitizeStoredEvidenceSelection(undefined), []);
});

test("sanitizeStoredEvidencePositions: 不正な区間は捨てる", () => {
  const raw = [
    { index: 0, start: 0, end: 10, fingerprint: FP_A },
    { index: 1, start: 5, end: 4, fingerprint: FP_A }, // end < start
    { index: 2, start: -1, end: 4, fingerprint: FP_A },
    { index: 3, start: 0, end: 4, fingerprint: "zz" },
  ];
  assert.deepEqual(es.sanitizeStoredEvidencePositions(raw).map((p) => p.index), [0]);
  assert.deepEqual(es.sanitizeStoredEvidencePositions(42), []);
});

test("mergeEvidenceSelection: 和集合は現在の保存分＋新規分だけで作り、取り除かれたレコードを復活させない", () => {
  const a = { index: 0, sourceChars: 10, fingerprint: FP_A, timestamp: T0 };
  const b = { index: 1, sourceChars: 12, fingerprint: FP_B, timestamp: T0 };
  assert.deepEqual(es.mergeEvidenceSelection([a], [b]).map((r) => r.index), [0, 1]);
  assert.deepEqual(es.mergeEvidenceSelection([a, b], [b]).map((r) => r.index), [0, 1], "再選択は畳まれる");
  // 訂正・編集・削除で b が取り除かれた後の状態 [a] と、新規選択 [a] の和集合に b は戻らない。
  assert.deepEqual(es.mergeEvidenceSelection([a], [a]).map((r) => r.index), [0]);
  assert.deepEqual(es.mergeEvidenceSelection(undefined, []), []);
  // 同じ index でも出典が変わっていれば（外部編集等）別レコードとして扱う（推測で同一視しない）。
  const bEdited = { index: 1, sourceChars: 9, fingerprint: FP_A, timestamp: T0 };
  assert.equal(es.mergeEvidenceSelection([b], [bEdited]).length, 2);
});

// ---- Markdown の往復・互換性 ----

function mem(extra: Partial<MemoryObject>): MemoryObject {
  const at = "2026-09-25T10:00:00.000Z";
  return {
    id: "01SELSELSELSELSELSELSELSE", date: at, types: ["conversation"], conversationId: "CONV-SEL",
    content: "本文です。", summary: "要約です", keywords: ["選択"],
    themeIds: [], personIds: [], emotionIds: [], goalIds: [], ideaIds: [], eventIds: [], links: [],
    createdAt: at, updatedAt: at,
    metadata: { id: "meta-sel", schemaVersion: "0.1", source: "ai-capture", createdAt: at, updatedAt: at },
    ...extra,
  } as MemoryObject;
}

test("markdown: 新キーを持つMemoryは往復で保たれ、再シリアライズが安定する", () => {
  const m = mem({
    evidenceQuotes: ["発言その1"],
    evidenceSelection: [{ index: 0, sourceChars: 5, fingerprint: FP_A, timestamp: T0 }],
    evidencePositions: [{ index: 0, start: 0, end: 5, fingerprint: FP_MEMO }],
  });
  const text = markdown.memoryObjectToMarkdown(m);
  assert.ok(text.includes("evidenceSelection:"));
  assert.ok(text.includes("evidencePositions:"));
  const back = markdown.parseMemoryObjectMarkdown(text);
  assert.deepEqual(back?.evidenceSelection, m.evidenceSelection);
  assert.deepEqual(back?.evidencePositions, m.evidencePositions);
  // 往復の安定性は2回目の書き出し以降で見る（parse時の sourceType 推論など、既存の補完が
  // 初回往復で入るため。新キー自体は初回往復で完全に保たれることを上で確認済み）。
  const text2 = back && markdown.memoryObjectToMarkdown(back);
  const back2 = text2 && markdown.parseMemoryObjectMarkdown(text2);
  assert.equal(back2 && markdown.memoryObjectToMarkdown(back2), text2, "書く→読む→書くで同一（2回目以降）");
});

test("markdown: 新キーの無い旧形式は従来どおり読め、新キーは付かない", () => {
  const m = mem({ evidenceQuotes: ["発言その1"] });
  const text = markdown.memoryObjectToMarkdown(m);
  assert.ok(!text.includes("evidenceSelection:"));
  const back = markdown.parseMemoryObjectMarkdown(text);
  assert.equal(back?.evidenceSelection, undefined);
  assert.equal(back?.evidencePositions, undefined);
  assert.deepEqual(back?.evidenceQuotes, ["発言その1"]);
});

test("markdown: 新キーの値が壊れていてもMemory本体は読み込め、壊れた項目だけが落ちる", () => {
  const m = mem({
    evidenceQuotes: ["発言その1"],
    evidenceSelection: [{ index: 0, sourceChars: 5, fingerprint: FP_A, timestamp: T0 }],
    evidencePositions: [{ index: 0, start: 0, end: 5, fingerprint: FP_MEMO }],
  });
  const text = markdown.memoryObjectToMarkdown(m);
  // JSON自体が壊れている場合：本体は読め、新キーは付かない。
  const brokenJson = text.replace(/evidenceSelection: .*/, "evidenceSelection: {not json");
  const backBroken = markdown.parseMemoryObjectMarkdown(brokenJson);
  assert.ok(backBroken, "本体の読み込みは成功する");
  assert.equal(backBroken?.evidenceSelection, undefined);
  assert.equal(backBroken?.content, m.content);
  // 配列の一部が壊れている場合：正しい項目だけ残る（値は serializer と同じく引用符付きJSON文字列で置く）。
  const partialValue = JSON.stringify(JSON.stringify([{ index: 0, sourceChars: 5, fingerprint: FP_A, timestamp: T0 }, { index: -3 }]));
  const partial = text.replace(/evidenceSelection: .*/, `evidenceSelection: ${partialValue}`);
  const backPartial = markdown.parseMemoryObjectMarkdown(partial);
  assert.deepEqual(backPartial?.evidenceSelection, [{ index: 0, sourceChars: 5, fingerprint: FP_A, timestamp: T0 }]);
});

test("markdown: 未知のfrontmatterキーは従来どおり無視される（既存の規約を変えない）", () => {
  const m = mem({ evidenceQuotes: ["発言その1"] });
  const text = markdown.memoryObjectToMarkdown(m).replace("evidence:", "someUnknownKey: whatever\nevidence:");
  const back = markdown.parseMemoryObjectMarkdown(text);
  assert.ok(back);
  assert.deepEqual(back?.evidenceQuotes, ["発言その1"]);
});

// ---- Codexレビュー修正（PR #92）：位置情報は quote と完全に対応する場合だけ保持する ----

const Q1 = "あいうえお"; // 5文字
const Q2 = "かきくけこさし"; // 7文字
const Q3 = "さしすせそ"; // 5文字（Q1と同長・別文章）
const POSITIONS_OK = [
  { index: 0, start: 0, end: 5, fingerprint: FP_Q1 },
  { index: 1, start: 0, end: 7, fingerprint: FP_Q2 },
];
const POSITIONS_SAME_LENGTH = [
  { index: 0, start: 0, end: 5, fingerprint: FP_Q1 },
  { index: 1, start: 0, end: 5, fingerprint: FP_Q3 },
];

test("evidencePositionsCorrespondToQuotes: 件数・区間の長さ・フィンガープリントが quote と完全に対応する場合だけ true", () => {
  assert.equal(es.evidencePositionsCorrespondToQuotes([Q1, Q2], POSITIONS_OK), true);
  assert.equal(es.evidencePositionsCorrespondToQuotes([Q1, Q2], [POSITIONS_OK[0]]), false, "件数不足（sanitizeで要素が落ちてずれた場合を含む）");
  assert.equal(es.evidencePositionsCorrespondToQuotes([Q2, Q1], POSITIONS_OK), false, "quoteの並べ替え");
  assert.equal(es.evidencePositionsCorrespondToQuotes([Q1, "かきくけこ"], POSITIONS_OK), false, "quoteの差し替え（長さが変わる）");
  assert.equal(es.evidencePositionsCorrespondToQuotes([], []), false, "空は保持しない");
  // 同じ長さの差し替え・並べ替えは、長さ照合だけでは検出できない。フィンガープリントで検出する。
  assert.equal(es.evidencePositionsCorrespondToQuotes([Q1, Q3], POSITIONS_SAME_LENGTH), true, "同長ペアの正常系");
  assert.equal(es.evidencePositionsCorrespondToQuotes(["たちつてと", Q3], POSITIONS_SAME_LENGTH), false, "同長の別文章への差し替え");
  assert.equal(es.evidencePositionsCorrespondToQuotes([Q3, Q1], POSITIONS_SAME_LENGTH), false, "同長 quote の並べ替え");
  // フィンガープリント自体が書き換えられている（形式は正しい hex）場合も検出する。
  const corrupted = [{ ...POSITIONS_OK[0], fingerprint: "0000000000000000" }, POSITIONS_OK[1]];
  assert.equal(es.evidencePositionsCorrespondToQuotes([Q1, Q2], corrupted), false, "フィンガープリントの部分破損");
});

test("markdown: Vault編集で quote が差し替わった場合、位置情報は落とし quote は残す", () => {
  const m = mem({ evidenceQuotes: [Q1, Q2], evidencePositions: POSITIONS_OK });
  const text = markdown.memoryObjectToMarkdown(m);
  // 保存先で evidence の quote だけが手直しされ、位置情報は古いまま、という外部編集を再現する。
  const editedQuotes = JSON.stringify(JSON.stringify(["あいうえおか", Q2]));
  const edited = text.replace(/evidence: .*/, `evidence: ${editedQuotes}`);
  const back = markdown.parseMemoryObjectMarkdown(edited);
  assert.ok(back);
  assert.deepEqual(back?.evidenceQuotes, ["あいうえおか", Q2], "quote 自体は編集どおり残る");
  assert.equal(back?.evidencePositions, undefined, "対応のずれた位置情報は保持しない");
});

test("markdown: 位置情報の一部が壊れて要素がずれた場合、位置情報は全体を落とす", () => {
  const m = mem({ evidenceQuotes: [Q1, Q2], evidencePositions: POSITIONS_OK });
  const text = markdown.memoryObjectToMarkdown(m);
  // 先頭の位置情報が壊れると sanitize でその要素だけ落ち、残り（Q2の位置情報）が
  // Q1の位置にずれる。件数が quote と一致しなくなるため、全体を落とす。
  const brokenPositions = JSON.stringify(JSON.stringify([{ index: -1 }, POSITIONS_OK[1]]));
  const edited = text.replace(/evidencePositions: .*/, `evidencePositions: ${brokenPositions}`);
  const back = markdown.parseMemoryObjectMarkdown(edited);
  assert.ok(back);
  assert.deepEqual(back?.evidenceQuotes, [Q1, Q2]);
  assert.equal(back?.evidencePositions, undefined, "要素がずれた位置情報は保持しない");
});

// ---- 最終確認（2026-12-10）：同長差し替え・同長並べ替え・フィンガープリント破損 ----
// 件数と区間の長さだけの照合では検出できないケースを、フィンガープリント照合で落とす。

test("markdown: Vault編集で quote が同じ長さの別文章に差し替わった場合、位置情報は落とし quote は残す", () => {
  const m = mem({ evidenceQuotes: [Q1, Q3], evidencePositions: POSITIONS_SAME_LENGTH });
  const text = markdown.memoryObjectToMarkdown(m);
  const editedQuotes = JSON.stringify(JSON.stringify(["たちつてと", Q3])); // Q1と同長（5文字）の別文章
  const edited = text.replace(/evidence: .*/, `evidence: ${editedQuotes}`);
  const back = markdown.parseMemoryObjectMarkdown(edited);
  assert.ok(back);
  assert.deepEqual(back?.evidenceQuotes, ["たちつてと", Q3], "quote 自体は編集どおり残る");
  assert.equal(back?.evidencePositions, undefined, "同長差し替えでも古い対応付けは保持しない");
});

test("markdown: Vault編集で同じ長さの quote が並べ替えられた場合、位置情報は落とす", () => {
  const m = mem({ evidenceQuotes: [Q1, Q3], evidencePositions: POSITIONS_SAME_LENGTH });
  const text = markdown.memoryObjectToMarkdown(m);
  const editedQuotes = JSON.stringify(JSON.stringify([Q3, Q1])); // 位置情報は元の順序のまま
  const edited = text.replace(/evidence: .*/, `evidence: ${editedQuotes}`);
  const back = markdown.parseMemoryObjectMarkdown(edited);
  assert.ok(back);
  assert.deepEqual(back?.evidenceQuotes, [Q3, Q1]);
  assert.equal(back?.evidencePositions, undefined, "同長並べ替えでも古い対応付けは保持しない");
});

test("markdown: 位置情報のフィンガープリントが部分的に書き換えられた場合、位置情報は全体を落とす", () => {
  const m = mem({ evidenceQuotes: [Q1, Q2], evidencePositions: POSITIONS_OK });
  const text = markdown.memoryObjectToMarkdown(m);
  // 形式は正しい hex のまま、値だけが変わっている（部分破損）。sanitize は通るが照合で落ちる。
  const corruptedPositions = JSON.stringify(JSON.stringify([
    { ...POSITIONS_OK[0], fingerprint: "fdb481ea956fdb66" },
    POSITIONS_OK[1],
  ]));
  const edited = text.replace(/evidencePositions: .*/, `evidencePositions: ${corruptedPositions}`);
  const back = markdown.parseMemoryObjectMarkdown(edited);
  assert.ok(back);
  assert.deepEqual(back?.evidenceQuotes, [Q1, Q2]);
  assert.equal(back?.evidencePositions, undefined, "フィンガープリントの一致しない位置情報は保持しない");
});
