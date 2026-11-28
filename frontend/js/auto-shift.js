/**
 * AI 自動排班のソルバー：純関数・DOM も試算表も触らない。
 * 設計：.claude/plans/ai-rustling-popcorn.md（②ソルバー）。
 * 1日ずつ独立に解く。30分刻み。乱数は使わず、同点は常に姓名順
 * （同じ入力なら必ず同じ草案になる）。
 */
(function () {
  const TICK_MIN = 30;
  const IDEAL_SCORE_THRESHOLD = 0;

  const DEFAULT_STAFF = {
    skill: 1, weeklyMaxHours: 60, weeklyGoalHours: 0,
    dayMinHours: 0, dayMaxHours: 12, continuityMax: 7, enabled: true,
  };
  const DEFAULT_WEIGHTS = { fairness: 3, weeklyGoal: 2, skill: 2, pair: 1, continuity: 2, fragment: 1 };

  function pad2(n) { return n < 10 ? '0' + n : '' + n; }
  function toMin(hhmm) {
    const parts = String(hhmm).split(':').map(Number);
    return parts[0] * 60 + parts[1];
  }
  function toHHMM(min) { return pad2(Math.floor(min / 60)) + ':' + pad2(min % 60); }
  function round1(n) { return Math.round(n * 10) / 10; }
  function clamp(n, lo, hi) { return Math.max(lo, Math.min(hi, n)); }
  function rangesOverlap(aLo, aHi, bLo, bHi) { return aLo < bHi && bLo < aHi; }

  /** 'YYYY-MM-DD' → 1(一)〜7(日)。new Date(y,m-1,d) はローカル時刻で作るのでタイムゾーンでずれない */
  function isoWeekday(dateStr) {
    const p = String(dateStr).split('-').map(Number);
    const jsDay = new Date(p[0], p[1] - 1, p[2]).getDay(); // 0=日...6=土
    return jsDay === 0 ? 7 : jsDay;
  }

  function buildPairIndex(pairs) {
    const idx = {};
    (pairs || []).forEach(function (p) {
      if (!p || !p.nameA || !p.nameB) return;
      if (!idx[p.nameA]) idx[p.nameA] = {};
      if (!idx[p.nameB]) idx[p.nameB] = {};
      idx[p.nameA][p.nameB] = { type: p.type, weight: p.weight };
      idx[p.nameB][p.nameA] = { type: p.type, weight: p.weight };
    });
    return idx;
  }

  function averageRate(fairnessList) {
    const rates = (fairnessList || [])
      .map(function (f) { return f && f.rate; })
      .filter(function (r) { return typeof r === 'number' && isFinite(r); });
    if (!rates.length) return 0;
    return rates.reduce(function (a, b) { return a + b; }, 0) / rates.length;
  }

  /**
   * ある1日を解く。needsForDay は星期で絞ってあり、開始時刻の昇順。
   * 戻り値：{ assignments:{name:{lo,hi,reasons[],opener?}}, openerName, dayShortages:[{from,to,need,have,openerMissing?}] }
   * lo/hi は dayStart を起点にした 30 分刻みのティック番号（hi は exclusive）。
   */
  function solveDay(needsForDay, dayWishes, staffByName, fairnessByName, avgRate, pairIndex, weights, state) {
    if (!needsForDay.length) return { assignments: {}, openerName: null, dayShortages: [] };

    const dayStart = Math.min.apply(null, needsForDay.map(function (n) { return toMin(n.start); }));
    const dayEnd = Math.max.apply(null, needsForDay.map(function (n) { return toMin(n.end); }));
    const nTicks = Math.round((dayEnd - dayStart) / TICK_MIN);

    function slotForTick(i) {
      const t = dayStart + i * TICK_MIN;
      for (let k = 0; k < needsForDay.length; k++) {
        if (toMin(needsForDay[k].start) <= t && t < toMin(needsForDay[k].end)) return needsForDay[k];
      }
      return null;
    }

    const requiredMin = [], requiredIdeal = [], requiredSenior = [];
    for (let i = 0; i < nTicks; i++) {
      const slot = slotForTick(i);
      requiredMin.push(slot ? slot.minCount : 0);
      requiredIdeal.push(slot ? slot.idealCount : 0);
      requiredSenior.push(slot ? (slot.seniorCount || 0) : 0);
    }

    const candidates = {};
    Object.keys(dayWishes).forEach(function (name) {
      const w = dayWishes[name];
      if (!w || w.off || !w.start || !w.end) return;
      const cfg = Object.assign({}, DEFAULT_STAFF, staffByName[name] || {});
      if (cfg.enabled === false) return;
      const wishStart = toMin(w.start);
      const wishEnd = toMin(w.end);
      candidates[name] = {
        name: name,
        wishLoTick: clamp(Math.ceil((wishStart - dayStart) / TICK_MIN), 0, nTicks),
        wishHiTick: clamp(Math.floor((wishEnd - dayStart) / TICK_MIN), 0, nTicks),
        skill: cfg.skill,
        weeklyMaxHours: cfg.weeklyMaxHours,
        weeklyGoalHours: cfg.weeklyGoalHours,
        dayMinHours: cfg.dayMinHours,
        dayMaxHours: cfg.dayMaxHours,
        continuityMax: cfg.continuityMax,
      };
    });

    const assigned = {}; // name -> {lo,hi,reasons,opener?}
    const coverage = new Array(nTicks).fill(0);
    const seniorCoverage = new Array(nTicks).fill(0);

    function feasibleWindow(cand, originTick, requiredArr, coverageArr) {
      if (originTick < cand.wishLoTick || originTick >= cand.wishHiTick) return null;
      let lo = originTick, hi = originTick + 1;
      const maxTicks = Math.max(1, Math.round((cand.dayMaxHours * 60) / TICK_MIN));

      let grew = true;
      while (grew) {
        grew = false;
        if (lo - 1 >= cand.wishLoTick && (requiredArr[lo - 1] - coverageArr[lo - 1]) > 0 && (hi - (lo - 1)) <= maxTicks) {
          lo--; grew = true;
        }
        if (hi < cand.wishHiTick && (requiredArr[hi] - coverageArr[hi]) > 0 && (hi + 1 - lo) <= maxTicks) {
          hi++; grew = true;
        }
      }

      const minTicks = Math.ceil((cand.dayMinHours * 60) / TICK_MIN);
      while ((hi - lo) < minTicks) {
        const canRight = hi < cand.wishHiTick && (hi + 1 - lo) <= maxTicks;
        const canLeft = lo - 1 >= cand.wishLoTick && (hi - (lo - 1)) <= maxTicks;
        if (canRight) hi++;
        else if (canLeft) lo--;
        else return null;
      }
      if ((hi - lo) > maxTicks) return null;
      return { lo: lo, hi: hi };
    }

    function scoreCandidate(cand, window) {
      const fairness = fairnessByName[cand.name];
      const rate = fairness && typeof fairness.rate === 'number' ? fairness.rate : avgRate;
      const fairnessTerm = Math.max(0, avgRate - rate);

      const minutesSoFar = state.weeklyMinutes[cand.name] || 0;
      const goalHours = cand.weeklyGoalHours;
      const weeklyGoalTerm = goalHours > 0 ? clamp((goalHours - minutesSoFar / 60) / goalHours, 0, 1) : 0;

      const skillFit = cand.skill / 5;

      let pairTerm = 0;
      Object.keys(assigned).forEach(function (otherName) {
        const other = assigned[otherName];
        if (!rangesOverlap(window.lo, window.hi, other.lo, other.hi)) return;
        const rel = pairIndex[cand.name] && pairIndex[cand.name][otherName];
        if (!rel) return;
        pairTerm += rel.type === '優先' ? rel.weight : -rel.weight;
      });

      const continuityPenalty = (state.streak[cand.name] || 0) + 1;
      const blockHours = (window.hi - window.lo) * TICK_MIN / 60;
      const fragmentPenalty = blockHours <= 1 ? 1 : 0;

      const score = weights.fairness * fairnessTerm
        + weights.weeklyGoal * weeklyGoalTerm
        + weights.skill * skillFit
        + weights.pair * pairTerm
        - weights.continuity * continuityPenalty
        - weights.fragment * fragmentPenalty;

      return { score: score, fairnessTerm: fairnessTerm };
    }

    function runPass(requiredArr, coverageArr, candidateFilter, enforceCaps, isSeniorPass) {
      const exhausted = {};
      let changed = true;
      while (changed) {
        changed = false;
        let worstIdx = -1, worstAmt = 0;
        for (let i = 0; i < nTicks; i++) {
          if (exhausted[i]) continue;
          const amt = requiredArr[i] - coverageArr[i];
          if (amt > worstAmt) { worstAmt = amt; worstIdx = i; }
        }
        if (worstIdx === -1) break;

        let bestName = null, bestWindow = null, bestInfo = null;
        Object.keys(candidates).forEach(function (name) {
          if (assigned[name]) return;
          const cand = candidates[name];
          if (!candidateFilter(cand)) return;
          const window = feasibleWindow(cand, worstIdx, requiredArr, coverageArr);
          if (!window) return;
          const info = scoreCandidate(cand, window);
          if (enforceCaps) {
            const weeklyAfterMin = (state.weeklyMinutes[name] || 0) + (window.hi - window.lo) * TICK_MIN;
            if (weeklyAfterMin > cand.weeklyMaxHours * 60) return;
            if ((state.streak[name] || 0) + 1 > cand.continuityMax) return;
            if (info.score < IDEAL_SCORE_THRESHOLD) return;
          }
          if (!bestName || info.score > bestInfo.score ||
              (info.score === bestInfo.score && name.localeCompare(bestName) < 0)) {
            bestName = name; bestWindow = window; bestInfo = info;
          }
        });

        if (!bestName) { exhausted[worstIdx] = true; continue; }

        const reasons = [];
        if (isSeniorPass) reasons.push('資深要件');
        const cand = candidates[bestName];
        if (bestWindow.lo === cand.wishLoTick && bestWindow.hi === cand.wishHiTick) reasons.push('希望ぴったり');
        if (bestInfo.fairnessTerm > 0) {
          reasons.push('公平性:採用率が平均より' + Math.round(bestInfo.fairnessTerm) + 'pt低い');
        }
        assigned[bestName] = { lo: bestWindow.lo, hi: bestWindow.hi, reasons: reasons };
        for (let t = bestWindow.lo; t < bestWindow.hi; t++) {
          coverage[t]++;
          if (cand.skill >= 4) seniorCoverage[t]++;
        }
        changed = true;
      }
    }

    runPass(requiredSenior, seniorCoverage, function (c) { return c.skill >= 4; }, false, true);
    runPass(requiredMin, coverage, function () { return true; }, false, false);
    runPass(requiredIdeal, coverage, function () { return true; }, true, false);

    // 開早担当：最初のスロット（朝）を覆っている人のうち能力最大。
    // 同点は希望採用率の赤字が大きい人 → 姓名順。
    const morningSlot = needsForDay[0];
    const morningTick = Math.round((toMin(morningSlot.start) - dayStart) / TICK_MIN);
    const openerCandidates = Object.keys(assigned).filter(function (name) {
      const a = assigned[name];
      return a.lo <= morningTick && morningTick < a.hi;
    });

    let openerName = null;
    if (openerCandidates.length) {
      openerCandidates.sort(function (a, b) {
        const skillDiff = candidates[b].skill - candidates[a].skill;
        if (skillDiff) return skillDiff;
        const rateA = fairnessByName[a] && typeof fairnessByName[a].rate === 'number' ? fairnessByName[a].rate : avgRate;
        const rateB = fairnessByName[b] && typeof fairnessByName[b].rate === 'number' ? fairnessByName[b].rate : avgRate;
        const deficitDiff = (avgRate - rateB) - (avgRate - rateA);
        if (deficitDiff) return deficitDiff;
        return a.localeCompare(b);
      });
      openerName = openerCandidates[0];
      assigned[openerName].opener = true;
    }
    Object.keys(assigned).forEach(function (name) {
      if (assigned[name].opener === undefined) assigned[name].opener = false;
    });

    // 不足：最低人數に届かないスロットを連続区間でまとめる
    const dayShortages = [];
    let run = null;
    for (let i = 0; i < nTicks; i++) {
      const needVal = requiredMin[i];
      const have = coverage[i];
      const short = needVal - have;
      if (short > 0) {
        if (run && run.need === needVal && run.have === have) {
          run.to = dayStart + (i + 1) * TICK_MIN;
        } else {
          if (run) dayShortages.push(run);
          run = { from: dayStart + i * TICK_MIN, to: dayStart + (i + 1) * TICK_MIN, need: needVal, have: have };
        }
      } else if (run) {
        dayShortages.push(run);
        run = null;
      }
    }
    if (run) dayShortages.push(run);

    if (!openerName) {
      dayShortages.unshift({
        from: toMin(morningSlot.start), to: toMin(morningSlot.end),
        need: morningSlot.minCount, have: 0, openerMissing: true,
      });
    }

    return { assignments: assigned, openerName: openerName, dayShortages: dayShortages };
  }

  function buildDraft(input) {
    input = input || {};
    const dates = input.dates || [];
    const wishes = input.wishes || {};
    const needs = input.needs || [];
    const staffList = input.staff || [];
    const pairs = input.pairs || [];
    const fairnessList = input.fairness || [];
    const weights = Object.assign({}, DEFAULT_WEIGHTS, input.weights || {});

    const staffByName = {};
    staffList.forEach(function (s) { if (s && s.name) staffByName[s.name] = s; });
    const fairnessByName = {};
    fairnessList.forEach(function (f) { if (f && f.name) fairnessByName[f.name] = f; });
    const avgRate = averageRate(fairnessList);
    const pairIndex = buildPairIndex(pairs);

    const assign = {};
    const openers = {};
    const shortages = [];
    const state = { weeklyMinutes: {}, streak: {} };
    const weekWishMinutes = {};

    dates.forEach(function (dateStr) {
      const weekday = isoWeekday(dateStr);
      const needsForDay = needs
        .filter(function (n) { return n.weekday === weekday; })
        .slice()
        .sort(function (a, b) { return toMin(a.start) - toMin(b.start); });

      const dayWishes = wishes[dateStr] || {};
      const result = solveDay(needsForDay, dayWishes, staffByName, fairnessByName, avgRate, pairIndex, weights, state);

      const dayOut = {};
      Object.keys(dayWishes).forEach(function (name) {
        const w = dayWishes[name];
        if (w && w.off) dayOut[name] = { off: true };
      });

      const dayStart = needsForDay.length ? Math.min.apply(null, needsForDay.map(function (n) { return toMin(n.start); })) : 0;
      Object.keys(result.assignments).forEach(function (name) {
        const a = result.assignments[name];
        dayOut[name] = {
          start: toHHMM(dayStart + a.lo * TICK_MIN),
          end: toHHMM(dayStart + a.hi * TICK_MIN),
          opener: !!a.opener,
          reasons: a.reasons,
        };
      });
      assign[dateStr] = dayOut;
      openers[dateStr] = result.openerName;

      result.dayShortages.forEach(function (s) {
        const entry = { date: dateStr, from: toHHMM(s.from), to: toHHMM(s.to), need: s.need, have: s.have };
        if (s.openerMissing) entry.openerMissing = true;
        shortages.push(entry);
      });

      // 週累計・連続勤務日数の更新（dates は時系列順の前提）
      Object.keys(dayWishes).forEach(function (name) {
        const w = dayWishes[name];
        if (!w || w.off || !w.start || !w.end) return;
        weekWishMinutes[name] = (weekWishMinutes[name] || 0) + Math.max(0, toMin(w.end) - toMin(w.start));
      });
      const assignedNamesToday = {};
      Object.keys(result.assignments).forEach(function (name) {
        const a = result.assignments[name];
        const minutes = (a.hi - a.lo) * TICK_MIN;
        state.weeklyMinutes[name] = (state.weeklyMinutes[name] || 0) + minutes;
        state.streak[name] = (state.streak[name] || 0) + 1;
        assignedNamesToday[name] = true;
      });
      Object.keys(dayWishes).forEach(function (name) {
        if (!assignedNamesToday[name]) state.streak[name] = 0;
      });
    });

    const allNames = {};
    Object.keys(weekWishMinutes).forEach(function (n) { allNames[n] = true; });
    Object.keys(state.weeklyMinutes).forEach(function (n) { allNames[n] = true; });

    const perPerson = Object.keys(allNames).sort().map(function (name) {
      const fairness = fairnessByName[name];
      const beforeWish = fairness ? fairness.wishMinutes || 0 : 0;
      const beforeConfirmed = fairness ? fairness.confirmedMinutes || 0 : 0;
      const afterWish = beforeWish + (weekWishMinutes[name] || 0);
      const afterConfirmed = beforeConfirmed + (state.weeklyMinutes[name] || 0);
      return {
        name: name,
        minutes: state.weeklyMinutes[name] || 0,
        rateBefore: fairness && typeof fairness.rate === 'number' ? fairness.rate : null,
        rateAfter: afterWish > 0 ? round1(100 * afterConfirmed / afterWish) : null,
      };
    });
    const shopMinutes = perPerson.reduce(function (sum, p) { return sum + p.minutes; }, 0);

    return { assign: assign, openers: openers, shortages: shortages, stats: { perPerson: perPerson, shopMinutes: shopMinutes } };
  }

  /**
   * 店長が草案を手直しした後、1日ぶんの不足だけを再計算する（STEP5）。
   * ソルバーを再実行すると手直しが希望からの再解決で消えてしまうため、
   * 与えられた assign（手直し後の内容）に対してカバレッジを数え直すだけの
   * 純関数にしてある。buildDraft 内の「不足」集計と同じ考え方。
   * 戻り値は buildDraft の shortages と同じ形（date 込み）。
   */
  function recomputeShortagesForDate(dateStr, dayAssign, needs) {
    const weekday = isoWeekday(dateStr);
    const needsForDay = (needs || [])
      .filter(function (n) { return n.weekday === weekday; })
      .slice()
      .sort(function (a, b) { return toMin(a.start) - toMin(b.start); });
    if (!needsForDay.length) return [];

    const dayStart = Math.min.apply(null, needsForDay.map(function (n) { return toMin(n.start); }));
    const dayEnd = Math.max.apply(null, needsForDay.map(function (n) { return toMin(n.end); }));
    const nTicks = Math.round((dayEnd - dayStart) / TICK_MIN);

    const requiredMin = [];
    for (let i = 0; i < nTicks; i++) {
      const t = dayStart + i * TICK_MIN;
      const slot = needsForDay.find(function (n) { return toMin(n.start) <= t && t < toMin(n.end); });
      requiredMin.push(slot ? slot.minCount : 0);
    }

    const coverage = new Array(nTicks).fill(0);
    Object.keys(dayAssign || {}).forEach(function (name) {
      const a = dayAssign[name];
      if (!a || a.off || !a.start || !a.end) return;
      const lo = clamp(Math.round((toMin(a.start) - dayStart) / TICK_MIN), 0, nTicks);
      const hi = clamp(Math.round((toMin(a.end) - dayStart) / TICK_MIN), 0, nTicks);
      for (let t = lo; t < hi; t++) coverage[t]++;
    });

    const out = [];
    let run = null;
    for (let i = 0; i < nTicks; i++) {
      const needVal = requiredMin[i];
      const have = coverage[i];
      if (needVal - have > 0) {
        if (run && run.need === needVal && run.have === have) {
          run.hiTick = i + 1;
        } else {
          if (run) out.push(finishRun(run));
          run = { loTick: i, hiTick: i + 1, need: needVal, have: have };
        }
      } else if (run) {
        out.push(finishRun(run));
        run = null;
      }
    }
    if (run) out.push(finishRun(run));

    function finishRun(r) {
      return { date: dateStr, from: toHHMM(dayStart + r.loTick * TICK_MIN), to: toHHMM(dayStart + r.hiTick * TICK_MIN), need: r.need, have: r.have };
    }
    return out;
  }

  const api = { buildDraft: buildDraft, recomputeShortagesForDate: recomputeShortagesForDate };

  if (typeof module !== 'undefined') {
    module.exports = api;
  } else {
    window.AutoShift = api;
  }
})();
