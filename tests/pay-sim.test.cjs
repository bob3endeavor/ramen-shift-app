const { test } = require('node:test');
const assert = require('node:assert/strict');
const { estIncome, progressPct, remainingAmount, remainingHours } = require('../frontend/js/pay-sim.js');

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
