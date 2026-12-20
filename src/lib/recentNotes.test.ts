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
