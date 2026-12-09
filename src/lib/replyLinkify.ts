/**
 * AI応答テキストのリンク化（表示専用）。
 *
 * 会話画面は応答をプレーンテキスト（whitespace-pre-wrap）で表示するため、Web検索の
 * 引用URLなどが裸のURLのまま長い文字列として出ていた。ここでは応答テキストを
 * 「通常テキスト」と「リンク」のセグメント列に分解し、描画側（ReplyText）が
 * リンクだけを <a> にする。保存データ・プロンプト・AI呼び出しには一切触れない。
 *
 * 安全性：
 * - リンク化するのは http / https のURLだけ。javascript: / data: 等は通常テキスト。
 * - リンク先（href）はテキストから切り出したURLそのもの。書き換え・正規化はしない。
 * - 描画は React のテキストノードとして出すため、HTMLエスケープは描画側が保証する。
 *
 * リンク化しない範囲（Markdownとの整合性）：
 * - 既存のMarkdownリンク [ラベル](URL) の内側（二重リンク化しない。http/https の
 *   宛先ならラベルをテキストにした1つのリンクにする。それ以外の宛先は通常テキスト）。
 * - インラインコード（`...`）とコードフェンス（```...```）の内側。
 *
 * URLの末尾処理：日本語の句読点・括弧や英語の句読点がURLに隣接しても、URL自体に
 * 含まれないものはリンクに含めない。括弧は対応が取れている場合だけURLの一部とする。
 */

export type ReplyTextSegment =
  | { kind: "text"; text: string }
  | { kind: "link"; text: string; href: string };

const HTTP_SCHEME = /^https?:\/\//i;

/** 裸URLの候補。ASCII印字可能文字だけをURLの一部とする（空白・引用符・山括弧・
 * バッククォートで止まる）。日本語の文字が空白なしで隣接してもURLに取り込まれない。 */
const BARE_URL = /https?:\/\/[^\s<>"'`\u0080-\uffff]+/gi;

/** 末尾から落とす句読点。 */
const TRAILING_PUNCT = new Set([".", ",", ":", ";", "!", "?"]);

/** 末尾の閉じ括弧 → 対応する開き括弧。URL内に開きが余分にある場合だけ末尾を残す。 */
const CLOSERS: Record<string, string> = {
  ")": "(", "]": "[", "}": "{",
};

function countChar(s: string, ch: string): number {
  let n = 0;
  for (const c of s) if (c === ch) n++;
  return n;
}

/** 候補文字列の末尾から、URLに属さない句読点・不対応の閉じ括弧を落とす。 */
function trimUrlEnd(candidate: string): string {
  let s = candidate;
  while (s.length > 0) {
    const last = s[s.length - 1];
    if (TRAILING_PUNCT.has(last)) {
      s = s.slice(0, -1);
      continue;
    }
    const opener = CLOSERS[last];
    if (opener && countChar(s, last) > countChar(s, opener)) {
      // 開き括弧より閉じ括弧が多い＝隣接した文の括弧なので落とす。
      // 対応が取れている（例: .../a_(b)）場合はURLの一部として残す。
      s = s.slice(0, -1);
      continue;
    }
    break;
  }
  return s;
}

/**
 * Markdownリンク [ラベル](宛先) を pos から読む。宛先は <...> 形式と、
 * 括弧の対応（1段まで）を許す素の形式の両方に対応する。
 * 読めなければ null（通常テキストとして扱う）。
 */
function parseMarkdownLink(
  text: string,
  pos: number,
): { label: string; dest: string; end: number } | null {
  if (text[pos] !== "[") return null;
  const labelEnd = text.indexOf("]", pos + 1);
  if (labelEnd < 0 || text[labelEnd + 1] !== "(") return null;
  const label = text.slice(pos + 1, labelEnd);
  let i = labelEnd + 2;
  let dest: string;
  if (text[i] === "<") {
    const destEnd = text.indexOf(">", i + 1);
    if (destEnd < 0 || text[destEnd + 1] !== ")") return null;
    dest = text.slice(i + 1, destEnd);
    i = destEnd + 2;
  } else {
    let depth = 0;
    const start = i;
    while (i < text.length) {
      const c = text[i];
      if (c === " " || c === "\t" || c === "\n") return null; // タイトル付き等は対象外
      if (c === "(") depth++;
      if (c === ")") {
        if (depth === 0) break;
        depth--;
      }
      i++;
    }
    if (i >= text.length) return null;
    dest = text.slice(start, i);
    i++; // 閉じ括弧を消費
  }
  if (!dest) return null;
  return { label, dest, end: i };
}

/** バッククォート列（` または `` 等）の長さを返す。 */
function backtickRun(text: string, pos: number): number {
  let n = 0;
  while (text[pos + n] === "`") n++;
  return n;
}

/** pos（行頭）から始まるコードフェンスの終端（閉じフェンス直後）を返す。なければ -1。
 * 開きフェンスは行頭（空白3つまで）の3つ以上のバッククォート列。閉じフェンスは、
 * 単独行にある、開き以上の長さのバッククォート列だけを認める（フェンス内の文字列に
 * 含まれる ``` や、短い列では閉じない）。閉じがなければ末尾までがフェンス内。 */
function fencedBlockEnd(text: string, pos: number): number {
  const atLineStart = pos === 0 || text[pos - 1] === "\n";
  if (!atLineStart) return -1;
  const open = /^ {0,3}(`{3,})[^\n`]*(?:\n|$)/.exec(text.slice(pos));
  if (!open) return -1;
  const openLength = open[1].length;
  let i = pos + open[0].length;
  while (i < text.length) {
    const lineEnd = text.indexOf("\n", i);
    const line = lineEnd < 0 ? text.slice(i) : text.slice(i, lineEnd);
    const close = /^ {0,3}(`{3,}) *$/.exec(line);
    if (close && close[1].length >= openLength) return i + line.length;
    if (lineEnd < 0) break;
    i = lineEnd + 1;
  }
  return text.length;
}

/**
 * 応答テキストをセグメント列に分解する。リンクは http/https のみ。
 * セグメントを順に描画すれば元のテキストと（リンク化を除き）同一になる。
 */
export function splitReplyText(text: string): ReplyTextSegment[] {
  const segments: ReplyTextSegment[] = [];
  let buffer = "";
  const flush = () => {
    if (buffer) {
      segments.push({ kind: "text", text: buffer });
      buffer = "";
    }
  };
  const pushLink = (label: string, href: string) => {
    flush();
    segments.push({ kind: "link", text: label, href });
  };

  let i = 0;
  while (i < text.length) {
    // コードフェンス
    const fenceEnd = fencedBlockEnd(text, i);
    if (fenceEnd >= 0) {
      buffer += text.slice(i, fenceEnd);
      i = fenceEnd;
      continue;
    }
    const ch = text[i];
    // インラインコード（同じ長さのバッククォート列で閉じる）
    if (ch === "`") {
      const run = backtickRun(text, i);
      const closer = "`".repeat(run);
      const close = text.indexOf(closer, i + run);
      if (close >= 0) {
        buffer += text.slice(i, close + run);
        i = close + run;
      } else {
        buffer += closer;
        i += run;
      }
      continue;
    }
    // Markdownリンク（画像 ![..](..) も [ から読む）
    if (ch === "[") {
      const link = parseMarkdownLink(text, i);
      if (link) {
        if (HTTP_SCHEME.test(link.dest)) {
          pushLink(link.label || link.dest, link.dest);
        } else {
          buffer += text.slice(i, link.end);
        }
        i = link.end;
        continue;
      }
    }
    // 山括弧オートリンク <https://...>
    if (ch === "<") {
      const close = text.indexOf(">", i + 1);
      if (close > 0) {
        const inner = text.slice(i + 1, close);
        if (HTTP_SCHEME.test(inner) && !/\s/.test(inner)) {
          pushLink(inner, inner);
          i = close + 1;
          continue;
        }
      }
    }
    // 裸URL
    if (ch === "h" || ch === "H") {
      BARE_URL.lastIndex = i;
      const m = BARE_URL.exec(text);
      if (m && m.index === i) {
        const url = trimUrlEnd(m[0]);
        const schemeEnd = url.indexOf("://");
        if (schemeEnd > 0 && url.length > schemeEnd + 3) {
          pushLink(url, url);
          i += url.length;
          continue;
        }
      }
    }
    buffer += ch;
    i++;
  }
  flush();
  return segments;
}
