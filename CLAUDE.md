# SaveKidsFromBrainRot — agent context

AI-native parental controls for YouTube and, optionally, every other website.
Parents write **plain-language criteria**; Claude judges every channel, video and
site a kid encounters against them. Everything
is administered remotely from a web dashboard. Self-hosted per family on
Cloudflare's free tier; each family brings their own Anthropic API key.

Read this file before changing anything — it encodes decisions and gotchas that
are not visible in the code.

## Architecture (one paragraph)

A **Cloudflare Worker** (`backend/`, Hono v4 + D1/SQLite) is the single server:
device API, parent dashboard API, REST API, MCP server, and — via Workers
static assets — it also serves the built dashboard, so one `wrangler deploy`
ships everything. The **dashboard** (`dashboard/`, React 18 + Mantine 7 + Vite)
is the parent UI. The **extension** (`extension/`, TypeScript, WebExtensions
MV3, esbuild) runs on kids' machines: Chrome (store-distributed) and Safari on
iPadOS (converter-packaged; see `ios/README.md`). `shared/types.ts` is the
single source of truth for every wire type — backend, dashboard, and extension
all import it; change shapes there first.

## The filtering model

- **Two-tier AI judging** (`backend/src/claude.ts`): channel-level triage
  (batched, cheap, `effort: 'low'`, cached `channelTtlDays`, default 30)
  filters feeds wholesale; video-level judging runs at click time (cached
  `videoTtlDays`, default 90 — was "forever" until Sep 2026; expiry lets
  re-checks pick up model/criteria-interpretation drift), with an escalation
  pass (thumbnail via Claude vision + transcript excerpt) for borderline
  calls.
- **Verdicts**: `allow` | `block` | `unsure`. Unsure and AI-blocks land in the
  parent **review queue**; parent decisions become permanent **overrides**,
  which always beat the AI and are global across criteria modes.
- **Fail closed, always.** Unevaluated content is hidden; backend/AI
  unreachable → `unsure` (block) unless the family chose `failMode: 'open'`.
  Never weaken this in an edit.
- **Quiet filtering** (default on): pending tiles are `display:none`, not
  blurred — kids only ever see approved videos appear (no FOMO, no evidence of
  filtering). One root class (`html.skfbr-quiet`) + CSS; don't reintroduce
  visible placeholders.
- **Criteria modes**: `week` and optional `weekend` criteria, switched by a
  weekly schedule evaluated in the family's IANA timezone
  (`backend/src/mode.ts`). **Verdict caches are keyed by mode** (D1 PK
  `(family_id, mode, target)` and extension storage keys
  `channelVerdicts:<mode>`), so schedule flips never re-evaluate anything.
  Editing one mode's criteria clears only that mode's caches.
- **Daily-cap enforcement is device-side and recomputes the mode locally.**
  The extension derives week/weekend from `settings.schedule` via
  `shared/schedule.ts` (one impl, shared with backend `mode.ts`) rather than
  trusting the cached `policy.activeMode` — a laptop that last synced on the
  weekend must not enforce the 120-min weekend cap into the week. Verdict-cache
  keying still uses the server's baked-in mode (`cacheMode`). The daily counter
  resets at FAMILY-timezone midnight (`localDate`), and a 401 self-unpair now
  preserves `usage`/`lastBeat` so a transient revoke + managed re-pair can't
  hand the kid a fresh allowance.
- **Time limits** (dashboard **Time** tab): family-wide `dailyLimitMinutes` /
  `weekendDailyLimitMinutes` plus `timeWarningMinutes` (kid-facing countdown
  chip when ≤ N minutes remain; null = off). Per-device "more time today"
  bonus lives in `devices.bonus_minutes`/`bonus_date` (YYYY-MM-DD in the
  family timezone via `localDate()` in `mode.ts`), granted from
  `/dashboard/devices/:id/extend`, and rides to the device on `/policy` as
  `deviceBonusMinutes` (device-authed route, so it can carry device-scoped
  data). Extension counts usage locally, adds the bonus to the limit, and
  un-latches the "time's up" overlay when remaining time recovers.
- **Site-visit reporting** (groundwork for site-level control): the extension
  listens to `tabs.onUpdated` (requires the `tabs` permission — Chrome warns
  "Read your browsing history"; force-installs auto-accept, manual store
  installs get disabled pending re-approval), aggregates visits per HOSTNAME
  only (never full URLs — deliberate privacy floor), and batch-posts
  `site_visit` events (detail `{count}`) on the 5-min alarm or at 25 distinct
  hosts. `service.sitesReport()` aggregates them; surfaced on the Activity
  tab ("Sites visited") and `/dashboard/sites` + `/api/v1/sites`. Safari
  hides tab URLs without per-site grants, so the Safari build quietly
  reports nothing. Store listing + privacy.html disclose the collection —
  keep them in sync if the scope ever changes.
- **Cache-invalidation contract**: `policies.updated_at` bump ⇒ extensions drop
  local verdict caches on next sync. Bump it when verdict-relevant things
  change (criteria, overrides); do NOT bump for pause or mode flips.

## Website controls (everything outside YouTube)

- **Off by default, and inert when off.** `webActive()` gates every entry
  point; an upgrade changes nothing on a kid's machine until a parent opts in.
- `shared/web.ts` holds all the rules as pure functions (site keys, pins,
  SafeSearch, downtime, limits, `decideWeb`), used by server and extension.
  Order in `decideWeb`: pause → block-today → downtime → daily total → site
  limit → parent pin → AI. Downtime, limits, pause and SafeSearch work with the
  AI filter off.
- **Modes**: `monitor` (opens everything, judges in the background), `block`
  (holds a new site until it's judged), `pinned` (parent's list only, no AI).
- **A verdict covers a site, not a page.** `siteKey()` = registrable domain,
  except hosting platforms (`*.github.io`, `*.translate.goog`, …: every
  subdomain is its own site), a few split giants (`docs.google.com`), and
  `sites.google.com/view/<name>`. One AI call per site per
  `verdictTtlDays`, family-wide, capped by `maxNewChecksPerDay`.
- **Privacy floor**: the device sends the site key only. The Worker fetches the
  site's public front page itself (`backend/src/site.ts`) as evidence; page
  addresses and page content never leave the device. Front-page text is
  untrusted input to the prompt, and the rubric says so.
- **Separate from YouTube on purpose**: own rules text, own table
  (`web_policies`, NOT `settings_json`, which YouTube-page saves overwrite
  whole), own cache version (`rulesUpdatedAt`, NOT `policies.updated_at`). A
  parent can switch YouTube off in its criteria without closing the web.
- **How a page is held** (`extension/src/web.ts`): background navigation events
  point the tab at `gate.html`. No host permissions and no content script, so
  no new permission prompt: `webNavigation` shares the "browsing history"
  warning `tabs` already has, `idle` has none. `notifications` WOULD add one,
  which is why warnings are a badge plus a small `notice.html` window.
- Non-answers (AI down, budget used up) are never cached; the gate says it
  couldn't check, and backs off 5 minutes between automatic retries.
- The browsing clock ticks every 30s (`skfbr-web-tick`, exists only while a
  control is on) and counts the focused tab, or an audible one; idle, other
  apps and sleep are free. The same tick re-checks open tabs and syncs policy
  about every minute.
- **Known gaps**: other browsers and apps; iframes on allowed sites (YouTube
  embeds are still filtered); a POST to a never-seen site is replayed as a GET
  after the check; a page can answer a forced close with a "Leave site?"
  dialog. Safari doesn't get any of this (tab addresses are hidden there).

## Extension internals (`extension/src/`)

- `ext.ts` — ALL WebExtension API access goes through `ext` (Safari's
  promise-based `browser`, else `chrome`). Never call `chrome.*` directly:
  Safari's `chrome` alias is callback-flavored and awaiting it hangs.
- `background.ts` — policy sync (5-min alarm, with timer fallback for Safari,
  + 60s refresh piggybacked on heartbeats), mode-scoped local verdict caches,
  override fast-paths, MDM managed-storage auto-pairing (Chrome-only;
  re-adopted every alarm cycle so cleared state self-heals), screen-time
  accounting. **401 from the backend = parent revoked the device → clear
  storage (self-unpair). Any other error → keep enforcing last-synced policy.**
- `content.ts` — feed filtering (MutationObserver + `ITEM_SELECTOR` covering
  desktop `ytd-*`/`yt-lockup-view-model` and mobile `ytm-*` markup), watch-page
  gate (hold playback + overlay until verdict), embed gate, **miniplayer
  guard** (corner popup can start unvetted playback — queue plays — so anything
  playing there needs an allow verdict), Shorts blocking, parent **pause**
  (full-page overlay, all states), distraction removal (Unhook-style CSS
  toggles via `html.skfbr-*` classes), heartbeat every 30s. A 500ms tick runs
  the cheap watchdogs (pause reconcile, miniplayer, autoplay-off).
- **No self-serve unpair exists — keep it that way.** Removal is
  parent-initiated (dashboard revoke → 401 → self-unpair). There is
  deliberately no UNPAIR message handler.
- Overlay screens share one `showOverlay()` (white card, brand footer, branded
  SVG state icons — no emoji). Styles in `static/content.css`.
- **YouTube DOM churn is the main maintenance burden.** When filtering misses
  content, suspect new markup; extend the selector lists and keep the
  fail-closed hiding of unattributed video cards.

## Identity & release invariants (do not break)

- **Extension ID `fkegepdokopkgklbpbkphdemnbinjhoc` is load-bearing**: managed
  storage domains (`com.google.Chrome.extensions.<id>`), force-install
  profiles, and the store listing all key on it. It derives from
  `extension/skfbr-signing-key.pem` — **never committed** (gitignored `*.pem`),
  never regenerate. The manifest `key` field pins the ID for load-unpacked.
- **Chrome release**: bump `static/manifest.json` version → `npm run
  pack:store` → upload `skfbr-store.zip` (human, via CWS dev console; zip
  contains `key.pem` on purpose — that's what preserves the ID). Do NOT add
  host permissions to the Chrome manifest casually — new ones can disable the
  extension for store users pending re-approval (that's why `m.youtube.com` is
  Safari-manifest-only, added by `build.mjs --safari`).
- **Legacy self-hosted feed** (`dashboard/public/plugin/` + crx3 packing) still
  serves the owner's MDM-managed Macs; keep it working until those move to the
  store build. The Worker rewrites `/plugin/updates.xml`'s codebase to the
  serving origin (`run_worker_first`).
- **Safari/iPadOS**: `npm run build:safari` → `dist-safari/` → Apple converter
  on a Mac (`ios/README.md`). No managed storage, alarms not guaranteed —
  both already handled; keep new code inside those guards.

## Backend specifics (`backend/src/`)

- `index.ts` — routes (device `/policy` `/evaluate/*` `/events` `/pair`;
  dashboard `/dashboard/*`; REST `/api/v1/*` via API keys; MCP at `/mcp`
  (Bearer) and `/mcp/:key` (claude.ai connectors)). `web.ts` owns website
  controls. `service.ts` is the shared
  family-ops layer for REST+MCP — add new programmatic features there, not
  inline. `mcp.ts` is a hand-rolled Streamable-HTTP JSON-RPC server (16 tools).
- **Signups auto-lock after the first family** (each account spends the
  operator's Anthropic key); multi-family is opt-in via `OPEN_SIGNUPS` secret.
- **Auth hardening**: parent session tokens are stored SHA-256-hashed (raw
  token returned once at login); login / password-reset / pairing are
  rate-limited per client IP via fixed-window counters in the `rate_limits`
  D1 table (auto-created once per isolate by middleware, so old deployments
  need no manual migration).
- **Claude API model gates** (`claude.ts`): `output_config.effort` and
  `fallbacks` are only sent to models that accept them (`supportsEffort` /
  `supportsFallbacks`) — sending them to e.g. `claude-haiku-4-5` 400s every
  evaluation. `max_tokens: 16000` because thinking shares the budget.
  Evaluation failures embed the error text into the verdict reason —
  self-diagnosis via the review queue; preserve that.
- Settings live in `policies.settings_json` (schema-agnostic JSON; deep-merge
  nested objects with `DEFAULT_SETTINGS` at every read site — there are four).
  `paused_until` and `weekend_criteria` are separate columns so settings saves
  can't clobber them.
- Schema changes: `schema.sql` is idempotent for fresh deploys; existing
  deployments need explicit `ALTER`/migration via
  `npx wrangler d1 execute skfbr --remote --command "..."`. Verdict tables are
  pure caches — drop/recreate is a legal migration.
- Secrets: `ANTHROPIC_API_KEY` (optional — when unset, the key entered in the
  dashboard is read from the `server_config` D1 table via `anthropicKey(env)`
  in `claude.ts`, cached 60s per isolate; the secret, when present, always
  wins and makes `/dashboard/ai-key` read-only), `RESEND_API_KEY`/`NOTIFY_FROM`
  (email, optional), `OPEN_SIGNUPS` (optional). Notifications also go via
  ntfy.sh (topic stored in settings; topic = secret).
- **One-click deploy** (Deploy-to-Cloudflare button in README/SETUP): the
  button forks the repo, provisions an empty D1, and runs Workers Builds with
  wrangler.toml's `[build]` hook (which builds the dashboard). The Worker
  self-applies `schema.sql` on first request when the `families` table is
  missing (middleware in `index.ts`; schema imported as text via the
  `[[rules]]` Text entry) — so keep `schema.sql` splittable on `;` with only
  full-line `--` comments (a `;` inside a trailing comment broke every fresh
  deploy once; `tests/bootstrap.test.ts` guards it). The root-directory prompt in the button flow must
  be answered `backend`.

## Build / verify / deploy

```bash
# tests: npm test at the root (needs npm install in backend/ and extension/). Real Worker on
#        in-memory SQLite + the real background script in a pretend Chrome; Claude is faked.
# typecheck everything (backend, dashboard, extension each have `npm run typecheck`)
# extension:  cd extension  && npm run build        (Chrome dist/)
#             npm run build:safari                  (adds dist-safari/)
#             npm run pack:store                    (skfbr-store.zip; needs the pem)
# dashboard:  cd dashboard  && npm run build        (dist/ — REQUIRED before worker deploy: [assets] points at it)
# deploy:     cd backend    && npx wrangler deploy  (worker + dashboard assets)
#             cd dashboard  && npx wrangler pages deploy dist --project-name skfbr-dashboard --branch main --commit-dirty=true
# fresh stack (new family / friend): npm run setup   (root; interactive, idempotent)
```

- Cloudflare auth is a **mint-use-delete token** in `CLOUDFLARE_API_TOKEN` —
  the owner creates one per work session and deletes it after. It must be a
  **custom token** (Workers Scripts / Cloudflare Pages / D1, all Edit).
  Role-template tokens ("Super Administrator") verify fine but are rejected by
  exactly the upload endpoints wrangler needs — if deploys 401 while reads
  work, that's the cause; don't debug elsewhere.
- Production: `api.rosskids.com` (Worker + dashboard), `app.rosskids.com`
  (Pages mirror of the same dist; hosts the legacy plugin feed the kids'
  profiles point at). D1 database `skfbr`. Deploy both targets when the
  dashboard changed.
- **Verification pattern** (no staging env): `scratchpad`-style demo server
  serving `dashboard/dist` with mocked API + Playwright screenshots
  (Chromium at `/opt/pw-browsers/chromium`); D1 ground truth via
  `wrangler d1 execute --remote --json`; `wrangler tail` for live logs. Real
  YouTube behavior can only be tested on a real machine — say so rather than
  claiming it.
- **PR review process**: before judging a PR merge-ready, rebase (or merge)
  the PR branch onto the latest `main` locally and run verification against
  that combined state — GitHub's "mergeable" flag only detects textual
  conflicts, not semantic ones. There is no staging env and merges deploy to
  prod quickly, so the pre-merge check is the whole safety net.

## Operational gotchas (each cost real debugging time)

- **Never `pkill -f`/`pgrep -f` a pattern contained in your own command line**
  — it kills the launching shell (exit 143/144). Kill by port:
  `ss -tlnp | grep :PORT`.
- macOS Chrome reads extension policy from the dedicated
  `com.google.Chrome.extensions.<id>` preference domain — **not** the
  `3rdparty` manifest key (Windows/ChromeOS only). The mobileconfig generator
  (`dashboard/src/mobileconfig.ts`) and `mosyle/` templates encode this.
- Manually-installed `.mobileconfig` profiles work without an MDM (System
  Settings → Profiles) — that's the "Mac setup profile" Devices-tab flow.
- Extension service-worker death mid-batch strands work: keep evaluation
  batches small (10), timeboxed (90s), and re-queued on failure.
- Dashboard `/plugin/*` must stay `Cache-Control: no-cache` (`_headers`) or
  Chrome serves stale update feeds from the edge.
- The repo is **public** (MIT). No secrets, tokens, kid names, or personal
  data in commits — history was scrubbed once already; don't make it need a
  second scrub. Commit messages must not name AI model identifiers.

## Current state / roadmap

Shipped: everything above, first-run onboarding wizard (opens with a
Connect-the-AI key step), install-confirmation modal, one-command installer
(`install.sh` / `npm run setup`), Deploy-to-Cloudflare button (self-applying
schema + dashboard-entered API key), brand (sprout-in-shield, `logo.svg`
canonical), CWS listing (unlisted) at v0.2.10.
Validated on a real iPhone (Sep 2026): Xcode-converted Safari build pairs and
filters live YouTube on mobile markup — the `ytm-*` selectors and Safari
background lifecycle work in practice. (Conversion gotchas hit on the way:
stale provisioning-profile cache, and the extension target's bundle ID must be
the app's ID + suffix.)
Open threads: a real click-through of the Deploy button flow (the monorepo
root-directory behavior is unverified from the sandbox); the deeper iOS
checklist (watch-page gate, blocked overlay + kid request, distractions,
screen-time accrual, desktop-markup flip) plus iPad; moving the owner's Mosyle
Macs from the legacy feed to the store build, then retiring crx packing;
per-mode distraction toggles is a cheap natural extension.
