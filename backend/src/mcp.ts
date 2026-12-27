// MCP (Model Context Protocol) server over Streamable HTTP. Lets Claude —
// claude.ai custom connectors, Claude Code, or any MCP client — manage the
// family's YouTube policy conversationally: check activity, work the review
// queue, tune criteria, test URLs.
//
// Stateless JSON responses (the Streamable HTTP spec permits plain JSON in
// place of an SSE stream). Auth is resolved by the caller (API key), which
// scopes every tool to one family.

import type { OverrideKind, WebSettings } from '../../shared/types';
import type { Env } from './env';
import {
  addOverride,
  getPolicy,
  listActivity,
  listDevices,
  listReview,
  resolveReview,
  screenTimeToday,
  setPause,
  sitesReport,
  testUrl,
  updateCriteria,
} from './service';
import { loadWeb, setWebPause, updateWeb } from './web';

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: number | string | null;
  method: string;
  params?: Record<string, unknown>;
}

const TOOLS = [
  {
    name: 'get_policy',
    description:
      "Get the family's current policy: the YouTube criteria and settings, website controls (under \"web\"), and all pinned allow/block overrides.",
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'update_criteria',
    description:
      "Replace the family's plain-language filtering criteria for one mode: 'week' (the default rules) or 'weekend' (in force during the configured weekend window; set to an empty string to use the week rules all week). Clears that mode's cached AI verdicts so its content is re-judged. Confirm with the parent before calling.",
    inputSchema: {
      type: 'object',
      properties: {
        criteria: { type: 'string', description: 'The full new criteria text' },
        mode: { type: 'string', enum: ['week', 'weekend'], description: "Which criteria set to replace (default 'week')" },
      },
      required: ['criteria'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_review_queue',
    description:
      'List pending review items: videos, channels and websites the AI was unsure about or blocked, and things the kids asked for.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'resolve_review',
    description:
      'Resolve a review-queue item. "allow" or "block" pins that decision permanently; "dismiss" just clears the item.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'number', description: 'Review item id from list_review_queue' },
        action: { type: 'string', enum: ['allow', 'block', 'dismiss'] },
      },
      required: ['id', 'action'],
      additionalProperties: false,
    },
  },
  {
    name: 'add_override',
    description:
      'Pin a permanent allow/block decision for a channel (handle like "@veritasium"), a video (11-char video id) or a website (kind "site", an address like "example.com"; covers its subdomains). Overrides always win over the AI.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['channel', 'video', 'site'] },
        targetId: { type: 'string' },
        decision: { type: 'string', enum: ['allow', 'block'] },
        note: { type: 'string' },
      },
      required: ['kind', 'targetId', 'decision'],
      additionalProperties: false,
    },
  },
  {
    name: 'pause_youtube',
    description:
      'Immediately pause ALL YouTube viewing on every family device for the given number of minutes. Kids see a full-screen "YouTube is paused" message until it expires or a parent resumes. Devices pick it up within about a minute.',
    inputSchema: {
      type: 'object',
      properties: { minutes: { type: 'number', description: 'How long to pause, in minutes (max 7 days)' } },
      required: ['minutes'],
      additionalProperties: false,
    },
  },
  {
    name: 'resume_youtube',
    description: 'Lift an active pause so YouTube works again (normal filtering rules still apply).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_activity',
    description:
      'Recent activity across the kids\' devices: videos watched, content blocked, access requests, and screen-time events. Newest first.',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'number', description: 'Max events (default 50, max 500)' } },
      additionalProperties: false,
    },
  },
  {
    name: 'get_screen_time',
    description: 'YouTube watch time today, per device.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'list_devices',
    description: 'List paired kid devices with pairing date and last-seen time.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'test_url',
    description:
      "Run any YouTube video or channel URL, or any website address, through the family's AI filter and return the verdict (allow/block/unsure), confidence, and reason. Useful to preview how the current rules judge specific content.",
    inputSchema: {
      type: 'object',
      properties: { url: { type: 'string' } },
      required: ['url'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_web_controls',
    description:
      'Get the website controls (everything outside YouTube): filter mode, the plain-language website rules, SafeSearch, daily browsing limit, per-site limits, downtime windows, and whether browsing is paused.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'update_web_controls',
    description:
      "Change website controls. Pass only the fields to change; siteLimits and downtime replace the whole list. mode: 'off', 'monitor' (everything opens, the AI only reports), 'block' (new sites are held until the AI allows them) or 'pinned' (only sites pinned as allowed open). Changing criteria re-judges every site. Confirm with the parent before calling.",
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['off', 'monitor', 'block', 'pinned'] },
        criteria: { type: 'string', description: 'The full website rules text' },
        safeSearch: { type: 'boolean' },
        dailyLimitMinutes: { type: ['number', 'null'], description: 'Total browsing per device per day; null = none' },
        weekendDailyLimitMinutes: { type: ['number', 'null'] },
        siteLimits: {
          type: 'array',
          items: {
            type: 'object',
            properties: { site: { type: 'string' }, minutes: { type: 'number' } },
            required: ['site', 'minutes'],
            additionalProperties: false,
          },
        },
        downtime: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              label: { type: 'string' },
              days: { type: 'array', items: { type: 'number' }, description: 'Start days, 0=Sunday … 6=Saturday' },
              start: { type: 'string', description: 'HH:MM, 24h, family timezone' },
              end: { type: 'string', description: 'HH:MM; at or before start = next morning' },
              allowPinned: { type: 'boolean', description: 'Keep sites pinned as allowed working' },
            },
            required: ['label', 'days', 'start', 'end'],
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'pause_web',
    description:
      'Close every website, YouTube included, on every family device for the given number of minutes. Devices pick it up within about a minute.',
    inputSchema: {
      type: 'object',
      properties: { minutes: { type: 'number', description: 'How long to pause, in minutes (max 7 days)' } },
      required: ['minutes'],
      additionalProperties: false,
    },
  },
  {
    name: 'resume_web',
    description: 'Lift a pause_web pause (normal rules still apply).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_sites',
    description:
      "Websites the kids' devices visited over the last N days: visits, time spent, and how the AI or a parent pin judges each one.",
    inputSchema: {
      type: 'object',
      properties: { days: { type: 'number', description: 'Default 7, max 90' } },
      additionalProperties: false,
    },
  },
];

type TakeCheck = (limit: number) => Promise<boolean>;

async function callTool(
  env: Env,
  familyId: string,
  name: string,
  args: Record<string, unknown>,
  takeCheck: TakeCheck,
): Promise<unknown> {
  switch (name) {
    case 'get_policy':
      return getPolicy(env, familyId);
    case 'update_criteria':
      return updateCriteria(
        env,
        familyId,
        String(args.criteria ?? ''),
        args.mode === 'weekend' ? 'weekend' : 'week',
      );
    case 'list_review_queue':
      return listReview(env, familyId);
    case 'resolve_review': {
      const ok = await resolveReview(env, familyId, Number(args.id), args.action as 'allow' | 'block' | 'dismiss');
      return ok ? { resolved: true } : { resolved: false, error: 'Review item not found' };
    }
    case 'add_override':
      await addOverride(
        env,
        familyId,
        args.kind as OverrideKind,
        String(args.targetId),
        args.decision as 'allow' | 'block',
        args.note ? String(args.note) : undefined,
      );
      return { pinned: true };
    case 'pause_youtube': {
      // Never trust the model's arithmetic: NaN/negative/zero would
      // otherwise fall through to setPause's "resume" path and silently
      // unpause YouTube instead of pausing it.
      const minutes = Number(args.minutes);
      if (!Number.isFinite(minutes) || minutes <= 0) {
        throw new Error('pause_youtube requires minutes to be a positive number');
      }
      const pausedUntil = await setPause(env, familyId, minutes);
      return { pausedUntil, pausedUntilLocal: pausedUntil ? new Date(pausedUntil).toISOString() : null };
    }
    case 'resume_youtube':
      await setPause(env, familyId, null);
      return { resumed: true };
    case 'get_activity':
      return listActivity(env, familyId, Number(args.limit ?? 50));
    case 'get_screen_time':
      return screenTimeToday(env, familyId);
    case 'list_devices':
      return listDevices(env, familyId);
    case 'test_url':
      return testUrl(env, familyId, String(args.url ?? ''), takeCheck);
    case 'get_web_controls':
      return loadWeb(env, familyId);
    case 'update_web_controls':
      return updateWeb(env, familyId, args as Partial<WebSettings>);
    case 'pause_web': {
      const minutes = Number(args.minutes);
      if (!Number.isFinite(minutes) || minutes <= 0) {
        throw new Error('pause_web requires minutes to be a positive number');
      }
      const pausedUntil = await setWebPause(env, familyId, minutes);
      return { pausedUntil, pausedUntilLocal: pausedUntil ? new Date(pausedUntil).toISOString() : null };
    }
    case 'resume_web':
      await setWebPause(env, familyId, null);
      return { resumed: true };
    case 'get_sites':
      return sitesReport(env, familyId, Number(args.days ?? 7) || 7);
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function rpcResult(id: JsonRpcRequest['id'], result: unknown): Response {
  return Response.json({ jsonrpc: '2.0', id: id ?? null, result });
}
function rpcError(id: JsonRpcRequest['id'], code: number, message: string): Response {
  return Response.json({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
}

export async function handleMcpRequest(
  env: Env,
  familyId: string,
  request: Request,
  takeCheck: TakeCheck,
): Promise<Response> {
  if (request.method === 'GET') {
    // No server-initiated stream; clients fall back to plain request/response.
    return new Response(null, { status: 405 });
  }
  let msg: JsonRpcRequest;
  try {
    msg = (await request.json()) as JsonRpcRequest;
  } catch {
    return rpcError(null, -32700, 'Parse error');
  }

  switch (msg.method) {
    case 'initialize':
      return rpcResult(msg.id, {
        protocolVersion: (msg.params?.protocolVersion as string) ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'savekidsfrombrainrot', version: '1.0.0' },
        instructions:
          'Manage a family\'s AI-powered parental controls for YouTube and websites: read activity and screen time, work the parent review queue, pin allow/block overrides, tune the plain-language rules, set limits and downtime, and test how specific URLs would be judged.',
      });
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return new Response(null, { status: 202 });
    case 'ping':
      return rpcResult(msg.id, {});
    case 'tools/list':
      return rpcResult(msg.id, { tools: TOOLS });
    case 'tools/call': {
      const name = String(msg.params?.name ?? '');
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      try {
        const result = await callTool(env, familyId, name, args, takeCheck);
        return rpcResult(msg.id, {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        });
      } catch (e) {
        return rpcResult(msg.id, {
          content: [{ type: 'text', text: e instanceof Error ? e.message : String(e) }],
          isError: true,
        });
      }
    }
    default:
      return rpcError(msg.id, -32601, `Method not found: ${msg.method}`);
  }
}
