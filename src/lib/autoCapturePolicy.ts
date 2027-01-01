import { endsWithInterruptedReply, isBlankAiReply } from "./aiReplyOutcome";
import { UNKNOWN_CHAT_PROVIDER } from "./chatProviderRecord";
import { isOpenRealtimeDiary } from "./realtimeDiary";
import type { Conversation } from "./types";

/**
 * Memory creation for conversations left without an end action (docs/startup-memory-capture.md).
 * The decisions only: what may be sent, in which order, and what a result means for the next try. No I/O.
 */
export const AUTO_CAPTURE_QUIET_MS = 30 * 60_000;
/**
 * Owner decision 2027-01-01: with the user's own API key there is no daily or per-start limit.
 * On the provided (operator) key the run is capped, because that cost is the operator's and sits
 * outside the 50-turn trial count (background formation does not consume turns; the trial expiry
 * and the server-side background daily cap in providedKeyQuota.ts still apply).
 * 20 conversations per 24 hours, at most 5 per start / button press: a 33-conversation backlog
 * clears in two days, and at the documented estimate (~USD 0.01 per conversation) the worst
 * case is about USD 0.20 per user per day before the server-side request cap.
 */
export const AUTO_CAPTURE_PROVIDED_PER_DAY = 20;
export const AUTO_CAPTURE_PROVIDED_PER_RUN = 5;
/** @deprecated kept for older imports; the provided-key cap above replaces it */
export const AUTO_CAPTURE_PER_DAY = AUTO_CAPTURE_PROVIDED_PER_DAY;
export type AutoCaptureKeyKind = "own" | "provided" | "none";
/** A thin conversation: at most 2 user turns and 500 user characters. Thin ones are handled as one batch (below). */
export const AUTO_CAPTURE_THIN_MAX_USER_TURNS = 2;
export const AUTO_CAPTURE_THIN_MAX_USER_CHARS = 500;
export const AUTO_CAPTURE_THIN_BATCH = 5;
export const AUTO_CAPTURE_DAY_MS = 24 * 60 * 60_000;
export const AUTO_CAPTURE_MAX_ATTEMPTS = 3;
export const AUTO_CAPTURE_WAIT_MS = 6 * 60 * 60_000;
export const AUTO_CAPTURE_TIMEOUT_MS = 60_000;

export interface AutoCaptureSettings {
  /** off until the user turns it on */
  enabled: boolean;
  /** a conversation held (partly) with another AI than the one now chosen, or with no record of which AI, may go to the chosen AI */
  allowOtherProviders: boolean;
}
export const AUTO_CAPTURE_SETTINGS_OFF: AutoCaptureSettings = { enabled: false, allowOtherProviders: false };

/** "started": no result was recorded (the app closed during the call). "next-start": no wait. "wait": try again after AUTO_CAPTURE_WAIT_MS. */
export type AutoCaptureAttemptKind = "started" | "next-start" | "wait";
export interface AutoCaptureAttempt { attempts: number; lastAttemptAt: string; lastKind: AutoCaptureAttemptKind }
export interface AutoCaptureState {
  conversations: Record<string, AutoCaptureAttempt>;
  /** when each AI request was started, within the last 24 hours, whatever became of its result */
  recentRuns: string[];
  /** the subset of recentRuns that ran on the provided key; only these count toward the provided-key daily cap. Absent in states written before the cap. */
  providedRuns?: string[];
}
export const emptyAutoCaptureState = (): AutoCaptureState => ({ conversations: {}, recentRuns: [], providedRuns: [] });

export type AutoCaptureResult =
  | "saved" | "empty"                             // finished
  | "all-dropped" | "http" | "save-failed"        // counted, after the wait
  | "network"                                     // counted, at the next start
  | "key" | "changed" | "already" | "cancelled"   // no attempt used: nothing was learned about this conversation
  | "deleted";

export function parseAutoCaptureSettings(raw: string | undefined): AutoCaptureSettings {
  try {
    const v = raw ? JSON.parse(raw) : null;
    return { enabled: v?.enabled === true, allowOtherProviders: v?.allowOtherProviders === true };
  } catch { return { ...AUTO_CAPTURE_SETTINGS_OFF }; }
}

export function parseAutoCaptureState(raw: string | undefined): AutoCaptureState {
  try {
    const v = raw ? JSON.parse(raw) : null;
    if (!v || typeof v !== "object" || typeof v.conversations !== "object" || !v.conversations || !Array.isArray(v.recentRuns)) return emptyAutoCaptureState();
    return {
      conversations: v.conversations,
      recentRuns: v.recentRuns.filter((t: unknown) => typeof t === "string"),
      // states written before the provided-key cap have no providedRuns: those runs were own-key only
      providedRuns: Array.isArray(v.providedRuns) ? v.providedRuns.filter((t: unknown) => typeof t === "string") : [],
    };
  } catch { return emptyAutoCaptureState(); }
}

/**
 * Which AI this conversation was held with is recorded before the new turn is added. A new conversation starts with an empty record (createConversation), so a past question as its first turn
 * changes nothing. Turns with no record at all come from before the record existed, or from the Vault: they may have been held with any AI, and stay unknown when the conversation goes on with
 * Gemini, so it still needs the permission.
 */
export { UNKNOWN_CHAT_PROVIDER };
export function withChatProvider(conversation: Conversation, provider: string): Conversation {
  const known = conversation.chatProviders ?? (conversation.turns.length > 0 ? [UNKNOWN_CHAT_PROVIDER] : []);
  return known.includes(provider) ? conversation : { ...conversation, chatProviders: [...known, provider] };
}
/** every reply on record came from `provider` (the AI the user chose): only then may it go there without the permission */
export function heldOnlyWith(conversation: Conversation, provider: string): boolean {
  const known = conversation.chatProviders ?? [];
  return known.length > 0 && known.every((p) => p === provider);
}
/** whether this conversation may be sent to `provider`, the AI the user chose. The same rule for the automatic run and for the end of a conversation. */
export function maySendConversationTo(conversation: Conversation, provider: string, settings: Pick<AutoCaptureSettings, "allowOtherProviders">): boolean {
  return settings.allowOtherProviders || heldOnlyWith(conversation, provider);
}

/** an unfinished conversation with something to remember, which the user has not been asked to decide about */
export function isUnprocessedConversation(c: Conversation): boolean {
  return c.status === "active"
    && c.turns.some((t) => t.role === "user" && t.content.trim() !== "")
    && c.turns.some((t) => t.role === "ai" && !isBlankAiReply(t.content))
    && !endsWithInterruptedReply(c)
    // リアルタイム日記は、ここ（会話の自動Capture）では扱わない。書きかけは本人が終えるまでMemoryにしない（未処理にも数えない）。
    // 終えた日記・午前4時を過ぎた日記のMemoryは、日記の仕上げ（手動、または許可した自動の仕上げ：realtimeDiaryAuto.ts）が作る。同じ日記を二重に処理しない
    && !isOpenRealtimeDiary(c)
    && c.realtimeDiary === undefined;
}

/**
 * It already refers to Memories, found on this device or not. Those not found may come back with a Vault restore or sync, so the automatic run makes none in their place, and the conversation stays
 * as it is: not finished, and no attempt used. The stored records are not changed.
 */
const refersToMemories = (c: Conversation) => (c.memoryObjectIds?.length ?? 0) > 0;

const ms = (iso: string) => { const t = Date.parse(iso); return Number.isNaN(t) ? 0 : t; };
export const recentRunCount = (state: AutoCaptureState, now: number) => state.recentRuns.filter((t) => now - ms(t) < AUTO_CAPTURE_DAY_MS).length;
export const providedRunCount = (state: AutoCaptureState, now: number) => (state.providedRuns ?? []).filter((t) => now - ms(t) < AUTO_CAPTURE_DAY_MS).length;

/** Thin: a short exchange. Each still gets its own Capture, so Memory provenance and evidence checks stay per conversation. */
export function isThinConversation(c: Conversation): boolean {
  const userTurns = c.turns.filter((t) => t.role === "user" && t.content.trim() !== "");
  return userTurns.length <= AUTO_CAPTURE_THIN_MAX_USER_TURNS
    && userTurns.reduce((sum, t) => sum + t.content.length, 0) <= AUTO_CAPTURE_THIN_MAX_USER_CHARS;
}

/**
 * Order for one run. Thin conversations go first as one batch of at most AUTO_CAPTURE_THIN_BATCH,
 * so a backlog of short exchanges clears in one operation instead of one start each; the rest
 * follow oldest first. A thick conversation waiting over a week goes before the thin batch, so
 * thin ones arriving later cannot starve it. `limit` is Infinity on the user's own key.
 */
export function planAutoCaptureBatch(targets: Conversation[], now: number, limit: number): Conversation[] {
  const thickStarved = targets.some((c) => !isThinConversation(c) && now - ms(c.updatedAt) > 7 * AUTO_CAPTURE_DAY_MS);
  if (thickStarved) return targets.slice(0, limit);
  const thin = targets.filter(isThinConversation).slice(0, AUTO_CAPTURE_THIN_BATCH);
  const thinIds = new Set(thin.map((c) => c.id));
  return [...thin, ...targets.filter((c) => !thinIds.has(c.id))].slice(0, limit);
}
export const isStopped = (state: AutoCaptureState, id: string) => (state.conversations[id]?.attempts ?? 0) >= AUTO_CAPTURE_MAX_ATTEMPTS;
const waiting = (state: AutoCaptureState, id: string, now: number) => {
  const a = state.conversations[id];
  return a?.lastKind === "wait" && now - ms(a.lastAttemptAt) < AUTO_CAPTURE_WAIT_MS;
};

/**
 * The conversations this run may try, best first. Never tried before retried, so a conversation that keeps failing does not hold back the others; oldest first
 * within each, so no conversation waits forever. There is no age limit.
 */
export function selectAutoCaptureTargets(
  conversations: Conversation[], withMemory: ReadonlySet<string>, state: AutoCaptureState, settings: AutoCaptureSettings, now: number, provider: string, manual = false,
  keyKind: AutoCaptureKeyKind = "own",
): Conversation[] {
  // The provided-key daily cap binds the automatic run and the manual batch alike: an explicit
  // press is consent to send, not consent to spend the operator's key without limit.
  if (keyKind === "provided" && providedRunCount(state, now) >= AUTO_CAPTURE_PROVIDED_PER_DAY) return [];
  if (keyKind === "none") return [];
  const attempts = (c: Conversation) => state.conversations[c.id]?.attempts ?? 0;
  return conversations
    .filter((c) => isUnprocessedConversation(c) && !withMemory.has(c.id) && !refersToMemories(c))
    .filter((c) => now - ms(c.updatedAt) >= AUTO_CAPTURE_QUIET_MS)
    .filter((c) => maySendConversationTo(c, provider, settings))
    // manual: the explicit batch press covers waiting and stopped alike, and overrides the failure wait
    .filter((c) => (manual ? true : !isStopped(state, c.id) && !waiting(state, c.id, now)))
    .sort((a, b) => attempts(a) - attempts(b) || ms(a.updatedAt) - ms(b.updatedAt));
}

/** written before the AI call, so a stop during the call is still counted */
export function beginAutoCaptureAttempt(state: AutoCaptureState, id: string, now: number, manual = false, keyKind: AutoCaptureKeyKind = "own"): AutoCaptureState {
  const at = new Date(now).toISOString();
  const providedRuns = (state.providedRuns ?? []).filter((t) => now - ms(t) < AUTO_CAPTURE_DAY_MS);
  return {
    conversations: { ...state.conversations, [id]: { attempts: (manual ? 0 : state.conversations[id]?.attempts ?? 0) + 1, lastAttemptAt: at, lastKind: "started" } },
    recentRuns: [...state.recentRuns.filter((t) => now - ms(t) < AUTO_CAPTURE_DAY_MS), at],
    providedRuns: keyKind === "provided" ? [...providedRuns, at] : providedRuns,
  };
}

/**
 * `before` is the state from before beginAutoCaptureAttempt. A result that says nothing about the conversation does not use up one of its attempts.
 * `requested`: an AI request was really started. It stays in the 24 hour count whatever became of it, a thrown away result or a refused key included; without one the count goes back.
 */
export function finishAutoCaptureAttempt(state: AutoCaptureState, before: AutoCaptureState, id: string, result: AutoCaptureResult, requested = true): AutoCaptureState {
  const conversations = { ...state.conversations };
  const recentRuns = requested ? state.recentRuns : before.recentRuns;
  const providedRuns = requested ? (state.providedRuns ?? []) : (before.providedRuns ?? []);
  const current = conversations[id];
  switch (result) {
    case "saved": case "empty": case "deleted": case "already":
      delete conversations[id];
      return { conversations, recentRuns, providedRuns };
    case "all-dropped": case "http": case "save-failed":
      if (current) conversations[id] = { ...current, lastKind: "wait" };
      return { conversations, recentRuns, providedRuns };
    case "network":
      if (current) conversations[id] = { ...current, lastKind: "next-start" };
      return { conversations, recentRuns, providedRuns };
    default:   // key, changed, cancelled
      if (before.conversations[id]) conversations[id] = before.conversations[id];
      else delete conversations[id];
      return { conversations, recentRuns, providedRuns };
  }
}

export function classifyAutoCaptureFailure(error: unknown, cancelled: boolean): AutoCaptureResult {
  if (cancelled) return "cancelled";
  const name = (error as Error | undefined)?.name;
  if (name === "TombstonedRecordError") return "deleted";
  if (name === "NoUserKeyError" || name === "AiSelectionChangedError") return "key";
  if (name === "CaptureRequestError") {
    const status = (error as { status?: number }).status ?? 0;
    return status === 400 || status === 401 || status === 403 ? "key" : "http";
  }
  if (name === "AbortError" || name === "TimeoutError" || error instanceof TypeError) return "network";
  return "save-failed";
}

export interface AutoCaptureSummary { waiting: number; stopped: number; needsPermission: number; heldForMemory: number }
export function summarizeAutoCapture(conversations: Conversation[], withMemory: ReadonlySet<string>, state: AutoCaptureState, settings: AutoCaptureSettings, provider: string, storedMemoryIds: ReadonlySet<string> = new Set()): AutoCaptureSummary {
  const unprocessed = conversations.filter((c) => isUnprocessedConversation(c) && !withMemory.has(c.id));
  const left = unprocessed.filter((c) => !refersToMemories(c));
  const allowed = left.filter((c) => maySendConversationTo(c, provider, settings));
  return {
    waiting: allowed.filter((c) => !isStopped(state, c.id)).length,
    stopped: allowed.filter((c) => isStopped(state, c.id)).length,
    needsPermission: left.length - allowed.length,
    heldForMemory: unprocessed.filter((c) => refersToMemories(c) && c.memoryObjectIds.some((id) => !storedMemoryIds.has(id))).length,
  };
}
