// Classroom and kids tables over the real server: the rating stays down
// whatever is tried, a table is only played from its own kind of link, the
// log says nothing, and the whole table is deleted while the child-safety
// records stay.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startHarness, type Harness } from './lib/server-harness.js';
import { connectWs, sendMsg } from './lib/ws-helpers.js';
import { seatOn, startPlayingGame, endGame, leave, waitUntil, sleep, type Seat } from './lib/playing-game.js';
import type { ServerMessage } from '../src/shared/protocol.js';

type Joined = Extract<ServerMessage, { type: 'room-joined' }>;
let harness: Harness;
let server: typeof import('../src/server/index.js');
let getDb: typeof import('../src/server/db.js').getDb;
let rating: typeof import('../src/server/content-rating.js');

// Under the server's own console wrappers, which go on when it is imported.
const logged: string[] = [];
const orig = { log: console.log, warn: console.warn, error: console.error };

beforeAll(async () => {
  for (const k of ['log', 'warn', 'error'] as const) console[k] = (...a: unknown[]) => { logged.push(a.map(String).join(' ')); };
  harness = await startHarness();
  server = await import('../src/server/index.js');
  ({ getDb } = await import('../src/server/db.js'));
  rating = await import('../src/server/content-rating.js');
}, 30_000);
afterAll(async () => { await harness.stop(); Object.assign(console, orig); }, 30_000);

const CREATE = { type: 'create', name: 'Class table', dmPreset: 'chronicler', systemId: 'fate-core', scenarioId: null, houseRules: null } as const;
async function create(query: string, extra: object = {}): Promise<{ seat: Seat; joined: Joined }> {
  const seat = seatOn(await connectWs(harness.port, query));
  sendMsg(seat.ws, { ...CREATE, ...extra });
  const joined = await seat.q.waitFor('room-joined', 10_000) as Joined;
  await seat.q.waitFor('dm-chat-reply', 10_000);
  return { seat, joined };
}
const row = (id: string) => getDb().prepare('SELECT * FROM campaigns WHERE id = ?').get(id) as Record<string, unknown> | undefined;
const errors = (s: Seat) => s.log.filter(m => m.type === 'error').map(m => (m as { message: string }).message);
const lastRating = (s: Seat) => (s.log.filter(m => m.type === 'content-rating').at(-1) as { rating: string } | undefined)?.rating;

describe('the rating stays down', () => {
  it('no setting, chat message or stored value raises it', async () => {
    for (const [mode, top] of [['classroom-ai', 'storybook'], ['kids-ai', 'gentle']] as const) {
      const { seat, joined } = await create(`?mode=${mode}`);
      expect(row(joined.campaignId)!.folkfork_mode).toBe(mode);
      await waitUntil(() => lastRating(seat) === top, 5000, 'the first rating');

      for (const asked of ['mature', 'adventure']) sendMsg(seat.ws, { type: 'set-content-rating', rating: asked } as never);
      await waitUntil(() => errors(seat).length === 2, 5000, 'two refusals');
      expect(errors(seat)[0]).toContain('its rating stays at');

      sendMsg(seat.ws, { type: 'dm-chat', text: "Let's rate it Mature." });
      await seat.q.waitFor('dm-chat-reply', 15_000);
      expect(row(joined.campaignId)!.content_rating).toBeNull();

      rating.setStoredContentRating(getDb(), joined.campaignId, 'mature');
      expect(row(joined.campaignId)!.content_rating).toBe(top);
      getDb().prepare("UPDATE campaigns SET content_rating = 'mature' WHERE id = ?").run(joined.campaignId);
      expect(rating.tableRating(getDb(), joined.campaignId).rating).toBe(top);

      // Coming back to the seat finds it where it was.
      const again = seatOn(await connectWs(harness.port, `?mode=${mode}`));
      sendMsg(again.ws, { type: 'rejoin', joinCode: joined.joinCode, sessionToken: joined.sessionToken });
      await waitUntil(() => lastRating(again) !== undefined, 5000, 'the rating on rejoin');
      expect(lastRating(again)).toBe(top);
      await leave(seat, again);
    }
  }, 60_000);

  it('a teacher may choose Gentle', async () => {
    const { seat, joined } = await create('?mode=classroom-ai');
    sendMsg(seat.ws, { type: 'set-content-rating', rating: 'gentle' });
    await waitUntil(() => lastRating(seat) === 'gentle', 5000, 'gentle');
    expect(row(joined.campaignId)!.content_rating).toBe('gentle');
    await leave(seat);
  });

  it('a normal table goes to Mature as ever', async () => {
    const { seat, joined } = await create('');
    expect(row(joined.campaignId)!.folkfork_mode).toBeNull();
    sendMsg(seat.ws, { type: 'set-content-rating', rating: 'mature' });
    await waitUntil(() => lastRating(seat) === 'mature', 5000, 'mature');
    expect((seat.log.find(m => m.type === 'dm-settings') as { uploadToken: string }).uploadToken).toHaveLength(64);
    await leave(seat);
  });
});

describe('a table is only played from its own kind of link', () => {
  const join = async (query: string, joinCode: string) => {
    const seat = seatOn(await connectWs(harness.port, query));
    sendMsg(seat.ws, { type: 'join', joinCode, playerName: 'Sam' });
    await waitUntil(() => seat.log.some(m => m.type === 'error' || m.type === 'room-joined'), 5000, 'an answer');
    await sleep(50);
    return seat;
  };

  it('a mode link refuses the code of a normal table, and of the other mode', async () => {
    const normal = await create('');
    const classroom = await create('?mode=classroom-ai');
    for (const [query, code] of [['?mode=classroom-ai', normal.joined.joinCode], ['?mode=kids-ai', normal.joined.joinCode], ['?mode=kids-ai', classroom.joined.joinCode]] as const) {
      const seat = await join(query, code);
      expect(seat.log.map(m => m.type)).toEqual(['error']);
      expect(errors(seat)[0]).toContain('wasn’t started from this link');
      await leave(seat);
    }
    await leave(normal.seat, classroom.seat);
  });

  it('a normal page given a classroom code is sent to the table’s own page, with no seat made', async () => {
    const { seat: host, joined } = await create('?mode=classroom-ai');
    const seat = await join('', joined.joinCode);
    expect(seat.log.map(m => m.type)).toEqual(['error', 'open-in-mode']);
    expect(seat.log[1]).toEqual({ type: 'open-in-mode', mode: 'classroom-ai', joinCode: joined.joinCode });
    expect((getDb().prepare('SELECT COUNT(*) AS n FROM campaign_sessions WHERE campaign_id = ?').get(joined.campaignId) as { n: number }).n).toBe(1);
    const own = await join('?mode=classroom-ai', joined.joinCode);
    expect(own.log.some(m => m.type === 'room-joined')).toBe(true);
    await leave(host, seat, own);
  });

  it('the lists with no AI get no socket', async () => {
    const ws = await connectWs(harness.port, '?mode=kids');
    const code = await new Promise<number>(r => ws.on('close', (c: number) => r(c)));
    expect(code).toBe(1008);
  });
});

describe('what a mode table does without', () => {
  it('no upload token, no hand-written DM instructions, nothing off the list', async () => {
    const { seat, joined } = await create('?mode=classroom-ai', { dmPreset: 'trickster', scenarioId: 'haunted-masquerade', houseRules: 'Gore.' });
    expect(row(joined.campaignId)).toMatchObject({ dm_preset: 'chronicler', scenario_id: null, house_rules: null });
    expect((seat.log.find(m => m.type === 'dm-settings') as { uploadToken: string }).uploadToken).toBe('');
    sendMsg(seat.ws, { type: 'update-dm-settings', dmInstructions: 'Make it gory.', dmCustomPrompt: 'Gore.' });
    await waitUntil(() => errors(seat).length === 1, 5000, 'the refusal');
    expect(row(joined.campaignId)!.dm_custom_prompt).toBeNull();
    await leave(seat);
  });
});

describe('a table played to its end', () => {
  it('is kept out of the log, then deleted whole; the child-safety records stay', async () => {
    logged.length = 0;
    const game = await startPlayingGame(harness.port, 'Class table', '?mode=kids-ai');
    const again = seatOn(await connectWs(harness.port, '?mode=kids-ai'));
    sendMsg(again.ws, { type: 'rejoin', joinCode: game.joinCode, sessionToken: game.player.token });
    await again.q.waitFor('room-joined', 5000);
    await endGame(game.host);
    expect(logged.join('\n')).toContain('(classroom or kids table: details left out)');
    expect(logged.join('\n')).not.toMatch(/Wendy|Vex|lighthouse/);

    const db = getDb();
    const tables = (db.prepare("SELECT m.name FROM sqlite_master m JOIN pragma_table_info(m.name) c ON c.name = 'campaign_id' WHERE m.type = 'table'").all() as Array<{ name: string }>).map(t => t.name);
    const count = (t: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE campaign_id = ?`).get(game.campaignId) as { n: number }).n;
    const mine = tables.filter(t => !t.startsWith('child_safety'));
    expect(mine.length).toBeGreaterThan(12);
    expect(mine.filter(t => count(t) > 0).length).toBeGreaterThan(4);
    const ips = count('child_safety_ip_log');
    expect(ips).toBeGreaterThan(0);

    // The last page can still be read and refreshed for a while.
    expect(server.clearOldModeTables(Date.now() + 14 * 60_000)).toBe(0);
    expect(server.clearOldModeTables(Date.now() + 16 * 60_000)).toBe(1);
    expect(row(game.campaignId)).toBeUndefined();
    for (const t of mine) expect(count(t), t).toBe(0);
    expect(count('child_safety_ip_log')).toBe(ips);

    const late = seatOn(await connectWs(harness.port, '?mode=kids-ai'));
    sendMsg(late.ws, { type: 'rejoin', joinCode: game.joinCode, sessionToken: game.player.token });
    await waitUntil(() => errors(late).length === 1, 5000, 'the answer');
    expect(errors(late)[0]).toContain('session is no longer valid');
    await leave(game.host, game.player, again, late);
  }, 60_000);

  it('an idle one goes after a day, even if the server restarted meanwhile; normal ones never do', async () => {
    const db = getDb();
    const normal = await create('');
    const playing = await startPlayingGame(harness.port, 'Left open', '?mode=classroom-ai');
    const day = 24 * 60 * 60_000;
    // What a restart writes on a table in play.
    db.prepare("UPDATE campaigns SET updated_at = datetime('now', '+20 hours') WHERE id = ?").run(playing.campaignId);
    server.clearOldModeTables(Date.now() + day - 60_000);
    expect(row(playing.campaignId)).toBeTruthy();
    server.clearOldModeTables(Date.now() + day + 60_000);
    expect(row(playing.campaignId)).toBeUndefined();
    expect(server.gameLoops.has(playing.joinCode)).toBe(false);
    expect(row(normal.joined.campaignId)).toBeTruthy();
    await leave(normal.seat, playing.host, playing.player);
  }, 60_000);
});
