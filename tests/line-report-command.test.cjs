/**
 * 「@回報」コマンド(taipei-salesreport との API 連携)のテスト。
 *
 * Code.gs は Apps Script のグローバル前提で書かれていて require できないので、
 * vm サンドボックスに GAS のグローバルを差し込んで読み込む。
 * Code.gs の top-level には GAS API を呼ぶ文が無い(宣言だけ)ので、これで評価できる。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const CODE_PATH = path.join(__dirname, '..', 'apps-script', 'Code.gs');
const source = fs.readFileSync(CODE_PATH, 'utf8');

const REPORT_API_URL = 'https://example.invalid/api/line/report-summary';
const REPORT_API_KEY = 'test-report-summary-key';
const LINE_REPLY_URL = 'https://api.line.me/v2/bot/message/reply';
const STORE_GROUP = 'Cgroup-store-1';
/** LINE_TARGET_ID に登録されている(排班の宛先になっている)群組 */
const REGISTERED_GROUP = 'Cgroup-registered';

/**
 * Code.gs を読み込んだサンドボックスを作る。
 *
 * opts.props    … スクリプトプロパティの初期値
 * opts.apiReply … /api/line/report-summary が返す { code, body }
 */
function loadCode(opts = {}) {
  const props = Object.assign(
    {
      LINE_CHANNEL_ACCESS_TOKEN: 'line-channel-token',
      LINE_TARGET_ID: REGISTERED_GROUP,
      REPORT_SUMMARY_API_URL: REPORT_API_URL,
      REPORT_SUMMARY_API_KEY: REPORT_API_KEY,
    },
    opts.props || {},
  );
  const apiReply = opts.apiReply || { code: 200, body: JSON.stringify({ ok: true, text: '11/29 測試店\n營業額：12000' }) };

  const fetches = [];
  const cache = new Map();
  const logs = [];

  const sandbox = {
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k) => (k in props ? props[k] : null),
        setProperty: (k, v) => {
          props[k] = v;
        },
        getProperties: () => Object.assign({}, props),
      }),
    },
    CacheService: {
      getScriptCache: () => ({
        get: (k) => (cache.has(k) ? cache.get(k) : null),
        put: (k, v) => cache.set(k, v),
      }),
    },
    UrlFetchApp: {
      fetch: (url, params) => {
        fetches.push({ url, params });
        if (url === REPORT_API_URL) {
          return {
            getResponseCode: () => apiReply.code,
            getContentText: () => apiReply.body,
          };
        }
        return { getResponseCode: () => 200, getContentText: () => '{}' };
      },
    },
    Utilities: { getUuid: () => 'uuid-0000' },
    console: {
      log: (...a) => logs.push(a.join(' ')),
      error: (...a) => logs.push('ERROR ' + a.join(' ')),
      warn: (...a) => logs.push('WARN ' + a.join(' ')),
    },
    Logger: { log: (...a) => logs.push(a.join(' ')) },
  };

  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'Code.gs' });
  return { ctx: sandbox, fetches, logs, props };
}

function textEvent(text, source) {
  return {
    type: 'message',
    replyToken: 'reply-token-1',
    source: source,
    message: { type: 'text', text: text },
  };
}

function groupSource(groupId) {
  return { type: 'group', groupId: groupId };
}

/** /api/line/report-summary 宛ての呼び出しだけを返す */
function apiCalls(fetches) {
  return fetches.filter((f) => f.url === REPORT_API_URL);
}

/** LINE の reply API 宛ての呼び出しだけを返す */
function replyCalls(fetches) {
  return fetches.filter((f) => f.url === LINE_REPLY_URL);
}

/**
 * サンドボックス内で式を評価する。
 * top-level の const（REPORT_CMD_RE など）は global object のプロパティにならず
 * ctx 経由では読めないので、こちら経由で触る（function 宣言は ctx から読める）。
 */
function evalIn(ctx, expr) {
  return vm.runInContext(expr, ctx);
}

test('REPORT_CMD_RE: 半角＠・全角＠の「@回報」だけに完全一致する', () => {
  const { ctx } = loadCode();
  const re = evalIn(ctx, 'REPORT_CMD_RE');
  assert.equal(re.test('@回報'), true);
  assert.equal(re.test('＠回報'), true);
  assert.equal(re.test('@回報 お疲れ様'), false);
  assert.equal(re.test('回報'), false);
  assert.equal(re.test('@回報啦'), false);
});

test('群組で「@回報」と打つと、APIを叩いて返ってきたテキストでreplyする', () => {
  const { ctx, fetches } = loadCode();
  ctx.handleLineEvent_(textEvent('@回報', groupSource(STORE_GROUP)));

  const calls = apiCalls(fetches);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].params.method, 'post');
  assert.equal(calls[0].params.headers.Authorization, 'Bearer ' + REPORT_API_KEY);
  assert.deepEqual(JSON.parse(calls[0].params.payload), { groupId: STORE_GROUP });

  const replies = replyCalls(fetches);
  assert.equal(replies.length, 1);
  const sent = JSON.parse(replies[0].params.payload);
  assert.equal(sent.replyToken, 'reply-token-1');
  assert.equal(sent.messages[0].text, '11/29 測試店\n營業額：12000');
});

test('LINE_TARGET_ID と違う群組でも動く(店舗ごとに別の群組で使うため照合しない)', () => {
  const { ctx, fetches } = loadCode();
  assert.notEqual(STORE_GROUP, REGISTERED_GROUP);
  ctx.handleLineEvent_(textEvent('@回報', groupSource(STORE_GROUP)));
  assert.equal(apiCalls(fetches).length, 1);
  assert.deepEqual(JSON.parse(apiCalls(fetches)[0].params.payload), { groupId: STORE_GROUP });
});

test('個人DMでは groupId が無いのでAPIを叩かない', () => {
  const { ctx, fetches } = loadCode();
  ctx.handleLineEvent_(textEvent('@回報', { type: 'user', userId: 'U1' }));
  assert.equal(apiCalls(fetches).length, 0);
  assert.equal(replyCalls(fetches).length, 0);
});

test('30秒クールダウン中の2回目は無反応(連打と再送の二重返信を防ぐ)', () => {
  const { ctx, fetches } = loadCode();
  ctx.handleLineEvent_(textEvent('@回報', groupSource(STORE_GROUP)));
  ctx.handleLineEvent_(textEvent('@回報', groupSource(STORE_GROUP)));
  assert.equal(apiCalls(fetches).length, 1);
  assert.equal(replyCalls(fetches).length, 1);
});

test('クールダウンは群組ごとに別枠(別の店舗の群組は影響を受けない)', () => {
  const { ctx, fetches } = loadCode();
  ctx.handleLineEvent_(textEvent('@回報', groupSource(STORE_GROUP)));
  ctx.handleLineEvent_(textEvent('@回報', groupSource('Cgroup-store-2')));
  assert.equal(apiCalls(fetches).length, 2);
});

test('@回報 のクールダウンは @明天上班 のものと別枠', () => {
  const { ctx } = loadCode();
  assert.equal(ctx.takeReportCooldown_(STORE_GROUP), true);
  assert.equal(ctx.takeReportCooldown_(STORE_GROUP), false);
  // 同じ群組でも、排班側のクールダウンはまだ立っていない
  assert.equal(ctx.takeDayShiftCooldown_(STORE_GROUP), true);
});

test('URL・鍵が未設定ならAPIを叩かず、ログに残して無反応', () => {
  for (const props of [
    { REPORT_SUMMARY_API_URL: 'PASTE_REPORT_SUMMARY_API_URL' },
    { REPORT_SUMMARY_API_KEY: 'PASTE_REPORT_SUMMARY_API_KEY' },
  ]) {
    const { ctx, fetches, logs } = loadCode({ props });
    ctx.handleLineEvent_(textEvent('@回報', groupSource(STORE_GROUP)));
    assert.equal(apiCalls(fetches).length, 0);
    assert.equal(replyCalls(fetches).length, 0);
    assert.ok(logs.some((l) => l.startsWith('ERROR')), 'console.error に残ること');
  }
});

test('APIが非2xxならログに残して無反応(群組にエラーを出さない)', () => {
  const { ctx, fetches, logs } = loadCode({ apiReply: { code: 401, body: '{"ok":false,"code":"UNAUTHENTICATED"}' } });
  ctx.handleLineEvent_(textEvent('@回報', groupSource(STORE_GROUP)));
  assert.equal(apiCalls(fetches).length, 1);
  assert.equal(replyCalls(fetches).length, 0);
  assert.ok(logs.some((l) => l.startsWith('ERROR')));
});

test('text:null のときは無反応で、reason をログに残す(切り分け用)', () => {
  const { ctx, fetches, logs } = loadCode({
    apiReply: { code: 200, body: JSON.stringify({ ok: true, text: null, reason: 'store_not_found' }) },
  });
  ctx.handleLineEvent_(textEvent('@回報', groupSource(STORE_GROUP)));
  assert.equal(replyCalls(fetches).length, 0);
  assert.ok(logs.some((l) => l.indexOf('store_not_found') >= 0));
});

test('APIの返りが不正なJSONでも例外を外に漏らさず無反応', () => {
  const { ctx, fetches } = loadCode({ apiReply: { code: 200, body: 'not json' } });
  ctx.handleLineEvent_(textEvent('@回報', groupSource(STORE_GROUP)));
  assert.equal(apiCalls(fetches).length, 1);
  assert.equal(replyCalls(fetches).length, 0);
});

test('UrlFetchApp.fetch が例外を投げても外に漏らさず無反応', () => {
  const { ctx, fetches } = loadCode();
  let apiAttempts = 0;
  ctx.UrlFetchApp.fetch = (url, params) => {
    if (url === REPORT_API_URL) {
      apiAttempts++;
      throw new Error('boom: ネットワーク障害');
    }
    fetches.push({ url: url, params: params });
    return { getResponseCode: () => 200, getContentText: () => '{}' };
  };
  ctx.handleLineEvent_(textEvent('@回報', groupSource(STORE_GROUP)));
  assert.equal(apiAttempts, 1, 'APIは叩こうとすること');
  assert.equal(replyCalls(fetches).length, 0);
});

test('「@回報」以外の雑談には従来どおり反応しない', () => {
  const { ctx, fetches } = loadCode();
  ctx.handleLineEvent_(textEvent('今日もお疲れ様', groupSource(STORE_GROUP)));
  assert.equal(fetches.length, 0);
});

test('2つ目以降の群組に招待されたときの拒否メッセージに「@回報」の案内が入る', () => {
  const { ctx, fetches } = loadCode();
  ctx.handleLineEvent_({
    type: 'join',
    replyToken: 'reply-token-join',
    source: groupSource(STORE_GROUP),
  });
  const replies = replyCalls(fetches);
  assert.equal(replies.length, 1);
  const sent = JSON.parse(replies[0].params.payload);
  assert.ok(sent.messages[0].text.indexOf('@回報') >= 0);
});

test('最初の群組への歓迎メッセージにも「@回報」の案内が入る', () => {
  const { ctx, fetches } = loadCode({ props: { LINE_TARGET_ID: 'PASTE_AUTO' } });
  ctx.handleLineEvent_({
    type: 'join',
    replyToken: 'reply-token-join',
    source: groupSource(STORE_GROUP),
  });
  const sent = JSON.parse(replyCalls(fetches)[0].params.payload);
  assert.ok(sent.messages[0].text.indexOf('@回報') >= 0);
});

test('setupLineReminder の defaults に REPORT_SUMMARY_API_URL / _KEY が入る', () => {
  const src = fs.readFileSync(CODE_PATH, 'utf8');
  const start = src.indexOf('function setupLineReminder()');
  const defaults = src.slice(start, src.indexOf('Object.keys(defaults)', start));
  assert.ok(defaults.indexOf('REPORT_SUMMARY_API_URL') >= 0);
  assert.ok(defaults.indexOf('REPORT_SUMMARY_API_KEY') >= 0);
  // isSet_() が未設定と判定する 'PASTE_' 始まりにしておくこと
  assert.ok(/REPORT_SUMMARY_API_URL: *'PASTE_/.test(defaults));
  assert.ok(/REPORT_SUMMARY_API_KEY: *'PASTE_/.test(defaults));
});
