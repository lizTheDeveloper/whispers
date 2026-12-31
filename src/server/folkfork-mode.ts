import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type Database from 'better-sqlite3';
import { currentSafetyScope } from './child-safety/reporter.js';
import { dismissedCutoff } from './child-safety/hold.js';
import { KidsRelayError, type RelayMark } from './agents/llm-client.js';
import { MODE_PRESETS, MODE_SYSTEM, isTableMode, modeOf, modeScenarios, type FolkforkMode, type TableMode } from '../shared/folkfork-mode.js';
import type { ClientMessage } from '../shared/protocol.js';

/**
 * The server's half of the classroom and kids links (shared/folkfork-mode.ts):
 * which page a request gets, what a table started from one may be made of, and
 * how soon it is deleted. The rating ceiling is in content-rating.ts.
 */

// ─── The page ───────────────────────────────────────────────────────────────

/** Where the classroom build's files are served (vite.config.ts names the folder). */
export const CLASSROOM_ASSETS = 'assets-classroom';
const HOST = /^[a-z0-9.-]+(:\d+)?$/i;

/**
 * The backstop: the browser itself refuses everything but the game's own files
 * and its own socket. Each source is held to a path, not just 'self', because
 * the studio's visit counter answers on the play host too.
 */
export function modeCsp(host: string): string {
  const base = `${host}/whispers`;
  const ws = /^(localhost|127\.0\.0\.1)(:|$)/i.test(host) ? 'ws' : 'wss';
  return [
    "default-src 'none'",
    `script-src ${base}/${CLASSROOM_ASSETS}/`,
    `style-src ${base}/${CLASSROOM_ASSETS}/ 'unsafe-inline'`,
    `connect-src ${ws}://${base}/ws`,
    "form-action 'none'",
    "base-uri 'none'",
  ].join('; ');
}

const messagePage = (mode: FolkforkMode, title: string, lines: string[]) => `<!DOCTYPE html>
<html lang="en" data-folkfork-mode="${mode}">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${title}</title>
<style>
body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; background: #14110f; color: #e8e0d5; font: 18px/1.6 system-ui, sans-serif; }
main { max-width: 34rem; padding: 2rem; }
h1 { margin: 0 0 1rem; font-size: 1.7rem; line-height: 1.25; }
p { margin: 0 0 1rem; }
a { color: #f0a860; }
</style>
</head>
<body>
<main>
<h1>${title}</h1>
${lines.map(l => `<p>${l}</p>`).join('\n')}
<p><a href="/?mode=${mode}">See the games in this list</a></p>
</main>
</body>
</html>
`;

export const notInThisList = (mode: FolkforkMode) => messagePage(mode, 'This game isn’t in this list', [
  'Whispers is a story game written by an AI. What players type is sent to it.',
  'This list only has games that don’t use AI.',
]);

/**
 * Answers every page request that asks for a mode, before the normal page can
 * be served. `gamePage` is the classroom build's index.html; without it
 * (null) an -ai link says so rather than fall back to the normal page.
 */
export function modePages(gamePage: string | null): RequestHandler {
  const marked = (mode: FolkforkMode): string | null => {
    const page = gamePage?.replace('<html lang="en">', `<html lang="en" data-folkfork-mode="${mode}">`);
    return page && page !== gamePage ? page : null;
  };
  return (req: Request, res: Response, next: NextFunction) => {
    const mode = modeOf(req.url);
    if (!mode || (req.method !== 'GET' && req.method !== 'HEAD')) { next(); return; }
    res.setHeader('X-Folkfork-Mode', mode);
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    const host = req.headers.host ?? '';
    const game = isTableMode(mode) ? marked(mode) : null;
    if (game && HOST.test(host)) {
      res.setHeader('Content-Security-Policy', modeCsp(host));
      res.type('html').send(game);
      return;
    }
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'");
    if (isTableMode(mode)) res.status(503).type('html').send(messagePage(mode, 'Whispers isn’t ready here yet', ['Please try again later.']));
    else res.type('html').send(notInThisList(mode));
  };
}

// ─── The table ──────────────────────────────────────────────────────────────

/** A new table from a mode's page: only what that page offers, whatever the message says. */
export function createForMode(mode: TableMode, msg: Extract<ClientMessage, { type: 'create' }>): Extract<ClientMessage, { type: 'create' }> {
  return {
    type: 'create',
    name: msg.name,
    dmPreset: MODE_PRESETS.includes(msg.dmPreset) ? msg.dmPreset : MODE_PRESETS[0]!,
    systemId: MODE_SYSTEM,
    scenarioId: msg.scenarioId && modeScenarios(mode).includes(msg.scenarioId) ? msg.scenarioId : null,
    houseRules: null,
  };
}

/** The mode a table was started in; null for a normal one. */
export function campaignMode(db: Database.Database, campaignId: string): TableMode | null {
  const row = db.prepare('SELECT folkfork_mode FROM campaigns WHERE id = ?').get(campaignId) as { folkfork_mode?: string | null } | undefined;
  return isTableMode(row?.folkfork_mode) ? row.folkfork_mode : null;
}

// ─── Its calls to the AI ────────────────────────────────────────────────────

/**
 * The mark every AI call of a classroom or kids table carries, so that the LLM
 * relay scans it, keeps it seven days and traces it nowhere. The table is the
 * one the work in hand belongs to (the scope every socket message and the game
 * loop run in), so no caller can forget it. Null: a normal table's call.
 *
 * When there is no telling whose call it is and there are mode tables it could
 * be from, it throws: the call is not made. It must never go out unmarked.
 */
export function relayMark(db: Database.Database): RelayMark | null {
  const stop = (why: string): never => {
    console.error(`[child-safety] an AI call was stopped: ${why}`);
    throw new KidsRelayError(why);
  };
  const campaignId = currentSafetyScope()?.campaignId() ?? null;
  if (!campaignId) {
    const any = db.prepare('SELECT 1 FROM campaigns WHERE folkfork_mode IS NOT NULL LIMIT 1').get();
    return any ? stop('it belongs to no table, and could be from a classroom or kids one') : null;
  }
  const row = db.prepare('SELECT folkfork_mode AS mode, folkfork_chat_id AS chatId FROM campaigns WHERE id = ?').get(campaignId) as { mode: string | null; chatId: string | null } | undefined;
  if (!row) return stop('its table has been deleted');
  if (row.mode === null) return null;
  if (!isTableMode(row.mode) || !row.chatId) return stop('its table has a mode that is not known, or no chat id');
  return { campaignId, folkforkMode: row.mode, chatId: row.chatId };
}

// ─── Deleting it ────────────────────────────────────────────────────────────

/** After the story ends: long enough to read the last page and refresh it. */
export const ENDED_KEEP_MS = 15 * 60_000;
/** With nothing happening at it. */
export const IDLE_KEEP_MS = 24 * 60 * 60_000;

/**
 * The mode tables whose time is up. A restart stamps updated_at on every table
 * in play (pauseInterruptedGames), so for those only real activity counts. One
 * with a safety flag waits for its review first (child-safety/hold.ts).
 */
export function modeTablesToClear(db: Database.Database, now = Date.now()): Array<{ id: string; joinCode: string }> {
  return db.prepare(`
    SELECT id, join_code AS joinCode FROM campaigns c
    WHERE folkfork_mode IS NOT NULL
    AND (safety_held_at IS NULL OR (safety_outcome = 'dismissed' AND safety_reviewed_at <= ?))
    AND (
      (phase = 'ended' AND updated_at < datetime(?, 'unixepoch'))
      OR MAX(
        created_at,
        CASE WHEN phase = 'playing' THEN created_at ELSE updated_at END,
        COALESCE((SELECT MAX(last_seen_at) FROM campaign_sessions WHERE campaign_id = c.id), ''),
        COALESCE((SELECT MAX(updated_at) FROM character_interviews WHERE campaign_id = c.id), ''),
        COALESCE((SELECT MAX(created_at) FROM checkpoints WHERE campaign_id = c.id), ''),
        COALESCE((SELECT MAX(created_at) FROM replay_log WHERE campaign_id = c.id), '')
      ) < datetime(?, 'unixepoch')
    )
  `).all(dismissedCutoff(now), Math.floor((now - ENDED_KEEP_MS) / 1000), Math.floor((now - IDLE_KEEP_MS) / 1000)) as Array<{ id: string; joinCode: string }>;
}

/**
 * Deletes a table and every row that belongs to it, in whichever tables have a
 * campaign_id (so one added later is covered). The child-safety tables are left
 * alone: they have their own rules.
 */
export function deleteCampaign(db: Database.Database, campaignId: string): void {
  const tables = db.prepare(`
    SELECT m.name FROM sqlite_master m JOIN pragma_table_info(m.name) c ON c.name = 'campaign_id'
    WHERE m.type = 'table' AND m.name NOT LIKE 'child_safety%'
  `).all() as Array<{ name: string }>;
  db.transaction(() => {
    db.pragma('defer_foreign_keys = ON'); // memories point at characters, everything at the campaign
    for (const { name } of tables) db.prepare(`DELETE FROM "${name}" WHERE campaign_id = ?`).run(campaignId);
    db.prepare('DELETE FROM rule_chunks WHERE system_id = ?').run(`campaign:${campaignId}`);
    db.prepare('DELETE FROM campaigns WHERE id = ?').run(campaignId);
  })();
}

// ─── The server's own log ───────────────────────────────────────────────────

/**
 * The server's log quotes players and the story all through. At a mode table
 * only a line's [tag] is written. The child-safety lines carry no story text
 * and go out whole.
 */
export function quietModeTableLogs(modeFor: (campaignId: string) => TableMode | null): void {
  const known = new Map<string, boolean>();
  const isModeTable = (id: string): boolean => {
    let quiet = known.get(id);
    if (quiet === undefined) {
      try { quiet = modeFor(id) !== null; } catch { return true; }
      if (known.size > 10_000) known.clear();
      known.set(id, quiet);
    }
    return quiet;
  };
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    const orig = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      let id: string | null | undefined = null;
      try { id = currentSafetyScope()?.campaignId(); } catch { /* the line goes out as it is */ }
      const tag = typeof args[0] === 'string' ? /^\[[\w -]+\]/.exec(args[0])?.[0] : undefined;
      if (!id || tag === '[child-safety]' || !isModeTable(id)) { orig(...args); return; }
      const error = args.find(a => a instanceof Error) as Error | undefined;
      orig(`${tag ?? '[server]'} (classroom or kids table: details left out)${error ? ` ${error.name}` : ''}`);
    };
  }
}
