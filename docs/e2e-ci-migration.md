# E2E CI 移行手順（F3段階A）

対象：`docs/e2e-workflow-proposed.yml` を実ワークフロー `.github/workflows/e2e.yml` へ反映する所有者操作。
ワークフローファイルは GitHub App の権限外のため、この反映だけは所有者の GitHub UI 操作になる。
コード差分（spec分類・レポーター・集計・orphan検査・既知失敗レジストリ）は通常のPRで入る。

## 1. 前提の確認（必須チェックの現状）

既存のチェック名は当面維持する。現行ジョブは2つ：

- `test`（`.github/workflows/ci.yml` のジョブid）
- `maintenance-panel`（`.github/workflows/e2e.yml` のジョブid。実体は全spec実行だが名前は旧称のまま）

どちらが必須チェックかはリポジトリ設定でしか分からない。着手前に確認する：

1. GitHub → リポジトリ → **Settings → Branches** → `main` の branch protection rule → 「Require status checks to pass before merging」の一覧に `test` / `maintenance-panel` があるか。
2. 無ければ **Settings → Rules → Rulesets** → `main` 対象の ruleset → 「Require status checks」の一覧も確認する。
3. 結果（必須／必須でない）を記録する。以下の手順はどちらでも成立するが、§4の改名時の扱いが変わる。

## 2. コード差分だけで有効になるもの／ならないもの

| 項目 | コード差分マージ時点 | ワークフロー編集後 |
|---|---|---|
| orphan検査（未分類spec・未配線unit・二重配線） | **有効**。`ci.yml` の `test` ジョブが `scripts/ci/run-tests.mjs` を実行し、その冒頭で `scripts/ci/check-test-orphans.mjs` が走る。PRでは必ず実行される | e2eジョブでも実行（同スクリプト）。push `main` でも実行されるようになる |
| spec分類（4 project名）・JSON/JUnit/HTMLレポート生成・失敗時trace/スクリーンショット | 有効（`e2e/playwright.config.ts` 側の設定。現行ワークフローでも効く） | 同左 |
| `test:vault-registry-ownership`（16件） | 有効（`test:*` スイートとして `test` ジョブで実行） | 同左 |
| 集計ゲート（予定一覧との識別一致、failed/timedOut/interrupted/skipped/never-run の名指し＋赤） | **未有効**。集計スクリプトを呼ぶステップが現行ワークフローに無い。特に skip は Playwright の終了コードが 0 のため、この期間は skip が緑になりうる（現状と同じで、悪化ではない） | 有効（`E2E summary` ステップ、`E2E_REQUIRE_PLANNED=1` / `E2E_REQUIRE_REPORTS=1`） |
| 予定一覧（`planned.json`）・artifact保存 | 未有効（レポートは生成されるが保存されない） | 有効（artifact `e2e-reports-<run_id>-<run_attempt>`、14日保持） |
| 動的時間予算（セットアップ実績から `globalTimeout` 算出） | 未有効。ただし設定側フォールバックで CI 時 `globalTimeout` 30分は効く（ジョブ上限40分より前に Playwright がレポートを書いて止まる） | 有効（予約3分を引いた動的算出＋34分バックストップ） |
| トリガー整理（push `claude/**` 廃止、push `main`＋`workflow_dispatch` 追加） | 未有効（二重トリガーと相互キャンセルは残る） | 有効 |

つまり検証の空白は生じないが、「skip・未実行を赤くする」保証はワークフロー編集が済むまで完成しない。編集はコード差分マージ後なるべく早い同一作業機会に行う。

## 3. 手順

### 3.1 通常手順（コード差分がマージできる場合）

1. コード差分のPRを通常手順でマージする（push・レビュー対応・マージ）。
2. §1で必須チェックの現状を確認する。
3. GitHub UI で `.github/workflows/e2e.yml` を開き、鉛筆アイコン（Edit this file）で全文を `docs/e2e-workflow-proposed.yml` の本文に差し替える。提案ファイルは**ジョブid `maintenance-panel` のまま・`name:` 行なし**の形で書いてあるので、そのまま貼ってよい（必須チェック名は変わらない）。
4. `main` へ直接コミットする（コミットメッセージ例：`e2eワークフロー: 予定一覧・集計ゲート・artifact・動的時間予算（F3段階A、チェック名 maintenance-panel 維持）`）。
5. 次のPRで確認する：
   - ジョブサマリに内訳表（planned / total / passed / flaky / failed / timedOut / interrupted / skipped / never-run / unaccounted、project別）が出ること。
   - artifact `e2e-reports-*` に `results.json` / `planned.json` / `junit.xml` / HTML / 失敗時traceが入ること。
   - ログの「setup elapsed / test-phase globalTimeout」が妥当なこと（セットアップ実時間と予約3分の妥当性はここで初めて測れる）。
   - **ここで初めて、現在のCI失敗が「どのspecの何が、失敗／タイムアウト／未実行のどれか」として名指しできる。**
6. 名指しされた失敗は、原因が特定できたものだけを `e2e/known-failures.json` に原因・所有者・期限・issue付きで登録する。登録しても赤は消えない（skipでも緑化でもない）。原因不明のものは登録しない。保存安全性spec（`vault-*` / `data-lifecycle`）と未実行は、登録しても赤いままである。

### 3.2 現行CIが赤くてコード差分のマージ自体が困難な場合（必須チェックを無効化せず診断を得る）

必須チェックを外したり管理者マージで通したりしなくても、診断は次の順で得られる。マージは診断の後、内訳を見た上での所有者判断とする。

1. **コード差分PR自体の実行が第一の診断**（マージ不要）：
   - `maintenance-panel` ジョブのログ：分類後の project 名（maintenance-ui / harness-contract / heavy-real-scale / mixed-ui-harness）ごとに、list レポーターと github レポーターが失敗テストを名指しする。
   - `test` ジョブのログ：冒頭の orphan検査結果と、スイート別表（`run-tests.mjs` のサマリ）が出る。
   - この段階で分かるのは「どのテストが失敗／タイムアウトしたか」まで。skip・never-run の集計と artifact はまだ無い。
2. **集計表と artifact まで必要な場合は、ワークフロー編集（§3.1 手順3〜4）を先行する**：
   - ジョブidは `maintenance-panel` のままなので必須チェック名は変わらず、ゲートは弱くならない。
   - PR実行はPRブランチ（head）を checkout するため、コード差分PRの実行では集計スクリプトが存在し、サマリ表と artifact が得られる。
   - 一方、push `main` の実行は、コード差分が main に入るまでスクリプト不在で赤くなる。これは想定内であり、PRゲートの弱化ではない。コード差分マージ後に解消する。
3. **PRなしで診断実行したい場合**：編集後は **Actions → e2e → Run workflow** でブランチを指定して手動実行できる（`workflow_dispatch`）。編集前の現行ワークフローにはこの入口が無い。
4. **flake か実失敗かの切り分け**：Actions の該当 run → **Re-run failed jobs** で同一コミットを再実行する。再実行で緑になった場合は「flakyだった証拠」として記録し、既知失敗登録で消したり、緑になったことだけを根拠に原因不明のまま閉じたりしない。

## 4. ジョブ名の改名（任意・後日の別判断）

`maintenance-panel` → `E2E (all specs)` の改名は、実体に合った名前への是正だが、必須チェック名の変更を伴うため段階Aの必須手順ではない。行う場合は次の順序を1回の作業機会の中で守る（検証が無効になる期間を作らない）：

1. `.github/workflows/e2e.yml` のジョブidを `e2e-all-specs` に変え、`name: E2E (all specs)` 行を追加して `main` へコミットする。push `main` トリガーが新名ジョブを main 上で実行し、チェックの存在を証明する。
2. ブランチ保護／rulesetsを更新するまでの間、PRは旧チェック（`maintenance-panel`）待ちで**マージできない**。ブロックされる側に倒れるので、無検証で通る期間は生じない。
3. Settings → Branches（または Rules → Rulesets）で必須チェックを `maintenance-panel` → `E2E (all specs)` に差し替える。
4. §1で `maintenance-panel` が必須でなかった場合は、改名と同じ作業機会に `E2E (all specs)` を必須へ追加し、その間にPRをマージしない。

## 5. 残る注意

- `ci.yml` にも `pull_request` ＋ push（main以外）の二重トリガーがある。ジョブ名 `test` を変えなければ必須チェック移行の問題はなく、トリガーだけの編集で済むが、段階Aの範囲外として別判断とする。なお push 実行では境界テストが `BOUNDARY_BASE` なしで skip されるため、意味のある実行はPR側である。orphan検査はどちらの実行でも走る。
- `ci.yml` は push `main` では走らない（`branches-ignore: [main]`）。orphan検査の「必ず実行」はPRゲートでの保証であり、編集後の e2e ワークフロー（push `main` でも orphan検査を実行）が main 側を補う。
- artifact サイズ（失敗時trace保持）は初回実行で実測し、大きければスクリーンショットのみへ絞る判断をする。
- E2Eが通っても実機確認の代替にはならない：PC Chrome の File System Access、Android OPFS、iOS OPFS・PWA は実機確認項目として残る。
