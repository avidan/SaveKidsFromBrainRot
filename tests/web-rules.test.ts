import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  activeDowntime,
  decideWeb,
  findSitePin,
  minutesToDowntime,
  normalizeWebSettings,
  parseSiteInput,
  safeSearchUrl,
  siteKey,
  timeLeft,
  usageKey,
  webActive,
} from '../shared/web';
import { DEFAULT_SETTINGS, DEFAULT_WEB_SETTINGS, type Override, type Policy, type SiteVerdict, type WebSettings } from '../shared/types';

const TZ = 'America/Los_Angeles';
// Wednesday 2026-09-16, noon Pacific (UTC-7).
const WED_NOON = Date.UTC(2026, 8, 16, 19, 0);
const HOUR = 3_600_000;

function policy(web: Partial<WebSettings>, extra: Partial<Policy> & { pins?: Array<[string, 'allow' | 'block']> } = {}): Policy {
  const { pins = [], ...rest } = extra;
  return {
    criteria: '',
    weekendCriteria: '',
    activeMode: 'week',
    settings: { ...DEFAULT_SETTINGS, schedule: { ...DEFAULT_SETTINGS.schedule, timezone: TZ } },
    overrides: pins.map(([targetId, decision]) => ({ kind: 'site', targetId, decision, createdAt: 0 }) as Override),
    pausedUntil: null,
    updatedAt: 0,
    web: { settings: normalizeWebSettings({ ...DEFAULT_WEB_SETTINGS, criteria: 'rules', ...web }), pausedUntil: null, rulesUpdatedAt: 1 },
    ...rest,
  };
}
const verdict = (decision: SiteVerdict['decision']): SiteVerdict => ({
  decision, confidence: 1, reason: '', evaluatedAt: 0, source: 'ai', category: 'other',
});
const decide = (url: string, p: Policy, more: Partial<Parameters<typeof decideWeb>[0]> = {}) =>
  decideWeb({ url, policy: p, now: WED_NOON, usage: null, verdict: null, ...more });

test('siteKey: one key per owner', () => {
  const cases: Array<[string, string | null]> = [
    ['https://www.example.com/a?b=c', 'example.com'],
    ['https://news.example.com/', 'example.com'],
    ['https://shop.example.co.uk/', 'example.co.uk'],
    ['https://example.com.au/', 'example.com.au'],
    ['https://t.co/x', 't.co'],
    ['https://games.unblocked.github.io/', 'unblocked.github.io'],
    ['https://www-example-com.translate.goog/', 'www-example-com.translate.goog'],
    ['https://docs.google.com/document/d/1', 'docs.google.com'],
    ['https://sites.google.com/view/Fun-Games/home', 'sites.google.com/view/fun-games'],
    ['https://lincoln.oak.k12.ca.us/', 'lincoln.oak.k12.ca.us'],
    ['http://93.184.216.34/', '93.184.216.34'],
    ['http://192.168.1.1/', null],
    ['http://172.20.0.4/', null],
    ['http://localhost:3000/', null],
    ['http://printer.local/', null],
    ['chrome://settings', null],
    ['nonsense', null],
  ];
  for (const [url, key] of cases) assert.equal(siteKey(url), key, url);
});

test('parseSiteInput keeps what the parent meant', () => {
  assert.equal(parseSiteInput(' Roblox.com '), 'roblox.com');
  assert.equal(parseSiteInput('https://www.roblox.com/home?x=1'), 'roblox.com');
  assert.equal(parseSiteInput('games.example.com'), 'games.example.com');
  assert.equal(parseSiteInput('https://sites.google.com/view/abc/page'), 'sites.google.com/view/abc');
  for (const bad of ['', 'roblox', 'two words.com', 'localhost', 'javascript:alert(1)', '192.168.0.1']) {
    assert.equal(parseSiteInput(bad), null, bad);
  }
});

test('pins: most specific wins, lookalikes do not match', () => {
  const p = policy({}, { pins: [['example.com', 'allow'], ['chat.example.com', 'block'], ['google.com', 'allow']] });
  assert.equal(findSitePin(p.overrides, 'https://www.example.com/x')?.decision, 'allow');
  assert.equal(findSitePin(p.overrides, 'https://eu.chat.example.com/')?.decision, 'block');
  assert.equal(findSitePin(p.overrides, 'https://notexample.com/'), null);
  assert.equal(findSitePin(p.overrides, 'https://example.com.evil.net/'), null);
  assert.equal(findSitePin(p.overrides, 'https://docs.google.com/')?.decision, 'allow');
  // Allowing Google must not allow every page anyone publishes on Google Sites.
  assert.equal(findSitePin(p.overrides, 'https://sites.google.com/view/unblocked'), null);
});

test('everything off does nothing', () => {
  const p = policy({ criteria: '' }, { pins: [['bad.com', 'block']] });
  assert.equal(webActive(p.web, WED_NOON), false);
  assert.equal(decide('https://bad.com', p).action, 'allow');
  assert.equal(decide('https://bad.com', { ...p, web: undefined }).action, 'allow');
});

test('block mode: unknown is held, verdicts apply, unsure stays closed', () => {
  const p = policy({ mode: 'block' }, { pins: [['good.com', 'allow'], ['bad.com', 'block']] });
  assert.deepEqual(decide('https://new.com/page', p), { action: 'check', site: 'new.com' });
  assert.equal(decide('https://new.com', p, { verdict: verdict('allow') }).action, 'allow');
  for (const [d, code] of [['block', 'ai'], ['unsure', 'unsure']] as const) {
    const r = decide('https://new.com', p, { verdict: verdict(d) });
    assert.ok(r.action === 'block' && r.code === code && r.canAsk);
  }
  assert.equal(decide('https://good.com', p, { verdict: verdict('block') }).action, 'allow');
  const pinned = decide('https://bad.com', p, { verdict: verdict('allow') });
  assert.ok(pinned.action === 'block' && pinned.code === 'pin');
  assert.equal(decide('https://family.example/', p, { exemptHosts: ['family.example'] }).action, 'allow');
});

test('monitor mode opens everything but pinned blocks', () => {
  const p = policy({ mode: 'monitor' }, { pins: [['bad.com', 'block']] });
  assert.deepEqual(decide('https://new.com', p), { action: 'allow', site: 'new.com', check: true });
  assert.deepEqual(decide('https://new.com', p, { verdict: verdict('block') }), { action: 'allow', site: 'new.com' });
  assert.equal(decide('https://bad.com', p).action, 'block');
});

test('pinned-only mode', () => {
  const p = policy({ mode: 'pinned' }, { pins: [['good.com', 'allow']] });
  assert.equal(decide('https://good.com', p).action, 'allow');
  const r = decide('https://new.com', p, { verdict: verdict('allow') });
  assert.ok(r.action === 'block' && r.code === 'not-listed');
});

test('YouTube keeps its own filter, minus the mobile-site hole', () => {
  const p = policy({ mode: 'block' });
  assert.equal(decide('https://www.youtube.com/watch?v=1', p).action, 'allow');
  assert.deepEqual(decide('https://m.youtube.com/watch?v=1', p), { action: 'rewrite', url: 'https://www.youtube.com/watch?v=1' });
  assert.equal(decide('https://music.youtube.com/', p).action, 'check');
  assert.equal(decide('https://m.youtube.com/', policy({ dailyLimitMinutes: 60 })).action, 'allow');
});

test('SafeSearch is forced once and leaves other pages alone', () => {
  const forced = safeSearchUrl('https://www.google.com/search?q=cats&safe=off');
  assert.equal(new URL(forced!).searchParams.get('safe'), 'active');
  assert.equal(safeSearchUrl(forced!), null);
  assert.ok(safeSearchUrl('https://www.google.co.uk/search?q=a'));
  assert.ok(safeSearchUrl('https://www.bing.com/images/search?q=a'));
  assert.ok(safeSearchUrl('https://duckduckgo.com/?q=a'));
  for (const u of ['https://docs.google.com/search?q=a', 'https://www.google.com/maps', 'https://google.evil.com/search?q=a', 'https://duckduckgo.com/']) {
    assert.equal(safeSearchUrl(u), null, u);
  }
});

test('downtime: overnight, week wrap, pinned exception', () => {
  const bedtime = { id: 'b', label: 'Bedtime', days: [6], start: '21:00', end: '07:00', allowPinned: false };
  const sat10pm = Date.UTC(2026, 8, 20, 5, 0); // Saturday 22:00 Pacific
  assert.equal(activeDowntime([bedtime], TZ, sat10pm)?.endsAt, sat10pm + 9 * HOUR);
  assert.ok(activeDowntime([bedtime], TZ, sat10pm + 8 * HOUR)); // Sunday 06:00, the week has wrapped
  assert.equal(activeDowntime([bedtime], TZ, sat10pm + 9 * HOUR), null); // 07:00 sharp
  assert.equal(minutesToDowntime([bedtime], TZ, sat10pm - 2 * HOUR), 60);

  const homework = { id: 'h', label: 'Homework', days: [3], start: '11:00', end: '13:00', allowPinned: true };
  const p = policy({ downtime: [homework] }, { pins: [['school.org', 'allow']] });
  const r = decide('https://games.com', p);
  assert.ok(r.action === 'block' && r.code === 'downtime' && r.label === 'Homework' && r.until === WED_NOON + HOUR);
  assert.equal(decide('https://school.org', p).action, 'allow');
  assert.equal(decide('https://www.youtube.com/', p).action, 'block');
  // A stricter window at the same time closes pinned sites too.
  const both = policy({ downtime: [homework, { ...homework, id: 'x', allowPinned: false }] }, { pins: [['school.org', 'allow']] });
  assert.equal(decide('https://school.org', both).action, 'block');
});

test('time limits: total, per site, weekend, bonus, midnight', () => {
  const usage = { date: '2026-09-16', total: 3600, bySite: { 'roblox.com': 1800 } };
  const total = policy({ dailyLimitMinutes: 60 });
  const r = decide('https://a.com', total, { usage });
  assert.ok(r.action === 'block' && r.code === 'limit');
  assert.equal(decide('https://a.com', { ...total, deviceBonusMinutes: 15 }, { usage }).action, 'allow');
  assert.equal(decide('https://a.com', total, { usage: { ...usage, date: '2026-09-15' } }).action, 'allow');

  const site = policy({ siteLimits: [{ site: 'roblox.com', minutes: 30 }] });
  assert.equal(decide('https://web.roblox.com/', site, { usage }).action, 'block');
  assert.equal(decide('https://a.com', site, { usage }).action, 'allow');

  const weekend = policy({ dailyLimitMinutes: 60, weekendDailyLimitMinutes: 120 });
  weekend.settings = { ...weekend.settings, schedule: { ...weekend.settings.schedule, enabled: true } };
  const sat = WED_NOON + 72 * HOUR;
  assert.equal(decide('https://a.com', weekend, { now: sat, usage: { ...usage, date: '2026-09-19' } }).action, 'allow');
});

test('a limit narrower than its site gets its own clock', () => {
  const s = policy({ siteLimits: [{ site: 'games.example.com', minutes: 10 }] });
  assert.equal(usageKey(s.web!.settings, 'https://games.example.com/x'), 'games.example.com');
  assert.equal(usageKey(s.web!.settings, 'https://www.example.com/x'), 'example.com');
  const usage = { date: '2026-09-16', total: 600, bySite: { 'games.example.com': 600 } };
  assert.equal(decide('https://games.example.com/', s, { usage }).action, 'block');
  assert.equal(decide('https://example.com/', s, { usage }).action, 'allow');
});

test('pause and "block today"', () => {
  const p = policy({});
  p.web!.pausedUntil = WED_NOON + 1000;
  assert.equal(webActive(p.web, WED_NOON), true);
  assert.equal(decide('https://a.com', p).action, 'block');
  assert.equal(decide('https://a.com', p, { now: WED_NOON + 1000 }).action, 'allow');

  const blocked = policy({ deviceBlockCoversWeb: true }, { deviceBlockAt: WED_NOON - 1 });
  assert.equal(decide('https://a.com', blocked).action, 'block');
  assert.equal(decide('https://a.com', blocked, { now: WED_NOON + 13 * HOUR }).action, 'allow'); // next day
  assert.equal(decide('https://a.com', policy({ dailyLimitMinutes: 600 }, { deviceBlockAt: WED_NOON - 1 })).action, 'allow');
});

test('timeLeft reports whichever comes first', () => {
  const p = policy({
    dailyLimitMinutes: 60,
    siteLimits: [{ site: 'roblox.com', minutes: 30 }],
    downtime: [{ id: 'd', label: 'Dinner', days: [3], start: '12:20', end: '13:00', allowPinned: false }],
  });
  const usage = { date: '2026-09-16', total: 1500, bySite: { 'roblox.com': 1500 } };
  assert.deepEqual(timeLeft(p, usage, 'https://roblox.com', WED_NOON), { seconds: 300, cause: 'site-limit', label: 'roblox.com' });
  assert.equal(timeLeft(p, usage, 'https://a.com', WED_NOON)?.cause, 'downtime');
});

test('normalizeWebSettings survives junk', () => {
  assert.deepEqual(normalizeWebSettings(null), DEFAULT_WEB_SETTINGS);
  const s = normalizeWebSettings({
    mode: 'nuke', dailyLimitMinutes: 'abc', verdictTtlDays: -4, maxNewChecksPerDay: 1e9,
    siteLimits: [{ site: 'WWW.Roblox.com', minutes: 30 }, { site: 'nope', minutes: 5 }, null],
    downtime: [{ days: [1, 1, 9], start: '9:00', end: '10:00' }, { days: [], start: '9:00', end: '10:00' }, { days: [1], start: '25:00', end: '1:00' }],
  });
  assert.equal(s.mode, 'off');
  assert.equal(s.dailyLimitMinutes, null);
  assert.equal(s.verdictTtlDays, 1);
  assert.equal(s.maxNewChecksPerDay, 5000);
  assert.deepEqual(s.siteLimits, [{ site: 'roblox.com', minutes: 30 }]);
  assert.equal(s.downtime.length, 1);
  assert.deepEqual(s.downtime[0].days, [1]);
});
