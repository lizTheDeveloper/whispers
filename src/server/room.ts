import { randomBytes } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { Campaign, CharacterDefinition, TableRole } from '../shared/types.js';
import type { PauseReason } from '../shared/protocol.js';
import { isTableMode, type TableMode } from '../shared/folkfork-mode.js';

function generateJoinCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(6);
  return Array.from(bytes, b => chars[b % chars.length]).join('');
}

export function createRoom(
  db: Database.Database,
  opts: { name: string; dmPreset: string; systemId: string; scenarioId?: string; houseRules?: string; hostUserId?: string; folkforkMode?: TableMode | null }
): { campaignId: string; joinCode: string } {
  const id = randomBytes(16).toString('hex');
  let joinCode!: string;
  for (let attempt = 0; attempt < 10; attempt++) {
    joinCode = generateJoinCode();
    try {
      db.prepare(`
        INSERT INTO campaigns (id, join_code, name, dm_preset, scenario_id, system_id, host_user_id, house_rules)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, joinCode, opts.name, opts.dmPreset, opts.scenarioId ?? null, opts.systemId, opts.hostUserId ?? null, opts.houseRules ?? null);
      if (opts.folkforkMode) db.prepare('UPDATE campaigns SET folkfork_mode = ?, folkfork_chat_id = ? WHERE id = ?').run(opts.folkforkMode, randomBytes(16).toString('hex'), id);
      return { campaignId: id, joinCode };
    } catch (e: unknown) {
      if (e instanceof Error && 'code' in e && (e as any).code === 'SQLITE_CONSTRAINT_UNIQUE') continue;
      throw e;
    }
  }
  throw new Error('Failed to generate unique join code after 10 attempts');
}

export function joinRoom(db: Database.Database, joinCode: string): Campaign | null {
  const row = db.prepare('SELECT * FROM campaigns WHERE join_code = ?').get(joinCode) as any;
  if (!row) return null;
  return {
    id: row.id,
    joinCode: row.join_code,
    name: row.name,
    dmPreset: row.dm_preset,
    scenarioId: row.scenario_id,
    systemId: row.system_id,
    hostUserId: row.host_user_id,
    houseRules: row.house_rules,
    dmInstructions: row.dm_instructions ?? null,
    dmCustomPrompt: row.dm_custom_prompt ?? null,
    phase: row.phase ?? 'lobby',
    hostTableRole: row.host_table_role ?? null,
    folkforkMode: isTableMode(row.folkfork_mode) ? row.folkfork_mode : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface CampaignSession {
  token: string;
  campaignId: string;
  joinCode: string;
  playerName: string;
  isHost: boolean; // durable column name; the in-memory equivalent is `isOwner` (ConnectedPlayer.isOwner)
  characterId: string | null;
}

/**
 * Sessions are the durable proof of "who you are in this room". The in-memory
 * socket list cannot carry that across a refresh — a closed socket is removed
 * from the room before the reconnecting page gets a chance to identify itself,
 * so host-ness has to survive in the database or it is lost for good.
 */
export function createSession(
  db: Database.Database,
  opts: { campaignId: string; joinCode: string; playerName: string; isHost: boolean }
): CampaignSession {
  const token = randomBytes(24).toString('hex');
  db.prepare(`
    INSERT INTO campaign_sessions (token, campaign_id, join_code, player_name, is_host)
    VALUES (?, ?, ?, ?, ?)
  `).run(token, opts.campaignId, opts.joinCode, opts.playerName, opts.isHost ? 1 : 0);
  return { token, campaignId: opts.campaignId, joinCode: opts.joinCode, playerName: opts.playerName, isHost: opts.isHost, characterId: null };
}

export function getSession(db: Database.Database, token: string): CampaignSession | null {
  const row = db.prepare('SELECT * FROM campaign_sessions WHERE token = ?').get(token) as any;
  if (!row) return null;
  return {
    token: row.token,
    campaignId: row.campaign_id,
    joinCode: row.join_code,
    playerName: row.player_name,
    isHost: row.is_host === 1,
    characterId: row.character_id ?? null,
  };
}

export function touchSession(db: Database.Database, token: string): void {
  db.prepare("UPDATE campaign_sessions SET last_seen_at = datetime('now') WHERE token = ?").run(token);
}

export function setSessionCharacter(db: Database.Database, token: string, characterId: string): void {
  db.prepare('UPDATE campaign_sessions SET character_id = ? WHERE token = ?').run(characterId, token);
}

export interface PendingCharacterRow {
  id: string;
  campaignId: string;
  joinCode: string;
  sessionToken: string;
  playerName: string;
  definition: CharacterDefinition;
  aiFeedback: string;
}

export function savePendingCharacter(db: Database.Database, row: PendingCharacterRow): void {
  db.prepare(`
    INSERT OR REPLACE INTO pending_characters (id, campaign_id, join_code, session_token, player_name, definition, ai_feedback)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(row.id, row.campaignId, row.joinCode, row.sessionToken, row.playerName, JSON.stringify(row.definition), row.aiFeedback);
}

export function listPendingCharacters(db: Database.Database, campaignId: string): PendingCharacterRow[] {
  const rows = db.prepare('SELECT * FROM pending_characters WHERE campaign_id = ? ORDER BY created_at ASC').all(campaignId) as any[];
  return rows.map(r => ({
    id: r.id,
    campaignId: r.campaign_id,
    joinCode: r.join_code,
    sessionToken: r.session_token,
    playerName: r.player_name,
    definition: JSON.parse(r.definition) as CharacterDefinition,
    aiFeedback: r.ai_feedback,
  }));
}

export function deletePendingCharacter(db: Database.Database, id: string): void {
  db.prepare('DELETE FROM pending_characters WHERE id = ?').run(id);
}

export function saveSetupChat(db: Database.Database, campaignId: string, chat: Array<{ role: string; content: string }>): void {
  db.prepare("UPDATE campaigns SET setup_chat = ?, updated_at = datetime('now') WHERE id = ?").run(JSON.stringify(chat), campaignId);
}

export function loadSetupChat(db: Database.Database, campaignId: string): Array<{ role: string; content: string }> {
  const row = db.prepare('SELECT setup_chat FROM campaigns WHERE id = ?').get(campaignId) as any;
  if (!row?.setup_chat) return [];
  try { return JSON.parse(row.setup_chat); } catch { return []; }
}

export function setCampaignPhase(db: Database.Database, campaignId: string, phase: string): void {
  db.prepare("UPDATE campaigns SET phase = ?, updated_at = datetime('now') WHERE id = ?").run(phase, campaignId);
}

/**
 * With no live characters, GameLoop.start() sets initiativeOrder to an empty
 * array, so the per-character turn loop that advances currentTurn and
 * sceneTurnCount never runs — and every safety valve in runScene
 * (roundCount, forceSceneEnd, allowSceneEnd, the session hard limit) is
 * keyed off exactly those counters. Nothing can stop it. start-game must
 * refuse before that loop is ever created.
 *
 * Counts characters that are actually at the table. Revoked characters keep
 * their row — `character_memories` has a foreign key to it — so liveness has
 * to be a predicate, not a row count. This gates `start-game` and feeds
 * `lobby-state.approvedCount`; both would be wrong without the NULL check.
 */
export function countLiveCharacters(db: Database.Database, campaignId: string): number {
  const row = db.prepare('SELECT COUNT(*) AS c FROM characters WHERE campaign_id = ? AND revoked_at IS NULL').get(campaignId) as { c: number };
  return row.c;
}

/**
 * Soft delete — a character cannot be hard-deleted once it has memories,
 * since `character_memories.character_id` is a foreign key to it and the
 * database runs with `PRAGMA foreign_keys = ON`. Revoking sets `revoked_at`
 * instead, which is enough for `countLiveCharacters` to stop counting it.
 * Returns whether a live row was actually revoked (false if the id does not
 * exist, or was already revoked).
 */
export function revokeCharacter(db: Database.Database, characterId: string): boolean {
  const res = db.prepare("UPDATE characters SET revoked_at = datetime('now'), updated_at = datetime('now') WHERE id = ? AND revoked_at IS NULL").run(characterId);
  return res.changes === 1;
}

export function clearSessionCharacter(db: Database.Database, sessionToken: string): void {
  db.prepare('UPDATE campaign_sessions SET character_id = NULL WHERE token = ?').run(sessionToken);
}

/**
 * Resolves a character back to the durable session that claimed it —
 * `campaign_sessions.character_id`, written by `setSessionCharacter` and
 * cleared by `clearSessionCharacter` above — rather than the in-memory
 * connected-player list. The in-memory list only has an entry for a socket
 * that is currently open, and even then it can be stale (a seat that
 * rejoined before its character was approved holds no characterId, or an
 * old one). The DB row is authoritative regardless of whether anyone is
 * connected, which is exactly what a revoke needs: the player being offline
 * at veto time is the case where getting this right matters most.
 */
export function getSessionTokenForCharacter(db: Database.Database, campaignId: string, characterId: string): string | null {
  const row = db.prepare('SELECT token FROM campaign_sessions WHERE campaign_id = ? AND character_id = ?')
    .get(campaignId, characterId) as { token: string } | undefined;
  return row?.token ?? null;
}

/**
 * Atomically advances a campaign out of 'lobby' into 'character-creation',
 * but only if it is still in 'lobby' at the moment of the write. Message
 * handlers on a socket are not serialized, so a stale in-handler read of
 * campaign.phase is not safe to gate a write on — two dm-chat calls in
 * flight, or a dm-chat racing a start-game, could otherwise both believe
 * they own the transition, or clobber a later phase with an earlier one.
 * Returns whether this call was the one that actually advanced the phase,
 * so the caller only broadcasts a phase-change once, from the write that
 * really happened.
 */
export function advancePhaseIfLobby(db: Database.Database, campaignId: string): boolean {
  const result = db.prepare(
    "UPDATE campaigns SET phase = 'character-creation', updated_at = datetime('now') WHERE id = ? AND phase = 'lobby'"
  ).run(campaignId);
  return result.changes === 1;
}

/**
 * Atomically advances a campaign out of 'character-creation' into 'playing',
 * but only if it is still in 'character-creation' at the moment of the write.
 * Mirrors advancePhaseIfLobby: a second 'start-game' (e.g. from a stale DM
 * tab that main.ts's "bookmark this chair" flow explicitly invites) must not
 * be allowed to construct a second GameLoop against the same campaign — the
 * old loop's `stopped` flag is per-instance, so an orphaned loop would keep
 * narrating and writing turns/scenes forever with nothing able to stop it.
 * Returns whether this call was the one that actually advanced the phase, so
 * the caller only constructs and starts a GameLoop from the write that
 * really happened.
 */
export function beginPlayIfReady(db: Database.Database, campaignId: string): boolean {
  const result = db.prepare(
    "UPDATE campaigns SET phase = 'playing', updated_at = datetime('now') WHERE id = ? AND phase = 'character-creation'"
  ).run(campaignId);
  return result.changes === 1;
}

export function setHostTableRole(db: Database.Database, campaignId: string, role: TableRole): void {
  db.prepare("UPDATE campaigns SET host_table_role = ?, updated_at = datetime('now') WHERE id = ?")
    .run(role, campaignId);
}

export function getInfluences(db: Database.Database, campaignId: string): string[] {
  const row = db.prepare('SELECT influences FROM campaigns WHERE id = ?').get(campaignId) as any;
  if (!row?.influences) return [];
  try {
    const parsed = JSON.parse(row.influences);
    return Array.isArray(parsed) ? parsed.filter((x: unknown): x is string => typeof x === 'string') : [];
  } catch {
    // A corrupt value must not be silently indistinguishable from "no
    // influences yet" — log so a bad write is discoverable, then degrade.
    console.warn(`getInfluences: corrupt influences JSON for campaign ${campaignId}`);
    return [];
  }
}

export function setInfluences(db: Database.Database, campaignId: string, list: string[]): void {
  db.prepare("UPDATE campaigns SET influences = ?, updated_at = datetime('now') WHERE id = ?")
    .run(JSON.stringify(list), campaignId);
}

/**
 * Persist (reason) or clear (null) a campaign's pause. Written BEFORE the
 * loop is signalled, so a crash between the two leaves the table paused
 * rather than silently running.
 */
export function setCampaignPaused(db: Database.Database, campaignId: string, reason: PauseReason | null): void {
  if (reason) {
    db.prepare("UPDATE campaigns SET paused_at = datetime('now'), paused_reason = ?, updated_at = datetime('now') WHERE id = ?")
      .run(reason, campaignId);
  } else {
    db.prepare("UPDATE campaigns SET paused_at = NULL, paused_reason = NULL, updated_at = datetime('now') WHERE id = ?")
      .run(campaignId);
  }
}

export function getCampaignPause(db: Database.Database, campaignId: string): { reason: PauseReason; pausedAt: string } | null {
  const row = db.prepare('SELECT paused_at, paused_reason FROM campaigns WHERE id = ?').get(campaignId) as
    { paused_at: string | null; paused_reason: string | null } | undefined;
  if (!row?.paused_at) return null;
  return { reason: (row.paused_reason ?? 'restart') as PauseReason, pausedAt: row.paused_at };
}

/**
 * Boot reconciliation. A process that just started has no GameLoops, so
 * every campaign the database still calls 'playing' was interrupted — by a
 * deploy, a crash, anything. Mark each one paused (reason 'restart',
 * overwriting any earlier reason: whatever paused it before, the loop is gone
 * now) so the table says so, and nothing runs until the host resumes it.
 * Returns how many were marked.
 */
export function pauseInterruptedGames(db: Database.Database): number {
  return db.prepare(
    "UPDATE campaigns SET paused_at = COALESCE(paused_at, datetime('now')), paused_reason = 'restart', updated_at = datetime('now') WHERE phase = 'playing'"
  ).run().changes;
}
