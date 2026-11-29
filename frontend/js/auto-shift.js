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

  /**
   * 'HH:MM' として読めるかどうか。読めない文字列を toMin に通すと NaN になり、
   * NaN との比較は常に false なので下流の範囲チェックを素通りしてしまう
   * （希望の外に出ない・空白は埋めない、というこの機能のハード要件が壊れる）。
   * 入口でこれを通さないものは候補にも需求にもしない。
   */
  function isHHMM(s) {
    if (typeof s !== 'string') return false;
    const m = /^(\d{1,2}):(\d{2})$/.exec(s);
    return !!m && Number(m[1]) <= 23 && Number(m[2]) <= 59;
  }

  /**
   * 同点のときの姓名順。localeCompare は実行環境のロケールで結果が変わる
   * （「王」と「林」の順序は en と zh-TW で逆になる）ため、同じ入力なら必ず
   * 同じ草案になるという決定性の要件を満たせない。コード単位順で比べる。
   */
  function cmpName(a, b) {
    const sa = String(a), sb = String(b);
    return sa < sb ? -1 : (sa > sb ? 1 : 0);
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

  /**
   * その曜日の需求行を、使える形に整える（開始時刻の昇順）。
   * 試算表は店長が直接編集できるので、時刻が読めない行・開始>=結束の行が
   * 来ることがある——落ちる（負の長さの配列）のではなく、その行だけ捨てる。
   */
  function normNeedsForDay(needs, weekday) {
    return (needs || [])
      .filter(function (n) {
        return n && n.weekday === weekday && isHHMM(n.start) && isHHMM(n.end) &&
          toMin(n.end) > toMin(n.start);
      })
      .slice()
      .sort(function (a, b) { return toMin(a.start) - toMin(b.start) || toMin(a.end) - toMin(b.end); });
  }

  /**
   * ある時刻に必要な人数。重なった／重複した需求行があるとき、先頭の行だけを
   * 見ると後ろの行の大きい人数が黙って無視される（店長が時段を足したつもりが
   * 効かない）ので、重なっている行の最大値を採る。
   */
  function requiredAt(needsForDay, t, key) {
    let max = 0;
    needsForDay.forEach(function (n) {
      if (toMin(n.start) <= t && t < toMin(n.end)) max = Math.max(max, Number(n[key]) || 0);
    });
    return max;
  }

  /** その日の朝イチの時段（＝最初の時段）。開早担当の判定を1箇所に寄せるための共通関数 */
  function morningSlot(dateStr, needs) {
    const slots = normNeedsForDay(needs, isoWeekday(dateStr));
    return slots.length ? slots[0] : null;
  }

  /** 割当ブロック（{start,end} の HH:MM）が時段にかかっているか（＝その時段に「入っている」） */
  function blockCoversSlot(cell, slot) {
    return !!(slot && cell && !cell.off && isHHMM(cell.start) && isHHMM(cell.end) &&
      toMin(cell.start) < toMin(slot.end) && toMin(slot.start) < toMin(cell.end));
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
    if (nTicks <= 0) return { assignments: {}, dayShortages: [] };

    const requiredMin = [], requiredIdeal = [], requiredSenior = [];
    for (let i = 0; i < nTicks; i++) {
      const t = dayStart + i * TICK_MIN;
      requiredMin.push(requiredAt(needsForDay, t, 'minCount'));
      requiredIdeal.push(requiredAt(needsForDay, t, 'idealCount'));
      requiredSenior.push(requiredAt(needsForDay, t, 'seniorCount'));
    }

    const candidates = {};
    Object.keys(dayWishes).forEach(function (name) {
      const w = dayWishes[name];
      if (!w || w.off || !isHHMM(w.start) || !isHHMM(w.end)) return;
      if (toMin(w.end) <= toMin(w.start)) return;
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
      // 「最多」なので切り下げる（4.25h 設定で 4.5h を割り当てない）。
      // 0以下は未設定とみなす——0時間しか働けない人は候補にしない方が正しいが、
      // それは「啟用」で表すもので、ここで 30 分だけ割り当てるのは誤り。
      const maxHours = cand.dayMaxHours > 0 ? cand.dayMaxHours : DEFAULT_STAFF.dayMaxHours;
      const maxTicks = Math.floor((maxHours * 60) / TICK_MIN);
      // 上限が30分未満なら、丸めて30分入れるのではなく「その日は入れられない」。
      // 上限を切り上げるのは設定を裏切ること。
      if (maxTicks < 1) return null;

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
      // 「誰も覆えないスロット」は exhausted に積んで**次のスロットへ進む**。
      // ここで打ち切ると、朝に希望者が居ない日は夕方の不足も探索されずに
      // 丸ごと未割当になる（店が開かない日に夕方も人が入らない）。
      for (;;) {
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
              (info.score === bestInfo.score && cmpName(name, bestName) < 0)) {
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
      }
    }

    runPass(requiredSenior, seniorCoverage, function (c) { return c.skill >= 4; }, false, true);
    runPass(requiredMin, coverage, function () { return true; }, false, false);
    runPass(requiredIdeal, coverage, function () { return true; }, true, false);

    // 不足：最低人數に届かないスロットを連続区間でまとめる。
    // 資深（需資深人數）の不足は別立てにする——総人数は新人で満たせても
    // 「新人だけの時間帯を作らない」という要件は満たせていないので、
    // 総人数の不足に埋もれて消えてはいけない。
    const dayShortages = shortageRuns(nTicks, dayStart, requiredMin, coverage, null)
      .concat(shortageRuns(nTicks, dayStart, requiredSenior, seniorCoverage, true));

    return { assignments: assigned, dayShortages: dayShortages };
  }

  /** 不足している連続区間を {from,to,need,have} の配列にまとめる（分単位） */
  function shortageRuns(nTicks, dayStart, requiredArr, coverageArr, seniorShort) {
    const out = [];
    let run = null;
    for (let i = 0; i < nTicks; i++) {
      const needVal = requiredArr[i];
      const have = coverageArr[i];
      if (needVal - have > 0) {
        if (run && run.need === needVal && run.have === have) {
          run.to = dayStart + (i + 1) * TICK_MIN;
        } else {
          if (run) out.push(run);
          run = { from: dayStart + i * TICK_MIN, to: dayStart + (i + 1) * TICK_MIN, need: needVal, have: have };
          if (seniorShort) run.seniorShort = true;
        }
      } else if (run) {
        out.push(run);
        run = null;
      }
    }
    if (run) out.push(run);
    return out;
  }

  /**
   * 開早担当（黄色を付ける人）を選ぶ。plan の決め方：
   * その日の朝イチの時段に入っている人のうち能力ランクが最も高い1人、
   * 同点は希望採用率の赤字が大きい人 → それも同じなら姓名順。
   *
   * 草案生成と、画面で手直しした後の再選定の**両方**がこの関数を通る
   * （別々に判定していると、ソルバーが選んだ人と画面が候補にする人が
   * 食い違い、試算表に入る色と画面の見た目がずれる）。
   */
  function pickOpener(dateStr, dayAssign, needs, staffList, fairnessList) {
    const slot = morningSlot(dateStr, needs);
    if (!slot) return null;

    const staffByName = {};
    (staffList || []).forEach(function (s) { if (s && s.name) staffByName[s.name] = s; });
    const fairnessByName = {};
    (fairnessList || []).forEach(function (f) { if (f && f.name) fairnessByName[f.name] = f; });
    const avgRate = averageRate(fairnessList);

    const eligible = Object.keys(dayAssign || {}).filter(function (name) {
      return blockCoversSlot(dayAssign[name], slot);
    });
    if (!eligible.length) return null;

    function skillOf(name) {
      const s = staffByName[name];
      const v = s && Number(s.skill);
      return v > 0 ? v : DEFAULT_STAFF.skill;
    }
    function deficitOf(name) {
      const f = fairnessByName[name];
      const rate = f && typeof f.rate === 'number' ? f.rate : avgRate;
      return Math.max(0, avgRate - rate);
    }

    eligible.sort(function (a, b) {
      return (skillOf(b) - skillOf(a)) || (deficitOf(b) - deficitOf(a)) || cmpName(a, b);
    });
    return eligible[0];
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
    const seenNames = {};

    dates.forEach(function (dateStr) {
      const needsForDay = normNeedsForDay(needs, isoWeekday(dateStr));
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
          opener: false,
          reasons: a.reasons,
        };
      });

      // 開早担当は、できあがった割当（HH:MM）に対して画面と同じ関数で決める
      const openerName = pickOpener(dateStr, dayOut, needs, staffList, fairnessList);
      if (openerName) dayOut[openerName].opener = true;
      assign[dateStr] = dayOut;
      openers[dateStr] = openerName || null;

      result.dayShortages.forEach(function (s) {
        const entry = { date: dateStr, from: toHHMM(s.from), to: toHHMM(s.to), need: s.need, have: s.have };
        if (s.seniorShort) entry.seniorShort = true;
        shortages.push(entry);
      });

      // 朝イチに誰も入れられなかった日＝開店できない日。不足の中でも最優先で出す。
      const morning = morningSlot(dateStr, needs);
      if (morning && !openerName) {
        shortages.push({
          date: dateStr, from: morning.start, to: morning.end,
          need: Number(morning.minCount) || 0, have: 0, openerMissing: true,
        });
      }

      // 週累計・連続勤務日数の更新（dates は時系列順の前提）
      Object.keys(dayWishes).forEach(function (name) { seenNames[name] = true; });
      const assignedNamesToday = {};
      Object.keys(result.assignments).forEach(function (name) {
        const a = result.assignments[name];
        const minutes = (a.hi - a.lo) * TICK_MIN;
        state.weeklyMinutes[name] = (state.weeklyMinutes[name] || 0) + minutes;
        state.streak[name] = (state.streak[name] || 0) + 1;
        assignedNamesToday[name] = true;
        seenNames[name] = true;
      });
      // 希望を出していない日（＝その日の辞書に居ない人）でも連続は切れる。
      // dayWishes に居る人だけリセットしていると、休みを挟んでも連勤が
      // 続いている扱いになり、連續上班上限が実際より厳しく効いてしまう。
      Object.keys(seenNames).forEach(function (name) {
        if (!assignedNamesToday[name]) state.streak[name] = 0;
      });
    });

    const stats = recomputeStats({
      dates: dates, assign: assign, wishes: wishes, fairness: fairnessList,
    });
    // 警告は手直し後と同じ関数で作る（生成時だけ別計算にすると食い違う）
    const warnings = recomputeWarnings({ dates: dates, assign: assign, staff: staffList });

    return {
      assign: assign, openers: openers, shortages: shortages,
      warnings: warnings, stats: stats,
    };
  }

  /**
   * 上限超過の警告を assign から数え直す純関数。
   * 最低人數を満たすためのパスは上限を見ない（plan のとおり）ので、超えた分は
   * 警告で見せる。生成時も手直し後も**この関数だけ**が警告を作る
   * （生成時の警告を残したままにすると、休みにしても警告が消えない）。
   */
  function recomputeWarnings(input) {
    input = input || {};
    const dates = input.dates || [];
    const assign = input.assign || {};
    const staffByName = {};
    (input.staff || []).forEach(function (s) { if (s && s.name) staffByName[s.name] = s; });

    const warnings = [];
    const weeklyMinutes = {};
    const streak = {};
    const seen = {};

    dates.forEach(function (dateStr) {
      const dayAssign = assign[dateStr] || {};
      Object.keys(dayAssign).forEach(function (name) { seen[name] = true; });

      const workedToday = {};
      Object.keys(dayAssign).sort(cmpName).forEach(function (name) {
        const a = dayAssign[name];
        if (!a || a.off || !isHHMM(a.start) || !isHHMM(a.end)) return;
        const minutes = Math.max(0, toMin(a.end) - toMin(a.start));
        if (minutes <= 0) return;
        workedToday[name] = true;
        weeklyMinutes[name] = (weeklyMinutes[name] || 0) + minutes;
        streak[name] = (streak[name] || 0) + 1;

        const cfg = Object.assign({}, DEFAULT_STAFF, staffByName[name] || {});
        if (cfg.weeklyMaxHours > 0 && weeklyMinutes[name] > cfg.weeklyMaxHours * 60) {
          warnings.push({
            date: dateStr, name: name, kind: 'weeklyMax',
            limit: cfg.weeklyMaxHours, actual: round1(weeklyMinutes[name] / 60),
          });
        }
        if (cfg.continuityMax > 0 && streak[name] > cfg.continuityMax) {
          warnings.push({
            date: dateStr, name: name, kind: 'continuityMax',
            limit: cfg.continuityMax, actual: streak[name],
          });
        }
      });

      Object.keys(seen).forEach(function (name) { if (!workedToday[name]) streak[name] = 0; });
    });

    return warnings;
  }

  /**
   * 草案（手直し後でも）から、人ごとの時數と希望採用率(前→後)を出す純関数。
   * 画面で時刻を直したり「休」にしたりした直後に呼び直すためにある
   * （生成時の数字を出したままにすると、手直しの結果が採用率に反映されない）。
   *
   * 採用率(後) = (過去の確定時數 + 今週の割当時數) / (過去の希望時數 + 今週の希望時數)
   * 分母は**希望**なので、休みにしても減らない——だから休みにすると下がる。
   */
  function recomputeStats(input) {
    input = input || {};
    const dates = input.dates || [];
    const assign = input.assign || {};
    const wishes = input.wishes || {};
    const fairnessList = input.fairness || [];

    const fairnessByName = {};
    fairnessList.forEach(function (f) { if (f && f.name) fairnessByName[f.name] = f; });

    const weekWishMinutes = {};
    const weekMinutes = {};
    const allNames = {};

    dates.forEach(function (dateStr) {
      const dayWishes = wishes[dateStr] || {};
      Object.keys(dayWishes).forEach(function (name) {
        allNames[name] = true;
        const w = dayWishes[name];
        if (!w || w.off || !isHHMM(w.start) || !isHHMM(w.end)) return;
        weekWishMinutes[name] = (weekWishMinutes[name] || 0) + Math.max(0, toMin(w.end) - toMin(w.start));
      });
      const dayAssign = assign[dateStr] || {};
      Object.keys(dayAssign).forEach(function (name) {
        allNames[name] = true;
        const a = dayAssign[name];
        if (!a || a.off || !isHHMM(a.start) || !isHHMM(a.end)) return;
        weekMinutes[name] = (weekMinutes[name] || 0) + Math.max(0, toMin(a.end) - toMin(a.start));
      });
    });

    const perPerson = Object.keys(allNames).sort(cmpName).map(function (name) {
      const fairness = fairnessByName[name];
      const beforeWish = fairness ? fairness.wishMinutes || 0 : 0;
      const beforeConfirmed = fairness ? fairness.confirmedMinutes || 0 : 0;
      const afterWish = beforeWish + (weekWishMinutes[name] || 0);
      const afterConfirmed = beforeConfirmed + (weekMinutes[name] || 0);
      return {
        name: name,
        minutes: weekMinutes[name] || 0,
        rateBefore: fairness && typeof fairness.rate === 'number' ? fairness.rate : null,
        rateAfter: afterWish > 0 ? round1(100 * afterConfirmed / afterWish) : null,
      };
    });
    const shopMinutes = perPerson.reduce(function (sum, p) { return sum + p.minutes; }, 0);
    return { perPerson: perPerson, shopMinutes: shopMinutes };
  }

  /**
   * 店長が草案を手直しした後、1日ぶんの不足だけを再計算する（STEP5）。
   * ソルバーを再実行すると手直しが希望からの再解決で消えてしまうため、
   * 与えられた assign（手直し後の内容）に対してカバレッジを数え直すだけの
   * 純関数にしてある。buildDraft 内の「不足」集計と同じ考え方。
   * 戻り値は buildDraft の shortages と同じ形（date 込み）。
   */
  function recomputeShortagesForDate(dateStr, dayAssign, needs, staffList) {
    const needsForDay = normNeedsForDay(needs, isoWeekday(dateStr));
    if (!needsForDay.length) return [];

    const dayStart = Math.min.apply(null, needsForDay.map(function (n) { return toMin(n.start); }));
    const dayEnd = Math.max.apply(null, needsForDay.map(function (n) { return toMin(n.end); }));
    const nTicks = Math.round((dayEnd - dayStart) / TICK_MIN);
    if (nTicks <= 0) return [];

    const staffByName = {};
    (staffList || []).forEach(function (s) { if (s && s.name) staffByName[s.name] = s; });

    const requiredMin = [], requiredSenior = [];
    for (let i = 0; i < nTicks; i++) {
      const t = dayStart + i * TICK_MIN;
      requiredMin.push(requiredAt(needsForDay, t, 'minCount'));
      requiredSenior.push(requiredAt(needsForDay, t, 'seniorCount'));
    }

    const coverage = new Array(nTicks).fill(0);
    const seniorCoverage = new Array(nTicks).fill(0);
    Object.keys(dayAssign || {}).forEach(function (name) {
      const a = dayAssign[name];
      if (!a || a.off || !isHHMM(a.start) || !isHHMM(a.end)) return;
      const cfg = staffByName[name];
      const skill = cfg && Number(cfg.skill) > 0 ? Number(cfg.skill) : DEFAULT_STAFF.skill;
      const lo = clamp(Math.round((toMin(a.start) - dayStart) / TICK_MIN), 0, nTicks);
      const hi = clamp(Math.round((toMin(a.end) - dayStart) / TICK_MIN), 0, nTicks);
      for (let t = lo; t < hi; t++) {
        coverage[t]++;
        if (skill >= 4) seniorCoverage[t]++;
      }
    });

    return shortageRuns(nTicks, dayStart, requiredMin, coverage, null)
      .concat(shortageRuns(nTicks, dayStart, requiredSenior, seniorCoverage, true))
      .map(function (r) {
        const out = { date: dateStr, from: toHHMM(r.from), to: toHHMM(r.to), need: r.need, have: r.have };
        if (r.seniorShort) out.seniorShort = true;
        return out;
      });
  }

  const api = {
    DEFAULT_STAFF: DEFAULT_STAFF,
    buildDraft: buildDraft,
    recomputeShortagesForDate: recomputeShortagesForDate,
    recomputeStats: recomputeStats,
    recomputeWarnings: recomputeWarnings,
    pickOpener: pickOpener,
    morningSlot: morningSlot,
    blockCoversSlot: blockCoversSlot,
    isHHMM: isHHMM,
  };

  if (typeof module !== 'undefined') {
    module.exports = api;
  } else {
    window.AutoShift = api;
  }
})();
