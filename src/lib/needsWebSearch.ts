/**
 * `/api/chat`が、そのターンで送るユーザーの直近発言だけを見て「現在のWeb情報が必要そうか」を
 * ローカルに判定するための最小限のヒューリスティック。AIは一切呼ばない
 * （`retrieval.ts`の`isReflectiveQuery()`と同じ設計方針：完璧な意図判定はできない前提で、
 * 誤検出は許容する）。
 *
 * Geminiの`google_search`はAPI仕様上アプリ側から強制発火させられない（モデル自身の自律判断）。
 * この関数の役割は「検索を強制すること」ではなく、「そのターン専用の強い検索指示を
 * systemInstructionへ追加すべきかどうか」をroute.ts側が判断するための材料を作ることに限る。
 *
 * 単純な語の存在チェックだけでは、「今日は仕事で疲れた」のような、時間語を含むだけの
 * 日常的な発言まで拾ってしまう。そこで語を2段階に分ける。
 *
 * - STRONG_TRIGGERS：単独で現在の外部情報を尋ねていると判断してよい語
 *   （価格・在庫・営業状況・天気等、それ自体が「今の状態」を指す語）
 * - WEAK_TRIGGERS：時間・将来・外出・場所を表すが、それだけでは日常会話にも出現する語
 *   （今・現在・今日・次・お店・行ける等）。これらは、発言全体が「質問・要求」の形を
 *   取っているとき（INTENT_MARKERSのいずれかを含むとき）に限り、検索が必要と判定する。
 *
 * これに加えて、直前の会話で検索した対象を代名詞で受けて追加質問するケース
 * （「それ何時から？」等）を別枠で拾う。この関数自身は「それ」が何を指すかを解決しない
 * （会話状態・Conversation型は一切参照しない）。あくまで「代名詞＋現在情報を尋ねる語」という
 * 表層パターンから、外部情報の確認が必要になり得る発言かどうかだけを判定する。実際に
 * 「それ」が何を指すか・何を検索するかはAIモデルが会話履歴から判断する。
 *
 * 過去の出来事の相談、Memory/Tsumugi自体についての相談、一般的な知識の質問、創作の依頼などは、
 * これらの語を含まない限り自然にfalseになる（個別の除外リストは持たない）。
 *
 * 例外として一つだけ、会話状態を最小限参照する。「この人のこと教えて」のように、latestUserMessage
 * 自身には対象の固有名詞が無く、指示語（この人・この会社・それ等）で直前の対象を参照しながら
 * 外部事実を求めている発言は、latestUserMessage単体では誰・何についてか解決できない。この場合に
 * 限り、呼び出し側（route.ts）から「今のConversationに、今回のユーザー発言より前のturnsが
 * 存在するか」という1個のbooleanだけを受け取り、それが無ければ（＝新規Conversationでの単発の
 * 発言）検索対象にしない（対象を特定できないまま検索させない。Recent Conversationや Retrieved
 * Memoriesはここでは一切参照しない）。
 */

const STRONG_TRIGGERS = [
  "最新",
  "最新の",
  "天気",
  "営業時間",
  "営業状況",
  "営業",
  "開催日時",
  "発売",
  "販売中",
  "予約",
  "在庫",
  "価格",
  "値段",
  "現在の価格",
  // 商品・作品・イベント等の「新しさ／すでに世に出たこと」を指す語。名称だけから内容を
  // 推測して「知っている」ように話すのを防ぐため、これ単独でも現在の外部情報が必要と判定する。
  "新型",
  "新作",
  "新製品",
  "新モデル",
  "リニューアル",
  "発表された",
  "発表され",
  "発売された",
  "公開された",
  "開催された",
  "リリースされ",
  "もう発表",
  "もう発売",
  "もう公開",
  "もう出た",
  "既に発売",
  "すでに発売",
  // 明示的な検索要求。これ自体が「AIの内部知識ではなく外部で確認してほしい」という合図。
  "調べて",
  "調べてみて",
  "調べ直し",
  "検索して",
  "ぐぐって",
  "ググって",
  "確認して",
  "確認してみて",
  "見てみて",
  "ちゃんと調べ",
  "もう一度調べ",
  // 現在価格・中古相場を尋ねる語（それ自体が「今いくら」を指す）。
  "中古価格",
  "中古相場",
  "いくらくらい",
  "いくらぐらい",
  "おいくら",
];

const WEAK_TRIGGERS = [
  "現在",
  "今日",
  "明日",
  "明後日",
  "今週",
  "今週末",
  "来週",
  "最近",
  "直近",
  "今月",
  "今季",
  "次",
  "後で",
  "店舗",
  "お店",
  "行ける",
  "買える",
  "旅行",
  "デート",
  "外出",
  "イベント",
  // 現在性を示すが日常会話にも出る語。質問・要求の形（INTENT_MARKERS）を伴うときだけ検索を要すると判定する。
  "新しい",
  "今度",
  "今年",
  "去年",
  "昨年",
  "中古",
  "相場",
  "安くなって",
  "値下がり",
  "値下げ",
  "現行モデル",
  "現行機",
  "ラインナップ",
];

/**
 * 特定の実在人物・会社・製品について「それが何者か／どこか／いくらか／存在するか」という
 * 具体的な外部事実を尋ねる語。INTENT_MARKERSを伴うときに検索を要すると判定する。
 * 「中野優作が気になる」「サイサリスかっこいい」のように固有名詞が出るだけでは当たらず、
 * 「中野優作ってなんの人？」「今どこの会社？」「このスマホいくら？」のような具体的な
 * 外部事実の要求のときだけ拾う。
 */
const EXTERNAL_FACT_QUERY_MARKERS = [
  "なんの人",
  "何の人",
  "なにしてる人",
  "何してる人",
  "何者",
  "どこの会社",
  "どこ所属",
  "現在の役職",
  "今の役職",
  "何て会社",
  "発売されてる",
  "発売してる",
  "もう出てる",
  "まだ出てる",
  "存在する",
];

/**
 * 「この人」「この会社」等、直前の対象を指示語で受けている語。これ単独では検索対象にせず、
 * EXTERNAL_FACT_REQUEST_VERBSと組み合わさり、かつ会話に前turnsが存在するときだけ使う。
 */
const REFERENCE_TARGET_MARKERS = [
  "この人",
  "このひと",
  "この人物",
  "この方",
  "この会社",
  "この企業",
  "この製品",
  "この商品",
  "この機種",
  "このモデル",
  "こいつ",
  "それ",
  "あれ",
];

/**
 * 対象の外部事実（経歴・所属・詳細）を説明してほしいという要求そのものを表す語。
 * EXTERNAL_FACT_QUERY_MARKERSで拾いきれない、より一般的な「教えて」「知ってる？」
 * 「詳しく知りたい」等の言い方をここに持つ。
 */
const EXTERNAL_FACT_REQUEST_VERBS = [
  "教えて",
  "詳しく知りたい",
  "経歴は",
  "知ってる",
  "知ってます",
  "どんな会社",
  "どういう会社",
  "どんな人",
  "どういう人",
  "どんな製品",
  "どういう製品",
  "どんな機種",
  "どういう機種",
];

/**
 * 対象が同じ発言内に直接書かれていて（指示語の解決も、会話の前turnsも必要としない）、かつ
 * 明確に説明・外部事実を求めている言い方。「について」「って」で対象を受けたあと、教えて・
 * 詳しく・どんな等の明確な説明要求が続く場合だけ拾う。「◯◯について」「◯◯が気になる」の
 * ように話題を提示しただけで止まる発言はここに当たらない（REFERENCE_TARGET_MARKERS＋
 * EXTERNAL_FACT_REQUEST_VERBSの組み合わせと違い、指示語も前turnsも不要＝latestUserMessage
 * 単体で解決できるため、下のcheckは単独で成立する）。
 */
const EXPLICIT_EXPLANATION_REQUEST_MARKERS = [
  "について教えて",
  "についてもっと教えて",
  "について詳しく",
  "ってどんな人",
  "ってどういう人",
  "って何してる人",
  "ってなにしてる人",
  "ってどんな会社",
  "ってどういう会社",
  "ってどんな製品",
  "ってどういう製品",
  "ってどんな機体",
  "ってどういう機体",
  "設定上どんな",
  "詳しく知りたい",
];

/**
 * 対象の名前を省略し、「どんな人だっけ？」のように会話の流れだけで対象を指しながら、
 * その正体・性質を尋ねる言い方。指示語（この人・それ等）も対象の名前も無いため、
 * REFERENCE_TARGET_MARKERSにもEXPLICIT_EXPLANATION_REQUEST_MARKERSにも当たらない。
 * 「だっけ」を単独のトリガーにはせず、あくまでこの意味的なカテゴリ（対象の正体・性質を
 * 尋ねる語）＋会話に前turnsが存在するとき（＝何かを指している可能性がある）だけ使う。
 * 「昨日何食べたっけ？」「さっき何話したっけ？」等、対象の正体を尋ねていない想起系の
 * 発言はこのリストに含まれる語を持たないため当たらない。
 */
const BARE_IDENTITY_QUESTION_MARKERS = [
  "どんな人",
  "どういう人",
  "何してる人",
  "なにしてる人",
  "何者",
  "どんな会社",
  "どういう会社",
  "何の会社",
  "どんな製品",
  "どういう製品",
  "どんな機体",
  "どういう機体",
  "どんな機種",
  "どういう機種",
];

/**
 * ユーザーが「現在、具体的な型番の製品が存在する／現行である」と主張している表現。
 * 型番の言及そのもの（「15T使ってる」等）だけでは当たらず、存在・現行であることを
 * 主張する言い方（「今17Tあるじゃん」「もう出てるよ」「現行だよね」等）と型番らしい語
 * （数字＋英字、または英字＋数字）が両方そろったときだけ、内部知識だけで真偽を
 * 断定させず検索対象にする。
 */
const CURRENT_LINEUP_ASSERTION_MARKERS = [
  "あるじゃん",
  "あるよね",
  "出てるじゃん",
  "出てるよ",
  "現行だよね",
  "現行でしょ",
  "現行じゃん",
];

/** 型番らしい語（「17T」「15T」「Pro3」等、数字と英字が連続する短い語）。 */
const MODEL_TOKEN_PATTERN = /[0-9０-９]+[A-Za-zＡ-Ｚａ-ｚ]+|[A-Za-zＡ-Ｚａ-ｚ]+[0-9０-９]+/;

/**
 * 「特定の作品・商品・イベント・企画の、具体的な一実施・一巻・一回」を指す語。
 * 一般的な対象への雑談（「ハンターハンターってどう思う？」「ガンダムで一番好きなMSは？」）には
 * 出ず、「39巻の渋谷ジャック」「昨日のイベント」「このキャンペーン」のような具体性のある
 * 質問にだけ出る。これ＋INTENT_MARKERS（質問・評価要求の形）のときに、その企画・巻の
 * 実際の内容を尋ねている可能性が高いと判断し、名称から中身を推測させず検索を優先する。
 * 「この前の彼女の話」のような Recent Conversation / Topic 的な言及は、これらの語を含まないため
 * 誤検出しない（「こないだ」「この前」等の時間語自体はここでもWEAK_TRIGGERSでも扱わない）。
 */
const SPECIFIC_INSTANCE_MARKERS = [
  "コラボ",
  "キャンペーン",
  "フェア",
  "ジャック", // 「渋谷ジャック」「駅ジャック」等の広告・空間ジャック企画
  "新刊",
  "最新刊",
  "新曲",
  "新譜",
  "新番組",
  "特番",
  "催し",
  "原画展",
];

/** 数字＋巻/話/号/期/章（「39巻」「最終話」ではなく数字前提。「この前の話」等は数字が無いので当たらない）。 */
const NUMBERED_INSTALLMENT_PATTERN = /[0-9０-９]+\s*[巻話号期章]/;

/**
 * ユーザーがAIの述べた事実を訂正しているらしい短い発言（「それ違うよ」「全然違う」
 * 「AじゃなくてBだよ」等）。会話履歴は参照しないが、こうした短い訂正は多くの場合
 * 「AIの古い知識・推測が現実と食い違っている」合図なので、Webで確認可能な話題であれば
 * 推測で会話を続けず確認してから戻れるよう、検索を要すると判定する。
 * 「私の気持ちとは全然違う」等の長文中の語まで拾わないよう、短い発言のときだけ適用する。
 * （「もう発表されたよ」等は上のSTRONG_TRIGGERS側で拾う。）
 */
const CORRECTION_MARKERS = [
  "違うよ",
  "違います",
  "じゃなくて",
  "じゃなく",
  "そうじゃなく",
  "そうじゃない",
  "間違って",
  "間違い",
  "全然違",
  // AIの「存在する／した」という前提への訂正（「16Tなんて出てないけど」「そんなの無い」）
  "なんて出て",
  "なんてない",
  "そんなの無い",
  "そんなのない",
  "存在しない",
  "その人じゃない",
];
const CORRECTION_MAX_LEN = 18;

/**
 * 短い訂正のうち「違う／ちがう」単独形（「違う。ブランドの」「いや、違う」等）。
 * 「気持ちが違う」のような述語用法まで拾わないよう、文頭・句読点の直後にある
 * 訂正の切り出しだけを対象にする（CORRECTION_MAX_LEN以内の短い発言に限る）。
 */
const BARE_CORRECTION_PATTERN = /(^|[、。！？\s])(違う|ちがう)([、。！？\s]|$)/;

/**
 * 検索可能状態を用意すべき場面の形（S-1：判定器の網羅拡大、2026-12-11）。
 * 目的は「検索するかどうかを細かく決める」ことではなく、モデルが必要なときに
 * 検索できる状態を適切に用意すること。実際に検索するかはモデル判断のまま
 * （tool_choiceは指定しない。Geminiは仕様上強制不可）。
 *
 * - 最近の発売・登場（「最近新しく出てきたSUVについて考えたい」）：「考えたい」は
 *   INTENT_MARKERSに入れていない（一般語への部分一致を避けるため）ので、
 *   「最近／新しく＋出てきた／登場／発売」という現在情報の形そのもので拾う。
 * - 金額・予算を伴う候補検討（「500万円未満でおすすめある？」「諸経費込みで
 *   500万円」「250万で年式5年以内」）：金額表現単独（日記の支出等）では拾わず、
 *   候補・条件の語を伴うときだけ拾う。
 * - おすすめ・比較の要求（「おすすめのカフェある？」「AとBどっちがいい？」）。
 * - URL・出典・公式サイト・地図の要求（「URLとかない？」「地図出せる？」）。
 *   内部知識のURLを保証なく出させるより、検索可能な状態で出させる。
 * - スペック・仕様・燃費の確認。
 */
const RECENT_RELEASE_PATTERNS = [
  /(最近|新しく|新たに).{0,16}(出てきた|出た|登場|発売|リリース|発表)/,
  /(出てきた|登場した|発売された|リリースされた)(ばかり|ところ)/,
];

const AMOUNT_PATTERN = /[0-9０-９]+(?:\.[0-9]+)?\s*(?:万円|万|円)/;
const BUDGET_SCENE_MARKERS = ["おすすめ", "候補", "比較", "比べ", "未満", "以内", "以下", "込み", "予算", "探し", "探して"];

const RECOMMENDATION_MARKERS = ["おすすめ", "お勧め", "オススメ"];
const COMPARISON_MARKERS = ["比較", "比べ", "どっちがいい", "どちらがいい", "どっちが良い", "どちらが良い"];

const SOURCE_REQUEST_TARGETS = ["URL", "url", "リンク", "出典", "公式サイト", "公式ページ", "地図"];
const SOURCE_REQUEST_VERBS = ["出して", "教えて", "ない？", "ない?", "ないかな", "欲しい", "ちょうだい", "出せる", "見たい", "貼って", "送って", "ある？", "ある?"];

const SPEC_MARKERS = ["スペック", "仕様", "燃費"];

/**
 * 公的制度の給付額・対象・期限を尋ねる形（補助金・助成金・給付金・受給金額）。
 * 金額や対象条件は年度・制度改定で変わる現在の外部情報だが、制度名だけでは
 * 「補助金が振り込まれた」のような日常報告にも現れるため、制度語単独では
 * 拾わず、金額・対象・期限・申請条件を尋ねる語か質問・要求の形
 * （INTENT_MARKERS）を伴うときだけ検索を要すると判定する。
 * 「補助金っていくら出る」のように「？」の無い問いも、金額を尋ねる語
 * （いくら等）で拾う。
 */
const PUBLIC_SCHEME_TERMS = ["補助金", "助成金", "給付金", "受給金額", "受給額"];
const PUBLIC_SCHEME_QUERY_MARKERS = [
  "いくら",
  "どれくらい",
  "どのくらい",
  "何円",
  "上限",
  "金額は",
  "金額って",
  "もらえる",
  "受け取れる",
  "いつ出る",
  "いつもらえる",
  "対象になる",
  "対象ですか",
  "対象は",
  "対象条件",
  "条件は",
  "資格",
  "受給できる",
  "いつまで",
  "期限",
  "締切",
  "締め切り",
  "申請方法",
  "申請期限",
  "申請条件",
  "申請できる",
  "併用できる",
  "まだある",
  "まだやってる",
  "今年度",
  "来年度",
  "現行",
];
/** 「補助金は出る」のように、制度語＋支給の有無を問う短い言い切り形。 */
const PUBLIC_SCHEME_PAYOUT_PATTERN = /(補助金|助成金|給付金)(は|って)(出る|もらえる|受け取れる)/;
/**
 * 「制度」単独は会社の制度等の日常語でもあるため、制度語より強い条件にする。
 * 金額・対象・受給を尋ねる語を伴うときだけ（「今の制度ではいくらもらえるの」
 * 「現行制度の対象条件は」等）現在の公的制度の話として拾う。
 */
const PUBLIC_SCHEME_SYSTEM_QUERY_MARKERS = [
  "いくら",
  "もらえる",
  "受け取れる",
  "対象になる",
  "対象条件",
  "受給",
  "支給",
];

/**
 * 「今」は「現在」を表す語として拾いたいが、「今回」のような別の意味の語には反応させない。
 * 単純な部分一致（`includes("今")`）ではこの区別ができないため、「今」の直後に「回」が
 * 続く場合だけを除外する正規表現で判定する（「今日」「今週」等は別途WEAK_TRIGGERSの
 * 個別の語として持っているため、ここでは「今」単体の扱いだけを担う）。
 */
const NOW_PATTERN = /今(?!回)/;

/**
 * WEAK_TRIGGERSと組み合わさったときだけ「質問・要求」らしさの補強材料として使う。
 * "たい"は"したい"「〜を考えたい」のような一般語にも部分一致してしまうため単独では使わず、
 * 意図が明確な複合語（"知りたい"等）に限定する。
 */
const INTENT_MARKERS = [
  "？",
  "?",
  "知りたい",
  "調べたい",
  "確認したい",
  "見たい",
  "欲しい",
  "教えて",
  "かな",
  "だろう",
  "かしら",
  "ですか",
  "ますか",
];

/** 直前の会話で検索した対象を受ける代名詞。この関数自身は指示対象を解決しない。 */
const REFERENCE_WORDS = ["それ", "あれ", "そこ"];

/**
 * REFERENCE_WORDSと組み合わさったときだけ、現在情報の追加確認だと判定する語。
 * 代名詞単体では「それについてどう思う？」のような検索不要な質問まで拾ってしまうため、
 * 現在の状態・時刻・場所を尋ねる語との組み合わせのときだけtrueにする。
 */
const CURRENT_INFO_FOLLOWUP_WORDS = ["何時", "いつ", "どこ", "予約"];

/**
 * このユーザー発言に対して、そのターン専用のWeb検索指示をsystemInstructionへ
 * 追加すべきかを判定する。会話履歴やConversationの状態は一切参照しない
 * （毎ターン、渡された文字列単体だけで再計算する）。
 */
export function needsWebSearch(text: string, hasPriorConversationContext = false): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;

  const hasStrongTrigger = STRONG_TRIGGERS.some((word) => trimmed.includes(word));
  if (hasStrongTrigger) return true;

  if (trimmed.length <= CORRECTION_MAX_LEN && CORRECTION_MARKERS.some((word) => trimmed.includes(word))) {
    return true;
  }
  if (trimmed.length <= CORRECTION_MAX_LEN && BARE_CORRECTION_PATTERN.test(trimmed)) {
    return true;
  }

  // 検索可能状態を用意すべき場面の形（上のRECENT_RELEASE_PATTERNS等のコメント参照）。
  if (RECENT_RELEASE_PATTERNS.some((pattern) => pattern.test(trimmed))) return true;
  if (
    (AMOUNT_PATTERN.test(trimmed) || trimmed.includes("予算")) &&
    BUDGET_SCENE_MARKERS.some((word) => trimmed.includes(word))
  ) {
    return true;
  }

  const hasIntentMarker = INTENT_MARKERS.some((marker) => trimmed.includes(marker));

  if (RECOMMENDATION_MARKERS.some((word) => trimmed.includes(word)) && hasIntentMarker) return true;
  if (
    COMPARISON_MARKERS.some((word) => trimmed.includes(word)) &&
    (hasIntentMarker || trimmed.includes("たい"))
  ) {
    return true;
  }
  if (
    SOURCE_REQUEST_TARGETS.some((word) => trimmed.includes(word)) &&
    SOURCE_REQUEST_VERBS.some((word) => trimmed.includes(word))
  ) {
    return true;
  }
  if (SPEC_MARKERS.some((word) => trimmed.includes(word)) && hasIntentMarker) return true;

  // 公的制度の給付額・対象・期限の問い（上のPUBLIC_SCHEME_TERMS等のコメント参照）。
  // 制度語だけの日常報告（振り込まれた・申請で疲れた等）はここを通らない。
  if (
    PUBLIC_SCHEME_TERMS.some((word) => trimmed.includes(word)) &&
    (hasIntentMarker ||
      PUBLIC_SCHEME_QUERY_MARKERS.some((word) => trimmed.includes(word)) ||
      PUBLIC_SCHEME_PAYOUT_PATTERN.test(trimmed))
  ) {
    return true;
  }
  if (
    trimmed.includes("制度") &&
    PUBLIC_SCHEME_SYSTEM_QUERY_MARKERS.some((word) => trimmed.includes(word))
  ) {
    return true;
  }

  // 対象が同じ発言内に直接書かれた状態で、明確に説明・外部事実を求めている
  // （「について」「気になる」だけで止まる話題提示とは区別する）。指示語の解決も
  // 会話の前turnsも不要なため、単独で検索対象と判定してよい。
  if (EXPLICIT_EXPLANATION_REQUEST_MARKERS.some((word) => trimmed.includes(word))) {
    return true;
  }

  const hasReferenceWord = REFERENCE_WORDS.some((word) => trimmed.includes(word));
  const hasFollowupWord = CURRENT_INFO_FOLLOWUP_WORDS.some((word) => trimmed.includes(word));
  if (hasReferenceWord && hasFollowupWord) return true;

  // 実在人物・会社・製品について「何者か／どこか／存在するか」という具体的な外部事実を尋ねている。
  const hasExternalFactQuery = EXTERNAL_FACT_QUERY_MARKERS.some((word) => trimmed.includes(word));
  if (hasExternalFactQuery && hasIntentMarker) return true;

  // 「この人／それ等の指示語」＋「教えて／知ってる？等の外部事実の要求」＝latestUserMessage
  // 単体では対象を解決できないが、外部事実を求めている。会話に前turnsが無ければ（新規
  // Conversationでの単発発言）対象を特定できないため検索対象にしない。
  const hasReferenceTarget = REFERENCE_TARGET_MARKERS.some((word) => trimmed.includes(word));
  const hasExternalFactRequest =
    hasExternalFactQuery || EXTERNAL_FACT_REQUEST_VERBS.some((word) => trimmed.includes(word));
  if (hasReferenceTarget && hasExternalFactRequest && hasPriorConversationContext) return true;

  // 対象の名前も指示語も省略し、会話の流れだけで対象を指しながら正体・性質を尋ねている
  // （「どんな人だっけ？」等）。会話に前turnsが無ければ対象を特定できないため検索対象にしない。
  const hasBareIdentityQuestion = BARE_IDENTITY_QUESTION_MARKERS.some((word) => trimmed.includes(word));
  if (hasBareIdentityQuestion && hasPriorConversationContext) return true;

  // 「型番らしい語」＋「現在存在する／現行だと主張する言い方」＝ユーザーが現在のラインナップの
  // 存在を主張している。型番の言及だけ（「15T使ってる」）ではここを通らない。
  const hasCurrentLineupAssertion = CURRENT_LINEUP_ASSERTION_MARKERS.some((word) => trimmed.includes(word));
  if (hasCurrentLineupAssertion && MODEL_TOKEN_PATTERN.test(trimmed)) return true;

  // 「特定の巻・企画・キャンペーン等」＋「質問・評価要求の形」＝その実際の内容を尋ねている
  // 可能性が高い。一般的な対象への雑談（SPECIFIC_INSTANCE_MARKERSを含まない）はここを通らない。
  const hasSpecificInstance =
    NUMBERED_INSTALLMENT_PATTERN.test(trimmed) || SPECIFIC_INSTANCE_MARKERS.some((word) => trimmed.includes(word));
  if (hasSpecificInstance && hasIntentMarker) return true;

  const hasWeakTrigger = NOW_PATTERN.test(trimmed) || WEAK_TRIGGERS.some((word) => trimmed.includes(word));
  if (!hasWeakTrigger) return false;

  return hasIntentMarker;
}

/**
 * リンク失敗報告の検出（S-1/S-2と共有する単一の判定器。リンク失敗場面の設計
 * tsumugi-search-annotation-linkfailure-design.md §3.2）。失敗報告の語彙＋
 * 直前AIターンにURLが含まれていたこと、の組み合わせで判定する。「いけない」
 * （禁止の意味にもなる）等の語彙単独では拾わない。場面手続き（再送防止等）は
 * 別途の設計・判断であり、ここでは検索可能状態の用意だけを担う。
 */
/**
 * 3層判定（2026-12-11、設計 tsumugi-link-failure-scene-design.md §5）。
 * 層A 明示欠陥形（単独発火）／層B 強語彙（単独発火）／層C 曖昧語彙（条件付き）。
 * 日常文の誤検出（「明日は行けない」「その映画、もう見れない」等）は
 * プロンプトの自己解除だけに依存せず判定側で抑える。指示語（その等）は
 * 日常文にも現れるためリンク参照語に含めない。
 * 保持コーパス60件（設計に使っていない新規形状）で58件一致（現行一括照合は32件）。
 * 残余：電話の「つながらない」誤検出、「ページが表示されません」敬体形の取りこぼし。
 */
const LINK_DEFECT_PATTERNS: RegExp[] = [
  /(404|403|500)\s*(エラー|って|が|表示|ページ|画面|Forbidden|Not Found)/,
  /リンク(が)?切れ(てる|てます|ている|てない[？?]|てないかも)/,
  /(全然|まったく)?(違う|別の|意図しない|関係ない)(ページ|サイト|画面)/,
  /(画面|ページ)が真っ白|真っ白な(画面|ページ)|白い画面のまま/,
  /(ページ|画面)が表示されない|ページが見つかりません|(ページ|サイト)が読み込めない|読み込みが終わらない/,
  /アクセスできない/,
];
const LINK_FAILURE_STRONG_MARKERS = [
  "飛べない",
  "飛べなかった",
  "リンクでない",
  "リンクじゃない",
  "リンクになってない",
  "リンクになってなかった",
  "押せない",
  "タップできない",
  "エラーになる",
  "エラーが出る",
];
const LINK_FAILURE_MID_MARKERS = ["開けない", "開けなかった", "開かない", "見れない", "見られない", "つながらない", "繋がらない"];
const LINK_FAILURE_HIGH_AMBIGUOUS_MARKERS = ["いけない", "行けない", "行けなかった"];
const LINK_REFERENCE_MARKERS = ["リンク", "URL", "ページ", "サイト", "ホームページ"];
const LINK_FAILURE_TIME_MARKERS = ["明日", "今日", "昨日", "週末", "来週", "今週", "月曜", "火曜", "水曜", "木曜", "金曜", "土曜", "日曜", "来月", "今月"];
const LINK_FAILURE_PHYSICAL_MARKERS = ["ドア", "蓋", "窓", "鍵", "瓶", "缶", "箱", "引き出し", "蛇口", "ふた"];
const LINK_DEFECT_NEGATION_ASSERTION = /リンク(が)?切れてない(よ|です|ね)/;

const URL_IN_TEXT_PATTERN = /https?:\/\//;

export function detectLinkFailureReport(text: string, priorAiContent: string | null | undefined): boolean {
  if (!priorAiContent || !URL_IN_TEXT_PATTERN.test(priorAiContent)) return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (LINK_DEFECT_NEGATION_ASSERTION.test(trimmed)) return false;
  if (LINK_DEFECT_PATTERNS.some((pattern) => pattern.test(trimmed))) return true;
  if (LINK_FAILURE_STRONG_MARKERS.some((word) => trimmed.includes(word))) return true;
  const hasReference = LINK_REFERENCE_MARKERS.some((word) => trimmed.includes(word));
  const hasTime = LINK_FAILURE_TIME_MARKERS.some((word) => trimmed.includes(word));
  if (LINK_FAILURE_MID_MARKERS.some((word) => trimmed.includes(word))) {
    const hasPhysical = LINK_FAILURE_PHYSICAL_MARKERS.some((word) => trimmed.includes(word));
    if (hasPhysical && !hasReference) return false;
    if (hasReference) return true;
    return trimmed.length <= 12 && !hasTime;
  }
  if (LINK_FAILURE_HIGH_AMBIGUOUS_MARKERS.some((word) => trimmed.includes(word))) {
    if (hasReference) return true;
    if (/^(いや|違う)[、,]/.test(trimmed)) return true;
    return trimmed.length <= 6 && !hasTime;
  }
  return false;
}

/**
 * 検索可能状態の決定（S-2：話題継続、2026-12-11）。
 *
 * 目的は「Tsumugiが検索するかどうかを細かく決める」ことではなく、モデルが
 * 必要なときに検索できる状態を適切に用意すること。検索可能状態の維持と
 * 毎ターン実際に検索を行うことは区別する（実際に検索するかはモデル判断）。
 *
 * - detector：この発言自体が現在情報を求めている（needsWebSearch）。
 * - link-failure：直前AIターンのURLへの失敗報告。再確認の手段を用意する。
 * - rule-activation：ホームのルールボタンで発動したターン（継続ターン含む）。
 *   発動文は定型文で、ルールの指示文（天気・遅延など現在情報が要る内容）は
 *   検索判定の入力に入らないため、発言の表層だけでは検索が付かない
 *   （オーナー報告 2026-12-28）。指示文の中身によらず検索可能状態を用意し、
 *   使うかどうかはモデル判断に任せる（強い検索指示は付けない）。
 * - continuity：直前AIターンが検索可能状態で、この発言が同じ話題の追撃・
 *   条件変更・追加質問の形をしている。検索話題の追撃ターンで手段が消える
 *   問題（カフェ件の再送、SUV件の条件変更）への対処。状態は保存せず、
 *   毎リクエスト turns から決定的に再計算する（直前AIターンの
 *   webSearchRequested が前ターンの検索可能状態を表す。未設定＝不明の
 *   旧Conversationでは継続は働かず、detectorのみになる）。
 * - none：検索可能状態にしない。話題変更・記録依頼・締めの挨拶では解除する。
 *
 * 費用・副作用の境界：検索可能でもモデルが検索しなければ検索費用は発生しない
 * （有効側の検索節が入る分の入力トークン増はある）。Memoryフィルタ
 * （時間依存Memoryの除外）は detector のときだけ従来どおり外し、continuity／
 * link-failure では外さない——検索可能状態を広げてもMemory配送は広げず、
 * 個人的なMemoryが検索クエリへ入る経路を増やさない（route.ts側で適用）。
 */
export interface SearchPriorTurn {
  role: "user" | "ai";
  content: string;
  webSearchRequested?: boolean;
}

export type SearchStateReason = "detector" | "link-failure" | "continuity" | "rule-activation" | "none";

export interface SearchStateDecision {
  searchable: boolean;
  reason: SearchStateReason;
}

/** 記録依頼（route.ts の looksLikeRecordRequest と同じ語彙。記録場面では検索状態を継続しない）。 */
const RECORD_REQUEST_PATTERN = /記録|整理して.*(残し|おき|欲し)/;

/** 話題変更・締めの合図（検索可能状態を解除する）。 */
const TOPIC_RELEASE_MARKERS = ["話は変わ", "話変わ", "別の話", "関係ないけど", "関係ない話"];
const CLOSING_PATTERN = /^(ありがとう|ありがと|助かった|助かりました|了解|りょうかい|オッケー|ok|OK)[。！!〜~]*$/;

/**
 * 同じ話題の追撃らしい形：質問・指示語・条件変更・短い肯定否定・続きの要求。
 * 長い自己完結した報告（日記の出来事等）は、質問も指示語も無ければ追撃としない。
 */
const FOLLOWUP_QUESTION_MARKERS = ["？", "?", "かな", "だろう", "かしら", "ですか", "ますか", "何", "どこ", "いつ", "どう", "どれ", "どっち", "どちら", "いくら", "なぜ", "なんで"];
const FOLLOWUP_REFERENCE_MARKERS = ["それ", "あれ", "そこ", "その", "この", "あの", "同じ", "やつ", "さっき", "今の"];
const FOLLOWUP_CONDITION_MARKERS = [
  "もっと",
  "もう少し",
  "やっぱり",
  "じゃあ",
  "だったら",
  "だと",
  "場合",
  "なら",
  "込みで",
  "以内",
  "未満",
  "以下",
  "ありだが",
  "なしで",
  "続き",
  "詳しく",
];
const SHORT_RESPONSE_PATTERN = /^(うん|そう|あってる|合ってる|違う|ちがう|いや|なるほど|へえ|ほんと|本当)[。！!、,\s]*.{0,8}$/;
const FOLLOWUP_MAX_LEN = 80;

function looksLikeFollowup(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (RECORD_REQUEST_PATTERN.test(trimmed)) return false;
  if (TOPIC_RELEASE_MARKERS.some((word) => trimmed.includes(word))) return false;
  if (CLOSING_PATTERN.test(trimmed)) return false;
  if (SHORT_RESPONSE_PATTERN.test(trimmed)) return true;
  const hasQuestion = FOLLOWUP_QUESTION_MARKERS.some((word) => trimmed.includes(word));
  const hasReference = FOLLOWUP_REFERENCE_MARKERS.some((word) => trimmed.includes(word));
  const hasCondition = FOLLOWUP_CONDITION_MARKERS.some((word) => trimmed.includes(word));
  if (trimmed.length > FOLLOWUP_MAX_LEN && !hasQuestion && !hasReference) return false;
  return hasQuestion || hasReference || hasCondition;
}

/**
 * このターンを検索可能状態にするかを、直近発言と直前までのturnsから決定的に決める。
 * priorTurns は今回のユーザー発言より前のturns（古い順）。AIは呼ばない。
 */
export function decideSearchState(
  latestUserMessage: string,
  priorTurns: readonly SearchPriorTurn[],
  opts?: { preferenceRuleActivated?: boolean }
): SearchStateDecision {
  const hasPriorConversationContext = priorTurns.length > 0;
  if (needsWebSearch(latestUserMessage, hasPriorConversationContext)) {
    return { searchable: true, reason: "detector" };
  }

  const priorAiTurn = [...priorTurns].reverse().find((turn) => turn.role === "ai");
  if (priorAiTurn && detectLinkFailureReport(latestUserMessage, priorAiTurn.content)) {
    return { searchable: true, reason: "link-failure" };
  }

  if (priorAiTurn?.webSearchRequested === true && looksLikeFollowup(latestUserMessage)) {
    return { searchable: true, reason: "continuity" };
  }

  if (opts?.preferenceRuleActivated === true) {
    return { searchable: true, reason: "rule-activation" };
  }

  return { searchable: false, reason: "none" };
}
