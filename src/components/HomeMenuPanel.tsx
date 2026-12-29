"use client";

/**
 * 管理と確認の場所（2026-12-24 オーナー決定）：ホーム右上の、丸い透かしの中に
 * 三本線が入った静かなボタンから開く。前提・希望ルール・これからの予定を
 * まとめて見られる。ルールのボタン自体はホームにそのまま残り、ここは
 * 管理と確認だけ。設定にはAPIキー・保存先・データ等の裏側だけが残る。
 * 前提・ルールの中身は既存パネル（ProfileWillPanel / PreferenceRulesPanel）の
 * embedded 表示を再利用し、重複実装しない。
 * スクロール構造は SettingsPanel と同じ（見出し行を固定し、本体を画面全幅の
 * スクロール領域にする）。
 */
import { PanelCloseButton } from "@/components/PanelCloseButton";
import { PreferenceRulesPanel } from "./PreferenceRulesPanel";
import { ProfileWillPanel } from "./ProfileWillPanel";
import { ScheduleSection } from "./ScheduleSection";

export function HomeMenuPanel({ onClose, onHome }: { onClose: () => void; onHome?: () => void }) {
  return (
    <div className="wa-panel wa-panel-home-menu flex h-dvh flex-col bg-[var(--background)] text-[var(--foreground)]">
      <div className="wa-panel-head mx-auto flex w-full max-w-md shrink-0 items-center justify-between px-5 pt-8 pb-4">
        <p className="text-lg text-stone-800 dark:text-stone-100">前提・ルール・予定</p>
      </div>
      <div className="wa-panel-scroll flex-1 overflow-y-auto px-5 pb-8">
        <div className="wa-panel-inner mx-auto flex w-full max-w-md flex-col gap-8">
          <ProfileWillPanel embedded />
          <div className="border-t border-black/5 pt-6 dark:border-white/10">
            <PreferenceRulesPanel embedded />
          </div>
          <div className="border-t border-black/5 pt-6 dark:border-white/10">
            <ScheduleSection />
          </div>
        </div>
      </div>
      <PanelCloseButton onClick={onClose} onHome={onHome} label="前提・ルール・予定" />
    </div>
  );
}
