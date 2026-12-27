// Website controls, server side: the web policy, AI site checks and their
// cache, and the per-site report. Shared by the device API, the dashboard,
// REST and MCP.

import type {
  Override,
  Policy,
  ScreenTimeEntry,
  SiteCategory,
  SiteVerdict,
  SiteVisitEntry,
  WebPolicy,
  WebSettings,
} from '../../shared/types';
import { findSitePin, normalizeWebSettings, siteKey, webSettingsProblem } from '../../shared/web';
import { evaluateSite } from './claude';
import type { Env } from './env';
import { localDate } from './mode';
import { fetchSiteEvidence } from './site';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Rejected input the caller should show to the parent (HTTP 400 / MCP error). */
export class WebSettingsError extends Error {}

/** Tables added after launch; long-lived databases get them on first use. */
export async function ensureWebTables(db: D1Database): Promise<void> {
  await db.batch([
    db.prepare(
      `CREATE TABLE IF NOT EXISTS web_policies (
         family_id TEXT PRIMARY KEY, settings_json TEXT NOT NULL DEFAULT '{}',
         paused_until INTEGER, rules_updated_at INTEGER NOT NULL DEFAULT 0)`,
    ),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS site_verdicts (
         family_id TEXT NOT NULL, site TEXT NOT NULL, decision TEXT NOT NULL,
         confidence REAL NOT NULL, reason TEXT NOT NULL, category TEXT NOT NULL,
         evaluated_at INTEGER NOT NULL, PRIMARY KEY (family_id, site))`,
    ),
  ]);
}

export async function loadWeb(env: Env, familyId: string): Promise<WebPolicy> {
  const row = await env.DB.prepare(
    'SELECT settings_json, paused_until, rules_updated_at FROM web_policies WHERE family_id = ?',
  )
    .bind(familyId)
    .first<{ settings_json: string; paused_until: number | null; rules_updated_at: number }>();
  return {
    settings: normalizeWebSettings(row ? JSON.parse(row.settings_json) : {}),
    pausedUntil: row?.paused_until && row.paused_until > Date.now() ? row.paused_until : null,
    rulesUpdatedAt: row?.rules_updated_at ?? 0,
  };
}

/** Merge a partial change into the stored settings. Pause is separate on purpose. */
export async function updateWeb(env: Env, familyId: string, patch: Partial<WebSettings>): Promise<WebPolicy> {
  const before = await loadWeb(env, familyId);
  const next = normalizeWebSettings({ ...before.settings, ...patch });
  const problem = webSettingsProblem(next);
  if (problem) throw new WebSettingsError(problem);
  const rulesChanged = next.criteria !== before.settings.criteria;
  const rulesUpdatedAt = rulesChanged ? Date.now() : before.rulesUpdatedAt;
  await env.DB.prepare(
    `INSERT INTO web_policies (family_id, settings_json, rules_updated_at) VALUES (?, ?, ?)
     ON CONFLICT (family_id) DO UPDATE SET settings_json = excluded.settings_json, rules_updated_at = excluded.rules_updated_at`,
  )
    .bind(familyId, JSON.stringify(next), rulesUpdatedAt)
    .run();
  if (rulesChanged) {
    await env.DB.prepare('DELETE FROM site_verdicts WHERE family_id = ?').bind(familyId).run();
  }
  return loadWeb(env, familyId);
}

/** Pause every website (YouTube included) for `minutes`, or resume with null. */
export async function setWebPause(env: Env, familyId: string, minutes: number | null): Promise<number | null> {
  const pausedUntil = minutes && minutes > 0 ? Date.now() + Math.min(Math.round(minutes), 7 * 24 * 60) * 60_000 : null;
  await env.DB.prepare(
    `INSERT INTO web_policies (family_id, paused_until) VALUES (?, ?)
     ON CONFLICT (family_id) DO UPDATE SET paused_until = excluded.paused_until`,
  )
    .bind(familyId, pausedUntil)
    .run();
  return pausedUntil;
}

function pinVerdict(pin: Override): SiteVerdict {
  return {
    decision: pin.decision,
    confidence: 1,
    reason: pin.note || 'Set by parent',
    evaluatedAt: pin.createdAt,
    source: 'override',
    category: 'other',
  };
}

/** A non-answer: never cached, so the next visit asks again. */
function noVerdict(reason: string): SiteVerdict {
  return { decision: 'unsure', confidence: 0, reason, evaluatedAt: Date.now(), source: 'default', category: 'other' };
}

export interface SiteCheck {
  site: string;
  verdict: SiteVerdict;
  /** True when the AI was asked just now (not a pin, a cached answer or a failure). */
  fresh: boolean;
}

/**
 * Judge one site: parent pin → cached verdict → AI. `takeCheck` is the daily
 * budget; it's only consulted when an AI call is actually about to happen.
 */
export async function checkSite(
  env: Env,
  familyId: string,
  policy: Policy & { web: WebPolicy },
  input: string,
  takeCheck: (limit: number) => Promise<boolean>,
): Promise<SiteCheck | null> {
  const url = /^https?:\/\//i.test(input) ? input : `https://${input}`;
  const site = siteKey(url);
  if (!site) return null;
  const pin = findSitePin(policy.overrides, url);
  if (pin) return { site, verdict: pinVerdict(pin), fresh: false };

  const { settings } = policy.web;
  const cached = await env.DB.prepare(
    'SELECT decision, confidence, reason, category, evaluated_at FROM site_verdicts WHERE family_id = ? AND site = ?',
  )
    .bind(familyId, site)
    .first<{ decision: string; confidence: number; reason: string; category: string; evaluated_at: number }>();
  if (cached && Date.now() - cached.evaluated_at < settings.verdictTtlDays * DAY_MS) {
    return {
      site,
      verdict: {
        decision: cached.decision as SiteVerdict['decision'],
        confidence: cached.confidence,
        reason: cached.reason,
        evaluatedAt: cached.evaluated_at,
        source: 'ai',
        category: cached.category as SiteCategory,
      },
      fresh: false,
    };
  }

  if (!settings.criteria.trim()) return { site, verdict: noVerdict('No website rules written yet'), fresh: false };
  if (!(await takeCheck(settings.maxNewChecksPerDay))) {
    return { site, verdict: noVerdict("Today's limit on new site checks is used up"), fresh: false };
  }

  const evidence = await fetchSiteEvidence(site);
  const { verdict, failed } = await evaluateSite(
    env,
    settings.model ?? policy.settings.model,
    settings.criteria,
    site,
    evidence,
  );
  if (failed) return { site, verdict, fresh: false };
  await env.DB.prepare(
    `INSERT OR REPLACE INTO site_verdicts (family_id, site, decision, confidence, reason, category, evaluated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(familyId, site, verdict.decision, verdict.confidence, verdict.reason, verdict.category, verdict.evaluatedAt)
    .run();
  return { site, verdict, fresh: true };
}

/**
 * Sites over the last N days: visits, time and the current call on each, one
 * row per site (subdomains folded together).
 */
export async function sitesReport(
  env: Env,
  familyId: string,
  days: number,
  overrides: Override[],
): Promise<SiteVisitEntry[]> {
  const since = Date.now() - Math.max(1, Math.min(90, days)) * DAY_MS;
  const [rows, verdicts] = await Promise.all([
    env.DB.prepare(
      `SELECT e.target_id AS host, e.type AS type,
              SUM(CASE WHEN e.type = 'site_visit' THEN COALESCE(json_extract(e.detail_json, '$.count'), 1) ELSE 0 END) AS visits,
              SUM(CASE WHEN e.type = 'site_time' THEN COALESCE(json_extract(e.detail_json, '$.seconds'), 0) ELSE 0 END) AS seconds,
              MAX(e.created_at) AS last_at,
              GROUP_CONCAT(DISTINCT d.name) AS device_names
       FROM events e JOIN devices d ON d.id = e.device_id
       WHERE e.family_id = ? AND e.type IN ('site_visit', 'site_time') AND e.created_at >= ?
       GROUP BY e.target_id, e.type`,
    )
      .bind(familyId, since)
      .all<{ host: string; visits: number; seconds: number; last_at: number; device_names: string | null }>(),
    env.DB.prepare('SELECT site, decision, reason, category FROM site_verdicts WHERE family_id = ?')
      .bind(familyId)
      .all<{ site: string; decision: string; reason: string; category: string }>(),
  ]);
  const verdictBySite = new Map(verdicts.results.map((v) => [v.site, v]));
  const bySite = new Map<string, SiteVisitEntry & { devices: Set<string> }>();
  for (const r of rows.results) {
    if (!r.host) continue;
    const site = siteKey(`https://${r.host}`) ?? r.host;
    let entry = bySite.get(site);
    if (!entry) {
      entry = { host: site, visits: 0, seconds: 0, lastAt: 0, deviceNames: '', devices: new Set() };
      bySite.set(site, entry);
    }
    entry.visits += Number(r.visits);
    entry.seconds += Number(r.seconds);
    entry.lastAt = Math.max(entry.lastAt, r.last_at);
    for (const name of (r.device_names ?? '').split(',')) if (name) entry.devices.add(name);
  }
  return [...bySite.values()]
    .sort((a, b) => b.visits - a.visits || b.seconds - a.seconds)
    .slice(0, 200)
    .map(({ devices, ...entry }) => {
      const pin = findSitePin(overrides, `https://${entry.host}`);
      const v = verdictBySite.get(entry.host);
      return {
        ...entry,
        deviceNames: [...devices].join(','),
        ...(pin
          ? { decision: pin.decision, reason: pin.note || 'Set by parent', pinned: true }
          : v
            ? { decision: v.decision as SiteVerdict['decision'], reason: v.reason, category: v.category as SiteCategory }
            : {}),
      };
    });
}

/** Browsing time so far today (family timezone), per device. */
export async function webTimeToday(env: Env, familyId: string, timezone: string): Promise<ScreenTimeEntry[]> {
  const today = localDate(timezone);
  const rows = await env.DB.prepare(
    `SELECT d.name AS device_name, e.created_at AS at, json_extract(e.detail_json, '$.seconds') AS seconds
     FROM events e JOIN devices d ON d.id = e.device_id
     WHERE e.family_id = ? AND e.type = 'site_time' AND e.created_at >= ?`,
  )
    .bind(familyId, Date.now() - 26 * 60 * 60 * 1000)
    .all<{ device_name: string; at: number; seconds: number }>();
  const byDevice = new Map<string, number>();
  for (const r of rows.results) {
    if (localDate(timezone, r.at) !== today) continue;
    byDevice.set(r.device_name, (byDevice.get(r.device_name) ?? 0) + Number(r.seconds ?? 0));
  }
  return [...byDevice].map(([deviceName, secondsToday]) => ({ deviceName, secondsToday }));
}
