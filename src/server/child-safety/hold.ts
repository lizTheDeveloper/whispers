import type Database from 'better-sqlite3';

/**
 * A classroom or kids table with a safety flag is not cleared away with the
 * others (folkfork-mode.ts, modeTablesToClear): it stays until a person has
 * reviewed the flag, then 90 days more if they dismissed it. Confirmed, it is
 * never deleted by itself, and not by hand before a year is up. Normal tables
 * are never cleared away, so none of this touches them.
 */

const DAY = 86_400_000;
export const DISMISSED_KEEP_DAYS = 90;
export const CONFIRMED_KEEP_DAYS = 365;

/** A flag was raised at this table. One raised after a review needs a review of its own. */
export function holdForReview(db: Database.Database, campaignId: string, now = Date.now()): void {
  db.prepare(`
    UPDATE campaigns SET safety_held_at = COALESCE(safety_held_at, ?), safety_outcome = NULL, safety_reviewed_at = NULL
    WHERE id = ? AND folkfork_mode IS NOT NULL AND safety_outcome IS NOT 'confirmed'
  `).run(now, campaignId);
}

export interface HeldTable { campaignId: string; joinCode: string; chatId: string | null; mode: string; heldAt: number; outcome: string | null; reviewedAt: number | null }
const HELD = `SELECT id AS campaignId, join_code AS joinCode, folkfork_chat_id AS chatId, folkfork_mode AS mode, safety_held_at AS heldAt,
  safety_outcome AS outcome, safety_reviewed_at AS reviewedAt FROM campaigns WHERE safety_held_at IS NOT NULL`;

/** Every held table, with nothing anyone wrote. The LLM relay knows the same table by its chatId. */
export function heldTables(db: Database.Database): HeldTable[] {
  return db.prepare(`${HELD} ORDER BY safety_held_at DESC`).all() as HeldTable[];
}

/** By campaign id, or by the chat id the LLM relay has. */
export function heldTable(db: Database.Database, id: string): HeldTable | null {
  return (db.prepare(`${HELD} AND (id = ? OR folkfork_chat_id = ?)`).get(id, id) as HeldTable | undefined) ?? null;
}

/** What the reviewer decided. A dismissed flag can still be confirmed; a confirmed one stays so. */
export function reviewHeldTable(db: Database.Database, campaignId: string, outcome: 'dismissed' | 'confirmed', now = Date.now()): boolean {
  return db.prepare(`
    UPDATE campaigns SET safety_outcome = @outcome, safety_reviewed_at = @now
    WHERE id = @campaignId AND safety_held_at IS NOT NULL AND (safety_outcome IS NULL OR (safety_outcome = 'dismissed' AND @outcome = 'confirmed'))
  `).run({ campaignId, outcome, now }).changes > 0;
}

/** A confirmed table that has been kept its year, and may be deleted by hand. */
export function mayDeleteByHand(t: HeldTable, now = Date.now()): boolean {
  return t.outcome === 'confirmed' && t.reviewedAt !== null && t.reviewedAt <= now - CONFIRMED_KEEP_DAYS * DAY;
}

/** For modeTablesToClear: before this, a dismissal is too recent. */
export const dismissedCutoff = (now: number): number => now - DISMISSED_KEEP_DAYS * DAY;
