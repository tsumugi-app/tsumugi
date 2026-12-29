"use client";

/**
 * 「書き留める」（入り口再編・単位2・3、2026-12-16 実機確認で改訂）の書く画面。
 * 一覧は置かず、書くことに絞る。見返す・編集・削除はカレンダー／履歴から行う
 * （Memory化失敗時の再試行もカレンダーのメモ詳細に置く）。
 * 開閉状態はChatScreen側、ここはonCloseを受けるだけ（既存パネルと同じ流儀）。
 *
 * 返答・要約・振り返りは表示しない。Memory化（単位3）は、「保存」ボタンか
 * パネルを閉じたときに、保存確定した本文だけを対象に裏側で行う（noteCapture.ts）。
 * 「保存」の後は「保存しました。」を短く表示してから空白の新しいメモになり、
 * 続けて書ける（表示中に書き始めたら即座に新しいメモへ移る）。変更のない開閉では
 * AIを呼ばない。「記憶する」スイッチ（デフォルトでオン）がオフの間は
 * Memory化しない。APIキー未設定・API不可でも保存・編集が成立する。
 *
 * 自動保存（design §2.4）：IDBのみをデバウンス800ms＋最大待ち5秒で書く。書き込みは
 * withVaultWorldRead（共有ロック＋epoch確認）で包み、別タブのVault切替を跨いで旧Vaultの
 * メモが新Vault側へ入らないようにする（saveBlocked propは非同期通知に過ぎず根拠にしない）。
 * あわせて編集開始時の版との一致を保存トランザクション内で確認し（putSourceWithOutboxIfCurrent）、
 * 別タブが先に保存していたら上書きせず、本文を画面に残して「別のメモとして保存」を出す。
 * 内容が保存済みと同一なら書かない（updatedAtも進めない）。保存中に追記された分は
 * 最新本文が保存済みになるまで繰り返して書き、閉じる操作はその完了を待つ。
 * Vault projectionは書くたびには駆動せず、
 * エディタ／パネルを閉じたとき・アイドル20秒・visibilitychange hiddenで最新1件だけ
 * onRequestVaultFlush（ChatScreen側の既存background flush経路）へ依頼する。
 * 空の新規メモは記録を作らない。既存メモを空にして閉じようとしたら、件数表示付きの
 * 削除確認を1回だけ出す（単位4-2。「削除する／編集を続ける」）。空本文では自動保存が
 * 上書きしないため、空のまま強制終了した場合は元の記録が残る。削除はカレンダーの
 * メモ詳細とこの画面からでき、由来Memoryも一緒に削除される（DeleteNoteDialog）。
 */
import { PanelCloseButton } from "@/components/PanelCloseButton";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { getAllSources, putSourceWithOutboxIfCurrent, readNoteInvalidationSnapshot, setNoteMemorize, SourceVersionConflictError } from "@/lib/db";
import { applicableOverlayEntry } from "@/lib/noteInvalidation";
import { IncompleteVaultWorldError, StaleVaultTabError, withVaultWorldRead } from "@/lib/vaultWorldLock";
import {
  createNoteSource,
  isNoteDeletionMarker,
  isNoteMemorizeEnabled,
  isNoteSource,
  normalizeNoteContent,
  updateNoteSource,
  withNoteMemorize,
} from "@/lib/noteSource";
import {
  isNoteReflecting,
  noteCaptureActivityVersion,
  requestNoteCapture,
  subscribeNoteCaptureActivity,
} from "@/lib/noteCapture";
import type { AIProviderName } from "@/lib/ai/types";
import DeleteNoteDialog from "./DeleteNoteDialog";
import { autoResumeNoteDeletions } from "@/lib/deleteFlow";
import { autoResumeNoteCleanupDeletions } from "@/lib/noteCleanup";
import type { MemoryObject, Source } from "@/lib/types";

/** 自動保存のデバウンスと、書き続けてもここまでで一度保存する最大待ち（design §2.4：500ms〜1秒＋上限）。 */
const AUTOSAVE_DEBOUNCE_MS = 800;
const AUTOSAVE_MAX_WAIT_MS = 5_000;
/** Vault projectionを依頼するまでのアイドル時間（design §2.4：10〜30秒）。 */
const VAULT_FLUSH_IDLE_MS = 20_000;
/** 「保存」確定後、空白の新しいメモへ切り替わる前に「保存しました。」を表示する時間。 */
const SAVE_CONFIRMATION_MS = 1_000;

export interface NotePanelProps {
  onClose: () => void;
  /** ホームへ直接戻る（下部バー左下）。閉じるときと同じ保存完了待ち・Captureを経てから呼ぶ */
  onHome?: () => void;
  /**
   * カレンダーへ行く（waの下部バー中央）。この画面は閉じず、カレンダーを上に
   * 重ねて開くため、入力途中の本文はそのまま残り、Captureも走らない。
   * 開く前に未保存分をflushする（自動保存の800ms待ちだと、保存されたメモが
   * カレンダーを開き直すまで表示されないため。PR #200レビュー）。
   * カレンダーの×でこの画面へ戻る。
   */
  onCalendar?: () => void;
  /**
   * カレンダーの上から開かれた場合（メモ詳細「編集する」）。このとき下部バーの
   * カレンダーは、下にあるカレンダーへ戻る操作になるため、×と同じく保存完了
   * 待ち・Captureを経て閉じる。
   */
  calendarUnderneath?: boolean;
  /**
   * カレンダー・履歴のメモ詳細「編集する」から開かれた場合のみ渡される
   * （入り口再編・単位5）。読み込み完了後にそのメモのエディタを開く。
   * 見つからない（削除済み等）場合は空白の新しいメモにする。
   */
  initialNoteId?: string;
  /**
   * 保存を開始してはいけない状態。ChatScreenのisVaultSwitching／crossTabStaleから渡す。
   * "switching"：切替中。入力は受け付け、保存は切替が終わってから自動で進める。
   * "stale"：別タブで保存先が切り替わった古い画面。閲覧のみ（編集・新規作成は止める）。
   */
  saveBlocked?: "switching" | "stale" | null;
  /** Memory作成を送る先のAI名（説明文用）。 */
  aiLabel?: string;
  /** Memory作成の送り先AI（利用者が選んでいるAI）。途中で選択が変われば別のAIへは送らない。 */
  provider?: AIProviderName;
  /** Memory化が着地したときの後処理（Vault flush・Connect・Revisit生成）。パネルを閉じた後でも呼ばれる。 */
  onNoteMemoriesCaptured?: (memories: MemoryObject[]) => void;
  /**
   * Memory化タスクをChatScreenのVault切替drain（pendingMemoryTasksRef）へ登録する。
   * 登録しないと、同一タブでVaultを切り替えた際に旧Vaultのcaptureが待たれず、
   * 切替後の新Vaultに対して読み直し・着地が通ってしまう（Codex P1 on PR #129）。
   */
  onTrackMemoryTask?: <T>(promise: Promise<T>) => Promise<T>;
  /**
   * Vault projectionの駆動依頼。ChatScreen側の既存background flush経路
   * （flushPendingToVaultInBackground：vault world lock・切替中断・stale処理込み）へ委ねる。
   * 保存先未接続なら何も起きない（IDBのoutboxに残り、接続後のflushで反映される）。
   */
  onRequestVaultFlush?: () => void;
}

type SaveState = "idle" | "dirty" | "saving" | "saved" | "error" | "conflict" | "stale";

/** 記録日時の表示（JST）。今年なら「12月15日 16:31」、それ以外は年も付ける。 */
function formatNoteDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const parts = new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? "";
  const thisYear = new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", year: "numeric" }).format(new Date());
  const year = get("year") === thisYear ? "" : `${get("year")}年`;
  return `${year}${get("month")}月${get("day")}日 ${get("hour")}:${get("minute")}`;
}

export default function NotePanel({ onClose, onHome, onCalendar, calendarUnderneath = false, initialNoteId, saveBlocked = null, aiLabel, onNoteMemoriesCaptured, onTrackMemoryTask, onRequestVaultFlush }: NotePanelProps) {
  /** { source: null }＝新規（未保存）、{ source }＝既存メモの編集。常にエディタを表示する。 */
  const [editor, setEditor] = useState<{ source: Source | null }>({ source: null });
  /** 「記憶する」スイッチ（デフォルトでオン）。未保存の新規メモでは画面側の状態として持ち、作成時にSourceへ書く。 */
  const [memorize, setMemorize] = useState(true);
  const [content, setContent] = useState("");
  /**
   * 編集対象（initialNoteId）の初期読み込み中か。読み込み完了前に空のtextareaへ
   * 入力できると、完了時に保存済み本文で無条件に置き換えて入力を失うため、
   * 解決が終わるまで入力・保存・「記憶する」切替を無効にする（PR #128 Codex P2）。
   */
  const [initialLoading, setInitialLoading] = useState(!!initialNoteId);
  const [saveState, setSaveState] = useState<SaveState>("idle");
  /** 直近にMemory形成を開始したメモ。「保存」後の空白メモでも反映中を表示するため保持する。 */
  const [lastCaptureNoteId, setLastCaptureNoteId] = useState<string | null>(null);
  const capturePendingRef = useRef<(trigger: "explicit" | "auto") => void>(() => {});
  /** 「保存」確定後、空白へ切り替わるまでの「保存しました。」表示中か。 */
  const [savedConfirmation, setSavedConfirmation] = useState(false);
  /** 閉じようとして保存できなかったときの案内（保存せずに閉じる導線とセットで出す）。 */
  const [closeBlocked, setCloseBlocked] = useState(false);
  /** 別端末で削除され、本文の扱いが未決定のメモ（削除overlay。単位4-4）。 */
  const [deletedOverlayIds, setDeletedOverlayIds] = useState<ReadonlySet<string>>(new Set());
  const deletedOverlayIdsRef = useRef<ReadonlySet<string>>(new Set());
  /** 削除確認ダイアログ。after は削除確定後に進む先（new=空白の新しいメモ／panel=パネルを閉じる）。 */
  const [deleteDialog, setDeleteDialog] = useState<{ noteId: string; emptied: boolean; after: "new" | "panel" | "home" | "switch" } | null>(null);
  /** 削除確認を経て別メモへの切替を再開するための再実行契機（PR #200レビュー対応）。 */
  const [switchRetry, setSwitchRetry] = useState(0);
  // 反映中状態はパネルを閉じても続くためモジュール側の共有状態を購読する。
  const captureActivityVersion = useSyncExternalStore(subscribeNoteCaptureActivity, noteCaptureActivityVersion, noteCaptureActivityVersion);

  const contentRef = useRef("");
  const initialLoadingRef = useRef(!!initialNoteId);
  /** マウント時に読み込んだ（読み込み中の）initialNoteId。開いたまま別のメモへ
   *  切り替える遷移（下のswitch effect）と区別するために保持する。 */
  const loadedInitialNoteIdRef = useRef(initialNoteId);
  /** エディタ切替の競合対策：後から始めた切替だけを反映する。 */
  const switchRequestRef = useRef(0);
  /** エディタを開いた時点の保存済み本文。閉じるときに変わっていればMemory化の対象にする。 */
  const openedContentRef = useRef("");
  /** 編集中メモの保存済みSource（新規で未保存ならnull）。保存のたびに最新へ差し替える。 */
  const editorSourceRef = useRef<Source | null>(null);
  /** 最後にIDBへ書いた本文（開いた直後はそのメモの本文）。同一内容を書き直さない判定に使う。 */
  const savedContentRef = useRef("");
  const memorizeRef = useRef(true);
  /**
   * 画面で表示している「記憶する」設定のうち、まだSourceへ永続化できていない
   * 希望値（null＝未永続化なし）。新規メモの初回自動保存中に切り替えると、
   * 保存側は切替前の値でSourceを構築済みのため、保存完了後にこの希望値と
   * Sourceを照合してsetNoteMemorizeで反映する（PR #128 Codex P2）。
   * flushSaveの直列化の中で照合するため、保存・閉じる操作は照合完了まで待つ。
   */
  const pendingMemorizeRef = useRef<boolean | null>(null);
  const saveBlockedRef = useRef(saveBlocked);
  const onRequestVaultFlushRef = useRef(onRequestVaultFlush);
  useEffect(() => {
    saveBlockedRef.current = saveBlocked;
    onRequestVaultFlushRef.current = onRequestVaultFlush;
  }, [saveBlocked, onRequestVaultFlush]);
  /** 保存の直列化。連続保存が古いSourceを基に並行して走らないようにする。 */
  const saveChainRef = useRef<Promise<boolean>>(Promise.resolve(true));
  /** IDB書き込みが実行中か。「保存済み」表示を最新本文の保存完了と一致させるために使う。 */
  const saveInFlightRef = useRef(false);
  /** 「保存せずに閉じる」を選んだ後、新しい書き込みを開始しないための印。 */
  const discardRef = useRef(false);
  const autosaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveConfirmationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const savedConfirmationRef = useRef(false);
  /** 「保存」処理の実行中か（連打で二重に走らせない）。 */
  const saveAndStartNewInFlightRef = useRef(false);
  const editorRef = useRef<HTMLTextAreaElement | null>(null);
  const firstDirtyAtRef = useRef<number | null>(null);
  const vaultIdleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** IDBへ書いたが、まだVault projectionを依頼していない分があるか。 */
  const vaultFlushPendingRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // reloadの競合対策：後から始めた読み直しだけを反映する（切替・保存の確定前に
  // 始めた読み直しが後から解決して古い版へ巻き戻さない）。
  const reloadRequestRef = useRef(0);
  const reload = useCallback(async () => {
    const requestId = ++reloadRequestRef.current;
    try {
      const [sources, gate] = await Promise.all([getAllSources(), readNoteInvalidationSnapshot()]);
      if (!mountedRef.current || reloadRequestRef.current !== requestId) return;
      const deletedIds = new Set(sources.filter((s) => applicableOverlayEntry(gate.overlay, gate.vaultId, s.id)?.kind === "deleted").map((s) => s.id));
      deletedOverlayIdsRef.current = deletedIds;
      setDeletedOverlayIds(deletedIds);
      // Capture着地後の再読込では、開いているメモのCapture状態も新しい版へ合わせる
      // （本文が保存済み内容と一致するときだけ。本文編集中の版は上書きしない）。
      const current = editorSourceRef.current;
      if (current) {
        const fresh = sources.find((source) => source.id === current.id);
        // updatedAtが現在の基準版より古い読み直し結果では巻き戻さない
        // （「記憶する」切替の確定直後に、確定前の読み直しが解決した場合等）。
        if (fresh && isNoteSource(fresh) && !isNoteDeletionMarker(fresh) && fresh.content === savedContentRef.current && fresh.updatedAt >= current.updatedAt && fresh !== current) {
          editorSourceRef.current = fresh;
          setEditor({ source: fresh });
          // 未永続化の切替希望が無いときは、表示も保存済みの設定へ揃える
          // （別画面・Capture着地で設定が変わっていた場合に画面だけ古くしない）。
          if (pendingMemorizeRef.current === null) {
            memorizeRef.current = isNoteMemorizeEnabled(fresh);
            setMemorize(memorizeRef.current);
          }
        }
      }
    } catch {
      // 読み直し失敗では画面の本文をそのまま残す（記録には触れていない）
    }
  }, []);

  useEffect(() => {
    if (!initialNoteId) return;
    let cancelled = false;
    void (async () => {
      try {
        const [sources, gate] = await Promise.all([getAllSources(), readNoteInvalidationSnapshot()]);
        if (cancelled) return;
        const deletedIds = new Set(sources.filter((s) => applicableOverlayEntry(gate.overlay, gate.vaultId, s.id)?.kind === "deleted").map((s) => s.id));
        deletedOverlayIdsRef.current = deletedIds;
        setDeletedOverlayIds(deletedIds);
        // 履歴のメモ詳細「編集する」から開かれた場合、そのメモのエディタを開く
        // （単位5。見つからなければ空白の新しいメモのまま）。
        const target = sources.find((note) => note.id === initialNoteId && isNoteSource(note) && !isNoteDeletionMarker(note));
        if (target) {
          discardRef.current = false;
          editorSourceRef.current = target;
          savedContentRef.current = target.content;
          openedContentRef.current = target.content;
          contentRef.current = target.content;
          firstDirtyAtRef.current = null;
          pendingMemorizeRef.current = null;
          memorizeRef.current = isNoteMemorizeEnabled(target);
          setMemorize(memorizeRef.current);
          setContent(target.content);
          setSaveState("saved");
          setCloseBlocked(false);
          setEditor({ source: target });
        }
      } catch {
        // 読み込み失敗時は空白の新しいメモのままにする（記録には触れていない）
      } finally {
        // 対象が見つかった場合も見つからなかった場合も、ここで初めて入力を
        // 受け付ける。読み込み中の入力自体を無効にしているため、保存済み本文の
        // 反映が利用者の入力を上書きすることはない。
        if (!cancelled) {
          initialLoadingRef.current = false;
          setInitialLoading(false);
          if (saveBlockedRef.current !== "stale") {
            requestAnimationFrame(() => editorRef.current?.focus());
          }
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // initialNoteIdはマウント時に一度だけ使う（履歴からの遷移先）。依存に含めると
    // 開いている間にpropが変わった場合に読み直してしまうため意図的に外す。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 確認済みメモ削除の自動再開（単位4-2）。権限が既に許可されている場合だけ進み、
  // 前提が崩れていれば止まって未完了削除の案内に委ねる。完了したら一覧へ反映する。
  useEffect(() => {
    let cancelled = false;
    void autoResumeNoteDeletions().then((r) => {
      if (!cancelled && r.resumed > 0) void reload();
    }).catch(() => { /* stopped safely; the incomplete-deletion UI owns it */ });
    // 確認済み旧世代掃除の自動再開も同じ契機で（単位4-3。静穏条件付き、権限granted時のみ）
    void autoResumeNoteCleanupDeletions().catch(() => { /* held/stopped safely; retried on the next trigger */ });
    return () => { cancelled = true; };
  }, [reload]);

  // Capture の開始・完了通知で保存済み Source と試行記録を再取得する。閉じた後に
  // 開き直したパネルは Capture 前の版を持っているため、再描画だけでは反映済み表示に
  // ならず、編集保存も Capture 状態の変更を競合と判定してしまう。reload() は
  // 編集中の本文を上書きせず、本文が保存済み内容と一致するときだけ基準版を進める。
  const firstActivityRef = useRef(true);
  useEffect(() => {
    if (firstActivityRef.current) {
      firstActivityRef.current = false;
      return;
    }
    void reload();
  }, [captureActivityVersion, reload]);

  const requestVaultFlush = useCallback(() => {
    if (vaultIdleTimerRef.current) {
      clearTimeout(vaultIdleTimerRef.current);
      vaultIdleTimerRef.current = null;
    }
    if (!vaultFlushPendingRef.current) return;
    vaultFlushPendingRef.current = false;
    onRequestVaultFlushRef.current?.();
  }, []);

  const scheduleVaultFlushIdle = useCallback(() => {
    if (vaultIdleTimerRef.current) clearTimeout(vaultIdleTimerRef.current);
    vaultIdleTimerRef.current = setTimeout(() => {
      vaultIdleTimerRef.current = null;
      requestVaultFlush();
    }, VAULT_FLUSH_IDLE_MS);
  }, [requestVaultFlush]);

  /**
   * 未保存分をIDBへ書く。書く必要が無い（同一内容・空の新規・既存を空にした）場合もtrue。
   * 保存先切替中／stale・IDB失敗で書けなかった場合はfalse（本文は画面に残る）。
   *
   * 保存中に追記・書き換えがあった場合は、最新本文が保存済みになるまで繰り返す。
   * 閉じる操作（backToList／closePanel）はこの完了を待つため、通常の画面遷移では
   * 最新本文のIDB保存完了が保証される。「保存済み」表示は、最新本文の書き込みが
   * 完了したときにだけ出す。
   */
  const flushSave = useCallback((): Promise<boolean> => {
    if (autosaveTimerRef.current) {
      clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
    }
    firstDirtyAtRef.current = null;
    const run = async (): Promise<boolean> => {
      for (;;) {
        if (discardRef.current) return true; // 破棄を選んだ後は新しい書き込みを開始しない
        // 「記憶する」の未永続化希望値とSourceの照合（PR #128 Codex P2）。
        // 新規メモの初回保存中に切り替えると、保存側は切替前の値でSourceを
        // 構築済みのため、ここで保存完了後のSourceへ希望値を反映する。
        // 同一本文の保存・終了でもこの照合を通るため、設定が取り残されない。
        const pendingMemorize = pendingMemorizeRef.current;
        const sourceBeforeSave = editorSourceRef.current;
        if (sourceBeforeSave && pendingMemorize !== null && isNoteMemorizeEnabled(sourceBeforeSave) === pendingMemorize) {
          pendingMemorizeRef.current = null; // 既に一致している（構築時に反映済み等）
        } else if (sourceBeforeSave && pendingMemorize !== null) {
          if (saveBlockedRef.current) return false; // 希望値は保持し、切替完了後に反映する
          saveInFlightRef.current = true;
          if (mountedRef.current) setSaveState("saving");
          try {
            // 保存基準の本文と一致するときだけ切り替える（PR #128 Codex P1）。
            // 別タブが先に保存していたら、その版をこの画面の保存基準に採用せず
            // 競合として扱う（古い表示本文で上書きしない）。
            const result = await withVaultWorldRead(() =>
              setNoteMemorize(sourceBeforeSave.id, pendingMemorize, new Date().toISOString(), sourceBeforeSave.content));
            saveInFlightRef.current = false;
            if (result.outcome === "refused" && result.reason === "version-conflict") {
              pendingMemorizeRef.current = null;
              memorizeRef.current = isNoteMemorizeEnabled(sourceBeforeSave);
              if (mountedRef.current) {
                setMemorize(memorizeRef.current);
                setSaveState("conflict");
              }
              return false;
            }
            if (result.outcome === "refused") {
              // 反映できない記録（削除overlay等）では、画面だけが違う状態を
              // 残さず、表示をSourceの実際の設定へ戻す。
              pendingMemorizeRef.current = null;
              memorizeRef.current = isNoteMemorizeEnabled(sourceBeforeSave);
              if (mountedRef.current) setMemorize(memorizeRef.current);
            } else {
              editorSourceRef.current = result.source;
              savedContentRef.current = result.source.content;
              // 待っている間にさらに切り替えられていたら、その希望値を次周で照合する
              if (pendingMemorizeRef.current === pendingMemorize) pendingMemorizeRef.current = null;
              vaultFlushPendingRef.current = true;
              scheduleVaultFlushIdle();
              if (mountedRef.current) setEditor({ source: result.source });
            }
          } catch (error) {
            saveInFlightRef.current = false;
            if (mountedRef.current) {
              if (error instanceof SourceVersionConflictError) setSaveState("conflict");
              else if (error instanceof StaleVaultTabError || error instanceof IncompleteVaultWorldError) setSaveState("stale");
              else setSaveState("error");
            }
            return false; // 希望値は保持され、次の保存で再照合される
          }
          continue;
        }
        const snapshot = contentRef.current;
        const current = editorSourceRef.current;
        const isEmpty = normalizeNoteContent(snapshot).trim() === "";
        if (!current && isEmpty) return true; // 空の新規メモは記録を作らない
        if (current && snapshot === savedContentRef.current) {
          if (mountedRef.current) setSaveState("saved");
          return true; // 同一内容は書かない
        }
        if (current && isEmpty) return true; // 既存を空にしても元の記録は残す（削除は単位4）
        if (saveBlockedRef.current) return false;
        saveInFlightRef.current = true;
        if (mountedRef.current) setSaveState("saving");
        try {
          const next = current ? updateNoteSource(current, snapshot) : withNoteMemorize(createNoteSource(snapshot), memorizeRef.current);
          // 正規化後に同一本文なら updateNoteSource が同一オブジェクトを返す。その場合は書かない。
          // 書く場合はVault境界（共有ロック＋epoch確認）の中で、編集開始時の版（current。
          // 新規ならnull＝未存在）と保存済み版が一致する場合だけ書く。
          if (next !== current) await withVaultWorldRead(() => putSourceWithOutboxIfCurrent(next, current));
          editorSourceRef.current = next;
          savedContentRef.current = next.content;
          vaultFlushPendingRef.current = true;
          scheduleVaultFlushIdle();
          if (mountedRef.current) {
            setEditor({ source: next });
            setCloseBlocked(false);
          }
        } catch (error) {
          saveInFlightRef.current = false;
          if (mountedRef.current) {
            // 競合・保存先切替は通常の保存失敗と分けて案内する。どちらも本文は画面に残り、
            // 保存済みの記録は上書きされていない。
            if (error instanceof SourceVersionConflictError) setSaveState("conflict");
            else if (error instanceof StaleVaultTabError || error instanceof IncompleteVaultWorldError) setSaveState("stale");
            else setSaveState("error");
          }
          return false;
        }
        saveInFlightRef.current = false;
        // 保存中に「記憶する」が切り替えられていた場合は、本文が最新でも
        // 次周の照合でSourceへ反映してから完了する（表示だけオフ／オンにしない）。
        const pendingAfterSave = pendingMemorizeRef.current;
        const memorizeSettled =
          pendingAfterSave === null ||
          (editorSourceRef.current !== null && isNoteMemorizeEnabled(editorSourceRef.current) === pendingAfterSave);
        if (memorizeSettled) pendingMemorizeRef.current = null;
        if (contentRef.current === snapshot && memorizeSettled) {
          if (mountedRef.current) setSaveState("saved");
          return true;
        }
        // 保存中にさらに書かれていた／設定が切り替えられていた。最新状態でもう一度回す。
        if (mountedRef.current) setSaveState("dirty");
      }
    };
    const result = saveChainRef.current.then(run, run);
    saveChainRef.current = result;
    return result;
  }, [scheduleVaultFlushIdle]);

  const scheduleAutosave = useCallback(() => {
    const now = Date.now();
    if (firstDirtyAtRef.current === null) firstDirtyAtRef.current = now;
    if (autosaveTimerRef.current) clearTimeout(autosaveTimerRef.current);
    const wait = Math.max(0, Math.min(AUTOSAVE_DEBOUNCE_MS, firstDirtyAtRef.current + AUTOSAVE_MAX_WAIT_MS - now));
    autosaveTimerRef.current = setTimeout(() => {
      autosaveTimerRef.current = null;
      firstDirtyAtRef.current = null;
      void flushSave();
    }, wait);
  }, [flushSave]);

  // 保存先の切替が終わったら、待っていた分をそのまま保存する
  // （本文だけでなく「記憶する」の未永続化希望値も対象）。
  useEffect(() => {
    if (!saveBlocked && (contentRef.current !== savedContentRef.current || pendingMemorizeRef.current !== null)) {
      void flushSave();
    }
  }, [saveBlocked, flushSave]);

  // 画面離脱（タブを隠す・閉じる）で未保存分をflushし、未捕捉ならMemory形成も
  // 開始する（auto：失敗クールダウン付き）。途中で殺されても保存済み本文から
  // 次回起動で拾い直される。Vault projectionも最新1件だけ依頼する。
  useEffect(() => {
    const flushOnLeave = () => {
      void flushSave().then((ok) => {
        if (ok) {
          capturePendingRef.current("auto");
          requestVaultFlush();
        }
      });
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") flushOnLeave();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", flushOnLeave);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", flushOnLeave);
    };
  }, [flushSave, requestVaultFlush]);

  // アンマウント時も未保存分を落とさない（通常は閉じる操作でflush済み）。
  useEffect(
    () => () => {
      if (autosaveTimerRef.current) clearTimeout(autosaveTimerRef.current);
      if (vaultIdleTimerRef.current) clearTimeout(vaultIdleTimerRef.current);
      if (saveConfirmationTimerRef.current) clearTimeout(saveConfirmationTimerRef.current);
      void flushSave().then((ok) => {
        if (ok) {
          capturePendingRef.current("auto");
          requestVaultFlush();
        }
      });
    },
    [flushSave, requestVaultFlush]
  );

  /** 空白の新しいメモへ切り替える（「保存」の後・削除確定後）。スイッチはデフォルトのオンへ戻す。 */
  const resetToNewNote = () => {
    if (saveConfirmationTimerRef.current) {
      clearTimeout(saveConfirmationTimerRef.current);
      saveConfirmationTimerRef.current = null;
    }
    savedConfirmationRef.current = false;
    setSavedConfirmation(false);
    discardRef.current = false;
    editorSourceRef.current = null;
    savedContentRef.current = "";
    openedContentRef.current = "";
    contentRef.current = "";
    firstDirtyAtRef.current = null;
    pendingMemorizeRef.current = null;
    memorizeRef.current = true;
    setMemorize(true);
    setContent("");
    setSaveState("idle");
    setCloseBlocked(false);
    setEditor({ source: null });
  };

  /**
   * 「保存しました。」表示中に書き始めた場合：表示を即座に終えて空白の
   * 新しいメモへ移り、最初の入力をそのまま新しいメモの本文にする。
   */
  const startNewNoteWithInput = (initial: string) => {
    resetToNewNote();
    contentRef.current = initial;
    setContent(initial);
    setSaveState("dirty");
    scheduleAutosave();
    requestAnimationFrame(() => editorRef.current?.focus());
  };

  const handleChange = (value: string) => {
    if (initialLoadingRef.current) return; // 初期読み込み中は入力を受け付けない（上書き防止）
    if (savedConfirmationRef.current) {
      // 「保存しました。」表示中は入力欄の値を空に分離してある（saveAndStartNew）。
      // そのためカーソル位置・選択範囲・貼り付け・IME変換のいずれでも、
      // valueは新しい入力分だけであり、保存済み本文が混入・改変されることはない。
      // 表示を即座に終えて、その入力を新しいメモの本文にする。
      startNewNoteWithInput(value);
      return;
    }
    contentRef.current = value;
    setContent(value);
    setCloseBlocked(false);
    // 保存済み本文へ戻しても、書き込みが実行中ならIDB側はまだ途中経過の本文に
    // なりうる。その間は「保存済み」と表示せず、flush側の繰り返しで最新本文へ揃える。
    if (value === savedContentRef.current && !saveInFlightRef.current) {
      setSaveState(editorSourceRef.current ? "saved" : "idle");
      return;
    }
    setSaveState("dirty");
    scheduleAutosave();
  };

  /**
   * 保存確定に伴うMemory化（「保存って打ったら反映されないと」2026-12-26）。
   * 本文が開いた時点から変わっていなくても、未捕捉・日付ありeventTime無しなら
   * 実行する（判定は noteCapture 側。捕捉済みならAIを呼ばずに終わる）。
   * 送り先AIは画面stateで固定せず、送信直前のDB選択を正とする。
   * 空メモ・保存先切替中/stale・「記憶する」オフでは呼ばない。
   */
  /**
   * 既存メモを空にした状態か（保存済み本文は空でないのに画面の本文が空白のみ）。
   * 「保存しました。」表示中は入力欄を空に分離しているだけなので対象外
   * （表示中に閉じても削除確認を出さず、保存済みの記録はそのまま残る）。
   */
  const emptiedExistingNow = () =>
    !savedConfirmationRef.current &&
    !!editorSourceRef.current && normalizeNoteContent(contentRef.current).trim() === "" && savedContentRef.current.trim() !== "";

  const capturePending = useCallback((trigger: "explicit" | "auto") => {
    const source = editorSourceRef.current;
    if (!source || saveBlockedRef.current) return;
    // 全文を消した状態では元の本文を記憶作成へ送らない（削除の意思が未確認。
    // 画面離脱・アンマウント等の確認を出せない経路でも同じ。PR #200レビュー対応）
    if (emptiedExistingNow()) return;
    if (!memorizeRef.current) return;
    // 「記憶する」の希望値がまだSourceへ反映されていない間は送らない
    // （通常は直前のflushSave照合で解消している。防御）。
    if (pendingMemorizeRef.current !== null && isNoteMemorizeEnabled(source) !== pendingMemorizeRef.current) return;
    // 別端末で削除されたメモは、判断が決まるまでMemory化しない（単位4-4）。
    if (deletedOverlayIdsRef.current.has(source.id)) return;
    if (normalizeNoteContent(source.content).trim() === "") return;
    if (mountedRef.current) setLastCaptureNoteId(source.id);
    const capture = requestNoteCapture(source.id, { trigger, onCaptured: onNoteMemoriesCaptured });
    void (onTrackMemoryTask ? onTrackMemoryTask(capture) : capture).then(() => {
      if (mountedRef.current) void reload();
    });
  }, [onNoteMemoriesCaptured, onTrackMemoryTask, reload]);
  capturePendingRef.current = capturePending;

  /**
   * 開いたまま別のメモへ切り替える遷移（PR #200 Codex P2）。
   * waの下部バー統一で、書き留めるを開いたままカレンダーを重ね、別の保存済み
   * メモの「編集する」を選べるようになった。initialNoteIdはマウント時にしか
   * 読まれないため、そのままではエディタが元の下書きのままになり、編集が
   * 誤った記録へ保存されてしまう。ここでは閉じるときと同じ手順（未保存分の
   * 保存完了待ち→Capture→Vault投影依頼）を元のメモに対して済ませてから、
   * 対象メモを読み込んでエディタを差し替える。保存できなければ切り替えず、
   * 元の下書きを画面に残す（入力途中の文字を失わず、誤った記録へも書かない）。
   */
  useEffect(() => {
    if (!initialNoteId || initialNoteId === loadedInitialNoteIdRef.current) return;
    loadedInitialNoteIdRef.current = initialNoteId;
    if (editorSourceRef.current?.id === initialNoteId) return; // 同じメモなら何もしない
    if (emptiedExistingNow()) {
      // 全文を消した状態での切替は、閉じるときと同じ削除確認を先に出す。
      // 確認なしで切り替えると空にする編集が失われ元の本文が残るうえ、
      // その本文が記憶作成へ送られてしまう（PR #200レビュー対応）。
      // 削除が確定したらhandleDeleteDialogCloseが切替を再開し、
      // 「編集を続ける」なら空にした画面のまま留まる。
      setDeleteDialog({ noteId: editorSourceRef.current!.id, emptied: true, after: "switch" });
      return;
    }
    const requestId = ++switchRequestRef.current;
    initialLoadingRef.current = true;
    setInitialLoading(true);
    void (async () => {
      try {
        const ok = await flushSave();
        if (!mountedRef.current || switchRequestRef.current !== requestId) return;
        if (!ok) {
          // 保存できなかった分を抱えたまま切り替えると失うため、元の下書きに留まる
          setCloseBlocked(true);
          return;
        }
        if (autosaveTimerRef.current) {
          clearTimeout(autosaveTimerRef.current);
          autosaveTimerRef.current = null;
        }
        capturePending("explicit");
        requestVaultFlush();
        const [sources, gate] = await Promise.all([getAllSources(), readNoteInvalidationSnapshot()]);
        if (!mountedRef.current || switchRequestRef.current !== requestId) return;
        const deletedIds = new Set(sources.filter((s) => applicableOverlayEntry(gate.overlay, gate.vaultId, s.id)?.kind === "deleted").map((s) => s.id));
        deletedOverlayIdsRef.current = deletedIds;
        setDeletedOverlayIds(deletedIds);
        if (saveConfirmationTimerRef.current) {
          clearTimeout(saveConfirmationTimerRef.current);
          saveConfirmationTimerRef.current = null;
        }
        savedConfirmationRef.current = false;
        setSavedConfirmation(false);
        setDeleteDialog(null);
        const target = sources.find((note) => note.id === initialNoteId && isNoteSource(note) && !isNoteDeletionMarker(note));
        discardRef.current = false;
        firstDirtyAtRef.current = null;
        pendingMemorizeRef.current = null;
        setCloseBlocked(false);
        if (target) {
          editorSourceRef.current = target;
          savedContentRef.current = target.content;
          openedContentRef.current = target.content;
          contentRef.current = target.content;
          memorizeRef.current = isNoteMemorizeEnabled(target);
          setMemorize(memorizeRef.current);
          setContent(target.content);
          setSaveState("saved");
          setEditor({ source: target });
        } else {
          // 対象が見つからない（削除済み等）場合は空白の新しいメモにする。
          // 元の下書きは保存済みのため失われていない。
          editorSourceRef.current = null;
          savedContentRef.current = "";
          openedContentRef.current = "";
          contentRef.current = "";
          memorizeRef.current = true;
          setMemorize(true);
          setContent("");
          setSaveState("idle");
          setEditor({ source: null });
        }
      } catch {
        // 読み込み失敗時は元の下書きのままにする（記録には触れていない）
        if (mountedRef.current && switchRequestRef.current === requestId) setCloseBlocked(true);
      } finally {
        if (mountedRef.current && switchRequestRef.current === requestId) {
          initialLoadingRef.current = false;
          setInitialLoading(false);
          if (saveBlockedRef.current !== "stale") {
            requestAnimationFrame(() => editorRef.current?.focus());
          }
        }
      }
    })();
  }, [initialNoteId, switchRetry, flushSave, capturePending, requestVaultFlush]);

  /**
   * 「記憶する」スイッチの切り替え。未保存の新規メモでは画面側の状態を変え、
   * 作成時にSourceへ書く。初回自動保存が既に開始している場合は、保存側が
   * 切替前の値でSourceを構築済みのため、希望値をpendingMemorizeRefへ記録し、
   * flushSaveの照合で保存完了後のSourceへ必ず反映する（PR #128 Codex P2：
   * 画面だけオフでSourceはオンのまま、という状態を作らない。オン→オフも
   * オフ→オンも同じ経路）。既存メモでは未保存分を先に保存してから設定を
   * 永続化する。永続化自体も保存チェーンへ直列化し、切替中に追記された本文の
   * 自動保存と競合して版競合にならないようにする。オフでは由来Memoryが
   * 即座に利用停止し、物理掃除は既存の旧世代掃除へ委ねる。オンへ戻したら
   * その時点でMemory形成を要求する。
   */
  const toggleMemorize = async (enabled: boolean) => {
    if (stale || initialLoadingRef.current) return;
    const source = editorSourceRef.current;
    if (!source) {
      memorizeRef.current = enabled;
      pendingMemorizeRef.current = enabled;
      setMemorize(enabled);
      return;
    }
    if (deletedOverlayIdsRef.current.has(source.id)) return;
    const ok = await flushSave();
    if (!ok) {
      setCloseBlocked(true);
      return;
    }
    const targetId = editorSourceRef.current?.id;
    if (!targetId) return;
    const persist = async (): Promise<boolean> => {
      // 待っている間に別のメモへ切り替わっていたら、この切替は適用しない
      if (editorSourceRef.current?.id !== targetId) return true;
      try {
        // 表示・保存基準の本文と一致するときだけ切り替える（PR #128 Codex P1）。
        // 別タブが先に保存していたら切替結果を保存基準に採用せず、競合として
        // 案内する（閉じるときに古い本文で別タブの変更を上書きしない）。
        const baseline = editorSourceRef.current;
        if (!baseline || baseline.id !== targetId) return true;
        const result = await withVaultWorldRead(() =>
          setNoteMemorize(targetId, enabled, new Date().toISOString(), baseline.content));
        if (result.outcome === "refused") {
          if (result.reason === "version-conflict" && mountedRef.current) setSaveState("conflict");
          return result.reason !== "version-conflict";
        }
        // 防御：結果本文が保存基準と違う版は採用しない（上書き防止）
        if (result.source.content !== baseline.content) {
          if (mountedRef.current) setSaveState("conflict");
          return false;
        }
        if (editorSourceRef.current?.id !== targetId) return true;
        editorSourceRef.current = result.source;
        savedContentRef.current = result.source.content;
        memorizeRef.current = enabled;
        pendingMemorizeRef.current = null;
        setMemorize(enabled);
        setEditor({ source: result.source });
        vaultFlushPendingRef.current = true;
        requestVaultFlush();
        if (!enabled) {
          // 掃除は投影完了後のゲート判定で進む。ここでは自動再開の契機だけ与える。
          void autoResumeNoteCleanupDeletions().catch(() => { /* held safely; retried on the next trigger */ });
        } else if (!emptiedExistingNow()) {
          // 全文を消した状態では元の本文を記憶作成へ送らない（削除確認が先）
          openedContentRef.current = "";
          const capture = requestNoteCapture(result.source.id, { trigger: "explicit", onCaptured: onNoteMemoriesCaptured });
          void (onTrackMemoryTask ? onTrackMemoryTask(capture) : capture).then(() => {
            if (mountedRef.current) void reload();
          });
        }
        return true;
      } catch {
        if (mountedRef.current) setSaveState("error");
        return false;
      }
    };
    const result = saveChainRef.current.then(persist, persist);
    saveChainRef.current = result;
    await result;
  };

  /**
   * 「保存」ボタン：保存確定＋Memory形成（「記憶する」オンで本文が変わった
   * 場合）＋「保存しました。」を短く表示してから空白の新しいメモ。
   * 空のまま押しても記録は作らず、表示もしない。保存できなければ
   * 画面に留まり、理由と逃げ道を出す（入力中テキストは失わない）。
   * 表示は保存確定の後に出すため、表示中に画面を離れても記録は失われない。
   */
  const saveAndStartNew = async () => {
    if (initialLoadingRef.current) return; // 編集対象の解決前に空白メモとして保存しない
    if (saveAndStartNewInFlightRef.current || savedConfirmation) return; // 連打・表示中の再押下
    if (emptiedExistingNow()) {
      setDeleteDialog({ noteId: editorSourceRef.current!.id, emptied: true, after: "new" });
      return;
    }
    saveAndStartNewInFlightRef.current = true;
    try {
      const ok = await flushSave();
      if (!ok) {
        setCloseBlocked(true);
        return;
      }
      if (autosaveTimerRef.current) {
        clearTimeout(autosaveTimerRef.current);
        autosaveTimerRef.current = null;
      }
      capturePending("explicit");
      // 表示中に閉じても同じ本文でMemory形成を再要求しないよう、対象済みにする
      if (editorSourceRef.current) openedContentRef.current = editorSourceRef.current.content;
      requestVaultFlush();
      if (normalizeNoteContent(contentRef.current).trim() === "") {
        resetToNewNote(); // 空保存では記録を作っていないため表示しない
        return;
      }
      // 表示中に入力欄へ保存済み本文を残すと、本文途中への入力・貼り付け・
      // 選択範囲の置換で保存済み本文まで新しいメモへ混入する（PR #128 Codex P2）。
      // 保存は確定済みのため、表示の間は入力欄の値を空に分離し、書き始めたら
      // その入力だけを新しいメモの本文として引き継ぐ。
      contentRef.current = "";
      setContent("");
      savedConfirmationRef.current = true;
      setSavedConfirmation(true);
      // 表示中も入力を受け付けられるよう、フォーカスをエディタへ戻す
      requestAnimationFrame(() => editorRef.current?.focus());
      saveConfirmationTimerRef.current = setTimeout(() => {
        saveConfirmationTimerRef.current = null;
        if (!mountedRef.current) return;
        resetToNewNote();
        requestAnimationFrame(() => editorRef.current?.focus());
      }, SAVE_CONFIRMATION_MS);
    } finally {
      saveAndStartNewInFlightRef.current = false;
    }
  };

  /** パネル自体を閉じる（×）／ホームへ戻る（ホームボタン）。どちらも最新本文のIDB保存完了を待ち、Captureしてから離れる。 */
  const closePanel = async (destination: "close" | "home" = "close") => {
    if (emptiedExistingNow()) {
      setDeleteDialog({ noteId: editorSourceRef.current!.id, emptied: true, after: destination === "home" ? "home" : "panel" });
      return;
    }
    const ok = await flushSave();
    if (!ok) {
      setCloseBlocked(true);
      return;
    }
    if (autosaveTimerRef.current) {
      clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
    }
    capturePending("explicit");
    requestVaultFlush();
    if (saveConfirmationTimerRef.current) {
      clearTimeout(saveConfirmationTimerRef.current);
      saveConfirmationTimerRef.current = null;
    }
    savedConfirmationRef.current = false;
    setSavedConfirmation(false);
    if (destination === "home" && onHome) onHome();
    else onClose();
  };

  /** この画面からの削除。未保存分を先に保存し、確認対象の版を確定させる。空にした場合は空メモ確認と同じ1段確認。 */
  const openDeleteFromEditor = async () => {
    const source = editorSourceRef.current;
    if (!source || stale) return;
    if (emptiedExistingNow()) {
      setDeleteDialog({ noteId: source.id, emptied: true, after: "new" });
      return;
    }
    const ok = await flushSave();
    if (!ok) {
      setCloseBlocked(true);
      return;
    }
    setDeleteDialog({ noteId: source.id, emptied: false, after: "new" });
  };

  const handleDeleteDialogClose = (result: { changed: boolean }) => {
    const dialog = deleteDialog;
    setDeleteDialog(null);
    if (!dialog || !result.changed) return; // 編集を続ける／キャンセル：そのまま残る
    // 削除確定：このメモのCaptureは行わず、マーカー投影を依頼する。
    discardRef.current = true;
    if (autosaveTimerRef.current) clearTimeout(autosaveTimerRef.current);
    vaultFlushPendingRef.current = true;
    requestVaultFlush();
    if (editorSourceRef.current?.id === dialog.noteId) resetToNewNote();
    void reload();
    if (dialog.after === "panel") onClose();
    else if (dialog.after === "home" && onHome) onHome();
    else if (dialog.after === "switch") {
      // 削除確定後に、保留していた別メモへの切替を再開する
      loadedInitialNoteIdRef.current = undefined;
      setSwitchRetry((value) => value + 1);
    }
  };

  const discardAndClose = () => {
    // 保存できなかった分を捨てて閉じる明示操作。保存済みの記録には触れない。
    // アンマウント時のflushや待機中の自動保存で捨てた分が保存されないよう、
    // 破棄の印を立ててから未保存本文を破棄する（既に開始済みの書き込み自体は
    // 取り消せないが、新しい書き込みは開始しない）。
    discardRef.current = true;
    if (autosaveTimerRef.current) clearTimeout(autosaveTimerRef.current);
    contentRef.current = savedContentRef.current;
    requestVaultFlush();
    onClose();
  };

  /** 競合時：先に保存された版には触れず、この画面の本文を別のメモとして保存する（どちらも失わない）。 */
  const saveAsNewNote = () => {
    if (normalizeNoteContent(contentRef.current).trim() === "") return;
    editorSourceRef.current = null;
    savedContentRef.current = "";
    // 新しいメモとして扱うため、開いた時点の本文基準も捨てる。残すと、本文を
    // 変えずに競合した（「記憶する」切替等）場合に新しいメモの本文が基準と
    // 一致し、capturePendingがMemory化をスキップしてしまう（PR #128 Codex P2）。
    openedContentRef.current = "";
    firstDirtyAtRef.current = null;
    pendingMemorizeRef.current = memorizeRef.current;
    setEditor({ source: null });
    setSaveState("dirty");
    void flushSave();
  };

  const stale = saveBlocked === "stale";
  const editingSource = editor.source;
  const emptiedExisting = !savedConfirmation && !!editingSource && normalizeNoteContent(content).trim() === "" && editingSource.content.trim() !== "";
  const editingDeletedOverlay = !!editingSource && deletedOverlayIds.has(editingSource.id);

  const saveStatusText = (() => {
    if (initialLoading) return "読み込み中…";
    if (savedConfirmation) return "";
    if (saveBlocked === "switching" && saveState !== "saved") return "保存先の切り替え中のため、保存を待っています";
    if (emptiedExisting) return "本文が空です。閉じるときに、このメモを削除するか確認します";
    switch (saveState) {
      case "dirty":
      case "saving":
        return "保存中…";
      case "saved":
        return "保存済み";
      case "error":
        return "保存できませんでした";
      case "conflict":
        return "保存できていません";
      case "stale":
        return "保存できていません";
      default:
        return "";
    }
  })();

  return (
    <div data-testid="note-panel" className="wa-panel wa-panel-note flex h-dvh flex-col bg-[var(--background)] text-[var(--foreground)]">
      <div className="wa-panel-head mx-auto flex w-full max-w-md shrink-0 items-center justify-between px-5 pt-8 pb-4">
        <div className="flex items-baseline gap-3">
          <p className="text-lg text-stone-800 dark:text-stone-100">書き留める</p>
          <p className="text-xs text-stone-400 dark:text-stone-500">
            {editingSource ? formatNoteDate(editingSource.createdAt) : "新しいメモ"}
          </p>
        </div>
      </div>

      <div className="wa-panel-inner wa-note-inner mx-auto flex w-full max-w-md min-h-0 flex-1 flex-col px-5 pb-2">
        <p className="wa-note-desc pb-3 text-xs leading-relaxed text-stone-500 dark:text-stone-400">
          返事はしません。書いた内容は自動で保存され、「保存」を押すか閉じたときに、
          「記憶する」がオンなら利用するAI{aiLabel ? `（いまは${aiLabel}）` : ""}へ送って記憶を作成します。
          書いたものはカレンダーから見返せます。
        </p>
        <div className="wa-note-card relative flex min-h-0 flex-1">
          <textarea
            ref={editorRef}
            data-testid="note-editor"
            aria-label="メモ本文"
            value={content}
            onChange={(event) => handleChange(event.target.value)}
            readOnly={stale || initialLoading}
            disabled={initialLoading}
            autoFocus={!stale && !initialLoading}
            placeholder={savedConfirmation ? "" : initialLoading ? "読み込み中…" : "自由に書いてください"}
            className={`wa-note-editor min-h-0 w-full flex-1 resize-none rounded-2xl border border-stone-300/70 bg-white/70 px-4 py-3 text-base leading-relaxed outline-none placeholder:text-stone-400 focus:border-stone-500 dark:border-stone-700/70 dark:bg-stone-900/60 dark:focus:border-stone-400 ${savedConfirmation ? "text-transparent caret-transparent" : "text-stone-800 dark:text-stone-100"}`}
          />
          {savedConfirmation && (
            <div
              data-testid="note-saved-confirmation"
              aria-live="polite"
              className="pointer-events-none absolute inset-0 flex items-center justify-center"
            >
              <p className="text-base text-stone-600 dark:text-stone-300">保存しました。</p>
            </div>
          )}
        </div>
        <div className="wa-note-foot flex flex-col gap-2 pt-3">
          <div className="flex items-center justify-between gap-3">
            <span aria-hidden="true" className="wa-only wa-note-count">{content.length}字</span>
            <label className="wa-note-memorize flex items-center gap-2 text-sm text-stone-600 dark:text-stone-300">
              <button
                type="button"
                role="switch"
                aria-checked={memorize}
                aria-label="記憶する"
                data-testid="note-memorize-switch"
                disabled={stale || initialLoading || editingDeletedOverlay || savedConfirmation}
                onClick={() => void toggleMemorize(!memorize)}
                className={`wa-toggle relative h-6 w-11 shrink-0 rounded-full transition disabled:opacity-50 ${memorize ? "bg-stone-700 dark:bg-stone-300" : "bg-stone-300 dark:bg-stone-600"}`}
              >
                <span
                  className={`absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition-all ${memorize ? "left-[22px]" : "left-0.5"}`}
                />
              </button>
              記憶する
            </label>
            <button
              type="button"
              data-testid="note-save"
              disabled={stale || initialLoading || savedConfirmation}
              onClick={() => void saveAndStartNew()}
              className="wa-note-save rounded-full bg-stone-800 px-6 py-2 text-sm text-stone-50 transition hover:bg-stone-700 disabled:opacity-50 dark:bg-stone-200 dark:text-stone-900 dark:hover:bg-stone-100"
            >
              保存
            </button>
          </div>
          <p data-testid="note-save-status" className="text-xs text-stone-400 dark:text-stone-500" aria-live="polite">
            {saveStatusText}
          </p>
          {lastCaptureNoteId !== null && isNoteReflecting(lastCaptureNoteId) && (
            <p data-testid="note-reflecting" className="text-xs text-stone-400 dark:text-stone-500" aria-live="polite">
              記憶へ反映中…
            </p>
          )}
          {stale && (
            <p className="text-xs leading-relaxed text-stone-500 dark:text-stone-400">
              保存先が別の画面で切り替わったため、この画面では編集できません。再読み込みしてください。
            </p>
          )}
          {saveState === "conflict" && (
            <p className="text-xs leading-relaxed text-stone-600 dark:text-stone-300">
              このメモは別の画面で更新されたため、ここでの変更はまだ保存されていません。本文はこの画面に残っています。
              <button type="button" data-testid="note-save-as-new" onClick={saveAsNewNote} className="ml-2 underline decoration-stone-300 underline-offset-4 hover:text-stone-800 dark:decoration-stone-700 dark:hover:text-stone-100">
                別のメモとして保存
              </button>
            </p>
          )}
          {saveState === "stale" && !stale && (
            <p className="text-xs leading-relaxed text-stone-600 dark:text-stone-300">
              保存先が切り替わったため、この画面の変更は保存されていません。本文はこの画面に残っています。再読み込みしてください。
            </p>
          )}
          {closeBlocked && (
            <p className="text-xs leading-relaxed text-stone-600 dark:text-stone-300">
              まだ保存できていないため、画面を閉じていません。保存先の切り替えが終わるか、保存できるようになってから閉じてください。
              <button type="button" onClick={discardAndClose} className="ml-2 underline decoration-stone-300 underline-offset-4 hover:text-stone-800 dark:decoration-stone-700 dark:hover:text-stone-100">
                保存せずに閉じる
              </button>
            </p>
          )}
          {editingDeletedOverlay && (
            <p data-testid="note-deleted-overlay-warning" className="text-xs leading-relaxed text-amber-700 dark:text-amber-400" role="alert">
              別の端末で削除されたメモです。この端末の本文はまだ残っていますが、記憶への反映と保存先への保存は止まっています。設定の「端末と保存先で内容が異なる記録」で、削除を受け入れるか、別のメモとして保存するか選んでください。
            </p>
          )}
          {editingSource && !stale && !savedConfirmation && (
            <button
              type="button"
              data-testid="note-editor-delete"
              onClick={() => void openDeleteFromEditor()}
              className="self-start pt-1 text-xs text-red-700/80 underline decoration-red-300 underline-offset-4 hover:text-red-700 dark:text-red-300/80 dark:decoration-red-700 dark:hover:text-red-300"
            >
              このメモを削除
            </button>
          )}
        </div>
      </div>
      <PanelCloseButton label="書き留める" testId="note-close" onClick={() => void closePanel()} onHome={onHome ? () => void closePanel("home") : undefined} onCalendar={onCalendar ? () => (calendarUnderneath ? void closePanel() : void flushSave().then(() => onCalendar())) : undefined} />
      {deleteDialog && (
        <DeleteNoteDialog noteId={deleteDialog.noteId} emptied={deleteDialog.emptied} onClose={handleDeleteDialogClose} />
      )}
    </div>
  );
}
