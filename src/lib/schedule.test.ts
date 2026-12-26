import assert from "node:assert/strict";
import { test } from "node:test";
import { buildScheduleContext, extractUpcomingSchedule, sanitizeScheduleContext, scheduleDateLabel, scheduleDisplaySummary } from "./schedule";
import type { MemoryObject } from "./types";

const TODAY = "2026-12-24";

function mem(over: Partial<MemoryObject> & { id: string }): MemoryObject {
  return {
    date: "2026-12-20T03:00:00.000Z",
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
    createdAt: "2026-12-20T03:00:00.000Z",
    updatedAt: "2026-12-20T03:00:00.000Z",
    metadata: { id: `meta-${over.id}`, source: "ai-capture", schemaVersion: "0.1", createdAt: "2026-12-20T03:00:00.000Z", updatedAt: "2026-12-20T03:00:00.000Z" },
    ...over,
  } as MemoryObject;
}

test("schedule: future day/month promises are listed in date order; past and year precision are excluded", () => {
  const items = extractUpcomingSchedule(
    [
      mem({ id: "a", summary: "衣装合わせ", eventTime: "2026-12-30", eventTimePrecision: "day" }),
      mem({ id: "b", summary: "今日の打ち合わせ", eventTime: "2026-12-24", eventTimePrecision: "day" }),
      mem({ id: "c", summary: "昨日の出来事", eventTime: "2026-12-23", eventTimePrecision: "day" }),
      mem({ id: "d", summary: "来月の写真展", eventTime: "2027-01", eventTimePrecision: "month" }),
      mem({ id: "e", summary: "今年の目標", eventTime: "2027", eventTimePrecision: "year" }),
      mem({ id: "f", summary: "日付なしの話" }),
      mem({ id: "g", summary: "今月の予定", eventTime: "2026-12", eventTimePrecision: "month" }),
      mem({ id: "h", summary: "先月の予定", eventTime: "2026-11", eventTimePrecision: "month" }),
    ],
    TODAY
  );
  assert.deepEqual(
    items.map((i) => i.memoryId),
    ["b", "a", "g", "d"]
  );
});

test("schedule: a corrected promise (same source and summary, newer statement) replaces the old date", () => {
  const items = extractUpcomingSchedule(
    [
      mem({ id: "old", sourceId: "note-1", summary: "衣装合わせ", eventTime: "2026-12-28", eventTimePrecision: "day", statedAt: "2026-12-20T03:00:00.000Z" }),
      mem({ id: "new", sourceId: "note-1", summary: "衣装合わせ", eventTime: "2026-12-30", eventTimePrecision: "day", statedAt: "2026-12-22T03:00:00.000Z" }),
    ],
    TODAY
  );
  assert.equal(items.length, 1);
  assert.equal(items[0].date, "2026-12-30");
});

test("schedule: a correction into the past removes the older future promise", () => {
  const items = extractUpcomingSchedule(
    [
      mem({ id: "old", sourceId: "note-1", summary: "衣装合わせ", eventTime: "2026-12-28", eventTimePrecision: "day", statedAt: "2026-12-20T03:00:00.000Z" }),
      mem({ id: "new", sourceId: "note-1", summary: "衣装合わせ", eventTime: "2026-12-22", eventTimePrecision: "day", statedAt: "2026-12-23T03:00:00.000Z" }),
    ],
    TODAY
  );
  assert.deepEqual(items, []);
  assert.equal(
    buildScheduleContext(
      [
        mem({ id: "old", sourceId: "note-1", summary: "衣装合わせ", eventTime: "2026-12-28", eventTimePrecision: "day", statedAt: "2026-12-20T03:00:00.000Z" }),
        mem({ id: "new", sourceId: "note-1", summary: "衣装合わせ", eventTime: "2026-12-22", eventTimePrecision: "day", statedAt: "2026-12-23T03:00:00.000Z" }),
      ],
      TODAY
    ),
    null
  );
});

test("schedule: system-generated reflections and excluded (will-blocked) memories do not appear", () => {
  const reflection = mem({ id: "r", summary: "振り返りの中の予定", eventTime: "2026-12-30", eventTimePrecision: "day" });
  reflection.metadata = { ...reflection.metadata, source: "system-generated" };
  const blocked = mem({ id: "x", summary: "覚えなくていい予定", eventTime: "2026-12-25", eventTimePrecision: "day" });
  const items = extractUpcomingSchedule([reflection, blocked], TODAY, {
    excludeMemory: (m) => m.id === "x",
  });
  assert.deepEqual(items, []);
});

test("schedule context: only near promises (14 days) are delivered, capped at 5", () => {
  const memories = [
    mem({ id: "near", summary: "明日の約束", eventTime: "2026-12-25", eventTimePrecision: "day" }),
    mem({ id: "edge", summary: "2週間後の約束", eventTime: "2027-01-07", eventTimePrecision: "day" }),
    mem({ id: "far", summary: "来月の約束", eventTime: "2027-02-01", eventTimePrecision: "day" }),
    mem({ id: "month", summary: "1月の写真展", eventTime: "2027-01", eventTimePrecision: "month" }),
  ];
  const ctx = buildScheduleContext(memories, TODAY);
  assert.deepEqual(
    ctx?.items.map((i) => i.summary),
    ["明日の約束", "2週間後の約束", "1月の写真展"]
  );
  assert.equal(buildScheduleContext([memories[2]], TODAY), null);
});

test("schedule sanitize: invalid entries are dropped, summaries are capped", () => {
  const ctx = sanitizeScheduleContext({
    items: [
      { date: "2026-12-30", precision: "day", summary: "衣装合わせ" },
      { date: "2026-02-30", precision: "day", summary: "存在しない日" },
      { date: "2027-01", precision: "month", summary: "写真展" },
      { date: "2027", precision: "year", summary: "年精度" },
      { date: "2026-12-31", precision: "day", summary: "  " },
      "junk",
    ],
  });
  assert.deepEqual(
    ctx?.items.map((i) => i.summary),
    ["衣装合わせ", "写真展"]
  );
  assert.equal(sanitizeScheduleContext(null), null);
  assert.equal(sanitizeScheduleContext({ items: "x" }), null);
});

test("schedule label: same year omits the year, month precision has no day", () => {
  assert.equal(scheduleDateLabel({ date: "2026-12-30", precision: "day" }, TODAY), "12月30日（水）");
  assert.equal(scheduleDateLabel({ date: "2027-01-05", precision: "day" }, TODAY), "2027年1月5日（火）");
  assert.equal(scheduleDateLabel({ date: "2027-01", precision: "month" }, TODAY), "2027年1月");
  assert.equal(scheduleDateLabel({ date: "2026-12", precision: "month" }, TODAY), "12月");
});


test("schedule: same day and same name from separate sources are separate schedules", () => {
  const items = extractUpcomingSchedule(
    [
      mem({ id: "a", sourceId: "note-a", summary: "会議", eventTime: "2026-12-28", eventTimePrecision: "day" }),
      mem({ id: "b", sourceId: "note-b", summary: "会議", eventTime: "2026-12-28", eventTimePrecision: "day" }),
      mem({ id: "c", sourceId: "note-c", summary: "営業会議", eventTime: "2026-12-29", eventTimePrecision: "day" }),
    ],
    TODAY
  );
  assert.equal(items.length, 3);
});

test("schedule display summary strips only a leading date matching the row date", () => {
  const day = { date: "2026-12-28", precision: "day" as const };
  assert.equal(scheduleDisplaySummary({ ...day, summary: "12月28日は仕事納め" }, "2026-12-26"), "仕事納め");
  assert.equal(scheduleDisplaySummary({ date: "2026-12-29", precision: "day", summary: "12月29日にお義父さんのところへ行く予定" }, "2026-12-26"), "お義父さんのところへ行く予定");
  assert.equal(scheduleDisplaySummary({ ...day, summary: "2026年12月28日（月）仕事納め" }, "2026-12-26"), "仕事納め");
  assert.equal(scheduleDisplaySummary({ ...day, summary: "28日は仕事納め" }, "2026-12-26"), "仕事納め");
  assert.equal(scheduleDisplaySummary({ date: "2026-12-27", precision: "day", summary: "明日は仕事納め" }, "2026-12-26"), "仕事納め");
  assert.equal(scheduleDisplaySummary({ ...day, summary: "12月29日は仕事納め" }, "2026-12-26"), "12月29日は仕事納め");
  assert.equal(scheduleDisplaySummary({ ...day, summary: "12月28日は" }, "2026-12-26"), "12月28日は");
  assert.equal(scheduleDisplaySummary({ date: "2027-01", precision: "month", summary: "2027年1月に写真展" }, "2026-12-26"), "写真展");
  assert.equal(scheduleDisplaySummary({ ...day, summary: "28日間の海外旅行に出発" }, "2026-12-26"), "28日間の海外旅行に出発");
  assert.equal(scheduleDisplaySummary({ date: "2026-12-27", precision: "day", summary: "明日香さんと打ち合わせ" }, "2026-12-26"), "明日香さんと打ち合わせ");
});
