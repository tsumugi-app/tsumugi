/**
 * AI応答テキストの表示用分解（表示専用）。
 *
 * 会話画面は応答をプレーンテキスト（whitespace-pre-wrap）で表示するため、Web検索の
 * 引用URLなどが裸のURLのまま長い文字列として出ていた。ここでは応答テキストを
 * 「通常テキスト」と「リンク」のセグメント列に分解し、描画側（ReplyText）が
 * リンクだけを <a> にする。保存データ・プロンプト・AI呼び出しには一切触れない。
 *
 * あわせて最小限のMarkdown表示に対応する（オーナー決定 2026-12-22）：
 * - 太字 **...**（***...*** も太字として扱う）。セグメントの bold フラグで表す。
 * - 表ブロック（ヘッダ行＋区切り行 |---|---:|）。parseReplyBlocks が切り出し、
 *   描画側が <table> にする。セル内もリンク化・太字が効く。
 * 見出し・箇条書き・斜体（*...*）等は従来どおりプレーンテキストのまま。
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
  | { kind: "text"; text: string; bold?: boolean }
  | { kind: "link"; text: string; href: string; bold?: boolean };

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
 * 太字の閉じマーカーを from 以降から探す。インラインコード内やMarkdownリンク・
 * 山括弧オートリンクの内側にある ** は閉じとして扱わない（例:
 * **Use `**` for bold** のコード内の ** で太字が途中で閉じてしまわないように）。
 * 見つからなければ -1。
 */
function findBoldClose(text: string, marker: string, from: number): number {
  let i = from;
  while (i < text.length) {
    if (text.startsWith(marker, i)) return i;
    const ch = text[i];
    if (ch === "`") {
      const run = backtickRun(text, i);
      const close = text.indexOf("`".repeat(run), i + run);
      if (close >= 0) {
        i = close + run;
        continue;
      }
    }
    if (ch === "[") {
      const link = parseMarkdownLink(text, i);
      if (link) {
        i = link.end;
        continue;
      }
    }
    if (ch === "<") {
      const close = text.indexOf(">", i + 1);
      if (close > 0 && HTTP_SCHEME.test(text.slice(i + 1, close))) {
        i = close + 1;
        continue;
      }
    }
    i++;
  }
  return -1;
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
    // 太字 **...** / ***...***（開きの直後・閉じの直前が空白のもの、段落を跨ぐものは対象外。
    // 閉じが見つからなければ記号のまま通常テキスト。コード内は上のフェンス・下の
    // インラインコード処理が先に消費するため、ここには来ない）
    if (ch === "*") {
      let run = 0;
      while (text[i + run] === "*") run++;
      const marker = run === 2 || run === 3 ? "*".repeat(run) : null;
      const after = text[i + run];
      let handled = false;
      if (marker && after && !/\s/.test(after)) {
        let searchFrom = i + run;
        for (;;) {
          const close = findBoldClose(text, marker, searchFrom);
          if (close < 0) break;
          const content = text.slice(i + run, close);
          if (content && !/\s$/.test(content) && !/\n\s*\n/.test(content)) {
            flush();
            for (const inner of splitReplyText(content)) {
              segments.push({ ...inner, bold: true });
            }
            i = close + run;
            handled = true;
            break;
          }
          searchFrom = close + 1;
        }
      }
      if (!handled) {
        buffer += "*".repeat(run);
        i += run;
      }
      continue;
    }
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
          // ラベル全体が太字 [**...**](URL) なら太字リンクとして出す
          const boldLabel = /^\*\*([^\s*](?:[^*]*[^\s*])?)\*\*$/.exec(link.label);
          if (boldLabel) {
            flush();
            segments.push({ kind: "link", text: boldLabel[1], href: link.dest, bold: true });
          } else {
            pushLink(link.label || link.dest, link.dest);
          }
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

/** 表の列配置（区切り行の :--- / :---: / ---: に対応。指定なしは null）。 */
export type ReplyTableAlign = "left" | "center" | "right" | null;

export type ReplyBlock =
  | { kind: "text"; text: string }
  | { kind: "table"; header: string[]; aligns: ReplyTableAlign[]; rows: string[][] };

/**
 * 表の1行をセル列に分ける。行頭・行末のパイプは省略可。\| はセル内の | として残す。
 * パイプを含まない行は null（表の行ではない）。
 */
function splitTableRow(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return null;
  const cells: string[] = [];
  let cell = "";
  for (let i = 0; i < trimmed.length; i++) {
    const c = trimmed[i];
    if (c === "\\" && trimmed[i + 1] === "|") {
      cell += "|";
      i++;
    } else if (c === "|") {
      cells.push(cell);
      cell = "";
    } else {
      cell += c;
    }
  }
  cells.push(cell);
  // 行頭・行末のパイプが生む空セルを落とす
  if (cells.length > 1 && cells[0].trim() === "" && trimmed.startsWith("|")) cells.shift();
  if (cells.length > 1 && cells[cells.length - 1].trim() === "" && trimmed.endsWith("|") && !trimmed.endsWith("\\|")) cells.pop();
  return cells.map((c) => c.trim());
}

/** 区切り行（|---|---:| 等）なら列配置の列を返す。そうでなければ null。 */
function parseTableDelimiter(line: string): ReplyTableAlign[] | null {
  const cells = splitTableRow(line);
  if (!cells || cells.length === 0) return null;
  const aligns: ReplyTableAlign[] = [];
  for (const cell of cells) {
    const m = /^(:?)-+(:?)$/.exec(cell);
    if (!m) return null;
    aligns.push(m[1] && m[2] ? "center" : m[2] ? "right" : m[1] ? "left" : null);
  }
  return aligns;
}

/**
 * 応答テキストを「通常テキスト」と「表」のブロック列に分ける（表示専用）。
 *
 * 表として認めるのは、パイプを含むヘッダ行の直後に、同じ列数の区切り行
 * （|---|---:| 等）が続く場合だけ。本文行はパイプを含む非空行が続く範囲で、
 * 列数はヘッダに合わせて不足を空セル・超過を切り捨てで揃える（GFMと同じ）。
 * コードフェンス内は表にしない。ストリーミング途中で区切り行が未完成の間は
 * 表にならず、通常テキストとしてそのまま出る（揃った時点で表に切り替わる）。
 * 表らしくない | を含む通常文は、区切り行が続かない限り表にならない。
 */
export function parseReplyBlocks(text: string): ReplyBlock[] {
  const lines = text.split("\n");
  const blocks: ReplyBlock[] = [];
  let buffer: string[] = [];
  const flush = () => {
    if (buffer.length > 0) {
      blocks.push({ kind: "text", text: buffer.join("\n") });
      buffer = [];
    }
  };

  let fenceLength = 0; // コードフェンス内なら開きフェンスのバッククォート数
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const fence = /^ {0,3}(`{3,})/.exec(line);
    if (fenceLength > 0) {
      buffer.push(line);
      if (fence && fence[1].length >= fenceLength && /^ {0,3}`{3,} *$/.test(line)) fenceLength = 0;
      i++;
      continue;
    }
    if (fence && !line.slice(fence[0].length).includes("`")) {
      fenceLength = fence[1].length;
      buffer.push(line);
      i++;
      continue;
    }
    // 表の開始判定: ヘッダ行（インデント3つまで、パイプ必須）＋同列数の区切り行
    const header = /^ {0,3}\S/.test(line) ? splitTableRow(line) : null;
    const aligns = header && i + 1 < lines.length ? parseTableDelimiter(lines[i + 1]) : null;
    if (header && aligns && header.length === aligns.length && header.some((c) => c !== "")) {
      flush();
      const rows: string[][] = [];
      let j = i + 2;
      while (j < lines.length && lines[j].trim() !== "") {
        const row = splitTableRow(lines[j]);
        if (!row) break;
        const cells = row.slice(0, header.length);
        while (cells.length < header.length) cells.push("");
        rows.push(cells);
        j++;
      }
      blocks.push({ kind: "table", header, aligns, rows });
      i = j;
      continue;
    }
    buffer.push(line);
    i++;
  }
  flush();
  return blocks;
}
