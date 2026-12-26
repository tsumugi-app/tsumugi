/**
 * 新規語ガードの診断手段としての試作（2026-12-25 形成検証強化）。
 *
 * Memory本文（summary/content）に現れるが、根拠発言（evidence）に現れない
 * 「人物名らしい語」「関係語」「日付表現」を拾い出す診断専用の純粋関数。
 * **保存拒否条件ではない**：Captureの保存経路には接続しておらず、戻り値で
 * Memoryを落としたり書き換えたりしない。用途は、作り替え（属性の付け替え・
 * 参加者の追加・日付の捏造）の発生頻度を測る観測と、将来ガード化するかの
 * 判断材料に限る。
 *
 * 診断としての有効性と限界：
 * - 人物名らしい語（敬称つき）・関係語・絶対/相対日付は、evidenceに無いものが
 *   本文にあれば作り替えの強い兆候になる（入口テスト型の誤りはここに出る）。
 * - 一方、言い換え・抽象化は許可されているため、一般名詞の新規語は正常な
 *   要約でも大量に出る。固有名詞らしい複合語の判定は語彙だけでは安定せず、
 *   ここでは対象にしない（誤検出で診断自体が使えなくなるため）。
 * - evidenceに語があることは、その語の主張が正しいことの証明ではない
 *   （帰属の誤りはperson.tsの節判定、日付の誤りはcaptureEventTime.tsの
 *   語照合が担当する）。本診断は「根拠に無い語の混入」だけを見る。
 */
import { normalizeText } from "./profile";
import { PERSON_RELATION_WORDS } from "./personBasicFacts";
import { PERSON_RELATIONS } from "./types";

export interface UngroundedTerm {
  kind: "person-name" | "relation" | "date";
  term: string;
  /** summary / content のどちらで見つかったか */
  field: "summary" | "content";
}

const PERSON_NAME_LIKE = /[一-龥々ァ-ヶー]{1,10}(?:さん|くん|ちゃん|様|氏)/g;
const ABSOLUTE_DATE_LIKE = /\d{4}\s*年(?:\s*\d{1,2}\s*月(?:\s*\d{1,2}\s*日)?)?|\d{1,2}\s*月\s*\d{1,2}\s*日/g;
const RELATIVE_DATE_LIKE = /一昨日|おととい|明後日|あさって|今日|きょう|本日|昨日|きのう|明日|あした|あす|今月|来月|来週|先週|去年|来年|今年/g;

/**
 * summary/content中の人物名らしい語・関係語・日付表現のうち、evidence発言の
 * どこにも現れないものを返す。evidenceが空の場合は全てが「根拠なし」になる
 * ため、呼び出し元はevidenceが実在する場合だけ診断に使うこと。
 */
export function diagnoseUngroundedTerms(
  memory: { summary?: unknown; content?: unknown },
  evidenceTexts: readonly string[]
): UngroundedTerm[] {
  const evidence = evidenceTexts.map((text) => normalizeText(text)).join("\n");
  const out: UngroundedTerm[] = [];
  const seen = new Set<string>();

  const collect = (field: "summary" | "content", raw: unknown) => {
    if (typeof raw !== "string" || !raw) return;
    const text = normalizeText(raw);
    const add = (kind: UngroundedTerm["kind"], term: string) => {
      const key = `${field}:${kind}:${term}`;
      if (seen.has(key) || evidence.includes(term)) return;
      seen.add(key);
      out.push({ kind, term, field });
    };
    for (const match of text.matchAll(PERSON_NAME_LIKE)) add("person-name", match[0]);
    for (const relation of PERSON_RELATIONS) {
      const pattern = new RegExp(PERSON_RELATION_WORDS[relation].source, "g");
      for (const match of text.matchAll(pattern)) add("relation", match[0]);
    }
    for (const match of text.matchAll(ABSOLUTE_DATE_LIKE)) add("date", match[0].replace(/\s+/g, ""));
    for (const match of text.matchAll(RELATIVE_DATE_LIKE)) add("date", match[0]);
  };

  collect("summary", memory.summary);
  collect("content", memory.content);
  return out;
}
