import { startErrorReports, reportError } from '../shared/folkfork-errors.js';
import { ERRORS_DSN } from '../shared/errors-dsn.js';
import { errorWithoutWords } from '../shared/error-without-words.js';
import { VERSION } from '../shared/version.js';
import { isLlmAbort } from './agents/llm-client.js';

// The live server only: a dev machine or a test run reports nothing.
if (process.env.NODE_ENV === 'production') startErrorReports({ dsn: ERRORS_DSN, game: 'whispers', version: VERSION });

/** Report an error the server caught. `where` is a fixed label of ours, never a name or a code. */
export function reportServerError(where: string, error: unknown): void {
  if (isLlmAbort(error)) return; // a paused or ended game cancels its calls on purpose
  reportError(errorWithoutWords(error, where));
}
