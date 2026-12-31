import { startErrorReports, reportError } from '../shared/folkfork-errors.js';
import { ERRORS_DSN } from '../shared/errors-dsn.js';
import { errorWithoutWords } from '../shared/error-without-words.js';
import { VERSION } from '../shared/version.js';
import { knownChild } from './analytics.js';

/** The page as the reporter sees it: the same window, but every error loses its words first. */
const page = {
  document, location, navigator,
  fetch: (url: string, init?: RequestInit) => window.fetch(url, init),
  addEventListener(type: string, heard: (e: unknown) => void) {
    window.addEventListener(type, (e) => {
      const { error, reason } = e as ErrorEvent & PromiseRejectionEvent;
      if (type === 'error') { if (error) heard({ error: errorWithoutWords(error) }); return; }
      heard({ reason: errorWithoutWords(reason), isTrusted: e.isTrusted });
    });
  },
};

startErrorReports({ dsn: ERRORS_DSN, game: 'whispers', version: VERSION, allowed: () => !knownChild(), env: page });

/** Report an error the page caught itself. */
export function reportPageError(error: unknown): void {
  reportError(errorWithoutWords(error));
}
