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

/** 紀錄の「採用狀態」に入れる、復原済みの印。undoAutoShift_ がこれを書き、
 *  採用率の計算（readAutoShiftLogByDateName_）はこの行の「新內容」を
 *  確定として数えない——取り消した套用の結果が公平性に残り続けないように。 */
const AUTO_SHIFT_LOG_UNDONE = '已復原';

/** 紀錄を書いた直後・グリッドに書く前の状態。グリッドの書き込みが途中で失敗
 *  したら行はこのまま残る——「套用済み」として採用率に数えてしまわないよう、
 *  この印が付いた行の「新內容」は確定として読まない（復原はできる：
 *  原內容/原底色は既に入っているので、そのまま戻せば元の希望に戻る）。 */
const AUTO_SHIFT_LOG_PENDING = '套用中';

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

/** 営業時間の上限（frontend/js/app.js の dayMax と同じ規則のサーバー側版）。
 *  金・土は22:00閉店、他の曜日は21:30（店長の指定）。
 *  片方だけ直すと、画面で入れられる時刻が後端で弾かれる（または逆）。 */
const AUTO_SHIFT_OPEN_TIME = '10:30';
function autoShiftDayMax_(dateStr) {
  const d = parseISO_(dateStr); // 既存ヘルパー、Code.gs
  const w = d.getDay(); // 0=日...6=土
  return (w === 5 || w === 6) ? '22:00' : '21:30';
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
 * 星期は 1=一...6=六、7=日（ISO 週番号）。**既にある分頁には触らない**ので、
 * ここを変えても運用中の試算表は変わらない（店長が管理頁で直す）。
 *
 * 人数は「平日（月〜金）」と「週末（土・日）」で分ける。閉店時刻は dayMax
 * （frontend/js/app.js）に合わせる——金・土は 22:00、ほかは 21:30。
 * 金曜は閉店が遅いだけで人数は平日の値（店長が後から管理頁で上げられる）、
 * 日曜は閉店が早いだけで人数は週末の値。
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
  const fridaySlots = [   // 人数は平日と同じ、閉店だけ 22:00
    [10, 30, 15, 30, 2, 3, 0],
    [15, 30, 17, 30, 1, 2, 0],
    [17, 30, 22, 0, 2, 3, 0],
  ];
  const saturdaySlots = [
    [10, 30, 15, 30, 3, 4, 0],
    [15, 30, 17, 30, 2, 3, 0],
    [17, 30, 22, 0, 3, 4, 0],
  ];
  const sundaySlots = [   // 人数は週末、閉店は 21:30
    [10, 30, 15, 30, 3, 4, 0],
    [15, 30, 17, 30, 2, 3, 0],
    [17, 30, 21, 30, 3, 4, 0],
  ];
  const rows = [];
  [1, 2, 3, 4].forEach(function (weekday) {
    weekdaySlots.forEach(function (h) { rows.push(row_(weekday, h)); });
  });
  fridaySlots.forEach(function (h) { rows.push(row_(5, h)); });
  saturdaySlots.forEach(function (h) { rows.push(row_(6, h)); });
  sundaySlots.forEach(function (h) { rows.push(row_(7, h)); });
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

/**
 * 自由入力（姓名・備註）の受け入れ検証。先頭が = の文字列を setValues に
 * 渡すと**数式として**保存され、入れた文字列と読み戻す文字列が変わってしまう
 * （姓名なら名簿と一致しなくなる）。黙って書き換えるより、断って
 * 店長に直してもらう方が分かりやすいので、ここで弾く。
 */
function autoShiftFreeText_(raw, maxLen) {
  const s = String(raw == null ? '' : raw).trim();
  if (s.charAt(0) === '=') return null; // 数式になってしまう
  return s.slice(0, maxLen || 200);
}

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
  const noteText = autoShiftFreeText_(r.note, 200);
  if (noteText === null) return null;
  return {
    weekday: weekday.value,
    start: normTime_(r.start),
    end: normTime_(r.end),
    minCount: minCount.value,
    idealCount: idealCount.value,
    seniorCount: seniorCount.value,
    note: noteText,
  };
}

function validateAutoShiftStaffRow_(r) {
  r = r || {};
  const name = autoShiftFreeText_(r.name, 100);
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
  const nameA = autoShiftFreeText_(r.nameA, 100);
  const nameB = autoShiftFreeText_(r.nameB, 100);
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

/**
 * 套用する日付の集合そのものの検証。画面は必ず「表示している1週間」を送るが、
 * ここは /exec を直接叩かれる口なので、別の週・実在しない日・何十日ぶんを
 * まとめて書き込まれないことを確かめる。
 *
 * - 'YYYY-MM-DD' の形で、しかも実在する日付（2026-11-31 は Date が
 *   12-01 に丸めるので、往復させて確かめる）
 * - 同じ ISO 週（月曜起点）に収まっていること＝最大7日・年も自動的に固定
 */
function autoShiftRealDate_(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const dt = new Date(y, mo - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null;
  return dt;
}

function validateAutoShiftDates_(dates, now) {
  if (!dates.length) return { ok: true };
  if (dates.length > 7) return { ok: false, error: 'too_many_dates' };

  let monday = null;
  const parsed = [];
  for (let i = 0; i < dates.length; i++) {
    const dt = autoShiftRealDate_(dates[i]);
    if (!dt) return { ok: false, error: 'bad_date' };
    const mon = isoDateStr_(isoMonday_(dt));
    if (monday === null) monday = mon;
    else if (mon !== monday) return { ok: false, error: 'dates_span_weeks' };
    parsed.push(dt);
  }

  // 年も確かめる。monthSheet_（Code.gs）は年を見ず『11月排班班表』を名前だけで
  // 探すので、別の年の日付を投げると**今年の**分頁に書き込まれてしまう。
  // この試算表は年度ごとに1冊なので、基本は「今年」だけを許す。
  // 例外は年をまたぐ週（月曜と日曜で年が違う週）——その週だけ隣の年も許す。
  const year = (now || new Date()).getFullYear();
  const mondayDate = isoMonday_(parsed[0]);
  const sundayDate = addDays_(mondayDate, 6);
  const weekSpansYears = mondayDate.getFullYear() !== sundayDate.getFullYear();
  for (let i = 0; i < parsed.length; i++) {
    const y = parsed[i].getFullYear();
    if (y === year) continue;
    if (weekSpansYears && (y === year - 1 || y === year + 1)) continue;
    return { ok: false, error: 'date_wrong_year' };
  }
  return { ok: true };
}

/**
 * 1日ぶんの開早担当の検証：立てられるのは1人までで、その人は
 * 朝イチの時段（`自動排班需求` のその曜日で最も早い時段）にかかっていること。
 * 画面はそう作ってあるが、ここを素通りさせると夕方だけの人に黄色（＝開早担当）
 * が付き、色の意味が崩れる。
 */
function validateAutoShiftOpeners_(dateStr, dayAssign, needs) {
  const weekday = isoWeekdayOfDate_(parseISO_(dateStr));
  const slots = (needs || [])
    .filter(function (n) {
      return n.weekday === weekday && isHHMM_(n.start) && isHHMM_(n.end) && toMin_(n.end) > toMin_(n.start);
    })
    // 並べ替えは frontend の normNeedsForDay と同じ条件にする（開始→終了）。
    // ここが片方だけ開始順だと、同じ開始時刻の時段が2行あるときに
    // 「朝イチの時段」が画面と後端で食い違う。
    .sort(function (a, b) { return (toMin_(a.start) - toMin_(b.start)) || (toMin_(a.end) - toMin_(b.end)); });
  const morning = slots.length ? slots[0] : null;

  const openers = Object.keys(dayAssign).filter(function (name) {
    const e = dayAssign[name];
    return e && !e.off && e.opener;
  });
  if (openers.length > 1) return { ok: false, error: 'too_many_openers', name: openers[1] };
  if (!openers.length) return { ok: true };
  if (!morning) return { ok: false, error: 'opener_without_morning_slot', name: openers[0] };

  const e = dayAssign[openers[0]];
  const covers = toMin_(e.start) < toMin_(morning.end) && toMin_(morning.start) < toMin_(e.end);
  if (!covers) return { ok: false, error: 'opener_not_in_morning', name: openers[0] };
  return { ok: true };
}

/** 'YYYY-MM-DD' の Date → 1(一)〜7(日)。needs の星期と同じ番号づけ */
function isoWeekdayOfDate_(d) {
  const js = d.getDay();
  return js === 0 ? 7 : js;
}

/**
 * そのセルに書いてよい内容かを、**本人の希望**と突き合わせる。
 *
 * 希望の正解は2系統：`自動排班紀錄` にこの日付+姓名の行があればその「當時希望」
 * （套用でセルの文字は確定内容に置き換わっているので、紀錄にしか本人の希望が
 * 残っていない）。無ければ今のセルの文字。
 *
 * - 希望が空白（読めない）→ 何も書かない。空白セルは埋めない、というこの機能の
 *   ハード要件。画面の「休」ボタンや加工した POST で破れてはいけない。
 * - 希望が排休 → 勤務は書けない（排休は出勤不可）。排休のまま確定するのは可。
 * - 希望が時間帯 → その範囲内の勤務だけ。希望が通らなかった結果としての
 *   排休（灰）は許す（それが公平性指標の分子0のケース）。
 */
function autoShiftWishFor_(cellText, logHit) {
  const wishText = logHit && logHit.wishText ? logHit.wishText : cellText;
  return parseShiftCell_(wishText);
}

function autoShiftEntryFitsWish_(parsed, wish) {
  if (!wish) return false;            // 希望が空白：触らない
  if (parsed.off) return true;        // 排休で確定するのは希望が何であれ許す
  if (wish.off) return false;         // 排休の希望に勤務は入れない
  return toMin_(parsed.start) >= toMin_(wish.start) && toMin_(parsed.end) <= toMin_(wish.end);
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

/**
 * 紀錄の1行を索引に畳み込む（純関数。selfTest で検証する）。
 *
 * 「どちらが本人の希望か」の優先順位がここに集まっている：
 *  - 生きている行（套用済み）：その行の「當時希望」と「新內容」が正解。
 *    セルの文字は套用で確定内容に置き換わっているので当てにできない。
 *  - 『已復原』『套用中』の行：セルは元の内容に戻っている（または一度も
 *    書かれていない）ので、確定は**今のセル**から読む（appliedText を空に）。
 *    希望も、その行より前に生きている行が無ければ今のセルから読む
 *    ——そうしないと、復原したあとに本人が希望を直しても古い希望が勝ち続ける。
 */
function autoShiftFoldLogRow_(map, r) {
  const date = String(r[2] || '').trim();
  const name = String(r[3] || '').trim();
  if (!date || !name) return map;
  const key = date + '|' + name;
  const status = String(r[8] || '').trim();
  const dead = (status === AUTO_SHIFT_LOG_UNDONE || status === AUTO_SHIFT_LOG_PENDING);

  if (dead) {
    const prev = map[key];
    map[key] = {
      appliedText: '',
      // 前に生きている行があればその希望を引き継ぐ（1回目は套用済み・
      // 2回目を復原した、という連鎖のとき、セルには1回目の確定内容が
      // 残っているので、セルを希望として読んではいけない）。
      wishText: prev ? prev.wishText : '',
      pending: status === AUTO_SHIFT_LOG_PENDING,
    };
    return map;
  }

  map[key] = { appliedText: String(r[6] || ''), wishText: String(r[7] || ''), pending: false };
  return map;
}

/** `自動排班紀錄` を { 'date|姓名': {wishText, appliedText} } の索引にする（後の行ほど新しい記録） */
function readAutoShiftLogByDateName_() {
  const sh = autoShiftLogSheet_(false);
  const map = {};
  if (!sh || sh.getLastRow() < 3) return map;
  const rows = sh.getRange(3, 1, sh.getLastRow() - 2, AUTO_SHIFT_LOG_HEADER.length).getDisplayValues();
  rows.forEach(function (r) { autoShiftFoldLogRow_(map, r); });
  return map;
}

/**
 * 既に套用した（まだ復原していない）日付の一覧。
 * 套用するとセルの文字は確定内容に置き換わるので、その週で草案を作り直すと
 * 「確定内容を希望として読む」ことになる——管理頁でそう警告するために返す。
 */
function autoShiftAppliedDates_() {
  const sh = autoShiftLogSheet_(false);
  if (!sh || sh.getLastRow() < 3) return [];
  const rows = sh.getRange(3, 1, sh.getLastRow() - 2, AUTO_SHIFT_LOG_HEADER.length).getDisplayValues();
  const set = {};
  rows.forEach(function (r) {
    const date = String(r[2] || '').trim();
    if (!date) return;
    if (String(r[8] || '').trim() === AUTO_SHIFT_LOG_UNDONE) return;
    // 『套用中』はグリッドに書けたかどうか分からない行。警告は出す側に倒す。
    set[date] = true;
  });
  return Object.keys(set).sort();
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
      const wishText = (logHit && logHit.wishText) ? logHit.wishText : cell.cellText;

      const wishShift = parseShiftCell_(wishText);
      if (!wishShift || wishShift.off) return; // 希望そのものが排休／空白なら除外
      const wishMin = shiftMinutes_(wishShift);
      if (wishMin <= 0) return;

      let confirmedMin = 0;
      if (cell.status === 'confirmed') {
        const appliedText = (logHit && logHit.appliedText) ? logHit.appliedText : cell.cellText;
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
    appliedDates: autoShiftAppliedDates_(),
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
    SpreadsheetApp.flush(); // ロックを離す前に書き切る
  } finally {
    lock.releaseLock();
  }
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
  const dates = Object.keys(assign).sort(); // 決定性：書き込む順を入力のキー順に左右されない

  // 1. 日付そのものの検証（実在する日・同じ1週間・最大7日）。
  const dateCheck = validateAutoShiftDates_(dates);
  if (!dateCheck.ok) return jsonOut_({ ok: false, error: dateCheck.error, date: '', name: '' });

  const needs = readAutoShiftNeeds_();

  // 2. 形の検証：1セルでも失敗したら、何も書かずに即座に返す。
  for (let di = 0; di < dates.length; di++) {
    const date = dates[di];
    const loc = locateDate_(date);
    if (!loc) return jsonOut_({ ok: false, error: 'sheet_or_date_not_found', date: date, name: '' });

    const roster = getRoster_(loc.sheet);
    const dayAssign = assign[date] || {};
    const names = Object.keys(dayAssign);
    for (let ni = 0; ni < names.length; ni++) {
      const name = names[ni];
      if (!roster.some(function (p) { return p.name === name; })) {
        return jsonOut_({ ok: false, error: 'staff_not_found', date: date, name: name });
      }
      if (!validateAutoShiftApplyEntry_(date, dayAssign[name])) {
        return jsonOut_({ ok: false, error: 'bad_entry', date: date, name: name });
      }
    }
    const openerCheck = validateAutoShiftOpeners_(date, dayAssign, needs);
    if (!openerCheck.ok) {
      return jsonOut_({ ok: false, error: openerCheck.error, date: date, name: openerCheck.name || '' });
    }
  }

  // 3. ロックを取ってから、セルの現状を読む → 希望と突き合わせる →
  //    **紀錄を先に確定させてから** グリッドを書く。
  //    紀錄より先にセルを書くと、途中の日や紀錄の書き込みで失敗したときに
  //    「上書きされたのに元の希望と色がどこにも残っていない」状態になり、
  //    復原できなくなる（plan の「記録 → 上書き」の順はそのためにある）。
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return jsonOut_({ ok: false, error: 'busy_try_again' });
  try {
    const batchId = Utilities.getUuid().replace(/-/g, '');
    const appliedAt = Utilities.formatDate(new Date(), ss_().getSpreadsheetTimeZone(), 'yyyy-MM-dd HH:mm');
    const logMap = readAutoShiftLogByDateName_();
    const logRows = [];
    const finalLabels = []; // logRows と同じ並びの「採用狀態」（書き切れてから入れる）
    const writes = []; // [{sheet, col, row, content, color}]

    for (let di = 0; di < dates.length; di++) {
      const date = dates[di];
      const dayAssign = assign[date] || {};
      if (!Object.keys(dayAssign).length) continue; // この日付は誰も触っていない

      const loc = locateDate_(date);
      if (!loc) return jsonOut_({ ok: false, error: 'sheet_or_date_not_found', date: date, name: '' });
      const roster = getRoster_(loc.sheet);
      const range = loc.sheet.getRange(STAFF_START_ROW, loc.col, roster.length, 1);
      const values = range.getValues();
      const colors = range.getBackgrounds();

      for (let i = 0; i < roster.length; i++) {
        const person = roster[i];
        const entry = dayAssign[person.name];
        if (entry === undefined) continue; // 草案が触っていないセル：絶対に埋めない

        const parsed = validateAutoShiftApplyEntry_(date, entry); // 2 で検証済み
        const originalContent = values[i][0];
        const originalColor = colors[i][0];

        // 「當時希望」：紀錄に既にこの日付+姓名の行があれば、そちらの wishText を
        // 引き継ぐ（二回目以降の套用で originalContent を使うと、それは前回の
        // 套用結果であって本人の希望ではないので、公平性の履歴が壊れる）。
        const logHit = logMap[date + '|' + person.name];
        const wish = autoShiftWishFor_(originalContent, logHit);
        if (!autoShiftEntryFitsWish_(parsed, wish)) {
          return jsonOut_({ ok: false, error: 'outside_wish', date: date, name: person.name });
        }
        const wishText = logHit && logHit.wishText ? logHit.wishText : originalContent;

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

        writes.push({ sheet: loc.sheet, col: loc.col, row: person.row, content: newContent, color: newColor });
        logRows.push([batchId, appliedAt, date, person.name, originalContent, originalColor, newContent, wishText, AUTO_SHIFT_LOG_PENDING]);
        finalLabels.push(label);
      }
    }

    if (!logRows.length) {
      // 空の套用：紀錄も lastBatch も触らない（直前の本当のバッチの
      // 復原情報を消してしまわないため）。
      return jsonOut_(getAutoShiftConfig_());
    }

    // 3a. 先に紀錄（これが復原の唯一の正解）。この時点の「採用狀態」は
    // まだ『套用中』——グリッドに書き切れたら 3c で本当の label に差し替える。
    const logSheet = autoShiftLogSheet_(true);
    const logStartRow = logSheet.getLastRow() + 1;
    logSheet.getRange(logStartRow, 1, logRows.length, AUTO_SHIFT_LOG_HEADER.length).setValues(logRows);

    // lastBatch もグリッドより先に立てる。後にすると、グリッドの書き込みで
    // 落ちた批次が「直前の套用」として残らず、復原ボタンから戻せなくなる。
    props_().setProperty(AUTO_SHIFT_LAST_BATCH_PROP, JSON.stringify({ batchId: batchId, appliedAt: appliedAt }));
    SpreadsheetApp.flush();

    // 3b. グリッドへの書き込みは、触った行だけを連続区間ごとにまとめる。
    // 列を丸ごと書き戻すと、触っていない人のセル（＝その間に本人が出した
    // 新しい希望や、跨月の鏡像欄の数式）を古い値で潰してしまう。
    autoShiftWriteCells_(writes);

    // 3c. ここまで来たら全セル書けている。『套用中』を本当の label に替える
    // （紀錄の行は 3a で連続して追記したので1回の setValues で済む）。
    logSheet.getRange(logStartRow, 9, finalLabels.length, 1)
      .setValues(finalLabels.map(function (l) { return [l]; }));
    SpreadsheetApp.flush(); // ロックを離す前に書き切る
  } finally {
    lock.releaseLock();
  }

  return jsonOut_(getAutoShiftConfig_());
}

/**
 * 触ったセルだけを、分頁×列ごと・連続した行のまとまりごとに書く。
 * セル単位の API 呼び出しは遅く、列を丸ごと書き戻すのは危ない（触っていない
 * セルを巻き込む）——その間を取る。
 */
function autoShiftWriteCells_(writes) {
  const groups = {};
  writes.forEach(function (w) {
    const key = w.sheet.getName() + '|' + w.col;
    if (!groups[key]) groups[key] = { sheet: w.sheet, col: w.col, items: [] };
    groups[key].items.push(w);
  });

  Object.keys(groups).sort().forEach(function (key) {
    const g = groups[key];
    g.items.sort(function (a, b) { return a.row - b.row; });

    let run = null;
    function flushRun() {
      if (!run) return;
      const range = g.sheet.getRange(run.row, g.col, run.contents.length, 1);
      range.setValues(run.contents.map(function (c) { return [c]; }));
      range.setBackgrounds(run.colors.map(function (c) { return [c]; }));
      run = null;
    }
    g.items.forEach(function (it) {
      if (run && it.row === run.row + run.contents.length) {
        run.contents.push(it.content);
        run.colors.push(it.color);
        return;
      }
      flushRun();
      run = { row: it.row, contents: [it.content], colors: [it.color] };
    });
    flushRun();
  });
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
  rows.forEach(function (r, i) {
    if (String(r[0] || '') !== String(batchId)) return;
    if (String(r[8] || '').trim() === AUTO_SHIFT_LOG_UNDONE) return; // 既に復原済みの行
    matches.push({
      row: i + 3, date: String(r[2] || ''), name: String(r[3] || ''),
      originalContent: r[4], originalColor: r[5],
    });
  });
  if (!matches.length) return jsonOut_({ ok: false, error: 'batch_not_found' });

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return jsonOut_({ ok: false, error: 'busy_try_again' });
  try {
    const writes = [];
    const restoredRows = [];
    const skipped = [];

    matches.forEach(function (m) {
      const loc = locateDate_(m.date);
      if (!loc) { skipped.push(m.date + ' ' + m.name); return; } // 分頁の構造が変わった
      const roster = getRoster_(loc.sheet);
      const person = roster.find(function (p) { return p.name === m.name; });
      if (!person) { skipped.push(m.date + ' ' + m.name); return; } // 名簿から外れた人
      writes.push({ sheet: loc.sheet, col: loc.col, row: person.row, content: m.originalContent, color: m.originalColor });
      restoredRows.push(m.row);
    });

    autoShiftWriteCells_(writes);

    // 戻した行には「已復原」の印を付ける。これが無いと、採用率の計算が
    // 取り消した套用の結果（新内容）を確定として数え続けてしまう。
    restoredRows.forEach(function (row) {
      logSheet.getRange(row, 9).setValue(AUTO_SHIFT_LOG_UNDONE);
    });

    // 取り消した批次が「直前の套用」として記録されているときだけ、その印を消す
    // （UI は基本的に直前の批次しか復原させないが、念のため一致を確認する）。
    const lastBatch = readAutoShiftLastBatch_();
    if (lastBatch && lastBatch.batchId === batchId && !skipped.length) {
      props_().deleteProperty(AUTO_SHIFT_LAST_BATCH_PROP);
    }
    SpreadsheetApp.flush(); // ロックを離す前に書き切る

    // 戻せなかったセルが1つでもあれば、成功として黙らせない
    // （lastBatch も残すので、構造を直してからもう一度復原できる）。
    if (skipped.length) {
      const res = getAutoShiftConfig_();
      res.ok = false;
      res.error = 'undo_partial';
      res.skipped = skipped;
      return jsonOut_(res);
    }
  } finally {
    lock.releaseLock();
  }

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
