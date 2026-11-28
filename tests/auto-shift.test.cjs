const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildDraft, recomputeShortagesForDate } = require('../frontend/js/auto-shift.js');

// 2026-11-09=一(Mon) .. 2026-11-15=日(Sun)（isoWeekday: 1=一...7=日）
const MON = '2026-11-09';
const TUE = '2026-11-10';
const WED = '2026-11-11';

function need(weekday, start, end, minCount, idealCount, seniorCount) {
  return { weekday: weekday, start: start, end: end, minCount: minCount, idealCount: idealCount, seniorCount: seniorCount || 0 };
}

test('必要人數を満たす：希望者が多くても minCount/idealCount の人数だけ採用する', () => {
  const out = buildDraft({
    dates: [MON],
    wishes: { [MON]: {
      A: { start: '10:30', end: '15:30' },
      B: { start: '10:30', end: '15:30' },
      C: { start: '10:30', end: '15:30' },
    } },
    needs: [need(1, '10:30', '15:30', 2, 2)],
  });
  const assignedCount = Object.keys(out.assign[MON]).filter((n) => !out.assign[MON][n].off).length;
  assert.equal(assignedCount, 2);
  assert.equal(out.shortages.length, 0);
});

test('希望の外に出ない：割り当ては本人の希望範囲内に収まり、外側は不足として残る', () => {
  const out = buildDraft({
    dates: [MON],
    wishes: { [MON]: { A: { start: '10:30', end: '15:30' } } },
    needs: [need(1, '10:30', '21:30', 1, 1)],
  });
  assert.equal(out.assign[MON].A.start, '10:30');
  assert.equal(out.assign[MON].A.end, '15:30');
  assert.deepEqual(out.shortages, [{ date: MON, from: '15:30', to: '21:30', need: 1, have: 0 }]);
});

test('排休と空白は絶対に割当てない', () => {
  const out = buildDraft({
    dates: [MON],
    wishes: { [MON]: { A: { off: true } } },
    needs: [need(1, '10:30', '15:30', 1, 1)],
  });
  assert.deepEqual(out.assign[MON].A, { off: true });
  assert.equal(out.shortages.some((s) => s.date === MON && s.need === 1 && s.have === 0), true);
});

test('單日最多時數：希望が長くても単日最多時數を超えて伸ばさない', () => {
  const out = buildDraft({
    dates: [MON],
    wishes: { [MON]: { A: { start: '10:30', end: '21:30' } } },
    needs: [need(1, '10:30', '21:30', 1, 1)],
    staff: [{ name: 'A', dayMaxHours: 4 }],
  });
  const a = out.assign[MON].A;
  const minutes = (Number(a.end.split(':')[0]) * 60 + Number(a.end.split(':')[1]))
    - (Number(a.start.split(':')[0]) * 60 + Number(a.start.split(':')[1]));
  assert.ok(minutes <= 4 * 60);
  assert.equal(out.shortages.some((s) => s.date === MON && s.have === 0), true); // 伸ばしきれなかった分は不足に残る
});

test('單日最少時數：不足区間を越えて伸ばしてでも単日最少時數は満たす', () => {
  const out = buildDraft({
    dates: [MON],
    wishes: { [MON]: { A: { start: '10:30', end: '15:30' } } },
    // 不足区間は 10:30-11:30 の1時間だけ（そこから先は既に足りている）
    needs: [need(1, '10:30', '11:30', 1, 1), need(1, '11:30', '15:30', 0, 0)],
    staff: [{ name: 'A', dayMinHours: 3 }],
  });
  const a = out.assign[MON].A;
  assert.equal(a.start, '10:30');
  assert.equal(a.end, '13:30'); // 希望の範囲内で単日最少時數(3h)まで伸ばす
});

test('單日最少時數を満たせない人はそのスロットでは選ばない', () => {
  const out = buildDraft({
    dates: [MON],
    wishes: { [MON]: { A: { start: '10:30', end: '12:00' } } }, // 希望は1.5h
    needs: [need(1, '10:30', '15:30', 1, 1)],
    staff: [{ name: 'A', dayMinHours: 3 }], // 希望内では3hに届かない
  });
  assert.equal(out.assign[MON].A, undefined);
  assert.equal(out.shortages.some((s) => s.date === MON && s.have === 0), true);
});

test('每週上限時數を超える人は（ideal段階では）追加で選ばれない', () => {
  const out = buildDraft({
    dates: [MON, TUE],
    wishes: {
      [MON]: { X: { start: '10:30', end: '15:30' }, Y: { start: '10:30', end: '15:30' } },
      [TUE]: { X: { start: '10:30', end: '15:30' }, Y: { start: '10:30', end: '15:30' } },
    },
    needs: [need(1, '10:30', '15:30', 1, 1), need(2, '10:30', '15:30', 1, 2)],
    staff: [{ name: 'X', weeklyMaxHours: 5 }],
  });
  // 月曜で X が 5h（週上限ちょうど）を使い切る前提：火曜の ideal 増員では選ばれない
  assert.equal(Object.prototype.hasOwnProperty.call(out.assign[TUE], 'X'), false);
});

test('連續上班上限を超える人は（ideal段階では）追加で選ばれない', () => {
  const out = buildDraft({
    dates: [MON, TUE, WED],
    wishes: {
      [MON]: { X: { start: '10:30', end: '12:30' } },
      [TUE]: { X: { start: '10:30', end: '12:30' } },
      [WED]: { X: { start: '10:30', end: '12:30' }, Y: { start: '10:30', end: '12:30' } },
    },
    needs: [
      need(1, '10:30', '12:30', 1, 1),
      need(2, '10:30', '12:30', 1, 1),
      need(3, '10:30', '12:30', 1, 2),
    ],
    staff: [{ name: 'X', continuityMax: 2 }],
  });
  // X は月・火で連続2日。水曜は min=1 が Y で満たされるので、ideal の追加枠で
  // continuityMax(2) を超える X は選ばれない。
  assert.equal(Object.prototype.hasOwnProperty.call(out.assign[WED], 'X'), false);
});

test('資深要件：需資深人數があるスロットは能力ランク4以上を優先して確保する', () => {
  const out = buildDraft({
    dates: [MON],
    wishes: { [MON]: {
      Senior: { start: '10:30', end: '15:30' },
      Junior: { start: '10:30', end: '15:30' },
    } },
    needs: [need(1, '10:30', '15:30', 1, 1, 1)],
    staff: [{ name: 'Senior', skill: 5 }, { name: 'Junior', skill: 2 }],
  });
  assert.deepEqual(Object.keys(out.assign[MON]), ['Senior']);
  assert.ok(out.assign[MON].Senior.reasons.includes('資深要件'));
});

test('採用率が低い人が優先される', () => {
  const out = buildDraft({
    dates: [MON],
    wishes: { [MON]: {
      Low: { start: '10:30', end: '15:30' },
      High: { start: '10:30', end: '15:30' },
    } },
    needs: [need(1, '10:30', '15:30', 1, 1)],
    fairness: [{ name: 'Low', rate: 50 }, { name: 'High', rate: 95 }],
  });
  assert.deepEqual(Object.keys(out.assign[MON]), ['Low']);
});

test('不足が shortages に出る：候補が誰もいないスロットは全部不足になる', () => {
  const out = buildDraft({
    dates: [MON],
    wishes: { [MON]: {} },
    needs: [need(1, '10:30', '15:30', 2, 2)],
  });
  assert.equal(out.shortages.some((s) => s.date === MON && s.from === '10:30' && s.to === '15:30' && s.need === 2 && s.have === 0), true);
});

test('同じ入力なら必ず同じ草案になる（決定性）', () => {
  const input = {
    dates: [MON, TUE],
    wishes: {
      [MON]: { A: { start: '10:30', end: '15:30' }, B: { start: '10:30', end: '15:30' } },
      [TUE]: { A: { start: '10:30', end: '15:30' }, B: { start: '10:30', end: '15:30' } },
    },
    needs: [need(1, '10:30', '15:30', 1, 2), need(2, '10:30', '15:30', 1, 2)],
    fairness: [{ name: 'A', rate: 70 }, { name: 'B', rate: 70 }],
  };
  const out1 = buildDraft(JSON.parse(JSON.stringify(input)));
  const out2 = buildDraft(JSON.parse(JSON.stringify(input)));
  assert.equal(JSON.stringify(out1), JSON.stringify(out2));
});

test('希望が全員空のときも落ちない', () => {
  assert.doesNotThrow(() => {
    const out = buildDraft({ dates: [MON, TUE], wishes: {}, needs: [need(1, '10:30', '15:30', 1, 1)] });
    assert.deepEqual(out.assign[MON], {});
  });
});

test('設定が何も無くても落ちない（needs/staff/pairs/fairness/weights 省略）', () => {
  assert.doesNotThrow(() => buildDraft({ dates: [MON], wishes: { [MON]: { A: { start: '10:30', end: '15:30' } } } }));
});

test('開早担当：朝の時間帯に入っている人のうち能力値最大の1人だけが選ばれる', () => {
  const out = buildDraft({
    dates: [MON],
    wishes: { [MON]: {
      A: { start: '10:30', end: '21:30' },
      B: { start: '10:30', end: '21:30' },
    } },
    needs: [need(1, '10:30', '15:30', 2, 2), need(1, '15:30', '21:30', 2, 2)],
    staff: [{ name: 'A', skill: 5 }, { name: 'B', skill: 2 }],
  });
  assert.equal(out.openers[MON], 'A');
  assert.equal(out.assign[MON].A.opener, true);
  assert.equal(out.assign[MON].B.opener, false);
});

test('開早担当：朝の時間帯に誰も入れられない日は openers[date]===null で不足に出る', () => {
  const out = buildDraft({
    dates: [MON],
    wishes: { [MON]: { A: { start: '15:30', end: '21:30' } } },
    needs: [need(1, '10:30', '15:30', 1, 1), need(1, '15:30', '21:30', 1, 1)],
  });
  assert.equal(out.openers[MON], null);
  assert.equal(out.shortages.some((s) => s.date === MON && s.openerMissing === true), true);
});

// ---- recomputeShortagesForDate：店長が草案を手直しした後の不足の再計算（STEP5） ----

test('recomputeShortagesForDate：手直し後の assign から不足を再計算する', () => {
  const needs = [need(1, '10:30', '15:30', 2, 2)];
  const dayAssign = { A: { start: '10:30', end: '15:30' } }; // 1人しかいない → 1人不足
  const shortages = recomputeShortagesForDate(MON, dayAssign, needs);
  assert.deepEqual(shortages, [{ date: MON, from: '10:30', to: '15:30', need: 2, have: 1 }]);
});

test('recomputeShortagesForDate：人數を満たしていれば不足は出ない', () => {
  const needs = [need(1, '10:30', '15:30', 1, 1)];
  const dayAssign = { A: { start: '10:30', end: '15:30' } };
  assert.deepEqual(recomputeShortagesForDate(MON, dayAssign, needs), []);
});

test('recomputeShortagesForDate：排休・空は数えない', () => {
  const needs = [need(1, '10:30', '15:30', 1, 1)];
  const dayAssign = { A: { off: true } };
  assert.deepEqual(recomputeShortagesForDate(MON, dayAssign, needs), [
    { date: MON, from: '10:30', to: '15:30', need: 1, have: 0 },
  ]);
});

test('recomputeShortagesForDate：その曜日の設定が無ければ空配列', () => {
  assert.deepEqual(recomputeShortagesForDate(MON, {}, []), []);
});
