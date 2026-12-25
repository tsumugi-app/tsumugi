/**
 * DATA_MODEL.md に定義された型のうち、Milestone 1（話すだけで記憶が保存される）に
 * 必要な範囲を実装したもの。
 *
 * Entity（Theme/Person/Emotion/Goal/Idea/Event）と Link の実体生成は
 * MEMORY_ENGINE.md 2.3 Connect / ROADMAP.md Phase 2 のスコープであり、
 * ここでは型としての参照（ID配列）のみを持つ。Phase 1 では常に空配列になる。
 */

import type { WebSearchActivity } from "./webSearchActivity";
import type { RecordDraft } from "./recordDraft";

/** ULID。ソート可能かつ衝突しにくく、Obsidianのファイル名にも使える文字種。 */
export type ID = string;

/** ISO 8601（タイムゾーン付き）。 */
export type ISODateString = string;

export interface Identifiable {
  id: ID;
}

export interface Timestamped {
  createdAt: ISODateString;
  updatedAt: ISODateString;
}

export type MemorySource =
  | "ai-capture"
  | "user-authored"
  | "import"
  | "system-generated";

export type SeedStage = "dormant" | "germinated" | "growing" | "fruited";

/** MEMORY_ENGINE.md 8章。Phase 1 では生成しない（Connect/Inspirationの前提が無いため）が、型は先に用意する。 */
export interface Seed {
  stage: SeedStage;
  plantedAt: ISODateString;
  germinatedAt?: ISODateString;
  germinatedByLinkId?: ID;
  revisitCount: number;
  lastSurfacedAt?: ISODateString;
}

export interface ObsidianMeta {
  /** 直近の書き込み時点でのvault内相対パス。正はindex.json側。 */
  vaultPath: string;
  aliases?: string[];
  tags?: string[];
}

/** MVPでは常に未使用。将来のクラウド同期・マルチデバイス対応用（frontmatterには書き出さない）。 */
export interface SyncMeta {
  deviceId?: string;
  lastSyncedAt?: ISODateString;
  dirty?: boolean;
}

/**
 * 将来の外部データ取り込み（Gmail/写真/PDF/URL等）に備えた、素材の種類を表す軸。
 * 既存の`MemorySource`（Tsumugiのどの仕組みがこのレコードを生成したか）とは意味が異なり、
 * 置き換えるものでもない。今回はこの型と`Metadata`への追加のみを行い、実際に
 * "gmail"等を代入するImporter自体は実装しない（既存パイプラインはsourceTypeを一切設定しない）。
 * `aiProvider`と同じく列挙+`string`の逃げ道を持たせ、新しい取り込み元を追加するたびに
 * この型定義を変更しなくてよいようにする。
 */
export type SourceType =
  | "chat"
  | "manual"
  | "obsidian-import"
  | "gmail"
  | "photo"
  | "pdf"
  | "url"
  | "system"
  | string;

export interface Metadata extends Timestamped {
  id: ID;
  schemaVersion: string;
  aiProvider?: "claude" | "gemini" | "openai" | "local" | string;
  source: MemorySource;
  /** 元の素材が何だったか（Gmail/写真/PDF/URL等）。未設定の場合はMarkdown読み込み時に`source`から推測される（markdown.tsのinferSourceType参照）。 */
  sourceType?: SourceType;
  /** sourceTypeごとの由来情報（messageId・fileName・url等）を自由に持たせるための最小限のbag。 */
  sourceDetail?: Record<string, string>;
  confidence?: number;
  seed?: Seed;
  obsidian?: ObsidianMeta;
  sync?: SyncMeta;
}

export type Persona = "companion" | "coach" | "analyst";

export interface ConversationTurn {
  role: "user" | "ai";
  content: string;
  timestamp: ISODateString;
  /**
   * このAIターンを生成するリクエストで、Web検索が有効化されていたか（`needsWebSearch()`の
   * 判定結果）。実際に検索結果が取得できた・groundingが発生したことを意味するものではない
   * （そのためwebSearchUsedという名前にはしない）。role: "user"のturnには設定しない。
   * 既存Conversationとの後方互換性のためoptional（未設定＝不明として扱う）。
   */
  webSearchRequested?: boolean;
  /**
   * このAIターンでのWeb検索の実使用観測と、プロバイダーが検索結果として返した出典
   * （webSearchActivity.ts、OpenAI先行）。webSearchRequested（検索可能だった）とは別に、
   * 実際に検索したか・どの出典が提示されたかを保持する。出典URLの実在・内容・正確性の
   * 保証ではない。会話データへのadditive保持のみでMarkdownには書かない
   * （端末変更・Vault復元では失われ、その場合は観測情報なし＝unknownとして扱う。
   * 検索未実行とは扱わない）。role: "user"のturnには設定しない。optional（後方互換）。
   */
  webSearchActivity?: WebSearchActivity;
  /** このAIターンは生成の途中で止まった（届いた分だけの本文）。Markdownにはfrontmatterの`interruptedTurns`で保存する。未設定＝完了した応答。 */
  interrupted?: boolean;
  /**
   * このAIターンを生成した直前のユーザー発言が、明示的な記録依頼だったか
   * （`looksLikeRecordRequest()`の判定結果）。Test 27で判明した通り、AI出力の見た目
   * だけを見る`looksLikeRecordFormat()`は短い記録本文を検出し損ねることがあるため、
   * 生成時点でこの事実を確定させ、後続ターンでの記録形式保護に利用する（Test 31）。
   * role: "user"のturnには設定しない。既存Conversationとの後方互換性のためoptional。
   */
  isRecordTurn?: boolean;
  /**
   * 記録汚染対策 段階1：構造化記録の検証済みペイロード（項目・出所・状態・根拠引用）。
   * 会話データへの additive 保持のみで、Vault Markdown へは書かない（往復で失われる。
   * その場合 content の描画済み記録本文だけが残り、出所は失われる）。
   * 派生物であり、本人の新しい発言・独立した証拠として扱わない（recordDraft.ts）。
   * role: "user"のturnには設定しない。既存Conversationとの後方互換性のためoptional。
   */
  recordDraft?: RecordDraft;
  /**
   * 出所メタデータ 方式A：同一端末で記録ペイロードの失効（外部編集・本文編集・
   * 根拠ターン編集等）を検出した痕跡。欠落表示にだけ使う additive フィールドで、
   * Markdown へは書かない。端末変更・Vault復元では痕跡自体が無く表示できない
   * （本文の見た目から記録ターンと推定することはしない）。
   * role: "user"のturnには設定しない。既存Conversationとの後方互換性のためoptional。
   */
  recordProvenanceMissing?: boolean;
}

export interface Conversation extends Identifiable, Timestamped {
  id: ID;
  persona: Persona;
  /**
   * ユーザーがどの入口（「日記」／「会話」）からこのConversationを開始したかという、
   * ユーザー操作によって確定する事実（2026-10-01、Entry Type / Persona / Memory Type
   * 分離整理）。AIが推測するものではなく、入口buttonのhandlerが確定時点の値を
   * そのまま渡す。`persona`（AIの振る舞い）とは別概念——現状は
   * `diary→companion`/`conversation→analyst`という対応だが、これは「現在の既定の
   * 組み合わせ」であり「Entry Typeの定義」ではない。将来、同じentryTypeに異なる
   * personaが対応する組み合わせもありうる。値域は`conversationEntryKind.ts`の
   * `ConversationEntryKind`と同じ（型の循環import（`conversationEntryKind.ts`は
   * `Persona`をこのファイルから取るため）を避けるため、ここでは独立したリテラル型と
   * して定義する）。既存Conversationとの後方互換のためoptional——無いことは不正な
   * 状態ではなく正常なlegacy状態であり、その場合は`conversationEntryTypeOf()`
   * （conversationEntryKind.ts）がpersonaからlegacy fallbackとして推定する
   * （新規Conversationのcanonical classificationにはこのfallbackを使わない）。
   */
  entryType?: "diary" | "conversation";
  startedAt: ISODateString;
  endedAt?: ISODateString;
  turns: ConversationTurn[];
  status: "active" | "captured" | "archived";
  /** このConversationの応答を生成したAI（chatの送信ごとに追加）。端末の記録だけに持ち、Markdownには書かない。未設定＝記録がない以前の会話。 */
  chatProviders?: string[];
  memoryObjectIds: ID[];
  /**
   * 後からConversation Historyの一覧で識別するための短いタイトル（Conversation History
   * Layer 1）。`generateSessionReflection`がReflection本文と同じ1回のLLM callで生成する
   * （title専用の追加callは行わない）。既存Conversationとの後方互換性のためoptional——
   * titleが無いことは不正な状態ではなく、正常なlegacy状態として扱う。Memory titleでも
   * Topic名でもなく、Conversation本体に閉じた表示用の値。
   */
  title?: string;
  /**
   * Beta「過去からの問いかけ」。この会話が、どのMemoryをきっかけに始まったかの追跡用。
   * 通常のConversationでは常にundefined。Vault Markdownへは書き出さない
   * （実行時・IndexedDBの補助情報にとどめ、既存のfrontmatterスキーマは変更しない）。
   */
  promptedMemoryId?: ID;
  /**
   * ホームの前提質問への回答として始まった会話の印（質問ID＋前提カテゴリ）。
   * Captureで「前提質問への回答」として前提候補を積極検討させるために持つ。
   * additiveな補助情報で、Vault Markdownへは書き出さない（promptedMemoryIdと同じ扱い）。
   * 通常のConversationでは常にundefined。
   */
  homeQuestion?: { id: string; category: string };
  /**
   * リアルタイム日記（一日につき一つの会話を、一時保存・再開しながら続ける）。未設定＝通常の日記・会話。
   * 終了日時（endedAt）が無い間は「書きかけ」で、会話の区切り・起動時の自動処理でMemoryを作らない（realtimeDiary.ts）。
   */
  realtimeDiary?: RealtimeDiary;
  /**
   * 出所メタデータ方式Bの先行導入（recordDraftsCompat.ts）：Vault Markdown
   * frontmatter の `recordDrafts` キーの生文字列。互換性保護のためだけに保持し、
   * 保存時に素通しで書き戻す。新しいペイロードの書き出しはまだ行わず
   * （方式Bの書き込み開始は別途判断）、表示・Capture・形成にも使わない。
   * ファイルにキーが無い会話では undefined（キー自体を書かない）。
   */
  preservedRecordDrafts?: string;
  /**
   * 入り口再編・単位1（2026-12-15）：「会話を終える」で終了したが、振り返り
   * （Reflection）の要否判定・生成がまだ完了していない状態。終了確定（endedAt）と
   * 同時に立て、生成成功・生成不要・既存振り返り確認のいずれかで下ろす。生成失敗・
   * Capture失敗・処理中の中断では立ったまま残り、結果カード／履歴詳細から再試行
   * できる（終了・本文保存・Capture済みMemoryには影響しない）。Markdownには
   * `reflectionPending: true` として書く（立っていない会話にはキー自体を書かない）。
   * 旧バージョンはこのキーを読まず、書き戻し時に落とすことがあるが、その場合も
   * 失われるのは再試行の導線だけで、終了状態とMemoryは無事。既存Conversationとの
   * 後方互換のためoptional（未設定＝未完了ではない）。
   */
  reflectionPending?: boolean;
  metadata: Metadata;
}

/**
 * `date`：日記の対象日（YYYY-MM-DD）。日記を始めた時点で、端末のローカル時刻・午前4時区切りで確定する。
 * 発言の実際の日時（turn.timestamp）とは別の値で、後から発言時刻で計算し直さない。Markdownには`diaryDate`として書く。
 * `text`：日記を終えたときにAIが会話全体から書いた日記本文（Memoryとは別の役割。Memoryにはしない）。一度書けたら上書きしない
 * （初期版に作り直しは無い。将来の作り直しは、この値を置き換える別の操作として足す）。Markdownには本文の`## Diary`節と`diaryWrittenAt`。
 * `aiProvider`：本文を書いたAI。端末の記録だけに持つ。
 */
export interface RealtimeDiary {
  date: string;
  text?: string;
  writtenAt?: ISODateString;
  aiProvider?: string;
}

export type MemoryType =
  | "conversation"
  | "diary"
  | "idea"
  | "emotion"
  | "goal"
  | "person"
  | "event"
  | "insight";

/**
 * Time Axis Phase 2（Event Time, v1）。day/month/yearの3段階のみを許可する
 * （「unknown」等のsentinel値は作らない。不明な場合はMemoryObject側の2フィールドとも
 * 未設定にすることで表現する）。
 */
export type EventTimePrecision = "day" | "month" | "year";

/** MEMORY_ENGINE.md 4章 / DATA_MODEL.md §7。Phase 1（Capture）では生成されず、常に空配列。 */
export type LinkAxis = "person" | "time" | "theme" | "emotion" | "place";

export type LinkSource =
  | "auto-exact"
  | "auto-linked"
  | "auto-semantic"
  | "ai-inference"
  | "user";

export interface Link extends Identifiable {
  id: ID;
  sourceId: ID;
  targetId: ID;
  axis: LinkAxis;
  reason: string;
  contrast: boolean;
  strength: number;
  createdBy: LinkSource;
  createdAt: ISODateString;
}

/**
 * Personal Profile v1（Personal Modelの最初の層）。ユーザー自身の明示的な発言だけを根拠にした、
 * 「会話の前提として使う価値が高い安定情報」の候補（claim）。MemoryObjectに付随して保存され
 * （`MemoryObject.profileClaims`、追加のみのoptionalフィールド。IndexedDBバージョンアップ・Vault migration不要）、
 * ProfileFact（現在有効か・過去か・予定か）は、全Memoryのclaimから決定的に計算する派生ビューであり、保存しない
 * （src/lib/profile.ts）。AIの推測（性格・価値観・感情等）は保存しない：`stated`は"explicit"のみ。
 */
export const PROFILE_CATEGORIES_V1 = ["residence", "occupation", "household", "project", "goal", "preference"] as const;
export type ProfileCategoryV1 = (typeof PROFILE_CATEGORIES_V1)[number];
/**
 * 将来のcategory（大切にしていること・長期的な方針・自己認識など、ユーザー自身が明示したもの）を、データ移行なしで
 * 足せるよう文字列として保持する。未知のcategoryは読み込み時に保持するが、v1のviewでは使わない。
 */
export type ProfileCategory = ProfileCategoryV1 | (string & {});
export type ProfileTense = "current" | "former" | "planned";
/** none：通常の言明／began：「〜した・〜になった」という変化の完了／ended：「〜をやめた・辞めた」という終了。 */
export type ProfileChange = "none" | "began" | "ended";
export type HouseholdRelation = "partner" | "child" | "parent" | "sibling" | "pet" | "other";

/**
 * N6 訂正優先（案B、オーナー承認 2026-11-21）。この Memory の本人の発言が、過去の別の記録の
 * 理由・解釈を言い直した（訂正した）という関係。訂正した側の Memory にだけ付く追加情報で、
 * 対象（targetMemoryId）の本文は一切書き換えない。時間で気持ちが変わっただけの変化や、
 * 理由の追加は訂正ではない（検出は lib/correction.ts、コードのみ・AI は呼ばない）。
 */
export interface MemoryCorrection {
  /** ULID。Tsumugiが採番する（LLMは採番しない）。 */
  id: ID;
  /** 打ち消される過去の記録（このリンクで本文が変わることはない）。 */
  targetMemoryId: ID;
  /** 本人の訂正の逐語（evidenceQuotes の一文そのもの）。 */
  quote: string;
  /** 訂正が述べられた時刻（訂正した Memory の statedAt。無ければその date）。 */
  statedAt: ISODateString;
  /** 訂正が述べられた会話。 */
  sourceConversationId: ID;
  /** Tsumugiがこのリンクを保存した時刻。 */
  recordedAt: ISODateString;
  schemaVersion: 1;
}

/**
 * 根拠保存 第1段階（選択レコード、オーナー承認 2026-12-09）：Evidence Boundary の検証を通過して
 * 採用された証拠選択の全件を記録する軽量レコード。
 * 根拠保存 再設計（2026-12-11、保持契約の再確定）：逐語の複製（`evidenceQuotes`）は
 * 保存上限なしで全文字列を保持し、再導出可能性を削除理由にしない。12件は用途に応じた
 * 採用上限の暫定値として採用層（evidenceAdoption.ts）が担う。旧設計（保存12件・
 * 再導出可能な複製の退去）との差は、保持対象を再導出可能性で限定しないこと。
 * 棄却された候補の index は一切記録しない。
 * フィンガープリントは出典発言の照合手段にすぎず、本人の意思や根拠の現在の有効性を保証しない。
 */
export interface EvidenceSelectionRecord {
  /** 由来 Conversation のユーザー発言だけを数えた 0 始まり index（Capture の検証と同じ index 空間）。 */
  index: number;
  /** 出典発言全体の文字数（コードポイント単位）。 */
  sourceChars: number;
  /** 出典発言全体の SHA-256（hex）の先頭 16 桁。偶発的なずれの検出用であり、真正性の証明ではない。 */
  fingerprint: string;
  /** 出典 turn の timestamp（有効な ISO として確認できた場合のみ）。 */
  timestamp?: ISODateString;
}

/**
 * 根拠保存 第1段階（位置情報）：保存された `evidenceQuotes[i]` が、出典発言のどの区間の
 * 複製かを併記する情報。`evidenceQuotes` と同じ順序で対応する。フィンガープリントが合わない
 * 併記情報は無効として捨て、quote 自体は従来の文字列として有効に保つ（fail-soft）。
 * 第1段階では切り出しは常に従来どおり先頭窓のため `start` は 0 になる。
 * 第2段階ステップA（意味の核の引用）以降、quote がエクサープトの場合は `start`／`end` が
 * 出典発言内の実際の区間を指す（先頭窓の quote は従来どおり `start` は 0）。
 */
export interface EvidenceQuotePosition {
  /** 出典発言の index（`EvidenceSelectionRecord.index` と同じ空間）。 */
  index: number;
  /** 出典発言内での開始オフセット（UTF-16 コード単位、`String.prototype.slice` と同じ数え方）。 */
  start: number;
  /** 出典発言内での終了オフセット（UTF-16 コード単位、排他）。 */
  end: number;
  /** 保存された quote 文字列自体の SHA-256（hex）の先頭 16 桁。 */
  fingerprint: string;
}

export interface ProfileClaim {
  /** ULID。Tsumugiが採番する（LLMは採番しない）。 */
  id: ID;
  category: ProfileCategory;
  /** Tsumugiが決定的に作る、同一対象の識別キー（例："residence:千葉"、"household:child:長男"、"project:レンタカー事業"。旧形式の固定枠 residence:primary 等は読み取り時に事実ごとへ読み替える）。 */
  slot: string;
  /** 比較用の短い値（residence:"千葉"、occupation:"A社 営業"）。 */
  value?: string;
  /** ユーザー視点の、時間に依存しない短い言明（「千葉に住んでいる」）。 */
  statement: string;
  tense: ProfileTense;
  change: ProfileChange;
  /** v1は常に"explicit"（ユーザーが明示した内容）のみ。推測（inferred）の値は作らない。 */
  stated: "explicit";
  /** ユーザー発言からの逐語の抜粋（根拠）。 */
  quote: string;
  /** quoteを含むユーザーturnのtimestamp（Recorded Time。事実が成立した時期＝validFromとは別）。 */
  statedAt: ISODateString;
  /** 由来の会話。Capture UPDATEは別Conversationの関連Memoryも更新しうるため、claim自身が持つ。 */
  sourceConversationId: ID;
  /** この事実（または予定）が成立する（した）時期。Event Timeと同じ形式。会話に明示されている場合のみ。 */
  validFrom?: string;
  validFromPrecision?: EventTimePrecision;
  /** Tsumugiがclaimを保存した時刻。 */
  recordedAt: ISODateString;
  confidence?: number;
  /** 根拠turnに本人の明示的な訂正の標識があった（Tsumugiが決定的に付与する。LLMは付けない）。解決層で置き換えの根拠になる。 */
  correctionSignal?: boolean;
  /** 将来"user-authored"（ユーザーが直接追加・修正）を足せる。 */
  origin: "ai-extracted";
  schemaVersion: 1;
}

/**
 * Person Memory v1（Personal Modelの第三者層。Personal Profileとは明確に分離する：
 * Profileはユーザー本人についての安定した前提、Person Memoryは会話に登場する第三者を
 * 人物軸で束ねるための仕組み）。ユーザー自身の発言からgroundedな「人物への言及」だけを
 * 保存する。src/lib/person.ts参照。
 */
export const PERSON_RELATIONS = [
  "spouse",
  "child",
  "parent",
  "sibling",
  "pet",
  "colleague",
  "boss",
  "friend",
  "acquaintance",
  "other",
] as const;
export type PersonRelation = (typeof PERSON_RELATIONS)[number];

/**
 * Userが既存のrelationを明示的に否定・訂正した場合にのみ設定する（v1、person.ts参照）。
 * 「以前は〜だったが今は〜」のような時間変化（Change）はここに含めない
 * （Current State、将来フェーズのスコープ）。
 */
export interface PersonRelationCorrection {
  /** Userが明示的に否定したrelation。 */
  invalidatesRelation: PersonRelation;
  /** Userが明示的に述べた、置き換え後のrelation（無効化のみで置き換えが無い場合は省略）。 */
  replacementRelation?: PersonRelation;
}

export interface PersonMention {
  /** ULID。Tsumugiが採番する（LLMは採番しない）。 */
  id: ID;
  /**
   * v1の安全なgrouping key（`normalizeKey(displayName)`）。恒久的なPerson IDではない
   * ——異なる呼称（「さきさん」と「妻」等）は別のgroupingKeyのまま統合しない。
   */
  groupingKey: string;
  /** Userが実際に使った呼び方（「さきさん」「妻」「長男」「上司」等）。 */
  displayName: string;
  /** Userが明示した場合のみ。カテゴリのみ（性格・感情・関係の良し悪しは含めない）。 */
  relation?: PersonRelation;
  /** このmentionの位置づけ。LLMの自己申告ではなく、quoteに対する決定的な検証を
   *  通った場合にのみ"correction"になる（person.ts参照）。 */
  assertion: "mention" | "correction";
  /** assertion==="correction"の場合のみ設定。 */
  correction?: PersonRelationCorrection;
  /** v1は常に"explicit"（ユーザーが明示した内容）のみ。 */
  stated: "explicit";
  /** USER'S ACTUAL STATEMENTSからの逐語の抜粋（根拠）。 */
  quote: string;
  /** quoteを含むユーザーturnのtimestamp。 */
  statedAt: ISODateString;
  /** 由来の会話。 */
  sourceConversationId: ID;
  /** Tsumugiがこのmentionを保存した時刻。 */
  recordedAt: ISODateString;
  origin: "ai-extracted";
  schemaVersion: 1;
}

/**
 * 人物基本事実シート v1（Personal Modelの第三者層の属性欄）。第三者について、Userが明示した
 * 基本事実（年齢・生年月・学年・所属）だけを、逐語の根拠つきで保存する。性格・感情・人物像・
 * 健康などの推測や機微情報は保存しない。保存は `MemoryObject.personFactClaims`（追加のみの
 * optionalフィールド。IndexedDBバージョンアップ・Vault migration不要）で、シート（現在有効な
 * 基本事実の1〜2行と、読めるMarkdown）は全Memoryのclaimから決定的に計算する派生ビューであり
 * 保存しない（src/lib/personBasicFacts.ts）。年齢は「言われた時点の年齢」であり、現在値へ
 * 換算しない（時点つきで渡す。生年月が分かればそちらを優先する）。
 */
export const PERSON_FACT_KINDS = ["age", "birth", "grade", "affiliation"] as const;
export type PersonFactKind = (typeof PERSON_FACT_KINDS)[number];

export interface PersonFactClaim {
  /** ULID。Tsumugiが採番する（LLMは採番しない）。 */
  id: ID;
  /** PersonMentionと同じ束ね単位（`normalizeKey(displayName)`）。恒久的なPerson IDではない。 */
  groupingKey: string;
  /** Userが実際に使った呼び方（「次男」「さきさん」等）。 */
  displayName: string;
  kind: PersonFactKind;
  /** kind==="age"：言われた時点の満年齢（0〜120）。 */
  ageYears?: number;
  /** kind==="age"：月齢部分（0〜11。quoteに明示された場合のみ）。 */
  ageMonths?: number;
  /** kind==="birth"：生年月（"YYYY-MM"）または生年（"YYYY"）。日は保持しない。 */
  birthYearMonth?: string;
  /** kind==="grade"：学年（「小学3年」「年長」等、決定的な語彙のみ）。 */
  grade?: string;
  /** kind==="affiliation"：所属の短い名前（保育園・学校・勤務先等。quoteに逐語で現れるもののみ）。 */
  affiliation?: string;
  /** Userが明示した場合のみ（PersonMentionと同じカテゴリ・同じgrounding）。 */
  relation?: PersonRelation;
  /** v1は常に"explicit"（ユーザーが明示した内容）のみ。 */
  stated: "explicit";
  /** USER'S ACTUAL STATEMENTSからの逐語の抜粋（根拠）。 */
  quote: string;
  /** quoteを含むユーザーturnのtimestamp。年齢・学年の「時点」はこの時刻（JSTの年月）で示す。 */
  statedAt: ISODateString;
  /** 由来の会話。 */
  sourceConversationId: ID;
  /** Tsumugiがこのclaimを保存した時刻。 */
  recordedAt: ISODateString;
  /** 根拠turnに本人の明示的な訂正の標識があった（Tsumugiが決定的に付与する。LLMは付けない）。 */
  correctionSignal?: boolean;
  origin: "ai-extracted";
  schemaVersion: 1;
}

/**
 * Topic / Current State v1（Personal Modelの時系列層）。あるtopicId（Topic Continuity
 * Phase 1で既に判定済みの継続テーマ軸）について、Userが明示した出来事・状態のgrounded
 * evidenceだけを保存する。AI生成の要約・解釈（statement）は一切持たない
 * ——quoteのみが根拠。src/lib/topicEvent.ts参照。
 */
export interface TopicEvent {
  /** ULID。Tsumugiが採番する（LLMは採番しない）。 */
  id: ID;
  /** 既存のTopic Continuity軸（`MemoryObject.topicId`）をそのまま再利用する。新しいTopic Entityは作らない。 */
  topicId: ID;
  /** USER'S ACTUAL STATEMENTSからの逐語の抜粋（根拠）。要約・言い換えは含めない。 */
  quote: string;
  /** quoteを含むユーザーturnのtimestamp（Message Time）。 */
  statedAt: ISODateString;
  /** 由来の会話。 */
  sourceConversationId: ID;
  /** Tsumugiがこのイベントを保存した時刻。 */
  recordedAt: ISODateString;
  origin: "ai-extracted";
  schemaVersion: 1;
}

export interface MemoryObject extends Identifiable, Timestamped {
  id: ID;
  date: ISODateString;
  types: MemoryType[];
  /**
   * 由来元の会話。ユーザーが直接書いた記憶、Source起点の記憶ならundefined。
   * `sourceId`とは現時点では排他的：Conversation起点のMemoryは`conversationId`のみ、
   * Source起点のMemoryは`sourceId`のみを持つ。両方を同時に持つケースは今回のスコープでは想定しない。
   */
  conversationId?: ID;
  /**
   * 由来元のSource（下記）。Conversationを経由しないMemory（Gmail/PDF/写真/URL/
   * Obsidian Import等の外部データから抽出された記憶）が持つ。`conversationId`とは排他的。
   * Source基盤（今回追加）のみで使う。既存のCapture（会話由来）は一切設定しない。
   */
  sourceId?: ID;
  content: string;
  summary: string;
  keywords: string[];
  themeIds: ID[];
  personIds: ID[];
  emotionIds: ID[];
  goalIds: ID[];
  ideaIds: ID[];
  eventIds: ID[];
  links: Link[];
  /**
   * Beta「過去からの問いかけ」。このMemoryを材料に生成済みの、再訪用の短い問いかけ文。
   * Capture直後に一度だけ生成する（トップ画面表示のたびには生成しない）。
   * 既存Memoryには存在しない可能性があり、その場合はトップ画面の問いかけ候補にしない。
   */
  revisitPrompt?: string;
  /**
   * Topic Continuity Phase 1（基礎のみ、Retrievalへの本格接続はまだ行わない）。
   * 「今後も同じ話の続きとして扱うべきテーマ」をCapture時に軽く判定し、sameTopicと
   * 判定された場合にのみ既存のtopicIdを継承する（無ければ新規発行）。単なる共通語の
   * 一致では設定しない。既存Memoryには存在しない可能性があり（Phase 1では過去Memoryへの
   * 一括backfillを行わないため）、undefinedの場合は「まだTopic未分類」として扱う。
   * `revisitPrompt`と同じ、追加のみのoptionalフィールド（IndexedDBバージョンアップ・
   * Vault migration不要）。
   */
  topicId?: ID;
  /**
   * Time Axis Phase 2（Event Time, v1）。「いつ話したか」（Message Time／Conversation
   * Time Awareness、Phase 1）とは別に、「話している出来事が実際に起きた（起きる）時間」を
   * 持つ。精度に応じた可変長のcalendar date文字列（day: "YYYY-MM-DD"、month: "YYYY-MM"、
   * year: "YYYY"）で、時刻は一切含まない。存在しない時間精度を作らないという原則のため、
   * 出来事の時間が不明・曖昧な場合はeventTime/eventTimePrecisionとも未設定のままにする
   * （`topicId`と同じ、追加のみのoptionalフィールド。IndexedDBバージョンアップ・
   * Vault migration不要）。
   */
  eventTime?: string;
  eventTimePrecision?: EventTimePrecision;
  /**
   * Temporal Phase 1A。このMemoryの根拠となったユーザー発言の時刻（UTC ISO timestamp）。
   * Storage Date（`date`）や出来事の時間（`eventTime`）とは別の概念。
   * Phase 1Aでは保存・復元の土台のみで、Captureはまだ生成しない（Phase 1Bで有効化）。
   * 追加のみのoptionalフィールド（IndexedDBバージョンアップ不要。未設定の既存Memoryは正常）。
   */
  statedAt?: string;
  /**
   * Personal Profile v1。この記憶の元になった会話で、ユーザー自身が明示した「安定した前提」の候補
   * （追加のみ。Capture UPDATEでも既存のclaimは削除しない）。Profile候補が無い会話では未設定（キー自体を持たない）。
   * `eventTime`と同じ、追加のみのoptionalフィールド（IndexedDBバージョンアップ・Vault migration不要）。
   */
  profileClaims?: ProfileClaim[];
  /**
   * Person Memory v1。この記憶の元になった会話で、ユーザー自身が明示した第三者への言及の候補
   * （追加のみ。Capture UPDATEでも既存のmentionは削除しない）。候補が無い会話では未設定
   * （キー自体を持たない）。`profileClaims`と同じ、追加のみのoptionalフィールド
   * （IndexedDBバージョンアップ・Vault migration不要）。
   */
  personMentions?: PersonMention[];
  /**
   * 人物基本事実シート v1。この記憶の元になった会話で、ユーザー自身が明示した第三者の
   * 基本事実（年齢・生年月・学年・所属）の候補（追加のみ。Capture UPDATEでも既存のclaimは
   * 削除しない）。候補が無い会話では未設定（キー自体を持たない）。`personMentions`と同じ、
   * 追加のみのoptionalフィールド（IndexedDBバージョンアップ・Vault migration不要）。
   */
  personFactClaims?: PersonFactClaim[];
  /**
   * Topic / Current State v1。この記憶の元になった会話で、ユーザー自身が明示した
   * topicId軸上の出来事・状態のgrounded evidence候補（追加のみ。Capture UPDATEでも
   * 既存のeventは削除しない）。候補が無い会話・topicIdが未確定の会話では未設定
   * （キー自体を持たない）。`personMentions`と同じ、追加のみのoptionalフィールド
   * （IndexedDBバージョンアップ・Vault migration不要）。
   */
  topicEvents?: TopicEvent[];
  /**
   * この記憶の根拠になった、ユーザー自身の発言からの逐語quote（Capture Evidence Boundaryを
   * 通過したもの）。「どのConversation（`conversationId`）の、どのユーザー発言を根拠に生成されたか」を
   * 後から追跡するための付随情報（追加のみ。Capture UPDATEでは既存quoteを残したまま足す）。
   * 通常のRetrieval・生成には使わない（Explicit Memory Search＝memorySearch.tsの検索対象とChatへ渡す逐語抜粋には使う）。無いMemory（従来のMemory含む）は未設定（キー自体を持たない）。
   * `topicEvents`と同じ、追加のみのoptionalフィールド（IndexedDBバージョンアップ・Vault migration不要）。
   */
  evidenceQuotes?: string[];
  /**
   * N6 訂正優先（案B）。この Memory の本人の発言による、過去の記録への訂正リンク（追加のみ。
   * Capture UPDATEでも既存のリンクは削除しない）。訂正が無い会話では未設定（キー自体を持たない）。
   * `evidenceQuotes`と同じ、追加のみのoptionalフィールド（IndexedDBバージョンアップ・Vault migration不要）。
   * 古い Vault の Memory には無い（＝従来どおり扱う）。
   */
  corrections?: MemoryCorrection[];
  /**
   * 根拠保存 第1段階（オーナー承認 2026-12-09）：検証を通過した証拠選択の全件記録（追加のみ。
   * Capture UPDATEでは和集合でマージする）。採用上限（暫定12件）を超えた選択もここには残り、
   * 対応する quote 文字列も保存層に全件残る（2026-12-11 保持契約の再確定）。
   * `corrections`と同じ、追加のみのoptionalフィールド（IndexedDBバージョンアップ・Vault migration不要）。
   * 古い Vault の Memory には無い（＝従来どおり扱う）。通常のRetrieval・生成・訂正検出には使わない。
   */
  evidenceSelection?: EvidenceSelectionRecord[];
  /**
   * 根拠保存 第1段階：`evidenceQuotes` と位置で対応する併記情報（追加のみ）。配列の長さが
   * `evidenceQuotes` と一致する場合だけ意味を持つ（部分的な対応付けは保存しない）。
   * `evidenceSelection`と同じoptionalフィールド。古い Vault の Memory には無い。
   */
  evidencePositions?: EvidenceQuotePosition[];
  metadata: Metadata;
}

/**
 * Source基盤（最小構成）。ユーザーが外部から持ち込んだ原資料そのものを保持するレコードで、
 * MemoryObject（Tsumugiが「覚えている」と判断した抽出済みの断片）とは明確に分離する。
 * Importしたものを自動的にすべてMemory化はしない、という設計方針の境界にあたる型
 * （DATA_MODEL.md §9.2 / STORAGE.md §5 参照）。
 *
 * 今回のスコープは「Tsumugi Coreが保存できる状態」までであり、MemoryObject/Conversationのような
 * `metadata: Metadata`は持たせない最小構成にとどめる（schemaVersion/aiProvider/confidence等は
 * 今回追加しない）。Importer・Vault保存・Source検索・Memory自動抽出は本型の実装対象外。
 */
export interface Source extends Identifiable, Timestamped {
  id: ID;
  /** 原資料の種類。既存の`SourceType`をそのまま使う（Metadata.sourceTypeと同じ語彙）。 */
  sourceType: SourceType;
  title: string;
  /** 原資料から抽出済みのプレーンテキスト（メール本文・PDF抽出テキスト・OCR結果等）。 */
  content: string;
  /** sourceTypeごとの由来情報（messageId・fileName・url等）を自由に持たせる最小限のbag。 */
  sourceDetail?: Record<string, string>;
  /** 実体ファイル（PDF・写真等）がある場合のみ設定。Attachment本体は今回のスコープ外。 */
  attachmentId?: ID;
}

/**
 * Importerが用意すべき最小入力。`id`/`createdAt`/`updatedAt`はTsumugi側の記帳情報であり、
 * Importerの関知することではない（`createSource()`が一元的に生成する。src/lib/source.ts参照）。
 * SourceDraft専用のフィールドは追加せず、`Source`からこの3つを除いただけの形にとどめる。
 */
export type SourceDraft = Omit<Source, "id" | "createdAt" | "updatedAt">;

/**
 * Importer共通の最小インターフェース。外部データ（Input）を受け取りSourceDraftを返すだけの
 * 関数型で、Gmail/PDF/URL/Obsidian/Photo等どのImporterもこの形に載る。id生成・永続化・
 * File System Access API操作にはImporter自身は一切関与しない（createSource()/persistSource()の
 * 責務。src/lib/source.ts参照）。
 */
export type Importer<Input> = (input: Input) => Promise<SourceDraft>;

/**
 * Retrieval Engine（ARCHITECTURE.md）がAIへ渡す軽量な記憶の形。
 * トークン節約のため content は含めない（summary で十分という DATA_MODEL.md の設計意図通り）。
 */
export interface RetrievedMemory {
  id: ID;
  /** Conversation／記録日時。出来事日時とは区別する。 */
  date: ISODateString;
  eventTime?: string;
  eventTimePrecision?: EventTimePrecision;
  summary: string;
  keywords: string[];
  /**
   * Connect（Phase 2, ROADMAP.md）が生成したLinkを経由してこの記憶が追加された場合のみ設定される
   * `Link.reason`。Tsumugiが過去に、別の2つの記憶を照合して見出した仮説であり、事実ではない。
   * 直接一致（キーワード/bigram）で見つかった記憶には付かない。
   */
  linkReason?: string;
  /**
   * Beta「過去からの問いかけ」起点Memory連携。この会話が`Conversation.promptedMemoryId`を
   * きっかけに始まった場合、そのMemoryにだけtrueが付く（検索スコアとは無関係に含まれる）。
   * `linkReason`（Connectの仮説）とは意味が異なるため流用しない。
   */
  isOriginMemory?: boolean;
  /**
   * 元MemoryObjectの`metadata.source`。このMemoryが「ユーザー自身の発言由来」「AIが会話から
   * 抽出・要約したもの」「Import由来」等のどれかをGemini側まで運ぶための最小限の由来情報。
   * `source`の値自体は、その内容が現在の外部事実として検証済みであることを意味しない
   * （特に"ai-capture"はAIによる要約であり、外部事実の検証ではない）。既存Memoryとの
   * 後方互換性のためoptional（未設定＝由来不明として扱う）。
   */
  source?: MemorySource;
  /**
   * Retrievalのノイズ抑制（analyst向け）。このMemoryが今回のクエリとの関連度で選ばれた
   * "direct"（scoreMemoryベースの直接一致）か、関連度とは無関係に「あえて遠いMemory」として
   * 選ばれた"divergent"（retrieval.tsのselectDivergentMemories、既定では自動投入しない）か。
   * companion/coach（retrieveRelevantMemories本体）が返すMemoryには常にdirectしか無いため、
   * 後方互換性のためoptional（未設定＝direct相当として扱ってよい）。Gemini向けのprompt本文
   * （buildRetrievedMemoriesSection）には現時点では渡していない、調査・表示用の内部情報。
   */
  matchType?: "direct" | "divergent";
  /**
   * 会話品質改善 第1段階（memoryContext.ts）。会話のRetrievalが`includeContext`で求めたときだけ付く、送信用の一時的な値（保存しない）。
   * `persons`：その記録で本人が話題にした人（personMentionsの呼び方のまま）。`quote`：要約に無い、本人の発言（evidenceQuotes）の一文。
   */
  persons?: string[];
  quote?: string;
  /**
   * 質問の目的に応じた関連性（recordRelevance.ts、会話の画面が`purposeRelevance`で求めたときだけ）。記録の言い回しから自動でつけた短い性質
   * （「過去の記録を尋ねただけ」など）。本人が確かめた分類ではない。送信用の一時的な値（保存しない）。
   */
  trait?: string;
  /**
   * N6 訂正優先（案B 消費側）。この記録の理由・解釈が、その後本人に言い直されているときに付く送信用の一時的な値（保存しない）。
   * `quote` は訂正した本人の逐語。打ち消された解釈を「今の本人の理由」として単独で使わせないための注記
   * （memoryContext.ts が固定文で描く）。会話の Retrieval（purposeRelevance）が付け、route が形と長さだけ検証する。
   */
  correctionNote?: { quote: string };
}

export const SCHEMA_VERSION = "0.1";
