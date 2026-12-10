/**
 * Ming Ramen Bar - 排班意願申請 API
 * -----------------------------------------------------------
 * 這支 Apps Script 綁定員工排班試算表（從試算表的「擴充功能 > Apps Script」
 * 建立），提供前端 (frontend/) 讀取/寫入班表資料的 Web App API。
 *
 * 身分驗證：Google Identity Services 的 ID Token（前端登入後取得），
 * 後端以 tokeninfo 端點驗證簽章/有效期/aud，再用 Email 反查員工姓名。
 * 所有寫入一律使用「驗證後反查出來的身分」，不接受前端傳來的姓名。
 *
 * 設定步驟（部署前，三個函式都要各跑一次）：
 * 1. 在試算表開啟 Extensions > Apps Script，貼上這份程式碼（取代預設內容）。
 * 2. 執行 setupNewSpreadsheet()：建立本月與下個月的排班分頁。
 *    接著執行 installMonthSheetTrigger() 一次，之後每週一會自動補分頁
 *    （漏掉這一步，月底就會變成「下個月的分頁不存在，員工選不到」）。
 * 3. 執行 setupProperties()：寫入下列三個 Script Properties
 *    （漏跑這一步的話，所有 API 都會回 server_missing_client_id）：
 *    - API_TOKEN        簡易共享密鑰（擋隨機亂打）
 *    - GOOGLE_CLIENT_ID Google Cloud Console 建立的網頁用戶端 ID
 *    - ADMIN_EMAILS     管理員 Email，逗號分隔
 *    - JOIN_CODE        綁定碼：員工第一次用 LINE 綁定姓名時要輸入的暗號
 *                       （沒設定的話，綁定一律被拒絕）
 * 4. 部署 > 新增部署作業 > 類型選「網頁應用程式」：
 *    - 執行身分：我 (你的帳號)
 *    - 誰可以存取：任何人 (Anyone) — 身分驗證由 ID Token 負責
 * 5. 把網址與 API_TOKEN、GOOGLE_CLIENT_ID 填進 frontend/js/config.js。
 * 6.（選用）要用 LINE 催繳提醒的話，再執行一次 setupLineReminder()，
 *    然後依 docs/LINE-REMINDER.md 設定 LINE 頻道與 Webhook。
 */

/**
 * 留空 = 使用「這支指令碼所綁定的那個試算表」(container-bound)。
 * 在新試算表裡用「擴充功能 > Apps Script」開啟的話，留空即可，
 * 不需要填 ID。只有在獨立 (standalone) 指令碼想指定外部試算表時才填。
 */
const SPREADSHEET_ID = '';

const STAFF_START_ROW = 3;   // 員工資料從第 3 列開始
const ROLE_COL = 1;          // A 欄 = 職稱
const NAME_COL = 2;          // B 欄 = 姓名
const EMAIL_COL = 3;         // C 欄 = Email（首次登入綁定後寫入）
const MAX_STAFF_ROWS = 200;  // 讀取員工名單時的保險上限

const SHEET_NAME_RE = /排班班表\s*$/;
const TOKENINFO_URL = 'https://oauth2.googleapis.com/tokeninfo?id_token=';

/**
 * この Code.gs の版。`?action=ping` が返すので、貼り直し＋デプロイが
 * 実際に反映されたかを外から確かめられる（保存しただけでは /exec は
 * 変わらないので、毎回これで確認できるようにしておく）。
 * Code.gs を更新するときは、この値も一緒に上げること。
 */
const CODE_VERSION = '2026-12-10 daily-hours-api';

/* ============================================================
 * Script Properties
 * ========================================================== */

function props_() { return PropertiesService.getScriptProperties(); }

/**
 * 執行一次即可：設定共享密鑰、OAuth 用戶端 ID、管理員名單。
 *
 * 目前只登記了店主一位管理員。之後要加排班管理者（或換 token）時，
 * 直接在「專案設定 > 指令碼屬性」修改即可，不需要重新部署程式碼。
 */
function setupProperties() {
  const values = {
    // 跟 frontend/js/config.js 的 API_TOKEN 必須完全一致
    // （這組本來就會隨 config.js 送到瀏覽器，不算祕密）
    API_TOKEN: 'ming-ramen-wappIHGbTNhHPF8BgToxVz-G',

    // 跟 frontend/js/config.js 的 GOOGLE_CLIENT_ID 必須完全一致
    GOOGLE_CLIENT_ID: '210207629281-288kjvq3qes9651a3udsnojnicqc00f7.apps.googleusercontent.com',

    // ⚠ 管理員 Email 不寫在這裡：這個 repo 是公開的，寫進來會被拿去發垃圾信。
    // 請直接在「專案設定 > 指令碼屬性」新增 ADMIN_EMAILS，
    // 多位管理員用逗號分隔：owner@gmail.com,manager@gmail.com
    ADMIN_EMAILS: 'PASTE_ADMIN_EMAILS_IN_SCRIPT_PROPERTIES',

    // ⚠ 綁定碼も同じ理由（この repo は公開）でここには書かない。
    // 員工が LINE で初めて姓名を綁定するときに入力する暗号。新人には
    // 店長が口頭／個別のメッセージで伝える。
    // 「專案設定 > 指令碼屬性」で JOIN_CODE を追加すること。
    // ⚠ 値は店側で決める。この repo は公開なので、ここにも手順書にも
    //    具体例は載せない（例として書いた文字列は真っ先に試されるため）。
    // 未設定なら綁定そのものを拒否する（誰でも姓名を名乗れる状態に戻さないため）。
    JOIN_CODE: 'PASTE_JOIN_CODE_IN_SCRIPT_PROPERTIES',

    // ⚠ 日報連携（taipei-salesreport → action=getDailyHours）の鍵。
    // これも repo には書かない。「專案設定 > 指令碼屬性」で
    // DAILY_HOURS_API_KEY を追加し、向こうの同名の Secret と同じ値を入れる。
    // 値は長い乱数にすること（この 1 本は ID Token を見ないので、鍵だけが門）。
    // 未設定なら getDailyHours は一律 unauthorized（fail-closed）。
    DAILY_HOURS_API_KEY: 'PASTE_DAILY_HOURS_API_KEY_IN_SCRIPT_PROPERTIES',
  };

  // PASTE_ 開頭的預留值不寫入，避免覆蓋掉已經設好的實際值
  const out = {};
  Object.keys(values).forEach(function (k) {
    if (String(values[k]).indexOf('PASTE_') !== 0) out[k] = values[k];
  });
  props_().setProperties(out, false);

  const skipped = Object.keys(values).filter(function (k) { return !(k in out); });
  const msg = '已寫入：' + Object.keys(out).join('、') +
    (skipped.length ? '\n略過（請手動在指令碼屬性設定）：' + skipped.join('、') : '') +
    '\n目前 ADMIN_EMAILS = ' + (props_().getProperty('ADMIN_EMAILS') || '（未設定！）');
  Logger.log(msg);
  return msg;
}

function getToken_() { return props_().getProperty('API_TOKEN') || ''; }
function getClientId_() { return (props_().getProperty('GOOGLE_CLIENT_ID') || '').trim(); }
function joinCode_() { return (props_().getProperty('JOIN_CODE') || '').trim(); }

/** 綁定碼の間違いを何回まで許すか、と締め出す長さ */
const JOIN_FAIL_LIMIT = 5;
const JOIN_FAIL_WINDOW_SEC = 900;   // 15 分

/**
 * 綁定碼の正規化。口頭やメッセージで伝わる前提なので、前後の空白・
 * 途中の空白・ハイフン・大小文字の違いは吸収する。
 */
function normJoinCode_(s) {
  return String(s == null ? '' : s).replace(/[\s\-_]+/g, '').toUpperCase();
}

/**
 * 綁定碼の照合。
 *
 * API_TOKEN（checkSharedToken_）とは逆に、**未設定なら通さない**。
 * 設定を忘れた瞬間に「誰でも他人の姓名を名乗れる」状態へ戻ってしまうため、
 * ここだけは fail-closed にしてある。
 */
function checkJoinCode_(provided) {
  const raw = joinCode_();
  if (!isSet_(raw)) return false;
  const expected = normJoinCode_(raw);
  const given = normJoinCode_(provided);
  if (!expected || !given) return false;
  return given === expected;
}

/**
 * 綁定碼の失敗を数えるための鍵。相手ごと（LINE userId / Email）に数える。
 * 生の userId をキャッシュのキーに置かないようハッシュにしている。
 */
function joinFailKey_(who) {
  const id = String((who && (who.lineUserId || who.email)) || 'unknown');
  return 'joinfail_' + Utilities.base64EncodeWebSafe(
    Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, id)
  );
}

/** 残り試行回数。0 なら締め出し中 */
function joinAttemptsLeft_(who) {
  const n = Number(CacheService.getScriptCache().get(joinFailKey_(who)) || 0);
  return Math.max(0, JOIN_FAIL_LIMIT - n);
}

/**
 * 失敗を 1 つ数える。短い暗号を総当たりされないための歯止め。
 * CacheService なので、連打をやめれば時間で自然に解ける。
 */
function countJoinFailure_(who) {
  const cache = CacheService.getScriptCache();
  const key = joinFailKey_(who);
  const n = Number(cache.get(key) || 0) + 1;
  cache.put(key, String(n), JOIN_FAIL_WINDOW_SEC);
  return n;
}

function getAdminEmails_() {
  const raw = props_().getProperty('ADMIN_EMAILS') || '';
  return raw.split(/[,;\s]+/).map(function (s) { return normEmail_(s); }).filter(Boolean);
}

function normEmail_(s) { return String(s == null ? '' : s).trim().toLowerCase(); }

/* ============================================================
 * 共用工具
 * ========================================================== */

function jsonOut_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function toROC_(year) { return year - 1911; }

function parseISO_(s) {
  const parts = String(s).split('-').map(Number);
  return new Date(parts[0], parts[1] - 1, parts[2]);
}

function pad2_(n) { return n < 10 ? '0' + n : '' + n; }

/**
 * 同一次執行內重複用同一個 Spreadsheet 物件。
 * SPREADSHEET_ID 留空時用綁定的試算表（container-bound script）。
 */
let __ss = null;
function ss_() {
  if (!__ss) {
    __ss = SPREADSHEET_ID
      ? SpreadsheetApp.openById(SPREADSHEET_ID)
      : SpreadsheetApp.getActiveSpreadsheet();
    if (!__ss) throw new Error('找不到試算表：請確認這支指令碼是從試算表的「擴充功能 > Apps Script」建立的，或填上 SPREADSHEET_ID。');
  }
  return __ss;
}

/** 依 (年, 月) 找出該月的排班分頁，找不到回傳 null */
const __sheetCache = {};
function monthSheet_(year, month) {
  const cacheKey = year + '-' + month;
  if (cacheKey in __sheetCache) return __sheetCache[cacheKey];

  const candidateNames = [
    month + '月排班班表',
    toROC_(year) + '/' + month + '月排班班表',
  ];
  let sheet = null;
  for (let i = 0; i < candidateNames.length; i++) {
    const sh = ss_().getSheetByName(candidateNames[i]);
    if (sh) { sheet = sh; break; }
  }
  __sheetCache[cacheKey] = sheet;
  return sheet;
}

/**
 * 第 1 列（日期標題）をそのまま返す。同一次執行内では 1 回だけ読む。
 * **日付欄の位置を決めるのはこの 1 行目だけ**（理由は monthDayColumnMap_）。
 */
const __headerCache = {};
function headerRow_(sheet) {
  const name = sheet.getName();
  if (!(name in __headerCache)) {
    __headerCache[name] = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  }
  return __headerCache[name];
}

/** 第 1 列を書き換えたら快取を捨てる（捨て忘れると古い対応で読み書きする） */
function invalidateHeader_(sheet) {
  delete __headerCache[sheet.getName()];
}

/** 在第 1 列的日期標題找出某一天所在的欄，找不到回傳 -1 */
function dayColumn_(sheet, day) {
  const headerRow = headerRow_(sheet);
  for (let i = 0; i < headerRow.length; i++) {
    if (Number(headerRow[i]) === day) return i + 1;
  }
  return -1;
}

/**
 * 第 1 列の日付標題から「日 → 欄」の対応を作る。戻り値は { cols, problems }。
 *
 * **位置（EMAIL_COL + 日）では決めないこと。** 分頁に欄を 1 本挿すだけで
 * 全部ずれる。読み書き（dayColumn_ / locateDate_）はもともと 1 行目を見て
 * いるので、見出しのラベルと色だけを位置で決め打ちすると、両者が食い違った
 * ことに誰も気づけない —— 2026-12 に、手で足した「11/30」の欄のぶん右へ
 * ずれていた分頁の 1 行目を位置で振り直し、全員の希望が 1 日ずれた欄として
 * 読み書きされる事故が起きた。日付欄の位置はここだけが決める。
 *
 * 欠けた日・重複した日は**黙って直さない**（振り直すことが事故の原因だった）。
 * 理由を problems に入れて返し、whichSpreadsheet() と觸發器のログが名指しで言う。
 */
function monthDayColumnMap_(headerRow, daysInMonth) {
  const cols = {};
  const duplicated = [];
  for (let i = 0; i < headerRow.length; i++) {
    const day = Number(headerRow[i]);
    // 日付に読めない標題（跨月の鏡像欄「12/1」・空欄・日付オブジェクト）は欄にしない
    if (!Number.isInteger(day) || day < 1 || day > daysInMonth) continue;
    if (cols[day]) {
      if (duplicated.indexOf(day) === -1) duplicated.push(day);
      continue;                       // dayColumn_ と同じく一番左の欄を使う
    }
    cols[day] = i + 1;
  }

  const missing = [];
  for (let day = 1; day <= daysInMonth; day++) if (!cols[day]) missing.push(day);

  const problems = [];
  if (missing.length) {
    problems.push('第 1 列缺少日期 ' + missing.join('、')
      + '（那幾天會找不到欄位，請把標題補回原本的欄）');
  }
  if (duplicated.length) {
    problems.push('第 1 列有重複的日期 ' + duplicated.join('、')
      + '（只會用最左邊那一欄，請清掉多出來的標題）');
  }
  return { cols: cols, problems: problems };
}

/** 分頁の 1 行目から「日 → 欄」を引く */
function sheetDayColumnMap_(sheet, daysInMonth) {
  return monthDayColumnMap_(headerRow_(sheet), daysInMonth);
}

/** 依日期字串 (YYYY-MM-DD) 找到對應分頁與欄位 */
function locateDate_(dateStr) {
  const d = parseISO_(dateStr);
  if (isNaN(d.getTime())) return null;

  const sheet = monthSheet_(d.getFullYear(), d.getMonth() + 1);
  if (!sheet) return null;

  const col = dayColumn_(sheet, d.getDate());
  if (col === -1) return null;
  return { sheet: sheet, col: col };
}

/**
 * 讀取某分頁的員工名單（職稱、姓名、Email、所在列）
 * 一次讀 A:C 整塊，遇到第一個空白姓名即停止。
 * 同一次執行內對同一分頁只讀一次（一週 7 天多半落在同一個分頁）。
 */
const __rosterCache = {};
function getRoster_(sheet) {
  const cacheKey = sheet.getName();
  if (cacheKey in __rosterCache) return __rosterCache[cacheKey];
  const roster = readRoster_(sheet);
  __rosterCache[cacheKey] = roster;
  return roster;
}

/** 寫入 Email 後讓快取失效 */
function invalidateRoster_(sheet) {
  delete __rosterCache[sheet.getName()];
}

function readRoster_(sheet) {
  const lastRow = Math.min(sheet.getLastRow(), STAFF_START_ROW + MAX_STAFF_ROWS - 1);
  if (lastRow < STAFF_START_ROW) return [];

  const rows = sheet
    .getRange(STAFF_START_ROW, ROLE_COL, lastRow - STAFF_START_ROW + 1, EMAIL_COL)
    .getValues();

  const roster = [];
  for (let i = 0; i < rows.length; i++) {
    const name = String(rows[i][NAME_COL - 1] || '').trim();
    if (!name) break;
    roster.push({
      row: STAFF_START_ROW + i,
      role: String(rows[i][ROLE_COL - 1] || '').trim(),
      name: name,
      email: normEmail_(rows[i][EMAIL_COL - 1]),
    });
  }
  return roster;
}

/** 所有「○月排班班表」分頁 */
function allMonthSheets_() {
  return ss_().getSheets().filter(function (sh) { return SHEET_NAME_RE.test(sh.getName()); });
}

/**
 * 排班分頁から「選べる月」を 'YYYY-MM' の新しい順で作る。
 * 員工頁の工時試算の月プルダウン用。
 *
 * 分頁名は「9月排班班表」と「115/9月排班班表」の 2 通りある
 * （monthSheet_ が両方を探しに行く）。年が書いていないほうは
 * 今年のものとして扱う —— 年を省いて運用している店には
 * 1 年ぶんしか無いという前提で、monthSheet_ の探索順とも揃う。
 */
function availableMonths_() {
  const seen = {};
  allMonthSheets_().forEach(function (sh) {
    const ym = parseMonthSheetName_(sh.getName());
    if (ym) seen[ym.year + '-' + pad2_(ym.month)] = true;
  });
  return Object.keys(seen).sort().reverse();
}

/**
 * 分頁名を {year, month} に解く。排班分頁でなければ null。
 * 年が書いていないほう（「9月排班班表」）は今年として扱う
 * —— availableMonths_ / monthSheet_ の探索順と揃えた前提。
 */
function parseMonthSheetName_(name) {
  const m = String(name).match(/^(?:(\d{2,3})\s*\/\s*)?(\d{1,2})\s*月排班班表\s*$/);
  if (!m) return null;
  const month = Number(m[2]);
  if (month < 1 || month > 12) return null;
  return {
    year: m[1] ? Number(m[1]) + 1911 : new Date().getFullYear(),
    month: month,
  };
}

/** 員工名單的「主分頁」：優先用本月，否則用第一個有資料的排班分頁 */
function rosterSheet_() {
  const now = new Date();
  const current = monthSheet_(now.getFullYear(), now.getMonth() + 1);
  if (current) return current;

  const sheets = allMonthSheets_();
  for (let i = 0; i < sheets.length; i++) {
    const firstName = String(sheets[i].getRange(STAFF_START_ROW, NAME_COL).getValue() || '').trim();
    if (firstName) return sheets[i];
  }
  return sheets.length ? sheets[0] : null;
}

/* ============================================================
 * 新試算表初始化（只在建立新試算表時跑一次）
 * ========================================================== */

/**
 * 建立月份分頁時要寫入的員工名單。[職稱, 姓名]
 * 執行 setupNewSpreadsheet() 前請先改成實際的名單；之後要增減人員，
 * 直接在試算表上編輯 A/B 欄即可，不用再動這段。
 */
const SETUP_STAFF = [
  ['正職', '山田太郎 TARO'],
  ['內場組長', '張小龍'],
  ['PT', '陳小芳'],
  ['PT', '林小美'],
  ['PT', '黃小強'],
  ['PT', '李小華'],
  ['PT', '小玉'],
  ['PT', '美心'],
  ['PT', '小雨'],
  ['PT', '阿明'],
  ['', 'Alex'],
];

/**
 * 建立新月份分頁時要寫入的名單。
 *
 * **優先沿用現有分頁的名單（連 C 欄 Email 一起帶過去）**，
 * 只有在一個排班分頁都還沒有時，才退回用上面的 SETUP_STAFF。
 *
 * 這件事很重要：人員異動是直接改試算表，不會回頭改 SETUP_STAFF。
 * 如果新分頁一律從 SETUP_STAFF 生成，下個月名單就會倒退回舊的，
 * 而且 Email 欄被清空 —— 全體員工會突然變成「尚未綁定」。
 */
function rosterForNewSheet_() {
  const sources = [monthSheet_(new Date().getFullYear(), new Date().getMonth() + 1)]
    .concat(monthSheetsNewestFirst_());

  for (let i = 0; i < sources.length; i++) {
    if (!sources[i]) continue;
    const roster = getRoster_(sources[i]);
    if (roster.length) {
      return roster.map(function (p) { return [p.role, p.name, p.email]; });
    }
  }
  return SETUP_STAFF.map(function (r) { return [r[0], r[1], '']; });
}

/**
 * 排班分頁を「新しい月が先」に並べる。
 *
 * rosterSheet_ の fallback は「分頁の並び順で最初に見つかった分頁」なので、
 * 本月分頁がまだ無い瞬間（月初や自動生成の取りこぼし）に走ると 1月の
 * 古い名簿と Email をコピーしてしまい、全員が「尚未綁定」に戻る。
 * 新しい分頁を作るときは必ず**最新の**名簿を種にしたいので、こちらを使う。
 */
function monthSheetsNewestFirst_() {
  return allMonthSheets_()
    .map(function (sh) {
      const ym = parseMonthSheetName_(sh.getName());
      return { sheet: sh, key: ym ? ym.year * 100 + ym.month : -1 };
    })
    .sort(function (a, b) { return b.key - a.key; })
    .map(function (x) { return x.sheet; });
}

const DOW_ZH_GS = ['日', '一', '二', '三', '四', '五', '六'];

// 分頁の色（当月の日付欄ぶん）。跨月の鏡像欄（ensureMonthSheetOverflow_）の
// 見出しも、同じ WEEKEND_HEADER_BG / HEADER_BG を使う（鏡像だけの特別な色は無い）。
const HEADER_BG = '#f0ece1';     // 1〜2 列目（見出しと星期）

// 見出し（1・2 行目＝日付と星期）だけの土日・祝日の色（店長の指定）。
// データ行（3 行目以降）は白のまま・無色にする（ここは色を付けない）。
const WEEKEND_HEADER_BG = '#e06666';
const WEEKEND_HEADER_FONT = '#000000';

// 台湾の國定假日（放假日）。**外部サービスは読まない**（組み込みの表）。
//
// なぜ表なのか（2026-12-05 に方針変更）：以前は Google の公開祝日日曆
// `en.taiwan.official#holiday@...` を CalendarApp で読んでいたが、本番の
// 帳號では getCalendarById が **null**（例外ではない＝権限ではなく
// 「見えない」）を返して祝日が丸ごと落ちた。公開日曆の ID の綴りは
// Google 側の都合で変わるし、CalendarApp は帳號が購読していない日曆を
// 見られないことがある。年 20 日ほどの決まった日付のために、黙って
// 落ちる外部依存を抱える価値はない。表なら必ず同じ結果になり、
// **補班日**（下の表）も書ける —— 日曆には入らない情報なので、
// これは外部依存では原理的に扱えなかった。
//
// 出典：行政院人事行政總處「政府行政機關辦公日曆表」。
// 週末に当たった祝日の**補假**（振替休）も入れる。ただの土日は入れない
// （土日は曜日で赤くなる）。翌年ぶんは毎年 6〜7 月頃に公告されるので、
// 出たら年を 1 つ足す（tests/apps-script-pure.test.cjs の
// 「祝日表の中身」にも足すと入れ忘れに気づける）。
const TW_HOLIDAYS_BY_YEAR = {
  // 115 年。補班なし
  2026: [
    '2026-01-01',                                           // 開國紀念日（四）
    '2026-02-15', '2026-02-16', '2026-02-17', '2026-02-18',  // 小年夜・除夕・初一・初二
    '2026-02-19', '2026-02-20',                              // 初三・補假
    '2026-02-27', '2026-02-28',                              // 和平紀念日（土）＋前日補假
    '2026-04-03', '2026-04-04', '2026-04-05', '2026-04-06',  // 兒童節・清明節とその補假
    '2026-05-01',                                            // 勞動節（五）
    '2026-06-19',                                            // 端午節（五）
    '2026-09-25',                                            // 中秋節（五）
    '2026-09-28',                                            // 教師節（一）
    '2026-10-09', '2026-10-10',                              // 國慶日（土）＋前日補假
    '2026-10-25', '2026-10-26',                              // 光復節（日）＋翌日補假
    '2026-12-25',                                            // 行憲紀念日（五）
  ],
  // 116 年。補班なし
  2027: [
    '2027-01-01',                                            // 開國紀念日（五）
    '2027-02-04', '2027-02-05', '2027-02-06', '2027-02-07',  // 小年夜・除夕・初一・初二
    '2027-02-08', '2027-02-09', '2027-02-10',                // 初三・補假・補假
    '2027-02-28', '2027-03-01',                              // 和平紀念日（日）＋翌日補假
    '2027-04-04', '2027-04-05', '2027-04-06',                // 兒童節・清明節＋補假
    '2027-04-30', '2027-05-01',                              // 勞動節（土）＋前日補假
    '2027-06-09',                                            // 端午節（三）
    '2027-09-15',                                            // 中秋節（三）
    '2027-09-28',                                            // 教師節（二）
    '2027-10-10', '2027-10-11',                              // 國慶日（日）＋翌日補假
    '2027-10-25',                                            // 光復節（一）
    '2027-12-24', '2027-12-25',                              // 行憲紀念日（土）＋前日補假
    '2027-12-31',                                            // 翌年元旦（土）の前日補假
  ],
};

// 補班日（振替出勤の土曜）。ここに入れた日は**土曜でも赤くしない**。
// 2025 年下半期の法改正で「補假はするが補班はしない」運用になったので
// 2026・2027 は 1 日も無い。制度が戻ったら年ごとに足す。
const TW_MAKEUP_WORKDAYS_BY_YEAR = {
  2026: [],
  2027: [],
};

/**
 * 表に入っている日付のうち [start, end) に入るものを
 * { 'YYYY-MM-DD': true } に畳む。
 *
 * 範囲で絞るのは、色を塗る側は月内の日しか引かないので実害が無い一方、
 * whichSpreadsheet() の「本月 N 天」が年間の件数になってしまい、
 * 確認の役に立たなくなるため。
 */
function twDateSet_(byYear, years, start, end) {
  const set = {};
  const lo = start.getTime();
  const hi = end.getTime();
  years.forEach(function (y) {
    (byYear[y] || []).forEach(function (iso) {
      const t = parseISO_(iso).getTime();
      if (t >= lo && t < hi) set[iso] = true;
    });
  });
  return set;
}

/** [start, end) に掛かる年（跨年の範囲でも両方返す） */
function twYearsInRange_(start, end) {
  const years = [];
  const last = new Date(end.getTime() - 1).getFullYear();
  for (let y = start.getFullYear(); y <= last; y++) years.push(y);
  return years;
}

/**
 * [start, end) の祝日を読む。戻り値は { set, error }。
 *
 * **失敗が「成功」に見えないように、理由を呼び出し側へ返す**のがここの要点。
 * 外部サービスを読まなくなったので、残る失敗は「その年を表に足し忘れた」
 * だけ。握り潰すと「土日だけ赤い班表」が正常な結果と区別できなくなる。
 * 色を塗る側（refreshHeaderWeekendHolidayColors_）は error でも続行するが、
 * whichSpreadsheet() はこの error を表示して「表に無い」と言う。
 */
function taiwanHolidayRead_(start, end) {
  const years = twYearsInRange_(start, end);
  const missing = years.filter(function (y) { return !TW_HOLIDAYS_BY_YEAR[y]; });
  return {
    set: twDateSet_(TW_HOLIDAYS_BY_YEAR, years, start, end),
    error: missing.length
      ? '國定假日表に ' + missing.join('、') + ' 年が無い（標題は週末だけ紅くなる）。'
        + 'apps-script/Code.gs の TW_HOLIDAYS_BY_YEAR に'
        + '人事行政總處「政府行政機關辦公日曆表」の放假日を足してください'
      : '',
  };
}

/** [start, end) の範囲にある台湾の祝日を 'YYYY-MM-DD'（isoDate_ と同じ形式）の集合で返す */
function taiwanHolidaySet_(start, end) {
  const r = taiwanHolidayRead_(start, end);
  if (r.error) Logger.log('祝日表が足りない（見出しは土日のみ赤くなる）：' + r.error);
  return r.set;
}

/** [start, end) の範囲にある補班日（赤くしない土日）を集合で返す */
function taiwanMakeupWorkdaySet_(start, end) {
  return twDateSet_(TW_MAKEUP_WORKDAYS_BY_YEAR, twYearsInRange_(start, end), start, end);
}

/**
 * その日の見出しを赤くするか。土日・祝日は赤、ただし補班日は赤くしない
 * （振替出勤なので普通の勤務日）。
 */
function twHeaderIsRed_(d, holidaySet, makeupSet) {
  const iso = isoDate_(d);
  if (makeupSet[iso]) return false;
  return d.getDay() === 0 || d.getDay() === 6 || !!holidaySet[iso];
}

/**
 * 祝日表が「今年」と「来年」を持っているかを調べる（whichSpreadsheet() 用）。
 * 戻り値は { ok, count, error }。count は今月の祝日の数。
 *
 * 来年も見るのは、年末に翌月の分頁ができる（ensureUpcomingMonthSheets が
 * 「下個月」も揃える）ため。12 月に来年ぶんが無いと、1 月の分頁が
 * 土日だけ赤い状態で作られる。
 */
function holidayTableStatus_() {
  const now = new Date();
  const y = now.getFullYear();
  const m = now.getMonth();            // 0 始まり
  const thisMonth = taiwanHolidayRead_(new Date(y, m, 1), new Date(y, m + 1, 1));
  const span = taiwanHolidayRead_(new Date(y, 0, 1), new Date(y + 2, 0, 1));
  return {
    ok: !span.error,
    count: Object.keys(thisMonth.set).length,
    error: span.error,
  };
}

/**
 * 見出し（2 行目＝星期）を (year, month) で書き直す。
 *
 * なぜ要るか：星期ラベルは createMonthSheet_ が分頁を作るときに一度だけ
 * 書く。分頁名「12月排班班表」には年が入らず、parseMonthSheetName_ /
 * monthSheet_ は年の無い名前を**今年**として扱うので、年を越すと去年の
 * 12月の分頁がそのまま今年の 12月として使われる。色（下の関数）は毎週
 * その年で塗り直されるのに、ラベルだけ去年のまま残る——これが
 * 「五・六が赤い（本当は六・日）」のように 1 日ずれて見える原因だった
 * （2025/12/1=月、2026/12/1=火）。ラベルと色は必ず同じ (year, month)
 * から出すこと。呼ぶのは refreshMonthHeader_ 経由で。
 *
 * **1 行目（日付）は絶対に書き換えない。** 以前はここで 1..月末を D 欄起点で
 * 置き直していたが、それが日付欄の位置を勝手に動かしてデータと食い違わせる
 * 事故になった（monthDayColumnMap_ の説明）。書く欄は dayCols に従う。
 */
function refreshHeaderDowLabels_(sheet, year, month, dayCols) {
  const daysInMonth = new Date(year, month, 0).getDate();
  if (!dayCols) dayCols = sheetDayColumnMap_(sheet, daysInMonth).cols;

  // 連続した欄はまとめて 1 回で書く（普通の分頁は全部ひと続きになる）。
  let run = null;
  function flushRun() {
    if (!run) return;
    sheet.getRange(2, run.col, 1, run.names.length).setValues([run.names]);
    run = null;
  }
  for (let day = 1; day <= daysInMonth; day++) {
    const col = dayCols[day];
    if (!col) continue;               // 1 行目に無い日は埋めない（報告に回す）
    const name = DOW_ZH_GS[new Date(year, month - 1, day).getDay()];
    if (run && col === run.col + run.names.length) { run.names.push(name); continue; }
    flushRun();
    run = { col: col, names: [name] };
  }
  flushRun();
}

/**
 * 見出し（1・2 行目）の星期ラベルと土日・祝日の色を、まとめて
 * 同じ (year, month) で揃える。既存の分頁に対して毎週呼ぶ入口。
 * 1 行目の日付標題がおかしいときは**直さずに**理由を返す（呼び出し側が言う）。
 */
function refreshMonthHeader_(sheet, year, month) {
  const daysInMonth = new Date(year, month, 0).getDate();
  const map = sheetDayColumnMap_(sheet, daysInMonth);
  refreshHeaderDowLabels_(sheet, year, month, map.cols);
  refreshHeaderWeekendHolidayColors_(sheet, year, month, map.cols);
  return map.problems;
}

/** 見出し（1・2 行目）の土日・祝日の列を WEEKEND_HEADER_BG に、他を HEADER_BG に塗り直す */
function refreshHeaderWeekendHolidayColors_(sheet, year, month, dayCols) {
  const daysInMonth = new Date(year, month, 0).getDate();
  if (!dayCols) dayCols = sheetDayColumnMap_(sheet, daysInMonth).cols;
  const monthStart = new Date(year, month - 1, 1);
  const monthEnd = new Date(year, month, 1);
  const holidaySet = taiwanHolidaySet_(monthStart, monthEnd);
  const makeupSet = taiwanMakeupWorkdaySet_(monthStart, monthEnd);

  for (let day = 1; day <= daysInMonth; day++) {
    const col = dayCols[day];
    if (!col) continue;               // 1 行目に無い日は塗らない（報告に回す）
    const d = new Date(year, month - 1, day);
    const isRed = twHeaderIsRed_(d, holidaySet, makeupSet);
    const range = sheet.getRange(1, col, 2, 1);
    if (isRed) {
      range.setBackground(WEEKEND_HEADER_BG).setFontColor(WEEKEND_HEADER_FONT);
    } else {
      range.setBackground(HEADER_BG).setFontColor(null);
    }
  }
}

// 旧バージョンが週末に塗っていた色（移行用。他の用途の色は絶対に触らない）
const OLD_SUNDAY_BG_ = '#fdeaea';
const OLD_SATURDAY_BG_ = '#eaf1fb';

/**
 * データ行（3 行目以降）の日付欄のうち、**旧バージョンが週末に塗った
 * #fdeaea・#eaf1fb そのもの**だけを白に戻す。店長が確定チェック用に
 * 手動で塗った黄色・緑などは色が違うので一切触らない。
 *
 * 觸發器からは呼ばない（一度だけ手動で実行する移行処理）。セルごとに
 * 色を見てから消すか決めるので、.setBackground(null) を範囲に一括で
 * かけるより遅いが、他の色を巻き込んで消す事故を避けられる。
 */
function clearOldWeekendBg_(sheet, year, month) {
  const daysInMonth = new Date(year, month, 0).getDate();
  const roster = getRoster_(sheet);
  if (!roster.length) return 0;  // 0 を返す（undefined だと manualClearOldWeekendBg のログが「undefined 個」になる）
  const lastRow = STAFF_START_ROW + roster.length - 1;
  const numRows = lastRow - STAFF_START_ROW + 1;

  // 掃除する範囲も 1 行目から引く（D 欄起点と決め打ちすると、欄が 1 本
  // 挿されている分頁では隣の欄まで巻き込む）。
  const cols = sheetDayColumnMap_(sheet, daysInMonth).cols;
  const firstDataCol = cols[1];
  const lastDataCol = cols[daysInMonth];
  if (!firstDataCol || !lastDataCol) return 0;

  const range = sheet.getRange(STAFF_START_ROW, firstDataCol, numRows, lastDataCol - firstDataCol + 1);
  const bgs = range.getBackgrounds();
  let changed = 0;
  const next = bgs.map(function (row) {
    return row.map(function (bg) {
      const hex = String(bg).toLowerCase();
      if (hex === OLD_SUNDAY_BG_ || hex === OLD_SATURDAY_BG_) {
        changed++;
        return null;
      }
      return bg;
    });
  });
  if (changed) range.setBackgrounds(next);
  return changed;
}

/**
 * clearOldWeekendBg_ を手動で実行するための引数なしラッパー
 * （clearOldWeekendBg_ 自体は引数が要るので、Apps Script エディタの
 * 関数選択ドロップダウンから直接は実行できない）。
 *
 * この試算表にある「11月排班班表」以外の排班班表分頁すべてに対して実行する
 * （店長の指定：12月以降・1月以降も含めて全部。11月だけは直前の版本復元の
 * 対象になった分頁なので除外）。何個のセルを戻したかを分頁ごとにログへ出す。
 */
function manualClearOldWeekendBg() {
  allMonthSheets_().forEach(function (sheet) {
    const name = sheet.getName();
    if (/^11月/.test(name)) {
      Logger.log(name + '：スキップ（11月は対象外）');
      return;
    }
    const ym = parseMonthSheetName_(name);
    if (!ym) return;
    const n = clearOldWeekendBg_(sheet, ym.year, ym.month);
    Logger.log(name + '：' + n + ' 個のセルを白に戻した');
  });
}

/**
 * 在目前這個（新的）試算表裡建立「本月」與「下個月」的排班分頁，
 * 版面與既有試算表一致：
 *   第 1 列：A=職稱 B=姓名 C=Email，D 欄之後是日期 1..月底
 *   第 2 列：星期
 *   第 3 列起：員工資料
 *
 * 已存在的同名分頁不會被覆蓋，所以重複執行是安全的。
 * 之後每個月只要再跑一次 addNextMonthSheet() 就會補上新分頁。
 */
function setupNewSpreadsheet() {
  const ss = ss_();
  const now = new Date();
  const created = [];

  [0, 1].forEach(function (offset) {
    const d = new Date(now.getFullYear(), now.getMonth() + offset, 1);
    const name = createMonthSheet_(ss, d.getFullYear(), d.getMonth() + 1);
    if (name) created.push(name);
  });

  // 新試算表預設會有一個空的「工作表1」，沒用到就清掉
  const blank = ss.getSheetByName('工作表1') || ss.getSheetByName('Sheet1');
  if (blank && ss.getSheets().length > 1 && !blank.getRange(1, 1).getValue()) {
    ss.deleteSheet(blank);
  }

  // 本月が週の途中で終わるなら、本月の分頁に翌月ぶんの欄を足す
  const overflow = applyMonthSheetOverflow_([
    { year: now.getFullYear(), month: now.getMonth() + 1 },
  ]);

  const lines = [created.length
    ? '已建立分頁：' + created.join('、')
    : '分頁都已存在，沒有新增任何東西。'];
  if (overflow.length) lines.push('跨月的欄位：' + overflow.join(' / '));

  const msg = lines.join('\n');
  Logger.log(msg);
  return msg;
}

/**
 * 診斷用：確認這支指令碼實際綁在哪一份試算表、有哪些分頁、名單幾個人。
 * 在編輯器選這個函式按執行，然後看「執行紀錄 (Execution log)」。
 */
function monthHeaderProblems_() {
  const out = [];
  allMonthSheets_().forEach(function (sheet) {
    const ym = parseMonthSheetName_(sheet.getName());
    if (!ym) return;
    const daysInMonth = new Date(ym.year, ym.month, 0).getDate();
    sheetDayColumnMap_(sheet, daysInMonth).problems.forEach(function (p) {
      out.push(sheet.getName() + '：' + p);
    });
  });
  return out;
}

function whichSpreadsheet() {
  const ss = ss_();
  const lines = [
    '試算表名稱：' + ss.getName(),
    '擁有者　　：' + (function () {
      try { return ss.getOwner() ? ss.getOwner().getEmail() : '(無法取得)'; }
      catch (err) { return '(無法取得)'; }
    })(),
    '網址　　　：' + ss.getUrl(),
    '所有分頁　：' + ss.getSheets().map(function (s) { return s.getName(); }).join('、'),
  ];

  const monthSheets = allMonthSheets_();
  lines.push('排班分頁　：' + (monthSheets.length
    ? monthSheets.map(function (s) { return s.getName(); }).join('、')
    : '（一個都沒有！請先執行 setupNewSpreadsheet）'));

  // 日付欄の位置は 1 行目で決まる（monthDayColumnMap_）。ここが壊れていると
  // **読み書きが別の日の欄に行く**ので、黙って直さずに必ず名指しで言う。
  const headerProblems = monthHeaderProblems_();
  lines.push('標題列　　：' + (headerProblems.length
    ? '（有問題！）\n　　　　　　‧ ' + headerProblems.join('\n　　　　　　‧ ')
    : '每個分頁的日期都剛好出現一次'));

  lines.push('自動補分頁　：' + (monthSheetTriggerInstalled_()
    ? '已設定（每週一）'
    : '（未設定！請執行 installMonthSheetTrigger）'));

  // 祝日は組み込みの表（TW_HOLIDAYS_BY_YEAR）なので、ここで見るのは
  // 「今年と来年が表に入っているか」。年末に来年ぶんが無いと、1 月の
  // 分頁が土日だけ赤い状態で作られる。
  const hol = holidayTableStatus_();
  lines.push('國定假日　：' + (hol.ok
    ? '表內有今年與明年（本月 ' + hol.count + ' 天）'
    : '（表裡缺年份！標題只會把週末塗紅）' + hol.error));

  const rs = monthSheets.length ? rosterSheet_() : null;
  if (rs) {
    const roster = getRoster_(rs);
    lines.push('名單分頁　：' + rs.getName() + '（' + roster.length + ' 人）');
    lines.push('已綁定帳號：' + (roster.filter(function (p) { return p.email; }).length) + ' 人');
  }

  const p = props_();
  lines.push('--- Script Properties ---');
  lines.push('API_TOKEN　　　 ：' + (p.getProperty('API_TOKEN') ? '已設定' : '（未設定！）'));
  lines.push('GOOGLE_CLIENT_ID：' + (p.getProperty('GOOGLE_CLIENT_ID') ? '已設定' : '（未設定！）'));
  lines.push('ADMIN_EMAILS　　：' + (p.getProperty('ADMIN_EMAILS') || '（未設定！）'));
  // 綁定碼そのものはログに出さない（設定済みかどうか分かれば用は足りる）
  lines.push('JOIN_CODE　　　 ：' + (isSet_(joinCode_()) ? '已設定' : '（未設定！綁定會被拒絕）'));

  const out = lines.join('\n');
  Logger.log(out);
  return out;
}

/**
 * 補建「下個月」的分頁（手動で 1 か月だけ足したいときに使う）。
 * 通常は installMonthSheetTrigger() が入れた週次觸發器が
 * ensureUpcomingMonthSheets() を走らせるので、手で呼ぶ必要はない。
 */
function addNextMonthSheet() {
  const now = new Date();
  const d = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  const name = createMonthSheet_(ss_(), d.getFullYear(), d.getMonth() + 1);

  // 翌月の分頁ができたので、本月の分頁に跨月の欄を足せるようになった
  const overflow = applyMonthSheetOverflow_([
    { year: now.getFullYear(), month: now.getMonth() + 1 },
  ]);

  const lines = [name ? '已建立分頁：' + name : '分頁已存在，未變更。'];
  if (overflow.length) lines.push('跨月的欄位：' + overflow.join(' / '));

  const msg = lines.join('\n');
  Logger.log(msg);
  if (name) notifyMonthSheetCreated_([name]);
  return msg;
}

/* ------------------------------------------------------------
 * 月份分頁の自動生成（週次の時間驅動觸發器）
 * ---------------------------------------------------------- */

const MONTH_SHEET_TRIGGER_HANDLER = 'ensureUpcomingMonthSheets';

/**
 * 「本月」と「下個月」の分頁を揃える。觸發器のハンドラ。
 *
 * createMonthSheet_ は同名分頁があれば null を返して何もしないので、
 * 何度走らせても安全（＝冪等）。週に 1 回まわしておけば、月をまたぐ週が
 * 来たときに「下個月の分頁がまだ無くて従業員がその日を選べない」
 * （API は sheet_or_date_not_found）が起きない。
 */
function ensureUpcomingMonthSheets() {
  const ss = ss_();
  const now = new Date();
  const created = [];
  const months = [];
  const problems = [];   // 1 行目の日付標題の異常（黙って直さず、ここで言う）

  [0, 1].forEach(function (offset) {
    const d = new Date(now.getFullYear(), now.getMonth() + offset, 1);
    const year = d.getFullYear(), month = d.getMonth() + 1;
    const name = createMonthSheet_(ss, year, month);
    if (name) {
      created.push(name);
    } else {
      // 既存の分頁は createMonthSheet_ の中を通らないので、ここで見出しの
      // 星期ラベルと土日・祝日の色を塗り直す（祝日は年によって変わるので
      // 毎週更新する）。
      // データ行の旧・週末色の掃除（clearOldWeekendBg_）はここでは呼ばない：
      // 店長がデータ行に手動で塗る確定チェックの色（黄色・緑など）と同じ
      // 行範囲なので、觸發器で毎週自動実行するのは危険。一度だけ手動で
      // 実行する（Apps Script エディタの関数選択で manualClearOldWeekendBg
      // を選ぶ。clearOldWeekendBg_ 自体は引数が要るので直接は選べない）。
      // 星期ラベル（2 行目）も一緒に書き直す（年の無い分頁名を使い回して
      // いるとラベルだけ去年のまま残る）。1 行目の日付は触らない——
      // 触ると日付欄の位置が動いてデータと食い違う（monthDayColumnMap_）。
      const sheet = monthSheet_(year, month);
      if (sheet) {
        refreshMonthHeader_(sheet, year, month).forEach(function (p) {
          problems.push(sheet.getName() + '：' + p);
        });
      }
    }
    months.push({ year: year, month: month });
  });

  // 跨月の欄は「翌月の分頁が在る」ことが前提なので、分頁を作り終えてから。
  const overflow = applyMonthSheetOverflow_(months);

  const lines = [created.length
    ? '已建立分頁：' + created.join('、')
    : '分頁都已存在，未變更。'];
  if (overflow.length) lines.push('跨月的欄位：' + overflow.join(' / '));
  if (problems.length) lines.push('標題列有問題！' + problems.join(' / '));

  const msg = lines.join('\n');
  Logger.log(msg);
  if (created.length) notifyMonthSheetCreated_(created);
  return msg;
}

/**
 * 指定した月の分頁に跨月の欄を足す。足した分の説明（ログ用）を返す。
 * [{year, month}, ...] を渡す。
 */
function applyMonthSheetOverflow_(months) {
  const out = [];
  months.forEach(function (m) {
    const sheet = monthSheet_(m.year, m.month);
    if (!sheet) return;
    const labels = ensureMonthSheetOverflow_(sheet, m.year, m.month);
    if (labels.length) out.push(sheet.getName() + ' ← ' + labels.join('、'));
  });
  return out;
}

/* ------------------------------------------------------------
 * 跨月の欄（月末が週の途中で終わる月の、翌月ぶんの写し）
 * ---------------------------------------------------------- */

const MIRROR_PROTECT_DESC = '跨月的欄位（下個月分頁的鏡像）';
const MIRROR_FONT = '#666666';   // 鏡像のデータ行の文字色（こちらは背景を付けない）

// 見出し（1〜2 行目）は普通の日と同じ見た目にする（「ここから来月ぶん」の
// 印は付けない・店長の指定）。土日・祝日だけ WEEKEND_HEADER_BG、他は
// HEADER_BG。データ行（3 行目から下）は無色のまま
// （休日の色を続けるとどこまでが鏡像か分からなくなるため）。

/**
 * 月末が週の途中で終わる分頁に、翌月の「日曜まで」の欄を足す。
 *
 * この店の一週間は月〜日。10/31 が土曜だと、その週（10/26〜11/1）の
 * 最後の 11/1 だけが 11月の分頁に飛んでしまい、店長が 10月の分頁を見ても
 * 週が閉じない。そこで 10月の分頁の末尾に 11/1 の欄を足す。
 *
 * **中身は数式で 11月の分頁を写すだけ**（書き込み先は従来どおり 11月の
 * 分頁ひとつ）。値を二か所に書くとズレるし、アプリの読み書きを足さずに
 * 済ませたいので、鏡像にした。
 *
 * ヘッダーは数字ではなく「11/1」という**文字列**にするのが要点：
 *   ・dayColumn_ は Number(ヘッダー) === 日 で探すので、この欄は
 *     locateDate_ から絶対に引っかからない（書き込み先が増えない）
 *   ・monthHoursData_ も Number(ヘッダー) が日付でない欄を飛ばすので、
 *     11/1 の時間が 10月の工時に混ざらない
 * もしここを数字の 1 にすると、10/1 が二重計上されるうえ 11/1 の時間まで
 * 10月に乗る。絶対に数字にしないこと。
 *
 * 毎週実行される前提の冪等な処理。人員が増えていれば数式を伸ばし、
 * 誰かが上書きしてしまった欄も元の鏡像に戻す。
 *
 * @return 足した日付ラベルの配列（何もしなかったときは []）
 */
function ensureMonthSheetOverflow_(sheet, year, month) {
  if (!sheet) return [];

  // 12月は翌年の分頁（＝別の試算表）が要るので対象外。monthSheet_ は年を
  // 見ずに「1月排班班表」を探すため、ここで止めないと**今年の 1月**の
  // 分頁を写してしまう（11 か月前の班表が 12月の末尾に出る）。
  if (month === 12) {
    Logger.log('跨月的欄位：12月はスキップ（翌年の分頁は別の試算表）');
    return [];
  }

  const daysInMonth = new Date(year, month, 0).getDate();
  const lastDow = new Date(year, month - 1, daysInMonth).getDay();
  if (lastDow === 0) return [];        // 日曜で終わる月は、そこで週が閉じている

  const next = monthSheet_(year, month + 1);
  if (!next) return [];                // 翌月の分頁がまだ無い。次の週にまた来る

  const roster = getRoster_(sheet);
  if (!roster.length) return [];

  const nextRows = {};
  getRoster_(next).forEach(function (p) { nextRows[p.name] = p.row; });

  // 月末の翌日から日曜まで（月末が土曜なら 1 日、月曜なら 6 日）
  const overflowDays = 7 - lastDow;

  // 鏡像欄は「最後の日の欄のすぐ右」。EMAIL_COL + daysInMonth + 1 と決め打ち
  // すると、欄が 1 本挿されている分頁では**最後の日のデータの上に**数式を
  // 書いてしまう。1 行目がおかしい分頁には足さない（直すのは人の仕事）。
  const dayMap = sheetDayColumnMap_(sheet, daysInMonth);
  if (dayMap.problems.length) {
    Logger.log('跨月的欄位：' + sheet.getName() + ' の 1 行目がおかしいので足さない（'
      + dayMap.problems.join(' / ') + '）');
    return [];
  }
  const firstCol = dayMap.cols[daysInMonth] + 1;
  const nextName = String(next.getName()).replace(/'/g, "''");

  const ovStart = new Date(year, month, 1);
  const ovEnd = new Date(year, month, overflowDays + 1);
  const holidaySet = taiwanHolidaySet_(ovStart, ovEnd);
  const makeupSet = taiwanMakeupWorkdaySet_(ovStart, ovEnd);

  const labels = [];
  const dows = [];
  const isWeekendOrHoliday = [];
  for (let i = 0; i < overflowDays; i++) {
    const d = new Date(year, month, i + 1);     // month は 1 始まりなので翌月の 1 日から
    labels.push((d.getMonth() + 1) + '/' + d.getDate());
    dows.push(DOW_ZH_GS[d.getDay()]);
    isWeekendOrHoliday.push(twHeaderIsRed_(d, holidaySet, makeupSet));
  }

  // --- ヘッダー（1 行目＝日付ラベル、2 行目＝星期）---
  // 普通の日と同じ見た目にする（「ここから来月ぶん」の印は付けない）。
  // 土日・祝日は WEEKEND_HEADER_BG・黒字、他は HEADER_BG。
  // 毎週走る冪等な処理なので、以前の版が隣の欄から複製してきた書式
  // （文字色や罫線）が残らないよう、毎回明示的に置き直す。
  for (let i = 0; i < overflowDays; i++) {
    sheet.getRange(1, firstCol + i, 2, 1)
      .setBackground(isWeekendOrHoliday[i] ? WEEKEND_HEADER_BG : HEADER_BG)
      .setFontColor(isWeekendOrHoliday[i] ? WEEKEND_HEADER_FONT : null)
      .setFontWeight('bold')
      .setHorizontalAlignment('center');
  }

  // 「11/1」は放っておくと試算表が**日付として解釈**してしまい、
  // ロケール次第で「2026/11/01」や「11月1日」に化けて 62px の欄に収まらない。
  // 先に数値書式を「純文字」(@) にしてから、文字列のまま置く。
  const labelRange = sheet.getRange(1, firstCol, 1, overflowDays);
  labelRange.setNumberFormat('@');
  labelRange.setValues([labels]);
  sheet.getRange(2, firstCol, 1, overflowDays).setValues([dows]);

  // --- 本体：翌月の分頁の「同じ人・同じ日」を指す数式 ---
  // 行は名前で引き直す。月の途中で人を増やすと行がずれるので、
  // 同じ行番号を当てにすると他人の班別を表示してしまう。
  const formulas = roster.map(function (person) {
    return labels.map(function (label, i) {
      const col = dayColumn_(next, i + 1);
      const row = nextRows[person.name];
      if (col === -1 || !row) return '';
      const ref = "'" + nextName + "'!" + next.getRange(row, col).getA1Notation();
      return '=IF(' + ref + '="","",' + ref + ')';
    });
  });
  sheet.getRange(STAFF_START_ROW, firstCol, roster.length, overflowDays)
    .setFormulas(formulas);

  // --- 見た目（見出しの 1〜2 行目は上で塗ったので、ここでは触らない）---
  const lastRow = STAFF_START_ROW + roster.length - 1;
  sheet.getRange(STAFF_START_ROW, firstCol, roster.length, overflowDays)
    .setFontColor(MIRROR_FONT)
    .setHorizontalAlignment('center')
    .setWrap(true)
    // データ行は無色。以前は休日の色（桃・水色）を塗っていたので、
    // null を毎回出して消しておかないと古い色が残ったままになる。
    .setBackground(null);
  for (let c = firstCol; c < firstCol + overflowDays; c++) sheet.setColumnWidth(c, 62);

  sheet.getRange(1, firstCol, 1, overflowDays)
    .setNote('這一欄是「' + next.getName() + '」的鏡像（跨月的那一週）。\n' +
      '要改請到那個分頁改，這裡填的東西會在下次自動整理時被蓋掉。');

  // --- 警告だけの保護（編集は止めないが「写しだぞ」と気づける）---
  // 毎週付け直すので、前回ぶんは消してから 1 つだけ作る。
  sheet.getProtections(SpreadsheetApp.ProtectionType.RANGE).forEach(function (pr) {
    if (pr.getDescription() === MIRROR_PROTECT_DESC) pr.remove();
  });
  sheet.getRange(1, firstCol, lastRow, overflowDays).protect()
    .setDescription(MIRROR_PROTECT_DESC)
    .setWarningOnly(true);

  // 第 1 列が伸びたので、dayColumn_ のヘッダー快取を捨てる
  delete __headerCache[sheet.getName()];

  return labels;
}

/**
 * 新しい分頁ができたことを店主の個人 LINE に伝える。
 *
 * 觸發器は黙って動くので、放っておくと「本当に走っているのか」が
 * 誰にも分からない。分頁ができた月だけ 1 通飛ばせば、動いていることと
 * 名簿が引き継がれた人数が同時に確認できる。
 * 未連結・送信失敗は実行紀錄に残すだけで、分頁の生成は巻き戻さない。
 *
 * 連結は `sheetUrl_`（`#gid=...`）で**できたその分頁が直接開く**ようにする。
 * 試算表のトップだと前の月のタブが開くので、人員異動を直すときに
 * 新しいタブを自分で探す手間が残ってしまう。
 */
function notifyMonthSheetCreated_(names) {
  if (!isSet_(adminNotifyUserId_())) {
    Logger.log('月份分頁の通知はスキップ：店主の LINE が未連結');
    return { ok: false, error: 'admin_line_not_linked' };
  }

  const first = ss_().getSheetByName(names[0]);
  const people = first ? getRoster_(first).length : 0;

  const text = [
    '🗓️ 已自動建立排班分頁：' + names.join('、'),
    '名單沿用上一個月（' + people + ' 人），員工現在就可以選這些月份的班。',
    '有人員異動的話，請直接在新分頁的 A／B 欄調整。',
    first ? '👉 ' + sheetUrl_(first) : '',
  ].filter(Boolean).join('\n');

  const sent = pushToAdmin_(text);
  if (!sent.ok) {
    Logger.log('月份分頁の通知が送れなかった：' + sent.error + ' ' + (sent.detail || ''));
  }
  return sent;
}

/**
 * 週次觸發器を仕掛ける。**エディタでこれを 1 回実行すれば設定は終わり**
 * （何度実行しても觸發器は 1 本に保たれる）。
 *
 * 月 1 回（onMonthDay）にしていないのは、Apps Script の觸發器は失敗や
 * スキップが起こり得るのに、月 1 だとその月が丸ごと落ちて誰も気づかない
 * から。週 1 なら取りこぼしが翌週に自動で治り、金曜の催繳提醒より前に
 * 必ず 1 回通る。分頁がもう在るときは何もしないので、空振りのコストは
 * ほぼゼロ。時刻はこの指令碼の時區（appsscript.json の timeZone）。
 */
function installMonthSheetTrigger() {
  removeMonthSheetTrigger();
  ScriptApp.newTrigger(MONTH_SHEET_TRIGGER_HANDLER)
    .timeBased()
    .onWeekDay(ScriptApp.WeekDay.MONDAY)
    .atHour(4)
    .create();

  const msg = '已建立觸發器：每週一 4 時台執行 ' + MONTH_SHEET_TRIGGER_HANDLER;
  Logger.log(msg);
  return msg;
}

/** 上の觸發器を外す（自動生成を止めたいときだけ） */
function removeMonthSheetTrigger() {
  let removed = 0;
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === MONTH_SHEET_TRIGGER_HANDLER) {
      ScriptApp.deleteTrigger(t);
      removed++;
    }
  });
  if (removed) Logger.log('已刪除舊觸發器：' + removed + ' 個');
  return removed;
}

/** 月份分頁の自動生成觸發器が仕掛かっているか（診斷用） */
function monthSheetTriggerInstalled_() {
  return ScriptApp.getProjectTriggers().some(function (t) {
    return t.getHandlerFunction() === MONTH_SHEET_TRIGGER_HANDLER;
  });
}

/**
 * 既にある全部の排班分頁で Email 欄（C 欄）を隠す。
 *
 * Email はシステムが身分を引くために持っているだけで、店長が見るものでは
 * ない。班表を開いたときに邪魔なので隠す。**隠しても読み書きは普通にできる**
 * ので、ログインも綁定も従来どおり動く。
 *
 * 新しく作る分頁は createMonthSheet_ が最初から隠すので、これを実行するのは
 * 「今ある分頁をまとめて隠したい」一度きりでよい。何度実行しても安全。
 * （もう一度見たくなったら、試算表で B 欄と D 欄を選んで右クリック →
 *   「列を再表示」で戻せる）
 */
function hideEmailColumn() {
  const sheets = allMonthSheets_();
  sheets.forEach(function (sh) { sh.hideColumns(EMAIL_COL); });

  const msg = '已隱藏 Email 欄的分頁：' + sheets.length + ' 個\n' +
    sheets.map(function (sh) { return '‧ ' + sh.getName(); }).join('\n');
  Logger.log(msg);
  return msg;
}

/** 建立單一月份分頁；已存在則回傳 null（不覆蓋既有資料） */
function createMonthSheet_(ss, year, month) {
  const name = month + '月排班班表';
  if (ss.getSheetByName(name)) return null;

  const daysInMonth = new Date(year, month, 0).getDate();
  const firstDataCol = EMAIL_COL + 1;            // D 欄
  const lastCol = EMAIL_COL + daysInMonth;
  const sheet = ss.insertSheet(name);

  // 這個月份先前被查過（當時還不存在，快取成 null），建立後要讓快取失效
  delete __sheetCache[year + '-' + month];
  delete __headerCache[name];
  delete __rosterCache[name];

  // --- 第 1 列：欄位標題 + 日期 ---
  sheet.getRange(1, ROLE_COL).setValue('職稱');
  sheet.getRange(1, NAME_COL).setValue('姓名');
  sheet.getRange(1, EMAIL_COL).setValue('Email');

  const dayNums = [];
  const dayNames = [];
  for (let day = 1; day <= daysInMonth; day++) {
    dayNums.push(day);
    dayNames.push(DOW_ZH_GS[new Date(year, month - 1, day).getDay()]);
  }
  sheet.getRange(1, firstDataCol, 1, daysInMonth).setValues([dayNums]);
  sheet.getRange(2, firstDataCol, 1, daysInMonth).setValues([dayNames]);
  sheet.getRange(2, ROLE_COL).setValue(year + ' 年 ' + month + ' 月');
  invalidateHeader_(sheet);   // 1 行目を書いたので、下の refreshMonthHeader_ は読み直す

  // --- 第 3 列起：員工名單（沿用現有分頁，含 C 欄 Email）---
  const staff = rosterForNewSheet_();
  if (staff.length) {
    sheet.getRange(STAFF_START_ROW, ROLE_COL, staff.length, EMAIL_COL)
      .setValues(staff);
  }
  // rosterForNewSheet_() が「まだ空のこの分頁」を読んで空の名單を
  // キャッシュしているので、書き込んだ後に必ず捨てる
  invalidateRoster_(sheet);

  // --- 版面 ---
  const lastRow = STAFF_START_ROW + Math.max(staff.length, 1) - 1;
  sheet.getRange(1, 1, 2, lastCol)
    .setFontWeight('bold')
    .setBackground(HEADER_BG)
    .setHorizontalAlignment('center');
  sheet.getRange(1, ROLE_COL, 2, EMAIL_COL).setHorizontalAlignment('left');
  sheet.getRange(1, 1, lastRow, lastCol)
    .setVerticalAlignment('middle')
    .setFontSize(10);
  sheet.getRange(STAFF_START_ROW, firstDataCol, lastRow - STAFF_START_ROW + 1, daysInMonth)
    .setHorizontalAlignment('center')
    .setWrap(true);

  // データ行（3 行目以降）は白のまま。週末・祝日の印は見出し行だけに付ける。
  refreshMonthHeader_(sheet, year, month);

  sheet.setColumnWidth(ROLE_COL, 88);
  sheet.setColumnWidth(NAME_COL, 92);
  sheet.setColumnWidth(EMAIL_COL, 190);
  // Email 欄は人が読むためのものではないので最初から隠しておく。
  // 隠れていても getRange / setValue は普通に効くので動作には影響しない。
  sheet.hideColumns(EMAIL_COL);
  for (let c = firstDataCol; c <= lastCol; c++) sheet.setColumnWidth(c, 62);
  sheet.setRowHeights(STAFF_START_ROW, lastRow - STAFF_START_ROW + 1, 38);

  sheet.setFrozenRows(2);
  sheet.setFrozenColumns(EMAIL_COL);

  // 多餘的空白欄刪掉，避免 getLastColumn() 抓到奇怪的範圍
  const maxCols = sheet.getMaxColumns();
  if (maxCols > lastCol) sheet.deleteColumns(lastCol + 1, maxCols - lastCol);

  return name;
}

/* ============================================================
 * 身分驗證
 * ========================================================== */

/** 検証に失敗した id_token を覚えておく長さ（秒） */
const BAD_TOKEN_CACHE_SEC = 300;

/* ------------------------------------------------------------
 * 外部の検証エンドポイントを守るブレーカー（UrlFetch の 1 日枠の保護）
 *
 * なぜ必要か：`API_TOKEN` は frontend/js/config.js に平文で入っていて
 * ブラウザにも公開 repo にも出ているので、**誰でも共有トークンの関門は
 * 通れる**。その先で id_token を偽れば（aud も GOOGLE_CLIENT_ID も公開
 * なので、署名を見ない下見は通る）、1 リクエストごとに tokeninfo /
 * LINE verify へ UrlFetch が 1 発出る。毎回違うトークンにすれば
 * badKey のキャッシュも効かない。放っておくと 1 日の UrlFetch 枠を
 * 外から削り切られ、**正規のスタッフがログインできなくなる**。
 *
 * 正常な運用では「下見を通ったのに外の検証が弾く」はほぼ起きない
 * （壊れた JWT・aud 違い・期限切れは UrlFetch の前に落ちる）。だから
 * それが短時間に何発も続いたら攻撃と見て、しばらく外へ出るのをやめる。
 * 検証済みトークンのキャッシュ（300 秒）は生きているので、ブレーカーが
 * 開いている間もログイン済みのスタッフはそのまま使える。
 *
 * 枠を使い切られて一日中死ぬより、数分の劣化で済ませるほうがまし。
 * ---------------------------------------------------------- */
const VERIFY_FAIL_WINDOW_SEC = 600;   // 失敗を数える窓
const VERIFY_FAIL_LIMIT = 20;         // 窓の中でこの回数に達したら
const VERIFY_TRIP_SEC = 600;          // この間、外への検証を止める
const VERIFY_TRIP_KEY = 'verify_tripped';

/** ブレーカーが開いているか（開いている間は外へ出ない） */
function verifyBreakerOpen_(cache) {
  return !!cache.get(VERIFY_TRIP_KEY);
}

/**
 * 外の検証が「下見を通ったのに」失敗したことを数える。
 * CacheService の読み書きは atomic ではないので取りこぼしはあるが、
 * 攻撃のような連打では十分すぐ閾値に届く（少なめに数える方向の誤差）。
 */
function noteVerifyFailure_(cache) {
  const bucket = 'verify_fail_' + Math.floor(Date.now() / (VERIFY_FAIL_WINDOW_SEC * 1000));
  const n = Number(cache.get(bucket) || 0) + 1;
  cache.put(bucket, String(n), VERIFY_FAIL_WINDOW_SEC);
  if (n >= VERIFY_FAIL_LIMIT) {
    cache.put(VERIFY_TRIP_KEY, '1', VERIFY_TRIP_SEC);
    // 「実行数」ダッシュボードに残す（これが唯一の気づく手がかり）
    console.error('id_token の外部検証が ' + VERIFY_FAIL_WINDOW_SEC + ' 秒で '
      + n + ' 回失敗した。UrlFetch の枠を守るため ' + VERIFY_TRIP_SEC
      + ' 秒間、tokeninfo / LINE verify への問い合わせを止める（verify_throttled）。');
  }
}

/** Google の id_token が名乗ってよい iss */
const GOOGLE_ISSUERS = ['accounts.google.com', 'https://accounts.google.com'];

/** base64url（パディング無し）の文字列を復号する */
function b64urlToString_(s) {
  let t = String(s == null ? '' : s).replace(/-/g, '+').replace(/_/g, '/');
  while (t.length % 4 !== 0) t += '=';
  return Utilities.newBlob(Utilities.base64Decode(t)).getDataAsString();
}

/**
 * id_token の中身を**署名を見ずに**覗く。ネットワークに出る前の下見用。
 *
 * この Web App は「誰でもアクセス可」で公開しているので、外からでたらめな
 * id_token を投げ続けられる。1 回ごとに tokeninfo / LINE verify へ
 * UrlFetch するため、放っておくと 1 日あたりの上限を使い切られ、
 * **正規のスタッフがログインできず LINE の催促も止まる**。
 * そこで形・aud・iss・exp を先にローカルで確かめ、明らかに通らないものは
 * 外に出さない。ここを通っても「検証した」ことにはならない（署名は未確認）。
 */
function peekJwtClaims_(idToken) {
  const parts = String(idToken == null ? '' : idToken).split('.');
  if (parts.length !== 3 || !parts[1]) return { ok: false };

  let claims;
  try {
    claims = JSON.parse(b64urlToString_(parts[1]));
  } catch (err) {
    return { ok: false };
  }
  if (!claims || typeof claims !== 'object') return { ok: false };
  return { ok: true, claims: claims };
}

/**
 * 驗證 Google ID Token，回傳 { ok:true, email } 或 { ok:false, error }。
 * 驗證結果會短暫快取，同一次登入內多支 API 不必重打 tokeninfo。
 */
function verifyIdToken_(idToken) {
  if (!idToken) return { ok: false, error: 'missing_id_token' };

  const clientId = getClientId_();
  if (!clientId || clientId.indexOf('PASTE_') === 0) {
    return { ok: false, error: 'server_missing_client_id' };
  }

  const cache = CacheService.getScriptCache();
  const digest = Utilities.base64EncodeWebSafe(
    Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, idToken)
  );
  const cacheKey = 'tok_' + digest;
  const badKey = 'tokbad_' + digest;

  const cached = cache.get(cacheKey);
  if (cached) return { ok: true, email: cached };
  // 一度ダメだった id_token は、しばらく外へ問い合わせ直さない
  if (cache.get(badKey)) return { ok: false, error: 'invalid_token' };

  // tokeninfo を叩く前にローカルで下見する（peekJwtClaims_ の説明を参照）
  const peek = peekJwtClaims_(idToken);
  if (!peek.ok) {
    cache.put(badKey, '1', BAD_TOKEN_CACHE_SEC);
    return { ok: false, error: 'invalid_token' };
  }
  if (peek.claims.aud !== clientId) return { ok: false, error: 'token_audience_mismatch' };
  if (GOOGLE_ISSUERS.indexOf(String(peek.claims.iss || '')) === -1) {
    cache.put(badKey, '1', BAD_TOKEN_CACHE_SEC);
    return { ok: false, error: 'invalid_token' };
  }
  const peekExp = Number(peek.claims.exp || 0) * 1000;
  if (!peekExp || peekExp <= Date.now()) return { ok: false, error: 'token_expired' };

  // ここから先は外へ出る（UrlFetch を 1 発使う）。連打されている間は出ない。
  if (verifyBreakerOpen_(cache)) return { ok: false, error: 'verify_throttled' };

  let info;
  try {
    const res = UrlFetchApp.fetch(TOKENINFO_URL + encodeURIComponent(idToken), {
      muteHttpExceptions: true,
    });
    if (res.getResponseCode() !== 200) {
      cache.put(badKey, '1', BAD_TOKEN_CACHE_SEC);
      noteVerifyFailure_(cache);
      return { ok: false, error: 'invalid_token' };
    }
    info = JSON.parse(res.getContentText());
  } catch (err) {
    return { ok: false, error: 'token_verify_failed' };
  }

  if (!info || info.error) {
    cache.put(badKey, '1', BAD_TOKEN_CACHE_SEC);
    noteVerifyFailure_(cache);
    return { ok: false, error: 'invalid_token' };
  }
  if (info.aud !== clientId) return { ok: false, error: 'token_audience_mismatch' };

  const exp = Number(info.exp || 0) * 1000;
  if (!exp || exp <= Date.now()) return { ok: false, error: 'token_expired' };

  if (info.email_verified !== true && String(info.email_verified) !== 'true') {
    return { ok: false, error: 'email_not_verified' };
  }

  const email = normEmail_(info.email);
  if (!email) return { ok: false, error: 'no_email_in_token' };

  const ttl = Math.min(300, Math.floor((exp - Date.now()) / 1000) - 30);
  if (ttl > 0) cache.put(cacheKey, email, ttl);

  return { ok: true, email: email };
}

/**
 * 驗證 token 並反查身分。
 * { ok:true, email, role:'admin'|'employee'|'unregistered', name, roleTitle, row }
 */
function resolveIdentity_(idToken, authKind) {
  // 員工は LIFF（LINE）、管理員は Google。入口が 2 つになっただけで、
  // ここを抜けたあとは「姓名」に収束するので下流の handler は共通。
  if (authKind === 'line') return resolveLineIdentity_(idToken);

  const v = verifyIdToken_(idToken);
  if (!v.ok) return { ok: false, error: v.error };

  const email = v.email;

  // 管理員資格是一個「旗標」，不是角色：
  // 店長本人同時也是員工（要排自己的班），所以兩者必須能並存。
  // 完全依 ADMIN_EMAILS 判斷，不看前端傳來的任何欄位。
  const isAdmin = getAdminEmails_().indexOf(email) !== -1;

  const sheet = rosterSheet_();
  if (!sheet) {
    // 名單分頁還沒建立時，純管理員仍然要能登入（才能去管理頁看狀況）
    if (isAdmin) {
      return { ok: true, email: email, isAdmin: true, role: 'admin', name: '', roleTitle: '管理員' };
    }
    return { ok: false, error: 'roster_sheet_not_found' };
  }

  const roster = getRoster_(sheet);
  const me = roster.find(function (p) { return p.email && p.email === email; });

  // 名單裡有這個 Email → 是員工（同時可能也是管理員）
  if (me) {
    return {
      ok: true,
      email: email,
      isAdmin: isAdmin,
      role: 'employee',
      name: me.name,
      roleTitle: me.role,
      row: me.row,
    };
  }

  // 名單裡沒有，但在管理員名單內 → 純管理員（不排自己的班）
  if (isAdmin) {
    return { ok: true, email: email, isAdmin: true, role: 'admin', name: '', roleTitle: '管理員' };
  }

  // 以前はここで「まだ Email が入っていない姓名」を全部返していた。
  // この Web App は誰でも叩けるので、よその Google アカウントからでも
  // 従業員の実名が読めてしまっていた。綁定は LINE 経路＋綁定碼だけに
  // 絞ったので、一覧を外に出す必要はもう無い。
  return {
    ok: true,
    email: email,
    isAdmin: false,
    role: 'unregistered',
    name: '',
  };
}

/** 共享密鑰檢查：只有在 Script Properties 有設定時才強制 */
function checkSharedToken_(provided) {
  const expected = getToken_();
  if (!expected) return true;
  return provided === expected;
}

/**
 * taipei-salesreport（日報）が `action=getDailyHours` を叩くときの鍵。
 * プロパティ名は向こうの Secret 名と**同一**にしてある
 * （REPORT_SUMMARY_API_KEY と同じ流儀。取り違えを防ぐため）。
 */
function dailyHoursApiKey_() { return (props_().getProperty('DAILY_HOURS_API_KEY') || '').trim(); }

/**
 * 日報連携の鍵の照合。
 *
 * API_TOKEN（checkSharedToken_）とは逆に、**未設定なら通さない**。
 * この 1 本だけは ID Token を見ないので、設定を忘れた瞬間に
 * 「誰でも店舗の時數を引ける」状態になるため fail-closed にしてある。
 *
 * 間違いを数えて締め出すことは**しない**。Apps Script は来訪元の IP が
 * 読めないので、数えると「外から連打されると正規の呼び出しも止まる」
 * 止め方しかできない。代わりに鍵を長い乱数にすること（setupProperties 参照）。
 */
function checkDailyHoursKey_(provided) {
  const expected = dailyHoursApiKey_();
  if (!isSet_(expected)) return false;
  const given = String(provided == null ? '' : provided).trim();
  if (!given) return false;
  return given === expected;
}

/* ============================================================
 * 班別 / 時數解析
 * ========================================================== */

/** 把儲存格文字解析成 { off, start, end, text } 或 null */
function parseShiftCell_(raw) {
  const t = String(raw == null ? '' : raw).trim();
  if (!t) return null;
  if (t.indexOf('排休') === 0 || /day\s*off/i.test(t)) {
    return { off: true, start: '', end: '', text: '排休' };
  }
  const times = t.match(/\d{1,2}:\d{2}/g);
  if (times && times.length >= 2) {
    const start = normTime_(times[0]);
    const end = normTime_(times[1]);
    return { off: false, start: start, end: end, text: start + ' ' + end };
  }
  return null;
}

function normTime_(s) {
  const parts = String(s).split(':').map(Number);
  return pad2_(parts[0]) + ':' + pad2_(parts[1]);
}

function toMin_(s) {
  const parts = String(s).split(':').map(Number);
  return parts[0] * 60 + parts[1];
}

/** 'HH:MM'（00:00〜23:59）か。toMin_ は形を確かめずに NaN を返すので、その前に使う */
function isHHMM_(s) {
  const m = String(s == null ? '' : s).trim().match(/^(\d{1,2}):(\d{2})$/);
  return !!m && Number(m[1]) <= 23 && Number(m[2]) <= 59;
}

/** 班別長度（分鐘）；排休/空白為 0 */
function shiftMinutes_(shift) {
  if (!shift || shift.off) return 0;
  const mins = toMin_(shift.end) - toMin_(shift.start);
  return mins > 0 ? mins : 0;
}

function rangesOverlap_(a, b) { return a[0] < b[1] && b[0] < a[1]; }

function round1_(n) { return Math.round(n * 10) / 10; }

/* ============================================================
 * LINE 催繳提醒（提醒還沒填希望排班的人）
 * ------------------------------------------------------------
 * 每週固定時間，把「下週（一〜日）還有空格沒填」的人在 LINE 群組裡
 * 點名提醒。送出方式是 Messaging API 的 push（對象＝群組 ID）。
 *
 * 需要的 Script Properties：
 *   LINE_CHANNEL_ACCESS_TOKEN  LINE Developers 的長期 Channel access token
 *   LINE_TARGET_ID             群組 ID（第一次把官方帳號拉進群組時自動填入）
 *   LINE_WEBHOOK_KEY           Webhook 網址的密鑰（?line=...）
 *   REMIND_ENABLED / REMIND_WEEKDAY / REMIND_HOUR   排程（管理頁可改）
 *   APP_URL                    員工填寫頁的網址（訊息裡附連結用，可留空）
 *
 * 群組 ID 靠 Webhook 蒐集：把
 *   {網頁應用程式網址}?line={LINE_WEBHOOK_KEY}
 * 設成 LINE 頻道的 Webhook URL，再把官方帳號拉進群組就會記住那個群組。
 * **記住之後不會被別的群組覆蓋**（rememberGroup_）。要換群組的話，
 * 店長先執行一次 resetTargetGroup()。
 *
 * 「誰是誰」的對照表存在試算表的「LINE綁定」分頁，@提及（mention）靠它。
 * 寫入這張表的唯一入口是 LIFF 的綁定畫面（linkLineAccount_，要綁定碼）。
 * 在聊天室打「綁定」只會收到操作說明 —— 以前那裡能直接寫入，
 * 等於繞過綁定碼，所以拿掉了（詳見 handleLineBindGuide_）。
 * ========================================================== */

const LINE_PUSH_URL = 'https://api.line.me/v2/bot/message/push';
const LINE_REPLY_URL = 'https://api.line.me/v2/bot/message/reply';
const LINE_LINK_SHEET_NAME = 'LINE綁定';
/**
 * 旧名（日本語）。見つけたら新名に改名して引き継ぐ。
 * 全店で改名が済んだのを確認したら、この定数と lineLinkSheet_ の改名処理は消してよい。
 */
const LINE_LINK_SHEET_NAME_OLD = 'LINE連携';
const LINE_LINK_HEADER = ['姓名', 'LINE 暱稱', 'userId', '更新時間'];

/** 預設：週五 12 點台、尚未啟用（要在管理頁打開開關才會排程） */
const REMIND_DEFAULT_WEEKDAY = 5;   // 1=一 … 7=日
const REMIND_DEFAULT_HOUR = 12;

/**
 * 「まだ入っていない」を表す置き字。
 * Apps Script のスクリプト プロパティ画面は**値が空の行を保存できない**ので、
 * 未設定の項目を '' で作ると、他の項目を保存しようとしたときに巻き添えで
 * 弾かれる。そこで空文字ではなくこの値を入れておく。
 * isSet_() が 'PASTE_' 始まりを未設定として扱うので、動作上は空と同じ。
 */
const LINE_UNSET = 'PASTE_AUTO';

function lineToken_() { return (props_().getProperty('LINE_CHANNEL_ACCESS_TOKEN') || '').trim(); }
function lineTargetId_() { return (props_().getProperty('LINE_TARGET_ID') || '').trim(); }
function lineWebhookKey_() { return (props_().getProperty('LINE_WEBHOOK_KEY') || '').trim(); }
function appUrl_() { return (props_().getProperty('APP_URL') || '').trim(); }
function liffId_() { return (props_().getProperty('LIFF_ID') || '').trim(); }

// 「@回報」で営業額を引くための別システム（taipei-salesreport）の連携先。
// 鍵のプロパティ名は向こうの Secret 名と**同一**にしてある（API_TOKEN が
// frontend/js/config.js と一致必須なのと同じ流儀。取り違えを防ぐため）。
function reportSummaryApiUrl_() { return (props_().getProperty('REPORT_SUMMARY_API_URL') || '').trim(); }
function reportSummaryApiKey_() { return (props_().getProperty('REPORT_SUMMARY_API_KEY') || '').trim(); }

/**
 * DM から排班フォームを直接開くためのリンク。
 * LIFF の URL なら LINE アプリ内でそのまま開き、ログイン操作も要らない。
 * 未設定なら APP_URL（ブラウザ版）にフォールバックする。
 */
function liffUrl_() {
  return isSet_(liffId_()) ? 'https://liff.line.me/' + liffId_() : '';
}

/** 真的設定過（而且不是 PASTE_ 佔位字串）才算設定完成 */
function isSet_(v) { return !!v && String(v).indexOf('PASTE_') !== 0; }

/* ------------------------------------------------------------
 * 排程設定
 * ---------------------------------------------------------- */

function reminderConfig_() {
  const p = props_();
  const rawDay = p.getProperty('REMIND_WEEKDAY');
  const rawHour = p.getProperty('REMIND_HOUR');
  const day = rawDay == null || rawDay === '' ? NaN : Number(rawDay);
  const hour = rawHour == null || rawHour === '' ? NaN : Number(rawHour);
  return {
    enabled: p.getProperty('REMIND_ENABLED') === '1',
    weekday: day >= 1 && day <= 7 ? Math.floor(day) : REMIND_DEFAULT_WEEKDAY,
    hour: hour >= 0 && hour <= 23 ? Math.floor(hour) : REMIND_DEFAULT_HOUR,
  };
}

function gasWeekday_(n) {
  const table = [
    null,
    ScriptApp.WeekDay.MONDAY,
    ScriptApp.WeekDay.TUESDAY,
    ScriptApp.WeekDay.WEDNESDAY,
    ScriptApp.WeekDay.THURSDAY,
    ScriptApp.WeekDay.FRIDAY,
    ScriptApp.WeekDay.SATURDAY,
    ScriptApp.WeekDay.SUNDAY,
  ];
  return table[n] || ScriptApp.WeekDay.FRIDAY;
}

/**
 * 依目前設定重建時間驅動觸發器（先刪掉舊的；停用時就只刪不建）。
 * 觸發時間用的是這支指令碼的時區（appsscript.json 的 timeZone）。
 * Apps Script 的每週觸發器只精確到「小時」，實際送出會落在該時段內。
 */
function applyReminderTrigger_() {
  const cfg = reminderConfig_();

  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'remindUnsubmitted') ScriptApp.deleteTrigger(t);
  });

  if (cfg.enabled) {
    ScriptApp.newTrigger('remindUnsubmitted')
      .timeBased()
      .onWeekDay(gasWeekday_(cfg.weekday))
      .atHour(cfg.hour)
      .create();
  }
  return cfg;
}

function saveReminderConfig_(next) {
  const cur = reminderConfig_();
  const weekday = Number(next.weekday);
  const hour = Number(next.hour);

  props_().setProperties({
    REMIND_ENABLED: next.enabled ? '1' : '0',
    REMIND_WEEKDAY: String(weekday >= 1 && weekday <= 7 ? Math.floor(weekday) : cur.weekday),
    REMIND_HOUR: String(hour >= 0 && hour <= 23 ? Math.floor(hour) : cur.hour),
  }, false);

  return applyReminderTrigger_();
}

/* ------------------------------------------------------------
 * 「誰還沒填」的判定
 * ---------------------------------------------------------- */

function isoDate_(d) {
  return d.getFullYear() + '-' + pad2_(d.getMonth() + 1) + '-' + pad2_(d.getDate());
}

/** 下週一〜下週日的 7 個日期（與員工頁 buildDays(1) 的算法一致） */
function nextWeekDates_(base) {
  const today = base ? new Date(base) : new Date();
  today.setHours(0, 0, 0, 0);
  const dow = today.getDay();                 // 0=日 … 6=六
  const monday = new Date(today);
  monday.setDate(today.getDate() - (dow === 0 ? 6 : dow - 1) + 7);

  const dates = [];
  for (let i = 0; i < 7; i++) {
    const d = new Date(monday);
    d.setDate(monday.getDate() + i);
    dates.push(isoDate_(d));
  }
  return dates;
}

/**
 * 指定日期範圍內，每個人各有幾格還空著。
 * 「空白」＝儲存格沒有任何文字；填了「排休」也算已提出。
 * 只要有一天空著就是催繳對象（missing > 0）。
 */
function collectUnsubmitted_(dates) {
  const byName = {};
  const order = [];
  const missingSheets = [];
  let checkedDays = 0;

  dates.forEach(function (dateStr) {
    const loc = locateDate_(dateStr);
    if (!loc) { missingSheets.push(dateStr); return; }

    const roster = getRoster_(loc.sheet);
    if (!roster.length) { missingSheets.push(dateStr); return; }
    checkedDays++;

    const colValues = loc.sheet
      .getRange(STAFF_START_ROW, loc.col, roster.length, 1)
      .getDisplayValues();

    roster.forEach(function (person, i) {
      if (!byName[person.name]) {
        byName[person.name] = { name: person.name, role: person.role, missing: 0, filled: 0 };
        order.push(person.name);
      }
      const text = String(colValues[i][0] == null ? '' : colValues[i][0]).trim();
      if (text) byName[person.name].filled++;
      else byName[person.name].missing++;
    });
  });

  const everyone = order.map(function (name) { return byName[name]; });
  return {
    dates: dates,
    checkedDays: checkedDays,
    missingSheets: missingSheets,
    everyone: everyone,
    targets: everyone.filter(function (p) { return p.missing > 0; }),
  };
}

/* ------------------------------------------------------------
 * LINE userId 對照表（試算表的「LINE綁定」分頁）
 * ---------------------------------------------------------- */

function lineLinkSheet_(createIfMissing) {
  const ss = ss_();
  let sh = ss.getSheetByName(LINE_LINK_SHEET_NAME);

  // 旧名のまま残っていたら改名して引き継ぐ（行・列幅・中身はそのまま）。
  // 新名が既にあるときは触らない（取り違えて上書きしないため）。
  if (!sh) {
    const old = ss.getSheetByName(LINE_LINK_SHEET_NAME_OLD);
    if (old) {
      try {
        old.setName(LINE_LINK_SHEET_NAME);
        sh = old;
      } catch (err) {
        // setName は同名が既にあると例外になる。ほぼ同時の別リクエストが
        // 先に改名した場合なので、新名で引き直す。
        sh = ss.getSheetByName(LINE_LINK_SHEET_NAME);
      }
    }
  }

  if (!sh && createIfMissing) {
    sh = ss.insertSheet(LINE_LINK_SHEET_NAME);
    sh.getRange(1, 1, 1, LINE_LINK_HEADER.length)
      .setValues([LINE_LINK_HEADER])
      .setFontWeight('bold');
    sh.setFrozenRows(1);
    sh.setColumnWidth(1, 120);
    sh.setColumnWidth(2, 160);
    sh.setColumnWidth(3, 300);
    sh.setColumnWidth(4, 160);
  }
  return sh;
}

/** [{ name, displayName, userId, row }]（還沒有分頁就回空陣列） */
function readLineLinks_() {
  const sh = lineLinkSheet_(false);
  if (!sh || sh.getLastRow() < 2) return [];

  const rows = sh.getRange(2, 1, sh.getLastRow() - 1, 3).getDisplayValues();
  const out = [];
  rows.forEach(function (r, i) {
    const userId = String(r[2] || '').trim();
    if (!userId) return;
    out.push({
      name: String(r[0] || '').trim(),
      displayName: String(r[1] || '').trim(),
      userId: userId,
      row: i + 2,
    });
  });
  return out;
}

/** 以 userId 為主鍵寫入／更新一列；name 給空字串＝「先記起來，姓名待補」 */
function saveLineLink_(userId, displayName, name) {
  const sh = lineLinkSheet_(true);
  const hit = readLineLinks_().find(function (l) { return l.userId === userId; });
  const row = hit ? hit.row : sh.getLastRow() + 1;

  sh.getRange(row, 1, 1, 4).setValues([[
    name || (hit ? hit.name : ''),
    displayName || (hit ? hit.displayName : ''),
    userId,
    Utilities.formatDate(new Date(), ss_().getSpreadsheetTimeZone(), 'yyyy-MM-dd HH:mm'),
  ]]);
  return { row: row, name: name || (hit ? hit.name : '') };
}

/** 姓名 → userId 的查表（姓名欄空白的列會被忽略） */
function lineUserIdMap_() {
  const map = {};
  readLineLinks_().forEach(function (l) {
    if (l.name) map[l.name] = l.userId;
  });
  return map;
}

/* ------------------------------------------------------------
 * 訊息組裝
 * ---------------------------------------------------------- */

function mdLabel_(dateStr) {
  const d = parseISO_(dateStr);
  return (d.getMonth() + 1) + '/' + d.getDate();
}

/**
 * 未提出者ひとりぶんの DM 本文。
 *
 * 群組で全員に晒すのをやめて個別 DM にしたので、宛先本人のことだけ書く。
 * 末尾の LIFF リンクを押せば、そのまま排班フォームが開く。
 */
function buildDmText_(target, dates) {
  const range = mdLabel_(dates[0]) + '〜' + mdLabel_(dates[dates.length - 1]);
  const lines = [
    '🍜 下週（' + range + '）的希望排班還沒填完喔。',
    '你還有 ' + target.missing + ' 天沒填，請抽空補一下。',
    '不上班的日子也要選「排休」才算填完。',
  ];
  const url = liffUrl_() || appUrl_();
  if (isSet_(url)) lines.push('👉 ' + url);
  return lines.join('\n');
}

/** 管理頁のプレビュー用。実際に送る本文ではなく「誰に何が飛ぶか」の要約 */
function buildReminderPreview_(result, remindable) {
  const dates = result.dates;
  const range = mdLabel_(dates[0]) + '〜' + mdLabel_(dates[dates.length - 1]);
  const lines = result.targets.map(function (p) {
    return '‧ ' + p.name + '（還有 ' + p.missing + ' 天沒填）' +
      (remindable[p.name] ? '' : ' ← 尚未綁定 LINE，無法提醒');
  });
  return '下週（' + range + '）未填完：' + result.targets.length + ' 人\n' + lines.join('\n');
}

/* ------------------------------------------------------------
 * 「@明天上班」への返信（群組で誰かが訊いたときの一日ぶんの班表）
 * ---------------------------------------------------------- */

/** 「10/29（三）」。曜日は班表の見出しと同じ漢字一文字 */
function dayLabel_(dateStr) {
  return mdLabel_(dateStr) + '（' + DOW_ZH_GS[parseISO_(dateStr).getDay()] + '）';
}

/**
 * 試算表のタイムゾーンでの「明日」を YYYY-MM-DD で返す。
 *
 * 一度 tz で今日の日付文字列にしてから数字で 1 日足す。Date に 24 時間を
 * 加える書き方はタイムゾーンによってずれるので使わない（台北に夏時間は
 * 無いが、時差の扱いを日付計算に持ち込まないほうが読みやすい）。
 */
function tomorrowISO_() {
  const tz = ss_().getSpreadsheetTimeZone() || 'Asia/Taipei';
  const parts = Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd').split('-').map(Number);
  const d = new Date(parts[0], parts[1] - 1, parts[2] + 1);   // 月末・年末は Date が繰り上げる
  return d.getFullYear() + '-' + pad2_(d.getMonth() + 1) + '-' + pad2_(d.getDate());
}

/**
 * ある一日の出勤者を、開始時刻の早い順で返す。
 *
 * 戻り値：
 *   null … その日の分頁か日付欄が見つからない（まだ班表を作っていない）
 *   []   … 分頁はあるが出勤者が居ない（全員排休、または未記入）
 *
 * 排休・空白・時刻として読めない記入は落とす。LINE を一切知らないので、
 * 返信の文面とは独立に確かめられる。
 */
function dayShiftList_(dateStr) {
  const loc = locateDate_(dateStr);
  if (!loc) return null;

  const roster = getRoster_(loc.sheet);
  if (!roster.length) return [];

  const colValues = loc.sheet
    .getRange(STAFF_START_ROW, loc.col, roster.length, 1)
    .getDisplayValues();

  const list = [];
  roster.forEach(function (person, i) {
    const shift = parseShiftCell_(colValues[i][0]);
    if (!shift || shift.off) return;
    list.push({ name: person.name, role: person.role, start: shift.start, end: shift.end });
  });

  // 開始 → 終了の順。同じ時段は名簿の並びのまま（V8 の sort は安定）
  list.sort(function (a, b) {
    if (a.start !== b.start) return a.start < b.start ? -1 : 1;
    if (a.end !== b.end) return a.end < b.end ? -1 : 1;
    return 0;
  });
  return list;
}

/** mention は 1 通あたり 20 人まで。溢れたぶんは姓名だけで出す */
const DAY_SHIFT_MENTION_LIMIT = 20;

/**
 * textV2 の本文で「{」はプレースホルダーの開始記号なので、リテラルとして
 * 出したいときは「{{」に重ねる。姓名に波括弧が入ることはまず無いが、
 * 入ったときに 400 で全部落ちるより読める形で出したい。
 */
function escapeTextV2_(s) { return String(s).replace(/\{/g, '{{'); }

/**
 * 一日ぶんの班表を LINE の message オブジェクトに組む。
 *
 * **型は textV2**。送信側でメンションできるのは textV2 だけで、v1 の text に
 * mention を載せても LINE は黙って捨てる（200 が返り、本文だけ配信される。
 * 2026-10-28 に「@姓名 が文字列として出るだけ」という形で踏んだ）。
 * textV2 は本文の {キー} を substitution で置き換える方式なので、
 * index / length の計算は要らない。
 *
 * 綁定済みの人はメンションにする。**LINE 側は暱稱で描画する**ので、班表の
 * 姓名は出ない。未綁定の人は班表の姓名をそのまま書く。
 *
 * API を一切呼ばないので、testTomorrowShiftMessage() で送信せずに中身を
 * 確かめられる。
 */
function buildDayShiftMessage_(dateStr, list, userIdMap) {
  const label = dayLabel_(dateStr);

  // メンションを含まないので、こちらは v1 の text でよい
  if (list === null) return { type: 'text', text: '🍜 ' + label + '的班表還沒建立喔。' };
  if (!list.length) return { type: 'text', text: '🍜 ' + label + '沒有人上班（或還沒排）。' };

  const map = userIdMap || {};
  const substitution = {};
  const lines = ['🍜 ' + escapeTextV2_(label) + '上班的人', ''];

  list.forEach(function (p, i) {
    const userId = map[p.name] || '';
    let shown = escapeTextV2_(p.name);

    if (userId && Object.keys(substitution).length < DAY_SHIFT_MENTION_LIMIT) {
      // キーは ^[a-zA-Z0-9_]{1,20}$ しか通らないので、姓名ではなく連番を使う
      const key = 'm' + i;
      substitution[key] = { type: 'mention', mentionee: { type: 'user', userId: userId } };
      shown = '{' + key + '}';
    }
    lines.push(p.start + '-' + p.end + '　' + shown);
  });

  const message = { type: 'textV2', text: lines.join('\n') };
  // 本文の {キー} と substitution は 1 対 1 でないと 400 になる。
  // 綁定済みが 0 人なら {キー} も無いので、substitution 自体を付けない。
  if (Object.keys(substitution).length) message.substitution = substitution;
  return message;
}

/** 連打と、LINE が同じイベントを再送したときの二重返信を抑える長さ */
const DAY_SHIFT_COOLDOWN_SEC = 30;

/** 返信してよければ true を返し、同時に次の 30 秒ぶんの札を立てる */
function takeDayShiftCooldown_(groupId) {
  const cache = CacheService.getScriptCache();
  const key = 'dayshift:' + groupId;
  if (cache.get(key)) return false;
  cache.put(key, '1', DAY_SHIFT_COOLDOWN_SEC);
  return true;
}

/**
 * 「@回報」用のクールダウン。@明天上班 とは**別枠**にする
 * （片方を打ったせいでもう片方が黙る、という分かりにくい挙動を避ける）。
 */
function takeReportCooldown_(groupId) {
  const cache = CacheService.getScriptCache();
  const key = 'report:' + groupId;
  if (cache.get(key)) return false;
  cache.put(key, '1', DAY_SHIFT_COOLDOWN_SEC);
  return true;
}

/**
 * 送らずに「@明天上班 に返す本文」をログへ出す（店主・開発者の確認用）。
 * Apps Script のエディタからこれを実行して、中身を見てから実機で試す。
 */
function testTomorrowShiftMessage() {
  const dateStr = tomorrowISO_();
  const list = dayShiftList_(dateStr);
  const message = buildDayShiftMessage_(dateStr, list, lineUserIdMap_());

  Logger.log('明日の日付（試算表のタイムゾーン基準）: ' + dateStr);
  Logger.log('出勤者: ' + (list === null ? '班表が見つからない' : list.length + ' 人'));
  Logger.log('送る本文（{mN} は LINE 側で暱稱のメンションに置き換わる）:\n' + message.text);
  Logger.log('実際に送る JSON:\n' + JSON.stringify(message, null, 2));
  return message;
}

/* ------------------------------------------------------------
 * LINE API
 * ---------------------------------------------------------- */

function lineApi_(url, payload) {
  const token = lineToken_();
  if (!isSet_(token)) return { ok: false, error: 'line_token_missing' };

  let res;
  try {
    res = UrlFetchApp.fetch(url, {
      method: 'post',
      contentType: 'application/json',
      headers: { Authorization: 'Bearer ' + token },
      payload: JSON.stringify(payload),
      muteHttpExceptions: true,
    });
  } catch (err) {
    return { ok: false, error: 'line_request_failed', detail: String(err) };
  }

  const code = res.getResponseCode();
  if (code >= 200 && code < 300) return { ok: true };
  return {
    ok: false,
    error: 'line_api_' + code,
    detail: String(res.getContentText() || '').slice(0, 300),
  };
}

function linePush_(messages) {
  const to = lineTargetId_();
  if (!isSet_(to)) return { ok: false, error: 'line_target_missing' };
  return lineApi_(LINE_PUSH_URL, { to: to, messages: messages });
}

/**
 * 組み立て済みの message オブジェクトで返信する。
 * mention 付きのように text 以外のフィールドが要るものはこちらを使う。
 */
function lineReplyMessage_(replyToken, message) {
  if (!replyToken) return { ok: false, error: 'missing_reply_token' };
  return lineApi_(LINE_REPLY_URL, {
    replyToken: replyToken,
    messages: [message],
  });
}

function lineReply_(replyToken, text) {
  return lineReplyMessage_(replyToken, { type: 'text', text: text });
}

/* ------------------------------------------------------------
 * 送出（觸發器／管理頁共用）
 * ---------------------------------------------------------- */

/**
 * 催促の本体。未提出者**ひとりずつに個人 DM** を送る。
 *
 * 以前は群組に 1 通投げて全員を @提及 していたが、
 *   ・同僚同士で誰が出していないか見えてしまう（班表を互いに見せない方針と矛盾）
 *   ・群組という構造に依存していて、他の個人向け通知に使い回せない
 * ので個別 DM に変えた。通数も個別のほうが安い（群組 push は受信人数ぶん
 * カウントされる）。
 *
 * opts:
 *   dryRun … 送らずに「誰に何が飛ぶか」だけ返す
 *   names  … 指定した姓名だけに送る（管理頁のテスト送信用。全員に迷惑を
 *            かけずに 1〜2 人で試せるようにするため）
 *
 * ⚠ 友だち追加していない相手への push は、LINE が 200 を返すのに実際には
 * 届かない。友だちかどうかを調べる API も無いので、ここでの「送った」は
 * 「LINE が受け取った」までしか保証しない。
 */
function runReminder_(opts) {
  const o = opts || {};
  const dryRun = !!o.dryRun;
  const only = (o.names && o.names.length) ? o.names : null;

  const dates = nextWeekDates_();
  const result = collectUnsubmitted_(dates);
  const userIds = lineUserIdMap_();

  const remindable = {};
  result.targets.forEach(function (p) { remindable[p.name] = !!userIds[p.name]; });

  const out = {
    ok: true,
    dates: dates,
    count: result.targets.length,
    total: result.everyone.length,
    missingSheets: result.missingSheets,
    targets: result.targets.map(function (p) {
      return { name: p.name, role: p.role, missing: p.missing, remindable: !!remindable[p.name] };
    }),
    preview: buildReminderPreview_(result, remindable),
  };

  if (!result.checkedDays) {
    out.ok = false;
    out.error = 'no_month_sheet_for_next_week';
    return out;
  }
  if (!result.targets.length) {
    out.skipped = 'all_submitted';
    return out;
  }

  // 送る相手を絞り込む
  const queue = result.targets.filter(function (p) {
    if (only && only.indexOf(p.name) === -1) return false;
    return true;
  });

  out.sentTo = [];
  out.skippedNoLine = [];
  out.failed = [];

  if (dryRun) {
    out.dryRun = true;
    queue.forEach(function (p) {
      (remindable[p.name] ? out.sentTo : out.skippedNoLine).push(p.name);
    });
    out.sampleText = queue.length ? buildDmText_(queue[0], dates) : '';
    return out;
  }

  queue.forEach(function (p) {
    const uid = userIds[p.name];
    if (!uid) {
      // LIFF を一度も開いていない人。管理頁で「無法提醒」と出すので、
      // 店長が口頭なり群組なりで別途伝えられる。
      out.skippedNoLine.push(p.name);
      return;
    }
    const res = lineApi_(LINE_PUSH_URL, {
      to: uid,
      messages: [{ type: 'text', text: buildDmText_(p, dates) }],
    });
    if (res.ok) out.sentTo.push(p.name);
    else out.failed.push({ name: p.name, error: res.error, detail: res.detail });
  });

  if (out.failed.length && !out.sentTo.length) {
    out.ok = false;
    out.error = out.failed[0].error;
    out.detail = out.failed[0].detail;
    return out;
  }

  out.sent = out.sentTo.length;
  if (!only) props_().setProperty('REMIND_LAST_SENT', new Date().toISOString());
  return out;
}


/** 時間驅動觸發器的進入點（這個函式名被 applyReminderTrigger_ 寫死） */
function remindUnsubmitted() {
  if (!reminderConfig_().enabled) {
    console.log('提醒功能是關閉的（REMIND_ENABLED != 1），什麼都不做。');
    return;
  }
  const out = runReminder_({});
  console.log(JSON.stringify(out));
  if (!out.ok) throw new Error('LINE 提醒發送失敗：' + out.error + ' ' + (out.detail || ''));
}

/** 手動確認用：送らずに本文だけログに出す */
function previewReminder() {
  const out = runReminder_({ dryRun: true });
  console.log(out.preview || JSON.stringify(out));
  return out;
}

/** 手動確認用：今すぐ本番送信する */
function sendReminderNow() {
  const out = runReminder_({});
  console.log(JSON.stringify(out));
  return out;
}

/**
 * 初回セットアップ：LINE 用の Script Properties を作り、権限も承認させる。
 * エディタから 1 回実行して「許可」を押しておくこと。触發器を作る権限
 * （script.scriptapp）が新しく必要になるため、ここを飛ばすと管理頁から
 * 「設定を保存」しても失敗する。
 */
function setupLineReminder() {
  const p = props_();
  const cur = p.getProperties();
  const defaults = {
    LINE_CHANNEL_ACCESS_TOKEN: 'PASTE_LINE_CHANNEL_ACCESS_TOKEN',
    // 空文字にするとプロパティ画面で保存できなくなる（LINE_UNSET を参照）
    LINE_TARGET_ID: LINE_UNSET,
    LINE_WEBHOOK_KEY: Utilities.getUuid().replace(/-/g, ''),
    // 「@回報」で営業額を引くための別システム（taipei-salesreport）の連携先。
    // URL は {WORKER_ORIGIN}/api/line/report-summary、鍵は向こうの
    // REPORT_SUMMARY_API_KEY（Secret）と同じ値を入れる。
    REPORT_SUMMARY_API_URL: 'PASTE_REPORT_SUMMARY_API_URL',
    REPORT_SUMMARY_API_KEY: 'PASTE_REPORT_SUMMARY_API_KEY',
    APP_URL: 'PASTE_YOUR_FRONTEND_URL',
    // 催促DMから排班フォームを直接開くため（frontend/js/config.js の LIFF_ID と同じ値）
    LIFF_ID: 'PASTE_YOUR_LIFF_ID',
    REMIND_ENABLED: '0',
    REMIND_WEEKDAY: String(REMIND_DEFAULT_WEEKDAY),
    REMIND_HOUR: String(REMIND_DEFAULT_HOUR),
    // LINE Login（員工頁の「連結 LINE 帳號」用）。
    // Messaging API チャネルと**同じプロバイダー**の下に作ること。
    LINE_LOGIN_CHANNEL_ID: 'PASTE_LINE_LOGIN_CHANNEL_ID',
    LINE_LOGIN_CHANNEL_SECRET: 'PASTE_LINE_LOGIN_CHANNEL_SECRET',
    LINE_LINK_STATE_SECRET: Utilities.getUuid().replace(/-/g, ''),
    // 提出通知の宛先（管理頁の「連結我的 LINE」で自動的に入る）
    LINE_ADMIN_USER_ID: LINE_UNSET,
    LINE_ADMIN_EMAIL: LINE_UNSET,
    // 「デプロイを管理」に出ている /exec で終わる URL を入れる。
    // エディタから実行すると getUrl() は /dev しか返せないため、基本的に手入力。
    WEBAPP_URL: 'PASTE_YOUR_EXEC_URL',
  };
  Object.keys(defaults).forEach(function (k) {
    if (!(k in cur)) p.setProperty(k, defaults[k]);
  });

  lineLinkSheet_(true);
  applyReminderTrigger_();   // ここで触發器の権限承認が要求される

  const url = webAppUrl_();
  const key = p.getProperty('LINE_WEBHOOK_KEY');

  if (url) {
    console.log([
      '要填進 Messaging API 頻道的 Webhook URL：',
      url + '?line=' + key,
      '',
      '要填進 LINE Login 頻道的 Callback URL：',
      url,
    ].join('\n'));
  } else {
    // エディタから実行したときは getUrl() が /dev しか返さないので、
    // そのまま出すと LINE の Webhook 検証が 401 で落ちる。
    console.log([
      '⚠ 無法自動取得網頁應用程式的 /exec 網址。',
      '（從編輯器執行時，Apps Script 只會回傳開發用的 /dev 網址。',
      '  /dev 在沒有登入的狀態下會回 401，所以絕對不要把 /dev 的網址',
      '  填進 LINE 的設定裡。）',
      '',
      '處理方式：把「部署 > 管理部署作業」裡顯示的 **以 /exec 結尾的網址** 複製起來，',
      '貼到「專案設定 > 指令碼屬性」的 WEBAPP_URL，',
      '然後再執行一次這個函式。',
      '',
      '把那個網址當作 {EXEC}，要填進 LINE 的值就是：',
      '  Messaging API 的 Webhook URL : {EXEC}?line=' + key,
      '  LINE Login 的 Callback URL   : {EXEC}',
    ].join('\n'));
  }

  console.log([
    '',
    '接下來請到「專案設定 > 指令碼屬性」，把',
    'LINE_CHANNEL_ACCESS_TOKEN / APP_URL / LINE_LOGIN_CHANNEL_ID /',
    'LINE_LOGIN_CHANNEL_SECRET 換成實際的值。',
  ].join('\n'));
}

/* ------------------------------------------------------------
 * Webhook（群組 ID と userId の収集）
 * ---------------------------------------------------------- */

function textOut_(s) {
  return ContentService.createTextOutput(s).setMimeType(ContentService.MimeType.TEXT);
}

/**
 * LINE からの Webhook。Apps Script は HTTP ヘッダーを読めないので
 * x-line-signature は検証できない。代わりに URL の ?line=... を
 * 合言葉にして、知らない相手をここで弾く。
 */
function handleLineWebhook_(e, body) {
  const key = lineWebhookKey_();
  const given = (e && e.parameter && e.parameter.line) || '';
  if (!isSet_(key) || given !== key) return textOut_('forbidden');

  const events = (body && body.events) || [];
  events.forEach(function (ev) {
    try {
      handleLineEvent_(ev);
    } catch (err) {
      console.error('LINE event error: ' + err);
    }
  });
  return textOut_('ok');   // 検証リクエスト（events 空）にも 200 を返す
}

/** 「@明天上班」。@ 無しの「明天上班」には反応しない（雑談への誤反応を避ける） */
const TOMORROW_CMD_RE = /^[@＠]明天上班/;

/**
 * 「@回報」。taipei-salesreport 側の TRIGGER_PATTERN と同じ**完全一致**にする
 * （「@回報 お疲れ様」は無反応。あちらのテストで固定済みの仕様に合わせる）。
 */
const REPORT_CMD_RE = /^[@＠]回報$/;

function handleLineEvent_(ev) {
  const source = (ev && ev.source) || {};

  if (ev.type === 'join' && source.type === 'group') {
    if (!rememberGroup_(source.groupId)) {
      // 既に別の群組を登録済み。ここでは何もしないことを伝えて、
      // 店長が「招いたのに動かない」と悩まないようにする。
      lineReply_(ev.replyToken, [
        '謝謝邀請，但這個官方帳號已經綁定在另一個群組了，',
        '在這裡不會回覆班表的訊息。',
        '要改成這個群組的話，請找店長重新設定。',
        '',
        // 班表は単一の登録群組だけだが「@回報」は店舗ごとの群組で動く。
        // これを書かないと店長が「招いたのに何も動かない」と誤解する。
        '（不過在這個群組傳「@回報」還是可以查今天的營業額。）',
      ].join('\n'));
      return;
    }
    lineReply_(ev.replyToken, [
      '謝謝邀請！以後忘記填希望排班的人，我會私訊提醒。',
      '',
      '在這個群組傳「@明天上班」，我會回覆明天上班的人和時段。',
      '傳「@回報」可以查今天的營業額。',
      '想被 @ 點名的話，請從官方帳號的選單打開班表完成綁定。',
    ].join('\n'));
    return;
  }

  if (ev.type === 'leave' && source.type === 'group') {
    if (source.groupId === lineTargetId_()) props_().setProperty('LINE_TARGET_ID', LINE_UNSET);
    return;
  }

  if (ev.type !== 'message' || !ev.message || ev.message.type !== 'text') return;

  const text = String(ev.message.text || '').trim();

  if (TOMORROW_CMD_RE.test(text)) {
    handleTomorrowShiftCommand_(ev, source);
    return;
  }

  if (REPORT_CMD_RE.test(text)) {
    handleReportCommand_(ev, source);
    return;
  }

  // 台湾の店舗なので案内は「綁定」に統一。連結/連携 などは旧案内を見た人や
  // 日本語入力の人のための別名（先に長いものを並べて部分一致を防ぐ）。
  if (/^(綁定|連結|連携|連攜|link)/i.test(text)) {
    handleLineBindGuide_(ev, source);
    return;
  }

  // それ以外の雑談には一切反応しない
}

/**
 * 「@明天上班」への返信。登録済みの群組にだけ、明日の出勤者を返す。
 *
 * 個人 DM と他の群組には無反応。班表には全員の実名と時段が載っているので、
 * 店の群組の外には出さない。
 */
function handleTomorrowShiftCommand_(ev, source) {
  if (source.type !== 'group') return;

  if (!isSet_(lineTargetId_())) {
    // まだどの群組も記録されていない。ここで記録してしまうと、よその群組が
    // 先に名乗り出るだけで班表を引けてしまうので、記録は招待（join）に任せる。
    lineReply_(ev.replyToken,
      '這個群組還沒登記，所以還查不到班表。\n請店長把官方帳號重新邀請一次。');
    return;
  }
  // 別の群組には何も言わない（どの群組が登記されているかも伏せる）
  if (source.groupId !== lineTargetId_()) return;
  if (!takeDayShiftCooldown_(source.groupId)) return;

  const dateStr = tomorrowISO_();
  const list = dayShiftList_(dateStr);
  lineReplyMessage_(ev.replyToken, buildDayShiftMessage_(dateStr, list, lineUserIdMap_()));
}

/**
 * 「@回報」への返信。その群組に紐づく店舗の、今日の営業額を別システム
 * （taipei-salesreport）から取って返す。
 *
 * ⚠ **lineTargetId_() との照合は入れない。** ここが排班機能との決定的な違い。
 * @明天上班 は班表（全員の実名と時段）を出すので単一の登録群組だけに答えるが、
 * @回報 は店舗ごとに別の群組で使うのが前提で、LINE_TARGET_ID は単一の
 * プロパティなので2店舗目以降を覚えられない。「その群組が正当か」は向こうが
 * stores.line_group_id の登録有無で判定する。ここは groupId を素通しするだけ。
 *
 * 失敗しても群組にはエラーを出さない（既存の「雑談には一切反応しない」方針に
 * 合わせる）。切り分けは Apps Script の実行ログに残した console.error から行う。
 */
function handleReportCommand_(ev, source) {
  if (source.type !== 'group') return;   // 個人 DM には groupId が無い
  if (!takeReportCooldown_(source.groupId)) return;

  const url = reportSummaryApiUrl_();
  const key = reportSummaryApiKey_();
  if (!isSet_(url) || !isSet_(key)) {
    console.error('@回報: REPORT_SUMMARY_API_URL / REPORT_SUMMARY_API_KEY が未設定');
    return;
  }

  let res;
  try {
    res = UrlFetchApp.fetch(url, {
      method: 'post',
      contentType: 'application/json',
      headers: { Authorization: 'Bearer ' + key },
      // groupId はクエリ文字列ではなくボディで渡す（向こうの observability が
      // 有効で、クエリ文字列はリクエストログに残るため）
      payload: JSON.stringify({ groupId: source.groupId }),
      muteHttpExceptions: true,
    });
  } catch (err) {
    console.error('@回報: 連携先の呼び出しに失敗した: ' + err);
    return;
  }

  const code = res.getResponseCode();
  const bodyText = String(res.getContentText() || '');
  if (code < 200 || code >= 300) {
    console.error('@回報: 連携先が ' + code + ' を返した: ' + bodyText.slice(0, 300));
    return;
  }

  let body;
  try {
    body = JSON.parse(bodyText);
  } catch (err) {
    console.error('@回報: 連携先の応答が JSON ではない: ' + bodyText.slice(0, 300));
    return;
  }

  if (!body || !body.text) {
    // 店舗が未登録・その曜日に時段が無い、など。向こうが reason を添えてくれる。
    console.error('@回報: テキストが返らなかった（reason: ' + (body && body.reason) + '）');
    return;
  }

  lineReply_(ev.replyToken, body.text);
}

/**
 * 「綁定」と打たれたときの案内。**ここでは綁定しない。**
 *
 * 以前はこの場で姓名と userId を対照表へ直接書いていたが、その経路は
 * 綁定碼（JOIN_CODE）を一度も見なかった。おかげで公式帳號に話しかけられる
 * 人なら誰でも、未綁定の同僚の姓名を名乗って、その人の希望排班を書き換え、
 * 全員の姓名と時段を読めた（LIFF 経路は 2026-10-18 の 28e9cd9 で塞いだのに、
 * こちらが開いたままだった）。綁定の窓口は綁定碼を要求する LIFF 1 本に寄せる。
 *
 * 綁定碼をチャットで打たせる案は採らない。群組に平文で残ってしまう。
 */
function handleLineBindGuide_(ev, source) {
  if (source.type === 'group') rememberGroup_(source.groupId);

  const lines = [
    '綁定請從官方帳號的選單打開班表，照畫面輸入「班表上的姓名」和店長給的綁定碼。',
    '（在聊天室打字沒辦法綁定；綁定碼也請不要貼在群組裡。）',
  ];
  const url = liffUrl_() || appUrl_();
  if (isSet_(url)) lines.push('👉 ' + url);
  lineReply_(ev.replyToken, lines.join('\n'));
}

/**
 * 通知と班表の宛先になる群組を覚える。**一度覚えたら上書きしない。**
 *
 * 以前は来た群組で無条件に上書きしていた。そのため公式帳號を自分の群組に
 * 招いて話しかけるだけで、店の群組を乗っ取れた（宛先が差し替わる）。
 * 張り替えるときは店長が resetTargetGroup() を 1 回実行する。
 *
 * @return この群組が登録先なら true（＝班表を出してよい相手）
 */
function rememberGroup_(groupId) {
  if (!groupId) return false;
  if (!isSet_(lineTargetId_())) {
    props_().setProperty('LINE_TARGET_ID', groupId);
    return true;
  }
  return lineTargetId_() === groupId;
}

/**
 * 登録済みの群組を忘れる（店長がエディタから 1 回実行する）。
 * 実行したあと、新しい群組に官方帳號を招き直せばそこが登録される。
 */
function resetTargetGroup() {
  props_().setProperty('LINE_TARGET_ID', LINE_UNSET);
  Logger.log('LINE_TARGET_ID を未設定に戻した。新しい群組に官方帳號を招き直してください。');
}

/** 群組成員の表示名。取れなければ空文字（@提及 の可否には影響しない） */
function lineDisplayName_(groupId, userId) {
  const token = lineToken_();
  if (!isSet_(token) || !userId) return '';
  const url = groupId
    ? 'https://api.line.me/v2/bot/group/' + encodeURIComponent(groupId) + '/member/' + encodeURIComponent(userId)
    : 'https://api.line.me/v2/bot/profile/' + encodeURIComponent(userId);
  try {
    const res = UrlFetchApp.fetch(url, {
      method: 'get',
      headers: { Authorization: 'Bearer ' + token },
      muteHttpExceptions: true,
    });
    if (res.getResponseCode() !== 200) return '';
    return String(JSON.parse(res.getContentText()).displayName || '').trim();
  } catch (err) {
    return '';
  }
}

/* ------------------------------------------------------------
 * 管理頁 API
 * ---------------------------------------------------------- */

/** GET ?action=getReminderConfig（管理員限定） */
function handleGetReminderConfig_(who) {
  if (!who.isAdmin) return jsonOut_({ ok: false, error: 'admin_only' });

  const preview = runReminder_({ dryRun: true });
  const linked = lineUserIdMap_();

  let webhookUrl = '';
  try {
    const base = ScriptApp.getService().getUrl();
    if (base && isSet_(lineWebhookKey_())) webhookUrl = base + '?line=' + lineWebhookKey_();
  } catch (err) { /* 取れなくても致命的ではない */ }

  return jsonOut_({
    ok: true,
    config: reminderConfig_(),
    timeZone: Session.getScriptTimeZone(),
    lastSent: props_().getProperty('REMIND_LAST_SENT') || '',
    line: {
      tokenSet: isSet_(lineToken_()),
      targetSet: isSet_(lineTargetId_()),
      webhookKeySet: isSet_(lineWebhookKey_()),
      webhookUrl: webhookUrl,
      appUrlSet: isSet_(appUrl_()),
      linkedCount: Object.keys(linked).length,
      loginReady: lineLoginReady_(),
      callbackUrl: webAppUrl_(),
    },
    // 提出通知（店主の個人 LINE 宛て）。userId 自体は返さない。
    notify: {
      linked: isSet_(adminNotifyUserId_()),
      email: isSet_(adminNotifyEmail_()) ? adminNotifyEmail_() : '',
      pending: Object.keys(readSubmitPending_()).length,
    },
    // userId そのものは返さない（管理頁に出す必要がない）
    // 「@できるか」ではなく「個人DMを送れるか」に意味が変わった
    remindable: (preview.targets || []).map(function (t) {
      return { name: t.name, remindable: !!linked[t.name] };
    }),
    preview: preview,
  });
}

/** POST { action:'setReminderConfig', enabled, weekday, hour }（管理員限定） */
function handleSetReminderConfig_(who, body) {
  if (!who.isAdmin) return jsonOut_({ ok: false, error: 'admin_only' });

  const weekday = Number(body.weekday);
  const hour = Number(body.hour);
  if (!(weekday >= 1 && weekday <= 7)) return jsonOut_({ ok: false, error: 'bad_weekday' });
  if (!(hour >= 0 && hour <= 23)) return jsonOut_({ ok: false, error: 'bad_hour' });

  const enabled = !!body.enabled;
  // 個別 DM になったので群組は必須ではない（群組は「@明天上班」用に残る）。
  // 必要なのはトークンだけ。
  if (enabled && !isSet_(lineToken_())) return jsonOut_({ ok: false, error: 'line_token_missing' });

  return jsonOut_({ ok: true, config: saveReminderConfig_({
    enabled: enabled, weekday: weekday, hour: hour,
  }) });
}

/** POST { action:'sendReminderTest', dryRun }（管理員限定） */
function handleSendReminderTest_(who, body) {
  if (!who.isAdmin) return jsonOut_({ ok: false, error: 'admin_only' });
  // 試送は全員に迷惑をかけないよう、names で 1〜2 人に絞れる
  return jsonOut_(runReminder_({ dryRun: !!body.dryRun, names: body.names || null }));
}

/* ============================================================
 * LINE Login で「員工 ↔ LINE userId」を確定させる
 * ------------------------------------------------------------
 * 群組で「綁定 姓名」と打ってもらう方式（2026-10-28 に撤去）は、LINE の
 * 表示名と班表の姓名が違う人に自分の姓名を正しく入力させる必要があり、
 * しかも綁定碼を確かめられなかった。こちらは
 *
 *   すでに Google ログイン済み（＝後端が姓名を知っている）本人が
 *   ボタンを押して LINE Login するだけ
 *
 * なので、表示名も手入力も一切関係しない。
 *
 * 成立の鍵：**LINE Login チャネルと Messaging API チャネルを同じ
 * プロバイダーの下に作ること**。userId はプロバイダー単位で発行され、
 * 同じプロバイダーならチャネル種別が違っても同じ値になる。別プロバイダーに
 * 作ると、ここで取れた userId で @提及 しても LINE に弾かれる。
 *
 * 必要な Script Properties：
 *   LINE_LOGIN_CHANNEL_ID      LINE Login チャネルのチャネル ID
 *   LINE_LOGIN_CHANNEL_SECRET  同 チャネルシークレット
 *   LINE_LINK_STATE_SECRET     state 署名用（setupLineReminder が自動生成）
 *   WEBAPP_URL                 コールバック URL（空なら実行中の /exec を使う）
 *
 * 流れ：
 *   員工頁 [連結 LINE 帳號]
 *     → GET ?action=startLineLink        姓名入りの署名付き state を発行
 *     → access.line.me/oauth2/v2.1/authorize
 *     → GET /exec?code=...&state=...     ここで code を id_token に交換し、
 *                                        sub（userId）を「LINE綁定」分頁に書く
 * ========================================================== */

const LINE_AUTHORIZE_URL = 'https://access.line.me/oauth2/v2.1/authorize';
const LINE_TOKEN_URL = 'https://api.line.me/oauth2/v2.1/token';
const LINE_VERIFY_URL = 'https://api.line.me/oauth2/v2.1/verify';

const LINE_STATE_TTL_MS = 10 * 60 * 1000;   // 10 分で失効

/**
 * ウェブアプリの公開 URL（/exec）の形。Google Workspace 独自ドメインの
 * /a/macros/{ドメイン}/s/{デプロイID}/exec 形式も許す。
 * これ以外（/dev、googleusercontent.com の一時 URL など）は受け付けない。
 */
const EXEC_URL_RE =
  /^https:\/\/script\.google\.com\/(?:macros\/s\/[\w-]+|a\/macros\/[^\/]+\/s\/[\w-]+)\/exec$/;

function lineLoginId_() { return (props_().getProperty('LINE_LOGIN_CHANNEL_ID') || '').trim(); }
function lineLoginSecret_() { return (props_().getProperty('LINE_LOGIN_CHANNEL_SECRET') || '').trim(); }
function lineStateSecret_() { return (props_().getProperty('LINE_LINK_STATE_SECRET') || '').trim(); }

/** LINE Login を使える状態か（管理者が両方入れていれば true） */
function lineLoginReady_() {
  return isSet_(lineLoginId_()) && isSet_(lineLoginSecret_()) && isSet_(lineStateSecret_());
}

/**
 * コールバックに使うウェブアプリの URL。
 * LINE のコンソールに登録した値と 1 文字でも違うと弾かれるので、
 * 認可リクエストとトークン交換の両方でこの関数だけを使う。
 */
function webAppUrl_() {
  const fixed = (props_().getProperty('WEBAPP_URL') || '').trim();
  // 形が違うものは使わない。よくある取り違えは、/exec をブラウザで開いた後の
  // アドレスバー（script.googleusercontent.com/macros/echo?user_content_key=…）。
  // あれは実行結果の一時 URL で、コールバック先にはできない。
  if (isSet_(fixed)) return EXEC_URL_RE.test(fixed) ? fixed : '';

  let url = '';
  try {
    url = ScriptApp.getService().getUrl() || '';
  } catch (err) {
    return '';
  }

  // エディタや時間主導トリガーから呼ぶと、getUrl() は /exec ではなく
  // /dev（開発用 URL）を返す。/dev は開発者本人が Google にログインして
  // いないと 401 を返すので、LINE に渡す URL としては使えない
  // （Webhook 検証が「401 Unauthorized」で落ちるのはこれが原因）。
  // /dev と /exec は ID の種類自体が違う（スクリプト ID と デプロイ ID）ので
  // 文字列を置き換えて変換することもできない。素直に「不明」として扱い、
  // WEBAPP_URL に /exec を入れてもらう。
  return EXEC_URL_RE.test(url) ? url : '';
}

/* ------------------------------------------------------------
 * state（改竄されたら分かるようにした「誰が押したか」の預かり証）
 * ---------------------------------------------------------- */

function b64url_(bytes) {
  return Utilities.base64EncodeWebSafe(bytes).replace(/=+$/, '');
}

function b64urlDecode_(s) {
  const padded = s + '===='.slice(0, (4 - (s.length % 4)) % 4);
  return Utilities.newBlob(Utilities.base64DecodeWebSafe(padded)).getDataAsString();
}

function signState_(payload) {
  const body = b64url_(Utilities.newBlob(JSON.stringify(payload)).getBytes());
  const sig = b64url_(Utilities.computeHmacSha256Signature(body, lineStateSecret_()));
  return body + '.' + sig;
}

/** 署名と有効期限を確認して payload を返す。だめなら null */
function verifyState_(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 2 || !isSet_(lineStateSecret_())) return null;

  const expect = b64url_(Utilities.computeHmacSha256Signature(parts[0], lineStateSecret_()));
  if (expect !== parts[1]) return null;

  let payload;
  try {
    payload = JSON.parse(b64urlDecode_(parts[0]));
  } catch (err) {
    return null;
  }
  if (!payload || !payload.exp || Number(payload.exp) < Date.now()) return null;
  return payload;
}

/* ------------------------------------------------------------
 * 1. 認可 URL を発行する
 * ---------------------------------------------------------- */

/**
 * GET ?action=startLineLink[&kind=admin]
 *
 * kind 省略 … 員工本人が自分の userId を登録する（@提及 用）
 * kind=admin … 管理員が「提出通知の宛先」として自分の userId を登録する。
 *              こちらは班表の姓名と無関係なので、員工でなくても通す。
 */
function handleStartLineLink_(who, p) {
  const kind = (p && p.kind === 'admin') ? 'admin' : 'employee';

  if (kind === 'admin') {
    if (!who.isAdmin) return jsonOut_({ ok: false, error: 'admin_only' });
  } else if (who.role !== 'employee') {
    return jsonOut_({ ok: false, error: 'employee_only' });
  }
  if (!lineLoginReady_()) return jsonOut_({ ok: false, error: 'line_login_not_configured' });

  const redirectUri = webAppUrl_();
  if (!redirectUri) {
    // 入っているのに弾かれた＝形が違う。原因が分かる別のエラーにする。
    const raw = (props_().getProperty('WEBAPP_URL') || '').trim();
    return jsonOut_({ ok: false, error: isSet_(raw) ? 'webapp_url_invalid' : 'webapp_url_unknown' });
  }

  const nonce = Utilities.getUuid().replace(/-/g, '');
  const state = signState_({
    kind: kind,
    name: who.name,
    email: who.email,
    nonce: nonce,
    exp: Date.now() + LINE_STATE_TTL_MS,
  });

  const url = LINE_AUTHORIZE_URL +
    '?response_type=code' +
    '&client_id=' + encodeURIComponent(lineLoginId_()) +
    '&redirect_uri=' + encodeURIComponent(redirectUri) +
    '&state=' + encodeURIComponent(state) +
    '&scope=' + encodeURIComponent('openid profile') +
    '&nonce=' + encodeURIComponent(nonce);

  return jsonOut_({ ok: true, url: url });
}

/* ------------------------------------------------------------
 * 2. LINE から戻ってきたところ
 * ---------------------------------------------------------- */

/** GET /exec?code=...&state=...（LINE Login のコールバック） */
function handleLineLinkCallback_(p) {
  if (p.error) {
    return lineLinkPage_(false, '已取消連結',
      'LINE 端取消了授權（' + p.error + '），沒有做任何變更。');
  }

  const st = verifyState_(p.state);
  if (!st) {
    return lineLinkPage_(false, '連結逾時',
      '這個連結畫面已經過期（或網址被改過）。請回到申請頁重新按一次「連結 LINE 帳號」。');
  }
  if (!lineLoginReady_()) {
    return lineLinkPage_(false, '尚未設定', '後端還沒設定 LINE Login 的頻道資訊，請聯絡店長。');
  }

  const token = lineExchangeCode_(p.code);
  if (!token.ok) {
    return lineLinkPage_(false, '連結失敗',
      '向 LINE 換取憑證時失敗（' + token.error + '）。請稍後再試一次。');
  }

  const claims = lineVerifyIdToken_(token.idToken, st.nonce);
  if (!claims.ok) {
    return lineLinkPage_(false, '連結失敗',
      '無法驗證 LINE 的登入憑證（' + claims.error + '）。請重新操作一次。');
  }

  // 管理員が「提出通知の宛先」を登録しにきた場合。班表の姓名とは無関係なので
  // 対照表ではなく Script Properties に入れる。
  if (st.kind === 'admin') {
    props_().setProperties({
      LINE_ADMIN_USER_ID: claims.userId,
      LINE_ADMIN_EMAIL: st.email || '',
    }, false);
    return lineLinkPage_(true, '通知設定完成',
      '員工送出希望排班時，會通知到你的 LINE' +
      (claims.displayName ? '（' + claims.displayName + '）' : '') + '。',
      '請確認你已經把這個官方帳號「加為好友」，否則訊息不會送達。' +
      '加好友之後，回管理頁按「發送測試通知」確認真的收得到。');
  }

  const saved = linkLineUser_(st.name, claims.userId, claims.displayName);
  if (!saved.ok) {
    return lineLinkPage_(false, '連結失敗', '寫入對照表時失敗：' + saved.error);
  }

  // 同じプロバイダー配下でないと userId が噛み合わない。ここで実際に
  // 群組の名簿を引いてみて、駄目なら設定ミスを疑えるようにしておく。
  let warn = '';
  if (isSet_(lineTargetId_()) && isSet_(lineToken_())) {
    if (!lineDisplayName_(lineTargetId_(), claims.userId)) {
      warn = '不過，在提醒用的 LINE 群組裡找不到這個帳號。' +
        '請確認你已經加入那個群組；如果確定有加入，請告訴店長' +
        '「LINE Login 頻道可能跟官方帳號不在同一個 provider 底下」。';
    }
  }

  return lineLinkPage_(true, '連結完成',
    '已經把「' + st.name + '」跟你的 LINE 帳號' +
    (claims.displayName ? '（' + claims.displayName + '）' : '') +
    '對應起來了。之後忘記填班表時，提醒訊息會直接 @ 你。', warn);
}

/** 認可コード → トークン（id_token だけ使う） */
function lineExchangeCode_(code) {
  if (!code) return { ok: false, error: 'missing_code' };

  let res;
  try {
    res = UrlFetchApp.fetch(LINE_TOKEN_URL, {
      method: 'post',
      payload: {
        grant_type: 'authorization_code',
        code: code,
        redirect_uri: webAppUrl_(),
        client_id: lineLoginId_(),
        client_secret: lineLoginSecret_(),
      },
      muteHttpExceptions: true,
    });
  } catch (err) {
    return { ok: false, error: 'request_failed' };
  }

  if (res.getResponseCode() !== 200) {
    console.error('LINE token exchange failed: ' + res.getContentText().slice(0, 300));
    return { ok: false, error: 'http_' + res.getResponseCode() };
  }

  let body;
  try {
    body = JSON.parse(res.getContentText());
  } catch (err) {
    return { ok: false, error: 'bad_json' };
  }
  if (!body.id_token) return { ok: false, error: 'no_id_token' };
  return { ok: true, idToken: body.id_token };
}

/**
 * id_token を LINE の verify エンドポイントに投げて検証してもらう。
 * 署名・有効期限・aud（＝自分のチャネル）・nonce をまとめて見てくれるので、
 * こちら側で JWT を自前検証する必要がない。
 */
function lineVerifyIdToken_(idToken, nonce) {
  // nonce は LINE Login（こちらが nonce を仕込んだ場合）だけ照合する。
  // LIFF の id_token には自分で仕込んだ nonce が無いので、渡さない。
  const payload = { id_token: idToken, client_id: lineLoginId_() };
  if (nonce) payload.nonce = nonce;

  let res;
  try {
    res = UrlFetchApp.fetch(LINE_VERIFY_URL, {
      method: 'post',
      payload: payload,
      muteHttpExceptions: true,
    });
  } catch (err) {
    return { ok: false, error: 'request_failed' };
  }

  if (res.getResponseCode() !== 200) {
    console.error('LINE id_token verify failed: ' + res.getContentText().slice(0, 300));
    return { ok: false, error: 'http_' + res.getResponseCode() };
  }

  let claims;
  try {
    claims = JSON.parse(res.getContentText());
  } catch (err) {
    return { ok: false, error: 'bad_json' };
  }
  if (!claims.sub) return { ok: false, error: 'no_sub' };

  return { ok: true, userId: claims.sub, displayName: String(claims.name || '').trim() };
}

/**
 * 姓名 ↔ userId を 1 対 1 に保つ書き込み。
 * 同じ姓名の古い行（機種変更で LINE アカウントが変わった等）と、
 * 同じ userId で別の姓名になっている行を先に消してから書く。
 */
function linkLineUser_(name, userId, displayName) {
  if (!name || !userId) return { ok: false, error: 'missing_name_or_user_id' };

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return { ok: false, error: 'busy_try_again' };
  try {
    const sh = lineLinkSheet_(true);

    // 下の行から消さないと行番号がずれる
    readLineLinks_()
      .filter(function (l) { return l.name === name && l.userId !== userId; })
      .sort(function (a, b) { return b.row - a.row; })
      .forEach(function (l) { sh.deleteRow(l.row); });

    saveLineLink_(userId, displayName, name);
    SpreadsheetApp.flush();
    return { ok: true };
  } finally {
    lock.releaseLock();
  }
}

/** POST { action:'unlinkLine' }（員工本人のみ） */
function handleUnlinkLine_(who) {
  if (who.role !== 'employee') return jsonOut_({ ok: false, error: 'employee_only' });

  const sh = lineLinkSheet_(false);
  if (!sh) return jsonOut_({ ok: true, removed: 0 });

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return jsonOut_({ ok: false, error: 'busy_try_again' });
  try {
    const rows = readLineLinks_()
      .filter(function (l) { return l.name === who.name; })
      .sort(function (a, b) { return b.row - a.row; });
    rows.forEach(function (l) { sh.deleteRow(l.row); });
    SpreadsheetApp.flush();
    return jsonOut_({ ok: true, removed: rows.length });
  } finally {
    lock.releaseLock();
  }
}

/* ------------------------------------------------------------
 * 結果ページ（LINE から戻ってきた人がここに着地する）
 * ---------------------------------------------------------- */

function escapeHtml_(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function lineLinkPage_(ok, title, message, warn) {
  const back = appUrl_();
  const accent = ok ? '#4c7a5e' : '#c7402c';

  const html = [
    '<!DOCTYPE html><html lang="zh-Hant"><head><meta charset="UTF-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>' + escapeHtml_(title) + '</title>',
    '<style>',
    'body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;',
    'background:#0e1713;font-family:"Noto Sans TC",system-ui,sans-serif;color:#241c14;padding:20px;}',
    '.card{background:#f7f1e3;border-radius:14px;padding:26px 22px;max-width:380px;width:100%;',
    'box-shadow:0 0 40px rgba(0,0,0,.45);text-align:center;}',
    '.mark{font-size:34px;line-height:1;margin-bottom:10px;}',
    'h1{font-size:18px;margin:0 0 12px;color:' + accent + ';}',
    'p{font-size:13px;line-height:1.85;color:#4a4136;margin:0 0 14px;}',
    '.warn{background:#efe6d1;border:1.5px dashed #d9cdb0;border-radius:9px;padding:10px 12px;',
    'font-size:11.5px;line-height:1.7;text-align:left;}',
    'a.btn{display:block;background:#c7402c;color:#f7f1e3;text-decoration:none;font-weight:700;',
    'font-size:14px;padding:13px 20px;border-radius:9px;box-shadow:0 3px 0 #9c2f1f;margin-top:16px;}',
    '</style></head><body><div class="card">',
    '<div class="mark">' + (ok ? '🔗' : '⚠️') + '</div>',
    '<h1>' + escapeHtml_(title) + '</h1>',
    '<p>' + escapeHtml_(message) + '</p>',
    warn ? '<div class="warn">' + escapeHtml_(warn) + '</div>' : '',
    isSet_(back) ? '<a class="btn" href="' + escapeHtml_(back) + '">回到排班申請頁</a>'
                 : '<p>可以關閉這個畫面了。</p>',
    '</div></body></html>',
  ].join('');

  return HtmlService.createHtmlOutput(html)
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

/* ============================================================
 * LINE での身分驗證（LIFF から来る id_token）
 * ------------------------------------------------------------
 * Google アカウントを持たない従業員がいるため、員工側の入口を
 * 「LINE のリッチメニュー → LIFF」に移す。LIFF の中では
 * liff.getIDToken() が LINE の ID Token を返すので、それを
 * そのまま API に載せてもらい、ここで検証する。
 *
 * Google 経路との違いは「何で人を特定するか」だけ：
 *   Google … 檢證済み Email → 試算表 C 欄
 *   LINE  … 檢證済み userId → 「LINE綁定」分頁
 * 特定できたあとは同じ「姓名」に収束するので、班表の読み書きから
 * 先のロジックは一切変わらない。
 *
 * ⚠ LIFF の id_token の aud は **LINE ログインチャネルのチャネル ID**。
 * つまり LIFF は LINE_LOGIN_CHANNEL_ID と同じチャネルの配下に
 * 作られている必要がある（Messaging API チャネル側に作ると合わない）。
 * ========================================================== */

/**
 * LINE の id_token を検証して userId を返す。
 *
 * 1 回のページ表示で whoami / getWeek / getMonthHours と複数回叩かれるので、
 * Google 側と同じように短時間キャッシュして LINE への問い合わせを減らす。
 */
function verifyLineIdToken_(idToken) {
  if (!idToken) return { ok: false, error: 'missing_id_token' };
  if (!isSet_(lineLoginId_())) return { ok: false, error: 'line_login_not_configured' };

  const cache = CacheService.getScriptCache();
  const digest = Utilities.base64EncodeWebSafe(
    Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, idToken)
  );
  const cacheKey = 'ltok_' + digest;
  const badKey = 'ltokbad_' + digest;

  const cached = cache.get(cacheKey);
  if (cached) return { ok: true, userId: cached };
  if (cache.get(badKey)) return { ok: false, error: 'invalid_token' };

  // LINE の verify へ出る前の下見。Google 側と同じ理由（UrlFetch の
  // 1 日上限を外から削られないようにする）。詳細は peekJwtClaims_ を参照。
  const peek = peekJwtClaims_(idToken);
  if (!peek.ok) {
    cache.put(badKey, '1', BAD_TOKEN_CACHE_SEC);
    return { ok: false, error: 'invalid_token' };
  }
  if (String(peek.claims.aud || '') !== String(lineLoginId_())) {
    cache.put(badKey, '1', BAD_TOKEN_CACHE_SEC);
    return { ok: false, error: 'invalid_token' };
  }
  const peekExp = Number(peek.claims.exp || 0) * 1000;
  if (!peekExp || peekExp <= Date.now()) return { ok: false, error: 'token_expired' };

  // Google 側と同じブレーカー（UrlFetch の枠は両方で共有している）
  if (verifyBreakerOpen_(cache)) return { ok: false, error: 'verify_throttled' };

  const claims = lineVerifyIdToken_(idToken);   // nonce なしで検証
  if (!claims.ok) {
    cache.put(badKey, '1', BAD_TOKEN_CACHE_SEC);
    noteVerifyFailure_(cache);
    // LINE の verify は期限切れも 400 で返す。前端が再取得すべきケースなので
    // Google 側と同じ語彙（token_expired / invalid_token）に寄せておく。
    return { ok: false, error: claims.error === 'http_400' ? 'invalid_token' : 'token_verify_failed' };
  }

  cache.put(cacheKey, claims.userId, 300);
  return { ok: true, userId: claims.userId, displayName: claims.displayName };
}

/** userId → 姓名（「LINE綁定」分頁の逆引き）。見つからなければ空文字 */
function lineNameByUserId_(userId) {
  if (!userId) return '';
  const hit = readLineLinks_().find(function (l) { return l.userId === userId; });
  return hit ? hit.name : '';
}

/**
 * LINE 経路の身分解決。返り値の形は resolveIdentity_ と揃えてあるので、
 * 呼び出し側（各 handler）は Google 経路との違いを意識しなくてよい。
 *
 * 管理員にはならない：ADMIN_EMAILS は Email 基準の判定で、LINE には
 * Email が無いため。管理頁は従来どおり Google ログイン専用。
 */
function resolveLineIdentity_(idToken) {
  const v = verifyLineIdToken_(idToken);
  if (!v.ok) return { ok: false, error: v.error };

  const sheet = rosterSheet_();
  if (!sheet) return { ok: false, error: 'roster_sheet_not_found' };

  const roster = getRoster_(sheet);
  const name = lineNameByUserId_(v.userId);
  const me = name ? roster.find(function (p) { return p.name === name; }) : null;

  if (me) {
    return {
      ok: true,
      auth: 'line',
      lineUserId: v.userId,
      email: '',
      // LINE 経由では管理者権限そのものは与えない。名簿の C 欄 Email が
      // ADMIN_EMAILS にある人にだけ「管理頁への導線を出すか」を返す。
      // 導線を出すこと自体は何の権限も与えない —— admin.html 側は結局
      // Google ログインで ADMIN_EMAILS を確かめるので、ここが偽っていても
      // 管理頁には入れない。だから姓名の自己申告があっても昇格はしない。
      isAdmin: false,
      canOpenAdmin: !!(me.email && getAdminEmails_().indexOf(me.email) !== -1),
      role: 'employee',
      name: me.name,
      roleTitle: me.role,
      row: me.row,
    };
  }

  // 対照表に居ない（＝この LINE アカウントは初めて）。
  // 姓名の一覧はここで返さない：LIFF は LINE アカウントがあれば誰でも
  // 開けるため、返せば従業員の実名がそのまま外に出る。本人に班表どおりの
  // 姓名を打ってもらい、綁定碼で本人確認する（linkLineAccount_）。
  return {
    ok: true,
    auth: 'line',
    lineUserId: v.userId,
    lineDisplayName: v.displayName || '',
    email: '',
    isAdmin: false,
    role: 'unregistered',
    name: '',
  };
}

/**
 * LINE 経路の初回綁定：選ばれた姓名とこの userId を対照表に書く。
 * Google 経路が C 欄に Email を書くのと同じ役目。
 */
function linkLineAccount_(who, body) {
  const name = String(body.name || '').trim();
  if (!name) return jsonOut_({ ok: false, error: 'missing name' });

  // 綁定碼：姓名を知っているだけでは他人を名乗れないようにする唯一の関門。
  // LIFF は LINE アカウントがあれば誰でも開けるため、ここは必須。
  if (!isSet_(joinCode_())) return jsonOut_({ ok: false, error: 'join_code_not_configured' });
  if (joinAttemptsLeft_(who) <= 0) return jsonOut_({ ok: false, error: 'too_many_attempts' });
  if (!checkJoinCode_(body.code)) {
    const failed = countJoinFailure_(who);
    return jsonOut_({
      ok: false,
      error: failed >= JOIN_FAIL_LIMIT ? 'too_many_attempts' : 'invalid_join_code',
      attemptsLeft: Math.max(0, JOIN_FAIL_LIMIT - failed),
    });
  }

  const sheet = rosterSheet_();
  if (!sheet) return jsonOut_({ ok: false, error: 'roster_sheet_not_found' });

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return jsonOut_({ ok: false, error: 'busy_try_again' });
  try {
    const target = getRoster_(sheet).find(function (p) { return p.name === name; });
    if (!target) return jsonOut_({ ok: false, error: 'staff_not_found' });

    // 先に押さえた人が居たら奪わせない（Google 経路の name_already_linked と同じ）
    const links = readLineLinks_();
    if (links.some(function (l) { return l.name === name && l.userId !== who.lineUserId; })) {
      return jsonOut_({ ok: false, error: 'name_already_linked' });
    }

    const saved = linkLineUser_(name, who.lineUserId, who.lineDisplayName || '');
    if (!saved.ok) return jsonOut_({ ok: false, error: saved.error });

    return jsonOut_({ ok: true, name: name, roleTitle: target.role });
  } finally {
    lock.releaseLock();
  }
}

/* ============================================================
 * doGet
 * ========================================================== */

/**
 * GET /exec?action=ping
 * GET /exec?action=bootstrap&dates=...&id_token=...&token=...  ← 員工頁の初回はこれ 1 本
 * GET /exec?action=whoami&id_token=...&token=...
 * GET /exec?action=getWeek&dates=2026-08-31,...&id_token=...&token=...
 * GET /exec?action=getMonthHours&id_token=...&token=...[&nextWeekDates=...]
 * GET /exec?action=getAdminRoster&id_token=...&token=...
 * GET /exec?action=getReminderConfig&id_token=...&token=...
 * GET /exec?action=startLineLink&id_token=...&token=...
 *
 * 例外：/exec?code=...&state=... は LINE Login のコールバック。
 * 上の共通認証は通さず、state の署名で「誰の連携か」を確かめる。
 */
function doGet(e) {
  try {
    const p = (e && e.parameter) || {};
    const action = p.action || 'ping';

    // LINE Login のコールバック（本人のブラウザが LINE から飛ばされてくる）。
    // API_TOKEN も Google の id_token も持っていないので、ここで先に受ける。
    // 誰の連携かは state の署名で確かめる。
    if (p.state && (p.code || p.error)) return handleLineLinkCallback_(p);

    if (action === 'ping') {
      return jsonOut_({
        ok: true,
        message: 'Ming Ramen Bar Shift API is running',
        version: CODE_VERSION,
      });
    }

    if (!checkSharedToken_(p.token)) {
      return jsonOut_({ ok: false, error: 'unauthorized' });
    }

    // auth=line なら LIFF から来た LINE の id_token として検証する
    const who = resolveIdentity_(p.id_token, p.auth);
    if (!who.ok) return jsonOut_({ ok: false, error: who.error });

    if (action === 'bootstrap') return handleBootstrap_(who, p);
    if (action === 'whoami') return handleWhoami_(who);
    if (action === 'getWeek') return handleGetWeek_(who, p);
    if (action === 'getMonthHours') return handleGetMonthHours_(who, p);
    if (action === 'getMonthRanking') return handleGetMonthRanking_(who, p);
    if (action === 'getPaySim') return handleGetPaySim_(who, p);
    if (action === 'getConfirmedWeek') return handleGetConfirmedWeek_(who, p);
    if (action === 'getAdminRoster') return handleGetAdminRoster_(who);
    if (action === 'getReminderConfig') return handleGetReminderConfig_(who);
    if (action === 'startLineLink') return handleStartLineLink_(who, p);
    if (action === 'getAutoShiftConfig') return handleGetAutoShiftConfig_(who);

    return jsonOut_({ ok: false, error: 'unknown action' });
  } catch (err) {
    return jsonOut_({ ok: false, error: String(err) });
  }
}

/**
 * GET ?action=bootstrap&dates=...
 *
 * 員工頁を開いたときに要る 3 つ（身分 / 週の班表 / 今月の累計）を 1 回で返す。
 *
 * なぜまとめるか：`/exec` は 1 往復あたり 1〜2 秒かかる（リダイレクトを
 * 挟むプラットフォームの都合で、処理内容とは関係なく発生する）。
 * 以前は whoami → getWeek → getMonthHours と 3 回叩いていたので、
 * 待ち時間のほとんどが往復そのものだった。
 * ID Token の検証も名簿の読み取りも 1 回で済むぶん、後端側も軽くなる。
 *
 * 管理頁は別の組み立て（adminWeek_）を使うので、ここでは員工ぶんだけ返す。
 */
function handleBootstrap_(who, p) {
  const out = { ok: true, who: whoamiData_(who) };

  // 未綁定・純管理員は班表を持たない。身分だけ返して前端に判断させる。
  if (who.role !== 'employee') return jsonOut_(out);

  const dates = String(p.dates || '')
    .split(',').map(function (s) { return s.trim(); }).filter(Boolean);
  if (dates.length) out.week = employeeWeekData_(who, dates);

  // 「今週のシフト（確定）」。thisDates が付いているときだけ同梱する
  const thisDates = String(p.thisDates || '')
    .split(',').map(function (s) { return s.trim(); }).filter(Boolean);
  if (thisDates.length) out.confirmed = confirmedWeekData_(thisDates);

  out.month = monthHoursData_(who, {});
  out.ranking = monthRankingData_(who, {});
  out.paySim = paySimData_(who, {});
  return jsonOut_(out);
}

function handleWhoami_(who) {
  return jsonOut_(whoamiData_(who));
}

/**
 * whoami の中身だけを組み立てる（JSON で包まない）。
 * bootstrap が同じ内容を 1 つの応答に同梱できるようにするため、
 * 「データを作る」と「返す」を分けてある。
 */
function whoamiData_(who) {
  const out = {
    ok: true,
    role: who.role,
    isAdmin: !!who.isAdmin,
    email: who.email,
    name: who.name || '',
  };
  out.auth = who.auth || 'google';
  if (who.role === 'employee') {
    out.roleTitle = who.roleTitle || '';
    // LINE 連携の導線を出すかどうかを員工頁が判断できるようにする。
    // LIFF から来ている場合は当然すでに紐付いているので、導線は出さない。
    out.lineLoginReady = who.auth === 'line' ? false : lineLoginReady_();
    out.lineLinked = who.auth === 'line' ? true : !!lineUserIdMap_()[who.name];
    // 管理頁への導線を出すかどうか（権限ではない。LIFF 版の選択画面用）
    out.canOpenAdmin = !!who.canOpenAdmin;
  }
  return out;
}

/**
 * 一般員工：回自己那一列，外加「全體同事當天的班別」（唯讀，不能改別人的）。
 * 另外標出「與自己重疊」的那幾位，給前端標色用。
 * 管理員：回傳全員完整班表（唯讀）。
 */
function handleGetWeek_(who, p) {
  if (who.role === 'unregistered') return jsonOut_({ ok: false, error: 'not_registered' });

  const datesParam = p.dates;
  if (!datesParam) return jsonOut_({ ok: false, error: 'missing dates' });
  const dates = datesParam.split(',').map(function (s) { return s.trim(); }).filter(Boolean);

  // admin.html は view=admin を付けてくる。員工頁（無此參數）では、
  // 店長も「自分の班表＋重なる同僚」だけを見る員工視角になる。
  if (who.isAdmin && (p.view === 'admin' || who.role !== 'employee')) {
    return adminWeek_(dates);
  }
  if (who.role === 'employee') return employeeWeek_(who, dates);
  return jsonOut_({ ok: false, error: 'not_registered' });
}

function adminWeek_(dates) {
  const result = {};
  // 一週可能跨兩個月份分頁，各分頁的名單長度未必相同，逐日各自取名單
  const seen = {};
  const merged = [];
  let firstSheet = null;   // 管理頁「在試算表開啟」連結用

  dates.forEach(function (dateStr) {
    const loc = locateDate_(dateStr);
    if (!loc) { result[dateStr] = { __error: 'sheet_or_date_not_found' }; return; }
    if (!firstSheet) firstSheet = loc.sheet;

    const roster = getRoster_(loc.sheet);
    if (!roster.length) { result[dateStr] = {}; return; }

    const colValues = loc.sheet
      .getRange(STAFF_START_ROW, loc.col, roster.length, 1)
      .getDisplayValues();

    const dayData = {};
    roster.forEach(function (person, i) {
      dayData[person.name] = colValues[i][0] || '';
      if (!seen[person.name]) {
        seen[person.name] = true;
        merged.push({ name: person.name, role: person.role, email: person.email });
      }
    });
    result[dateStr] = dayData;
  });

  return jsonOut_({
    ok: true,
    role: 'admin',
    roster: merged,
    data: result,
    // 管理頁はこの 1 本だけで描けるようにする（名單も含めて返す）
    sheetName: firstSheet ? firstSheet.getName() : '',
    sheetUrl: firstSheet ? sheetUrl_(firstSheet) : ss_().getUrl(),
  });
}

/** 某個分頁的直接連結（#gid=... 會直接開在那一頁） */
function sheetUrl_(sheet) {
  return ss_().getUrl() + '#gid=' + sheet.getSheetId();
}

function employeeWeek_(who, dates) {
  return jsonOut_(employeeWeekData_(who, dates));
}

/** employeeWeek_ の中身（bootstrap から同梱するために分けてある） */
/**
 * ある 1 日について「自分の班別」と「同僚全員の班別」を出す。
 * `matches` は、その中から「自分と重なる」同僚だけを抜き出したもの
 * （前端でそのセルだけ標色するために使う。要約パネルもこれを見る）。
 *
 * 全員分と言っても、返すのは姓名・職稱・班別の文字だけ（Email は含まない）。
 *
 * 日ごとに独立しているので、1 日だけ書き換えたときはその日だけ計算し
 * 直せば足りる（submitShift がそのために使う）。列を 1 本読むだけなので、
 * 週ぜんぶを読み直すより軽い。
 *
 * 見つからない日は null。
 */
function dayOverlapData_(who, dateStr) {
  const loc = locateDate_(dateStr);
  if (!loc) return null;

  const roster = getRoster_(loc.sheet);
  if (!roster.length) return { mine: '', matches: [], all: [] };

  const colValues = loc.sheet
    .getRange(STAFF_START_ROW, loc.col, roster.length, 1)
    .getDisplayValues();

  let meIndex = -1;
  for (let i = 0; i < roster.length; i++) {
    if (roster[i].name === who.name) { meIndex = i; break; }
  }
  const myRaw = meIndex === -1 ? '' : (colValues[meIndex][0] || '');
  const myShift = parseShiftCell_(myRaw);
  const myRange = (myShift && !myShift.off)
    ? [toMin_(myShift.start), toMin_(myShift.end)]
    : null;

  const all = [];
  const matches = [];
  roster.forEach(function (person, i) {
    if (person.name === who.name) return;
    const shift = parseShiftCell_(colValues[i][0]);
    all.push({ name: person.name, role: person.role, text: shift ? shift.text : '' });
    if (myRange && shift && !shift.off &&
        rangesOverlap_(myRange, [toMin_(shift.start), toMin_(shift.end)])) {
      matches.push({ name: person.name, role: person.role, text: shift.text });
    }
  });
  return { mine: myRaw, matches: matches, all: all };
}

function employeeWeekData_(who, dates) {
  const mine = {};
  const overlaps = {};
  const all = {};
  const errors = {};
  const seen = {};
  const roster = [];

  dates.forEach(function (dateStr) {
    const day = dayOverlapData_(who, dateStr);
    if (!day) { errors[dateStr] = 'sheet_or_date_not_found'; mine[dateStr] = ''; return; }
    mine[dateStr] = day.mine;
    if (day.matches.length) overlaps[dateStr] = day.matches;
    all[dateStr] = day.all;
    day.all.forEach(function (p) {
      if (seen[p.name]) return;
      seen[p.name] = true;
      roster.push({ name: p.name, role: p.role });
    });
  });

  return {
    ok: true,
    role: 'employee',
    me: { name: who.name, role: who.roleTitle || '' },
    mine: mine,
    overlaps: overlaps,
    all: all,
    roster: roster,
    errors: errors,
  };
}

/* ============================================================
 * 確定シフト（セルの背景色で判定）
 * ------------------------------------------------------------
 * 店長が試算表のセルに色を付けたら「確定」。
 *   灰色        … 排休（確定した休み）
 *   黄色 / 緑   … 確定（どちらも同じ扱い）
 *   色なし(白)  … 未確定。員工には見せない
 * 色は別に保存せず、読むたびにセルから判定する。だから急な変更も
 * 試算表の色を付け替えるだけで次の読み込みから反映される。
 * ========================================================== */

/** '#rrggbb' → 'off' | 'confirmed' | ''（未確定） */
function cellColorStatus_(hex) {
  const m = String(hex || '').trim().toLowerCase().match(/^#([0-9a-f]{6})$/);
  if (!m) return '';
  const r = parseInt(m[1].slice(0, 2), 16) / 255;
  const g = parseInt(m[1].slice(2, 4), 16) / 255;
  const b = parseInt(m[1].slice(4, 6), 16) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (l >= 0.97) return '';                       // 白（色なし）
  const sat = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  if (sat < 0.12) return 'off';                   // 灰色
  let h;
  if (d === 0) h = 0;
  else if (max === r) h = 60 * (((g - b) / d + 6) % 6);
  else if (max === g) h = 60 * ((b - r) / d + 2);
  else h = 60 * ((r - g) / d + 4);
  // 黄色〜黄緑〜緑（パレットの濃淡の差を吸収するため範囲で見る）
  if (h >= 38 && h <= 170) return 'confirmed';
  return '';                                      // それ以外の色は未確定扱い
}

function handleGetConfirmedWeek_(who, p) {
  if (who.role !== 'employee') return jsonOut_({ ok: false, error: 'employee_only' });
  const dates = String(p.dates || '')
    .split(',').map(function (s) { return s.trim(); }).filter(Boolean);
  if (!dates.length) return jsonOut_({ ok: false, error: 'missing dates' });
  return jsonOut_(confirmedWeekData_(dates));
}

/**
 * 指定した日付の「確定済みセルだけ」を返す。
 * data[date][name] = { status:'off'|'confirmed', text } 。未確定のセルは含めない。
 * 返すのは姓名・職稱・班別だけ（Email は含まない）。
 */
function confirmedWeekData_(dates) {
  const data = {};
  const errors = {};
  const roster = [];
  const seen = {};

  // 同じ分頁の日付はまとめて 1 回で読む（一週間は列が連続しているので）
  const bySheet = {};
  dates.forEach(function (dateStr) {
    data[dateStr] = {};
    const loc = locateDate_(dateStr);
    if (!loc) { errors[dateStr] = 'sheet_or_date_not_found'; return; }
    const key = loc.sheet.getName();
    if (!bySheet[key]) bySheet[key] = { sheet: loc.sheet, items: [] };
    bySheet[key].items.push({ dateStr: dateStr, col: loc.col });
  });

  Object.keys(bySheet).forEach(function (key) {
    const sheet = bySheet[key].sheet;
    const items = bySheet[key].items;
    const people = getRoster_(sheet);
    if (!people.length) return;

    const cols = items.map(function (it) { return it.col; });
    const minCol = Math.min.apply(null, cols);
    const maxCol = Math.max.apply(null, cols);
    const range = sheet.getRange(STAFF_START_ROW, minCol, people.length, maxCol - minCol + 1);
    const values = range.getDisplayValues();
    const colors = range.getBackgrounds();

    people.forEach(function (person, i) {
      if (!seen[person.name]) {
        seen[person.name] = true;
        roster.push({ name: person.name, role: person.role });
      }
      items.forEach(function (it) {
        const c = it.col - minCol;
        const status = cellColorStatus_(colors[i][c]);
        if (!status) return;
        const raw = values[i][c];
        if (status === 'off') {
          data[it.dateStr][person.name] = { status: 'off', text: '休' };
          return;
        }
        const shift = parseShiftCell_(raw);
        // 時間として読めない文字（「公休」など）は、そのまま見せる
        const text = shift ? (shift.off ? '休' : shift.text) : String(raw || '').trim();
        data[it.dateStr][person.name] = { status: shift && shift.off ? 'off' : 'confirmed', text: text };
      });
    });
  });

  return { ok: true, roster: roster, data: data, errors: errors };
}

/**
 * 本月「至今」已排定的總時數（排休不計）。
 * 可另帶 nextWeekDates=YYYY-MM-DD,... 一併算出「下週希望排班」小計。
 */
function handleGetMonthHours_(who, p) {
  if (who.role !== 'employee') return jsonOut_({ ok: false, error: 'employee_only' });
  return jsonOut_(monthHoursData_(who, p));
}

/**
 * ?month=YYYY-MM の解釈と「今月は今日まで／過去の月は丸ごと」の規則。
 * monthHoursData_ と monthRankingData_ の両方がここを通ることで、
 * 2 つの集計が同じ月・同じ「今日まで」を見ることを保証する。
 */
function resolveMonthWindow_(p) {
  const now = new Date();
  let year = now.getFullYear();
  let month = now.getMonth() + 1;

  // ?month=YYYY-MM が付いていればその月を集計する（無ければ今月）。
  // 員工頁の左のプルダウンで過去の月を見るためのもの。
  const asked = String((p && p.month) || '').match(/^(\d{4})-(\d{1,2})$/);
  if (asked && Number(asked[2]) >= 1 && Number(asked[2]) <= 12) {
    year = Number(asked[1]);
    month = Number(asked[2]);
  }

  // 今月は「今日まで」。過ぎた月（と先の月）はその月まるごと数える。
  const isCurrent = (year === now.getFullYear() && month === now.getMonth() + 1);
  const lastDay = new Date(year, month, 0).getDate();
  const today = isCurrent ? now.getDate() : lastDay;

  return { year: year, month: month, isCurrent: isCurrent, today: today, lastDay: lastDay };
}

/**
 * 月の分頁から、全員ぶんの「今月・throughDay まで」の時數を 1 回の読み取りで作る。
 * monthHoursData_（自分の 1 件）と monthRankingData_（全員のランキング）が
 * 同じ関数の上に乗ることで、2 つの数字が食い違わないようにする。
 */
function monthMinutesByPerson_(sheet, throughDay) {
  const people = getRoster_(sheet);
  if (!people.length) return [];

  const lastCol = sheet.getLastColumn();
  const header = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
  const rows = sheet.getRange(STAFF_START_ROW, 1, people.length, lastCol).getDisplayValues();

  return people.map(function (person, i) {
    const rowValues = rows[i];
    let minutes = 0, days = 0, offDays = 0;
    for (let c = 0; c < header.length; c++) {
      const day = Number(header[c]);
      if (!day || day < 1 || day > throughDay) continue;
      const shift = parseShiftCell_(rowValues[c]);
      if (!shift) continue;
      if (shift.off) { offDays++; continue; }
      const mins = shiftMinutes_(shift);
      if (mins > 0) { minutes += mins; days++; }
    }
    return { name: person.name, role: person.role, minutes: minutes, days: days, offDays: offDays };
  });
}

/**
 * 薪資模擬の「確定実績」。本人の1行だけを読み、背景色が確定（黄・緑）かつ
 * 時刻2つが読める列だけを拾う（排休・未確定・跨月ミラー列は除外）。
 * monthMinutesByPerson_ と違い全員ぶんではなく1人・1回の読み取りに絞る
 * （getDisplayValues/getBackgrounds を1行だけ呼ぶ。§5 のコスト方針）。
 * 名簿に本人がいなければ null（0件確定の月と区別するため）。
 */
function confirmedMonthEntries_(sheet, name, throughDay) {
  const person = getRoster_(sheet).find(function (p) { return p.name === name; });
  if (!person) return null;

  const lastCol = sheet.getLastColumn();
  const header = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
  const range = sheet.getRange(person.row, 1, 1, lastCol);
  const values = range.getDisplayValues()[0];
  const colors = range.getBackgrounds()[0];

  const entries = [];
  for (let c = 0; c < header.length; c++) {
    const day = Number(header[c]);
    if (!day || day < 1 || day > throughDay) continue;
    if (cellColorStatus_(colors[c]) !== 'confirmed') continue;
    const shift = parseShiftCell_(values[c]);
    if (!shift || shift.off) continue;
    const mins = shiftMinutes_(shift);
    if (mins <= 0) continue;
    entries.push({ day: day, start: shift.start, end: shift.end, minutes: mins });
  }
  return entries;
}

/** handleGetMonthHours_ の中身（bootstrap から同梱するために分けてある） */
function monthHoursData_(who, p) {
  const win = resolveMonthWindow_(p);
  const year = win.year, month = win.month;

  const out = {
    ok: true,
    month: year + '-' + pad2_(month),
    isCurrentMonth: win.isCurrent,
    availableMonths: availableMonths_(),
    throughDay: win.today,
    minutes: 0,
    hours: 0,
    days: 0,
    offDays: 0,
  };

  const sheet = monthSheet_(year, month);
  if (!sheet) {
    out.note = 'month_sheet_not_found';
  } else {
    const me = monthMinutesByPerson_(sheet, win.today).find(function (r) { return r.name === who.name; });
    if (!me) {
      out.note = 'staff_not_found_in_month_sheet';
    } else {
      out.minutes = me.minutes;
      out.days = me.days;
      out.offDays = me.offDays;
    }
  }
  out.hours = round1_(out.minutes / 60);

  if (p.nextWeekDates) {
    out.nextWeek = weekSubtotal_(who, p.nextWeekDates.split(','));
  }
  return out;
}

/**
 * チップは排班時數の比率で分けているので、職稱に「正職」「支援」を
 * **含まない**人を対象とする（「PT と書いてある人」ではなく）。組長や
 * 職稱空欄の人を取りこぼさないため。正職・支援の表記を変えたら対象が
 * 変わる点に注意（支援も店長の指示でチップ対象外）。
 */
function isTipShareStaff_(role) {
  const r = String(role || '');
  return !r.includes('正職') && !r.includes('支援');
}

/**
 * [{name, role, minutes, days}] を受けて rank を振る。
 * minutes の降順、同じなら姓名順。同数は同順位、次は人数ぶん飛ばす（1,2,2,4）。
 */
function rankRows_(rows) {
  const sorted = rows.slice().sort(function (a, b) {
    if (b.minutes !== a.minutes) return b.minutes - a.minutes;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });

  let rank = 0;
  let prevMinutes = null;
  return sorted.map(function (row, i) {
    if (prevMinutes === null || row.minutes !== prevMinutes) {
      rank = i + 1;
      prevMinutes = row.minutes;
    }
    return Object.assign({}, row, { rank: rank });
  });
}

/**
 * ランキングの 1 行を前端向けに詰め直す。name/role/hours/days/rank/isMe だけ。
 * getRoster_() の行は email を持っているので、展開して渡さず 1 つずつ詰める
 * （confirmedWeekData_ が同じ理由で同じことをしている）。
 */
function rankingPublicRow_(r, isMe) {
  return { name: r.name, role: r.role, hours: round1_(r.minutes / 60), days: r.days, rank: r.rank, isMe: isMe };
}

/**
 * myRank が null になった理由。rows に出ない理由が「正職だから対象外」なのか
 * 「名簿にそもそもいない（該月分頁に名前がない）」なのかで前端の文面が変わる
 * ので区別する。allRows はフィルタ前（isTipShareStaff_ を通す前）の全員ぶん。
 */
function rankingExclusionReason_(allRows, who) {
  const meRow = allRows.find(function (r) { return r.name === who.name; });
  return meRow ? 'fulltime_excluded' : 'staff_not_found_in_month_sheet';
}

/**
 * 本月時數排名（チップ分配の検証用）。正職・支援を除いた全員が対象。
 * monthMinutesByPerson_ を monthHoursData_ と共有しているので、
 * 自分の行の時數は「04 累計已上」の数字と必ず一致する。
 */
function monthRankingData_(who, p) {
  const win = resolveMonthWindow_(p);
  const year = win.year, month = win.month;

  const out = {
    ok: true,
    month: year + '-' + pad2_(month),
    isCurrentMonth: win.isCurrent,
    throughDay: win.today,
    totalHours: 0,
    myRank: null,
    staffCount: 0,
    rows: [],
  };

  const sheet = monthSheet_(year, month);
  if (!sheet) {
    out.note = 'month_sheet_not_found';
    return out;
  }

  const allRows = monthMinutesByPerson_(sheet, win.today);
  const minutesRows = allRows.filter(function (r) { return isTipShareStaff_(r.role); });
  const ranked = rankRows_(minutesRows);

  let totalMinutes = 0;
  out.rows = ranked.map(function (r) {
    totalMinutes += r.minutes;
    const isMe = r.name === who.name;
    if (isMe) out.myRank = r.rank;
    return rankingPublicRow_(r, isMe);
  });
  out.staffCount = out.rows.length;
  out.totalHours = round1_(totalMinutes / 60);

  if (out.myRank === null) {
    out.myExcludedReason = rankingExclusionReason_(allRows, who);
  }

  return out;
}

/** GET ?action=getMonthRanking */
function handleGetMonthRanking_(who, p) {
  if (who.role !== 'employee') return jsonOut_({ ok: false, error: 'employee_only' });
  return jsonOut_(monthRankingData_(who, p));
}

/** 指定日期清單的時數小計（跨月份分頁也能加總） */
function weekSubtotal_(who, dates) {
  let minutes = 0, days = 0, offDays = 0, missing = 0;

  dates.map(function (s) { return s.trim(); }).filter(Boolean).forEach(function (dateStr) {
    const loc = locateDate_(dateStr);
    if (!loc) { missing++; return; }
    const me = getRoster_(loc.sheet).find(function (pp) { return pp.name === who.name; });
    if (!me) { missing++; return; }

    const shift = parseShiftCell_(loc.sheet.getRange(me.row, loc.col).getDisplayValue());
    if (!shift) return;
    if (shift.off) { offDays++; return; }

    const mins = shiftMinutes_(shift);
    if (mins > 0) { minutes += mins; days++; }
  });

  return {
    minutes: minutes,
    hours: round1_(minutes / 60),
    days: days,
    offDays: offDays,
    missingDates: missing,
  };
}

/* ------------------------------------------------------------
 * 日次の店舗合計時數（taipei-salesreport 連携）
 * ------------------------------------------------------------
 * 向こうの日報が「その日の営業額」と並べて人件費の目安を出すために、
 * **店舗合計の分数と人数だけ**を返す。氏名は返さない（§「哪些值是公開的」）。
 *
 * 数え方は monthMinutesByPerson_ の日次版 —— セルの背景色は見ず、
 * 読める時刻 2 つをそのまま足す（排休・空白・時刻でない字は 0）。
 * つまり「確定した実績」ではなく**班表に入っている予定**の合計で、
 * 員工頁の「本月累計時數」と同じ性質の数字になる。
 * ---------------------------------------------------------- */

/**
 * 聞ける範囲（今日から見て過去 92 日・未来 31 日）。
 *
 * **monthSheet_ は年を見ない。**『12月排班班表』という名前だけで分頁を引くので、
 * 去年の 12 月を聞かれても今年の 12 月の分頁に当たり、別の年の数字を
 * ok:true で返してしまう（AutoShift の date_wrong_year と同じ穴）。
 * 日報が欲しいのは「その日・直近の月」なので、同じ月名が一周して戻ってくる
 * 12 か月よりずっと手前で切る。範囲内なら、その月名の分頁は必ず最新の
 * 1 つ＝聞かれた年のものになる。
 */
const DAILY_HOURS_MAX_PAST_DAYS = 92;
const DAILY_HOURS_MAX_FUTURE_DAYS = 31;

/** 聞かれた日が上の範囲に入っているか（時刻は見ない。日付だけで数える） */
function dailyHoursDateInRange_(d, now) {
  const asked = Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const days = Math.round((asked - today) / 86400000);
  return days <= DAILY_HOURS_MAX_FUTURE_DAYS && days >= -DAILY_HOURS_MAX_PAST_DAYS;
}

/**
 * 日付欄 1 本ぶんの表示文字列（員工の行だけ）から分数と人数を数える。
 * 試算表を触らないので tests/apps-script-pure.test.cjs で確かめられる。
 */
function dailyMinutesTotal_(cellTexts) {
  let minutes = 0, peopleCount = 0;
  for (let i = 0; i < cellTexts.length; i++) {
    const shift = parseShiftCell_(cellTexts[i]);
    if (!shift || shift.off) continue;
    const mins = shiftMinutes_(shift);
    if (mins > 0) { minutes += mins; peopleCount++; }
  }
  return { minutes: minutes, peopleCount: peopleCount };
}

/**
 * action=getDailyHours の中身。呼び出し元はサーバー（人ではない）なので
 * 身分は見ず、鍵だけで通す。鍵の照合は doPost 側で済んでいる。
 *
 * 分頁・日付欄が無いのは**異常ではない**（来月の分頁がまだ無い、など）。
 * 0 を error で返すと向こうの日報が落ちるので、ok:true + note で返して
 * 「数字は 0、理由はこれ」と言う。逆に「聞き方がおかしい」ものは
 * error で返す —— 0 として返すと、向こうの日報に「その日は誰も
 * 働いていない」と出てしまい、気づけない。
 *
 * now は今日（省略時は実行時刻）。テストから固定の日を渡せるようにしてある。
 */
function handleGetDailyHours_(body, now) {
  const dateStr = String((body && body.date) || '').trim();
  // AutoShift.gs の実在日判定を使う（2026-02-31 のような日を弾く）
  const d = autoShiftRealDate_(dateStr);
  if (!d) return jsonOut_({ ok: false, error: 'bad_date' });

  // 古すぎる・先すぎる日は「別の年の分頁の数字」になりかねないので断る
  if (!dailyHoursDateInRange_(d, now || new Date())) {
    return jsonOut_({ ok: false, error: 'date_out_of_range' });
  }

  const out = { ok: true, date: dateStr, minutes: 0, peopleCount: 0 };

  const sheet = monthSheet_(d.getFullYear(), d.getMonth() + 1);
  if (!sheet) { out.note = 'month_sheet_not_found'; return jsonOut_(out); }

  // 中身が空の分頁（名前だけ手で作った等）。getLastColumn() は 0 を返し、
  // headerRow_ の getRange(1, 1, 1, 0) が例外になる —— そのままだと
  // doPost の catch が生の例外文字列を返し、約束した note にならない。
  if (sheet.getLastColumn() < 1) { out.note = 'month_sheet_empty'; return jsonOut_(out); }

  // 日付欄の位置は 1 行目だけが決める（dayColumn_。位置で決め打ちしない）
  const col = dayColumn_(sheet, d.getDate());
  if (col === -1) { out.note = 'day_column_not_found'; return jsonOut_(out); }

  const people = getRoster_(sheet);
  if (!people.length) { out.note = 'roster_empty'; return jsonOut_(out); }

  const texts = sheet.getRange(STAFF_START_ROW, col, people.length, 1).getDisplayValues();
  const sum = dailyMinutesTotal_(texts.map(function (row) { return row[0]; }));
  out.minutes = sum.minutes;
  out.peopleCount = sum.peopleCount;
  return jsonOut_(out);
}

/** 管理員專用：全員姓名、職稱、Email */
function handleGetAdminRoster_(who) {
  if (!who.isAdmin) return jsonOut_({ ok: false, error: 'admin_only' });

  const sheet = rosterSheet_();
  if (!sheet) return jsonOut_({ ok: false, error: 'roster_sheet_not_found' });

  return jsonOut_({
    ok: true,
    sheetName: sheet.getName(),
    spreadsheetName: ss_().getName(),
    spreadsheetUrl: ss_().getUrl(),
    sheetUrl: sheetUrl_(sheet),
    roster: getRoster_(sheet).map(function (p) {
      return { name: p.name, role: p.role, email: p.email };
    }),
  });
}

/* ============================================================
 * 薪資模擬（員工本人の個人試算。正式な給与計算には一切触れない）
 * ------------------------------------------------------------
 * 設計：docs/superpowers/specs/2026-11-12-pay-simulation-design.md
 * 対象者は isTipShareStaff_ と同じ基準（正職・支援を除く）。
 * 本人の時給・目標は非表示の新規分頁2枚に保存する（時薪設定とは別物）。
 *
 * STEP 3 の範囲：設定2枚の保存・読み取りと、その往復（getPaySim/
 * setPaySim の設定部分）だけ。確定実績の集計（entries/minutes/hours/
 * days）は STEP 4 の confirmedMonthEntries_ が繋ぎ込むまで空のまま。
 * ========================================================== */

const PAY_SIM_WAGE_SHEET_NAME = '薪資模擬設定';
const PAY_SIM_WAGE_HEADER = ['姓名', '時薪(員工自填)', '更新時間'];
const PAY_SIM_GOAL_SHEET_NAME = '薪資模擬目標';
const PAY_SIM_GOAL_HEADER = ['姓名', '年月', '月收入目標', '更新時間'];
const PAY_SIM_SHEET_NOTE = '此分頁為員工自填的個人試算設定，與正式薪資無關';

/** 新設時だけヘッダーを書いて隱藏する。既にあれば触らない（上の2分頁で共通） */
function paySimSheet_(name, header, createIfMissing) {
  const ss = ss_();
  let sh = ss.getSheetByName(name);
  if (!sh && createIfMissing) {
    sh = ss.insertSheet(name);
    sh.getRange(1, 1).setValue(PAY_SIM_SHEET_NOTE);
    sh.getRange(2, 1, 1, header.length).setValues([header]).setFontWeight('bold');
    sh.setFrozenRows(2);
    sh.hideSheet();
  }
  return sh;
}

function paySimWageSheet_(createIfMissing) {
  return paySimSheet_(PAY_SIM_WAGE_SHEET_NAME, PAY_SIM_WAGE_HEADER, createIfMissing);
}

function paySimGoalSheet_(createIfMissing) {
  return paySimSheet_(PAY_SIM_GOAL_SHEET_NAME, PAY_SIM_GOAL_HEADER, createIfMissing);
}

/** [{name, hourlyWage, updatedAt, row}]（分頁が無ければ空陣列） */
function readPaySimWages_() {
  const sh = paySimWageSheet_(false);
  if (!sh || sh.getLastRow() < 3) return [];
  const rows = sh.getRange(3, 1, sh.getLastRow() - 2, 3).getDisplayValues();
  const out = [];
  rows.forEach(function (r, i) {
    const name = String(r[0] || '').trim();
    if (!name) return;
    out.push({ name: name, hourlyWage: Number(r[1]) || 0, updatedAt: String(r[2] || ''), row: i + 3 });
  });
  return out;
}

/** [{name, month, monthlyGoal, updatedAt, row}]（分頁が無ければ空陣列） */
function readPaySimGoals_() {
  const sh = paySimGoalSheet_(false);
  if (!sh || sh.getLastRow() < 3) return [];
  const rows = sh.getRange(3, 1, sh.getLastRow() - 2, 4).getDisplayValues();
  const out = [];
  rows.forEach(function (r, i) {
    const name = String(r[0] || '').trim();
    const month = String(r[1] || '').trim();
    if (!name || !month) return;
    out.push({ name: name, month: month, monthlyGoal: Number(r[2]) || 0, updatedAt: String(r[3] || ''), row: i + 3 });
  });
  return out;
}

function paySimNow_() {
  return Utilities.formatDate(new Date(), ss_().getSpreadsheetTimeZone(), 'yyyy-MM-dd HH:mm');
}

/** 姓名を主キーに upsert する（時給は1人1行） */
function savePaySimWage_(name, hourlyWage) {
  const sh = paySimWageSheet_(true);
  const hit = readPaySimWages_().find(function (r) { return r.name === name; });
  const row = hit ? hit.row : sh.getLastRow() + 1;
  sh.getRange(row, 1, 1, 3).setValues([[name, hourlyWage, paySimNow_()]]);
  SpreadsheetApp.flush();
}

/** (姓名, 年月) を主キーに upsert する（目標は1人×1ヶ月で1行） */
function savePaySimGoal_(name, month, monthlyGoal) {
  const sh = paySimGoalSheet_(true);
  const hit = readPaySimGoals_().find(function (r) { return r.name === name && r.month === month; });
  const row = hit ? hit.row : sh.getLastRow() + 1;
  sh.getRange(row, 1, 1, 4).setValues([[name, month, monthlyGoal, paySimNow_()]]);
  SpreadsheetApp.flush();
}

/**
 * 翌月の引き継ぎ：対象年月の行があればそれを使う。無ければ直近の過去の
 * 年月から探す（未来の行は見ない）。見つからなければ null。保存はしない
 * （儲存設定を押した時だけ行ができる、§4 参照）。
 * 姓名で絞り込んだ goalRows を受け取る（呼び出し側が readPaySimGoals_ を
 * フィルタしてから渡す。試算表を読む関数と純粋な選択ロジックを分けるため）。
 */
function selectGoalForMonth_(goalRows, targetMonth) {
  const exact = goalRows.find(function (r) { return r.month === targetMonth; });
  if (exact) return { monthlyGoal: exact.monthlyGoal, inherited: false, fromMonth: null };

  const past = goalRows
    .filter(function (r) { return r.month < targetMonth; })
    .sort(function (a, b) { return a.month < b.month ? 1 : a.month > b.month ? -1 : 0; });
  if (past.length) return { monthlyGoal: past[0].monthlyGoal, inherited: true, fromMonth: past[0].month };

  return { monthlyGoal: null, inherited: false, fromMonth: null };
}

/** 'YYYY-MM'（01〜12月）か */
function isValidMonthStr_(s) {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(String(s == null ? '' : s));
}

/**
 * 整数かつ範囲内かを確かめる。3通りを区別する：
 *   未入力（undefined/null）        → null（その項目は変更しない）
 *   入力されたが空文字／非数字/範囲外 → { ok:false }
 *   入力されて有効                   → { ok:true, value }
 * 空文字を Number('')=0 として受理しない（attendance.js の既知の穴と同種）。
 */
function normIntInRange_(raw, min, max) {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim();
  if (!s || !/^\d+$/.test(s)) return { ok: false };
  const n = Number(s);
  if (n < min || n > max) return { ok: false };
  return { ok: true, value: n };
}

/**
 * GET ?action=getPaySim&month=YYYY-MM の中身（純データ関数）。
 * 設定（時給・目標）と確定実績（confirmedMonthEntries_）をまとめて返す。
 */
function paySimData_(who, p) {
  if (!isTipShareStaff_(who.roleTitle)) return { ok: true, eligible: false };

  const win = resolveMonthWindow_(p);
  const month = win.year + '-' + pad2_(win.month);

  const wageRow = readPaySimWages_().find(function (r) { return r.name === who.name; });
  const goalRows = readPaySimGoals_().filter(function (r) { return r.name === who.name; });
  const goalPick = selectGoalForMonth_(goalRows, month);

  const out = {
    ok: true,
    eligible: true,
    month: month,
    isCurrentMonth: win.isCurrent,
    throughDay: win.today,
    availableMonths: availableMonths_(),
    hourlyWage: wageRow ? wageRow.hourlyWage : null,
    monthlyGoal: goalPick.monthlyGoal,
    goalInherited: goalPick.inherited,
    goalFromMonth: goalPick.fromMonth,
    entries: [],
    minutes: 0,
    hours: 0,
    days: 0,
  };

  const sheet = monthSheet_(win.year, win.month);
  if (!sheet) {
    out.note = 'month_sheet_not_found';
    return out;
  }

  const raw = confirmedMonthEntries_(sheet, who.name, win.today);
  if (raw === null) {
    out.note = 'staff_not_found_in_month_sheet';
    return out;
  }

  out.entries = raw.map(function (e) {
    return { date: month + '-' + pad2_(e.day), day: e.day, start: e.start, end: e.end, minutes: e.minutes };
  });
  out.minutes = out.entries.reduce(function (sum, e) { return sum + e.minutes; }, 0);
  out.days = out.entries.length;
  out.hours = round1_(out.minutes / 60);
  return out;
}

/** GET ?action=getPaySim&month=YYYY-MM */
function handleGetPaySim_(who, p) {
  if (who.role !== 'employee') return jsonOut_({ ok: false, error: 'employee_only' });
  return jsonOut_(paySimData_(who, p));
}

/** POST { action:'setPaySim', hourlyWage?, month?, monthlyGoal? }（員工本人のみ） */
function handleSetPaySim_(who, body) {
  if (who.role !== 'employee') return jsonOut_({ ok: false, error: 'employee_only' });
  if (!isTipShareStaff_(who.roleTitle)) return jsonOut_({ ok: true, eligible: false });

  const monthRaw = body.month;
  const monthProvided = monthRaw !== undefined && monthRaw !== null && String(monthRaw).trim() !== '';
  if (monthProvided && !isValidMonthStr_(monthRaw)) return jsonOut_({ ok: false, error: 'bad_month' });

  const win = resolveMonthWindow_(monthProvided ? { month: String(monthRaw).trim() } : {});
  const month = win.year + '-' + pad2_(win.month);

  const wageCheck = normIntInRange_(body.hourlyWage, 0, 10000);
  if (wageCheck && !wageCheck.ok) return jsonOut_({ ok: false, error: 'bad_wage' });

  const goalCheck = normIntInRange_(body.monthlyGoal, 0, 10000000);
  if (goalCheck && !goalCheck.ok) return jsonOut_({ ok: false, error: 'bad_goal' });

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return jsonOut_({ ok: false, error: 'busy_try_again' });
  try {
    if (wageCheck) savePaySimWage_(who.name, wageCheck.value);
    if (goalCheck) savePaySimGoal_(who.name, month, goalCheck.value);
  } finally {
    lock.releaseLock();
  }

  return jsonOut_(paySimData_(who, { month: month }));
}

/* ============================================================
 * 提出通知（員工がシフトを出したら店主の個人 LINE に知らせる）
 * ------------------------------------------------------------
 * シフトは「確認設定」を押すたびに 1 日分ずつ書き込まれるので、
 * 書き込みのたびに送ると 7 日分で 7 通になる。そこで
 *
 *   書き込み時 … 誰が何日分いじったかを数えておくだけ（送らない）
 *   「送出班表」… 溜まった件数をまとめて 1 通だけ送る
 *
 * という分担にしてある。溜まっている件数が 0 のときは送らないので、
 * ボタンを二度押ししても通知は重複しない。
 *
 * 送り先は Script Properties の LINE_ADMIN_USER_ID。管理頁の
 * 「連結我的 LINE」（= LINE Login を kind:'admin' で通したもの）で入る。
 *
 * ⚠ push は**相手が公式アカウントを友だち追加していないと届かない**。
 * しかも届かなくても LINE は 200 を返すので、コード側では失敗を検知
 * できない。だから管理頁にテスト送信ボタンを置いてある。
 * ========================================================== */

const SUBMIT_PENDING_KEY = 'SUBMIT_PENDING';   // {"姓名": 件数} の JSON

function adminNotifyUserId_() { return (props_().getProperty('LINE_ADMIN_USER_ID') || '').trim(); }
function adminNotifyEmail_() { return (props_().getProperty('LINE_ADMIN_EMAIL') || '').trim(); }

/* ------------------------------------------------------------
 * 未通知件数のカウンタ
 * ---------------------------------------------------------- */

function readSubmitPending_() {
  try {
    return JSON.parse(props_().getProperty(SUBMIT_PENDING_KEY) || '{}') || {};
  } catch (err) {
    return {};
  }
}

/**
 * 1 日分書き込むたびに +1。ここでは送らない。
 * 同時書き込みで数え落とさないようロックを取るが、通知はあくまで
 * 「おまけ」なので、ロックが取れなければ黙って諦める（班表の
 * 書き込み自体を失敗させない）。
 */
function bumpSubmitPending_(name) {
  if (!name || !isSet_(adminNotifyUserId_())) return;

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(3000)) return;
  try {
    const pending = readSubmitPending_();
    pending[name] = (Number(pending[name]) || 0) + 1;
    props_().setProperty(SUBMIT_PENDING_KEY, JSON.stringify(pending));
  } catch (err) {
    console.error('bumpSubmitPending_ failed: ' + err);
  } finally {
    lock.releaseLock();
  }
}

/** 溜まっていた件数を取り出して 0 に戻す */
function takeSubmitPending_(name) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return 0;
  try {
    const pending = readSubmitPending_();
    const count = Number(pending[name]) || 0;
    if (count) {
      delete pending[name];
      props_().setProperty(SUBMIT_PENDING_KEY, JSON.stringify(pending));
    }
    return count;
  } finally {
    lock.releaseLock();
  }
}

/* ------------------------------------------------------------
 * 送信
 * ---------------------------------------------------------- */

/** 店主の個人 LINE に 1 通送る */
function pushToAdmin_(text) {
  const to = adminNotifyUserId_();
  if (!isSet_(to)) return { ok: false, error: 'admin_line_not_linked' };
  return lineApi_(LINE_PUSH_URL, { to: to, messages: [{ type: 'text', text: text }] });
}

/**
 * POST { action:'notifySubmit' }（員工本人のみ）
 * 「送出班表」を押したときに呼ばれる。未通知の変更が無ければ何もしない。
 */
function handleNotifySubmit_(who, body) {
  if (who.role !== 'employee') return jsonOut_({ ok: false, error: 'employee_only' });
  if (!isSet_(adminNotifyUserId_())) return jsonOut_({ ok: true, skipped: 'admin_not_linked' });

  const count = takeSubmitPending_(who.name);
  if (!count) return jsonOut_({ ok: true, skipped: 'no_changes' });

  const dates = (body && body.dates ? String(body.dates) : '')
    .split(',').map(function (s) { return s.trim(); }).filter(Boolean);
  const range = dates.length
    ? '（' + mdLabel_(dates[0]) + '〜' + mdLabel_(dates[dates.length - 1]) + '）'
    : '';

  const text = [
    '📝 ' + who.name + ' 送出了希望排班' + range + '。',
    '這次改了 ' + count + ' 天，請確認。',
    isSet_(appUrl_()) ? '👉 ' + adminPageUrl_() : '',
  ].filter(Boolean).join('\n');

  const sent = pushToAdmin_(text);
  if (!sent.ok) {
    // 送れなかった分は戻しておく（次の「送出班表」でまとめて通知される）
    bumpSubmitPendingBy_(who.name, count);
    return jsonOut_({ ok: false, error: sent.error, detail: sent.detail });
  }
  return jsonOut_({ ok: true, sent: true, count: count });
}

/** 送信に失敗したぶんを数え戻す */
function bumpSubmitPendingBy_(name, count) {
  if (!name || !count) return;
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(3000)) return;
  try {
    const pending = readSubmitPending_();
    pending[name] = (Number(pending[name]) || 0) + count;
    props_().setProperty(SUBMIT_PENDING_KEY, JSON.stringify(pending));
  } finally {
    lock.releaseLock();
  }
}

/** APP_URL から管理頁の URL を組み立てる（index.html → admin.html） */
function adminPageUrl_() {
  const url = appUrl_();
  if (!isSet_(url)) return '';
  return url.indexOf('index.html') !== -1
    ? url.replace('index.html', 'admin.html')
    : url.replace(/\/?$/, '/') + 'admin.html';
}

/* ------------------------------------------------------------
 * 管理頁 API
 * ---------------------------------------------------------- */

/** POST { action:'testAdminNotify' }（管理員限定） */
function handleTestAdminNotify_(who) {
  if (!who.isAdmin) return jsonOut_({ ok: false, error: 'admin_only' });
  if (!isSet_(adminNotifyUserId_())) return jsonOut_({ ok: false, error: 'admin_line_not_linked' });

  const sent = pushToAdmin_([
    '🔔 這是測試通知。',
    '看得到這則訊息，代表員工送出排班時你會收到通知。',
    '看不到的話，請確認你已經把這個官方帳號加為好友。',
  ].join('\n'));

  if (!sent.ok) return jsonOut_({ ok: false, error: sent.error, detail: sent.detail });
  return jsonOut_({ ok: true });
}

/** POST { action:'unlinkAdminNotify' }（管理員限定） */
function handleUnlinkAdminNotify_(who) {
  if (!who.isAdmin) return jsonOut_({ ok: false, error: 'admin_only' });
  props_().setProperties({
    LINE_ADMIN_USER_ID: LINE_UNSET,
    LINE_ADMIN_EMAIL: LINE_UNSET,
  }, false);
  return jsonOut_({ ok: true });
}

/* ============================================================
 * doPost
 * ========================================================== */

/**
 * POST body (text/plain, JSON-encoded to avoid CORS preflight):
 *
 * 首次登入綁定：
 *   { token, id_token, action:'linkAccount', name:'李小華' }
 *
 * 送出排班（姓名由 id_token 反查，不接受前端指定）：
 *   { token, id_token, action:'submitShift', date:'2026-09-01', off:false, start:'10:30', end:'15:30' }
 *   排休:   { ..., off:true }
 *   清除:   { ..., clear:true }
 *
 * LINE 連結解除（員工本人）：
 *   { token, id_token, action:'unlinkLine' }
 *
 * 管理員專用（LINE 催繳提醒）：
 *   { token, id_token, action:'setReminderConfig', enabled:true, weekday:5, hour:12 }
 *   { token, id_token, action:'sendReminderTest', dryRun:true }
 *
 * 另外，網址帶 ?line={LINE_WEBHOOK_KEY} 的 POST 會被當成 LINE 的 Webhook，
 * 不走上面這套驗證（LINE 沒有 Google 帳號，也不知道 API_TOKEN）。
 */
function doPost(e) {
  try {
    const body = JSON.parse(e.postData.contents);

    // LINE の Webhook だけは別系統（Google 登入も API_TOKEN も持っていない）。
    // 正体は URL の ?line=... で判定する。詳細は handleLineWebhook_ を参照。
    if (e && e.parameter && e.parameter.line) return handleLineWebhook_(e, body);

    // 日報連携（taipei-salesreport）の 1 本だけは ID Token を要らない。
    // 呼ぶのは人ではなく向こうのサーバーで、Google 帳號を持たないため。
    // 鍵は**本文の key** で受ける（クエリ文字列だとリクエストログに残る。
    // だから doGet には置かない —— GET には action=getDailyHours が無い）。
    if (body.action === 'getDailyHours') {
      if (!checkDailyHoursKey_(body.key)) return jsonOut_({ ok: false, error: 'unauthorized' });
      return handleGetDailyHours_(body);
    }

    if (!checkSharedToken_(body.token)) {
      return jsonOut_({ ok: false, error: 'unauthorized' });
    }

    const who = resolveIdentity_(body.id_token, body.auth);
    if (!who.ok) return jsonOut_({ ok: false, error: who.error });

    const action = body.action || 'submitShift';
    if (action === 'linkAccount') return handleLinkAccount_(who, body);
    if (action === 'submitShift') return handleSubmitShift_(who, body);
    if (action === 'setPaySim') return handleSetPaySim_(who, body);
    if (action === 'unlinkLine') return handleUnlinkLine_(who);
    if (action === 'notifySubmit') return handleNotifySubmit_(who, body);
    if (action === 'testAdminNotify') return handleTestAdminNotify_(who);
    if (action === 'unlinkAdminNotify') return handleUnlinkAdminNotify_(who);
    if (action === 'setReminderConfig') return handleSetReminderConfig_(who, body);
    if (action === 'sendReminderTest') return handleSendReminderTest_(who, body);
    if (action === 'setAutoShiftConfig') return handleSetAutoShiftConfig_(who, body);
    if (action === 'applyAutoShift') return handleApplyAutoShift_(who, body);
    if (action === 'undoAutoShift') return handleUndoAutoShift_(who, body);

    return jsonOut_({ ok: false, error: 'unknown action' });
  } catch (err) {
    return jsonOut_({ ok: false, error: String(err) });
  }
}

/**
 * 首次登入：姓名と LINE アカウントを対照表で結ぶ（LINE 経路だけ）。
 *
 * Google 経路の「姓名を自己申告して C 欄に Email を書く」綁定は廃止した
 * （2026-10-18）。この Web App は誰でも叩けるため、よその Google
 * アカウントでも未綁定の姓名を名乗れて、その人の班表を読み書きできた。
 * 員工の入口は LINE（LIFF）だけなので、UI 側も使っていない経路だった。
 *
 * Google アカウントで員工を紐付けたいときは、店長が名單の C 欄に
 * Email を直接書く（それだけで resolveIdentity_ が本人を引ける）。
 */
function handleLinkAccount_(who, body) {
  if (who.role === 'employee') {
    return jsonOut_({ ok: false, error: 'already_linked', name: who.name });
  }
  // LINE（LIFF）経由は Email が無いので、C 欄ではなく対照表に書く
  if (who.auth === 'line') return linkLineAccount_(who, body);

  return jsonOut_({ ok: false, error: 'bind_via_line_only' });
}

/** 送出排班：姓名一律由驗證後的 Email 反查，不看前端傳來的 name */
function handleSubmitShift_(who, body) {
  // 管理員兼員工（店長）は role==='employee' なので、ここは通る。
  // 名單に載っていない純管理員だけを弾く。
  if (who.role === 'admin') return jsonOut_({ ok: false, error: 'admin_is_read_only' });
  if (who.role !== 'employee') return jsonOut_({ ok: false, error: 'not_registered' });
  if (!body.date) return jsonOut_({ ok: false, error: 'missing date' });

  const loc = locateDate_(body.date);
  if (!loc) return jsonOut_({ ok: false, error: 'sheet_or_date_not_found' });

  const person = getRoster_(loc.sheet).find(function (p) { return p.name === who.name; });
  if (!person) return jsonOut_({ ok: false, error: 'staff_not_found' });

  let value;
  if (body.clear) {
    value = '';
  } else if (body.off) {
    value = '排休\nday off';
  } else {
    if (!body.start || !body.end) return jsonOut_({ ok: false, error: 'missing start/end' });
    // 時刻の形だけを通す。画面は必ず HH:MM を送ってくるが、ここは /exec に
    // 直接叩かれる口なので形を確かめる。確かめずに連結していたので、
    // 時刻でない文字がそのままセルに入り、それを原文で返す本週班表の経路から
    // 他の同事の画面に流れていた（toMin_ は NaN を返し、下の比較を素通りする）。
    if (!isHHMM_(body.start) || !isHHMM_(body.end)) {
      return jsonOut_({ ok: false, error: 'bad_time' });
    }
    if (toMin_(body.end) <= toMin_(body.start)) {
      return jsonOut_({ ok: false, error: 'end_before_start' });
    }
    value = body.start + '\n' + body.end;
  }

  // AI 自動排班の套用（applyAutoShift_）は、同じ列を読んでから書き戻す。
  // その間にここが素通りすると、本人が今出した希望が套用側の古い読み取りで
  // 潰され、しかも紀錄にも残らない（復原しても戻らない）。同じ Script Lock を
  // 取って順番に通す。取れなければ「もう一度」と返す——1セルの保存なので、
  // 黙って上書きされるより再試行してもらう方がよい。
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return jsonOut_({ ok: false, error: 'busy_try_again' });
  try {
    loc.sheet.getRange(person.row, loc.col).setValue(value);
    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }

  // 通知はここでは送らない。「送出班表」でまとめて 1 通にするため、
  // 何日分いじったかだけ数えておく（notifySubmit が取り出して送る）。
  bumpSubmitPending_(who.name);

  // 書き換えた日の「同僚全員の班別」（＋重なる同僚）を一緒に返す。
  // これが無いと前端が保存のたびに getWeek を叩き直すことになり、
  // 1 回 1〜2 秒の往復がもう 1 つ増える。日ごとに独立なので、
  // 変えた日だけ計算すれば足りる。
  const day = dayOverlapData_(who, body.date);
  return jsonOut_({
    ok: true,
    name: who.name,
    date: body.date,
    overlaps: day ? day.matches : [],
    all: day ? day.all : [],
  });
}
/* ============================================================
 * 自己テスト
 * ========================================================== */

/**
 * Code.gs を貼り直したあと、エディタからこれを 1 回実行して
 * 「通った」ことを確かめるための自己テスト。
 *
 * 試算表も LINE も Google も触らない、純粋な関数だけを見る
 * （Apps Script には単体テストの仕組みが無いので、その代わり）。
 */
function selfTest() {
  const fails = [];
  let checked = 0;

  function eq(label, actual, expected) {
    checked++;
    if (actual !== expected) {
      fails.push('‧ ' + label + '：預期 ' + JSON.stringify(expected) +
        ' / 實際 ' + JSON.stringify(actual));
    }
  }

  // --- 綁定碼の正規化（口頭で伝わる前提なので空白と大小文字は吸収する）
  eq('去掉前後的空白', normJoinCode_('  dummy-code-1  '), 'DUMMYCODE1');
  eq('也去掉中間的空白與連字號', normJoinCode_('du mmy-code_1'), 'DUMMYCODE1');
  eq('null 會變成空字串', normJoinCode_(null), '');

  // --- 綁定碼の照合（空は必ず拒否。未設定なら何を出しても拒否）
  eq('空的綁定碼一律拒絕', checkJoinCode_(''), false);
  eq('null 的綁定碼一律拒絕', checkJoinCode_(null), false);
  if (isSet_(joinCode_())) {
    eq('正確的綁定碼可以通過', checkJoinCode_(joinCode_()), true);
    eq('小寫、夾空白也可以通過', checkJoinCode_(' ' + joinCode_().toLowerCase() + ' '), true);
    eq('不一樣的綁定碼會被拒絕', checkJoinCode_(joinCode_() + 'X'), false);
  } else {
    eq('沒設定時一律拒絕（fail-closed）', checkJoinCode_('whatever'), false);
  }

  // --- base64url の復号（JWT の中身はパディングが無い）
  eq('可以解開沒有 padding 的 base64url', b64urlToString_('eyJhIjoxfQ'), '{"a":1}');

  // --- id_token の下見（署名は見ない。形・aud・exp を取り出せるか）
  const payload = Utilities.base64EncodeWebSafe(
    Utilities.newBlob('{"aud":"abc","exp":4102444800,"iss":"https://accounts.google.com"}').getBytes()
  ).replace(/=+$/, '');
  const peek = peekJwtClaims_('header.' + payload + '.signature');
  eq('三段式的 JWT 可以讀出內容', peek.ok, true);
  eq('可以取出 aud', peek.ok ? peek.claims.aud : '', 'abc');
  eq('可以取出 iss', peek.ok ? peek.claims.iss : '', 'https://accounts.google.com');
  eq('不是三段的會被擋掉', peekJwtClaims_('not-a-jwt').ok, false);
  eq('空字串會被擋掉', peekJwtClaims_('').ok, false);
  eq('內容不是 base64 的會被擋掉', peekJwtClaims_('a.!!!!.c').ok, false);
  eq('內容不是 JSON 的會被擋掉',
    peekJwtClaims_('a.' + Utilities.base64EncodeWebSafe(
      Utilities.newBlob('hello').getBytes()
    ).replace(/=+$/, '') + '.c').ok, false);

  // --- 「@明天上班」の合図（@ が無いものには反応しない）
  eq('半角の @ に反応する', TOMORROW_CMD_RE.test('@明天上班'), true);
  eq('全角の ＠ にも反応する', TOMORROW_CMD_RE.test('＠明天上班'), true);
  eq('後ろに字が続いても反応する', TOMORROW_CMD_RE.test('@明天上班？'), true);
  eq('@ が無ければ反応しない', TOMORROW_CMD_RE.test('明天上班'), false);
  eq('文中に埋もれていたら反応しない', TOMORROW_CMD_RE.test('我看@明天上班'), false);

  // --- 一日ぶんの班表の本文（試算表も LINE も触らない）
  eq('日付のラベルは曜日つき', dayLabel_('2026-10-29'), '10/29（四）');

  // 本文の {キー} と substitution の対応が崩れると LINE が 400 を返す。
  // この 2 つが 1 対 1 であることを本文から数えて確かめる。
  function checkSubstitution(label, message) {
    const keysInText = (message.text.match(/\{[a-zA-Z0-9_]{1,20}\}/g) || [])
      .map(function (s) { return s.slice(1, -1); });
    const keysInMap = Object.keys(message.substitution || {});
    eq(label + '：本文の {キー} と substitution の件数が合う', keysInText.length, keysInMap.length);
    eq(label + '：本文の {キー} が全部 substitution にある',
      keysInText.every(function (k) { return keysInMap.indexOf(k) !== -1; }), true);
    eq(label + '：キーは LINE の許す文字だけ',
      keysInMap.every(function (k) { return /^[a-zA-Z0-9_]{1,20}$/.test(k); }), true);
    eq(label + '：20 件を超えない', keysInMap.length <= DAY_SHIFT_MENTION_LIMIT, true);
  }

  const dayMsg = buildDayShiftMessage_('2026-10-29', [
    { name: '李小華', role: '', start: '11:00', end: '15:00' },
    { name: '王大明', role: '', start: '11:00', end: '21:30' },
  ], { '李小華': 'U00000000000000000000000000000001' });
  // v1 の text に mention を載せても LINE は黙って捨てる。型が textV2 であることが前提
  eq('型は textV2', dayMsg.type, 'textV2');
  eq('綁定済みの人だけメンションになる', Object.keys(dayMsg.substitution).length, 1);
  eq('メンションは mention/mentionee の形',
    JSON.stringify(dayMsg.substitution.m0),
    JSON.stringify({ type: 'mention', mentionee: { type: 'user', userId: 'U00000000000000000000000000000001' } }));
  eq('綁定済みの人の姓名は本文に出ない（LINE が暱稱で描く）',
    dayMsg.text.indexOf('李小華'), -1);
  eq('未綁定の人は姓名をそのまま書く', dayMsg.text.indexOf('王大明') !== -1, true);
  eq('時段も書く', dayMsg.text.indexOf('11:00-15:00') !== -1, true);
  checkSubstitution('綁定が 1 人', dayMsg);

  // 綁定済みが 0 人なら {キー} が無いので substitution も付けない
  const noMention = buildDayShiftMessage_('2026-10-29', [
    { name: '王大明', role: '', start: '11:00', end: '21:30' },
  ], {});
  eq('メンション対象が居なければ substitution を付けない', 'substitution' in noMention, false);
  checkSubstitution('綁定が 0 人', noMention);

  // 姓名に「{」が混ざっても本文が壊れない（{{ に重ねる）
  const braced = buildDayShiftMessage_('2026-10-29', [
    { name: '{王}', role: '', start: '11:00', end: '21:30' },
  ], {});
  eq('姓名の { は {{ にエスケープする', braced.text.indexOf('{{王}') !== -1, true);
  checkSubstitution('姓名に波括弧', braced);

  // メンションを含まない知らせは v1 の text のまま
  const noSheet = buildDayShiftMessage_('2026-10-29', null, {});
  eq('班表が無い日はそう返す', noSheet.text.indexOf('還沒建立') !== -1, true);
  eq('班表が無い知らせは text 型', noSheet.type, 'text');
  eq('出勤者ゼロの日はそう返す',
    buildDayShiftMessage_('2026-10-29', [], {}).text.indexOf('沒有人上班') !== -1, true);

  // --- 班別の時刻の形（submitShift が試算表へ書く前に通す関門）
  eq('HH:MM は通る', isHHMM_('10:30'), true);
  eq('H:MM も通る', isHHMM_('9:05'), true);
  eq('時が 24 以上は通さない', isHHMM_('24:00'), false);
  eq('分が 60 以上は通さない', isHHMM_('10:60'), false);
  eq('空は通さない', isHHMM_(''), false);
  eq('null は通さない', isHHMM_(null), false);
  // ここが素通りすると、時刻でない文字がセルに入り、本週班表の経路で
  // 他の同事の画面にそのまま流れる
  eq('タグは通さない', isHHMM_('<img src=x onerror=alert(1)>'), false);
  eq('時刻の後ろにタグが続くものも通さない', isHHMM_('10:30<img src=x>'), false);

  // --- 本月時數排名（チップ分配の検証用）
  eq('PTは対象', isTipShareStaff_('PT'), true);
  eq('內場組長も対象', isTipShareStaff_('內場組長'), true);
  eq('職稱が空でも対象', isTipShareStaff_(''), true);
  eq('nullでも対象（正職・支援と書いてなければ対象）', isTipShareStaff_(null), true);
  eq('正職は対象外', isTipShareStaff_('正職'), false);
  eq('支援は対象外', isTipShareStaff_('支援'), false);

  const rankSample = rankRows_([
    { name: '王', role: '', minutes: 100, days: 5 },
    { name: '李', role: '', minutes: 300, days: 10 },
    { name: '張', role: '', minutes: 300, days: 10 },
    { name: '陳', role: '', minutes: 0, days: 0 },
  ]);
  eq('時數の多い順（同時數は姓名順）', rankSample[0].name, '張');
  eq('同時數は同順位', rankSample[1].rank, rankSample[0].rank);
  eq('同順位の次は人数ぶん飛ぶ', rankSample[2].rank, 3);
  eq('0時間の人も最後に残る', rankSample[3].name, '陳');
  eq('0時間の人の順位', rankSample[3].rank, 4);
  eq('空配列でも落ちない', rankRows_([]).length, 0);

  eq('rowsにemailは入らない（姓名を全員に見せる機能なので漏れの入口になりやすい）',
    'email' in rankingPublicRow_(
      { name: '王', role: '', minutes: 60, days: 1, rank: 1, email: 'x@example.com' }, false),
    false);

  const exclusionRows = [{ name: '山田太郎 TARO', role: '正職' }, { name: '陳小芳', role: 'PT' }];
  eq('正職は自分がいても exclusion は fulltime',
    rankingExclusionReason_(exclusionRows, { name: '山田太郎 TARO' }), 'fulltime_excluded');
  eq('名簿に名前が無ければ exclusion は not_found',
    rankingExclusionReason_(exclusionRows, { name: '該月分頁にいない人' }), 'staff_not_found_in_month_sheet');

  // --- 日次の店舗合計時數（taipei-salesreport の日報が引く。氏名は返さない）
  const dayCells = ['11:00\n15:00', '排休\nday off', '', '17:00\n21:30', 'これは時刻ではない'];
  eq('その日の合計分数（排休・空白・時刻でない字は0）',
    dailyMinutesTotal_(dayCells).minutes, 240 + 270);
  eq('その日の人数は「時間が入っている人」だけ',
    dailyMinutesTotal_(dayCells).peopleCount, 2);
  eq('誰も入っていない日は0分', dailyMinutesTotal_(['', '排休']).minutes, 0);
  eq('誰も入っていない日は0人', dailyMinutesTotal_(['', '排休']).peopleCount, 0);
  eq('空配列でも落ちない', dailyMinutesTotal_([]).minutes, 0);
  // 聞ける範囲（monthSheet_ は年を見ないので、古すぎる日は断る）
  const dhNow = new Date(2026, 11, 10);   // 2026-12-10
  eq('今日は聞ける', dailyHoursDateInRange_(new Date(2026, 11, 10), dhNow), true);
  eq('92日前は聞ける', dailyHoursDateInRange_(new Date(2026, 8, 9), dhNow), true);
  eq('93日前は断る', dailyHoursDateInRange_(new Date(2026, 8, 8), dhNow), false);
  eq('31日後は聞ける', dailyHoursDateInRange_(new Date(2027, 0, 10), dhNow), true);
  eq('32日後は断る', dailyHoursDateInRange_(new Date(2027, 0, 11), dhNow), false);
  eq('去年の同じ月は断る（今年の分頁に当たるため）',
    dailyHoursDateInRange_(new Date(2025, 11, 6), dhNow), false);
  // 鍵は未設定なら一律拒否（この1本は ID Token を見ないので fail-closed）
  eq('日報連携：空の鍵は一律拒絕', checkDailyHoursKey_(''), false);
  eq('日報連携：null の鍵は一律拒絕', checkDailyHoursKey_(null), false);
  if (isSet_(dailyHoursApiKey_())) {
    eq('日報連携：正しい鍵は通る', checkDailyHoursKey_(dailyHoursApiKey_()), true);
    eq('日報連携：違う鍵は拒絕', checkDailyHoursKey_(dailyHoursApiKey_() + 'X'), false);
  } else {
    eq('日報連携：未設定なら一律拒絕（fail-closed）', checkDailyHoursKey_('whatever'), false);
  }

  // --- 薪資模擬（STEP 3：設定の保存・引き継ぎ）
  eq('時給：未入力はnull（変更しない）', normIntInRange_(undefined, 0, 10000), null);
  eq('時給：空文字は0にせず拒否', normIntInRange_('', 0, 10000).ok, false);
  eq('時給：範囲内の整数は通る', normIntInRange_('180', 0, 10000).ok, true);
  eq('時給：範囲内の整数の値', normIntInRange_('180', 0, 10000).value, 180);
  eq('時給：上限超えは拒否', normIntInRange_(10001, 0, 10000).ok, false);
  eq('時給：小数は拒否', normIntInRange_('12.5', 0, 10000).ok, false);
  eq('時給：負の数は拒否', normIntInRange_('-1', 0, 10000).ok, false);

  eq('年月：YYYY-MMは通る', isValidMonthStr_('2026-11'), true);
  eq('年月：13月は拒否', isValidMonthStr_('2026-13'), false);
  eq('年月：空は拒否', isValidMonthStr_(''), false);

  const goalExact = selectGoalForMonth_(
    [{ month: '2026-10', monthlyGoal: 20000 }, { month: '2026-11', monthlyGoal: 30000 }], '2026-11');
  eq('目標：対象月の行があればそれを使う', goalExact.monthlyGoal, 30000);
  eq('目標：対象月の行があれば引き継ぎではない', goalExact.inherited, false);

  const goalCarry = selectGoalForMonth_(
    [{ month: '2026-09', monthlyGoal: 15000 }, { month: '2026-10', monthlyGoal: 20000 }], '2026-11');
  eq('目標：無ければ直近の過去月から引き継ぐ', goalCarry.monthlyGoal, 20000);
  eq('目標：引き継ぎフラグが立つ', goalCarry.inherited, true);
  eq('目標：引き継ぎ元の年月も返す', goalCarry.fromMonth, '2026-10');

  const goalFutureOnly = selectGoalForMonth_([{ month: '2026-12', monthlyGoal: 50000 }], '2026-11');
  eq('目標：未来の行からは引き継がない', goalFutureOnly.monthlyGoal, null);

  eq('目標：行が無ければnull', selectGoalForMonth_([], '2026-11').monthlyGoal, null);

  // --- AI 自動排班（確定色の判定・採用率の計算 / STEP7）
  // 色の定数（apps-script/AutoShift.gs の AUTO_SHIFT_COLOR_*）を変えたら
  // 必ずここで落ちるように、定数参照ではなくリテラルの16進で書く。
  eq('開早担当色(#ffe599)はconfirmed判定', cellColorStatus_('#ffe599'), 'confirmed');
  eq('その他の確定色(#b6d7a8)はconfirmed判定', cellColorStatus_('#b6d7a8'), 'confirmed');
  eq('排休色(#d9d9d9)はoff判定', cellColorStatus_('#d9d9d9'), 'off');

  // 採用率の計算式そのもの（apps-script/AutoShift.gs の
  // autoShiftFairnessStats_: rate = round1_(100 * confirmedMinutes / wishMinutes)）
  // を代表値1組で確かめる。130分確定 / 240分希望 → 54.2%。
  eq('採用率の計算（確定130分/希望240分→54.2%）', round1_(100 * 130 / 240), 54.2);

  // --- AI 自動排班：套用の関門（最終レビューで足した検証。ここが素通りすると
  // 希望の外・空白セル・別の週に書き込める。試算表は触らない純粋な関数だけ見る）
  eq('実在しない日付は通さない', autoShiftRealDate_('2026-11-31'), null);
  eq('形が違う日付は通さない', autoShiftRealDate_('2026/11/30'), null);
  eq('実在する日付は通る', !!autoShiftRealDate_('2026-11-30'), true);
  const nowFor2026 = new Date(2026, 10, 29); // 2026-11-29（検証を今日の日付に依存させない）
  eq('同じ週の日付なら通る',
    validateAutoShiftDates_(['2026-11-09', '2026-11-15'], nowFor2026).ok, true);
  eq('週をまたぐ日付は通さない',
    validateAutoShiftDates_(['2026-11-15', '2026-11-16'], nowFor2026).error, 'dates_span_weeks');
  eq('8日ぶんは通さない',
    validateAutoShiftDates_(['2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12',
      '2026-11-13', '2026-11-14', '2026-11-15', '2026-11-16'], nowFor2026).error, 'too_many_dates');
  // monthSheet_ は年を見ないので、別の年の日付は今年の分頁に当たってしまう
  eq('別の年の日付は通さない',
    validateAutoShiftDates_(['2027-11-09'], nowFor2026).error, 'date_wrong_year');
  eq('年をまたぐ週だけは隣の年も通る',
    validateAutoShiftDates_(['2026-12-28', '2027-01-03'], nowFor2026).ok, true);

  // 紀錄の畳み込み（どれが「本人の希望」か／取り消した套用を確定に数えないか）
  function logRow(date, name, orig, applied, wish, status) {
    return ['b1', '2026-11-29 10:00', date, name, orig, '#ffffff', applied, wish, status];
  }
  const foldLive = autoShiftFoldLogRow_({}, logRow('2026-11-09', '王', '11:00\n17:00', '11:00\n15:00', '11:00\n17:00', '確定'));
  eq('生きている行：その行の希望と新內容が正解', foldLive['2026-11-09|王'].appliedText, '11:00\n15:00');
  eq('生きている行：當時希望も使う', foldLive['2026-11-09|王'].wishText, '11:00\n17:00');

  const foldUndone = autoShiftFoldLogRow_({}, logRow('2026-11-09', '王', '11:00\n17:00', '11:00\n15:00', '11:00\n17:00', '已復原'));
  eq('復原済み：新內容は確定に数えない', foldUndone['2026-11-09|王'].appliedText, '');
  eq('復原済み：希望も今のセルから読む（古い希望が勝ち続けない）',
    foldUndone['2026-11-09|王'].wishText, '');

  const foldChain = autoShiftFoldLogRow_(
    autoShiftFoldLogRow_({}, logRow('2026-11-09', '王', '11:00\n17:00', '11:00\n15:00', '11:00\n17:00', '確定')),
    logRow('2026-11-09', '王', '11:00\n15:00', '12:00\n15:00', '11:00\n17:00', '已復原'));
  eq('2回目を復原したら、1回目の希望を引き継ぐ', foldChain['2026-11-09|王'].wishText, '11:00\n17:00');
  eq('2回目を復原したら、確定は今のセルから読む', foldChain['2026-11-09|王'].appliedText, '');

  const foldPending = autoShiftFoldLogRow_({}, logRow('2026-11-09', '王', '11:00\n17:00', '11:00\n15:00', '11:00\n17:00', '套用中'));
  eq('套用中（書き込み途中で落ちた）：確定に数えない', foldPending['2026-11-09|王'].appliedText, '');
  eq('套用中：pending の印が付く', foldPending['2026-11-09|王'].pending, true);

  // 希望との突き合わせ（空白は埋めない・排休に勤務を入れない・希望の外に出ない）
  const wishRange = parseShiftCell_('11:00\n17:00');
  eq('希望の範囲内なら通る',
    autoShiftEntryFitsWish_({ off: false, start: '11:00', end: '15:00' }, wishRange), true);
  eq('希望より早い出勤は通さない',
    autoShiftEntryFitsWish_({ off: false, start: '10:30', end: '15:00' }, wishRange), false);
  eq('希望より遅い退勤は通さない',
    autoShiftEntryFitsWish_({ off: false, start: '11:00', end: '21:30' }, wishRange), false);
  eq('希望が空白のセルには何も書かない',
    autoShiftEntryFitsWish_({ off: false, start: '11:00', end: '15:00' }, parseShiftCell_('')), false);
  eq('希望が空白なら排休すら書かない',
    autoShiftEntryFitsWish_({ off: true }, parseShiftCell_('')), false);
  eq('排休の希望に勤務は入れない',
    autoShiftEntryFitsWish_({ off: false, start: '11:00', end: '15:00' }, parseShiftCell_('排休\nday off')), false);
  eq('希望が通らず排休で確定するのは許す',
    autoShiftEntryFitsWish_({ off: true }, wishRange), true);

  // 開早担当（黄色）は1日1人・朝イチの時段にかかっている人だけ
  const openerNeeds = [
    { weekday: 1, start: '10:30', end: '15:30', minCount: 2, idealCount: 2, seniorCount: 0 },
    { weekday: 1, start: '15:30', end: '21:30', minCount: 2, idealCount: 2, seniorCount: 0 },
  ];
  eq('朝にかかっていれば開早担当にできる',
    validateAutoShiftOpeners_('2026-11-09', { A: { start: '14:00', end: '18:00', opener: true } }, openerNeeds).ok, true);
  eq('夕方だけの人は開早担当にできない',
    validateAutoShiftOpeners_('2026-11-09', { A: { start: '15:30', end: '21:30', opener: true } }, openerNeeds).error,
    'opener_not_in_morning');
  eq('開早担当が2人は通さない',
    validateAutoShiftOpeners_('2026-11-09', {
      A: { start: '10:30', end: '15:30', opener: true },
      B: { start: '10:30', end: '15:30', opener: true },
    }, openerNeeds).error, 'too_many_openers');
  eq('開早担当が居ない日はそれで通る',
    validateAutoShiftOpeners_('2026-11-09', { A: { start: '10:30', end: '15:30' } }, openerNeeds).ok, true);

  // 営業時間（金・土は22:00閉店。frontend/js/app.js の dayMax と同じ規則）
  eq('金曜は22:00まで通る', !!validateAutoShiftApplyEntry_('2026-11-13', { start: '17:30', end: '22:00' }), true);
  eq('土曜は22:00まで通る', !!validateAutoShiftApplyEntry_('2026-11-14', { start: '17:30', end: '22:00' }), true);
  eq('木曜に22:00は通さない', validateAutoShiftApplyEntry_('2026-11-12', { start: '17:30', end: '22:00' }), null);
  eq('日曜に22:00は通さない', validateAutoShiftApplyEntry_('2026-11-15', { start: '17:30', end: '22:00' }), null);
  eq('開店前は通さない', validateAutoShiftApplyEntry_('2026-11-09', { start: '09:00', end: '12:00' }), null);

  // 設定の自由入力：先頭が = は数式になってしまうので受けない
  eq('先頭が = の姓名は受けない', autoShiftFreeText_('=1+1', 100), null);
  eq('普通の姓名はそのまま', autoShiftFreeText_(' 王大明 ', 100), '王大明');

  // --- 日付欄の位置は 1 行目から引く（位置で決め打ちしない。2026-12 の事故）
  const shifted = ['職稱', '姓名', 'Email', '11/30', 1, 2, 3];
  eq('ずれた版面でも 1 日の欄を見つける', monthDayColumnMap_(shifted, 3).cols[1], 5);
  eq('ずれていても異常ではない', monthDayColumnMap_(shifted, 3).problems.length, 0);
  eq('重複した日付は報告する',
    monthDayColumnMap_(['職稱', '姓名', 'Email', 1, 2, 3, 3], 3).problems.length, 1);
  eq('欠けた日付は報告する',
    monthDayColumnMap_(['職稱', '姓名', 'Email', 1, '', 3], 3).problems.length, 1);
  eq('跨月の鏡像欄（12/1）は日付欄にしない',
    Object.keys(monthDayColumnMap_(['職稱', '姓名', 'Email', 1, 2, 3, '12/1'], 3).cols).length, 3);

  const msg = fails.length
    ? '✗ ' + fails.length + ' / ' + checked + ' 項失敗\n' + fails.join('\n')
    : '✓ 全部通過（' + checked + ' 項）';
  Logger.log(msg);
  return msg;
}
