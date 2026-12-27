// What the server learns about a website before the AI judges it: the public
// front page, fetched by the Worker itself with no cookies and nothing about
// the kid. The page the kid was actually opening is never sent here.

export interface SiteEvidence {
  reachable: boolean;
  /** Where the front page ended up, when it redirected to another host. */
  redirectedTo?: string;
  title?: string;
  description?: string;
  headings?: string[];
  textExcerpt?: string;
}

const TIMEOUT_MS = 5000;
const MAX_BYTES = 200_000;

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125 Safari/537.36';

function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function clean(s: string, max: number): string {
  return decodeEntities(s.replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/** Exported for tests. Regex-level parsing is enough: this is a hint, not a DOM. */
export function extractEvidence(html: string): Omit<SiteEvidence, 'reachable'> {
  const meta = (name: string): string | undefined => {
    for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
      const key = /\b(?:name|property)\s*=\s*["']?([^"'\s>]+)/i.exec(tag)?.[1]?.toLowerCase();
      if (key !== name) continue;
      const content = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
      if (content) return clean(content[1] ?? content[2] ?? '', 500) || undefined;
    }
    return undefined;
  };
  const visible = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template)\b[\s\S]*?<\/\1>/gi, ' ');
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
  const body = visible.replace(/<head\b[\s\S]*?<\/head>/i, ' ');
  return {
    title: (title && clean(title, 200)) || meta('og:title'),
    description: meta('description') ?? meta('og:description'),
    headings: [...visible.matchAll(/<h[12]\b[^>]*>([\s\S]*?)<\/h[12]>/gi)]
      .map((m) => clean(m[1], 120))
      .filter(Boolean)
      .slice(0, 8),
    textExcerpt: clean(body, 1500) || undefined,
  };
}

async function readCapped(res: Response): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  while (bytes < MAX_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    text += decoder.decode(value, { stream: true });
  }
  await reader.cancel().catch(() => undefined);
  return text;
}

export async function fetchSiteEvidence(site: string): Promise<SiteEvidence> {
  try {
    const res = await fetch(`https://${site}`, {
      headers: { 'user-agent': UA, accept: 'text/html', 'accept-language': 'en' },
      redirect: 'follow',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const landed = res.url ? new URL(res.url).hostname.replace(/^www\./, '') : '';
    const host = site.split('/')[0];
    const redirectedTo = landed && landed !== host && !landed.endsWith(`.${host}`) ? landed : undefined;
    if (!res.ok || !/text\/html|application\/xhtml/i.test(res.headers.get('content-type') ?? '')) {
      await res.body?.cancel().catch(() => undefined);
      return { reachable: res.ok, redirectedTo };
    }
    return { reachable: true, redirectedTo, ...extractEvidence(await readCapped(res)) };
  } catch {
    return { reachable: false }; // many sites refuse servers; the AI still knows the name
  }
}
