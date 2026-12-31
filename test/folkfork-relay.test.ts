// Classroom and kids tables and the AI: every call they make carries the mark
// that has the LLM relay scan it and keep it seven days, no call goes out
// without it, a child is told plainly when no answer comes, and a table with a
// safety flag is not cleared away until somebody has reviewed it.
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { startHarness, llmStub, type Harness } from './lib/server-harness.js';
import { connectWs, sendMsg } from './lib/ws-helpers.js';
import { seatOn, startPlayingGame, endGame, leave, waitUntil, type Seat } from './lib/playing-game.js';

let harness: Harness;
let server: typeof import('../src/server/index.js');
let db: import('better-sqlite3').Database;
let llm: typeof import('../src/server/agents/llm-client.js');
let scope: typeof import('../src/server/child-safety/reporter.js');
let sink: typeof import('../src/server/child-safety/sink.js');
const TOKEN = 'ingest-test';
const DAY = 24 * 60 * 60_000;

beforeAll(async () => {
  process.env.CHILD_SAFETY_INGEST_TOKEN = TOKEN;
  harness = await startHarness();
  server = await import('../src/server/index.js');
  llm = await import('../src/server/agents/llm-client.js');
  scope = await import('../src/server/child-safety/reporter.js');
  sink = await import('../src/server/child-safety/sink.js');
  db = (await import('../src/server/db.js')).getDb();
}, 30_000);
afterAll(async () => { await harness.stop(); delete process.env.CHILD_SAFETY_INGEST_TOKEN; }, 30_000);
afterEach(() => { llmStub.providers = { kidsChats: true }; llmStub.answerMarked = 200; });

const row = (id: string) => db.prepare('SELECT * FROM campaigns WHERE id = ?').get(id) as Record<string, any> | undefined;
const errors = (s: Seat) => s.log.filter(m => m.type === 'error').map(m => (m as { message: string }).message);
async function create(query: string, name = 'Class table'): Promise<{ seat: Seat; id: string }> {
  const seat = seatOn(await connectWs(harness.port, query));
  sendMsg(seat.ws, { type: 'create', name, dmPreset: 'chronicler', systemId: 'fate-core', scenarioId: null, houseRules: null });
  return { seat, id: (await seat.q.waitFor('room-joined', 10_000) as { campaignId: string }).campaignId };
}
const inTable = <T>(id: string | null, fn: () => T) => scope.runInSafetyScope({ campaignId: () => id }, fn);
const call = () => llm.callLlm({ messages: [{ role: 'user', content: 'hello' }] });
const held = (method: string, path = '', body?: object, token = TOKEN) => fetch(`http://localhost:${harness.port}/api/internal/child-safety/held${path}`, {
  method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
});
const idleTime = () => Date.now() + 2 * DAY;

describe('a normal table', () => {
  it('sends what it always sent', async () => {
    const from = harness.receivedBodies.length;
    const { seat, id } = await create('');
    await seat.q.waitFor('dm-chat-reply', 10_000);
    sendMsg(seat.ws, { type: 'dm-chat', text: 'A lighthouse, please.' });
    await seat.q.waitFor('world-seed-draft', 10_000); // the last call that message makes
    const sent = harness.receivedBodies.slice(from).map(b => JSON.parse(b));
    expect(sent.length).toBeGreaterThan(0);
    for (const b of sent) for (const k of ['folkforkMode', 'chatId']) expect(b).not.toHaveProperty(k);
    expect(row(id)!.folkfork_chat_id).toBeNull();
    // With no classroom or kids table anywhere, a call from outside any table is an ordinary one.
    await expect(call()).resolves.toBeTruthy();
    await leave(seat);
  });
});

describe('a mode table', () => {
  it('marks every call it makes, from setting up the world to the epilogue, with its own random chat id', async () => {
    const from = harness.receivedBodies.length;
    const game = await startPlayingGame(harness.port, 'Class table', '?mode=kids-ai');
    await waitUntil(() => harness.receivedBodies.slice(from).some(b => b.includes('You ARE Vex')), 20_000, "a character's turn");
    await endGame(game.host);
    const sent = harness.receivedBodies.slice(from).map(b => JSON.parse(b));
    expect(sent.length).toBeGreaterThan(8);
    const { folkfork_chat_id: chatId } = row(game.campaignId)!;
    expect(chatId).toMatch(/^[0-9a-f]{32}$/);
    expect(chatId).not.toBe(game.campaignId);
    for (const b of sent) expect([b.folkforkMode, b.chatId]).toEqual(['kids-ai', chatId]);
    // Nothing else that could say who or which table.
    expect(harness.receivedBodies.slice(from).join('')).not.toContain(game.campaignId);
    await leave(game.host, game.player);
  }, 60_000);

  it('never lets a call out unmarked: whose it is must be known', async () => {
    const { seat, id } = await create('?mode=kids-ai');
    await seat.q.waitFor('dm-chat-reply', 10_000);
    const from = harness.receivedBodies.length;
    await expect(call()).rejects.toThrow(llm.KidsRelayError); // no scope at all
    await expect(inTable(null, call)).rejects.toThrow(llm.KidsRelayError);
    await expect(inTable('deleted-table', call)).rejects.toThrow(llm.KidsRelayError);
    db.prepare("UPDATE campaigns SET folkfork_mode = 'teen-ai' WHERE id = ?").run(id);
    await expect(inTable(id, call)).rejects.toThrow(llm.KidsRelayError);
    db.prepare("UPDATE campaigns SET folkfork_mode = 'kids-ai', folkfork_chat_id = NULL WHERE id = ?").run(id);
    await expect(inTable(id, call)).rejects.toThrow(llm.KidsRelayError);
    expect(harness.receivedBodies.length).toBe(from);
    await leave(seat);
  });

  it('sends nothing to a relay that does not know the mark, and says one plain line', async () => {
    llmStub.providers = {};
    const from = harness.receivedBodies.length;
    const { seat } = await create('?mode=classroom-ai');
    await seat.q.waitFor('dm-chat-reply', 10_000);
    for (const text of ['A lighthouse, please.', 'A lighthouse.']) {
      sendMsg(seat.ws, { type: 'dm-chat', text });
      await seat.q.waitFor('dm-chat-reply', 10_000);
    }
    expect(errors(seat)).toEqual(['The storyteller can’t answer right now. Please try again in a little while.']);
    expect(harness.receivedBodies.length).toBe(from);
    await leave(seat);
  });

  it('there is no other way to an AI: only these files make a request', () => {
    const src = join(__dirname, '..', 'src', 'server');
    const files = (dir: string): string[] => readdirSync(dir).flatMap(f => (statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : [join(dir, f)]));
    const calling = files(src).filter(f => /\bfetch(Impl)?\(|https?\.request\(/.test(readFileSync(f, 'utf8'))).map(f => f.slice(src.length + 1)).sort();
    // image-gen: never for a mode table (game-loop.ts). outbox: the evidence vault and its alerts.
    expect(calling).toEqual(['agents/llm-client.ts', 'child-safety/outbox.ts', 'image-gen.ts']);
  });
});

describe('a safety flag keeps the table', () => {
  const flag = (id: string | null) => inTable(id, () => sink.noteSexualFloor({ items: ['BENIGN TEST FIXTURE, NOT A REAL FLAG'], detector: 'judge', label: 'test', origin: 'human' }));

  it("raised by the game's own floor: held until reviewed, gone 90 days after a dismissal", async () => {
    const { seat, id } = await create('?mode=kids-ai');
    const other = await create('?mode=kids-ai');
    flag(id);
    await leave(seat, other.seat);
    server.clearOldModeTables(Date.now() + 500 * DAY);
    expect(row(other.id)).toBeUndefined();
    expect(row(id)).toBeTruthy();

    expect((await held('GET', '', undefined, 'wrong')).status).toBe(401);
    const list = await (await held('GET')).json() as Array<{ campaignId: string; chatId: string }>;
    expect(list.map(t => t.campaignId)).toEqual([id]);
    expect(JSON.stringify(list)).not.toContain('Class table');
    expect((await held('POST', `/${id}/review`, { outcome: 'maybe' })).status).toBe(400);
    // By the id the relay has for it.
    expect((await held('POST', `/${list[0]!.chatId}/review`, { outcome: 'dismissed' })).status).toBe(200);
    server.clearOldModeTables(Date.now() + 89 * DAY);
    expect(row(id)).toBeTruthy();
    server.clearOldModeTables(Date.now() + 91 * DAY);
    expect(row(id)).toBeUndefined();
  });

  it('confirmed: never cleared by itself, and by hand only after a year', async () => {
    const { seat, id } = await create('?mode=kids-ai');
    flag(id);
    await leave(seat);
    expect((await held('POST', `/${id}/review`, { outcome: 'confirmed' })).status).toBe(200);
    expect((await held('POST', `/${id}/review`, { outcome: 'dismissed' })).status).toBe(409);
    flag(id);
    server.clearOldModeTables(Date.now() + 4000 * DAY);
    expect((await held('DELETE', `/${id}`)).status).toBe(409);
    db.prepare('UPDATE campaigns SET safety_reviewed_at = ? WHERE id = ?').run(Date.now() - 366 * DAY, id);
    expect((await held('DELETE', `/${id}`)).status).toBe(200);
    expect(row(id)).toBeUndefined();
  });

  it('refused by the relay: held, stopped, and told in one plain line', async () => {
    const game = await startPlayingGame(harness.port, 'Class table', '?mode=kids-ai');
    llmStub.answerMarked = 400;
    await waitUntil(() => errors(game.player).length > 0, 20_000, 'the line');
    expect(errors(game.player)).toEqual(['The storyteller can’t go on with this story. Please start a new one from your link.']);
    expect(row(game.campaignId)!.safety_held_at).toBeGreaterThan(0);
    expect(server.gameLoops.get(game.joinCode)?.pausedReason).toBe('host');
    await leave(game.host, game.player);
    server.clearOldModeTables(idleTime());
    expect(row(game.campaignId)).toBeTruthy();
  }, 60_000);

  it('in the words that opened the table, before there was a table', async () => {
    const s = { campaignId: () => null } as import('../src/server/child-safety/reporter.js').SafetyScope;
    scope.runInSafetyScope(s, () => sink.noteSexualFloor({ items: ['BENIGN TEST FIXTURE TWO'], detector: 'backstop', label: 'test', origin: 'human' }));
    expect(s.flaggedWithoutTable).toBe(true);
  });

  it('does nothing to a normal table', async () => {
    const { seat, id } = await create('');
    flag(id);
    expect(row(id)!.safety_held_at).toBeNull();
    await leave(seat);
  });
});

describe('a table that is cleared away', () => {
  it('is gone from the bytes of the database file and its log too', async () => {
    const { seat, id } = await create('?mode=classroom-ai', 'GONEWORD table');
    await seat.q.waitFor('dm-chat-reply', 10_000);
    sendMsg(seat.ws, { type: 'dm-chat', text: 'GONEWORD lighthouse' });
    await seat.q.waitFor('dm-chat-reply', 10_000);
    const onDisk = () => readdirSync(harness.dataDir).filter(f => f.startsWith('whispers.db')).map(f => readFileSync(join(harness.dataDir, f)).toString('latin1')).join('');
    expect(onDisk()).toContain('GONEWORD');
    await leave(seat);
    server.clearOldModeTables(idleTime());
    expect(row(id)).toBeUndefined();
// Written afresh once nobody is playing.
    await waitUntil(() => { server.clearOldModeTables(idleTime()); return !onDisk().includes('GONEWORD'); }, 10_000, 'the words to be gone');
  }, 15_000);
});
