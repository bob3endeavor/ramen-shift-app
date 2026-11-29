const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  buildDraft, recomputeShortagesForDate, pickOpener, recomputeStats, recomputeWarnings,
} = require('../frontend/js/auto-shift.js');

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

/* ============================================================
 * 最終レビュー（Codex, gpt-6-astra）で見つかった不具合の回帰テスト。
 * どれも「通常の操作で起きる」経路なので、落ちたら仕様が壊れている。
 * ========================================================== */

test('埋められない時段があっても、後ろの時段の探索は止めない', () => {
  // 朝に希望者がゼロ・夕方に1人。朝で探索を打ち切ると夕方も未割当になる。
  const out = buildDraft({
    dates: [MON],
    wishes: { [MON]: { A: { start: '15:30', end: '21:30' } } },
    needs: [need(1, '10:30', '15:30', 1, 1), need(1, '15:30', '21:30', 1, 1)],
  });
  assert.equal(out.assign[MON].A.start, '15:30');
  assert.equal(out.assign[MON].A.end, '21:30');
  // 朝だけが不足として残る（夕方は埋まったので不足に出ない）
  assert.deepEqual(out.shortages.filter((s) => !s.openerMissing), [
    { date: MON, from: '10:30', to: '15:30', need: 1, have: 0 },
  ]);
});

test('同点の姓名順はコード単位順（実行環境のロケールに依存しない）', () => {
  // 林(U+6797) < 王(U+738B)。localeCompare は zh-TW と en で順序が逆になり得る。
  const out = buildDraft({
    dates: [MON],
    wishes: { [MON]: { 王: { start: '10:30', end: '15:30' }, 林: { start: '10:30', end: '15:30' } } },
    needs: [need(1, '10:30', '15:30', 1, 1)],
  });
  assert.deepEqual(Object.keys(out.assign[MON]), ['林']);
});

test('資深が足りない時段は、総人数が足りていても不足として警告する', () => {
  const out = buildDraft({
    dates: [MON],
    wishes: { [MON]: { J1: { start: '10:30', end: '15:30' }, J2: { start: '10:30', end: '15:30' } } },
    needs: [need(1, '10:30', '15:30', 2, 2, 1)],
    staff: [{ name: 'J1', skill: 2 }, { name: 'J2', skill: 2 }],
  });
  assert.equal(Object.keys(out.assign[MON]).length, 2); // 人数は満たしている
  const senior = out.shortages.filter((s) => s.seniorShort);
  assert.deepEqual(senior, [
    { date: MON, from: '10:30', to: '15:30', need: 1, have: 0, seniorShort: true },
  ]);
});

test('單日最多時數は切り下げる（4.25h 設定で 4.5h を割り当てない）', () => {
  const out = buildDraft({
    dates: [MON],
    wishes: { [MON]: { A: { start: '10:30', end: '21:30' } } },
    needs: [need(1, '10:30', '21:30', 1, 1)],
    staff: [{ name: 'A', dayMaxHours: 4.25 }],
  });
  const a = out.assign[MON].A;
  assert.equal(a.start, '10:30');
  assert.equal(a.end, '14:30'); // 4.0h（4.5h に切り上がらない）
});

test('希望を出していない日をはさむと連續上班日数はリセットされる', () => {
  const out = buildDraft({
    dates: [MON, TUE, WED],
    wishes: {
      [MON]: { A: { start: '10:30', end: '12:30' } },
      [TUE]: {}, // 希望なし（出勤不可）
      [WED]: { A: { start: '10:30', end: '12:30' } },
    },
    needs: [need(1, '10:30', '12:30', 0, 1), need(3, '10:30', '12:30', 0, 1)],
    staff: [{ name: 'A', continuityMax: 1 }],
    weights: { continuity: 0, fragment: 0 },
  });
  assert.ok(out.assign[MON].A, '月曜は割り当てられる');
  assert.ok(out.assign[WED].A, '火曜を挟んだので水曜も連續上班1日目として割り当てられる');
});

test('壊れた希望時刻は候補にしない（NaN が検証を素通りしない）', () => {
  const out = buildDraft({
    dates: [MON],
    wishes: { [MON]: {
      A: { start: '25:70', end: 'あ' },
      B: { start: 'abc', end: '15:30' }, // NaN の比較は常に false なので素通りしやすい側
      C: { start: '10:30', end: '15:30' },
    } },
    needs: [need(1, '10:30', '15:30', 3, 3)],
  });
  assert.equal(Object.prototype.hasOwnProperty.call(out.assign[MON], 'A'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(out.assign[MON], 'B'), false);
  assert.ok(out.assign[MON].C);
});

test('開始>=結束の需求行だけでも落ちない（試算表で直接編集された場合）', () => {
  const mixed = buildDraft({
    dates: [MON],
    wishes: { [MON]: { A: { start: '10:30', end: '15:30' } } },
    needs: [need(1, '15:30', '10:30', 1, 1), need(1, '10:30', '15:30', 1, 1)],
  });
  assert.ok(mixed.assign[MON].A);

  // 逆順の行しか無い日（負の長さの配列を作ると例外になる）
  const onlyBad = buildDraft({
    dates: [MON],
    wishes: { [MON]: { A: { start: '10:30', end: '15:30' } } },
    needs: [need(1, '15:30', '10:30', 1, 1)],
  });
  assert.deepEqual(onlyBad.assign[MON], {});
  assert.deepEqual(onlyBad.shortages, []);
});

test('重なった需求行は人數の大きい方を採る（先頭行だけ見ない）', () => {
  const out = buildDraft({
    dates: [MON],
    wishes: { [MON]: {
      A: { start: '10:30', end: '15:30' },
      B: { start: '10:30', end: '15:30' },
      C: { start: '10:30', end: '15:30' },
    } },
    needs: [need(1, '10:30', '15:30', 1, 1), need(1, '10:30', '15:30', 3, 3)],
  });
  assert.equal(Object.keys(out.assign[MON]).length, 3);
});

test('最低人數のために上限を超えた割当は warnings に出る', () => {
  const out = buildDraft({
    dates: [MON, TUE],
    wishes: {
      [MON]: { A: { start: '10:30', end: '15:30' } },
      [TUE]: { A: { start: '10:30', end: '15:30' } },
    },
    needs: [need(1, '10:30', '15:30', 1, 1), need(2, '10:30', '15:30', 1, 1)],
    staff: [{ name: 'A', weeklyMaxHours: 5, continuityMax: 1 }],
  });
  // 最低人數パスは上限を無視して埋める（plan どおり）。黙って超えないよう警告を出す。
  assert.ok(out.assign[TUE].A, '最低人數は満たす');
  assert.ok(out.warnings.some((w) => w.name === 'A' && w.kind === 'weeklyMax' && w.date === TUE));
  assert.ok(out.warnings.some((w) => w.name === 'A' && w.kind === 'continuityMax' && w.date === TUE));
});

// ---- pickOpener / blockCoversSlot：開早担当の判定を1箇所に寄せる ----

test('pickOpener：朝の時段に重なっていれば、朝イチの時刻を跨いでいなくても候補になる', () => {
  const dayAssign = {
    A: { start: '14:00', end: '18:00' }, // 朝の時段(10:30-15:30)に重なる
    B: { start: '15:30', end: '21:30' }, // 重ならない
  };
  const needs = [need(1, '10:30', '15:30', 1, 1), need(1, '15:30', '21:30', 1, 1)];
  assert.equal(pickOpener(MON, dayAssign, needs, [{ name: 'A', skill: 1 }, { name: 'B', skill: 5 }], []), 'A');
});

test('pickOpener：能力値が同じなら採用率の赤字が大きい人 → 姓名順（コード単位）', () => {
  const dayAssign = { 王: { start: '10:30', end: '15:30' }, 林: { start: '10:30', end: '15:30' } };
  const needs = [need(1, '10:30', '15:30', 2, 2)];
  // 採用率も同じなら姓名のコード単位順
  assert.equal(pickOpener(MON, dayAssign, needs, [], []), '林');
  // 王 の採用率が平均より低ければ 王
  assert.equal(pickOpener(MON, dayAssign, needs, [], [
    { name: '王', rate: 40, wishMinutes: 600, confirmedMinutes: 240 },
    { name: '林', rate: 90, wishMinutes: 600, confirmedMinutes: 540 },
  ]), '王');
});

test('pickOpener：朝に誰も居なければ null、排休は候補にしない', () => {
  const needs = [need(1, '10:30', '15:30', 1, 1)];
  assert.equal(pickOpener(MON, { A: { off: true } }, needs, [], []), null);
  assert.equal(pickOpener(MON, {}, needs, [], []), null);
});

// ---- recomputeStats：手直し後の時數と採用率（STEP5 の「その場で再計算」） ----

test('recomputeStats：手直し後の assign から時數と採用率(前→後)を出す', () => {
  const wishes = { [MON]: { A: { start: '10:30', end: '15:30' } } }; // 希望 5h=300分
  const fairness = [{ name: 'A', rate: 50, wishMinutes: 600, confirmedMinutes: 300 }];

  const full = recomputeStats({ dates: [MON], wishes: wishes, fairness: fairness,
    assign: { [MON]: { A: { start: '10:30', end: '15:30' } } } });
  assert.deepEqual(full.perPerson, [{ name: 'A', minutes: 300, rateBefore: 50, rateAfter: 66.7 }]);
  assert.equal(full.shopMinutes, 300);

  // 全部「休」にすると、確定時數は増えないが希望は残るので採用率は下がる
  const none = recomputeStats({ dates: [MON], wishes: wishes, fairness: fairness,
    assign: { [MON]: { A: { off: true } } } });
  assert.deepEqual(none.perPerson, [{ name: 'A', minutes: 0, rateBefore: 50, rateAfter: 33.3 }]);
  assert.equal(none.shopMinutes, 0);
});

test('recomputeStats：希望も確定も無い週でも落ちない', () => {
  const out = recomputeStats({ dates: [MON], wishes: {}, fairness: [], assign: {} });
  assert.deepEqual(out.perPerson, []);
  assert.equal(out.shopMinutes, 0);
});

/* ---- 再レビュー（Codex, 2周目）で見つかった残り ---- */

test('單日最多時數が30分未満なら、その人は割り当てない（30分だけ入れない）', () => {
  // A だけが候補。上限 0.25h は 30 分刻みでは表せないので、丸めて 30 分入れる
  // のではなく「その日は入れられない」が正しい（上限は上限）。
  const out = buildDraft({
    dates: [MON],
    wishes: { [MON]: { A: { start: '10:30', end: '15:30' } } },
    needs: [need(1, '10:30', '15:30', 1, 1)],
    staff: [{ name: 'A', dayMaxHours: 0.25 }],
  });
  assert.deepEqual(out.assign[MON], {});
  assert.ok(out.shortages.some((s) => s.date === MON && s.have === 0));
});

test('recomputeWarnings：手直し後の assign から上限超過を数え直す', () => {
  const dates = [MON, TUE];
  const staff = [{ name: 'A', weeklyMaxHours: 5, continuityMax: 1 }];

  // 月・火どちらも 5h ずつ入っている状態：週10h（上限5h超過）・連勤2日（上限1日超過）
  const both = recomputeWarnings({
    dates: dates, staff: staff,
    assign: {
      [MON]: { A: { start: '10:30', end: '15:30' } },
      [TUE]: { A: { start: '10:30', end: '15:30' } },
    },
  });
  assert.ok(both.some((w) => w.name === 'A' && w.kind === 'weeklyMax' && w.date === TUE));
  assert.ok(both.some((w) => w.name === 'A' && w.kind === 'continuityMax' && w.date === TUE));

  // 火曜を「休」に直したら、どちらの警告も消える
  const fixed = recomputeWarnings({
    dates: dates, staff: staff,
    assign: {
      [MON]: { A: { start: '10:30', end: '15:30' } },
      [TUE]: { A: { off: true } },
    },
  });
  assert.deepEqual(fixed, []);
});

test('recomputeWarnings：上限が未設定（0）なら警告しない', () => {
  const out = recomputeWarnings({
    dates: [MON],
    staff: [{ name: 'A', weeklyMaxHours: 0, continuityMax: 0 }],
    assign: { [MON]: { A: { start: '10:30', end: '21:30' } } },
  });
  assert.deepEqual(out, []);
});

test('recomputeWarnings：buildDraft が返す warnings と同じ内容になる', () => {
  const input = {
    dates: [MON, TUE],
    wishes: {
      [MON]: { A: { start: '10:30', end: '15:30' } },
      [TUE]: { A: { start: '10:30', end: '15:30' } },
    },
    needs: [need(1, '10:30', '15:30', 1, 1), need(2, '10:30', '15:30', 1, 1)],
    staff: [{ name: 'A', weeklyMaxHours: 5, continuityMax: 1 }],
  };
  const draft = buildDraft(input);
  const again = recomputeWarnings({ dates: input.dates, assign: draft.assign, staff: input.staff });
  assert.deepEqual(again, draft.warnings);
});
