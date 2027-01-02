import test from "node:test";
import assert from "node:assert/strict";
import {
  addPreferenceRule,
  buildPreferenceRuleSection,
  continuingRuleFromTurns,
  detectPreferenceRuleCandidate,
  emptyPreferenceRulesState,
  homeRuleButtons,
  homeRulesDateChanged,
  isReferentialRuleizeRequest,
  markPreferenceRuleDone,
  mergePreferenceRulesStates,
  parsePreferenceRulesStateDetailed,
  parsePreferenceRulesStateStrict,
  preferenceRuleActivationText,
  preferenceRuleDisplayTitle,
  renamePreferenceRule,
  preferenceRuleRepeatText,
  detectPreferenceRuleChoice,
  resolvePreferenceRuleChoice,
  preferenceRuleConfirmationLine,
  preferenceRuleConfirmationChoices,
  preferenceRuleCancelledLine,
  PREFERENCE_RULE_CHOICE_LABELS,
  preferenceRuleCreatedLine,
  preferenceRuleSimilarRules,
  preferenceRuleDeliveryLine,
  preferenceRuleQuoteAddsInfo,
  preferenceRuleWouldExceedCap,
  removePreferenceRule,
  retryActivatedPreferenceRuleId,
  ruleBlockedByWill,
  sanitizePreferenceRuleLines,
  selectSceneRule,
  serializePreferenceRulesState,
  setPreferenceRuleEnabled,
  type PreferenceRulesState,
} from "./preferenceRules";
import { HOME_PERSONAL_QUESTIONS, buildHomeQuestionSection, homeQuestionCaptureNote, resolveHomePersonalQuestion, retryHomeQuestionId, revalidateHomePersonalQuestion, selectHomePersonalQuestion, type HomeQuestionState } from "./homePersonalQuestion";
import type { ProfileFact } from "./profile";
import type { ProfileWillRecord } from "./profileWill";

let seq = 0;
const meta = () => ({ newId: () => `rule-${++seq}`, now: "2026-12-19T00:00:00.000Z" });

function stateWith(text: string): PreferenceRulesState {
  const candidate = detectPreferenceRuleCandidate(text);
  assert.ok(candidate, text);
  const out = addPreferenceRule(emptyPreferenceRulesState(), candidate, meta());
  assert.ok(out.ok);
  return out.state;
}

test("形成：明示トリガー＋継続表現だけを拾う", () => {
  const weight = detectPreferenceRuleCandidate("体重とトレーニング内容を報告したら、次から前回と比較してフィードバックして");
  assert.ok(weight);
  assert.equal(weight.kind, "scene");
  assert.ok(weight.triggerTerms.includes("体重"));
  assert.ok(weight.triggerTerms.includes("トレーニング"));
  assert.ok(weight.quote.includes("次から"));

  const story = detectPreferenceRuleCandidate("自分の出来事を少し混ぜて1日1回物語を創作してほしい。ルール化して");
  assert.ok(story);
  assert.equal(story.kind, "daily");
  assert.equal(story.title, "今日の物語");

  const always = detectPreferenceRuleCandidate("いつも相談のときは結論から言ってほしい");
  assert.ok(always);
  assert.equal(always.kind, "scene");
});

test("形成：単発依頼・迷い・他者発言・質問・感謝は拾わない", () => {
  for (const text of [
    "今日は短く返して",
    "体重は74kgだった。フィードバックして",
    "次から短く返してほしいかも",
    "もし次から短く返してほしいと言ったらどうする",
    "彼女が次から短く返してほしいって言ってた",
    "毎日英語の問題を出してほしくない",
    "彼女が毎日英語の問題を出してほしいと言っていた",
    "次から短く返してほしい？",
    "いつもありがとう",
    "次から体重の話はしないでほしい",
    "",
  ]) {
    assert.equal(detectPreferenceRuleCandidate(text), null, text);
  }
});

test("形成：実例（2026-12-19）「伝えていくので〜もらいたい」と「これをルール化したい」", () => {
  const wish = "体重とその日のトレーニングや食べたものなどを伝えていくのでフィードバックをもらいたい。";
  const direct = detectPreferenceRuleCandidate(wish);
  assert.ok(direct);
  assert.equal(direct.kind, "scene");
  assert.ok(direct.triggerTerms.includes("体重"));
  assert.ok(direct.triggerTerms.includes("トレーニング"));
  assert.ok(direct.instruction.includes("フィードバックをもらいたい"));

  // 直前の報告を挟んでも、希望発言を内容として拾う
  const referential = detectPreferenceRuleCandidate("これをルール化したい。", {
    previousUserTexts: [wish, "74.1キロ\nトレーニングなし。\nマックでザクザクジューシーチキンを食べる"],
  });
  assert.ok(referential);
  assert.equal(referential.instruction, direct.instruction);
  assert.ok(referential.quote.includes("伝えていくので"));
  assert.ok(referential.quote.includes("これをルール化したい"));
  assert.ok(referential.triggerTerms.includes("体重"));

  // 継続表現の無い希望でも、明示のルール化指示があれば直前発言から形成する
  const fromSingle = detectPreferenceRuleCandidate("これをルール化して", {
    previousUserTexts: ["体重を伝えるのでフィードバックして"],
  });
  assert.ok(fromSingle);
  assert.ok(fromSingle.instruction.includes("フィードバックして"));

  // 内容を特定できなければ形成しない（fail-closed）
  assert.equal(detectPreferenceRuleCandidate("これをルール化したい。"), null);
  assert.equal(
    detectPreferenceRuleCandidate("これをルール化したい。", { previousUserTexts: ["今日はいい天気だね"] }),
    null
  );
  assert.ok(isReferentialRuleizeRequest("これをルール化したい。"));
  assert.equal(isReferentialRuleizeRequest("これをルール化したい？"), false);

  // ルール化指示を繰り返しても、指示表現そのものを内容にせず元の希望まで遡る
  const repeated = detectPreferenceRuleCandidate("これをルール化したい。", {
    previousUserTexts: ["体重を伝えるのでフィードバックして", "この内容をルール化してほしい"],
  });
  assert.ok(repeated);
  assert.ok(repeated.instruction.includes("フィードバックして"));
  assert.ok(!repeated.instruction.includes("この内容を"));

  // 否定・伝聞・単発は従来どおり拾わない
  for (const text of [
    "体重を伝えていくのでフィードバックをもらいたくない",
    "彼女が体重を伝えていくのでフィードバックをもらいたいって言ってた",
    "今日フィードバックをもらいたい",
    "これをルール化したくない",
  ]) {
    assert.equal(detectPreferenceRuleCandidate(text, { previousUserTexts: [wish] }), null, text);
  }
});

test("競合：明示訂正が無い似た希望は併用する／重複は作らない／上限", () => {
  let state = stateWith("体重を報告したら、次から前回と比較して");
  const dup = addPreferenceRule(state, detectPreferenceRuleCandidate("体重を報告したら、次から前回と比較して")!, meta());
  assert.deepEqual(dup, { ok: false, reason: "duplicate" });

  const next = addPreferenceRule(state, detectPreferenceRuleCandidate("体重を報告したら、次から励ましてほしい")!, meta());
  assert.ok(next.ok);
  assert.deepEqual(next.supersededIds, []);
  state = next.state;
  assert.equal(state.rules.filter((r) => r.status === "active").length, 2);
  assert.equal(state.rules.filter((r) => r.status === "superseded").length, 0);

  // 上限12件
  let capped = emptyPreferenceRulesState();
  for (let i = 0; i < 12; i++) {
    const out = addPreferenceRule(
      capped,
      { kind: "scene", title: `t${i}`, instruction: `指示${i}をしてほしい`, triggerTerms: [`語${i}`], quote: `次から指示${i}をしてほしい` },
      meta()
    );
    assert.ok(out.ok);
    capped = out.state;
  }
  const over = addPreferenceRule(
    capped,
    { kind: "scene", title: "over", instruction: "別の指示をしてほしい", triggerTerms: ["別語"], quote: "次から別の指示をしてほしい" },
    meta()
  );
  assert.deepEqual(over, { ok: false, reason: "cap" });
});

test("配信：場面一致ターンだけ発火し、オフ・削除・置き換え済みは発火しない", () => {
  let state = stateWith("体重とトレーニング内容を報告したら、次から前回と比較してフィードバックして");
  const hit = selectSceneRule("今日の体重は74.5kg、トレーニングはスクワットをした", state.rules, []);
  assert.ok(hit);
  assert.equal(selectSceneRule("今日はいい天気だね", state.rules, []), null);

  state = setPreferenceRuleEnabled(state, hit.id, false, "2026-12-19T01:00:00.000Z");
  assert.equal(selectSceneRule("体重は74kg", state.rules, []), null);
  assert.equal(homeRuleButtons(state, "2026-12-19").length, 0);

  state = setPreferenceRuleEnabled(state, hit.id, true, "2026-12-19T02:00:00.000Z");
  assert.ok(selectSceneRule("体重は74kg", state.rules, []));
  state = removePreferenceRule(state, hit.id, "2026-12-19T03:00:00.000Z");
  assert.equal(selectSceneRule("体重は74kg", state.rules, []), null);
  assert.equal(state.rules[0].status, "removed"); // tombstoneとして残る
});

test("継続：ルールボタンから入った会話ではトリガー語の無い後続ターンでも同じルールが続く", () => {
  const state = stateWith("体重とトレーニング内容を報告したら、次から前回と比較してフィードバックして");
  const rule = state.rules[0];
  const activation = preferenceRuleActivationText(rule);
  // 発動文がある会話：後続ターン（「戻らない。咳が出る。」）でも継続する
  assert.equal(continuingRuleFromTurns([activation, "73.7キロ"], state.rules, [])?.id, rule.id);
  // 表示名変更前に始めた会話の旧発動文でも継続する（PR #207 Codex P2）
  const legacyActivation = `「${rule.title}」のルールでお願いします`;
  assert.equal(continuingRuleFromTurns([legacyActivation, "73.7キロ"], state.rules, [])?.id, rule.id);
  // 旧発動文も部分一致・引用では継続しない（完全一致のみ）
  assert.equal(continuingRuleFromTurns([`${legacyActivation}と言った`, "73.7キロ"], state.rules, []), null);
  // 発動文が無い通常会話では継続しない（場面一致だけでルール会話化しない）
  assert.equal(continuingRuleFromTurns(["73.7キロ", "戻らない。咳が出る。"], state.rules, []), null);
  // 部分一致・引用では継続しない（完全一致のみ）
  assert.equal(continuingRuleFromTurns([`${activation}と言った`, "73.7キロ"], state.rules, []), null);
  // オフにしたルールは継続しない
  const off = setPreferenceRuleEnabled(state, rule.id, false, "2026-12-19T01:00:00.000Z");
  assert.equal(continuingRuleFromTurns([activation], off.rules, []), null);
  assert.equal(continuingRuleFromTurns([legacyActivation], off.rules, []), null);
});

test("意思遮断：遮断対象語を含むルールは発火しない", () => {
  const state = stateWith("体重を報告したら、次から前回と比較して");
  const will: ProfileWillRecord[] = [
    {
      id: "w1",
      kind: "refuse-delivery",
      anchorTerms: [],
      targetTerms: ["体重"],
      createdAt: "2026-12-19T00:00:00.000Z",
      updatedAt: "2026-12-19T00:00:00.000Z",
      status: "active",
    },
  ];
  assert.ok(ruleBlockedByWill(state.rules[0], will));
  assert.equal(selectSceneRule("体重は74kg", state.rules, will), null);
  // 前提スイッチ（refuse-use）は前提のみに効き、ルールには連動しない
  const switchWill: ProfileWillRecord[] = [{ ...will[0], kind: "refuse-use", targetTerms: undefined, anchorTerms: ["体重"] }];
  assert.equal(ruleBlockedByWill(state.rules[0], switchWill), false);
  assert.ok(selectSceneRule("体重は74kg", state.rules, switchWill));
  // 解除済み意思では遮断しない
  assert.ok(selectSceneRule("体重は74kg", state.rules, [{ ...will[0], status: "released" }]));
});

test("頻度型：実施後もボタンは残り今日済みとして示す（再起動できる）", () => {
  let state = stateWith("自分の出来事を少し混ぜて1日1回物語を創作してほしい。ルール化して");
  assert.deepEqual(homeRuleButtons(state, "2026-12-19").map((b) => b.doneToday), [false]);
  state = markPreferenceRuleDone(state, state.rules[0].id, "2026-12-19", "2026-12-19T04:00:00.000Z");
  // 消えずに残り、今日済みが分かる（使う人に理由が見える形）
  assert.deepEqual(homeRuleButtons(state, "2026-12-19").map((b) => b.doneToday), [true]);
  // 翌日（午前4時境界を過ぎた日）は通常表示に戻る
  assert.deepEqual(homeRuleButtons(state, "2026-12-20").map((b) => b.doneToday), [false]);
  // オフでは出ない
  state = setPreferenceRuleEnabled(state, state.rules[0].id, false, "2026-12-19T05:00:00.000Z");
  assert.equal(homeRuleButtons(state, "2026-12-20").length, 0);
  assert.equal(preferenceRuleActivationText(state.rules[0]), "今日の物語を聞かせて");
  const line = preferenceRuleDeliveryLine(state.rules[0], "activated");
  assert.ok(line.includes("創作であることを冒頭で明示"));
  assert.ok(line.includes("事実の記録ではない"));
});

test("保存形式：往復・厳密読み取り・統合で削除が巻き戻らない", () => {
  let state = stateWith("体重を報告したら、次から前回と比較して");
  const text = serializePreferenceRulesState(state);
  assert.deepEqual(parsePreferenceRulesStateStrict(text), state);
  assert.equal(parsePreferenceRulesStateStrict("{壊れた"), null);
  assert.equal(parsePreferenceRulesStateDetailed("{壊れた").droppedCount, 1);
  assert.deepEqual(parsePreferenceRulesStateStrict(null), emptyPreferenceRulesState());
  assert.deepEqual(parsePreferenceRulesStateStrict(""), emptyPreferenceRulesState());

  const removed = removePreferenceRule(state, state.rules[0].id, "2026-12-20T00:00:00.000Z");
  const merged = mergePreferenceRulesStates(state, removed);
  assert.equal(merged.rules[0].status, "removed");
  const mergedReverse = mergePreferenceRulesStates(removed, state);
  assert.equal(mergedReverse.rules[0].status, "removed");
  state = removed;
});

test("サーバー再検証：不正な配信行は空になり、通常ターンは節自体が無い", () => {
  assert.deepEqual(sanitizePreferenceRuleLines(undefined), []);
  assert.deepEqual(sanitizePreferenceRuleLines("文字列"), []);
  assert.deepEqual(sanitizePreferenceRuleLines([123, null]), []);
  assert.equal(buildPreferenceRuleSection([]), "");
  const lines = sanitizePreferenceRuleLines(["マイルール：「短く返して」", "x".repeat(1000), "3件目"]);
  assert.equal(lines.length, 2);
  assert.ok(lines[1].length <= 320);
  assert.ok(buildPreferenceRuleSection(lines).includes("本人のマイルール"));
});

// ---------------------------------------------------------------------------
// ホームのパーソナル質問
// ---------------------------------------------------------------------------

function fact(category: string, statement: string): ProfileFact {
  return {
    slot: `${category}:x`,
    category,
    statement,
    status: "current",
    contested: false,
    pendingCount: 0,
    evidence: [],
    distinctConversations: 1,
    firstStatedAt: "2026-12-01T00:00:00.000Z",
    lastStatedAt: "2026-12-01T00:00:00.000Z",
    hasExplicitChange: false,
  } as ProfileFact;
}

test("ホーム質問：頻度制御（同日・翌日は出さない／間引き日は出さない）", () => {
  const empty: HomeQuestionState = { answeredIds: [] };
  // 2026-12-19 の序数 % 3 を確認し、出る日・出ない日を固定する
  const shown = ["2026-12-19", "2026-12-20", "2026-12-21", "2026-12-22"].map((today) =>
    selectHomePersonalQuestion({ today, state: empty, facts: [] })?.id ?? null
  );
  assert.ok(shown.some((id) => id !== null), "出る日がある");
  assert.ok(shown.some((id) => id === null), "間引きで出ない日がある");

  const day = ["2026-12-19", "2026-12-20", "2026-12-21", "2026-12-22"].find(
    (today) => selectHomePersonalQuestion({ today, state: empty, facts: [] }) !== null
  )!;
  // 同日に表示済みなら出さない
  assert.equal(selectHomePersonalQuestion({ today: day, state: { lastShownDate: day, answeredIds: [] }, facts: [] }), null);
  // 翌日も出さない（2日空ける）
  const next = new Date(Date.parse(day) + 86400000).toISOString().slice(0, 10);
  assert.equal(selectHomePersonalQuestion({ today: next, state: { lastShownDate: day, answeredIds: [] }, facts: [] }), null);
});

test("ホーム質問：未充足だけを聞き、回答済み・充足済み・意思遮断カテゴリは出さない", () => {
  const empty: HomeQuestionState = { answeredIds: [] };
  const day = ["2026-12-19", "2026-12-20", "2026-12-21", "2026-12-22", "2026-12-23", "2026-12-24"].find(
    (today) => selectHomePersonalQuestion({ today, state: empty, facts: [] }) !== null
  )!;
  const first = selectHomePersonalQuestion({ today: day, state: empty, facts: [] })!;
  // 回答済みなら別の質問になる
  const afterAnswer = selectHomePersonalQuestion({ today: day, state: { answeredIds: [first.id] }, facts: [] });
  assert.notEqual(afterAnswer?.id, first.id);
  // 全カテゴリ遮断なら出さない
  assert.equal(
    selectHomePersonalQuestion({
      today: day,
      state: empty,
      facts: [],
      blockedCategories: ["preference", "occupation", "residence", "goal", "project"],
    }),
    null
  );
  // 音楽の前提が既にあれば音楽の質問は出ない（全日で確認）
  const facts = [fact("preference", "好きな音楽はジャズ")];
  for (const today of ["2026-12-19", "2026-12-20", "2026-12-21", "2026-12-22", "2026-12-23", "2026-12-24", "2026-12-25", "2026-12-26"]) {
    const q = selectHomePersonalQuestion({ today, state: empty, facts });
    assert.notEqual(q?.id, "music", today);
  }
});

test("ホーム質問：同期後に遮断カテゴリになった表示中の質問は消える", () => {
  const music = HOME_PERSONAL_QUESTIONS.find((q) => q.id === "music")!;
  assert.equal(revalidateHomePersonalQuestion(music, ["preference"]), null);
  assert.equal(revalidateHomePersonalQuestion(music, ["occupation"]), music);
  assert.equal(revalidateHomePersonalQuestion(null, ["preference"]), null);
});

test("頻度型：物語でない毎日の希望に物語の指示を付けない", () => {
  const line = preferenceRuleDeliveryLine(
    { kind: "daily", instruction: "毎日英語の問題を出してほしい" },
    "activated"
  );
  assert.ok(!line.includes("物語を創作"));
  assert.ok(line.includes("毎日英語の問題を出してほしい"));
});

test("上限：明示訂正の置き換えだけ上限到達時でも追加できる", () => {
  let state = emptyPreferenceRulesState();
  for (let i = 0; i < 12; i++) {
    const candidate = detectPreferenceRuleCandidate(`体重を報告したら、次から${i}番目の形で返して`);
    assert.ok(candidate);
    // 場面が重ならないようトリガー語を差し替えて12件まで埋める
    const out = addPreferenceRule(state, { ...candidate, triggerTerms: [`場面${i}`] }, meta());
    assert.ok(out.ok, String(i));
    state = out.state;
  }
  const replacement = detectPreferenceRuleCandidate("体重を報告したら、次から短く返して");
  assert.ok(replacement);
  assert.equal(preferenceRuleWouldExceedCap(state, { ...replacement, triggerTerms: ["場面0"] }), true);
  assert.equal(preferenceRuleWouldExceedCap(state, { ...replacement, triggerTerms: ["場面0"], replacesExisting: true }), false);
  assert.equal(preferenceRuleWouldExceedCap(state, { ...replacement, triggerTerms: ["新しい場面"] }), true);
});

test("再試行：発動ルールは同じ会話の再試行にだけ引き継ぐ", () => {
  const pending = { conversationId: "conv-1", ruleId: "rule-9" };
  assert.equal(retryActivatedPreferenceRuleId(pending, "conv-1"), "rule-9");
  assert.equal(retryActivatedPreferenceRuleId(pending, "conv-2"), undefined);
  assert.equal(retryActivatedPreferenceRuleId(null, "conv-1"), undefined);
});

test("日付境界：読み込んだ日付と今日が違えばホームボタンを読み直す", () => {
  assert.equal(homeRulesDateChanged("2026-12-19", "2026-12-20"), true);
  assert.equal(homeRulesDateChanged("2026-12-19", "2026-12-19"), false);
  // 初回読み込み前は読み直しの対象にしない（初回effectが担う）
  assert.equal(homeRulesDateChanged(null, "2026-12-19"), false);
  // 実施済みの頻度型は同日は今日済み表示、翌日には通常表示へ戻る
  const state = stateWith("自分の出来事を少し混ぜて、毎日物語を作ってほしい");
  const rule = state.rules[0];
  const done = markPreferenceRuleDone(state, rule.id, "2026-12-19", "2026-12-19T00:00:00.000Z");
  assert.deepEqual(homeRuleButtons(done, "2026-12-19").map((b) => b.doneToday), [true]);
  assert.deepEqual(homeRuleButtons(done, "2026-12-20").map((b) => b.doneToday), [false]);
});

test("ホーム質問：再読み込み後の再試行でも場面行を復元する（初回ターンのみ）", () => {
  const first = { id: "conv-1", homeQuestion: { id: "place", category: "preference" }, turns: [{ role: "ai" }, { role: "user" }, { role: "ai" }] };
  // 保持が消えた（再読み込み）状態でも、保存済みの印から復元する
  assert.equal(retryHomeQuestionId(null, first), "place");
  // 保持中ならそれを使う
  assert.equal(retryHomeQuestionId({ conversationId: "conv-1", questionId: "place" }, first), "place");
  // 2ターン目以降は通常会話に戻す
  const second = { ...first, turns: [...first.turns, { role: "user" }] };
  assert.equal(retryHomeQuestionId(null, second), undefined);
  // 印が無い・未知IDは渡さない
  assert.equal(retryHomeQuestionId(null, { id: "conv-2", turns: [{ role: "user" }] }), undefined);
  assert.equal(retryHomeQuestionId(null, { id: "conv-3", homeQuestion: { id: "unknown", category: "preference" }, turns: [{ role: "user" }] }), undefined);
});

test("ホーム質問：場面行とCapture注記（回答初回ターンの短縮・前提候補の積極検討）", () => {
  const place = resolveHomePersonalQuestion("place")!;
  assert.equal(place.question, "好きな場所や、落ち着く場所はある？");
  assert.equal(resolveHomePersonalQuestion("unknown"), null);
  assert.equal(resolveHomePersonalQuestion(undefined), null);
  const section = buildHomeQuestionSection(place);
  assert.ok(section.includes("ホームの前提質問への回答"));
  assert.ok(section.includes("短く受け取り"));
  assert.ok(section.includes("深掘りの質問は重ねない"));
  assert.ok(section.includes("本人が話を広げたら通常の会話に戻る"));
  assert.equal(buildHomeQuestionSection(null), "");
  const note = homeQuestionCaptureNote(place);
  assert.ok(note.includes("前提質問"));
  assert.ok(note.includes("category=preference"));
  assert.ok(note.includes("積極的に検討"));
  assert.ok(note.includes("推測"));
});


test("ルールカード表示：指示文と実質同じ根拠は出さず、固有情報がある根拠だけ出す", () => {
  // 体重ルール（実例）：根拠は指示文＋「ルール化して」だけ
  assert.equal(preferenceRuleQuoteAddsInfo({
    instruction: "体重とトレーニング内容や食事の内容を伝えるのでフィードバックをもらいたい。基本的に朝の体重を記録する。トレーニングや食べたものは前日のものを記載する。",
    quote: "体重とトレーニング内容や食事の内容を伝えるのでフィードバックをもらいたい。基本的に朝の体重を記録する。トレーニングや食べたものは前日のものを記載する。 ルール化して",
  }), false);
  // 天気ルール（実例）：根拠は「毎朝、」＋指示文＋「をルール化して」
  assert.equal(preferenceRuleQuoteAddsInfo({
    instruction: "その日に雨が降るか、傘が必要かをネットで調べて教えてくれることを 場所は松戸市と東京都中央区",
    quote: "毎朝、その日に雨が降るか、傘が必要かをネットで調べて教えてくれることをルール化して。 場所は松戸市と東京都中央区",
  }), false);
  // 根拠にだけ地名・条件がある場合は出す
  assert.equal(preferenceRuleQuoteAddsInfo({
    instruction: "雨が降るか教えてほしい",
    quote: "毎朝、松戸市で雨が降るか教えてほしい。ルール化して",
  }), true);
  // 空の根拠は出さない
  assert.equal(preferenceRuleQuoteAddsInfo({ instruction: "何か", quote: "" }), false);
});

test("訂正：明示したときだけ似た既存ルールを置き換え、通知文に旧ルール名が入る", () => {
  let state = stateWith("最初にその月の目標を立てて、次から途中経過を報告するからレビューしてほしい");
  // 週目標は月目標と発火語「目標」が重なっても、訂正の明示が無ければ併用する
  const weekly = detectPreferenceRuleCandidate("1週間の始まりにその週の目標を立てて、次から途中報告をレビューしてほしい");
  assert.ok(weekly);
  assert.equal(weekly.replacesExisting, undefined);
  const added = addPreferenceRule(state, weekly, meta());
  assert.ok(added.ok);
  assert.deepEqual(added.supersededIds, []);
  state = added.state;
  assert.equal(state.rules.filter((r) => r.status === "active").length, 2);

  // 明示訂正では似た既存ルールだけ置き換える
  const correction = detectPreferenceRuleCandidate("目標のルールを訂正して、次から週の目標だけレビューしてほしい");
  assert.ok(correction);
  assert.equal(correction.replacesExisting, true);
  const replaced = addPreferenceRule(state, correction, meta());
  assert.ok(replaced.ok);
  assert.ok(replaced.supersededIds.length >= 1);
  const line = preferenceRuleCreatedLine(correction, ["目標"]);
  assert.ok(line.includes("置き換え済み"));
  assert.ok(line.includes("目標"));
});

test("訂正：継続表現が無くても明示訂正＋依頼形なら候補になる／通常の言い直しは置き換えない", () => {
  const correction = detectPreferenceRuleCandidate("体重のルールを訂正して、短く返して");
  assert.ok(correction);
  assert.equal(correction.replacesExisting, true);
  const plain = detectPreferenceRuleCandidate("体重を報告したら、次から短く返して");
  assert.ok(plain);
  assert.equal(plain.replacesExisting, undefined);
  // 通常の訂正依頼はルール訂正ではない（単発は候補にならず、継続形でも置き換えない）
  assert.equal(detectPreferenceRuleCandidate("この文章の誤字を訂正して"), null);
  assert.equal(detectPreferenceRuleCandidate("この文章を修正して"), null);
  const typoRule = detectPreferenceRuleCandidate("次からこの文章の誤字を訂正してほしい");
  assert.ok(typoRule);
  assert.equal(typoRule.replacesExisting, undefined);
  // ルールを対象にした訂正と、直前の指定そのものを直す言い方は明示訂正
  assert.equal(detectPreferenceRuleCandidate("前のルールを変えて、次から短く返して")?.replacesExisting, true);
  assert.equal(
    detectPreferenceRuleCandidate("月初めじゃなくて週初めに訂正して、次から目標をレビューしてほしい")?.replacesExisting,
    true
  );
});

test("選択肢確認：候補は保存前に確認し、確定は選択肢ラベルの完全一致だけ", () => {
  const state = stateWith("最初にその月の目標を立てて、次から途中経過を報告するからレビューしてほしい");
  const weeklyText = "1週間の始まりにその週の目標を立てて、次から途中報告をレビューしてほしい";
  const weekly = detectPreferenceRuleCandidate(weeklyText)!;
  const similar = preferenceRuleSimilarRules(state, weekly);
  assert.equal(similar.length, 1);
  // 似たルールがあるときは追加／置き換え／やめる、無いときは保存／やめる
  assert.deepEqual(preferenceRuleConfirmationChoices(1), ["coexist", "replace", "cancel"]);
  assert.deepEqual(preferenceRuleConfirmationChoices(0), ["create", "cancel"]);
  const line = preferenceRuleConfirmationLine(weekly, similar.map((r) => r.title));
  assert.ok(line.includes("マイルールとして保存しますか？"));
  assert.ok(line.includes("まだ保存されない"));
  assert.ok(line.includes("保存したとは言わない"));
  // 長い希望＋似たルールが複数でも、320文字の配信上限で確認が途切れない
  const longCandidate = { ...weekly, quote: "あ".repeat(400) };
  const manyTitles = Array.from({ length: 12 }, (_, i) => `似たルール${i}`.padEnd(24, "あ"));
  const longLine = preferenceRuleConfirmationLine(longCandidate, manyTitles);
  assert.ok(longLine.length <= 320);
  assert.ok(longLine.includes("マイルールとして保存しますか？"));
  assert.ok(longLine.includes("まだ保存されない"));
  assert.ok(longLine.includes("など12件"));
  assert.deepEqual(sanitizePreferenceRuleLines([longLine]), [longLine]);
  // 作成確認・置き換え通知も同じ上限で途切れない
  const longCreatedLine = preferenceRuleCreatedLine(longCandidate, manyTitles);
  assert.ok(longCreatedLine.length <= 320);
  assert.ok(longCreatedLine.includes("ルールで覚えますね"));
  assert.deepEqual(sanitizePreferenceRuleLines([longCreatedLine]), [longCreatedLine]);
  // 確定は選択肢ラベルの完全一致だけ（ボタン送信文）
  assert.equal(detectPreferenceRuleChoice(PREFERENCE_RULE_CHOICE_LABELS.create), "create");
  assert.equal(detectPreferenceRuleChoice(PREFERENCE_RULE_CHOICE_LABELS.coexist), "coexist");
  assert.equal(detectPreferenceRuleChoice(PREFERENCE_RULE_CHOICE_LABELS.replace), "replace");
  assert.equal(detectPreferenceRuleChoice(PREFERENCE_RULE_CHOICE_LABELS.cancel), "cancel");
  assert.equal(detectPreferenceRuleChoice("保存する。"), "create");
  // 自由文は、肯定でも否定でも質問でも確定として読まない
  for (const text of [
    "置き換えて", "併用して", "両方でお願い", "併用でお願い", "置き換えでお願い",
    "併用しないで、置き換えて", "置き換えないで、併用して",
    "置き換えないで", "置き換えてほしくない", "置き換えるのはやめて",
    "併用してほしくない", "併用したくない", "両方にしてほしくない",
    "置き換えるとどうなる？", "併用できる？", "両方の違いを教えて",
    "併用ってどういう意味？", "置き換えたら前のルールは消えるの？",
    "置き換えるか併用するか迷ってる", "どっちでもいい", "今日はいい天気だね",
    "保存して", "追加して", "やめて",
  ]) {
    assert.equal(detectPreferenceRuleChoice(text), null, text);
  }
  // 併用の確定では既存は残り、置き換えの確定では置き換え済みになる
  const coexist = addPreferenceRule(state, weekly, meta());
  assert.ok(coexist.ok && coexist.supersededIds.length === 0);
  const replace = addPreferenceRule(state, { ...weekly, replacesExisting: true }, meta());
  assert.ok(replace.ok && replace.supersededIds.length === 1);
  // 確定は正常に提示された確認に結び付ける：提示状態が無ければラベルでも保存されない
  // （候補ターンの失敗・空返信・中断で確認が出なかった場合、再読み込み後など）
  assert.equal(resolvePreferenceRuleChoice(null, PREFERENCE_RULE_CHOICE_LABELS.create), null);
  assert.equal(resolvePreferenceRuleChoice(undefined, PREFERENCE_RULE_CHOICE_LABELS.replace), null);
  const presented = { candidate: weekly, choices: preferenceRuleConfirmationChoices(1) };
  assert.equal(resolvePreferenceRuleChoice(presented, PREFERENCE_RULE_CHOICE_LABELS.coexist)?.choice, "coexist");
  assert.equal(resolvePreferenceRuleChoice(presented, PREFERENCE_RULE_CHOICE_LABELS.replace)?.candidate.instruction, weekly.instruction);
  assert.equal(resolvePreferenceRuleChoice(presented, PREFERENCE_RULE_CHOICE_LABELS.cancel)?.choice, "cancel");
  // 提示した選択肢に無い答え（似たルールがあるのに「保存する」等）は確定にしない
  assert.equal(resolvePreferenceRuleChoice(presented, PREFERENCE_RULE_CHOICE_LABELS.create), null);
  const presentedFresh = { candidate: weekly, choices: preferenceRuleConfirmationChoices(0) };
  assert.equal(resolvePreferenceRuleChoice(presentedFresh, PREFERENCE_RULE_CHOICE_LABELS.replace), null);
  assert.equal(resolvePreferenceRuleChoice(presentedFresh, PREFERENCE_RULE_CHOICE_LABELS.create)?.choice, "create");
  // 自由文は提示状態があっても確定として読まない
  assert.equal(resolvePreferenceRuleChoice(presented, "置き換えて"), null);
  assert.equal(resolvePreferenceRuleChoice(presented, "置き換えてほしくない"), null);
  // 説明要求が候補として検出されても、確認なしには保存されない
  assert.ok(detectPreferenceRuleCandidate("体重のルールを変更する方法を教えて"));
  // やめるの案内は保存しないことを明示する
  assert.ok(preferenceRuleCancelledLine().includes("保存されない"));
});

test("頻度型の同日再実行：前回内容を再表示し、新規は明示選択後だけ", () => {
  const state = stateWith("自分の出来事を少し混ぜて、毎日物語を作ってほしい");
  const rule = state.rules[0];
  const done = markPreferenceRuleDone(state, rule.id, "2026-12-19", "2026-12-19T00:00:00.000Z", "今日の物語本文");
  const text = preferenceRuleRepeatText(done.rules[0], "2026-12-19");
  assert.ok(text?.includes("今日はもうやったよ"));
  assert.ok(text?.includes("今日の物語本文"));
  assert.ok(text?.includes("それでも新しくやる？"));
  assert.equal(preferenceRuleRepeatText(done.rules[0], "2026-12-20"), null);
  // 保存形式を往復しても前回内容が残る
  const parsed = parsePreferenceRulesStateDetailed(JSON.stringify(done));
  assert.equal(parsed.state.rules[0].lastDoneReply, "今日の物語本文");
  // 旧データ（前回内容なし）でも済んだ旨と確認は出す
  const legacy = markPreferenceRuleDone(state, rule.id, "2026-12-19", "2026-12-19T00:00:00.000Z");
  assert.equal(preferenceRuleRepeatText(legacy.rules[0], "2026-12-19"), "今日はもうやったよ。それでも新しくやる？");
});

test("名前変更：表示名だけが変わり、内容・頻度・判定の土台は変わらない", () => {
  const state = stateWith("体重を報告したら、次から前回と比較してフィードバックして");
  const rule = state.rules[0];
  const renamed = renamePreferenceRule(state, rule.id, "  からだの記録  ", "2027-01-02T00:00:00.000Z");
  const after = renamed.rules[0];
  assert.equal(preferenceRuleDisplayTitle(after), "からだの記録");
  assert.equal(after.title, rule.title);
  assert.equal(after.instruction, rule.instruction);
  assert.equal(after.kind, rule.kind);
  assert.deepEqual(after.triggerTerms, rule.triggerTerms);
  assert.equal(after.enabled, rule.enabled);
  assert.equal(after.status, rule.status);
  // 発動文は新しい名前、名前を変える前の発動文でも継続判定は切れない
  assert.equal(preferenceRuleActivationText(after), "「からだの記録」のマイルールでお願いします");
  assert.equal(continuingRuleFromTurns([preferenceRuleActivationText(rule)], renamed.rules, [])?.id, rule.id);
  assert.equal(continuingRuleFromTurns([preferenceRuleActivationText(after)], renamed.rules, [])?.id, rule.id);
  // 保存形式を往復しても表示名が残る。旧データ（表示名なし）は自動の名前
  const parsed = parsePreferenceRulesStateStrict(serializePreferenceRulesState(renamed));
  assert.equal(parsed?.rules[0].displayTitle, "からだの記録");
  assert.equal(preferenceRuleDisplayTitle(rule), rule.title);
  // 空にすると自動の名前へ戻る。長すぎる名前は上限で切る
  const cleared = renamePreferenceRule(renamed, rule.id, "  ", "2027-01-02T01:00:00.000Z");
  assert.equal(cleared.rules[0].displayTitle, undefined);
  assert.equal(preferenceRuleDisplayTitle(cleared.rules[0]), rule.title);
  // 改名後・名前を消した後でも、改名前の表示名で始めた会話の継続は切れない
  const renamedAgain = renamePreferenceRule(renamed, rule.id, "健康記録", "2027-01-02T01:30:00.000Z");
  assert.equal(continuingRuleFromTurns([preferenceRuleActivationText(after)], renamedAgain.rules, [])?.id, rule.id);
  assert.equal(continuingRuleFromTurns([preferenceRuleActivationText(after)], cleared.rules, [])?.id, rule.id);
  const parsedAgain = parsePreferenceRulesStateStrict(serializePreferenceRulesState(renamedAgain));
  assert.deepEqual(parsedAgain?.rules[0].previousDisplayTitles, ["からだの記録"]);
  // 他ルールの名前と重なる改名は受け付けない（発動文の衝突防止）
  const other = stateWith("自分の出来事を少し混ぜて、毎日物語を作ってほしい");
  const two = { version: 1 as const, rules: [after, { ...other.rules[0], id: "other-rule" }] };
  assert.equal(renamePreferenceRule(two, "other-rule", "からだの記録", "2027-01-02T01:40:00.000Z").rules[1].displayTitle, undefined);
  assert.equal(renamePreferenceRule(two, "other-rule", rule.title, "2027-01-02T01:40:00.000Z").rules[1].displayTitle, undefined);
  const long = renamePreferenceRule(state, rule.id, "あ".repeat(40), "2027-01-02T02:00:00.000Z");
  assert.equal(long.rules[0].displayTitle?.length, 24);
  // 置き換え済み・削除済みは変えない
  const removed = removePreferenceRule(state, rule.id, "2027-01-02T03:00:00.000Z");
  assert.equal(renamePreferenceRule(removed, rule.id, "新しい名前", "2027-01-02T04:00:00.000Z").rules[0].displayTitle, undefined);
  // 表示名が意思遮断の対象語を含む場合も発火しない側に倒れる
  const will: ProfileWillRecord = {
    id: "w1", kind: "refuse-delivery", status: "active", anchorTerms: [], targetTerms: ["からだ"],
    createdAt: "2027-01-02T00:00:00.000Z", updatedAt: "2027-01-02T00:00:00.000Z",
  };
  assert.equal(ruleBlockedByWill(after, [will]), true);
});
