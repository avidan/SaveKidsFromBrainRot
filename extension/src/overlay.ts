// Pieces of the full-screen card shared by the YouTube overlay (content.ts)
// and the website gate (gate.ts), so both look like the same product.

// Brand shield-and-sprout mark (inline so no web-accessible resources are needed).
export const BRAND_SVG =
  '<svg width="15" height="15" viewBox="0 0 128 128" xmlns="http://www.w3.org/2000/svg">' +
  '<rect x="4" y="4" width="120" height="120" rx="30" fill="#ea580c"/>' +
  '<path d="M64 15 L105 30 V62 C105 90 88 107 64 115 C40 107 23 90 23 62 V30 Z" fill="#fff"/>' +
  '<path d="M64 96 C64 96 64 78 64 70 M64 70 C64 52 52 42 34 42 C34 62 46 72 64 70 M64 62 C64 46 76 36 94 36 C94 56 82 66 64 62" fill="none" stroke="#ea580c" stroke-width="9" stroke-linecap="round" stroke-linejoin="round"/>' +
  '<path d="M34 42 C34 62 46 72 62 70 C62 52 52 42 34 42 Z" fill="#ea580c"/>' +
  '<path d="M94 36 C94 56 82 66 66 62 C66 46 76 36 94 36 Z" fill="#f97316"/></svg>';

// State icons for the overlay — branded line icons instead of OS emoji.
export type OverlayIcon = 'checking' | 'blocked' | 'time' | 'paused';
export const ICON_SVG: Record<OverlayIcon, string> = {
  checking:
    '<svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="#ea580c" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">' +
    '<circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.2 15.2 L20.5 20.5"/></svg>',
  blocked:
    '<svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="#ea580c" stroke-width="2.2" stroke-linecap="round">' +
    '<circle cx="12" cy="12" r="9"/><path d="M5.8 5.8 L18.2 18.2"/></svg>',
  time:
    '<svg width="36" height="36" viewBox="0 0 24 24" fill="#ea580c">' +
    '<path d="M12.5 3 A 9 9 0 1 0 21 11.5 A 7.2 7.2 0 0 1 12.5 3 Z"/></svg>',
  paused:
    '<svg width="36" height="36" viewBox="0 0 24 24" fill="#ea580c">' +
    '<rect x="7" y="5" width="3.6" height="14" rx="1.6"/><rect x="13.4" y="5" width="3.6" height="14" rx="1.6"/></svg>',
};
