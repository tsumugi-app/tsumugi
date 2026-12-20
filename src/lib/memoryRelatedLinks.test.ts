/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * Memory本文末尾の「関連：」wikiリンク一覧（表示専用、オーナー承認 2026-12-20）の回帰テスト。架空データのみ。
 * 実行：`npm run test:memory-related-links`。
 * キーワード＋人物名から生成し、parseで完全一致する生成セクションだけを取り除くこと、
 * 手書きの類似テキストを食べないこと、旧形式ファイルとの往復・書き込みガード・
 * member hashの二形受け入れで形式の版の違いが競合にならないことを確かめる。
 */
import test from "node:test";
import assert from "node:assert/strict";
import type { MemoryObject, PersonMention } from "./types";
const md = require("./markdown") as typeof import("./markdown");
const safety = require("./vaultRewriteSafety") as typeof import("./vaultRewriteSafety");

const T = "2026-12-20T09:15:00.000Z";
const meta = { id: "meta", source: "ai-capture", sourceType: "conversation", schemaVersion: "1", createdAt: T, updatedAt: T };
const mention = (displayName: string): PersonMention =>
  ({ id: `pm-${displayName}`, groupingKey: displayName, displayName, assertion: "mention", stated: "explicit", quote: "q", statedAt: T, sourceConversationId: "c1", recordedAt: T, origin: "ai-extracted", schemaVersion: 1 }) as PersonMention;
const memory = (id: string, extra: Partial<MemoryObject> = {}): MemoryObject =>
  ({ id, date: T, content: "黄金湯に行った。リュウとサウナに入った。", summary: "黄金湯に行った", types: ["event"], conversationId: "c1",
    keywords: ["銭湯", "青じそイベント", "サウナ"], links: [], themeIds: [], personIds: [], emotionIds: [], goalIds: [], ideaIds: [], eventIds: [],
    personMentions: [mention("リュウ")],
    createdAt: T, updatedAt: T, metadata: { ...meta }, ...extra }) as MemoryObject;

const SECTION = "関連：\n- [[リュウ]]\n- [[銭湯]]\n- [[青じそイベント]]\n- [[サウナ]]";

test("生成：人物名→キーワードの順、重複除去、危険文字と空は表示から外す", () => {
  assert.equal(md.memoryRelatedLinksSection(["銭湯", "青じそイベント", "サウナ"], ["リュウ"]), SECTION);
  assert.equal(md.memoryRelatedLinksSection(["銭湯", "リュウ", "銭湯"], ["リュウ", "リュウ"]), "関連：\n- [[リュウ]]\n- [[銭湯]]");
  assert.equal(md.memoryRelatedLinksSection(["a]]b", "c[[d", "e|f", "g\nh", "  ", " ok "], []), "関連：\n- [[ok]]");
  assert.equal(md.memoryRelatedLinksSection([], []), "");
  assert.equal(md.memoryRelatedLinksSection(["a]]b"], []), "");
});

test("serialize：本文の下にセクションが付き、名前が無い記録には付かない", () => {
  const text = md.memoryObjectToMarkdown(memory("m1"));
  assert.ok(text.endsWith(`黄金湯に行った。リュウとサウナに入った。\n\n${SECTION}\n`), text);
  const bare = md.memoryObjectToMarkdown(memory("m2", { keywords: [], personMentions: [] }));
  assert.ok(!bare.includes("関連："));
  assert.equal(bare, md.memoryObjectToMarkdownWithoutRelatedLinks(memory("m2", { keywords: [], personMentions: [] })));
});

test("往復安定性：serialize→parseで本文が一致し、再serializeが同一", () => {
  const m = memory("m1");
  const text = md.memoryObjectToMarkdown(m);
  const parsed = md.parseMemoryObjectMarkdown(text)!;
  assert.equal(parsed.content, m.content);
  assert.equal(md.memoryObjectToMarkdown(parsed), text);
  // day-file（複数エントリ）でも往復する
  const day = md.serializeMemoryDayFile([memory("a"), memory("b", { keywords: [], personMentions: [] })]);
  const back = md.parseMemoryDayFile(day);
  assert.deepEqual(back.map((x) => x.content), [m.content, m.content]);
  assert.equal(md.serializeMemoryDayFile(back), day);
});

test("旧形式（セクション無し）ファイル：従来どおり読め、次回保存でセクションが付く", () => {
  const legacy = md.memoryObjectToMarkdownWithoutRelatedLinks(memory("m1"));
  assert.ok(!legacy.includes("関連："));
  const parsed = md.parseMemoryObjectMarkdown(legacy)!;
  assert.equal(parsed.content, memory("m1").content);
  assert.equal(md.memoryObjectToMarkdown(parsed), md.memoryObjectToMarkdown(memory("m1")));
  // アップグレード形は新形式の直列化結果と完全一致する（書き込みガードの比較用）
  assert.equal(md.memoryRelatedLinksUpgradeForm(legacy), md.memoryObjectToMarkdown(memory("m1")));
});

test("手書きの類似テキストは食べない：中身・順序・行が違えば本文に残る", () => {
  const base = md.memoryObjectToMarkdownWithoutRelatedLinks(memory("m1"));
  const variants = [
    // 別の名前が混ざる
    `${base}\n関連：\n- [[リュウ]]\n- [[別の店]]\n`,
    // 順序が違う
    `${base}\n関連：\n- [[銭湯]]\n- [[リュウ]]\n- [[青じそイベント]]\n- [[サウナ]]\n`,
    // 後ろに手書きの行が続く
    `${base}\n${SECTION}\n次は水風呂も試す。\n`,
    // 見出しの形が違う
    `${base}\n関連\n- [[リュウ]]\n`,
    // 最終行に末尾スペース（trimで消える差でも手書きとして残る）
    `${base}\n${SECTION}  \n`,
    // リンク行に末尾スペース
    `${base}\n関連：\n- [[リュウ]] \n- [[銭湯]]\n- [[青じそイベント]]\n- [[サウナ]]\n`,
  ];
  for (const text of variants) {
    const parsed = md.parseMemoryObjectMarkdown(text)!;
    assert.ok(parsed.content.includes("関連"), `手書きが残る: ${JSON.stringify(parsed.content)}`);
    assert.ok(parsed.content.startsWith("黄金湯に行った"));
  }
});

test("限界の明記：生成結果と寸分違わない手書きセクションは生成物として扱われる（ファイルの見た目は不変）", () => {
  const handwritten = `${md.memoryObjectToMarkdownWithoutRelatedLinks(memory("m1"))}\n${SECTION}\n`;
  const parsed = md.parseMemoryObjectMarkdown(handwritten)!;
  assert.equal(parsed.content, memory("m1").content);
  assert.equal(md.memoryObjectToMarkdown(parsed), handwritten);
});

test("day-file読み取り：末尾スペースだけ違う手書きセクションは本文に残る", () => {
  const legacy = md.memoryObjectToMarkdownWithoutRelatedLinks(memory("m1"));
  const handwritten = `${legacy}\n${SECTION}  \n`;
  const day = `${handwritten}${md.MEMORY_ENTRY_SEPARATOR}${md.memoryObjectToMarkdown(memory("m2"))}`;
  const back = md.parseMemoryDayFile(day);
  assert.equal(back.length, 2);
  assert.ok(back[0].content.includes("関連："), `手書きが残る: ${JSON.stringify(back[0].content)}`);
  assert.equal(back[1].content, memory("m2").content);
});

test("アップグレード形：新形式・名前なし・会話・資料では null", () => {
  assert.equal(md.memoryRelatedLinksUpgradeForm(md.memoryObjectToMarkdown(memory("m1"))), null);
  assert.equal(md.memoryRelatedLinksUpgradeForm(md.memoryObjectToMarkdown(memory("m2", { keywords: [], personMentions: [] }))), null);
  const conversation = md.conversationToMarkdown({
    id: "c1", persona: "companion", startedAt: T, turns: [{ role: "user", content: "やあ", timestamp: T }],
    status: "captured", memoryObjectIds: [], createdAt: T, updatedAt: T,
    metadata: { id: "meta", source: "ai-capture", sourceType: "conversation", schemaVersion: "1", createdAt: T, updatedAt: T },
  } as never);
  assert.equal(md.memoryRelatedLinksUpgradeForm(conversation), null);
});

test("day-file更新ガード：旧形式segmentへの後続更新が形式の版の違いで止まらない", () => {
  const onDiskLegacy = md.serializeMemoryDayFile([memory("m1")]).replace(`\n\n${SECTION}\n`, "\n");
  const canonical = memory("m1", { updatedAt: "2026-12-20T10:00:00.000Z", keywords: ["銭湯", "サウナ"] });
  const evidence = {
    isSame: (a: MemoryObject, b: MemoryObject) => md.memoryObjectToMarkdown(a) === md.memoryObjectToMarkdown(b),
    isSuccessor: () => true,
    // Registryには導入前のhash（セクション無しの形）が記録されている想定
    isRegisteredVersion: (a: MemoryObject) => md.memoryObjectToMarkdownWithoutRelatedLinks(a) === md.memoryObjectToMarkdownWithoutRelatedLinks(memory("m1")),
  };
  const plan = safety.planDayFileMemberWrite(onDiskLegacy, canonical, evidence);
  assert.equal(plan.kind, "write");
  if (plan.kind === "write") {
    assert.ok(plan.content.includes("関連：\n- [[リュウ]]\n- [[銭湯]]\n- [[サウナ]]"));
    assert.equal(md.parseMemoryDayFile(plan.content)[0].content, canonical.content);
  }
  // 同じ内容なら no-op（旧形式ファイルは書き換えない）
  const noop = safety.planDayFileMemberWrite(onDiskLegacy, memory("m1"), evidence);
  assert.equal(noop.kind, "no-op");
  if (noop.kind === "no-op") assert.equal(noop.content, onDiskLegacy);
});

test("day-file更新ガード：手で編集された旧形式segmentは従来どおり拒否される", () => {
  const edited = md.memoryObjectToMarkdownWithoutRelatedLinks(memory("m1")).replace("黄金湯に行った。リュウとサウナに入った。", "黄金湯に行った。手で書き足した。");
  const canonical = memory("m1", { updatedAt: "2026-12-20T10:00:00.000Z" });
  const evidence = {
    isSame: (a: MemoryObject, b: MemoryObject) => md.memoryObjectToMarkdown(a) === md.memoryObjectToMarkdown(b),
    isSuccessor: () => true,
    isRegisteredVersion: () => false, // 手編集でhashは一致しない
  };
  const plan = safety.planDayFileMemberWrite(edited, canonical, evidence);
  assert.equal(plan.kind, "refuse");
});

test("単一ファイルガード：旧形式の振り返りファイルへの更新が形式の版の違いで止まらない／手編集は止まる", () => {
  const legacy = md.memoryObjectToMarkdownWithoutRelatedLinks(memory("r1"));
  const next = md.memoryObjectToMarkdown(memory("r1", { updatedAt: "2026-12-20T10:00:00.000Z" }));
  const hash = (text: string) => `h:${text.length}:${text}`;
  const opts = {
    hash,
    registeredHash: hash(legacy),
    evolvingKeys: new Set(["updatedAt"]),
    body: "same" as const,
    reserialized: md.memoryObjectToMarkdown(md.parseMemoryObjectMarkdown(legacy)!),
  };
  assert.equal(safety.singleFileRewriteIsSafe(legacy, next, opts), true);
  const edited = legacy.replace("黄金湯に行った。リュウとサウナに入った。", "黄金湯に行った。手で書き足した。");
  // 登録hashは編集前の版のまま（手編集で実ファイルと一致しなくなる）
  assert.equal(safety.singleFileRewriteIsSafe(edited, next, { ...opts, reserialized: md.memoryObjectToMarkdown(md.parseMemoryObjectMarkdown(edited)!) }), false);
});
