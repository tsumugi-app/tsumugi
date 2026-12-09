import { splitReplyText } from "@/lib/replyLinkify";

/**
 * AI応答の表示。裸のURLとMarkdownリンクだけをタップ可能なリンクにし、
 * それ以外は従来どおりプレーンテキストとして描く（whitespace-pre-wrap は
 * 呼び出し側のコンテナが持つ）。リンク先は http/https のみ（replyLinkify が保証）。
 * 長いURLはリンク内でのみ折り返しを許可し、レイアウトを崩さない。
 */
export function ReplyText({ content }: { content: string }) {
  const segments = splitReplyText(content);
  return (
    <>
      {segments.map((segment, index) =>
        segment.kind === "link" ? (
          <a
            key={index}
            href={segment.href}
            target="_blank"
            rel="noopener noreferrer"
            className="text-blue-700 underline decoration-blue-300 underline-offset-2 [overflow-wrap:anywhere] hover:decoration-current dark:text-blue-400 dark:decoration-blue-600"
          >
            {segment.text}
          </a>
        ) : (
          <span key={index}>{segment.text}</span>
        ),
      )}
    </>
  );
}
