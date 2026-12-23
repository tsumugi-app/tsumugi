"use client";

/**
 * Personal Profile の前提と、本人の意思の管理（設定の入口行から開く独立画面）。
 * - 現在の前提（本人が会話や「書き留める」で述べた事実）の一覧と、「個人の前提として使わない」（利用拒否）の登録、
 *   および前提そのものの削除（claim の物理除去＋撤回の意思記録で再形成でも復活させない）。
 * - 意思記録の一覧と、解除（再許可）・記録自体の削除。
 * 利用拒否は前提として使わないだけで、会話記録そのものは消えない。その範囲を文面でも明示する。
 *
 * 以前は設定画面の1セクションとして長いスクロールの中に埋め込まれていたが、前提・意思の記録が
 * 増えるほど設定が下に伸び続けるため、独立した画面に分けた（UI修正 2026-12-04）。前提・意思の
 * ロジック自体は従来どおりで、置き場所だけが変わっている。
 * スクロール構造は SettingsPanel / ImportPanel と同じ（見出し行を固定し、本体を画面全幅の
 * スクロール領域にする）。ApiKeySetupと同じく設定の上に重ねて表示され、閉じると設定へ戻る
 * （開閉状態はChatScreen.tsx側が持ち、ここはonCloseを受け取るだけ）。
 */
import { PanelCloseButton } from "@/components/PanelCloseButton";
import { useCallback, useEffect, useState } from "react";
import { loadUsableMemoryPool } from "@/lib/noteMemoryPool";
import { computeProfileFacts, type ProfileFact } from "@/lib/profile";
import { deleteProfileFact } from "@/lib/profileDeleteDevice";
import { categoryCurrentEndedAt, endedCategoryCurrentMarker, filterClaimsWithWillPlan, prepareWillApplication, type ProfileWillRecord } from "@/lib/profileWill";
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
  "refuse-use": "個人の前提として使わない",
  retract: "撤回",
  "refuse-delivery": "過去の記録の配送を止める",
};

export function ProfileWillPanel({ onClose, onHome }: { onClose: () => void; onHome?: () => void }) {
  const [facts, setFacts] = useState<ProfileFact[]>([]);
  const [records, setRecords] = useState<ProfileWillRecord[]>([]);
  const [willState, setWillState] = useState<WillReadState | null>(null);
  const [loaded, setLoaded] = useState(false);

  const reload = useCallback(async () => {
    try {
      // 表示は利用可能なプールから（利用停止中のメモ由来 Memory の前提を出さない）
      const [memories, will, state] = await Promise.all([loadUsableMemoryPool(), loadProfileWillRecords(), loadProfileWillState()]);
      setWillState(state);
      const allClaims = memories.flatMap((m) => m.profileClaims ?? []);
      // 代表割り当てと記録の対象範囲は全体で一度だけ計算し、Memory ごとの絞り込みに使い回す（Issue #77）
      const willPlan = will.length > 0 ? prepareWillApplication(will, allClaims) : null;
      const filtered = willPlan ? memories.map((m) => ({ ...m, profileClaims: filterClaimsWithWillPlan(m.profileClaims ?? [], willPlan) })) : memories;
      // 意思が読めない間は前提を表示しない（過去文脈の停止と表示を一致させる）
      const willUnreadable = state.status === "unreadable" || state.status === "partially-unreadable";
      setFacts(willUnreadable ? [] : computeProfileFacts(filtered, { categoryCurrentEndedAt: categoryCurrentEndedAt(will) }).filter((f) => f.status === "current" || f.status === "planned"));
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

  const refuseUse = async (fact: ProfileFact) => {
    // 削除と同じく世代確認付き共有ロックの中で記録する（古いタブの操作を切り替え先へ届けない）
    await withVaultWorldRead(() =>
      addProfileWillRecord({
        kind: "refuse-use",
        slot: fact.slot,
        category: fact.category,
        // 照合の断片は値まで。前提の文そのものは意思の記録に複写しない。
        anchorTerms: [fact.value].filter((x): x is string => typeof x === "string" && x.length > 0),
        // 現在値だった住まい・職業を使わないことにする場合も、置換済みの旧値が
        // 現在値へ戻らないよう終了履歴を残す（解除すれば現在値がそのまま戻る）。
        endedCategoryCurrentAt: endedCategoryCurrentMarker(fact, new Date().toISOString()),
      })
    ).catch((error: unknown) => {
      alertIfStaleVaultTab(error);
    });
    void reload();
  };

  // 前提を消す：撤回（retract）の意思記録を先に残し（再形成・復元でも復活させない）、
  // そのうえで根拠 claim を全 Memory から物理的に取り除いて保存先へ書き戻す。
  // 「使わない」（refuse-use）とは別操作で、こちらは前提そのものを無くす。
  const deleteFact = async (fact: ProfileFact) => {
    const label = fact.status === "planned" ? `予定：${fact.statement}` : fact.statement;
    if (!window.confirm(`「${label}」を前提から消します。\n\n会話やメモの記録そのものは消えませんが、この事実は前提として再び作られなくなります。よろしいですか？`)) return;
    try {
      await deleteProfileFact(fact);
    } catch (error) {
      // 世代不一致で止まった場合はその旨を伝える。それ以外の失敗は、意思記録が
      // 残っていれば前提としては出ない（表示は reload で実態に合わせる）
      alertIfStaleVaultTab(error);
    }
    void reload();
  };

  const active = records.filter((r) => r.status === "active");

  return (
    <div className="flex h-dvh flex-col bg-[var(--background)] text-[var(--foreground)]">
      <div className="mx-auto flex w-full max-w-md shrink-0 items-center justify-between px-5 pt-8 pb-4">
        <p className="text-lg text-stone-800 dark:text-stone-100">前提と記憶の意思</p>
      </div>
      <div className="flex-1 overflow-y-auto px-5 pb-8">
        <div className="mx-auto flex w-full max-w-md flex-col gap-3">
          <p className="text-xs leading-relaxed text-stone-500 dark:text-stone-400">
            前提は、会話や「書き留める」であなた自身が述べた事実です。「個人の前提として使わない」にすると、その事実は今後の会話で前提としては使われなくなります。「消す」と、前提そのものが無くなり、再び作られることもありません。
            会話の記録そのものや、通常の記憶の検索、人物・経緯の情報からは触れられることがあります。その会話の記録を削除すると、その会話と、そこから作られた記憶・前提は消えます。ただし、別の会話で触れた同じ話題、この意思の記録そのもの、問題が起きたときのために保管されている版までは消えません。
          </p>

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
            <div key={`${fact.slot}:${fact.status}:${fact.statement}`} className="flex items-center justify-between gap-2">
              <span className="text-sm text-stone-700 dark:text-stone-300">
                {fact.status === "planned" ? `予定：${fact.statement}` : fact.statement}
              </span>
              <span className="flex shrink-0 gap-2">
                <button
                  className="shrink-0 rounded-full border border-stone-400/60 px-3 py-1 text-xs text-stone-600 dark:text-stone-300"
                  onClick={() => void refuseUse(fact)}
                >
                  個人の前提として使わない
                </button>
                <button
                  className="shrink-0 rounded-full border border-stone-400/60 px-3 py-1 text-xs text-stone-600 dark:text-stone-300"
                  onClick={() => void deleteFact(fact)}
                >
                  消す
                </button>
              </span>
            </div>
          ))}

          {active.length > 0 && (
            <div className="flex flex-col gap-2 pt-2">
              <p className="text-xs text-stone-500 dark:text-stone-400">あなたの意思の記録</p>
              {active.map((record) => (
                <div key={record.id} className="flex items-center justify-between gap-2">
                  <span className="text-xs text-stone-600 dark:text-stone-300">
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
      </div>
      <PanelCloseButton onClick={onClose} onHome={onHome} />
    </div>
  );
}
