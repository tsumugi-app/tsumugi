"use client";

/**
 * Personal Profile の前提と、本人の意思の管理（ホーム右上の丸いボタンから開く
 * 管理・確認の場所 HomeMenuPanel の中。単体でも開ける）。
 * - 現在の前提（本人が会話や「書き留める」で述べた事実）の一覧と、反映する／しないの
 *   スイッチ（2026-12-23 オーナー決定：前提の「消す」は無く、スイッチのみ。反映しない
 *   前提はパネル下部に静かに並び、そこから反映に戻せる）。
 * - 意思記録の一覧と、解除（再許可）・記録自体の削除。
 * 反映しないことは前提として使わないだけで、会話記録そのものは消えない。その範囲を文面でも明示する。
 *
 * 以前は設定画面の1セクションとして長いスクロールの中に埋め込まれていたが、前提・意思の記録が
 * 増えるほど設定が下に伸び続けるため、独立した画面に分けた（UI修正 2026-12-04）。前提・意思の
 * ロジック自体は従来どおりで、置き場所だけが変わっている。
 * スクロール構造は SettingsPanel / ImportPanel と同じ（見出し行を固定し、本体を画面全幅の
 * スクロール領域にする）。embedded のときは見出し・閉じるボタンを持たず、
 * HomeMenuPanel の1セクションとして中身だけを出す（重複実装しない）。
 */
import { PanelCloseButton } from "@/components/PanelCloseButton";
import { useCallback, useEffect, useState } from "react";
import { loadUsableMemoryPool } from "@/lib/noteMemoryPool";
import type { ProfileFact } from "@/lib/profile";
import { endedCategoryCurrentMarker, profilePanelFacts, type ProfilePanelFacts, type ProfileWillRecord } from "@/lib/profileWill";
import { addProfileWillRecord, loadProfileWillRecords, loadProfileWillState, releaseProfileWillRecord, removeProfileWillRecord } from "@/lib/profileWillDevice";
import { withVaultWorldRead } from "@/lib/vaultWorldLock";
import type { WillReadState } from "@/lib/willDelivery";

/** 別タブで保存先が切り替わっていた場合の操作中止を、黙って握りつぶさず伝える。 */
function alertIfStaleVaultTab(error: unknown): boolean {
  if (error instanceof Error && (error.name === "StaleVaultTabError" || error.name === "IncompleteVaultWorldError")) {
    window.alert("保存先が別のタブで切り替わっているため、操作を中止しました。画面を再読み込みして、内容を確認してから操作してください。");
    return true;
  }
  return false;
}

const KIND_LABEL: Record<ProfileWillRecord["kind"], string> = {
  "refuse-profile": "個人の前提として保存しない",
  "refuse-use": "前提として反映しない",
  retract: "撤回",
  "refuse-delivery": "過去の記録の配送を止める",
};

export function ProfileWillPanel({ onClose, onHome, embedded = false }: { onClose?: () => void; onHome?: () => void; embedded?: boolean }) {
  const [facts, setFacts] = useState<ProfileFact[]>([]);
  const [offFacts, setOffFacts] = useState<ProfilePanelFacts["notReflected"]>([]);
  const [records, setRecords] = useState<ProfileWillRecord[]>([]);
  const [willState, setWillState] = useState<WillReadState | null>(null);
  const [loaded, setLoaded] = useState(false);

  const reload = useCallback(async () => {
    try {
      // 表示は利用可能なプールから（利用停止中のメモ由来 Memory の前提を出さない）
      const [memories, will, state] = await Promise.all([loadUsableMemoryPool(), loadProfileWillRecords(), loadProfileWillState()]);
      setWillState(state);
      // 意思が読めない間は前提を表示しない（過去文脈の停止と表示を一致させる）
      const willUnreadable = state.status === "unreadable" || state.status === "partially-unreadable";
      const panel = willUnreadable ? { reflected: [], notReflected: [] } : profilePanelFacts(memories, will);
      setFacts(panel.reflected);
      setOffFacts(panel.notReflected);
      setRecords(will);
    } catch {
      // 読めない場合は空のまま（この画面自体は止めない）
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const reflectOff = async (fact: ProfileFact) => {
    // 世代確認付き共有ロックの中で記録する（古いタブの操作を切り替え先へ届けない）
    await withVaultWorldRead(() =>
      addProfileWillRecord({
        kind: "refuse-use",
        slot: fact.slot,
        category: fact.category,
        // 照合の断片は値まで。前提の文そのものは意思の記録に複写しない。
        anchorTerms: [fact.value].filter((x): x is string => typeof x === "string" && x.length > 0),
        // 現在値だった住まい・職業を反映しないことにする場合も、置換済みの旧値が
        // 現在値へ戻らないよう終了履歴を残す（解除すれば現在値がそのまま戻る）。
        ...endedCategoryCurrentMarker(fact, new Date().toISOString()),
      })
    ).catch((error: unknown) => {
      alertIfStaleVaultTab(error);
    });
    void reload();
  };

  // 反映に戻す：その前提を外している refuse-use 記録を解除する（記録は残り、解除として残る）。
  const reflectOn = async (recordIds: string[]) => {
    await withVaultWorldRead(async () => {
      for (const id of recordIds) await releaseProfileWillRecord(id);
    }).catch((error: unknown) => {
      alertIfStaleVaultTab(error);
    });
    void reload();
  };

  // 反映していない前提として下部に出ている refuse-use 記録は、意思記録の一覧では重ねて出さない
  // （戻す入口は下部一覧のスイッチ）。前提に対応しない記録は一覧に残し、解除できるようにする。
  const representedRecordIds = new Set(offFacts.flatMap((o) => o.recordIds));
  const active = records.filter((r) => r.status === "active" && !representedRecordIds.has(r.id));

  const content = (
        <div className="flex flex-col gap-3">
          <p className="wa-hide text-xs leading-relaxed text-stone-500 dark:text-stone-400">
            前提は、会話や「書き留める」であなた自身が述べた事実です。「反映しない」にすると、その事実は今後の会話で前提としては使われなくなります。記録自体は残り、下の「反映していない前提」からいつでも反映に戻せます。
            会話の記録そのものや、通常の記憶の検索、人物・経緯の情報からは触れられることがあります。その会話の記録を削除すると、その会話と、そこから作られた記憶・前提は消えます。ただし、別の会話で触れた同じ話題、この意思の記録そのもの、問題が起きたときのために保管されている版までは消えません。
          </p>
          {/* wa試行テーマ：説明は短く、全文は「詳しく」で開く（意味は変えない） */}
          <div className="wa-only wa-premise-desc">
            <p>あなた自身が述べた事実です。切ると、今後の会話で前提として使われなくなります。記録は残り、いつでも戻せます。</p>
            <details className="wa-premise-details">
              <summary>詳しく</summary>
              <p>
                前提は、会話や「書き留める」であなた自身が述べた事実です。切ると、その事実は今後の会話で前提としては使われなくなります。記録自体は残り、下の「反映していない前提」からいつでも反映に戻せます。
                会話の記録そのものや、通常の記憶の検索、人物・経緯の情報からは触れられることがあります。その会話の記録を削除すると、その会話と、そこから作られた記憶・前提は消えます。ただし、別の会話で触れた同じ話題、この意思の記録そのもの、問題が起きたときのために保管されている版までは消えません。
              </p>
            </details>
          </div>

          {willState?.status === "unreadable" && (
            <p className="text-xs leading-relaxed text-stone-600 dark:text-stone-300">
              意思の記録が読み取れないため、過去の記録は会話に使われていません。記録は削除も上書きもされていません。保存先を再接続すると読み直されます。直らない場合は、保存先の状態をご確認ください。
            </p>
          )}
          {willState?.status === "partially-unreadable" && (
            <p className="text-xs leading-relaxed text-stone-600 dark:text-stone-300">
              意思の記録の一部（{willState.droppedCount}件）が読み取れないため、過去の記録は会話に使われていません。記録は削除も上書きもされていません。保存先を再接続すると読み直されます。
            </p>
          )}
          {loaded && facts.length === 0 && willState?.status !== "unreadable" && willState?.status !== "partially-unreadable" && <p className="text-xs text-stone-400 dark:text-stone-500">現在の前提はありません。</p>}
          {facts.map((fact) => (
            <div key={`${fact.slot}:${fact.status}:${fact.statement}`} className="wa-premise-row flex items-center justify-between gap-2">
              <span className="wa-premise-statement text-sm text-stone-700 dark:text-stone-300">
                {fact.status === "planned" ? `予定：${fact.statement}` : fact.statement}
              </span>
              <button
                className="wa-premise-toggle shrink-0 rounded-full border border-stone-400/60 px-3 py-1 text-xs text-stone-600 dark:text-stone-300"
                aria-pressed={true}
                aria-label={`${fact.statement}を反映しない`}
                onClick={() => void reflectOff(fact)}
              >
                <span className="wa-hide">反映しない</span>
                <span aria-hidden="true" className="wa-only wa-toggle-knob" />
              </button>
            </div>
          ))}

          {offFacts.length > 0 && (
            <div className="flex flex-col gap-2 pt-2">
              <p className="wa-premise-subhead text-xs text-stone-500 dark:text-stone-400">反映していない前提</p>
              {offFacts.map(({ fact, recordIds }) => (
                <div key={`${fact.slot}:${fact.status}:${fact.statement}`} className="wa-premise-row wa-premise-row-off flex items-center justify-between gap-2">
                  <span className="wa-premise-statement text-sm text-stone-400 dark:text-stone-500">
                    {fact.status === "planned" ? `予定：${fact.statement}` : fact.statement}
                  </span>
                  <button
                    className="wa-premise-toggle wa-premise-toggle-off shrink-0 rounded-full border border-stone-400/60 px-3 py-1 text-xs text-stone-600 dark:text-stone-300"
                    aria-pressed={false}
                    aria-label={`${fact.statement}を反映する`}
                    onClick={() => void reflectOn(recordIds)}
                  >
                    <span className="wa-hide">反映する</span>
                    <span aria-hidden="true" className="wa-only wa-toggle-knob" />
                  </button>
                </div>
              ))}
            </div>
          )}

          {active.length > 0 && (
            <div className="flex flex-col gap-2 pt-2">
              <p className="wa-premise-subhead text-xs text-stone-500 dark:text-stone-400">あなたの意思の記録</p>
              {active.map((record) => (
                <div key={record.id} className="wa-premise-row flex items-center justify-between gap-2">
                  <span className="wa-premise-statement text-xs text-stone-600 dark:text-stone-300">
                    {KIND_LABEL[record.kind]}{record.kind === "refuse-delivery" ? "" : `：${record.anchorTerms[0] ?? record.slot ?? ""}`}
                  </span>
                  <span className="flex shrink-0 gap-2">
                    <button
                      className="rounded-full border border-stone-400/60 px-3 py-1 text-xs text-stone-600 dark:text-stone-300"
                      onClick={() => void releaseProfileWillRecord(record.id).then(reload)}
                    >
                      解除する
                    </button>
                    <button
                      className="rounded-full border border-stone-400/60 px-3 py-1 text-xs text-stone-600 dark:text-stone-300"
                      onClick={() => void removeProfileWillRecord(record.id).then(reload)}
                    >
                      記録を消す
                    </button>
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
  );

  if (embedded) {
    return (
      <section className="flex flex-col gap-3">
        <p className="wa-premise-heading text-sm text-stone-500 dark:text-stone-400">前提と記憶の意思</p>
        {content}
      </section>
    );
  }
  return (
    <div className="wa-panel flex h-dvh flex-col bg-[var(--background)] text-[var(--foreground)]">
      <div className="mx-auto flex w-full max-w-md shrink-0 items-center justify-between px-5 pt-8 pb-4">
        <p className="text-lg text-stone-800 dark:text-stone-100">前提と記憶の意思</p>
      </div>
      <div className="flex-1 overflow-y-auto px-5 pb-8">
        <div className="mx-auto w-full max-w-md">{content}</div>
      </div>
      <PanelCloseButton onClick={() => onClose?.()} onHome={onHome} label="前提と意思" />
    </div>
  );
}
