import { parseReplyBlocks, splitReplyText, type ReplyTableAlign, type ReplyTextSegment } from "@/lib/replyLinkify";

/**
 * AI応答の表示。裸のURLとMarkdownリンクをタップ可能なリンクにし、太字 **...** と
 * 表ブロック（|---|---:|）だけをMarkdownとして描く。それ以外は従来どおり
 * プレーンテキスト（whitespace-pre-wrap は呼び出し側のコンテナが持つ）。
 * リンク先は http/https のみ（replyLinkify が保証）。長いURLはリンク内でのみ
 * 折り返しを許可し、レイアウトを崩さない。保存される原文には触れない。
 */
export function ReplyText({ content }: { content: string }) {
  const blocks = parseReplyBlocks(content);
  return (
    <>
      {blocks.map((block, index) =>
        block.kind === "table" ? (
          <div key={index} className="my-2 overflow-x-auto whitespace-normal">
            <table className="border-collapse text-[13px] leading-snug">
              <thead>
                <tr>
                  {block.header.map((cell, cellIndex) => (
                    <th
                      key={cellIndex}
                      style={{ textAlign: alignOf(block.aligns[cellIndex]) }}
                      className="border border-stone-300 bg-stone-100/70 px-2 py-1 font-semibold dark:border-stone-600 dark:bg-stone-800/70"
                    >
                      <InlineText content={cell} />
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, rowIndex) => (
                  <tr key={rowIndex}>
                    {row.map((cell, cellIndex) => (
                      <td
                        key={cellIndex}
                        style={{ textAlign: alignOf(block.aligns[cellIndex]) }}
                        className="border border-stone-300 px-2 py-1 dark:border-stone-600"
                      >
                        <InlineText content={cell} />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <InlineText key={index} content={block.text} />
        ),
      )}
    </>
  );
}

function alignOf(align: ReplyTableAlign): "left" | "center" | "right" {
  return align ?? "left";
}

/** リンク化と太字だけを効かせたインライン表示（本文・表セル共通）。 */
function InlineText({ content }: { content: string }) {
  const segments = splitReplyText(content);
  return (
    <>
      {segments.map((segment, index) => (
        <Segment key={index} segment={segment} />
      ))}
    </>
  );
}

function Segment({ segment }: { segment: ReplyTextSegment }) {
  const body =
    segment.kind === "link" ? (
      <a
        href={segment.href}
        target="_blank"
        rel="noopener noreferrer"
        className="text-blue-700 underline decoration-blue-300 underline-offset-2 [overflow-wrap:anywhere] hover:decoration-current dark:text-blue-400 dark:decoration-blue-600"
      >
        {segment.text}
      </a>
    ) : (
      segment.text
    );
  return segment.bold ? <strong className="font-semibold">{body}</strong> : <>{body}</>;
}
