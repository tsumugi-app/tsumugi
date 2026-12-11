"use client";

import { RECORD_PROVENANCE_LABEL, type RecordDraft } from "@/lib/recordDraft";

/**
 * 記録汚染対策 段階1：根拠確認表示（設計 §9.9 表示例C）。
 * 通常表示は自然な文章（形式A）で、出所・根拠は必要なときだけ開いて確認できる。
 * 監査資料のように常時ラベルを出すことはしない。
 */
export function RecordDraftDetails({ draft }: { draft: RecordDraft }) {
  if (draft.status === "failed") return null;
  const items = draft.items.filter((item) => item.provenance !== "ai_proposal");
  if (items.length === 0) return null;
  return (
    <details className="mt-1 text-xs text-stone-500 dark:text-stone-400">
      <summary className="cursor-pointer select-none">根拠を見る</summary>
      <ol className="mt-1 list-decimal space-y-1 pl-5">
        {items.map((item) => (
          <li key={item.id}>
            <div>{item.text}</div>
            <div>
              出所：{RECORD_PROVENANCE_LABEL[item.provenance]}／根拠：「{item.evidenceQuote}」
              {item.proposalQuote ? `／提案：「${item.proposalQuote}」` : ""}
            </div>
          </li>
        ))}
      </ol>
      {draft.status === "partial" ? (
        <div className="mt-1">一部は根拠を確認できなかったため記録に含めていません。</div>
      ) : null}
    </details>
  );
}
