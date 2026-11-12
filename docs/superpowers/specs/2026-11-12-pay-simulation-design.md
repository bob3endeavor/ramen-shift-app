# 薪資模擬（従業員向け給与シミュレーション） 設計

**日付:** 2026-11-12
**ブランチ:** `worktree-pay-sim`
**前提:** 本機能は打卡照合ブランチ（`.claude/worktrees/attendance-reconciliation`、main 未マージ）の
`時薪設定` / `N月工時統計總表` には**一切触れない**。それらは正式な給与計算システムであり、本機能の
個人試算とは完全に別物。

---

## 0. 機密データ

本機能は実在する従業員の氏名・自己申告の時薪・勤務実績・目標金額を試算表の新規分頁に記録する。
実データ（氏名・時薪・金額・スプレッドシート ID・API トークン）を外部へ出さない。テスト・サンプル・
コミットメッセージには架空の値だけを使う。以下は**読み取りも含めて一切アクセスしない**：

| 対象 | 理由 |
|---|---|
| `frontend/js/config.js` | `API_TOKEN` / `API_URL` / `GOOGLE_CLIENT_ID` / `LIFF_ID` の実値 |
| `apps-script/.clasp.json` | スクリプト ID（`.clasp.json.example` のみ参照可） |
| Script Properties | `API_TOKEN` / `JOIN_CODE` / LINE トークン / `ADMIN_EMAILS` 等 |
| 試算表の実データ | 実名・時薪・勤務実績・Email |

このリポジトリは公開されている。GAS への貼り付け・デプロイは認証が必要なため、ユーザーが手動で実施する。

---

## 1. なぜ作るか

員工頁（`frontend/liff-shift.html`）は勤務時間を時數でしか見せていない。`README.md:359-363` と
`docs/REQUIREMENTS-auth-payroll.md:150-162` が「時薪與金額試算は本期不做。`getMonthHours` を
`getMonthTotal` に拡張すればよい」と先送りした部分を回収する。本人が時給と月間収入目標を入れ、
「今月いくら／目標まであといくら／あと何時間／あと何回シフト」をスマホで把握できるようにする。

**これは実際の給与計算ではない。** 本人の自己申告による個人的な見積りであり、正式な給与額と一致する
保証はない。

---

## 2. 既存の正式な給与システムとの関係（最重要）

正式な給与計算システムは `.claude/worktrees/attendance-reconciliation/`（ローカルのみ・main 未
マージ・前端未デプロイ）の打卡照合である。`時薪設定` 分頁（平日／假日／國定假日／加班の4区分・
管理者専用）と `N月工時統計總表`（支給根拠の台帳）を持つ。

本機能はこれに**一切触れない**（読まない・書かない・参照しない）。本人が入れる時給は `時薪設定` とは
**完全に別物の個人設定**。月份分頁は**読むだけ**（`getBackgrounds` / `getDisplayValues` のみ、
`setValue` を呼ばない）。

両者が食い違う理由も画面に明示する：`04 工時試算` / `05 本月時數排名` の土台
`monthMinutesByPerson_()`（`apps-script/Code.gs:3100`）は色を見ておらず未確定の希望シフトも
加算するため、確定色のみを数える薪資模擬は**同じ月でも時數が小さくなる**。

---

## 3. 確定した設計判断

| 論点 | 決定 |
|---|---|
| 「勤務実績」の定義 | 背景色が確定（黄・緑）のセルだけ。`cellColorStatus_()==='confirmed'` かつ時刻2つが読めるもの。排休（灰）と未確定（色なし）は除外 |
| 設定の保存先 | 試算表の非表示分頁（新設2枚）。`LINE綁定` と同じ upsert パターン |
| 班別の出し方 | 本人の確定実績の時間帯から自動抽出（start-end で重複排除） |
| 対象者 | `isTipShareStaff_` と同じ基準（職稱に「正職」「支援」を含む人を除外。組長・空欄は対象内） |
| 対象外の見え方 | タブ自体を出さない |
| 画面の置き方 | 本物のタブバーを新設（`排班` / `薪資模擬`） |

### 自分で決めた前提（要件に明記が無かったもの）

1. **休憩控除なし。** 既存に休憩控除のロジックが無い（`shiftMinutes_` = 終了 − 開始、`Code.gs:1128`）。
   独自ルールは既存の時數と食い違うため踏襲しない。画面に「時數不扣除休息時間」と注記。
2. **確定実績0件の月**は `PRESET_DEFS`（平日の閉店 21:30 基準）にフォールバックし「參考值」と注記。
3. **端数**：時間は小数1桁（既存 `round1_`）、金額は整数四捨五入、達成率は整数%。
4. **跨日シフト**（終了 ≤ 開始）は既存どおり 0 分。
5. **過去月の時給**はその月の行に記録された値（carry-forward、§4 参照）。

---

## 4. データ構造（新規追加のみ・既存は変更しない）

非表示の分頁を2枚新設。`LINE綁定`（`Code.gs:1344-1420`）の `sheet取得/作成 → readAll → upsert` を
写し、`hideSheet()` する（`hideEmailColumn()` と同じ思想）。

- **`薪資模擬設定`**（1人1行）: 姓名 ｜ 時薪(員工自填) ｜ 更新時間
- **`薪資模擬目標`**（1人×1年月で1行）: 姓名 ｜ 年月 ｜ 月收入目標 ｜ 更新時間

主キーは**姓名**（`who.name` のみ。前端が送る姓名は見ない）。1行目に「此分頁為員工自填的個人試算
設定，與正式薪資無關」と書き `時薪設定` との混同を防ぐ。

**翌月の引き継ぎ**：対象年月の行が無ければ直近の過去の年月の目標を初期値として返す
（`goalInherited: true`）。保存はしない。`儲存設定` を押した時だけ行ができる。

---

## 5. 後端実装（`apps-script/Code.gs`）

新規 action 2本。どちらも先頭で `if (who.role !== 'employee') return 'employee_only'`、続けて
`if (!isTipShareStaff_(who.roleTitle)) return {ok:true, eligible:false}`。

### `GET ?action=getPaySim&month=YYYY-MM` → `handleGetPaySim_` / 純データ関数 `paySimData_(who, p)`

- `resolveMonthWindow_(p)`（`Code.gs:3074`）で月と `throughDay` を決める — 既存2つの集計と同じ窓を
  使うため必ず通す
- `monthSheet_()` → `getRoster_()` で本人の行を特定 → その1行だけ `getDisplayValues()` +
  `getBackgrounds()`（読み取り2回・1行＝安価）
- ヘッダーが 1..throughDay の数値でない列は飛ばす（跨月ミラー列の除外。`monthMinutesByPerson_:3112`
  と同じガード）
- `cellColorStatus_()==='confirmed'` かつ `parseShiftCell_()` が時刻2つを返す列だけ採用
- 返す形：
  ```
  { ok, eligible:true, month, isCurrentMonth, throughDay, availableMonths,
    hourlyWage: number|null, monthlyGoal: number|null, goalInherited: bool, goalFromMonth?,
    entries: [{date, day, start, end, minutes}], minutes, hours, days,
    note?: 'month_sheet_not_found'|'staff_not_found_in_month_sheet' }
  ```
- `rankingPublicRow_`（`Code.gs:3199`）の流儀どおりフィールドを1つずつ手で詰める（名簿行を展開して
  Email を漏らさないため）。他人のデータは含めない

### `POST action=setPaySim` body `{hourlyWage?, month?, monthlyGoal?}` → `handleSetPaySim_`

- 検証：`hourlyWage` 0〜10000 の整数（`bad_wage`）、`monthlyGoal` 0〜10000000 の整数（`bad_goal`）、
  `month` は `^\d{4}-(0[1-9]|1[0-2])$`（`bad_month`）。**空文字を `Number('')`=0 にしない**
  （未マージブランチが踏んだ穴。`attendance.js:626-633` のコメント参照）
- `LockService.getScriptLock()` + `tryLock(10000)`、失敗は `busy_try_again`。**入れ子にしない**
  （同一実行内の2回目の `tryLock` は通らない）
- 成功時は `paySimData_` と同じ形を返し、前端が往復なしで再描画できるようにする

### その他

`handleBootstrap_`（`Code.gs:2755`）に `out.paySim = paySimData_(who, {});` を `out.ranking` の隣に
1行（`/exec` は1往復1〜2秒なので同梱する既存方針）。`CODE_VERSION`（`Code.gs:53`）を上げる。
`selfTest()`（`Code.gs:3624`）に純関数のアサーション追加（金額正規化・年月の正規表現・carry-forward
の選択ロジック）。

---

## 6. 前端実装

### `frontend/js/pay-sim.js`（新規）

計算だけの純粋モジュール。DOM を触らない。末尾に
`if (typeof module !== 'undefined') module.exports = {...}` で Node からテスト可（未マージ
ブランチの `Attendance.gs` が実証済み）。

- `estIncome(minutes, wage)`
- `progressPct(income, goal)`（100%上限）
- `remainingAmount` / `remainingHours`（達成済みは 0）
- `shiftsNeeded(remaining, perShift)`（CEILING）
- `namedShiftTypes(entries, presets, dayMax)`

0除算・null・負値を全部ここで吸収する。

### UI 方向（STEP 2.5 で承認済み）

3方向（A 食券＝ドットマトリクス進度 / B 看板ダッシュボード＝円形プログレス / C 進度優先バナー＝
フルブリード・ゲージ）のモックアップをユーザーに提示し、**B 看板ダッシュボード**に決定。さらに
「設定を触ってから下の結果が変わるのを見たい」という要望で、**`⚙ 設定` を一番下から `08` の直前に
移動**した（確定版モックアップ：`v2-dashboard.html`、使い捨てなのでリポジトリには無い。この節が
正本）。

- **ヒーロー**（`06` の先頭）：`.hours-card.primary` 相当の暗色タイルの中に、円形プログレス
  （SVG `<circle>` 2本、`stroke-dasharray`/`stroke-dashoffset` で達成率を表現。背景は `#2c3a32`
  固定値＝`.pay-table` の罫線色と合わせた新規トーン、前景は `var(--yuzu)`）＋その脇に大きな金額
  （預估累積收入）。下に月選択 `<select>`
- 横スクロールの統計チップ（總工時／出勤天數／我的時薪／還需要工時）
- **`⚙ 設定`（我的時薪・每月收入目標・`儲存設定`）を `08` の直前に配置**（`07` の後、`08` の前）。
  ここで値を変えて保存すると、往復なしで上の金額・円形プログレスと下の `08` が両方再描画される
- `08 還需要上幾次班？` — 班別ごとに2枚タイル（名称／時間帯／次數／可賺收入）
- `09 本月出勤明細` — `.preview-wrap` の中に表（日期／班別／工時／預估收入 ＋ 總計行）。空状態あり
- `.note`：「此頁面為個人收入試算，非實際薪資計算。」＋確定色のみ集計＋休憩を引かない旨

その他の骨格は変更なし：
- `#appMain`（L111）直下に `<nav class="tab-bar" id="tabBar">`（`排班` / `薪資模擬`）、既存の
  `00`〜`05` を `<div class="tab-panel" id="tabShift">` で包む
- `薪資模擬` タブのボタンは既定で `hidden`。`eligible:true` を受けて初めて出す
- `?v=` を4ファイル全部更新（`liff-shift.html` / `index.html` / `admin.html` /
  `docs/richmenu.html`）。`docs/richmenu.html:70` は古い日付のまま残っているので揃える

### `frontend/css/style.css`

末尾に `/* ---------- 薪資模擬 ---------- */` ブロック。`.tab-bar` / `.tab-btn` / `.tab-btn.is-on` /
`.tab-panel[hidden]` を移植（未マージ `admin.html` の4ルールが先例）。入力は `.remind-fields` /
`.remind-field` / `.rf-label` / `.btn-primary` / `.remind-msg` を流用。明細表は `.preview-wrap` の
中に `.pay-table` を新設（`table.matrix` は 9.6px で金額に小さすぎるため 12px）。円形プログレスは
新規 `.hero-tile` / `.hero-ring` / `.hero-text` ＋ 統計チップ用の新規 `.chip-strip` / `.chip`、
必要シフトの2枚タイル用の新規 `.need-grid` / `.need-tile`。**色トークンは既存のみ**（進捗の前景は
`var(--yuzu)`、金額は `var(--chili-dark)`、補助テキストは `var(--ink-soft)` 系）。新しい色変数は
増やさない。モックアップの確定版は `v2-dashboard.html`（使い捨て、リポジトリ外）を参照。

### `frontend/js/app.js`

- `showOnly()`（L144-149）の `submitBar` 操作を `updateSubmitBar()` に切り出し、タブ切替からも呼ぶ。
  `薪資模擬` タブでは「送出班表」バーを隠す
- `state.paySim` / `state.paySimMonth` を追加
- `loadPaySim` / `applyPaySim` / `renderPaySim` / `savePaySim` / `demoPaySim` を
  `loadRanking`(L1084) / `renderRanking`(L1168) / `demoRanking`(L1016) の隣に並べる
- `renderAll()`（L1499）に `renderPaySim();` を1行
- `state.preload` に `paySim: boot.paySim` を L309 と L448 の2か所（必ずペア）、`enterApp()`
  （L494-506）に preload 分岐
- 試算表由来の文字（班別セル原文など）は必ず `esc()`（L70-79）を通す（コミット `e8d60c2` で塞いだ穴を
  再発させない）
- 班別の命名は `PRESET_DEFS`（L13-18）＋ `dayMax()`（L66）を参照。定義を二重に持たない

### `frontend/js/demo-data.js`

`DEMO_PAY_SIM` を追加。乱数を使わず決定的に。`DEMO_MONTH_MINUTES`（L51）と矛盾しない値。

### テスト

`tests/pay-sim.test.cjs` を新規作成し `package.json` に
`"test": "node --test \"tests/*.test.cjs\""`（`check` と共存）。後端の純関数は `selfTest()`。

---

## 7. 作業順序

| STEP | 内容 | ゲート |
|---|---|---|
| 0 | 本設計書を書いてコミット | **完了**（commit `5d07446`） |
| 1-2 | 調査・設計（完了済み。本書がその成果） | — |
| 2.5 | UI モックアップ HTML で確認を取る。`frontend-design` で方向性 → `ui-ux-pro-max` で Design System に落とす。スマホ幅で実物に近い静的 HTML を作り承認を得る | **承認済み**。B 看板ダッシュボード＋設定を08の前に移動（§6「UI 方向」参照） |
| 3 | 個人設定の保存（分頁2枚・`getPaySim`/`setPaySim` の設定部分） | **完了**（commit `1159975`） |
| 4 | 確定実績の取得・集計（`confirmedMonthEntries_`） | **完了**（commit `28c274c`） |
| 5 | 収入シミュレーションの計算（`pay-sim.js` ＋ テスト） | **完了**（commit `6805bff`） |
| 6 | 必要シフト回数（班別自動抽出 ＋ テスト） | **完了** |
| 7 | タブ新設・画面実装 | **完了**（commit `0363a9b`） |
| 8 | スマホ対応の詰め | **完了**（commit `a6fdd86`） |
| 9 | テスト・既存機能への影響確認 | **完了**（自動テスト・差分の静的点検。実機/GAS確認は§8「ユーザーにお願いすること」） |

STEP 7 のタブ化は既存 HTML を包み直すので、既存の排班機能に触る唯一の変更。実施前に差分を提示する。

---

## 8. 検証方法

**自動（こちらで実施）**
```bash
npm run check      # GitHub Pages のガード（.nojekyll と Liquid 記号）
npm test           # pay-sim.test.cjs（金額・切り上げ・100%上限・0除算のルール）
```

**視覚確認（こちらで実施）** — STEP 2.5 のモックアップ HTML（scratchpad の使い捨て。`config.js` を
読み込まずデータをハードコード）をスマホ幅 390px で確認。`DEMO_PAY_SIM` と同じ値を使い本番の描画と
一致させる。

**ユーザーにお願いすること**
1. GAS エディタに `Code.gs` を貼り付け →「デプロイを管理」→ 新バージョン →「デプロイ」（保存だけでは
   反映されない）
2. `selfTest()` を1回実行し通ったことを確認
3. `?action=ping` の `version` が新しい `CODE_VERSION` になっているか確認
4. 示範模式でローカル確認する場合のみ：`config.js` の `API_URL` を一時的に `PASTE_...` に戻して
   `npm run dev` → 終わったら元に戻す（こちらでは触らない）
5. 実機（LINE から員工頁を開く）での最終確認

**既存機能の回帰**
1. 送出班表：日付選択 → 班別選択 → `確認設定` → `送出班表` が通る
2. 排休が書ける／`刪除這天` が効く
3. `04 工時試算` の月プルダウン切替が動く
4. `01 本週班表`（確定色の表示）が従来どおり
5. `05 本月時數排名` の数字が変わっていない
6. `排班` ↔ `薪資模擬` の往復で「送出班表」バーの出入りが正しい
7. `admin.html` が正常に開く
8. 正職の人（対象外）で `薪資模擬` タブが出ないこと

**書き込みをしていないことの確認** — 新規コードに月份分頁への `setValue` / `setBackground` が無いこと、
`時薪設定` / `工時統計總表` / `打卡` に触れていないことを grep で確認する。

---

## 9. リスク・既知の制約

1. 店長が色を付け忘れた日は 0 時間になる。確定色を実績の定義にした帰結。`.note` で明示。
2. 未マージの打卡照合ブランチと衝突する：`doGet` の action 追加1行、`?v=` の番号、README。合流時は
   手で解消（`?v=` は main 側＝新しい日付を採る）。
3. 時給が試算表に書かれるので、非表示を解除すれば店長から見える。分頁名と1行目の注記で「本人の
   自己申告・正式な薪資とは無関係」と明示。
4. 本人が入れた時給は正式な給与と一致しない。これは仕様（個人試算）。
5. 過去月はその月に記録された時給で試算される（変更前の月は古い値のまま）。模擬としては自然だが、
   設定欄のラベルを「對象月份的時薪」と読める形にする。
6. 添付画像が未着のため UI はテキスト仕様＋既存 UI から構成。STEP 2.5 でユーザーとすり合わせる。

---

## 10. やらないこと

- 正式な給与情報（`時薪設定` / `N月工時統計總表` / `打卡明細`）へのアクセス・変更
- 管理者向け UI の追加／打卡照合ブランチのマージ
- 既存の `getMonthHours` / `getMonthRanking` / `getConfirmedWeek` の挙動変更
- 他人の時給・目標・金額を見せる経路
- `config.js` / `.clasp.json` / Script Properties / 試算表の実データへのアクセス
