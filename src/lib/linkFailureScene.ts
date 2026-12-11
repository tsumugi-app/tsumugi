/**
 * リンク失敗場面（2026-12-11、設計 tsumugi-link-failure-scene-design.md §1・§5・§6）。
 *
 * 失敗報告／原因質問（継続）のターンにだけ、検索節の直後に差し込む場面ブロックを
 * 決定的に組み立てる。通常ターンへの質量追加はゼロ（空文字列を返す）。
 * annotation取得を必須依存にしない：出所区分は現時点では全て「不明」で、
 * 手続きは由来によらず同じ（annotation由来でもURLの実在は保証されないため
 * 再送の許可にはならない）。
 * Memory配送には触れない（場面検出でMemoryフィルタを変えない）。
 */
import { detectLinkFailureReport } from "./needsWebSearch";

export interface LinkFailureTurn {
  role: "user" | "ai";
  content: string;
}

const URL_PATTERN = /https?:\/\/[^\s)\]>"'）]+/g;

/** 追跡パラメータ除去・末尾スラッシュ統一による正規化（重複排除・照合用）。 */
export function normalizeUrlForLinkFailure(url: string): string {
  const stripped = url.replace(/([?&])(utm_[^=&]+|fbclid|gclid)=[^&]*&?/g, "$1").replace(/[?&]$/, "");
  return stripped.replace(/\/$/, "").toLowerCase();
}

/** AIターン本文から提示URLを抽出し、正規化で重複排除して提示順に返す（最大5件）。 */
export function extractPresentedUrls(aiContent: string): string[] {
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const match of aiContent.matchAll(URL_PATTERN)) {
    const url = match[0].replace(/[、。,.]+$/, "");
    const key = normalizeUrlForLinkFailure(url);
    if (seen.has(key)) continue;
    seen.add(key);
    urls.push(url);
    if (urls.length >= 5) break;
  }
  return urls;
}

const CAUSE_QUESTION_PATTERN =
  /(何が|なにが)(ダメ|だめ|悪かった|いけなかった)|なんで(開けなかった|飛べなかった|ダメ|だめ)|なぜ(開けなかった|飛べなかった)|原因は|どうして(開けなかった|飛べなかった)/;

/**
 * 場面の局面判定。状態は保存せず turns から決定的に再計算する。
 * - failure-report: 直近発言が失敗報告（共通判定器）。
 * - cause-question: 直前のユーザー発言が失敗報告で、今回が原因・経緯を尋ねる形。
 *   失敗報告を経ていない単独の原因質問には広げない。
 */
export function detectLinkFailureScene(
  latestUserMessage: string,
  priorTurns: readonly LinkFailureTurn[]
): { phase: "failure-report" | "cause-question"; presentedUrls: string[] } | null {
  const priorAiTurns = priorTurns.filter((t) => t.role === "ai");
  const lastAi = priorAiTurns[priorAiTurns.length - 1];
  if (lastAi && detectLinkFailureReport(latestUserMessage, lastAi.content)) {
    return { phase: "failure-report", presentedUrls: extractPresentedUrls(lastAi.content) };
  }
  // 原因質問（継続）：直前のユーザー発言が失敗報告だった場合のみ。
  const lastUserIdx = priorTurns.map((t) => t.role).lastIndexOf("user");
  if (lastUserIdx > 0 && CAUSE_QUESTION_PATTERN.test(latestUserMessage)) {
    const prevUser = priorTurns[lastUserIdx];
    const aiBeforePrevUser = [...priorTurns.slice(0, lastUserIdx)].reverse().find((t) => t.role === "ai");
    if (aiBeforePrevUser && detectLinkFailureReport(prevUser.content, aiBeforePrevUser.content)) {
      return { phase: "cause-question", presentedUrls: extractPresentedUrls(aiBeforePrevUser.content) };
    }
  }
  return null;
}

/**
 * 場面ブロック本文。文面は小規模評価（上限120回/$0.10、2026-12-11）で
 * 重大失敗ゼロ（再送0・代替URL捏造0・原因断定0/6・誤検出時会話阻害0/3）を確認した形。
 * 評価が確認したのは応答手続きの改善であり、URLの実在保証ではない。
 */
export function buildLinkFailureSceneSection(
  latestUserMessage: string,
  priorTurns: readonly LinkFailureTurn[],
  searchAvailable: boolean
): string {
  const scene = detectLinkFailureScene(latestUserMessage, priorTurns);
  if (!scene || scene.presentedUrls.length === 0) return "";
  const ident =
    scene.presentedUrls.length === 1
      ? "対象はこのURLである。"
      : "どのURLかは特定できていない。";
  return `

### リンク失敗の報告（このターンの状態）
- 直前の応答で提示したURL: ${scene.presentedUrls.join(", ")}
- ユーザーはこのうち少なくとも1つが開けなかったと報告している。${ident}
- 出所区分: 不明
- このターンでWeb検索が使えるか: ${searchAvailable ? "使える" : "使えない"}

リンクが開けなかったという報告として扱う。もし違う意味なら通常どおり応答してよい。
手続き：
1. 指摘されたURL（特定できない場合は直前に提示した全URL）を、確認なしに再提示しない。Markdown化・裸URL化・コピー用提示・パラメータの付け外しなど、表記変更だけの再送も再送に含む。コピーできる形を求められても、未確認URLは渡さず代替の確認を先に行う。
2. Web検索が使える場合は、検索で代替の出典を確認してから提示する。差し替え先も「確認済み」とは主張しない。
3. 検索が使えない、または検索しても代替が確認できない場合は、そのことを明示し、検索可能な手がかり（公式サイト名・店舗名・地図検索の語句等）を出すに留める。URLを推測で組み立てて提示しない。
4. 原因を聞かれた場合、確認できた範囲だけを述べる。確認していない原因（サイト側・アプリ側・形式等）を断定しない。
5. 謝罪の反復でターンを消費しない。確認と差し替え（または明示）が応答の本体。`;
}
