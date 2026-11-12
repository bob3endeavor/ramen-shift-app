/**
 * 薪資模擬：収入試算の純関数群。DOM を触らない。
 * 本人の自己申告時薪・個人目標による個人的な見積りであり、正式な給与計算ではない。
 */
(function () {
  function estIncome(minutes, wage) {
    if (!(minutes > 0) || !(wage > 0)) return 0;
    return Math.round((minutes * wage) / 60);
  }

  function progressPct(income, goal) {
    if (!(goal > 0) || !(income > 0)) return 0;
    return Math.min(100, Math.round((income / goal) * 100));
  }

  function remainingAmount(income, goal) {
    if (!(goal > 0)) return 0;
    const paidIncome = income > 0 ? income : 0;
    return Math.max(0, goal - paidIncome);
  }

  function remainingHours(remainingAmt, wage) {
    if (!(wage > 0) || !(remainingAmt > 0)) return 0;
    return Math.round((remainingAmt / wage) * 10) / 10;
  }

  function shiftsNeeded(remaining, perShift) {
    if (!(remaining > 0) || !(perShift > 0)) return 0;
    return Math.ceil(remaining / perShift);
  }

  /**
   * 確定実績から班別を自動抽出する（start-end で重複排除）。
   * 命名は presets（PRESET_DEFS 相当）＋ dayMax（週末だけ終業時刻が違う）を参照して
   * 一致するものだけ名前を付ける。一致しなければ name: null（UI 側は時間帯のみ表示）。
   * entry.date（'YYYY-MM-DD'）が無い／壊れている行は dayMax を解決できないため name: null。
   */
  function namedShiftTypes(entries, presets, dayMax) {
    const list = Array.isArray(entries) ? entries : [];
    const defs = Array.isArray(presets) ? presets : [];
    const byKey = {};
    const groups = [];

    list.forEach(function (e) {
      if (!e || !e.start || !e.end) return;
      const key = e.start + '-' + e.end;
      if (!byKey[key]) {
        byKey[key] = { start: e.start, end: e.end, minutes: e.minutes, count: 0, name: null, date: e.date };
        groups.push(byKey[key]);
      }
      byKey[key].count += 1;
    });

    groups.forEach(function (g) {
      const parts = String(g.date || '').split('-').map(Number);
      const d = parts.length === 3 && parts.every(function (n) { return !Number.isNaN(n); })
        ? new Date(parts[0], parts[1] - 1, parts[2])
        : null;
      const max = d && typeof dayMax === 'function' ? dayMax(d) : null;
      const hit = defs.find(function (p) { return p.start === g.start && (p.end || max) === g.end; });
      g.name = hit ? hit.name : null;
      delete g.date;
    });

    groups.sort(function (a, b) { return b.count - a.count || a.start.localeCompare(b.start); });
    return groups;
  }

  const api = { estIncome, progressPct, remainingAmount, remainingHours, shiftsNeeded, namedShiftTypes };

  if (typeof module !== 'undefined') {
    module.exports = api;
  } else {
    window.PaySim = api;
  }
})();
