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

  const api = { estIncome, progressPct, remainingAmount, remainingHours };

  if (typeof module !== 'undefined') {
    module.exports = api;
  } else {
    window.PaySim = api;
  }
})();
