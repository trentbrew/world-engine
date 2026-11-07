/**
 * trellis-relay — Cloudflare Worker entry.
 *
 *   GET  /            health
 *   WS   /rt          room "default"
 *   WS   /rt/<room>   room <room> (URL-decoded), one Durable Object per room
 *   *    /blob…       content-addressed blob store on R2 (see blob.ts)
 *
 * Same URL contract as the Node relay (`scripts/relay.mjs` / trellis
 * `createRealtimeRelay`), so clients only swap the base URL:
 *   VITE_RELAY_URL=wss://<host>/rt   VITE_RELAY_HTTP=https://<host>
 */
import { handleBlob, hasBlobStore } from './blob';

export { RelayRoom } from './room';

const RT_PATH = '/rt';
const DEFAULT_ROOM = 'default';
const MAX_ROOM_LENGTH = 256;

/** Port of trellis `roomFromPath`: null when the path is not under /rt. */
function roomFromPath(path: string): string | null {
	const normalized = path.replace(/\/+$/, '') || '/';
	if (normalized === RT_PATH) return DEFAULT_ROOM;
	if (!path.startsWith(`${RT_PATH}/`)) return null;
	const rest = path.slice(RT_PATH.length + 1).replace(/\/+$/, '');
	if (!rest) return DEFAULT_ROOM;
	try {
		return decodeURIComponent(rest);
	} catch {
		return null;
	}
}

export default {
	async fetch(request, env): Promise<Response> {
		const url = new URL(request.url);
		const path = url.pathname;

		if (path === '/' || path === '/health') {
			return Response.json({
				ok: true,
				service: 'trellis-relay',
				rt: RT_PATH,
				blob: hasBlobStore(env) ? '/blob' : null
			});
		}

		const blob = await handleBlob(request, env, path);
		if (blob) return blob;

		const room = roomFromPath(path);
		if (room !== null) {
			if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
				return new Response('expected websocket upgrade', { status: 426 });
			}
			if (room.length > MAX_ROOM_LENGTH) return new Response('room name too long', { status: 414 });
			const stub = env.ROOMS.get(env.ROOMS.idFromName(room));
			return stub.fetch(request);
		}

		return new Response('not found', { status: 404 });
	}
} satisfies ExportedHandler<Env>;
