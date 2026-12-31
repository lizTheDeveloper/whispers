import { screenFor } from './render-key.js';
import { trackOnce } from './analytics.js';
import type { WsClient } from './ws-client.js';
import type { ServerMessage } from '../shared/protocol.js';
import type { GamePhase, TableRole } from '../shared/types.js';

/**
 * The first ten minutes, one step at a time: where do people give up?
 *
 * It says only that a step was reached, once per page load, and every step's name is a constant in
 * this file. It hears which kind of message went out (never the message) and reads phases and yes/no
 * from what comes in. Nothing from the table is counted: no names, codes, chat, sheets or story.
 * The steps in order are in the README, under "Visit counts".
 */
type Step = 'setup_begun' | 'character_tried' | 'character_sheet' | 'character_sent' | 'first_whisper';
const step = (name: Step): void => trackOnce('onboarding_step', { step: name });

type Of<T extends ServerMessage['type']> = Extract<ServerMessage, { type: T }>;

export function countNewPlayer(ws: Pick<WsClient, 'on' | 'onSend'>, root: HTMLElement): void {
  let owner = false;
  let tableRole: TableRole | null = null;
  let phase: GamePhase | null = null;
  // A saved seat taken up again: the screen it comes back to was counted the first time.
  let resumed = false;
  // Kept here only to tell this seat's character from the others'. Never sent.
  const mine = new Set<string>();

  function reached(next: GamePhase): void {
    phase = next;
    if (owner && next === 'character-creation') trackOnce('world_ready');
    if (screenFor(owner, tableRole, next) === 'character-creator') trackOnce('mission_started', { mission: 'character' });
  }

  ws.onSend((type) => {
    if (type === 'rejoin') resumed = true;
    else if (type === 'create' || type === 'join') resumed = false;
    else if (type === 'dm-chat') step('setup_begun');
    else if (type === 'submit-character') step('character_sent');
  });

  ws.on('room-joined', (m) => {
    const msg = m as Of<'room-joined'>;
    const moved = phase !== null && phase !== msg.phase;
    owner = msg.isOwner;
    tableRole = msg.tableRole;
    if (!resumed || moved) reached(msg.phase);
    phase = msg.phase;
  });
  ws.on('phase-change', (m) => {
    const next = (m as Of<'phase-change'>).phase;
    if (next !== phase) reached(next); // the server repeats the phase after a rejoin
  });

  // The first thing typed or picked on any of the three ways to make a character. Its value isn't read.
  root.addEventListener('input', (e) => {
    if (e.target instanceof Element && e.target.closest('.character-creator .tab-panel')) step('character_tried');
  });
  ws.on('character-preview', (m) => {
    if ((m as Of<'character-preview'>).readiness?.ready) step('character_sheet');
  });
  // The DM's yes comes first; at a table with a host, the character plays only after the host's yes too.
  ws.on('character-validated', (m) => {
    const msg = m as Of<'character-validated'>;
    if (msg.approved) mine.add(msg.characterId);
  });
  ws.on('character-submitted', (m) => {
    if (mine.has((m as Of<'character-submitted'>).characterId)) trackOnce('mission_completed', { mission: 'character' });
  });

  ws.on('whisper-ack', (m) => {
    if ((m as Of<'whisper-ack'>).status !== 'rejected') step('first_whisper');
  });
}
