/**
 * Visit counts, in the studio's own Umami.
 *
 * No cookies, and nothing a player typed: whispers, chat, game and player names and join codes
 * never leave here. Umami's own page and click tracking is off, because the
 * address bar holds the join code; every event goes out with the fixed path below instead.
 *
 * Runs only on the studio's play domains. Off for Global Privacy Control and for
 * anyone another game on this domain has recorded as a child. The classroom and
 * kids pages don't have this file at all (vite.config.ts).
 */
import { folkforkMode } from './folkfork-mode.js';

const SITE = '0afa8101-69f6-469e-b6ff-bf91a46beb0b';
const PATH = '/whispers/';
const PLAY_DOMAINS = /(^|\.)(multiversegames\.ai|multiversestudios\.xyz)$/;
/** Events per page load: a safety net, a normal visit sends about ten. */
const CAP = 60;

type Data = Record<string, string | number>;
type Payload = Record<string, unknown>;
type Umami = { track: (build: (page: Payload) => Payload) => unknown };

const umami = (): Umami | undefined => (window as unknown as { umami?: Umami }).umami;

function stored(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}

/** Precursors and Pocket Precursors ask for an age; what they were told holds here too. */
export function knownChild(now = new Date()): boolean {
  if (stored('precursors.ageScreen') === 'child' || stored('precursors.pocket.age') === '13_or_younger') return true;
  try {
    if (JSON.parse(stored('precursors.kidMode') ?? 'null')?.enabled === true) return true;
    const birth = JSON.parse(stored('precursors.pocket.birth.v1') ?? 'null') as { y: number; m: number } | null;
    return !!birth && (now.getFullYear() - birth.y) * 12 + now.getMonth() + 1 - birth.m < 18 * 12;
  } catch { return true; }
}

let on = false;
let sent = 0;
let waiting: Array<[string | null, Data | undefined]> = [];
const seen = new Set<string>();

function send(name: string | null, data?: Data): void {
  try {
    const result = umami()?.track((page) => ({
      ...page,
      url: PATH,
      title: 'Whispers',
      ...(name ? { name, data } : {}),
    }));
    (result as Promise<unknown> | undefined)?.catch?.(() => {});
  } catch { /* counting never breaks the game */ }
}

/** Counts, fixed words and yes/no as 1/0 only. Never a name, a code or anything typed. */
export function track(name: string, data?: Data): void {
  if (!on || sent >= CAP) return;
  sent++;
  if (umami()) send(name, data);
  else waiting.push([name, data]); // the script is still on its way
}

/** Once per page load for each different set of details. */
export function trackOnce(name: string, data?: Data): void {
  const key = name + JSON.stringify(data ?? {});
  if (seen.has(key)) return;
  seen.add(key);
  track(name, data);
}

export function startAnalytics(loaded?: Data): void {
  try {
    const { hostname, search, origin } = location;
    const optedOut = (navigator as { globalPrivacyControl?: boolean }).globalPrivacyControl;
    if (on || !PLAY_DOMAINS.test(hostname) || optedOut || knownChild() || folkforkMode()) return;
    on = true;
    waiting = [[null, undefined]]; // the page view

    const script = document.createElement('script');
    script.defer = true;
    script.src = `https://analytics.${hostname.endsWith('.xyz') ? 'multiversestudios.xyz' : 'multiversegames.ai'}/script.js`;
    script.setAttribute('data-website-id', SITE);
    script.setAttribute('data-auto-track', 'false');
    if (navigator.webdriver || new URLSearchParams(search).has('qa')) script.setAttribute('data-tag', 'qa');
    script.onload = () => { for (const [name, data] of waiting.splice(0)) send(name, data); };
    script.onerror = () => { on = false; waiting = []; }; // blocked: stop quietly
    document.head.appendChild(script);

    track('game_loaded', loaded);

    let errors = 0;
    addEventListener('error', (e) => {
      if (!e.filename?.startsWith(origin) || errors++ >= 3) return;
      track('error_occurred', { kind: 'script', file: (e.filename.split('/').pop() ?? '').split('?')[0] ?? '', line: e.lineno });
    });
    addEventListener('click', (e) => {
      const link = e.target instanceof Element ? e.target.closest('[data-support]') : null;
      if (link) track('support_clicked', { method: link.getAttribute('data-support') ?? '', source: 'lobby' });
    }, true);

    // Only time with the page in view counts.
    const marks = [60, 300, 900, 1800];
    let seconds = 0;
    setInterval(() => {
      if (document.hidden) return;
      seconds += 5;
      if (marks[0] !== undefined && seconds >= marks[0]) track('session_milestone', { seconds: marks.shift()! });
    }, 5000);
  } catch { /* counting never breaks the game */ }
}
