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

// 一度に書き込める行数の保険上限（readRoster_ の MAX_STAFF_ROWS と同じ考え方）
const AUTO_SHIFT_MAX_NEEDS_ROWS = 56;   // 7日 × 最大8時段ぶん
const AUTO_SHIFT_MAX_STAFF_ROWS = 100;
const AUTO_SHIFT_MAX_PAIR_ROWS = 300;

const AUTO_SHIFT_WEIGHTS_PROP = 'AUTO_SHIFT_WEIGHTS';
const AUTO_SHIFT_WEIGHT_KEYS = ['fairness', 'weeklyGoal', 'skill', 'pair', 'continuity', 'fragment'];
const AUTO_SHIFT_WEIGHTS_DEFAULT = { fairness: 3, weeklyGoal: 2, skill: 2, pair: 1, continuity: 2, fragment: 1 };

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

/* ------------------------------------------------------------
 * getAutoShiftConfig / setAutoShiftConfig（純データ関数。jsonOut_ で
 * 包むのは handle* 側。STEP2 で fairness[]、STEP6 で lastBatch を追加する）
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
