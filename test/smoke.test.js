'use strict';
// End-to-end smoke test: the real src/main.js against a fake Electron (no GUI needed).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const path = require('path');

const FIX = (name) => path.join(__dirname, 'fixtures', name);

function run(env = {}) {
  const out = execFileSync(process.execPath, [path.join(__dirname, 'smoke-runner.js')], {
    env: { ...process.env, FIXTURE: FIX('usage-schema-sample.json'), ...env },
    encoding: 'utf8', timeout: 15000,
    stdio: ['ignore', 'pipe', 'pipe'], // keep the app's expected error logs out of the test output
  });
  return JSON.parse(out.slice(out.lastIndexOf('@@RESULT@@') + '@@RESULT@@'.length));
}
const usageReqs = (r) => r.reqs.filter(q => q.path === '/backend-api/wham/usage');

test('startup → sign-in cookie → session token → usage → widget, tray, settings', () => {
  const r = run();
  assert.equal(r.state.status, 'ok');
  assert.deepEqual(r.state.windows.filter(w => w.primary).map(w => [w.key, w.pct]), [['five_hour', 42], ['seven_day', 17]]);
  assert.equal(r.state.plan, 'Plus');
  assert.equal(r.signIn, 'cookie');
  // bearer token from /api/auth/session, workspace header from the session's account
  const u = usageReqs(r)[0];
  assert.equal(u.auth, 'bearer');
  assert.equal(u.account, 'acc-1');
  assert.ok(r.reqs.findIndex(q => q.path === '/api/auth/session') < r.reqs.indexOf(r.reqs.find(q => q.path === '/backend-api/wham/usage')));
  assert.match(r.tooltip, /42%/);
  assert.match(r.tooltip, /17%/);
  if (r.platform === 'darwin') assert.match(r.trayTitle, /42%/);
  else assert.equal(r.trayImage, true);
  assert.equal(r.languages, 10);
  assert.deepEqual(r.thresholds, [50, 95]);
  assert.equal(r.loginWindows, 0);
});

test('real Plus response: 5-hour not started yet', () => {
  const r = run({ FIXTURE: FIX('usage-plus-real.json') });
  const five = r.state.windows.find(w => w.key === 'five_hour');
  assert.equal(five.idle, true);
  assert.equal(five.resetsAt, null);
  assert.equal(r.state.windows.find(w => w.key === 'seven_day').idle, false);
});

test('tray number on each platform (simulated)', () => {
  const mac = run({ SIM_PLATFORM: 'darwin' });
  assert.equal(mac.platform, 'darwin');
  assert.equal(mac.trayTitle.trim(), '42%');
  assert.equal(mac.trayImage, false);
  const win = run({ SIM_PLATFORM: 'win32' });
  assert.equal(win.trayImage, true);
  assert.equal(win.trayTitle, '');
});

test('weekly-only: tray falls back to the weekly number, notification fires', () => {
  const r = run({ FIXTURE: FIX('usage-weekly-only.json'), SIM_PLATFORM: 'darwin' });
  assert.equal(r.state.weeklyOnly, true);
  assert.deepEqual(r.state.windows.map(w => w.key), ['seven_day']);
  assert.equal(r.trayTitle.trim(), '85%');
  assert.match(r.tooltip, /-/);
  assert.equal(r.notes.length, 1); // 85% crossed the 80% threshold once
  assert.equal(r.widgetAfterNoteClick, true); // clicking it brings back a hidden widget
});

test('not signed in → auth state and the sign-in window opens', () => {
  const r = run({ SIGNIN: 'none' });
  assert.equal(r.state.status, 'auth');
  assert.equal(r.state.msgKey, 'err.notLoggedIn');
  assert.equal(r.loginWindows, 1);
  assert.equal(usageReqs(r).length, 0);
});

test('pasted session: stored encrypted, then used as the bearer token', () => {
  const r = run({ SIGNIN: 'none', PASTE: 'valid' });
  assert.equal(r.paste.ok, true);
  assert.equal(r.state.status, 'ok');
  assert.equal(r.signIn, 'pasted');
  const u = usageReqs(r).pop();
  assert.equal(u.auth, 'bearer');
  assert.equal(u.account, 'acc-p');
  assert.match(r.pastedStored, /^ENC:/);
  assert.doesNotMatch(r.pastedStored, /pasted@example|"token"|accessToken/); // nothing in plain text
});

test('fresh pasted session: no expiry warning', () => {
  const r = run({ SIGNIN: 'none', PASTE: 'valid' });
  assert.equal(r.state.signInExpiresAt, null);
  assert.equal(r.notes.length, 0);
});

test('pasted session about to expire: one reminder, clickable, shown in the widget', () => {
  const r = run({ SIGNIN: 'none', PASTE: 'expiring', REFRESH_AGAIN: '1' });
  assert.equal(r.state.status, 'ok');
  assert.ok(r.state.signInExpiresAt > Date.now());
  const reminders = r.notes.filter(n => /登入資料即將過期/.test(n.title));
  assert.ok(reminders.every(n => n.clickable));
  assert.equal(reminders.length, 1); // not repeated on the next refresh
  assert.match(reminders[0].body, /chatgpt\.com\/api\/auth\/session/);
  assert.equal(r.pasteWindowAfterClick, true);
});

test('usage-limit resets reach the widget state, with the soonest expiry', () => {
  const r = run({ FIXTURE: FIX('usage-plus-real.json') });
  assert.equal(r.state.resets.available, 3);
  const soon = Date.parse(r.state.resets.nextExpiry) - Date.now();
  assert.ok(soon > 719 * 3600e3 && soon < 721 * 3600e3); // the 30-day one, not 2099 or the consumed one
  assert.equal(r.reqs.filter(q => q.path === '/backend-api/wham/rate-limit-reset-credits').length, 1);
  assert.equal(r.notes.length, 0); // nothing expires within a day
});

test('no reset credits → the details endpoint is never called', () => {
  const r = run();
  assert.equal(r.state.resets, null);
  assert.equal(r.reqs.filter(q => q.path === '/backend-api/wham/rate-limit-reset-credits').length, 0);
});

test('a reset expiring within a day → one reminder', () => {
  const r = run({ FIXTURE: FIX('usage-plus-real.json'), RESET_EXPIRY_HOURS: '5' });
  const n = r.notes.filter(x => /\/usage/.test(x.body));
  assert.equal(n.length, 1);
});

test('limit reached: reason, unavailable model, threshold notifications', () => {
  const r = run({ FIXTURE: FIX('usage-limit-reached.json') });
  assert.equal(r.state.status, 'ok');
  assert.equal(r.state.blocked, 'rate_limit_reached');
  assert.deepEqual(r.state.modelsUnavailable.map(m => m.name), ['GPT-6 Astra']);
  assert.equal(r.state.windows.find(w => w.key === 'five_hour').eta.exhausted, true);
  // 5-hour at 100% → one (loud) notification for the top threshold only
  assert.equal(r.notes.filter(x => /100%/.test(x.title)).length, 1);
});

test('pasted garbage is refused without touching the stored session', () => {
  const r = run({ SIGNIN: 'none', PASTE: 'hello' });
  assert.equal(r.paste.ok, false);
  assert.equal(r.pastedStored, null);
});

test('Codex CLI credentials: bearer from auth.json, no cookies', () => {
  const r = run({ SIGNIN: 'none', CLI_AUTH: 'valid', PRECONFIG: JSON.stringify({ source: 'cli' }) });
  assert.equal(r.state.status, 'ok');
  const u = usageReqs(r)[0];
  assert.equal(u.part, null); // net.fetch, not a browser session
  assert.equal(u.account, 'acc-cli');
  assert.match(u.ua, /^codexage\//);
  assert.equal(r.state.plan, 'Plus'); // plan_type from the response wins over the token claim
});

test('Codex CLI problems become sign-in messages', () => {
  const cfg = JSON.stringify({ source: 'cli' });
  assert.equal(run({ SIGNIN: 'none', PRECONFIG: cfg }).state.msgKey, 'err.cliNoCreds');
  assert.equal(run({ SIGNIN: 'none', CLI_AUTH: 'expired', PRECONFIG: cfg }).state.msgKey, 'err.cliExpired');
  assert.equal(run({ SIGNIN: 'none', CLI_AUTH: 'apikey', PRECONFIG: cfg }).state.msgKey, 'err.cliApiKey');
});

test('workspace picked in settings overrides the account header', () => {
  const r = run({ PRECONFIG: JSON.stringify({ workspaceId: 'ws-9' }), WORKSPACES: '1' });
  assert.equal(usageReqs(r)[0].account, 'ws-9');
  assert.deepEqual(r.workspaces.map(w => [w.id, w.name, w.plan]), [['acc-1', 'Personal', 'Plus'], ['ws-9', 'Acme', 'Team']]);
});

test('offline → offline message with a scheduled retry', () => {
  const r = run({ OFFLINE: '1' });
  assert.equal(r.state.status, 'error');
  assert.equal(r.state.msgKey, 'err.offline');
  assert.ok(r.state.retryAt);
});

test('network failure → network error, retry, not reportable', () => {
  const r = run({ NETFAIL: '1' });
  assert.equal(r.state.msgKey, 'err.network');
  assert.ok(r.state.retryAt);
  assert.equal(r.state.reportable, false);
});

test('server error → http error with retry', () => {
  const r = run({ USAGE_STATUS: '503' });
  assert.equal(r.state.status, 'error');
  assert.equal(r.state.msgKey, 'err.http');
  assert.equal(r.state.msgVars.status, 503);
  assert.equal(r.state.reportable, false);
});

test('account name: email by default, custom name, masked email, stale name ignored', () => {
  assert.equal(run().state.account, 'me@example.com'); // shown even with a single account
  assert.equal(run({ PRECONFIG: JSON.stringify({ mainLabel: '個人', mainLabelEmail: 'me@example.com' }) }).state.account, '個人');
  assert.equal(run({ PRECONFIG: JSON.stringify({ maskEmail: true }) }).state.account, 'm***@example.com');
  // a name given to another account's email isn't inherited by a different sign-in
  assert.equal(run({ PRECONFIG: JSON.stringify({ mainLabel: '公司', mainLabelEmail: 'boss@corp.com' }) }).state.account, 'me@example.com');
});

test('extra account names: custom name, notifications prefixed with names', () => {
  const r = run({
    FIXTURE: FIX('usage-weekly-only.json'),
    PRECONFIG: JSON.stringify({ mainLabel: '個人', mainLabelEmail: 'me@example.com', accounts: [{ partition: 'persist:chatgpt-acct-x', email: 'work@example.com', label: '公司' }] }),
  });
  assert.deepEqual(r.state.others.map(o => [o.name, o.email]), [['公司', 'work@example.com']]);
  assert.equal(r.state.account, '個人');
  // both accounts are at 85% weekly → one notification each, each says which account
  const titles = r.notes.map(n => n.title).sort();
  assert.equal(titles.length, 2);
  assert.match(titles[0], /^個人 · /);
  assert.match(titles[1], /^公司 · /);
  assert.match(r.tooltip, /^個人\n/);
});

test('extra accounts are fetched alongside the main one', () => {
  const r = run({ PRECONFIG: JSON.stringify({ accounts: [{ partition: 'persist:chatgpt-acct-x', email: '' }] }) });
  assert.deepEqual(r.state.others.map(o => [o.email, o.status]), [['work@example.com', 'ok']]);
  assert.equal(r.state.email, 'me@example.com');
  assert.equal(usageReqs(r).find(q => q.part === 'persist:chatgpt-acct-x').account, 'acc-2');
});

test('history is kept per account; the history window can switch between them', () => {
  const env = {
    FIXTURE_OTHER: FIX('usage-weekly-only.json'),
    PRECONFIG: JSON.stringify({ accounts: [{ partition: 'persist:chatgpt-acct-x', email: '', label: '公司' }] }),
  };
  const r = run({ ...env, HISTORY: '1' });
  assert.deepEqual(r.history.accounts.map(a => [a.key, a.name]), [['me@example.com', 'me@example.com'], ['work@example.com', '公司']]);
  assert.equal(r.history.selected, 'me@example.com'); // main account by default
  assert.deepEqual(r.history.week.map(p => p.v), [17]);
  const w = run({ ...env, HISTORY: 'work@example.com' });
  assert.equal(w.history.selected, 'work@example.com');
  assert.deepEqual(w.history.week.map(p => p.v), [85]);
  assert.deepEqual(w.history.five, []);
});

test('clicking an account name opens the history on that account', () => {
  const r = run({
    FIXTURE_OTHER: FIX('usage-weekly-only.json'), OPEN_HISTORY: 'persist:chatgpt-acct-x',
    PRECONFIG: JSON.stringify({ accounts: [{ partition: 'persist:chatgpt-acct-x', email: '' }] }),
  });
  assert.equal(r.openHistory.first, 'work@example.com');
  assert.equal(r.openHistory.second, 'me@example.com');
  assert.deepEqual(r.openHistory.afterButton, []); // header button keeps the current choice
  assert.deepEqual(r.openHistory.afterMain, ['me@example.com']);
  assert.equal(r.openHistory.windows, 1);
});

test('another account resetting is announced with its name', () => {
  const r = run({
    FIXTURE_OTHER: FIX('usage-weekly-only.json'), RESET_OTHER: '1',
    PRECONFIG: JSON.stringify({ accounts: [{ partition: 'persist:chatgpt-acct-x', email: '', label: '公司' }] }),
  });
  const resets = r.notes.filter(n => /^公司 · /.test(n.title) && n.body && /3/.test(n.body));
  assert.equal(resets.length, 1, JSON.stringify(r.notes));
  assert.equal(r.state.others[0].windows[0].pct, 3);
});

test('tray menu lists every account; a click opens its history', () => {
  const r = run({
    FIXTURE_OTHER: FIX('usage-weekly-only.json'), SIM_PLATFORM: 'win32',
    PRECONFIG: JSON.stringify({ accounts: [{ partition: 'persist:chatgpt-acct-x', email: '', label: 'R&D' }] }),
    MENU_CLICK: '1',
  });
  assert.match(r.menu[0], /^me@example\.com：5 小時 \d+%・每週 \d+%$/);
  assert.equal(r.menu[1], 'R&&D：5 小時 -・每週 85%'); // "&" escaped so it isn't an accelerator
  assert.equal(r.menu[2], 'separator');
  assert.equal(r.menuClick, 'work@example.com'); // history opens on that account
});

test('macOS: shortcuts in the UI and menus use ⌘ ⌥ ⇧', () => {
  const mac = run({ SIM_PLATFORM: 'darwin' });
  assert.equal(mac.i18n.dict['p.step3'], '全選（⌘A）、複製（⌘C），貼到下面。');
  assert.ok(mac.menu.includes('滑鼠穿透（切換：⌥⇧⌘X）'), mac.menu.join(' | '));
  const win = run({ SIM_PLATFORM: 'win32' });
  assert.equal(win.i18n.dict['p.step3'], '全選（Ctrl+A）、複製（Ctrl+C），貼到下面。');
});

test('tray: other accounts in the tooltip; highest of all accounts only when asked', () => {
  const acct = [{ partition: 'persist:chatgpt-acct-x', email: '' }];
  const base = { FIXTURE_OTHER: FIX('usage-weekly-only.json'), SIM_PLATFORM: 'darwin' };
  const off = run({ ...base, PRECONFIG: JSON.stringify({ accounts: acct }) });
  assert.equal(off.trayTitle.trim(), '42%'); // main account only (default)
  assert.match(off.tooltip, /\nwork@example\.com\b.*85%/);
  const on = run({ ...base, PRECONFIG: JSON.stringify({ accounts: acct, trayAllAccounts: true }) });
  assert.equal(on.trayTitle.trim(), '85%'); // weekly-only account: 5-hour metric falls back to weekly
});

test('paste window: session data in the clipboard is offered, applied, then cleared', () => {
  const r = run({ SIGNIN: 'none', CLIP: 'valid' });
  assert.deepEqual(r.clip.seen, { email: 'clip@example.com', plan: 'Pro' }); // no token goes to the page
  assert.equal(r.clip.apply.ok, true);
  assert.equal(r.clip.left, ''); // token removed from the clipboard
  assert.equal(r.state.status, 'ok');
  assert.equal(usageReqs(r).pop().account, 'acc-c');
});

test('paste window: expired or unrelated clipboard text', () => {
  const e = run({ SIGNIN: 'none', CLIP: 'expired' });
  assert.deepEqual(e.clip.seen, { expired: true });
  assert.equal(e.clip.apply.ok, false);
  const o = run({ SIGNIN: 'none', CLIP: 'just some text' });
  assert.equal(o.clip.seen, null);
  assert.equal(o.clip.apply.ok, false);
  assert.equal(o.clip.left, 'just some text'); // other clipboard contents are never touched
});

test('login window reaching Google → paste sign-in offered once, for the same account', () => {
  const r = run({ SIGNIN: 'none', GOOGLE: '1' });
  assert.equal(r.google.dialogs.length, 1);
  assert.equal(r.google.loginClosed, true);
  assert.equal(r.google.pastePart, 'persist:chatgpt');
});

test('pasting an account that is already added is refused', () => {
  const accounts = JSON.stringify({ accounts: [{ partition: 'persist:chatgpt-acct-x', email: '' }] });
  // the browser was still signed in to the main account
  const r = run({ PRECONFIG: accounts, CLIP: 'valid', CLIP_EMAIL: 'me@example.com', CLIP_PART: 'persist:chatgpt-acct-x' });
  assert.equal(r.clip.seen.duplicate, true);
  assert.equal(r.clip.apply.ok, false);
  assert.match(r.clip.apply.message, /me@example\.com/);
  assert.notEqual(r.clip.left, ''); // nothing applied, clipboard left alone
  // the right account goes through
  const ok = run({ PRECONFIG: accounts, CLIP: 'valid', CLIP_EMAIL: 'second@example.com', CLIP_PART: 'persist:chatgpt-acct-x' });
  assert.equal(ok.clip.seen.email, 'second@example.com');
  assert.equal(ok.clip.apply.ok, true);
});
