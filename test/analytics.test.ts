// @vitest-environment jsdom
//
// Visit counts: what is sent, and above all when nothing is. The join code is
// in the address bar, so every payload is checked for it.
import { describe, it, expect, beforeEach, vi } from 'vitest';

type Sent = Record<string, unknown>;
let sent: Sent[];
let appended: HTMLScriptElement[];

async function load(host = 'play.multiversegames.ai', extra: Record<string, unknown> = {}) {
  vi.resetModules();
  vi.unstubAllGlobals();
  sent = [];
  appended = [];
  vi.stubGlobal('location', { hostname: host, origin: `https://${host}`, search: '', hash: '#/play/SECRET' });
  vi.stubGlobal('navigator', { webdriver: false, ...extra });
  delete (window as unknown as { umami?: unknown }).umami;
  vi.spyOn(document.head, 'appendChild').mockImplementation(((el: HTMLScriptElement) => { appended.push(el); return el; }) as never);
  return import('../src/client/analytics.js');
}

function scriptArrives() {
  (window as unknown as { umami: unknown }).umami = {
    track: (build: (p: Sent) => Sent) => { sent.push(build({ website: 'x', url: '/whispers/#/play/SECRET', title: 'Whispers' })); },
  };
  appended[0]!.onload!(new Event('load'));
}

beforeEach(() => { localStorage.clear(); vi.restoreAllMocks(); });

describe('visit counts', () => {
  it('loads the studio script for the domain the page is on, with its own tracking off', async () => {
    for (const [host, from] of [['play.multiversegames.ai', 'multiversegames.ai'], ['play.multiversestudios.xyz', 'multiversestudios.xyz']] as const) {
      (await load(host)).startAnalytics();
      expect(appended[0]!.src).toBe(`https://analytics.${from}/script.js`);
      expect(appended[0]!.getAttribute('data-auto-track')).toBe('false');
      expect(appended[0]!.getAttribute('data-website-id')).toBe('0afa8101-69f6-469e-b6ff-bf91a46beb0b');
    }
  });

  it('holds events until the script arrives, and never sends the join code', async () => {
    const a = await load();
    a.startAnalytics({ campus: 0 });
    a.trackOnce('session_started', { role: 'host', resumed: 0 });
    a.trackOnce('session_started', { role: 'host', resumed: 0 });
    expect(sent).toEqual([]);
    scriptArrives();
    a.trackOnce('scene_completed', { scene: 1 });
    expect(sent.map((e) => e.name)).toEqual([undefined, 'game_loaded', 'session_started', 'scene_completed']);
    expect(sent.every((e) => e.url === '/whispers/')).toBe(true);
    expect(JSON.stringify(sent)).not.toContain('SECRET');
  });

  it('does nothing off the play domains, under Global Privacy Control, or for a known child', async () => {
    const quiet = async (host?: string, nav?: Record<string, unknown>) => {
      const a = await load(host, nav);
      a.startAnalytics();
      a.track('game_start');
      expect(appended).toEqual([]);
    };
    await quiet('localhost');
    await quiet('multiversegames.ai.example.com');
    await quiet('notmultiversegames.ai');
    await quiet(undefined, { globalPrivacyControl: true });
    for (const [key, value] of [
      ['precursors.ageScreen', 'child'],
      ['precursors.pocket.age', '13_or_younger'],
      ['precursors.kidMode', '{"enabled":true}'],
      ['precursors.pocket.birth.v1', JSON.stringify({ y: new Date().getFullYear() - 9, m: 1 })],
      ['precursors.pocket.birth.v1', 'not json'],
    ] as const) {
      localStorage.clear();
      localStorage.setItem(key, value);
      await quiet();
    }
  });

  it('stops at its cap, and goes quiet when the script is blocked', async () => {
    const a = await load();
    a.startAnalytics();
    scriptArrives();
    for (let i = 0; i < 200; i++) a.track('scene_completed', { scene: i });
    expect(sent.length).toBe(61); // the page view and sixty events

    const b = await load();
    b.startAnalytics();
    appended[0]!.onerror!('blocked');
    b.track('game_start');
    scriptArrives();
    expect(sent).toEqual([]);
  });

  it('counts a support click by where it leads', async () => {
    const a = await load();
    a.startAnalytics();
    scriptArrives();
    document.body.innerHTML = '<a data-support="patreon"><b>x</b></a>';
    document.querySelector('b')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(sent.at(-1)).toMatchObject({ name: 'support_clicked', data: { method: 'patreon', source: 'lobby' } });
  });
});
