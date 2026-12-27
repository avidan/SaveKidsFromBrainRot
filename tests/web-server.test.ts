import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractEvidence } from '../backend/src/site';
import { setUpFamily, startServer } from './server';

const RULES = 'No gambling.';

async function family(web: Record<string, unknown> = {}) {
  const server = startServer();
  const f = await setUpFamily(server);
  if (Object.keys(web).length) {
    const r = await server.call('/dashboard/web', { method: 'PUT', token: f.parent, body: { criteria: RULES, ...web } });
    assert.equal(r.status, 200);
  }
  const evaluate = (site: string) => server.call('/evaluate/site', { token: f.device, body: { site } });
  return { server, ...f, evaluate };
}

test('a new deployment starts with website controls off', async () => {
  const { server, device } = await family();
  const { body } = await server.call('/policy', { token: device });
  assert.equal(body.web.settings.mode, 'off');
  assert.deepEqual([body.web.settings.downtime, body.web.settings.siteLimits, body.web.pausedUntil], [[], [], null]);
});

test('sites are judged by the website rules, not the YouTube criteria, and cached', async () => {
  const { server, parent, evaluate } = await family({ mode: 'block' });
  await server.call('/dashboard/policy', { method: 'PUT', token: parent, body: { criteria: 'BLOCK ALL YOUTUBE', settings: {} } });
  server.pages['news.com'] = '<title>News</title><p>Hello</p>';
  server.claude = () => ({ decision: 'allow', category: 'news', confidence: 0.9, reason: 'General news' });
  const first = await evaluate('www.news.com');
  assert.equal(first.body.site, 'news.com');
  assert.equal(first.body.verdict.decision, 'allow');
  assert.equal(server.claudeCalls.length, 1);
  assert.match(server.claudeCalls[0].system, /No gambling/);
  assert.doesNotMatch(server.claudeCalls[0].system, /BLOCK ALL YOUTUBE/);
  assert.match(server.claudeCalls[0].prompt, /Address: news\.com/);
  assert.match(server.claudeCalls[0].prompt, /Hello/);
  await evaluate('sub.news.com');
  assert.equal(server.claudeCalls.length, 1, 'second visit is free');
});

test('changing the website rules re-judges sites and leaves YouTube verdicts alone', async () => {
  const { server, parent, evaluate } = await family({ mode: 'block' });
  server.db.exec("INSERT INTO video_verdicts VALUES ('f','week','v','allow',1,'',1,NULL)");
  const before = (await server.call('/dashboard/policy', { token: parent })).body.updatedAt;
  await evaluate('a.com');
  await server.call('/dashboard/web', { method: 'PUT', token: parent, body: { safeSearch: true } });
  await evaluate('a.com');
  assert.equal(server.claudeCalls.length, 1, 'other settings do not');
  await server.call('/dashboard/web', { method: 'PUT', token: parent, body: { criteria: 'New rules' } });
  await evaluate('a.com');
  assert.equal(server.claudeCalls.length, 2);
  assert.equal((server.db.prepare('SELECT COUNT(*) n FROM video_verdicts').get() as any).n, 1);
  assert.equal((await server.call('/dashboard/policy', { token: parent })).body.updatedAt, before);
});

test('saving YouTube settings from an old dashboard tab cannot reset website controls', async () => {
  const { server, parent } = await family({ mode: 'block', dailyLimitMinutes: 60 });
  await server.call('/dashboard/policy', { method: 'PUT', token: parent, body: { criteria: 'x', settings: {} } });
  const { body } = await server.call('/dashboard/web', { token: parent });
  assert.deepEqual([body.web.settings.mode, body.web.settings.dailyLimitMinutes], ['block', 60]);
});

test('the filter cannot be turned on without rules', async () => {
  const { server, parent } = await family();
  const r = await server.call('/dashboard/web', { method: 'PUT', token: parent, body: { mode: 'block' } });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /website rules/);
});

test('pins beat the AI, settle the review item, and do not flush YouTube caches', async () => {
  const { server, parent, evaluate } = await family({ mode: 'block' });
  server.claude = () => ({ decision: 'unsure', category: 'other', confidence: 0.3, reason: 'Mixed' });
  await evaluate('mixed.com');
  const queue = (await server.call('/dashboard/review', { token: parent })).body.items;
  assert.deepEqual(queue.map((i: any) => [i.kind, i.targetId, i.source]), [['site', 'mixed.com', 'ai_unsure']]);
  const before = (await server.call('/dashboard/policy', { token: parent })).body.updatedAt;
  await server.call('/dashboard/overrides', { token: parent, body: { kind: 'site', targetId: 'https://www.Mixed.com/x', decision: 'allow' } });
  assert.equal((await evaluate('mixed.com')).body.verdict.source, 'override');
  assert.equal((await server.call('/dashboard/review', { token: parent })).body.items.length, 0);
  assert.equal((await server.call('/dashboard/policy', { token: parent })).body.updatedAt, before);
  const bad = await server.call('/dashboard/overrides', { token: parent, body: { kind: 'site', targetId: 'not a site', decision: 'allow' } });
  assert.equal(bad.status, 400);
});

test('monitor mode judges but never queues', async () => {
  const { server, parent, evaluate } = await family({ mode: 'monitor' });
  server.claude = () => ({ decision: 'unsure', category: 'other', confidence: 0.3, reason: 'Mixed' });
  await evaluate('mixed.com');
  assert.equal((await server.call('/dashboard/review', { token: parent })).body.items.length, 0);
});

test('AI failures are not remembered, and the daily budget caps calls', async () => {
  const { server, evaluate } = await family({ mode: 'block', maxNewChecksPerDay: 3 });
  server.claude = () => 500;
  const failed = await evaluate('a.com');
  assert.deepEqual([failed.body.verdict.decision, failed.body.verdict.source], ['unsure', 'default']);
  server.claude = () => ({ decision: 'allow', category: 'other', confidence: 1, reason: 'ok' });
  assert.equal((await evaluate('a.com')).body.verdict.decision, 'allow');
  await evaluate('b.com');
  const over = await evaluate('c.com');
  assert.equal(server.claudeCalls.length, 3);
  assert.deepEqual([over.body.verdict.decision, over.body.verdict.source], ['unsure', 'default']);
  assert.equal((await evaluate('b.com')).body.verdict.decision, 'allow', 'known sites keep working');
});

test('a kid can ask for a site; the parent is told once', async () => {
  const { server, parent, device } = await family({ mode: 'block' });
  await server.call('/dashboard/policy', {
    method: 'PUT', token: parent, body: { criteria: 'x', settings: { notifications: { ntfyTopic: 't', onKidRequest: true } } },
  });
  const ask = { events: [{ type: 'request_access', targetKind: 'site', targetId: 'fun.com', title: 'fun.com' }] };
  await server.call('/events', { token: device, body: ask });
  await server.call('/events', { token: device, body: ask });
  assert.equal(server.pushes.length, 1);
  const [item] = (await server.call('/dashboard/review', { token: parent })).body.items;
  await server.call(`/dashboard/review/${item.id}`, { token: parent, body: { action: 'allow' } });
  const { body } = await server.call('/policy', { token: device });
  assert.deepEqual(body.overrides.map((o: any) => [o.kind, o.targetId, o.decision]), [['site', 'fun.com', 'allow']]);
});

test('site report folds subdomains, adds time and verdicts; time stays out of the feed', async () => {
  const { server, parent, device, evaluate } = await family({ mode: 'monitor' });
  server.claude = () => ({ decision: 'block', category: 'gambling', confidence: 1, reason: 'Betting' });
  await evaluate('bet.com');
  await server.call('/events', {
    token: device,
    body: {
      events: [
        { type: 'site_visit', targetKind: 'site', targetId: 'bet.com', detail: { count: 2 } },
        { type: 'site_visit', targetKind: 'site', targetId: 'm.bet.com', detail: { count: 1 } },
        { type: 'site_time', targetKind: 'site', targetId: 'bet.com', detail: { seconds: 90 } },
        { type: 'site_time', targetKind: 'site', targetId: 'bet.com', detail: { seconds: 30 } },
      ],
    },
  });
  const { sites } = (await server.call('/dashboard/sites?days=7', { token: parent })).body;
  assert.equal(sites.length, 1);
  assert.deepEqual(
    [sites[0].host, sites[0].visits, sites[0].seconds, sites[0].decision, sites[0].deviceNames],
    ['bet.com', 3, 120, 'block', 'Laptop'],
  );
  assert.deepEqual((await server.call('/dashboard/web', { token: parent })).body.today, [{ deviceName: 'Laptop', secondsToday: 120 }]);
  const { events } = (await server.call('/dashboard/activity', { token: parent })).body;
  assert.equal(events.some((e: any) => e.type === 'site_time'), false);
});

test('export and import carry website controls; old backups leave them alone', async () => {
  const { server, parent } = await family({ mode: 'block', siteLimits: [{ site: 'roblox.com', minutes: 30 }] });
  await server.call('/dashboard/overrides', { token: parent, body: { kind: 'site', targetId: 'a.com', decision: 'block' } });
  const bundle = (await server.call('/dashboard/export', { token: parent })).body;
  await server.call('/dashboard/web', { method: 'PUT', token: parent, body: { mode: 'off', siteLimits: [] } });
  const { web, ...old } = bundle;
  await server.call('/dashboard/import', { token: parent, body: old });
  assert.equal((await server.call('/dashboard/web', { token: parent })).body.web.settings.mode, 'off');
  await server.call('/dashboard/import', { token: parent, body: bundle });
  const after = (await server.call('/dashboard/web', { token: parent })).body.web.settings;
  assert.deepEqual([after.mode, after.siteLimits.length], ['block', 1]);
  assert.equal((await server.call('/dashboard/overrides', { token: parent })).body.overrides[0].kind, 'site');
});

test('MCP: read, change and pause website controls; test any address', async () => {
  const { server, parent } = await family({ mode: 'off' });
  const key = (await server.call('/dashboard/api-keys', { token: parent, body: { name: 'k' } })).body.key;
  const tool = async (name: string, args = {}) => {
    const r = await server.call('/mcp', { token: key, body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } });
    return { error: r.body.result.isError, data: r.body.result.content[0].text };
  };
  assert.equal(JSON.parse((await tool('update_web_controls', { mode: 'monitor' })).data).settings.mode, 'monitor');
  assert.equal(JSON.parse((await tool('get_web_controls')).data).settings.criteria, RULES);
  assert.ok(JSON.parse((await tool('pause_web', { minutes: 10 })).data).pausedUntil > Date.now());
  assert.ok((await tool('pause_web', { minutes: 'x' })).error);
  await tool('resume_web');
  assert.equal(JSON.parse((await tool('get_web_controls')).data).pausedUntil, null);
  assert.equal(JSON.parse((await tool('test_url', { url: 'example.com' })).data).kind, 'site');
  assert.deepEqual(JSON.parse((await tool('get_sites')).data), []);
  assert.equal((await tool('update_web_controls', { criteria: '' })).error, true, 'blank rules with the filter on');
});

test('one family cannot see or change the other', async () => {
  const { server, parent } = await family({ mode: 'block' });
  for (const path of ['/dashboard/web', '/api/v1/web']) assert.equal((await server.call(path)).status, 401);
  assert.equal((await server.call('/evaluate/site', { token: parent, body: { site: 'a.com' } })).status, 401);
});

test('front-page evidence: readable text only', () => {
  const e = extractEvidence(`<html><head><title>A &amp; B</title><meta content="Fun &quot;games&quot;" name="description"></head>
    <body><script>ignore()</script><style>.x{}</style><!-- hidden --><h1>Welcome <b>all</b></h1><p>Play&nbsp;now</p></body></html>`);
  assert.deepEqual(e, { title: 'A & B', description: 'Fun "games"', headings: ['Welcome all'], textExcerpt: 'Welcome all Play now' });
});
