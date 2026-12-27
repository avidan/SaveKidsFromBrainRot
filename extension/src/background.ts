import type {
  ChannelMeta,
  EvaluateChannelsResponse,
  EvaluateVideoResponse,
  EventInput,
  Policy,
  Verdict,
} from '../../shared/types';
import type {
  BgRequest,
  ChannelVerdictsResponse,
  HeartbeatResponse,
  PairResult,
  StateResponse,
  VideoVerdictResponse,
} from './messages';
import { fetchVideoData } from './metadata';
import { ext } from './ext';
import { activeMode, localDate } from '../../shared/schedule';
import { dailyWebLimitMinutes, type WebUsage } from '../../shared/web';
import { checkForGate, onPolicy, startWebControls } from './web';

interface Config {
  backendUrl: string;
  deviceToken: string;
  deviceId: string;
  deviceName: string;
}

interface Usage {
  date: string; // YYYY-MM-DD local
  seconds: number;
}

const HEARTBEAT_SECONDS = 30;
/**
 * Max watch time credited for a single heartbeat gap. Covers a suspended
 * laptop / restarted service worker without banking phantom hours.
 */
const HEARTBEAT_MAX_CATCHUP_MS = 90_000;
const POLICY_ALARM = 'skfbr-policy-sync';

// ---------- storage helpers ----------

async function get<T>(key: string): Promise<T | null> {
  const obj = await ext.storage.local.get(key);
  return (obj[key] as T) ?? null;
}
async function set(key: string, value: unknown): Promise<void> {
  await ext.storage.local.set({ [key]: value });
}

// Local verdict caches are scoped by criteria mode ('week' | 'weekend'),
// mirroring the server's per-mode caches: a schedule flip never serves stale
// verdicts and never throws warm ones away. When the family has no weekend
// criteria, everything runs under 'week'.
function cacheMode(policy: Policy | null): 'week' | 'weekend' {
  if (!policy?.weekendCriteria?.trim()) return 'week';
  return policy.activeMode === 'weekend' ? 'weekend' : 'week';
}

// Bound local verdict caches: keep the freshest N entries.
const MAX_CACHE_ENTRIES = 3000;
function pruneCache(cache: Record<string, Verdict>): Record<string, Verdict> {
  const entries = Object.entries(cache);
  if (entries.length <= MAX_CACHE_ENTRIES) return cache;
  entries.sort((a, b) => b[1].evaluatedAt - a[1].evaluatedAt);
  return Object.fromEntries(entries.slice(0, MAX_CACHE_ENTRIES));
}

function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// ---------- backend client ----------

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const config = await get<Config>('config');
  if (!config) throw new Error('not-paired');
  const res = await fetch(`${config.backendUrl.replace(/\/$/, '')}${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${config.deviceToken}`,
      ...(init?.headers ?? {}),
    },
  });
  if (!res.ok) throw new Error(`backend ${res.status}`);
  return (await res.json()) as T;
}

async function postEvents(events: EventInput[]): Promise<void> {
  try {
    await api('/events', { method: 'POST', body: JSON.stringify({ events }) });
  } catch {
    // Activity logging is best-effort; never break enforcement over it.
  }
}

// ---------- site visit reporting ----------
// Every main navigation (any site, not just YouTube) is aggregated per
// hostname and reported in batches, so the dashboard can show which sites
// the device visits. Deliberately hostname-only — full URLs can carry
// search queries and document titles the report doesn't need.
//
// Requires the "tabs" permission (Chrome shows "Read your browsing
// history"). On Safari the tabs API hides URLs without per-site grants, so
// `changeInfo.url` never arrives there and this quietly reports nothing.

const SITES_FLUSH_MAX = 25; // report early if many distinct hosts accumulate
const tabLastHost = new Map<number, string>();

async function recordSiteVisit(host: string): Promise<void> {
  if (!(await get<Config>('config'))?.deviceToken) return; // not paired yet
  const pending = (await get<Record<string, number>>('pendingSites')) ?? {};
  pending[host] = (pending[host] ?? 0) + 1;
  await set('pendingSites', pending);
  if (Object.keys(pending).length >= SITES_FLUSH_MAX) void flushSiteVisits();
}

async function flushSiteVisits(): Promise<void> {
  const pending = (await get<Record<string, number>>('pendingSites')) ?? {};
  const entries = Object.entries(pending);
  if (entries.length === 0) return;
  await set('pendingSites', {});
  await postEvents(
    entries.map(([host, count]) => ({
      type: 'site_visit' as const,
      targetKind: 'site' as const,
      targetId: host,
      title: host,
      detail: { count },
    })),
  );
}

ext.tabs?.onUpdated?.addListener((tabId, changeInfo) => {
  if (!changeInfo.url) return;
  let host: string;
  try {
    const u = new URL(changeInfo.url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return;
    host = u.hostname.replace(/^www\./, '');
  } catch {
    return;
  }
  // Only count hostname changes, not every SPA URL mutation within a site.
  if (tabLastHost.get(tabId) === host) return;
  tabLastHost.set(tabId, host);
  void recordSiteVisit(host);
});
ext.tabs?.onRemoved?.addListener((tabId) => {
  tabLastHost.delete(tabId);
});

// ---------- policy sync ----------

async function syncPolicy(): Promise<Policy | null> {
  const policy = await fetchPolicy();
  await onPolicy(policy).catch(() => undefined);
  return policy;
}

async function fetchPolicy(): Promise<Policy | null> {
  try {
    const policy = await api<Policy>('/policy');
    const previous = await get<Policy>('policy');
    if (previous && previous.updatedAt !== policy.updatedAt) {
      // Policy changed (criteria edits clear server caches too) — drop local caches.
      await ext.storage.local.remove([
        'channelVerdicts',
        'videoVerdicts',
        'channelVerdicts:week',
        'videoVerdicts:week',
        'channelVerdicts:weekend',
        'videoVerdicts:weekend',
      ]);
    }
    await set('policy', policy);
    return policy;
  } catch (e) {
    // A parent revoked this device from the dashboard: the token is dead
    // (server answers 401), so unpair cleanly. Network failures and server
    // errors keep enforcing the last-synced policy instead.
    if (e instanceof Error && e.message === 'backend 401') {
      // Parent revoked this device → self-unpair. Preserve today's screen-time
      // counter across the wipe: a transient 401 on a managed Mac re-pairs
      // itself within an alarm cycle, and without this the kid would be handed
      // a fresh daily allowance every time that happens.
      const keep = await ext.storage.local.get(['usage', 'lastBeat', 'webUsage']);
      await ext.storage.local.clear();
      if (Object.keys(keep).length) await ext.storage.local.set(keep);
      return null;
    }
    return get<Policy>('policy'); // offline: keep enforcing the last-synced policy
  }
}

// MDM/enterprise deployments (Mosyle etc.) push backendUrl + a pre-minted
// deviceToken via Chrome managed storage — adopt it so devices self-pair
// with zero on-device setup.
async function adoptManagedConfig(): Promise<void> {
  try {
    const managed = await ext.storage.managed.get(['backendUrl', 'deviceToken', 'deviceName']);
    const backendUrl = typeof managed.backendUrl === 'string' ? managed.backendUrl.trim() : '';
    const deviceToken = typeof managed.deviceToken === 'string' ? managed.deviceToken.trim() : '';
    if (!backendUrl || !deviceToken) return;
    const existing = await get<Config>('config');
    if (existing?.deviceToken === deviceToken && existing?.backendUrl === backendUrl.replace(/\/$/, '')) return;
    const config: Config = {
      backendUrl: backendUrl.replace(/\/$/, ''),
      deviceToken,
      deviceId: 'managed',
      deviceName: typeof managed.deviceName === 'string' ? managed.deviceName : 'Managed device',
    };
    await set('config', config);
    await syncPolicy();
  } catch {
    // storage.managed unavailable (no policy pushed) — manual pairing still works.
  }
}

ext.storage.onChanged.addListener((_changes, area) => {
  if (area === 'managed') void adoptManagedConfig();
});

// Periodic policy sync. Chrome provides chrome.alarms; Safari's support varies
// by version, so fall back to a plain interval in the background context there
// (Safari uses a background page rather than a service worker for us, so the
// interval survives; the content-script heartbeat also refreshes the policy
// every 60s while a YouTube tab is open, which is the enforcement-critical path).
function schedulePolicySync(): void {
  if (ext.alarms?.create) {
    ext.alarms.create(POLICY_ALARM, { periodInMinutes: 5 });
  } else {
    setInterval(() => {
      void adoptManagedConfig().then(() => syncPolicy());
      void flushSiteVisits();
    }, 5 * 60_000);
  }
}

ext.runtime.onInstalled.addListener(() => {
  schedulePolicySync();
  void adoptManagedConfig().then(() => syncPolicy());
});
ext.runtime.onStartup.addListener(() => {
  schedulePolicySync();
  void adoptManagedConfig().then(() => syncPolicy());
});
ext.alarms?.onAlarm.addListener((alarm) => {
  // Re-adopt managed config first: if anything cleared local pairing on a
  // managed device, this heals it within one alarm cycle instead of waiting
  // for a Chrome restart.
  if (alarm.name === POLICY_ALARM) {
    void adoptManagedConfig().then(() => syncPolicy());
    void flushSiteVisits();
  }
});

// ---------- verdict logic ----------

function failVerdict(policy: Policy | null, reason: string): Verdict {
  const failOpen = policy?.settings.failMode === 'open';
  return {
    decision: failOpen ? 'allow' : 'unsure',
    confidence: 0,
    reason,
    evaluatedAt: Date.now(),
    source: 'default',
  };
}

function overrideVerdict(policy: Policy | null, kind: 'channel' | 'video', targetId: string): Verdict | null {
  const o = policy?.overrides.find((x) => x.kind === kind && x.targetId === targetId);
  if (!o) return null;
  return {
    decision: o.decision,
    confidence: 1,
    reason: o.note || 'Set by parent',
    evaluatedAt: o.createdAt,
    source: 'override',
  };
}

async function evaluateChannelsHandler(channels: ChannelMeta[]): Promise<ChannelVerdictsResponse> {
  const policy = await get<Policy>('policy');
  const cacheKey = `channelVerdicts:${cacheMode(policy)}`;
  const cache = (await get<Record<string, Verdict>>(cacheKey)) ?? {};
  const ttlMs = (policy?.settings.channelTtlDays ?? 30) * 24 * 60 * 60 * 1000;

  const out: Record<string, Verdict> = {};
  const misses: ChannelMeta[] = [];
  for (const ch of channels) {
    const override = overrideVerdict(policy, 'channel', ch.channelId);
    if (override) {
      out[ch.channelId] = override;
      continue;
    }
    const cached = cache[ch.channelId];
    if (cached && Date.now() - cached.evaluatedAt < ttlMs) {
      out[ch.channelId] = cached;
      continue;
    }
    misses.push(ch);
  }

  if (misses.length > 0) {
    try {
      const resp = await api<EvaluateChannelsResponse>('/evaluate/channels', {
        method: 'POST',
        body: JSON.stringify({ channels: misses }),
      });
      for (const [id, verdict] of Object.entries(resp.verdicts)) {
        out[id] = verdict;
        cache[id] = verdict;
      }
      await set(cacheKey, pruneCache(cache));
    } catch {
      const fallback = failVerdict(policy, 'Could not reach the family server');
      for (const ch of misses) out[ch.channelId] = fallback;
    }
  }
  return { verdicts: out };
}

async function evaluateVideoHandler(
  videoId: string,
  channelRef?: string,
  pageTitle?: string,
): Promise<VideoVerdictResponse> {
  const policy = await get<Policy>('policy');

  // Local override fast paths (server enforces the same rules).
  const videoOverride = overrideVerdict(policy, 'video', videoId);
  if (videoOverride) return { verdict: videoOverride };
  if (channelRef) {
    const chOverride = overrideVerdict(policy, 'channel', channelRef);
    if (chOverride?.decision === 'block') return { verdict: chOverride };
  }

  const cacheKey = `videoVerdicts:${cacheMode(policy)}`;
  const cache = (await get<Record<string, Verdict>>(cacheKey)) ?? {};
  const cached = cache[videoId];
  const videoTtlMs = (policy?.settings.videoTtlDays ?? 90) * 24 * 60 * 60 * 1000;
  if (cached && Date.now() - cached.evaluatedAt < videoTtlMs) return { verdict: cached };

  const fetched = await fetchVideoData(videoId);
  const meta = fetched?.meta ?? {
    videoId,
    title: pageTitle ?? '(title unavailable)',
    channelId: channelRef,
  };
  // Prefer the handle observed in the page DOM so the channel-verdict cache
  // (keyed by handle on feed pages) is consulted as the prior.
  if (channelRef) meta.channelId = channelRef;

  try {
    const resp = await api<EvaluateVideoResponse>('/evaluate/video', {
      method: 'POST',
      body: JSON.stringify({ video: meta, transcriptExcerpt: fetched?.transcriptExcerpt }),
    });
    cache[videoId] = resp.verdict;
    await set(cacheKey, pruneCache(cache));
    return { verdict: resp.verdict };
  } catch {
    return { verdict: failVerdict(policy, 'Could not reach the family server') };
  }
}

// ---------- timer ----------

// Parents expect a pause to land fast, so while any YouTube tab is heartbeating
// we refresh the policy every minute instead of waiting for the 5-minute alarm.
// In-memory is fine: a service-worker restart just means one extra refresh.
const POLICY_REFRESH_MS = 60_000;
let lastPolicyRefresh = 0;

async function heartbeat(playing: boolean): Promise<HeartbeatResponse> {
  if (Date.now() - lastPolicyRefresh > POLICY_REFRESH_MS) {
    lastPolicyRefresh = Date.now();
    await syncPolicy();
  }
  const policy = await get<Policy>('policy');
  const pausedUntil = policy?.pausedUntil && policy.pausedUntil > Date.now() ? policy.pausedUntil : null;
  // Window mode drives the daily limit. Recompute it on-device from the
  // schedule rather than trusting policy.activeMode: that field is frozen at
  // the last successful sync, so a laptop that last synced on the weekend
  // would otherwise enforce the (looser) weekend cap deep into the week.
  // Cache mode still follows the server's baked-in mode so verdict-cache keys
  // stay aligned with what the server cached.
  const windowMode = policy ? activeMode(policy.settings) : 'week';
  const activeMode_ = cacheMode(policy);
  // Weekend can carry its own daily limit; null falls back to the week limit.
  const baseLimitMinutes =
    windowMode === 'weekend'
      ? policy?.settings.weekendDailyLimitMinutes ?? policy?.settings.dailyLimitMinutes ?? null
      : policy?.settings.dailyLimitMinutes ?? null;
  // Parent-granted "more time" for this device today rides on the policy.
  const limitMinutes =
    baseLimitMinutes === null ? null : baseLimitMinutes + (policy?.deviceBonusMinutes ?? 0);

  // Reset the counter at midnight in the FAMILY timezone (matching the
  // server's bonus/day accounting), not the device's local midnight.
  const dayKey = policy?.settings.schedule?.timezone
    ? localDate(policy.settings.schedule.timezone)
    : today();
  let usage = (await get<Usage>('usage')) ?? { date: dayKey, seconds: 0 };
  if (usage.date !== dayKey) usage = { date: dayKey, seconds: 0 }; // midnight reset

  // Credit actual elapsed time instead of a fixed 30s: a suspended laptop or
  // a killed service worker can gap heartbeats, and the old fixed increment
  // silently undercounted those stretches. The catch-up is capped so a long
  // gap (kid wasn't necessarily watching) can't bank phantom hours.
  const nowMs = Date.now();
  const lastBeat = (await get<number>('lastBeat')) ?? 0;
  if (playing) {
    const elapsedMs = lastBeat > 0 ? Math.min(nowMs - lastBeat, HEARTBEAT_MAX_CATCHUP_MS) : HEARTBEAT_SECONDS * 1000;
    usage.seconds += Math.max(1, Math.round(elapsedMs / 1000));
    await set('usage', usage);
    // Report time to the activity feed every 5 minutes of watching.
    if (usage.seconds % 300 < HEARTBEAT_SECONDS) {
      void postEvents([{ type: 'time_used', detail: { secondsToday: usage.seconds } }]);
    }
  }
  await set('lastBeat', nowMs);

  const distractions = policy?.settings.distractions;
  const quietFiltering = policy?.settings.quietFiltering ?? true;
  const timeWarningMinutes = policy?.settings.timeWarningMinutes ?? null;
  // A parent block ("done for today" / wind-down countdown) caps remaining
  // time even when no daily limit is configured.
  const blockAt = policy?.deviceBlockAt ?? null;
  const limitRemaining = limitMinutes === null ? null : Math.max(0, limitMinutes * 60 - usage.seconds);
  let remainingSeconds = limitRemaining;
  if (blockAt !== null) {
    const untilBlock = Math.max(0, Math.ceil((blockAt - nowMs) / 1000));
    remainingSeconds = remainingSeconds === null ? untilBlock : Math.min(remainingSeconds, untilBlock);
  }
  return { remainingSeconds, pausedUntil, activeMode: activeMode_, distractions, quietFiltering, timeWarningMinutes, blockAt };
}

async function webRemaining(policy: Policy): Promise<number | null> {
  const limit = dailyWebLimitMinutes(policy, Date.now());
  if (limit === null) return null;
  const usage = await get<WebUsage>('webUsage');
  const used = usage?.date === localDate(policy.settings.schedule.timezone) ? usage.total : 0;
  return Math.max(0, limit * 60 - used);
}

// ---------- pairing ----------

async function pair(backendUrl: string, code: string, deviceName: string): Promise<PairResult> {
  try {
    const url = backendUrl.replace(/\/$/, '');
    const res = await fetch(`${url}/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, deviceName }),
    });
    const data = (await res.json()) as { deviceToken?: string; deviceId?: string; error?: string };
    if (!res.ok || !data.deviceToken) return { ok: false, error: data.error ?? `HTTP ${res.status}` };
    const config: Config = { backendUrl: url, deviceToken: data.deviceToken, deviceId: data.deviceId!, deviceName };
    await set('config', config);
    await syncPolicy();
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'Network error' };
  }
}

startWebControls({ get, set, api, postEvents, syncPolicy });

// ---------- message router ----------

ext.runtime.onMessage.addListener((message: BgRequest, _sender, sendResponse) => {
  void (async () => {
    switch (message.type) {
      case 'GET_STATE': {
        const config = await get<Config>('config');
        const hb = await heartbeat(false); // may refresh the policy — read it after
        const policy = await get<Policy>('policy');
        const state: StateResponse = {
          paired: !!config,
          backendUrl: config?.backendUrl ?? null,
          deviceName: config?.deviceName ?? null,
          policy,
          remainingSeconds: hb.remainingSeconds,
          webRemainingSeconds: policy ? await webRemaining(policy) : null,
        };
        sendResponse(state);
        break;
      }
      case 'EVALUATE_CHANNELS':
        sendResponse(await evaluateChannelsHandler(message.channels));
        break;
      case 'EVALUATE_VIDEO':
        sendResponse(await evaluateVideoHandler(message.videoId, message.channelRef, message.pageTitle));
        break;
      case 'HEARTBEAT':
        sendResponse(await heartbeat(message.playing));
        break;
      case 'REQUEST_ACCESS':
        await postEvents([
          { type: 'request_access', targetKind: message.targetKind, targetId: message.targetId, title: message.title },
        ]);
        sendResponse({ ok: true });
        break;
      case 'REPORT_BLOCKED':
        await postEvents([
          { type: 'blocked', targetKind: message.targetKind, targetId: message.targetId, title: message.title },
        ]);
        sendResponse({ ok: true });
        break;
      case 'REPORT_WATCHED':
        await postEvents([
          { type: 'watched', targetKind: 'video', targetId: message.videoId, title: message.title },
        ]);
        sendResponse({ ok: true });
        break;
      case 'CHECK_SITE':
        sendResponse(await checkForGate(message.url, message.resync ?? false));
        break;
      case 'SYNC_POLICY':
        await syncPolicy();
        sendResponse({ ok: true });
        break;
      case 'PAIR':
        sendResponse(await pair(message.backendUrl, message.code, message.deviceName));
        break;
      // Deliberately no UNPAIR handler: removal is a parent action (revoke in
      // the dashboard), detected via 401 in syncPolicy.
    }
  })();
  return true; // async sendResponse
});
