import { CONTENT_RATINGS, type ContentRating } from './rating.js';

/**
 * Links for teachers and parents: `?mode=` on the game's address.
 *
 *  - classroom, kids        games with no AI. Whispers is written by an AI,
 *                           so those links get a "not in this list" page.
 *  - classroom-ai, kids-ai  Whispers, with its rating held at Storybook or
 *                           Gentle at most (ratingCeiling).
 *
 * The server reads the query (server/folkfork-mode.ts) and marks the page;
 * the page reads only that mark (client/folkfork-mode.ts). A table keeps the
 * mode it was started in, on its campaigns row, for as long as it exists.
 */
export type FolkforkMode = 'kids' | 'classroom' | 'kids-ai' | 'classroom-ai';
/** The modes a table can be played in. */
export type TableMode = 'kids-ai' | 'classroom-ai';

/** The strictest first: when an address asks for several, the first match wins. */
const ORDER: FolkforkMode[] = ['kids', 'classroom', 'kids-ai', 'classroom-ai'];

export function isTableMode(value: unknown): value is TableMode {
  return value === 'kids-ai' || value === 'classroom-ai';
}

/** The mode an address asks for, or null for the normal game. Upper and lower case are the same. */
export function modeOf(url: string): FolkforkMode | null {
  const query = url.split('#')[0]!.split('?').slice(1).join('?');
  const asked = new Set<string>();
  for (const [k, v] of new URLSearchParams(query)) {
    const key = k.toLowerCase();
    const value = v.trim().toLowerCase();
    if (key === 'mode') asked.add(value);
    else if ((key === 'kids' || key === 'classroom') && (value === 'true' || value === '1')) asked.add(key);
  }
  return ORDER.find(m => asked.has(m)) ?? null;
}

// ─── The rating ─────────────────────────────────────────────────────────────

/** The highest rating a table may have. No mode: no ceiling. */
export function ratingCeiling(mode: FolkforkMode | null): ContentRating {
  if (!mode) return 'mature';
  return mode.startsWith('kids') ? 'gentle' : 'storybook';
}

/** The ratings a host may choose from. */
export function ratingsFor(mode: FolkforkMode | null): ContentRating[] {
  return CONTENT_RATINGS.slice(0, CONTENT_RATINGS.indexOf(ratingCeiling(mode)) + 1);
}

/** `rating`, or the mode's ceiling when it is above that. */
export function capRating(rating: ContentRating, mode: FolkforkMode | null): ContentRating {
  return ratingsFor(mode).includes(rating) ? rating : ratingCeiling(mode);
}

// ─── What the lobby offers ──────────────────────────────────────────────────

/** Not The Trickster: its whole brief is dark humour and betrayal. */
export const MODE_PRESETS = ['chronicler', 'professor'];
/** The one system with rules on board; the other asks the host to upload a rulebook. */
export const MODE_SYSTEM = 'fate-core';
/**
 * Not The Haunted Masquerade (an assassination by poison) or The Frontier
 * Outpost (settlers and nomads, armed, "followers who want blood"). For
 * younger children none of the four: one has people trapped in a collapsed
 * mine, one is a burglary.
 */
export function modeScenarios(mode: FolkforkMode): string[] {
  return mode.startsWith('kids') ? [] : ['collapsed-mine', 'clockwork-vault'];
}
