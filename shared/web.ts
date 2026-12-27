// Website-control rules, shared by the backend and the extension so the
// dashboard's preview, the server's verdict keys and the on-device enforcement
// can never disagree. Pure functions only: no storage, no network, no clock
// except the one passed in.

import type {
  DowntimeWindow,
  Override,
  Policy,
  SiteTimeLimit,
  SiteVerdict,
  WebFilterMode,
  WebPolicy,
  WebSettings,
} from './types';
import { DEFAULT_WEB_SETTINGS } from './types';
import { activeMode, localDate, parseHHMM, weekMinutesIn } from './schedule';

/** Starting text for the website rules; the dashboard offers it, never applies it. */
export const EXAMPLE_WEB_CRITERIA = `ALLOW: school and learning, reference, general news, hobbies, sports, cooking, crafts, coding, music, ordinary shopping, and everyday tools (search, email, maps, documents, school logins, file storage). Games made for kids are fine if they have no gambling and no chat with strangers.

BLOCK: sexual content or nudity; gore or real violence; gambling, betting, loot-box and skin-trading sites; hate; alcohol, vaping and drugs; dating; random or anonymous chat; AI companions and role-play bots; social networks and endless short-video feeds; pirated movies, shows or games; and anything whose purpose is getting around filters (proxies, VPNs, "unblocked games" sites).

If a site hosts other people's content and the good and the bad are mixed, answer unsure so I can decide.`;

// ---------- sites ----------
// A "site" is what a verdict or a pin applies to. Usually that's the
// registrable domain (news.example.com → example.com), so one site costs one
// AI check. Two exceptions: hosting platforms, where every subdomain belongs to
// someone else, and a few giants whose subdomains are different products.

/** Every subdomain is a different owner's site. */
const HOSTING_SUFFIXES = [
  'github.io',
  'gitlab.io',
  'netlify.app',
  'vercel.app',
  'web.app',
  'firebaseapp.com',
  'pages.dev',
  'workers.dev',
  'herokuapp.com',
  'glitch.me',
  'replit.app',
  'replit.dev',
  'repl.co',
  'onrender.com',
  'fly.dev',
  'surge.sh',
  'blogspot.com',
  'wordpress.com',
  'wixsite.com',
  'weebly.com',
  'webflow.io',
  'neocities.org',
  'itch.io',
  'tumblr.com',
  'substack.com',
  'ngrok.io',
  'ngrok-free.app',
  'trycloudflare.com',
  'azurewebsites.net',
  'cloudfront.net',
  'amazonaws.com',
  'appspot.com',
  'translate.goog', // Google Translate's page proxy: www-example-com.translate.goog
];

/** One owner, but the subdomains are different products worth separate answers. */
const SPLIT_DOMAINS = ['google.com', 'yahoo.com', 'youtube.com', 'archive.org', 'live.com', 'microsoft.com', 'apple.com'];

/** Hosts where even the hostname isn't enough: anyone can publish under a path. */
const PATH_KEYED_HOST = 'sites.google.com';

const SECOND_LEVEL = new Set(['co', 'com', 'org', 'net', 'ac', 'gov', 'edu', 'or', 'ne', 'go', 'sch', 'gob', 'nom', 'id', 'me', 'ltd', 'plc']);

function endsWithDomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

export function normalizeHost(host: string): string {
  return host.toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
}

function isIp(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith('[');
}

/** The home network and the machine itself: printers, routers, dev servers. */
export function isLocalHost(host: string): boolean {
  if (!host.includes('.') && !host.startsWith('[')) return true; // "localhost", "printer"
  if (/\.(local|localhost|lan|home|internal|test)$/.test(host) || host.endsWith('.home.arpa')) return true;
  if (host.startsWith('[')) return /^\[(::1|f[cd][0-9a-f]{2}:.*|fe80:.*)\]$/.test(host);
  const m = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 127 || a === 10 || a === 0 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
}

function siteKeyForHost(rawHost: string): string {
  const host = normalizeHost(rawHost);
  if (isIp(host)) return host;
  const labels = host.split('.');
  for (const suffix of HOSTING_SUFFIXES) {
    if (host.endsWith(`.${suffix}`)) {
      return labels.slice(-(suffix.split('.').length + 1)).join('.');
    }
  }
  if (SPLIT_DOMAINS.some((d) => endsWithDomain(host, d))) return host;
  // foo.k12.ca.us and friends: school districts share state suffixes.
  if (host.endsWith('.us') && labels.length > 3) return host;
  const tld = labels[labels.length - 1];
  const twoPart = tld.length === 2 && labels.length >= 3 && SECOND_LEVEL.has(labels[labels.length - 2]);
  return labels.slice(twoPart ? -3 : -2).join('.');
}

/** The site a page belongs to, or null for pages no site rule applies to. */
export function siteKey(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  const host = normalizeHost(u.hostname);
  if (!host || isLocalHost(host)) return null;
  if (host === PATH_KEYED_HOST) {
    const [first, second] = u.pathname.split('/').filter(Boolean);
    return first && second ? `${host}/${first}/${second}`.toLowerCase() : host;
  }
  return siteKeyForHost(host);
}

/**
 * Turn what a parent typed ("Roblox.com", "https://www.roblox.com/home",
 * "games.example.com") into a pin/limit target. Keeps a subdomain they typed:
 * pinning games.example.com is allowed to be narrower than example.com.
 */
export function parseSiteInput(input: string): string | null {
  const text = input.trim().toLowerCase();
  if (!text || /\s/.test(text)) return null;
  let u: URL;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  const host = normalizeHost(u.hostname);
  if (!host.includes('.') || isLocalHost(host)) return null;
  if (host === PATH_KEYED_HOST) return siteKey(u.href);
  return host;
}

/** Does a pin or limit on `target` cover the page at host/path? */
function targetCovers(target: string, host: string, path: string): boolean {
  const slash = target.indexOf('/');
  const targetHost = slash === -1 ? target : target.slice(0, slash);
  if (host === PATH_KEYED_HOST) {
    // A pin on google.com must not open every page anyone publishes there.
    if (targetHost !== PATH_KEYED_HOST) return false;
    return slash === -1 || `${host}${path}/`.toLowerCase().startsWith(`${target}/`);
  }
  return slash === -1 && endsWithDomain(host, targetHost);
}

function pageParts(url: string): { host: string; path: string } | null {
  try {
    const u = new URL(url);
    return { host: normalizeHost(u.hostname), path: u.pathname.replace(/\/$/, '') };
  } catch {
    return null;
  }
}

/** The parent's pin for this page, most specific first; null when there is none. */
export function findSitePin(overrides: Override[], url: string): Override | null {
  const page = pageParts(url);
  if (!page) return null;
  let best: Override | null = null;
  for (const o of overrides) {
    if (o.kind !== 'site' || !targetCovers(o.targetId, page.host, page.path)) continue;
    if (!best || o.targetId.length > best.targetId.length) best = o;
  }
  return best;
}

/** YouTube pages the extension's own video filter already covers. */
export function isFilteredYouTube(url: string): boolean {
  const page = pageParts(url);
  return !!page && ['youtube.com', 'm.youtube.com', 'youtu.be'].includes(page.host);
}

// ---------- SafeSearch ----------

const GOOGLE_HOST = /^google\.(com|[a-z]{2}|com?\.[a-z]{2})$/;

/** The same search with strict SafeSearch on, or null if it's already on / not a search. */
export function safeSearchUrl(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const host = normalizeHost(u.hostname);
  let param: [string, string] | null = null;
  if (GOOGLE_HOST.test(host) && /^\/(search|images|imghp)/.test(u.pathname)) param = ['safe', 'active'];
  else if (host === 'bing.com' && /\/search/.test(u.pathname)) param = ['adlt', 'strict'];
  else if (host === 'duckduckgo.com' && u.searchParams.has('q')) param = ['kp', '1'];
  else if (/(^|\.)search\.yahoo\.com$/.test(host) && /search/.test(u.pathname)) param = ['vm', 'r'];
  if (!param || u.searchParams.get(param[0]) === param[1]) return null;
  u.searchParams.set(param[0], param[1]);
  return u.href;
}

// ---------- downtime ----------

const WEEK_MINUTES = 7 * 24 * 60;

function windowSpan(w: DowntimeWindow): { start: number; length: number } {
  const start = parseHHMM(w.start);
  const end = parseHHMM(w.end);
  return { start, length: end > start ? end - start : end + 24 * 60 - start };
}

function safeWeekMinutes(timezone: string, at: number): number {
  try {
    return weekMinutesIn(timezone, at);
  } catch {
    return weekMinutesIn('UTC', at);
  }
}

/**
 * The downtime window in force now, and when it lifts. When several overlap,
 * a strict one (pinned sites closed too) wins, then the one that ends last.
 */
export function activeDowntime(
  windows: DowntimeWindow[],
  timezone: string,
  at: number,
): { window: DowntimeWindow; endsAt: number } | null {
  if (windows.length === 0) return null;
  const nowW = safeWeekMinutes(timezone, at);
  let best: { window: DowntimeWindow; endsAt: number } | null = null;
  for (const w of windows) {
    const { start, length } = windowSpan(w);
    for (const day of w.days) {
      const into = (nowW - (day * 24 * 60 + start) + WEEK_MINUTES) % WEEK_MINUTES;
      if (into >= length) continue;
      const endsAt = Math.floor(at / 60_000) * 60_000 + (length - into) * 60_000;
      const stricter = best && best.window.allowPinned && !w.allowPinned;
      const sameLater = best && best.window.allowPinned === w.allowPinned && endsAt > best.endsAt;
      if (!best || stricter || sameLater) best = { window: w, endsAt };
    }
  }
  return best;
}

/** Minutes until the next downtime window opens, or null if none this week. */
export function minutesToDowntime(windows: DowntimeWindow[], timezone: string, at: number): number | null {
  if (windows.length === 0) return null;
  const nowW = safeWeekMinutes(timezone, at);
  let min: number | null = null;
  for (const w of windows) {
    for (const day of w.days) {
      const until = (day * 24 * 60 + windowSpan(w).start - nowW + WEEK_MINUTES) % WEEK_MINUTES;
      if (min === null || until < min) min = until;
    }
  }
  return min;
}

// ---------- time ----------

/** Browsing time on this device today. Kept on the device; resets at family midnight. */
export interface WebUsage {
  date: string; // YYYY-MM-DD, family timezone
  total: number; // seconds
  bySite: Record<string, number>;
}

export function dailyWebLimitMinutes(policy: Policy, at: number): number | null {
  const s = policy.web?.settings;
  if (!s) return null;
  const base =
    activeMode(policy.settings, at) === 'weekend'
      ? s.weekendDailyLimitMinutes ?? s.dailyLimitMinutes
      : s.dailyLimitMinutes;
  return base === null ? null : base + (policy.deviceBonusMinutes ?? 0);
}

function siteLimitFor(limits: SiteTimeLimit[], url: string): SiteTimeLimit | null {
  const page = pageParts(url);
  if (!page) return null;
  let best: SiteTimeLimit | null = null;
  for (const l of limits) {
    if (!targetCovers(l.site, page.host, page.path)) continue;
    if (!best || l.site.length > best.site.length) best = l;
  }
  return best;
}

/** Seconds spent today on everything a limit covers (roblox.com covers web.roblox.com). */
function usageForLimit(usage: WebUsage, limit: SiteTimeLimit): number {
  let seconds = 0;
  for (const [site, s] of Object.entries(usage.bySite)) {
    const slash = site.indexOf('/');
    const host = slash === -1 ? site : site.slice(0, slash);
    const path = slash === -1 ? '' : site.slice(slash);
    if (targetCovers(limit.site, host, path)) seconds += s;
  }
  return seconds;
}

/**
 * The key time is booked under. A limit narrower than the site (a limit on
 * games.example.com while example.com is the site) needs its own bucket, or
 * its time would disappear into the parent site's.
 */
export function usageKey(settings: WebSettings, url: string): string | null {
  const key = siteKey(url);
  if (!key) return null;
  const limit = siteLimitFor(settings.siteLimits, url);
  return limit && limit.site.length > key.length ? limit.site : key;
}

// ---------- the decision ----------

export type WebBlockCode =
  | 'paused' // parent pressed pause on everything
  | 'device' // "block today" / wind-down reached
  | 'downtime' // scheduled window
  | 'limit' // daily browsing total used up
  | 'site-limit' // this site's daily minutes used up
  | 'pin' // parent pinned it as blocked
  | 'not-listed' // pinned-only mode and it isn't pinned
  | 'ai' // the AI said no
  | 'unsure'; // the AI wasn't sure, or couldn't be asked

export type WebDecision =
  /** `check`: open it, but have the AI look at it too (monitor mode). */
  | { action: 'allow'; site: string | null; check?: boolean }
  | { action: 'rewrite'; url: string }
  /** Nothing known about this site yet: hold it and ask the server. */
  | { action: 'check'; site: string }
  | { action: 'block'; site: string; code: WebBlockCode; label?: string; until?: number; canAsk: boolean };

export interface WebDecisionInput {
  url: string;
  policy: Policy;
  now: number;
  usage: WebUsage | null;
  /** Cached verdict for this page's site under the current rules, if any. */
  verdict: SiteVerdict | null;
  /** The site was let through because the AI couldn't be reached (fail-open families). */
  grace?: boolean;
  /** Hosts that must always work: the family's own server. */
  exemptHosts?: string[];
}

/** Is any website control in use? When false the extension does nothing extra. */
export function webActive(web: WebPolicy | undefined, now: number): boolean {
  if (!web) return false;
  const s = web.settings;
  return (
    s.mode !== 'off' ||
    s.safeSearch ||
    s.dailyLimitMinutes !== null ||
    s.weekendDailyLimitMinutes !== null ||
    s.siteLimits.length > 0 ||
    s.downtime.length > 0 ||
    s.deviceBlockCoversWeb ||
    (web.pausedUntil !== null && web.pausedUntil > now)
  );
}

/**
 * One answer for one page. Order matters: whole-browser stops first (pause,
 * done-for-today, downtime, time), then what the parent pinned, then the AI.
 */
export function decideWeb(input: WebDecisionInput): WebDecision {
  const { url, policy, now, verdict } = input;
  const web = policy.web;
  const site = siteKey(url);
  if (!web || !site) return { action: 'allow', site };
  const page = pageParts(url)!;
  if (input.exemptHosts?.some((h) => normalizeHost(h) === page.host)) return { action: 'allow', site };

  const s = web.settings;
  const tz = policy.settings.schedule.timezone;

  if (web.pausedUntil !== null && web.pausedUntil > now) {
    return { action: 'block', site, code: 'paused', until: web.pausedUntil, canAsk: false };
  }
  const blockAt = policy.deviceBlockAt ?? null;
  // Expires at family midnight, also when the device can't reach the server.
  if (s.deviceBlockCoversWeb && blockAt !== null && blockAt <= now && localDate(tz, blockAt) === localDate(tz, now)) {
    return { action: 'block', site, code: 'device', canAsk: false };
  }

  const pin = findSitePin(policy.overrides, url);
  const downtime = activeDowntime(s.downtime, tz, now);
  if (downtime && !(downtime.window.allowPinned && pin?.decision === 'allow')) {
    return {
      action: 'block',
      site,
      code: 'downtime',
      label: downtime.window.label,
      until: downtime.endsAt,
      canAsk: false,
    };
  }

  const usage = input.usage?.date === localDate(tz, now) ? input.usage : null;
  const limit = dailyWebLimitMinutes(policy, now);
  if (limit !== null && (usage?.total ?? 0) >= limit * 60) {
    return { action: 'block', site, code: 'limit', canAsk: false };
  }
  const siteLimit = siteLimitFor(s.siteLimits, url);
  if (siteLimit && (usage ? usageForLimit(usage, siteLimit) : 0) >= siteLimit.minutes * 60) {
    return { action: 'block', site, code: 'site-limit', label: siteLimit.site, canAsk: false };
  }

  const safe = s.safeSearch ? safeSearchUrl(url) : null;
  if (s.mode === 'off') return safe ? { action: 'rewrite', url: safe } : { action: 'allow', site };

  if (pin?.decision === 'block') return { action: 'block', site, code: 'pin', canAsk: true };
  if (isFilteredYouTube(url)) {
    // The Chrome build only filters www.youtube.com; its mobile site would be a hole.
    if (page.host === 'm.youtube.com') {
      const u = new URL(url);
      u.hostname = 'www.youtube.com';
      return { action: 'rewrite', url: u.href };
    }
    return { action: 'allow', site };
  }
  const open: WebDecision = safe ? { action: 'rewrite', url: safe } : { action: 'allow', site };
  if (pin?.decision === 'allow') return open;

  if (s.mode === 'pinned') return { action: 'block', site, code: 'not-listed', canAsk: true };
  if (s.mode === 'monitor') return safe || verdict ? open : { action: 'allow', site, check: true };

  if (input.grace) return open;
  if (!verdict) return { action: 'check', site };
  if (verdict.decision === 'allow') return open;
  return { action: 'block', site, code: verdict.decision === 'block' ? 'ai' : 'unsure', canAsk: true };
}

/**
 * Seconds until this page would close for a time reason (daily total, site
 * limit, downtime, wind-down) and which one comes first. null = no such thing ahead.
 */
export function timeLeft(
  policy: Policy,
  usageIn: WebUsage | null,
  url: string | null,
  now: number,
): { seconds: number; cause: 'limit' | 'site-limit' | 'downtime' | 'device'; label?: string } | null {
  const s = policy.web?.settings;
  if (!s) return null;
  const tz = policy.settings.schedule.timezone;
  const usage = usageIn?.date === localDate(tz, now) ? usageIn : null;
  const candidates: Array<NonNullable<ReturnType<typeof timeLeft>>> = [];
  const limit = dailyWebLimitMinutes(policy, now);
  if (limit !== null) candidates.push({ seconds: Math.max(0, limit * 60 - (usage?.total ?? 0)), cause: 'limit' });
  const siteLimit = url ? siteLimitFor(s.siteLimits, url) : null;
  if (siteLimit) {
    candidates.push({
      seconds: Math.max(0, siteLimit.minutes * 60 - (usage ? usageForLimit(usage, siteLimit) : 0)),
      cause: 'site-limit',
      label: siteLimit.site,
    });
  }
  const pinned = url ? findSitePin(policy.overrides, url)?.decision === 'allow' : false;
  const ahead = s.downtime.filter((w) => !(w.allowPinned && pinned));
  const toDowntime = minutesToDowntime(ahead, tz, now);
  if (toDowntime !== null) candidates.push({ seconds: toDowntime * 60, cause: 'downtime' });
  const blockAt = policy.deviceBlockAt ?? null;
  if (s.deviceBlockCoversWeb && blockAt !== null && blockAt > now) {
    candidates.push({ seconds: Math.ceil((blockAt - now) / 1000), cause: 'device' });
  }
  candidates.sort((a, b) => a.seconds - b.seconds);
  return candidates[0] ?? null;
}

// ---------- validation ----------

const MODES: WebFilterMode[] = ['off', 'monitor', 'block', 'pinned'];

function minutesOrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.min(24 * 60, Math.round(n)) : null;
}

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
}

/** Make any stored or submitted value a complete, in-range WebSettings. */
export function normalizeWebSettings(raw: unknown): WebSettings {
  const d = DEFAULT_WEB_SETTINGS;
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const siteLimits = new Map<string, number>();
  for (const l of Array.isArray(r.siteLimits) ? r.siteLimits.slice(0, 100) : []) {
    const site = parseSiteInput(String((l as SiteTimeLimit)?.site ?? ''));
    const minutes = minutesOrNull((l as SiteTimeLimit)?.minutes);
    if (site && minutes !== null) siteLimits.set(site, minutes);
  }
  const downtime: DowntimeWindow[] = [];
  for (const w of (Array.isArray(r.downtime) ? r.downtime.slice(0, 30) : []) as Array<Partial<DowntimeWindow>>) {
    const days = [...new Set((Array.isArray(w?.days) ? w.days : []).map(Number))]
      .filter((n) => Number.isInteger(n) && n >= 0 && n <= 6)
      .sort();
    const time = (t: unknown) => typeof t === 'string' && /^([01]?\d|2[0-3]):[0-5]\d$/.test(t);
    if (days.length === 0 || !time(w.start) || !time(w.end)) continue;
    downtime.push({
      id: String(w.id ?? '').slice(0, 40) || `w${downtime.length}`,
      label: String(w.label ?? '').trim().slice(0, 40) || 'Downtime',
      days,
      start: w.start!,
      end: w.end!,
      allowPinned: w.allowPinned === true,
    });
  }
  return {
    mode: MODES.includes(r.mode as WebFilterMode) ? (r.mode as WebFilterMode) : d.mode,
    criteria: typeof r.criteria === 'string' ? r.criteria.slice(0, 40_000) : d.criteria,
    model: typeof r.model === 'string' && r.model.trim() ? r.model.trim() : null,
    verdictTtlDays: clampInt(r.verdictTtlDays, 1, 365, d.verdictTtlDays),
    maxNewChecksPerDay: clampInt(r.maxNewChecksPerDay, 0, 5000, d.maxNewChecksPerDay),
    safeSearch: r.safeSearch === true,
    dailyLimitMinutes: minutesOrNull(r.dailyLimitMinutes),
    weekendDailyLimitMinutes: minutesOrNull(r.weekendDailyLimitMinutes),
    siteLimits: [...siteLimits].map(([site, minutes]) => ({ site, minutes })),
    downtime,
    deviceBlockCoversWeb: r.deviceBlockCoversWeb === true,
  };
}

/** Why these settings can't be saved, or null when they can. */
export function webSettingsProblem(s: WebSettings): string | null {
  if ((s.mode === 'block' || s.mode === 'monitor') && !s.criteria.trim()) {
    return 'Write your website rules first: the AI needs them to judge a site.';
  }
  return null;
}
