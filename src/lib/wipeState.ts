/**
 * 「この端末のTsumugiデータを完全に削除」の、durable wipe marker（個人データを含まない）。
 *
 * markerは`localStorage`の1キーだけ。値は開始時刻とバージョンのみで、会話・記憶・APIキー等は一切含まない。
 * markerがある間は「削除が完了していない」ことを意味し、次回起動時（他のどの処理よりも先に、
 * `WipeGate`が）削除を再開する。IndexedDB/OPFSが消えても、markerは全ての検証に通った後で最後に消す。
 *
 * このファイルは他のモジュールをimportしない（db.ts・vault.tsから安全に使うため）。
 * 「削除が始まった後に、遅れて動く古い処理（Capture/Connect/Reflection/revisitPrompt/会話保存/
 * Vault書き込み等）がIndexedDB・OPFSへ書き戻す」ことを構造的に防ぐため、db.tsの接続入口
 * （`getDB`）とvault.tsの書き込みqueue入口（`enqueueVaultWrite`）が`isWipePending()`を毎回確認する。
 *
 * 読み取り不能（localStorageへのアクセス自体が例外になる環境）は「markerなし」とは扱わない
 * （第1段階・残存判断点）：全削除の意思が確定しているかどうか分からない状態で書き込みを
 * 再開すると、本人の全削除を競合で無効化し得るため、状態不明の間は既存の共通ガードが
 * そのまま止まる側に倒す。回復は、ブラウザの保存設定でこのサイトのlocalStorageを
 * 読めるようにして開き直すこと（`WipeGate`が起動時に案内する）。localStorage自体が
 * 存在しない非ブラウザ実行環境（Nodeテスト等）ではmarkerも存在し得ないため「なし」。
 */

export const WIPE_MARKER_KEY = "tsumugi:wipe:v1";

/** 全削除markerの状態。不在と読み取り不能を混同しない。 */
export type WipeMarkerState = "pending" | "absent" | "unreadable";

/**
 * 全削除marker判定の唯一の入口。引数なしではこのタブのlocalStorageを読み、
 * `storage`を渡した場合はその保存先を読む（全削除の実行側が、注入された
 * 保存先に対しても同じ判定を使うため）。読み取りが例外になる場合は
 * 「不在」ではなく`unreadable`を返す——不在として扱う入口は残さない。
 */
export function wipeMarkerState(storage?: { getItem(key: string): string | null }): WipeMarkerState {
  try {
    if (!storage && typeof localStorage === "undefined") return "absent";
    return (storage ?? localStorage).getItem(WIPE_MARKER_KEY) !== null ? "pending" : "absent";
  } catch {
    return "unreadable";
  }
}

export class WipeInProgressError extends Error {
  constructor(message?: string) {
    super(message ?? (wipeMarkerState() === "unreadable"
      ? "全削除の状態を確認できないため、保存を止めています。ブラウザの保存設定を確認して、アプリを開き直してください。"
      : "この端末のデータを削除しています。"));
    this.name = "WipeInProgressError";
  }
}

/**
 * 削除が開始済み（または未完了）か。読み取り不能も「開始済みかもしれない」として
 * trueを返し、既存の共通書き込みガード（getDB・保存ロック・キュー・投影・直接書き手
 * ゲート）をすべて止める側に倒す。個別の例外や二重判定は増やさない。
 */
export function isWipePending(): boolean {
  return wipeMarkerState() !== "absent";
}
