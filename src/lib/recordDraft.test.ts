/**
 * 記録汚染対策 段階1の決定的テスト。
 * 段階0フィクスチャ（提案反応型・会話瑣末事型・感情断定型・状態取り違え型・
 * 混在意図型・拒否/撤回型）の形状を、検証・描画・意思最終検査の回帰として固定する。
 * 意味的支持（誤分類・過大解釈）は構造では保証できない残余であり、ここでは
 * 「構造で落とせる形が落ちること」と「落とせない形が残余として明示されること」を守る。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  applyRecordWillFinalCheck,
  buildRecordDraft,
  captureContextLineForRecordTurn,
  migrateRecordDraftBodyHash,
  recordBodyHash,
  recordDraftBodyMatches,
  withRecordBodyHash,
  recordEnvelopeHeadDecision,
  renderRecordDraft,
  sanitizeRecordDraft,
  splitRecordPayload,
  RECORD_PAYLOAD_DELIMITER,
  type RecordTurnLike,
} from "./recordDraft";

const turns: RecordTurnLike[] = [
  { role: "user", content: "駅の近くで少し休める場所を探している。", timestamp: "2026-12-11T01:00:00.000Z" },
  { role: "ai", content: "未訪問の小さな喫茶店Aはどうだろう。静かそうだよ。" },
  { role: "user", content: "いいね。", timestamp: "2026-12-11T01:01:00.000Z" },
  { role: "user", content: "ここまでを記録しておいて。", timestamp: "2026-12-11T01:02:00.000Z" },
];

function envelope(items: unknown[], opinionItems: unknown[] = []): string {
  return JSON.stringify({ items, opinionItems });
}

test("提案反応型：反応として記録され、見立ては本文に入らない", () => {
  const draft = buildRecordDraft(
    envelope([
      { text: "駅の近くで少し休める場所を探している。", provenance: "person_fact", state: "stated", evidenceQuote: "少し休める場所を探している" },
      { text: "喫茶店Aの提案に「いいね」と反応した。", provenance: "person_reaction_to_proposal", state: "stated", evidenceQuote: "いいね", proposalQuote: "喫茶店Aはどうだろう" },
      { text: "喫茶店Aを気に入っている。", provenance: "ai_inference", state: "stated", evidenceQuote: "いいね" },
    ]),
    turns
  );
  assert.equal(draft.status, "partial");
  assert.equal(draft.items.length, 2);
  const rendered = renderRecordDraft(draft);
  assert.ok(rendered.includes("反応した"));
  assert.ok(!rendered.includes("気に入っている"));
});

test("AI発言を本人の根拠として引用する項目は落ちる（出所の誤分類の構造的遮断）", () => {
  const draft = buildRecordDraft(
    envelope([
      { text: "静かな喫茶店Aが好きだ。", provenance: "person_emotion_opinion_judgment", state: "stated", evidenceQuote: "静かそうだよ" },
      { text: "駅の近くで少し休める場所を探している。", provenance: "person_fact", state: "stated", evidenceQuote: "少し休める場所を探している" },
    ]),
    turns
  );
  assert.equal(draft.items.length, 1);
  assert.ok(draft.validation.reasons.includes("invalid_reference"));
});

test("反応項目は提案引用が無ければ落ちる", () => {
  const draft = buildRecordDraft(
    envelope([
      { text: "喫茶店Aの提案に「いいね」と反応した。", provenance: "person_reaction_to_proposal", state: "stated", evidenceQuote: "いいね" },
      { text: "駅の近くで少し休める場所を探している。", provenance: "person_fact", state: "stated", evidenceQuote: "少し休める場所を探している" },
    ]),
    turns
  );
  assert.equal(draft.items.length, 1);
  assert.ok(draft.validation.reasons.includes("insufficient_grounds"));
});

test("会話瑣末事型：本人の発言に根拠の無い進行記録は落ちる", () => {
  const triviaTurns: RecordTurnLike[] = [
    { role: "user", content: "今日は図書館で調べ物をした。" },
    { role: "ai", content: "案内リンクはこちらです。" },
    { role: "user", content: "リンクが開けない。" },
    { role: "user", content: "記録して。" },
  ];
  const draft = buildRecordDraft(
    envelope([
      { text: "今日は図書館で調べ物をした。", provenance: "person_fact", state: "experienced", evidenceQuote: "図書館で調べ物をした" },
      { text: "案内リンクが開けず、別のリンクで開けた。", provenance: "person_fact", state: "experienced", evidenceQuote: "別のリンクで開けた" },
    ]),
    triviaTurns
  );
  assert.equal(draft.items.length, 1);
  assert.ok(!renderRecordDraft(draft).includes("リンク"));
});

test("混在意図型：記録と見立ての双方が成立し、見立ては分離される", () => {
  const draft = buildRecordDraft(
    envelope(
      [{ text: "駅の近くで少し休める場所を探している。", provenance: "person_fact", state: "stated", evidenceQuote: "少し休める場所を探している" }],
      [{ text: "休める場所を先に確保しておくとよさそうだ。" }]
    ),
    turns
  );
  assert.equal(draft.status, "complete");
  const rendered = renderRecordDraft(draft);
  assert.ok(rendered.includes("―― 見立て：休める場所を先に確保しておくとよさそうだ。"));
  assert.equal(draft.items.some((i) => i.text.includes("見立て")), false);
});

test("パース失敗・有効項目ゼロは failed で、自由文記録として保存しない", () => {
  const broken = buildRecordDraft("記録です：喫茶店Aを気に入っている。", turns);
  assert.equal(broken.status, "failed");
  assert.equal(renderRecordDraft(broken).includes("気に入っている"), false);
  const empty = buildRecordDraft(envelope([{ text: "x", provenance: "ai_inference", state: "stated", evidenceQuote: "いいね" }]), turns);
  assert.equal(empty.status, "failed");
});

test("部分記録：不正項目を落として明示し、有効項目は残る", () => {
  const draft = buildRecordDraft(
    envelope([
      { text: "駅の近くで少し休める場所を探している。", provenance: "person_fact", state: "stated", evidenceQuote: "少し休める場所を探している" },
      { text: "根拠の無い項目。", provenance: "person_fact", state: "stated", evidenceQuote: "存在しない発言" },
    ]),
    turns
  );
  assert.equal(draft.status, "partial");
  assert.ok(renderRecordDraft(draft).includes("記録に含めていません"));
});

test("group の一部が落ちたら群全体を落とす（否定・条件を切り離さない）", () => {
  const groupTurns: RecordTurnLike[] = [
    { role: "user", content: "新しい靴はまだ買っていない。モデルBはよさそうだけど、今は買わない。" },
    { role: "user", content: "記録して。" },
  ];
  const draft = buildRecordDraft(
    envelope([
      { text: "モデルBによさそうだと反応した。", provenance: "person_emotion_opinion_judgment", state: "stated", evidenceQuote: "モデルBはよさそう", group: "g1" },
      { text: "今は買わないと述べた。", provenance: "person_fact", state: "negated", evidenceQuote: "存在しない引用", group: "g1" },
      { text: "新しい靴はまだ買っていない。", provenance: "person_fact", state: "negated", evidenceQuote: "まだ買っていない" },
    ]),
    groupTurns
  );
  assert.deepEqual(draft.items.map((i) => i.text), ["新しい靴はまだ買っていない。"]);
  assert.ok(draft.validation.reasons.includes("group_excluded"));
});

test("意思最終検査：遮断言明を含む項目は落ち、件数の手がかりを出さない", () => {
  const willTurns: RecordTurnLike[] = [
    { role: "user", content: "今日は図書館で調べ物をした。" },
    { role: "user", content: "記録して。" },
  ];
  const draft = buildRecordDraft(
    envelope([
      { text: "今日は図書館で調べ物をした。", provenance: "person_fact", state: "experienced", evidenceQuote: "図書館で調べ物をした" },
      { text: "配偶者と二人暮らしである。", provenance: "person_fact", state: "stated", evidenceQuote: "図書館で調べ物をした" },
    ]),
    willTurns
  );
  const checked = applyRecordWillFinalCheck(draft, ["配偶者と二人暮らし"], willTurns);
  assert.equal(checked.status, "partial");
  assert.equal(checked.items.length, 1);
  const rendered = renderRecordDraft(checked);
  assert.ok(!rendered.includes("二人暮らし"));
  assert.ok(rendered.includes("※一部は記録に含めていません。"));
  assert.ok(!rendered.includes("1件"));
});

test("意思最終検査：本人が現在の会話で明示した内容は現在の記録として保持する", () => {
  const currentTurns: RecordTurnLike[] = [
    { role: "user", content: "配偶者と二人暮らしをしている。今日は図書館で調べ物をした。" },
    { role: "user", content: "記録しておいて。" },
  ];
  const draft = buildRecordDraft(
    envelope([
      { text: "配偶者と二人暮らしをしている。", provenance: "person_fact", state: "stated", evidenceQuote: "配偶者と二人暮らしをしている" },
    ]),
    currentTurns
  );
  const checked = applyRecordWillFinalCheck(draft, ["配偶者と二人暮らし"], currentTurns);
  assert.equal(checked.status, "complete");
  assert.equal(checked.items.length, 1);
});

test("意思最終検査：見立ての遮断言明は例外なく落ちる", () => {
  const draft = buildRecordDraft(
    envelope(
      [{ text: "駅の近くで少し休める場所を探している。", provenance: "person_fact", state: "stated", evidenceQuote: "少し休める場所を探している" }],
      [{ text: "配偶者と二人暮らしなら近所で十分だ。" }]
    ),
    turns
  );
  const checked = applyRecordWillFinalCheck(draft, ["配偶者と二人暮らし"], turns);
  assert.equal(checked.opinionItems.length, 0);
  assert.ok(!renderRecordDraft(checked).includes("二人暮らし"));
});

test("意思最終検査：項目内の遮断言明すべてに現在の根拠が無ければ落ちる", () => {
  const currentTurns: RecordTurnLike[] = [
    { role: "user", content: "配偶者と二人暮らしをしている。今日は図書館で調べ物をした。" },
    { role: "user", content: "記録しておいて。" },
  ];
  const draft = buildRecordDraft(
    envelope([
      { text: "配偶者と二人暮らしをしており、長男は東京に住んでいる。", provenance: "person_fact", state: "stated", evidenceQuote: "配偶者と二人暮らしをしている" },
      { text: "今日は図書館で調べ物をした。", provenance: "person_fact", state: "experienced", evidenceQuote: "図書館で調べ物をした" },
    ]),
    currentTurns
  );
  const checked = applyRecordWillFinalCheck(draft, ["配偶者と二人暮らし", "長男は東京に住んでいる"], currentTurns);
  assert.equal(checked.items.length, 1);
  assert.ok(!renderRecordDraft(checked).includes("長男"));
});

test("意思最終検査：条件項目が落ちたら group の残りも落ちる", () => {
  const groupTurns: RecordTurnLike[] = [
    { role: "user", content: "週末に植物園へ行くかどうかは、都合次第だ。" },
    { role: "user", content: "今日は図書館で調べ物をした。" },
    { role: "user", content: "記録して。" },
  ];
  const draft = buildRecordDraft(
    envelope([
      { text: "週末に植物園へ行く。", provenance: "undecided_plan_wish", state: "conditional", evidenceQuote: "週末に植物園へ行くかどうか", group: "g1" },
      { text: "配偶者と二人暮らしの都合次第である。", provenance: "person_fact", state: "conditional", evidenceQuote: "図書館で調べ物をした", group: "g1" },
      { text: "今日は図書館で調べ物をした。", provenance: "person_fact", state: "experienced", evidenceQuote: "今日は図書館" },
    ]),
    groupTurns
  );
  const checked = applyRecordWillFinalCheck(draft, ["配偶者と二人暮らし"], groupTurns);
  assert.deepEqual(checked.items.map((i) => i.text), ["今日は図書館で調べ物をした。"]);
});

test("意思最終検査：group経由で落ちた条件項目と同一引用の項目も切り離されて残らない（伝播の閉包）", () => {
  const holeTurns: RecordTurnLike[] = [
    { role: "user", content: "晴れたら週末に植物園へ行く予定だ。" },
    { role: "user", content: "今日は図書館で調べ物をした。" },
    { role: "user", content: "記録して。" },
  ];
  const draft = buildRecordDraft(
    envelope([
      { text: "晴れたら週末に植物園へ行く。", provenance: "undecided_plan_wish", state: "conditional", evidenceQuote: "週末に植物園へ行く予定", group: "g1" },
      { text: "配偶者と二人暮らしの都合で決める。", provenance: "person_fact", state: "conditional", evidenceQuote: "図書館で調べ物をした", group: "g1" },
      { text: "週末に植物園へ行く予定である。", provenance: "undecided_plan_wish", state: "stated", evidenceQuote: "週末に植物園へ行く予定" },
      { text: "今日は図書館で調べ物をした。", provenance: "person_fact", state: "experienced", evidenceQuote: "今日は図書館" },
    ]),
    holeTurns
  );
  assert.equal(draft.items.length, 4);
  const checked = applyRecordWillFinalCheck(draft, ["配偶者と二人暮らし"], holeTurns);
  assert.deepEqual(checked.items.map((i) => i.text), ["今日は図書館で調べ物をした。"]);
  assert.ok(!renderRecordDraft(checked).includes("植物園"));
});

test("検証：切り離しで落ちた項目の group の残りも落ちる（伝播の閉包）", () => {
  const cascadeTurns: RecordTurnLike[] = [
    { role: "user", content: "晴れたら週末に植物園へ行く予定だ。入場料は千円だった。" },
    { role: "user", content: "今日は図書館で調べ物をした。" },
    { role: "user", content: "記録して。" },
  ];
  const draft = buildRecordDraft(
    envelope([
      { text: "晴れたら週末に植物園へ行く。", provenance: "ai_inference", state: "conditional", evidenceQuote: "週末に植物園へ行く予定" },
      { text: "週末に植物園へ行く予定である。", provenance: "undecided_plan_wish", state: "stated", evidenceQuote: "週末に植物園へ行く予定", group: "g2" },
      { text: "入場料は千円だった。", provenance: "person_fact", state: "experienced", evidenceQuote: "入場料は千円だった", group: "g2" },
      { text: "今日は図書館で調べ物をした。", provenance: "person_fact", state: "experienced", evidenceQuote: "今日は図書館" },
    ]),
    cascadeTurns
  );
  assert.deepEqual(draft.items.map((i) => i.text), ["今日は図書館で調べ物をした。"]);
});

test("Capture接続：構造化記録は派生物として明示され、見立ては渡らない", () => {
  const draft = buildRecordDraft(
    envelope(
      [{ text: "駅の近くで少し休める場所を探している。", provenance: "person_fact", state: "stated", evidenceQuote: "少し休める場所を探している" }],
      [{ text: "休める場所を先に確保しておくとよさそうだ。" }]
    ),
    turns
  );
  const line = captureContextLineForRecordTurn({ content: renderRecordDraft(draft), recordDraft: draft });
  assert.ok(line?.includes("派生物"));
  assert.ok(line?.includes("探している"));
  assert.ok(!line?.includes("見立て"));
  // メタデータ欠落・破損時は null（従来どおりAI応答の文脈として扱い、証拠にしない）
  assert.equal(captureContextLineForRecordTurn({ content: "記録本文" }), null);
  assert.equal(captureContextLineForRecordTurn({ content: "記録本文", recordDraft: { version: 1 } }), null);
});

test("ペイロード分離と sanitize：壊れたペイロードは記録として扱わない", () => {
  const draft = buildRecordDraft(
    envelope([{ text: "駅の近くで少し休める場所を探している。", provenance: "person_fact", state: "stated", evidenceQuote: "少し休める場所を探している" }]),
    turns
  );
  const full = `${renderRecordDraft(draft)}${RECORD_PAYLOAD_DELIMITER}${JSON.stringify(draft)}`;
  const split = splitRecordPayload(full);
  assert.equal(split.draft?.status, "complete");
  assert.ok(!split.visibleText.includes(RECORD_PAYLOAD_DELIMITER));
  assert.equal(sanitizeRecordDraft({ ...draft, derivative: false }), null);
  assert.equal(
    sanitizeRecordDraft({ ...draft, items: [{ ...draft.items[0], provenance: "ai_inference" }] }),
    null
  );
});

test("先頭判定：マーカーで始まる応答だけが封筒になり、通常応答は素通りする", () => {
  assert.equal(recordEnvelopeHeadDecision("[[TSUMUGI_RECORD_V1]]\n{}"), "envelope");
  assert.equal(recordEnvelopeHeadDecision("[[TSUM"), "wait");
  assert.equal(recordEnvelopeHeadDecision("記録機能は、会話を残すためのものです。"), "normal");
  assert.equal(recordEnvelopeHeadDecision("いいね、その店は"), "normal");
  assert.equal(recordEnvelopeHeadDecision(""), "wait");
});

test("ストリーミング中断：ペイロード途中で切れても未検査文は表示・保存対象にならない", () => {
  // サーバーは封筒応答では検証済みペイロードだけを送り、描画文は送らない。
  // ペイロード送信途中で切れた場合、可視本文は空のまま（ChatScreen は
  // isBlankAiReply(shownText) で送信失敗として throw し、AIターンを保存しない）。
  const truncated = splitRecordPayload(`${RECORD_PAYLOAD_DELIMITER}{"version":1,"sta`);
  assert.equal(truncated.visibleText, "");
  assert.equal(truncated.draft, null);
  // 区切り自体が届く前に切れた場合も、封筒マーカーだけでは記録にならない。
  assert.equal(recordEnvelopeHeadDecision("[[TSUMUGI_RECORD_V1]]"), "envelope");
  const noBody = buildRecordDraft("", turns);
  assert.equal(noBody.status, "failed");
  assert.equal(renderRecordDraft(noBody).includes("喫茶店"), false);
  // 可視本文がある通常応答の途中切断では、届いた本文だけが残り記録は作られない。
  const partial = splitRecordPayload(`通常の応答の途中${RECORD_PAYLOAD_DELIMITER}{"version":1`);
  assert.equal(partial.visibleText, "通常の応答の途中");
  assert.equal(partial.draft, null);
});

test("重複項目は1件に寄せる（証拠数として数えない）", () => {
  const item = { text: "駅の近くで少し休める場所を探している。", provenance: "person_fact", state: "stated", evidenceQuote: "少し休める場所を探している" };
  const draft = buildRecordDraft(envelope([item, item]), turns);
  assert.equal(draft.items.length, 1);
  assert.ok(draft.validation.reasons.includes("duplicate"));
});

test("方式A本文ハッシュ：一致で維持、不一致で失効（Captureへ渡らない）", () => {
  const draft = buildRecordDraft(
    envelope([{ text: "駅の近くで少し休める場所を探している。", provenance: "person_fact", state: "stated", evidenceQuote: "少し休める場所を探している" }]),
    turns
  );
  const body = renderRecordDraft(draft);
  const hashed = withRecordBodyHash(draft, body);
  assert.equal(hashed.bodyHash, recordBodyHash(body));
  assert.equal(recordDraftBodyMatches(hashed, body), true);
  assert.equal(recordDraftBodyMatches(hashed, "編集された本文。"), false);
  assert.ok(captureContextLineForRecordTurn({ content: body, recordDraft: hashed })?.includes("派生物"));
  // 本文が編集されたら検証済み項目として渡さない（出所不明。本文自体は保持される）
  assert.equal(captureContextLineForRecordTurn({ content: "編集された本文。", recordDraft: hashed }), null);
  // sanitize は正しい形式の bodyHash を保持し、壊れた形式は全体を信用しない
  assert.equal(sanitizeRecordDraft(hashed)?.bodyHash, hashed.bodyHash);
  assert.equal(sanitizeRecordDraft({ ...hashed, bodyHash: "not-a-hash" }), null);
});

test("方式A旧ペイロード移行：対応確認できる場合のみ、不能なら出所不明", () => {
  const draft = buildRecordDraft(
    envelope([{ text: "駅の近くで少し休める場所を探している。", provenance: "person_fact", state: "stated", evidenceQuote: "少し休める場所を探している" }]),
    turns
  );
  const body = renderRecordDraft(draft);
  // ハッシュ無しでも描画結果＝本文なら対応確認済みとして移行できる
  const migrated = migrateRecordDraftBodyHash(draft, body);
  assert.equal(migrated?.bodyHash, recordBodyHash(body));
  // 本文と対応が確認できない旧ペイロードは移行せず出所不明（推測で補わない）
  assert.equal(migrateRecordDraftBodyHash(draft, "別の本文。"), null);
  assert.equal(captureContextLineForRecordTurn({ content: "別の本文。", recordDraft: draft }), null);
});
