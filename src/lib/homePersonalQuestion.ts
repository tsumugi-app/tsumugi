/**
 * ホームのパーソナル質問 v1（従来の「過去からの問いかけ」ランダム質問の置き換え）。
 *
 * - 前提（Personal Profile）に未充足の項目を聞く固定カタログ（preference系中心）。AI生成はしない。
 * - 時々だけ出す：最後に表示した日から2日以上空け、日付で決まる間引きで毎回にはしない。
 *   無視して入口ボタンへ進める（回答は任意）。
 * - 回答は「話す」会話として送り、前提形成は既存CaptureのProfile抽出に乗せる。
 *   回答であることは会話側（初回ターンの場面行）とCapture側（前提候補の積極検討）の
 *   両方へ伝え、質問を重ねて長引かせない・雑談として形成0件に倒れないようにする。
 * - 現在の前提に同カテゴリ・同キーワードの事実がある項目、回答済み、意思で遮断された
 *   カテゴリの項目は出さない。
 * このモジュールは純粋関数だけを持つ（表示状態の保存は端末側）。
 */
import { normalizeKey } from "./profile";
import type { ProfileFact } from "./profile";

export interface HomePersonalQuestion {
  id: string;
  question: string;
  /** 前提カテゴリ（profile.ts の PROFILE_CATEGORIES_V1） */
  category: string;
  /** この語を含む前提が既にあれば未充足ではない */
  keywords: string[];
}

export const HOME_PERSONAL_QUESTIONS: readonly HomePersonalQuestion[] = [
  { id: "music", question: "好きな音楽は？よく聴くアーティストや曲があれば教えて。", category: "preference", keywords: ["音楽", "曲", "アーティスト", "歌手", "バンド"] },
  { id: "food", question: "好きな食べ物は？つい選んでしまうものとか。", category: "preference", keywords: ["食べ物", "料理", "味", "食事"] },
  { id: "holiday", question: "休みの日は、どう過ごすことが多い？", category: "preference", keywords: ["休日", "休み", "週末"] },
  { id: "hobby", question: "趣味や、つい時間を忘れてしまうことはある？", category: "preference", keywords: ["趣味", "好きなこと"] },
  { id: "occupation", question: "仕事はどんなことをしているの？ざっくりで大丈夫。", category: "occupation", keywords: ["仕事", "職", "勤務"] },
  { id: "residence", question: "住んでいるのは、どのあたり？ざっくりで大丈夫。", category: "residence", keywords: ["住", "在住", "暮ら"] },
  { id: "goal", question: "今、目指していることや、できるようになりたいことはある？", category: "goal", keywords: ["目標", "目指", "なりたい"] },
  { id: "project", question: "今、取り組んでいることや作っているものはある？", category: "project", keywords: ["取り組", "作って", "プロジェクト", "開発"] },
  { id: "drink", question: "よく飲むものは？コーヒー派、お茶派、それとも？", category: "preference", keywords: ["飲み物", "コーヒー", "お茶", "酒"] },
  { id: "place", question: "好きな場所や、落ち着く場所はある？", category: "preference", keywords: ["場所", "落ち着く"] },
];

/** 端末だけに持つ表示状態（ユーザーデータではない。lastPromptedMemoryIds と同じ扱い）。 */
export interface HomeQuestionState {
  lastShownDate?: string;
  answeredIds: string[];
}

export function emptyHomeQuestionState(): HomeQuestionState {
  return { answeredIds: [] };
}

export function parseHomeQuestionState(raw: unknown): HomeQuestionState {
  if (typeof raw !== "string" || !raw) return emptyHomeQuestionState();
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      ...(typeof parsed.lastShownDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(parsed.lastShownDate)
        ? { lastShownDate: parsed.lastShownDate }
        : {}),
      answeredIds: Array.isArray(parsed.answeredIds)
        ? parsed.answeredIds.filter((id): id is string => typeof id === "string")
        : [],
    };
  } catch {
    return emptyHomeQuestionState();
  }
}

function dateOrdinal(date: string): number {
  const [y, m, d] = date.split("-").map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / 86400000);
}

function isFulfilled(question: HomePersonalQuestion, facts: readonly ProfileFact[]): boolean {
  return facts.some((fact) => {
    if (fact.category !== question.category) return false;
    if (fact.status !== "current" && fact.status !== "planned") return false;
    const haystack = normalizeKey([fact.statement, fact.value ?? "", fact.slot].join(" "));
    return question.keywords.some((k) => haystack.includes(normalizeKey(k)));
  });
}

/**
 * 今日ホームに出す質問を選ぶ（出さない日は null）。
 * - 最後に表示した日から2日未満は出さない（同日の再表示もしない）。
 * - 日付の序数で間引く（3日に1日程度は出さない日になる）。
 * - 未充足・未回答・意思遮断カテゴリでない項目から、日付で決まる順序で1件選ぶ。
 */
/**
 * 表示中の質問を、後から同期された意思記録で再検証する。
 * 遮断カテゴリなら消す（新しい表示として頻度制御には数えない）。
 */
export function revalidateHomePersonalQuestion(
  question: HomePersonalQuestion | null,
  blockedCategories: readonly string[]
): HomePersonalQuestion | null {
  if (!question) return null;
  return blockedCategories.includes(question.category) ? null : question;
}

export function selectHomePersonalQuestion(input: {
  today: string;
  state: HomeQuestionState;
  facts: readonly ProfileFact[];
  blockedCategories?: readonly string[];
}): HomePersonalQuestion | null {
  const { today, state, facts } = input;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(today)) return null;
  const ordinal = dateOrdinal(today);
  if (state.lastShownDate && ordinal - dateOrdinal(state.lastShownDate) < 2) return null;
  if (ordinal % 3 === 0) return null;
  const blocked = new Set(input.blockedCategories ?? []);
  const candidates = HOME_PERSONAL_QUESTIONS.filter(
    (q) => !state.answeredIds.includes(q.id) && !blocked.has(q.category) && !isFulfilled(q, facts)
  );
  if (candidates.length === 0) return null;
  return candidates[ordinal % candidates.length];
}

/** 質問IDからカタログ項目を引く（会話・Capture・chat routeの共通解決）。未知IDはnull。 */
export function resolveHomePersonalQuestion(id: unknown): HomePersonalQuestion | null {
  if (typeof id !== "string") return null;
  return HOME_PERSONAL_QUESTIONS.find((q) => q.id === id) ?? null;
}

/**
 * 回答初回ターンだけに配信する場面行（/api/chat）。
 * 前提を1つ知るための一問一答であり、短く受けて締める。本人が話を広げたら通常会話に戻る
 * （2ターン目以降はこの行自体を配信しない）。
 */
export function buildHomeQuestionSection(question: HomePersonalQuestion | null): string {
  if (!question) return "";
  return `\n\n## ホームの前提質問への回答\n\n- これはホームで聞いた前提質問「${question.question}」への回答。短く受け取り、内容を言い直して確認したら締める。深掘りの質問は重ねない。本人が話を広げたら通常の会話に戻る。`;
}

/**
 * Capture指示への追加（前提質問への回答であることの明示）。
 * 根拠quote・逐語・意思遮断の既存検証はそのまま。推測形成はしない。
 */
export function homeQuestionCaptureNote(question: HomePersonalQuestion): string {
  return `\n- この会話は、ホームの前提質問「${question.question}」への回答から始まっている。回答内容は前提（category=${question.category}）の候補として積極的に検討すること。短い回答でも、本人が明示した安定した前提であれば候補に入れる。ただし根拠は本人の発言だけであり、推測・言い換えによる事実の追加はしない。`;
}

/**
 * 再試行時に場面行を渡す質問ID。保持中（pending）が同じ会話ならそれを、
 * 再読み込みで保持が消えた場合は、保存済み会話の印から復元する。
 * 復元は回答の初回ターン（本人発言が1件だけ）の再試行に限る。
 * 2ターン目以降は通常会話に戻すため、印があっても渡さない。
 */
export function retryHomeQuestionId(
  pending: { conversationId: string; questionId: string } | null,
  conversation: { id: string; homeQuestion?: { id: string; category: string }; turns: readonly { role: string }[] }
): string | undefined {
  if (pending?.conversationId === conversation.id) return pending.questionId;
  if (!conversation.homeQuestion) return undefined;
  if (conversation.turns.filter((t) => t.role === "user").length !== 1) return undefined;
  return resolveHomePersonalQuestion(conversation.homeQuestion.id)?.id;
}
