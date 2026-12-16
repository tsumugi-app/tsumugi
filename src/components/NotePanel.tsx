"use client";

/**
 * 「書き留める」（入り口再編・単位2・3）のメモ一覧＋エディタ。全面オーバーレイの1パネル内に
 * 一覧とエディタを持つ（開閉状態はChatScreen側、ここはonCloseを受けるだけ。既存パネルと同じ流儀）。
 *
 * 返答・要約・振り返りは表示しない。Memory化（単位3）は、新規作成・編集したメモを
 * 閉じたときに、保存確定した本文だけを対象に裏側で行う（noteCapture.ts）。
 * 変更のない開閉ではAIを呼ばない。失敗時は「記憶に反映できていません」と手動再試行を出す。
 * APIキー未設定・API不可でも保存・閲覧・編集が成立する（Memory化だけが失敗として残る）。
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
 * 上書きしないため、空のまま強制終了した場合は元の記録が残る。削除は一覧・エディタ
 * どちらからもでき、由来Memoryも一緒に削除される（DeleteNoteDialog）。
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { getAllSources, putSourceWithOutboxIfCurrent, readNoteInvalidationSnapshot, SourceVersionConflictError } from "@/lib/db";
import { applicableOverlayEntry } from "@/lib/noteInvalidation";
import { IncompleteVaultWorldError, StaleVaultTabError, withVaultWorldRead } from "@/lib/vaultWorldLock";
import {
  createNoteSource,
  isNoteCaptured,
  isNoteDeletionMarker,
  isNoteSource,
  normalizeNoteContent,
  noteContentHash,
  noteExcerpt,
  updateNoteSource,
} from "@/lib/noteSource";
import {
  isNoteReflecting,
  loadNoteCaptureAttempts,
  noteCaptureActivityVersion,
  requestNoteCapture,
  subscribeNoteCaptureActivity,
  type NoteCaptureAttempts,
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

export interface NotePanelProps {
  onClose: () => void;
  /**
   * カレンダー・履歴のメモ詳細「編集する」から開かれた場合のみ渡される
   * （入り口再編・単位5）。読み込み完了後にそのメモのエディタを開く。
   * 見つからない（削除済み等）場合は一覧のままにする。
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

function sortNotes(notes: Source[]): Source[] {
  return [...notes].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.updatedAt.localeCompare(a.updatedAt));
}

export default function NotePanel({ onClose, initialNoteId, saveBlocked = null, aiLabel, provider, onNoteMemoriesCaptured, onRequestVaultFlush }: NotePanelProps) {
  const [notes, setNotes] = useState<Source[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState(false);
  /** null＝一覧。{ source: null }＝新規（未保存）、{ source }＝既存メモの編集。 */
  const [editor, setEditor] = useState<{ source: Source | null } | null>(null);
  const [content, setContent] = useState("");
  const [saveState, setSaveState] = useState<SaveState>("idle");
  /** 閉じようとして保存できなかったときの案内（保存せずに閉じる導線とセットで出す）。 */
  const [closeBlocked, setCloseBlocked] = useState(false);
  /** Memory化の試行記録（失敗表示・手動再試行の判定用。本文は含まない）。 */
  const [captureAttempts, setCaptureAttempts] = useState<NoteCaptureAttempts>({});
  /** 別端末で削除され、本文の扱いが未決定のメモ（削除overlay。単位4-4）。 */
  const [deletedOverlayIds, setDeletedOverlayIds] = useState<ReadonlySet<string>>(new Set());
  const deletedOverlayIdsRef = useRef<ReadonlySet<string>>(new Set());
  /** 削除確認ダイアログ。after は削除確定後に進む先（stay=一覧のまま／list=一覧へ／panel=パネルを閉じる）。 */
  const [deleteDialog, setDeleteDialog] = useState<{ noteId: string; emptied: boolean; after: "stay" | "list" | "panel" } | null>(null);
  // 反映中状態はパネルを閉じても続くためモジュール側の共有状態を購読する。
  const captureActivityVersion = useSyncExternalStore(subscribeNoteCaptureActivity, noteCaptureActivityVersion, noteCaptureActivityVersion);

  const contentRef = useRef("");
  /** エディタを開いた時点の保存済み本文。閉じるときに変わっていればMemory化の対象にする。 */
  const openedContentRef = useRef("");
  /** 編集中メモの保存済みSource（新規で未保存ならnull）。保存のたびに最新へ差し替える。 */
  const editorSourceRef = useRef<Source | null>(null);
  /** 最後にIDBへ書いた本文（開いた直後はそのメモの本文）。同一内容を書き直さない判定に使う。 */
  const savedContentRef = useRef("");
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

  const reload = useCallback(async () => {
    try {
      const [sources, attempts, gate] = await Promise.all([getAllSources(), loadNoteCaptureAttempts(), readNoteInvalidationSnapshot()]);
      if (!mountedRef.current) return;
      setNotes(sortNotes(sources.filter((source) => isNoteSource(source) && !isNoteDeletionMarker(source))));
      setCaptureAttempts(attempts);
      const deletedIds = new Set(sources.filter((s) => applicableOverlayEntry(gate.overlay, gate.vaultId, s.id)?.kind === "deleted").map((s) => s.id));
      deletedOverlayIdsRef.current = deletedIds;
      setDeletedOverlayIds(deletedIds);
      // Capture着地後の再読込では、開いているメモのCapture状態も新しい版へ合わせる
      // （本文が保存済み内容と一致するときだけ。本文編集中の版は上書きしない）。
      const current = editorSourceRef.current;
      if (current) {
        const fresh = sources.find((source) => source.id === current.id);
        if (fresh && isNoteSource(fresh) && !isNoteDeletionMarker(fresh) && fresh.content === savedContentRef.current && fresh !== current) {
          editorSourceRef.current = fresh;
          setEditor((prev) => (prev ? { source: fresh } : prev));
        }
      }
      setLoadError(false);
    } catch {
      if (mountedRef.current) setLoadError(true);
    } finally {
      if (mountedRef.current) setLoaded(true);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [sources, attempts, gate] = await Promise.all([getAllSources(), loadNoteCaptureAttempts(), readNoteInvalidationSnapshot()]);
        if (cancelled) return;
        const visibleNotes = sortNotes(sources.filter((source) => isNoteSource(source) && !isNoteDeletionMarker(source)));
        setNotes(visibleNotes);
        // 履歴のメモ詳細「編集する」から開かれた場合、そのメモのエディタを開く
        // （単位5。見つからなければ一覧のまま。openEditorと同じ初期化）。
        const initialTarget = initialNoteId ? visibleNotes.find((note) => note.id === initialNoteId) : undefined;
        if (initialTarget) {
          discardRef.current = false;
          editorSourceRef.current = initialTarget;
          savedContentRef.current = initialTarget.content;
          openedContentRef.current = initialTarget.content;
          contentRef.current = initialTarget.content;
          firstDirtyAtRef.current = null;
          setContent(initialTarget.content);
          setSaveState("saved");
          setCloseBlocked(false);
          setEditor({ source: initialTarget });
        }
        setCaptureAttempts(attempts);
        const deletedIds = new Set(sources.filter((s) => applicableOverlayEntry(gate.overlay, gate.vaultId, s.id)?.kind === "deleted").map((s) => s.id));
        deletedOverlayIdsRef.current = deletedIds;
        setDeletedOverlayIds(deletedIds);
        setLoadError(false);
      } catch {
        if (!cancelled) setLoadError(true);
      } finally {
        if (!cancelled) setLoaded(true);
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
          const next = current ? updateNoteSource(current, snapshot) : createNoteSource(snapshot);
          // 正規化後に同一本文なら updateNoteSource が同一オブジェクトを返す。その場合は書かない。
          // 書く場合はVault境界（共有ロック＋epoch確認）の中で、編集開始時の版（current。
          // 新規ならnull＝未存在）と保存済み版が一致する場合だけ書く。
          if (next !== current) await withVaultWorldRead(() => putSourceWithOutboxIfCurrent(next, current));
          editorSourceRef.current = next;
          savedContentRef.current = next.content;
          vaultFlushPendingRef.current = true;
          scheduleVaultFlushIdle();
          if (mountedRef.current) {
            setEditor((prev) => (prev ? { source: next } : prev));
            setNotes((prev) => sortNotes([next, ...prev.filter((note) => note.id !== next.id)]));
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
        if (contentRef.current === snapshot) {
          if (mountedRef.current) setSaveState("saved");
          return true;
        }
        // 保存中にさらに書かれていた。最新本文でもう一度書く（取り残さない）。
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

  // 保存先の切替が終わったら、待っていた分をそのまま保存する。
  useEffect(() => {
    if (!saveBlocked && editor && contentRef.current !== savedContentRef.current) {
      void flushSave();
    }
  }, [saveBlocked, editor, flushSave]);

  // 画面離脱（タブを隠す・閉じる）で未保存分をflushし、Vault projectionも最新1件だけ依頼する。
  useEffect(() => {
    const flushOnLeave = () => {
      void flushSave().then((ok) => {
        if (ok) requestVaultFlush();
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
      void flushSave().then((ok) => {
        if (ok) requestVaultFlush();
      });
    },
    [flushSave, requestVaultFlush]
  );

  const openEditor = (source: Source | null) => {
    discardRef.current = false;
    editorSourceRef.current = source;
    savedContentRef.current = source?.content ?? "";
    openedContentRef.current = source?.content ?? "";
    contentRef.current = source?.content ?? "";
    firstDirtyAtRef.current = null;
    setContent(source?.content ?? "");
    setSaveState(source ? "saved" : "idle");
    setCloseBlocked(false);
    setEditor({ source });
  };

  const handleChange = (value: string) => {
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
   * 閉じる操作に伴うMemory化。新規作成・編集で本文が変わったメモだけを対象にし、
   * 保存確定した本文で裏側に実行する（閉じる操作自体は待たせない）。
   * 変更のない開閉・空メモ・保存先切替中/staleでは呼ばない。
   */
  const captureOnCloseIfChanged = useCallback(() => {
    const source = editorSourceRef.current;
    if (!source || saveBlockedRef.current) return;
    // 別端末で削除されたメモは、判断が決まるまでMemory化しない（単位4-4）。
    if (deletedOverlayIdsRef.current.has(source.id)) return;
    if (normalizeNoteContent(source.content).trim() === "") return;
    if (source.content === openedContentRef.current) return;
    void requestNoteCapture(source.id, { provider, onCaptured: onNoteMemoriesCaptured }).then(() => {
      if (mountedRef.current) void reload();
    });
  }, [provider, onNoteMemoriesCaptured, reload]);

  /** 手動再試行（失敗時・未反映時）。未保存分を先に保存し、保存確定した本文で実行する。 */
  const retryCapture = async () => {
    const ok = await flushSave();
    if (!ok) {
      setCloseBlocked(true);
      return;
    }
    const source = editorSourceRef.current;
    if (!source || normalizeNoteContent(source.content).trim() === "") return;
    if (deletedOverlayIdsRef.current.has(source.id)) return;
    openedContentRef.current = source.content;
    await requestNoteCapture(source.id, { provider, onCaptured: onNoteMemoriesCaptured });
    if (mountedRef.current) void reload();
  };

  /** 既存メモを空にした状態か（保存済み本文は空でないのに画面の本文が空白のみ）。 */
  const emptiedExistingNow = () =>
    !!editorSourceRef.current && normalizeNoteContent(contentRef.current).trim() === "" && savedContentRef.current.trim() !== "";

  /** エディタを閉じて一覧へ戻る。最新本文のIDB保存完了を待ってから戻る。保存できなければ画面に留まり、理由と逃げ道を出す。 */
  const backToList = async () => {
    if (emptiedExistingNow()) {
      setDeleteDialog({ noteId: editorSourceRef.current!.id, emptied: true, after: "list" });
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
    captureOnCloseIfChanged();
    requestVaultFlush();
    editorSourceRef.current = null;
    savedContentRef.current = "";
    contentRef.current = "";
    setEditor(null);
    void reload();
  };

  /** パネル自体を閉じる（エディタからでも一覧からでも）。エディタ表示中は最新本文のIDB保存完了を待つ。 */
  const closePanel = async () => {
    if (editor && emptiedExistingNow()) {
      setDeleteDialog({ noteId: editorSourceRef.current!.id, emptied: true, after: "panel" });
      return;
    }
    if (editor) {
      const ok = await flushSave();
      if (!ok) {
        setCloseBlocked(true);
        return;
      }
    }
    if (autosaveTimerRef.current) {
      clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
    }
    captureOnCloseIfChanged();
    requestVaultFlush();
    onClose();
  };

  /** 一覧からの削除。 */
  const openDeleteFromList = (note: Source) => {
    if (stale) return;
    setDeleteDialog({ noteId: note.id, emptied: false, after: "stay" });
  };

  /** エディタからの削除。未保存分を先に保存し、確認対象の版を確定させる。空にした場合は空メモ確認と同じ1段確認。 */
  const openDeleteFromEditor = async () => {
    const source = editorSourceRef.current;
    if (!source || stale) return;
    if (emptiedExistingNow()) {
      setDeleteDialog({ noteId: source.id, emptied: true, after: "list" });
      return;
    }
    const ok = await flushSave();
    if (!ok) {
      setCloseBlocked(true);
      return;
    }
    setDeleteDialog({ noteId: source.id, emptied: false, after: "list" });
  };

  const handleDeleteDialogClose = (result: { changed: boolean }) => {
    const dialog = deleteDialog;
    setDeleteDialog(null);
    if (!dialog || !result.changed) return; // 編集を続ける／キャンセル：そのまま残る
    // 削除確定：このメモのCaptureは行わず、マーカー投影を依頼して一覧へ反映する。
    discardRef.current = true;
    if (autosaveTimerRef.current) clearTimeout(autosaveTimerRef.current);
    vaultFlushPendingRef.current = true;
    requestVaultFlush();
    if (editorSourceRef.current?.id === dialog.noteId) {
      editorSourceRef.current = null;
      savedContentRef.current = "";
      contentRef.current = "";
      setContent("");
      setEditor(null);
    }
    void reload();
    if (dialog.after === "panel") onClose();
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
    setEditor({ source: null });
    setSaveState("dirty");
    void flushSave();
  };

  const stale = saveBlocked === "stale";
  const editingSource = editor?.source ?? null;
  const emptiedExisting = !!editor && !!editingSource && normalizeNoteContent(content).trim() === "" && editingSource.content.trim() !== "";

  const saveStatusText = (() => {
    if (!editor) return "";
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

  // Memory反映状態（保存状態とは分けて表示する）。件数は出さない。
  const editingDeletedOverlay = !!editingSource && deletedOverlayIds.has(editingSource.id);
  const memoryStatus = (() => {
    if (!editor || !editingSource) return null;
    if (editingDeletedOverlay) return { kind: "deleted-overlay" as const, text: "別の端末で削除されたため、記憶への反映は止まっています" };
    if (isNoteReflecting(editingSource.id)) return { kind: "reflecting" as const, text: "記憶に反映中…" };
    if (isNoteCaptured(editingSource)) return { kind: "captured" as const, text: "記憶に反映済み" };
    const attempt = captureAttempts[editingSource.id];
    if (attempt && attempt.hash === noteContentHash(editingSource.content)) {
      return { kind: "failed" as const, text: "記憶に反映できていません" };
    }
    return { kind: "pending" as const, text: "記憶にはまだ反映されていません" };
  })();
  const noteMemoryLabel = (note: Source): string | null => {
    if (deletedOverlayIds.has(note.id)) return "別の端末で削除されました（この端末の本文は未決定）";
    if (isNoteReflecting(note.id)) return "記憶に反映中…";
    if (isNoteCaptured(note)) return null; // 正常時は一覧に出さない
    const attempt = captureAttempts[note.id];
    if (attempt && attempt.hash === noteContentHash(note.content)) return "記憶に反映できていません";
    return null;
  };

  return (
    <div data-testid="note-panel" className="flex h-dvh flex-col bg-[var(--background)] text-[var(--foreground)]">
      <div className="mx-auto flex w-full max-w-md shrink-0 items-center justify-between px-5 pt-8 pb-4">
        {editor ? (
          <>
            <button
              type="button"
              data-testid="note-back"
              onClick={() => void backToList()}
              className="rounded-full border border-stone-300/70 px-4 py-1.5 text-xs text-stone-600 transition hover:bg-stone-900/5 dark:border-stone-600/60 dark:text-stone-300 dark:hover:bg-white/5"
            >
              一覧へ戻る
            </button>
            <p className="text-xs text-stone-400 dark:text-stone-500">
              {editingSource ? formatNoteDate(editingSource.createdAt) : "新しいメモ"}
            </p>
          </>
        ) : (
          <p className="text-lg text-stone-800 dark:text-stone-100">書き留める</p>
        )}
        <button
          type="button"
          data-testid="note-close"
          onClick={() => void closePanel()}
          className="rounded-full border border-stone-300/70 px-4 py-1.5 text-xs text-stone-600 transition hover:bg-stone-900/5 dark:border-stone-600/60 dark:text-stone-300 dark:hover:bg-white/5"
        >
          閉じる
        </button>
      </div>

      {editor ? (
        <div className="mx-auto flex w-full max-w-md flex-1 flex-col px-5 pb-8">
          <textarea
            data-testid="note-editor"
            aria-label="メモ本文"
            value={content}
            onChange={(event) => handleChange(event.target.value)}
            readOnly={stale}
            autoFocus={!stale}
            placeholder="自由に書いてください"
            className="min-h-0 w-full flex-1 resize-none rounded-2xl border border-stone-300/70 bg-white/70 px-4 py-3 text-base leading-relaxed text-stone-800 outline-none placeholder:text-stone-400 focus:border-stone-500 dark:border-stone-700/70 dark:bg-stone-900/60 dark:text-stone-100 dark:focus:border-stone-400"
          />
          <div className="flex flex-col gap-1 pt-3">
            <p data-testid="note-save-status" className="text-xs text-stone-400 dark:text-stone-500" aria-live="polite">
              {saveStatusText}
            </p>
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
            {memoryStatus && (
              <p data-testid="note-memory-status" className="text-xs text-stone-400 dark:text-stone-500" aria-live="polite">
                {memoryStatus.text}
                {(memoryStatus.kind === "failed" || memoryStatus.kind === "pending") && !stale && (
                  <button type="button" data-testid="note-capture-retry" onClick={() => void retryCapture()} className="ml-2 underline decoration-stone-300 underline-offset-4 hover:text-stone-800 dark:decoration-stone-700 dark:hover:text-stone-100">
                    {memoryStatus.kind === "failed" ? "もう一度反映する" : "記憶に反映する"}
                  </button>
                )}
              </p>
            )}
            <p className="text-xs leading-relaxed text-stone-400 dark:text-stone-500">
              自動で保存されます。返事はしません。閉じると、書いた内容から記憶を作成します。
            </p>
            {editingSource && !stale && (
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
      ) : (
        <div className="flex-1 overflow-y-auto px-5 pb-8">
          <div className="mx-auto flex w-full max-w-md flex-col gap-3">
            {/* design §3.4の二段構え（入り口側）。裏側でAIへ送ることを偽らずに書く。 */}
            <p className="text-xs leading-relaxed text-stone-500 dark:text-stone-400">
              返事はしません。書いた内容は自動で保存され、メモを閉じたときに、利用するAI{aiLabel ? `（いまは${aiLabel}）` : ""}へ送って記憶（Memory）を作成します。
              AIが利用できないときは、保存だけして何も送りません。あとから会話の中で、関係する場面で触れることがあります。
            </p>
            {stale && (
              <p className="text-xs leading-relaxed text-stone-500 dark:text-stone-400">
                保存先が別の画面で切り替わったため、この画面では新しく書けません。再読み込みしてください。
              </p>
            )}
            <button
              type="button"
              data-testid="note-new"
              disabled={stale}
              onClick={() => openEditor(null)}
              className="rounded-2xl border border-stone-300/70 px-5 py-4 text-left text-base text-stone-800 transition hover:border-stone-500 hover:bg-stone-100 disabled:opacity-50 dark:border-stone-700/70 dark:text-stone-100 dark:hover:border-stone-400 dark:hover:bg-stone-900"
            >
              新しく書く
            </button>
            {loadError && (
              <p className="text-xs leading-relaxed text-stone-600 dark:text-stone-300">
                メモを読み取れませんでした。記録は削除も上書きもされていません。
                <button type="button" onClick={() => void reload()} className="ml-2 underline decoration-stone-300 underline-offset-4 hover:text-stone-800 dark:decoration-stone-700 dark:hover:text-stone-100">
                  読み直す
                </button>
              </p>
            )}
            {loaded && !loadError && notes.length === 0 && (
              <p className="text-xs text-stone-400 dark:text-stone-500">まだメモはありません。</p>
            )}
            <div className="flex flex-col">
              {notes.map((note) => (
                <div key={note.id} className="flex items-start gap-2 border-b border-black/5 px-1 py-3 dark:border-white/10">
                  <button
                    type="button"
                    data-testid="note-list-item"
                    onClick={() => openEditor(note)}
                    className="min-w-0 flex-1 text-left transition hover:bg-stone-900/5 dark:hover:bg-white/5"
                  >
                    <span className="block text-xs text-stone-400 dark:text-stone-500">{formatNoteDate(note.createdAt)}</span>
                    <span className="mt-0.5 block truncate text-sm text-stone-700 dark:text-stone-200">
                      {noteExcerpt(note.content) || "（本文なし）"}
                    </span>
                    {noteMemoryLabel(note) && (
                      <span data-testid="note-list-memory-status" className="mt-0.5 block text-xs text-stone-400 dark:text-stone-500">
                        {noteMemoryLabel(note)}
                      </span>
                    )}
                  </button>
                  {!stale && (
                    <button
                      type="button"
                      data-testid="note-delete"
                      aria-label="このメモを削除"
                      onClick={() => openDeleteFromList(note)}
                      className="shrink-0 rounded-full border border-stone-300/70 px-3 py-1 text-xs text-stone-500 transition hover:bg-stone-900/5 dark:border-stone-600/60 dark:text-stone-400 dark:hover:bg-white/5"
                    >
                      削除
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
      {deleteDialog && (
        <DeleteNoteDialog noteId={deleteDialog.noteId} emptied={deleteDialog.emptied} onClose={handleDeleteDialogClose} />
      )}
    </div>
  );
}
