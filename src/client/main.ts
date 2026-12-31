import { reportPageError } from './errors.js'; // first, so it hears everything after it
import { WsClient } from './ws-client.js';
import { connectFirst } from './connecting.js';
import { renderLobby } from './lobby.js';
import { renderCharacterCreator } from './character-creator.js';
import { renderGameView } from './game-view.js';
import { renderDmLobby } from './dm-lobby.js';
import { renderWaitingRoom } from './waiting-room.js';
import { getStoredSession, saveSession, removeSession, parseRoute, setRoute } from './session-store.js';
import { renderKey, screenFor, screenName } from './render-key.js';
import { trackContentRating } from './content-rating.js';
import { CampusCabinet, setActiveCabinet } from './campus-cabinet.js';
import { startAnalytics, track, trackOnce, knownChild } from './analytics.js';
import { countNewPlayer } from './new-player.js';
import { mountBugReport } from './folkfork-bug-report.js';
import { VERSION } from '../shared/version.js';
import type { GamePhase, TableRole } from '../shared/types.js';

const root = document.getElementById('app')!;
const ws = new WsClient();
// Web cabinets: inert unless framed with ?cabinet=campus.
const cabinet = new CampusCabinet();
setActiveCabinet(cabinet);
if (cabinet.active) {
  ws.setCampusIdentitySource(() => cabinet.identity);
  ws.setRejoinGate(() => cabinet.whenSettled());
  ws.on('campus-identity', (msg) => {
    if (msg.type === 'campus-identity' && msg.status === 'unknown') cabinet.identityUnknown();
  });
  cabinet.start();
}
// Visit counts. Only roles, phases and scene numbers: see analytics.ts.
startAnalytics({ campus: cabinet.active ? 1 : 0 });
// Round 20: the table's rating, remembered for whichever view mounts next.
trackContentRating(ws);

/**
 * Routing lives here and nowhere else. Every view used to register its own
 * 'room-joined'/'phase-change' handler, so a mid-game reconnect re-fired them
 * all and wiped whatever was on screen.
 */
let currentView: string | null = null;
// `${screenFor(...)}:${joinCode}` of what is actually mounted in #app right
// now. Every mount goes through here or the phase-change/error handlers
// below, which keep it in step.
let mountedScreen: string | null = null;
let isOwner = false;
// True while a saved seat is being taken up again, so it isn't counted as a new one.
let resuming = false;
// The phase the seat was already in when it joined: the server repeats it after a rejoin.
let phaseAtJoin: GamePhase | null = null;
let hostTableRole: TableRole | null = null;
// The seat's own character, learned from the server (room-joined carries it
// on join/rejoin; approval sets it mid-session). game-view needs it to know
// whose whisper windows are theirs — the server routes whispers by the same
// seat binding, never by a client-claimed target (MUL-73).
let myCharacterId: string | null = null;

function renderFor(joinCode: string, campaignId: string, owner: boolean, tableRole: TableRole | null, phase: GamePhase, gameName: string): void {
  const key = renderKey(owner, tableRole, joinCode, phase);
  if (currentView === key) return; // silent reconnect — leave the screen alone
  currentView = key;
  isOwner = owner;
  hostTableRole = tableRole;

  const screen = screenFor(owner, tableRole, phase);
  const mountId = `${screen}:${joinCode}`;
  if (screen === 'dm-lobby' && mountedScreen === mountId) {
    // Same DM lobby, same game — only the table role changed. The lobby
    // repaints its role buttons from this same room-joined itself; a
    // remount would throw away the host's setup conversation with the DM
    // (the server still has it, but sends it back only on rejoin).
    return;
  }
  mountedScreen = mountId;

  if (screen === 'game-view') {
    renderGameView(root, ws, owner, myCharacterId);
  } else if (screen === 'dm-lobby') {
    renderDmLobby(root, ws, joinCode, campaignId);
  } else if (screen === 'waiting-room') {
    renderWaitingRoom(root, ws, gameName, joinCode);
  } else {
    renderCharacterCreator(root, ws, joinCode, owner, tableRole);
  }
}

ws.on('room-joined', (msg) => {
  if (msg.type !== 'room-joined') return;
  ws.setSession(msg.joinCode, msg.sessionToken);
  // A rejoin mid-game carries the seat's character; a join cannot have one
  // yet, and a later approval fills it in via character-validated below.
  if (msg.characterId) myCharacterId = msg.characterId;
  saveSession({
    campaignId: msg.campaignId,
    joinCode: msg.joinCode,
    gameName: msg.gameName,
    role: msg.isOwner ? 'dm' : 'player',
    playerName: msg.playerName,
    sessionToken: msg.sessionToken,
    phase: msg.phase,
    lastSeen: Date.now(),
  });
  setRoute({ view: msg.isOwner ? 'dm' : 'play', joinCode: msg.joinCode });
  phaseAtJoin = msg.phase;
  trackOnce('session_started', { role: msg.isOwner ? 'host' : 'player', resumed: resuming ? 1 : 0 });
  renderFor(msg.joinCode, msg.campaignId, msg.isOwner, msg.tableRole, msg.phase, msg.gameName);
});

ws.on('character-validated', (msg) => {
  // Sent only to the submitting player's own socket, and only for the
  // character that player built — an approval binds the seat.
  if (msg.type !== 'character-validated' || !msg.approved) return;
  myCharacterId = msg.characterId;
});

ws.on('phase-change', (msg) => {
  if (msg.type !== 'phase-change') return;
  if (msg.phase !== phaseAtJoin) {
    if (msg.phase === 'playing') trackOnce('game_start');
    if (msg.phase === 'ended') trackOnce('game_completed');
  }
  // currentView's format is fixed by renderKey: `${dm|play}:${tableRole}:${joinCode}:${phase}`.
  const parts = currentView?.split(':') ?? [];
  const joinCode = parts[2];
  if (!joinCode) return;
  if (msg.phase === 'playing') {
    const key = renderKey(isOwner, hostTableRole, joinCode, 'playing');
    if (currentView === key) return;
    currentView = key;
    mountedScreen = `game-view:${joinCode}`;
    renderGameView(root, ws, isOwner, myCharacterId);
  } else if (msg.phase === 'character-creation' && (!isOwner || hostTableRole === 'player')) {
    // A host who chose to play reaches the character creator exactly like
    // any other player once the table opens — there is no DM lobby left
    // for them to keep showing.
    const key = renderKey(isOwner, hostTableRole, joinCode, 'character-creation');
    if (currentView === key) return;
    currentView = key;
    mountedScreen = `character-creator:${joinCode}`;
    renderCharacterCreator(root, ws, joinCode, isOwner, hostTableRole);
  } else if (msg.phase === 'character-creation' && isOwner) {
    // The DM lobby is already showing (dm-chat's own done:true handling put
    // it there) — just keep currentView in sync so a later reconnect doesn't
    // think it's stale and needlessly re-render it.
    currentView = renderKey(true, hostTableRole, joinCode, 'character-creation');
  }
});

ws.on('scene-end', (msg) => {
  if (msg.type === 'scene-end') trackOnce('scene_completed', { scene: msg.sceneNumber });
});

ws.on('character-revoked', (msg) => {
  // The server clears the seat's DB binding on revoke, so whispers would
  // start coming back rejected — unbind here too and the whisper box stops
  // promising a voice the table just took away.
  if (msg.type !== 'character-revoked' || msg.characterId !== myCharacterId) return;
  myCharacterId = null;
});

ws.on('error', (msg) => {
  if (msg.type !== 'error') return;
  // A dead session token means the game is gone; stop offering it.
  if (msg.message.includes('session is no longer valid')) {
    const route = parseRoute();
    if (route.view !== 'lobby') removeSession(route.joinCode, route.view === 'dm' ? 'dm' : 'player');
    setRoute({ view: 'lobby' });
    currentView = null;
    mountedScreen = null;
    resuming = false;
    renderLobby(root, ws);
  }
});

// How far a new player gets. After the handlers above, so a seat is counted before its first step.
countNewPlayer(ws, root);

async function init() {
  await connectFirst(root, ws);

  const route = parseRoute();
  if (route.view === 'lobby') {
    renderLobby(root, ws);
    return;
  }

  const stored = getStoredSession(route.joinCode, route.view === 'dm' ? 'dm' : 'player');
  if (stored) {
    root.innerHTML = `<div class="lobby"><h1>Whispers</h1><p class="subtitle" id="rejoin-subtitle"></p></div>`;
    (root.querySelector('#rejoin-subtitle') as HTMLElement).textContent = `Rejoining ${stored.gameName}…`;
    resuming = true;
    ws.setSession(stored.joinCode, stored.sessionToken);
    ws.send({ type: 'rejoin', joinCode: stored.joinCode, sessionToken: stored.sessionToken });
    return;
  }

  // Someone opened a shared link on a device that has never been in this game.
  // We can't prove they're the DM, so send them through the join form.
  renderLobby(root, ws, route.joinCode);
}

// "Report a bug", in the footer of every screen. Only the screen's fixed name goes along: mountedScreen
// also holds the join code, and the address bar does too.
const bug = mountBugReport({
  game: 'whispers',
  version: VERSION,
  screen: () => screenName(mountedScreen),
  allowed: () => !knownChild(),
  note: 'If you quote the story, leave out names and join codes.',
  onSent: (kind) => track('bug_reported', { kind }),
});
document.getElementById('site-footer')?.toggleAttribute('hidden', !bug.available());

init().catch((e) => { console.error(e); reportPageError(e); });
