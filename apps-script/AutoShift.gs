/**
 * AI 自動排班（設定の保存先・ドラフトの適用）
 * -----------------------------------------------------------
 * 設計：.claude/plans/ai-rustling-popcorn.md
 *
 * Code.gs が既に 4000 行を超えているため、この機能だけ別ファイルに分ける
 * （Apps Script は同一プロジェクト内の .gs ファイルをすべて1つの
 * グローバル名前空間として読み込むので、Code.gs の既存関数
 * （ss_/props_/jsonOut_/pad2_/isHHMM_/toMin_/normTime_/normIntInRange_ など）
 * をそのまま呼べる。import は不要）。
 *
 * STEP1 の範囲：設定4分頁の作成・読み書きと、その往復
 * （getAutoShiftConfig / setAutoShiftConfig）だけ。
 * 判断ロジック（ソルバー）は STEP3 で frontend/js/auto-shift.js に置く。
 * 希望採用率（fairness）は STEP2、適用/復原（紀錄への書き込み）は STEP6。
 *
 * この層は Code.gs の既存の同種コード（paySimSheet_ 系）と同じ理由で
 * node のテストを持たない：SpreadsheetApp / PropertiesService / LockService
 * に結合したコードで、この repo にはローカルで動く GAS ランタイムが無い。
 * Apps Script エディタの selfTest()（STEP7 で検証ケースを追加）と、
 * 示範模式・本番環境での手動確認が検証の本体になる。
 * ========================================================== */

/* ------------------------------------------------------------
 * 設定の保存先（4分頁）
 * ---------------------------------------------------------- */

const AUTO_SHIFT_NEEDS_SHEET_NAME = '自動排班需求';
const AUTO_SHIFT_NEEDS_HEADER = ['星期(1~7)', '開始', '結束', '最低人數', '理想人數', '需資深人數', '備註'];

const AUTO_SHIFT_STAFF_SHEET_NAME = '自動排班員工';
const AUTO_SHIFT_STAFF_HEADER = ['姓名', '能力(1~5)', '每週上限時數', '每週目標時數', '單日最少時數', '單日最多時數', '連續上班上限', '啟用'];

const AUTO_SHIFT_PAIR_SHEET_NAME = '自動排班搭配';
const AUTO_SHIFT_PAIR_HEADER = ['姓名A', '姓名B', '類型(優先|避免)', '權重'];

const AUTO_SHIFT_LOG_SHEET_NAME = '自動排班紀錄';
const AUTO_SHIFT_LOG_HEADER = ['批次ID', '套用時間', '日期', '姓名', '原內容', '原底色', '新內容', '當時希望', '採用狀態'];

const AUTO_SHIFT_SHEET_NOTE = '此分頁為 AI 自動排班的設定/紀錄，可直接在試算表上編輯，與正式排班分頁無關';

/* ------------------------------------------------------------
 * 套用（確定）時に塗る背景色。plan の確定色table由来の固定値——
 * スタイルの選択ではなく、cellColorStatus_ の判定（Code.gs）と
 * 噛み合うことが前提のハード要件（A2 で自己検証する）。
 * ---------------------------------------------------------- */
const AUTO_SHIFT_COLOR_OPENER = '#ffe599';     // 黄 = 開早担当
const AUTO_SHIFT_COLOR_CONFIRMED = '#b6d7a8';  // 緑 = その他の確定
const AUTO_SHIFT_COLOR_OFF = '#d9d9d9';        // 灰 = 排休

/** この3色が cellColorStatus_（Code.gs）に意図どおり判定されるかの自己検証。
 *  色と判定がずれると、確定が社員の週表に出てこなくなる——applyAutoShift_ の
 *  書き込みより前に毎回走らせる、安い静的チェック。 */
function assertAutoShiftColors_() {
  if (cellColorStatus_(AUTO_SHIFT_COLOR_OPENER) !== 'confirmed') throw new Error('opener color must read as confirmed');
  if (cellColorStatus_(AUTO_SHIFT_COLOR_CONFIRMED) !== 'confirmed') throw new Error('confirmed color must read as confirmed');
  if (cellColorStatus_(AUTO_SHIFT_COLOR_OFF) !== 'off') throw new Error('off color must read as off');
}

/** 営業時間の上限（frontend/js/app.js:68 の dayMax と同じ規則のサーバー側版）。
 *  土曜だけ22:00閉店、他の曜日は21:30。 */
const AUTO_SHIFT_OPEN_TIME = '10:30';
function autoShiftDayMax_(dateStr) {
  const d = parseISO_(dateStr); // 既存ヘルパー、Code.gs
  return d.getDay() === 6 ? '22:00' : '21:30';
}

// 一度に書き込める行数の保険上限（readRoster_ の MAX_STAFF_ROWS と同じ考え方）
const AUTO_SHIFT_MAX_NEEDS_ROWS = 56;   // 7日 × 最大8時段ぶん
const AUTO_SHIFT_MAX_STAFF_ROWS = 100;
const AUTO_SHIFT_MAX_PAIR_ROWS = 300;

const AUTO_SHIFT_WEIGHTS_PROP = 'AUTO_SHIFT_WEIGHTS';
const AUTO_SHIFT_WEIGHT_KEYS = ['fairness', 'weeklyGoal', 'skill', 'pair', 'continuity', 'fragment'];
const AUTO_SHIFT_WEIGHTS_DEFAULT = { fairness: 3, weeklyGoal: 2, skill: 2, pair: 1, continuity: 2, fragment: 1 };

/** 直前の套用（批次）。`自動排班紀錄` は追記のみ（undo で消さない）ので、
 *  最終行を見ても「既に復原された」ことが分からない——だから紀錄分頁を
 *  見るのではなく Script Property で別管理する（STEP6 の controller's ruling）。 */
const AUTO_SHIFT_LAST_BATCH_PROP = 'AUTO_SHIFT_LAST_BATCH';

/** 新設時だけヘッダーを書いて隱藏する。既にあれば触らない（paySimSheet_ と同じ流儀） */
function autoShiftSheet_(name, header, createIfMissing) {
  const ss = ss_();
  let sh = ss.getSheetByName(name);
  if (!sh && createIfMissing) {
    sh = ss.insertSheet(name);
    sh.getRange(1, 1).setValue(AUTO_SHIFT_SHEET_NOTE);
    sh.getRange(2, 1, 1, header.length).setValues([header]).setFontWeight('bold');
    sh.setFrozenRows(2);
    sh.hideSheet();
  }
  return sh;
}

/**
 * 初めて作るときだけ、営業時間に合わせた初期の必要人數を流し込む。
 * 星期は 1=一...6=六、7=日（ISO 週番号）。dayMax（frontend/js/app.js:68）は
 * 土曜だけ閉店 22:00・他の曜日は 21:30 なので、延長するのは星期6だけ
 * （Context の「閉店は平日21:30／土曜22:00」が実際の挙動と一致する側。
 * 同じ段落内の「週末」という表現は土日まとめての言い回しであって、
 * 時刻そのものは dayMax に合わせる — plan 内の表記ゆれに対するルーリング）。
 */
const AUTO_SHIFT_NEEDS_DEFAULT_ROWS = (function () {
  function hhmm_(h, m) { return pad2_(h) + ':' + pad2_(m); }
  function row_(weekday, h) {
    return [weekday, hhmm_(h[0], h[1]), hhmm_(h[2], h[3]), h[4], h[5], h[6], ''];
  }
  const weekdaySlots = [
    [10, 30, 15, 30, 2, 3, 0],
    [15, 30, 17, 30, 1, 2, 0],
    [17, 30, 21, 30, 2, 3, 0],
  ];
  const saturdaySlots = [
    [10, 30, 15, 30, 3, 4, 0],
    [15, 30, 17, 30, 2, 3, 0],
    [17, 30, 22, 0, 3, 4, 0],
  ];
  const rows = [];
  [1, 2, 3, 4, 5, 7].forEach(function (weekday) {
    weekdaySlots.forEach(function (h) { rows.push(row_(weekday, h)); });
  });
  saturdaySlots.forEach(function (h) { rows.push(row_(6, h)); });
  rows.sort(function (a, b) { return a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0); });
  return rows;
})();

function autoShiftNeedsSheet_(createIfMissing) {
  const existed = !!ss_().getSheetByName(AUTO_SHIFT_NEEDS_SHEET_NAME);
  const sh = autoShiftSheet_(AUTO_SHIFT_NEEDS_SHEET_NAME, AUTO_SHIFT_NEEDS_HEADER, createIfMissing);
  if (sh && !existed) {
    sh.getRange(3, 1, AUTO_SHIFT_NEEDS_DEFAULT_ROWS.length, AUTO_SHIFT_NEEDS_HEADER.length)
      .setValues(AUTO_SHIFT_NEEDS_DEFAULT_ROWS);
  }
  return sh;
}

function autoShiftStaffSheet_(createIfMissing) {
  return autoShiftSheet_(AUTO_SHIFT_STAFF_SHEET_NAME, AUTO_SHIFT_STAFF_HEADER, createIfMissing);
}

function autoShiftPairSheet_(createIfMissing) {
  return autoShiftSheet_(AUTO_SHIFT_PAIR_SHEET_NAME, AUTO_SHIFT_PAIR_HEADER, createIfMissing);
}

function autoShiftLogSheet_(createIfMissing) {
  return autoShiftSheet_(AUTO_SHIFT_LOG_SHEET_NAME, AUTO_SHIFT_LOG_HEADER, createIfMissing);
}

/* ------------------------------------------------------------
 * 読み取り（分頁 → 配列。分頁が無ければ空陣列）
 * ---------------------------------------------------------- */

function readAutoShiftNeeds_() {
  const sh = autoShiftNeedsSheet_(false);
  if (!sh || sh.getLastRow() < 3) return [];
  const rows = sh.getRange(3, 1, sh.getLastRow() - 2, AUTO_SHIFT_NEEDS_HEADER.length).getDisplayValues();
  const out = [];
  rows.forEach(function (r, i) {
    const weekday = Number(r[0]);
    if (!weekday) return;
    out.push({
      weekday: weekday,
      start: String(r[1] || '').trim(),
      end: String(r[2] || '').trim(),
      minCount: Number(r[3]) || 0,
      idealCount: Number(r[4]) || 0,
      seniorCount: Number(r[5]) || 0,
      note: String(r[6] || ''),
      row: i + 3,
    });
  });
  return out;
}

function readAutoShiftStaff_() {
  const sh = autoShiftStaffSheet_(false);
  if (!sh || sh.getLastRow() < 3) return [];
  const rows = sh.getRange(3, 1, sh.getLastRow() - 2, AUTO_SHIFT_STAFF_HEADER.length).getDisplayValues();
  const out = [];
  rows.forEach(function (r, i) {
    const name = String(r[0] || '').trim();
    if (!name) return;
    out.push({
      name: name,
      skill: Number(r[1]) || 0,
      weeklyMaxHours: Number(r[2]) || 0,
      weeklyGoalHours: Number(r[3]) || 0,
      dayMinHours: Number(r[4]) || 0,
      dayMaxHours: Number(r[5]) || 0,
      continuityMax: Number(r[6]) || 0,
      enabled: String(r[7] || '').trim() === '1' || String(r[7] || '').trim().toUpperCase() === 'TRUE',
      row: i + 3,
    });
  });
  return out;
}

function readAutoShiftPairs_() {
  const sh = autoShiftPairSheet_(false);
  if (!sh || sh.getLastRow() < 3) return [];
  const rows = sh.getRange(3, 1, sh.getLastRow() - 2, AUTO_SHIFT_PAIR_HEADER.length).getDisplayValues();
  const out = [];
  rows.forEach(function (r, i) {
    const nameA = String(r[0] || '').trim();
    const nameB = String(r[1] || '').trim();
    if (!nameA || !nameB) return;
    out.push({
      nameA: nameA,
      nameB: nameB,
      type: String(r[2] || '').trim(),
      weight: Number(r[3]) || 0,
      row: i + 3,
    });
  });
  return out;
}

function readAutoShiftWeights_() {
  let saved = {};
  try {
    saved = JSON.parse(props_().getProperty(AUTO_SHIFT_WEIGHTS_PROP) || '{}') || {};
  } catch (err) {
    saved = {};
  }
  const out = {};
  AUTO_SHIFT_WEIGHT_KEYS.forEach(function (k) {
    out[k] = (typeof saved[k] === 'number' && isFinite(saved[k])) ? saved[k] : AUTO_SHIFT_WEIGHTS_DEFAULT[k];
  });
  return out;
}

function saveAutoShiftWeightsPatch_(patch) {
  const merged = readAutoShiftWeights_();
  Object.keys(patch).forEach(function (k) { merged[k] = patch[k]; });
  props_().setProperty(AUTO_SHIFT_WEIGHTS_PROP, JSON.stringify(merged));
  return merged;
}

/** { batchId, appliedAt } | null（readAutoShiftWeights_ と同じ防御的 try/catch） */
function readAutoShiftLastBatch_() {
  let raw = null;
  try {
    raw = JSON.parse(props_().getProperty(AUTO_SHIFT_LAST_BATCH_PROP) || 'null');
  } catch (err) {
    raw = null;
  }
  if (raw && typeof raw === 'object' && raw.batchId && raw.appliedAt) {
    return { batchId: String(raw.batchId), appliedAt: String(raw.appliedAt) };
  }
  return null;
}

/* ------------------------------------------------------------
 * 書き込み（配列 → 分頁。既存データ行を全部置き換える設定画面向けの
 * 「まるごと上書き」。紀錄分頁だけは追記なので、ここでは触らない）
 * ---------------------------------------------------------- */

function writeAutoShiftRows_(sh, header, rows2d) {
  const lastRow = sh.getLastRow();
  if (lastRow >= 3) sh.getRange(3, 1, lastRow - 2, header.length).clearContent();
  if (rows2d.length) sh.getRange(3, 1, rows2d.length, header.length).setValues(rows2d);
}

/* ------------------------------------------------------------
 * 入力の検証（normIntInRange_ は Code.gs 側の既存ヘルパーを再利用。
 * raw が undefined/null のときは null を返す === 行の必須項目が
 * 抜けているケースも「無効」として自然に拾える）
 * ---------------------------------------------------------- */

/** normIntInRange_ の小数対応版（時數は 32.5 のような値を取るため） */
function normNumInRange_(raw, min, max) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const n = Number(raw);
  if (!isFinite(n)) return { ok: false };
  if (n < min || n > max) return { ok: false };
  return { ok: true, value: n };
}

function validateAutoShiftNeedsRow_(r) {
  r = r || {};
  const weekday = normIntInRange_(r.weekday, 1, 7);
  if (!weekday || !weekday.ok) return null;
  if (!isHHMM_(r.start) || !isHHMM_(r.end)) return null;
  if (toMin_(r.end) <= toMin_(r.start)) return null;
  const minCount = normIntInRange_(r.minCount, 0, 50);
  if (!minCount || !minCount.ok) return null;
  const idealCount = normIntInRange_(r.idealCount, 0, 50);
  if (!idealCount || !idealCount.ok || idealCount.value < minCount.value) return null;
  const seniorCount = normIntInRange_(r.seniorCount, 0, 50);
  if (!seniorCount || !seniorCount.ok || seniorCount.value > idealCount.value) return null;
  return {
    weekday: weekday.value,
    start: normTime_(r.start),
    end: normTime_(r.end),
    minCount: minCount.value,
    idealCount: idealCount.value,
    seniorCount: seniorCount.value,
    note: String(r.note == null ? '' : r.note).trim().slice(0, 200),
  };
}

function validateAutoShiftStaffRow_(r) {
  r = r || {};
  const name = String(r.name == null ? '' : r.name).trim();
  if (!name) return null;
  const skill = normIntInRange_(r.skill, 1, 5);
  if (!skill || !skill.ok) return null;
  const weeklyMaxHours = normNumInRange_(r.weeklyMaxHours, 0, 168);
  if (!weeklyMaxHours || !weeklyMaxHours.ok) return null;
  const weeklyGoalHours = normNumInRange_(r.weeklyGoalHours, 0, 168);
  if (!weeklyGoalHours || !weeklyGoalHours.ok || weeklyGoalHours.value > weeklyMaxHours.value) return null;
  const dayMinHours = normNumInRange_(r.dayMinHours, 0, 24);
  if (!dayMinHours || !dayMinHours.ok) return null;
  const dayMaxHours = normNumInRange_(r.dayMaxHours, 0, 24);
  if (!dayMaxHours || !dayMaxHours.ok || dayMaxHours.value < dayMinHours.value) return null;
  const continuityMax = normIntInRange_(r.continuityMax, 1, 14);
  if (!continuityMax || !continuityMax.ok) return null;
  return {
    name: name,
    skill: skill.value,
    weeklyMaxHours: weeklyMaxHours.value,
    weeklyGoalHours: weeklyGoalHours.value,
    dayMinHours: dayMinHours.value,
    dayMaxHours: dayMaxHours.value,
    continuityMax: continuityMax.value,
    enabled: !!r.enabled,
  };
}

function validateAutoShiftPairRow_(r) {
  r = r || {};
  const nameA = String(r.nameA == null ? '' : r.nameA).trim();
  const nameB = String(r.nameB == null ? '' : r.nameB).trim();
  if (!nameA || !nameB || nameA === nameB) return null;
  if (r.type !== '優先' && r.type !== '避免') return null;
  const weight = normNumInRange_(r.weight, 0, 100);
  if (!weight || !weight.ok) return null;
  return { nameA: nameA, nameB: nameB, type: r.type, weight: weight.value };
}

function validateAutoShiftWeightsPatch_(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const out = {};
  AUTO_SHIFT_WEIGHT_KEYS.forEach(function (k) {
    if (!(k in raw)) return;
    const n = normNumInRange_(raw[k], 0, 20);
    if (n && n.ok) out[k] = n.value;
  });
  return out;
}

/**
 * 套用の1セルぶんの検証（applyAutoShift_ 専用。isHHMM_/toMin_/normTime_ は
 * handleSubmitShift_ / validateAutoShiftNeedsRow_ と同じ既存 Code.gs ヘルパー）。
 * off → { off: true }。それ以外は start/end が HH:MM・順序・営業時間内で
 * あることまで確かめてから正規化して返す。どれかに失敗したら null。
 */
function validateAutoShiftApplyEntry_(dateStr, entry) {
  if (entry && entry.off) return { off: true };
  if (!entry || !isHHMM_(entry.start) || !isHHMM_(entry.end)) return null;
  if (toMin_(entry.end) <= toMin_(entry.start)) return null;
  if (toMin_(entry.start) < toMin_(AUTO_SHIFT_OPEN_TIME)) return null;
  if (toMin_(entry.end) > toMin_(autoShiftDayMax_(dateStr))) return null;
  return { off: false, start: normTime_(entry.start), end: normTime_(entry.end), opener: !!entry.opener };
}

/* ------------------------------------------------------------
 * 希望採用率（公平性の軸）
 * ------------------------------------------------------------
 * 採用率(人) = Σ確定した時數 / Σ希望として出した時數（直近8週・排休と空白は除外）。
 *
 * データ源は2系統：
 *  - `自動排班紀錄` に該当日付+姓名の行があれば、そちらを唯一の正解として使う
 *    （自動排班の適用が元のセル文字を上書きしてしまうため、紀錄にしか
 *    「当時の希望」が残っていない）。
 *  - 紀錄が無い日付は、今のセルから推定する——今の運用では店長は希望の文字を
 *    そのままにして色だけ塗るので、セル文字＝希望、色あり＝採用、白＝不採用
 *    で読める（parseShiftCell_ / cellColorStatus_ を再利用）。
 *
 * 「排休と空白は除外」は**希望そのもの**が排休／空白（解析できない）だった
 * 日を指す。希望が時間帯で、結果が排休（確定が灰色）だった日は「希望が通ら
 * なかった」のでむしろ分子を 0 にして数える（それが公平性指標の本体）。
 *
 * その週のどのセルにも色が無ければ「まだ確定作業をしていない週」として
 * 丸ごと除外する（紀錄の有無ではなく、今のセル色で判定——undoAutoShift で
 * 色が戻された週も「未確定」として扱われるべきため）。
 * ---------------------------------------------------------- */

const AUTO_SHIFT_FAIRNESS_WEEKS = 8;

/** 週の月曜日（ISO週）。getDay() は 0=日なので日曜だけ特別扱いする */
function isoMonday_(d) {
  const day = d.getDay();
  const diff = (day === 0) ? -6 : (1 - day);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + diff);
}

function addDays_(d, n) { return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n); }

function isoDateStr_(d) {
  return d.getFullYear() + '-' + pad2_(d.getMonth() + 1) + '-' + pad2_(d.getDate());
}

/** 直近8週（現在進行中の今週は含まない）。[0]が直前の週、[7]が8週前 */
function autoShiftFairnessWeeks_(now) {
  const thisMonday = isoMonday_(now || new Date());
  const weeks = [];
  for (let k = 1; k <= AUTO_SHIFT_FAIRNESS_WEEKS; k++) {
    const monday = addDays_(thisMonday, -7 * k);
    const dates = [];
    for (let i = 0; i < 7; i++) dates.push(isoDateStr_(addDays_(monday, i)));
    weeks.push(dates);
  }
  return weeks;
}

/**
 * dates（同じ週の7日）ぶんのセルを分頁ごとにまとめて読む
 * （confirmedWeekData_ と同じ「分頁ごとにバッチで読む」作り）。
 * 戻り値：{ hasAnyColor, byDateName: { 'date|姓名': {status, cellText} } }
 */
function autoShiftReadWeekCells_(dates) {
  const byDateName = {};
  let hasAnyColor = false;

  const bySheet = {};
  dates.forEach(function (dateStr) {
    const loc = locateDate_(dateStr);
    if (!loc) return;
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
      items.forEach(function (it) {
        const c = it.col - minCol;
        const status = cellColorStatus_(colors[i][c]);
        if (status) hasAnyColor = true;
        byDateName[it.dateStr + '|' + person.name] = { status: status, cellText: values[i][c] };
      });
    });
  });

  return { hasAnyColor: hasAnyColor, byDateName: byDateName };
}

/** `自動排班紀錄` を { 'date|姓名': {wishText, appliedText} } の索引にする（後の行ほど新しい記録） */
function readAutoShiftLogByDateName_() {
  const sh = autoShiftLogSheet_(false);
  const map = {};
  if (!sh || sh.getLastRow() < 3) return map;
  const rows = sh.getRange(3, 1, sh.getLastRow() - 2, AUTO_SHIFT_LOG_HEADER.length).getDisplayValues();
  rows.forEach(function (r) {
    const date = String(r[2] || '').trim();
    const name = String(r[3] || '').trim();
    if (!date || !name) return;
    map[date + '|' + name] = { appliedText: String(r[6] || ''), wishText: String(r[7] || '') };
  });
  return map;
}

/** [{name, wishMinutes, confirmedMinutes, rate}]（rate は 0-100、希望が無い人は null） */
function autoShiftFairnessStats_() {
  const logMap = readAutoShiftLogByDateName_();
  const totals = {};

  autoShiftFairnessWeeks_().forEach(function (dates) {
    const week = autoShiftReadWeekCells_(dates);
    if (!week.hasAnyColor) return; // まだ確定作業をしていない週は丸ごと除外

    Object.keys(week.byDateName).forEach(function (dateName) {
      const cell = week.byDateName[dateName];
      const name = dateName.slice(dateName.indexOf('|') + 1);
      const logHit = logMap[dateName];
      const wishText = logHit ? logHit.wishText : cell.cellText;

      const wishShift = parseShiftCell_(wishText);
      if (!wishShift || wishShift.off) return; // 希望そのものが排休／空白なら除外
      const wishMin = shiftMinutes_(wishShift);
      if (wishMin <= 0) return;

      let confirmedMin = 0;
      if (cell.status === 'confirmed') {
        const appliedText = logHit ? logHit.appliedText : cell.cellText;
        const appliedShift = parseShiftCell_(appliedText);
        confirmedMin = (appliedShift && !appliedShift.off) ? shiftMinutes_(appliedShift) : 0;
      }
      // status === 'off'（希望が通らず排休で確定）／''（未確定）は confirmedMin = 0 のまま

      if (!totals[name]) totals[name] = { wishMinutes: 0, confirmedMinutes: 0 };
      totals[name].wishMinutes += wishMin;
      totals[name].confirmedMinutes += confirmedMin;
    });
  });

  return Object.keys(totals).sort().map(function (name) {
    const t = totals[name];
    return {
      name: name,
      wishMinutes: t.wishMinutes,
      confirmedMinutes: t.confirmedMinutes,
      rate: t.wishMinutes > 0 ? round1_(100 * t.confirmedMinutes / t.wishMinutes) : null,
    };
  });
}

/* ------------------------------------------------------------
 * getAutoShiftConfig / setAutoShiftConfig（純データ関数。jsonOut_ で
 * 包むのは handle* 側。STEP6 で lastBatch を追加する）
 * ---------------------------------------------------------- */

function getAutoShiftConfig_() {
  autoShiftNeedsSheet_(true);
  autoShiftStaffSheet_(true);
  autoShiftPairSheet_(true);
  autoShiftLogSheet_(true);
  return {
    ok: true,
    needs: readAutoShiftNeeds_(),
    staff: readAutoShiftStaff_(),
    pairs: readAutoShiftPairs_(),
    weights: readAutoShiftWeights_(),
    fairness: autoShiftFairnessStats_(),
    lastBatch: readAutoShiftLastBatch_(),
  };
}

/**
 * body.needs / body.staff / body.pairs は渡された配列だけをまるごと
 * 置き換える（渡さなければそのテーブルは変更しない）。body.weights は
 * 渡したキーだけを既定値の上に上書きする部分更新。
 */
function setAutoShiftConfig_(body) {
  body = body || {};
  const needsIn = Array.isArray(body.needs) ? body.needs : null;
  const staffIn = Array.isArray(body.staff) ? body.staff : null;
  const pairsIn = Array.isArray(body.pairs) ? body.pairs : null;

  if (needsIn && needsIn.length > AUTO_SHIFT_MAX_NEEDS_ROWS) return { ok: false, error: 'too_many_needs_rows' };
  if (staffIn && staffIn.length > AUTO_SHIFT_MAX_STAFF_ROWS) return { ok: false, error: 'too_many_staff_rows' };
  if (pairsIn && pairsIn.length > AUTO_SHIFT_MAX_PAIR_ROWS) return { ok: false, error: 'too_many_pair_rows' };

  let needsRows = null, staffRows = null, pairRows = null;
  if (needsIn) {
    needsRows = needsIn.map(validateAutoShiftNeedsRow_);
    if (needsRows.some(function (r) { return !r; })) return { ok: false, error: 'bad_needs_row' };
  }
  if (staffIn) {
    staffRows = staffIn.map(validateAutoShiftStaffRow_);
    if (staffRows.some(function (r) { return !r; })) return { ok: false, error: 'bad_staff_row' };
  }
  if (pairsIn) {
    pairRows = pairsIn.map(validateAutoShiftPairRow_);
    if (pairRows.some(function (r) { return !r; })) return { ok: false, error: 'bad_pair_row' };
  }
  const weightsPatch = validateAutoShiftWeightsPatch_(body.weights);

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return { ok: false, error: 'busy_try_again' };
  try {
    if (needsRows) {
      writeAutoShiftRows_(autoShiftNeedsSheet_(true), AUTO_SHIFT_NEEDS_HEADER, needsRows.map(function (r) {
        return [r.weekday, r.start, r.end, r.minCount, r.idealCount, r.seniorCount, r.note];
      }));
    }
    if (staffRows) {
      writeAutoShiftRows_(autoShiftStaffSheet_(true), AUTO_SHIFT_STAFF_HEADER, staffRows.map(function (r) {
        return [r.name, r.skill, r.weeklyMaxHours, r.weeklyGoalHours, r.dayMinHours, r.dayMaxHours, r.continuityMax, r.enabled ? 1 : 0];
      }));
    }
    if (pairRows) {
      writeAutoShiftRows_(autoShiftPairSheet_(true), AUTO_SHIFT_PAIR_HEADER, pairRows.map(function (r) {
        return [r.nameA, r.nameB, r.type, r.weight];
      }));
    }
    if (Object.keys(weightsPatch).length) saveAutoShiftWeightsPatch_(weightsPatch);
  } finally {
    lock.releaseLock();
  }
  SpreadsheetApp.flush();
  return { ok: true };
}

/* ------------------------------------------------------------
 * 套用／復原（草案を試算表に書き込む・取り消す。STEP6）
 * ------------------------------------------------------------
 * applyAutoShift_ は setAutoShiftConfig_ と同じ「全部検証してから書く」
 * 規律に従う：assign の全セルが検証を通るまで、どのセルにも書き込まない。
 * 1回の套用は7日×roster人数ぶんのセルになりうるが、setValues/setBackgrounds
 * は分頁（日）ごとに1回だけ呼ぶ——plan の明示的な性能要件。
 * ---------------------------------------------------------- */

/**
 * POST { action:'applyAutoShift', assign: { 'YYYY-MM-DD': { 姓名: {start,end,opener} | {off:true} } } }
 * assign に出てこない日付・姓名のセルは絶対に触らない（空白セルは埋めない、
 * というこの機能全体のルールの、書き込み側への適用）。
 */
function applyAutoShift_(who, body) {
  if (!who.isAdmin) return jsonOut_({ ok: false, error: 'admin_only' });
  assertAutoShiftColors_();

  const assign = (body && body.assign && typeof body.assign === 'object') ? body.assign : {};
  const dates = Object.keys(assign);

  // 1. 検証のみのパス：1セルでも失敗したら、何も書かずに即座に返す。
  for (let di = 0; di < dates.length; di++) {
    const date = dates[di];
    const loc = locateDate_(date);
    if (!loc) return jsonOut_({ ok: false, error: 'sheet_or_date_not_found', date: date, name: '' });

    const roster = getRoster_(loc.sheet);
    const names = Object.keys(assign[date] || {});
    for (let ni = 0; ni < names.length; ni++) {
      const name = names[ni];
      if (!roster.some(function (p) { return p.name === name; })) {
        return jsonOut_({ ok: false, error: 'staff_not_found', date: date, name: name });
      }
      if (!validateAutoShiftApplyEntry_(date, assign[date][name])) {
        return jsonOut_({ ok: false, error: 'bad_entry', date: date, name: name });
      }
    }
  }

  // 2. 全件が通ったので、ロック内でまとめて書く（setAutoShiftConfig_ と同じ流儀）。
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return jsonOut_({ ok: false, error: 'busy_try_again' });
  try {
    const batchId = Utilities.getUuid().replace(/-/g, '');
    const appliedAt = Utilities.formatDate(new Date(), ss_().getSpreadsheetTimeZone(), 'yyyy-MM-dd HH:mm');
    const logMap = readAutoShiftLogByDateName_();
    const logRows = [];

    dates.forEach(function (date) {
      const dayAssign = assign[date] || {};
      if (!Object.keys(dayAssign).length) return; // この日付は誰も触っていない：読み書きごと省く

      const loc = locateDate_(date);
      const roster = getRoster_(loc.sheet);
      const range = loc.sheet.getRange(STAFF_START_ROW, loc.col, roster.length, 1);
      // 書き換える前に、まず全員ぶんの今の内容/色を読む
      // （触らない人の行をそのまま書き戻すのにも、触る人の「原內容/原底色」にも必要）。
      const values = range.getValues();
      const colors = range.getBackgrounds();

      roster.forEach(function (person, i) {
        const entry = dayAssign[person.name];
        if (entry === undefined) return; // 草案が触っていないセル：絶対に埋めない

        const parsed = validateAutoShiftApplyEntry_(date, entry); // 検証済みなので必ず truthy
        const originalContent = values[i][0];
        const originalColor = colors[i][0];

        // 「當時希望」：紀錄に既にこの日付+姓名の行があれば、そちらの wishText を
        // 引き継ぐ（二回目以降の套用で originalContent を使うと、それは前回の
        // 套用結果であって本人の希望ではないので、公平性の履歴が壊れる）。
        const logHit = logMap[date + '|' + person.name];
        const wishText = logHit ? logHit.wishText : originalContent;

        let newContent, newColor, label;
        if (parsed.off) {
          newContent = '排休\nday off';
          newColor = AUTO_SHIFT_COLOR_OFF;
          label = '排休';
        } else if (parsed.opener) {
          newContent = parsed.start + '\n' + parsed.end;
          newColor = AUTO_SHIFT_COLOR_OPENER;
          label = '開早';
        } else {
          newContent = parsed.start + '\n' + parsed.end;
          newColor = AUTO_SHIFT_COLOR_CONFIRMED;
          label = '確定';
        }

        values[i][0] = newContent;
        colors[i][0] = newColor;
        logRows.push([batchId, appliedAt, date, person.name, originalContent, originalColor, newContent, wishText, label]);
      });

      range.setValues(values);
      range.setBackgrounds(colors);
    });

    // 紀錄への追記は、グリッドへの書き込みとはっきり分けて1回だけ行う
    // （日ごとのループの中で appendRow しない）。
    if (logRows.length) {
      const logSheet = autoShiftLogSheet_(true);
      logSheet.getRange(logSheet.getLastRow() + 1, 1, logRows.length, AUTO_SHIFT_LOG_HEADER.length).setValues(logRows);

      // この套用が実際に1件以上のセルに触れた時だけ、lastBatch を更新する。
      // 空の套用（どの日付も誰も触っていない）で上書きすると、直前の本当の
      // バッチの復原情報が消え、復原ボタンが使えなくなってしまう。
      props_().setProperty(AUTO_SHIFT_LAST_BATCH_PROP, JSON.stringify({ batchId: batchId, appliedAt: appliedAt }));
    }
  } finally {
    lock.releaseLock();
  }

  SpreadsheetApp.flush();
  return jsonOut_(getAutoShiftConfig_());
}

/**
 * POST { action:'undoAutoShift', batchId: '<id>' }
 * `自動排班紀錄` の該当バッチの行から、原內容/原底色を読んで書き戻す。
 * 紀錄自体には追記も削除もしない——適用した事実の履歴として残す。
 */
function undoAutoShift_(who, body) {
  if (!who.isAdmin) return jsonOut_({ ok: false, error: 'admin_only' });

  const batchId = body && body.batchId;
  const logSheet = autoShiftLogSheet_(false);
  if (!batchId || !logSheet || logSheet.getLastRow() < 3) {
    return jsonOut_({ ok: false, error: 'batch_not_found' });
  }

  const rows = logSheet.getRange(3, 1, logSheet.getLastRow() - 2, AUTO_SHIFT_LOG_HEADER.length).getValues();
  const matches = [];
  rows.forEach(function (r) {
    if (String(r[0] || '') === String(batchId)) {
      matches.push({ date: String(r[2] || ''), name: String(r[3] || ''), originalContent: r[4], originalColor: r[5] });
    }
  });
  if (!matches.length) return jsonOut_({ ok: false, error: 'batch_not_found' });

  const byDate = {};
  matches.forEach(function (m) {
    if (!byDate[m.date]) byDate[m.date] = [];
    byDate[m.date].push(m);
  });

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return jsonOut_({ ok: false, error: 'busy_try_again' });
  try {
    Object.keys(byDate).forEach(function (date) {
      const loc = locateDate_(date);
      if (!loc) return; // 分頁の構造が後から変わった等：この日付だけは諦める（既知の制約）

      const roster = getRoster_(loc.sheet);
      const range = loc.sheet.getRange(STAFF_START_ROW, loc.col, roster.length, 1);
      const values = range.getValues();
      const colors = range.getBackgrounds();

      byDate[date].forEach(function (m) {
        const idx = roster.findIndex(function (p) { return p.name === m.name; });
        if (idx === -1) return; // 既に名簿から外れた人：この人だけ諦める
        values[idx][0] = m.originalContent;
        colors[idx][0] = m.originalColor;
      });

      range.setValues(values);
      range.setBackgrounds(colors);
    });

    // 取り消した批次が「直前の套用」として記録されているときだけ、その印を消す
    // （UI は基本的に直前の批次しか復原させないが、念のため一致を確認する）。
    const lastBatch = readAutoShiftLastBatch_();
    if (lastBatch && lastBatch.batchId === batchId) {
      props_().deleteProperty(AUTO_SHIFT_LAST_BATCH_PROP);
    }
  } finally {
    lock.releaseLock();
  }

  SpreadsheetApp.flush();
  return jsonOut_(getAutoShiftConfig_());
}

/* ------------------------------------------------------------
 * doGet / doPost から呼ぶ入口（管理員限定）
 * ---------------------------------------------------------- */

/** GET ?action=getAutoShiftConfig（管理員限定） */
function handleGetAutoShiftConfig_(who) {
  if (!who.isAdmin) return jsonOut_({ ok: false, error: 'admin_only' });
  return jsonOut_(getAutoShiftConfig_());
}

/** POST { action:'setAutoShiftConfig', needs?, staff?, pairs?, weights? }（管理員限定） */
function handleSetAutoShiftConfig_(who, body) {
  if (!who.isAdmin) return jsonOut_({ ok: false, error: 'admin_only' });
  const result = setAutoShiftConfig_(body);
  if (!result.ok) return jsonOut_(result);
  return jsonOut_(getAutoShiftConfig_());
}

/** POST { action:'applyAutoShift', assign }（管理員限定。gate は applyAutoShift_ 側） */
function handleApplyAutoShift_(who, body) {
  return applyAutoShift_(who, body);
}

/** POST { action:'undoAutoShift', batchId }（管理員限定。gate は undoAutoShift_ 側） */
function handleUndoAutoShift_(who, body) {
  return undoAutoShift_(who, body);
}
