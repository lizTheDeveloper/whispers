// Folkfork game kit 1.0.1. A copy: change it in multiverse_games/shared/game-kit.
// Folkfork error reports: sends a game's crashes to the studio's GlitchTip.
// Source: multiverse_games/shared/game-kit/folkfork-errors.js. Change it there, then copy it to the games.
//
// No library, no cookies, no player data. A report is only: what kind of error, its message with
// quoted text, addresses and numbers taken out, where in our code it happened, the game, its version,
// and the browser's name. Never the page's query, what a player typed, a click trail, or an id.
//
// Nothing is sent in classroom or kids mode, with Global Privacy Control on, outside the live
// addresses, or while `allowed()` says no. Works in browsers and in Node (18+).

/** The classroom or kids mode this page is in, or ''. Same links and cookie as every studio game. */
export function folkforkMode(win = globalThis) {
  const doc = win.document;
  const set = doc?.documentElement?.dataset?.folkforkMode;
  if (set) return set;
  let q;
  try { q = new URLSearchParams(win.location?.search || ''); } catch { q = new URLSearchParams(); }
  const on = (name) => /^(true|1)$/i.test(q.get(name) || '');
  if (on('kids')) return 'kids';
  const named = (q.get('mode') || '').toLowerCase();
  if (/^(classroom|kids)(-ai)?$/.test(named)) return named;
  if (on('classroom')) return 'classroom';
  let cookie = '';
  try { cookie = doc?.cookie || ''; } catch { /* a sandboxed frame has no cookies */ }
  return /(?:^|;\s*)folkfork_mode=((?:classroom|kids)(?:-ai)?)(?:;|$)/.exec(cookie)?.[1] || '';
}

const LIVE_HOSTS = ['multiversegames.ai', 'multiversestudios.xyz', 'folkfork.games'];
const isOurs = (h) => LIVE_HOSTS.some((s) => h === s || h.endsWith(`.${s}`));
// So one broken loop can't flood GlitchTip: five reports for a page load, twenty an hour for a server, which runs for weeks.
const PAGE_LIMIT = 5;
const SERVER_LIMIT = 20;
const HOUR = 3600e3;

/** An error's message without anything a player could have typed: quoted text, addresses, long numbers. */
export function scrubMessage(message) {
  return String(message ?? '')
    // From the first quote mark to the last of its kind, because typed words hold quotes and apostrophes too.
    .replace(/"[\s\S]*"|"[\s\S]*$/, '"…"')
    .replace(/“[\s\S]*”|“[\s\S]*$/, '"…"')
    .replace(/`[\s\S]*`/, '`…`')
    .replace(/'[\s\S]*'/, "'…'")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<url>')
    .replace(/\S+@\S+\.\S+/g, '<email>')
    .replace(/\d{4,}/g, '<n>')
    .slice(0, 200);
}

/** A stack as GlitchTip frames, oldest first. Addresses lose their query and hash. */
export function parseStack(stack) {
  const frames = [];
  for (const line of String(stack || '').split('\n').slice(0, 50)) {
    const m = /^\s*at (?:(.*?) \()?(.*?):(\d+):(\d+)\)?$/.exec(line) || /^(.*?)@(.*?):(\d+):(\d+)$/.exec(line);
    if (!m) continue;
    frames.push({
      function: (m[1] || '?').slice(0, 100),
      filename: m[2].replace(/[?#].*$/, ''),
      lineno: Number(m[3]),
      colno: Number(m[4]),
      in_app: !/node_modules|^node:/.test(m[2]),
    });
  }
  return frames.reverse();
}

// Browser extensions and in-app browsers run their scripts in our page. A stack with none of our
// files in it isn't our bug.
function isForeign(frames, origin) {
  return frames.length > 0 && frames.every((f) => {
    if (!/^[a-z][a-z0-9+.-]*:/i.test(f.filename)) return false;
    try {
      const u = new URL(f.filename);
      if (u.protocol === 'http:' || u.protocol === 'https:') return u.origin !== origin && !isOurs(u.hostname);
      return /^(about|data|javascript|user-script|resource|webkit-masked-url|[a-z-]*extension):$/.test(u.protocol);
    } catch { return false; }
  });
}

// Not defects: the network dropped, the player left, or the browser is only grumbling.
const NOISE = /^(?:TypeError: )?(?:Failed to fetch|Load failed|NetworkError\b|network error|cancelled$)|AbortError|ResizeObserver loop|^NotAllowedError|^Script error\.?$/i;

const hex = (n) => {
  const b = new Uint8Array(n);
  globalThis.crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
};

let current = null;

/**
 * Start reporting. Call it once, as early as the page can.
 * @param {{ dsn: string, game: string, version?: string, allowed?: () => boolean, env?: any, force?: boolean }} o
 *   dsn: the game's own GlitchTip address. Empty means off. allowed: the game's own switch, such as an
 *   age answer; asked again before every report. force: send from a local address too (tests).
 * @returns {{ report: (error: unknown) => boolean, stop: () => void }}
 */
export function startErrorReports({ dsn, game, version = '', allowed = () => true, env = globalThis, force = false }) {
  current?.stop();
  const m = /^(https?):\/\/([0-9a-z]+)@([^/]+)\/(\d+)$/i.exec(dsn || '');
  const inBrowser = !!env.document;
  const seen = new Set();
  const limit = inBrowser ? PAGE_LIMIT : SERVER_LIMIT;
  let sent = 0;
  let since = Date.now();
  let stopped = false;

  const may = () => {
    if (!m || stopped) return false;
    if (!inBrowser && Date.now() - since >= HOUR) { since = Date.now(); sent = 0; seen.clear(); }
    if (sent >= limit) return false;
    if (inBrowser) {
      if (folkforkMode(env) || env.navigator?.globalPrivacyControl || env.navigator?.webdriver) return false;
      if (!force && !isOurs(env.location?.hostname || '')) return false;
    }
    try { return allowed() !== false; } catch { return false; }
  };

  function report(error) {
    try {
      if (!may()) return false;
      const isError = error instanceof Error || (error && typeof error === 'object' && 'stack' in error);
      const type = String((isError && error.name) || 'Error').slice(0, 60);
      const raw = isError ? error.message : typeof error === 'string' ? error : 'Something that is not an Error was thrown';
      if (NOISE.test(raw) || NOISE.test(`${type}: ${raw}`)) return false;
      const frames = parseStack(isError ? error.stack : '');
      if (inBrowser && isForeign(frames, env.location?.origin)) return false;
      const value = scrubMessage(raw);
      const top = frames[frames.length - 1];
      const key = `${type}|${value}|${top?.filename}|${top?.lineno}|${top?.colno}`;
      if (seen.has(key)) return false;
      seen.add(key);
      sent += 1;
      const id = hex(16);
      const event = {
        event_id: id,
        timestamp: Date.now() / 1000,
        platform: inBrowser ? 'javascript' : 'node',
        level: 'error',
        environment: 'production',
        ...(version ? { release: `${game}@${version}` } : {}),
        tags: { game, side: inBrowser ? 'browser' : 'server' },
        exception: { values: [{ type, value, ...(frames.length ? { stacktrace: { frames } } : {}) }] },
        // The path only. A query or a hash can hold a key, a name or an invite.
        ...(inBrowser ? { request: { url: `${env.location.origin}${env.location.pathname}` } } : {}),
      };
      const body = [{ event_id: id, sent_at: new Date().toISOString() }, { type: 'event' }, event].map((x) => JSON.stringify(x)).join('\n');
      const url = `${m[1]}://${m[3]}/api/${m[4]}/envelope/?sentry_key=${m[2]}&sentry_version=7`;
      // text/plain keeps it a simple request; no cookies and no referrer go along.
      Promise.resolve(env.fetch(url, {
        method: 'POST', body, keepalive: true, credentials: 'omit', referrerPolicy: 'no-referrer',
        headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      })).catch(() => {});
      return true;
    } catch { return false; } // reporting a crash must never cause one
  }

  const onError = (e) => { if (e?.error || e?.message) report(e.error || e.message); };
  const onRejection = (e) => { if (e?.isTrusted !== false) report(e.reason); };
  if (inBrowser && m) {
    env.addEventListener('error', onError);
    env.addEventListener('unhandledrejection', onRejection);
  }
  const api = {
    report,
    stop() {
      stopped = true;
      env.removeEventListener?.('error', onError);
      env.removeEventListener?.('unhandledrejection', onRejection);
      if (current === api) current = null;
    },
  };
  current = api;
  return api;
}

/** Report an error the game caught itself. Does nothing until startErrorReports has run. */
export function reportError(error) { return current ? current.report(error) : false; }

/**
 * For a Node server: report a crash without changing what the crash does. The process still dies
 * on an uncaught exception and still warns or dies on a rejection, exactly as before.
 */
export function watchServer(proc = globalThis.process) {
  proc.on('uncaughtExceptionMonitor', (e) => { reportError(e); });
}
