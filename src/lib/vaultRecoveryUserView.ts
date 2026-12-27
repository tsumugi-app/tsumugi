/**
 * 保存先の整合性の通常ユーザー向け表示の導出（純粋関数）。ユーザーに見せる状態：
 *   正常        → 何も出さない（保存先の統合表示の「✓ 最新の状態です」だけ）
 *   保存待ち    → 「保存待ちの記録がn件あります」（成功とは扱わない。「最新」も出さない）
 *   未確定      → 保存中で確認を完了できなかった（異常とは断定しない。もう一度確認できる）
 *   要確認      → 「保存先に確認が必要な記録があります」＋種類・件数・理由。今のバージョンで直せる記録があるときだけ「修復する」
 *   修復の途中  → 前回の修復の続きを完了する
 * 件数・種類・理由だけを出す（本文・IDは出さない）。PC / Android / iPhoneで意味を分けない。
 */
import { NEEDS_CHOICE_ACTION_TEXT } from "./vaultAutoRepair";
import type { ConflictRef } from "./vaultConflictResolution";
import type { ConsistencyCategory, ConsistencyGroup, ConsistencyReason, ConsistencyRecordType, ConsistencyReport } from "./vaultConsistency";

export const RECOVERY_ATTENTION_TEXT = "保存先に確認が必要な記録があります";
export const RECOVERY_REPAIR_BUTTON = "直す";
export const RECOVERY_RECHECK_BUTTON = "もう一度確認する";
export const RECOVERY_RESUME_BUTTON = "続きを完了する";
export const RECOVERY_REPAIRING_TEXT = "保存先を直しています…";
export const RECOVERY_CHECKING_TEXT = "保存先を確認しています…";
export const RECOVERY_FAILED_TEXT = "保存先の状態を確認できませんでした。しばらくしてからもう一度お試しください。";
export const RECOVERY_UNSETTLED_TEXT = "保存中のため、確認を完了できませんでした。少し後にもう一度確認します。";
export const RECOVERY_INTERRUPTED_TEXT = "前回、直す作業が途中で止まっています。データはそのまま残っています。";
export const RECOVERY_DATA_KEPT_TEXT = "どの記録も削除・上書きしていません。";
export const recoverySavingText = (count: number) => `保存待ちの記録が${count}件あります。自動で保存されます。`;

export const CATEGORY_TEXT: Record<ConsistencyCategory, { title: string; note: string }> = {
  saving: { title: "保存待ち", note: "自動で保存されます。" },
  repairable: { title: "自動で直せる記録", note: "保存先へ書き出し直す、保存先の状態の記録を新しくする、または通常の保存をやり直します。記録の内容は変えず、始める前に全体をバックアップします。" },
  repairLater: { title: "今は自動で直せない記録", note: "今のバージョンでは自動で直せません。データは変更せず、そのまま残しています。" },
  needsChoice: { title: "どちらを残すかの確認が必要", note: "どちらが正しいかを自動では決めません。選ぶまで、両方の記録を変更せず残します。" },
  retryable: { title: "時間をおくと解決する可能性がある記録", note: "「もう一度確認する」で確認し直せます。" },
  unknown: { title: "読み取れない・見つからない記録", note: "データは変更せず、そのまま残しています。" },
};

export const REASON_TEXT: Record<ConsistencyReason, string> = {
  "save-pending": "保存先への保存を待っています",
  "shared-save-pending": "同じ保存先のファイルに保存中の記録があるため、保存が終わってから確認します",
  "save-retrying": "保存先への保存に失敗し、自動で再試行しています",
  "read-error": "保存先のファイルを一時的に読めませんでした",
  "read-during-save": "保存中だったため、ファイルの内容を確認できませんでした",
  "record-changed": "確認している間に記録が変わりました",
  "local-only": "保存先にまだ書き出されていません",
  metadata: "保存先の状態の記録が古くなっています",
  "day-file-merge": "同じ日のファイルへの追加が必要です",
  "registry-mismatch": "保存先の状態の記録と、実際のファイルが一致しません",
  "save-held": "保存先への書き込みが止められています",
  "different-content": "端末と保存先で内容が異なります",
  "note-deleted": "別の端末で削除されたメモです",
  "multiple-copies": "保存先に同じ記録が複数あります",
  "unreadable-file": "保存先のファイルの形式を読み取れません",
  "trace-without-file": "状態の記録だけが残り、本体のファイルが見つかりません",
  "invalid-local": "端末側の記録を読み取れません",
  other: "原因を特定できません",
  "management-unreadable": "保存先の管理用のファイルが読み取れません",
  "file-shape": "保存先のファイルの形が、今の形式と違います",
  "place-unknown": "記録の場所を特定できません",
  "waiting-same-day": "同じ日の別の記録の確認が終わるまで待っています",
  "record-file-unreadable": "保存先のファイルを読み取れません",
  "record-file-missing": "保存先のファイルが見つかりません",
};

export const RECORD_TYPE_TEXT: Record<ConsistencyRecordType, string> = {
  conversation: "会話", memory: "記録", reflection: "振り返り", source: "資料", file: "ファイル",
};

export const consistencyGroupText = (g: ConsistencyGroup) => `${RECORD_TYPE_TEXT[g.recordType]} ${g.count}件：${REASON_TEXT[g.reason]}`;

/** `RecoveryUiStatus`（ChatScreen）の、この判定に必要な部分だけ。 */
export interface RecoveryStatusLike {
  kind: string;
  message?: string;
}
export interface RecoveryAttentionSection {
  category: ConsistencyCategory;
  title: string;
  note: string;
  lines: string[];
  count: number;
  /** この種類に含まれる理由（画面が「内容を見る」等の経路を出す判定に使う） */
  reasons: string[];
  /** 種類ごとの標準の案内（NEXT_ACTION_TEXT）が当てはまらないときの案内 */
  action?: string;
}
export type RecoveryUserView =
  /** まだ確認を始めていない。「最新の状態です」と言ってはいけない。 */
  | { kind: "pending" }
  /** 確認中で、まだ結果が無い。 */
  | { kind: "checking" }
  /** 確定した確認で問題なし。表示は無い。 */
  | { kind: "none" }
  /** 確認できず判定できなかった。空白のままにせず理由を示し、「最新」とは断定しない。 */
  | { kind: "unknown" }
  | { kind: "saving"; count: number; checking: boolean }
  | { kind: "unsettled"; checking: boolean }
  | { kind: "attention"; sections: RecoveryAttentionSection[]; canRepair: boolean; checking: boolean; message: string | null }
  | { kind: "interrupted" }
  | { kind: "repairing" };

export const MULTIPLE_COPIES_ACTION_TEXT = "同じ記録が複数のファイルにあります。どのファイルも変更していません。今のバージョンでは、画面から余分なものを選んで消すことはできません。先に「バックアップを作成」で書き出しておくと安心です。";
export const NOTE_DELETED_ACTION_TEXT = "「内容を見る」で、削除を受け入れるか、別のメモとして保存してから削除を受け入れるか選べます。選ぶまで、この端末の本文はそのまま残し、記憶への反映と保存先への保存は止めています。";

export const UNREADABLE_FILE_ACTION_TEXT = "「内容を見る」から中身を確認して、削除して表示を消すこともできます。先に「バックアップを作成」で書き出しておくと安心です。";
export const NO_EXIT_YET_ACTION_TEXT = "今のバージョンでは、画面から直したり消したりすることはできません。データは変更せず、そのまま残しています。先に「バックアップを作成」で書き出しておくと安心です。";

/** 確認結果（report）から、要確認の表示（種類ごとの見出し・説明・件数×理由の行）を作る。保存待ちも隠さず最後に数える。 */
export function attentionSections(report: ConsistencyReport): RecoveryAttentionSection[] {
  const order: ConsistencyCategory[] = ["repairable", "needsChoice", "repairLater", "retryable", "unknown", "saving"];
  return order
    .map((category) => {
      const groups = report.groups.filter((g) => g.category === category);
      const section = { category, ...CATEGORY_TEXT[category], lines: groups.map(consistencyGroupText), count: groups.reduce((n, g) => n + g.count, 0), reasons: groups.map((g) => g.reason) };
      // 同じ記録が複数のファイルにある場合は、版を見比べて選ぶ画面が無い。無いものを案内しない
      const copies = groups.some((g) => g.reason === "multiple-copies");
      if (copies) return { ...section, action: groups.every((g) => g.reason === "multiple-copies") ? MULTIPLE_COPIES_ACTION_TEXT : `${MULTIPLE_COPIES_ACTION_TEXT} ${NEEDS_CHOICE_ACTION_TEXT}` };
      // 削除されたメモは「どちらを残すか」ではなく削除受入／別メモ保存の選択。案内を合わせる
      const noteDeleted = groups.some((g) => g.reason === "note-deleted");
      if (noteDeleted) return { ...section, action: groups.every((g) => g.reason === "note-deleted") ? NOTE_DELETED_ACTION_TEXT : `${NOTE_DELETED_ACTION_TEXT} ${NEEDS_CHOICE_ACTION_TEXT}` };
      // 「内容を見る」削除経路があるのはファイル単位の unreadable-file だけ。無いボタンを案内しない
      if (category === "unknown") {
        const hasFile = groups.some((g) => g.reason === "unreadable-file");
        const onlyFile = groups.every((g) => g.reason === "unreadable-file");
        return { ...section, action: onlyFile ? UNREADABLE_FILE_ACTION_TEXT : hasFile ? `${UNREADABLE_FILE_ACTION_TEXT} それ以外の記録は、${NO_EXIT_YET_ACTION_TEXT}` : NO_EXIT_YET_ACTION_TEXT };
      }
      // repairLater は今のバージョンで直す・消す出口が無いことを正直に言う
      if (category === "repairLater") return { ...section, action: NO_EXIT_YET_ACTION_TEXT };
      return section;
    })
    .filter((s) => s.count > 0);
}

export function deriveRecoveryUserView(
  status: RecoveryStatusLike,
  report: ConsistencyReport | null,
  options: { detectionFailed?: boolean; checking?: boolean } = {}
): RecoveryUserView {
  const checking = !!options.checking;
  if (status.kind === "executing") return { kind: "repairing" };
  if (status.kind === "interrupted") return { kind: "interrupted" };
  const message = status.kind === "error" ? status.message ?? null : null;
  if (report) {
    if (message) return { kind: "attention", sections: attentionSections(report), canRepair: false, checking, message };
    if (report.state === "clean") return { kind: "none" };
    if (report.state === "saving") return { kind: "saving", count: report.counts.saving, checking };
    if (report.state === "unsettled") return { kind: "unsettled", checking };
    return { kind: "attention", sections: attentionSections(report), canRepair: report.repairTargets.length > 0, checking, message: null };
  }
  if (message) return { kind: "attention", sections: [], canRepair: false, checking, message };
  if (status.kind === "clean") return { kind: "none" };
  return options.detectionFailed ? { kind: "unknown" } : checking ? { kind: "checking" } : { kind: "pending" };
}

/** 「✓ 最新の状態です」を出してよいか（保存待ち・未確定・要確認・未確認・修復中の間は出さない）。 */
/** 確認結果のうち、両方の版を見て選べる可能性がある記録（実際に選べるかは、開いたときに実体で判定する） */
export const conflictRefsOf = (report: ConsistencyReport | null): ConflictRef[] => {
  const seen = new Set<string>();
  return (report?.findings ?? []).flatMap((f) => {
    if (f.category !== "needsChoice" || (f.reason !== "different-content" && f.reason !== "note-deleted") || f.recordId === undefined || f.recordType === "file" || seen.has(f.recordId)) return [];
    seen.add(f.recordId);
    return [{ recordType: f.recordType, recordId: f.recordId }];
  });
};

export const recoveryAllowsLatest = (view: RecoveryUserView): boolean => view.kind === "none";
