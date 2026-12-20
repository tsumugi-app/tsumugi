/**
 * 提供キー（運営キー）無料体験の上限。公開ベータ向け（2026-12-20 オーナー判断:
 * 累計50ターン・初回利用から14日、会話Sol・背景Luna）。
 *
 * 三層のうち本モジュールが担うのは第1層（端末匿名ID＋KVカウンタ）と
 * 第2層の一部（IP粗制限・入力/出力上限）。第3層（OpenAI側月額ハード上限）は
 * オーナー操作で、コード対象外。
 *
 * KVは Upstash Redis REST（Vercel Marketplace の Upstash / 旧Vercel KV が注入する
 * 環境変数名の両方を受ける）。KV環境変数が未設定の間は従来動作（上限なし）に
 * 倒れる。つまり本コードをマージしても、KVを接続するまで体験上限は効かない。
 * 有効化手順は docs/provided-key-quota.md。
 *
 * 保存するのは匿名ID・IPのハッシュと使用量だけ。会話内容・IP生値は保存しない。
 * 匿名IDはストレージ消去で作り直せるため、これは善意の利用者の上限管理であり、
 * 悪意対策はIP制限とOpenAI側backstopで受ける（設計書どおりの割り切り）。
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { API_KEY_HEADER_BY_PROVIDER, ANON_DEVICE_HEADER, INVITE_CODE_HEADER, USER_KEY_ONLY_HEADER } from "./apiKeyHeader";
import type { AIProviderName } from "./ai/types";

export const TRIAL_TURN_LIMIT = 50;
export const TRIAL_DAYS = 14;
export const BACKGROUND_DAILY_LIMIT = 100;
export const IP_MINUTE_LIMIT = 30;
export const IP_DAY_LIMIT = 300;
/** 提供キー要求の入力上限（バイト）。通常利用（文脈込みで数万字）に触れない天井。 */
export const PROVIDED_INPUT_BYTE_LIMIT = 262_144;
/** 提供キー要求の出力上限（会話route）。自分のキーでは従来値のまま。 */
export const PROVIDED_OUTPUT_TOKEN_LIMIT = 2048;

export const QUOTA_EXCEEDED_MESSAGE =
  "無料体験の会話回数を使い切りました。記録はそのまま残っています。自分のAPIキーを設定するか、招待コードをお持ちの場合は設定から入力すると、制限なく続けられます。";
export const QUOTA_EXPIRED_MESSAGE =
  "無料体験の期間が終わりました。記録はそのまま残っています。自分のAPIキーを設定するか、招待コードをお持ちの場合は設定から入力すると、制限なく続けられます。";

export type QuotaKind = "conversation" | "background";
export type QuotaDecision =
  | { allowed: true; remainingTurns?: number }
  | { allowed: false; reason: "turns" | "expired" | "backgroundDaily" | "ipRate" | "inputTooLarge" };

export interface TrialState {
  firstSeenAt: number | null;
  turns: number;
}

/**
 * 純粋な判定。会話は累計ターンと期限の両方、背景は期限だけを見る
 * （ターンを使い切った会話の形成まで止めると、最後の会話が記憶にならないため。
 * 背景の暴走は日次上限で止める）。
 */
export function decideTrial(state: TrialState, now: number, kind: QuotaKind): QuotaDecision {
  if (state.firstSeenAt !== null && now - state.firstSeenAt > TRIAL_DAYS * 24 * 60 * 60 * 1000) {
    return { allowed: false, reason: "expired" };
  }
  if (kind === "conversation" && state.turns >= TRIAL_TURN_LIMIT) {
    return { allowed: false, reason: "turns" };
  }
  return { allowed: true, remainingTurns: Math.max(0, TRIAL_TURN_LIMIT - state.turns) };
}

export function hashIdentity(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}

/** JSTの日付キー（背景日次・IP日次のリセット境界）。 */
export function jstDateKey(now: number): string {
  return new Date(now + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

interface KvConfig { url: string; token: string }

function kvConfig(): KvConfig | null {
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
  return url && token ? { url: url.replace(/\/$/, ""), token } : null;
}

export function quotaKvConfigured(): boolean {
  return kvConfig() !== null;
}

type KvCommand = (string | number)[];

/** Upstash REST pipeline。失敗時はnull（呼び出し側は従来動作に倒す）。 */
async function kvPipeline(commands: KvCommand[]): Promise<unknown[] | null> {
  const config = kvConfig();
  if (!config) return null;
  try {
    const res = await fetch(`${config.url}/pipeline`, {
      method: "POST",
      headers: { Authorization: `Bearer ${config.token}`, "Content-Type": "application/json" },
      body: JSON.stringify(commands),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { result?: unknown }[];
    return body.map((entry) => entry.result);
  } catch {
    return null;
  }
}

function exemptHashes(): Set<string> {
  return new Set((process.env.TSUMUGI_QUOTA_EXEMPT_HASHES ?? "").split(",").map((s) => s.trim()).filter(Boolean));
}

/**
 * 招待コード。知り合い等、招待を受けた利用者は体験上限の対象外
 * （ベータ版ページの「招待を受けている人はその限りではありません」に対応）。
 * コードは環境変数 TSUMUGI_INVITE_CODES にカンマ区切りで複数置く。
 * 期限を付ける場合は `コード:2026-12-31`（その日の終わりJSTまで有効）。
 * コード値はリポジトリに書かない。失効は環境変数から外して再デプロイ。
 *
 * 照合はサーバー側だけで行い、入力の正規化（大文字化・空白とハイフン除去）後に
 * SHA-256ハッシュ同士を定数時間比較する。コードそのものはログにもKVにも残さない。
 * 有効な招待でも、入力/出力上限とIP粗制限・背景日次上限（悪用対策）は残す。
 * 漏洩した場合はそのコードを環境変数から外せば止まる（複数コードで影響を分離できる）。
 */
export type InviteStatus = "valid" | "expired" | "invalid" | "none";

export function normalizeInviteCode(code: string): string {
  return code.trim().toUpperCase().replace(/[\s-]/g, "");
}

function inviteCodeHash(normalized: string): Buffer {
  return createHash("sha256").update(`invite:${normalized}`).digest();
}

export function verifyInviteCode(code: string | null | undefined, now: number = Date.now()): InviteStatus {
  const normalized = code ? normalizeInviteCode(code) : "";
  if (!normalized || normalized.length > 128) return code?.trim() ? "invalid" : "none";
  const presented = inviteCodeHash(normalized);
  let matchedExpired = false;
  for (const entry of (process.env.TSUMUGI_INVITE_CODES ?? "").split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const sep = trimmed.lastIndexOf(":");
    const hasExpiry = sep > 0 && /^\d{4}-\d{2}-\d{2}$/.test(trimmed.slice(sep + 1));
    const candidate = normalizeInviteCode(hasExpiry ? trimmed.slice(0, sep) : trimmed);
    if (!candidate) continue;
    if (!timingSafeEqual(presented, inviteCodeHash(candidate))) continue;
    if (!hasExpiry) return "valid";
    const expiresAt = Date.parse(`${trimmed.slice(sep + 1)}T23:59:59+09:00`);
    if (Number.isFinite(expiresAt) && now <= expiresAt) return "valid";
    matchedExpired = true;
  }
  return matchedExpired ? "expired" : "invalid";
}

function inviteStatusOf(request: Request): InviteStatus {
  return verifyInviteCode(request.headers.get(INVITE_CODE_HEADER));
}

/**
 * 招待コード確認エンドポイントの総当たり対策（KVがある場合のみ）。
 * 同一IPから10回/分を超えたら断る。KV未設定時はコードの長さ（発行時の
 * 十分なランダム性）で受ける。docs/provided-key-quota.md 参照。
 */
export async function inviteVerifyRateLimited(request: Request): Promise<boolean> {
  if (!quotaKvConfigured()) return false;
  const ip = ipHash(request);
  const minute = Math.floor(Date.now() / 60000);
  const key = `tsumugi:quota:invite-verify:${ip}:${minute}`;
  const results = await kvPipeline([["INCR", key], ["EXPIRE", key, 120]]);
  if (!results) return false;
  return (Number(results[0]) || 0) > 10;
}

/** この要求が提供キーで動くか。自分のキー・自動処理（user-key-only）は上限対象外。 */
export function usesProvidedKey(request: Request, provider: AIProviderName): boolean {
  if (request.headers.get(USER_KEY_ONLY_HEADER) === "1") return false;
  return !request.headers.get(API_KEY_HEADER_BY_PROVIDER[provider])?.trim();
}

function identityHash(request: Request): string {
  const anon = request.headers.get(ANON_DEVICE_HEADER)?.trim();
  if (anon && anon.length <= 128) return hashIdentity(`anon:${anon}`);
  const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
  return hashIdentity(`ip:${ip}`);
}

function ipHash(request: Request): string {
  const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
  return hashIdentity(`ip:${ip}`);
}

export interface QuotaCheckResult {
  /** 提供キー要求か（出力上限の引き下げ判定に使う）。 */
  provided: boolean;
  /** 拒否応答。nullなら通す。 */
  response: Response | null;
  remainingTurns?: number;
}

function deny(reason: QuotaDecision & { allowed: false }): Response {
  const message =
    reason.reason === "turns" ? QUOTA_EXCEEDED_MESSAGE
    : reason.reason === "expired" ? QUOTA_EXPIRED_MESSAGE
    : reason.reason === "inputTooLarge" ? "送信内容が大きすぎます。短くしてからもう一度お試しください。"
    : "しばらく時間を置いてからもう一度お試しください。";
  return Response.json(
    { error: message, errorKind: reason.reason === "turns" || reason.reason === "expired" ? "quota" : "rateLimit" },
    { status: reason.reason === "inputTooLarge" ? 413 : 429 }
  );
}

/**
 * 悪用対策の粗制限だけを見る（招待コード有効時）。会話はIP分/日、背景は日次。
 * KV障害時は止めない。拒否応答かnullを返す。
 */
async function checkAbuseCaps(request: Request, hash: string, kind: QuotaKind, now: number): Promise<Response | null> {
  const date = jstDateKey(now);
  if (kind === "conversation") {
    const ip = ipHash(request);
    const minute = Math.floor(now / 60000);
    const results = await kvPipeline([
      ["INCR", `tsumugi:quota:ipm:${ip}:${minute}`],
      ["EXPIRE", `tsumugi:quota:ipm:${ip}:${minute}`, 120],
      ["INCR", `tsumugi:quota:ipd:${ip}:${date}`],
      ["EXPIRE", `tsumugi:quota:ipd:${ip}:${date}`, 2 * 24 * 60 * 60],
    ]);
    if (!results) return null;
    if ((Number(results[0]) || 0) > IP_MINUTE_LIMIT || (Number(results[2]) || 0) > IP_DAY_LIMIT) {
      return deny({ allowed: false, reason: "ipRate" });
    }
    return null;
  }
  const results = await kvPipeline([
    ["INCR", `tsumugi:quota:bg:${hash}:${date}`],
    ["EXPIRE", `tsumugi:quota:bg:${hash}:${date}`, 2 * 24 * 60 * 60],
  ]);
  if (!results) return null;
  if ((Number(results[0]) || 0) > BACKGROUND_DAILY_LIMIT) {
    return deny({ allowed: false, reason: "backgroundDaily" });
  }
  return null;
}

/**
 * 入力の実バイト数を上限まで数える。Content-Lengthが無い要求（chunked等）や
 * ヘッダーが実体より小さい要求でも上限が効くよう、cloneした本文を上限+1バイト
 * までだけ読む（本文自体はroute側の読み取りに残る）。読めない場合はヘッダー値。
 */
async function actualInputBytes(request: Request, declared: number): Promise<number> {
  if (declared > PROVIDED_INPUT_BYTE_LIMIT) return declared;
  try {
    const body = request.clone().body;
    if (!body) return declared;
    const reader = body.getReader();
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > PROVIDED_INPUT_BYTE_LIMIT) {
        reader.releaseLock();
        return total;
      }
    }
    return total;
  } catch {
    return declared;
  }
}

/**
 * 提供キー要求の上限検査。KV未設定・KV障害時は従来動作（通す）に倒れる。
 * 会話ターンは許可時に1つ数える。usageログは内容なしで1行残す。
 */
export async function checkProvidedKeyQuota(
  request: Request,
  provider: AIProviderName,
  kind: QuotaKind,
  route: string
): Promise<QuotaCheckResult> {
  if (!usesProvidedKey(request, provider)) return { provided: false, response: null };

  const declaredLength = Number(request.headers.get("content-length") ?? 0);
  const contentLength = await actualInputBytes(request, Number.isFinite(declaredLength) ? declaredLength : 0);
  if (contentLength > PROVIDED_INPUT_BYTE_LIMIT) {
    return { provided: true, response: deny({ allowed: false, reason: "inputTooLarge" }) };
  }

  const hash = identityHash(request);
  const now = Date.now();
  const invite = inviteStatusOf(request);
  logUsage(route, provider, hash, kind, contentLength, invite === "valid");
  if (!quotaKvConfigured() || exemptHashes().has(hash)) return { provided: true, response: null };
  if (invite === "valid") {
    // 招待を受けた利用者は体験上限（ターン・期限）の対象外。会話も背景も止めない。
    // ただしコード漏洩時の影響を限定するため、IP粗制限と背景日次上限は残す。
    return { provided: true, response: await checkAbuseCaps(request, hash, kind, now) };
  }
  // 無効・期限切れのコードは、通常の体験上限に倒す（入力ミスで即座に止めない。
  // 設定画面の確認で誤り・期限切れは案内される）。

  const trialKey = `tsumugi:quota:trial:${hash}`;
  const read = await kvPipeline([["HGETALL", trialKey]]);
  if (!read) return { provided: true, response: null }; // KV障害時は止めない
  const fields = (read[0] as string[] | null) ?? [];
  const state: TrialState = { firstSeenAt: null, turns: 0 };
  for (let i = 0; i + 1 < fields.length; i += 2) {
    if (fields[i] === "first") state.firstSeenAt = Number(fields[i + 1]) || null;
    if (fields[i] === "turns") state.turns = Number(fields[i + 1]) || 0;
  }

  const decision = decideTrial(state, now, kind);
  if (!decision.allowed) return { provided: true, response: deny(decision) };

  const date = jstDateKey(now);
  // 試用記録（初回時刻・ターン数）にはTTLを付けない。期限切れ・使い切り後に
  // 記録が消えると、同じ端末が新規利用者として再び50ターンを受けてしまうため。
  // 旧版が付けたTTLもPERSISTで外す。保存は匿名IDハッシュ＋数値2つだけ。
  const commands: KvCommand[] = [
    ["HSETNX", trialKey, "first", now],
    ["PERSIST", trialKey],
  ];
  if (kind === "conversation") {
    const ip = ipHash(request);
    const minute = Math.floor(now / 60000);
    commands.push(
      ["INCR", `tsumugi:quota:ipm:${ip}:${minute}`],
      ["EXPIRE", `tsumugi:quota:ipm:${ip}:${minute}`, 120],
      ["INCR", `tsumugi:quota:ipd:${ip}:${date}`],
      ["EXPIRE", `tsumugi:quota:ipd:${ip}:${date}`, 2 * 24 * 60 * 60],
      ["HINCRBY", trialKey, "turns", 1]
    );
    const results = await kvPipeline(commands);
    if (!results) return { provided: true, response: null };
    const minuteCount = Number(results[2]) || 0;
    const dayCount = Number(results[4]) || 0;
    // ターン予約はHINCRBYの戻り値で判定する。事前の読み取りだけでは、同時要求が
    // 両方とも49ターンを読んで上限を超えて通ってしまう。予約できなかった分は戻す。
    const turnsAfter = Number(results[6]) || 0;
    if (turnsAfter > TRIAL_TURN_LIMIT) {
      await kvPipeline([["HINCRBY", trialKey, "turns", -1]]);
      return { provided: true, response: deny({ allowed: false, reason: "turns" }) };
    }
    if (minuteCount > IP_MINUTE_LIMIT || dayCount > IP_DAY_LIMIT) {
      await kvPipeline([["HINCRBY", trialKey, "turns", -1]]);
      return { provided: true, response: deny({ allowed: false, reason: "ipRate" }) };
    }
    return { provided: true, response: null, remainingTurns: Math.max(0, TRIAL_TURN_LIMIT - turnsAfter) };
  }

  commands.push(
    ["INCR", `tsumugi:quota:bg:${hash}:${date}`],
    ["EXPIRE", `tsumugi:quota:bg:${hash}:${date}`, 2 * 24 * 60 * 60]
  );
  const results = await kvPipeline(commands);
  if (!results) return { provided: true, response: null };
  if ((Number(results[2]) || 0) > BACKGROUND_DAILY_LIMIT) {
    return { provided: true, response: deny({ allowed: false, reason: "backgroundDaily" }) };
  }
  return { provided: true, response: null, remainingTurns: decision.remainingTurns };
}

/**
 * usage集計ログ。日付・route・provider・種別・入力バイト・匿名IDハッシュのみ。
 * providerの実トークン数は現行の結果型に無く拾えないため、入力サイズと
 * ターン数（KVカウンタ）で原価を追う。内容は一切残さない。
 */
function logUsage(route: string, provider: AIProviderName, hash: string, kind: QuotaKind, inputBytes: number, invite = false): void {
  console.log(JSON.stringify({
    tsumugiUsage: 1,
    date: jstDateKey(Date.now()),
    route,
    provider,
    kind,
    anonHash: hash,
    inputBytes,
    ...(invite ? { invite: 1 } : {}),
  }));
}
