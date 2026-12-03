/**
 * Ming Ramen Bar - 管理員頁邏輯（admin.html）
 * 依賴載入順序：config.js -> demo-data.js -> auth.js -> admin.js
 *
 * 管理員資格完全由後端判斷（Email 是否在 Script Properties 的
 * ADMIN_EMAILS 內），前端只是把畫面藏起來，不構成安全邊界。
 */
(async function () {
  const DOW_ZH = ['日', '一', '二', '三', '四', '五', '六'];

  const state = {
    email: null,
    weekOffset: 1,   // 0=本週, 1=下週（預設看下週，也就是員工正在填的那一週）
    days: [],
    roster: [],      // [{name, role, email}]
    data: {},        // { "YYYY-MM-DD": { name: rawCellText } }
    loading: false,
    signingIn: false,  // 登入流程進行中（避免重複觸發）
    sheetUrl: '',      // 試算表への直リンク（管理員限定で後端から届く）
    autoShift: { needs: [], staff: [], pairs: [], weights: null, fairness: [] },
    autoShiftDraft: null,   // buildDraft の結果（草案生成後にセット）
  };

  /* ---------------- helpers ---------------- */

  const $ = function (id) { return document.getElementById(id); };

  /**
   * 班表の入口は LINE（LIFF）に移したので、員工向けのリンクは
   * index.html ではなく LIFF に送る。店長が自分の班を出すときも同じ。
   */
  const LIFF_URL = (typeof isLiffConfigured !== 'undefined' && isLiffConfigured)
    ? 'https://liff.line.me/' + CONFIG.LIFF_ID
    : '';

  function setLiffLink(id) {
    const el = $(id);
    if (!el) return;
    if (!LIFF_URL) { el.style.display = 'none'; return; }
    el.href = LIFF_URL;
  }

  function pad(n) { return n < 10 ? '0' + n : '' + n; }
  function ymd(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
  function fmtMD(d) { return `${d.getMonth() + 1}/${d.getDate()}`; }
  function toMin(s) { const [h, m] = s.split(':').map(Number); return h * 60 + m; }

  function parseServerValue(raw) {
    if (!raw) return null;
    const t = String(raw).trim();
    if (!t) return null;
    if (t.startsWith('排休')) return { off: true, text: '休', raw: 'off' };
    const times = t.match(/\d{1,2}:\d{2}/g);
    if (times && times.length >= 2) {
      return { off: false, text: `${times[0]}–${times[1]}`, start: times[0], end: times[1] };
    }
    return null;
  }

  /** 以「本週一」為基準，offset 週後的 Mon..Sun */
  function buildDays(offset) {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const dow = today.getDay();
    const monday = new Date(today);
    monday.setDate(today.getDate() - (dow === 0 ? 6 : dow - 1) + offset * 7);

    const days = [];
    for (let i = 0; i < 7; i++) {
      const d = new Date(monday);
      d.setDate(monday.getDate() + i);
      days.push(d);
    }
    return days;
  }

  const syncBanner = $('syncBanner');
  function showBanner(kind, text) {
    syncBanner.className = `sync-banner show ${kind}`;
    syncBanner.textContent = text;
  }
  function hideBanner() {
    syncBanner.className = 'sync-banner';
    syncBanner.onclick = null;
    syncBanner.style.cursor = '';
  }

  /** 失敗時は行き止まりにせず、バナー自体を押して再試行できるようにする */
  function showRetryBanner(text, retryFn) {
    showBanner('error', text + '（點一下重試）');
    syncBanner.style.cursor = 'pointer';
    syncBanner.onclick = function () {
      hideBanner();
      state.loading = false;
      retryFn();
    };
  }

  const authGate = $('authGate');
  const denyGate = $('denyGate');
  const adminMain = $('adminMain');
  function showOnly(el) {
    [authGate, denyGate, adminMain].forEach(function (node) {
      node.style.display = node === el ? 'block' : 'none';
    });
  }

  /* ============================================================
   * 登入
   * ========================================================== */

  async function boot() {
    if (isDemoMode) {
      $('demoBadge').style.display = 'inline-block';
      showBanner('warn', '尚未設定後端／Google 登入，目前為示範模式');
      state.email = DEMO_ADMIN.email;
      await enterAdmin();
      return;
    }

    Auth.onAuthLost = function (code) {
      state.signingIn = false;
      showOnly(authGate);
      setAuthBusy(false);
      $('authError').textContent = Auth.describeError(code);
      startSignIn();
    };

    showOnly(authGate);
    await startSignIn();
  }

  /**
   * 登入處理中就把登入按鈕換成「處理中」。
   * Apps Script 第一次被叫醒要好幾秒，按鈕留著的話會被按第二次。
   */
  function setAuthBusy(busy, text) {
    const slot = $('gsiButton');
    const busyEl = $('authBusy');
    if (slot) slot.style.display = busy ? 'none' : 'flex';
    if (busyEl) {
      busyEl.hidden = !busy;
      if (busy && text) $('authBusyText').textContent = text;
    }
  }

  async function startSignIn() {
    if (state.signingIn) return;   // 連按兩次不會跑兩套流程
    state.signingIn = true;
    $('authError').textContent = '';
    setAuthBusy(false);

    try {
      await Auth.signIn($('gsiButton'));
    } catch (err) {
      state.signingIn = false;
      setAuthBusy(false);
      $('authError').textContent = err.message;
      return;
    }

    setAuthBusy(true, '登入成功，確認身分中…');
    showBanner('ok', '登入成功，讀取資料中…');
    try {
      const who = await Auth.whoami();
      setAuthBusy(false);
      if (!who.ok) {
        hideBanner();
        showOnly(authGate);
        $('authError').textContent = Auth.describeError(who.error);
        return;
      }
      // isAdmin は後端を更新してから返るフィールド。
      // 後端が古いままでも管理員が締め出されないよう role でも判定する。
      const isAdmin = !!(who.isAdmin || who.role === 'admin');
      if (!isAdmin) {
        hideBanner();
        $('denyEmail').textContent = who.email;
        setLiffLink('denyLiffBtn');
        $('denyLiffBtn').style.display = LIFF_URL ? 'block' : 'none';
        showOnly(denyGate);
        return;
      }

      state.email = who.email;
      // 員工でもある管理員（店長）には、員工畫面へ戻る導線を出す
      if (who.role === 'employee' && LIFF_URL) {
        setLiffLink('toStaffLink');
        $('toStaffLink').style.display = 'inline';
      }
      await enterAdmin();
    } finally {
      state.signingIn = false;
    }
  }

  $('denySignOut').onclick = function () { Auth.signOut(); location.reload(); };
  $('signOutBtn').onclick = function () { Auth.signOut(); location.reload(); };

  /* ============================================================
   * 主畫面
   * ========================================================== */

  async function enterAdmin() {
    $('meEmail').textContent = state.email;
    showOnly(adminMain);

    // getWeek（管理視角）は名單も試算表リンクも一緒に返すので、
    // 初期表示はこの 1 本で足りる。呼び出しが減るぶん速く、失敗点も減る。
    await loadWeek();

    // 名單が取れなかったとき（週の分頁が無い）や、sheetName を返さない
    // 古い後端のときだけ、名單を単独で取りにいく
    if (!state.roster.length || !$('rosterSheetLabel').textContent) {
      await loadRoster();
    }

    // 班表より後でよい（失敗しても班表の表示は生かしたい）
    await loadReminder();

    // AI 自動排班の設定は員工名單（state.roster）が要るので、さらに後でよい
    await loadAutoShiftConfig();
  }

  async function loadRoster() {
    if (isDemoMode) {
      state.roster = DEMO_STAFF.map(function (s) {
        return { name: s.name, role: s.role, email: DEMO_EMAILS[s.name] || '' };
      });
      $('rosterSheetLabel').textContent = '示範資料';
      renderRoster();
      // 名單は班表のあとに入るので、ここで描き直さないと行が出ない
      if (state.days.length) renderMatrix();
      return;
    }

    const res = await Auth.get('getAdminRoster');
    if (!res.ok) {
      showBanner('error', '無法讀取員工名單：' + Auth.describeError(res.error));
      return;
    }
    state.roster = res.roster || [];
    $('rosterSheetLabel').textContent = res.sheetName || '';
    setSheetLink(res.sheetUrl || res.spreadsheetUrl);
    renderRoster();
    if (state.days.length) renderMatrix();
  }

  /** 週の範囲ラベル（週表のヘッダーと AI 自動排班の対象週表示で同じ文字列を使う） */
  function weekRangeLabel() {
    return `${fmtMD(state.days[0])}（一）〜 ${fmtMD(state.days[6])}（日）`;
  }

  async function loadWeek() {
    if (state.loading) return;
    state.loading = true;

    state.days = buildDays(state.weekOffset);
    $('weekLabel').textContent = weekRangeLabel();

    // 表示する週が変わったら草案は捨てる。残しておくと、画面は新しい週の
    // 日付で描き直されるのに、送る内容は古い週のまま——という取り違えが起きる。
    const shown = state.days.map(ymd).join(',');
    if (state.autoShiftDraft && (state.autoShiftDraft.dates || []).join(',') !== shown) {
      discardAutoShiftDraft('已切換週次，草案已捨棄。');
    }

    if (isDemoMode) {
      state.data = {};
      state.days.forEach(function (d, i) {
        const key = ymd(d);
        state.data[key] = {};
        Object.keys(DEMO_PATTERNS).forEach(function (name) {
          state.data[key][name] = DEMO_PATTERNS[name][i];
        });
      });
      state.loading = false;
      renderMatrix();
      return;
    }

    showBanner('ok', '讀取班表中…');
    const res = await Auth.get('getWeek', {
      dates: state.days.map(ymd).join(','),
      view: 'admin',   // 店長は員工でもあるので、管理視角だと明示する
    });
    state.loading = false;

    if (!res.ok) {
      showRetryBanner('無法讀取班表：' + Auth.describeError(res.error), loadWeek);
      return;
    }
    if (res.roster && res.roster.length) state.roster = res.roster;
    state.data = res.data || {};
    if (res.sheetName) $('rosterSheetLabel').textContent = res.sheetName;
    if (res.sheetUrl) setSheetLink(res.sheetUrl);

    const missing = state.days.filter(function (d) {
      const cell = state.data[ymd(d)];
      return cell && cell.__error;
    });
    if (missing.length) {
      showBanner('warn', `有 ${missing.length} 天所屬的月份分頁尚未建立`);
    } else {
      hideBanner();
    }
    renderMatrix();
    renderRoster();
  }

  /** 試算表へのリンクを出す。URL が無ければ（示範模式など）非表示のまま */
  function setSheetLink(url) {
    const row = $('sheetLinkRow');
    const link = $('sheetLink');
    if (!url) { row.style.display = 'none'; return; }
    state.sheetUrl = url;
    link.href = url;
    row.style.display = 'flex';
  }

  /* ---------------- 週次切換 ---------------- */

  $('prevWeek').onclick = function () { state.weekOffset--; loadWeek(); };
  $('nextWeek').onclick = function () { state.weekOffset++; loadWeek(); };
  [...document.querySelectorAll('.quick-btn')].forEach(function (btn) {
    btn.onclick = function () {
      state.weekOffset = Number(btn.dataset.offset);
      loadWeek();
    };
  });

  /* ---------------- 全員班表矩陣 ---------------- */

  function renderMatrix() {
    const table = $('matrixTable');
    table.innerHTML = '';

    const thead = document.createElement('tr');
    thead.innerHTML = `<th class="name-col">員工</th>` +
      state.days.map(function (d) {
        const w = d.getDay();
        const cls = w === 6 ? 'sat' : (w === 0 ? 'sun' : '');
        return `<th class="${cls}">${fmtMD(d)}<br><span class="th-dow">${DOW_ZH[w]}</span></th>`;
      }).join('') +
      `<th class="total-col">時數</th>`;
    table.appendChild(thead);

    let grandMinutes = 0;

    state.roster.forEach(function (person) {
      const tr = document.createElement('tr');
      let cells = `<td class="name-col">${person.name}</td>`;
      let minutes = 0;

      state.days.forEach(function (d) {
        const dayData = state.data[ymd(d)];
        if (!dayData || dayData.__error) { cells += `<td class="na">–</td>`; return; }

        const parsed = parseServerValue(dayData[person.name]);
        if (!parsed) { cells += `<td>　</td>`; return; }
        if (parsed.off) { cells += `<td class="off">休</td>`; return; }

        const mins = toMin(parsed.end) - toMin(parsed.start);
        if (mins > 0) minutes += mins;
        cells += `<td>${parsed.text}</td>`;
      });

      grandMinutes += minutes;
      const hours = Math.round((minutes / 60) * 10) / 10;
      cells += `<td class="total-col">${hours ? hours : '　'}</td>`;
      tr.innerHTML = cells;
      table.appendChild(tr);
    });

    const total = Math.round((grandMinutes / 60) * 10) / 10;
    $('weekStatLabel').textContent = `全店合計 ${total} 小時`;
  }

  /* ---------------- 員工帳號綁定狀態 ---------------- */

  function renderRoster() {
    const box = $('rosterList');
    if (!state.roster.length) { box.innerHTML = ''; return; }

    box.innerHTML = state.roster.map(function (p) {
      const bound = !!p.email;
      return `<div class="roster-row${bound ? '' : ' unbound'}">
        <span class="r-name">${p.name}</span>
        <span class="r-role">${p.role || ''}</span>
        <span class="r-email">${bound ? p.email : '尚未綁定'}</span>
      </div>`;
    }).join('');
  }

  /* ============================================================
   * AI 自動排班：設定（曜日×時段の必要人數／個人設定／搭配）
   * ------------------------------------------------------------
   * 套用・復原は STEP6 で追加する。ここでは
   * getAutoShiftConfig / setAutoShiftConfig の往復だけを持つ。
   * 行の編集は DOM 直書き（入力要素を直接読み書き）。保存時に tbody の
   * 各 <tr> から値を集めて1本の setAutoShiftConfig で送る。
   * 草案の生成・手直し（STEP5）はこのブロックの最後にある。
   * ========================================================== */

  const AS_WEEKDAY_OPTIONS = [
    { v: 1, label: '一' }, { v: 2, label: '二' }, { v: 3, label: '三' }, { v: 4, label: '四' },
    { v: 5, label: '五' }, { v: 6, label: '六' }, { v: 7, label: '日' },
  ];

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function setAutoShiftConfigMsg(kind, text) {
    const el = $('autoShiftConfigMsg');
    el.className = 'remind-msg' + (kind ? ' ' + kind : '');
    el.textContent = text || '';
  }

  function asNeedsRow(data) {
    data = Object.assign({ weekday: 1, start: '10:30', end: '15:30', minCount: 1, idealCount: 1, seniorCount: 0, note: '' }, data || {});
    const tr = document.createElement('tr');
    tr.innerHTML =
      `<td><select class="as-weekday">${AS_WEEKDAY_OPTIONS.map(function (o) {
        return `<option value="${o.v}"${o.v === data.weekday ? ' selected' : ''}>${o.label}</option>`;
      }).join('')}</select></td>` +
      `<td><input type="time" class="as-start" value="${escapeHtml(data.start)}"></td>` +
      `<td><input type="time" class="as-end" value="${escapeHtml(data.end)}"></td>` +
      `<td><input type="text" inputmode="numeric" pattern="[0-9]*" class="as-min" value="${data.minCount}"></td>` +
      `<td><input type="text" inputmode="numeric" pattern="[0-9]*" class="as-ideal" value="${data.idealCount}"></td>` +
      `<td><input type="text" inputmode="numeric" pattern="[0-9]*" class="as-senior" value="${data.seniorCount}"></td>` +
      `<td><input type="text" class="as-note" maxlength="40" value="${escapeHtml(data.note)}"></td>` +
      `<td><button type="button" class="as-del" aria-label="刪除這一列"><span class="i i-x" aria-hidden="true"></span></button></td>`;
    tr.querySelector('.as-del').onclick = function () { tr.remove(); };
    return tr;
  }

  function currentAutoShiftStaffNames() {
    const body = $('asStaffBody');
    if (!body) return [];
    return [...body.querySelectorAll('.as-name')].map(function (el) { return el.value.trim(); }).filter(Boolean);
  }

  function asStaffRow(data) {
    // 既定値はソルバー（auto-shift.js の DEFAULT_STAFF）と同じ値にする。
    // 画面に出ている数字と、行が無い人にソルバーが使う数字が違うと、
    // 「上限 32h と書いてあるのに 60h まで入る」ことになる。
    data = Object.assign({ name: '', enabled: true }, AutoShift.DEFAULT_STAFF, data || {});
    const tr = document.createElement('tr');
    tr.innerHTML =
      `<td><input type="text" class="as-name" maxlength="20" value="${escapeHtml(data.name)}"></td>` +
      `<td><input type="text" inputmode="numeric" pattern="[0-9]*" class="as-skill" value="${data.skill}"></td>` +
      `<td><input type="text" inputmode="decimal" class="as-wmax" value="${data.weeklyMaxHours}"></td>` +
      `<td><input type="text" inputmode="decimal" class="as-wgoal" value="${data.weeklyGoalHours}"></td>` +
      `<td><input type="text" inputmode="decimal" class="as-dmin" value="${data.dayMinHours}"></td>` +
      `<td><input type="text" inputmode="decimal" class="as-dmax" value="${data.dayMaxHours}"></td>` +
      `<td><input type="text" inputmode="numeric" pattern="[0-9]*" class="as-cont" value="${data.continuityMax}"></td>` +
      `<td><input type="checkbox" class="as-enabled"${data.enabled ? ' checked' : ''}></td>` +
      `<td><button type="button" class="as-del" aria-label="刪除這一列"><span class="i i-x" aria-hidden="true"></span></button></td>`;
    tr.querySelector('.as-del').onclick = function () { tr.remove(); };
    return tr;
  }

  function asPairsRow(data) {
    data = Object.assign({ nameA: '', nameB: '', type: '優先', weight: 1 }, data || {});
    const names = currentAutoShiftStaffNames();
    function opts(selected) {
      const list = names.indexOf(selected) === -1 && selected ? names.concat([selected]) : names;
      return list.map(function (n) {
        return `<option value="${escapeHtml(n)}"${n === selected ? ' selected' : ''}>${escapeHtml(n)}</option>`;
      }).join('');
    }
    const tr = document.createElement('tr');
    tr.innerHTML =
      `<td><select class="as-pa">${opts(data.nameA)}</select></td>` +
      `<td><select class="as-pb">${opts(data.nameB)}</select></td>` +
      `<td><select class="as-ptype">
        <option value="優先"${data.type === '優先' ? ' selected' : ''}>優先</option>
        <option value="避免"${data.type === '避免' ? ' selected' : ''}>避免</option>
      </select></td>` +
      `<td><input type="text" inputmode="decimal" class="as-pw" value="${data.weight}"></td>` +
      `<td><button type="button" class="as-del" aria-label="刪除這一列"><span class="i i-x" aria-hidden="true"></span></button></td>`;
    tr.querySelector('.as-del').onclick = function () { tr.remove(); };
    return tr;
  }

  function renderAutoShiftNeeds(rows) {
    const body = $('asNeedsBody');
    body.innerHTML = '';
    rows.slice()
      .sort(function (a, b) { return a.weekday - b.weekday || a.start.localeCompare(b.start); })
      .forEach(function (r) { body.appendChild(asNeedsRow(r)); });
  }

  /** 現在のロスター名でまだ設定が無い人を既定値で足しておく（初回セットアップを楽にするため） */
  function renderAutoShiftStaff(rows) {
    const body = $('asStaffBody');
    body.innerHTML = '';
    const known = {};
    rows.forEach(function (r) { known[r.name] = true; });
    const merged = rows.slice();
    state.roster.forEach(function (p) { if (!known[p.name]) merged.push({ name: p.name }); });
    merged.forEach(function (r) { body.appendChild(asStaffRow(r)); });
  }

  function renderAutoShiftPairs(rows) {
    const body = $('asPairsBody');
    body.innerHTML = '';
    rows.forEach(function (r) { body.appendChild(asPairsRow(r)); });
  }

  $('asNeedsAddBtn').onclick = function () { $('asNeedsBody').appendChild(asNeedsRow()); };
  $('asStaffAddBtn').onclick = function () { $('asStaffBody').appendChild(asStaffRow()); };
  $('asPairsAddBtn').onclick = function () { $('asPairsBody').appendChild(asPairsRow()); };

  function readAutoShiftNeedsFromDom() {
    return [...$('asNeedsBody').rows].map(function (tr) {
      return {
        weekday: Number(tr.querySelector('.as-weekday').value),
        start: tr.querySelector('.as-start').value,
        end: tr.querySelector('.as-end').value,
        minCount: Number(tr.querySelector('.as-min').value),
        idealCount: Number(tr.querySelector('.as-ideal').value),
        seniorCount: Number(tr.querySelector('.as-senior').value),
        note: tr.querySelector('.as-note').value.trim(),
      };
    });
  }

  function readAutoShiftStaffFromDom() {
    return [...$('asStaffBody').rows].map(function (tr) {
      return {
        name: tr.querySelector('.as-name').value.trim(),
        skill: Number(tr.querySelector('.as-skill').value),
        weeklyMaxHours: Number(tr.querySelector('.as-wmax').value),
        weeklyGoalHours: Number(tr.querySelector('.as-wgoal').value),
        dayMinHours: Number(tr.querySelector('.as-dmin').value),
        dayMaxHours: Number(tr.querySelector('.as-dmax').value),
        continuityMax: Number(tr.querySelector('.as-cont').value),
        enabled: tr.querySelector('.as-enabled').checked,
      };
    }).filter(function (r) { return r.name; });
  }

  function readAutoShiftPairsFromDom() {
    return [...$('asPairsBody').rows].map(function (tr) {
      return {
        nameA: tr.querySelector('.as-pa').value,
        nameB: tr.querySelector('.as-pb').value,
        type: tr.querySelector('.as-ptype').value,
        weight: Number(tr.querySelector('.as-pw').value),
      };
    }).filter(function (r) { return r.nameA && r.nameB && r.nameA !== r.nameB; });
  }

  async function loadAutoShiftConfig() {
    if (isDemoMode) {
      $('autoShiftStatus').textContent = '示範模式';
      state.autoShift = { needs: DEMO_AUTO_SHIFT_NEEDS, staff: [], pairs: [], weights: null, fairness: [] };
      renderAutoShiftNeeds(state.autoShift.needs);
      renderAutoShiftStaff(state.autoShift.staff);
      renderAutoShiftPairs(state.autoShift.pairs);
      // 「儲存」は押せるままにする：試算表には書けないが、この画面の設定を
      // 草案生成に反映する（設定を試せないと示範の意味が薄い）。
      setAutoShiftConfigMsg('warn', '示範模式不會寫回試算表，設定只在這個畫面有效。');
      renderAutoShiftUndoVisibility(); // 示範模式は lastBatch を持たないので、ここで必ず隠れる
      return;
    }

    $('autoShiftStatus').textContent = '讀取中…';
    const res = await Auth.get('getAutoShiftConfig');
    if (!res.ok) {
      $('autoShiftStatus').textContent = res.error === 'unknown action' ? '後端尚未更新' : '讀取失敗';
      setAutoShiftConfigMsg('error', Auth.describeError(res.error) +
        (res.error === 'unknown action'
          ? '（請把 apps-script/AutoShift.gs 一併貼進 Apps Script 並部署新版本）'
          : ''));
      return;
    }
    $('autoShiftStatus').textContent = '';
    state.autoShift = res;
    renderAutoShiftNeeds(res.needs || []);
    renderAutoShiftStaff(res.staff || []);
    renderAutoShiftPairs(res.pairs || []);
    renderAutoShiftUndoVisibility();
  }

  $('autoShiftSaveConfig').onclick = async function () {
    if (isDemoMode) {
      // 示範模式には後端が無いので試算表には書けないが、画面で編集した設定が
      // 草案生成に効かないと「設定を試せる示範」にならない。メモリー内だけ反映する。
      state.autoShift.needs = readAutoShiftNeedsFromDom();
      state.autoShift.staff = readAutoShiftStaffFromDom();
      state.autoShift.pairs = readAutoShiftPairsFromDom();
      discardAutoShiftDraft('');
      setAutoShiftConfigMsg('warn', '示範模式不會寫回試算表，只套用在這個畫面。');
      return;
    }

    const btn = $('autoShiftSaveConfig');
    btn.disabled = true;
    setAutoShiftConfigMsg('', '儲存中…');

    const res = await Auth.post({
      action: 'setAutoShiftConfig',
      needs: readAutoShiftNeedsFromDom(),
      staff: readAutoShiftStaffFromDom(),
      pairs: readAutoShiftPairsFromDom(),
    });
    btn.disabled = false;

    if (!res.ok) {
      setAutoShiftConfigMsg('error', Auth.describeError(res.error));
      return;
    }
    state.autoShift = res;
    renderAutoShiftNeeds(res.needs || []);
    renderAutoShiftStaff(res.staff || []);
    renderAutoShiftPairs(res.pairs || []);
    // 設定が変わった草案はもう「その設定で作った草案」ではない
    discardAutoShiftDraft('');
    setAutoShiftConfigMsg('ok', '已儲存設定。');
  };

  /* ------------------------------------------------------------
   * AI 自動排班：草案の生成・手直し（STEP5）
   * ソルバー（AutoShift.buildDraft / recomputeShortagesForDate）は
   * frontend/js/auto-shift.js の純関数。state.data / state.roster から
   * 希望を組み立てる以外、ここは新しい通信を一切増やさない。
   * -------------------------------------------------------------- */

  function setAutoShiftDraftMsg(kind, text) {
    const el = $('autoShiftDraftMsg');
    el.className = 'remind-msg' + (kind ? ' ' + kind : '');
    el.textContent = text || '';
  }

  /**
   * 「直前の套用を復原」ボタンの表示/非表示を一本化（loadAutoShiftConfig・
   * 套用成功後・復原成功後の3箇所から呼ぶ。style.display のトグルをここ以外に
   * 書かない）。示範模式は lastBatch を持たないので常に隠れる。
   */
  /**
   * 草案を捨てて表を閉じる（週の移動・設定の保存・套用の成功で呼ぶ）。
   * 草案は希望・設定・対象週の3つに紐づいているので、どれかが変わったら
   * 残しておく方が危ない。
   */
  function discardAutoShiftDraft(msg) {
    state.autoShiftDraft = null;
    const area = $('autoShiftDraftArea');
    if (area) area.style.display = 'none';
    if (msg) setAutoShiftDraftMsg('warn', msg);
  }

  function renderAutoShiftUndoVisibility() {
    const show = !isDemoMode && !!(state.autoShift && state.autoShift.lastBatch);
    $('autoShiftUndoBtn').style.display = show ? '' : 'none';
  }

  /**
   * state.data（Auth.get('getWeek') / 示範模式で読み込んだ生テキスト）を
   * ソルバーが要る { date: { 姓名: {off:true} | {start,end} } } の形に
   * 組み立てる。ブランクのセルは一切入れない（書いていない人は候補に
   * ならないのがソルバーの前提）。
   */
  function buildAutoShiftWishes() {
    const wishes = {};
    state.days.forEach(function (d) {
      const date = ymd(d);
      const dayData = state.data[date];
      if (!dayData || dayData.__error) return;
      const dayWishes = {};
      state.roster.forEach(function (person) {
        const parsed = parseServerValue(dayData[person.name]);
        if (!parsed) return;
        dayWishes[person.name] = parsed.off
          ? { off: true }
          : { start: parsed.start, end: parsed.end };
      });
      wishes[date] = dayWishes;
    });
    return wishes;
  }

  /** date（'YYYY-MM-DD'）に対応する state.days の Date を探す */
  function dateObjFor(dateStr) {
    const hit = state.days.find(function (d) { return ymd(d) === dateStr; });
    return hit || new Date(dateStr + 'T00:00:00');
  }

  /**
   * date（'YYYY-MM-DD'）の朝イチの時段と、ブロックがそれにかかっているかの判定。
   * どちらもソルバー（auto-shift.js）の関数をそのまま使う——画面側に独自の
   * 判定を持つと、ソルバーが選ぶ開早担当と画面が候補にする人が食い違い、
   * 試算表に入る黄色と画面の見た目がずれる。
   */
  function morningSlotForDate(date) {
    return AutoShift.morningSlot(date, state.autoShift.needs || []);
  }

  function blockCoversSlot(cell, slot) {
    return AutoShift.blockCoversSlot(cell, slot);
  }

  /**
   * その日・その人の「希望」（＝草案を作ったときの入力）。草案は自分が
   * 作られた週の希望を抱えているので、週を移動しても取り違えない。
   */
  function draftWishFor(date, name) {
    const draft = state.autoShiftDraft;
    const w = draft && draft.wishes && draft.wishes[date] && draft.wishes[date][name];
    return w || null;
  }

  /**
   * 手直し後、その日の不足だけ数え直して state.autoShiftDraft.shortages を
   * 入れ替える。AutoShift.recomputeShortagesForDate は人数の過不足しか見ない
   * （openerMissing は buildDraft の初回ソルブでしか付かない）ので、ここで
   * 毎回「今その日、朝イチの時段を覆うブロックに opener:true の人がいるか」
   * を別途チェックし、いなければ openerMissing の警告を足す。
   */
  function recomputeDraftShortagesForDate(date) {
    const draft = state.autoShiftDraft;
    if (!draft) return;
    const dayAssign = draft.assign[date] || {};
    const fresh = AutoShift.recomputeShortagesForDate(
      date, dayAssign, state.autoShift.needs, state.autoShift.staff);

    // 開早担当：手直しで今の担当が朝イチから外れた（または休みになった）なら
    // ソルバーと同じ規則で選び直す。店長がバッジで明示的に移した人は、
    // その人が朝イチにかかっている限りそのまま残る。
    const morning = morningSlotForDate(date);
    if (morning) {
      const current = Object.keys(dayAssign).filter(function (n) {
        return dayAssign[n] && dayAssign[n].opener;
      });
      const stillValid = current.length === 1 && blockCoversSlot(dayAssign[current[0]], morning);
      if (!stillValid) {
        current.forEach(function (n) { dayAssign[n].opener = false; });
        const picked = AutoShift.pickOpener(
          date, dayAssign, state.autoShift.needs, state.autoShift.staff, state.autoShift.fairness);
        if (picked) dayAssign[picked].opener = true;
        draft.openers[date] = picked || null;
      } else {
        draft.openers[date] = current[0];
      }

      if (!draft.openers[date]) {
        fresh.push({
          date: date, from: morning.start, to: morning.end,
          need: Number(morning.minCount) || 0, have: 0, openerMissing: true,
        });
      }
    }

    draft.shortages = draft.shortages.filter(function (s) { return s.date !== date; }).concat(fresh);
    draft.stats = AutoShift.recomputeStats({
      dates: draft.dates, assign: draft.assign,
      wishes: draft.wishes, fairness: state.autoShift.fairness,
    });
    // 上限超過の警告は週全体を見ないと出せない（週累計・連勤）ので、
    // 1日だけ直したときも週ぶん数え直す。生成時の警告を残すと、
    // 休みにしても「超過」が消えないままになる。
    draft.warnings = AutoShift.recomputeWarnings({
      dates: draft.dates, assign: draft.assign, staff: state.autoShift.staff,
    });
  }

  /** 手直しのあと、不足・開早担当・時數・採用率をまとめて描き直す */
  function afterDraftEdit(date) {
    recomputeDraftShortagesForDate(date);
    renderAutoShiftDraft();
    renderAutoShiftShortages();
  }

  function updateDraftTime(date, name, field, value) {
    const draft = state.autoShiftDraft;
    const cell = draft && draft.assign[date] && draft.assign[date][name];
    if (!cell || cell.off) return;

    // 手直しも本人の希望の範囲内に収める。ここを無検証にすると、画面から
    // 「希望の外に出ない」という約束を破れてしまう（後端でも弾くが、
    // その場で理由が出る方が店長には分かりやすい）。
    const wish = draftWishFor(date, name);
    const next = { start: cell.start, end: cell.end };
    next[field] = value;
    const bad = badDraftTime(next, wish);
    if (bad) {
      setAutoShiftDraftMsg('warn', name + '：' + bad);
      renderAutoShiftDraft(); // 入力欄を元の値に戻す
      return;
    }

    setAutoShiftDraftMsg('', '');
    cell[field] = value;
    afterDraftEdit(date);
  }

  /** 手直しした時刻が受け入れられない理由（受け入れられるなら null） */
  function badDraftTime(next, wish) {
    if (!AutoShift.isHHMM(next.start) || !AutoShift.isHHMM(next.end)) return '時間格式不對';
    if (next.end <= next.start) return '結束時間要晚於開始時間';
    if (!wish || wish.off || !wish.start || !wish.end) return '這天沒有提交希望，不能填時間';
    if (next.start < wish.start || next.end > wish.end) {
      return '不能超出本人希望的時段（' + wish.start + '–' + wish.end + '）';
    }
    return null;
  }

  function toggleDraftOff(date, name) {
    const draft = state.autoShiftDraft;
    const dayAssign = draft && draft.assign[date];
    const cell = dayAssign && dayAssign[name];
    if (!cell) return; // na セル（ソルバーが触っていない）は切替対象にしない

    if (cell.off) {
      // 休 → 勤務に戻せるのは、本人が時間帯の希望を出している場合だけ。
      // 元の希望が排休（または空白）なら、勤務にするのは「出勤不可の人を
      // 入れる」ことになるので断る。
      const wish = draftWishFor(date, name);
      if (!wish || wish.off || !wish.start || !wish.end) {
        setAutoShiftDraftMsg('warn', name + ' 這天是「排休」，不能改回上班。');
        return;
      }
      setAutoShiftDraftMsg('', '');
      dayAssign[name] = { start: wish.start, end: wish.end, opener: false, reasons: [] };
    } else {
      dayAssign[name] = { off: true };
    }
    afterDraftEdit(date);
  }

  /**
   * 開早担当バッジをクリック：その日の朝イチの時段（state.autoShift.needs を
   * その曜日で絞って開始時刻が最も早いもの）にかかっているブロックを持つ人の
   * 中で、名簿順に次の人へ opener:true を回す（1周して元の人に戻ることもある）。
   * 手直しで誰も朝イチにいなくなっていたら、何も立てずに抜ける。
   */
  function cycleOpener(date, name) {
    const draft = state.autoShiftDraft;
    const dayAssign = draft && draft.assign[date];
    if (!dayAssign) return;

    const morning = morningSlotForDate(date);
    if (!morning) return;

    const eligible = state.roster
      .map(function (p) { return p.name; })
      .filter(function (n) { return blockCoversSlot(dayAssign[n], morning); });

    Object.keys(dayAssign).forEach(function (n) {
      if (dayAssign[n] && dayAssign[n].opener) dayAssign[n].opener = false;
    });

    if (eligible.length) {
      const currentIdx = eligible.indexOf(name);
      const nextIdx = currentIdx === -1 ? 0 : (currentIdx + 1) % eligible.length;
      dayAssign[eligible[nextIdx]].opener = true;
      draft.openers[date] = eligible[nextIdx];
    } else {
      draft.openers[date] = null; // 回す相手がいない：誰も立てないまま抜ける
    }

    recomputeDraftShortagesForDate(date);
  }

  function renderAutoShiftDraft() {
    const table = $('autoShiftDraftTable');
    table.innerHTML = '';
    const draft = state.autoShiftDraft;
    if (!draft) return;

    const thead = document.createElement('tr');
    thead.innerHTML = `<th class="name-col">員工</th>` +
      state.days.map(function (d) {
        const w = d.getDay();
        const cls = w === 6 ? 'sat' : (w === 0 ? 'sun' : '');
        return `<th class="${cls}">${fmtMD(d)}<br><span class="th-dow">${DOW_ZH[w]}</span></th>`;
      }).join('') +
      `<th class="total-col">時數</th>` +
      `<th class="total-col">採用率</th>`;
    table.appendChild(thead);

    const statByName = {};
    (draft.stats && draft.stats.perPerson || []).forEach(function (p) { statByName[p.name] = p; });

    state.roster.forEach(function (person) {
      const tr = document.createElement('tr');
      const nameTd = document.createElement('td');
      nameTd.className = 'name-col';
      nameTd.textContent = person.name;
      tr.appendChild(nameTd);

      state.days.forEach(function (d) {
        const date = ymd(d);
        const dayAssign = draft.assign[date] || {};
        const cell = dayAssign[person.name];
        const td = document.createElement('td');

        if (!cell) {
          td.className = 'na';
          td.textContent = '–';
          tr.appendChild(td);
          return;
        }

        if (cell.off) {
          td.className = 'as-draft-cell';
          const offBtn = document.createElement('button');
          offBtn.type = 'button';
          // この日は「排休」で確定している＝ボタンは操作ではなく状態を出す
          offBtn.className = 'as-draft-off is-on';
          offBtn.textContent = '休';
          offBtn.onclick = function () { toggleDraftOff(date, person.name); };
          td.appendChild(offBtn);
          tr.appendChild(td);
          return;
        }

        td.className = 'as-draft-cell';
        if (cell.reasons && cell.reasons.length) td.title = cell.reasons.join(' / ');

        const block = document.createElement('div');
        block.className = 'as-draft-block';

        if (cell.opener) {
          const badge = document.createElement('span');
          badge.className = 'as-opener-badge';
          badge.textContent = '開';
          badge.title = '開早擔當（點擊更換）';
          badge.onclick = function () {
            cycleOpener(date, person.name);
            renderAutoShiftDraft();
            renderAutoShiftShortages();
          };
          block.appendChild(badge);
        }

        const times = document.createElement('div');
        times.className = 'as-draft-times';
        const startInput = document.createElement('input');
        startInput.type = 'time';
        startInput.className = 'as-draft-time';
        startInput.value = cell.start;
        startInput.onchange = function (e) { updateDraftTime(date, person.name, 'start', e.target.value); };
        const endInput = document.createElement('input');
        endInput.type = 'time';
        endInput.className = 'as-draft-time';
        endInput.value = cell.end;
        endInput.onchange = function (e) { updateDraftTime(date, person.name, 'end', e.target.value); };
        times.appendChild(startInput);
        times.appendChild(endInput);
        block.appendChild(times);

        const offBtn = document.createElement('button');
        offBtn.type = 'button';
        offBtn.className = 'as-draft-off';
        offBtn.textContent = '休';
        offBtn.onclick = function () { toggleDraftOff(date, person.name); };
        block.appendChild(offBtn);

        td.appendChild(block);
        tr.appendChild(td);
      });

      const stat = statByName[person.name];

      const hoursTd = document.createElement('td');
      hoursTd.className = 'total-col';
      hoursTd.textContent = stat ? (Math.round(stat.minutes / 6) / 10).toFixed(1) : '—';
      tr.appendChild(hoursTd);

      const rateTd = document.createElement('td');
      rateTd.className = 'total-col';
      const before = stat && typeof stat.rateBefore === 'number' ? stat.rateBefore + '%' : '—';
      const after = stat && typeof stat.rateAfter === 'number' ? stat.rateAfter + '%' : '—';
      rateTd.textContent = `${before} → ${after}`;
      tr.appendChild(rateTd);

      table.appendChild(tr);
    });
  }

  function renderAutoShiftShortages() {
    const box = $('autoShiftShortages');
    const draft = state.autoShiftDraft;
    const shortages = (draft && draft.shortages || []).slice().sort(function (a, b) {
      return a.date.localeCompare(b.date) || a.from.localeCompare(b.from);
    });
    // 上限超過は「人が足りない」とは別の警告（最低人數を満たすために
    // plan どおり上限を無視した結果）なので、不足の後ろにまとめて出す。
    const warnings = (draft && draft.warnings || []).slice().sort(function (a, b) {
      return a.date.localeCompare(b.date) || a.name.localeCompare(b.name);
    });

    if (!shortages.length && !warnings.length) {
      box.innerHTML = '<p class="as-shortage-ok">目前沒有人力不足的時段</p>';
      return;
    }

    function dayLabel(date) {
      const d = dateObjFor(date);
      return `${fmtMD(d)}(${DOW_ZH[d.getDay()]})`;
    }

    const rows = shortages.map(function (s) {
      let text;
      if (s.openerMissing) text = `${dayLabel(s.date)} 沒有人可以開早班`;
      else if (s.seniorShort) text = `${dayLabel(s.date)} ${s.from}-${s.to} 資深人力少 ${s.need - s.have} 人`;
      else text = `${dayLabel(s.date)} ${s.from}-${s.to} ${s.need - s.have}人不足`;
      return `<p class="as-shortage-row">${escapeHtml(text)}</p>`;
    }).concat(warnings.map(function (w) {
      const text = w.kind === 'weeklyMax'
        ? `${dayLabel(w.date)} ${w.name} 超過每週上限 ${w.limit}h（目前 ${w.actual}h）`
        : `${dayLabel(w.date)} ${w.name} 超過連續上班上限 ${w.limit} 天（目前 ${w.actual} 天）`;
      return `<p class="as-shortage-row">${escapeHtml(text)}</p>`;
    }));

    box.innerHTML = rows.join('');
  }

  $('autoShiftGenerateBtn').onclick = function () {
    if (!state.autoShift.needs || !state.autoShift.needs.length) {
      setAutoShiftDraftMsg('warn', '尚未設定「星期 × 時段的必要人數」，請先在下方「排班設定」填好並儲存。');
      return;
    }

    const dates = state.days.map(ymd);
    const wishes = buildAutoShiftWishes();
    const draft = AutoShift.buildDraft({
      dates: dates,
      wishes: wishes,
      needs: state.autoShift.needs,
      staff: state.autoShift.staff,
      pairs: state.autoShift.pairs,
      fairness: state.autoShift.fairness,
      weights: state.autoShift.weights,
    });
    // 草案は「どの週の・どの希望から作ったか」を自分で抱える。週を移動しても
    // 取り違えないため（移動時には破棄するが、套用の直前にも突き合わせる）。
    draft.dates = dates;
    draft.wishes = wishes;
    state.autoShiftDraft = draft;

    $('autoShiftTarget').textContent = weekRangeLabel();
    // 既に套用した週は、セルの文字が確定内容に置き換わっている＝それを
    // 「希望」として読んでしまう。元の希望は `自動排班紀錄` にしか無い。
    const applied = (state.autoShift.appliedDates || []).filter(function (d) {
      return dates.indexOf(d) !== -1;
    });
    if (applied.length) {
      setAutoShiftDraftMsg('warn',
        '這一週已經套用過了（' + applied.length + ' 天）。表格裡的文字已經換成確定的班表，' +
        '所以這份草案是拿確定內容當希望來排的。原本的希望在試算表的「自動排班紀錄」裡，' +
        '要重排請先按「復原上次套用」。');
    } else {
      setAutoShiftDraftMsg('', '');
    }
    $('autoShiftDraftArea').style.display = '';
    renderAutoShiftDraft();
    renderAutoShiftShortages();
  };

  /**
   * 草案を試算表に套用する（STEP6）。示範模式では後端が無いので、
   * 確認すら出さずにメッセージだけ出して止める（autoShiftSaveConfig の
   * isDemoMode ガードと同じ形）。
   */
  $('autoShiftApplyBtn').onclick = async function () {
    if (isDemoMode) {
      setAutoShiftDraftMsg('warn', '示範模式無法套用到試算表。');
      return;
    }
    if (!state.autoShiftDraft) return; // 草案が無ければ押せないはずだが、念のため

    // 草案が作られた週と、いま表示している週が一致していることを確かめる。
    // ずれていたら別の週のセルに書き込んでしまう。
    const shown = state.days.map(ymd).join(',');
    if ((state.autoShiftDraft.dates || []).join(',') !== shown) {
      setAutoShiftDraftMsg('warn', '這份草案是別週的，請重新按一次「產生排班草案」。');
      return;
    }

    if (!confirm('套用後，確定的班表會立刻出現在員工的「本週班表」頁面，確定要套用嗎？')) return;

    const btn = $('autoShiftApplyBtn');
    btn.disabled = true;
    setAutoShiftDraftMsg('', '套用中…');

    const res = await Auth.post({ action: 'applyAutoShift', assign: state.autoShiftDraft.assign });
    btn.disabled = false;

    if (!res.ok) {
      // 失敗時は state.autoShiftDraft に触らない：店長が指摘されたセルを直して再試行できる。
      setAutoShiftDraftMsg('error', Auth.describeError(res.error));
      return;
    }

    // 套用が成功した時点で草案は本物の班表になった。編集できそうに見えて
    // 実は何にも紐づかない草案を画面に残すより、消して隠す方が誤解が無い。
    state.autoShift = res;
    state.autoShiftDraft = null;
    $('autoShiftDraftArea').style.display = 'none';
    setAutoShiftDraftMsg('ok', '已套用到試算表。');
    renderAutoShiftUndoVisibility();
    await loadWeek(); // 上の「全員班表」もその場で確定後の内容/色に更新する
  };

  /** 直前の套用バッチを復原する（STEP6）。 */
  $('autoShiftUndoBtn').onclick = async function () {
    if (isDemoMode || !state.autoShift || !state.autoShift.lastBatch) return;
    if (!confirm('要復原上次套用，把班表改回原本的內容嗎？')) return;

    const btn = $('autoShiftUndoBtn');
    btn.disabled = true;
    setAutoShiftDraftMsg('', '復原中…');

    const res = await Auth.post({ action: 'undoAutoShift', batchId: state.autoShift.lastBatch.batchId });
    btn.disabled = false;

    if (!res.ok) {
      setAutoShiftDraftMsg('error', Auth.describeError(res.error));
      return;
    }

    state.autoShift = res;
    renderAutoShiftUndoVisibility();
    setAutoShiftDraftMsg('ok', '已復原。');
    await loadWeek();
  };

  /* ============================================================
   * LINE 催繳提醒
   * ------------------------------------------------------------
   * 設定值（開關／星期／時段）存在 Script Properties，實際的排程是
   * Apps Script 的時間驅動觸發器。這個面板只是把它包成店長也能改的樣子，
   * 權限一樣由後端的 ADMIN_EMAILS 把關。
   * ========================================================== */

  const WEEKDAY_OPTIONS = [
    { v: 1, label: '星期一' }, { v: 2, label: '星期二' }, { v: 3, label: '星期三' },
    { v: 4, label: '星期四' }, { v: 5, label: '星期五' }, { v: 6, label: '星期六' },
    { v: 7, label: '星期日' },
  ];

  function fillRemindSelects() {
    $('remindWeekday').innerHTML = WEEKDAY_OPTIONS.map(function (o) {
      return `<option value="${o.v}">${o.label}</option>`;
    }).join('');
    let hours = '';
    for (let h = 0; h < 24; h++) hours += `<option value="${h}">${h} 時台</option>`;
    $('remindHour').innerHTML = hours;
  }

  function weekdayLabel(v) {
    const hit = WEEKDAY_OPTIONS.find(function (o) { return o.v === Number(v); });
    return hit ? hit.label : '—';
  }

  function setRemindMsg(kind, text) {
    const el = $('remindMsg');
    el.className = 'remind-msg' + (kind ? ' ' + kind : '');
    el.textContent = text || '';
  }

  function remindBusy(busy) {
    ['remindSave', 'remindTestBtn'].forEach(function (id) { $(id).disabled = busy; });
  }

  async function loadReminder() {
    fillRemindSelects();

    if (isDemoMode) {
      renderReminder({
        config: { enabled: false, weekday: 5, hour: 12 },
        line: { tokenSet: false, targetSet: false, webhookKeySet: false, webhookUrl: '', linkedCount: 0 },
        // 「可提醒」「無法提醒」が両方出るようにしておく（UIの確認用）
        remindable: [{ name: '李小華', remindable: true }, { name: '王小明', remindable: false }],
        preview: { ok: true, count: 2, dates: state.days.map(ymd), targets: [
          { name: '李小華', missing: 7 }, { name: '王小明', missing: 2 },
        ] },
      });
      remindBusy(true);
      setRemindMsg('warn', '示範模式：設定不會真的儲存。');
      return;
    }

    const res = await Auth.get('getReminderConfig');
    if (!res.ok) {
      // 後端がまだ古い（この機能を貼っていない）ときは責めずに案内だけ出す
      $('remindStatus').textContent = '尚未啟用';
      $('remindPreview').innerHTML = '';
      $('remindSetup').innerHTML = res.error === 'unknown action'
        ? '後端（Apps Script）還沒更新到含有這個功能的版本。請把 <code>apps-script/Code.gs</code> 重新貼上，並「部署 &gt; 管理部署作業」建立新版本。'
        : '無法讀取提醒設定：' + Auth.describeError(res.error);
      remindBusy(true);
      renderNotify(null);
      return;
    }
    renderReminder(res);
  }

  function renderReminder(res) {
    const cfg = res.config || {};
    const line = res.line || {};

    $('remindEnabled').checked = !!cfg.enabled;
    $('remindWeekday').value = String(cfg.weekday || 5);
    $('remindHour').value = String(cfg.hour == null ? 12 : cfg.hour);

    $('remindStatus').textContent = cfg.enabled
      ? `每${weekdayLabel(cfg.weekday)} ${cfg.hour} 時台`
      : '目前未啟用';

    renderRemindPreview(res.preview, res.remindable || []);
    renderRemindSetup(line, res);
    renderNotify(res.notify);
    remindBusy(false);
  }

  /** 現在の「未提出者」一覧（＝いま送ったら誰が名指しされるか） */
  function renderRemindPreview(preview, remindable) {
    const box = $('remindPreview');
    if (!preview) { box.innerHTML = ''; return; }

    if (!preview.ok && preview.error === 'no_month_sheet_for_next_week') {
      box.innerHTML = `<div class="remind-empty">下週所屬的月份分頁還沒建立，現在無法計算未提出名單。</div>`;
      return;
    }

    const range = preview.dates && preview.dates.length
      ? `${fmtMD(new Date(preview.dates[0] + 'T00:00:00'))}〜${fmtMD(new Date(preview.dates[preview.dates.length - 1] + 'T00:00:00'))}`
      : '下週';

    if (!preview.targets || !preview.targets.length) {
      box.innerHTML = `<div class="remind-empty">${range} 全員都填完了，這週不會發出提醒。</div>`;
      return;
    }

    const canRemind = {};
    remindable.forEach(function (m) { canRemind[m.name] = m.remindable; });

    // 個別 DM になったので、行ごとにチェックボックスを置く。
    // 「立刻試送」はここで選んだ人にだけ送る（全員に迷惑をかけないため）。
    box.innerHTML = `<div class="remind-preview-head">${range} 尚未填完：${preview.targets.length} 人</div>` +
      preview.targets.map(function (t) {
        const ok = canRemind[t.name];
        return `<label class="remind-row${ok ? '' : ' off'}">
          <input type="checkbox" class="rr-pick" value="${t.name}"${ok ? '' : ' disabled'}>
          <span class="rr-name">${t.name}</span>
          <span class="rr-missing">還有 ${t.missing} 天沒填</span>
          <span class="rr-mention${ok ? ' on' : ''}">${ok ? '可提醒' : '無法提醒'}</span>
        </label>`;
      }).join('') +
      (preview.targets.some(function (t) { return !canRemind[t.name]; })
        ? `<div class="remind-empty">「無法提醒」的人還沒用 LINE 開過排班頁，
            系統不知道要傳給誰。請另外用口頭或群組告知他們開一次。</div>`
        : '');
  }

  /** 試送で選ばれている姓名 */
  function pickedForTest() {
    return [...document.querySelectorAll('#remindPreview .rr-pick:checked')]
      .map(function (el) { return el.value; });
  }

  /** LINE 側のセットアップがどこまで済んでいるかを出す */
  function renderRemindSetup(line, res) {
    // 提醒が個別 DM になったので、必須はトークンだけ。
    // 群組と Webhook は「綁定」指令と群組 ID の記録のために残っている。
    const required = [['Channel access token', line.tokenSet]];
    const done = required.every(function (r) { return r[1]; });
    const rows = required.concat([
      ['LIFF（員工從 LINE 開班表）', !!line.loginReady],
      ['提醒的 LINE 群組（綁定指令用）', line.targetSet],
      ['Webhook 密鑰', line.webhookKeySet],
    ]);

    let html = rows.map(function (r) {
      return `<div class="setup-row"><span>${r[0]}</span><b class="${r[1] ? 'ok' : 'ng'}">${r[1] ? '已設定' : '未設定'}</b></div>`;
    }).join('');

    if (line.webhookUrl) {
      html += `<div class="setup-hint">Webhook URL：<code class="wrap">${line.webhookUrl}</code></div>`;
    }
    // WEBAPP_URL の形が違うと空で返る。LINE Login が 400 になる原因なので明示する
    html += line.callbackUrl
      ? `<div class="setup-hint">LINE Login 的 callback URL：<code class="wrap">${line.callbackUrl}</code></div>`
      : `<div class="setup-hint is-warn"><span class="i i-alert" aria-hidden="true"></span>Script Properties 的
          <code>WEBAPP_URL</code> 是空的或格式不對，LINE Login 會失敗。
          要填 <code>script.google.com/macros/s/…/exec</code>
          （不是在瀏覽器打開後網址列上的 googleusercontent 網址）。</div>`;
    if (!done) {
      html += `<div class="setup-hint">設定步驟見 <code>docs/LINE-REMINDER.md</code>。Channel access token 設好之後才能打開自動提醒。</div>`;
    } else {
      html += `<div class="setup-hint">
        提醒是一對一私訊，所以沒用過 LIFF 的人收不到（名單上會標「無法提醒」）。目前已連結 ${line.linkedCount || 0} 人。<br>
        ${line.loginReady
          ? '請員工從 LINE 的選單開一次排班頁，開過就會自動連結。'
          : '設定 LINE Login 之後，員工就能在員工頁自己按一顆按鈕完成連結；' +
            '在那之前只能請他們在群組裡傳「綁定 你的姓名」。'}
      </div>`;
    }
    if (res && res.lastSent) {
      html += `<div class="setup-hint">上次送出：${new Date(res.lastSent).toLocaleString()}</div>`;
    }
    $('remindSetup').innerHTML = html;
  }

  $('remindSave').onclick = async function () {
    remindBusy(true);
    setRemindMsg('', '儲存中…');
    const res = await Auth.post({
      action: 'setReminderConfig',
      enabled: $('remindEnabled').checked,
      weekday: Number($('remindWeekday').value),
      hour: Number($('remindHour').value),
    });
    remindBusy(false);

    if (!res.ok) {
      setRemindMsg('error', Auth.describeError(res.error));
      return;
    }
    const cfg = res.config || {};
    $('remindStatus').textContent = cfg.enabled
      ? `每${weekdayLabel(cfg.weekday)} ${cfg.hour} 時台`
      : '目前未啟用';
    setRemindMsg('ok', cfg.enabled
      ? `已設定：每${weekdayLabel(cfg.weekday)} ${cfg.hour} 時台自動提醒`
      : '已關閉自動提醒');
  };

  $('remindTestBtn').onclick = async function () {
    // 試送で全員に本物の催促が飛ぶと迷惑なので、勾選した人だけに送る
    const names = pickedForTest();
    if (!names.length) {
      setRemindMsg('warn', '請先在上面的名單勾選 1～2 位當作試送對象。');
      return;
    }
    if (!confirm(`現在就傳提醒給這 ${names.length} 位：\n\n${names.join('\n')}\n\n` +
      '這是真的私訊，不是預覽。要繼續嗎？')) return;

    remindBusy(true);
    setRemindMsg('', '傳送中…');
    const res = await Auth.post({ action: 'sendReminderTest', names: names });
    remindBusy(false);

    if (!res.ok) {
      setRemindMsg('error', '傳送失敗：' + Auth.describeError(res.error) +
        (res.detail ? `（${res.detail}）` : ''));
      return;
    }
    if (res.skipped === 'all_submitted') {
      setRemindMsg('ok', '全員都填完了，所以沒有送出訊息。');
    } else {
      // push は「友だちでない相手」にも 200 を返すので、届いたことは保証できない
      setRemindMsg('ok',
        `已傳給 ${(res.sentTo || []).length} 位：${(res.sentTo || []).join('、')}。` +
        `請向對方確認真的有收到 —— 沒加官方帳號好友的話，LINE 不會報錯但訊息不會出現。`);
    }
    await loadReminder();
  };

  /* ============================================================
   * 提交通知（員工が送出したら店主の個人 LINE に届く）
   * ------------------------------------------------------------
   * 宛先は LINE Login で取った店主自身の userId。班表の姓名とは無関係
   * なので、員工の連結とは別枠（Script Properties）で持っている。
   * ========================================================== */

  function setNotifyMsg(kind, text) {
    const el = $('notifyMsg');
    el.className = 'remind-msg' + (kind ? ' ' + kind : '');
    el.textContent = text || '';
  }

  function renderNotify(notify) {
    const linked = !!(notify && notify.linked);

    $('notifyStatus').textContent = linked ? '已開啟' : '未設定';
    $('notifyState').textContent = linked ? '已連結，會通知到你的 LINE' : '尚未連結';
    $('notifyDesc').textContent = linked && notify.email
      ? `目前的收件帳號：${notify.email}`
      : '員工按下「送出班表」時，用官方帳號通知你的個人 LINE。';
    $('notifyBadge').className = 'line-badge' + (linked ? ' on' : '');
    $('notifyLinkBtn').style.display = linked ? 'none' : 'block';
    $('notifyActions').style.display = linked ? 'flex' : 'none';
  }

  $('notifyLinkBtn').onclick = async function () {
    if (isDemoMode) { setNotifyMsg('warn', '示範模式無法連結 LINE。'); return; }

    const btn = $('notifyLinkBtn');
    btn.disabled = true;
    btn.textContent = '準備中…';
    setNotifyMsg('', '');

    const res = await Auth.get('startLineLink', { kind: 'admin' });
    if (!res.ok) {
      btn.disabled = false;
      btn.textContent = '連結我的 LINE';
      setNotifyMsg('error', Auth.describeError(res.error));
      return;
    }
    location.href = res.url;
  };

  $('notifyTestBtn').onclick = async function () {
    if (isDemoMode) return;
    $('notifyTestBtn').disabled = true;
    setNotifyMsg('', '傳送中…');

    const res = await Auth.post({ action: 'testAdminNotify' });
    $('notifyTestBtn').disabled = false;

    if (!res.ok) {
      setNotifyMsg('error', Auth.describeError(res.error) +
        (res.detail ? `（${res.detail}）` : ''));
      return;
    }
    // push は「友だちでない相手」にも 200 を返してしまうので、
    // 送れたことではなく「実際に届いたか」を本人に確かめてもらう
    setNotifyMsg('ok', '已送出。請打開 LINE 確認有沒有收到；沒收到的話代表還沒加這個官方帳號為好友。');
  };

  $('notifyUnlinkBtn').onclick = async function () {
    if (isDemoMode) return;
    if (!confirm('解除後就不會再收到員工送出排班的通知。要解除嗎？')) return;

    $('notifyUnlinkBtn').disabled = true;
    const res = await Auth.post({ action: 'unlinkAdminNotify' });
    $('notifyUnlinkBtn').disabled = false;

    if (!res.ok) { setNotifyMsg('error', Auth.describeError(res.error)); return; }
    renderNotify({ linked: false });
    setNotifyMsg('ok', '已解除。');
  };

  /* ---------------- init ---------------- */
  await boot();
})();
