import assert from "node:assert/strict";
import test from "node:test";
import { withConversationReflection } from "./conversationLocks";

// Node has no Web Locks, so these exercise the in-tab queue fallback that
// withConversationReflection uses when navigator.locks is unavailable.
// (In the browser the same exclusion is a Web Lock; the entry-merge E2E
// covers the end-generation vs history-retry overlap there.)

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

test("reflection exclusion: the same conversation never runs twice at once, in order", async () => {
  const events: string[] = [];
  let releaseFirst!: () => void;
  const gate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const first = withConversationReflection("conv-a", async () => {
    events.push("first-start");
    await gate;
    events.push("first-end");
    return "first";
  });
  const second = withConversationReflection("conv-a", async () => {
    events.push("second-start");
    return "second";
  });
  await tick();
  assert.deepEqual(events, ["first-start"], "the second run waits while the first is generating");
  releaseFirst();
  assert.equal(await first, "first");
  assert.equal(await second, "second");
  assert.deepEqual(events, ["first-start", "first-end", "second-start"]);
});

test("reflection exclusion: different conversations do not block each other", async () => {
  let releaseFirst!: () => void;
  const gate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const first = withConversationReflection("conv-a", async () => { await gate; return "a"; });
  const other = withConversationReflection("conv-b", async () => "b");
  assert.equal(await other, "b", "another conversation proceeds while conv-a is held");
  releaseFirst();
  assert.equal(await first, "a");
});

test("reflection exclusion: a failure releases the queue for the next run", async () => {
  await assert.rejects(
    withConversationReflection("conv-a", async () => { throw new Error("fictional failure"); }),
    /fictional failure/
  );
  assert.equal(await withConversationReflection("conv-a", async () => "recovered"), "recovered");
});
