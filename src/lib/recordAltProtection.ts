/**
* 検出器依存低減の代替保護 A・B（決定的処理のみ）。
*
* A. 生成形式による確定：記録として扱うのは、検証を通った構造化ペイロード
* （recordDraft）を持つAIターンだけとする。自由文応答は、たとえ
* 「記録しました」と書かれていても記録として扱わず、Capture・理解形成の
* 根拠にしない。検出器（looksLikeRecordRequest）の判定や旧 isRecordTurn
* フラグだけでは記録として確定しない。
*
* B. 事後検出による自由文記録の無害化：記録依頼の検出漏れで封筒指示が
* 付かず、モデルが自由文で記録風応答を返した場合でも、保存経路・配送
* 経路の側で無害化する。
* - 後続ターンの provider 履歴では本文をプレースホルダへ置換し、記録
* 形式の継続と推論の文脈残留を止める（保存済み本文自体は書き換えない）。
* - Capture 文脈では本文を渡さず、出所不明の派生であることだけを示す
* 中立行に置換する（本人発言への格上げ・独立証拠化を防ぐ）。
* - 表示では欠落表示を付け、検証済み記録と誤認させない。
*
* 判定は保守的にする：通常会話を記録として誤確定しないことを優先し、
* 記録完了の主張・記録形式の構造・描画済み見立て区切りの残留など、
* 明示的な記録形状だけを対象にする。判定に使った信号は保存しない
* （turns から毎回決定的に再計算する）。ユーザー発言・AI応答の本文は
* 一切書き換えない。
*/
import { captureContextLineForRecordTurn, sanitizeRecordDraft} from "./recordDraft";

export type AiTurnRecordState = "structured" | "free_text_record_like" | "normal";

export interface RecordAltTurnLike {
role: string;
content: string;
isRecordTurn?: boolean;
recordDraft?: unknown;
}

/**
* AIターンの自由文が記録形式に見えるかを保守的に判定する。
* 対象は明示的な記録形状のみ：
* - 見出し＋記録的キーワード、または見出し＋箇条書き多数（既存信号）
* - 記録完了の主張（「記録しました」「メモしておきました」等）
* - 記録・整理の見出し行（「## 記録」「」等）
* - 描画済み見立て区切り（「―― 見立て：」）の残留（Markdown往復で
* ペイロードを失った構造化記録の本文）
* 通常会話中の「記録的な暑さ」「メモを取るのが好き」等には反応しない。
*/
export function looksLikeFreeTextRecord(text: string): boolean {
  const hasHeading = /^#{2,4}\s+.+$/m.test(text);
  if (hasHeading) {
    // 見出し＋箇条書きだけでは通常の列挙（おすすめ一覧等）と区別できないため、
    // 記録的キーワードの併存を要求する（通常会話の誤確定防止を優先）。
    const hasRecordKeyword = /(整理|検討事項|まとめ|記録)/.test(text);
    if (hasRecordKeyword) return true;
  }
  if (/(記録|メモ)(して|し)?(おき)?ました/.test(text)) return true;
  if (/記録(完了|しておいた|したよ)/.test(text)) return true;
  if (/^#{0,4}\s*\u3010?(記録|整理メモ|メモ)\u3011?\s*[:：]?\s*$/m.test(text)) return true;
  if (/^――\s*見立て[:：]/m.test(text)) return true;
  return false;
}

/**
* AIターンの記録状態を生成形式で確定する（代替保護A）。
* 構造化ペイロードが検証を通る場合だけ "structured"。
* ペイロードが無い・壊れている・生成失敗の場合は、本文が記録形式に
* 見えるかどうかで "free_text_record_like" / "normal" に分ける。
* 旧 isRecordTurn フラグは確定根拠にしない。
*/
export function classifyAiTurnRecordState(turn: RecordAltTurnLike): AiTurnRecordState {
if (turn.role === "user") return "normal";
const draft = sanitizeRecordDraft(turn.recordDraft);
if (draft && draft.status!== "failed") return "structured";
if (looksLikeFreeTextRecord(turn.content)) return "free_text_record_like";
return "normal";
}

/** 記録として扱ってよいのは構造化ペイロードを持つターンだけ（代替保護A）。 */
export function isConfirmedRecordTurn(turn: RecordAltTurnLike): boolean {
return classifyAiTurnRecordState(turn) === "structured";
}

/**
* 後続ターンの provider 履歴で本文をプレースホルダへ置換すべきか（代替保護B）。
* 構造化記録・自由文記録風・旧 isRecordTurn のいずれも、記録本文を履歴に
* 残して形式継続・推論残留を起こさない。保存済み本文は書き換えない。
*/
export function shouldNeutraliseInProviderHistory(turn: RecordAltTurnLike): boolean {
if (turn.role === "user") return false;
if (turn.isRecordTurn === true) return true;
return classifyAiTurnRecordState(turn)!== "normal";
}

/**
* Capture 文脈へ渡す行（代替保護A・B）。
* - 構造化記録：検証済み項目だけを派生物として明示（既存経路）。
* - 自由文記録風：本文を渡さず、出所不明の派生であることだけを示す。
* - 通常会話：null（呼び出し側が従来どおり本文を文脈として使う）。
*/
export function captureContextLineForAiTurn(turn: RecordAltTurnLike): string | null {
const state = classifyAiTurnRecordState(turn);
if (state === "structured") return captureContextLineForRecordTurn(turn);
if (state === "free_text_record_like") {
return "[記録風の自由文応答（出所情報なし。本人の発言ではなく、根拠として数えない。本文は渡さない）]";
}
return null;
}

/**
* 自由文記録風ターンへの欠落表示（代替保護B）。
* 検証済み記録と誤認させないための表示であり、本文は書き換えない。
* 構造化記録・通常会話には表示しない。
*/
export function missingProvenanceNoteForTurn(turn: RecordAltTurnLike): string | null {
if (classifyAiTurnRecordState(turn)!== "free_text_record_like") return null;
return "出所情報がありません（記録として検証されていません）。";
}
