import { isTableMode, type TableMode } from '../shared/folkfork-mode.js';

/**
 * The classroom or kids mode this page was served in, or null for the normal
 * game. The server decides it and writes it on <html>; nothing here reads the
 * address bar.
 */
export function folkforkMode(): TableMode | null {
  if (typeof document === 'undefined') return null;
  const mode = document.documentElement.dataset.folkforkMode;
  return isTableMode(mode) ? mode : null;
}

/** Said before anyone starts. What a teacher or parent is told should match what the server does. */
export const AI_NOTICE = 'What you type here, and the name you pick, goes to an AI service that writes the story. The game is checked for safety and deleted within 7 days, unless something in it is flagged. Don’t type your real full name or anything private.';
