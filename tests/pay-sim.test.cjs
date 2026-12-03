const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  estIncome, progressPct, remainingAmount, remainingHours, shiftsNeeded, namedShiftTypes,
} = require('../frontend/js/pay-sim.js');

const PRESETS = [
  { key: 'morning', name: '早班', start: '10:30', end: '15:30' },
  { key: 'midlate', name: '下午晚班', start: '15:30', end: null },
  { key: 'late', name: '晚班', start: '17:30', end: null },
  { key: 'full', name: '全班', start: '10:30', end: null },
];
// frontend/js/app.js の dayMax と同じ規則（金=5・土=6 は 22:00 閉店）
function dayMax(d) { const w = d.getDay(); return (w === 5 || w === 6) ? '22:00' : '21:30'; }

test('estIncome: 60分・時薪200元 -> 200元', () => {
  assert.equal(estIncome(60, 200), 200);
});

test('estIncome: 90分・時薪200元 -> 300元（四捨五入）', () => {
  assert.equal(estIncome(90, 200), 300);
});

test('estIncome: 時薪未設定（null）なら0', () => {
  assert.equal(estIncome(60, null), 0);
});

test('estIncome: 分がマイナスなら0', () => {
  assert.equal(estIncome(-30, 200), 0);
});

test('progressPct: 収入1000・目標2000 -> 50%', () => {
  assert.equal(progressPct(1000, 2000), 50);
});

test('progressPct: 収入が目標を超えたら100%で止まる', () => {
  assert.equal(progressPct(3000, 2000), 100);
});

test('progressPct: 目標未設定（null/0）なら0除算せず0', () => {
  assert.equal(progressPct(1000, 0), 0);
  assert.equal(progressPct(1000, null), 0);
});

test('remainingAmount: 目標2000・収入1200 -> 残り800', () => {
  assert.equal(remainingAmount(1200, 2000), 800);
});

test('remainingAmount: 達成済み（収入>=目標）なら0', () => {
  assert.equal(remainingAmount(2500, 2000), 0);
});

test('remainingAmount: 目標未設定（null/0）なら0', () => {
  assert.equal(remainingAmount(1200, 0), 0);
  assert.equal(remainingAmount(1200, null), 0);
});

test('remainingHours: 残り900元・時薪200元 -> 4.5時間', () => {
  assert.equal(remainingHours(900, 200), 4.5);
});

test('remainingHours: 残り0（達成済み）なら0時間', () => {
  assert.equal(remainingHours(0, 200), 0);
});

test('remainingHours: 時薪未設定（null/0）なら0除算せず0', () => {
  assert.equal(remainingHours(900, 0), 0);
  assert.equal(remainingHours(900, null), 0);
});

test('shiftsNeeded: 残り500元・1班200元 -> 3回（切り上げ）', () => {
  assert.equal(shiftsNeeded(500, 200), 3);
});

test('shiftsNeeded: 割り切れる場合はそのまま（残り400元・1班200元 -> 2回）', () => {
  assert.equal(shiftsNeeded(400, 200), 2);
});

test('shiftsNeeded: 残りが0（達成済み）なら0回', () => {
  assert.equal(shiftsNeeded(0, 200), 0);
});

test('shiftsNeeded: 1班の収入が未設定（null/0）なら0除算せず0', () => {
  assert.equal(shiftsNeeded(500, 0), 0);
  assert.equal(shiftsNeeded(500, null), 0);
});

test('shiftsNeeded: 残りがマイナスなら0', () => {
  assert.equal(shiftsNeeded(-100, 200), 0);
});

test('namedShiftTypes: 固定時刻の班（早班）は複数日でも1種類にまとめ、次数を数える', () => {
  const entries = [
    { date: '2026-11-02', day: 2, start: '10:30', end: '15:30', minutes: 300 },
    { date: '2026-11-09', day: 9, start: '10:30', end: '15:30', minutes: 300 },
  ];
  const types = namedShiftTypes(entries, PRESETS, dayMax);
  assert.equal(types.length, 1);
  assert.deepEqual(types[0], { start: '10:30', end: '15:30', minutes: 300, count: 2, name: '早班' });
});

test('namedShiftTypes: end:null の班は平日と週末で終業時刻が違うため別種として数える', () => {
  const entries = [
    { date: '2026-11-02', day: 2, start: '15:30', end: '21:30', minutes: 360 }, // 月曜
    { date: '2026-11-07', day: 7, start: '15:30', end: '22:00', minutes: 390 }, // 土曜
  ];
  const types = namedShiftTypes(entries, PRESETS, dayMax);
  assert.equal(types.length, 2);
  assert.ok(types.every(function (t) { return t.name === '下午晚班'; }));
  const byEnd = Object.fromEntries(types.map(function (t) { return [t.end, t.count]; }));
  assert.deepEqual(byEnd, { '21:30': 1, '22:00': 1 });
});

test('namedShiftTypes: どの preset にも一致しない時間帯は name:null（時間帯のみ表示）', () => {
  const entries = [{ date: '2026-11-02', day: 2, start: '11:00', end: '14:00', minutes: 180 }];
  const types = namedShiftTypes(entries, PRESETS, dayMax);
  assert.equal(types.length, 1);
  assert.equal(types[0].name, null);
});

test('namedShiftTypes: 出現回数が多い順、同数なら開始時刻の早い順', () => {
  const entries = [
    { date: '2026-11-02', day: 2, start: '17:30', end: '21:30', minutes: 240 }, // 晚班 x1
    { date: '2026-11-03', day: 3, start: '10:30', end: '15:30', minutes: 300 }, // 早班 x2
    { date: '2026-11-09', day: 9, start: '10:30', end: '15:30', minutes: 300 },
  ];
  const types = namedShiftTypes(entries, PRESETS, dayMax);
  assert.deepEqual(types.map(function (t) { return t.name; }), ['早班', '晚班']);
});

test('namedShiftTypes: 確定実績が0件なら空配列', () => {
  assert.deepEqual(namedShiftTypes([], PRESETS, dayMax), []);
});

test('namedShiftTypes: start/end が読めない行は無視する', () => {
  const entries = [{ date: '2026-11-02', day: 2, start: '', end: '', minutes: 0 }];
  assert.deepEqual(namedShiftTypes(entries, PRESETS, dayMax), []);
});
