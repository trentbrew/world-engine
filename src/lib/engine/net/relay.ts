/**
 * Trellis realtime-relay transport — cross-machine multiplayer over the dumb
 * fan-out relay shipped in `trellis/server` (`attachRealtimeRelay`, path `/rt`).
 *
 * Same NetTransport seam as the BroadcastChannel/PartyKit adapters: the relay
 * forwards any valid JSON to *other* peers in the room (room = URL path), so our
 * `NetMessage` payloads pass through untouched (only `v:1` Trellis presence frames
 * get replay — ours don't carry `v`, which is fine). Our own clientId rides inside
 * the payload for host election.
 *
 * URL: `${relayUrl}/world:${room}` — e.g. `ws://localhost:8231/rt/world:orbit`
 * or `wss://relay.example.com/rt/world:orbit`. http(s) URLs are normalized to
 * ws(s). Uses a plain WebSocket (no partysocket dep) with a small reconnect loop.
 */
import type { NetTransport } from './transport';

const DEFAULT_RELAY_URL = 'ws://localhost:8231/rt';
const RECONNECT_MS = 1500;
/** Superseded by the next tick, so not worth queueing while the socket is down. */
const DROP_WHILE_OFFLINE = new Set(['state', 'presence', 'ping']);
const OUTBOX_LIMIT = 500;

function toWsUrl(url: string): string {
	if (url.startsWith('http://')) return 'ws://' + url.slice(7);
	if (url.startsWith('https://')) return 'wss://' + url.slice(8);
	return url;
}

export class RelayTransport implements NetTransport {
	readonly clientId: string;
	#base: string;
	#room = 'lobby';
	#ws: WebSocket | null = null;
	#handlers = new Set<(data: unknown) => void>();
	#readyHandlers = new Set<() => void>();
	#statusHandlers = new Set<(online: boolean) => void>();
	#outbox: unknown[] = [];
	#closed = false;
	#reconnectTimer = 0;

	constructor(relayUrl = DEFAULT_RELAY_URL, clientId: string = crypto.randomUUID()) {
		this.#base = toWsUrl(relayUrl).replace(/\/$/, '');
		this.clientId = clientId;
	}

	connect(room: string) {
		// The probe in resolveTransport connects first and the session connects again;
		// a second socket would deliver every peer message twice.
		if (!this.#closed && this.#ws && this.#room === room) return;
		clearTimeout(this.#reconnectTimer);
		this.#ws?.close();
		this.#room = room;
		this.#closed = false;
		this.#open();
	}

	#open() {
		if (this.#closed || typeof WebSocket === 'undefined') return;
		const ws = new WebSocket(`${this.#base}/world:${this.#room}`);
		this.#ws = ws;
		ws.addEventListener('open', () => {
			if (this.#ws !== ws) return;
			this.#flushOutbox();
			for (const handler of this.#statusHandlers) handler(true);
			for (const handler of this.#readyHandlers) handler();
		});
		ws.addEventListener('message', (event: MessageEvent) => {
			if (this.#ws !== ws) return;
			let data: unknown;
			try {
				data = JSON.parse(event.data);
			} catch {
				return;
			}
			for (const handler of this.#handlers) handler(data);
		});
		ws.addEventListener('close', () => {
			if (this.#ws !== ws) return;
			this.#ws = null;
			for (const handler of this.#statusHandlers) handler(false);
			if (!this.#closed) this.#scheduleReconnect();
		});
	}

	#scheduleReconnect() {
		clearTimeout(this.#reconnectTimer);
		this.#reconnectTimer = setTimeout(() => this.#open(), RECONNECT_MS) as unknown as number;
	}

	disconnect() {
		this.#closed = true;
		clearTimeout(this.#reconnectTimer);
		this.#ws?.close();
		this.#ws = null;
		this.#handlers.clear();
		this.#readyHandlers.clear();
		this.#statusHandlers.clear();
		this.#outbox = [];
	}

	send(data: unknown) {
		if (this.#ws?.readyState === WebSocket.OPEN) {
			this.#ws.send(JSON.stringify(data));
			return;
		}
		if (DROP_WHILE_OFFLINE.has((data as { t?: string })?.t ?? '')) return;
		this.#outbox.push(data);
		if (this.#outbox.length > OUTBOX_LIMIT) this.#outbox.shift();
	}

	onMessage(handler: (data: unknown) => void): () => void {
		this.#handlers.add(handler);
		return () => this.#handlers.delete(handler);
	}

	whenReady(handler: () => void) {
		this.#readyHandlers.add(handler);
		if (this.#ws?.readyState === WebSocket.OPEN) handler();
	}

	/** Reports the current state at once, then every open and close. */
	onStatus(handler: (online: boolean) => void) {
		this.#statusHandlers.add(handler);
		handler(this.#ws?.readyState === WebSocket.OPEN);
	}

	#flushOutbox() {
		if (this.#ws?.readyState !== WebSocket.OPEN) return;
		for (const data of this.#outbox) this.#ws.send(JSON.stringify(data));
		this.#outbox = [];
	}
}
