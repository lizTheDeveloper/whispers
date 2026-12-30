import type { WsClient } from './ws-client.js';

/** How long to wait before saying that the network may be the problem. */
export const SLOW_AFTER_MS = 8000;
const BLOCKED = 'Whispers needs a live connection to play, and this page can’t get one yet. '
  + 'Some school and work networks block it. It keeps trying, so you can leave this open, or try another network.';

/**
 * The first connection. The page says what it is doing at once, instead of staying blank until (or
 * unless) the socket opens. Resolves when it is open; WsClient does the trying again.
 */
export function connectFirst(root: HTMLElement, ws: WsClient): Promise<void> {
  root.innerHTML = `
    <div class="lobby">
      <h1>Whispers</h1>
      <p id="connecting" class="connecting" role="status">Connecting…</p>
    </div>
  `;
  const line = root.querySelector('#connecting') as HTMLElement;
  return new Promise((resolve) => {
    const slow = setTimeout(() => { line.textContent = BLOCKED; }, SLOW_AFTER_MS);
    ws.onStatus((connected) => {
      if (!connected) return;
      clearTimeout(slow);
      resolve();
    });
    ws.connect().catch(() => { /* it tries again by itself */ });
  });
}
