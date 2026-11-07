/**
 * Contract smoke test for a Trellis relay. Runs unchanged against the Node relay
 * (scripts/relay.mjs, :8231) and the Cloudflare Worker (wrangler dev, :8787) so the
 * two stay behaviorally identical.
 *
 *   node relay/test/smoke.mjs http://localhost:8787
 *   node relay/test/smoke.mjs http://localhost:8231
 */
import { createHash, randomUUID } from 'node:crypto';

const base = (process.argv[2] ?? 'http://localhost:8787').replace(/\/$/, '');
const wsBase = base.replace(/^http/, 'ws');
const run = randomUUID().slice(0, 8); // fresh rooms + bytes per run
let failures = 0;

function check(name, ok, detail = '') {
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${!ok && detail ? ` — ${detail}` : ''}`);
	if (!ok) failures++;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function connect(room) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(`${wsBase}/rt/${encodeURIComponent(room)}`);
		const inbox = [];
		ws.addEventListener('message', (e) => inbox.push(JSON.parse(e.data)));
		ws.addEventListener('open', () => resolve({ ws, inbox, send: (m) => ws.send(typeof m === 'string' ? m : JSON.stringify(m)) }));
		ws.addEventListener('error', () => reject(new Error(`ws connect failed: ${room}`)));
	});
}

async function closeAll(...peers) {
	for (const p of peers) p.ws.close();
	await sleep(300);
}

// ── realtime ───────────────────────────────────────────────────────────────
{
	const room = `world:smoke-${run}`;
	const a = await connect(room);
	const b = await connect(room);
	const other = await connect(`world:other-${run}`);
	await sleep(400); // let grace-replay timers fire (empty room → nothing)

	a.send({ type: 'xform', id: 'p1', pos: [1, 2, 3] });
	await sleep(300);
	check('fan-out reaches other peer', b.inbox.some((m) => m.type === 'xform' && m.id === 'p1'), JSON.stringify(b.inbox));
	check('sender does not get its own frame', !a.inbox.some((m) => m.type === 'xform'));
	check('rooms are isolated', !other.inbox.some((m) => m.type === 'xform'));

	const before = b.inbox.length;
	a.send('not json');
	await sleep(250);
	check('non-JSON frames are dropped', b.inbox.length === before);

	// v:1 presence is recorded and replayed to newcomers
	a.send({ v: 1, t: 'presence', from: 'peer-a', ts: Date.now(), state: { name: 'A' } });
	await sleep(250);
	const c = await connect(room);
	c.send({ v: 1, t: 'hello', from: 'peer-c' });
	await sleep(300);
	const replay = c.inbox.find((m) => m.v === 1 && m.t === 'replay');
	check('hello → replay frame', Boolean(replay), JSON.stringify(c.inbox));
	check('replay carries recorded presence', Boolean(replay?.messages?.some((m) => m.t === 'presence' && m.from === 'peer-a')));
	check('replay frame is from relay', replay?.from === 'relay');

	const d = await connect(room); // never says hello → grace replay
	await sleep(600);
	check('silent peer gets grace replay', d.inbox.filter((m) => m.t === 'replay').length === 1, JSON.stringify(d.inbox));

	c.send({ v: 1, t: 'hello', from: 'peer-c' });
	await sleep(250);
	check('replay sent at most once per socket', c.inbox.filter((m) => m.t === 'replay').length === 1);

	await closeAll(a, b, c, d, other);

	const e = await connect(room);
	e.send({ v: 1, t: 'hello', from: 'peer-e' });
	await sleep(600);
	check('empty room drops replay state', !e.inbox.some((m) => m.t === 'replay'), JSON.stringify(e.inbox));
	await closeAll(e);
}

// ── blobs ──────────────────────────────────────────────────────────────────
// A Worker deployed without an R2 bucket answers 503 blob_store_disabled; check
// that, then skip the blob contract instead of failing it.
const probe = await fetch(`${base}/blob`);
const blobsEnabled = probe.status !== 503;
if (!blobsEnabled) {
	const body = await probe.json().catch(() => ({}));
	check('no R2 bound → /blob 503 blob_store_disabled', body.error === 'blob_store_disabled', JSON.stringify(body));
	console.log('     (blob contract skipped: no R2 bucket bound)');
} else {
	const bytes = new TextEncoder().encode(`trellis relay smoke ${run} `.repeat(40));
	const expected = createHash('sha256').update(bytes).digest('hex');

	const opt = await fetch(`${base}/blob`, { method: 'OPTIONS' });
	check('OPTIONS /blob → 204 + CORS', opt.status === 204 && opt.headers.get('access-control-allow-origin') === '*');

	const put = await fetch(`${base}/blob`, {
		method: 'PUT',
		headers: { 'content-type': 'model/gltf-binary', 'x-trellis-filename': 'smoke.glb' },
		body: bytes
	});
	const putJson = await put.json();
	check('PUT /blob → 201', put.status === 201, String(put.status));
	check('PUT returns sha256 of bytes', putJson.hash === expected, JSON.stringify(putJson));

	const get = await fetch(`${base}/blob/${expected}`);
	const got = new Uint8Array(await get.arrayBuffer());
	check('GET bytes round-trip', get.status === 200 && Buffer.compare(Buffer.from(got), Buffer.from(bytes)) === 0);
	check('GET etag = hash', get.headers.get('etag') === `"${expected}"`);
	check('GET content-type from upload', get.headers.get('content-type') === 'model/gltf-binary', get.headers.get('content-type'));

	const cached = await fetch(`${base}/blob/${expected}`, { headers: { 'if-none-match': `"${expected}"` } });
	check('If-None-Match → 304', cached.status === 304, String(cached.status));

	const range = await fetch(`${base}/blob/${expected}`, { headers: { range: 'bytes=0-6' } });
	const rangeText = await range.text();
	check('Range → 206', range.status === 206, String(range.status));
	check('Range body + content-range', rangeText === 'trellis' && range.headers.get('content-range') === `bytes 0-6/${bytes.length}`, `${rangeText} ${range.headers.get('content-range')}`);

	const bad = await fetch(`${base}/blob/${expected}`, { headers: { range: `bytes=${bytes.length + 10}-` } });
	check('unsatisfiable Range → 416', bad.status === 416, String(bad.status));

	const head = await fetch(`${base}/blob/${expected}`, { method: 'HEAD' });
	check('HEAD → 200 + content-length', head.status === 200 && Number(head.headers.get('content-length')) === bytes.length);

	const list = await (await fetch(`${base}/blob`)).json();
	const entry = list.blobs?.find((b) => b.hash === expected);
	check('GET /blob lists blob with name + size', entry?.name === 'smoke.glb' && entry?.size === bytes.length, JSON.stringify(entry));

	const meta = await (await fetch(`${base}/blob/${expected}/meta`)).json();
	check('GET meta', meta.hash === expected && meta.name === 'smoke.glb', JSON.stringify(meta));

	const putMeta = await fetch(`${base}/blob/${expected}/meta`, { method: 'PUT', body: JSON.stringify({ name: 'renamed.glb' }) });
	const meta2 = await (await fetch(`${base}/blob/${expected}/meta`)).json();
	check('PUT meta merges (name changes, type kept)', putMeta.ok && meta2.name === 'renamed.glb' && meta2.contentType === 'model/gltf-binary', JSON.stringify(meta2));

	const missing = await fetch(`${base}/blob/${'0'.repeat(64)}`);
	check('missing blob → 404', missing.status === 404);
	const invalid = await fetch(`${base}/blob/not-a-hash`);
	check('invalid hash → 400', invalid.status === 400);
}

console.log(failures ? `\n${failures} check(s) failed against ${base}` : `\nall checks passed against ${base}`);
process.exit(failures ? 1 : 0);
