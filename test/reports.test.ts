// @vitest-environment jsdom
//
// Bug and error reports: nothing typed at the table, no name and no join code may leave with one.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { errorWithoutWords } from '../src/shared/error-without-words.js';
import { startErrorReports, reportError } from '../src/shared/folkfork-errors.js';
import { mountBugReport, type BugReport } from '../src/client/folkfork-bug-report.js';
import { screenName } from '../src/client/render-key.js';
import { VERSION } from '../src/shared/version.js';

const thrownBy = (f: () => unknown): unknown => { try { f(); } catch (e) { return e; } throw new Error('did not throw'); };

describe('error reports', () => {
  it('drops everything a player or the story could have put in an error', () => {
    const fetch = vi.fn(() => Promise.resolve());
    const start = () => startErrorReports({ dsn: 'https://abc123@errors.example/7', game: 'whispers', version: VERSION, env: { fetch } });
    const sqlite = Object.assign(new Error('no such column: Wren'), { name: 'SqliteError', code: 'SQLITE_ERROR' });
    const errors = [
      new Error('LLM returned non-JSON: Wren slips past the guard in game K7QX2M'),
      thrownBy(() => new RegExp('Wren(')),
      thrownBy(() => JSON.parse('Wren')),
      thrownBy(() => 'x' in ('Wren' as unknown as object)),
      new Error('Wren\n    at Wren (whispered:1:2)'),
      sqlite,
      'Wren was thrown as a string',
    ];
    for (const e of errors) {
      start(); // afresh, because one start sends at most five
      expect(reportError(errorWithoutWords(e, 'dm chat'))).toBe(true);
    }
    const sent = JSON.stringify(fetch.mock.calls);
    expect(sent).not.toMatch(/Wren|K7QX2M|whispered/);
    expect(sent).toContain('dm chat: LLM returned non-JSON');
    expect(sent).toContain('reports.test.ts');
  });

  it('keeps the kind of error and the code, which say nothing about anyone', () => {
    const e = errorWithoutWords(Object.assign(new Error('Wren'), { name: 'SqliteError', code: 'SQLITE_BUSY' }), 'http');
    expect([e.name, e.message]).toEqual(['SqliteError', 'http: Message withheld (SQLITE_BUSY)']);
    expect(errorWithoutWords(new Error('LLM proxy returned 502')).message).toBe('LLM proxy returned 502');
  });
});

describe('the bug button', () => {
  let bug: BugReport;
  const page = readFileSync('index.html', 'utf8');
  const send = vi.fn(() => Promise.resolve({ ok: true as const }));
  beforeEach(() => {
    document.body.innerHTML = /<body>([\s\S]*)<script/.exec(page)![1]!;
    bug = mountBugReport({ game: 'whispers', version: VERSION, screen: () => screenName('dm-lobby:K7QX2M'), send });
  });
  afterEach(() => { bug.remove(); history.replaceState(null, '', '/'); });

  it('sends what was typed, the screen and the version, and no join code', async () => {
    history.replaceState(null, '', '/whispers/#/dm/K7QX2M');
    document.querySelector<HTMLElement>('[data-bug-report]')!.click();
    expect(bug.isOpen()).toBe(true);
    document.querySelector<HTMLElement>('.ff-bug [data-kind=game_bug]')!.click();
    document.querySelector<HTMLTextAreaElement>('.ff-bug textarea')!.value = 'The dice never landed';
    document.querySelector<HTMLElement>('.ff-bug .ff-send')!.click();
    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    expect(send).toHaveBeenCalledWith({ game: 'whispers', category: 'game_bug', text: 'The dice never landed', page: 'dm-lobby', version: VERSION });
  });

  it('is not there in kids and classroom mode', () => {
    for (const q of ['?mode=kids', '?mode=classroom']) {
      history.replaceState(null, '', `/whispers/${q}`);
      expect(bug.available()).toBe(false);
      expect(bug.open()).toBe(false);
    }
  });

  it('names only the fixed screens', () => {
    expect(screenName(null)).toBe('lobby');
    expect(screenName('waiting-room:K7QX2M')).toBe('waiting-room');
    expect(screenName('Wren:K7QX2M')).toBe('lobby');
  });
});

it('the version is package.json\'s', () => {
  expect(VERSION).toBe(JSON.parse(readFileSync('package.json', 'utf8')).version);
});
