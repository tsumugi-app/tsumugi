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
/** 確認が長引いたときの表示。走査は打ち切らず、待つ以外の出口（再確認）を出す。 */
export const RECOVERY_CHECKING_SLOW_TEXT = "保存先の確認に時間がかかっています。記録はそのまま残っています。待つか、もう一度確認できます。";
export const RECOVERY_CHECKING_SLOW_MS = 60_000;
/** 確認実行中に「もう一度確認する」を押した後。走査は重ねず、終わり次第もう一度確認する。 */
export const RECOVERY_RECHECK_QUEUED_TEXT = "確認が終わったらもう一度確認します";
export const RECOVERY_FAILED_TEXT = "保存先の状態を確認できませんでした。しばらくしてからもう一度お試しください。";
export const RECOVERY_UNSETTLED_TEXT = "保存中のため、確認を完了できませんでした。少し後にもう一度確認します。";
export const RECOVERY_INTERRUPTED_TEXT = "前回、直す作業が途中で止まっています。データはそのまま残っています。";
export const RECOVERY_DATA_KEPT_TEXT = "どの記録も削除・上書きしていません。";
export const recoverySavingText = (count: number) => `保存待ちの記録が${count}件あります。自動で保存されます。`;

export const CATEGORY_TEXT: Record<ConsistencyCategory, { title: string; note: string }> = {
  saving: { title: "保存待ち", note: "自動で保存されます。" },
  repairable: { title: "自動で直せる記録", note: "保存先へ書き出し直す、保存先の状態の記録を新しくする、または通常の保存をやり直します。記録の内容は変えず、始める前に全体をバックアップします。" },
  repairLater: { title: "今は自動で直せない記録", note: "今のバージョンでは自動で直せません。消す選択肢があるものは、「内容を見る」で確認できます。データは変更せず、そのまま残しています。" },
  needsChoice: { title: "どちらを残すかの確認が必要", note: "どちらが正しいかを自動では決めません。選ぶまで、両方の記録を変更せず残します。" },
  retryable: { title: "時間をおくと解決する可能性がある記録", note: "「もう一度確認する」で確認し直せます。" },
  unknown: { title: "読み取れない・見つからない記録", note: "データは変更せず、そのまま残しています。消す選択肢があるものは、「内容を見る」で確認できます。" },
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
  "intent-marker-unreadable": "保存をやめた・そのままにした記録の印を読み取れません",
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
  | { kind: "attention"; sections: RecoveryAttentionSection[]; canRepair: boolean; checking: boolean; message: string | null; detailRefs: AttentionDetailRef[] }
  | { kind: "interrupted" }
  | { kind: "repairing" };

export const MULTIPLE_COPIES_ACTION_TEXT = "同じ記録が複数のファイルにあります。「内容を見る」で、どの記録か確認できます。ファイルが複数に分かれている場合は、余分なものを選んで消すこともできます。どのファイルも変更していません。先に「バックアップを作成」で書き出しておくと安心です。";
export const NOTE_DELETED_ACTION_TEXT = "「内容を見る」で、削除を受け入れるか、別のメモとして保存してから削除を受け入れるか選べます。選ぶまで、この端末の本文はそのまま残し、記憶への反映と保存先への保存は止めています。";

export const UNREADABLE_FILE_ACTION_TEXT = "「内容を見る」から中身を確認して、削除して表示を消すこともできます。先に「バックアップを作成」で書き出しておくと安心です。";
export const DELETE_EXIT_ACTION_TEXT = "「内容を見る」で、消せるかどうか確認できます。消す場合は、内容を確認してから選べます。先に「バックアップを作成」で書き出しておくと安心です。";
export const NO_EXIT_YET_ACTION_TEXT = "「内容を見る」で、どの記録か確認できます。今のバージョンでは、画面から直したり消したりすることはできません。データは変更せず、そのまま残しています。先に「バックアップを作成」で書き出しておくと安心です。";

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
      // 消す出口がある理由と無い理由を分けて案内する。無いボタンを案内しない
      if (category === "unknown") {
        const hasFile = groups.some((g) => g.reason === "unreadable-file");
        // trace / invalid-local は消す出口、record-file-* は「保存をやめて警告を消す」出口（単位5）
        const hasDeleteExit = groups.some((g) => g.reason === "trace-without-file" || g.reason === "invalid-local" || g.reason === "record-file-unreadable" || g.reason === "record-file-missing");
        const hasIntentMarker = groups.some((g) => g.reason === "intent-marker-unreadable");
        const hasNoExit = groups.some((g) => g.reason !== "unreadable-file" && g.reason !== "trace-without-file" && g.reason !== "invalid-local" && g.reason !== "record-file-unreadable" && g.reason !== "record-file-missing" && g.reason !== "intent-marker-unreadable");
        const parts = [
          ...(hasIntentMarker ? ["下の「詳細な管理」で、読み取れない印の中身を確認して、その印だけを消せます。消すまでは、印で止めていた自動保存は再開しません。記録自体は端末に残っています。"] : []),
          ...(hasFile ? [UNREADABLE_FILE_ACTION_TEXT] : []),
          ...(hasDeleteExit ? [DELETE_EXIT_ACTION_TEXT] : []),
          ...(hasNoExit ? [hasFile || hasDeleteExit ? `それ以外の記録は、${NO_EXIT_YET_ACTION_TEXT}` : NO_EXIT_YET_ACTION_TEXT] : []),
        ];
        return { ...section, action: parts.join(" ") };
      }
      if (category === "repairLater") {
        // 消す・保存をやり直す・保存をやめる出口がある理由（単位4・5）。
        // read-during-save（保存中だったファイル）だけは、保存が終わるまで消す出口を出さない。
        const exitReasons = new Set(["registry-mismatch", "file-shape", "save-held", "save-retrying", "read-error", "record-changed", "management-unreadable", "place-unknown"]);
        const hasDeleteExit = groups.some((g) => exitReasons.has(g.reason));
        const hasNoExit = groups.some((g) => !exitReasons.has(g.reason));
        const parts = [
          ...(hasDeleteExit ? [DELETE_EXIT_ACTION_TEXT] : []),
          ...(hasNoExit ? [hasDeleteExit ? `それ以外の記録は、${NO_EXIT_YET_ACTION_TEXT}` : NO_EXIT_YET_ACTION_TEXT] : []),
        ];
        return { ...section, action: parts.join(" ") };
      }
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
    if (message) return { kind: "attention", sections: attentionSections(report), canRepair: false, checking, message, detailRefs: attentionDetailRefsOf(report) };
    if (report.state === "clean") return { kind: "none" };
    if (report.state === "saving") return { kind: "saving", count: report.counts.saving, checking };
    if (report.state === "unsettled") return { kind: "unsettled", checking };
    return { kind: "attention", sections: attentionSections(report), canRepair: report.repairTargets.length > 0, checking, message: null, detailRefs: attentionDetailRefsOf(report) };
  }
  if (message) return { kind: "attention", sections: [], canRepair: false, checking, message, detailRefs: [] };
  if (status.kind === "clean") return { kind: "none" };
  return options.detectionFailed ? { kind: "unknown" } : checking ? { kind: "checking" } : { kind: "pending" };
}

/**
 * 1件ごとの特定表示（「内容を見る」）への参照。対象は、既存の詳細経路が無い分類：
 * repairLater / unknown（ファイル単位の unreadable-file は #152 の経路があるので除く）/
 * retryable / needsChoice の multiple-copies（different-content・note-deleted は競合選択がある）。
 * 詳細そのもの（日付・冒頭）は開いたときに実体を読み直して作る。ここには参照だけを持つ。
 */
export interface AttentionDetailRef {
  category: ConsistencyCategory;
  reason: ConsistencyReason;
  recordType: ConsistencyRecordType;
  recordId?: string;
  heldReason?: string;
  date?: string;
  path?: string;
  /** 走査で実際に見つかったファイルの場所（複数ありうる）。端末に記録が無くても詳細表示がこれを読む。 */
  paths?: string[];
  /** retryable が上限回数連続して「今は自動で直せない記録」へ移したもの。 */
  repeated?: boolean;
}
export const attentionDetailRefsOf = (report: ConsistencyReport | null): AttentionDetailRef[] => {
  const seen = new Set<string>();
  return (report?.findings ?? []).flatMap((f) => {
    const target =
      f.category === "repairLater" || f.category === "retryable" ||
      (f.category === "unknown" && f.reason !== "unreadable-file") ||
      (f.category === "needsChoice" && f.reason === "multiple-copies");
    if (!target) return [];
    const key = f.recordId !== undefined ? `${f.recordType}:${f.recordId}` : `file:${f.path ?? ""}:${f.reason}`;
    if (seen.has(key)) return [];
    seen.add(key);
    return [{
      category: f.category, reason: f.reason, recordType: f.recordType,
      ...(f.recordId !== undefined ? { recordId: f.recordId } : {}),
      ...(f.heldReason ? { heldReason: f.heldReason } : {}),
      ...(f.date ? { date: f.date } : {}),
      ...(f.path ? { path: f.path } : {}),
      ...(f.paths?.length ? { paths: [...f.paths] } : {}),
      ...(f.repeated ? { repeated: true } : {}),
    }];
  });
};

/** 管理情報の食い違いのうち、どの管理情報かを平易に言う（設計 §3.3）。生の保留理由は画面に出さない。 */
const MANAGEMENT_DETAIL_TEXT: Record<string, string> = {
  "ledger-differs": "保存した時刻の記録が古くなっています。",
  "index-differs": "記録の場所の記録が、実際のファイルと違います。",
  "history-row-differs": "履歴の記録が、実際のファイルと違います。",
  "history-extra-rows": "履歴の記録が、実際のファイルと違います。",
  "history-incomplete-day": "履歴の記録が、実際のファイルと違います。",
  "history-v1-day": "履歴の記録が古い形式のまま残っています。",
  "history-missing-for-multi-member-dayfile-out-of-scope-v1": "履歴の記録が、実際のファイルと違います。",
  "history-meta-month-mismatch": "履歴の集計の記録が、実際のファイルと違います。",
  "history-meta-total-mismatch": "履歴の集計の記録が、実際のファイルと違います。",
  "registry-entry-differs": "ファイルの状態の記録が、実際のファイルと違います。",
  "registry-entry-missing": "ファイルの状態の記録がありません。",
  "registry-path-differs": "ファイルの場所の記録が、実際のファイルと違います。",
  "registry-path-owned-by-other-key": "ファイルの場所が、別の記録のものとして記録されています。",
  "registry-recordtype-differs": "記録の種類の記録が、実際のファイルと違います。",
  "registry-member-hash-differs": "ファイルの中身の確認用の記録が、実際のファイルと一致しません。",
  "registry-memberhashes-missing": "ファイルの中身の確認用の記録がありません。",
  "registry-size-differs": "ファイルの大きさの記録が、実際のファイルと違います。",
  "registry-mtime-differs": "ファイルの更新時刻の記録が、実際のファイルと違います。",
  "registry-index-contradiction": "ファイルの場所の記録が、実際のファイルと違います。",
};

/**
 * 保存が止められた理由（Outbox の heldReason / 最後の失敗理由）を平易な言葉に翻訳する（設計 §3.12）。
 * 生値は画面に出さない。知らない理由は null（呼び出し側が一般的な説明に落とす）。
 */
export function saveHeldReasonText(heldReason: string | null | undefined): string | null {
  if (!heldReason) return null;
  switch (heldReason) {
    case "vault-identity-mismatch":
      return "保存先が、前に使っていた保存先と違うため、書き込みを止めています。";
    case "canonical-record-missing":
      return "端末に記録が見つからないため、保存を止めています。";
    case "source-tombstoned":
      return "削除済みの記録のため、保存先への保存を止めています。";
    case "memory-dayfile-not-mergeable":
      return "同じ日のファイルへ、この記録を追加できないため、保存を止めています。";
    case "markdown-unreadable":
    case "memory-dayfile-unreadable":
      return "保存先のファイルを読み取れないため、保存を止めています。";
    case "registry-unreadable":
    case "index-unreadable":
    case "history-unreadable":
    case "history-meta-unreadable":
      return "保存先の管理用のファイルを読み取れないため、保存を止めています。";
    default:
      break;
  }
  if (heldReason.startsWith("unknown-record-type")) return "この記録の種類を今のバージョンでは扱えないため、保存を止めています。";
  if (heldReason.startsWith("verify-")) return "書き込んだ後の確認で食い違いが見つかったため、止めています。";
  if (/-write-failed$/.test(heldReason)) return "保存先への書き込みに失敗したため、止めています。";
  if (/-unreadable$/.test(heldReason)) return "保存先のファイルを読み取れないため、保存を止めています。";
  if (/-conflict$/.test(heldReason)) return "保存先の記録と端末の記録が食い違うため、自動では上書きせず止めています。";
  return null;
}

/** 1件の詳細で、何が起きていてなぜ自動で直せないかを平易に説明する（表示のみ）。 */
export function attentionDetailExplanation(ref: AttentionDetailRef, options: { backend?: string | null } = {}): string {
  const management = ref.heldReason ? MANAGEMENT_DETAIL_TEXT[ref.heldReason] : undefined;
  if (management && (ref.reason === "registry-mismatch" || ref.reason === "file-shape")) return `${management}記録の中身そのものではなく、保存先の状態の記録の食い違いです。「この警告を消す方法を見る」で、消せるかどうか確認できます。消さない場合は、データは変更せず、そのまま残しています。`;
  if (management) return `${management}記録の中身そのものではなく、保存先の状態の記録の食い違いです。今のバージョンでは、画面から直したり消したりすることはできません。データは変更せず、そのまま残しています。`;
  switch (ref.reason) {
    case "registry-mismatch":
      return "保存先の状態の記録と、実際のファイルが一致しません。記録の中身そのものではなく、状態の記録の食い違いです。「この警告を消す方法を見る」で、消せるかどうか確認できます。消さない場合は、データは変更せず、そのまま残しています。";
    case "management-unreadable":
      return "保存先の管理用のファイルが読み取れないため、この記録を確認できません。「この警告を消す方法を見る」で、「この記録の保存をやめて、警告を消す」を選べる場合があります。管理用のファイル自体の確認から進めることもできます。データは変更せず、そのまま残しています。";
    case "file-shape":
      return "記録としては読めていますが、ファイルの形が今の形式と違うため、直すための確認ができません。「この警告を消す方法を見る」で、消せるかどうか確認できます。消さない場合は、データは変更せず、そのまま残しています。";
    case "place-unknown":
      return "保存先のどこにこの記録があるかを特定できません。「この警告を消す方法を見る」で、「この記録の保存をやめて、警告を消す」を選べる場合があります。データは変更せず、そのまま残しています。";
    case "save-held": {
      const why = saveHeldReasonText(ref.heldReason) ?? "保存先への書き込みが止められています。";
      if (ref.heldReason === "vault-identity-mismatch") {
        return options.backend === "opfs"
          ? `${why}この端末では保存先を選び直す先が無いため、ここでは直せません。この記録は端末にだけ残っています。先に「バックアップを作成」で書き出しておくと安心です。`
          : `${why}前に使っていた保存先を選び直してください。上の「保存先」の「変更する」から選び直せます。選び直すまでは、この記録は端末にだけ残ります。`;
      }
      if (ref.heldReason === "canonical-record-missing") {
        return `${why}「この警告を消す方法を見る」で、保存先に残った痕跡だけを消せるかどうか確認できます。`;
      }
      if (ref.heldReason === "source-tombstoned" || ref.heldReason?.startsWith("unknown-record-type")) {
        return `${why}下の「詳細な管理」で整理できる場合があります。データは変更せず、そのまま残しています。先に「バックアップを作成」で書き出しておくと安心です。`;
      }
      return `${why}自動では上書きしません。「この警告を消す方法を見る」で、「保存をやり直す」か「この記録の保存をやめて、警告を消す」を選べます。`;
    }
    case "trace-without-file":
      return "状態の記録だけが残り、本体のファイルが見つかりません。「この警告を消す方法を見る」で、消せるかどうか確認できます。";
    case "invalid-local":
      return "端末側の記録の形が壊れていて読み取れません。保存先の記録は変更していません。「この警告を消す方法を見る」で、消せるかどうか確認できます。";
    case "record-file-unreadable":
      return "保存先のファイルを読み取れません。端末の記録は変更していません。「この警告を消す方法を見る」で、「この記録の保存をやめて、警告を消す」を選べる場合があります。";
    case "record-file-missing":
      return "保存先のファイルが見つかりません。端末の記録は変更していません。「この警告を消す方法を見る」で、「この記録の保存をやめて、警告を消す」を選べる場合があります。";
    case "intent-marker-unreadable":
      return "保存をやめた・そのままにした記録の印を読み取れないため、その意思を確認できません。自動保存は止めたままにしています。下の「詳細な管理」で中身を確認して、その印だけを消せます。消すと、止めていた自動保存が再開する場合があります。記録自体は端末に残っています。";
    case "multiple-copies":
      return "同じ記録が複数のファイルにあります。どのファイルも変更していません。「この警告を消す方法を見る」で、余分なものを選んで消せるかどうか確認できます。";
    case "save-retrying": {
      if (!ref.repeated) return "保存先への保存に失敗し、自動で再試行しています。時間をおいて「もう一度確認する」で確認し直せます。";
      const why = saveHeldReasonText(ref.heldReason);
      return `何度確認しても保存できていないため、今は自動で直せない記録として扱っています。${why ?? ""}「この警告を消す方法を見る」で、「保存をやり直す」か「この記録の保存をやめて、警告を消す」を選べます。`;
    }
    case "read-error":
      return ref.repeated
        ? "何度確認しても保存先のファイルを読めないため、今は自動で直せない記録として扱っています。「この警告を消す方法を見る」で、消せるかどうか確認できます。"
        : "保存先のファイルを一時的に読めませんでした。時間をおいて「もう一度確認する」で確認し直せます。";
    case "read-during-save":
      return ref.repeated
        ? "何度確認しても保存が終わっていない可能性があるため、ファイルの内容を確認できません。保存中かもしれないため、ここからは消せません。保存待ちが解消してから「もう一度確認する」で確認してください。先に「バックアップを作成」で書き出しておくと安心です。"
        : "保存中だったため、ファイルの内容を確認できませんでした。時間をおいて「もう一度確認する」で確認し直せます。";
    case "record-changed":
      return ref.repeated
        ? "何度確認しても、確認している間に記録が変わっています。「この警告を消す方法を見る」で、「この記録の保存をやめて、警告を消す」を選べる場合があります。記録が変わり続けている場合は、少し待ってから確認してください。"
        : "確認している間に記録が変わりました。「もう一度確認する」で確認し直せます。";
    default:
      return "データは変更せず、そのまま残しています。";
  }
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
