// Website controls on the device: holds a page until its site passes, closes
// the browser for pause / downtime / time limits, and keeps the browsing clock.
//
// How a page is held: the background watches navigations and points the tab at
// our own gate page (gate.html) instead. That needs no access to page content
// and no host permissions, so the extension never reads what's on a site, and
// updating to this version doesn't trigger a new permission prompt
// (`webNavigation` shares the "browsing history" warning `tabs` already has).
//
// Nothing here runs unless a parent turned a website control on: with
// everything off, `webActive` is false and every entry point returns at once.

import type { EvaluateSiteResponse, EventInput, Policy, SiteVerdict } from '../../shared/types';
import {
  decideWeb,
  siteKey,
  timeLeft,
  usageKey,
  webActive,
  type WebDecision,
  type WebUsage,
} from '../../shared/web';
import { localDate } from '../../shared/schedule';
import { ext } from './ext';
import type { SiteCheckResponse } from './messages';

export interface WebDeps {
  get<T>(key: string): Promise<T | null>;
  set(key: string, value: unknown): Promise<void>;
  api<T>(path: string, init?: RequestInit): Promise<T>;
  postEvents(events: EventInput[]): Promise<void>;
  syncPolicy(): Promise<Policy | null>;
}

const TICK_ALARM = 'skfbr-web-tick';
const TICK_SECONDS = 30; // the shortest alarm Chrome allows
/** Most time one tick may book: covers a late alarm, not a laptop that slept. */
const TICK_MAX_CREDIT_SECONDS = 60;
const POLICY_REFRESH_MS = 55_000;
const TIME_FLUSH_MS = 5 * 60_000;
/** Fail-open families: how long a site stays open after the server couldn't be asked. */
const GRACE_MS = 10 * 60_000;
/** Monitor mode: wait this long before asking again about a site that got no answer. */
const RETRY_MS = 5 * 60_000;
const MAX_VERDICTS = 3000;

/** `rules` is the rulesUpdatedAt the verdict was made under; a mismatch is a miss. */
interface CachedVerdict {
  verdict: SiteVerdict;
  rules: number;
}

let deps: WebDeps;

// ---------- state ----------

const inflight = new Map<string, Promise<SiteVerdict>>();
const retryAfter = new Map<string, number>();
const lastRewrite = new Map<number, { url: string; at: number }>();

// Storage has no transactions: two pages finishing at once would each write
// back their own copy of the cache. Run read-modify-writes one at a time.
let queue: Promise<unknown> = Promise.resolve();
function locked<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.catch(() => undefined);
  return run;
}

async function cachedVerdict(site: string, policy: Policy): Promise<SiteVerdict | null> {
  const entry = (await deps.get<Record<string, CachedVerdict>>('siteVerdicts'))?.[site];
  if (!entry || !policy.web || entry.rules !== policy.web.rulesUpdatedAt) return null;
  const ttl = policy.web.settings.verdictTtlDays * 24 * 60 * 60 * 1000;
  return Date.now() - entry.verdict.evaluatedAt < ttl ? entry.verdict : null;
}

async function exemptHosts(): Promise<string[]> {
  const backendUrl = (await deps.get<{ backendUrl: string }>('config'))?.backendUrl;
  try {
    return backendUrl ? [new URL(backendUrl).hostname] : [];
  } catch {
    return [];
  }
}

/** `answer`: a verdict just received, used instead of looking in the cache. */
async function decide(url: string, policy: Policy, answer?: SiteVerdict): Promise<WebDecision> {
  const site = siteKey(url);
  if (!site) return { action: 'allow', site: null };
  const now = Date.now();
  const [verdict, usage, grace, exempt] = await Promise.all([
    answer ?? cachedVerdict(site, policy),
    deps.get<WebUsage>('webUsage'),
    deps.get<Record<string, number>>('siteGrace'),
    exemptHosts(),
  ]);
  return decideWeb({
    url,
    policy,
    now,
    usage,
    verdict,
    grace: policy.settings.failMode === 'open' && (grace?.[site] ?? 0) > now,
    exemptHosts: exempt,
  });
}

function unreachable(reason: string): SiteVerdict {
  return { decision: 'unsure', confidence: 0, reason, evaluatedAt: Date.now(), source: 'default', category: 'other' };
}

/** Ask the server about a site. Concurrent callers share one request. */
function askServer(site: string, policy: Policy): Promise<SiteVerdict> {
  const running = inflight.get(site);
  if (running) return running;
  const request = (async (): Promise<SiteVerdict> => {
    let verdict: SiteVerdict;
    try {
      const resp = await deps.api<EvaluateSiteResponse>('/evaluate/site', {
        method: 'POST',
        body: JSON.stringify({ site }),
        signal: AbortSignal.timeout(60_000),
      });
      verdict = resp.verdict;
      // Only the AI's own answers are kept. Pins are read from the policy, and
      // a non-answer (server up, AI down) has to be asked again.
      if (verdict.source === 'ai') {
        await locked(async () => {
          const cache = (await deps.get<Record<string, CachedVerdict>>('siteVerdicts')) ?? {};
          cache[resp.site] = { verdict, rules: resp.rulesUpdatedAt };
          const entries = Object.entries(cache);
          await deps.set(
            'siteVerdicts',
            entries.length <= MAX_VERDICTS
              ? cache
              : Object.fromEntries(
                  entries
                    .sort((a, b) => b[1].verdict.evaluatedAt - a[1].verdict.evaluatedAt)
                    .slice(0, MAX_VERDICTS),
                ),
          );
        });
      }
    } catch {
      verdict = unreachable('Could not reach the family server');
    }
    if (verdict.source === 'default') {
      retryAfter.set(site, Date.now() + RETRY_MS);
      if (policy.settings.failMode === 'open') {
        await locked(async () => {
          const now = Date.now();
          const grace = Object.fromEntries(
            Object.entries((await deps.get<Record<string, number>>('siteGrace')) ?? {}).filter(([, t]) => t > now),
          );
          await deps.set('siteGrace', { ...grace, [site]: now + GRACE_MS });
        });
      }
    }
    return verdict;
  })().finally(() => inflight.delete(site));
  inflight.set(site, request);
  return request;
}

// ---------- the gate ----------

function gateUrl(url: string): string {
  return `${ext.runtime.getURL('gate.html')}?u=${encodeURIComponent(url)}`;
}

async function sendTab(tabId: number, url: string): Promise<void> {
  try {
    await ext.tabs.update(tabId, { url });
  } catch {
    // Tab closed in the meantime.
  }
}

/** Decide about a page a tab is opening (or showing) and act on it. */
async function guard(tabId: number, url: string, opts: { sweeping?: boolean; active?: boolean } = {}): Promise<void> {
  if (!/^https?:/i.test(url)) return;
  const policy = await deps.get<Policy>('policy');
  if (!policy || !webActive(policy.web, Date.now())) return;
  const d = await decide(url, policy);
  switch (d.action) {
    case 'allow':
      if (d.check && d.site && (retryAfter.get(d.site) ?? 0) < Date.now()) void askServer(d.site, policy);
      return;
    case 'rewrite': {
      if (opts.sweeping) return;
      // If the site strips the parameter again, don't fight it in a loop.
      const last = lastRewrite.get(tabId);
      if (last?.url === d.url && Date.now() - last.at < 5000) return;
      lastRewrite.set(tabId, { url: d.url, at: Date.now() });
      return sendTab(tabId, d.url);
    }
    case 'check':
      // A background tab from before the rules came on waits until it's looked
      // at, so restoring fifty tabs doesn't mean fifty AI checks.
      if (opts.sweeping && !opts.active) return;
      return sendTab(tabId, gateUrl(url));
    case 'block':
      return sendTab(tabId, gateUrl(url));
  }
}

/** The gate page's question: may this address open now? */
export async function checkForGate(url: string, resync: boolean): Promise<SiteCheckResponse> {
  if (resync) await deps.syncPolicy();
  const policy = await deps.get<Policy>('policy');
  // No policy = not paired (any more): nothing to enforce.
  if (!policy || !webActive(policy.web, Date.now())) return { open: true, url };
  let d = await decide(url, policy);
  let unanswered = false;
  if (d.action === 'check') {
    // The gate asks again every few seconds while it's on screen; don't turn
    // one unanswered question into an AI call each time.
    const wait = !resync && (retryAfter.get(d.site) ?? 0) > Date.now();
    const verdict = wait ? unreachable('Waiting to try again') : await askServer(d.site, policy);
    unanswered = verdict.source === 'default';
    d = await decide(url, policy, verdict);
  }
  if (d.action === 'rewrite') return { open: true, url: d.url };
  if (d.action !== 'block') return { open: true, url };
  return {
    open: false,
    site: d.site,
    code: d.code,
    label: d.label,
    until: d.until,
    canAsk: d.canAsk,
    unanswered,
  };
}

// ---------- the clock ----------

async function lookedAtTab(): Promise<chrome.tabs.Tab | null> {
  const win = await ext.windows.getLastFocused();
  const [tab] = await ext.tabs.query({ active: true, windowId: win.id });
  if (!tab?.url) return null;
  if (tab.audible) return tab; // watching something without touching the keyboard
  if (!win.focused) return null;
  return (await ext.idle.queryState(60)) === 'active' ? tab : null;
}

async function bookTime(policy: Policy, tab: chrome.tabs.Tab | null): Promise<WebUsage> {
  return locked(async () => {
    const now = Date.now();
    const today = localDate(policy.settings.schedule.timezone, now);
    let usage = await deps.get<WebUsage>('webUsage');
    if (!usage || usage.date !== today) usage = { date: today, total: 0, bySite: {} };
    const last = (await deps.get<number>('webLastTick')) ?? 0;
    await deps.set('webLastTick', now);
    const key = tab?.url && policy.web ? usageKey(policy.web.settings, tab.url) : null;
    if (key) {
      const gap = Math.round((now - last) / 1000);
      const seconds = gap > 0 && gap <= TICK_MAX_CREDIT_SECONDS ? gap : TICK_SECONDS;
      usage.total += seconds;
      usage.bySite[key] = (usage.bySite[key] ?? 0) + seconds;
      const pending = (await deps.get<Record<string, number>>('pendingSiteTime')) ?? {};
      pending[key] = (pending[key] ?? 0) + seconds;
      await deps.set('pendingSiteTime', pending);
      await deps.set('webUsage', usage);
    }
    return usage;
  });
}

async function flushTime(): Promise<void> {
  const entries = await locked(async () => {
    const pending = Object.entries((await deps.get<Record<string, number>>('pendingSiteTime')) ?? {});
    if (pending.length > 0) await deps.set('pendingSiteTime', {});
    await deps.set('webLastFlush', Date.now());
    return pending;
  });
  if (entries.length === 0) return;
  await deps.postEvents(
    entries.map(([site, seconds]) => ({
      type: 'site_time' as const,
      targetKind: 'site' as const,
      targetId: site,
      title: site,
      detail: { seconds },
    })),
  );
}

/** Countdown: a number on the toolbar icon, plus one small notice window. */
async function warn(policy: Policy, usage: WebUsage, tab: chrome.tabs.Tab | null): Promise<void> {
  const threshold = policy.settings.timeWarningMinutes;
  const left = timeLeft(policy, usage, tab?.url ?? null, Date.now());
  const soon = threshold !== null && left !== null && left.seconds > 0 && left.seconds <= threshold * 60;
  const minutes = soon ? Math.ceil(left.seconds / 60) : 0;
  await ext.action?.setBadgeText?.({ text: soon ? `${minutes}m` : '' });
  if (!soon || !tab) return;
  const today = localDate(policy.settings.schedule.timezone);
  const id = `${today}:${left.cause}:${left.label ?? ''}`;
  const shown = (await deps.get<string[]>('webNotices')) ?? [];
  if (shown.includes(id)) return;
  await deps.set('webNotices', [...shown.filter((s) => s.startsWith(today)), id]);
  await ext.action?.setBadgeBackgroundColor?.({ color: '#ea580c' });
  const what = left.label ? `&site=${encodeURIComponent(left.label)}` : '';
  await ext.windows
    ?.create({
      url: `${ext.runtime.getURL('notice.html')}?m=${minutes}&why=${left.cause}${what}`,
      type: 'popup',
      focused: false,
      width: 380,
      height: 190,
    })
    .catch(() => undefined);
}

/** Every 30 seconds while a website control is on. Exported for tests. */
export async function tick(): Promise<void> {
  let policy = await deps.get<Policy>('policy');
  if (!policy || !webActive(policy.web, Date.now())) return;
  const tab = await lookedAtTab().catch(() => null);
  const usage = await bookTime(policy, tab);

  // A parent's pause or block should land within about a minute, not wait for
  // the 5-minute sync. Skip it while nobody is at the computer.
  const lastSync = (await deps.get<number>('webLastSync')) ?? 0;
  if (tab && Date.now() - lastSync > POLICY_REFRESH_MS) {
    await deps.set('webLastSync', Date.now());
    policy = await deps.syncPolicy();
    if (!policy || !webActive(policy.web, Date.now())) return;
  }

  await sweep();
  await warn(policy, usage, tab).catch(() => undefined);
  if (Date.now() - ((await deps.get<number>('webLastFlush')) ?? 0) > TIME_FLUSH_MS) await flushTime();
}

/** Re-check what's already open: rules change and clocks run out under open tabs. */
async function sweep(): Promise<void> {
  const tabs = await ext.tabs.query({});
  await Promise.all(
    tabs.map((t) => (t.id !== undefined && t.url ? guard(t.id, t.url, { sweeping: true, active: t.active }) : undefined)),
  );
}

/** Called after every policy sync: run the clock only while there's a reason to. */
export async function onPolicy(policy: Policy | null): Promise<void> {
  if (!ext.alarms?.create) return; // Safari: website controls are Chrome-only
  const running = await ext.alarms.get(TICK_ALARM);
  const wanted = !!policy && webActive(policy.web, Date.now());
  if (wanted && !running) {
    ext.alarms.create(TICK_ALARM, { periodInMinutes: TICK_SECONDS / 60 });
    await sweep();
  } else if (!wanted && running) {
    await ext.alarms.clear(TICK_ALARM);
    await ext.action?.setBadgeText?.({ text: '' });
    await flushTime();
  }
}

export function startWebControls(d: WebDeps): void {
  deps = d;
  // Three views of the same event, because each one misses something: the first
  // fires before the request goes out, the second sees where redirects ended
  // up, the third covers pages that change address without loading.
  ext.webNavigation?.onBeforeNavigate.addListener((e) => {
    if (e.frameId === 0 && (e.documentLifecycle ?? 'active') === 'active') void guard(e.tabId, e.url);
  });
  ext.webNavigation?.onCommitted.addListener((e) => {
    if (e.frameId === 0 && (e.documentLifecycle ?? 'active') === 'active') void guard(e.tabId, e.url);
  });
  ext.tabs?.onUpdated?.addListener((tabId, change) => {
    if (change.url) void guard(tabId, change.url);
  });
  ext.tabs?.onActivated?.addListener(({ tabId }) => {
    void (async () => {
      const tab = await ext.tabs.get(tabId).catch(() => null);
      if (tab?.url) await guard(tabId, tab.url, { sweeping: true, active: true });
    })();
  });
  ext.tabs?.onRemoved?.addListener((tabId) => {
    lastRewrite.delete(tabId);
  });
  ext.alarms?.onAlarm.addListener((alarm) => {
    if (alarm.name === TICK_ALARM) void tick();
  });
}
