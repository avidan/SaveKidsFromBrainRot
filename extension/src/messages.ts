import type { ChannelMeta, Policy, Verdict } from '../../shared/types';
import type { WebBlockCode } from '../../shared/web';

export type BgRequest =
  | { type: 'GET_STATE' }
  | { type: 'EVALUATE_CHANNELS'; channels: ChannelMeta[] }
  | { type: 'EVALUATE_VIDEO'; videoId: string; channelRef?: string; pageTitle?: string }
  | { type: 'HEARTBEAT'; playing: boolean }
  | { type: 'REQUEST_ACCESS'; targetKind: 'channel' | 'video' | 'site'; targetId: string; title: string }
  | { type: 'REPORT_BLOCKED'; targetKind: 'channel' | 'video' | 'site'; targetId: string; title: string }
  | { type: 'REPORT_WATCHED'; videoId: string; title: string }
  /** The website gate asks whether an address may open. `resync` fetches the latest rules first. */
  | { type: 'CHECK_SITE'; url: string; resync?: boolean }
  | { type: 'SYNC_POLICY' }
  | { type: 'PAIR'; backendUrl: string; code: string; deviceName: string };

export interface StateResponse {
  paired: boolean;
  backendUrl: string | null;
  deviceName: string | null;
  policy: Policy | null;
  remainingSeconds: number | null; // null = no timer configured
  /** Seconds of browsing left today; null = no browsing limit. */
  webRemainingSeconds: number | null;
}

export type SiteCheckResponse =
  | { open: true; url: string }
  | {
      open: false;
      site: string;
      code: WebBlockCode;
      label?: string; // downtime name, or the site a time limit is on
      until?: number; // epoch ms this lifts by itself
      canAsk: boolean;
      /** 'unsure' because nobody could answer, not because the AI looked and wasn't sure. */
      unanswered: boolean;
    };

export interface ChannelVerdictsResponse {
  verdicts: Record<string, Verdict>;
}

export interface VideoVerdictResponse {
  verdict: Verdict;
}

export interface HeartbeatResponse {
  remainingSeconds: number | null;
  /** Epoch ms until which all viewing is paused by a parent, or null. */
  pausedUntil: number | null;
  /** Which criteria mode is in force ('week' | 'weekend') — content re-filters when it flips. */
  activeMode: 'week' | 'weekend';
  /** Unhook-style UI hiding toggles from the family policy. */
  distractions?: import('../../shared/types').DistractionSettings;
  /** Quiet filtering: hide unvetted tiles entirely instead of blurring them. */
  quietFiltering?: boolean;
  /** Show the countdown chip when this many minutes (or fewer) remain; null = no warning. */
  timeWarningMinutes?: number | null;
  /**
   * Parent block for this device: epoch ms it takes (or took) effect, until
   * midnight. Future = wind-down countdown (chip shows regardless of the
   * warning threshold); past = blocked now.
   */
  blockAt?: number | null;
}

export interface PairResult {
  ok: boolean;
  error?: string;
}
