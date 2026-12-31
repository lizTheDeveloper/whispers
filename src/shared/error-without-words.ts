/**
 * An error as it may leave Whispers.
 *
 * Players type to the game all the time, and an error's message can quote them: "LLM returned non-JSON: …"
 * carries the DM's reply, a JSON or RegExp error carries whatever it choked on, with no quote marks to
 * find it by. So the message is dropped unless it is one of the fixed ones below. The kind of error, a
 * system code and the places in our code it passed through are kept: they are what finds the bug.
 */
const FIXED = [
  /^LLM proxy returned \d{3}$/,
  /^LLM returned non-JSON/,
  /^LLM returned empty response/,
  /^LLM call failed after retries$/,
  /^Failed to generate unique join code/,
  /^Cannot (?:read|set) properties of (?:undefined|null)/,
  /^Maximum call stack size exceeded$/,
  /^fetch failed$/,
  // Not defects. The kit knows these and stays quiet, so it has to see them.
  /^Failed to fetch$/, /^Load failed$/, /^NetworkError\b/, /^ResizeObserver loop/, /^Script error\.?$/,
];
const WITHHELD = 'Message withheld';

export function errorWithoutWords(error: unknown, where = ''): Error {
  const isError = error instanceof Error;
  const raw = isError ? String(error.message) : '';
  const fixed = FIXED.map((f) => f.exec(raw)?.[0]).find((m) => m !== undefined);
  const code = (error as { code?: unknown } | null | undefined)?.code;
  const known = typeof code === 'string' && /^[A-Z][A-Z0-9_]{2,40}$/.test(code) ? ` (${code})` : '';
  const said = fixed ?? (isError ? WITHHELD : 'Something that is not an Error was thrown');

  const safe = new Error(`${where && `${where}: `}${said}${known}`);
  safe.name = isError && /^[A-Za-z]{1,40}$/.test(error.name) ? error.name : 'Error';
  // The stack starts with the message in most browsers and in Node, so only its lines after that are kept.
  const stack = isError && typeof error.stack === 'string' ? error.stack : '';
  const at = raw ? stack.indexOf(`: ${raw}`) : -1;
  safe.stack = at < 0 || at > 60 ? stack : stack.slice(at + 2 + raw.length);
  return safe;
}
