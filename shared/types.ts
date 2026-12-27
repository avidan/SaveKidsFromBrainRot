// Shared types used by the backend (Cloudflare Worker), the Chrome extension,
// and the web dashboard. Imported by relative path from each package.

export type Decision = 'allow' | 'block' | 'unsure';

export interface Verdict {
  decision: Decision;
  confidence: number; // 0..1
  reason: string; // one sentence, parent-readable
  evaluatedAt: number; // epoch ms
  source: 'ai' | 'override' | 'default';
}

export interface ChannelMeta {
  channelId: string; // "@handle" or "UC..." id — whatever the page exposes
  title: string;
  handle?: string;
  description?: string;
  videoTitles?: string[]; // sample of video titles observed for this channel
}

export interface VideoMeta {
  videoId: string;
  title: string;
  description?: string;
  channelId?: string;
  channelTitle?: string;
  durationSeconds?: number;
  keywords?: string[];
}

export interface NotificationSettings {
  /** ntfy.sh topic name — install the ntfy app, subscribe to this topic, get pushes. */
  ntfyTopic: string | null;
  /** Email address for notifications (requires RESEND_API_KEY on the backend). */
  email: string | null;
  onKidRequest: boolean; // notify when the kid taps "ask my grown-up"
  onAiFlag: boolean; // notify when the AI blocks or is unsure about something new
}

/**
 * Which criteria set is in force. 'week' is the default (and the only mode when
 * the schedule is disabled); 'weekend' applies inside the configured weekly
 * window. Verdict caches are scoped per mode, so switching costs nothing.
 */
export type CriteriaMode = 'week' | 'weekend';

export interface ScheduleSettings {
  /** When false, the week criteria apply all the time. */
  enabled: boolean;
  /** IANA timezone the weekly window is evaluated in, e.g. "America/Los_Angeles". */
  timezone: string;
  /** Weekly window start: 0=Sunday … 6=Saturday, time "HH:MM" (24h). */
  weekendStartDay: number;
  weekendStartTime: string;
  /** Weekly window end (exclusive), wrapping across the week boundary if needed. */
  weekendEndDay: number;
  weekendEndTime: string;
}

/**
 * Unhook-style removal of YouTube's attention traps. Pure UI hiding on the
 * device — no AI involved — but controlled from the parent dashboard and
 * enforced by policy sync, so kids can't toggle it back.
 */
export interface DistractionSettings {
  hideHomeFeed: boolean; // empty the home feed grid entirely
  hideRelated: boolean; // the "up next" sidebar on watch pages
  hideComments: boolean;
  hideEndScreens: boolean; // suggested-video wall + cards at video end
  hideNotifications: boolean; // the bell in the top bar
  hideExplore: boolean; // Trending/Music/Gaming etc. in the sidebar
  hideLiveChat: boolean;
  hideChips: boolean; // the category chip bar above feeds
  disableAutoplay: boolean; // keep the player's autoplay toggle off
  redirectHomeToSubs: boolean; // youtube.com/ lands on Subscriptions instead
}

export const DEFAULT_DISTRACTIONS: DistractionSettings = {
  hideHomeFeed: false,
  hideRelated: false,
  hideComments: false,
  hideEndScreens: false,
  hideNotifications: false,
  hideExplore: false,
  hideLiveChat: false,
  hideChips: false,
  disableAutoplay: false,
  redirectHomeToSubs: false,
};

export interface Settings {
  model: string;
  failMode: 'open' | 'closed'; // what to do when backend/AI is unreachable
  channelTtlDays: number; // re-evaluate channels after this many days
  videoTtlDays: number; // re-evaluate videos after this many days
  checkAllowedChannels: boolean; // run lightweight video checks even on allowed channels
  dailyLimitMinutes: number | null; // null = no timer
  /** Separate daily limit while weekend rules are active; null = same as dailyLimitMinutes. */
  weekendDailyLimitMinutes: number | null;
  /**
   * Show the kid a countdown notice when this many minutes remain before the
   * daily limit blocks YouTube ("15 minutes left today"). null = no warning,
   * time just runs out.
   */
  timeWarningMinutes: number | null;
  blockShorts: boolean;
  /**
   * Quiet filtering: unvetted feed/search tiles are invisible until approved,
   * so kids only ever see a list of approved videos — no blurred placeholders,
   * no tiles vanishing, no sign anything was filtered (and no FOMO). When
   * false, tiles blur while being checked instead.
   */
  quietFiltering: boolean;
  /** Gate YouTube players embedded on other websites, not just youtube.com. */
  filterEmbeds: boolean;
  notifications: NotificationSettings;
  schedule: ScheduleSettings;
  distractions: DistractionSettings;
}

export const DEFAULT_SETTINGS: Settings = {
  model: 'claude-opus-5',
  failMode: 'closed',
  channelTtlDays: 30,
  videoTtlDays: 90,
  checkAllowedChannels: true,
  dailyLimitMinutes: null,
  weekendDailyLimitMinutes: null,
  timeWarningMinutes: 5,
  blockShorts: true,
  quietFiltering: true,
  filterEmbeds: true,
  notifications: { ntfyTopic: null, email: null, onKidRequest: true, onAiFlag: false },
  distractions: DEFAULT_DISTRACTIONS,
  schedule: {
    enabled: false,
    timezone: 'America/Los_Angeles',
    weekendStartDay: 5, // Friday
    weekendStartTime: '12:00',
    weekendEndDay: 1, // Monday
    weekendEndTime: '00:00',
  },
};

/** Models offered in the dashboard dropdown. */
export const MODEL_CHOICES: Array<{ id: string; label: string }> = [
  { id: 'claude-opus-5', label: 'Claude Opus 5 — most capable (recommended)' },
  { id: 'claude-sonnet-5', label: 'Claude Sonnet 5 — balanced quality and cost' },
  { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5 — fastest and cheapest' },
];

// ---- Websites (everything that isn't YouTube) ----

/**
 * What the website filter does with a site it meets:
 *  - off:     nothing (visits are still reported, as before)
 *  - monitor: every site opens; the AI judges it in the background so the
 *             parent can see what WOULD be blocked. Pinned blocks still apply.
 *  - block:   a new site is held until it passes; blocked/unsure sites don't open
 *  - pinned:  only sites the parent pinned as allowed open. No AI involved.
 */
export type WebFilterMode = 'off' | 'monitor' | 'block' | 'pinned';

/** A recurring stretch of the week when the browser is closed. */
export interface DowntimeWindow {
  id: string;
  label: string; // "Bedtime", "Homework"
  /** Days the window STARTS on: 0=Sunday … 6=Saturday. */
  days: number[];
  start: string; // "HH:MM", family timezone
  end: string; // "HH:MM"; at or before `start` means it runs past midnight
  /** Sites pinned as allowed keep working (homework time vs. lights out). */
  allowPinned: boolean;
}

export interface SiteTimeLimit {
  site: string; // site key, see shared/web.ts
  minutes: number; // per device, per day
}

/**
 * Stored in its own table (web_policies), NOT in policies.settings_json: the
 * dashboard's older pages save the whole Settings object they loaded, so a tab
 * left open across an upgrade would silently reset anything added there.
 */
export interface WebSettings {
  mode: WebFilterMode;
  /** Plain-language rules for websites. Separate from the YouTube criteria. */
  criteria: string;
  /** Model for site checks; null = the same model YouTube uses. */
  model: string | null;
  /** Re-check a site after this many days. */
  verdictTtlDays: number;
  /** Ceiling on AI site checks per day for the whole family (cost guard). */
  maxNewChecksPerDay: number;
  /** Force strict SafeSearch on Google, Bing, DuckDuckGo and Yahoo. */
  safeSearch: boolean;
  /** Total browsing per device per day, YouTube included; null = no limit. */
  dailyLimitMinutes: number | null;
  /** Separate total while weekend rules are active; null = same as dailyLimitMinutes. */
  weekendDailyLimitMinutes: number | null;
  siteLimits: SiteTimeLimit[];
  downtime: DowntimeWindow[];
  /** "Block today" / "Wind down" on the Time tab closes every site, not just YouTube. */
  deviceBlockCoversWeb: boolean;
}

/** Everything off: deploying this changes nothing until a parent opts in. */
export const DEFAULT_WEB_SETTINGS: WebSettings = {
  mode: 'off',
  criteria: '',
  model: null,
  verdictTtlDays: 60,
  maxNewChecksPerDay: 200,
  safeSearch: false,
  dailyLimitMinutes: null,
  weekendDailyLimitMinutes: null,
  siteLimits: [],
  downtime: [],
  deviceBlockCoversWeb: false,
};

export interface WebPolicy {
  settings: WebSettings;
  /** Epoch ms until which every website is paused, or null. */
  pausedUntil: number | null;
  /** Changes when the website rules text changes; device verdict caches key on it. */
  rulesUpdatedAt: number;
}

export type SiteCategory =
  | 'education'
  | 'reference'
  | 'news'
  | 'kids'
  | 'games'
  | 'video'
  | 'social'
  | 'chat'
  | 'ai_chat'
  | 'music'
  | 'sports'
  | 'shopping'
  | 'creative'
  | 'technology'
  | 'utility'
  | 'adult'
  | 'gambling'
  | 'violence'
  | 'substances'
  | 'proxy'
  | 'piracy'
  | 'other';

export interface SiteVerdict extends Verdict {
  category: SiteCategory;
}

export interface EvaluateSiteRequest {
  site: string; // site key or hostname — never a full page address
}
export interface EvaluateSiteResponse {
  site: string;
  verdict: SiteVerdict;
  rulesUpdatedAt: number;
}

export type OverrideKind = 'channel' | 'video' | 'site';

export interface Override {
  kind: OverrideKind;
  targetId: string;
  decision: 'allow' | 'block';
  note?: string;
  createdAt: number;
}

export interface Policy {
  criteria: string;
  /** Criteria in force during the weekend window; empty = same rules all week. */
  weekendCriteria: string;
  /** Computed server-side at response time from settings.schedule. */
  activeMode: CriteriaMode;
  settings: Settings;
  overrides: Override[];
  /** Epoch ms until which ALL YouTube viewing is paused, or null when not paused. */
  pausedUntil: number | null;
  updatedAt: number;
  /**
   * Device-scoped: extra minutes granted to THIS device for today (parent
   * "more time" button). Present only on device `/policy` responses — the
   * dashboard's policy fetch has no device context.
   */
  deviceBonusMinutes?: number;
  /**
   * Device-scoped: epoch ms from which THIS device is blocked until midnight
   * (family timezone). In the future = a wind-down countdown is running;
   * in the past = blocked now; null/absent = no block.
   */
  deviceBlockAt?: number | null;
  /** Website controls. Absent when talking to a server from before they existed. */
  web?: WebPolicy;
}

// ---- Device API payloads ----

export interface PairRequest {
  code: string;
  deviceName: string;
}
export interface PairResponse {
  deviceToken: string;
  deviceId: string;
}

export interface EvaluateChannelsRequest {
  channels: ChannelMeta[];
}
export interface EvaluateChannelsResponse {
  verdicts: Record<string, Verdict>; // keyed by channelId
}

export interface EvaluateVideoRequest {
  video: VideoMeta;
  transcriptExcerpt?: string;
}
export interface EvaluateVideoResponse {
  verdict: Verdict;
}

export type EventType =
  | 'watched'
  | 'blocked'
  | 'request_access'
  | 'time_used'
  | 'site_visit'
  | 'site_time'; // seconds spent on a site since the last report (detail.seconds)
export interface EventInput {
  type: EventType;
  targetKind?: 'channel' | 'video' | 'site';
  targetId?: string;
  title?: string;
  detail?: Record<string, unknown>;
}

// ---- Dashboard API payloads ----

export interface ReviewItem {
  id: number;
  kind: OverrideKind;
  targetId: string;
  title: string;
  reason: string;
  source: 'ai_unsure' | 'ai_block' | 'kid_request';
  status: 'pending' | 'resolved';
  createdAt: number;
}

export interface DeviceInfo {
  id: string;
  name: string;
  pairedAt: number | null;
  lastSeenAt: number | null;
  /** Extra minutes granted for today via the Time tab (0 when none). */
  bonusMinutesToday?: number;
  /** Epoch ms the device blocks (or blocked) until midnight; null = no block. */
  blockAt?: number | null;
}

export interface ActivityEvent {
  id: number;
  deviceName: string;
  type: EventType;
  targetKind?: 'channel' | 'video' | 'site';
  targetId?: string;
  title?: string;
  detail?: Record<string, unknown>;
  createdAt: number;
}

export interface ApiKeyInfo {
  id: string;
  name: string;
  createdAt: number;
  lastUsedAt: number | null;
}

/** Where the server's Anthropic API key comes from (GET /dashboard/ai-key). */
export interface AiKeyStatus {
  configured: boolean;
  /** 'secret' = wrangler secret (wins, read-only from the dashboard); 'dashboard' = stored in D1. */
  source: 'secret' | 'dashboard' | null;
  last4: string | null;
}

/** One row of the sites-visited report (GET /dashboard/sites). */
export interface SiteVisitEntry {
  host: string; // site key: subdomains of one site are one row
  visits: number;
  seconds: number; // time spent, once website controls are in use (else 0)
  lastAt: number; // epoch ms of the most recent report
  deviceNames: string; // comma-separated device names that visited
  /** The AI's (or parent's) call on this site, when there is one. */
  decision?: Decision;
  reason?: string;
  category?: SiteCategory;
  pinned?: boolean; // the decision is a parent pin
}

/** GET /dashboard/web */
export interface WebDashboardResponse {
  web: WebPolicy;
  /** Browsing time so far today, per device. */
  today: ScreenTimeEntry[];
}

export interface ScreenTimeEntry {
  deviceName: string;
  secondsToday: number;
}

export interface ExportBundle {
  version: 1;
  exportedAt: number;
  criteria: string;
  weekendCriteria?: string;
  settings: Settings;
  overrides: Override[];
  web?: WebSettings; // absent in backups made before website controls
}

export interface TestRequest {
  url: string; // a YouTube video or channel URL, or any website
}
export interface TestResponse {
  kind: OverrideKind;
  extracted: ChannelMeta | VideoMeta | { site: string; title: string };
  verdict: Verdict;
  /** Which criteria set the test was judged against. */
  mode?: CriteriaMode;
}
