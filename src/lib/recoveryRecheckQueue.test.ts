import assert from "node:assert/strict";
import test from "node:test";
import { RecoveryRecheckQueue } from "./recoveryRecheckQueue";

test("確認が実行中でなければ即実行する", () => {
  const queue = new RecoveryRecheckQueue();
  assert.equal(queue.request(null, 1), "run");
  assert.equal(queue.request(2, 1), "run");
  assert.equal(queue.queued, false);
});

test("確認実行中の押下は待ちに入り、終了直後に1回だけ走る", () => {
  const queue = new RecoveryRecheckQueue();
  assert.equal(queue.request(1, 1), "queued");
  assert.equal(queue.queued, true);
  assert.equal(queue.take(1, 1), true);
  assert.equal(queue.queued, false);
  assert.equal(queue.take(1, 1), false);
});

test("連打は1回にまとまる", () => {
  const queue = new RecoveryRecheckQueue();
  queue.request(1, 1);
  queue.request(1, 1);
  queue.request(1, 1);
  assert.equal(queue.take(1, 1), true);
  assert.equal(queue.take(1, 1), false);
});

test("保存先が切り替わったら古い待ちは捨てる", () => {
  const queue = new RecoveryRecheckQueue();
  queue.request(1, 1);
  assert.equal(queue.take(1, 2), false);
  assert.equal(queue.queued, false);
});
