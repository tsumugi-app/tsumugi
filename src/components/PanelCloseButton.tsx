/**
 * パネルを閉じる「×」ボタン（オーナー決定 2026-12-17、スマホ実機確認）。
 *
 * 閉じる操作は全パネルで右下の「×」記号に統一する。下部ナビ（左ホーム、
 * 中央に履歴・＋・設定）と同じ並び・同じサイズ感のバーとして置き、×は
 * その並びの右端（下部ナビで空いている右側）に置く。寸法は下部ナビ
 * （ChatScreenのbottom navigation）に揃える：
 * - バー：px-5、下端の余白はスマホで safe-area のみ（下部ナビは
 *   ラッパー pb-2 と行の -mb-2 でボタン下端が画面下端に揃うため、
 *   記号の中心が画面下端から22pxの同じラインに来る）、PC（sm以上）は
 *   下部ナビと同じ pb-4
 * - ボタン：h-11 min-w-11（PCは h-10）、rounded-full、石色。
 *   記号は text-xl（下部ナビのアイコン20px・＋／⚙のtext-lgと
 *   同じサイズ感。×の字形は小さいため一段上げる）
 *
 * 配置は2形式（見た目は共通）：
 * - 通常（footer）：パネル下端のバーとして置く。スクロール領域はその上で
 *   終わるため、内容に重ならない。h-dvh のパネルではキーボード表示時に
 *   高さが縮み、ボタンはキーボードの上に残る。
 * - floating：縦中央寄せのパネル（HistoryPanel・ApiKeySetup・TreePanel）用に、
 *   画面下端へ絶対配置する。親要素に relative が必要。中央寄せの内容
 *   ボックス下の余白に収まる高さ（44px＋safe-area）で、下部ナビの
 *   ラインに揃える。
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
        (floating ? "absolute inset-x-0 bottom-0 " : "") +
        "mx-auto flex w-full max-w-md shrink-0 items-center justify-end px-5 pb-[env(safe-area-inset-bottom)] sm:pb-4"
      }
    >
      <button
        type="button"
        aria-label="閉じる"
        data-testid={testId ?? "panel-close"}
        onClick={onClick}
        className="flex h-11 min-w-11 shrink-0 items-center justify-center gap-1.5 rounded-full text-stone-400 transition hover:bg-stone-900/5 hover:text-stone-600 dark:text-stone-500 dark:hover:bg-white/5 dark:hover:text-stone-300 sm:h-10 sm:px-3"
      >
        <span aria-hidden="true" className="text-xl leading-none">
          ×
        </span>
      </button>
    </div>
  );
}
