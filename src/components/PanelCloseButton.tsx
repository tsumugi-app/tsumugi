/**
 * パネルを閉じる「×」ボタン（オーナー決定 2026-12-17、スマホ実機確認）。
 *
 * 閉じる操作は全パネルで右下の「×」記号に統一する。下部ナビ（左ホーム、
 * 中央に履歴・＋・設定）の記号とマークを合わせ、右下の空きに置くことで
 * 親指で届く位置にする。タップ領域は44pxを確保し、隣接ボタンと距離を取る。
 *
 * 配置は2形式：
 * - 通常（footer）：パネル下端のバーとして置く。スクロール領域はその上で
 *   終わるため、内容に重ならない。h-dvh のパネルではキーボード表示時に
 *   高さが縮み、ボタンはキーボードの上に残る。
 * - floating：縦中央寄せのパネル（ApiKeySetup・TreePanel）用に、画面下端へ
 *   絶対配置する。親要素に relative が必要。
 */
export function PanelCloseButton({
  onClick,
  testId,
  floating = false,
}: {
  onClick: () => void;
  testId?: string;
  floating?: boolean;
}) {
  return (
    <div
      className={
        floating
          ? "absolute inset-x-0 bottom-0 mx-auto flex w-full max-w-md shrink-0 items-center justify-end px-5 pt-1 pb-[max(1rem,env(safe-area-inset-bottom))]"
          : "mx-auto flex w-full max-w-md shrink-0 items-center justify-end px-5 pt-1 pb-[max(1rem,env(safe-area-inset-bottom))]"
      }
    >
      <button
        type="button"
        aria-label="閉じる"
        data-testid={testId ?? "panel-close"}
        onClick={onClick}
        className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-xl leading-none text-stone-400 transition hover:bg-stone-900/5 hover:text-stone-600 dark:text-stone-500 dark:hover:bg-white/5 dark:hover:text-stone-300"
      >
        <span aria-hidden="true">×</span>
      </button>
    </div>
  );
}
