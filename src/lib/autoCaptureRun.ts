import {
  AUTO_CAPTURE_PROVIDED_PER_DAY, AUTO_CAPTURE_PROVIDED_PER_RUN, AUTO_CAPTURE_TIMEOUT_MS,
  beginAutoCaptureAttempt, classifyAutoCaptureFailure, finishAutoCaptureAttempt, isStopped,
  planAutoCaptureBatch, providedRunCount, selectAutoCaptureTargets,
  type AutoCaptureKeyKind, type AutoCaptureResult, type AutoCaptureSettings, type AutoCaptureState,
} from "./autoCapturePolicy";
import type { Conversation } from "./types";

/** Why a run cannot start, in words the settings screen can show as-is (owner report 2027-01-01: one vague message hid every reason). */
export type AutoCaptureBlockedReason = "not-connected" | "switching" | "stale-tab" | "outdated" | "recovery" | "locks" | "running";
export type AutoCaptureRunOutcome = "off" | "blocked" | `blocked-${AutoCaptureBlockedReason}` | "no-key" | "offline" | "nothing" | "daily-limit" | AutoCaptureResult;

export interface AutoCaptureDeps {
  loadSettings(): Promise<AutoCaptureSettings>;
  /** the AI the user chose now; the whole run sends only there */
  selectedProvider(): Promise<string>;
  /** only the user's own key for that AI. Kept for the realtime-diary auto finish, which stays own-key only. */
  hasUserKey(provider: string): Promise<boolean>;
  /**
   * Which key this run would spend (owner decision 2027-01-01): the user's own key (no limit),
   * the provided operator key (capped per run and per day), or none. Without it, the run is
   * own-key only, as before. `capture` asks again at the request, as the key or the choice can change.
   */
  keyKind?(provider: string): Promise<AutoCaptureKeyKind>;
  online(): boolean;
  /** Vault not connected, recovery pending, Vault switch running, stale tab */
  blocked(): boolean;
  /**
   * The specific reason, when known. A manual press is the user's own operation, so it may run
   * without a connected Vault (Memory is committed on the device first; the Vault write follows
   * when one is connected) and while a consistency check is still running. Recovery, a Vault
   * switch, a stale tab and an outdated app still stop it: the record world itself is unsettled.
   */
  blockedReason?(manual: boolean): AutoCaptureBlockedReason | null;
  /** false when another tab is already running this */
  withRunLock(fn: () => Promise<AutoCaptureRunOutcome>): Promise<AutoCaptureRunOutcome | null>;
  readConversations(): Promise<Conversation[]>;
  readConversation(id: string): Promise<Conversation | undefined>;
  conversationsWithMemory(): Promise<ReadonlySet<string>>;
  readState(): Promise<AutoCaptureState>;
  writeState(state: AutoCaptureState): Promise<void>;
  ifConversationFree<T>(id: string, fn: () => Promise<T>): Promise<{ ran: true; value: T } | { ran: false }>;
  /** false: the Vault file was edited from outside or is held, so the stored words may be old */
  vaultFileUnchanged(conversation: Conversation): Promise<boolean>;
  /** calls `onRequestSent` just before the AI request starts; sends to `provider` only, and nothing if the user's choice is no longer `provider` */
  capture(conversation: Conversation, signal: AbortSignal, onRequestSent: () => void, provider: string, keyKind: AutoCaptureKeyKind): Promise<AutoCaptureResult>;
  now(): number;
}

/** Results after which the run stops instead of moving to the next conversation: the key, the network or the provider is the problem, not this conversation. */
const STOP_RESULTS: ReadonlySet<AutoCaptureResult> = new Set(["key", "network", "http", "cancelled", "save-failed"]);

/**
 * One run: a start, or one press of the manual batch button. On the user's own key every waiting
 * conversation is handled in turn (thin ones first as one batch); on the provided key at most
 * AUTO_CAPTURE_PROVIDED_PER_RUN, and never past the daily cap. Failures are recorded and never
 * thrown to the caller, except a stale tab or an incomplete Vault world.
 */
export async function runAutoCapture(deps: AutoCaptureDeps, options: { manual?: boolean; shouldCancel?: () => boolean } = {}): Promise<AutoCaptureRunOutcome> {
  const manual = options.manual === true;
  const settings = await deps.loadSettings();
  if (!manual && !settings.enabled) return "off";
  const reason = deps.blockedReason ? deps.blockedReason(manual) : deps.blocked() ? "recovery" as const : null;
  if (reason) return `blocked-${reason}`;
  if (!deps.online()) return "offline";
  const provider = await deps.selectedProvider();
  const keyKind: AutoCaptureKeyKind = deps.keyKind
    ? await deps.keyKind(provider)
    : (await deps.hasUserKey(provider)) ? "own" : "none";
  if (keyKind === "none") return "no-key";
  const outcome = await deps.withRunLock(async () => {
    const state = await deps.readState();
    if (keyKind === "provided" && providedRunCount(state, deps.now()) >= AUTO_CAPTURE_PROVIDED_PER_DAY) return "daily-limit";
    const limit = keyKind === "provided"
      ? Math.min(AUTO_CAPTURE_PROVIDED_PER_RUN, AUTO_CAPTURE_PROVIDED_PER_DAY - providedRunCount(state, deps.now()))
      : Number.POSITIVE_INFINITY;
    const conversations = await deps.readConversations();
    const withMemory = await deps.conversationsWithMemory();
    const targets = planAutoCaptureBatch(
      selectAutoCaptureTargets(conversations, withMemory, state, settings, deps.now(), provider, manual, keyKind),
      deps.now(), Number.POSITIVE_INFINITY, // the limit counts requests actually made, below
    );
    let last: AutoCaptureRunOutcome = "nothing";
    let requestedCount = 0;
    for (const candidate of targets) {
      if (requestedCount >= limit) break;
      if (requestedCount > 0 && options.shouldCancel?.()) return last;
      const run = await deps.ifConversationFree(candidate.id, async (): Promise<AutoCaptureRunOutcome | "not-sent"> => {
        // the lists above were read before the locks: decide again on what is stored now
        const before = await deps.readState();
        const stored = await deps.readConversation(candidate.id);
        const memoriesNow = await deps.conversationsWithMemory();
        if (!stored) return "not-sent";
        if (!(await deps.vaultFileUnchanged(stored))) return "not-sent";
        // Consent is decided again just before each request: the user may have turned the
        // automatic run off, or withdrawn the other-AI permission, while earlier
        // conversations in this batch were being sent. The manual press is its own consent
        // to run, but never to send another AI's conversation without that permission.
        const settingsNow = await deps.loadSettings();
        if (!manual && !settingsNow.enabled) return "off";
        if (!selectAutoCaptureTargets([stored], memoriesNow, before, settingsNow, deps.now(), provider, manual, keyKind).length) return "not-sent";
        await deps.writeState(beginAutoCaptureAttempt(before, stored.id, deps.now(), manual && isStopped(before, stored.id), keyKind));

        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), AUTO_CAPTURE_TIMEOUT_MS);
        let cancelledNow = false;
        let requested = false;
        const poll = setInterval(() => { if (options.shouldCancel?.()) { cancelledNow = true; controller.abort(); } }, 500);
        let result: AutoCaptureResult;
        try {
          result = await deps.capture(stored, controller.signal, () => { requested = true; }, provider, keyKind);
        } catch (error) {
          const name = (error as Error | undefined)?.name;
          if (name === "StaleVaultTabError" || name === "IncompleteVaultWorldError") {
            await deps.writeState(finishAutoCaptureAttempt(await deps.readState(), before, stored.id, "cancelled", requested)).catch(() => undefined);
            throw error;
          }
          result = classifyAutoCaptureFailure(error, cancelledNow);
        } finally {
          clearTimeout(timeout);
          clearInterval(poll);
        }
        await deps.writeState(finishAutoCaptureAttempt(await deps.readState(), before, stored.id, result, requested));
        if (requested) requestedCount += 1;
        return !requested && result === "changed" ? "not-sent" : result;
      });
      if (!run.ran || run.value === "not-sent") continue;
      if (run.value === "off") return requestedCount > 0 ? last : "off";
      last = run.value;
      if (STOP_RESULTS.has(run.value as AutoCaptureResult)) return last;
    }
    return last;
  });
  return outcome ?? "blocked-running";
}
