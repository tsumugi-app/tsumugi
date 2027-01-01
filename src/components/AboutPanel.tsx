"use client";

/**
 * 「Tsumugiについて」（オーナー指示 2026-12-18、文面は2027-01-01確定案）。
 * 起動画面の木とロゴの下の小さなリンクから開く。初めての人が1ページで
 * 読める形にする。文面の正本は lib/appCapabilities.ts（自己説明資料と共通）。
 * 開閉状態はChatScreen側、ここはonClose/onHomeを受けるだけ（既存パネルと同じ流儀）。
 *
 * 新デザインではタグラインを大きく、見出しに強弱をつける。確定案の文面は
 * 短いので、畳まず全文をそのまま表示する。
 */
import { PanelCloseButton } from "@/components/PanelCloseButton";
import { CAPABILITIES_SUMMARY, type CapabilitiesSection } from "@/lib/appCapabilities";

function SectionBody({ section }: { section: CapabilitiesSection }) {
  return (
    <p className="wa-about-body text-sm leading-relaxed whitespace-pre-line text-stone-600 dark:text-stone-300">
      {section.body}
    </p>
  );
}

export default function AboutPanel({
  onClose,
  onHome,
  onCalendar,
}: {
  onClose: () => void;
  onHome?: () => void;
  /** カレンダーへ行く（waの下部バー中央。この画面は閉じずに重ねて開く） */
  onCalendar?: () => void;
}) {
  const [tagline, ...leadRest] = CAPABILITIES_SUMMARY.lead.split("。");
  return (
    <div className="wa-panel wa-panel-about flex h-dvh flex-col bg-[var(--background)] text-[var(--foreground)]" data-testid="about-panel">
      <div className="wa-panel-head mx-auto flex w-full max-w-md shrink-0 flex-col px-5 pt-8 pb-4">
        <p className="text-lg text-stone-800 dark:text-stone-100">Tsumugiについて</p>
        <p className="wa-about-subtitle pt-1 text-xs text-stone-500 dark:text-stone-400">ベータ版のご案内</p>
      </div>
      <div className="wa-panel-scroll flex-1 overflow-y-auto px-5 pb-8">
        <div className="wa-panel-inner mx-auto flex w-full max-w-md flex-col gap-5">
          {/* 新デザインではタグラインを大きく置く（文面は同じ）。 */}
          <div className="wa-only wa-about-lead">
            <p className="wa-about-tagline">{tagline}。</p>
            <p className="wa-about-lead-rest">{leadRest.join("。")}</p>
          </div>
          <p className="wa-hide text-sm leading-relaxed text-stone-700 dark:text-stone-200">
            {CAPABILITIES_SUMMARY.lead}
          </p>
          {CAPABILITIES_SUMMARY.sections.map((section) => (
            <section key={section.heading} className="wa-about-section">
              <h2 className="wa-about-heading pb-1 text-sm font-medium text-stone-800 dark:text-stone-100">
                {section.heading}
              </h2>
              <SectionBody section={section} />
              {section.subsections && (
                <div className="wa-about-subsections mt-3 flex flex-col gap-3 border-l border-stone-200 pl-4 dark:border-stone-700">
                  {section.subsections.map((subsection) => (
                    <section key={subsection.heading} className="wa-about-subsection">
                      <h3 className="wa-about-subheading pb-1 text-sm font-medium text-stone-800 dark:text-stone-100">
                        {subsection.heading}
                      </h3>
                      <SectionBody section={subsection} />
                    </section>
                  ))}
                </div>
              )}
            </section>
          ))}
        </div>
      </div>
      <PanelCloseButton onClick={onClose} onHome={onHome} onCalendar={onCalendar} label="Tsumugiについて" />
    </div>
  );
}
