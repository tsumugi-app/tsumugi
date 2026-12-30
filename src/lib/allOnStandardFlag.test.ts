/**
 * 全部オン標準化（2026-12-30）：materialSelection / memoryGraph / memorySynthesis は既定ON。
 * ?x=0 を一度開くとこのブラウザではOFFが保存され、?x=1 で戻る（Memory Timelineと同じ形）。旧保存値 "1" はONのまま。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { materialSelectionEnabled, MATERIAL_SELECTION_FLAG_KEY } from "./materialSelectionFlag";
import { memoryGraphEnabled, MEMORY_GRAPH_FLAG_KEY } from "./memoryGraphFlag";
import { memorySynthesisEnabled, MEMORY_SYNTHESIS_FLAG_KEY } from "./memorySynthesisFlag";

const FLAGS = [
  { param: "materialSelection", key: MATERIAL_SELECTION_FLAG_KEY, enabled: materialSelectionEnabled },
  { param: "memoryGraph", key: MEMORY_GRAPH_FLAG_KEY, enabled: memoryGraphEnabled },
  { param: "memorySynthesis", key: MEMORY_SYNTHESIS_FLAG_KEY, enabled: memorySynthesisEnabled },
];

function fakeWindow(search: string, store: Map<string, string>, throws = false) {
  const localStorage = {
    getItem: (k: string) => { if (throws) throw new Error("blocked"); return store.get(k) ?? null; },
    setItem: (k: string, v: string) => { if (throws) throw new Error("blocked"); store.set(k, v); },
    removeItem: (k: string) => { if (throws) throw new Error("blocked"); store.delete(k); },
  };
  (globalThis as unknown as { window: unknown }).window = { location: { search }, localStorage };
}

for (const { param, key, enabled } of FLAGS) {
  test(`${param}: ON by default, ?${param}=0 opts this browser out until ?${param}=1`, () => {
    const store = new Map<string, string>();
    fakeWindow("", store);
    assert.equal(enabled(), true, "default ON");
    fakeWindow(`?${param}=1`, store);
    assert.equal(enabled(), true, "legacy all-on URL still ON");
    fakeWindow(`?${param}=0`, store);
    assert.equal(enabled(), false, "opt-out");
    assert.equal(store.get(key), "0");
    fakeWindow("", store);
    assert.equal(enabled(), false, "opt-out persists without the parameter");
    fakeWindow(`?${param}=1`, store);
    assert.equal(enabled(), true, "back on");
    fakeWindow("", store);
    assert.equal(enabled(), true);
  });

  test(`${param}: a stored legacy "1" stays ON; storage failure falls back to ON / URL`, () => {
    const store = new Map([[key, "1"]]);
    fakeWindow("", store);
    assert.equal(enabled(), true);
    fakeWindow(`?${param}=0`, new Map(), true);
    assert.equal(enabled(), false, "URL decides this load even if storage throws");
    fakeWindow("", new Map(), true);
    assert.equal(enabled(), true, "default ON when storage unavailable");
    delete (globalThis as { window?: unknown }).window;
    assert.equal(enabled(), true, "no window: default ON");
  });
}
