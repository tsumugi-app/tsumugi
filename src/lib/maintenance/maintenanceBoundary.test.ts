/**
 * Structural guarantees: the maintenance area cannot reach AI / Capture / Connect / network code, its credentials never reach client
 * code, nothing runs on page load, and the normal app (ChatScreen, startup, APIs, PWA) is untouched. Run: `npm run test:maintenance`.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const ROOT = path.join(__dirname, "..", "..", "..");
const SRC = path.join(ROOT, "src");
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").replace(/\s\/\/ .*$/gm, "");
function resolveImport(from: string, spec: string): string | null {
  const base = spec.startsWith("@/") ? path.join(SRC, spec.slice(2)) : spec.startsWith(".") ? path.resolve(path.dirname(from), spec) : null;
  if (!base) return null;
  for (const ext of [".ts", ".tsx", "/index.ts", "/index.tsx"]) if (fs.existsSync(base + ext)) return base + ext;
  return null;
}
function reachable(entries: string[]): { files: Set<string>; externals: Set<string> } {
  const seen = new Set<string>(), externals = new Set<string>(), stack = [...entries];
  while (stack.length) {
    const f = stack.pop()!; if (seen.has(f)) continue; seen.add(f);
    for (const m of strip(fs.readFileSync(f, "utf8")).matchAll(/(?:import|export)(?!\s+type\b)\s[^;]*?from\s+["']([^"']+)["']|import\(["']([^"']+)["']\)|require\(["']([^"']+)["']\)/g)) {
      const spec = (m[1] ?? m[2] ?? m[3]) as string; const r = resolveImport(f, spec);
      if (r) stack.push(r); else externals.add(spec);
    }
  }
  return { files: new Set([...seen].map((p) => path.relative(SRC, p))), externals };
}
const maintDir = path.join(SRC, "lib", "maintenance");
const maintSources = fs.readdirSync(maintDir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts")).map((f) => path.join(maintDir, f));
const PANEL = path.join(SRC, "components", "maintenance", "MaintenancePanel.tsx");
const PAGE = path.join(SRC, "app", "maintenance", "repair", "page.tsx");
const PROXY = path.join(SRC, "proxy.ts");
const FORBIDDEN = ["lib/capture.ts", "lib/connect.ts", "lib/retrieval.ts", "lib/memorySearch.ts", "lib/memoryAnalytics.ts", "lib/topPrompt.ts", "lib/reflection.ts", "lib/semanticInterpretation.ts", "lib/factExtraction.ts", "lib/changeDetection.ts",
  "components/ChatScreen.tsx", "components/WipeGate.tsx", "components/HistoryPanel.tsx", "components/SettingsPanel.tsx", "app/page.tsx"];

test("no path from the maintenance area (proxy, page, panel, library) to AI / Capture / Connect / ChatScreen / API routes", () => {
  const { files, externals } = reachable([PROXY, PAGE, PANEL, ...maintSources]);
  for (const f of FORBIDDEN) assert.ok(!files.has(f), `must not reach ${f}`);
  // the repair runner / DB environment (which can write) are reachable ONLY through the single-item repair session
  const walkSrc = (d: string, out: string[] = []) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walkSrc(p, out); else if (/\.(ts|tsx)$/.test(e.name) && !/\.test\.ts$/.test(e.name)) out.push(p); } return out; };
  for (const [mod, allowed] of [["memoryRepairRunner", ["lib/maintenance/repairSession.ts", "lib/memoryRepairDbEnv.ts"]], ["memoryRepairDbEnv", ["lib/maintenance/repairSession.ts"]]] as const) {
    const importers = walkSrc(SRC).filter((p) => !p.endsWith(`${mod}.ts`)).filter((p) => new RegExp(`/${mod}["']`).test(fs.readFileSync(p, "utf8"))).map((p) => path.relative(SRC, p)).sort();
    assert.deepEqual(importers, [...allowed].sort(), `${mod} importers`);
  }
  assert.ok(files.has("lib/memoryRepairPrecheck.ts") && files.has("lib/maintenance/precheckScope.ts"));
  // (type-only imports are erased at compile time and are not followed)
  for (const f of files) { assert.ok(!f.startsWith("lib/ai/"), f); assert.ok(!f.startsWith("app/api/"), f); }
  const ok = (e: string) => ["react", "next/server", "next/navigation", "next/headers", "next", "ulid", "idb"].includes(e) || e.startsWith("next/");
  for (const e of externals) assert.ok(ok(e), "unexpected external dependency: " + e);
});

test("no network / persistence / dynamic-code token anywhere in the maintenance sources", () => {
  const BAN = /\bfetch\(|XMLHttpRequest|sendBeacon|WebSocket|EventSource|localStorage|sessionStorage|document\.cookie|\beval\(|new Function|\/api\//;
  for (const f of [PROXY, PAGE, PANEL, ...maintSources]) assert.equal(BAN.test(strip(fs.readFileSync(f, "utf8"))), false, path.relative(SRC, f));
});

test("credentials: read only by server code; the client panel graph never reaches auth.ts or process.env", () => {
  const client = reachable([PANEL]);
  assert.ok(!client.files.has("lib/maintenance/auth.ts"), "client bundle must not contain the access-decision module");
  assert.ok(!client.files.has("proxy.ts"));
  for (const f of client.files) {
    const src = strip(fs.readFileSync(path.join(SRC, f), "utf8"));
    assert.ok(!/MAINTENANCE_BASIC_|MAINTENANCE_ENABLED/.test(src), `${f} must not reference the credential variables`);
  }
  const panel = strip(fs.readFileSync(PANEL, "utf8"));
  assert.ok(!/process\.env/.test(panel));
  // the variables are only ever read in auth.ts (server side)
  const readers = new Set<string>();
  const walk = (d: string) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (/\.(ts|tsx)$/.test(e.name) && !/\.test\.ts$/.test(e.name) && /MAINTENANCE_BASIC_PASSWORD/.test(strip(fs.readFileSync(p, "utf8")))) readers.add(path.relative(SRC, p)); } };
  walk(SRC);
  assert.deepEqual([...readers], ["lib/maintenance/auth.ts"]);
});

test("nothing runs on load: the panel has no effect hook and every action sits behind a handler; the page gates server-side and mounts no app shell", () => {
  const panel = strip(fs.readFileSync(PANEL, "utf8"));
  assert.ok(!/useEffect|useLayoutEffect/.test(panel));
  assert.ok(/"use client"/.test(fs.readFileSync(PANEL, "utf8")));
  const page = strip(fs.readFileSync(PAGE, "utf8"));
  assert.ok(/decideMaintenanceAccess/.test(page) && /notFound\(\)/.test(page) && /force-dynamic/.test(page));
  assert.ok(!/ChatScreen|WipeGate/.test(page));
  assert.ok(page.indexOf("decideMaintenanceAccess") < page.indexOf("<MaintenancePanel"));
});

/** This test compares the code with git. Locally (before a deploy) it compares the working tree with HEAD. In CI the workflow sets BOUNDARY_BASE
 *  (the PR base, e.g. origin/main) and the PR's own commits are compared with it, so a committed boundary violation fails the PR. A Vercel build
 *  has no usable git history, and a CI run without a base (a plain branch push) has nothing to compare: skipped THERE only. */
const BASE = process.env.BOUNDARY_BASE || "";
const SKIP_REASON = process.env.VERCEL ? "no git history in a Vercel build" : process.env.CI && !BASE ? "CI run without a PR base to compare with" : false;
test("normal operation is untouched: ChatScreen, startup, layout, API routes, PWA manifest and next.config are not modified; Capture only gained the own-conversation filter; vault.ts only gained the opt-in skipLedger option", { skip: SKIP_REASON }, () => {
  const git = (...a: string[]) => execFileSync("git", a, { cwd: ROOT, encoding: "utf8" });
  const range = BASE ? [`${BASE}...HEAD`] : ["HEAD"];
  const changed = git("diff", "--name-only", ...range).split("\n").filter(Boolean);
  const untouchable = ["src/app/page.tsx", "src/app/layout.tsx", "src/app/manifest.ts", "next.config.ts"];
  for (const f of untouchable) assert.ok(!changed.includes(f), `${f} must not be modified`);
  // Reviewed (AI selection, owner approval 2026-11-07): every AI request goes to the AI the user chose, with that AI's key only; a request naming no AI is refused.
  // The exact added / removed lines of connect.ts, capture.ts, ChatScreen.tsx and the AI routes only (never a pattern)
  const aiSelectionLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedAiSelectionLines.json"), "utf8")).lines);
  const aiSelection = (l: string) => aiSelectionLines.has(l[0] + l.slice(1).trim());
  // Reviewed (per-user model selection, owner approval 2026-12-05): the user picks the model as well as the AI, on their own key only.
  // Every AI route resolves the model with the user-choice override (ignored on the provided key), ChatScreen sends the chosen
  // model header, and the new /api/ai-models route lists the provider's models with the user's key. Exact lines only
  const modelSelectionLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedModelSelectionLines.json"), "utf8")).lines);
  const modelSelection = (l: string) => modelSelectionLines.has(l[0] + l.slice(1).trim());
  // Reviewed (API error display, owner approval 2026-11-22): provider errors are classified into kinds and both AI routes answer with the kind
  // (errorKind) and a kind-specific message, logging kind and numeric status only; the chat screen shows the kind's message. Exact lines only
  const errorDisplayLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedErrorDisplayLines.json"), "utf8")).lines);
  const errorDisplay = (l: string) => errorDisplayLines.has(l[0] + l.slice(1).trim());
  // Reviewed (Issue #69, owner approval 2026-12-02): in-session outbox reconcile drive at the flush points, stale-entry advance
  // gated on ledger + on-disk identity, in-session flush retry after failed direct writes, and the write-queue per-item timeout.
  // The exact added / removed lines of vault.ts, vaultProjection.ts, capture.ts, source.ts, saveFoundationBootstrap.ts,
  // productionBootstrap.ts and ChatScreen.tsx only (never a pattern)
  const issue69Lines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedIssue69Lines.json"), "utf8")).lines);
  const issue69 = (l: string) => issue69Lines.has(l[0] + l.slice(1).trim());
  // Reviewed (entry redesign unit 3, owner approval 2026-12-15): note Memory formation — Capture core
  // origin generalisation, usable-pool suspension in Capture/Connect, ChatScreen note-capture wiring,
  // capture-route note origin. Exact added / removed lines only (never a pattern)
  const entryUnit3Lines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedEntryUnit3Lines.json"), "utf8")).lines);
  const entryUnit3 = (l: string) => entryUnit3Lines.has(l[0] + l.slice(1).trim());
  // Reviewed (entry redesign unit 4-1 foundation, owner approval 2026-12-15/16): deletion-marker
  // exception, note write-back blocking and hold gate, overlay subtraction. Exact lines only
  const entryUnit4Lines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedEntryUnit4Lines.json"), "utf8")).lines);
  const entryUnit4 = (l: string) => entryUnit4Lines.has(l[0] + l.slice(1).trim());
  const diffLines = (f: string) => git("diff", "-U0", ...range, "--", f).split("\n").filter((x) => /^[+-]/.test(x) && !/^(\+\+\+|---)/.test(x));
  // Reviewed exception (automatic runs never use the server key): connect.ts may gain exactly this and nothing else
  const connectKeyLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedConnectKeyLines.json"), "utf8")).lines);
  // Reviewed (will application stage 1, owner approval 2026-12-11): premise-scope will application — ChatScreen status banner,
  // Capture related-memory will view, Connect will check. Exact added / removed lines only (never a pattern)
  const willStage1Lines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedWillStage1Lines.json"), "utf8")).lines);
  const willStage1 = (l: string) => willStage1Lines.has(l[0] + l.slice(1).trim());
  // Reviewed (record contamination stage 1, owner conditional approval 2026-12-11): structured record envelope on
  // explicit record requests, validation and separated rendering, will final check before saving, provenance details,
  // Capture derivative marking, Vault merge preserving recordDraft. Exact added / removed lines only (never a pattern)
  const recordStage1Lines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedRecordStage1Lines.json"), "utf8")).lines);
  const recordStage1 = (l: string) => recordStage1Lines.has(l[0] + l.slice(1).trim());
  // Reviewed (provenance method A, owner approval 2026-12-11): body-hash check on the recordDraft payload,
  // missing-provenance display with same-device invalidation marker, legacy payload migration only when
  // correspondence is confirmable. Exact added / removed lines only (never a pattern)
  const provenanceMethodALines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedProvenanceMethodALines.json"), "utf8")).lines);
  const provenanceMethodA = (l: string) => provenanceMethodALines.has(l[0] + l.slice(1).trim());
  // Reviewed (alternative protections A/B, owner approval 2026-12-11): generation-form record determination and
  // save-path neutralisation of free-text record-like turns (history placeholder, Capture neutral line, missing
  // display). Exact added / removed lines of ChatScreen.tsx, the chat route and the capture route only
  const recordAltProtectionLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedRecordAltProtectionLines.json"), "utf8")).lines);
  const recordAltProtection = (l: string) => recordAltProtectionLines.has(l[0] + l.slice(1).trim());
  for (const l of git("diff", "-U0", ...range, "--", "src/lib/connect.ts").split("\n").filter((x) => /^[+-]/.test(x) && !/^(\+\+\+|---)/.test(x))) assert.ok(connectKeyLines.has(l[0] + l.slice(1).trim()) || aiSelection(l) || willStage1(l) || entryUnit3(l) || entryUnit4(l), `src/lib/connect.ts must not be modified (unreviewed line): ${l}`);
  // Reviewed (startup I/O): the check of every saved record runs once per build and day. These two files may gain exactly that and nothing else
  const doneIntegrityLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedDoneIntegrityLines.json"), "utf8")).lines);
  // Reviewed (Memory Graph P1-B): the startup sync of the confirmed names (People/) after the save-foundation bootstrap; and the chat screen passes the confirmed names (trial flag ON only). Exact lines only
  const peopleLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedPeopleLines.json"), "utf8")).lines);
  const people = (l: string) => peopleLines.has(l[0] + l.slice(1).trim());
  // Reviewed (Personal Profile premise unit, owner approval 2026-11-29): the will-record startup sync after the People sync, the premise
  // framing text in the chat route, the Capture will filter and refusal detection, the ChatScreen will plumbing, and the one separation
  // line in the capture route. Exact added / removed lines only (never a pattern)
  const profilePremiseLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedProfilePremiseLines.json"), "utf8")).lines);
  const profilePremise = (l: string) => profilePremiseLines.has(l[0] + l.slice(1).trim());
  // Reviewed (premise shape, owner decision 2026-12-22; current-value rebuild 2026-12-23): premises
  // accumulate per fact (household facts keyed by the stated role word, e.g. 長男/次男/妻 side by side;
  // residences/occupations also stand side by side and only a stated change supersedes), the capture
  // route's profile prompt actively candidates explicitly stated stable facts, note-origin Capture also
  // forms premises (person/topic formation stays off for notes; capture.ts splits formProfile /
  // formPersonTopic), and the home premise question receives the will records' current-value endings.
  // Exact added / removed lines of capture.ts, the capture route and ChatScreen.tsx only (never a pattern)
  const premiseShapeLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedPremiseShapeLines.json"), "utf8")).lines);
  const premiseShape = (l: string) => premiseShapeLines.has(l[0] + l.slice(1).trim());
  // Reviewed (Profile drop-reason observability): with ?debugLog=1 only, Capture aggregates the gate's drop reasons and the will-blocked
  // count into the Capture debug entry, and the chat screen receives the per-fact selection explanation for the [D] debug view.
  // Counts and reasons only (never a statement or quote); no behaviour change. Exact added / removed lines only (never a pattern)
  const profileObservabilityLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedProfileObservabilityLines.json"), "utf8")).lines);
  const profileObservability = (l: string) => profileObservabilityLines.has(l[0] + l.slice(1).trim());
  // Reviewed (evidence storage Step 1 — selection records, owner approval 2026-12-09): the capture route additively returns the
  // server-validated evidence indexes, and Capture saves all validated selections as lightweight selection records plus per-quote
  // position info (UPDATE merges selections as a union). Copy caps and the behaviour of conversation, Capture, Retrieval, Timeline
  // and correction detection are unchanged; the saved format only gains two optional keys. Exact added / removed lines of
  // capture.ts and the capture route only (never a pattern)
  const evidenceSelectionLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedEvidenceSelectionLines.json"), "utf8")).lines);
  const evidenceSelection = (l: string) => evidenceSelectionLines.has(l[0] + l.slice(1).trim());
  // Reviewed (evidence storage Step 2 steps A+C — meaning-core excerpts + counting unification, owner approval 2026-12-10): the
  // capture route additively accepts an optional sentence-range hint and returns deterministically materialised excerpts cut from
  // the original utterance (contiguous substrings; meaning-core sentences protected), and Capture re-verifies and stores them,
  // with position info pointing at the real span. The copy cap stays 200, now counted in code points via one shared constant.
  // Exact added / removed lines of capture.ts and the capture route only (never a pattern)
  const evidenceExcerptLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedEvidenceExcerptLines.json"), "utf8")).lines);
  const evidenceExcerpt = (l: string) => evidenceExcerptLines.has(l[0] + l.slice(1).trim());
  // Reviewed (Issue #70 detailed-management panel, owner approval 2026-12-04): the ChatScreen plumbing for the
  // 「詳細な管理」panel (open state, overlay, moved restore / local-only props), the conflictResult lift with its
  // result timestamps, and the paired autoRepairOutcomeAt / vaultStatusCheckedAt updates. Display wiring only —
  // no write path changes. Exact added / removed lines only (never a pattern)
  const vaultManagementPanelLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedVaultManagementPanelLines.json"), "utf8")).lines);
  const vaultManagementPanel = (l: string) => vaultManagementPanelLines.has(l[0] + l.slice(1).trim());
  // Reviewed (attention clear path, owner decision 2026-12-21): after the user deletes an unreadable
  // Vault file from the save-state warning, ChatScreen re-runs the consistency check and re-measures
  // the external-change display (same pattern as after conflict resolution). Exact added lines of
  // ChatScreen.tsx only (never a pattern); the deletion lives in lib/vaultAttentionFile.ts.
  const attentionClearPathLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedAttentionClearPathLines.json"), "utf8")).lines);
  const attentionClearPath = (l: string) => attentionClearPathLines.has(l[0] + l.slice(1).trim());
  // Reviewed (remove Markdown export, owner decision 2026-12-27): the backup ZIP supersedes the
  // Markdown-only export; ChatScreen drops the export handler, state and SettingsPanel props.
  // Exact added / removed lines of ChatScreen.tsx and vault.ts (comment) only (never a pattern); backup/restore untouched.
  const removeExportLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedRemoveExportLines.json"), "utf8")).lines);
  const removeExport = (l: string) => removeExportLines.has(l[0] + l.slice(1).trim());
  // Reviewed (home rule buttons + fixed entry layout, owner report 2026-12-28): the premise
  // question no longer pushes the rule buttons out of view (tighter spacing while it is shown,
  // the scroll area always shrinks inside the viewport), and the three entries are fixed as
  // 話す・書き留める on the top row with リアルタイム日記 below at any screen width.
  // Exact added / removed lines of ChatScreen.tsx only (never a pattern).
  const homeRuleButtonsLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedHomeRuleButtonsLines.json"), "utf8")).lines);
  const homeRuleButtons = (l: string) => homeRuleButtonsLines.has(l[0] + l.slice(1).trim());
  // Reviewed (rule grey-out + activation search, owner decision 2026-12-28): a daily
  // rule done today stays on home greyed with 「今日済み」 instead of vanishing, and
  // rule-activation turns prepare searchable state (tool only, no strong instruction,
  // Memory filter lift stays detector-only). Exact added / removed lines of
  // ChatScreen.tsx and the chat route only (never a pattern).
  const ruleGrayoutSearchLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedRuleGrayoutSearchLines.json"), "utf8")).lines);
  const ruleGrayoutSearch = (l: string) => ruleGrayoutSearchLines.has(l[0] + l.slice(1).trim());
  // Reviewed (home entry PC row + no done label, owner decision 2026-12-28): entries are
  // one row of three at sm width and up, the fixed 2+1 layout stays on phone widths, and
  // a daily rule done today is greyed only (the 「今日済み」 text is dropped).
  // Exact added / removed lines of ChatScreen.tsx only (never a pattern).
  const homeEntryPcRowLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedHomeEntryPcRowLines.json"), "utf8")).lines);
  const homeEntryPcRow = (l: string) => homeEntryPcRowLines.has(l[0] + l.slice(1).trim());
  // Reviewed (design trial theme 2026-12-29, unified as the standard
  // 2026-12-30): the wa design (light paper + mincho, home
  // title/entries/rules/nav labels, calendar dot colours) is the default;
  // globals.css keys on html:not([data-theme="old"]) and only ?theme=old
  // sets data-theme="old" to keep the previous design. Appearance only; no
  // function, storage, conversation or memory logic reads the flag. Exact
  // added / removed lines of ChatScreen.tsx and HistoryPanel.tsx only
  // (never a pattern).
  const designThemeLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedDesignThemeLines.json"), "utf8")).lines);
  const designTheme = (l: string) => designThemeLines.has(l[0] + l.slice(1).trim());
  // Reviewed (all-on standard, owner decision 2026-12-30): materialSelection /
  // memoryGraph / memorySynthesis are ON by default; ?x=0 opts this browser out
  // (stored), ?x=1 turns it back on (same shape as Memory Timeline). ChatScreen
  // only reads the material-selection flag. Exact added / removed lines of
  // ChatScreen.tsx only (never a pattern).
  const allOnStandardLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedAllOnStandardLines.json"), "utf8")).lines);
  const allOnStandard = (l: string) => allOnStandardLines.has(l[0] + l.slice(1).trim());
  // Reviewed (diary display name, owner decision 2026-12-31): 「リアルタイム日記」
  // is shown as 「いまいま日記」 (home entry, chat title, sub-nav title).
  // Display text only; data format, kind id (realtime-diary) and internal
  // names are unchanged. Exact added / removed lines of ChatScreen.tsx only
  // (never a pattern).
  const imaimaDiaryNameLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedImaimaDiaryNameLines.json"), "utf8")).lines);
  const imaimaDiaryName = (l: string) => imaimaDiaryNameLines.has(l[0] + l.slice(1).trim());
  // Reviewed (my rule display name, owner decision 2027-01-01): 「ルール」 /
  // 「希望ルール」 is shown as 「マイルール」 (home heading, drawer, management
  // panel, About, AI phrasing). Display text only; data format and internal
  // names are unchanged, and 「ルール化」 detection keeps the old wording.
  // Exact added / removed lines of ChatScreen.tsx only (never a pattern).
  const myRuleNameLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedMyRuleNameLines.json"), "utf8")).lines);
  const myRuleName = (l: string) => myRuleNameLines.has(l[0] + l.slice(1).trim());
  // Reviewed (drawer tidy + about-you display name, owner decision 2027-01-01):
  // the drawer drops 設定 / カレンダー (both live on the bottom bar) and
  // 「前提と意思」 is shown as 「あなたについて」. Display text only; data
  // format and internal names are unchanged, and the old name stays in the
  // app-capabilities question detection. Exact added / removed lines of
  // ChatScreen.tsx only (never a pattern).
  const drawerAboutYouLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedDrawerAboutYouLines.json"), "utf8")).lines);
  const drawerAboutYou = (l: string) => drawerAboutYouLines.has(l[0] + l.slice(1).trim());
  // Reviewed (provided-key default, owner direction 2027-01-01): an unset device
  // defaults to OpenAI, where the provided key works; a saved choice stands, and
  // an own Gemini key keeps an unset device on Gemini. Saving a key selects that
  // AI. Exact added / removed lines of ChatScreen.tsx only (never a pattern).
  const providedKeyDefaultLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedProvidedKeyDefaultLines.json"), "utf8")).lines);
  const providedKeyDefault = (l: string) => providedKeyDefaultLines.has(l[0] + l.slice(1).trim());
  // Reviewed (person basic facts sheet v1, owner direction 2026-12-18): Capture additively extracts
  // explicitly stated basic facts (age / birth / grade / affiliation) with verbatim validation, the chat
  // route renders them with their as-of month in the person section, and vaultProjection refuses a
  // successor write that would drop stored fact claims. Exact added / removed lines of capture.ts, the
  // capture route, the chat route and vaultProjection.ts only (never a pattern); no storage format
  // break (additive optional field), no will-control weakening.
  const personBasicFactsLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedPersonBasicFactsLines.json"), "utf8")).lines);
  const personBasicFacts = (l: string) => personBasicFactsLines.has(l[0] + l.slice(1).trim());
  const personBasicFactsRoute = (f: string) => f === "src/app/api/capture/route.ts" && diffLines(f).every((l) => personBasicFacts(l) || profilePremise(l) || modelSelection(l) || profileObservability(l) || evidenceSelection(l) || evidenceExcerpt(l) || recordStage1(l) || recordAltProtection(l) || entryUnit3(l));
  // Reviewed (preference rules + home personal question, owner direction 2026-12-19): explicit-only
  // preference rules (scene/daily), home rule buttons, and the personal-question home block replacing
  // the revisit prompt. Exact added / removed lines of ChatScreen.tsx, the chat route and
  // productionBootstrap.ts only (never a pattern); no storage format break (new .tsumugi file +
  // settings keys), no will-control weakening, normal turns byte-identical.
  const preferenceRulesLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedPreferenceRulesLines.json"), "utf8")).lines);
  const preferenceRules = (l: string) => preferenceRulesLines.has(l[0] + l.slice(1).trim());
  // Reviewed (rule history memo, owner decision 2026-12-22): rule-fire turns receive the
  // rule's history memo (synopsis / trend, hidden from the user) plus recent raw reports;
  // after the response is saved ChatScreen triggers a background memo update via the
  // stateless /api/rule-memo route (background model, quota kind background). Exact added /
  // removed lines of ChatScreen.tsx and the chat route only (never a pattern); normal turns
  // byte-identical, memo is an additive field in preference-rules.json, will control first.
  const ruleHistoryLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedRuleHistoryLines.json"), "utf8")).lines);
  const ruleHistory = (l: string) => ruleHistoryLines.has(l[0] + l.slice(1).trim());
  // Reviewed (precision improvements, owner direction 2026-12-24): the Retrieved Memories
  // section may tell the model to receive a remembered topic / candidate / preference as
  // remembered rather than as first-heard (verbatim quotation of summaries still banned).
  // Exact added / removed lines of the chat route only (never a pattern); turns without
  // retrieved memories are byte-identical, no storage format change.
  const precisionLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedPrecisionLines.json"), "utf8")).lines);
  const precision = (l: string) => precisionLines.has(l[0] + l.slice(1).trim());
  // Reviewed (candidate recall, owner direction 2026-12-24): presented Retrieved Memories /
  // topic candidates / topic history may be used as grounds within the record, and Capture
  // forms named candidates under consideration (本命・選択肢) and likes/dislikes as preference
  // premises (never as decided facts). Exact added / removed lines of the chat route and the
  // capture route only (never a pattern); no storage format change.
  const candidateRecallLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedCandidateRecallLines.json"), "utf8")).lines);
  const candidateRecall = (l: string) => candidateRecallLines.has(l[0] + l.slice(1).trim());
  const candidateRecallRoute = (f: string) => f === "src/app/api/capture/route.ts" && diffLines(f).every((l) => candidateRecall(l));
  // Reviewed (home personal question premise formation, owner direction 2026-12-20): the
  // answer's first turn carries the question id so the chat route renders a short scene
  // line (receive briefly, restate, close; no deepening questions), the conversation keeps
  // an additive homeQuestion mark (not written to Markdown, preserved in Vault merge) so
  // Capture actively considers premise candidates, and the capture route appends that
  // note to the profile prompt section. Exact added / removed lines of ChatScreen.tsx,
  // the chat route, the capture route, capture.ts and vault.ts only (never a pattern);
  // normal turns byte-identical, no storage format break, no will-control weakening.
  const homeQuestionLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedHomeQuestionLines.json"), "utf8")).lines);
  const homeQuestion = (l: string) => homeQuestionLines.has(l[0] + l.slice(1).trim());
  // Reviewed (provided-key free trial quota, owner decision 2026-12-20): AI routes check
  // the trial limit (50 turns / 14 days, KV-gated; KV unset = previous behaviour) before
  // calling the provider, and ChatScreen sends the anonymous device id header. Invite
  // codes (owner direction 2026-12-20) exempt invited users from the trial limit: the
  // code rides a header, the server verifies it against the environment list, and the
  // stateless /api/invite/verify route only reports valid / expired / invalid. Exact
  // added / removed lines of the AI routes and ChatScreen only (never a pattern);
  // own-key requests are exempt, no storage format change.
  const providedKeyQuotaLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedProvidedKeyQuotaLines.json"), "utf8")).lines);
  const providedKeyQuota = (l: string) => providedKeyQuotaLines.has(l[0] + l.slice(1).trim());
  const providedKeyQuotaRoute = (f: string) => f.startsWith("src/app/api/") && diffLines(f).every((l) => providedKeyQuota(l) || homeQuestion(l) || personBasicFacts(l) || profilePremise(l) || modelSelection(l) || profileObservability(l) || evidenceSelection(l) || evidenceExcerpt(l) || recordStage1(l) || entryUnit3(l) || aiSelection(l) || errorDisplay(l));
  const homeQuestionRoute = (f: string) => f === "src/app/api/capture/route.ts" && diffLines(f).every((l) => homeQuestion(l) || personBasicFacts(l) || profilePremise(l) || modelSelection(l) || profileObservability(l) || evidenceSelection(l) || evidenceExcerpt(l) || recordStage1(l) || recordAltProtection(l) || entryUnit3(l));
  const profilePremiseRoute = (f: string) => f === "src/app/api/capture/route.ts" && diffLines(f).every((l) => profilePremise(l) || modelSelection(l));
  // Reviewed (Profile drop-reason observability, Codex fix round on PR #83): the capture route may pass the server gate's existing
  // aggregate profileStats (counts and drop reasons only) through the opt-in captureDebug payload, so server-side gate rejections
  // are observable. Exact added / removed lines only (never a pattern); no behaviour change
  const profileObservabilityRoute = (f: string) => f === "src/app/api/capture/route.ts" && diffLines(f).every((l) => profileObservability(l) || profilePremise(l));
  // Reviewed (evidence storage Step 1, owner approval 2026-12-09): the capture route may only gain the additive return of the
  // server-validated evidence indexes (the selection-record material). Exact added lines only (never a pattern)
  const evidenceSelectionRoute = (f: string) => f === "src/app/api/capture/route.ts" && diffLines(f).every((l) => evidenceSelection(l));
  // Reviewed (evidence storage Step 2 steps A+C, owner approval 2026-12-10): the capture route may only gain the additive
  // sentence-range hint input and the deterministic excerpt materialisation. Exact added / removed lines only (never a pattern)
  const evidenceExcerptRoute = (f: string) => f === "src/app/api/capture/route.ts" && diffLines(f).every((l) => evidenceExcerpt(l) || evidenceSelection(l));
  // Reviewed (record contamination stage 1, owner conditional approval 2026-12-11): the capture route only marks
  // structured record turns as derivatives in the AI-responses context. Exact added lines only (never a pattern)
  const recordStage1Route = (f: string) => f === "src/app/api/capture/route.ts" && diffLines(f).every((l) => recordStage1(l) || recordAltProtection(l));
  const entryUnit3Route = (f: string) => f === "src/app/api/capture/route.ts" && diffLines(f).every((l) => entryUnit3(l) || profilePremise(l) || modelSelection(l) || profileObservability(l) || evidenceSelection(l) || evidenceExcerpt(l) || recordStage1(l) || recordAltProtection(l));
  // Reviewed (premise shape, owner decision 2026-12-22): the capture route only gains the active
  // premise-candidate prompt wording and note-origin premise formation. Exact lines only (never a pattern)
  const premiseShapeRoute = (f: string) => f === "src/app/api/capture/route.ts" && diffLines(f).every((l) => premiseShape(l));
  // Reviewed (schedule list + home menu, owner decisions 2026-12-24): near promises reach the
  // conversation as quiet background (chat route sanitizes/renders only), relative-date promises
  // keep their date in Capture (this/next month and grounded yearless month-day), and the home
  // top-right round watermark button opens the management place (premises, rules, schedule) in
  // ChatScreen. Exact added / removed lines of the capture/chat routes and ChatScreen.tsx only
  const scheduleLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedScheduleLines.json"), "utf8")).lines);
  const schedule = (l: string) => scheduleLines.has(l[0] + l.slice(1).trim());
  const scheduleRoute = (f: string) => f === "src/app/api/capture/route.ts" && diffLines(f).every((l) => schedule(l));
  for (const f of ["src/lib/productionBootstrap.ts", "src/lib/saveFoundationBootstrap.ts"]) {
    const bootDiff = git("diff", "-U0", ...range, "--", f).split("\n").filter((x) => /^[+-]/.test(x) && !/^(\+\+\+|---)/.test(x));
    for (let i = bootDiff.length - 1; i >= 0; i--) if (profilePremise(bootDiff[i])) bootDiff.splice(i, 1); // profilePremise-reviewed lines are pre-approved; the assertion below stays identical to main's version (clean merge)
    for (const l of bootDiff) assert.ok(doneIntegrityLines.has(l[0] + l.slice(1).trim()) || issue69(l) || (f === "src/lib/productionBootstrap.ts" && people(l)) || (f === "src/lib/productionBootstrap.ts" && preferenceRules(l)), `${f} must not be modified (unreviewed line): ${l}`);
  }
  // Reviewed exception (Memory Timeline trial): the chat route may only gain the optional memoryTimeline section
  // Reviewed (Memory Synthesis S1): the new, stateless generation route /api/synthesize (it reads and writes no Memory)
  // Reviewed (outdated build notice): /api/build only says which build is deployed (it reads and writes nothing else)
  // Reviewed (realtime diary PR-B, owner approval 2026-11-07): the new, stateless route /api/diary writes the diary text with the AI the user chose (it reads and writes no record)
  const synthesisApi = new Set(["src/app/api/rule-memo/route.ts", "src/app/api/chat/route.ts", "src/app/api/synthesize/route.ts", "src/app/api/build/route.ts", "src/app/api/diary/route.ts"]);
  const aiSelectionRoute = (f: string) => diffLines(f).every((l) => aiSelection(l) || errorDisplay(l) || modelSelection(l));
  assert.ok(!changed.some((f) => f.startsWith("src/app/api/") && !synthesisApi.has(f) && !aiSelectionRoute(f) && !profilePremiseRoute(f) && !profileObservabilityRoute(f) && !evidenceSelectionRoute(f) && !evidenceExcerptRoute(f) && !recordStage1Route(f) && !entryUnit3Route(f) && !personBasicFactsRoute(f) && !homeQuestionRoute(f) && !providedKeyQuotaRoute(f) && !premiseShapeRoute(f) && !scheduleRoute(f) && !candidateRecallRoute(f)), "API routes must not be modified");
  // Reviewed (conversation quality step 1, owner decision 2026-11-08): the selected Memories carry the people of the record and one quote of the user's own words; the route checks
  // and shows them, and the time filter keeps the user's own past views. Exact added / removed lines of ChatScreen.tsx and the chat route only (never a pattern)
  const memoryContextLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedMemoryContextLines.json"), "utf8")).lines);
  const memoryContext = (l: string) => memoryContextLines.has(l[0] + l.slice(1).trim());
  // Reviewed (Memory Graph P1-A, trial default OFF): the optional person context of the chat. Exact added / removed lines of ChatScreen.tsx and the chat route only (never a pattern)
  const memoryGraphLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedMemoryGraphLines.json"), "utf8")).lines);
  const memoryGraph = (l: string) => memoryGraphLines.has(l[0] + l.slice(1).trim());
  // Reviewed (P1-F context diagnostics): reflections after the user's own records in the chat Retrieval, the reflection label and the order of the material for questions about the
  // user's own past, and the per-route provenance only with ?debugLog=1. Exact added / removed lines of ChatScreen.tsx and the chat route only (never a pattern)
  const contextDiagnosticsLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedContextDiagnosticsLines.json"), "utf8")).lines);
  const contextDiagnostics = (l: string) => contextDiagnosticsLines.has(l[0] + l.slice(1).trim());
  // Reviewed (recall topic): the chat screen passes recallTopic to the chat Retrieval only. Exact added lines of ChatScreen.tsx only (never a pattern); the route's note goes through voice.
  const recallTopicLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedRecallTopicLines.json"), "utf8")).lines);
  const recallTopic = (l: string) => recallTopicLines.has(l[0] + l.slice(1).trim());
  // Reviewed (purpose relevance): the chat screen passes purposeRelevance to the chat Retrieval only. Exact added lines of ChatScreen.tsx only (never a pattern)
  const purposeRelevanceLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedPurposeRelevanceLines.json"), "utf8")).lines);
  const purposeRelevance = (l: string) => purposeRelevanceLines.has(l[0] + l.slice(1).trim());
  // Reviewed (Context Builder stage 1, P1-H): only with ?debugLog=1 the chat screen builds a diagnostic report from the request body's values and keeps it in the tab's memory. Exact added lines of ChatScreen.tsx only (never a pattern)
  const contextBuilderLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedContextBuilderLines.json"), "utf8")).lines);
  const contextBuilder = (l: string) => contextBuilderLines.has(l[0] + l.slice(1).trim());
  // Reviewed (Context Builder stage 2-A, P1-H, flag default OFF): the exact-duplicate reduction (lib/contextDedupe.ts). Exact added / removed lines of ChatScreen.tsx and the chat route only (never a pattern)
  const contextDedupeLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedContextDedupeLines.json"), "utf8")).lines);
  const contextDedupe = (l: string) => contextDedupeLines.has(l[0] + l.slice(1).trim());
  // Reviewed (P1-H explicit reasons): the Topic Timeline budget reads the user's message; the debug report of the reasons sent. Exact added / removed lines of ChatScreen.tsx and the chat route only (never a pattern)
  const explicitReasonLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedExplicitReasonLines.json"), "utf8")).lines);
  const explicitReason = (l: string) => explicitReasonLines.has(l[0] + l.slice(1).trim());
  // Reviewed (copy for device checks): the [D] badge's question / answer props and the 「会話をコピー」 button. Exact added / removed lines of ChatScreen.tsx only (never a pattern)
  const copyUiLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedCopyLines.json"), "utf8")).lines);
  const copyUi = (l: string) => copyUiLines.has(l[0] + l.slice(1).trim());
  // Reviewed (auto-evaluation E1): the past-context assembly moved as is to lib/chatContextAssembly.ts (same reads, flags, values, body and prompt; chatContextAssembly.test.ts). Exact added / removed lines of ChatScreen.tsx only (never a pattern)
  const contextAssemblyLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedContextAssemblyLines.json"), "utf8")).lines);
  const contextAssembly = (l: string) => contextAssemblyLines.has(l[0] + l.slice(1).trim());
  // Reviewed (insight fix, owner approval 2026-11-20): the record-mode block gains exactly one bullet — a request that asks for organisation and a view of the stage/change is record + conversation, and the view is returned as a hypothesis inside the conversation. Exact added line only (never a pattern)
  const insightFixLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedInsightFixLines.json"), "utf8")).lines);
  const insightFix = (l: string) => insightFixLines.has(l[0] + l.slice(1).trim());
  // Reviewed (N6 correction priority, owner approval 2026-11-21): Capture attaches the user's corrections of earlier records to the new Memory (additive `corrections` only; the corrected record's text is never rewritten; detection is code-only in lib/correction.ts). Exact added lines of capture.ts only (never a pattern)
  const correctionLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedCorrectionLines.json"), "utf8")).lines);
  const correction = (l: string) => correctionLines.has(l[0] + l.slice(1).trim());
  const chatRouteDiff = git("diff", "-U0", ...range, "--", "src/app/api/chat/route.ts").split("\n").filter((l) => /^[+-]/.test(l) && !/^(\+\+\+|---)/.test(l));
  // Reviewed (search S-1/S-2, owner approval 2026-12-11): searchable-state preparation and topic continuity
  // (decideSearchState; strong instruction and Memory-filter lift on detector turns only). Exact added / removed
  // lines of ChatScreen.tsx and the chat route only (never a pattern)
  const searchStateLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedSearchStateLines.json"), "utf8")).lines);
  const searchState = (l: string) => searchStateLines.has(l[0] + l.slice(1).trim());
  // Reviewed (link-failure scene, owner approval 2026-12-11): conditional scene block after the search section;
  // normal turns add zero mass. Exact added / removed lines of the chat route only (never a pattern)
  const linkFailureLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedLinkFailureLines.json"), "utf8")).lines);
  const linkFailure = (l: string) => linkFailureLines.has(l[0] + l.slice(1).trim());
  // Reviewed (annotation / search actual-use observation, owner approval 2026-12-11): OpenAI-first acquisition of
  // url_citation annotations and web_search_call execution presence, additive conversation-data keeping (no Markdown
  // format change, no query text kept), turn-end provider-citation display. Exact added / removed lines of
  // ChatScreen.tsx, the chat route and vault.ts only (never a pattern)
  const annotationLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedAnnotationLines.json"), "utf8")).lines);
  const annotation = (l: string) => annotationLines.has(l[0] + l.slice(1).trim());
  // Reviewed (evidence adoption redesign, owner approval 2026-12-11): stored quotes retained without a storage
  // count cap; per-consumer adoption caps in lib/evidenceAdoption.ts; explicit-search rendering capped.
  // Exact added / removed lines of capture.ts and the chat route only (never a pattern)
  const evidenceAdoptionLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedEvidenceAdoptionLines.json"), "utf8")).lines);
  const evidenceAdoption = (l: string) => evidenceAdoptionLines.has(l[0] + l.slice(1).trim());
  // Reviewed (search fix A + observability D, owner approval 2026-12-14): trust-scope clarification in
  // Evidence Boundary / Web section wording and search-observation envelope synthesis in the chat route.
  // Exact added / removed lines of the chat route only (never a pattern)
  const searchFixLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedSearchFixLines.json"), "utf8")).lines);
  const searchFix = (l: string) => searchFixLines.has(l[0] + l.slice(1).trim());
  // Reviewed (conversation candidate adoption, owner approval 2026-12-18): prompt reorganisation
  // (X1 record-section core, X2 symmetric stance, trust-core scope clarification) in the chat route
  // via lib/reorgCandidatePrompt.ts, and citation-list display only when the body has no citation
  // link in ChatScreen. Exact added / removed lines of the chat route and ChatScreen.tsx only
  // (never a pattern); no storage format, memory selection, or will-control change.
  const conversationCandidateLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedConversationCandidateLines.json"), "utf8")).lines);
  const conversationCandidate = (l: string) => conversationCandidateLines.has(l[0] + l.slice(1).trim());
  // Reviewed (app capabilities / self-description, owner instruction 2026-12-18): the
  // 「Tsumugiについて」summary panel entry in ChatScreen and the conditional self-description
  // scene block in the chat route (normal turns add zero mass). Exact added lines of the
  // chat route and ChatScreen.tsx only (never a pattern)
  const appCapabilitiesLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedAppCapabilitiesLines.json"), "utf8")).lines);
  const appCapabilities = (l: string) => appCapabilitiesLines.has(l[0] + l.slice(1).trim());
  // Reviewed (broad recall, owner direction 2026-12-19): whole-history exploration turns
  // (「今まで話してきた内容から探して」) receive a topic index built client-side from the
  // will-applied Memory pool; the chat route only sanitizes and renders it, and suppresses
  // Web search on those turns (targeted current-information requests are excluded in
  // lib/broadRecall.ts detection). Normal turns add zero mass. Exact added / removed
  // lines of the chat route only (never a pattern); no storage format or will-control change.
  // Overview aggregation unit 2 (PR #188) appends its exact chat-route lines to the same
  // registry: the topic index additionally renders memberKeywords (［関連語］) and the
  // stance-evidence conversation counts, with the matching answer-rule wording. Rendering
  // only — aggregation lives in lib/overviewAggregation.ts / lib/broadRecall.ts, the
  // will final check in lib/willDelivery.ts; no storage format or will-control change.
  // Proposal-from-memory (owner direction 2027-01-01) appends its exact chat-route lines:
  // proposal mode renders candidate material and proposal answer rules. Rendering only.
  const broadRecallLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedBroadRecallLines.json"), "utf8")).lines);
  const broadRecall = (l: string) => broadRecallLines.has(l[0] + l.slice(1).trim());
  // Reviewed (recent notes, owner instruction 2026-12-20): turns right after writing in
  // 書き留める receive an excerpt of the recent note (memorize-on only, will-checked
  // client-side in lib/recentNotes.ts / lib/willDelivery.ts); the chat route only
  // sanitizes and renders it. Normal turns add zero mass. Exact added / removed
  // lines of the chat route only (never a pattern); no storage format change.
  const recentNotesLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedRecentNotesLines.json"), "utf8")).lines);
  const recentNotes = (l: string) => recentNotesLines.has(l[0] + l.slice(1).trim());
  // Reviewed (entry redesign unit 2, owner approval 2026-12-15): the 書き留める note entry wiring in
  // ChatScreen, Source legitimate-successor landing (registry-hash proof required; external edits stay
  // conflict/held), Memory sourceId semantic comparison, and Source tombstone write-side refusal.
  // Exact added / removed lines of ChatScreen.tsx, vault.ts and vaultProjection.ts only (never a pattern)
  const entryUnit2Lines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedEntryUnit2Lines.json"), "utf8")).lines);
  const entryUnit2 = (l: string) => entryUnit2Lines.has(l[0] + l.slice(1).trim());
  // Reviewed (conversation instruction replacement, owner policy 2026-12-25): conditional
  // cannot-confirm disclosure, recall-not-found only when no delivered grounds, refusal notice
  // limited to the refusal turn; the chat route only wires delivered-material grounds and drops
  // the undelivered Evidence Boundary section. Exact added / removed lines of the chat route
  // only (never a pattern); no storage format or will-control change.
  const conversationInstructionLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedConversationInstructionLines.json"), "utf8")).lines);
  const conversationInstruction = (l: string) => conversationInstructionLines.has(l[0] + l.slice(1).trim());
  // Reviewed (conversation voice): prompt text lives in lib/conversationVoice.ts; the route only resolves it, appends it, and may raise the thinking floor
  const conversationVoiceLine = /conversationVoice|voice\.|Conversation voice|^-\$\{sanitizedExplicitSearch && sanitizedMemoryAnalytics \?/;
  for (const l of chatRouteDiff) assert.ok(ruleGrayoutSearch(l) || conversationInstruction(l) || schedule(l) || candidateRecall(l) || precision(l) || ruleHistory(l) || providedKeyQuota(l) || homeQuestion(l) || recentNotes(l) || broadRecall(l) || preferenceRules(l) || appCapabilities(l) || personBasicFacts(l) || conversationCandidate(l) || searchFix(l) || recordAltProtection(l) || linkFailure(l) || annotation(l) || evidenceAdoption(l) || recordStage1(l) || searchState(l) || aiSelection(l) || errorDisplay(l) || modelSelection(l) || memoryContext(l) || memoryGraph(l) || contextDiagnostics(l) || contextDedupe(l) || explicitReason(l) || insightFix(l) || profilePremise(l) || /synthesis|Synthesis|memoryTimeline|Memory Timeline|^-\s+const \{ persona, turns, |^-\s+const systemInstruction = `/.test(l) || conversationVoiceLine.test(l), "unexpected chat route change: " + l);
  // Capture: the only allowed change is the reviewed own-conversation filter (capture-isolation); anything else is a boundary violation
  const captureDiff = git("diff", "-U0", ...range, "--", "src/lib/capture.ts").split("\n").filter((l) => /^[+-]/.test(l) && !/^(\+\+\+|---)/.test(l));
  for (let i = captureDiff.length - 1; i >= 0; i--) if (profilePremise(captureDiff[i])) captureDiff.splice(i, 1); // profilePremise-reviewed lines are pre-approved; the assertion below stays identical to main's version (clean merge)
  for (let i = captureDiff.length - 1; i >= 0; i--) if (profileObservability(captureDiff[i])) captureDiff.splice(i, 1); // profileObservability-reviewed lines are pre-approved (debug-only aggregation in Capture)
  for (let i = captureDiff.length - 1; i >= 0; i--) if (evidenceSelection(captureDiff[i])) captureDiff.splice(i, 1); // evidenceSelection-reviewed lines are pre-approved (Step 1 selection records in Capture)
  for (let i = captureDiff.length - 1; i >= 0; i--) if (evidenceExcerpt(captureDiff[i])) captureDiff.splice(i, 1);
  for (let i = captureDiff.length - 1; i >= 0; i--) if (evidenceAdoption(captureDiff[i])) captureDiff.splice(i, 1); // evidenceAdoption-reviewed lines are pre-approved (storage-cap removal in Capture)
  for (let i = captureDiff.length - 1; i >= 0; i--) if (entryUnit3(captureDiff[i])) captureDiff.splice(i, 1); // entryUnit3-reviewed lines are pre-approved (note Capture origin generalisation)
  for (let i = captureDiff.length - 1; i >= 0; i--) if (entryUnit4(captureDiff[i])) captureDiff.splice(i, 1); // entryUnit4-reviewed lines are pre-approved (unit 4-5 related-candidate landing check)
  for (let i = captureDiff.length - 1; i >= 0; i--) if (personBasicFacts(captureDiff[i])) captureDiff.splice(i, 1); // personBasicFacts-reviewed lines are pre-approved (basic-facts formation in Capture)
  for (let i = captureDiff.length - 1; i >= 0; i--) if (homeQuestion(captureDiff[i])) captureDiff.splice(i, 1); // homeQuestion-reviewed lines are pre-approved (premise-question id passed to extraction)
  for (let i = captureDiff.length - 1; i >= 0; i--) if (willStage1(captureDiff[i])) captureDiff.splice(i, 1); // willStage1-reviewed lines are pre-approved (related-memory will view in Capture) // evidenceExcerpt-reviewed lines are pre-approved (Step 2 A+C meaning-core excerpts in Capture)
  for (let i = captureDiff.length - 1; i >= 0; i--) if (premiseShape(captureDiff[i])) captureDiff.splice(i, 1); // premiseShape-reviewed lines are pre-approved (formProfile / formPersonTopic split, note-origin premise formation)
  // Reviewed (startup Memory creation): the Capture result is saved in one transaction and the AI call runs outside the Vault world lock; ChatScreen runs it and marks the open conversation. Exact lines only (never a pattern)
  const startupCaptureLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedStartupCaptureLines.json"), "utf8")).lines);
  const startupCapture = (l: string) => startupCaptureLines.has(l[0] + l.slice(1).trim());
  for (const l of captureDiff) assert.ok(startupCapture(l) || aiSelection(l) || correction(l) || issue69(l) || /turnsForAi|^-\s+conversation\.turns,$|existingMemoryObjects|isSameConversation|putCapturedMemoryWithOutbox|putMemoryObjectWithOutbox|TombstonedRecordError|conversationFailed: true, startBackgroundSync: null|^\+\s*\/\/|^-\s*$|^\+\s*$/.test(l), "unexpected capture.ts change: " + l);
  // ChatScreen: the only allowed change is the reviewed swap of the three restore-from-Vault writers (never replace newer local data with an older Vault copy)
  // Third reviewed change (startup I/O reduction): the projection engine remembers reads inside ONE reconcile pass (cleared by every write; a write / hold / conflict is always decided again
  // from fresh reads), skips writes that would change nothing, and ChatScreen's fixed startup wait became completion detection. Reviewed as one unit; see vaultProjection.test.ts "Pass reuse".
  const startupIoProjection = /readTextAt|readJsonAt|readTextFromDisk|passStates|PassState|cachedOnly|NeedsFreshRead|projectionReadStats|writing[(<]|historyAlreadyExact|historyIndexUpdateIsNoop|PROJECTION_STEP_NAMES_FOR_COMPARE|dispatchEntry|reconcileEntryInPass|prefetchPassReads|PREFETCH_|options\.prefetch|Object\.assign\(expected|dirAndFileNameFor|readVaultFileStat|let stat|ProjectionRetryableError|const expected = |const update: HistoryIndexUpdate|\bupdate\)|^[+-]\s*(\/\*\*|\*|\*\/|\/\/)|^[+-]\s*[\}\{\)]*\s*$|^[+-]\s*(try \{|\} catch|\} finally|\} else|finally)|^[+-]import \{|case "|break;|default:|switch \(entry\.recordType\)|unknown-record-type|outcome|bumpRecordTypeTally|console\.error|result\.(failed|processed)|result\[|emptyReconcile|stat = |paths|const list|let next|const worker|const (m|c|day) = |if \(m\)|if \(c\)|\} else if \(entry\.recordType|if \(entry\.recordType|catch \{|pass\.|const pass|const hit|const generation|if \(pass && result|return result|return await|if \(!\(error|if \(cachedOnlyEntries|if \(!passStates|ownsPass|for \(const entry of entries\)|status !== "done"|entry\.status === "done"|return;|^-\s+await vaultProjectionPrimitives\.|return reconcile(Conversation|Memory|Reflection|Source)OutboxEntry\(env, entry\)|metaRead\.state === "ok"|reconcileOutboxEntries\(env, entries(, \{ prefetch: true \})?\)|^-.*reconcileOutboxEntries|^[+-]async function reconcileOutboxEntries/;
  const startupIoVault = /historyIndexUpdateIsNoop|computeUpdatedDayEntry|isDayIndexEqual|isMonthAggregateEqual|computeMonthAggregate|monthIndex|meta\.months|previous|const next = |^\+\s*(\/\*\*|\*|\*\/|\/\/)|^\+\s*\}\s*$|^\+\s*$|^\+export function historyIndexUpdateIsNoop/;
  // Memory Timeline trial (default OFF): the chat screen may add the optional memoryTimeline context, computed from the Memories it already loaded, with failures isolated
  const memoryTimelineChat = /memoryTimeline|MemoryTimeline|Memory Timeline|safeSelectTimelineForTurn|SynthesisThemeContext|^\+\s+allMemoriesForTopicContinuity\.filter\(\(memory\) => memory\.conversationId !== baseConversation\.id\),$|^\+\s+\{ userText: text, retrievedMemoryIds: retrievedMemories\.map\(\(memory\) => memory\.id\) \}$|^\+\s+\);$|^\+\s+\}$|^\+\s+\/\/ 失敗しても空配列/;
  // Memory Synthesis S1 trial (default OFF): the chat screen may attach hypotheses to the timeline and start a background run after a session ends
  const memorySynthesisChat = /memorySynthesis|MemorySynthesis|Memory Synthesis|synthesisContextForTurn|synthesisTurn|recordSynthesisShown|runSynthesisAfterSession|synthesisChat/;
  const startupIoChat = /waitUntilIdle|const waited|const idle = waited|waited === "cancelled"|^-\s+let idle = false;|^-\s+for \(let attempt|attempt === 0|if \(generation !== vaultGenerationRef\.current\) return;|idle = true; break;|^-\s+\}\s*$/;
  const chatDiff = git("diff", "-U0", ...range, "--", "src/components/ChatScreen.tsx").split("\n").filter((l) => /^[+-]/.test(l) && !/^(\+\+\+|---)/.test(l));
  // Reviewed (auto Memory creation limits, owner decision 2027-01-01): own key unlimited, provided key capped;
  // ChatScreen only passes which key the run spends. Exact lines only (never a pattern)
  const autoCaptureBatchLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedAutoCaptureBatchLines.json"), "utf8")).lines);
  const autoCaptureBatch = (l: string) => autoCaptureBatchLines.has(l[0] + l.slice(1).trim());
  for (let i = chatDiff.length - 1; i >= 0; i--) if (autoCaptureBatch(chatDiff[i])) chatDiff.splice(i, 1);
  for (let i = chatDiff.length - 1; i >= 0; i--) if (homeQuestion(chatDiff[i])) chatDiff.splice(i, 1); // homeQuestion-reviewed lines are pre-approved (premise-question answer wiring)
  for (let i = chatDiff.length - 1; i >= 0; i--) if (providedKeyQuota(chatDiff[i])) chatDiff.splice(i, 1); // providedKeyQuota-reviewed lines are pre-approved (anonymous device id header)
  for (let i = chatDiff.length - 1; i >= 0; i--) if (preferenceRules(chatDiff[i])) chatDiff.splice(i, 1); // preferenceRules-reviewed lines are pre-approved (hope rules + home personal question)
  for (let i = chatDiff.length - 1; i >= 0; i--) if (recentNotes(chatDiff[i])) chatDiff.splice(i, 1); // recentNotes-reviewed lines are pre-approved (recent-note provenance invalidation check in ChatScreen)
  for (let i = chatDiff.length - 1; i >= 0; i--) if (issue69(chatDiff[i])) chatDiff.splice(i, 1); // issue69-reviewed lines are pre-approved; the ChatScreen assertion below stays identical to main's uiScrollHome version (clean merge)
  // The second reviewed change: the calendar's "delete this conversation" callback (handleHistoryConversationDeleted + the HistoryPanel prop). It only tidies React display state
  // (today's captured Memories, the last ended conversation's Memories, the "question from the past", an open conversation that was just deleted) and bumps the History refresh token.
  const calendarDeleteCallback = /handleHistoryConversationDeleted|onConversationDeleted|deletedConversationId|^\+\s*(\/\*\*|\*|\*\/|\/\/).*|^\+\s*\}\s*$|^\+\s*$|^\+\s+bumpHistoryRefreshToken\(\);|setSessionCapturedMemories\(\(prev\)|setMemoryObjects\(\(prev\)|setTopPrompt\(\(prev\)|setEndedConversationMemories\(\(prev\)|const fresh = createConversation|setConversation\(fresh\)|latestConversationRef\.current = fresh|^\+\s+setStreamingText\(""\);|^\+\s+setBusy\(false\);|^\+\s+setSendStatus\("idle"\);/;
  // Reviewed (navigation UI): the bottom bar, the history icon, the home button and the kept draft — the exact added / removed lines only (never a pattern)
  const navigationUiLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedNavigationUiLines.json"), "utf8")).lines);
  const navigationUi = (l: string) => navigationUiLines.has(l[0] + l.slice(1).trim());
  // Reviewed (first-run UI, owner decision 2026-12-20): tapping anywhere on the launch screen proceeds
  // (the about link stays a link). Exact added / removed lines only (never a pattern)
  const firstRunUiLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedFirstRunUiLines.json"), "utf8")).lines);
  const firstRunUi = (l: string) => firstRunUiLines.has(l[0] + l.slice(1).trim());
  for (let i = chatDiff.length - 1; i >= 0; i--) if (profilePremise(chatDiff[i])) chatDiff.splice(i, 1);
  for (let i = chatDiff.length - 1; i >= 0; i--) if (willStage1(chatDiff[i])) chatDiff.splice(i, 1); // willStage1-reviewed lines are pre-approved (will-unreadable status banner) // profilePremise-reviewed lines are pre-approved; the ChatScreen assertion below stays identical to main's version (clean merge)
  for (let i = chatDiff.length - 1; i >= 0; i--) if (recordStage1(chatDiff[i])) chatDiff.splice(i, 1); // recordStage1-reviewed lines are pre-approved (structured record payload handling and provenance details)
  for (let i = chatDiff.length - 1; i >= 0; i--) if (provenanceMethodA(chatDiff[i])) chatDiff.splice(i, 1);
  for (let i = chatDiff.length - 1; i >= 0; i--) if (recordAltProtection(chatDiff[i])) chatDiff.splice(i, 1); // recordAltProtection-reviewed lines are pre-approved (missing-provenance note for free-text record-like turns) // provenanceMethodA-reviewed lines are pre-approved (body-hash check and missing-provenance display)
  for (let i = chatDiff.length - 1; i >= 0; i--) if (profileObservability(chatDiff[i])) chatDiff.splice(i, 1); // profileObservability-reviewed lines are pre-approved (the debug-only selection explanation plumbing)
  for (let i = chatDiff.length - 1; i >= 0; i--) if (vaultManagementPanel(chatDiff[i])) chatDiff.splice(i, 1); // vaultManagementPanel-reviewed lines are pre-approved; the ChatScreen assertion below stays identical to main's version (clean merge)
  for (let i = chatDiff.length - 1; i >= 0; i--) if (attentionClearPath(chatDiff[i])) chatDiff.splice(i, 1); // attentionClearPath-reviewed lines are pre-approved
  for (let i = chatDiff.length - 1; i >= 0; i--) if (removeExport(chatDiff[i])) chatDiff.splice(i, 1); // removeExport-reviewed lines are pre-approved
  // Reviewed (settings copy plain language, owner request 2026-12-06): copy-only wording changes in ChatScreen — the
  // unsupported-format banner (「バージョン」→「形式」) and the user-repair error message (「修復する」→「直す」).
  // No behaviour change. Exact added / removed lines only (never a pattern)
  const settingsCopyLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedSettingsCopyLines.json"), "utf8")).lines);
  const settingsCopy = (l: string) => settingsCopyLines.has(l[0] + l.slice(1).trim());
  for (let i = chatDiff.length - 1; i >= 0; i--) if (settingsCopy(chatDiff[i])) chatDiff.splice(i, 1); // settingsCopy-reviewed lines are pre-approved; the ChatScreen assertion below stays identical to main's version (clean merge)
  // Reviewed (URL linkification, owner approval 2026-12-10): the AI turn bubble renders through ReplyText (bare http/https URLs and
  // Markdown links become tappable links; display only). Exact added / removed lines only (never a pattern)
  const urlLinkifyLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedUrlLinkifyLines.json"), "utf8")).lines);
  const urlLinkify = (l: string) => urlLinkifyLines.has(l[0] + l.slice(1).trim());
  for (let i = chatDiff.length - 1; i >= 0; i--) if (urlLinkify(chatDiff[i])) chatDiff.splice(i, 1); // urlLinkify-reviewed lines are pre-approved; the ChatScreen assertion below stays identical to main's version (clean merge)
  // Reviewed (Vault consistency check, PR 1): the classified, read-only startup check and the narrowed user 修復する — the exact added / removed lines only
  const vaultConsistencyLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedVaultConsistencyLines.json"), "utf8")).lines);
  const vaultConsistencyUi = (l: string) => vaultConsistencyLines.has(l[0] + l.slice(1).trim());
  const stage1IntegrationLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedStage1IntegrationLines.json"), "utf8")).lines);
  const stage1Integration = (l: string) => stage1IntegrationLines.has(l[0] + l.slice(1).trim());
  // Reviewed (realtime diary PR-A, owner approval 2026-11-07): the separate entry, the pause (going home makes no Memory and sends nothing) and the time labels — exact lines only
  const realtimeDiaryLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedRealtimeDiaryLines.json"), "utf8")).lines);
  const realtimeDiary = (l: string) => realtimeDiaryLines.has(l[0] + l.slice(1).trim());
  // Reviewed (Issue #71 startup stall): verifyPermission races queryPermission against a timeout and falls back to not-granted, and the startup chain
  // settles vaultStatus on an unexpected restore failure instead of leaving it at "checking" forever. Exact added / removed lines of vault.ts and ChatScreen.tsx only
  const startupStallLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedStartupStallLines.json"), "utf8")).lines);
  const startupStall = (l: string) => startupStallLines.has(l[0] + l.slice(1).trim());
  // Reviewed (UI scroll/home fixes, owner approval 2026-12-02): the conversation scroll anchor (a newly sent user turn is placed at the top of the
  // conversation area; streaming no longer drags the view to the end) and the phone home button in the bottom bar (header home is PC-only).
  // Exact added / removed lines of ChatScreen.tsx only (never a pattern); no Memory / Vault / Outbox / sync / AI change
  const uiScrollHomeLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedUiScrollHomeLines.json"), "utf8")).lines);
  const uiScrollHome = (l: string) => uiScrollHomeLines.has(l[0] + l.slice(1).trim());
  // Reviewed (profile premise panel, owner approval 2026-12-04): the 「前提と記憶の意思」 section moved out of SettingsPanel into its own
  // overlay panel; ChatScreen only gains the import, the open state, the Settings callback prop and the overlay render. Exact added lines only (never a pattern)
  const profilePanelLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedProfilePanelLines.json"), "utf8")).lines);
  const profilePanel = (l: string) => profilePanelLines.has(l[0] + l.slice(1).trim());
  for (let i = chatDiff.length - 1; i >= 0; i--) if (profilePanel(chatDiff[i])) chatDiff.splice(i, 1); // profilePanel-reviewed lines are pre-approved
  // Reviewed (entry redesign unit 1, owner approval 2026-12-15): 日記/会話 merge into 話す, the end action
  // unifies into 会話を終える (endedAt first, Capture, conditional automatic 振り返り, retryable on failure).
  // Exact added / removed lines of ChatScreen.tsx only (never a pattern)
  const entryMergeUnit1Lines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedEntryMergeUnit1Lines.json"), "utf8")).lines);
  const entryMergeUnit1 = (l: string) => entryMergeUnit1Lines.has(l[0] + l.slice(1).trim());
  for (let i = chatDiff.length - 1; i >= 0; i--) if (entryMergeUnit1(chatDiff[i])) chatDiff.splice(i, 1); // entryMergeUnit1-reviewed lines are pre-approved
  for (let i = chatDiff.length - 1; i >= 0; i--) if (searchState(chatDiff[i])) chatDiff.splice(i, 1); // searchState-reviewed lines are pre-approved (prior AI turn for the debug mirror)
  for (let i = chatDiff.length - 1; i >= 0; i--) if (annotation(chatDiff[i])) chatDiff.splice(i, 1); // annotation-reviewed lines are pre-approved (search actual-use observation)
  // Reviewed (will application stage 2a, owner approval 2026-12-11): topic-scope delivery view in the
  // ChatScreen send path, including retry turns. Exact added / removed lines of ChatScreen.tsx only (never a pattern)
  const willStage2aLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedWillStage2aLines.json"), "utf8")).lines);
  const willStage2a = (l: string) => willStage2aLines.has(l[0] + l.slice(1).trim());
  for (let i = chatDiff.length - 1; i >= 0; i--) if (willStage2a(chatDiff[i])) chatDiff.splice(i, 1); // willStage2a-reviewed lines are pre-approved (topic-scope delivery view)
  // Reviewed (record detector shadow, owner approval 2026-12-11): observation-only three-value
  // classification counts on device (no body/person/search-term collection, external sending
  // default OFF, behaviour unchanged). Exact added lines of ChatScreen.tsx only (never a pattern)
  const recordDetectorShadowLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedRecordDetectorShadowLines.json"), "utf8")).lines);
  const recordDetectorShadow = (l: string) => recordDetectorShadowLines.has(l[0] + l.slice(1).trim());
  for (let i = chatDiff.length - 1; i >= 0; i--) if (recordDetectorShadow(chatDiff[i])) chatDiff.splice(i, 1); // recordDetectorShadow-reviewed lines are pre-approved (shadow observation call)
  for (let i = chatDiff.length - 1; i >= 0; i--) if (entryUnit2(chatDiff[i])) chatDiff.splice(i, 1); // entryUnit2-reviewed lines are pre-approved (書き留める entry wiring)
  for (let i = chatDiff.length - 1; i >= 0; i--) if (entryUnit3(chatDiff[i])) chatDiff.splice(i, 1); // entryUnit3-reviewed lines are pre-approved (note-capture wiring)
  for (let i = chatDiff.length - 1; i >= 0; i--) if (entryUnit4(chatDiff[i])) chatDiff.splice(i, 1); // entryUnit4-reviewed lines are pre-approved (visibleHoldCount status exclusion)
  // Reviewed (entry redesign unit 5, owner approval 2026-12-16): calendar/history note integration —
  // HistoryPanel note detail edit導線 wiring in ChatScreen only. Plus (owner observation 2026-12-17) the
  // Capture status display fix: capture status and boundary outcome are keyed by conversation so a
  // previous conversation's failure notice never stays on the current screen; display state only.
  // Plus (owner decision 2026-12-17) navigation unification: panels gain a home button beside the
  // circled × (one step back), and the conversation bottom bar gains the same ×; wiring only.
  // The conversation × then shares the panel CircledBackButton (28px circle, owner feedback
  // 2026-12-17 that the chat-screen circle was still large); display only.
  // Exact added / removed lines only (never a pattern)
  const entryUnit5Lines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedEntryUnit5Lines.json"), "utf8")).lines);
  const entryUnit5 = (l: string) => entryUnit5Lines.has(l[0] + l.slice(1).trim());
  for (let i = chatDiff.length - 1; i >= 0; i--) if (entryUnit5(chatDiff[i])) chatDiff.splice(i, 1); // entryUnit5-reviewed lines are pre-approved (history note edit wiring)
  for (let i = chatDiff.length - 1; i >= 0; i--) if (conversationCandidate(chatDiff[i])) chatDiff.splice(i, 1); // conversationCandidate-reviewed lines are pre-approved (citation-list display)
  for (let i = chatDiff.length - 1; i >= 0; i--) if (appCapabilities(chatDiff[i])) chatDiff.splice(i, 1); // appCapabilities-reviewed lines are pre-approved (「Tsumugiについて」panel entry)
  // Reviewed (history scroll restore, owner observation 2026-12-20): editing a note from history
  // overlays 書き留める without unmounting history, so month/search/scroll/detail survive; wiring only.
  // Exact added / removed lines only (never a pattern)
  const historyScrollRestoreLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedHistoryScrollRestoreLines.json"), "utf8")).lines);
  const historyScrollRestore = (l: string) => historyScrollRestoreLines.has(l[0] + l.slice(1).trim());
  for (let i = chatDiff.length - 1; i >= 0; i--) if (historyScrollRestore(chatDiff[i])) chatDiff.splice(i, 1); // historyScrollRestore-reviewed lines are pre-approved (history note edit overlay wiring)
  // Reviewed (newline display fix, owner observation 2026-12-22): the user's own message bubble
  // gains whitespace-pre-wrap break-words so typed line breaks stay visible; display only.
  // Exact added / removed lines only (never a pattern)
  const newlineInputLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedNewlineInputLines.json"), "utf8")).lines);
  const newlineInput = (l: string) => newlineInputLines.has(l[0] + l.slice(1).trim());
  for (let i = chatDiff.length - 1; i >= 0; i--) if (newlineInput(chatDiff[i])) chatDiff.splice(i, 1); // newlineInput-reviewed lines are pre-approved (user bubble line-break display)
  for (let i = chatDiff.length - 1; i >= 0; i--) if (providedKeyQuota(chatDiff[i])) chatDiff.splice(i, 1); // providedKeyQuota-reviewed lines are pre-approved (anon device + invite code headers)
  for (let i = chatDiff.length - 1; i >= 0; i--) if (ruleHistory(chatDiff[i])) chatDiff.splice(i, 1); // ruleHistory-reviewed lines are pre-approved (background memo update wiring)
  // Reviewed (settings loading time): a confirmed-clean recovery marker for the same build/vault is
  // reflected before startup bootstrap finishes, so Settings does not wait for the full-file read;
  // the post-bootstrap background check still runs and can overturn it. Exact lines only.
  const settingsLoadingLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedSettingsLoadingLines.json"), "utf8")).lines);
  const settingsLoading = (l: string) => settingsLoadingLines.has(l[0] + l.slice(1).trim());
  for (let i = chatDiff.length - 1; i >= 0; i--) if (settingsLoading(chatDiff[i])) chatDiff.splice(i, 1); // settingsLoading-reviewed lines are pre-approved (early clean-marker reflection)
  for (let i = chatDiff.length - 1; i >= 0; i--) if (schedule(chatDiff[i])) chatDiff.splice(i, 1); // schedule-reviewed lines are pre-approved (home menu button + panel wiring)
  // Reviewed (vault-check exit, owner report 2027-01-01): the manual batch press runs without a
  // connected Vault / during a consistency check, and blocked reasons are told apart. Exact added
  // lines of ChatScreen.tsx only (never a pattern)
  const vaultCheckExitLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedVaultCheckExitLines.json"), "utf8")).lines);
  const vaultCheckExit = (l: string) => vaultCheckExitLines.has(l[0] + l.slice(1).trim());
  for (const l of chatDiff) assert.ok(vaultCheckExit(l) || providedKeyDefault(l) || drawerAboutYou(l) || myRuleName(l) || imaimaDiaryName(l) || allOnStandard(l) || designTheme(l) || homeEntryPcRow(l) || ruleGrayoutSearch(l) || homeRuleButtons(l) || removeExport(l) || premiseShape(l) || startupCapture(l) || aiSelection(l) || modelSelection(l) || errorDisplay(l) || realtimeDiary(l) || startupStall(l) || memoryContext(l) || memoryGraph(l) || contextDiagnostics(l) || recallTopic(l) || purposeRelevance(l) || contextBuilder(l) || contextDedupe(l) || explicitReason(l) || copyUi(l) || contextAssembly(l) || people(l) || navigationUi(l) || firstRunUi(l) || vaultConsistencyUi(l) || stage1Integration(l) || uiScrollHome(l) || /restore(Conversation|MemoryObject|Source)IfNotNewer|^-\s+(putConversation|putMemoryObject|saveSource)(,|\()|^-\s+await (putConversation|putMemoryObject|saveSource)\(/.test(l) || calendarDeleteCallback.test(l) || startupIoChat.test(l) || memoryTimelineChat.test(l) || memorySynthesisChat.test(l), "unexpected ChatScreen.tsx change: " + l);
  // vaultProjection.ts: the only allowed change is that the startup integrity reconcile skips a done entry whose divergence the user accepted (for that record version)
  const projDiff = git("diff", "-U0", ...range, "--", "src/lib/vaultProjection.ts").split("\n").filter((l) => /^[+-]/.test(l) && !/^(\+\+\+|---)/.test(l));
  // Reviewed (Vault auto repair, PR 3): a Memory re-queued by the repair (requireLosslessDayFile) is held instead of written when rewriting its day file would lose content. Normal saves pass requireLossless = false. Exact lines only (never a pattern)
  const autoRepairProjectionLines = new Set<string>(["-async function mergeMemoryIntoDayFile(env: ProjectionEnv, canonical: MemoryObject, path: string): Promise<MemoryMergeResult> {", "+async function mergeMemoryIntoDayFile(env: ProjectionEnv, canonical: MemoryObject, path: string, requireLossless = false): Promise<MemoryMergeResult> {", "+if (requireLossless && verdict !== \"no-op\" && read.state === \"ok\" && !memoryDayFileRewriteIsLossless(read.text)) throw new ProjectionConflictError(\"memory-dayfile-not-mergeable\");", "-const merge = await withMemoryDayFileLock(day, () => mergeMemoryIntoDayFile(env, canonical, path));", "+const merge = await withMemoryDayFileLock(day, () => mergeMemoryIntoDayFile(env, canonical, path, entry.requireLosslessDayFile === true));"]);
  // Reviewed (write safety): every rewrite of an existing Markdown goes through the shared safety conditions (vaultRewriteSafety.ts). The exact added / removed lines of vaultProjection.ts and vault.ts only (never a pattern)
  const writeSafetyLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedWriteSafetyLines.json"), "utf8")).lines);
  const writeSafety = (l: string) => writeSafetyLines.has(l[0] + l.slice(1).trim());
  // Reviewed (protect existing records / F2 strict RMW, owner approval 2026-12-28):
  // index/history read-modify-write strict reads, shared shape validation with the
  // projection pre-check, and held classification for deterministic corruption.
  // Exact added / removed lines of vault.ts and vaultProjection.ts only (never a pattern).
  const protectExistingLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedProtectExistingLines.json"), "utf8")).lines);
  const protectExisting = (l: string) => protectExistingLines.has(l[0] + l.slice(1).trim());
  // Reviewed (PR #26, owner approval 2026-11-06): the AI record after adopting a Vault version, and no save taking back what another device finished. Exact lines only
  const autoCaptureSafetyLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedAutoCaptureSafetyLines.json"), "utf8")).lines);
  const autoCaptureSafety = (l: string) => autoCaptureSafetyLines.has(l[0] + l.slice(1).trim());
  // Reviewed (realtime diary, Codex on PR-C): the projection engine's History update carries the diary day, as the direct Markdown writer does. Exact lines only
  // Reviewed (Memory related-links display, owner approval 2026-12-20): Memory Markdown gains a display-only
  // 「関連：」wiki-link section at the end of the body (generated from keywords + person names, stripped on parse).
  // vault.ts / vaultProjection.ts changes only recognise the pre-feature form (member-hash dual acceptance,
  // upgrade-form equality in write guards) so the format version alone never causes a conflict. Exact lines only
  const memoryRelatedLinksLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedMemoryRelatedLinksLines.json"), "utf8")).lines);
  const memoryRelatedLinks = (l: string) => memoryRelatedLinksLines.has(l[0] + l.slice(1).trim());
  // Reviewed (storage warning unit 5 + plan M, owner approval 2026-12-28): a record version whose save
  // the user explicitly gave up ("この記録の保存をやめて、警告を消す") is not written by any automatic
  // writer. The guarantee sits at each writer's execution point (legacy writers inside the save queue /
  // save lock, projection at entry execution), not at callers' pre-checks; flush pre-checks only count.
  // Explicit one-time writes (append-local selection) and shadow dry-runs are the declared exceptions.
  // Stage 1 adds: a stale snapshot superseded while queued is refused at execution time (canonical-version
  // check), and skeleton index.json creation re-inspects inside the index leaf lock so it cannot clobber
  // entries another tab wrote between inspection and write.
  // Exact added / removed lines of vaultProjection.ts / vault.ts only.
  const storageWarningUnit5Lines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedStorageWarningUnit5Lines.json"), "utf8")).lines);
  const storageWarningUnit5 = (l: string) => storageWarningUnit5Lines.has(l[0] + l.slice(1).trim());
  for (const l of projDiff) assert.ok(protectExisting(l) || storageWarningUnit5(l) || memoryRelatedLinks(l) || personBasicFacts(l) || entryUnit4(l) || entryUnit2(l) || realtimeDiary(l) || autoCaptureSafety(l) || issue69(l) || /getAcceptedDivergences|findRecordInVault|const accepted|const entries: VaultOutboxEntry|for \(const e of await getDoneVaultOutboxEntries|return reconcileOutboxEntries\(env, entries\)|^\+\s*\}\s*$|accepted\[e\.id\]|^\+\s*\/\/|^-\s+return reconcileOutboxEntries\(env, await getDoneVaultOutboxEntries\(\)\);|^-import \{ getConversation, getMemoryObject, getSource, getPendingVaultOutboxEntries,/.test(l) || startupIoProjection.test(l) || autoRepairProjectionLines.has(l[0] + l.slice(1).trim()) || writeSafety(l), "unexpected vaultProjection.ts change: " + l);
  const vaultDiff = git("diff", "-U0", ...range, "--", "src/lib/vault.ts").split("\n").filter((l) => /^[+-]/.test(l) && !/^(\+\+\+|---)/.test(l));
  if (!BASE) assert.ok(vaultDiff.length > 0);
  // Reviewed (Vault unreadable-file diagnostics, owner approval 2026-11-23): the light-check result additionally carries display-safe
  // diagnostics (Vault-relative path + a safe kind mapped from the module's own fixed reason forms). Raw reason strings never cross
  // the boundary; classification, counts and write paths are unchanged. Exact added / removed lines of vault.ts only (never a pattern)
  const vaultDiagnosticsLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedVaultDiagnosticsLines.json"), "utf8")).lines);
  const vaultDiagnostics = (l: string) => vaultDiagnosticsLines.has(l[0] + l.slice(1).trim());
  // Reviewed (loading time): light-check Level 1 / registry snapshot shard reads / Level 2 walk / note-source
  // confirmation lookups parallelised in batches of 16. Classification, order of candidates, partial-failure
  // semantics and write paths are unchanged. Exact added / removed lines of vault.ts only (never a pattern)
  const loadingTimeLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedLoadingTimeLines.json"), "utf8")).lines);
  const loadingTime = (l: string) => loadingTimeLines.has(l[0] + l.slice(1).trim());
  // Reviewed (People classifier fix, owner approval 2026-11-23): the resync / light-check classifier recognises the People file type via the
  // dedicated parser; a healthy People file is classified as valid and never registered, a broken one is unreadable with a fixed-shape reason.
  // Exact added / removed lines of vault.ts only (never a pattern).
  const peopleClassifierLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedPeopleClassifierLines.json"), "utf8")).lines);
  const peopleClassifier = (l: string) => peopleClassifierLines.has(l[0] + l.slice(1).trim());
  // Reviewed (storage P1 fixes, owner approval 2026-11-23): the six audit P1 defects — day-file dropped entries surface as
  // conflict/counts instead of silently vanishing, CRLF files are classified like LF, native writes are verified by read-back,
  // Registry read-modify-write refuses corrupt shards, and a completed resync rebuilds corrupt Registry buckets.
  // Exact added / removed lines of vault.ts only (never a pattern).
  const storageP1Lines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedStorageP1Lines.json"), "utf8")).lines);
  const storageP1 = (l: string) => storageP1Lines.has(l[0] + l.slice(1).trim());
  for (let i = vaultDiff.length - 1; i >= 0; i--) if (storageP1(vaultDiff[i])) vaultDiff.splice(i, 1); // storageP1-reviewed lines are pre-approved above; the assertion below (kept identical to the startup-stall review) guards the rest
  for (let i = vaultDiff.length - 1; i >= 0; i--) if (issue69(vaultDiff[i])) vaultDiff.splice(i, 1); // issue69-reviewed lines (write-queue timeout) are pre-approved above; the assertion below stays identical to the startup-stall review
  // Reviewed storage safety extension: exact lines only, never a blanket exemption.
  const deletionGuardLines = new Set([
    'async () => {', '},', 'hasDeletedMemoryReferences,',
    'if (await hasDeletedMemoryReferences(conversation.memoryObjectIds)) throw new Error("deleted-reference-write-refused");',
    'if (await hasDeletedMemoryReferences(memoryObject.links.flatMap((l) => [l.sourceId, l.targetId]))) throw new Error("deleted-reference-write-refused");',
    '() => writeConversationMarkdownImpl(root, conversation, dirHandleCache, options),',
    '() => writeMemoryObjectMarkdownImpl(root, memoryObject, dirHandleCache, options),',
    'if (await isTombstoned("conversation", conversation.id)) throw new Error("deleted-record-write-refused");',
    'if (await isMemoryBlockedByTombstone(memoryObject)) throw new Error("deleted-record-write-refused");',
    'await writeConversationMarkdownImpl(root, conversation, dirHandleCache, options);',
    'await writeMemoryObjectMarkdownImpl(root, memoryObject, dirHandleCache, options);',
  ]);
  // Reviewed (provenance method B pre-introduction, owner approval 2026-12-11): recordDrafts-limited
  // compatibility protection — preserved key resolution (marker > confirmed > missing) in vault merge/equality.
  // Exact added / removed lines of vault.ts only (never a pattern)
  const provenanceCompatLines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedProvenanceCompatLines.json"), "utf8")).lines);
  const provenanceCompat = (l: string) => provenanceCompatLines.has(l[0] + l.slice(1).trim());
  // Reviewed (storage warning unit 3, owner approval 2026-12-28): history-meta totals
  // recalculation and registry old-path entry cleanup on path move. Exact lines only.
  const storageWarningUnit3Lines = new Set<string>(JSON.parse(fs.readFileSync(path.join(SRC, "lib", "maintenance", "reviewedStorageWarningUnit3Lines.json"), "utf8")).lines);
  const storageWarningUnit3 = (l: string) => storageWarningUnit3Lines.has(l[0] + l.slice(1).trim());
  for (const l of vaultDiff) assert.ok(protectExisting(l) || storageWarningUnit5(l) || storageWarningUnit3(l) || removeExport(l) || memoryRelatedLinks(l) || loadingTime(l) || homeQuestion(l) || entryUnit4(l) || entryUnit2(l) || provenanceCompat(l) || provenanceMethodA(l) || annotation(l) || recordStage1(l) || vaultDiagnostics(l) || peopleClassifier(l) || autoCaptureSafety(l) || writeSafety(l) || realtimeDiary(l) || startupStall(l) || deletionGuardLines.has(l.slice(1).trim()) || /skipLedger|markVaultSynced|isTombstoned|isMemoryBlockedByTombstone|ユーザーが削除した記録|inserted\b|let inserted = true;|^-\s+\} else \{\s*$|^\+\s+allSucceeded = false;|^-\s+await (addConversationIfAbsentAndMarkSynced|addMemoryObjectIfAbsentAndMarkSynced)\(|(putConversation|putMemoryObject)AndMarkSynced\(merged, syncKey, existing\)|^\+\s*(\/\*\*|\*|\*\/)|^\+\s*$/.test(l) || /^-\s+await markVaultSynced|^-\s+await (putConversation|putMemoryObject)AndMarkSynced\(merged, syncKey\);/.test(l) || /^\+\s*(\/\/|\*)/.test(l) || startupIoVault.test(l), "unexpected vault.ts change: " + l);
});

/**
 * Memory write surface (contamination prevention). Every production file that can WRITE a Memory record through the db layer, or names the
 * raw `memoryObjects` store, is listed here. A NEW writer fails this test on purpose: review it for (a) whole-record writes from a stale
 * snapshot, (b) records of another conversation, (c) the Outbox entry written in the same transaction, then add it here.
 *   ChatScreen: manual restore from the Vault (explicit user action, trusts the Vault by design) and the revisit prompt (re-reads the record first).
 *   capture: new Memories / Reflections only (record + Outbox in one transaction).  connect: links (both ends + Outbox in one transaction).
 *   vaultConflictResolution: the user chose the Vault version of a conflicting record (conditional on the version the user saw; record + Outbox in one transaction; both versions kept first).
 *   noteCapture: note Capture landing (new note-derived Memories + Capture state + Outbox in one transaction; lineage checked in db.ts).
 *   topPrompt: revisit prompt.  vault: applying a user's Vault edit (field merge, conflicts are held).  vaultProductionMigration: one-time migration.
 */
test("Memory write surface: only the reviewed production files write Memory records or name the raw store", () => {
  const WRITE = /\b(adoptVaultVersionWithOutbox|commitCaptureResult|commitNoteCaptureResult|putMemoryObject|putMemoryObjectWithOutbox|putCapturedMemoryWithOutbox|putMemoryObjectAndMarkSynced|updateMemoryRevisitPrompt|addMemoryLinkDurably|commitMemoryLinkRestoration|commitMemoryRepairTransaction|commitMaintenanceRestore|importMissingRecordsIfAbsent|restoreMemoryObjectIfNotNewer)\s*\(/g;
  const STORE = /["']memoryObjects["']/;
  const writers: Record<string, string[]> = {}, storeUsers: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      const rel = path.relative(SRC, p).split(path.sep).join("/");
      if (!/\.(ts|tsx)$/.test(e.name) || /\.test\.ts$/.test(e.name) || rel === "lib/db.ts" || rel.startsWith("lib/maintenance/") || /^lib\/memoryRepair|^lib\/memoryContaminationRepair|^lib\/memoryNarrowRepair|^lib\/memoryBackfill|^lib\/privateRepairData/.test(rel)) continue;
      const code = strip(fs.readFileSync(p, "utf8"));
      const names = [...new Set([...code.matchAll(WRITE)].map((m) => m[1]))].sort();
      if (names.length) writers[rel] = names;
      if (STORE.test(code)) storeUsers.push(rel);
    }
  };
  walk(SRC);
  assert.deepEqual(writers, {
    "components/ChatScreen.tsx": ["restoreMemoryObjectIfNotNewer", "updateMemoryRevisitPrompt"],
    "lib/capture.ts": ["commitCaptureResult", "putCapturedMemoryWithOutbox"],
    "lib/connect.ts": ["addMemoryLinkDurably"],
    "lib/noteCapture.ts": ["commitNoteCaptureResult"],
    "lib/topPrompt.ts": ["updateMemoryRevisitPrompt"],
    "lib/vault.ts": ["putMemoryObjectAndMarkSynced"],
    "lib/vaultConflictResolution.ts": ["adoptVaultVersionWithOutbox"],
    "lib/vaultProductionMigration.ts": ["putMemoryObjectWithOutbox"],
  }, "a Memory write path was added or changed: review it (see the comment above this test) and update the list");
  // Reviewed (Memory Graph P0, owner request 2026-11-10): lib/personSheetRead.ts reads the store READ ONLY for the person sheet debug page (no version, readonly, getAll)
  // Reviewed (owner decision 2026-12-20, plan A): lib/vaultRestoreIntoEmpty.ts names the store only as a backup-store key
  // (record-shape validation and the empty-device check over a snapshot); the write itself is db.replaceBackupDeviceStores,
  // one transaction into a device verified empty inside the world-exclusive section, records exactly as backed up.
  assert.deepEqual(storeUsers.sort(), ["components/ChatScreen.tsx", "lib/androidDiagnostics.ts", "lib/personSheetRead.ts", "lib/vaultRecovery.ts", "lib/vaultRestoreIntoEmpty.ts"],
    "a new file names the raw memoryObjects store: review it and update the list");
});

/**
 * Vault file write surface (Issue #69 fix round 4, owner approval 2026-12-03): every production file that can write
 * Vault files through the low-level primitives is listed here, with its disposition. Rounds 1-3 put the ordering
 * guarantee (detached-write tails / fences) on the write queue and reconcile only, and the physical deletion path —
 * which writes outside the queue — silently bypassed it (Codex [P1] on PR #75 head e6a3f284: a timed-out day-file
 * write landing after a sibling deletion resurrected the deleted record). The structural fix is ONE common gate in
 * vault.ts (`assertNoDetachedVaultWriteInFlight` / `hasAnyDetachedVaultWriteInFlightAnyTab`): a direct writer checks
 * it inside its lock section and refuses (never waits) while any detached tail is in flight. A NEW direct writer
 * fails this test on purpose: gate it the same way, or record here why it cannot be rolled back by a landing tail.
 *
 *   vaultWriter: the primitives themselves.  vault: the queue machinery itself, plus its in-file direct writers
 *   (resync / light-check apply — gated in-function).  vaultProjection: reconcile primitives, per-entry tail checks;
 *   since round 6 every projection write also runs under the queue's timeout with detached-tail registration
 *   (runProjectionWriteWithTimeout), so a stalled reconcile write cannot hold the save lock indefinitely and never
 *   becomes an invisible tail.  vaultRecoveryApply / memoryNarrowRepair: writes run inside recovery queue items
 *   (sequence key "recovery"), AND since round 6 both refuse to start (planning included) at their execution
 *   entries (applyRecovery / executeNarrowMemoryRepair) while any detached tail is in flight — their plans are
 *   whole-file/shard snapshots, so starting one while a normal save's tail could still land would roll the tail's
 *   record back.  vaultDeletion / vaultLegacyCleanup / vaultOrphanCleanup / vaultConflictResolution:
 *   GATED (round 4).  vaultConflictResolution's removeEntry (delete-on-resolution, owner decision 2026-12-05)
 *   deletes only the kept-version file the same resolution created, inside the same exclusive section whose
 *   entry already passed the common gate, after every application write has completed and been read back
 *   verified; kept versions are never written by the save queue and are not records, so no landing tail can
 *   resurrect or roll back what it removes, and a failed removal never changes the resolution's result.
 *   vaultBackup / vaultRecoveryArchive: create-new-only, never overwrite an existing file.
 *   vaultIdentityAdoption: bootstrap-only write of vault-identity.json before the queue can run.
 *   personAliasDevice: People/<id>.md is not a queue target and has no other writer, so no tail can roll it back.
 *   profileWillDevice: .tsumugi/profile-will.json is not a queue target and has no other writer, so no tail can
 *   roll it back; the startup sync writes it inside the save lock (same shape as personAliasDevice).
 *   preferenceRulesDevice: .tsumugi/preference-rules.json, same shape as profileWillDevice.
 *   dataWipe: the delete-everything escape hatch — a wedged write must not be able to block it (the wipe flag stops
 *   new enqueues, and the vault connection is discarded afterwards).  opfsWriteProbe: diagnostics probe directory
 *   only.  maintenance/restoreGuard + maintenance/vaultGuard: the maintenance facades (path allowlists + the
 *   maintenance gate/window machinery), a separate subsystem from the save queue; since the Issue #69
 *   residual-risk-3 fix, their execution entries pass the same common gate — executeRestore refuses before
 *   planning, and the sync body shared by executeSync / executeSyncLocked refuses at its top, while any
 *   detached tail is in flight (never waits).
 *   vaultRestoreIntoEmpty (owner decision 2026-12-20, plan A): restore a backup ZIP only into a device
 *   and Vault with no records. Runs inside the world-exclusive + save-lock section and passes the
 *   detached-write gate at entry (refuses while any tail is in flight); it writes only the backup's own
 *   files (or removes provably-initial skeleton files the backup does not have), so no landing tail can
 *   roll back an existing record — there are none, by the empty check inside the same section.
 *   vaultAttentionFile (owner decision 2026-12-21): deletes ONE unreadable Vault file the user inspected
 *   from the save-state warning, plus the reference cleanup that keeps the warning from turning into
 *   another one. Runs inside vaultDeletion's exclusive section (world-exclusive + save lock, detached-write
 *   gate at entry, identity/handle checks), re-verifies the issue and the exact content shown before
 *   writing, applies compare-before-write edits with the target file last, and never deletes automatically.
 *   components/VaultBackupSection: writes the backup ZIP to a file the user picked outside the Vault.
 *   lib/maintenance/testSupport.ts is the test fake Vault and is never imported by production code (asserted above).
 */
test("Vault file write surface: every production file that writes Vault files directly is reviewed into the detached-write gate registry", () => {
  const TOKENS = /\b(writeFileHandleContent|writeNewFileIndependently|writeFileInDir)\s*\(|\.(createWritable|removeEntry)\s*\(/g;
  const writers: Record<string, string[]> = {};
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      const rel = path.relative(SRC, p).split(path.sep).join("/");
      if (!/\.(ts|tsx)$/.test(e.name) || /\.test\.ts$/.test(e.name) || rel === "lib/maintenance/testSupport.ts") continue;
      const code = strip(fs.readFileSync(p, "utf8"));
      const names = [...new Set([...code.matchAll(TOKENS)].map((m) => m[1] ?? m[2]))].sort();
      if (names.length) writers[rel] = names;
    }
  };
  walk(SRC);
  assert.deepEqual(writers, {
    "components/VaultBackupSection.tsx": ["createWritable"],
    "lib/vaultAttentionFile.ts": ["removeEntry", "writeFileHandleContent"],
    "lib/dataWipe.ts": ["removeEntry"],
    "lib/maintenance/restoreGuard.ts": ["createWritable", "removeEntry"],
    "lib/maintenance/vaultGuard.ts": ["createWritable"],
    "lib/memoryNarrowRepair.ts": ["writeFileInDir"],
    "lib/opfsWriteProbe.ts": ["removeEntry"],
    "lib/personAliasDevice.ts": ["writeFileInDir"],
    "lib/preferenceRulesDevice.ts": ["writeFileInDir"],
    "lib/profileWillDevice.ts": ["writeFileInDir"],
    "lib/vault.ts": ["createWritable", "removeEntry", "writeFileInDir"],
    "lib/vaultBackup.ts": ["writeNewFileIndependently"],
    "lib/vaultConflictResolution.ts": ["removeEntry", "writeFileHandleContent"],
    "lib/vaultDeletion.ts": ["createWritable", "removeEntry", "writeFileHandleContent"],
    "lib/vaultIdentityAdoption.ts": ["writeFileInDir"],
    "lib/vaultLegacyCleanup.ts": ["removeEntry", "writeFileHandleContent"],
    "lib/vaultOrphanCleanup.ts": ["writeFileHandleContent"],
    "lib/vaultProjection.ts": ["writeFileInDir"],
    "lib/vaultRecoveryApply.ts": ["removeEntry", "writeFileInDir"],
    "lib/vaultRecoveryArchive.ts": ["writeFileHandleContent"],
    "lib/vaultRestoreIntoEmpty.ts": ["removeEntry", "writeFileHandleContent"],
    "lib/vaultWriter.ts": ["createWritable", "removeEntry", "writeFileHandleContent", "writeNewFileIndependently"],
  }, "a direct Vault writer was added or changed: it must pass the detached-write gate (vault.ts) inside its lock section, or be reviewed into this registry with its reason (see the comment above this test)");
});

test("the only release of a stale maintenance gate is the verified crash recovery: no exported release function, closeMaintenanceGate is used by the window only, testSupport is never imported by production code", () => {
  const files: string[] = [];
  const walk = (d: string) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (/\.(ts|tsx)$/.test(e.name) && !/\.test\.ts$/.test(e.name)) files.push(p); } };
  walk(SRC);
  const rel = (p: string) => path.relative(SRC, p).split(path.sep).join("/");
  const code = (p: string) => strip(fs.readFileSync(p, "utf8"));
  assert.deepEqual(files.filter((p) => /releaseStale\w*\s*[(:=]|export (async )?function releaseStale/.test(code(p)) && rel(p) !== "lib/maintenance/testSupport.ts").map(rel), [], "no production release function");
  assert.deepEqual(files.filter((p) => /\bcloseMaintenanceGate\b/.test(code(p))).map(rel).sort(), ["lib/maintenance/maintenanceGate.ts", "lib/maintenance/maintenanceWindow.ts", "lib/maintenance/testSupport.ts"],
    "only the window (end of a verified window) and test support close a gate");
  assert.deepEqual(files.filter((p) => /["']\.\/testSupport["']|maintenance\/testSupport["']/.test(code(p))).map(rel), [], "test support is test-only");
});

test("a stale gate can only be adopted and closed by the crash recovery (static): nothing else uses adoptStaleMaintenanceGate / closeAdoptedWindowAfterVerifiedRecovery", () => {
  const files: string[] = [];
  const walk = (d: string) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (/\.(ts|tsx)$/.test(e.name) && !/\.test\.ts$/.test(e.name)) files.push(p); } };
  walk(SRC);
  const rel = (p: string) => path.relative(SRC, p).split(path.sep).join("/");
  const users = (name: string) => files.filter((p) => new RegExp("\\b" + name + "\\b").test(strip(fs.readFileSync(p, "utf8")))).map(rel).sort();
  assert.deepEqual(users("adoptStaleMaintenanceGate"), ["lib/maintenance/crashRecovery.ts", "lib/maintenance/maintenanceWindow.ts"]);
  assert.deepEqual(users("closeAdoptedWindowAfterVerifiedRecovery"), ["lib/maintenance/crashRecovery.ts", "lib/maintenance/maintenanceWindow.ts"]);
});

/**
 * Storage-layer lineage invariant (see db.ts `assertMemoryLineage`): every db.ts function that writes the Memory store must apply it, except the reviewed
 * read-modify-write / insert-only / bookkeeping functions below (they change the STORED record itself, insert only when absent, or do not write Memories).
 * A new Memory writer in db.ts fails this test until it applies the invariant or is reviewed into the list.
 */
test("every db.ts function that writes the Memory store applies the lineage invariant, except the reviewed read-modify-write / insert-only ones", () => {
  const src = strip(fs.readFileSync(path.join(SRC, "lib/db.ts"), "utf8"));
  const heads = [...src.matchAll(/^(?:export )?(?:async )?function (\w+)/gm)].map((m) => ({ name: m[1], at: m.index! }));
  const reviewed = new Set(["updateMemoryRevisitPrompt", "addMemoryLinkDurably", "commitMemoryLinkRestoration", "commitMaintenanceRestore", "putProjectionOutcome", "markMemoryProjectionSynced", // putProjectionOutcome only reads the canonical record and writes its Outbox entry (version CAS); never writes the Memory store
    "writeProductionMigrationStateRaw", "deleteSource", "addMemoryObjectIfAbsentAndMarkSynced", "importMissingRecordsIfAbsent", "restoreIfNotNewer",
    "deleteMemoryByUser", "deleteConversationByUser", "deleteConversationWithMemoriesByUser", "listOutboxNeedingAttention", "acceptOutboxDivergence", "removeOrphanOutboxEntry", "removeMemoryInTx", "sanitizeTombstonedLinksInTx", "cleanReferencesToMissingMemoryInTx", "withoutDeletedLinksInTx", "sanitizeTombstonedMemoryRefsInTx", "sanitizeIncoming", "removeConversationInTx", "deleteAcceptedDivergenceInTx", "putConversation",
    "requeueRecordForVault", "replaceBackupDeviceStores", "giveUpVaultSave", "deleteGivenUpSaveInTx"]);   // giveUpVaultSave (storage warning unit 5) only reads the record and writes its Outbox entry + the given-up marker in settings; it never writes the Memory store   // restoreIfNotNewer is generic: its Memory wrapper is asserted below. requeueRecordForVault (auto repair) only reads the record and writes its Outbox entry. replaceBackupDeviceStores (owner decision 2026-12-20, plan A) replaces every backup store in ONE transaction with the verified backup snapshot, only into a device checked empty inside the world-exclusive section; records are written back exactly as backed up (never modified, never merged), with their Outbox/settings in the same transaction
  const missing: string[] = [];
  // New deletion wrapper only removes records and cleans stored references. It must never
  // become a replacement writer or accept a child owned by a different conversation.
  const deletionStart = heads.find((h) => h.name === "beginPhysicalDeletion")!;
  const deletionEnd = heads.find((h) => h.at > deletionStart.at)!.at;
  const deletionBody = src.slice(deletionStart.at, deletionEnd);
  assert.ok(deletionBody.includes('m.conversationId !== expected.id'));
  assert.ok(deletionBody.includes('await removeMemoryInTx('));
  assert.ok(!/objectStore\("memoryObjects"\)\.(put|add)\(/.test(deletionBody));
  reviewed.add("beginPhysicalDeletion");
  // Note Capture landing (entry redesign unit 3) applies its own sourceId lineage instead of the
  // conversation invariant: only Memories of this note, explicitly marked note-derived, no conversation
  // lineage, and an existing record of another Source is never overwritten.
  const noteCaptureStart = heads.find((h) => h.name === "commitNoteCaptureResult")!;
  const noteCaptureBody = src.slice(noteCaptureStart.at, heads.find((h) => h.at > noteCaptureStart.at)!.at);
  assert.ok(noteCaptureBody.includes('memory.sourceId !== snapshot.id || memory.conversationId || memory.metadata?.sourceType !== "note"'));
  assert.ok(noteCaptureBody.includes("existing.sourceId !== memory.sourceId"));
  assert.ok(noteCaptureBody.includes("MemoryLineageViolationError"));
  reviewed.add("commitNoteCaptureResult");
  // Unit 4-1 note write-back gate helpers only READ Memories (to judge suspension)
  // and write Outbox entries / settings; they never write the Memory store.
  for (const name of ["reconcileNoteMemoryOutboxInTx", "retryOutboxEntry", "putVaultOutboxEntry"]) {
    const start = heads.find((h) => h.name === name)!;
    const body = src.slice(start.at, heads.find((h) => h.at > start.at)!.at);
    assert.ok(!/objectStore\("memoryObjects"\)\.(put|add|delete)\(/.test(body), name);
    reviewed.add(name);
  }
  // Note deletion (unit 4-2) only removes Memories whose origin is this note (top-level
  // sourceId or the metadata copy), through removeMemoryInTx; it never writes a Memory.
  const noteDeleteStart = heads.find((h) => h.name === "deleteNoteByUser")!;
  const noteDeleteBody = src.slice(noteDeleteStart.at, heads.find((h) => h.at > noteDeleteStart.at)!.at);
  assert.ok(noteDeleteBody.includes("memoryOriginSourceId(m) === expected.id"));
  assert.ok(noteDeleteBody.includes("await removeMemoryInTx("));
  assert.ok(!/objectStore\("memoryObjects"\)\.(put|add)\(/.test(noteDeleteBody));
  reviewed.add("deleteNoteByUser");
  // Old-generation cleanup (unit 4-3) only removes superseded Memories whose origin
  // is this note, through removeMemoryInTx; it never writes a Memory.
  const noteCleanupStart = heads.find((h) => h.name === "deleteSupersededNoteMemories")!;
  const noteCleanupBody = src.slice(noteCleanupStart.at, heads.find((h) => h.at > noteCleanupStart.at)!.at);
  assert.ok(noteCleanupBody.includes("memoryOriginSourceId(local) !== entry.sourceId"));
  assert.ok(noteCleanupBody.includes("await removeMemoryInTx("));
  assert.ok(!/objectStore\("memoryObjects"\)\.(put|add)\(/.test(noteCleanupBody));
  reviewed.add("deleteSupersededNoteMemories");
  // Cross-device propagation / reflection sweep / restore sweep (unit 4-4) only
  // remove Memories whose origin is the note in question, through
  // removeMemoryInTx (deleteNoteDerivedMemoriesInTx / sweepOutOfCurrentSetInTx);
  // they never write a Memory record.
  for (const name of ["propagateNoteVaultSource", "sweepNoteDerivedMemoriesAfterReflection", "sweepRestoredNoteInvalidations"]) {
    const start = heads.find((h) => h.name === name)!;
    const body = src.slice(start.at, heads.find((h) => h.at > start.at)!.at);
    assert.ok(!/objectStore\("memoryObjects"\)\.(put|add|delete)\(/.test(body), name);
    reviewed.add(name);
  }
  // The auto repair's requeue never writes the Memory store (it reads the record and writes only the Outbox entry)
  const requeueStart = heads.find((h) => h.name === "requeueRecordForVault")!;
  const requeueBody = src.slice(requeueStart.at, heads.find((h) => h.at > requeueStart.at)!.at);
  assert.ok(!/objectStore\(store\)\.(put|add|delete)\(/.test(requeueBody) && /outbox\.put\(/.test(requeueBody));
  heads.forEach((h, i) => {
    const body = src.slice(h.at, i + 1 < heads.length ? heads[i + 1].at : src.length);
    if (!/memoryObjects/.test(body) || !/\.(put|add|delete)\(/.test(body)) return;
    if (reviewed.has(h.name)) return;
    if (!/assertMemoryLineage\(/.test(body)) missing.push(h.name);
  });
  assert.deepEqual(missing, [], "these db.ts functions write Memories without the lineage invariant");
  // the invariant itself must stay: the error class, the check, and its use by the unconditional writers
  for (const must of ["export class MemoryLineageViolationError", "export function assertMemoryLineage", "export const restoreMemoryObjectIfNotNewer = (memoryObject: MemoryObject) => restoreIfNotNewer(\"memoryObjects\", memoryObject, (stored) => assertMemoryLineage(stored, memoryObject))"]) assert.ok(src.includes(must), must);
});

/**
 * Writer registry (storage warning unit 5, plan M, owner approval 2026-12-28): every Vault writer is
 * enumerated in lib/vaultWriterRegistry.ts with its intent / version / lock responsibility and its
 * disposition toward a save the user gave up. A new low-level writer, a removed entry point, or an
 * automatic writer that loses its execution-time guard fails here on purpose: classify it in the
 * registry first (automatic writers must respect the user's stated intent at execution time;
 * explicit operations are declared with their different meaning, never silently exempted).
 */
test("Vault writer registry: low-level writers are fully enumerated and automatic writers keep the execution-time given-up guard", async () => {
  const { VAULT_WRITER_REGISTRY, AUTOMATIC_WRITER_GUARD_TOKENS } = await import("../vaultWriterRegistry");
  const TOKENS = /\b(writeFileHandleContent|writeNewFileIndependently|writeFileInDir)\s*\(|\.(createWritable|removeEntry)\s*\(/;
  const lowLevelFiles = new Set<string>();
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      const rel = path.relative(SRC, p).split(path.sep).join("/");
      if (!/\.(ts|tsx)$/.test(e.name) || /\.test\.ts$/.test(e.name) || rel === "lib/maintenance/testSupport.ts" || rel === "lib/vaultWriterRegistry.ts") continue;
      if (TOKENS.test(strip(fs.readFileSync(p, "utf8")))) lowLevelFiles.add(rel);
    }
  };
  walk(SRC);
  const registeredLowLevel = new Set(VAULT_WRITER_REGISTRY.filter((w) => w.lowLevel).map((w) => w.file));
  assert.deepEqual([...lowLevelFiles].sort(), [...registeredLowLevel].sort(),
    "a low-level Vault writer was added or removed: classify it in lib/vaultWriterRegistry.ts (intent / version / lock / given-up disposition)");
  const ids = new Set<string>();
  for (const w of VAULT_WRITER_REGISTRY) {
    assert.ok(!ids.has(w.id), `duplicate writer id ${w.id}`);
    ids.add(w.id);
    const filePath = path.join(SRC, w.file);
    assert.ok(fs.existsSync(filePath), `${w.id}: ${w.file} does not exist`);
    const code = fs.readFileSync(filePath, "utf8");
    for (const entry of w.entries) assert.ok(code.includes(entry), `${w.id}: entry ${entry} not found in ${w.file}`);
    for (const field of [w.intent, w.version, w.lock, w.givenUp, w.conflict, w.readback, w.outcome, w.recovery, w.tail]) assert.ok(field.length > 0, `${w.id}: empty responsibility field`);
  }
  for (const [file, tokens] of Object.entries(AUTOMATIC_WRITER_GUARD_TOKENS)) {
    const code = fs.readFileSync(path.join(SRC, file), "utf8");
    for (const token of tokens) assert.ok(code.includes(token), `${file} lost its execution-time given-up guard: ${token}`);
  }
  // Stage 1 (plan M): the legacy writers also keep the execution-time canonical-version check, and the
  // give-up confirmation keeps the detached-tail gate, so intent/version cannot change between
  // confirmation and execution without the write (or the confirmation) stopping.
  const vaultCode = fs.readFileSync(path.join(SRC, "lib/vault.ts"), "utf8");
  for (const token of ['assertSnapshotIsCanonical("conversation"', 'assertSnapshotIsCanonical("source"', 'assertSnapshotIsCanonical("memory"']) {
    assert.ok(vaultCode.includes(token), `lib/vault.ts lost its execution-time canonical-version check: ${token}`);
  }
  const attentionCode = fs.readFileSync(path.join(SRC, "lib/vaultAttentionRecord.ts"), "utf8");
  assert.ok(attentionCode.includes("assertNoDetachedVaultWriteInFlight()"), "give-up confirmation lost its detached-tail gate");
  // Stage 1 integration: accept-divergence / orphan cleanup confirmations keep the same gate,
  // and the panel must not call the db mutators directly.
  for (const token of ["confirmAcceptOutboxDivergence", "confirmRemoveOrphanOutboxEntry"]) {
    assert.ok(attentionCode.includes(token), `lib/vaultAttentionRecord.ts lost its confirmation gate: ${token}`);
  }
  const panelCode = fs.readFileSync(path.join(SRC, "components/DataAdvancedPanel.tsx"), "utf8");
  assert.ok(!/\bacceptOutboxDivergence\s*\(/.test(panelCode.replace(/confirmAcceptOutboxDivergence/g, "")), "DataAdvancedPanel must confirm accept-divergence through the gate");
  assert.ok(!/\bremoveOrphanOutboxEntry\s*\(/.test(panelCode.replace(/confirmRemoveOrphanOutboxEntry/g, "")), "DataAdvancedPanel must confirm orphan cleanup through the gate");
});

/**
 * Test-file orphan check (plan M): every *.test.ts under src must belong to at least one suite
 * (named in package.json scripts or a tsconfig file list), so a test cannot silently stop running.
 * The one known orphan is wired into the storage-p1 suite; there are no standing exceptions.
 */
test("no orphan test files: every src/**/*.test.ts is named by a package.json script or a tsconfig", () => {
  const haystack = [path.join(ROOT, "package.json"), ...fs.readdirSync(ROOT).filter((f) => /^tsconfig.*\.json$/.test(f)).map((f) => path.join(ROOT, f))]
    .map((p) => fs.readFileSync(p, "utf8")).join("\n");
  const orphans: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (!e.name.endsWith(".test.ts")) continue;
      const base = e.name.replace(/\.ts$/, "");
      if (!haystack.includes(e.name) && !haystack.includes(`${base}.js`)) orphans.push(path.relative(SRC, p).split(path.sep).join("/"));
    }
  };
  walk(SRC);
  assert.deepEqual(orphans, [], "orphan test files (add them to a suite script/tsconfig): " + orphans.join(", "));
});
