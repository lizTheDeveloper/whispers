/**
 * What the classroom build has in place of analytics.ts and support-links.ts
 * (vite.config.ts swaps them), so neither is in the files a classroom or kids
 * page loads: not switched off, absent.
 */
export function startAnalytics(_loaded?: unknown): void {}
export function trackOnce(_name: string, _data?: unknown): void {}
export const SUPPORT_LINKS = '';
