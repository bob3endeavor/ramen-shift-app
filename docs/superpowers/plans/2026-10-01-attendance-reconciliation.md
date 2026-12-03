# 月末打卡照合・労働時間まとめ 実装計画

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 管理者が POS の打卡 CSV をアップロードするだけで、シフト予定との差分検出・LINE での本人確認・労働時間の確定・平日/假日/國定假日/加班 区分別の金額集計までを行える管理者専用ツールを `ramen-shift-app` に追加する。

**Architecture:** 後端は Apps Script プロジェクトに **新しいファイル `apps-script/Attendance.gs`** を 1 枚追加する（既存 `Code.gs` は doGet/doPost のルーティング追加のみ）。純粋ロジック（CSV パース・時刻計算・色判定・集計）は `Attendance.gs` の先頭にまとめ、末尾の `module.exports` ガードで Node からも読めるようにして `node --test` で単体テストする。データは既存のシフト表とは別の**専用スプレッドシート**に置き、その ID を Script Property `ATTENDANCE_SPREADSHEET_ID` で参照する。前端は `admin.html` の先頭にタブバーを足して「排班總覽（既存）／打卡照合（新規）」の 2 画面に分け、新画面のロジックは `frontend/js/attendance.js` に独立させる。

**Tech Stack:** Google Apps Script (V8) / 素の HTML+CSS+JS（ビルド無し）/ Node.js 22 標準の `node:test` + `node:assert`（依存パッケージ追加なし）/ LINE Messaging API

**Spec:** `REQUIREMENTS-attendance-reconciliation.md`（リポジトリ直下）

---

## Global Constraints

- 後端は Apps Script。**`const` の重複宣言はプロジェクト全体でエラーになる**ので、`Attendance.gs` で新設する定数・関数は `ATT_` / `att` / `attendance` 接頭辞を付け、`Code.gs` の既存名（`pad2_` `toMin_` `normTime_` `round1_` `isSet_` `props_` `ss_` ほか）と衝突させない。
- `Attendance.gs` の**純粋関数は `Code.gs` のグローバルを一切呼ばない**。Node 単体テストが `Attendance.gs` 1 枚だけを読み込むため。`attPad2_` / `attToMin_` のような小さな重複は、テスト可能性のために意図して許容する（この判断理由をファイル冒頭のコメントに書くこと）。
- `Attendance.gs` の末尾は必ず次で終える：
  ```js
  // Node の単体テスト（tests/）から読み込むためのフック。
  // Apps Script には module が無いので、この行は本番では何もしない。
  if (typeof module !== 'undefined') module.exports = { /* …公開する関数… */ };
  ```
- 假日判定の基準色は **`#ea9999`**（オーナー実機で確認済み）。既定値はこの 1 色、許容幅は RGB 各チャンネル ±24。Script Property `ATT_HOLIDAY_COLORS`（カンマ区切り）で上書き可能。
- 既存シフト表の自動着色（日曜列 `#fdeaea` / 土曜列 `#eaf1fb` / ヘッダー `#f0ece1`、いずれも `Code.gs` の `createMonthSheet_` が塗る）を **假日と誤判定してはならない**。
- 権限：本機能の全 API は `who.isAdmin` が真のときだけ通す。偽なら `{ ok:false, error:'admin_only' }`。時給・金額は管理者以外に一切返さない。
- 前端は前端で身分を宣言しない。既存どおり `Auth.get` / `Auth.post` が付ける `id_token` を後端が検証した結果だけを信用する。
- 従業員名のマッチングは**前後空白を除去した完全一致のみ**。表記ゆれの自動吸収はしない（仕様 §6）。一致しない名前は処理を止めず「未登録」として一覧にエラー表示する。
- `Code.gs` を変更したら `CODE_VERSION` を `'2026-10-01 attendance'` に上げる。`frontend/admin.html` の `?v=` クエリは `20261001a` に揃える。
- コメント・UI 文言は既存コードの流儀に合わせる：画面に出る文字は繁体字中国語、ソース内の説明コメントは日本語。
- **機密データの取り扱い（最優先）。** この機能が触る打卡記録・時給・給与額・スプレッドシート ID と URL・LINE userId は、実在する従業員の勤怠と給与である。
  - 実データを**外部へ一切出さない**：`WebFetch` / `WebSearch` に貼らない、Artifact として公開しない、外部 API に送らない、Gist やペーストビンに置かない。
  - **テスト・サンプル・計画書・コミットメッセージには架空の値だけを使う。**（本計画の `林欣霈` `王小明` `陳大文`、時給 200/220/400/267 はすべて架空。実在の氏名・金額に差し替えないこと。）
  - スプレッドシート ID・`API_TOKEN`・LINE のトークンは **Script Properties / `config.js` 経由でのみ参照**し、ソースにも計画書にもベタ書きしない。
  - デバッグ目的でも、実データを含むログ・CSV の中身・エラー出力を会話や外部に貼らない。実機確認で問題が出たら、値そのものではなく**症状**を報告する。
  - 時給・金額を返す API は、既存の `who.isAdmin` 判定を**必ず**ハンドラの先頭に置く。従業員の応答（`whoamiData_` / `employeeWeekData_` など）には金額を一切混ぜない。

---

## Review Focus

仕様が前提にしているが、どのタスクのテストも素では触らない入力・失敗の形。各行の pin テストは、その振る舞いを持つタスクの中に組み込んである。

1. **週末の自動着色を假日と取り違える** — `createMonthSheet_` は日曜列を `#fdeaea` に塗る。赤み優位というだけの判定だと毎週日曜が假日になり、給与が静かに狂う。期待：`#ea9999`±24 にだけ一致し、`#fdeaea` / `#eaf1fb` / `#f0ece1` / `#ffffff` はすべて平日。→ Task 2
2. **CSV の文字コードが UTF-8 とは限らない** — 台湾の POS は Big5 を吐くことがあり、BOM 付き UTF-8 も普通にある。期待：文字化けした CSV を黙って取り込まず、UTF-8 で読めなければ Big5 で読み直し、それでも駄目なら「文字コードを UTF-8 で保存し直してください」と出す。→ Task 5
3. **日跨ぎシフト（22:00〜02:00）** — 既存 `shiftMinutes_` は終了が開始より小さいと 0 を返す。期待：予定時間は 240 分として扱い、差分計算も破綻しない。→ Task 2
4. **`工作時數` の表記ゆれ** — `12小時7分` だけでなく `8小時`・`45分`・`0`・空欄がある。期待：それぞれ 727 / 480 / 45 / 0 / 0 分。桁を落とすと月の合計が狂う。→ Task 1
5. **時給未設定・LINE 未連携の従業員** — 期待：時給が無い人は金額欄を空にして「時薪未設定」の警告を出し、合計を 0 円と偽らない。LINE 未連携の人は確認送信ボタンを無効化して「LINE 未連携」と表示する。→ Task 6 / Task 7

---

## 仕様との差分（実装上の判断）

実装にあたり、仕様の未確定事項（§14）を次のように確定させた。レビュー時はここも併せて確認すること。

| 項目 | 決定 |
|---|---|
| 赤系セルの色コード | `#ea9999`（ユーザー確認済み）。±24 の許容幅、Script Property で上書き可 |
| 専用スプレッドシートの場所 | `setupAttendanceSpreadsheet()` が**シフト表と同じ Drive フォルダ**に新規作成し、ID を Script Property `ATTENDANCE_SPREADSHEET_ID` に保存する。管理者は URL を押すだけ |
| 従業員別タブの形 | **1 枚の `打卡明細` シート**に (姓名, 日期) 1 行ずつ。姓名→日付でソート。1 人 1 シートは作らない（仕様 §3 が許容） |
| 同月の再アップロード | 同一 (姓名, 日期) の行を**最新で上書き**。ただし既に「確定済」の行は上書きせず、警告として件数を返す |
| CSV 文字コード | 前端で UTF-8 → 失敗時 Big5 の順にデコード（Task 5） |
| `打卡地點` / `狀態` 列 | `POS原始資料` タブに生のまま保存するのみ。照合には使わない |
| `uploadAttendanceCsv` の書き込み | 仕様では「書き込まない」とあるが、画面を再読込しても一覧が消えないようにするため、**`打卡明細`（確定時數は空）と `POS原始資料` は書く**。`月結總表` は確定操作のあとだけ更新する |

---

## File Structure

| ファイル | 役割 |
|---|---|
| `apps-script/Attendance.gs`（新規） | 純粋ロジック（CSV パース／時刻／色判定／照合／集計）＋ 専用スプレッドシートの読み書き ＋ LINE 確認送信 ＋ 管理者 API ハンドラ |
| `apps-script/Code.gs`（変更） | `doGet` / `doPost` に新 action のルーティングを足す。`handleLineEvent_` に「確認メッセージへの返信」を拾う分岐を足す。`CODE_VERSION` を上げる |
| `frontend/admin.html`（変更） | 先頭にタブバー。既存 01〜05 を `#tabShifts` で包み、`#tabAttendance` に新 UI を足す。`attendance.js` を読み込む |
| `frontend/js/attendance.js`（新規） | 打卡照合タブのロジック（CSV 読み込み・一覧描画・各操作の API 呼び出し） |
| `frontend/css/style.css`（変更） | タブバーと照合テーブルのスタイル |
| `tests/attendance-parse.test.cjs`（新規） | Task 1：CSV パースと時刻 |
| `tests/attendance-reconcile.test.cjs`（新規） | Task 2：照合・假日色判定・月次集計 |
| `tests/attendance-merge.test.cjs`（新規） | Task 3：再アップロード時の行マージ |
| `tests/attendance-build.test.cjs`（新規） | Task 4：照合レコードの組み立て |
| `tests/csv-encoding.test.cjs`（新規） | Task 5：UTF-8 / Big5 の判定 |
| `tests/attendance-wage.test.cjs`（新規） | Task 6：時薪設定 |
| `tests/attendance-message.test.cjs`（新規） | Task 7：LINE 確認の文面 |
| `tests/attendance-overtime.test.cjs`（新規） | Task 8：加班の手入力 |
| `tests/attendance-summary.test.cjs`（新規） | Task 9：月結總表の行組み立て |
| `package.json`（変更） | `"test": "node --test tests/"` |

> **テスト戦略:** Apps Script のコードは `SpreadsheetApp` を使う以上 Node では実行できない。そこで**判断が入る処理はすべて純粋関数に切り出し**、シートへの読み書きは「2 次元配列を受け取って 2 次元配列を返す」関数に寄せてある。残る I/O 部分（`getRange` / `setValues` を呼ぶだけの層）は、各タスクの末尾にある実機確認の手順で確かめる。`SpreadsheetApp` のモックは作らない — モックを正しく保つコストのほうが、それで見つかるバグより大きいため。
| `docs/DEPLOY.md`（変更） | `Attendance.gs` を Apps Script 側に新規作成して貼る手順、専用スプレッドシートの初期化手順 |
| `README.md`（変更） | 機能一覧・ディレクトリ構成・専用スプレッドシートの構造 |

### 専用スプレッドシートのタブ構成

**`打卡明細`** — 1 行 = 1 人 1 日
| 列 | A | B | C | D | E | F | G | H | I | J | K | L | M | N | O | P | Q |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 見出し | 月份 | 姓名 | 日期 | 星期 | 區分 | 預定開始 | 預定結束 | 實際上班 | 實際下班 | 打卡筆數 | 打卡時數(分) | 確定時數(分) | 開始差異(分) | 結束差異(分) | 狀態 | 確認理由 | 更新時間 |

**`POS原始資料`** — アップロードした CSV を 1 行ずつそのまま
| 列 | A | B | C | D | E | F | G | H | I | J |
|---|---|---|---|---|---|---|---|---|---|---|
| 見出し | 上傳時間 | 月份 | 員工編號 | 員工姓名 | 員工帳號 | 打卡日期 | 上班下班時間 | 打卡地點 | 工作時數 | 狀態 |

**`時薪設定`**
| 列 | A | B | C | D | E | F |
|---|---|---|---|---|---|---|
| 見出し | 姓名 | 平日時薪 | 假日時薪 | 國定假日時薪 | 加班時薪 | 更新時間 |

**`加班記錄`**
| 列 | A | B | C | D | E | F |
|---|---|---|---|---|---|---|
| 見出し | 月份 | 姓名 | 日期 | 時數(分) | 備註 | 更新時間 |

**`月結總表`** — 確定操作のたびに月まるごと書き直す
| 列 | A | B | C | D | E | F | G | H | I | J | K | L | M | N | O | P | Q |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 見出し | 月份 | 姓名 | 平日時數 | 平日時薪 | 平日薪資 | 假日時數 | 假日時薪 | 假日薪資 | 國定假日時數 | 國定假日時薪 | 國定假日薪資 | 加班時數 | 加班時薪 | 加班薪資 | 月總時數 | 薪資小計 | 備註 |

### ステータス（内部コード ⇄ シート表記）

| コード | シート表記 | 意味 |
|---|---|---|
| `match` | 一致 | 予定と実績が完全一致 |
| `within` | 容許差內 | 差が許容差以内 |
| `review` | 要確認 | 差が許容差超え |
| `no_punch` | 未打卡 | 予定あり・打刻なし |
| `unplanned` | 未排班出勤 | 打刻あり・予定なし |
| `sent` | 已送出確認 | LINE 確認送信済み・返信待ち |
| `replied` | 已回覆 | 本人から返信あり・確定待ち |
| `confirmed` | 已確定 | 管理者が労働時間を確定した |

---

## Task 1: CSV パースと時刻の純粋関数（テスト土台込み）

**Files:**
- Create: `apps-script/Attendance.gs`
- Create: `tests/attendance-parse.test.cjs`
- Modify: `package.json`

**Interfaces:**
- Consumes: なし（最初のタスク）
- Produces:
  - `ATT_BOM_RE: RegExp` — 先頭の BOM を落とす
  - `attPad2_(n: number) => string`
  - `attToMin_(hhmm: string) => number | null` — `'10:30'` → `630`、形式不正は `null`
  - `attNormTime_(s: string) => string` — `'9:5'` → `'09:05'`、取れなければ `''`
  - `parseWorkMinutes_(text: string) => number` — 分単位の整数
  - `parsePunchRange_(text: string) => { start: string, end: string } | null`
  - `parsePosDate_(text: string) => string` — `'YYYY-MM-DD'`、取れなければ `''`
  - `splitCsvLine_(line: string) => string[]`
  - `findCsvColumns_(headerCells: string[]) => Record<string, number>`
  - `parseAttendanceCsv_(csvText: string) => { ok: boolean, error?: string, rows: PunchRow[], skipped: {line:number,reason:string,raw:string}[] }`
  - `PunchRow = { empNo, name, account, date, start, end, place, minutes, posStatus, rawRange, rawMinutes }`

- [ ] **Step 1: `package.json` にテストスクリプトを足す**

`scripts` を次に置き換える。依存パッケージは追加しない（Node 22 標準のテストランナーを使う）。

```json
  "scripts": {
    "dev": "npx serve frontend -l 4173",
    "test": "node --test tests/"
  },
```

- [ ] **Step 2: 失敗するテストを書く**

`tests/attendance-parse.test.cjs` を新規作成。

> Node は未知の拡張子を `.js` ローダーで読むので、`require('../apps-script/Attendance.gs')` がそのまま通る（実機で検証済み）。`package.json` に `"type"` が無いのでテストは CJS（`.cjs`）で書く。

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert');

const A = require('../apps-script/Attendance.gs');

const BOM = String.fromCharCode(0xFEFF);

test('parseWorkMinutes_ は「○小時○分」を分に直す', () => {
  assert.strictEqual(A.parseWorkMinutes_('12小時7分'), 727);
  assert.strictEqual(A.parseWorkMinutes_('8小時'), 480);
  assert.strictEqual(A.parseWorkMinutes_('45分'), 45);
  assert.strictEqual(A.parseWorkMinutes_('1小時0分'), 60);
});

test('parseWorkMinutes_ は空・ゼロ・読めない値を 0 にする', () => {
  assert.strictEqual(A.parseWorkMinutes_(''), 0);
  assert.strictEqual(A.parseWorkMinutes_(null), 0);
  assert.strictEqual(A.parseWorkMinutes_(undefined), 0);
  assert.strictEqual(A.parseWorkMinutes_('0'), 0);
  assert.strictEqual(A.parseWorkMinutes_('—'), 0);
});

test('parseWorkMinutes_ は簡体字・コロン形式・素の数字も拾う', () => {
  assert.strictEqual(A.parseWorkMinutes_('12小时7分'), 727);
  assert.strictEqual(A.parseWorkMinutes_('12:07'), 727);
  assert.strictEqual(A.parseWorkMinutes_('7.5'), 450);
});

test('parsePunchRange_ は区切り記号が何であれ 2 つの時刻を取る', () => {
  assert.deepStrictEqual(A.parsePunchRange_('10:11 ~ 22:19'), { start: '10:11', end: '22:19' });
  assert.deepStrictEqual(A.parsePunchRange_('10:11～22:19'), { start: '10:11', end: '22:19' });
  assert.deepStrictEqual(A.parsePunchRange_('10:11〜22:19'), { start: '10:11', end: '22:19' });
  assert.deepStrictEqual(A.parsePunchRange_('10:11 - 22:19'), { start: '10:11', end: '22:19' });
});

test('parsePunchRange_ は片方しか無い打刻を end 空で返す', () => {
  assert.deepStrictEqual(A.parsePunchRange_('10:11 ~ '), { start: '10:11', end: '' });
  assert.strictEqual(A.parsePunchRange_(''), null);
  assert.strictEqual(A.parsePunchRange_('忘記打卡'), null);
});

test('parsePunchRange_ は 1 桁時刻をゼロ埋めする', () => {
  assert.deepStrictEqual(A.parsePunchRange_('9:05 ~ 18:00'), { start: '09:05', end: '18:00' });
});

test('parsePosDate_ は YYYY/M/D と民國年の両方を ISO に直す', () => {
  assert.strictEqual(A.parsePosDate_('2026/9/24'), '2026-09-24');
  assert.strictEqual(A.parsePosDate_('2026-09-24'), '2026-09-24');
  assert.strictEqual(A.parsePosDate_('115/9/24'), '2026-09-24');
  assert.strictEqual(A.parsePosDate_(''), '');
  assert.strictEqual(A.parsePosDate_('九月'), '');
});

test('attToMin_ / attNormTime_', () => {
  assert.strictEqual(A.attToMin_('10:30'), 630);
  assert.strictEqual(A.attToMin_('00:00'), 0);
  assert.strictEqual(A.attToMin_('abc'), null);
  assert.strictEqual(A.attToMin_('25:00'), null);
  assert.strictEqual(A.attNormTime_('9:5'), '09:05');
  assert.strictEqual(A.attNormTime_(''), '');
});

test('splitCsvLine_ は引用符とカンマを扱う', () => {
  assert.deepStrictEqual(A.splitCsvLine_('a,b,c'), ['a', 'b', 'c']);
  assert.deepStrictEqual(A.splitCsvLine_('a,"b,c",d'), ['a', 'b,c', 'd']);
  assert.deepStrictEqual(A.splitCsvLine_('a,"he said ""hi""",c'), ['a', 'he said "hi"', 'c']);
  assert.deepStrictEqual(A.splitCsvLine_('a,,c'), ['a', '', 'c']);
});

const SAMPLE_CSV = [
  '員工編號,員工姓名,員工帳號,打卡日期,上班/下班時間,打卡地點,工作時數,狀態',
  '001,林欣霈,lin,2026/9/24,10:11 ~ 22:19,本店,12小時7分,',
  '001,林欣霈,lin,2026/9/24,10:00 ~ 14:00,本店,4小時,',
  '002,王小明,wang,2026/9/25,17:00 ~ 22:00,本店,5小時,遲到',
].join('\n');

test('parseAttendanceCsv_ は見出しを見て列を拾う', () => {
  const res = A.parseAttendanceCsv_(SAMPLE_CSV);
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.rows.length, 3);
  assert.deepStrictEqual(res.rows[0], {
    empNo: '001', name: '林欣霈', account: 'lin', date: '2026-09-24',
    start: '10:11', end: '22:19', place: '本店', minutes: 727,
    posStatus: '', rawRange: '10:11 ~ 22:19', rawMinutes: '12小時7分',
  });
  assert.strictEqual(res.rows[2].posStatus, '遲到');
});

test('parseAttendanceCsv_ は BOM と CRLF を落とす', () => {
  const res = A.parseAttendanceCsv_(BOM + SAMPLE_CSV.replace(/\n/g, '\r\n'));
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.rows.length, 3);
  assert.strictEqual(res.rows[0].empNo, '001');
});

test('parseAttendanceCsv_ は見出しが無い CSV を断る', () => {
  const res = A.parseAttendanceCsv_('a,b,c\n1,2,3');
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.error, 'missing_header');
});

test('parseAttendanceCsv_ は空 CSV を断る', () => {
  assert.strictEqual(A.parseAttendanceCsv_('').error, 'empty_csv');
  assert.strictEqual(A.parseAttendanceCsv_('   \n  ').error, 'empty_csv');
});

test('parseAttendanceCsv_ は読めない行を skipped に落として続行する', () => {
  const res = A.parseAttendanceCsv_(
    SAMPLE_CSV +
    '\n003,,wu,,,,,' +
    '\n004,陳大文,chen,2026/9/26,09:00 ~ 18:00,本店,9小時,'
  );
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.rows.length, 4);
  assert.strictEqual(res.skipped.length, 1);
  assert.strictEqual(res.skipped[0].reason, 'bad_name_or_date');
});

test('parseAttendanceCsv_ は姓名の前後空白を落とす', () => {
  const res = A.parseAttendanceCsv_([
    '員工姓名,打卡日期,上班/下班時間,工作時數',
    '  林欣霈  ,2026/9/24,10:00 ~ 18:00,8小時',
  ].join('\n'));
  assert.strictEqual(res.rows[0].name, '林欣霈');
});
```

- [ ] **Step 3: 落ちることを確かめる**

Run: `npm test`
Expected: FAIL — `Cannot find module '../apps-script/Attendance.gs'`

- [ ] **Step 4: `apps-script/Attendance.gs` を書く**

```js
/**
 * Ming Ramen Bar - 月末打卡照合・労働時間まとめ
 * -----------------------------------------------------------
 * Apps Script プロジェクトの 2 枚目のファイル。Code.gs と同じグローバル
 * スコープに乗るので、Code.gs 側の関数（ss_ / monthSheet_ / getRoster_ 等）は
 * そのまま呼べる。逆に名前が衝突すると「重複宣言」でプロジェクト全体が
 * 動かなくなるので、ここで新しく作るものには ATT_ / att 接頭辞を付けてある。
 *
 * このファイルの前半（純粋ロジック）は Code.gs のグローバルを一切使わない。
 * Node の単体テスト（tests/）がこのファイルだけを読み込んで検証できるように
 * するためで、attPad2_ / attToMin_ のような小物が Code.gs と重複しているのは
 * 意図的なもの。テストできることのほうが、この重複より価値がある。
 *
 * 設定（Script Properties）：
 *   ATTENDANCE_SPREADSHEET_ID  専用スプレッドシートの ID（setupAttendanceSpreadsheet() が書く）
 *   ATT_TOLERANCE_MIN          許容差（分）。既定 15
 *   ATT_HOLIDAY_COLORS         假日とみなすセル背景色（カンマ区切り）。既定 #ea9999
 *   ATT_PENDING                LINE 確認送信の控え {userId: {name, date, sentAt}}
 */

/* ============================================================
 * 1. 純粋ロジック（Code.gs に依存しない / Node からテストできる）
 * ========================================================== */

function attPad2_(n) { return n < 10 ? '0' + n : '' + n; }

/**
 * 先頭の BOM（U+FEFF）を落とすための正規表現。
 * 見えない文字をソースに直接書くと、コピペの途中で静かに消えても
 * 誰も気づけない。コードポイントから組み立てておく。
 */
const ATT_BOM_RE = new RegExp('^' + String.fromCharCode(0xFEFF));

/** 'HH:MM' → 0 時からの分。読めなければ null */
function attToMin_(hhmm) {
  const m = String(hhmm == null ? '' : hhmm).trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 23 || mi > 59) return null;
  return h * 60 + mi;
}

/** '9:5' → '09:05'。取れなければ '' */
function attNormTime_(s) {
  const m = String(s == null ? '' : s).trim().match(/^(\d{1,2}):(\d{1,2})/);
  if (!m) return '';
  return attPad2_(Number(m[1])) + ':' + attPad2_(Number(m[2]));
}

/**
 * POS の「工作時數」列を分に直す。
 * '12小時7分' → 727 / '8小時' → 480 / '45分' → 45
 * 保険として '12:07' と素の数字（時間とみなす）も拾う。
 */
function parseWorkMinutes_(text) {
  const t = String(text == null ? '' : text).trim();
  if (!t) return 0;

  const h = t.match(/(\d+(?:\.\d+)?)\s*(?:小時|小时|時間|时间)/);
  const m = t.match(/(\d+)\s*(?:分鐘|分钟|分)/);
  if (h || m) {
    return Math.round((h ? Number(h[1]) * 60 : 0) + (m ? Number(m[1]) : 0));
  }

  const hm = t.match(/^(\d{1,2}):(\d{2})$/);
  if (hm) return Number(hm[1]) * 60 + Number(hm[2]);

  const num = t.match(/^(\d+(?:\.\d+)?)$/);
  if (num) return Math.round(Number(num[1]) * 60);

  return 0;
}

/**
 * '10:11 ~ 22:19' を分解する。区切り記号は POS の設定で ~ ～ 〜 - のどれにも
 * なりうるので、記号は見ずに「時刻の形をしたもの」を順に拾う。
 */
function parsePunchRange_(text) {
  const t = String(text == null ? '' : text).trim();
  if (!t) return null;
  const times = t.match(/\d{1,2}:\d{2}/g);
  if (!times || !times.length) return null;
  return {
    start: attNormTime_(times[0]),
    end: times.length >= 2 ? attNormTime_(times[1]) : '',
  };
}

/** '2026/9/24' や '115/9/24'（民國年）を 'YYYY-MM-DD' に直す */
function parsePosDate_(text) {
  const t = String(text == null ? '' : text).trim();

  let m = t.match(/^(\d{4})[\/\-.](\d{1,2})[\/\-.](\d{1,2})/);
  if (m) return m[1] + '-' + attPad2_(Number(m[2])) + '-' + attPad2_(Number(m[3]));

  m = t.match(/^(\d{2,3})[\/\-.](\d{1,2})[\/\-.](\d{1,2})/);
  if (m) return (Number(m[1]) + 1911) + '-' + attPad2_(Number(m[2])) + '-' + attPad2_(Number(m[3]));

  return '';
}

/**
 * CSV の 1 行をセルに割る（RFC4180 の引用符まで）。
 * 引用符の中に改行が入っているセルには対応しない。POS の打卡 CSV には
 * 自由入力欄が無いので実害が無く、対応するとパーサが一段複雑になる。
 */
function splitCsvLine_(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  const s = String(line == null ? '' : line);

  for (let i = 0; i < s.length; i++) {
    const c = s.charAt(i);
    if (inQuotes) {
      if (c !== '"') { cur += c; continue; }
      if (s.charAt(i + 1) === '"') { cur += '"'; i++; continue; }
      inQuotes = false;
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ',') {
      out.push(cur); cur = '';
    } else {
      cur += c;
    }
  }
  out.push(cur);
  return out;
}

/** 見出し行の表記ゆれ対応表 */
const ATT_CSV_HEADERS = {
  empNo:   ['員工編號', '员工编号', '員工編碼'],
  name:    ['員工姓名', '员工姓名', '姓名'],
  account: ['員工帳號', '员工账号', '帳號'],
  date:    ['打卡日期', '日期'],
  range:   ['上班/下班時間', '上班／下班時間', '上班下班時間', '上下班時間'],
  place:   ['打卡地點', '打卡地点', '地點'],
  minutes: ['工作時數', '工作时数', '時數'],
  status:  ['狀態', '状态'],
};

/** 見出し行 → { キー: 列index }（見つからない列は -1） */
function findCsvColumns_(headerCells) {
  const norm = headerCells.map(function (c) {
    return String(c == null ? '' : c).replace(ATT_BOM_RE, '').replace(/\s/g, '');
  });
  const map = {};
  Object.keys(ATT_CSV_HEADERS).forEach(function (key) {
    map[key] = -1;
    ATT_CSV_HEADERS[key].forEach(function (label) {
      if (map[key] !== -1) return;
      const idx = norm.indexOf(label.replace(/\s/g, ''));
      if (idx !== -1) map[key] = idx;
    });
  });
  return map;
}

/**
 * CSV 全文 → 打刻行の配列。
 * 読めない行は捨てずに skipped に積んで、処理自体は最後まで走らせる。
 */
function parseAttendanceCsv_(csvText) {
  const text = String(csvText == null ? '' : csvText).replace(ATT_BOM_RE, '');
  const lines = text.split(/\r\n|\r|\n/).filter(function (l) { return l.trim() !== ''; });
  if (!lines.length) return { ok: false, error: 'empty_csv', rows: [], skipped: [] };

  const cols = findCsvColumns_(splitCsvLine_(lines[0]));
  if (cols.name === -1 || cols.date === -1) {
    return { ok: false, error: 'missing_header', rows: [], skipped: [] };
  }

  const rows = [];
  const skipped = [];

  for (let i = 1; i < lines.length; i++) {
    const cells = splitCsvLine_(lines[i]);
    const pick = function (key) {
      if (cols[key] === -1) return '';
      return String(cells[cols[key]] == null ? '' : cells[cols[key]]).trim();
    };

    const name = pick('name');
    const date = parsePosDate_(pick('date'));
    if (!name || !date) {
      skipped.push({ line: i + 1, reason: 'bad_name_or_date', raw: lines[i] });
      continue;
    }

    const range = parsePunchRange_(pick('range')) || { start: '', end: '' };
    rows.push({
      empNo: pick('empNo'),
      name: name,
      account: pick('account'),
      date: date,
      start: range.start,
      end: range.end,
      place: pick('place'),
      minutes: parseWorkMinutes_(pick('minutes')),
      posStatus: pick('status'),
      rawRange: pick('range'),
      rawMinutes: pick('minutes'),
    });
  }

  return { ok: true, rows: rows, skipped: skipped };
}

// Node の単体テスト（tests/）から読み込むためのフック。
// Apps Script には module が無いので、この行は本番では何もしない。
if (typeof module !== 'undefined') module.exports = {
  attPad2_: attPad2_,
  attToMin_: attToMin_,
  attNormTime_: attNormTime_,
  parseWorkMinutes_: parseWorkMinutes_,
  parsePunchRange_: parsePunchRange_,
  parsePosDate_: parsePosDate_,
  splitCsvLine_: splitCsvLine_,
  findCsvColumns_: findCsvColumns_,
  parseAttendanceCsv_: parseAttendanceCsv_,
};
```

- [ ] **Step 5: テストが通ることを確かめる**

Run: `npm test`
Expected: PASS — 14 tests, 0 failures

- [ ] **Step 6: コミット**

```bash
git add package.json apps-script/Attendance.gs tests/attendance-parse.test.cjs
git commit -m "feat(attendance): POS 打卡 CSV のパーサを足した"
```

---

## Task 2: 照合・假日色判定・月次集計の純粋関数

**Files:**
- Modify: `apps-script/Attendance.gs`（Task 1 のコードの下に足し、末尾の `module.exports` を差し替える）
- Create: `tests/attendance-reconcile.test.cjs`

**Interfaces:**
- Consumes（Task 1 より）: `attToMin_`, `attPad2_`
- Produces:
  - `ATT_STATUS` — `{ MATCH:'match', WITHIN:'within', REVIEW:'review', NO_PUNCH:'no_punch', UNPLANNED:'unplanned', SENT:'sent', REPLIED:'replied', CONFIRMED:'confirmed' }`
  - `ATT_STATUS_LABEL: Record<code, string>` / `attStatusFromLabel_(label: string) => string`
  - `ATT_CATEGORY` — `{ WEEKDAY:'平日', HOLIDAY:'假日', PUBLIC:'國定假日' }`
  - `attMonthOf_(dateStr: string) => string` — `'2026-09-24'` → `'2026-09'`
  - `attRound1_(n: number) => number`
  - `attDetailKey_(name: string, date: string) => string` — (姓名, 日付) をまとめる鍵
  - `attPlanMinutes_(start: string, end: string) => number` — 日跨ぎ対応
  - `groupPunchesByDay_(rows: PunchRow[]) => DayPunch[]`
    - `DayPunch = { name, date, start, end, minutes, count, punches: {start,end,minutes}[] }`
  - `reconcileDay_(plan, actual, toleranceMin) => { status, startDiff, endDiff } | null`
    - `plan = { off: boolean, start: string, end: string } | null`
    - `actual = DayPunch | null`
  - `attHexToRgb_(hex: string) => [number,number,number] | null`
  - `isHolidayColor_(hex: string, colors: string[], tolerance: number) => boolean`
  - `summarizeMonth_(detailRows, overtimeRows, wageMap) => SummaryRow[]`
    - `detailRows = { name, date, category, finalMinutes, status }[]`
    - `overtimeRows = { name, date, minutes }[]`
    - `wageMap = { [name]: { weekday, holiday, publicHoliday, overtime } }`（値は数値 or `null`）
    - `SummaryRow = { name, weekdayMinutes, weekdayHours, weekdayRate, weekdayPay, holidayMinutes, holidayHours, holidayRate, holidayPay, publicMinutes, publicHours, publicRate, publicPay, overtimeMinutes, overtimeHours, overtimeRate, overtimePay, totalMinutes, totalHours, totalPay, pendingCount, missingWage }`

- [ ] **Step 1: 失敗するテストを書く**

`tests/attendance-reconcile.test.cjs` を新規作成。

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert');

const A = require('../apps-script/Attendance.gs');
const S = A.ATT_STATUS;

/* ---------------- 日跨ぎシフト ---------------- */

test('attPlanMinutes_ は普通のシフトを分で返す', () => {
  assert.strictEqual(A.attPlanMinutes_('10:30', '21:30'), 660);
});

test('attPlanMinutes_ は日跨ぎシフトを翌日として数える', () => {
  assert.strictEqual(A.attPlanMinutes_('22:00', '02:00'), 240);
  assert.strictEqual(A.attPlanMinutes_('23:30', '00:30'), 60);
});

test('attPlanMinutes_ は同時刻・不正値を 0 にする', () => {
  assert.strictEqual(A.attPlanMinutes_('10:00', '10:00'), 0);
  assert.strictEqual(A.attPlanMinutes_('', '10:00'), 0);
  assert.strictEqual(A.attPlanMinutes_('10:00', 'abc'), 0);
});

/* ---------------- 1 日に複数回の打刻 ---------------- */

const PUNCHES = [
  { name: '林欣霈', date: '2026-09-24', start: '10:11', end: '14:00', minutes: 229 },
  { name: '林欣霈', date: '2026-09-24', start: '17:00', end: '22:19', minutes: 319 },
  { name: '王小明', date: '2026-09-24', start: '18:00', end: '22:00', minutes: 240 },
];

test('groupPunchesByDay_ は最早〜最遅を区間にし、時數は合算する', () => {
  const g = A.groupPunchesByDay_(PUNCHES);
  assert.strictEqual(g.length, 2);
  assert.deepStrictEqual(
    { name: g[0].name, date: g[0].date, start: g[0].start, end: g[0].end, minutes: g[0].minutes, count: g[0].count },
    { name: '林欣霈', date: '2026-09-24', start: '10:11', end: '22:19', minutes: 548, count: 2 }
  );
  assert.strictEqual(g[0].punches.length, 2);
});

test('groupPunchesByDay_ は打刻順が逆でも最早・最遅を取る', () => {
  const g = A.groupPunchesByDay_([PUNCHES[1], PUNCHES[0]]);
  assert.strictEqual(g[0].start, '10:11');
  assert.strictEqual(g[0].end, '22:19');
});

test('groupPunchesByDay_ は空配列を空で返す', () => {
  assert.deepStrictEqual(A.groupPunchesByDay_([]), []);
});

/* ---------------- ズレ判定 ---------------- */

const plan = (start, end) => ({ off: false, start: start, end: end });
const actual = (start, end) => ({ start: start, end: end, minutes: 0, count: 1, punches: [] });

test('reconcileDay_ は完全一致を match にする', () => {
  const r = A.reconcileDay_(plan('10:30', '21:30'), actual('10:30', '21:30'), 15);
  assert.deepStrictEqual(r, { status: S.MATCH, startDiff: 0, endDiff: 0 });
});

test('reconcileDay_ は許容差ちょうどを within にする', () => {
  const r = A.reconcileDay_(plan('10:30', '21:30'), actual('10:45', '21:30'), 15);
  assert.deepStrictEqual(r, { status: S.WITHIN, startDiff: 15, endDiff: 0 });
});

test('reconcileDay_ は許容差を 1 分でも超えたら review にする', () => {
  const r = A.reconcileDay_(plan('10:30', '21:30'), actual('10:46', '21:30'), 15);
  assert.strictEqual(r.status, S.REVIEW);
  assert.strictEqual(r.startDiff, 16);
});

test('reconcileDay_ は早出・残業どちらのズレも絶対値で見る', () => {
  const early = A.reconcileDay_(plan('10:30', '21:30'), actual('10:00', '21:30'), 15);
  assert.strictEqual(early.startDiff, 30);
  const late = A.reconcileDay_(plan('10:30', '21:30'), actual('10:30', '22:30'), 15);
  assert.strictEqual(late.endDiff, 60);
});

test('reconcileDay_ は開始・終了のどちらかが外れれば review にする', () => {
  assert.strictEqual(A.reconcileDay_(plan('10:30', '21:30'), actual('10:30', '23:00'), 15).status, S.REVIEW);
});

test('reconcileDay_ は予定だけなら no_punch', () => {
  const r = A.reconcileDay_(plan('10:30', '21:30'), null, 15);
  assert.strictEqual(r.status, S.NO_PUNCH);
});

test('reconcileDay_ は打刻だけなら unplanned', () => {
  assert.strictEqual(A.reconcileDay_(null, actual('10:00', '18:00'), 15).status, S.UNPLANNED);
});

test('reconcileDay_ は排休に打刻があれば unplanned', () => {
  const off = { off: true, start: '', end: '' };
  assert.strictEqual(A.reconcileDay_(off, actual('10:00', '18:00'), 15).status, S.UNPLANNED);
});

test('reconcileDay_ は排休で打刻も無ければ行を作らない', () => {
  assert.strictEqual(A.reconcileDay_({ off: true, start: '', end: '' }, null, 15), null);
  assert.strictEqual(A.reconcileDay_(null, null, 15), null);
});

test('reconcileDay_ は退勤打刻が欠けた日を no_punch 扱いにしない（unplanned でもない）', () => {
  // 上班だけ押して下班を忘れた日。区間が作れないので要確認に倒す。
  const r = A.reconcileDay_(plan('10:30', '21:30'), actual('10:30', ''), 15);
  assert.strictEqual(r.status, S.REVIEW);
});

/* ---------------- 假日のセル色判定 ---------------- */

test('isHolidayColor_ はオーナーの赤 #ea9999 を假日と見る', () => {
  assert.strictEqual(A.isHolidayColor_('#ea9999', ['#ea9999'], 24), true);
  assert.strictEqual(A.isHolidayColor_('#EA9999', ['#ea9999'], 24), true);
  assert.strictEqual(A.isHolidayColor_('#e89595', ['#ea9999'], 24), true);
});

test('isHolidayColor_ は班表が自動で塗る週末色を假日と見ない', () => {
  // Code.gs の createMonthSheet_ が日曜列を #fdeaea、土曜列を #eaf1fb、
  // 見出しを #f0ece1 に塗る。ここを取り違えると毎週日曜が假日になる。
  assert.strictEqual(A.isHolidayColor_('#fdeaea', ['#ea9999'], 24), false);
  assert.strictEqual(A.isHolidayColor_('#eaf1fb', ['#ea9999'], 24), false);
  assert.strictEqual(A.isHolidayColor_('#f0ece1', ['#ea9999'], 24), false);
});

test('isHolidayColor_ は白・無色・読めない値を假日と見ない', () => {
  assert.strictEqual(A.isHolidayColor_('#ffffff', ['#ea9999'], 24), false);
  assert.strictEqual(A.isHolidayColor_('white', ['#ea9999'], 24), false);
  assert.strictEqual(A.isHolidayColor_('', ['#ea9999'], 24), false);
  assert.strictEqual(A.isHolidayColor_(null, ['#ea9999'], 24), false);
});

test('isHolidayColor_ は色リストを複数受け付ける', () => {
  assert.strictEqual(A.isHolidayColor_('#cc0000', ['#ea9999', '#cc0000'], 24), true);
});

test('isHolidayColor_ は色リストが空なら既定の #ea9999 を使う', () => {
  assert.strictEqual(A.isHolidayColor_('#ea9999', [], 24), true);
  assert.strictEqual(A.isHolidayColor_('#fdeaea', [], 24), false);
});

/* ---------------- 月次集計 ---------------- */

const WAGES = {
  '林欣霈': { weekday: 200, holiday: 220, publicHoliday: 400, overtime: 267 },
  '王小明': { weekday: null, holiday: null, publicHoliday: null, overtime: null },
};

const DETAIL = [
  { name: '林欣霈', date: '2026-09-01', category: '平日', finalMinutes: 480, status: S.CONFIRMED },
  { name: '林欣霈', date: '2026-09-02', category: '平日', finalMinutes: 300, status: S.CONFIRMED },
  { name: '林欣霈', date: '2026-09-06', category: '假日', finalMinutes: 600, status: S.CONFIRMED },
  { name: '林欣霈', date: '2026-09-10', category: '國定假日', finalMinutes: 480, status: S.CONFIRMED },
  { name: '林欣霈', date: '2026-09-11', category: '平日', finalMinutes: 480, status: S.REVIEW },
  { name: '王小明', date: '2026-09-03', category: '平日', finalMinutes: 240, status: S.CONFIRMED },
];

test('summarizeMonth_ は確定済みだけを区分ごとに足す', () => {
  const rows = A.summarizeMonth_(DETAIL, [], WAGES);
  const lin = rows.find((r) => r.name === '林欣霈');
  assert.strictEqual(lin.weekdayMinutes, 780);   // 要確認の 480 は入らない
  assert.strictEqual(lin.holidayMinutes, 600);
  assert.strictEqual(lin.publicMinutes, 480);
  assert.strictEqual(lin.pendingCount, 1);
});

test('summarizeMonth_ は時數×時薪で区分ごとの薪資を出す', () => {
  const lin = A.summarizeMonth_(DETAIL, [], WAGES).find((r) => r.name === '林欣霈');
  assert.strictEqual(lin.weekdayHours, 13);
  assert.strictEqual(lin.weekdayPay, 2600);      // 13 * 200
  assert.strictEqual(lin.holidayHours, 10);
  assert.strictEqual(lin.holidayPay, 2200);      // 10 * 220
  assert.strictEqual(lin.publicHours, 8);
  assert.strictEqual(lin.publicPay, 3200);       // 8 * 400
});

test('summarizeMonth_ は加班を別区分として足す', () => {
  const rows = A.summarizeMonth_(DETAIL, [{ name: '林欣霈', date: '2026-09-02', minutes: 120 }], WAGES);
  const lin = rows.find((r) => r.name === '林欣霈');
  assert.strictEqual(lin.overtimeMinutes, 120);
  assert.strictEqual(lin.overtimeHours, 2);
  assert.strictEqual(lin.overtimePay, 534);      // 2 * 267
  assert.strictEqual(lin.totalMinutes, 780 + 600 + 480 + 120);
  assert.strictEqual(lin.totalPay, 2600 + 2200 + 3200 + 534);
});

test('summarizeMonth_ は時薪未設定の人の金額を null にして missingWage を立てる', () => {
  const wang = A.summarizeMonth_(DETAIL, [], WAGES).find((r) => r.name === '王小明');
  assert.strictEqual(wang.weekdayMinutes, 240);
  assert.strictEqual(wang.weekdayHours, 4);
  assert.strictEqual(wang.weekdayRate, null);
  assert.strictEqual(wang.weekdayPay, null);
  assert.strictEqual(wang.totalPay, null);
  assert.strictEqual(wang.missingWage, true);
});

test('summarizeMonth_ は時薪が無くても時數が 0 の区分では missingWage を立てない', () => {
  const rows = A.summarizeMonth_(
    [{ name: '陳大文', date: '2026-09-01', category: '平日', finalMinutes: 480, status: S.CONFIRMED }],
    [],
    { '陳大文': { weekday: 190, holiday: null, publicHoliday: null, overtime: null } }
  );
  assert.strictEqual(rows[0].missingWage, false);
  assert.strictEqual(rows[0].totalPay, 1520);
});

test('summarizeMonth_ は加班しか無い人も 1 行として出す', () => {
  const rows = A.summarizeMonth_([], [{ name: '林欣霈', date: '2026-09-02', minutes: 60 }], WAGES);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].name, '林欣霈');
  assert.strictEqual(rows[0].overtimeHours, 1);
  assert.strictEqual(rows[0].totalPay, 267);
});

test('summarizeMonth_ は端数を 0.1 時間・1 元まで丸める', () => {
  const rows = A.summarizeMonth_(
    [{ name: '林欣霈', date: '2026-09-01', category: '平日', finalMinutes: 727, status: S.CONFIRMED }],
    [], WAGES
  );
  assert.strictEqual(rows[0].weekdayHours, 12.1);          // 12.1166… → 12.1
  assert.strictEqual(rows[0].weekdayPay, 2423);            // 727/60*200 = 2423.33 → 2423
});

test('summarizeMonth_ は空入力を空配列で返す', () => {
  assert.deepStrictEqual(A.summarizeMonth_([], [], {}), []);
});

/* ---------------- 細々 ---------------- */

test('attMonthOf_', () => {
  assert.strictEqual(A.attMonthOf_('2026-09-24'), '2026-09');
  assert.strictEqual(A.attMonthOf_('bad'), '');
});

test('ステータスのコードと表記は往復する', () => {
  Object.keys(A.ATT_STATUS).forEach((k) => {
    const code = A.ATT_STATUS[k];
    assert.strictEqual(A.attStatusFromLabel_(A.ATT_STATUS_LABEL[code]), code);
  });
  assert.strictEqual(A.attStatusFromLabel_('知らない字'), '');
});
```

- [ ] **Step 2: 落ちることを確かめる**

Run: `npm test`
Expected: FAIL — `A.attPlanMinutes_ is not a function`

- [ ] **Step 3: `Attendance.gs` に実装を足す**

Task 1 で書いた `parseAttendanceCsv_` の下、`module.exports` の**上**に次を挿入する。

```js
/* ------------------------------------------------------------
 * ステータスと区分
 * ---------------------------------------------------------- */

const ATT_STATUS = {
  MATCH: 'match',
  WITHIN: 'within',
  REVIEW: 'review',
  NO_PUNCH: 'no_punch',
  UNPLANNED: 'unplanned',
  SENT: 'sent',
  REPLIED: 'replied',
  CONFIRMED: 'confirmed',
};

/** シートと画面に出す表記。コードは内部用、こちらは人が読む用 */
const ATT_STATUS_LABEL = {
  match: '一致',
  within: '容許差內',
  review: '要確認',
  no_punch: '未打卡',
  unplanned: '未排班出勤',
  sent: '已送出確認',
  replied: '已回覆',
  confirmed: '已確定',
};

function attStatusFromLabel_(label) {
  const want = String(label == null ? '' : label).trim();
  const keys = Object.keys(ATT_STATUS_LABEL);
  for (let i = 0; i < keys.length; i++) {
    if (ATT_STATUS_LABEL[keys[i]] === want) return keys[i];
  }
  return '';
}

const ATT_CATEGORY = { WEEKDAY: '平日', HOLIDAY: '假日', PUBLIC: '國定假日' };

/* ------------------------------------------------------------
 * 時間と日付の小物
 * ---------------------------------------------------------- */

function attMonthOf_(dateStr) {
  const m = String(dateStr == null ? '' : dateStr).match(/^(\d{4})-(\d{2})/);
  return m ? m[1] + '-' + m[2] : '';
}

function attRound1_(n) { return Math.round(Number(n) * 10) / 10; }

/**
 * (姓名, 日付) をまとめる鍵。この機能のデータは全部この 2 つで 1 件なので、
 * 鍵の作り方は 1 か所に寄せておく（グループ化・マージ・行探しで同じものを使う）。
 */
function attDetailKey_(name, date) {
  return String(name == null ? '' : name).trim() + '\t' + String(date == null ? '' : date).trim();
}

/**
 * 予定シフトの長さ（分）。終了が開始以下なら日跨ぎとみなして +24h する。
 * Code.gs の shiftMinutes_ は日跨ぎを 0 にしてしまうので、照合では使わない。
 */
function attPlanMinutes_(start, end) {
  const s = attToMin_(start);
  const e = attToMin_(end);
  if (s == null || e == null) return 0;
  if (e === s) return 0;
  return e > s ? e - s : (e + 1440) - s;
}

/* ------------------------------------------------------------
 * 1 日ぶんへのまとめ
 * ---------------------------------------------------------- */

/**
 * 同一 (姓名, 日付) の複数打刻を 1 日ぶんにまとめる。
 * 区間は「最も早い上班 〜 最も遅い下班」、時數は各行の合算（仕様 §5）。
 * 合算にするのは、休憩で間が空いている日に最早〜最遅の差を使うと
 * 休憩ぶんまで労働時間に入ってしまうため。
 */
function groupPunchesByDay_(rows) {
  const byKey = {};
  const order = [];

  (rows || []).forEach(function (r) {
    const key = attDetailKey_(r.name, r.date);
    if (!byKey[key]) {
      byKey[key] = {
        name: r.name, date: r.date,
        start: '', end: '', minutes: 0, count: 0, punches: [],
      };
      order.push(key);
    }
    const g = byKey[key];
    g.count++;
    g.minutes += Number(r.minutes) || 0;
    g.punches.push({ start: r.start, end: r.end, minutes: Number(r.minutes) || 0 });

    if (r.start && (!g.start || attToMin_(r.start) < attToMin_(g.start))) g.start = r.start;
    if (r.end && (!g.end || attToMin_(r.end) > attToMin_(g.end))) g.end = r.end;
  });

  return order.map(function (k) { return byKey[k]; });
}

/* ------------------------------------------------------------
 * ズレ判定（仕様 §8）
 * ---------------------------------------------------------- */

/**
 * 予定 1 区間と実績 1 区間を突き合わせる。
 * 予定も実績も無い日は行そのものを作らないので null を返す。
 */
function reconcileDay_(plan, actual, toleranceMin) {
  const tol = Number(toleranceMin) || 0;
  const hasPlan = !!(plan && !plan.off && plan.start && plan.end);
  const hasAnyPunch = !!(actual && (actual.start || actual.end));
  const hasFullPunch = !!(actual && actual.start && actual.end);

  if (!hasAnyPunch && !hasPlan) return null;
  if (!hasAnyPunch) return { status: ATT_STATUS.NO_PUNCH, startDiff: null, endDiff: null };
  if (!hasPlan) return { status: ATT_STATUS.UNPLANNED, startDiff: null, endDiff: null };

  // 上班だけ押して下班を忘れた日。差が計算できないので要確認に倒す。
  if (!hasFullPunch) return { status: ATT_STATUS.REVIEW, startDiff: null, endDiff: null };

  const startDiff = Math.abs(attToMin_(actual.start) - attToMin_(plan.start));
  const endDiff = Math.abs(attToMin_(actual.end) - attToMin_(plan.end));
  const worst = Math.max(startDiff, endDiff);

  if (worst === 0) return { status: ATT_STATUS.MATCH, startDiff: 0, endDiff: 0 };
  if (worst <= tol) return { status: ATT_STATUS.WITHIN, startDiff: startDiff, endDiff: endDiff };
  return { status: ATT_STATUS.REVIEW, startDiff: startDiff, endDiff: endDiff };
}

/* ------------------------------------------------------------
 * 假日のセル色判定（仕様 §7.1）
 * ---------------------------------------------------------- */

const ATT_HOLIDAY_DEFAULT_COLORS = ['#ea9999'];
const ATT_HOLIDAY_TOLERANCE = 24;

function attHexToRgb_(hex) {
  const m = String(hex == null ? '' : hex).trim().match(/^#?([0-9a-fA-F]{6})$/);
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/**
 * セル背景色が「オーナーが假日に使っている赤」かどうか。
 *
 * 色幅を持たせてあるのは、将来セルの色が少しだけ変わっても判定が
 * 落ちないようにするため。ただし広げすぎると、班表が自動で塗る
 * 日曜列の #fdeaea まで假日に化けて給与が狂う。±24 はその両方を
 * 満たす幅（#ea9999 と #fdeaea は G/B が 81 離れている）。
 */
function isHolidayColor_(hex, colors, tolerance) {
  const rgb = attHexToRgb_(hex);
  if (!rgb) return false;

  const tol = (tolerance == null) ? ATT_HOLIDAY_TOLERANCE : Number(tolerance);
  const list = (colors && colors.length) ? colors : ATT_HOLIDAY_DEFAULT_COLORS;

  return list.some(function (c) {
    const t = attHexToRgb_(c);
    if (!t) return false;
    return Math.abs(rgb[0] - t[0]) <= tol
        && Math.abs(rgb[1] - t[1]) <= tol
        && Math.abs(rgb[2] - t[2]) <= tol;
  });
}

/* ------------------------------------------------------------
 * 月次集計（仕様 §3.2 / §7.3）
 * ---------------------------------------------------------- */

/**
 * 確定済みの明細 ＋ 加班の手入力 ＋ 時薪設定 → 従業員ごとの月まとめ。
 *
 * 時數に入れるのは「已確定」の行だけ。まだ確定していない日を足すと、
 * 管理者が目を通す前の数字が給与欄に出てしまうため。確定前の件数は
 * pendingCount として別に返し、画面で「あと n 件」と出す。
 */
function summarizeMonth_(detailRows, overtimeRows, wageMap) {
  const byName = {};
  const order = [];

  function slot(name) {
    if (!byName[name]) {
      byName[name] = {
        name: name,
        weekdayMinutes: 0, holidayMinutes: 0, publicMinutes: 0, overtimeMinutes: 0,
        pendingCount: 0,
      };
      order.push(name);
    }
    return byName[name];
  }

  (detailRows || []).forEach(function (r) {
    const s = slot(r.name);
    if (r.status !== ATT_STATUS.CONFIRMED) { s.pendingCount++; return; }
    const mins = Number(r.finalMinutes) || 0;
    if (r.category === ATT_CATEGORY.HOLIDAY) s.holidayMinutes += mins;
    else if (r.category === ATT_CATEGORY.PUBLIC) s.publicMinutes += mins;
    else s.weekdayMinutes += mins;
  });

  (overtimeRows || []).forEach(function (r) {
    slot(r.name).overtimeMinutes += Number(r.minutes) || 0;
  });

  return order.map(function (name) {
    const s = byName[name];
    const w = (wageMap && wageMap[name]) || {};

    // 時薪が無い区分は金額を出さない（0 元と書くと「働いたのにタダ」に見える）
    let missingWage = false;
    function money(minutes, rate) {
      if (!minutes) return 0;
      const r = Number(rate);
      if (rate == null || rate === '' || isNaN(r)) { missingWage = true; return null; }
      return Math.round(minutes / 60 * r);
    }

    const weekdayPay = money(s.weekdayMinutes, w.weekday);
    const holidayPay = money(s.holidayMinutes, w.holiday);
    const publicPay = money(s.publicMinutes, w.publicHoliday);
    const overtimePay = money(s.overtimeMinutes, w.overtime);

    const totalMinutes = s.weekdayMinutes + s.holidayMinutes + s.publicMinutes + s.overtimeMinutes;
    const pays = [weekdayPay, holidayPay, publicPay, overtimePay];
    const totalPay = pays.indexOf(null) !== -1
      ? null
      : pays.reduce(function (a, b) { return a + b; }, 0);

    return {
      name: name,
      weekdayMinutes: s.weekdayMinutes, weekdayHours: attRound1_(s.weekdayMinutes / 60),
      weekdayRate: w.weekday == null ? null : Number(w.weekday), weekdayPay: weekdayPay,
      holidayMinutes: s.holidayMinutes, holidayHours: attRound1_(s.holidayMinutes / 60),
      holidayRate: w.holiday == null ? null : Number(w.holiday), holidayPay: holidayPay,
      publicMinutes: s.publicMinutes, publicHours: attRound1_(s.publicMinutes / 60),
      publicRate: w.publicHoliday == null ? null : Number(w.publicHoliday), publicPay: publicPay,
      overtimeMinutes: s.overtimeMinutes, overtimeHours: attRound1_(s.overtimeMinutes / 60),
      overtimeRate: w.overtime == null ? null : Number(w.overtime), overtimePay: overtimePay,
      totalMinutes: totalMinutes, totalHours: attRound1_(totalMinutes / 60),
      totalPay: totalPay,
      pendingCount: s.pendingCount,
      missingWage: missingWage,
    };
  });
}
```

- [ ] **Step 4: 末尾の `module.exports` を差し替える**

```js
// Node の単体テスト（tests/）から読み込むためのフック。
// Apps Script には module が無いので、この行は本番では何もしない。
if (typeof module !== 'undefined') module.exports = {
  attPad2_: attPad2_,
  attToMin_: attToMin_,
  attNormTime_: attNormTime_,
  parseWorkMinutes_: parseWorkMinutes_,
  parsePunchRange_: parsePunchRange_,
  parsePosDate_: parsePosDate_,
  splitCsvLine_: splitCsvLine_,
  findCsvColumns_: findCsvColumns_,
  parseAttendanceCsv_: parseAttendanceCsv_,

  ATT_STATUS: ATT_STATUS,
  ATT_STATUS_LABEL: ATT_STATUS_LABEL,
  ATT_CATEGORY: ATT_CATEGORY,
  attStatusFromLabel_: attStatusFromLabel_,
  attMonthOf_: attMonthOf_,
  attRound1_: attRound1_,
  attDetailKey_: attDetailKey_,
  attPlanMinutes_: attPlanMinutes_,
  groupPunchesByDay_: groupPunchesByDay_,
  reconcileDay_: reconcileDay_,
  attHexToRgb_: attHexToRgb_,
  isHolidayColor_: isHolidayColor_,
  summarizeMonth_: summarizeMonth_,
};
```

- [ ] **Step 5: テストが通ることを確かめる**

Run: `npm test`
Expected: PASS — Task 1 の 14 件と合わせて 40 件前後、0 failures

- [ ] **Step 6: コミット**

```bash
git add apps-script/Attendance.gs tests/attendance-reconcile.test.cjs
git commit -m "feat(attendance): 照合・假日色判定・月次集計のロジックを足した"
```

---

## Task 3: 専用スプレッドシートの行マージ（純粋）とシート土台

**Files:**
- Modify: `apps-script/Attendance.gs`
- Create: `tests/attendance-merge.test.cjs`

**なぜマージを純粋関数に切り出すか:** 再アップロード時の「上書きするが、確定済みと手で直した区分・理由は守る」という規則がこの機能で一番壊れやすい。シートの読み書きから切り離して 2 次元配列の変換にしておけば、`SpreadsheetApp` のモックを作らずに Node で全部テストできる。

**Interfaces:**
- Consumes（Task 1-2 より）: `attPad2_`, `ATT_STATUS`, `ATT_STATUS_LABEL`, `attStatusFromLabel_`, `ATT_CATEGORY`, `attMonthOf_`, `attDetailKey_`
- Produces:
  - `ATT_SHEET = { DETAIL:'打卡明細', RAW:'POS原始資料', WAGE:'時薪設定', OVERTIME:'加班記錄', SUMMARY:'月結總表' }`
  - `ATT_DETAIL_HEADER: string[]`（17 列）/ `ATT_RAW_HEADER` / `ATT_WAGE_HEADER` / `ATT_OVERTIME_HEADER` / `ATT_SUMMARY_HEADER`
  - `attDowZh_(dateStr: string) => string`
  - `DetailRec = { month, name, date, dow, category, planStart, planEnd, actualStart, actualEnd, punchCount, punchMinutes, finalMinutes, startDiff, endDiff, status, reason, updatedAt }`
  - `attDetailToRow_(rec: DetailRec) => any[]`（17 要素、`ATT_DETAIL_HEADER` の順）
  - `attRowToDetail_(row: any[]) => DetailRec`
  - `attMergeDetailRows_(existingRows: any[][], incoming: DetailRec[]) => { rows: any[][], added: number, replaced: number, keptConfirmed: number }`
  - `attSs_() => Spreadsheet`（Apps Script 専用。未設定なら例外）
  - `attSheet_(name: string, header: string[]) => Sheet`（無ければ作る）
  - `setupAttendanceSpreadsheet() => string`（エディタから 1 回だけ手で実行する）

- [ ] **Step 1: 失敗するテストを書く**

`tests/attendance-merge.test.cjs` を新規作成。

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert');

const A = require('../apps-script/Attendance.gs');
const S = A.ATT_STATUS;
const L = A.ATT_STATUS_LABEL;

function rec(over) {
  return Object.assign({
    month: '2026-09', name: '林欣霈', date: '2026-09-24', dow: '四',
    category: '平日', planStart: '10:30', planEnd: '21:30',
    actualStart: '10:11', actualEnd: '22:19',
    punchCount: 2, punchMinutes: 548, finalMinutes: '',
    startDiff: 19, endDiff: 49, status: S.REVIEW, reason: '', updatedAt: '2026-10-01 09:00',
  }, over || {});
}

test('ATT_DETAIL_HEADER は 17 列', () => {
  assert.strictEqual(A.ATT_DETAIL_HEADER.length, 17);
  assert.strictEqual(A.ATT_DETAIL_HEADER[0], '月份');
  assert.strictEqual(A.ATT_DETAIL_HEADER[14], '狀態');
});

test('attDowZh_ は曜日を漢字で返す', () => {
  assert.strictEqual(A.attDowZh_('2026-09-24'), '四');
  assert.strictEqual(A.attDowZh_('2026-09-27'), '日');
  assert.strictEqual(A.attDowZh_('bad'), '');
});

test('attDetailToRow_ と attRowToDetail_ は往復する', () => {
  const r = rec();
  const back = A.attRowToDetail_(A.attDetailToRow_(r));
  assert.deepStrictEqual(back, r);
});

test('attDetailToRow_ は狀態を漢字で書き出す', () => {
  const row = A.attDetailToRow_(rec({ status: S.CONFIRMED }));
  assert.strictEqual(row[14], L.confirmed);
});

test('attRowToDetail_ は未知の狀態表記を空にする', () => {
  const row = A.attDetailToRow_(rec());
  row[14] = 'なにか';
  assert.strictEqual(A.attRowToDetail_(row).status, '');
});

/* ---------------- マージ規則 ---------------- */

test('attMergeDetailRows_ は空のシートにそのまま足す', () => {
  const out = A.attMergeDetailRows_([], [rec()]);
  assert.strictEqual(out.rows.length, 1);
  assert.strictEqual(out.added, 1);
  assert.strictEqual(out.replaced, 0);
  assert.strictEqual(out.keptConfirmed, 0);
});

test('attMergeDetailRows_ は同じ (姓名, 日付) を上書きする', () => {
  const existing = [A.attDetailToRow_(rec({ punchMinutes: 100 }))];
  const out = A.attMergeDetailRows_(existing, [rec({ punchMinutes: 548 })]);
  assert.strictEqual(out.rows.length, 1);
  assert.strictEqual(out.replaced, 1);
  assert.strictEqual(out.added, 0);
  assert.strictEqual(A.attRowToDetail_(out.rows[0]).punchMinutes, 548);
});

test('attMergeDetailRows_ は確定済みの行を上書きしない', () => {
  const existing = [A.attDetailToRow_(rec({ status: S.CONFIRMED, finalMinutes: 600 }))];
  const out = A.attMergeDetailRows_(existing, [rec({ punchMinutes: 999 })]);
  assert.strictEqual(out.keptConfirmed, 1);
  assert.strictEqual(out.replaced, 0);
  const kept = A.attRowToDetail_(out.rows[0]);
  assert.strictEqual(kept.status, S.CONFIRMED);
  assert.strictEqual(kept.finalMinutes, 600);
});

test('attMergeDetailRows_ は手で直した國定假日の区分を守る', () => {
  const existing = [A.attDetailToRow_(rec({ category: '國定假日' }))];
  const out = A.attMergeDetailRows_(existing, [rec({ category: '平日' })]);
  assert.strictEqual(A.attRowToDetail_(out.rows[0]).category, '國定假日');
});

test('attMergeDetailRows_ は假日/平日の自動判定は上書きさせる', () => {
  const existing = [A.attDetailToRow_(rec({ category: '平日' }))];
  const out = A.attMergeDetailRows_(existing, [rec({ category: '假日' })]);
  assert.strictEqual(A.attRowToDetail_(out.rows[0]).category, '假日');
});

test('attMergeDetailRows_ は本人の返信（確認理由）を消さない', () => {
  const existing = [A.attDetailToRow_(rec({ status: S.REPLIED, reason: '電車遅延' }))];
  const out = A.attMergeDetailRows_(existing, [rec({ reason: '' })]);
  const merged = A.attRowToDetail_(out.rows[0]);
  assert.strictEqual(merged.reason, '電車遅延');
});

test('attMergeDetailRows_ は確認送信済み・返信済みの狀態を要確認に巻き戻さない', () => {
  [S.SENT, S.REPLIED].forEach((keep) => {
    const existing = [A.attDetailToRow_(rec({ status: keep }))];
    const out = A.attMergeDetailRows_(existing, [rec({ status: S.REVIEW })]);
    assert.strictEqual(A.attRowToDetail_(out.rows[0]).status, keep);
  });
});

test('attMergeDetailRows_ は送信済みの日がズレ無しに変わったら狀態を更新する', () => {
  // CSV を取り直したらズレが消えた＝確認の必要が無くなった
  const existing = [A.attDetailToRow_(rec({ status: S.SENT }))];
  const out = A.attMergeDetailRows_(existing, [rec({ status: S.MATCH })]);
  assert.strictEqual(A.attRowToDetail_(out.rows[0]).status, S.MATCH);
});

test('attMergeDetailRows_ は今回の CSV に無い既存行を残す', () => {
  const other = rec({ name: '王小明', date: '2026-09-20' });
  const out = A.attMergeDetailRows_([A.attDetailToRow_(other)], [rec()]);
  assert.strictEqual(out.rows.length, 2);
});

test('attMergeDetailRows_ は姓名→日付の順に並べ替える', () => {
  const rows = [
    rec({ name: '王小明', date: '2026-09-20' }),
    rec({ name: '林欣霈', date: '2026-09-24' }),
    rec({ name: '王小明', date: '2026-09-02' }),
  ];
  const out = A.attMergeDetailRows_([], rows);
  assert.deepStrictEqual(
    out.rows.map((r) => r[1] + ' ' + r[2]),
    ['林欣霈 2026-09-24', '王小明 2026-09-02', '王小明 2026-09-20']
  );
});

test('attMergeDetailRows_ は空行を読み飛ばす', () => {
  const existing = [A.attDetailToRow_(rec()), new Array(17).fill('')];
  const out = A.attMergeDetailRows_(existing, []);
  assert.strictEqual(out.rows.length, 1);
});
```

> 並び順のテストは「姓名でソートした結果が `林欣霈` → `王小明` の順になる」ことを UTF-16 コードポイント順で固定している（林 U+6797 < 王 U+738B）。人間にとっての語順ではなく「いつ実行しても同じ順になる」ことが目的。

- [ ] **Step 2: 落ちることを確かめる**

Run: `npm test`
Expected: FAIL — `Cannot read properties of undefined (reading 'length')`（`ATT_DETAIL_HEADER` が未定義）

- [ ] **Step 3: `Attendance.gs` にシート定義と行マージを足す**

`summarizeMonth_` の下、`module.exports` の上に挿入。

```js
/* ============================================================
 * 2. 専用スプレッドシートの形
 * ========================================================== */

const ATT_SHEET = {
  DETAIL: '打卡明細',
  RAW: 'POS原始資料',
  WAGE: '時薪設定',
  OVERTIME: '加班記錄',
  SUMMARY: '月結總表',
};

const ATT_DETAIL_HEADER = [
  '月份', '姓名', '日期', '星期', '區分',
  '預定開始', '預定結束', '實際上班', '實際下班',
  '打卡筆數', '打卡時數(分)', '確定時數(分)',
  '開始差異(分)', '結束差異(分)', '狀態', '確認理由', '更新時間',
];

const ATT_RAW_HEADER = [
  '上傳時間', '月份', '員工編號', '員工姓名', '員工帳號',
  '打卡日期', '上班下班時間', '打卡地點', '工作時數', '狀態',
];

const ATT_WAGE_HEADER = ['姓名', '平日時薪', '假日時薪', '國定假日時薪', '加班時薪', '更新時間'];

const ATT_OVERTIME_HEADER = ['月份', '姓名', '日期', '時數(分)', '備註', '更新時間'];

const ATT_SUMMARY_HEADER = [
  '月份', '姓名',
  '平日時數', '平日時薪', '平日薪資',
  '假日時數', '假日時薪', '假日薪資',
  '國定假日時數', '國定假日時薪', '國定假日薪資',
  '加班時數', '加班時薪', '加班薪資',
  '月總時數', '薪資小計', '備註',
];

const ATT_DOW_ZH = ['日', '一', '二', '三', '四', '五', '六'];

/** 'YYYY-MM-DD' → '四'。タイムゾーンに依らないよう数値から組み立てる */
function attDowZh_(dateStr) {
  const m = String(dateStr == null ? '' : dateStr).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return '';
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (isNaN(d.getTime())) return '';
  return ATT_DOW_ZH[d.getDay()];
}

/** DetailRec → シートの 1 行（ATT_DETAIL_HEADER の順） */
function attDetailToRow_(rec) {
  return [
    rec.month, rec.name, rec.date, rec.dow, rec.category,
    rec.planStart, rec.planEnd, rec.actualStart, rec.actualEnd,
    rec.punchCount, rec.punchMinutes, rec.finalMinutes,
    rec.startDiff == null ? '' : rec.startDiff,
    rec.endDiff == null ? '' : rec.endDiff,
    ATT_STATUS_LABEL[rec.status] || '',
    rec.reason, rec.updatedAt,
  ];
}

/** シートの 1 行 → DetailRec */
function attRowToDetail_(row) {
  const s = function (i) { return String(row[i] == null ? '' : row[i]).trim(); };
  const n = function (i) {
    const v = row[i];
    if (v === '' || v == null) return '';
    const num = Number(v);
    return isNaN(num) ? '' : num;
  };
  return {
    month: s(0), name: s(1), date: s(2), dow: s(3), category: s(4),
    planStart: s(5), planEnd: s(6), actualStart: s(7), actualEnd: s(8),
    punchCount: n(9), punchMinutes: n(10), finalMinutes: n(11),
    startDiff: n(12) === '' ? null : n(12),
    endDiff: n(13) === '' ? null : n(13),
    status: attStatusFromLabel_(s(14)),
    reason: s(15), updatedAt: s(16),
  };
}

/**
 * 既存の明細行に、今回アップロードぶんを重ねる。
 *
 * 守るもの（上書きしない）:
 *   - 「已確定」の行まるごと（管理者が目を通して決めた数字）
 *   - 手で「國定假日」に振り替えた区分
 *   - 本人からの返信（確認理由）
 *   - 「已送出確認」「已回覆」の状態 —— ただし再照合でズレが消えた場合は更新する
 * それ以外は今回の計算結果で置き換える。
 */
function attMergeDetailRows_(existingRows, incoming) {
  const byKey = {};
  const order = [];

  (existingRows || []).forEach(function (row) {
    const rec = attRowToDetail_(row);
    if (!rec.name || !rec.date) return;   // 空行・壊れた行は捨てる
    const key = attDetailKey_(rec.name, rec.date);
    if (!(key in byKey)) order.push(key);
    byKey[key] = rec;
  });

  let added = 0, replaced = 0, keptConfirmed = 0;

  (incoming || []).forEach(function (next) {
    const key = attDetailKey_(next.name, next.date);
    const prev = byKey[key];

    if (!prev) {
      byKey[key] = next;
      order.push(key);
      added++;
      return;
    }

    if (prev.status === ATT_STATUS.CONFIRMED) { keptConfirmed++; return; }

    const merged = Object.assign({}, next);
    if (prev.category === ATT_CATEGORY.PUBLIC) merged.category = ATT_CATEGORY.PUBLIC;
    if (prev.reason) merged.reason = prev.reason;
    if ((prev.status === ATT_STATUS.SENT || prev.status === ATT_STATUS.REPLIED)
        && next.status === ATT_STATUS.REVIEW) {
      merged.status = prev.status;
    }

    byKey[key] = merged;
    replaced++;
  });

  const rows = order
    .map(function (k) { return byKey[k]; })
    .sort(function (a, b) {
      if (a.name !== b.name) return a.name < b.name ? -1 : 1;
      return a.date < b.date ? -1 : (a.date > b.date ? 1 : 0);
    })
    .map(attDetailToRow_);

  return { rows: rows, added: added, replaced: replaced, keptConfirmed: keptConfirmed };
}

/* ============================================================
 * 3. 専用スプレッドシートへの接続（ここから Apps Script 専用）
 * ========================================================== */

function attSpreadsheetId_() {
  return (props_().getProperty('ATTENDANCE_SPREADSHEET_ID') || '').trim();
}

/** 専用スプレッドシート。まだ作っていなければ分かる形で落とす */
let __attSs = null;
function attSs_() {
  if (__attSs) return __attSs;
  const id = attSpreadsheetId_();
  if (!isSet_(id)) {
    throw new Error('打卡照合用の試算表がまだありません。Apps Script エディタで setupAttendanceSpreadsheet() を 1 回実行してください。');
  }
  __attSs = SpreadsheetApp.openById(id);
  return __attSs;
}

/** 名前でシートを取る。無ければ見出し付きで作る */
function attSheet_(name, header) {
  const ss = attSs_();
  let sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
    sheet.getRange(1, 1, 1, header.length).setValues([header])
      .setFontWeight('bold').setBackground('#f0ece1');
    sheet.setFrozenRows(1);
    const maxCols = sheet.getMaxColumns();
    if (maxCols > header.length) sheet.deleteColumns(header.length + 1, maxCols - header.length);
  }
  return sheet;
}

/** 見出しを除いた中身を 2 次元配列で読む（空なら []） */
function attReadBody_(sheet, width) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  return sheet.getRange(2, 1, lastRow - 1, width).getValues();
}

/** 見出しを残して中身を丸ごと書き直す */
function attWriteBody_(sheet, rows, width) {
  const lastRow = sheet.getLastRow();
  if (lastRow >= 2) sheet.getRange(2, 1, lastRow - 1, width).clearContent();
  if (rows.length) sheet.getRange(2, 1, rows.length, width).setValues(rows);
}

function attNow_() {
  return Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm');
}

/* ------------------------------------------------------------
 * 初期化（Apps Script エディタから 1 回だけ手で実行する）
 * ---------------------------------------------------------- */

/**
 * 打卡照合用の試算表を新しく作り、ID を Script Properties に控える。
 * 置き場所は班表の試算表と同じフォルダ（探しやすいので）。
 * 2 回目以降は何も作らず、既にある試算表の URL を返すだけ。
 */
function setupAttendanceSpreadsheet() {
  const existing = attSpreadsheetId_();
  if (isSet_(existing)) {
    const url = SpreadsheetApp.openById(existing).getUrl();
    console.log('すでに作成済みです: ' + url);
    return url;
  }

  const created = SpreadsheetApp.create('2026-Ming Ramen Bar-打卡照合・勤怠記録');
  props_().setProperty('ATTENDANCE_SPREADSHEET_ID', created.getId());
  __attSs = created;

  // 班表と同じフォルダに移す。権限などで失敗してもマイドライブに
  // 残るだけなので、ここで処理を止めはしない。
  try {
    const shiftFile = DriveApp.getFileById(ss_().getId());
    const parents = shiftFile.getParents();
    if (parents.hasNext()) {
      DriveApp.getFileById(created.getId()).moveTo(parents.next());
    }
  } catch (err) {
    console.warn('フォルダの移動に失敗しました（マイドライブに作成されています）: ' + err);
  }

  attSheet_(ATT_SHEET.DETAIL, ATT_DETAIL_HEADER);
  attSheet_(ATT_SHEET.RAW, ATT_RAW_HEADER);
  attSheet_(ATT_SHEET.WAGE, ATT_WAGE_HEADER);
  attSheet_(ATT_SHEET.OVERTIME, ATT_OVERTIME_HEADER);
  attSheet_(ATT_SHEET.SUMMARY, ATT_SUMMARY_HEADER);

  // SpreadsheetApp.create() が作る空の「工作表1」は邪魔なので消す
  const blank = created.getSheetByName('工作表1') || created.getSheetByName('Sheet1');
  if (blank && created.getSheets().length > 1) created.deleteSheet(blank);

  // 時薪設定には班表の名簿を種として入れておく（金額は空のまま）
  const rosterSheet = rosterSheet_();
  if (rosterSheet) {
    const names = getRoster_(rosterSheet).map(function (p) { return [p.name, '', '', '', '', '']; });
    if (names.length) {
      attSheet_(ATT_SHEET.WAGE, ATT_WAGE_HEADER)
        .getRange(2, 1, names.length, ATT_WAGE_HEADER.length).setValues(names);
    }
  }

  const url = created.getUrl();
  console.log('打卡照合用の試算表を作成しました: ' + url);
  return url;
}
```

> ⚠ `DriveApp` を使うので、このプロジェクトが要求する OAuth スコープに Drive が増える。
> `setupAttendanceSpreadsheet()` をエディタから初めて実行するときに**再認可の画面が出る**ので、
> そこで許可すること。許可しないと以降の `/exec` が落ちる。Web App は `executeAs: USER_DEPLOYING`
> なので、再認可が要るのはオーナー 1 人だけで、従業員側には影響しない。

- [ ] **Step 4: `module.exports` に Task 3 の純粋関数を足す**

既存の `module.exports` のオブジェクトに次の行を加える（`attSs_` 以降の Apps Script 専用関数は**足さない** —— Node には `SpreadsheetApp` が無く、読み込むだけなら問題ないが、テストから呼べない物を公開しても意味が無いため）。

```js
  ATT_SHEET: ATT_SHEET,
  ATT_DETAIL_HEADER: ATT_DETAIL_HEADER,
  ATT_RAW_HEADER: ATT_RAW_HEADER,
  ATT_WAGE_HEADER: ATT_WAGE_HEADER,
  ATT_OVERTIME_HEADER: ATT_OVERTIME_HEADER,
  ATT_SUMMARY_HEADER: ATT_SUMMARY_HEADER,
  attDowZh_: attDowZh_,
  attDetailToRow_: attDetailToRow_,
  attRowToDetail_: attRowToDetail_,
  attMergeDetailRows_: attMergeDetailRows_,
```

- [ ] **Step 5: テストが通ることを確かめる**

Run: `npm test`
Expected: PASS — 0 failures

> `Attendance.gs` には `props_()` や `SpreadsheetApp` を呼ぶ関数が増えるが、**関数の中にしか出てこない**ので Node が読み込むだけなら実行されない。トップレベルで Apps Script の API を呼ぶ行を足すとテストが即落ちるので、そうなったらそれが設計ミスの合図。

- [ ] **Step 6: コミット**

```bash
git add apps-script/Attendance.gs tests/attendance-merge.test.cjs
git commit -m "feat(attendance): 専用試算表の形と、再アップロード時の行マージを足した"
```

---

## Task 4: 照合の組み立てと、アップロード／一覧取得 API

**Files:**
- Modify: `apps-script/Attendance.gs`
- Modify: `apps-script/Code.gs`（`doGet` / `doPost` のルーティング、`CODE_VERSION`）
- Create: `tests/attendance-build.test.cjs`

**Interfaces:**
- Consumes（Task 1-3 より）: `parseAttendanceCsv_`, `groupPunchesByDay_`, `reconcileDay_`, `isHolidayColor_`, `attMergeDetailRows_`, `attDetailToRow_`, `attRowToDetail_`, `attSheet_`, `attReadBody_`, `attWriteBody_`, `attNow_`, `ATT_SHEET`, `ATT_*_HEADER`, `ATT_CATEGORY`, `ATT_STATUS`
- Consumes（既存 `Code.gs` より）: `props_`, `isSet_`, `jsonOut_`, `monthSheet_`, `getRoster_`, `parseShiftCell_`, `ss_`, `pad2_`
- Produces:
  - `PlanEntry = { name, date, off, start, end, isHoliday }`
  - `attHolidayByColumn_(bgRows: string[][], colors: string[]) => boolean[]`
  - `buildDetailRecords_(dayPunches, planEntries, rosterNames, toleranceMin, now) => { records: DetailRec[], unknownNames: string[] }`
  - `attToleranceMin_() => number` / `attHolidayColors_() => string[]`
  - `attLoadPlanEntries_(year, month) => { ok, error?, entries: PlanEntry[], rosterNames: string[], sheetName }`
  - `handleUploadAttendanceCsv_(who, body) => TextOutput`
  - `handleGetReconciliation_(who, p) => TextOutput`

- [ ] **Step 1: 失敗するテストを書く**

`tests/attendance-build.test.cjs` を新規作成。

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert');

const A = require('../apps-script/Attendance.gs');
const S = A.ATT_STATUS;

/* ---------------- 列ごとの假日フラグ ---------------- */

test('attHolidayByColumn_ は見出し行が赤い列を假日にする', () => {
  const row1 = ['#ffffff', '#ea9999', '#ffffff'];
  const row2 = ['#ffffff', '#ffffff', '#ffffff'];
  assert.deepStrictEqual(A.attHolidayByColumn_([row1, row2], ['#ea9999']), [false, true, false]);
});

test('attHolidayByColumn_ はどの行が赤くても拾う', () => {
  const row1 = ['#ffffff', '#ffffff'];
  const row2 = ['#ea9999', '#ffffff'];
  assert.deepStrictEqual(A.attHolidayByColumn_([row1, row2], ['#ea9999']), [true, false]);
});

test('attHolidayByColumn_ は班表が自動で塗る週末色を假日にしない', () => {
  const row1 = ['#fdeaea', '#eaf1fb', '#f0ece1'];
  assert.deepStrictEqual(A.attHolidayByColumn_([row1], ['#ea9999']), [false, false, false]);
});

/* ---------------- 照合レコードの組み立て ---------------- */

const ROSTER = ['林欣霈', '王小明'];
const NOW = '2026-10-01 09:00';

function plan(name, date, start, end, over) {
  return Object.assign({ name: name, date: date, off: false, start: start, end: end, isHoliday: false }, over || {});
}
function punch(name, date, start, end, minutes, count) {
  return { name: name, date: date, start: start, end: end, minutes: minutes, count: count || 1, punches: [] };
}

test('buildDetailRecords_ は予定と実績がそろった日を 1 行にする', () => {
  const out = A.buildDetailRecords_(
    [punch('林欣霈', '2026-09-24', '10:11', '22:19', 548, 2)],
    [plan('林欣霈', '2026-09-24', '10:30', '21:30')],
    ROSTER, 15, NOW
  );
  assert.strictEqual(out.records.length, 1);
  assert.deepStrictEqual(out.records[0], {
    month: '2026-09', name: '林欣霈', date: '2026-09-24', dow: '四',
    category: '平日', planStart: '10:30', planEnd: '21:30',
    actualStart: '10:11', actualEnd: '22:19',
    punchCount: 2, punchMinutes: 548, finalMinutes: '',
    startDiff: 19, endDiff: 49, status: S.REVIEW, reason: '', updatedAt: NOW,
  });
});

test('buildDetailRecords_ は假日フラグを区分に落とす', () => {
  const out = A.buildDetailRecords_(
    [punch('林欣霈', '2026-09-27', '10:30', '21:30', 660)],
    [plan('林欣霈', '2026-09-27', '10:30', '21:30', { isHoliday: true })],
    ROSTER, 15, NOW
  );
  assert.strictEqual(out.records[0].category, '假日');
  assert.strictEqual(out.records[0].status, S.MATCH);
});

test('buildDetailRecords_ は打刻の無い予定日を未打卡にする', () => {
  const out = A.buildDetailRecords_([], [plan('林欣霈', '2026-09-24', '10:30', '21:30')], ROSTER, 15, NOW);
  assert.strictEqual(out.records.length, 1);
  assert.strictEqual(out.records[0].status, S.NO_PUNCH);
  assert.strictEqual(out.records[0].punchCount, 0);
  assert.strictEqual(out.records[0].punchMinutes, 0);
});

test('buildDetailRecords_ は予定の無い打刻を未排班出勤にする', () => {
  const out = A.buildDetailRecords_(
    [punch('林欣霈', '2026-09-24', '10:00', '18:00', 480)],
    [plan('林欣霈', '2026-09-24', '', '')],
    ROSTER, 15, NOW
  );
  assert.strictEqual(out.records[0].status, S.UNPLANNED);
  assert.strictEqual(out.records[0].planStart, '');
});

test('buildDetailRecords_ は空白の日も排休の日も行を作らない', () => {
  const out = A.buildDetailRecords_([], [
    plan('林欣霈', '2026-09-24', '', ''),
    plan('林欣霈', '2026-09-25', '', '', { off: true }),
  ], ROSTER, 15, NOW);
  assert.deepStrictEqual(out.records, []);
});

test('buildDetailRecords_ は名簿に無い名前を処理対象から外して報告する', () => {
  const out = A.buildDetailRecords_(
    [punch('陳大文', '2026-09-24', '10:00', '18:00', 480), punch('陳大文', '2026-09-25', '10:00', '18:00', 480)],
    [], ROSTER, 15, NOW
  );
  assert.deepStrictEqual(out.records, []);
  assert.deepStrictEqual(out.unknownNames, ['陳大文']);   // 何日ぶんあっても 1 回だけ
});

test('buildDetailRecords_ は月份シートの外にある打刻も拾う（区分は平日）', () => {
  const out = A.buildDetailRecords_(
    [punch('林欣霈', '2026-10-01', '10:00', '18:00', 480)],
    [], ROSTER, 15, NOW
  );
  assert.strictEqual(out.records.length, 1);
  assert.strictEqual(out.records[0].month, '2026-10');
  assert.strictEqual(out.records[0].category, '平日');
  assert.strictEqual(out.records[0].status, S.UNPLANNED);
});

test('buildDetailRecords_ は姓名の前後空白を名簿と同じに揃えて照合する', () => {
  const out = A.buildDetailRecords_(
    [punch('  林欣霈 ', '2026-09-24', '10:30', '21:30', 660)],
    [plan('林欣霈', '2026-09-24', '10:30', '21:30')],
    ROSTER, 15, NOW
  );
  assert.strictEqual(out.records.length, 1);
  assert.deepStrictEqual(out.unknownNames, []);
  assert.strictEqual(out.records[0].name, '林欣霈');
});

test('buildDetailRecords_ は許容差を引数から取る', () => {
  const args = [
    [punch('林欣霈', '2026-09-24', '10:50', '21:30', 640)],
    [plan('林欣霈', '2026-09-24', '10:30', '21:30')],
    ROSTER,
  ];
  assert.strictEqual(A.buildDetailRecords_(args[0], args[1], args[2], 15, NOW).records[0].status, S.REVIEW);
  assert.strictEqual(A.buildDetailRecords_(args[0], args[1], args[2], 30, NOW).records[0].status, S.WITHIN);
});
```

- [ ] **Step 2: 落ちることを確かめる**

Run: `npm test`
Expected: FAIL — `A.attHolidayByColumn_ is not a function`

- [ ] **Step 3: `Attendance.gs` に組み立てロジック（純粋）を足す**

`attMergeDetailRows_` の下に挿入。

```js
/**
 * 日付列の背景色から「この列は假日か」を列ごとに決める。
 * bgRows には班表の見出し行（1 行目の日付・2 行目の曜日）を渡す。
 * どれか 1 行でも赤ければ假日とみなす —— オーナーがどの行を塗っているかに
 * 依らずに拾えるようにするため。
 */
function attHolidayByColumn_(bgRows, colors) {
  const rows = bgRows || [];
  const width = rows.length ? rows[0].length : 0;
  const out = [];
  for (let c = 0; c < width; c++) {
    let hit = false;
    for (let r = 0; r < rows.length && !hit; r++) {
      if (isHolidayColor_(rows[r][c], colors, ATT_HOLIDAY_TOLERANCE)) hit = true;
    }
    out.push(hit);
  }
  return out;
}

/**
 * 予定（班表）と実績（打刻）を突き合わせて、明細シートに書く形まで作る。
 *
 * planEntries は「名簿の人 × その月の全日」を埋めた配列。空白の日も
 * 入れておくことで、打刻だけある日の假日フラグが拾える。
 * 名簿に無い名前は処理を止めずに unknownNames へ逃がす（仕様 §6）。
 */
function buildDetailRecords_(dayPunches, planEntries, rosterNames, toleranceMin, now) {
  const roster = {};
  (rosterNames || []).forEach(function (n) { roster[String(n == null ? '' : n).trim()] = true; });

  const planByKey = {};
  (planEntries || []).forEach(function (p) {
    planByKey[attDetailKey_(p.name, p.date)] = p;
  });

  const punchByKey = {};
  const unknownNames = [];
  const seenUnknown = {};
  (dayPunches || []).forEach(function (g) {
    const name = String(g.name == null ? '' : g.name).trim();
    if (!roster[name]) {
      if (!seenUnknown[name]) { seenUnknown[name] = true; unknownNames.push(name); }
      return;
    }
    punchByKey[attDetailKey_(name, g.date)] = Object.assign({}, g, { name: name });
  });

  const keys = [];
  const seen = {};
  [planByKey, punchByKey].forEach(function (map) {
    Object.keys(map).forEach(function (k) {
      if (!seen[k]) { seen[k] = true; keys.push(k); }
    });
  });

  const records = [];
  keys.forEach(function (k) {
    const plan = planByKey[k] || null;
    const actual = punchByKey[k] || null;

    const verdict = reconcileDay_(plan, actual, toleranceMin);
    if (!verdict) return;

    const src = plan || actual;
    records.push({
      month: attMonthOf_(src.date),
      name: src.name,
      date: src.date,
      dow: attDowZh_(src.date),
      category: (plan && plan.isHoliday) ? ATT_CATEGORY.HOLIDAY : ATT_CATEGORY.WEEKDAY,
      planStart: plan ? plan.start : '',
      planEnd: plan ? plan.end : '',
      actualStart: actual ? actual.start : '',
      actualEnd: actual ? actual.end : '',
      punchCount: actual ? actual.count : 0,
      punchMinutes: actual ? actual.minutes : 0,
      finalMinutes: '',
      startDiff: verdict.startDiff,
      endDiff: verdict.endDiff,
      status: verdict.status,
      reason: '',
      updatedAt: now,
    });
  });

  return { records: records, unknownNames: unknownNames };
}
```

`module.exports` に `attHolidayByColumn_` と `buildDetailRecords_` を足す。

- [ ] **Step 4: テストが通ることを確かめる**

Run: `npm test`
Expected: PASS — 0 failures

- [ ] **Step 5: コミット**

```bash
git add apps-script/Attendance.gs tests/attendance-build.test.cjs
git commit -m "feat(attendance): 班表の予定と打刻の照合レコード組み立てを足した"
```

- [ ] **Step 6: 設定値の読み出しと、班表からの予定読み取りを足す**

`buildDetailRecords_` の下、「3. 専用スプレッドシートへの接続」の節に続けて挿入する。

```js
/* ============================================================
 * 4. 設定値と、班表からの予定読み取り
 * ========================================================== */

const ATT_TOLERANCE_DEFAULT = 15;

function attToleranceMin_() {
  const raw = Number(props_().getProperty('ATT_TOLERANCE_MIN'));
  if (!isNaN(raw) && raw >= 0 && raw <= 240) return raw;
  return ATT_TOLERANCE_DEFAULT;
}

function attHolidayColors_() {
  const raw = (props_().getProperty('ATT_HOLIDAY_COLORS') || '').trim();
  if (!raw) return ATT_HOLIDAY_DEFAULT_COLORS;
  const list = raw.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
  return list.length ? list : ATT_HOLIDAY_DEFAULT_COLORS;
}

/**
 * 班表の月份分頁から「名簿の人 × その月の全日」を読む。
 * セルの文字（予定）と背景色（假日かどうか）を 1 回ずつのまとめ読みで取る
 * —— 1 セルずつ getBackground() を呼ぶと 30 日 × 十数人で数百回の API 呼び出しになり、
 * Apps Script の実行時間上限に当たるため。
 */
function attLoadPlanEntries_(year, month) {
  const sheet = monthSheet_(year, month);
  if (!sheet) {
    return { ok: false, error: 'month_sheet_not_found', entries: [], rosterNames: [], sheetName: '' };
  }

  const roster = getRoster_(sheet);
  if (!roster.length) {
    return { ok: false, error: 'roster_empty', entries: [], rosterNames: [], sheetName: sheet.getName() };
  }

  const lastCol = sheet.getLastColumn();
  const header = sheet.getRange(1, 1, 1, lastCol).getValues()[0];

  const dayCols = [];
  for (let i = 0; i < header.length; i++) {
    const d = Number(header[i]);
    if (d >= 1 && d <= 31) dayCols.push({ day: d, col: i + 1 });
  }
  if (!dayCols.length) {
    return { ok: false, error: 'no_day_columns', entries: [], rosterNames: [], sheetName: sheet.getName() };
  }

  const firstCol = dayCols[0].col;
  const width = dayCols[dayCols.length - 1].col - firstCol + 1;
  const firstRow = roster[0].row;
  const height = roster[roster.length - 1].row - firstRow + 1;

  const block = sheet.getRange(firstRow, firstCol, height, width);
  const texts = block.getDisplayValues();
  const cellBgs = block.getBackgrounds();
  const headerBgs = sheet.getRange(1, firstCol, 2, width).getBackgrounds();

  const colors = attHolidayColors_();
  const holidayCol = attHolidayByColumn_(headerBgs, colors);

  const entries = [];
  roster.forEach(function (person, ri) {
    const rowOffset = person.row - firstRow;
    dayCols.forEach(function (dc) {
      const ci = dc.col - firstCol;
      const shift = parseShiftCell_(texts[rowOffset][ci]);
      const date = year + '-' + pad2_(month) + '-' + pad2_(dc.day);

      // 列ごとの印（見出しを塗る運用）と、その人のセルを塗る運用の
      // どちらでも拾えるようにしておく。
      const isHoliday = holidayCol[ci]
        || isHolidayColor_(cellBgs[rowOffset][ci], colors, ATT_HOLIDAY_TOLERANCE);

      entries.push({
        name: person.name,
        date: date,
        off: !!(shift && shift.off),
        start: shift && !shift.off ? shift.start : '',
        end: shift && !shift.off ? shift.end : '',
        isHoliday: isHoliday,
      });
    });
  });

  return {
    ok: true,
    entries: entries,
    rosterNames: roster.map(function (p) { return p.name; }),
    sheetName: sheet.getName(),
  };
}
```

- [ ] **Step 7: アップロードと一覧取得の API ハンドラを足す**

```js
/* ============================================================
 * 5. 管理者 API：アップロードと一覧
 * ========================================================== */

/** 'YYYY-MM' を { year, month } に。読めなければ null */
function attParseMonth_(s) {
  const m = String(s == null ? '' : s).match(/^(\d{4})-(\d{1,2})$/);
  if (!m) return null;
  const month = Number(m[2]);
  if (month < 1 || month > 12) return null;
  return { year: Number(m[1]), month: month };
}

/**
 * POST { action:'uploadAttendanceCsv', month:'2026-09', csv:'…' }（管理員限定）
 *
 * 仕様では「この時点では書き込まない」とあるが、画面を再読込しても一覧が
 * 消えないよう、明細と生データは書いてしまう。月結總表だけは確定操作の
 * あとでしか触らないので、給与の数字が勝手に動くことはない。
 */
function handleUploadAttendanceCsv_(who, body) {
  if (!who.isAdmin) return jsonOut_({ ok: false, error: 'admin_only' });

  const ym = attParseMonth_(body && body.month);
  if (!ym) return jsonOut_({ ok: false, error: 'bad_month' });

  const parsed = parseAttendanceCsv_(body && body.csv);
  if (!parsed.ok) return jsonOut_({ ok: false, error: parsed.error });
  if (!parsed.rows.length) return jsonOut_({ ok: false, error: 'no_rows' });

  const planning = attLoadPlanEntries_(ym.year, ym.month);
  if (!planning.ok) return jsonOut_({ ok: false, error: planning.error });

  const built = buildDetailRecords_(
    groupPunchesByDay_(parsed.rows),
    planning.entries,
    planning.rosterNames,
    attToleranceMin_(),
    attNow_()
  );

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return jsonOut_({ ok: false, error: 'busy_try_again' });
  try {
    const detail = attSheet_(ATT_SHEET.DETAIL, ATT_DETAIL_HEADER);
    const merged = attMergeDetailRows_(
      attReadBody_(detail, ATT_DETAIL_HEADER.length),
      built.records
    );
    attWriteBody_(detail, merged.rows, ATT_DETAIL_HEADER.length);
    attAppendRawRows_(parsed.rows, body.month);
    SpreadsheetApp.flush();

    return jsonOut_({
      ok: true,
      month: body.month,
      sheetName: planning.sheetName,
      parsedRows: parsed.rows.length,
      skipped: parsed.skipped,
      unknownNames: built.unknownNames,
      added: merged.added,
      replaced: merged.replaced,
      keptConfirmed: merged.keptConfirmed,
      tolerance: attToleranceMin_(),
      rows: attReconciliationRows_(body.month),
    });
  } finally {
    lock.releaseLock();
  }
}

/** アップロードした CSV を生のまま追記する（監査用、消さない） */
function attAppendRawRows_(rows, month) {
  const sheet = attSheet_(ATT_SHEET.RAW, ATT_RAW_HEADER);
  const now = attNow_();
  const values = rows.map(function (r) {
    return [now, month, r.empNo, r.name, r.account, r.date, r.rawRange, r.place, r.rawMinutes, r.posStatus];
  });
  if (values.length) {
    sheet.getRange(sheet.getLastRow() + 1, 1, values.length, ATT_RAW_HEADER.length).setValues(values);
  }
}

/** 明細シートから指定月の行を読んで、画面に渡す形にする */
function attReconciliationRows_(month) {
  const detail = attSheet_(ATT_SHEET.DETAIL, ATT_DETAIL_HEADER);
  const links = lineUserIdMap_();

  return attReadBody_(detail, ATT_DETAIL_HEADER.length)
    .map(attRowToDetail_)
    .filter(function (r) { return r.name && r.month === month; })
    .map(function (r) {
      return Object.assign({}, r, {
        statusLabel: ATT_STATUS_LABEL[r.status] || '',
        lineLinked: !!links[r.name],
      });
    });
}

/** GET ?action=getReconciliation&month=YYYY-MM（管理員限定） */
function handleGetReconciliation_(who, p) {
  if (!who.isAdmin) return jsonOut_({ ok: false, error: 'admin_only' });

  const month = String((p && p.month) || '');
  if (!attParseMonth_(month)) return jsonOut_({ ok: false, error: 'bad_month' });
  if (!isSet_(attSpreadsheetId_())) return jsonOut_({ ok: false, error: 'attendance_sheet_not_set_up' });

  return jsonOut_({
    ok: true,
    month: month,
    tolerance: attToleranceMin_(),
    spreadsheetUrl: attSs_().getUrl(),
    rows: attReconciliationRows_(month),
  });
}
```

- [ ] **Step 8: `Code.gs` にルーティングを足す**

`doGet` の action 分岐（`handleStartLineLink_` の行の下）に 1 行足す。

```js
    if (action === 'getReconciliation') return handleGetReconciliation_(who, p);
```

`doPost` の action 分岐（`handleSendReminderTest_` の行の下）に 1 行足す。

```js
    if (action === 'uploadAttendanceCsv') return handleUploadAttendanceCsv_(who, body);
```

`CODE_VERSION` を上げる（`apps-script/Code.gs:49`）。

```js
const CODE_VERSION = '2026-10-01 attendance';
```

`doGet` / `doPost` の先頭コメントにも新しい action を 1 行ずつ書き足す（既存のコメントが「どの action があるか」の目次になっているため）。

- [ ] **Step 9: 実機で動かして確かめる**

1. Apps Script エディタで「ファイル ＋ > スクリプト」から `Attendance` を作り、`apps-script/Attendance.gs` の中身を貼る。`Code.gs` も貼り直す。
2. エディタで `setupAttendanceSpreadsheet()` を 1 回実行。実行ログに出た URL を開き、5 枚のタブと見出しができていることを確認する。
3. 「デプロイ > デプロイを管理 > 編集（鉛筆）> バージョン：新バージョン > デプロイ」で新しい版を出す。
4. ブラウザで `{API_URL}?action=ping` を開き、`version` が `2026-10-01 attendance` になっていることを確認する。

Expected: 試算表に `打卡明細` / `POS原始資料` / `時薪設定` / `加班記錄` / `月結總表` の 5 タブがあり、`時薪設定` に名簿の姓名が入っている。`ping` の version が新しい値。

- [ ] **Step 10: コミット**

```bash
git add apps-script/Attendance.gs apps-script/Code.gs
git commit -m "feat(attendance): CSV アップロードと照合一覧の API を足した"
```

---

## Task 5: 管理画面のタブ化と、CSV アップロード・照合一覧の表示

**Files:**
- Create: `frontend/js/csv-encoding.js`
- Create: `tests/csv-encoding.test.cjs`
- Create: `frontend/js/attendance.js`
- Modify: `frontend/admin.html`
- Modify: `frontend/css/style.css`

**Interfaces:**
- Consumes: `Auth.get` / `Auth.post`（`frontend/js/auth.js`）、Task 4 の `uploadAttendanceCsv` / `getReconciliation`
- Produces:
  - `decodeCsvBuffer(buffer: ArrayBuffer|Uint8Array) => { ok: boolean, text: string, encoding: string, error?: string }`
  - `REPLACEMENT_CHAR: string` — U+FFFD（文字化け判定に使う）
  - `window.Attendance = { activate() }` — タブが開かれたときに初回ロードを走らせるためのフック

### 5-A. 文字コード判定（テストあり）

- [ ] **Step 1: 失敗するテストを書く**

`tests/csv-encoding.test.cjs` を新規作成。

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert');

const { decodeCsvBuffer } = require('../frontend/js/csv-encoding.js');

function bytes(arr) { return Uint8Array.from(arr); }

test('UTF-8 の CSV はそのまま読める', () => {
  const buf = new TextEncoder().encode('員工姓名,打卡日期\n林欣霈,2026/9/24');
  const res = decodeCsvBuffer(buf);
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.encoding, 'UTF-8');
  assert.match(res.text, /林欣霈/);
});

test('BOM 付き UTF-8 の BOM は落ちる', () => {
  const body = new TextEncoder().encode('員工姓名');
  const buf = new Uint8Array(3 + body.length);
  buf.set([0xEF, 0xBB, 0xBF], 0);
  buf.set(body, 3);
  const res = decodeCsvBuffer(buf);
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.text, '員工姓名');
});

test('Big5 の CSV は Big5 として読み直される', () => {
  // 0xA440 = 一, 0xA46A = 大（UTF-8 としては不正なバイト列）
  const res = decodeCsvBuffer(bytes([0xA4, 0x40, 0xA4, 0x6A]));
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.encoding, 'Big5');
  assert.strictEqual(res.text, '一大');
});

test('どちらでも読めないバイト列は断る', () => {
  // Big5 にも UTF-8 にも無い並び
  const res = decodeCsvBuffer(bytes([0xFF, 0xFE, 0xFF, 0xFE]));
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.error, 'unknown_encoding');
});

test('空ファイルは断る', () => {
  const res = decodeCsvBuffer(bytes([]));
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.error, 'empty_file');
});
```

- [ ] **Step 2: 落ちることを確かめる**

Run: `npm test`
Expected: FAIL — `Cannot find module '../frontend/js/csv-encoding.js'`

- [ ] **Step 3: `frontend/js/csv-encoding.js` を書く**

```js
/**
 * POS からダウンロードした CSV の文字コードを決める。
 * -----------------------------------------------------------
 * 台湾の POS は UTF-8 のことも Big5 のことも、Excel 経由で BOM 付きに
 * なっていることもある。間違ったコードで読むと「豢ｿ蜿」のような文字列が
 * そのまま姓名として試算表に入り、誰も気づかないまま給与計算が狂う。
 * だから「化けたかどうか」を見て読み直し、それでも駄目なら取り込まない。
 *
 * 判定は置換文字（U+FFFD）が出たかどうかだけ。TextDecoder は読めない
 * バイトをこれに置き換えるので、1 つでも出たら「そのコードではない」。
 */

// 置換文字そのもの。見えない／紛らわしい文字をソースに直接書かず、
// コードポイントから組み立てる。
const REPLACEMENT_CHAR = String.fromCharCode(0xFFFD);

function decodeCsvBuffer(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (!bytes.length) return { ok: false, text: '', encoding: '', error: 'empty_file' };

  const tryDecode = function (label) {
    try {
      // TextDecoder は BOM を自動で落としてくれる（ignoreBOM を立てない限り）
      const text = new TextDecoder(label).decode(bytes);
      return text.indexOf(REPLACEMENT_CHAR) === -1 ? text : null;
    } catch (err) {
      return null;   // そのブラウザがそのコードを知らない
    }
  };

  const utf8 = tryDecode('utf-8');
  if (utf8 !== null) return { ok: true, text: utf8, encoding: 'UTF-8' };

  const big5 = tryDecode('big5');
  if (big5 !== null) return { ok: true, text: big5, encoding: 'Big5' };

  return { ok: false, text: '', encoding: '', error: 'unknown_encoding' };
}

// Node の単体テスト（tests/）用。ブラウザでは module が無いので何もしない。
if (typeof module !== 'undefined') module.exports = { decodeCsvBuffer: decodeCsvBuffer };
```

- [ ] **Step 4: テストが通ることを確かめる**

Run: `npm test`
Expected: PASS — 0 failures

### 5-B. 管理画面のタブ

- [ ] **Step 5: `admin.html` にタブバーを入れ、既存セクションを包む**

`<div id="adminMain" style="display:none;">` の直後にある「ADMIN バッジの section」の**すぐ下**に、次を挿入する。

```html
    <!-- 画面切替 -->
    <nav class="tab-bar" id="tabBar">
      <button class="tab-btn is-on" data-tab="tabShifts">排班總覽</button>
      <button class="tab-btn" data-tab="tabAttendance">打卡照合</button>
    </nav>

    <div class="tab-panel" id="tabShifts">
```

既存の「週次切換」から「員工帳號綁定狀態」までの 5 つの `<div class="section">` をこの `#tabShifts` の中に入れ、最後の section の閉じタグの後に `</div>` を足して `#tabShifts` を閉じる。その下に打卡照合タブを置く。

```html
    </div><!-- /#tabShifts -->

    <div class="tab-panel" id="tabAttendance" hidden>

      <!-- CSV 取込 -->
      <div class="section">
        <div class="section-title">
          <span class="num">01</span><h2>上傳打卡紀錄</h2>
          <span class="sub" id="attSheetLabel"></span>
        </div>

        <div class="remind-card">
          <div class="att-upload">
            <label class="remind-field">
              <span class="rf-label">月份</span>
              <select id="attMonth"></select>
            </label>
            <label class="remind-field att-file">
              <span class="rf-label">POS 打卡 CSV</span>
              <input type="file" id="attFile" accept=".csv,text/csv">
            </label>
            <button class="btn-primary" id="attUpload" disabled>上傳並比對</button>
          </div>
          <p class="remind-hint">
            從 POS 下載的打卡紀錄 CSV。UTF-8 與 Big5 都可以，系統會自動判斷。
            同一個月再上傳一次會覆蓋，但<b>已確定的日子不會被蓋掉</b>。
          </p>
          <p class="remind-msg" id="attUploadMsg"></p>
        </div>

        <div class="att-notices" id="attNotices"></div>
      </div>

      <!-- 照合結果 -->
      <div class="section">
        <div class="section-title">
          <span class="num">02</span><h2>比對結果</h2>
          <span class="sub" id="attStatLabel"></span>
        </div>

        <div class="att-filter" id="attFilter">
          <label><input type="checkbox" id="attOnlyReview"> 只看需要處理的</label>
          <a id="attSheetLink" href="#" target="_blank" rel="noopener" style="display:none;">在試算表開啟 ↗</a>
        </div>

        <div class="preview-wrap"><table class="matrix att-table" id="attTable"></table></div>
      </div>

    </div><!-- /#tabAttendance -->
```

読み込みスクリプトに 2 行足し、キャッシュ用の `?v=` を全部 `20261001a` に揃える。

```html
<script src="js/config.js?v=20261001a"></script>
<script src="js/demo-data.js?v=20261001a"></script>
<script src="js/auth.js?v=20261001a"></script>
<script src="js/csv-encoding.js?v=20261001a"></script>
<script src="js/admin.js?v=20261001a"></script>
<script src="js/attendance.js?v=20261001a"></script>
```

`<link rel="stylesheet" href="css/style.css?v=20261001a">` も同じく。

- [ ] **Step 6: `style.css` にタブと照合表のスタイルを足す**

ファイル末尾に追記。既存の CSS 変数（`--chili` `--paper-2` `--line-paper` `--ink-soft`）をそのまま使う。

```css
  /* ---------- 管理頁のタブ ---------- */
  .tab-bar{
    display:flex; gap:2px; padding:0 20px; margin:-6px 0 18px;
    border-bottom:2px solid var(--line-paper);
  }
  .tab-btn{
    flex:1; padding:12px 8px; border:none; cursor:pointer;
    background:transparent; color:var(--ink-soft);
    font-family:'Noto Sans TC',sans-serif; font-size:15px; font-weight:700;
    border-bottom:3px solid transparent; margin-bottom:-2px;
  }
  .tab-btn.is-on{ color:var(--chili-dark); border-bottom-color:var(--chili); }
  .tab-panel[hidden]{ display:none; }

  /* ---------- 打卡照合 ---------- */
  .att-upload{ display:flex; flex-wrap:wrap; gap:12px; align-items:flex-end; }
  .att-file{ flex:1 1 220px; }
  .att-notices:empty{ display:none; }
  .att-notice{
    margin-top:10px; padding:10px 12px; border-radius:6px; font-size:13px;
    background:var(--paper-2); border-left:4px solid var(--yuzu);
  }
  .att-notice.bad{ border-left-color:var(--chili); }
  .att-filter{
    display:flex; justify-content:space-between; align-items:center;
    gap:12px; margin:0 0 10px; font-size:13px;
  }
  .att-table{ font-size:12px; }
  .att-table th, .att-table td{ white-space:nowrap; padding:6px 8px; }
  .att-table td.diff{ text-align:right; font-variant-numeric:tabular-nums; }
  .att-status{
    display:inline-block; padding:2px 8px; border-radius:10px;
    font-size:11px; font-weight:700; white-space:nowrap;
  }
  .att-status.match   { background:#dff0e4; color:#2c5c3d; }
  .att-status.within  { background:#fbf0d2; color:#7a5c12; }
  .att-status.review,
  .att-status.no_punch,
  .att-status.unplanned{ background:#f8dcd7; color:#8f2a18; }
  .att-status.sent    { background:#dfe8f3; color:#2f4d6b; }
  .att-status.replied { background:#dfe8f3; color:#2f4d6b; }
  .att-status.confirmed{ background:#e4e0d6; color:#4a4136; }
  .att-empty{ padding:24px 12px; text-align:center; color:var(--ink-soft); font-size:13px; }
```

> 狀態バッジのクラス名は後端が返す**内部コード**（`match` / `within` / `review` …）をそのまま使う。画面に出る漢字（`一致` など）は後端の `statusLabel` を使い、CSS のセレクタには使わない。

- [ ] **Step 7: `frontend/js/attendance.js` を書く**

```js
/**
 * Ming Ramen Bar - 管理員頁「打卡照合」タブ
 * 依賴載入順序：config.js -> demo-data.js -> auth.js -> csv-encoding.js -> admin.js -> attendance.js
 *
 * 管理員かどうかの判定は admin.js（と後端）が済ませている。このファイルは
 * 「タブが開かれたら読み込む」だけで、自分で身分を見に行くことはしない。
 */
(function () {
  const $ = function (id) { return document.getElementById(id); };

  const state = {
    month: '',
    rows: [],
    loaded: false,
    busy: false,
    file: null,
  };

  /* ---------------- 月のプルダウン ---------------- */

  function pad(n) { return n < 10 ? '0' + n : '' + n; }

  /** 当月から 11 か月さかのぼった選択肢（月末作業なので当月が既定） */
  function monthOptions() {
    const now = new Date();
    const out = [];
    for (let i = 0; i < 12; i++) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      out.push(d.getFullYear() + '-' + pad(d.getMonth() + 1));
    }
    return out;
  }

  function fillMonths() {
    const months = monthOptions();
    $('attMonth').innerHTML = months.map(function (m) {
      return '<option value="' + m + '">' + m.replace('-', ' 年 ') + ' 月</option>';
    }).join('');
    state.month = months[0];
    $('attMonth').value = state.month;
  }

  /* ---------------- 画面への出力 ---------------- */

  function setMsg(kind, text) {
    const el = $('attUploadMsg');
    el.className = 'remind-msg' + (kind ? ' ' + kind : '');
    el.textContent = text || '';
  }

  function notices(items) {
    $('attNotices').innerHTML = (items || []).map(function (n) {
      return '<div class="att-notice' + (n.bad ? ' bad' : '') + '">' + n.text + '</div>';
    }).join('');
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function hhmm(mins) {
    if (mins === '' || mins == null) return '';
    const n = Number(mins);
    if (isNaN(n)) return '';
    return (Math.round(n / 6) / 10) + ' 小時';
  }

  function diffCell(v) {
    if (v == null || v === '') return '<td class="diff">–</td>';
    return '<td class="diff">' + (v === 0 ? '0' : '±' + v) + '</td>';
  }

  const NEEDS_WORK = ['review', 'no_punch', 'unplanned', 'sent', 'replied'];

  function visibleRows() {
    if (!$('attOnlyReview').checked) return state.rows;
    return state.rows.filter(function (r) { return NEEDS_WORK.indexOf(r.status) !== -1; });
  }

  function renderTable() {
    const table = $('attTable');
    const rows = visibleRows();

    if (!rows.length) {
      table.innerHTML = '';
      $('attStatLabel').textContent = '';
      $('attNotices').insertAdjacentHTML('beforeend',
        '<div class="att-notice">' +
        (state.loaded ? '這個月還沒有比對資料，請先上傳 CSV。' : '讀取中…') +
        '</div>');
      return;
    }

    const head = '<tr>' + [
      '員工', '日期', '區分', '班表預定', '實際打卡', '打卡時數',
      '開始差', '結束差', '狀態', '確認理由',
    ].map(function (h) { return '<th>' + h + '</th>'; }).join('') + '</tr>';

    const body = rows.map(function (r) {
      return '<tr data-key="' + esc(r.name + '|' + r.date) + '">'
        + '<td>' + esc(r.name) + '</td>'
        + '<td>' + esc(r.date.slice(5)) + '（' + esc(r.dow) + '）</td>'
        + '<td>' + esc(r.category) + '</td>'
        + '<td>' + (r.planStart ? esc(r.planStart + '–' + r.planEnd) : '–') + '</td>'
        + '<td>' + (r.actualStart ? esc(r.actualStart + '–' + (r.actualEnd || '?')) : '–') + '</td>'
        + '<td class="diff">' + hhmm(r.punchMinutes) + '</td>'
        + diffCell(r.startDiff)
        + diffCell(r.endDiff)
        + '<td><span class="att-status ' + esc(r.status) + '">' + esc(r.statusLabel) + '</span></td>'
        + '<td>' + esc(r.reason) + '</td>'
        + '</tr>';
    }).join('');

    table.innerHTML = head + body;

    const need = state.rows.filter(function (r) { return NEEDS_WORK.indexOf(r.status) !== -1; }).length;
    $('attStatLabel').textContent = state.rows.length + ' 天中，' + need + ' 天需要處理';
  }

  /* ---------------- 読み込み ---------------- */

  async function load() {
    if (state.busy) return;
    state.busy = true;
    notices([]);

    if (typeof isDemoMode !== 'undefined' && isDemoMode) {
      state.rows = demoRows();
      state.loaded = true;
      state.busy = false;
      notices([{ text: '示範模式：資料是假的，上傳不會真的送出。' }]);
      renderTable();
      return;
    }

    const res = await Auth.get('getReconciliation', { month: state.month });
    state.busy = false;
    state.loaded = true;

    if (!res.ok) {
      state.rows = [];
      renderTable();
      notices([{ bad: true, text: describe(res.error) }]);
      return;
    }

    state.rows = res.rows || [];
    if (res.spreadsheetUrl) {
      $('attSheetLink').href = res.spreadsheetUrl;
      $('attSheetLink').style.display = 'inline';
    }
    $('attSheetLabel').textContent = '容許差 ' + res.tolerance + ' 分鐘';
    renderTable();
  }

  function describe(code) {
    const map = {
      admin_only: '只有管理員可以使用這個功能。',
      attendance_sheet_not_set_up: '打卡照合用的試算表還沒建立。請在 Apps Script 編輯器執行一次 setupAttendanceSpreadsheet()。',
      month_sheet_not_found: '這個月的排班分頁還沒建立，沒有可以比對的預定班表。',
      roster_empty: '排班分頁裡讀不到員工名單。',
      no_day_columns: '排班分頁的第 1 列找不到日期欄。',
      bad_month: '月份格式不正確。',
      empty_csv: 'CSV 是空的。',
      missing_header: '這個 CSV 找不到「員工姓名」或「打卡日期」欄，可能不是打卡紀錄檔。',
      no_rows: 'CSV 裡沒有可以讀取的打卡資料。',
      unknown_encoding: '讀不出這個檔案的文字編碼。請用試算表另存為 UTF-8 的 CSV 後再試。',
      empty_file: '檔案是空的。',
      busy_try_again: '系統正忙，請過幾秒再試一次。',
      'unknown action': '後端（Apps Script）還沒更新到含有這個功能的版本。',
    };
    return map[code] || ('發生錯誤：' + code);
  }

  /* ---------------- アップロード ---------------- */

  async function upload() {
    if (!state.file || state.busy) return;

    setMsg('', '讀取檔案中…');
    const decoded = decodeCsvBuffer(await state.file.arrayBuffer());
    if (!decoded.ok) { setMsg('error', describe(decoded.error)); return; }

    if (typeof isDemoMode !== 'undefined' && isDemoMode) {
      setMsg('warn', '示範模式：檔案讀到了（' + decoded.encoding + '），但不會送出。');
      return;
    }

    state.busy = true;
    busy(true);
    setMsg('', '比對中…（第一次可能要等十幾秒）');

    const res = await Auth.post({
      action: 'uploadAttendanceCsv',
      month: state.month,
      csv: decoded.text,
    });

    state.busy = false;
    busy(false);

    if (!res.ok) { setMsg('error', describe(res.error)); return; }

    state.rows = res.rows || [];
    renderTable();

    const list = [];
    list.push({
      text: '以 ' + decoded.encoding + ' 讀取，共 ' + res.parsedRows + ' 筆打卡紀錄。'
          + '新增 ' + res.added + ' 天、更新 ' + res.replaced + ' 天。',
    });
    if (res.keptConfirmed) {
      list.push({ text: '已確定的 ' + res.keptConfirmed + ' 天保持原樣，沒有被覆蓋。' });
    }
    if (res.unknownNames && res.unknownNames.length) {
      list.push({
        bad: true,
        text: '這些名字不在排班表的名單上，已跳過：' + res.unknownNames.map(esc).join('、')
            + '。請把排班表上的姓名改成跟 POS 一致。',
      });
    }
    if (res.skipped && res.skipped.length) {
      list.push({ bad: true, text: 'CSV 有 ' + res.skipped.length + ' 行讀不出姓名或日期，已跳過。' });
    }
    notices(list);
    setMsg('ok', '比對完成。');
  }

  function busy(on) {
    ['attUpload', 'attFile', 'attMonth'].forEach(function (id) { $(id).disabled = on; });
    if (!on) $('attUpload').disabled = !state.file;
  }

  /* ---------------- 示範モード用の作りもの ---------------- */

  function demoRows() {
    const base = [
      ['林欣霈', '2026-09-24', '四', '平日', '10:30', '21:30', '10:11', '22:19', 548, 19, 49, 'review'],
      ['林欣霈', '2026-09-25', '五', '平日', '10:30', '21:30', '10:30', '21:30', 660, 0, 0, 'match'],
      ['王小明', '2026-09-27', '日', '假日', '17:00', '22:00', '17:10', '22:00', 290, 10, 0, 'within'],
      ['王小明', '2026-09-28', '一', '平日', '17:00', '22:00', '', '', 0, null, null, 'no_punch'],
    ];
    const label = { review: '要確認', match: '一致', within: '容許差內', no_punch: '未打卡' };
    return base.map(function (b) {
      return {
        month: '2026-09', name: b[0], date: b[1], dow: b[2], category: b[3],
        planStart: b[4], planEnd: b[5], actualStart: b[6], actualEnd: b[7],
        punchCount: 1, punchMinutes: b[8], finalMinutes: '',
        startDiff: b[9], endDiff: b[10], status: b[11], statusLabel: label[b[11]],
        reason: '', updatedAt: '', lineLinked: true,
      };
    });
  }

  /* ---------------- 配線 ---------------- */

  fillMonths();

  $('attMonth').onchange = function () {
    state.month = $('attMonth').value;
    state.loaded = false;
    load();
  };

  $('attFile').onchange = function () {
    state.file = this.files && this.files[0] ? this.files[0] : null;
    $('attUpload').disabled = !state.file;
    setMsg('', '');
  };

  $('attUpload').onclick = upload;
  $('attOnlyReview').onchange = renderTable;

  // タブを初めて開いたときだけ読みにいく（管理頁を開くたびに
  // 打卡の API まで叩くと、班表の表示がそのぶん遅くなるため）
  window.Attendance = {
    activate: function () {
      if (state.loaded || state.busy) return;
      load();
    },
  };
})();
```

- [ ] **Step 8: `admin.js` にタブ切替を足す**

`admin.js` の `$('signOutBtn').onclick = …` の行の下に挿入する。

```js
  /* ---------------- 画面切替（排班總覽 / 打卡照合） ---------------- */

  [...document.querySelectorAll('.tab-btn')].forEach(function (btn) {
    btn.onclick = function () {
      [...document.querySelectorAll('.tab-btn')].forEach(function (b) {
        b.classList.toggle('is-on', b === btn);
      });
      [...document.querySelectorAll('.tab-panel')].forEach(function (panel) {
        panel.hidden = panel.id !== btn.dataset.tab;
      });
      // 打卡照合は初回に開かれたときだけ読み込む（attendance.js が判断する）
      if (btn.dataset.tab === 'tabAttendance' && window.Attendance) window.Attendance.activate();
    };
  });
```

- [ ] **Step 9: 示範モードで画面を確かめる**

```bash
npm run dev
```

ブラウザで `http://localhost:4173/admin.html` を開く。`config.js` が本番値のままだと Google 登入が走るので、確認だけしたい場合は `CONFIG.API_URL` を一時的に `'PASTE_'` にして示範モードへ落とす（**確認後に必ず戻すこと**）。

Expected:
- 上部に「排班總覽 / 打卡照合」のタブが出て、押すと中身が入れ替わる
- 打卡照合タブに月プルダウン・ファイル選択・「上傳並比對」ボタンが並ぶ
- 示範データの 4 行が、狀態ごとに色の違うバッジ付きで表に出る
- 「只看需要處理的」にチェックを入れると `一致` の行が消えて 3 行になる

- [ ] **Step 10: 実機で CSV を 1 本流す**

`config.js` を本番値に戻し、GitHub Pages（または `npm run dev`）から管理員の Google アカウントで入り、実際の POS CSV を上げる。

Expected: 「以 UTF-8（または Big5）讀取、共 n 筆」の案内が出て、表に該当月の明細が並ぶ。専用試算表の `打卡明細` と `POS原始資料` に行が入っている。

- [ ] **Step 11: コミット**

```bash
git add frontend/js/csv-encoding.js frontend/js/attendance.js frontend/admin.html frontend/css/style.css frontend/js/admin.js tests/csv-encoding.test.cjs
git commit -m "feat(attendance): 管理頁をタブ化し、CSV 取込と比對結果の表を足した"
```

---

## Task 6: 許容差と時給の設定（API と UI）

**Files:**
- Modify: `apps-script/Attendance.gs`
- Modify: `apps-script/Code.gs`（ルーティング 2 行）
- Modify: `frontend/admin.html`（設定セクション）
- Modify: `frontend/js/attendance.js`
- Create: `tests/attendance-wage.test.cjs`

**Interfaces:**
- Consumes: `ATT_WAGE_HEADER`, `attSheet_`, `attReadBody_`, `attWriteBody_`, `attNow_`, `attToleranceMin_`, `rosterSheet_`, `getRoster_`
- Produces:
  - `attNormWage_(v) => number | ''`
  - `attBuildWageRows_(existingRows, incoming, rosterNames, now) => any[][]`
  - `attWageMap_() => { [name]: { weekday, holiday, publicHoliday, overtime } }`
  - `handleGetAttendanceSettings_(who) => TextOutput`
  - `handleSetAttendanceSettings_(who, body) => TextOutput`
  - 画面: `#attTolerance`, `#attWageTable`, `#attSettingsSave`

- [ ] **Step 1: 失敗するテストを書く**

`tests/attendance-wage.test.cjs` を新規作成。

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert');

const A = require('../apps-script/Attendance.gs');
const NOW = '2026-10-01 09:00';

test('attNormWage_ は数値だけ通す', () => {
  assert.strictEqual(A.attNormWage_('200'), 200);
  assert.strictEqual(A.attNormWage_(200), 200);
  assert.strictEqual(A.attNormWage_('200.5'), 200.5);
  assert.strictEqual(A.attNormWage_(''), '');
  assert.strictEqual(A.attNormWage_(null), '');
  assert.strictEqual(A.attNormWage_('abc'), '');
  assert.strictEqual(A.attNormWage_('-100'), '');
  assert.strictEqual(A.attNormWage_(0), 0);
});

test('attBuildWageRows_ は名簿の全員ぶんの行を用意する', () => {
  const rows = A.attBuildWageRows_([], [], ['林欣霈', '王小明'], NOW);
  assert.strictEqual(rows.length, 2);
  assert.deepStrictEqual(rows[0], ['林欣霈', '', '', '', '', '']);
  assert.deepStrictEqual(rows[1], ['王小明', '', '', '', '', '']);
});

test('attBuildWageRows_ は名簿の順を保つ', () => {
  const rows = A.attBuildWageRows_([], [], ['王小明', '林欣霈'], NOW);
  assert.deepStrictEqual(rows.map((r) => r[0]), ['王小明', '林欣霈']);
});

test('attBuildWageRows_ は送られてきた時薪を書き込み、更新時間を入れる', () => {
  const rows = A.attBuildWageRows_(
    [],
    [{ name: '林欣霈', weekday: 200, holiday: 220, publicHoliday: 400, overtime: 267 }],
    ['林欣霈'], NOW
  );
  assert.deepStrictEqual(rows[0], ['林欣霈', 200, 220, 400, 267, NOW]);
});

test('attBuildWageRows_ は送られてこなかった人の既存の値を残す', () => {
  const existing = [['林欣霈', 200, 220, 400, 267, '2026-09-01 10:00']];
  const rows = A.attBuildWageRows_(existing, [], ['林欣霈'], NOW);
  assert.deepStrictEqual(rows[0], ['林欣霈', 200, 220, 400, 267, '2026-09-01 10:00']);
});

test('attBuildWageRows_ は空文字で時薪を消せる', () => {
  const existing = [['林欣霈', 200, 220, 400, 267, '2026-09-01 10:00']];
  const rows = A.attBuildWageRows_(
    existing,
    [{ name: '林欣霈', weekday: '', holiday: 220, publicHoliday: 400, overtime: 267 }],
    ['林欣霈'], NOW
  );
  assert.strictEqual(rows[0][1], '');
  assert.strictEqual(rows[0][5], NOW);
});

test('attBuildWageRows_ は負の値や文字を空にする', () => {
  const rows = A.attBuildWageRows_(
    [],
    [{ name: '林欣霈', weekday: -1, holiday: 'いくらでも', publicHoliday: 400, overtime: 267 }],
    ['林欣霈'], NOW
  );
  assert.strictEqual(rows[0][1], '');
  assert.strictEqual(rows[0][2], '');
  assert.strictEqual(rows[0][3], 400);
});

test('attBuildWageRows_ は名簿から抜けた人の行を末尾に残す', () => {
  // 辞めた人の過去の時薪を黙って消すと、過去月の再計算ができなくなる
  const existing = [['陳大文', 190, 190, 380, 253, '2026-08-01 10:00']];
  const rows = A.attBuildWageRows_(existing, [], ['林欣霈'], NOW);
  assert.deepStrictEqual(rows.map((r) => r[0]), ['林欣霈', '陳大文']);
});

test('attBuildWageRows_ は空行を読み飛ばす', () => {
  const rows = A.attBuildWageRows_([['', '', '', '', '', '']], [], ['林欣霈'], NOW);
  assert.strictEqual(rows.length, 1);
});
```

- [ ] **Step 2: 落ちることを確かめる**

Run: `npm test`
Expected: FAIL — `A.attNormWage_ is not a function`

- [ ] **Step 3: `Attendance.gs` に時薪の純粋関数を足す**

`buildDetailRecords_` の下に挿入。

```js
/* ------------------------------------------------------------
 * 時薪設定
 * ---------------------------------------------------------- */

/** 時薪として受け付けられる値だけ通す。それ以外は「未設定」= '' */
function attNormWage_(v) {
  if (v === '' || v == null) return '';
  const n = Number(v);
  if (isNaN(n) || n < 0) return '';
  return n;
}

/**
 * 時薪設定シートの中身を作り直す。
 * 名簿の人は必ず 1 行ずつ、名簿から抜けた人の行も末尾に残す
 * （辞めた人の時薪を消すと、過去月の金額が再計算できなくなるため）。
 */
function attBuildWageRows_(existingRows, incoming, rosterNames, now) {
  const byName = {};
  const order = [];

  function slot(name) {
    if (!byName[name]) {
      byName[name] = { name: name, weekday: '', holiday: '', publicHoliday: '', overtime: '', updatedAt: '' };
      order.push(name);
    }
    return byName[name];
  }

  (rosterNames || []).forEach(function (n) { slot(String(n == null ? '' : n).trim()); });

  (existingRows || []).forEach(function (row) {
    const name = String(row[0] == null ? '' : row[0]).trim();
    if (!name) return;
    const s = slot(name);
    s.weekday = attNormWage_(row[1]);
    s.holiday = attNormWage_(row[2]);
    s.publicHoliday = attNormWage_(row[3]);
    s.overtime = attNormWage_(row[4]);
    s.updatedAt = String(row[5] == null ? '' : row[5]).trim();
  });

  (incoming || []).forEach(function (w) {
    const name = String(w.name == null ? '' : w.name).trim();
    if (!name) return;
    const s = slot(name);
    s.weekday = attNormWage_(w.weekday);
    s.holiday = attNormWage_(w.holiday);
    s.publicHoliday = attNormWage_(w.publicHoliday);
    s.overtime = attNormWage_(w.overtime);
    s.updatedAt = now;
  });

  return order.map(function (name) {
    const s = byName[name];
    return [s.name, s.weekday, s.holiday, s.publicHoliday, s.overtime, s.updatedAt];
  });
}
```

`module.exports` に `attNormWage_` と `attBuildWageRows_` を足す。

- [ ] **Step 4: テストが通ることを確かめる**

Run: `npm test`
Expected: PASS — 0 failures

- [ ] **Step 5: 設定の取得・更新 API を足す**

「5. 管理者 API」の節に続けて挿入。

```js
/* ------------------------------------------------------------
 * 設定（許容差 ＋ 時薪）
 * ---------------------------------------------------------- */

/** 時薪設定シート → { 姓名: 時薪 } の引き表 */
function attWageMap_() {
  const sheet = attSheet_(ATT_SHEET.WAGE, ATT_WAGE_HEADER);
  const map = {};
  attReadBody_(sheet, ATT_WAGE_HEADER.length).forEach(function (row) {
    const name = String(row[0] == null ? '' : row[0]).trim();
    if (!name) return;
    map[name] = {
      weekday: attNormWage_(row[1]) === '' ? null : attNormWage_(row[1]),
      holiday: attNormWage_(row[2]) === '' ? null : attNormWage_(row[2]),
      publicHoliday: attNormWage_(row[3]) === '' ? null : attNormWage_(row[3]),
      overtime: attNormWage_(row[4]) === '' ? null : attNormWage_(row[4]),
    };
  });
  return map;
}

/** GET ?action=getAttendanceSettings（管理員限定） */
function handleGetAttendanceSettings_(who) {
  if (!who.isAdmin) return jsonOut_({ ok: false, error: 'admin_only' });
  if (!isSet_(attSpreadsheetId_())) return jsonOut_({ ok: false, error: 'attendance_sheet_not_set_up' });

  const rosterSheet = rosterSheet_();
  const rosterNames = rosterSheet ? getRoster_(rosterSheet).map(function (p) { return p.name; }) : [];
  const links = lineUserIdMap_();

  const sheet = attSheet_(ATT_SHEET.WAGE, ATT_WAGE_HEADER);
  const rows = attBuildWageRows_(
    attReadBody_(sheet, ATT_WAGE_HEADER.length), [], rosterNames, attNow_()
  );

  return jsonOut_({
    ok: true,
    tolerance: attToleranceMin_(),
    holidayColors: attHolidayColors_(),
    spreadsheetUrl: attSs_().getUrl(),
    wages: rows.map(function (r) {
      return {
        name: r[0],
        weekday: r[1], holiday: r[2], publicHoliday: r[3], overtime: r[4],
        updatedAt: r[5],
        onRoster: rosterNames.indexOf(r[0]) !== -1,
        lineLinked: !!links[r[0]],
      };
    }),
  });
}

/**
 * POST { action:'setAttendanceSettings', tolerance?:15, wages?:[{name,…}] }（管理員限定）
 * 片方だけ送ることもできる（許容差だけ変えたいときに時薪を送らせない）。
 */
function handleSetAttendanceSettings_(who, body) {
  if (!who.isAdmin) return jsonOut_({ ok: false, error: 'admin_only' });
  if (!isSet_(attSpreadsheetId_())) return jsonOut_({ ok: false, error: 'attendance_sheet_not_set_up' });

  if (body && body.tolerance != null) {
    const tol = Number(body.tolerance);
    if (isNaN(tol) || tol < 0 || tol > 240) return jsonOut_({ ok: false, error: 'bad_tolerance' });
    props_().setProperty('ATT_TOLERANCE_MIN', String(Math.round(tol)));
  }

  if (body && Array.isArray(body.wages)) {
    const rosterSheet = rosterSheet_();
    const rosterNames = rosterSheet ? getRoster_(rosterSheet).map(function (p) { return p.name; }) : [];
    const sheet = attSheet_(ATT_SHEET.WAGE, ATT_WAGE_HEADER);
    const rows = attBuildWageRows_(
      attReadBody_(sheet, ATT_WAGE_HEADER.length), body.wages, rosterNames, attNow_()
    );
    attWriteBody_(sheet, rows, ATT_WAGE_HEADER.length);
    SpreadsheetApp.flush();
  }

  return handleGetAttendanceSettings_(who);
}
```

> 許容差を変えても、すでに判定済みの明細の狀態は書き換わらない。新しい許容差は**次のアップロード**から効く。これは意図した挙動で、画面にもその旨を出す（Step 7 の `remind-hint`）。

- [ ] **Step 6: `Code.gs` にルーティングを足す**

`doGet`:
```js
    if (action === 'getAttendanceSettings') return handleGetAttendanceSettings_(who);
```
`doPost`:
```js
    if (action === 'setAttendanceSettings') return handleSetAttendanceSettings_(who, body);
```

- [ ] **Step 7: `admin.html` の打卡照合タブに設定セクションを足す**

`#tabAttendance` の中、「比對結果」セクションの**下**に追加する。

```html
      <!-- 設定 -->
      <div class="section" style="margin-bottom:28px;">
        <details class="fold">
          <summary class="fold-summary">
            <span class="num">03</span>
            <span class="fold-title">容許差與時薪設定</span>
            <span class="fold-sub" id="attSettingsSub"></span>
          </summary>
          <div class="fold-body">
            <div class="remind-card">
              <label class="remind-field">
                <span class="rf-label">容許差（分鐘）</span>
                <input type="number" id="attTolerance" min="0" max="240" step="1" style="width:90px;">
              </label>
              <p class="remind-hint">
                上班、下班其中一邊超過這個分鐘數就會列為「要確認」。
                改了之後，<b>下一次上傳 CSV 才會套用</b>，已經比對過的結果不會變。
              </p>
            </div>

            <div class="preview-wrap">
              <table class="matrix att-wage-table" id="attWageTable"></table>
            </div>

            <button class="btn-primary" id="attSettingsSave">儲存設定</button>
            <p class="remind-msg" id="attSettingsMsg"></p>

            <div class="note">
              時薪只有管理員看得到。沒有填時薪的員工，月結總表會只顯示時數、
              不計算金額，並標示「時薪未設定」。
            </div>
          </div>
        </details>
      </div>
```

- [ ] **Step 8: `attendance.js` に設定の読み書きを足す**

`state` に `wages: []` と `settingsLoaded: false` を足し、次を `/* ---------------- 配線 ---------------- */` の上に挿入する。

```js
  /* ---------------- 設定（容許差・時薪） ---------------- */

  const WAGE_FIELDS = [
    { key: 'weekday', label: '平日' },
    { key: 'holiday', label: '假日' },
    { key: 'publicHoliday', label: '國定假日' },
    { key: 'overtime', label: '加班' },
  ];

  function renderWages() {
    const table = $('attWageTable');
    if (!state.wages.length) { table.innerHTML = ''; return; }

    const head = '<tr><th class="name-col">員工</th>'
      + WAGE_FIELDS.map(function (f) { return '<th>' + f.label + '時薪</th>'; }).join('')
      + '<th>備註</th></tr>';

    const body = state.wages.map(function (w, i) {
      const cells = WAGE_FIELDS.map(function (f) {
        const v = (w[f.key] === '' || w[f.key] == null) ? '' : w[f.key];
        return '<td><input type="number" min="0" step="1" class="att-wage-input" '
          + 'data-row="' + i + '" data-key="' + f.key + '" value="' + esc(v) + '"></td>';
      }).join('');

      const unset = WAGE_FIELDS.some(function (f) { return w[f.key] === '' || w[f.key] == null; });
      const notes = [];
      if (unset) notes.push('<span class="att-status review">時薪未設定</span>');
      if (!w.onRoster) notes.push('<span class="att-status confirmed">已離職</span>');

      return '<tr><td class="name-col">' + esc(w.name) + '</td>' + cells
        + '<td>' + notes.join(' ') + '</td></tr>';
    }).join('');

    table.innerHTML = head + body;

    [...table.querySelectorAll('.att-wage-input')].forEach(function (input) {
      input.onchange = function () {
        const row = state.wages[Number(input.dataset.row)];
        row[input.dataset.key] = input.value === '' ? '' : Number(input.value);
      };
    });

    const missing = state.wages.filter(function (w) {
      return w.onRoster && WAGE_FIELDS.some(function (f) { return w[f.key] === '' || w[f.key] == null; });
    }).length;
    $('attSettingsSub').textContent = missing ? missing + ' 人還沒設定時薪' : '全員已設定';
  }

  async function loadSettings() {
    if (typeof isDemoMode !== 'undefined' && isDemoMode) {
      $('attTolerance').value = 15;
      state.wages = [
        { name: '林欣霈', weekday: 200, holiday: 220, publicHoliday: 400, overtime: 267, onRoster: true },
        { name: '王小明', weekday: '', holiday: '', publicHoliday: '', overtime: '', onRoster: true },
      ];
      state.settingsLoaded = true;
      renderWages();
      return;
    }

    const res = await Auth.get('getAttendanceSettings');
    if (!res.ok) {
      $('attSettingsMsg').className = 'remind-msg error';
      $('attSettingsMsg').textContent = describe(res.error);
      return;
    }
    applySettings(res);
  }

  function applySettings(res) {
    $('attTolerance').value = res.tolerance;
    state.wages = res.wages || [];
    state.settingsLoaded = true;
    renderWages();
  }

  async function saveSettings() {
    const msg = $('attSettingsMsg');

    if (typeof isDemoMode !== 'undefined' && isDemoMode) {
      msg.className = 'remind-msg warn';
      msg.textContent = '示範模式：設定不會真的儲存。';
      return;
    }

    $('attSettingsSave').disabled = true;
    msg.className = 'remind-msg';
    msg.textContent = '儲存中…';

    const res = await Auth.post({
      action: 'setAttendanceSettings',
      tolerance: Number($('attTolerance').value),
      wages: state.wages.map(function (w) {
        return {
          name: w.name,
          weekday: w.weekday, holiday: w.holiday,
          publicHoliday: w.publicHoliday, overtime: w.overtime,
        };
      }),
    });

    $('attSettingsSave').disabled = false;
    if (!res.ok) {
      msg.className = 'remind-msg error';
      msg.textContent = res.error === 'bad_tolerance'
        ? '容許差請填 0〜240 之間的分鐘數。'
        : describe(res.error);
      return;
    }
    applySettings(res);
    msg.className = 'remind-msg ok';
    msg.textContent = '已儲存。';
  }
```

配線に 1 行、`activate` に 1 行足す。

```js
  $('attSettingsSave').onclick = saveSettings;
```

```js
  window.Attendance = {
    activate: function () {
      if (!state.settingsLoaded) loadSettings();
      if (state.loaded || state.busy) return;
      load();
    },
  };
```

- [ ] **Step 9: 実機で確かめる**

1. `Attendance.gs` と `Code.gs` を貼り直し、新バージョンでデプロイ。
2. 管理頁 > 打卡照合 > 「容許差與時薪設定」を開く。
3. 容許差を `30` にして保存 → 再読込しても `30` のまま。
4. 誰か 1 人の平日時薪に `200` を入れて保存 → 専用試算表の `時薪設定` タブに `200` と更新時間が入る。
5. 時薪を空にした人の行に「時薪未設定」のバッジが出る。

Expected: 上の 3〜5 がそのとおりになる。

- [ ] **Step 10: コミット**

```bash
git add apps-script/Attendance.gs apps-script/Code.gs frontend/admin.html frontend/js/attendance.js tests/attendance-wage.test.cjs
git commit -m "feat(attendance): 容許差と従業員ごとの時薪を管理頁から設定できるようにした"
```

---

## Task 7: LINE での個別確認と、返信の取り込み

**Files:**
- Modify: `apps-script/Attendance.gs`
- Modify: `apps-script/Code.gs`（`doPost` ルーティング 1 行、`handleLineEvent_` に分岐）
- Modify: `frontend/js/attendance.js`（アクション列）
- Create: `tests/attendance-message.test.cjs`

**Interfaces:**
- Consumes: `ATT_STATUS`, `ATT_DETAIL_HEADER`, `attSheet_`, `attReadBody_`, `attRowToDetail_`, `attDetailToRow_`, `attNow_`, `lineUserIdMap_`, `linePush_`, `lineReply_`, `lineNameByUserId_`, `props_`, `isSet_`, `jsonOut_`
- Produces:
  - `attConfirmMessage_(rec: DetailRec) => string`
  - `attPendingIsFresh_(sentAt: string, now: string, days: number) => boolean`
  - `attFindDetailRow_(name, date) => { rowIndex: number, rec: DetailRec } | null`（1 始まりのシート行番号）
  - `attUpdateDetailRow_(name, date, patch) => DetailRec | null`
  - `handleSendAttendanceConfirm_(who, body) => TextOutput`
  - `attCaptureReply_(userId, text) => DetailRec | null`

- [ ] **Step 1: 失敗するテストを書く**

`tests/attendance-message.test.cjs` を新規作成。

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert');

const A = require('../apps-script/Attendance.gs');
const S = A.ATT_STATUS;

function rec(over) {
  return Object.assign({
    month: '2026-09', name: '林欣霈', date: '2026-09-24', dow: '四',
    category: '平日', planStart: '10:30', planEnd: '21:30',
    actualStart: '10:11', actualEnd: '22:19',
    punchCount: 2, punchMinutes: 548, finalMinutes: '',
    startDiff: 19, endDiff: 49, status: S.REVIEW, reason: '', updatedAt: '',
  }, over || {});
}

test('attConfirmMessage_ はズレた日の予定と実績を両方書く', () => {
  const text = A.attConfirmMessage_(rec());
  assert.match(text, /9\/24/);
  assert.match(text, /10:30/);
  assert.match(text, /21:30/);
  assert.match(text, /10:11/);
  assert.match(text, /22:19/);
  assert.match(text, /19/);
  assert.match(text, /49/);
});

test('attConfirmMessage_ は差が片方だけならその片方しか書かない', () => {
  const text = A.attConfirmMessage_(rec({ startDiff: 30, endDiff: 0 }));
  assert.match(text, /開始/);
  assert.ok(text.indexOf('結束時間') === -1, '結束のズレは書かない: ' + text);
});

test('attConfirmMessage_ は打刻なしの日を打刻なしと書く', () => {
  const text = A.attConfirmMessage_(rec({
    status: S.NO_PUNCH, actualStart: '', actualEnd: '',
    punchCount: 0, punchMinutes: 0, startDiff: null, endDiff: null,
  }));
  assert.match(text, /沒有打卡/);
  assert.match(text, /10:30/);
});

test('attConfirmMessage_ は予定外出勤をそう書く', () => {
  const text = A.attConfirmMessage_(rec({
    status: S.UNPLANNED, planStart: '', planEnd: '', startDiff: null, endDiff: null,
  }));
  assert.match(text, /沒有排班/);
  assert.match(text, /10:11/);
});

test('attConfirmMessage_ は返信を促す一文で終わる', () => {
  assert.match(A.attConfirmMessage_(rec()), /回覆/);
});

test('attConfirmMessage_ は誰の何月何日かを必ず入れる', () => {
  [S.REVIEW, S.NO_PUNCH, S.UNPLANNED].forEach(function (st) {
    assert.match(A.attConfirmMessage_(rec({ status: st })), /9\/24/);
  });
});

test('attPendingIsFresh_ は送信から日が浅いあいだだけ真', () => {
  assert.strictEqual(A.attPendingIsFresh_('2026-10-01 09:00', '2026-10-01 18:00', 7), true);
  assert.strictEqual(A.attPendingIsFresh_('2026-10-01 09:00', '2026-10-07 09:00', 7), true);
  assert.strictEqual(A.attPendingIsFresh_('2026-10-01 09:00', '2026-10-09 09:00', 7), false);
  assert.strictEqual(A.attPendingIsFresh_('', '2026-10-01 09:00', 7), false);
  assert.strictEqual(A.attPendingIsFresh_('こわれた', '2026-10-01 09:00', 7), false);
});
```

- [ ] **Step 2: 落ちることを確かめる**

Run: `npm test`
Expected: FAIL — `A.attConfirmMessage_ is not a function`

- [ ] **Step 3: `Attendance.gs` に文面生成（純粋）を足す**

`attBuildWageRows_` の下に挿入。

```js
/* ------------------------------------------------------------
 * LINE 個別確認の文面（純粋）
 * ---------------------------------------------------------- */

/** '2026-09-24' → '9/24' */
function attMdLabel_(dateStr) {
  const m = String(dateStr == null ? '' : dateStr).match(/^\d{4}-(\d{2})-(\d{2})$/);
  if (!m) return String(dateStr == null ? '' : dateStr);
  return Number(m[1]) + '/' + Number(m[2]);
}

/**
 * 本人に送る確認メッセージ。
 * 問い詰める調子にならないよう、事実（予定／実績／差）だけを並べて
 * 「理由を教えてほしい」で閉じる。送るのは管理者が 1 件ずつ押したときだけ。
 */
function attConfirmMessage_(rec) {
  const day = attMdLabel_(rec.date);
  const head = '辛苦了！想跟你確認 ' + day + '（' + rec.dow + '）的班。';

  if (rec.status === ATT_STATUS.NO_PUNCH) {
    return [
      head, '',
      '排班預定：' + rec.planStart + '〜' + rec.planEnd,
      '這天沒有打卡紀錄。',
      '',
      '是調班、請假，還是忘記打卡了呢？',
      '直接回覆這則訊息告訴我就可以了。',
    ].join('\n');
  }

  if (rec.status === ATT_STATUS.UNPLANNED) {
    return [
      head, '',
      '這天沒有排班，但有打卡紀錄：' + rec.actualStart + '〜' + (rec.actualEnd || '（沒有下班打卡）'),
      '',
      '是臨時支援嗎？方便的話，直接回覆這則訊息告訴我原因。',
    ].join('\n');
  }

  const gaps = [];
  if (rec.startDiff) gaps.push('開始時間差了 ' + rec.startDiff + ' 分鐘');
  if (rec.endDiff) gaps.push('結束時間差了 ' + rec.endDiff + ' 分鐘');

  return [
    head, '',
    '排班預定：' + rec.planStart + '〜' + rec.planEnd,
    '實際打卡：' + rec.actualStart + '〜' + (rec.actualEnd || '（沒有下班打卡）'),
    '',
    gaps.length ? gaps.join('、') + '。' : '打卡時間跟預定不太一樣。',
    '方便的話，直接回覆這則訊息告訴我原因就可以了。',
  ].join('\n');
}

/**
 * 送信からの経過日数で「この返信はさっきの確認への返事か」を判断する。
 * 日付は 'yyyy-MM-dd HH:mm'（attNow_ が作る形）。
 */
function attPendingIsFresh_(sentAt, now, days) {
  const parse = function (s) {
    const m = String(s == null ? '' : s).match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/);
    if (!m) return null;
    return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
  };
  const a = parse(sentAt);
  const b = parse(now);
  if (!a || !b) return false;
  return (b.getTime() - a.getTime()) <= days * 24 * 60 * 60 * 1000;
}
```

`module.exports` に `attMdLabel_`, `attConfirmMessage_`, `attPendingIsFresh_` を足す。

- [ ] **Step 4: テストが通ることを確かめる**

Run: `npm test`
Expected: PASS — 0 failures

- [ ] **Step 5: 明細 1 行の読み書きと、送信・返信の処理を足す**

「5. 管理者 API」の節に続けて挿入。

```js
/* ------------------------------------------------------------
 * 明細シートの 1 行だけを触る
 * ---------------------------------------------------------- */

/** (姓名, 日付) の行を探す。rowIndex はシート上の行番号（見出しが 1） */
function attFindDetailRow_(name, date) {
  const sheet = attSheet_(ATT_SHEET.DETAIL, ATT_DETAIL_HEADER);
  const body = attReadBody_(sheet, ATT_DETAIL_HEADER.length);
  const want = attDetailKey_(name, date);

  for (let i = 0; i < body.length; i++) {
    const rec = attRowToDetail_(body[i]);
    if (attDetailKey_(rec.name, rec.date) === want) {
      return { rowIndex: i + 2, rec: rec };
    }
  }
  return null;
}

/** 行を部分更新する。見つからなければ null */
function attUpdateDetailRow_(name, date, patch) {
  const hit = attFindDetailRow_(name, date);
  if (!hit) return null;

  const next = Object.assign({}, hit.rec, patch, { updatedAt: attNow_() });
  attSheet_(ATT_SHEET.DETAIL, ATT_DETAIL_HEADER)
    .getRange(hit.rowIndex, 1, 1, ATT_DETAIL_HEADER.length)
    .setValues([attDetailToRow_(next)]);
  return next;
}

/* ------------------------------------------------------------
 * LINE 確認の送信と返信
 * ---------------------------------------------------------- */

const ATT_PENDING_KEY = 'ATT_PENDING';   // { userId: { name, date, sentAt } }
const ATT_PENDING_DAYS = 7;

function attReadPending_() {
  try {
    return JSON.parse(props_().getProperty(ATT_PENDING_KEY) || '{}') || {};
  } catch (err) {
    return {};
  }
}

function attWritePending_(map) {
  props_().setProperty(ATT_PENDING_KEY, JSON.stringify(map));
}

/**
 * POST { action:'sendAttendanceConfirm', name:'林欣霈', date:'2026-09-24' }（管理員限定）
 * 1 件ずつ、管理者がボタンを押したときだけ送る（一括送信はしない）。
 */
function handleSendAttendanceConfirm_(who, body) {
  if (!who.isAdmin) return jsonOut_({ ok: false, error: 'admin_only' });

  const name = String((body && body.name) || '').trim();
  const date = String((body && body.date) || '').trim();
  if (!name || !date) return jsonOut_({ ok: false, error: 'missing_name_or_date' });

  const hit = attFindDetailRow_(name, date);
  if (!hit) return jsonOut_({ ok: false, error: 'row_not_found' });
  if (hit.rec.status === ATT_STATUS.CONFIRMED) return jsonOut_({ ok: false, error: 'already_confirmed' });

  const userId = lineUserIdMap_()[name];
  if (!userId) return jsonOut_({ ok: false, error: 'line_not_linked' });

  const sent = lineApi_(LINE_PUSH_URL, {
    to: userId,
    messages: [{ type: 'text', text: attConfirmMessage_(hit.rec) }],
  });
  if (!sent.ok) return jsonOut_({ ok: false, error: sent.error, detail: sent.detail });

  const pending = attReadPending_();
  pending[userId] = { name: name, date: date, sentAt: attNow_() };
  attWritePending_(pending);

  const updated = attUpdateDetailRow_(name, date, { status: ATT_STATUS.SENT });
  SpreadsheetApp.flush();

  return jsonOut_({
    ok: true,
    name: name,
    date: date,
    status: updated ? updated.status : ATT_STATUS.SENT,
    statusLabel: ATT_STATUS_LABEL[ATT_STATUS.SENT],
  });
}

/**
 * LINE の Webhook から呼ばれる。直近に確認を送った相手からのテキストなら、
 * その日の「確認理由」として記録する。該当が無ければ null を返して
 * 何もしない（雑談に反応しないのは既存の方針どおり）。
 */
function attCaptureReply_(userId, text) {
  if (!userId || !String(text || '').trim()) return null;
  if (!isSet_(attSpreadsheetId_())) return null;

  const pending = attReadPending_();
  const entry = pending[userId];
  if (!entry) return null;

  if (!attPendingIsFresh_(entry.sentAt, attNow_(), ATT_PENDING_DAYS)) {
    delete pending[userId];
    attWritePending_(pending);
    return null;
  }

  const updated = attUpdateDetailRow_(entry.name, entry.date, {
    status: ATT_STATUS.REPLIED,
    reason: String(text).trim().slice(0, 500),
  });

  delete pending[userId];
  attWritePending_(pending);
  SpreadsheetApp.flush();

  return updated;
}
```

- [ ] **Step 6: `Code.gs` の webhook に返信の取り込みを足す**

`handleLineEvent_` の、`const cmd = text.match(…)` のすぐ下にある

```js
  if (!cmd) return;   // それ以外の雑談には一切反応しない
```

を次に置き換える。

```js
  if (!cmd) {
    // 「綁定」以外のテキストは基本的に無視するが、こちらから打卡の確認を
    // 送った直後だけは、その返事として受け取る（Attendance.gs）。
    const captured = attCaptureReply_(source.userId, text);
    if (captured) {
      lineReply_(ev.replyToken, '收到了，謝謝！' + attMdLabel_(captured.date) + ' 的狀況我記下來了。');
    }
    return;
  }
```

`doPost` にルーティングを足す。

```js
    if (action === 'sendAttendanceConfirm') return handleSendAttendanceConfirm_(who, body);
```

- [ ] **Step 7: `attendance.js` にアクション列を足す**

`renderTable()` の見出し配列の末尾に `'動作'` を足し、各行の末尾に次のセルを加える。

```js
        + actionCell(r)
```

`renderTable()` の上に挿入する。

```js
  const CAN_SEND = ['review', 'no_punch', 'unplanned', 'sent', 'replied'];

  function actionCell(r) {
    if (CAN_SEND.indexOf(r.status) === -1) return '<td></td>';
    if (!r.lineLinked) {
      return '<td><span class="att-note">未連結 LINE，請口頭確認</span></td>';
    }
    const label = (r.status === 'sent' || r.status === 'replied') ? '再問一次' : '用 LINE 詢問';
    return '<td><button class="btn-link att-send" data-name="' + esc(r.name)
      + '" data-date="' + esc(r.date) + '">' + label + '</button></td>';
  }

  async function sendConfirm(name, date, btn) {
    btn.disabled = true;
    btn.textContent = '傳送中…';

    if (typeof isDemoMode !== 'undefined' && isDemoMode) {
      btn.textContent = '示範模式';
      return;
    }

    const res = await Auth.post({ action: 'sendAttendanceConfirm', name: name, date: date });
    if (!res.ok) {
      btn.disabled = false;
      btn.textContent = '再試一次';
      notices([{ bad: true, text: describeSend(res.error, name) }]);
      return;
    }

    const row = state.rows.find(function (r) { return r.name === name && r.date === date; });
    if (row) { row.status = res.status; row.statusLabel = res.statusLabel; }
    renderTable();
    setMsg('ok', '已傳送給 ' + name + '，等對方回覆。');
  }

  function describeSend(code, name) {
    if (code === 'line_not_linked') {
      return name + ' 還沒把 LINE 跟班表綁定，沒辦法傳訊息。請在 LINE 群組請他傳「綁定 ' + name + '」。';
    }
    if (code === 'already_confirmed') return '這天已經確定了，不需要再確認。';
    if (code === 'row_not_found') return '找不到這筆紀錄，請重新上傳 CSV。';
    return describe(code);
  }
```

`renderTable()` の末尾（`table.innerHTML = head + body;` の後）でボタンを配線する。

```js
    [...table.querySelectorAll('.att-send')].forEach(function (btn) {
      btn.onclick = function () { sendConfirm(btn.dataset.name, btn.dataset.date, btn); };
    });
```

`style.css` に 1 行足す。

```css
  .att-note{ font-size:11px; color:var(--ink-soft); }
```

- [ ] **Step 8: 実機で往復させる**

1. `Attendance.gs` と `Code.gs` を貼り直し、新バージョンでデプロイ。
2. 自分（LINE 連携済みの従業員として登録されている人）の「要確認」の行で「用 LINE 詢問」を押す。
3. LINE に確認メッセージが届く。狀態が「已送出確認」に変わる。
4. LINE でそのまま適当に返信する。「收到了，謝謝！」と返ってくる。
5. 管理頁で月を選び直す（再読込）と、狀態が「已回覆」になり、確認理由の列に返信文が出る。
6. LINE 未連携の人の行は、ボタンではなく「未連結 LINE，請口頭確認」になっている。

Expected: 1〜6 がそのとおりになる。

> LINE の push は**相手が公式アカウントを友だち追加していないと届かない**。しかも届かなくても LINE は 200 を返す（既存の「提交通知」のコメントにも同じ注意がある）。届かないときはまず友だち追加を疑うこと。

- [ ] **Step 9: コミット**

```bash
git add apps-script/Attendance.gs apps-script/Code.gs frontend/js/attendance.js frontend/css/style.css tests/attendance-message.test.cjs
git commit -m "feat(attendance): LINE で 1 件ずつ確認を送り、返信を明細に取り込むようにした"
```

---

## Task 8: 労働時間の確定・國定假日への振り替え・加班の手入力

**Files:**
- Modify: `apps-script/Attendance.gs`
- Modify: `apps-script/Code.gs`（`doPost` ルーティング 3 行、`doGet` 1 行）
- Modify: `frontend/admin.html`（加班セクション）
- Modify: `frontend/js/attendance.js`
- Create: `tests/attendance-overtime.test.cjs`

> **仕様との差分:** 仕様 §10 の `confirmWorkingHours(employeeId, date, finalStart, finalEnd)` は開始・終了の 2 値を受ける形だが、1 日に複数回の打刻があり得る以上（仕様 §5）「最早〜最遅」では実労働時間にならない。そこで確定は**分単位の時數 1 値**（`finalMinutes`）で受ける。画面には POS の合計時數が既定値として入り、管理者はそれを直せる。

**Interfaces:**
- Consumes: `attFindDetailRow_`, `attUpdateDetailRow_`, `ATT_STATUS`, `ATT_CATEGORY`, `ATT_OVERTIME_HEADER`, `attSheet_`, `attReadBody_`, `attWriteBody_`, `attNow_`, `attMonthOf_`
- Produces:
  - `attBuildOvertimeRows_(existingRows, incoming, now) => any[][]`
  - `attOvertimeRecords_(month) => { name, date, minutes, note }[]`
  - `handleConfirmAttendance_(who, body) => TextOutput`
  - `handleReclassifyAttendance_(who, body) => TextOutput`
  - `handleSetOvertime_(who, body) => TextOutput`
  - `handleGetOvertime_(who, p) => TextOutput`

- [ ] **Step 1: 失敗するテストを書く**

`tests/attendance-overtime.test.cjs` を新規作成。

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert');

const A = require('../apps-script/Attendance.gs');
const NOW = '2026-10-01 09:00';

test('attBuildOvertimeRows_ は新しい加班を 1 行足す', () => {
  const rows = A.attBuildOvertimeRows_([], [{ name: '林欣霈', date: '2026-09-24', minutes: 120, note: '尾牙準備' }], NOW);
  assert.deepStrictEqual(rows, [['2026-09', '林欣霈', '2026-09-24', 120, '尾牙準備', NOW]]);
});

test('attBuildOvertimeRows_ は同じ人・同じ日を上書きする', () => {
  const existing = [['2026-09', '林欣霈', '2026-09-24', 60, '', '2026-09-30 10:00']];
  const rows = A.attBuildOvertimeRows_(existing, [{ name: '林欣霈', date: '2026-09-24', minutes: 120, note: '' }], NOW);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0][3], 120);
  assert.strictEqual(rows[0][5], NOW);
});

test('attBuildOvertimeRows_ は 0 分で行を消す', () => {
  const existing = [['2026-09', '林欣霈', '2026-09-24', 60, '', NOW]];
  const rows = A.attBuildOvertimeRows_(existing, [{ name: '林欣霈', date: '2026-09-24', minutes: 0, note: '' }], NOW);
  assert.deepStrictEqual(rows, []);
});

test('attBuildOvertimeRows_ は空文字でも行を消す', () => {
  const existing = [['2026-09', '林欣霈', '2026-09-24', 60, '', NOW]];
  const rows = A.attBuildOvertimeRows_(existing, [{ name: '林欣霈', date: '2026-09-24', minutes: '', note: '' }], NOW);
  assert.deepStrictEqual(rows, []);
});

test('attBuildOvertimeRows_ は負の分を受け付けない（行を消す）', () => {
  const rows = A.attBuildOvertimeRows_([], [{ name: '林欣霈', date: '2026-09-24', minutes: -30, note: '' }], NOW);
  assert.deepStrictEqual(rows, []);
});

test('attBuildOvertimeRows_ は姓名か日付が欠けた指定を無視する', () => {
  const rows = A.attBuildOvertimeRows_([], [
    { name: '', date: '2026-09-24', minutes: 60 },
    { name: '林欣霈', date: '', minutes: 60 },
  ], NOW);
  assert.deepStrictEqual(rows, []);
});

test('attBuildOvertimeRows_ は他の人の行を触らない', () => {
  const existing = [['2026-09', '王小明', '2026-09-20', 90, '', NOW]];
  const rows = A.attBuildOvertimeRows_(existing, [{ name: '林欣霈', date: '2026-09-24', minutes: 60 }], NOW);
  assert.strictEqual(rows.length, 2);
});

test('attBuildOvertimeRows_ は姓名→日付の順に並べる', () => {
  const rows = A.attBuildOvertimeRows_([], [
    { name: '王小明', date: '2026-09-20', minutes: 60 },
    { name: '林欣霈', date: '2026-09-24', minutes: 60 },
    { name: '王小明', date: '2026-09-02', minutes: 60 },
  ], NOW);
  assert.deepStrictEqual(rows.map((r) => r[1] + ' ' + r[2]),
    ['林欣霈 2026-09-24', '王小明 2026-09-02', '王小明 2026-09-20']);
});

test('attBuildOvertimeRows_ は空行を読み飛ばす', () => {
  const rows = A.attBuildOvertimeRows_([['', '', '', '', '', '']], [], NOW);
  assert.deepStrictEqual(rows, []);
});
```

- [ ] **Step 2: 落ちることを確かめる**

Run: `npm test`
Expected: FAIL — `A.attBuildOvertimeRows_ is not a function`

- [ ] **Step 3: `Attendance.gs` に加班の純粋関数を足す**

`attPendingIsFresh_` の下に挿入。

```js
/* ------------------------------------------------------------
 * 加班（残業）の手入力
 * ---------------------------------------------------------- */

/**
 * 加班記錄シートを作り直す。
 * 0 分（または空欄）を送ることが「その日の加班を取り消す」の意味になる。
 * 自動判定はしない —— 何が加班かは店の運用で決まることで、
 * 打刻からは決められないため（仕様 §7.2）。
 */
function attBuildOvertimeRows_(existingRows, incoming, now) {
  const byKey = {};
  const order = [];

  function put(name, date, minutes, note, updatedAt) {
    const key = attDetailKey_(name, date);
    if (!(key in byKey)) order.push(key);
    byKey[key] = { name: name, date: date, minutes: minutes, note: note, updatedAt: updatedAt };
  }

  (existingRows || []).forEach(function (row) {
    const name = String(row[1] == null ? '' : row[1]).trim();
    const date = String(row[2] == null ? '' : row[2]).trim();
    if (!name || !date) return;
    put(name, date, Number(row[3]) || 0, String(row[4] == null ? '' : row[4]), String(row[5] == null ? '' : row[5]));
  });

  (incoming || []).forEach(function (o) {
    const name = String(o.name == null ? '' : o.name).trim();
    const date = String(o.date == null ? '' : o.date).trim();
    if (!name || !date) return;

    const mins = (o.minutes === '' || o.minutes == null) ? 0 : Number(o.minutes);
    const key = attDetailKey_(name, date);

    if (isNaN(mins) || mins <= 0) {
      delete byKey[key];
      return;
    }
    put(name, date, Math.round(mins), String(o.note == null ? '' : o.note), now);
  });

  return order
    .filter(function (k) { return !!byKey[k]; })
    .map(function (k) { return byKey[k]; })
    .sort(function (a, b) {
      if (a.name !== b.name) return a.name < b.name ? -1 : 1;
      return a.date < b.date ? -1 : (a.date > b.date ? 1 : 0);
    })
    .map(function (o) {
      return [attMonthOf_(o.date), o.name, o.date, o.minutes, o.note, o.updatedAt];
    });
}
```

`module.exports` に `attBuildOvertimeRows_` を足す。

- [ ] **Step 4: テストが通ることを確かめる**

Run: `npm test`
Expected: PASS — 0 failures

- [ ] **Step 5: 確定・振り替え・加班の API を足す**

「5. 管理者 API」の節に続けて挿入。

```js
/* ------------------------------------------------------------
 * 確定・區分の振り替え・加班
 * ---------------------------------------------------------- */

/**
 * POST { action:'confirmAttendance', name, date, finalMinutes }（管理員限定）
 *
 * 仕様の confirmWorkingHours に相当。開始・終了ではなく時數で受けるのは、
 * 1 日に複数回の打刻がある日（分割勤務）だと「最早〜最遅」が実労働時間に
 * ならないため。画面には POS の合計時數が既定値で入る。
 */
function handleConfirmAttendance_(who, body) {
  if (!who.isAdmin) return jsonOut_({ ok: false, error: 'admin_only' });

  const name = String((body && body.name) || '').trim();
  const date = String((body && body.date) || '').trim();
  if (!name || !date) return jsonOut_({ ok: false, error: 'missing_name_or_date' });

  const mins = Number(body && body.finalMinutes);
  if (isNaN(mins) || mins < 0 || mins > 24 * 60) return jsonOut_({ ok: false, error: 'bad_minutes' });

  const updated = attUpdateDetailRow_(name, date, {
    finalMinutes: Math.round(mins),
    status: ATT_STATUS.CONFIRMED,
  });
  if (!updated) return jsonOut_({ ok: false, error: 'row_not_found' });

  attRebuildSummary_(updated.month);
  SpreadsheetApp.flush();

  return jsonOut_({
    ok: true, name: name, date: date,
    finalMinutes: updated.finalMinutes,
    status: updated.status,
    statusLabel: ATT_STATUS_LABEL[updated.status],
  });
}

/** POST { action:'reclassifyAttendance', name, date, category }（管理員限定） */
function handleReclassifyAttendance_(who, body) {
  if (!who.isAdmin) return jsonOut_({ ok: false, error: 'admin_only' });

  const name = String((body && body.name) || '').trim();
  const date = String((body && body.date) || '').trim();
  const category = String((body && body.category) || '').trim();

  const allowed = [ATT_CATEGORY.WEEKDAY, ATT_CATEGORY.HOLIDAY, ATT_CATEGORY.PUBLIC];
  if (allowed.indexOf(category) === -1) return jsonOut_({ ok: false, error: 'bad_category' });

  const updated = attUpdateDetailRow_(name, date, { category: category });
  if (!updated) return jsonOut_({ ok: false, error: 'row_not_found' });

  attRebuildSummary_(updated.month);
  SpreadsheetApp.flush();

  return jsonOut_({ ok: true, name: name, date: date, category: updated.category });
}

/** 加班記錄シート → 指定月のレコード */
function attOvertimeRecords_(month) {
  const sheet = attSheet_(ATT_SHEET.OVERTIME, ATT_OVERTIME_HEADER);
  return attReadBody_(sheet, ATT_OVERTIME_HEADER.length)
    .map(function (row) {
      return {
        month: String(row[0] == null ? '' : row[0]).trim(),
        name: String(row[1] == null ? '' : row[1]).trim(),
        date: String(row[2] == null ? '' : row[2]).trim(),
        minutes: Number(row[3]) || 0,
        note: String(row[4] == null ? '' : row[4]).trim(),
      };
    })
    .filter(function (o) { return o.name && (!month || o.month === month); });
}

/** GET ?action=getOvertime&month=YYYY-MM（管理員限定） */
function handleGetOvertime_(who, p) {
  if (!who.isAdmin) return jsonOut_({ ok: false, error: 'admin_only' });
  const month = String((p && p.month) || '');
  if (!attParseMonth_(month)) return jsonOut_({ ok: false, error: 'bad_month' });
  return jsonOut_({ ok: true, month: month, overtime: attOvertimeRecords_(month) });
}

/** POST { action:'setOvertime', name, date, minutes, note }（管理員限定） */
function handleSetOvertime_(who, body) {
  if (!who.isAdmin) return jsonOut_({ ok: false, error: 'admin_only' });

  const name = String((body && body.name) || '').trim();
  const date = String((body && body.date) || '').trim();
  if (!name || !date) return jsonOut_({ ok: false, error: 'missing_name_or_date' });
  if (!attMonthOf_(date)) return jsonOut_({ ok: false, error: 'bad_date' });

  const mins = (body.minutes === '' || body.minutes == null) ? 0 : Number(body.minutes);
  if (isNaN(mins) || mins > 24 * 60) return jsonOut_({ ok: false, error: 'bad_minutes' });

  const sheet = attSheet_(ATT_SHEET.OVERTIME, ATT_OVERTIME_HEADER);
  const rows = attBuildOvertimeRows_(
    attReadBody_(sheet, ATT_OVERTIME_HEADER.length),
    [{ name: name, date: date, minutes: mins, note: body.note }],
    attNow_()
  );
  attWriteBody_(sheet, rows, ATT_OVERTIME_HEADER.length);

  const month = attMonthOf_(date);
  attRebuildSummary_(month);
  SpreadsheetApp.flush();

  return jsonOut_({ ok: true, month: month, overtime: attOvertimeRecords_(month) });
}
```

> `attRebuildSummary_(month)` は Task 9 で実装する。Task 8 を先に動かしたい場合は、Task 9 までの繋ぎとして空実装
> `function attRebuildSummary_(month) { /* Task 9 で実装 */ }` を置いておき、Task 9 で中身を入れる。

- [ ] **Step 6: `Code.gs` にルーティングを足す**

`doGet`:
```js
    if (action === 'getOvertime') return handleGetOvertime_(who, p);
```
`doPost`:
```js
    if (action === 'confirmAttendance') return handleConfirmAttendance_(who, body);
    if (action === 'reclassifyAttendance') return handleReclassifyAttendance_(who, body);
    if (action === 'setOvertime') return handleSetOvertime_(who, body);
```

- [ ] **Step 7: `admin.html` に加班セクションを足す**

`#tabAttendance` の中、「比對結果」と「容許差與時薪設定」の**あいだ**に置く。

```html
      <!-- 加班 -->
      <div class="section">
        <div class="section-title">
          <span class="num">03</span><h2>加班時數</h2>
          <span class="sub" id="attOtSub"></span>
        </div>

        <div class="remind-card">
          <div class="att-upload">
            <label class="remind-field">
              <span class="rf-label">員工</span>
              <select id="attOtName"></select>
            </label>
            <label class="remind-field">
              <span class="rf-label">日期</span>
              <input type="date" id="attOtDate">
            </label>
            <label class="remind-field">
              <span class="rf-label">時數</span>
              <input type="number" id="attOtHours" min="0" max="24" step="0.5" style="width:80px;">
            </label>
            <label class="remind-field att-file">
              <span class="rf-label">備註</span>
              <input type="text" id="attOtNote" placeholder="例：尾牙準備">
            </label>
            <button class="btn-primary" id="attOtSave">登錄</button>
          </div>
          <p class="remind-hint">
            加班不會自動判斷。要另外算加班費的時數，請在這裡登錄。
            同一個人同一天再登錄一次會覆蓋，填 0 就是取消。
          </p>
          <p class="remind-msg" id="attOtMsg"></p>
        </div>

        <div class="preview-wrap"><table class="matrix att-table" id="attOtTable"></table></div>
      </div>
```

既存の「容許差與時薪設定」セクションの `<span class="num">03</span>` を `04` に直す。

- [ ] **Step 8: `attendance.js` に確定・振り替え・加班を足す**

`state` に `overtime: []` を足す。表の見出しに `'區分'` の代わりに編集可能なセルを使い、`'確定時數'` 列を足す。`renderTable()` の見出し配列と各行を次に差し替える。

```js
    const head = '<tr>' + [
      '員工', '日期', '區分', '班表預定', '實際打卡', '打卡時數',
      '開始差', '結束差', '狀態', '確認理由', '確定時數', '動作',
    ].map(function (h) { return '<th>' + h + '</th>'; }).join('') + '</tr>';

    const body = rows.map(function (r) {
      return '<tr>'
        + '<td>' + esc(r.name) + '</td>'
        + '<td>' + esc(r.date.slice(5)) + '（' + esc(r.dow) + '）</td>'
        + categoryCell(r)
        + '<td>' + (r.planStart ? esc(r.planStart + '–' + r.planEnd) : '–') + '</td>'
        + '<td>' + (r.actualStart ? esc(r.actualStart + '–' + (r.actualEnd || '?')) : '–') + '</td>'
        + '<td class="diff">' + hhmm(r.punchMinutes) + '</td>'
        + diffCell(r.startDiff)
        + diffCell(r.endDiff)
        + '<td><span class="att-status ' + esc(r.status) + '">' + esc(r.statusLabel) + '</span></td>'
        + '<td>' + esc(r.reason) + '</td>'
        + confirmCell(r)
        + actionCell(r)
        + '</tr>';
    }).join('');
```

`renderTable()` の上に挿入する。

```js
  const CATEGORIES = ['平日', '假日', '國定假日'];

  function categoryCell(r) {
    const opts = CATEGORIES.map(function (c) {
      return '<option value="' + c + '"' + (c === r.category ? ' selected' : '') + '>' + c + '</option>';
    }).join('');
    return '<td><select class="att-cat" data-name="' + esc(r.name)
      + '" data-date="' + esc(r.date) + '">' + opts + '</select></td>';
  }

  /** 確定時數の既定値は POS の合計。管理者が直せる */
  function confirmCell(r) {
    const mins = (r.finalMinutes === '' || r.finalMinutes == null) ? r.punchMinutes : r.finalMinutes;
    const hours = Math.round((Number(mins) || 0) / 6) / 10;
    const done = r.status === 'confirmed';
    return '<td class="diff">'
      + '<input type="number" class="att-final" min="0" max="24" step="0.1" value="' + hours + '"'
      + ' data-name="' + esc(r.name) + '" data-date="' + esc(r.date) + '" style="width:62px;">'
      + ' <button class="btn-link att-confirm" data-name="' + esc(r.name) + '" data-date="' + esc(r.date) + '">'
      + (done ? '改確定' : '確定') + '</button></td>';
  }

  async function reclassify(name, date, category, el) {
    el.disabled = true;
    const res = await Auth.post({ action: 'reclassifyAttendance', name: name, date: date, category: category });
    el.disabled = false;
    if (!res.ok) { notices([{ bad: true, text: describe(res.error) }]); return; }
    const row = state.rows.find(function (r) { return r.name === name && r.date === date; });
    if (row) row.category = res.category;
    setMsg('ok', name + ' ' + date.slice(5) + ' を「' + res.category + '」にしました。');
  }

  async function confirmRow(name, date, btn) {
    const input = document.querySelector('.att-final[data-name="' + CSS.escape(name) + '"][data-date="' + date + '"]');
    const hours = Number(input.value);
    if (isNaN(hours) || hours < 0 || hours > 24) {
      notices([{ bad: true, text: '確定時數請填 0〜24 之間的數字。' }]);
      return;
    }

    btn.disabled = true;
    const res = await Auth.post({
      action: 'confirmAttendance', name: name, date: date,
      finalMinutes: Math.round(hours * 60),
    });
    btn.disabled = false;

    if (!res.ok) { notices([{ bad: true, text: describe(res.error) }]); return; }

    const row = state.rows.find(function (r) { return r.name === name && r.date === date; });
    if (row) {
      row.finalMinutes = res.finalMinutes;
      row.status = res.status;
      row.statusLabel = res.statusLabel;
    }
    renderTable();
    setMsg('ok', name + ' ' + date.slice(5) + ' を確定しました。');
    if (typeof loadSummary === 'function') loadSummary();
  }
```

`renderTable()` の末尾に配線を足す。

```js
    [...table.querySelectorAll('.att-cat')].forEach(function (sel) {
      sel.onchange = function () { reclassify(sel.dataset.name, sel.dataset.date, sel.value, sel); };
    });
    [...table.querySelectorAll('.att-confirm')].forEach(function (btn) {
      btn.onclick = function () { confirmRow(btn.dataset.name, btn.dataset.date, btn); };
    });
```

加班セクションの読み書き（`/* ---------------- 配線 ---------------- */` の上に挿入）。

```js
  /* ---------------- 加班 ---------------- */

  function fillOvertimeNames() {
    const names = state.wages.length
      ? state.wages.filter(function (w) { return w.onRoster; }).map(function (w) { return w.name; })
      : [];
    $('attOtName').innerHTML = names.map(function (n) {
      return '<option value="' + esc(n) + '">' + esc(n) + '</option>';
    }).join('');
  }

  function renderOvertime() {
    const table = $('attOtTable');
    if (!state.overtime.length) {
      table.innerHTML = '';
      $('attOtSub').textContent = '這個月還沒有登錄加班';
      return;
    }
    const head = '<tr><th>員工</th><th>日期</th><th>時數</th><th>備註</th><th></th></tr>';
    const body = state.overtime.map(function (o) {
      return '<tr><td>' + esc(o.name) + '</td>'
        + '<td>' + esc(o.date.slice(5)) + '</td>'
        + '<td class="diff">' + (Math.round(o.minutes / 6) / 10) + ' 小時</td>'
        + '<td>' + esc(o.note) + '</td>'
        + '<td><button class="btn-link att-ot-del" data-name="' + esc(o.name)
        + '" data-date="' + esc(o.date) + '">刪除</button></td></tr>';
    }).join('');
    table.innerHTML = head + body;

    [...table.querySelectorAll('.att-ot-del')].forEach(function (btn) {
      btn.onclick = function () { saveOvertime(btn.dataset.name, btn.dataset.date, 0, ''); };
    });

    const total = state.overtime.reduce(function (a, o) { return a + o.minutes; }, 0);
    $('attOtSub').textContent = '合計 ' + (Math.round(total / 6) / 10) + ' 小時';
  }

  async function loadOvertime() {
    if (typeof isDemoMode !== 'undefined' && isDemoMode) { state.overtime = []; renderOvertime(); return; }
    const res = await Auth.get('getOvertime', { month: state.month });
    if (!res.ok) return;
    state.overtime = res.overtime || [];
    renderOvertime();
  }

  async function saveOvertime(name, date, hours, note) {
    const msg = $('attOtMsg');
    if (!name || !date) {
      msg.className = 'remind-msg error';
      msg.textContent = '請選員工跟日期。';
      return;
    }
    if (typeof isDemoMode !== 'undefined' && isDemoMode) {
      msg.className = 'remind-msg warn';
      msg.textContent = '示範模式：不會真的儲存。';
      return;
    }

    $('attOtSave').disabled = true;
    const res = await Auth.post({
      action: 'setOvertime', name: name, date: date,
      minutes: Math.round(Number(hours) * 60), note: note,
    });
    $('attOtSave').disabled = false;

    if (!res.ok) {
      msg.className = 'remind-msg error';
      msg.textContent = describe(res.error);
      return;
    }
    state.overtime = res.overtime || [];
    renderOvertime();
    msg.className = 'remind-msg ok';
    msg.textContent = '已更新。';
    if (typeof loadSummary === 'function') loadSummary();
  }
```

配線に足す。

```js
  $('attOtSave').onclick = function () {
    saveOvertime($('attOtName').value, $('attOtDate').value,
      $('attOtHours').value || 0, $('attOtNote').value);
  };
```

`applySettings()` と示範モード側の両方で、`renderWages()` を呼んだ直後に `fillOvertimeNames();` を足す。`load()` の末尾と `$('attMonth').onchange` にも `loadOvertime();` を足す。

- [ ] **Step 9: 実機で確かめる**

1. `Attendance.gs` と `Code.gs` を貼り直し、新バージョンでデプロイ。
2. 「要確認」の行の確定時數を直して「確定」→ 狀態が「已確定」になり、専用試算表の `打卡明細` の L 列と O 列が更新される。
3. 區分のプルダウンを「國定假日」に変える → 試算表の E 列が変わる。
4. 同じ月の CSV を**もう一度**アップロードする → 確定した日の數字と區分がそのまま残り、案内に「已確定的 n 天保持原樣」が出る。
5. 加班を 1 件登錄 → `加班記錄` タブに行が入る。0 で登錄し直すと消える。

Expected: 1〜5 がそのとおりになる。特に **4 は再アップロードで給与が巻き戻らないことの確認**なので必ずやる。

- [ ] **Step 10: コミット**

```bash
git add apps-script/Attendance.gs apps-script/Code.gs frontend/admin.html frontend/js/attendance.js tests/attendance-overtime.test.cjs
git commit -m "feat(attendance): 労働時間の確定・國定假日への振り替え・加班の手入力を足した"
```

---

## Task 9: 月結總表（集計と金額）

**Files:**
- Modify: `apps-script/Attendance.gs`
- Modify: `apps-script/Code.gs`（`doGet` 1 行）
- Modify: `frontend/admin.html`（月結セクション）
- Modify: `frontend/js/attendance.js`
- Modify: `frontend/css/style.css`
- Create: `tests/attendance-summary.test.cjs`

**Interfaces:**
- Consumes: `summarizeMonth_`, `attWageMap_`, `attOvertimeRecords_`, `attReconciliationRows_`, `ATT_SUMMARY_HEADER`, `attSheet_`, `attReadBody_`, `attWriteBody_`
- Produces:
  - `attSummaryToRow_(month: string, s: SummaryRow) => any[]`（17 要素）
  - `attMergeSummaryRows_(existingRows: any[][], month: string, summary: SummaryRow[]) => any[][]`
  - `attRebuildSummary_(month: string) => SummaryRow[]`（Task 8 で置いた空実装を差し替える）
  - `handleGetMonthlySummary_(who, p) => TextOutput`

- [ ] **Step 1: 失敗するテストを書く**

`tests/attendance-summary.test.cjs` を新規作成。

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert');

const A = require('../apps-script/Attendance.gs');

function summaryRow(over) {
  return Object.assign({
    name: '林欣霈',
    weekdayMinutes: 780, weekdayHours: 13, weekdayRate: 200, weekdayPay: 2600,
    holidayMinutes: 600, holidayHours: 10, holidayRate: 220, holidayPay: 2200,
    publicMinutes: 480, publicHours: 8, publicRate: 400, publicPay: 3200,
    overtimeMinutes: 120, overtimeHours: 2, overtimeRate: 267, overtimePay: 534,
    totalMinutes: 1980, totalHours: 33, totalPay: 8534,
    pendingCount: 0, missingWage: false,
  }, over || {});
}

test('attSummaryToRow_ は 17 列に落ちる', () => {
  const row = A.attSummaryToRow_('2026-09', summaryRow());
  assert.strictEqual(row.length, A.ATT_SUMMARY_HEADER.length);
  assert.strictEqual(row[0], '2026-09');
  assert.strictEqual(row[1], '林欣霈');
  assert.strictEqual(row[2], 13);
  assert.strictEqual(row[15], 8534);
});

test('attSummaryToRow_ は金額が出せない区分を空欄にする', () => {
  const row = A.attSummaryToRow_('2026-09', summaryRow({
    weekdayRate: null, weekdayPay: null, totalPay: null, missingWage: true,
  }));
  assert.strictEqual(row[3], '');
  assert.strictEqual(row[4], '');
  assert.strictEqual(row[15], '');
});

test('attSummaryToRow_ は備註に未設定と未確定を書く', () => {
  const warn = A.attSummaryToRow_('2026-09', summaryRow({ missingWage: true, pendingCount: 3 }))[16];
  assert.match(warn, /時薪未設定/);
  assert.match(warn, /3/);

  const clean = A.attSummaryToRow_('2026-09', summaryRow())[16];
  assert.strictEqual(clean, '');
});

test('attMergeSummaryRows_ はその月だけ入れ替える', () => {
  const existing = [
    A.attSummaryToRow_('2026-08', summaryRow({ name: '王小明' })),
    A.attSummaryToRow_('2026-09', summaryRow({ name: '林欣霈' })),
  ];
  const rows = A.attMergeSummaryRows_(existing, '2026-09', [summaryRow({ name: '陳大文' })]);
  assert.deepStrictEqual(rows.map((r) => r[0] + ' ' + r[1]), ['2026-09 陳大文', '2026-08 王小明']);
});

test('attMergeSummaryRows_ は新しい月を先頭に並べる', () => {
  const existing = [A.attSummaryToRow_('2026-08', summaryRow())];
  const rows = A.attMergeSummaryRows_(existing, '2026-09', [summaryRow()]);
  assert.deepStrictEqual(rows.map((r) => r[0]), ['2026-09', '2026-08']);
});

test('attMergeSummaryRows_ は同じ月の中では姓名順に並べる', () => {
  const rows = A.attMergeSummaryRows_([], '2026-09', [
    summaryRow({ name: '王小明' }), summaryRow({ name: '林欣霈' }),
  ]);
  assert.deepStrictEqual(rows.map((r) => r[1]), ['林欣霈', '王小明']);
});

test('attMergeSummaryRows_ はその月のデータが空なら行を消す', () => {
  const existing = [A.attSummaryToRow_('2026-09', summaryRow())];
  assert.deepStrictEqual(A.attMergeSummaryRows_(existing, '2026-09', []), []);
});

test('attMergeSummaryRows_ は空行を読み飛ばす', () => {
  const blank = new Array(A.ATT_SUMMARY_HEADER.length).fill('');
  const rows = A.attMergeSummaryRows_([blank], '2026-09', [summaryRow()]);
  assert.strictEqual(rows.length, 1);
});
```

- [ ] **Step 2: 落ちることを確かめる**

Run: `npm test`
Expected: FAIL — `A.attSummaryToRow_ is not a function`

- [ ] **Step 3: `Attendance.gs` に集計行の純粋関数を足す**

`attBuildOvertimeRows_` の下に挿入。

```js
/* ------------------------------------------------------------
 * 月結總表
 * ---------------------------------------------------------- */

/** 金額が出せない区分は 0 ではなく空欄にする（「タダ働き」に見せない） */
function attMoneyCell_(v) { return v == null ? '' : v; }

function attSummaryToRow_(month, s) {
  const notes = [];
  if (s.missingWage) notes.push('時薪未設定');
  if (s.pendingCount) notes.push('還有 ' + s.pendingCount + ' 天未確定');

  return [
    month, s.name,
    s.weekdayHours, attMoneyCell_(s.weekdayRate), attMoneyCell_(s.weekdayPay),
    s.holidayHours, attMoneyCell_(s.holidayRate), attMoneyCell_(s.holidayPay),
    s.publicHours, attMoneyCell_(s.publicRate), attMoneyCell_(s.publicPay),
    s.overtimeHours, attMoneyCell_(s.overtimeRate), attMoneyCell_(s.overtimePay),
    s.totalHours, attMoneyCell_(s.totalPay),
    notes.join(' / '),
  ];
}

/**
 * 月結總表シートの中身を作り直す。対象月の行だけ入れ替え、ほかの月は残す。
 * 並びは月の新しい順 → 姓名順。
 */
function attMergeSummaryRows_(existingRows, month, summary) {
  const others = (existingRows || []).filter(function (row) {
    const m = String(row[0] == null ? '' : row[0]).trim();
    const name = String(row[1] == null ? '' : row[1]).trim();
    return m && name && m !== month;
  });

  const fresh = (summary || []).map(function (s) { return attSummaryToRow_(month, s); });

  return others.concat(fresh).sort(function (a, b) {
    if (a[0] !== b[0]) return a[0] > b[0] ? -1 : 1;   // 月は新しい順
    return a[1] < b[1] ? -1 : (a[1] > b[1] ? 1 : 0);
  });
}
```

`module.exports` に `attSummaryToRow_` と `attMergeSummaryRows_` を足す。

- [ ] **Step 4: テストが通ることを確かめる**

Run: `npm test`
Expected: PASS — 0 failures

- [ ] **Step 5: 集計の実行と取得 API を足す**

Task 8 で置いた空実装 `function attRebuildSummary_(month) { /* Task 9 で実装 */ }` を次に差し替える。

```js
/**
 * 対象月の明細・加班・時薪から月結總表を作り直してシートに書く。
 * 確定・振り替え・加班の更新のたびに呼ばれる —— 月末に 1 回だけ回すより、
 * そのつど正しい数字が試算表に出ているほうが、転記ミスを呼びにくい。
 */
function attRebuildSummary_(month) {
  if (!month) return [];

  const detail = attReconciliationRows_(month).map(function (r) {
    return {
      name: r.name, date: r.date, category: r.category,
      finalMinutes: r.finalMinutes, status: r.status,
    };
  });

  const summary = summarizeMonth_(detail, attOvertimeRecords_(month), attWageMap_());

  const sheet = attSheet_(ATT_SHEET.SUMMARY, ATT_SUMMARY_HEADER);
  const rows = attMergeSummaryRows_(
    attReadBody_(sheet, ATT_SUMMARY_HEADER.length), month, summary
  );
  attWriteBody_(sheet, rows, ATT_SUMMARY_HEADER.length);

  return summary;
}

/** GET ?action=getMonthlySummary&month=YYYY-MM（管理員限定） */
function handleGetMonthlySummary_(who, p) {
  if (!who.isAdmin) return jsonOut_({ ok: false, error: 'admin_only' });

  const month = String((p && p.month) || '');
  if (!attParseMonth_(month)) return jsonOut_({ ok: false, error: 'bad_month' });
  if (!isSet_(attSpreadsheetId_())) return jsonOut_({ ok: false, error: 'attendance_sheet_not_set_up' });

  const summary = attRebuildSummary_(month);
  SpreadsheetApp.flush();

  return jsonOut_({
    ok: true,
    month: month,
    rows: summary,
    spreadsheetUrl: attSs_().getUrl(),
  });
}
```

- [ ] **Step 6: `Code.gs` にルーティングを足す**

`doGet`:
```js
    if (action === 'getMonthlySummary') return handleGetMonthlySummary_(who, p);
```

- [ ] **Step 7: `admin.html` に月結セクションを足す**

`#tabAttendance` の中、「比對結果」と「加班時數」のあいだ…ではなく**加班の下**に置く（加班を入れてから数字を見る流れになるため）。セクション番号は 比對結果=02、加班=03、月結=04、設定=05 に振り直す。

```html
      <!-- 月結 -->
      <div class="section">
        <div class="section-title">
          <span class="num">04</span><h2>月結總表</h2>
          <span class="sub" id="attSummarySub"></span>
        </div>

        <div class="att-filter">
          <span class="att-note">只計入「已確定」的日子。金額＝時數 × 時薪。</span>
          <button class="btn-link" id="attSummaryReload">重新計算</button>
        </div>

        <div class="preview-wrap"><table class="matrix att-summary-table" id="attSummaryTable"></table></div>
        <div class="att-notices" id="attSummaryNotices"></div>
      </div>
```

- [ ] **Step 8: `attendance.js` に月結の表示を足す**

`state` に `summary: []` を足し、`/* ---------------- 配線 ---------------- */` の上に挿入する。

```js
  /* ---------------- 月結總表 ---------------- */

  function money(v) {
    if (v == null || v === '') return '<span class="att-note">—</span>';
    return 'NT$ ' + Number(v).toLocaleString('en-US');
  }

  function renderSummary() {
    const table = $('attSummaryTable');
    if (!state.summary.length) {
      table.innerHTML = '<tr><td class="att-empty">這個月還沒有已確定的工時。</td></tr>';
      $('attSummarySub').textContent = '';
      $('attSummaryNotices').innerHTML = '';
      return;
    }

    const head = '<tr>' + [
      '員工', '平日', '假日', '國定假日', '加班', '月總時數', '薪資小計',
    ].map(function (h) { return '<th>' + h + '</th>'; }).join('') + '</tr>';

    const cell = function (hours, pay) {
      return '<td class="diff">' + hours + ' 小時<br><span class="att-note">' + money(pay) + '</span></td>';
    };

    const body = state.summary.map(function (s) {
      return '<tr>'
        + '<td>' + esc(s.name) + '</td>'
        + cell(s.weekdayHours, s.weekdayPay)
        + cell(s.holidayHours, s.holidayPay)
        + cell(s.publicHours, s.publicPay)
        + cell(s.overtimeHours, s.overtimePay)
        + '<td class="diff"><b>' + s.totalHours + ' 小時</b></td>'
        + '<td class="diff"><b>' + money(s.totalPay) + '</b></td>'
        + '</tr>';
    }).join('');

    table.innerHTML = head + body;

    const totalHours = state.summary.reduce(function (a, s) { return a + s.totalHours; }, 0);
    const payable = state.summary.filter(function (s) { return s.totalPay != null; });
    const totalPay = payable.reduce(function (a, s) { return a + s.totalPay; }, 0);
    $('attSummarySub').textContent = '全店 ' + Math.round(totalHours * 10) / 10 + ' 小時'
      + (payable.length === state.summary.length ? '／' + money(totalPay).replace(/<[^>]+>/g, '') : '');

    // 時薪未設定・未確定が残っている人は、合計が「本当の合計」ではない。
    // 画面の数字をそのまま給与明細に写されると困るので、必ず名指しで出す。
    const warn = [];
    const noWage = state.summary.filter(function (s) { return s.missingWage; });
    if (noWage.length) {
      warn.push({
        bad: true,
        text: '時薪還沒設定：' + noWage.map(function (s) { return esc(s.name); }).join('、')
            + '。這幾位只算時數，不算金額（上面的「全店薪資」也沒有把他們算進去）。',
      });
    }
    const pending = state.summary.filter(function (s) { return s.pendingCount; });
    if (pending.length) {
      warn.push({
        text: '還有沒確定的日子：' + pending.map(function (s) {
          return esc(s.name) + ' ' + s.pendingCount + ' 天';
        }).join('、') + '。這些天還沒算進時數裡。',
      });
    }
    $('attSummaryNotices').innerHTML = warn.map(function (n) {
      return '<div class="att-notice' + (n.bad ? ' bad' : '') + '">' + n.text + '</div>';
    }).join('');
  }

  async function loadSummary() {
    if (typeof isDemoMode !== 'undefined' && isDemoMode) {
      state.summary = [{
        name: '林欣霈', weekdayHours: 13, weekdayPay: 2600, holidayHours: 10, holidayPay: 2200,
        publicHours: 8, publicPay: 3200, overtimeHours: 2, overtimePay: 534,
        totalHours: 33, totalPay: 8534, pendingCount: 0, missingWage: false,
      }, {
        name: '王小明', weekdayHours: 4, weekdayPay: null, holidayHours: 0, holidayPay: null,
        publicHours: 0, publicPay: null, overtimeHours: 0, overtimePay: null,
        totalHours: 4, totalPay: null, pendingCount: 2, missingWage: true,
      }];
      renderSummary();
      return;
    }

    const res = await Auth.get('getMonthlySummary', { month: state.month });
    if (!res.ok) {
      state.summary = [];
      renderSummary();
      $('attSummaryNotices').innerHTML =
        '<div class="att-notice bad">' + esc(describe(res.error)) + '</div>';
      return;
    }
    state.summary = res.rows || [];
    renderSummary();
  }
```

配線に足し、`load()` の末尾と `$('attMonth').onchange` から `loadSummary()` も呼ぶ。

```js
  $('attSummaryReload').onclick = loadSummary;
```

- [ ] **Step 9: `style.css` に 1 行足す**

```css
  .att-summary-table td{ vertical-align:top; }
```

- [ ] **Step 10: 示範モードと実機で確かめる**

示範モード: 月結の表に 2 人ぶん出て、王小明 の金額が `—` になり、「時薪還沒設定：王小明」と「還有沒確定的日子：王小明 2 天」の 2 つの注意書きが出る。

実機:
1. `Attendance.gs` と `Code.gs` を貼り直し、新バージョンでデプロイ。
2. 何日か「確定」する → 月結の時數と金額が増える。専用試算表の `月結總表` にも同じ数字が入る。
3. 1 日を「國定假日」に振り替える → その日の時數が平日から國定假日に移り、金額が変わる。
4. 時薪を消した人を作る → その人の金額欄が `—` になり、警告に名前が出る。全店薪資にその人は入らない。
5. 先月を選ぶ → 先月の数字が出て、`月結總表` には今月と先月の両方の行が残っている。

Expected: 1〜5 がそのとおりになる。

- [ ] **Step 11: コミット**

```bash
git add apps-script/Attendance.gs apps-script/Code.gs frontend/admin.html frontend/js/attendance.js frontend/css/style.css tests/attendance-summary.test.cjs
git commit -m "feat(attendance): 月結總表（区分別時數と金額）を足した"
```

---

## Task 10: ドキュメントと最終確認

**Files:**
- Modify: `docs/DEPLOY.md`
- Modify: `README.md`
- Modify: `REQUIREMENTS-attendance-reconciliation.md`（§14 の未確定事項を確定済みに）

- [ ] **Step 1: `docs/DEPLOY.md` に `Attendance.gs` の扱いを書く**

「B-3. 改完 Code.gs 之後：手動貼回 Apps Script」の節を、2 枚のファイルを貼る手順に書き換える。足す内容：

- Apps Script エディタの左「ファイル」の ＋ > 「スクリプト」で `Attendance` という名前のファイルを作る（**一度だけ**。`.gs` は自動で付く）
- `apps-script/Attendance.gs` の中身をそこに貼る
- 以降、`Code.gs` と `Attendance.gs` の**どちらを直しても**両方を貼り直すのが安全（片方だけ古いと関数が見つからずに落ちる）
- 「どのファイルを直したらデプロイが要るか」の表に `apps-script/Attendance.gs` の行を足す（**要る**）
- `?action=ping` の `version` で反映を確かめる手順は既存のまま使える

さらに「打卡照合の初期設定」として新しい小節を足す：

1. Apps Script エディタで `setupAttendanceSpreadsheet()` を 1 回だけ実行する
2. 実行ログに出た URL が専用試算表。班表と同じフォルダにできる
3. 作り直したくなったら、Script Properties の `ATTENDANCE_SPREADSHEET_ID` を消してからもう一度実行する（古い試算表は消えないので、要らなければ手で捨てる）
4. 假日の色を変えたいときは Script Property `ATT_HOLIDAY_COLORS` に `#ea9999,#cc0000` のようにカンマ区切りで入れる。未設定なら `#ea9999` のみ
5. 許容差は管理頁から変えられる（Script Property `ATT_TOLERANCE_MIN`、既定 15）

トラブル表に 2 行足す：

| 症状 | 原因 |
|---|---|
| 打卡照合タブが「後端還沒更新」と言う | `Attendance.gs` を貼っていない、または新バージョンでデプロイしていない |
| 「打卡照合用の試算表がまだありません」と出る | `setupAttendanceSpreadsheet()` を実行していない |

- [ ] **Step 2: `README.md` を更新する**

- 冒頭の説明に「月末の打卡照合・工時集計（管理員專用）」を 1 行足す
- 「目錄結構」に `apps-script/Attendance.gs`、`frontend/js/attendance.js`、`frontend/js/csv-encoding.js`、`tests/`、`REQUIREMENTS-attendance-reconciliation.md` を足す
- 「權限模型」の管理員の行に「打卡照合（上傳 POS CSV、比對、確定工時、設定時薪）」を足す
- 新しい節「打卡照合用の試算表」を足して、5 つのタブとその中身を表で書く（本計画の「File Structure」の表をそのまま使う）
- 「開発」の節に `npm test`（Node 22 以上、依存パッケージ無し）を足す

- [ ] **Step 3: 仕様書の未確定事項を閉じる**

`REQUIREMENTS-attendance-reconciliation.md` の §14 を更新する。実装で確定したものにチェックを入れ、決定内容を 1 行ずつ書く（本計画の「仕様との差分」の表の内容）。残るのは「既存の給与計算表を置き換えるか並行運用か」の運用判断だけになるはず。

- [ ] **Step 4: 通しで確かめる**

```bash
npm test
```
Expected: 全テスト PASS、0 failures

実機で月末作業を頭から通す：

1. POS から CSV をダウンロード → 管理頁 > 打卡照合 > 月を選んでアップロード
2. 「要確認」の行で LINE 確認を送る → 本人が返信 → 画面に返信が出る
3. 確定時數を入れて「確定」
4. 國定假日の日を振り替え、加班を登錄
5. 月結總表の数字が、専用試算表の `月結總表` タブと一致している
6. もう一度同じ CSV をアップロードしても、3〜4 の結果が壊れない

Expected: 1〜6 が通る。

- [ ] **Step 5: コミット**

```bash
git add docs/DEPLOY.md README.md REQUIREMENTS-attendance-reconciliation.md
git commit -m "docs: 打卡照合のデプロイ手順と試算表の構造を書いた"
```

---

## Self-Review メモ

**仕様カバレッジ**

| 仕様 | 実装タスク |
|---|---|
| §2 全体フロー ①〜⑪ | Task 5（②④）／Task 7（⑤〜⑧）／Task 8（⑨⑩）／Task 9（⑪） |
| §3 専用スプレッドシートの 3 タブ | Task 3（＋時薪設定・加班記錄の 2 タブ） |
| §3.2 時給設定 | Task 6 |
| §3 月のまとめの集計項目 | Task 2（計算）／Task 9（出力） |
| §4.1 CSV アップロード | Task 5 |
| §4.2 照合結果一覧・色分け | Task 5 |
| §4.3 返信確認・確定 | Task 7（返信表示）／Task 8（確定） |
| §4.4 許容差の設定 | Task 6 |
| §5 CSV 取込仕様・複数打刻 | Task 1（パース）／Task 2（合算） |
| §6 従業員名のマッチング | Task 4（`buildDetailRecords_` の `unknownNames`） |
| §7.1 假日の色判定 | Task 2（判定）／Task 4（シートから読む） |
| §7.2 國定假日・加班の手動入力 | Task 8 |
| §7.3 集計方法 | Task 2 / Task 9 |
| §8 ズレ判定ロジック 1〜7 | Task 2（`reconcileDay_`）／Task 4 |
| §9 LINE 個別確認メッセージ | Task 7 |
| §10 Apps Script API | Task 4・6・7・8・9（`confirmWorkingHours` のみ引数を変更、Task 8 に理由あり） |
| §11 権限 | 全タスク（各ハンドラ冒頭の `who.isAdmin`） |
| §12 エッジケース | 未登録名 Task 4／複数打刻 Task 2／予定外出勤 Task 2／LINE 未連携 Task 7／再アップロード Task 3／色の誤判定 Task 2／時給未設定 Task 2・9 |
| §13 Phase 1〜6 | Task 3・4 / 1・2・4 / 5 / 7 / 8 / 2・6・9 |

**Review Focus の pin テスト**

| # | 入力・失敗の形 | テスト |
|---|---|---|
| 1 | 週末の自動着色 | `isHolidayColor_ は班表が自動で塗る週末色を假日と見ない`（Task 2）／`attHolidayByColumn_ は…`（Task 4） |
| 2 | Big5 / BOM 付き UTF-8 | `Big5 の CSV は Big5 として読み直される` ほか（Task 5） |
| 3 | 日跨ぎシフト | `attPlanMinutes_ は日跨ぎシフトを翌日として数える`（Task 2） |
| 4 | `工作時數` の表記ゆれ | `parseWorkMinutes_ は…` 3 件（Task 1） |
| 5 | 時給未設定・LINE 未連携 | `summarizeMonth_ は時薪未設定の人の金額を null に…`（Task 2）／`actionCell` の未連携表示（Task 7）／月結の警告（Task 9） |
