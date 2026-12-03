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
    const SpreadsheetApp = { flush() {}, getActiveSpreadsheet: () => null, openById: () => null };
    const PropertiesService = { getScriptProperties: () => ({ getProperty: () => null, setProperty() {}, deleteProperty() {} }) };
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
