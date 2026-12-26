import assert from "node:assert/strict";
import { test } from "node:test";
import { finalizeEventTimeForMemory, hasExplicitDateExpression } from "./captureEventTime";

// 発言時刻はUTC。JST日付が意図どおりになるよう03:00Z（JST正午）を使う。
function turn(content: string, jstDate: string) {
  return { role: "user", content, timestamp: `${jstDate}T03:00:00.000Z` };
}

function finalize(content: string, jstDate: string, eventTime: string) {
  return finalizeEventTimeForMemory(
    { summary: "仕事納め", eventTimeSource: "none", eventTime, eventTimePrecision: "day" },
    [turn(content, jstDate)]
  );
}

test("day-only: 12月26日に述べた「28日」は同月28日になる", () => {
  const result = finalize("自分は28日が仕事納め", "2026-12-26", "2026-12-28");
  assert.equal(result.eventTime, "2026-12-28");
  assert.equal(result.eventTimePrecision, "day");
});

test("day-only: LLMの年月がずれていても発言日から決定的に補う", () => {
  const result = finalize("自分は28日が仕事納め", "2026-12-26", "2027-03-28");
  assert.equal(result.eventTime, "2026-12-28");
});

test("day-only: 12月30日に述べた「2日」は翌年1月2日になる", () => {
  const result = finalize("2日に帰省する", "2026-12-30", "2026-12-02");
  assert.equal(result.eventTime, "2027-01-02");
});

test("day-only: 1月2日に述べた「28日」は前年12月28日になる", () => {
  const result = finalize("28日が仕事納めだった", "2027-01-02", "2027-01-28");
  assert.equal(result.eventTime, "2026-12-28");
});

test("day-only: 年月修飾がある文では月を推測しない", () => {
  for (const content of ["来月の28日が仕事納め", "去年の28日に会った"]) {
    const result = finalize(content, "2026-12-26", "2026-12-28");
    assert.equal(result.eventTime, undefined, content);
  }
});

test("day-only: 月が明示されていればその月を使う", () => {
  assert.equal(finalize("12月の28日が仕事納め", "2026-12-26", "2026-12-28").eventTime, "2026-12-28");
  assert.equal(finalize("1月の28日に会う", "2026-12-26", "2026-12-28").eventTime, "2027-01-28");
});

test("day-only: 競合する日付が同じ文にある場合は付けない", () => {
  const result = finalize("28日から30日まで休む", "2026-12-26", "2026-12-28");
  assert.equal(result.eventTime, undefined);
});

test("day-only: 期間表現（3日間）は競合日付として扱わない", () => {
  const result = finalize("28日から3日間帰省する", "2026-12-26", "2026-12-28");
  assert.equal(result.eventTime, "2026-12-28");
});

test("day-only: 改行で分かれた予定同士は競合しない", () => {
  const content = "28日に仕事納め\n30日に帰省する";
  assert.equal(finalize(content, "2026-12-26", "2026-12-28").eventTime, "2026-12-28");
  assert.equal(finalize(content, "2026-12-26", "2026-12-30").eventTime, "2026-12-30");
});

test("day-only: 全角の感嘆符で分かれた予定同士は競合しない", () => {
  const content = "28日に仕事納め！30日に帰省する";
  assert.equal(finalize(content, "2026-12-26", "2026-12-28").eventTime, "2026-12-28");
  assert.equal(finalize(content, "2026-12-26", "2026-12-30").eventTime, "2026-12-30");
});

test("day-only: 発言に無い日は付けない", () => {
  const result = finalize("仕事納めが近い", "2026-12-26", "2026-12-28");
  assert.equal(result.eventTime, undefined);
});

test("day-only: 根拠発言の日が割れる場合は付けない", () => {
  const result = finalizeEventTimeForMemory(
    { summary: "仕事納め", eventTimeSource: "none", eventTime: "2026-12-28", eventTimePrecision: "day" },
    [turn("28日が仕事納め", "2026-12-26"), turn("28日だよ", "2026-11-20")]
  );
  assert.equal(result.eventTime, undefined);
});

test("month-day: 既存の年なし月日は従来どおり解決する", () => {
  const result = finalize("12月28日は仕事納め", "2026-12-26", "2026-12-28");
  assert.equal(result.eventTime, "2026-12-28");
});

test("hasExplicitDateExpression: 日付表現のあるメモを検出する", () => {
  assert.equal(hasExplicitDateExpression("12月28日は仕事納め"), true);
  assert.equal(hasExplicitDateExpression("28日が仕事納め"), true);
  assert.equal(hasExplicitDateExpression("明日カフェに行く"), true);
  assert.equal(hasExplicitDateExpression("来月写真展がある"), true);
  assert.equal(hasExplicitDateExpression("今日は疲れた"), true);
  assert.equal(hasExplicitDateExpression("3日間休みたい"), false);
  assert.equal(hasExplicitDateExpression("なんとなく疲れた"), false);
  assert.equal(hasExplicitDateExpression(""), false);
});
