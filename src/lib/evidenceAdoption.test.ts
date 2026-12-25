/**
 * 根拠保存 再設計（全 quote 文字列保持＋用途別採用制限、2026-12-11）の決定的テスト。
 * - 保持：採用選定は保存配列を変更せず、13件目以降も保存層に残る
 * - 採用：保護形先行、同一発言の保護形の同席、出典確認済み優先、発言単位代表化
 * - スコア：同一発言の複数 quote で件数比例に有利にならない
 * - 判定系全件走査：意思検査・訂正検出は採用枠外（13件目以降）も見る
 * - 位置情報上限超過：位置情報だけが落ち、quote は失われない
 * - revert 形状：旧 parse は13件以上を読める（危険なのは旧 UPDATE マージの切り捨てのみ）
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  adoptEvidenceQuotes,
  adoptedEvidenceQuoteTexts,
  evidenceScoreText,
  representativeEvidenceQuotes,
  EVIDENCE_ADOPTION_MAX,
} from "./evidenceAdoption";
import {
  evidencePositionsCorrespondToQuotes,
  sanitizeStoredEvidencePositions,
  sha256FingerprintSync,
  MAX_STORED_EVIDENCE_POSITIONS,
} from "./evidenceSelection";
import { explicitSearchMemoryBlocked, prepareDeliveryWillPlan } from "./willDelivery";
import { detectMemoryCorrections } from "./correction";
import type { EvidenceQuotePosition, MemoryObject } from "./types";
import type { ProfileWillRecord } from "./profileWill";

const positionsFor = (quotes: string[], indexes?: number[]): EvidenceQuotePosition[] =>
  quotes.map((q, i) => ({
    index: indexes?.[i] ?? i,
    start: 0,
    end: q.length,
    fingerprint: sha256FingerprintSync(q),
  }));

const plain = (n: number) => Array.from({ length: n }, (_, i) => `日常の話その${i}。公園を散歩した。`);

test("保持：採用選定は保存配列を変更せず、13件目以降も保存層に残る", () => {
  const quotes = plain(20);
  const source = { evidenceQuotes: quotes, evidencePositions: positionsFor(quotes) };
  const adopted = adoptEvidenceQuotes(source);
  assert.equal(adopted.length, EVIDENCE_ADOPTION_MAX);
  assert.equal(source.evidenceQuotes.length, 20);
  assert.deepEqual(source.evidenceQuotes, quotes);
});

test("採用：保護形（否定・訂正・理由）が上限内へ優先して入る", () => {
  const quotes = [...plain(15), "本当は行きたくなかった。理由は疲れていたからだ。"];
  const adopted = adoptedEvidenceQuoteTexts({ evidenceQuotes: quotes, evidencePositions: positionsFor(quotes) });
  assert.equal(adopted.length, EVIDENCE_ADOPTION_MAX);
  assert.ok(adopted.includes(quotes[15]));
});

test("採用：同一発言の保護形は対で入る（両極の片側だけ選ばない）", () => {
  const quotes = [
    ...plain(14),
    "嬉しいだけじゃない。不安もあった。",
    "不安だけじゃない。嬉しさもあった。",
  ];
  const indexes = [...Array.from({ length: 14 }, (_, i) => i), 14, 14];
  const adopted = adoptEvidenceQuotes(
    { evidenceQuotes: quotes, evidencePositions: positionsFor(quotes, indexes) },
    { max: 12 },
  );
  const texts = adopted.map((q) => q.text);
  assert.ok(texts.includes(quotes[14]) && texts.includes(quotes[15]));
});

test("出所：外部編集で対応が壊れた quote は保持され、出所不明として区別される", () => {
  const quotes = plain(14);
  const positions = positionsFor(quotes);
  positions[3] = { ...positions[3], fingerprint: sha256FingerprintSync("差し替えられた文章。") };
  const adopted = adoptEvidenceQuotes({ evidenceQuotes: quotes, evidencePositions: positions }, { max: 20 });
  assert.equal(adopted.length, 14); // 保持される（削除されない）
  assert.ok(adopted.every((q) => q.provenance === "unknown")); // 対応が壊れたら全件出所不明
});

test("出所：枠が競合する場合は出典確認済みを優先する", () => {
  const quotes = plain(13);
  const adopted = adoptEvidenceQuotes(
    { evidenceQuotes: quotes, evidencePositions: positionsFor(quotes) },
    { max: 12 },
  );
  assert.ok(adopted.every((q) => q.provenance === "verified"));
  // 位置情報が無い場合は全件出所不明でも採用自体は行う（保持と採用を混同しない）
  const unknown = adoptEvidenceQuotes({ evidenceQuotes: quotes }, { max: 12 });
  assert.equal(unknown.length, 12);
  assert.ok(unknown.every((q) => q.provenance === "unknown"));
});

test("代表化：同一発言の複数 quote は1発言分になり、保護形が代表になる", () => {
  const quotes = ["公園を散歩した。", "本当は行きたくなかった。", "別の日の話。"];
  const indexes = [0, 0, 1];
  const reps = representativeEvidenceQuotes({ evidenceQuotes: quotes, evidencePositions: positionsFor(quotes, indexes) });
  assert.equal(reps.length, 2);
  assert.equal(reps[0].text, quotes[1]);
});

test("スコア：同一発言の複数 quote でテキスト量が件数比例に増えない", () => {
  const many = Array.from({ length: 10 }, (_, i) => `同じ発言の切り出し${i}。`);
  const indexes = many.map(() => 0);
  const text = evidenceScoreText({ evidenceQuotes: many, evidencePositions: positionsFor(many, indexes) });
  assert.equal(text.split("。").filter(Boolean).length, 1);
  const distinct = plain(20);
  const capped = evidenceScoreText({ evidenceQuotes: distinct, evidencePositions: positionsFor(distinct) });
  assert.ok(capped.split("。").filter(Boolean).length <= EVIDENCE_ADOPTION_MAX * 2);
});

test("位置情報上限超過：位置情報だけが落ち、quote は失われない", () => {
  assert.equal(MAX_STORED_EVIDENCE_POSITIONS, 512);
  const quotes = plain(600);
  const positions = positionsFor(quotes);
  const sanitized = sanitizeStoredEvidencePositions(positions);
  assert.equal(sanitized.length, 512);
  assert.equal(evidencePositionsCorrespondToQuotes(quotes, sanitized), false);
  // 対応が取れなくても quote 全件が採用候補として残る（出所不明として保持）
  const adopted = adoptEvidenceQuotes({ evidenceQuotes: quotes, evidencePositions: sanitized }, { max: 600 });
  assert.equal(adopted.length, 600);
});

const memory = (over: Partial<MemoryObject> = {}): MemoryObject =>
  ({
    id: "mem-1",
    date: "2026-01-01",
    types: [],
    conversationId: "conv-old",
    content: "週末に公園へ行った話。",
    summary: "週末に公園へ行った",
    keywords: ["公園"],
    themeIds: [], personIds: [], emotionIds: [], goalIds: [], ideaIds: [], eventIds: [], links: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...over,
  }) as MemoryObject;

test("意思検査の全件走査：遮断 claim が13件目の quote にあっても選定前に外れる", () => {
  const canary = "子どもが二人いる";
  const claimMemory = memory({
    id: "mem-claim",
    profileClaims: [{
      id: "claim-child", category: "household", slot: "household:child", value: "二人",
      statement: canary, tense: "current", change: "new", stated: "explicit",
      quote: "子どもが二人いるんだ", statedAt: "2026-01-01T00:00:00.000Z",
      sourceConversationId: "conv-old", recordedAt: "2026-01-01T00:00:00.000Z",
      origin: "capture", schemaVersion: 1,
    } as never],
  });
  const will: ProfileWillRecord = {
    id: "will-1", kind: "refuse-profile", slot: "household:child", category: "household",
    anchorTerms: ["子ども"], createdAt: "2026-01-02T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z", status: "active",
  };
  const plan = prepareDeliveryWillPlan([will], [claimMemory]);
  const beyondFrame = memory({
    id: "mem-beyond",
    evidenceQuotes: [...plain(12), `${canary}んだ。`],
  });
  assert.equal(explicitSearchMemoryBlocked(beyondFrame, plan), true);
  // 過剰遮断の形状（安全側として受理する範囲の固定）：遮断 claim の言明を含む
  // quote が1件でもあれば記録ごと外れる。一般語 anchor 単独では外れない。
  const generalWordOnly = memory({ id: "mem-general", evidenceQuotes: [...plain(12), "子どもの送り迎えをした。"] });
  assert.equal(explicitSearchMemoryBlocked(generalWordOnly, plan), false);
});

test("訂正検出の全件走査：訂正形が13件目の quote にあっても検出される", () => {
  const target = memory({
    id: "mem-target",
    conversationId: "conv-a",
    date: "2026-06-01T03:00:00.000Z",
    summary: "転職はやめることにした。理由は給料が下がるからだと話した。",
    content: "転職はやめることにした。理由は給料が下がるからだと話した。",
    keywords: ["転職", "給料"],
    evidenceQuotes: ["転職はやめた。理由は給料が下がるからだ"],
  });
  const correcting = memory({
    id: "mem-fix",
    conversationId: "conv-b",
    date: "2026-07-01T03:00:00.000Z",
    summary: "転職をやめた理由を言い直した。",
    content: "転職をやめた理由を言い直した。",
    keywords: ["転職", "チーム"],
    evidenceQuotes: [...plain(12), "給料って言ったけど、本当は今のチームを離れたくなかったからなんだ"],
  });
  const corrections = detectMemoryCorrections(correcting, [target, correcting], {
    newId: () => "corr-1",
    recordedAt: "2026-01-03T00:00:00.000Z",
  });
  assert.ok(corrections.length >= 1);
});

test("revert 形状：13件以上の保存データは旧 parse でも読める（危険なのは旧 UPDATE マージのみ）", () => {
  // 旧 parseEvidenceQuotes は件数上限を持たないため、読み取りでは失われない。
  // 切り捨て経路は旧 Capture UPDATE マージ（先頭12件切り）だけであり、
  // 切り戻し手順は docs/EVIDENCE_PRESERVATION.md に明記する。
  const quotes = plain(20);
  const roundTripped = JSON.parse(JSON.stringify(quotes)) as string[];
  assert.equal(roundTripped.length, 20);
  const oldMerge = [...roundTripped, "新しい発言。"].slice(0, 12);
  assert.equal(oldMerge.length, 12); // 旧マージが走ると13件目以降が消える（手順で防ぐ）
});

test("採用：両極の組が枠境界で分断されない（組ごと見送る）", () => {
  const singles = Array.from({ length: 11 }, (_, i) => `行きたくなかった${i}。理由は事情${i}があったからだ。`);
  const pair = ["嬉しいだけじゃない。不安もあった。", "不安だけじゃない。嬉しさもあった。"];
  const quotes = [...plain(20), ...singles, ...pair];
  const indexes = [...Array.from({ length: 20 }, (_, i) => i), ...Array.from({ length: 11 }, (_, i) => 20 + i), 31, 31];
  const adopted = adoptEvidenceQuotes({ evidenceQuotes: quotes, evidencePositions: positionsFor(quotes, indexes) });
  const texts = adopted.map((q) => q.text);
  assert.equal(adopted.length, EVIDENCE_ADOPTION_MAX);
  // 片側だけ入る分断は起きない（組ごと見送られ、残り枠は代表で埋まる）
  assert.equal(texts.includes(pair[0]), texts.includes(pair[1]));
  assert.ok(!texts.includes(pair[0]));
});

test("dedupe：同一文字列でも出典発言が異なる出現は独立に保持される", () => {
  const quotes = ["疲れていた。", "疲れていた。", ...plain(13)];
  const indexes = [3, 40, ...Array.from({ length: 13 }, (_, i) => i + 10)];
  const adopted = adoptEvidenceQuotes(
    { evidenceQuotes: quotes, evidencePositions: positionsFor(quotes, indexes) },
    { max: 99 },
  );
  const occurrences = adopted.filter((q) => q.text === "疲れていた。");
  assert.equal(occurrences.length, 2);
  assert.deepEqual(occurrences.map((q) => q.index), [3, 40]);
  // 出所不明の重複は同一出現かどうか確認できないため文字列で畳む
  const unknown = adoptEvidenceQuotes({ evidenceQuotes: ["疲れていた。", "疲れていた。"] }, { max: 99 });
  assert.equal(unknown.length, 1);
});

test("採用：見送った保護形の組は後段の代表選定・補充でも片側だけ入らない", () => {
  // Codex [P2] 再現形状：保護形単独11組＋両極ペアのみ（平文なし）で上限12。
  // ペアは組ごと見送られ、枠が1つ余っても片側は入らない。
  const singles = Array.from({ length: 11 }, (_, i) => `行きたくなかった${i}。理由は事情${i}があったからだ。`);
  const pair = ["嬉しいだけじゃない。不安もあった。", "不安だけじゃない。嬉しさもあった。"];
  const quotes = [...singles, ...pair];
  const indexes = [...Array.from({ length: 11 }, (_, i) => i), 11, 11];
  const adopted = adoptEvidenceQuotes({ evidenceQuotes: quotes, evidencePositions: positionsFor(quotes, indexes) });
  const texts = adopted.map((q) => q.text);
  assert.equal(adopted.length, 11);
  assert.ok(!texts.includes(pair[0]) && !texts.includes(pair[1]));
});
