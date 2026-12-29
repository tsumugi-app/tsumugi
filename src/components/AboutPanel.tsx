"use client";

/**
 * 「Tsumugiについて」＝ベータ版の説明ページ（オーナー指示 2026-12-18／2026-12-20）。
 * 起動画面の木とロゴの下の小さなリンクから開く。使い方・ベータの形・APIキー・
 * データ所有・既知の制約まで、初めての人が1ページで読める形にする。
 * 文面の正本は lib/appCapabilities.ts（自己説明資料と共通）。
 * 開閉状態はChatScreen側、ここはonClose/onHomeを受けるだけ（既存パネルと同じ流儀）。
 *
 * wa試行テーマ（オーナー指摘 2026-12-29：文字の羅列で見にくい）では、
 * タグラインを大きく、見出し・項目名に強弱をつけ、長い説明は短い一文＋
 * 「詳しく」に畳む。短い一文はwa側の見せ方だけの要約で、全文は同じ文面を
 * 開ける形で残す（ベータの制限・APIキー・フィードバック等を落とさない）。
 * フラグなしは従来どおり全文をそのまま表示する。
 */
import { PanelCloseButton } from "@/components/PanelCloseButton";
import { CAPABILITIES_SUMMARY, type CapabilitiesSection } from "@/lib/appCapabilities";

/** wa表示だけの短い一文（見出しごと）。無い見出しは全文をそのまま出す。 */
const WA_SHORT: Record<string, string> = {
  話す: "日常の出来事や気持ち、相談を自由に話せます。過去の話から関係する記憶を取り出して返します。",
  書き留める: "AIの返答なしで、自由に書き留められます。書いたことは記憶になって、将来の会話につながります。",
  リアルタイム日記: "その場の出来事や気持ちを、一日の中でその都度書き留める入口です。",
  記憶と理解: "最初から分かっているのではなく、話すほど理解が育ちます。AIの推測を事実として扱いません。",
  希望ルール: "明示した希望はルールとして残り、ホームのボタンや場面に合う発言で発動します。通知はしません。",
  "見返す・探す": "過去の会話やメモをカレンダーと履歴で見返し、種類とキーワードで検索できます。",
  調べる: "調べる場面だと判断したときはWeb検索を使い、出典のリンクと一緒に答えることがあります。",
  ベータ版の形: "用意されたキーで無料で試せるのは、累計50ターン・14日間までです。使い切った後は、自分のAPIキーを設定すれば続けられます。",
  自分のAPIキーについて: "自分のAPIキーを使う場合、AIの利用料はAI提供者に直接支払います。キーはこのブラウザの中だけに保存されます。",
  データはあなたのもの: "会話と記憶はあなたの端末側に保存され、運営は保持しません。ベータが終わっても、記録は手元に残ります。",
};

function SectionBody({ section }: { section: CapabilitiesSection }) {
  const short = WA_SHORT[section.heading];
  if (section.heading === "既知の制約") {
    // waでは1行ずつの罫線リストにして読みやすくする（文面は同じ）。
    return (
      <>
        <ul className="wa-only wa-about-list">
          {section.body.split("\n").map((line) => (
            <li key={line}>{line.replace(/^・/, "")}</li>
          ))}
        </ul>
        <p className="wa-hide wa-about-body text-sm leading-relaxed whitespace-pre-line text-stone-600 dark:text-stone-300">
          {section.body}
        </p>
      </>
    );
  }
  if (!short) {
    return (
      <p className="wa-about-body text-sm leading-relaxed whitespace-pre-line text-stone-600 dark:text-stone-300">
        {section.body}
      </p>
    );
  }
  return (
    <>
      <div className="wa-only">
        <p className="wa-about-body">{short}</p>
        <details className="wa-settings-details wa-about-details">
          <summary>詳しく</summary>
          <p className="whitespace-pre-line">{section.body}</p>
        </details>
      </div>
      <p className="wa-hide wa-about-body text-sm leading-relaxed whitespace-pre-line text-stone-600 dark:text-stone-300">
        {section.body}
      </p>
    </>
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
          {/* waではタグラインを大きく置く（文面は同じ）。 */}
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
