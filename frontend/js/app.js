/**
 * Ming Ramen Bar 排班意願申請 - 前端主邏輯（員工頁）
 * 依賴載入順序：config.js -> demo-data.js -> auth.js -> app.js
 *
 * 身分一律來自後端 whoami（Google ID Token 驗證後反查），
 * 前端不再讓使用者自己選姓名；班表畫面會拿到「自己 + 全體同事」當週的班別
 * （與自己重疊的那幾位另外標色，不是篩選條件）。
 */
(async function () {
  const DOW_ZH = ['日', '一', '二', '三', '四', '五', '六'];

  // preset shift templates. end:null means "use that day's closing bound"
  const PRESET_DEFS = [
    { key: 'morning', name: '早班', start: '10:30', end: '15:30' },
    { key: 'midlate', name: '下午晚班', start: '15:30', end: null },
    { key: 'late', name: '晚班', start: '17:30', end: null },
    { key: 'full', name: '全班', start: '10:30', end: null },
  ];

  const state = {
    me: null,        // {name, role, email}
    days: [],        // 7 Date objects: next week's Mon..Sun
    requests: {},    // "YYYY-MM-DD" -> {off, text, raw}  (= server-confirmed state)
    overlaps: {},    // "YYYY-MM-DD" -> [{name, role, text}]  (= 與自己重疊的同事，標色用)
    all: {},         // "YYYY-MM-DD" -> [{name, role, text}]  (= 同事全員當天的班別)
    roster: [],      // [{name, role}]  (= 同事名單，矩陣的行)
    weekErrors: {},  // "YYYY-MM-DD" -> error code
    month: null,     // {hours, days, offDays, month, note, availableMonths}
    ranking: null,   // {rows, myRank, myExcludedReason, staffCount, totalHours, throughDay, note}（本月時數排名。正職・支援除外）
    monthChoice: null,   // 左のプルダウンで見ている月 'YYYY-MM'
    monthStale: null,    // 後端が月指定に未対応だったとき、頼んだ月
    weekChoice: 'next',  // 右のプルダウン。'next' かその週の月曜 'YYYY-MM-DD'
    weekStats: {},       // weekChoice -> {hours, days, offDays}（取得済みの週）
    openDate: null,
    saving: false,
    signingIn: false,  // 登入流程進行中（避免重複觸發）
    isAdmin: false,    // 管理員兼員工（店長）のとき true
    canOpenAdmin: false,  // LIFF 版で管理頁への導線を出すか（権限ではない）
    thisDays: [],      // 7 Date objects: this week's Mon..Sun
    confirmed: null,   // {roster, data:{date:{name:{status,text}}}}  本週の確定シフト（色付きセルのみ）
    confirmedError: '',
    preload: null,     // bootstrap で 1 回にまとめて届いた週/月のデータ
    paySim: null,      // getPaySim の応答（§5 の形。eligible:false なら対象外）
    paySimMonth: null, // 06 のプルダウンで見ている月 'YYYY-MM'
  };

  /* ---------------- date helpers ---------------- */

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const dow = today.getDay(); // 0=Sun..6=Sat
  const diffFromMonday = dow === 0 ? 6 : dow - 1; // days since this week's Monday
  const thisMonday = new Date(today);
  thisMonday.setDate(today.getDate() - diffFromMonday);
  const nextMonday = new Date(thisMonday);
  nextMonday.setDate(thisMonday.getDate() + 7);
  for (let i = 0; i < 7; i++) {
    const d = new Date(nextMonday);
    d.setDate(nextMonday.getDate() + i);
    state.days.push(d);
    const t = new Date(thisMonday);
    t.setDate(thisMonday.getDate() + i);
    state.thisDays.push(t);
  }

  function pad(n) { return n < 10 ? '0' + n : '' + n; }
  function ymd(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
  // 金・土だけ 22:00 閉店、ほかの曜日は 21:30（店長の指定）。Friday=5 / Saturday=6。
  // 変えるときは apps-script/AutoShift.gs の autoShiftDayMax_ も一緒に直すこと
  // （套用の検証がこちらと食い違うと、画面で選べる時刻が後端で弾かれる）。
  function dayMax(d) { const w = d.getDay(); return (w === 5 || w === 6) ? '22:00' : '21:30'; }
  function toMin(str) { const [h, m] = str.split(':').map(Number); return h * 60 + m; }
  function toStr(min) { const h = Math.floor(min / 60), m = min % 60; return pad(h) + ':' + pad(m); }
  function fmtMD(d) { return `${d.getMonth() + 1}/${d.getDate()}`; }
  /**
   * 試算表から来た文字をそのまま innerHTML に差し込まないための逃がし。
   * セルの中身は時刻に読めなければ原文のまま届く仕様なので（「公休」など）、
   * 誰かが班別の欄にタグを書けたら他の同事の画面で動いてしまう。
   */
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function timeOptions(maxStr) {
    const arr = []; const max = toMin(maxStr);
    for (let t = toMin('10:30'); t <= max; t += 30) arr.push(toStr(t));
    return arr;
  }
  function mapRoleCls(role) {
    role = role || '';
    if (role.includes('經理') || role.includes('正職')) return 'mgr';
    if (role.includes('組長')) return 'chief';
    if (role.includes('支援')) return 'support';
    return 'pt';
  }
  function parseServerValue(raw) {
    if (!raw) return null;
    const t = String(raw).trim();
    if (!t) return null;
    if (t.startsWith('排休')) return { off: true, text: '排休', raw: 'off' };
    const times = t.match(/\d{1,2}:\d{2}/g);
    if (times && times.length >= 2) {
      const s = times[0], e = times[1];
      return { off: false, text: `${s}–${e}`, raw: `${s}-${e}` };
    }
    return null;
  }
  function rangesOverlap(a, b) { return a[0] < b[1] && b[0] < a[1]; }
  function parseRange(v) {
    if (!v || v === 'off') return null;
    const [s, e] = v.split('-');
    return [toMin(s), toMin(e)];
  }

  /* ---------------- dom shortcuts ---------------- */

  const $ = function (id) { return document.getElementById(id); };
  const authGate = $('authGate');
  const bindGate = $('bindGate');
  const adminGate = $('adminGate');
  const chooseGate = $('chooseGate');
  const appMain = $('appMain');
  const submitBar = $('submitBar');
  const syncBanner = $('syncBanner');
  const tabBtnShift = $('tabBtnShift');
  const tabBtnPay = $('tabBtnPay');
  const tabShift = $('tabShift');
  const tabPay = $('tabPay');
  let activeTab = 'shift';   // 排班 / 薪資模擬タブのどちらを見ているか

  /**
   * 入口は 2 つある：
   *   'google' … index.html（Google 登入）
   *   'liff'   … liff-shift.html（LINE のリッチメニューから開く）
   * 班表まわりのロジックは共通なので、違うのは「誰であるかの確かめ方」と
   * 「どのゲート画面を持っているか」だけ。LIFF 版は Google 用のゲートを
   * 持たないので、DOM を触るところは要素が無くても落ちないようにしてある。
   */
  const AUTH_MODE = (window.APP_AUTH_MODE === 'liff') ? 'liff' : 'google';

  /** 要素が無いページでは何もしない onclick 登録 */
  function onClick(id, fn) {
    const el = $(id);
    if (el) el.onclick = fn;
  }

  /** 要素が無いページでは何もしない onchange 登録 */
  function onChange(id, fn) {
    const el = $(id);
    if (el) el.onchange = fn;
  }

  function showOnly(el) {
    [authGate, bindGate, adminGate, chooseGate, appMain].forEach(function (node) {
      if (node) node.style.display = node === el ? 'block' : 'none';
    });
    updateSubmitBar();
  }

  /**
   * 「送出班表」バーは appMain を見ていて、かつ `排班` タブのときだけ出す。
   * showOnly() とタブ切替の両方から呼ぶので、判定をここに1か所に集めてある。
   */
  function updateSubmitBar() {
    if (!submitBar) return;
    const onAppMain = !!(appMain && appMain.style.display === 'block');
    submitBar.style.display = (onAppMain && activeTab === 'shift') ? 'flex' : 'none';
  }

  /** `排班` / `薪資模擬` タブの切替。對象外の人は薪資模擬タブ自体が出ない（updatePayTabVisibility）。 */
  function switchTab(tab) {
    activeTab = tab;
    if (tabShift) tabShift.hidden = tab !== 'shift';
    if (tabPay) tabPay.hidden = tab !== 'pay';
    if (tabBtnShift) tabBtnShift.classList.toggle('is-on', tab === 'shift');
    if (tabBtnPay) tabBtnPay.classList.toggle('is-on', tab === 'pay');
    updateSubmitBar();
  }

  onClick('tabBtnShift', function () { switchTab('shift'); });
  onClick('tabBtnPay', function () { switchTab('pay'); });

  /** eligible:true を受け取って初めて薪資模擬タブのボタンを出す（既定で hidden）。 */
  function updatePayTabVisibility() {
    if (!tabBtnPay) return;
    const eligible = !!(state.paySim && state.paySim.eligible);
    tabBtnPay.hidden = !eligible;
    if (!eligible && activeTab === 'pay') switchTab('shift');
  }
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
    syncBanner.onclick = function () { hideBanner(); retryFn(); };
  }

  /* ============================================================
   * 登入流程
   * ========================================================== */

  async function boot() {
    if (isDemoMode) {
      const badge = $('demoBadge');
      if (badge) badge.style.display = 'inline-block';
      showBanner('warn', '尚未設定後端／Google 登入，目前為示範模式');
      state.me = { name: DEMO_ME.name, role: DEMO_ME.role, email: DEMO_ME.email };
      await enterApp();
      return;
    }

    if (AUTH_MODE === 'liff') return bootLiff();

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
   * LIFF（LINE アプリ内）での起動。
   * リッチメニューから開くと LINE 側で既にログイン済みなので、
   * 利用者は何も押さない。id_token をそのまま API に載せるだけ。
   */
  async function bootLiff() {
    if (!window.liff) {
      showBanner('error', 'LIFF 元件載入失敗，請關掉這個畫面重新從 LINE 進入。');
      return;
    }
    if (typeof isLiffConfigured === 'undefined' || !isLiffConfigured) {
      showBanner('error', '尚未設定 LIFF ID，請聯絡店長。');
      return;
    }

    showBanner('ok', '確認身分中…');
    try {
      await liff.init({ liffId: CONFIG.LIFF_ID });
    } catch (err) {
      showRetryBanner('LIFF 初始化失敗：' + ((err && err.message) || err), bootLiff);
      return;
    }

    // 一般のブラウザで開かれた場合はここで LINE のログイン画面へ飛ぶ。
    // LINE アプリ内なら isLoggedIn() は最初から true。
    if (!liff.isLoggedIn()) {
      liff.login({ redirectUri: location.href });
      return;
    }

    const idToken = liff.getIDToken();
    if (!idToken) {
      showRetryBanner('取不到 LINE 的登入憑證，請再試一次。', bootLiff);
      return;
    }
    Auth.useLineToken(idToken);

    // LINE の id_token が切れたら、やり直す先は GSI ではなく liff.login()
    Auth.onAuthLost = function () {
      try { liff.login({ redirectUri: location.href }); } catch (err) { location.reload(); }
    };

    await routeByProfile();
  }

  /**
   * 登入處理中就把登入按鈕換成「處理中」。
   * Apps Script 第一次被叫醒要好幾秒，按鈕若一直留著，使用者會以為
   * 沒反應而再按一次 —— 那就是「要登入兩次」的來源。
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
    try {
      await routeByProfile();
    } finally {
      state.signingIn = false;
    }
  }

  /**
   * 開いたときに要るもの（身分 / 週の班表 / 今月の累計）を 1 回でもらう。
   *
   * `/exec` は 1 往復 1〜2 秒かかる（リダイレクトを挟むプラットフォームの都合。
   * 処理内容とは関係なく発生する）。以前は 3 回叩いていたので、待ち時間の
   * ほとんどが往復そのものだった。
   *
   * 前端は push した瞬間に本番へ出るが、後端は手で貼り直すまで古いままなので、
   * bootstrap を知らない後端に当たったら従来の whoami に落とす。
   */
  async function fetchBootstrap() {
    const res = await Auth.get('bootstrap', {
      dates: state.days.map(ymd).join(','),
      thisDates: state.thisDays.map(ymd).join(','),
    });
    if (res.ok) {
      Auth.setProfile(res.who);
      return res;
    }
    if (res.error === 'unknown action') {
      return { ok: true, who: await Auth.whoami(), legacy: true };
    }
    // 憑證切れなどは whoami でも同じように失敗する。そのまま扱わせる。
    return { ok: false, who: res };
  }

  async function routeByProfile() {
    showBanner('ok', '登入成功，讀取資料中…');
    const boot = await fetchBootstrap();
    const who = boot.who;
    // 1 回で届いたぶんは enterApp で再取得しない
    state.preload = boot.legacy ? null : { week: boot.week, month: boot.month, confirmed: boot.confirmed, ranking: boot.ranking, paySim: boot.paySim };
    setAuthBusy(false);
    if (!who.ok) {
      // LIFF 版には戻る先のログイン画面が無いので、バナーで再試行させる
      if (AUTH_MODE === 'liff') {
        showRetryBanner(Auth.describeError(who.error), routeByProfile);
        return;
      }
      showOnly(authGate);
      $('authError').textContent = Auth.describeError(who.error);
      hideBanner();
      return;
    }

    // 名單に載っていない「純管理員」だけ管理頁へ誘導する。
    // 店長のように員工でもある場合は、そのまま員工頁で自分の班を出す。
    if (who.role === 'admin') {
      hideBanner();
      $('adminEmail').textContent = who.email;
      showOnly(adminGate);
      return;
    }
    if (who.role === 'unregistered') {
      hideBanner();
      // LIFF 経由は Email が無い（身分は LINE の userId）ので、その行は出さない
      const bindEmail = $('bindEmail');
      if (bindEmail) bindEmail.textContent = who.email || '';
      resetBindForm();
      showOnly(bindGate);
      return;
    }

    state.me = { name: who.name, role: who.roleTitle || '', email: who.email };
    // 後端が古く isAdmin を返さない場合も考慮（その場合 role==='admin' で来る）
    state.isAdmin = !!(who.isAdmin || who.role === 'admin');
    // LINE 連携（後端が対応していなければ両方 undefined → 導線を出さない）
    state.lineLoginReady = !!who.lineLoginReady;
    state.lineLinked = !!who.lineLinked;
    // LIFF 経由は管理員にならない代わりに、名簿の Email が ADMIN_EMAILS に
    // ある人だけ「管理頁への導線を出してよい」と後端が教えてくれる。
    // 権限ではないので、これで何かが許可されるわけではない。
    state.canOpenAdmin = !!who.canOpenAdmin;

    // 管理員兼員工なら、どちらの畫面に入るかを選んでもらう
    if (state.isAdmin || state.canOpenAdmin) {
      hideBanner();
      $('chooseName').textContent = `${state.me.name}${state.me.role ? '（' + state.me.role + '）' : ''}`;
      showOnly(chooseGate);
      return;
    }

    await enterApp();
  }

  onClick('chooseStaff', function () { enterApp(); });
  onClick('chooseSignOut', function () { Auth.signOut(); location.reload(); });

  /**
   * 管理頁は Google ログインが要る。LINE アプリの内蔵ブラウザでは
   * Google の同意画面が動かず真っ白になるので、必ず外部ブラウザで開く。
   * （index.html 版はただのリンクなので、ここは LIFF のときだけ効く）
   */
  function openAdminPage() {
    const url = new URL('admin.html', location.href).href;
    if (AUTH_MODE === 'liff' && window.liff && liff.openWindow) {
      liff.openWindow({ url: url, external: true });
      return;
    }
    location.href = url;
  }

  onClick('chooseAdmin', function () { openAdminPage(); });
  if (AUTH_MODE === 'liff') {
    onClick('toAdminLink', function (e) {
      if (e && e.preventDefault) e.preventDefault();
      openAdminPage();
    });
  }

  /* ---------------- 首次登入：綁定姓名 ---------------- */

  const bindName = $('bindName');
  const bindCode = $('bindCode');
  const bindBtn = $('bindBtn');

  /**
   * 姓名の候補は後端から来ない。この API は誰でも叩けるので、従業員の
   * 実名を一覧で返さないようにした（2026-10-18）。本人には班表どおりの
   * 姓名を打ってもらい、綁定碼で本人確認する。
   */
  function resetBindForm() {
    bindName.value = '';
    bindCode.value = '';
    bindBtn.disabled = true;
    $('bindError').textContent = '';
  }

  function syncBindBtn() {
    bindBtn.disabled = !(bindName.value.trim() && bindCode.value.trim());
  }

  bindName.oninput = syncBindBtn;
  bindCode.oninput = syncBindBtn;

  bindBtn.onclick = async function () {
    if (bindBtn.disabled) return;
    const name = bindName.value.trim();
    const code = bindCode.value.trim();
    if (!name || !code) return;

    bindBtn.disabled = true;
    bindBtn.textContent = '綁定中…';
    $('bindError').textContent = '';

    const res = await Auth.post({ action: 'linkAccount', name: name, code: code });

    bindBtn.textContent = '確認綁定';
    if (!res.ok) {
      bindBtn.disabled = false;
      // 綁定碼を間違えたときだけ、残り回数も添える
      const left = (typeof res.attemptsLeft === 'number' && res.attemptsLeft > 0)
        ? `（還可以試 ${res.attemptsLeft} 次）`
        : '';
      $('bindError').textContent = Auth.describeError(res.error) + left;
      return;
    }
    state.me = {
      name: res.name,
      role: res.roleTitle || '',
      email: (Auth.profile && Auth.profile.email) || '',
    };

    // 綁定直後の身分は「未綁定」のままなので取り直す。ついでに班表も
    // 同じ 1 回で受け取って、続く enterApp での往復を省く。
    const boot = await fetchBootstrap();
    if (boot.ok && boot.who.ok) {
      state.lineLoginReady = !!boot.who.lineLoginReady;
      state.lineLinked = !!boot.who.lineLinked;
      state.canOpenAdmin = !!boot.who.canOpenAdmin;
      state.preload = boot.legacy ? null : { week: boot.week, month: boot.month, confirmed: boot.confirmed, ranking: boot.ranking, paySim: boot.paySim };
    }

    await enterApp();
  };

  onClick('bindSignOut', function () { Auth.signOut(); location.reload(); });
  onClick('adminSignOut', function () { Auth.signOut(); location.reload(); });
  onClick('signOutBtn', function () { Auth.signOut(); location.reload(); });

  /* ============================================================
   * 主畫面
   * ========================================================== */

  async function enterApp() {
    $('meName').textContent = state.me.name;
    $('meEmail').textContent = state.me.email || '';
    const roleChip = $('roleChip');
    if (state.me.role) {
      roleChip.style.display = 'inline-block';
      roleChip.className = `role-chip role ${mapRoleCls(state.me.role)}`;
      roleChip.textContent = state.me.role;
    } else {
      roleChip.style.display = 'none';
    }

    const adminLinkRow = $('adminLinkRow');
    if (adminLinkRow) {
      adminLinkRow.style.display = (state.isAdmin || state.canOpenAdmin) ? 'block' : 'none';
    }
    renderLineRow();

    $('weekNote').innerHTML =
      `開放申請下週班表：<b>${fmtMD(state.days[0])}（一）〜 ${fmtMD(state.days[6])}（日）</b>`;

    showOnly(appMain);

    // 週のプルダウンは日付だけで作れるので、通信を待たずに出しておく
    fillWeekSelect();
    fillMonthSelect();

    // 先把骨架畫出來再去要資料。Apps Script 冷啟動要好幾秒，
    // 等資料回來才第一次 render 的話，那幾秒畫面幾乎是空白的。
    renderAll();

    // bootstrap で既に届いているなら、ここでの往復は要らない
    const pre = state.preload;
    state.preload = null;
    if (pre && pre.confirmed) applyConfirmed(pre.confirmed);
    else loadConfirmed();
    if (pre && pre.ranking && pre.ranking.ok) applyRanking(pre.ranking);
    else loadRanking();
    if (pre && pre.paySim && pre.paySim.ok) applyPaySim(pre.paySim);
    else loadPaySim();

    if (pre && pre.week) {
      applyWeek(pre.week);
      renderAll();
      if (pre.month && pre.month.ok) applyMonth(pre.month);
      return;
    }

    showBanner('ok', '讀取班表中…');
    await loadWeek();
    renderAll();
    loadMonthHours();
  }

  /* ---------------- LINE 連結 ----------------
   * userId は LINE Login（同じ provider の LINE Login チャネル）から取る。
   * 自分の姓名は後端が Google ログインから割り出しているので、
   * LINE の表示名が班表の姓名と違っていても関係ない。
   */

  function renderLineRow() {
    const row = $('lineRow');
    // LIFF 版はそもそも LINE で入っているので、この導線自体を置いていない
    if (!row) return;
    if (!isDemoMode && !state.lineLoginReady) { row.style.display = 'none'; return; }
    row.style.display = 'block';

    const linked = !!state.lineLinked;
    $('lineStatus').textContent = linked ? '已連結 LINE' : '尚未連結 LINE';
    $('lineDesc').textContent = linked
      ? '忘記填班表時，群組的提醒訊息會直接 @ 你。'
      : '連結後，忘記填班表時 LINE 群組的提醒會直接 @ 你。';
    $('lineBadge').className = 'line-badge' + (linked ? ' on' : '');
    $('lineLinkBtn').style.display = linked ? 'none' : 'block';
    $('lineUnlinkBtn').style.display = linked ? 'inline-block' : 'none';
    $('lineError').textContent = '';
  }

  onClick('lineLinkBtn', async function () {
    if (isDemoMode) {
      $('lineError').textContent = '示範模式無法連結 LINE。';
      return;
    }
    const btn = $('lineLinkBtn');
    btn.disabled = true;
    btn.textContent = '準備中…';
    $('lineError').textContent = '';

    const res = await Auth.get('startLineLink');
    if (!res.ok) {
      btn.disabled = false;
      btn.textContent = '連結 LINE 帳號';
      $('lineError').textContent = Auth.describeError(res.error);
      return;
    }
    // LINE の同意画面へ。戻り先は後端（/exec）で、そこで結果ページが出る。
    location.href = res.url;
  });

  onClick('lineUnlinkBtn', async function () {
    if (isDemoMode) return;
    if (!confirm('解除連結後，提醒訊息就不會再 @ 你（但還是會列出你的姓名）。要解除嗎？')) return;

    const btn = $('lineUnlinkBtn');
    btn.disabled = true;
    const res = await Auth.post({ action: 'unlinkLine' });
    btn.disabled = false;

    if (!res.ok) {
      $('lineError').textContent = Auth.describeError(res.error);
      return;
    }
    state.lineLinked = false;
    renderLineRow();
  });

  /* ---------------- 套用上週的班表 ----------------
   * 毎週ほぼ同じ人には「先週と同じ」が一番速い。上週（＝いま進行中の週）
   * の自分の内容を、下週の**まだ空いている日**にだけ複製する。
   *
   * ・曜日は同じ位置同士で対応させる（土曜の遅い終業が平日にずれない）
   * ・すでに自分で入れた日は上書きしない
   * ・上週が空白だった日は飛ばす
   * ・確認ダイアログで中身を見せてから、その場で試算表に書き込む
   *   （このページは「押したものは保存される」で統一してある）
   */

  const lastWeekDays = state.days.map(function (d) {
    const x = new Date(d);
    x.setDate(d.getDate() - 7);
    return x;
  });

  /** getWeek は日付リストを受け取るので、上週の取得にそのまま流用できる */
  async function fetchLastWeek() {
    if (isDemoMode) {
      const mine = {};
      lastWeekDays.forEach(function (d, i) { mine[ymd(d)] = DEMO_LAST_WEEK[i] || ''; });
      return { ok: true, mine: mine };
    }
    return Auth.get('getWeek', { dates: lastWeekDays.map(ymd).join(',') });
  }

  /** 何日ぶんを、どう埋めるか。書き込む前に確認ダイアログで見せる */
  function planCopyFromLastWeek(mine) {
    const plan = [];
    state.days.forEach(function (d, i) {
      const key = ymd(d);
      if (state.requests[key]) return;                 // 既に入れた日は守る
      if (state.weekErrors[key]) return;               // 分頁が無い日は書けない
      const entry = parseServerValue(mine[ymd(lastWeekDays[i])]);
      if (!entry) return;                              // 上週が空白の日は飛ばす
      plan.push({ key: key, date: d, entry: entry });
    });
    return plan;
  }

  function copyPayload(key, entry) {
    if (entry.off) return { date: key, off: true };
    const parts = entry.raw.split('-');
    return { date: key, off: false, start: parts[0], end: parts[1] };
  }

  function setCopyBusy(busy, label) {
    const btn = $('copyLastWeekBtn');
    if (!btn) return;
    btn.disabled = busy;
    btn.innerHTML = busy
      ? esc(label || '處理中…')
      : '<span class="i i-repeat" aria-hidden="true"></span>套用上週的班表';
  }

  onClick('copyLastWeekBtn', async function () {
    if (state.saving) return;

    setCopyBusy(true, '讀取上週…');
    const res = await fetchLastWeek();
    if (!res.ok) {
      setCopyBusy(false);
      showBanner('error', '無法讀取上週班表：' + Auth.describeError(res.error));
      return;
    }

    const plan = planCopyFromLastWeek(res.mine || {});
    setCopyBusy(false);
    if (!plan.length) {
      showBanner('warn', '沒有可以套用的日子（上週是空的，或下週已經填好了）');
      setTimeout(hideBanner, 2800);
      return;
    }

    const preview = plan.map(function (p) {
      return '・' + fmtMD(p.date) + '（' + DOW_ZH[p.date.getDay()] + '） ' + p.entry.text;
    }).join('\n');
    if (!confirm('要照上週的內容填這 ' + plan.length + ' 天嗎？\n已經填好的日子不會被改掉。\n\n' + preview)) return;

    setCopyBusy(true, '套用中…');
    state.saving = true;
    let done = 0;
    let needRefresh = false;   // 1 日でも overlaps が返らなければ最後にまとめて取り直す
    for (let i = 0; i < plan.length; i++) {
      const p = plan[i];
      const result = await saveToServer(copyPayload(p.key, p.entry));
      if (result.ok && !applyDayOverlaps(p.key, result)) needRefresh = true;
      if (!result.ok) {
        state.saving = false;
        setCopyBusy(false);
        renderAll();
        alert('套用到一半失敗了（已完成 ' + done + ' 天）\n' + Auth.describeError(result.error));
        return;
      }
      state.requests[p.key] = p.entry;
      if (isDemoMode) {
        if (!state.demoWeek[p.key]) state.demoWeek[p.key] = {};
        state.demoWeek[p.key][state.me.name] =
          p.entry.off ? '排休\nday off' : p.entry.raw.replace('-', '\n');
      }
      done++;
    }
    state.saving = false;
    setCopyBusy(false);
    renderAll();
    // 保存のたびに重なりが返ってきていれば、取り直しは要らない
    if (needRefresh) refreshOverlaps();
    showBanner('ok', '已套用上週的 ' + done + ' 天，確認後請按「送出班表」');
    setTimeout(hideBanner, 3200);
  });

  /* ---------------- 本週班表（確定シフト・表示専用） ----------------
   * 試算表のセルに色（灰＝排休／黄・緑＝確定）が付いたものだけが届く。
   * 色なしの希望は後端が返さないので、ここでは出しようがない。
   * 色は後端が読むたびに判定するので、店長が色を直せば次の読み込みで変わる。
   */

  function applyConfirmed(res) {
    state.confirmed = res && res.ok ? res : null;
    state.confirmedError = '';
    renderThisWeek();
  }

  async function loadConfirmed() {
    if (isDemoMode) {
      const data = {};
      state.thisDays.forEach(function (d, i) {
        const key = ymd(d);
        data[key] = {};
        Object.keys(DEMO_PATTERNS).forEach(function (name) {
          const v = parseServerValue(DEMO_PATTERNS[name][i]);
          if (!v) return;
          data[key][name] = v.off ? { status: 'off', text: '休' } : { status: 'confirmed', text: v.text };
        });
      });
      state.confirmed = {
        ok: true,
        data: data,
        roster: DEMO_STAFF.map(function (p) { return { name: p.name, role: p.role }; }),
      };
      renderThisWeek();
      return;
    }
    const res = await Auth.get('getConfirmedWeek', { dates: state.thisDays.map(ymd).join(',') });
    if (res.ok) { applyConfirmed(res); return; }
    // 後端が未更新（貼り直し前）のときも、ここで静かに「読めない」と出すだけにする
    state.confirmed = null;
    state.confirmedError = Auth.describeError(res.error);
    renderThisWeek();
  }

  function renderThisWeek() {
    const table = $('thisWeekTable');
    const wrap = $('thisWeekWrap');
    const empty = $('thisWeekEmpty');
    $('thisWeekRange').textContent = `${fmtMD(state.thisDays[0])}（一）〜 ${fmtMD(state.thisDays[6])}（日）`;
    table.innerHTML = '';

    function showMessage(text) {
      wrap.style.display = 'none';
      empty.style.display = 'block';
      empty.textContent = text;
    }

    if (!state.confirmed) {
      showMessage(state.confirmedError ? '無法讀取本週班表：' + state.confirmedError : '讀取中…');
      return;
    }

    const data = state.confirmed.data || {};
    const keys = state.thisDays.map(ymd);
    const entryOf = function (name, key) { return (data[key] || {})[name] || null; };
    const hasAny = keys.some(function (k) { return Object.keys(data[k] || {}).length > 0; });
    if (!hasAny) {
      showMessage('本週的班表尚未確定');
      return;
    }
    wrap.style.display = '';
    empty.style.display = 'none';

    const todayKey = ymd(today);
    const head = document.createElement('tr');
    head.innerHTML = '<th class="name-col">員工</th>' + state.thisDays.map(function (d) {
      const w = d.getDay();
      const cls = [w === 6 ? 'sat' : (w === 0 ? 'sun' : ''), ymd(d) === todayKey ? 'today' : ''].join(' ').trim();
      return `<th class="${cls}">${fmtMD(d)}<br><span class="th-dow">${DOW_ZH[w]}</span></th>`;
    }).join('');
    table.appendChild(head);

    // 自分を先頭に。確定したセルが 1 つもない同事は行ごと出さない
    const myName = state.me.name;
    const rows = (state.confirmed.roster || []).filter(function (p) {
      return p.name === myName || keys.some(function (k) { return entryOf(p.name, k); });
    });
    rows.sort(function (a, b) { return (b.name === myName) - (a.name === myName); });

    rows.forEach(function (person) {
      const isMe = person.name === myName;
      const tr = document.createElement('tr');
      if (isMe) tr.className = 'me';
      let cells = `<td class="name-col">${esc(person.name)}${isMe ? '<span class="me-mark">你</span>' : ''}</td>`;
      keys.forEach(function (k) {
        const e = entryOf(person.name, k);
        const today_ = k === todayKey ? ' today' : '';
        if (!e) cells += `<td class="${today_.trim()}">　</td>`;
        else if (e.status === 'off') cells += `<td class="off-confirmed${today_}">休</td>`;
        else cells += `<td class="confirmed${today_}">${esc(e.text)}</td>`;
      });
      tr.innerHTML = cells;
      table.appendChild(tr);
    });
  }

  /* ---------------- 讀取本週資料 ---------------- */

  async function loadWeek() {
    if (isDemoMode) { loadWeekDemo(); return; }

    const res = await Auth.get('getWeek', { dates: state.days.map(ymd).join(',') });
    if (!res.ok) {
      showRetryBanner('無法讀取班表：' + Auth.describeError(res.error), async function () {
        await loadWeek();
        renderAll();
      });
      return;
    }

    applyWeek(res);
  }

  /**
   * getWeek の応答を state に写す。
   * bootstrap で先に届いた同じ形のデータも、ここを通して同じように扱う。
   */
  function applyWeek(res) {
    state.overlaps = res.overlaps || {};
    state.all = res.all || {};
    state.roster = res.roster || [];
    state.weekErrors = res.errors || {};
    state.requests = {};
    Object.keys(res.mine || {}).forEach(function (date) {
      const parsed = parseServerValue(res.mine[date]);
      if (parsed) state.requests[date] = parsed;
    });

    const missing = Object.keys(state.weekErrors);
    if (missing.length) {
      showBanner('warn', `${missing.length} 天所屬的月份分頁尚未建立，請聯絡店長`);
    } else {
      hideBanner();
    }
  }

  /** 示範模式：用 DEMO_PATTERNS 在前端模擬後端的「同事全員班別」 */
  function loadWeekDemo() {
    state.demoWeek = {};
    state.days.forEach(function (d, i) {
      const key = ymd(d);
      state.demoWeek[key] = {};
      Object.keys(DEMO_PATTERNS).forEach(function (name) {
        state.demoWeek[key][name] = DEMO_PATTERNS[name][i];
      });
    });
    state.roster = DEMO_STAFF.filter(function (p) { return p.name !== state.me.name; })
      .map(function (p) { return { name: p.name, role: p.role }; });
    recomputeDemoOverlaps();
  }

  function recomputeDemoOverlaps() {
    state.overlaps = {};
    state.all = {};
    state.days.forEach(function (d) {
      const key = ymd(d);
      const mine = state.requests[key];
      const myRange = (mine && !mine.off) ? parseRange(mine.raw) : null;

      const all = [];
      const matches = [];
      DEMO_STAFF.forEach(function (person) {
        if (person.name === state.me.name) return;
        const parsed = parseServerValue(state.demoWeek[key] && state.demoWeek[key][person.name]);
        all.push({ name: person.name, role: person.role, text: parsed ? parsed.text : '' });
        if (!myRange || !parsed || parsed.off) return;
        const other = parseRange(parsed.raw);
        if (other && rangesOverlap(myRange, other)) {
          matches.push({ name: person.name, role: person.role, text: parsed.text });
        }
      });
      state.all[key] = all;
      if (matches.length) state.overlaps[key] = matches;
    });
  }

  /** 存檔後在背景重新整理，讓同事班別跟著更新 */
  /**
   * 保存の応答に相乗りしてきた「その日の同事全員の班別」を反映する。
   *
   * 日ごとに独立なので、変えた日だけ差し替えれば足りる。
   * これで保存のたびの getWeek（もう 1 往復＝1〜2 秒）が要らなくなる。
   * 応答に all が無い＝後端がまだ古いので、false を返して
   * 従来どおり refreshOverlaps() に任せる。
   */
  function applyDayOverlaps(key, result) {
    if (!result || !Object.prototype.hasOwnProperty.call(result, 'all')) return false;
    state.all[key] = result.all || [];
    if (result.overlaps && result.overlaps.length) state.overlaps[key] = result.overlaps;
    else delete state.overlaps[key];
    return true;
  }

  async function refreshOverlaps() {
    if (isDemoMode) { recomputeDemoOverlaps(); renderAll(); return; }
    const res = await Auth.get('getWeek', { dates: state.days.map(ymd).join(',') });
    if (!res.ok) return;
    state.overlaps = res.overlaps || {};
    state.all = res.all || {};
    state.roster = res.roster || [];
    renderAll();
  }

  /* ---------------- 工時試算 ---------------- */

  function weekSubtotal() {
    let minutes = 0, days = 0, offDays = 0;
    state.days.forEach(function (d) {
      const r = state.requests[ymd(d)];
      if (!r) return;
      if (r.off) { offDays++; return; }
      const range = parseRange(r.raw);
      if (range && range[1] > range[0]) { minutes += range[1] - range[0]; days++; }
    });
    return { hours: Math.round((minutes / 60) * 10) / 10, days: days, offDays: offDays };
  }

  /* ----- 期間を選ぶプルダウン -----
   * 左（月）と右（週）で取り方が違う。
   * ・月 … 試算表を月ぶん読まないと出ないので、後端に集計してもらう
   * ・週 … 既存の getWeek が任意の日付リストを受けるので、それで
   *        自分の 7 日ぶんを取って前端で足す（後端の変更が要らない）
   * 下週だけは通信せず state.requests から計算する。編集した結果を
   * その場で反映したいので、保存済みの値を取り直す意味が無いため。
   */

  function fromYmd(s) {
    const p = String(s).split('-').map(Number);
    return new Date(p[0], p[1] - 1, p[2]);
  }

  /** 月曜の Date から、その週の 7 日ぶんを作る */
  function weekDaysFrom(monday) {
    const out = [];
    for (let i = 0; i < 7; i++) {
      const d = new Date(monday);
      d.setDate(monday.getDate() + i);
      out.push(d);
    }
    return out;
  }

  /** getWeek の mine から時数を足す（weekSubtotal と同じ数え方） */
  function subtotalFromMine(mine, days) {
    let minutes = 0, dayCount = 0, offDays = 0;
    days.forEach(function (d) {
      const parsed = parseServerValue((mine || {})[ymd(d)]);
      if (!parsed) return;
      if (parsed.off) { offDays++; return; }
      const range = parseRange(parsed.raw);
      if (range && range[1] > range[0]) { minutes += range[1] - range[0]; dayCount++; }
    });
    return { hours: Math.round((minutes / 60) * 10) / 10, days: dayCount, offDays: offDays };
  }

  /** 下週・本週＋過去 4 週。key は 'next' かその週の月曜 */
  function weekOptions() {
    const opts = [{ key: 'next', monday: state.days[0], label: '下週' }];
    for (let i = 0; i <= 4; i++) {
      const mon = new Date(thisMonday);
      mon.setDate(thisMonday.getDate() - i * 7);
      opts.push({ key: ymd(mon), monday: mon, label: i === 0 ? '本週' : (i === 1 ? '上週' : '') });
    }
    return opts;
  }

  /** 後端が availableMonths を返さない場合に使う、今月から遡る 6 か月 */
  function fallbackMonths() {
    const out = [];
    for (let i = 0; i <= 5; i++) {
      const d = new Date(today.getFullYear(), today.getMonth() - i, 1);
      out.push(`${d.getFullYear()}-${pad(d.getMonth() + 1)}`);
    }
    return out;
  }

  function monthLabel(key) {
    const parts = String(key).split('-').map(Number);
    return parts[0] === today.getFullYear() ? `${parts[1]} 月` : `${parts[0]}/${parts[1]}`;
  }

  function fillMonthSelect() {
    const sel = $('monthSelect');
    if (!sel) return;
    const fromServer = state.month && state.month.availableMonths;
    const list = (Array.isArray(fromServer) && fromServer.length)
      ? fromServer.slice() : fallbackMonths();
    const cur = state.monthChoice || list[0];
    if (list.indexOf(cur) === -1) list.push(cur);
    list.sort().reverse();   // 新しい月を上に
    sel.innerHTML = list.map(function (k) {
      return `<option value="${k}"${k === cur ? ' selected' : ''}>${monthLabel(k)}</option>`;
    }).join('');
  }

  function fillWeekSelect() {
    const sel = $('weekSelect');
    if (!sel) return;
    sel.innerHTML = weekOptions().map(function (o) {
      const days = weekDaysFrom(o.monday);
      const range = `${fmtMD(days[0])}–${fmtMD(days[6])}`;
      return `<option value="${o.key}"${o.key === state.weekChoice ? ' selected' : ''}>`
        + (o.label ? `${o.label} ${range}` : range) + '</option>';
    }).join('');
  }

  /** 示範模式用。月ごとに違う数字が出ればデモとしては足りる */
  function demoMonth(monthKey) {
    const cur = `${today.getFullYear()}-${pad(today.getMonth() + 1)}`;
    const key = monthKey || cur;
    const parts = key.split('-').map(Number);
    const isCur = key === cur;
    const minutes = isCur ? DEMO_MONTH_MINUTES : DEMO_MONTH_MINUTES + (parts[1] % 4) * 600 + 900;
    return {
      ok: true,
      month: key,
      hours: Math.round((minutes / 60) * 10) / 10,
      days: isCur ? DEMO_MONTH_DAYS : DEMO_MONTH_DAYS + (parts[1] % 3) + 2,
      offDays: 0,
      throughDay: isCur ? today.getDate() : new Date(parts[0], parts[1], 0).getDate(),
      availableMonths: fallbackMonths(),
    };
  }

  /**
   * 示範模式用の「本月時數排名」。DEMO_STAFF から正職・支援を除き、
   * DEMO_MONTH_MINUTES を基準に姓名ごとに決まった値を作る（毎回同じ結果）。
   * DEMO_ME は必ず DEMO_MONTH_MINUTES そのもの —— 04 のデモ数字と一致させるため。
   * 後端の isTipShareStaff_ と対象が食い違わないよう、フィルタ条件を合わせてある。
   */
  function demoRanking() {
    const rows = DEMO_STAFF
      .filter(function (s) { const role = String(s.role || ''); return !role.includes('正職') && !role.includes('支援'); })
      .map(function (s, i) {
        const minutes = (s.name === DEMO_ME.name)
          ? DEMO_MONTH_MINUTES
          : Math.max(0, DEMO_MONTH_MINUTES - i * 480 + (i % 3) * 90);
        return { name: s.name, role: s.role, minutes: minutes, days: Math.round(minutes / 240) };
      })
      .sort(function (a, b) { return b.minutes - a.minutes || (a.name < b.name ? -1 : 1); });

    let rank = 0, prevMinutes = null, totalMinutes = 0, myRank = null;
    const outRows = rows.map(function (r, i) {
      if (prevMinutes === null || r.minutes !== prevMinutes) { rank = i + 1; prevMinutes = r.minutes; }
      totalMinutes += r.minutes;
      const isMe = r.name === DEMO_ME.name;
      if (isMe) myRank = rank;
      return {
        name: r.name, role: r.role,
        hours: Math.round((r.minutes / 60) * 10) / 10,
        days: r.days, rank: rank, isMe: isMe,
      };
    });

    return {
      ok: true,
      month: `${today.getFullYear()}-${pad(today.getMonth() + 1)}`,
      isCurrentMonth: true,
      throughDay: today.getDate(),
      totalHours: Math.round((totalMinutes / 60) * 10) / 10,
      myRank: myRank,
      myExcludedReason: myRank === null ? 'fulltime_excluded' : null,
      staffCount: outRows.length,
      rows: outRows,
    };
  }

  async function loadMonthHours(monthKey) {
    if (isDemoMode) { applyMonth(demoMonth(monthKey), monthKey); return; }

    if (monthKey) $('monthHoursSub').textContent = '讀取中…';
    const res = await Auth.get('getMonthHours', monthKey ? { month: monthKey } : {});
    if (!res.ok) {
      $('monthHoursSub').textContent = Auth.describeError(res.error);
      return;
    }
    applyMonth(res, monthKey);
  }

  /**
   * getMonthHours の応答を state に写す（bootstrap ぶんも同じ形）。
   * asked と違う月が返ってきたら、後端がまだ month 引数を知らない版。
   * 貼り直す前でも壊れないよう、その旨だけ出して本月の数字を見せる。
   */
  function applyMonth(res, asked) {
    state.month = res;
    if (res.month) state.monthChoice = res.month;
    state.monthStale = (asked && res.month && res.month !== asked) ? asked : null;
    fillMonthSelect();
    renderHours();
  }

  async function loadRanking() {
    if (isDemoMode) { applyRanking(demoRanking()); return; }
    const noteEl = $('rankNote');
    if (noteEl) noteEl.textContent = '讀取中…';
    const res = await Auth.get('getMonthRanking', {});
    if (!res.ok) {
      if (noteEl) noteEl.textContent = Auth.describeError(res.error);
      return;
    }
    applyRanking(res);
  }

  function applyRanking(res) {
    state.ranking = res;
    renderRanking();
  }

  async function selectWeek(key) {
    state.weekChoice = key;
    if (key === 'next' || state.weekStats[key]) { renderHours(); return; }

    $('weekHours').textContent = '—';
    $('weekHoursSub').textContent = '讀取中…';
    const days = weekDaysFrom(fromYmd(key));

    if (isDemoMode) {
      const mine = {};
      days.forEach(function (d, i) { mine[ymd(d)] = DEMO_LAST_WEEK[i] || ''; });
      state.weekStats[key] = subtotalFromMine(mine, days);
      renderHours();
      return;
    }

    const res = await Auth.get('getWeek', { dates: days.map(ymd).join(',') });
    if (!res.ok) {
      // 選び直せば再試行できるので、ここでは出しっぱなしにしない
      if (state.weekChoice === key) $('weekHoursSub').textContent = Auth.describeError(res.error);
      return;
    }
    state.weekStats[key] = subtotalFromMine(res.mine, days);
    if (state.weekChoice === key) renderHours();
  }

  onChange('monthSelect', function (e) { loadMonthHours(e.target.value); });
  onChange('weekSelect', function (e) { selectWeek(e.target.value); });

  function renderHours() {
    // ---- 右：週 ----
    const wk = state.weekChoice === 'next'
      ? weekSubtotal()                    // 編集中の内容をそのまま映す
      : state.weekStats[state.weekChoice];
    if (!wk) {
      $('weekHours').textContent = '—';   // 取得中。sub は selectWeek が出している
    } else {
      $('weekHours').textContent = wk.hours;
      $('weekHoursSub').textContent = wk.days
        ? `上班 ${wk.days} 天${wk.offDays ? ` ・ 排休 ${wk.offDays} 天` : ''}`
        : (wk.offDays
            ? `全部排休 ${wk.offDays} 天`
            : (state.weekChoice === 'next' ? '尚未選擇' : '這週沒有班'));
    }

    // ---- 左：月 ----
    const m = state.month;
    if (!m) return;

    $('monthHours').textContent = m.hours;
    if (state.monthStale) {
      $('monthHoursSub').textContent = '後端尚未更新，暫時只能看本月';
    } else if (m.note === 'month_sheet_not_found') {
      $('monthHoursSub').textContent = '該月分頁尚未建立';
    } else if (m.note === 'staff_not_found_in_month_sheet') {
      $('monthHoursSub').textContent = '該月分頁找不到你的姓名';
    } else {
      $('monthHoursSub').textContent =
        `1 日〜${m.throughDay} 日 ・ 上班 ${m.days} 天${m.offDays ? ` ・ 排休 ${m.offDays} 天` : ''}`;
    }
  }

  /**
   * 本月時數排名（05）。姓名・職稱は試算表由来の文字なので必ず esc() を通す
   * （本週班表の経路で同じ事故が起きたのを塞いだのが直近のコミット e8d60c2。
   * 名簿の姓名も同じ経路なので、新規に組む HTML はここで同じく逃がす）。
   */
  function renderRanking() {
    const listEl = $('rankList');
    const subEl = $('rankSub');
    const noteEl = $('rankNote');
    if (!listEl || !subEl || !noteEl) return;
    const r = state.ranking;
    if (!r) return;

    if (r.note === 'month_sheet_not_found') {
      listEl.innerHTML = '';
      subEl.textContent = '';
      noteEl.textContent = '該月分頁尚未建立';
      return;
    }

    const parts = String(r.month || '').split('-').map(Number);
    subEl.textContent = (parts.length === 2 && parts[1])
      ? `${parts[1]} 月 ・ 1〜${r.throughDay} 日` : '';

    const maxHours = r.rows.reduce(function (m, row) { return Math.max(m, row.hours); }, 0) || 1;
    listEl.innerHTML = r.rows.map(function (row) {
      const pct = Math.max(2, Math.round((row.hours / maxHours) * 100));
      return `<div class="rank-row${row.isMe ? ' me' : ''}">`
        + `<span class="rank-no">${row.rank}</span>`
        + `<span class="rank-name">${esc(row.name)}`
        + (row.role ? ` <span class="role-chip role ${mapRoleCls(row.role)}">${esc(row.role)}</span>` : '')
        + `</span>`
        + `<span class="rank-bar-wrap"><span class="rank-bar" style="width:${pct}%"></span></span>`
        + `<span class="rank-hours">${row.hours}</span>`
        + `</div>`;
    }).join('');

    if (r.myRank == null) {
      noteEl.textContent = (r.myExcludedReason === 'staff_not_found_in_month_sheet')
        ? '該月分頁找不到你的姓名'
        : '你的職稱不列入小費分配，所以不在這個排名裡';
    } else {
      noteEl.textContent = `你是 ${r.staffCount} 人中第 ${r.myRank} 名　全員合計 ${r.totalHours} 小時`;
    }
  }

  /* ============================================================
   * 薪資模擬（06〜09・設定）
   * 個人の自己申告時薪・目標による見積りであり、正式な給與ではない。
   * 計算そのものは pay-sim.js（window.PaySim）に寄せてあり、ここは
   * DOM の読み書きだけを行う。
   * ========================================================== */

  function fillPaySimMonthSelect() {
    const sel = $('paySimMonth');
    if (!sel) return;
    const sim = state.paySim;
    const fromServer = sim && sim.availableMonths;
    const list = (Array.isArray(fromServer) && fromServer.length)
      ? fromServer.slice() : fallbackMonths();
    const cur = state.paySimMonth || list[0];
    if (list.indexOf(cur) === -1) list.push(cur);
    list.sort().reverse();
    sel.innerHTML = list.map(function (k) {
      return `<option value="${k}"${k === cur ? ' selected' : ''}>${monthLabel(k)}</option>`;
    }).join('');
  }

  /**
   * 示範模式用。DEMO_PAY_SIM（固定の時給・目標・確定実績）を呼ばれた月に
   * 合わせて組み立てるだけで、乱数は使わない（毎回同じ結果）。
   */
  function demoPaySim(monthKey) {
    const cur = `${today.getFullYear()}-${pad(today.getMonth() + 1)}`;
    const key = monthKey || cur;
    const isCur = key === cur;
    const parts = key.split('-').map(Number);
    const throughDay = isCur ? today.getDate() : new Date(parts[0], parts[1], 0).getDate();
    const entries = DEMO_PAY_SIM.entries.map(function (e) {
      return { date: key + '-' + pad(e.day), day: e.day, start: e.start, end: e.end, minutes: e.minutes };
    });
    const minutes = entries.reduce(function (s, e) { return s + e.minutes; }, 0);
    return {
      ok: true, eligible: true, month: key, isCurrentMonth: isCur, throughDay: throughDay,
      availableMonths: fallbackMonths(),
      hourlyWage: DEMO_PAY_SIM.hourlyWage, monthlyGoal: DEMO_PAY_SIM.monthlyGoal,
      goalInherited: false, goalFromMonth: undefined,
      entries: entries, minutes: minutes,
      hours: Math.round((minutes / 60) * 10) / 10,
      days: entries.length,
    };
  }

  async function loadPaySim(monthKey) {
    if (isDemoMode) { applyPaySim(demoPaySim(monthKey)); return; }
    const res = await Auth.get('getPaySim', monthKey ? { month: monthKey } : {});
    if (!res.ok) return;
    applyPaySim(res);
  }

  function applyPaySim(res) {
    state.paySim = res;
    if (res.month) state.paySimMonth = res.month;
    updatePayTabVisibility();
    renderPaySim();
  }

  /**
   * entries の start/end は後端の parseShiftCell_ が返した時刻文字列のみ
   * （確定色かつ時刻2つが読めた列しか confirmedMonthEntries_ は返さない）。
   * 排休や未確定セルの原文はここに来ないので esc() は不要。
   */
  function renderPaySim() {
    const ringEl = $('paySimRing');
    if (!ringEl) return;   // 薪資模擬タブを持たないページ
    const sim = state.paySim;
    if (!sim || !sim.eligible) return;

    fillPaySimMonthSelect();

    const wage = sim.hourlyWage;
    const goal = sim.monthlyGoal;
    const income = PaySim.estIncome(sim.minutes, wage);
    const pct = PaySim.progressPct(income, goal);
    const remainAmt = PaySim.remainingAmount(income, goal);
    const remainHrs = PaySim.remainingHours(remainAmt, wage);

    // ---- 06 ヒーロー（円形プログレス） ----
    const CIRC = 2 * Math.PI * 52;
    ringEl.style.strokeDasharray = CIRC.toFixed(1);
    ringEl.style.strokeDashoffset = (CIRC * (1 - pct / 100)).toFixed(1);
    $('paySimPct').textContent = pct + '%';
    $('paySimIncome').textContent = income;
    $('paySimSub').textContent = sim.note === 'month_sheet_not_found'
      ? '該月分頁尚未建立'
      : (sim.note === 'staff_not_found_in_month_sheet'
          ? '該月分頁找不到你的姓名'
          : `1 日〜${sim.throughDay} 日 ・ 上班 ${sim.days} 天`);

    // ---- 統計チップ ----
    const chipsEl = $('paySimChips');
    if (chipsEl) {
      chipsEl.innerHTML = [
        { label: '總工時', value: `${sim.hours} 小時` },
        { label: '出勤天數', value: `${sim.days} 天` },
        { label: '我的時薪', value: wage != null ? `${wage} 元` : '尚未設定' },
        { label: '還需要工時', value: `${remainHrs} 小時` },
      ].map(function (c) {
        return `<div class="chip"><span class="chip-label">${c.label}</span><span class="chip-value">${c.value}</span></div>`;
      }).join('');
    }

    // ---- 07 每月收入目標 ----
    $('paySimGoalAmount').textContent = goal != null ? goal : '尚未設定';
    $('paySimGoalSub').textContent = sim.goalInherited
      ? `沿用 ${sim.goalFromMonth || '上個月'} 的目標`
      : '';
    $('paySimRemainAmount').textContent = remainAmt;
    $('paySimRemainSub').textContent = (goal > 0 && pct >= 100) ? '已達成目標' : '';
    const barEl = $('paySimGoalBar');
    if (barEl) barEl.style.width = (pct > 0 ? Math.max(2, pct) : 0) + '%';
    $('paySimGoalNote').textContent = (goal > 0)
      ? `已達成 ${pct}%　剩餘 ${Math.max(0, 100 - pct)}%`
      : '尚未設定每月收入目標';

    // ---- 設定欄の初期値（打字中・保存直後は上書きしない） ----
    const wageInput = $('paySimWageInput');
    const goalInput = $('paySimGoalInput');
    if (wageInput && document.activeElement !== wageInput && !wageInput.value) {
      wageInput.value = wage != null ? wage : '';
    }
    if (goalInput && document.activeElement !== goalInput && !goalInput.value) {
      goalInput.value = goal != null ? goal : '';
    }

    // ---- 08 還需要上幾次班？ ----
    const types = PaySim.namedShiftTypes(sim.entries, PRESET_DEFS, dayMax);
    const needGrid = $('paySimNeedGrid');
    const needEmpty = $('paySimNeedEmpty');
    if (needGrid && needEmpty) {
      if (!(wage > 0)) {
        needGrid.innerHTML = '';
        needEmpty.style.display = 'block';
        needEmpty.textContent = '請先在下方設定「我的時薪」才能估算。';
      } else if (remainAmt <= 0) {
        needGrid.innerHTML = '';
        needEmpty.style.display = 'block';
        needEmpty.textContent = '目標已達成，不用再加班了';
      } else if (!types.length) {
        needGrid.innerHTML = '';
        needEmpty.style.display = 'block';
        needEmpty.textContent = '還沒有確定的班，無法估算班別。';
      } else {
        needEmpty.style.display = 'none';
        needGrid.innerHTML = types.map(function (t) {
          const perShift = PaySim.estIncome(t.minutes, wage);
          const need = PaySim.shiftsNeeded(remainAmt, perShift);
          return `<div class="need-tile">`
            + `<span class="need-name">${t.name || '自訂時段'}</span>`
            + `<span class="need-time">${t.start}–${t.end}</span>`
            + `<span class="need-count"><b>${need}</b> 次</span>`
            + `<span class="need-income">可賺 ${perShift} 元/次</span>`
            + `</div>`;
        }).join('');
      }
    }

    // ---- 09 本月出勤明細 ----
    const tableEl = $('paySimTable');
    const tableEmptyEl = $('paySimTableEmpty');
    if (tableEl && tableEmptyEl) {
      if (!sim.entries.length) {
        tableEl.innerHTML = '';
        tableEmptyEl.style.display = 'block';
      } else {
        tableEmptyEl.style.display = 'none';
        const nameByRange = {};
        types.forEach(function (t) { nameByRange[t.start + '-' + t.end] = t.name; });
        const rowsHtml = sim.entries.map(function (e) {
          const name = nameByRange[e.start + '-' + e.end] || '—';
          const hrs = Math.round((e.minutes / 60) * 10) / 10;
          const inc = PaySim.estIncome(e.minutes, wage);
          return `<tr><td>${e.day}</td><td>${name}</td><td>${hrs}</td><td>${inc}</td></tr>`;
        }).join('');
        tableEl.innerHTML =
          '<tr><th>日期</th><th>班別</th><th>工時</th><th>預估收入</th></tr>'
          + rowsHtml
          + `<tr class="pay-total"><td colspan="2">總計</td><td>${sim.hours}</td><td>${income}</td></tr>`;
      }
    }
  }

  onChange('paySimMonth', function (e) { loadPaySim(e.target.value); });

  const paySimSaveBtn = $('paySimSaveBtn');
  if (paySimSaveBtn) {
    paySimSaveBtn.onclick = async function () {
      const wageInput = $('paySimWageInput');
      const goalInput = $('paySimGoalInput');
      const msgEl = $('paySimSaveMsg');
      const wageVal = wageInput ? wageInput.value.trim() : '';
      const goalVal = goalInput ? goalInput.value.trim() : '';

      paySimSaveBtn.disabled = true;
      if (msgEl) { msgEl.textContent = '儲存中…'; msgEl.className = 'remind-msg'; }

      if (isDemoMode) {
        if (wageVal) DEMO_PAY_SIM.hourlyWage = Math.max(0, Math.min(10000, Math.round(Number(wageVal)) || 0));
        if (goalVal) DEMO_PAY_SIM.monthlyGoal = Math.max(0, Math.min(10000000, Math.round(Number(goalVal)) || 0));
        applyPaySim(demoPaySim(state.paySimMonth));
        paySimSaveBtn.disabled = false;
        if (msgEl) { msgEl.textContent = '已儲存（示範模式）'; msgEl.className = 'remind-msg ok'; }
        return;
      }

      const body = { action: 'setPaySim' };
      if (wageVal) body.hourlyWage = wageVal;
      if (goalVal) body.monthlyGoal = goalVal;
      if (state.paySimMonth) body.month = state.paySimMonth;

      const res = await Auth.post(body);
      paySimSaveBtn.disabled = false;
      if (!res.ok) {
        if (msgEl) { msgEl.textContent = Auth.describeError(res.error); msgEl.className = 'remind-msg error'; }
        return;
      }
      applyPaySim(res);
      if (msgEl) { msgEl.textContent = '已儲存'; msgEl.className = 'remind-msg ok'; }
    };
  }

  /* ---------------- 7-day strip ---------------- */

  const dayStrip = $('dayStrip');
  function renderDayStrip() {
    dayStrip.innerHTML = '';
    let prevMonth = null;
    state.days.forEach(function (d) {
      const key = ymd(d);
      const card = document.createElement('div');
      const w = d.getDay();
      card.className = 'day-card' + (w === 6 ? ' sat' : '') + (w === 0 ? ' sun' : '');

      let markText = '';
      const r = state.requests[key];
      if (r) {
        if (r.off) { card.classList.add('has-off'); markText = '排休'; }
        else { card.classList.add('has-shift'); markText = r.text; }
      }
      if (state.weekErrors[key]) card.classList.add('unavailable');

      // 週の途中で月が替わる日だけ、日付の上に「〇月」を出す
      const month = d.getMonth() + 1;
      const monthText = (prevMonth !== null && month !== prevMonth) ? `${month}月` : '';
      prevMonth = month;

      card.innerHTML =
        `<span class="dow">${DOW_ZH[w]}</span><span class="mnum">${monthText}</span><span class="dnum">${d.getDate()}</span><span class="mark">${markText}</span>`;
      card.onclick = function () {
        if (state.weekErrors[key]) {
          alert('這天所屬的月份分頁還沒建立，請先請店長建立分頁。');
          return;
        }
        openSheet(d);
      };
      dayStrip.appendChild(card);
    });
  }

  /* ---------------- bottom sheet ---------------- */

  const overlay = $('overlay');
  const sheet = $('sheet');
  const sheetDate = $('sheetDate');
  const presetGrid = $('presetGrid');
  const startField = $('startField');
  const endField = $('endField');
  const startSelect = $('startSelect');
  const endSelect = $('endSelect');
  const rangeHint = $('rangeHint');
  const offBtn = $('offBtn');

  function populateTimeSelects(maxStr, startVal, endVal) {
    const opts = timeOptions(maxStr);
    const html = opts.map(function (t) { return `<option value="${t}">${t}</option>`; }).join('');
    startSelect.innerHTML = html;
    endSelect.innerHTML = html;
    startSelect.value = startVal || '10:30';
    endSelect.value = endVal || maxStr;
  }
  function fixEndAfterStart() {
    if (toMin(endSelect.value) <= toMin(startSelect.value)) {
      const opts = [...endSelect.options].map(function (o) { return o.value; });
      const next = opts.find(function (v) { return toMin(v) > toMin(startSelect.value); });
      if (next) endSelect.value = next;
    }
  }
  function clearActiveStates() {
    offBtn.classList.remove('active');
    [...presetGrid.children].forEach(function (c) { c.classList.remove('active'); });
    startField.classList.remove('custom-active');
    endField.classList.remove('custom-active');
  }
  startSelect.onchange = function () {
    fixEndAfterStart(); clearActiveStates();
    startField.classList.add('custom-active'); endField.classList.add('custom-active');
  };
  endSelect.onchange = function () {
    clearActiveStates();
    startField.classList.add('custom-active'); endField.classList.add('custom-active');
  };
  offBtn.onclick = function () { clearActiveStates(); offBtn.classList.add('active'); };

  function buildPresetGrid(max) {
    presetGrid.innerHTML = '';
    PRESET_DEFS.forEach(function (p) {
      const end = p.end || max;
      const el = document.createElement('button');
      el.className = 'preset';
      el.innerHTML = `<span class="p-name">${p.name}</span><span class="p-time">${p.start}-${end}</span>`;
      el.onclick = function () {
        clearActiveStates();
        el.classList.add('active');
        startSelect.value = p.start;
        endSelect.value = end;
      };
      el.dataset.start = p.start; el.dataset.end = end;
      presetGrid.appendChild(el);
    });
  }

  function openSheet(d) {
    state.openDate = d;
    const max = dayMax(d);
    const w = DOW_ZH[d.getDay()];
    sheetDate.textContent = `${d.getMonth() + 1}月${d.getDate()}日（${w}）`;
    rangeHint.innerHTML = `本日可選時段：<b>10:30 〜 ${max}</b>`;

    buildPresetGrid(max);
    populateTimeSelects(max);
    clearActiveStates();

    const existing = state.requests[ymd(d)];
    if (existing && existing.off) {
      offBtn.classList.add('active');
    } else if (existing && !existing.off) {
      const [s, e] = existing.raw.split('-');
      startSelect.value = s; endSelect.value = e;
      const matchPreset = [...presetGrid.children].find(function (c) {
        return c.dataset.start === s && c.dataset.end === e;
      });
      if (matchPreset) { matchPreset.classList.add('active'); }
      else { startField.classList.add('custom-active'); endField.classList.add('custom-active'); }
    }

    overlay.classList.add('show');
    sheet.classList.add('show');
  }
  function closeSheet() { overlay.classList.remove('show'); sheet.classList.remove('show'); }
  overlay.onclick = closeSheet;

  const clearBtn = $('clearBtn');
  const okBtn = $('okBtn');

  /** 送出排班：只帶日期與時間，姓名由後端用 ID Token 反查 */
  async function saveToServer(payload) {
    if (isDemoMode) return { ok: true };
    return Auth.post(Object.assign({ action: 'submitShift' }, payload));
  }

  function setSheetBusy(busy, label) {
    state.saving = busy;
    okBtn.disabled = busy; clearBtn.disabled = busy;
    okBtn.textContent = busy ? (label || '儲存中…') : '確認設定';
  }

  clearBtn.onclick = async function () {
    if (state.saving) return;
    const key = ymd(state.openDate);
    setSheetBusy(true, '刪除中…');
    const result = await saveToServer({ date: key, clear: true });
    setSheetBusy(false);
    if (!result.ok) { alert('刪除失敗，請稍後再試\n' + Auth.describeError(result.error)); return; }

    delete state.requests[key];
    if (isDemoMode && state.demoWeek[key]) state.demoWeek[key][state.me.name] = '';
    closeSheet();
    if (applyDayOverlaps(key, result)) renderAll();
    else { renderAll(); refreshOverlaps(); }
  };

  okBtn.onclick = async function () {
    if (state.saving) return;
    const key = ymd(state.openDate);

    let payload, entry;
    if (offBtn.classList.contains('active')) {
      payload = { date: key, off: true };
      entry = { off: true, text: '排休', raw: 'off' };
    } else {
      fixEndAfterStart();
      const s = startSelect.value, e = endSelect.value;
      payload = { date: key, off: false, start: s, end: e };
      entry = { off: false, text: `${s}–${e}`, raw: `${s}-${e}` };
    }

    setSheetBusy(true);
    const result = await saveToServer(payload);
    setSheetBusy(false);
    if (!result.ok) { alert('儲存失敗，請稍後再試\n' + Auth.describeError(result.error)); return; }

    state.requests[key] = entry;
    if (isDemoMode) {
      if (!state.demoWeek[key]) state.demoWeek[key] = {};
      state.demoWeek[key][state.me.name] = entry.off ? '排休\nday off' : entry.raw.replace('-', '\n');
    }
    closeSheet();
    if (applyDayOverlaps(key, result)) renderAll();
    else { renderAll(); refreshOverlaps(); }
  };

  /* ---------------- 預覽矩陣（自己 + 全體同事） ---------------- */

  function renderMatrix() {
    const table = $('matrixTable');
    table.innerHTML = '';
    const colleagues = state.roster;

    const thead = document.createElement('tr');
    thead.innerHTML = `<th class="name-col">員工</th>` +
      state.days.map(function (d) {
        const w = d.getDay();
        const cls = w === 6 ? 'sat' : (w === 0 ? 'sun' : '');
        return `<th class="${cls}">${fmtMD(d)}<br><span class="th-dow">${DOW_ZH[w]}</span></th>`;
      }).join('');
    table.appendChild(thead);

    colleagues.forEach(function (person) {
      const tr = document.createElement('tr');
      let cells = `<td class="name-col">${person.name}</td>`;
      state.days.forEach(function (d) {
        const key = ymd(d);
        const entry = (state.all[key] || []).find(function (m) { return m.name === person.name; });
        const isOverlap = (state.overlaps[key] || []).some(function (m) { return m.name === person.name; });
        if (!entry || !entry.text) { cells += `<td>　</td>`; }
        else cells += `<td class="${isOverlap ? 'overlap' : ''}">${entry.text}</td>`;
      });
      tr.innerHTML = cells;
      table.appendChild(tr);
    });

    const tr = document.createElement('tr');
    tr.className = 'me';
    let cells = `<td class="name-col">${esc(state.me.name)}<span class="me-mark">你</span></td>`;
    state.days.forEach(function (d) {
      const key = ymd(d);
      const r = state.requests[key];
      const isOverlap = !!state.overlaps[key];
      if (!r) { cells += `<td>　</td>`; }
      else if (r.off) { cells += `<td class="off new">休</td>`; }
      else { cells += `<td class="new${isOverlap ? ' overlap' : ''}">${r.text}</td>`; }
    });
    tr.innerHTML = cells;
    table.appendChild(tr);

    renderOverlapSummary();
  }

  function renderOverlapSummary() {
    const box = $('overlapSummary');

    const hasAnyShift = state.days.some(function (d) {
      const r = state.requests[ymd(d)];
      return r && !r.off;
    });
    if (!hasAnyShift) { box.innerHTML = ''; return; }

    // 自分がその日に入っていなければ「重なる」も何もない。
    // 消した直後は重疊データだけ残ることがあるので、両方揃った日だけ出す
    // （requests を見ずに書くと、その日を削除した瞬間に落ちる）。
    const withOverlap = state.days
      .map(function (d, i) { return { d: d, i: i }; })
      .filter(function (x) {
        const k = ymd(x.d);
        return state.overlaps[k] && state.requests[k];
      });

    let html = `<p class="ov-title"><span class="i i-users" aria-hidden="true"></span>與你時段重疊的同事</p>`;
    if (!withOverlap.length) {
      html += `<p class="ov-empty">目前選擇的時段，暫無其他人重疊班別。</p>`;
    } else {
      withOverlap.forEach(function (x) {
        const key = ymd(x.d);
        const r = state.requests[key];
        const w = DOW_ZH[x.d.getDay()];
        const names = state.overlaps[key]
          .map(function (m) { return `<b>${m.name}</b>`; }).join('、');
        html += `<div class="ov-row">
          <span class="ov-date">${fmtMD(x.d)}（${w}）</span>
          <span class="ov-time">${r.text}</span>
          <span class="ov-names">${names}</span>
        </div>`;
      });
    }
    box.innerHTML = html;
  }

  /* ---------------- submit bar ---------------- */

  const pickedName = $('pickedName');
  const pickedCount = $('pickedCount');
  const submitBtn = $('submitBtn');

  function updateBar() {
    pickedName.textContent = state.me ? state.me.name : '—';
    const n = Object.keys(state.requests).length;
    pickedCount.textContent = n;
    submitBtn.disabled = n === 0;
  }

  function renderAll() {
    renderDayStrip();
    renderMatrix();
    renderHours();
    renderRanking();
    renderPaySim();
    updateBar();
  }

  const stampToast = $('stampToast');
  submitBtn.onclick = async function () {
    if (submitBtn.disabled) return;
    // 每個日期在按下「確認設定」時就已即時寫入試算表；
    // 這裡重新讀取一次確認雲端已同步，並顯示完成戳章。
    submitBtn.disabled = true;
    await loadWeek();
    renderAll();
    loadMonthHours();
    stampToast.classList.add('show');
    setTimeout(function () { stampToast.classList.remove('show'); }, 1300);

    // 店長への通知。1 日ずつの書き込みでは送らず、ここでまとめて 1 通にする。
    // 変更が無ければ後端側で送らないので、二度押ししても重複しない。
    // 通知はおまけなので、失敗しても従業員には何も見せない。
    if (!isDemoMode) {
      Auth.post({
        action: 'notifySubmit',
        dates: state.days.map(ymd).join(','),
      }).catch(function () { /* 班表は既に保存済み。通知の失敗は伝えない */ });
    }
  };

  /* ---------------- init ---------------- */
  await boot();
})();
