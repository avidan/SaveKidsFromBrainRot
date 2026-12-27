// The page a tab shows while a website is being checked, and when it can't
// open. Lives inside the extension, so the site itself never starts loading.

import type { WebBlockCode } from '../../shared/web';
import { ext } from './ext';
import type { SiteCheckResponse } from './messages';
import { BRAND_SVG, ICON_SVG, type OverlayIcon } from './overlay';

const target = new URLSearchParams(location.search).get('u') ?? '';
const root = document.getElementById('root')!;
let shown: string | null = null; // what the card currently says, to avoid redrawing on every poll
let reported = false;

function clock(at: number): string {
  const d = new Date(at);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString()
    ? time
    : `${d.toLocaleDateString([], { weekday: 'long' })} at ${time}`;
}

function copyFor(r: Extract<SiteCheckResponse, { open: false }>): { icon: OverlayIcon; title: string; message: string } {
  const back = r.until ? ` Back at ${clock(r.until)}.` : '';
  const copy: Record<WebBlockCode, { icon: OverlayIcon; title: string; message: string }> = {
    paused: { icon: 'paused', title: 'The internet is on a break', message: `A grown-up pressed pause.${back}` },
    device: {
      icon: 'time',
      title: 'Done for today',
      message: 'A grown-up turned the browser off for the rest of the day. See you tomorrow!',
    },
    downtime: { icon: 'time', title: r.label ?? 'Downtime', message: `Websites are closed right now.${back}` },
    limit: {
      icon: 'time',
      title: "That's all for today!",
      message: 'Your browsing time is used up. It resets tomorrow. Go build something cool!',
    },
    'site-limit': {
      icon: 'time',
      title: `That's all for ${r.label ?? r.site} today`,
      message: 'The time for this site is used up. Other sites still work.',
    },
    pin: { icon: 'blocked', title: `${r.site} is closed`, message: "This site isn't on your family's list." },
    'not-listed': {
      icon: 'blocked',
      title: `${r.site} isn't on your list yet`,
      message: 'Only sites a grown-up picked can open. You can ask for this one.',
    },
    ai: {
      icon: 'blocked',
      title: `${r.site} is closed`,
      message: "This site doesn't match your family's rules. Let's find something else!",
    },
    unsure: r.unanswered
      ? {
          icon: 'checking',
          title: `Couldn't check ${r.site}`,
          message: 'It stays closed until it can be checked. Try again in a minute, or ask a grown-up.',
        }
      : {
          icon: 'blocked',
          title: `${r.site} needs a grown-up`,
          message: 'We asked your grown-up to take a look at this site first.',
        },
  };
  return copy[r.code];
}

function button(label: string, onClick: (b: HTMLButtonElement) => void, ghost = false): HTMLButtonElement {
  const b = document.createElement('button');
  b.textContent = label;
  if (ghost) b.className = 'skfbr-ghost';
  b.addEventListener('click', () => onClick(b));
  return b;
}

function draw(card: { icon: OverlayIcon; title: string; message: string; spinner?: boolean }, actions: HTMLElement[]): void {
  document.title = card.title;
  const el = document.createElement('div');
  el.className = 'skfbr-card';
  const icon = document.createElement('div');
  icon.className = 'skfbr-emoji';
  icon.innerHTML = ICON_SVG[card.icon];
  const h1 = document.createElement('h1');
  h1.textContent = card.title;
  const p = document.createElement('p');
  p.textContent = card.message;
  el.append(icon, h1, p);
  if (card.spinner) {
    const s = document.createElement('div');
    s.className = 'skfbr-spinner';
    el.append(s);
  }
  if (actions.length > 0) {
    const row = document.createElement('div');
    row.className = 'skfbr-actions';
    row.append(...actions);
    el.append(row);
  }
  const brand = document.createElement('div');
  brand.className = 'skfbr-brand';
  brand.innerHTML = BRAND_SVG;
  brand.append(' Protected by SaveKidsFromBrainRot');
  el.append(brand);
  root.replaceChildren(el);
}

function drawChecking(message: string): void {
  shown = null;
  draw({ icon: 'checking', title: 'One second…', message, spinner: true }, []);
}

async function check(resync = false): Promise<void> {
  let r: SiteCheckResponse;
  try {
    r = (await ext.runtime.sendMessage({ type: 'CHECK_SITE', url: target, resync })) as SiteCheckResponse;
  } catch {
    return; // background restarting; the poll below asks again
  }
  if (r.open) {
    location.replace(r.url);
    // A link that turns out to be a download leaves this page where it is.
    setTimeout(() => {
      draw({ icon: 'checking', title: 'Opening…', message: 'If this was a download, you can close this tab.' }, []);
    }, 5000);
    return;
  }
  const { site, code } = r;
  if (!reported) {
    reported = true;
    if (['pin', 'not-listed', 'ai', 'unsure'].includes(code)) {
      void ext.runtime.sendMessage({ type: 'REPORT_BLOCKED', targetKind: 'site', targetId: site, title: site });
    }
  }
  const key = `${code}:${r.unanswered}:${r.until ?? ''}`;
  if (shown === key) return;
  shown = key;
  const actions: HTMLElement[] = [];
  if (r.canAsk) {
    actions.push(
      button('Ask my grown-up', (b) => {
        b.disabled = true;
        b.textContent = 'Asked! They’ll take a look 💌';
        void ext.runtime.sendMessage({ type: 'REQUEST_ACCESS', targetKind: 'site', targetId: site, title: site });
      }),
      button(
        'Check again',
        () => {
          drawChecking('Checking with the latest rules.');
          void check(true);
        },
        true,
      ),
    );
  }
  if (history.length > 1) actions.push(button('Go back', () => history.back(), true));
  draw(copyFor(r), actions);
}

if (/^https?:\/\//i.test(target)) {
  drawChecking("Checking this site against your family's rules.");
  void check();
  // Opens by itself when a pause lifts, downtime ends or a grown-up says yes.
  setInterval(() => {
    if (!document.hidden) void check();
  }, 15_000);
} else {
  draw({ icon: 'blocked', title: 'Nothing to open', message: 'This tab has no address.' }, []);
}
