// The page's half of the classroom and kids links, without a browser: the mode
// comes from the mark on <html> alone, and nothing is counted, signed in or
// left on the computer.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { folkforkMode } from '../src/client/folkfork-mode.js';
import { isCabinetMode } from '../src/client/campus-cabinet.js';
import { startAnalytics } from '../src/client/analytics.js';
import { WsClient } from '../src/client/ws-client.js';
import { loadSessions, saveSession, playUrl } from '../src/client/session-store.js';

const page = (mode?: string) => {
  const added: unknown[] = [];
  vi.stubGlobal('document', { documentElement: { dataset: mode ? { folkforkMode: mode } : {} }, createElement: () => ({ setAttribute() {} }), head: { appendChild: (el: unknown) => added.push(el) } });
  return added;
};
const store = () => {
  const kept = new Map<string, string>();
  return { kept, getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => { kept.set(k, v); } };
};
afterEach(() => { vi.unstubAllGlobals(); });

describe('a classroom or kids page', () => {
  it('knows its mode from <html>, and only the two that have a game', () => {
    for (const [mark, mode] of [['kids-ai', 'kids-ai'], ['classroom-ai', 'classroom-ai'], ['kids', null], ['x', null], [undefined, null]] as const) {
      page(mark);
      expect(folkforkMode()).toBe(mode);
    }
  });

  it('counts nothing and signs nobody in', () => {
    vi.stubGlobal('location', { hostname: 'play.multiversegames.ai', search: '?cabinet=campus', origin: 'https://play.multiversegames.ai' });
    const added = page('kids-ai');
    startAnalytics();
    expect(added).toEqual([]);
    const framed = { self: 1, top: 2, location: { search: '?cabinet=campus' } } as unknown as Window;
    expect(isCabinetMode(framed)).toBe(false);
    page();
    expect(isCabinetMode(framed)).toBe(true);
  });

  it('keeps its seats in the tab and leaves the normal ones alone', () => {
    const local = store();
    const tab = store();
    vi.stubGlobal('localStorage', local);
    vi.stubGlobal('sessionStorage', tab);
    const seat = { campaignId: 'c', joinCode: 'ABCDEF', gameName: 'G', role: 'player', playerName: 'Sam', sessionToken: 't', phase: 'lobby', lastSeen: 1 } as const;
    page('kids-ai');
    saveSession({ ...seat });
    expect(local.kept.size).toBe(0);
    expect(loadSessions()).toHaveLength(1);
    page();
    expect(loadSessions()).toHaveLength(0);
    saveSession({ ...seat });
    expect(local.kept.size).toBe(1);
  });

  it('tells its socket the mode, and its links keep it', () => {
    const urls: string[] = [];
    vi.stubGlobal('location', { protocol: 'https:', host: 'play.multiversegames.ai', origin: 'https://play.multiversegames.ai', pathname: '/whispers/', search: '?mode=kids-ai' });
    vi.stubGlobal('WebSocket', class { constructor(url: string) { urls.push(url); } });
    page('kids-ai');
    void new WsClient().connect();
    page();
    void new WsClient().connect();
    expect(urls).toEqual(['wss://play.multiversegames.ai/whispers/ws?mode=kids-ai', 'wss://play.multiversegames.ai/whispers/ws']);
    expect(playUrl('ABCDEF')).toBe('https://play.multiversegames.ai/whispers/?mode=kids-ai#/play/ABCDEF');
  });
});
