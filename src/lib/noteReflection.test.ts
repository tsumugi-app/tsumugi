import assert from "node:assert/strict";
import { test } from "node:test";
import {
  deriveNoteScheduleItems,
  deterministicEventTimeComplement,
  mergeScheduleItems,
  noteCaptureDiagnostic,
  parseUnambiguousNoteLineDate,
  selectNoteResumeCandidates,
  NOTE_RESUME_MAX_PER_SWEEP,
  filterDismissedScheduleItems,
  filterWillBlockedNoteScheduleItems,
  parseScheduleDismissals,
  scheduleDismissalForItem,
} from "./noteReflection";
import { createNoteSource, noteContentHash, updateNoteSource, withNoteCaptureState, withNoteMemorize } from "./noteSource";
import { buildScheduleContext, extractUpcomingSchedule } from "./schedule";
import type { MemoryObject, Source } from "./types";

// 受け入れ条件（2026-12-26 オーナー）：「保存って打ったら反映されないと」。
// 保存済みメモは LLM 形成の着地を待たず予定へ反映され、形成が殺されても
// 次回起動で拾い直され、二重・費用暴走なく着地する。

const SAVED_AT = "2026-12-26T03:00:00.000Z"; // JST 2026-12-26 正午
const TODAY = "2026-12-26";

function note(content: string, id = "note-1"): Source {
  return createNoteSource(content, SAVED_AT, id);
}

function memory(over: Partial<MemoryObject> & { id: string }): MemoryObject {
  return {
    date: SAVED_AT,
    types: ["event"],
    content: over.summary ?? "",
    summary: "",
    keywords: [],
    themeIds: [],
    personIds: [],
    emotionIds: [],
    goalIds: [],
    ideaIds: [],
    eventIds: [],
    links: [],
    createdAt: SAVED_AT,
    updatedAt: SAVED_AT,
    metadata: {
      id: `meta-${over.id}`,
      source: "ai-capture",
      sourceType: "note",
      schemaVersion: "0.1",
      createdAt: SAVED_AT,
      updatedAt: SAVED_AT,
    },
    ...over,
  } as MemoryObject;
}

test("acceptance: pressing Save (note persisted, LLM not yet landed) already reflects in schedule", () => {
  const saved = note("12月28日は仕事納め");
  const items = deriveNoteScheduleItems(saved, TODAY);
  assert.equal(items.length, 1);
  assert.equal(items[0].date, "2026-12-28");
  assert.equal(items[0].precision, "day");
  assert.equal(items[0].summary, "仕事納め");
});

test("acceptance: day-only and fixed-word notes reflect deterministically", () => {
  assert.equal(deriveNoteScheduleItems(note("28日が仕事納め"), TODAY)[0]?.date, "2026-12-28");
  assert.equal(deriveNoteScheduleItems(note("明日、歯医者"), TODAY)[0]?.date, "2026-12-27");
  assert.equal(deriveNoteScheduleItems(note("明後日に帰省"), TODAY)[0]?.date, "2026-12-28");
  assert.equal(deriveNoteScheduleItems(note("来月28日に会う"), TODAY)[0]?.date, "2027-01-28");
  assert.equal(deriveNoteScheduleItems(note("1月5日は仕事始め"), TODAY)[0]?.date, "2027-01-05");
  assert.equal(deriveNoteScheduleItems(note("2027年1月5日は仕事始め"), TODAY)[0]?.date, "2027-01-05");
  const month = deriveNoteScheduleItems(note("来月、写真展"), TODAY)[0];
  assert.equal(month?.date, "2027-01");
  assert.equal(month?.precision, "month");
});

test("deterministic derivation is fail-closed on ambiguity", () => {
  for (const content of [
    "28日から30日まで休む",
    "12月28日か29日に会う",
    "去年の12月28日に会った",
    "先月の28日に会った",
    "13月40日に会う",
    "いつか会いたい",
    "3日間帰省する",
  ]) {
    assert.deepEqual(deriveNoteScheduleItems(note(content), TODAY), [], content);
  }
  assert.equal(parseUnambiguousNoteLineDate("28日と30日", TODAY), null);
});

test("past dates and memorize-OFF notes do not reflect", () => {
  assert.deepEqual(deriveNoteScheduleItems(note("12月20日に会った"), TODAY), []);
  const off = withNoteMemorize(note("12月28日は仕事納め"), false);
  assert.deepEqual(deriveNoteScheduleItems(off, TODAY), []);
});

test("note-origin Memory reaches schedule; landed Memory replaces the derived item without duplication", () => {
  const saved = note("12月28日は仕事納め");
  const landed = memory({
    id: "mem-1",
    sourceId: saved.id,
    summary: "仕事納め",
    eventTime: "2026-12-28",
    eventTimePrecision: "day",
  });
  const memoryItems = extractUpcomingSchedule([landed], TODAY);
  assert.equal(memoryItems.length, 1);
  assert.equal(memoryItems[0].date, "2026-12-28");
  const merged = mergeScheduleItems(memoryItems, deriveNoteScheduleItems(saved, TODAY), 20);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].memoryId, "mem-1");
});

test("saved-without-date landing keeps the derived schedule item", () => {
  const saved = note("12月28日は仕事納め");
  const landedNoDate = memory({ id: "mem-1", sourceId: saved.id, summary: "仕事納め" });
  const merged = mergeScheduleItems(
    extractUpcomingSchedule([landedNoDate], TODAY),
    deriveNoteScheduleItems(saved, TODAY),
    20
  );
  assert.equal(merged.length, 1);
  assert.equal(merged[0].date, "2026-12-28");
});

test("deterministic complement attaches eventTime only when unambiguous", () => {
  const saved = note("12月28日は仕事納め");
  const candidate = memory({ id: "mem-1", sourceId: saved.id, summary: "仕事納め" });
  assert.deepEqual(deterministicEventTimeComplement(saved, [candidate]), {
    memoryId: "mem-1",
    eventTime: "2026-12-28",
    eventTimePrecision: "day",
  });
  // 既に日付がある候補は上書きしない
  assert.equal(
    deterministicEventTimeComplement(saved, [
      memory({ id: "mem-1", summary: "仕事納め", eventTime: "2026-12-29", eventTimePrecision: "day" }),
    ]),
    null
  );
  // 複数候補で重なりが決まらない場合は付けない
  assert.equal(
    deterministicEventTimeComplement(saved, [
      memory({ id: "a", summary: "買い物" }),
      memory({ id: "b", summary: "散歩" }),
    ]),
    null
  );
  // 曖昧な本文には付けない
  assert.equal(deterministicEventTimeComplement(note("28日から30日まで休む"), [candidate]), null);
});

test("acceptance: killed-after-save note is picked up on next launch, bounded and without duplicates", () => {
  const now = new Date("2026-12-27T03:00:00.000Z");
  const uncaptured = note("12月28日は仕事納め", "n-uncaptured");
  const captured = withNoteCaptureState(note("12月29日は大掃除", "n-captured"), {
    capturedHash: noteContentHash("12月29日は大掃除"),
    currentMemoryIds: ["mem-dated"],
  });
  const capturedNoDate = withNoteCaptureState(note("12月30日は帰省", "n-no-date"), {
    capturedHash: noteContentHash("12月30日は帰省"),
    currentMemoryIds: ["mem-undated"],
  });
  const off = withNoteMemorize(note("12月31日は年越し", "n-off"), false);
  const memoriesById = new Map([
    ["mem-dated", memory({ id: "mem-dated", eventTime: "2026-12-29", eventTimePrecision: "day" })],
    ["mem-undated", memory({ id: "mem-undated" })],
  ]);
  const selected = selectNoteResumeCandidates([uncaptured, captured, capturedNoDate, off], {}, memoriesById, { now });
  assert.deepEqual(
    selected.map((c) => [c.sourceId, c.reason]),
    [
      ["n-uncaptured", "uncaptured"],
      ["n-no-date", "date-without-event-time"],
    ]
  );
});

test("resume selection respects failure cooldown, recency, deletion, and the per-sweep cap", () => {
  const now = new Date("2026-12-27T03:00:00.000Z");
  const failedRecently = note("12月28日は仕事納め", "n-failed");
  const attempts = {
    "n-failed": {
      hash: noteContentHash(failedRecently.content),
      attempts: 1,
      lastAttemptAt: "2026-12-27T02:30:00.000Z",
      lastResult: "failed" as const,
    },
  };
  assert.deepEqual(selectNoteResumeCandidates([failedRecently], attempts, new Map(), { now }), []);
  // クールダウンを過ぎれば再び対象（記録が無い＝殺された場合は即対象）
  const later = new Date("2026-12-27T05:00:00.000Z");
  assert.equal(selectNoteResumeCandidates([failedRecently], attempts, new Map(), { now: later }).length, 1);
  assert.equal(selectNoteResumeCandidates([failedRecently], {}, new Map(), { now }).length, 1);
  // 削除 overlay と古いメモは対象外
  assert.deepEqual(
    selectNoteResumeCandidates([failedRecently], {}, new Map(), { now, deletedIds: new Set(["n-failed"]) }),
    []
  );
  const old = createNoteSource("12月28日は仕事納め", "2026-11-01T03:00:00.000Z", "n-old");
  assert.deepEqual(selectNoteResumeCandidates([old], {}, new Map(), { now }), []);
  // 件数上限
  const many = Array.from({ length: 6 }, (_, i) => note(`12月2${i}日は予定${i}`, `n-${i}`));
  assert.equal(selectNoteResumeCandidates(many, {}, new Map(), { now }).length, NOTE_RESUME_MAX_PER_SWEEP);
});

test("diagnostic distinguishes reflecting / failed reason / saved-without-date / pending / captured", () => {
  const saved = note("12月28日は仕事納め");
  assert.equal(
    noteCaptureDiagnostic(saved, undefined, { reflecting: true, currentMemoriesHaveEventTime: false }).kind,
    "reflecting"
  );
  assert.equal(
    noteCaptureDiagnostic(saved, undefined, { reflecting: false, currentMemoriesHaveEventTime: false }).kind,
    "pending"
  );
  const failed = noteCaptureDiagnostic(
    saved,
    { hash: noteContentHash(saved.content), attempts: 1, lastAttemptAt: SAVED_AT, lastResult: "rate-limited" },
    { reflecting: false, currentMemoriesHaveEventTime: false }
  );
  assert.deepEqual(failed, { kind: "failed", reason: "rate-limited" });
  const landed = withNoteCaptureState(saved, {
    capturedHash: noteContentHash(saved.content),
    currentMemoryIds: ["mem-1"],
  });
  assert.equal(
    noteCaptureDiagnostic(landed, undefined, { reflecting: false, currentMemoriesHaveEventTime: false }).kind,
    "saved-without-date"
  );
  assert.equal(
    noteCaptureDiagnostic(landed, undefined, { reflecting: false, currentMemoriesHaveEventTime: true }).kind,
    "captured"
  );
  assert.equal(
    noteCaptureDiagnostic(withNoteMemorize(saved, false), undefined, {
      reflecting: false,
      currentMemoriesHaveEventTime: false,
    }).kind,
    "memorize-off"
  );
});

test("schedule item can be removed from schedule without deleting note or Memory, and does not reappear after formation", () => {
  const noteItems = deriveNoteScheduleItems(note("12月28日は仕事納め"), TODAY);
  const dismissed = [scheduleDismissalForItem(noteItems[0], noteItems, "vault-a")];
  assert.equal(filterDismissedScheduleItems(noteItems, dismissed, "vault-a").length, 0);
  const formed = extractUpcomingSchedule([
    memory({ id: "m1", sourceId: "note-1", summary: "仕事納めの日", eventTime: "2026-12-28", eventTimePrecision: "day" }),
  ], TODAY);
  assert.equal(formed.length, 1);
  assert.equal(filterDismissedScheduleItems(formed, dismissed, "vault-a").length, 0);
  assert.deepEqual(parseScheduleDismissals(JSON.stringify(dismissed)), dismissed);
  assert.deepEqual(parseScheduleDismissals("not json"), []);
});

test("relative date basis is content edit time, not capture completion; year-qualified months parse correctly", () => {
  const saved = note("明日、歯医者");
  const landed = { ...withNoteCaptureState(saved, { capturedHash: noteContentHash(saved.content), currentMemoryIds: [] }), updatedAt: "2026-12-28T00:00:00.000Z" };
  assert.equal(deriveNoteScheduleItems(landed, TODAY)[0]?.date, "2026-12-27");
  const edited = updateNoteSource(saved, "明後日、歯医者", "2026-12-27T03:00:00.000Z");
  assert.equal(deriveNoteScheduleItems(edited, "2026-12-27")[0]?.date, "2026-12-29");
  assert.equal(parseUnambiguousNoteLineDate("2028年1月は写真展", TODAY)?.date, "2028-01");
  assert.equal(parseUnambiguousNoteLineDate("来年12月は写真展", TODAY)?.date, "2027-12");
});

test("dismissal by origin hides paraphrased formed summary", () => {
  const noteItems = deriveNoteScheduleItems(note("明日、歯医者"), TODAY);
  const dismissed = [scheduleDismissalForItem(noteItems[0], noteItems, "vault-a")];
  const formed = extractUpcomingSchedule([
    memory({ id: "m2", sourceId: "note-1", summary: "歯科を受診する", eventTime: "2026-12-27", eventTimePrecision: "day" }),
  ], TODAY);
  assert.equal(filterDismissedScheduleItems(formed, dismissed, "vault-a").length, 0);
});

test("dismissing one of multiple same-date appointments in a note hides only that one; paraphrase dedupe by origin", () => {
  const items = deriveNoteScheduleItems(note("12月28日は歯医者\n12月28日は忘年会"), TODAY);
  assert.equal(items.length, 2);
  const kept = filterDismissedScheduleItems(items, [scheduleDismissalForItem(items[0], items, "vault-a")], "vault-a");
  assert.deepEqual(kept.map((i) => i.summary), ["忘年会"]);
  const formed = extractUpcomingSchedule([
    memory({ id: "m3", sourceId: "note-1", summary: "歯科を受診する", eventTime: "2026-12-27", eventTimePrecision: "day" }),
  ], TODAY);
  const merged = mergeScheduleItems(formed, deriveNoteScheduleItems(note("明日、歯医者"), TODAY), 20);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].summary, "歯科を受診する");
});

test("invalid qualified dates are rejected, never reinterpreted as shorter expressions", () => {
  assert.equal(parseUnambiguousNoteLineDate("来月30日は歯医者", "2027-01-26"), null);
  assert.equal(parseUnambiguousNoteLineDate("2027年2月29日は会議", "2027-02-26"), null);
  assert.equal(parseUnambiguousNoteLineDate("今年2月29日は会議", "2027-01-26"), null);
  assert.equal(parseUnambiguousNoteLineDate("2027年13月1日は会議", TODAY), null);
  assert.equal(parseUnambiguousNoteLineDate("2月30日は会議", TODAY), null);
  assert.equal(parseUnambiguousNoteLineDate("32日は会議", TODAY), null);
  // 有効な修飾日付は従来どおり
  assert.equal(parseUnambiguousNoteLineDate("来月28日は歯医者", "2027-01-26")?.date, "2027-02-28");
  assert.equal(parseUnambiguousNoteLineDate("2028年2月29日は会議", TODAY)?.date, "2028-02-29");
});

test("record-level will blocking is not bypassed by deterministic note derivation", () => {
  const items = deriveNoteScheduleItems(note("12月28日は歯医者\n12月29日は忘年会"), TODAY);
  assert.equal(items.length, 2);
  const blockedMemory = memory({ id: "blocked-1", sourceId: "note-1", summary: "歯科", eventTime: "2026-12-28", eventTimePrecision: "day" });
  const kept = filterWillBlockedNoteScheduleItems(items, [blockedMemory], new Set(["blocked-1"]));
  assert.deepEqual(kept.map((i) => i.summary), ["忘年会"]);
  // 日付なし遮断 Memory は対応を特定できないため全て止める（fail-closed）
  const dateless = memory({ id: "blocked-2", sourceId: "note-1", summary: "何か" });
  assert.equal(filterWillBlockedNoteScheduleItems(items, [dateless], new Set(["blocked-2"])).length, 0);
  // 由来メモ自体が遮断対象IDなら止める。無関係な遮断では止めない
  assert.equal(filterWillBlockedNoteScheduleItems(items, [], new Set(), new Set(["note-1"])).length, 0);
  assert.equal(filterWillBlockedNoteScheduleItems(items, [blockedMemory], new Set()).length, 2);
});

test("日付訂正後は旧日付のメモ由来項目を残さない", () => {
  const derived = deriveNoteScheduleItems(note("12月28日は歯医者"), TODAY);
  assert.equal(derived.length, 1);
  const corrected = extractUpcomingSchedule(
    [memory({ id: "m-corrected", sourceId: "note-1", summary: "歯医者", eventTime: "2026-12-29", eventTimePrecision: "day" })],
    TODAY
  );
  const merged = mergeScheduleItems(corrected, derived, 20);
  assert.deepEqual(merged.map((i) => i.date), ["2026-12-29"]);
});


test("identity is provenance-based: partial or exact text from another source never deletes a schedule", () => {
  const derived = deriveNoteScheduleItems(note("12月28日は会議", "note-a"), TODAY);
  const otherPartial = extractUpcomingSchedule([
    memory({ id: "other-1", sourceId: "note-b", summary: "営業会議", eventTime: "2026-12-29", eventTimePrecision: "day" }),
  ], TODAY);
  assert.deepEqual(new Set(mergeScheduleItems(otherPartial, derived, 20).map((i) => i.summary)), new Set(["営業会議", "会議"]));
  const otherExact = extractUpcomingSchedule([
    memory({ id: "other-2", sourceId: "note-b", summary: "会議", eventTime: "2026-12-28", eventTimePrecision: "day" }),
  ], TODAY);
  assert.equal(mergeScheduleItems(otherExact, derived, 20).length, 2);
  const sameDayName = extractUpcomingSchedule([
    memory({ id: "a", sourceId: "note-a", summary: "会議", eventTime: "2026-12-28", eventTimePrecision: "day" }),
    memory({ id: "b", sourceId: "note-b", summary: "会議", eventTime: "2026-12-28", eventTimePrecision: "day" }),
  ], TODAY);
  assert.equal(sameDayName.length, 2);
});

test("multiple schedules in one memo are maintained; exact provenance pairs replace only their target", () => {
  const saved = note("12月28日は歯医者\n12月29日は忘年会");
  const derived = deriveNoteScheduleItems(saved, TODAY);
  assert.equal(derived.length, 2);
  const formedOne = extractUpcomingSchedule([
    memory({ id: "m-dentist", sourceId: saved.id, summary: "歯医者", eventTime: "2026-12-28", eventTimePrecision: "day" }),
  ], TODAY);
  assert.deepEqual(mergeScheduleItems(formedOne, derived, 20).map((i) => i.summary).sort(), ["忘年会", "歯医者"]);
  const correctedOne = extractUpcomingSchedule([
    memory({ id: "m-dentist-2", sourceId: saved.id, summary: "歯医者", eventTime: "2026-12-30", eventTimePrecision: "day" }),
  ], TODAY);
  assert.deepEqual(
    mergeScheduleItems(correctedOne, derived, 20).map((i) => `${i.date}:${i.summary}`).sort(),
    ["2026-12-29:忘年会", "2026-12-30:歯医者"]
  );
});

test("dismissal is limited to target Vault and identity, survives formation/retry, and blocks auto-delivery", () => {
  const saved = note("12月28日は仕事納め", "note-a");
  const derived = deriveNoteScheduleItems(saved, TODAY);
  const dismissal = scheduleDismissalForItem(derived[0], derived, "vault-a");
  const formedMemory = memory({ id: "m-formed", sourceId: "note-a", summary: "仕事納めの日", eventTime: "2026-12-28", eventTimePrecision: "day" });
  const formed = extractUpcomingSchedule([formedMemory], TODAY);
  assert.equal(filterDismissedScheduleItems(formed, [dismissal], "vault-a").length, 0);
  assert.equal(filterDismissedScheduleItems(formed, [dismissal], "vault-a").length, 0); // retry/re-formation
  assert.equal(filterDismissedScheduleItems(formed, [dismissal], "vault-b").length, 1); // Vault switch
  const otherSame = extractUpcomingSchedule([
    memory({ id: "m-other", sourceId: "note-b", summary: "仕事納め", eventTime: "2026-12-28", eventTimePrecision: "day" }),
  ], TODAY);
  assert.equal(filterDismissedScheduleItems(otherSame, [dismissal], "vault-a").length, 1);
  assert.equal(buildScheduleContext([formedMemory], TODAY, { dismissals: [dismissal], vaultId: "vault-a" }), null);
  assert.equal(buildScheduleContext([formedMemory], TODAY, { dismissals: [dismissal], vaultId: "vault-b" })?.items.length, 1);
  // persisted dismissal survives leave/restart (serialize -> parse)
  const restored = parseScheduleDismissals(JSON.stringify([dismissal]));
  assert.equal(filterDismissedScheduleItems(formed, restored, "vault-a").length, 0);
});

test("immediate reflection only for clear future events: negation, question, past, ambiguous are delegated to AI formation", () => {
  for (const content of [
    "12月28日は仕事納めじゃない",
    "12月28日は仕事納め？",
    "12月28日に仕事納めだった",
    "12月28日はたぶん仕事納め",
    "12月28日は仕事納めかもしれない",
    "12月28日は仕事納めしたい",
    "12月28日は歯医者に行きたい",
    "12月28日は友人に会いたい",
    "12月28日",
  ]) {
    assert.deepEqual(deriveNoteScheduleItems(note(content), TODAY), [], content);
  }
  assert.equal(deriveNoteScheduleItems(note("12月28日は仕事納め"), TODAY).length, 1);
});


test("dismissing one dated occurrence does not hide another date with the same summary", () => {
  const items = deriveNoteScheduleItems(note("12月28日は歯医者\n12月29日は歯医者"), TODAY);
  assert.equal(items.length, 2);
  const kept = filterDismissedScheduleItems(items, [scheduleDismissalForItem(items[0], items, "vault-a")], "vault-a");
  assert.deepEqual(kept.map((i) => i.date), ["2026-12-29"]);
});
