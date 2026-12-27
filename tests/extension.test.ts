// The real background script against the real Worker, in a pretend Chrome:
// tabs, alarms, storage and navigation events behave as documented, and a
// navigation the extension redirects away from never "loads".
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { setUpFamily, startServer, type Server } from './server';

const EXT = 'chrome-extension://skfbr/';
type Listener = (...args: any[]) => any;
const event = () => {
  const listeners: Listener[] = [];
  return { addListener: (l: Listener) => void listeners.push(l), fire: (...a: any[]) => listeners.map((l) => l(...a)) };
};
const flush = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};
/** Navigations the extension started, which the test has to see through. */
let moves: Promise<void>[] = [];
const settle = async () => {
  await flush();
  while (moves.length > 0) {
    await Promise.all(moves.splice(0));
    await flush();
  }
};

// ---------- pretend Chrome ----------

let clock = 0; // ms added to the real time
const realNow = Date.now.bind(Date);
Date.now = () => realNow() + clock;

interface Tab { id: number; url: string; active: boolean; audible: boolean; loads: string[]; nav: number }
const tabs = new Map<number, Tab>();
let storage: Record<string, any> = {};
let alarms = new Map<string, any>();
let popups: string[] = [];
let badge = '';
let idle = 'active';
let focused = true;

const onMessage = event();
const onAlarm = event();
const onBeforeNavigate = event();
const onCommitted = event();
const onUpdated = event();
const onActivated = event();

/** What the browser does when a tab heads somewhere, `redirect` being a server redirect. */
async function load(tab: Tab, url: string, redirect?: string): Promise<void> {
  const nav = ++tab.nav;
  onBeforeNavigate.fire({ tabId: tab.id, frameId: 0, url, documentLifecycle: 'active' });
  await flush();
  if (tab.nav !== nav) return; // replaced before it loaded
  tab.url = redirect ?? url;
  tab.loads.push(tab.url);
  onCommitted.fire({ tabId: tab.id, frameId: 0, url: tab.url, documentLifecycle: 'active' });
  onUpdated.fire(tab.id, { url: tab.url }, tab);
  await flush();
}

async function navigate(tab: Tab, url: string, redirect?: string): Promise<void> {
  await load(tab, url, redirect);
  await settle();
}

const none = event();
(globalThis as any).chrome = {
  storage: {
    local: {
      get: async (k: string | string[]) =>
        structuredClone(Object.fromEntries([k].flat().filter((x) => x in storage).map((x) => [x, storage[x]]))),
      set: async (o: object) => void Object.assign(storage, structuredClone(o)),
      remove: async (k: string | string[]) => [k].flat().forEach((x) => delete storage[x]),
      clear: async () => void (storage = {}),
    },
    managed: { get: async () => ({}) },
    onChanged: none,
  },
  alarms: {
    create: (n: string, o: object) => void alarms.set(n, o),
    get: async (n: string) => alarms.get(n),
    clear: async (n: string) => alarms.delete(n),
    onAlarm,
  },
  runtime: { onInstalled: none, onStartup: none, onMessage, getURL: (p: string) => EXT + p },
  tabs: {
    onUpdated, onActivated, onRemoved: none,
    query: async (q: any) => [...tabs.values()].filter((t) => q.active === undefined || t.active === q.active),
    get: async (id: number) => tabs.get(id),
    update: async (id: number, { url }: { url: string }) => {
      const tab = tabs.get(id);
      if (!tab) throw new Error('No tab');
      moves.push(load(tab, url));
    },
  },
  webNavigation: { onBeforeNavigate, onCommitted },
  windows: {
    getLastFocused: async () => ({ id: 1, focused }),
    create: async ({ url }: { url: string }) => void popups.push(url),
  },
  idle: { queryState: async () => idle },
  action: { setBadgeText: async ({ text }: { text: string }) => void (badge = text), setBadgeBackgroundColor: async () => undefined },
};

const send = (message: object): Promise<any> => new Promise((resolve) => void onMessage.fire(message, {}, resolve));

function openTab(active = true): Tab {
  if (active) for (const t of tabs.values()) t.active = false;
  const tab: Tab = { id: tabs.size + 1, url: 'about:blank', active, audible: false, loads: [], nav: 0 };
  tabs.set(tab.id, tab);
  return tab;
}
const gated = (tab: Tab) => (tab.url.startsWith(`${EXT}gate.html`) ? new URL(tab.url).searchParams.get('u') : null);

/** What gate.html does when it loads: ask, and move on if the answer is yes. */
async function gate(tab: Tab, resync = false): Promise<any> {
  const url = gated(tab);
  assert.ok(url, `expected the gate, got ${tab.url}`);
  const r = await send({ type: 'CHECK_SITE', url, resync });
  if (r.open) await navigate(tab, r.url);
  return r;
}
/** One 30-second alarm. */
async function tickOnce(): Promise<void> {
  clock += 30_000;
  onAlarm.fire({ name: 'skfbr-web-tick' });
  await settle();
}
const sites = (tab: Tab) => tab.loads.filter((u) => u.startsWith('http'));
const siteCalls = () => server.requests.filter((r) => r.path === '/evaluate/site');

// ---------- a fresh family per test ----------

let server: Server;
let parent: string;
let deviceId: string;
const setWeb = (body: object) => server.call('/dashboard/web', { method: 'PUT', token: parent, body: { criteria: 'rules', ...body } });
const pin = (targetId: string, decision: string) =>
  server.call('/dashboard/overrides', { token: parent, body: { kind: 'site', targetId, decision } });
const sync = async () => {
  await send({ type: 'SYNC_POLICY' });
  await settle();
};

await import('../extension/src/background');

beforeEach(async () => {
  tabs.clear();
  storage = {};
  alarms = new Map();
  popups = [];
  badge = '';
  idle = 'active';
  focused = true;
  clock += 24 * 3_600_000; // past any retry timers from the last test
  server = startServer();
  const f = await setUpFamily(server);
  parent = f.parent;
  deviceId = f.deviceId;
  storage.config = { backendUrl: 'https://family.example', deviceToken: f.device, deviceId, deviceName: 'Laptop' };
  await sync();
});

test('controls off: nothing is held, asked or timed', async () => {
  const tab = openTab();
  await navigate(tab, 'https://anything.com/');
  assert.deepEqual(sites(tab), ['https://anything.com/']);
  assert.equal(siteCalls().length, 0);
  assert.equal(alarms.has('skfbr-web-tick'), false);
  await tickOnce();
  assert.equal(storage.webUsage, undefined);
});

test('an unpaired device does nothing', async () => {
  storage = {};
  const tab = openTab();
  await navigate(tab, 'https://anything.com/');
  assert.deepEqual(sites(tab), ['https://anything.com/']);
});

test('block mode: a new site is held, then opens; the second visit is instant', async () => {
  await setWeb({ mode: 'block' });
  await sync();
  const tab = openTab();
  const url = 'https://www.good.com/private/page?q=secret#frag';
  await navigate(tab, url);
  assert.deepEqual(sites(tab), [], 'nothing loads before the check');
  assert.equal(gated(tab), url);
  assert.equal((await gate(tab)).open, true);
  assert.equal(tab.url, url, 'the exact address comes back');
  assert.deepEqual(siteCalls().map((r) => r.body), [{ site: 'good.com' }], 'only the site name leaves the device');
  assert.doesNotMatch(JSON.stringify(server.claudeCalls), /secret|private/);

  await navigate(tab, 'https://sub.good.com/other');
  assert.equal(tab.url, 'https://sub.good.com/other');
  assert.equal(siteCalls().length, 1);
});

test('blocked and unsure sites stay closed; asking and allowing opens them', async () => {
  await setWeb({ mode: 'block' });
  await sync();
  server.claude = () => ({ decision: 'block', category: 'gambling', confidence: 1, reason: 'Betting' });
  const tab = openTab();
  await navigate(tab, 'https://bet.com/');
  const r = await gate(tab);
  assert.deepEqual([r.open, r.code, r.canAsk, r.unanswered], [false, 'ai', true, false]);
  await gate(tab);
  assert.equal(server.claudeCalls.length, 1);

  await send({ type: 'REQUEST_ACCESS', targetKind: 'site', targetId: r.site, title: r.site });
  const [item] = (await server.call('/dashboard/review', { token: parent })).body.items;
  await server.call(`/dashboard/review/${item.id}`, { token: parent, body: { action: 'allow' } });
  assert.equal((await gate(tab, true)).open, true);
  assert.deepEqual(sites(tab), ['https://bet.com/']);
});

test('a redirect to another site is checked where it lands', async () => {
  await setWeb({ mode: 'block' });
  await pin('short.link', 'allow');
  await sync();
  const tab = openTab();
  await navigate(tab, 'https://short.link/abc', 'https://surprise.com/');
  assert.equal(gated(tab), 'https://surprise.com/');
});

test('server unreachable: unknown stays closed, known still works, fail-open opens', async () => {
  await setWeb({ mode: 'block' });
  await sync();
  const tab = openTab();
  await navigate(tab, 'https://known.com/');
  await gate(tab);
  server.online = false;
  await navigate(tab, 'https://known.com/again');
  assert.equal(tab.url, 'https://known.com/again');
  await navigate(tab, 'https://unknown.com/');
  const r = await gate(tab);
  assert.deepEqual([r.open, r.code, r.unanswered], [false, 'unsure', true]);

  storage.policy.settings.failMode = 'open';
  clock += 6 * 60_000;
  assert.equal((await gate(tab)).open, true);
  assert.equal(tab.url, 'https://unknown.com/', 'and it is not sent back to the gate in a loop');
});

test('an AI outage does not turn the waiting page into a stream of AI calls', async () => {
  await setWeb({ mode: 'block' });
  await sync();
  server.claude = () => 500;
  const tab = openTab();
  await navigate(tab, 'https://new.com/');
  for (let i = 0; i < 10; i++) {
    assert.equal((await gate(tab)).unanswered, true);
    clock += 15_000;
  }
  assert.equal(server.claudeCalls.length, 1);
  server.claude = () => ({ decision: 'allow', category: 'other', confidence: 1, reason: 'ok' });
  assert.equal((await gate(tab, true)).open, true, '"Check again" asks right away');
});

test('several tabs on one new site share one check', async () => {
  await setWeb({ mode: 'block' });
  await sync();
  const all = [openTab(), openTab(), openTab()];
  await Promise.all(all.map((t, i) => navigate(t, `https://new.com/${i}`)));
  await Promise.all(all.map((t) => gate(t)));
  assert.equal(siteCalls().length, 1);
  assert.deepEqual(all.map((t) => t.url), ['https://new.com/0', 'https://new.com/1', 'https://new.com/2']);
});

test('rules changed on the server before this device synced: the new answer still counts', async () => {
  await setWeb({ mode: 'block' });
  await sync();
  await setWeb({ mode: 'block', criteria: 'newer rules' });
  const tab = openTab();
  await navigate(tab, 'https://good.com/');
  assert.equal((await gate(tab)).open, true);
});

test('monitor mode: opens at once, judges in the background', async () => {
  await setWeb({ mode: 'monitor' });
  await sync();
  server.claude = () => ({ decision: 'block', category: 'gambling', confidence: 1, reason: 'Betting' });
  const tab = openTab();
  await navigate(tab, 'https://bet.com/');
  await navigate(tab, 'https://bet.com/2');
  assert.deepEqual(sites(tab), ['https://bet.com/', 'https://bet.com/2']);
  assert.equal(server.claudeCalls.length, 1);
});

test('turning blocking on catches pages already open, without checking every old tab', async () => {
  const front = openTab();
  await navigate(front, 'https://one.com/');
  const back = openTab(false);
  await navigate(back, 'https://two.com/');
  const banned = openTab(false);
  await navigate(banned, 'https://bad.com/');
  await setWeb({ mode: 'block' });
  await pin('bad.com', 'block');
  await sync();
  assert.equal(gated(front), 'https://one.com/');
  assert.equal(gated(banned), 'https://bad.com/');
  assert.equal(back.url, 'https://two.com/');
  back.active = true;
  onActivated.fire({ tabId: back.id });
  await settle();
  assert.equal(gated(back), 'https://two.com/');
});

test('a new block closes the open page within about a minute', async () => {
  await setWeb({ mode: 'block' });
  await sync();
  const tab = openTab();
  await navigate(tab, 'https://game.com/');
  await gate(tab);
  await pin('game.com', 'block');
  await tickOnce();
  await tickOnce();
  assert.equal(gated(tab), 'https://game.com/');
  assert.equal((await gate(tab)).code, 'pin');
});

test('SafeSearch: rewritten once, no loop when the site drops it', async () => {
  await setWeb({ safeSearch: true });
  await sync();
  const tab = openTab();
  await navigate(tab, 'https://www.google.com/search?q=cats');
  assert.deepEqual(sites(tab), ['https://www.google.com/search?q=cats&safe=active']);
  await navigate(tab, 'https://www.google.com/search?q=cats&safe=active', 'https://www.google.com/search?q=cats');
  assert.equal(tab.url, 'https://www.google.com/search?q=cats');
});

test('the clock counts attention, warns, closes at the limit, and bonus reopens', async () => {
  await setWeb({ dailyLimitMinutes: 10 });
  await sync();
  assert.ok(alarms.has('skfbr-web-tick'));
  const tab = openTab();
  await navigate(tab, 'https://game.com/');
  for (let i = 0; i < 4; i++) await tickOnce();
  assert.ok(Math.abs(storage.webUsage.total - 120) <= 2, String(storage.webUsage.total));

  idle = 'idle';
  await tickOnce();
  focused = false;
  idle = 'active';
  await tickOnce();
  assert.ok(storage.webUsage.total <= 122, 'away or in another app is free');
  tab.audible = true;
  idle = 'idle';
  await tickOnce();
  assert.ok(storage.webUsage.total >= 148, 'watching without touching anything counts');
  tab.audible = false;
  idle = 'active';
  focused = true;
  clock += 3 * 3_600_000; // lid closed
  await tickOnce();
  assert.ok(storage.webUsage.total <= 184, 'sleep is not browsing');

  while (storage.webUsage.total < 305) await tickOnce();
  assert.equal(popups.length, 1, 'one notice, at five minutes left');
  assert.match(popups[0], /notice\.html\?m=5&why=limit/);
  assert.match(badge, /^[45]m$/);
  while (!gated(tab)) await tickOnce();
  assert.ok(storage.webUsage.total >= 598 && storage.webUsage.total < 640);
  assert.equal((await gate(tab)).code, 'limit');
  assert.equal(popups.length, 1);

  const { body } = await server.call('/dashboard/web', { token: parent });
  assert.ok(body.today[0].secondsToday >= 300, 'the parent sees the time');
  await server.call(`/dashboard/devices/${deviceId}/extend`, { token: parent, body: { minutes: 15 } });
  assert.equal((await gate(tab, true)).open, true);
});

test('pause closes everything, YouTube too, and lifts by itself', async () => {
  await setWeb({ mode: 'monitor' });
  await sync();
  const yt = openTab();
  await navigate(yt, 'https://www.youtube.com/watch?v=1');
  await server.call('/dashboard/web/pause', { token: parent, body: { minutes: 10 } });
  await tickOnce();
  await tickOnce();
  const r = await gate(yt);
  assert.deepEqual([r.code, r.canAsk], ['paused', false]);
  clock += 10 * 60_000;
  assert.equal((await gate(yt)).open, true);
});

test('revoking a device ends enforcement but keeps the day\'s clock', async () => {
  await setWeb({ mode: 'pinned', dailyLimitMinutes: 60 });
  await sync();
  await pin('ok.com', 'allow');
  await sync();
  const tab = openTab();
  await navigate(tab, 'https://ok.com/');
  await tickOnce();
  await server.call(`/dashboard/devices/${deviceId}`, { method: 'DELETE', token: parent });
  await sync();
  assert.equal(storage.config, undefined);
  assert.ok(storage.webUsage.total > 0);
  assert.equal(alarms.has('skfbr-web-tick'), false);
  await navigate(tab, 'https://anything.com/');
  assert.equal(tab.url, 'https://anything.com/');
});
