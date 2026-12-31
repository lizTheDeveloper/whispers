// Folkfork game kit 1.0.1. A copy: change it in multiverse_games/shared/game-kit.
export function folkforkMode(win?: unknown): string;
export function scrubMessage(message: unknown): string;
export function parseStack(stack: unknown): { function: string; filename: string; lineno: number; colno: number; in_app: boolean }[];
export interface ErrorReports { report(error: unknown): boolean; stop(): void }
export function startErrorReports(o: {
  dsn: string; game: string; version?: string; allowed?: () => boolean; env?: unknown; force?: boolean;
}): ErrorReports;
export function reportError(error: unknown): boolean;
export function watchServer(proc?: unknown): void;
