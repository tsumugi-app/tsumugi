"use client";

/**
 * 「Tsumugiについて」＝ベータ版の説明ページ（オーナー指示 2026-12-18／2026-12-20）。
 * 起動画面の木とロゴの下の小さなリンクから開く。使い方・ベータの形・APIキー・
 * データ所有・既知の制約まで、初めての人が1ページで読める形にする。
 * 文面の正本は lib/appCapabilities.ts（自己説明資料と共通）。
 * 開閉状態はChatScreen側、ここはonClose/onHomeを受けるだけ（既存パネルと同じ流儀）。
 */
import { PanelCloseButton } from "@/components/PanelCloseButton";
import { CAPABILITIES_SUMMARY } from "@/lib/appCapabilities";

export default function AboutPanel({
  onClose,
  onHome,
}: {
  onClose: () => void;
  onHome?: () => void;
}) {
  return (
    <div className="wa-panel wa-panel-about flex h-dvh flex-col bg-[var(--background)] text-[var(--foreground)]" data-testid="about-panel">
      <div className="wa-panel-head mx-auto flex w-full max-w-md shrink-0 flex-col px-5 pt-8 pb-4">
        <p className="text-lg text-stone-800 dark:text-stone-100">Tsumugiについて</p>
        <p className="pt-1 text-xs text-stone-500 dark:text-stone-400">ベータ版のご案内</p>
      </div>
      <div className="wa-panel-scroll flex-1 overflow-y-auto px-5 pb-8">
        <div className="wa-panel-inner mx-auto flex w-full max-w-md flex-col gap-5">
          <p className="text-sm leading-relaxed text-stone-700 dark:text-stone-200">
            {CAPABILITIES_SUMMARY.lead}
          </p>
          {CAPABILITIES_SUMMARY.sections.map((section) => (
            <section key={section.heading}>
              <h2 className="pb-1 text-sm font-medium text-stone-800 dark:text-stone-100">
                {section.heading}
              </h2>
              <p className="text-sm leading-relaxed whitespace-pre-line text-stone-600 dark:text-stone-300">
                {section.body}
              </p>
              {section.subsections && (
                <div className="mt-3 flex flex-col gap-3 border-l border-stone-200 pl-4 dark:border-stone-700">
                  {section.subsections.map((subsection) => (
                    <section key={subsection.heading}>
                      <h3 className="pb-1 text-sm font-medium text-stone-800 dark:text-stone-100">
                        {subsection.heading}
                      </h3>
                      <p className="text-sm leading-relaxed whitespace-pre-line text-stone-600 dark:text-stone-300">
                        {subsection.body}
                      </p>
                    </section>
                  ))}
                </div>
              )}
            </section>
          ))}
        </div>
      </div>
      <PanelCloseButton onClick={onClose} onHome={onHome} label="Tsumugiについて" />
    </div>
  );
}
