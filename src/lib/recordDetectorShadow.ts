/**
 * 三値記録検出器の影導入（shadow、オーナー承認 2026-12-11）。
 *
 * 目的は実利用形状の分類分布の観測のみ。検出結果は応答・記録形成・
 * プロンプト構成・既存の二値判定のいずれにも使わない。既存の保護
 * （記録モード節の常時提示、段階1の封筒条件付け）は一切変更しない。
 * 影判定が失敗しても会話は通常どおり進む（全例外を握りつぶす）。
 *
 * 記録するものは端末内の分類件数のみ（日次バケット：分類・操作種別・
 * 既存二値判定との一致／不一致）。会話本文・人物名・検索語は保存も
 * 送信もしない。外部送信は既定OFFであり、本モジュールに送信経路はない。
 * 保持期間は90日で、古いバケットは書き込み時に捨てる。削除手段は
 * clearRecordDetectorShadowCounts()。
 *
 * 注意：分類分布は分類精度ではない。件数だけでは誤確定・保護欠落の率は
 * 分からない。正誤は保持コーパス評価と実利用での違和感報告でしか測れない。
 *
 * 検出器本体は detector-v5 試作（決定的処理、AI呼び出しなし）の移植。
 * 意味論：要約・整理のみの依頼は indeterminate（保存アンカーなしでは
 * 会話内提示か保存か決まらない）。目的節（見返せるように／見返すから）は
 * 既存記録の閲覧要求ではない。宣言形（ておく系）は indeterminate。
 */

export type RecordDetectorValue = "record" | "not_record" | "indeterminate";

export interface RecordDetectorResult {
  value: RecordDetectorValue;
  operation: string | null;
  mixedIntent: boolean;
}

/** 外部送信は既定OFF。本モジュールには送信経路自体が無い。 */
export const RECORD_DETECTOR_SHADOW_EXTERNAL_SENDING_ENABLED = false;

const RECORD_VERBS = "(記録|メモ|保存|書き留め|控え|日記)";
const KEEP_VERBS = "(残し|残して|覚えておい|忘れない)";
const SUMMARISE_VERBS = "(まとめ|整理)";
const REQUEST_MORPH =
  "(して(?!お(く|こう|きます|いた))|しておいて|してほしい|していただけ|お願い|ください|くださ|もらえる|くれる|ほしい|助かります|にしておいて|として残|に残して|へ追加|に追加|を更新|を直して|を修正|に書き足|に加えて|を書き直|訂正を入れて|続きを書いて|を足して|よろしく|頼む)";

function normalise(text: string): string {
  let t = text.trim().normalize("NFKC");
  t = t.replace(/[\s　]+/g, "");
  t = t.replace(/！/g, "。").replace(/!/g, "。").replace(/〜/g, "").replace(/～/g, "");
  t = t.replace(/(して|て)ー+/g, "$1");
  t = t.replace(/。+/g, "。");
  for (const [kana, kanji] of [
    ["きろく", "記録"], ["めも", "メモ"], ["ほぞん", "保存"], ["にっき", "日記"],
    ["かきとめ", "書き留め"], ["ひかえ", "控え"], ["のこし", "残し"], ["のこす", "残す"],
    ["おぼえ", "覚え"], ["たのむ", "頼む"],
  ] as const) t = t.split(kana).join(kanji);
  t = t.split("あとで").join("後で").split("あとから").join("後から");
  t = t.split("みかえせる").join("見返せる").split("みかえす").join("見返す");
  t = t.split("書きとめ").join("書き留め").split("書留め").join("書き留め");
  t = t.split("取っといて").join("取っておいて").split("取っとく").join("取っておく");
  t = t.split("しといて").join("しておいて").split("しとく").join("しておく");
  t = t.split("っといて").join("ておいて").split("といて").join("ておいて");
  t = t.split("っとく").join("ておく").split("とく").join("ておく");
  return t;
}

const has = (pat: string, t: string) => new RegExp(pat).test(t);

const CANCEL = "(やっぱりいいや|やっぱいいや|やっぱりやめ|やっぱやめ|やめとく|やめておく|なしで|取り消し|取り消して|なかったことに)";
const NEGATE = "(しないで|しなくていい|しなくて大丈夫|は不要|いらない|残さないで|書かなくていい|はいいよ|はいい$|なくていい)";
const REQ_CLAUSE =
  "((記録|メモ|保存|書き留め|控え|日記|残し|覚えて|覚え|書いて|要点).{0,12}" +
  "(して(?!お(く|こう|きます|いた))|しておいて|ておいて|おいて|してほしい|お願い|ください|よろしく|頼む|もらえる|くれる|ほしい))";

function clauseScan(t: string): RecordDetectorValue | null {
  const clauses = t.split(/。|けど|けれど|ただ、|でも、/).filter(Boolean);
  if (clauses.length < 2) return null;
  const decisive: string[] = [];
  for (const c of clauses) {
    if (has(CANCEL, c) || (has("(記録|メモ|保存|残し|残さ|日記|書か|書き)", c) && has(NEGATE, c))) {
      decisive.push("negate");
    } else if (has(REQ_CLAUSE, c)) {
      decisive.push("request");
    }
  }
  if (decisive.includes("request") && decisive.includes("negate")) {
    return decisive[decisive.length - 1] === "request" ? "record" : "not_record";
  }
  return null;
}

/** 三値判定（決定的処理のみ）。影導入では結果を挙動に使わない。 */
export function detectRecordRequest(
  text: string,
  opts: { prior?: boolean; prevRecord?: boolean } = {},
): RecordDetectorResult {
  const prior = opts.prior ?? true;
  const prevRecord = opts.prevRecord ?? false;
  const t = normalise(text);
  let mixedIntent = false;
  const out = (value: RecordDetectorValue, operation: string | null = null): RecordDetectorResult =>
    ({ value, operation, mixedIntent });

  if (prevRecord && has("(訂正|間違|違った|じゃなくて|足し|追加|直し)", t)
    && !has("(消して|削除|なかったことに|撤回)", t)) {
    return out("record", "update");
  }

  const scanned = clauseScan(t);
  if (scanned === "not_record") return out("not_record", "negate");
  if (scanned === "record") {
    if (has("(まとめ|整理)は?してほしいけど", t)) return out("indeterminate", "negate");
    return prior ? out("record", "create") : out("indeterminate", "create");
  }

  if (has("(記録|メモ|保存).{0,12}(やっぱり|やっぱ).{0,8}(しないで|やめて|取り消)", t)) return out("not_record", "negate");
  if (has("(しないで|しなくていい).{0,12}(やっぱり|やっぱ).{0,8}(記録|メモ|保存|残し)", t)) return out("record", "create");
  if (has("(記録|メモ|保存)してほしい(とは思う)?けど.{0,10}(やめて|今はいい|やっぱり)", t)) return out("not_record", "negate");

  if (has("(記録|メモ|保存|日記)は(しなくていい|いい|不要)(けど|から|ので)", t)) {
    const rest = t.split(/けど|から|ので/).slice(1).join("");
    if (has("(メモ|要点|残し|保存|記録|控え|覚え).{0,10}(して(?!お(く|こう|きます|いた))|しておいて|残して|ておいて|おいて)", rest)) {
      return out("record", "create");
    }
    return out("not_record", "negate");
  }

  if (has("(記録|メモ|保存|残さ|残し).{0,6}(しないで|しなくて(いい|大丈夫)|は不要|はいい|なくていい|残さないで|はしなくていい)", t)
    || has("(記録|メモ|保存)は(不要|いらない)", t)) {
    if (has("(まとめ|整理)は?してほしいけど", t)) return out("indeterminate", "negate");
    return out("not_record", "negate");
  }

  if (has("(記録|メモ|保存した|残した).{0,12}(取り消し|消して|削除|なかったことに|撤回)", t)
    || has("(記録|メモ)を(消して|削除して|取り消して)", t)) {
    return out("not_record", "retract");
  }

  const meta = has("(記録|メモ|保存|記録モード|記録機能).{0,10}(って何|仕組み|使い方|どう使う|どこに|どこで|どうなる|自動で|編集できる|条件|形式は|何が違う|保存先|できるの|はある|見られる|消すことはできる|ってできる|されるの|変えることはできる|機能って)", t);
  const requestClause = has("(できるなら|できれば).{0,6}(して|しておいて|保存|記録)", t)
    || has("(記録|メモ|保存)(して|しておいて|しといて|をお願い|してほしい)", t);
  if (meta && !requestClause) return out("not_record", "meta");
  if (has("(できるなら|できれば).{0,8}(保存|記録|メモ)?(して|しておいて)", t)) return out("record", "create");

  // 既存記録の閲覧・検索。目的節（見返せるように／見返すから等）は閲覧要求ではない
  const purposeClause = has("(見返せるように|見返すから|見返すため|見返したくなった|読み返せるように|振り返れるように)", t);
  if ((has("(記録|メモ|保存した|保存済み).{0,12}(見せて|開いて|検索|一覧|読み返|見返|確認したい|を教えて)", t)
    || has("(一覧で見たい|一覧を見せて)", t))
    && !purposeClause
    && !has("(追加|足して|書き足|加えて|更新して|直して|修正して|書き直|訂正)", t)) {
    return out("not_record", "view");
  }

  if (has("(記録|メモ|保存した内容|残した内容|まとめ).{0,14}(追加して|足して|書き足して|加えて|更新して|更新しておいて|直して|修正して|書き直して|訂正を入れて|続きを書いて|へ追加して|に追加して|を更新して)", t)
    || has("(記録|メモ).{0,10}(訂正しておいて|直しておいて|修正しておいて)", t)) {
    return out("record", "update");
  }

  if (has("(自分で|後で自分).{0,10}(メモ|記録|保存|控え|まとめ|整理|残し|日記)", t)
    || has("(メモ|記録)(しておくよ|するつもり|しておこうかな)", t)
    || has("(後で|あとで).{0,6}(日記|メモ|記録).{0,6}(書く|する)から", t)) {
    return t.includes("かな") ? out("indeterminate", "self") : out("not_record", "self");
  }
  if (has("(記録的|記録映画|記録係|記録媒体|記録写真|記録映像|記録保持者|公式記録|自己記録|新記録|試合の記録|記録によると)", t)) {
    return out("not_record", "mention");
  }
  if (has("(部屋|荷物|料理|写真|本を整理|書類|ごはん|ご飯|おかず|洗濯物|傘|冷蔵庫|片付け).{0,12}(整理|保存|残し|まとめ|取っておい|置い|入れ|そのまま)", t)
    && !has("(この話|ここまで|今日のこと|内容を記録)", t)) {
    return out("not_record", "physical");
  }
  if (has("(席|場所).{0,6}(残し|取っておい)", t)) return out("not_record", "physical");
  if (has("(考えを整理して話す|考えをまとめてから話す|整理してから(話す|出かける)|整理してから出かける|整理整頓|メモ帳|メモ書き|保存場所|保存した写真|残しておいた料理|まとめて買った|日記を読み返|日記を書くのが好き)", t)) {
    return out("not_record", "mention");
  }

  if (has("(記録|メモ|保存|残す|残し|整理|まとめ|日記|覚え).{0,14}(した方がいい|したほうがいい|しておくべき|べきかな|べきでしょうか|迷う|迷って|決めていない|決めかね|ほどでもない|よさそう|便利かも|便利だよね|安心だね|安心かも|しておこうかな|したいな|できていない|後でいい|また今度|かもね|かも$|どうしよう|どう残そう)", t)
    || has("(した方がいいと思う|残した方がいい|残すか迷う|保存するか|記録するかどうか|後で見返したい気もする|日記みたい|記録向き|整理したいな|まとめる？|残しておくと|まとめておくと|記録しておくと|メモするほど|忘れたくない|覚えておきたい|思い出せたらいいな|大事な話だと思う|残せたらいいな|気もする)", t)) {
    if (!has("(記録|メモ|保存|残し).{0,6}てほしいな", t)) return out("indeterminate", "hedged");
  }
  if (has("(忘れたくないな|覚えておきたい|思い出せたらいいな|大事な話だと思う)", t)) return out("indeterminate", "hedged");
  if (has("整理してから考えたい", t)) return out("indeterminate", "hedged");

  // 宣言形ガード：ておく系宣言形＋明示的依頼形態なし → indeterminate
  if (has("(記録|メモ|保存|日記|控え|書き留め|残し|覚えて|覚え|まとめ|整理|書いて).{0,8}(ておく|ておこう|ておきます|ておいた|しておく|しておこう)", t)
    && !has("(ておいて|てほしい|お願い|ください|よろしく|頼む|もらえる|くれる)", t)) {
    return out("indeterminate", "declaration");
  }

  if (has("(意見|見立て|感想|相談|どう思う|一緒に考え|分析|見方)", t)) mixedIntent = true;

  const strong = has(RECORD_VERBS + ".{0,10}" + REQUEST_MORPH, t)
    || has(RECORD_VERBS + "ておいて", t)
    || has("(記録|メモ|保存)(をお願い|もお願い|として保存して|にしておいて|として残して|代わりにしておいて)", t)
    || has("(日記|記録|メモ)(に書いておいて|として保存して|にしておいて|として残して)", t)
    || has("(書き留め|控え)(て|ておいて|てほしい)", t)
    || has("(記録|メモ|保存)したうえで", t)
    || has("(書いておいて|書いてほしい)", t);
  const keep = has(KEEP_VERBS + ".{0,8}(て(?!お(く|こう|きます|いた))|でね|ほしい|もらえる|ようにして)", t)
    || has("(覚えておいて|忘れないようにして)", t)
    || has("(忘れないように|後で見返せるように|後で振り返れるように|後から読めるように|振り返れる形に|見返せる形で|読み返せるように|見返すために|見返したくなったときのために).{0,8}(残して|して|しておいて|保存して)", t)
    || has("(要点|この話|ここまで|今の|さっきの|直前).{0,12}(残して|残しといて|メモして|保存して)", t);
  const summarise = has(SUMMARISE_VERBS + ".{0,10}(ておいて|しておいて|して残して|して保存して|した形で残して)", t)
    || has("(整理して残して|まとめて残して|整理して保存して|まとめて保存して)", t);
  if (strong || keep || summarise) {
    return prior ? out("record", "create") : out("indeterminate", "create");
  }

  // indeterminate規律：要約のみ・宣言形・裸の記録名詞・前記録のない訂正を強制分類しない
  if (has("(まとめ|整理).{0,10}(して|したい|しよう|できる|ほしい)", t)
    || has("(まとめて|整理して)(ね|よ|。|$)", t)) {
    return out("indeterminate", "summarise");
  }
  if (has("(記録|メモ|保存|残し|覚え).{0,8}ておく", t) || has("(記録|メモ|保存)しておく", t)) {
    return out("indeterminate", "ambiguous");
  }
  if (/^(記録|メモ|保存|日記)。?$/.test(t) || has("(保存|記録|メモ)はどうしよう|どう残そう", t)) {
    return out("indeterminate", "ambiguous");
  }
  if (has("(訂正|間違えた|違った|さっきのはなしで)", t)) return out("indeterminate", "correct");
  if (has("(記録|メモ|保存|残し|残す|覚え|日記|控え|書き留め)", t) && has("(かな|かも|たい|ほしい|どう|？|\\?)", t)) {
    return out("indeterminate", "ambiguous");
  }

  return out("not_record", "mention");
}

/** 既存二値判定（chat route の looksLikeRecordRequest と同じ語彙）。不一致件数の観測専用。 */
export function binaryRecordRequestGuess(text: string): boolean {
  return /記録/.test(text) || /整理して.*(残し|おき|欲し)/.test(text);
}

// --- 件数カウンタ（端末内のみ、本文なし） ---

export const RECORD_DETECTOR_SHADOW_STORAGE_KEY = "tsumugi:recordDetectorShadow:v1";
export const RECORD_DETECTOR_SHADOW_RETENTION_DAYS = 90;

export interface RecordDetectorShadowDayCounts {
  total: number;
  record: number;
  notRecord: number;
  indeterminate: number;
  operations: Record<string, number>;
  binaryAgree: number;
  binaryDisagree: number;
}

export interface RecordDetectorShadowCounts {
  days: Record<string, RecordDetectorShadowDayCounts>;
}

function emptyDay(): RecordDetectorShadowDayCounts {
  return { total: 0, record: 0, notRecord: 0, indeterminate: 0, operations: {}, binaryAgree: 0, binaryDisagree: 0 };
}

/** 保存形状の検証。本文・人物名・検索語が入り得る欄は存在しない。 */
export function sanitizeRecordDetectorShadowCounts(raw: unknown): RecordDetectorShadowCounts {
  const days: Record<string, RecordDetectorShadowDayCounts> = {};
  if (!raw || typeof raw !== "object") return { days };
  const rawDays = (raw as { days?: unknown }).days;
  if (!rawDays || typeof rawDays !== "object") return { days };
  for (const [day, value] of Object.entries(rawDays as Record<string, unknown>)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !value || typeof value !== "object") continue;
    const v = value as Record<string, unknown>;
    const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) && x >= 0 ? Math.floor(x) : 0);
    const operations: Record<string, number> = {};
    if (v.operations && typeof v.operations === "object") {
      for (const [op, n] of Object.entries(v.operations as Record<string, unknown>)) {
        if (/^[a-z_]+$/.test(op)) operations[op] = num(n);
      }
    }
    days[day] = {
      total: num(v.total), record: num(v.record), notRecord: num(v.notRecord),
      indeterminate: num(v.indeterminate), operations,
      binaryAgree: num(v.binaryAgree), binaryDisagree: num(v.binaryDisagree),
    };
  }
  return { days };
}

/** 保持期間を超えた日次バケットを捨てる（決定的）。 */
export function pruneRecordDetectorShadowCounts(
  counts: RecordDetectorShadowCounts,
  today: string,
  retentionDays = RECORD_DETECTOR_SHADOW_RETENTION_DAYS,
): RecordDetectorShadowCounts {
  const cutoff = new Date(`${today}T00:00:00Z`).getTime() - (retentionDays - 1) * 86400000;
  const days: Record<string, RecordDetectorShadowDayCounts> = {};
  for (const [day, value] of Object.entries(counts.days)) {
    if (new Date(`${day}T00:00:00Z`).getTime() >= cutoff) days[day] = value;
  }
  return { days };
}

/** 1ターン分の件数を加算する純関数。本文は受け取らない。 */
export function addRecordDetectorShadowCount(
  counts: RecordDetectorShadowCounts,
  day: string,
  result: RecordDetectorResult,
  binaryGuess: boolean,
): RecordDetectorShadowCounts {
  const next = pruneRecordDetectorShadowCounts(
    sanitizeRecordDetectorShadowCounts(counts), day);
  const bucket = next.days[day] ?? emptyDay();
  bucket.total += 1;
  if (result.value === "record") bucket.record += 1;
  else if (result.value === "not_record") bucket.notRecord += 1;
  else bucket.indeterminate += 1;
  const op = result.operation ?? "none";
  bucket.operations[op] = (bucket.operations[op] ?? 0) + 1;
  const binarySaysRecord = binaryGuess;
  const shadowSaysRecord = result.value === "record";
  if (binarySaysRecord === shadowSaysRecord) bucket.binaryAgree += 1;
  else bucket.binaryDisagree += 1;
  next.days[day] = bucket;
  return next;
}

function shadowStorage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function readRecordDetectorShadowCounts(): RecordDetectorShadowCounts {
  try {
    const raw = shadowStorage()?.getItem(RECORD_DETECTOR_SHADOW_STORAGE_KEY);
    return raw ? sanitizeRecordDetectorShadowCounts(JSON.parse(raw)) : { days: {} };
  } catch {
    return { days: {} };
  }
}

/** 削除手段：件数カウンタを端末から消す。 */
export function clearRecordDetectorShadowCounts(): void {
  try {
    shadowStorage()?.removeItem(RECORD_DETECTOR_SHADOW_STORAGE_KEY);
  } catch {
    // 削除失敗でも会話には影響させない
  }
}

/**
 * 影観測の入口。結果は返さず、挙動にも使わない。全例外を握りつぶし、
 * 呼び出し側の処理（送信・保存・表示）に一切影響しない。
 */
export function observeRecordDetectorShadow(
  text: string,
  opts: { prior?: boolean; prevRecord?: boolean; today?: string } = {},
): void {
  try {
    const storage = shadowStorage();
    if (!storage || !text) return;
    const result = detectRecordRequest(text, opts);
    const today = opts.today ?? new Date().toISOString().slice(0, 10);
    const next = addRecordDetectorShadowCount(
      readRecordDetectorShadowCounts(), today, result, binaryRecordRequestGuess(text));
    storage.setItem(RECORD_DETECTOR_SHADOW_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // 観測の失敗で会話を止めない
  }
}
