// @vitest-environment jsdom
//
// The lobby as a classroom or kids page shows it.
import { describe, it, expect, beforeEach } from 'vitest';
import { renderLobby } from '../src/client/lobby.js';
import { AI_NOTICE } from '../src/client/folkfork-mode.js';
import type { WsClient } from '../src/client/ws-client.js';

const ws = { on() {}, onStatus() {}, send() {}, connected: true } as unknown as WsClient;
const lobby = (mode?: string) => {
  if (mode) document.documentElement.dataset.folkforkMode = mode;
  else delete document.documentElement.dataset.folkforkMode;
  document.body.innerHTML = '<div id="app"></div>';
  const root = document.getElementById('app')!;
  renderLobby(root, ws);
  return root;
};
const values = (root: HTMLElement, id: string) => [...root.querySelectorAll<HTMLOptionElement>(`${id} option`)].map(o => o.value);

beforeEach(() => { localStorage.clear(); sessionStorage.clear(); });

describe('the lobby', () => {
  it('says what goes to the AI, asks for no full name, and has no way to pay', () => {
    for (const mode of ['kids-ai', 'classroom-ai']) {
      const root = lobby(mode);
      expect(root.querySelector('.mode-notice')!.textContent).toBe(AI_NOTICE);
      expect((root.querySelector('#player-name') as HTMLInputElement).placeholder).toContain('not your full name');
      expect(root.querySelector('a[href^="http"]')).toBeNull();
      expect(values(root, '#dm-preset')).toEqual(['chronicler', 'professor']);
      expect(values(root, '#system-id')).toEqual(['fate-core']);
      expect(values(root, '#scenario-id')).toEqual(mode === 'kids-ai' ? [''] : ['', 'collapsed-mine', 'clockwork-vault']);
    }
  });

  it('is as it was without a mode', () => {
    const root = lobby();
    expect(root.querySelector('.mode-notice')).toBeNull();
    expect(root.querySelectorAll('.support-links a')).toHaveLength(2);
    expect(values(root, '#scenario-id')).toHaveLength(5);
    expect((root.querySelector('#player-name') as HTMLInputElement).placeholder).toBe('Your name');
  });
});
