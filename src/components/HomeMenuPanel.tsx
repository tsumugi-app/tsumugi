"use client";

/**
 * 管理と確認の場所（2026-12-24 オーナー決定）：ホーム右上の、丸い透かしの中に
 * 三本線が入った静かなボタンから開く。あなたについて・マイルール・これからの予定を
 * まとめて見られる。マイルールのボタン自体はホームにそのまま残り、ここは
 * 管理と確認だけ。設定にはAPIキー・保存先・データ等の裏側だけが残る。
 * あなたについて・マイルールの中身は既存パネル（ProfileWillPanel / PreferenceRulesPanel）の
 * embedded 表示を再利用し、重複実装しない。
 * スクロール構造は SettingsPanel と同じ（見出し行を固定し、本体を画面全幅の
 * スクロール領域にする）。
 *
 * 新デザイン：ドロワーは項目リスト（あなたについて／マイルール／予定）で、
 * タップでそれぞれのページへ遷移する。縦積み1画面にしない。設定と
 * カレンダーは下部バーにあるためドロワーには置かない（2027-01-01
 * オーナー決定）。マイルール行は管理ページ（止める／再開／消す）を開く。
 * ホームの起動ボタンは有効なマイルールだけなので、止めたマイルールへ届く
 * 経路をここに残す（PR #197レビュー）。旧デザインは従来の縦積みのまま。
 */
import { useEffect, useState } from "react";
import { PanelCloseButton } from "@/components/PanelCloseButton";
import { PreferenceRulesPanel } from "./PreferenceRulesPanel";
import { ProfileWillPanel } from "./ProfileWillPanel";
import { ScheduleSection } from "./ScheduleSection";

type WaPage = "menu" | "premise" | "rules" | "schedule";

export function HomeMenuPanel({
  onClose,
  onHome,
  onOpenCalendar,
}: {
  onClose: () => void;
  onHome?: () => void;
  /** 下部バー統一：各ページの下部バー「カレンダー」（表示遷移のみ） */
  onOpenCalendar?: () => void;
}) {
  const [waTheme] = useState(
    () => typeof document !== "undefined" && document.documentElement.dataset.theme !== "old"
  );
  const [waPage, setWaPage] = useState<WaPage>("menu");
  // waドロワーはデモ通りスクリムタップ／Escで閉じる（下部バーなし）
  useEffect(() => {
    if (!waTheme || waPage !== "menu") return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [waTheme, waPage, onClose]);

  if (waTheme) {
    if (waPage === "menu") {
      const rows: { label: string; sub: string; onClick: () => void }[] = [
        { label: "あなたについて", sub: "会話に反映する前提", onClick: () => setWaPage("premise") },
        { label: "マイルール", sub: "止める・再開・消す", onClick: () => setWaPage("rules") },
        { label: "予定", sub: "これからの予定", onClick: () => setWaPage("schedule") },
      ];
      return (
        <div
          className="wa-panel wa-panel-home-menu wa-drawer flex h-dvh flex-col bg-[var(--background)] text-[var(--foreground)]"
          onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
        >
          <div className="wa-drawer-head">
            <p className="wa-drawer-kana">つむぎ</p>
            <p className="wa-drawer-name wa-logo" aria-label="tsumugi"><span aria-hidden="true">tsumug<span className="wa-logo-i">ı<svg className="wa-logo-dot" viewBox="0 0 100 100" aria-hidden="true"><path d="M20 80 C20 40 45 15 85 15 C85 55 60 80 20 80 Z" fill="#2e7d32" /></svg></span></span></p>
          </div>
          <nav className="wa-drawer-rows" aria-label="メニュー">
            {rows.map((row) => (
              <button key={row.label} type="button" className="wa-drawer-row" onClick={row.onClick}>
                <span className="wa-drawer-row-text">
                  <span className="wa-drawer-row-label">{row.label}</span>
                  <span className="wa-drawer-row-sub">{row.sub}</span>
                </span>
                <span aria-hidden="true" className="wa-drawer-chevron">›</span>
              </button>
            ))}
          </nav>
          <PanelCloseButton onClick={onClose} onHome={onHome} onCalendar={onOpenCalendar} label="メニュー" />
        </div>
      );
    }
    const pageTitle = waPage === "premise" ? "あなたについて" : waPage === "rules" ? "マイルール" : "予定";
    return (
      <div className="wa-panel wa-panel-home-menu wa-menu-page flex h-dvh flex-col bg-[var(--background)] text-[var(--foreground)]">
        <div className="wa-panel-head mx-auto flex w-full max-w-md shrink-0 items-center justify-between px-5 pt-8 pb-4">
          <p className="wa-menu-page-title text-lg text-stone-800 dark:text-stone-100">
            {pageTitle}
          </p>
        </div>
        <div className="wa-panel-scroll flex-1 overflow-y-auto px-5 pb-8">
          <div className="wa-panel-inner mx-auto flex w-full max-w-md flex-col gap-8">
            {waPage === "premise" ? (
              <ProfileWillPanel embedded />
            ) : waPage === "rules" ? (
              <PreferenceRulesPanel embedded />
            ) : (
              <ScheduleSection />
            )}
          </div>
        </div>
        <PanelCloseButton onClick={onClose} onHome={onHome} onCalendar={onOpenCalendar} label={pageTitle} />
      </div>
    );
  }

  return (
    <div className="wa-panel wa-panel-home-menu flex h-dvh flex-col bg-[var(--background)] text-[var(--foreground)]">
      <div className="wa-panel-head mx-auto flex w-full max-w-md shrink-0 items-center justify-between px-5 pt-8 pb-4">
        <p className="text-lg text-stone-800 dark:text-stone-100">あなたについて・マイルール・予定</p>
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
      <PanelCloseButton onClick={onClose} onHome={onHome} onCalendar={onOpenCalendar} label="あなたについて・マイルール・予定" />
    </div>
  );
}
