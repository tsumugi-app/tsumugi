import test from "node:test";
import assert from "node:assert/strict";
import { joinInFlight, waitUntilIdle } from "./waitUntilIdle";

test("waitUntilIdle: 既にidleなら待たずに即座に返る", async () => {
  let slept = 0;
  assert.equal(await waitUntilIdle(() => true, () => false, { sleep: async () => { slept += 1; } }), "idle");
  assert.equal(slept, 0);
});

test("waitUntilIdle: 作業中は短い間隔で再確認し、終わった時点で返る", async () => {
  let busy = 3;
  let slept = 0;
  assert.equal(await waitUntilIdle(() => --busy <= 0, () => false, { pollMs: 10, sleep: async () => { slept += 1; } }), "idle");
  assert.equal(slept, 2);
});

test("waitUntilIdle: 終わらなければ上限でtimeout、取り消されれば直ちにcancelled", async () => {
  assert.equal(await waitUntilIdle(() => false, () => false, { pollMs: 10, maxWaitMs: 50, sleep: async () => {} }), "timeout");
  assert.equal(await waitUntilIdle(() => false, () => true, { sleep: async () => {} }), "cancelled");
});

test("waitUntilIdleOrGenerationChange: 世代が変わらなければ、解放された時点でidle", async () => {
  const { waitUntilIdleOrGenerationChange } = await import("./waitUntilIdle");
  let idleAfter = 3;
  const generation = 7;
  const result = await waitUntilIdleOrGenerationChange(() => --idleAfter <= 0, () => generation, { pollMs: 10, sleep: async () => {} });
  assert.equal(result, "idle");
});

test("waitUntilIdleOrGenerationChange: 待機中に世代が進んだらcancelled（上限まで待ち続けない）", async () => {
  const { waitUntilIdleOrGenerationChange } = await import("./waitUntilIdle");
  let generation = 3;
  let sleeps = 0;
  const result = await waitUntilIdleOrGenerationChange(
    () => false, // 解放されない
    () => generation,
    { pollMs: 10, maxWaitMs: 60_000, sleep: async () => { sleeps += 1; if (sleeps === 1) generation = 4; } }
  );
  assert.equal(result, "cancelled");
  assert.equal(sleeps, 1, "世代の変化を検出した時点で待機を打ち切る");
});

test("waitUntilIdleOrGenerationChange: 世代は待機開始時点の値で判定する（開始前の変化は取り消しにならない）", async () => {
  const { waitUntilIdleOrGenerationChange } = await import("./waitUntilIdle");
  const generation = 11; // 待機開始前に既に進んでいる世代
  const result = await waitUntilIdleOrGenerationChange(() => true, () => generation, { sleep: async () => {} });
  assert.equal(result, "idle");
});

test("joinInFlight: 実行中の操作へ合流し、押し直しで二重実行・無言消失にならない。完了後は次回が新しく始まる", async () => {
  const slot: { current: Promise<string> | null } = { current: null };
  let runs = 0;
  let release!: (value: string) => void;
  const first = joinInFlight(slot, () => { runs += 1; return new Promise<string>((resolve) => { release = resolve; }); });
  const second = joinInFlight(slot, async () => { runs += 1; return "second"; });
  assert.equal(second, first, "a press while a check is running joins that check");
  assert.equal(runs, 1, "the competing run never starts");
  release("done");
  assert.equal(await first, "done");
  assert.equal(await second, "done", "both presses observe the same result");
  const third = joinInFlight(slot, async () => { runs += 1; return "fresh"; });
  assert.equal(await third, "fresh", "after settling, the next press starts a fresh run");
  assert.equal(runs, 2);
});

test("joinInFlight: 失敗で終わっても枠は空き、次回は再試行できる", async () => {
  const slot: { current: Promise<string> | null } = { current: null };
  await assert.rejects(joinInFlight(slot, async () => { throw new Error("fic"); }), /fic/);
  assert.equal(await joinInFlight(slot, async () => "recovered"), "recovered");
});
