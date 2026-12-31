/**
 * 直近ノート配信（recentNotes.ts）のテスト。
 * 実例（2026-12-20）：次男が早く起きすぎる件を「書き留める」で書いた直後、
 * 「0歳児の次男に困っている」「早く起きすぎ」「さっき書き留めるで言ったけど」
 * 「0歳児について」のいずれでも本文が渡らなかった失敗を回帰テスト化する。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildRecentNotesContext,
  detectExplicitNoteMention,
  noteTopicMatches,
  recentNoteProvenanceStillValid,
  sanitizeRecentNotesContext,
  waitForPromisesWithTimeout,
} from "./recentNotes";
import { createNoteSource, makeNoteDeletionMarker, noteContentHash, withNoteCaptureState, withNoteMemorize } from "./noteSource";
import { finalCheckRecentNotes, prepareDeliveryWillPlan, recentNoteContentBlocked } from "./willDelivery";
import type { Source } from "./types";
import type { ProfileWillRecord } from "./profileWill";

const NOW = Date.parse("2026-12-20T07:50:00+09:00");
const NOTE_TEXT = "次男が朝4時半に起きてしまう。早く起きすぎて、こちらも眠い。0歳児の睡眠をどうにかしたい。";

function note(content: string, minutesAgo: number, id = "note-1"): Source {
  const at = new Date(NOW - minutesAgo * 60_000).toISOString();
  return createNoteSource(content, at, id);
}

const emptyOverlay = { vaultId: null, epoch: 0, entries: {} } as never;

test("実例4ターン：書き留めた直後の発言で本文抜粋が渡る", () => {
  const sources = [note(NOTE_TEXT, 3)];
  const turns = [
    "0歳児の次男に困っている",
    "早く起きすぎ",
    "さっき書き留めるで言ったけど。",
    "0歳児について",
  ];
  const recent: string[] = [];
  for (const turn of turns) {
    const ctx = buildRecentNotesContext(sources, emptyOverlay, turn, { nowMs: NOW, recentUserTexts: recent });
    assert.ok(ctx, `「${turn}」で直近ノートが付く`);
    assert.ok(ctx.notes[0].excerpt.includes("朝4時半"), "起床時刻を含む本文抜粋が渡る");
    assert.equal(ctx.notes[0].pendingFormation, true, "形成前として渡る");
    recent.push(turn);
  }
  assert.equal(detectExplicitNoteMention(turns[2]), true);
  assert.equal(buildRecentNotesContext(sources, emptyOverlay, turns[2], { nowMs: NOW })?.explicit, true);
});

test("誤発火なし：通常会話・無関係な話題では付かない（プロンプト不変）", () => {
  const sources = [note(NOTE_TEXT, 3)];
  for (const turn of ["今日の天気はどうかな", "車の補助金について教えて", "ガンダムの話をしよう", "おはよう"]) {
    assert.equal(
      buildRecentNotesContext(sources, emptyOverlay, turn, { nowMs: NOW }),
      null,
      `「${turn}」では付かない`
    );
  }
  assert.equal(noteTopicMatches(NOTE_TEXT, ["今日の天気はどうかな"]), false);
});

test("直近性の窓：話題一致は2時間、明示言及は24時間まで", () => {
  const old3h = [note(NOTE_TEXT, 180)];
  assert.equal(buildRecentNotesContext(old3h, emptyOverlay, "次男が早く起きすぎる", { nowMs: NOW }), null, "3時間前は話題一致では拾わない");
  assert.ok(buildRecentNotesContext(old3h, emptyOverlay, "さっき書き留めるで言ったけど", { nowMs: NOW }), "明示言及なら3時間前でも拾う");
  const old25h = [note(NOTE_TEXT, 25 * 60)];
  assert.equal(buildRecentNotesContext(old25h, emptyOverlay, "さっき書き留めるで言ったけど", { nowMs: NOW }), null, "25時間前は明示言及でも拾わない");
});

test("記憶するオフ・削除済み・削除overlay・overlay破損は渡さない", () => {
  const off = withNoteMemorize(note(NOTE_TEXT, 3), false);
  assert.equal(
    buildRecentNotesContext([off], emptyOverlay, "さっき書き留めるで言ったけど", { nowMs: NOW }),
    null,
    "記憶するオフは明示言及でも絶対に渡さない"
  );
  const marker = makeNoteDeletionMarker(note(NOTE_TEXT, 3), new Date(NOW).toISOString());
  assert.equal(buildRecentNotesContext([marker], emptyOverlay, "さっき書き留めるで言ったけど", { nowMs: NOW }), null);
  const deletedOverlay = {
    vaultId: null, epoch: 0,
    entries: { "note-1": { kind: "deleted", deletedAt: new Date(NOW).toISOString(), sourceUpdatedAt: new Date(NOW).toISOString() } },
  } as never;
  assert.equal(buildRecentNotesContext([note(NOTE_TEXT, 3)], deletedOverlay, "さっき書き留めるで言ったけど", { nowMs: NOW }), null, "削除overlayは除外");
  assert.equal(buildRecentNotesContext([note(NOTE_TEXT, 3)], null, "さっき書き留めるで言ったけど", { nowMs: NOW }), null, "overlay破損はfail-closed");
});

test("重複回避：形成済みで配送済みのノートは外し、未配送なら補う", () => {
  const captured = withNoteCaptureState(note(NOTE_TEXT, 3), {
    capturedHash: noteContentHash(NOTE_TEXT),
    currentMemoryIds: ["M-note"],
  });
  assert.equal(
    buildRecentNotesContext([captured], emptyOverlay, "次男に困っている", {
      nowMs: NOW,
      deliveredMemoryIds: new Set(["M-note"]),
    }),
    null,
    "形成済みMemoryが配送済みなら二重に渡さない"
  );
  const ctx = buildRecentNotesContext([captured], emptyOverlay, "次男に困っている", {
    nowMs: NOW,
    deliveredMemoryIds: new Set(),
  });
  assert.ok(ctx, "形成済みでも未配送なら本文抜粋で補う");
  assert.equal(ctx.notes[0].pendingFormation, false);
});

test("意思遮断：遮断話題を含むノートは選定前除外＋最終検査で出ない", () => {
  const canary = "造語カナリア話題";
  const sources = [note(`${canary}について書き留めた。次男のことも書いた。`, 3), note(NOTE_TEXT, 5, "note-2")];
  const record = {
    id: "will-topic-1", kind: "refuse-delivery", anchorTerms: [],
    createdAt: "2026-01-02T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z",
    status: "active", targetTerms: [canary],
  } as unknown as ProfileWillRecord;
  const plan = prepareDeliveryWillPlan([record], []);
  const ctx = finalCheckRecentNotes(
    buildRecentNotesContext(sources, emptyOverlay, "さっき書き留めるで言ったけど", {
      nowMs: NOW,
      excludeNote: (source) => recentNoteContentBlocked(source.content, plan),
    }),
    plan
  );
  assert.ok(ctx);
  assert.ok(!JSON.stringify(ctx).includes(canary), "遮断話題が抜粋のどこにも現れない");
  // 最終検査単体でも落とす（二重防御）
  const raw = buildRecentNotesContext(sources, emptyOverlay, "さっき書き留めるで言ったけど", { nowMs: NOW });
  assert.ok(JSON.stringify(raw).includes(canary), "前提：未濾過では出る");
  assert.ok(!JSON.stringify(finalCheckRecentNotes(raw, plan)).includes(canary));
});

test("意思遮断：上限を超える遮断言明が抜粋の切り捨てで漏れない", () => {
  const statement = "造語カナリア言明" + "あ".repeat(700);
  const sources = [note(statement, 3)];
  const record = {
    id: "will-topic-2", kind: "refuse-delivery", anchorTerms: [],
    createdAt: "2026-01-02T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z",
    status: "active", targetTerms: ["造語カナリア言明"],
  } as unknown as ProfileWillRecord;
  const plan = prepareDeliveryWillPlan([record], []);
  const ctx = buildRecentNotesContext(sources, emptyOverlay, "さっき書き留めるで言ったけど", {
    nowMs: NOW,
    excludeNote: (source) => recentNoteContentBlocked(source.content, plan),
  });
  assert.equal(ctx, null, "本文全文で判定するため先頭600字も漏れない");
});

test("sanitize：不正payloadはnull、抜粋は600字・3件で切る", () => {
  assert.equal(sanitizeRecentNotesContext(null), null);
  assert.equal(sanitizeRecentNotesContext({ intent: "x" }), null);
  const ctx = buildRecentNotesContext([note(NOTE_TEXT, 3)], emptyOverlay, "さっき書き留めるで言ったけど", { nowMs: NOW })!;
  const round = sanitizeRecentNotesContext(JSON.parse(JSON.stringify(ctx)));
  assert.deepEqual(round?.notes.map((n) => n.excerpt), ctx.notes.map((n) => n.excerpt));
  const many = sanitizeRecentNotesContext({
    intent: "recent-notes", explicit: true,
    notes: Array.from({ length: 5 }, () => ({ writtenAt: "2026-12-20T00:00:00.000Z", excerpt: "あ".repeat(900), pendingFormation: true })),
  });
  assert.equal(many?.notes.length, 3);
  assert.ok(Array.from(many!.notes[0].excerpt).length <= 601);
});

test("形成実行中の待機：上限で進み、完了すれば早く返る", async () => {
  const never = new Promise(() => { });
  const started = Date.now();
  await waitForPromisesWithTimeout([never], 30);
  assert.ok(Date.now() - started < 1000, "上限を超えたら形成中でも進む");
  await waitForPromisesWithTimeout([Promise.resolve("captured")], 5000);
  await waitForPromisesWithTimeout([], 5000);
  await waitForPromisesWithTimeout([Promise.reject(new Error("failed"))], 5000);
});

test("世代交代overlay：新世代未反映の旧本文は渡さず、一致する本文だけ通す", () => {
  const old = note(NOTE_TEXT, 3);
  const newHash = noteContentHash("次男が朝5時に起きてしまう。新しい本文。");
  const superseded = {
    vaultId: null, epoch: 0,
    entries: { "note-1": { kind: "superseded", vaultUpdatedAt: new Date(NOW).toISOString(), currentMemoryIds: ["m-new"], capturedHash: newHash } },
  } as never;
  assert.equal(
    buildRecentNotesContext([old], superseded, "さっき書き留めるで言ったけど", { nowMs: NOW }),
    null,
    "旧世代の本文は抜粋で再導入しない"
  );
  const matching = {
    vaultId: null, epoch: 0,
    entries: { "note-1": { kind: "superseded", vaultUpdatedAt: new Date(NOW).toISOString(), currentMemoryIds: ["m-new"], capturedHash: noteContentHash(NOTE_TEXT) } },
  } as never;
  assert.ok(buildRecentNotesContext([old], matching, "さっき書き留めるで言ったけど", { nowMs: NOW }), "本文が新世代と一致すれば通る");
});

test("由来の着地前確認：編集・削除・記憶するオフ・世代交代で無効になる", () => {
  const src = note(NOTE_TEXT, 3);
  const ctx = buildRecentNotesContext([src], emptyOverlay, "さっき書き留めるで言ったけど", { nowMs: NOW });
  assert.ok(ctx?.provenance?.length === 1, "由来が付く");
  const prov = ctx.provenance;
  assert.equal(recentNoteProvenanceStillValid(prov, [src], emptyOverlay), true, " unchanged は有効");
  const edited = note("次男が朝5時に起きてしまう。編集後の本文。", 1);
  assert.equal(recentNoteProvenanceStillValid(prov, [edited], emptyOverlay), false, "編集で無効");
  const marker = makeNoteDeletionMarker(src, new Date(NOW).toISOString());
  assert.equal(recentNoteProvenanceStillValid(prov, [marker], emptyOverlay), false, "削除で無効");
  const off = withNoteMemorize(src, false);
  assert.equal(recentNoteProvenanceStillValid(prov, [off], emptyOverlay), false, "記憶するオフで無効");
  assert.equal(recentNoteProvenanceStillValid(prov, [], emptyOverlay), false, "消滅で無効");
  const superseded = {
    vaultId: null, epoch: 0,
    entries: { "note-1": { kind: "superseded", vaultUpdatedAt: new Date(NOW).toISOString(), currentMemoryIds: ["m-new"], capturedHash: noteContentHash("別の本文") } },
  } as never;
  assert.equal(recentNoteProvenanceStillValid(prov, [src], superseded), false, "世代交代で無効");
  assert.equal(recentNoteProvenanceStillValid(prov, [src], null), false, "overlay破損はfail-closed");
  assert.equal(recentNoteProvenanceStillValid(undefined, [src], emptyOverlay), true, "由来なしは従来どおり");
});

test("否定言及：読まないでと言われたノートは話題一致経路でも渡さない", () => {
  const sources = [note(NOTE_TEXT, 3)];
  assert.equal(
    buildRecentNotesContext(sources, emptyOverlay, "さっき書き留めた次男の話は読まないで", { nowMs: NOW }),
    null
  );
  assert.equal(
    buildRecentNotesContext(sources, emptyOverlay, "書き留めたことは見ないで。次男の話", { nowMs: NOW }),
    null
  );
});

test("実例2026-12-20 09:43：明示言及の言い回しで本文抜粋が渡る", () => {
  const text = "最近よく思うのは、答えを急ぐより、相手がもう話してくれたことを受け取ることだ。";
  const sources = [note(text, 5)];
  const turns = [
    "さっき書いたことは？",
    "最近よく思う事って言って書いたけど",
    "最近よく思うって書いた",
  ];
  const recent = ["最近よく思う事は？"];
  for (const turn of turns) {
    const ctx = buildRecentNotesContext(sources, emptyOverlay, turn, { nowMs: NOW, recentUserTexts: recent });
    assert.ok(ctx, `「${turn}」で直近ノートが付く`);
    assert.equal(ctx.explicit, true, `「${turn}」は明示言及として扱う`);
    assert.ok(ctx.notes[0].excerpt.includes("答えを急ぐより"), "本文抜粋が渡る");
    recent.push(turn);
  }
});

test("明示言及では重複回避を外す：形成済み＋一部配送済みでも本文抜粋が渡る", () => {
  const captured = withNoteCaptureState(note(NOTE_TEXT, 3), {
    capturedHash: noteContentHash(NOTE_TEXT),
    currentMemoryIds: ["M-note-1", "M-note-2"],
  });
  for (const delivered of [new Set(["M-note-1"]), new Set(["M-note-1", "M-note-2"])]) {
    const ctx = buildRecentNotesContext([captured], emptyOverlay, "さっき書いたことは？", {
      nowMs: NOW,
      deliveredMemoryIds: delivered,
    });
    assert.ok(ctx, "明示言及では配送済みでも本文抜粋を渡す");
    assert.ok(ctx.notes[0].excerpt.includes("朝4時半"));
    assert.equal(ctx.notes[0].pendingFormation, false);
  }
  // 話題一致経路の重複回避は従来どおり
  assert.equal(
    buildRecentNotesContext([captured], emptyOverlay, "次男に困っている", {
      nowMs: NOW,
      deliveredMemoryIds: new Set(["M-note-1"]),
    }),
    null,
    "話題一致経路では一部配送済みでも重複回避で外す"
  );
});

test("明示言及の語彙拡張：弱い言及は直近ノートがある時だけ明示扱い", () => {
  const sources = [note(NOTE_TEXT, 10)];
  for (const turn of ["書いたよ", "書いたんだけど", "書いたやつ", "さっきのメモ", "メモの内容"]) {
    const ctx = buildRecentNotesContext(sources, emptyOverlay, turn, { nowMs: NOW });
    assert.ok(ctx, `「${turn}」で直近ノートが付く`);
    assert.equal(ctx.explicit, true);
  }
  // 弱い言及単体では明示判定にならない（形成待ち判定の誤発火防止）
  assert.equal(detectExplicitNoteMention("最近よく思うって書いた"), false);
  assert.equal(detectExplicitNoteMention("最近よく思うって書いた", { hasRecentNote: true }), true);
  assert.equal(detectExplicitNoteMention("さっきのメモ"), true);
  // 直近ノートが無い／古い場合は弱い言及で付かない（手紙等への言及の誤発火防止）
  assert.equal(buildRecentNotesContext([], emptyOverlay, "手紙を書いたよ", { nowMs: NOW }), null);
  const old3h = [note(NOTE_TEXT, 180)];
  assert.equal(
    buildRecentNotesContext(old3h, emptyOverlay, "手紙を書いたよ", { nowMs: NOW }),
    null,
    "3時間前のノートしか無ければ弱い言及では明示経路に入らない"
  );
  // 記憶するオフしか無ければ弱い言及でも付かない
  const off = withNoteMemorize(note(NOTE_TEXT, 10), false);
  assert.equal(buildRecentNotesContext([off], emptyOverlay, "書いたよ", { nowMs: NOW }), null);
});

test("明示経路の選定：話題一致ノートを新しい無関係ノートより優先する", () => {
  const sources = [
    note("買い物リスト。牛乳と卵とパン。", 1, "note-new-1"),
    note("会議の議題。予算と日程の確認。", 2, "note-new-2"),
    note("旅行の候補。温泉と海鮮。", 3, "note-new-3"),
    note(NOTE_TEXT, 10, "note-target"),
  ];
  const ctx = buildRecentNotesContext(sources, emptyOverlay, "さっき書いた次男のことは？", { nowMs: NOW });
  assert.ok(ctx);
  assert.equal(ctx.notes.length, 3, "上限3件");
  assert.ok(ctx.notes[0].excerpt.includes("朝4時半"), "話題一致する対象ノートが先頭に入る");
  assert.ok(
    ctx.notes.some((n) => n.excerpt.includes("買い物リスト")),
    "残り枠は新しい順で埋める"
  );
});

test("明示経路の選定：古い会話話題の一致が最新ノートを押し出さない", () => {
  // 話題を変えて新しいノートを書いた直後に「さっき書いたことは？」と聞く場面。
  // 直近ターンは次男の話題で、旧ノート3件がそれに一致しても、
  // 現在発言に話題が無い以上、最新ノートが枠に残らなければならない。
  const sources = [
    note("最近よく思う事。答えを急がないこと。", 1, "note-latest"),
    note("次男の起床が早い。朝4時半。", 5, "note-old-1"),
    note("次男の睡眠リズムを整えたい。", 8, "note-old-2"),
    note("次男が泣き叫んで眠れない夜。", 12, "note-old-3"),
  ];
  const ctx = buildRecentNotesContext(sources, emptyOverlay, "さっき書いたことは？", {
    nowMs: NOW,
    recentUserTexts: ["0歳児の次男に困っている", "早く起きすぎ"],
  });
  assert.ok(ctx);
  assert.ok(
    ctx.notes.some((n) => n.excerpt.includes("最近よく思う事")),
    "最新ノートが選定に残る"
  );
});

test("否定言及：弱い言及の拒否も話題一致経路で渡さない", () => {
  const sources = [note(NOTE_TEXT, 3)];
  assert.equal(
    buildRecentNotesContext(sources, emptyOverlay, "次男について書いたやつは読まないで", { nowMs: NOW }),
    null
  );
  assert.equal(detectExplicitNoteMention("書いたやつは読まないで", { hasRecentNote: true }), false);
});

test("提案相談では直近24時間の書き留めが候補材料になる", () => {
  const sources = [note("パン屋巡りをしたい。コーヒーも気になる。", 180)];
  const ctx = buildRecentNotesContext(sources, emptyOverlay, "今週何しようかな", { nowMs: NOW });
  assert.ok(ctx);
  assert.match(ctx.notes[0].excerpt, /パン屋巡り/);
  const old = [note("パン屋巡りをしたい。", 25 * 60)];
  assert.equal(buildRecentNotesContext(old, emptyOverlay, "今週何しようかな", { nowMs: NOW }), null);
  const off = withNoteMemorize(note("パン屋巡りをしたい。", 180), false);
  assert.equal(buildRecentNotesContext([off], emptyOverlay, "今週何しようかな", { nowMs: NOW }), null);
});
