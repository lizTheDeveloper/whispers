// @vitest-environment jsdom
//
// The first ten minutes as steps: each once, in order, and nothing from the table in any of them.
import { describe, it, expect, beforeEach, vi } from 'vitest';

type Handler = (msg: unknown) => void;
const sent: Array<[string, unknown]> = [];
const seen = new Set<string>();
vi.mock('../src/client/analytics.js', () => ({
  trackOnce: (name: string, data?: unknown) => {
    const key = name + JSON.stringify(data ?? {});
    if (!seen.has(key)) { seen.add(key); sent.push([name, data]); }
  },
}));

const SHEET = { name: 'SECRET NAME', highConcept: 'SECRET' };

async function table() {
  vi.resetModules();
  sent.length = 0;
  seen.clear();
  const { countNewPlayer } = await import('../src/client/new-player.js');
  document.body.innerHTML = '<div id="app"><div class="character-creator"><div class="tab-panel"><input /></div></div></div>';
  const root = document.getElementById('app')!;
  const on = new Map<string, Handler>();
  let out: (type: string) => void = () => {};
  countNewPlayer({ on: (t: string, h: Handler) => { on.set(t, h); }, onSend: (h: never) => { out = h; } } as never, root);
  return {
    says: (type: string, more: object = {}) => on.get(type)!({ type, ...more }),
    out: (type: string) => out(type),
    joined: (isOwner: boolean, tableRole: string | null, phase: string) =>
      on.get('room-joined')!({ type: 'room-joined', isOwner, tableRole, phase, joinCode: 'SECRET', playerName: 'SECRET' }),
    types: () => root.querySelector('input')!.dispatchEvent(new Event('input', { bubbles: true })),
    steps: () => sent.map(([name, data]) => (data as { step?: string } | undefined)?.step ?? name),
  };
}

beforeEach(() => { document.body.innerHTML = ''; });

describe('new player steps', () => {
  it('a host who plays: every step once, in order, with nothing from the table', async () => {
    const t = await table();
    for (let i = 0; i < 2; i++) { // doing it all twice counts nothing twice
      t.out('create');
      t.joined(true, null, 'lobby');
      t.out('dm-chat');
      t.joined(true, 'player', 'lobby');
      t.says('phase-change', { phase: 'character-creation' });
      t.types();
      t.says('character-preview', { definition: SHEET, readiness: { ready: false, detail: ['SECRET'] } });
      t.says('character-preview', { definition: SHEET, readiness: { ready: true, detail: [] } });
      t.out('submit-character');
      t.says('character-validated', { characterId: 'SECRET', approved: true, feedback: 'SECRET' });
      t.says('character-submitted', { characterId: 'SECRET', definition: SHEET });
      t.says('phase-change', { phase: 'playing' });
      t.says('whisper-ack', { status: 'rejected', message: 'SECRET' });
      t.says('whisper-ack', { status: 'delivered', message: 'SECRET' });
    }
    expect(t.steps()).toEqual([
      'setup_begun', 'world_ready', 'mission_started', 'character_tried', 'character_sheet', 'character_sent', 'mission_completed', 'first_whisper',
    ]);
    expect(JSON.stringify(sent)).not.toContain('SECRET');
  });

  it('a player who joins an open table waits for the host before counting as approved', async () => {
    const t = await table();
    t.out('join');
    t.joined(false, null, 'character-creation');
    t.says('character-submitted', { characterId: 'someone-else', definition: SHEET });
    t.out('submit-character');
    t.says('character-validated', { characterId: 'a', approved: true });
    expect(t.steps()).toEqual(['mission_started', 'character_sent']);
    t.says('character-submitted', { characterId: 'a', definition: SHEET });
    expect(t.steps().at(-1)).toBe('mission_completed');
  });

  it('coming back to a saved seat starts nothing again', async () => {
    const t = await table();
    t.out('rejoin');
    t.joined(false, null, 'character-creation');
    t.says('phase-change', { phase: 'character-creation' });
    expect(t.steps()).toEqual([]);
  });

  it('a host who runs the game opens the world but makes no character', async () => {
    const t = await table();
    t.out('create');
    t.joined(true, 'dm', 'lobby');
    t.says('phase-change', { phase: 'character-creation' });
    expect(t.steps()).toEqual(['world_ready']);
  });
});
