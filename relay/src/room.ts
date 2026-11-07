/**
 * One relay room = one Durable Object. Port of `attachRealtimeRelay`
 * (trellis/server) onto the WebSocket Hibernation API:
 *
 *   - Fan-out: every parseable JSON frame is forwarded verbatim to every *other*
 *     open socket in the room. Payload shape is the app's business.
 *   - Replay: `v: 1` Trellis frames are recorded in a `RelayPersistence`; a new
 *     peer gets one `{ v:1, t:'replay', from:'relay', messages }` frame on its
 *     `hello`, or after a 250 ms grace if it never says hello.
 *   - Empty room → replay state is dropped (the Node relay deletes the room).
 *
 * Replay is disposable by contract (it is not the op-log). It lives in memory,
 * so it is also lost if the object is evicted while idle-but-connected; the
 * Trellis presence heartbeat re-announces peers, which heals that.
 */
import { DurableObject } from 'cloudflare:workers';
import { RelayPersistence } from 'trellis/realtime';

const REPLAY_GRACE_MS = 250;
const WS_OPEN = 1;

type Attachment = { replaySent: boolean };

export class RelayRoom extends DurableObject<Env> {
	#persistence = new RelayPersistence();

	async fetch(request: Request): Promise<Response> {
		if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
			return new Response('expected websocket upgrade', { status: 426 });
		}
		const pair = new WebSocketPair();
		const [client, server] = [pair[0], pair[1]];
		this.ctx.acceptWebSocket(server);
		server.serializeAttachment({ replaySent: false } satisfies Attachment);
		setTimeout(() => this.#deliverReplay(server), REPLAY_GRACE_MS);
		return new Response(null, { status: 101, webSocket: client });
	}

	async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
		const raw = typeof message === 'string' ? message : new TextDecoder().decode(message);
		let parsed: { v?: unknown; t?: unknown } | null;
		try {
			parsed = JSON.parse(raw);
		} catch {
			return; // the Node relay drops non-JSON frames too
		}
		if (parsed?.v === 1) {
			if (parsed.t === 'hello') this.#deliverReplay(ws);
			this.#persistence.record(parsed as Parameters<RelayPersistence['record']>[0]);
		}
		for (const peer of this.ctx.getWebSockets()) {
			if (peer === ws || peer.readyState !== WS_OPEN) continue;
			try {
				peer.send(raw);
			} catch {
				// peer is mid-close; its close handler cleans up
			}
		}
	}

	async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
		try {
			ws.close(code, reason);
		} catch {
			// already closed
		}
		this.#resetIfEmpty(ws);
	}

	async webSocketError(ws: WebSocket): Promise<void> {
		this.#resetIfEmpty(ws);
	}

	#resetIfEmpty(leaving: WebSocket) {
		const others = this.ctx.getWebSockets().filter((p) => p !== leaving && p.readyState === WS_OPEN);
		if (others.length === 0) this.#persistence = new RelayPersistence();
	}

	#deliverReplay(ws: WebSocket) {
		if (ws.readyState !== WS_OPEN) return;
		const att = (ws.deserializeAttachment() as Attachment | null) ?? { replaySent: false };
		if (att.replaySent) return;
		ws.serializeAttachment({ replaySent: true } satisfies Attachment);
		const messages = this.#persistence.buildReplay();
		if (messages.length === 0) return;
		ws.send(JSON.stringify({ v: 1, t: 'replay', from: 'relay', messages }));
	}
}
