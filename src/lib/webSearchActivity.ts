/**
 * Web検索の実使用観測と、プロバイダーが検索結果として返した出典（annotation）の保持。
 * 設計：tsumugi-search-annotation-linkfailure-design.md（オーナー承認 2026-12-11、OpenAI先行）。
 *
 * ここで保持する区別は2組だけであり、どちらも「URLが正しい」ことの保証ではない。
 * - 区別A：検索可能だった（webSearchRequested、判定結果）vs 実際に検索した（execution）。
 *   annotationが無いことは検索未実行の証明にならないため、観測できなかった場合は
 *   "unknown" とし、"not-executed" と混同しない。
 * - 区別B：モデルが本文に生成したURL vs プロバイダーが検索結果として返したURL
 *   （citations、origin: "provider"）。後者でもURLの実在・内容・正確性は保証されない
 *   （検索インデックス上のURLが現在の形で開けるとは限らない）。
 *
 * 検索クエリ本文は保持しない（観測は実行有無・回数・取得成否だけ）。
 * sources全件（参照したが引用しなかったURL）は初期段階では取得しない。
 */

/** プロバイダーが検索結果として返した出典1件。本文スパン（startIndex/endIndex）は
 * プロバイダー側の本文に対する位置であり、tsumugi側の加工でずれうるため、
 * 第一段階ではインライン対応付けには使わず、対応情報として保持だけする。 */
export interface WebSearchCitation {
  url: string;
  title?: string;
  startIndex?: number;
  endIndex?: number;
  origin: "provider";
}

export type WebSearchExecution = "executed" | "not-executed" | "unknown";

/**
 * 検索観測D（2026-12-14承認）：検索が正常に機能していない場合に、どこで止まったかを
 * 後から区別するための状態列挙。保持するのは列挙値・真偽・件数だけであり、会話本文・
 * 個人情報・検索クエリは新たに永続化しない。外部送信経路は無い（端末内の会話データへの
 * additive保持のみ、Markdownには書かず、会話削除と一緒に消える）。
 * - scope: 検索可能状態の理由（detector/link-failure/continuity/rule-activation）か対象外（none）か。
 * - toolAttached: providerリクエストへ検索ツールが実際に付与されたか。
 * - outcome: 実行された検索の成功・失敗（観測できない場合はunknown）。
 * - resultsObtained: 検索結果が取得できたか。出典（annotation）かsources件数が観測
 *   できた場合だけtrue、sourcesが明示的に0件の場合だけfalse、それ以外はunknown
 *   （sources全件は取得していないため、出典が無いことは結果が無かった証明にならない）。
 */
export type WebSearchScope = "detector" | "link-failure" | "continuity" | "rule-activation" | "none" | "unknown";
export type WebSearchOutcome = "succeeded" | "failed" | "unknown";
export type WebSearchResultsObtained = boolean | "unknown";

export interface WebSearchActivity {
  /** 実際に検索が実行されたかの観測結果。"unknown"は観測できなかった（未実行の証明ではない）。 */
  execution: WebSearchExecution;
  /** 観測できた検索実行の回数（web_search_callの件数）。クエリ本文は含まない。 */
  executionCount: number;
  /** プロバイダーが検索結果として返した出典（url_citation annotation）。モデル生成URLは含まない。 */
  citations: WebSearchCitation[];
  /** 検索可能状態の理由。旧データ・未観測はundefined（unknownとして扱う）。 */
  scope?: WebSearchScope;
  /** 検索ツールがproviderリクエストへ付与されたか。未観測はundefined。 */
  toolAttached?: boolean;
  /** 実行された検索の成功・失敗。未観測はundefined（unknownとして扱う）。 */
  outcome?: WebSearchOutcome;
  /** 検索結果の取得有無。観測できた範囲だけを述べる（上記コメント参照）。 */
  resultsObtained?: WebSearchResultsObtained;
  /** providerが返したsourcesの件数（URL自体は保持しない）。観測できた場合のみ。 */
  sourceCount?: number;
}

const MAX_CITATIONS = 20;
const MAX_URL_CHARS = 2048;
const MAX_TITLE_CHARS = 300;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function sanitizeCitation(value: unknown): WebSearchCitation | null {
  if (!isRecord(value)) return null;
  const url = value.url;
  if (typeof url !== "string" || url.length === 0 || url.length > MAX_URL_CHARS) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  const citation: WebSearchCitation = { url, origin: "provider" };
  if (typeof value.title === "string" && value.title.trim()) {
    citation.title = value.title.slice(0, MAX_TITLE_CHARS);
  }
  if (typeof value.startIndex === "number" && Number.isInteger(value.startIndex) && value.startIndex >= 0) {
    citation.startIndex = value.startIndex;
  }
  if (typeof value.endIndex === "number" && Number.isInteger(value.endIndex) && value.endIndex >= 0) {
    citation.endIndex = value.endIndex;
  }
  return citation;
}

/**
 * 保存・配信された値を検証してWebSearchActivityへ戻す。不正・欠落はundefined
 * （＝観測情報が無い＝unknownとして扱う。検索未実行とは扱わない）。
 * 復元（Markdown往復で欄が失われた場合）もこの経路でundefinedになる。
 */
export function sanitizeWebSearchActivity(value: unknown): WebSearchActivity | undefined {
  if (!isRecord(value)) return undefined;
  const execution = value.execution;
  if (execution !== "executed" && execution !== "not-executed" && execution !== "unknown") return undefined;
  const executionCount =
    typeof value.executionCount === "number" && Number.isInteger(value.executionCount) && value.executionCount >= 0
      ? value.executionCount
      : 0;
  const citations: WebSearchCitation[] = [];
  if (Array.isArray(value.citations)) {
    for (const raw of value.citations) {
      const citation = sanitizeCitation(raw);
      if (citation) citations.push(citation);
      if (citations.length >= MAX_CITATIONS) break;
    }
  }
  const activity: WebSearchActivity = { execution, executionCount, citations };
  const scope = value.scope;
  if (scope === "detector" || scope === "link-failure" || scope === "continuity" || scope === "rule-activation" || scope === "none" || scope === "unknown") {
    activity.scope = scope;
  }
  if (typeof value.toolAttached === "boolean") activity.toolAttached = value.toolAttached;
  const outcome = value.outcome;
  if (outcome === "succeeded" || outcome === "failed" || outcome === "unknown") activity.outcome = outcome;
  const resultsObtained = value.resultsObtained;
  if (typeof resultsObtained === "boolean" || resultsObtained === "unknown") {
    activity.resultsObtained = resultsObtained;
  }
  if (typeof value.sourceCount === "number" && Number.isInteger(value.sourceCount) && value.sourceCount >= 0) {
    activity.sourceCount = value.sourceCount;
  }
  return activity;
}

/**
 * Responses APIのstreamingイベント列から検索実使用とannotationを集める純粋な集計器。
 * provider固有イベントの形はここで吸収し、adapter（openai.ts）はイベントを渡すだけにする。
 * action.query（検索クエリ本文）は一切読み取らない・保持しない。
 */
export interface WebSearchActivityTracker {
  observe(event: unknown): void;
  /**
   * completed=true（response.completedまで届いた）の場合だけ、検索実行が
   * 観測されなければ"not-executed"と言える。完了前に終わった場合は、
   * 実行が観測できていれば"executed"、そうでなければ"unknown"。
   */
  summary(completed: boolean): WebSearchActivity;
}

export function createWebSearchActivityTracker(): WebSearchActivityTracker {
  const searchCallIds = new Set<string>();
  let anonymousSearchCalls = 0;
  let sawSearchProgressEvent = false;
  let sawSearchCompleted = false;
  let sawSearchFailed = false;
  let sawResponseFailed = false;
  let observedSourceCount: number | undefined;
  const citations: WebSearchCitation[] = [];
  const citationKeys = new Set<string>();

  const addCitation = (raw: unknown) => {
    if (!isRecord(raw) || raw.type !== "url_citation") return;
    const citation = sanitizeCitation({
      url: raw.url,
      title: raw.title,
      startIndex: raw.start_index,
      endIndex: raw.end_index,
    });
    if (!citation) return;
    const key = `${citation.url}\u0000${citation.startIndex ?? ""}\u0000${citation.endIndex ?? ""}`;
    if (citationKeys.has(key)) return;
    citationKeys.add(key);
    if (citations.length < MAX_CITATIONS) citations.push(citation);
  };

  const observeOutputItem = (item: unknown) => {
    if (!isRecord(item)) return;
    if (item.type === "web_search_call") {
      if (typeof item.id === "string" && item.id) searchCallIds.add(item.id);
      else anonymousSearchCalls += 1;
      if (item.status === "completed") sawSearchCompleted = true;
      if (item.status === "failed") sawSearchFailed = true;
      // sourcesは件数だけ数える（URL・クエリ本文は読み取らない・保持しない）。
      const action = isRecord(item.action) ? item.action : null;
      if (action && Array.isArray(action.sources)) {
        observedSourceCount = Math.max(observedSourceCount ?? 0, action.sources.length);
      }
      return;
    }
    if (item.type === "message" && Array.isArray(item.content)) {
      for (const part of item.content) {
        if (isRecord(part) && Array.isArray(part.annotations)) {
          for (const annotation of part.annotations) addCitation(annotation);
        }
      }
    }
  };

  return {
    observe(event: unknown) {
      if (!isRecord(event) || typeof event.type !== "string") return;
      switch (event.type) {
        case "response.output_item.added":
        case "response.output_item.done":
          observeOutputItem(event.item);
          break;
        case "response.output_text.annotation.added":
          addCitation(event.annotation);
          break;
        case "response.web_search_call.in_progress":
        case "response.web_search_call.searching":
          // 進捗イベントは実行の証拠だけであり、完了の証拠ではない
          // （進捗後に失敗した検索を成功と記録しない）。
          sawSearchProgressEvent = true;
          break;
        case "response.web_search_call.completed":
          // 進捗イベントだけでは回数を数えない（output_item側で数える）。
          // output_itemが来ない形でも「実行された」ことだけは観測できるようにする。
          sawSearchProgressEvent = true;
          sawSearchCompleted = true;
          break;
        case "response.failed":
          sawResponseFailed = true;
          break;
        case "response.completed": {
          // 完了応答のoutputを背後確認として読む（annotationイベントを取りこぼしても拾える）。
          const response = isRecord(event.response) ? event.response : null;
          if (response && Array.isArray(response.output)) {
            for (const item of response.output) observeOutputItem(item);
          }
          break;
        }
        default:
          break;
      }
    },
    summary(completed: boolean): WebSearchActivity {
      const executionCount = searchCallIds.size + anonymousSearchCalls;
      const executed = executionCount > 0 || sawSearchProgressEvent || citations.length > 0;
      const outcome: WebSearchOutcome = !executed
        ? "unknown"
        : sawSearchFailed || (sawResponseFailed && !sawSearchCompleted)
          ? "failed"
          : sawSearchCompleted || citations.length > 0
            ? "succeeded"
            : "unknown";
      const resultsObtained: WebSearchResultsObtained =
        citations.length > 0 || (observedSourceCount !== undefined && observedSourceCount > 0)
          ? true
          : observedSourceCount === 0
            ? false
            : "unknown";
      return {
        execution: executed ? "executed" : completed ? "not-executed" : "unknown",
        executionCount: executed && executionCount === 0 ? 1 : executionCount,
        citations: [...citations],
        outcome,
        resultsObtained,
        ...(observedSourceCount !== undefined ? { sourceCount: observedSourceCount } : {}),
      };
    },
  };
}

/**
 * 配信形：本文完了後に区切り＋JSONを追記する（debug envelopeと同型）。
 * 区切りはNUL文字を含み、モデル出力に実質出現し得ない。
 * debug envelopeと併用する場合は、こちらを先に、debug envelopeを後に付ける。
 */
export const WEB_SEARCH_ACTIVITY_DELIMITER = "\u0000TSUMUGI_WEB_SEARCH_ACTIVITY_V1\u0000";

export function encodeWebSearchActivityEnvelope(activity: WebSearchActivity): string {
  return WEB_SEARCH_ACTIVITY_DELIMITER + JSON.stringify(activity);
}

export interface SplitStreamEnvelopes {
  /** 可視本文（区切り以降を含まない） */
  text: string;
  /** 検索実使用の観測結果。envelopeが無い・壊れている場合はundefined（＝unknown） */
  activity?: WebSearchActivity;
  /** debug envelope部分（区切りを含む生文字列）。無ければ"" */
  debugTail: string;
}

/**
 * ストリーム全文から検索activity envelopeとdebug envelopeを分離する。
 * どちらの区切りも無い通常応答では text は入力と完全に同じになる。
 * 区切りがあるのにJSONが壊れている場合は、その部分を表示・保存に混ぜず捨てる
 * （activityはundefined＝unknownとして扱う）。
 */
export function splitStreamEnvelopes(full: string, debugDelimiter: string): SplitStreamEnvelopes {
  const activityIdx = full.indexOf(WEB_SEARCH_ACTIVITY_DELIMITER);
  const debugIdx = debugDelimiter ? full.indexOf(debugDelimiter) : -1;
  if (activityIdx === -1 && debugIdx === -1) return { text: full, debugTail: "" };
  if (activityIdx === -1) return { text: full.slice(0, debugIdx), debugTail: full.slice(debugIdx) };
  const text = full.slice(0, activityIdx);
  const rest = full.slice(activityIdx + WEB_SEARCH_ACTIVITY_DELIMITER.length);
  const restDebugIdx = debugDelimiter ? rest.indexOf(debugDelimiter) : -1;
  const jsonText = restDebugIdx === -1 ? rest : rest.slice(0, restDebugIdx);
  const debugTail = restDebugIdx === -1 ? "" : rest.slice(restDebugIdx);
  let activity: WebSearchActivity | undefined;
  try {
    activity = sanitizeWebSearchActivity(JSON.parse(jsonText));
  } catch {
    activity = undefined;
  }
  return { text, activity, debugTail };
}

/**
 * ストリーミング表示用：区切り以降を表示に混ぜないための切り捨て位置。
 * ネットワークチャンクの境界が区切りの途中に来ると、区切りの前半だけが
 * 末尾に残る（例："\u0000TSUMUGI_WEB"）。完全な区切りだけを見るとその断片が
 * 表示本文に混ざり、中断時に表示済み本文として保存されると会話・Vault
 * Markdown・以降のAI文脈に恒久的に残る。そのため末尾が区切りの真の接頭辞
 * （1文字以上・区切り未満）に一致する場合は、その部分も表示から保留する。
 * 保留分は次のチャンクで区切り完成か通常本文か確定する。通常完了時は
 * splitStreamEnvelopes が全文から分離するため本文は失われない。中断時は
 * 保留分ごと捨てられる（区切り断片か本文か確定できないため安全側）。
 * 区切りはNUL始まりでモデル出力に実質出現しないため、通常本文の保留は起きない。
 */
export function streamEnvelopeStart(full: string, debugDelimiter: string, extraDelimiters: string[] = []): number {
  const delimiters = [
    WEB_SEARCH_ACTIVITY_DELIMITER,
    ...(debugDelimiter ? [debugDelimiter] : []),
    ...extraDelimiters,
  ];
  let start = -1;
  for (const delimiter of delimiters) {
    const idx = full.indexOf(delimiter);
    if (idx !== -1 && (start === -1 || idx < start)) start = idx;
    // 末尾の部分一致（区切りの真の接頭辞）を保留する。最長の一致を取る。
    const maxPrefix = Math.min(delimiter.length - 1, full.length);
    for (let len = maxPrefix; len >= 1; len--) {
      if (full.endsWith(delimiter.slice(0, len))) {
        const partialIdx = full.length - len;
        if (start === -1 || partialIdx < start) start = partialIdx;
        break;
      }
    }
  }
  return start;
}

/**
 * ターン末尾の出典表示に出すもの。プロバイダー返却の出典だけを返し、
 * 本文中のモデル生成URLには検索由来の表示を付けない。
 * 出典が無いターンは何も表示しない（「検索していない」とも表示しない）。
 */
export function searchCitationsForDisplay(
  activity: WebSearchActivity | undefined
): WebSearchCitation[] | null {
  // 保存済みの値は読み込み時に壊れている可能性を排除できないため、表示前に
  // 必ず検証を通す。不正な値は出典なし（＝unknown）として扱い、表示しない。
  const sanitized = sanitizeWebSearchActivity(activity);
  if (!sanitized || sanitized.citations.length === 0) return null;
  return sanitized.citations;
}

/**
 * 外部編集の再統合（edited merge）でローカル側の観測結果を引き継ぐか決める。
 * 保存済みの値は検証を通し、本文が外部編集で変わっている場合は出典と本文の
 * 対応が崩れているため失効させる（undefined＝unknown。検索未実行とは扱わない）。
 */
export function carryWebSearchActivityOnMerge(
  localActivity: unknown,
  contentUnchanged: boolean
): WebSearchActivity | undefined {
  if (!contentUnchanged) return undefined;
  return sanitizeWebSearchActivity(localActivity);
}

/** 出典表示の見出し。保証（確認済み・正しいリンク等）を主張しない文言に固定する。 */
export const SEARCH_CITATIONS_LABEL = "検索で参照した出典";

/**
 * ターン末尾の出典一覧を出すかどうか。本文中に引用リンク（出典URL）が
 * 既にある場合は、それ自体が出典表示であり、一覧は重複になるため出さない
 * （オーナー判断 2026-12-15）。本文にリンクが無いのに検索出典だけがある
 * 場合（モデルが引用を付けなかった等）は、一覧が唯一の出典表示になるため出す。
 * URLの照合は完全なリンク先同士で行い、既知のトラッキングパラメータ
 * （utm_*）だけを無視する。前方一致では別ページのリンクで一覧が消えてしまう。
 */
export function shouldShowSearchCitationList(
  content: string,
  activity: WebSearchActivity | undefined
): WebSearchCitation[] | null {
  const citations = searchCitationsForDisplay(activity);
  if (!citations) return null;
  const normalize = (raw: string): string | null => {
    try {
      const url = new URL(raw);
      for (const key of [...url.searchParams.keys()]) {
        if (key.startsWith("utm_")) url.searchParams.delete(key);
      }
      url.hash = "";
      return url.toString();
    } catch {
      return null;
    }
  };
  const bodyUrls = new Set<string>();
  for (const match of content.matchAll(/\]\((https?:\/\/[^)\s]+)\)|(https?:\/\/[^\s)\]]+)/g)) {
    const normalized = normalize(match[1] ?? match[2]);
    if (normalized) bodyUrls.add(normalized);
  }
  const bodyHasCitationLink = citations.some((citation) => {
    const normalized = normalize(citation.url);
    return normalized !== null && bodyUrls.has(normalized);
  });
  return bodyHasCitationLink ? null : citations;
}

/**
 * 検索観測Dの状態分類（決定的）。入力は保存済みの観測値だけであり、会話本文や
 * クエリは読まない。表示には使わず、診断・回帰確認のための分類に限定する
 * （通常UIに出すと「検索していない」等の誤読を招くため。出典表示は従来どおり）。
 *
 * 「結果を取得したが応答に利用しなかった」については、決定的に言えるのは
 * 「結果が取得でき、出典が応答へ付与された／付与されなかった」までである。
 * モデルが結果の内容を本文で実際に使ったかどうかは意味判断であり、推測の
 * 範囲にとどまるため、ここでは事実として分類しない（resultUse参照）。
 */
export type WebSearchObservationState =
  | "out-of-scope"
  | "tool-not-attached"
  | "attached-unused"
  | "executed-failed"
  | "executed-results-obtained-sources-attached"
  | "executed-results-obtained-no-sources"
  | "executed-no-results"
  | "executed-results-unknown"
  | "unknown";

export interface WebSearchObservation {
  state: WebSearchObservationState;
  /**
   * 結果利用の判定水準。sources-attached / no-sources は決定的に観測できた
   * 付与の有無であり、本文での意味的な利用有無は inference-only（推測範囲）。
   */
  resultUse: "sources-attached" | "no-sources" | "inference-only" | "not-applicable";
}

export function classifySearchObservation(input: {
  /** このターンの生成で検索が有効化されていたか（保存済み判定結果）。未設定＝不明。 */
  webSearchRequested?: boolean;
  activity?: WebSearchActivity;
}): WebSearchObservation {
  const activity = sanitizeWebSearchActivity(input.activity);
  const scope = activity?.scope;
  if (scope === "none" || (input.webSearchRequested === false && scope === undefined)) {
    return { state: "out-of-scope", resultUse: "not-applicable" };
  }
  if (!activity) {
    // 検索可能だったのに観測が無い（旧データ・中断・往復喪失）。未使用とは扱わない。
    return { state: "unknown", resultUse: "inference-only" };
  }
  if (activity.toolAttached === false) {
    return { state: "tool-not-attached", resultUse: "not-applicable" };
  }
  if (activity.execution === "not-executed") {
    return activity.toolAttached === true
      ? { state: "attached-unused", resultUse: "not-applicable" }
      : { state: "unknown", resultUse: "inference-only" };
  }
  if (activity.execution === "unknown") {
    return { state: "unknown", resultUse: "inference-only" };
  }
  if (activity.outcome === "failed") {
    return { state: "executed-failed", resultUse: "not-applicable" };
  }
  if (activity.citations.length > 0) {
    return { state: "executed-results-obtained-sources-attached", resultUse: "sources-attached" };
  }
  if (activity.resultsObtained === true) {
    return { state: "executed-results-obtained-no-sources", resultUse: "no-sources" };
  }
  if (activity.resultsObtained === false) {
    return { state: "executed-no-results", resultUse: "no-sources" };
  }
  return { state: "executed-results-unknown", resultUse: "inference-only" };
}

/**
 * provider側で観測が得られなかった検索可能ターン（Gemini経路・ツール未付与等）の
 * 観測値をroute側で合成する。実行有無はunknownのままにし、未使用とは扱わない。
 */
export function synthesizeSearchObservation(input: {
  scope: WebSearchScope;
  toolAttached: boolean;
}): WebSearchActivity {
  return {
    execution: "unknown",
    executionCount: 0,
    citations: [],
    scope: input.scope,
    toolAttached: input.toolAttached,
    outcome: "unknown",
    resultsObtained: "unknown",
  };
}
