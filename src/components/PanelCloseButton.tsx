/**
 * パネル下部の統一ナビゲーションバー（オーナー決定 2026-12-17、スマホ実機確認）。
 *
 * 全画面で下部の並びを統一する：
 * - 左下：ホームボタン（どこからでもホームへ直接戻る）。下部ナビの
 *   ホームアイコンと同じ見た目・サイズ感。
 * - 右下：「×」ボタン（一つ戻る／閉じる）。丸で囲んで目立たせ、
 *   他のアイコンと同じサイズ感にする。
 *
 * 寸法は下部ナビ（ChatScreenのbottom navigation）に揃える：
 * - バー：px-5、下端の余白はスマホで safe-area のみ（下部ナビは
 *   ラッパー pb-2 と行の -mb-2 でボタン下端が画面下端に揃うため、
 *   記号の中心が画面下端から22pxの同じラインに来る）、PC（sm以上）は
 *   下部ナビと同じ pb-4
 * - ボタン：h-11 w-11（タップ領域44px）、rounded-full、石色。
 *   ×は直径28pxの丸囲みの中に text-base（ホームアイコン20pxと釣り合う
 *   大きさ。タップ領域44pxとは分ける）
 *
 * 配置は2形式（見た目は共通）：
 * - 通常（footer）：パネル下端のバーとして置く。スクロール領域はその上で
 *   終わるため、内容に重ならない。h-dvh のパネルではキーボード表示時に
 *   高さが縮み、ボタンはキーボードの上に残る。
 * - floating：縦中央寄せのパネル（HistoryPanel・ApiKeySetup・TreePanel）用に、
 *   画面下端へ絶対配置する。親要素に relative が必要。中央寄せの内容
 *   ボックス下の余白に収まる高さ（44px＋safe-area）で、下部ナビの
 *   ラインに揃える。
 *
 * onHome が渡されない画面（ホームへ戻る意味がない場合）ではホーム
 * ボタンを出さず、×だけを右下に置く。
 */
/**
 * 丸囲みの×（一つ戻る／閉じる）ボタン単体。パネル下部バーと
 * 話す画面の下部ナビで共用し、見た目（直径28px・text-base・枠線）を
 * 一箇所で決める。タップ領域は44px。
 */
export function CircledBackButton({
  onClick,
  testId,
  className = "",
}: {
  onClick: () => void;
  testId?: string;
  /** 配置用の追加クラス（absolute配置など） */
  className?: string;
}) {
  return (
    <button
      type="button"
      aria-label="戻る"
      data-testid={testId ?? "panel-close"}
      onClick={onClick}
      className={
        "wa-close-button flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-stone-500 transition hover:bg-stone-900/5 hover:text-stone-700 dark:text-stone-400 dark:hover:bg-white/5 dark:hover:text-stone-200 " +
        className
      }
    >
      <span
        aria-hidden="true"
        className="wa-close-circle flex h-7 w-7 items-center justify-center rounded-full border border-stone-500/80 text-base leading-none dark:border-stone-400/80"
      >
        ×
      </span>
    </button>
  );
}

export function PanelCloseButton({
  onClick,
  onHome,
  testId,
  floating = false,
  label,
}: {
  /** ×（一つ戻る／閉じる） */
  onClick: () => void;
  /** ホームへ直接戻る。渡されなければホームボタンは出さない */
  onHome?: () => void;
  testId?: string;
  floating?: boolean;
  /** waテーマの下部バー中央に出す画面名（表示のみ） */
  label?: string;
}) {
  return (
    <div
      className={
        (floating ? "absolute inset-x-0 bottom-0 " : "") +
        "wa-subnav mx-auto flex w-full max-w-md shrink-0 items-center justify-between px-5 pb-[env(safe-area-inset-bottom)] sm:pb-4"
      }
    >
      {onHome ? (
        <button
          type="button"
          aria-label="ホームへ戻る"
          data-testid="panel-home"
          onClick={onHome}
          className="wa-subnav-home flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-stone-400 transition hover:bg-stone-900/5 hover:text-stone-600 dark:text-stone-500 dark:hover:bg-white/5 dark:hover:text-stone-300"
        >
          <svg aria-hidden="true" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="M3.5 11 12 4l8.5 7" />
            <path d="M5.5 9.5V20h4.5v-5.5h4V20h4.5V9.5" />
          </svg>
        </button>
      ) : (
        <span aria-hidden="true" className="wa-subnav-home h-11 w-11 shrink-0" />
      )}
      {label && <span aria-hidden="true" className="wa-only wa-subnav-title">{label}</span>}
      <CircledBackButton onClick={onClick} testId={testId} className="wa-subnav-close" />
    </div>
  );
}
