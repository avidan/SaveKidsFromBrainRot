// Small "a few minutes left" window. Text comes from our own background page;
// it is only ever set as text, never as markup.
const q = new URLSearchParams(location.search);
const minutes = Math.max(1, Number(q.get('m')) || 1);
const site = q.get('site');
const left = minutes === 1 ? '1 minute' : `${minutes} minutes`;
const why = q.get('why');

document.getElementById('main')!.textContent =
  why === 'downtime' || why === 'device'
    ? `Websites close in ${left}`
    : why === 'site-limit' && site
      ? `${left} left on ${site} today`
      : `${left} of browsing left today`;
setTimeout(() => window.close(), 20_000);

export {};
