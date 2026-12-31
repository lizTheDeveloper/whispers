// @vitest-environment jsdom
//
// The first connection: a network that blocks WebSockets used to leave the page blank for good.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectFirst, SLOW_AFTER_MS } from '../src/client/connecting.js';
import type { WsClient } from '../src/client/ws-client.js';

let status: (connected: boolean) => void;
const blocked = {
  onStatus: (h: typeof status) => { status = h; },
  connect: () => Promise.reject(new Error('WebSocket connection failed')),
} as unknown as WsClient;

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('the first connection', () => {
  it('draws the title at once, says why when it takes too long, and goes on when it connects', async () => {
    const root = document.createElement('div');
    let connected = false;
    void connectFirst(root, blocked).then(() => { connected = true; });
    expect(root.querySelector('h1')!.textContent).toBe('Whispers');
    expect(root.textContent).toContain('Connecting…');

    await vi.advanceTimersByTimeAsync(SLOW_AFTER_MS);
    expect(root.textContent).toContain('needs a live connection');
    expect(root.textContent).toContain('keeps trying');
    status(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connected).toBe(false);

    status(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(connected).toBe(true);
  });
});
