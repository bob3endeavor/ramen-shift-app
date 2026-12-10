const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

/**
 * Apps Script 側（apps-script/*.gs）の「試算表を触らない関数」を node で確かめる。
 *
 * なぜ必要か：この層は SpreadsheetApp / LockService / PropertiesService に
 * 結合しているので丸ごとはテストできないが、**套用の関門**（日付・希望との
 * 突き合わせ・開早担当・紀錄の畳み込み）は純関数なのでここで確かめられる。
 * ここが素通りすると、希望の外・空白セル・別の年の分頁に書き込める。
 *
 * 仕組み：Code.gs と AutoShift.gs を1つの関数スコープに読み込み、GAS の
 * グローバルはスタブにする。**.gs に新しい GAS グローバルを top-level で
 * 使い始めたら、下の stubs に足す**（落ちたらそれが原因）。
 * Apps Script エディタ側の selfTest() と同じケースを含む（あちらは
 * 貼り直したあとの確認用、こちらは push 前の自動確認用）。
 */
const ROOT = path.join(__dirname, '..');

function loadGas() {
  const code = fs.readFileSync(path.join(ROOT, 'apps-script/Code.gs'), 'utf8');
  const autoShift = fs.readFileSync(path.join(ROOT, 'apps-script/AutoShift.gs'), 'utf8');

  const stubs = `
    // 試算表とプロパティだけは「差し替えられるスタブ」にしてある。
    // 既定は今までどおり（SS は無い／プロパティは全部未設定）なので、
    // 使わないテストの見え方は変わらない。使うテストは
    // __setFakeSpreadsheet() / __props で中身を入れる。
    let __fakeSS = null;
    const SpreadsheetApp = { flush() {}, getActiveSpreadsheet: () => __fakeSS, openById: () => __fakeSS };
    function __setFakeSpreadsheet(ss) { __fakeSS = ss; }
    const __props = {};
    const PropertiesService = { getScriptProperties: () => ({
      getProperty: (k) => (k in __props ? __props[k] : null),
      setProperty(k, v) { __props[k] = String(v); },
      deleteProperty(k) { delete __props[k]; },
    }) };
    const LockService = { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) };
    const UrlFetchApp = { fetch: () => ({ getResponseCode: () => 200, getContentText: () => '{}' }) };
    const CacheService = { getScriptCache: () => ({ get: () => null, put() {} }) };
    const ScriptApp = { getProjectTriggers: () => [], newTrigger: () => ({}) };
    const Session = { getScriptTimeZone: () => 'Asia/Taipei' };
    const Logger = { log() {} };
    const HtmlService = { createHtmlOutput: (s) => s };
    const ContentService = { createTextOutput: (s) => ({ setMimeType: () => s }), MimeType: { JSON: 'json' } };
    const Utilities = {
      getUuid: () => 'uuid',
      formatDate: (d, tz, fmt) => String(d.getFullYear()),
      base64EncodeWebSafe: () => '',
      newBlob: () => ({ getBytes: () => [] }),
      computeHmacSha256Signature: () => [],
      computeDigest: () => [],
      DigestAlgorithm: { SHA_256: 's' },
      MacAlgorithm: { HMAC_SHA_256: 'h' },
    };
    const MailApp = { sendEmail() {} };
    const GmailApp = {};
    const Drive = {};
  `;
  
  const exported = [
    'autoShiftRealDate_', 'validateAutoShiftDates_', 'autoShiftEntryFitsWish_',
    'validateAutoShiftOpeners_', 'autoShiftFreeText_', 'autoShiftFoldLogRow_',
    'parseShiftCell_', 'cellColorStatus_', 'round1_', 'isHHMM_', 'toMin_',
    'validateAutoShiftApplyEntry_', 'autoShiftWishFor_', 'AUTO_SHIFT_NEEDS_DEFAULT_ROWS',
    // 見出しの土日・祝日の色（データ行には付けない）まわり
    'taiwanHolidayRead_', 'holidayTableStatus_', 'refreshHeaderWeekendHolidayColors_',
    'refreshMonthHeader_', 'clearOldWeekendBg_', 'HEADER_BG',
    // 日付欄の位置は 1 行目から引く（位置で決め打ちしない）
    'monthDayColumnMap_', 'refreshHeaderDowLabels_',
    'TW_HOLIDAYS_BY_YEAR', 'TW_MAKEUP_WORKDAYS_BY_YEAR', 'WEEKEND_HEADER_BG', 'WEEKEND_HEADER_FONT',
    'OLD_SUNDAY_BG_', 'OLD_SATURDAY_BG_',
    // 外部検証のブレーカー（UrlFetch の枠を外から削られないようにする）
    'verifyBreakerOpen_', 'noteVerifyFailure_', 'VERIFY_FAIL_LIMIT', 'VERIFY_TRIP_KEY',
    // 日次の店舗合計時數（taipei-salesreport 連携）
    'dailyMinutesTotal_', 'handleGetDailyHours_', 'checkDailyHoursKey_', 'dailyHoursApiKey_',
    'dailyHoursDateInRange_',
    // 公開の入口そのもの（鍵の関門・GET に経路が無いことを守るため）
    'doPost', 'doGet',
    // 差し替え用のスタブ（上の stubs を参照）
    '__setFakeSpreadsheet', '__props',
  ];
  
  const factory = new Function(`
    ${stubs}
    ${code}
    ${autoShift}
    return { ${exported.join(', ')} };
  `);
  
  
  return factory();
}

const g = loadGas();

/** eq(ラベル, 実際, 期待)。selfTest() と同じ並びにして見比べやすくする */
function eqDeep(label, got, want) {
  assert.deepEqual(got, want, label);
}


test('確定色が cellColorStatus_ に意図どおり判定される', () => {
  eqDeep('黄=confirmed', g.cellColorStatus_('#ffe599'), 'confirmed');
  eqDeep('緑=confirmed', g.cellColorStatus_('#b6d7a8'), 'confirmed');
  eqDeep('灰=off', g.cellColorStatus_('#d9d9d9'), 'off');
});

test('套用する日付の検証（実在・同じ週・最大7日・年）', () => {
  eqDeep('2026-11-31 は実在しない', g.autoShiftRealDate_('2026-11-31'), null);
  eqDeep('2026/11/30 は形が違う', g.autoShiftRealDate_('2026/11/30'), null);
  eqDeep('2026-11-30 は実在する', !!g.autoShiftRealDate_('2026-11-30'), true);
  const now2026 = new Date(2026, 10, 29);
  eqDeep('同じ週は通る', g.validateAutoShiftDates_(['2026-11-09', '2026-11-15'], now2026).ok, true);
  eqDeep('週をまたぐ', g.validateAutoShiftDates_(['2026-11-15', '2026-11-16'], now2026).error, 'dates_span_weeks');
  eqDeep('8日', g.validateAutoShiftDates_(['2026-11-09','2026-11-10','2026-11-11','2026-11-12','2026-11-13','2026-11-14','2026-11-15','2026-11-16'], now2026).error, 'too_many_dates');
  eqDeep('別の年', g.validateAutoShiftDates_(['2027-11-09'], now2026).error, 'date_wrong_year');
  eqDeep('年をまたぐ週', g.validateAutoShiftDates_(['2026-12-28', '2027-01-03'], now2026).ok, true);
  eqDeep('空の assign は通る', g.validateAutoShiftDates_([], now2026).ok, true);
});

test('希望との突き合わせ（空白は埋めない・排休に勤務を入れない・範囲外に出ない）', () => {
  const wishRange = g.parseShiftCell_('11:00\n17:00');
  eqDeep('範囲内', g.autoShiftEntryFitsWish_({ off: false, start: '11:00', end: '15:00' }, wishRange), true);
  eqDeep('早すぎる出勤', g.autoShiftEntryFitsWish_({ off: false, start: '10:30', end: '15:00' }, wishRange), false);
  eqDeep('遅すぎる退勤', g.autoShiftEntryFitsWish_({ off: false, start: '11:00', end: '21:30' }, wishRange), false);
  eqDeep('空白セルは触らない', g.autoShiftEntryFitsWish_({ off: false, start: '11:00', end: '15:00' }, g.parseShiftCell_('')), false);
  eqDeep('空白セルに排休も書かない', g.autoShiftEntryFitsWish_({ off: true }, g.parseShiftCell_('')), false);
  eqDeep('排休の希望に勤務は入れない', g.autoShiftEntryFitsWish_({ off: false, start: '11:00', end: '15:00' }, g.parseShiftCell_('排休\nday off')), false);
  eqDeep('希望が通らず排休は許す', g.autoShiftEntryFitsWish_({ off: true }, wishRange), true);
});

test('開早担当は1日1人・朝イチの時段にかかっている人だけ', () => {
  const openerNeeds = [
    { weekday: 1, start: '10:30', end: '15:30', minCount: 2, idealCount: 2, seniorCount: 0 },
    { weekday: 1, start: '15:30', end: '21:30', minCount: 2, idealCount: 2, seniorCount: 0 },
  ];
  eqDeep('朝にかかる人は可', g.validateAutoShiftOpeners_('2026-11-09', { A: { start: '14:00', end: '18:00', opener: true } }, openerNeeds).ok, true);
  eqDeep('夕方だけは不可', g.validateAutoShiftOpeners_('2026-11-09', { A: { start: '15:30', end: '21:30', opener: true } }, openerNeeds).error, 'opener_not_in_morning');
  eqDeep('2人は不可', g.validateAutoShiftOpeners_('2026-11-09', {
    A: { start: '10:30', end: '15:30', opener: true },
    B: { start: '10:30', end: '15:30', opener: true },
  }, openerNeeds).error, 'too_many_openers');
  eqDeep('担当なしは可', g.validateAutoShiftOpeners_('2026-11-09', { A: { start: '10:30', end: '15:30' } }, openerNeeds).ok, true);
  // 同じ開始時刻の時段が2行あるとき、朝イチは「終了が早い方」（frontend と同じ）
  const tieNeeds = [
    { weekday: 1, start: '10:30', end: '15:30', minCount: 1, idealCount: 1, seniorCount: 0 },
    { weekday: 1, start: '10:30', end: '11:30', minCount: 1, idealCount: 1, seniorCount: 0 },
  ];
  eqDeep('同じ開始時刻：朝イチは終了が早い行（10:30-11:30）',
    g.validateAutoShiftOpeners_('2026-11-09', { A: { start: '14:00', end: '15:00', opener: true } }, tieNeeds).error,
    'opener_not_in_morning');
});

test('設定の自由入力は先頭 = を受けない（数式になる）', () => {
  eqDeep('先頭が = は受けない', g.autoShiftFreeText_('=1+1', 100), null);
  eqDeep('普通の姓名', g.autoShiftFreeText_(' 王大明 ', 100), '王大明');
});

test('紀錄の畳み込み：どれが本人の希望か／取り消した套用を確定に数えない', () => {
  function logRow(date, name, orig, applied, wish, status) {
    return ['b1', '2026-11-29 10:00', date, name, orig, '#ffffff', applied, wish, status];
  }
  const live = g.autoShiftFoldLogRow_({}, logRow('2026-11-09', '王', '11:00\n17:00', '11:00\n15:00', '11:00\n17:00', '確定'));
  eqDeep('生きている行の新內容', live['2026-11-09|王'].appliedText, '11:00\n15:00');
  eqDeep('生きている行の希望', live['2026-11-09|王'].wishText, '11:00\n17:00');
  const undone = g.autoShiftFoldLogRow_({}, logRow('2026-11-09', '王', '11:00\n17:00', '11:00\n15:00', '11:00\n17:00', '已復原'));
  eqDeep('復原済みは確定に数えない', undone['2026-11-09|王'].appliedText, '');
  eqDeep('復原済みは希望もセルから', undone['2026-11-09|王'].wishText, '');
  const chain = g.autoShiftFoldLogRow_(
    g.autoShiftFoldLogRow_({}, logRow('2026-11-09', '王', '11:00\n17:00', '11:00\n15:00', '11:00\n17:00', '確定')),
    logRow('2026-11-09', '王', '11:00\n15:00', '12:00\n15:00', '11:00\n17:00', '已復原'));
  eqDeep('連鎖：1回目の希望を引き継ぐ', chain['2026-11-09|王'].wishText, '11:00\n17:00');
  eqDeep('連鎖：確定はセルから', chain['2026-11-09|王'].appliedText, '');
  const pending = g.autoShiftFoldLogRow_({}, logRow('2026-11-09', '王', '11:00\n17:00', '11:00\n15:00', '11:00\n17:00', '套用中'));
  eqDeep('套用中は確定に数えない', pending['2026-11-09|王'].appliedText, '');
  eqDeep('套用中は pending', pending['2026-11-09|王'].pending, true);
});

test('套用の1セル検証（営業時間・時刻の形）', () => {
  // 2026-11-13=金 / 11-14=土 / 11-09=月
  eqDeep('金曜は22:00まで', !!g.validateAutoShiftApplyEntry_('2026-11-13', { start: '17:30', end: '22:00' }), true);
  eqDeep('土曜は22:00まで', !!g.validateAutoShiftApplyEntry_('2026-11-14', { start: '17:30', end: '22:00' }), true);
  eqDeep('木曜は21:30まで', g.validateAutoShiftApplyEntry_('2026-11-12', { start: '17:30', end: '22:00' }), null);
  eqDeep('月曜は21:30まで', g.validateAutoShiftApplyEntry_('2026-11-09', { start: '17:30', end: '22:00' }), null);
  eqDeep('日曜は21:30まで', g.validateAutoShiftApplyEntry_('2026-11-15', { start: '17:30', end: '22:00' }), null);
  eqDeep('開店前は通さない', g.validateAutoShiftApplyEntry_('2026-11-09', { start: '09:00', end: '12:00' }), null);
  eqDeep('終了<=開始は通さない', g.validateAutoShiftApplyEntry_('2026-11-09', { start: '12:00', end: '12:00' }), null);
  eqDeep('タグは通さない', g.validateAutoShiftApplyEntry_('2026-11-09', { start: '10:30<img src=x>', end: '12:00' }), null);
});

test('初期の必要人數（金・土は閉店22:00、土日は人数が多い）', () => {
  const rows = g.AUTO_SHIFT_NEEDS_DEFAULT_ROWS;
  const byDay = (w) => rows.filter((r) => r[0] === w);
  const closeOf = (w) => byDay(w)[byDay(w).length - 1][2];

  eqDeep('7曜日ぶん × 3時段', rows.length, 21);
  eqDeep('月〜木の閉店は21:30', [1, 2, 3, 4].map(closeOf), ['21:30', '21:30', '21:30', '21:30']);
  eqDeep('金曜の閉店は22:00', closeOf(5), '22:00');
  eqDeep('土曜の閉店は22:00', closeOf(6), '22:00');
  eqDeep('日曜の閉店は21:30', closeOf(7), '21:30');

  eqDeep('平日の朝は最低2・理想3', [byDay(1)[0][3], byDay(1)[0][4]], [2, 3]);
  eqDeep('金曜の人数は平日と同じ', [byDay(5)[0][3], byDay(5)[0][4]], [2, 3]);
  eqDeep('土曜の朝は最低3・理想4', [byDay(6)[0][3], byDay(6)[0][4]], [3, 4]);
  eqDeep('日曜の朝も最低3・理想4（人数は週末）', [byDay(7)[0][3], byDay(7)[0][4]], [3, 4]);

  // 開始時刻の昇順に並んでいること（朝イチの時段＝先頭という前提が崩れない）
  [1, 5, 6, 7].forEach((w) => {
    const starts = byDay(w).map((r) => r[1]);
    eqDeep(`星期${w} は開始時刻の昇順`, starts, starts.slice().sort());
  });
});

/* ============================================================
 * 見出し（1・2 行目）の土日・祝日の色
 * データ行には色を付けないのが店長の指定。祝日はカレンダー任せなので、
 * **カレンダーが読めなかったとき**の振る舞い（土日だけ赤い＝失敗が
 * 成功に見える）をここで固定しておく。
 * ========================================================== */

/** 標準の 1 行目：A=職稱 B=姓名 C=Email、D 欄から 1..daysInMonth */
function canonicalHeaderRow(daysInMonth) {
  const row = ['職稱', '姓名', 'Email'];
  for (let d = 1; d <= daysInMonth; d++) row.push(d);
  return row;
}

/**
 * 見出しに塗られた色と、書き直された値を覚える分頁のふり。
 * headerRow を渡すと 1 行目を差し替えられる（＝ずれた版面も試せる）。
 * painted は**実際に塗った欄だけ**を数えたいので、getRange では作らない。
 */
function fakeHeaderSheet(name, headerRow) {
  const painted = {};                       // 欄番号 -> { bg, font }
  const wrote = {};                         // 行番号 -> { [欄番号]: 値 }
  const header = headerRow || canonicalHeaderRow(31);
  return {
    painted: painted,
    wrote: wrote,
    header: header,
    getName: () => name,
    getLastColumn: () => header.length,
    getRange(row, col, numRows, numCols) {
      function cell() { return painted[col] || (painted[col] = {}); }
      const api = {
        getValues: () => [header.slice(col - 1, col - 1 + (numCols || 1))],
        setBackground(bg) { cell().bg = bg; return api; },
        setFontColor(fc) { cell().font = fc; return api; },
        setNumberFormat() { return api; },
        setValues(values) {
          const line = wrote[row] || (wrote[row] = {});
          values[0].forEach(function (v, i) { line[col + i] = v; });
          return api;
        },
      };
      return api;
    },
  };
}

const FIRST_DAY_COL = 4;                    // D 欄 = 1 日
const colOf = (day) => FIRST_DAY_COL + day - 1;

test('見出しは土日と祝日だけ赤くなる（2026年12月・組み込みの祝日表）', () => {
  const sheet = fakeHeaderSheet('12月排班班表（test-holiday-ok）');
  g.refreshHeaderWeekendHolidayColors_(sheet, 2026, 12);

  // 2026/12/1 は火曜。土日は 5,6,12,13,19,20,26,27
  eqDeep('12/5（土）は赤', sheet.painted[colOf(5)].bg, g.WEEKEND_HEADER_BG);
  eqDeep('12/6（日）は赤', sheet.painted[colOf(6)].bg, g.WEEKEND_HEADER_BG);
  eqDeep('赤い見出しの字は黒', sheet.painted[colOf(6)].font, g.WEEKEND_HEADER_FONT);
  eqDeep('12/25（行憲紀念日・金）も赤', sheet.painted[colOf(25)].bg, g.WEEKEND_HEADER_BG);
  eqDeep('12/24（平日）は通常色', sheet.painted[colOf(24)].bg, g.HEADER_BG);
  eqDeep('12/1（火）は通常色', sheet.painted[colOf(1)].bg, g.HEADER_BG);
  eqDeep('通常色の見出しは字色を既定に戻す', sheet.painted[colOf(1)].font, null);
  eqDeep('月末までで止まる（31日まで）', Object.keys(sheet.painted).length, 31);
});

test('祝日表の中身（人事行政總處の辦公日曆表どおり）', () => {
  // 外部サービスを読まないので、ここが唯一の出典。年を足したら
  // このテストにも足して「入れ忘れ・打ち間違い」を止める。
  const h2026 = g.TW_HOLIDAYS_BY_YEAR[2026];
  eqDeep('2026 は 22 日', h2026.length, 22);
  eqDeep('2026 元旦', h2026.indexOf('2026-01-01') >= 0, true);
  eqDeep('2026 小年夜（2/15）', h2026.indexOf('2026-02-15') >= 0, true);
  eqDeep('2026 春節の補假（2/20）', h2026.indexOf('2026-02-20') >= 0, true);
  eqDeep('2026 和平紀念日の補假（2/27・金）', h2026.indexOf('2026-02-27') >= 0, true);
  eqDeep('2026 光復節の補假（10/26）', h2026.indexOf('2026-10-26') >= 0, true);
  eqDeep('2026 行憲紀念日（12/25）', h2026.indexOf('2026-12-25') >= 0, true);
  eqDeep('ただの土日は入れない（2026-12-12）', h2026.indexOf('2026-12-12'), -1);

  const h2027 = g.TW_HOLIDAYS_BY_YEAR[2027];
  eqDeep('2027 は 24 日', h2027.length, 24);
  eqDeep('2027 春節は 2/4 から', h2027.indexOf('2027-02-04') >= 0, true);
  eqDeep('2027 春節の補假は 2/10 まで', h2027.indexOf('2027-02-10') >= 0, true);
  eqDeep('2027 行憲紀念日は土曜なので前日が補假（12/24）', h2027.indexOf('2027-12-24') >= 0, true);
  eqDeep('2027 翌年元旦の補假（12/31）', h2027.indexOf('2027-12-31') >= 0, true);

  // 全部 YYYY-MM-DD で、その年のもので、昇順に並んでいること
  Object.keys(g.TW_HOLIDAYS_BY_YEAR).forEach((y) => {
    const list = g.TW_HOLIDAYS_BY_YEAR[y];
    list.forEach((iso) => {
      eqDeep(iso + ' は YYYY-MM-DD', /^\d{4}-\d{2}-\d{2}$/.test(iso), true);
      eqDeep(iso + ' は ' + y + ' 年', iso.slice(0, 4), String(y));
    });
    eqDeep(y + ' 年は昇順・重複なし', list, list.slice().sort().filter((v, i, a) => a.indexOf(v) === i));
  });
});

test('表に無い年は土日だけ赤くなり、status が理由を言う', () => {
  // 外部サービスに繋がないので「黙って祝日が消える」経路はこれだけ。
  // 年を足し忘れたことに気づけるよう、status と whichSpreadsheet で言う。
  const sheet = fakeHeaderSheet('12月排班班表（test-year-missing）');
  eqDeep('2035 は表に無い', !g.TW_HOLIDAYS_BY_YEAR[2035], true);
  g.refreshHeaderWeekendHolidayColors_(sheet, 2035, 12);

  // 2035/12/1 は土曜
  eqDeep('土曜は赤いまま', sheet.painted[colOf(1)].bg, g.WEEKEND_HEADER_BG);
  eqDeep('12/25（火）は塗られない', sheet.painted[colOf(25)].bg, g.HEADER_BG);

  const r = g.taiwanHolidayRead_(new Date(2035, 11, 1), new Date(2036, 0, 1));
  eqDeep('理由に年が出る', r.error.indexOf('2035') >= 0, true);
  eqDeep('祝日は空', Object.keys(r.set).length, 0);
});

test('補班日（振替出勤の土曜）は土曜でも赤くしない', () => {
  // 2026・2027 は補班ゼロ（2025 年下半期の法改正）。制度が戻ったときに
  // 表へ足すだけで効くことを、ここで固定しておく。
  g.TW_MAKEUP_WORKDAYS_BY_YEAR[2026] = ['2026-12-05'];
  const sheet = fakeHeaderSheet('12月排班班表（test-makeup）');
  g.refreshHeaderWeekendHolidayColors_(sheet, 2026, 12);
  g.TW_MAKEUP_WORKDAYS_BY_YEAR[2026] = [];

  eqDeep('補班の 12/5（土）は通常色', sheet.painted[colOf(5)].bg, g.HEADER_BG);
  eqDeep('隣の 12/6（日）は赤いまま', sheet.painted[colOf(6)].bg, g.WEEKEND_HEADER_BG);
  eqDeep('12/25（祝日）も赤いまま', sheet.painted[colOf(25)].bg, g.WEEKEND_HEADER_BG);
});

test('祝日の読み出しは [start, end) の外を混ぜない', () => {
  // ここを間違えると色は合っていても whichSpreadsheet の
  // 「本月 N 天」が年間の数になり、確認の役に立たなくなる。
  const dec = g.taiwanHolidayRead_(new Date(2026, 11, 1), new Date(2027, 0, 1));
  eqDeep('2026年12月は 12/25 だけ', Object.keys(dec.set), ['2026-12-25']);

  const jan = g.taiwanHolidayRead_(new Date(2026, 0, 1), new Date(2026, 1, 1));
  eqDeep('2026年1月は元旦だけ', Object.keys(jan.set), ['2026-01-01']);

  // 年をまたぐ範囲（跨月の鏡像欄が年末に使う形）
  const span = g.taiwanHolidayRead_(new Date(2026, 11, 28), new Date(2027, 0, 4));
  eqDeep('12/28〜1/3 は 2027 元旦だけ', Object.keys(span.set), ['2027-01-01']);
});

test('祝日表の status（今年と来年が入っているか・本月の件数）', () => {
  const st = g.holidayTableStatus_();
  eqDeep('今年（2026）は入っている', st.ok, true);
  eqDeep('入っていればエラーなし', st.error, '');
  // 「本月」の件数（2026年12月なら行憲紀念日の 1 日だけ）
  const now = new Date();
  const thisMonth = g.taiwanHolidayRead_(
    new Date(now.getFullYear(), now.getMonth(), 1),
    new Date(now.getFullYear(), now.getMonth() + 1, 1));
  eqDeep('本月の件数が合う', st.count, Object.keys(thisMonth.set).length);
});

test('旧版が週末に塗った色だけを消す（手で塗った色は触らない・空の名簿は 0）', () => {
  const daysInMonth = 31;
  const roster = [['經理', '王小明', ''], ['內場', '張小龍', '']];
  const bgs = roster.map(() => new Array(daysInMonth).fill('#ffffff'));
  bgs[0][4] = g.OLD_SUNDAY_BG_;             // 旧版の日曜色
  bgs[1][5] = g.OLD_SATURDAY_BG_.toUpperCase();  // 大文字でも消す
  bgs[0][6] = '#ffe599';                    // 店長が手で塗った確定の黄色

  let written = null;
  const sheet = {
    getName: () => '12月排班班表（test-clear-old）',
    getLastRow: () => 2 + roster.length,
    getLastColumn: () => 3 + daysInMonth,
    getRange(row, col) {
      if (row === 1) return { getValues: () => [canonicalHeaderRow(daysInMonth)] };
      if (col === 1) return { getValues: () => roster };
      return {
        getBackgrounds: () => bgs.map((r) => r.slice()),
        setBackgrounds(next) { written = next; },
      };
    },
  };

  eqDeep('消した数を返す', g.clearOldWeekendBg_(sheet, 2026, 12), 2);
  eqDeep('旧版の日曜色は白（null）に戻る', written[0][4], null);
  eqDeep('旧版の土曜色も戻る', written[1][5], null);
  eqDeep('手で塗った黄色は残る', written[0][6], '#ffe599');

  const empty = {
    getName: () => '12月排班班表（test-clear-empty）',
    getLastRow: () => 2,                    // 名簿が 1 人もいない
    getRange() { throw new Error('名簿が空なら色は読まないはず'); },
  };
  eqDeep('名簿が空なら undefined ではなく 0', g.clearOldWeekendBg_(empty, 2026, 12), 0);
});

/* ============================================================
 * 日付欄の位置は「1 行目の見出し」だけが決める
 * ------------------------------------------------------------
 * 2026-12 の事故の再発防止。分頁に欄を 1 本挿すと「D 欄＝1 日」は崩れるが、
 * 読み書き（dayColumn_）は 1 行目を見るので壊れない。見出しのラベルと色だけ
 * が位置で決め打ちされていたため、1 行目を位置で振り直した結果、見出しと
 * データが 1 日ずれて、全員の希望が別の日の欄として読み書きされた。
 * ========================================================== */

test('標準の版面は D 欄から 1 日', () => {
  const map = g.monthDayColumnMap_(canonicalHeaderRow(31), 31);
  eqDeep('1 日は D 欄（4）', map.cols[1], 4);
  eqDeep('31 日は AH 欄（34）', map.cols[31], 34);
  eqDeep('異常なし', map.problems, []);
});

test('ずれた版面でも、日付欄は 1 行目から引く', () => {
  // D 欄に手で足した「11/30」があり、1 日は E 欄から始まる版面（本番で起きた形）
  const header = ['職稱', '姓名', 'Email', '11/30'].concat(canonicalHeaderRow(31).slice(3));
  const map = g.monthDayColumnMap_(header, 31);
  eqDeep('1 日は E 欄（5）', map.cols[1], 5);
  eqDeep('31 日は AI 欄（35）', map.cols[31], 35);
  eqDeep('ずれていること自体は異常ではない', map.problems, []);
});

test('日付の重複・欠けは黙って直さずに報告する', () => {
  const dup = canonicalHeaderRow(31).concat([31]);   // 末尾に 31 の複製（事故の残骸）
  const r1 = g.monthDayColumnMap_(dup, 31);
  eqDeep('重複しても一番左の欄を使う', r1.cols[31], 34);
  eqDeep('重複を 1 件報告する', r1.problems.length, 1);
  eqDeep('どの日かを言う', r1.problems[0].indexOf('31') >= 0, true);

  const missing = canonicalHeaderRow(31);
  missing[3 + 7 - 1] = '';                           // 7 日の見出しが消えている
  const r2 = g.monthDayColumnMap_(missing, 31);
  eqDeep('欠けた日は勝手に埋めない', r2.cols[7], undefined);
  eqDeep('欠けを報告する', r2.problems.length, 1);
  eqDeep('どの日かを言う', r2.problems[0].indexOf('7') >= 0, true);
});

test('日付に読めない見出しは日付欄にしない（跨月の鏡像・日付オブジェクト）', () => {
  const header = canonicalHeaderRow(30).concat(['12/1', '12/2', new Date(2026, 11, 3)]);
  const map = g.monthDayColumnMap_(header, 30);
  eqDeep('30 日ぶんだけ', Object.keys(map.cols).length, 30);
  eqDeep('1 日は D 欄のまま', map.cols[1], 4);
  eqDeep('異常なし', map.problems, []);
});

test('見出しの更新は 1 行目を書き換えない（2026-12 の事故の再発防止）', () => {
  const header = ['職稱', '姓名', 'Email', '11/30'].concat(canonicalHeaderRow(31).slice(3));
  const sheet = fakeHeaderSheet('12月排班班表（test-shifted）', header);

  const problems = g.refreshMonthHeader_(sheet, 2026, 12);

  eqDeep('異常なし', problems, []);
  eqDeep('1 行目は 1 回も書かない', sheet.wrote[1], undefined);
  eqDeep('12/1（火）の星期は E 欄', sheet.wrote[2][5], '二');
  eqDeep('12/7（月）の星期は K 欄', sheet.wrote[2][11], '一');
  eqDeep('12/31（木）の星期は AI 欄', sheet.wrote[2][35], '四');
  eqDeep('手で足した 11/30 の欄は書き換えない', sheet.wrote[2][4], undefined);
  eqDeep('12/5（土）は I 欄が赤', sheet.painted[9].bg, g.WEEKEND_HEADER_BG);
  eqDeep('12/6（日）は J 欄が赤', sheet.painted[10].bg, g.WEEKEND_HEADER_BG);
  eqDeep('12/25（祝日）は AC 欄が赤', sheet.painted[29].bg, g.WEEKEND_HEADER_BG);
  eqDeep('11/30 の欄は塗らない', sheet.painted[4], undefined);
});

test('星期ラベルは毎回その年で書き直す（年を越した分頁の使い回し）', () => {
  // 分頁名に年が無いので、去年作った分頁がそのまま今年の同じ月として使われる。
  // 2025/12/1=月、2026/12/1=火。ラベルと色は必ず同じ (year, month) から出す。
  const sheet = fakeHeaderSheet('12月排班班表（test-dow-year）');
  g.refreshMonthHeader_(sheet, 2026, 12);
  eqDeep('2026/12/1 は火曜', sheet.wrote[2][4], '二');
  eqDeep('2026/12/31 は木曜', sheet.wrote[2][34], '四');
});

test('標題列の異常は refreshMonthHeader_ が返す（呼び出し側が名指しで言う）', () => {
  const sheet = fakeHeaderSheet('12月排班班表（test-problem）',
    canonicalHeaderRow(31).concat([31]));
  const problems = g.refreshMonthHeader_(sheet, 2026, 12);
  eqDeep('報告は 1 件', problems.length, 1);
  eqDeep('重複した 31 を言う', problems[0].indexOf('31') >= 0, true);
  eqDeep('それでも星期は書く', sheet.wrote[2][4], '二');
});

/* ============================================================
 * 外部検証（tokeninfo / LINE verify）のブレーカー
 * API_TOKEN は公開されているので、ここが唯一「UrlFetch の 1 日枠を
 * 外から削られない」ための砦になる。
 * ========================================================== */

/** CacheService.getScriptCache() のふり（TTL は無視する） */
function fakeCache() {
  const store = {};
  return {
    store: store,
    get: (k) => (k in store ? store[k] : null),
    put(k, v) { store[k] = String(v); },
  };
}

test('失敗が閾値に達するまではブレーカーを開かない', () => {
  const cache = fakeCache();
  eqDeep('最初は閉じている', g.verifyBreakerOpen_(cache), false);

  for (let i = 0; i < g.VERIFY_FAIL_LIMIT - 1; i++) g.noteVerifyFailure_(cache);
  eqDeep('閾値の1回前はまだ閉じている', g.verifyBreakerOpen_(cache), false);

  g.noteVerifyFailure_(cache);
  eqDeep('閾値に達したら開く', g.verifyBreakerOpen_(cache), true);
});

test('ブレーカーは Google と LINE で同じ鍵を共有する（UrlFetch 枠は 1 つ）', () => {
  const cache = fakeCache();
  for (let i = 0; i < g.VERIFY_FAIL_LIMIT; i++) g.noteVerifyFailure_(cache);
  eqDeep('トリップの鍵が立つ', cache.get(g.VERIFY_TRIP_KEY), '1');

  // 鍵が消えた（＝TTL 切れ）ら、また外へ出られる
  delete cache.store[g.VERIFY_TRIP_KEY];
  eqDeep('TTL が切れれば閉じる', g.verifyBreakerOpen_(cache), false);
});


/* ============================================================
 * 日次の店舗合計時數（POST action=getDailyHours）
 * ------------------------------------------------------------
 * 向こう（taipei-salesreport）の日報が、その日の営業額と並べて
 * 人件費の目安を出すために叩く。**氏名は返さない**ので、
 * 返り値に姓名が混ざっていないことも確かめる。
 * ========================================================== */

/** 月の分頁 1 枚のふり。grid は 1 行目＝日付標題、3 行目から員工 */
function fakeSheet(name, grid) {
  function val(r, c) {
    const row = grid[r - 1] || [];
    return row[c - 1] === undefined ? '' : row[c - 1];
  }
  return {
    getName: () => name,
    getLastRow: () => grid.length,
    // 「確保された列」ではなく「中身のある最終列」。空の分頁は 0。
    getLastColumn: () => grid.reduce((max, r) => Math.max(max, r.length), 0),
    getRange(row, col, numRows, numCols) {
      const n = numRows === undefined ? 1 : numRows;
      const m = numCols === undefined ? 1 : numCols;
      // GAS は 0 行／0 列の範囲を例外にする。ここで素通りさせると、
      // 空の分頁で落ちるのを見逃す（Codex のレビュー 2 件目）。
      if (n < 1 || m < 1) throw new Error('The number of rows/columns in the range must be at least 1');
      const block = [];
      for (let r = row; r < row + n; r++) {
        const line = [];
        for (let c = col; c < col + m; c++) line.push(val(r, c));
        block.push(line);
      }
      return {
        getValues: () => block,
        getDisplayValues: () => block.map((line) => line.map(String)),
        getDisplayValue: () => String(block[0][0]),
      };
    },
  };
}

/**
 * 12 月の分頁。日付欄の位置は 1 行目だけが決める（位置では決め打ちしない）ので、
 * わざと D 欄を 1 本空けてずらし、**7 日の標題だけ抜いてある**
 * （手で欄をいじった分頁のつもり。day_column_not_found の確認用）。
 */
function fakeDecemberSheet() {
  const SHIFTS = { 6: { '王大明': '11:00@15:00', '李小華': '排休@day off', '張三': '17:00@21:30' } };

  const header = ['職稱', '姓名', 'Email', ''];
  for (let day = 1; day <= 31; day++) header.push(day === 7 ? '' : day);

  function staffRow(role, name, email) {
    const row = [role, name, email, ''];
    for (let day = 1; day <= 31; day++) {
      const cell = (SHIFTS[day] || {})[name] || '';
      row.push(cell.replace('@', '\n'));
    }
    return row;
  }

  return fakeSheet('12月排班班表', [
    header,
    ['', '', '', ''],
    staffRow('PT', '王大明', 'w@example.com'),
    staffRow('正職', '李小華', ''),
    staffRow('PT', '張三', ''),
  ]);
}

const december = fakeDecemberSheet();
// 名前だけ手で作った分頁（1 行目すら無い）。getLastColumn() が 0 を返す。
const emptyNovember = fakeSheet('11月排班班表', []);
const sheetsByName = {};
sheetsByName[december.getName()] = december;
sheetsByName[emptyNovember.getName()] = emptyNovember;
g.__setFakeSpreadsheet({
  getSheetByName: (n) => (n in sheetsByName ? sheetsByName[n] : null),
  getSheets: () => [december, emptyNovember],
});

// 「今日」は固定して渡す。実行した日によって結果が変わるテストにしないため
// （聞ける範囲の判定が今日を見る）。
const NOW = new Date(2026, 11, 10);   // 2026-12-10

function dailyHours(date) {
  return JSON.parse(g.handleGetDailyHours_({ action: 'getDailyHours', date: date }, NOW));
}

test('日付欄 1 本から分数と人数を数える（排休・空白・時刻でない字は 0）', () => {
  const cells = ['11:00\n15:00', '排休\nday off', '', '17:00\n21:30', 'これは時刻ではない'];
  eqDeep('合計分数', g.dailyMinutesTotal_(cells).minutes, 240 + 270);
  eqDeep('人数は時間が入っている人だけ', g.dailyMinutesTotal_(cells).peopleCount, 2);
  eqDeep('誰も入っていない日は 0 分', g.dailyMinutesTotal_(['', '排休']).minutes, 0);
  eqDeep('誰も入っていない日は 0 人', g.dailyMinutesTotal_(['', '排休']).peopleCount, 0);
  eqDeep('空配列でも落ちない', g.dailyMinutesTotal_([]), { minutes: 0, peopleCount: 0 });
});

test('getDailyHours は店舗合計の分数と人数だけを返す（氏名は返さない）', () => {
  const res = dailyHours('2026-12-06');
  eqDeep('ok', res.ok, true);
  eqDeep('聞かれた日をそのまま返す', res.date, '2026-12-06');
  eqDeep('合計分数（王 240 + 張 270、李は排休で 0）', res.minutes, 510);
  eqDeep('人数は 2（排休は数えない）', res.peopleCount, 2);
  // 「王大明が入っていない」だけでは、別の人の姓名・職稱・時段が増えても通る。
  // 返り値のキーそのものを固定して、増えたら落ちるようにする。
  eqDeep('返すのはこの 4 つだけ（姓名・時段・職稱は返さない）',
    Object.keys(res).sort(), ['date', 'minutes', 'ok', 'peopleCount']);
});

test('誰も入っていない日も 0 を返す（空の日と「欄が無い」を混ぜない）', () => {
  const res = dailyHours('2026-12-09');
  eqDeep('ok', res.ok, true);
  eqDeep('0 分', res.minutes, 0);
  eqDeep('0 人', res.peopleCount, 0);
  eqDeep('note は付かない（欄はある）', 'note' in res, false);
});

test('日付欄・分頁が無いのは異常ではない（ok:true + note で返す）', () => {
  // 1 行目に「7」が無い分頁（手で欄をいじった状態）
  const noCol = dailyHours('2026-12-07');
  eqDeep('ok のまま', noCol.ok, true);
  eqDeep('理由を note で言う', noCol.note, 'day_column_not_found');
  eqDeep('分数は 0', noCol.minutes, 0);
  eqDeep('人数は 0', noCol.peopleCount, 0);

  // 10 月の分頁はそもそも無い（過去の月を消した、まだ建てていない等）
  const noSheet = dailyHours('2026-10-06');
  eqDeep('ok のまま', noSheet.ok, true);
  eqDeep('理由を note で言う', noSheet.note, 'month_sheet_not_found');
  eqDeep('分数は 0', noSheet.minutes, 0);

  // 11 月の分頁は名前だけあって中身が空（getLastColumn() が 0）。
  // ここを見落とすと headerRow_ が例外を投げ、doPost の catch が
  // 生の例外文字列を ok:false で返す（約束した note にならない）。
  const empty = dailyHours('2026-11-06');
  eqDeep('ok のまま', empty.ok, true);
  eqDeep('理由を note で言う', empty.note, 'month_sheet_empty');
  eqDeep('分数は 0', empty.minutes, 0);
});

test('古すぎる・先すぎる日は断る（別の年の分頁の数字を返さないため）', () => {
  // monthSheet_ は年を見ないので、2025-12-06 は 2026 年の 12 月の分頁に当たる。
  // ここが素通りすると、別の年の数字を ok:true で返す。
  eqDeep('去年の同じ月', dailyHours('2025-12-06').error, 'date_out_of_range');
  eqDeep('去年の同じ月の数字は返さない', 'minutes' in dailyHours('2025-12-06'), false);
  eqDeep('92 日前は聞ける', dailyHours('2026-09-09').ok, true);
  eqDeep('93 日前は断る', dailyHours('2026-09-08').error, 'date_out_of_range');
  eqDeep('31 日後は聞ける', dailyHours('2027-01-10').ok, true);
  eqDeep('32 日後は断る', dailyHours('2027-01-11').error, 'date_out_of_range');
});

test('実在しない日・形の違う日は error で返す（0 と混ぜない）', () => {
  eqDeep('2026-02-31', dailyHours('2026-02-31').error, 'bad_date');
  eqDeep('2026/12/06', dailyHours('2026/12/06').error, 'bad_date');
  eqDeep('空', dailyHours('').error, 'bad_date');
  eqDeep('date ごと無い', JSON.parse(g.handleGetDailyHours_({})).error, 'bad_date');
});

/**
 * ここまでは handleGetDailyHours_ / checkDailyHoursKey_ を直に呼んでいる。
 * それだけだと **doPost の鍵チェックを消してもテストが全部通る**ので、
 * 公開の入口（doPost / doGet）そのものを通して関門を守る。
 * 日付は「今日」を使う（doPost は now を渡せないため）。分頁が無い月なら
 * note が付くだけで、関門を越えたかどうかは ok / error で分かる。
 */
const REAL_KEY = 'k3y-from-salesreport';
function postDailyHours(body, parameter) {
  return JSON.parse(g.doPost({
    parameter: parameter || {},
    postData: { contents: JSON.stringify(body) },
  }));
}
function todayISO() {
  const d = new Date();
  const p2 = (n) => (n < 10 ? '0' + n : '' + n);
  return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate());
}

test('doPost：正しい鍵だけが集計まで届く（鍵は本文の key だけ）', () => {
  g.__props.DAILY_HOURS_API_KEY = REAL_KEY;
  try {
    const ok = postDailyHours({ action: 'getDailyHours', date: todayISO(), key: REAL_KEY });
    eqDeep('正しい鍵なら通る', ok.ok, true);
    eqDeep('分数は数字で返る', typeof ok.minutes, 'number');
    eqDeep('人数も数字で返る', typeof ok.peopleCount, 'number');
    eqDeep('姓名の欄は増えない',
      Object.keys(ok).filter((k) => ['ok', 'date', 'minutes', 'peopleCount', 'note'].indexOf(k) === -1), []);

    const wrong = postDailyHours({ action: 'getDailyHours', date: todayISO(), key: REAL_KEY + 'x' });
    eqDeep('違う鍵は拒否', wrong.error, 'unauthorized');
    eqDeep('違う鍵には数字を返さない', 'minutes' in wrong, false);

    const none = postDailyHours({ action: 'getDailyHours', date: todayISO() });
    eqDeep('鍵なしは拒否', none.error, 'unauthorized');

    // クエリ文字列の鍵は受けない（網址はリクエスト紀錄に残るため）
    const viaQuery = postDailyHours(
      { action: 'getDailyHours', date: todayISO() }, { key: REAL_KEY });
    eqDeep('クエリ文字列の鍵では通らない', viaQuery.error, 'unauthorized');

    // 鍵は通ったが日付が壊れている＝関門の先（ハンドラ）まで届いている証拠
    const badDate = postDailyHours({ action: 'getDailyHours', date: '2026/12/06', key: REAL_KEY });
    eqDeep('鍵が合えばハンドラまで届く', badDate.error, 'bad_date');

    // 鍵が未設定なら、正しい鍵を知っていても通らない（fail-closed）
    delete g.__props.DAILY_HOURS_API_KEY;
    const unset = postDailyHours({ action: 'getDailyHours', date: todayISO(), key: REAL_KEY });
    eqDeep('鍵が未設定なら一律拒否', unset.error, 'unauthorized');
  } finally {
    delete g.__props.DAILY_HOURS_API_KEY;
  }
});

test('doGet には getDailyHours の経路が無い（GET は鍵が網址に出る）', () => {
  g.__props.DAILY_HOURS_API_KEY = REAL_KEY;
  try {
    const res = JSON.parse(g.doGet({
      parameter: { action: 'getDailyHours', date: todayISO(), key: REAL_KEY },
    }));
    eqDeep('GET では通らない', res.ok, false);
    eqDeep('GET では数字を返さない', 'minutes' in res, false);
  } finally {
    delete g.__props.DAILY_HOURS_API_KEY;
  }
});

test('鍵は未設定なら一律拒否（この 1 本は ID Token を見ない）', () => {
  delete g.__props.DAILY_HOURS_API_KEY;
  eqDeep('未設定なら何を出しても通さない', g.checkDailyHoursKey_('whatever'), false);
  eqDeep('未設定で空を出しても通さない', g.checkDailyHoursKey_(''), false);

  g.__props.DAILY_HOURS_API_KEY = 'PASTE_DAILY_HOURS_API_KEY_IN_SCRIPT_PROPERTIES';
  eqDeep('PASTE_ の佔位字串は未設定とみなす',
    g.checkDailyHoursKey_('PASTE_DAILY_HOURS_API_KEY_IN_SCRIPT_PROPERTIES'), false);

  g.__props.DAILY_HOURS_API_KEY = REAL_KEY;
  eqDeep('正しい鍵は通る', g.checkDailyHoursKey_(REAL_KEY), true);
  eqDeep('前後の空白は吸収する', g.checkDailyHoursKey_(' ' + REAL_KEY + ' '), true);
  eqDeep('違う鍵は拒否', g.checkDailyHoursKey_(REAL_KEY + '-x'), false);
  eqDeep('空は拒否', g.checkDailyHoursKey_(''), false);
  eqDeep('null は拒否', g.checkDailyHoursKey_(null), false);
  delete g.__props.DAILY_HOURS_API_KEY;
});
