/**
 * 一般の提案相談の場面判定（「今週何しようかな」「来週何に取り組もうか」）。
 * ルール発動でなくても、過去の会話・メモから候補を提案する到達点の入口。
 * 具体的な対象が決まっている相談（夕飯・映画・旅行先など）は、その対象の
 * 通常想起・検索に委ね、記憶全体の材料で答えを置き換えない。
 */
const normalizeText = (s: string) => (s ?? "").normalize("NFKC").replace(/\s+/g, " ").trim();
const NEGATED = /やめて|しないで|探さない|思い出したくない|振り返らない|見ないで/;
const EXPLICIT_EXTERNAL_LOOKUP = /(?:web|ウェブ|ネット|インターネット|オンライン)で[^。？?！!]*(?:調べ|検索|確認|見て)/i;
const CURRENT_INFO = /最新|価格|値段|在庫|営業|天気|発売|予約|いくら|相場|新型|新作|新製品|新モデル|リニューアル|発表され|公開され|リリースされ|開催され|もう出た|現行|販売中|開催日時|調べて|検索して|ぐぐって|ググって|確認してみて|見てみて|流行|トレンド|話題の|ニュース|速報/;
const PROPOSAL_PERIOD = /今週|来週|今月|来月|週末|今度の休み|次の休み|連休|今日|明日|今年/;
const PROPOSAL_OPEN = /何(?:を)?しよう|何に取り組|何から(?:始め|手をつけ)|何をやろう|何を目指そう|どう過ごそう|何か(?:提案|いい案|おすすめ)|提案して|おすすめ(?:を)?(?:提案|教えて|ある)|面白いこと(?:ない|ある)|目標[、は]?どうしよう/;
const PROPOSAL_CONCRETE_SUBJECT = /夕飯|夕食|昼ごはん|昼食|朝ごはん|朝食|ごはん|食事|映画|本|漫画|ゲーム|旅行|買い物|プレゼント|服|車|店|レストラン|カフェ|パン屋|天気|ニュース|価格|在庫/;

export function isGeneralProposalRequest(text: string): boolean {
  const t = normalizeText(text);
  if (!t || NEGATED.test(t) || EXPLICIT_EXTERNAL_LOOKUP.test(t)) return false;
  if (/提案(?:は)?(?:しないで|いらない|不要)|おすすめ(?:は)?(?:いらない|不要)/.test(t)) return false;
  if (!PROPOSAL_OPEN.test(t)) return false;
  const fromPast = /(?:今まで|これまで|過去|記憶|記録|会話|メモ|書き留め)から/.test(t);
  if (PROPOSAL_CONCRETE_SUBJECT.test(t) && !fromPast) return false;
  if (CURRENT_INFO.test(t) && !fromPast) return false;
  return PROPOSAL_PERIOD.test(t) || /何か(?:提案|いい案)|提案して|おすすめ(?:を)?提案/.test(t) || /^何(?:を)?しよう(?:かな|か)?[？?。！!]*$/.test(t);
}
