/**
 * Cross-machine multiplayer, simulated: two *separate* browser contexts share no
 * BroadcastChannel, localStorage or cookies, so the only way they can see each
 * other is through the relay.
 *
 * Runs only when a relay is named:
 *   PW_RELAY_URL=ws://localhost:8787/rt pnpm exec playwright test relay-cross-browser
 *   PW_BASE_URL=https://play.brew.build PW_RELAY_URL=wss://<relay>/rt pnpm exec playwright test relay-cross-browser
 *
 * PW_RELAY_BAKED=1 drops the `?relay=` param, to prove a build with VITE_RELAY_URL
 * picks the relay on its own (the production path).
 *
 * Two levels of proof:
 *   - transport: each page receives frames on its room socket. The relay never
 *     echoes a sender's own frames, so every received frame came from the other peer.
 *   - world (dev server only — prod chunks are hashed): each page holds two
 *     `entity:player/*` entities, its own plus the remote one.
 */
import { expect, test, type Page, type WebSocket } from '@playwright/test';
import { primeCollabStorage } from './helpers';

const relayUrl = process.env.PW_RELAY_URL;
const baked = process.env.PW_RELAY_BAKED === '1';

/** null = world module not importable (production bundle). */
async function playerIds(page: Page): Promise<string[] | null> {
	return page.evaluate(async () => {
		const url = performance
			.getEntriesByType('resource')
			.map((r) => r.name)
			.find((n) => n.includes('/runtime/world.svelte.ts'));
		if (!url) return null;
		const { world } = await import(/* @vite-ignore */ url);
		return world.entities.map((e: { id: string }) => e.id).filter((id: string) => id.startsWith('entity:player/'));
	});
}

type Probe = { roomSocket: boolean; received: number };

function watchRoomSocket(page: Page, room: string): Probe {
	const probe: Probe = { roomSocket: false, received: 0 };
	page.on('websocket', (ws: WebSocket) => {
		if (!decodeURIComponent(ws.url()).endsWith(`/world:${room}`)) return;
		probe.roomSocket = true;
		ws.on('framereceived', () => probe.received++);
	});
	return probe;
}

test.describe('relay: cross-browser multiplayer', () => {
	test.skip(!relayUrl, 'set PW_RELAY_URL to a running relay (wrangler dev or deployed Worker)');

	test('two isolated browsers in the same room see each other', async ({ browser }) => {
		test.setTimeout(120_000);
		const room = `relay-e2e-${Date.now()}`;
		const query = new URLSearchParams({ game: 'terrain', room, mode: 'play' });
		if (!baked) query.set('relay', relayUrl!);

		const ctxA = await browser.newContext();
		const ctxB = await browser.newContext();
		const a = await ctxA.newPage();
		const b = await ctxB.newPage();
		const probeA = watchRoomSocket(a, room);
		const probeB = watchRoomSocket(b, room);
		await primeCollabStorage(a);
		await primeCollabStorage(b);

		await Promise.all([a.goto(`/?${query}`), b.goto(`/?${query}`)]);
		for (const p of [a, b]) {
			await expect(p.locator('#world-status')).toContainText(/World loaded/i, { timeout: 60_000 });
		}

		await expect.poll(() => probeA.roomSocket, { timeout: 15_000, message: 'A opened relay socket' }).toBe(true);
		await expect.poll(() => probeB.roomSocket, { timeout: 15_000, message: 'B opened relay socket' }).toBe(true);
		await expect.poll(() => probeA.received, { timeout: 30_000, message: 'A got frames from B' }).toBeGreaterThan(0);
		await expect.poll(() => probeB.received, { timeout: 30_000, message: 'B got frames from A' }).toBeGreaterThan(0);

		if ((await playerIds(a)) !== null) {
			await expect.poll(async () => (await playerIds(a))!.length, { timeout: 30_000 }).toBeGreaterThanOrEqual(2);
			await expect.poll(async () => (await playerIds(b))!.length, { timeout: 30_000 }).toBeGreaterThanOrEqual(2);
		}

		await ctxA.close();
		await ctxB.close();
	});
});
