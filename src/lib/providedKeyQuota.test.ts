import assert from "node:assert/strict";
import test from "node:test";
import {
  checkProvidedKeyQuota,
  decideTrial,
  hashIdentity,
  jstDateKey,
  normalizeInviteCode,
  quotaKvConfigured,
  usesProvidedKey,
  verifyInviteCode,
  QUOTA_EXCEEDED_MESSAGE,
  TRIAL_DAYS,
  TRIAL_TURN_LIMIT,
} from "./providedKeyQuota";

const NOW = Date.UTC(2026, 11, 20, 0, 0, 0);

test("上限到達: 50ターンで会話を止め、背景形成は止めない", () => {
  const state = { firstSeenAt: NOW, turns: TRIAL_TURN_LIMIT };
  assert.deepEqual(decideTrial(state, NOW, "conversation"), { allowed: false, reason: "turns" });
  assert.equal(decideTrial(state, NOW, "background").allowed, true);
  assert.equal(decideTrial({ firstSeenAt: NOW, turns: TRIAL_TURN_LIMIT - 1 }, NOW, "conversation").allowed, true);
});

test("期限切れ: 初回から14日を超えたら会話も背景も止める", () => {
  const state = { firstSeenAt: NOW, turns: 3 };
  const later = NOW + TRIAL_DAYS * 24 * 60 * 60 * 1000 + 1;
  assert.deepEqual(decideTrial(state, later, "conversation"), { allowed: false, reason: "expired" });
  assert.deepEqual(decideTrial(state, later, "background"), { allowed: false, reason: "expired" });
  assert.equal(decideTrial(state, NOW + TRIAL_DAYS * 24 * 60 * 60 * 1000, "conversation").allowed, true);
});

test("自分のキー・自動処理は上限対象外", () => {
  const own = new Request("http://localhost/api/chat", { headers: { "X-OpenAI-Api-Key": "sk-test" } });
  assert.equal(usesProvidedKey(own, "openai"), false);
  const auto = new Request("http://localhost/api/capture", { headers: { "X-Tsumugi-User-Key-Only": "1" } });
  assert.equal(usesProvidedKey(auto, "openai"), false);
  const provided = new Request("http://localhost/api/chat", { headers: { "X-Tsumugi-Anon-Device": "device-1" } });
  assert.equal(usesProvidedKey(provided, "openai"), true);
});

test("KV未設定時は従来動作（上限なし）", async () => {
  assert.equal(quotaKvConfigured(), false);
  const req = new Request("http://localhost/api/chat", {
    method: "POST",
    headers: { "X-Tsumugi-Anon-Device": "device-1", "content-length": "100" },
  });
  const result = await checkProvidedKeyQuota(req, "openai", "conversation", "chat");
  assert.equal(result.provided, true);
  assert.equal(result.response, null);
});

test("入力上限はKV未設定でも提供キー要求に効く", async () => {
  const req = new Request("http://localhost/api/chat", {
    method: "POST",
    headers: { "content-length": String(1024 * 1024) },
  });
  const result = await checkProvidedKeyQuota(req, "openai", "conversation", "chat");
  assert.equal(result.response?.status, 413);
  const own = new Request("http://localhost/api/chat", {
    method: "POST",
    headers: { "X-OpenAI-Api-Key": "sk-test", "content-length": String(1024 * 1024) },
  });
  assert.equal((await checkProvidedKeyQuota(own, "openai", "conversation", "chat")).response, null);
});

test("案内文とハッシュ・日付キー", () => {
  assert.match(QUOTA_EXCEEDED_MESSAGE, /記録はそのまま残っています/);
  assert.match(QUOTA_EXCEEDED_MESSAGE, /自分のAPIキーを設定/);
  assert.equal(hashIdentity("anon:x"), hashIdentity("anon:x"));
  assert.notEqual(hashIdentity("anon:x"), hashIdentity("anon:y"));
  assert.equal(jstDateKey(Date.UTC(2026, 11, 20, 16, 0, 0)), "2026-12-21");
});

/** KV（Upstash REST pipeline）の簡易スタブ。trialは使い切り・期限切れ状態を返す。 */
function stubKv(trial: { first: number; turns: number }, seen?: (string | number)[][]) {
  const counters = new Map<string, number>();
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
    const commands = JSON.parse(init?.body ?? "[]") as (string | number)[][];
    seen?.push(...commands);
    const results = commands.map(([cmd, key, , amount]) => {
      if (cmd === "HGETALL") return ["first", String(trial.first), "turns", String(trial.turns)];
      if (cmd === "INCR") {
        const next = (counters.get(String(key)) ?? 0) + 1;
        counters.set(String(key), next);
        return next;
      }
      if (cmd === "HINCRBY") {
        trial.turns += Number(amount) || 0;
        return trial.turns;
      }
      return 1;
    });
    return { ok: true, json: async () => results.map((result) => ({ result })) };
  }) as typeof fetch;
  return () => { globalThis.fetch = original; };
}

function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
  const saved = new Map(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return fn().finally(() => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

const INVITE_ENV = {
  TSUMUGI_INVITE_CODES: "FRIEND-2026-ABCD1234, OLD-CODE-9999:2020-01-01, FUTURE-CODE-7777:2999-12-31",
};

test("招待コード照合: 有効・無効・期限切れ・正規化", async () => {
  await withEnv(INVITE_ENV, async () => {
    assert.equal(verifyInviteCode("FRIEND-2026-ABCD1234", NOW), "valid");
    assert.equal(verifyInviteCode(" friend2026abcd1234 ", NOW), "valid");
    assert.equal(verifyInviteCode("FUTURE-CODE-7777", NOW), "valid");
    assert.equal(verifyInviteCode("OLD-CODE-9999", NOW), "expired");
    assert.equal(verifyInviteCode("WRONG-CODE-0000", NOW), "invalid");
    assert.equal(verifyInviteCode("", NOW), "none");
    assert.equal(verifyInviteCode(null, NOW), "none");
    assert.equal(normalizeInviteCode(" ab-cd 12 "), "ABCD12");
  });
  await withEnv({ TSUMUGI_INVITE_CODES: undefined }, async () => {
    assert.equal(verifyInviteCode("FRIEND-2026-ABCD1234", NOW), "invalid");
  });
});

test("有効な招待コードは使い切り・期限切れでも会話と背景を通す", async () => {
  const restore = stubKv({ first: NOW - (TRIAL_DAYS + 1) * 24 * 60 * 60 * 1000, turns: TRIAL_TURN_LIMIT });
  try {
    await withEnv({ ...INVITE_ENV, UPSTASH_REDIS_REST_URL: "https://kv.example", UPSTASH_REDIS_REST_TOKEN: "t" }, async () => {
      const headers = { "X-Tsumugi-Anon-Device": "device-1", "X-Tsumugi-Invite-Code": "FRIEND-2026-ABCD1234", "content-length": "100" };
      const chat = await checkProvidedKeyQuota(new Request("http://localhost/api/chat", { method: "POST", headers }), "openai", "conversation", "chat");
      assert.equal(chat.response, null);
      const bg = await checkProvidedKeyQuota(new Request("http://localhost/api/capture", { method: "POST", headers }), "openai", "background", "capture");
      assert.equal(bg.response, null);
    });
  } finally {
    restore();
  }
});

test("無効・期限切れの招待コードは体験上限に倒れ、使い切り後に入力すれば再開できる", async () => {
  const restore = stubKv({ first: Date.now(), turns: TRIAL_TURN_LIMIT });
  try {
    await withEnv({ ...INVITE_ENV, UPSTASH_REDIS_REST_URL: "https://kv.example", UPSTASH_REDIS_REST_TOKEN: "t" }, async () => {
      const base = { "X-Tsumugi-Anon-Device": "device-1", "content-length": "100" };
      const wrong = await checkProvidedKeyQuota(
        new Request("http://localhost/api/chat", { method: "POST", headers: { ...base, "X-Tsumugi-Invite-Code": "WRONG-CODE-0000" } }),
        "openai", "conversation", "chat"
      );
      assert.equal(wrong.response?.status, 429);
      const expired = await checkProvidedKeyQuota(
        new Request("http://localhost/api/chat", { method: "POST", headers: { ...base, "X-Tsumugi-Invite-Code": "OLD-CODE-9999" } }),
        "openai", "conversation", "chat"
      );
      assert.equal(expired.response?.status, 429);
      const resumed = await checkProvidedKeyQuota(
        new Request("http://localhost/api/chat", { method: "POST", headers: { ...base, "X-Tsumugi-Invite-Code": "FRIEND-2026-ABCD1234" } }),
        "openai", "conversation", "chat"
      );
      assert.equal(resumed.response, null);
    });
  } finally {
    restore();
  }
});

test("KV未設定時は招待コードの有無によらず従来動作（上限なし）", async () => {
  await withEnv({ ...INVITE_ENV, UPSTASH_REDIS_REST_URL: undefined, UPSTASH_REDIS_REST_TOKEN: undefined, KV_REST_API_URL: undefined, KV_REST_API_TOKEN: undefined }, async () => {
    assert.equal(quotaKvConfigured(), false);
    const req = new Request("http://localhost/api/chat", {
      method: "POST",
      headers: { "X-Tsumugi-Anon-Device": "device-1", "X-Tsumugi-Invite-Code": "FRIEND-2026-ABCD1234", "content-length": "100" },
    });
    assert.equal((await checkProvidedKeyQuota(req, "openai", "conversation", "chat")).response, null);
  });
});

test("入力上限はContent-Lengthが無くても実バイト数で効く", async () => {
  const req = new Request("http://localhost/api/chat", {
    method: "POST",
    headers: { "X-Tsumugi-Anon-Device": "device-1" },
    body: "x".repeat(262_145),
  });
  assert.equal(req.headers.get("content-length"), null);
  const result = await checkProvidedKeyQuota(req, "openai", "conversation", "chat");
  assert.equal(result.response?.status, 413);
  // 上限内の本文は通し、route側で本文を読み直せる
  const ok = new Request("http://localhost/api/chat", {
    method: "POST",
    headers: { "X-Tsumugi-Anon-Device": "device-1" },
    body: JSON.stringify({ turns: [] }),
  });
  assert.equal((await checkProvidedKeyQuota(ok, "openai", "conversation", "chat")).response, null);
  assert.deepEqual(await ok.json(), { turns: [] });
});

test("同時要求でも累計50ターンを超えて通らない", async () => {
  const trial = { first: Date.now(), turns: TRIAL_TURN_LIMIT - 1 };
  const restore = stubKv(trial);
  try {
    await withEnv({ UPSTASH_REDIS_REST_URL: "https://kv.example", UPSTASH_REDIS_REST_TOKEN: "t" }, async () => {
      const make = () => new Request("http://localhost/api/chat", {
        method: "POST",
        headers: { "X-Tsumugi-Anon-Device": "device-1", "content-length": "100" },
      });
      const [a, b] = await Promise.all([
        checkProvidedKeyQuota(make(), "openai", "conversation", "chat"),
        checkProvidedKeyQuota(make(), "openai", "conversation", "chat"),
      ]);
      const allowed = [a, b].filter((r) => r.response === null);
      const denied = [a, b].filter((r) => r.response?.status === 429);
      assert.equal(allowed.length, 1);
      assert.equal(denied.length, 1);
      assert.equal(trial.turns, TRIAL_TURN_LIMIT);
    });
  } finally {
    restore();
  }
});

test("試用記録にTTLを付けない（期限後に新規扱いへ戻らない）", async () => {
  const seen: (string | number)[][] = [];
  const restore = stubKv({ first: Date.now(), turns: 3 }, seen);
  try {
    await withEnv({ UPSTASH_REDIS_REST_URL: "https://kv.example", UPSTASH_REDIS_REST_TOKEN: "t" }, async () => {
      const req = new Request("http://localhost/api/chat", {
        method: "POST",
        headers: { "X-Tsumugi-Anon-Device": "device-1", "content-length": "100" },
      });
      assert.equal((await checkProvidedKeyQuota(req, "openai", "conversation", "chat")).response, null);
      const trialCommands = seen.filter(([, key]) => String(key).includes(":trial:"));
      assert.ok(trialCommands.some(([cmd]) => cmd === "PERSIST"));
      assert.ok(!trialCommands.some(([cmd]) => cmd === "EXPIRE"));
    });
  } finally {
    restore();
  }
});
