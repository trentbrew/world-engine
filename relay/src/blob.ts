/**
 * Content-addressed blob surface on R2 — same HTTP contract as trellis
 * `createBlobRequestHandler` (trellis/server), so `trellis-blob:<sha256>` refs
 * and `createBlobClient` work unchanged:
 *
 *   PUT  /blob                 body = bytes → 201 { hash }   (X-Trellis-Filename, Content-Type → meta)
 *   GET  /blob                 → { blobs: [{ hash, size, name?, contentType?, uploadedAt? }] }
 *   GET  /blob/<sha256>        bytes (ETag = hash, If-None-Match → 304, Range → 206)
 *   HEAD /blob/<sha256>
 *   GET  /blob/<sha256>/meta   → { hash, ...meta }
 *   PUT  /blob/<sha256>/meta   JSON { name?, contentType? } merged into meta
 *
 * Meta lives on the R2 object (customMetadata + httpMetadata.contentType).
 * R2 metadata is per-write, so a meta update rewrites the object; those are rare.
 *
 * The R2 binding is optional: with no `BLOBS` bucket bound (R2 not enabled on the
 * account yet), every `/blob` route answers 503 `blob_store_disabled` and the
 * realtime relay keeps working.
 */

const HASH_RE = /^[a-f0-9]{64}$/;
const META_MAX_BYTES = 64 * 1024;
const LIST_CAP = 5000;
const IMMUTABLE = 'public, max-age=31536000, immutable';

export const BLOB_CORS: Record<string, string> = {
	'Access-Control-Allow-Origin': '*',
	'Access-Control-Allow-Methods': 'GET, HEAD, PUT, OPTIONS',
	'Access-Control-Allow-Headers': 'Content-Type, If-None-Match, X-Trellis-Filename, Range, Authorization',
	'Access-Control-Expose-Headers': 'ETag, Content-Length, Content-Range, Accept-Ranges'
};

type BlobMeta = { name?: string; contentType?: string; uploadedAt?: number };

/** Env once we know a bucket is bound (the generated Env only has BLOBS when wrangler.jsonc binds it). */
type BlobEnv = Env & { BLOBS: R2Bucket };

export function hasBlobStore(env: Env): env is BlobEnv {
	return Boolean((env as Partial<BlobEnv>).BLOBS);
}

const key = (hash: string) => `blobs/${hash}`;

function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json', ...BLOB_CORS, ...extra }
	});
}

function empty(status: number, extra: Record<string, string> = {}): Response {
	return new Response(null, { status, headers: { ...BLOB_CORS, ...extra } });
}

function metaOf(obj: R2Object): BlobMeta {
	const cm = obj.customMetadata ?? {};
	const meta: BlobMeta = {};
	if (cm.name) meta.name = cm.name;
	const ct = obj.httpMetadata?.contentType;
	if (ct && ct !== 'application/octet-stream') meta.contentType = ct;
	if (cm.uploadedAt) meta.uploadedAt = Number(cm.uploadedAt);
	return meta;
}

/** Mirror of BlobStore.setMeta: shallow merge, never let an empty value erase a real one. */
function mergeMeta(prev: BlobMeta, next: BlobMeta): BlobMeta {
	return {
		...prev,
		...next,
		name: next.name?.trim() || prev.name,
		contentType: next.contentType?.trim() || prev.contentType
	};
}

async function writeObject(env: BlobEnv, hash: string, body: ArrayBuffer, meta: BlobMeta) {
	const customMetadata: Record<string, string> = {};
	if (meta.name) customMetadata.name = meta.name;
	if (meta.uploadedAt) customMetadata.uploadedAt = String(meta.uploadedAt);
	await env.BLOBS.put(key(hash), body, {
		httpMetadata: { contentType: meta.contentType || 'application/octet-stream' },
		customMetadata,
		sha256: hash // R2 verifies the bytes match the claimed hash
	});
}

function authorized(request: Request, env: BlobEnv): boolean {
	const token = env.BLOB_WRITE_TOKEN;
	if (!token) return true;
	return request.headers.get('Authorization') === `Bearer ${token}`;
}

function maxBytes(env: BlobEnv): number {
	const n = Number(env.MAX_BLOB_BYTES);
	return Number.isFinite(n) && n > 0 ? n : 64 * 1024 * 1024;
}

async function sha256Hex(buf: ArrayBuffer): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', buf);
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function etagMatches(header: string, hash: string): boolean {
	if (header.trim() === '*') return true;
	return header
		.split(',')
		.map((t) => t.trim().replace(/^W\//, '').replace(/^"|"$/g, ''))
		.includes(hash);
}

/** RFC 7233 single range → inclusive {start, end}, or null when unsatisfiable. */
function parseByteRange(header: string, size: number): { start: number; end: number } | null {
	const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
	if (!m) return null;
	const [, s, e] = m;
	if (s === '' && e === '') return null;
	let start: number;
	let end: number;
	if (s === '') {
		const suffix = Number(e);
		if (suffix <= 0) return null;
		start = Math.max(0, size - suffix);
		end = size - 1;
	} else {
		start = Number(s);
		end = e === '' ? size - 1 : Math.min(Number(e), size - 1);
	}
	if (start > end || start >= size) return null;
	return { start, end };
}

async function putBlob(request: Request, env: BlobEnv): Promise<Response> {
	if (!authorized(request, env)) return json({ error: 'unauthorized' }, 401);
	const limit = maxBytes(env);
	const declared = Number(request.headers.get('content-length'));
	if (Number.isFinite(declared) && declared > limit) {
		return json({ error: 'payload_too_large', maxBlobBytes: limit }, 413);
	}
	const body = await request.arrayBuffer();
	if (body.byteLength > limit) return json({ error: 'payload_too_large', maxBlobBytes: limit }, 413);

	const hash = await sha256Hex(body);
	const filename = (request.headers.get('x-trellis-filename') ?? '').trim().slice(0, 255);
	const declaredType = request.headers.get('content-type') ?? '';
	const contentType =
		declaredType && !/^application\/octet-stream$/i.test(declaredType)
			? declaredType.split(';')[0].trim().slice(0, 128)
			: undefined;
	const incoming: BlobMeta = filename || contentType ? { name: filename || undefined, contentType, uploadedAt: Date.now() } : {};

	const existing = await env.BLOBS.head(key(hash));
	if (!existing) {
		await writeObject(env, hash, body, incoming);
	} else if (filename || contentType) {
		const prev = metaOf(existing);
		const merged = mergeMeta(prev, incoming);
		if (merged.name !== prev.name || merged.contentType !== prev.contentType) {
			await writeObject(env, hash, body, merged);
		}
	}
	return json({ hash }, 201, { etag: `"${hash}"` });
}

async function listBlobs(env: BlobEnv): Promise<Response> {
	const blobs: Array<{ hash: string; size: number } & BlobMeta> = [];
	let cursor: string | undefined;
	do {
		const page = await env.BLOBS.list({ prefix: 'blobs/', cursor, include: ['customMetadata', 'httpMetadata'] });
		for (const obj of page.objects) {
			blobs.push({ hash: obj.key.slice('blobs/'.length), size: obj.size, ...metaOf(obj) });
		}
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor && blobs.length < LIST_CAP);
	return json({ blobs });
}

async function getMeta(env: BlobEnv, hash: string): Promise<Response> {
	const obj = await env.BLOBS.head(key(hash));
	if (!obj) return json({ error: 'not_found', hash }, 404);
	return json({ hash, ...metaOf(obj) });
}

async function putMeta(request: Request, env: BlobEnv, hash: string): Promise<Response> {
	if (!authorized(request, env)) return json({ error: 'unauthorized' }, 401);
	const obj = await env.BLOBS.get(key(hash));
	if (!obj) return json({ error: 'not_found', hash }, 404);
	const text = await request.text();
	if (text.length > META_MAX_BYTES) return json({ error: 'payload_too_large' }, 413);
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return json({ error: 'invalid_json' }, 400);
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return json({ error: 'invalid_meta' }, 400);
	const input = parsed as Record<string, unknown>;
	const next: BlobMeta = {
		name: typeof input.name === 'string' ? input.name.trim().slice(0, 255) : undefined,
		contentType: typeof input.contentType === 'string' ? input.contentType.trim().slice(0, 128) : undefined
	};
	const merged = mergeMeta(metaOf(obj), next);
	await writeObject(env, hash, await obj.arrayBuffer(), merged);
	return json({ hash, ...merged });
}

async function getBlob(request: Request, env: BlobEnv, hash: string, headOnly: boolean): Promise<Response> {
	const inm = request.headers.get('if-none-match');
	if (!headOnly && inm && etagMatches(inm, hash)) {
		return empty(304, { etag: `"${hash}"`, 'cache-control': IMMUTABLE });
	}
	const head = await env.BLOBS.head(key(hash));
	if (!head) return headOnly ? empty(404) : json({ error: 'not_found', hash }, 404);

	const base: Record<string, string> = {
		'content-type': head.httpMetadata?.contentType || 'application/octet-stream',
		etag: `"${hash}"`,
		'accept-ranges': 'bytes',
		'cache-control': IMMUTABLE
	};
	if (headOnly) return empty(200, { ...base, 'content-length': String(head.size) });

	const rangeHeader = request.headers.get('range');
	if (rangeHeader) {
		const range = parseByteRange(rangeHeader, head.size);
		if (!range) return empty(416, { ...base, 'content-range': `bytes */${head.size}` });
		const part = await env.BLOBS.get(key(hash), {
			range: { offset: range.start, length: range.end - range.start + 1 }
		});
		if (!part) return json({ error: 'not_found', hash }, 404);
		return new Response(part.body, {
			status: 206,
			headers: {
				...BLOB_CORS,
				...base,
				'content-range': `bytes ${range.start}-${range.end}/${head.size}`,
				'content-length': String(range.end - range.start + 1)
			}
		});
	}

	const obj = await env.BLOBS.get(key(hash));
	if (!obj) return json({ error: 'not_found', hash }, 404);
	return new Response(obj.body, {
		status: 200,
		headers: { ...BLOB_CORS, ...base, 'content-length': String(obj.size) }
	});
}

/** Handles `/blob` and `/blob/*`; returns null for any other path. */
export async function handleBlob(request: Request, env: Env, path: string): Promise<Response | null> {
	if (path !== '/blob' && !path.startsWith('/blob/')) return null;
	const method = request.method;
	if (method === 'OPTIONS') return empty(204);
	if (!hasBlobStore(env)) return json({ error: 'blob_store_disabled', reason: 'no R2 bucket bound' }, 503);

	if (path === '/blob') {
		if (method === 'GET') return listBlobs(env);
		if (method === 'PUT') return putBlob(request, env);
		return empty(405, { allow: 'GET, PUT, OPTIONS' });
	}

	const rest = path.slice('/blob/'.length);
	const metaMatch = /^([a-f0-9]{64})\/meta$/.exec(rest);
	if (metaMatch) {
		if (method === 'GET') return getMeta(env, metaMatch[1]);
		if (method === 'PUT') return putMeta(request, env, metaMatch[1]);
		return empty(405, { allow: 'GET, PUT, OPTIONS' });
	}
	if (!HASH_RE.test(rest)) return json({ error: 'invalid_hash', hash: rest }, 400);
	if (method === 'GET') return getBlob(request, env, rest, false);
	if (method === 'HEAD') return getBlob(request, env, rest, true);
	return empty(405, { allow: 'GET, HEAD, OPTIONS' });
}
