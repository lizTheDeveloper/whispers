// Classroom and kids links: which mode an address asks for, what each allows,
// and the page the server answers with.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import { request, type Server } from 'node:http';
import { modeOf, capRating, ratingsFor, modeScenarios } from '../src/shared/folkfork-mode.js';
import { createForMode, modePages, modeCsp } from '../src/server/folkfork-mode.js';
import { cabinetFraming } from '../src/server/framing.js';
import { setupRatingBlock } from '../src/server/agents/dm.js';

describe('the mode an address asks for', () => {
  it('reads every spelling, in either case', () => {
    for (const [query, mode] of [
      ['?mode=classroom', 'classroom'], ['?MODE=Kids', 'kids'], ['?mode=classroom-ai', 'classroom-ai'], ['?a=1&mode=KIDS-AI', 'kids-ai'],
      ['?classroom=true', 'classroom'], ['?classroom=1', 'classroom'], ['?Kids=TRUE', 'kids'], ['?kids=1', 'kids'],
    ] as const) expect(modeOf(`/${query}`), query).toBe(mode);
  });

  it('takes the strictest of several, and nothing else is a mode', () => {
    expect(modeOf('/?mode=classroom-ai&mode=kids-ai')).toBe('kids-ai');
    expect(modeOf('/?mode=classroom-ai&kids=1')).toBe('kids');
    expect(modeOf('/?mode=kids-ai&classroom=true')).toBe('classroom');
    for (const url of ['/', '/?', '/?mode=', '/?mode=mature', '/?classroom=0', '/?kids=yes', '/?classroom-ai=1', '/#/play/ABC?mode=kids', '/?mode=%E0%A4%A']) expect(modeOf(url), url).toBeNull();
  });
});

describe('what a mode allows', () => {
  it('holds the rating: Gentle for kids, Storybook at most for a classroom', () => {
    expect(ratingsFor('kids-ai')).toEqual(['gentle']);
    expect(ratingsFor('classroom-ai')).toEqual(['gentle', 'storybook']);
    expect(ratingsFor(null)).toEqual(['gentle', 'storybook', 'adventure', 'mature']);
    expect(capRating('mature', 'classroom-ai')).toBe('storybook');
    expect(capRating('storybook', 'kids-ai')).toBe('gentle');
    expect(capRating('gentle', 'classroom-ai')).toBe('gentle');
    expect(capRating('mature', null)).toBe('mature');
  });

  it('makes a table only of what its page offers, whatever the message says', () => {
    const asked = { type: 'create', name: 'Class 4B', dmPreset: 'trickster', systemId: 'dnd5e', scenarioId: 'haunted-masquerade', houseRules: 'Gore.', campusIdentity: 'x' } as const;
    expect(createForMode('classroom-ai', asked)).toEqual({ type: 'create', name: 'Class 4B', dmPreset: 'chronicler', systemId: 'fate-core', scenarioId: null, houseRules: null });
    expect(createForMode('classroom-ai', { ...asked, dmPreset: 'professor', scenarioId: 'collapsed-mine' })).toMatchObject({ dmPreset: 'professor', scenarioId: 'collapsed-mine' });
    expect(createForMode('kids-ai', { ...asked, scenarioId: 'collapsed-mine' }).scenarioId).toBeNull();
    expect(modeScenarios('kids-ai')).toEqual([]);
  });

  it('tells the setup chat the levels it has, and never to ask for anything private', () => {
    const kids = setupRatingBlock({ rating: 'gentle', explicit: true, mode: 'kids-ai' });
    expect(kids).not.toMatch(/Mature|Adventure|Storybook/);
    expect(kids).toContain('never ask for a real name');
    expect(setupRatingBlock({ rating: 'storybook', explicit: true })).not.toContain('real name');
  });
});

describe('the page', () => {
  const GAME = '<!DOCTYPE html>\n<html lang="en">\n<head><script type="module" src="/whispers/assets-classroom/main.js"></script></head><body></body></html>';
  let server: Server;
  let unbuilt: Server;
  const serve = (page: string | null) => {
    const app = express();
    app.use(cabinetFraming);
    app.use(modePages(page));
    app.use((_req, res) => { res.type('html').send('THE NORMAL PAGE'); });
    return new Promise<Server>(r => { const s = app.listen(0, () => r(s)); });
  };
  beforeAll(async () => { server = await serve(GAME); unbuilt = await serve(null); });
  afterAll(() => { server.close(); unbuilt.close(); });

  const get = (path: string, on = server, host = 'play.multiversegames.ai') => new Promise<{ status: number; headers: Record<string, unknown>; body: string }>((resolve, reject) => {
    request({ port: (on.address() as { port: number }).port, path, headers: { host } }, res => {
      let body = '';
      res.on('data', c => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }));
    }).on('error', reject).end();
  });

  it('is the normal one, untouched, without a mode', async () => {
    const res = await get('/?cabinet=campus');
    expect(res.body).toBe('THE NORMAL PAGE');
    expect(res.headers['x-folkfork-mode']).toBeUndefined();
  });

  it('is the classroom build for the -ai links, marked, with every guard in its headers', async () => {
    for (const mode of ['kids-ai', 'classroom-ai']) {
      const res = await get(`/?mode=${mode}`);
      expect(res.status).toBe(200);
      expect(res.body).toContain(`<html lang="en" data-folkfork-mode="${mode}">`);
      expect(res.headers['x-folkfork-mode']).toBe(mode);
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      expect(res.headers['cache-control']).toBe('no-store');
      const csp = String(res.headers['content-security-policy']);
      expect(csp).toContain('connect-src wss://play.multiversegames.ai/whispers/ws;');
      expect(csp).toContain('script-src play.multiversegames.ai/whispers/assets-classroom/;');
      expect(csp).toContain('frame-ancestors');
      expect(csp).not.toMatch(/-src[^;]*'self'/);
    }
  });

  it('says Whispers is not in the lists without AI, at any path, with nothing to run', async () => {
    for (const path of ['/?mode=kids', '/index.html?classroom=1', '/anything/else.js?mode=classroom']) {
      const res = await get(path);
      expect(res.status).toBe(200);
      expect(res.body).toContain('isn’t in this list');
      expect(res.body).not.toMatch(/<script|https?:/);
      expect(String(res.headers['content-security-policy'])).toContain("default-src 'none'");
    }
    expect((await get('/?mode=kids')).body).toContain('href="/?mode=kids"');
  });

  it('never falls back to the normal page: not when the classroom build is missing, not for an odd Host', async () => {
    for (const res of [await get('/?mode=kids-ai', unbuilt), await get('/?mode=kids-ai', server, 'x; script-src *')]) {
      expect(res.status).toBe(503);
      expect(res.body).not.toContain('NORMAL');
    }
    expect(modeCsp('localhost:3000')).toContain('connect-src ws://localhost:3000/whispers/ws;');
  });
});
